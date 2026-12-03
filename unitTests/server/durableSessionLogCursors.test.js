const assert = require('node:assert');
const { setTimeout: sleep } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { table, databases } = require('#src/resources/databases');
const Resources = require('#src/resources/Resources');
const { getAuditResumeFloor, getDatabaseGeneration, persistOriginClosedFloor } = require('#src/resources/auditStore');
const { certifyOriginFloor, publishOriginFloor, getOriginClosedFloor } = require('#src/resources/originClosedFloor');
const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const { LOG_CURSORS, LOG_START, comparePositions, savePosition } = require('#src/resources/subscriptionCheckpoint');
const { setOriginCaptureIntervalForTests } = require('#src/resources/transactionBroadcast');
const { transaction } = require('#src/resources/transaction');
const { getSession } = require('#src/server/DurableSubscriptionsSession');
const { getThisNodeName } = require('#src/server/nodeName');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
require('#src/server/serverHelpers/serverUtilities');

const isRocksDB = process.env.HARPER_STORAGE_ENGINE !== 'lmdb';
const user = { username: 'mqtt-cursor-test', role: { permission: { super_user: true } } };

let sequence = 0;
/** A topic table in a database of its own, so its transaction logs hold only what the test writes. */
function topicTable(database) {
	const name = `CursorTopic${++sequence}`;
	const T = table({
		table: name,
		database: database ?? `cursor_${name}`,
		audit: true,
		attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
	});
	Resources.resources.set(name, T, { mqtt: true });
	return { T, name };
}

async function connect(clientId) {
	const session = await getSession({ clientId, user, clean: false });
	const received = [];
	const closed = [];
	session.setListener((topic, message, messageId) => {
		received.push({ topic, message, messageId });
		return true;
	});
	session.closeConnection = (error) => closed.push(error ?? 'superseded');
	return { session, received, closed };
}

function resumeRequests(session) {
	const requests = [];
	const resumeSubscription = session.resumeSubscription;
	session.resumeSubscription = function (request, ...rest) {
		requests.push(request);
		return resumeSubscription.call(this, request, ...rest);
	};
	return requests;
}

const stored = (clientId) => databases.system.hdb_durable_session.get(clientId);
const values = (received) => received.map(({ message }) => message?.value);
const delivery = (received, value) => received.find(({ message }) => message?.value === value);

/** Applies a publish as replication does: logged in the origin's log under the origin's key, whenever it arrives. */
function applyFromOrigin(T, nodeId, logKey, id) {
	const context = { source: {}, sourceApply: true, timestamp: logKey };
	return transaction(context, async () => {
		const resource = await T.getResource(id, context);
		resource._writePublish(id, { value: id }, { isNotification: true, nodeId, version: logKey });
	});
}

/**
 * As a record stores it: the log's position just after its transaction keyed `key` (where that transaction starts,
 * and its key), after its last transaction for `'last'`, or with no key where the log starts.
 */
function savedPosition(T, logName, key) {
	if (key === undefined) return savePosition(LOG_START);
	T.auditStore.loadLogs();
	const iterator = T.auditStore.logByName.get(logName).query({ start: 0 });
	let start = iterator.position;
	let last;
	for (const { timestamp } of iterator) {
		last = [start.sequence, start.offset, timestamp];
		if (timestamp === key) break;
		start = iterator.position;
	}
	return last;
}

async function take(session, deliveries, qos) {
	for (const { messageId } of deliveries) {
		if (qos === 2) await session.received(messageId, false);
		else await session.acknowledge(messageId);
	}
}

/** Saves the session's positions as its checkpoint timer does, and returns the stored record. */
async function save(session, clientId) {
	session.checkpoint();
	await session.writes;
	return stored(clientId);
}

async function end(connection) {
	connection.session.disconnect(true);
	await connection.session.writes;
}

/**
 * A session subscribed to the table's wildcard topic that has taken `taken` from a peer and `local` from this
 * node and saved a position above `lateKey`, a key between them that the peer has not used. No checkpoint exists:
 * nothing certifies the peer's route.
 */
