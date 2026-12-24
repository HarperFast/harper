// The receiver cases drive the real `replicateOverWS` over a fake socket into core's `updateRecordedSequenceId`.
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { decode, encode, pack } from 'msgpackr';
import * as env from '#src/utility/environment/environmentManager';
import { table } from '#src/resources/databases';
import { commitAuditMetadata, getDatabaseGeneration, persistOriginClosedFloor } from '#src/resources/auditStore';
import { certifyOriginFloor, getOriginClosedFloor, publishOriginFloor } from '#src/resources/originClosedFloor';
import { getIdOfRemoteNode } from '#src/resources/nodeIdMapping';
import { membersDigest, positionBefore, wholeByCopyCurrent } from '#src/resources/subscriptionCheckpoint';
import { getResidencyConfiguration } from '#src/resources/residencyMaps';
import { setOriginCaptureIntervalForTests } from '#src/resources/transactionBroadcast';
import { getThisNodeName } from '#src/server/nodeName';
import { setReplicator } from '#src/pro/replication/replicator';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import {
	PendingOriginFloors,
	certifiesSnapshotJoin,
	databaseSubscriptions,
	replicateOverWS,
	snapshotJoinRoute,
} from '#src/pro/replication/replicationConnection';

const NODE_NAME = 140;
const SUBSCRIPTION_REQUEST = 129;
const SEQUENCE_ID_UPDATE = 143;
const COPY_START = 148;
const COPY_COMPLETE = 149;
const SEQ = Symbol.for('seq');
const GENERATION = 'a'.repeat(32);
const OTHER_GENERATION = 'b'.repeat(32);

describe('snapshotJoinRoute', () => {
	const FLOOR = 1_790_000_000_000;
	const START = positionBefore(FLOOR);
	const joined = {
		source: 'leader',
		node: 'clone',
		sourceId: 7,
		ownNodeId: 9,
		floor: FLOOR,
		sourceGeneration: GENERATION,
	};
	const stamped = () => ({ seqId: START, nodes: [{ id: 7, wholeByCopy: [GENERATION, START] }] });
	const startOf = (row, record = joined, name = 'leader', id = 7) => snapshotJoinRoute(record, 'clone', name, id, row);

	it('is just below the join floor, under the generation the snapshot held, for the row the join wrote', () => {
		assert.deepStrictEqual(startOf(stamped()), { start: START, generation: GENERATION, moved: false });
		assert.ok(START < FLOOR);
	});

	it('is marked moved once anything has been received on it, as on a socket replaced before the first certificate', () => {
		const received = FLOOR + 500;
		const moved = { seqId: received, nodes: [{ id: 7, wholeByCopy: [GENERATION, received], originLogKey: received }] };
		assert.deepStrictEqual(startOf(moved), { start: START, generation: GENERATION, moved: true });
	});

	it('needs the join record to name this node, the subscribed node by name and id, a generation and a floor', () => {
		assert.strictEqual(startOf(stamped(), null), undefined);
		assert.strictEqual(startOf(stamped(), { ...joined, node: 'another-clone' }), undefined);
		assert.strictEqual(startOf(stamped(), joined, 'member'), undefined);
		assert.strictEqual(startOf(stamped(), joined, 'leader', 8), undefined);
		assert.strictEqual(startOf(stamped(), { ...joined, sourceGeneration: undefined }), undefined);
		for (const floor of [0, -1, NaN, Infinity, undefined])
			assert.strictEqual(startOf({ ...stamped(), seqId: positionBefore(floor ?? 0) }, { ...joined, floor }), undefined);
	});

	it('needs a copy mark that is current and names the generation of the snapshot', () => {
		const withMark = (wholeByCopy) => ({ seqId: START, nodes: [{ id: 7, wholeByCopy }] });
		assert.strictEqual(startOf(withMark(undefined)), undefined);
		assert.strictEqual(startOf(withMark([OTHER_GENERATION, START])), undefined);
		// a build without the mark moved the row and carried the field through unchanged
		assert.strictEqual(startOf(withMark([GENERATION, START - 1])), undefined);
		assert.strictEqual(startOf(withMark(GENERATION)), undefined);
	});

	it('leaves a row that holds any floor state to the paths that own it', () => {
		for (const state of [
			{ closedFloor: FLOOR + 10 },
			{ originGeneration: GENERATION },
			{ lastGeneration: GENERATION },
			{ replacedGenerations: [OTHER_GENERATION] },
			{ fullCoverage: false },
			{ certifiedFrom: 0 },
			{ partialHistory: true },
			{ partialHistory: false },
			{ hole: true },
			{ floorRevoked: true },
		]) {
			const row = stamped();
			Object.assign(row.nodes[0], state);
			assert.strictEqual(startOf(row), undefined, JSON.stringify(state));
		}
	});

	it('refuses a row with no entry, or more than one, for the source', () => {
		assert.strictEqual(startOf(undefined), undefined);
		assert.strictEqual(startOf({ seqId: START }), undefined);
		assert.strictEqual(startOf({ seqId: START, nodes: [] }), undefined);
		assert.strictEqual(startOf({ seqId: START, nodes: [...stamped().nodes, ...stamped().nodes] }), undefined);
	});
});

