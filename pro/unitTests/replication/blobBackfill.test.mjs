import assert from 'node:assert';
import { createBlobBackfillQueue, blobBackfillKey } from '#src/pro/replication/blobBackfill';

const request = (id, extra = {}) => ({ database: 'data', table: 'Thing', id, ...extra });

function fakeClock() {
	let now = 0;
	const timers = new Set();
	const flush = async () => {
		for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve));
	};
	return {
		now: () => now,
		setTimeout: (callback, ms) => {
			const timer = { callback, at: now + ms, unref() {} };
			timers.add(timer);
			return timer;
		},
		clearTimeout: (timer) => timers.delete(timer),
		pendingTimers: () => timers.size,
		flush,
		async tick(ms) {
			const target = now + ms;
			for (;;) {
				await flush();
				const due = [...timers].filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at);
				if (!due.length) break;
				const [next] = due;
				timers.delete(next);
				now = next.at;
				next.callback();
			}
			now = target;
			await flush();
		},
	};
}

// `random: () => 1` makes the full-jitter backoff deterministic at its ceiling: delay, 2× delay, …
const queueWith = (clock, options) => createBlobBackfillQueue({ random: () => 1, ...clock, ...options });

describe('createBlobBackfillQueue (harper#2134)', () => {
	it("keys a record by database, table and the stores' key identity", () => {
		assert.notStrictEqual(blobBackfillKey(request(1)), blobBackfillKey(request('1')));
		assert.strictEqual(blobBackfillKey(request([1, 'a'])), blobBackfillKey(request([1, 'a'])));
		assert.strictEqual(blobBackfillKey(request(1n)), blobBackfillKey(request(1)), '1n and 1 are one stored key');
		assert.strictEqual(blobBackfillKey(request([1n, 'a'])), blobBackfillKey(request([1, 'a'])));
		assert.notStrictEqual(blobBackfillKey(request([1n, 'a'])), blobBackfillKey(request(['bigint:1', 'a'])));
		assert.notStrictEqual(blobBackfillKey(request(0)), blobBackfillKey(request(-0)), '0 and -0 are two stored keys');
		assert.notStrictEqual(blobBackfillKey(request([Infinity])), blobBackfillKey(request([-Infinity])));
		assert.notStrictEqual(blobBackfillKey(request([null])), blobBackfillKey(request([NaN])));
		assert.strictEqual(
			blobBackfillKey(request({ part: 1n })),
			blobBackfillKey(request({ part: 1n })),
			'an id the stores cannot key still keys consistently'
		);
		assert.notStrictEqual(blobBackfillKey(request(1)), blobBackfillKey({ ...request(1), table: 'Other' }));
		assert.notStrictEqual(blobBackfillKey(request(1)), blobBackfillKey({ ...request(1), database: 'other' }));
	});

	it('runs one attempt per admitted key and deduplicates a key already pending', async () => {
		const clock = fakeClock();
		const attempts = [];
		const queue = queueWith(clock, {
			attempt: async (req, n) => {
				attempts.push([req.id, n]);
				return 'repaired';
			},
		});
		assert.strictEqual(queue.schedule(request(1)), 'queued');
		assert.strictEqual(queue.schedule(request(1)), 'duplicate');
		await clock.flush();
		assert.deepStrictEqual(attempts, [[1, 1]]);
		assert.strictEqual(queue.stats().pending, 0);
	});

	it('retries on the shared backoff and gives up after maxAttempts', async () => {
		const clock = fakeClock();
		const attempts = [];
		const settled = [];
		const queue = queueWith(clock, {
			attempt: async (req, n) => {
				attempts.push(n);
				return 'retry';
			},
			maxAttempts: 3,
			retryDelayMs: 100,
			onSettled: (req, outcome, n) => settled.push([outcome, n]),
		});
		queue.schedule(request(1));
		await clock.flush();
		assert.deepStrictEqual(attempts, [1]);
		await clock.tick(99);
		assert.deepStrictEqual(attempts, [1], 'the first retry waits the full delay');
		await clock.tick(1);
		assert.deepStrictEqual(attempts, [1, 2]);
		await clock.tick(199);
		assert.deepStrictEqual(attempts, [1, 2], 'the second retry waits twice the delay');
		await clock.tick(1);
		assert.deepStrictEqual(attempts, [1, 2, 3]);
		assert.deepStrictEqual(settled, [['exhausted', 3]]);
		assert.strictEqual(queue.stats().pending, 0);
	});

	it('does not re-admit a settled key during its cooldown, and admits it after', async () => {
		const clock = fakeClock();
		const queue = queueWith(clock, { attempt: async () => 'unrepairable', cooldownMs: 1000 });
		queue.schedule(request(1));
		await clock.flush();
		assert.strictEqual(queue.schedule(request(1)), 'cooling');
		await clock.tick(1000);
		assert.strictEqual(queue.schedule(request(1)), 'queued');
	});

	it('drops beyond maxPending and reports it, and keeps the cooldown set within the bound', async () => {
		const clock = fakeClock();
		let release;
		const gate = new Promise((resolve) => {
			release = resolve;
		});
		const dropped = [];
		const queue = queueWith(clock, {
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
		await clock.flush();
		assert.strictEqual(queue.stats().pending, 0);
		assert.ok(queue.stats().cooling <= 2);
		assert.strictEqual(queue.schedule(request(3)), 'queued', 'a dropped key was never admitted, so it is not cooling');
	});

	it('runs at most `concurrency` attempts at once, and an attempt that throws settles as an error', async () => {
		const clock = fakeClock();
		let inFlight = 0;
		let peak = 0;
		const resolvers = [];
		const settled = [];
		const queue = queueWith(clock, {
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
		await clock.flush();
		assert.strictEqual(peak, 2);
		assert.strictEqual(resolvers.length, 2);
		resolvers[0]();
		resolvers[1]();
		await clock.flush();
		assert.strictEqual(resolvers.length, 3, 'the third attempt starts once a slot frees');
		resolvers[2]();
		await clock.flush();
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
		const clock = fakeClock();
		const seen = [];
		const resolvers = [];
		const queue = queueWith(clock, {
			attempt: (req) =>
				new Promise((resolve) => {
					seen.push(req.version);
					resolvers.push(resolve);
				}),
		});
		assert.strictEqual(queue.schedule(request(1, { version: 5 })), 'queued');
		await clock.flush();
		assert.strictEqual(queue.schedule(request(1, { version: 4 })), 'duplicate');
		assert.strictEqual(queue.schedule(request(1, { version: 6 })), 'updated');
		resolvers[0]('superseded');
		await clock.flush();
		assert.deepStrictEqual(seen, [5, 6], 'the newer version is attempted after the older attempt settles');
		resolvers[1]('repaired');
		await clock.flush();
		assert.strictEqual(queue.stats().pending, 0);
	});

	it('a newer version taking over a key on its retry timer runs at once with a fresh attempt budget', async () => {
		const clock = fakeClock();
		const seen = [];
		const settled = [];
		const queue = queueWith(clock, {
			attempt: async (req) => {
				seen.push(req.version);
				return 'retry';
			},
			maxAttempts: 3,
			retryDelayMs: 100,
			onSettled: (req, outcome, n) => settled.push([req.version, outcome, n]),
		});
		queue.schedule(request(1, { version: 5 }));
		await clock.flush();
		await clock.tick(100);
		assert.deepStrictEqual(seen, [5, 5], 'two of three attempts spent, the third on its timer');
		assert.strictEqual(queue.pendingTimers?.(), undefined, 'the harness exposes timers on the clock, not the queue');
		assert.strictEqual(clock.pendingTimers(), 1);
		assert.strictEqual(queue.schedule(request(1, { version: 6 })), 'updated');
		await clock.flush();
		assert.deepStrictEqual(seen, [5, 5, 6], 'the newer version runs without waiting out the old timer');
		assert.strictEqual(clock.pendingTimers(), 1, 'and its own first retry is armed');
		await clock.tick(100);
		await clock.tick(200);
		assert.deepStrictEqual(seen, [5, 5, 6, 6, 6], 'it gets the full budget of three attempts');
		assert.deepStrictEqual(settled, [[6, 'exhausted', 3]]);
	});

	it("a newer version is admitted during an older version's cooldown", async () => {
		const clock = fakeClock();
		const queue = queueWith(clock, { attempt: async () => 'superseded', cooldownMs: 1000 });
		queue.schedule(request(1, { version: 5 }));
		await clock.flush();
		assert.strictEqual(queue.schedule(request(1, { version: 5 })), 'cooling');
		assert.strictEqual(queue.schedule(request(1, { version: 6 })), 'queued');
	});

	it('drains a long ready queue in order', async () => {
		const clock = fakeClock();
		const seen = [];
		const queue = queueWith(clock, {
			attempt: async (req) => {
				seen.push(req.id);
				return 'repaired';
			},
			concurrency: 1,
		});
		const ids = [...Array(3000).keys()];
		for (const id of ids) queue.schedule(request(id));
		await clock.flush();
		assert.deepStrictEqual(seen, ids);
		assert.strictEqual(queue.stats().ready, 0);
	});

	it("waits on another worker's attempt without spending its own, up to a bound", async () => {
		const clock = fakeClock();
		const outcomes = ['busy', 'busy', 'busy', 'repaired'];
		const settled = [];
		const queue = queueWith(clock, {
			attempt: async () => outcomes.shift(),
			maxAttempts: 2,
			busyDelayMs: 100,
			busyLimitMs: 1000,
			onSettled: (req, outcome, n) => settled.push([outcome, n]),
		});
		queue.schedule(request(1));
		await clock.tick(700);
		assert.deepStrictEqual(settled, [['repaired', 1]], 'three busy turns cost no attempt');
	});

	it('backs off a key that stays busy, so a burst of waiting keys does not poll at the base delay', async () => {
		const clock = fakeClock();
		const runs = [];
		const queue = queueWith(clock, {
			attempt: async () => (runs.push(clock.now()), 'busy'),
			busyDelayMs: 100,
			busyLimitMs: 100_000,
			random: () => 1,
		});
		queue.schedule(request(1));
		await clock.tick(10_000);
		const gaps = runs.slice(1).map((at, i) => at - runs[i]);
		assert.deepStrictEqual(gaps.slice(0, 6), [100, 200, 400, 800, 1600, 1600], 'doubling, capped at 16x');
	});

	it('a newer version replacing a key whose attempt came back busy runs at once with a clean budget', async () => {
		const clock = fakeClock();
		const seen = [];
		const resolvers = [];
		const settled = [];
		const queue = queueWith(clock, {
			attempt: (req) =>
				new Promise((resolve) => {
					seen.push(req.version);
					resolvers.push(resolve);
				}),
			busyDelayMs: 1000,
			onSettled: (req, outcome, n) => settled.push([req.version, outcome, n]),
		});
		queue.schedule(request(1, { version: 5 }));
		await clock.flush();
		assert.strictEqual(queue.schedule(request(1, { version: 6 })), 'updated');
		resolvers[0]('busy');
		await clock.flush();
		assert.deepStrictEqual(seen, [5, 6], 'the newer version does not wait out a busy delay');
		resolvers[1]('repaired');
		await clock.flush();
		assert.deepStrictEqual(settled, [[6, 'repaired', 1]]);
	});

	it('a key busy past the bound spends its attempts like a retry', async () => {
		const clock = fakeClock();
		const settled = [];
		const queue = queueWith(clock, {
			attempt: async () => 'busy',
			maxAttempts: 2,
			retryDelayMs: 100,
			busyDelayMs: 100,
			busyLimitMs: 300,
			onSettled: (req, outcome, n) => settled.push([outcome, n]),
		});
		queue.schedule(request(1));
		await clock.tick(2000);
		assert.deepStrictEqual(
			settled.map(([outcome]) => outcome),
			['exhausted']
		);
	});

	it('clear() cancels pending retries', async () => {
		const clock = fakeClock();
		let attempts = 0;
		const queue = queueWith(clock, {
			attempt: async () => {
				attempts++;
				return 'retry';
			},
			retryDelayMs: 100,
		});
		queue.schedule(request(1));
		await clock.flush();
		queue.clear();
		await clock.tick(1000);
		assert.strictEqual(attempts, 1);
		assert.strictEqual(clock.pendingTimers(), 0);
		assert.deepStrictEqual(queue.stats(), { pending: 0, ready: 0, running: 0, cooling: 0, dropped: 0 });
	});

	it('clear() during an attempt neither re-arms its retry nor unsettles the key admitted again', async () => {
		const clock = fakeClock();
		const resolvers = [];
		const settled = [];
		const queue = queueWith(clock, {
			attempt: () => new Promise((resolve) => resolvers.push(resolve)),
			retryDelayMs: 100,
			onSettled: (req, outcome) => settled.push(outcome),
		});
		queue.schedule(request(1));
		await clock.flush();
		queue.clear();
		assert.strictEqual(queue.schedule(request(1)), 'queued', 'a cleared key is admitted again');
		await clock.flush();
		assert.strictEqual(resolvers.length, 2);
		resolvers[0]('retry');
		await clock.flush();
		assert.strictEqual(clock.pendingTimers(), 0, 'the cleared attempt arms no retry');
		assert.strictEqual(queue.stats().pending, 1, 'the key admitted again is still pending');
		resolvers[1]('repaired');
		await clock.flush();
		assert.deepStrictEqual(settled, ['repaired']);
		assert.strictEqual(queue.stats().pending, 0);
	});
});
