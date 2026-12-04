'use strict';

// A worker's shutdown drains run before closeServers(), so MQTT's drain stops its own listeners (server/threads/DESIGN.md).

const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const assert = require('node:assert');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { generate, parser: makeParser } = require('mqtt-packet');

const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { server, STOP_ACCEPTING } = require('#src/server/Server');
require('#src/server/threads/threadServer'); // side effect: server.socket
const { SERVERS, portServer } = require('#src/server/serverRegistry');
const { waitFor } = require('../waitFor');

// registry keys only: the tests listen each registered server on an ephemeral loopback port themselves
let nextPort = 19870;

function registerSocket(listener, options, unixDomainSockets = false) {
	const before = env.get(CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS);
	env.setProperty(CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS, unixDomainSockets);
	try {
		return server.socket(listener, options);
	} finally {
		env.setProperty(CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS, before);
	}
}

const opened = [];
function listenOnLoopback(netServer) {
	return new Promise((resolve, reject) => {
		netServer.once('error', reject);
		netServer.listen(0, '127.0.0.1', () => {
			netServer.off('error', reject);
			opened.push(netServer);
			resolve(netServer.address().port);
		});
	});
}

function connectOutcome(port) {
	return new Promise((resolve) => {
		const socket = net.connect(port, '127.0.0.1');
		socket.once('connect', () => resolve({ outcome: 'connected', socket }));
		socket.once('error', (error) => resolve({ outcome: error.code, socket }));
	});
}

function endedWithin(socket, ms) {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), ms);
		socket.once('close', () => {
			clearTimeout(timer);
			resolve(true);
		});
		socket.resume();
	});
}

