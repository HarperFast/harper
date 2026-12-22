// Drives the real ITC restore close and reload phases over real stores, with no file swap between them, which is what
// a failed restore does.
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { mock } from 'node:test';
import { decode, encode } from 'msgpackr';
import { closeDatabase, databases, resetDatabases, table } from '#src/resources/databases';
import { server } from '#src/server/Server';
import { schemaHandler } from '#src/server/itc/serverHandlers';
import { Decoder, readAuditEntry } from '#src/resources/auditStore';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import {
	createPendingDatabaseSubscription,
	databaseSubscriptions,
	expirePendingDatabaseSubscription,
	registeredDatabaseSubscription,
	replicateOverWS,
	subscriptionForDatabase,
} from '#src/pro/replication/replicationConnection';
import { retireClosedSubscriptionsOnSchemaEvents, setReplicator } from '#src/pro/replication/replicator';

const SUBSCRIPTION_REQUEST = 129;
const NODE_NAME = 140;
const SEQUENCE_ID_UPDATE = 143;
const GET_RECORD = 133;
const GET_RECORD_RESPONSE = 134;

class Socket extends EventEmitter {
	readyState = 1;
	sent = [];
	closedWith;
	_socket = Object.assign(new EventEmitter(), { bytesRead: 0, bytesWritten: 0, writableNeedDrain: false });
	send(data) {
		this.sent.push(data[0] > 127 ? decode(Buffer.from(data)) : Buffer.from(data));
	}
	close(code = 1000, reason = '') {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.closedWith = { code, reason };
		this.emit('close', code, Buffer.from(reason));
	}
	terminate() {
		this.close(1006);
	}
	ping() {}
	pause() {}
	resume() {}
}

