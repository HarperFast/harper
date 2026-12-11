import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import {
	noteRepairAlive,
	noteRepairResult,
	registerRepairOperation,
	repairBlobsWhereConnected,
	repairOnWorker,
	startBlobRepair,
} from '#src/pro/replication/blobRepair';
import { liveRepairBlockedBySweep, sweepRepairTargets } from '#src/pro/replication/replicationConnection';

describe('repairBlobsWhereConnected (harper-pro#684)', () => {
	const twoWorkers = [{ threadId: 1 }, { threadId: 2 }];
	const result = (checked, repaired, noConnection = 0) => ({
		checked,
		repaired,
		failed: checked - repaired,
		noConnection,
	});

	it('sweeps on this thread when no worker owns a subscription for the database', async () => {
		const calls = [];
		const total = await repairBlobsWhereConnected('data', {
			owners: () => [],
			runLocal: async (db) => {
				calls.push(db);
				return result(2, 1);
			},
			runOnWorker: async () => assert.fail('no worker owns a subscription'),
		});
		assert.deepEqual(calls, ['data']);
		assert.deepEqual(total, result(2, 1));
	});

	it('sweeps on each owning worker in turn, never two at once, and totals the passes', async () => {
		const workers = [{ threadId: 1 }, { threadId: 2 }, { threadId: 3 }];
		const order = [];
		let running = 0;
		const passes = new Map([
			[1, result(5, 2)],
			[2, result(3, 1)],
			[3, result(2, 0)],
		]);
		const total = await repairBlobsWhereConnected('data', {
			owners: (db) => (db === 'data' ? workers : []),
			runLocal: async () => assert.fail('workers own the subscriptions'),
			runOnWorker: async (worker, db) => {
				assert.equal(db, 'data');
				assert.equal(running++, 0, 'a second sweep started before the first finished');
				order.push(worker.threadId);
				await new Promise((resolve) => setImmediate(resolve));
				running--;
				return passes.get(worker.threadId);
			},
		});
		assert.deepEqual(order, [1, 2, 3]);
		assert.deepEqual(total, { checked: 5, repaired: 3, failed: 2, noConnection: 0, workersFailed: 0 });
	});

	it('goes on to the next worker when one fails or exits mid-sweep', async () => {
		const order = [];
		const total = await repairBlobsWhereConnected('data', {
			owners: () => twoWorkers,
			runOnWorker: async (worker) => {
				order.push(worker.threadId);
				if (worker.threadId === 1) throw new Error('worker 1 exited during blob repair of data');
				return result(4, 4);
			},
		});
		assert.deepEqual(order, [1, 2]);
		assert.deepEqual(total, {
			checked: 4,
			repaired: 4,
			failed: 0,
			noConnection: 0,
			workersFailed: 1,
			incomplete: true,
		});
	});

	it('keeps what an interrupted pass reported repairing, and marks the totals incomplete', async () => {
		const total = await repairBlobsWhereConnected('data', {
			owners: () => [{ threadId: 1 }],
			runOnWorker: async () => {
				throw Object.assign(new Error('worker 1 exited during blob repair of data'), { partial: result(3, 2) });
			},
		});
		assert.equal(total.repaired, 2, 'the repairs a worker made before it died dropped out of the totals');
		assert.equal(total.checked, 3);
		assert.equal(total.incomplete, true);
	});

	it('stops once as many passes have failed as there were owners', async () => {
		let next = 1;
		const order = [];
		const total = await repairBlobsWhereConnected('data', {
			owners: () => [{ threadId: next }],
			runOnWorker: async (worker) => {
				order.push(worker.threadId);
				next++;
				throw new Error('worker crashed');
			},
		});
		assert.deepEqual(order, [1]);
		assert.equal(total.workersFailed, 1);
	});

	it('reports the last completed pass as failed, not records that healed or were deleted', async () => {
		const passes = [result(5, 1), { checked: 4, repaired: 1, failed: 2, noConnection: 0 }];
		const total = await repairBlobsWhereConnected('data', {
			owners: () => twoWorkers,
			runOnWorker: async () => passes.shift(),
		});
		assert.deepEqual(total, { checked: 5, repaired: 2, failed: 2, noConnection: 0, workersFailed: 0 });
	});

	it('sweeps a worker that took over the subscriptions mid-sweep, once each', async () => {
		const [w1, w2, w3] = [{ threadId: 1 }, { threadId: 2 }, { threadId: 3 }];
		let current = [w1, w2];
		const order = [];
		await repairBlobsWhereConnected('data', {
			owners: () => current,
			runOnWorker: async (worker) => {
				order.push(worker.threadId);
				if (worker === w1) current = [w1, w3];
				return result(1, 0);
			},
		});
		assert.deepEqual(order, [1, 3]);
	});

	it('keeps earlier failures that a pass stopped for want of a connection did not retry', async () => {
		const passes = [result(10, 2), { checked: 1, repaired: 0, failed: 0, noConnection: 1 }];
		const total = await repairBlobsWhereConnected('data', {
			owners: () => twoWorkers,
			runOnWorker: async () => passes.shift(),
		});
		assert.deepEqual(total, { checked: 10, repaired: 2, failed: 8, noConnection: 1, workersFailed: 0 });
	});

	it('takes what a stopped pass repaired off the earlier failures', async () => {
		const passes = [result(10, 2), { checked: 5, repaired: 4, failed: 0, noConnection: 1 }];
		const total = await repairBlobsWhereConnected('data', {
			owners: () => twoWorkers,
			runOnWorker: async () => passes.shift(),
		});
		assert.deepEqual(total, { checked: 10, repaired: 6, failed: 4, noConnection: 1, workersFailed: 0 });
	});
});

