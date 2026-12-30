import assert from 'node:assert';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import WebSocket, { WebSocketServer } from 'ws';
import {
	NodeReplicationConnection,
	isAuthRejection,
	authorizationFailureClose,
	truncateCloseReason,
	AUTH_RETRY_MAX_MS,
} from '#src/pro/replication/replicationConnection';
import { inRejectionWait, findWedgedNodeUrls } from '#src/pro/replication/subscriptionManager';
import { retireDroppedDatabase, certificateRejectReason, upgradePrincipal } from '#src/pro/replication/replicator';
import { markAuthenticationRejectedInPlace } from '#src/security/deferredAuthentication';
import { notifyShardingRecoveryChange } from '#src/pro/replication/shardingRecovery';
import { componentStatusRegistry } from '#src/components/status/registry';
import { initLogBridge, handleStatusLog } from '#src/components/status/logBridge';
import { setStatusHandler } from '#src/utility/logging/harper_logger';
import { COMPONENT_STATUS_LEVELS } from '#src/components/status/types';

// the dist module object, whose connectedToNode / disconnectedFromNode the connection reads at call time
const subscriptionManager = createRequire(import.meta.url)('#src/pro/replication/subscriptionManager');

const KEY = 'replication.connection.peer.example.com/db';
const INITIAL_RETRY_TIME = 500;
const AUTH_RETRY_INITIAL_MS = 30_000;
const PERSISTENCE_MS = 30_000;
const START = 1_700_000_000_000;

function captureStatus() {
	const calls = [];
	setStatusHandler((options, level, tag, args) => {
		calls.push({ options, level, message: args.map(String).join(' ') });
		handleStatusLog(options, level, tag, args);
	});
	return calls;
}
async function statusSettled() {
	for (let i = 0; i < 3; i++) await Promise.resolve();
}
function truncatedCloseReason(reason) {
	return Buffer.byteLength(reason) > 123 ? Buffer.from(reason).subarray(0, 120).toString('utf8') + '...' : reason;
}

