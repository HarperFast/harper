const fs = require('fs-extra');
const assert = require('assert');
const path = require('path');
const sinon = require('sinon');
const env_mgr = require('#src/utility/environment/environmentManager');
const { table, getDatabases, closeDatabase, resetDatabases } = require('#src/resources/databases');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const config_utils = require('#src/config/configUtils');
const copyDB = require('#src/bin/copyDb');
const hdbLogger = require('#src/utility/logging/harper_logger');
const { get: envGet } = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');

function readLogOffset() {
	const logPath = hdbLogger.getLogFilePath();
	return logPath && fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
}

function readLogSince(offset) {
	const logPath = hdbLogger.getLogFilePath();
	assert.ok(logPath && fs.existsSync(logPath), `expected hdb.log at ${logPath}`);
	return fs.readFileSync(logPath).subarray(offset).toString('utf8');
}

describe('Test database copy and compact', () => {
	const sandbox = sinon.createSandbox();
	let TestTable;
	let storage_path;
	let previous_config;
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
		previous_config = {
			storage: env_mgr.get(CONFIG_PARAMS.STORAGE_PATH),
			root: env_mgr.get(CONFIG_PARAMS.ROOTPATH),
			base: env_mgr.getHdbBasePath(),
			databases: env_mgr.get(CONFIG_PARAMS.DATABASES),
			compact: env_mgr.get(CONFIG_PARAMS.STORAGE_COMPACTONSTART),
			keepBackup: env_mgr.get(CONFIG_PARAMS.STORAGE_COMPACTONSTARTKEEPBACKUP),
			history: env_mgr.get(CONFIG_PARAMS.ANALYTICS_HISTORY),
		};
		// its store would open under the storage path this file moves and removes
		env_mgr.setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, false);
		storage_path = path.join(previous_config.root, 'copyTest');
		test_db_path = path.join(storage_path, 'copy-test.mdb');
		test_db_backup_path = path.join(previous_config.root, 'copy-test.mdb');
		delete databases.copyTest; // delete/cleanup the wrong db from memory
		env_mgr.setProperty('storage_path', storage_path);
		env_mgr.setProperty('rootPath', storage_path);
		env_mgr.setProperty(CONFIG_PARAMS.DATABASES, {});
		env_mgr.setHdbBasePath(storage_path);
		resetDatabases();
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
		if (!previous_config) return;
		try {
			await closeDatabase('copy-test', { requireClosed: true });
			if (storage_path) await fs.remove(storage_path);
			if (test_db_backup_path) await fs.remove(test_db_backup_path);
		} finally {
			env_mgr.setProperty(CONFIG_PARAMS.STORAGE_PATH, previous_config.storage);
			env_mgr.setProperty(CONFIG_PARAMS.ROOTPATH, previous_config.root);
			env_mgr.setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, previous_config.history);
			env_mgr.setProperty(CONFIG_PARAMS.DATABASES, previous_config.databases);
			env_mgr.setHdbBasePath(previous_config.base);
			env_mgr.setProperty(CONFIG_PARAMS.STORAGE_COMPACTONSTART, previous_config.compact);
			env_mgr.setProperty(CONFIG_PARAMS.STORAGE_COMPACTONSTARTKEEPBACKUP, previous_config.keepBackup);
			resetDatabases();
		}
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
		const logOffset = readLogOffset();
		await copyDB.compactOnStart();
		const stat_after = await fs.stat(path.join(storage_path, 'copy-test.mdb'));
		assert(update_config_stub.called, 'updateConfigValue should be called');
		assert(!console_error_spy.called, 'console.error should not be called');
		assert(
			stat_after.size <= stat_before_compact.size,
			'after size ' + stat_after.size + ' should not exceed before size ' + stat_before_compact.size
		);
		const compactLog = readLogSince(logOffset);
		assert.match(compactLog, /Running compact on start/);
		assert.match(compactLog, /Database copy-test before compact has a total record count of 100/);
		assert.match(compactLog, /Backing up copy-test to /);
		assert.match(compactLog, /Moving copy compacted copy-test to /);
		assert.match(compactLog, /Database copy-test after compact has a total record count of 100/);
		assert.match(compactLog, /Removed backup for database copy-test at /);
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
		let written;
		for (let index = 0; index < 10_001; index++) written = MissingFromCopy.put({ id: [false, index] });
		await written;
		// The live catalog counts this table. The copy reads the on-disk catalog and omits it.
		assert.ok(MissingFromCopy.dbisDB.removeSync('MissingFromCopy/'));
		assert.ok(await MissingFromCopy.get([false, 10_000]));
		const { ino } = await fs.stat(test_db_path);

		await copyDB.compactOnStart();

		assert.strictEqual(getDatabases()['copy-test'].MissingFromCopy, undefined);
		const retained_backups = (await fs.readdir(backup_dir)).filter((name) => name.startsWith('copy-test-'));
		assert.strictEqual(retained_backups.length, 1, 'the backup must still exist after the count mismatch');
		assert.strictEqual((await fs.stat(path.join(backup_dir, retained_backups[0]))).ino, ino);
	});

	it('Test compactOnStart compacts and overwrites DB and keeps backups', async () => {
		const logOffset = readLogOffset();
		env_mgr.setProperty('storage_compactOnStartKeepBackup', true);
		await copyDB.compactOnStart();
		const stat_after = await fs.stat(path.join(storage_path, 'copy-test.mdb'));
		assert(update_config_stub.called);
		assert(!console_error_spy.called);
		assert(stat_after.size <= stat_before_compact.size);
		const keptBackupPath = path.join(storage_path, 'backup', 'copy-test.mdb');
		assert(await fs.exists(keptBackupPath));
		const compactLog = readLogSince(logOffset);
		assert.ok(
			compactLog.includes(`Kept backup for database copy-test at ${keptBackupPath}`),
			`expected kept backup line in hdb.log, got:\n${compactLog}`
		);
	});

	it('logs skip outcomes for RocksDB and empty databases to hdb.log', async () => {
		const previousEngineEnv = process.env.HARPER_STORAGE_ENGINE;
		process.env.HARPER_STORAGE_ENGINE = 'rocksdb';
		let RocksSkipTable;
		try {
			RocksSkipTable = table({
				table: 'RocksSkipTable',
				database: 'rocks-skip-test',
				attributes: [{ name: 'id', isPrimaryKey: true }],
			});
			await RocksSkipTable.put({ id: 'keep-me' });
		} finally {
			if (previousEngineEnv === undefined) delete process.env.HARPER_STORAGE_ENGINE;
			else process.env.HARPER_STORAGE_ENGINE = previousEngineEnv;
		}
		const allDatabases = getDatabases();
		allDatabases['empty-skip-test'] = {};
		const logOffset = readLogOffset();
		try {
			await copyDB.compactOnStart();
			const compactLog = readLogSince(logOffset);
			assert.match(compactLog, /Database rocks-skip-test is RocksDB, which compacts itself, skipping/);
			assert.match(compactLog, /Couldn't find any tables in database empty-skip-test, skipping/);
			assert.strictEqual((await getDatabases()['rocks-skip-test'].RocksSkipTable.get('keep-me')).id, 'keep-me');
		} finally {
			delete getDatabases()['empty-skip-test'];
			await closeDatabase('rocks-skip-test', { requireClosed: true });
			await fs.remove(path.join(storage_path, 'rocks-skip-test'));
			resetDatabases();
		}
	});

	it('avoids duplicate compaction lines under logging.stdStreams and logging.console', async () => {
		const logRoot = path.dirname(hdbLogger.getLogFilePath());
		try {
			hdbLogger._applyLogSettingsForTests({
				rootPath: previous_config.root,
				logging: { file: true, root: logRoot, level: 'warn', stdStreams: true, console: false },
			});
			assert.strictEqual(hdbLogger.logsToStdStreams(), true);
			const stdStreamsOffset = readLogOffset();
			await copyDB.compactOnStart();
			assert.match(readLogSince(stdStreamsOffset), /Database copy-test before compact has a total record count of 100/);
			const echoedWithStdStreams = console.log
				.getCalls()
				.filter((call) => String(call.args[0]).includes('Database copy-test before compact'));
			assert.strictEqual(
				echoedWithStdStreams.length,
				0,
				'logAndEcho must not call console.log when the logger already mirrors to stdStreams'
			);

			sandbox.resetHistory();
			await closeDatabase('copy-test', { requireClosed: true });
			await fs.copy(test_db_backup_path, test_db_path, { overwrite: true });
			resetDatabases();
			hdbLogger._applyLogSettingsForTests({
				rootPath: previous_config.root,
				logging: { file: true, root: logRoot, level: 'warn', stdStreams: false, console: true },
			});
			assert.strictEqual(hdbLogger.logsToStdStreams(), false);
			const consoleOffset = readLogOffset();
			await copyDB.compactOnStart();
			const consoleLog = readLogSince(consoleOffset);
			assert.strictEqual(
				consoleLog.match(/Database copy-test before compact has a total record count of 100/g)?.length,
				1,
				`logging.console must not write a duplicate copy to hdb.log:\n${consoleLog}`
			);
			const echoedWithConsole = console.log
				.getCalls()
				.filter((call) => String(call.args[0]).includes('Database copy-test before compact'));
			assert.strictEqual(echoedWithConsole.length, 1, 'console.log should still echo once when stdStreams is false');

			const warnSpy = sandbox.spy(console, 'warn');
			const staleCopyDest = path.join(storage_path, 'database', 'copy-test-copy.mdb');
			await fs.ensureFile(staleCopyDest);
			try {
				hdbLogger._applyLogSettingsForTests({
					rootPath: previous_config.root,
					logging: { file: true, root: logRoot, level: 'error', stdStreams: true, console: false },
				});
				await copyDB.compactOnStart();
				const warned = warnSpy
					.getCalls()
					.filter((call) => String(call.args[0]).includes('Skipping compaction of database copy-test'));
				assert.strictEqual(
					warned.length,
					1,
					'level-filtered warnings must still echo to console.warn even when logging.stdStreams is true'
				);
			} finally {
				warnSpy.restore();
				await fs.remove(staleCopyDest);
			}
		} finally {
			hdbLogger.initLogSettings(true);
		}
	});

	it('reopens the writable source and removes the staged copy when backup fails', async () => {
		const backup_path = path.join(storage_path, 'backup');
		await fs.remove(backup_path);
		await fs.writeFile(backup_path, 'blocks creation of the backup directory');
		try {
			await copyDB.compactOnStart();
			assert.ok(!(await fs.pathExists(path.join(storage_path, 'database', 'copy-test-copy.mdb'))));
			const ReopenedTestTable = getDatabases()['copy-test'].TestTable;
			assert.notStrictEqual(ReopenedTestTable, TestTable);
			assert.ok((await ReopenedTestTable.get(1)).notIndexed);
			await ReopenedTestTable.put({ id: 105, name: 'After failed compaction' });
			assert.strictEqual((await ReopenedTestTable.get(105)).name, 'After failed compaction');
		} finally {
			await fs.remove(backup_path);
		}
	});

	it('skips a root also open through a symlinked storage directory', async () => {
		const alias_path = path.join(storage_path, 'alias');
		const database_configs = env_mgr.get(CONFIG_PARAMS.DATABASES);
		await fs.symlink(storage_path, alias_path, 'junction');
		try {
			env_mgr.setProperty(CONFIG_PARAMS.DATABASES, { ...database_configs, 'copy-alias': { path: alias_path } });
			resetDatabases();
			const AliasTable = getDatabases()['copy-alias'].TestTable;
			assert.notStrictEqual(AliasTable.primaryStore.rootStore, TestTable.primaryStore.rootStore);
			const alias_file = path.join(alias_path, 'copy-test.mdb');
			const { ino } = await fs.stat(test_db_path);
			assert.strictEqual((await fs.stat(alias_file)).ino, ino);

			await copyDB.compactOnStart();

			assert.strictEqual((await fs.stat(test_db_path)).ino, ino);
			assert.strictEqual(getDatabases()['copy-test'].TestTable, TestTable);
			await TestTable.put({ id: 105 });
			assert.ok(await AliasTable.get(105));
		} finally {
			await closeDatabase('copy-alias', { requireClosed: true });
			env_mgr.setProperty(CONFIG_PARAMS.DATABASES, database_configs);
			await fs.unlink(alias_path);
			resetDatabases();
		}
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
