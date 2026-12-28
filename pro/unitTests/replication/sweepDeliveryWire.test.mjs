import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { decode, encode } from 'msgpackr';
import { setHdbBasePath } from '#src/utility/environment/environmentManager';
import { repairBlobs } from '#src/pro/replication/blobRepair';
import { table } from '#src/resources/databases';
import { commitAuditMetadata } from '#src/resources/auditStore';
import { invalidateNodeNames } from '#src/resources/nodeIdMapping';
import { transaction } from '#src/resources/transaction';
import { server } from '#src/server/Server';
import {
	createBlob,
	deleteBlob,
	findBlobsInObject,
	getBlobHoldStateForTesting,
	getFileId,
	getFilePathForBlob,
	isBlobComplete,
	isBlobReceiveInFlight,
	setDeletionDelay,
} from '#src/resources/blob';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import {
	databaseSubscriptions,
	localBlobReceiveKey,
	replicateOverWS,
	scheduleNotKeptCleanupForTest,
} from '#src/pro/replication/replicationConnection';
import { setReplicator } from '#src/pro/replication/replicator';
import { getReplicationSharedStatus } from '#src/pro/replication/knownNodes';
import { BLOB_FAILURE_COUNT_POSITION } from '#src/pro/replication/sharedStatusSlots';

const TABLE_FIXED_STRUCTURE = 132;
const GET_RECORD = 133;
const GET_RECORD_RESPONSE = 134;
const NODE_NAME = 140;
const BLOB_CHUNK = 146;
const DATABASE = 'sweepDeliveryWire';
const PEER = 'sweep-delivery-peer';
const BLOB_SIZE = 64 * 1024;

