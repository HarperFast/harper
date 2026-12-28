'use strict';

const assert = require('node:assert');
const http = require('node:http');
const { Readable } = require('node:stream');
const { generate } = require('mqtt-packet');
const testUtils = require('../../testUtils.js');
const { packageBindings } = require('../../packageBindings.mts');
testUtils.preTestPrep();

const {
	contentTypes,
	getDeserializer,
	findBestSerializer,
	isPassThroughEnvelope,
	isHttpPassThroughEnvelope,
	serialize,
	serializeMessage,
	toCsvStream,
	buildSelectColumns,
	recordAppliedSelect,
	waitForStreamStartup,
	discardSerializedStream,
	brotliOptions,
} = require('#src/server/serverHelpers/contentTypes');
const { constants } = require('node:zlib');
const { pipeBodyToResponse } = require('#src/server/http');
const { Headers } = require('#src/server/serverHelpers/Headers');

function streamToString(readable) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		readable.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
		readable.on('end', () => resolve(Buffer.concat(chunks).toString()));
		readable.on('error', reject);
	});
}

describe('contentTypes – application/x-ndjson', function () {
	const handler = contentTypes.get('application/x-ndjson');
	const handlerAlias = contentTypes.get('application/ndjson');

	describe('registration', function () {
		it('registers application/x-ndjson', function () {
			assert.ok(handler, 'application/x-ndjson should be registered');
		});

		it('registers application/ndjson alias pointing to same handler', function () {
			assert.strictEqual(handlerAlias, handler, 'application/ndjson alias should reference the same handler object');
		});

		it('has q value of 0.7', function () {
			assert.strictEqual(handler.q, 0.7);
		});
	});

	describe('serialize (non-streaming)', function () {
		it('serializes a plain object as JSON followed by newline', function () {
			const result = handler.serialize({ a: 1, b: 'two' });
			assert.strictEqual(result, '{"a":1,"b":"two"}\n');
		});

		it('serializes an array as JSON followed by newline', function () {
			const result = handler.serialize([1, 2, 3]);
			assert.strictEqual(result, '[1,2,3]\n');
		});
	});

	describe('serializeStream – sync iterator', function () {
		it('emits one JSON line per item from a sync iterable', async function () {
			const items = [{ id: 1 }, { id: 2 }, { id: 3 }];
			const readable = handler.serializeStream(items);
			const output = await streamToString(readable);
			const lines = output.trim().split('\n');
			assert.strictEqual(lines.length, 3);
			assert.deepStrictEqual(JSON.parse(lines[0]), { id: 1 });
			assert.deepStrictEqual(JSON.parse(lines[1]), { id: 2 });
			assert.deepStrictEqual(JSON.parse(lines[2]), { id: 3 });
		});

		it('emits one JSON line per element from a plain array (streaming path)', async function () {
			// Arrays are iterables, so they take the streaming path and each element becomes a line
			const readable = handler.serializeStream([{ a: 1 }, { a: 2 }]);
			const output = await streamToString(readable);
			const lines = output.trim().split('\n');
			assert.strictEqual(lines.length, 2);
			assert.deepStrictEqual(JSON.parse(lines[0]), { a: 1 });
			assert.deepStrictEqual(JSON.parse(lines[1]), { a: 2 });
		});

		it('serializes a scalar (non-iterable) as a single JSON line', function () {
			const result = handler.serializeStream({ x: 42 });
			// plain object with no Symbol.iterator – falls through to single serialize
			assert.strictEqual(result, '{"x":42}\n');
		});
	});

	describe('serializeStream – async iterator', function () {
		it('streams one JSON line per item from an async generator', async function () {
			async function* source() {
				yield { seq: 'a' };
				yield { seq: 'b' };
			}

			const readable = handler.serializeStream(source());
			const output = await streamToString(readable);
			const lines = output.trim().split('\n');
			assert.strictEqual(lines.length, 2);
			assert.deepStrictEqual(JSON.parse(lines[0]), { seq: 'a' });
			assert.deepStrictEqual(JSON.parse(lines[1]), { seq: 'b' });
		});

		it('surfaces an immediate first-step failure during startup', async function () {
			async function* source() {
				yield* [];
				throw new Error('startup failed');
			}

			const readable = handler.serializeStream(source(), undefined, { method: 'GET' });
			await assert.rejects(waitForStreamStartup(readable), /startup failed/);
			assert.strictEqual(readable.destroyed, true);
		});

		it('writes a terminal error record after the startup window', async function () {
			async function* source() {
				await new Promise((resolve) => setTimeout(resolve, 10));
				yield* [];
				throw new Error('delayed failure');
			}

			const readable = handler.serializeStream(source(), undefined, { method: 'GET' });
			await waitForStreamStartup(readable);
			assert.deepStrictEqual(JSON.parse((await streamToString(readable)).trim()), {
				$harperStreamError: { error: 'Error', message: 'delayed failure' },
			});
		});

		it('writes a terminal error record after the first item', async function () {
			async function* source() {
				yield { seq: 'a' };
				const error = new Error('mid-stream failure');
				error.statusCode = 409;
				throw error;
			}

			const readable = handler.serializeStream(source(), undefined, { method: 'GET' });
			await waitForStreamStartup(readable);
			assert.deepStrictEqual(
				(await streamToString(readable))
					.trim()
					.split('\n')
					.map((line) => JSON.parse(line)),
				[{ seq: 'a' }, { $harperStreamError: { error: 'Error', message: 'mid-stream failure', status: 409 } }]
			);
		});

		it('uses a stable error code when one is available', async function () {
			async function* source() {
				yield { seq: 'a' };
				const error = new Error('coded failure');
				error.code = 'STREAM_SOURCE_FAILED';
				throw error;
			}

			const readable = handler.serializeStream(source(), undefined, { method: 'GET' });
			await waitForStreamStartup(readable);
			const records = (await streamToString(readable))
				.trim()
				.split('\n')
				.map((line) => JSON.parse(line));
			assert.deepStrictEqual(records[1], {
				$harperStreamError: { error: 'STREAM_SOURCE_FAILED', message: 'coded failure' },
			});
		});

		it('uses an in-band error record for a mutating request even when the first step rejects immediately', async function () {
			async function* source() {
				yield* [];
				throw new Error('committed mutation failed');
			}

			const readable = handler.serializeStream(source(), undefined, { method: 'POST' });
			assert.deepStrictEqual(JSON.parse((await streamToString(readable)).trim()), {
				$harperStreamError: { error: 'Error', message: 'committed mutation failed' },
			});
		});

		it('does not start a generator for HEAD serialization', async function () {
			let nextCalled = false;
			let returned = false;
			const source = {
				[Symbol.asyncIterator]() {
					return {
						next() {
							nextCalled = true;
							return Promise.resolve({ value: { seq: 'a' }, done: false });
						},
						return() {
							returned = true;
							return Promise.resolve({ done: true });
						},
					};
				},
			};

			const readable = handler.serializeStream(source, undefined, { method: 'HEAD' });
			discardSerializedStream(readable);
			await new Promise((resolve) => setImmediate(resolve));
			assert.strictEqual(nextCalled, false);
			assert.strictEqual(returned, true);
		});
	});

	describe('deserialize', function () {
		it('parses a buffer of newline-delimited JSON into an array', function () {
			const input = Buffer.from('{"x":1}\n{"x":2}\n{"x":3}\n');
			const result = handler.deserialize(input);
			assert.deepStrictEqual(result, [{ x: 1 }, { x: 2 }, { x: 3 }]);
		});

		it('handles trailing whitespace / blank lines gracefully', function () {
			const input = Buffer.from('{"a":true}\n\n{"b":false}\n  \n');
			const result = handler.deserialize(input);
			assert.deepStrictEqual(result, [{ a: true }, { b: false }]);
		});

		it('handles interior whitespace-only lines without throwing', function () {
			const input = Buffer.from('{"a":1}\n   \n{"a":2}\n');
			const result = handler.deserialize(input);
			assert.deepStrictEqual(result, [{ a: 1 }, { a: 2 }]);
		});

		it('round-trips: serialize then deserialize recovers original object', function () {
			const original = { name: 'harper', version: 4 };
			const serialized = Buffer.from(handler.serialize(original));
			const [recovered] = handler.deserialize(serialized);
			assert.deepStrictEqual(recovered, original);
		});
	});

	describe('content negotiation via findBestSerializer', function () {
		it('selects application/x-ndjson when requested in Accept header', function () {
			const fakeRequest = { headers: { accept: 'application/x-ndjson' } };
			const { serializer, type } = findBestSerializer(fakeRequest);
			assert.strictEqual(type, 'application/x-ndjson');
			assert.strictEqual(serializer, handler);
		});

		it('selects application/ndjson alias when requested', function () {
			const fakeRequest = { headers: { accept: 'application/ndjson' } };
			const { type } = findBestSerializer(fakeRequest);
			assert.strictEqual(type, 'application/ndjson');
		});

		it('prefers application/cbor (q=1) over application/x-ndjson (q=0.7) when both offered', function () {
			const fakeRequest = { headers: { accept: 'application/x-ndjson, application/cbor' } };
			const { type } = findBestSerializer(fakeRequest);
			assert.strictEqual(type, 'application/cbor');
		});
	});
});

