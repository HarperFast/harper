// Worker half of auditDedupOldestEntry.test.js; the mocha glob loads this file too, hence the guard.
const { parentPort, workerData } = require('node:worker_threads');

if (workerData?.purgePath) {
	const { RocksDatabase } = require('../rocksdbBindings.mts').rocksdbBindings();
	const rootStore = new RocksDatabase(workerData.purgePath).open();
	try {
		parentPort.postMessage(rootStore.purgeLogs({ before: workerData.before }));
	} finally {
		rootStore.close();
	}
}
