/**
 * Unit tests for the uWS UDS adapter (server/serverHelpers/uwsServer.ts, #914).
 *
 * Exercises the request-construction and response-serialization paths of createUwsServer over a
 * real Unix domain socket, without booting Harper. Where Harper's native addon does not load (not
 * built in a checkout, or no platform package installed), the whole suite skips.
 */
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const { Readable, PassThrough } = require('node:stream');
const { once, EventEmitter } = require('node:events');
const { waitFor } = require('../../waitFor.js');
const { closeAndStopReading } = require('#src/server/serverHelpers/webSocketAdmission');

async function getFreeTcpPort() {
	const reservation = net.createServer();
	reservation.listen(0, '127.0.0.1');
	await once(reservation, 'listening');
	const { port } = reservation.address();
	await new Promise((resolve) => reservation.close(resolve));
	return port;
}

// A Readable that emits the given chunks one per read() tick (async), then ends.
function chunkStream(chunks) {
	let i = 0;
	return new Readable({
		read() {
			if (i >= chunks.length) return void this.push(null);
			const chunk = chunks[i++];
			setImmediate(() => this.push(chunk));
		},
	});
}

let createUwsServer;
let HarperHeaders;
let uwsAvailable = true;
try {
	require('#src/native/lib/addon').loadAddon();
	({ createUwsServer } = require('#src/server/serverHelpers/uwsServer'));
	({ Headers: HarperHeaders } = require('#src/server/serverHelpers/Headers'));
} catch {
	uwsAvailable = false;
}

// Issue an HTTP/1.1 request over a Unix domain socket and collect the full response.
//
// A server that responds early (e.g. 413 for an over-limit body) is allowed to close the connection
// before the client has finished flushing the request body — correct per HTTP, but it races the
// client's outstanding write against the close. Node's http client normally forwards any socket error
// straight to `req`'s own 'error' event — except for the specific window right after a keep-alive
// response finishes, where the client detaches its listener before handing the socket back to the
// agent's free-connection pool and reattaching one (`responseKeepAlive` in Node's `_http_client.js`,
// which has its own upstream `// TODO(ronag): ... the socket has no 'error' handler` comment on exactly
// this gap). A write that fails in that window is unhandled and becomes an uncaught exception
// attributed to whichever test happens to be running — that's the macOS flake this helper exists to
// close. `agent: false` below is therefore the primary fix: without connection pooling, the gap window
// never opens. The socket-level listener is retained as a second layer, in case an equivalent
// unhandled-window exists on a platform/libuv path this can't be verified against from Linux.
//
// Settles exactly once, from whichever channel gets there first:
//   - `req`'s own 'error' event, for as long as the request is attached to its socket (covers
//     everything that can happen before or during a normal response, including a pre-response
//     failure like a missing socket path).
//   - a socket-level 'error' listener, described above. EPIPE/ECONNRESET are exactly the expected
//     shape of the write-vs-close race and are swallowed once the promise has settled; a sibling
//     delivery of the same event that already settled the promise a moment earlier is a no-op, so
//     this can't double-fire for a single error. An unrelated error arriving after settlement can't
//     reject an already-settled promise either way, so it's unavoidably absorbed — logged via
//     udsRequestWarnings (asserted empty in this file's `after`) rather than disappearing silently.
//   - `req`'s 'close' event, if the connection closes without either of the above (e.g. the server
//     commits headers and then aborts mid-body) — otherwise that would hang until Mocha's timeout.
//
// Uses a fresh connection per call (`agent: false`) rather than Node's default keep-alive pooling, both
// for the reason above and because this file issues many requests against the same socketPath, and a
// shared pooled socket would carry the socket listener across requests and accumulate one per call.
// Errors udsRequest couldn't fail the promise with because it arrived after settlement — see the
// helper's docblock. Asserted empty in this file's `after`, so a genuinely broken transport still
// fails the run instead of scrolling past as a log line nobody reads.
const udsRequestWarnings = [];
const failingSources = [];
const lateRequests = [];

function udsRequest(socketPath, { method = 'GET', pathName = '/', headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		let settled = false;
		// Node's own socket-error forwarding to `req` always runs before our 'socket' listener below sees
		// the same event (both fire synchronously within one 'error' emission), so an ordinary pre-response
		// failure settles the promise via `req.on('error')` a moment before our listener also observes it —
		// that's an echo of an event already handled, not a new one. `settledThisTick` distinguishes that
		// from a genuinely late arrival (the queued microtask clears it once the current synchronous
		// dispatch is done), so only the latter is worth logging.
		let settledThisTick = false;
		const settleResolve = (value) => {
			if (settled) return;
			settled = true;
			settledThisTick = true;
			queueMicrotask(() => {
				settledThisTick = false;
			});
			resolve(value);
		};
		const settleReject = (err) => {
			if (settled) return;
			settled = true;
			settledThisTick = true;
			queueMicrotask(() => {
				settledThisTick = false;
			});
			reject(err);
		};
		const req = http.request({ socketPath, method, path: pathName, headers, agent: false }, (res) => {
			const chunks = [];
			res.on('data', (c) => chunks.push(c));
			res.on('end', () =>
				settleResolve({
					status: res.statusCode,
					statusMessage: res.statusMessage,
					headers: res.headers,
					rawHeaders: res.rawHeaders,
					body: Buffer.concat(chunks),
				})
			);
		});
		req.on('socket', (socket) => {
			socket.on('error', (err) => {
				if (settled) {
					if (!settledThisTick && err.code !== 'EPIPE' && err.code !== 'ECONNRESET') {
						udsRequestWarnings.push(err);
					}
					return;
				}
				settleReject(err);
			});
		});
		req.on('error', settleReject);
		req.once('close', () => {
			if (!settled) settleReject(new Error('connection closed before response completed'));
		});
		if (body) req.write(body);
		req.end();
	});
}

// Send one GET over a raw socket and collect every byte until the server closes the connection, so a
// test can tell an aborted response from a completed one (Node's http client hides the framing).
// `pauseUntil` holds the client's reads back until it resolves, which is what builds backpressure
// on the server. Rejects if the server has not closed the connection in time: the response these
// tests guard against is one that never finishes. `request` replaces the GET with exact request bytes.
function rawExchange(socketPath, pathName, { pauseUntil, timeout = 5000, request } = {}) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		const socket = net.connect(socketPath, () =>
			socket.write(request ?? `GET ${pathName} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`)
		);
		if (pauseUntil) {
			socket.pause();
			pauseUntil.then(() => socket.resume());
		}
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error(`server left ${pathName} open for ${timeout}ms`));
		}, timeout);
		socket.on('data', (chunk) => chunks.push(chunk));
		socket.on('error', (error) => {
			// a reset is a close too; the bytes received so far are still what the client saw
			if (error.code !== 'ECONNRESET') reject(error);
		});
		socket.on('close', () => {
			clearTimeout(timer);
			const raw = Buffer.concat(chunks).toString('latin1');
			const headerEnd = raw.indexOf('\r\n\r\n');
			resolve({
				raw,
				headersComplete: headerEnd !== -1,
				body: headerEnd === -1 ? '' : raw.slice(headerEnd + 4),
				// the zero-length chunk is what tells a client the body is complete
				complete: headerEnd !== -1 && raw.endsWith('0\r\n\r\n'),
			});
		});
	});
}

// Drain a UwsRequest body stream to a Buffer.
function readBody(request) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		request.body.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
		request.body.on('end', () => resolve(Buffer.concat(chunks)));
		request.body.on('error', reject);
	});
}

function afterCompleteResponse(raw) {
	const headEnd = raw.indexOf('\r\n\r\n');
	assert.ok(headEnd > 0, 'the response has a complete head');
	const head = raw.slice(0, headEnd);
	let body = raw.slice(headEnd + 4);
	const declared = /\r\ncontent-length: (\d+)(?:\r\n|$)/i.exec(head);
	if (declared) {
		const length = Number(declared[1]);
		assert.ok(body.length >= length, 'the body is as long as its Content-Length');
		return body.slice(length);
	}
	assert.match(head, /\r\ntransfer-encoding: chunked/i);
	for (;;) {
		const sizeEnd = body.indexOf('\r\n');
		assert.match(body.slice(0, Math.max(sizeEnd, 0)), /^[0-9a-f]+$/i, 'each chunk starts with a hexadecimal size line');
		const size = parseInt(body.slice(0, sizeEnd), 16);
		const chunkEnd = sizeEnd + 2 + size;
		assert.strictEqual(body.slice(chunkEnd, chunkEnd + 2), '\r\n', 'each chunk is as long as its size line');
		if (size === 0) return body.slice(chunkEnd + 2);
		body = body.slice(chunkEnd + 2);
	}
}

