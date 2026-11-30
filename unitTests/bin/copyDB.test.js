const fs = require('fs-extra');
const assert = require('assert');
const path = require('path');
const sinon = require('sinon');
const env_mgr = require('#src/utility/environment/environmentManager');
const { table, getDatabases, closeDatabase, resetDatabases } = require('#src/resources/databases');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const config_utils = require('#src/config/configUtils');
const copyDB = require('#src/bin/copyDb');
const { get: envGet } = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');

describe('Test database copy and compact', () => {
	const sandbox = sinon.createSandbox();
	let TestTable;
	let storage_path;
	let storage_before_test;
	let root_before_test;
	let keep_backup_before_test;
	let stat_before_compact;
	let console_error_spy;
	let update_config_stub;
	let test_db_path;
	let test_db_backup_path;
	// HARPER_STORAGE_ENGINE is how `test:unit:lmdb` selects the engine; gating on the config value
	// alone (unset under mocha) skipped this whole suite in every run.
	if ((process.env.HARPER_STORAGE_ENGINE || envGet(CONFIG_PARAMS.STORAGE_ENGINE)) !== 'lmdb') return;
	before(async function () {
		console_error_spy = sandbox.spy(console, 'error');
		sandbox.spy(console, 'log');
		update_config_stub = sandbox.stub(config_utils, 'updateConfigValue');
		storage_before_test = env_mgr.get('storage_path');
		root_before_test = env_mgr.get(CONFIG_PARAMS.ROOTPATH);
		keep_backup_before_test = env_mgr.get(CONFIG_PARAMS.STORAGE_COMPACTONSTARTKEEPBACKUP);
		storage_path = path.join(root_before_test, 'copyTest');
		test_db_path = path.join(storage_path, 'copy-test.mdb');
		test_db_backup_path = path.join(root_before_test, 'copy-test.mdb');
		delete databases.copyTest; // delete/cleanup the wrong db from memory
		env_mgr.setProperty('storage_path', storage_path);
		env_mgr.setProperty('rootPath', storage_path);
		setMainIsWorker(true);
		let value = '';
		for (let x = 0; x < 100; x++) {
			value += 'Duke is a male title either of a monarch ruling over a duchy, or of a member of royalty, or nobility.';
		}

		TestTable = table({
			table: 'TestTable',
			database: 'copy-test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'name', indexed: true },
				{ name: 'about', indexed: true },
				{ name: 'notIndexed' },
			],
		});

		let last;
		for (let i = 0; i < 100; i++) {
			last = TestTable.put({
				id: i,
				name: 'His Royal Highness Duke of Denver Harper DB ',
				about: value,
				notIndexed: 'I am a non-indexed value',
			});
		}

		await last;

		stat_before_compact = await fs.stat(test_db_path);
		await fs.copy(test_db_path, test_db_backup_path);
	});

	beforeEach(async () => {
		sandbox.resetHistory();
		await closeDatabase('copy-test', { requireClosed: true });
		await fs.copy(test_db_backup_path, test_db_path, { overwrite: true });
		resetDatabases();
		TestTable = getDatabases()['copy-test'].TestTable;
		env_mgr.setProperty(CONFIG_PARAMS.STORAGE_COMPACTONSTARTKEEPBACKUP, false);
		delete databases.copyTest; // delete/cleanup the wrong db from memory
	});

	after(async () => {
		sandbox.restore();
		await closeDatabase('copy-test', { requireClosed: true });
		await fs.remove(storage_path);
		await fs.remove(test_db_backup_path);
		env_mgr.setProperty('storage_path', storage_before_test);
		env_mgr.setProperty(CONFIG_PARAMS.ROOTPATH, root_before_test);
		env_mgr.setProperty(CONFIG_PARAMS.STORAGE_COMPACTONSTARTKEEPBACKUP, keep_backup_before_test);
		resetDatabases();
	});

	it('Test copyDB copies and compacts a DB', async () => {
		const compacted_db = path.join(storage_path, 'db-copy.mdb');
		await copyDB.copyDb('copy-test', compacted_db, { blobs: 'copy' });
		await TestTable.put(105, {
			// should not be written
			id: 105,
			name: 'Should not be written',
			about: 'about',
			notIndexed: 'I am a non-indexed value',
		});
		const stat_after = await fs.stat(compacted_db);
		// The copy carries the audit log now that it goes to the target environment instead of back
		// into the source (harper#2048), so it is about the size of the source rather than a fraction
		// of it — the size drop this used to assert was the audit log being silently dropped.
		assert(
			stat_after.size <= stat_before_compact.size,
			`Compacted copy (${stat_after.size}) should not exceed the source (${stat_before_compact.size})`
		);
		assert(!(await TestTable.get(105)));
		let matches = [];
		for await (let entry of TestTable.search([{ name: 'about', value: 'about' }])) matches.push(entry);
		assert.equal(matches.length, 0);
		await fs.remove(compacted_db);
		await fs.remove(compacted_db + '-lock');
	});

	it('Test compactOnStart compacts and overwrites DB', async () => {
		await copyDB.compactOnStart();
		const stat_after = await fs.stat(path.join(storage_path, 'copy-test.mdb'));
		assert(update_config_stub.called, 'updateConfigValue should be called');
		assert(!console_error_spy.called, 'console.error should not be called');
		assert(
			stat_after.size <= stat_before_compact.size,
			'after size ' + stat_after.size + ' should not exceed before size ' + stat_before_compact.size
		);
		const ReopenedTestTable = getDatabases()['copy-test'].TestTable;
		let readable = 0;
		for (let i = 0; i < 100; i++) if ((await ReopenedTestTable.get(i))?.notIndexed) readable++;
		assert.equal(readable, 100, 'every record should still be readable after compaction');
		await ReopenedTestTable.put({ id: 105, name: 'After compaction' });
		const search = async () => {
			const ids = [];
			for await (const entry of ReopenedTestTable.search({
				conditions: [{ attribute: 'name', value: 'After compaction' }],
			}))
				ids.push(entry.id);
			return ids;
		};
		assert.deepStrictEqual(await search(), [105]);
		await ReopenedTestTable.delete(105);
		assert.deepStrictEqual(await search(), []);
	});

	it('keeps the pre-compaction backup when the replacement has fewer records', async () => {
		const backup_dir = path.join(storage_path, 'backup');
		const MissingFromCopy = table({
			table: 'MissingFromCopy',
			database: 'copy-test',
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		await MissingFromCopy.put({ id: 'source-only' });
		// The live catalog counts this table. The copy reads the on-disk catalog and omits it.
		assert.ok(MissingFromCopy.dbisDB.removeSync('MissingFromCopy/'));
		assert.strictEqual((await MissingFromCopy.getRecordCount()).recordCount, 1);
		const { ino } = await fs.stat(test_db_path);

		await copyDB.compactOnStart();

		assert.strictEqual(getDatabases()['copy-test'].MissingFromCopy, undefined);
		const retained_backups = (await fs.readdir(backup_dir)).filter((name) => name.startsWith('copy-test-'));
		assert.strictEqual(retained_backups.length, 1, 'the backup must still exist after the count mismatch');
		assert.strictEqual((await fs.stat(path.join(backup_dir, retained_backups[0]))).ino, ino);
	});

	it('Test compactOnStart compacts and overwrites DB and keeps backups', async () => {
		env_mgr.setProperty('storage_compactOnStartKeepBackup', true);
		await copyDB.compactOnStart();
		const stat_after = await fs.stat(path.join(storage_path, 'copy-test.mdb'));
		assert(update_config_stub.called);
		assert(!console_error_spy.called);
		assert(stat_after.size <= stat_before_compact.size);
		assert(await fs.exists(path.join(storage_path, 'backup', 'copy-test.mdb')));
	});

	it('does not delete a database whose name matches another database compaction target', async () => {
		const root_path_before = env_mgr.get(CONFIG_PARAMS.ROOTPATH);
		const collision_root = path.join(storage_path, 'collision-root');
		const collision_storage_path = path.join(collision_root, 'database');
		const collision_path = path.join(collision_storage_path, 'collision-source-copy.mdb');
		env_mgr.setProperty(CONFIG_PARAMS.ROOTPATH, collision_root);
		env_mgr.setProperty(CONFIG_PARAMS.STORAGE_PATH, collision_storage_path);
		resetDatabases();
		try {
			const CollisionSourceTable = table({
				table: 'SourceTable',
				database: 'collision-source',
				attributes: [{ name: 'id', isPrimaryKey: true }],
			});
			const CollisionTable = table({
				table: 'CollisionTable',
				database: 'collision-source-copy',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
			});
			await CollisionSourceTable.put({ id: 'source' });
			await CollisionTable.put({ id: 'preserved', value: 'must survive compaction' });
			assert.ok(getDatabases()['collision-source-copy'], 'the colliding database should be registered by name');
			const bytes_before = await fs.readFile(collision_path);

			await copyDB.compactOnStart();

			assert.ok(await fs.exists(collision_path), 'the registered copy-target database should remain on disk');
			assert.ok(
				(await fs.readFile(collision_path)).equals(bytes_before),
				'the registered copy-target database should remain byte-identical'
			);
		} finally {
			env_mgr.setProperty(CONFIG_PARAMS.ROOTPATH, root_path_before);
			env_mgr.setProperty(CONFIG_PARAMS.STORAGE_PATH, storage_path);
			resetDatabases();
		}
	});
});
