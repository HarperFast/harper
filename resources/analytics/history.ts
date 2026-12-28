import { isMainThread } from 'node:worker_threads';
import { readdirSync, statSync } from 'node:fs';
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
const DEFAULT_FINEST_MS = 5000;

let store: HistoryStore | undefined;
let unavailable = false;
let retryOpenAt = 0;
// whether the store may hold a cutover, as its files said before this process first opened it
let mayHoldCutover: boolean | undefined;
// the first open failed on a node that never stored a cycle: analytics is the table's until the process ends
let tableOnly = false;
let tiersOverride: Tier[] | undefined;

/**
 * The store's tiers for an aggregation period of `periodMs`: the finest window is `analytics.historyFinestPeriod`, else
 * 5 seconds when that divides the period, else the period itself (no finest tier).
 */
function historyTiers(periodMs: number = envGet(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD) * 1000): Tier[] {
	if (tiersOverride) return tiersOverride;
	const seconds = envGet(CONFIG_PARAMS.ANALYTICS_HISTORYFINESTPERIOD);
	let finestMs = typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : DEFAULT_FINEST_MS;
	// a node that aggregates nothing reads the tiers the store was last written with
	if (!(periodMs > 0)) {
		const period = newestTierPeriod((name) => periodOf(name, 'tier-1-'));
		const finest = newestTierPeriod((name) => periodOf(name, 'finest-'));
		periodMs = period?.period ?? 0;
		// a finest log the period tier was written after belongs to an earlier layout
		finestMs = finest && period && finest.written >= period.written - periodMs ? finest.period : periodMs;
	}
	return tiersFrom(envGet(CONFIG_PARAMS.ANALYTICS_HISTORYTIERS), {
		periodMs,
		finestMs: periodMs % finestMs === 0 ? finestMs : periodMs,
		finestRetention: envGet(CONFIG_PARAMS.ANALYTICS_HISTORYFINESTRETENTION),
	});
}

const periodOf = (name: string, prefix: string) =>
	name.startsWith(prefix) ? Number(name.slice(prefix.length)) : undefined;

/** The period, and the time written, of the tier log written last whose name `periodOf` reads one from. */
function newestTierPeriod(
	periodOf: (name: string) => number | undefined
): { period: number; written: number } | undefined {
	const logs = join(historyStorePath(), 'transaction_logs');
	let newest: { period: number; written: number } | undefined;
	try {
		for (const name of readdirSync(logs)) {
			const period = periodOf(name);
			if (!(period > 0)) continue;
			let written = 0;
			for (const file of readdirSync(join(logs, name)))
				if (file.endsWith('.txnlog')) written = Math.max(written, statSync(join(logs, name, file)).mtimeMs);
			if (!newest || written > newest.written) newest = { period, written };
		}
	} catch {}
	return newest;
}

/** The window a period of `periodMs` folds its reports into while the store keeps them: the finest tier's, else the period. */
export function historyWindowMs(periodMs: number): number {
	const [finest] = store?.tiers ?? historyTiers(periodMs);
	return finest.finest && periodMs % finest.period === 0 ? finest.period : periodMs;
}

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
		store = new HistoryStore(path, historyTiers());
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
 * Whether this process keeps history, as far as is known without opening the store: a period that opens now folds into
 * the finest windows. Its sink is decided by `historyTakesCycle()` when a cycle first meets it.
 */
export function historyKept(): boolean {
	return historyActive();
}

/**
 * Whether the period a cycle meets is the store's. A node that may never have stored one opens the store first, so a
 * store it cannot open costs no period: that period is still the table's.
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

function writableStore(): HistoryStore | undefined {
	const history = store && !store.closing ? store : getHistoryStore(true);
	return history && !history.closing ? history : undefined;
}

/** Why the store cannot be written now, logged: an append or a flush would then break the open store for good. */
async function writeBlocked(history: HistoryStore): Promise<{ code?: string } | undefined> {
	try {
		await history.assertWritable();
	} catch (error) {
		log.warn('Analytics history cannot be written now; this window is missing from it', error);
		return error;
	}
}

async function append(history: HistoryStore, cycle: Cycle): Promise<boolean> {
	try {
		await history.writeCycle(cycle);
		return true;
	} catch (error) {
		log.warn('Writing analytics history failed; this window is missing from it', error);
		return false;
	}
}

/** Appends one window's entry; false when it is not stored: a gap, and its period's other work goes on. */
export async function appendHistoryWindow(cycle: Cycle): Promise<boolean> {
	const history = writableStore();
	if (!history || (await writeBlocked(history)) || history.closing) return false;
	return append(history, cycle);
}

/**
 * A period's end: its last window's entry, then the rollups, the first through `through` (every window before it is
 * appended), then the flush and the hourly purge, which a full disk needs all the more. Resolves whether the entry is
 * stored.
 */
export async function writeHistoryPeriod(cycle: Cycle, through?: number): Promise<boolean> {
	const history = writableStore();
	if (!history) return false;
	if (rollupsStopped) history.stopping = true;
	const blocked = await writeBlocked(history);
	const full = blocked?.code === 'ENOSPC';
	if ((blocked && !full) || history.closing) return false;
	const stored = !full && (await append(history, cycle));
	if (!history.stopping && !full) {
		try {
			await history.seal();
		} catch (error) {
			if (!history.closing) log.warn('Syncing the first entries of analytics history failed', error);
		}
	}
	for (let tier = 0; tier < history.tiers.length - 1 && !history.stopping && !full; tier++) {
		try {
			await history.rollup(tier, tier === 0 ? through : undefined);
		} catch (error) {
			if (!history.closing) log.warn('Rolling up analytics history failed', error);
		}
	}
	// a tier expires by age whether or not its rollup works
	if (history.stopping || history.closing) return stored;
	try {
		await history.maintain();
	} catch (error) {
		if (!history.closing) log.warn('Flushing or purging analytics history failed', error);
	}
	return stored;
}

let rollupsStopped = false;

/** Shutdown has begun: the running cycle's rollup stops at its next slice; what it appends still lands. */
export function stopHistoryRollups(): void {
	rollupsStopped = true;
	if (store) store.stopping = true;
}

/**
 * A clean stop: `windows` (what main received and no cycle appended, oldest first) are appended and synced, a first
 * entry's cutover is sealed, and the store closes. Call it once the running cycle has settled. Nothing opens the store
 * after this. Resolves the windows no store took.
 */
export async function drainHistoryForExit(windows: Cycle[]): Promise<Set<Cycle>> {
	const history = windows.length ? writableStore() : store;
	unavailable = true;
	if (!history) return new Set(windows);
	history.stopping = true;
	const unstored = new Set<Cycle>();
	// a node that only reads its history has nothing to sync
	const writes = windows.length > 0 || historyConfigured();
	if (writes && (await writeBlocked(history))) for (const cycle of windows) unstored.add(cycle);
	else if (writes) {
		for (const cycle of windows) if (!(await append(history, cycle))) unstored.add(cycle);
		try {
			await history.flushForExit();
		} catch (error) {
			log.warn('Syncing analytics history at shutdown failed', error);
		}
	}
	store = undefined;
	history.close();
	return unstored;
}

/**
 * Shutdown without a drain: no new cycle starts; the running one (whose rollup stops at a slice boundary) finishes
 * first. With no store open there is nothing to wait for.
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
	rollupsStopped = false;
	store = undefined;
}
