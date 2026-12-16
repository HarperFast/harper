import { createRecordFilter, recordFilterAddress, type RecordFilterRules } from '../../lib/compaction.ts';
import { parentPort, workerData } from 'node:worker_threads';

// Posts the address of the filter this thread gets for each rule set in workerData.
parentPort!.postMessage(
	(workerData as RecordFilterRules[]).map((rules) => recordFilterAddress(createRecordFilter(rules)))
);
