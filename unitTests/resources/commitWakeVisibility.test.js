require('../testUtils');
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const { setTimeout: delay } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { closeDatabase, table } = require('#src/resources/databases');
const { DatabaseClosingError } = require('#src/utility/errors/hdbError');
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

function delivery(subscription, id) {
	return new Promise((resolve) => subscription.on('data', (event) => event.id === id && resolve(true)));
}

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

	it('a pass on a thread with no waiter delivers a commit announced after this thread renewed its snapshot', async () => {
		const database = 'commitWakePassSnapshot';
		const Records = await openTable(database);
		const { auditStore } = Records;
		const settled = new Int32Array(new SharedArrayBuffer(4));
		let staleBeforePass;
		let resetTimerRan = false;
		let timerRanBeforeDelivery;
		let fired = false;
		// Registered before the subscription's listener, so that listener receives commit 2 in the same dispatch as
		// commit 1, and the pass commit 1 schedules runs with the snapshot this listener renewed.
		auditStore.on('committed', () => {
			if (fired) return;
			auditStore.resetReadTxn?.();
			const afterFirst = newestKeyOf(auditStore, 1);
			if (afterFirst === undefined) return;
			fired = true;
			setTimeout(() => (resetTimerRan = true), 0);
			worker.postMessage({ database, id: 2, settled: settled.buffer, notifications: 2 });
			assert.notEqual(Atomics.wait(settled, 0, 0, 10000), 'timed-out', 'commit 2 settled');
			assert.equal(Atomics.load(settled, 0), 1, 'commit 2 succeeded');
			staleBeforePass = !recordIdsAfter(auditStore, afterFirst).includes(2);
		});
		const subscription = await Records.subscribe({ isCollection: true });
		try {
			subscription.on('data', (event) => {
				if (event.id === 2) timerRanBeforeDelivery = resetTimerRan;
			});
			const second = delivery(subscription, 2);
			await request({ arm: true, database }, 'armed');
			worker.postMessage({ database, id: 1 });
			const delivered = await Promise.race([second, delay(WAKE_TIMEOUT_MS).then(() => false), workerFailure]);
			if (isLMDB) {
				assert.ok(staleBeforePass, 'the snapshot renewed after commit 1 does not show commit 2');
				assert.equal(timerRanBeforeDelivery, false, "commit 2 was delivered before lmdb-js's own reset could run");
			}
			assert.equal(delivered, true, 'commit 2 was delivered with no later commit');
		} finally {
			subscription.end();
		}
	});

	it('the first wait on a thread that already has the listener drops a snapshot renewed before a commit', async () => {
		const database = 'commitWakeFirstWait';
		const Records = await openTable(database);
		const { auditStore } = Records;
		(await Records.subscribe({ isCollection: true })).end();
		assert.ok(auditStore.hasSubscriptionCommitListener && !auditStore.nextTransaction, 'listener but no promise');
		await request({ arm: true, database }, 'armed');
		await request({ database, id: 1 }, 'committed');
		const settled = new Int32Array(new SharedArrayBuffer(4));
		auditStore.resetReadTxn?.();
		const afterFirst = newestKeyOf(auditStore, 1);
		worker.postMessage({ database, id: 2, settled: settled.buffer, notifications: 2 });
		assert.notEqual(Atomics.wait(settled, 0, 0, 10000), 'timed-out', 'commit 2 settled');
		assert.equal(Atomics.load(settled, 0), 1, 'commit 2 succeeded');
		const staleBeforeWait = !recordIdsAfter(auditStore, afterFirst).includes(2);
		whenNextTransaction(auditStore);
		const seen = recordIdsAfter(auditStore, afterFirst);
		if (isLMDB) assert.ok(staleBeforeWait, 'the snapshot renewed after commit 1 does not show commit 2');
		assert.deepEqual(seen, [2]);
	});

	it('a commit still wakes the waiter when the last subscriber ends before its scheduled pass runs', async () => {
		const Records = await openTable('commitWakeDrain');
		const { auditStore } = Records;
		const subscription = await Records.subscribe({ isCollection: true });
		let resolveTaken;
		const taken = new Promise((resolve) => (resolveTaken = resolve));
		let notices = 0;
		let awaitingCommitOne = false;
		// runs after the subscriber's listener scheduled commit 1's pass, and before that pass
		auditStore.on('committed', () => {
			notices++;
			if (!awaitingCommitOne || subscription.closed) return;
			auditStore.resetReadTxn?.();
			if (newestKeyOf(auditStore, 1) === undefined) return;
			const wake = whenNextTransaction(auditStore);
			subscription.end();
			resolveTaken({ wake });
		});
		await request({ arm: true, database: 'commitWakeDrain' }, 'armed');
		// the worker went quiet; so must this thread, with the marker's notice in, or an older notice could stand in
		const deadline = Date.now() + WAKE_TIMEOUT_MS;
		for (let seen = -1; seen !== notices || notices === 0;) {
			assert.ok(Date.now() < deadline, 'the marker write was announced on this thread');
			seen = notices;
			await delay(20);
		}
		awaitingCommitOne = true;
		await request({ database: 'commitWakeDrain', id: 1 }, 'committed');
		const taking = await Promise.race([taken, delay(WAKE_TIMEOUT_MS).then(() => undefined), workerFailure]);
		assert.ok(taking, 'commit 1 was announced');
		assert.equal(await Promise.race([wokenWithin(taking.wake), workerFailure]), true);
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

	it('waiting on a closed audit store throws instead of returning a promise nothing settles', async () => {
		const database = 'commitWakeClosed';
		const { auditStore } = table({ database, table: TABLE, audit: true, attributes: ATTRIBUTES });
		await closeDatabase(database, { requireClosed: true });
		assert.throws(() => whenNextTransaction(auditStore), DatabaseClosingError);
	});

	it('another thread’s commit wakes a waiter on a thread whose same-thread pass ran first', async () => {
		const Records = await openTable('commitWakeSameThread');
		const { auditStore } = Records;
		const subscription = await Records.subscribe({ isCollection: true, crossThreads: false });
		try {
			const first = delivery(subscription, 1);
			await Records.put(1, { name: 'commit 1' });
			assert.equal(await Promise.race([first, delay(WAKE_TIMEOUT_MS).then(() => false)]), true, 'the pass ran');
			assert.ok(!auditStore.hasSubscriptionCommitListener, 'no cross-thread listener before the waiter');
			const wake = whenNextTransaction(auditStore);
			await request({ database: 'commitWakeSameThread', id: 2 }, 'committed');
			assert.equal(await Promise.race([wokenWithin(wake), workerFailure]), true);
		} finally {
			subscription.end();
		}
	});
});
