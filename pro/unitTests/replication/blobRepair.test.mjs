import assert from 'node:assert';
import { repairBlobsWhereConnected } from '#src/pro/replication/blobRepair';

describe('repairBlobsWhereConnected (harper-pro#684)', () => {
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
		assert.deepEqual(total, { checked: 5, repaired: 3, failed: 2, noConnection: 0 });
	});

	it('goes on to the next worker when one fails or exits mid-sweep', async () => {
		const order = [];
		const total = await repairBlobsWhereConnected('data', {
			owners: () => [{ threadId: 1 }, { threadId: 2 }],
			runOnWorker: async (worker) => {
				order.push(worker.threadId);
				if (worker.threadId === 1) throw new Error('worker 1 exited during blob repair of data');
				return result(4, 4);
			},
		});
		assert.deepEqual(order, [1, 2]);
		assert.deepEqual(total, { checked: 4, repaired: 4, failed: 0, noConnection: 0 });
	});
});
