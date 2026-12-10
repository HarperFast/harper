import { listen, rawRequest, uws } from './helpers.mts';
import assert from 'node:assert';
import { after, before, describe, it } from 'node:test';

describe('batched routes', () => {
	const app = uws.App();
	let port: number;
	let listenSocket: uws.ListenSocket;
	const seen: Record<string, unknown> = { getterErrors: [] };

	app.route(
		'get',
		'/array',
		async (res, method, url, query, headers, remoteAddress) => {
			// The values outlive the handler's synchronous part, unlike HttpRequest.
			await Promise.resolve();
			Object.assign(seen, { method, url, query, headers, remoteAddress });
			res.respond('200 OK\r\nX-Batch: 1', 'array');
		},
		{ remoteAddress: true }
	);
	app.route(
		'any',
		'/block',
		(res, method, url, query, headers) => {
			Object.assign(seen, { blockMethod: method, blockQuery: query, block: headers });
			res.respondHeaders('201 Created', ['X-One', '1', 'X-Two', '2'], 'block');
		},
		{ headerBlock: true }
	);

	app.route('get', '/no-headers', (res) => {
		res.respondHeaders('200 OK', [], 'none');
	});
	app.route('get', '/many-headers', (res) => {
		const headers: string[] = [];
		for (let index = 0; index < 70; index++) {
			headers.push(`X-H${index}`, String(index));
		}
		res.respondHeaders('200 OK', headers, 'many');
	});
	app.route('get', '/header-getters', (res) => {
		const throwing = ['X-A', '1'];
		Object.defineProperty(throwing, 1, {
			get() {
				throw new Error('getter threw');
			},
		});
		const ending = ['X-A', '1'];
		Object.defineProperty(ending, 1, {
			get() {
				res.respond('200 OK', 'ended by getter');
				return '1';
			},
		});
		// A huge length with no elements must fail at the first hole, not allocate for the length.
		const sparse: string[] = [];
		sparse.length = 2 ** 32 - 2;
		let lateGetterRan = false;
		const late = ['X-A', '1'];
		Object.defineProperty(late, 1, {
			get() {
				lateGetterRan = true;
				return '1';
			},
		});
		for (const headers of [['X-A'], sparse, throwing, ending, late]) {
			try {
				res.respondHeaders('200 OK', headers, 'body');
			} catch (error) {
				(seen.getterErrors as string[]).push((error as Error).message);
			}
		}
		seen.lateGetterRan = lateGetterRan;
	});
	app.route('get', '/large-head', (res) => {
		res.respond(`200 OK\r\nX-Pad: ${'p'.repeat(65520)}`, 'body');
	});

	before(async () => {
		({ port, socket: listenSocket } = await listen(app));
	});
	after(() => {
		uws.us_listen_socket_close(listenSocket);
		app.close();
	});

	it('passes the request as values, with a header array and the remote address', async () => {
		const response = await fetch(`http://127.0.0.1:${port}/array?x=1`, {
			headers: { 'X-Test': 'yes' },
		});
		assert.strictEqual(response.status, 200);
		assert.strictEqual(response.headers.get('x-batch'), '1');
		assert.strictEqual(await response.text(), 'array');
		assert.strictEqual(seen.method, 'GET');
		assert.strictEqual(seen.url, '/array');
		assert.strictEqual(seen.query, 'x=1');
		const headers = seen.headers as string[];
		assert(Array.isArray(headers));
		assert.strictEqual(headers[headers.indexOf('x-test') + 1], 'yes');
		assert(seen.remoteAddress instanceof ArrayBuffer);
		assert.match(Buffer.from(seen.remoteAddress as ArrayBuffer).toString('hex'), /7f000001$/);
	});

	it('passes headers as one block and keeps the method case', async () => {
		const reply = await rawRequest(port, 'Patch /block HTTP/1.1\r\nHost: x\r\nX-Test: yes\r\n\r\n', {
			until: /block$/,
		});
		assert.match(reply, /^HTTP\/1.1 201 Created/);
		assert.match(reply, /X-One: 1\r\nX-Two: 2/);
		assert.strictEqual(seen.blockMethod, 'Patch');
		assert.strictEqual(seen.blockQuery, undefined);
		assert.strictEqual(seen.block, 'host\0x\0x-test\0yes');
	});

	it('reads a string argument after an earlier one filled the scratch buffer', async () => {
		const reply = await rawRequest(port, 'GET /large-head HTTP/1.1\r\nHost: x\r\n\r\n', {
			until: /\r\n\r\nbody$/,
		});
		assert.match(reply, /^HTTP\/1.1 200 OK\r\nX-Pad: p{65520}\r\n/);
		assert.match(reply, /\r\n\r\nbody$/);
	});

	it('responds with an empty header list', async () => {
		const reply = await rawRequest(port, 'GET /no-headers HTTP/1.1\r\nHost: x\r\n\r\n', {
			until: /none$/,
		});
		assert.match(reply, /^HTTP\/1.1 200 OK\r\n/);
		assert.doesNotMatch(reply, /^X-/m);
		assert.match(reply, /\r\n\r\nnone$/);
	});

	it('sends every header pair', async () => {
		const reply = await rawRequest(port, 'GET /many-headers HTTP/1.1\r\nHost: x\r\n\r\n', {
			until: /many$/,
		});
		assert.strictEqual(reply.match(/^X-H\d+: \d+\r$/gm)?.length, 70);
		assert.match(reply, /X-H69: 69\r\n/);
	});

	it('reads header getters before writing, so none can end the response midway', async () => {
		const reply = await rawRequest(port, 'GET /header-getters HTTP/1.1\r\nHost: x\r\n\r\n', {
			until: /ended by getter$/,
		});
		assert.match(reply, /^HTTP\/1.1 200 OK\r\n/);
		assert.doesNotMatch(reply, /X-A|body/);
		const gone =
			'uWS.HttpResponse must not be accessed after uWS.HttpResponse.onAborted callback, or after a successful response.';
		const shape = 'headers must be a flat [name, value, ...] array';
		assert.deepStrictEqual(seen.getterErrors, [shape, shape, 'getter threw', gone, gone]);
		assert.strictEqual(seen.lateGetterRan, false);
	});

	it('rejects a method name it does not know instead of routing GET', () => {
		const other = uws.App();
		for (const method of ['POST', 'delete', 'constructor', 1]) {
			assert.throws(() => other.route(method as 'get', '/', () => {}), TypeError, String(method));
		}
		let coercions = 0;
		const shifting = { toString: () => (coercions++ === 0 ? 'post' : 'nope') };
		assert.throws(() => other.route(shifting as unknown as 'get', '/', () => {}), TypeError);
		other.route('post', '/', () => {});
		other.close();
	});

	it('rejects a handler or WebSocket callback that is not a function before registering it', () => {
		const other = uws.App();
		assert.throws(() => other.route('get', '/', 'handler' as unknown as () => void), {
			name: 'TypeError',
			message: 'route requires a function',
		});
		assert.throws(() => other.get('/', undefined as unknown as () => void), {
			name: 'TypeError',
			message: 'get requires a function',
		});
		for (const name of ['upgrade', 'open', 'message', 'drain', 'close']) {
			assert.throws(() => other.ws('/', { [name]: {} }), {
				name: 'TypeError',
				message: `ws ${name} requires a function`,
			});
		}
		const open = () => {};
		Object.defineProperty(open, 'length', {
			get() {
				throw new Error('length was read');
			},
		});
		other.ws('/metadata', { open });
		other.close();
	});
});