(uwsAvailable ? describe : describe.skip)('uWS UDS adapter (createUwsServer)', function () {
	let server;
	let socketPath;
	let onDispatch; // set per-test to observe when the handler is dispatched
	let lateHints;
	let failing;

	// Not async: the sink then receives the source in the tick that destroyed it, while the 'error'
	// that destroy() queued has not been emitted yet.
	const handler = (request) => {
		if (request.pathname === '/sync-bad-header')
			return { status: 200, headers: { 'x-a': 'a\r\nx-injected: 1' }, body: 'x' };
		if (request.pathname !== '/failing-at-handoff') return respond(request);
		const source = new Readable({ read() {} });
		source.destroy(new Error('source failure'));
		failing = { source, request };
		return { status: 200, body: source };
	};

	const respond = async (request) => {
		switch (request.pathname) {
			case '/echo':
				return { status: 200, body: await readBody(request) };
			case '/delayed':
				await new Promise((resolve) => setTimeout(resolve, 30));
				return { status: 200, body: `delayed ${request.url}` };
			case '/early-hints':
				request.sendEarlyHints('</style.css>; rel=preload', { 'x-hint': ['a', 'b'], 'x-latin': 'caf\u00e9' });
				return { status: 200, body: 'after hints' };
			case '/late-hints':
				setImmediate(() => {
					try {
						request.sendEarlyHints('</late.css>', {
							get 'x-late'() {
								throw new Error('hint headers read after the final response');
							},
						});
						lateHints.resolve('skipped');
					} catch (error) {
						lateHints.resolve(error.message);
					}
				});
				return { status: 200, body: 'final' };
			case '/early':
				// Signal dispatch synchronously (before draining the body) so a test can prove the handler
				// runs while the request body is still arriving — i.e. the body streams, not fully buffered.
				onDispatch?.();
				return { status: 200, body: await readBody(request) };
			case '/headers':
				return {
					status: 200,
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(['x-dup', 'cookie', 'origin'].map((name) => request.headers.get(name))),
				};
			case '/header-names':
			case '/header-names-stream': {
				const headers = new HarperHeaders();
				headers.set('Vary', 'Accept, Authorization');
				headers.set('Content-Length', '999');
				headers.set('X-Ten-Char', 'ten');
				headers.set('Set-Cookie', ['a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT', 'b=2']);
				headers.set('Cache-Control', 'private, no-cache');
				const body = request.pathname === '/header-names' ? 'hello' : chunkStream(['hel', 'lo']);
				return { status: 200, headers, body };
			}
			case '/header-names-whatwg': {
				const headers = new globalThis.Headers();
				headers.set('X-Ten-Char', 'ten');
				headers.set('Content-Length', '999');
				headers.append('Set-Cookie', 'a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT');
				headers.append('Set-Cookie', 'b=2');
				return { status: 200, headers, body: 'hello' };
			}
			case '/header-names-object':
				return { status: 200, headers: { 'CONTENT-LENGTH': '999', 'X-Ten-Char': 'ten' }, body: 'hello' };
			case '/sse':
				return {
					status: 200,
					headers: { 'content-type': 'text/event-stream' },
					body: chunkStream(['data: a\n\n', 'data: b\n\n', 'data: c\n\n']),
				};
			case '/stream':
				return {
					status: 200,
					headers: { 'content-type': 'application/octet-stream' },
					body: chunkStream(['X', 'Y', 'Z']),
				};
			case '/bigstream': {
				const chunk = Buffer.alloc(64 * 1024, 0x61); // 64 KiB of 'a'
				return { status: 200, body: chunkStream(Array.from({ length: 64 }, () => chunk)) }; // 4 MiB total
			}
			case '/fail-after-chunk':
			case '/fail-before-chunk':
			case '/close-without-end':
			case '/error-without-destroy': {
				let step = 0;
				const source = new Readable({
					autoDestroy: request.pathname !== '/error-without-destroy',
					read() {
						if (step++ === 0 && request.pathname !== '/fail-before-chunk') return void this.push('first chunk ');
						if (step > 2) return;
						setImmediate(() => {
							if (request.pathname === '/close-without-end') this.destroy();
							else if (request.pathname === '/error-without-destroy') this.emit('error', new Error('source failure'));
							else this.destroy(new Error('source failure'));
						});
					},
				});
				failing = { source, request };
				return { status: 200, body: source };
			}
			case '/failed-before-handoff':
			case '/closed-before-handoff': {
				const source = new Readable({ read() {} });
				source.on('error', () => {});
				source.destroy(request.pathname === '/failed-before-handoff' ? new Error('source failure') : undefined);
				failing = { source, request };
				await new Promise((resolve) => source.once('close', resolve));
				return { status: 200, body: source };
			}
			case '/fail-under-backpressure': {
				const chunk = Buffer.alloc(64 * 1024, 0x61);
				const source = new Readable({
					read() {
						setImmediate(() => this.push(chunk));
					},
				});
				failing = { source, request };
				const poll = setInterval(() => {
					if (!source.isPaused()) return;
					clearInterval(poll);
					failing.pausedAtFailure = true;
					source.destroy(new Error('source failure'));
				}, 1);
				source.once('close', () => clearInterval(poll));
				return { status: 200, body: source };
			}
			case '/request-shape': {
				const headers = request.headers.asObject;
				return {
					status: 200,
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						method: request.method,
						url: request.url,
						headers,
						prototypeIntact: Object.getPrototypeOf(headers) === Object.prototype,
						body: (await readBody(request)).toString(),
					}),
				};
			}
			case '/bad-header-value':
				return { status: 200, headers: { 'x-a': 'a\r\nx-injected: 1' }, body: 'x' };
			case '/bad-header-name':
				return { status: 200, headers: { 'x a': 'b' }, body: 'x' };
			case '/bad-stream-header':
				return { status: 200, headers: { 'x-a': 'a\nb' }, body: chunkStream(['x']) };
			case '/late-source':
				lateRequests.push(request);
				await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
			// falls through: the stream is returned after the client has gone
			case '/bad-header-failing-source':
			case '/failing-source': {
				const source = new Readable({
					read() {},
					// closing fails too, so a source destroyed without an 'error' listener fails the run
					destroy(error, callback) {
						setImmediate(() => callback(error ?? new Error('the source failed while closing')));
					},
				});
				setTimeout(() => source.destroy(new Error('the source failed after the response')), 20);
				failingSources.push(source);
				const headers = request.pathname === '/failing-source' ? {} : { 'x-a': 'a\nb' };
				return { status: 200, headers, body: source };
			}
			case '/status':
				return { status: JSON.parse(request.headers.get('x-status')), body: 'x' };
			case '/bodyless': {
				const length = request.headers.get('x-length');
				return {
					status: Number(request.headers.get('x-status')),
					headers: length ? { 'content-length': length } : {},
					body: 'hello',
				};
			}
			case '/bad-body':
				return { status: 200, body: 42 };
			case '/latin1':
				return { status: 200, headers: { 'x-name': 'caf\u00e9' }, body: 'x' };
			case '/wide-char':
				return { status: 200, headers: { 'x-name': '\u2603' }, body: 'x' };
			case '/framing-headers':
				return {
					status: 200,
					headers: { 'Transfer-Encoding': 'chunked', 'Content-Length': '99', 'X-Kept': 'yes' },
					body: 'hello',
				};
			case '/ip':
				return { status: 200, body: String(request.ip) };
			case '/method':
				return { status: 200, body: 'method=' + request.method };
			case '/boom':
				throw new Error('kaboom');
			case '/teapot':
				return { status: 429 };
			case '/miss':
				return undefined;
			default:
				return { status: 200, body: 'root' };
		}
	};

	before(async function () {
		socketPath = path.join(os.tmpdir(), `uws-adapter-test-${process.pid}.sock`);
		if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
		server = await createUwsServer({ socketPath, handler });
	});

	after(function () {
		if (server) server.close();
		if (socketPath && fs.existsSync(socketPath)) {
			try {
				fs.unlinkSync(socketPath);
			} catch {
				/* best effort */
			}
		}
		assert.deepStrictEqual(udsRequestWarnings, [], 'udsRequest saw an unexpected post-settlement socket error');
	});

	it('serves a bodyless GET', async function () {
		const res = await udsRequest(socketPath, { method: 'GET', pathName: '/' });
		assert.strictEqual(res.status, 200);
		assert.strictEqual(res.body.toString(), 'root');
	});

	it('completes a bodyless OPTIONS without hanging', async function () {
		const res = await udsRequest(socketPath, { method: 'OPTIONS', pathName: '/method' });
		assert.strictEqual(res.status, 200);
		assert.strictEqual(res.body.toString(), 'method=OPTIONS');
	});

	it('round-trips a multi-chunk POST body byte-for-byte (no ArrayBuffer aliasing)', async function () {
		const payload = Buffer.allocUnsafe(2 * 1024 * 1024);
		for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
		const res = await udsRequest(socketPath, {
			method: 'POST',
			pathName: '/echo',
			headers: { 'content-length': payload.length },
			body: payload,
		});
		assert.strictEqual(res.status, 200);
		assert.strictEqual(res.body.length, payload.length);
		assert.ok(res.body.equals(payload), 'echoed body must match sent body exactly');
	});

	for (const method of ['GET', 'OPTIONS']) {
		it(`delivers the body of a ${method} request that declares one, as Node does`, async function () {
			const res = await udsRequest(socketPath, {
				method,
				pathName: '/echo',
				headers: { 'content-length': 5 },
				body: 'hello',
			});
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.body.toString(), 'hello');
		});
	}

	it('sends a 103 Early Hints response ahead of the response, as Node does', async function () {
		const { raw } = await rawExchange(socketPath, '/early-hints');
		assert.ok(
			raw.startsWith(
				'HTTP/1.1 103 Early Hints\r\nlink: </style.css>; rel=preload\r\nx-hint: a, b\r\nx-latin: caf\u00e9\r\n\r\nHTTP/1.1 200 OK\r\n'
			),
			raw
		);
		assert.ok(raw.endsWith('after hints'), raw);
	});

	it('ignores early hints once the final response is selected, without reading their headers', async function () {
		lateHints = Promise.withResolvers();
		const { raw } = await rawExchange(socketPath, '/late-hints');
		assert.ok(raw.startsWith('HTTP/1.1 200 OK\r\n'), raw);
		let timer;
		const timeout = new Promise((resolve) => (timer = setTimeout(resolve, 5000, 'the late hint never ran')));
		assert.strictEqual(await Promise.race([lateHints.promise, timeout]), 'skipped');
		clearTimeout(timer);
	});

	it('answers requests pipelined behind an asynchronous handler, in order', async function () {
		const { raw } = await rawExchange(socketPath, '/delayed', {
			request:
				'GET /delayed?n=1 HTTP/1.1\r\nHost: localhost\r\n\r\n' +
				'PUT /echo HTTP/1.1\r\nHost: localhost\r\nContent-Length: 5\r\n\r\nhello' +
				'GET /delayed?n=3 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
		});
		const bodies = raw
			.split('HTTP/1.1 ')
			.slice(1)
			.map((response) => response.split('\r\n\r\n')[1]);
		assert.deepStrictEqual(bodies, ['delayed /delayed?n=1', 'hello', 'delayed /delayed?n=3'], raw);
	});

	it('routes a body-bearing QUERY request through the body path', async function () {
		const res = await udsRequest(socketPath, {
			method: 'QUERY',
			pathName: '/echo',
			headers: { 'content-length': 5 },
			body: 'hello',
		});
		assert.strictEqual(res.status, 200);
		assert.strictEqual(res.body.toString(), 'hello');
	});

	it('dispatches the handler before the request body ends (streamed, not fully buffered)', async function () {
		let resolveDispatched;
		const dispatched = new Promise((resolve) => (resolveDispatched = resolve));
		onDispatch = resolveDispatched;
		try {
			// Chunked POST (no content-length): write a first chunk but do NOT end the request yet.
			const req = http.request({ socketPath, method: 'POST', path: '/early' });
			const responded = new Promise((resolve, reject) => {
				req.on('response', (res) => {
					res.resume();
					res.on('end', () => resolve(res.statusCode));
				});
				req.on('error', reject);
			});
			req.flushHeaders(); // put the request on the wire now so uWS routes it without waiting for end()
			req.write('first-chunk');
			// If the body were fully buffered before dispatch, the handler could not run until we end the
			// request — so this resolves only because the request streamed straight through.
			await Promise.race([
				dispatched,
				new Promise((_, reject) =>
					setTimeout(() => reject(new Error('handler was not dispatched before the body ended')), 2000)
				),
			]);
			req.end('-last-chunk'); // now complete the upload so readBody() resolves and the response is sent
			assert.strictEqual(await responded, 200);
		} finally {
			onDispatch = undefined;
		}
	});

	it('rejects with the underlying error when the connection fails before any response', async function () {
		const missingSocket = path.join(os.tmpdir(), `uws-no-such-socket-${process.pid}.sock`);
		await assert.rejects(udsRequest(missingSocket, { pathName: '/' }), (err) => {
			assert.strictEqual(err.code, 'ENOENT');
			return true;
		});
	});

	it('rejects a body over maxBodyBytes with 413', async function () {
		const overLimitSocket = path.join(os.tmpdir(), `uws-413-test-${process.pid}.sock`);
		if (fs.existsSync(overLimitSocket)) fs.unlinkSync(overLimitSocket);
		const overLimitServer = await createUwsServer({
			socketPath: overLimitSocket,
			maxBodyBytes: 1024,
			handler: async (request) => {
				request._sessionHeaders.headers = new HarperHeaders({ 'Set-Cookie': 'hdb-session=1' }); // as a sign-in does
				return { status: 200, body: await readBody(request) };
			},
		});
		try {
			// A real over-limit upload is always this shape: production's default maxBodyBytes is 100 MiB
			// (server/serverHelpers/uwsServer.ts), so every 413 in practice happens while the client still
			// has bytes queued to send — the write-vs-close race udsRequest is built to tolerate.
			const res = await udsRequest(overLimitSocket, {
				method: 'POST',
				pathName: '/echo',
				headers: { 'content-length': 8192 },
				body: Buffer.alloc(8192),
			});
			assert.strictEqual(res.status, 413);
			assert.deepStrictEqual(res.headers['set-cookie'], ['hdb-session=1']);
		} finally {
			overLimitServer.close();
			try {
				fs.unlinkSync(overLimitSocket);
			} catch {
				/* best effort */
			}
		}
	});

	it('hands the handler the method, url and headers as Node would', async function () {
		const res = await rawExchange(socketPath, null, {
			request:
				'PATCH /request-shape?x=1&y=2 HTTP/1.1\r\nHost: h\r\nConstructor: c\r\n__proto__: p\r\nX-Empty:\r\n' +
				'X-Dup: a\r\nX-Dup: b\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello',
		});
		const shape = JSON.parse(res.body);
		assert.strictEqual(shape.method, 'PATCH');
		assert.strictEqual(shape.url, '/request-shape?x=1&y=2');
		assert.strictEqual(shape.body, 'hello');
		assert.strictEqual(shape.headers.constructor, 'c');
		assert.ok(!Object.hasOwn(shape.headers, '__proto__'), 'a __proto__ header is ignored, as Node ignores it');
		assert.ok(shape.prototypeIntact);
		assert.strictEqual(shape.headers['x-empty'], '');
		assert.deepStrictEqual(shape.headers['x-dup'], ['a', 'b']);
		assert.strictEqual(shape.headers.host, 'h');
	});

	it('drops an empty query string from the url', async function () {
		const res = await rawExchange(socketPath, null, {
			request: 'GET /request-shape? HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n',
		});
		assert.strictEqual(JSON.parse(res.body).url, '/request-shape');
	});

	it('gives a method spelled in lower case a body, as uWS routed it to the body path', async function () {
		const res = await rawExchange(socketPath, null, {
			request: 'get /request-shape HTTP/1.1\r\nHost: h\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello',
		});
		const shape = JSON.parse(res.body);
		assert.strictEqual(shape.method, 'GET');
		assert.strictEqual(shape.body, 'hello');
	});

	for (const route of ['/bad-header-value', '/sync-bad-header', '/bad-header-name', '/bad-stream-header']) {
		it(`answers 500 instead of writing a header Node would refuse (${route})`, async function () {
			const res = await rawExchange(socketPath, null, {
				request: `GET ${route} HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n`,
			});
			assert.match(res.raw, /^HTTP\/1\.1 500 Internal Server Error\r\n/);
			assert.doesNotMatch(res.raw, /x-injected|\r\nx-a:|\r\nb\r\n/i);
			assert.match(res.body, /TypeError/);
		});
	}

	for (const [method, route, status] of [
		['GET', '/bad-header-failing-source', '500 Internal Server Error'],
		['HEAD', '/bad-header-failing-source', '500 Internal Server Error'],
		['HEAD', '/failing-source', '200 OK'],
	]) {
		it(`ends a source nothing will send, so its later error has a listener (${method} ${route})`, async function () {
			const res = await rawExchange(socketPath, null, {
				request: `${method} ${route} HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n`,
			});
			assert.ok(res.raw.startsWith(`HTTP/1.1 ${status}\r\n`), res.raw);
			const source = failingSources.at(-1);
			assert.ok(source.destroyed, 'the source is destroyed with the response');
			// the source fails as it closes, a tick later; an 'error' with no listener would fail the run
			await new Promise((resolve) => setTimeout(resolve, 50));
		});
	}

	it('ends a source returned after the client has gone, so its later error has a listener', async function () {
		const before = failingSources.length;
		const started = lateRequests.length;
		const client = net.connect(socketPath);
		client.on('error', () => {});
		client.write('GET /late-source HTTP/1.1\r\nHost: h\r\n\r\n');
		await waitFor(() => lateRequests.length > started, 5000);
		client.destroy();
		await waitFor(() => failingSources.length > before, 5000);
		await waitFor(() => failingSources.at(-1).destroyed, 5000);
		// the source fails as it closes, a tick later; an 'error' with no listener would fail the run
		await new Promise((resolve) => setTimeout(resolve, 50));
	});

	for (const route of ['/bad-header-value', '/miss']) {
		it(`sends no body answering HEAD with ${route}`, async function () {
			const res = await rawExchange(socketPath, null, {
				request: `HEAD ${route} HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n`,
			});
			assert.match(res.raw, /^HTTP\/1\.1 (500 Internal Server Error|404 Not Found)\r\n/);
			assert.strictEqual(res.body, '');
		});
	}

	// what Node's ServerResponse sends: no Content-Length of its own on a response without a body, and the
	// handler's own passed through
	for (const [method, route, status, length, contentLength, body] of [
		['HEAD', '/bodyless', 200, '', null, ''],
		['HEAD', '/bodyless', 200, '5', '5', ''],
		['GET', '/bodyless', 204, '', null, ''],
		['GET', '/bodyless', 204, '5', '5', ''],
		['GET', '/bodyless', 304, '5', '5', ''],
		['GET', '/bodyless', 200, '', '5', 'hello'],
		['HEAD', '/miss', 404, '', null, ''],
		['HEAD', '/boom', 500, '', null, ''],
	]) {
		it(`frames ${method} ${route} ${status}${length ? ' with its own Content-Length' : ''} as Node does`, async function () {
			const res = await rawExchange(socketPath, null, {
				request: `${method} ${route} HTTP/1.1\r\nHost: h\r\nX-Status: ${status}\r\nX-Length: ${length}\r\nConnection: close\r\n\r\n`,
			});
			assert.ok(res.raw.startsWith(`HTTP/1.1 ${status} `), res.raw);
			const lengths = [...res.raw.slice(0, res.raw.indexOf('\r\n\r\n')).matchAll(/\r\ncontent-length: *(\d+)/gi)];
			assert.deepStrictEqual(
				lengths.map((match) => match[1]),
				contentLength == null ? [] : [contentLength]
			);
			assert.strictEqual(res.body, body);
		});
	}

	for (const [method, status] of [
		['HEAD', 200],
		['GET', 204],
		['GET', 304],
	]) {
		it(`answers the next request on a connection after a ${method} ${status} without a body`, async function () {
			const raw = await new Promise((resolve, reject) => {
				let text = '';
				const socket = net.connect(socketPath, () =>
					socket.write(`${method} /bodyless HTTP/1.1\r\nHost: h\r\nX-Status: ${status}\r\n\r\n`)
				);
				const timer = setTimeout(() => socket.destroy(new Error(`no second response: ${JSON.stringify(text)}`)), 5000);
				socket.setEncoding('latin1');
				socket.on('data', (chunk) => {
					const first = !text;
					text += chunk;
					if (first) socket.write('GET /bodyless HTTP/1.1\r\nHost: h\r\nX-Status: 200\r\nConnection: close\r\n\r\n');
				});
				socket.on('error', reject);
				socket.on('close', () => {
					clearTimeout(timer);
					resolve(text);
				});
			});
			assert.match(
				raw,
				new RegExp(`^HTTP/1\\.1 ${status} [^]*?\\r\\n\\r\\nHTTP/1\\.1 200 OK\\r\\n[^]*\\r\\n\\r\\nhello$`)
			);
		});
	}

	for (const [status, expected] of [
		[200.7, '200 OK'],
		['201', '201 Created'],
		[599, '599 Unknown'],
		[99, '500 Internal Server Error'],
		[1000, '500 Internal Server Error'],
		['abc', '500 Internal Server Error'],
	]) {
		it(`coerces status ${JSON.stringify(status)} as Node's writeHead does`, async function () {
			const res = await rawExchange(socketPath, null, {
				request: `GET /status HTTP/1.1\r\nHost: h\r\nX-Status: ${JSON.stringify(status)}\r\nConnection: close\r\n\r\n`,
			});
			assert.ok(res.raw.startsWith(`HTTP/1.1 ${expected}\r\n`), res.raw.split('\r\n')[0]);
		});
	}

	it('answers 500 for a body uWS cannot send', async function () {
		const res = await udsRequest(socketPath, { pathName: '/bad-body' });
		assert.strictEqual(res.status, 500);
	});

	it('writes header characters 0x80-0xff as single bytes, as Node does', async function () {
		const res = await rawExchange(socketPath, null, {
			request: 'GET /latin1 HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n',
		});
		assert.ok(res.raw.includes('\r\nx-name: caf\u00e9\r\n'), 'one byte 0xe9, read back as latin1');
	});

	it('answers 500 for a header character above 0xff, which Node refuses', async function () {
		const res = await udsRequest(socketPath, { pathName: '/wide-char' });
		assert.strictEqual(res.status, 500);
	});

	it('leaves body framing to uWS, dropping Transfer-Encoding and Content-Length', async function () {
		const res = await rawExchange(socketPath, null, {
			request: 'GET /framing-headers HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n',
		});
		const head = res.raw.slice(0, res.raw.indexOf('\r\n\r\n'));
		assert.doesNotMatch(head, /transfer-encoding/i);
		assert.deepStrictEqual(head.match(/content-length: \d+/gi), ['Content-Length: 5']);
		assert.match(head, /\r\nX-Kept: yes/i);
		assert.strictEqual(res.body, 'hello');
	});

	it('preserves duplicate request headers as an array, and joins cookies and origins as Node does', async function () {
		const { body } = await rawExchange(socketPath, null, {
			request:
				'GET /headers HTTP/1.1\r\nHost: h\r\nConnection: close\r\nX-Dup: a\r\nX-Dup: b\r\n' +
				'Cookie: c=1\r\nCookie: d=2; e=3\r\nCookie: f=4\r\nOrigin: http://a\r\nOrigin: http://b\r\n\r\n',
		});
		assert.deepStrictEqual(JSON.parse(body), [['a', 'b'], 'c=1; d=2; e=3; f=4', 'http://a, http://b']);
	});

	it('takes no client address from X-Forwarded-For on a Unix domain socket', async function () {
		const res = await udsRequest(socketPath, {
			pathName: '/ip',
			headers: { 'x-forwarded-for': '127.0.0.1' },
		});
		assert.strictEqual(res.status, 200);
		assert.strictEqual(res.body.toString(), '');
	});

	function appHeaders(rawHeaders) {
		const pairs = [];
		for (let i = 0; i < rawHeaders.length; i += 2) {
			const name = rawHeaders[i].toLowerCase();
			if (name !== 'date' && name !== 'uwebsockets') pairs.push([rawHeaders[i], rawHeaders[i + 1]]);
		}
		return pairs;
	}

	for (const [pathName, expected] of [
		[
			'/header-names',
			[
				['Vary', 'Accept, Authorization'],
				['X-Ten-Char', 'ten'],
				['Set-Cookie', 'a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT'],
				['Set-Cookie', 'b=2'],
				['Cache-Control', 'private, no-cache'],
				['Content-Length', '5'],
			],
		],
		[
			'/header-names-stream',
			[
				['Vary', 'Accept, Authorization'],
				['X-Ten-Char', 'ten'],
				['Set-Cookie', 'a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT'],
				['Set-Cookie', 'b=2'],
				['Cache-Control', 'private, no-cache'],
				['Transfer-Encoding', 'chunked'],
			],
		],
		[
			'/header-names-whatwg',
			[
				['x-ten-char', 'ten'],
				['set-cookie', 'a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT'],
				['set-cookie', 'b=2'],
				['Content-Length', '5'],
			],
		],
		[
			'/header-names-object',
			[
				['X-Ten-Char', 'ten'],
				['Content-Length', '5'],
			],
		],
	]) {
		it(`writes response headers by name, dropping Content-Length and splitting cookies (${pathName})`, async function () {
			const res = await udsRequest(socketPath, { pathName });
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.body.toString(), 'hello');
			assert.deepStrictEqual(appHeaders(res.rawHeaders), expected);
		});
	}

	it('streams a text/event-stream (SSE) body, flushing headers up front', async function () {
		const res = await udsRequest(socketPath, { pathName: '/sse' });
		assert.strictEqual(res.status, 200);
		assert.match(res.headers['content-type'], /text\/event-stream/);
		const body = res.body.toString();
		assert.ok(body.startsWith(':\n\n'), 'SSE stream is opened with a comment to flush headers');
		assert.ok(body.includes('data: a\n\n') && body.includes('data: c\n\n'), 'all events delivered');
	});

	it('streams a non-SSE Readable body intact', async function () {
		const res = await udsRequest(socketPath, { pathName: '/stream' });
		assert.strictEqual(res.status, 200);
		assert.strictEqual(res.body.toString(), 'XYZ');
	});

	it('streams a large body with backpressure, byte-for-byte', async function () {
		const res = await udsRequest(socketPath, { pathName: '/bigstream' });
		assert.strictEqual(res.status, 200);
		assert.strictEqual(res.body.length, 4 * 1024 * 1024);
		assert.ok(res.body.equals(Buffer.alloc(4 * 1024 * 1024, 0x61)), 'streamed bytes intact under backpressure');
	});

	describe('a response stream that does not end cleanly', function () {
		// a regression here is a response that never finishes, and mocha's own timeout is off
		this.timeout(10_000);

		const serverStillServes = async () => {
			const res = await udsRequest(socketPath, { pathName: '/method' });
			assert.strictEqual(res.body.toString(), 'method=GET');
		};
		const signalAborted = async () => {
			for (let i = 0; i < 100 && !failing.request.signal.aborted; i++) await new Promise((r) => setTimeout(r, 10));
			assert.ok(failing.request.signal.aborted, 'aborting the response aborts the request signal');
		};

		for (const pathName of ['/fail-after-chunk', '/close-without-end', '/error-without-destroy']) {
			it(`aborts the connection instead of completing the response (${pathName})`, async function () {
				const response = await rawExchange(socketPath, pathName);
				assert.ok(response.headersComplete, 'the first chunk commits the headers');
				assert.ok(response.body.includes('first chunk '), 'what was written before the failure is delivered');
				assert.ok(!response.complete, `a failed source must not be framed as a complete body: ${response.raw}`);
				assert.ok(failing.source.destroyed, 'the source is torn down so its producer stops');
				await signalAborted();
				await assert.rejects(udsRequest(socketPath, { pathName }), 'an HTTP client sees the request fail');
				await serverStillServes();
			});
		}

		for (const pathName of [
			'/fail-before-chunk',
			'/failing-at-handoff',
			'/failed-before-handoff',
			'/closed-before-handoff',
		]) {
			it(`gives the client no complete response when nothing was streamed (${pathName})`, async function () {
				const response = await rawExchange(socketPath, pathName);
				assert.ok(!response.complete, `a failed source must not be framed as a complete body: ${response.raw}`);
				assert.strictEqual(response.body, '');
				await assert.rejects(udsRequest(socketPath, { pathName }), 'an HTTP client sees the request fail');
				await serverStillServes();
			});
		}

		it('aborts when the source fails while paused for backpressure', async function () {
			let release;
			const pauseUntil = new Promise((resolve) => (release = resolve));
			failing = undefined;
			const exchange = rawExchange(socketPath, '/fail-under-backpressure', { pauseUntil });
			for (let i = 0; i < 500 && !failing?.source.destroyed; i++) await new Promise((r) => setTimeout(r, 10));
			release();
			const response = await exchange;
			assert.ok(failing.pausedAtFailure, 'the source failed while streamResponse held it paused');
			assert.ok(response.headersComplete);
			assert.ok(!response.complete, 'a failed source must not be framed as a complete body');
			await serverStillServes();
		});
	});

	it('returns 404 when the handler yields no response', async function () {
		const res = await udsRequest(socketPath, { pathName: '/miss' });
		assert.strictEqual(res.status, 404);
	});

	it('maps a thrown handler error to 500 with a reason phrase and message', async function () {
		const res = await udsRequest(socketPath, { pathName: '/boom' });
		assert.strictEqual(res.status, 500);
		assert.ok(res.statusMessage && res.statusMessage.length > 0, 'reason phrase must be non-empty');
		// the class name is the error code, and it must not depend on which runtime served the
		// request — the Node and Bun terminal handlers render the same way (harper#2703)
		assert.strictEqual(res.body.toString(), 'Error: kaboom');
	});

	it('emits a non-empty reason phrase for a less-common status code', async function () {
		const res = await udsRequest(socketPath, { pathName: '/teapot' });
		assert.strictEqual(res.status, 429);
		assert.strictEqual(res.statusMessage, 'Too Many Requests');
	});
});

