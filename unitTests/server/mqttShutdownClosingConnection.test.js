/**
 * A shutdown that finds a connection the server is already closing, whose peer has not closed its side yet, still
 * publishes that connection's will, and no connection is sent anything after its DISCONNECT. The test loads its own
 * instance of server/mqtt, because a shutdown leaves the module refusing connections.
 */
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const mqttPacket = require('mqtt-packet');
const { ensureSystemTables, setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const Resources = require('#src/resources/Resources');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const {
	addAnalyticsListener,
	checkAnalyticsEnabled,
	recordAction,
	setAnalyticsEnabled,
} = require('#src/resources/analytics/write');
const { waitFor } = require('../waitFor');
const { setTimeout: delay } = require('node:timers/promises');
require('#src/server/serverHelpers/serverUtilities');

const SESSION_TAKEN_OVER = 0x8e;
const SERVER_SHUTTING_DOWN = 0x8b;
const user = { username: 'mqtt-shutdown-test', role: { permission: { super_user: true } } };

function freshMqtt() {
	const path = require.resolve('#src/server/mqtt');
	const loaded = require.cache[path];
	delete require.cache[path];
	try {
		return require(path);
	} finally {
		if (loaded) require.cache[path] = loaded;
		else delete require.cache[path];
	}
}

function packetsSentTo(socket) {
	const parser = mqttPacket.parser({ protocolVersion: 5 });
	const packets = [];
	parser.on('packet', (packet) => packets.push(packet));
	for (const sent of socket.sends) parser.parse(sent);
	return packets;
}
const disconnectsSentTo = (socket) =>
	packetsSentTo(socket)
		.filter((packet) => packet.cmd === 'disconnect')
		.map((packet) => packet.reasonCode);

describe('MQTT shutdown with a connection that is already closing', function () {
	this.timeout(30_000);
	before(async () => {
		setupTestDBPath();
		await ensureSystemTables();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
	});

	it('publishes the will of a connection a takeover is closing, and sends nothing after a DISCONNECT', async () => {
		const name = 'ShutdownClosingTopic';
		const T = table({
			table: name,
			database: 'mqtt_shutdown_closing',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
		});
		Resources.resources.set(name, T, { mqtt: true });
		const analyticsWasEnabled = checkAnalyticsEnabled(false);
		if (!analyticsWasEnabled) setAnalyticsEnabled(true);
		const reports = [];
		const removeListener = addAnalyticsListener((metrics) => reports.push(metrics));
		after(() => {
			removeListener();
			if (!analyticsWasEnabled) setAnalyticsEnabled(false);
		});
		const disconnectsCounted = (cause) => {
			let total = 0;
			for (const metrics of reports)
				for (const entry of metrics)
					if (entry.metric === 'mqtt-disconnect' && entry.path === cause) total += entry.count;
			return total;
		};
		const { handleApplication, disconnectClientsForShutdown } = freshMqtt();
		let listener;
		handleApplication({
			options: { getAll: () => ({ webSocket: {} }) },
			server: {
				ws: (fn) => ((listener = fn), []),
				socket: () => ({}),
				mqtt: { sessions: new Set(), events: new EventEmitter() },
			},
		});
		const headers = { 'sec-websocket-protocol': 'mqtt' };
		const request = { headers: { asObject: headers, get: (header) => headers[header.toLowerCase()] }, user };
		// a socket whose peer never answers a close: its 'close' handler is never called
		const open = (will) => {
			const socket = { closes: 0, sends: [], handlers: {}, _socket: { remoteAddress: '127.0.0.1' } };
			socket.close = () => socket.closes++;
			socket.terminate = () => {};
			socket.send = (message) => socket.sends.push(message);
			socket.on = (event, handler) => (socket.handlers[event] = handler);
			socket.once = () => {};
			socket.removeListener = () => {};
			listener(socket, request, Promise.resolve({ status: 200 }), () => {});
			socket.handlers.message(
				mqttPacket.generate({
					cmd: 'connect',
					protocolId: 'MQTT',
					protocolVersion: 5,
					clientId: 'shutdown-closing',
					clean: false,
					will,
				})
			);
			return socket;
		};
		const older = open({
			topic: `${name}/older`,
			payload: Buffer.from(JSON.stringify({ value: 'older' })),
			qos: 0,
			retain: true,
		});
		await waitFor(() => older.sends.length > 0);
		const newer = open();
		await waitFor(() => newer.sends.length > 0 && older.closes > 0);
		assert.deepStrictEqual(disconnectsSentTo(older), [SESSION_TAKEN_OVER]);
		assert.ok(!(await T.get('older')), 'the will waits for the connection to close');
		newer.handlers.message(
			mqttPacket.generate(
				{ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: `${name}/live`, qos: 0, rh: 2 }] },
				{ protocolVersion: 5 }
			)
		);
		await waitFor(() => packetsSentTo(newer).some((packet) => packet.cmd === 'suback'));

		// What earlier connections on this thread ended with has been reported by then. A thread reports only while it
		// has something recorded, so each of the two reports is asked for by name.
		for (const marker of ['report-1', 'report-2']) {
			recordAction(1, 'mqtt-shutdown-test', marker);
			await waitFor(() => reports.some((metrics) => metrics.some((entry) => entry.path === marker)), 10_000);
		}
		const takeovers = disconnectsCounted('takeover');
		const shutdowns = disconnectsCounted('shutdown');
		await disconnectClientsForShutdown(Date.now() + 5000);

		assert.strictEqual((await T.get('older'))?.value, 'older');
		assert.deepStrictEqual(disconnectsSentTo(older), [SESSION_TAKEN_OVER]);
		assert.deepStrictEqual(disconnectsSentTo(newer), [SERVER_SHUTTING_DOWN]);
		// the shutdown counts the end of both, since neither close may land before the last report
		await waitFor(
			() => disconnectsCounted('takeover') === takeovers + 1 && disconnectsCounted('shutdown') === shutdowns + 1,
			10_000
		);
		// neither a reply nor a delivery follows it
		const sent = newer.sends.length;
		newer.handlers.message(mqttPacket.generate({ cmd: 'pingreq' }));
		await T.publish('live', { value: 'after the shutdown' });
		await delay(100);
		assert.strictEqual(newer.sends.length, sent, 'nothing follows the shutdown DISCONNECT');
	});
});
