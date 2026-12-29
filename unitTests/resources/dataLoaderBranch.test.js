const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { databases, tables, table } = require('#src/resources/databases');
const { closeBranchAt, getOrCreateBranch, removeBranches } = require('#src/resources/branchDatabase');
const { computeRecordHash, loadDataFile } = require('#src/resources/dataLoader');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');

const database = 'seedbase';
const name = 'SeedProduct';
const app = 'seedpreview';

function load(records, branch) {
	return loadDataFile(
		{ contents: Buffer.from(JSON.stringify({ database, table: name, records })), absolutePath: '/seed.json' },
		tables,
		databases,
		branch && { name: app, branches: new Map([[database, branch]]) }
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

		await closeBranchAt(branch.path);
		const reopened = await getOrCreateBranch(database, app);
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
});
