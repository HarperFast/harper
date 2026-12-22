'use strict';

const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { generate, parser: makeParser } = require('mqtt-packet');

const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { server } = require('#src/server/Server');
const mqtt = require('#src/server/mqtt');
const { closeCauseOf } = require('#src/server/mqttMetrics');
const {
	registerMqttProcessDrain,
	drainMqttBeforeProcessExit,
	resetMqttProcessDrainForTests,
} = require('#src/server/threads/mqttProcessShutdown');
const { waitFor } = require('../waitFor');

const SERVER_SHUTTING_DOWN = 0x8b;
const setWindow = (ms) => env.setProperty(CONFIG_PARAMS.MQTT_SHUTDOWNDISCONNECTWINDOW, ms);

describe('MQTT disconnect window at shutdown', function () {
	this.timeout(30_000);
	let listener, closes, turn, turnTimer, onClose;

	before(async () => {
		testUtils.setupTestDBPath();
		await testUtils.ensureSystemTables();
		// settings already present, so no process-wide shutdown drain is registered
		mqtt.handleApplication({
			options: { getAll: () => ({ webSocket: {} }) },
			server: {
				ws: (fn) => (listener = fn),
				mqtt: { requireAuthentication: false, sessions: new Set(), events: new EventEmitter() },
			},
		});
	});
	beforeEach(() => {
		closes = [];
		turn = 0;
		turnTimer = setInterval(() => turn++, 1);
	});
	afterEach(() => {
		clearInterval(turnTimer);
		onClose = undefined;
		mqtt.resetShutdownDrainForTests();
		setWindow(undefined);
	});

	function open() {
		const handlers = {};
		const ws = {
			readyState: 1,
			sent: [],
			_socket: { remoteAddress: '127.0.0.1' },
			send: (message) => ws.sent.push(message),
			close: () => {
				closes.push({ ws, at: performance.now(), turn });
				onClose?.();
				ws.leave();
			},
			terminate: () => ws.leave(),
			leave: () => {
				ws.readyState = 3;
				setImmediate(() => handlers.close?.());
			},
			on: (event, handler) => (handlers[event] = handler),
			once: () => {},
			removeListener: (event, handler) => {
				if (handlers[event] === handler) delete handlers[event];
			},
			receive: (packet) => handlers.message(generate(packet, { protocolVersion: packet.protocolVersion ?? 5 })),
		};
		const asObject = { 'sec-websocket-protocol': 'mqtt' };
		const request = { headers: { asObject, get: (name) => asObject[name.toLowerCase()] } };
		listener(ws, request, Promise.resolve({ status: 200 }));
		return ws;
	}
	async function connect(clientId, protocolVersion = 5) {
		const ws = Object.assign(open(), { protocolVersion });
		ws.receive({ cmd: 'connect', protocolVersion, clientId, clean: true });
		assert.ok(await waitFor(() => ws.sent.length > 0));
		return ws;
	}
	const connectMany = (count) =>
		Promise.all(Array.from({ length: count }, (_, index) => connect(`window-${index}`, index % 2 ? 4 : 5)));
	function packetsSentTo(ws) {
		const packets = [];
		const parser = makeParser({ protocolVersion: ws.protocolVersion });
		parser.on('packet', (packet) => packets.push(packet));
		for (const sent of ws.sent) parser.parse(sent);
		return packets;
	}

	it('closes one connection in each equal share of the window, with a DISCONNECT only for MQTT 5', async () => {
		const count = 20;
		const windowMs = 1000;
		const clients = await connectMany(count);
		setWindow(windowMs);
		const started = performance.now();
		await mqtt.disconnectClientsForShutdown(Date.now() + 10_000);
		assert.strictEqual(closes.length, count);
		assert.strictEqual(new Set(closes.map(({ ws }) => ws)).size, count);
		closes.forEach(({ at }, index) => {
			const earliest = (index * windowMs) / count;
			// a timer can fire a little early
			assert.ok(at - started >= earliest - 2, `close ${index} came ${at - started} ms in, before ${earliest} ms`);
		});
		assert.ok(new Set(closes.map((close) => close.turn)).size >= 5, 'the closes landed in a few bursts');
		for (const ws of clients) {
			const packets = packetsSentTo(ws);
			assert.strictEqual(packets.shift().cmd, 'connack');
			assert.deepStrictEqual(
				packets.map(({ cmd, reasonCode }) => [cmd, reasonCode]),
				ws.protocolVersion === 5 ? [['disconnect', SERVER_SHUTTING_DOWN]] : []
			);
			assert.strictEqual(closeCauseOf(ws), 'shutdown');
		}
	});

	it('fits many connections into a window shorter than a millisecond each', async () => {
		await connectMany(300);
		setWindow(100);
		const started = performance.now();
		await mqtt.disconnectClientsForShutdown(Date.now() + 10_000);
		assert.strictEqual(closes.length, 300);
		assert.ok(closes.at(-1).at - started >= 95, 'the last close waits for the end of the window');
		assert.ok(
			closes.some(({ at }, index) => index > 0 && at - closes[index - 1].at < 0.5),
			'connections due within one timer tick close together'
		);
	});

	it('spreads what is left again after the event loop stalls, instead of closing it at once', async () => {
		await connectMany(40);
		setWindow(1000);
		let stallEnd;
		onClose = () => {
			if (stallEnd) return;
			stallEnd = performance.now() + 300;
			while (performance.now() < stallEnd);
		};
		await mqtt.disconnectClientsForShutdown(Date.now() + 10_000);
		// a schedule that caught up would close the 12 connections due during the stall here
		const together = closes.filter(({ at }) => at >= stallEnd && at < stallEnd + 5).length;
		assert.ok(together < 6, `${together} connections closed as the stall ended`);
	});

	for (const windowMs of [150, 0])
		it(`lets other work run between closes that are all due, with a ${windowMs} ms window`, async () => {
			await connectMany(200);
			setWindow(windowMs);
			let longest = 0;
			let lastBeat = performance.now();
			const beat = setInterval(() => {
				longest = Math.max(longest, performance.now() - lastBeat);
				lastBeat = performance.now();
			}, 1);
			// closing them all takes over twice the window
			onClose = () => {
				const until = performance.now() + 1.6;
				while (performance.now() < until);
			};
			try {
				await mqtt.disconnectClientsForShutdown(Date.now() + 10_000);
				await new Promise((resolve) => setTimeout(resolve, 5));
			} finally {
				clearInterval(beat);
			}
			assert.ok(longest < 150, `the closes held the event loop for ${longest} ms`);
		});

	it('sends no DISCONNECT to an MQTT 5 client whose CONNECT is still being answered', async () => {
		const { getUser } = server;
		let admit;
		server.getUser = () => new Promise((resolve) => (admit = resolve));
		try {
			const pending = Object.assign(open(), { protocolVersion: 5 });
			await new Promise((resolve) => setImmediate(resolve));
			const credentials = { username: 'pending', password: Buffer.from('pending') };
			pending.receive({ cmd: 'connect', protocolVersion: 5, clientId: 'window-pending', clean: true, ...credentials });
			assert.ok(await waitFor(() => admit));
			await mqtt.disconnectClientsForShutdown(Date.now() + 1000);
			assert.strictEqual(closes.length, 1);
			assert.deepStrictEqual(packetsSentTo(pending), []);
			admit();
		} finally {
			server.getUser = getUser;
		}
	});

	it('does not wait for a client that has already left', async () => {
		const only = await connect('window-only');
		setWindow(60_000);
		const started = performance.now();
		const draining = mqtt.disconnectClientsForShutdown(Date.now() + 60_000);
		setTimeout(only.leave, 20);
		await draining;
		assert.ok(performance.now() - started < 10_000);
	});

	it('ends the window at the deadline it is given', async () => {
		await connectMany(4);
		setWindow(60_000);
		const started = performance.now();
		await mqtt.disconnectClientsForShutdown(Date.now() + 200);
		assert.strictEqual(closes.length, 4);
		assert.ok(performance.now() - started < 10_000);
	});

	for (const off of [0, '0']) {
		it(`does not wait between closes when the window is ${typeof off} 0`, async () => {
			await connectMany(10);
			setWindow(off);
			const started = performance.now();
			await mqtt.disconnectClientsForShutdown(Date.now() + 10_000);
			assert.strictEqual(closes.length, 10);
			// the default window would take at least 1800 ms
			assert.ok(performance.now() - started < 1000);
		});
	}

	it('closes the rest at once when its drain is aborted', async () => {
		await connectMany(10);
		setWindow(60_000);
		const stop = new AbortController();
		const draining = mqtt.disconnectClientsForShutdown(Date.now() + 60_000, stop.signal, true);
		assert.strictEqual(
			await Promise.race([draining, new Promise((resolve) => setTimeout(resolve, 50, 'open'))]),
			'open'
		);
		stop.abort();
		await draining;
		assert.strictEqual(closes.length, 10);
	});

	it("a process stop's deadline ends a restart's window", async () => {
		await connectMany(10);
		setWindow(60_000);
		const restarting = mqtt.disconnectClientsForShutdown(Date.now() + 60_000, new AbortController().signal, true);
		await mqtt.disconnectClientsForShutdown(Date.now() + 50);
		await restarting;
		assert.strictEqual(closes.length, 10);
	});

	it('leaves a connection that ends during the window its own cause', async () => {
		const [first, second] = await connectMany(2);
		setWindow(400);
		const draining = mqtt.disconnectClientsForShutdown(Date.now() + 10_000);
		second.leave();
		await draining;
		assert.deepStrictEqual(
			closes.map(({ ws }) => ws),
			[first]
		);
		assert.notStrictEqual(closeCauseOf(second), 'shutdown');
	});

	it('keeps serving a connection until its turn, and closes one that never sent a CONNECT at once', async () => {
		const pending = open();
		const accepted = await connect('window-accepted');
		setWindow(60_000);
		const stop = new AbortController();
		const { random } = Math;
		Math.random = () => 0.5; // the accepted connection's turn comes 30 seconds in
		try {
			const draining = mqtt.disconnectClientsForShutdown(Date.now() + 60_000, stop.signal);
			assert.ok(await waitFor(() => closes.length > 0));
			assert.deepStrictEqual(
				closes.map(({ ws }) => ws),
				[pending]
			);
			accepted.receive({ cmd: 'pingreq' });
			assert.ok(await waitFor(() => packetsSentTo(accepted).some(({ cmd }) => cmd === 'pingresp')));
			stop.abort();
			await draining;
		} finally {
			Math.random = random;
		}
	});
});