describe('certifiesSnapshotJoin', () => {
	const candidate = { start: 1000, generation: GENERATION };
	it('takes a certificate of the snapshot generation over every table, with a floor above the start', () => {
		assert.strictEqual(certifiesSnapshotJoin(candidate, [7, 1001, true, GENERATION, true]), true);
	});
	it('refuses another generation, partial coverage, a bare floor, and a floor at or below the start', () => {
		assert.strictEqual(certifiesSnapshotJoin(candidate, [7, 1001, true, OTHER_GENERATION, true]), false);
		assert.strictEqual(certifiesSnapshotJoin(candidate, [7, 1001, true, GENERATION, false]), false);
		assert.strictEqual(certifiesSnapshotJoin(candidate, [7, 1001, true, GENERATION]), false);
		assert.strictEqual(certifiesSnapshotJoin(candidate, [7, 1001, true]), false);
		assert.strictEqual(certifiesSnapshotJoin(candidate, [7, 1000, true, GENERATION, true]), false);
		assert.strictEqual(certifiesSnapshotJoin(candidate, [7, 999, true, GENERATION, true]), false);
	});
});

describe('PendingOriginFloors hands a certified start to the commit that takes its floor', () => {
	it('puts the start on the taken copy of its floor only, and holds five-element tuples', () => {
		const pending = new PendingOriginFloors();
		pending.note([
			[7, 2000, true, GENERATION, true],
			[8, 1500, true],
		]);
		const event = { onFailure: () => false };
		const asked = [];
		pending.takeForCommit(event, false, 7, (floor) => (asked.push(floor[0]), 1000));
		assert.deepStrictEqual(event.originFloors, [
			[7, 2000, true, GENERATION, true, 1000],
			[8, 1500, true],
		]);
		assert.strictEqual(pending.size, 0);
		assert.deepStrictEqual(asked, [7], 'only the origin the request was for is asked about');
	});

	it('asks again after a failed commit instead of restoring the start, so a withdrawn one never lands', () => {
		const pending = new PendingOriginFloors();
		pending.note([[7, 2000, true, GENERATION, true]]);
		const failed = { onFailure: () => false };
		pending.takeForCommit(failed, false, 7, () => 1000);
		assert.strictEqual(failed.originFloors[0][5], 1000);
		failed.onFailure(new Error('commit failed'), 0);
		assert.strictEqual(pending.size, 1, 'the floor is held again');
		const retried = { onFailure: () => false };
		pending.takeForCommit(retried, false, 7, () => undefined);
		assert.deepStrictEqual(retried.originFloors, [[7, 2000, true, GENERATION, true]]);
	});

	it('takes floors as they are when no start is on offer', () => {
		const pending = new PendingOriginFloors();
		const held = [7, 2000, true, GENERATION, true];
		pending.note([held]);
		const event = { onFailure: () => false };
		pending.takeForCommit(event, false);
		assert.deepStrictEqual(event.originFloors, [held]);
	});

	it('judges the certificate as merged: a same-floor one that narrows coverage withdraws the start', () => {
		const candidate = { start: 1000, generation: GENERATION };
		const earned = (floor) => (certifiesSnapshotJoin(candidate, floor) ? candidate.start : undefined);
		const pending = new PendingOriginFloors();
		pending.note([[7, 2000, true, GENERATION, true]]);
		pending.note([[7, 2000, true, GENERATION, false]]);
		const event = { onFailure: () => false };
		pending.takeForCommit(event, false, 7, earned);
		assert.deepStrictEqual(event.originFloors, [[7, 2000, true, GENERATION, false]]);
	});

	it('holds the floor while a blob is not durable, and starts the certificate that replaced it', () => {
		const pending = new PendingOriginFloors();
		let asked = 0;
		const counting = () => (asked++, 1000);
		pending.note([[7, 2000, true, GENERATION, true]]);
		const blocked = { onFailure: () => false };
		pending.takeForCommit(blocked, true, 7, counting);
		assert.strictEqual(blocked.originFloors, undefined);
		assert.strictEqual(asked, 0, 'a blocked take proves nothing yet');
		pending.note([[7, 2500, true, GENERATION, true]]);
		const drained = { onFailure: () => false };
		pending.takeForCommit(drained, false, 7, counting);
		assert.deepStrictEqual(drained.originFloors, [[7, 2500, true, GENERATION, true, 1000]]);
	});
});

