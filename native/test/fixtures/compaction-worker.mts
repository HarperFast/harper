import {
	createRecordFilter,
	recordFilterAddress,
	setRecordFilterRules,
	stopRecordFilterExpiration,
} from '../../lib/compaction.ts';
import { parentPort, workerData } from 'node:worker_threads';

const { database, store, rules, stop } = workerData;
const filter = createRecordFilter(database, store);
if (rules) setRecordFilterRules(filter, rules);
if (stop) stopRecordFilterExpiration(filter);
parentPort!.postMessage(recordFilterAddress(filter));
