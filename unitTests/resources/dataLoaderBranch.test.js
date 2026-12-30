const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { databases, tables, table, resolveBranchPath } = require('#src/resources/databases');
const { closeBranchAt, getOrCreateBranch, removeBranches } = require('#src/resources/branchDatabase');
const { computeRecordHash, loadDataFile, RecordProcessingError } = require('#src/resources/dataLoader');
const {
	captureSeedHashes,
	branchHashTable,
	seedBranchRecord,
	withSeedLock,
} = require('#src/resources/dataLoaderHashes');
const { transaction } = require('#src/resources/transaction');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { __setReadOnlyModeForTest } = require('#src/resources/readOnlyMode');

const database = 'seedbase';
const name = 'SeedProduct';
const app = 'seedpreview';

function load(records, branch) {
	return loadDataFile(
		{ contents: Buffer.from(JSON.stringify({ database, table: name, records })), absolutePath: '/seed.json' },
		tables,
		databases,
		branch && { applicationScope: { name: app, branches: new Map([[database, branch]]) } }
	);
}

(process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? describe.skip : describe)('Data Loader in a branch', function () {
	this.timeout(30000);
	let base;
	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
		base = table({ database, table: name, attributes: [{ name: 'sku', isPrimaryKey: true }, { name: 'label' }] });
	});
	afterEach(async () => removeBranches());

	it('checks existing seeds without writing in read-only mode', async function () {
		const branch = await getOrCreateBranch(database, app);
		const row = { sku: 'readonly', label: 'original' };
		await load([row], branch);
		__setReadOnlyModeForTest(true);
		try {
			assert.strictEqual((await load([row], branch)).status, 'skipped');
			await load([{ ...row, label: 'refused' }], branch);
		} finally {
			__setReadOnlyModeForTest(undefined);
		}
		assert.strictEqual((await branch.tables[name].get(row.sku)).label, 'original');
		await load([{ ...row, label: 'accepted' }], branch);
		assert.strictEqual((await branch.tables[name].get(row.sku)).label, 'accepted');
	});

	it('keeps invalid seed IDs on the per-record error path', async function () {
		const branch = await getOrCreateBranch(database, app);
		await load([{ sku: false }, { sku: 'valid' }], branch);
		assert.ok(await branch.tables[name].get('valid'));
	});

	it('uses fork-time hashes even if the base reseeds before the first branch load', async function () {
		const original = [
			{ sku: 'inherited', label: 'v1' },
			{ sku: 'edited', label: 'v1' },
		];
		await load(original);
		const branch = await getOrCreateBranch(database, app);
		const fork = branch.tables[name];
		await fork.patch('edited', { label: 'v2' });
		await fork.put({ sku: 'manual', label: 'v2' });
		const records = ['inherited', 'edited', 'manual'].map((sku) => ({ sku, label: 'v2' }));
		await load(records);
		await load(
			records.map(({ sku }) => ({ sku, label: 'v3' })),
			branch
		);
		assert.strictEqual((await fork.get('inherited')).label, 'v3');
		for (const sku of ['edited', 'manual']) assert.strictEqual((await fork.get(sku)).label, 'v2');
		assert.strictEqual((await base.get('inherited')).label, 'v2');

		await closeBranchAt(resolveBranchPath(database, app));
		const reopened = await getOrCreateBranch(database, app);
		assert.notStrictEqual(reopened, branch);
		await load([{ sku: 'inherited', label: 'v4' }], reopened);
		assert.strictEqual((await reopened.tables[name].get('inherited')).label, 'v4');
		await reopened.tables[name].patch('inherited', { label: 'v2' });
		await load([{ sku: 'inherited', label: 'v5' }], reopened);
		assert.strictEqual((await reopened.tables[name].get('inherited')).label, 'v2');
	});

	it('upgrades a named database legacy hash only in the branch', async function () {
		const row = { sku: 'legacy', label: 'v1' };
		await base.put({ ...row });
		const tracking = table({
			database: 'system',
			table: 'hdb_dataloader_hash',
			attributes: [
				{ name: 'id', type: 'string', isPrimaryKey: true },
				{ name: 'hash', type: 'string' },
			],
		});
		const id = database + ':' + name + ':undefined';
		await tracking.put({ id, hash: computeRecordHash(row) });
		const branch = await getOrCreateBranch(database, app);
		await load([{ ...row, label: 'v2' }], branch);
		await load([{ ...row, label: 'v3' }], branch);
		assert.strictEqual((await branch.tables[name].get('legacy')).label, 'v3');
		assert.strictEqual((await base.get('legacy')).label, 'v1');
		assert.strictEqual((await tracking.get(id)).hash, computeRecordHash(row));
	});

	it('pins hashes before the first copy batch and excludes an overlapping local seed', async function () {
		await load([{ sku: 'pinned', label: 'original' }]);
		const fork = await getOrCreateBranch(database, app);
		const tracking = databases.system.hdb_dataloader_hash;
		const key = 'f'.repeat(64);
		const first = computeRecordHash({ label: 'before' });
		await tracking.put({ id: key, hash: first });
		let reseed;
		const snapshot = await withSeedLock(base.primaryStore.rootStore, async () => {
			reseed = load([{ sku: 'pinned', label: 'after' }]);
			const captured = captureSeedHashes();
			assert.strictEqual((await base.get('pinned')).label, 'original');
			return captured;
		});
		try {
			await reseed;
			assert.strictEqual((await base.get('pinned')).label, 'after');
			await tracking.put({ id: key, hash: computeRecordHash({ label: 'after' }) });
			await snapshot.copyTo(fork.rootStore, () => {});
			assert.strictEqual((await branchHashTable(fork.rootStore, fork.tables[name]).get(key)).hash, first);
		} finally {
			snapshot.close();
			await tracking.delete(key);
		}
	});

	it('keeps the original ambiguity of a legacy key when the default table disappears', async function () {
		const shadow = table({ table: name, attributes: [{ name: 'id', isPrimaryKey: true }] });
		const row = { sku: 'ambiguous', label: 'manual' };
		await base.put({ ...row });
		await load([{ sku: 'unrelated', label: 'v1' }]);
		const tracking = databases.system.hdb_dataloader_hash;
		const id = database + ':' + name + ':undefined';
		await tracking.put({ id, hash: computeRecordHash(row) });
		const branch = await getOrCreateBranch(database, app);
		await shadow.dropTable();
		await load([{ ...row, label: 'replacement' }], branch);
		assert.strictEqual((await branch.tables[name].get(row.sku)).label, row.label);
	});

	it('recovers a committed seed before confirmation without adopting an aborted seed', async function () {
		const branch = await getOrCreateBranch(database, app);
		const target = branch.tables[name];
		const root = branch.rootStore;
		const row = { sku: 'committed', label: 'new' };
		const key = 'a'.repeat(64);
		const hash = computeRecordHash(row);
		let intent;
		await seedBranchRecord(root, target, row.sku, async (save) => {
			await save(key, hash);
			await target.put({ ...row });
			intent = root.getSync('dataLoader:' + key);
		});
		assert.strictEqual(root.getSync('dataLoader:' + key).committed, true);
		root.putSync('dataLoader:' + key, intent);
		await assert.rejects(
			seedBranchRecord(root, target, 'aborted', async (save) => {
				await save('b'.repeat(64), computeRecordHash({ sku: 'aborted', label: 'same' }));
				await target.put({ sku: 'aborted', label: 'same' });
				throw new Error('abort after intent');
			}),
			/abort after intent/
		);
		await closeBranchAt(resolveBranchPath(database, app));
		const reopened = await getOrCreateBranch(database, app);
		const hashes = branchHashTable(reopened.rootStore, reopened.tables[name]);
		const records = reopened.tables[name];
		await records.patch(row.sku, { note: 'added after the restart' });
		await records.patch(row.sku, { note: 'edited again' });
		assert.strictEqual((await hashes.get(key, await records.get(row.sku), row.sku)).hash, hash);
		assert.ok(!(await records.get('aborted')));
		await records.put({ sku: 'aborted', label: 'same' });
		assert.strictEqual((await hashes.get('b'.repeat(64), await records.get('aborted'), 'aborted')).hash, null);
	});

	it('preserves an edit committed while a branch seed is checking the row', async function () {
		const branch = await getOrCreateBranch(database, app);
		const target = branch.tables[name];
		await target.put({ sku: 'overlap', label: 'original' });
		await seedBranchRecord(branch.rootStore, target, 'overlap', async () => {
			assert.strictEqual((await target.get('overlap')).label, 'original');
			await transaction({}, () => target.patch('overlap', { label: 'user' }));
			await target.patch('overlap', { label: 'seed' });
		});
		assert.strictEqual((await target.get('overlap')).label, 'user');
	});

	it('refuses a seed when an older transaction commits its edit after the ownership read', async function () {
		const branch = await getOrCreateBranch(database, app);
		const target = branch.tables[name];
		await target.put({ sku: 'earlier', label: 'original' });
		const staged = Promise.withResolvers();
		const finish = Promise.withResolvers();
		const edit = transaction({}, async () => {
			await target.patch('earlier', { note: 'user' });
			staged.resolve();
			await finish.promise;
		});
		await staged.promise;
		await assert.rejects(
			seedBranchRecord(branch.rootStore, target, 'earlier', async (save) => {
				const row = await target.get('earlier');
				assert.strictEqual(row.label, 'original');
				finish.resolve();
				await edit;
				await save('c'.repeat(64), computeRecordHash({ sku: 'earlier', label: 'seed' }), {
					row,
					hash: computeRecordHash(row),
				});
				await target.patch('earlier', { label: 'seed' });
			}),
			/changed while checking seed ownership/
		);
		const current = await target.get('earlier');
		assert.strictEqual(current.label, 'original');
		assert.strictEqual(current.note, 'user');
		const tracking = branchHashTable(branch.rootStore, target);
		assert.strictEqual(
			tracking.get('c'.repeat(64), current, 'earlier').hash,
			computeRecordHash({ sku: 'earlier', label: 'original' })
		);
	});

	it('reads record metadata when a field is named getUpdatedTime', async function () {
		const branch = await getOrCreateBranch(database, app);
		for (const getUpdatedTime of ['first', 'second', 'third'])
			await load([{ sku: 'accessor', getUpdatedTime }], branch);
		assert.strictEqual((await branch.tables[name].get('accessor')).getUpdatedTime, 'third');
	});

	it('inserts and reseeds a composite ID in a fork', async function () {
		const branch = await getOrCreateBranch(database, app);
		const target = branch.tables[name];
		await target.put({ sku: 'region', label: 'manual' });
		for (const sku of [
			['region', 7],
			['region', [7, 8]],
		]) {
			for (const label of ['initial', 'updated']) await load([{ sku, label }], branch);
			assert.strictEqual((await target.get({ id: sku })).label, 'updated');
			assert.ok(!(await base.get({ id: sku })));
		}
		assert.strictEqual((await target.get('region')).label, 'manual');
	});

	it('reports a stalled seed batch and releases the lock after failure', async function () {
		const root = base.primaryStore.rootStore;
		await assert.rejects(
			withSeedLock(root, () => withSeedLock(root, async () => assert.fail('ran under contention'), { timeoutMs: 0 })),
			(error) => {
				const failure = new RecordProcessingError(name, error);
				assert.strictEqual(failure.statusCode, 503);
				assert.match(failure.message, /Timed out waiting for the data loader.*may have committed/);
				return true;
			}
		);
		assert.strictEqual(await withSeedLock(root, async () => 'acquired'), 'acquired');
	});

	it('keeps the previous digest after an aborted seed and unrelated edit', async function () {
		const fork = await getOrCreateBranch(database, app);
		const target = fork.tables[name];
		const row = { sku: 'retry', label: 'original' };
		await target.put({ ...row });
		const hash = computeRecordHash(row);
		const key = 'd'.repeat(64);
		fork.rootStore.putSync('dataLoader:' + key, hash);
		await assert.rejects(
			seedBranchRecord(fork.rootStore, target, row.sku, async (save) => {
				const current = await target.get(row.sku);
				await save(key, computeRecordHash({ ...row, label: 'attempted' }), { row: current, hash });
				await target.patch(row.sku, { label: 'attempted' });
				throw new Error('reject after intent');
			}),
			/reject after intent/
		);
		await target.patch(row.sku, { note: 'manual' });
		const tracking = branchHashTable(fork.rootStore, target);
		const unconfirmed = fork.rootStore.getSync('dataLoader:' + key);
		assert.strictEqual((await tracking.get(key, await target.get(row.sku), row.sku)).hash, hash);
		for (let i = 0; i < 64; i++) await target.patch(row.sku, { note: i });
		assert.strictEqual(tracking.get(key, await target.get(row.sku), row.sku).hash, hash);
		fork.rootStore.putSync('dataLoader:' + key, unconfirmed);
		assert.strictEqual(tracking.get(key, await target.get(row.sku), row.sku).hash, null);
	});
});
