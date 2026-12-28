/** Drives a resumed replication session over a fake socket: which files a fast-skipped record's blobs leave (pro/replication/DESIGN.md, non-obvious behavior 8). */
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { decode, encode } from 'msgpackr';
import { setHdbBasePath } from '#src/utility/environment/environmentManager';
import { loadGQLSchema } from '#src/resources/graphql';
import { databases } from '#src/resources/databases';
import { HAS_BLOBS, createAuditEntry } from '#src/resources/auditStore';
import { getBlobHoldStateForTesting, getFileId, getFilePathForBlob, setDeletionDelay } from '#src/resources/blob';
import { getIdOfRemoteNode } from '#src/resources/nodeIdMapping';
import { FrameWriter } from '#src/pro/replication/frameWriter';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import {
	databaseSubscriptions,
	encodeCopyRecordValue,
	replicateOverWS,
	scheduleNotKeptCleanupForTest,
} from '#src/pro/replication/replicationConnection';
import { setReplicator } from '#src/pro/replication/replicator';

const SUBSCRIPTION_REQUEST = 129;
const TABLE_FIXED_STRUCTURE = 132;
const GET_RECORD = 133;
const GET_RECORD_RESPONSE = 134;
const NODE_NAME = 140;
const NODE_NAME_TO_ID_MAP = 141;
const BLOB_CHUNK = 146;
const REMOTE_SEQUENCE_UPDATE = 11;
const PEER = 'skipped-blob-peer';
const DATABASE = 'skipped_blob_reclaim_wire';
const TABLE_ID = 43;
const PAYLOAD = Buffer.alloc(64 * 1024, 'skipped bytes ');

