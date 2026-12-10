import { listen, uws } from './helpers.mts';
import assert from 'node:assert';
import { connect } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

/** Requests `path` on a fresh connection and counts the reply's bytes, keeping none of them. */
function replyLength(port: number, path: string): Promise<number> {
	return new Promise((resolve, reject) => {
		let length = 0;
		const socket = connect(port, '127.0.0.1', () =>
			socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)
		);
		socket.on('data', (chunk) => {
			length += chunk.length;
		});
		socket.on('end', () => resolve(length));
		socket.on('error', reject);
	});
}

describe('memory', () => {
	const app = uws.App();
	const body = 'b'.repeat(1024 * 1024);
	let port: number;
	let listenSocket: uws.ListenSocket;

	app.get('/large', (res) => {
		res.end(body);
	});

	before(async () => {
		({ port, socket: listenSocket } = await listen(app));
	});
	after(() => {
		uws.us_listen_socket_close(listenSocket);
		app.close();
	});

	it('frees a string larger than the scratch buffer once the call returns', async () => {
		for (let index = 0; index < 20; index++) {
			await replyLength(port, '/large');
		}
		gc();
		const start = process.memoryUsage().rss;
		for (let index = 0; index < 256; index++) {
			assert((await replyLength(port, '/large')) > body.length, 'the reply carries the whole body');
		}
		gc();
		// Keeping each copy would grow RSS by 256 MiB.
		const growth = process.memoryUsage().rss - start;
		assert(growth < 128 * 1024 * 1024, `RSS grew ${(growth / 1048576).toFixed(1)} MiB`);
	});
});
