require('../testUtils');
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { whenNextTransaction } = require('#src/resources/transactionBroadcast');

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
// its own database: a per-key subscriber on any of its tables would route commits through the other branch
const DATABASE = 'commitWakeVisibility';
const TABLE = 'CommitWake';
const ATTRIBUTES = [{ name: 'id', isPrimaryKey: true }, { name: 'name' }];

function recordIdsAfter(auditStore, start) {
	const ids = [];
	for (const entry of auditStore.getRange({ start, exclusiveStart: true, snapshot: false })) ids.push(entry.recordId);
	return ids;
}

function newestKeyOf(auditStore, recordId) {
	let newest;
	for (const entry of auditStore.getRange({ start: 1, snapshot: false }))
		if (entry.recordId === recordId) newest = entry.txnLogKey;
	return newest;
}

describe('whenNextTransaction wakes for another thread’s commit', function () {
	this.timeout(30000);
	let worker;
	let Records;
	const failures = [];
	const replies = [];

	function nextReply(key) {
		return new Promise((resolve, reject) => {
			replies.push({ key, resolve });
			worker.once('error', reject);
		});
	}

	before(async () => {
		setupTestDBPath();
		Records = table({ database: DATABASE, table: TABLE, audit: true, attributes: ATTRIBUTES });
		worker = new Worker(__dirname + '/fixtures/commitWakeWriter.cjs', {
			workerData: { database: DATABASE, tableName: TABLE, attributes: ATTRIBUTES, noServerStart: true },
		});
		worker.on('message', (message) => {
			if (message.error) failures.push(message.error);
			const index = replies.findIndex(({ key }) => message[key]);
			if (index >= 0) replies.splice(index, 1)[0].resolve(message);
		});
		await nextReply('ready');
	});

	after(() => worker?.terminate());

	it('a commit announced after this thread renewed its read snapshot is visible to the woken reader', async () => {
		const { auditStore } = Records;
		const settled = new Int32Array(new SharedArrayBuffer(4));
		let staleBeforeSecondWake;
		// another commit (the worker's table setup) can wake the first waiter; commit 1's wake is the one that shows it
		const waitForCommitOne = () =>
			whenNextTransaction(auditStore).then(() => {
				const afterFirst = newestKeyOf(auditStore, 1);
				if (afterFirst === undefined) return waitForCommitOne();
				// That read renewed this thread's snapshot after commit 1. Holding this turn until commit 2's notification
				// is queued here gets it dispatched before lmdb-js's own timer can reset that snapshot.
				const secondWake = whenNextTransaction(auditStore);
				worker.postMessage({ id: 2, settled: settled.buffer, notifications: 2 });
				assert.equal(Atomics.wait(settled, 0, 0, 10000), 'ok', 'commit 2 settled');
				staleBeforeSecondWake = !recordIdsAfter(auditStore, afterFirst).includes(2);
				return secondWake.then(() => recordIdsAfter(auditStore, afterFirst));
			});
		const secondWakeScan = waitForCommitOne();
		const armed = nextReply('armed');
		worker.postMessage({ arm: true });
		await armed;
		worker.postMessage({ id: 1 });
		const seen = await secondWakeScan;
		assert.deepEqual(failures, []);
		assert.equal(Atomics.load(settled, 0), 1, 'commit 2 succeeded');
		// LMDB serves reads from a cached per-thread snapshot; without a stale one this test proves nothing
		if (isLMDB) assert.ok(staleBeforeSecondWake, 'the snapshot renewed after commit 1 does not show commit 2');
		assert.deepEqual(seen, [2]);
	});
});
