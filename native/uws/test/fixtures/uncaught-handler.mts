/* oxlint-disable unicorn/no-thenable -- these handlers return thenables on purpose */
import * as uws from '../../dist/index.js';
import { connect } from 'node:net';
import { tryEndBackedUp } from '../helpers.mts';

const big = Buffer.alloc(64 * 1024 * 1024, 'a');
const reported: string[] = [];
process.on('uncaughtException', (error) => reported.push(error.message));
process.on('unhandledRejection', (error) => reported.push((error as Error).message));

const app = uws
	.App()
	.get('/throw', () => {
		throw new Error('boom');
	})
	.route('get', '/batch-throw', () => {
		throw new Error('batch');
	})
	.ws('/ws-throw', {
		upgrade() {
			throw new Error('upgrade');
		},
	})
	.get('/async-reject', async () => {
		await Promise.resolve();
		throw new Error('async');
	})
	.ws('/ws-reject', {
		async upgrade() {
			await Promise.resolve();
			throw new Error('upgrade later');
		},
	})
	.route('get', '/reject', async () => {
		await Promise.resolve();
		throw new Error('later');
	})
	.route('get', '/getter', () => ({
		get then() {
			throw new Error('getter');
		},
	}))
	.route('get', '/subscribe', () => ({
		then() {
			throw new Error('subscribe');
		},
	}))
	.route('get', '/inert-call', () => ({
		then: Object.assign((_: unknown, reject: (error: Error) => void) => reject(new Error('inert')), {
			call() {},
		}),
	}))
	.route('get', '/ended', async (res) => {
		res.end('', true);
		await Promise.resolve();
		throw new Error('ended');
	})
	.get('/writable-throw', (res) => {
		if (tryEndBackedUp(res, big)[1]) {
			throw new Error('tryEnd sent the whole body at once');
		}
		res.onWritable(() => {
			throw new Error('writable');
		});
	})
	.post('/data-throw', (res) => {
		res.onData(() => {
			throw new Error('data');
		});
	})
	.get('/ok', (res) => res.end('ok'));
app.listen('127.0.0.1', 0, async (socket) => {
	const port = uws.us_socket_local_port(socket as uws.ListenSocket);
	const outcome = (path: string, headers = '', method = 'GET') =>
		new Promise<string>((resolve, reject) => {
			const client = connect(port, '127.0.0.1', () =>
				client.write(`${method} ${path} HTTP/1.1\r\nHost: x\r\n${headers}\r\n`)
			);
			const timer = setTimeout(() => {
				client.destroy();
				reject(new Error(`${path} was neither answered nor closed`));
			}, 10_000);
			let data = '';
			client.on('data', (chunk) => (data += chunk));
			client.on('close', () => {
				clearTimeout(timer);
				resolve(data === '' ? 'closed' : 'answered');
			});
		});
	const upgrade =
		'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n';
	const outcomes: string[] = [];
	for (const [path, headers] of [['/throw'], ['/batch-throw'], ['/ws-throw', upgrade]]) {
		outcomes.push(await outcome(path!, headers));
	}
	for (const [path, headers, method] of [
		['/reject'],
		['/async-reject'],
		['/ws-reject', upgrade],
		['/getter'],
		['/subscribe'],
		['/inert-call'],
		['/ended'],
		['/writable-throw'],
		['/data-throw', 'Content-Length: 4\r\n\r\nabcd', 'POST'],
	]) {
		outcomes.push(await outcome(path!, headers, method));
	}
	const until = Date.now() + 10_000;
	while (reported.length < 12) {
		if (Date.now() > until) throw new Error(`${reported.length} of 12 errors reported: ${reported}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	const body = await (await fetch(`http://127.0.0.1:${port}/ok`)).text();
	console.log(`${reported.join(',')} ${outcomes} then ${body}`);
	app.close();
});
