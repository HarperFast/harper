const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const { setTimeout: delay } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const { transaction } = require('#src/resources/transaction');
const { readLocalIssuanceCeiling } = require('#src/resources/auditStore');
const { waitFor } = require('../waitFor');
require('#src/server/serverHelpers/serverUtilities');

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';

describe('Table.withKeysLocked (harper#2707)', () => {
	let Counters;
	let Orders;
	let nextId = 1;
	const id = () => `wkl-${nextId++}`;
	const gate = () => {
		let open;
		const opened = new Promise((resolve) => (open = resolve));
		return { opened, open };
	};
	const increment = (key) =>
		Counters.withKeysLocked([key], async (context) => {
			const n = (await Counters.get(key, context))?.n ?? 0;
			await delay(1);
			await Counters.put({ id: key, n: n + 1 }, context);
			return n + 1;
		});

	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
		Counters = table({
			table: 'WithKeysLockedCounters',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }],
		});
		Orders = table({
			table: 'WithKeysLockedOrders',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
	});

	it('throws 501 on LMDB', async function () {
		if (!isLMDB) return this.skip();
		await assert.rejects(
			Counters.withKeysLocked(['a'], () => {}),
			(error) => error.statusCode === 501
		);
	});

	describe('on RocksDB', () => {
		before(function () {
			if (isLMDB) this.skip();
		});

		it('serializes read-modify-write so every increment lands and returns a distinct value', async () => {
			const key = id();
			const results = await Promise.all(Array.from({ length: 30 }, () => increment(key)));
			assert.deepStrictEqual(
				results.sort((a, b) => a - b),
				Array.from({ length: 30 }, (_, i) => i + 1)
			);
			assert.strictEqual((await Counters.get(key)).n, 30);
		});

		it('keeps every increment when the holder alternates between threads', async () => {
			const key = id();
			const worker = new Worker(__dirname + '/withKeysLocked-thread.js', { workerData: { addPorts: [] } });
			// Harper's own thread messages share this port, so anything but the fixture's replies is skipped.
			const next = (type) =>
				new Promise((resolve, reject) => {
					const settle = (outcome, value) => {
						clearTimeout(deadline);
						worker.off('message', onMessage);
						worker.off('error', onError);
						worker.off('exit', onExit);
						outcome(value);
					};
					const onMessage = (message) => {
						if (message?.type === type) settle(resolve, message);
						else if (message?.type === 'error') settle(reject, Object.assign(new Error(message.message), message));
					};
					const onError = (error) => settle(reject, error);
					const onExit = (code) => settle(reject, new Error(`the worker exited (${code})`));
					const deadline = setTimeout(() => settle(reject, new Error(`no ${type} from the worker`)), 20_000);
					worker.on('message', onMessage);
					worker.on('error', onError);
					worker.on('exit', onExit);
				});
			try {
				await next('ready');
				const done = next('done');
				worker.postMessage({ type: 'run', id: key, count: 50 });
				const [{ observed }, ...mine] = await Promise.all([done, ...Array.from({ length: 50 }, () => increment(key))]);
				assert.deepStrictEqual(
					[...observed, ...mine].sort((a, b) => a - b),
					Array.from({ length: 100 }, (_, i) => i + 1),
					'every holder read its predecessor and no write was dropped as an older version'
				);
			} finally {
				await worker.terminate();
			}
		});

		it('acquires in one canonical order, so reversed and duplicated declarations do not deadlock', async () => {
			const [a, b] = [id(), id()];
			const run = (ids) => Counters.withKeysLocked(ids, async () => delay(5), { timeout: 2000 }).then(() => 'done');
			assert.deepStrictEqual(await Promise.all([run([a, b]), run([b, a, b]), run([a, a, b])]), [
				'done',
				'done',
				'done',
			]);
		});

		it('excludes lock() on the same key, in both directions', async () => {
			const key = id();
			const holding = gate();
			const entered = gate();
			const held = Counters.withKeysLocked([key], () => {
				entered.open();
				return holding.opened;
			});
			await entered.opened;
			await assert.rejects(
				transaction(() => Counters.lock(key, { timeout: 50 })),
				(error) => error.statusCode === 423
			);
			holding.open();
			await held;
			await transaction(async () => {
				await Counters.lock(key);
				await assert.rejects(
					Counters.withKeysLocked([key], () => {}, { timeout: 50 }),
					(error) => error.statusCode === 409,
					'the caller holds it, so it is refused rather than left to wait on itself'
				);
			});
			const outside = gate();
			const lockTaken = gate();
			const locked = transaction(async () => {
				await Counters.lock(key);
				lockTaken.open();
				await outside.opened;
			});
			await lockTaken.opened;
			await assert.rejects(
				Counters.withKeysLocked([key], () => {}, { timeout: 50 }),
				(error) => error.statusCode === 423
			);
			outside.open();
			await locked;
		});

		it('commits table writes with the keyed writes, or neither', async () => {
			const [key, order] = [id(), id()];
			await assert.rejects(
				Counters.withKeysLocked([key], async (context) => {
					await Counters.put({ id: key, n: 1 }, context);
					await Orders.put({ id: order });
					throw new Error('abort');
				}),
				/abort/
			);
			assert.strictEqual(await Counters.get(key), null);
			assert.strictEqual(await Orders.get(order), null);
			await Counters.withKeysLocked([key], async (context) => {
				await Counters.put({ id: key, n: 1 }, context);
				await Orders.put({ id: order });
			});
			assert.strictEqual((await Counters.get(key)).n, 1);
			assert.ok(await Orders.get(order));
		});

		it('releases every acquired key when a later one times out, or an id is invalid', async () => {
			const [a, b] = [id(), id()];
			const holding = gate();
			const entered = gate();
			const held = Counters.withKeysLocked([b], () => {
				entered.open();
				return holding.opened;
			});
			await entered.opened;
			await assert.rejects(
				Counters.withKeysLocked([a, b], () => {}, { timeout: 50 }),
				(error) => error.statusCode === 423
			);
			holding.open();
			await held;
			await assert.rejects(
				Counters.withKeysLocked([a, true], () => {}),
				(error) => error.statusCode === 400
			);
			assert.strictEqual(await Counters.withKeysLocked([a, b], () => 'free', { timeout: 50 }), 'free');
		});

		it('aborts a transaction submitted after a lease ran out', async () => {
			const key = id();
			await assert.rejects(
				Counters.withKeysLocked(
					[key],
					async (context) => {
						await delay(150);
						await Counters.put({ id: key, n: 1 }, context);
					},
					{ lease: 100 }
				),
				(error) => error.statusCode === 409
			);
			assert.strictEqual(await Counters.get(key), null);
			const keyOnlyRead = id();
			const order = id();
			await assert.rejects(
				Counters.withKeysLocked(
					[keyOnlyRead],
					async () => {
						await delay(150);
						await Orders.put({ id: order });
					},
					{ lease: 100 }
				),
				(error) => error.statusCode === 409,
				'a key that was only read still guards the commit'
			);
			assert.strictEqual(await Orders.get(order), null);
		});

		it('refuses a write to another database, which its locks would not fence', async () => {
			const Settings = table({
				table: 'WithKeysLockedSettings',
				database: 'other',
				attributes: [{ name: 'id', isPrimaryKey: true }],
			});
			const key = id();
			await Settings.put({ id: key, n: 1 });
			await assert.rejects(
				Counters.withKeysLocked([key], async (context) => {
					assert.strictEqual((await Settings.get(key, context)).n, 1);
					await Counters.put({ id: key, n: 1 }, context);
					await Settings.put({ id: key, n: 2 }, context);
				}),
				{ statusCode: 400 }
			);
			assert.strictEqual(await Counters.get(key), null);
			assert.strictEqual((await Settings.get(key)).n, 1);
		});

		it('refuses a commit from inside the callback, so none of the callback commits', async () => {
			const [key, order] = [id(), id()];
			await assert.rejects(
				Counters.withKeysLocked([key], async (context) => {
					await Counters.put({ id: key, n: 1 }, context);
					await Orders.put({ id: order }, context);
					await context.transaction.commit();
				}),
				(error) => error.statusCode === 400
			);
			assert.strictEqual(await Counters.get(key), null);
			assert.strictEqual(await Orders.get(order), null);
		});

		it('refuses a nested call, and a caller with a pending write to a declared key', async () => {
			const [key, other] = [id(), id()];
			const started = performance.now();
			await Counters.withKeysLocked([key], async () => {
				await assert.rejects(
					Counters.withKeysLocked([other, key], () => {}, { timeout: 2000 }),
					{ statusCode: 400 }
				);
				await assert.rejects(
					Counters.withKeysLocked([other], () => {}),
					{ statusCode: 400 }
				);
			});
			assert.ok(performance.now() - started < 1000, 'refused rather than left to time out');
			await transaction(async () => {
				await Counters.put({ id: key, n: 5 });
				await assert.rejects(
					Counters.withKeysLocked([key], (context) => Counters.put({ id: key, n: 1 }, context)),
					(error) => error.statusCode === 409
				);
			});
			assert.strictEqual(await Counters.withKeysLocked([key, other], () => 'free', { timeout: 50 }), 'free');
		});

		it('stops waiting once the caller is cancelled, releasing what it took', async () => {
			const a = id();
			const b = `${a}-b`;
			const holding = gate();
			const entered = gate();
			const held = Counters.withKeysLocked([b], () => {
				entered.open();
				return holding.opened;
			});
			await entered.opened;
			const controller = new AbortController();
			let ran = false;
			const cancelled = transaction({ signal: controller.signal }, () =>
				Counters.withKeysLocked([a, b], () => (ran = true), { timeout: 5000 })
			);
			const isHeld = (key) =>
				Counters.withKeysLocked([key], () => false, { timeout: 1 }).catch((error) => error.statusCode === 423);
			await waitFor(() => isHeld(a));
			const started = performance.now();
			controller.abort();
			await assert.rejects(cancelled, (error) => error.statusCode === 499);
			assert.ok(performance.now() - started < 1000, 'stopped waiting on the abort, not on the release or the timeout');
			assert.strictEqual(ran, false);
			assert.strictEqual(await isHeld(a), false);
			holding.open();
			await held;
		});

		it('refuses an id together with a one-element array of it, which share one lock', async () => {
			await assert.rejects(
				Counters.withKeysLocked([5, [5]], () => {}),
				(error) => error.statusCode === 400
			);
		});

		it('refuses a one-element array of an id its caller holds through lock(), rather than waiting on itself', async () => {
			const key = id();
			const started = performance.now();
			await transaction(async () => {
				await Counters.lock(key);
				await assert.rejects(
					Counters.withKeysLocked([[key]], () => {}, { timeout: 2000 }),
					(error) => error.statusCode === 409
				);
			});
			assert.ok(performance.now() - started < 1000, 'refused rather than left to time out');
		});

		it('refuses a commit from inside the callback marked done', async () => {
			const key = id();
			await assert.rejects(
				Counters.withKeysLocked([key], async (context) => {
					await Counters.put({ id: key, n: 1 }, context);
					await context.transaction.commit({ doneWriting: true });
				}),
				(error) => error.statusCode === 400
			);
			assert.strictEqual(await Counters.get(key), null);
		});

		it('refuses an empty commit from inside the callback, which would end or move the locked scope', async () => {
			const key = id();
			await assert.rejects(
				Counters.withKeysLocked([key], async (context) => {
					await Counters.get(key, context);
					await context.transaction.commit({ doneWriting: true });
					await Counters.put({ id: key, n: 1 }, context);
				}),
				(error) => error.statusCode === 400
			);
			assert.strictEqual(await Counters.get(key), null);
		});

		it('refuses to wait on its own lock under the other record key of a one-element array', async () => {
			// A string and its one-element array encode alike, so only a non-string id has a second record key.
			const key = nextId++ + 200000;
			const started = performance.now();
			await transaction(async () => {
				await Counters.lock({ id: [key] });
				await assert.rejects(
					Counters.withKeysLocked([key], () => {}, { timeout: 2000 }),
					(error) => error.statusCode === 409
				);
			});
			await Counters.withKeysLocked([key], () =>
				assert.rejects(Counters.lock({ id: [key] }, { timeout: 2000 }), (error) => error.statusCode === 409)
			);
			await transaction(async () => {
				await Counters.put({ id: [key], n: 1 });
				await assert.rejects(
					Counters.withKeysLocked([key], () => {}, { timeout: 2000 }),
					(error) => error.statusCode === 409
				);
			});
			assert.ok(performance.now() - started < 1000, 'refused rather than left to time out');
		});

		it('re-enters lock() on a declared key, but refuses to turn it into a hold the callback cannot outlive', async () => {
			for (const key of [id(), nextId++ + 100000]) {
				await Counters.withKeysLocked([key], async (context) => {
					await Counters.lock(key, { timeout: 2000 }, context);
					await Counters.put({ id: key, n: 1 }, context);
					await assert.rejects(Counters.lock(key, { hold: true }, context), (error) => error.statusCode === 409);
				});
				assert.strictEqual((await Counters.get(key)).n, 1);
				assert.strictEqual(await Counters.withKeysLocked([key], () => 'free', { timeout: 50 }), 'free');
			}
		});

		it('keeps a declared key locked when a joined lock() is unlocked inside the callback', async () => {
			const key = id();
			await Counters.withKeysLocked([key], async (context) => {
				const joined = await Counters.lock(key, { timeout: 2000 }, context);
				assert.strictEqual(await joined.unlock(), false);
				await assert.rejects(
					transaction({}, () => Counters.withKeysLocked([key], () => {}, { timeout: 20 })),
					(error) => error.statusCode === 423
				);
				await Counters.put({ id: key, n: 2 }, context);
			});
			assert.strictEqual((await Counters.get(key)).n, 2);
		});

		it('scopes the one-element-array alias to the locked table, and treats [[x]] as [x]', async () => {
			const key = nextId++ + 300000;
			await Counters.withKeysLocked([key], (context) => Orders.lock({ id: [key] }, { timeout: 2000 }, context));
			await transaction(async () => {
				await Counters.lock(key);
				await assert.rejects(
					Counters.withKeysLocked([[[key]]], () => {}, { timeout: 2000 }),
					(error) => error.statusCode === 409
				);
			});
			await assert.rejects(
				Counters.withKeysLocked([[[key]], key], () => {}, { timeout: 2000 }),
				(error) => error.statusCode === 400
			);
			assert.strictEqual(
				await Counters.withKeysLocked([[[key]], [key]], () => 'deduplicated', { timeout: 2000 }),
				'deduplicated'
			);
		});

		it('refuses to run under a write precondition it would not apply', async () => {
			const { WRITE_CONDITION } = require('#src/resources/Resource');
			const key = id();
			await assert.rejects(
				transaction({ [WRITE_CONDITION]: { id: key } }, () => Counters.withKeysLocked([key], () => 'ran')),
				(error) => error.statusCode === 501
			);
			await assert.rejects(
				transaction({ [WRITE_CONDITION]: { recordId: key, optional: true, Resource: Counters } }, () =>
					Counters.withKeysLocked([key], () => 'ran')
				),
				(error) => error.statusCode === 501
			);
			await assert.rejects(
				transaction({ [WRITE_CONDITION]: { recordId: id(), optional: true, Resource: Orders } }, () =>
					Counters.withKeysLocked([key], () => 'ran')
				),
				{ statusCode: 501 }
			);
			assert.strictEqual(
				await transaction({ [WRITE_CONDITION]: { optional: true } }, () => Counters.withKeysLocked([key], () => 'ran')),
				'ran'
			);
		});

		it('orders [null] and the string id null consistently, so reversed declarations do not deadlock', async () => {
			const runs = Array.from({ length: 10 }, (_, i) =>
				Counters.withKeysLocked(i % 2 ? [[null], 'null'] : ['null', [null]], () => delay(2), { timeout: 2000 })
			);
			await Promise.all(runs);
		});

		it('refuses a scope other than node', async () => {
			await assert.rejects(
				Counters.withKeysLocked([id()], () => {}, { scope: 'cluster' }),
				(error) => error.statusCode === 400
			);
		});

		it('aborts a submission whose only-read key lapsed while a read iterator was open', async () => {
			const key = id();
			const order = id();
			await Orders.put({ id: id() });
			await Orders.put({ id: id() });
			await assert.rejects(
				Counters.withKeysLocked(
					[key],
					async (context) => {
						const iterator = Orders.search({ conditions: [] }, context)[Symbol.asyncIterator]();
						await iterator.next();
						await delay(150);
						await Orders.put({ id: order }, context);
					},
					{ lease: 100 }
				),
				(error) => error.statusCode === 409
			);
			assert.strictEqual(await Orders.get(order), null);
		});

		it('aborts a submission whose lock() write lapsed while a read iterator was open', async () => {
			const [key, other] = [id(), id()];
			await Orders.put({ id: id() });
			await Orders.put({ id: id() });
			await assert.rejects(
				Counters.withKeysLocked([key], async (context) => {
					await Counters.lock(other, { lease: 100 }, context);
					await Counters.put({ id: other, n: 1 }, context);
					const iterator = Orders.search({ conditions: [] }, context)[Symbol.asyncIterator]();
					await iterator.next();
					await delay(150);
				}),
				(error) => error.statusCode === 409
			);
			assert.strictEqual(await Counters.get(other), null);
		});

		it('is not closed out by the open-transaction monitor until a lease lapses', async () => {
			const { getTxnExpiration, setTxnExpiration } = require('#src/resources/DatabaseTransaction');
			const previous = getTxnExpiration();
			try {
				const key = id();
				const result = await Counters.withKeysLocked(
					[key],
					async (context) => {
						await Counters.get(key, context);
						context.transaction.timeout = 0;
						setTxnExpiration(20);
						await delay(120);
						await Counters.put({ id: key, n: 1 }, context);
						return 'committed';
					},
					{ lease: 5000 }
				);
				assert.strictEqual(result, 'committed');
				assert.strictEqual((await Counters.get(key)).n, 1);
				const late = id();
				await assert.rejects(
					Counters.withKeysLocked(
						[key],
						async (context) => {
							await Counters.get(key, context);
							context.transaction.timeout = 0;
							await waitFor(() => context.transaction?.timedOut, 2000);
							await assert.rejects(async () => Counters.create({ id: late, n: 1 }, context), { statusCode: 422 });
							await assert.rejects(async () => Orders.create({ id: late }), { statusCode: 422 });
							await Counters.put({ id: late, n: 2 }, context);
						},
						{ lease: 100 }
					),
					{ statusCode: 422 }
				);
				assert.strictEqual(await Orders.get(late), null);
				assert.strictEqual(await Counters.get(late), null, 'nothing written after the poison commits');
			} finally {
				setTxnExpiration(previous);
			}
		});

		it('keeps a write without an explicit context in the locked transaction', async () => {
			const key = id();
			const order = id();
			await assert.rejects(
				Counters.withKeysLocked([key], async () => {
					await Orders.create({ id: order });
					throw new Error('declined');
				}),
				/declined/
			);
			assert.strictEqual(await Orders.get(order), null);
		});

		it('refuses every write after the callback aborts its transaction, and does not report success', async () => {
			const key = id();
			const [late, stray] = [id(), id()];
			let strayResult;
			await assert.rejects(
				Counters.withKeysLocked([key], async (context) => {
					await Counters.put({ id: key, n: 1 }, context);
					const target = await Counters.update(key, context);
					context.transaction.abort();
					target.n = 2;
					await assert.rejects(async () => target.save(), { statusCode: 409 });
					await assert.rejects(async () => Counters.put({ id: key, n: 2 }, context), { statusCode: 409 });
					await assert.rejects(async () => Orders.create({ id: late }), { statusCode: 409 });
					await assert.rejects(async () => Orders.put({ id: late }, context), { statusCode: 409 });
					strayResult = Promise.resolve()
						.then(() => Orders.create({ id: stray }))
						.then(
							() => 'landed',
							(error) => error.statusCode
						);
					return 'returned';
				}),
				{ statusCode: 409 }
			);
			assert.strictEqual(await strayResult, 409);
			assert.strictEqual(await Counters.get(key), null);
			assert.strictEqual(await Orders.get(late), null);
			assert.strictEqual(await Orders.get(stray), null);
			assert.strictEqual(await increment(key), 1);
		});

		it('reports a cancellation, not a generic refusal, for writes after the caller disconnects', async () => {
			const key = id();
			const late = id();
			const controller = new AbortController();
			await assert.rejects(
				transaction({ signal: controller.signal }, () =>
					Counters.withKeysLocked([key], async (context) => {
						await Counters.put({ id: key, n: 1 }, context);
						controller.abort();
						await waitFor(() => context.transaction.disconnected, 2000);
						await assert.rejects(async () => Orders.create({ id: late }), { statusCode: 499 });
						return 'returned';
					})
				),
				{ statusCode: 499 }
			);
			assert.strictEqual(await Counters.get(key), null);
			assert.strictEqual(await Orders.get(late), null);
		});

		it('refuses a write to another database from a source hook its commit runs', async () => {
			const Settings = table({
				table: 'WithKeysLockedSettings',
				database: 'other',
				attributes: [{ name: 'id', isPrimaryKey: true }],
			});
			const Sourced = table({
				table: 'WithKeysLockedSourced',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }],
			});
			const settle = (write) =>
				Promise.resolve()
					.then(write)
					.then(
						() => 'landed',
						(error) => error.statusCode
					);
			const [key, ambientKey, siblingKey] = [id(), id(), id()];
			let late, ambient, leftBehind, sibling;
			Sourced.sourcedFrom({
				get() {},
				async patch(key, record, context) {
					await Orders.put({ id: key }, context);
					late = settle(() => Settings.put({ id: key, n: record.n }, context));
					ambient = settle(() => Settings.put({ id: ambientKey }));
					await Promise.all([late, ambient]);
					// work the hook leaves running resumes after the commit has been submitted
					let after = Promise.resolve();
					for (let i = 0; i < 10; i++) after = after.then();
					leftBehind = after.then(() => settle(() => sibling.patch({ n: 2 })));
				},
			});
			await Counters.withKeysLocked([key], async (context) => {
				sibling = await Counters.update(siblingKey, context);
				// an instance change is saved by the commit, which runs the source hook after the callback returned
				const target = await Sourced.update(key, context);
				target.n = 3;
			});
			assert.strictEqual(await late, 400);
			assert.strictEqual(await ambient, 400);
			assert.strictEqual(await leftBehind, 409);
			assert.strictEqual(await Settings.get(key), null);
			assert.strictEqual(await Settings.get(ambientKey), null);
			assert.strictEqual(await Counters.get(siblingKey), null);
			assert.ok(await Orders.get(key), "the hook's own write commits with the transaction");
		});

		it('refuses the commit when a key lapses during a source hook, after a prompt callback', async () => {
			const Sourced = table({
				table: 'WithKeysLockedSourcedLapse',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }],
			});
			Sourced.sourcedFrom({
				get() {},
				async patch() {
					await delay(150);
				},
			});
			const [written, read, target] = [id(), id(), id()];
			await assert.rejects(
				Counters.withKeysLocked(
					[written],
					async (context) => {
						await Counters.put({ id: written, n: 1 }, context);
						(await Sourced.update(target, context)).n = 1;
					},
					{ lease: 100 }
				),
				{ statusCode: 409 }
			);
			assert.strictEqual(await Counters.get(written), null);
			assert.strictEqual(await Sourced.get(target), null);

			await Orders.put({ id: id() });
			await Orders.put({ id: id() });
			const order = id();
			await assert.rejects(
				Counters.withKeysLocked(
					[read],
					async (context) => {
						await Counters.get(read, context);
						await Orders.search({ conditions: [] }, context)[Symbol.asyncIterator]().next();
						await Orders.put({ id: order }, context);
						(await Sourced.update(target, context)).n = 2;
					},
					{ lease: 100 }
				),
				{ statusCode: 409 }
			);
			assert.strictEqual(await Orders.get(order), null);
			assert.strictEqual(await Sourced.get(target), null);
		});

		it('refuses a write from a source hook after the hook aborted the transaction', async () => {
			const Sourced = table({
				table: 'WithKeysLockedSourcedAbort',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }],
			});
			const [key, siblingKey] = [id(), id()];
			let sibling, afterAbort;
			Sourced.sourcedFrom({
				get() {},
				async patch(key, record, context) {
					await Promise.resolve();
					context.transaction.abort();
					afterAbort = await Promise.resolve()
						.then(() => sibling.patch({ n: 2 }))
						.then(
							() => 'landed',
							(error) => error.statusCode
						);
				},
			});
			await assert.rejects(
				Counters.withKeysLocked([key], async (context) => {
					sibling = await Counters.update(siblingKey, context);
					const target = await Sourced.update(key, context);
					target.n = 3;
				})
			);
			assert.strictEqual(afterAbort, 409);
			assert.strictEqual(await Counters.get(siblingKey), null);
		});

		it('refuses a write that arrives once its commit has been submitted', async () => {
			const key = id();
			const strayKey = id();
			let stray = Promise.resolve();
			let strayInstance = Promise.resolve();
			await Counters.withKeysLocked([key], async (context) => {
				await Counters.put({ id: key, n: 1 }, context);
				const target = await Counters.update(strayKey, context);
				// microtasks drain before the native commit can settle, so these run between submission and settling
				for (let i = 0; i < 10; i++) stray = stray.then();
				const settle = (write) =>
					write.then(
						() => 'landed',
						(error) => error.statusCode
					);
				stray = stray.then(() => {
					assert.notStrictEqual(context.transaction.open, 1, 'submitted');
					strayInstance = settle(Promise.resolve().then(() => target.patch({ n: 2 })));
					return settle(Promise.resolve().then(() => Orders.put({ id: strayKey }, context)));
				});
			});
			assert.strictEqual(await stray, 409);
			assert.strictEqual(await strayInstance, 409);
			assert.strictEqual(await Orders.get(strayKey), null);
			assert.strictEqual(await Counters.get(strayKey), null);
		});

		it("releases its context's transaction once it settles", async () => {
			const { isReleasedTransaction } = require('#src/resources/DatabaseTransaction');
			const key = id();
			let committed;
			await Counters.withKeysLocked([key], async (context) => {
				committed = context;
				await Counters.put({ id: key, n: 1 }, context);
			});
			assert.ok(isReleasedTransaction(committed.transaction));
			let aborted;
			await assert.rejects(
				Counters.withKeysLocked([key], async (context) => {
					aborted = context;
					context.transaction.abort();
				}),
				{ statusCode: 409 }
			);
			assert.ok(isReleasedTransaction(aborted.transaction));
		});

		it('refuses a callback that returns after a lease lapsed, though it only read', async () => {
			const key = id();
			await assert.rejects(
				Counters.withKeysLocked(
					[key],
					async (context) => {
						await Counters.get(key, context);
						await delay(150);
						return 'stale';
					},
					{ lease: 100 }
				),
				{ statusCode: 409 }
			);
			assert.strictEqual(await increment(key), 1);
		});

		it('refuses a declared key its caller wrote while this call waited for it', async () => {
			const key = id();
			const holding = gate();
			const entered = gate();
			const held = Counters.withKeysLocked([key], () => {
				entered.open();
				return holding.opened;
			});
			await entered.opened;
			const caller = {};
			await assert.rejects(
				transaction(caller, async () => {
					const waiting = Counters.withKeysLocked([key], () => 'ran', { timeout: 5000 });
					await Counters.put({ id: key, n: 5 }, caller);
					holding.open();
					return await waiting;
				}),
				{ statusCode: 409 }
			);
			await held;
			assert.strictEqual(await Counters.get(key), null);
		});

		it('refuses a declared key its caller wrote while this call waited for another', async () => {
			const a = id();
			const b = `${a}-b`;
			const holding = gate();
			const entered = gate();
			const held = Counters.withKeysLocked([b], () => {
				entered.open();
				return holding.opened;
			});
			await entered.opened;
			const caller = {};
			await assert.rejects(
				transaction(caller, async () => {
					let ran = false;
					const waiting = Counters.withKeysLocked([a, b], () => (ran = true), { timeout: 5000 });
					await Counters.put({ id: b, n: 5 }, caller);
					holding.open();
					try {
						return await waiting;
					} finally {
						assert.strictEqual(ran, false);
					}
				}),
				{ statusCode: 409 }
			);
			await held;
			assert.strictEqual(await Counters.get(b), null);
		});

		it('refuses ids that are not a non-empty array, or a callback that is not a function', async () => {
			await assert.rejects(
				Counters.withKeysLocked('user:1', () => {}),
				(error) => error.statusCode === 400
			);
			await assert.rejects(
				Counters.withKeysLocked([], () => 'ran'),
				{ statusCode: 400 }
			);
			await assert.rejects(Counters.withKeysLocked([id()]), { statusCode: 400 });
		});

		it('runs independently of the enclosing transaction, with the caller identity', async () => {
			const key = id();
			const user = { username: 'carol' };
			let seen;
			await assert.rejects(
				transaction({ user }, async () => {
					await Counters.withKeysLocked([key], async (context) => {
						seen = context.user;
						await Counters.put({ id: key, n: 1 }, context);
					});
					throw new Error('outer abort');
				}),
				/outer abort/
			);
			assert.strictEqual(seen, user);
			assert.strictEqual((await Counters.get(key)).n, 1, 'committed before the enclosing transaction aborted');
		});

		describe('stamping above the admitted state (harper#2540)', () => {
			// The local key ratchet is process-wide, so wait for the clock to pass the last admission.
			let aheadUntil = 0;
			const futureTimestamp = (aheadMs = 1_000) => (aheadUntil = Math.max(aheadUntil + 1, Date.now() + aheadMs));
			const entryOf = (key) => Counters.primaryStore.getEntry(key);
			after(async () => {
				const rootStore = Counters.primaryStore.rootStore;
				const coveredUntil = () => Math.max(aheadUntil, readLocalIssuanceCeiling(Counters.auditStore));
				const deadline = Date.now() + 30_000;
				while (rootStore.getMonotonicTimestamp() <= coveredUntil() && Date.now() < deadline) await delay(10);
			});

			it('outranks a record stamped ahead of the clock, whichever key the callback writes first', async () => {
				const near = id();
				const far = id();
				const nearAt = futureTimestamp();
				const farAt = futureTimestamp(1_500);
				await transaction({ timestamp: nearAt }, () => Counters.put({ id: near, n: 1 }));
				await transaction({ timestamp: farAt }, () => Counters.put({ id: far, n: 1 }));
				await Counters.withKeysLocked([near, far], async (context) => {
					await Orders.put({ id: id() }, context);
					await Counters.put({ id: near, n: 2 }, context);
					await Counters.put({ id: far, n: 2 }, context);
				});
				assert.strictEqual(entryOf(near).value.n, 2, 'the nearer write is stored');
				assert.strictEqual(entryOf(far).value.n, 2, 'the farther write is stored');
				assert.ok(entryOf(near).version > farAt, 'one commit, stamped above every admitted version');
			});

			it('outranks a tombstone stamped ahead of the clock', async () => {
				const key = id();
				await Counters.put({ id: key, n: 0 });
				const deletedAt = futureTimestamp();
				await transaction({ timestamp: deletedAt }, () => Counters.delete(key));
				await Counters.withKeysLocked([key], (context) => Counters.put({ id: key, n: 3 }, context));
				assert.strictEqual((await Counters.get(key))?.n, 3, 'the re-create survived the tombstone');
			});

			it('refuses a record stamped beyond storage.maxLockClockSkew, releasing every key it took', async () => {
				const key = id();
				const other = id();
				await transaction({ timestamp: Date.now() + 60_000 }, () => Counters.put({ id: key, n: 0 }));
				let ran = false;
				await assert.rejects(
					Counters.withKeysLocked([key, other], () => (ran = true)),
					(error) => error.message.includes('maxLockClockSkew')
				);
				assert.strictEqual(ran, false);
				assert.strictEqual(await Counters.withKeysLocked([other], () => 'free', { timeout: 50 }), 'free');
			});
		});
	});
});
