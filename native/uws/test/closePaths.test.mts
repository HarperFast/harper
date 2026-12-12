import { listen, tryEndBackedUp, uws, waitFor } from './helpers.mts';
import assert from 'node:assert';
import { once } from 'node:events';
import { connect, type Socket } from 'node:net';
import { after, before, describe, it } from 'node:test';

const routedRequest = 'GET /routed HTTP/1.1\r\nHost: x\r\n\r\n';
const upgradeHeaders = (connection: string) =>
	`Upgrade: websocket\r\nConnection: ${connection}\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n`;

/** Writes each part, pausing between them, and resolves with what arrived once the server closes. */
function exchange(port: number, parts: string[], gapMs = 50): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, '127.0.0.1', async () => {
			for (const [index, part] of parts.entries()) {
				if (index) {
					await new Promise((resolve) => setTimeout(resolve, gapMs));
				}
				socket.write(part);
			}
		});
		let data = '';
		// Shorter than the receive deadline, so a server that closes only when that deadline passes fails.
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error('the server did not close the connection within 5 seconds'));
		}, 5_000);
		socket.on('data', (chunk) => (data += chunk));
		// Closing with unread input can reset the connection.
		socket.on('error', () => {});
		socket.on('close', () => {
			clearTimeout(timer);
			resolve(data);
		});
	});
}

