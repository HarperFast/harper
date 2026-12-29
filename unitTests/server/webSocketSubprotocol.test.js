'use strict';

const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const WebSocket = require('ws');

const { server } = require('#src/server/Server');
require('#src/server/threads/threadServer');
const { uwsServeConfigs } = require('#src/server/http');
const { SERVERS, portServer } = require('#src/server/serverRegistry');
const { handleApplication: handleMqtt } = require('#src/server/mqtt');
const { handleApplication: handleRest } = require('#src/server/REST');
const { waitFor } = require('../waitFor.js');
const { offeredProtocols } = require('#src/server/serverHelpers/webSocketProtocol');

// server/http.ts keeps the server it made for each port for the life of the process, so these ports must not be ones
// another unit test file registers (serverGlobalCallerImpact.test.js starts at 19670, mqttDrainStopsAccepting at 19870).
let nextPort = 19770;

const listening = [];
function listenOnLoopback(httpServer) {
	return new Promise((resolve, reject) => {
		httpServer.once('error', reject);
		httpServer.listen(0, '127.0.0.1', () => {
			httpServer.off('error', reject);
			listening.push(httpServer);
			resolve(httpServer.address().port);
		});
	});
}

function withDeadline(promise, what, ms = 5000) {
	let timer;
	return Promise.race([
		promise,
		new Promise((resolve, reject) => {
			timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
		}),
	]).finally(() => clearTimeout(timer));
}

