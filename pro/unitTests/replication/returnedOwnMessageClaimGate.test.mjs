import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { decode, encode } from 'msgpackr';
import { setHdbBasePath } from '#src/utility/environment/environmentManager';
import { table } from '#src/resources/databases';
import { createAuditEntry } from '#src/resources/auditStore';
import { getIdOfRemoteNode } from '#src/resources/nodeIdMapping';
import { server } from '#src/server/Server';
import { FrameWriter } from '#src/pro/replication/frameWriter';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import {
	claimRecoveredOwnMessage,
	databaseSubscriptions,
	replicateOverWS,
	settleRecoveredOwnMessage,
} from '#src/pro/replication/replicationConnection';
import { setReplicator } from '#src/pro/replication/replicator';

const SUBSCRIPTION_REQUEST = 129;
const TABLE_FIXED_STRUCTURE = 132;
const NODE_NAME = 140;
const NODE_NAME_TO_ID_MAP = 141;
const DATABASE = 'returnedOwnMessageClaimGate';
const PEER = 'claim-gate-peer';
const OWN_ON_PEER = 5;

class Socket extends EventEmitter {
	readyState = 1;
	sent = [];
	closes = [];
	_socket = { bytesRead: 0, bytesWritten: 0, setMaxListeners() {} };
	send(data) {
		this.sent.push(data[0] > 127 ? decode(Buffer.from(data)) : Buffer.from(data));
	}
	close(code = 1000) {
		if (this.readyState === 3) return;
		this.closes.push(code);
		this.readyState = 3;
		this.emit('close', code, Buffer.from(''));
	}
	terminate() {
		this.close(1006);
	}
	ping() {}
	pause() {}
	resume() {}
}
async function until(predicate, what) {
	const end = Date.now() + 10_000;
	while (!predicate()) {
		assert.ok(Date.now() < end, `timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}
function frameAt(txnLogKey, entries) {
	const frame = new FrameWriter();
	frame.writeFloat64(txnLogKey);
	for (const fields of entries) {
		const entry = Buffer.from(createAuditEntry({ previousVersion: null, ...fields }));
		const start = entry[0] === 66 ? 8 : 0;
		frame.writeInt(entry.length - start);
		frame.writeBytes(entry, start);
	}
	// the sequence entry that ends a transaction
	frame.writeInt(9);
	frame.writeInt(11);
	frame.writeFloat64(txnLogKey);
	return Buffer.from(frame.encodingBuffer.subarray(frame.encodingStart, frame.position));
}
const recoveryRequests = (socket) =>
	socket.sent
		.filter((frame) => frame[0] === SUBSCRIPTION_REQUEST)
		.map((frame) => frame[1].some((n) => n.ownOriginRecovery));

describe('a returned own message the claim gate already applied', function () {
	this.timeout(30_000);
	let Topics, socket, connection, epochBefore;
	let barrier = 0;

	const ownMessages = (id) =>
		[...Topics.auditStore.getRange({ start: 1, log: 'local' })].filter(
			(entry) => entry.type === 'message' && entry.tableId === Topics.tableId && entry.recordId === id
		);

	before(async function () {
		setHdbBasePath(process.env.STORAGE_PATH);
		Topics = table({
			database: DATABASE,
			table: 'Topics',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }],
		});
		// only per-origin logs keep this node's entries apart, under its own keys
		if (Topics.auditStore.reusableIterable !== true) this.skip();
		setReplicator(DATABASE, Topics, {});
		await until(() => databaseSubscriptions.get(DATABASE)?.auditStore, 'the database subscription');
		// a cursor on the peer, so the subscription resumes instead of asking for a copy
		await Topics.dbisDB.put([Symbol.for('seq'), getIdOfRemoteNode(PEER, Topics.auditStore)], {
			seqId: Date.now(),
			nodes: [],
		});
	});

	beforeEach(async () => {
		epochBefore = Date.now() + 60_000;
		await Topics.dbisDB.remove([Symbol.for('ownOriginRecovered'), PEER]);
		// an unfinished epoch with no report from the peer, so the subscription asks it for this node's own writes
		await Topics.dbisDB.put(Symbol.for('ownOriginRecovery'), {
			after: 1,
			lastKey: 0,
			before: epochBefore,
			requiredPeers: [PEER],
		});
		connection = new EventEmitter();
		connection.nodeSubscriptions = [{ name: PEER, replicateByDefault: true }];
		socket = connection.socket = new Socket();
		replicateOverWS(socket, { connection }, { name: PEER, replicates: true });
		socket.emit('message', encode([NODE_NAME, PEER, DATABASE, [], buildLocalCapabilities(90_000, false, true)]));
		await until(() => recoveryRequests(socket).includes(true), 'the own-origin recovery request');
		socket.emit(
			'message',
			encode([NODE_NAME_TO_ID_MAP, { [PEER]: 0, [server.hostname]: OWN_ON_PEER }, [PEER, server.hostname]])
		);
	});

	afterEach(() => socket?.close());

	async function returnAt(txnLogKey, own) {
		const id = `barrier-${barrier++}`;
		const encodedBarrier = Buffer.from(Topics.primaryStore.encoder.encode({ id, n: 1 }));
		const version = Date.now();
		// sent once the structures both records use are known, as a peer sends them ahead of its records
		const encoder = Topics.primaryStore.encoder;
		socket.emit(
			'message',
			encode([
				TABLE_FIXED_STRUCTURE,
				{ structures: encoder.structures, typedStructs: encoder.typedStructs, attributes: Topics.attributes },
				Topics.tableId,
				Topics.tableName,
			])
		);
		socket.emit(
			'message',
			frameAt(txnLogKey, [
				{
					type: 'message',
					tableId: Topics.tableId,
					recordId: own.recordId,
					version: own.version,
					nodeId: OWN_ON_PEER,
					encodedRecord: own.getBinaryValue(),
				},
			])
		);
		// a peer's own write behind it, applied in order, shows the returned message was taken or skipped
		socket.emit(
			'message',
			frameAt(version, [
				{
					type: 'put',
					tableId: Topics.tableId,
					recordId: id,
					version,
					nodeId: 0,
					encodedRecord: encodedBarrier,
				},
			])
		);
		await until(() => Topics.primaryStore.getEntry(id)?.value || socket.closes.length, 'the frame behind it');
		assert.deepStrictEqual(socket.closes, []);
	}

	// a message the own log lost, at a key it lacks, that another peer's return already applied
	async function appliedElsewhere(id) {
		await Topics.publish(id, { n: 1 });
		const [own] = ownMessages(id);
		const lostKey = own.txnLogKey + 0.25;
		const claim = claimRecoveredOwnMessage(
			Topics.auditStore,
			DATABASE,
			epochBefore,
			lostKey,
			Topics.tableId,
			id,
			own.version
		);
		assert.ok(claim instanceof Int32Array, 'premise: the first return claims it');
		settleRecoveredOwnMessage(claim, true);
		return { own, lostKey };
	}

	it('is skipped while its recovery request is current', async () => {
		const { own, lostKey } = await appliedElsewhere('current');
		await returnAt(lostKey, own);
		assert.strictEqual(ownMessages('current').length, 1);
	});

	it('is still skipped when a later subscription request no longer asks for recovery', async () => {
		const { own, lostKey } = await appliedElsewhere('later');
		// the peer reported, so the next request leaves recovery out while this pass's frames are still arriving
		await Topics.dbisDB.put([Symbol.for('ownOriginRecovered'), PEER], { epoch: epochBefore });
		connection.emit('subscriptions-updated');
		await until(() => recoveryRequests(socket).at(-1) === false, 'a request without recovery');
		await returnAt(lostKey, own);
		assert.strictEqual(ownMessages('later').length, 1, 'not applied a second time under a fresh key');
	});
});
