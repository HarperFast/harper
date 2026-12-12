import { listen, uws, waitFor } from './helpers.mts';
import assert from 'node:assert';
import { connect } from 'node:net';
import { after, before, describe, it } from 'node:test';

/** Sends `text` and resolves with what arrived, and whether the server closed within `holdMs`. */
function talk(port: number, text: string, holdMs = 2000): Promise<{ data: string; closedByServer: boolean }> {
	return new Promise((resolve) => {
		const socket = connect(port, '127.0.0.1', () => socket.write(text));
		let data = '';
		let closedByServer = false;
		const timer = setTimeout(() => socket.destroy(), holdMs);
		socket.on('data', (chunk) => (data += chunk));
		socket.on('end', () => (closedByServer = true));
		socket.on('error', () => {});
		socket.on('close', () => {
			clearTimeout(timer);
			resolve({ data, closedByServer });
		});
	});
}

const responses = (data: string) => data.match(/HTTP\/1\.1 \d{3} /g)?.length ?? 0;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a connection committed to close', () => {
	const app = uws.App();
	let port: number;
	let listenSocket: uws.ListenSocket;
	let counted = 0;
	const bodyEnds: string[] = [];

	app.get('/count', (res) => {
		counted++;
		res.end('counted');
	});
	app.get('/late', (res) => {
		let gone = false;
		res.onAborted(() => (gone = true));
		setTimeout(() => gone || res.end('late'), 50);
	});
	app.get('/says-close', (res) => {
		res.writeStatus('200 OK').writeHeader('Connection', 'close').end('bye');
	});
	app.get('/says-close-twice', (res) => {
		res.writeStatus('200 OK').writeHeader('connection', 'keep-alive, Close').end('bye', true);
	});
	app.get('/stream-then-close', (res) => {
		res.writeStatus('200 OK');
		res.write('abc');
		res.end('def', true);
	});
	const large = Buffer.alloc(8 * 1024 * 1024, 'a');
	app.get('/large', (res) => {
		res.end(large);
	});
	app.post('/answer-early', (res) => {
		res.onData((_chunk, last, aborted) => {
			if (aborted) {
				bodyEnds.push('aborted');
			} else if (last) {
				bodyEnds.push('last');
			}
		});
		res.end('early');
	});
	app.post('/still-pending', (res) => {
		res.onAborted(() => bodyEnds.push('onAborted'));
		res.onData((_chunk, _last, aborted) => aborted && bodyEnds.push('aborted'));
	});

	before(async () => {
		({ port, socket: listenSocket } = await listen(app));
	});
	after(() => uws.us_listen_socket_close(listenSocket));

	it('answers no request pipelined after one that asked to close', async () => {
		counted = 0;
		const { data, closedByServer } = await talk(
			port,
			'GET /count HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\nGET /count HTTP/1.1\r\nHost: x\r\n\r\n'
		);
		assert.strictEqual(counted, 1);
		assert.strictEqual(responses(data), 1);
		assert.ok(closedByServer);
	});

	for (const [where, fields] of [
		['a list', 'Connection: keep-alive, Close\r\n'],
		['a second field', 'Connection: keep-alive\r\nConnection: close\r\n'],
	]) {
		it(`closes after answering a request whose Connection header lists close in ${where}`, async () => {
			const { data, closedByServer } = await talk(port, `GET /count HTTP/1.1\r\nHost: x\r\n${fields}\r\n`);
			assert.strictEqual(responses(data), 1);
			assert.ok(closedByServer);
		});
	}

	it('keeps open a connection whose Connection option only has five letters', async () => {
		const { data, closedByServer } = await talk(
			port,
			'GET /count HTTP/1.1\r\nHost: x\r\nConnection: other\r\n\r\n',
			500
		);
		assert.strictEqual(responses(data), 1);
		assert.ok(!closedByServer);
	});

	it('answers a request that asked to close although bytes that are no request follow it', async () => {
		const { data, closedByServer } = await talk(
			port,
			'GET /late HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\nnot a request\r\n\r\n'
		);
		assert.match(data, /^HTTP\/1\.1 200 [^]*late$/);
		assert.ok(closedByServer);
	});

	it('closes after a response that says it closes the connection, writing that field once', async () => {
		for (const path of ['/says-close', '/says-close-twice']) {
			const { data, closedByServer } = await talk(port, `GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`);
			assert.strictEqual(data.match(/^connection:/gim)?.length, 1, data);
			assert.ok(closedByServer, path);
		}
	});

	it('closes after a streamed response ended with closeConnection, leaving its body intact', async () => {
		const { data, closedByServer } = await talk(port, 'GET /stream-then-close HTTP/1.1\r\nHost: x\r\n\r\n');
		assert.ok(data.endsWith('\r\n\r\n3\r\nabc\r\n3\r\ndef\r\n0\r\n\r\n'), JSON.stringify(data));
		assert.ok(closedByServer);
	});

	it('delivers the whole response to a client that goes on sending after asking to close', async () => {
		// The client reads late and sends all along, so input arrives after the server's last read: a
		// close then would reset the connection and drop what the client had not yet read.
		let sending: ReturnType<typeof setInterval> | undefined;
		const socket = connect(port, '127.0.0.1', () => {
			socket.write('GET /large HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
			sending = setInterval(() => socket.write(Buffer.alloc(1024, 'b')), 1);
		});
		socket.pause();
		setTimeout(() => socket.resume(), 500);
		let bytes = 0;
		let headLength = 0;
		let head = '';
		socket.on('data', (chunk: Buffer) => {
			if (!headLength) {
				head += chunk.toString('latin1');
				const end = head.indexOf('\r\n\r\n');
				if (end !== -1) headLength = end + 4;
			}
			bytes += chunk.length;
		});
		const ended = await new Promise<boolean>((resolve) => {
			socket.on('end', () => resolve(true));
			socket.on('error', () => resolve(false));
			setTimeout(() => resolve(false), 15_000);
		});
		clearInterval(sending);
		socket.destroy();
		assert.ok(ended, 'the server ended the connection rather than resetting it');
		assert.strictEqual(bytes - headLength, large.length);
	});

	it('sends the rest of a reply to a client that half-closed after its request', async () => {
		const socket = connect(port, '127.0.0.1', () => {
			socket.write('GET /large HTTP/1.1\r\nHost: x\r\n\r\n');
			socket.end();
		});
		// Not reading at first, so the reply is still queued in the server when the client's FIN arrives.
		socket.pause();
		setTimeout(() => socket.resume(), 500);
		let bytes = 0;
		let head = '';
		let headLength = 0;
		socket.on('data', (chunk: Buffer) => {
			if (!headLength) {
				head += chunk.toString('latin1');
				const end = head.indexOf('\r\n\r\n');
				if (end !== -1) headLength = end + 4;
			}
			bytes += chunk.length;
		});
		const ended = await new Promise<boolean>((resolve) => {
			socket.on('end', () => resolve(true));
			socket.on('error', () => resolve(false));
			setTimeout(() => resolve(false), 15_000);
		});
		socket.destroy();
		assert.ok(ended, 'the server ended the connection rather than resetting it');
		assert.strictEqual(bytes - headLength, large.length);
	});

	it('tells onData when the connection closes before the body ends, after an early response', async () => {
		bodyEnds.length = 0;
		const socket = connect(port, '127.0.0.1', () =>
			socket.write('POST /answer-early HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nabc')
		);
		let data = '';
		socket.on('data', (chunk) => (data += chunk));
		await waitFor(() => data.endsWith('early'));
		socket.destroy();
		await waitFor(() => bodyEnds.length > 0);
		assert.deepStrictEqual(bodyEnds, ['aborted']);
	});

	it('leaves the abort of a pending response to onAborted', async () => {
		bodyEnds.length = 0;
		const socket = connect(port, '127.0.0.1', () =>
			socket.write('POST /still-pending HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nabc')
		);
		socket.on('error', () => {});
		await delay(50);
		socket.destroy();
		await waitFor(() => bodyEnds.length > 0);
		await delay(50);
		assert.deepStrictEqual(bodyEnds, ['onAborted']);
	});
});
