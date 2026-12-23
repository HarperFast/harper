'use strict';

const testUtils = require('../testUtils');
testUtils.preTestPrep();

const assert = require('node:assert');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { writeUnsupportedTableFormat } = require('./fixtures/backupFiles.js');
const env = require('#src/utility/environment/environmentManager');
const logger = require('#src/utility/logging/harper_logger');
const { CONFIG_PARAMS, JOB_STATUS_ENUM, SYSTEM_TABLE_NAMES } = require('#src/utility/hdbTerms');
const {
	__setReadOnlyModeForTest,
	closeDatabase,
	databaseRoots,
	getDatabases,
	resetDatabases,
	resolveDatabasePath,
	table,
} = require('#src/resources/databases');
const { createBlob, getBlobPathsForDatabaseName } = require('#src/resources/blob');
const { setAnalyticsEnabled } = require('#src/resources/analytics/write');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { extractionLockPath } = require('#src/dataLayer/archiveExtractionLock');
const {
	backupDirForDatabase,
	createBackup,
	deleteBackupOffline,
	restoreBackup,
	restoreBackupOffline,
	restorePinId,
} = require('#src/dataLayer/rocksdbBackup');
const {
	backupPinsDir,
	pinBackup,
	readBackupPins,
	withBackupRepositoryLock,
} = require('#src/dataLayer/backupRepository');
const {
	acquireRestoreLock,
	checkRestoreState,
	droppingMarkerPath,
	markRestoreDestructive,
	readRestoringMarkerSource,
	releaseRestoreLock,
	restoreMarkerPresent,
	restoreMetaDir,
	restoreMetaKey,
	restoreSourceId,
	restoringMarkerPath,
} = require('#src/dataLayer/restoreMarker');
const restoreReceiptModule = require('#js/dataLayer/restoreReceipt');
const { newRestoreReceipt, readRestoreReceipt, restoreReceiptPath, writeRestoreReceipt } = restoreReceiptModule;
const {
	finishCommittedRestoresBeforeStartup,
	finishOutstandingRestore,
	recoverRestoresAtStartup,
	releaseReceiptPins,
	resetStartupRecoveryForTesting,
	scanRestoreReceipts,
	unpublishedRestoreBlocksComponents,
} = require('#src/dataLayer/restorePublication');
const restoreChildRunnerModule = require('#js/dataLayer/restoreChildRunner');
const backupRepositoryModule = require('#js/dataLayer/backupRepository');
const { runRestoreChild } = restoreChildRunnerModule;

const describeUnlessLmdb = process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? describe.skip : describe;

// The code under test reads these exports through their module objects at call time, so assigning one
// reaches it — in the compiled build only, since a source ES module's exports are read-only, which is
// why the replaced modules are required through `#js`. Returns the function that puts the original back.
function replaceExport(module, name, replacement) {
	const original = module[name];
	module[name] = replacement;
	return () => {
		module[name] = original;
	};
}

function treeSnapshot(paths) {
	const out = {};
	function walk(target) {
		if (!existsSync(target)) {
			out[target] = '<absent>';
			return;
		}
		const stat = statSync(target);
		if (!stat.isDirectory()) {
			out[target] = createHash('sha256').update(readFileSync(target)).digest('hex');
			return;
		}
		const entries = readdirSync(target).sort();
		if (entries.length === 0) out[target] = '<empty-dir>';
		for (const name of entries) walk(join(target, name));
	}
	for (const p of paths) walk(p);
	return out;
}

async function captureLog(level, fn, target = logger) {
	const lines = [];
	const original = target[level];
	const foreign = `foreign-${level}-${randomUUID()}`;
	target[level] = (...args) => {
		lines.push(args.map(String).join(' '));
		return original.apply(target, args);
	};
	try {
		target[level](foreign);
		const result = await fn();
		return { result, lines, foreign };
	} finally {
		target[level] = original;
	}
}

function captureWarnings(fn) {
	return captureLog('warn', fn);
}

const SU = { hdb_user: { username: 'admin', role: { permission: { super_user: true } } } };
const BLOB_BYTES = 20000; // over the file-storage threshold, so the blob lives in a blob root