async function until(predicate, description) {
	const deadline = Date.now() + 10_000;
	while (!predicate()) {
		assert.ok(Date.now() < deadline, description);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function streamedIds(socket) {
	const ids = [];
	for (const frame of socket.sent) {
		if (!Buffer.isBuffer(frame)) continue;
		const decoder = new Decoder(frame.buffer, frame.byteOffset, frame.byteLength);
		decoder.position = 8;
		while (decoder.position < frame.length) {
			const length = decoder.readInt();
			const offset = decoder.position;
			decoder.position += length;
			if (length === 9 && frame[offset] === 11) continue;
			ids.push(readAuditEntry(frame, offset, offset + length).recordId);
		}
	}
	return ids;
}

function declare(database, tableName) {
	return table({ database, table: tableName, audit: true, attributes: [{ name: 'id', isPrimaryKey: true }] });
}

async function restoreInPlace(database, Table, afterClose) {
	const databaseDir = Table.primaryStore.rootStore.path;
	const restoreToken = `${database}-restore`;
	const message = { originator: 0, operation: 'restore_backup', schema: database, databaseDir, restoreToken };
	await schemaHandler({ type: 'schema', message: { ...message, restorePhase: 'close' } });
	afterClose?.();
	await schemaHandler({ type: 'schema', message: { ...message, restorePhase: 'reload', generationReplaced: false } });
	return databases[database];
}

function connectPeer(database) {
	const socket = new Socket();
	replicateOverWS(socket, {}, { name: `${database}-peer`, replicates: true });
	socket.emit(
		'message',
		encode([NODE_NAME, `${database}-peer`, database, [], buildLocalCapabilities(90_000, false, true)])
	);
	return socket;
}

function requestSubscription(socket, tables) {
	socket.emit(
		'message',
		encode([SUBSCRIPTION_REQUEST, [{ name: server.hostname, startTime: 1, tables, replicateByDefault: false }], []])
	);
}

function subscribePeer(database, tables) {
	const socket = connectPeer(database);
	requestSubscription(socket, tables);
	return socket;
}

describe('replication subscription across an online restore', function () {
	this.timeout(30_000);
	let socket;
	before(() => retireClosedSubscriptionsOnSchemaEvents(databaseSubscriptions));
	afterEach(() => socket?.close());

	it('retires the subscription at the close, and a peer streams the reloaded database', async () => {
		const database = 'restoredSubscriptionStream';
		const Rows = declare(database, 'Rows');
		const Dropped = declare(database, 'Dropped');
		await Rows.put('before', { id: 'before' });
		setReplicator(database, Rows, {});
		setReplicator(database, Dropped, {});
		await until(() => databaseSubscriptions.get(database)?.auditStore, 'initial subscription');
		const stale = databaseSubscriptions.get(database);
		assert.strictEqual(stale.tableById[Dropped.tableId], Dropped);

		const reloaded = await restoreInPlace(database, Rows, () => {
			assert.strictEqual(stale.retired, true, 'retired by the close phase');
			assert.strictEqual(stale.closed, true, 'its queue is closed, ending the old apply loop');
			assert.strictEqual(databaseSubscriptions.get(database), undefined);
		});

		assert.notStrictEqual(reloaded.Rows, Rows, 'the reload builds new table classes');

		setReplicator(database, reloaded.Rows, {});
		const fresh = databaseSubscriptions.get(database);
		assert.notStrictEqual(fresh, stale);
		assert.strictEqual(fresh.auditStore, reloaded.Rows.auditStore);
		assert.strictEqual(fresh.tableById[reloaded.Rows.tableId], reloaded.Rows);
		assert.ok(
			fresh.tableById.every((Table) => !Table || Table === reloaded[Table.tableName]),
			'no table class from before the restore'
		);
		assert.strictEqual(fresh.tableById[Dropped.tableId], undefined, 'a table that did not register again');

		await reloaded.Rows.put('after', { id: 'after' });
		socket = subscribePeer(database, ['Rows']);
		await until(() => streamedIds(socket).includes('after') || socket.closedWith, 'the peer is streamed rows');
		assert.strictEqual(socket.closedWith, undefined, `the peer was closed: ${JSON.stringify(socket.closedWith)}`);
		assert.ok(streamedIds(socket).includes('before'));
	});

	it('closes a session bound to the queue when the restore retires it, idle or not', async () => {
		const database = 'restoredSubscriptionLiveSession';
		const Rows = declare(database, 'Rows');
		await Rows.put('before', { id: 'before' });
		setReplicator(database, Rows, {});
		await until(() => databaseSubscriptions.get(database)?.auditStore, 'initial subscription');
		socket = subscribePeer(database, ['Rows']);
		await until(() => streamedIds(socket).includes('before') || socket.closedWith, 'the session streams');
		assert.strictEqual(socket.closedWith, undefined);
		const framesBefore = socket.sent.length;

		await restoreInPlace(database, Rows, () => {
			assert.strictEqual(socket.closedWith?.code, 1011, 'closed by the retirement, with no further peer frame');
			assert.match(socket.closedWith.reason, /was retired/);
		});

		assert.deepStrictEqual(
			socket.sent.slice(framesBefore).filter((frame) => Buffer.isBuffer(frame)),
			[],
			'nothing streamed from the closed generation after the close began'
		);
	});

	it('retires a closed queue a live session finds before any sweep, and closes the session', async () => {
		const database = 'restoredSubscriptionUnsweptSession';
		const subscriptions = new Map();
		const Rows = declare(database, 'Rows');
		setReplicator(database, Rows, { databaseSubscriptions: subscriptions });
		await until(() => subscriptions.get(database)?.auditStore, 'initial subscription');
		const stale = subscriptions.get(database);
		socket = new Socket();
		replicateOverWS(socket, { databaseSubscriptions: subscriptions }, { name: `${database}-peer`, replicates: true });
		socket.emit(
			'message',
			encode([NODE_NAME, `${database}-peer`, database, [], buildLocalCapabilities(90_000, false, true)])
		);
		await until(() => socket.sent.some((frame) => frame[0] === NODE_NAME), 'handshake');

		assert.ok(await closeDatabase(database));
		requestSubscription(socket, ['Rows']);

		await until(() => socket.closedWith, 'the session to close');
		assert.match(socket.closedWith.reason, /was retired/);
		assert.strictEqual(stale.retired, true, 'retired for every session on it, not only this one');
		assert.strictEqual(subscriptions.has(database), false);
		resetDatabases();
	});

	it('closes a session that waited across the restore for its subscription', async () => {
		const database = 'restoredSubscriptionWaitedSender';
		const Rows = declare(database, 'Rows');
		await Rows.put('before', { id: 'before' });
		createPendingDatabaseSubscription(database, databaseSubscriptions);
		socket = subscribePeer(database, ['Rows']);
		await until(() => socket.sent.some((frame) => frame[0] === NODE_NAME), 'handshake');

		const reloaded = await restoreInPlace(database, Rows);
		setReplicator(database, reloaded.Rows, {});

		await until(() => socket.closedWith, 'the session to close');
		assert.match(socket.closedWith.reason, /was retired/);
		assert.strictEqual(databaseSubscriptions.get(database).retired, undefined, 'the new queue stays');
	});

	it('closes a session that replaces an expired placeholder after the restore without waiting', async () => {
		const database = 'restoredSubscriptionReplacedPlaceholder';
		const Rows = declare(database, 'Rows');
		await Rows.put('before', { id: 'before' });
		const placeholder = createPendingDatabaseSubscription(database, databaseSubscriptions);
		socket = connectPeer(database);
		await until(() => socket.sent.some((frame) => frame[0] === NODE_NAME), 'handshake');
		expirePendingDatabaseSubscription(database, placeholder, databaseSubscriptions);

		const reloaded = await restoreInPlace(database, Rows);
		setReplicator(database, reloaded.Rows, {});
		await until(() => databaseSubscriptions.get(database)?.auditStore, 'the reloaded subscription');
		socket.emit('message', encode([SEQUENCE_ID_UPDATE, 1000]));

		await until(() => socket.closedWith, 'the session to close');
		assert.match(socket.closedWith.reason, /was retired/);
	});

	it('binds the audit store of the queue a session without stores waited for', async () => {
		const database = 'subscriptionFirstStores';
		const placeholder = createPendingDatabaseSubscription(database, databaseSubscriptions);
		socket = connectPeer(database);
		await until(() => socket.sent.some((frame) => frame[0] === NODE_NAME), 'handshake');
		expirePendingDatabaseSubscription(database, placeholder, databaseSubscriptions);

		socket.emit('message', encode([SEQUENCE_ID_UPDATE, 1000]));
		socket.emit('message', encode([GET_RECORD, 7, 1, 'missing', 'Rows']));
		await until(() => databaseSubscriptions.get(database)?.then, 'the frame waits for the registration');
		setReplicator(database, declare(database, 'Rows'), {});

		await until(
			() => socket.closedWith || socket.sent.some((frame) => frame[0] === GET_RECORD_RESPONSE),
			'the next frame is processed'
		);
		assert.strictEqual(socket.closedWith, undefined, `the peer was closed: ${JSON.stringify(socket.closedWith)}`);
	});

	it('closes a session whose first subscription resolves to a queue that has already closed', async () => {
		const database = 'restoredSubscriptionClosedResolution';
		declare(database, 'Rows');
		const subscriptions = new Map();
		const placeholder = createPendingDatabaseSubscription(database, subscriptions);
		socket = new Socket();
		replicateOverWS(
			socket,
			{ database, subscription: placeholder, databaseSubscriptions: subscriptions },
			{ name: `${database}-peer`, replicates: true }
		);
		const closedQueue = { auditStore: { rootStore: { status: 'closed' } }, send: () => true, close() {} };
		const replacement = { auditStore: { rootStore: { status: 'open' } }, send: () => true, tableById: [] };
		subscriptions.set(database, closedQueue);
		placeholder.ready(closedQueue);
		subscriptions.set(database, replacement);

		await until(() => socket.closedWith, 'the session to close');
		assert.match(socket.closedWith.reason, /was retired/);
		assert.strictEqual(closedQueue.retired, true);
		assert.strictEqual(subscriptions.get(database), replacement, 'the replacement stays registered');
	});

	it('leaves no subscription when nothing in the reloaded database replicates', async () => {
		const database = 'restoredSubscriptionLocalOnly';
		const Rows = declare(database, 'Rows');
		setReplicator(database, Rows, {});
		await until(() => databaseSubscriptions.get(database)?.auditStore, 'initial subscription');
		const stale = databaseSubscriptions.get(database);

		const reloaded = await restoreInPlace(database, Rows);

		assert.strictEqual(stale.retired, true);
		assert.strictEqual(databaseSubscriptions.get(database), undefined, 'like a node that never replicated it');
		const placeholder = subscriptionForDatabase(database, databaseSubscriptions);
		assert.ok(placeholder.then, 'an outbound subscription waits for a registration');
		setReplicator(database, reloaded.Rows, {});
		const registered = await placeholder;
		assert.strictEqual(registered.auditStore, reloaded.Rows.auditStore);
		assert.strictEqual(databaseSubscriptions.get(database), registered);
	});

	it('replaces a closed subscription at registration when the close was not swept', async () => {
		const database = 'restoredSubscriptionUnswept';
		const subscriptions = new Map();
		const Rows = declare(database, 'Rows');
		setReplicator(database, Rows, { databaseSubscriptions: subscriptions });
		await until(() => subscriptions.get(database)?.auditStore, 'initial subscription');
		const stale = subscriptions.get(database);

		assert.ok(await closeDatabase(database));
		const Reloaded = resetDatabases()[database].Rows;
		setReplicator(database, Reloaded, { databaseSubscriptions: subscriptions });

		const fresh = subscriptions.get(database);
		assert.notStrictEqual(fresh, stale);
		assert.strictEqual(fresh.auditStore, Reloaded.auditStore);
		assert.strictEqual(stale.retired, true);
		assert.strictEqual(stale.closed, true);
	});

	it('never hands out a closed subscription from a lookup', async () => {
		const database = 'restoredSubscriptionLookup';
		const subscriptions = new Map();
		const Rows = declare(database, 'Rows');
		setReplicator(database, Rows, { databaseSubscriptions: subscriptions });
		await until(() => subscriptions.get(database)?.auditStore, 'initial subscription');
		const stale = subscriptions.get(database);
		assert.strictEqual(registeredDatabaseSubscription(database, subscriptions), stale);

		assert.ok(await closeDatabase(database));

		assert.strictEqual(registeredDatabaseSubscription(database, subscriptions), undefined);
		assert.strictEqual(stale.retired, true);
		assert.strictEqual(subscriptions.has(database), false);
		const placeholder = subscriptionForDatabase(database, subscriptions);
		assert.ok(placeholder.then);
		resetDatabases();
	});
});

describe('replication subscription wait timeout', () => {
	afterEach(() => mock.timers.reset());
	const settle = async () => {
		for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
	};

	it('delivers no queued frame after the one the wait abandoned', async () => {
		const database = 'subscriptionWaitTimeout';
		const subscriptions = new Map();
		createPendingDatabaseSubscription(database, subscriptions);
		const socket = new Socket();
		// a real socket emits 'close' only once the peer answers
		socket.close = (code, reason) => {
			socket.readyState = 2;
			socket.closedWith ??= { code, reason };
		};
		try {
			replicateOverWS(socket, { databaseSubscriptions: subscriptions }, { name: `${database}-peer`, replicates: true });
			socket.emit(
				'message',
				encode([NODE_NAME, `${database}-peer`, database, [], buildLocalCapabilities(90_000, false, true)])
			);
			await until(() => socket.sent.some((frame) => frame[0] === NODE_NAME), 'handshake');

			mock.timers.enable({ apis: ['setTimeout'] });
			socket.emit('message', encode([SEQUENCE_ID_UPDATE, 1000]));
			socket.emit('message', encode([SEQUENCE_ID_UPDATE, 2000]));
			await settle();
			mock.timers.tick(60_000);
			await settle();
			assert.strictEqual(socket.closedWith?.code, 1011, 'the first wait timed out');

			const delivered = [];
			const queue = { send: (event) => delivered.push(event) };
			const pending = subscriptions.get(database);
			subscriptions.set(database, queue);
			pending?.ready(queue);
			await settle();

			assert.deepStrictEqual(delivered, [], 'a later position would move the resume cursor past the abandoned one');
		} finally {
			Socket.prototype.close.call(socket, 1011);
		}
	});
});
