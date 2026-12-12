import { listen, tryEndBackedUp, uws, waitFor } from './helpers.mts';
import assert from 'node:assert';
import { connect, type Socket } from 'node:net';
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
	app.get('/unread-stream', (res) => {
		res.onAborted(() => aborted.add('unread'));
		res.onWritable(() => true);
		res.write(big);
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
		clients.unread = client(port, get('/unread-stream'), { reading: false });
		clients.stalled = client(port, body('/stalled-body'));
		clients.paused = client(port, body('/paused-body'));
		clients.resumed = client(port, body('/resumed-body'));
		clients.keepAlive = client(port, get('/small'));
		// About 256 KiB a second: the response stays queued well past every deadline.
		const slow = (clients.slow = client(port, get('/large'), { reading: false }));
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

	it('closes a connection whose client stopped reading queued output', async () => {
		// a client's kernel can still take a little of what is queued seconds later, which moves the deadline
		await waitFor(() => aborted.has('unread'), 16000);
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