class Socket extends EventEmitter {
	readyState = 1;
	sent = [];
	_socket = { bytesRead: 0, bytesWritten: 0, setMaxListeners() {} };
	send(data) {
		this.sent.push(data[0] > 127 ? decode(Buffer.from(data)) : Buffer.from(data));
	}
	close(code = 1000, reason = '') {
		if (this.readyState === 3) return;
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

async function until(predicate, what = 'condition') {
	const deadline = Date.now() + 15_000;
	while (!(await predicate())) {
		assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe('repair_blob_data sweep deliveries on a live replication link', function () {
	this.timeout(30_000);
	let Images, Pairs, socket, session;
	let requestId = 500;

	const linkBlobFailures = () =>
		getReplicationSharedStatus(Images.auditStore, DATABASE, PEER)[BLOB_FAILURE_COUNT_POSITION] || 0;
	const storedBlob = async () => {
		let blob;
		findBlobsInObject((await Images.primaryStore.getEntry('img')).value, (found) => (blob = found));
		return blob;
	};

	before(async () => {
		setHdbBasePath(process.env.STORAGE_PATH);
		// Reclaim queued files at once, so a cleanup that wrongly queues a file shows up within a test.
		setDeletionDelay(0);
		Images = table({
			database: DATABASE,
			table: 'Images',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'image', type: 'Blob' },
			],
			audit: true,
		});
		Pairs = table({
			database: DATABASE,
			table: 'Pairs',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'front', type: 'Blob' },
				{ name: 'back', type: 'Blob' },
			],
			audit: true,
		});
		setReplicator(DATABASE, Images, {});
		await until(() => databaseSubscriptions.get(DATABASE)?.auditStore, 'the subscription audit store');
	});

	beforeEach(async () => {
		// A fresh row each time: a test may leave the stored file deleted.
		await Images.put({ id: 'img', image: createBlob(Buffer.alloc(BLOB_SIZE, 7)) });
		socket = new Socket();
		session = replicateOverWS(socket, {}, { name: PEER, replicates: true });
		socket.emit('message', encode([NODE_NAME, PEER, DATABASE, [], buildLocalCapabilities(90_000, false, true)]));
		await until(() => socket.sent.some((frame) => frame[0] === NODE_NAME), 'the handshake');
	});

	afterEach(() => socket?.close());
	after(() => setDeletionDelay(undefined));

	// The session answers GET_RECORD for its own row, which yields the exact frames a peer would send back.
	async function servedAnswer() {
		const id = ++requestId;
		socket.emit('message', encode([GET_RECORD, id, Images.tableId, 'img', Images.tableName]));
		await until(() => socket.sent.some((frame) => frame[0] === GET_RECORD_RESPONSE && frame[1] === id), 'the answer');
		const answer = socket.sent.find((frame) => frame[0] === GET_RECORD_RESPONSE && frame[1] === id)[2];
		await until(
			() => socket.sent.some((frame) => frame[0] === BLOB_CHUNK && frame[1].finished),
			'the answer blob chunks'
		);
		const chunks = socket.sent.filter((frame) => frame[0] === BLOB_CHUNK);
		const structure = socket.sent.find((frame) => frame[0] === TABLE_FIXED_STRUCTURE)[1];
		socket.emit('message', encode([TABLE_FIXED_STRUCTURE, structure, Images.tableId + 1000, Images.tableName]));
		await new Promise((resolve) => setImmediate(resolve));
		return { answer, chunks, fileId: chunks[0][1].fileId };
	}

	function reply(answer, chunks) {
		const request = socket.sent.filter((frame) => frame[0] === GET_RECORD).at(-1);
		socket.emit('message', encode([GET_RECORD_RESPONSE, request[1], answer]));
		for (const chunk of chunks) socket.emit('message', encode(chunk));
	}

	const failingChunk = (fileId) => [
		BLOB_CHUNK,
		{ fileId, finished: true, error: 'source busy', errorStatus: 503 },
		Buffer.alloc(0),
	];

	it('keeps a failed sweep save out of the link blob-failure count, unlike a non-sweep fetch', async () => {
		const { answer, fileId } = await servedAnswer();
		const before = linkBlobFailures();
		const sweep = session.getRecord({
			table: Images,
			id: 'img',
			blobRepairOnly: true,
			repairTargets: [await storedBlob()],
			repairVersion: answer.version,
			repairOrigin: 'some-other-origin',
		});
		reply(answer, [failingChunk(fileId)]);
		await (
			await sweep
		).blobsSettled;
		assert.equal(linkBlobFailures(), before, 'a failed sweep save was charged to the live link');

		const live = session.getRecord({ table: Images, id: 'img', blobRepairOnly: true });
		reply(answer, [failingChunk(fileId)]);
		await live;
		await until(() => linkBlobFailures() > before, 'the non-sweep failure to reach the link count');
	});

	it('streams an identity-tie answer into the stored record file, and waits for that write', async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		const path = getFilePathForBlob(target);
		unlinkSync(path);
		assert.equal(await isBlobComplete(target), false);
		const sweep = session.getRecord({
			table: Images,
			id: 'img',
			blobRepairOnly: true,
			repairTargets: [target],
			repairVersion: answer.version,
			repairOrigin: answer.originNode,
		});
		reply(answer, chunks);
		await (
			await sweep
		).blobsSettled;
		assert.ok(existsSync(path), 'the stored record file was not rewritten in place');
		assert.equal(await isBlobComplete(target), true);
		assert.equal(getFilePathForBlob(await storedBlob()), path);
	});