describe('isAuthRejection', () => {
	it('recognizes the policy reasons a server closes 1008 with, through the close-reason cap', () => {
		for (const reason of [
			'Unauthorized',
			'Unauthorized database subscription to data',
			'Unauthorized replication principal',
			'Node name mismatch',
			'no hdb_nodes entry for IP 10.0.0.9; run add_node from this node specifying the peer URL to register it',
			truncatedCloseReason(
				'no hdb_nodes entry for a.very.long.hostname.example.com; run add_node from this node specifying the peer URL to register it'
			),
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
			[1008, 'Replication database setup failed'],
			[1008, 'Expected an operation response'],
			[1008, ''],
			[1008, undefined],
			[1011, 'Unauthorized'],
			[1006, 'Unauthorized'],
			[undefined, undefined],
		])
			assert.strictEqual(isAuthRejection(code, reason), false, `${code} ${reason}`);
		assert.strictEqual(isAuthRejection(1006, 'connect ECONNREFUSED', 'ECONNREFUSED'), false);
	});

	it('classifies a database denial whose long name pushes the denial past the close-reason cap', () => {
		// 250 characters is the longest legal database name
		for (const name of ['data', 'd'.repeat(120), 'd'.repeat(250)]) {
			const reason = truncateCloseReason(`Access to database "${name}" is not permitted`);
			assert.ok(Buffer.byteLength(reason) <= 123);
			assert.strictEqual(isAuthRejection(1008, reason), true, `${name.length}-character name`);
		}
		assert.strictEqual(isAuthRejection(1008, 'Access to database'), false);
	});

	it('closes a refused credential as a policy refusal and an internal authorization fault as transient', () => {
		for (const statusCode of [401, 403])
			assert.deepStrictEqual(authorizationFailureClose(Object.assign(new Error('refused'), { statusCode })), [
				1008,
				'Unauthorized',
			]);
		for (const error of [
			new Error('lookup failed'),
			Object.assign(new Error('unavailable'), { statusCode: 503 }),
			Object.assign(new Error('odd'), { statusCode: '401' }),
			undefined,
			null,
		]) {
			const [code, reason] = authorizationFailureClose(error);
			assert.strictEqual(code, 1011, String(error));
			assert.strictEqual(isAuthRejection(code, reason), false, String(error));
		}
		assert.strictEqual(isAuthRejection(...authorizationFailureClose({ statusCode: 401 })), true);
	});

	it('settles an upgrade whose credential check faulted on this node as a fault, before any reject reason', () => {
		const ws = () => {
			const closes = [];
			return { closes, close: (code, reason) => closes.push([code, reason]), terminate() {} };
		};
		// a peer not in hdb_nodes always carries a reject reason; one whose credentials faulted is also marked internal
		const unregistered = (cause) => {
			const request = { ip: '10.0.0.9', _replicationAuthRejectReason: 'no hdb_nodes entry for 10.0.0.9' };
			if (cause) markAuthenticationRejectedInPlace(request, 401, 'Login failed', cause);
			return request;
		};
		const faulted = ws();
		let thrown;
		try {
			upgradePrincipal(faulted, unregistered('internal'));
		} catch (error) {
			thrown = error;
		}
		assert.deepStrictEqual(faulted.closes, []);
		assert.deepStrictEqual(authorizationFailureClose(thrown), [1011, 'Authorization failed']);
		for (const cause of ['credentials', undefined]) {
			const refused = ws();
			assert.strictEqual(upgradePrincipal(refused, unregistered(cause)), undefined);
			assert.deepStrictEqual(refused.closes, [[1008, 'no hdb_nodes entry for 10.0.0.9']], String(cause));
		}
		const user = { username: 'peer', replicates: true };
		const admitted = { ip: '10.0.0.9', user };
		markAuthenticationRejectedInPlace(admitted, 401, 'Login failed', 'internal');
		assert.strictEqual(upgradePrincipal(ws(), admitted), user);
	});

	it('sends a certificate refusal whole, with the remedy that fits its code', () => {
		for (const [code, remedy] of [
			['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'enableRootCAs'],
			['DEPTH_ZERO_SELF_SIGNED_CERT', 'enableRootCAs'],
			['CERT_HAS_EXPIRED', 'validity dates'],
			['CERT_NOT_YET_VALID', 'validity dates'],
			['ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED', "rejecting node's log"],
		]) {
			const reason = certificateRejectReason(code);
			assert.ok(Buffer.byteLength(reason) <= 123, `${reason} exceeds the close-reason cap`);
			assert.ok(reason.includes(remedy), reason);
			assert.strictEqual(isAuthRejection(1008, reason), true, reason);
		}
		assert.ok(!certificateRejectReason('CERT_HAS_EXPIRED').includes('CA'));
	});

	it('classifies a certificate the dialer refuses by the socket error code', () => {
		for (const code of [
			'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
			'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
			'SELF_SIGNED_CERT_IN_CHAIN',
			'CERT_HAS_EXPIRED',
			'CERT_NOT_YET_VALID',
		])
			assert.strictEqual(isAuthRejection(1006, 'the certificate provided was refused', code), true, code);
	});
});

describe('the rejection schedule and its status entry', () => {
	let calls;
	let originalDisconnectedFromNode;
	beforeEach(() => {
		componentStatusRegistry.reset();
		calls = captureStatus();
		originalDisconnectedFromNode = subscriptionManager.disconnectedFromNode;
		subscriptionManager.disconnectedFromNode = () => {};
	});
	afterEach(() => {
		subscriptionManager.disconnectedFromNode = originalDisconnectedFromNode;
		initLogBridge();
		componentStatusRegistry.reset();
	});

	function rejectedConnection({ retrieval = false } = {}) {
		const connection = new NodeReplicationConnection('wss://peer.example.com:9933', null, 'db', 'peer.example.com');
		if (!retrieval) connection.nodeSubscriptions = [];
		connection.random = () => 0.999999;
		let now = START;
		connection.now = () => now;
		const delays = [];
		connection.setReconnectTimer = (fire, ms) => {
			delays.push(ms);
			return { unref() {} };
		};
		let connects = 0;
		connection.connect = () => {
			connects++;
		};
		return { connection, delays, advance: (ms) => (now += ms), connects: () => connects };
	}
	function rejected(connection, reason = 'Unauthorized') {
		connection.reconnectScheduled = false;
		connection.noteAuthRejection(1008, reason);
		connection.closeRejected = true;
		connection.scheduleReconnect();
	}
	function transientClose(connection) {
		connection.reconnectScheduled = false;
		connection.scheduleReconnect();
	}

	it('keeps the first 30 s of a rejection on the transient schedule, unreported', () => {
		const { connection, delays } = rejectedConnection();
		for (let i = 0; i < 3; i++) rejected(connection);
		assert.deepStrictEqual(delays, [500, 999, 1999]);
		assert.strictEqual(connection.authRejection.count, 3);
		assert.strictEqual(connection.authRejection.reported, false);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY), undefined);
		assert.deepStrictEqual(calls, []);
	});

	it('once persistent, doubles from 30 s to the 10 min cap and reports every attempt in one entry', () => {
		const { connection, delays, advance } = rejectedConnection();
		rejected(connection);
		advance(PERSISTENCE_MS);
		for (let i = 0; i < 7; i++) rejected(connection);
		assert.deepStrictEqual(delays, [500, 30_000, 59_999, 119_999, 239_999, 479_999, 599_999, 599_999]);
		assert.strictEqual(connection.authBackoff.ceiling, AUTH_RETRY_MAX_MS);
		const status = componentStatusRegistry.getStatus(KEY);
		assert.strictEqual(status.status, COMPONENT_STATUS_LEVELS.ERROR);
		assert.strictEqual(status.occurrenceCount, 7);
		assert.match(
			status.message,
			/rejected 8 times since 2023-11-14T22:13:20.000Z: code 1008 "Unauthorized"; next attempt in 600s/
		);
		assert.strictEqual(calls[0].level, 'error');
		assert.deepStrictEqual(calls[0].options, { problem: KEY, expires: 120 }, 'twice the 30 s wait plus a minute');
		assert.deepStrictEqual(calls.at(-1).options, { problem: KEY, expires: 1260 });
	});

	it('an old rejection that was never reported does not turn a later outage into a slow, reported one', () => {
		const { connection, delays, advance } = rejectedConnection();
		rejected(connection);
		advance(PERSISTENCE_MS);
		transientClose(connection);
		transientClose(connection);
		assert.deepStrictEqual(delays, [500, 999, 1999]);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY), undefined);
		rejected(connection);
		assert.deepStrictEqual(delays, [500, 999, 1999, 30_000], 'a rejection itself is what makes the episode persistent');
	});

	it('a rejection returning within the slow cap of an acceptance continues the episode', () => {
		const { connection, delays, advance } = rejectedConnection();
		rejected(connection);
		advance(PERSISTENCE_MS);
		rejected(connection);
		connection.onDurableProgress(1000);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.HEALTHY);
		advance(5_000);
		rejected(connection);
		assert.strictEqual(connection.authRejection.count, 3);
		assert.deepStrictEqual(delays, [500, 30_000, 30_000], 'no fresh 30 s grace, and the reset schedule starts over');
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.ERROR);
		advance(AUTH_RETRY_MAX_MS);
		connection.onDurableProgress(2000);
		advance(AUTH_RETRY_MAX_MS + 1);
		rejected(connection);
		assert.strictEqual(connection.authRejection.count, 1, 'a rejection long after an acceptance is a new episode');
	});

	it('a session that merely stayed open clears the entry but not the schedule, so a returning rejection stays slow', () => {
		const { connection, delays, advance } = rejectedConnection();
		rejected(connection);
		advance(PERSISTENCE_MS);
		rejected(connection);
		rejected(connection);
		connection.clearAuthRejection('open');
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.HEALTHY);
		rejected(connection);
		assert.deepStrictEqual(delays, [500, 30_000, 59_999, 119_999]);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.ERROR);
	});

	it('durable progress after a session that merely stayed open still restarts the rejection schedule', () => {
		const { connection, delays, advance } = rejectedConnection();
		rejected(connection);
		advance(PERSISTENCE_MS);
		rejected(connection);
		rejected(connection);
		connection.clearAuthRejection('open');
		connection.onDurableProgress(1000);
		advance(5_000);
		rejected(connection);
		assert.strictEqual(connection.authRejection.count, 4, 'the reported episode is revived');
		assert.strictEqual(delays.at(-1), 30_000, 'on the reset schedule, not the escalated one');
	});

	it('an unreported episode kept by a timed acceptance is dropped once real progress arrives', () => {
		const { connection, delays, advance } = rejectedConnection();
		rejected(connection);
		advance(60_000);
		connection.clearAuthRejection('open');
		connection.onDurableProgress(1000);
		advance(60_000);
		rejected(connection);
		assert.strictEqual(connection.authRejection.count, 1);
		assert.deepStrictEqual(delays, [500, 500]);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY), undefined);
	});

	it('a new episode long after a timed acceptance starts the rejection schedule over', () => {
		const { connection, delays, advance } = rejectedConnection();
		rejected(connection);
		advance(PERSISTENCE_MS);
		rejected(connection);
		rejected(connection);
		connection.clearAuthRejection('open');
		advance(AUTH_RETRY_MAX_MS + 1);
		rejected(connection);
		advance(PERSISTENCE_MS);
		rejected(connection);
		assert.strictEqual(delays.at(-1), 30_000);
	});

	it('an unreported rejection that progress cleared is not revived, so a later one gets its 30 s grace', () => {
		const { connection, delays, advance } = rejectedConnection();
		rejected(connection);
		connection.onDurableProgress(1000);
		advance(60_000);
		rejected(connection);
		assert.strictEqual(connection.authRejection.count, 1);
		assert.deepStrictEqual(delays, [500, 500]);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY), undefined);
	});

	it('a transient close while a rejection persists keeps the rejection schedule without counting', () => {
		const { connection, delays, advance } = rejectedConnection();
		rejected(connection);
		advance(PERSISTENCE_MS);
		rejected(connection);
		transientClose(connection);
		assert.deepStrictEqual(delays, [500, 30_000, 59_999]);
		assert.strictEqual(connection.authRejection.count, 2);
	});

	it('durable receive progress clears a reported rejection, resolves the entry and restarts both schedules', () => {
		const { connection, delays, advance } = rejectedConnection();
		rejected(connection);
		advance(PERSISTENCE_MS);
		rejected(connection);
		calls.length = 0;
		connection.onDurableProgress(1000);
		assert.strictEqual(connection.authRejection, undefined);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.HEALTHY);
		assert.deepStrictEqual(calls[0].options, { resolves: KEY });
		assert.match(calls[0].message, /accepted again after 2 rejected attempts/);
		transientClose(connection);
		rejected(connection);
		advance(PERSISTENCE_MS);
		rejected(connection);
		assert.deepStrictEqual(delays, [500, 30_000, 500, 30_000, 59_999]);
	});

	it('a rejection that was never reported clears silently', () => {
		const { connection } = rejectedConnection();
		rejected(connection);
		connection.onDurableProgress(1000);
		assert.strictEqual(connection.authRejection, undefined);
		assert.deepStrictEqual(calls, []);
	});

	it('unsubscribing resolves a reported entry without a log line and drops the pending retry', async () => {
		const { connection, advance } = rejectedConnection();
		rejected(connection);
		advance(PERSISTENCE_MS);
		rejected(connection);
		calls.length = 0;
		connection.unsubscribe();
		await statusSettled();
		assert.strictEqual(connection.authRejection, undefined);
		assert.strictEqual(connection.pendingReconnect, undefined);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.HEALTHY);
		assert.deepStrictEqual(calls, [{ options: { resolves: KEY }, level: null, message: '' }]);
	});

	it('dropping the database cancels a link waiting out a rejection and resolves its entry', async () => {
		const { connection, advance } = rejectedConnection();
		rejected(connection);
		advance(PERSISTENCE_MS);
		rejected(connection);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.ERROR);
		const dbConnections = new Map([['db', connection]]);
		retireDroppedDatabase('db', new Map([['wss://peer.example.com:9933', dbConnections]]));
		await statusSettled();
		assert.strictEqual(dbConnections.has('db'), false);
		assert.strictEqual(connection.intentionallyUnsubscribed, true);
		assert.strictEqual(connection.pendingReconnect, undefined, 'no retry left armed');
		assert.strictEqual(connection.authRejection, undefined);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.HEALTHY);
	});

	it('a retrieval connection keeps the slow schedule but raises no status entry it could never resolve', async () => {
		const { connection, delays, advance } = rejectedConnection({ retrieval: true });
		rejected(connection);
		advance(PERSISTENCE_MS);
		rejected(connection);
		rejected(connection);
		await statusSettled();
		assert.deepStrictEqual(delays, [500, 30_000, 59_999]);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY), undefined);
		assert.deepStrictEqual(calls, []);
	});

	it('a copy hold that ends early still waits out the rejection delay, and the entry names the armed wait', () => {
		const { connection, delays, advance, connects } = rejectedConnection();
		connection.setReconnectTimer = (fire, ms) => {
			delays.push(ms);
			return setTimeout(fire, ms);
		};
		connection.copyStall.noteClosed = () => ({ holdMs: 600_000 });
		rejected(connection);
		advance(PERSISTENCE_MS);
		rejected(connection);
		assert.deepStrictEqual(delays, [600_000, 600_000]);
		assert.match(componentStatusRegistry.getStatus(KEY).message, /next attempt in 600s/);
		notifyShardingRecoveryChange('db');
		assert.deepStrictEqual(delays, [600_000, 600_000, 30_000], 'the rejection delay, not an immediate redial');
		assert.strictEqual(connects(), 0);
		connection.pendingReconnect.cancel();
	});

	it('the status key keeps the peer name the episode started with', () => {
		const { connection, advance } = rejectedConnection();
		connection.nodeName = undefined;
		connection.configuredNodeName = 'tentative';
		rejected(connection);
		connection.nodeName = 'peer.example.com';
		advance(PERSISTENCE_MS);
		rejected(connection);
		const key = 'replication.connection.tentative/db';
		assert.strictEqual(componentStatusRegistry.getStatus(key).status, COMPONENT_STATUS_LEVELS.ERROR);
		connection.onDurableProgress(1000);
		assert.strictEqual(componentStatusRegistry.getStatus(key).status, COMPONENT_STATUS_LEVELS.HEALTHY);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY), undefined);
	});

	it('a failover link names the peer it dialed, not the origin it relays for', () => {
		const { connection, advance } = rejectedConnection();
		// subscribeToNode sets nodeName to the origin a proxied failover link relays for
		connection.nodeName = 'origin.example.com';
		rejected(connection);
		advance(PERSISTENCE_MS);
		rejected(connection);
		assert.match(componentStatusRegistry.getStatus(KEY).message, /^Replication to peer\.example\.com /);
		assert.strictEqual(componentStatusRegistry.getStatus('replication.connection.origin.example.com/db'), undefined);
		connection.onDurableProgress(1000);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.HEALTHY);
	});
});

