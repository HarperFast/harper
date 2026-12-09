require('../testUtils');
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const { existsSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
const {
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
	worker.on('exit', (code) => fail(new Error(`fixture worker exited: ${code}`)));
	return {
		worker,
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

	/** Make the next file this thread saves share `fileId`'s hold-table slot. */
	function collideNextFile(fileId) {
		const { slot } = getBlobHoldStateForTesting(store, fileId);
		const allocator = new BigInt64Array(store.getUserSharedBuffer('blob-file-id', new ArrayBuffer(8)));
		const next = Atomics.load(allocator, 0);
		let collision = next;
		while (getBlobHoldStateForTesting(store, collision.toString(16)).slot !== slot) {
			collision++;
			assert.ok(collision - next < 1000000n, 'find a collision without allocating files');
		}
		assert.equal(Atomics.compareExchange(allocator, 0, next, collision), next);
		return collision.toString(16);
	}

	it('a write on another thread that references a different file in the same slot does not cancel it', async () => {
		const id = newId();
		const superseded = await worker.call('put', { key: id });
		await worker.call('put', { key: id }); // the worker now has the first file queued
		assert.ok(existsSync(superseded.filePath), 'the superseded file is still inside its retention window');

		const colliding = collideNextFile(superseded.fileId);
		const payload = randomBytes(20000);
		const blob = createBlob(payload);
		const otherId = newId();
		await Blobs.put({ id: otherId, blob });
		assert.equal(getFileId(blob), colliding);
		assert.equal(
			getBlobHoldStateForTesting(store, colliding).slot,
			getBlobHoldStateForTesting(store, superseded.fileId).slot
		);

		await worker.call('drain', { key: newId() });
		await waitFor(() => !existsSync(superseded.filePath), {
			timeout: 5000,
			message: 'the superseded file is reclaimed despite the colliding reference',
		});
		assert.deepEqual(Buffer.from(await (await Blobs.get(otherId)).blob.bytes()), payload);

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

		await worker.call('put', { key: id }); // supersedes on the worker, which queues the file there
		const copyId = newId();
		await Blobs.put({ id: copyId, blob: held.blob });

		await worker.call('drain', { key: newId() });
		assert.ok(existsSync(filePath), 'a file a committed record references again is kept');
		assert.deepEqual(Buffer.from(await (await Blobs.get(copyId)).blob.bytes()), payload);

		await Blobs.delete(copyId);
		await Blobs.delete(id);
	});

	it('an encoder finds a watch another thread registered in a segment it has not opened', async () => {
		// File ids no real file has. Enough of them land in one bucket to spill into the second segment.
		const base = 2 ** 40;
		let spilled;
		for (let offset = 0; !spilled && offset < 200000; offset += 2000) {
			const fileIds = Array.from({ length: 2000 }, (_, index) => (base + offset + index).toString(16));
			const { reports } = await worker.call('watch', { fileIds });
			assert.ok(reports.every((report) => report.registered));
			spilled = reports.find((report) => report.segment > 0);
		}
		assert.ok(spilled, 'a bucket of the first segment filled up');

		assert.equal((await worker.call('referenced', { fileId: spilled.fileId })).referenced, false);
		getBlobHoldStateForTesting(store, spilled.fileId).reference();
		assert.equal((await worker.call('referenced', { fileId: spilled.fileId })).referenced, true);

		await worker.call('unwatch');
		assert.equal(getBlobHoldStateForTesting(store, spilled.fileId).watches, 0);
	});
});
