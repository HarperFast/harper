import {
	createRecordFilter,
	recordFilterState,
	setRecordFilterRules,
	stopRecordFilterExpiration,
	type RecordFilter,
	type RecordFilterRules,
	type RecordFilterState,
} from '../native/lib/compaction.ts';
import harperLogger from '../utility/logging/harper_logger.ts';

export type { RecordFilter, RecordFilterRules, RecordFilterState };
export { recordFilterState, setRecordFilterRules, stopRecordFilterExpiration };

let unavailable = false;

/**
 * The compaction filter of a table's primary store, the same one on every thread, or undefined when
 * harper.node cannot supply it: compactions then remove nothing and the cleanup scans do all of it.
 */
export function primaryStoreRecordFilter(databasePath: string, storeName: string): RecordFilter | undefined {
	if (unavailable) return;
	try {
		return createRecordFilter(databasePath, storeName);
	} catch (error) {
		unavailable = true;
		harperLogger.warn(
			'RocksDB compactions will not remove expired or deleted records, which the cleanup scans still remove: harper.node did not load its compaction part',
			error
		);
	}
}