class Socket extends EventEmitter {
	readyState = 1;
	sent = [];
	closes = [];
	_socket = { bytesRead: 0, bytesWritten: 0, setMaxListeners() {} };
	send(data) {
		this.sent.push(data[0] > 127 ? decode(Buffer.from(data)) : Buffer.from(data));
	}
	close(code = 1000, reason = '') {
		if (this.readyState === 3) return;
		this.closes.push({ code, reason });
		this.readyState = 3;
		this.emit('close', code, Buffer.from(reason));
	}
	terminate() {
		this.close(1006);
	}
	ping() {}
	pause() {}
	resume() {}
}

describe('A snapshot join certifies its route from the source', function () {
	this.timeout(30_000);
	const sockets = [];
	const PEER = 'snapshot-leader';

	before(() => {
		env.setHdbBasePath(process.env.STORAGE_PATH);
		setOriginCaptureIntervalForTests(100);
	});
	afterEach(() => {
		while (sockets.length) sockets.pop().close();
	});

	async function until(predicate, what) {
		const end = Date.now() + 10_000;
		while (!predicate()) {
			assert.ok(Date.now() < end, `timed out waiting for ${what}`);
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}

	function open(database, { coverage = [PEER] } = {}) {
		const socket = new Socket();
		sockets.push(socket);
		const connection = new EventEmitter();
		connection.nodeSubscriptions = [{ name: PEER, replicateByDefault: true }];
		connection.exclusionOrigins = coverage;
		connection.socket = socket;
		replicateOverWS(socket, { connection }, { name: PEER, replicates: true });
		socket.emit(
			'message',
			encode([
				NODE_NAME,
				PEER,
				database,
				[],
				buildLocalCapabilities(90_000, true, true, true),
				{ shardsDigest: getResidencyConfiguration().digest },
			])
		);
		return { socket, connection };
	}

	/** A database as `stampSnapshotJoin` leaves it for a node joined from `PEER`, and a first socket to `PEER`. */
	async function join(name, options) {
		const database = `snapshot_join_route_${name}`;
		const Records = table({
			database,
			table: 'Records',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
		});
		setReplicator(database, Records, {});
		await until(() => databaseSubscriptions.get(database)?.auditStore, 'the database subscription');
		const peerId = getIdOfRemoteNode(PEER, Records.auditStore);
		const joinFloor = Date.now() - 60_000;
		const start = positionBefore(joinFloor);
		commitAuditMetadata(
			Records.auditStore,
			() => [
				[
					Symbol.for('snapshot-join'),
					pack({
						source: PEER,
						node: getThisNodeName(),
						sourceId: peerId,
						ownNodeId: 0,
						floor: joinFloor,
						sourceGeneration: GENERATION,
					}),
				],
			],
			'snapshot join for a test'
		);
		await Records.dbisDB.put([SEQ, peerId], {
			seqId: start,
			nodes: [{ id: peerId, wholeByCopy: [GENERATION, start] }],
		});
		const row = () => Records.dbisDB.getSync([SEQ, peerId]);
		const node = () => row()?.nodes?.find((entry) => entry.id === peerId);
		const subscription = databaseSubscriptions.get(database);
		const send = subscription.send;
		const certifiedMarks = [];
		subscription.send = function (event) {
			for (const state of (event.type === 'end_txn' && event.originRouteStates) || [])
				if (typeof state[1] === 'number') certifiedMarks.push(state);
			return send.call(this, event);
		};
		const first = open(database, options);
		const request = async (socket = first.socket, count = 1) => {
			await until(
				() => socket.sent.filter((frame) => frame[0] === SUBSCRIPTION_REQUEST).length >= count || socket.closes.length,
				'the subscription request'
			);
			assert.deepStrictEqual(socket.closes, []);
			return socket.sent.findLast((frame) => frame[0] === SUBSCRIPTION_REQUEST)[1][0];
		};
		const certify = async (socket, position, certificate) => {
			socket.emit('message', encode([SEQUENCE_ID_UPDATE, position, { [PEER]: certificate }]));
			await until(() => row()?.seqId === position || socket.closes.length, 'the certificate to commit');
			assert.deepStrictEqual(socket.closes, []);
			// an update of its own closes the window in which a start could still follow the floor
			socket.emit('message', encode([SEQUENCE_ID_UPDATE, position + 1]));
			await until(() => row()?.seqId === position + 1 || socket.closes.length, 'the following update to commit');
		};
		return { database, Records, peerId, joinFloor, start, row, node, certifiedMarks, request, certify, ...first };
	}

	function certifyOwnFloor(Records) {
		const rootStore = Records.primaryStore.rootStore;
		let floor = certifyOriginFloor(rootStore);
		for (let retry = 0; floor === null && retry < 100; retry++) floor = certifyOriginFloor(rootStore);
		if (floor) {
			persistOriginClosedFloor(Records.auditStore, floor);
			publishOriginFloor(rootStore, floor);
		}
		return getOriginClosedFloor(rootStore)?.floor ?? 0;
	}

	it("asks from the join position as a floor of the source's, and is certified by its first matching certificate", async () => {
		const joined = await join('certified');
		const { Records, socket, start, node, row } = joined;
		const request = await joined.request();
		assert.strictEqual(request.startTime, start);
		assert.strictEqual(request.floorGeneration, GENERATION);
		assert.strictEqual('resumeAfter' in request, false);
		assert.strictEqual(node().certifiedFrom, undefined, 'the request itself certifies nothing');

		// above this database's audit floor, so a checkpoint at it is still retained here
		const floor = Date.now();
		await joined.certify(socket, floor + 500, [floor, GENERATION, true]);
		assert.deepStrictEqual(
			{ ...node(), wholeByCopy: wholeByCopyCurrent(node().wholeByCopy, row().seqId) },
			{
				id: joined.peerId,
				wholeByCopy: GENERATION,
				closedFloor: floor,
				relayable: true,
				originGeneration: GENERATION,
				fullCoverage: true,
				certifiedFrom: start,
			}
		);
		assert.deepStrictEqual(joined.certifiedMarks, [], 'the start rode the certificate, not a route mark');

		const subscription = await Records.subscribe({ omitCurrent: true, reportProgress: true, listener: () => {} });
		await Records.put('own', { value: 'own' });
		await new Promise((resolve) => setTimeout(resolve, 2));
		certifyOwnFloor(Records);
		const members = membersDigest([
			[getThisNodeName(), getDatabaseGeneration(Records.auditStore).id],
			[PEER, GENERATION],
		]);
		let token;
		await until(() => (token = subscription.checkpoint())?.members === members, 'a checkpoint naming the source');
		const resumed = await Records.subscribe({ resume: token, omitCurrent: true, listener: () => {} });
		assert.strictEqual(await resumed.resumeVerified, true);
		resumed.end();
		subscription.end();
	});

	for (const [refusal, certificate] of [
		['another generation', (floor) => [floor, OTHER_GENERATION, true]],
		['a certificate that does not cover every table', (floor) => [floor, GENERATION, false]],
		['a bare floor', (floor) => floor],
		['a floor below the join floor', (floor, joined) => [joined.joinFloor - 1000, GENERATION, true]],
		['a revocation', () => 0],
	])
		it(`stays uncertified after ${refusal}, whatever the source certifies next on that socket`, async () => {
			const joined = await join(`refused_${refusal.replace(/\W+/g, '_')}`);
			const { socket, node } = joined;
			await joined.request();
			const floor = Date.now() - 1000;
			await joined.certify(socket, floor + 500, certificate(floor, joined));
			assert.strictEqual(node().certifiedFrom, undefined);
			await joined.certify(socket, floor + 600, [floor + 100, GENERATION, true]);
			assert.strictEqual(node().certifiedFrom, undefined);
			assert.deepStrictEqual(joined.certifiedMarks, []);
		});

	it('stays uncertified when the socket stops carrying every table before the certificate', async () => {
		const joined = await join('narrowed');
		const { socket, connection, node } = joined;
		assert.strictEqual((await joined.request()).floorGeneration, GENERATION);
		connection.exclusionOrigins = [];
		const floor = Date.now() - 1000;
		await joined.certify(socket, floor + 500, [floor, GENERATION, true]);
		assert.strictEqual(node().fullCoverage, false);
		assert.strictEqual(node().certifiedFrom, undefined);
	});

	it('asks as any route does when the socket does not carry every table', async () => {
		const joined = await join('partial_route', { coverage: [] });
		const request = await joined.request();
		assert.strictEqual(request.startTime, joined.start);
		assert.strictEqual('floorGeneration' in request, false);
		const floor = Date.now() - 1000;
		await joined.certify(joined.socket, floor + 500, [floor, GENERATION, true]);
		assert.strictEqual(joined.node().certifiedFrom, undefined);
	});

	it('stays uncertified once the source answers with a copy', async () => {
		const joined = await join('copy_start');
		const { socket, node, row, Records, peerId } = joined;
		await joined.request();
		const anchor = Date.now() + 100;
		socket.emit('message', encode([COPY_START, anchor, 1]));
		await until(() => node()?.partialHistory === true || socket.closes.length, 'the copy to mark the route partial');
		assert.deepStrictEqual(socket.closes, []);
		await Records.dbisDB.put([Symbol.for('copyCursor'), peerId], {
			copyStartTime: anchor,
			currentTable: Records.tableName,
			afterKey: 'copied',
		});
		socket.emit('message', encode([SEQUENCE_ID_UPDATE, anchor + 1]));
		await until(() => row()?.seqId === anchor + 1 || socket.closes.length, 'the copy to reach its start');
		socket.emit('message', encode([COPY_COMPLETE]));
		await until(() => node()?.partialHistory === false || socket.closes.length, 'the copy to finish');
		assert.deepStrictEqual(socket.closes, []);
		await joined.certify(socket, anchor + 500, [anchor + 200, GENERATION, true]);
		assert.strictEqual(node().closedFloor, anchor + 200, 'premise: the certificate after the copy was stored');
		assert.strictEqual(node().certifiedFrom, undefined);
		assert.deepStrictEqual(joined.certifiedMarks, []);
	});

	it('is still certified when a second request on the socket asks from the join start again before the certificate', async () => {
		const joined = await join('second_request');
		const { socket, connection, node, start } = joined;
		await joined.request();
		connection.emit('subscriptions-updated');
		const second = await joined.request(socket, 2);
		assert.strictEqual(second.startTime, start);
		assert.strictEqual(second.floorGeneration, GENERATION);
		const floor = Date.now() - 1000;
		await joined.certify(socket, floor + 500, [floor, GENERATION, true]);
		assert.strictEqual(node().closedFloor, floor);
		assert.strictEqual(node().certifiedFrom, start);
	});

	it('does not revive, on a second request, a claim a revocation ended', async () => {
		const joined = await join('second_request_after_revocation');
		const { socket, connection, node, row, start } = joined;
		await joined.request();
		// at the position the request asked from, so the row stays as the join wrote it
		socket.emit('message', encode([SEQUENCE_ID_UPDATE, start, { [PEER]: 0 }]));
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.deepStrictEqual({ ...node() }, { id: joined.peerId, wholeByCopy: [GENERATION, start] }, 'premise');
		assert.strictEqual(row().seqId, start, 'premise');
		connection.emit('subscriptions-updated');
		const second = await joined.request(socket, 2);
		assert.strictEqual(second.startTime, start);
		assert.strictEqual('floorGeneration' in second, false, 'asked as an ordinary resume');
		const floor = Date.now() - 1000;
		await joined.certify(socket, floor + 500, [floor, GENERATION, true]);
		assert.strictEqual(node().closedFloor, floor);
		assert.strictEqual(node().certifiedFrom, undefined);
	});

	it('stores no start from a certificate still queued when the socket stopped carrying every table', async () => {
		const joined = await join('queued_then_narrowed');
		const { socket, connection, database, node } = joined;
		await joined.request();
		const subscription = databaseSubscriptions.get(database);
		const send = subscription.send;
		const queued = [];
		subscription.send = function (event) {
			if (event.type === 'end_txn' && event.onCommit && queued.length === 0) return void queued.push(event);
			return send.call(this, event);
		};
		const floor = Date.now() - 1000;
		try {
			socket.emit('message', encode([SEQUENCE_ID_UPDATE, floor + 500, { [PEER]: [floor, GENERATION, true] }]));
			await until(() => queued.length === 1, 'the certificate to be queued');
		} finally {
			subscription.send = send;
		}
		connection.exclusionOrigins = [];
		send.call(subscription, queued[0]);
		await until(() => node()?.closedFloor === floor, 'the queued certificate to commit');
		assert.strictEqual(node().fullCoverage, true, 'premise: the certificate was full coverage when it arrived');
		assert.strictEqual(node().certifiedFrom, undefined);
	});

	it('stores no start from a certificate still queued when its socket was replaced', async () => {
		const joined = await join('queued_on_closed_socket');
		const { socket, database, node, row } = joined;
		await joined.request();
		const received = Date.now() - 30_000;
		socket.emit('message', encode([SEQUENCE_ID_UPDATE, received]));
		await until(() => row()?.seqId === received || socket.closes.length, 'the position to move');

		const subscription = databaseSubscriptions.get(database);
		const send = subscription.send;
		const queued = [];
		subscription.send = function (event) {
			if (event.type === 'end_txn' && event.onCommit && queued.length === 0) return void queued.push(event);
			return send.call(this, event);
		};
		const floor = received - 5000;
		try {
			socket.emit('message', encode([SEQUENCE_ID_UPDATE, received + 1, { [PEER]: [floor, GENERATION, true] }]));
			await until(() => queued.length === 1, 'the certificate to be queued');
		} finally {
			subscription.send = send;
		}
		socket.close();
		const replacement = open(database);
		assert.strictEqual((await joined.request(replacement.socket)).startTime, received);

		send.call(subscription, queued[0]);
		await until(() => node()?.closedFloor === floor, 'the queued certificate to commit');
		assert.strictEqual(node().certifiedFrom, undefined, 'the replacement asked from past the floor it certifies');
	});

	async function holdCertificateWrite(joined, position, floor) {
		const subscription = databaseSubscriptions.get(joined.database);
		const send = subscription.send;
		let taken, writeRow;
		const held = new Promise((resolve) => (writeRow = resolve));
		subscription.send = function (event) {
			if (event.type === 'end_txn' && event.onCommit && !taken) {
				const onCommit = event.onCommit;
				event.onCommit = async (...args) => {
					await onCommit(...args);
					taken = event;
					await held;
				};
			}
			return send.call(this, event);
		};
		try {
			joined.socket.emit('message', encode([SEQUENCE_ID_UPDATE, position, { [PEER]: [floor, GENERATION, true] }]));
			await until(() => taken, 'the certificate to be taken');
		} catch (error) {
			writeRow();
			throw error;
		} finally {
			subscription.send = send;
		}
		return { taken, writeRow };
	}

	it('voids a start whose row write is still committing when a later request reads the moved row', async () => {
		const joined = await join('write_in_flight');
		const { socket, connection, node, row, start } = joined;
		await joined.request();
		const received = Date.now() - 30_000;
		socket.emit('message', encode([SEQUENCE_ID_UPDATE, received]));
		await until(() => row()?.seqId === received || socket.closes.length, 'the position to move');
		const floor = received - 5000;
		const { taken, writeRow } = await holdCertificateWrite(joined, received + 1, floor);
		try {
			assert.strictEqual(taken.originFloors[0][5], start, 'premise: the start is in flight');
			assert.strictEqual(node().closedFloor, undefined, 'premise: the row is not written yet');
			connection.emit('subscriptions-updated');
			assert.strictEqual((await joined.request(socket, 2)).startTime, received, 'the later request reads the old row');
		} finally {
			writeRow();
		}
		await until(() => node()?.closedFloor === floor && node().partialHistory === false, 'the write, then its clear');
		assert.strictEqual(node().certifiedFrom, undefined);
	});

	it('keeps a start whose row write is committing when the later request asks from the join start again', async () => {
		const joined = await join('write_in_flight_unmoved');
		const { socket, connection, node, start } = joined;
		await joined.request();
		const floor = Date.now() - 1000;
		const { taken, writeRow } = await holdCertificateWrite(joined, start, floor);
		try {
			assert.strictEqual(taken.originFloors[0][5], start, 'premise: the start is in flight');
			connection.emit('subscriptions-updated');
			assert.strictEqual((await joined.request(socket, 2)).startTime, start, 'the row has not moved');
		} finally {
			writeRow();
		}
		await until(() => node()?.closedFloor === floor, 'the write to land');
		socket.emit('message', encode([SEQUENCE_ID_UPDATE, floor + 500]));
		await until(() => joined.row()?.seqId === floor + 500, 'a later update to commit');
		assert.strictEqual(node().certifiedFrom, start);
		assert.strictEqual(node().partialHistory, undefined, 'nothing cleared it');
	});

	it('clears a stale start that a write begun on another worker put back over the recorded clear', async () => {
		const joined = await join('stale_write_over_clear');
		const { socket, database, Records, peerId, node, row, start } = joined;
		await joined.request();
		const received = Date.now() - 30_000;
		socket.emit('message', encode([SEQUENCE_ID_UPDATE, received]));
		await until(() => row()?.seqId === received || socket.closes.length, 'the position to move');
		socket.close();
		const replacement = open(database);
		assert.strictEqual((await joined.request(replacement.socket)).startTime, received);
		await until(() => node()?.partialHistory === false, 'the clear to be recorded');

		// the previous owner read the row before the clear and wrote its certificate after it
		const staleFloor = received - 5000;
		await Records.dbisDB.put([SEQ, peerId], {
			seqId: row().seqId,
			nodes: [
				{
					id: peerId,
					wholeByCopy: [GENERATION, row().seqId],
					closedFloor: staleFloor,
					relayable: true,
					originGeneration: GENERATION,
					fullCoverage: true,
					certifiedFrom: start,
				},
			],
		});
		const floor = Date.now() - 1000;
		await joined.certify(replacement.socket, floor + 500, [floor, GENERATION, true]);
		assert.strictEqual(node().closedFloor, floor);
		assert.strictEqual(node().certifiedFrom, undefined, 'the replacement never asked for what lies behind its start');
		assert.strictEqual(node().partialHistory, false);
	});

	it('stays uncertified on a socket that replaced the first before its certificate, and never from the join floor', async () => {
		const joined = await join('replaced_socket');
		const { socket, database, node, row, start } = joined;
		assert.strictEqual((await joined.request()).startTime, start);
		const received = Date.now() - 30_000;
		socket.emit('message', encode([SEQUENCE_ID_UPDATE, received]));
		await until(() => row()?.seqId === received || socket.closes.length, 'the position to move');
		assert.strictEqual(node().closedFloor, undefined, 'premise: no certificate arrived');
		socket.close();

		const replacement = open(database);
		const request = await joined.request(replacement.socket);
		assert.strictEqual(request.startTime, received, 'the replacement resumes from the moved position');
		await until(() => node()?.partialHistory === false, 'the clear to be recorded');
		assert.strictEqual('floorGeneration' in request, false);
		const floor = Date.now() - 1000;
		await joined.certify(replacement.socket, floor + 500, [floor, GENERATION, true]);
		assert.strictEqual(node().closedFloor, floor);
		assert.strictEqual(node().originGeneration, GENERATION);
		assert.strictEqual(node().certifiedFrom, undefined);

		replacement.socket.close();
		const next = open(database);
		const resumed = await joined.request(next.socket);
		assert.strictEqual(resumed.floorGeneration, GENERATION);
		await until(() => node()?.certifiedFrom === resumed.startTime, 'the floor-only resume to certify');
		assert.ok(node().certifiedFrom > start, 'certified from the later floor, not the join floor');
	});
});

describe('core stores a certified start only with the certificate that carries it', function () {
	this.timeout(30_000);
	let release;
	after(() => release?.());

	it('refuses it for a partial-coverage certificate, at or above its floor, on a revoked, holed, partial or cleared row, and keeps the lowest', async () => {
		const Records = table({
			database: 'snapshot_join_route_core',
			table: 'Records',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const floor = Date.now() - 1000;
		const start = floor - 5000;
		const routes = {
			certified: {},
			partialCoverage: { tuple: [floor, true, GENERATION, false, start] },
			revoked: { state: { originGeneration: GENERATION, floorRevoked: true } },
			partialHistory: { state: { partialHistory: true } },
			cleared: { state: { partialHistory: false } },
			hole: { state: { hole: true } },
			startAboveFloor: { tuple: [floor, true, GENERATION, true, floor] },
			lowerAlready: {
				state: { originGeneration: GENERATION, fullCoverage: true, closedFloor: floor - 10, certifiedFrom: start - 1 },
			},
			markAhead: {
				marks: [[undefined, start, undefined, undefined, GENERATION]],
				tuple: [floor, true, GENERATION, true],
			},
		};
		const txnStream = {};
		const events = [];
		for (const [name, route] of Object.entries(routes)) {
			route.id = getIdOfRemoteNode(`core-route-${name}`, Records.auditStore);
			await Records.dbisDB.put([SEQ, route.id], { seqId: 1, nodes: [{ id: route.id, ...route.state }] });
			const event = { type: 'end_txn', localTime: floor, remoteNodeIds: [route.id], txnStream, onFailure: () => false };
			if (route.marks) {
				events.push({ ...event, originRouteStates: route.marks.map((mark) => [route.id, ...mark.slice(1)]) });
			}
			event.onCommit = () => {
				event.originFloors = [[route.id, ...(route.tuple ?? [floor, true, GENERATION, true, start])]];
			};
			events.push(event);
		}
		const held = new Promise((resolve) => (release = resolve));
		Records.sourcedFrom(
			{
				subscribeOnThisThread: () => true,
				async *subscribe() {
					for (const event of events) yield event;
					await held;
				},
			},
			{ intermediateSource: true }
		);
		const node = (route) => Records.dbisDB.getSync([SEQ, route.id])?.nodes?.find((entry) => entry.id === route.id);
		const deadline = Date.now() + 10_000;
		const last = Object.values(routes).at(-1);
		while (node(last)?.closedFloor !== floor) {
			assert.ok(Date.now() < deadline, 'timed out waiting for the last certificate to commit');
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.strictEqual(node(routes.certified).certifiedFrom, start);
		assert.strictEqual(node(routes.certified).closedFloor, floor);
		assert.strictEqual(node(routes.partialCoverage).certifiedFrom, undefined);
		assert.strictEqual(node(routes.revoked).certifiedFrom, undefined);
		assert.strictEqual(node(routes.partialHistory).certifiedFrom, undefined);
		assert.strictEqual(node(routes.cleared).certifiedFrom, undefined);
		assert.strictEqual(node(routes.hole).certifiedFrom, undefined);
		assert.strictEqual(node(routes.startAboveFloor).certifiedFrom, undefined);
		assert.strictEqual(node(routes.lowerAlready).certifiedFrom, start - 1);
		assert.strictEqual(node(routes.markAhead).certifiedFrom, undefined, 'a mark ahead of its certificate is dropped');
	});
});
