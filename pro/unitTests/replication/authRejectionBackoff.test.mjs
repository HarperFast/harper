/**
 * A peer that refuses this node as a matter of policy (a 1008 close carrying a policy reason, or a
 * certificate the dialer itself refuses) is retried on the rejection schedule, reported as a per-link
 * status entry, and cleared once the peer serves the subscription again (harper#1635).
 */
import assert from 'node:assert';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import sinon from 'sinon';
import WebSocket, { WebSocketServer } from 'ws';
import { NodeReplicationConnection, isAuthRejection } from '#src/pro/replication/replicationConnection';
import { componentStatusRegistry } from '#src/components/status/registry';
import { initLogBridge } from '#src/components/status/logBridge';
import { COMPONENT_STATUS_LEVELS } from '#src/components/status/types';

// the dist module object, whose disconnectedFromNode the connection reads at call time
const subscriptionManager = createRequire(import.meta.url)('#src/pro/replication/subscriptionManager');

const KEY = 'replication.connection.peer_example_com.db';
const INITIAL_RETRY_TIME = 500;
const AUTH_RETRY_INITIAL_MS = 30_000;
const AUTH_RETRY_MAX_MS = 600_000;

// a status-only call (no chained log method) reaches the registry on a microtask
async function statusSettled() {
	for (let i = 0; i < 3; i++) await Promise.resolve();
}