describe('the wedge reconcile and a link in a rejection wait', () => {
	const now = START;
	const policyClose = { code: 1008, reason: 'Unauthorized', at: now - 60_000, rejected: true };
	it('leaves a link whose last close was a recent policy rejection to its own schedule', () => {
		assert.strictEqual(inRejectionWait({ lastClose: policyClose }, now, 30_000), true);
		assert.strictEqual(
			inRejectionWait({ lastClose: { ...policyClose, at: now - AUTH_RETRY_MAX_MS - 30_001 } }, now, 30_000),
			false
		);
		assert.strictEqual(
			inRejectionWait({ lastClose: { code: 1006, reason: '', at: now - 60_000 } }, now, 30_000),
			false
		);
		assert.strictEqual(
			inRejectionWait(
				{ lastClose: { code: 1008, reason: 'Unauthorized', at: now - 60_000, rejected: false } },
				now,
				30_000
			),
			false,
			'a rejection still inside its transient grace is not a rejection wait'
		);
		assert.strictEqual(inRejectionWait({}, now, 30_000), false);
	});

	it('findWedgedNodeUrls skips it and still flags an ordinary wedge', () => {
		const worker = {};
		const wedged = (lastClose) =>
			findWedgedNodeUrls(
				new Map([
					[
						'wss://peer:9933',
						new Map([['db', { worker, connected: false, disconnectedAt: now - 60_000, nodes: [{}], lastClose }]]),
					],
				]),
				[worker],
				now,
				30_000,
				() => true
			);
		assert.deepStrictEqual([...wedged(policyClose)], []);
		assert.deepStrictEqual([...wedged({ code: 1006, reason: '', at: now - 60_000 })], ['wss://peer:9933']);
	});
});