(uwsAvailable ? describe : describe.skip)('uWS oversized TCP uploads', function () {
	for (const {
		name,
		chunked = false,
		connection = 'close',
		finish = false,
		disconnect = false,
		duplicateConnection = false,
		continueUpload = false,
	} of [
		{ name: 'completes a 413 after a fixed-length uploader stops at its headers' },
		{ name: 'completes a 413 after a chunked uploader stops at its headers', chunked: true },
		{ name: 'finishes draining when the remaining upload arrives', finish: true, connection: 'Close' },
		{ name: 'preserves an immediate complete 413 on keep-alive', connection: 'keep-alive' },
		{ name: 'cancels the drain deadline when the peer disconnects', disconnect: true },
		{ name: 'delivers 413 with repeated Connection headers', duplicateConnection: true },
		{ name: 'delivers 413 before bounding an uploader that ignores it', chunked: true, continueUpload: true },
	]) {
		it(name, async function () {
			const port = await getFreeTcpPort();
			let request;
			const server = await createUwsServer({
				host: '127.0.0.1',
				port,
				maxBodyBytes: 1024,
				handler: async (incoming) => {
					if (incoming.method === 'GET') return { status: 200, body: 'alive' };
					request = incoming;
					return { status: 200, body: await readBody(incoming) };
				},
			});
			try {
				const response = await new Promise((resolve, reject) => {
					const chunk = Buffer.alloc(64 * 1024);
					const length = (continueUpload ? 16 : 1) * 1024 * 1024;
					let sent = 0;
					let sentAtHeaders;
					let raw = '';
					let nextWrite;
					const socket = net.connect({ host: '127.0.0.1', port }, () => {
						const framing = chunked ? 'Transfer-Encoding: chunked' : `Content-Length: ${length}`;
						const connectionHeaders = `Connection: ${connection}\r\n${duplicateConnection ? 'Connection: close\r\n' : ''}`;
						socket.write(`POST / HTTP/1.1\r\nHost: localhost\r\n${connectionHeaders}${framing}\r\n\r\n`);
						upload();
					});
					function upload() {
						if (socket.destroyed || (!continueUpload && raw.includes('\r\n\r\n'))) return;
						if (sent === length) {
							if (chunked) socket.write('0\r\n\r\n');
							return;
						}
						sent += chunk.length;
						const data = chunked ? Buffer.concat([Buffer.from('10000\r\n'), chunk, Buffer.from('\r\n')]) : chunk;
						const scheduleUpload = () => (nextWrite = continueUpload ? setTimeout(upload, 10) : setImmediate(upload));
						if (socket.write(data)) scheduleUpload();
						else socket.once('drain', scheduleUpload);
					}
					let timer = setTimeout(() => socket.destroy(new Error('oversized upload did not receive 413')), 5000);
					socket.on('data', (data) => {
						raw += data.toString('latin1');
						if (sentAtHeaders !== undefined || !raw.includes('\r\n\r\n')) return;
						sentAtHeaders = sent;
						if (disconnect) socket.destroy();
						else if (connection === 'keep-alive') {
							socket.write(Buffer.alloc(length - sent));
							sent = length;
							socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
						} else if (finish) {
							clearTimeout(timer);
							timer = setTimeout(() => socket.destroy(new Error('finished upload waited for the drain deadline')), 500);
							socket.write(Buffer.alloc(length - sent));
							sent = length;
						}
					});
					socket.on('error', (error) => {
						if (!continueUpload || !raw.includes('\r\n\r\n')) reject(error);
					});
					socket.on('close', () => {
						clearTimeout(timer);
						if (continueUpload) clearTimeout(nextWrite);
						else clearImmediate(nextWrite);
						resolve({ raw, sentAtHeaders, length });
					});
				});
				assert.match(response.raw, /^HTTP\/1\.1 413 Payload Too Large\r\n/);
				assert.match(response.raw, /\r\n\r\n/);
				if (!disconnect && !continueUpload) {
					const rest = afterCompleteResponse(response.raw);
					if (connection === 'keep-alive') assert.match(rest, /^HTTP\/1\.1 200 OK\r\n/);
					else assert.strictEqual(rest, '', 'the 413 response body must be complete');
				}
				if (continueUpload) assert.match(response.raw, /ClientError: Request body exceeds 1024 bytes/);
				if (connection === 'keep-alive') {
					assert.match(response.raw, /HTTP\/1\.1 200 OK\r\n/);
					assert.ok(response.raw.endsWith('alive'), 'the fully drained keep-alive connection serves another request');
				}
				assert.ok(response.sentAtHeaders < response.length, '413 headers must arrive before the upload finishes');
				assert.ok(request.signal.aborted, 'the rejected handler is cancelled');
				assert.ok(request.body.destroyed, 'the rejected body is destroyed');
				assert.strictEqual(request.body.readableLength, 0, 'rejected body buffers are released');
				if (disconnect || finish) {
					await new Promise((resolve) => setTimeout(resolve, 1100));
					const status = await new Promise((resolve, reject) => {
						http
							.get({ host: '127.0.0.1', port, agent: false }, (res) => {
								res.resume();
								res.on('end', () => resolve(res.statusCode));
							})
							.on('error', reject);
					});
					assert.strictEqual(status, 200, 'the server survives past the cancelled drain deadline');
				}
			} finally {
				server.close();
			}
		});
	}
});

