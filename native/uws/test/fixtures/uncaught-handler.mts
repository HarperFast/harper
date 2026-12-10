/* oxlint-disable unicorn/no-thenable -- these handlers return thenables on purpose */
import * as uws from '../../dist/index.js';
import { connect } from 'node:net';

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
	.get('/ok', (res) => res.end('ok'));
app.listen('127.0.0.1', 0, async (socket) => {
	const port = uws.us_socket_local_port(socket as uws.ListenSocket);
	const outcome = (path: string, headers = '') =>
		new Promise<string>((resolve) => {
			const client = connect(port, '127.0.0.1', () =>
				client.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n${headers}\r\n`)
			);
			let data = '';
			client.on('data', (chunk) => (data += chunk));
			client.on('close', () => resolve(data === '' ? 'closed' : 'answered'));
		});
	const upgrade =
		'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n';
	const outcomes: string[] = [];
	for (const [path, headers] of [['/throw'], ['/batch-throw'], ['/ws-throw', upgrade]]) {
		outcomes.push(await outcome(path!, headers));
	}
	for (const [path, headers] of [
		['/reject'],
		['/async-reject'],
		['/ws-reject', upgrade],
		['/getter'],
		['/subscribe'],
		['/inert-call'],
		['/ended'],
	]) {
		outcomes.push(await outcome(path!, headers));
	}
	while (reported.length < 10) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	const body = await (await fetch(`http://127.0.0.1:${port}/ok`)).text();
	console.log(`${reported.join(',')} ${outcomes} then ${body}`);
	app.close();
});
