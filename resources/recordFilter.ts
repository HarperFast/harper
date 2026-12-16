import {
	createRecordFilter,
	recordFilterState,
	setRecordFilterRules,
	stopRecordFilterExpiration,
	type RecordFilter,
} from '../native/lib/compaction.ts';
import harperLogger from '../utility/logging/harper_logger.ts';

export type { RecordFilter };
export { recordFilterState, setRecordFilterRules, stopRecordFilterExpiration };

let available: boolean | undefined;

/**
 * The compaction filter of a table's primary store, the same one on every thread, or undefined when
 * harper.node cannot supply it: compactions then remove nothing and the cleanup scans do all of it.
 */
export function primaryStoreRecordFilter(databasePath: string, storeName: string): RecordFilter | undefined {
	if (available === false) return;
	try {
		const filter = createRecordFilter(databasePath, storeName);
		available = true;
		return filter;
	} catch (error) {
		// once it has supplied a filter, a store opened without one would conflict with its other opens
		if (available) throw error;
		available = false;
		harperLogger.warn(
			'RocksDB compactions will not remove expired or deleted records, which the cleanup scans still remove: harper.node did not load its compaction part',
			error
		);
	}
}
