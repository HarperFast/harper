import {
	createRecordFilter,
	recordHeader,
	resetRecordFilterExpiration,
	recordFilterState,
	setRecordFilterRules,
	stopRecordFilterExpiration,
	type RecordFilter,
} from '../native/lib/compaction.ts';
import { realpathSync } from 'node:fs';
import harperLogger from '../utility/logging/harper_logger.ts';

export type { RecordFilter };
export { recordFilterState, setRecordFilterRules, stopRecordFilterExpiration };

let available: boolean | undefined;
// databases this thread opened before it had asked whether harper.node loads
let openedBeforeProbe: Set<string> | undefined = new Set();

// rocksdb-js knows a database by its real directory, and refuses a store two different filters: two
// spellings of one path must name one filter
function databaseIdentity(databasePath: string): string {
	try {
		return realpathSync(databasePath);
	} catch {
		return databasePath;
	}
}

/**
 * The compaction filter of a table's primary store, the same one on every thread, or undefined when
 * harper.node cannot supply it: compactions then remove nothing and the cleanup scans do all of it.
 */
export function primaryStoreRecordFilter(databasePath: string, storeName: string): RecordFilter | undefined {
	if (available === undefined) {
		try {
			recordHeader();
			available = true;
		} catch (error) {
			available = false;
			harperLogger.warn(
				'RocksDB compactions will not remove expired or deleted records, which the cleanup scans still remove: harper.node did not load its compaction part',
				error
			);
		}
		const opened = openedBeforeProbe;
		openedBeforeProbe = undefined;
		if (available) for (const identity of opened) resetRecordFilterExpiration(identity);
	}
	// a failure here is not a missing addon: a store opened without its filter would conflict with its other opens
	if (available) return createRecordFilter(databaseIdentity(databasePath), storeName);
}

/**
 * For every open of a database's root: its stores' filters outlive every handle, and a restore can put
 * other files at the same path. No store keeps an expiration rule across the open; each table's cleanup
 * scan turns its own back on. A thread loads harper.node only for its first filter, so an open before
 * that takes effect then, which is still before the thread opens any store with a filter.
 */
export function resetRecordFiltersOnOpen(databasePath: string): void {
	if (available) resetRecordFilterExpiration(databaseIdentity(databasePath));
	else openedBeforeProbe?.add(databaseIdentity(databasePath));
}

let settled = false;

/**
 * Called once this thread has loaded its components and, if it was held for a deployment, been admitted.
 * Until then a table may still be given a source or an index, or its definition be refused with the
 * deployment, and no cleanup scan lets a compaction remove its expired records.
 */
export function tablesAreSettled(): void {
	settled = true;
}

export function areTablesSettled(): boolean {
	return settled;
}
