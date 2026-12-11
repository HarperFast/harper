// Worker half of auditDedupOldestEntry.test.js; the mocha glob loads this file too, hence the guard.
const { parentPort, workerData } = require('node:worker_threads');

if (workerData?.purgePath) {
	const { RocksDatabase } = require('../rocksdbBindings.mts').rocksdbBindings();
	const rootStore = new RocksDatabase(workerData.purgePath).open();
	try {
		// counted before this handle closes, so the test sees what the purge alone moved
		const log = rootStore.useLog('local');
		const removalsBefore = log._segmentRemovals();
		const purged = rootStore.purgeLogs({ before: workerData.before });
		parentPort.postMessage({ purged, removals: log._segmentRemovals() - removalsBefore });
	} finally {
		rootStore.close();
	}
}
