import { createRecordFilter, recordFilterAddress, type RecordFilterRules } from '../../lib/compaction.ts';
import { parentPort, workerData } from 'node:worker_threads';

parentPort!.postMessage(
	(workerData as RecordFilterRules[]).map((rules) => recordFilterAddress(createRecordFilter(rules)))
);