(uwsAvailable ? describe : describe.skip)('uWS upload backpressure', function () {
	let socketPath;
	let server;
	beforeEach(function () {
		socketPath = path.join(os.tmpdir(), `uws-backpressure-${process.pid}.sock`);
		if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
	});
	afterEach(function () {
		server?.close();
		server = undefined;
	});

	// Writes a request head and a body of `size` zero bytes as fast as the socket drains, then any
	// pipelined bytes, and collects every byte until the server closes the connection.
	function upload(head, size, { pipelined = '', onSocket, port } = {}) {
		return new Promise((resolve, reject) => {
			const chunks = [];
			const timer = setTimeout(() => socket.destroy(new Error('the server left the connection open for 20 s')), 20_000);
			const socket = net.connect(port ? { host: '127.0.0.1', port } : socketPath, () => {
				socket.write(head);
				let sent = 0;
				const piece = Buffer.alloc(64 * 1024);
				const next = () => {
					while (sent < size) {
						const data = piece.subarray(0, Math.min(piece.length, size - sent));
						sent += data.length;
						if (!socket.write(data)) return void socket.once('drain', next);
					}
					if (pipelined) socket.write(pipelined);
				};
				next();
			});
			onSocket?.(socket);
			socket.on('data', (data) => chunks.push(data));
			socket.on('error', (error) => {
				if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') reject(error);
			});
			socket.on('close', () => {
				clearTimeout(timer);
				resolve(Buffer.concat(chunks).toString('latin1'));
			});
		});
	}

	// The body length of a complete chunked response, or -1 if its framing is broken or it was cut off.
	function chunkedBodyLength(raw) {
		let offset = raw.indexOf('\r\n\r\n') + 4;
		let body = 0;
		for (;;) {
			const lineEnd = raw.indexOf('\r\n', offset);
			const sizeLine = raw.slice(offset, lineEnd);
			if (lineEnd < 0 || !/^[0-9a-f]+$/i.test(sizeLine)) return -1;
			const size = Number.parseInt(sizeLine, 16);
			if (size === 0) return raw.slice(lineEnd) === '\r\n\r\n' ? body : -1;
			const end = lineEnd + 2 + size;
			if (raw.slice(end, end + 2) !== '\r\n') return -1;
			body += size;
			offset = end + 2;
		}
	}

	it('refuses an upload stall timeout that is not a non-negative integer, as Node refuses requestTimeout', async function () {
		for (const uploadStallTimeout of ['120000', NaN, -1, 1.5, 2 ** 53]) {
			await assert.rejects(
				createUwsServer({ socketPath, uploadStallTimeout, handler: () => ({ status: 200 }) }),
				TypeError
			);
		}
	});

	it('echoes an upload to a client that reads the response late', async function () {
		// The echo backs up into the upload, which pauses; uWS's pause stops only reading, so the
		// response goes on sending to the late reader.
		const port = await getFreeTcpPort();
		server = await createUwsServer({
			host: '127.0.0.1',
			port,
			uploadStallTimeout: 2000,
			handler: (request) => ({ status: 200, body: request.body.pipe(new PassThrough()) }),
		});
		const size = 64 * 1024 * 1024;
		const raw = await upload(
			`PUT / HTTP/1.1\r\nHost: h\r\nConnection: close\r\nContent-Length: ${size}\r\n\r\n`,
			size,
			{
				port,
				onSocket: (socket) => {
					socket.pause();
					setTimeout(() => socket.resume(), 1000);
				},
			}
		);
		assert.match(raw, /^HTTP\/1\.1 200 OK\r\n/);
		assert.strictEqual(chunkedBodyLength(raw), size, 'the whole echo arrived');
	});

	it('closes a streamed response whose upload passes the body ceiling', async function () {
		let request;
		server = await createUwsServer({
			socketPath,
			maxBodyBytes: 1024 * 1024,
			handler: (incoming) => {
				request = incoming;
				return { status: 200, body: incoming.body.pipe(new PassThrough()) };
			},
		});
		const size = 8 * 1024 * 1024;
		const started = performance.now();
		const raw = await upload(`PUT / HTTP/1.1\r\nHost: h\r\nContent-Length: ${size}\r\n\r\n`, size);
		assert.match(raw, /^HTTP\/1\.1 200 OK\r\n/);
		assert.ok(!raw.endsWith('\r\n0\r\n\r\n'), 'the cut-off echo is not presented as complete');
		assert.ok(performance.now() - started < 3000, 'the connection closes at once, not at the idle timeout');
		assert.ok(request.body.destroyed, 'the rejected body is destroyed');
		assert.strictEqual(request.body.readableLength, 0, 'its buffers are released');
	});

	it('discards what a paused body buffered when the upload passes the body ceiling', async function () {
		let request;
		let delivered = 0;
		server = await createUwsServer({
			socketPath,
			maxBodyBytes: 12 * 1024,
			handler: async (incoming) => {
				request = incoming;
				incoming.body.on('data', () => delivered++);
				incoming.body.pause();
				await new Promise((resolve) => incoming.signal.addEventListener('abort', resolve, { once: true }));
				return { status: 200 };
			},
		});
		const raw = await new Promise((resolve, reject) => {
			let response = '';
			let tailWritten = false;
			const socket = net.connect(socketPath, async () => {
				try {
					socket.write(`PUT / HTTP/1.1\r\nHost: h\r\nConnection: close\r\nContent-Length: ${64 * 1024}\r\n\r\n`);
					socket.write(Buffer.alloc(8 * 1024));
					await waitFor(() => request?.body.readableLength > 0, 5000);
					socket.write(Buffer.alloc(8 * 1024));
					// the 413 must not wait for the rest of the upload
					await waitFor(() => response.includes('\r\n\r\n'), 5000);
					socket.write(Buffer.alloc(48 * 1024), (error) => (tailWritten = !error));
				} catch (error) {
					socket.destroy(error);
				}
			});
			const timer = setTimeout(() => socket.destroy(new Error('no 413 within 5 s')), 5000);
			socket.on('data', (data) => (response += data.toString('latin1')));
			socket.on('error', reject);
			socket.on('close', () => {
				clearTimeout(timer);
				if (tailWritten) resolve(response);
				else reject(new Error('the connection closed before the rest of the upload was sent'));
			});
		});
		assert.match(raw, /^HTTP\/1\.1 413 /);
		assert.strictEqual(afterCompleteResponse(raw), '', 'the 413 is complete and alone');
		assert.ok(request.signal.aborted, 'the rejected handler is cancelled');
		assert.ok(request.body.destroyed, 'the rejected body is destroyed');
		assert.strictEqual(request.body.readableLength, 0, 'its buffered bytes are released');
		assert.strictEqual(delivered, 0, 'without reaching the paused consumer');
	});

	it('holds a slowly read upload to the stream buffer and one socket read', async function () {
		let maxBuffered = 0;
		server = await createUwsServer({
			socketPath,
			handler: async (request) => {
				const body = request.body;
				let received = 0;
				while (!body.readableEnded) {
					const chunk = body.read(64 * 1024) ?? body.read();
					if (chunk === null) {
						await new Promise((resolve) => {
							body.once('readable', resolve);
							body.once('end', resolve);
						});
						continue;
					}
					received += chunk.length;
					maxBuffered = Math.max(maxBuffered, body.readableLength);
					await new Promise((resolve) => setTimeout(resolve, 1));
				}
				return { status: 200, body: String(received) };
			},
		});
		const size = 32 * 1024 * 1024;
		const raw = await upload(`PUT / HTTP/1.1\r\nHost: h\r\nConnection: close\r\nContent-Length: ${size}\r\n\r\n`, size);
		assert.ok(raw.endsWith(`\r\n\r\n${size}`), raw.slice(0, 200));
		assert.ok(maxBuffered <= 1024 * 1024, `buffered ${maxBuffered} bytes ahead of the consumer`);
	});

	it('answers early on keep-alive, drops the unread upload and serves the next request', async function () {
		let held;
		server = await createUwsServer({
			socketPath,
			handler: async (request) => {
				if (request.method === 'GET') return { status: 200, body: 'second' };
				held = request;
				await waitFor(() => request.body.readableLength >= request.body.readableHighWaterMark);
				return { status: 401, body: 'denied' };
			},
		});
		const size = 4 * 1024 * 1024;
		const raw = await upload(`PUT / HTTP/1.1\r\nHost: h\r\nContent-Length: ${size}\r\n\r\n`, size, {
			pipelined: 'GET / HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n',
		});
		assert.match(
			raw,
			/^HTTP\/1\.1 401 Unauthorized\r\n[\s\S]*\r\n\r\ndeniedHTTP\/1\.1 200 OK\r\n[\s\S]*\r\n\r\nsecond$/
		);
		assert.ok(held.body.destroyed, 'the unread body is dropped once the response is sent');
		assert.strictEqual(held.body.readableLength, 0);
	});

	it('drops an unread body that arrived in full before the response', async function () {
		let held;
		server = await createUwsServer({
			socketPath,
			handler: async (request) => {
				held = request;
				await waitFor(() => request.body._readableState.ended);
				return { status: 204 };
			},
		});
		const raw = await upload(`PUT / HTTP/1.1\r\nHost: h\r\nConnection: close\r\nContent-Length: 1024\r\n\r\n`, 1024);
		assert.match(raw, /^HTTP\/1\.1 204 /);
		assert.ok(held.body.destroyed, 'the unread body is dropped once the response is sent');
		assert.strictEqual(held.body.readableLength, 0);
	});

	it('ends the connection after a response that sets Connection: close, writing that field once', async function () {
		server = await createUwsServer({
			socketPath,
			handler: (request) => ({
				status: 200,
				headers: { Connection: 'close' },
				body: request.pathname === '/stream' ? Readable.from(['a', 'b']) : 'whole',
			}),
		});
		for (const pathName of ['/whole', '/stream']) {
			// the request keeps the connection alive, so only the response's own field can close it
			const { raw } = await rawExchange(socketPath, pathName, {
				request: `GET ${pathName} HTTP/1.1\r\nHost: h\r\n\r\nGET /after HTTP/1.1\r\nHost: h\r\n\r\n`,
			});
			assert.strictEqual(raw.match(/^connection:/gim)?.length, 1, raw);
			assert.strictEqual(raw.match(/^HTTP\/1\.1 /gm).length, 1, 'the request after it is not answered');
		}
	});

	it('errors a body still being read when its client leaves after the response', async function () {
		let bodyError;
		server = await createUwsServer({
			socketPath,
			handler: (request) => {
				request.body.on('data', () => {});
				request.body.on('error', (error) => (bodyError = error));
				return { status: 202, body: 'accepted' };
			},
		});
		const socket = net.connect(socketPath, () =>
			socket.write('PUT / HTTP/1.1\r\nHost: h\r\nContent-Length: 100000\r\n\r\nabc')
		);
		socket.on('error', () => {});
		let raw = '';
		socket.on('data', (data) => (raw += data));
		await waitFor(() => raw.endsWith('accepted'));
		socket.destroy();
		await waitFor(() => bodyError !== undefined);
		assert.match(bodyError.message, /aborted/);
	});

	it('keeps a reader that stalled after a sized response paused, then delivers the whole upload', async function () {
		const size = 8 * 1024 * 1024;
		let body;
		let bodyError;
		let received = 0;
		server = await createUwsServer({
			socketPath,
			handler: (request) => {
				body = request.body;
				body.once('data', (chunk) => {
					received = chunk.length;
					body.pause();
				});
				body.on('error', (error) => (bodyError = error));
				// a sized stream, which the final tryEnd completes
				return {
					status: 202,
					contentLength: 8,
					body: Readable.from([Buffer.from('acc'), Buffer.from('epted')]),
				};
			},
		});
		const socket = net.connect(socketPath, () => {
			socket.write(`PUT / HTTP/1.1\r\nHost: h\r\nContent-Length: ${size}\r\n\r\n`);
			socket.write(Buffer.alloc(size, 0x61));
		});
		socket.on('error', () => {});
		let raw = '';
		socket.on('data', (data) => (raw += data));
		await waitFor(() => raw.endsWith('accepted'));
		// the read stays paused: what waits for the reader stops growing at about one socket read
		let last = -1;
		await waitFor(async () => {
			const length = body.readableLength;
			if (length === last) return true;
			last = length;
			await new Promise((resolve) => setTimeout(resolve, 200));
			return false;
		}, 10_000);
		assert.ok(body.readableLength <= 1024 * 1024, `buffered ${body.readableLength}`);
		body.on('data', (chunk) => (received += chunk.length));
		body.resume();
		await once(body, 'end');
		assert.strictEqual(received, size);
		assert.strictEqual(bodyError, undefined);
		socket.destroy();
	});

	it('resumes when the last chunk arrives while the upload is paused', async function () {
		// Over loopback TCP the one write below usually reaches the server as one read, so the chunk that
		// pauses the upload and the terminator that ends it arrive together. The handler outlasts the
		// stall deadline, which must not close an upload that has finished arriving.
		const port = await getFreeTcpPort();
		let arrivedTogether;
		server = await createUwsServer({
			host: '127.0.0.1',
			port,
			uploadStallTimeout: 100,
			handler: async (request) => {
				if (request.method === 'GET') return { status: 200, body: 'second' };
				await waitFor(() => request.body.readableLength >= request.body.readableHighWaterMark);
				// the terminator was pushed with the payload, before the handler read anything
				arrivedTogether = request.body._readableState.ended;
				const length = (await readBody(request)).length;
				await new Promise((resolve) => setTimeout(resolve, 300));
				return { status: 200, body: String(length) };
			},
		});
		const raw = await new Promise((resolve, reject) => {
			const chunks = [];
			const socket = net.connect({ host: '127.0.0.1', port }, () =>
				socket.write(
					`PUT / HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\n${(96 * 1024).toString(16)}\r\n` +
						`${'a'.repeat(96 * 1024)}\r\n0\r\n\r\n`
				)
			);
			const timer = setTimeout(() => socket.destroy(new Error('the next request was never served')), 3000);
			socket.on('data', (data) => {
				chunks.push(data);
				if (chunks.length === 1) socket.write('GET / HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n');
			});
			socket.on('error', reject);
			socket.on('close', () => {
				clearTimeout(timer);
				resolve(Buffer.concat(chunks).toString('latin1'));
			});
		});
		assert.match(raw, /\r\n\r\n98304HTTP\/1\.1 200 OK\r\n[\s\S]*\r\n\r\nsecond$/);
		// a read split before the terminator resumed the upload without reaching the case under test
		if (!arrivedTogether) this.skip();
	});

	describe("a paused upload and uWS's socket deadlines", function () {
		// uWS closes a connection 8 to 12 s after its client stops sending what the server reads or stops
		// taking what it sends, and neither may close one whose handler is still working. An upload that
		// ends in the read that pauses it is the case only when the terminator shares that read, so it is
		// recorded.
		const ended = `${(96 * 1024).toString(16)}\r\n${'a'.repeat(96 * 1024)}\r\n0\r\n\r\n`;
		const endedTogether = {};
		let port;
		let aborted;
		let leaveReady;
		let timeoutServer;
		const sources = [];
		const sourceClosed = {};
		const whenSourceCloses = (path, deadline) =>
			new Promise((resolve) => {
				const timer = setTimeout(() => resolve(false), deadline);
				sourceClosed[path] = () => {
					clearTimeout(timer);
					resolve(true);
				};
			});
		before(async function () {
			port = await getFreeTcpPort();
			timeoutServer = await createUwsServer({
				host: '127.0.0.1',
				port,
				uploadStallTimeout: 60_000,
				handler: async (request) => {
					await waitFor(() => request.body.readableLength >= request.body.readableHighWaterMark);
					endedTogether[request.pathname] = request.body._readableState.ended;
					if (request.pathname === '/leave') {
						leaveReady();
						aborted = new Promise((resolve) => {
							request.signal.addEventListener('abort', () => resolve(true), { once: true });
							setTimeout(() => resolve(false), 3000);
						});
						await aborted;
						return { status: 200 };
					}
					if (request.pathname === '/stuck' || request.pathname === '/stream-leave') {
						const source = new Readable({ read() {} });
						sources.push(source);
						const producer =
							request.pathname === '/stuck'
								? setInterval(() => source.push(Buffer.alloc(64 * 1024, 0x63)), 20)
								: undefined;
						source.on('close', () => {
							clearInterval(producer);
							sourceClosed[request.pathname]?.();
						});
						return { status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: source };
					}
					if (request.pathname === '/stream') {
						// 4 MiB over 13 s, so the late-reading client makes some writes short
						let sent = 0;
						const source = new Readable({ read() {} });
						const timer = setInterval(() => {
							source.push(Buffer.alloc(64 * 1024, 0x62));
							if (++sent === 64) {
								clearInterval(timer);
								source.push(null);
							}
						}, 200);
						return { status: 200, body: source };
					}
					const length = request.pathname === '/ended' ? (await readBody(request)).length : undefined;
					await new Promise((resolve) => setTimeout(resolve, 13_000));
					return { status: 200, body: String(length ?? (await readBody(request)).length) };
				},
			});
		});
		after(function () {
			for (const source of sources) source.destroy();
			timeoutServer?.close();
		});
		const exchange = (request, { readLate, halfCloseAfter } = {}) =>
			new Promise((resolve, reject) => {
				const chunks = [];
				const socket = net.connect({ host: '127.0.0.1', port }, () => {
					socket.write(request);
					halfCloseAfter?.then(() => socket.end());
					if (readLate) {
						socket.pause();
						setTimeout(() => socket.resume(), 2000);
					}
				});
				const timer = setTimeout(() => socket.destroy(new Error('no response within 30 s')), 30_000);
				socket.on('data', (data) => chunks.push(data));
				socket.on('error', reject);
				socket.on('close', () => {
					clearTimeout(timer);
					resolve(Buffer.concat(chunks).toString('latin1'));
				});
			});
		const put = (path) => `PUT ${path} HTTP/1.1\r\nHost: h\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n`;

		it('keeps a connection past the timeout while the server works, not while its client stops reading', async function () {
			const segment = `${(64 * 1024).toString(16)}\r\n${'a'.repeat(64 * 1024)}\r\n`;
			const stuckClosed = whenSourceCloses('/stuck', 25_000);
			const stuckClient = net.connect({ host: '127.0.0.1', port }, () => {
				stuckClient.pause();
				stuckClient.write(put('/stuck') + ended);
			});
			stuckClient.on('error', () => {});
			try {
				const [endedReply, readerReply, streamedReply, stuckWasClosed] = await Promise.all([
					exchange(put('/ended') + ended),
					// a read carries several chunks of this upload, so more arrives after the pause
					exchange(put('/reader') + segment.repeat(64) + '0\r\n\r\n'),
					exchange(put('/stream') + ended, { readLate: true }),
					stuckClosed,
				]);
				assert.match(endedReply, /^HTTP\/1\.1 200 OK\r\n[\s\S]*\r\n\r\n98304$/);
				assert.match(readerReply, /^HTTP\/1\.1 200 OK\r\n[\s\S]*\r\n\r\n4194304$/);
				assert.match(streamedReply, /^HTTP\/1\.1 200 OK\r\n/);
				assert.strictEqual(chunkedBodyLength(streamedReply), 64 * 64 * 1024, 'the whole stream arrived');
				assert.strictEqual(stuckWasClosed, true, 'a stream its client stopped reading is closed by the timeout');
			} finally {
				stuckClient.destroy();
			}
			if (!endedTogether['/ended'] || !endedTogether['/stream'] || !endedTogether['/stuck']) this.skip();
		});

		it('sees the client leave after an upload that ended while paused', async function () {
			const ready = new Promise((resolve) => (leaveReady = resolve));
			await exchange(put('/leave') + ended, { halfCloseAfter: ready });
			if (!endedTogether['/leave']) this.skip();
			assert.strictEqual(await aborted, true, 'the handler is cancelled when the client leaves');
		});

		it('sees the client leave an idle stream that answered an upload that ended while paused', async function () {
			const closed = whenSourceCloses('/stream-leave', 5000);
			const socket = net.connect({ host: '127.0.0.1', port }, () => socket.write(put('/stream-leave') + ended));
			socket.on('error', () => {});
			let wasClosed;
			try {
				let openTimer;
				await new Promise((resolve, reject) => {
					let received = '';
					socket.on('data', (data) => {
						received += data.toString('latin1');
						if (received.includes(':\n\n')) resolve();
					});
					socket.on('close', () => reject(new Error('the stream closed before it opened')));
					openTimer = setTimeout(() => reject(new Error('the stream did not open within 5 s')), 5000);
				}).finally(() => clearTimeout(openTimer));
				socket.end();
				wasClosed = await closed;
			} finally {
				socket.destroy();
			}
			if (!endedTogether['/stream-leave']) this.skip();
			assert.strictEqual(wasClosed, true, 'the stream is closed when its client leaves');
		});
	});

	it('streams a response from the upload while the client reads it late', async function () {
		server = await createUwsServer({
			socketPath,
			handler: (request) => ({ status: 200, body: request.body.pipe(new PassThrough()) }),
		});
		const size = 8 * 1024 * 1024;
		const echoed = await new Promise((resolve, reject) => {
			const req = http.request({
				socketPath,
				method: 'PUT',
				path: '/',
				headers: { 'content-length': size },
				signal: AbortSignal.timeout(10_000),
			});
			req.on('response', (res) => {
				let length = 0;
				res.pause();
				setTimeout(() => res.resume(), 300);
				res.on('data', (chunk) => (length += chunk.length));
				res.on('end', () => resolve(length));
				res.on('error', reject);
				res.on('close', () => reject(new Error(`the response closed after ${length} bytes`)));
			});
			req.on('error', reject);
			req.end(Buffer.alloc(size));
		});
		assert.strictEqual(echoed, size);
	});

	it('closes an upload held past the stall deadline without delivering its buffered bytes', async function () {
		let request;
		let delivered = 0;
		server = await createUwsServer({
			socketPath,
			uploadStallTimeout: 300,
			handler: async (incoming) => {
				request = incoming;
				incoming.body.on('data', () => delivered++);
				incoming.body.pause();
				await new Promise((resolve) => incoming.signal.addEventListener('abort', resolve, { once: true }));
				return { status: 200 };
			},
		});
		const size = 64 * 1024 * 1024;
		const started = performance.now();
		const raw = await upload(`PUT / HTTP/1.1\r\nHost: h\r\nContent-Length: ${size}\r\n\r\n`, size);
		assert.ok(performance.now() - started >= 250, 'closed at the deadline, not before');
		assert.strictEqual(raw, '', 'the connection closes without a response');
		assert.ok(request.signal.aborted, 'the handler is cancelled');
		assert.ok(request.body.destroyed);
		assert.strictEqual(request.body.readableLength, 0, 'buffered bytes are released');
		assert.strictEqual(delivered, 0, 'teardown never delivers buffered bytes to the paused consumer');
	});

	it('keeps a streamed response whose handler destroys the body once its upload has paused', async function () {
		let destroyed = false;
		server = await createUwsServer({
			socketPath,
			uploadStallTimeout: 300,
			handler: (request) => {
				const destroy = () => {
					destroyed = true;
					request.body.destroy();
				};
				waitFor(() => request.body.readableLength >= request.body.readableHighWaterMark).then(destroy, () => {});
				const source = new Readable({ read() {} });
				let sent = 0;
				const ticker = setInterval(() => {
					source.push('x'.repeat(10));
					if (++sent === 8) {
						clearInterval(ticker);
						source.push(null);
					}
				}, 100);
				return { status: 200, body: source };
			},
		});
		const size = 4 * 1024 * 1024;
		const raw = await upload(`PUT / HTTP/1.1\r\nHost: h\r\nConnection: close\r\nContent-Length: ${size}\r\n\r\n`, size);
		assert.ok(destroyed, 'the handler destroyed the body');
		assert.strictEqual(afterCompleteResponse(raw), '', 'the stall deadline left the response whole');
		assert.strictEqual(raw.slice(raw.indexOf('\r\n\r\n') + 4).match(/x{10}/g)?.length, 8);
	});
});

