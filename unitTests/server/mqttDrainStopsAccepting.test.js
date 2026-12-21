'use strict';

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
const mqtt = require('#src/server/mqtt');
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

		let closed = false;
		SERVERS[port].close(() => (closed = true));
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(closed, false, 'the second close waits for the open connection');
		accepted[0].destroy();
		assert.ok(await waitFor(() => closed), 'and settles once it ends');
	});

	afterEach(() => mqtt.resetShutdownDrainForTests());

	function drainableMqtt(network = {}) {
		const port = nextPort++;
		let webSocketListener, socketListener;
		const events = new EventEmitter();
		// settings already present, so no process-wide shutdown drain is registered
		mqtt.handleApplication({
			options: { getAll: () => ({ network: { port, ...network }, webSocket: {} }) },
			server: {
				socket: (listener, options) => registerSocket((socketListener = listener), options),
				ws: (listener) => (webSocketListener = listener),
				mqtt: { requireAuthentication: false, sessions: new Set(), events },
			},
		});
		return { port, webSocketListener, socketListener, events };
	}

	it('the MQTT shutdown drain refuses a TCP connection that arrives after it starts', async () => {
		const { port } = drainableMqtt();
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
		const { port } = drainableMqtt();
		const mqttPort = await listenOnLoopback(SERVERS[port]);
		let accepted = 0;
		SERVERS[port].on('connection', () => accepted++);
		const held = [];
		for (const protocolVersion of [5, 4]) {
			const { socket } = await connectOutcome(mqttPort);
			clients.push(socket);
			held.push({ protocolVersion, socket });
		}
		assert.ok(await waitFor(() => accepted === 2));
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
				const packet = await Promise.race([connack, ended.then(() => ({ cmd: 'closed with no reply' }))]);
				assert.strictEqual(packet.cmd, 'connack');
				if (protocolVersion === 5) assert.strictEqual(packet.reasonCode, 0x88);
				else assert.strictEqual(packet.returnCode, 3);
				assert.strictEqual(await ended, true);
			}
		} finally {
			await close();
		}
	});

	it('a WebSocket CONNECT the close phase overtook is not answered', async () => {
		const { webSocketListener } = drainableMqtt();
		const handlers = {};
		const sent = [];
		const closes = [];
		const ws = {
			readyState: 1,
			_socket: { remoteAddress: '127.0.0.1' },
			send: (message) => sent.push(message),
			close: (code) => closes.push(code),
			on: (event, handler) => (handlers[event] = handler),
			removeListener: (event, handler) => {
				if (handlers[event] === handler) delete handlers[event];
			},
		};
		const asObject = { 'sec-websocket-protocol': 'mqtt' };
		const request = { headers: { asObject, get: (name) => asObject[name.toLowerCase()] } };
		webSocketListener(ws, request, Promise.resolve({ status: 200 }));
		const close = await mqtt.prepareWills(Date.now() + 1000);
		try {
			ws.readyState = 2; // CLOSING
			handlers.message(generate({ cmd: 'connect', protocolVersion: 5, clientId: 'overtaken' }));
			await new Promise((resolve) => setTimeout(resolve, 20));
			assert.deepStrictEqual(sent, []);
			assert.deepStrictEqual(closes, []);
		} finally {
			await close();
		}
	});

	it('a connection announced before the drain and admitted after it also reports disconnected', async () => {
		const { socketListener, events } = drainableMqtt({ mtls: { user: null, certificateVerification: false } });
		const announced = [];
		events.on('connection', () => announced.push('connection'));
		events.on('disconnected', () => announced.push('disconnected'));
		const socket = Object.assign(new EventEmitter(), {
			authorized: true,
			remoteAddress: '127.0.0.1',
			getPeerCertificate: () => ({ subject: { CN: 'client' } }),
			end: () => setImmediate(() => socket.emit('close')),
		});
		// verifyCertificate resolves on a later turn, after the drain has begun
		const admitted = socketListener(socket);
		const close = await mqtt.prepareWills(Date.now() + 1000);
		try {
			await admitted;
			assert.ok(await waitFor(() => announced.length === 2));
			assert.deepStrictEqual(announced, ['connection', 'disconnected']);
		} finally {
			await close();
		}
	});

	it('a socket ended on arrival during the drain survives a peer reset', async () => {
		const { socketListener } = drainableMqtt();
		await mqtt.disconnectClientsForShutdown(Date.now() + 1000);
		const socket = Object.assign(new EventEmitter(), { remoteAddress: '127.0.0.1', end: () => socket });
		await socketListener(socket);
		assert.doesNotThrow(() => socket.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' })));
	});

	it('a drain with no MQTT connection also stops accepting', async () => {
		const { port } = drainableMqtt();
		const mqttPort = await listenOnLoopback(SERVERS[port]);
		await mqtt.disconnectClientsForShutdown(Date.now() + 1000);
		const during = await connectOutcome(mqttPort);
		clients.push(during.socket);
		assert.strictEqual(during.outcome, 'ECONNREFUSED');
	});

	it('a draining worker closes an MQTT WebSocket with 1001, since the HTTP listener stays open', async () => {
		const { webSocketListener } = drainableMqtt();
		await mqtt.disconnectClientsForShutdown(Date.now() + 1000);
		const closes = [];
		const ws = {
			_socket: { remoteAddress: '127.0.0.1' },
			close: (code, reason) => closes.push({ code, reason }),
			send: () => {},
			on: () => {},
			// closed as soon as close() is called, as a uWS socket is
			get readyState() {
				return closes.length ? 3 : 1;
			},
		};
		const asObject = { 'sec-websocket-protocol': 'mqtt' };
		const request = { headers: { asObject, get: (name) => asObject[name.toLowerCase()] } };
		webSocketListener(ws, request, Promise.resolve({ status: 200 }));
		assert.deepStrictEqual(closes, [{ code: 1001, reason: 'Server shutting down' }]);
	});
});

describe('an MQTT process drain requested before MQTT registers', () => {
	const {
		registerMqttProcessDrain,
		drainMqttInThread,
		resetMqttProcessDrainForTests,
	} = require('#src/server/threads/mqttProcessShutdown');
	beforeEach(() => resetMqttProcessDrainForTests());
	after(() => resetMqttProcessDrainForTests());

	it('runs at registration, once, with the latest phase requested', async () => {
		const deadline = Date.now() + 1000;
		await drainMqttInThread(deadline, false);
		await drainMqttInThread(deadline, true);
		const calls = [];
		const phase = (name) => async (at) => calls.push([name, at]);
		registerMqttProcessDrain(phase('prepare'), phase('close'));
		assert.ok(await waitFor(() => calls.length === 1));
		assert.deepStrictEqual(calls, [['close', deadline]]);
		registerMqttProcessDrain(phase('prepare'), phase('close'));
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.strictEqual(calls.length, 1);
	});
});