describe('isAuthRejection', () => {
	it('recognizes the policy reasons a server closes 1008 with', () => {
		for (const reason of [
			'Unauthorized',
			'Unauthorized database subscription to data',
			'Node name mismatch',
			'no hdb_nodes entry for IP 10.0.0.9; run add_node from this node specifying the peer URL to register it',
			'no hdb_nodes entry for peer.example.com; run add_node from this node specifying the peer URL to regis...',
			"certificate from DNS:peer.example.com was not accepted (CERT_HAS_EXPIRED); add its CA to this node's trusted CAs",
			'Access to database "data" is not permitted',
		])
			assert.strictEqual(isAuthRejection(1008, reason), true, reason);
	});

	it('leaves every other 1008, and every other code, on the transient schedule', () => {
		for (const [code, reason] of [
			[1008, 'Error handling subscription to node Error: boom'],
			[1008, 'Invalid sequence idNaN'],
			[1008, 'Invalid copy anchor'],
			[1008, 'Connection has no subscriptions and is no longer used'],
			[1008, ''],
			[1008, undefined],
			[1011, 'Unauthorized'],
			[1006, 'Unauthorized'],
			[undefined, undefined],
		])
			assert.strictEqual(isAuthRejection(code, reason), false, `${code} ${reason}`);
		assert.strictEqual(isAuthRejection(1006, 'connect ECONNREFUSED', 'ECONNREFUSED'), false);
	});

	it('classifies a certificate the dialer refuses by the socket error code', () => {
		for (const code of ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_HAS_EXPIRED'])
			assert.strictEqual(isAuthRejection(1006, 'the certificate provided was refused', code), true, code);
	});
});

describe('NodeReplicationConnection against a peer that closes every socket itself', () => {
	let server;
	let url;
	let closeWith;
	let opened;
	let reports;
	let originalDisconnectedFromNode;
	let originalConnectedToNode;

	before(async () => {
		server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
		server.on('connection', (socket) => {
			opened++;
			socket.close(closeWith.code, closeWith.reason);
		});
		await once(server, 'listening');
		url = `ws://127.0.0.1:${server.address().port}`;
	});
	after(() => server.close());
	beforeEach(() => {
		componentStatusRegistry.reset();
		initLogBridge();
		opened = 0;
		reports = [];
		originalDisconnectedFromNode = subscriptionManager.disconnectedFromNode;
		originalConnectedToNode = subscriptionManager.connectedToNode;
		subscriptionManager.disconnectedFromNode = (report) => reports.push(report);
		subscriptionManager.connectedToNode = () => {};
	});
	afterEach(() => {
		subscriptionManager.disconnectedFromNode = originalDisconnectedFromNode;
		subscriptionManager.connectedToNode = originalConnectedToNode;
		componentStatusRegistry.reset();
	});

	function dial() {
		const connection = new NodeReplicationConnection(url, null, 'db', 'peer.example.com');
		connection.nodeSubscriptions = [];
		// the top of the jitter window, so every draw is just under its ceiling
		connection.random = () => 0.999999;
		const retries = [];
		connection.setReconnectTimer = (fire, ms) => {
			retries.push({ fire, ms });
			return { unref() {} };
		};
		return { connection, retries };
	}
	// the close handler has run by the time a later task sees the socket closed
	async function closedAttempt(connection, previousSocket) {
		const deadline = Date.now() + 5000;
		while (connection.socket === previousSocket || connection.socket.readyState !== WebSocket.CLOSED) {
			assert.ok(Date.now() < deadline, 'the attempt did not close within 5 s');
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}

	it('paces a policy rejection on the 30 s schedule, reports it, and carries the reason to the main thread', async () => {
		closeWith = { code: 1008, reason: 'Unauthorized' };
		const { connection, retries } = dial();
		await connection.connect();
		await closedAttempt(connection, undefined);

		assert.strictEqual(opened, 1);
		assert.deepStrictEqual(
			retries.map((retry) => retry.ms),
			[AUTH_RETRY_INITIAL_MS]
		);
		assert.deepStrictEqual(connection.authRejection.count, 1);
		assert.deepStrictEqual(reports, [
			{ name: 'peer.example.com', database: 'db', url, finished: false, closeCode: 1008, closeReason: 'Unauthorized' },
		]);
		const status = componentStatusRegistry.getStatus(KEY);
		assert.strictEqual(status.status, COMPONENT_STATUS_LEVELS.ERROR);
		assert.match(status.message, /rejected 1 time since .*: code 1008 "Unauthorized"; next attempt in 30s/);

		const firstSocket = connection.socket;
		retries[0].fire();
		await closedAttempt(connection, firstSocket);
		assert.strictEqual(opened, 2);
		assert.strictEqual(connection.authRejection.count, 2);
		assert.deepStrictEqual(
			retries.map((retry) => retry.ms),
			[AUTH_RETRY_INITIAL_MS, 2 * AUTH_RETRY_INITIAL_MS - 1]
		);
		assert.match(componentStatusRegistry.getStatus(KEY).message, /rejected 2 times/);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).occurrenceCount, 2);
		connection.intentionallyUnsubscribed = true;
	});

	it('keeps a close that is not a policy rejection on the transient schedule, with no status entry', async () => {
		closeWith = { code: 1011, reason: 'Error handling subscription to node Error: boom' };
		const { connection, retries } = dial();
		await connection.connect();
		await closedAttempt(connection, undefined);

		assert.deepStrictEqual(
			retries.map((retry) => retry.ms),
			[INITIAL_RETRY_TIME]
		);
		assert.strictEqual(connection.authRejection, undefined);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY), undefined);
		assert.deepStrictEqual(reports[0].closeCode, 1011);
		assert.deepStrictEqual(reports[0].closeReason, 'Error handling subscription to node Error: boom');
		connection.intentionallyUnsubscribed = true;
	});
});

