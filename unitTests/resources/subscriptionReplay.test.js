require('../testUtils');
const assert = require('assert');
const { setTimeout: delay } = require('timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor.js');
const { table } = require('#src/resources/databases');
const { transaction } = require('#src/resources/transaction');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
require('#src/server/serverHelpers/serverUtilities');

// The count branch in Table.ts uses `start: 'z'` for reverse audit log iteration, which is an
// lmdb-specific encoding ('z' compares above numeric keys). rocksdb's TransactionLog.query
// requires numeric start values, so the count branch is a pre-existing rocksdb incompatibility.
const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';

function assertChronological(events, msg = 'events out of order') {
	// Use `version`: both backends set it to the commit timestamp on cursor sends (rocksdb now
	// also populates localTime with the log key, but version remains the portable "time" key).
	for (let i = 1; i < events.length; i++) {
		assert.ok(
			events[i].version >= events[i - 1].version,
			`${msg} at index ${i}: ${events[i - 1].version} > ${events[i].version} (id=${events[i - 1]?.id} -> ${events[i]?.id})`
		);
	}
}

// rocksdb's audit log doesn't strictly serialize concurrent in-flight commits — two puts that
// race for the same millisecond can land in the audit log with their version-timestamps
// inverted. The cursor reads in audit-log order, so it delivers them inverted too. This is a
// backend ordering quirk, not a subscription-layer bug — every event still arrives exactly once.
// Tests that don't await each put before the next can't assert strict chronological order on
// rocksdb; use this helper for those.
function assertChronologicalIfStrictlyOrdered(events, msg) {
	if (isLMDB) assertChronological(events, msg);
}

// Drain a subscription into an array. Returns once at least `minEvents` have arrived AND no new
// event has landed for `quietMs`, or once `timeout` ms elapse.
//
// Waiting for `minEvents` (default 1) instead of racing a fixed quiet window from t=0 is what
// keeps these tests stable on a loaded runner: async replay delivery can start more than
// `quietMs` late (e.g. behind a heavy preceding test in the same suite), and the old
// unconditional quiet timer would then expire before the first event and return nothing. Tests
// that assert *no* events must pass `{ minEvents: 0 }` to keep the original quiet-window behavior.
// The quiet window still bounds the tail, so exact-count assertions remain valid. See
// unitTests/waitFor.js for the same "wait for the condition, not the clock" rationale.
async function collect(subscription, quietMs = 50, { minEvents = 1, timeout = 5000 } = {}) {
	const events = [];
	let lastEventAt = Date.now();
	subscription.on('data', (event) => {
		events.push(event);
		lastEventAt = Date.now();
	});
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		if (events.length >= minEvents && Date.now() - lastEventAt >= quietMs) break;
		await delay(Math.min(quietMs, 20));
	}
	return events;
}

