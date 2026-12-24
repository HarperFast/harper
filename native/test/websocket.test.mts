import { listen, rawRequest, uws, waitFor } from './helpers.mts';
import assert from 'node:assert';
import { after, before, describe, it } from 'node:test';

interface SocketData {
	url: string;
	protocol: string;
}

describe('WebSocket', () => {
	const app = uws.App();
	let port: number;
	let listenSocket: uws.ListenSocket;
	const seen: {
		openUrl?: string;
		openAddress?: string;
		close?: [number, string];
		sendAfterClose?: string;
		defaultOpened?: boolean;
		defaultAddress?: string;
		defaultClosed?: number;
		badContextAborted?: boolean;
		badContextErrors?: string[];
		badCodes?: string[];
		forged?: string[];
		shortUpgrade?: string;
		getterReads: Record<string, number>;
		getterClosed?: boolean;
		lateAborted?: string;
		transferred?: ArrayBuffer;
		options?: unknown[];
		upgrades: number;
		reopened?: boolean;
		pings?: string[];
		badReasons?: string[];
	} = { badContextErrors: [], getterReads: {}, upgrades: 0 };

	app.ws<SocketData>('/ws', {
		maxPayloadLength: 1024 * 1024,
		upgrade: (res, req, context) => {
			firstContext ??= context;
			res.upgrade(
				{ url: req.getUrl(), protocol: req.getHeader('sec-websocket-protocol') },
				req.getHeader('sec-websocket-key'),
				req.getHeader('sec-websocket-protocol'),
				req.getHeader('sec-websocket-extensions'),
				context
			);
		},
		open: (ws) => {
			seen.openUrl = ws.getUserData().url;
			seen.openAddress = Buffer.from(ws.getRemoteAddress()).toString('hex');
		},
		message: (ws, message, isBinary) => {
			const text = Buffer.from(message).toString();
			if (text === 'bad-codes') {
				for (const code of [Number.NaN, -1, 0, 999, 1004, 1005, 1006, 1015, 1016, 2999, 5000, 65536, 1000.5]) {
					try {
						ws.end(code);
					} catch (error) {
						seen.badCodes = [...(seen.badCodes ?? []), (error as Error).name];
					}
				}
				for (const handle of [ws.handle + 0.5, 2 ** 64]) {
					try {
						new uws.WebSocket(handle, undefined, {}).send('forged');
					} catch (error) {
						seen.forged = [...(seen.forged ?? []), (error as Error).message];
					}
				}
			} else if (text === 'bad-reasons') {
				seen.badReasons = [];
				for (const reason of [Buffer.alloc(124, 0x61), 'a'.repeat(124), 'é'.repeat(62)]) {
					try {
						ws.end(1000, reason);
						seen.badReasons.push('ended');
					} catch (error) {
						seen.badReasons.push((error as Error).name);
					}
				}
				ws.send('reasons-checked');
			} else if (text === 'end-max-reason') {
				ws.end(1000, `${'é'.repeat(61)}a`);
			} else if (text === 'pings') {
				seen.pings = [];
				// 125 bytes, 126 bytes, and 63 characters that are 126 bytes in UTF-8
				for (const payload of [Buffer.alloc(125), Buffer.alloc(126), 'é'.repeat(63)]) {
					try {
						ws.ping(payload);
						seen.pings.push('sent');
					} catch (error) {
						seen.pings.push((error as Error).name);
					}
				}
				ws.send('pinged');
			} else if (text === 'falsy') {
				ws.send('falsy', 0 as unknown as boolean);
			} else if (text === 'bye') {
				ws.end(4001, 'done');
			} else {
				ws.send(`echo:${text}`, isBinary);
			}
		},
		close: (ws, code, message) => {
			seen.close = [code, Buffer.from(message).toString()];
			try {
				ws.send('after close');
			} catch {
				seen.sendAfterClose = 'threw';
			}
		},
	});
	let firstContext: uws.UpgradeContext | undefined;
	app.ws('/bad-context', {
		upgrade: (res, req, context) => {
			const key = req.getHeader('sec-websocket-key');
			for (const [attemptKey, other] of [
				['short', context],
				[key, { context }],
				[key, listenSocket],
				[key, firstContext],
			] as const) {
				try {
					res.upgrade({}, attemptKey, '', '', other as uws.UpgradeContext);
					seen.badContextErrors!.push('upgraded');
				} catch (error) {
					seen.badContextErrors!.push((error as Error).message);
				}
			}
			try {
				uws.us_listen_socket_close(context);
			} catch (error) {
				seen.badContextErrors!.push((error as Error).message);
			}
			res.onAborted(() => {
				seen.badContextAborted = true;
			});
		},
	});
	app.ws('/short-upgrade', {
		upgrade: (res, req, context) => {
			const key = req.getHeader('sec-websocket-key');
			res.tryEnd('a', 3);
			try {
				res.upgrade({}, key, '', '', context);
				seen.shortUpgrade = 'upgraded';
			} catch (error) {
				seen.shortUpgrade = (error as Error).message;
			}
			res.tryEnd('bc', 3);
		},
	});
	app.ws('/default-upgrade', {
		open: (ws) => {
			seen.defaultOpened = typeof ws.getUserData() === 'object';
			seen.defaultAddress = Buffer.from(ws.getRemoteAddress()).toString('hex');
			ws.send('hello');
		},
		close: (ws, code) => {
			seen.defaultClosed = code;
		},
	});
	app.ws<uws.HttpResponse>('/response-data', {
		upgrade: (res, req, context) => {
			res.upgrade(res, req.getHeader('sec-websocket-key'), '', '', context);
		},
		open: (ws) => {
			try {
				ws.getUserData().onAborted(() => {});
				seen.lateAborted = 'registered';
			} catch (error) {
				seen.lateAborted = (error as Error).message;
			}
			ws.end(1000);
		},
	});
	app.ws('/transfer', {
		message: (ws, message) => {
			seen.transferred ??= (message as ArrayBuffer & { transfer(): ArrayBuffer }).transfer();
			ws.send('ack');
		},
	});
	app.ws('/options', {
		maxPayloadLength: 1024,
		open(ws) {
			seen.options = [ws.behavior.maxPayloadLength, this.maxPayloadLength];
			ws.end(1000);
		},
	});
	app.ws('/mutable-upgrade', {
		upgrade: (res, req, context) => {
			seen.upgrades++;
			res.upgrade({}, req.getHeader('sec-websocket-key'), '', '', context);
		},
		open: (ws) => {
			seen.reopened = seen.upgrades === 2;
			ws.behavior.upgrade = undefined;
			ws.end(1000);
		},
	});
	const changing = (name: string, values: unknown[]) => ({
		enumerable: true,
		get: () => {
			const reads = (seen.getterReads[name] ?? 0) + 1;
			seen.getterReads[name] = reads;
			return values[Math.min(reads, values.length) - 1];
		},
	});
	app.ws(
		'/getters',
		Object.defineProperties({} as uws.WebSocketBehavior<unknown>, {
			open: changing('open', [(ws: uws.WebSocket<unknown>) => ws.send('opened')]),
			message: changing('message', [undefined, () => {}, 'not a function']),
			close: changing('close', [() => (seen.getterClosed = true), 'not a function']),
		})
	);

	before(async () => {
		({ port, socket: listenSocket } = await listen(app));
	});
	after(() => {
		uws.us_listen_socket_close(listenSocket);
		app.close();
	});

	it('upgrades with user data, echoes messages and ends with a code', async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['harper']);
		const received: string[] = [];
		const closed = new Promise<[number, string]>((resolve) => {
			ws.onclose = (event) => resolve([event.code, event.reason]);
		});
		await new Promise((resolve, reject) => {
			ws.onopen = resolve;
			ws.onerror = reject;
		});
		assert.strictEqual(ws.protocol, 'harper');
		ws.onmessage = (event) => received.push(event.data);
		ws.send('one');
		ws.send('bad-codes');
		ws.send('falsy');
		ws.send('two');
		await waitFor(() => received.length === 3);
		ws.send('bye');
		const [code, reason] = await closed;
		assert.deepStrictEqual(received, ['echo:one', 'falsy', 'echo:two']);
		assert.strictEqual(code, 4001);
		assert.strictEqual(reason, 'done');
		await waitFor(() => seen.close !== undefined);
		assert.strictEqual(seen.openUrl, '/ws');
		// IPv4 loopback, possibly IPv4-mapped IPv6.
		assert.match(seen.openAddress!, /7f000001$/);
		assert.deepStrictEqual(seen.close, [4001, 'done']);
		assert.strictEqual(seen.sendAfterClose, 'threw');
		assert.deepStrictEqual(seen.badCodes, Array(13).fill('RangeError'));
		assert.deepStrictEqual(seen.forged, Array(2).fill('Invalid access of closed uWS.WebSocket/SSLWebSocket.'));
	});

	it('refuses a close reason over 123 bytes, keeps the connection usable, and accepts 123 bytes', async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		const received: string[] = [];
		const closed = new Promise<[number, string]>((resolve) => {
			ws.onclose = (event) => resolve([event.code, event.reason]);
		});
		await new Promise((resolve, reject) => {
			ws.onopen = resolve;
			ws.onerror = reject;
		});
		ws.onmessage = (event) => received.push(event.data);
		ws.send('bad-reasons');
		ws.send('after');
		await waitFor(() => received.length === 2);
		assert.deepStrictEqual(received, ['reasons-checked', 'echo:after']);
		assert.deepStrictEqual(seen.badReasons, ['RangeError', 'RangeError', 'RangeError']);
		ws.send('end-max-reason');
		const [code, reason] = await closed;
		assert.strictEqual(code, 1000);
		assert.strictEqual(reason, `${'é'.repeat(61)}a`);
	});

	it('refuses a ping over 125 bytes and keeps the connection usable', async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		const received: string[] = [];
		await new Promise((resolve, reject) => {
			ws.onopen = resolve;
			ws.onerror = reject;
		});
		ws.onmessage = (event) => received.push(event.data);
		ws.send('pings');
		ws.send('after');
		await waitFor(() => received.length === 2);
		assert.deepStrictEqual(received, ['pinged', 'echo:after']);
		assert.deepStrictEqual(seen.pings, ['sent', 'RangeError', 'RangeError']);
		ws.close();
	});

	it('echoes binary messages as binary', async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		ws.binaryType = 'arraybuffer';
		await new Promise((resolve, reject) => {
			ws.onopen = resolve;
			ws.onerror = reject;
		});
		const reply = new Promise<ArrayBuffer>((resolve) => {
			ws.onmessage = (event) => resolve(event.data);
		});
		ws.send(new Uint8Array([104, 105]));
		assert.strictEqual(Buffer.from(await reply).toString(), 'echo:hi');
		ws.close();
	});

	it('upgrades without an upgrade handler, and ignores messages without a message handler', async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/default-upgrade`);
		const message = await new Promise<string>((resolve, reject) => {
			ws.onmessage = (event) => resolve(event.data);
			ws.onerror = reject;
		});
		assert.strictEqual(message, 'hello');
		assert.strictEqual(seen.defaultOpened, true);
		assert.match(seen.defaultAddress!, /7f000001$/);
		ws.send('ignored');
		ws.send(new Uint8Array(1000));
		ws.close(4002);
		await waitFor(() => seen.defaultClosed !== undefined);
		assert.strictEqual(seen.defaultClosed, 4002);
	});

	it('reads each callback of a behavior once, when the route is added', async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/getters`);
		const message = await new Promise<string>((resolve, reject) => {
			ws.onmessage = (event) => resolve(event.data);
			ws.onerror = reject;
		});
		assert.strictEqual(message, 'opened');
		ws.send('ignored');
		ws.close();
		await waitFor(() => seen.getterClosed === true);
		assert.deepStrictEqual(seen.getterReads, { open: 1, message: 1, close: 1 });
	});

	it('refuses onAborted on a response that upgraded, from the open it runs', async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/response-data`);
		await new Promise((resolve) => {
			ws.onclose = resolve;
		});
		assert.strictEqual(
			seen.lateAborted,
			'uWS.HttpResponse must not be accessed after uWS.HttpResponse.onAborted callback, or after a successful response.'
		);
	});

	it('lets a message handler keep a message it transfers', async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/transfer`);
		await new Promise((resolve, reject) => {
			ws.onopen = resolve;
			ws.onerror = reject;
		});
		let acks = 0;
		ws.onmessage = () => acks++;
		const first = 'first message '.repeat(8);
		ws.send(first);
		await waitFor(() => acks === 1);
		for (let index = 0; index < 20; index++) {
			ws.send('Z'.repeat(first.length + index));
		}
		await waitFor(() => acks === 21);
		ws.close();
		assert.strictEqual(Buffer.from(seen.transferred!).toString(), first);
	});

	it('passes callbacks the behavior they were configured on', async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/options`);
		await new Promise((resolve) => {
			ws.onclose = resolve;
		});
		assert.deepStrictEqual(seen.options, [1024, 1024]);
	});

	it('keeps the callbacks a route was added with when its behavior changes', { timeout: 5000 }, async () => {
		for (let attempt = 0; attempt < 2; attempt++) {
			const ws = new WebSocket(`ws://127.0.0.1:${port}/mutable-upgrade`);
			await new Promise((resolve, reject) => {
				ws.onclose = resolve;
				ws.onerror = reject;
			});
		}
		assert.strictEqual(seen.upgrades, 2);
		assert.strictEqual(seen.reopened, true);
	});

	it('leaves a response pending when its upgrade is refused', async () => {
		await rawRequest(
			port,
			'GET /bad-context HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
				'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
			{ holdMs: 100 }
		);
		assert.strictEqual(seen.badContextErrors!.length, 5);
		assert.match(seen.badContextErrors![0], /24-byte Sec-WebSocket-Key/);
		assert.match(seen.badContextErrors![1], /requires the context/);
		assert.match(seen.badContextErrors![2], /requires the context/);
		assert.match(seen.badContextErrors![3], /this response's upgrade handler/);
		assert.match(seen.badContextErrors![4], /Expected a listen socket/);
		await waitFor(() => seen.badContextAborted === true);
	});

	it('refuses to upgrade a response that tryEnd left short', async () => {
		const reply = await rawRequest(
			port,
			'GET /short-upgrade HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
				'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
			{ until: /\r\n\r\nabc$/ }
		);
		assert.match(reply, /^HTTP\/1\.1 200 OK\r\n[\s\S]*Content-Length: 3\r\n\r\nabc$/);
		assert.strictEqual(seen.shortUpgrade, 'A response that tryEnd left short must be finished with tryEnd');
	});

	it('rejects options uWebSockets cannot take instead of aborting', () => {
		const other = uws.App();
		for (const idleTimeout of [1, 7, 961, 8.5, -1, Number.NaN, '30' as unknown as number]) {
			assert.throws(() => other.ws('/bad', { idleTimeout }), RangeError, String(idleTimeout));
		}
		assert.throws(() => other.ws('/bad', { maxPayloadLength: -1 }), RangeError);
		assert.throws(() => other.ws('/bad', { maxBackpressure: 2 ** 32 }), RangeError);
		assert.throws(() => other.ws('/bad', { compression: 1 }), RangeError);
		for (const port of [-1, 65536, Number.NaN, 80.5, '80' as unknown as number]) {
			assert.throws(() => other.listen('127.0.0.1', port, () => {}), RangeError, String(port));
		}
		const listen = other.listen as (...args: unknown[]) => unknown;
		assert.throws(() => listen(0, '1', () => {}), RangeError);
		assert.throws(() => listen(0, null, () => {}), RangeError);
		for (const args of [[0], ['127.0.0.1', 0], ['127.0.0.1', 0, 0, 0, () => {}], ['80', () => {}]]) {
			assert.throws(() => listen(...args), TypeError, JSON.stringify(args));
		}
		assert.throws(() => other.listen_unix(undefined as unknown as () => void, 'x.sock'), TypeError);
		assert.throws(() => other.listen_unix(() => {}, undefined as unknown as string), Error);
		other.ws('/zero', { idleTimeout: 0, compression: uws.DISABLED });
		other.ws('/low', { idleTimeout: 8 });
		other.ws('/high', { idleTimeout: 960, maxBackpressure: 2 ** 32 - 1 });
		other.close();
	});
});