async function savedSession(qos, { disconnect = true } = {}) {
	const { T, name } = topicTable();
	await T.put('seed', { value: 0 });
	const clientId = `cursor-${name}`;
	const topic = `${name}/#`;
	const peerName = `peer-${name}`;
	const peer = getIdOfRemoteNode(peerName, T.auditStore);
	const first = await connect(clientId);
	await first.session.addSubscription({ topic, qos, rh: 2 }, true);
	const peerKey = Date.now();
	await applyFromOrigin(T, peer, peerKey, 'taken');
	await waitFor(() => values(first.received).includes('taken'));
	await sleep(5);
	await T.put('local', { value: 'local' });
	await waitFor(() => values(first.received).includes('local'));
	await take(first.session, first.received, qos);
	const lateKey = peerKey + 1;
	let record;
	await waitFor(async () => {
		record = await save(first.session, clientId);
		return record?.subscriptions?.[0]?.startTime > lateKey;
	}, 10_000);
	if (disconnect) {
		await end(first);
		record = await stored(clientId);
	}
	return { T, name, topic, clientId, peer, peerName, peerKey, lateKey, first, record };
}

const SEQ = Symbol.for('seq');
/** The peer's direct route here certifies everything it wrote below `closedFloor`. */
function certifyRoute(T, peerName, closedFloor) {
	const nodeId = getIdOfRemoteNode(peerName, T.auditStore);
	const node = {
		id: nodeId,
		closedFloor,
		originGeneration: `${peerName}-generation`,
		fullCoverage: true,
		certifiedFrom: 0,
	};
	T.dbisDB.putSync([SEQ, nodeId], { seqId: 1, nodes: [node] });
	return nodeId;
}

function certifyOwn(T) {
	const rootStore = T.primaryStore.rootStore;
	// a floor certifies only once synced; the pinned engine may predate syncWal, so the tick's sync is stood in for
	if (typeof rootStore.syncWal !== 'function') rootStore.syncWal = () => Promise.resolve();
	let floor = certifyOriginFloor(rootStore);
	for (let retry = 0; floor === null && retry < 100; retry++) floor = certifyOriginFloor(rootStore);
	if (floor) {
		persistOriginClosedFloor(T.auditStore, floor);
		publishOriginFloor(rootStore, floor);
	}
	return getOriginClosedFloor(rootStore)?.floor ?? 0;
}

/** Waits until the saved entry carries a checkpoint at or past a floor certified now. */
async function storedCheckpoint(T, session, clientId) {
	await sleep(2);
	const floor = certifyOwn(T);
	let record;
	await waitFor(async () => {
		record = await save(session, clientId);
		const checkpoint = record?.subscriptions?.[0]?.checkpoint;
		return checkpoint !== undefined && checkpoint.time >= floor;
	}, 10_000);
	return record;
}

/**
 * Rewrites the record as another node would have saved it: bound to another database generation, with its whole
 * vector of log positions.
 */
async function asSavedElsewhere(record, database) {
	const shared = record.cursors[database];
	const subscriptions = record.subscriptions.map((entry) => {
		const logs = new Map(shared.logs.map((log) => [log[0], log]));
		for (const held of entry.cursors) logs.set(held[0], held);
		return {
			...entry,
			databaseGeneration: 'another-generation',
			cursors: { node: 'another-node', generation: 'another-generation', logs: [...logs.values()] },
		};
	});
	await databases.system.hdb_durable_session.put({ id: record.id, subscriptions });
}

async function resumed(T, clientId, { live = 'after' } = {}) {
	const connection = await connect(clientId);
	assert.strictEqual(connection.session.sessionWasPresent, true);
	connection.requests = resumeRequests(connection.session);
	await connection.session.resume();
	if (live) {
		await T.put(live, { value: live });
		await waitFor(() => values(connection.received).includes(live));
	}
	return connection;
}

