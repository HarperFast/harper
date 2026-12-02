/**
 * Coverage for `materializeOperationResponse`, which makes an operation's result safe to
 * send over the replication channel's single encoded message.
 *
 * The regression it guards: `get_analytics` (and other streaming ops) return their rows
 * lazily so the HTTP layer can stream — either as a lazy async-iterable or as an array of
 * unresolved per-row promises. Forwarded to a peer over replication, neither encodes safely:
 * an array of promises throws "Cannot encode a promise" (dropping the peer connection) and a
 * bare async-iterable silently encodes to `{}` (dropping every row), so a `replicated`
 * get_analytics fan-out loses the peer's rows. These assertions pin the drain at the function
 * level without spinning up a cluster.
 */

import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { materializeOperationResponse, withRequestId } from '#src/pro/replication/materializeOperationResponse';

describe('materializeOperationResponse', () => {
	it('drains an async iterable into a { results } array (the get_analytics fan-out case)', async () => {
		async function* rows() {
			yield { id: 1, node: 'a' };
			yield { id: 2, node: 'b' };
		}
		const result = await materializeOperationResponse(rows());
		assert.deepEqual(result, {
			results: [
				{ id: 1, node: 'a' },
				{ id: 2, node: 'b' },
			],
		});
	});

	it('drains an empty async iterable to { results: [] } (the lost-peer-rows shape)', async () => {
		async function* none() {}
		assert.deepEqual(await materializeOperationResponse(none()), { results: [] });
	});

	it('resolves per-row promises yielded by an async iterable', async () => {
		async function* rows() {
			yield Promise.resolve({ id: 1 });
			yield Promise.resolve({ id: 2 });
		}
		assert.deepEqual(await materializeOperationResponse(rows()), { results: [{ id: 1 }, { id: 2 }] });
	});

	it('resolves any per-row promises an array yields', async () => {
		const result = await materializeOperationResponse([Promise.resolve({ id: 1 }), Promise.resolve({ id: 2 })]);
		assert.deepEqual(result, { results: [{ id: 1 }, { id: 2 }] });
	});

	it('wraps a plain array as { results }', async () => {
		const result = await materializeOperationResponse([{ id: 1 }]);
		assert.deepEqual(result, { results: [{ id: 1 }] });
	});

	it('drains a non-array sync iterable', async () => {
		const result = await materializeOperationResponse(new Set([{ id: 1 }, { id: 2 }]));
		assert.deepEqual(result, { results: [{ id: 1 }, { id: 2 }] });
	});

	it('passes binary through unchanged — Buffer/typed arrays are not shredded into bytes', async () => {
		const buf = Buffer.from('hello');
		assert.equal(await materializeOperationResponse(buf), buf);
		const bytes = new Uint8Array([1, 2, 3]);
		assert.equal(await materializeOperationResponse(bytes), bytes);
	});

	it('propagates an error thrown mid-stream so the boundary can return an error response', async () => {
		async function* boom() {
			yield { id: 1 };
			throw new Error('mid-stream failure');
		}
		await assert.rejects(materializeOperationResponse(boom()), /mid-stream failure/);
	});

	it('returns a plain object the caller can stamp unchanged (by reference)', async () => {
		const response = { message: 'ok' };
		assert.equal(await materializeOperationResponse(response), response);
		const sealed = Object.seal({ message: 'ok', requestId: undefined });
		assert.equal(await materializeOperationResponse(sealed), sealed, 'its own writable requestId takes the stamp');
		const withSetter = Object.seal({
			id: 0,
			get requestId() {
				return this.id;
			},
			set requestId(value) {
				this.id = value;
			},
		});
		assert.equal(await materializeOperationResponse(withSetter), withSetter, 'its own setter takes the stamp');
	});

	it('copies a plain object whose own requestId is read-only, even when it is extensible', async () => {
		const response = Object.defineProperty({ message: 'ok' }, 'requestId', { value: 'stale', enumerable: true });
		const copy = await materializeOperationResponse(response);
		assert.notEqual(copy, response);
		copy.requestId = 1;
		assert.deepEqual(copy, { message: 'ok', requestId: 1 });
	});

	it('copies a frozen plain object shallowly so the caller can stamp it, leaving the original alone', async () => {
		const nested = { token: [1, 2, 3] };
		const response = Object.freeze({ message: 'ok', nested, requestId: 'stale' });
		const copy = await materializeOperationResponse(response);
		assert.notEqual(copy, response);
		assert.equal(copy.nested, nested, 'shallow: nested values are shared, not cloned');
		copy.requestId = 1;
		assert.deepEqual(copy, { message: 'ok', nested, requestId: 1 });
		assert.equal(response.requestId, 'stale');
	});

	it('copies a frozen null-prototype object by descriptor, with a fresh writable requestId slot', async () => {
		const response = Object.freeze(Object.assign(Object.create(null), { message: 'ok', requestId: 'stale' }));
		const copy = await materializeOperationResponse(response);
		assert.notEqual(copy, response);
		assert.equal(Object.getPrototypeOf(copy), null);
		assert.equal(copy.message, 'ok');
		assert.deepEqual(Object.getOwnPropertyDescriptor(copy, 'requestId'), {
			value: undefined,
			writable: true,
			enumerable: true,
			configurable: true,
		});
	});

	it('returns a class instance or an object from another realm unchanged (by reference)', async () => {
		class Answer {
			message = 'ok';
		}
		class Rootless {
			#message = 'ok';
			toJSON() {
				return { message: this.#message };
			}
		}
		Object.setPrototypeOf(Rootless.prototype, null);
		for (const response of [new Answer(), new Rootless(), runInNewContext('({ message: "ok" })')])
			assert.equal(await materializeOperationResponse(response), response);
	});

	it('does not drain a string into characters', async () => {
		assert.equal(await materializeOperationResponse('hello'), 'hello');
	});

	it('returns null and undefined unchanged', async () => {
		assert.equal(await materializeOperationResponse(null), null);
		assert.equal(await materializeOperationResponse(undefined), undefined);
	});
});

describe('withRequestId', () => {
	const snapshot = (answer) => JSON.stringify(answer);

	it('shows the encoder the result itself with the requestId, and takes it off again', () => {
		const result = { message: 'ok' };
		const seen = withRequestId(result, 7, (answer) => {
			assert.equal(answer, result);
			return snapshot(answer);
		});
		assert.equal(seen, '{"message":"ok","requestId":7}');
		assert.deepEqual(Object.keys(result), ['message']);
	});

	it("puts back the result's own requestId, in place", () => {
		const result = { requestId: 'its own', message: 'ok' };
		assert.equal(withRequestId(result, 7, snapshot), '{"requestId":7,"message":"ok"}');
		assert.deepEqual(Object.entries(result), [
			['requestId', 'its own'],
			['message', 'ok'],
		]);
	});

	it('takes it off when the encoder throws, and rethrows', () => {
		const absent = { message: 'ok' };
		const own = { message: 'ok', requestId: undefined };
		for (const result of [absent, own])
			assert.throws(
				() =>
					withRequestId(result, 7, () => {
						throw new Error('cannot encode');
					}),
				/cannot encode/
			);
		assert.deepEqual(Object.keys(absent), ['message']);
		assert.deepEqual(Object.getOwnPropertyDescriptor(own, 'requestId'), {
			value: undefined,
			writable: true,
			enumerable: true,
			configurable: true,
		});
	});

	it('calls an accessor once, to set the requestId, and never to put a value back', () => {
		const written = [];
		const result = {
			get requestId() {
				return written.at(-1);
			},
			set requestId(value) {
				written.push(value);
			},
		};
		assert.equal(withRequestId(result, 7, snapshot), '{"requestId":7}');
		assert.deepEqual(written, [7]);
	});

	it('returns what was encoded, or rethrows the encoder, when taking the requestId off throws', () => {
		const trapped = () =>
			new Proxy(
				{ message: 'ok' },
				{
					deleteProperty() {
						throw new Error('trap');
					},
				}
			);
		assert.equal(withRequestId(trapped(), 7, snapshot), '{"message":"ok","requestId":7}');
		assert.throws(
			() =>
				withRequestId(trapped(), 7, () => {
					throw new RangeError('encode');
				}),
			RangeError
		);
	});

	it('returns what was encoded when the result can no longer be changed', () => {
		const result = { message: 'ok' };
		const seen = withRequestId(result, 7, (answer) => snapshot(Object.freeze(answer)));
		assert.equal(seen, '{"message":"ok","requestId":7}');
	});

	it('throws, as the assignment always has, on a result that cannot take a requestId', () => {
		for (const result of [null, undefined, 'text', Object.freeze(new (class Answer {})())])
			assert.throws(() => withRequestId(result, 7, snapshot), TypeError);
	});
});
