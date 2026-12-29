/**
 * MQTT connection-lifecycle and delivery-health analytics (server/mqttMetrics.ts): each refusal counted once under
 * its reason, each accepted connection's end counted once under its cause, and the per-flush gauges. Driven through
 * the real TCP listener in server/mqtt.ts over loopback, reading what the thread's analytics reports carry.
 */
const assert = require('node:assert');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { setupTestDBPath, ensureSystemTables } = require('../testUtils');
const { table } = require('#src/resources/databases');
const Resources = require('#src/resources/Resources');
const {
	handleApplication,
	bypassAuth,
	prepareWills,
	resetShutdownDrainForTests,
	MAX_BYTES_BEFORE_CONNECT,
} = require('#src/server/mqtt');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { server } = require('#src/server/Server');
const {
	addAnalyticsListener,
	checkAnalyticsEnabled,
	recordAction,
	setAnalyticsEnabled,
} = require('#src/resources/analytics/write');
const {
	MQTT_REASON,
	markClose,
	closeCauseOf,
	tlsRefusalReason,
	certificateRefusalReason,
	verificationRefusalReason,
	parseFailureReason,
	sampleDeliveryLatency,
	reportDeliveryHealth,
} = require('#src/server/mqttMetrics');
const { DurableSubscriptionsSession, RECEIVE_MAXIMUM } = require('#src/server/DurableSubscriptionsSession');
const mqttPacket = require('mqtt-packet');
const { waitFor } = require('../waitFor');
require('#src/server/serverHelpers/serverUtilities');

