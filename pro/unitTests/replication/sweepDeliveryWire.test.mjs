import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { existsSync, unlinkSync } from 'node:fs';
import { decode, encode } from 'msgpackr';
import * as env from '#src/utility/environment/environmentManager';
import { setHdbBasePath } from '#src/utility/environment/environmentManager';
import { CONFIG_PARAMS } from '#src/utility/hdbTerms';
import { repairBlobs } from '#src/pro/replication/blobRepair';
import { table } from '#src/resources/databases';
import {
	createBlob,
	deleteBlob,
	findBlobsInObject,
	getBlobHoldStateForTesting,
	getFileId,
	getFilePathForBlob,
	isBlobComplete,
	setDeletionDelay,
} from '#src/resources/blob';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import {
	databaseSubscriptions,
	releaseIfUnreferenced,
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
	let Images, Thumbs, socket, session;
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
		Thumbs = table({
			database: DATABASE,
			table: 'Thumbs',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'image', type: 'Blob' },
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

	it("holds a live delivery that joins a sweep's in-place write until it settles, without a gap", async () => {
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

	it('times out a record request that gets no answer, and still consumes its late answer', async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		unlinkSync(getFilePathForBlob(target));
		const pending = session.getRecord({
			table: Images,
			id: 'img',
			blobRepairOnly: true,
			repairTargets: [target],
			repairVersion: answer.version,
			repairOrigin: answer.originNode,
			timeoutMs: 50,
		});
		await assert.rejects(pending, /did not answer record img within 50 ms/);
		reply(answer, chunks);
		await until(() => isBlobComplete(target), 'the late answer to repair the stored file');
		assert.equal(socket.readyState, 1, 'a late answer to a timed-out request broke the connection');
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

	it('gives back a file the stored row stopped referencing while the answer was being written', async () => {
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
		reply(answer, []);
		const fetched = await sweep;
		await Images.put({ id: 'img', image: createBlob(Buffer.alloc(BLOB_SIZE, 9)) });
		for (const chunk of chunks) socket.emit('message', encode(chunk));
		await fetched.blobsSettled;
		const queued = getBlobHoldStateForTesting(Images.primaryStore.rootStore, getFileId(target)).pendingReclamation;
		assert.ok(queued || !existsSync(oldPath), 'the repair kept a file no stored row references');
	});

	it('keeps a repaired file another record joined, even after the repaired row is rewritten', async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		const path = getFilePathForBlob(target);
		unlinkSync(path);
		const sweep = session.getRecord({
			table: Images,
			id: 'img',
			blobRepairOnly: true,
			repairTargets: [target],
			repairVersion: answer.version,
			repairOrigin: answer.originNode,
		});
		reply(answer, []);
		const fetched = await sweep;
		const other = session.getRecord({ table: Images, id: 'other', blobRepairOnly: true });
		reply(answer, []);
		await other;
		await Images.put({ id: 'img', image: createBlob(Buffer.alloc(BLOB_SIZE, 9)) });
		for (const chunk of chunks) socket.emit('message', encode(chunk));
		await fetched.blobsSettled;
		const queued = getBlobHoldStateForTesting(Images.primaryStore.rootStore, getFileId(target)).pendingReclamation;
		assert.equal(queued, false, 'the repair gave back a file another record joined');
	});

	it('keeps a repaired file a same-key record of another table joined', async () => {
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
		const fetched = await sweep;
		const structure = socket.sent.find((frame) => frame[0] === TABLE_FIXED_STRUCTURE)[1];
		socket.emit('message', encode([TABLE_FIXED_STRUCTURE, structure, Thumbs.tableId, Thumbs.tableName]));
		await new Promise((resolve) => setImmediate(resolve));
		const thumb = session.getRecord({ table: Thumbs, id: 'img', blobRepairOnly: true });
		reply(answer, []);
		await thumb;
		await Images.put({ id: 'img', image: createBlob(Buffer.alloc(BLOB_SIZE, 9)) });
		for (const chunk of chunks) socket.emit('message', encode(chunk));
		await fetched.blobsSettled;
		const queued = getBlobHoldStateForTesting(Images.primaryStore.rootStore, getFileId(target)).pendingReclamation;
		assert.equal(queued, false, 'the repair gave back a file a record of another table joined');
	});

	it('keeps a repaired file when its table cannot be found', async () => {
		const target = await storedBlob();
		await releaseIfUnreferenced(undefined, 'img', target);
		const queued = getBlobHoldStateForTesting(Images.primaryStore.rootStore, getFileId(target)).pendingReclamation;
		assert.equal(queued, false, 'a repair with no table to check queued its file for deletion');
	});

	it('keeps a repaired file that a write references again while the row is being checked', async () => {
		const target = await storedBlob();
		const rowReadBeforeTheWrite = {
			primaryStore: {
				getEntry: async () => {
					await Images.put({ id: 'img', image: target });
					return { value: {} };
				},
			},
		};
		await releaseIfUnreferenced(rowReadBeforeTheWrite, 'img', target);
		const queued = getBlobHoldStateForTesting(Images.primaryStore.rootStore, getFileId(target)).pendingReclamation;
		assert.equal(queued, false, 'a file the row references again was queued for deletion');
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

	it('ignores an answer that arrives after a timed-out request was dropped', async () => {
		const { answer, chunks } = await servedAnswer();
		const target = await storedBlob();
		unlinkSync(getFilePathForBlob(target));
		const previous = env.get(CONFIG_PARAMS.REPLICATION_BLOBTIMEOUT);
		env.setProperty(CONFIG_PARAMS.REPLICATION_BLOBTIMEOUT, 100);
		try {
			socket.close();
			socket = new Socket();
			session = replicateOverWS(socket, {}, { name: PEER, replicates: true });
			socket.emit('message', encode([NODE_NAME, PEER, DATABASE, [], buildLocalCapabilities(90_000, false, true)]));
			await until(() => socket.sent.some((frame) => frame[0] === NODE_NAME), 'the handshake');
			const structure = (await servedAnswer()) && socket.sent.find((frame) => frame[0] === TABLE_FIXED_STRUCTURE)[1];
			assert.ok(structure);
			const pending = session.getRecord({
				table: Images,
				id: 'img',
				blobRepairOnly: true,
				repairTargets: [target],
				repairVersion: answer.version,
				repairOrigin: answer.originNode,
				timeoutMs: 20,
			});
			await assert.rejects(pending, /did not answer/);
			await new Promise((resolve) => setTimeout(resolve, 300));
			reply(answer, chunks);
			await new Promise((resolve) => setTimeout(resolve, 200));
			assert.equal(await isBlobComplete(target), false, 'an answer past the grace period still wrote the file');
			assert.equal(socket.readyState, 1);
		} finally {
			env.setProperty(CONFIG_PARAMS.REPLICATION_BLOBTIMEOUT, previous);
		}
	});
});