describe('NodeReplicationConnection against a real peer', () => {
	let server;
	let url;
	let closeWith;
	let opened;
	let reports;
	let originalDisconnectedFromNode;
	let originalConnectedToNode;
	const sockets = new Set();

	before(async () => {
		server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
		server.on('connection', (socket) => {
			opened++;
			sockets.add(socket);
			socket.on('close', () => sockets.delete(socket));
			if (closeWith) socket.close(closeWith.code, closeWith.reason);
		});
		await once(server, 'listening');
		url = `ws://127.0.0.1:${server.address().port}`;
		// suite-wide, so a close that lands after a test ends still finds a function
		originalDisconnectedFromNode = subscriptionManager.disconnectedFromNode;
		originalConnectedToNode = subscriptionManager.connectedToNode;
		subscriptionManager.disconnectedFromNode = (report) => reports.push(report);
		subscriptionManager.connectedToNode = () => {};
	});
	after(() => {
		if (originalDisconnectedFromNode) {
			subscriptionManager.disconnectedFromNode = originalDisconnectedFromNode;
			subscriptionManager.connectedToNode = originalConnectedToNode;
		}
		for (const socket of sockets) socket.terminate();
		server?.close();
	});
	beforeEach(() => {
		componentStatusRegistry.reset();
		initLogBridge();
		opened = 0;
		reports = [];
	});
	afterEach(() => {
		componentStatusRegistry.reset();
	});

	function dial() {
		const connection = new NodeReplicationConnection(url, null, 'db', 'peer.example.com');
		connection.nodeSubscriptions = [];
		connection.random = () => 0.999999;
		let now = START;
		connection.now = () => now;
		const retries = [];
		connection.setReconnectTimer = (fire, ms) => {
			retries.push({ fire, ms });
			return { unref() {} };
		};
		return { connection, retries, advance: (ms) => (now += ms) };
	}
	async function closedAttempt(connection, previousSocket) {
		const deadline = Date.now() + 5000;
		while (connection.socket === previousSocket || connection.socket.readyState !== WebSocket.CLOSED) {
			assert.ok(Date.now() < deadline, 'the attempt did not close within 5 s');
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}
	async function until(condition, what) {
		const deadline = Date.now() + 5000;
		while (!condition()) {
			assert.ok(Date.now() < deadline, `${what} did not happen within 5 s`);
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}

	it("classifies the peer's 1008 reason, paces a persistent rejection and keeps cluster_status's reason current", async () => {
		closeWith = { code: 1008, reason: 'Unauthorized' };
		const { connection, retries, advance } = dial();
		await connection.connect();
		await closedAttempt(connection, undefined);
		assert.strictEqual(opened, 1);
		assert.deepStrictEqual(
			retries.map((retry) => retry.ms),
			[INITIAL_RETRY_TIME],
			'the first rejection is transient'
		);
		assert.strictEqual(connection.authRejection.count, 1);
		assert.deepStrictEqual(reports, [
			{
				name: 'peer.example.com',
				database: 'db',
				url,
				subscriptionUrl: undefined,
				finished: false,
				closeCode: 1008,
				closeReason: 'Unauthorized',
				assignment: undefined,
			},
		]);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY), undefined);

		advance(PERSISTENCE_MS);
		let previous = connection.socket;
		retries.at(-1).fire();
		await closedAttempt(connection, previous);
		assert.deepStrictEqual(
			retries.map((retry) => retry.ms),
			[INITIAL_RETRY_TIME, AUTH_RETRY_INITIAL_MS]
		);
		const status = componentStatusRegistry.getStatus(KEY);
		assert.strictEqual(status.status, COMPONENT_STATUS_LEVELS.ERROR);
		assert.match(status.message, /rejected 2 times since .*: code 1008 "Unauthorized"; next attempt in 30s/);
		assert.strictEqual(reports.length, 2, 'each reopened attempt reports its close');
		assert.strictEqual(reports[1].rejected, true);
		assert.strictEqual(reports[0].rejected, undefined, 'the transient first attempt was no rejection wait');

		closeWith = { code: 1008, reason: 'Unauthorized database subscription to db' };
		previous = connection.socket;
		retries.at(-1).fire();
		await closedAttempt(connection, previous);
		assert.deepStrictEqual(
			retries.map((retry) => retry.ms),
			[INITIAL_RETRY_TIME, AUTH_RETRY_INITIAL_MS, 59_999]
		);
		assert.strictEqual(reports.length, 3, 'a changed reason reaches the main thread');
		assert.strictEqual(reports[2].closeReason, 'Unauthorized database subscription to db');
		connection.intentionallyUnsubscribed = true;
	});

	it('a link in a rejection wait reports every attempt even when it never reopens; a transient one does not', () => {
		const { connection } = dial();
		connection.isConnected = false;
		connection.reportDisconnected(false, 1006, 'certificate refused (CERT_HAS_EXPIRED)', false);
		connection.reportDisconnected(false, 1006, 'certificate refused (CERT_HAS_EXPIRED)', true);
		connection.reportDisconnected(false, 1006, 'certificate refused (CERT_HAS_EXPIRED)', true);
		assert.deepStrictEqual(
			reports.map((report) => [report.closeReason, report.rejected]),
			[
				['certificate refused (CERT_HAS_EXPIRED)', true],
				['certificate refused (CERT_HAS_EXPIRED)', true],
			]
		);
	});

	it('keeps a close that is not a policy rejection on the transient schedule, with no rejection state', async () => {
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
		assert.strictEqual(reports[0].closeReason, 'Error handling subscription to node Error: boom');
		connection.intentionallyUnsubscribed = true;
	});

	it('an empty subscription defers the timed acceptance until a restored subscription is served', async () => {
		closeWith = undefined;
		const { connection } = dial();
		connection.acceptanceDelayMs = 30;
		connection.noteAuthRejection(1008, 'Unauthorized');
		connection.authRejection.reported = true;
		await connection.connect();
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.ok(connection.authRejection, 'nothing was accepted while the subscription was empty');
		connection.subscribe([{ name: 'peer.example.com', url }], true);
		assert.ok(connection.authRejection, 'the restored request gets a full window before it counts as accepted');
		await until(() => connection.authRejection === undefined, 'acceptance after the subscription returned');
		connection.intentionallyUnsubscribed = true;
		connection.socket.terminate();
	});

	it("a replaced socket's late open does not cancel the live socket's acceptance", async () => {
		closeWith = undefined;
		const { connection } = dial();
		connection.acceptanceDelayMs = 30;
		connection.nodeSubscriptions = [{ name: 'peer.example.com', url }];
		connection.noteAuthRejection(1008, 'Unauthorized');
		connection.authRejection.reported = true;
		await connection.connect();
		const replaced = connection.socket;
		await until(() => replaced.readyState === WebSocket.OPEN, 'the first socket to open');
		const live = { readyState: WebSocket.OPEN, _socket: { unref() {} }, terminate() {} };
		connection.socket = live;
		connection.armAcceptance(live);
		replaced.emit('open');
		await until(() => connection.authRejection === undefined, "acceptance on the live socket's timer");
		connection.intentionallyUnsubscribed = true;
		replaced.terminate();
	});

	it("a replaced socket's late open neither starts a session on nor terminates the replacement", async () => {
		closeWith = undefined;
		for (const readyState of [WebSocket.CONNECTING, WebSocket.OPEN]) {
			const { connection } = dial();
			connection.nodeSubscriptions = [{ name: 'peer.example.com', url }];
			await connection.connect();
			const replaced = connection.socket;
			await until(() => replaced.readyState === WebSocket.OPEN, 'the first socket to open');
			const touched = [];
			const replacement = {
				readyState,
				get _socket() {
					touched.push('_socket');
					return readyState === WebSocket.OPEN ? { unref() {} } : null;
				},
				on: () => touched.push('on'),
				once: () => touched.push('once'),
				send: () => touched.push('send'),
				terminate: () => touched.push('terminate'),
				close: () => touched.push('close'),
			};
			connection.socket = replacement;
			replaced.emit('open');
			assert.deepStrictEqual(touched, [], `replacement in readyState ${readyState}`);
			await until(() => replaced.readyState === WebSocket.CLOSED, 'the stale socket to be closed');
			connection.intentionallyUnsubscribed = true;
		}
	});

	it('a session the peer keeps open past the rejection window counts as accepted', async () => {
		closeWith = undefined;
		const { connection } = dial();
		connection.acceptanceDelayMs = 30;
		connection.nodeSubscriptions = [{ name: 'peer.example.com', url }];
		connection.noteAuthRejection(1008, 'Unauthorized');
		connection.authRejection.reported = true;
		componentStatusRegistry.setStatus(KEY, COMPONENT_STATUS_LEVELS.ERROR, 'rejected');
		await connection.connect();
		await until(() => connection.authRejection === undefined, 'acceptance');
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.HEALTHY);
		connection.intentionallyUnsubscribed = true;
		connection.socket.terminate();
	});
});
