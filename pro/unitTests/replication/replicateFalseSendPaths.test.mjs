/**
 * The sender keeps a `replicate: false` table on its node, asserted on the wire: these drive the real
 * inbound handlers of `replicateOverWS` over a fake socket, against a real `@table(replicate: false)`
 * table beside a replicated control table. A peer that declared no table excludes nothing in its
 * subscription request, which is the case the sender alone has to enforce.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { decode, encode, Packr } from 'msgpackr';
import { createStructon } from 'structon';
import { setHdbBasePath } from '#src/utility/environment/environmentManager';
import { loadGQLSchema } from '#src/resources/graphql';
import { tables } from '#src/resources/databases';
import { HAS_BLOBS, createAuditEntry } from '#src/resources/auditStore';
import {
	blobFileMissingOrIncompleteAsync,
	createBlob,
	getFileId,
	getFilePathForBlob,
	isBlobComplete,
	isBlobReceiveInFlight,
} from '#src/resources/blob';
import { unlinkSync } from 'node:fs';
import { FrameWriter } from '#src/pro/replication/frameWriter';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import {
	databaseSubscriptions,
	encodeCopyRecordValue,
	replicateOverWS,
} from '#src/pro/replication/replicationConnection';
import { setReplicator } from '#src/pro/replication/replicator';
import { getThisNodeName } from '#src/server/nodeName';
import { onBlobGapAnnounced } from '#src/pro/replication/blobRepair';

const SUBSCRIPTION_REQUEST = 129;
const TABLE_FIXED_STRUCTURE = 132;
const GET_RECORD = 133;
const GET_RECORD_RESPONSE = 134;
const NODE_NAME = 140;
const NODE_NAME_TO_ID_MAP = 141;
const BLOB_CHUNK = 146;
const REMOTE_SEQUENCE_UPDATE = 11;
const COPY_START = 148;
const COPY_COMPLETE = 149;
// Above FILE_STORAGE_THRESHOLD (8 KiB): the value is stored as a blob file, so a copy of the row would
// have to stream it.
const BLOB_PAYLOAD = 'stays here '.repeat(2048);
const BLOB_BYTES = Buffer.alloc(16384, 7);

const SCHEMA = () => `
	type ReplicateFalseLocal @table(replicate: false) {
		id: ID @primaryKey
		payload: Blob
	}
	type ReplicateFalseShared @table {
		id: ID @primaryKey
		payload: String
	}
	type ReplicateFalseBlobs @table {
		id: ID @primaryKey
		payload: Blob
	}
`;
const OPEN = 1;
const CLOSED = 3;

class FakeSocket extends EventEmitter {
	readyState = OPEN;
	sent = [];
	closes = [];
	_socket = { bytesRead: 0, bytesWritten: 0, setMaxListeners() {} };
	send(data) {
		// A command frame is a msgpack array (first byte > 127); a record frame opens with a float64 key.
		this.sent.push(data[0] > 127 ? decode(data) : { recordFrame: data.length });
	}
	close(code, reason) {
		this.closes.push(code);
		if (this.readyState === CLOSED) return;
		this.readyState = CLOSED;
		this.emit('close', code, Buffer.from(reason ?? ''));
	}
	terminate() {
		this.close(1006);
	}
	ping() {}
	pause() {}
	resume() {}
}

async function settle(socket, expectedFrames) {
	for (let turn = 0; turn < 100 && socket.sent.length < expectedFrames && !socket.closes.length; turn++) {
		await new Promise((resolve) => setImmediate(resolve));
	}
}

describe('replicate: false on the send paths (harper-pro#883)', function () {
	this.timeout(20_000);
	let socket, session;

	before(async () => {
		setHdbBasePath(process.env.STORAGE_PATH);
		await loadGQLSchema(SCHEMA());
		await tables.ReplicateFalseLocal.put({ id: 'local', payload: BLOB_PAYLOAD });
		await tables.ReplicateFalseShared.put({ id: 'shared', payload: 'travels' });
		await tables.ReplicateFalseBlobs.put({ id: 'blob', payload: createBlob(BLOB_BYTES) });
	});

	beforeEach(async () => {
		socket = new FakeSocket();
		session = replicateOverWS(socket, {}, { name: 'peer-a', replicates: true });
		socket.emit('message', encode([NODE_NAME, 'peer-a', 'data', [], buildLocalCapabilities(90_000, false, true)]));
		await settle(socket, 1);
	});

	afterEach(() => {
		socket.close(1000);
	});

	it('answers the handshake without the non-replicated table definition', () => {
		const [command, , databaseName, tableDefinitions] = socket.sent[0];
		assert.equal(command, NODE_NAME);
		assert.equal(databaseName, 'data');
		const names = tableDefinitions.map((definition) => definition.table);
		assert.ok(names.includes('ReplicateFalseShared'), `control table missing from ${names}`);
		assert.ok(!names.includes('ReplicateFalseLocal'), `non-replicated table leaked in ${names}`);
	});

	it('refuses GET_RECORD for the non-replicated table with an error frame, before any structure or record', async () => {
		const local = tables.ReplicateFalseLocal;
		socket.emit('message', encode([GET_RECORD, 7, local.tableId, 'local', 'ReplicateFalseLocal']));
		await settle(socket, 2);
		const frames = socket.sent.slice(1);
		assert.deepEqual(
			frames.map((frame) => frame[0]),
			[GET_RECORD_RESPONSE],
			`only the refusal may be sent, got ${JSON.stringify(frames.map((frame) => frame[0]))}`
		);
		const [, requestId, entry] = frames[0];
		assert.equal(requestId, 7);
		assert.equal(typeof entry?.error, 'string', `expected an error frame, got ${JSON.stringify(entry)}`);
		assert.match(entry.error, /ReplicateFalseLocal/);
		assert.equal(entry.value, undefined);
		assert.ok(!frames.some((frame) => frame[0] === TABLE_FIXED_STRUCTURE));
	});

	it('answers GET_RECORD for a table this node does not have with an error frame instead of silence', async () => {
		socket.emit('message', encode([GET_RECORD, 9, 4242, 'x', 'ReplicateFalseMissing']));
		await settle(socket, 2);
		const [command, requestId, entry] = socket.sent[1];
		assert.equal(command, GET_RECORD_RESPONSE);
		assert.equal(requestId, 9);
		assert.equal(typeof entry?.error, 'string', `expected an error frame, got ${JSON.stringify(entry)}`);
	});

	it('rejects a record request on a closed session instead of sending it into the closed socket', async () => {
		const closed = new FakeSocket();
		const session = replicateOverWS(closed, {}, { replicates: true });
		closed.close(1000);
		const sentBefore = closed.sent.length;
		await assert.rejects(
			session.getRecord({ id: 'k', table: { tableId: 1, tableName: 'SomeTable' } }),
			/closed before the record request was sent/
		);
		assert.equal(closed.sent.length, sentBefore, 'nothing was sent after the close');
	});

	it('refuses cleanly, not with an internal fault, when the connection resolved no database', async () => {
		const orphan = new FakeSocket();
		replicateOverWS(orphan, {}, { replicates: true });
		orphan.emit('message', encode([NODE_NAME, 'peer-a', 'database_that_does_not_exist', [], {}]));
		await settle(orphan, 1);
		orphan.emit('message', encode([GET_RECORD, 11, 99, 'k', 'SomeTable']));
		for (let turn = 0; turn < 60 && !orphan.sent.some((frame) => frame[0] === GET_RECORD_RESPONSE); turn++) {
			await new Promise((resolve) => setImmediate(resolve));
		}
		const response = orphan.sent.find((frame) => frame[0] === GET_RECORD_RESPONSE);
		orphan.close(1000);
		assert.ok(response, 'the peer must be answered rather than left waiting');
		assert.equal(response[1], 11);
		assert.match(response[2].error, /is not available for replication/);
		assert.doesNotMatch(response[2].error, /Cannot read properties|undefined/);
	});

	it('serves GET_RECORD on a retrieval socket using the requested table id', async () => {
		const shared = tables.ReplicateFalseShared;
		const requestedId = shared.tableId + 50;
		socket.emit('message', encode([GET_RECORD, 8, requestedId, 'shared', 'ReplicateFalseShared']));
		await settle(socket, 3);
		assert.equal(socket.sent.find((frame) => frame[0] === TABLE_FIXED_STRUCTURE)?.[2], requestedId);
		const response = socket.sent.find((frame) => frame[0] === GET_RECORD_RESPONSE);
		assert.ok(response, 'the control table must be served');
		assert.equal(response[1], 8);
		assert.equal(response[2].error, undefined);
		assert.ok(response[2].value, 'a record value must be returned');
	});

	it('resolves repeated name-less GET_RECORD requests against the live table', async () => {
		const shared = tables.ReplicateFalseShared;
		socket.emit('message', encode([GET_RECORD, 20, shared.tableId, 'shared', shared.tableName]));
		await settle(socket, 2);
		const start = socket.sent.length;
		socket.emit('message', encode([GET_RECORD, 21, shared.tableId, 'shared']));
		await settle(socket, start + 1);
		const response = socket.sent.find((frame) => frame[0] === GET_RECORD_RESPONSE && frame[1] === 21);
		assert.ok(response);
		assert.equal(response[2].error, undefined);
		assert.ok(response[2].value);

		const replicated = shared.replicate;
		try {
			shared.replicate = false;
			const start = socket.sent.length;
			socket.emit('message', encode([GET_RECORD, 22, shared.tableId, 'shared']));
			await settle(socket, start + 1);
			const refused = socket.sent.find((frame) => frame[0] === GET_RECORD_RESPONSE && frame[1] === 22);
			assert.match(refused?.[2].error, /is not available for replication/);
		} finally {
			shared.replicate = replicated;
		}
	});

	it('announces a usable decoder for every requested table, including an empty dictionary', async () => {
		await loadGQLSchema(`
			type GetRecordOther @table { id: ID @primaryKey payload: String }
			type GetRecordEmpty @table { id: ID @primaryKey }
		`);
		await tables.GetRecordOther.put({ id: 'other', payload: 'another table' });
		const StructonPackr = createStructon(Packr);
		for (const [i, [table, id]] of [
			[tables.ReplicateFalseShared, 'shared'],
			[tables.GetRecordOther, 'other'],
			[tables.GetRecordEmpty, 'missing'],
		].entries()) {
			const start = socket.sent.length;
			socket.emit('message', encode([GET_RECORD, 30 + i, table.tableId, id, table.tableName]));
			await settle(socket, start + 2);
			const frames = socket.sent.slice(start);
			const structure = frames.find((frame) => frame[0] === TABLE_FIXED_STRUCTURE);
			assert.ok(structure, `no decoder for ${table.tableName}`);
			assert.equal(structure[2], table.tableId);
			assert.equal(structure[3], table.tableName);
			const entry = frames.find((frame) => frame[0] === GET_RECORD_RESPONSE)?.[2];
			if (id === 'missing') assert.equal(entry, undefined);
			else {
				assert.equal(entry?.error, undefined);
				if (!table.primaryStore.encoder.isRocksDB) {
					assert.equal(entry.version, table.primaryStore.getEntry(id).version);
				}
				const decoder = new StructonPackr({
					typedStructs: structure[1].typedStructs,
					structures: structure[1].structures,
				});
				const decoded = decoder.decode(entry.value);
				assert.equal(decoded.id, id);
				assert.equal(decoded.payload, (await table.get(id)).payload);
			}
		}
	});

	it('does not reuse a cached class after a named table is dropped', async () => {
		await loadGQLSchema('type GetRecordDropped @table { id: ID @primaryKey payload: String }');
		const table = tables.GetRecordDropped;
		await table.put({ id: 'gone', payload: 'old generation' });
		socket.emit('message', encode([GET_RECORD, 40, table.tableId, 'gone', table.tableName]));
		await settle(socket, 2);
		await table.dropTable();
		const start = socket.sent.length;
		socket.emit('message', encode([GET_RECORD, 41, table.tableId, 'gone']));
		await settle(socket, start + 1);
		const refused = socket.sent.find((frame) => frame[0] === GET_RECORD_RESPONSE && frame[1] === 41);
		assert.match(refused?.[2].error, /is not available for replication/);
	});

	it('re-announces the schema after an in-place attribute change, and only then', async () => {
		await loadGQLSchema('type GetRecordSchema @table { id: ID @primaryKey payload: String }');
		const table = tables.GetRecordSchema;
		const attributes = table.attributes;
		await table.put({ id: 'row', payload: 'value' });
		const request = async (requestId) => {
			const start = socket.sent.length;
			socket.emit('message', encode([GET_RECORD, requestId, table.tableId, 'row', table.tableName]));
			for (let turn = 0; turn < 100 && !socket.sent.some((frame) => frame[1] === requestId); turn++)
				await new Promise((resolve) => setImmediate(resolve));
			const frames = socket.sent.slice(start);
			assert.ok(frames.some((frame) => frame[0] === GET_RECORD_RESPONSE && frame[1] === requestId));
			return frames.find((frame) => frame[0] === TABLE_FIXED_STRUCTURE);
		};
		const names = (structure) => structure[1].attributes.map((attribute) => attribute.name);
		assert.deepEqual(names(await request(60)), ['id', 'payload']);
		assert.equal(await request(61), undefined);
		await loadGQLSchema('type GetRecordSchema @table { id: ID @primaryKey payload: String added: String }');
		assert.equal(tables.GetRecordSchema, table);
		assert.equal(table.attributes, attributes);
		assert.deepEqual(names(await request(62)), ['id', 'payload', 'added']);
		assert.equal(await request(63), undefined);
	});

	for (const randomAccessFields of [false, true]) {
		it(`refreshes growing dictionaries and suppresses redundant announcements (typed: ${randomAccessFields})`, async () => {
			const name = `GetRecordGrowing${randomAccessFields}`;
			await loadGQLSchema(`type ${name} @table(randomAccessFields: ${randomAccessFields}) { id: ID @primaryKey }`);
			const table = tables[name];
			const StructonPackr = createStructon(Packr);
			let decoder;
			for (const [i, value] of [
				{ id: 'first', payload: 'simple' },
				{ id: 'second', payload: 'larger', extra: { nested: ['value', 42, false] } },
			].entries()) {
				await table.put(value);
				const start = socket.sent.length;
				socket.emit('message', encode([GET_RECORD, 50 + i, table.tableId, value.id, table.tableName]));
				await settle(socket, start + 2);
				const frames = socket.sent.slice(start);
				const structure = frames.find((frame) => frame[0] === TABLE_FIXED_STRUCTURE);
				assert.ok(structure, `no updated decoder for ${value.id}`);
				decoder = new StructonPackr(structure[1]);
				assert.deepEqual(decoder.decode(frames.find((frame) => frame[0] === GET_RECORD_RESPONSE)[2].value), value);
			}
			for (const [i, id] of ['second', 'missing'].entries()) {
				const start = socket.sent.length;
				socket.emit('message', encode([GET_RECORD, 52 + i, table.tableId, id, table.tableName]));
				await settle(socket, start + 1);
				const frames = socket.sent.slice(start);
				assert.deepEqual(
					frames.map((frame) => frame[0]),
					[GET_RECORD_RESPONSE]
				);
				if (id === 'missing') assert.equal(frames[0][2], undefined);
				else assert.equal(decoder.decode(frames[0][2].value).extra.nested[1], 42);
			}
		});
	}

	it('a donor answers a repair request naming another copy by version and origin alone, streaming no bytes (harper#2134)', async () => {
		const table = tables.ReplicateFalseBlobs;
		const stored = table.primaryStore.getEntry('blob');
		const ask = async (requestId, expectation, awaitChunks = false) => {
			const start = socket.sent.length;
			socket.emit('message', encode([GET_RECORD, requestId, table.tableId, 'blob', table.tableName, expectation]));
			await settle(socket, start + 1);
			for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
			// Chunks follow file reads, which a slow runner may not finish within a fixed number of turns
			const deadline = Date.now() + 5_000;
			while (awaitChunks && Date.now() < deadline && !socket.sent.slice(start).some((frame) => frame[0] === BLOB_CHUNK))
				await new Promise((resolve) => setTimeout(resolve, 10));
			const frames = socket.sent.slice(start);
			return {
				answer: frames.find((frame) => frame[0] === GET_RECORD_RESPONSE)?.[2],
				chunks: frames.filter((frame) => frame[0] === BLOB_CHUNK).length,
			};
		};
		const other = await ask(71, { version: stored.version - 1 });
		assert.equal(other.answer.version, stored.version);
		assert.ok(other.answer.originNode, 'the copy is named so the requester can classify it');
		assert.equal(other.answer.value, undefined);
		assert.equal(other.chunks, 0, 'no byte of a copy the requester cannot use is sent');
		const named = await ask(72, { version: stored.version, originNode: other.answer.originNode }, true);
		assert.ok(named.answer.value, 'the named copy is answered in full');
		assert.ok(named.chunks > 0, 'and its blob is streamed');
	});

	it("asks under this node's own table id for blob repair before receiving a usable subscription decoder", async () => {
		const table = tables.ReplicateFalseShared;
		const unknown = session.getRecord({ table, id: 'shared', entry: {}, blobRepairOnly: true });
		const earlyRequest = socket.sent.find((frame) => frame[0] === GET_RECORD);
		assert.ok(earlyRequest, 'the repair request must go out');
		assert.equal(earlyRequest[2], table.tableId);
		assert.equal(earlyRequest[4], table.tableName);
		socket.emit(
			'message',
			encode([GET_RECORD_RESPONSE, earlyRequest[1], { error: 'is not available for replication' }])
		);
		await assert.rejects(unknown, /is not available for replication/);
	});

	it("refuses a repair request locally when this node's table id already names another structure on the socket (harper#2134)", async () => {
		const table = tables.ReplicateFalseBlobs;
		socket.emit('message', structureFrame(tables.ReplicateFalseShared, table.tableId));
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		const sentBefore = socket.sent.filter((frame) => frame[0] === GET_RECORD).length;
		await assert.rejects(
			session.getRecord({ table, id: 'blob', entry: {}, blobRepairOnly: true }),
			/already names another structure/
		);
		assert.equal(socket.sent.filter((frame) => frame[0] === GET_RECORD).length, sentBefore, 'nothing may go out');
	});

	it('resolves a repair-only answer to false, streaming nothing, when it does not tie with the stored row (harper#2134)', async () => {
		const table = tables.ReplicateFalseBlobs;
		socket.emit('message', structureFrame(table, 22));
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		const stored = table.primaryStore.getEntry('blob');
		const pending = session.getRecord({
			table,
			id: 'blob',
			blobRepairOnly: true,
			entry: stored,
			repairTarget: stored.value.payload,
		});
		const request = socket.sent.filter((frame) => frame[0] === GET_RECORD).at(-1);
		const value = Buffer.from(encodeCopyRecordValue(table.primaryStore, stored.value, () => {}));
		socket.emit(
			'message',
			encode([GET_RECORD_RESPONSE, request[1], { value, version: stored.version + 1, originNode: 'peer-a' }])
		);
		assert.equal(await pending, false);
		const after = table.primaryStore.getEntry('blob');
		assert.equal(after.version, stored.version, 'the stored row is untouched');
		assert.equal(getFileId(after.value.payload), getFileId(stored.value.payload));
		assert.deepEqual(Buffer.from(await after.value.payload.bytes()), BLOB_BYTES, 'and so are its bytes');
	});

	it("resolves a tied repair-only answer to 'superseded' when the stored row no longer references the target (harper#2134)", async () => {
		const table = tables.ReplicateFalseBlobs;
		socket.emit('message', structureFrame(table, 25));
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		const stored = table.primaryStore.getEntry('blob');
		const pending = session.getRecord({ table, id: 'blob', blobRepairOnly: true, entry: stored, repairTarget: {} });
		const request = socket.sent.filter((frame) => frame[0] === GET_RECORD).at(-1);
		const value = Buffer.from(encodeCopyRecordValue(table.primaryStore, stored.value, () => {}));
		socket.emit(
			'message',
			encode([GET_RECORD_RESPONSE, request[1], { value, version: stored.version, originNode: getThisNodeName() }])
		);
		assert.equal(await pending, 'superseded');
	});

	it("resolves a repair-only answer to 'behind' when the donor's version is older than the stored row (harper#2134)", async () => {
		const table = tables.ReplicateFalseBlobs;
		socket.emit('message', structureFrame(table, 23));
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		const stored = table.primaryStore.getEntry('blob');
		const pending = session.getRecord({
			table,
			id: 'blob',
			blobRepairOnly: true,
			entry: stored,
			repairTarget: stored.value.payload,
		});
		const request = socket.sent.filter((frame) => frame[0] === GET_RECORD).at(-1);
		const value = Buffer.from(encodeCopyRecordValue(table.primaryStore, stored.value, () => {}));
		socket.emit(
			'message',
			encode([GET_RECORD_RESPONSE, request[1], { value, version: stored.version - 1, originNode: 'peer-a' }])
		);
		assert.equal(await pending, 'behind');
	});

	it("resolves 'behind' when the stored row moved to a newer version that still references the target (harper#2134)", async () => {
		const table = tables.ReplicateFalseBlobs;
		socket.emit('message', structureFrame(table, 27));
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		const stored = table.primaryStore.getEntry('blob');
		// the requester names an older version of the row; the stored row still references the same file
		const asked = { ...stored, version: stored.version - 1 };
		const pending = session.getRecord({
			table,
			id: 'blob',
			blobRepairOnly: true,
			entry: asked,
			repairTarget: stored.value.payload,
		});
		const request = socket.sent.filter((frame) => frame[0] === GET_RECORD).at(-1);
		const value = Buffer.from(encodeCopyRecordValue(table.primaryStore, stored.value, () => {}));
		socket.emit(
			'message',
			encode([GET_RECORD_RESPONSE, request[1], { value, version: asked.version, originNode: 'peer-a' }])
		);
		assert.equal(await pending, 'behind');
	});

	it('streams a tied repair answer into the damaged file the stored row already references, and the row reads its bytes again (harper#2134)', async () => {
		const table = tables.ReplicateFalseBlobs;
		const healBytes = Buffer.alloc(16384, 9);
		await table.put({ id: 'heal', payload: createBlob(healBytes) });
		socket.emit('message', structureFrame(table, 29));
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		const stored = table.primaryStore.getEntry('heal');
		const target = stored.value.payload;
		const fileId = getFileId(target);
		await target.bytes();
		unlinkSync(getFilePathForBlob(target));
		assert.equal(await blobFileMissingOrIncompleteAsync(target), true, 'premise: the stored file is gone');
		const pending = session.getRecord({
			table,
			id: 'heal',
			blobRepairOnly: true,
			entry: stored,
			repairTarget: target,
			timeoutMs: 5_000,
		});
		const request = socket.sent.filter((frame) => frame[0] === GET_RECORD).at(-1);
		assert.deepEqual(
			request[5],
			{ version: stored.version, originNode: getThisNodeName() },
			'the request names the copy'
		);
		const announced = [];
		const value = Buffer.from(encodeCopyRecordValue(table.primaryStore, stored.value, (blob) => announced.push(blob)));
		assert.equal(getFileId(announced[0]), fileId, 'premise: the answer carries the blob under the stored fileId');
		socket.emit(
			'message',
			encode([GET_RECORD_RESPONSE, request[1], { value, version: stored.version, originNode: getThisNodeName() }])
		);
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		assert.equal(socket.closes.length, 0, 'the answer is handled without closing the link');
		const chunk = (finished, body) => encode([BLOB_CHUNK, { fileId, size: healBytes.length, finished }, body]);
		socket.emit('message', chunk(false, healBytes.subarray(0, 4096)));
		socket.emit('message', chunk(true, healBytes.subarray(4096)));
		const answer = await pending;
		assert.ok(answer?.repairSettled, 'a tied answer hands back the in-place transfer');
		await answer.repairSettled;
		assert.equal(await isBlobComplete(target), true);
		const after = table.primaryStore.getEntry('heal');
		assert.equal(after.version, stored.version, 'the record is never rewritten');
		assert.equal(getFileId(after.value.payload), fileId, 'the bytes land in the file the row already references');
		assert.deepEqual(Buffer.from(await after.value.payload.bytes()), healBytes);
		assert.equal(socket.closes.length, 0);
	});

	for (const leadingChunk of [false, true])
		it(`rejects the repair request, keeping the donor link up, when setting up the in-place receive throws${leadingChunk ? ' after its first chunk' : ''} (harper#2134)`, async () => {
			await repairSetupFault(leadingChunk);
		});

	async function repairSetupFault(leadingChunk) {
		const table = tables.ReplicateFalseBlobs;
		const id = leadingChunk ? 'throws-chunked' : 'throws';
		const bytes = Buffer.alloc(16384, 3);
		await table.put({ id, payload: createBlob(bytes) });
		socket.emit('message', structureFrame(table, leadingChunk ? 32 : 30));
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		const stored = table.primaryStore.getEntry(id);
		const target = stored.value.payload;
		const fileId = getFileId(target);
		const store = table.primaryStore.rootStore ?? table.primaryStore;
		const chunk = (finished, body) => encode([BLOB_CHUNK, { fileId, size: bytes.length, finished }, body]);
		const value = Buffer.from(encodeCopyRecordValue(table.primaryStore, stored.value, () => {}));
		Object.defineProperty(target, 'size', {
			get() {
				throw new Error('setup fault');
			},
		});
		const pending = session.getRecord({
			table,
			id,
			blobRepairOnly: true,
			entry: stored,
			repairTarget: target,
			timeoutMs: 5_000,
		});
		const request = socket.sent.filter((frame) => frame[0] === GET_RECORD).at(-1);
		if (leadingChunk) {
			socket.emit('message', chunk(false, bytes.subarray(0, 4096)));
			for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
			assert.equal(isBlobReceiveInFlight(fileId, store), true, 'premise: the first chunk opens the transfer');
		}
		socket.emit(
			'message',
			encode([GET_RECORD_RESPONSE, request[1], { value, version: stored.version, originNode: getThisNodeName() }])
		);
		await assert.rejects(pending, /setup fault/);
		assert.equal(socket.closes.length, 0, 'the donor link stays up');
		assert.equal(isBlobReceiveInFlight(fileId, store), false, 'and the failed transfer is released');
		socket.emit('message', chunk(false, bytes.subarray(leadingChunk ? 4096 : 0, 8192)));
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		assert.equal(isBlobReceiveInFlight(fileId, store), false, "the donor's trailing chunks do not reopen it");
		socket.emit('message', chunk(true, bytes.subarray(8192)));
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		assert.equal(isBlobReceiveInFlight(fileId, store), false);
		assert.equal(socket.closes.length, 0);
	}

	it('resolves a tied repair answer that carries no row to false without disturbing the socket (harper#2134)', async () => {
		const table = tables.ReplicateFalseBlobs;
		socket.emit('message', structureFrame(table, 28));
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		const stored = table.primaryStore.getEntry('blob');
		const pending = session.getRecord({
			table,
			id: 'blob',
			blobRepairOnly: true,
			entry: stored,
			repairTarget: stored.value.payload,
		});
		const request = socket.sent.filter((frame) => frame[0] === GET_RECORD).at(-1);
		socket.emit(
			'message',
			encode([GET_RECORD_RESPONSE, request[1], { version: stored.version, originNode: getThisNodeName() }])
		);
		assert.equal(await pending, false);
		assert.equal(socket.closes.length, 0);
	});

	it("resolves 'superseded' when the stored row no longer references the target, whatever version the donor holds (harper#2134)", async () => {
		const table = tables.ReplicateFalseBlobs;
		socket.emit('message', structureFrame(table, 26));
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		const stored = table.primaryStore.getEntry('blob');
		const pending = session.getRecord({
			table,
			id: 'blob',
			blobRepairOnly: true,
			entry: stored,
			repairTarget: {},
		});
		const request = socket.sent.filter((frame) => frame[0] === GET_RECORD).at(-1);
		const value = Buffer.from(encodeCopyRecordValue(table.primaryStore, stored.value, () => {}));
		socket.emit(
			'message',
			encode([GET_RECORD_RESPONSE, request[1], { value, version: stored.version + 1, originNode: 'peer-a' }])
		);
		assert.equal(await pending, 'superseded');
	});

	it('a record request with a timeout rejects when no answer comes, and a late answer is ignored (harper#2134)', async () => {
		const table = tables.ReplicateFalseShared;
		const pending = session.getRecord({ table, id: 'shared', blobRepairOnly: true, entry: {}, timeoutMs: 20 });
		const request = socket.sent.filter((frame) => frame[0] === GET_RECORD).at(-1);
		await assert.rejects(pending, /No answer from peer-a for record shared within 20ms/);
		socket.emit('message', encode([GET_RECORD_RESPONSE, request[1], { error: 'late' }]));
		await settle(socket, socket.sent.length + 1);
		assert.equal(socket.closes.length, 0, 'a late answer to an expired request must not disturb the socket');
	});

	it("a late answer's blobs, announced ahead of it, are discarded rather than buffered until the sweep (harper#2134)", async () => {
		const table = tables.ReplicateFalseBlobs;
		const turns = async () => {
			for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		};
		socket.emit('message', structureFrame(table, 24));
		await turns();
		const stored = table.primaryStore.getEntry('blob');
		// a record answer carries the stored value as the sender's copy-row encode does, its blobs keyed by fileId alone
		const announced = [];
		const value = Buffer.from(encodeCopyRecordValue(table.primaryStore, stored.value, (blob) => announced.push(blob)));
		const fileId = getFileId(announced[0]);
		assert.ok(fileId, 'premise: the wire value carries a file-backed blob');
		const store = table.primaryStore.rootStore ?? table.primaryStore;
		const pending = session.getRecord({
			table,
			id: 'blob',
			blobRepairOnly: true,
			entry: stored,
			repairTarget: {},
			timeoutMs: 20,
		});
		const request = socket.sent.filter((frame) => frame[0] === GET_RECORD).at(-1);
		await assert.rejects(pending, /within 20ms/);
		const chunk = (finished, body) => encode([BLOB_CHUNK, { fileId, size: BLOB_BYTES.length, finished }, body]);
		socket.emit('message', chunk(false, BLOB_BYTES.subarray(0, 4096)));
		await turns();
		assert.equal(isBlobReceiveInFlight(fileId, store), true, 'the first chunk opens a transfer');
		socket.emit(
			'message',
			encode([GET_RECORD_RESPONSE, request[1], { value, version: stored.version, originNode: 'peer-a' }])
		);
		await turns();
		socket.emit('message', chunk(true, BLOB_BYTES.subarray(4096)));
		await turns();
		assert.equal(
			isBlobReceiveInFlight(fileId, store),
			false,
			'the final chunk retires the transfer instead of leaving it buffered until the sweep'
		);
		assert.equal(socket.closes.length, 0);
	});

	it("uses the subscription's remote table id for blob repair and always sends the name", async () => {
		const table = tables.ReplicateFalseShared;
		const remoteId = table.tableId + 100;
		socket.emit('message', structureFrame(table, remoteId));
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		for (let i = 0; i < 2; i++) {
			const pending = session.getRecord({ table, id: 'shared', entry: {}, blobRepairOnly: true });
			const outcome = pending.then(
				(entry) => ({ entry }),
				(error) => ({ error })
			);
			const message = socket.sent.at(-1);
			socket.emit(
				'message',
				encode([
					GET_RECORD_RESPONSE,
					message[1],
					{ value: table.primaryStore.encoder.encode({ id: 'shared', payload: 'travels' }) },
				])
			);
			const result = await outcome;
			assert.equal(message[0], GET_RECORD);
			assert.equal(message[2], remoteId);
			assert.equal(message[4], table.tableName);
			assert.equal(result.error, undefined);
			assert.equal(result.entry.value.payload, 'travels');
		}
	});
});

describe('replicate: false on the full copy (harper-pro#883)', function () {
	this.timeout(30_000);
	let socket;

	before(async () => {
		// Registers the database's replication subscription on this thread, as `start()` does per table.
		setReplicator('data', tables.ReplicateFalseShared, {});
		for (let turn = 0; turn < 100 && databaseSubscriptions.get('data')?.then; turn++) {
			await new Promise((resolve) => setImmediate(resolve));
		}
		assert.ok(databaseSubscriptions.get('data')?.auditStore, 'the data subscription must resolve in-process');
		assert.equal(tables.ReplicateFalseLocal.replicate, false);
	});

	afterEach(() => {
		socket?.close(1000);
	});

	it('copies only replicated tables and keeps GET_RECORD in the subscription decoder namespace', async () => {
		socket = new FakeSocket();
		replicateOverWS(socket, {}, { replicates: true });
		// Without a capability bag the sender reads this peer as v4 and waits on a legacy baseline
		// answer no fake socket gives, so the copy never starts.
		socket.emit('message', encode([NODE_NAME, 'peer-a', 'data', [], buildLocalCapabilities(90_000, false, true)]));
		await settle(socket, 1);
		// A peer that declared no table excludes nothing, so the source's own gate is the only filter.
		socket.emit(
			'message',
			encode([SUBSCRIPTION_REQUEST, [{ name: 'peer-a', startTime: 0, tables: [], replicateByDefault: true }], []])
		);
		const deadline = Date.now() + 20_000;
		while (!socket.sent.some((frame) => frame[0] === COPY_COMPLETE) && Date.now() < deadline && !socket.closes.length) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		const commands = socket.sent.map((frame) => frame[0]);
		assert.ok(commands.includes(COPY_START), `no COPY_START in ${JSON.stringify(commands)}`);
		assert.ok(commands.includes(COPY_COMPLETE), `no COPY_COMPLETE in ${JSON.stringify(commands)}`);
		const announced = socket.sent.filter((frame) => frame[0] === TABLE_FIXED_STRUCTURE).map((frame) => frame[3]);
		assert.ok(announced.includes('ReplicateFalseShared'), `control table not copied: ${announced}`);
		assert.ok(!announced.includes('ReplicateFalseLocal'), `non-replicated table copied: ${announced}`);
		assert.equal(socket.sent.filter((frame) => frame[0] === BLOB_CHUNK).length, 0, 'no blob may be streamed');
		assert.ok(
			socket.sent.some((frame) => frame.recordFrame > 8),
			'the control table row must be on the wire'
		);
		const table = tables.ReplicateFalseShared;
		let start = socket.sent.length;
		socket.emit('message', encode([GET_RECORD, 70, table.tableId + 100, 'shared', table.tableName]));
		await settle(socket, start + 1);
		const refused = socket.sent.slice(start);
		assert.deepEqual(
			refused.map((frame) => frame[0]),
			[GET_RECORD_RESPONSE]
		);
		assert.match(refused[0][2].error, /is not available for replication/);

		start = socket.sent.length;
		socket.emit('message', encode([GET_RECORD, 71, table.tableId, 'shared', table.tableName]));
		await settle(socket, start + 2);
		assert.ok(socket.sent.slice(start).find((frame) => frame[0] === GET_RECORD_RESPONSE)?.[2].value);
	});
});

// One replicated transaction as a pre-#883 sender frames it: the origin log key, one put entry (its
// leading local-time float stripped, as the sender does), and the end-of-transaction sequence update.
function oldSenderFrame(table, tableId, record, options = {}) {
	const frame = new FrameWriter();
	const txnLogKey = Date.now();
	frame.writeFloat64(txnLogKey);
	const entry = Buffer.from(
		createAuditEntry({
			type: 'put',
			tableId,
			recordId: record.id,
			version: txnLogKey,
			previousVersion: null,
			nodeId: 0,
			extendedType: options.extendedType,
			encodedRecord: options.encodedRecord ?? Buffer.from(table.primaryStore.encoder.encode(record)),
		})
	);
	const start = entry[0] === 66 ? 8 : 0;
	frame.writeInt(entry.length - start);
	frame.writeBytes(entry, start);
	frame.writeInt(9);
	frame.writeInt(REMOTE_SEQUENCE_UPDATE);
	frame.writeFloat64(txnLogKey);
	return Buffer.from(frame.encodingBuffer.subarray(frame.encodingStart, frame.position));
}

function structureFrame(table, tableId) {
	const encoder = table.primaryStore.encoder;
	return encode([
		TABLE_FIXED_STRUCTURE,
		{
			typedStructs: encoder.typedStructs,
			structures: encoder.structures,
			attributes: table.attributes,
			schemaDefined: true,
		},
		tableId,
		table.tableName,
	]);
}

async function waitForRecord(table, id) {
	for (let turn = 0; turn < 200; turn++) {
		const record = await table.get(id);
		if (record) return record;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return undefined;
}

describe('replicate: false on the receive path (harper-pro#883)', function () {
	this.timeout(30_000);
	let socket;

	before(async () => {
		setReplicator('data', tables.ReplicateFalseShared, {});
		for (let turn = 0; turn < 100 && databaseSubscriptions.get('data')?.then; turn++) {
			await new Promise((resolve) => setImmediate(resolve));
		}
		assert.ok(databaseSubscriptions.get('data')?.auditStore, 'the data subscription must resolve in-process');
	});

	afterEach(() => {
		socket?.close(1000);
	});

	it('announces a backfill gap for a blob its source cannot send, once the record has been stored (harper#2134)', async () => {
		const table = tables.ReplicateFalseBlobs;
		await table.put({ id: 'gap-donor', payload: createBlob(BLOB_BYTES) });
		const donorRow = table.primaryStore.getEntry('gap-donor');
		const announcedBlobs = [];
		const encodedRecord = Buffer.from(
			encodeCopyRecordValue(table.primaryStore, donorRow.value, (blob) => announcedBlobs.push(blob))
		);
		const fileId = getFileId(announcedBlobs[0]);
		assert.ok(fileId, 'premise: the record carries a file-backed blob');
		const gaps = [];
		const stop = onBlobGapAnnounced((gap) => {
			if (gap.id === 'gap-row') gaps.push({ ...gap, stored: !!table.primaryStore.getEntry(gap.id) });
		});
		try {
			socket = new FakeSocket();
			replicateOverWS(socket, {}, { replicates: true });
			socket.emit('message', encode([NODE_NAME, 'peer-a', 'data', [], buildLocalCapabilities(90_000, false, true)]));
			await settle(socket, 1);
			socket.emit('message', encode([NODE_NAME_TO_ID_MAP, { 'peer-a': 0 }, ['peer-a']]));
			socket.emit('message', structureFrame(table, 41));
			// the source reports the blob gone, ahead of the record that references it
			socket.emit(
				'message',
				encode([BLOB_CHUNK, { fileId, finished: true, error: 'gone at source', errorCode: 'ENOENT' }, Buffer.alloc(0)])
			);
			socket.emit('message', oldSenderFrame(table, 41, { id: 'gap-row' }, { encodedRecord, extendedType: HAS_BLOBS }));
			for (let turn = 0; turn < 200 && !gaps.length; turn++) await new Promise((resolve) => setTimeout(resolve, 10));
			assert.equal(gaps.length, 1, 'one gap is announced for this record');
			assert.equal(gaps[0].table, table.tableName);
			assert.equal(gaps[0].id, 'gap-row');
			assert.equal(gaps[0].sourceNode, 'peer-a');
			assert.equal(gaps[0].stored, true, 'the gap is announced only once the record is stored');
			assert.deepEqual(socket.closes, []);
		} finally {
			stop();
		}
	});

	it('announces no gap for a record the receiver never stores, even when its blob is gone at the source (harper#2134)', async () => {
		const local = tables.ReplicateFalseLocal;
		await local.put({ id: 'skipped-donor', payload: BLOB_PAYLOAD });
		const donorRow = local.primaryStore.getEntry('skipped-donor');
		const announcedBlobs = [];
		const encodedRecord = Buffer.from(
			encodeCopyRecordValue(local.primaryStore, donorRow.value, (blob) => announcedBlobs.push(blob))
		);
		const fileId = getFileId(announcedBlobs[0]);
		assert.ok(fileId, 'premise: the record carries a file-backed blob');
		const gaps = [];
		const stop = onBlobGapAnnounced((gap) => {
			if (gap.id === 'skipped-row') gaps.push(gap);
		});
		try {
			socket = new FakeSocket();
			replicateOverWS(socket, {}, { replicates: true });
			socket.emit('message', encode([NODE_NAME, 'peer-a', 'data', [], buildLocalCapabilities(90_000, false, true)]));
			await settle(socket, 1);
			socket.emit('message', encode([NODE_NAME_TO_ID_MAP, { 'peer-a': 0 }, ['peer-a']]));
			socket.emit('message', structureFrame(local, 42));
			socket.emit(
				'message',
				encode([BLOB_CHUNK, { fileId, finished: true, error: 'gone at source', errorCode: 'ENOENT' }, Buffer.alloc(0)])
			);
			// replicate: false here, so the record is dropped before it is applied
			socket.emit(
				'message',
				oldSenderFrame(local, 42, { id: 'skipped-row' }, { encodedRecord, extendedType: HAS_BLOBS })
			);
			for (let turn = 0; turn < 60; turn++) await new Promise((resolve) => setTimeout(resolve, 10));
			assert.ok(!(await local.get('skipped-row')), 'premise: the record is not stored');
			assert.deepEqual(gaps, [], 'no gap is announced for a record that was never stored');
			assert.deepEqual(socket.closes, []);
		} finally {
			stop();
		}
	});

	it('announces no gap for a stored-table record whose write transaction fails after its blob gap is recorded (harper#2134)', async () => {
		const table = tables.ReplicateFalseBlobs;
		await table.put({ id: 'failed-donor', payload: createBlob(BLOB_BYTES) });
		const donorRow = table.primaryStore.getEntry('failed-donor');
		const announcedBlobs = [];
		const encodedRecord = Buffer.from(
			encodeCopyRecordValue(table.primaryStore, donorRow.value, (blob) => announcedBlobs.push(blob))
		);
		const fileId = getFileId(announcedBlobs[0]);
		assert.ok(fileId, 'premise: the record carries a file-backed blob');
		const gaps = [];
		const stop = onBlobGapAnnounced((gap) => {
			if (gap.id === 'failed-row') gaps.push(gap);
		});
		// Fail this frame's write transaction: core never sees the record or its end_txn, and the frame's
		// onFailure runs as core runs it when a commit fails.
		const subscription = databaseSubscriptions.get('data');
		const send = subscription.send;
		let failing = false;
		let failed = 0;
		subscription.send = function (event) {
			if (event?.id === 'failed-row') {
				failing = true;
				return true;
			}
			// the frame's own end_txn reports failure with (error, position, afterCommit); a sequence update's does not
			if (failing && event?.type === 'end_txn' && event.onFailure?.length === 3) {
				failing = false;
				failed++;
				// core commits frames in order, so a frame's failure is reported before any later frame's commit;
				// the blob's gap settles afterwards, once its save has failed
				queueMicrotask(() => event.onFailure?.(new Error('forced commit failure'), event.localTime, false));
				return true;
			}
			return send.apply(this, arguments);
		};
		try {
			socket = new FakeSocket();
			replicateOverWS(socket, {}, { replicates: true });
			socket.emit('message', encode([NODE_NAME, 'peer-a', 'data', [], buildLocalCapabilities(90_000, false, true)]));
			await settle(socket, 1);
			socket.emit('message', encode([NODE_NAME_TO_ID_MAP, { 'peer-a': 0 }, ['peer-a']]));
			socket.emit('message', structureFrame(table, 43));
			socket.emit(
				'message',
				encode([BLOB_CHUNK, { fileId, finished: true, error: 'gone at source', errorCode: 'ENOENT' }, Buffer.alloc(0)])
			);
			socket.emit(
				'message',
				oldSenderFrame(table, 43, { id: 'failed-row' }, { encodedRecord, extendedType: HAS_BLOBS })
			);
			for (let turn = 0; turn < 60; turn++) await new Promise((resolve) => setTimeout(resolve, 10));
			assert.equal(failed, 1, 'premise: the frame carrying the record failed');
			assert.deepEqual(gaps, [], 'no gap is announced for a record whose transaction failed');
			// a failed frame closes the link to replay it (replication.failedFrameReplays), so no later frame commits on
			// this connection; the skip path, where one does, is covered by createFrameGapGate's own tests
			assert.ok(socket.closes.length > 0, 'the failed frame closes the link so it is replayed');
		} finally {
			subscription.send = send;
			stop();
		}
	});

	it("drops a pre-fix sender's row for a table this node declares replicate: false, and applies the replicated one", async () => {
		const local = tables.ReplicateFalseLocal;
		const shared = tables.ReplicateFalseShared;
		socket = new FakeSocket();
		replicateOverWS(socket, {}, { replicates: true });
		socket.emit('message', encode([NODE_NAME, 'peer-a', 'data', [], buildLocalCapabilities(90_000, false, true)]));
		await settle(socket, 1);
		socket.emit('message', encode([NODE_NAME_TO_ID_MAP, { 'peer-a': 0 }, ['peer-a']]));
		socket.emit('message', structureFrame(local, 21));
		socket.emit('message', structureFrame(shared, 22));
		socket.emit('message', oldSenderFrame(local, 21, { id: 'from-old-sender', payload: 'must not land' }));
		socket.emit('message', oldSenderFrame(shared, 22, { id: 'from-old-sender', payload: 'lands' }));
		const applied = await waitForRecord(shared, 'from-old-sender');
		assert.equal(applied?.payload, 'lands', 'the replicated table must still apply the same sender frames');
		assert.ok(!(await local.get('from-old-sender')), 'the local table must not apply a peer row');
		assert.deepEqual(socket.closes, [], 'the drop must not close the connection');
	});

	it('drops a blob-carrying row for the local table without leaving its announced stream in flight', async () => {
		const local = tables.ReplicateFalseLocal;
		// Real stored bytes: the blob references inside them are what the drop path enumerates in order
		// to retire the streams a sender announces ahead of the record.
		await local.put({ id: 'blob-donor', payload: BLOB_PAYLOAD });
		const donor = local.primaryStore.getEntry('blob-donor');
		assert.ok(donor.metadataFlags & HAS_BLOBS, 'premise: the donor row is blob-carrying');
		// The sender's own copy-row encode, so the blob references travel exactly as they do in production.
		const announced = [];
		const encodedRecord = Buffer.from(
			encodeCopyRecordValue(local.primaryStore, donor.value, (blob) => announced.push(blob))
		);
		assert.ok(announced.length > 0, 'premise: encoding the donor row surfaces its blob reference');

		socket = new FakeSocket();
		replicateOverWS(socket, {}, { replicates: true });
		socket.emit('message', encode([NODE_NAME, 'peer-a', 'data', [], buildLocalCapabilities(90_000, false, true)]));
		await settle(socket, 1);
		socket.emit('message', encode([NODE_NAME_TO_ID_MAP, { 'peer-a': 0 }, ['peer-a']]));
		socket.emit('message', structureFrame(local, 31));
		socket.emit(
			'message',
			oldSenderFrame(local, 31, { id: 'blob-from-old-sender' }, { encodedRecord, extendedType: HAS_BLOBS })
		);
		for (let turn = 0; turn < 60; turn++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.ok(!(await local.get('blob-from-old-sender')), 'a blob-carrying peer row must not land either');
		assert.deepEqual(socket.closes, [], 'enumerating the dropped record blobs must not close the connection');
	});
});