describeUnlessLmdb('restore publication', function () {
	this.timeout(180000);
	let sequence = 0;
	const databases = [];
	const seededJobs = [];

	before(async function () {
		testUtils.setupTestDBPath();
		setMainIsWorker(true);
		// An analytics flush declares its table, and the rescan that follows reopens every database under
		// the storage path, including one a test has just closed to stand in for a restarted process.
		setAnalyticsEnabled(false);
		await testUtils.ensureSystemTables();
	});

	after(async function () {
		setAnalyticsEnabled(true);
		for (const id of seededJobs)
			await jobTable()
				.delete(id)
				.catch(() => {});
		for (const name of databases) {
			await closeDatabase(name).catch(() => {});
			rmSync(restoreReceiptPath(resolveDatabasePath(name)), { force: true });
			for (const root of getBlobPathsForDatabaseName(name)) rmSync(root, { recursive: true, force: true });
			rmSync(backupDirForDatabase(name), { recursive: true, force: true });
		}
	});

	function jobTable() {
		return getDatabases().system[SYSTEM_TABLE_NAMES.JOB_TABLE_NAME];
	}

	function definition(database) {
		return {
			table: 'Items',
			database,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'label', indexed: true },
				{ name: 'data', type: 'Blob' },
			],
		};
	}

	async function putWithBlob(Items, id, label, bytes) {
		const data = await createBlob(bytes);
		await Items.put({ id, label, data });
		await data.written;
	}

	/** Every record, with its blob's exact bytes. */
	async function snapshot(Items) {
		const records = {};
		for await (const record of Items.search([])) {
			records[record.id] = {
				label: record.label,
				data: record.data ? Buffer.from(await record.data.arrayBuffer()).toString('base64') : undefined,
			};
		}
		return records;
	}

	/**
	 * A real Harper database — a table with an index and a file-backed blob, written through the Table
	 * API — backed up through create_backup, then changed so the live state differs from the backup in
	 * every record.
	 */
	async function seededDatabase() {
		const name = `restore_publication_${process.pid}_${++sequence}`;
		databases.push(name);
		const Items = table(definition(name));
		await putWithBlob(Items, 'a', 'backed-up', randomBytes(BLOB_BYTES));
		await Items.put({ id: 'only-in-backup', label: 'backed-up' });
		await Items.primaryStore.rootStore.flush();
		const backedUp = await snapshot(Items);
		const backupId = (await createBackup({ database: name })).backup_id;
		await putWithBlob(Items, 'a', 'live', randomBytes(BLOB_BYTES));
		await Items.delete('only-in-backup');
		await Items.put({ id: 'only-live', label: 'live' });
		await Items.primaryStore.rootStore.flush();
		const live = await snapshot(Items);
		return {
			name,
			dir: resolveDatabasePath(name),
			backupDir: backupDirForDatabase(name),
			backupId,
			backedUp,
			live,
		};
	}

	async function seedJob() {
		const id = randomUUID();
		seededJobs.push(id);
		await jobTable().put({
			id,
			type: 'restore_backup',
			status: JOB_STATUS_ENUM.IN_PROGRESS,
			start_datetime: Date.now(),
			created_datetime: Date.now(),
		});
		return id;
	}

	/** restore_backup as its job worker runs it: currentJobId() reads the worker's process name. */
	async function requestRestore(name, options = {}) {
		const jobId = await seedJob();
		const saved = process.env.PROCESS_NAME;
		process.env.PROCESS_NAME = `JOB-${jobId}`;
		try {
			return { jobId, result: await restoreBackup({ ...SU, database: name, ...options }) };
		} finally {
			if (saved === undefined) delete process.env.PROCESS_NAME;
			else process.env.PROCESS_NAME = saved;
		}
	}

	/** What a restarted process looks like to the hook: nothing holds the database, and the latch is fresh. */
	async function boot(name) {
		await closeDatabase(name);
		resetStartupRecoveryForTesting();
		return recoverRestoresAtStartup();
	}

	/** Whether the ordinary loader, rescanning, opens the database — and its Items table if it does. */
	function loadedItems(name) {
		resetDatabases();
		return getDatabases()[name]?.Items;
	}

	function receiptOf(dir) {
		const read = readRestoreReceipt(dir);
		assert.strictEqual(read.kind, 'valid', `expected a readable receipt, found ${JSON.stringify(read)}`);
		return read.receipt;
	}

	async function job(id) {
		return jobTable().get(id);
	}

	function pinsOf(fixture) {
		return readBackupPins(fixture.backupDir).map(({ pin_id, backup_id }) => ({ pin_id, backup_id }));
	}

	/** Makes a backup fail verification (a table format this build cannot open); returns the undo. */
	function breakBackup(fixture, backupId = fixture.backupId) {
		const saved = new Map();
		for (const name of readdirSync(join(fixture.backupDir, 'shared_checksum'))) {
			const path = join(fixture.backupDir, 'shared_checksum', name);
			saved.set(path, readFileSync(path));
		}
		const metaPath = join(fixture.backupDir, 'meta', String(backupId));
		saved.set(metaPath, readFileSync(metaPath));
		writeUnsupportedTableFormat(fixture.backupDir, backupId);
		return () => {
			for (const [path, contents] of saved) writeFileSync(path, contents);
		};
	}

	/**
	 * Runs a restore whose child proves the backup and whose publication then fails: nothing runs between
	 * the proof and the commit, so a directory put in the marker's place there makes clearing it, the
	 * publication step, fail as a real unlink does. Leaves a committed receipt, the marker and the source
	 * pin, exactly as a crash on the committed side of the boundary does.
	 */
	async function plantCommittedRestore(fixture, { withJob = false } = {}) {
		const markerPath = restoringMarkerPath(fixture.dir);
		let marker;
		const restoreRunner = replaceExport(restoreChildRunnerModule, 'runRestoreChild', async (...args) => {
			const evidence = await runRestoreChild(...args);
			marker = readFileSync(markerPath);
			rmSync(markerPath);
			mkdirSync(join(markerPath, 'occupied'), { recursive: true });
			return evidence;
		});
		let jobId;
		try {
			if (withJob) {
				await assert.rejects(
					requestRestore(fixture.name, { backup_id: fixture.backupId }).then((outcome) => {
						jobId = outcome.jobId;
					}),
					/was applied and proven but could not be published/
				);
				jobId = seededJobs[seededJobs.length - 1];
			} else {
				await closeDatabase(fixture.name);
				await assert.rejects(
					restoreBackupOffline(fixture.name, fixture.backupId),
					/was applied and proven but could not be published/
				);
			}
		} finally {
			restoreRunner();
		}
		rmSync(markerPath, { recursive: true });
		writeFileSync(markerPath, marker);
		assert.strictEqual(receiptOf(fixture.dir).state, 'committed');
		assert.strictEqual(restoreMarkerPresent(fixture.dir), true);
		return { jobId };
	}

	describe('the publication boundary', function () {
		it('reports a proven restore whose marker could not be cleared as unpublished, and the next claim publishes it', async function () {
			const fixture = await seededDatabase();
			await plantCommittedRestore(fixture);

			assert.strictEqual(loadedItems(fixture.name), undefined, 'the marker still blocks it');

			await finishOutstandingRestore(fixture.dir);

			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.strictEqual(restoreMarkerPresent(fixture.dir), false);
			assert.deepStrictEqual(pinsOf(fixture), []);
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.backedUp);
		});

		it('releases the blob fence as a replaced generation when an online restore commits but cannot publish', async function () {
			const fixture = await seededDatabase();
			const signalling = require('#js/utility/signalling');
			const signalSchemaChange = signalling.signalSchemaChange;
			const restoreSignals = [];
			// restoreBackup reads it through the module object; recorded, then passed on to the real one
			const restoreSignalling = replaceExport(signalling, 'signalSchemaChange', (message) => {
				if (message?.restorePhase) restoreSignals.push([message.restorePhase, message.generationReplaced]);
				return signalSchemaChange(message);
			});
			try {
				await plantCommittedRestore(fixture, { withJob: true });
			} finally {
				restoreSignalling();
			}

			// the replaced generation's queued unlinks must not survive into the next restore of it
			assert.deepStrictEqual(restoreSignals, [
				['close', true],
				['reload', true],
			]);

			await finishOutstandingRestore(fixture.dir);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
		});

		it('completes the job only after the reload broadcast has returned', async function () {
			const fixture = await seededDatabase();
			const signalling = require('#js/utility/signalling');
			const signalSchemaChange = signalling.signalSchemaChange;
			const statusAtReload = [];
			let jobId;
			const restoreSignalling = replaceExport(signalling, 'signalSchemaChange', async (message) => {
				if (message?.restorePhase === 'reload') {
					statusAtReload.push((await job(jobId)).status);
					statusAtReload.push(receiptOf(fixture.dir).state);
				}
				return signalSchemaChange(message);
			});
			try {
				jobId = await seedJob();
				const saved = process.env.PROCESS_NAME;
				process.env.PROCESS_NAME = `JOB-${jobId}`;
				try {
					await restoreBackup({ ...SU, database: fixture.name, backup_id: fixture.backupId });
				} finally {
					if (saved === undefined) delete process.env.PROCESS_NAME;
					else process.env.PROCESS_NAME = saved;
				}
			} finally {
				restoreSignalling();
			}

			assert.deepStrictEqual(statusAtReload, [JOB_STATUS_ENUM.IN_PROGRESS, 'committed']);
			assert.strictEqual((await job(jobId)).status, JOB_STATUS_ENUM.COMPLETE);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.backedUp);
		});

		it('reloads a recovered restore into a new target before completing its job, though the retry refuses the target', async function () {
			const fixture = await seededDatabase();
			const target = `${fixture.name}_copy`;
			databases.push(target);
			const targetDir = resolveDatabasePath(target);
			const markerPath = restoringMarkerPath(targetDir);
			let marker;
			// as in plantCommittedRestore: the proof succeeds, then clearing the marker fails as a real unlink does
			const breakPublication = replaceExport(restoreChildRunnerModule, 'runRestoreChild', async (...args) => {
				const evidence = await runRestoreChild(...args);
				marker = readFileSync(markerPath);
				rmSync(markerPath);
				mkdirSync(join(markerPath, 'occupied'), { recursive: true });
				return evidence;
			});
			let jobId;
			try {
				jobId = await seedJob();
				const saved = process.env.PROCESS_NAME;
				process.env.PROCESS_NAME = `JOB-${jobId}`;
				try {
					await assert.rejects(
						restoreBackup({ ...SU, database: fixture.name, backup_id: fixture.backupId, target_database: target }),
						/was applied and proven but could not be published/
					);
				} finally {
					if (saved === undefined) delete process.env.PROCESS_NAME;
					else process.env.PROCESS_NAME = saved;
				}
			} finally {
				breakPublication();
			}
			rmSync(markerPath, { recursive: true });
			writeFileSync(markerPath, marker);
			assert.strictEqual(receiptOf(targetDir).state, 'committed');
			assert.strictEqual(getDatabases()[target], undefined, 'precondition: no thread has the unpublished target');

			const signalling = require('#js/utility/signalling');
			const signalSchemaChange = signalling.signalSchemaChange;
			const order = [];
			const watchSignals = replaceExport(signalling, 'signalSchemaChange', async (message) => {
				if (message?.restorePhase === 'reload' && message.schema === target) {
					order.push(`reload (job ${(await job(jobId)).status})`);
				}
				return signalSchemaChange(message);
			});
			try {
				// the retry finishes the committed restore first, then refuses the now-populated target
				await assert.rejects(
					restoreBackup({ ...SU, database: fixture.name, backup_id: fixture.backupId, target_database: target }),
					/already exists/
				);
			} finally {
				watchSignals();
			}

			assert.deepStrictEqual(
				order,
				[`reload (job ${JOB_STATUS_ENUM.IN_PROGRESS})`],
				'reloaded once, before the job completed'
			);
			assert.strictEqual((await job(jobId)).status, JOB_STATUS_ENUM.COMPLETE);
			assert.strictEqual(readRestoreReceipt(targetDir).kind, 'absent');
			assert.strictEqual(restoreMarkerPresent(targetDir), false);
			assert.ok(getDatabases()[target]?.Items, 'the reload made the restored target available without a rescan');
		});

		it('removes its receipt before its pin when it fails before destroying anything', async function () {
			const fixture = await seededDatabase();
			await closeDatabase(fixture.name);
			const repair = breakBackup(fixture);
			const pinFile = join(backupPinsDir(fixture.backupDir), `${restorePinId(fixture.dir)}.json`);
			const unpinFails = replaceExport(backupRepositoryModule, 'unpinBackup', () => {
				throw Object.assign(new Error('EACCES: permission denied, unlink'), { code: 'EACCES' });
			});
			try {
				await assert.rejects(restoreBackupOffline(fixture.name, fixture.backupId), /failed verification/);
			} finally {
				unpinFails();
				repair();
			}

			try {
				assert.ok(existsSync(pinFile), 'precondition: releasing the pin failed');
				assert.strictEqual(
					readRestoreReceipt(fixture.dir).kind,
					'absent',
					'no applying receipt reserves the database the restore never touched'
				);
				assert.strictEqual(checkRestoreState(fixture.dir), 'clear');
			} finally {
				rmSync(pinFile, { recursive: true, force: true });
			}
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.live);
		});
	});

	describe('a rerun from another backup', function () {
		it("keeps the interrupted attempt's source pinned until its own source proves, then retires it", async function () {
			const fixture = await seededDatabase();
			const first = fixture.backupId;
			const second = (await createBackup({ database: fixture.name })).backup_id;
			await closeDatabase(fixture.name);
			// an attempt from the first backup dies after its marker: the target is destroyed and blocked
			const died = replaceExport(restoreChildRunnerModule, 'runRestoreChild', async (command, args, options) => {
				options.beforeDestruction();
				throw new Error('the restoring process died after the purge');
			});
			try {
				await assert.rejects(restoreBackupOffline(fixture.name, first), /died after the purge/);
			} finally {
				died();
			}
			assert.strictEqual(checkRestoreState(fixture.dir), 'incomplete');
			assert.deepStrictEqual(pinsOf(fixture), [{ pin_id: restorePinId(fixture.dir), backup_id: first }]);

			// a rerun from a backup that fails verification must not cost the blocked database its first source
			const repair = breakBackup(fixture, second);
			try {
				await assert.rejects(restoreBackupOffline(fixture.name, second), /failed verification/);
			} finally {
				repair();
			}
			assert.deepStrictEqual(
				pinsOf(fixture),
				[{ pin_id: restorePinId(fixture.dir), backup_id: first }],
				'the first source stays pinned while the target is blocked; the refused one, never applied, is not'
			);
			const receipt = receiptOf(fixture.dir);
			assert.deepStrictEqual(receipt.superseded_pin_ids, [restorePinId(fixture.dir)]);
			assert.strictEqual(receipt.source_pin_id, undefined);
			assert.strictEqual(receipt.backup_id, second, 'the rerun owns the claim it inherited');

			// a rerun that proves retires every pin
			await restoreBackupOffline(fixture.name, second);
			assert.deepStrictEqual(pinsOf(fixture), []);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(
				await snapshot(loadedItems(fixture.name)),
				fixture.live,
				'the second backup holds the live data'
			);
		});
	});

	/**
	 * What a restore's process leaves when it dies after recording its claim and before its child marks
	 * the target: the receipt and source pin as they stood when the child was started, and no lock.
	 */
	async function abandonClaim(fixture, route) {
		const receiptFile = restoreReceiptPath(fixture.dir);
		const pinFile = join(backupPinsDir(fixture.backupDir), `${restorePinId(fixture.dir)}.json`);
		let left;
		// a living process releases its claim on the way out; only these files are what a dead one leaves
		const restoreRunner = replaceExport(restoreChildRunnerModule, 'runRestoreChild', async () => {
			left = { receipt: readFileSync(receiptFile), pin: readFileSync(pinFile) };
			throw new Error('the restoring process died');
		});
		try {
			if (route === 'offline') await closeDatabase(fixture.name);
			await assert.rejects(
				route === 'offline'
					? restoreBackupOffline(fixture.name, fixture.backupId)
					: restoreBackup({ ...SU, database: fixture.name, backup_id: fixture.backupId }),
				/the restoring process died/
			);
		} finally {
			restoreRunner();
		}
		await closeDatabase(fixture.name);
		writeFileSync(receiptFile, left.receipt);
		writeFileSync(pinFile, left.pin);
		const receipt = receiptOf(fixture.dir);
		assert.deepStrictEqual([receipt.route, receipt.state], [route, 'applying']);
		assert.strictEqual(receipt.source_pin_id, restorePinId(fixture.dir));
		assert.strictEqual(restoreMarkerPresent(fixture.dir), false);
		assert.strictEqual(checkRestoreState(fixture.dir), 'pending', 'precondition: the claim reserves the database');
		return receipt;
	}

	describe('claim admission', function () {
		/** Stands in for a restore that dies once the marker is published: the target is left blocked, its files untouched. */
		async function dieAfterMarking(restore) {
			const died = replaceExport(restoreChildRunnerModule, 'runRestoreChild', async (command, args, options) => {
				options.beforeDestruction();
				throw new Error('the restoring process died after the purge');
			});
			try {
				await assert.rejects(restore(), /died after the purge/);
			} finally {
				died();
			}
		}

		function plantDropMarker(dir) {
			const dropMarker = droppingMarkerPath(dir);
			mkdirSync(join(dropMarker, '..'), { recursive: true });
			writeFileSync(dropMarker, '');
			return () => rmSync(dropMarker, { force: true });
		}

		for (const route of ['online', 'offline']) {
			it(`refuses an ${route} restore over an incomplete drop with the drop's recovery, not a lock wait`, async function () {
				const fixture = await seededDatabase();
				const removeDropMarker = plantDropMarker(fixture.dir);
				try {
					if (route === 'offline') await closeDatabase(fixture.name);
					const restore =
						route === 'offline'
							? restoreBackupOffline(fixture.name, fixture.backupId)
							: restoreBackup({ ...SU, database: fixture.name, backup_id: fixture.backupId });
					await assert.rejects(restore, (error) => {
						assert.strictEqual(error.statusCode, 409);
						assert.strictEqual(error.constructor.name, 'ClientError');
						assert.strictEqual(
							error.message,
							`Database '${fixture.name}' has an incomplete drop; retry drop_database first`
						);
						return true;
					});
				} finally {
					removeDropMarker();
				}
				assert.deepStrictEqual(pinsOf(fixture), [], 'the refused claim pinned nothing');
			});
		}

		it('still answers a drop that holds the lock with the lock wait', async function () {
			const fixture = await seededDatabase();
			await closeDatabase(fixture.name);
			const dropping = acquireRestoreLock(fixture.dir);
			const removeDropMarker = plantDropMarker(fixture.dir);
			try {
				await assert.rejects(restoreBackupOffline(fixture.name, fixture.backupId), (error) => {
					assert.strictEqual(error.constructor.name, 'BackupInProgressError');
					assert.match(error.message, /holds its lock; retry once that finishes/);
					return true;
				});
			} finally {
				removeDropMarker();
				releaseRestoreLock(dropping);
			}
		});

		it('carries the pins it took over through an immutable_source attempt, which writes none, until a rerun retires them', async function () {
			const fixture = await seededDatabase();
			const first = fixture.backupId;
			const second = (await createBackup({ database: fixture.name })).backup_id;
			await closeDatabase(fixture.name);
			await dieAfterMarking(() => restoreBackupOffline(fixture.name, first));
			await dieAfterMarking(() => restoreBackupOffline(fixture.name, second));
			const minted = receiptOf(fixture.dir).source_pin_id;
			assert.notStrictEqual(minted, restorePinId(fixture.dir), 'precondition: the rerun minted its pin');
			const pinsBefore = pinsOf(fixture);

			await dieAfterMarking(() => restoreBackupOffline(fixture.name, second, undefined, undefined, undefined, true));
			const immutable = receiptOf(fixture.dir);
			assert.deepStrictEqual([...immutable.superseded_pin_ids].sort(), [restorePinId(fixture.dir), minted].sort());
			assert.strictEqual(immutable.source_pin_id, undefined);
			assert.deepStrictEqual(pinsOf(fixture), pinsBefore, 'immutable_source wrote nothing in the repository');

			await restoreBackupOffline(fixture.name, first);
			assert.deepStrictEqual(pinsOf(fixture), [], 'the committed rerun retired every inherited pin');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.backedUp);

			// the next interrupted restore of the target must not bring back a pin on a backup it never used
			await closeDatabase(fixture.name);
			await dieAfterMarking(() => restoreBackupOffline(fixture.name, first));
			await assert.doesNotReject(deleteBackupOffline(fixture.name, second));
			await restoreBackupOffline(fixture.name, first);
		});

		it('retires the pins it took over when an immutable_source restore commits', async function () {
			const fixture = await seededDatabase();
			const first = fixture.backupId;
			const second = (await createBackup({ database: fixture.name })).backup_id;
			await closeDatabase(fixture.name);
			await dieAfterMarking(() => restoreBackupOffline(fixture.name, first));

			await restoreBackupOffline(fixture.name, second, undefined, undefined, undefined, true);
			assert.deepStrictEqual(pinsOf(fixture), []);
			assert.deepStrictEqual(
				await snapshot(loadedItems(fixture.name)),
				fixture.live,
				'the second backup holds the live data'
			);
		});

		it("keeps a marker-less claim's source pinned under a rerun from another backup until that rerun proves", async function () {
			const fixture = await seededDatabase();
			const first = fixture.backupId;
			const second = (await createBackup({ database: fixture.name })).backup_id;
			await abandonClaim(fixture, 'offline');

			await dieAfterMarking(() => restoreBackupOffline(fixture.name, second));
			const receipt = receiptOf(fixture.dir);
			assert.deepStrictEqual(receipt.superseded_pin_ids, [restorePinId(fixture.dir)]);
			assert.deepStrictEqual(
				pinsOf(fixture).sort((a, b) => a.backup_id - b.backup_id),
				[
					{ pin_id: restorePinId(fixture.dir), backup_id: first },
					{ pin_id: receipt.source_pin_id, backup_id: second },
				],
				'the earlier claim keeps its source pinned; the rerun pins its own beside it'
			);

			await restoreBackupOffline(fixture.name, second);
			assert.deepStrictEqual(pinsOf(fixture), []);
		});

		it("releases a marker-less claim's pins with its own when a rerun over it fails before replacing anything", async function () {
			const fixture = await seededDatabase();
			const second = (await createBackup({ database: fixture.name })).backup_id;
			await abandonClaim(fixture, 'offline');

			const repair = breakBackup(fixture, second);
			try {
				await assert.rejects(restoreBackupOffline(fixture.name, second), /failed verification/);
			} finally {
				repair();
			}
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(pinsOf(fixture), [], 'the target was never touched, so no pin protects anything');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.live);
		});

		it("releases a failed claim's minted and inherited pins before its record, so a death between them strands none", async function () {
			const fixture = await seededDatabase();
			const second = (await createBackup({ database: fixture.name })).backup_id;
			await abandonClaim(fixture, 'offline');

			const repair = breakBackup(fixture, second);
			const dies = replaceExport(restoreReceiptModule, 'removeRestoreReceipt', () => {
				throw new Error('the process died before removing the record');
			});
			try {
				await assert.rejects(restoreBackupOffline(fixture.name, second), /failed verification/);
			} finally {
				dies();
				repair();
			}
			assert.deepStrictEqual(pinsOf(fixture), [], 'only the record named these pins, so they go first');
			assert.strictEqual(receiptOf(fixture.dir).state, 'applying');

			await boot(fixture.name);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent', 'startup drops the record left behind');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.live);
		});

		it('retires every other pin when one of them cannot be released', async function () {
			const fixture = await seededDatabase();
			const pinFile = (pinId) => join(backupPinsDir(fixture.backupDir), `${pinId}.json`);
			await withBackupRepositoryLock(fixture.backupDir, fixture.name, async () => {
				for (const pinId of ['stuck', 'free'])
					pinBackup(fixture.backupDir, pinId, fixture.backupId, 'test', fixture.dir);
			});
			// a directory in the pin's place makes releasing it fail as a real unlink does
			rmSync(pinFile('stuck'));
			mkdirSync(join(pinFile('stuck'), 'occupied'), { recursive: true });
			try {
				releaseReceiptPins({
					database: fixture.name,
					backup_dir: fixture.backupDir,
					backup_id: fixture.backupId,
					superseded_pin_ids: ['stuck', 'free'],
				});
				assert.strictEqual(existsSync(pinFile('free')), false);
			} finally {
				rmSync(pinFile('stuck'), { recursive: true, force: true });
			}
		});

		it('retires no source pin for a receipt that names none, such as an archive restore', async function () {
			const fixture = await seededDatabase();
			await withBackupRepositoryLock(fixture.backupDir, fixture.name, async () => {
				pinBackup(fixture.backupDir, 'undefined', fixture.backupId, 'test', fixture.dir);
			});
			releaseReceiptPins({ database: fixture.name, backup_dir: fixture.backupDir, staging_dir: fixture.dir });
			assert.deepStrictEqual(
				pinsOf(fixture).map((pin) => pin.pin_id),
				['undefined']
			);
		});

		describe('into a target_database another repository left marked', function () {
			async function twoRepositoriesAndTarget() {
				const first = await seededDatabase();
				const second = await seededDatabase();
				const target = `restore_publication_target_${process.pid}_${++sequence}`;
				databases.push(target);
				return { first, second, target, targetDir: resolveDatabasePath(target) };
			}

			it("takes the target over when nothing of it is on disk, keeping the first repository's backup until a restore succeeds", async function () {
				const { first, second, target, targetDir } = await twoRepositoriesAndTarget();
				await dieAfterMarking(() => restoreBackupOffline(first.name, first.backupId, target));
				assert.strictEqual(readRestoringMarkerSource(targetDir), restoreSourceId(first.backupDir));

				await dieAfterMarking(() => restoreBackupOffline(second.name, second.backupId, target));
				assert.strictEqual(readRestoringMarkerSource(targetDir), restoreSourceId(second.backupDir));
				assert.strictEqual(checkRestoreState(targetDir), 'incomplete');
				await assert.rejects(
					deleteBackupOffline(first.name, first.backupId),
					(error) => error.statusCode === 409 && /in use/.test(error.message),
					'until a restore of the target proves, the first backup may be its only usable source'
				);

				await restoreBackupOffline(second.name, second.backupId, target);
				assert.deepStrictEqual(await snapshot(loadedItems(target)), second.backedUp);
				await assert.doesNotReject(deleteBackupOffline(first.name, first.backupId));
			});

			it('admits an engine-only backup over blob files it will not replace', async function () {
				const { first, target, targetDir } = await twoRepositoriesAndTarget();
				const blobRoot = getBlobPathsForDatabaseName(target)[0];
				const keptBlob = join(blobRoot, 'kept-blob');
				mkdirSync(blobRoot, { recursive: true });
				writeFileSync(keptBlob, 'kept beside the backup');
				const engineOnly = (await createBackup({ database: first.name, exclude_blobs: true })).backup_id;

				await restoreBackupOffline(first.name, engineOnly, target, true, undefined, undefined, true);
				assert.strictEqual(checkRestoreState(targetDir), 'clear');
				assert.strictEqual(readFileSync(keptBlob, 'utf8'), 'kept beside the backup');
			});

			it('refuses the target while a blob root it would replace holds files, and leaves them in place', async function () {
				const { first, second, target, targetDir } = await twoRepositoriesAndTarget();
				await dieAfterMarking(() => restoreBackupOffline(first.name, first.backupId, target));
				const blobRoot = getBlobPathsForDatabaseName(target)[0];
				const strayBlob = join(blobRoot, 'stray-blob');
				mkdirSync(blobRoot, { recursive: true });
				writeFileSync(strayBlob, 'not restore debris');

				await assert.rejects(restoreBackupOffline(second.name, second.backupId, target), (error) => {
					assert.strictEqual(error.statusCode, 400);
					assert.match(error.message, /already exists/);
					return true;
				});
				assert.strictEqual(readFileSync(strayBlob, 'utf8'), 'not restore debris');
				assert.strictEqual(readRestoringMarkerSource(targetDir), restoreSourceId(first.backupDir));
				rmSync(blobRoot, { recursive: true, force: true });
				await restoreBackupOffline(first.name, first.backupId, target);
			});
		});
	});

	describe('a linked destination (harper#5613)', function () {
		/**
		 * Like `seededDatabase`, but nothing is flushed: the backup's records, and the live ones that differ
		 * from it, are only in the transaction logs, as on a server that is serving normally.
		 */
		async function unflushedDatabase() {
			const name = `restore_publication_${process.pid}_${++sequence}`;
			databases.push(name);
			const Items = table(definition(name));
			await putWithBlob(Items, 'a', 'backed-up', randomBytes(BLOB_BYTES));
			await Items.put({ id: 'only-in-backup', label: 'backed-up' });
			const backedUp = await snapshot(Items);
			const backupId = (await createBackup({ database: name })).backup_id;
			await putWithBlob(Items, 'a', 'live', randomBytes(BLOB_BYTES));
			await Items.delete('only-in-backup');
			await Items.put({ id: 'only-live', label: 'live' });
			const live = await snapshot(Items);
			return {
				name,
				dir: resolveDatabasePath(name),
				backupDir: backupDirForDatabase(name),
				backupId,
				backedUp,
				live,
				blobRoot: getBlobPathsForDatabaseName(name)[0],
			};
		}

		const undoLinks = [];
		afterEach(async function () {
			while (undoLinks.length > 0) await undoLinks.pop()();
		});

		function linkInPlace(path, target = `${path}-elsewhere`, { database } = {}) {
			renameSync(path, target);
			undoLinks.push(async () => {
				if (database) await closeDatabase(database);
				if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(path);
				// the engine's registry holds a database by its real path until the process exits, so its files stay there
				if (database) return;
				if (existsSync(target) && !existsSync(path)) renameSync(target, path);
				else rmSync(target, { recursive: true, force: true });
			});
			symlinkSync(target, path, 'junction');
			return target;
		}

		function filesUnder(root, at = root, files = {}) {
			for (const entry of readdirSync(at, { withFileTypes: true })) {
				const path = join(at, entry.name);
				if (entry.isDirectory()) filesUnder(root, path, files);
				else files[path.slice(root.length)] = readFileSync(path).toString('base64');
			}
			return files;
		}

		/**
		 * Outside the storage path, where a rescan would load it as a second database, and inside a container
		 * under the per-process root: a later suite opens a direct child of that root only if it holds `CURRENT`.
		 */
		function outsideStoragePath(fixture) {
			const parent = join(fixture.dir, '..', '..', 'linked-databases');
			mkdirSync(parent, { recursive: true });
			return join(parent, fixture.name);
		}

		function restoreAs(route, fixture, options = {}) {
			if (route === 'online') return requestRestore(fixture.name, { backup_id: fixture.backupId, ...options });
			return closeDatabase(fixture.name).then(() =>
				restoreBackupOffline(fixture.name, fixture.backupId, undefined, options.allow_engine_only)
			);
		}

		function assertNothingClaimed(fixture) {
			assert.strictEqual(checkRestoreState(fixture.dir), 'clear', 'no marker: nothing was replaced');
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(readBackupPins(fixture.backupDir), [], 'no pin outlives the refusal');
		}

		const linkRefusal = (pattern) => (error) => {
			assert.strictEqual(error.statusCode, 409, error.stack);
			assert.match(error.message, pattern);
			return true;
		};

		for (const route of ['online', 'offline']) {
			it(`${route}: refuses a linked blob root before replacing anything, leaving the link, its blobs and the records`, async function () {
				const fixture = await unflushedDatabase();
				const target = linkInPlace(fixture.blobRoot);
				const before = filesUnder(target);
				const opened = getDatabases()[fixture.name].Items;

				await assert.rejects(restoreAs(route, fixture), (error) => {
					assert.strictEqual(error.phase, undefined, 'refused at admission, before the database was closed');
					return linkRefusal(/blob path .* is a symbolic link to ".*-elsewhere(\\\\)*": the restore replaces/)(error);
				});
				assertNothingClaimed(fixture);
				assert.ok(lstatSync(fixture.blobRoot).isSymbolicLink(), 'the link is still there');
				assert.deepStrictEqual(filesUnder(target), before, 'the blobs it points to are as they were');
				// online, the table that was open stays open, so no rescan can hide an outage
				const items = route === 'online' ? opened : loadedItems(fixture.name);
				assert.deepStrictEqual(await snapshot(items), fixture.live);
			});

			it(`${route}: refuses a blob root linked once the restore was admitted, in its process before the purge`, async function () {
				const fixture = await unflushedDatabase();
				let target;
				const linkFirst = replaceExport(restoreChildRunnerModule, 'runRestoreChild', (...args) => {
					target = linkInPlace(fixture.blobRoot);
					return runRestoreChild(...args);
				});
				try {
					await assert.rejects(restoreAs(route, fixture), (error) => {
						assert.strictEqual(error.phase, 'verify');
						return linkRefusal(/blob path .* is a symbolic link/)(error);
					});
				} finally {
					linkFirst();
				}
				assertNothingClaimed(fixture);
				assert.ok(lstatSync(fixture.blobRoot).isSymbolicLink());
				// online, the refusal's reload reopened what the restore closed; a rescan here could do it instead
				const items = route === 'online' ? getDatabases()[fixture.name]?.Items : loadedItems(fixture.name);
				assert.deepStrictEqual(await snapshot(items), fixture.live);
				assert.ok(Object.keys(filesUnder(target)).length > 0);
			});
		}

		it('refuses a dangling link at a blob root, as a lost volume leaves it, and restores once it is removed', async function () {
			const fixture = await unflushedDatabase();
			const target = linkInPlace(fixture.blobRoot);
			rmSync(target, { recursive: true });

			await assert.rejects(
				restoreAs('offline', fixture),
				linkRefusal(/blob path .* is a symbolic link to ".*-elsewhere(\\\\)*": the restore replaces/)
			);
			assertNothingClaimed(fixture);
			assert.ok(lstatSync(fixture.blobRoot).isSymbolicLink());

			unlinkSync(fixture.blobRoot);
			await restoreAs('offline', fixture);
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.backedUp);
		});

		it('refuses a link at a configured blob path the backup holds no blobs for, since the purge empties every one', async function () {
			const fixture = await unflushedDatabase();
			const configured = env.get(CONFIG_PARAMS.STORAGE_BLOBPATHS);
			const firstPath = join(fixture.blobRoot, '..');
			const secondPath = join(firstPath, '..', `second-blob-path-${process.pid}`);
			mkdirSync(join(secondPath, fixture.name), { recursive: true });
			linkInPlace(join(secondPath, fixture.name));
			env.setProperty(CONFIG_PARAMS.STORAGE_BLOBPATHS, [firstPath, secondPath]);
			try {
				await assert.rejects(
					restoreAs('offline', fixture),
					linkRefusal(new RegExp(`blob path .*second-blob-path-${process.pid}.* is a symbolic link`))
				);
			} finally {
				env.setProperty(CONFIG_PARAMS.STORAGE_BLOBPATHS, configured);
				rmSync(secondPath, { recursive: true, force: true });
			}
			assertNothingClaimed(fixture);
		});

		it('restores an engine-only backup over a linked blob root, which it leaves in place', async function () {
			const fixture = await unflushedDatabase();
			fixture.backupId = (await createBackup({ database: fixture.name, exclude_blobs: true })).backup_id;
			const target = linkInPlace(fixture.blobRoot);
			const before = filesUnder(target);

			await restoreAs('offline', fixture, { allow_engine_only: true });
			assert.ok(lstatSync(fixture.blobRoot).isSymbolicLink());
			assert.deepStrictEqual(filesUnder(target), before);
			assert.strictEqual(checkRestoreState(fixture.dir), 'clear');
		});

		it('restores into the target of a live link at the database directory, keeping the link', async function () {
			const fixture = await unflushedDatabase();
			await closeDatabase(fixture.name);
			const target = linkInPlace(fixture.dir, outsideStoragePath(fixture), { database: fixture.name });

			await restoreAs('offline', fixture);
			assert.ok(lstatSync(fixture.dir).isSymbolicLink());
			assert.ok(existsSync(join(target, 'CURRENT')));
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.backedUp);
		});

		it('refuses a dangling link at the database directory before marking it, where the restore failed blocked', async function () {
			const fixture = await unflushedDatabase();
			await closeDatabase(fixture.name);
			const target = linkInPlace(fixture.dir, outsideStoragePath(fixture), { database: fixture.name });
			const kept = `${target}-kept`;
			renameSync(target, kept);
			undoLinks.push(() => existsSync(kept) && renameSync(kept, target));

			await assert.rejects(
				restoreAs('offline', fixture),
				linkRefusal(/database directory .* is a symbolic link to ".*linked-[^"]*", which does not exist/)
			);
			assertNothingClaimed(fixture);
			renameSync(kept, target);
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.live);
		});
	});

	describe('startup discovery', function () {
		it("releases an abandoned claim's pins before dropping its record, so a death between them strands none", async function () {
			const fixture = await seededDatabase();
			await abandonClaim(fixture, 'offline');

			const dies = replaceExport(restoreReceiptModule, 'removeRestoreReceipt', () => {
				throw new Error('the process died before removing the record');
			});
			try {
				await boot(fixture.name);
			} finally {
				dies();
			}
			assert.deepStrictEqual(pinsOf(fixture), []);
			assert.strictEqual(receiptOf(fixture.dir).state, 'applying');

			await boot(fixture.name);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.live);
		});

		// SCHEMAS_DATA_PATH places the data database where getDatabases looks for it; recovery must look there too
		it('scans SCHEMAS_DATA_PATH for receipts, so an unfinished restore of data there is found', function () {
			const dataRoot = mkdtempSync(join(tmpdir(), 'harper.unit-test.schemas-data-path-'));
			const savedDataPath = process.env.SCHEMAS_DATA_PATH;
			const savedDatabases = env.get(CONFIG_PARAMS.DATABASES);
			process.env.SCHEMAS_DATA_PATH = dataRoot;
			try {
				assert.ok(databaseRoots().includes(resolve(dataRoot)), JSON.stringify(databaseRoots()));
				const dataDir = join(dataRoot, 'data');
				const lock = acquireRestoreLock(dataDir);
				try {
					writeRestoreReceipt(lock, {
						...restoreReceiptModule.newRestoreReceipt({
							route: 'offline',
							state: 'applying',
							database: 'data',
							database_path: dataDir,
							source_database: 'data',
							backup_dir: join(dataRoot, 'backups'),
							backup_id: 1,
							options: {},
						}),
					});
				} finally {
					releaseRestoreLock(lock);
				}
				assert.ok(
					scanRestoreReceipts().some(
						({ file, read }) => file.startsWith(dataRoot) && read.receipt?.state === 'applying'
					)
				);
			} finally {
				if (savedDataPath === undefined) delete process.env.SCHEMAS_DATA_PATH;
				else process.env.SCHEMAS_DATA_PATH = savedDataPath;
				env.setProperty(CONFIG_PARAMS.DATABASES, savedDatabases);
				rmSync(dataRoot, { recursive: true, force: true });
			}
			assert.ok(!databaseRoots().includes(resolve(dataRoot)));
		});
	});

	describe('finishCommittedRestoresBeforeStartup', function () {
		it('finishes a committed receipt with no job from its files alone, and leaves one with a job to the hook', async function () {
			const withoutJob = await seededDatabase();
			const withJob = await seededDatabase();
			await plantCommittedRestore(withoutJob);
			const { jobId } = await plantCommittedRestore(withJob, { withJob: true });
			await closeDatabase(withJob.name);
			assert.strictEqual(receiptOf(withoutJob.dir).job_id, undefined);
			assert.strictEqual(receiptOf(withJob.dir).job_id, jobId);

			await finishCommittedRestoresBeforeStartup();

			assert.strictEqual(readRestoreReceipt(withoutJob.dir).kind, 'absent');
			assert.strictEqual(restoreMarkerPresent(withoutJob.dir), false);
			assert.deepStrictEqual(pinsOf(withoutJob), []);
			assert.strictEqual(receiptOf(withJob.dir).state, 'committed', 'its job row needs system, which is not open yet');
			assert.strictEqual(restoreMarkerPresent(withJob.dir), true);

			await boot(withJob.name);
			assert.strictEqual(readRestoreReceipt(withJob.dir).kind, 'absent');
			assert.strictEqual((await job(jobId)).status, JOB_STATUS_ENUM.COMPLETE);
			assert.deepStrictEqual(await snapshot(loadedItems(withJob.name)), withJob.backedUp);
		});

		for (const route of ['online', 'offline']) {
			it(`drops an ${route} restore abandoned before it marked its target, with its pin, beside a committed one it finishes`, async function () {
				const abandoned = await seededDatabase();
				const committed = await seededDatabase();
				const receipt = await abandonClaim(abandoned, route);
				assert.deepStrictEqual(pinsOf(abandoned), [
					{ pin_id: restorePinId(abandoned.dir), backup_id: receipt.backup_id },
				]);
				assert.strictEqual(loadedItems(abandoned.name), undefined, 'precondition: the claim blocks discovery');
				await plantCommittedRestore(committed);
				await closeDatabase(abandoned.name);

				await finishCommittedRestoresBeforeStartup();

				assert.strictEqual(readRestoreReceipt(abandoned.dir).kind, 'absent');
				assert.deepStrictEqual(pinsOf(abandoned), []);
				assert.strictEqual(checkRestoreState(abandoned.dir), 'clear');
				assert.strictEqual(readRestoreReceipt(committed.dir).kind, 'absent', 'a committed receipt is still finished');
				assert.strictEqual(restoreMarkerPresent(committed.dir), false);
				assert.deepStrictEqual(await snapshot(loadedItems(abandoned.name)), abandoned.live, 'loads as it was');
				assert.deepStrictEqual(await snapshot(loadedItems(committed.name)), committed.backedUp);
			});
		}

		it('keeps an abandoned claim whose target is marked, since its destruction may have begun', async function () {
			const fixture = await seededDatabase();
			const receipt = await abandonClaim(fixture, 'offline');
			const lock = acquireRestoreLock(fixture.dir);
			try {
				lock.source = restoreSourceId(fixture.backupDir);
				markRestoreDestructive(lock);
			} finally {
				releaseRestoreLock(lock);
			}

			await finishCommittedRestoresBeforeStartup();

			assert.deepStrictEqual(receiptOf(fixture.dir), receipt);
			assert.deepStrictEqual(pinsOf(fixture), [{ pin_id: restorePinId(fixture.dir), backup_id: receipt.backup_id }]);
			assert.strictEqual(checkRestoreState(fixture.dir), 'incomplete');

			// a rerun recovers it, as it would any interrupted restore
			await restoreBackupOffline(fixture.name, receipt.backup_id);
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.backedUp);
		});

		it('keeps a marker-less applying claim whose lock is held, since a restore is running', async function () {
			const fixture = await seededDatabase();
			const receipt = await abandonClaim(fixture, 'offline');
			const running = acquireRestoreLock(fixture.dir);
			try {
				await finishCommittedRestoresBeforeStartup();
				assert.deepStrictEqual(receiptOf(fixture.dir), receipt);
				assert.deepStrictEqual(pinsOf(fixture), [{ pin_id: restorePinId(fixture.dir), backup_id: receipt.backup_id }]);
			} finally {
				releaseRestoreLock(running);
			}

			await boot(fixture.name);
			assert.strictEqual(
				readRestoreReceipt(fixture.dir).kind,
				'absent',
				'the startup hook drops it once nothing holds it'
			);
			assert.deepStrictEqual(pinsOf(fixture), []);
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.live, 'loads as it was');
		});

		it('settles every other receipt when one cannot be settled', async function () {
			const blocked = await seededDatabase();
			const abandoned = await seededDatabase();
			await plantCommittedRestore(blocked);
			await abandonClaim(abandoned, 'offline');

			const holder = acquireRestoreLock(blocked.dir);
			try {
				await finishCommittedRestoresBeforeStartup();
			} finally {
				releaseRestoreLock(holder);
			}

			assert.strictEqual(receiptOf(blocked.dir).state, 'committed', 'precondition: its lock was held');
			assert.strictEqual(readRestoreReceipt(abandoned.dir).kind, 'absent');
			assert.deepStrictEqual(pinsOf(abandoned), []);

			await finishCommittedRestoresBeforeStartup();
			assert.strictEqual(readRestoreReceipt(blocked.dir).kind, 'absent');
			assert.strictEqual(restoreMarkerPresent(blocked.dir), false);
		});
	});

	describe('read-only boot skips restore publication and recovery', function () {
		afterEach(function () {
			__setReadOnlyModeForTest(undefined);
			resetStartupRecoveryForTesting();
		});

		for (const retainPrevious of [true, false]) {
			it(`leaves a pending on_restart restore (retain_previous=${retainPrevious}) byte-identical in read-only mode, logs one warning without entering safe mode, and runs it on the next writable boot`, async function () {
				const fixture = await seededDatabase();
				const { jobId } = await requestRestore(fixture.name, {
					backup_id: fixture.backupId,
					on_restart: true,
					retain_previous: retainPrevious,
				});
				await closeDatabase(fixture.name);

				const stagedArea = join(
					restoreMetaDir(fixture.dir),
					`${restoreMetaKey(fixture.dir)}.staged`,
					`dead-incarnation-${randomUUID()}`
				);
				mkdirSync(stagedArea, { recursive: true });
				writeFileSync(join(stagedArea, 'staged.bin'), 'staged-bytes');
				const lockFile = extractionLockPath();
				writeFileSync(
					lockFile,
					JSON.stringify({
						incarnation: 'dead-incarnation',
						thread_id: 1,
						pid: 999999999,
						staging_id: 'stale-stage',
						areas: [stagedArea],
					})
				);

				const watchedPaths = [
					fixture.dir,
					...getBlobPathsForDatabaseName(fixture.name),
					fixture.backupDir,
					restoreMetaDir(fixture.dir),
					lockFile,
				];
				const before = treeSnapshot(watchedPaths);
				__setReadOnlyModeForTest(true);
				try {
					const {
						result: owned,
						lines,
						foreign,
					} = await captureWarnings(async () => {
						await finishCommittedRestoresBeforeStartup();
						resetStartupRecoveryForTesting();
						const first = await recoverRestoresAtStartup();
						const second = await recoverRestoresAtStartup();
						assert.strictEqual(second, first);
						return first;
					});

					assert.deepStrictEqual(
						treeSnapshot(watchedPaths),
						before,
						'read-only boot must leave all files byte-identical'
					);
					assert.strictEqual(restoreMarkerPresent(fixture.dir), false, 'no .restoring marker created');
					assert.strictEqual(
						unpublishedRestoreBlocksComponents(),
						undefined,
						'read-only boot must not enter restore safe mode'
					);
					assert.ok(owned.has(jobId), 'pending on_restart job remains owned by its receipt');
					assert.ok(lines.includes(foreign), 'positive control: foreign warning captured');
					const matching = lines.filter((line) => line.includes(fixture.name));
					assert.strictEqual(
						matching.length,
						1,
						`expected exactly one warning naming ${fixture.name}; matched=${JSON.stringify(matching)} all=${JSON.stringify(lines)}`
					);
					assert.match(matching[0], /read-only/i);
					assert.match(matching[0], /next writable boot/i);
				} finally {
					__setReadOnlyModeForTest(undefined);
				}

				resetStartupRecoveryForTesting();
				await recoverRestoresAtStartup();
				assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
				assert.strictEqual(restoreMarkerPresent(fixture.dir), false);
				assert.deepStrictEqual(pinsOf(fixture), []);
				assert.strictEqual(existsSync(stagedArea), false, 'writable boot sweeps orphaned staging dir');
				assert.strictEqual(existsSync(lockFile), false, 'writable boot clears stale extraction lock');
				const settled = await job(jobId);
				assert.strictEqual(settled.status, JOB_STATUS_ENUM.COMPLETE);
				assert.strictEqual(settled.result.backup_id, fixture.backupId);
				if (retainPrevious) assert.ok(Number.isInteger(settled.result.pre_restore_backup_id));
				assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.backedUp);
			});
		}

		it('skips committed and abandoned applying receipts in both startup hooks during read-only mode', async function () {
			const committed = await seededDatabase();
			const abandoned = await seededDatabase();
			await plantCommittedRestore(committed);
			await abandonClaim(abandoned, 'offline');
			await closeDatabase(abandoned.name);

			const watchedPaths = [
				committed.dir,
				committed.backupDir,
				abandoned.dir,
				abandoned.backupDir,
				restoreMetaDir(committed.dir),
			];
			const before = treeSnapshot(watchedPaths);
			__setReadOnlyModeForTest(true);
			try {
				const { lines, foreign } = await captureWarnings(async () => {
					await finishCommittedRestoresBeforeStartup();
					resetStartupRecoveryForTesting();
					await recoverRestoresAtStartup();
				});

				const hookErrors = await captureLog('error', () => finishCommittedRestoresBeforeStartup());
				assert.ok(hookErrors.lines.includes(hookErrors.foreign), 'positive control: foreign error captured');
				const abandonedErrors = hookErrors.lines.filter((line) => line.includes(abandoned.name));
				assert.strictEqual(abandonedErrors.length, 1, `all=${JSON.stringify(hookErrors.lines)}`);
				assert.match(abandonedErrors[0], /a writable boot is required/);

				assert.deepStrictEqual(treeSnapshot(watchedPaths), before);
				assert.strictEqual(receiptOf(committed.dir).state, 'committed');
				assert.strictEqual(restoreMarkerPresent(committed.dir), true);
				assert.strictEqual(receiptOf(abandoned.dir).state, 'applying');
				assert.ok(lines.includes(foreign), 'positive control: foreign warning captured');
				const matching = lines.filter((line) => line.includes(committed.name) || line.includes(abandoned.name));
				assert.strictEqual(
					matching.length,
					1,
					`expected one combined warning naming both restores; matched=${JSON.stringify(matching)} all=${JSON.stringify(lines)}`
				);
				assert.ok(matching[0].includes(committed.name) && matching[0].includes(abandoned.name));

				const scanErrors = await captureLog(
					'error',
					() => {
						assert.strictEqual(loadedItems(committed.name), undefined);
					},
					logger.forComponent('storage')
				);
				assert.ok(scanErrors.lines.includes(scanErrors.foreign), 'positive control: foreign error captured');
				const committedErrors = scanErrors.lines.filter((line) => line.includes(committed.name));
				assert.strictEqual(committedErrors.length, 1, `expected one scan error for ${committed.name}`);
				assert.match(committedErrors[0], /start Harper writable to finish publishing it/);
				assert.doesNotMatch(committedErrors[0], /rerun the restore/);
			} finally {
				__setReadOnlyModeForTest(undefined);
			}

			await finishCommittedRestoresBeforeStartup();
			assert.strictEqual(readRestoreReceipt(committed.dir).kind, 'absent');
			assert.strictEqual(restoreMarkerPresent(committed.dir), false);
			assert.strictEqual(readRestoreReceipt(abandoned.dir).kind, 'absent');
			assert.deepStrictEqual(pinsOf(committed), []);
			assert.deepStrictEqual(pinsOf(abandoned), []);
		});
	});
});