describe('Subscription replay', () => {
	let StartTimeTable, CountTable, CurrentStateTable, RecordTable, FreshTable;

	const ownedSubscriptions = [];

	async function subscribe(Table, request) {
		const subscription = await Table.subscribe(request);
		ownedSubscriptions.push(subscription);
		return subscription;
	}

	afterEach(() => {
		const failures = [];
		while (ownedSubscriptions.length) {
			const subscription = ownedSubscriptions.pop();
			try {
				subscription.end();
				assert.strictEqual(subscription.closed, true, 'the owned subscription stayed open');
				assert.strictEqual(subscription.subscriptions, null, 'the owned subscription stayed registered');
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length) throw new AggregateError(failures, 'Failed to clean up owned subscriptions');
	});

	before(async function () {
		setupTestDBPath();
		setMainIsWorker(true);
		// FreshTable lives in 'test2' database which has no other subscriptions in this suite.
		// Used to test the case where this is the very first subscription on the database, so
		// `databaseSubscriptions.lastTxnTime` and the shared `'committed'` listener are not yet
		// established at the moment subscribe() is called.
		FreshTable = table({
			table: 'SubReplayFresh',
			database: 'test2',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
			audit: true,
		});
		StartTimeTable = table({
			table: 'SubReplayStartTime',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
			audit: true,
		});
		CountTable = table({
			table: 'SubReplayCount',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
			audit: true,
		});
		CurrentStateTable = table({
			table: 'SubReplayCurrent',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
			audit: true,
		});
		RecordTable = table({
			table: 'SubReplayRecord',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
			audit: true,
		});
	});

	describe('startTime branch (collection with startTime)', () => {
		it('delivers all records past startTime, including across the yield boundary', async () => {
			const N = 250; // > REPLAY_YIELD_INTERVAL (100), forces multiple yields during replay
			const startTime = Date.now();
			for (let i = 0; i < N; i++) {
				await StartTimeTable.put(i, { name: 'v' + i });
			}
			const subscription = await subscribe(StartTimeTable, { startTime: startTime - 1, isCollection: true });
			const events = await collect(subscription, 200);
			subscription.end();

			const ids = new Set(events.map((e) => e.id));
			assert.equal(ids.size, N, `expected ${N} distinct ids, got ${ids.size}`);
			for (let i = 0; i < N; i++) {
				assert.ok(ids.has(i), `missing id ${i}`);
			}
			// no duplicate (id, version) pairs
			const pairs = events.map((e) => `${e.id}:${e.version}`);
			assert.equal(new Set(pairs).size, pairs.length, 'duplicate (id,version) emitted');
			// audit log iteration is forward in localTime, so events must be chronological
			assertChronological(events, 'startTime branch out of order');
		});

		it('delivers writes that land during replay without duplicates', async () => {
			const startTime = Date.now();
			// pre-populate enough to trigger replay yielding
			for (let i = 0; i < 150; i++) {
				await StartTimeTable.put(1000 + i, { name: 'pre' + i });
			}
			const subscription = await subscribe(StartTimeTable, { startTime: startTime - 1, isCollection: true });
			const events = [];
			subscription.on('data', (e) => events.push(e));
			// fire writes concurrently with the replay loop
			const concurrentWrites = (async () => {
				for (let i = 0; i < 30; i++) {
					await StartTimeTable.put(2000 + i, { name: 'post' + i });
				}
			})();
			await concurrentWrites;
			// Wait for every expected id rather than for the stream to go quiet: under contention
			// the gap between two deliveries can exceed any fixed window, and the per-id asserts
			// below then name whichever one went missing.
			await waitFor(
				() => {
					const ids = new Set(events.map((e) => e.id));
					for (let i = 0; i < 150; i++) if (!ids.has(1000 + i)) return false;
					for (let i = 0; i < 30; i++) if (!ids.has(2000 + i)) return false;
					return true;
				},
				{ timeout: 5000 }
			).catch(() => {});
			// additive settle: a duplicate trailing the last expected delivery can still land
			await delay(100);
			subscription.end();

			const ids = new Set(events.map((e) => e.id));
			// every pre-populated id should be present
			for (let i = 0; i < 150; i++) {
				assert.ok(ids.has(1000 + i), `missing pre id ${1000 + i}`);
			}
			// every concurrently written id should be present
			for (let i = 0; i < 30; i++) {
				assert.ok(ids.has(2000 + i), `missing concurrent id ${2000 + i}`);
			}
			// no duplicate (id, version) pairs
			const pairs = events.map((e) => `${e.id}:${e.version}`);
			assert.equal(new Set(pairs).size, pairs.length, 'duplicate (id,version) emitted');
			// concurrent writes during replay should still come out in chronological order
			assertChronological(events, 'startTime branch with concurrent writes out of order');
		});

		// subscription.replayedThrough is the cursor a resume starts after (exclusiveStart), so after
		// replay stops early it must not cover a record that was not delivered. These subscribe as a
		// durable QoS>0 MQTT session does (includeSuperseded).
		describe('cursor after replay stops early', () => {
			let tableSequence = 0;
			function freshTable() {
				return table({
					table: `SubReplayStoppedCursor${++tableSequence}`,
					database: 'test',
					attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
					audit: true,
				});
			}
			// A `function` listener runs inside the replay loop's send with the subscription as `this`.
			async function replayUntil(T, startTime, stopAfter) {
				const delivered = [];
				const subscription = await subscribe(T, {
					startTime,
					isCollection: true,
					includeSuperseded: true,
					listener(event) {
						delivered.push(event);
						stopAfter(event, this);
					},
				});
				await waitFor(() => subscription.closed);
				return { cursor: subscription.replayedThrough, delivered };
			}
			async function resume(T, cursor, expectedIds) {
				const subscription = await subscribe(T, { startTime: cursor, isCollection: true, includeSuperseded: true });
				const ids = [];
				subscription.on('data', (event) => ids.push(event.id));
				await waitFor(() => expectedIds.every((id) => ids.includes(id)), 5000).catch(() => {});
				await delay(50); // lets an unexpected extra delivery land before the caller compares
				subscription.end();
				return ids;
			}
			const idsFrom = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => first + i);

			it('stops on the last delivered record when a send fails, so a resume delivers the failed one', async () => {
				const T = freshTable();
				const startTime = Date.now() - 1;
				for (let i = 0; i < 5; i++) await T.put(i, { name: 'v' + i });
				const { cursor, delivered } = await replayUntil(T, startTime, (event, subscription) => {
					if (event.id === 1) subscription.end();
				});
				assert.deepStrictEqual(
					delivered.map((event) => event.id),
					[0, 1]
				);
				assert.equal(cursor, delivered[1].localTime);
				assert.deepStrictEqual(await resume(T, cursor, [2, 3, 4]), [2, 3, 4]);
			});

			it('stays before a transaction whose records were only partly delivered', async () => {
				const T = freshTable();
				const startTime = Date.now() - 1;
				await T.put(0, { name: 'before' });
				await transaction({}, async (context) => {
					for (let i = 1; i <= 3; i++) await T.put(i, { name: 'txn' + i }, context);
				});
				await T.put(4, { name: 'after' });
				const { cursor, delivered } = await replayUntil(T, startTime, (event, subscription) => {
					if (event.id === 1) subscription.end();
				});
				assert.deepStrictEqual(
					delivered.map((event) => event.id),
					[0, 1]
				);
				// RocksDB gives every record of a transaction the same txnLogKey, so a resume re-delivers the
				// transaction's already-sent record 1; LMDB keys each record separately.
				const expected = isLMDB ? [2, 3, 4] : [1, 2, 3, 4];
				assert.deepStrictEqual(await resume(T, cursor, expected), expected);
			});

			it('moves past a record the filter rejects when replay completes', async () => {
				const T = freshTable();
				const startTime = Date.now() - 1;
				for (let i = 0; i < 3; i++) await T.put(i, { name: 'v' + i });
				const lastKey = [...T.auditStore.getRange({ start: startTime })]
					.filter((record) => record.tableId === T.tableId)
					.at(-1).txnLogKey;
				const subscription = await subscribe(T, {
					startTime,
					isCollection: true,
					includeSuperseded: true,
					eventFilter: (event) => event.id !== 2,
				});
				const events = await collect(subscription, 50, { minEvents: 2 });
				subscription.end();
				assert.deepStrictEqual(
					events.map((event) => event.id),
					[0, 1]
				);
				assert.equal(subscription.replayedThrough, lastKey);
			});

			it('stays before a transaction when the subscription closes at a replay yield inside it', async () => {
				const T = freshTable();
				const startTime = Date.now() - 1;
				const size = 150; // more than REPLAY_YIELD_INTERVAL (100), so the loop yields inside the transaction
				await transaction({}, async (context) => {
					for (let i = 0; i < size; i++) await T.put(i, { name: 'bulk' + i }, context);
				});
				await T.put(size, { name: 'after' });
				const { cursor, delivered } = await replayUntil(T, startTime, (event, subscription) => {
					if (event.id === 0) queueMicrotask(() => subscription.end());
				});
				assert.ok(delivered.length > 0 && delivered.length < size, `delivered ${delivered.length} before the yield`);
				const expected = idsFrom(delivered.length, size);
				const resumed = await resume(T, cursor, expected);
				const missing = expected.filter((id) => !resumed.includes(id));
				assert.deepStrictEqual(missing, [], 'records after the yield were skipped by the resume');
			});

			it('stays before a transaction when the subscription closes while replay waits for the queue to drain', async () => {
				const T = freshTable();
				const startTime = Date.now() - 1;
				const size = 150;
				await transaction({}, async (context) => {
					for (let i = 0; i < size; i++) await T.put(i, { name: 'bulk' + i }, context);
				});
				await T.put(size, { name: 'after' });
				// with no consumer the queue fills until replay passes EVENT_HIGH_WATER_MARK (100) and waits to drain
				const subscription = await subscribe(T, { startTime, isCollection: true, includeSuperseded: true });
				await waitFor(() => subscription.queue?.length > 100);
				const lastSent = subscription.queue.at(-1).id;
				subscription.end();
				const expected = idsFrom(lastSent, size);
				const resumed = await resume(T, subscription.replayedThrough, expected);
				const missing = expected.filter((id) => !resumed.includes(id));
				assert.deepStrictEqual(missing, [], 'records from the last sent one on were skipped by the resume');
			});
		});
	});

	describe('count branch (collection with previousCount)', () => {
		it('delivers exactly the last N records, oldest first', async function () {
			if (!isLMDB) return this.skip();
			for (let i = 0; i < 200; i++) {
				await CountTable.put(i, { name: 'v' + i });
			}
			const subscription = await subscribe(CountTable, { previousCount: 10, isCollection: true });
			const events = await collect(subscription, 100);
			subscription.end();

			// at least 10 history events (could be more if writes overlapped, but should not exceed by much)
			assert.ok(events.length >= 10, `expected at least 10 events, got ${events.length}`);
			// no duplicate (id, version) pairs
			const pairs = events.map((e) => `${e.id}:${e.version}`);
			assert.equal(new Set(pairs).size, pairs.length, 'duplicate (id,version) emitted');
			// history is collected reverse then sent oldest-first; queue events come after with later
			// timestamps. Whole stream must be chronological.
			assertChronological(events, 'count branch out of order');
		});

		it('queues writes that land during replay without duplicating history', async function () {
			if (!isLMDB) return this.skip();
			for (let i = 0; i < 150; i++) {
				await CountTable.put(3000 + i, { name: 'count_pre' + i });
			}
			const subscription = await subscribe(CountTable, { previousCount: 5, isCollection: true });
			const events = [];
			subscription.on('data', (e) => events.push(e));
			// fire writes after subscribe returns but while replay loop is still running
			const concurrentWrites = (async () => {
				for (let i = 0; i < 20; i++) {
					await CountTable.put(4000 + i, { name: 'count_post' + i });
				}
			})();
			await concurrentWrites;
			await waitFor(
				() => {
					const ids = new Set(events.map((e) => e.id));
					for (let i = 0; i < 20; i++) if (!ids.has(4000 + i)) return false;
					return true;
				},
				{ timeout: 5000 }
			).catch(() => {});
			await delay(100);
			subscription.end();

			// concurrent writes should arrive
			const ids = new Set(events.map((e) => e.id));
			for (let i = 0; i < 20; i++) {
				assert.ok(ids.has(4000 + i), `missing concurrent id ${4000 + i}`);
			}
			// no duplicate (id, version) pairs
			const pairs = events.map((e) => `${e.id}:${e.version}`);
			assert.equal(new Set(pairs).size, pairs.length, 'duplicate (id,version) emitted');
			// history followed by concurrent writes — chronological throughout
			assertChronological(events, 'count branch with concurrent writes out of order');
		});
	});

	describe('!omitCurrent branch (collection current-state)', () => {
		// Note: this branch iterates `primaryStore` in primary-key order, not localTime order, so
		// the initial state dump is NOT guaranteed to be in chronological order. Real-time events
		// queued after the cursor are chronological among themselves, but interleaving with the
		// cursor's key-ordered output means we don't assert chronological for the whole stream.

		// !omitCurrent uses retained-message semantics: a key updated during cursor iteration
		// can legitimately reach the subscriber twice (once via cursor's current-state read, once
		// via the listener's audit event for the same write). Both deliveries carry the same
		// final value, so the subscriber's state lands in the same place either way. We don't
		// assert no-duplicates on this branch — only that no key is ever lost.

		it('delivers current state for all records', async () => {
			const N = 150; // > REPLAY_YIELD_INTERVAL to exercise yielding
			for (let i = 0; i < N; i++) {
				await CurrentStateTable.put(i, { name: 'curr' + i });
			}
			const subscription = await subscribe(CurrentStateTable, { isCollection: true });
			const events = await collect(subscription, 100);
			subscription.end();

			const ids = new Set(events.map((e) => e.id));
			for (let i = 0; i < N; i++) {
				assert.ok(ids.has(i), `missing id ${i}`);
			}
		});

		it('updates during cursor iteration reach subscriber (duplicates allowed under retained-message semantics)', async () => {
			// pre-populate
			for (let i = 0; i < 150; i++) {
				await CurrentStateTable.put(5000 + i, { name: 'dedupe_pre' + i });
			}
			const subscription = await subscribe(CurrentStateTable, { isCollection: true });
			const events = [];
			subscription.on('data', (e) => events.push(e));
			// concurrent writes that may be observed by both cursor (snapshot:false) and the listener
			const concurrentWrites = (async () => {
				for (let i = 0; i < 30; i++) {
					await CurrentStateTable.put(5000 + i, { name: 'dedupe_updated' + i });
				}
			})();
			await concurrentWrites;
			await waitFor(
				() => {
					const lastByKey = new Map();
					for (const e of events) lastByKey.set(e.id, e);
					for (let i = 0; i < 30; i++) {
						if (lastByKey.get(5000 + i)?.value?.name !== 'dedupe_updated' + i) return false;
					}
					return true;
				},
				{ timeout: 5000 }
			).catch(() => {});
			await delay(100);
			subscription.end();

			// every updated key MUST be delivered with its final value at least once, even if
			// the same (id, version) is also delivered via the cursor first
			const lastByKey = new Map();
			for (const e of events) lastByKey.set(e.id, e);
			for (let i = 0; i < 30; i++) {
				const e = lastByKey.get(5000 + i);
				assert.ok(e, `key ${5000 + i} never delivered`);
				assert.equal(
					e.value?.name,
					'dedupe_updated' + i,
					`key ${5000 + i} final value is ${e.value?.name}, expected dedupe_updated${i}`
				);
			}
		});
	});

	describe('non-collection branch (single record with startTime)', () => {
		it('delivers history + current value without duplicating the entry version', async () => {
			const startTime = Date.now();
			// build a version chain
			await RecordTable.put(42, { name: 'v1' });
			await RecordTable.put(42, { name: 'v2' });
			await RecordTable.put(42, { name: 'v3' });
			await delay(10);
			const subscription = await subscribe(RecordTable, { id: 42, startTime: startTime - 1, includeSuperseded: true });
			const events = await collect(subscription, 100);
			subscription.end();

			// no duplicate (id, version) pairs - this is the regression we're testing
			const pairs = events.map((e) => `${e.id}:${e.version}`);
			assert.equal(
				new Set(pairs).size,
				pairs.length,
				'duplicate (id,version) emitted - branch 4 entry-event regression'
			);
			// final event's value should be the latest
			const final = events[events.length - 1];
			assert.equal(final.value?.name, 'v3', `expected final value to be v3, got ${final.value?.name}`);
			assert.deepEqual(
				events.map((event) => event.value?.name),
				['v1', 'v2', 'v3']
			);
			// history is sent oldest-first, so localTimes ascend
			assertChronological(events, 'non-collection branch out of order');
		});

		it('delivers concurrent updates after history without duplicates', async () => {
			const startTime = Date.now();
			await RecordTable.put(99, { name: 'pre1' });
			await RecordTable.put(99, { name: 'pre2' });
			await delay(10);
			const subscription = await subscribe(RecordTable, { id: 99, startTime: startTime - 1, includeSuperseded: true });
			const finalConcurrentValue = 'post4';
			const events = [];
			subscription.on('data', (event) => events.push(event));
			const concurrentWrites = (async () => {
				for (let i = 0; i < 5; i++) {
					await RecordTable.put(99, { name: 'post' + i });
				}
			})();
			await concurrentWrites;
			await waitFor(() => events.some((event) => event.value?.name === finalConcurrentValue), {
				timeout: 5000,
			}).catch(() => {});
			await delay(100);
			subscription.end();

			assert.ok(
				events.some((event) => event.value?.name === finalConcurrentValue),
				`expected final concurrent update ${finalConcurrentValue}, got ${events.length} events`
			);
			const pairs = events.map((e) => `${e.id}:${e.version}`);
			assert.equal(new Set(pairs).size, pairs.length, 'duplicate (id,version) emitted');
			// history then concurrent updates should be chronological throughout
			assertChronological(events, 'non-collection branch with concurrent writes out of order');
		});
	});

	describe('race conditions', () => {
		// First subscription on a fresh database, with writes already in flight when subscribe()
		// is called. Isolates the question of whether the chronological-order race we see on
		// rocksdb depends on existing-subscription state (shared lastTxnTime, pre-registered
		// `'committed'` listener, etc.) or is a pure backend-ordering quirk.
		it('FIRST-subscription-on-fresh-DB while writes are in flight delivers each exactly once', async () => {
			const startTime = Date.now();
			const inFlight = [];
			for (let i = 0; i < 200; i++) {
				inFlight.push(FreshTable.put(20000 + i, { name: 'fresh_inflight' + i }));
			}
			const subscription = await subscribe(FreshTable, { startTime: startTime - 1, isCollection: true });
			// Collect while writes commit: attach listener first, await all commits, then drain.
			// Using collect()'s quiet-period timer here is racy — it can expire before all in-flight
			// writes have committed and their events have been delivered.
			const events = [];
			subscription.on('data', (e) => events.push(e));
			await Promise.all(inFlight);
			// Wait on the deliveries themselves rather than a fixed duration, and let the timeout
			// fall through so the per-id asserts below name whichever write was lost. A
			// `missing in-flight id N` failure here is not a test-timing problem: it is the lost
			// delivery in https://github.com/HarperFast/harper/issues/2311 — the startTime replay
			// branch drops live events committed after its audit cursor has terminated.
			await waitFor(
				() => {
					const seen = new Set(events.map((e) => e.id));
					for (let i = 0; i < 200; i++) if (!seen.has(20000 + i)) return false;
					return true;
				},
				{ timeout: 5000 }
			).catch(() => {});
			subscription.end();

			const ids = new Set(events.map((e) => e.id));
			for (let i = 0; i < 200; i++) {
				assert.ok(ids.has(20000 + i), `missing in-flight id ${20000 + i}`);
			}
			const pairs = events.map((e) => `${e.id}:${e.version}`);
			assert.equal(new Set(pairs).size, pairs.length, 'duplicate (id,version) emitted');
			assertChronologicalIfStrictlyOrdered(events, 'fresh-DB subscribe-during-writes out of order');
		});

		// Cursor has not yet reached a key when it gets updated → cursor sees latest via
		// snapshot:false renewal AND listener queues the same audit event. With retained-message
		// semantics, the subscriber may legitimately receive both — verify no key is lost.
		it('!omitCurrent: rapid updates to keys cursor has not yet reached are all delivered', async () => {
			// pre-populate ascending ids; cursor will iterate primary store in id order
			for (let i = 0; i < 200; i++) {
				await CurrentStateTable.put(6000 + i, { name: 'rc_init' + i });
			}
			const subscription = await subscribe(CurrentStateTable, { isCollection: true });
			// hammer keys late in the iteration — cursor with snapshot:false will likely see them
			// AFTER they were updated, while the listener also queues them
			const concurrentWrites = (async () => {
				for (let round = 0; round < 3; round++) {
					for (let i = 100; i < 200; i++) {
						await CurrentStateTable.put(6000 + i, { name: `rc_v${round}_${i}` });
					}
				}
			})();
			// Attach listener before awaiting writes so no event is missed during commit.
			// collect()'s quiet-period can expire while round-2 writes are still in progress,
			// causing the final-value assertion below to see stale values.
			const events = [];
			subscription.on('data', (e) => events.push(e));
			await concurrentWrites;
			// wait for every hammered key's final (round-2) value instead of a fixed 200ms — the
			// queued deliveries can trail the commits on a loaded runner
			await waitFor(
				() => {
					const lastSeen = new Map();
					for (const e of events) lastSeen.set(e.id, e);
					for (let i = 100; i < 200; i++) {
						if (lastSeen.get(6000 + i)?.value?.name !== `rc_v2_${i}`) return false;
					}
					return true;
				},
				{ timeout: 5000 }
			).catch(() => {});
			subscription.end();

			// every key in 6000..6199 must appear at least once
			const ids = new Set(events.map((e) => e.id));
			for (let i = 0; i < 200; i++) {
				assert.ok(ids.has(6000 + i), `missing id ${6000 + i}`);
			}
			// the LATEST delivered version of each updated key must be the final round-2 update
			const lastByKey = new Map();
			for (const e of events) lastByKey.set(e.id, e);
			for (let i = 100; i < 200; i++) {
				const e = lastByKey.get(6000 + i);
				assert.equal(
					e.value?.name,
					`rc_v2_${i}`,
					`key ${6000 + i} final value is ${e.value?.name}, expected rc_v2_${i}`
				);
			}
		});

		// Updates to a key the cursor has ALREADY PASSED reach the subscriber only via the queue
		// (snapshot:false won't go back). Without the queue, those updates would be lost.
		it('!omitCurrent: updates to passed keys arrive via queue', async () => {
			// pre-populate
			for (let i = 0; i < 50; i++) {
				await CurrentStateTable.put(7000 + i, { name: 'pp_init' + i });
			}
			const subscription = await subscribe(CurrentStateTable, { isCollection: true });
			// updates to existing keys — cursor may or may not see depending on its position
			const concurrentWrites = (async () => {
				// first wait briefly so cursor likely advances
				await delay(5);
				for (let i = 0; i < 50; i++) {
					await CurrentStateTable.put(7000 + i, { name: 'pp_updated' + i });
				}
			})();
			// Queued deliveries can trail the commits by more than any quiet window on a loaded
			// runner, so wait for every key's final value. The timeout falls through so the per-key
			// asserts below report exactly which key was stale.
			const events = [];
			subscription.on('data', (e) => events.push(e));
			await concurrentWrites;
			await waitFor(
				() => {
					const finals = new Map();
					for (const e of events) finals.set(e.id, e);
					for (let i = 0; i < 50; i++) {
						if (finals.get(7000 + i)?.value?.name !== 'pp_updated' + i) return false;
					}
					return true;
				},
				{ timeout: 5000 }
			).catch(() => {});
			subscription.end();

			// every key 7000..7049 must end up at the updated value as its final delivery
			// (duplicates of (id, version) are acceptable under retained-message semantics)
			const lastByKey = new Map();
			for (const e of events) lastByKey.set(e.id, e);
			for (let i = 0; i < 50; i++) {
				const e = lastByKey.get(7000 + i);
				assert.ok(e, `key ${7000 + i} never delivered`);
				assert.equal(
					e.value?.name,
					'pp_updated' + i,
					`key ${7000 + i} final value is ${e.value?.name}, expected pp_updated${i}`
				);
			}
		});

		// Branch 4 race: entry's audit `'committed'` arrives via cross-thread notification while
		// the do-while loop is yielding. The fix moves `subscription.startTime = localTime`
		// before the loop so the gate skips that event. This test exercises the timing by doing
		// many puts to the same record before subscribing, then immediately subscribing.
		it('non-collection: entry version not duplicated under repeated rapid updates', async () => {
			const startTime = Date.now();
			// many versions to grow the version chain — exercises do-while yields
			for (let i = 0; i < 250; i++) {
				await RecordTable.put(8000, { name: 'rapid_v' + i });
			}
			await delay(5);
			const subscription = await subscribe(RecordTable, {
				id: 8000,
				startTime: startTime - 1,
				includeSuperseded: true,
			});
			const events = await collect(subscription, 200);
			subscription.end();

			assert.equal(events.length, 250, 'all versions must replay across the yield boundary');
			const pairs = events.map((e) => `${e.id}:${e.version}`);
			assert.equal(
				new Set(pairs).size,
				pairs.length,
				`duplicate (id,version) emitted: ${pairs.length - new Set(pairs).size} dupes`
			);
			assertChronological(events, 'non-collection rapid updates out of order');
		});

		// Branch 1 race: notifyFromTransactionData advances `lastTxnTime` during a cursor yield.
		// The cursor's snapshot:false + renewId chain must keep the cursor from lagging — every
		// record either delivered by cursor or by listener after `dropDuringReplay = false`.
		it('startTime: heavy concurrent writes during replay all arrive without loss', async () => {
			const startTime = Date.now();
			// pre-populate enough to trigger several yields during replay
			for (let i = 0; i < 300; i++) {
				await StartTimeTable.put(9000 + i, { name: 'race_pre' + i });
			}
			const subscription = await subscribe(StartTimeTable, { startTime: startTime - 1, isCollection: true });
			const events = [];
			subscription.on('data', (event) => events.push(event));
			// fire a batch of writes that will interleave with cursor yields
			const concurrentCount = 50;
			const concurrentWrites = (async () => {
				for (let i = 0; i < concurrentCount; i++) {
					await StartTimeTable.put(10000 + i, { name: 'race_concurrent' + i });
				}
			})();
			try {
				await concurrentWrites;
				await waitFor(
					() => {
						const ids = new Set(events.map((event) => event.id));
						for (let i = 0; i < 300; i++) if (!ids.has(9000 + i)) return false;
						for (let i = 0; i < concurrentCount; i++) if (!ids.has(10000 + i)) return false;
						return true;
					},
					{ timeout: 5000, message: 'not all replayed ids were delivered' }
				);
				// Let any late duplicate delivery reach the uniqueness assertion below.
				await delay(200);
			} finally {
				subscription.end();
			}

			const ids = new Set(events.map((e) => e.id));
			for (let i = 0; i < 300; i++) {
				assert.ok(ids.has(9000 + i), `missing pre id ${9000 + i}`);
			}
			for (let i = 0; i < concurrentCount; i++) {
				assert.ok(ids.has(10000 + i), `missing concurrent id ${10000 + i}`);
			}
			const pairs = events.map((e) => `${e.id}:${e.version}`);
			assert.equal(new Set(pairs).size, pairs.length, 'duplicate (id,version) emitted');
			assertChronological(events, 'startTime heavy race out of order');
		});

		// Subscribe-during-writes race: writes are in flight (Promises not yet awaited) at the
		// moment subscribe() is called. The subscription's lastTxnTime is initialized to
		// Date.now() at addSubscription time; some writes may commit before that snapshot, some
		// after. Each must be delivered exactly once across the cursor + listener boundary.
		it('startTime: subscribe while writes are in flight delivers each exactly once', async () => {
			const startTime = Date.now();
			// fire a bunch of puts WITHOUT awaiting — they're commit promises in flight
			const inFlight = [];
			for (let i = 0; i < 200; i++) {
				inFlight.push(StartTimeTable.put(13000 + i, { name: 'inflight' + i }));
			}
			// subscribe immediately — lastTxnTime is captured now, mid-flight
			const subscription = await subscribe(StartTimeTable, { startTime: startTime - 1, isCollection: true });
			// Same fix as FIRST-subscription race test: attach listener before awaiting writes
			// so events from commits that land after collect()'s quiet period aren't dropped.
			const events = [];
			subscription.on('data', (e) => events.push(e));
			await Promise.all(inFlight);
			// Wait for the actual delivery condition instead of a fixed sleep.
			await waitFor(() => {
				const seen = new Set(events.map((e) => e.id));
				for (let i = 0; i < 200; i++) if (!seen.has(13000 + i)) return false;
				return true;
			});
			subscription.end();

			const ids = new Set(events.map((e) => e.id));
			for (let i = 0; i < 200; i++) {
				assert.ok(ids.has(13000 + i), `missing in-flight id ${13000 + i}`);
			}
			const pairs = events.map((e) => `${e.id}:${e.version}`);
			assert.equal(new Set(pairs).size, pairs.length, 'duplicate (id,version) emitted');
			assertChronologicalIfStrictlyOrdered(events, 'subscribe-during-writes startTime out of order');
		});

		it('!omitCurrent: subscribe while writes are in flight delivers every key', async () => {
			const inFlight = [];
			for (let i = 0; i < 200; i++) {
				inFlight.push(CurrentStateTable.put(14000 + i, { name: 'inflight' + i }));
			}
			const subscription = await subscribe(CurrentStateTable, { isCollection: true });
			const events = [];
			subscription.on('data', (e) => events.push(e));
			await Promise.all(inFlight);
			await waitFor(
				() => {
					const seen = new Set(events.map((e) => e.id));
					for (let i = 0; i < 200; i++) if (!seen.has(14000 + i)) return false;
					return true;
				},
				{ timeout: 5000 }
			).catch(() => {});
			subscription.end();

			// every in-flight key must be delivered at least once (duplicates allowed under
			// retained-message semantics for !omitCurrent)
			const lastByKey = new Map();
			for (const e of events) {
				if (e.id >= 14000 && e.id < 14200) lastByKey.set(e.id, e);
			}
			for (let i = 0; i < 200; i++) {
				assert.ok(lastByKey.has(14000 + i), `in-flight id ${14000 + i} never delivered`);
			}
		});

		// Regression: subscribe to an empty table, then write a single record. Production
		// repro: cloneNode peers not appearing in subscribeToNodeUpdates. The rocksdb-backed
		// aggregate audit-log iterator (RocksTransactionLogStore.getRange with no specified
		// log) was created when the only log was empty, so its initial
		// `iterators.map(it => it.next())` populated `nextEntries` with `{ done: true }`. The
		// inner `next()` loop kept skipping that stale done slot without re-polling the
		// underlying iterator, so when the write's `'committed'` wake-up arrived and called
		// `notifyFromTransactionData`, the aggregate iterator returned `done` immediately
		// and the write was silently dropped — leaving the subscriber waiting forever.
		it('!omitCurrent: subscribe-then-write on a fresh database delivers the write', async () => {
			const T = table({
				table: 'SubReplaySubThenOne',
				database: 'subReplaySubThenOne', // fresh database — no prior subscriptions/iterator
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			const subscription = await subscribe(T, { isCollection: true });
			const events = [];
			subscription.on('data', (e) => events.push(e));
			// allow subscribe's IIFE to fully complete before issuing the write — this is
			// the production timing: subscribe is established, then a live write arrives
			await delay(50);
			await T.put(50000, { name: 'single' });
			await waitFor(() => events.length >= 1);
			subscription.end();

			assert.equal(events.length, 1, `expected 1 event for the post-subscribe write, got ${events.length}`);
			assert.equal(events[0].id, 50000);
		});

		it('count: subscribe while writes are in flight does not duplicate history', async function () {
			if (!isLMDB) return this.skip();
			// pre-populate so we have history to capture
			for (let i = 0; i < 50; i++) {
				await CountTable.put(16000 + i, { name: 'count_race_pre' + i });
			}
			// fire concurrent in-flight writes — these may be in audit log AND have their
			// 'committed' callbacks delivered during the cursor's iteration
			const inFlight = [];
			for (let i = 0; i < 30; i++) {
				inFlight.push(CountTable.put(17000 + i, { name: 'count_race_inflight' + i }));
			}
			const subscription = await subscribe(CountTable, { previousCount: 10, isCollection: true });
			const events = [];
			subscription.on('data', (e) => events.push(e));
			await Promise.all(inFlight);
			// The duplicate check below is only sound once every delivery that is coming has come.
			// It cannot wait for all 30 in-flight ids: one that commits before the cursor's snapshot
			// and falls outside previousCount is legitimately never delivered (running this test
			// alone, 17000-17002 never arrive). A record written after they settle bounds them
			// instead: the previousCount cursor collects its history from a snapshot taken before
			// subscribe() resolves, so it cannot deliver this record, and the queue that will is
			// drained in commit order.
			await CountTable.put(17999, { name: 'count_race_sentinel' });
			await waitFor(() => events.some((e) => e.id === 17999), {
				timeout: 5000,
				message: 'sentinel written after the in-flight writes was never delivered',
			});
			// additive settle: a duplicate trailing the sentinel can still land; this can only
			// catch more, never lose events
			await delay(100);
			subscription.end();

			// the regression we want to catch: a record landing in BOTH history (from cursor's
			// snapshot:true view) AND pendingRealTimeQueue (from the listener firing during the
			// cursor's yields with subscription.startTime still at 0)
			const pairs = events.map((e) => `${e.id}:${e.version}`);
			assert.equal(
				new Set(pairs).size,
				pairs.length,
				`duplicate (id,version) emitted: ${pairs.length - new Set(pairs).size} dupes`
			);
		});

		it('non-collection: subscribe while writes to the target record are in flight', async () => {
			const startTime = Date.now();
			// in-flight writes to the SAME record we're about to subscribe to
			const inFlight = [];
			for (let i = 0; i < 50; i++) {
				inFlight.push(RecordTable.put(15000, { name: 'inflight_v' + i }));
			}
			const subscription = await subscribe(RecordTable, { id: 15000, startTime: startTime - 1 });
			const events = [];
			subscription.on('data', (e) => events.push(e));
			await Promise.all(inFlight);
			// Same soundness requirement as the count test above. Rapid same-record versions can
			// legitimately coalesce, so no in-flight version is guaranteed to be delivered on its
			// own; a version written after they all settle is. The cursor captures this record's
			// entry before subscribe() resolves, so it cannot deliver that later version — it
			// arrives through the commit-ordered queue, after every in-flight delivery.
			await RecordTable.put(15000, { name: 'inflight_sentinel' });
			await waitFor(() => events.some((e) => e.value?.name === 'inflight_sentinel'), {
				timeout: 5000,
				message: 'sentinel version written after the in-flight writes was never delivered',
			});
			// additive settle so a duplicate trailing the sentinel can still surface
			await delay(100);
			subscription.end();

			const pairs = events.map((e) => `${e.id}:${e.version}`);
			assert.equal(
				new Set(pairs).size,
				pairs.length,
				`duplicate (id,version) emitted: ${pairs.length - new Set(pairs).size} dupes`
			);
			assertChronologicalIfStrictlyOrdered(events, 'subscribe-during-writes non-collection out of order');
		});

		// Cross-table race: writes to *another* table in the same database fire `'committed'`
		// and run notifyFromTransactionData, which calls resetReadTxn and advances renewId.
		// Our subscription's cursor must still iterate correctly under this churn.
		it('startTime: writes to another table in the same database do not break our cursor', async () => {
			const startTime = Date.now();
			for (let i = 0; i < 200; i++) {
				await StartTimeTable.put(11000 + i, { name: 'crosstab' + i });
			}
			const subscription = await subscribe(StartTimeTable, { startTime: startTime - 1, isCollection: true });
			// concurrent writes to a DIFFERENT table — we should not see these, but they cause
			// resetReadTxn churn that stresses our cursor's renewal
			const otherTableWrites = (async () => {
				for (let i = 0; i < 100; i++) {
					await CurrentStateTable.put(12000 + i, { name: 'other' + i });
				}
			})();
			const events = await collect(subscription, 200);
			await otherTableWrites;
			subscription.end();

			// only StartTimeTable records should be delivered (id 11000..11199)
			for (const e of events) {
				assert.ok(e.id >= 11000 && e.id < 11200, `unexpected id ${e.id} (cross-table leak)`);
			}
			const ids = new Set(events.map((e) => e.id));
			for (let i = 0; i < 200; i++) {
				assert.ok(ids.has(11000 + i), `missing id ${11000 + i}`);
			}
			const pairs = events.map((e) => `${e.id}:${e.version}`);
			assert.equal(new Set(pairs).size, pairs.length, 'duplicate (id,version) emitted');
		});
	});

	describe('edge cases', () => {
		// ---- count branch edge cases ----

		it('count: previousCount larger than total records returns all available', async function () {
			if (!isLMDB) return this.skip();
			// fresh table to control record count
			const T = table({
				table: 'EdgeCountLarger',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			for (let i = 0; i < 7; i++) {
				await T.put(i, { name: 'v' + i });
			}
			const subscription = await subscribe(T, { previousCount: 100, isCollection: true });
			const events = await collect(subscription, 100);
			subscription.end();

			const ids = new Set(events.map((e) => e.id));
			for (let i = 0; i < 7; i++) {
				assert.ok(ids.has(i), `missing id ${i}`);
			}
			assert.equal(events.length, 7, `expected exactly 7 events, got ${events.length}`);
		});

		it('count: previousCount=1 returns only the most recent record', async function () {
			if (!isLMDB) return this.skip();
			const T = table({
				table: 'EdgeCountOne',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			for (let i = 0; i < 5; i++) {
				await T.put(i, { name: 'v' + i });
			}
			const subscription = await subscribe(T, { previousCount: 1, isCollection: true });
			const events = await collect(subscription, 100);
			subscription.end();

			// the 4 here is i=4, the last put — we expect that as the most recent
			assert.equal(events.length, 1, `expected exactly 1 history event, got ${events.length}`);
			assert.equal(events[0].id, 4, `expected most recent id 4, got ${events[0]?.id}`);
		});

		it('count: empty database delivers nothing initially', async function () {
			if (!isLMDB) return this.skip();
			const T = table({
				table: 'EdgeCountEmpty',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			const subscription = await subscribe(T, { previousCount: 10, isCollection: true });
			const events = await collect(subscription, 150, { minEvents: 0 });
			subscription.end();

			assert.equal(events.length, 0, `expected 0 events on empty table, got ${events.length}`);
		});

		it('count: empty initial state, then live commits delivered via listener', async function () {
			if (!isLMDB) return this.skip();
			const T = table({
				table: 'EdgeCountEmptyThenWrites',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			const subscription = await subscribe(T, { previousCount: 10, isCollection: true });
			const events = [];
			subscription.on('data', (e) => events.push(e));
			// Write immediately — these are post-subscribe live commits and MUST be delivered.
			for (let i = 0; i < 5; i++) {
				await T.put(100 + i, { name: 'live' + i });
			}
			await waitFor(() => events.length >= 5);
			subscription.end();

			assert.equal(events.length, 5, `expected 5 live events, got ${events.length}`);
			const ids = events.map((e) => e.id);
			assert.deepEqual(ids, [100, 101, 102, 103, 104], `live events should arrive in commit order`);
		});

		it('count: many versions of the same record returns last N versions of it', async function () {
			if (!isLMDB) return this.skip();
			const T = table({
				table: 'EdgeCountSameRecord',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			// put 20 versions of id=42
			for (let i = 0; i < 20; i++) {
				await T.put(42, { name: 'v' + i });
			}
			const subscription = await subscribe(T, { previousCount: 5, isCollection: true, includeSuperseded: true });
			const events = await collect(subscription, 100);
			subscription.end();

			// all 5 should be for id=42, with the LAST 5 versions (v15..v19) delivered chronologically
			assert.equal(events.length, 5, `expected 5 history events, got ${events.length}`);
			for (const e of events) {
				assert.equal(e.id, 42);
			}
			// chronological order
			assertChronological(events, 'count same-record out of order');
			// the final event should be the most recent put
			assert.equal(events[events.length - 1].value?.name, 'v19');
		});

		it('count: only other-table records exist, listener delivers our table commits', async function () {
			if (!isLMDB) return this.skip();
			// pollute the audit log with another table's records
			const Other = table({
				table: 'EdgeCountOtherTable',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			const Ours = table({
				table: 'EdgeCountOursAfter',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			for (let i = 0; i < 50; i++) {
				await Other.put(20000 + i, { name: 'noise' + i });
			}
			// subscribe to Ours which has no records
			const subscription = await subscribe(Ours, { previousCount: 5, isCollection: true });
			const events = [];
			subscription.on('data', (e) => events.push(e));
			await delay(2);
			// now write to ours
			for (let i = 0; i < 3; i++) {
				await Ours.put(30000 + i, { name: 'real' + i });
			}
			await waitFor(() => events.length >= 3);
			subscription.end();

			// the cursor iterated 50 audit records, all skipped (different table); history is empty.
			// listener delivers our 3 live writes via the queue+drain (during) and direct (after).
			const ids = events.map((e) => e.id);
			assert.equal(events.length, 3, `expected 3 live events, got ${events.length}: ${JSON.stringify(ids)}`);
			for (let i = 0; i < 3; i++) {
				assert.ok(ids.includes(30000 + i), `missing live id ${30000 + i}`);
			}
		});

		// ---- startTime branch edge cases ----

		it('startTime: future startTime (> current time) yields nothing initially, only live updates', async () => {
			const T = table({
				table: 'EdgeFutureStart',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			// existing records before subscribe
			for (let i = 0; i < 5; i++) {
				await T.put(i, { name: 'pre' + i });
			}
			// startTime well in the future — gate skips everything ≤ that
			const futureTime = Date.now() + 10_000_000_000; // far future
			const subscription = await subscribe(T, { startTime: futureTime, isCollection: true });
			const events = await collect(subscription, 150, { minEvents: 0 });
			subscription.end();

			// nothing delivered initially (gate skips, cursor's exclusiveStart skips)
			assert.equal(events.length, 0, `expected 0 events for far-future startTime, got ${events.length}`);
		});

		it('startTime: startTime = 0 with no records (empty audit log)', async () => {
			const T = table({
				table: 'EdgeStartTimeEmpty',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			// startTime: 1 (truthy) to force the branch
			const subscription = await subscribe(T, { startTime: 1, isCollection: true });
			const events = await collect(subscription, 100, { minEvents: 0 });
			subscription.end();

			assert.equal(events.length, 0, `expected 0 events on empty audit log, got ${events.length}`);
		});

		// ---- !omitCurrent branch edge cases ----

		it('!omitCurrent: empty primaryStore delivers nothing initially', async () => {
			const T = table({
				table: 'EdgeOmitCurrentEmpty',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			const subscription = await subscribe(T, { isCollection: true });
			const events = await collect(subscription, 100, { minEvents: 0 });
			subscription.end();

			assert.equal(events.length, 0, `expected 0 events on empty store, got ${events.length}`);
		});

		it('!omitCurrent: deleted keys are not delivered as current state', async () => {
			const T = table({
				table: 'EdgeOmitCurrentDeleted',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			await T.put(1, { name: 'a' });
			await T.put(2, { name: 'b' });
			await T.delete(1);
			const subscription = await subscribe(T, { isCollection: true });
			const events = await collect(subscription, 100);
			subscription.end();

			const ids = events.map((e) => e.id);
			assert.ok(ids.includes(2), `live id 2 should be in current state, got: ${JSON.stringify(ids)}`);
			assert.ok(!ids.includes(1), `deleted id 1 should not be in current state, got: ${JSON.stringify(ids)}`);
		});

		// ---- non-collection branch edge cases ----

		it('non-collection: subscribe to non-existent record delivers nothing initially', async () => {
			const T = table({
				table: 'EdgeNonCollectionMissing',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			const subscription = await subscribe(T, { id: 999, startTime: Date.now() - 1 });
			const events = await collect(subscription, 100, { minEvents: 0 });
			subscription.end();

			assert.equal(events.length, 0, `expected 0 events for non-existent record, got ${events.length}`);
		});

		it('non-collection: record with single version (no version chain) delivers just current', async () => {
			const T = table({
				table: 'EdgeNonCollectionSingle',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			await T.put(7, { name: 'only' });
			const startTime = 1;
			const subscription = await subscribe(T, { id: 7, startTime });
			const events = await collect(subscription, 100);
			subscription.end();

			assert.equal(events.length, 1, `expected 1 event for single-version record, got ${events.length}`);
			assert.equal(events[0].id, 7);
			assert.equal(events[0].value?.name, 'only');
		});

		// ---- general edge cases ----

		it('iterator.return() ends iteration cleanly even mid-replay', async () => {
			const T = table({
				table: 'EdgeReturnMidReplay',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			const startTime = Date.now() - 1;
			for (let i = 0; i < 500; i++) {
				await T.put(i, { name: 'x' + i });
			}
			const subscription = await subscribe(T, { startTime, isCollection: true });
			const events = [];
			const iter = subscription[Symbol.asyncIterator]();
			subscription.on('data', (event) => {
				events.push(event);
				if (events.length === 10) iter.return();
			});
			await waitFor(() => subscription.closed, { message: 'returning the iterator did not close the subscription' });
			assert.equal(events.length, 10, 'the iterator must return during replay after exactly ten events');
			assert.strictEqual(subscription.closed, true, 'returning the iterator must close the subscription');
			assert.strictEqual(subscription.subscriptions, null, 'returning the iterator must unregister the subscription');
			const deliveredAtClose = events.length;
			await delay(200);
			assert.equal(events.length, deliveredAtClose, 'replay delivered another event after the iterator returned');
		});

		it('delivers all live events when a single committed burst exceeds the notify batch size', async () => {
			// transactionBroadcast yields back to the event loop every NOTIFY_BATCH_SIZE (256)
			// audit records during a drain. A subscription receiving a burst larger than that must
			// still see every event with no duplicates.
			const T = table({
				table: 'BurstNotify',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			const startTime = Date.now();
			const subscription = await subscribe(T, { startTime: startTime - 100, isCollection: true });
			// give the live-listener wiring a microtask to attach before we start writing
			await delay(10);
			// queue a burst of writes large enough to span multiple notify batches
			const N = 600;
			for (let i = 0; i < N; i++) {
				await T.put(20000 + i, { name: 'burst' + i });
			}
			const events = [];
			subscription.on('data', (e) => events.push(e));
			// Every write is committed and awaited before this point, so all N must be delivered —
			// wait for that rather than for a quiet window, which a mid-drain stall longer than the
			// window ends early (measured: 1 failure in 32 lmdb runs, "missing 7 of 600").
			await waitFor(
				() => {
					const seen = new Set(events.map((e) => e.id));
					for (let i = 0; i < N; i++) if (!seen.has(20000 + i)) return false;
					return true;
				},
				{ timeout: 10000 }
			).catch(() => {});
			await delay(100);
			subscription.end();

			const ids = new Set(events.map((e) => e.id));
			let missing = 0;
			for (let i = 0; i < N; i++) {
				if (!ids.has(20000 + i)) missing++;
			}
			assert.equal(missing, 0, `missing ${missing} of ${N} burst ids`);
			const pairs = events.map((e) => `${e.id}:${e.version}`);
			assert.equal(new Set(pairs).size, pairs.length, 'duplicate (id,version) emitted during burst');
		});

		it('whenNextTransaction resolves on commit even when no per-key subscribers exist', async () => {
			// Regression for the activeCount short-circuit: whenNextTransaction sets up a
			// scope: 'full-database' subscription that intentionally does not increment activeCount.
			// The 'committed' listener must still rotate the nextTransaction promise so the waiter
			// wakes — otherwise outbound replication hangs whenever a database has no local
			// per-key subscriptions. That the woken reader also sees the commit is
			// commitWakeVisibility.test.js.
			const { whenNextTransaction } = require('#src/resources/transactionBroadcast');
			const T = table({
				table: 'WhenNextTxnIdle',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			// no Table.subscribe() — only the full-database waiter
			const wake = whenNextTransaction(T.auditStore);
			let resolved = false;
			wake.then(() => {
				resolved = true;
			});
			await T.put(40000, { name: 'wake_me' });
			// Wait for the committed listener to resolve the waiter rather than sleeping a fixed
			// amount and hoping it landed.
			await waitFor(() => resolved);
			assert.equal(
				resolved,
				true,
				'whenNextTransaction should resolve when a commit lands with no per-key subscribers'
			);
		});

		it('resumes delivery after a subscribe/end/subscribe cycle with writes in between', async () => {
			// regression for the activeCount short-circuit: when no subscribers exist, the audit
			// notify loop skips iteration. A new subscription after a quiescent period must still
			// pick up subsequent commits.
			const T = table({
				table: 'ResubscribeAfterIdle',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			const startTime = Date.now();
			const s1 = await subscribe(T, { startTime: startTime - 1, isCollection: true });
			await T.put(30000, { name: 'first' });
			await delay(50);
			s1.end();
			assert.strictEqual(s1.closed, true, 'the first subscription must close before the idle writes');
			assert.strictEqual(s1.subscriptions, null, 'the first subscription must unregister before the idle writes');
			// commits land while no subscriber is attached
			await T.put(30001, { name: 'orphan_a' });
			await T.put(30002, { name: 'orphan_b' });

			const reSubStart = Date.now();
			const s2 = await subscribe(T, { startTime: reSubStart - 1, isCollection: true });
			await T.put(30003, { name: 'after_resub' });
			const events = await collect(s2, 150);
			s2.end();

			const ids = new Set(events.map((e) => e.id));
			assert.ok(ids.has(30003), 'event after re-subscribe was not delivered');
		});

		it('audit records of types not in ACTIONS_OF_INTEREST are still delivered by cursor', async () => {
			// verifies pre-existing behavior: the cursor doesn't filter by audit type, but the
			// listener does (notifyFromTransactionData has ACTIONS_OF_INTEREST gate). For
			// 'put'/'patch'/'delete' there's no asymmetry; this test just documents the cursor
			// path delivers what it sees.
			const T = table({
				table: 'EdgeAuditTypes',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			await T.put(1, { name: 'a' });
			await T.delete(1);
			await T.put(1, { name: 'b' });

			const subscription = await subscribe(T, { startTime: 1, isCollection: true, id: 1, includeSuperseded: true });
			const events = await collect(subscription, 100);
			subscription.end();

			// We expect history of put/delete/put events for id=1, all delivered.
			const ids = events.filter((e) => e.id === 1).map((e) => e.type);
			assert.deepEqual(ids, ['put', 'delete', 'put']);
		});
	});

	describe('a replay that fails', () => {
		it('ends the subscription when the listener also throws on the failure', async () => {
			const T = table({
				table: 'SubReplayListenerThrows',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			const startTime = Date.now() - 1;
			await T.put(1, { name: 'replayed' });
			const received = [];
			const thrown = [];
			const unhandled = [];
			const onUnhandled = (reason) => unhandled.push(reason);
			process.on('unhandledRejection', onUnhandled);
			let subscription, later;
			try {
				subscription = await subscribe(T, {
					startTime,
					isCollection: true,
					listener(event) {
						received.push(event);
						const error = new Error(`listener throws on event ${received.length}`);
						thrown.push(error);
						throw error;
					},
				});
				await waitFor(() => received.length >= 2);
				assert.equal(received[0].id, 1);
				assert.strictEqual(received[1], thrown[0], 'the final event is not the error that failed the replay');
				assert.strictEqual(subscription.closed, true, 'the subscription stayed open');
				assert.strictEqual(subscription.subscriptions, null, 'the subscription is still registered');
				// a subscriber added later on the same key is notified after it, so its delivery bounds the wait
				const laterEvents = [];
				later = await subscribe(T, {
					isCollection: true,
					omitCurrent: true,
					listener: (event) => laterEvents.push(event),
				});
				await T.put(2, { name: 'after the failure' });
				await waitFor(() => laterEvents.some((event) => event.id === 2));
				assert.equal(received.length, 2, 'a write after the failure reached the listener');
				assert.equal(
					unhandled.filter((reason) => thrown.includes(reason)).length,
					0,
					"the listener's error escaped as an unhandled rejection"
				);
			} finally {
				process.off('unhandledRejection', onUnhandled);
				subscription?.end();
				later?.end();
			}
		});

		it('keeps a close handler that throws as the subscription closes from escaping', async () => {
			const T = table({
				table: 'SubReplayCloseHandlerThrows',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
				audit: true,
			});
			const startTime = Date.now() - 1;
			await T.put(1, { name: 'replayed' });
			const closeError = new Error('close handler throws');
			let closeHandlerRuns = 0;
			const unhandled = [];
			const onUnhandled = (reason) => unhandled.push(reason);
			process.on('unhandledRejection', onUnhandled);
			let subscription;
			try {
				subscription = await subscribe(T, {
					startTime,
					isCollection: true,
					listener(event) {
						// the listener runs with the subscription as `this`, so the handler is attached before the replay fails
						if (!(event instanceof Error)) {
							this.on('close', () => {
								closeHandlerRuns++;
								throw closeError;
							});
						}
						throw new Error('listener throws on every event');
					},
				});
				await waitFor(() => subscription.closed, { message: 'the subscription stayed open' });
				await delay(0); // a rejection is reported once the microtask queue drains
				assert.equal(closeHandlerRuns, 1, 'the close handler did not run');
				assert.strictEqual(subscription.subscriptions, null, 'the subscription is still registered');
				assert.equal(
					unhandled.filter((reason) => reason === closeError).length,
					0,
					"the close handler's error escaped as an unhandled rejection"
				);
			} finally {
				process.off('unhandledRejection', onUnhandled);
				subscription?.end();
			}
		});
	});
});
