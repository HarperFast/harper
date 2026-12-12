import { listen, rawRequest, uws, waitFor } from './helpers.mts';
import assert from 'node:assert';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

describe('HTTP', () => {
	const app = uws.App();
	let port: number;
	let listenSocket: uws.ListenSocket;
	const seen: Record<string, any> = {};
	let staleResponse: uws.HttpResponse;
	let staleRequest: uws.HttpRequest;
	let slowAborted = 0;
	let slowAccessError: string | undefined;
	let slowResponse: uws.HttpResponse;

	app.get('/headers', (res, req) => {
		const headers: [string, string][] = [];
		req.forEach((key, value) => headers.push([key, value]));
		Object.assign(seen, {
			headers,
			// Before getMethod, which lowercases the method in place.
			caseSensitiveMethod: req.getCaseSensitiveMethod(),
			method: req.getMethod(),
			url: req.getUrl(),
			query: req.getQuery(),
			queryKey: req.getQuery('b'),
			host: req.getHeader('host'),
			missing: req.getHeader('x-missing'),
		});
		staleRequest = req;
		staleResponse = res;
		res.cork(() => res.writeStatus('200 OK').writeHeader('X-A', '1').end('hi'));
	});
	app.get('/params/:first/:second', (res, req) => {
		res.end([0, 1, 'second', 2, 'third', -1, 1.5].map((key) => String(req.getParameter(key))).join(','));
	});
	app.get('/utf8-header', (res, req) => {
		let fromForEach = '';
		req.forEach((key, value) => {
			if (key === 'x-name') {
				fromForEach = value;
			}
		});
		res.end(JSON.stringify([req.getHeader('x-name'), fromForEach]));
	});
	app.get('/slow', (res) => {
		res.onAborted(() => {
			slowAborted++;
			try {
				res.writeStatus('200 OK');
			} catch (error) {
				slowAccessError = (error as Error).message;
			}
		});
		slowResponse = res;
	});
	let firstResponse: uws.HttpResponse | undefined;
	let heldResponse: uws.HttpResponse | undefined;
	let heldAborted = false;
	app.get('/first', (res) => {
		firstResponse = res;
		res.end('first');
	});
	app.get('/held', (res) => {
		res.onAborted(() => {
			heldAborted = true;
		});
		heldResponse = res;
	});
	app.get('/close', (res) => {
		const timer = setTimeout(() => res.close(), 10);
		res.onAborted(() => {
			clearTimeout(timer);
			seen.closeAborted = true;
		});
	});
	app.get('/stream', (res) => {
		const total = 32 * 1024 * 1024;
		const chunk = Buffer.alloc(256 * 1024, 97);
		let sent = 0;
		let backpressured = 0;
		res.onAborted(() => {
			seen.streamAborted = true;
		});
		const pump = () => {
			while (sent < total) {
				let ok = false;
				res.cork(() => {
					ok = res.write(chunk);
				});
				sent += chunk.length;
				if (!ok) {
					backpressured++;
					res.onWritable(() => {
						pump();
						return true;
					});
					return;
				}
			}
			res.cork(() => res.end());
			seen.streamBackpressured = backpressured;
		};
		pump();
	});
	app.any('/echo', (res, req) => {
		const chunks: Buffer[] = [];
		const method = req.getMethod();
		res.onAborted(() => {});
		res.onData((chunk, isLast) => {
			chunks.push(Buffer.from(new Uint8Array(chunk)));
			if (isLast) {
				const body = Buffer.concat(chunks);
				res.cork(() => res.writeStatus('200 OK').end(`${method}:${body.length}:${body.subarray(0, 5).toString()}`));
			}
		});
	});
	app.post('/transfer', (res) => {
		const kept: ArrayBuffer[] = [];
		(seen.transferred ??= []).push(kept);
		res.onAborted(() => {});
		res.onData((chunk, isLast) => {
			// ES2024's transfer(), which the ES2023 library this package targets does not declare.
			kept.push((chunk as ArrayBuffer & { transfer(): ArrayBuffer }).transfer());
			if (isLast) {
				res.end('kept');
			}
		});
	});
	app.get('/bytes', (res) => {
		res.writeHeader('Content-Type', new TextEncoder().encode('text/plain'));
		res.end(new Uint8Array([111, 107]).buffer);
	});
	app.get('/wide-bytes', (res) => {
		// Each view's bytes, not its element count: 2 + 4 (+ 4 as Float16Array) + 8 bytes.
		const Float16 = (globalThis as { Float16Array?: new (buffer: ArrayBuffer) => ArrayBufferView }).Float16Array;
		res.cork(() => {
			res.write(new Uint16Array([0x6261]));
			res.write(new Float32Array(new Uint8Array([99, 100, 101, 102]).buffer));
			if (Float16) {
				try {
					res.write(new Float16(new Uint8Array([111, 112, 113, 114]).buffer));
					seen.float16 = 'sent';
				} catch (error) {
					seen.float16 = (error as Error).message;
				}
			}
			res.end(new BigUint64Array(new Uint8Array([103, 104, 105, 106, 107, 108, 109, 110]).buffer));
		});
	});
	app.get('/invalid-arguments', (res) => {
		const errors: string[] = [];
		const attempt = (call: () => unknown) => {
			try {
				call();
				errors.push('accepted');
			} catch (error) {
				errors.push(`${(error as Error).name}: ${(error as Error).message}`);
			}
		};
		attempt(() => res.onData(undefined as unknown as () => void));
		attempt(() => res.cork(undefined as unknown as () => void));
		attempt(() => res.onAborted('later' as unknown as () => void));
		attempt(() => res.onWritable({} as unknown as () => boolean));
		attempt(() => res.tryEnd('a', Number.NaN));
		attempt(() => res.tryEnd('abcd', 3));
		attempt(() => res.tryEnd('', 3));
		attempt(() => res.endWithoutBody(-1));
		attempt(() => res.endWithoutBody(1.5));
		for (const handle of [res.handle + 0.5, 2 ** 64, Number.POSITIVE_INFINITY, Number.NaN]) {
			attempt(() => new uws.HttpResponse(handle).writeStatus('500 Hijacked'));
		}
		seen.invalidArguments = errors;
		res.end('still live');
	});
	app.get('/partial', (res) => {
		const errors: string[] = [];
		res.tryEnd('a', 3);
		for (const finish of [
			() => res.end('bc'),
			() => res.end(),
			() => res.endWithoutBody(),
			() => res.write('bc'),
			() => res.writeHeader('x', 'y'),
			() => res.respond('200 OK', 'bc'),
			() => res.respondHeaders('200 OK', [], 'bc'),
			() => res.tryEnd('b', 2),
			() => res.tryEnd('', 3),
			() => res.tryEnd('bcd', 3),
		]) {
			try {
				finish();
			} catch (error) {
				errors.push((error as Error).message);
			}
		}
		seen.partial = { errors, finished: [res.tryEnd('b', 3), res.tryEnd('c', 3)] };
	});
	const closeFlags: Record<string, unknown> = { zero: 0, empty: '', one: 1, text: 'yes' };
	app.get('/close-flag', (res, req) => {
		res.end('flag', closeFlags[req.getQuery()!] as boolean);
	});
	app.get('/no-body', (res) => {
		res.endWithoutBody(5);
	});
	app.get('/partial-zero', (res) => {
		res.tryEnd('a', 3);
		seen.partialZero = res.tryEnd('bc', 0);
	});
	app.get('/try-end', (res) => {
		const [ok, done] = res.tryEnd('whole', 5);
		seen.tryEnd = [ok, done];
	});
	app.get('/remote', (res) => {
		res.end(Buffer.from(res.getRemoteAddress()).toString('hex'));
	});
	const wideCharacters = ['é', '€', '😀'];
	app.get('/utf8', (res, req) => {
		res.end('a'.repeat(Number(req.getQuery('pad'))) + wideCharacters[Number(req.getQuery('character'))]);
	});
	app.get('/request-scope', async (res, req) => {
		res.onAborted(() => {});
		const thrown: string[] = [];
		const attempt = (label: string, request: uws.HttpRequest) => {
			try {
				thrown.push(`${label}:${request.getUrl()}`);
			} catch {
				thrown.push(label);
			}
		};
		attempt('stale', staleRequest);
		process.nextTick(() => attempt('tick', req));
		await Promise.resolve();
		attempt('await', req);
		res.cork(() => res.end(thrown.join(',')));
	});
	app.get('/async', async (res) => {
		res.onAborted(() => {});
		await Promise.resolve();
		res.cork(() => res.end('async'));
	});

	const verbs = ['get', 'post', 'options', 'del', 'patch', 'put', 'head', 'connect', 'trace'] as const;
	for (const verb of verbs) {
		app[verb]('/verb', (res) => res.cork(() => res.writeHeader('X-Verb', verb).end()));
	}
	app.any('/verb', (res) => res.cork(() => res.writeHeader('X-Verb', 'any').end()));

	before(async () => {
		({ port, socket: listenSocket } = await listen(app));
	});
	after(() => {
		uws.us_listen_socket_close(listenSocket);
		app.close();
	});

	it('dispatches each method to the handler registered for it, and others to any', async () => {
		for (const [method, verb] of [
			['GET', 'get'],
			['POST', 'post'],
			['OPTIONS', 'options'],
			['DELETE', 'del'],
			['PATCH', 'patch'],
			['PUT', 'put'],
			['HEAD', 'head'],
			['CONNECT', 'connect'],
			['TRACE', 'trace'],
			['PROPFIND', 'any'],
		]) {
			const reply = await rawRequest(port, `${method} /verb HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n`, {
				until: /\r\n\r\n/,
			});
			assert.match(reply, new RegExp(`\\r\\nX-Verb: ${verb}\\r\\n`, 'i'), method);
		}
	});

	it('exposes request accessors and keeps repeated headers', async () => {
		const reply = await rawRequest(
			port,
			`GET /headers?a=1&b=two HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: x=1\r\nCookie: y=2\r\nX-Mixed-Case: V\r\n\r\n`,
			{ until: /\r\n\r\nhi$/ }
		);
		assert.match(reply, /^HTTP\/1.1 200 OK/);
		assert.match(reply, /X-A: 1/);
		assert.strictEqual(seen.method, 'get');
		assert.strictEqual(seen.caseSensitiveMethod, 'GET');
		assert.strictEqual(seen.url, '/headers');
		assert.strictEqual(seen.query, 'a=1&b=two');
		assert.strictEqual(seen.queryKey, 'two');
		assert.strictEqual(seen.host, `127.0.0.1:${port}`);
		assert.strictEqual(seen.missing, '');
		const cookies = seen.headers.filter(([key]: [string]) => key === 'cookie').map(([, value]: string[]) => value);
		assert.deepStrictEqual(cookies, ['x=1', 'y=2']);
		assert(seen.headers.some(([key, value]: string[]) => key === 'x-mixed-case' && value === 'V'));
	});

	it('reports no query as undefined', async () => {
		await (await fetch(`http://127.0.0.1:${port}/headers`)).text();
		assert.strictEqual(seen.query, undefined);
	});

	it('reads route parameters by index and by name, and absent ones as undefined', async () => {
		const response = await fetch(`http://127.0.0.1:${port}/params/one/two`);
		assert.strictEqual(await response.text(), 'one,two,two,undefined,undefined,undefined,undefined');
	});

	it('decodes a header value as UTF-8 in getHeader and forEach alike', async () => {
		// rawRequest sends its text as UTF-8. Where char is signed, uWebSockets trims bytes over 0x7f
		// from either end of a value as whitespace, so the value starts and ends in ASCII.
		const reply = await rawRequest(port, 'GET /utf8-header HTTP/1.1\r\nHost: x\r\nX-Name: Zoë €!\r\n\r\n', {
			until: /\]$/,
		});
		assert.deepStrictEqual(JSON.parse(reply.slice(reply.indexOf('\r\n\r\n') + 4)), ['Zoë €!', 'Zoë €!']);
	});

	it('throws on a request or response used after it completed', () => {
		assert.throws(() => staleResponse.writeStatus('200 OK'));
		assert.throws(() => staleRequest.getUrl(), /must not be accessed/);
	});

	it('rejects a request used after its handler returned, even during a later request', async () => {
		await (await fetch(`http://127.0.0.1:${port}/headers`)).text();
		const response = await fetch(`http://127.0.0.1:${port}/request-scope`);
		assert.strictEqual(await response.text(), 'stale,tick,await');
	});

	it('fires onAborted once on client disconnect, with the response unusable inside it', async () => {
		await rawRequest(port, 'GET /slow HTTP/1.1\r\nHost: x\r\n\r\n', { holdMs: 50 });
		await waitFor(() => slowAborted === 1);
		assert.match(String(slowAccessError), /must not be accessed|Invalid access/);
		assert.throws(() => slowResponse.end('late'));
	});

	it('keeps a later response on the same slot intact when a stale one is misused', async () => {
		await (await fetch(`http://127.0.0.1:${port}/first`)).text();
		const held = rawRequest(port, 'GET /held HTTP/1.1\r\nHost: x\r\n\r\n', { holdMs: 200 });
		await waitFor(() => heldResponse !== undefined);
		assert.strictEqual(heldResponse!.handle % 2 ** 24, firstResponse!.handle % 2 ** 24);
		assert.throws(() => firstResponse!.upgrade({}, 'key', '', '', {}), /must not be accessed/);
		assert.throws(() => firstResponse!.onAborted(() => {}), /must not be accessed/);
		assert.throws(() => firstResponse!.onWritable(() => true), /must not be accessed/);
		await held;
		await waitFor(() => heldAborted);
	});

	it('fires onAborted for res.close()', async () => {
		const socket = connect(port, '127.0.0.1', () => socket.write('GET /close HTTP/1.1\r\nHost: x\r\n\r\n'));
		socket.on('error', () => {});
		try {
			// The server must be the one to close: a client giving up would fire onAborted as well.
			await once(socket, 'close', { signal: AbortSignal.timeout(5000) });
			await waitFor(() => seen.closeAborted === true);
		} finally {
			socket.destroy();
		}
	});

	it('lets an onData callback keep a chunk it transfers', async () => {
		const first = 'first body '.repeat(8);
		for (const body of [first, 'Z'.repeat(first.length), 'Y'.repeat(4096)]) {
			const response = await fetch(`http://127.0.0.1:${port}/transfer`, { method: 'POST', body });
			assert.strictEqual(await response.text(), 'kept');
		}
		const kept = (seen.transferred[0] as ArrayBuffer[]).map((chunk) => Buffer.from(chunk));
		assert.strictEqual(Buffer.concat(kept).toString(), first);
	});

	it('streams request bodies through onData: small, large and chunked', async () => {
		let response = await fetch(`http://127.0.0.1:${port}/echo`, {
			method: 'POST',
			body: 'hello world',
		});
		assert.strictEqual(await response.text(), 'post:11:hello');
		response = await fetch(`http://127.0.0.1:${port}/echo`, {
			method: 'PUT',
			body: Buffer.alloc(5 * 1024 * 1024, 98),
		});
		assert.strictEqual(await response.text(), 'put:5242880:bbbbb');
		const chunked = await rawRequest(
			port,
			'QUERY /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n',
			{ until: /query:5:abcde/ }
		);
		assert.match(chunked, /query:5:abcde/);
	});

	it('streams a 32 MB response under backpressure through onWritable', async () => {
		const response = await fetch(`http://127.0.0.1:${port}/stream`);
		const reader = response.body!.getReader();
		let received = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			received += value.length;
			if (received < 4 * 1024 * 1024) {
				// Read slowly at first so the server's writes back up.
				await new Promise((resolve) => setTimeout(resolve, 1));
			}
		}
		assert.strictEqual(received, 32 * 1024 * 1024);
		assert(seen.streamBackpressured > 0, 'expected backpressure');
	});

	it('accepts typed arrays and ArrayBuffers as header values and bodies', async () => {
		const response = await fetch(`http://127.0.0.1:${port}/bytes`);
		assert.strictEqual(response.headers.get('content-type'), 'text/plain');
		assert.strictEqual(await response.text(), 'ok');
	});

	it('ends without a body, reporting a content length', async () => {
		const reply = await rawRequest(port, 'GET /no-body HTTP/1.1\r\nHost: x\r\n\r\n', {
			until: /\r\n\r\n/,
		});
		assert.match(reply, /^HTTP\/1.1 200 OK/);
		assert.match(reply, /Content-Length: 5/i);
	});

	it('sends a typed array by its byte length', async () => {
		const response = await fetch(`http://127.0.0.1:${port}/wide-bytes`);
		const body = await response.text();
		// Node-API reports a Float16Array's type from 24.13.1 and 25.5.0; earlier, the binding refuses one.
		const [major, minor, patch] = process.versions.node.split('.').map(Number);
		const reported =
			major > 25 || (major === 25 && minor >= 5) || (major === 24 && (minor > 13 || (minor === 13 && patch >= 1)));
		if (typeof globalThis.Float16Array !== 'function') {
			assert.strictEqual(seen.float16, undefined);
			assert.strictEqual(body, 'abcdefghijklmn');
		} else if (reported) {
			assert.strictEqual(seen.float16, 'sent');
			assert.strictEqual(body, 'abcdefopqrghijklmn');
		} else {
			assert.strictEqual(seen.float16, 'Unsupported typed array type');
			assert.strictEqual(body, 'abcdefghijklmn');
		}
	});

	it('rejects invalid callbacks and numbers without retiring the response', async () => {
		const response = await fetch(`http://127.0.0.1:${port}/invalid-arguments`);
		assert.strictEqual(await response.text(), 'still live');
		assert.deepStrictEqual(seen.invalidArguments, [
			'TypeError: onData requires a function',
			'TypeError: cork requires a function',
			'TypeError: onAborted requires a function',
			'TypeError: onWritable requires a function',
			'RangeError: totalSize must be an integer from 0 to 9007199254740991',
			'Error: tryEnd was given more bytes than totalSize',
			'Error: tryEnd needs data; end a bodyless response with endWithoutBody(totalSize)',
			'RangeError: reportedContentLength must be an integer from 0 to 9007199254740991',
			'RangeError: reportedContentLength must be an integer from 0 to 9007199254740991',
			...Array(4).fill(
				'Error: uWS.HttpResponse must not be accessed after uWS.HttpResponse.onAborted callback, or after a successful response.'
			),
		]);
	});

	it('holds a short tryEnd to the total it sent, until tryEnd reaches it', async () => {
		const response = await fetch(`http://127.0.0.1:${port}/partial`);
		assert.strictEqual(await response.text(), 'abc');
		const other = 'A response that tryEnd left short must be finished with tryEnd';
		const tryEnd = 'tryEnd must finish a short response with the totalSize it first gave';
		assert.deepStrictEqual(seen.partial, {
			errors: [...Array(7).fill(other), tryEnd, tryEnd, tryEnd],
			finished: [
				[true, false],
				[true, true],
			],
		});
	});

	it('closes the connection after end only for a truthy closeConnection', async () => {
		for (const [flag, closes] of [
			['zero', false],
			['empty', false],
			['one', true],
			['text', true],
		] as const) {
			const response = await rawRequest(port, `GET /close-flag?${flag} HTTP/1.1\r\nHost: x\r\n\r\n`, {
				until: /flag$/,
			});
			assert.strictEqual(/\r\nConnection: close\r\n/i.test(response), closes, flag);
		}
	});

	it('reads a zero tryEnd total as the one a short response sent', async () => {
		const response = await fetch(`http://127.0.0.1:${port}/partial-zero`);
		assert.strictEqual(await response.text(), 'abc');
		assert.deepStrictEqual(seen.partialZero, [true, true]);
	});

	it('completes a whole body with tryEnd', async () => {
		const response = await fetch(`http://127.0.0.1:${port}/try-end`);
		assert.strictEqual(await response.text(), 'whole');
		assert.deepStrictEqual(seen.tryEnd, [true, true]);
	});

	it('sends a string whole when a multibyte character crosses the scratch buffer end', async () => {
		for (let character = 0; character < wideCharacters.length; character++) {
			for (let pad = 65524; pad <= 65536; pad++) {
				const response = await fetch(`http://127.0.0.1:${port}/utf8?pad=${pad}&character=${character}`);
				const body = Buffer.from(await response.arrayBuffer()).toString();
				assert.strictEqual(body, 'a'.repeat(pad) + wideCharacters[character], `pad ${pad}`);
			}
		}
	});

	it('returns the remote address as bytes', async () => {
		const response = await fetch(`http://127.0.0.1:${port}/remote`);
		const hex = await response.text();
		// IPv4 loopback, possibly IPv4-mapped IPv6.
		assert.match(hex, /7f000001$/);
	});

	// Node's client connects to a named pipe on Windows, while uSockets listens on AF_UNIX.
	it('reports an empty remote address on a Unix socket', { skip: process.platform === 'win32' }, async () => {
		const path = join(tmpdir(), `uws-${process.pid}.sock`);
		const unixApp = uws.App().get('/remote', (res) => {
			res.end(String(res.getRemoteAddress().byteLength));
		});
		const socket = await new Promise<uws.ListenSocket | false>((resolve) => unixApp.listen_unix(resolve, path));
		assert(socket);
		try {
			const reply = await new Promise<string>((resolve, reject) => {
				const client = connect(path, () =>
					client.write('GET /remote HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
				);
				let data = '';
				client.on('data', (chunk) => (data += chunk));
				client.on('end', () => resolve(data));
				client.on('error', reject);
			});
			assert.match(reply, /\r\n\r\n0$/);
		} finally {
			unixApp.close();
			rmSync(path, { force: true });
		}
	});

	it('drains microtasks after a handler, so an async handler can respond', async () => {
		const response = await fetch(`http://127.0.0.1:${port}/async`);
		assert.strictEqual(await response.text(), 'async');
	});

	it('reports an error thrown by a handler as an uncaught exception', async () => {
		let caught: Error | undefined;
		// A capture callback replaces the uncaughtException event, which the test runner also handles.
		process.setUncaughtExceptionCaptureCallback((error) => {
			caught = error as Error;
		});
		try {
			app.get('/throw', (res) => {
				res.onAborted(() => {});
				throw new Error('boom');
			});
			await rawRequest(port, 'GET /throw HTTP/1.1\r\nHost: x\r\n\r\n', { holdMs: 100 });
			await waitFor(() => caught !== undefined);
			assert.strictEqual(caught?.message, 'boom');
		} finally {
			process.setUncaughtExceptionCaptureCallback(null);
		}
	});

	it('reports handler errors to process listeners, closes the response a handler failed, and keeps serving', async () => {
		const fixture = fileURLToPath(new URL('fixtures/uncaught-handler.mts', import.meta.url));
		const { stdout } = await promisify(execFile)(process.execPath, ['--conditions=uws-checkout', fixture], {
			timeout: 30_000,
		});
		assert.strictEqual(
			stdout.trim(),
			'boom,batch,upgrade,later,async,upgrade later,getter,subscribe,inert,ended,writable,data ' +
				'closed,closed,closed,closed,closed,closed,closed,closed,closed,answered,answered,closed then ok'
		);
	});

	it('refuses TLS options, since TLS is not built', () => {
		assert.throws(() => uws.App({ key_file_name: 'key.pem', cert_file_name: 'cert.pem' }), /without TLS/);
	});

	it('closes a listen socket once, then ignores it or rejects it', async () => {
		const other = uws.App();
		const { socket } = await listen(other);
		uws.us_listen_socket_close(socket);
		uws.us_listen_socket_close(socket);
		// uSockets frees a closed listen socket on the next loop iteration.
		await new Promise((resolve) => setImmediate(resolve));
		uws.us_listen_socket_close(socket);
		assert.throws(() => uws.us_socket_local_port(socket), /closed/);
		other.close();
	});

	it('forgets the listen sockets of an app that closes', async () => {
		const other = uws.App();
		const { socket } = await listen(other);
		other.close();
		await new Promise((resolve) => setImmediate(resolve));
		uws.us_listen_socket_close(socket);
		assert.throws(() => uws.us_socket_local_port(socket), /closed/);
	});

	it('rejects a value that is not a listen socket', () => {
		for (const value of [{}, false, undefined, 1]) {
			assert.throws(() => uws.us_listen_socket_close(value as uws.ListenSocket), TypeError);
			assert.throws(() => uws.us_socket_local_port(value as uws.ListenSocket), TypeError);
		}
	});
});