describe('repairOnWorker (harper-pro#684)', () => {
	function fakeWorker(postMessage = () => {}) {
		const worker = new EventEmitter();
		worker.threadId = 7;
		worker.postMessage = postMessage;
		return worker;
	}

	it('tells a worker that stops answering to stop, and holds the pass until it exits', async () => {
		const posted = [];
		const worker = fakeWorker((message) => posted.push(message));
		let settled = false;
		const pass = repairOnWorker(worker, 'data', 60).finally(() => (settled = true));
		await new Promise((resolve) => setTimeout(resolve, 250));
		assert.deepEqual(
			posted.map((message) => message.type),
			['repair-blob-data', 'repair-blob-data-cancel']
		);
		assert.equal(posted[1].requestId, posted[0].requestId);
		assert.equal(settled, false, 'the pass was released before the cancelled worker stopped');
		noteRepairAlive({
			requestId: posted[0].requestId,
			progress: { checked: 2, repaired: 1, failed: 0, noConnection: 0 },
		});
		worker.emit('exit', 1);
		const error = await pass.catch((rejection) => rejection);
		assert.match(error.message, /exited during blob repair of data/);
		assert.equal(error.partial.repaired, 1, 'the repairs the worker reported did not ride on the rejection');
		assert.equal(worker.listenerCount('exit'), 0);
	});

	it("keeps a pass's reported repairs when the worker answers with an error", async () => {
		let requestId;
		const worker = fakeWorker((message) => (requestId ??= message.requestId));
		const pass = repairOnWorker(worker, 'data');
		noteRepairAlive({ requestId, progress: { checked: 2, repaired: 1, failed: 0, noConnection: 0 } });
		noteRepairResult({ requestId, error: 'boom' });
		const error = await pass.catch((rejection) => rejection);
		assert.match(error.message, /boom/);
		assert.equal(error.partial?.repaired, 1, "the error reply dropped the pass's reported repairs");
	});

	it('keeps waiting on a worker that keeps reporting it is alive', async () => {
		const posted = [];
		const worker = fakeWorker((message) => posted.push(message));
		const pass = repairOnWorker(worker, 'data', 500);
		const alive = setInterval(() => noteRepairAlive({ requestId: posted[0].requestId }), 10);
		await new Promise((resolve) => setTimeout(resolve, 1200));
		clearInterval(alive);
		assert.deepEqual(
			posted.map((message) => message.type),
			['repair-blob-data'],
			'a worker that kept reporting it was alive was told to stop'
		);
		worker.emit('exit', 0);
		await assert.rejects(pass, /exited during blob repair of data/);
	});

	it('rejects at once for a worker that exited while an earlier pass ran', async () => {
		const worker = new Worker('process.exit(0)', { eval: true });
		await new Promise((resolve, reject) => {
			const deadline = setTimeout(() => reject(new Error('the worker did not exit')), 10_000);
			worker.once('exit', () => resolve(clearTimeout(deadline)));
		});
		assert.equal(worker.threadId, -1);
		await assert.rejects(repairOnWorker(worker, 'data'), /exited before blob repair of data/);
	});

	it('rejects when the worker exits mid-sweep, and stops listening for its exit', async () => {
		const worker = fakeWorker();
		const pending = repairOnWorker(worker, 'data');
		assert.equal(worker.listenerCount('exit'), 1);
		worker.emit('exit', 1);
		await assert.rejects(pending, /exited during blob repair of data/);
		assert.equal(worker.listenerCount('exit'), 0);
	});

	it('rejects and cleans up when the request cannot be posted', async () => {
		const worker = fakeWorker(() => {
			throw new Error('port closed');
		});
		await assert.rejects(repairOnWorker(worker, 'data'), /port closed/);
		assert.equal(worker.listenerCount('exit'), 0);
	});
});

