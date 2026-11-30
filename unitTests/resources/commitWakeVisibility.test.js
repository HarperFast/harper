require('../testUtils');
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const { setTimeout: delay } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { addSubscription, whenNextTransaction } = require('#src/resources/transactionBroadcast');

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
const TABLE = 'CommitWake';
const ATTRIBUTES = [{ name: 'id', isPrimaryKey: true }, { name: 'name' }];
const WAKE_TIMEOUT_MS = 5000;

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

function wokenWithin(wake) {
	return Promise.race([wake.then(() => true), delay(WAKE_TIMEOUT_MS).then(() => false)]);
}

// Each test has its own database, so a subscriber or listener one test adds cannot route another's commits.
describe('whenNextTransaction wakes for another thread’s commit', function () {
	this.timeout(30000);
	let worker;
	let replies = [];
	let rejectFailure;
	let workerFailure;

	function request(message, key) {
		return new Promise((resolve, reject) => {
			replies.push({ key, resolve, reject });
			worker.postMessage(message);
		});
	}

	async function openTable(database) {
		const Records = table({ database, table: TABLE, audit: true, attributes: ATTRIBUTES });
		await Records.primaryStore.committed;
		await request({ open: true, database, table: TABLE, attributes: ATTRIBUTES }, 'opened');
		return Records;
	}

	before(async () => {
		setupTestDBPath();
		workerFailure = new Promise((_resolve, reject) => (rejectFailure = reject));
		workerFailure.catch(() => {});
		worker = new Worker(__dirname + '/fixtures/commitWakeWriter.cjs', { workerData: { noServerStart: true } });
		const ready = new Promise((resolve) => replies.push({ key: 'ready', resolve }));
		worker.on('message', (message) => {
			if (message.error) {
				const failure = new Error(`worker: ${message.error}`);
				for (const { reject } of replies.splice(0)) reject?.(failure);
				rejectFailure(failure);
				return;
			}
			const index = replies.findIndex(({ key }) => message[key] !== undefined);
			if (index >= 0) replies.splice(index, 1)[0].resolve(message);
		});
		worker.on('error', (error) => rejectFailure(error));
		await ready;
	});

	after(() => worker?.terminate());

	it('a read the woken waiter begins sees a commit announced after this thread renewed its snapshot', async () => {
		const database = 'commitWakeVisibility';
		const { auditStore } = await openTable(database);
		const settled = new Int32Array(new SharedArrayBuffer(4));
		let staleBeforeSecondWake;
		let resetTimerRan = false;
		// another commit can wake the first waiter; commit 1's wake is the one that shows it
		const waitForCommitOne = () =>
			whenNextTransaction(auditStore).then(() => {
				const afterFirst = newestKeyOf(auditStore, 1);
				if (afterFirst === undefined) return waitForCommitOne();
				// due with the reset lmdb-js scheduled when that read renewed the snapshot
				setTimeout(() => (resetTimerRan = true), 0);
				// That read renewed this thread's snapshot after commit 1. Holding this turn until commit 2's notification
				// is queued here gets it dispatched before lmdb-js's own timer can reset that snapshot.
				const secondWake = whenNextTransaction(auditStore);
				worker.postMessage({ database, id: 2, settled: settled.buffer, notifications: 2 });
				assert.notEqual(Atomics.wait(settled, 0, 0, 10000), 'timed-out', 'commit 2 settled');
				assert.equal(Atomics.load(settled, 0), 1, 'commit 2 succeeded');
				staleBeforeSecondWake = !recordIdsAfter(auditStore, afterFirst).includes(2);
				return secondWake.then(() => ({ seen: recordIdsAfter(auditStore, afterFirst), resetTimerRan }));
			});
		const secondWakeScan = waitForCommitOne();
		await request({ arm: true, database }, 'armed');
		worker.postMessage({ database, id: 1 });
		const { seen, resetTimerRan: timerRanBeforeWake } = await Promise.race([secondWakeScan, workerFailure]);
		if (isLMDB) {
			assert.ok(staleBeforeSecondWake, 'the snapshot renewed after commit 1 does not show commit 2');
			assert.ok(!timerRanBeforeWake, "commit 2's wake arrived before lmdb-js's own reset could run");
		}
		assert.deepEqual(seen, [2]);
	});

	it('a commit still wakes the waiter when the last subscriber ends before its scheduled pass runs', async () => {
		const Records = await openTable('commitWakeDrain');
		const { auditStore } = Records;
		const subscription = await Records.subscribe({ isCollection: true });
		const wake = whenNextTransaction(auditStore);
		// runs after the subscriber listener that scheduled the pass, and before that pass
		auditStore.on('committed', () => subscription.end());
		await request({ database: 'commitWakeDrain', id: 1 }, 'committed');
		assert.equal(await Promise.race([wokenWithin(wake), workerFailure]), true);
	});

	it('a pass that cannot open the log still lets the next commit wake a waiter', async function () {
		// the pass opens an LMDB range itself; RocksDB passes in its reusable one
		if (!isLMDB) this.skip();
		const Records = await openTable('commitWakeOpenFailure');
		const { auditStore } = Records;
		const subscription = await Records.subscribe({ isCollection: true });
		try {
			const getRange = auditStore.getRange;
			auditStore.getRange = function () {
				auditStore.getRange = getRange;
				throw new Error('injected range failure');
			};
			const first = whenNextTransaction(auditStore);
			await request({ database: 'commitWakeOpenFailure', id: 1 }, 'committed');
			assert.equal(await Promise.race([wokenWithin(first), workerFailure]), true, 'the failed pass wakes');
			assert.equal(auditStore.getRange, getRange, 'the pass tried to open the log');
			const second = whenNextTransaction(auditStore);
			await request({ database: 'commitWakeOpenFailure', id: 2 }, 'committed');
			assert.equal(await Promise.race([wokenWithin(second), workerFailure]), true, 'the next commit wakes');
		} finally {
			subscription.end();
		}
	});

	it('a subscribe whose drain cannot open the log still fails', async function () {
		if (!isLMDB) this.skip();
		const Records = await openTable('commitWakeRegistrationFailure');
		const { auditStore } = Records;
		const first = await Records.subscribe({ isCollection: true });
		const getRange = auditStore.getRange;
		let second;
		try {
			auditStore.getRange = function () {
				auditStore.getRange = getRange;
				throw new Error('injected range failure');
			};
			assert.throws(() => (second = addSubscription(Records, null, () => {}, 0, {})), /injected range failure/);
		} finally {
			auditStore.getRange = getRange;
			second?.end();
			first.end();
		}
	});

	it('another thread’s commit wakes a waiter whose promise a same-thread pass created', async () => {
		const Records = await openTable('commitWakeSameThread');
		const { auditStore } = Records;
		const subscription = await Records.subscribe({ isCollection: true, crossThreads: false });
		try {
			// on base this pass created the promise, and the waiter below then skipped the cross-thread listener
			await Records.put(1, { name: 'commit 1' });
			await delay(50);
			assert.ok(!auditStore.hasSubscriptionCommitListener, 'no cross-thread listener before the waiter');
			const wake = whenNextTransaction(auditStore);
			await request({ database: 'commitWakeSameThread', id: 2 }, 'committed');
			assert.equal(await Promise.race([wokenWithin(wake), workerFailure]), true);
		} finally {
			subscription.end();
		}
	});
});