describe('MQTT refusal and disconnect reasons', function () {
	it('classifies TLS handshake failures from the error and the socket', () => {
		assert.strictEqual(
			tlsRefusalReason({ code: 'ERR_SSL_PEER_DID_NOT_RETURN_A_CERTIFICATE' }, { authorizationError: null }),
			MQTT_REASON.CERTIFICATE_MISSING
		);
		// Node destroys a socket whose certificate failed verification and reports a generic reset
		assert.strictEqual(
			tlsRefusalReason({ code: 'ECONNRESET' }, { authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
			MQTT_REASON.CERTIFICATE_UNTRUSTED
		);
		assert.strictEqual(
			tlsRefusalReason({ code: 'ECONNRESET' }, { authorizationError: 'CERT_HAS_EXPIRED' }),
			MQTT_REASON.CERTIFICATE_EXPIRED
		);
		assert.strictEqual(tlsRefusalReason({ code: 'ECONNRESET' }, { authorizationError: null }), undefined);
		assert.strictEqual(
			tlsRefusalReason({ code: 'ERR_SSL_WRONG_VERSION_NUMBER' }, { authorizationError: null }),
			MQTT_REASON.TLS_HANDSHAKE
		);
		assert.strictEqual(tlsRefusalReason(undefined, undefined), MQTT_REASON.TLS_HANDSHAKE);
	});

	it('classifies certificate verdicts', () => {
		assert.strictEqual(certificateRefusalReason('CERT_NOT_YET_VALID'), MQTT_REASON.CERTIFICATE_EXPIRED);
		assert.strictEqual(certificateRefusalReason('CERT_REVOKED'), MQTT_REASON.CERTIFICATE_REVOKED);
		assert.strictEqual(certificateRefusalReason({ code: 'CERT_HAS_EXPIRED' }), MQTT_REASON.CERTIFICATE_EXPIRED);
		assert.strictEqual(certificateRefusalReason('UNABLE_TO_GET_ISSUER_CERT'), MQTT_REASON.CERTIFICATE_UNTRUSTED);
		assert.strictEqual(verificationRefusalReason('revoked'), MQTT_REASON.CERTIFICATE_REVOKED);
		// a CRL or OCSP outage is not a revocation
		assert.strictEqual(verificationRefusalReason('error'), MQTT_REASON.CERTIFICATE_UNVERIFIED);
		assert.strictEqual(verificationRefusalReason(undefined), MQTT_REASON.CERTIFICATE_UNVERIFIED);
	});

	it('classifies parse failures', () => {
		assert.strictEqual(parseFailureReason(new Error('Invalid protocol version')), MQTT_REASON.PROTOCOL_VERSION);
		assert.strictEqual(parseFailureReason(new Error('Invalid protocolId')), MQTT_REASON.PROTOCOL_ERROR);
	});

	it('keeps the first close cause noted for a socket', () => {
		const socket = {};
		markClose(socket, MQTT_REASON.KEEPALIVE_TIMEOUT);
		markClose(socket, MQTT_REASON.SOCKET_ERROR);
		assert.strictEqual(closeCauseOf(socket), MQTT_REASON.KEEPALIVE_TIMEOUT);
		markClose(undefined, MQTT_REASON.SOCKET_ERROR);
		assert.strictEqual(closeCauseOf(undefined), undefined);
	});

	it('reports gauges only from accepted sessions', () => {
		const metrics = [];
		const session = {
			addBacklogTo(totals) {
				totals.subscriptions += 2;
				totals.unacknowledged += 3;
				totals.maxUnacknowledged = Math.max(totals.maxUnacknowledged, 3);
			},
		};
		reportDeliveryHealth(metrics, [
			{ socket: { writableNeedDrain: true }, session },
			{ socket: { _socket: { writableNeedDrain: false } }, session: undefined },
		]);
		const subscriptions = metrics.find((entry) => entry.metric === 'mqtt-subscriptions');
		const backlog = metrics.find((entry) => entry.metric === 'mqtt-backlog');
		const peak = metrics.find((entry) => entry.metric === 'mqtt-backlog-peak');
		assert.strictEqual(subscriptions.subscriptions, 2);
		assert.strictEqual(backlog.unacknowledged, 3);
		assert.strictEqual(backlog.waitingOnDrain, 1);
		// aggregation sums byThread rows across threads, which would overstate a maximum
		assert.strictEqual(backlog.byThread, true);
		assert.strictEqual(peak.perThread, true);
		assert.strictEqual(peak.maxUnacknowledged, 3);
		// aggregation keeps a thread's last row, so the first report after the last session leaves is zeros
		const emptied = [];
		reportDeliveryHealth(emptied, []);
		assert.deepStrictEqual(
			emptied.map((entry) => [entry.metric, entry.subscriptions ?? entry.unacknowledged ?? entry.maxUnacknowledged]),
			[
				['mqtt-subscriptions', 0],
				['mqtt-backlog', 0],
				['mqtt-backlog-peak', 0],
			]
		);
		const again = [];
		reportDeliveryHealth(again, []);
		assert.strictEqual(again.length, 3);
		const none = [];
		reportDeliveryHealth(none, []);
		assert.strictEqual(none.length, 0);
	});

	it("counts a session's unacknowledged deliveries and queued messages", () => {
		const totals = { subscriptions: 0, unacknowledged: 0, maxUnacknowledged: 0, queued: 0, maxQueued: 0 };
		const session = {
			subscriptions: [{ queue: [{}, {}] }, { queue: undefined }, { queue: [{}] }],
			pendingDeliveries: () => 3,
		};
		DurableSubscriptionsSession.prototype.addBacklogTo.call(session, totals);
		assert.deepStrictEqual(totals, {
			subscriptions: 3,
			unacknowledged: 3,
			maxUnacknowledged: 3,
			queued: 3,
			maxQueued: 3,
		});
	});
});

describe('MQTT lifecycle analytics over TCP', function () {
	this.timeout(30_000);
	let port;
	let socketServer;
	let mqttSettings;
	let removeListener;
	let analyticsWasEnabled;
	let topicName;
	let topicTable;
	let restoreAuth;
	const reports = [];
	const clients = [];
	const accepted = [];
	/** Remote address each next accepted connection reports: a non-loopback one is not auto-authorized. */
	let nextRemoteAddress = '127.0.0.1';

	before(async () => {
		setupTestDBPath();
		// a wrong password is a credential rejection only when the user store exists to reject it
		await ensureSystemTables();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
		// a loopback client is a super user, unless a test gives its connection another address
		restoreAuth = bypassAuth();
		analyticsWasEnabled = checkAnalyticsEnabled(false);
		if (!analyticsWasEnabled) setAnalyticsEnabled(true);
		// the array itself: listeners added later (mqtt.ts adds its gauges at the first connection) append to it
		removeListener = addAnalyticsListener((metrics) => reports.push(metrics));
		topicName = 'MqttMetrics';
		topicTable = table({
			table: topicName,
			database: 'mqtt_metrics',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
		});
		Resources.resources.set(topicName, topicTable, { mqtt: true });
		let listener;
		mqttSettings = { sessions: new Set(), events: new EventEmitter() };
		handleApplication({
			options: { getAll: () => ({ network: { port: 1 } }) },
			server: { ws: () => [], socket: (fn) => ((listener = fn), {}), mqtt: mqttSettings },
		});
		socketServer = net.createServer({ noDelay: true }, (socket) => {
			Object.defineProperty(socket, 'remoteAddress', { value: nextRemoteAddress });
			accepted.push(socket);
			listener(socket);
		});
		await new Promise((resolve) => socketServer.listen(0, '127.0.0.1', resolve));
		port = socketServer.address().port;
	});
	after(async () => {
		for (const client of clients) client.socket.destroy();
		await waitFor(() => accepted.every((socket) => socket.closed));
		socketServer?.close();
		removeListener?.();
		restoreAuth?.();
		if (!analyticsWasEnabled) setAnalyticsEnabled(false);
		clients.length = 0;
		accepted.length = 0;
	});

	/** Sums `count` over the entries this thread has reported since `since` (an index into reports). */
	function counted(since, metric, path, method) {
		let total = 0;
		for (const metrics of reports.slice(since))
			for (const entry of metrics)
				if (entry.metric === metric && entry.path === path && entry.method === method) total += entry.count;
		return total;
	}
	let markers = 0;
	/** A thread reports only while it has something recorded, so each of the two later reports is asked for by name. */
	async function laterReports() {
		for (let asked = 0; asked < 2; asked++) {
			const marker = `report-${++markers}`;
			recordAction(1, 'mqtt-metrics-test', marker);
			await waitFor(() => reports.some((metrics) => metrics.some((entry) => entry.path === marker)), 10_000);
		}
	}
	/** A delta must settle at exactly `expected`, so wait for later reports after it does. */
	async function assertCount(since, expected, metric, path, method) {
		await waitFor(() => counted(since, metric, path, method) >= expected, 10_000);
		await laterReports();
		assert.strictEqual(counted(since, metric, path, method), expected, `${metric} ${path} ${method ?? ''}`);
	}

	function open() {
		const socket = net.connect({ port, host: '127.0.0.1', noDelay: true });
		const parser = mqttPacket.parser({ protocolVersion: 4 });
		const client = { socket, packets: [], closed: false };
		parser.on('packet', (packet) => client.packets.push(packet));
		socket.on('data', (data) => parser.parse(data));
		socket.on('close', () => (client.closed = true));
		socket.on('error', () => {});
		clients.push(client);
		return client;
	}
	function variableByteInteger(value) {
		const bytes = [];
		do {
			const byte = value % 128;
			value = Math.floor(value / 128);
			bytes.push(value > 0 ? byte | 0x80 : byte);
		} while (value > 0);
		return bytes;
	}
	function connectPacket(clientId, extra = {}) {
		return mqttPacket.generate({ cmd: 'connect', protocolId: 'MQTT', protocolVersion: 4, clientId, ...extra });
	}
	async function connect(clientId, extra = { clean: true }) {
		const client = open();
		client.socket.write(connectPacket(clientId, extra));
		await waitFor(() => client.packets.some((packet) => packet.cmd === 'connack'));
		client.connack = client.packets.find((packet) => packet.cmd === 'connack');
		return client;
	}

	// first: deliveries in later tests can be sampled too
	it('samples delivery latency from the commit time, skipping snapshot rows and untimed messages', async () => {
		const since = reports.length;
		// Other suites' deliveries on this thread are sampled into the same reports, so the sample is told apart by an
		// age none of them can have rather than by a count.
		const age = 2 * 60 * 60 * 1000;
		sampleDeliveryLatency({ localTime: Date.now() - age });
		sampleDeliveryLatency({ localTime: Date.now() - age, fromScan: true });
		sampleDeliveryLatency({});
		const summed = () =>
			reports
				.slice(since)
				.flat()
				.filter((entry) => entry.metric === 'mqtt-delivery-latency')
				.reduce((sum, entry) => sum + entry.mean * entry.count, 0);
		await waitFor(() => summed() >= age, 10_000);
		await laterReports();
		// one sample of that age, not two
		assert.ok(summed() < 2 * age, `summed latency ${summed()}`);
	});

	it('counts a refused CONNECT under its reason and not as a disconnect', async () => {
		const since = reports.length;
		nextRemoteAddress = '203.0.113.7';
		mqttSettings.requireAuthentication = true;
		try {
			const anonymous = await connect('anonymous');
			assert.notStrictEqual(anonymous.connack.returnCode, 0);
			const wrongPassword = await connect('wrong', { clean: true, username: 'no-such-user', password: 'nope' });
			assert.notStrictEqual(wrongPassword.connack.returnCode, 0);
			// the refused connection stays open; a packet it sends next is not a second refusal
			wrongPassword.socket.write(mqttPacket.generate({ cmd: 'disconnect' }));
			await waitFor(() => wrongPassword.closed, 5_000);
			anonymous.socket.destroy();
			wrongPassword.socket.destroy();
			await waitFor(() => anonymous.closed && wrongPassword.closed);
		} finally {
			mqttSettings.requireAuthentication = undefined;
			nextRemoteAddress = '127.0.0.1';
		}
		mqttSettings.authorizeClient = () => {
			throw new Error('denied');
		};
		try {
			const denied = await connect('denied');
			assert.strictEqual(denied.connack.returnCode, 5);
			denied.socket.destroy();
		} finally {
			delete mqttSettings.authorizeClient;
		}
		await assertCount(since, 1, 'mqtt-refused', MQTT_REASON.AUTHENTICATION_REQUIRED, 'connect');
		await assertCount(since, 1, 'mqtt-refused', MQTT_REASON.BAD_CREDENTIALS, 'connect');
		await assertCount(since, 1, 'mqtt-refused', MQTT_REASON.NOT_AUTHORIZED, 'connect');
		assert.strictEqual(counted(since, 'mqtt-disconnect', MQTT_REASON.CONNECTION_LOST, undefined), 0);
		assert.strictEqual(counted(since, 'mqtt-refused', MQTT_REASON.PROTOCOL_ERROR, 'connect'), 0);
	});

	it('counts a wrong password as a refusal when the client left before the check returned', async () => {
		const since = reports.length;
		nextRemoteAddress = '203.0.113.9';
		const getUser = server.getUser;
		let started = false;
		let release;
		const gate = new Promise((resolve) => (release = resolve));
		server.getUser = async (...args) => {
			started = true;
			await gate;
			return getUser(...args);
		};
		try {
			const client = open();
			client.socket.write(connectPacket('left-early', { clean: true, username: 'no-such-user', password: 'nope' }));
			await waitFor(() => started);
			client.socket.destroy();
			await waitFor(() => accepted.at(-1).closed);
			release();
			await assertCount(since, 1, 'mqtt-refused', MQTT_REASON.BAD_CREDENTIALS, 'connect');
		} finally {
			release();
			server.getUser = getUser;
			nextRemoteAddress = '127.0.0.1';
		}
	});

	it('counts protocol errors before a CONNECT is accepted as refusals, once per connection', async () => {
		const since = reports.length;
		const early = open();
		// both arrive in one read, before the first destroy takes effect
		const pingreq = mqttPacket.generate({ cmd: 'pingreq' });
		early.socket.write(Buffer.concat([pingreq, pingreq]));
		const badVersion = open();
		const packet = connectPacket('bad-version');
		// the protocol level byte follows the fixed header, the length-prefixed "MQTT"
		packet[2 + 2 + 4] = 9;
		badVersion.socket.write(packet);
		await waitFor(() => early.closed && badVersion.closed);
		await assertCount(since, 1, 'mqtt-refused', MQTT_REASON.PROTOCOL_ERROR, 'connect');
		await assertCount(since, 1, 'mqtt-refused', MQTT_REASON.PROTOCOL_VERSION, 'connect');
	});

	it('counts a second CONNECT and data past the pre-CONNECT limit as protocol-error refusals', async () => {
		const since = reports.length;
		// the second arrives in the same read, while the first is still being set up
		const twice = open();
		twice.socket.write(Buffer.concat([connectPacket('twice'), connectPacket('twice')]));
		// a CONNECT that never completes: its header promises more than the limit, and that much follows
		const endless = open();
		const length = MAX_BYTES_BEFORE_CONNECT + 1024;
		endless.socket.write(Buffer.from([0x10, ...variableByteInteger(length)]));
		endless.socket.write(Buffer.alloc(length - 1));
		await waitFor(() => twice.closed && endless.closed, 10_000);
		await assertCount(since, 2, 'mqtt-refused', MQTT_REASON.PROTOCOL_ERROR, 'connect');
		assert.strictEqual(counted(since, 'mqtt-disconnect', MQTT_REASON.PROTOCOL_ERROR, undefined), 0);
	});

	it('counts a second CONNECT on an accepted connection as a protocol-error disconnect', async () => {
		const since = reports.length;
		const again = await connect('again');
		again.socket.write(connectPacket('again'));
		await waitFor(() => again.closed);
		await assertCount(since, 1, 'mqtt-disconnect', MQTT_REASON.PROTOCOL_ERROR);
		assert.strictEqual(counted(since, 'mqtt-refused', MQTT_REASON.PROTOCOL_ERROR, 'connect'), 0);
	});

	it('counts connections a shutting-down worker turns away as shutdown refusals', async () => {
		const since = reports.length;
		const late = open();
		await waitFor(() => accepted.length > 0 && !late.socket.connecting);
		const close = await prepareWills(Date.now() + 1000);
		try {
			late.socket.write(connectPacket('late'));
			await waitFor(() => late.packets.some((packet) => packet.cmd === 'connack'));
			assert.strictEqual(late.packets.find((packet) => packet.cmd === 'connack').returnCode, 3);
			// a connection that reaches the listener during the drain is ended on arrival
			const arriving = open();
			await waitFor(() => arriving.closed);
			await assertCount(since, 2, 'mqtt-refused', MQTT_REASON.SHUTDOWN, 'connect');
			assert.strictEqual(counted(since, 'mqtt-disconnect', MQTT_REASON.SHUTDOWN, undefined), 0);
		} finally {
			await close();
			resetShutdownDrainForTests();
		}
	});

	it('counts each accepted connection end once, under its cause', async () => {
		const since = reports.length;
		const clean = await connect('clean');
		clean.socket.write(mqttPacket.generate({ cmd: 'disconnect' }));
		const lost = await connect('lost');
		lost.socket.destroy();
		const first = await connect('taken-over', { clean: false });
		const second = await connect('taken-over', { clean: false });
		assert.strictEqual(second.connack.returnCode, 0);
		const garbled = await connect('garbled');
		const badVersion = connectPacket('garbled');
		badVersion[2 + 2 + 4] = 9;
		garbled.socket.write(badVersion);
		await waitFor(() => clean.closed && lost.closed && first.closed && garbled.closed);
		second.socket.destroy();
		await assertCount(since, 1, 'mqtt-disconnect', MQTT_REASON.CLIENT_DISCONNECT);
		await assertCount(since, 1, 'mqtt-disconnect', MQTT_REASON.TAKEOVER);
		// `lost` and, at the end, `second`
		await assertCount(since, 2, 'mqtt-disconnect', MQTT_REASON.CONNECTION_LOST);
		// a parse failure after the CONNECT was accepted is a protocol error, whatever the parser says
		await assertCount(since, 1, 'mqtt-disconnect', MQTT_REASON.PROTOCOL_ERROR);
		assert.strictEqual(counted(since, 'mqtt-refused', MQTT_REASON.PROTOCOL_VERSION, 'connect'), 0);
	});

	it('counts a client that exceeds Receive Maximum as a protocol-error disconnect', async () => {
		const since = reports.length;
		const greedy = await connect('greedy', { clean: false });
		const packets = [];
		// QoS 2 exchanges the client never releases, one past the limit
		for (let messageId = 1; messageId <= RECEIVE_MAXIMUM + 1; messageId++)
			packets.push(
				mqttPacket.generate({ cmd: 'publish', topic: `${topicName}/greedy`, payload: '1', qos: 2, messageId })
			);
		greedy.socket.write(Buffer.concat(packets));
		await waitFor(() => greedy.closed || greedy.packets.some((packet) => packet.cmd === 'disconnect'), 20_000);
		greedy.socket.destroy();
		await assertCount(since, 1, 'mqtt-disconnect', MQTT_REASON.PROTOCOL_ERROR);
		assert.strictEqual(counted(since, 'mqtt-disconnect', MQTT_REASON.SERVER_ERROR, undefined), 0);
	});

	it('counts a keepalive timeout', async () => {
		const since = reports.length;
		const quiet = await connect('quiet', { clean: true, keepalive: 1 });
		await waitFor(() => quiet.closed, 5_000);
		assert.ok(quiet.closed, 'the server did not close a client that stopped sending');
		await assertCount(since, 1, 'mqtt-disconnect', MQTT_REASON.KEEPALIVE_TIMEOUT);
	});

	it('reports subscriptions and unacknowledged deliveries, and counts refused subscriptions', async () => {
		const since = reports.length;
		const subscriber = await connect('slow-acker', { clean: false });
		subscriber.socket.write(
			mqttPacket.generate({
				cmd: 'subscribe',
				messageId: 1,
				subscriptions: [
					{ topic: `${topicName}/held`, qos: 1 },
					{ topic: 'NoSuchResource/x', qos: 1 },
				],
			})
		);
		await waitFor(() => subscriber.packets.some((packet) => packet.cmd === 'suback'));
		for (let i = 0; i < 5; i++) await topicTable.publish('held', { value: i });
		await waitFor(() => subscriber.packets.filter((packet) => packet.cmd === 'publish').length >= 5);
		// nothing is acknowledged, so all five are outstanding at the next report
		await waitFor(
			() =>
				reports
					.slice(since)
					.some((metrics) => metrics.some((entry) => entry.metric === 'mqtt-backlog' && entry.unacknowledged >= 5)),
			10_000
		);
		assert.ok(
			reports
				.slice(since)
				.some((metrics) => metrics.some((entry) => entry.metric === 'mqtt-subscriptions' && entry.subscriptions >= 1))
		);
		await assertCount(since, 1, 'mqtt-refused', MQTT_REASON.TOPIC_INVALID, 'subscribe');
		subscriber.socket.destroy();
	});

	it('counts a delivery that finds the socket full', async () => {
		const since = reports.length;
		const reader = await connect('not-reading', { clean: true });
		reader.socket.write(
			mqttPacket.generate({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: `${topicName}/big`, qos: 0 }] })
		);
		await waitFor(() => reader.packets.some((packet) => packet.cmd === 'suback'));
		reader.socket.pause();
		const filler = 'x'.repeat(256 * 1024);
		for (let i = 0; i < 64; i++) await topicTable.publish('big', { value: filler });
		await waitFor(() => counted(since, 'mqtt-backpressure', undefined, undefined) > 0, 10_000);
		assert.ok(counted(since, 'mqtt-backpressure', undefined, undefined) > 0);
		reader.socket.destroy();
	});

	it('samples the latency of real deliveries', async () => {
		const since = reports.length;
		const reader = await connect('latency-reader', { clean: true });
		reader.socket.write(
			mqttPacket.generate({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: `${topicName}/timed`, qos: 0 }] })
		);
		await waitFor(() => reader.packets.some((packet) => packet.cmd === 'suback'));
		for (let i = 0; i < 64; i++) await topicTable.publish('timed', { value: i });
		await waitFor(() => reader.packets.filter((packet) => packet.cmd === 'publish').length >= 64);
		// 64 deliveries pass the 1-in-31 sampler at least twice
		await waitFor(() => counted(since, 'mqtt-delivery-latency', undefined, undefined) >= 2, 10_000);
		const samples = reports
			.slice(since)
			.flat()
			.filter((entry) => entry.metric === 'mqtt-delivery-latency');
		assert.ok(
			samples.every((entry) => entry.mean >= 0 && entry.mean < 5_000),
			samples.map((entry) => entry.mean).join()
		);
		reader.socket.destroy();
	});
});