describe('registerRepairOperation (harper#4831)', () => {
	it('registers repair_blob_data on the main thread only', () => {
		const registered = [];
		const server = { registerOperation: (operation) => registered.push(operation.name) };
		registerRepairOperation(server, false);
		assert.deepEqual(registered, [], 'a worker registered the operation and could admit its own sweep');
		registerRepairOperation(server, true);
		assert.deepEqual(registered, ['repair_blob_data']);
	});
});

describe('startBlobRepair (harper-pro#684)', () => {
	it('refuses a second sweep of a database while one runs, and allows one after it ends', async () => {
		let finish;
		const runs = [];
		const run = (db) => {
			runs.push(db);
			return new Promise((resolve) => (finish = resolve));
		};
		startBlobRepair('data', run);
		assert.throws(
			() => startBlobRepair('data', run),
			(error) => error.statusCode === 409
		);
		startBlobRepair('other', async (db) => runs.push(db));
		finish();
		await new Promise((resolve) => setImmediate(resolve));
		startBlobRepair('data', async (db) => runs.push(db));
		assert.deepEqual(runs, ['data', 'other', 'data']);
	});
});

describe('sweepRepairTargets (harper-pro#684)', () => {
	const targets = [{ stored: true }];

	it('streams into the stored file only for the same version from the same origin', () => {
		assert.equal(
			sweepRepairTargets(
				{ version: 5, originNode: 'a' },
				{ repairTargets: targets, repairVersion: 5, repairOrigin: 'a' }
			),
			targets
		);
	});

	it('saves fresh for another version or another origin at the same version', () => {
		assert.equal(
			sweepRepairTargets(
				{ version: 6, originNode: 'a' },
				{ repairTargets: targets, repairVersion: 5, repairOrigin: 'a' }
			),
			undefined
		);
		assert.equal(
			sweepRepairTargets(
				{ version: 5, originNode: 'b' },
				{ repairTargets: targets, repairVersion: 5, repairOrigin: 'a' }
			),
			undefined
		);
	});

	it('fails closed when either side of the tie is unknown', () => {
		assert.equal(
			sweepRepairTargets({ version: undefined, originNode: 'a' }, { repairTargets: targets, repairOrigin: 'a' }),
			undefined
		);
		assert.equal(
			sweepRepairTargets(
				{ version: 5, originNode: null },
				{ repairTargets: targets, repairVersion: 5, repairOrigin: null }
			),
			undefined
		);
		assert.equal(
			sweepRepairTargets({ version: 5, originNode: 'a' }, { repairVersion: 5, repairOrigin: 'a' }),
			undefined
		);
	});
});

describe('liveRepairBlockedBySweep (harper#4831)', () => {
	it('blocks a live repair on a swept stream bound to any file but its own target', () => {
		assert.equal(liveRepairBlockedBySweep(false, 'stored', 'fresh', true), true, 'a fresh file the sweep saved');
		assert.equal(liveRepairBlockedBySweep(false, 'stored-2', 'stored-1', true), true, "another record's repair");
	});

	it('lets every other delivery through', () => {
		assert.equal(liveRepairBlockedBySweep(true, 'stored', 'fresh', true), false, 'the sweep itself');
		assert.equal(liveRepairBlockedBySweep(false, undefined, 'fresh', true), false, 'no stored file to repair');
		assert.equal(liveRepairBlockedBySweep(false, 'stored', undefined, true), false, 'no file on the stream yet');
		assert.equal(liveRepairBlockedBySweep(false, 'stored', 'stored', true), false, 'the sweep is repairing its target');
		assert.equal(liveRepairBlockedBySweep(false, 'stored', 'fresh', false), false, 'a stream no sweep touched');
	});
});
