'use strict';

const testUtils = require('../../testUtils.js');
const { streamAsJSON } = require('#src/server/serverHelpers/JSONStream');
const { waitFor } = require('../../waitFor');
testUtils.preTestPrep();

// A source marked as checking the event-loop budget itself, as search results are, so the serializer takes no budget
// pause of its own: a test whose premise is a row step pending when the readable fills needs the serializer to stop
// there, not at a pause that lands on the same row (on a slow runner, a pause can follow every row). Guarded, so the
// suite still loads against a build that predates the budget.
let CHECKS_BUDGET;
try {
	({ CHECKS_BUDGET } = require('#src/utility/eventLoopBudget'));
} catch {}
function checksOwnBudget(iterable) {
	if (CHECKS_BUDGET) iterable[CHECKS_BUDGET] = true;
	return iterable;
}

const assert = require('assert');
function streamToJSON(stream) {
	return new Promise((resolve, reject) => {
		let buffers = [];
		stream.on('data', function (d) {
			buffers.push(d);
		});
		stream.on('end', function () {
			try {
				resolve(JSON.parse(Buffer.concat(buffers)));
			} catch (error) {
				reject(error);
			}
		});
		stream.on('error', reject);
	});
}
describe('Test JSONStream module ', () => {
	describe(`Streaming`, function () {
		it('Streams object', async function () {
			let input = { foo: 'bar' };
			let stream = streamAsJSON(input);
			assert.deepStrictEqual(await streamToJSON(stream), input);
		});
		it('Streams array', async function () {
			let input = [{ foo: 'bar' }, { foo: 'bar2' }];
			let stream = streamAsJSON(input);
			assert.deepStrictEqual(await streamToJSON(stream), input);
		});
		it('Streams generator', async function () {
			let expected = [{ foo: 'bar' }, { foo: 'bar2' }];
			function* generateObjects() {
				yield { foo: 'bar' };
				yield { foo: 'bar2' };
			}
			let stream = streamAsJSON(generateObjects());
			assert.deepStrictEqual(await streamToJSON(stream), expected);
		});
		it('Streams async generator', async function () {
			let expected = [{ foo: 'bar' }, { foo: 'bar2' }];
			async function* generateObjects() {
				await delay(1);
				yield { foo: 'bar' };
				await delay(1);
				yield { foo: 'bar2' };
				await delay(1);
			}
			let stream = streamAsJSON(generateObjects());
			assert.deepStrictEqual(await streamToJSON(stream), expected);
		});
	});
	describe('Failure ends the stream with an error, never a clean end', function () {
		function collect(stream) {
			return new Promise((resolve) => {
				let out = '';
				let error;
				let ended = false;
				stream.on('data', (chunk) => (out += chunk));
				stream.on('error', (streamError) => (error = streamError));
				stream.on('end', () => (ended = true));
				stream.on('close', () => resolve({ out, error, ended }));
			});
		}
		function assertFailed(result, expectedOutput, message) {
			assert.strictEqual(result.ended, false, 'a failed stream must not end cleanly');
			assert.strictEqual(result.error?.message, message);
			assert.strictEqual(result.out, expectedOutput);
			assert.throws(() => JSON.parse(result.out), SyntaxError);
		}

		it('a sync iterator throwing mid-stream', async function () {
			function* rows() {
				yield { n: 0 };
				yield { n: 1 };
				throw new Error('boom');
			}
			assertFailed(await collect(streamAsJSON(rows())), '[{"n":0},{"n":1},{"error":"Error: boom"}', 'boom');
		});

		it('an async iterator rejecting mid-stream', async function () {
			async function* rows() {
				yield { n: 0 };
				await delay(1);
				throw new Error('boom');
			}
			assertFailed(await collect(streamAsJSON(rows())), '[{"n":0},{"error":"Error: boom"}', 'boom');
		});

		it('an iterator throwing before its first row', async function () {
			// eslint-disable-next-line require-yield
			async function* rows() {
				throw new Error('boom');
			}
			assertFailed(await collect(streamAsJSON(rows())), '[{"error":"Error: boom"}', 'boom');
		});

		it('keeps the outcome flags on the diagnostic element', async function () {
			const failure = Object.assign(new Error('Peer timeout'), { replicationUnconfirmed: true, retryable: false });
			function* rows() {
				yield { n: 0 };
				throw failure;
			}
			assertFailed(
				await collect(streamAsJSON(rows())),
				'[{"n":0},{"error":"Error: Peer timeout","replicationUnconfirmed":true,"retryable":false}',
				'Peer timeout'
			);
		});

		it('a rejected promise element', async function () {
			function* rows() {
				yield { n: 0 };
				yield Promise.reject(new Error('boom'));
				yield { n: 2 };
			}
			assertFailed(await collect(streamAsJSON(rows())), '[{"n":0},{"error":"Error: boom"}', 'boom');
		});

		it('a row with a non-function then field is an ordinary row', async function () {
			function* rows() {
				yield { then: 'later' };
			}
			const result = await collect(streamAsJSON(rows()));
			assert.strictEqual(result.ended, true);
			assert.deepStrictEqual(JSON.parse(result.out), [{ then: 'later' }]);
		});

		it('a thenable whose then throws', async function () {
			function* rows() {
				yield { n: 0 };
				yield {
					then() {
						throw new Error('boom');
					},
				};
			}
			assertFailed(await collect(streamAsJSON(rows())), '[{"n":0},{"error":"Error: boom"}', 'boom');
		});

		it('a row that fails to serialize', async function () {
			function* rows() {
				yield { n: 0 };
				yield {
					toJSON() {
						throw new Error('boom');
					},
				};
				yield { n: 2 };
			}
			assertFailed(await collect(streamAsJSON(rows())), '[{"n":0},{"error":"Error: boom"}', 'boom');
		});

		it('fails while its consumer is backpressured, without closing the failed iterator again', async function () {
			const rows = [];
			let returned = false;
			const iterable = checksOwnBudget({
				[Symbol.iterator]() {
					return {
						next() {
							if (rows.length) return { done: false, value: rows.shift() };
							throw new Error('z'.repeat(4000));
						},
						return() {
							returned = true;
							return { done: true };
						},
					};
				},
			});
			const stream = streamAsJSON(iterable);
			// row a flushes at once under the high-water mark; row b stays buffered until the long diagnostic
			// flushes it and pushes the readable past the mark
			rows.push({ a: 'x'.repeat(stream.readableHighWaterMark - 5000) }, { b: 'y'.repeat(6000) });
			let streamError;
			stream.on('error', (error) => (streamError = error));
			stream.read(0);
			await waitFor(() => streamError, { message: 'the stream must fail without being drained' });
			assert.strictEqual(streamError.message, 'z'.repeat(4000));
			assert.strictEqual(returned, false);
		});

		it('a falsy thrown value still fails with an error', async function () {
			function* rows() {
				yield { n: 0 };
				throw '';
			}
			const result = await collect(streamAsJSON(rows()));
			assert.strictEqual(result.ended, false);
			assert.ok(result.error instanceof Error);
		});

		it('reports an external destroy error and hands it to the active iterator', async function () {
			let thrown;
			const rows = {
				[Symbol.iterator]() {
					return {
						next: () => new Promise(() => {}),
						throw(error) {
							thrown = error;
							return { done: true };
						},
					};
				},
			};
			const stream = streamAsJSON(rows);
			const result = collect(stream);
			stream.resume();
			await delay(5);
			const external = new Error('client went away');
			stream.destroy(external);
			assert.strictEqual((await result).error, external);
			assert.strictEqual(thrown, external);
		});

		for (const [name, cleanup] of [
			[
				'throws',
				() => {
					throw new Error('cleanup failed');
				},
			],
			['rejects', () => Promise.reject(new Error('cleanup failed'))],
			['is missing', undefined],
		]) {
			it(`still fails the stream when an enclosing iterator's return() ${name}`, async function () {
				const unhandled = [];
				const onUnhandled = (reason) => unhandled.push(reason);
				process.on('unhandledRejection', onUnhandled);
				try {
					// eslint-disable-next-line require-yield -- this generator must fail before yielding a row
					function* inner() {
						throw new Error('inner failure');
					}
					let calls = 0;
					const outer = {
						[Symbol.iterator]() {
							return {
								next: () => (calls++ === 0 ? { done: false, value: inner() } : { done: true }),
								return: cleanup,
							};
						},
					};
					assertFailed(await collect(streamAsJSON(outer)), '[[{"error":"Error: inner failure"}', 'inner failure');
					await delay(10);
					assert.deepStrictEqual(unhandled, []);
				} finally {
					process.off('unhandledRejection', onUnhandled);
				}
			});
		}
	});
	describe('Failed iterator bookkeeping', function () {
		// `activeIterators` behaves as a LIFO stack under normal depth-first traversal, so the
		// failed entry is always last anyway. `sibling` is injected directly to put a second,
		// unrelated entry on the list, exercising the one case where removal has to go by
		// identity rather than position.
		const EXPECTED_OUTPUT = '[[{"error":"Error: inner failure"}';

		function runNestedFailureCase(buildInner) {
			let innerReturnCalled = false;
			let siblingReturnCalled = false;
			let outerReturnCalled = false;
			let stream;

			const sibling = {
				next: () => ({ done: false, value: 'sibling' }),
				return() {
					siblingReturnCalled = true;
					return { done: true };
				},
			};
			const activateSibling = () => stream.activeIterators.push(sibling);

			const inner = buildInner(activateSibling, () => {
				innerReturnCalled = true;
			});

			let outerCalls = 0;
			const outer = {
				[Symbol.iterator]() {
					return {
						next() {
							outerCalls++;
							if (outerCalls === 1) return { done: false, value: inner };
							throw new Error('the outer iterator must not advance past a failed element');
						},
						return() {
							outerReturnCalled = true;
							return { done: true };
						},
					};
				},
			};

			stream = streamAsJSON(outer);
			return new Promise((resolve, reject) => {
				let out = '';
				let streamError;
				let trackedAtFailure;
				const timer = setTimeout(() => {
					stream.destroy();
					reject(new Error(`timed out waiting for the stream to fail, got ${JSON.stringify(out)}`));
				}, 2000);
				stream.on('data', (chunk) => {
					out += chunk;
				});
				stream.on('error', (error) => {
					streamError = error;
					trackedAtFailure = [...stream.activeIterators];
				});
				stream.on('end', () => reject(new Error('a failed stream must not end cleanly')));
				stream.on('close', () => {
					clearTimeout(timer);
					try {
						assert.strictEqual(out, EXPECTED_OUTPUT, 'the error element is written and neither array is closed');
						assert.strictEqual(streamError?.message, 'inner failure');
						assert.strictEqual(trackedAtFailure.length, 2, 'outer and sibling remain tracked; inner must be gone');
						assert.ok(trackedAtFailure.includes(sibling));
						assert.strictEqual(outerReturnCalled, true, 'outer must still get return() on destroy');
						assert.strictEqual(
							siblingReturnCalled,
							true,
							'the unrelated active iterator must still get return() on destroy'
						);
						assert.strictEqual(innerReturnCalled, false, 'the already-failed iterator must not be returned again');
						resolve();
					} catch (error) {
						reject(error);
					}
				});
			});
		}

		it('removes the failed iterator by reference, not by its position in activeIterators, when a nested sync iterator throws', function () {
			return runNestedFailureCase((activateSibling, markInnerReturned) => ({
				[Symbol.iterator]() {
					return {
						next() {
							activateSibling();
							throw new Error('inner failure');
						},
						return: markInnerReturned,
					};
				},
			}));
		});

		it('removes the failed iterator by reference, not by its position in activeIterators, when a nested async iterator rejects', function () {
			return runNestedFailureCase((activateSibling, markInnerReturned) => ({
				[Symbol.asyncIterator]() {
					return {
						next() {
							activateSibling();
							return Promise.reject(new Error('inner failure'));
						},
						return: markInnerReturned,
					};
				},
			}));
		});
	});

	describe('Serialization pauses on the event-loop budget', function () {
		// well past the 2 ms budget, without importing it, so this suite also runs against a build that predates it
		const OVER_BUDGET_MS = 10;
		function spin(milliseconds) {
			const until = performance.now() + milliseconds;
			while (performance.now() < until);
		}
		// a 'data' listener takes every chunk as it is pushed, so the readable never applies backpressure
		async function serializeWhileTicking(value) {
			let ticks = 0;
			const ticker = setInterval(() => ticks++, 1);
			try {
				const output = await streamToJSON(streamAsJSON(value));
				return { output, ticks };
			} finally {
				clearInterval(ticker);
			}
		}
		const rows = Array.from({ length: 100_000 }, (_, i) => ({ i, name: 'row-' + i, tags: ['a', 'b'] }));

		it('lets timers run while a large array serializes', async function () {
			this.timeout(30000);
			const { output, ticks } = await serializeWhileTicking(rows);
			assert.deepStrictEqual(output, rows);
			assert.ok(ticks >= 2, `a 1 ms timer ran ${ticks} times during serialization`);
		});

		it('lets timers run while an async iterable that settles synchronously serializes', async function () {
			this.timeout(30000);
			const iterable = {
				[Symbol.asyncIterator]() {
					let i = 0;
					return { next: () => (i < rows.length ? { done: false, value: rows[i++] } : { done: true }) };
				},
			};
			const { output, ticks } = await serializeWhileTicking(iterable);
			assert.deepStrictEqual(output, rows);
			assert.ok(ticks >= 2, `a 1 ms timer ran ${ticks} times during serialization`);
		});

		it('fails with the diagnostic when the row after a pause throws', async function () {
			function* rows() {
				yield {
					toJSON() {
						spin(OVER_BUDGET_MS);
						return { n: 0 };
					},
				};
				throw new Error('boom');
			}
			const stream = streamAsJSON(rows());
			let out = '';
			let error;
			let ended = false;
			await new Promise((resolve) => {
				stream.on('data', (chunk) => (out += chunk));
				stream.on('error', (streamError) => (error = streamError));
				stream.on('end', () => (ended = true));
				stream.on('close', resolve);
			});
			assert.strictEqual(ended, false);
			assert.strictEqual(error?.message, 'boom');
			assert.strictEqual(out, '[{"n":0},{"error":"Error: boom"}');
		});

		it('stops pulling at a pause once the readable is full, until it is read', async function () {
			const ROW_COUNT = 50;
			let pulled = 0;
			const iterable = {
				[Symbol.iterator]() {
					return {
						next() {
							if (pulled === ROW_COUNT) return { done: true };
							pulled++;
							return {
								done: false,
								value: {
									toJSON() {
										spin(OVER_BUDGET_MS / 5);
										return { text: 'x'.repeat(6000) };
									},
								},
							};
						},
					};
				},
			};
			const stream = streamAsJSON(iterable);
			stream.read(0);
			await new Promise((resolve) => setTimeout(resolve, 100));
			const bytesPerRow = 6000;
			assert.ok(
				pulled * bytesPerRow < stream.readableHighWaterMark + 3 * bytesPerRow + 10_000,
				`${pulled} rows pulled into an unread stream`
			);
			const output = await streamToJSON(stream);
			assert.strictEqual(output.length, ROW_COUNT);
		});

		it('stops pulling rows that arrive asynchronously once the readable is full, until it is read', async function () {
			const ROW_COUNT = 2000;
			const ROW_BYTES = 100;
			let pulled = 0;
			const iterable = {
				[Symbol.asyncIterator]() {
					return {
						next() {
							if (pulled === ROW_COUNT) return Promise.resolve({ done: true });
							pulled++;
							return new Promise((resolve) =>
								setImmediate(() => resolve({ done: false, value: { text: 'x'.repeat(ROW_BYTES - 12) } }))
							);
						},
					};
				},
			};
			const stream = streamAsJSON(iterable);
			stream.read(0);
			await new Promise((resolve) => setTimeout(resolve, 200));
			assert.ok(
				pulled * ROW_BYTES < stream.readableHighWaterMark + 10_000,
				`${pulled} of ${ROW_COUNT} rows pulled into an unread stream`
			);
			const output = await streamToJSON(stream);
			assert.strictEqual(output.length, ROW_COUNT);
		});

		function asyncRows(count, step) {
			let pulled = 0;
			return checksOwnBudget({
				[Symbol.asyncIterator]() {
					return {
						next() {
							if (pulled === count) return Promise.resolve({ done: true });
							return step(pulled++);
						},
					};
				},
			});
		}
		function withinSeconds(promise, seconds, what) {
			let timer;
			const late = new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error(`${what} within ${seconds} s`)), seconds * 1000);
			});
			return Promise.race([promise, late]).finally(() => clearTimeout(timer));
		}

		it('fails at once when a row step rejects while the readable is full', async function () {
			let stream;
			const row = { text: 'x'.repeat(5000) };
			stream = streamAsJSON(
				asyncRows(10_000, () => {
					return new Promise((resolve, reject) =>
						setImmediate(() =>
							stream.readableLength >= stream.readableHighWaterMark
								? reject(new Error('row step failed'))
								: resolve({ done: false, value: row })
						)
					);
				})
			);
			const failed = new Promise((resolve) => stream.on('error', resolve));
			stream.read(0);
			try {
				const error = await withinSeconds(failed, 5, 'the stream failed');
				assert.match(error.message, /row step failed/);
			} finally {
				stream.destroy();
			}
		});

		it('streams to the end when a read arrives while the row that filled the readable settles', async function () {
			const ROW_COUNT = 40;
			const row = { text: 'x'.repeat(9000) };
			// each hop count lands the read at a different microtask after the held row resolves, one of them
			// between the serializer stopping and its read ending
			for (let hops = 0; hops < 12; hops++) {
				let stream;
				let release;
				stream = streamAsJSON(
					asyncRows(
						ROW_COUNT,
						() =>
							new Promise((resolve) =>
								setImmediate(() => {
									const next = () => resolve({ done: false, value: row });
									if (!release && stream.readableLength >= stream.readableHighWaterMark) release = next;
									else next();
								})
							)
					)
				);
				stream.read(0);
				const fillBy = Date.now() + 5000;
				while (!release) {
					if (Date.now() > fillBy) {
						stream.destroy();
						throw new Error('the readable never filled');
					}
					await new Promise((resolve) => setImmediate(resolve));
				}
				release();
				for (let i = 0; i < hops; i++) await Promise.resolve();
				const chunks = [];
				let chunk;
				while ((chunk = stream.read()) !== null) chunks.push(chunk);
				try {
					await withinSeconds(
						(async () => {
							for await (const chunk of stream) chunks.push(chunk);
						})(),
						5,
						`the stream ended (${hops} hops)`
					);
				} finally {
					stream.destroy();
				}
				assert.strictEqual(JSON.parse(Buffer.concat(chunks)).length, ROW_COUNT);
			}
		});

		it('observes a promise row held back by a full readable', async function () {
			const unhandled = [];
			const onUnhandled = (reason) => unhandled.push(reason);
			process.on('unhandledRejection', onUnhandled);
			let stream;
			try {
				const row = { text: 'x'.repeat(9000) };
				let heldBack = false;
				let rejected = false;
				stream = streamAsJSON(
					asyncRows(
						40,
						() =>
							new Promise((resolve) =>
								setImmediate(() => {
									if (heldBack || stream.readableLength < stream.readableHighWaterMark)
										return resolve({ done: false, value: row });
									heldBack = true;
									const failing = new Promise((_, reject) =>
										setTimeout(() => {
											rejected = true;
											reject(new Error('row failed'));
										}, 20)
									);
									resolve({ done: false, value: failing });
								})
							)
					)
				);
				stream.on('error', () => {});
				stream.read(0);
				const settleBy = Date.now() + 5000;
				while (!rejected && Date.now() < settleBy) await new Promise((resolve) => setTimeout(resolve, 5));
				assert.strictEqual(heldBack, true, 'a row was held back by the full readable');
				assert.strictEqual(rejected, true, 'the held-back row rejected');
				// unhandled rejections are reported once the microtasks after the rejection have run
				await new Promise((resolve) => setImmediate(resolve));
				assert.deepStrictEqual(unhandled, []);
			} finally {
				stream?.destroy();
				process.off('unhandledRejection', onUnhandled);
			}
		});

		for (const realm of ['this realm', 'another realm'])
			it(`observes a promise row from ${realm}, from a synchronous iterator held back by a full readable`, async function () {
				const unhandled = [];
				const onUnhandled = (reason) => unhandled.push(reason);
				process.on('unhandledRejection', onUnhandled);
				const JSONStream = streamAsJSON([]).constructor;
				let rejected = false;
				const settle = (reject) =>
					setTimeout(() => {
						rejected = true;
						reject(new Error('row failed'));
					}, 10);
				// a component's VM context makes promises that fail an instanceof Promise check in this realm
				const failing =
					realm === 'this realm'
						? new Promise((_, reject) => settle(reject))
						: require('node:vm').runInNewContext('new Promise((_, reject) => settle(reject))', { settle });
				// '[' and the first row fill the 10,000-byte batch exactly, so the comma before the promise row flushes into
				// a full readable and the serializer stops holding that row
				const stream = new JSONStream({ value: ['x'.repeat(9997), failing][Symbol.iterator](), highWaterMark: 1 });
				stream.on('error', () => {});
				try {
					stream.read(0);
					const settleBy = Date.now() + 5000;
					while (!rejected && Date.now() < settleBy) await new Promise((resolve) => setTimeout(resolve, 5));
					await new Promise((resolve) => setImmediate(resolve));
					assert.strictEqual(rejected, true, 'the held-back row rejected');
					assert.deepStrictEqual(unhandled, []);
				} finally {
					stream.destroy();
					process.off('unhandledRejection', onUnhandled);
				}
			});

		it('pulls no further row once destroyed during a pause', async function () {
			const ROW_COUNT = 50;
			let pulled = 0;
			let pulledWhenDestroyed;
			let returned = false;
			let stream;
			const iterable = {
				[Symbol.iterator]() {
					return {
						next() {
							if (pulled === ROW_COUNT) return { done: true };
							pulled++;
							return {
								done: false,
								value: {
									toJSON() {
										spin(OVER_BUDGET_MS);
										// runs once the pause that follows this row is pending, before it resumes
										queueMicrotask(() => {
											if (stream.destroyed) return;
											pulledWhenDestroyed = pulled;
											stream.destroy();
										});
										return { n: pulled };
									},
								},
							};
						},
						return() {
							returned = true;
							return { done: true };
						},
					};
				},
			};
			stream = streamAsJSON(iterable);
			stream.on('error', () => {});
			const closed = new Promise((resolve) => stream.on('close', resolve));
			stream.resume();
			await closed;
			await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
			assert.ok(pulledWhenDestroyed < ROW_COUNT, `destroyed after ${pulledWhenDestroyed} of ${ROW_COUNT} rows`);
			assert.strictEqual(pulled, pulledWhenDestroyed);
			assert.strictEqual(returned, true);
		});
	});
});

function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