	it('leaves the stored record file alone when the answer comes from another origin', async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		const path = getFilePathForBlob(target);
		if (existsSync(path)) unlinkSync(path);
		const before = linkBlobFailures();
		const sweep = session.getRecord({
			table: Images,
			id: 'img',
			blobRepairOnly: true,
			repairTargets: [target],
			repairVersion: answer.version,
			repairOrigin: 'some-other-origin',
		});
		reply(answer, chunks);
		await (
			await sweep
		).blobsSettled;
		assert.equal(existsSync(path), false, 'a non-tie answer overwrote the stored record file');
		assert.equal(linkBlobFailures(), before);
	});

	async function withCapturedCleanup(run) {
		const cleanups = [];
		scheduleNotKeptCleanupForTest((cleanup) => cleanups.push(cleanup));
		try {
			await run();
		} finally {
			scheduleNotKeptCleanupForTest();
		}
		for (const cleanup of cleanups) await cleanup();
		await new Promise((resolve) => setTimeout(resolve, 500));
	}

	it("keeps the stored record's repaired file out of the sweep answer's cleanup", async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		const path = getFilePathForBlob(target);
		unlinkSync(path);
		await withCapturedCleanup(async () => {
			const sweep = session.getRecord({
				table: Images,
				id: 'img',
				blobRepairOnly: true,
				repairTargets: [target],
				repairVersion: answer.version,
				repairOrigin: answer.originNode,
			});
			reply(answer, chunks);
			await (
				await sweep
			).blobsSettled;
		});
		assert.ok(existsSync(path), "the cleanup removed the stored record's repaired file");
	});

	it("keeps another fetch's cleanup off a file a sweep is repairing in place", async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		const path = getFilePathForBlob(target);
		unlinkSync(path);
		await withCapturedCleanup(async () => {
			const sweep = session.getRecord({
				table: Images,
				id: 'img',
				blobRepairOnly: true,
				repairTargets: [target],
				repairVersion: answer.version,
				repairOrigin: answer.originNode,
			});
			reply(answer, []);
			const structure = socket.sent.find((frame) => frame[0] === TABLE_FIXED_STRUCTURE)[1];
			socket.emit('message', encode([TABLE_FIXED_STRUCTURE, structure, Images.tableId, Images.tableName]));
			await new Promise((resolve) => setImmediate(resolve));
			const other = session.getRecord({ table: Images, id: 'other' });
			reply(answer, []);
			for (const chunk of chunks) socket.emit('message', encode(chunk));
			await (
				await sweep
			).blobsSettled;
			await other;
		});
		assert.equal(await isBlobComplete(target), true);
		assert.ok(existsSync(path), "another fetch's cleanup removed the stored record's repaired file");
	});

	it('saves fresh instead of destroying the shared stream when the in-place repair is refused', async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		const path = getFilePathForBlob(target);
		unlinkSync(path);
		const lockKey = getFileId(target) + ':blob';
		const store = Images.primaryStore.rootStore;
		assert.ok(store.tryLock(lockKey), 'could not take the stored file write lock');
		const before = linkBlobFailures();
		try {
			const sweep = session.getRecord({
				table: Images,
				id: 'img',
				blobRepairOnly: true,
				repairTargets: [target],
				repairVersion: answer.version,
				repairOrigin: answer.originNode,
			});
			reply(answer, []);
			const structure = socket.sent.find((frame) => frame[0] === TABLE_FIXED_STRUCTURE)[1];
			socket.emit('message', encode([TABLE_FIXED_STRUCTURE, structure, Images.tableId, Images.tableName]));
			await new Promise((resolve) => setImmediate(resolve));
			const other = session.getRecord({ table: Images, id: 'img', blobRepairOnly: true });
			reply(answer, []);
			for (const chunk of chunks) socket.emit('message', encode(chunk));
			await (
				await sweep
			).blobsSettled;
			let shared;
			findBlobsInObject((await other).value, (found) => (shared = found));
			await until(() => isBlobComplete(shared), 'the live fetch to save the shared stream');
		} finally {
			store.unlock(lockKey);
		}
		assert.equal(existsSync(path), false, 'the refused repair still wrote the stored record file');
		assert.equal(linkBlobFailures(), before, 'the refused sweep repair failed a live delivery');
	});

	it('keeps a repaired file whose deletion was queued before the repair', async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		const path = getFilePathForBlob(target);
		unlinkSync(path);
		setDeletionDelay(1000);
		try {
			deleteBlob(target);
			const sweep = session.getRecord({
				table: Images,
				id: 'img',
				blobRepairOnly: true,
				repairTargets: [target],
				repairVersion: answer.version,
				repairOrigin: answer.originNode,
			});
			reply(answer, chunks);
			await (
				await sweep
			).blobsSettled;
			assert.equal(await isBlobComplete(target), true);
			await new Promise((resolve) => setTimeout(resolve, 2000));
		} finally {
			setDeletionDelay(0);
		}
		assert.ok(existsSync(path), 'the reclamation queued before the repair removed the repaired file');
		assert.equal(await isBlobComplete(target), true);
	});

	it("holds a point fetch that joins a sweep's in-place write until it settles, without a gap", async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		unlinkSync(getFilePathForBlob(target));
		const sweep = session.getRecord({
			table: Images,
			id: 'img',
			blobRepairOnly: true,
			repairTargets: [target],
			repairVersion: answer.version,
			repairOrigin: answer.originNode,
		});
		reply(answer, []);
		const live = session.getRecord({ table: Images, id: 'img', blobRepairOnly: true });
		reply(answer, []);
		await live;
		assert.deepEqual(
			session.blobGapStateForTest(),
			{ hasBlobGap: false, outstandingBlobs: 1 },
			'the live delivery was not held behind the sweep write'
		);
		for (const chunk of chunks) socket.emit('message', encode(chunk));
		await (
			await sweep
		).blobsSettled;
		await until(() => session.blobGapStateForTest().outstandingBlobs === 0, 'the held delivery to drain');
		assert.equal(session.blobGapStateForTest().hasBlobGap, false);
		assert.equal(await isBlobComplete(target), true);
	});

	it("keeps a file a live fetch adopted from a sweep's fresh save out of the sweep's cleanup", async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		let adopted;
		await withCapturedCleanup(async () => {
			const sweep = session.getRecord({
				table: Images,
				id: 'img',
				blobRepairOnly: true,
				repairTargets: [target],
				repairVersion: answer.version,
				repairOrigin: 'some-other-origin',
			});
			reply(answer, []);
			const live = session.getRecord({ table: Images, id: 'img', blobRepairOnly: true });
			reply(answer, []);
			findBlobsInObject((await live).value, (found) => (adopted = found));
			for (const chunk of chunks) socket.emit('message', encode(chunk));
			await (
				await sweep
			).blobsSettled;
		});
		const path = getFilePathForBlob(adopted);
		assert.notEqual(path, getFilePathForBlob(target), 'the sweep wrote the stored file instead of saving fresh');
		const queued = getBlobHoldStateForTesting(Images.primaryStore.rootStore, getFileId(adopted)).pendingReclamation;
		assert.equal(queued, false, "the sweep's cleanup queued a file a live fetch adopted for deletion");
		assert.ok(existsSync(path), "the sweep's cleanup removed a file a live fetch adopted");
		assert.equal(await isBlobComplete(adopted), true);
	});

	it('does not write an answer into a file the stored row stopped referencing while it was in flight', async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		const oldPath = getFilePathForBlob(target);
		unlinkSync(oldPath);
		const sweep = session.getRecord({
			table: Images,
			id: 'img',
			blobRepairOnly: true,
			repairTargets: [target],
			repairVersion: answer.version,
			repairOrigin: answer.originNode,
		});
		await Images.put({ id: 'img', image: createBlob(Buffer.alloc(BLOB_SIZE, 9)) });
		reply(answer, chunks);
		await (
			await sweep
		).blobsSettled;
		assert.equal(existsSync(oldPath), false, 'a stale answer brought back the file of a superseded row version');
	});

	it('asks an older peer and a silent peer only once per pass', async () => {
		await Images.put({ id: 'img2', image: createBlob(Buffer.alloc(BLOB_SIZE, 5)) });
		try {
			for (const id of ['img', 'img2']) {
				let blob;
				findBlobsInObject((await Images.primaryStore.getEntry(id)).value, (found) => (blob = found));
				unlinkSync(getFilePathForBlob(blob));
			}
			const calls = { older: 0, silent: 0 };
			const older = { nodeName: 'older', getRecord: async () => (calls.older++, { value: {} }) };
			const silent = {
				nodeName: 'silent',
				getRecord: async () => {
					calls.silent++;
					throw Object.assign(new Error('silent did not answer'), { timedOut: true });
				},
			};
			const result = await repairBlobs(DATABASE, { connections: () => [older, silent], sleep: async () => {} });
			assert.equal(result.checked, 2);
			assert.deepEqual(calls, { older: 1, silent: 1 }, 'a peer that cannot help was asked again');
		} finally {
			await Images.delete('img2');
		}
	});

	it('stops a pass the main thread abandoned before asking any peer', async () => {
		unlinkSync(getFilePathForBlob(await storedBlob()));
		let asked = 0;
		const peer = { getRecord: async () => (asked++, {}) };
		const result = await repairBlobs(DATABASE, { connections: () => [peer], shouldStop: () => true });
		assert.equal(asked, 0);
		assert.equal(result.checked, 0);
	});

	const repairOf = (target, answer) => ({
		table: Images,
		id: 'img',
		blobRepairOnly: true,
		repairTargets: [target],
		repairVersion: answer.version,
		repairOrigin: answer.originNode,
	});

	it('leaves a file the stored row stopped referencing during the write to orphan GC', async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		const oldPath = getFilePathForBlob(target);
		unlinkSync(oldPath);
		const sweep = session.getRecord(repairOf(target, answer));
		reply(answer, []);
		const fetched = await sweep;
		await Images.put({ id: 'img', image: createBlob(Buffer.alloc(BLOB_SIZE, 9)) });
		for (const chunk of chunks) socket.emit('message', encode(chunk));
		await fetched.blobsSettled;
		const queued = getBlobHoldStateForTesting(Images.primaryStore.rootStore, getFileId(target)).pendingReclamation;
		assert.equal(queued, false, 'the repair queued a file it cannot prove no other row references');
		assert.ok(existsSync(oldPath));
	});

	it("drops a timed-out request's late answer instead of writing or buffering it", async () => {
		const { answer, chunks, fileId } = await servedAnswer();
		const target = await storedBlob();
		unlinkSync(getFilePathForBlob(target));
		await assert.rejects(session.getRecord({ ...repairOf(target, answer), timeoutMs: 20 }), /did not answer/);
		reply(answer, chunks);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(await isBlobComplete(target), false, 'a timed-out request still wrote the stored file');
		assert.equal(
			isBlobReceiveInFlight(fileId, Images.primaryStore.rootStore),
			false,
			'the late answer left its chunks buffering with no reader'
		);
		assert.equal(socket.readyState, 1);
	});

	it('drops an answer whose request timed out while the stored row was being read', async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		unlinkSync(getFilePathForBlob(target));
		const slowRowRead = {
			tableId: Images.tableId,
			tableName: Images.tableName,
			primaryStore: {
				// past the five deadlines an answer already received may still be waited on
				getEntry: async (key) => {
					await new Promise((resolve) => setTimeout(resolve, 400));
					return Images.primaryStore.getEntry(key);
				},
			},
		};
		const pending = session.getRecord({ ...repairOf(target, answer), table: slowRowRead, timeoutMs: 30 });
		reply(answer, chunks);
		await assert.rejects(pending, /did not answer/);
		await new Promise((resolve) => setTimeout(resolve, 600));
		assert.equal(await isBlobComplete(target), false, 'an answer to a timed-out request still wrote the stored file');
	});

	it('never starts an in-place write for an answer whose link closed while the stored row was being read', async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		unlinkSync(getFilePathForBlob(target));
		let rowRead;
		const heldRowRead = {
			tableId: Images.tableId,
			tableName: Images.tableName,
			primaryStore: {
				getEntry: (key) => new Promise((resolve) => (rowRead = () => resolve(Images.primaryStore.getEntry(key)))),
			},
		};
		const pending = session.getRecord({ ...repairOf(target, answer), table: heldRowRead });
		reply(answer, chunks);
		await until(() => rowRead, 'the stored-row read');
		socket.close();
		await assert.rejects(pending, /Connection closed/);
		const lockKey = getFileId(target) + ':blob';
		const store = Images.primaryStore.rootStore;
		rowRead();
		let locked = false;
		for (let turn = 0; turn < 50 && !locked; turn++) {
			await Promise.resolve();
			if (store.tryLock(lockKey)) store.unlock(lockKey);
			else locked = true;
		}
		assert.equal(locked, false, 'an answer on a closed link took the stored file lock');
		assert.equal(await isBlobComplete(target), false);
	});

	it("does not time out a request whose answer is queued behind this node's own backlog", async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		let rowRead;
		const heldRowRead = {
			tableId: Images.tableId,
			tableName: Images.tableName,
			primaryStore: {
				getEntry: (key) => new Promise((resolve) => (rowRead = () => resolve(Images.primaryStore.getEntry(key)))),
			},
		};
		const first = session.getRecord({ ...repairOf(target, answer), table: heldRowRead });
		const firstId = socket.sent.filter((frame) => frame[0] === GET_RECORD).at(-1)[1];
		socket.emit('message', encode([GET_RECORD_RESPONSE, firstId, answer]));
		await until(() => rowRead, 'the first answer to hold the receive queue');
		// sent and answered while the queue is held, so every expiry sees this node's backlog
		const second = session.getRecord({ table: Images, id: 'img', blobRepairOnly: true, timeoutMs: 100 });
		const secondId = socket.sent.filter((frame) => frame[0] === GET_RECORD).at(-1)[1];
		socket.emit('message', encode([GET_RECORD_RESPONSE, secondId, answer]));
		await new Promise((resolve) => setTimeout(resolve, 250)); // past its deadline, well inside five of them
		rowRead();
		for (const chunk of chunks) socket.emit('message', encode(chunk));
		assert.ok((await second)?.value, "a peer that answered on time was timed out by this node's backlog");
		await (
			await first
		).blobsSettled;
	});

	it('still fails every waiting request when the link closes with a timed-out one in the map', async () => {
		const { answer } = await servedAnswer();
		const target = await storedBlob();
		await assert.rejects(session.getRecord({ ...repairOf(target, answer), timeoutMs: 20 }), /did not answer/);
		const waiting = session.getRecord({ table: Images, id: 'img' });
		socket.close();
		await assert.rejects(waiting, /Connection closed/);
	});

	it("gives a live delivery that shares a late answer's transfer every byte", async () => {
		const { answer, chunks: served } = await servedAnswer();
		// split the last chunk so the live record lands mid-transfer
		const [type, meta, bytes] = served.at(-1);
		const half = Math.floor(bytes.length / 2);
		const chunks = [
			...served.slice(0, -1),
			[type, { ...meta, finished: false }, bytes.subarray(0, half)],
			[type, meta, bytes.subarray(half)],
		];
		const target = await storedBlob();
		const expected = Buffer.from(await target.bytes());
		let adopted;
		await withCapturedCleanup(async () => {
			await assert.rejects(session.getRecord({ ...repairOf(target, answer), timeoutMs: 20 }), /did not answer/);
			reply(answer, []); // the late answer's record
			socket.emit('message', encode(chunks[0]));
			const live = session.getRecord({ table: Images, id: 'img', blobRepairOnly: true });
			reply(answer, []); // a live delivery coalesced onto the same transfer
			for (const chunk of chunks.slice(1)) socket.emit('message', encode(chunk));
			findBlobsInObject((await live).value, (found) => (adopted = found));
			await until(() => isBlobComplete(adopted), "the live delivery's blob");
		});
		assert.ok(Buffer.from(await adopted.bytes()).equals(expected), 'the live delivery got different bytes');
		const queued = getBlobHoldStateForTesting(Images.primaryStore.rootStore, getFileId(adopted)).pendingReclamation;
		assert.equal(queued, false, "the late answer's cleanup queued a file a live delivery adopted");
	});

	it('tells a peer to retry a placeholder a sweep is filling, and calls it never received once the sweep gives up', async () => {
		const { answer, chunks, fileId } = await servedAnswer();
		const target = await storedBlob();
		const PENDING_HEADER = Buffer.from([0, 0xfe, 0, 0, 0, 0, 0, 0]);
		const sweeping = () =>
			isBlobReceiveInFlight(localBlobReceiveKey(DATABASE, getFileId(target)), Images.primaryStore.rootStore);
		const peerIsTold = async () => {
			const from = socket.sent.length;
			const failed = () => socket.sent.slice(from).find((frame) => frame[0] === BLOB_CHUNK && frame[1].error);
			socket.emit('message', encode([GET_RECORD, ++requestId, Images.tableId, 'img', Images.tableName]));
			await until(failed, 'the placeholder answer');
			const { errorStatus, sourceNeverReceived } = failed()[1];
			return { errorStatus, neverReceived: sourceNeverReceived === true };
		};
		writeFileSync(getFilePathForBlob(target), PENDING_HEADER);

		let sweep = session.getRecord(repairOf(target, answer));
		reply(answer, []);
		await until(sweeping, 'the sweep to start its in-place write');
		assert.deepEqual(await peerIsTold(), { errorStatus: 503, neverReceived: false });
		socket.emit('message', encode(failingChunk(fileId)));
		await (
			await sweep
		).blobsSettled;
		assert.deepEqual(await peerIsTold(), { errorStatus: 503, neverReceived: true });

		sweep = session.getRecord(repairOf(target, answer));
		reply(answer, chunks);
		await (
			await sweep
		).blobsSettled;
		assert.equal(await isBlobComplete(target), true);
		assert.equal(sweeping(), false, 'a finished sweep repair left its file registered as being received');
	});

	it("starts a late answer's cleanup delay only once its bytes are in", async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		const scheduled = [];
		scheduleNotKeptCleanupForTest((cleanup) => scheduled.push(cleanup));
		try {
			await assert.rejects(session.getRecord({ ...repairOf(target, answer), timeoutMs: 20 }), /did not answer/);
			reply(answer, []);
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal(scheduled.length, 0, 'the cleanup delay started while the transfer was still arriving');
			for (const chunk of chunks) socket.emit('message', encode(chunk));
			await until(() => scheduled.length === 1, 'the cleanup to be scheduled after the save');
		} finally {
			scheduleNotKeptCleanupForTest();
		}
	});

	it("lets a healthy donor repair the file after another donor's request timed out", async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		unlinkSync(getFilePathForBlob(target));
		await assert.rejects(session.getRecord({ ...repairOf(target, answer), timeoutMs: 20 }), /did not answer/);
		reply(answer, []); // the slow donor's record arrives; its chunks never do
		await new Promise((resolve) => setImmediate(resolve));
		const healthy = new Socket();
		const donor = replicateOverWS(healthy, {}, { name: PEER, replicates: true });
		try {
			healthy.emit('message', encode([NODE_NAME, PEER, DATABASE, [], buildLocalCapabilities(90_000, false, true)]));
			await until(() => healthy.sent.some((frame) => frame[0] === NODE_NAME), 'the second handshake');
			const structure = socket.sent.find((frame) => frame[0] === TABLE_FIXED_STRUCTURE)[1];
			healthy.emit('message', encode([TABLE_FIXED_STRUCTURE, structure, Images.tableId + 1000, Images.tableName]));
			await new Promise((resolve) => setImmediate(resolve));
			const fetched = donor.getRecord(repairOf(target, answer));
			const request = healthy.sent.filter((frame) => frame[0] === GET_RECORD).at(-1);
			healthy.emit('message', encode([GET_RECORD_RESPONSE, request[1], answer]));
			for (const chunk of chunks) healthy.emit('message', encode(chunk));
			await (
				await fetched
			).blobsSettled;
			assert.equal(await isBlobComplete(target), true, "the timed-out donor's answer held the file");
		} finally {
			healthy.close();
		}
	});

	it("names a row's origin by this node's own id, which a copy need not number 0", async () => {
		const database = 'sweepOwnNodeId';
		const Docs = table({
			database,
			table: 'Docs',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'image', type: 'Blob' },
			],
			audit: true,
		});
		// as on a node activated from a copy: the source keeps id 0 and this node holds 7 (#5204)
		commitAuditMetadata(
			Docs.auditStore,
			() => [
				[
					Symbol.for('remote-ids'),
					encode({ remoteNameToId: { 'source-node': 0, [server.hostname]: 7 }, ownNodeId: 7 }),
				],
			],
			'node id mapping'
		);
		invalidateNodeNames(Docs.auditStore);
		await Docs.put({ id: 'own', image: createBlob(Buffer.alloc(BLOB_SIZE, 3)) });
		const context = { source: {}, sourceApply: true, timestamp: Date.now() };
		await transaction(context, async () => {
			const resource = await Docs.getResource('copied', context);
			return resource._writeUpdate('copied', { id: 'copied', image: createBlob(Buffer.alloc(BLOB_SIZE, 4)) }, true, {
				isNotification: true,
				nodeId: 0,
				version: context.timestamp,
			});
		});
		for (const id of ['own', 'copied']) {
			let blob;
			findBlobsInObject((await Docs.primaryStore.getEntry(id)).value, (found) => (blob = found));
			await until(() => isBlobComplete(blob), `the ${id} blob to be saved`);
			unlinkSync(getFilePathForBlob(blob));
		}
		const origins = {};
		await repairBlobs(database, {
			connections: () => [
				{
					getRecord: async (request) => {
						origins[request.id] = request.repairOrigin;
						return undefined;
					},
				},
			],
			sleep: async () => {},
		});
		assert.equal(origins.own, server.hostname);
		assert.equal(origins.copied, 'source-node', "a row the source wrote under id 0 was named as this node's");
	});

	it('paces and samples a row it cannot repair in place like any other unrepaired row', async () => {
		await Pairs.put({
			id: 'pair',
			front: createBlob(Buffer.alloc(BLOB_SIZE, 1)),
			back: createBlob(Buffer.alloc(BLOB_SIZE, 2)),
		});
		try {
			const stored = (await Pairs.primaryStore.getEntry('pair')).value;
			unlinkSync(getFilePathForBlob(stored.front));
			unlinkSync(getFilePathForBlob(stored.back));
			const pauses = [];
			const result = await repairBlobs(DATABASE, {
				connections: () => [{ getRecord: async () => undefined }],
				sleep: async (ms) => pauses.push(ms),
			});
			assert.ok(result.failed >= 1);
			assert.equal(pauses.length, result.failed, 'a declined row skipped the pacing other failures get');
		} finally {
			await Pairs.delete('pair');
		}
	});
});