describe('MQTT durable sessions with a position per transaction log (harper#3790)', function () {
	if (!isRocksDB) return;
	this.timeout(60_000);
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
		setOriginCaptureIntervalForTests(100);
	});
	after(() => setOriginCaptureIntervalForTests());

	it('saves the read position of every log by origin name, with no checkpoint', async () => {
		const { T, name, peerName, peerKey, record } = await savedSession(1);
		const entry = record.subscriptions[0];
		assert.strictEqual(entry.checkpoint, undefined, 'nothing certifies the peer, so no checkpoint was issued');
		assert.deepStrictEqual(entry.cursors, [], 'the topic holds no log below what the database has read');
		const shared = record.cursors[`cursor_${name}`];
		assert.strictEqual(shared.generation, getDatabaseGeneration(T.auditStore).id);
		const logs = new Map(shared.logs);
		assert.deepStrictEqual([...logs.keys()].sort(), [getThisNodeName(), peerName].sort());
		assert.deepStrictEqual(
			logs.get(peerName),
			savedPosition(T, peerName, peerKey),
			"the peer's log is read through its last entry"
		);
		assert.deepStrictEqual(
			logs.get(getThisNodeName()),
			savedPosition(T, 'local', 'last'),
			"and this node's through its own"
		);
		assert.strictEqual(entry.takenThrough, undefined);
		assert.deepStrictEqual(
			Object.keys(shared).sort(),
			['generation', 'logs', 'node'],
			'bound to the node and generation'
		);
	});

	for (const qos of [1, 2]) {
		it(`QoS ${qos}: delivers once a transaction a peer commits below the saved position after the save`, async () => {
			const { T, clientId, peer, lateKey, record } = await savedSession(qos);
			const entry = record.subscriptions[0];
			await applyFromOrigin(T, peer, lateKey, 'late');
			const second = await resumed(T, clientId);
			assert.ok(second.requests[0][LOG_CURSORS].logs instanceof Map, 'resumed from its log positions');
			assert.strictEqual(second.requests[0].startTime, entry.startTime);
			assert.deepStrictEqual(values(second.received), ['late', 'after'], 'and nothing acknowledged is sent again');
			await take(second.session, second.received, qos);
			await end(second);
			const saved = (await stored(clientId)).subscriptions[0];
			assert.ok(saved.startTime >= entry.startTime, 'the saved position is never lowered');
			const third = await resumed(T, clientId, { live: 'later' });
			assert.deepStrictEqual(values(third.received), ['later'], 'once taken it is not sent again');
			await end(third);
		});

		it(`QoS ${qos}: sends again a late delivery below the position that was not acknowledged`, async () => {
			const { T, clientId, peer, lateKey, first } = await savedSession(qos, { disconnect: false });
			await applyFromOrigin(T, peer, lateKey, 'late');
			await waitFor(() => values(first.received).includes('late'));
			const sent = delivery(first.received, 'late');
			await end(first);
			const entry = (await stored(clientId)).subscriptions[0];
			assert.ok(entry.startTime > lateKey, 'the position stays above it');
			assert.ok(entry.takenThrough < lateKey, 'and what was taken is recorded below it');
			const second = await resumed(T, clientId);
			assert.deepStrictEqual(values(second.received), ['late', 'after']);
			if (qos === 2)
				assert.strictEqual(delivery(second.received, 'late').messageId, sent.messageId, 'under its packet id');
			await end(second);
		});
	}

	for (const qos of [1, 2]) {
		it(`QoS ${qos}: delivers a late entry on either side of a cursor an unacknowledged delivery holds`, async () => {
			const { T, clientId, peer, peerName, peerKey, first } = await savedSession(qos, { disconnect: false });
			// read in this order: `held` is never acknowledged, so the peer's cursor stays before it
			await applyFromOrigin(T, peer, peerKey + 20, 'held');
			await applyFromOrigin(T, peer, peerKey + 10, 'late-and-taken');
			await waitFor(() => values(first.received).includes('late-and-taken'));
			await take(first.session, [delivery(first.received, 'late-and-taken')], qos);
			await end(first);
			const record = await stored(clientId);
			const [origin, cursor, readThrough] = record.subscriptions[0].cursors[0];
			assert.deepStrictEqual(
				[cursor, readThrough],
				[savedPosition(T, peerName, peerKey), savedPosition(T, peerName, peerKey + 10)],
				`${origin} is held before the unacknowledged one`
			);
			assert.ok(record.subscriptions[0].takenThrough < peerKey + 20, 'what was sent below it was taken');
			// after the save, another late one lands behind what the session had read
			await applyFromOrigin(T, peer, peerKey + 5, 'late-after-save');
			const second = await resumed(T, clientId);
			assert.deepStrictEqual(values(second.received), ['held', 'late-after-save', 'after']);
			await end(second);
		});
	}

	it('saves a cursor between two transactions that share a key apart from what the log was read through', async () => {
		const { T, clientId, peer, peerName, peerKey, first } = await savedSession(1, { disconnect: false });
		// a transaction delivered again has its key again: two places in the log, one key
		await applyFromOrigin(T, peer, peerKey + 10, 'first');
		await applyFromOrigin(T, peer, peerKey + 10, 'second');
		await waitFor(() => values(first.received).includes('second'));
		await take(first.session, [delivery(first.received, 'first')], 1);
		await end(first);
		const held = (await stored(clientId)).subscriptions[0].cursors.find(([origin]) => origin === peerName);
		assert.strictEqual(held.length, 3, 'the held delivery keeps the cursor before it');
		assert.deepStrictEqual([held[1][2], held[2][2]], [peerKey + 10, peerKey + 10]);
		assert.ok(held[1][1] < held[2][1], 'the same key, at two places');
	});

	it('QoS 2: records what is still queued at the save as never sent, and delivers it', async () => {
		const { T, name, topic, clientId, peer, peerName, peerKey, first } = await savedSession(2, { disconnect: false });
		const subscription = first.session.topics.get(topic).subscription;
		const readThrough = subscription.logCursors().get(peerName);
		// the delivery stays off the ready list, so what the subscription reads next waits in its queue
		subscription.consumer.queued = true;
		await applyFromOrigin(T, peer, peerKey - 1, 'late');
		await waitFor(() => subscription.queue.length === 1);
		assert.notStrictEqual(subscription.logCursors().get(peerName), readThrough, 'the subscription has read it');
		await end(first);
		const record = await stored(clientId);
		assert.ok(record.subscriptions[0].takenThrough < peerKey - 1);
		assert.deepStrictEqual(
			record.cursors[`cursor_${name}`].logs.find(([origin]) => origin === peerName),
			[peerName, savePosition(readThrough)],
			'the log is saved as sent up to the entry before it'
		);
		assert.deepStrictEqual(record.subscriptions[0].cursors, [], 'and its replay starts there too');
		const second = await resumed(T, clientId);
		assert.deepStrictEqual(values(second.received), ['late', 'after']);
		await end(second);
	});

	it('keeps the session when an unacknowledged late delivery has a key older than the retained history', async () => {
		const { T, clientId, peer, first } = await savedSession(1, { disconnect: false });
		const oldKey = Date.now() - 365 * 24 * 60 * 60 * 1000;
		await applyFromOrigin(T, peer, oldKey, 'old');
		await waitFor(() => values(first.received).includes('old'));
		await end(first);
		const entry = (await stored(clientId)).subscriptions[0];
		assert.ok(entry.takenThrough < oldKey);
		const connection = await connect(clientId);
		assert.strictEqual(connection.session.sessionWasPresent, true, 'its position is checked, not the old key');
		connection.requests = resumeRequests(connection.session);
		await connection.session.resume();
		assert.strictEqual(connection.requests[0].startTime, entry.startTime);
		await waitFor(() => values(connection.received).includes('old'));
		assert.deepStrictEqual(connection.closed, []);
		await end(connection);
	});

	it('holds an uncertified start below an unacknowledged delivery while positions cannot be read', async () => {
		const { T, name } = topicTable();
		await T.put('seed', { value: 0 });
		const clientId = `unread-${name}`;
		// the late key, 50 ms below the start, stays above the seed's
		await sleep(100);
		const peer = getIdOfRemoteNode(`peer-${name}`, T.auditStore);
		// a range that already recorded a failed read reports no positions and certifies nothing
		const attach = await T.subscribe({ omitCurrent: true });
		T.auditStore.subscriptionLogRange.failedLogs.add('unreadable');
		const first = await connect(clientId);
		let lateKey;
		try {
			await first.session.addSubscription({ topic: `${name}/#`, qos: 1, rh: 2 }, true);
			lateKey = (await stored(clientId)).subscriptions[0].startTime - 50;
			await applyFromOrigin(T, peer, lateKey, 'late');
			await waitFor(() => values(first.received).includes('late'));
			await end(first);
		} finally {
			T.auditStore.subscriptionLogRange.failedLogs.delete('unreadable');
			attach.end();
		}
		const entry = (await stored(clientId)).subscriptions[0];
		assert.strictEqual(entry.cursors, undefined);
		assert.ok(entry.startTime < lateKey, 'the start is held below the delivery');
		const second = await resumed(T, clientId);
		assert.deepStrictEqual(values(second.received), ['late', 'after']);
		await end(second);
	});

	it('sends again an unacknowledged late delivery that a received key range saved with it covers', async () => {
		const { T, topic, clientId, peer, lateKey, first } = await savedSession(1, { disconnect: false });
		// as left by acknowledgements compacted above the position before the late delivery held it there
		first.session.topics.get(topic).receivedThrough = lateKey + 0.5;
		await applyFromOrigin(T, peer, lateKey, 'late');
		await waitFor(() => values(first.received).includes('late'));
		await end(first);
		const entry = (await stored(clientId)).subscriptions[0];
		assert.ok(entry.receivedThrough > lateKey && entry.takenThrough < lateKey);
		const second = await resumed(T, clientId);
		assert.deepStrictEqual(values(second.received), ['late', 'after']);
		await end(second);
	});

	it('reads a log created after the save from its start', async () => {
		const { T, name, clientId, lateKey } = await savedSession(1);
		const joined = getIdOfRemoteNode(`joined-${name}`, T.auditStore);
		await applyFromOrigin(T, joined, lateKey, 'from-a-new-node');
		const second = await resumed(T, clientId);
		assert.deepStrictEqual(values(second.received), ['from-a-new-node', 'after']);
		await end(second);
	});

	it("anchors a log it has read nothing from at the log's end when the topic is subscribed", async () => {
		const { T, name } = topicTable();
		const clientId = `anchor-${name}`;
		const peerName = `peer-${name}`;
		const peer = getIdOfRemoteNode(peerName, T.auditStore);
		const before = Date.now();
		await applyFromOrigin(T, peer, before + 50, 'before-highest');
		// the log's last entry is not the one with its highest key
		await applyFromOrigin(T, peer, before + 40, 'before-late');
		const first = await connect(clientId);
		await first.session.addSubscription({ topic: `${name}/#`, qos: 1, rh: 2 }, true);
		const record = await stored(clientId);
		assert.deepStrictEqual(
			new Map(record.cursors[`cursor_${name}`].logs).get(peerName),
			savedPosition(T, peerName, before + 40)
		);
		await end(first);
		await applyFromOrigin(T, peer, before + 30, 'late');
		const second = await resumed(T, clientId);
		assert.deepStrictEqual(values(second.received), ['late', 'after'], 'nothing from before the SUBSCRIBE');
		await end(second);
	});

	it('keeps a topic that holds a log back apart from the read-through its database shares', async () => {
		const { T, name } = topicTable();
		const database = `cursor_${name}`;
		const { T: Other, name: otherName } = topicTable(database);
		const clientId = `siblings-${name}`;
		const peer = getIdOfRemoteNode(`peer-${name}`, T.auditStore);
		const first = await connect(clientId);
		await first.session.addSubscription({ topic: `${name}/#`, qos: 1, rh: 2 }, true);
		await first.session.addSubscription({ topic: `${otherName}/#`, qos: 1, rh: 2 }, true);
		const peerKey = Date.now();
		await applyFromOrigin(T, peer, peerKey, 'held');
		await applyFromOrigin(Other, peer, peerKey + 1, 'taken');
		await waitFor(() => values(first.received).includes('taken') && values(first.received).includes('held'));
		await first.session.acknowledge(delivery(first.received, 'taken').messageId);
		await end(first);
		const record = await stored(clientId);
		const entries = new Map(record.subscriptions.map((entry) => [entry.topic, entry]));
		const readThrough = savedPosition(T, `peer-${name}`, peerKey + 1);
		assert.deepStrictEqual(new Map(record.cursors[database].logs).get(`peer-${name}`), readThrough);
		assert.deepStrictEqual(
			entries.get(`${name}/#`).cursors,
			[[`peer-${name}`, savedPosition(T, `peer-${name}`), readThrough]],
			'held before its delivery'
		);
		assert.deepStrictEqual(entries.get(`${otherName}/#`).cursors, []);
		const second = await resumed(T, clientId);
		assert.deepStrictEqual(values(second.received), ['held', 'after'], 'the other topic is sent nothing again');
		await end(second);
	});

	it('a replacing SUBSCRIBE sends a late delivery the replaced subscription left unacknowledged', async () => {
		const { T, topic, peer, lateKey, first } = await savedSession(1, { disconnect: false });
		const requests = resumeRequests(first.session);
		await applyFromOrigin(T, peer, lateKey, 'late');
		await waitFor(() => values(first.received).includes('late'));
		assert.ok(first.session.topics.get(topic).entry.startTime > lateKey, 'it arrived below the position');
		await first.session.addSubscription({ topic, qos: 1, rh: 2 }, true);
		assert.ok(requests.at(-1)[LOG_CURSORS].logs instanceof Map, 'continued from its log positions');
		assert.ok(requests.at(-1)[LOG_CURSORS].takenThrough < lateKey, 'and from below the delivery not yet taken');
		await waitFor(() => values(first.received).filter((value) => value === 'late').length === 2);
		await end(first);
	});

	it('resumes a record saved without log positions, or with ones it cannot read, from its position alone', async () => {
		for (const cursors of [
			undefined,
			{ generation: 1 },
			{ generation: 'g', logs: [] },
			[['peer', 'not-a-key', 2]],
			// a place with no transaction named: nothing says the log still holds what was there
			[['peer', [1, 13], [1, 13]]],
			[['peer', [1, 13, 0]]],
		]) {
			const { T, clientId, peer, lateKey, record } = await savedSession(1);
			const subscriptions = record.subscriptions.map((entry) => ({ ...entry, cursors }));
			await databases.system.hdb_durable_session.put({ id: clientId, subscriptions, cursors: record.cursors });
			await applyFromOrigin(T, peer, lateKey, 'late');
			const second = await resumed(T, clientId);
			assert.strictEqual(second.requests[0][LOG_CURSORS], true);
			assert.deepStrictEqual(values(second.received), ['after'], 'as before: nothing below the position');
			assert.deepStrictEqual(second.closed, []);
			await take(second.session, second.received, 1);
			await end(second);
			assert.deepStrictEqual((await stored(clientId)).subscriptions[0].cursors, [], 'and saves them from then on');
		}
	});

	for (const [what, other] of [
		['another node', { node: 'another-node' }],
		['another database generation', { generation: 'another-generation' }],
	]) {
		it(`reads no log from a position when the record's positions were saved by ${what}`, async () => {
			const { T, name, clientId, peer, lateKey, record } = await savedSession(1);
			const database = `cursor_${name}`;
			const cursors = { ...record.cursors, [database]: { ...record.cursors[database], ...other } };
			await databases.system.hdb_durable_session.put({ ...record, cursors });
			await applyFromOrigin(T, peer, lateKey, 'late');
			const store = T.auditStore;
			const getRange = store.getRange;
			const positional = [];
			store.getRange = function (options) {
				if (options?.startPositions) positional.push(options.startPositions);
				return getRange.call(this, options);
			};
			let second;
			try {
				second = await resumed(T, clientId);
			} finally {
				store.getRange = getRange;
			}
			assert.strictEqual(second.requests[0][LOG_CURSORS], true, 'they name nothing in this node’s logs');
			assert.deepStrictEqual(positional, [], 'so no log is read from one');
			assert.deepStrictEqual(values(second.received), ['after'], 'it resumes from its position alone');
			assert.deepStrictEqual(second.closed, []);
			await end(second);
		});
	}

	/** The `startPositions` of every range the table's log store opens while `run` runs. */
	async function positionalReads(T, run) {
		const store = T.auditStore;
		const getRange = store.getRange;
		const reads = [];
		store.getRange = function (options) {
			if (options?.startPositions) reads.push(options.startPositions);
			return getRange.call(this, options);
		};
		try {
			await run();
		} finally {
			store.getRange = getRange;
		}
		return reads;
	}

	it('resumes from the stored record alone, as after a restart, reading each log from its position', async () => {
		const { T, clientId, peer, peerName, peerKey, lateKey } = await savedSession(1);
		// nothing in memory knows any place in a log, and no subscription is left on the database
		T.auditStore.knownPositions.clear();
		await applyFromOrigin(T, peer, lateKey, 'late');
		let second;
		const reads = await positionalReads(T, async () => (second = await resumed(T, clientId)));
		assert.strictEqual(reads.length, 1);
		assert.deepStrictEqual(savePosition(reads[0].get(peerName)), savedPosition(T, peerName, peerKey));
		assert.deepStrictEqual(values(second.received), ['late', 'after']);
		await end(second);
	});

	it('resumes a log by key when it no longer holds, where the record says, the transaction the record names', async () => {
		const { T, name, clientId, peer, peerName, lateKey, record } = await savedSession(1);
		const database = `cursor_${name}`;
		const shared = record.cursors[database];
		// as when a machine crash lost the end of the log and other entries were written over it
		const logs = shared.logs.map(([origin, [sequence, offset, timestamp]]) =>
			origin === peerName ? [origin, [sequence, offset, timestamp + 0.5]] : [origin, [sequence, offset, timestamp]]
		);
		await databases.system.hdb_durable_session.put({ ...record, cursors: { [database]: { ...shared, logs } } });
		await applyFromOrigin(T, peer, lateKey, 'late');
		const second = await resumed(T, clientId);
		assert.ok(
			second.requests[0][LOG_CURSORS].logs instanceof Map,
			'the other logs are still read from their positions'
		);
		assert.deepStrictEqual(
			values(second.received),
			['after'],
			'as a resume without positions: nothing below the start'
		);
		assert.deepStrictEqual(second.closed, []);
		await end(second);
	});

	it('saves a log with no position while a delivery replayed from it by key is not taken, and reads it by key again', async () => {
		const { T, clientId, peer, peerName, record } = await savedSession(1);
		const subscriptions = record.subscriptions.map(({ cursors: _positions, ...entry }) => entry);
		await databases.system.hdb_durable_session.put({ id: clientId, subscriptions });
		await applyFromOrigin(T, peer, record.subscriptions[0].startTime + 5, 'unread');
		const second = await resumed(T, clientId);
		assert.deepStrictEqual(values(second.received), ['unread', 'after']);
		await take(second.session, [delivery(second.received, 'after')], 1);
		await end(second);
		const entry = (await stored(clientId)).subscriptions[0];
		assert.deepStrictEqual(
			entry.cursors.find(([origin]) => origin === peerName),
			[peerName],
			'where the transaction before it starts is not known'
		);
		const third = await resumed(T, clientId, { live: 'later' });
		assert.deepStrictEqual(third.requests[0][LOG_CURSORS].logs.get(peerName), {
			cursor: undefined,
			readThrough: undefined,
		});
		assert.deepStrictEqual(values(third.received), ['unread', 'later'], "and this node's own log from its position");
		await take(third.session, third.received, 1);
		await end(third);
		assert.deepStrictEqual(
			(await stored(clientId)).subscriptions[0].cursors,
			[],
			'once taken, it has a position again'
		);
	});

	it('resumes by key, as before, from a start that no pass certified and that is below the resume floor', async () => {
		const { T, clientId, record } = await savedSession(1);
		// the floor is a whole millisecond of this node's clock, and a start can be a key minted just below it
		const startTime = getAuditResumeFloor(T.auditStore) - 0.5;
		const subscriptions = record.subscriptions.map(({ databaseGeneration: _certified, ...entry }) => ({
			...entry,
			startTime,
		}));
		await databases.system.hdb_durable_session.put({ id: clientId, subscriptions, cursors: record.cursors });
		const second = await resumed(T, clientId);
		assert.strictEqual(second.requests[0].databaseGeneration, undefined, 'an unchecked resume');
		assert.deepStrictEqual(second.closed, []);
		await end(second);
	});

	it('an older copy of the record sends again what was taken since, and skips nothing', async () => {
		const { T, clientId, peer, peerKey, first, record: older } = await savedSession(1, { disconnect: false });
		const taken = first.received.length;
		await applyFromOrigin(T, peer, peerKey + 2, 'taken-later');
		await T.put('local-later', { value: 'local-later' });
		await waitFor(
			() => values(first.received).includes('local-later') && values(first.received).includes('taken-later')
		);
		await take(first.session, first.received.slice(taken), 1);
		await save(first.session, clientId);
		first.session.supersede();
		await databases.system.hdb_durable_session.put(older);
		const second = await resumed(T, clientId);
		assert.deepStrictEqual(values(second.received).sort(), ['after', 'local-later', 'taken-later']);
		await end(second);
	});

	describe('on a node the session moved to', () => {
		/**
		 * A QoS 1 session with a checkpoint, a peer whose route here is certified, `taken` delivered from the peer and
		 * `local` from this node, both acknowledged, and its record rewritten as another node's. Receipts at or below
		 * the position are written only by a final save, so the record of a session that did not end cleanly has none.
		 */
		async function movedSession() {
			const { T, name } = topicTable();
			await T.put('seed', { value: 0 });
			const clientId = `moved-${name}`;
			const peerName = `peer-${name}`;
			const first = await connect(clientId);
			await first.session.addSubscription({ topic: `${name}/#`, qos: 1, rh: 2 }, true);
			await sleep(5);
			const peerFloor = Date.now();
			const peer = certifyRoute(T, peerName, peerFloor);
			// the first checkpoint is adopted only while nothing above its floor lacks a receipt
			await storedCheckpoint(T, first.session, clientId);
			await applyFromOrigin(T, peer, peerFloor + 1, 'taken');
			await waitFor(() => values(first.received).includes('taken'));
			await sleep(5);
			await T.put('local', { value: 'local' });
			await waitFor(() => values(first.received).includes('local'));
			await take(first.session, first.received, 1);
			let record;
			await waitFor(async () => {
				record = await storedCheckpoint(T, first.session, clientId);
				return record.subscriptions[0].startTime > peerFloor + 1;
			}, 10_000);
			first.session.supersede();
			const database = `cursor_${name}`;
			await asSavedElsewhere(record, database);
			const moved = (await stored(clientId)).subscriptions[0];
			return { T, name, clientId, database, moved, second: await resumed(T, clientId) };
		}

		it('resumes from its checkpoint as before, whatever positions came with the record, and saves its own from then on', async () => {
			const { T, clientId, database, second } = await movedSession();
			assert.ok(second.requests[0].resume, 'resumed from the checkpoint');
			assert.strictEqual(second.requests[0][LOG_CURSORS], true, "another node's positions name nothing here");
			assert.deepStrictEqual(values(second.received).sort(), ['after', 'local', 'taken']);
			assert.deepStrictEqual(second.closed, []);
			await take(second.session, second.received, 1);
			let record;
			await waitFor(async () => {
				record = await save(second.session, clientId);
				return record.cursors?.[database]?.generation === getDatabaseGeneration(T.auditStore).id;
			}, 10_000);
			await end(second);
		});

		it('saves no positions while a delivery of the checkpoint replay is not yet taken', async () => {
			const { name, clientId, moved, second } = await movedSession();
			const state = second.session.topics.get(`${name}/#`);
			await waitFor(() => state.verified && state.subscription.logCursors() instanceof Map);
			// the replay read past the broadcast, so where its deliveries lie in a log relative to a live one is not known
			assert.strictEqual(second.session.readCursors(state), null);
			const held = (await save(second.session, clientId)).subscriptions[0];
			assert.strictEqual(held.startTime, moved.startTime, "the other node's position is saved back unchanged");
			assert.strictEqual(held.databaseGeneration, moved.databaseGeneration);
			const replayed = second.received.filter(({ message }) => message.value !== 'after');
			assert.deepStrictEqual(values(replayed).sort(), ['local', 'taken']);
			await take(second.session, replayed, 1);
			const positions = second.session.readCursors(state);
			assert.ok(positions?.logs instanceof Map, 'only the live delivery is held, and it names its position');
			const own = positions.logs.get(getThisNodeName());
			assert.deepStrictEqual(own.readThrough, state.subscription.logCursors().get('local'), 'nothing is queued');
			assert.ok(comparePositions(own.cursor, own.readThrough) < 0, 'the live delivery holds its log before it');
			await end(second);
		});

		it('keeps no positions after a checkpoint replay until the broadcast has returned every entry', async () => {
			const { T, name, second } = await movedSession();
			const subscription = second.session.topics.get(`${name}/#`).subscription;
			const range = T.auditStore.subscriptionLogRange;
			const hasUnreturnedEntry = range.hasUnreturnedEntry;
			// as when the replay read an entry the broadcast has not: an event's position could then be past the broadcast's
			subscription.progressState.broadcastPassedReplay = false;
			range.hasUnreturnedEntry = () => true;
			try {
				assert.strictEqual(subscription.logCursors(), undefined);
				range.hasUnreturnedEntry = hasUnreturnedEntry;
				assert.ok(subscription.logCursors() instanceof Map);
				range.hasUnreturnedEntry = () => true;
				assert.ok(subscription.logCursors() instanceof Map, 'the broadcast only moves on from there');
			} finally {
				range.hasUnreturnedEntry = hasUnreturnedEntry;
			}
			await end(second);
		});
	});
});