(uwsAvailable ? describe : describe.skip)('uWS drain on worker shutdown', function () {
	let server;
	let port;
	let release;
	let dispatched;
	let stream;
	let source;
	let consumerAttached;
	let consumerThrows = 0;
	let upgraded;
	beforeEach(async function () {
		port = await getFreeTcpPort();
		release = undefined;
		dispatched = 0;
		stream = undefined;
		source = undefined;
		upgraded = 0;
		server = await createUwsServer({
			host: '127.0.0.1',
			port,
			wsHandler: () => upgraded++,
			handler: (request) => {
				dispatched++;
				if (request.pathname === '/slow')
					return new Promise((resolve) => (release = () => resolve({ status: 200, body: 'slow' })));
				if (request.pathname === '/stuck') return new Promise(() => {});
				if (request.pathname === '/stream') return { status: 200, body: (stream = new PassThrough()) };
				if (request.pathname === '/throwing-destroy') {
					// a pipe-able source that is not a Node stream, whose destroy() throws
					source = Object.assign(new EventEmitter(), {
						pipe() {},
						pause() {},
						resume() {},
						destroy() {
							throw new Error('destroy failed');
						},
					});
					return { status: 200, body: source };
				}
				if (request.pathname === '/throw-sync') throw new Error('handler failed');
				if (request.pathname === '/consumer-throws') {
					request.body.on('data', () => {
						throw new Error('consumer failed');
					});
					consumerAttached = true;
					// waits on an 'end' that never comes
					return new Promise((resolve) => request.body.on('end', () => resolve({ status: 200, body: 'ok' })));
				}
				if (request.pathname === '/consumer-throws-streaming') {
					request.body.on('data', () => {
						consumerThrows++;
						throw new Error('consumer failed');
					});
					consumerAttached = true;
					stream = new PassThrough();
					request.body.on('end', () => stream.end('done'));
					return { status: 200, body: stream };
				}
				if (request.pathname === '/pause-throws') {
					stream = new PassThrough();
					stream.on('pause', () => {
						throw new Error('pause failed');
					});
					return { status: 200, body: stream };
				}
				if (request.pathname === '/throwing-response')
					return Promise.resolve({
						get status() {
							throw new Error('status failed');
						},
					});
				return { status: 200, body: 'quick' };
			},
		});
	});
	afterEach(function () {
		server.close();
	});

	async function connection() {
		const state = { socket: net.connect(port, '127.0.0.1'), text: '', closed: false };
		state.socket.setEncoding('latin1');
		state.socket.on('data', (chunk) => (state.text += chunk));
		state.socket.on('error', () => {});
		state.socket.on('close', () => (state.closed = true));
		await once(state.socket, 'connect');
		return state;
	}

	function refused() {
		return new Promise((resolve) => {
			const socket = net.connect(port, '127.0.0.1');
			socket.on('connect', () => {
				socket.destroy();
				resolve(false);
			});
			socket.on('error', (error) => resolve(error.code === 'ECONNREFUSED'));
		});
	}

	it('lets a response in flight finish, closes its connection, then reports drained', async function () {
		const client = await connection();
		client.socket.write('GET /slow HTTP/1.1\r\nHost: h\r\n\r\n');
		await waitFor(() => release, 5000);
		let drained = false;
		server.drain(() => (drained = true));
		assert.ok(await refused(), 'a new connection is refused');
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(drained, false, 'not drained while a response is in flight');
		release();
		await waitFor(() => client.closed && drained, 5000);
		assert.match(client.text, /^HTTP\/1\.1 200 OK\r\n/);
		assert.match(client.text, /\r\nConnection: close\r\n/i);
		assert.ok(client.text.endsWith('\r\n\r\nslow'), client.text);
	});

	it('answers 408 and closes a connection that was idle when the drain started', async function () {
		const client = await connection();
		client.socket.write('GET /quick HTTP/1.1\r\nHost: h\r\n\r\n');
		await waitFor(() => client.text.endsWith('quick'), 5000);
		let drained = false;
		server.drain(() => (drained = true));
		await waitFor(() => drained, 5000);
		client.text = '';
		client.socket.write('GET /quick HTTP/1.1\r\nHost: h\r\n\r\n');
		await waitFor(() => client.closed, 5000);
		assert.match(client.text, /^HTTP\/1\.1 408 Request Timeout\r\n/);
		assert.match(client.text, /\r\nConnection: close\r\n/i);
		assert.strictEqual(dispatched, 1, 'the handler is not called');
	});

	it('closes a keep-alive connection whose upload crosses the limit while draining', async function () {
		const limitedPort = await getFreeTcpPort();
		let uploading = false;
		const limited = await createUwsServer({
			host: '127.0.0.1',
			port: limitedPort,
			maxBodyBytes: 16,
			handler: () => {
				uploading = true;
				return new Promise(() => {});
			},
		});
		try {
			const socket = net.connect(limitedPort, '127.0.0.1');
			let text = '';
			let closed = false;
			socket.setEncoding('latin1');
			socket.on('data', (chunk) => (text += chunk));
			socket.on('error', () => {});
			socket.on('close', () => (closed = true));
			await once(socket, 'connect');
			socket.write('PUT /upload HTTP/1.1\r\nHost: h\r\nContent-Length: 64\r\n\r\n' + 'a'.repeat(8));
			await waitFor(() => uploading, 5000);
			let drained = false;
			limited.drain(() => (drained = true));
			socket.write('a'.repeat(56));
			await waitFor(() => closed && drained, 5000);
			assert.match(text, /^HTTP\/1\.1 413 Payload Too Large\r\n/);
			assert.match(text, /\r\nConnection: close\r\n/i);
		} finally {
			limited.close();
		}
	});

	it('answers 408 to a WebSocket upgrade on a connection that was idle when the drain started', async function () {
		const client = await connection();
		client.socket.write('GET /quick HTTP/1.1\r\nHost: h\r\n\r\n');
		await waitFor(() => client.text.endsWith('quick'), 5000);
		server.drain(() => {});
		client.text = '';
		client.socket.write(
			'GET /ws HTTP/1.1\r\nHost: h\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
				'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
		);
		await waitFor(() => client.closed, 5000);
		assert.match(client.text, /^HTTP\/1\.1 408 Request Timeout\r\n/);
		assert.strictEqual(upgraded, 0);
	});

	it('closes the connection of a response still in flight at the backstop', async function () {
		const client = await connection();
		client.socket.write('GET /stuck HTTP/1.1\r\nHost: h\r\n\r\n');
		await waitFor(() => dispatched === 1, 5000);
		let drained = false;
		const started = Date.now();
		server.drain(() => (drained = true), 200);
		await waitFor(() => drained && client.closed, 5000);
		assert.ok(Date.now() - started >= 190, 'not before the backstop');
		assert.strictEqual(client.text, '');
	});

	it('closes the connection of a stream that began before the drain once it ends', async function () {
		const client = await connection();
		client.socket.write('GET /stream HTTP/1.1\r\nHost: h\r\n\r\n');
		await waitFor(() => stream, 5000);
		stream.write('first');
		await waitFor(() => client.text.includes('first'), 5000);
		let drained = false;
		server.drain(() => (drained = true));
		stream.end('last');
		await waitFor(() => client.closed && drained, 5000);
		assert.ok(client.text.endsWith('4\r\nlast\r\n0\r\n\r\n'), client.text);
	});

	it('calls every drain callback once the requests in flight finish', async function () {
		const client = await connection();
		client.socket.write('GET /slow HTTP/1.1\r\nHost: h\r\n\r\n');
		await waitFor(() => release, 5000);
		const calls = [];
		server.drain(() => calls.push('first'));
		server.drain(() => calls.push('second'));
		release();
		await waitFor(() => calls.length === 2, 5000);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepStrictEqual(calls, ['first', 'second']);
	});

	it('closes the connection when a failed stream source throws from destroy()', async function () {
		const client = await connection();
		client.socket.write('GET /throwing-destroy HTTP/1.1\r\nHost: h\r\n\r\n');
		await waitFor(() => source && source.listenerCount('error') > 0, 5000);
		source.emit('error', new Error('source failed'));
		await waitFor(() => client.closed, 5000);
		assert.ok(!client.text.endsWith('\r\n0\r\n\r\n'), 'not ended as a complete response');
	});

	it('answers a handler that throws synchronously with a 500 and serves the next request', async function () {
		const client = await connection();
		client.socket.write('GET /throw-sync HTTP/1.1\r\nHost: h\r\n\r\n');
		await waitFor(() => /\r\n\r\n/.test(client.text), 5000);
		assert.match(client.text, /^HTTP\/1\.1 500 /);
		client.text = '';
		client.socket.write('GET /quick HTTP/1.1\r\nHost: h\r\n\r\n');
		await waitFor(() => client.text.endsWith('quick'), 5000);
	});

	it('fails the request body when its consumer throws, and answers the pending request', async function () {
		consumerAttached = false;
		const client = await connection();
		client.socket.write('POST /consumer-throws HTTP/1.1\r\nHost: h\r\nContent-Length: 5\r\n\r\n');
		// the body arrives after the consumer attached, so it is delivered inside push()
		await waitFor(() => consumerAttached, 5000);
		client.socket.write('hello');
		await waitFor(() => /\r\n\r\n/.test(client.text), 5000);
		assert.match(client.text, /^HTTP\/1\.1 500 /);
	});

	it('closes a streamed response when the body consumer throws', async function () {
		consumerAttached = false;
		consumerThrows = 0;
		const client = await connection();
		client.socket.write('POST /consumer-throws-streaming HTTP/1.1\r\nHost: h\r\nContent-Length: 5\r\n\r\n');
		await waitFor(() => consumerAttached && client.text.startsWith('HTTP/1.1 200'), 5000);
		client.socket.write('hello');
		await waitFor(() => client.closed, 5000);
		assert.strictEqual(consumerThrows, 1);
		assert.ok(!client.text.endsWith('done\r\n0\r\n\r\n'), client.text);
	});

	it('fails a streamed response whose source throws from pause()', async function () {
		const client = await connection();
		client.socket.pause();
		client.socket.write('GET /pause-throws HTTP/1.1\r\nHost: h\r\n\r\n');
		await waitFor(() => stream, 5000);
		const chunk = Buffer.alloc(1024 * 1024, 120);
		// write until the response backs up, at which point the adapter pauses the source
		for (let i = 0; i < 256 && !stream.destroyed; i++) {
			stream.write(chunk);
			await new Promise((resolve) => setImmediate(resolve));
		}
		await waitFor(() => stream.destroyed, 5000);
		client.socket.resume();
		await waitFor(() => client.closed, 5000);
		assert.ok(!client.text.endsWith('\r\n0\r\n\r\n'), 'not ended as a complete response');
	});

	it('closes the connection when writing a handler response throws', async function () {
		const client = await connection();
		client.socket.write('GET /throwing-response HTTP/1.1\r\nHost: h\r\n\r\n');
		await waitFor(() => client.closed, 5000);
		assert.strictEqual(client.text, '');
	});
});

