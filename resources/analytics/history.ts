import { isMainThread } from 'node:worker_threads';
import { join } from 'node:path';
import harperLogger from '../../utility/logging/harper_logger.ts';
import { get as envGet } from '../../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS } from '../../utility/hdbTerms.ts';
import { resolveDatabaseStorageRoot } from '../databases.ts';
import { HistoryStore, tiersFrom, type Cycle, type Tier } from './historyStore.ts';
import { historyConfigured } from './historyConfig.ts';

const log = harperLogger.forComponent('analytics');

// Backticks keep the name from ever being a database's (schemaRegex excludes them), and the store sits one directory
// down, so no database scan, this release's or an older one's, takes it for a database: they open only a directory
// that itself holds CURRENT and MANIFEST files.
export const HISTORY_DIR = '`analytics`';

let store: HistoryStore | undefined;
let unavailable = false;
let tiersOverride: Tier[] | undefined;

export function historyStorePath(): string {
	return join(resolveDatabaseStorageRoot(HISTORY_DIR), HISTORY_DIR, 'history');
}

/** The open store, or undefined when history is not active here: off, on a worker, or not openable in this process. */
export function getHistoryStore(): HistoryStore | undefined {
	if (unavailable || !isMainThread || !historyConfigured()) return undefined;
	if (store) return store;
	try {
		store = new HistoryStore(
			historyStorePath(),
			tiersOverride ?? tiersFrom(envGet(CONFIG_PARAMS.ANALYTICS_HISTORYTIERS))
		);
	} catch (error) {
		unavailable = true;
		log.error('Analytics history could not be opened; analytics keeps using hdb_analytics', error);
	}
	return store;
}

export async function writeHistoryCycle(cycle: Cycle): Promise<void> {
	const history = getHistoryStore();
	if (!history || history.closing) return;
	try {
		await history.writeCycle(cycle);
	} catch (error) {
		log.warn('Writing analytics history failed; this aggregation period is missing from it', error);
	}
	try {
		for (let tier = 0; tier < history.tiers.length - 1 && !history.closing; tier++) await history.rollup(tier);
		if (!history.closing) await history.maintain();
	} catch (error) {
		log.warn('Rolling up analytics history failed', error);
	}
}

/** Shutdown: no new cycle starts; the running one (whose rollup stops at a slice boundary) finishes first. */
export async function closeHistoryStore(running?: Promise<unknown>): Promise<void> {
	unavailable = true;
	const closing = store;
	if (!closing) return;
	closing.closing = true;
	await running?.catch(() => {});
	store = undefined;
	await closing.close();
}

/** Tests and the benchmark: shorter tiers, or a fresh start after closing. */
export function resetHistoryForTests(tiers?: Tier[]): void {
	tiersOverride = tiers;
	unavailable = false;
	store = undefined;
}
