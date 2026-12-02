// The backfill queue's contract, with fake attempts: the in-place repair itself is covered by
// blobRepair.test.mjs and the cluster suite.

import assert from 'node:assert';
import sinon from 'sinon';
import { createBlobBackfillQueue, blobBackfillKey } from '#src/pro/replication/blobBackfill';

const request = (id, extra = {}) => ({ database: 'data', table: 'Thing', id, ...extra });

describe('createBlobBackfillQueue (harper#2134)', () => {
	let clock;
	beforeEach(() => {
		clock = sinon.useFakeTimers();
	});
	afterEach(() => {
		clock?.restore();
	});

	it('keys a record by database, table and the typed id, BigInt included', () => {
		assert.notStrictEqual(blobBackfillKey(request(1)), blobBackfillKey(request('1')));
		assert.strictEqual(blobBackfillKey(request([1, 'a'])), blobBackfillKey(request([1, 'a'])));
		assert.strictEqual(blobBackfillKey(request([1n, 'a'])), blobBackfillKey(request([1n, 'a'])));
		assert.notStrictEqual(blobBackfillKey(request([1n, 'a'])), blobBackfillKey(request([1, 'a'])));
		assert.notStrictEqual(blobBackfillKey(request(1n)), blobBackfillKey(request(1)));
		assert.notStrictEqual(blobBackfillKey(request(1)), blobBackfillKey({ ...request(1), table: 'Other' }));
		assert.notStrictEqual(blobBackfillKey(request(1)), blobBackfillKey({ ...request(1), database: 'other' }));
	});

	it('runs one attempt per admitted key and deduplicates a key already pending', async () => {
		const attempts = [];
		const queue = createBlobBackfillQueue({
			attempt: async (req, n) => {
				attempts.push([req.id, n]);
				return 'repaired';
			},
		});
		assert.strictEqual(queue.schedule(request(1)), 'queued');
		assert.strictEqual(queue.schedule(request(1)), 'duplicate');
		await clock.tickAsync(0);
		assert.deepStrictEqual(attempts, [[1, 1]]);
		assert.strictEqual(queue.stats().pending, 0);
	});

	it('retries with a growing delay and gives up after maxAttempts', async () => {
		const attempts = [];
		const settled = [];
		const queue = createBlobBackfillQueue({
			attempt: async (req, n) => {
				attempts.push(n);
				return 'retry';
			},
			maxAttempts: 3,
			retryDelayMs: 100,
			onSettled: (req, outcome, n) => settled.push([outcome, n]),
		});
		queue.schedule(request(1));
		await clock.tickAsync(0);
		assert.deepStrictEqual(attempts, [1]);
		await clock.tickAsync(99);
		assert.deepStrictEqual(attempts, [1], 'the first retry waits the full delay');
		await clock.tickAsync(1);
		assert.deepStrictEqual(attempts, [1, 2]);
		await clock.tickAsync(199);
		assert.deepStrictEqual(attempts, [1, 2], 'the second retry waits twice the delay');
		await clock.tickAsync(1);
		assert.deepStrictEqual(attempts, [1, 2, 3]);
		assert.deepStrictEqual(settled, [['exhausted', 3]]);
		assert.strictEqual(queue.stats().pending, 0);
	});

	it('does not re-admit a settled key during its cooldown, and admits it after', async () => {
		const queue = createBlobBackfillQueue({ attempt: async () => 'unrepairable', cooldownMs: 1000 });
		queue.schedule(request(1));
		await clock.tickAsync(0);
		assert.strictEqual(queue.schedule(request(1)), 'cooling');
		await clock.tickAsync(1000);
		assert.strictEqual(queue.schedule(request(1)), 'queued');
	});

	it('drops beyond maxPending and reports it, and keeps the cooldown set within the bound', async () => {
		let release;
		const gate = new Promise((resolve) => {
			release = resolve;
		});
		const dropped = [];
		const queue = createBlobBackfillQueue({
			attempt: () => gate.then(() => 'repaired'),
			maxPending: 2,
			concurrency: 1,
			onDropped: (req) => dropped.push(req.id),
		});
		assert.strictEqual(queue.schedule(request(1)), 'queued');
		assert.strictEqual(queue.schedule(request(2)), 'queued');
		assert.strictEqual(queue.schedule(request(3)), 'dropped');
		assert.deepStrictEqual(dropped, [3]);
		assert.strictEqual(queue.stats().dropped, 1);
		release();
		await clock.tickAsync(0);
		assert.strictEqual(queue.stats().pending, 0);
		assert.ok(queue.stats().cooling <= 2);
		assert.strictEqual(queue.schedule(request(3)), 'queued', 'a dropped key was never admitted, so it is not cooling');
	});

	it('runs at most `concurrency` attempts at once, and an attempt that throws settles as an error', async () => {
		let inFlight = 0;
		let peak = 0;
		const resolvers = [];
		const settled = [];
		const queue = createBlobBackfillQueue({
			attempt: (req) =>
				new Promise((resolve, reject) => {
					inFlight++;
					peak = Math.max(peak, inFlight);
					resolvers.push(() => {
						inFlight--;
						if (req.id === 2) reject(new Error('boom'));
						else resolve('repaired');
					});
				}),
			concurrency: 2,
			onSettled: (req, outcome) => settled.push([req.id, outcome]),
		});
		for (const id of [1, 2, 3]) queue.schedule(request(id));
		await clock.tickAsync(0);
		assert.strictEqual(peak, 2);
		assert.strictEqual(resolvers.length, 2);
		resolvers[0]();
		resolvers[1]();
		await clock.tickAsync(0);
		assert.strictEqual(resolvers.length, 3, 'the third attempt starts once a slot frees');
		resolvers[2]();
		await clock.tickAsync(0);
		assert.deepStrictEqual(
			settled.sort((a, b) => a[0] - b[0]),
			[
				[1, 'repaired'],
				[2, 'error'],
				[3, 'repaired'],
			]
		);
	});

	it('a newer version takes over a pending key and re-runs an attempt in flight for the older one', async () => {
		const seen = [];
		const resolvers = [];
		const queue = createBlobBackfillQueue({
			attempt: (req) =>
				new Promise((resolve) => {
					seen.push(req.version);
					resolvers.push(resolve);
				}),
		});
		assert.strictEqual(queue.schedule(request(1, { version: 5 })), 'queued');
		await clock.tickAsync(0);
		assert.strictEqual(queue.schedule(request(1, { version: 4 })), 'duplicate');
		assert.strictEqual(queue.schedule(request(1, { version: 6 })), 'updated');
		resolvers[0]('superseded');
		await clock.tickAsync(0);
		assert.deepStrictEqual(seen, [5, 6], 'the newer version is attempted after the older attempt settles');
		resolvers[1]('repaired');
		await clock.tickAsync(0);
		assert.strictEqual(queue.stats().pending, 0);
	});

	it("a newer version is admitted during an older version's cooldown", async () => {
		const queue = createBlobBackfillQueue({ attempt: async () => 'superseded', cooldownMs: 1000 });
		queue.schedule(request(1, { version: 5 }));
		await clock.tickAsync(0);
		assert.strictEqual(queue.schedule(request(1, { version: 5 })), 'cooling');
		assert.strictEqual(queue.schedule(request(1, { version: 6 })), 'queued');
	});

	it('drains a long ready queue in order', async () => {
		const seen = [];
		const queue = createBlobBackfillQueue({
			attempt: async (req) => {
				seen.push(req.id);
				return 'repaired';
			},
			concurrency: 1,
		});
		const ids = [...Array(3000).keys()];
		for (const id of ids) queue.schedule(request(id));
		await clock.tickAsync(0);
		assert.deepStrictEqual(seen, ids);
		assert.strictEqual(queue.stats().ready, 0);
	});

	it('clear() cancels pending retries', async () => {
		let attempts = 0;
		const queue = createBlobBackfillQueue({
			attempt: async () => {
				attempts++;
				return 'retry';
			},
			retryDelayMs: 100,
		});
		queue.schedule(request(1));
		await clock.tickAsync(0);
		queue.clear();
		await clock.tickAsync(1000);
		assert.strictEqual(attempts, 1);
		assert.deepStrictEqual(queue.stats(), { pending: 0, ready: 0, running: 0, cooling: 0, dropped: 0 });
	});
});
