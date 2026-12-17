require('../testUtils');
const assert = require('node:assert');
const { copyFileSync, mkdirSync, readdirSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { setupTestDBPath } = require('../testUtils');
const {
	table,
	getDatabaseCatalog,
	openRestoredGeneration,
	closeRestoredGeneration,
	RECORD_HEADERS_KEY,
} = require('#src/resources/databases');
const databasesModule = require('#src/resources/databases');
const { asBinary } = require('#src/resources/asBinary');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { headerlessPrimaryValues } = require('../recordHeaderCheck');

describe('the stamp that lets compactions decide from primary values (RocksDB)', () => {
	if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') return;
	const attributes = () => [{ name: 'id', isPrimaryKey: true }, { name: 'tag' }];
	let addonBuilt;

	// File by file: RocksDB may delete an obsolete file of the open database while it is being copied.
	function copyDatabaseFiles(from, to) {
		mkdirSync(to, { recursive: true });
		for (const entry of readdirSync(from, { withFileTypes: true })) {
			if (entry.isDirectory()) copyDatabaseFiles(join(from, entry.name), join(to, entry.name));
			else {
				try {
					copyFileSync(join(from, entry.name), join(to, entry.name));
				} catch (error) {
					if (error.code !== 'ENOENT') throw error;
				}
			}
		}
	}

	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		const Probe = table({ table: 'Probe', database: 'recordHeaderStampProbe', attributes: attributes() });
		addonBuilt = Probe.primaryStore.recordFilter !== undefined;
	});

	it('is put on a database before its first table, and its primary stores then open with a filter', function () {
		const First = table({ table: 'First', database: 'recordHeaderStamp', attributes: attributes() });
		assert.strictEqual(getDatabaseCatalog('recordHeaderStamp').getSync(RECORD_HEADERS_KEY), true);
		if (!addonBuilt) this.skip();
		assert.ok(First.primaryStore.recordFilter);
	});

	it('is never added to a database that already has a table, whose primary stores open without a filter', () => {
		table({ table: 'Earlier', database: 'recordHeaderUnstamped', attributes: attributes() });
		const catalog = getDatabaseCatalog('recordHeaderUnstamped');
		// what a database made by an earlier release looks like
		catalog.removeSync(RECORD_HEADERS_KEY);
		const Later = table({ table: 'Later', database: 'recordHeaderUnstamped', attributes: attributes() });
		assert.strictEqual(Later.primaryStore.recordFilter, undefined);
		assert.strictEqual(catalog.getSync(RECORD_HEADERS_KEY), undefined);
	});

	it('holds for every way a table stores a record', async () => {
		const database = 'recordHeaderWrites';
		const Plain = table({ table: 'Plain', database, attributes: attributes(), audit: true });
		const Indexed = table({
			table: 'Indexed',
			database,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'tag', indexed: true },
			],
		});
		for (const Table of [Plain, Indexed]) {
			await Table.put({ id: 'put', tag: 'a' });
			await Table.put({ id: 'expiring', tag: 'a' }, { expiresAt: Date.now() + 60_000 });
			await Table.put({ id: 'patched', tag: 'a' });
			await Table.patch('patched', { tag: 'b' });
			await Table.put({ id: 'deleted', tag: 'a' });
			await Table.delete('deleted');
			await Table.put({ id: 'invalidated', tag: 'a' });
			await Table.invalidate('invalidated');
			await Table.publish('published', { tag: 'message' });
			await Table.put({ id: 'large', tag: 'x'.repeat(5000) });
			await Table.put({ id: 7, tag: 'numeric id' });
			await Table.put({ id: ['compound', 1], tag: 'array id' });
		}
		assert.ok(Plain.primaryStore.getBinarySync('put'), 'the check reads stored values');
		assert.deepStrictEqual(headerlessPrimaryValues(databasesModule, { Plain, Indexed }), []);
	});

	it('is checked: a primary value stored without the header is reported', async () => {
		const Checked = table({ table: 'Checked', database: 'recordHeaderChecked', attributes: attributes() });
		await Checked.put({ id: 'headered', tag: 'a' });
		// a classic-structure record as an earlier migration stored one with no version
		Checked.primaryStore.putSync('headerless', asBinary(Buffer.from([0x82, 0xa2, 0x69, 0x64, 0x01, 0xa1, 0x74, 0x02])));
		try {
			assert.deepStrictEqual(headerlessPrimaryValues(databasesModule, { Checked }), ['Checked: "headerless"']);
		} finally {
			// the same check runs on this file's databases when it ends
			Checked.primaryStore.removeSync('headerless');
		}
		assert.deepStrictEqual(headerlessPrimaryValues(databasesModule, { Checked }), []);
	});

	it("gives no filter to a restore's proof copy, which nothing may be removed from", async () => {
		const Source = table({ table: 'Proven', database: 'recordHeaderProof', attributes: attributes() });
		await Source.put({ id: 'a', tag: 'a' });
		const rootStore = Source.primaryStore.rootStore;
		await rootStore.flush();
		const copy = `${rootStore.path}-proof-copy`;
		copyDatabaseFiles(rootStore.path, copy);
		try {
			const generation = openRestoredGeneration(copy, 'recordHeaderProof');
			try {
				assert.strictEqual(generation.rootStore.dbisDb.getSync(RECORD_HEADERS_KEY), true);
				assert.strictEqual(generation.tables.Proven.primaryStore.recordFilter, undefined);
			} finally {
				closeRestoredGeneration(copy, generation);
			}
		} finally {
			rmSync(copy, { recursive: true, force: true });
		}
	});
});
