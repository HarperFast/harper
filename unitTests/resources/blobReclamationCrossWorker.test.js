require('../testUtils');
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const { existsSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
const { collideNextFile } = require('./fixtures/blobSlotCollision.js');
const {
	captureBlobReclamation,
	createBlob,
	deleteBlobAndWait,
	getBlobHoldStateForTesting,
	getFileId,
	getFilePathForBlob,
	setDeletionDelay,
} = require('#src/resources/blob');

// not one of the databases testUtils aliases onto one path: each alias would load its own class
const DATABASE = 'blobReclamationWorkers';
const CONTROL = 'blob-reclamation-control';
const REPLY = 'blob-reclamation-reply';
// long enough for the other thread's write to land inside the window, short enough to drain promptly
const DELETION_DELAY = 400;

function fixtureWorker() {
	const worker = new Worker(__dirname + '/fixtures/blobReclamationWorker.cjs', {
		workerData: { database: DATABASE, noServerStart: true, addPorts: [], workerIndex: 1, workerCount: 2 },
	});
	let nextId = 0;
	const pending = new Map();
	worker.on('message', (message) => {
		if (message.type !== REPLY) return;
		pending.get(message.id)?.(message.error ? new Error(message.error) : null, message.result);
	});
	const fail = (error) => {
		for (const settle of pending.values()) settle(error);
	};
	worker.on('error', fail);
	const exited = new Promise((resolve) => worker.on('exit', resolve));
	worker.on('exit', (code) => fail(new Error(`fixture worker exited: ${code}`)));
	return {
		worker,
		exited,
		call(command, details = {}) {
			const id = ++nextId;
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => pending.get(id)?.(new Error(`worker command timed out: ${command}`)), 30000);
				pending.set(id, (error, result) => {
					clearTimeout(timer);
					pending.delete(id);
					if (error) reject(error);
					else resolve(result);
				});
				worker.postMessage({ type: CONTROL, id, command, ...details });
			});
		},
	};
}

