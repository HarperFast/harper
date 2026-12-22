import { isMainThread } from 'node:worker_threads';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import harperLogger from '../../utility/logging/harper_logger.ts';
import { get as envGet } from '../../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS } from '../../utility/hdbTerms.ts';
import { resolveDatabaseStorageRoot } from '../databases.ts';
import { HistoryStore, tiersFrom, type Cycle, type Tier } from './historyStore.ts';
import { historyConfigured, historyReadable } from './historyConfig.ts';
import { ServerError } from '../../utility/errors/hdbError.ts';

const log = harperLogger.forComponent('analytics');

// Backticks keep the name from ever being a database's (schemaRegex excludes them), and the store sits one directory
// down, so no database scan, this release's or an older one's, takes it for a database: they open only a directory
// that itself holds CURRENT and MANIFEST files.
export const HISTORY_DIR = '`analytics`';

// an open that failed is retried after this long; one that might be transient does not disable history for good
const REOPEN_DELAY = 60000;

let store: HistoryStore | undefined;
let unavailable = false;
let retryOpenAt = 0;
// whether the store may hold a cutover, as its files said before this process first opened it
let mayHoldCutover: boolean | undefined;
// the first open failed on a node that never stored a cycle: analytics is the table's until the process ends
let tableOnly = false;
let tiersOverride: Tier[] | undefined;

export function historyStorePath(): string {
	return join(resolveDatabaseStorageRoot(HISTORY_DIR), HISTORY_DIR, 'history');
}

/**
 * Whether the store may ever have held an entry, asked without opening it. The first entry is the cutover, and it
 * creates a log segment; retention can delete every segment, but leaves the log's `txn.state`. Opening a store writes
 * neither. Any tier's log counts, and of the errors only a missing log directory is no evidence.
 */
function hasCutoverEvidence(path: string): boolean {
	const logs = join(path, 'transaction_logs');
	let tiers: string[];
	try {
		tiers = readdirSync(logs);
	} catch (error) {
		return error.code !== 'ENOENT' && error.code !== 'ENOTDIR';
	}
	try {
		return tiers.some((tier) =>
			readdirSync(join(logs, tier)).some((name) => name.endsWith('.txnlog') || name === 'txn.state')
		);
	} catch {
		return true;
	}
}

/**
 * The open store, or undefined when history is not active here: off, on a worker, or not openable in this process.
 * `retryNow` is the cycle's: it has one period to store and nowhere else to put it, so it does not wait out the delay
 * that keeps reads from trying a failed open on every request.
 */
export function getHistoryStore(retryNow = false, forRead = false): HistoryStore | undefined {
	if (!historyActive(forRead)) return undefined;
	if (store) return store;
	if (!retryNow && Date.now() < retryOpenAt) return undefined;
	let path: string | undefined;
	try {
		path = historyStorePath();
		mayHoldCutover ??= hasCutoverEvidence(path);
		store = new HistoryStore(path, tiersOverride ?? tiersFrom(envGet(CONFIG_PARAMS.ANALYTICS_HISTORYTIERS)));
	} catch (error) {
		if (mayHoldCutover === false) {
			tableOnly = true;
			log.warn(
				`Analytics history could not be opened at ${path}, where Harper found no stored history. Analytics stays in the hdb_analytics table while this process runs; the next start with history on tries again`,
				error
			);
			return undefined;
		}
		retryOpenAt = Date.now() + REOPEN_DELAY;
		log.error(
			'Analytics history could not be opened; the next aggregation, or a read a minute from now, tries again',
			error
		);
	}
	return store;
}

/**
 * Whether this thread keeps history (or, `forRead`, reads it): on the main thread, configured, not shut down, and not
 * left to the table.
 */
function historyActive(forRead = false): boolean {
	return !unavailable && !tableOnly && isMainThread && (forRead ? historyReadable() : historyConfigured());
}

/**
 * Whether the cycle about to start is the store's. A node that may never have stored one opens the store first, so a
 * store it cannot open costs no period: that cycle is still the table's.
 */
export function historyTakesCycle(): boolean {
	if (mayHoldCutover !== true) getHistoryStore(true);
	return historyActive();
}

/**
 * The store an analytics read uses: undefined when history is off or left to the table, so the read is the table's. With history on, the
 * table no longer answers the time from the store's first entry on, so a store that cannot be consulted (an open that
 * failed, shutdown, a thread that is not main) is a retryable error rather than a table answer.
 */
export function historyStoreForRead(): HistoryStore | undefined {
	if (!historyReadable()) return undefined;
	// a node that writes no history (read-only mode, or no aggregation) creates no store, but reads one that may have
	// held a record: the table has nothing for that time
	if (!store && !historyConfigured() && !(mayHoldCutover ??= hasCutoverEvidence(historyStorePath()))) return undefined;
	const opened = getHistoryStore(false, true);
	if (!opened && (unavailable || !tableOnly))
		throw new ServerError('Analytics history is not available right now; try again shortly', 503);
	return opened;
}

/**
 * When this node last ran an aggregation cycle, as far as the store knows: its newest tier-1 key, the cycle's first
 * minted time. Never later than the clock, which a key can be after the clock stepped back.
 */
export function newestHistoryCycleTime(): number | undefined {
	try {
		const newest = getHistoryStore()?.newestKey(0);
		return newest === undefined ? undefined : Math.min(newest, Date.now());
	} catch (error) {
		log.warn('Unable to read the newest analytics history entry', error);
	}
}

export async function writeHistoryCycle(cycle: Cycle): Promise<void> {
	const history = store && !store.closing ? store : getHistoryStore(true);
	if (!history || history.closing) return;
	let full = false;
	try {
		await history.assertWritable();
	} catch (error) {
		log.warn('Analytics history cannot be written now; this aggregation period is missing from it', error);
		full = error.code === 'ENOSPC';
		if (!full) return;
	}
	if (history.closing) return;
	if (!full) {
		try {
			await history.writeCycle(cycle);
		} catch (error) {
			log.warn('Writing analytics history failed; this aggregation period is missing from it', error);
		}
	}
	for (let tier = 0; tier < history.tiers.length - 1 && !history.stopping && !full; tier++) {
		try {
			await history.rollup(tier);
		} catch (error) {
			if (!history.closing) log.warn('Rolling up analytics history failed', error);
		}
	}
	// a tier expires by age whether or not its rollup works
	if (history.stopping || history.closing) return;
	try {
		await history.maintain();
	} catch (error) {
		if (!history.closing) log.warn('Flushing or purging analytics history failed', error);
	}
}

/**
 * Shutdown: no new cycle starts; the running one (whose rollup stops at a slice boundary) finishes first. With no
 * store open there is nothing to wait for, and a running cycle's period is a gap: nothing opens the store after this.
 */
export async function closeHistoryStore(running?: Promise<unknown>): Promise<void> {
	unavailable = true;
	const closing = store;
	if (!closing) return;
	closing.stopping = true;
	await running?.catch(() => {});
	store = undefined;
	closing.close();
}

export function resetHistoryForTests(tiers?: Tier[]): void {
	tiersOverride = tiers;
	unavailable = false;
	retryOpenAt = 0;
	mayHoldCutover = undefined;
	tableOnly = false;
	store = undefined;
}