describe('contentTypes – text/event-stream (SSE)', function () {
	const handler = contentTypes.get('text/event-stream');

	it('serializes each line of string data as a separate data field', function () {
		const serialized = handler.serialize({ event: 'payload', data: 'first\nsecond\rthird\r\n' });
		assert.strictEqual(serialized, 'event: payload\ndata: first\ndata: second\ndata: third\ndata: \n\n');
		assert.strictEqual(handler.serialize('first\nsecond'), 'data: first\ndata: second\n\n');
		assert.strictEqual(handler.serialize(Symbol('first\nsecond')), 'data: Symbol(first\ndata: second)\n\n');
	});

	it('serializes multiline data after normalizing a native subscription message', function () {
		assert.strictEqual(
			handler.serialize({ value: 'first\nsecond', type: 'update', timestamp: 1 }),
			'event: update\ndata: first\ndata: second\nid: 1\n\n'
		);
		assert.strictEqual(
			handler.serialize({ value: 0, type: 'update', timestamp: 1 }),
			'event: update\ndata: 0\nid: 1\n\n'
		);
	});

	it('strips CR and LF from event and id so they cannot start new fields or events', function () {
		assert.strictEqual(
			handler.serialize({ event: 'update\ndata: forged', data: 'x', id: '7\r\nevent: admin' }),
			'event: updatedata: forged\ndata: x\nid: 7event: admin\n\n'
		);
		assert.strictEqual(
			handler.serialize({ event: 'update', data: 'x', id: '7\r\n\r\ndata: forged-event' }),
			'event: update\ndata: x\nid: 7data: forged-event\n\n'
		);
		assert.strictEqual(
			handler.serialize({ event: '\r\nup\rdate\n\n', data: 'x', id: '\n\r' }),
			'event: update\ndata: x\nid: \n\n'
		);
		assert.strictEqual(
			handler.serialize({ event: 'a: b ü', data: 'x', id: 'rec:1 ü' }),
			'event: a: b ü\ndata: x\nid: rec:1 ü\n\n'
		);
	});

	it('writes retry only when it is all ASCII digits', function () {
		for (const [retry, line] of [
			[0, 'retry: 0\n'],
			['0', 'retry: 0\n'],
			[3000, 'retry: 3000\n'],
			['007', 'retry: 007\n'],
		]) {
			assert.strictEqual(handler.serialize({ data: 'x', retry }), 'data: x\n' + line + '\n');
		}
		for (const retry of [
			'soon',
			'1000\n\ndata: forged-event',
			'1000\r',
			'',
			' 1000',
			'-1',
			-1,
			1.5,
			'1e3',
			1e21,
			NaN,
			Infinity,
			'١٢٣',
		]) {
			assert.strictEqual(handler.serialize({ data: 'x', retry }), 'data: x\n\n', `retry ${JSON.stringify(retry)}`);
		}
	});

	it('keeps the default coercion of event, id and retry values', function () {
		const coerced = (primitive) => ({
			valueOf: () => primitive,
			toString() {
				throw new Error('toString must not be called');
			},
		});
		assert.strictEqual(
			handler.serialize({ event: coerced('update'), data: 'x', id: coerced(7), retry: coerced(1000) }),
			'event: update\ndata: x\nid: 7\nretry: 1000\n\n'
		);
	});

	it('keeps streaming after a frame whose fields carried line breaks', async function () {
		const readable = handler.serializeStream([
			{ event: 'update\nevent: forged', data: 'a', id: '1\r2', retry: '5\n' },
			{ event: 'update', data: 'b', id: 2 },
		]);
		assert.strictEqual(
			await streamToString(readable),
			'event: updateevent: forged\ndata: a\nid: 12\n\nevent: update\ndata: b\nid: 2\n\n'
		);
	});

	// #1628: a finite async generator streamed to natural completion must close the SSE
	// stream cleanly. transformIterable used to hand the terminal `{ value: undefined,
	// done: true }` step to serialize(), which threw on `undefined.acknowledge` — hanging
	// the response and raising an uncaughtException. The infinite-subscription case never
	// reaches a terminal step, so this went unnoticed.
	it('streams a finite async generator to completion without hanging or throwing', async function () {
		async function* source() {
			yield { seq: 'a' };
			yield { seq: 'b' };
		}
		const readable = handler.serializeStream(source());
		const output = await streamToString(readable);
		const events = output
			.split('\n\n')
			.filter(Boolean)
			.map((frame) => JSON.parse(frame.replace(/^data: /, '')));
		assert.deepStrictEqual(events, [{ seq: 'a' }, { seq: 'b' }]);
	});

	it('streams a finite sync iterable to completion without hanging or throwing', async function () {
		const readable = handler.serializeStream([{ n: 1 }, { n: 2 }]);
		const output = await streamToString(readable);
		const events = output
			.split('\n\n')
			.filter(Boolean)
			.map((frame) => JSON.parse(frame.replace(/^data: /, '')));
		assert.deepStrictEqual(events, [{ n: 1 }, { n: 2 }]);
	});

	it('surfaces an immediate first-step failure during startup', async function () {
		async function* source() {
			yield* [];
			throw new Error('startup failed');
		}

		const readable = handler.serializeStream(source(), undefined, { method: 'GET' });
		await assert.rejects(waitForStreamStartup(readable), /startup failed/);
		assert.strictEqual(readable.destroyed, true);
	});

	it('writes a named terminal error event after the startup window', async function () {
		async function* source() {
			await new Promise((resolve) => setTimeout(resolve, 10));
			yield* [];
			throw new Error('delayed failure');
		}

		const readable = handler.serializeStream(source(), undefined, { method: 'GET' });
		await waitForStreamStartup(readable);
		assert.strictEqual(
			await streamToString(readable),
			'event: harper-error\ndata: {"error":"Error","message":"delayed failure"}\n\n'
		);
	});

	it('does not acknowledge the first message until the stream is consumed', async function () {
		let acknowledged = false;
		async function* source() {
			yield { seq: 'a', acknowledge: () => (acknowledged = true) };
		}

		const readable = handler.serializeStream(source(), undefined, { method: 'GET' });
		await waitForStreamStartup(readable);
		assert.strictEqual(acknowledged, false);
		await streamToString(readable);
		assert.strictEqual(acknowledged, true);
	});

	it('does not acknowledge a pending first message after cancellation', async function () {
		let resolveStep;
		let acknowledged = false;
		const source = {
			[Symbol.asyncIterator]() {
				return {
					next: () => new Promise((resolve) => (resolveStep = resolve)),
					return: () => Promise.resolve({ done: true }),
				};
			},
		};

		const readable = handler.serializeStream(source, undefined, { method: 'GET' });
		discardSerializedStream(readable);
		resolveStep({ value: { acknowledge: () => (acknowledged = true) }, done: false });
		await new Promise((resolve) => setImmediate(resolve));
		assert.strictEqual(acknowledged, false);
	});

	it('ends the response without hanging or raising an uncaughtException when the generator throws mid-stream', async function () {
		async function* source() {
			yield { seq: 'a' };
			yield { seq: 'b' };
			throw new Error('boom');
		}

		let uncaughtError;
		const onUncaughtException = (error) => {
			uncaughtError = error;
		};
		process.on('uncaughtException', onUncaughtException);

		const server = http.createServer((req, res) => {
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			const body = handler.serializeStream(source());
			pipeBodyToResponse(body, res, '/throw-test', 'CONNECT', performance.now());
		});

		try {
			await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
			const { port } = server.address();

			const output = await new Promise((resolve) => {
				const chunks = [];
				const request = http.get(`http://127.0.0.1:${port}/`, (res) => {
					res.on('data', (chunk) => chunks.push(chunk));
					// the pre-error chunks ('seq: a'/'seq: b') are already flushed by the time the
					// generator throws, so any of these terminal events still lets us verify them
					res.on('end', () => resolve(Buffer.concat(chunks).toString()));
					res.on('error', () => resolve(Buffer.concat(chunks).toString()));
					res.on('close', () => resolve(Buffer.concat(chunks).toString()));
				});
				request.on('error', () => resolve(Buffer.concat(chunks).toString()));
			});

			assert.strictEqual(
				output,
				'data: {"seq":"a"}\n\ndata: {"seq":"b"}\n\nevent: harper-error\ndata: {"error":"Error","message":"boom"}\n\n'
			);
			assert.strictEqual(uncaughtError, undefined, 'generator rejection must not escape as an uncaughtException');
		} finally {
			process.removeListener('uncaughtException', onUncaughtException);
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

describe('contentTypes – an operations-server error to a request that negotiates an event stream', function () {
	const Fastify = require('fastify');
	const { Readable } = require('node:stream');
	const { decode: decodeCbor } = require('cbor-x');
	const { registerContentHandlers } = require('#src/server/serverHelpers/contentTypes');
	const { serverErrorHandler } = require('#src/server/serverHelpers/serverHandlers');

	// The shape chooseOperation throws when the role allowlist refuses an operation.
	const refusal = {
		error: 'This operation is not authorized due to role restrictions and/or invalid database items',
		unauthorized_access: ["Operation 'deploy_component' is not permitted for this role's operations configuration"],
		invalid_schema_items: [],
	};
	const failure = (statusCode, http_resp_msg = refusal) => Object.assign(new Error(), { statusCode, http_resp_msg });

	let app;
	async function serve(handler, hook) {
		app = Fastify();
		registerContentHandlers(app);
		app.setErrorHandler(serverErrorHandler);
		if (hook) app.addHook('preValidation', hook);
		app.post('/', handler);
		await app.ready();
	}
	const post = (accept) =>
		app.inject({ method: 'POST', url: '/', headers: { accept }, payload: { operation: 'deploy_component' } });

	afterEach(async () => {
		await app?.close();
		app = undefined;
	});

	for (const statusCode of [400, 401, 403, 500]) {
		it(`answers a ${statusCode} as JSON, not as an event stream`, async function () {
			await serve(async () => {
				throw failure(statusCode);
			});
			const res = await post('text/event-stream');
			assert.strictEqual(res.statusCode, statusCode);
			assert.match(res.headers['content-type'], /^application\/json/);
			assert.deepStrictEqual(JSON.parse(res.body), refusal);
		});
	}

	it('answers a refusal from a request hook as JSON too', async function () {
		await serve(
			async () => ({ ok: true }),
			(request, reply, done) => done(Object.assign(new Error('Login failed'), { statusCode: 401 }))
		);
		const res = await post('text/event-stream');
		assert.strictEqual(res.statusCode, 401);
		assert.match(res.headers['content-type'], /^application\/json/);
		assert.deepStrictEqual(JSON.parse(res.body), { error: 'Login failed' });
	});

	it('still negotiates an event stream for a successful reply', async function () {
		await serve(async () => ({ ok: true }));
		const res = await post('text/event-stream');
		assert.strictEqual(res.statusCode, 200);
		assert.match(res.headers['content-type'], /^text\/event-stream/);
		assert.strictEqual(res.body, 'data: {"ok":true}\n\n');
	});

	it('leaves a stream that set its own event-stream type alone, error events included', async function () {
		const body = 'event: error\ndata: {"message":"install failed"}\n\n';
		await serve(async (request, reply) => {
			reply.header('Content-Type', 'text/event-stream');
			return Readable.from([body]);
		});
		const res = await post('text/event-stream');
		assert.strictEqual(res.statusCode, 200);
		assert.match(res.headers['content-type'], /^text\/event-stream/);
		assert.strictEqual(res.body, body);
	});

	it('leaves an error with an explicit type alone', async function () {
		await serve(async (request, reply) => reply.code(403).type('text/plain').send('refused'));
		const res = await post('text/event-stream');
		assert.strictEqual(res.statusCode, 403);
		assert.match(res.headers['content-type'], /^text\/plain/);
		assert.strictEqual(res.body, 'refused');
	});

	// An object with a route serializer does reach the hook, unlike a stream or a string.
	for (const routeType of ['text/event-stream', 'Text/Event-Stream; charset=utf-8']) {
		it(`leaves an error a route chose to send as an event stream alone (${routeType})`, async function () {
			await serve(async (request, reply) =>
				reply
					.code(403)
					.type(routeType)
					.serializer(JSON.stringify)
					.send({ event: 'error', data: { message: 'refused' } })
			);
			const res = await post('text/event-stream');
			assert.strictEqual(res.statusCode, 403);
			assert.match(res.headers['content-type'], /^text\/event-stream/);
			assert.strictEqual(res.body, 'event: error\ndata: {"message":"refused"}\n\n');
		});
	}

	for (const accept of ['application/cbor', 'application/cbor, text/event-stream;q=0.1']) {
		it(`still answers an error as CBOR when that is negotiated (${accept})`, async function () {
			await serve(async () => {
				throw failure(403);
			});
			const res = await post(accept);
			assert.strictEqual(res.statusCode, 403);
			assert.match(res.headers['content-type'], /^application\/cbor/);
			assert.deepStrictEqual(decodeCbor(res.rawPayload), refusal);
		});
	}
});

describe('brotliOptions', function () {
	it("uses a low quality level rather than Node's default of 11", function () {
		for (const type of ['application/json', 'application/x-msgpack', 'text/html']) {
			assert.strictEqual(brotliOptions(type).params[constants.BROTLI_PARAM_QUALITY], 2);
		}
	});

	it('selects text mode for JSON and text types and generic mode otherwise', function () {
		const mode = (type) => brotliOptions(type).params[constants.BROTLI_PARAM_MODE];
		assert.strictEqual(mode('application/json'), constants.BROTLI_MODE_TEXT);
		assert.strictEqual(mode('application/x-ndjson'), constants.BROTLI_MODE_TEXT);
		assert.strictEqual(mode('text/csv'), constants.BROTLI_MODE_TEXT);
		assert.strictEqual(mode('application/x-msgpack'), constants.BROTLI_MODE_GENERIC);
		assert.strictEqual(mode('application/octet-stream'), constants.BROTLI_MODE_GENERIC);
	});
});

describe('contentTypes – application/x-www-form-urlencoded', function () {
	const handler = contentTypes.get('application/x-www-form-urlencoded');

	it('deserializes single fields as strings', function () {
		assert.deepStrictEqual(handler.deserialize('a=1&b=two'), { a: '1', b: 'two' });
	});

	it('collects a repeated field into an array under its own name', function () {
		const result = handler.deserialize(Buffer.from('a=1&a=2&b=x'));
		assert.deepStrictEqual(result, { a: ['1', '2'], b: 'x' });
	});

	it('keeps every value of a field repeated three or more times', function () {
		assert.deepStrictEqual(handler.deserialize('a=1&a=2&a=3').a, ['1', '2', '3']);
	});

	it('does not clobber a real field named "key"', function () {
		assert.deepStrictEqual(handler.deserialize('key=k&a=1&a=2'), { key: 'k', a: ['1', '2'] });
	});

	it('accepts a field named "hasOwnProperty"', function () {
		assert.deepStrictEqual(handler.deserialize('hasOwnProperty=x&b=1&b=2'), { hasOwnProperty: 'x', b: ['1', '2'] });
	});

	it('serializes field values, appending array elements', function () {
		assert.strictEqual(handler.serialize({ a: '1', b: ['x', 'y'] }), 'a=1&b=x&b=y');
	});

	it('round-trips repeated fields', function () {
		const body = 'a=1&a=2&b=x';
		assert.strictEqual(handler.serialize(handler.deserialize(body)), body);
	});
});

describe('contentTypes – a multipart upload its route answers without reading', function () {
	const Fastify = require('fastify');
	const net = require('node:net');
	const { Readable, PassThrough } = require('node:stream');
	const { randomBytes } = require('node:crypto');
	const { setTimeout: sleep } = require('node:timers/promises');
	const { registerContentHandlers } = require('#src/server/serverHelpers/contentTypes');
	const { buildMultipartBody } = require('#src/bin/multipartBuilder');
	const { UNREAD_UPLOAD_GRACE_MS } = require('#src/server/serverHelpers/multipartParser');

	const CHUNK = randomBytes(64 * 1024);
	let app;
	let port;

	before(async function () {
		// A regression leaves connections mid-request; close them so it fails on its own deadline.
		app = Fastify({ forceCloseConnections: true });
		app.post('/early', async () => ({ ok: true }));
		registerContentHandlers(app);
		app.post('/ignore', async () => ({ ok: true }));
		app.post(
			'/transformed',
			{
				preParsing: (request, reply, payload, done) => {
					const transformed = new PassThrough();
					payload.pipe(transformed);
					done(null, transformed);
				},
			},
			async () => ({ ok: true })
		);
		app.post('/echo', async (request, reply) => {
			reply.type('application/octet-stream');
			const { payload } = request.body;
			return Readable.from(
				(async function* () {
					for await (const chunk of payload) yield chunk;
				})()
			);
		});
		app.get('/health', async () => 'ok');
		app.get('/slow', async () => {
			await sleep(UNREAD_UPLOAD_GRACE_MS + 500);
			return 'slow';
		});
		await app.listen({ port: 0, host: '127.0.0.1' });
		port = app.server.address().port;
	});

	after(async function () {
		await app?.close();
	});

	async function* fileChunks(fileBytes) {
		for (let sent = 0; sent < fileBytes; sent += CHUNK.length) yield CHUNK;
	}

	// Node's own client stops writing after an early complete answer, so these use raw sockets. The rest of this
	// upload waits for the answer, since a check made when the upload finishes races a server that drains it quickly.
	function uploadOnRawSocket(path, { fileBytes = 16 * 1024 * 1024, next = '/health', deadlineMs = 10_000 } = {}) {
		const multipart = buildMultipartBody(
			{ operation: 'deploy_component' },
			{ name: 'payload', filename: 'package.tar.gz', stream: Readable.from(fileChunks(fileBytes)) }
		);
		return new Promise((resolve, reject) => {
			const socket = net.connect(port, '127.0.0.1');
			let received = '';
			let stage = 'sending the first megabyte';
			let uploadEndedAt;
			let onAnswer;
			const answer = new Promise((resolveAnswer) => (onAnswer = resolveAnswer));
			const fail = (error) => {
				clearTimeout(deadline);
				socket.destroy();
				reject(error);
			};
			const deadline = setTimeout(
				() => fail(new Error(`${path}: unfinished after ${deadlineMs}ms, ${stage}`)),
				deadlineMs
			);
			const statuses = () => received.match(/HTTP\/1\.1 \d{3}/g) ?? [];
			socket.on('error', fail);
			socket.on('data', (data) => {
				received += data;
				if (received.includes('{"ok":true}')) onAnswer();
				if (
					uploadEndedAt !== undefined &&
					statuses().length >= 2 &&
					received.endsWith(next === '/slow' ? 'slow' : 'ok')
				) {
					clearTimeout(deadline);
					socket.destroy();
					resolve({ statuses: statuses(), nextAnsweredAfterMs: Date.now() - uploadEndedAt });
				}
			});
			socket.once('connect', async () => {
				try {
					socket.write(
						`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: ${multipart.contentType}\r\n` +
							'Transfer-Encoding: chunked\r\n\r\n'
					);
					let sent = 0;
					for await (const chunk of multipart.stream) {
						if (socket.destroyed) return;
						if (stage === 'sending the first megabyte' && sent >= 1024 * 1024) {
							stage = 'waiting for the answer';
							await answer;
							if (socket.destroyed) return;
							stage = 'sending the rest of the upload';
						}
						const frame = Buffer.concat([Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk, Buffer.from('\r\n')]);
						if (!socket.write(frame)) await new Promise((resume) => socket.once('drain', resume));
						sent += chunk.length;
					}
					if (socket.destroyed) return;
					socket.write('0\r\n\r\n', (error) => {
						if (error || socket.destroyed) return;
						stage = `waiting for the answer to ${next}`;
						uploadEndedAt = Date.now();
						socket.write(`GET ${next} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
					});
				} catch (error) {
					fail(error);
				}
			});
		});
	}

	function holdUnfinishedUpload(path, deadlineMs = 5_000) {
		const boundary = '----HarperUnfinishedUpload';
		const head =
			`--${boundary}\r\nContent-Disposition: form-data; name="operation"\r\n\r\ndeploy_component\r\n` +
			`--${boundary}\r\nContent-Disposition: form-data; name="payload"; filename="package.tar.gz"\r\n\r\n`;
		const frame = (data) => Buffer.concat([Buffer.from(`${data.length.toString(16)}\r\n`), data, Buffer.from('\r\n')]);
		return new Promise((resolve, reject) => {
			const socket = net.connect(port, '127.0.0.1');
			let received = '';
			const deadline = setTimeout(() => {
				socket.destroy();
				reject(new Error(`${path}: the server kept the connection of an unfinished upload open for ${deadlineMs}ms`));
			}, deadlineMs);
			socket.on('data', (data) => (received += data));
			socket.on('error', () => {});
			socket.on('close', () => {
				clearTimeout(deadline);
				resolve(received);
			});
			socket.once('connect', () => {
				socket.write(
					`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: multipart/form-data; boundary=${boundary}\r\n` +
						'Transfer-Encoding: chunked\r\n\r\n'
				);
				socket.write(frame(Buffer.from(head)));
				for (let chunk = 0; chunk < 16; chunk++) socket.write(frame(CHUNK));
			});
		});
	}

	it('reads the rest of an upload the route never read, so the request ends and the socket serves another', async function () {
		this.timeout(20_000);
		const { statuses } = await uploadOnRawSocket('/ignore');
		assert.deepStrictEqual(statuses, ['HTTP/1.1 200', 'HTTP/1.1 200']);
	});

	it('releases the upload of a route registered before the parser was', async function () {
		this.timeout(20_000);
		const { statuses } = await uploadOnRawSocket('/early');
		assert.deepStrictEqual(statuses, ['HTTP/1.1 200', 'HTTP/1.1 200']);
	});

	it('keeps a reused connection open past the grace period of the upload it discarded', async function () {
		this.timeout(20_000);
		const { statuses, nextAnsweredAfterMs } = await uploadOnRawSocket('/ignore', { next: '/slow' });
		assert.deepStrictEqual(statuses, ['HTTP/1.1 200', 'HTTP/1.1 200']);
		// The grace was armed before the upload ended; the route's sleep itself can read a millisecond short
		assert.ok(
			nextAnsweredAfterMs > UNREAD_UPLOAD_GRACE_MS,
			`the slow request was answered after ${nextAnsweredAfterMs}ms`
		);
	});

	it('closes the connection when the rest of a discarded upload stops arriving, after answering', async function () {
		this.timeout(20_000);
		const received = await holdUnfinishedUpload('/ignore');
		assert.match(received, /^HTTP\/1\.1 200/);
		assert.ok(received.includes('{"ok":true}'), 'the answer arrived before the connection closed');
	});

	it('closes it too when a preParsing hook handed the parser a transform of the request', async function () {
		this.timeout(20_000);
		const received = await holdUnfinishedUpload('/transformed');
		assert.match(received, /^HTTP\/1\.1 200/);
	});

	it('leaves the upload to a response stream that reads it while it is sent', async function () {
		this.timeout(20_000);
		const fileBytes = 2 * 1024 * 1024;
		const multipart = buildMultipartBody(
			{ operation: 'deploy_component' },
			{ name: 'payload', filename: 'package.tar.gz', stream: Readable.from(fileChunks(fileBytes)) }
		);
		const echoed = await new Promise((resolve, reject) => {
			const request = http.request(
				{ host: '127.0.0.1', port, method: 'POST', path: '/echo', headers: { 'Content-Type': multipart.contentType } },
				(response) => {
					const chunks = [];
					response.on('data', (chunk) => chunks.push(chunk));
					response.on('end', () => resolve(Buffer.concat(chunks)));
					response.on('error', reject);
				}
			);
			request.on('error', reject);
			multipart.stream.pipe(request);
		});
		assert.strictEqual(echoed.length, fileBytes);
		for (let offset = 0; offset < fileBytes; offset += CHUNK.length) {
			assert.ok(echoed.subarray(offset, offset + CHUNK.length).equals(CHUNK), `bytes at ${offset} were echoed intact`);
		}
	});
});

describe('contentTypes – JSON terminal metadata', () => {
	for (const asynchronous of [false, true]) {
		for (const property of ['replicationUnconfirmed', 'retryable']) {
			it(`writes the error element and fails the stream when ${property} throws in a ${asynchronous ? 'async' : 'sync'} iterator error`, async function () {
				this.timeout(2000);
				const failure = new Proxy(new Error('Iterator failed'), {
					get(target, key, receiver) {
						if (key === property) throw new Error('Metadata is unreadable');
						return Reflect.get(target, key, receiver);
					},
				});
				function* syncSource() {
					yield { id: 'first' };
					throw failure;
				}
				async function* asyncSource() {
					yield { id: 'first' };
					throw failure;
				}
				const readable = contentTypes
					.get('application/json')
					.serializeStream(asynchronous ? asyncSource() : syncSource());
				let text = '';
				readable.on('data', (chunk) => (text += chunk));
				try {
					await assert.rejects(streamToString(readable), /Iterator failed/);
					assert.strictEqual(text, '[{"id":"first"},{"error":"Error: Iterator failed"}');
				} finally {
					readable.destroy();
				}
			});
		}
	}
});

describe('contentTypes – readable outcome with unreadable status', () => {
	for (const type of ['application/x-ndjson', 'text/event-stream']) {
		for (const property of ['statusCode', 'status']) {
			it(`retains the terminal outcome in ${type} when ${property} throws`, async function () {
				this.timeout(2000);
				const failure = new Error('Peer timeout');
				failure.replicationUnconfirmed = true;
				failure.retryable = false;
				Object.defineProperty(failure, property, {
					get() {
						throw new Error('Status is unreadable');
					},
				});
				async function* source() {
					yield { id: 'first' };
					throw failure;
				}
				const readable = contentTypes.get(type).serializeStream(source());
				try {
					const text = await streamToString(readable);
					const lines = text.trim().split('\n');
					const record = JSON.parse(
						type === 'text/event-stream'
							? lines
									.filter((line) => line.startsWith('data: '))
									.at(-1)
									.slice(6)
							: lines.at(-1)
					);
					const outcome = record.$harperStreamError ?? record;
					assert.strictEqual(outcome.replicationUnconfirmed, true);
					assert.strictEqual(outcome.retryable, false);
					assert.strictEqual(outcome.message, 'Peer timeout');
					assert.strictEqual(outcome.status, undefined);
				} finally {
					readable.destroy();
				}
			});
		}
	}
});

describe('contentTypes – pass-through envelopes', function () {
	const collidingData = [{ a: 1 }, [1, 2], 5, 0, true, false, null, undefined, new Map(), Symbol.iterator];
	const textAndBytes = [
		'text',
		'',
		Buffer.from('bytes'),
		Buffer.alloc(0),
		new Uint8Array([1, 2, 3]).subarray(1),
		new Uint16Array(2),
		new DataView(new ArrayBuffer(4)),
	];

	function httpRequest() {
		return { headers: { asObject: { accept: 'application/json' } } };
	}

	describe('isPassThroughEnvelope', function () {
		it('accepts a string content type with text or a binary view as data', function () {
			for (const data of textAndBytes) assert.strictEqual(isPassThroughEnvelope({ contentType: 'x/y', data }), true);
		});

		it('rejects data that is not text or a binary view', function () {
			for (const data of [...collidingData, new ArrayBuffer(2), Readable.from([]), new Blob(['b'])])
				assert.strictEqual(isPassThroughEnvelope({ contentType: 'x/y', data }), false, String(data));
		});

		it('rejects a content type that is not a string, and values that are not objects', function () {
			for (const contentType of [5, {}, null, undefined, ['x/y']])
				assert.strictEqual(isPassThroughEnvelope({ contentType, data: 'text' }), false, String(contentType));
			for (const value of [null, undefined, 'text', 5, Buffer.from('x'), { data: 'text' }])
				assert.strictEqual(isPassThroughEnvelope(value), false);
		});
	});

	describe('isHttpPassThroughEnvelope', function () {
		it('accepts everything the message predicate does, plus a Blob, streams, async iterables and generators', function () {
			const extra = [
				new Blob(['b']),
				Readable.from(['s']),
				new ReadableStream(),
				(async function* () {})(),
				(function* () {})(),
			];
			for (const data of [...textAndBytes, ...extra])
				assert.strictEqual(isHttpPassThroughEnvelope({ contentType: 'x/y', data }), true);
		});

		it('rejects the shapes a table record can hold', function () {
			for (const data of [...collidingData, new ArrayBuffer(2), new Set([1]), { next: 1 }])
				assert.strictEqual(isHttpPassThroughEnvelope({ contentType: 'x/y', data }), false, String(data));
			assert.strictEqual(isHttpPassThroughEnvelope({ contentType: 5, data: 'text' }), false);
			assert.strictEqual(isHttpPassThroughEnvelope(null), false);
		});
	});

	describe('serializeMessage', function () {
		it('serializes a record whose contentType and data attributes are not an envelope as a record', function () {
			for (const data of [{ a: 1 }, 5, 0, [1], true]) {
				const record = { id: 'k', contentType: 'x/y', data };
				const payload = serializeMessage(record, { headers: { accept: 'application/json' } });
				assert.deepStrictEqual(JSON.parse(payload), record);
				generate({ cmd: 'publish', topic: 't', payload, qos: 1, messageId: 1, dup: false, retain: false });
			}
		});

		it('still delivers a real string or binary envelope as its data', function () {
			assert.strictEqual(serializeMessage({ contentType: 'text/x-custom', data: 'text' }), 'text');
			const buffer = Buffer.from('bytes');
			assert.strictEqual(serializeMessage({ contentType: 'application/octet-stream', data: buffer }), buffer);
			const view = new Uint8Array([9, 1, 2, 9]).subarray(1, 3);
			const wrapped = serializeMessage({ contentType: 'application/octet-stream', data: view });
			assert.ok(Buffer.isBuffer(wrapped));
			assert.deepStrictEqual([...wrapped], [1, 2]);
		});

		it('serializes a record whose data is a Blob, which no protocol encoder accepts', function () {
			const payload = serializeMessage({ id: 'k', contentType: 'image/png', data: new Blob(['b']) }, httpRequest());
			assert.strictEqual(JSON.parse(payload).contentType, 'image/png');
		});
	});

	describe('serialize', function () {
		it('serializes a record whose contentType and data attributes are not an envelope as a record', function () {
			for (const data of [{ a: 1 }, 5, [1]]) {
				const record = { id: 'k', contentType: 'x/y', data };
				const response = { headers: new Headers() };
				const body = serialize(record, httpRequest(), response);
				assert.strictEqual(response.headers.get('Content-Type'), 'application/json');
				assert.deepStrictEqual(JSON.parse(body), record);
			}
		});

		it('still answers a real envelope with its own content type and data', function () {
			const buffer = Buffer.from('bytes');
			for (const [contentType, data] of [
				['text/x-custom', 'text'],
				['application/octet-stream', buffer],
			]) {
				const response = { headers: new Headers() };
				assert.strictEqual(serialize({ contentType, data }, httpRequest(), response), data);
				assert.strictEqual(response.headers.get('Content-Type'), contentType);
			}
		});

		it('hands a Blob, stream or generator envelope to the HTTP writer unchanged', function () {
			for (const data of [new Blob(['b']), Readable.from(['s']), new ReadableStream(), (async function* () {})()]) {
				const response = { headers: new Headers() };
				assert.strictEqual(serialize({ contentType: 'x/y', data }, httpRequest(), response), data);
				assert.strictEqual(response.headers.get('Content-Type'), 'x/y');
			}
		});
	});
});

describe('contentTypes – toCsvStream scalar and tuple columns (harper#1482)', function () {
	it('formats scalar columns including null, undefined, 0, false, Date, and arrays without stream truncation', async function () {
		const columns = Object.assign(['id'], { scalar: true });
		const sampleDate = new Date('2026-11-03T00:00:00.000Z');
		const invalidDate = new Date(NaN);
		const syncOut = await streamToString(
			toCsvStream(['z-1', null, undefined, 0, false, sampleDate, invalidDate, ['a', 'b'], 'z-2'], columns)
		);
		assert.strictEqual(
			syncOut,
			'"id"\n"z-1"\n""\n""\n0\n"false"\n"2026-11-03T00:00:00.000Z"\n""\n"[""a"",""b""]"\n"z-2"\n'
		);

		const keyedDatesOut = await streamToString(
			toCsvStream([
				{ id: 'z-1', at: sampleDate },
				{ id: 'z-2', at: invalidDate },
			])
		);
		assert.strictEqual(keyedDatesOut, '"id","at"\n"z-1","2026-11-03T00:00:00.000Z"\n"z-2",\n');

		function* syncPromiseSource() {
			yield Promise.resolve('z-1');
			yield Promise.resolve(null);
			yield Promise.resolve('z-2');
		}
		const syncPromiseOut = await streamToString(toCsvStream(syncPromiseSource(), columns));
		assert.strictEqual(syncPromiseOut, '"id"\n"z-1"\n""\n"z-2"\n');

		async function* asyncSource() {
			yield 'z-1';
			yield null;
			yield undefined;
			yield 'z-2';
		}
		const asyncOut = await streamToString(toCsvStream(asyncSource(), columns));
		assert.strictEqual(asyncOut, '"id"\n"z-1"\n""\n""\n"z-2"\n');

		const singleStringOut = await streamToString(toCsvStream('z-1', columns));
		assert.strictEqual(singleStringOut, '"id"\n"z-1"\n');
	});

	it('formats positional tuple (asArray) columns and preserves recovered row errors', async function () {
		const { ExtendedIterable } = require('@harperfast/extended-iterable');
		const tupleColumns = Object.assign(['id', 'note'], { asArray: true });
		const tupleOut = await streamToString(
			toCsvStream(
				[
					['z-1', 'n1'],
					['z-2', null],
				],
				tupleColumns
			)
		);
		assert.strictEqual(tupleOut, '"id","note"\n"z-1","n1"\n"z-2",\n');

		const scalarFailing = new ExtendedIterable(['z-1', 'z-2', 'z-3']).map((id) => {
			if (id === 'z-2') throw Object.assign(new Error('row 2 failed'), { partialObject: { id: 'z-2' } });
			return id;
		});
		scalarFailing.getColumns = () => Object.assign(['id'], { scalar: true });
		const scalarErrOut = await streamToString(
			serialize(scalarFailing, { headers: { accept: 'text/csv' } }, { headers: { set() {} } })
		);
		const scalarLines = scalarErrOut.trim().split('\n');
		assert.strictEqual(scalarLines[0], '"id"');
		assert.strictEqual(scalarLines[1], '"z-1"');
		assert.match(scalarLines[2], /row 2 failed/);
		assert.strictEqual(scalarLines[3], '"z-3"');

		const tupleFailing = new ExtendedIterable([1, 2, 3]).map((n) => {
			if (n === 2) throw Object.assign(new Error('row 2 failed'), { partialObject: { id: 'z-2' } });
			return [`z-${n}`, `n${n}`];
		});
		tupleFailing.getColumns = () => Object.assign(['id', 'note'], { asArray: true });
		const tupleErrOut = await streamToString(
			serialize(tupleFailing, { headers: { accept: 'text/csv' } }, { headers: { set() {} } })
		);
		assert.strictEqual(
			tupleErrOut,
			'"id","note"\n"z-1","n1"\n"{""error"":""Error"",""message"":""row 2 failed"",""id"":""z-2""}"\n"z-3","n3"\n'
		);
	});
});

describe('contentTypes – text/csv applied select', function () {
	const response = { headers: { set() {} } };
	const nestedSelect = () => ({ name: 'child', select: ['id', 'label'] });

	it('formats a value as one cell when its applied scalar select names the same column as the target select', async function () {
		const request = { headers: { accept: 'text/csv' } };
		const child = { id: 'c1', label: 'l1' };
		recordAppliedSelect(request, nestedSelect(), false, child);
		const body = await streamToString(serialize(child, request, response, { select: nestedSelect() }));
		assert.strictEqual(body, '"child"\n"{""id"":""c1"",""label"":""l1""}"\n');
	});

	it('formats a value by its own keys when its applied select names another column', async function () {
		const request = { headers: { accept: 'text/csv' } };
		const child = { id: 'c1', label: 'l1' };
		recordAppliedSelect(request, nestedSelect(), false, child);
		const body = await streamToString(serialize(child, request, response, { select: { name: 'owner' } }));
		assert.strictEqual(body, '"id","label"\n"c1","l1"\n');
	});

	it('records nothing for a request that cannot negotiate CSV', async function () {
		const child = { id: 'c1', label: 'l1' };
		recordAppliedSelect({ headers: { accept: 'application/json' } }, nestedSelect(), false, child);
		const request = { headers: { accept: 'text/csv' } };
		const body = await streamToString(serialize(child, request, response, { select: nestedSelect() }));
		assert.strictEqual(body, '"id","label"\n"c1","l1"\n');
	});
});

describe('contentTypes – toCsvStream wildcard columns', function () {
	const attributes = [{ name: 'id' }, { name: 'name' }, { name: 'note' }];
	const rows = () => [
		{ id: '1', name: 'a', extra: 1 },
		{ id: '2', note: 'n', extra: 2 },
	];

	it('leads the header with the declared columns of a wildcard, then adds the first row keys', async function () {
		const out = await streamToString(toCsvStream(rows(), undefined, buildSelectColumns('*', attributes)));
		assert.strictEqual(out, '"id","name","note","extra"\n"1","a",,1\n"2",,"n",2\n');
	});

	it('lists a column once when the select also names it', function () {
		assert.deepStrictEqual([...buildSelectColumns(Object.assign(['*', 'note']), attributes)], ['id', 'name', 'note']);
		assert.deepStrictEqual([...buildSelectColumns(Object.assign(['note', '*']), attributes)], ['note', 'id', 'name']);
	});

	it('keeps the first row keys for an explicit select and lets getColumns() win over a wildcard fallback', async function () {
		const explicit = await streamToString(
			toCsvStream(rows(), undefined, buildSelectColumns(['id', 'name'], attributes))
		);
		assert.strictEqual(explicit, '"id","name","extra"\n"1","a",1\n"2",,2\n');
		const withColumns = Object.assign(rows(), { getColumns: () => ['id', 'name'] });
		const own = await streamToString(toCsvStream(withColumns, undefined, buildSelectColumns('*', attributes)));
		assert.strictEqual(own, '"id","name"\n"1","a"\n"2",\n');
	});
});

describe('contentTypes – request decoding', function () {
	const { addExtension, pack, Packr } = packageBindings('msgpackr');
	const { encode: encodeCbor } = require('cbor-x');
	const MSGPACK = 'application/x-msgpack';
	const sharing = new Packr({ structuredClone: true, useRecords: false });
	const shared = { a: 1 };
	const withReferences = sharing.pack([shared, shared]);

	function inlineBlob(descriptor, packr) {
		const body = packr.pack([descriptor, Buffer.from('hello')]);
		return Buffer.concat([Buffer.from([0xc7, body.length, 11]), body]);
	}

	function readBody(contentType, body) {
		return getDeserializer(contentType, true)(Readable.from([body]));
	}

	for (const contentType of [MSGPACK, 'application/x-msgpack; charset=binary', 'Application/X-Msgpack']) {
		it(`refuses shared references in ${contentType}`, function () {
			assert.throws(() => getDeserializer(contentType)(withReferences), /Structured clone extension is disabled/);
		});
	}

	it('refuses shared references in the descriptor of a blob', function () {
		const body = inlineBlob({ note: [shared, shared] }, sharing);
		assert.throws(() => getDeserializer(MSGPACK)(body), /Structured clone extension is disabled/);
	});

	it('keeps refusing references in a later blob when an extension decodes a request of its own', function () {
		class Nested {}
		addExtension({
			Class: Nested,
			type: 99,
			pack: () => pack([1]),
			unpack: (data) => getDeserializer(MSGPACK)(data),
		});
		const nested = pack(new Nested());
		const body = Buffer.concat([Buffer.from([0x92]), nested, inlineBlob({ note: [shared, shared] }, sharing)]);
		assert.throws(() => getDeserializer(MSGPACK)(body), /Structured clone extension is disabled/);
	});

	it('keeps no record definition from one blob for the next', function () {
		const blobWith = (descriptor) => {
			const content = Buffer.from('92' + descriptor + 'c40178', 'hex');
			return Buffer.concat([Buffer.from([0xc7, content.length, 11]), content]);
		};
		// msgpackr keeps two-byte record ids below 32 under negative keys, which resetting an array's length leaves
		const definesRecord = blobWith('d5724002' + '91a6736563726574' + '01');
		const refersToIt = blobWith('d5724000' + '91a161' + '400205');
		const deserialize = getDeserializer(MSGPACK);
		assert.strictEqual(deserialize(definesRecord).secret, 1);
		assert.throws(() => deserialize(refersToIt));
	});

	it('decodes ordinary messages after a refusal', async function () {
		const deserialize = getDeserializer(MSGPACK);
		assert.throws(() => deserialize(withReferences));
		const value = { list: [{ a: 1 }, { a: 1 }], when: new Date(5), big: 2n ** 60n };
		assert.deepStrictEqual(deserialize(pack(value)), value);
		assert.deepStrictEqual(deserialize(new Packr({ useRecords: true }).pack(value)), value);
		const blob = deserialize(inlineBlob({ type: 'text/plain' }, new Packr({ useRecords: false })));
		assert.strictEqual(Buffer.from(await blob.bytes()).toString(), 'hello');
	});

	it('leaves the registered handler and blob decoding outside a request as they were', function () {
		const { deserialize } = contentTypes.get(MSGPACK);
		const decoded = deserialize(withReferences);
		assert.strictEqual(decoded[0], decoded[1]);
		assert.throws(() => getDeserializer(MSGPACK)(withReferences));
		const blob = deserialize(inlineBlob({ note: [shared, shared] }, sharing));
		assert.deepStrictEqual(blob.note, [shared, shared]);
	});

	it('uses a handler an application registered in place of the built-in one', function () {
		const builtIn = contentTypes.get(MSGPACK);
		contentTypes.set(MSGPACK, { ...builtIn, deserialize: () => 'from the application' });
		try {
			assert.strictEqual(getDeserializer(MSGPACK)(withReferences), 'from the application');
		} finally {
			contentTypes.set(MSGPACK, builtIn);
		}
	});

	for (const [name, contentType, body, errorName] of [
		['shared references', MSGPACK, withReferences, 'Error'],
		['truncated MessagePack', MSGPACK, pack([1, 2, 3]).subarray(0, 3), 'Error'],
		['truncated CBOR', 'application/cbor', encodeCbor([1, 2, 3]).subarray(0, 3), 'Error'],
		['malformed JSON', 'application/json', Buffer.from('{"a":'), 'SyntaxError'],
		['malformed JSON with a long integer', 'application/json', Buffer.from('{"a":1234567890123456,'), 'SyntaxError'],
		['text in an unsupported charset', 'text/xml; charset=windows-1252', Buffer.from('<a/>'), 'TypeError'],
	]) {
		it(`gives ${name} in a body the status 400 and keeps the error class`, async function () {
			await assert.rejects(readBody(contentType, body), (error) => {
				assert.strictEqual(error.statusCode, 400);
				assert.strictEqual(error.constructor.name, errorName);
				return true;
			});
		});
	}

	for (const charset of ['UTF-8', '"utf-8"', '"UTF-8"']) {
		it(`decodes text with charset=${charset} as a charset it knows`, async function () {
			const contentType = `text/xml; charset=${charset}`;
			assert.deepStrictEqual(await readBody(contentType, Buffer.from('é')), { contentType: 'text/xml', data: 'é' });
			// an unknown charset's decoder gives an error the status 400; a known one's leaves it alone
			const failure = new Error('from toString');
			const failing = {
				toString() {
					throw failure;
				},
			};
			assert.throws(() => getDeserializer(contentType)(failing), failure);
			assert.strictEqual(failure.statusCode, undefined);
		});
	}

	it('keeps a status that a MessagePack extension chose, and gives its other errors 400', async function () {
		addExtension({
			type: 100,
			unpack([statusCode]) {
				throw Object.freeze(Object.assign(new Error('from an extension'), statusCode && { statusCode: 422 }));
			},
		});
		await assert.rejects(readBody(MSGPACK, Buffer.from([0xd4, 100, 1])), { statusCode: 422 });
		await assert.rejects(readBody(MSGPACK, Buffer.from([0xd4, 100, 0])), {
			statusCode: 400,
			message: 'from an extension',
		});
	});

	for (const [name, properties] of [
		['with a status', { statusCode: 422 }],
		['without one', {}],
	]) {
		it(`leaves an error ${name} from an application's deserializer as it is`, async function () {
			const thrown = Object.freeze(Object.assign(new Error('from the application'), properties));
			contentTypes.set('application/x-refusing', {
				deserialize() {
					throw thrown;
				},
			});
			try {
				await assert.rejects(readBody('application/x-refusing', Buffer.from('x')), (error) => error === thrown);
			} finally {
				contentTypes.delete('application/x-refusing');
			}
		});
	}
});