describe('a draining worker stops accepting MQTT connections', () => {
	let savedServers, savedPortServer;
	const clients = [];
	before(() => {
		savedServers = { ...SERVERS };
		savedPortServer = new Map(portServer);
	});
	after(() => {
		for (const socket of clients) socket.destroy();
		for (const netServer of opened) if (netServer.listening) netServer.close();
		for (const key of Object.keys(SERVERS)) delete SERVERS[key];
		Object.assign(SERVERS, savedServers);
		portServer.clear();
		for (const [key, value] of savedPortServer) portServer.set(key, value);
	});

	it("server.socket()'s STOP_ACCEPTING closes every listener that call bound and keeps open connections", async () => {
		const port = nextPort++;
		const securePort = nextPort++;
		const accepted = [];
		const socketServer = registerSocket((socket) => accepted.push(socket), { port, securePort }, true);
		const mirror = SERVERS[Object.keys(SERVERS).find((key) => key.endsWith(`-${securePort}.sock`))];
		assert.ok(mirror, 'the secure port got a UDS mirror');
		const plainPort = await listenOnLoopback(SERVERS[port]);
		const listenerPorts = [plainPort, await listenOnLoopback(SERVERS[securePort]), await listenOnLoopback(mirror)];
		const { outcome, socket: open } = await connectOutcome(plainPort);
		clients.push(open);
		assert.strictEqual(outcome, 'connected');
		assert.ok(await waitFor(() => accepted.length === 1));

		socketServer[STOP_ACCEPTING]();

		for (const listenerPort of listenerPorts) {
			const refused = await connectOutcome(listenerPort);
			clients.push(refused.socket);
			assert.strictEqual(refused.outcome, 'ECONNREFUSED', `port ${listenerPort} refuses`);
		}
		assert.strictEqual(await endedWithin(open, 200), false, 'the open connection stays');
		const received = new Promise((resolve) => accepted[0].once('data', resolve));
		open.write('still here');
		assert.strictEqual(String(await received), 'still here');

		// closeServers() closes it again, and waits on that callback for the connections still open
		let closed = false;
		SERVERS[port].close(() => (closed = true));
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(closed, false, 'the second close waits for the open connection');
		accepted[0].destroy();
		assert.ok(await waitFor(() => closed), 'and settles once it ends');
	});

	// a module instance of its own for each drain: a drain is permanent for the instance that runs it
	function drainableMqtt() {
		const modulePath = require.resolve('#src/server/mqtt');
		const original = require.cache[modulePath];
		delete require.cache[modulePath];
		let mqtt;
		try {
			mqtt = require('#src/server/mqtt');
		} finally {
			if (original) require.cache[modulePath] = original;
			else delete require.cache[modulePath];
		}
		const port = nextPort++;
		let webSocketListener;
		// settings already present, so the instance registers no process-wide shutdown drain
		mqtt.handleApplication({
			options: { getAll: () => ({ network: { port }, webSocket: {} }) },
			server: {
				socket: registerSocket,
				ws: (listener) => (webSocketListener = listener),
				mqtt: { requireAuthentication: false, sessions: new Set(), events: new EventEmitter() },
			},
		});
		return { mqtt, port, webSocketListener };
	}

	it('the MQTT shutdown drain refuses a TCP connection that arrives after it starts', async () => {
		const { mqtt, port } = drainableMqtt();
		const mqttPort = await listenOnLoopback(SERVERS[port]);
		const held = await connectOutcome(mqttPort);
		clients.push(held.socket);
		assert.strictEqual(held.outcome, 'connected');

		const heldEnds = endedWithin(held.socket, 1000);
		const draining = mqtt.disconnectClientsForShutdown(Date.now() + 1000);
		const during = await connectOutcome(mqttPort);
		clients.push(during.socket);
		assert.strictEqual(during.outcome, 'ECONNREFUSED', 'a draining worker does not admit the connection');
		await draining;
		assert.strictEqual(await heldEnds, true, 'the drain closes the connection it held');
	});

	it('a CONNECT on a connection accepted before the drain is refused as server unavailable', async () => {
		const { mqtt, port } = drainableMqtt();
		const mqttPort = await listenOnLoopback(SERVERS[port]);
		const held = [];
		for (const protocolVersion of [5, 4]) {
			const { socket } = await connectOutcome(mqttPort);
			clients.push(socket);
			held.push({ protocolVersion, socket });
		}
		const close = await mqtt.prepareWills(Date.now() + 1000);
		try {
			for (const { protocolVersion, socket } of held) {
				const connack = new Promise((resolve) => {
					const parser = makeParser({ protocolVersion });
					parser.on('packet', resolve);
					socket.on('data', (data) => parser.parse(data));
				});
				const ended = endedWithin(socket, 1000);
				socket.write(generate({ cmd: 'connect', protocolVersion, clientId: `held-${protocolVersion}` }));
				const packet = await connack;
				assert.strictEqual(packet.cmd, 'connack');
				if (protocolVersion === 5) assert.strictEqual(packet.reasonCode, 0x88);
				else assert.strictEqual(packet.returnCode, 3);
				assert.strictEqual(await ended, true);
			}
		} finally {
			await close();
		}
	});

	it('a drain with no MQTT connection also stops accepting', async () => {
		const { mqtt, port } = drainableMqtt();
		const mqttPort = await listenOnLoopback(SERVERS[port]);
		await mqtt.disconnectClientsForShutdown(Date.now() + 1000);
		const during = await connectOutcome(mqttPort);
		clients.push(during.socket);
		assert.strictEqual(during.outcome, 'ECONNREFUSED');
	});

	it('a draining worker closes an MQTT WebSocket with 1001, since the HTTP listener stays open', async () => {
		const { mqtt, webSocketListener } = drainableMqtt();
		await mqtt.disconnectClientsForShutdown(Date.now() + 1000);
		const closes = [];
		const ws = {
			_socket: { remoteAddress: '127.0.0.1' },
			close: (code, reason) => closes.push({ code, reason }),
			send: () => {},
			on: () => {},
		};
		const asObject = { 'sec-websocket-protocol': 'mqtt' };
		const request = { headers: { asObject, get: (name) => asObject[name.toLowerCase()] } };
		webSocketListener(ws, request, Promise.resolve({ status: 200 }));
		assert.deepStrictEqual(closes, [{ code: 1001, reason: 'Server shutting down' }]);
	});
});