// The worker thread supersedes a blob file, so the reclamation is queued there, while this thread's
// writes are the "other worker" whose encodes reach it only through the store's shared memory (#5309).
describe('blob reclamation across worker threads', function () {
	this.timeout(60000);
	let worker;
	let Blobs;
	let store;
	let ids = 0;
	const newId = () => `row-${++ids}`;

	before(async () => {
		setupTestDBPath();
		setMainIsWorker(true);
		setDeletionDelay(DELETION_DELAY);
		Blobs = table({
			database: DATABASE,
			table: 'ReclaimedBlobs',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'blob', type: 'Blob' },
			],
		});
		store = Blobs.primaryStore.rootStore;
		await Blobs.dbisDB.committed;
		worker = fixtureWorker();
		await worker.call('init', { table: Blobs.tableName, deletionDelay: DELETION_DELAY });
	});
	after(async () => {
		setDeletionDelay(500);
		await worker?.worker.terminate();
	});

	it('a write on another thread that references a different file in the same slot does not cancel it', async () => {
		const id = newId();
		const superseded = await worker.call('put', { key: id });
		// held, so nothing but a cancellation can decide the reclamation before the colliding write lands
		const { table: holds, slot } = getBlobHoldStateForTesting(store, superseded.fileId);
		Atomics.add(holds, slot, 1);
		let held = true;
		const otherId = newId();
		const payload = randomBytes(20000);
		const blob = createBlob(payload);
		try {
			await worker.call('put', { key: id });
			const colliding = collideNextFile(store, superseded.fileId);
			await Blobs.put({ id: otherId, blob });
			assert.equal(getFileId(blob), colliding);
			assert.equal(getBlobHoldStateForTesting(store, colliding).slot, slot);
			assert.ok(existsSync(superseded.filePath));

			Atomics.sub(holds, slot, 1);
			held = false;
			await waitFor(() => !existsSync(superseded.filePath), {
				timeout: 8000,
				message: 'the superseded file is reclaimed despite the colliding reference',
			});
			assert.deepEqual(Buffer.from(await (await Blobs.get(otherId)).blob.bytes()), payload);
		} finally {
			if (held) Atomics.sub(holds, slot, 1);
		}

		await Blobs.delete(otherId);
		await deleteBlobAndWait(blob);
	});

	it('a write on another thread that references the same file again still cancels it', async () => {
		const id = newId();
		const payload = randomBytes(20000);
		await Blobs.put({ id, blob: createBlob(payload) });
		// resolved before the supersession, the way a request on this thread would hold it
		const held = await Blobs.get(id);
		const filePath = getFilePathForBlob(held.blob);
		// held, so the worker cannot reclaim the file before this thread's write has landed
		const { table: holds, slot } = getBlobHoldStateForTesting(store, getFileId(held.blob));
		Atomics.add(holds, slot, 1);
		const copyId = newId();
		try {
			await worker.call('put', { key: id });
			await Blobs.put({ id: copyId, blob: held.blob });
		} finally {
			Atomics.sub(holds, slot, 1);
		}

		await worker.call('drain', { key: newId() });
		assert.ok(existsSync(filePath), 'a file a committed record references again is kept');
		assert.deepEqual(Buffer.from(await (await Blobs.get(copyId)).blob.bytes()), payload);

		await Blobs.delete(copyId);
		await Blobs.delete(id);
	});

	it('a write on another thread between a capture and its release keeps the captured file', async () => {
		const id = newId();
		const blob = createBlob(randomBytes(20000));
		await Blobs.put({ id, blob });
		const filePath = getFilePathForBlob(blob);
		const state = getBlobHoldStateForTesting(store, getFileId(blob));
		const release = captureBlobReclamation({ blob });
		const copyId = newId();
		await worker.call('copy', { key: copyId, fromKey: id });
		release();
		assert.equal(state.pendingReclamation, false);
		assert.equal(state.watches, 0);
		assert.ok(existsSync(filePath));

		await Blobs.delete(copyId);
		await Blobs.delete(id);
	});

	it('a worker that exits withdraws its watches', async () => {
		const exiting = fixtureWorker();
		try {
			await exiting.call('init', { table: Blobs.tableName, deletionDelay: DELETION_DELAY });
			const fileId = (2 ** 44 + 5309).toString(16);
			const { reports } = await exiting.call('watch', { fileIds: [fileId] });
			assert.equal(reports[0].registered, true);
			const state = getBlobHoldStateForTesting(store, fileId);
			assert.equal(state.watches, 1);
			await exiting.call('exit');
			await exiting.exited;
			assert.equal(state.watches, 0);
		} finally {
			await exiting.worker.terminate();
		}
	});

	it('an encoder finds a watch another thread registered in a segment it has not opened', async () => {
		const id = newId();
		const payload = randomBytes(20000);
		await Blobs.put({ id, blob: createBlob(payload) });
		const held = await Blobs.get(id);
		const fileId = getFileId(held.blob);
		const filePath = getFilePathForBlob(held.blob);

		// File ids no real file has: enough to fill every bucket of the first segment on the worker.
		const base = 2 ** 40;
		const fileIds = Array.from({ length: 16384 }, (_, index) => (base + index).toString(16));
		// held, so the worker cannot reclaim the file before this thread's writes are done
		const { table: holds, slot } = getBlobHoldStateForTesting(store, fileId);
		const copyId = newId();
		let holding = false;
		try {
			const { reports } = await worker.call('watch', { fileIds });
			assert.ok(reports.every((report) => report.registered));
			assert.ok(reports.some((report) => report.segment > 0));
			Atomics.add(holds, slot, 1);
			holding = true;
			await worker.call('put', { key: id });
			const watched = (await worker.call('watch', { fileIds: [fileId] })).reports[0];
			assert.ok(watched.segment > 0, 'the file is watched outside the first segment');

			// this thread has not attached that segment; while it cannot, a write that keeps the file is refused
			const getUserSharedBuffer = store.getUserSharedBuffer;
			store.getUserSharedBuffer = function (key, ...rest) {
				if (String(key).startsWith('blob-watch-segment:')) throw new Error('segment unavailable');
				return getUserSharedBuffer.call(this, key, ...rest);
			};
			try {
				await assert.rejects(async () => Blobs.put({ id: copyId, blob: held.blob }), {
					code: 'BLOB_RECLAMATION_BUSY',
				});
			} finally {
				store.getUserSharedBuffer = getUserSharedBuffer;
			}
			assert.equal(Blobs.primaryStore.getEntry(copyId), undefined);

			await Blobs.put({ id: copyId, blob: held.blob });
			assert.equal((await worker.call('referenced', { fileId })).referenced, true);
			Atomics.sub(holds, slot, 1);
			holding = false;
			await worker.call('drain', { key: newId() });
			assert.ok(existsSync(filePath), 'a file a committed record references again is kept');
			assert.deepEqual(Buffer.from(await (await Blobs.get(copyId)).blob.bytes()), payload);
		} finally {
			if (holding) Atomics.sub(holds, slot, 1);
			await worker.call('unwatch');
		}
		assert.equal(getBlobHoldStateForTesting(store, fileIds[0]).watches, 0);
		await Blobs.delete(copyId);
		await Blobs.delete(id);
	});
});
