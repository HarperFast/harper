import { listen, uws, waitFor } from './helpers.mts';
import assert from 'node:assert';
import { connect, type Socket } from 'node:net';
import { after, before, describe, it } from 'node:test';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const get = (path: string) => `GET ${path} HTTP/1.1\r\nHost: h\r\n\r\n`;
const post = (path: string, body: string) =>
	`POST ${path} HTTP/1.1\r\nHost: h\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
/** The bodies of the responses in `data`, in the order they arrived (each response carries a Content-Length). */
function bodies(data: string): string[] {
	const found: string[] = [];
	const head = /HTTP\/1\.1 \d{3}[^\r]*\r\n((?:[^\r]+\r\n)*)\r\n/g;
	for (let match; (match = head.exec(data));) {
		const length = Number(/content-length: (\d+)/i.exec(match[1])?.[1] ?? 0);
		found.push(data.slice(head.lastIndex, head.lastIndex + length));
		head.lastIndex += length;
	}
	return found;
}

function open(port: number): { socket: Socket; received: () => string; closed: () => boolean } {
	const socket = connect(port, '127.0.0.1');
	let data = '';
	let closed = false;
	socket.on('data', (chunk) => (data += chunk));
	socket.on('error', () => {});
	socket.on('close', () => (closed = true));
	return { socket, received: () => data, closed: () => closed };
}

describe('a request pipelined behind a pending response', () => {
	const app = uws.App();
	let port: number;
	let listenSocket: uws.ListenSocket;
	let held: uws.HttpResponse | undefined;

	app.get('/slow/:name', (res, req) => {
		const name = req.getParameter(0)!;
		let gone = false;
		res.onAborted(() => (gone = true));
		setTimeout(() => gone || res.cork(() => res.end(`slow ${name}`)), 50);
	});
	app.get('/fast/:name', (res, req) => {
		res.end(`fast ${req.getParameter(0)}`);
	});
	let opened = 0;
	app.ws('/ws', {
		open: () => opened++,
		message: (ws, message) => ws.send(message),
	});
	app.get('/held', (res) => {
		held = res;
		res.onAborted(() => (held = undefined));
	});
	app.post('/echo', (res) => {
		let body = '';
		let gone = false;
		res.onAborted(() => (gone = true));
		res.onData((chunk, last) => {
			body += Buffer.from(chunk).toString();
			if (last) setTimeout(() => gone || res.cork(() => res.end(`echo ${body}`)), 20);
		});
	});

	before(async () => {
		({ port, socket: listenSocket } = await listen(app));
	});
	after(() => uws.us_listen_socket_close(listenSocket));

	it('is answered after it, in order, when both arrive in one read', async () => {
		const client = open(port);
		client.socket.write(get('/slow/a') + get('/fast/b') + get('/slow/c') + get('/fast/d'));
		await waitFor(() => bodies(client.received()).length === 4, 5000, client.received);
		assert.deepStrictEqual(bodies(client.received()), ['slow a', 'fast b', 'slow c', 'fast d']);
		assert.strictEqual(client.closed(), false);
		client.socket.destroy();
	});

	it('keeps a pipelined request body whole', async () => {
		const client = open(port);
		const payload = 'x'.repeat(100_000);
		client.socket.write(get('/slow/a') + post('/echo', payload) + get('/fast/z'));
		await waitFor(() => bodies(client.received()).length === 3, 5000);
		assert.deepStrictEqual(bodies(client.received()), ['slow a', `echo ${payload}`, 'fast z']);
		client.socket.destroy();
	});

	it('waits for a response the application has not started, however long it takes', async () => {
		held = undefined;
		const client = open(port);
		client.socket.write(get('/held'));
		await waitFor(() => held !== undefined);
		client.socket.write(get('/fast/after'));
		await delay(200);
		assert.strictEqual(client.received(), '');
		held!.end('held');
		await waitFor(() => bodies(client.received()).length === 2);
		assert.deepStrictEqual(bodies(client.received()), ['held', 'fast after']);
		client.socket.destroy();
	});

	it('upgrades a WebSocket request pipelined behind it', async () => {
		const client = open(port);
		client.socket.write(
			get('/slow/a') +
				'GET /ws HTTP/1.1\r\nHost: h\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
				'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
		);
		await waitFor(() => client.received().includes('101 Switching Protocols'), 5000, client.received);
		assert.ok(client.received().indexOf('slow a') < client.received().indexOf('101 Switching Protocols'));
		assert.strictEqual(opened, 1);
		// a masked text frame "hi" echoes back
		client.socket.write(Buffer.from([0x81, 0x82, 1, 2, 3, 4, 'h'.charCodeAt(0) ^ 1, 'i'.charCodeAt(0) ^ 2]));
		await waitFor(() => client.received().endsWith('hi'));
		client.socket.destroy();
	});

	it('closes cleanly when the client leaves while a request waits', async () => {
		held = undefined;
		const client = open(port);
		client.socket.write(get('/held') + get('/fast/never'));
		await waitFor(() => held !== undefined);
		client.socket.destroy();
		await waitFor(() => held === undefined);
		// the server keeps serving
		const next = open(port);
		next.socket.write(get('/fast/next'));
		await waitFor(() => bodies(next.received()).length === 1);
		next.socket.destroy();
	});
});

describe('an upload paused when its response completes', () => {
	const app = uws.App();
	let port: number;
	let listenSocket: uws.ListenSocket;
	let paused: uws.HttpResponse | undefined;
	let received = 0;
	let ended = false;
	let wasPaused = false;

	app.post('/early', (res) => {
		received = 0;
		ended = false;
		wasPaused = false;
		paused = res;
		res.onAborted(() => {});
		res.onData((chunk, last) => {
			received += chunk.byteLength;
			if (last) ended = true;
			else if (received >= 64 * 1024 && !wasPaused) {
				wasPaused = true;
				res.pause();
			}
		});
		res.end('accepted');
	});

	before(async () => {
		({ port, socket: listenSocket } = await listen(app));
	});
	after(() => uws.us_listen_socket_close(listenSocket));

	it('stays paused until the application resumes it, then delivers the rest', async () => {
		const size = 8 * 1024 * 1024;
		const client = open(port);
		client.socket.write(`POST /early HTTP/1.1\r\nHost: h\r\nContent-Length: ${size}\r\n\r\n`);
		client.socket.write(Buffer.alloc(size, 0x61));
		await waitFor(() => client.received().includes('accepted'));
		await delay(300);
		const whilePaused = received;
		await delay(300);
		assert.strictEqual(received, whilePaused);
		assert.ok(received < size, `received ${received}`);
		// the completed response's handle still controls the read, and nothing else
		assert.throws(() => paused!.end('again'));
		paused!.resume();
		await waitFor(() => ended, 10_000);
		assert.strictEqual(received, size);
		// once the body has ended, the handle is gone
		assert.throws(() => paused!.pause());
		client.socket.destroy();
	});
});