class FakeSocket extends EventEmitter {
	readyState = 1;
	sent = [];
	_socket = { bytesRead: 0, bytesWritten: 0, setMaxListeners() {} };
	send(data) {
		this.sent.push(data[0] > 127 ? decode(Buffer.from(data)) : Buffer.from(data));
	}
	close(code = 1000) {
		if (this.readyState === 3) return;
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
	const deadline = Date.now() + 10_000;
	while (!(await predicate())) {
		assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe('blob files of a record the leading-duplicate fast-skip drops', function () {
	this.timeout(30_000);
	let Rows, blobRoot, encodedRecord, fileId, socket, session;
	let version = Date.now();
	let requestId = 0;

	const blobFiles = () => readdirSync(blobRoot, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
	const row = (id) => Rows.primaryStore.getEntry(id);

	before(async () => {
		setHdbBasePath(process.env.STORAGE_PATH);
		// Longer than any wait here, so a file that goes was not removed by the retention queue.
		setDeletionDelay(600_000);
		scheduleNotKeptCleanupForTest(() => {});
		await loadGQLSchema(`type SkippedRows @table(database: "${DATABASE}") { id: ID @primaryKey payload: Blob }`);
		Rows = databases[DATABASE].SkippedRows;
		setReplicator(DATABASE, Rows, {});
		await until(() => databaseSubscriptions.get(DATABASE)?.auditStore, 'the subscription');
		await Rows.put({ id: 'donor', payload: PAYLOAD });
		const donor = row('donor');
		assert.ok(donor.metadataFlags & HAS_BLOBS, 'premise: the donor row stores a blob');
		blobRoot = getFilePathForBlob(donor.value.payload);
		while (!blobRoot.endsWith(DATABASE)) {
			assert.notEqual(dirname(blobRoot), blobRoot, 'premise: the blob path names its database');
			blobRoot = dirname(blobRoot);
		}
		encodedRecord = Buffer.from(
			encodeCopyRecordValue(Rows.primaryStore, donor.value, (blob) => (fileId = getFileId(blob)))
		);
	});
	after(() => {
		setDeletionDelay(undefined);
		scheduleNotKeptCleanupForTest();
	});
	afterEach(() => socket?.close());

	async function connect() {
		socket?.close();
		socket = new FakeSocket();
		const connection = new EventEmitter();
		connection.nodeSubscriptions = [{ name: PEER, replicateByDefault: true }];
		connection.socket = socket;
		session = replicateOverWS(socket, { connection }, { name: PEER, replicates: true });
		socket.emit('message', encode([NODE_NAME, PEER, DATABASE, [], buildLocalCapabilities(90_000, false, true)]));
		await until(() => socket.sent.some((frame) => frame[0] === SUBSCRIPTION_REQUEST), 'the subscription request');
		socket.emit('message', encode([NODE_NAME_TO_ID_MAP, { [PEER]: 0 }, [PEER]]));
		const { structures, typedStructs } = Rows.primaryStore.encoder;
		socket.emit(
			'message',
			encode([
				TABLE_FIXED_STRUCTURE,
				{ structures, typedStructs, attributes: Rows.attributes, schemaDefined: true },
				TABLE_ID,
				Rows.tableName,
			])
		);
		await barrier();
	}
	function sendRecord(recordId, recordVersion) {
		const frame = new FrameWriter();
		frame.writeFloat64(recordVersion);
		const entry = Buffer.from(
			createAuditEntry({
				type: 'put',
				tableId: TABLE_ID,
				recordId,
				version: recordVersion,
				previousVersion: null,
				nodeId: 0,
				extendedType: HAS_BLOBS,
				encodedRecord,
			})
		);
		const start = entry[0] === 66 ? 8 : 0;
		frame.writeInt(entry.length - start);
		frame.writeBytes(entry, start);
		frame.writeInt(9);
		frame.writeInt(REMOTE_SEQUENCE_UPDATE);
		frame.writeFloat64(recordVersion);
		socket.emit('message', Buffer.from(frame.encodingBuffer.subarray(frame.encodingStart, frame.position)));
	}
	const half = PAYLOAD.length / 2;
	const sendChunk = (bytes, finished) =>
		socket.emit('message', encode([BLOB_CHUNK, { fileId, size: PAYLOAD.length, finished }, bytes]));
	/** Finishes the transfer only once its file exists, so a later drop in the count is that file going. */
	async function sendBlob(before) {
		sendChunk(PAYLOAD.subarray(0, half), false);
		await until(() => blobFiles().length === before + 1, 'the received file to be created');
		sendChunk(PAYLOAD.subarray(half), true);
	}
	// Inbound frames are handled one at a time, so this answer proves every frame before it has been handled.
	async function barrier() {
		const id = `barrier-${++requestId}`;
		socket.emit('message', encode([GET_RECORD, id, TABLE_ID, 'absent', Rows.tableName]));
		await until(() => socket.sent.some((frame) => frame[0] === GET_RECORD_RESPONSE && frame[1] === id), id);
	}

	/** Applies one blob record, then reconnects with its position persisted: resending it is a leading duplicate. */
	async function resumeAfter(recordId) {
		await connect();
		const start = blobFiles().length;
		sendRecord(recordId, (version += 10));
		await sendBlob(start);
		const { auditStore, dbisDB } = databaseSubscriptions.get(DATABASE);
		const peerId = getIdOfRemoteNode(PEER, auditStore);
		await until(() => row(recordId)?.version === version, `${recordId} to apply`);
		await until(() => dbisDB.getSync([Symbol.for('seq'), peerId])?.seqId >= version, 'the resume cursor');
		assert.equal((await row(recordId).value.payload.bytes()).length, PAYLOAD.length);
		await connect();
		return { appliedVersion: version, before: blobFiles().length };
	}

	it('removes the file at once when only the skipped record took it', async () => {
		const { appliedVersion, before } = await resumeAfter('alone');
		sendRecord('alone', appliedVersion);
		await barrier();
		await sendBlob(before);
		await until(() => blobFiles().length === before, "the skipped record's file to go");
		assert.equal((await row('alone').value.payload.bytes()).length, PAYLOAD.length);
	});

	it('keeps the file for a live record that shares the skipped transfer', async () => {
		const { appliedVersion, before } = await resumeAfter('shared');
		sendRecord('shared', appliedVersion);
		sendRecord('sharer', (version += 10));
		await barrier();
		await sendBlob(before);
		await until(() => row('sharer'), 'the live record to apply');
		await until(() => session.blobGapStateForTest().outstandingBlobs === 0, 'the received save to settle');
		const { payload } = row('sharer').value;
		const { pendingReclamation } = getBlobHoldStateForTesting(Rows.primaryStore.rootStore, getFileId(payload));
		assert.equal(pendingReclamation, false, "the live record's file is being removed");
		assert.ok(Buffer.from(await row('sharer').value.payload.bytes()).equals(PAYLOAD));
		assert.equal(blobFiles().length, before + 1, 'the two records did not share one received file');
	});

	it('removes a file a repair sweep saved and only a skipped record then took over', async () => {
		const { appliedVersion, before } = await resumeAfter('swept');
		const sweep = session.getRecord({
			table: Rows,
			id: 'swept',
			blobRepairOnly: true,
			repairTargets: [row('swept').value.payload],
			repairVersion: appliedVersion,
			repairOrigin: 'some-other-origin',
		});
		const request = socket.sent.findLast((frame) => frame[0] === GET_RECORD);
		socket.emit(
			'message',
			encode([GET_RECORD_RESPONSE, request[1], { value: encodedRecord, version: appliedVersion, originNode: PEER }])
		);
		const answer = await sweep;
		const sweptPath = getFilePathForBlob(answer.value.payload);
		sendChunk(PAYLOAD.subarray(0, half), false);
		await until(() => existsSync(sweptPath), 'the sweep to create its file');
		sendRecord('swept', appliedVersion);
		await barrier();
		sendChunk(PAYLOAD.subarray(half), true);
		await answer.blobsSettled;
		await until(() => !existsSync(sweptPath), 'the file the sweep saved to go');
		assert.equal(blobFiles().length, before);
		assert.equal((await row('swept').value.payload.bytes()).length, PAYLOAD.length);
	});
});
