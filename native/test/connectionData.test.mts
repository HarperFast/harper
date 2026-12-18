import { listen, uws, waitFor } from './helpers.mts';
import assert from 'node:assert';
import { connect, type Socket } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

describe('connection data', () => {
	const app = uws.App();
	let port: number;
	let created = 0;
	const seen: object[] = [];
	let released = 0;
	const registry = new FinalizationRegistry(() => released++);
	let upgradeSaw: object | undefined;

	/** The connection's value, made on its first request. */
	const connectionValue = (res: uws.HttpResponse) => {
		let value = res.getConnectionData();
		if (value === undefined) {
			value = { id: ++created };
			registry.register(value, null);
			res.setConnectionData(value);
		}
		return value;
	};
	app.get('/value', (res) => {
		const value = connectionValue(res);
		seen.push(value);
		res.end(String((value as { id: number }).id));
	});
	app.get('/replace', (res) => {
		res.setConnectionData({ replaced: true });
		res.end('replaced');
	});
	app.get('/clear', (res) => {
		res.setConnectionData(undefined);
		res.end(String(res.getConnectionData()));
	});
	app.get('/refuse', (res) => {
		let message = '';
		try {
			res.setConnectionData(1 as unknown as object);
		} catch (error) {
			message = (error as Error).message;
		}
		res.end(message);
	});
	app.ws('/ws', {
		upgrade: (res, req, context) => {
			upgradeSaw = res.getConnectionData();
			res.upgrade({}, req.getHeader('sec-websocket-key'), '', '', context);
		},
	});

	/** Sends each request on one connection, waiting for each reply; resolves with the replies' bodies. */
	function onOneConnection(paths: string[], keep?: (socket: Socket) => void): Promise<string[]> {
		return new Promise((resolve, reject) => {
			const socket = connect(port, '127.0.0.1');
			const bodies: string[] = [];
			let pending = '';
			const next = () => {
				const path = paths[bodies.length];
				if (path === undefined) {
					if (keep) {
						socket.removeAllListeners('data');
						keep(socket);
					} else socket.destroy();
					return resolve(bodies);
				}
				socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`);
			};
			socket.on('data', (chunk) => {
				pending += chunk;
				const headEnd = pending.indexOf('\r\n\r\n');
				if (headEnd === -1) return;
				const length = +/content-length: (\d+)/i.exec(pending.slice(0, headEnd))![1];
				const end = headEnd + 4 + length;
				if (pending.length < end) return;
				bodies.push(pending.slice(headEnd + 4, end));
				pending = pending.slice(end);
				next();
			});
			socket.on('error', reject);
			socket.on('connect', next);
		});
	}

	before(async () => {
		({ port } = await listen(app));
	});
	after(() => app.close());

	it('gives every request on a connection the value its first request set, and another connection its own', async () => {
		const [first, second] = await onOneConnection(['/value', '/value']);
		assert.strictEqual(first, second);
		assert.strictEqual(seen.at(-1), seen.at(-2));
		const [other] = await onOneConnection(['/value']);
		assert.notStrictEqual(other, first);
	});

	it('lets a request replace or clear the value', async () => {
		const [, , afterReplace, cleared, afterClear] = await onOneConnection([
			'/value',
			'/replace',
			'/value',
			'/clear',
			'/value',
		]);
		// /value read the replacing object, which has no id
		assert.strictEqual(afterReplace, 'undefined');
		assert.strictEqual(cleared, 'undefined');
		assert.match(afterClear, /^\d+$/);
	});

	it('refuses a value that is not an object or a function', async () => {
		const [message] = await onOneConnection(['/refuse']);
		assert.match(message, /object, a function or undefined/);
	});

	it('releases the value when the connection closes', async () => {
		const before = released;
		await onOneConnection(['/value']);
		seen.length = 0;
		await waitFor(() => {
			gc();
			return released > before;
		}, 10000);
	});

	it('shows the value to an upgrade request on the connection, then releases it with the HTTP state', async () => {
		let socket: Socket | undefined;
		await onOneConnection(['/value'], (kept) => (socket = kept));
		let value = seen.at(-1);
		const before = released;
		const switched = new Promise<string>((resolve) => {
			let head = '';
			socket!.on('data', (chunk) => {
				head += chunk;
				if (head.includes('\r\n\r\n')) resolve(head);
			});
		});
		socket!.write(
			'GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
				'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
		);
		assert.match(await switched, /^HTTP\/1\.1 101/);
		assert.strictEqual(upgradeSaw, value);
		value = upgradeSaw = undefined;
		seen.length = 0;
		// the WebSocket is still open: the HTTP state, and the value with it, ended at the upgrade
		await waitFor(() => {
			gc();
			return released > before;
		}, 10000);
		socket!.destroy();
	});
});
