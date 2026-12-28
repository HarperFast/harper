/** Drives replicateOverWS over a fake socket: an unclaimed blob is released after two settled record frames (#659). */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { decode, encode } from 'msgpackr';
import { get as getEnv, setHdbBasePath, setProperty } from '#src/utility/environment/environmentManager';
import { loadGQLSchema } from '#src/resources/graphql';
import { databases, table } from '#src/resources/databases';
import { HAS_BLOBS, createAuditEntry } from '#src/resources/auditStore';
import {
	blockBlobSavesForRestore,
	getBlobHoldStateForTesting,
	getBlobPathsForDatabaseName,
	getFileId,
	getFilePathForBlob,
	isBlobReceiveInFlight,
	resumeBlobSavesForRestore,
	setDeletionDelay,
} from '#src/resources/blob';
import { FrameWriter } from '#src/pro/replication/frameWriter';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import {
	databaseSubscriptions,
	encodeCopyRecordValue,
	encodeWithCopyBlobTransferTags,
	replicateOverWS,
} from '#src/pro/replication/replicationConnection';
import { setReplicator } from '#src/pro/replication/replicator';

// an import would load a second copy beside the one Harper requires
const { Transaction: RocksTransaction } = createRequire(import.meta.url)('@harperfast/rocksdb-js');

const NODE_NAME = 140;
const NODE_NAME_TO_ID_MAP = 141;
const TABLE_FIXED_STRUCTURE = 132;
const GET_RECORD = 133;
const GET_RECORD_RESPONSE = 134;
const SUBSCRIPTION_REQUEST = 129;
const BLOB_CHUNK = 146;
const LIVE_BLOB_REUSE_FRAME = 156;
const LIVE_BLOB_REUSE_RESULT = 157;
const REMOTE_SEQUENCE_UPDATE = 11;
const COPY_START = 148;
const PEER = 'orphan-blob-peer';