let WebSocket;
try {
	({ WebSocket } = require('ws'));
} catch {
	/* ws is a core dependency; skip if somehow absent */
}

(uwsAvailable && WebSocket ? describe : describe.skip)(
	'uWS WebSocket adapter (createUwsServer wsHandler)',
	function () {
		let server;
		let port;
		const opened = [];
		const closedOnClose = {};
		let invalidClose;

		before(async function () {
			port = await getFreeTcpPort();
			server = await createUwsServer({
				host: '127.0.0.1',
				port,
				handler: async (req) => ({
					status: 200,
					body: req.pathname === '/ip' ? String(req.ip) : req.pathname === '/head' ? 'should-be-suppressed' : 'http',
				}),
				wsHandler: (ws, upgrade) => {
					if (upgrade.url === '/invalid-close') {
						try {
							ws.close(70000);
						} catch (error) {
							invalidClose = { name: error.name, readyState: ws.readyState };
						}
						ws.close(1000, 'after');
						return;
					}
					if (upgrade.url === '/close' || upgrade.url === '/terminate') {
						if (upgrade.url === '/close') ws.close(1000, 'done');
						else ws.terminate();
						closedOnClose[upgrade.url] = ws._socket.closed;
						return;
					}
					opened.push({ url: upgrade.url, auth: upgrade.headers.authorization, ip: upgrade.ip });
					ws.on('message', (data) => ws.send(Buffer.concat([Buffer.from('echo:'), data])));
					ws.send('welcome'); // text frame
				},
			});
		});

		after(function () {
			if (server) server.close();
		});

		it('serves plain HTTP on the same port as WebSocket', async function () {
			const body = await new Promise((resolve, reject) => {
				http
					.request({ host: '127.0.0.1', port, path: '/' }, (res) => {
						const chunks = [];
						res.on('data', (c) => chunks.push(c));
						res.on('end', () => resolve(Buffer.concat(chunks).toString()));
					})
					.on('error', reject)
					.end();
			});
			assert.strictEqual(body, 'http');
		});

		it('populates request.ip from the TCP peer address', async function () {
			const body = await new Promise((resolve, reject) => {
				http
					.request({ host: '127.0.0.1', port, path: '/ip' }, (res) => {
						const chunks = [];
						res.on('data', (c) => chunks.push(c));
						res.on('end', () => resolve(Buffer.concat(chunks).toString()));
					})
					.on('error', reject)
					.end();
			});
			assert.strictEqual(body, '127.0.0.1');
		});

		it('does not let a spoofed X-Forwarded-For override the authoritative TCP peer address', async function () {
			// On the direct-TCP path the socket peer IP is authoritative; a client-supplied X-Forwarded-For
			// must be ignored, or a direct client could spoof `127.0.0.1` to satisfy local auth.
			const body = await new Promise((resolve, reject) => {
				http
					.request({ host: '127.0.0.1', port, path: '/ip', headers: { 'x-forwarded-for': '1.2.3.4' } }, (res) => {
						const chunks = [];
						res.on('data', (c) => chunks.push(c));
						res.on('end', () => resolve(Buffer.concat(chunks).toString()));
					})
					.on('error', reject)
					.end();
			});
			assert.strictEqual(body, '127.0.0.1', 'client-supplied XFF must not override the socket peer IP');
		});

		it('suppresses the body for a HEAD request', async function () {
			const res = await new Promise((resolve, reject) => {
				const req = http.request({ host: '127.0.0.1', port, path: '/head', method: 'HEAD' }, (r) => {
					const chunks = [];
					r.on('data', (c) => chunks.push(c));
					r.on('end', () => resolve({ status: r.statusCode, body: Buffer.concat(chunks) }));
				});
				req.on('error', reject);
				req.end();
			});
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.body.length, 0);
		});

		it('enforces wsMaxPayload by closing a connection that sends an oversized frame', async function () {
			// Regression: registerWsBehavior passed `maxPayload` to app.ws(), but uWS's option key is
			// `maxPayloadLength`, so the configured cap was silently ignored (uWS's 16 KiB default applied).
			const cappedPort = await getFreeTcpPort();
			const cappedServer = await createUwsServer({
				host: '127.0.0.1',
				port: cappedPort,
				handler: async () => ({ status: 200, body: 'http' }),
				wsHandler: (ws) => ws.on('message', (data) => ws.send(data)),
				wsMaxPayload: 64,
			});
			try {
				const client = new WebSocket(`ws://127.0.0.1:${cappedPort}/`);
				await new Promise((resolve, reject) => {
					client.on('open', resolve);
					client.on('error', reject);
				});
				const closed = new Promise((resolve) => client.on('close', (code) => resolve(code)));
				client.send(Buffer.alloc(1024));
				const code = await Promise.race([
					closed,
					new Promise((resolve) => setTimeout(() => resolve('no-close'), 2000).unref()),
				]);
				assert.notStrictEqual(code, 'no-close', 'oversized frame must close the connection');
			} finally {
				cappedServer.close();
			}
		});

		it('delivers nothing more from a connection closed with closeAndStopReading', async function () {
			const refusingPort = await getFreeTcpPort();
			let framesAfterClose = 0;
			let handled = 0;
			const refusingServer = await createUwsServer({
				host: '127.0.0.1',
				port: refusingPort,
				handler: async () => ({ status: 200, body: 'http' }),
				wsHandler: (ws) => {
					handled++;
					const onMessage = () => {};
					ws.on('message', onMessage);
					closeAndStopReading(ws, 1008, 'refused', onMessage);
					ws.on('message', () => framesAfterClose++);
				},
			});
			// a raw peer, which never answers the close frame and keeps writing
			// half-open, so only the server ending the connection closes this side
			const peer = net.connect({ port: refusingPort, host: '127.0.0.1', allowHalfOpen: true });
			try {
				peer.on('error', () => {});
				let response = '';
				// reading, or the socket never sees the server's FIN
				peer.on('data', (data) => (response += data.toString('latin1')));
				const finished = new Promise((resolve) => peer.once('end', () => resolve('finished')));
				peer.write(
					'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
						'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
				);
				// a masked 100-byte text frame; the all-zero mask leaves the payload as written
				const frame = Buffer.concat([Buffer.from([0x81, 0x80 | 100]), Buffer.alloc(4), Buffer.alloc(100, 0x78)]);
				const flood = setInterval(() => !peer.destroyed && peer.write(frame), 5);
				const outcome = await Promise.race([
					finished,
					new Promise((resolve) => setTimeout(() => resolve('still-open'), 2000).unref()),
				]);
				// uWS keeps the half-closed socket for its own shutdown timeout; what it reads then goes nowhere
				await new Promise((resolve) => setTimeout(resolve, 200));
				clearInterval(flood);
				assert.strictEqual(outcome, 'finished', 'uWS ends its side as soon as the server closes');
				assert.match(response, /^HTTP\/1\.1 101 /, 'the upgrade was accepted');
				assert.strictEqual(handled, 1);
				assert.strictEqual(framesAfterClose, 0);
			} finally {
				peer.destroy();
				refusingServer.close();
			}
		});

		for (const route of ['/close', '/terminate']) {
			it(`reports the socket closed as soon as the server calls ${route.slice(1)}`, async function () {
				const client = new WebSocket(`ws://127.0.0.1:${port}${route}`);
				// terminating in the open handler can cut the handshake, which the client reports as an error
				client.on('error', () => {});
				let timer;
				await new Promise((resolve, reject) => {
					client.once('close', resolve);
					timer = setTimeout(() => reject(new Error('the client never saw the close')), 10000);
				}).finally(() => clearTimeout(timer));
				// uWS runs the close handler inside close() and terminate(), so a sender sees loss at once
				assert.strictEqual(closedOnClose[route], true);
			});
		}

		it('throws on an invalid close code and leaves the socket open, as ws does', async function () {
			const client = new WebSocket(`ws://127.0.0.1:${port}/invalid-close`);
			const [code] = await once(client, 'close');
			assert.deepStrictEqual(invalidClose, { name: 'RangeError', readyState: 1 });
			assert.strictEqual(code, 1000);
		});

		it('accepts an upgrade, exposes url/headers/ip, and round-trips text and binary frames', function (done) {
			const client = new WebSocket(`ws://127.0.0.1:${port}/sub?x=1`, { headers: { authorization: 'Bearer t' } });
			const frames = [];
			client.on('open', () => client.send(Buffer.from([1, 2, 3])));
			client.on('message', (data, isBinary) => {
				frames.push({ isBinary, data: Buffer.from(data) });
				if (frames.length >= 2) client.close(1000, 'bye');
			});
			client.on('error', done);
			client.on('close', (code) => {
				try {
					assert.strictEqual(opened[0].url, '/sub?x=1');
					assert.strictEqual(opened[0].auth, 'Bearer t');
					assert.strictEqual(opened[0].ip, '127.0.0.1');
					assert.strictEqual(frames[0].data.toString(), 'welcome');
					assert.ok(frames[1].data.equals(Buffer.concat([Buffer.from('echo:'), Buffer.from([1, 2, 3])])));
					assert.strictEqual(code, 1000);
					done();
				} catch (error) {
					done(error);
				}
			});
		});

		for (const [name, count, expectRefusal] of [
			['delivers a backlog far past uWS’s 64 KiB default to a reader that resumes', 32, false],
			['refuses a send past the backlog ceiling, reports it and closes the connection', 64, true],
		]) {
			it(name, async function () {
				this.timeout(20000);
				const outcomes = [];
				let serverClosed;
				const closed = new Promise((resolve) => (serverClosed = resolve));
				const backlogPort = await getFreeTcpPort();
				let sendAll;
				let serverSocket;
				const backlogServer = await createUwsServer({
					host: '127.0.0.1',
					port: backlogPort,
					handler: () => ({ status: 200, body: 'http' }),
					wsHandler: (ws) => {
						serverSocket = ws._socket;
						ws.once('close', serverClosed);
						sendAll = () => {
							for (let id = 0; id < count; id++) {
								const message = Buffer.alloc(512 * 1024);
								message.writeUInt32BE(id);
								ws.send(message, (error) => outcomes.push(error ? 'refused' : 'sent'));
							}
						};
					},
				});
				const client = new WebSocket(`ws://127.0.0.1:${backlogPort}/`);
				try {
					const received = [];
					client.on('message', (message) => received.push(message.readUInt32BE()));
					await once(client, 'open', { signal: AbortSignal.timeout(5000) });
					client.pause();
					await waitFor(() => sendAll, 5000);
					sendAll();
					assert.strictEqual(outcomes.length, count);
					const sent = outcomes.indexOf('refused') === -1 ? count : outcomes.indexOf('refused');
					assert.ok(
						outcomes.slice(sent).every((outcome) => outcome === 'refused'),
						'nothing is sent after a refusal'
					);
					// a sender that waits for 'drain' (MQTT's delivery) must be released by the close
					const drained = expectRefusal && once(serverSocket, 'drain', { signal: AbortSignal.timeout(10000) });
					client.resume();
					if (expectRefusal) {
						assert.ok(sent < count, 'the backlog ceiling refused a send');
						// the close discards what is still queued, so the reader gets a prefix and then the close
						await once(client, 'close', { signal: AbortSignal.timeout(10000) });
						await closed;
						await drained;
						assert.strictEqual(serverSocket.closed, true, 'a waiting sender can tell nothing drained');
						assert.ok(received.length <= sent);
					} else {
						assert.strictEqual(sent, count);
						await waitFor(() => received.length === count, 10000);
					}
					assert.deepStrictEqual(
						received,
						Array.from({ length: received.length }, (_, id) => id),
						'messages arrive in order with none missing between them'
					);
				} finally {
					client.terminate();
					backlogServer.close();
				}
			});
		}

		it('runs a send callback once when the callback throws', async function () {
			const callbackPort = await getFreeTcpPort();
			let calls = 0;
			let thrown;
			const callbackServer = await createUwsServer({
				host: '127.0.0.1',
				port: callbackPort,
				handler: () => ({ status: 200, body: 'http' }),
				wsHandler: (ws) => {
					try {
						ws.send('hi', () => {
							calls++;
							throw new Error('the callback failed');
						});
					} catch (error) {
						thrown = error;
					}
				},
			});
			const client = new WebSocket(`ws://127.0.0.1:${callbackPort}/`);
			try {
				const [message] = await once(client, 'message', { signal: AbortSignal.timeout(5000) });
				assert.strictEqual(message.toString(), 'hi');
				assert.strictEqual(calls, 1);
				assert.strictEqual(thrown?.message, 'the callback failed');
			} finally {
				client.terminate();
				callbackServer.close();
			}
		});

		it('resumes a backpressured producer and releases it when the reader disconnects', async function () {
			this.timeout(20000);
			const connections = [];
			const pressurePort = await getFreeTcpPort();
			const pressureServer = await createUwsServer({
				host: '127.0.0.1',
				port: pressurePort,
				handler: () => ({ status: 200, body: 'http' }),
				wsHandler: (ws) => {
					const state = { ws, produced: 0, finished: false, error: undefined };
					connections.push(state);
					const controller = new AbortController();
					ws.once('close', () => controller.abort());
					(async () => {
						for (let id = 0; id < 128 && !controller.signal.aborted; id++) {
							const message = Buffer.alloc(512 * 1024);
							message.writeUInt32BE(id);
							ws.send(message);
							state.produced++;
							if (ws._socket.writableNeedDrain) {
								await once(ws._socket, 'drain', { signal: controller.signal });
							}
						}
					})()
						.catch((error) => {
							if (!controller.signal.aborted) state.error = error;
						})
						.finally(() => {
							state.finished = true;
						});
				},
			});
			const clients = [];
			const openStalled = () => {
				const client = new WebSocket(`ws://127.0.0.1:${pressurePort}/`);
				client.once('open', () => client.pause());
				clients.push(client);
				return client;
			};
			try {
				const client = openStalled();
				const received = [];
				client.on('message', (message) => received.push(message.readUInt32BE()));
				await once(client, 'open', { signal: AbortSignal.timeout(5000) });
				await waitFor(() => connections[0]?.ws._socket.writableNeedDrain, 5000);
				assert.ok(connections[0].produced < 128);
				client.resume();
				await waitFor(() => received.length >= 128 && connections[0].finished, 10000);
				assert.ifError(connections[0].error);
				assert.deepStrictEqual(
					received,
					Array.from({ length: 128 }, (_, id) => id)
				);
				client.terminate();

				const disconnected = openStalled();
				await once(disconnected, 'open', { signal: AbortSignal.timeout(5000) });
				await waitFor(() => connections[1]?.ws._socket.writableNeedDrain, 5000);
				assert.ok(connections[1].produced < 128);
				disconnected.terminate();
				await waitFor(() => connections[1].finished, 5000);
				assert.ifError(connections[1].error);
				assert.strictEqual(connections[1].ws._socket.listenerCount('drain'), 0);
			} finally {
				for (const client of clients) client.terminate();
				pressureServer.close();
			}
		});

		it('answers a multi-token offer with exactly one registered protocol, and exposes it', async function () {
			const selected = [];
			const protocolPort = await getFreeTcpPort();
			const protocolServer = await createUwsServer({
				host: '127.0.0.1',
				port: protocolPort,
				handler: () => ({ status: 200, body: 'http' }),
				wsProtocols: new Set(['harper-v2']),
				wsHandler: (ws, upgrade) => selected.push({ adapter: ws.protocol, upgrade: upgrade.protocol }),
			});
			const clients = [];
			const connect = async (offer) => {
				const client = new WebSocket(`ws://127.0.0.1:${protocolPort}/`, offer);
				clients.push(client);
				await once(client, 'open', { signal: AbortSignal.timeout(5000) });
				return client;
			};
			try {
				const matching = await connect(['legacy', 'harper-v2']);
				assert.strictEqual(matching.protocol, 'harper-v2');
				await waitFor(() => selected.length === 1);
				assert.deepStrictEqual(selected[0], { adapter: 'harper-v2', upgrade: 'harper-v2' });

				const unmatched = await connect(['other']);
				assert.strictEqual(unmatched.protocol, 'other');
				await waitFor(() => selected.length === 2);
				assert.deepStrictEqual(selected[1], { adapter: 'other', upgrade: undefined });
				const unmatchedList = await connect(['x', 'y']);
				assert.strictEqual(unmatchedList.protocol, 'x');
				await waitFor(() => selected.length === 3);
				assert.deepStrictEqual(selected[2], { adapter: 'x', upgrade: undefined });

				for (const offer of ['harper-v2, ,x', 'harper-v2, harper-v2', 'bad token']) {
					const request = http.get({
						host: '127.0.0.1',
						port: protocolPort,
						path: '/',
						headers: {
							'Connection': 'Upgrade',
							'Upgrade': 'websocket',
							'Sec-WebSocket-Version': '13',
							'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
							'Sec-WebSocket-Protocol': offer,
						},
						signal: AbortSignal.timeout(5000),
					});
					const status = await new Promise((resolve, reject) => {
						request.once('response', (response) => {
							response.resume();
							resolve(response.statusCode);
						});
						request.once('upgrade', (_response, socket) => {
							socket.destroy();
							resolve(101);
						});
						request.once('error', reject);
					});
					assert.strictEqual(status, 400, offer);
				}
				assert.strictEqual(selected.length, 3);
			} finally {
				for (const client of clients) client.terminate();
				protocolServer.close();
			}
		});

		it('closes the connection rather than skip a send refused past the backpressure limit', async function () {
			this.timeout(30000);
			const connections = [];
			const droppingPort = await getFreeTcpPort();
			const droppingServer = await createUwsServer({
				host: '127.0.0.1',
				port: droppingPort,
				handler: () => ({ status: 200, body: 'http' }),
				wsHandler: (ws) => {
					const state = { ws, failures: [], closed: false, sent: 0 };
					connections.push(state);
					ws.once('close', () => (state.closed = true));
					ws.once('message', () => {
						for (let id = 0; id < 512 && state.failures.length === 0; id++) {
							const message = Buffer.alloc(256 * 1024);
							message.writeUInt32BE(id);
							state.sent++;
							ws.send(message, (error) => error && state.failures.push(error));
						}
					});
				},
			});
			const client = new WebSocket(`ws://127.0.0.1:${droppingPort}/`);
			try {
				const received = [];
				client.on('message', (message) => received.push(message.readUInt32BE()));
				const closed = once(client, 'close', { signal: AbortSignal.timeout(15000) });
				await once(client, 'open', { signal: AbortSignal.timeout(5000) });
				client.pause();
				client.send('go');
				await waitFor(() => connections[0]?.failures.length > 0, 5000);
				assert.strictEqual(connections[0].ws._socket.closed, true);
				assert.strictEqual(connections[0].ws._socket.writableNeedDrain, false);
				client.resume();
				const [code] = await closed;
				// cut off without a close frame, which would reach the client after what it has not read
				assert.strictEqual(code, 1006);
				await waitFor(() => connections[0].closed, 5000);
				assert.deepStrictEqual(
					received,
					Array.from({ length: received.length }, (_, id) => id),
					'what arrived is an unbroken prefix of what was sent'
				);
				assert.ok(received.length < connections[0].sent);
			} finally {
				client.terminate();
				droppingServer.close();
			}
		});
	}
);