describe('the rejection schedule and its status entry', () => {
	let clock;
	beforeEach(() => {
		// the bridge's expiry reads performance.now(); microtasks stay real so a status-only call still lands
		clock = sinon.useFakeTimers({
			now: 1_700_000_000_000,
			toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
			// the earlier describe left the bridge a real expiry timer for the same key
			shouldClearNativeTimers: true,
		});
		componentStatusRegistry.reset();
		initLogBridge();
	});
	afterEach(() => {
		clock.restore();
		sinon.restore();
		componentStatusRegistry.reset();
	});

	function rejectedConnection() {
		const connection = new NodeReplicationConnection('wss://peer.example.com:9933', null, 'db', 'peer.example.com');
		connection.random = () => 0.999999;
		const delays = [];
		connection.setReconnectTimer = (fire, ms) => {
			delays.push(ms);
			return setTimeout(fire, ms);
		};
		sinon.stub(connection, 'connect');
		return { connection, delays };
	}
	// what the close handler does for a policy close
	function rejected(connection, reason = 'Unauthorized') {
		connection.reconnectScheduled = false;
		connection.noteAuthRejection(1008, reason);
		connection.scheduleReconnect();
	}
	function transientClose(connection) {
		connection.reconnectScheduled = false;
		connection.scheduleReconnect();
	}

	it('doubles from 30 s to the 10 min cap, counting every rejection in one entry', () => {
		const { connection, delays } = rejectedConnection();
		for (let i = 0; i < 7; i++) rejected(connection);
		assert.deepStrictEqual(delays, [30_000, 59_999, 119_999, 239_999, 479_999, 599_999, 599_999]);
		assert.strictEqual(connection.authBackoff.ceiling, AUTH_RETRY_MAX_MS);
		const status = componentStatusRegistry.getStatus(KEY);
		assert.strictEqual(status.status, COMPONENT_STATUS_LEVELS.ERROR);
		assert.strictEqual(status.occurrenceCount, 7);
		assert.match(
			status.message,
			/rejected 7 times since 2023-11-14T22:13:20.000Z: code 1008 "Unauthorized"; next attempt in 600s/
		);
	});

	it('a transient close while rejected stays on the rejection schedule; one before any rejection does not', () => {
		const fresh = rejectedConnection();
		transientClose(fresh.connection);
		assert.deepStrictEqual(fresh.delays, [INITIAL_RETRY_TIME]);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY), undefined);

		const { connection, delays } = rejectedConnection();
		rejected(connection);
		transientClose(connection);
		assert.deepStrictEqual(delays, [30_000, 59_999]);
		assert.strictEqual(connection.authRejection.count, 1, 'a transient close is not another rejection');
	});

	it('the peer serving the subscription again resolves the entry and restarts the schedule', async () => {
		const { connection, delays } = rejectedConnection();
		rejected(connection);
		rejected(connection);
		connection.onSubscriptionAccepted();
		assert.strictEqual(connection.authRejection, undefined);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.HEALTHY);

		transientClose(connection);
		rejected(connection);
		assert.deepStrictEqual(delays, [30_000, 59_999, INITIAL_RETRY_TIME, 30_000]);
	});

	it('durable receive progress counts as the peer serving the subscription', () => {
		const { connection } = rejectedConnection();
		rejected(connection);
		connection.onDurableProgress(1000);
		assert.strictEqual(connection.authRejection, undefined);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.HEALTHY);
	});

	it('unsubscribing resolves the entry without a log line', async () => {
		const { connection } = rejectedConnection();
		rejected(connection);
		connection.unsubscribe();
		await statusSettled();
		assert.strictEqual(connection.authRejection, undefined);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.HEALTHY);
	});

	it('an entry a stopped dialer no longer refreshes expires on its own', () => {
		const { connection } = rejectedConnection();
		rejected(connection);
		connection.intentionallyUnsubscribed = true; // the armed retry fires into a stubbed connect()
		clock.tick(119_000);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.ERROR);
		clock.tick(2_000);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.HEALTHY);
	});

	it('a changed node record retries at the transient floor instead of waiting out the rejection delay', () => {
		const { connection, delays } = rejectedConnection();
		rejected(connection);
		connection.expediteReconnect();
		assert.deepStrictEqual(delays, [30_000, INITIAL_RETRY_TIME]);
		clock.tick(INITIAL_RETRY_TIME);
		assert.strictEqual(connection.connect.callCount, 1);
		clock.tick(30_000);
		assert.strictEqual(connection.connect.callCount, 1, 'the superseded 30 s retry was cancelled');
	});

	it('expediting is a no-op without a rejection or without a pending retry', () => {
		const { connection, delays } = rejectedConnection();
		transientClose(connection);
		connection.expediteReconnect();
		assert.deepStrictEqual(delays, [INITIAL_RETRY_TIME]);
		clock.tick(INITIAL_RETRY_TIME);
		connection.noteAuthRejection(1008, 'Unauthorized');
		connection.expediteReconnect();
		assert.deepStrictEqual(delays, [INITIAL_RETRY_TIME]);
	});
});