describe("a process stop's MQTT phases", () => {
	beforeEach(() => resetMqttProcessDrainForTests());
	afterEach(() => setWindow(undefined));
	after(() => resetMqttProcessDrainForTests());

	async function phaseDeadlines(shutdownTimeout, windowMs) {
		setWindow(windowMs);
		const deadlines = [];
		const phase = async (deadline) => void deadlines.push(deadline);
		registerMqttProcessDrain(phase, phase);
		const now = Date.now();
		await drainMqttBeforeProcessExit(now + shutdownTimeout);
		return deadlines.map((deadline) => deadline - now);
	}
	const closeTo = (actual, expected) => assert.ok(Math.abs(actual - expected) < 500, `${actual} is not ${expected}`);

	it('gives the wills five seconds and the disconnects the configured window', async () => {
		const [wills, disconnects] = await phaseDeadlines(60_000, 30_000);
		closeTo(wills, 5000);
		closeTo(disconnects, 30_000);
	});

	it('ends the window in time for the rest of the shutdown', async () => {
		const [wills, disconnects] = await phaseDeadlines(8000, 5000);
		closeTo(wills, 5000);
		assert.strictEqual(disconnects, 2000);
	});

	it('waits for a worker that never answers only until the window ends', async () => {
		setWindow(100);
		registerMqttProcessDrain(
			async () => {},
			() => new Promise(() => {})
		);
		const started = performance.now();
		await drainMqttBeforeProcessExit(Date.now() + 8000);
		const waited = performance.now() - started;
		assert.ok(waited >= 500 && waited < 3000, `waited ${waited} ms`);
	});

	it('leaves no window when the wills outlast it, and still waits for the closes', async () => {
		setWindow(5000);
		let windowLeft;
		registerMqttProcessDrain(
			() => new Promise((resolve) => setTimeout(resolve, 300)),
			(deadline) => {
				windowLeft = deadline - Date.now();
				return new Promise(() => {});
			}
		);
		const started = performance.now();
		await drainMqttBeforeProcessExit(Date.now() + 6100);
		assert.ok(windowLeft < 0, `${windowLeft} ms were left`);
		const waited = performance.now() - started;
		assert.ok(waited >= 750 && waited < 3000, `waited ${waited} ms`);
	});
});
