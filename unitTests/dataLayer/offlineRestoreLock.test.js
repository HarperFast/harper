'use strict';

const assert = require('node:assert');
const { spawn } = require('node:child_process');
const { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const { isolatedInstall } = require('./fixtures/isolatedInstall.js');
const { waitFor } = require('../waitFor.js');

const describeUnlessLmdb = process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? describe.skip : describe;
const NAME = 'offline_restore_lock';
const modules = {
	restoreArchive: require.resolve('#src/dataLayer/restoreArchive'),
	offlineRestoreLock: require.resolve('#src/dataLayer/offlineRestoreLock'),
	archiveExtractionLock: require.resolve('#src/dataLayer/archiveExtractionLock'),
	archiveStaging: require.resolve('#src/dataLayer/archiveStaging'),
	restorePublication: require.resolve('#src/dataLayer/restorePublication'),
	harper: require.resolve('#src/bin/harper'),
};

// on Windows the restore's staging under this fixture's temp root passes MAX_PATH (#5618)
const PUBLISHES = process.platform !== 'win32';

// #5610: each process is a fresh one on an install of its own, as the CLI and the server are
describeUnlessLmdb('offline archive restore and Harper startup', function () {
	this.timeout(120000);
	let install;
	let archive;
	let gate;
	let resumeGate;
	let restoring;

	beforeEach(async function () {
		install = isolatedInstall();
		archive = join(install.root, `${NAME}.tar.gz`);
		gate = join(install.root, 'archive-gate');
		resumeGate = join(install.root, 'resume-gate');
		await install.runToReport(`
			const { pipeline } = require('node:stream/promises');
			const { createWriteStream } = require('node:fs');
			const fixture = require(paths.fixture);
			await require(paths.mountHdb).default(require(paths.env).getHdbBasePath());
			await fixture.writeRecords(${JSON.stringify(NAME)}, [['alpha', { n: 1 }]]);
			const Records = fixture.recordsTable(${JSON.stringify(NAME)});
			const stream = require(paths.rocksdbBackup).createBackupStream(Records.primaryStore.rootStore, ${JSON.stringify(NAME)}, true);
			await pipeline(stream, createWriteStream(${JSON.stringify(archive)}));
			await fixture.writeRecords(${JSON.stringify(NAME)}, [['after-archive', { kept: true }]]);
			report({});
		`);
	});

	afterEach(async function () {
		// a restore left waiting on its archive would hold the install open
		if (restoring) {
			writeFileSync(resumeGate, '');
			writeFileSync(gate, '');
			await restoring.catch(() => {});
			restoring = undefined;
		}
		install?.remove();
	});

	/** `harper restore_backup file=` with Harper stopped, its archive read only once the gate file exists. */
	function startOfflineRestore() {
		return install.run(`
			const fs = require('node:fs');
			const { Readable } = require('node:stream');
			const createReadStream = fs.createReadStream;
			fs.createReadStream = (path, ...rest) => {
				if (path !== ${JSON.stringify(archive)}) return createReadStream(path, ...rest);
				const stream = new Readable({ read() {} });
				const poll = setInterval(() => {
					if (!fs.existsSync(${JSON.stringify(gate)})) return;
					clearInterval(poll);
					stream.push(fs.readFileSync(path));
					stream.push(null);
				}, 20);
				return stream;
			};
			// the source lane's restoreArchive.ts imports it by name
			require('node:module').syncBuiltinESMExports();
			try {
				const result = await require(${JSON.stringify(modules.restoreArchive)}).restoreArchiveOffline(
					{ database: ${JSON.stringify(NAME)} },
					${JSON.stringify(archive)}
				);
				report({ result });
			} catch (error) {
				report({ error: error.message, statusCode: error.statusCode });
			}
		`);
	}

	/** An offline archive restore that claimed the database and died before its marker. */
	function claimThenDie() {
		return install.runToReport(`
			const { createReadStream } = require('node:fs');
			const { basename } = require('node:path');
			const restoreArchive = require(${JSON.stringify(modules.restoreArchive)});
			const { acquireRestoreLock, releaseRestoreLock } = require(paths.restoreMarker);
			const { newRestoreReceipt, writeRestoreReceipt } = require(paths.restoreReceipt);
			const { backupDirForDatabase } = require(paths.rocksdbBackup);
			const name = ${JSON.stringify(NAME)};
			const { databaseDir, blobRoots } = restoreArchive.archiveTarget(name, { offline: true });
			const { stagingDir } = await restoreArchive.stageArchive(() => createReadStream(${JSON.stringify(archive)}), {
				databaseName: name,
				databaseDir,
				blobRoots,
				acceptIncompatible: false,
				restoredFrom: ${JSON.stringify(archive)},
			});
			await restoreArchive.restoreStagedArchive(
				{ databaseName: name, databaseDir, stagingId: basename(stagingDir), acceptUnverifiedBlobs: false },
				async (staged) => {
					const lock = acquireRestoreLock(databaseDir);
					try {
						writeRestoreReceipt(lock, {
							...newRestoreReceipt({
								route: 'offline',
								state: 'applying',
								database: name,
								database_path: databaseDir,
								source_database: name,
								backup_dir: backupDirForDatabase(name),
								source_kind: 'staged_tree',
								staging_dir: staged.stagingDir,
								restored_from: staged.restoredFrom,
								archive_sha256: staged.archiveSha256,
								options: { accept_unverified_blobs: false, accept_incompatible_backup: false },
							}),
							attempts: 1,
						});
					} finally {
						releaseRestoreLock(lock);
					}
				}
			);
			report({ stagingDir });
		`);
	}

	/**
	 * `harper restore_backup resume=true` with Harper stopped, held at its first read of the receipt and again
	 * past the publish's first await, where a resume that did not await the publish has already let go.
	 */
	function startOfflineResume(paused) {
		return install.run(`
			const fs = require('node:fs');
			const receipt = require(paths.restoreReceipt).restoreReceiptPath(
				require(paths.databases).resolveDatabasePath(${JSON.stringify(NAME)})
			);
			const gates = [${JSON.stringify(resumeGate)}, ${JSON.stringify(gate)}];
			const readFileSync = fs.readFileSync;
			let reads = 0;
			fs.readFileSync = function (path, ...rest) {
				const content = readFileSync.call(this, path, ...rest);
				if (path === receipt && reads < gates.length) {
					const opens = gates[reads++];
					fs.writeFileSync(${JSON.stringify(paused)} + reads, '');
					const sleeper = new Int32Array(new SharedArrayBuffer(4));
					while (!fs.existsSync(opens)) Atomics.wait(sleeper, 0, 0, 20);
				}
				return content;
			};
			require('node:module').syncBuiltinESMExports();
			try {
				const result = await require(${JSON.stringify(modules.restoreArchive)}).resumeArchiveRestoreOffline(
					${JSON.stringify(NAME)}
				);
				report({ result });
			} catch (error) {
				report({ error: error.message, statusCode: error.statusCode });
			}
		`);
	}

	function startHarper() {
		return install.runToReport(`
			const refusal = require(${JSON.stringify(modules.offlineRestoreLock)}).holdServerAdmission();
			if (refusal === undefined) {
				await require(${JSON.stringify(modules.restorePublication)}).finishCommittedRestoresBeforeStartup();
				await require(${JSON.stringify(modules.archiveExtractionLock)}).releaseStaleExtractionLock();
				require(${JSON.stringify(modules.archiveStaging)}).sweepStagingAtStartup();
			}
			report({ refusal: refusal ?? null });
		`);
	}

	function extractionOwner() {
		const path = join(install.root, '.restore-extraction.lock');
		return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
	}

	function extracting() {
		return waitFor(
			() => {
				const owner = extractionOwner();
				return owner?.areas.every((area) => existsSync(area)) && owner;
			},
			{ timeout: 30000 }
		);
	}

	function offlineRestoreRecords() {
		return readdirSync(install.root).filter((name) => /^\.restore-offline\..*\.json$/.test(name));
	}

	function readAlpha() {
		return install.runToReport(`
			const fixture = require(paths.fixture);
			report({
				alpha: (await fixture.readRecord(${JSON.stringify(NAME)}, 'alpha')) ?? null,
				afterArchive: (await fixture.readRecord(${JSON.stringify(NAME)}, 'after-archive')) ?? null,
			});
		`);
	}

	it('refuses to start, naming the restore, while it extracts, and the restore then publishes', async function () {
		restoring = startOfflineRestore();
		const owner = await extracting();

		const { refusal } = await startHarper();

		assert.match(refusal, new RegExp(`offline restore_backup of database '${NAME}' \\(recorded pid ${owner.pid}\\)`));
		for (const area of owner.areas) assert.ok(existsSync(area), `${area} survives the refused start`);
		assert.deepStrictEqual(extractionOwner(), owner);
		writeFileSync(gate, '');
		const { report } = await restoring;
		if (PUBLISHES) {
			assert.strictEqual(report.error, undefined, report.error);
			assert.strictEqual(report.result.restored_from, archive);
			assert.deepStrictEqual(await readAlpha(), { alpha: { n: 1 }, afterArchive: null });
		}
		assert.deepStrictEqual(offlineRestoreRecords(), []);
		assert.strictEqual((await startHarper()).refusal, null);
	});

	it('makes `harper run` exit with that refusal, leaving the restore its staging', async function () {
		restoring = startOfflineRestore();
		const owner = await extracting();
		const home = join(install.root, 'home');
		mkdirSync(home);
		const env = { ...process.env, ROOTPATH: install.root, HOME: home, USERPROFILE: home };
		delete env.STORAGE_PATH;
		delete env.SCHEMAS_DATA_PATH;
		const harper = spawn(process.execPath, [...process.execArgv, modules.harper, 'run'], {
			cwd: install.root,
			env,
			// bounds the wait on 'close' below
			timeout: 60000,
			killSignal: 'SIGKILL',
		});
		let output = '';
		harper.stdout.on('data', (data) => (output += data));
		harper.stderr.on('data', (data) => (output += data));
		const code = await new Promise((resolve, reject) => {
			harper.once('error', reject);
			harper.once('close', (exitCode, signal) => resolve(exitCode ?? signal));
		});

		const text = stripVTControlCharacters(output).slice(-2000);
		assert.match(text, new RegExp(`offline restore_backup of database '${NAME}'`));
		assert.strictEqual(code, 1);
		for (const area of owner.areas) assert.ok(existsSync(area), area);
		writeFileSync(gate, '');
		const { report } = await restoring;
		if (PUBLISHES) assert.strictEqual(report.error, undefined, report.error);
	});

	it('lets Harper start once the restore is killed, and that start clears what it left', async function () {
		restoring = startOfflineRestore();
		const owner = await extracting();
		process.kill(owner.pid, 'SIGKILL');
		const { signal, code } = await restoring;
		assert.ok(signal === 'SIGKILL' || code !== 0, `the restore exited ${signal ?? code}`);
		assert.strictEqual(offlineRestoreRecords().length, 1);

		assert.strictEqual((await startHarper()).refusal, null);

		assert.strictEqual(extractionOwner(), undefined);
		for (const area of owner.areas) assert.strictEqual(existsSync(area), false, area);
		assert.deepStrictEqual(offlineRestoreRecords(), []);
	});

	it('withdraws, at startup, a claim no marker backs, with its staging', async function () {
		if (!PUBLISHES) this.skip();
		const { stagingDir } = await claimThenDie();

		assert.strictEqual((await startHarper()).refusal, null);

		assert.strictEqual(existsSync(stagingDir), false);
		const { report } = await install.run(`
			try {
				await require(${JSON.stringify(modules.restoreArchive)}).resumeArchiveRestoreOffline(${JSON.stringify(NAME)});
				report({});
			} catch (error) {
				report({ statusCode: error.statusCode });
			}
		`);
		assert.strictEqual(report.statusCode, 404);
	});

	it('refuses to start while a resume=true runs, leaving the resume that claim and staging', async function () {
		if (!PUBLISHES) this.skip();
		const { stagingDir } = await claimThenDie();
		const paused = join(install.root, 'resume-paused-');
		restoring = startOfflineResume(paused);
		const refused = new RegExp(`offline restore_backup of database '${NAME}'`);
		await waitFor(() => existsSync(`${paused}1`), { timeout: 30000 });

		assert.match((await startHarper()).refusal, refused);
		assert.ok(existsSync(stagingDir), 'the staging survives the refused start');
		writeFileSync(resumeGate, '');
		await waitFor(() => existsSync(`${paused}2`), { timeout: 30000 });
		assert.match((await startHarper()).refusal, refused, 'still held once the publish is under way');
		writeFileSync(gate, '');
		const { report } = await restoring;
		restoring = undefined;
		assert.strictEqual(report.error, undefined, report.error);
		assert.strictEqual(report.result.restored_from, archive);
		assert.deepStrictEqual(await readAlpha(), { alpha: { n: 1 }, afterArchive: null });
		assert.deepStrictEqual(offlineRestoreRecords(), []);
		assert.strictEqual((await startHarper()).refusal, null);
	});

	it('refuses an offline restore while a Harper process holds the instance', async function () {
		const held = join(install.root, 'harper-held');
		const harper = install.run(`
			const refusal = require(${JSON.stringify(modules.offlineRestoreLock)}).holdServerAdmission();
			require('node:fs').writeFileSync(${JSON.stringify(held)}, String(refusal ?? ''));
			await new Promise((resolve) => {
				const poll = setInterval(() => {
					if (require('node:fs').existsSync(${JSON.stringify(gate)})) resolve(clearInterval(poll));
				}, 20);
			});
			report({});
		`);
		try {
			await waitFor(() => existsSync(held), { timeout: 30000 });
			assert.strictEqual(readFileSync(held, 'utf8'), '');

			const { report } = await startOfflineRestore();

			assert.strictEqual(report.statusCode, 409);
			assert.match(report.error, /Harper is running or starting on this instance/);
			assert.strictEqual(extractionOwner(), undefined);
			assert.deepStrictEqual(offlineRestoreRecords(), []);

			const resumed = await install.runToReport(`
				try {
					await require(${JSON.stringify(modules.restoreArchive)}).resumeArchiveRestoreOffline(${JSON.stringify(NAME)});
					report({});
				} catch (error) {
					report({ error: error.message, statusCode: error.statusCode });
				}
			`);
			assert.strictEqual(resumed.statusCode, 409);
			assert.match(resumed.error, /run restore_backup resume=true again with it running/);
			assert.deepStrictEqual(offlineRestoreRecords(), []);
		} finally {
			writeFileSync(gate, '');
			await harper;
		}
	});
});