describe('read-only startup restore hooks (engine-independent)', function () {
	const databasesModule = require('#js/resources/databases');
	let tempRoot;
	let originalDatabaseRoots;
	let lockFile;

	beforeEach(function () {
		tempRoot = mkdtempSync(join(tmpdir(), 'harper-ro-restore-'));
		originalDatabaseRoots = databasesModule.databaseRoots;
		databasesModule.databaseRoots = () => [tempRoot];
		lockFile = extractionLockPath();
		rmSync(lockFile, { force: true });
	});

	afterEach(function () {
		__setReadOnlyModeForTest(undefined);
		resetStartupRecoveryForTesting();
		if (originalDatabaseRoots) databasesModule.databaseRoots = originalDatabaseRoots;
		if (lockFile) rmSync(lockFile, { force: true });
		if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
	});

	it('leaves receipts, markers, backup pins, live dirs, staging dirs and extraction locks byte-identical regardless of storage engine', async function () {
		const pendingDb = `ro_pending_${process.pid}_${Date.now()}`;
		const committedDb = `ro_committed_${process.pid}_${Date.now()}`;
		const abandonedDb = `ro_abandoned_${process.pid}_${Date.now()}`;
		const pendingDir = join(tempRoot, pendingDb);
		const committedDir = join(tempRoot, committedDb);
		const abandonedDir = join(tempRoot, abandonedDb);
		const backupDir = join(tempRoot, 'backups');
		const blobDir = join(tempRoot, 'blobs');
		mkdirSync(pendingDir, { recursive: true });
		mkdirSync(committedDir, { recursive: true });
		mkdirSync(abandonedDir, { recursive: true });
		mkdirSync(join(backupDir, 'pins'), { recursive: true });
		mkdirSync(blobDir, { recursive: true });
		writeFileSync(join(pendingDir, 'data.bin'), 'live-db-bytes');
		writeFileSync(join(blobDir, 'blob.bin'), 'live-blob-bytes');
		writeFileSync(join(backupDir, 'pins', 'pin-1.json'), JSON.stringify({ pin_id: 'pin-1', backup_id: 1 }));

		const pendingJobId = randomUUID();
		for (const [dir, receipt, withMarker] of [
			[
				pendingDir,
				newRestoreReceipt({
					route: 'on_restart',
					state: 'pending',
					database: pendingDb,
					database_path: pendingDir,
					source_database: pendingDb,
					backup_dir: backupDir,
					backup_id: 1,
					job_id: pendingJobId,
					source_pin_id: 'pin-1',
					retain_previous: false,
					options: {},
				}),
				false,
			],
			[
				committedDir,
				newRestoreReceipt({
					route: 'offline',
					state: 'committed',
					database: committedDb,
					database_path: committedDir,
					source_database: committedDb,
					backup_dir: backupDir,
					backup_id: 2,
					source_pin_id: 'pin-1',
					options: {},
				}),
				true,
			],
			[
				abandonedDir,
				newRestoreReceipt({
					route: 'offline',
					state: 'applying',
					database: abandonedDb,
					database_path: abandonedDir,
					source_database: abandonedDb,
					backup_dir: backupDir,
					backup_id: 3,
					source_pin_id: 'pin-1',
					options: {},
				}),
				false,
			],
		]) {
			const lock = acquireRestoreLock(dir);
			try {
				writeRestoreReceipt(lock, receipt);
				if (withMarker) markRestoreDestructive(lock);
			} finally {
				releaseRestoreLock(lock);
			}
		}

		const stagedArea = join(
			restoreMetaDir(pendingDir),
			`${restoreMetaKey(pendingDir)}.staged`,
			`dead-incarnation-${randomUUID()}`
		);
		mkdirSync(stagedArea, { recursive: true });
		writeFileSync(join(stagedArea, 'part.bin'), 'staged-part');
		writeFileSync(
			lockFile,
			JSON.stringify({
				incarnation: 'dead-incarnation',
				thread_id: 1,
				pid: 999999999,
				staging_id: 'stale-stage',
				areas: [stagedArea],
			})
		);

		const watched = [tempRoot, lockFile];
		const before = treeSnapshot(watched);

		__setReadOnlyModeForTest(true);
		const {
			result: owned,
			lines,
			foreign,
		} = await captureWarnings(async () => {
			await finishCommittedRestoresBeforeStartup([tempRoot]);
			resetStartupRecoveryForTesting();
			return recoverRestoresAtStartup();
		});

		assert.deepStrictEqual(treeSnapshot(watched), before);
		assert.strictEqual(unpublishedRestoreBlocksComponents(), undefined);
		assert.ok(owned.has(pendingJobId));
		assert.ok(lines.includes(foreign), 'positive control: foreign warning captured');
		const matching = lines.filter(
			(line) => line.includes(pendingDb) || line.includes(committedDb) || line.includes(abandonedDb)
		);
		assert.strictEqual(
			matching.length,
			1,
			`expected one warning naming all pending restores; matched=${JSON.stringify(matching)} all=${JSON.stringify(lines)}`
		);
		assert.ok(
			matching[0].includes(pendingDb) && matching[0].includes(committedDb) && matching[0].includes(abandonedDb),
			`warning must name all pending databases: ${matching[0]}`
		);
	});

	it('logs no warning when read-only boot finds no receipts, while still leaving staging and extraction lock untouched', async function () {
		const stagedArea = join(tempRoot, '`restore`', 'deadbeef.staged', `dead-incarnation-${randomUUID()}`);
		mkdirSync(stagedArea, { recursive: true });
		writeFileSync(join(stagedArea, 'part.bin'), 'staged-part');
		writeFileSync(
			lockFile,
			JSON.stringify({
				incarnation: 'dead-incarnation',
				thread_id: 1,
				pid: 999999999,
				staging_id: 'stale-stage',
				areas: [stagedArea],
			})
		);
		const before = treeSnapshot([tempRoot, lockFile]);

		__setReadOnlyModeForTest(true);
		const {
			result: owned,
			lines,
			foreign,
		} = await captureWarnings(async () => {
			await finishCommittedRestoresBeforeStartup([tempRoot]);
			resetStartupRecoveryForTesting();
			return recoverRestoresAtStartup();
		});

		assert.deepStrictEqual(treeSnapshot([tempRoot, lockFile]), before);
		assert.strictEqual(owned.size, 0);
		assert.ok(lines.includes(foreign), 'positive control: foreign warning captured');
		const matching = lines.filter((line) => /skipping startup restore recovery/i.test(line));
		assert.deepStrictEqual(matching, []);
	});

	it('logs an error in finishCommittedRestoresBeforeStartup when a committed system receipt needs a writable boot', async function () {
		const systemDir = join(tempRoot, 'system');
		const backupDir = join(tempRoot, 'backups');
		mkdirSync(systemDir, { recursive: true });
		mkdirSync(join(backupDir, 'pins'), { recursive: true });
		const lock = acquireRestoreLock(systemDir);
		try {
			writeRestoreReceipt(
				lock,
				newRestoreReceipt({
					route: 'offline',
					state: 'committed',
					database: 'system',
					database_path: systemDir,
					source_database: 'system',
					backup_dir: backupDir,
					backup_id: 1,
					options: {},
				})
			);
			markRestoreDestructive(lock);
		} finally {
			releaseRestoreLock(lock);
		}
		const before = treeSnapshot([tempRoot]);

		__setReadOnlyModeForTest(true);
		const { lines, foreign } = await captureLog('error', () => finishCommittedRestoresBeforeStartup([tempRoot]));

		assert.deepStrictEqual(treeSnapshot([tempRoot]), before);
		assert.ok(lines.includes(foreign), 'positive control: foreign error captured');
		const matching = lines.filter((line) => /skipping pre-startup restore settlement for 'system'/i.test(line));
		assert.strictEqual(matching.length, 1, `expected one system error; all=${JSON.stringify(lines)}`);
		assert.match(matching[0], /writable boot is required/i);
	});

	it('logs no error for a committed system receipt whose marker is already cleared, since system loads', async function () {
		const systemDir = join(tempRoot, 'system');
		mkdirSync(systemDir, { recursive: true });
		const lock = acquireRestoreLock(systemDir);
		try {
			writeRestoreReceipt(
				lock,
				newRestoreReceipt({
					route: 'offline',
					state: 'committed',
					database: 'system',
					database_path: systemDir,
					source_database: 'system',
					backup_dir: join(tempRoot, 'backups'),
					backup_id: 1,
					options: {},
				})
			);
		} finally {
			releaseRestoreLock(lock);
		}
		const before = treeSnapshot([tempRoot]);

		__setReadOnlyModeForTest(true);
		const { lines, foreign } = await captureLog('error', () => finishCommittedRestoresBeforeStartup([tempRoot]));

		assert.deepStrictEqual(treeSnapshot([tempRoot]), before);
		assert.ok(lines.includes(foreign), 'positive control: foreign error captured');
		assert.deepStrictEqual(
			lines.filter((line) => /skipping pre-startup restore settlement/i.test(line)),
			[]
		);
	});

	for (const copied of [false, true]) {
		it(`offers cancel=true only for a stopped restore that had not begun replacing its database${copied ? ', in a copied data root' : ''}`, async function () {
			const originalRoot = join(tempRoot, 'original');
			const names = { withdrawable: `ro_stopped_${process.pid}`, replacing: `ro_replacing_${process.pid}` };
			for (const [kind, name] of Object.entries(names)) {
				const directory = join(originalRoot, name);
				mkdirSync(directory, { recursive: true });
				const lock = acquireRestoreLock(directory);
				try {
					writeRestoreReceipt(
						lock,
						newRestoreReceipt({
							route: 'on_restart',
							state: 'terminal',
							database: name,
							database_path: directory,
							source_database: name,
							backup_dir: join(tempRoot, 'backups'),
							backup_id: 1,
							options: {},
						})
					);
					if (kind === 'replacing') markRestoreDestructive(lock);
				} finally {
					releaseRestoreLock(lock);
				}
			}

			const root = copied ? join(tempRoot, 'copy') : originalRoot;
			if (copied) renameSync(originalRoot, root);
			databasesModule.databaseRoots = () => [root];

			__setReadOnlyModeForTest(true);
			const { lines } = await captureWarnings(() => recoverRestoresAtStartup());

			const warning = lines.find((line) => line.includes(names.replacing)) ?? '';
			assert.ok(
				warning.includes(`'${names.withdrawable}' (on_restart, terminal, so it needs another restore or cancel=true)`),
				warning
			);
			assert.ok(warning.includes(`'${names.replacing}' (on_restart, terminal, so it needs another restore)`), warning);
		});
	}

	it('reads the markers of a copied data root, not of the root its receipts name', async function () {
		const originalRoot = join(tempRoot, 'original');
		const copiedRoot = join(tempRoot, 'copy');
		const replacing = `ro_copied_${process.pid}`;
		for (const [name, state] of [
			['system', 'committed'],
			[replacing, 'applying'],
		]) {
			const directory = join(originalRoot, name);
			mkdirSync(directory, { recursive: true });
			const lock = acquireRestoreLock(directory);
			try {
				writeRestoreReceipt(
					lock,
					newRestoreReceipt({
						route: 'offline',
						state,
						database: name,
						database_path: directory,
						source_database: name,
						backup_dir: join(tempRoot, 'backups'),
						backup_id: 1,
						options: {},
					})
				);
				markRestoreDestructive(lock);
			} finally {
				releaseRestoreLock(lock);
			}
		}
		renameSync(originalRoot, copiedRoot);

		__setReadOnlyModeForTest(true);
		const { lines } = await captureLog('error', () => finishCommittedRestoresBeforeStartup([copiedRoot]));

		const settlement = lines.filter((line) => line.includes('skipping pre-startup restore settlement'));
		assert.strictEqual(settlement.length, 1, JSON.stringify(settlement));
		assert.ok(settlement[0].includes("for 'system'"), settlement[0]);
	});

	it('still reports restore safe mode for a pending on_restart receipt whose earlier attempt already started', async function () {
		const dbName = `ro_started_${process.pid}_${Date.now()}`;
		const dbDir = join(tempRoot, dbName);
		const backupDir = join(tempRoot, 'backups');
		mkdirSync(dbDir, { recursive: true });
		mkdirSync(backupDir, { recursive: true });
		const lock = acquireRestoreLock(dbDir);
		try {
			writeRestoreReceipt(
				lock,
				newRestoreReceipt({
					route: 'on_restart',
					state: 'pending',
					database: dbName,
					database_path: dbDir,
					source_database: dbName,
					backup_dir: backupDir,
					backup_id: 1,
					pre_restore_started_at: Date.now(),
					options: {},
				})
			);
		} finally {
			releaseRestoreLock(lock);
		}
		const before = treeSnapshot([tempRoot]);

		__setReadOnlyModeForTest(true);
		await recoverRestoresAtStartup();

		assert.deepStrictEqual(treeSnapshot([tempRoot]), before);
		assert.strictEqual(unpublishedRestoreBlocksComponents(), dbName);
	});
});

describe('recoverRestoresAtStartup latch', function () {
	const databasesModule = require('#js/resources/databases');

	afterEach(function () {
		resetStartupRecoveryForTesting();
	});

	it('returns the same completion on a second call', async function () {
		resetStartupRecoveryForTesting();
		const first = recoverRestoresAtStartup();
		assert.strictEqual(recoverRestoresAtStartup(), first);
		await first;
	});

	it('rejects again, rather than resolving, when the first scan failed', async function () {
		const original = databasesModule.databaseRoots;
		const failure = new Error('simulated scan failure');
		databasesModule.databaseRoots = () => {
			throw failure;
		};
		try {
			resetStartupRecoveryForTesting();
			await assert.rejects(recoverRestoresAtStartup(), failure);
			databasesModule.databaseRoots = original;
			await assert.rejects(recoverRestoresAtStartup(), failure);
		} finally {
			databasesModule.databaseRoots = original;
		}
	});
});
