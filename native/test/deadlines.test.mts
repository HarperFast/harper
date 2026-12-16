import { listen, sendBackedUp, tryEndBackedUp, uws, waitFor } from './helpers.mts';
import assert from 'node:assert';
import { rmSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

const MiB = 1024 * 1024;
const big = Buffer.alloc(16 * MiB, 'a');

interface Client {
	socket: Socket;
	bytes: number;
	closed: boolean;
}

/** Connects and sends `text`, counting what arrives; with `reading: false` the reply stays unread. */
function client(port: number, text: string, { reading = true } = {}): Client {
	const socket = connect(port, '127.0.0.1', () => socket.write(text));
	const state: Client = { socket, bytes: 0, closed: false };
	if (!reading) {
		socket.pause();
	}
	socket.on('data', (chunk) => (state.bytes += chunk.length));
	socket.on('close', () => (state.closed = true));
	socket.on('error', () => {});
	return state;
}

const get = (path: string) => `GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('sending', () => {
	const app = uws.App();
	let port: number;
	let listenSocket: uws.ListenSocket;
	let blocked: uws.HttpResponse | undefined;
	let feederCalls = 0;
	let resetBlocked = false;
	let resetAborted = 0;

	app.get('/silent-writable', (res) => {
		res.onAborted(() => {});
		res.onWritable(() => true);
		res.write(big);
	});
	app.post('/write-then-pause', (res) => {
		res.onAborted(() => {});
		res.onData(() => {});
		res.write(big);
		res.pause();
	});
	app.get('/blocked', (res) => {
		res.onAborted(() => (blocked = undefined));
		res.write(big);
		blocked = res;
	});
	app.get('/feeds-blocked', (res) => {
		res.onAborted(() => {});
		res.onWritable(() => {
			feederCalls++;
			blocked?.write('x');
			return true;
		});
		res.write(big);
	});
	app.get('/reset', (res) => {
		res.onAborted(() => (resetAborted = Date.now()));
		res.onWritable(() => res.tryEnd(big.subarray(res.getWriteOffset()), big.length)[0]);
		const [, done] = tryEndBackedUp(res, big);
		resetBlocked = !done;
		res.pause();
	});
	app.post('/early', (res) => {
		res.onData(() => {});
		res.end('early');
	});
	app.get('/ok', (res) => res.end('ok'));
	const message = Buffer.alloc(16 * MiB, 'm');
	app.ws('/ws-from-writable', {
		maxBackpressure: 64 * MiB,
		// The upgrade waits for the previous response's queued bytes, so it runs inside a writable dispatch
		upgrade(res, req, context) {
			const key = req.getHeader('sec-websocket-key');
			res.onAborted(() => {});
			res.onWritable(() => {
				res.upgrade({}, key, '', '', context);
				return true;
			});
		},
		open(ws) {
			ws.send(message, true);
		},
	});

	before(async () => {
		({ port, socket: listenSocket } = await listen(app));
	});
	after(() => uws.us_listen_socket_close(listenSocket));

	it('sends a large first message of a WebSocket an onWritable callback upgraded to', async () => {
		const c = client(port, get('/blocked'), { reading: false });
		await waitFor(() => blocked !== undefined);
		blocked!.end();
		blocked = undefined;
		c.socket.write(
			'GET /ws-from-writable HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
				'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
		);
		await delay(100);
		c.socket.resume();
		// the blocked response, the 101 and the message's frame
		await waitFor(
			() => c.bytes > big.length + message.length,
			10000,
			() => `${c.bytes} bytes`
		);
		c.socket.destroy();
	});

	it('sends queued output on when an onWritable callback writes nothing', async () => {
		const c = client(port, get('/silent-writable'), { reading: false });
		await delay(200);
		c.socket.resume();
		await waitFor(
			() => c.bytes > big.length,
			10000,
			() => `${c.bytes} bytes`
		);
		c.socket.destroy();
	});

	it('goes on sending a response while its upload is paused', async () => {
		const c = client(port, 'POST /write-then-pause HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nabc');
		await waitFor(
			() => c.bytes > big.length,
			10000,
			() => `${c.bytes} bytes`
		);
		c.socket.destroy();
	});

	it('stops polling for writable once its own output has left, whatever its callback wrote elsewhere', async () => {
		const b = client(port, get('/blocked'), { reading: false });
		await waitFor(() => blocked !== undefined);
		const a = client(port, get('/feeds-blocked'));
		await waitFor(
			() => a.bytes > big.length,
			10000,
			() => `${a.bytes} bytes`
		);
		const calls = feederCalls;
		await delay(300);
		// A loop polling the feeding socket for writable would call its handler on every turn.
		assert.ok(feederCalls - calls < 5, `${feederCalls - calls} onWritable calls with nothing to send`);
		a.socket.destroy();
		b.socket.destroy();
	});

	it('closes at once a connection whose peer reset it while its response waits to send', async () => {
		const c = client(port, get('/reset'), { reading: false });
		await waitFor(() => resetBlocked);
		const resetAt = Date.now();
		c.socket.resetAndDestroy();
		// Reading is paused, so only a send can find the reset; a later send would fail the same way.
		await waitFor(() => resetAborted > 0, 15000);
		assert.ok(resetAborted - resetAt < 5000, `aborted ${resetAborted - resetAt} ms after the reset`);
	});

	it('reads the rest of a body after an early response, then the next request', async () => {
		const socket = connect(port, '127.0.0.1', () =>
			socket.write('POST /early HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nabc')
		);
		let data = '';
		socket.on('data', (chunk) => (data += chunk));
		await waitFor(() => data.endsWith('early'));
		socket.write('defghij' + get('/ok'));
		await waitFor(() => data.endsWith('ok'));
		socket.destroy();
	});
});

// Deadlines fire on a 4-second sweep, 8 to 12 seconds after they are armed. Every case starts at once,
// and each is observed 14 seconds later.
describe('deadlines', () => {
	const app = uws.App();
	let port: number;
	let listenSocket: uws.ListenSocket;
	const aborted = new Set<string>();
	const clients: Record<string, Client> = {};

	app.get('/idle-stream', (res) => {
		res.onAborted(() => aborted.add('idle'));
		res.write(Buffer.alloc(4 * MiB, 'a'));
	});
	app.post('/stalled-body', (res) => {
		res.onAborted(() => aborted.add('stalled'));
	});
	app.post('/paused-body', (res) => {
		res.onAborted(() => aborted.add('paused'));
		res.onData(() => {});
		res.pause();
	});
	app.post('/resumed-body', (res) => {
		let gone = false;
		res.onAborted(() => {
			gone = true;
			aborted.add('resumed');
		});
		res.onData(() => {});
		res.pause();
		setTimeout(() => gone || res.resume(), 100);
	});
	const large = Buffer.alloc(64 * MiB, 'a');
	app.get('/large', (res) => res.end(large));
	app.get('/small', (res) => res.end('small'));

	before(async () => {
		({ port, socket: listenSocket } = await listen(app));
		const body = (path: string) => `POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\nabcdefghij`;
		clients.idle = client(port, get('/idle-stream'));
		clients.stalled = client(port, body('/stalled-body'));
		clients.paused = client(port, body('/paused-body'));
		clients.resumed = client(port, body('/resumed-body'));
		clients.keepAlive = client(port, get('/small'));
		// About 256 KiB a second: the response stays queued well past every deadline.
		const slow = (clients.slow = client(port, get('/large'), {
			reading: false,
		}));
		const trickle = setInterval(() => {
			slow.socket.once('data', () => slow.socket.pause());
			slow.socket.resume();
		}, 250);
		await delay(14000);
		clearInterval(trickle);
		// A close would have dropped what was still queued.
		slow.socket.resume();
		await waitFor(() => slow.bytes > large.length || slow.closed, 10000);
	});
	after(() => {
		for (const c of Object.values(clients)) {
			c.socket.destroy();
		}
		uws.us_listen_socket_close(listenSocket);
	});

	it('keeps open a pending response whose output has all left', () => {
		assert.ok(clients.idle.bytes > 4 * MiB);
		assert.ok(!aborted.has('idle') && !clients.idle.closed);
	});

	it('closes a connection whose client stalls mid-body, though nothing reads the body', () => {
		assert.ok(aborted.has('stalled'));
	});

	it('keeps open an upload the application paused', () => {
		assert.ok(!aborted.has('paused') && !clients.paused.closed);
	});

	it('closes a resumed upload whose client stalls', () => {
		assert.ok(aborted.has('resumed'));
	});

	it('closes an idle keep-alive connection', () => {
		assert.ok(clients.keepAlive.closed);
	});

	it('keeps open a complete response a slow client is still reading', () => {
		assert.ok(clients.slow.bytes > large.length, `${clients.slow.bytes} bytes`);
	});
});

describe('receive deadlines an app sets', () => {
	// each deadline falls past the 8 to 12 s of the default rule, and each differs, so a phase that kept
	// another's deadline shows
	const app = uws.App({ keepAliveTimeout: 16000, headersTimeout: 20000, requestTimeout: 22000 });
	const none = uws.App({ keepAliveTimeout: 0, headersTimeout: 0, requestTimeout: 0 });
	// keep-alive far shorter than the request's deadlines, so the two cannot be confused
	const short = uws.App({ keepAliveTimeout: 8000, headersTimeout: 24000, requestTimeout: 24000 });
	let port: number;
	let nonePort: number;
	let shortPort: number;
	const sockets: Socket[] = [];
	let started = 0;
	const closedAt: Record<string, number> = {};
	const replies: Record<string, string> = {};
	const openAt14s: Record<string, boolean> = {};

	const consume = (res: uws.HttpResponse) => {
		let length = 0;
		res.onAborted(() => {});
		res.onData((chunk, isLast) => {
			length += chunk.byteLength;
			if (isLast) res.end(`received ${length}`);
		});
	};
	app.post('/consume', consume);
	app.post('/pause-resume', (res) => {
		let gone = false;
		res.onAborted(() => (gone = true));
		res.onData(() => {});
		res.pause();
		setTimeout(() => gone || res.resume(), 20000);
	});
	app.get('/small', (res) => res.end('small'));
	none.get('/small', (res) => res.end('small'));
	short.get('/small', (res) => res.end('small'));
	short.get('/big', (res) => res.end(Buffer.alloc(4 * MiB, 'b')));
	short.post('/consume', consume);

	/** Opens a connection that records its reply and when it closed. */
	function open(name: string, toPort: number): Socket {
		const socket = connect(toPort, '127.0.0.1');
		sockets.push(socket);
		replies[name] = '';
		socket.on('data', (chunk) => (replies[name] += chunk));
		socket.on('close', () => (closedAt[name] = Date.now() - started));
		socket.on('error', () => {});
		return socket;
	}
	/** Writes `pieces` one a second, then stops. */
	async function trickle(socket: Socket, pieces: string[]) {
		for (const piece of pieces) {
			if (socket.destroyed) return;
			socket.write(piece);
			await delay(1000);
		}
	}

	before(async () => {
		({ port } = await listen(app));
		({ port: nonePort } = await listen(none));
		({ port: shortPort } = await listen(short));
		started = Date.now();
		const kib = 'k'.repeat(1024);
		// 14 KiB at 1 KiB a second, taking longer than the default rule allows a body
		const slowUpload = open('slowUpload', port);
		trickle(slowUpload, [
			`POST /consume HTTP/1.1\r\nHost: x\r\nContent-Length: ${14 * 1024}\r\n\r\n`,
			...Array(14).fill(kib),
		]);
		// a body that keeps arriving at 1 KiB a second, but not within requestTimeout
		const endless = open('endless', port);
		trickle(endless, [
			`POST /consume HTTP/1.1\r\nHost: x\r\nContent-Length: ${64 * 1024}\r\n\r\n`,
			...Array(40).fill(kib),
		]);
		// the request's budget runs while the app holds the read, and a resume does not restart it
		const pauseResume = open('pauseResume', port);
		trickle(pauseResume, [
			`POST /pause-resume HTTP/1.1\r\nHost: x\r\nContent-Length: ${64 * 1024}\r\n\r\n`,
			...Array(40).fill(kib),
		]);
		// a request whose header lines arrive one a second for 14 s
		const slowHeaders = open('slowHeaders', port);
		trickle(slowHeaders, ['GET /small HTTP/1.1\r\n', ...Array(13).fill('X-Slow: 1\r\n'), 'Host: x\r\n\r\n']);
		open('keepAlive', port).write(get('/small'));
		// the second request is dispatched from the read that ends the first exchange
		open('pipelined', port).write(get('/small') + get('/small'));
		open('noDeadlines', nonePort).write(get('/small'));
		// headers split across two reads, answered at once: the connection is then idle, not owed headers
		const split = open('splitHeaders', shortPort);
		split.write('GET /small HTTP/1.1\r\nHo');
		setTimeout(() => split.write('st: x\r\n\r\n'), 100);
		// a body dispatched while the reply before it is still queued, and never sent
		open('behindQueuedReply', shortPort).write(
			get('/big') + `POST /consume HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\nabcdefghij`
		);
		await delay(14000);
		for (const name of ['keepAlive', 'pipelined', 'noDeadlines', 'pauseResume'])
			openAt14s[name] = closedAt[name] === undefined;
		await delay(16000);
	});
	after(() => {
		for (const socket of sockets) socket.destroy();
		app.close();
		none.close();
		short.close();
	});

	it('serves an upload slower than 16 KiB/s that ends within requestTimeout', () => {
		assert.match(replies.slowUpload, /received 14336$/);
	});

	it('closes a request whose body is still arriving when requestTimeout passes, not before', () => {
		assert.ok(closedAt.endless >= 21500 && closedAt.endless <= 28000, `closed at ${closedAt.endless} ms`);
		assert.strictEqual(replies.endless, '');
	});

	it('counts the time the app held the read, and does not restart at a resume', () => {
		assert.ok(openAt14s.pauseResume);
		assert.ok(closedAt.pauseResume >= 21500 && closedAt.pauseResume <= 28000, `closed at ${closedAt.pauseResume} ms`);
	});

	it('serves headers that arrive within headersTimeout', () => {
		assert.match(replies.slowHeaders, /^HTTP\/1\.1 200 OK[^]*small$/);
	});

	it('keeps an idle connection until keepAliveTimeout, then closes it', () => {
		assert.ok(openAt14s.keepAlive);
		assert.ok(closedAt.keepAlive >= 15500 && closedAt.keepAlive <= 22000, `closed at ${closedAt.keepAlive} ms`);
	});

	it('times a request dispatched from the read that ended the previous exchange, and the idle time after it', () => {
		assert.strictEqual(replies.pipelined.match(/small/g)?.length, 2);
		assert.ok(openAt14s.pipelined);
		assert.ok(closedAt.pipelined >= 15500 && closedAt.pipelined <= 22000, `closed at ${closedAt.pipelined} ms`);
	});

	it('times a connection whose split headers were answered at once by keepAliveTimeout', () => {
		assert.match(replies.splitHeaders, /small$/);
		assert.ok(closedAt.splitHeaders >= 7500 && closedAt.splitHeaders <= 13500, `closed at ${closedAt.splitHeaders} ms`);
	});

	it('holds a body dispatched behind a queued reply to requestTimeout', () => {
		assert.ok(
			closedAt.behindQueuedReply >= 23500 && closedAt.behindQueuedReply <= 30000,
			`closed at ${closedAt.behindQueuedReply} ms`
		);
	});

	it('sets no deadline for one given as 0', () => {
		assert.ok(openAt14s.noDeadlines && closedAt.noDeadlines === undefined);
		assert.match(replies.noDeadlines, /small$/);
	});

	it('refuses a deadline that is not a non-negative integer, or headers given longer than the request', () => {
		assert.throws(() => uws.App({ requestTimeout: 1.5 }), RangeError);
		assert.throws(() => uws.App({ keepAliveTimeout: -1 }), RangeError);
		assert.throws(() => uws.App({ headersTimeout: 2000, requestTimeout: 1000 }), RangeError);
	});
});

// Node's client connects to a named pipe on Windows, while uSockets listens on AF_UNIX.
/** Listens on a fresh Unix socket, whose buffers do not grow as TCP's do: a client that stops reading stops
 * the kernel taking the reply at once and for good. */
async function listenUnix(app: uws.TemplatedApp, name: string): Promise<string> {
	const path = join(tmpdir(), `uws-${name}-${process.pid}.sock`);
	rmSync(path, { force: true });
	const listening = await new Promise<uws.ListenSocket | false>((resolve) => app.listen_unix(resolve, path));
	assert(listening);
	return path;
}

describe('slow clients', { concurrency: true }, () => {
	it(
		'closes a Unix socket client 8 to 12 seconds after its kernel stopped taking the reply',
		{
			skip: process.platform === 'win32',
		},
		async () => {
			let startedAt = 0;
			let abortedAt = 0;
			const unixApp = uws.App().get('/unread', (res) => {
				res.onAborted(() => (abortedAt = Date.now()));
				res.onWritable(() => true);
				startedAt = Date.now();
				res.write(big);
			});
			const path = await listenUnix(unixApp, 'unread');
			const reader = connect(path, () => reader.write(get('/unread')));
			reader.pause();
			reader.on('error', () => {});
			try {
				await waitFor(() => abortedAt !== 0, 16000);
				const elapsed = abortedAt - startedAt;
				assert.ok(elapsed >= 7500 && elapsed <= 13000, `closed ${elapsed} ms after the reply stopped leaving`);
			} finally {
				reader.destroy();
				unixApp.close();
				rmSync(path, { force: true });
			}
		}
	);

	it('closes a TCP client that stopped reading', async () => {
		const tcpApp = uws.App();
		let aborted = false;
		let written = 0;
		let backedUp = 0;
		const piece = big.subarray(0, MiB);
		tcpApp.get('/unread', (res) => {
			// Windows' kernel can take all of a finite reply over time, leaving nothing queued and so no
			// deadline, so this writes more whenever the socket takes some, as a stream would.
			const produce = () => {
				while (!aborted && written < 1024 * MiB) {
					written += piece.length;
					if (!res.write(piece)) {
						backedUp++;
						return;
					}
				}
			};
			res.onAborted(() => (aborted = true));
			res.onWritable(() => {
				produce();
				return true;
			});
			produce();
		});
		const { port, socket: listening } = await listen(tcpApp);
		const reader = client(port, get('/unread'), { reading: false });
		try {
			await waitFor(
				() => aborted,
				30000,
				() => `${written / MiB} MiB written, backed up ${backedUp} times`
			);
			assert.ok(backedUp > 0);
		} finally {
			reader.socket.destroy();
			uws.us_listen_socket_close(listening);
		}
	});

	for (const halfClose of [true, false]) {
		it(
			halfClose
				? 'sends all of an early reply to a client that half-closes mid-upload and reads slowly'
				: 'sends all of an early reply to a client whose upload stalls while it reads slowly',
			{ skip: process.platform === 'win32' },
			async () => {
				const unixApp = uws.App().post('/early', (res) => {
					res.onData(() => {});
					res.end(big);
				});
				const path = await listenUnix(unixApp, halfClose ? 'early-fin' : 'early-stall');
				let bytes = 0;
				let head = '';
				let ended = false;
				const reader = connect(path, () =>
					reader.write('POST /early HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\nabcdefghij')
				);
				reader.pause();
				reader.on('data', (chunk: Buffer) => {
					bytes += chunk.length;
					if (head.length < 512) {
						head += chunk.toString('latin1', 0, 512);
					}
				});
				reader.on('end', () => (ended = true));
				reader.on('error', () => {});
				const trickle = setInterval(() => {
					reader.once('data', () => reader.pause());
					reader.resume();
				}, 250);
				try {
					await delay(200);
					// The upload stops for good, so nothing but the reply's own progress may bound the wait.
					if (halfClose) {
						reader.end();
					}
					await delay(14000);
					clearInterval(trickle);
					reader.resume();
					await waitFor(
						() => ended,
						10000,
						() => `${bytes} bytes`
					);
					const headLength = head.indexOf('\r\n\r\n') + 4;
					assert.ok(headLength > 4, head);
					assert.strictEqual(bytes - headLength, big.length);
				} finally {
					clearInterval(trickle);
					reader.destroy();
					unixApp.close();
					rmSync(path, { force: true });
				}
			}
		);
	}
});

describe('the timer sweep', () => {
	it('fires a deadline due now when an earlier timeout in the same sweep writes to its socket', async () => {
		const app = uws.App();
		const responses: Record<string, uws.HttpResponse> = {};
		const abortedAt: Record<string, number> = {};
		let wroteToOlder = false;
		app.post('/stall/:name', (res, req) => {
			const name = req.getParameter(0)!;
			responses[name] = res;
			res.onData(() => {});
			// A paused upload has no receive deadline: both start in the same tick once resumed together.
			res.pause();
			res.onAborted(() => {
				abortedAt[name] = Date.now();
				// The sweep visits the newer connection first. Its timeout writes more to the older one than
				// that client takes, which re-arms the timer of a connection whose receive deadline falls due
				// in the same tick: that deadline must not move on.
				if (name === 'newer' && !abortedAt.older) {
					responses.older!.write(big);
					wroteToOlder = true;
				}
			});
		});
		const { port, socket: listening } = await listen(app);
		const body = (name: string) => `POST /stall/${name} HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\nabcdefghij`;
		const older = client(port, body('older'), { reading: false });
		await waitFor(() => responses.older !== undefined);
		const newer = client(port, body('newer'));
		await waitFor(() => responses.newer !== undefined);
		responses.older!.resume();
		responses.newer!.resume();
		try {
			await waitFor(() => abortedAt.older !== undefined && abortedAt.newer !== undefined, 16000);
			assert.ok(wroteToOlder, 'the older connection closed before the newer');
			assert.ok(
				abortedAt.older! - abortedAt.newer! < 1500,
				`the older connection closed ${abortedAt.older! - abortedAt.newer!} ms after the newer`
			);
		} finally {
			older.socket.destroy();
			newer.socket.destroy();
			uws.us_listen_socket_close(listening);
		}
	});
});

describe('a writable dispatch', () => {
	it('stops polling an emptied WebSocket whose drain handler writes to another', async () => {
		const app = uws.App();
		const sockets: Record<string, uws.WebSocket<{ name: string }>> = {};
		let emptyDrains = 0;
		let sentToB = 0;
		app.ws<{ name: string }>('/ws/:name', {
			maxBackpressure: 64 * MiB,
			upgrade(res, req, context) {
				res.upgrade({ name: req.getParameter(0)! }, req.getHeader('sec-websocket-key'), '', '', context);
			},
			open(ws) {
				sockets[ws.getUserData().name] = ws;
			},
			drain(ws) {
				if (ws.getUserData().name !== 'a' || ws.getBufferedAmount() !== 0) {
					return;
				}
				// A's own output is gone. A send to B, whose client does not read, falls short, which must not
				// keep A polling for writable and calling this again.
				if (++emptyDrains === 1) {
					sentToB = sendBackedUp(sockets.b!, big);
				}
			},
		});
		const { port, socket: listening } = await listen(app);
		const upgrade = (name: string) =>
			`GET /ws/${name} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
			'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n';
		const a = client(port, upgrade('a'), { reading: false });
		const b = client(port, upgrade('b'), { reading: false });
		try {
			await waitFor(() => sockets.a !== undefined && sockets.b !== undefined);
			const sentToA = sendBackedUp(sockets.a!, big);
			assert.ok(sockets.a!.getBufferedAmount() > 0, `A took all ${sentToA} bytes`);
			a.socket.resume();
			await waitFor(
				() => a.bytes > sentToA,
				10000,
				() => `${a.bytes} bytes`
			);
			await delay(300);
			assert.strictEqual(emptyDrains, 1);
			assert.ok(sockets.b!.getBufferedAmount() > 0, `B took all ${sentToB} bytes`);
		} finally {
			a.socket.destroy();
			b.socket.destroy();
			uws.us_listen_socket_close(listening);
		}
	});
});

describe('a WebSocket end', () => {
	it('sends what was queued, then its close frame, when the queue is over maxBackpressure', async () => {
		const app = uws.App();
		app.ws('/ws-end', {
			maxBackpressure: 1024,
			open(ws) {
				ws.send(big, true);
				ws.end(1000, 'done');
			},
		});
		const { port, socket: listening } = await listen(app);
		const c = client(
			port,
			'GET /ws-end HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
				'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
			{ reading: false }
		);
		let tail = Buffer.alloc(0);
		c.socket.on('data', (chunk: Buffer) => (tail = Buffer.concat([tail, chunk]).subarray(-16)));
		try {
			await delay(200);
			c.socket.resume();
			await waitFor(
				() => c.closed,
				10000,
				() => `${c.bytes} bytes`
			);
			assert.ok(c.bytes > big.length, `${c.bytes} bytes`);
			assert.deepStrictEqual(tail.subarray(-8), Buffer.from([0x88, 6, 0x03, 0xe8, ...Buffer.from('done')]));
		} finally {
			c.socket.destroy();
			uws.us_listen_socket_close(listening);
		}
	});
});
