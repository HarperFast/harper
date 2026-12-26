require('../testUtils');
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const { chmodSync, existsSync, statSync, unlinkSync } = require('node:fs');
const { dirname } = require('node:path');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { transaction } = require('#src/resources/transaction');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { setTxnExpiration } = require('#src/resources/LMDBTransaction');
const { waitFor } = require('../waitFor');
const {
	createBlob,
	decodeFromDatabase,
	deleteBlobAndWait,
	getBlobHoldStateForTesting,
	getFileId,
	getFilePathForBlob,
	markReplicatedBlobReceive,
	saveBlob,
	setDeletionDelay,
	useReplicatedBlobFile,
} = require('#src/resources/blob');

// not one of the databases testUtils aliases onto one path: each alias would load its own class
const DATABASE = 'blobReferenceRefusal';
const DELETION_DELAY = 50;
const CLAIMED = 1 << 20;
const LMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
const REFUSED = { name: 'BlobReclamationBusyError', code: 'BLOB_RECLAMATION_BUSY', statusCode: 503, retryable: true };

// LMDB encodes a transaction's writes at commit, and nothing pins a file for its open snapshot, so a file can be
// reclaimed under a transaction that is about to reference it. RocksDB's snapshot pins it.
describe('a write that references a reclaimed blob file', function () {
	this.timeout(60000);
	let worker;
	let Rows;
	let ids = 0;
	const newId = () => `row-${++ids}`;
	const stored = (id) => Rows.primaryStore.getEntry(id)?.value;
	const tagged = (tag) => Rows.indices.tag.getValuesCount(tag);

	function call(command, details = {}) {
		const id = ++ids;
		return new Promise((resolve, reject) => {
			const settle = (message) => {
				if (message.type !== 'blob-reclamation-reply' || message.id !== id) return;
				worker.off('message', settle);
				if (message.error) reject(new Error(message.error));
				else resolve(message.result);
			};
			worker.on('message', settle);
			worker.postMessage({ type: 'blob-reclamation-control', id, command, ...details });
		});
	}

	before(async () => {
		setupTestDBPath();
		setMainIsWorker(true);
		setDeletionDelay(DELETION_DELAY);
		Rows = table({
			database: DATABASE,
			table: 'ReferencingRows',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'tag', indexed: true },
				{ name: 'blob', type: 'Blob' },
				{ name: 'nested' },
			],
		});
		await Rows.dbisDB.committed;
		worker = new Worker(__dirname + '/fixtures/blobReclamationWorker.cjs', {
			workerData: { database: DATABASE, noServerStart: true, addPorts: [], workerIndex: 1, workerCount: 2 },
		});
		await call('init', { table: Rows.tableName, deletionDelay: DELETION_DELAY });
	});
	after(async () => {
		setDeletionDelay(500);
		await worker?.terminate();
	});

	async function seed(record = {}) {
		const id = newId();
		const blob = createBlob(randomBytes(20000));
		await Rows.put({ id, tag: `${id} old`, blob, ...record });
		return { id, filePath: getFilePathForBlob(blob), blob };
	}
	async function reclaimed(filePath) {
		if (LMDB) await waitFor(() => !existsSync(filePath), { message: 'the file is reclaimed' });
		else await delay(DELETION_DELAY * 6);
	}

	/** Rejects, and gives writes that LMDB wrongly queued ahead of the refusal time to land. */
	async function refused(commit) {
		await assert.rejects(commit, REFUSED);
		await delay(50);
	}

	/** Rewrites the row in a transaction that also writes `others` new rows, and loses its row's file while open. */
	async function rewriteAfter(remove, { others = 1, nested = false } = {}) {
		const body = randomBytes(20000);
		const id = newId();
		const blob = createBlob(body);
		await Rows.put(nested ? { id, tag: `${id} old`, nested: { files: [{ blob }] } } : { id, tag: `${id} old`, blob });
		const filePath = getFilePathForBlob(blob);
		const otherIds = Array.from({ length: others }, newId);
		const commit = transaction(async (context) => {
			const row = await Rows.get(id, context);
			await remove(id);
			await reclaimed(filePath);
			for (const otherId of otherIds) await Rows.put({ id: otherId, tag: `${id} other` }, context);
			await Rows.put({ ...row, id, tag: `${id} new` }, context);
		});
		if (LMDB) {
			await refused(commit);
			assert.equal(stored(id), undefined, 'the refused row must not be stored');
			for (const otherId of otherIds) assert.equal(stored(otherId), undefined, 'nor any other row of its transaction');
			assert.equal(tagged(`${id} other`) + tagged(`${id} new`), 0, 'nor their index entries');
			const replacement = randomBytes(20000);
			await transaction((context) => Rows.put({ id, tag: `${id} new`, blob: createBlob(replacement) }, context));
			assert.deepEqual(Buffer.from(await (await Rows.get(id)).blob.bytes()), replacement);
		} else {
			await commit;
			const row = await Rows.get(id);
			assert.deepEqual(Buffer.from(await (nested ? row.nested.files[0].blob : row.blob).bytes()), body);
			assert.equal(tagged(`${id} other`), others);
		}
		assert.equal(tagged(`${id} new`), 1);
		assert.equal(tagged(`${id} old`), 0);
	}

	// first, while no conflict has made this database's commits exclusive
	it('a row filled again with another file, at the version the transaction read, on LMDB', async function () {
		if (!LMDB) return this.skip();
		const { id, filePath } = await seed();
		const { version } = Rows.primaryStore.getEntry(id);
		const refill = createBlob(randomBytes(20000));
		await refused(
			transaction(async (context) => {
				await Rows.put({ ...(await Rows.get(id, context)), tag: `${id} new` }, context);
				await call('evict', { key: id });
				await reclaimed(filePath);
				await Rows.put({ id, tag: `${id} refilled`, blob: refill }, { timestamp: version });
				assert.equal(Rows.primaryStore.getEntry(id).version, version, 'premise: the refill has the same version');
			})
		);
		assert.equal(stored(id).tag, `${id} refilled`);
	});

	for (const [write, action, tag] of [
		['patch', (id, context) => Rows.patch(id, { tag: `${id} new` }, context), 'new'],
		['publish', (id, context) => Rows.publish(id, { tag: 'message' }, context), 'refilled'],
		['relocate', async (id, context) => (await Rows.getResource(id, context))._writeRelocate(id, {}), 'refilled'],
	])
		for (const [when, refillOptions] of [
			['at the version it read', (version) => ({ timestamp: version })],
			['at a new version', () => ({})],
		])
			it(`a ${write} keeps the file its row was filled again with, ${when}, on LMDB`, async function () {
				if (!LMDB) return this.skip();
				const { id, filePath } = await seed();
				const { version } = Rows.primaryStore.getEntry(id);
				const refill = createBlob(randomBytes(20000));
				await transaction(async (context) => {
					await action(id, context);
					await call('evict', { key: id });
					await reclaimed(filePath);
					await Rows.put({ id, tag: `${id} refilled`, blob: refill }, refillOptions(version));
				});
				assert.equal(stored(id).tag, `${id} ${tag}`);
				assert.equal(getFileId(stored(id).blob), getFileId(refill));
				assert.equal((await (await Rows.get(id)).blob.bytes()).length, 20000);
			});

	it('after another thread evicts the row', () => rewriteAfter((id) => call('evict', { key: id })));
	it('after this thread evicts the row', () =>
		rewriteAfter((id) => {
			const entry = Rows.primaryStore.getEntry(id);
			return Rows.evict(id, entry.value, entry.version);
		}));
	it('in a commit too large to be optimistic', () => rewriteAfter((id) => call('evict', { key: id }), { others: 120 }));
	it('from inside a nested value', () => rewriteAfter((id) => call('evict', { key: id }), { nested: true }));

	it('after another thread deletes the row, on LMDB', async function () {
		if (!LMDB) return this.skip(); // RocksDB orders the write by its transaction's start, before the delete
		await rewriteAfter((id) => call('delete', { key: id }));
	});

	it('in another row, after a write whose file is there', async () => {
		const kept = await seed();
		const { id, filePath, blob } = await seed();
		const copyId = newId();
		const commit = transaction(async (context) => {
			const row = await Rows.get(id, context);
			await call('evict', { key: id });
			await reclaimed(filePath);
			await Rows.put({ ...(await Rows.get(kept.id, context)), tag: `${kept.id} new` }, context);
			await Rows.put({ id: copyId, tag: 'copy', blob: row.blob }, context);
		});
		if (LMDB) {
			await refused(commit);
			assert.equal(stored(copyId), undefined);
			assert.equal(stored(kept.id).tag, `${kept.id} old`);
		} else {
			await commit;
			assert.equal((await (await Rows.get(copyId)).blob.bytes()).length, blob.size);
		}
		const { table: holds, slot } = getBlobHoldStateForTesting(Rows.primaryStore.rootStore, getFileId(kept.blob));
		assert.equal(Atomics.load(holds, slot), 0);
	});

	it('from a cache source, without storing it or failing the read, on LMDB', async function () {
		if (!LMDB) return this.skip();
		const Filled = table({
			database: DATABASE,
			table: 'FilledRows',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'tag' }, { name: 'blob', type: 'Blob' }],
		});
		let fromSource = { tag: 'first', blob: createBlob(randomBytes(20000)) };
		Filled.sourcedFrom({ get: async (id) => ({ id, ...fromSource }) });
		const storedTag = () => Filled.primaryStore.getEntry('filled')?.value?.tag;
		const unhandled = [];
		const onUnhandled = (error) => unhandled.push(error);
		process.on('unhandledRejection', onUnhandled);
		try {
			await Filled.get('filled');
			await waitFor(() => storedTag() === 'first');
			const { blob } = Filled.primaryStore.getEntry('filled').value;
			await Filled.invalidate('filled');
			await reclaimed(getFilePathForBlob(blob));

			fromSource = { tag: 'reclaimed', blob };
			assert.equal((await Filled.get('filled')).tag, 'reclaimed');
			await delay(100); // time for a fill that is wrongly stored to land
			assert.equal(storedTag(), undefined);

			fromSource = { tag: 'new', blob: createBlob(randomBytes(20000)) };
			assert.equal((await Filled.get('filled')).tag, 'new');
			await waitFor(() => storedTag() === 'new');
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
		assert.deepEqual(unhandled, []);
	});

	for (const [write, action] of [
		['put', async (row, context) => Rows.put({ ...row, tag: `${row.id} new` }, context)],
		['patch', async (row, context) => Rows.patch(row.id, { tag: `${row.id} new` }, context)],
		['publish', async (row, context) => Rows.publish(row.id, { tag: 'message' }, context)],
		['relocate', async (row, context) => (await Rows.getResource(row.id, context))._writeRelocate(row.id, {})],
	])
		it(`a ${write} is refused whole while the file it keeps is being unlinked, on LMDB`, async function () {
			if (!LMDB) return this.skip();
			const { id, blob } = await seed();
			const otherId = newId();
			const { table: holds, slot } = getBlobHoldStateForTesting(Rows.primaryStore.rootStore, getFileId(blob));
			const attempt = () =>
				transaction(async (context) => {
					await Rows.put({ id: otherId, tag: `${id} other` }, context);
					await action({ id, ...(await Rows.get(id, context)) }, context);
				});
			Atomics.sub(holds, slot, CLAIMED);
			try {
				await refused(attempt());
			} finally {
				Atomics.add(holds, slot, CLAIMED);
			}
			assert.equal(stored(otherId), undefined);
			assert.equal(stored(id).tag, `${id} old`);
			assert.deepEqual([tagged(`${id} old`), tagged(`${id} new`), tagged(`${id} other`)], [1, 0, 0]);

			await attempt();
			const changed = write === 'put' || write === 'patch' ? 1 : 0;
			assert.deepEqual([tagged(`${id} old`), tagged(`${id} new`), tagged(`${id} other`)], [1 - changed, changed, 1]);
			assert.equal(Atomics.load(holds, slot), 0, 'both attempts released their holds');
		});

	it('a patch too large to be optimistic is refused whole for a file its row gained since, on LMDB', async function () {
		if (!LMDB) return this.skip();
		const id = newId();
		await Rows.put({ id, tag: `${id} old` });
		const otherIds = Array.from({ length: 120 }, newId);
		let release;
		const commit = transaction(async (context) => {
			for (const otherId of otherIds) await Rows.put({ id: otherId, tag: `${id} other` }, context);
			await Rows.patch(id, { tag: `${id} new` }, context);
			const { fileId } = await call('put', { key: id });
			const { table: holds, slot } = getBlobHoldStateForTesting(Rows.primaryStore.rootStore, fileId);
			Atomics.sub(holds, slot, CLAIMED);
			release = () => Atomics.add(holds, slot, CLAIMED);
		});
		try {
			await refused(commit);
		} finally {
			release();
		}
		assert.equal(tagged(`${id} other`), 0);
		assert.equal(stored(id).tag, undefined);
	});

	it('a new blob that was discarded before it was stored is refused with nothing else stored', async () => {
		const otherId = newId();
		const blob = createBlob(randomBytes(20000));
		await decodeFromDatabase(() => saveBlob(blob).saving, Rows.primaryStore.rootStore);
		await deleteBlobAndWait(blob);
		await assert.rejects(
			transaction(async (context) => {
				await Rows.put({ id: otherId, tag: `${otherId} other` }, context);
				await Rows.put({ id: newId(), tag: 'discarded', blob }, context);
			}),
			/discarded/
		);
		await delay(50);
		assert.equal(stored(otherId), undefined);
		assert.equal(tagged(`${otherId} other`) + tagged('discarded'), 0);
	});

	it('a replicated write is refused only for a file that stands in for a body', async () => {
		const { id, filePath, blob } = await seed();
		unlinkSync(filePath);
		const { blob: repaired } = stored(id);
		markReplicatedBlobReceive(repaired);
		const applied = newId();
		const apply = async (blob) =>
			transaction({ sourceApply: true }, (context) => Rows.put({ id: applied, tag: 'applied', blob }, context));
		// its body is still arriving, for another row that has the same file
		await apply(repaired);
		assert.equal(getFileId(stored(applied).blob), getFileId(blob));
		await Rows.delete(applied);

		const offered = apply(useReplicatedBlobFile(createBlob(randomBytes(20000)), blob));
		if (LMDB) await refused(offered);
		else await offered;
		assert.equal(stored(applied)?.tag, LMDB ? undefined : 'applied');

		const lost = createBlob(randomBytes(20000));
		await decodeFromDatabase(() => saveBlob(lost).saving, Rows.primaryStore.rootStore);
		await deleteBlobAndWait(lost);
		// not the 503, which would replay the frame until it succeeds
		await assert.rejects(apply(lost), (error) => /discarded/.test(error.message) && error.code === undefined);
	});

	it('a refusal reaches a replicated transaction that the open-transaction monitor committed, on LMDB', async function () {
		if (!LMDB) return this.skip();
		const { id: offeredId, filePath, blob } = await seed();
		unlinkSync(filePath);
		const id = newId();
		const context = { sourceApply: true };
		setTxnExpiration(20);
		try {
			const applied = transaction(context, async () => {
				await Rows.get(offeredId, context); // the monitor watches a transaction that has read
				await Rows.put(
					{ id, tag: 'applied', blob: useReplicatedBlobFile(createBlob(randomBytes(20000)), blob) },
					context
				);
				const link = context.transaction.next;
				await waitFor(() => link.monitorCommit, { message: 'the monitor commits' });
				await link.monitorCommit.catch(() => {});
			});
			await refused(applied);
		} finally {
			setTxnExpiration(30000);
		}
		assert.equal(stored(id), undefined);
	});

	for (const conflict of [false, true])
		it(`a monitor's commit ${conflict ? 'that meets a newer row' : 'that waits for a blob'} completes, on LMDB`, async function () {
			if (!LMDB) return this.skip();
			const id = newId();
			await Rows.put({ id, tag: `${id} old` });
			const context = { sourceApply: true, timestamp: Date.now() + 1000 };
			setTxnExpiration(200); // the other write lands before the monitor commits
			try {
				await transaction(context, async () => {
					await Rows.get(id, context); // the monitor watches a transaction that has read
					const blob = conflict ? undefined : createBlob(randomBytes(20000), { saveBeforeCommit: true });
					await Rows.patch(id, { tag: `${id} new`, blob }, context);
					if (conflict) await Rows.put({ id, tag: `${id} between`, nested: 'between' }, {});
					await waitFor(() => stored(id).tag === `${id} new`, { message: 'the monitor stores the write' });
				});
			} finally {
				setTxnExpiration(30000);
			}
			assert.equal(stored(id).nested, conflict ? 'between' : undefined);
		});

	it('a row whose file cannot be looked up stays writable', async function () {
		if (process.platform === 'win32' || process.getuid() === 0) return this.skip();
		const { id, filePath } = await seed();
		const directory = dirname(filePath);
		chmodSync(directory, 0);
		try {
			assert.throws(() => statSync(filePath), { code: 'EACCES' }, 'premise');
			const row = await Rows.get(id);
			await Rows.put({ ...row, tag: `${id} new` });
		} finally {
			chmodSync(directory, 0o755);
		}
		assert.equal(stored(id).tag, `${id} new`);
	});

	it('a blob small enough to be stored in the record is written again without a file', async () => {
		const id = newId();
		const blob = createBlob(randomBytes(200));
		await Rows.put({ id, tag: `${id} old`, blob });
		assert.equal(existsSync(getFilePathForBlob(blob)), false);
		await Rows.put({ id, tag: `${id} new`, blob });
		assert.equal((await (await Rows.get(id)).blob.bytes()).length, 200);
		assert.equal(stored(id).tag, `${id} new`);
	});

	for (const others of [0, 120])
		it(`a row whose own file is missing stays writable, beside ${others} other writes`, async () => {
			const { id, filePath } = await seed();
			unlinkSync(filePath);
			await transaction(async (context) => {
				for (let i = 0; i < others; i++) await Rows.put({ id: newId() }, context);
				const row = await Rows.get(id, context);
				await Rows.put({ ...row, tag: `${id} new` }, context);
			});
			assert.equal(stored(id).tag, `${id} new`);
		});
});
