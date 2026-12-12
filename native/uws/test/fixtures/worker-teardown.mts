import * as uws from '../../dist/index.js';
import { once } from 'node:events';
import { connect } from 'node:net';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

// Runs in its own process, since a worker torn down with live libuv handles aborts the process.
if (isMainThread) {
	const mode = process.argv[2];
	const worker = new Worker(new URL(import.meta.url), { workerData: mode });
	const messages: unknown[] = [];
	worker.on('message', (message) => messages.push(message));
	const next = async (count: number) => {
		const until = Date.now() + 10_000;
		while (messages.length < count) {
			if (Date.now() > until) throw new Error(`the worker sent ${messages.length} of ${count} messages`);
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		return messages[count - 1];
	};
	const port = (await next(1)) as number;
	if (mode === 'exit-in-message' || mode === 'exit-in-body') {
		// One write, so the second payload usually shares the read the worker exits in.
		const exited = once(worker, 'exit', { signal: AbortSignal.timeout(10_000) });
		const socket = connect(port, '127.0.0.1');
		socket.on('error', () => {});
		if (mode === 'exit-in-body') {
			socket.write(
				'POST /body HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n3\r\ndef\r\n0\r\n\r\n'
			);
		} else {
			socket.write(
				'GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
					'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
			);
			await once(socket, 'data');
			// Masked text frames with a zero key, so each payload goes out as written.
			const frame = (text: string) =>
				Buffer.concat([Buffer.from([0x81, 0x80 | text.length, 0, 0, 0, 0]), Buffer.from(text)]);
			socket.write(Buffer.concat([frame('first'), frame('second')]));
		}
		await exited;
		console.log('survived');
		process.exit(0);
	}
	if (mode === 'terminate-after-early-response') {
		// The response ends before its body has arrived, so teardown closes a connection whose body is cut off.
		const socket = connect(port, '127.0.0.1', () =>
			socket.write('POST /early HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nabcdefghij')
		);
		socket.on('error', () => {});
		await next(2);
	} else if (mode !== 'idle') {
		const held = connect(port, '127.0.0.1', () => held.write('GET /hold HTTP/1.1\r\nHost: x\r\n\r\n'));
		held.on('error', () => {});
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		await new Promise((resolve, reject) => {
			ws.onopen = resolve;
			ws.onerror = reject;
			setTimeout(() => reject(new Error('the WebSocket did not open')), 10_000).unref();
		});
		await next(2);
	}
	const exited = once(worker, 'exit', { signal: AbortSignal.timeout(10_000) });
	if (mode === 'exit') {
		worker.postMessage('exit');
	} else {
		await worker.terminate();
	}
	await exited;
	console.log('survived');
	process.exit(0);
} else {
	const app = uws.App();
	app.get('/hold', (res) => {
		res.onAborted(() => {});
		parentPort!.postMessage('held');
	});
	app.post('/body', (res) => {
		res.onAborted(() => {});
		res.onData(() => {
			if (workerData === 'exit-in-body') {
				process.exit(0);
			}
		});
	});
	app.post('/early', (res) => {
		res.onAborted(() => {});
		res.onData(() => {});
		res.end('early');
		parentPort!.postMessage('early');
	});
	app.ws('/ws', {
		message: () => {
			if (workerData === 'exit-in-message') {
				process.exit(0);
			}
		},
		close: () => {},
	});
	app.listen('127.0.0.1', 0, (socket) => {
		parentPort!.postMessage(uws.us_socket_local_port(socket as uws.ListenSocket));
	});
	parentPort!.on('message', () => process.exit(0));
}