describe('WebSocket subprotocol selection on a Node-served port', () => {
	let savedServers, savedUwsConfigs, savedPortServer;
	const clients = [];
	before(() => {
		savedServers = { ...SERVERS };
		savedUwsConfigs = { ...uwsServeConfigs };
		savedPortServer = new Map(portServer);
	});
	afterEach(() => {
		for (const client of clients) client.terminate();
		clients.length = 0;
	});
	after(() => {
		for (const httpServer of listening) httpServer.close();
		// before() may not have run
		if (savedServers) {
			for (const key of Object.keys(SERVERS)) delete SERVERS[key];
			Object.assign(SERVERS, savedServers);
		}
		if (savedUwsConfigs) {
			for (const key of Object.keys(uwsServeConfigs)) delete uwsServeConfigs[key];
			Object.assign(uwsServeConfigs, savedUwsConfigs);
		}
		if (savedPortServer) {
			portServer.clear();
			for (const [key, value] of savedPortServer) portServer.set(key, value);
		}
	});

	async function connect(registrations, offer) {
		const port = nextPort++;
		const seen = [];
		for (const subProtocol of registrations) {
			server.ws((ws, request) => seen.push(request.webSocketProtocol), { port, subProtocol });
		}
		const listenPort = await listenOnLoopback(SERVERS[port]);
		const client = new WebSocket(`ws://127.0.0.1:${listenPort}/subprotocol`, offer);
		clients.push(client);
		await withDeadline(
			new Promise((resolve, reject) => {
				client.once('open', resolve);
				client.once('error', reject);
			}),
			'the handshake'
		);
		await waitFor(() => seen.length > 0, 5000);
		return { client, seen };
	}

	it('selects the first offered token that a listener on the port registered', async () => {
		const { client, seen } = await connect(['harper-v2'], ['legacy', 'harper-v2']);

		assert.strictEqual(client.protocol, 'harper-v2');
		assert.deepStrictEqual(seen, ['harper-v2']);
	});

	it('takes registrations from every listener on the port, in the offer order', async () => {
		const { client, seen } = await connect([['a', 'b'], 'c'], ['x', 'c', 'a']);

		assert.strictEqual(client.protocol, 'c');
		assert.deepStrictEqual(seen, ['c']);
	});

	it('keeps answering with the first offered token when no offered token is registered', async () => {
		const { client, seen } = await connect(['harper-v2'], ['other', 'another']);

		assert.strictEqual(client.protocol, 'other');
		assert.deepStrictEqual(seen, [undefined]);
	});

	it('hands MQTT a connection that offers mqtt after another token, and the rest to the next listener', async () => {
		const port = nextPort++;
		const events = new EventEmitter();
		events.on('error', () => {});
		const taken = [];
		events.on('connection', () => taken.push('mqtt'));
		handleMqtt({
			options: { getAll: () => ({ webSocket: { port } }) },
			server: {
				ws: (listener, options) => server.ws(listener, options),
				socket: () => ({}),
				mqtt: { sessions: new Set(), events },
			},
		});
		server.ws(() => taken.push('next'), { port });
		const listenPort = await listenOnLoopback(SERVERS[port]);
		const open = async (offer) => {
			const client = new WebSocket(`ws://127.0.0.1:${listenPort}/`, offer);
			clients.push(client);
			await withDeadline(
				new Promise((resolve, reject) => {
					client.once('open', resolve);
					client.once('error', reject);
				}),
				'the handshake'
			);
			return client;
		};

		assert.strictEqual((await open(['other', 'mqtt'])).protocol, 'mqtt');
		await waitFor(() => taken.length >= 1, 5000);
		assert.strictEqual((await open(['other'])).protocol, 'other');
		await waitFor(() => taken.length >= 2, 5000);
		assert.deepStrictEqual(taken, ['mqtt', 'next']);
	});

	describe('REST applications that serve one route', () => {
		let routeId = 0;
		function restApplications(port, ...declared) {
			const urlPath = `/shared-rest-route-${routeId++}`;
			for (const subProtocol of declared) {
				handleRest({
					resources: { getMatch: () => undefined },
					options: { getAll: () => ({ port, ...(subProtocol && { subProtocol }) }) },
					routeFor: () => ({ host: undefined, urlPath }),
					server: { http: () => {}, ws: (listener, options) => server.ws(listener, { ...options, urlPath }) },
				});
			}
			return urlPath;
		}
		async function answered(port, urlPath, offer) {
			const listenPort = SERVERS[port].address()?.port ?? (await listenOnLoopback(SERVERS[port]));
			const client = new WebSocket(`ws://127.0.0.1:${listenPort}${urlPath}/thing`, offer);
			clients.push(client);
			await withDeadline(
				new Promise((resolve, reject) => {
					client.once('open', resolve);
					client.once('error', reject);
				}),
				'the handshake'
			);
			return client.protocol;
		}

		it('answers the tokens of an application that declares them after another started the route', async () => {
			const port = nextPort++;
			const urlPath = restApplications(port, undefined, 'harper-v2');
			assert.strictEqual(await answered(port, urlPath, ['legacy', 'harper-v2']), 'harper-v2');
		});

		it("answers every declaring application's tokens", async () => {
			const port = nextPort++;
			const urlPath = restApplications(port, 'harper-v1', 'harper-v2');
			assert.strictEqual(await answered(port, urlPath, ['legacy', 'harper-v1']), 'harper-v1');
			assert.strictEqual(await answered(port, urlPath, ['legacy', 'harper-v2']), 'harper-v2');
		});

		it('advertises no tokens for a route whose WebSocket registration failed', async () => {
			const port = nextPort++;
			const urlPath = `/shared-rest-route-${routeId++}`;
			const scopeFor = (subProtocol, ws) => ({
				resources: { getMatch: () => undefined },
				options: { getAll: () => ({ port, subProtocol }) },
				routeFor: () => ({ host: undefined, urlPath }),
				server: { http: () => {}, ws },
			});
			const unavailable = () => {
				throw new Error('WebSockets are unavailable');
			};
			assert.throws(() => handleRest(scopeFor('harper-first', unavailable)), /unavailable/);
			handleRest(scopeFor('harper-late', unavailable));
			server.ws(() => {}, { port, urlPath: '/elsewhere' });
			assert.strictEqual(await answered(port, '/elsewhere', ['legacy', 'harper-late']), 'legacy');
		});

		it('refuses an invalid token from an application that joins a started route', () => {
			const port = nextPort++;
			const urlPath = restApplications(port, undefined);
			assert.throws(
				() =>
					handleRest({
						resources: { getMatch: () => undefined },
						options: { getAll: () => ({ port, subProtocol: 'two words' }) },
						routeFor: () => ({ host: undefined, urlPath }),
						server: { http: () => {}, ws: () => [] },
					}),
				TypeError
			);
		});
	});

	it('keeps one registry for a port given as a number and as a string', async () => {
		const port = nextPort++;
		const seen = [];
		server.ws(
			(ws, request, completion, next) => {
				seen.push(request.webSocketProtocol);
				return next(ws, request, completion);
			},
			{ port, subProtocol: 'legacy' }
		);
		server.ws((ws, request) => seen.push(request.webSocketProtocol), { port: String(port), subProtocol: 'two' });
		const listenPort = await listenOnLoopback(SERVERS[port]);
		const client = new WebSocket(`ws://127.0.0.1:${listenPort}/`, ['other', 'two', 'legacy']);
		clients.push(client);
		await withDeadline(
			new Promise((resolve, reject) => {
				client.once('open', resolve);
				client.once('error', reject);
			}),
			'the handshake'
		);
		await waitFor(() => seen.length === 2, 5000);
		assert.strictEqual(client.protocol, 'two');
		assert.deepStrictEqual(seen, ['two', 'two']);
	});

	it('reads an offer in linear time, however much whitespace it holds', () => {
		const started = performance.now();
		assert.strictEqual(offeredProtocols(`a${' '.repeat(40_000)}b`), undefined);
		assert.ok(performance.now() - started < 200, `took ${performance.now() - started} ms`);
	});

	it('reads an offer as ws does: space and tab around each token, and nothing else', () => {
		assert.deepStrictEqual(offeredProtocols(' a\t,\tb '), ['a', 'b']);
		assert.deepStrictEqual(offeredProtocols(['a', 'b, c']), ['a', 'b', 'c']);
		for (const refused of ['a,\u00A0b', 'a,\u2028b', 'a, ,b', 'a, a', 'a b'])
			assert.strictEqual(offeredProtocols(refused), undefined, JSON.stringify(refused));
	});

	it('refuses a registration that is not a valid protocol token', () => {
		assert.throws(() => server.ws(() => {}, { port: nextPort++, subProtocol: 'two words' }), TypeError);
		assert.throws(() => server.ws(() => {}, { port: nextPort++, subProtocol: ['ok', ''] }), TypeError);
		// values YAML can give
		assert.throws(() => server.ws(() => {}, { port: nextPort++, subProtocol: 2 }), /2 is not a valid protocol token/);
		assert.doesNotThrow(() => server.ws(() => {}, { port: nextPort++, subProtocol: null }));
	});

	it('keeps answering with the first offered token on a port with no registrations', async () => {
		const { client, seen } = await connect([undefined], ['first', 'second']);

		assert.strictEqual(client.protocol, 'first');
		assert.deepStrictEqual(seen, [undefined]);
	});

	// last: a registration on all cannot be undone, so its handler and token stay in every later chain and set
	it('answers and dispatches on its own port registered before or after a handler on all', async () => {
		const earlier = nextPort++;
		const later = nextPort++;
		const seen = [];
		server.ws((ws, request) => seen.push(`earlier ${request.webSocketProtocol}`), {
			port: earlier,
			subProtocol: 'earlier-only',
		});
		server.ws(
			(ws, request, completion, next) => {
				seen.push(`all ${request.webSocketProtocol}`);
				return next(ws, request, completion);
			},
			{ port: 'all', subProtocol: 'every-port-test' }
		);
		server.ws((ws, request) => seen.push(`later ${request.webSocketProtocol}`), {
			port: later,
			subProtocol: 'later-only',
		});
		const handshake = async (port, offer) => {
			const listenPort = await listenOnLoopback(SERVERS[port]);
			const client = new WebSocket(`ws://127.0.0.1:${listenPort}/`, offer);
			clients.push(client);
			await withDeadline(
				new Promise((resolve, reject) => {
					client.once('open', resolve);
					client.once('error', reject);
				}),
				'the handshake'
			);
			return client.protocol;
		};
		assert.strictEqual(await handshake(earlier, ['other', 'every-port-test', 'earlier-only']), 'every-port-test');
		assert.strictEqual(await handshake(later, ['later-only', 'every-port-test']), 'later-only');
		await waitFor(() => seen.length === 3, 5000);
		assert.deepStrictEqual(seen, ['earlier every-port-test', 'all later-only', 'later later-only']);
	});
});
