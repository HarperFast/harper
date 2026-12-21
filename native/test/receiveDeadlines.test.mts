import { listen, uws } from './helpers.mts';
import assert from 'node:assert';
import { connect, type Socket } from 'node:net';
import { after, before, describe, it } from 'node:test';

const MiB = 1024 * 1024;
const get = (path: string) => `GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
