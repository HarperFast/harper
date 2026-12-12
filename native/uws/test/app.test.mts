import { listen, rawRequest, uws, waitFor } from './helpers.mts';
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

async function collected(refs: WeakRef<object>[]): Promise<boolean> {
	for (let attempt = 0; attempt < 20 && refs.some((ref) => ref.deref()); attempt++) {
		await new Promise((resolve) => setImmediate(resolve));
		gc();
	}
	return refs.every((ref) => ref.deref() === undefined);
}

describe('App lifetime', () => {
	it('releases a closed app and its handlers once nothing references them', async () => {
		const refs: WeakRef<object>[] = [];
		await (async () => {
			const app = uws.App();
			// Each handler reaches the app, so only dropping them from the dispatch tables frees it.
			const handler = (res: uws.HttpResponse) => res.end(typeof app);
			const batch = (res: uws.HttpResponse) => res.respond('200 OK', typeof app);
			const behavior = { open: () => app };
			app.get('/plain', handler).route('get', '/batch', batch).ws('/ws', behavior);
			const { port } = await listen(app);
			assert.strictEqual(await (await fetch(`http://127.0.0.1:${port}/plain`)).text(), 'object');
			assert.strictEqual(await (await fetch(`http://127.0.0.1:${port}/batch`)).text(), 'object');
			app.close();
			refs.push(new WeakRef(app), new WeakRef(handler), new WeakRef(batch), new WeakRef(behavior));
		})();
		assert(await collected(refs));
	});

	it('keeps serving an app nothing references', async () => {
		let port = 0;
		let socket: uws.ListenSocket | undefined;
		await (async () => {
			const app = uws.App().get('/alive', (res) => res.end('alive'));
			({ port, socket } = await listen(app));
		})();
		for (let attempt = 0; attempt < 5; attempt++) {
			gc();
			await new Promise((resolve) => setImmediate(resolve));
		}
		const reply = await rawRequest(port, 'GET /alive HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
		uws.us_listen_socket_close(socket!);
		assert.match(reply, /\r\n\r\nalive$/);
	});

	it('frees an unreferenced app once its last listener and connection have closed', async () => {
		let port = 0;
		let socket: uws.ListenSocket | undefined;
		const refs: WeakRef<object>[] = [];
		await (async () => {
			const handler = (res: uws.HttpResponse) => res.end('alive');
			const app = uws.App().get('/alive', handler);
			({ port, socket } = await listen(app));
			refs.push(new WeakRef(handler));
		})();
		const client = connect(port, '127.0.0.1');
		let replies = '';
		client.on('data', (chunk) => (replies += chunk));
		const ask = async (count: number) => {
			client.write('GET /alive HTTP/1.1\r\nHost: x\r\n\r\n');
			await waitFor(() => replies.split('alive').length > count);
		};
		await ask(1);
		uws.us_listen_socket_close(socket!);
		// Past the check interval, the open connection still keeps the app and its handler.
		await new Promise((resolve) => setTimeout(resolve, 1200));
		gc();
		await ask(2);
		assert(refs[0].deref());
		client.destroy();
		await waitFor(() => {
			gc();
			return refs[0].deref() === undefined;
		}, 5000);
	});

	it('frees an app its own handlers reference once its listeners and connections have closed', async () => {
		let port = 0;
		let socket: uws.ListenSocket | undefined;
		const refs: WeakRef<object>[] = [];
		await (async () => {
			const app = uws.App();
			app.get('/alive', (res) => res.end(typeof app));
			app.ws('/ws', { message: (ws) => ws.send(typeof app) });
			({ port, socket } = await listen(app));
			refs.push(new WeakRef(app));
		})();
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		await new Promise((resolve, reject) => {
			ws.onopen = resolve;
			ws.onerror = reject;
		});
		const plain = await rawRequest(port, 'GET /alive HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
		assert.match(plain, /\r\n\r\nobject$/);
		uws.us_listen_socket_close(socket!);
		// Past the check interval, the open WebSocket still keeps the app serving.
		await new Promise((resolve) => setTimeout(resolve, 1200));
		gc();
		const reply = new Promise((resolve) => (ws.onmessage = (event) => resolve(event.data)));
		ws.send('ping');
		assert.strictEqual(await reply, 'object');
		assert(refs[0].deref());
		ws.close();
		await waitFor(() => {
			gc();
			return refs[0].deref() === undefined;
		}, 5000);
	});

	it('refuses changes from callbacks that close() runs, and listens again after it', async () => {
		const app = uws.App();
		const attempts: string[] = [];
		const attempt = (name: string, change: () => unknown) => {
			try {
				change();
				attempts.push(`${name}: ok`);
			} catch (error) {
				attempts.push(`${name}: ${(error as Error).message}`);
			}
		};
		app.get('/hold', (res) => {
			res.onAborted(() => {
				attempt('listen', () => app.listen('127.0.0.1', 0, () => {}));
				attempt('get', () => app.get('/late', () => {}));
				attempt('close', () => app.close());
			});
		});
		app.ws('/ws', {
			close: () => {
				attempt('ws', () => app.ws('/late', {}));
				attempt('route', () => app.route('get', '/late-batch', () => {}));
			},
		});
		let { port } = await listen(app);
		const held = connect(port, '127.0.0.1', () => held.write('GET /hold HTTP/1.1\r\nHost: x\r\n\r\n'));
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		await new Promise((resolve, reject) => {
			ws.onopen = resolve;
			ws.onerror = reject;
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		app.close();
		held.destroy();
		const refused = 'uWS.App cannot be changed from a callback that its close() runs';
		assert.deepStrictEqual(attempts.sort(), [
			'close: ok',
			`get: ${refused}`,
			`listen: ${refused}`,
			`route: ${refused}`,
			`ws: ${refused}`,
		]);
		app.get('/again', (res) => res.end('again'));
		({ port } = await listen(app));
		assert.strictEqual(await (await fetch(`http://127.0.0.1:${port}/again`)).text(), 'again');
		app.close();
	});

	it('listens again after close', async () => {
		const app = uws.App().get('/again', (res) => res.end('again'));
		let { port } = await listen(app);
		app.close();
		({ port } = await listen(app));
		assert.strictEqual(await (await fetch(`http://127.0.0.1:${port}/again`)).text(), 'again');
		app.close();
	});

	it('shares a port unless a listener asks for it exclusively', async () => {
		const probe = uws.App();
		const { port } = await listen(probe);
		probe.close();
		// A listener on a given port lets later ones share it, which an exclusive one refuses.
		const listenOn = (app: uws.TemplatedApp, options: number) =>
			new Promise((resolve) => app.listen('127.0.0.1', port, options, resolve));
		const apps = [uws.App(), uws.App(), uws.App()];
		try {
			assert(await listenOn(apps[0]!, 0));
			assert(await listenOn(apps[1]!, 0));
			assert.strictEqual(await listenOn(apps[2]!, uws.LIBUS_LISTEN_EXCLUSIVE_PORT), false);
		} finally {
			for (const app of apps) {
				app.close();
			}
		}
	});

	it('refuses a Unix socket path too long for the platform', async () => {
		const path = join(tmpdir(), 'x'.repeat(200) + '.sock');
		const app = uws.App();
		assert.strictEqual(await new Promise((resolve) => app.listen_unix(resolve, path)), false);
		app.close();
	});

	it('refuses a route added while a request is dispatched, and takes it in a later turn', async () => {
		const app = uws.App();
		const errors: string[] = [];
		const addRoute = () => {
			try {
				app.get('/added', (res) => res.end('added'));
			} catch (error) {
				errors.push((error as Error).message);
			}
		};
		app.get('/add', async (res) => {
			res.onAborted(() => {});
			addRoute();
			// A reaction the handler queued runs before uWebSockets finishes dispatching.
			await Promise.resolve();
			addRoute();
			await new Promise(setImmediate);
			addRoute();
			res.end('ok');
		});
		const { port } = await listen(app);
		assert.strictEqual(await (await fetch(`http://127.0.0.1:${port}/add`)).text(), 'ok');
		assert.strictEqual(errors.length, 2);
		for (const message of errors) {
			assert.match(message, /cannot add a route while uWebSockets dispatches a request/);
		}
		assert.strictEqual(await (await fetch(`http://127.0.0.1:${port}/added`)).text(), 'added');
		app.close();
	});

	it('refuses a route added from the open of a WebSocket route with no upgrade handler', async () => {
		const app = uws.App();
		const errors: string[] = [];
		app.ws('/ws', {
			open: (ws) => {
				try {
					app.get('/added', (res) => res.end('added'));
				} catch (error) {
					errors.push((error as Error).message);
				}
				ws.end(1000);
			},
		});
		const { port } = await listen(app);
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		await new Promise((resolve) => (ws.onclose = resolve));
		assert.match(errors[0]!, /cannot add a route while uWebSockets dispatches a request/);
		app.close();
	});

	it('keeps no handler from a rejected registration', async () => {
		const app = uws.App();
		const refs: WeakRef<object>[] = [];
		(() => {
			const behavior = { idleTimeout: 3, open: () => {} };
			assert.throws(() => app.ws('/ws', behavior), RangeError);
			const handler = () => {};
			assert.throws(() => app.get(1 as unknown as string, handler), /Text and data/);
			refs.push(new WeakRef(behavior), new WeakRef(handler));
		})();
		await listen(app);
		assert(await collected(refs));
		app.close();
	});

	it('rejects an app id that is not an integer naming a live app at the native boundary', () => {
		const native = createRequire(import.meta.url)('#binding');
		const id = native.appCreate();
		try {
			assert.strictEqual(typeof native.appIdle(id), 'boolean');
			for (const bad of [id + 0.5, Number.NaN, -1, 2 ** 32 + id, String(id)]) {
				assert.throws(() => native.appIdle(bad), /Invalid app/, String(bad));
			}
		} finally {
			native.appFree(id);
		}
	});
});
