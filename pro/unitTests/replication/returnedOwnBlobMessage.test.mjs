import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { decode, encode } from 'msgpackr';
import { setHdbBasePath } from '#src/utility/environment/environmentManager';
import { table } from '#src/resources/databases';
import { createAuditEntry, HAS_BLOBS } from '#src/resources/auditStore';
import { createBlob, getFileId } from '#src/resources/blob';
import { getIdOfRemoteNode } from '#src/resources/nodeIdMapping';
import { server } from '#src/server/Server';
import { FrameWriter } from '#src/pro/replication/frameWriter';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import { databaseSubscriptions, replicateOverWS } from '#src/pro/replication/replicationConnection';
import { setReplicator } from '#src/pro/replication/replicator';

const SUBSCRIPTION_REQUEST = 129;
const TABLE_FIXED_STRUCTURE = 132;
const NODE_NAME = 140;
const NODE_NAME_TO_ID_MAP = 141;
const DATABASE = 'returnedOwnBlobMessage';
const PEER = 'returned-blob-peer';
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

describe('a returned own message that carries a blob', function () {
	this.timeout(30_000);
	let Media,
		socket,
		barrier = 0;

	const ownMessages = (id) =>
		[...Media.auditStore.getRange({ start: 1, log: 'local' })].filter(
			(entry) => entry.type === 'message' && entry.tableId === Media.tableId && entry.recordId === id
		);

	before(async function () {
		setHdbBasePath(process.env.STORAGE_PATH);
		Media = table({
			database: DATABASE,
			table: 'Media',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'payload', type: 'Blob' }, { name: 'n' }],
		});
		// only per-origin logs keep this node's entries apart, under its own keys
		if (Media.auditStore.reusableIterable !== true) this.skip();
		setReplicator(DATABASE, Media, {});
		await until(() => databaseSubscriptions.get(DATABASE)?.auditStore, 'the database subscription');
		// a cursor on the peer, so the subscription resumes instead of asking for a copy
		await Media.dbisDB.put([Symbol.for('seq'), getIdOfRemoteNode(PEER, Media.auditStore)], {
			seqId: Date.now(),
			nodes: [],
		});
	});

	beforeEach(async () => {
		// an unfinished epoch with no report from the peer, so the subscription asks it for this node's own writes
		await Media.dbisDB.put(Symbol.for('ownOriginRecovery'), {
			after: 1,
			lastKey: 0,
			before: Date.now() + 60_000,
			requiredPeers: [PEER],
		});
		const connection = new EventEmitter();
		connection.nodeSubscriptions = [{ name: PEER, replicateByDefault: true }];
		socket = connection.socket = new Socket();
		replicateOverWS(socket, { connection }, { name: PEER, replicates: true });
		socket.emit('message', encode([NODE_NAME, PEER, DATABASE, [], buildLocalCapabilities(90_000, false, true)]));
		await until(
			() =>
				socket.sent.some(
					(frame) => frame[0] === SUBSCRIPTION_REQUEST && frame[1].some((node) => node.ownOriginRecovery)
				),
			'the own-origin recovery request'
		);
		socket.emit(
			'message',
			encode([NODE_NAME_TO_ID_MAP, { [PEER]: 0, [server.hostname]: OWN_ON_PEER }, [PEER, server.hostname]])
		);
	});

	afterEach(() => socket?.close());

	async function returnAt(txnLogKey, own, encodedRecord = own.getBinaryValue()) {
		const id = `barrier-${barrier++}`;
		const encodedBarrier = Buffer.from(Media.primaryStore.encoder.encode({ id, n: 1 }));
		const version = Date.now();
		// sent once the structures both records use are known, as a peer sends them ahead of its records
		const encoder = Media.primaryStore.encoder;
		socket.emit(
			'message',
			encode([
				TABLE_FIXED_STRUCTURE,
				{ structures: encoder.structures, typedStructs: encoder.typedStructs, attributes: Media.attributes },
				Media.tableId,
				Media.tableName,
			])
		);
		socket.emit(
			'message',
			frameAt(txnLogKey, [
				{
					type: 'message',
					tableId: Media.tableId,
					recordId: own.recordId,
					version: own.version,
					nodeId: OWN_ON_PEER,
					extendedType: own.extendedType & ~0xff,
					encodedRecord,
				},
			])
		);
		// a peer's own write behind it, applied in order, shows the returned message was taken or skipped
		socket.emit(
			'message',
			frameAt(version, [
				{
					type: 'put',
					tableId: Media.tableId,
					recordId: id,
					version,
					nodeId: 0,
					encodedRecord: encodedBarrier,
				},
			])
		);
		await until(() => Media.primaryStore.getEntry(id)?.value || socket.closes.length, 'the frame behind it');
		assert.deepStrictEqual(socket.closes, []);
	}

	async function publishClip(id) {
		await Media.publish(id, { payload: await createBlob(Buffer.alloc(64 * 1024, 7)) });
		const [own] = ownMessages(id);
		assert.ok(own.extendedType & HAS_BLOBS, 'premise: the logged message carries a blob');
		assert.ok(
			getFileId(own.getValue(Media.primaryStore).payload) == null,
			'premise: a published blob is stored inside its log entry, not in a file of its own'
		);
		return own;
	}

	it('is skipped when the own log holds it at the returned key', async () => {
		const own = await publishClip('held-clip');
		await returnAt(own.txnLogKey, own);
		assert.strictEqual(ownMessages('held-clip').length, 1, 'not logged again under a fresh key');
	});

	it('is applied when it reuses a stored blob, since its entry holds only a reference to the file', async () => {
		await Media.put('reused-clip', { payload: await createBlob(Buffer.alloc(64 * 1024, 9)) });
		await Media.publish('reused-clip', { payload: (await Media.get('reused-clip')).payload });
		const [own] = ownMessages('reused-clip');
		assert.ok(own.extendedType & HAS_BLOBS, 'premise: the logged message carries a blob');
		assert.ok(
			getFileId(own.getValue(Media.primaryStore).payload) != null,
			'premise: a reused blob is logged as a reference to its file'
		);
		// the peer's copy carries the bytes inline, so no blob stream is needed behind it
		const payload = await createBlob(Buffer.alloc(64 * 1024, 9));
		payload.saveInRecord = true;
		await returnAt(own.txnLogKey, own, Buffer.from(Media.primaryStore.encoder.encode({ id: 'reused-clip', payload })));
		const logged = ownMessages('reused-clip');
		assert.strictEqual(logged.length, 2, 'applied under a fresh key, as before blob messages were tied');
		assert.strictEqual(logged[1].version, own.version);
	});

	it('is applied when the own log does not hold it at the returned key, as a lost message is', async () => {
		const own = await publishClip('lost-clip');
		await returnAt(own.txnLogKey + 0.25, own);
		const logged = ownMessages('lost-clip');
		assert.strictEqual(logged.length, 2, 'applied under a fresh key');
		assert.strictEqual(logged[1].version, own.version);
		assert.ok(logged[1].extendedType & HAS_BLOBS);
		assert.strictEqual(Buffer.from(await logged[1].getValue(Media.primaryStore).payload.bytes()).length, 64 * 1024);
	});
});