// Each case closes or upgrades a connection from inside a callback uWebSockets is still dispatching, with
// input or output queued behind it. scripts/asanTest.sh, which CI runs, fails any read of the state that
// destroyed.
describe('closing a connection inside its own callback', () => {
	const app = uws.App();
	let port: number;
	let listenSocket: uws.ListenSocket;
	const chunks: Record<string, number> = {};
	const closed: Record<string, number> = {};
	const opened: Record<string, number> = {};
	const seen: Record<string, unknown> = {};
	let routed = 0;
	let framed = 0;
	let trailerBodies = 0;
	let parked: uws.HttpResponse | undefined;
	let pausedUpload: uws.HttpResponse | undefined;
	let pausedOnData: uws.HttpResponse | undefined;
	let parkedUpgrade: (() => void) | undefined;
	const big = Buffer.alloc(64 * 1024 * 1024, 'a');

	app.post('/close-on-data', (res, req) => {
		const key = req.getHeader('x-key');
		chunks[key] = 0;
		res.onAborted(() => {});
		res.onData(() => {
			chunks[key]++;
			res.close();
		});
	});
	app.get('/routed', (res) => {
		routed++;
		res.end('routed');
	});
	app.get('/ok', (res) => res.end('ok'));
	app.post('/transfer-encoding', (res, req) => {
		const value = req.getHeader('transfer-encoding');
		res.onAborted(() => {});
		res.onData((_chunk, last) => last && res.end(value));
	});
	app.post('/framing', (res) => {
		framed++;
		res.end('framed');
	});
	app.post('/trailer', (res) => {
		res.onAborted(() => {});
		res.onData((_chunk, last) => {
			if (last) {
				trailerBodies++;
				res.end('done');
			}
		});
	});
	app.post('/echo', (res) => {
		let body = '';
		res.onAborted(() => {});
		res.onData((chunk, last) => {
			body += Buffer.from(chunk).toString();
			if (last) {
				res.end(body);
			}
		});
	});
	app.get('/try-end-close', (res) => {
		res.onAborted(() => {});
		setTimeout(() => (seen.tryEnd = res.tryEnd('done', 4)), 5);
	});
	app.get('/cork-close', (res) => {
		res.onAborted(() => (seen.corkAborted = true));
		setTimeout(() =>
			res.cork(() => {
				res.writeStatus('200 OK').write('partial');
				res.close();
			})
		);
	});
	app.get('/parked', (res) => {
		res.onAborted(() => {
			parked = undefined;
			seen.parkedAborted = true;
		});
		const first = tryEndBackedUp(res, big);
		seen.parkedFirst = first;
		if (first[1]) {
			return;
		}
		seen.parkedWritable = 0;
		res.onWritable((offset) => {
			seen.parkedWritable = (seen.parkedWritable as number) + 1;
			return res.tryEnd(big.subarray(offset), big.length)[0];
		});
		res.pause();
		parked = res;
	});
	app.get('/finish-parked-upgrade', (res) => {
		const upgrade = parkedUpgrade;
		parkedUpgrade = undefined;
		upgrade?.();
		res.end('finished');
	});
	app.post('/pause-on-data', (res) => {
		res.onAborted(() => (pausedOnData = undefined));
		let bytes = 0;
		res.onData((chunk, last) => {
			bytes += chunk.byteLength;
			if (pausedOnData !== undefined) {
				seen.readWhilePaused = ((seen.readWhilePaused as number) ?? 0) + 1;
			} else if (chunk.byteLength === 512 * 1024) {
				// uSockets reads again at once after a read that fills its receive buffer, unless paused.
				pausedOnData = res;
				res.pause();
			}
			if (last) {
				res.end(String(bytes));
			}
		});
	});
	app.post('/paused-upload', (res) => {
		res.onAborted(() => (pausedUpload = undefined));
		res.onData((chunk, last) => {
			seen.uploadBytes = ((seen.uploadBytes as number) ?? 0) + chunk.byteLength;
			if (last) {
				res.end();
			}
		});
		res.pause();
		seen.uploadWrite = res.write(big);
		pausedUpload = res;
	});
	app.get('/pause-resume', (res) => {
		res.pause();
		res.resume();
		res.end('ok');
	});
	for (const [pattern, behavior] of [
		['/open-close', { open: (ws: uws.WebSocket<unknown>) => (ws.send('hello'), ws.close()) }],
		['/message-close', { message: (ws: uws.WebSocket<unknown>) => (ws.send('echo'), ws.close()) }],
		[
			'/corked-upgrade-close',
			{
				upgrade(res: uws.HttpResponse, req: uws.HttpRequest, context: uws.UpgradeContext) {
					const key = req.getHeader('sec-websocket-key');
					res.onAborted(() => {});
					setTimeout(() => res.cork(() => res.upgrade({}, key, '', '', context)), 5);
				},
				open: (ws: uws.WebSocket<unknown>) => (ws.send('hello'), ws.close()),
			},
		],
		[
			'/data-upgrade',
			{
				upgrade(res: uws.HttpResponse, req: uws.HttpRequest, context: uws.UpgradeContext) {
					const key = req.getHeader('sec-websocket-key');
					res.onAborted(() => {});
					res.onData((_chunk, last) => last && res.upgrade({}, key, '', '', context));
				},
				message: (ws: uws.WebSocket<unknown>, message: ArrayBuffer) => ws.send(message),
			},
		],
		[
			'/parked-upgrade',
			{
				upgrade(res: uws.HttpResponse, req: uws.HttpRequest, context: uws.UpgradeContext) {
					const key = req.getHeader('sec-websocket-key');
					res.onAborted(() => (parkedUpgrade = undefined));
					parkedUpgrade = () => res.upgrade({}, key, '', '', context);
				},
				message: (ws: uws.WebSocket<unknown>, message: ArrayBuffer) => ws.send(message),
			},
		],
		[
			'/late-upgrade',
			{
				upgrade(res: uws.HttpResponse, req: uws.HttpRequest, context: uws.UpgradeContext) {
					const key = req.getHeader('sec-websocket-key');
					res.onAborted(() => {});
					setTimeout(() => res.upgrade({}, key, '', '', context), 5);
				},
			},
		],
	] as const) {
		closed[pattern] = 0;
		opened[pattern] = 0;
		app.ws(pattern, {
			...behavior,
			open(ws) {
				opened[pattern]++;
				(behavior as { open?: (ws: uws.WebSocket<unknown>) => void }).open?.(ws);
			},
			close() {
				closed[pattern]++;
			},
		});
	}

	before(async () => {
		({ port, socket: listenSocket } = await listen(app));
	});
	after(() => uws.us_listen_socket_close(listenSocket));

	const stillServes = async () => assert.strictEqual(await (await fetch(`http://127.0.0.1:${port}/ok`)).text(), 'ok');
	const post = (key: string, framing: string, body: string) =>
		`POST /close-on-data HTTP/1.1\r\nHost: x\r\nX-Key: ${key}\r\n${framing}\r\n${body}`;
	const chunked = ['Transfer-Encoding: chunked\r\n', '4\r\nabcd\r\n4\r\nefgh\r\n0\r\n\r\n'];

	it('stops parsing a request whose onData closed its connection', async () => {
		await exchange(port, [post('length', 'Content-Length: 8\r\n', 'abcdefgh') + routedRequest]);
		await exchange(port, [post('chunked', chunked[0], chunked[1]) + routedRequest]);
		// Headers split across reads are parsed from a buffer the close frees.
		const split = 'POST /close-on-data HTTP/1.1\r\nHost: x\r\n';
		await exchange(port, [split, 'X-Key: split\r\nContent-Length: 8\r\n\r\nabcdefgh' + routedRequest]);
		await exchange(port, [split, `X-Key: split-chunked\r\n${chunked[0]}\r\n${chunked[1]}${routedRequest}`]);
		assert.deepStrictEqual(chunks, { 'length': 1, 'chunked': 1, 'split': 1, 'split-chunked': 1 });
		assert.strictEqual(routed, 0);
		await stillServes();
	});

	it('refuses a chunk with no size rather than ending the body there', async () => {
		const request = (chunks: string) =>
			`POST /echo HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${chunks}`;
		assert.match(await exchange(port, [request('4;name=value\r\nabcd\r\n0\r\n\r\n')]), /\r\n\r\nabcd$/);
		assert.match(await exchange(port, [request('\r\n\r\n') + routedRequest]), /^HTTP\/1.1 400 /);
		// A size line ends in CRLF, after the size or after an extension.
		assert.match(await exchange(port, [request('4\nabcd\r\n0\r\n\r\n') + routedRequest]), /^HTTP\/1.1 400 /);
		assert.match(await exchange(port, [request('4;a=b\nabcd\r\n0\r\n\r\n') + routedRequest]), /^HTTP\/1.1 400 /);
		// Fourteen hex digits fill the size bits, leaving no room for the two bytes of the CRLF.
		assert.match(await exchange(port, [request('ffffffffffffff\r\nab') + routedRequest]), /^HTTP\/1.1 400 /);
		assert.strictEqual(routed, 0);
		await stillServes();
	});

	it('ends a chunked body only after its trailer section, and refuses a malformed trailer before then', async () => {
		const head = 'POST /trailer HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nabcd\r\n0\r\n';
		for (const parts of [
			[head + 'X-Bad\n\r\n'],
			[head, 'X-Bad\n\r\n'],
			[head + 'X-Ok: 1\r\nbad\r\n\n'],
			// A field line is a token, a colon and a value without control characters, ended by CRLF.
			[head + 'no-colon\r\n\r\n'],
			[head + 'X Bad: 1\r\n\r\n'],
			[head + ': 1\r\n\r\n'],
			[head + 'X-Bad: a\x01b\r\n\r\n'],
			[head + 'X-Bad: a\rb\r\n\r\n'],
		]) {
			assert.match(await exchange(port, [...parts.slice(0, -1), parts.at(-1) + routedRequest]), /^HTTP\/1.1 400 /);
		}
		assert.strictEqual(trailerBodies, 0);
		assert.strictEqual(routed, 0);
		// A well-formed trailer, whole or split across reads, ends the body; the next request is parsed after it.
		const close = 'GET /ok HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n';
		for (const parts of [
			[head + 'X-Ok: 1\r\n\r\n' + close],
			[head, 'X-Ok: 1\r\n', '\r\n' + close],
			[head + '\r\n' + close],
			[head + 'X-Ok:\t1 2\r\nX-Empty:\r\n\r\n' + close],
		]) {
			assert.deepStrictEqual((await exchange(port, parts)).match(/HTTP\/1.1 \d+|done|ok$/g), [
				'HTTP/1.1 200',
				'done',
				'HTTP/1.1 200',
				'ok',
			]);
		}
		assert.strictEqual(trailerBodies, 4);
	});

	it('refuses a request whose body framing is invalid before routing it', async () => {
		for (const framing of [
			'Content-Length: 1x',
			'Content-Length: 1\r\nContent-Length: 2',
			'Transfer-Encoding: gzip',
			'Transfer-Encoding: xchunked',
			'Transfer-Encoding: chunked, chunked',
			'Transfer-Encoding: chunked;x=1',
			'Transfer-Encoding: ;x, chunked',
			'Transfer-Encoding: chunked\r\nTransfer-Encoding: gzip',
		]) {
			const reply = await exchange(port, [`POST /framing HTTP/1.1\r\nHost: x\r\n${framing}\r\n\r\nx`]);
			assert.match(reply, /^HTTP\/1.1 400 /, framing);
		}
		assert.strictEqual(framed, 0);
		await stillServes();
	});

	it('leaves the Transfer-Encoding value a handler reads as the client sent it', async () => {
		const reply = await exchange(port, [
			'POST /transfer-encoding HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: Gzip;Q=X, Chunked\r\nConnection: close\r\n\r\n0\r\n\r\n',
		]);
		assert.match(reply, /\r\n\r\nGzip;Q=X, Chunked$/);
		// A list's empty elements are ignored, so a trailing comma still ends in chunked.
		const trailing = await exchange(port, [
			'POST /transfer-encoding HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked, \r\nConnection: close\r\n\r\n0\r\n\r\n',
		]);
		assert.match(trailing, /^HTTP\/1.1 200 [^]*\r\n\r\nchunked,$/);
	});

	it('ignores an empty line before a request line', async () => {
		const get = 'GET /ok HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n';
		assert.match(await exchange(port, ['\r\n' + get]), /\r\n\r\nok$/);
		// Some clients follow a request body with a CRLF, which may arrive on its own.
		const replies = await exchange(port, [
			'POST /echo HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\nab',
			'\r\n',
			get,
		]);
		assert.deepStrictEqual(replies.match(/HTTP\/1.1 \d+/g), ['HTTP/1.1 200', 'HTTP/1.1 200']);
	});

	it('finishes an empty Content-Length body whose headers arrived in two reads', async () => {
		const reply = await exchange(port, [
			'POST /echo HTTP/1.1\r\nHost: x\r\n',
			'Content-Length: 0\r\nConnection: close\r\n\r\n',
		]);
		assert.match(reply, /^HTTP\/1.1 200 OK\r\n[^]*\r\n\r\n$/);
	});

	it('reports a Connection: close response that tryEnd finished and closed', async () => {
		const reply = await exchange(port, ['GET /try-end-close HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n']);
		assert.match(reply, /\r\n\r\ndone$/);
		assert.deepStrictEqual(seen.tryEnd, [true, true]);
		await stillServes();
	});

	it('drops what a cork callback wrote before closing its connection', async () => {
		assert.strictEqual(await exchange(port, ['GET /cork-close HTTP/1.1\r\nHost: x\r\n\r\n']), '');
		assert.strictEqual(seen.corkAborted, true);
		await stillServes();
	});

	it('closes WebSockets that open or message closed after sending', async () => {
		for (const [pattern, send] of [
			['/open-close', false],
			['/message-close', true],
			['/corked-upgrade-close', false],
		] as const) {
			const ws = new WebSocket(`ws://127.0.0.1:${port}${pattern}`);
			if (send) {
				ws.onopen = () => ws.send('x');
			}
			// Node 22's client reports a close during the handshake as an error alone, with no close event.
			await new Promise((resolve) => {
				ws.onclose = resolve;
				ws.onerror = resolve;
			});
			await waitFor(() => closed[pattern] === 1);
			assert.strictEqual(opened[pattern], 1, pattern);
		}
		await stillServes();
	});

	it('upgrades from inside onData', async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/data-upgrade`);
		ws.onopen = () => ws.send('echo');
		try {
			const message = await new Promise<MessageEvent>((resolve, reject) => {
				ws.onmessage = resolve;
				ws.onerror = ws.onclose = () => reject(new Error('the WebSocket closed before it echoed'));
				setTimeout(() => reject(new Error('no echo within 2 s')), 2000);
			});
			assert.strictEqual(message.data instanceof Blob ? await message.data.text() : message.data, 'echo');
		} finally {
			ws.onclose = null;
			ws.close();
		}
		await waitFor(() => closed['/data-upgrade'] === 1);
		assert.strictEqual(opened['/data-upgrade'], 1);
		await stillServes();
	});

	it('finishes a parked upgrade from the handler of another connection, and answers that request too', async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/parked-upgrade`);
		try {
			await waitFor(() => parkedUpgrade !== undefined);
			const opened = new Promise<void>((resolve, reject) => {
				ws.onopen = () => resolve();
				ws.onerror = ws.onclose = () => reject(new Error('the WebSocket closed before it opened'));
			});
			const reply = await exchange(port, [
				'GET /finish-parked-upgrade HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n',
			]);
			assert.match(reply, /\r\n\r\nfinished$/);
			await opened;
			ws.send('echo');
			const message = await new Promise<MessageEvent>((resolve) => (ws.onmessage = resolve));
			assert.strictEqual(message.data instanceof Blob ? await message.data.text() : message.data, 'echo');
		} finally {
			ws.onclose = null;
			ws.close();
		}
		await stillServes();
	});

	it('keeps a WebSocket upgraded outside a cork from a Connection: close request', async () => {
		const socket = connect(port, '127.0.0.1', () =>
			socket.write(`GET /late-upgrade HTTP/1.1\r\nHost: x\r\n${upgradeHeaders('close')}\r\n`)
		);
		let data = '';
		let socketClosed = false;
		socket.on('data', (chunk) => (data += chunk));
		socket.on('close', () => (socketClosed = true));
		await waitFor(() => data.includes('\r\n\r\n'));
		assert.match(data, /^HTTP\/1.1 101 /);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(socketClosed, false);
		socket.destroy();
		await waitFor(() => closed['/late-upgrade'] === 1);
		assert.strictEqual(opened['/late-upgrade'], 1);
	});

	it('reads nothing more once onData pauses, even after a read that filled the receive buffer', async (t) => {
		const body = Buffer.alloc(8 * 1024 * 1024, 'b');
		const client = connect(port, '127.0.0.1');
		let reply = '';
		client.on('data', (chunk) => (reply += chunk));
		client.on('error', () => {});
		client.write(`POST /pause-on-data HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n`);
		client.write(body);
		await waitFor(() => pausedOnData !== undefined || reply !== '');
		if (pausedOnData === undefined) {
			// Linux's loopback receive buffer never holds a full read.
			client.destroy();
			t.skip('no read filled the receive buffer');
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.strictEqual(seen.readWhilePaused, undefined);
		pausedOnData!.resume();
		await waitFor(() => reply.endsWith(String(body.length)));
		client.destroy();
	});

	it('reads no upload while paused, even after a short write, and reads it once resumed', async () => {
		const client = connect(port, '127.0.0.1');
		client.pause();
		client.on('error', () => {});
		client.write('POST /paused-upload HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\n\r\n');
		await waitFor(() => pausedUpload !== undefined);
		assert.strictEqual(seen.uploadWrite, false, 'expected backpressure');
		client.write('abcd');
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.strictEqual(seen.uploadBytes ?? 0, 0);
		// Pausing again before the write drains must keep what the first pause saved.
		pausedUpload!.pause();
		pausedUpload!.resume();
		await waitFor(() => seen.uploadBytes === 4);
		client.destroy();
	});

	it('resumes a paused response with the events it paused with, whatever other sockets paused', async () => {
		const client = connect(port, '127.0.0.1');
		client.pause();
		client.write('GET /parked HTTP/1.1\r\nHost: x\r\n\r\n');
		await waitFor(() => seen.parkedFirst !== undefined);
		assert.deepStrictEqual(seen.parkedFirst, [false, false], 'expected backpressure');
		assert(parked, 'the parked response was aborted');
		assert.strictEqual(await (await fetch(`http://127.0.0.1:${port}/pause-resume`)).text(), 'ok');
		parked!.resume();
		let received = 0;
		client.on('data', (chunk) => (received += chunk.length));
		client.resume();
		await waitFor(
			() => received >= big.length,
			5000,
			() => `received ${received} bytes; onWritable ran ${seen.parkedWritable} times`
		);
		client.destroy();
	});
});

describe('App.close', () => {
	it('closes every connection when an abort handler closes another', async () => {
		const app = uws.App();
		const responses: uws.HttpResponse[] = [];
		app.get('/hold', (res) => {
			const index = responses.length;
			responses.push(res);
			// The newest connection is closed first, and closes the one before it.
			res.onAborted(() => index === 2 && responses[1]!.close());
		});
		const { port } = await listen(app);
		const closings: Promise<unknown>[] = [];
		const sockets: Socket[] = [];
		for (let index = 0; index < 3; index++) {
			const socket = connect(port, '127.0.0.1', () => socket.write('GET /hold HTTP/1.1\r\nHost: x\r\n\r\n'));
			sockets.push(socket);
			socket.on('error', () => {});
			closings.push(once(socket, 'close', { signal: AbortSignal.timeout(5000) }));
			await waitFor(() => responses.length === index + 1);
		}
		app.close();
		try {
			await Promise.all(closings);
		} finally {
			for (const socket of sockets) socket.destroy();
		}
	});
});