class FakeSocket extends EventEmitter {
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
	const end = Date.now() + 5000;
	while (!predicate()) {
		assert.ok(Date.now() < end, `timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function recordFrame(Table, recordId, version, { tableId = Table.tableId, encodedRecord, extendedType } = {}) {
	const frame = new FrameWriter();
	frame.writeFloat64(version);
	const entry = Buffer.from(
		createAuditEntry({
			type: 'put',
			tableId,
			recordId,
			version,
			previousVersion: null,
			nodeId: 0,
			extendedType,
			encodedRecord: encodedRecord ?? Buffer.from(Table.primaryStore.encoder.encode({ id: recordId, body: 'row' })),
		})
	);
	const start = entry[0] === 66 ? 8 : 0;
	frame.writeInt(entry.length - start);
	frame.writeBytes(entry, start);
	frame.writeInt(9);
	frame.writeInt(REMOTE_SEQUENCE_UPDATE);
	frame.writeFloat64(version);
	return Buffer.from(frame.encodingBuffer.subarray(frame.encodingStart, frame.position));
}

describe('orphaned blob receive streams (harper-pro#659)', function () {
	this.timeout(15_000);
	const sockets = [];
	before(() => setHdbBasePath(process.env.STORAGE_PATH));
	afterEach(() => {
		while (sockets.length) sockets.pop().close();
	});

	async function connectRows(database, capabilities) {
		const Rows = table({
			database,
			table: 'Rows',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'body' }],
		});
		setReplicator(database, Rows, {});
		await until(() => databaseSubscriptions.get(database)?.auditStore, 'the subscription');

		const socket = new FakeSocket();
		sockets.push(socket);
		replicateOverWS(socket, {}, { name: PEER, replicates: true });
		socket.emit('message', encode([NODE_NAME, PEER, database, [], capabilities]));
		await until(() => socket.sent.some((frame) => frame[0] === NODE_NAME) || socket.closes.length, 'the handshake');
		assert.deepEqual(socket.closes, []);
		socket.emit('message', encode([NODE_NAME_TO_ID_MAP, { [PEER]: 0 }, [PEER]]));
		const encoder = Rows.primaryStore.encoder;
		socket.emit(
			'message',
			encode([
				TABLE_FIXED_STRUCTURE,
				{
					structures: encoder.structures,
					typedStructs: encoder.typedStructs,
					attributes: Rows.attributes,
					schemaDefined: true,
				},
				Rows.tableId,
				Rows.tableName,
			])
		);
		// Inbound frames are handled one at a time, so the answer to a record request proves every frame
		// before it has settled.
		const barrier = async (requestId) => {
			socket.emit('message', encode([GET_RECORD, requestId, Rows.tableId, 'absent', Rows.tableName]));
			await until(
				() => socket.sent.some((frame) => frame[0] === GET_RECORD_RESPONSE && frame[1] === requestId),
				`the ${requestId} barrier`
			);
		};
		return { Rows, socket, barrier };
	}

	it('releases a completed blob no record claimed after two record frames settle', async () => {
		const { Rows, socket, barrier } = await connectRows(
			'orphan_blob_receive',
			buildLocalCapabilities(90_000, true, true)
		);
		const orphan = 'orphan-659-file';
		socket.emit('message', encode([BLOB_CHUNK, { fileId: orphan, size: 4, finished: true }, Buffer.from('lost')]));
		await until(() => isBlobReceiveInFlight(orphan), 'the orphan to be received');

		const version = Date.now();
		socket.emit('message', recordFrame(Rows, 'first', version));
		await barrier('after-first');
		// Its record could still be in the frame after the one that arrived next, so it is kept.
		assert.equal(isBlobReceiveInFlight(orphan), true, 'one settled frame does not release it');

		socket.emit('message', recordFrame(Rows, 'second', version + 1));
		await barrier('after-second');
		assert.equal(isBlobReceiveInFlight(orphan), false, 'the second settled frame releases it');
		assert.deepEqual(socket.closes, []);
	});

	it('keeps a live blob from a peer that may replay its record without resending it', async () => {
		const { Rows, socket, barrier } = await connectRows('orphan_blob_receive_legacy', {
			...buildLocalCapabilities(90_000, true, true),
			blobResend: 0,
		});
		const live = 'live-659-file';
		socket.emit('message', encode([BLOB_CHUNK, { fileId: live, size: 4, finished: true }, Buffer.from('kept')]));
		await until(() => isBlobReceiveInFlight(live), 'the live blob to be received');

		const version = Date.now();
		socket.emit('message', recordFrame(Rows, 'first', version));
		socket.emit('message', recordFrame(Rows, 'second', version + 1));
		socket.emit('message', recordFrame(Rows, 'third', version + 2));
		await barrier('after-third');
		assert.equal(isBlobReceiveInFlight(live), true, 'left to the blobTimeout sweep');
		assert.deepEqual(socket.closes, []);
	});
});

describe('blobs a record claims (harper-pro#659)', function () {
	this.timeout(20_000);
	const PAYLOAD = 'claimed bytes '.repeat(1024);
	const TABLE_ID = 41;
	// Its own database: a blob row in a shared one would reach other suites' full copies of it.
	const DATABASE = 'orphan_blob_claim';
	let Rows, donor, socket, session, barrierId;
	let lastVersion;

	before(async () => {
		setHdbBasePath(process.env.STORAGE_PATH);
		await loadGQLSchema(
			`type OrphanClaimRows @table(database: "${DATABASE}") { id: ID @primaryKey body: String payload: Blob }
			type OrphanExcludedRows @table(database: "${DATABASE}") { id: ID @primaryKey body: String payload: Blob }`
		);
		Rows = databases[DATABASE].OrphanClaimRows;
		setReplicator(DATABASE, Rows, {});
		await until(() => databaseSubscriptions.get(DATABASE)?.auditStore, 'the subscription');
		await Rows.put({ id: 'donor', payload: PAYLOAD });
		donor = Rows.primaryStore.getEntry('donor');
		assert.ok(donor.metadataFlags & HAS_BLOBS, 'premise: the donor row stores a blob');
		// Every test advertises the encoder's structures once, so the plain rows' shape must exist before any does.
		Rows.primaryStore.encoder.encode({ id: 'shape', body: 'row' });
		lastVersion = Date.now();
	});

	async function connect(connection) {
		socket?.close();
		socket = new FakeSocket();
		if (connection) connection.socket = socket;
		session = replicateOverWS(socket, { connection }, { name: PEER, replicates: true });
		socket.emit('message', encode([NODE_NAME, PEER, DATABASE, [], buildLocalCapabilities(90_000, false, true)]));
		await until(() => socket.sent.some((frame) => frame[0] === NODE_NAME) || socket.closes.length, 'the handshake');
		socket.emit('message', encode([NODE_NAME_TO_ID_MAP, { [PEER]: 0 }, [PEER]]));
		announceTable(TABLE_ID);
	}
	function announceTable(tableId, tableName = Rows.tableName) {
		const encoder = Rows.primaryStore.encoder;
		socket.emit(
			'message',
			encode([
				TABLE_FIXED_STRUCTURE,
				{
					structures: encoder.structures,
					typedStructs: encoder.typedStructs,
					attributes: Rows.attributes,
					schemaDefined: true,
				},
				tableId,
				tableName,
			])
		);
	}
	beforeEach(() => connect());
	afterEach(() => socket?.close());

	function donorRecord(onBlob = () => {}) {
		return Buffer.from(encodeCopyRecordValue(Rows.primaryStore, donor.value, onBlob));
	}
	function send(recordId, version, options) {
		socket.emit('message', recordFrame(Rows, recordId, version, { tableId: TABLE_ID, ...options }));
	}
	function sendBlob(fileId, transferId, bytes = PAYLOAD) {
		socket.emit(
			'message',
			encode([BLOB_CHUNK, { fileId, transferId, size: Buffer.byteLength(bytes), finished: true }, Buffer.from(bytes)])
		);
	}
	async function barrier() {
		const requestId = `claim-barrier-${++barrierId}`;
		socket.emit('message', encode([GET_RECORD, requestId, TABLE_ID, 'absent', Rows.tableName]));
		await until(
			() => socket.sent.some((frame) => frame[0] === GET_RECORD_RESPONSE && frame[1] === requestId),
			requestId
		);
	}
	async function applied(recordId) {
		const end = Date.now() + 5000;
		for (;;) {
			const record = await Rows.get(recordId);
			if (record) return record;
			assert.ok(Date.now() < end, `timed out waiting for ${recordId} to apply`);
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}
	barrierId = 0;

	it('saves a blob whose chunks arrived before its record, and later frames leave it whole', async () => {
		const announced = [];
		const encodedRecord = donorRecord((blob) => announced.push(blob));
		const fileId = getFileId(announced[0]);
		// the record's blob reference carries the donor's size
		const received = PAYLOAD.toUpperCase();
		sendBlob(fileId, undefined, received);
		const version = (lastVersion += 10);
		send('claimed', version, { encodedRecord, extendedType: HAS_BLOBS });
		send('after-claim-1', version + 1);
		send('after-claim-2', version + 2);
		await barrier();

		const claimed = await applied('claimed');
		await until(() => !isBlobReceiveInFlight(fileId), 'the claimed save to settle');
		assert.equal(await claimed.payload.text(), received, 'two later settled frames leave the claimed blob whole');
		assert.deepEqual(socket.closes, []);
	});

	// A tie is also a repair candidate: the committed row's file is the one still being written.
	for (const [id, copy, versionStep] of [
		['copied-newer', 'a newer copy of the row', 1],
		['copied-tie', 'an exact-version copy of the row', 0],
	]) {
		it(`gates ${copy} that joins a blob save already running on that save`, async () => {
			const announced = [];
			const encodedRecord = donorRecord((blob) => announced.push(blob));
			const fileId = getFileId(announced[0]);
			const outstanding = () => session.blobGapStateForTest().outstandingBlobs;
			const version = (lastVersion += 10);
			send(id, version, { encodedRecord, extendedType: HAS_BLOBS });
			await applied(id);
			assert.equal(outstanding(), 1, 'premise: the first delivery is waiting for its bytes');

			socket.emit('message', encode([COPY_START, version]));
			send(id, version + versionStep, { encodedRecord, extendedType: HAS_BLOBS });
			await barrier();
			assert.equal(outstanding(), 2, 'the copied row does not wait for the save it joined');

			sendBlob(fileId, undefined);
			await until(() => outstanding() === 0, 'both deliveries to settle');
			assert.equal(session.blobGapStateForTest().hasBlobGap, false);
		});
	}

	it('fails the save of a late record for a released copy transfer at once, leaving its blob pending', async () => {
		let transferId;
		const encodedRecord = encodeWithCopyBlobTransferTags(donor.value, () => {
			transferId = donor.value.payload.replicationTransferId;
			return donorRecord();
		});
		assert.ok(transferId !== undefined, 'premise: the encode tagged a copy transfer');
		const fileId = getFileId(donor.value.payload);
		sendBlob(fileId, transferId);
		const version = (lastVersion += 10);
		send('before-late-1', version);
		send('before-late-2', version + 1);
		await barrier();
		await applied('before-late-2');
		assert.equal(isBlobReceiveInFlight(fileId), false, 'premise: two settled record frames released the transfer');

		send('late', version + 2, { encodedRecord, extendedType: HAS_BLOBS });
		await barrier();
		const late = await applied('late');
		// Bounded far below blobTimeout: without the tombstone the save waits on a stream nothing feeds.
		await until(() => !isBlobReceiveInFlight(fileId), 'the late save to fail');
		await assert.rejects(late.payload.text(), /pending replication/);
		assert.deepEqual(socket.closes, []);
	});

	it('fails a late record for a released live blob the sender does not resend once blobTimeout passes', async () => {
		const priorBlobTimeout = getEnv('replication_blobTimeout');
		setProperty('replication_blobTimeout', 1500);
		try {
			await connect();
			const announced = [];
			const encodedRecord = donorRecord((blob) => announced.push(blob));
			const fileId = getFileId(announced[0]);
			sendBlob(fileId);
			const version = (lastVersion += 10);
			send('before-late-live-1', version);
			send('before-late-live-2', version + 1);
			await barrier();
			assert.equal(isBlobReceiveInFlight(fileId), false, 'premise: two settled record frames released the live blob');

			send('late-live', version + 2, { encodedRecord, extendedType: HAS_BLOBS });
			await barrier();
			const late = await applied('late-live');
			// A live key is not tombstoned (a later send of the file reuses it), so the record waits on a fresh stream.
			await new Promise((resolve) => setTimeout(resolve, 300));
			assert.equal(isBlobReceiveInFlight(fileId), true, 'the late record waits for chunks');
			// blobTimeout (the sweep, or the stream's idle watchdog) then fails the save as a transient gap: the cursor
			// holds and the reconnect resends, so the record is late, not lost.
			const end = Date.now() + 10_000;
			while (isBlobReceiveInFlight(fileId)) {
				assert.ok(Date.now() < end, 'blobTimeout should fail the late save');
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			await assert.rejects(late.payload.text(), /pending replication/);
			assert.deepEqual(socket.closes, []);
		} finally {
			setProperty('replication_blobTimeout', priorBlobTimeout);
		}
	});

	it('takes the same file sent again in place of a completed, unclaimed copy', async () => {
		const announced = [];
		const encodedRecord = donorRecord((blob) => announced.push(blob));
		const fileId = getFileId(announced[0]);
		sendBlob(fileId, undefined, PAYLOAD.toLowerCase());
		const resent = PAYLOAD.toUpperCase();
		sendBlob(fileId, undefined, resent);
		send('resent-owner', (lastVersion += 10), { encodedRecord, extendedType: HAS_BLOBS });

		const owner = await applied('resent-owner');
		await until(() => !isBlobReceiveInFlight(fileId), 'the owner save to settle');
		assert.equal(await owner.payload.text(), resent);
		assert.deepEqual(socket.closes, []);
	});

	it('saves a live blob its record replays after a resubscription on the same socket', async () => {
		const connection = new EventEmitter();
		connection.nodeSubscriptions = [{ name: PEER, replicateByDefault: true }];
		await connect(connection);
		const subscriptionRequests = () => socket.sent.filter((frame) => frame[0] === SUBSCRIPTION_REQUEST).length;
		await until(() => subscriptionRequests() === 1 || socket.closes.length, 'the first subscription request');

		const announced = [];
		const encodedRecord = donorRecord((blob) => announced.push(blob));
		const fileId = getFileId(announced[0]);
		sendBlob(fileId, undefined, PAYLOAD.toLowerCase());
		connection.emit('subscriptions-updated');
		await until(() => subscriptionRequests() === 2 || socket.closes.length, 'the replacement subscription request');
		// the superseding subscription replays records, then the owner with its blob sent again
		const version = (lastVersion += 10);
		send('replayed-1', version);
		send('replayed-2', version + 1);
		await barrier();
		const resent = PAYLOAD.toUpperCase();
		sendBlob(fileId, undefined, resent);
		send('replayed-owner', version + 2, { encodedRecord, extendedType: HAS_BLOBS });

		const owner = await applied('replayed-owner');
		await until(() => !isBlobReceiveInFlight(fileId), 'the owner save to settle');
		assert.equal(await owner.payload.text(), resent);
		assert.deepEqual(socket.closes, []);
	});

	it('holds the cursor when an offered blob cannot be set up, and stores it after the reconnect', async () => {
		const connection = new EventEmitter();
		connection.nodeSubscriptions = [{ name: PEER, replicateByDefault: true }];
		async function resumeCursor() {
			await connect(connection);
			const request = () => socket.sent.find((frame) => frame[0] === SUBSCRIPTION_REQUEST);
			await until(() => request() || socket.closes.length, 'the subscription request');
			return request()[1].find(({ name }) => name === PEER).startTime;
		}
		const announced = [];
		const encodedRecord = donorRecord((blob) => announced.push(blob));
		const fileId = getFileId(announced[0]);
		const version = (lastVersion += 10);
		function sendOffered() {
			const frame = recordFrame(Rows, 'offered', version, {
				tableId: TABLE_ID,
				encodedRecord,
				extendedType: HAS_BLOBS,
			});
			socket.emit('message', encode([LIVE_BLOB_REUSE_FRAME, frame, [[8, fileId, -1]]]));
		}
		const results = () => socket.sent.filter((frame) => frame[0] === LIVE_BLOB_REUSE_RESULT);

		const cursor = await resumeCursor();
		const restore = 'offered-setup-fault';
		await blockBlobSavesForRestore(DATABASE, restore);
		try {
			sendOffered();
			await until(() => socket.closes.length, 'the link to close');
		} finally {
			resumeBlobSavesForRestore(restore, false);
		}
		assert.deepEqual(socket.closes, [1011]);
		assert.deepEqual(results(), [], 'the body must not be declined');
		assert.equal(Rows.primaryStore.getEntry('offered'), undefined);

		assert.equal(await resumeCursor(), cursor, 'the reconnect resumes where the first connection did');
		sendOffered();
		await until(() => results().length || socket.closes.length, 'the body to be requested');
		assert.deepEqual(results()[0]?.[1], [[-1, true]]);
		const received = PAYLOAD.toUpperCase();
		sendBlob(fileId, -1, received);
		const offered = await applied('offered');
		assert.equal(await offered.payload.text(), received);
		assert.deepEqual(socket.closes, []);
	});

	it('repairs a missing file in place when its record is replayed ahead of the last chunk', async () => {
		const connection = new EventEmitter();
		connection.nodeSubscriptions = [{ name: PEER, replicateByDefault: true }];
		async function subscribe() {
			await connect(connection);
			await until(
				() => socket.sent.some((frame) => frame[0] === SUBSCRIPTION_REQUEST) || socket.closes.length,
				'the subscription request'
			);
		}
		const announced = [];
		const record = { encodedRecord: donorRecord((blob) => announced.push(blob)), extendedType: HAS_BLOBS };
		const fileId = getFileId(announced[0]);
		const chunk = (from, to, info) =>
			socket.emit('message', encode([BLOB_CHUNK, { fileId, ...info }, Buffer.from(PAYLOAD.slice(from, to))]));

		await subscribe();
		const version = (lastVersion += 10);
		sendBlob(fileId);
		send('repaired', version, record);
		const filePath = getFilePathForBlob((await applied('repaired')).payload);
		await until(() => !isBlobReceiveInFlight(fileId), 'the first save to settle');
		send('after-repaired', version + 1);
		await applied('after-repaired');
		unlinkSync(filePath);

		await subscribe();
		chunk(0, 100, { size: PAYLOAD.length, finished: false });
		send('repaired', version, record);
		send('replay-applied', version + 2);
		await applied('replay-applied');
		assert.equal(existsSync(filePath), false, 'premise: the record was applied while its file was incomplete');
		chunk(100, PAYLOAD.length, { finished: true });
		await until(() => existsSync(filePath), 'the file to be repaired');
		assert.equal(await (await Rows.get('repaired')).payload.text(), PAYLOAD);
		assert.deepEqual(socket.closes, []);
	});

	it('keeps every chunk of a transfer whose file was offered for a skipped record before', async () => {
		const connection = new EventEmitter();
		const receivesFrom = [{ source: PEER, excludeTables: ['OrphanExcludedRows'] }];
		connection.nodeSubscriptions = [{ name: PEER, replicateByDefault: true, routeReplicates: { receivesFrom } }];
		await connect(connection);
		announceTable(TABLE_ID + 1, 'OrphanExcludedRows');
		const announced = [];
		const record = { encodedRecord: donorRecord((blob) => announced.push(blob)), extendedType: HAS_BLOBS };
		const fileId = getFileId(announced[0]);
		const skipped = recordFrame(Rows, 'skipped', (lastVersion += 10), { tableId: TABLE_ID + 1, ...record });
		socket.emit('message', encode([LIVE_BLOB_REUSE_FRAME, skipped, [[8, fileId, -1]]]));
		await until(() => socket.sent.some((frame) => frame[0] === LIVE_BLOB_REUSE_RESULT), 'the offer to be declined');

		const received = PAYLOAD.toUpperCase();
		const chunk = (from, to, info) =>
			socket.emit('message', encode([BLOB_CHUNK, { fileId, ...info }, Buffer.from(received.slice(from, to))]));
		chunk(0, 4, { size: received.length, finished: false });
		send('after-skip', (lastVersion += 10), record);
		chunk(4, received.length, { finished: true });
		assert.equal(await (await applied('after-skip')).payload.text(), received);
		assert.equal(databases[DATABASE].OrphanExcludedRows.primaryStore.getEntry('skipped'), undefined);
		assert.deepEqual(socket.closes, []);
	});

	it('deletes the received file of a write that lost to a newer one, and keeps the file of a write that was stored', async () => {
		const files = () =>
			getBlobPathsForDatabaseName(DATABASE).flatMap((path) =>
				readdirSync(path, { recursive: true, withFileTypes: true })
					.filter((entry) => entry.isFile())
					.map((entry) => entry.name)
			);
		const announced = [];
		const record = { encodedRecord: donorRecord((blob) => announced.push(blob)), extendedType: HAS_BLOBS };
		const fileId = getFileId(announced[0]);
		setDeletionDelay(0);
		try {
			const version = (lastVersion += 10);
			sendBlob(fileId);
			send('stored', version, record);
			const { payload } = await applied('stored');
			await until(() => !isBlobReceiveInFlight(fileId), 'the first save to settle');
			send('contested', version + 2);
			await applied('contested');
			const before = files();

			socket.emit(
				'message',
				encode([BLOB_CHUNK, { fileId, size: PAYLOAD.length, finished: false }, Buffer.from(PAYLOAD.slice(0, 100))])
			);
			send('contested', version + 1, record);
			await until(() => files().length > before.length, 'the losing write to start its file');
			socket.emit('message', encode([BLOB_CHUNK, { fileId, finished: true }, Buffer.from(PAYLOAD.slice(100))]));
			await until(() => !isBlobReceiveInFlight(fileId), 'the second save to settle');
			await until(() => files().length <= before.length, 'the file of the losing write to be deleted');
			assert.deepEqual(files(), before);
			assert.equal(await payload.text(), PAYLOAD);
			assert.equal((await Rows.get('contested')).payload, undefined);
			assert.deepEqual(socket.closes, []);
		} finally {
			setDeletionDelay(undefined);
		}
	});

	describe('discarding the blobs of a fetched record that was not kept', () => {
		const holdsCommits = process.env.HARPER_STORAGE_ENGINE !== 'lmdb';
		before(() => setDeletionDelay(0));
		after(() => setDeletionDelay(undefined));

		/** Run `action`, and return what it scheduled for `shortest` to `longest` ms instead of scheduling it. */
		async function captureTimers(shortest, longest, action) {
			const { setTimeout } = globalThis;
			const callbacks = [];
			globalThis.setTimeout = (callback, ms, ...args) => {
				if (!(ms >= shortest && ms <= longest)) return setTimeout(callback, ms, ...args);
				callbacks.push(callback);
				return { unref() {} };
			};
			try {
				await action(callbacks);
			} finally {
				globalThis.setTimeout = setTimeout;
			}
			return callbacks;
		}

		async function runDiscard(discard, between = () => {}) {
			// The discard settles only once the captured timer fires, so it is not awaited here.
			const later = await captureTimers(1000, 1000, () => void discard());
			await between();
			for (const callback of later) callback();
		}

		/** Fetch a record no replica is kept of. `beforeLastChunk` runs while its blob is still arriving. */
		async function fetchUnkept(id, beforeLastChunk) {
			announceTable(Rows.tableId);
			await new Promise((resolve) => setImmediate(resolve));
			const announced = [];
			const value = donorRecord((blob) => announced.push(blob));
			let fetched;
			const discards = await captureTimers(59_000, 60_000, async (scheduled) => {
				const pending = session.getRecord({ table: Rows, id });
				const [, requestId] = socket.sent.findLast((frame) => frame[0] === GET_RECORD);
				const fileId = getFileId(announced[0]);
				const bytes = Buffer.from(PAYLOAD);
				const sendRest = (offset) =>
					socket.emit(
						'message',
						encode([BLOB_CHUNK, { fileId, size: bytes.length, finished: true }, bytes.subarray(offset)])
					);
				if (beforeLastChunk)
					socket.emit(
						'message',
						encode([BLOB_CHUNK, { fileId, size: bytes.length, finished: false }, bytes.subarray(0, 100)])
					);
				else sendRest(0);
				socket.emit('message', encode([GET_RECORD_RESPONSE, requestId, { value, version: (lastVersion += 10) }]));
				fetched = (await pending).value.payload;
				if (beforeLastChunk) {
					await beforeLastChunk(fetched, scheduled);
					sendRest(100);
				}
				assert.equal(await fetched.text(), PAYLOAD);
				await until(() => scheduled.length, 'the discard to be scheduled');
			});
			assert.equal(discards.length, 1, 'premise: only the discard is scheduled about a minute out');
			const fileState = () => getBlobHoldStateForTesting(Rows.primaryStore.rootStore, getFileId(fetched));
			return {
				fetched,
				fileState,
				discard: (between) => runDiscard(discards[0], between),
			};
		}

		/** Store a row that references `blob`, stopping between the encode and the commit. */
		async function encodeReuse(id, { fetched, fileState }) {
			const encoded = fileState().watch();
			const { commit: nativeCommit } = RocksTransaction.prototype;
			let release;
			RocksTransaction.prototype.commit = function (...args) {
				if (!encoded.referenced()) return nativeCommit.apply(this, args);
				RocksTransaction.prototype.commit = nativeCommit;
				return new Promise((resolve) => (release = resolve)).then(() => nativeCommit.apply(this, args));
			};
			let stored;
			try {
				stored = Rows.put({ id, payload: fetched });
				await until(() => release, 'the reusing write to encode');
			} finally {
				RocksTransaction.prototype.commit = nativeCommit;
				encoded.release();
			}
			assert.equal(Rows.primaryStore.getEntry(id), undefined, 'premise: the reusing write is uncommitted');
			return () => {
				release();
				return stored;
			};
		}

		async function assertKept(id, { fileState }) {
			await until(() => !fileState().pendingReclamation, 'a queued reclamation to finish or be cancelled');
			assert.equal(await Rows.primaryStore.getEntry(id).value.payload.text(), PAYLOAD);
			assert.deepEqual(socket.closes, []);
		}

		(holdsCommits ? it : it.skip)('keeps the file of a write that is uncommitted when the discard starts', async () => {
			const fetch = await fetchUnkept('reused-before-discard');
			const commit = await encodeReuse('reused-before-discard', fetch);
			await fetch.discard(commit);
			await commit();
			await assertKept('reused-before-discard', fetch);
		});

		(holdsCommits ? it : it.skip)('keeps the file of a write encoded during the discard', async () => {
			const fetch = await fetchUnkept('reused-during-discard');
			let commit;
			await fetch.discard(async () => (commit = await encodeReuse('reused-during-discard', fetch)));
			await commit();
			await assertKept('reused-during-discard', fetch);
		});

		(holdsCommits ? it : it.skip)('keeps the file of a write that waits for a slow transfer', async () => {
			let stored;
			const fetch = await fetchUnkept('reused-while-arriving', async (fetched, scheduled) => {
				const encoded = getBlobHoldStateForTesting(Rows.primaryStore.rootStore, getFileId(fetched)).watch();
				stored = Rows.put({ id: 'reused-while-arriving', payload: fetched });
				await until(encoded.referenced, 'the reusing write to encode');
				encoded.release();
				assert.equal(Rows.primaryStore.getEntry('reused-while-arriving'), undefined, 'premise: it is uncommitted');
				await new Promise((resolve) => setTimeout(resolve, 50)); // a discard that does not wait is scheduled by now
				if (scheduled.length) await runDiscard(scheduled[0]);
			});
			await stored;
			await fetch.discard();
			await assertKept('reused-while-arriving', fetch);
		});

		it('reclaims the file when no row references it', async () => {
			const { fetched, discard } = await fetchUnkept('unreferenced');
			const filePath = getFilePathForBlob(fetched);
			assert.ok(existsSync(filePath), 'premise: the fetched blob is stored in a file');
			await discard();
			await until(() => !existsSync(filePath), 'the file to be reclaimed');
			assert.deepEqual(socket.closes, []);
		});
	});
});