(uwsAvailable ? describe : describe.skip)(
	'uWS adapter: a stream body with a known length (contentLength)',
	function () {
		let server;
		const socketPath = path.join(os.tmpdir(), `uws-sized-test-${process.pid}.sock`);
		const large = Buffer.alloc(4 * 1024 * 1024, 7);
		const slices = (buffer, size) => {
			const out = [];
			for (let offset = 0; offset < buffer.length; offset += size) out.push(buffer.subarray(offset, offset + size));
			return out;
		};

		before(async () => {
			if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
			server = await createUwsServer({
				socketPath,
				handler: (request) => {
					switch (request.pathname) {
						case '/whole':
							return { status: 200, body: chunkStream(slices(large, 64 * 1024)), contentLength: large.length };
						case '/short':
							return { status: 200, body: chunkStream([Buffer.from('abc')]), contentLength: 10 };
						case '/long':
							return { status: 200, body: chunkStream([Buffer.from('abc'), Buffer.from('def')]), contentLength: 4 };
						case '/trailing': {
							// the declared length is reached exactly, then the source sends more and fails
							let started = false;
							return {
								status: 200,
								body: new Readable({
									read() {
										if (started) return;
										started = true;
										this.push(Buffer.from('abcd'));
										setImmediate(() => {
											this.push(Buffer.from('ef'));
											this.destroy(new Error('late failure'));
										});
									},
								}),
								contentLength: 4,
							};
						}
					}
				},
			});
		});

		after(() => {
			server?.close();
			fs.rmSync(socketPath, { force: true });
		});

		/** Everything the server sent until it closed the connection, read slowly enough to back it up. */
		function exchange(pathName, { slow = false } = {}) {
			return new Promise((resolve, reject) => {
				const socket = net.connect(socketPath, () =>
					socket.write(`GET ${pathName} HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n`)
				);
				const chunks = [];
				socket.on('data', (chunk) => {
					chunks.push(chunk);
					if (slow && chunks.length % 8 === 0) {
						socket.pause();
						setTimeout(() => socket.resume(), 5);
					}
				});
				socket.on('close', () => {
					const reply = Buffer.concat(chunks);
					const headEnd = reply.indexOf('\r\n\r\n');
					resolve({ head: reply.toString('latin1', 0, headEnd), body: reply.subarray(headEnd + 4) });
				});
				socket.on('error', reject);
			});
		}

		it('sends it with that Content-Length, under backpressure, byte for byte', async () => {
			const { head, body } = await exchange('/whole', { slow: true });
			assert.match(head, new RegExp(`\\r\\ncontent-length: ${large.length}`, 'i'));
			assert.doesNotMatch(head, /transfer-encoding/i);
			assert.ok(body.equals(large), `received ${body.length} of ${large.length} bytes`);
		});

		it('closes the connection short of the declared length when the source ends early', async () => {
			const { head, body } = await exchange('/short');
			assert.match(head, /\r\ncontent-length: 10/i);
			assert.strictEqual(body.toString(), 'abc');
		});

		it('completes the response at the declared length, whatever the source does after it', async () => {
			const { head, body } = await exchange('/trailing');
			assert.match(head, /\r\ncontent-length: 4/i);
			assert.strictEqual(body.toString(), 'abcd');
			assert.match((await exchange('/short')).head, /^HTTP\/1\.1 200/);
		});

		it('closes the connection rather than send past the declared length', async () => {
			const { head, body } = await exchange('/long');
			assert.match(head, /\r\ncontent-length: 4/i);
			assert.ok(body.length < 4, `sent ${body.length} bytes`);
		});

		it('stays in flight for a drain until the socket takes the last byte of a final chunk it could not take at once', async () => {
			const drainPath = path.join(os.tmpdir(), `uws-sized-drain-${process.pid}.sock`);
			fs.rmSync(drainPath, { force: true });
			// one chunk that is the whole body, so its first tryEnd is the final one and comes up short
			const drainServer = await createUwsServer({
				socketPath: drainPath,
				handler: () => ({ status: 200, body: chunkStream([large]), contentLength: large.length }),
			});
			const socket = net.connect(drainPath, () => socket.write('GET / HTTP/1.1\r\nHost: h\r\n\r\n'));
			const chunks = [];
			let received = 0;
			try {
				await new Promise((resolve, reject) => {
					socket.once('data', (chunk) => {
						chunks.push(chunk);
						received += chunk.length;
						socket.pause();
						resolve();
					});
					socket.on('error', reject);
				});
				let drained = false;
				drainServer.drain(() => (drained = true));
				// a non-event: the client is not reading, so the response cannot have finished
				await new Promise((resolve) => setTimeout(resolve, 200));
				assert.strictEqual(drained, false, 'drained with the response still unsent');
				socket.on('data', (chunk) => {
					chunks.push(chunk);
					received += chunk.length;
				});
				socket.resume();
				const body = () => {
					const reply = Buffer.concat(chunks);
					return reply.subarray(reply.indexOf('\r\n\r\n') + 4);
				};
				await waitFor(() => drained && body().length >= large.length, 10000);
				assert.ok(body().equals(large), `received ${received} bytes`);
			} finally {
				socket.destroy();
				drainServer.close();
				fs.rmSync(drainPath, { force: true });
			}
		});

		it('keeps holding an upload whose reader stalls while the final chunk waits for the socket', async () => {
			const duplexPath = path.join(os.tmpdir(), `uws-sized-duplex-${process.pid}.sock`);
			fs.rmSync(duplexPath, { force: true });
			let requestBody;
			let consumed = 0;
			let releaseReader;
			const readerReleased = new Promise((resolve) => (releaseReader = resolve));
			// the whole response is one chunk, so its first tryEnd is the final one; the client does not read it
			const duplexServer = await createUwsServer({
				socketPath: duplexPath,
				handler: (request) => {
					requestBody = request.body;
					requestBody.once('data', async (chunk) => {
						consumed += chunk.length;
						requestBody.pause();
						await readerReleased;
						requestBody.on('data', (more) => (consumed += more.length));
						requestBody.resume();
					});
					return { status: 200, body: chunkStream([large]), contentLength: large.length };
				},
			});
			const uploadSize = 32 * 1024 * 1024;
			const piece = Buffer.alloc(64 * 1024, 3);
			let sent = 0;
			const socket = net.connect(duplexPath);
			const writeUpload = () => {
				while (sent < uploadSize) {
					sent += piece.length;
					if (!socket.write(piece)) return socket.once('drain', writeUpload);
				}
			};
			try {
				await once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
				socket.write(`PUT / HTTP/1.1\r\nHost: h\r\nContent-Length: ${uploadSize}\r\n\r\n`);
				writeUpload();
				await waitFor(() => requestBody?.readableDidRead, 5000);
				// a non-event: with the reader stalled, the server must stop reading instead of buffering the upload
				await new Promise((resolve) => setTimeout(resolve, 500));
				assert.ok(sent < uploadSize, 'the client sent the whole upload with the reader stalled');
				assert.ok(
					requestBody.readableLength <= 2 * 1024 * 1024,
					`buffered ${requestBody.readableLength} bytes ahead of a stalled reader`
				);
				const chunks = [];
				socket.on('data', (chunk) => chunks.push(chunk));
				releaseReader();
				const responseBody = () => {
					const reply = Buffer.concat(chunks);
					const headEnd = reply.indexOf('\r\n\r\n');
					return headEnd === -1 ? Buffer.alloc(0) : reply.subarray(headEnd + 4);
				};
				await waitFor(() => responseBody().length >= large.length && consumed === uploadSize, 20000);
				assert.ok(responseBody().equals(large));
			} finally {
				socket.destroy();
				duplexServer.close();
				fs.rmSync(duplexPath, { force: true });
			}
		});
	}
);
