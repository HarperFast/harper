'use strict';

const testUtils = require('../testUtils');
testUtils.preTestPrep();

const assert = require('node:assert');
const { ClientError } = require('#src/utility/errors/hdbError');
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
	utimesSync,
	writeFileSync,
} = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, relative } = require('node:path');
const { Readable } = require('node:stream');
const { gunzipSync, gzipSync } = require('node:zlib');
const { Packr, unpack } = require('msgpackr');
const { fileLockRelease, tryFileLock } = require('@harperfast/rocksdb-js');
const tarStream = require('tar-stream');
const { JOB_STATUS_ENUM, SYSTEM_TABLE_NAMES } = require('#src/utility/hdbTerms');
const {
	closeDatabase,
	getDatabases,
	openRocksDatabase,
	resetDatabases,
	resolveDatabasePath,
	table,
} = require('#src/resources/databases');
const {
	createBlob,
	decodeFromDatabase,
	getBlobPathsForDatabaseName,
	getFilePathForBlob,
} = require('#src/resources/blob');
const { setAnalyticsEnabled } = require('#src/resources/analytics/write');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { getOperationFunction } = require('#src/server/serverHelpers/serverUtilities');
const {
	backupDirForDatabase,
	createBackup,
	createBackupStream,
	restoreBackup,
	validateRestoreBackup,
} = require('#src/dataLayer/rocksdbBackup');
const {
	releaseUnclaimedStaging,
	restoreArchiveOffline,
	restoreBackupFromUpload,
	resumeArchiveRestoreOffline,
	restoreStagedArchive,
	stageArchive,
} = require('#src/dataLayer/restoreArchive');
const {
	acquireExtractionLock,
	extractionLockPath,
	releaseExtractionOfExitedThread,
} = require('#src/dataLayer/archiveExtractionLock');
const {
	mintStagingId,
	stagingDirFor,
	QUOTA_REPORT_LAG_MS,
	readStagedRecord,
	removeStagingArea,
	STAGED_SUFFIX,
	stagedAreas,
	writeStagedRecord,
} = require('#src/dataLayer/archiveStaging');
const { resumeRestartRestore } = require('#src/dataLayer/restoreIntent');
const { pinBackup, readBackupPins } = require('#src/dataLayer/backupRepository');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const {
	RESTORE_META_DIR,
	acquireRestoreLock,
	releaseRestoreLock,
	restoreMarkerPresent,
	restoringMarkerPath,
	restoreMetaKey,
} = require('#src/dataLayer/restoreMarker');
const {
	newRestoreReceipt,
	readRestoreReceipt,
	restoreReceiptPath,
	writeRestoreReceipt,
} = require('#src/dataLayer/restoreReceipt');
const { recoverRestoresAtStartup, resetStartupRecoveryForTesting } = require('#src/dataLayer/restorePublication');
const { getDatabaseGeneration } = require('#src/resources/auditStore');
const { DeferredJobCompletion } = require('#src/server/jobs/deferredJobCompletion');
const {
	JOB_OWNER_INSTANCE_ID,
	forgetJobWorker,
	markJobWorkerStarted,
	reconcileInterruptedJobs,
	recordJobStaging,
	settleAbandonedJob,
	takeJobWithdrawal,
	withdrawUnstartedJob,
} = require('#src/server/jobs/jobOwnership');
const { startRequestedJob } = require('#src/server/jobs/jobRunner');
const restoreChildRunnerModule = require('#js/dataLayer/restoreChildRunner');
const archiveStagingModule = require('#js/dataLayer/archiveStaging');
const { waitFor } = require('../waitFor.js');
const { restoreChildSlotLockPath, runRestoreChild } = restoreChildRunnerModule;

const describeUnlessLmdb = process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? describe.skip : describe;

// The code under test reads these exports through their module objects at call time, so assigning one
// reaches it (the compiled build only, hence `#js`). Returns the function that puts the original back.
function replaceExport(module, name, replacement) {
	const original = module[name];
	module[name] = replacement;
	return () => {
		module[name] = original;
	};
}

const SU = { hdb_user: { username: 'admin', role: { permission: { super_user: true } } } };
const BLOB_BYTES = 20000; // over the file-storage threshold, so the blob lives in a blob root

describeUnlessLmdb('restore_backup from a get_backup archive', function () {
	this.timeout(180000);
	let sequence = 0;
	const databases = [];
	const seededJobs = [];
	const scratch = mkdtempSync(join(tmpdir(), 'harper.unit-test.restore-archive-'));
	let savedSafeMode;

	before(async function () {
		testUtils.setupTestDBPath();
		setMainIsWorker(true);
		setAnalyticsEnabled(false);
		await testUtils.ensureSystemTables();
		savedSafeMode = process.env.HARPER_SAFE_MODE;
	});

	afterEach(function () {
		if (savedSafeMode === undefined) delete process.env.HARPER_SAFE_MODE;
		else process.env.HARPER_SAFE_MODE = savedSafeMode;
		resetStartupRecoveryForTesting();
		assert.strictEqual(existsSync(extractionLockPath()), false, 'every extraction released its lock');
	});

	after(async function () {
		setAnalyticsEnabled(true);
		for (const id of seededJobs)
			await jobTable()
				.delete(id)
				.catch(() => {});
		for (const name of databases) {
			await closeDatabase(name).catch(() => {});
			const dir = resolveDatabasePath(name);
			rmSync(restoreReceiptPath(dir), { force: true });
			rmSync(restoringMarkerPath(dir), { force: true });
			for (const root of getBlobPathsForDatabaseName(name)) rmSync(root, { recursive: true, force: true });
			rmSync(backupDirForDatabase(name), { recursive: true, force: true });
		}
		rmSync(scratch, { recursive: true, force: true });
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

	async function archiveOf(Items, name, { excludeBlobs = false, gzip = true } = {}) {
		const chunks = [];
		for await (const chunk of createBackupStream(Items.primaryStore.rootStore, name, gzip, excludeBlobs))
			chunks.push(chunk);
		return Buffer.concat(chunks);
	}

	/**
	 * A database with a file-backed blob, archived with get_backup exclude_blobs=true, then changed in its
	 * records but not its blobs, so the live blob roots still hold every file the archive references.
	 */
	async function engineOnlyDatabase() {
		const name = `restore_archive_${process.pid}_${++sequence}`;
		databases.push(name);
		const Items = table(definition(name));
		await putWithBlob(Items, 'a', 'archived', randomBytes(BLOB_BYTES));
		await Items.put({ id: 'only-in-archive', label: 'archived' });
		// unflushed, as on a serving database: the records are in the archive's transaction logs alone
		const archived = await snapshot(Items);
		const archive = await archiveOf(Items, name, { excludeBlobs: true });
		await Items.delete('only-in-archive');
		await Items.put({ id: 'only-live', label: 'live' });
		await Items.primaryStore.rootStore.flush();
		return { name, dir: resolveDatabasePath(name), archive, archived, live: await snapshot(Items) };
	}

	/** Every file under the blob roots of `name`, with its bytes. */
	function blobFilesOf(name) {
		return getBlobPathsForDatabaseName(name).flatMap((root) =>
			filesUnder(root, () => true).map((path) => [path, readFileSync(path).toString('base64')])
		);
	}

	/**
	 * A database with an index and a file-backed blob, archived with get_backup, then changed so the live
	 * state differs from the archive in every record. `flushed: false` archives it as a serving database
	 * has it, with the records in its transaction logs alone.
	 */
	async function seededDatabase({ gzip = true, flushed = true } = {}) {
		const name = `restore_archive_${process.pid}_${++sequence}`;
		databases.push(name);
		const Items = table(definition(name));
		await putWithBlob(Items, 'a', 'archived', randomBytes(BLOB_BYTES));
		await Items.put({ id: 'only-in-archive', label: 'archived' });
		if (flushed) {
			await Items.primaryStore.rootStore.flush();
			await Items.indices.label.flush?.();
		}
		const archived = await snapshot(Items);
		const archive = await archiveOf(Items, name, { gzip });
		await putWithBlob(Items, 'a', 'live', randomBytes(BLOB_BYTES));
		await Items.delete('only-in-archive');
		await Items.put({ id: 'only-live', label: 'live' });
		await Items.primaryStore.rootStore.flush();
		return { name, dir: resolveDatabasePath(name), archive, archived, live: await snapshot(Items) };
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

	async function asJob(jobId, run) {
		const saved = process.env.PROCESS_NAME;
		process.env.PROCESS_NAME = `JOB-${jobId}`;
		try {
			return await run();
		} finally {
			if (saved === undefined) delete process.env.PROCESS_NAME;
			else process.env.PROCESS_NAME = saved;
		}
	}

	/**
	 * The operation as the HTTP worker runs it, with the job queued and then run as its job worker would:
	 * `executeJob` validates the job request as job creation does and records what it would queue.
	 */
	async function uploadAndRun(name, archive, options = {}) {
		const jobId = await seedJob();
		let queued;
		const response = await restoreBackupFromUpload(
			{ ...SU, operation: 'restore_backup', database: name, ...options, payload: Readable.from([archive]) },
			async (json) => {
				await validateRestoreBackup(json);
				queued = json;
				return { message: `Starting job with id ${jobId}`, job_id: jobId };
			}
		);
		assert.strictEqual(queued.payload, undefined, 'the job row never holds the upload');
		return { jobId, response, queued, result: await asJob(jobId, () => restoreBackup(queued)) };
	}

	async function requestRestore(name, options) {
		const jobId = await seedJob();
		const request = { ...SU, operation: 'restore_backup', database: name, ...options };
		await validateRestoreBackup(request);
		return { jobId, result: await asJob(jobId, () => restoreBackup(request)) };
	}

	function loadedItems(name) {
		resetDatabases();
		return getDatabases()[name]?.Items;
	}

	async function boot(name) {
		await closeDatabase(name);
		resetStartupRecoveryForTesting();
		return recoverRestoresAtStartup();
	}

	/** Every staging area left for a database, in its storage root and its blob paths. */
	/** The archive as one made before manifests (v5.3.2), which cannot say whether it carries its blobs. */
	async function withoutManifest(archive) {
		const { ARCHIVE_MANIFEST_ENTRY } = require('#src/dataLayer/backupArchiveManifest');
		const out = tarStream.pack();
		const chunks = [];
		out.on('data', (chunk) => chunks.push(chunk));
		const packed = new Promise((resolve, reject) => {
			out.on('end', resolve);
			out.on('error', reject);
		});
		const entries = tarStream.extract();
		entries.on('entry', (header, stream, next) => {
			if (header.name === ARCHIVE_MANIFEST_ENTRY) {
				stream.on('end', next);
				stream.resume();
			} else stream.pipe(out.entry(header, next));
		});
		await new Promise((resolve, reject) => {
			entries.on('finish', resolve);
			entries.on('error', reject);
			entries.end(gunzipSync(archive));
		});
		out.finalize();
		await packed;
		return gzipSync(Buffer.concat(chunks));
	}

	/** The archive with a pax-named blob file added before README.md, and where that file's zeros end: a cut there reads as a trailer. */
	async function withLongNamedEntry(archive) {
		const marker = 'long-named entry';
		const out = tarStream.pack();
		const chunks = [];
		out.on('data', (chunk) => chunks.push(chunk));
		const packed = new Promise((resolve, reject) => {
			out.on('end', resolve);
			out.on('error', reject);
		});
		const body = Buffer.concat([Buffer.from(marker), Buffer.alloc(4096)]);
		const entries = tarStream.extract();
		entries.on('entry', (header, stream, next) => {
			if (header.name === 'README.md') {
				out.entry({ name: `blobs/0/${'n'.repeat(150)}`, size: body.length }, body, (error) => {
					if (error) return next(error);
					stream.pipe(out.entry(header, next));
				});
			} else stream.pipe(out.entry(header, next));
		});
		await new Promise((resolve, reject) => {
			entries.on('finish', resolve);
			entries.on('error', reject);
			entries.end(archive);
		});
		out.finalize();
		await packed;
		const rewritten = Buffer.concat(chunks);
		return { archive: rewritten, cut: rewritten.indexOf(marker) + Math.ceil(body.length / 512) * 512 };
	}

	/** Moves an archive's times back past the quota report's lag, so a report stamped now measured it. */
	function predateReport(file) {
		const record = JSON.parse(readFileSync(file, 'utf8'));
		const shift = record.created_at - (Date.now() - QUOTA_REPORT_LAG_MS - 1000);
		record.created_at -= shift;
		record.quota_written = record.quota_written?.map(([at, bytes]) => [at - shift, bytes]);
		writeFileSync(file, JSON.stringify(record));
	}

	function predateStaging(name) {
		for (const area of stagingLeft(name)) {
			if (existsSync(join(area, 'staged.json'))) predateReport(join(area, 'staged.json'));
		}
	}

	function stagingLeft(name) {
		const dir = resolveDatabasePath(name);
		const key = restoreMetaKey(dir) + STAGED_SUFFIX;
		const locations = [join(dir, '..'), ...getBlobPathsForDatabaseName(name).map((root) => join(root, '..'))];
		return locations
			.map((location) => join(location, RESTORE_META_DIR, key))
			.filter((path) => existsSync(path))
			.flatMap((path) => readdirSync(path).map((id) => join(path, id)));
	}

	/** A refused upload is answered first; its staging is removed, and then the extraction lock released, after. */
	function refusedUploadRemoved(name) {
		return waitFor(() => stagingLeft(name).length === 0 && !existsSync(extractionLockPath()), {
			timeout: 30000,
			message: () => `left: ${JSON.stringify(stagingLeft(name))}, lock held: ${existsSync(extractionLockPath())}`,
		});
	}

	function receiptOf(dir) {
		const read = readRestoreReceipt(dir);
		assert.strictEqual(read.kind, 'valid', `expected a readable receipt, found ${JSON.stringify(read)}`);
		return read.receipt;
	}

	function filesUnder(root, predicate) {
		const found = [];
		const visit = (directory) => {
			for (const entry of readdirSync(directory, { withFileTypes: true })) {
				const path = join(directory, entry.name);
				if (entry.isDirectory()) visit(path);
				else if (predicate(path)) found.push(path);
			}
		};
		if (existsSync(root)) visit(root);
		return found;
	}

	function partsOf(stagingDir) {
		const record = readStagedRecord(stagingDir);
		return { record, engine: record.parts[0], blobs: record.parts.filter((part) => part.kind === 'blobs') };
	}

	describe('online', function () {
		it('replaces the database with the archive, blobs included, installing the staged files without copying them', async function () {
			const fixture = await seededDatabase();
			const installed = {};
			// the inodes the staged proof left, against those the swap installed
			const restoreRunner = replaceExport(
				restoreChildRunnerModule,
				'runRestoreChild',
				async (command, args, options) => {
					if (command !== 'apply-and-prove') return runRestoreChild(command, args, options);
					const { engine, blobs } = partsOf(args.stagingDir);
					const inodes = (root, predicate) =>
						new Map(filesUnder(root, predicate).map((path) => [relative(root, path), statSync(path).ino]));
					const stagedTables = inodes(engine.staged, (path) => path.endsWith('.sst'));
					const stagedBlobs = inodes(blobs[0].staged, () => true);
					assert.ok(
						stagedTables.size > 0 && stagedBlobs.size > 0,
						'precondition: a table file and a blob file are staged'
					);
					const evidence = await runRestoreChild(command, args, options);
					// before anything reopens the database here, which may compact the table files away
					const tables = inodes(engine.destination, (path) => path.endsWith('.sst'));
					installed.tables = [...stagedTables]
						.filter(([path]) => tables.has(path))
						.map(([path, ino]) => [ino, tables.get(path)]);
					const blobFiles = inodes(blobs[0].destination, () => true);
					installed.blobs = [...stagedBlobs].map(([path, ino]) => [ino, blobFiles.get(path)]);
					return evidence;
				}
			);
			let outcome;
			try {
				outcome = await uploadAndRun(fixture.name, fixture.archive);
			} finally {
				restoreRunner();
			}

			assert.match(outcome.response.archive_sha256, /^[0-9a-f]{64}$/);
			assert.strictEqual(outcome.result.archive_sha256, outcome.response.archive_sha256);
			assert.strictEqual(outcome.result.restored_from, 'upload');
			assert.strictEqual(outcome.result.backup_id, undefined);
			assert.strictEqual(outcome.result.blob_integrity, 'verified');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.ok(installed.tables.length > 0, 'a staged table file is installed');
			for (const [staged, live] of [...installed.tables, ...installed.blobs]) assert.strictEqual(live, staged);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.strictEqual(restoreMarkerPresent(fixture.dir), false);
			assert.deepStrictEqual(stagingLeft(fixture.name), [], 'the staging, replaced generation included, is gone');
			assert.strictEqual(
				existsSync(join(backupDirForDatabase(fixture.name), 'meta')),
				false,
				'no repository was needed'
			);
		});

		/** The committed receipt's evidence, read when the restore publishes, before settling removes the receipt. */
		async function committedEvidence(fixture, run) {
			const signalling = require('#js/utility/signalling');
			const signalSchemaChange = signalling.signalSchemaChange;
			let evidence;
			const restoreSignalling = replaceExport(signalling, 'signalSchemaChange', (message) => {
				if (message?.restorePhase === 'reload' && readRestoreReceipt(fixture.dir).receipt?.state === 'committed') {
					evidence = receiptOf(fixture.dir).evidence;
				}
				return signalSchemaChange(message);
			});
			try {
				return { outcome: await run(), evidence };
			} finally {
				restoreSignalling();
			}
		}

		function assertInstalledParts(evidence, record) {
			assert.deepStrictEqual(
				evidence.installed_parts,
				record.parts.map((part) => ({
					kind: part.kind,
					...(part.index === undefined ? {} : { index: part.index }),
					ino: String(statSync(part.destination, { bigint: true }).ino),
				}))
			);
			for (const [i, part] of record.parts.entries()) assert.strictEqual(evidence.installed_parts[i].ino, part.ino);
		}

		it('commits a receipt naming every part it found installed after the swap, as the staged proof recorded it', async function () {
			const fixture = await seededDatabase({ flushed: false });
			let record;
			const restoreRunner = replaceExport(
				restoreChildRunnerModule,
				'runRestoreChild',
				async (command, args, options) => {
					if (command === 'apply-and-prove') record = partsOf(args.stagingDir).record;
					return runRestoreChild(command, args, options);
				}
			);
			let committed;
			try {
				committed = await committedEvidence(fixture, () => uploadAndRun(fixture.name, fixture.archive));
			} finally {
				restoreRunner();
			}

			assert.ok(
				record.parts.some((part) => part.kind === 'blobs'),
				'precondition: the archive carries a blob root'
			);
			assertInstalledParts(committed.evidence, record);
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
		});

		it('does not commit a swap that left a blob root on the previous generation, and resume finishes it', async function () {
			const fixture = await seededDatabase({ flushed: false });
			const injected = join(scratch, `${fixture.name}.skipped`);
			const savedExecArgv = process.execArgv;
			process.env.HARPER_SKIP_BLOB_ROOT_FILE = injected;
			process.execArgv = [...savedExecArgv, '--require', require.resolve('./fixtures/skipBlobRootRestoreChild.cjs')];
			try {
				await assert.rejects(
					uploadAndRun(fixture.name, fixture.archive),
					(error) =>
						error.phase === 'prove' && /did not install blob root 0/.test(error.cause?.message ?? error.message)
				);
			} finally {
				process.execArgv = savedExecArgv;
				delete process.env.HARPER_SKIP_BLOB_ROOT_FILE;
			}
			assert.ok(existsSync(injected), 'the child ran the swap that skips blob root 0');
			const receipt = receiptOf(fixture.dir);
			assert.notStrictEqual(receipt.state, 'committed');
			assert.strictEqual(restoreMarkerPresent(fixture.dir), true);
			assert.strictEqual(loadedItems(fixture.name), undefined, 'the half-swapped database stays blocked');
			const { record, engine, blobs } = partsOf(receipt.staging_dir);
			assert.strictEqual(String(statSync(engine.destination, { bigint: true }).ino), engine.ino);
			assert.ok(existsSync(blobs[0].staged), 'blob root 0 is still staged');
			assert.ok(!existsSync(blobs[0].previous), 'and its previous generation was never moved aside');

			const { outcome, evidence } = await committedEvidence(fixture, () =>
				requestRestore(fixture.name, { resume: true })
			);

			assert.strictEqual(outcome.result.blob_integrity, 'verified');
			assertInstalledParts(evidence, record);
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});

		it('begins the restored generation after every write the replaced one took, which a resume position could name', async function () {
			const fixture = await seededDatabase();
			let staged;
			let lateWrite;
			const restoreRunner = replaceExport(
				restoreChildRunnerModule,
				'runRestoreChild',
				async (command, args, options) => {
					const result = await runRestoreChild(command, args, options);
					if (command === 'prove-staged') {
						staged = result.generation;
						const Items = table(definition(fixture.name));
						await Items.put({ id: 'after-stamp', label: 'live' });
						// the audit log key, which a portable SSE position carries
						lateWrite = (await Items.getHistoryOfRecord('after-stamp')).at(-1).localTime;
					}
					return result;
				}
			);
			try {
				await uploadAndRun(fixture.name, fixture.archive);
			} finally {
				restoreRunner();
			}
			assert.ok(lateWrite > staged.epoch, `precondition: the write's log key ${lateWrite} follows the staged stamp`);
			const restored = getDatabaseGeneration(loadedItems(fixture.name).auditStore);
			assert.strictEqual(restored.id, staged.id, 'the generation the staged proof stamped');
			assert.ok(restored.epoch > lateWrite, `epoch ${restored.epoch} must follow the write at ${lateWrite}`);
		});

		it('restores into a database that does not exist yet', async function () {
			const fixture = await seededDatabase();
			const name = `${fixture.name}_new`;
			databases.push(name);
			await uploadAndRun(name, fixture.archive);
			assert.deepStrictEqual(await snapshot(loadedItems(name)), fixture.archived);
			assert.deepStrictEqual(stagingLeft(name), []);
		});

		it('restores an archive whose bytes match the sha256 the request pinned', async function () {
			const fixture = await seededDatabase();
			const sha256 = createHash('sha256').update(fixture.archive).digest('hex');
			const outcome = await uploadAndRun(fixture.name, fixture.archive, { sha256 });
			assert.strictEqual(outcome.response.archive_sha256, sha256);
			assert.strictEqual(outcome.result.archive_sha256, sha256);
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});

		it('restores a plain tar, as get_backup gzip=false writes it, blobs included', async function () {
			const fixture = await seededDatabase({ gzip: false });
			assert.notDeepStrictEqual(fixture.archive.subarray(0, 2), Buffer.from([0x1f, 0x8b]), 'precondition: not gzipped');
			const outcome = await uploadAndRun(fixture.name, fixture.archive);
			assert.strictEqual(outcome.result.blob_integrity, 'verified');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});

		it('restores a plain tar with long-named entries whole, and refuses it cut between two entries after zeros', async function () {
			// unflushed: the archived records are in its transaction logs alone
			const fixture = await seededDatabase({ gzip: false, flushed: false });
			const Items = getDatabases()[fixture.name].Items;
			const { archive, cut } = await withLongNamedEntry(fixture.archive);
			const truncated = archive.subarray(0, cut);
			assert.ok(
				truncated.subarray(-1024).every((byte) => byte === 0),
				'precondition: the cut archive ends in zeros'
			);
			await assert.rejects(uploadAndRun(fixture.name, truncated), (error) => {
				assert.strictEqual(error.statusCode, 400);
				assert.match(error.message, /end-of-archive marker/);
				return true;
			});
			await refusedUploadRemoved(fixture.name);
			assert.deepStrictEqual(await snapshot(Items), fixture.live);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			const outcome = await uploadAndRun(fixture.name, archive);
			assert.strictEqual(outcome.result.blob_integrity, 'verified');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});

		it('leaves the database serving and unchanged, and no staging, when the archive is corrupt', async function () {
			const fixture = await seededDatabase();
			const Items = getDatabases()[fixture.name].Items;
			const truncated = fixture.archive.subarray(0, fixture.archive.length - 100);
			await assert.rejects(uploadAndRun(fixture.name, truncated), (error) => error.statusCode === 400);
			await refusedUploadRemoved(fixture.name);
			const pinned = 'f'.repeat(64);
			await assert.rejects(
				uploadAndRun(fixture.name, fixture.archive, { sha256: pinned }),
				/not the f+ the request pinned/
			);
			assert.deepStrictEqual(await snapshot(Items), fixture.live);
			await refusedUploadRemoved(fixture.name);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
		});

		it('fails the staged proof on a corrupted block of a secondary-index store, before the database is touched', async function () {
			const fixture = await seededDatabase();
			const Items = getDatabases()[fixture.name].Items;
			const { stagingDir } = await stageArchive(Readable.from([fixture.archive]), {
				databaseName: fixture.name,
				databaseDir: fixture.dir,
				blobRoots: getBlobPathsForDatabaseName(fixture.name),
				acceptIncompatible: false,
				restoredFrom: 'upload',
			});
			const { engine } = partsOf(stagingDir);
			// a table file names its column family in its properties block
			const indexTables = filesUnder(engine.staged, (path) => path.endsWith('.sst')).filter((path) => {
				const contents = readFileSync(path);
				// the catalogue's table file holds the index's name as a key, and names its own family
				return contents.includes('Items/label') && !contents.includes('__dbis__');
			});
			assert.strictEqual(indexTables.length, 1, 'precondition: the index store is in a table file of its own');
			const contents = readFileSync(indexTables[0]);
			// the first data block starts the file; the primary store never reads it
			contents[8] ^= 0xff;
			writeFileSync(indexTables[0], contents);

			await assert.rejects(
				restoreStagedArchive(
					{
						databaseName: fixture.name,
						databaseDir: fixture.dir,
						stagingId: basename(stagingDir),
						acceptUnverifiedBlobs: false,
					},
					() => assert.fail('a failed proof publishes nothing')
				),
				// the store scan finds it, unless the engine's own flush or compaction reads the block first
				/could not read its store 'Items\/label'|block checksum mismatch/
			);
			assert.deepStrictEqual(stagingLeft(fixture.name), [], 'a failed proof removes its staging');
			assert.deepStrictEqual(await snapshot(Items), fixture.live, 'the target was never closed');
		});

		it('reads a column family no table opens, and fails the proof when that family is damaged', async function () {
			const fixture = await seededDatabase();
			const Items = getDatabases()[fixture.name].Items;
			// what a table drop that never finished leaves: a family the catalogue no longer names
			const leftover = openRocksDatabase(Items.primaryStore.rootStore.path, { name: 'leftover_family' });
			for (let i = 0; i < 100; i++) leftover.putSync(`leftover-${i}`, { i });
			await leftover.flush();
			leftover.close();
			const archive = await archiveOf(Items, fixture.name);
			const stage = () =>
				stageArchive(Readable.from([archive]), {
					databaseName: fixture.name,
					databaseDir: fixture.dir,
					blobRoots: getBlobPathsForDatabaseName(fixture.name),
					acceptIncompatible: false,
					restoredFrom: 'upload',
				});

			const bounded = { timeoutMs: 60000 };
			const whole = await stage();
			await runRestoreChild('prove-staged', { stagingDir: whole.stagingDir, databaseName: fixture.name }, bounded);
			const proven = readStagedRecord(whole.stagingDir);
			assert.strictEqual(proven.state, 'proven');
			assert.ok(proven.evidence.stores_read.includes('leftover_family'), JSON.stringify(proven.evidence.stores_read));
			assert.ok(proven.evidence.stores_read.includes('Items/label'), 'and the index store');
			for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });

			const damaged = await stage();
			const { engine } = partsOf(damaged.stagingDir);
			const familyTables = filesUnder(engine.staged, (path) => path.endsWith('.sst')).filter((path) =>
				readFileSync(path).includes('leftover_family')
			);
			assert.strictEqual(familyTables.length, 1, 'precondition: the family is in a table file of its own');
			const contents = readFileSync(familyTables[0]);
			contents[8] ^= 0xff;
			writeFileSync(familyTables[0], contents);
			await assert.rejects(
				runRestoreChild('prove-staged', { stagingDir: damaged.stagingDir, databaseName: fixture.name }, bounded),
				// RocksDB itself may meet the damaged block first, when the proof's stamp flushes on close
				/could not read its store 'leftover_family'|block checksum mismatch/
			);
			const slot = tryFileLock(restoreChildSlotLockPath());
			if (slot) fileLockRelease(slot);
			assert.ok(slot, 'the failed proof left no child holding the instance slot');
			for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
		});

		it('proves the staged blobs, never the live blob roots', async function () {
			const fixture = await seededDatabase();
			const liveRoot = getBlobPathsForDatabaseName(fixture.name)[0];
			const { stagingDir } = await stageArchive(Readable.from([fixture.archive]), {
				databaseName: fixture.name,
				databaseDir: fixture.dir,
				blobRoots: getBlobPathsForDatabaseName(fixture.name),
				acceptIncompatible: false,
				restoredFrom: 'upload',
			});
			const { blobs } = partsOf(stagingDir);
			const stagedBlob = filesUnder(blobs[0].staged, () => true)[0];
			// the live root lacks the file the archive references, so a proof reading the live roots fails
			rmSync(join(liveRoot, relative(blobs[0].staged, stagedBlob)), { force: true });
			const before = filesUnder(liveRoot, () => true).map((path) => [
				path,
				statSync(path).mtimeMs,
				readFileSync(path).toString('base64'),
			]);

			await runRestoreChild('prove-staged', { stagingDir, databaseName: fixture.name });

			const proven = readStagedRecord(stagingDir);
			assert.strictEqual(proven.state, 'proven');
			assert.strictEqual(proven.evidence.blobs.blob_integrity, 'verified');
			assert.ok(proven.evidence.blobs.references > 0);
			const after = filesUnder(liveRoot, () => true).map((path) => [
				path,
				statSync(path).mtimeMs,
				readFileSync(path).toString('base64'),
			]);
			assert.deepStrictEqual(after, before, 'the live blob root is byte-for-byte untouched');
			for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
		});

		it('reports a failed staged proof as the archive, which has replaced nothing yet', async function () {
			const fixture = await seededDatabase();
			const { stagingDir } = await stageArchive(Readable.from([fixture.archive]), {
				databaseName: fixture.name,
				databaseDir: fixture.dir,
				blobRoots: getBlobPathsForDatabaseName(fixture.name),
				acceptIncompatible: false,
				restoredFrom: 'upload',
			});
			const { blobs } = partsOf(stagingDir);
			rmSync(filesUnder(blobs[0].staged, () => true)[0]);

			await assert.rejects(runRestoreChild('prove-staged', { stagingDir, databaseName: fixture.name }), (error) => {
				assert.strictEqual(error.statusCode, 409);
				assert.match(
					error.message,
					/^The extracted \S+ database references blob files the archive does not contain .*to restore it anyway$/
				);
				return true;
			});
			for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
		});

		it('refuses a blob reference outside the blob paths, whatever accept_unverified_blobs says', async function () {
			const name = `restore_archive_${process.pid}_${++sequence}`;
			databases.push(name);
			const Items = table(definition(name));
			await putWithBlob(Items, 'a', 'archived', randomBytes(BLOB_BYTES));
			// a file ID a crafted archive chose, climbing out of the blob root
			const reference = new Packr({ useRecords: false }).pack([{ size: BLOB_BYTES }, 0, '../../xyz']);
			const forged = decodeFromDatabase(
				() => unpack(Buffer.concat([Buffer.from([0xc7, reference.length, 11]), reference])),
				Items.primaryStore.rootStore
			);
			await Items.put({ id: 'forged', label: 'forged', data: forged });
			await Items.primaryStore.rootStore.flush();
			const { stagingDir } = await stageArchive(Readable.from([await archiveOf(Items, name)]), {
				databaseName: name,
				databaseDir: resolveDatabasePath(name),
				blobRoots: getBlobPathsForDatabaseName(name),
				acceptIncompatible: false,
				restoredFrom: 'upload',
			});
			try {
				await assert.rejects(
					runRestoreChild('prove-staged', { stagingDir, databaseName: name, acceptUnverifiedBlobs: true }),
					(error) => error.statusCode === 409 && /1 blob reference\(s\) outside its blob paths/.test(error.message)
				);
			} finally {
				for (const area of stagingLeft(name)) rmSync(area, { recursive: true, force: true });
			}
		});

		it('refuses up front, with 507, an upload larger than the space beside the database', async function () {
			const fixture = await seededDatabase();
			const payload = Readable.from([fixture.archive]);
			payload.requestContentLength = 2 ** 60;
			await assert.rejects(
				restoreBackupFromUpload({ ...SU, database: fixture.name, payload }, () => assert.fail('nothing is queued')),
				(error) =>
					error.statusCode === 507 &&
					/more than the \d+ this restore may use/.test(error.message) &&
					/includes the tar and upload framing/.test(error.message)
			);
			assert.strictEqual(payload.readableDidRead, false, 'not a byte of it was read');
			await refusedUploadRemoved(fixture.name);
		});

		it('answers a refused upload before its staging is removed, and admits the next once it is', async function () {
			const fixture = await seededDatabase();
			let openGate;
			const gate = new Promise((resolve) => (openGate = resolve));
			let removals = 0;
			const { removeStagingArea } = archiveStagingModule;
			const removal = replaceExport(archiveStagingModule, 'removeStagingArea', async (areas) => {
				removals++;
				await gate;
				return removeStagingArea(areas);
			});
			try {
				const pinned = 'f'.repeat(64);
				const refused = assert.rejects(
					uploadAndRun(fixture.name, fixture.archive, { sha256: pinned }),
					/not the f+ the request pinned/
				);
				await Promise.race([
					refused,
					new Promise((_, reject) =>
						setTimeout(() => reject(new Error('the refusal waited for its staging to be removed')), 20000)
					),
				]);
				assert.strictEqual(removals, 1);
				assert.notDeepStrictEqual(stagingLeft(fixture.name), [], 'precondition: the removal is still pending');
				await assert.rejects(uploadAndRun(fixture.name, fixture.archive), (error) => error.statusCode === 409);
			} finally {
				openGate();
				removal();
			}
			await refusedUploadRemoved(fixture.name);
			const { result } = await uploadAndRun(fixture.name, fixture.archive);
			assert.strictEqual(result.restored_from, 'upload');
		});

		it('charges an admission with the archives staged since the quota report, until they are removed', async function () {
			const fixture = await seededDatabase();
			const stage = () =>
				stageArchive(Readable.from([fixture.archive]), {
					databaseName: fixture.name,
					databaseDir: fixture.dir,
					blobRoots: getBlobPathsForDatabaseName(fixture.name),
					acceptIncompatible: false,
					restoredFrom: 'upload',
				});
			const { record } = await stage();
			const payload = record.archive.payload_bytes;
			for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
			const quotaReport = join(env.get('rootPath'), 'quota-status.json');
			const quotaBytes = 64 * 1024 ** 3;
			const reserve = Math.floor(quotaBytes * 0.05);
			// room for one extraction and a half
			const usedBytes = quotaBytes - reserve - Math.floor(payload * 1.5);
			const report = (updatedAt) => writeFileSync(quotaReport, JSON.stringify({ usedBytes, quotaBytes, updatedAt }));
			const before = Date.now() - 1000;
			report(before);
			try {
				await stage();
				// the report predates the first archive, so it cannot count it
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// nor can one stamped since, whose usage host-manager may have measured before the archive
				report(Date.now());
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// a report that measured after the archive counts it
				predateStaging(fixture.name);
				await stage();
				report(before);
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// removed archives no longer occupy the quota
				for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
				await stage();
			} finally {
				rmSync(quotaReport, { force: true });
				for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
			}
		});

		it('charges the quota only what an archive wrote under its root, counted with no report too', async function () {
			const fixture = await seededDatabase();
			const rootPath = env.get('rootPath');
			const outside = mkdtempSync(join(dirname(rootPath), 'harper.unit-test.outside-root-'));
			let staged;
			try {
				// the database directory outside the root, its blob root inside it, and no quota report
				staged = await stageArchive(Readable.from([fixture.archive]), {
					databaseName: fixture.name,
					databaseDir: join(outside, fixture.name),
					blobRoots: getBlobPathsForDatabaseName(fixture.name),
					acceptIncompatible: false,
					restoredFrom: 'upload',
				});
				const { quota_bytes, payload_bytes } = staged.record.archive;
				assert.ok(quota_bytes >= BLOB_BYTES && quota_bytes < payload_bytes, JSON.stringify(staged.record.archive));
			} finally {
				if (staged) await removeStagingArea(stagedAreas(staged.record));
				rmSync(outside, { recursive: true, force: true });
			}

			const stage = () =>
				stageArchive(Readable.from([fixture.archive]), {
					databaseName: fixture.name,
					databaseDir: fixture.dir,
					blobRoots: getBlobPathsForDatabaseName(fixture.name),
					acceptIncompatible: false,
					restoredFrom: 'upload',
				});
			const { record } = await stage();
			const payload = record.archive.payload_bytes;
			for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
			const metaDir = join(fixture.dir, '..', RESTORE_META_DIR);
			const charge = join(metaDir, `${mintStagingId()}.charge`);
			const quotaReport = join(env.get('rootPath'), 'quota-status.json');
			const quotaBytes = 64 * 1024 ** 3;
			const usedBytes = quotaBytes - Math.floor(quotaBytes * 0.05) - Math.floor(payload * 1.5);
			writeFileSync(quotaReport, JSON.stringify({ usedBytes, quotaBytes, updatedAt: Date.now() - 1000 }));
			const charging = (quota_bytes) =>
				writeFileSync(
					charge,
					JSON.stringify({ archive: { payload_bytes: payload * 10, quota_bytes }, created_at: Date.now() })
				);
			try {
				// an archive whose payload went outside the root charges the quota nothing for it
				charging(0);
				await stage();
				for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
				charging(payload);
				await assert.rejects(stage(), (error) => error.statusCode === 507);
			} finally {
				rmSync(quotaReport, { force: true });
				rmSync(charge, { force: true });
				for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
			}
		});

		it('bounds a blob root inside the quota root by the quota when the database directory outside it shares its device', async function () {
			const fixture = await seededDatabase({ flushed: false });
			const rootPath = env.get('rootPath');
			const outside = mkdtempSync(join(dirname(rootPath), 'harper.unit-test.outside-root-'));
			const quotaReport = join(rootPath, 'quota-status.json');
			const stage = () =>
				stageArchive(Readable.from([fixture.archive]), {
					databaseName: fixture.name,
					databaseDir: join(outside, fixture.name),
					blobRoots: getBlobPathsForDatabaseName(fixture.name),
					acceptIncompatible: false,
					restoredFrom: 'upload',
				});
			const clear = (staged) => removeStagingArea(stagedAreas(staged.record));
			try {
				const first = await stage();
				await clear(first);
				const { quota_bytes, payload_bytes } = first.record.archive;
				assert.strictEqual(
					statSync(first.record.parts[0].staged, { throwIfNoEntry: false }),
					undefined,
					'precondition: removed'
				);
				assert.strictEqual(
					statSync(outside).dev,
					statSync(getBlobPathsForDatabaseName(fixture.name)[0]).dev,
					'precondition: one device'
				);
				const quotaBytes = 64 * 1024 ** 3;
				const report = (room) =>
					writeFileSync(
						quotaReport,
						JSON.stringify({
							usedBytes: quotaBytes - Math.floor(quotaBytes * 0.05) - room,
							quotaBytes,
							updatedAt: Date.now(),
						})
					);
				// the device has room for the whole archive; the quota has room for less than its blobs
				report(Math.floor(quota_bytes / 2));
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// room for the blobs alone admits it: the engine part outside the root takes nothing from the quota
				report(quota_bytes + Math.floor((payload_bytes - quota_bytes) / 2));
				await clear(await stage());
			} finally {
				rmSync(quotaReport, { force: true });
				rmSync(outside, { recursive: true, force: true });
				for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
			}
		});

		it('keeps charging an installed archive once its staging is removed, until a quota report counts it', async function () {
			const fixture = await seededDatabase();
			const stage = () =>
				stageArchive(Readable.from([fixture.archive]), {
					databaseName: fixture.name,
					databaseDir: fixture.dir,
					blobRoots: getBlobPathsForDatabaseName(fixture.name),
					acceptIncompatible: false,
					restoredFrom: 'upload',
				});
			const clearStaging = () => {
				for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
			};
			const metaDir = join(fixture.dir, '..', RESTORE_META_DIR);
			const chargesLeft = () => readdirSync(metaDir).filter((name) => name.endsWith('.charge'));
			const { record } = await stage();
			// every archive this suite installed before now had no quota report to predate it
			assert.deepStrictEqual(chargesLeft(), []);
			const payload = record.archive.payload_bytes;
			clearStaging();
			const quotaReport = join(env.get('rootPath'), 'quota-status.json');
			const quotaBytes = 64 * 1024 ** 3;
			const reserve = Math.floor(quotaBytes * 0.05);
			// room for one extraction and a half
			const usedBytes = quotaBytes - reserve - Math.floor(payload * 1.5);
			const report = (updatedAt) => writeFileSync(quotaReport, JSON.stringify({ usedBytes, quotaBytes, updatedAt }));
			const before = Date.now() - 1000;
			report(before);
			const name = `${fixture.name}_new`;
			databases.push(name);
			try {
				// staged and withdrawn, never installed: nothing of it is left to charge
				const withdrawn = await stage();
				await archiveStagingModule.keepInstalledCharge(withdrawn.stagingDir);
				assert.deepStrictEqual(chargesLeft(), []);
				clearStaging();

				await uploadAndRun(name, fixture.archive);
				assert.deepStrictEqual(stagingLeft(name), []);
				assert.strictEqual(chargesLeft().length, 1);
				// the new database's bytes are on disk, and the report predates them
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// a report that measured them since counts them itself
				for (const charge of chargesLeft()) predateReport(join(metaDir, charge));
				report(Date.now());
				await stage();
				clearStaging();
				// a report taken between an upload and its install counts the archive in staging, so no charge follows it
				const jobId = await seedJob();
				let queued;
				await restoreBackupFromUpload(
					{ ...SU, operation: 'restore_backup', database: name, payload: Readable.from([fixture.archive]) },
					async (json) => {
						queued = json;
						return { message: `Starting job with id ${jobId}`, job_id: jobId };
					}
				);
				predateStaging(name);
				report(Date.now());
				await asJob(jobId, () => restoreBackup(queued));
				const [first] = chargesLeft();
				assert.deepStrictEqual(chargesLeft(), [first]);
				// a charge older than any report still read is removed when the next archive is installed
				writeFileSync(join(metaDir, first), JSON.stringify({ archive: { quota_bytes: payload }, created_at: 1 }));
				report(before);
				await uploadAndRun(name, fixture.archive);
				assert.strictEqual(chargesLeft().length, 1);
				assert.notStrictEqual(chargesLeft()[0], first);
			} finally {
				rmSync(quotaReport, { force: true });
				for (const left of chargesLeft()) rmSync(join(metaDir, left), { force: true });
				clearStaging();
			}
		});

		it('leaves the staging, whose record still charges, when the charge cannot be kept', async function () {
			const fixture = await seededDatabase();
			const stage = () =>
				stageArchive(Readable.from([fixture.archive]), {
					databaseName: fixture.name,
					databaseDir: fixture.dir,
					blobRoots: getBlobPathsForDatabaseName(fixture.name),
					acceptIncompatible: false,
					restoredFrom: 'upload',
				});
			const metaDir = join(fixture.dir, '..', RESTORE_META_DIR);
			const { record } = await stage();
			const payload = record.archive.payload_bytes;
			for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
			const quotaReport = join(env.get('rootPath'), 'quota-status.json');
			const quotaBytes = 64 * 1024 ** 3;
			const usedBytes = quotaBytes - Math.floor(quotaBytes * 0.05) - Math.floor(payload * 1.5);
			writeFileSync(quotaReport, JSON.stringify({ usedBytes, quotaBytes, updatedAt: Date.now() - 1000 }));
			const name = `${fixture.name}_new`;
			databases.push(name);
			let blocked;
			try {
				const jobId = await seedJob();
				let queued;
				await restoreBackupFromUpload(
					{ ...SU, operation: 'restore_backup', database: name, payload: Readable.from([fixture.archive]) },
					async (json) => {
						queued = json;
						return { message: `Starting job with id ${jobId}`, job_id: jobId };
					}
				);
				// a directory where the charge goes, so the record cannot be moved there
				blocked = join(metaDir, `${queued.staging_id}.charge`);
				require('node:fs').mkdirSync(join(blocked, 'held'), { recursive: true });
				const result = await asJob(jobId, () => restoreBackup(queued));
				assert.strictEqual(result.restored_from, 'upload', 'the restore itself is unaffected');
				assert.deepStrictEqual(await snapshot(loadedItems(name)), fixture.archived);
				const [left] = stagingLeft(name);
				assert.strictEqual(readStagedRecord(left).staging_id, queued.staging_id);
				// what stood in the charge's place cannot be read, so an admission is refused rather than guessed
				await assert.rejects(
					stage(),
					(error) => error.statusCode === 503 && /retry the upload shortly/.test(error.message)
				);
				rmSync(blocked, { recursive: true, force: true });
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// nor is a directory of records that cannot be listed an empty one
				if (process.platform !== 'win32' && process.getuid() !== 0) {
					const areas = join(left, '..');
					require('node:fs').chmodSync(areas, 0o000);
					try {
						await assert.rejects(stage(), (error) => error.statusCode === 503);
					} finally {
						require('node:fs').chmodSync(areas, 0o700);
					}
				}
			} finally {
				rmSync(quotaReport, { force: true });
				if (blocked) rmSync(blocked, { recursive: true, force: true });
				for (const area of [...stagingLeft(name), ...stagingLeft(fixture.name)])
					rmSync(area, { recursive: true, force: true });
			}
		});

		it('charges an archive whose staging is removed while an admission is reading it', async function () {
			const fixture = await seededDatabase();
			const stage = () =>
				stageArchive(Readable.from([fixture.archive]), {
					databaseName: fixture.name,
					databaseDir: fixture.dir,
					blobRoots: getBlobPathsForDatabaseName(fixture.name),
					acceptIncompatible: false,
					restoredFrom: 'upload',
				});
			const metaDir = join(fixture.dir, '..', RESTORE_META_DIR);
			const { stagingDir, record } = await stage();
			const payload = record.archive.payload_bytes;
			const charge = join(metaDir, `${record.staging_id}.charge`);
			const quotaReport = join(env.get('rootPath'), 'quota-status.json');
			const quotaBytes = 64 * 1024 ** 3;
			const usedBytes = quotaBytes - Math.floor(quotaBytes * 0.05) - Math.floor(payload * 1.5);
			writeFileSync(quotaReport, JSON.stringify({ usedBytes, quotaBytes, updatedAt: Date.now() - 60000 }));
			// the handoff a finishing restore makes, placed after the admission has listed the areas and
			// before it reads this one: the charge is written, then the area is removed
			const fsPromises = require('node:fs/promises');
			const { readdir } = fsPromises;
			let handedOff = false;
			fsPromises.readdir = async (directory, ...rest) => {
				const names = await readdir(directory, ...rest);
				if (!handedOff && directory === join(stagingDir, '..')) {
					handedOff = true;
					writeFileSync(charge, JSON.stringify({ archive: { quota_bytes: payload }, created_at: record.created_at }));
					rmSync(stagingDir, { recursive: true, force: true });
				}
				return names;
			};
			try {
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				assert.ok(handedOff, 'the admission listed the areas');
			} finally {
				fsPromises.readdir = readdir;
				rmSync(quotaReport, { force: true });
				rmSync(charge, { force: true });
				for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
			}
		});

		describe('what a quota report could not have seen (harper#5605)', function () {
			let fixture, quotaReport, report;
			const stage = (input = fixture.archive) =>
				stageArchive(Readable.from(Buffer.isBuffer(input) ? [input] : input), {
					databaseName: fixture.name,
					databaseDir: fixture.dir,
					blobRoots: getBlobPathsForDatabaseName(fixture.name),
					acceptIncompatible: false,
					restoredFrom: 'upload',
				});
			/** Room for one extraction and a half under the quota, by a report stamped at `updatedAt`. */
			async function roomForOneAndAHalf() {
				fixture = await seededDatabase({ gzip: false, flushed: false });
				const staged = await stage();
				await removeStagingArea(stagedAreas(staged.record));
				const payload = staged.record.archive.payload_bytes;
				assert.strictEqual(staged.record.archive.quota_bytes, payload, 'precondition: all of it under the root');
				quotaReport = join(env.get('rootPath'), 'quota-status.json');
				const quotaBytes = 64 * 1024 ** 3;
				const usedBytes = quotaBytes - Math.floor(quotaBytes * 0.05) - Math.floor(payload * 1.5);
				report = (updatedAt, fields = {}) =>
					writeFileSync(quotaReport, JSON.stringify({ usedBytes, quotaBytes, updatedAt, ...fields }));
				return payload;
			}
			async function admitted() {
				const staged = await stage();
				await removeStagingArea(stagedAreas(staged.record));
			}
			afterEach(function () {
				if (quotaReport) rmSync(quotaReport, { force: true });
				if (fixture) for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
			});

			it('samples, while it extracts, the bytes under the quota root whose writes have completed', async function () {
				fixture = await seededDatabase({ gzip: false, flushed: false });
				const half = Math.floor(fixture.archive.length / 2);
				const metaDir = join(fixture.dir, '..', RESTORE_META_DIR);
				const onDisk = (path) => {
					const stats = statSync(path);
					if (!stats.isDirectory()) return stats.size;
					let bytes = 0;
					for (const entry of readdirSync(path)) bytes += onDisk(join(path, entry));
					return bytes;
				};
				const before = existsSync(metaDir) ? onDisk(metaDir) : 0;
				async function* paused() {
					yield fixture.archive.subarray(0, half);
					// once part of the archive is written, long enough for two of the samples taken once a second
					await waitFor(() => existsSync(metaDir) && onDisk(metaDir) > before, { timeout: 10000 });
					await delay(2500);
					yield fixture.archive.subarray(half);
				}
				const { record } = await stage(paused());
				const samples = record.quota_written;
				assert.ok(Array.isArray(samples) && samples.length > 0, JSON.stringify(record));
				for (let i = 1; i < samples.length; i++) {
					assert.ok(samples[i][0] >= samples[i - 1][0] && samples[i][1] > samples[i - 1][1], JSON.stringify(samples));
				}
				assert.ok(
					samples.some(([at, bytes]) => at < record.created_at && bytes > 0 && bytes < record.archive.quota_bytes),
					`a sample taken in the pause: ${JSON.stringify(samples)} of ${record.archive.quota_bytes}`
				);
				// and one when it stops, so the last second of writes is not left out
				assert.strictEqual(samples.at(-1)[1], record.archive.quota_bytes);
			});

			it('charges an archive a report measured partway through only for what it wrote after', async function () {
				const quotaBytes = await roomForOneAndAHalf();
				const { stagingDir } = await stage();
				const file = join(stagingDir, 'staged.json');
				const sampled = (samples) => {
					const record = JSON.parse(readFileSync(file, 'utf8'));
					writeFileSync(file, JSON.stringify({ ...record, quota_written: samples, created_at: Date.now() }));
				};
				// measured QUOTA_REPORT_LAG_MS ago at the earliest, before the archive was finished
				report(Date.now());
				sampled([]);
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// all but 1000 bytes were written before the report measured
				report(Date.now());
				sampled([
					[Date.now() - QUOTA_REPORT_LAG_MS - 60000, 10],
					[Date.now() - QUOTA_REPORT_LAG_MS - 1000, quotaBytes - 1000],
				]);
				await admitted();
				// a sample taken after the measurement says nothing about what it counted
				sampled([[Date.now() - QUOTA_REPORT_LAG_MS + 30000, quotaBytes - 1000]]);
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// unless host-manager says it measured later than its lag allows for
				report(Date.now(), { measuredAt: Date.now() - 10000 });
				sampled([[Date.now() - 20000, quotaBytes - 1000]]);
				await admitted();
				// or earlier: then a sample taken since is not credited, though it is older than the lag allows for
				report(Date.now(), { measuredAt: Date.now() - QUOTA_REPORT_LAG_MS - 60000 });
				sampled([[Date.now() - QUOTA_REPORT_LAG_MS - 30000, quotaBytes - 1000]]);
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				report(Date.now());
				// a measurement time it cannot use takes nothing off, and the report still bounds the restore
				report(Date.now(), { measuredAt: Date.now() - 6 * 60000 });
				sampled([[Date.now() - 7 * 60000, quotaBytes - 1000]]);
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				report(Date.now(), { measuredAt: 'earlier' });
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// an unset one is as absent
				report(Date.now(), { measuredAt: null });
				sampled([[Date.now() - QUOTA_REPORT_LAG_MS - 1000, quotaBytes - 1000]]);
				await admitted();
				report(Date.now());
				// nor does one that is not a sample
				sampled([[Date.now() - QUOTA_REPORT_LAG_MS - 1000, 'all of it']]);
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// nor samples out of order, as a clock stepping back leaves them
				sampled([
					[Date.now() - QUOTA_REPORT_LAG_MS + 30000, 10],
					[Date.now() - QUOTA_REPORT_LAG_MS - 1000, quotaBytes - 1000],
				]);
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// nor bytes that fall, though they fall after the measurement
				sampled([
					[Date.now() - QUOTA_REPORT_LAG_MS - 1000, quotaBytes - 1000],
					[Date.now() - QUOTA_REPORT_LAG_MS + 30000, quotaBytes - 500],
					[Date.now() - QUOTA_REPORT_LAG_MS + 40000, quotaBytes - 800],
				]);
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// nor is an archive finished before the measurement if a sample is later than its own time: a
				// clock stepped back under it, and it is charged whole
				report(Date.now(), { measuredAt: Date.now() - 10000 });
				sampled([[Date.now() - 5000, quotaBytes - 1000]]);
				const stepped = JSON.parse(readFileSync(file, 'utf8'));
				writeFileSync(file, JSON.stringify({ ...stepped, created_at: Date.now() - 20000 }));
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				writeFileSync(file, JSON.stringify({ ...stepped, created_at: Date.now() - 20000, quota_written: [] }));
				await admitted();
				report(Date.now());
				// and a record with no time of its own is charged as if written since
				sampled([]);
				const timeless = JSON.parse(readFileSync(file, 'utf8'));
				writeFileSync(file, JSON.stringify({ ...timeless, created_at: null }));
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// a charge an installed archive keeps is judged by the same samples
				report(Date.now());
				sampled([[Date.now() - QUOTA_REPORT_LAG_MS - 1000, quotaBytes - 1000]]);
				const charge = join(stagingDir, '..', '..', `${basename(stagingDir)}.charge`);
				renameSync(file, charge);
				try {
					await admitted();
					const record = JSON.parse(readFileSync(charge, 'utf8'));
					writeFileSync(charge, JSON.stringify({ ...record, quota_written: [] }));
					await assert.rejects(stage(), (error) => error.statusCode === 507);
				} finally {
					rmSync(charge, { force: true });
				}
			});

			it('keeps an installed archive’s charge while the quota report on disk is not one it can trust', async function () {
				await roomForOneAndAHalf();
				const name = `${fixture.name}_installed`;
				databases.push(name);
				const metaDir = join(fixture.dir, '..', RESTORE_META_DIR);
				const charges = () => readdirSync(metaDir).filter((entry) => entry.endsWith('.charge'));
				const earlier = charges();
				const kept = () => charges().filter((entry) => !earlier.includes(entry)).length;
				try {
					// stamped in the future, so it says nothing about when usage was measured
					report(Date.now() + 10 * 60000);
					await uploadAndRun(name, fixture.archive);
					assert.strictEqual(kept(), 1);
					// one that cannot be read says nothing either
					writeFileSync(quotaReport, '{"usedBytes":');
					await uploadAndRun(name, fixture.archive);
					assert.strictEqual(kept(), 2);
					// a fresh report that measured before the installs does not count them
					report(Date.now());
					await assert.rejects(stage(), (error) => error.statusCode === 507);
				} finally {
					for (const entry of charges()) if (!earlier.includes(entry)) rmSync(join(metaDir, entry), { force: true });
				}
			});

			it('charges an area left without its record for the files written since the report, until it is removed', async function () {
				await roomForOneAndAHalf();
				const { stagingDir, record } = await stage();
				const areas = stagedAreas(record);
				// as a removal that took the record and then failed
				rmSync(join(stagingDir, 'staged.json'));
				report(Date.now() - 1000);
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// a report that measured well after the files were last written counted them
				const measuredAt = Date.now() - 1000 - QUOTA_REPORT_LAG_MS;
				const before = new Date(measuredAt - 5 * 60000);
				for (const area of areas) for (const path of filesUnder(area, () => true)) utimesSync(path, before, before);
				await admitted();
				// one file written since is charged again, and alone
				const [newest] = filesUnder(areas[0], () => true);
				writeFileSync(newest, randomBytes(record.archive.payload_bytes));
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// as is one written just before the measurement, whose blocks may have been allocated after it
				const justBefore = new Date(measuredAt - 5000);
				utimesSync(newest, justBefore, justBefore);
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				// nor is a directory of it that cannot be read an empty one
				if (process.platform !== 'win32' && process.getuid() !== 0) {
					utimesSync(newest, before, before);
					await admitted();
					const engine = record.parts[0].staged;
					require('node:fs').chmodSync(engine, 0o000);
					try {
						await assert.rejects(stage(), (error) => error.statusCode === 503 && error.message.includes(engine));
					} finally {
						require('node:fs').chmodSync(engine, 0o700);
					}
				}
				// nor is a record that cannot be parsed one that charges nothing
				writeFileSync(join(stagingDir, 'staged.json'), '{"archive":');
				utimesSync(newest, new Date(), new Date());
				await assert.rejects(stage(), (error) => error.statusCode === 507);
				for (const area of areas) rmSync(area, { recursive: true, force: true });
				await admitted();
			});
		});

		it('refuses a second upload while one is being extracted, before reading it', async function () {
			const fixture = await seededDatabase();
			const release = await acquireExtractionLock(mintStagingId(), []);
			try {
				const payload = Readable.from([fixture.archive]);
				await assert.rejects(
					restoreBackupFromUpload({ ...SU, database: fixture.name, payload }, () => assert.fail('nothing is queued')),
					(error) => error.statusCode === 409
				);
			} finally {
				release();
			}
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});
	});

	describe('who owns what an upload extracted (harper#4438)', function () {
		/** A job row this process owns, as `addJob` writes one; removed again by the returned function. */
		async function ownedJob(fields) {
			const id = randomUUID();
			await jobTable().put({
				id,
				type: 'restore_backup',
				status: JOB_STATUS_ENUM.IN_PROGRESS,
				owner_instance: JOB_OWNER_INSTANCE_ID,
				owner_pid: process.pid,
				created_datetime: Date.now(),
				...fields,
			});
			return { id, remove: () => jobTable().delete(id) };
		}

		function stage(fixture, options = {}) {
			return stageArchive(Readable.from([fixture.archive]), {
				databaseName: fixture.name,
				databaseDir: fixture.dir,
				blobRoots: getBlobPathsForDatabaseName(fixture.name),
				acceptIncompatible: false,
				allowEngineOnly: true,
				restoredFrom: 'upload',
				...options,
			});
		}

		it('queues the job before releasing the extraction lock, so no instant leaves the area without an owner', async function () {
			// unflushed: the archive's records are in its transaction logs alone, so the restore must replay them
			const fixture = await engineOnlyDatabase();
			const jobId = await seedJob();
			let queued;
			await restoreBackupFromUpload(
				{
					...SU,
					operation: 'restore_backup',
					database: fixture.name,
					allow_engine_only: true,
					payload: Readable.from([fixture.archive]),
				},
				async (json) => {
					const lock = JSON.parse(readFileSync(extractionLockPath(), 'utf8'));
					assert.strictEqual(lock.staging_id, json.staging_id, 'the extraction lock is still held');
					await validateRestoreBackup(json);
					queued = json;
					return { message: `Starting job with id ${jobId}`, job_id: jobId };
				}
			);
			assert.strictEqual(existsSync(extractionLockPath()), false, 'released once the job is queued');
			const result = await asJob(jobId, () => restoreBackup(queued));
			assert.strictEqual(result.restored_from, 'upload');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});

		it('refuses an archive while a restore of the database is queued or running, before reading it', async function () {
			const fixture = await engineOnlyDatabase();
			const { record } = await stage(fixture);
			// named by another name of the same directory: its area is what identifies the database
			const running = await ownedJob({
				request: { operation: 'restore_backup', schema: `${fixture.name}_alias`, staging_id: record.staging_id },
			});
			try {
				const payload = Readable.from([fixture.archive]);
				await assert.rejects(
					restoreBackupFromUpload({ ...SU, database: fixture.name, payload }, () => assert.fail('nothing is queued')),
					(error) =>
						error.statusCode === 409 && error.message.includes(`already queued or running as job ${running.id}`)
				);
				assert.strictEqual(payload.readableDidRead, false, 'not a byte of it was read');
				await waitFor(
					() =>
						!existsSync(extractionLockPath()) &&
						stagingLeft(fixture.name).every((area) => basename(area) === record.staging_id),
					{ timeout: 30000, message: () => `left: ${JSON.stringify(stagingLeft(fixture.name))}` }
				);
			} finally {
				await running.remove();
				await removeStagingArea(stagedAreas(record));
			}
		});

		it('refuses an archive under the extraction lock when a receipt appeared after the request was admitted', async function () {
			const fixture = await engineOnlyDatabase();
			const lock = acquireRestoreLock(fixture.dir);
			try {
				writeRestoreReceipt(
					lock,
					newRestoreReceipt({
						route: 'online',
						state: 'applying',
						database: fixture.name,
						database_path: fixture.dir,
						source_database: fixture.name,
						backup_dir: backupDirForDatabase(fixture.name),
						source_kind: 'staged_tree',
						staging_dir: stagingDirFor(fixture.dir, mintStagingId()),
						job_id: randomUUID(),
						options: { accept_unverified_blobs: false, accept_incompatible_backup: false },
					})
				);
			} finally {
				releaseRestoreLock(lock);
			}
			try {
				const payload = Readable.from([fixture.archive]);
				await assert.rejects(
					stageArchive(payload, {
						databaseName: fixture.name,
						databaseDir: fixture.dir,
						blobRoots: getBlobPathsForDatabaseName(fixture.name),
						acceptIncompatible: false,
						allowEngineOnly: true,
						restoredFrom: 'upload',
						online: { onRestart: false },
					}),
					(error) => error.statusCode === 409 && /interrupted restore from an archive/.test(error.message)
				);
				assert.strictEqual(payload.readableDidRead, false, 'not a byte of it was read');
			} finally {
				rmSync(restoreReceiptPath(fixture.dir), { force: true });
			}
		});

		it('admits an archive past a restore that stages none yet, waits on a restart, is of another database or process, or is its own job', async function () {
			const fixture = await engineOnlyDatabase();
			// an area that exists, so each row is admitted past by its own filter
			const existing = await stage(fixture);
			const other = await engineOnlyDatabase();
			const elsewhere = await stage(other);
			const staged = (fields = {}) => ({
				operation: 'restore_backup',
				database: fixture.name,
				staging_id: existing.record.staging_id,
				...fields,
			});
			const rows = [
				// a managed backup's restore, and a pull that has not staged its archive
				await ownedJob({ request: { operation: 'restore_backup', database: fixture.name } }),
				await ownedJob({ request: { operation: 'restore_backup', database: fixture.name, archive_source: {} } }),
				await ownedJob({ deferred_to: 'restart', request: staged() }),
				await ownedJob({ request: staged({ database: other.name, staging_id: elsewhere.record.staging_id }) }),
				await ownedJob({ owner_instance: 'an-earlier-process', request: staged() }),
				// its area is gone, as when settling it failed after the area was removed
				await ownedJob({ request: staged({ staging_id: mintStagingId() }) }),
			];
			const own = await ownedJob({
				staging_id: existing.record.staging_id,
				request: staged({ staging_id: undefined }),
			});
			try {
				const { record } = await asJob(own.id, () => stage(fixture, { online: { onRestart: false } }));
				await removeStagingArea(stagedAreas(record));
			} finally {
				for (const row of [...rows, own]) await row.remove();
				await removeStagingArea(stagedAreas(existing.record));
				await removeStagingArea(stagedAreas(elsewhere.record));
			}
		});

		it("fails a pull's hand-off when no row of its job can name the area", async function () {
			await assert.rejects(recordJobStaging(mintStagingId()), /Could not record the archive staged/);
			await assert.rejects(
				asJob(randomUUID(), () => recordJobStaging(mintStagingId())),
				/Could not record the archive staged/
			);
		});

		it('settles a job its exited thread queued but never started, and removes what it staged', async function () {
			const fixture = await engineOnlyDatabase();
			const { record } = await stage(fixture);
			const areas = stagedAreas(record);
			const exitedThread = 900000 + sequence;
			const job = await ownedJob({
				request: { operation: 'restore_backup', database: fixture.name, staging_id: record.staging_id },
			});
			const abandonLock = () =>
				writeFileSync(
					extractionLockPath(),
					JSON.stringify({
						incarnation: JOB_OWNER_INSTANCE_ID,
						thread_id: exitedThread,
						pid: process.pid,
						staging_id: record.staging_id,
						areas,
					})
				);
			try {
				// started: its job holds the area
				markJobWorkerStarted(job.id);
				abandonLock();
				await releaseExtractionOfExitedThread(exitedThread);
				assert.strictEqual(existsSync(extractionLockPath()), false);
				for (const area of areas) assert.ok(existsSync(area), `${area} is left to the job`);
				assert.strictEqual((await jobTable().get(job.id)).status, JOB_STATUS_ENUM.IN_PROGRESS);

				// deferred: its worker ran, armed a restart restore and exited
				forgetJobWorker(job.id);
				const row = await jobTable().get(job.id);
				await jobTable().put({ ...row, deferred_to: 'restart' });
				abandonLock();
				await releaseExtractionOfExitedThread(exitedThread);
				for (const area of areas) assert.ok(existsSync(area), `${area} is left to the restart restore`);
				assert.strictEqual((await jobTable().get(job.id)).status, JOB_STATUS_ENUM.IN_PROGRESS);
				assert.strictEqual(takeJobWithdrawal(job.id), false, 'it was not withdrawn');
				await jobTable().put({ ...row, deferred_to: null });

				// never started: nothing will run it
				forgetJobWorker(job.id);
				abandonLock();
				await releaseExtractionOfExitedThread(exitedThread);
				assert.strictEqual(existsSync(extractionLockPath()), false);
				for (const area of areas) assert.strictEqual(existsSync(area), false, `${area} is removed`);
				const settled = await jobTable().get(job.id);
				assert.strictEqual(settled.status, JOB_STATUS_ENUM.ERROR);
				assert.match(settled.message, /exited before starting it/);
				// a start it asked for that arrives now is dropped
				await startRequestedJob(job.id);
				assert.strictEqual(withdrawUnstartedJob(job.id), true, 'no worker was started for it');
				takeJobWithdrawal(job.id);
			} finally {
				forgetJobWorker(job.id);
				await job.remove();
				for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
			}
		});

		it('removes what a restore job staged when its worker dies before the claim, unless a receipt names it', async function () {
			const fixture = await engineOnlyDatabase();
			const upload = await stage(fixture);
			const pull = await stage(fixture);
			const named = await stage(fixture);
			const uploadJob = await ownedJob({
				request: { operation: 'restore_backup', database: fixture.name, staging_id: upload.record.staging_id },
			});
			// a pull's row names what its job staged, as the job records it
			const pullJob = await ownedJob({
				request: { operation: 'restore_backup', database: fixture.name, archive_source: { type: 'url' } },
			});
			await asJob(pullJob.id, () => recordJobStaging(pull.record.staging_id));
			const namedJob = await ownedJob({
				request: { operation: 'restore_backup', database: fixture.name, staging_id: named.record.staging_id },
			});
			// a restore that recorded its own failure before claiming what it staged
			const failed = await stage(fixture);
			const failedJob = await ownedJob({
				status: JOB_STATUS_ENUM.ERROR,
				request: { operation: 'restore_backup', database: fixture.name, staging_id: failed.record.staging_id },
			});
			try {
				const lock = acquireRestoreLock(fixture.dir);
				try {
					writeRestoreReceipt(
						lock,
						newRestoreReceipt({
							route: 'online',
							state: 'applying',
							database: fixture.name,
							database_path: fixture.dir,
							source_database: fixture.name,
							backup_dir: backupDirForDatabase(fixture.name),
							source_kind: 'staged_tree',
							staging_dir: named.stagingDir,
							job_id: namedJob.id,
							options: { accept_unverified_blobs: false, accept_incompatible_backup: false },
						})
					);
				} finally {
					releaseRestoreLock(lock);
				}
				for (const job of [uploadJob, pullJob, namedJob]) assert.strictEqual(await settleAbandonedJob(job.id), true);
				assert.strictEqual(await settleAbandonedJob(failedJob.id), false, 'its row is already settled');
				for (const area of [...stagedAreas(upload.record), ...stagedAreas(pull.record), ...stagedAreas(failed.record)])
					assert.strictEqual(existsSync(area), false, `${area} is removed`);
				for (const area of stagedAreas(named.record)) assert.ok(existsSync(area), `${area} is kept for its receipt`);
			} finally {
				rmSync(restoreReceiptPath(fixture.dir), { force: true });
				for (const job of [uploadJob, pullJob, namedJob, failedJob]) await job.remove();
				for (const area of stagingLeft(fixture.name)) rmSync(area, { recursive: true, force: true });
			}
		});
	});

	describe('an archive made with exclude_blobs', function () {
		it('is refused at its manifest without allow_engine_only, naming the option, and changes nothing', async function () {
			const fixture = await engineOnlyDatabase();
			await assert.rejects(
				uploadAndRun(fixture.name, fixture.archive),
				/exclude_blobs=true and carries no blob files.*pass allow_engine_only=true/
			);
			await refusedUploadRemoved(fixture.name);
			assert.deepStrictEqual(await snapshot(getDatabases()[fixture.name].Items), fixture.live);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
		});

		it('from a database with more blob paths than this instance is refused at its manifest, and changes nothing', async function () {
			const configured = env.get(CONFIG_PARAMS.STORAGE_BLOBPATHS);
			const fixture = await engineOnlyDatabase();
			const Items = getDatabases()[fixture.name].Items;
			let archive;
			// only the manifest reads configuration here: the open database keeps the blob roots it resolved
			env.setProperty(CONFIG_PARAMS.STORAGE_BLOBPATHS, [
				join(fixture.dir, 'blob-path-0'),
				join(fixture.dir, 'blob-path-1'),
			]);
			try {
				archive = await archiveOf(Items, fixture.name, { excludeBlobs: true });
			} finally {
				env.setProperty(CONFIG_PARAMS.STORAGE_BLOBPATHS, configured);
			}
			const blobsBefore = blobFilesOf(fixture.name);
			await assert.rejects(
				uploadAndRun(fixture.name, archive, { allow_engine_only: true }),
				(error) =>
					error.statusCode === 400 &&
					/was made from a database with 2 blob root\(s\), but this instance has 1 blob path/.test(error.message)
			);
			await refusedUploadRemoved(fixture.name);
			assert.deepStrictEqual(await snapshot(getDatabases()[fixture.name].Items), fixture.live);
			assert.deepStrictEqual(blobFilesOf(fixture.name), blobsBefore);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.strictEqual(restoreMarkerPresent(fixture.dir), false);
		});

		it('with allow_engine_only, installs the engine files alone and keeps the blob files already here', async function () {
			const fixture = await engineOnlyDatabase();
			const blobsBefore = blobFilesOf(fixture.name);
			assert.ok(blobsBefore.length > 0, 'precondition: the live blob root holds the archived blob');
			let stagedParts;
			const restoreRunner = replaceExport(
				restoreChildRunnerModule,
				'runRestoreChild',
				async (command, args, options) => {
					if (command === 'apply-and-prove') stagedParts = partsOf(args.stagingDir);
					return runRestoreChild(command, args, options);
				}
			);
			let outcome;
			try {
				outcome = await uploadAndRun(fixture.name, fixture.archive, { allow_engine_only: true });
			} finally {
				restoreRunner();
			}

			assert.deepStrictEqual(
				stagedParts.record.parts.map((part) => part.kind),
				['engine'],
				'only the engine part is staged'
			);
			assert.strictEqual(outcome.result.allow_engine_only, true);
			assert.strictEqual(outcome.result.blob_integrity, 'verified');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.deepStrictEqual(blobFilesOf(fixture.name), blobsBefore, 'the blob roots are as they were');
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.strictEqual(restoreMarkerPresent(fixture.dir), false);
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});

		it('with no manifest, is restored as one made with exclude_blobs by allow_engine_only, keeping the blob files here', async function () {
			const fixture = await engineOnlyDatabase();
			const archive = await withoutManifest(fixture.archive);
			const blobsBefore = blobFilesOf(fixture.name);
			assert.ok(blobsBefore.length > 0, 'precondition: the live blob root holds the archived blob');
			// without it, the proof names allow_engine_only before the waiver that would empty the blob roots
			await assert.rejects(
				uploadAndRun(fixture.name, archive, { accept_incompatible_backup: true }),
				/does not contain .*made with exclude_blobs, rerun with allow_engine_only=true .*replaces the blob files here/
			);
			assert.deepStrictEqual(blobFilesOf(fixture.name), blobsBefore);

			const { result } = await uploadAndRun(fixture.name, archive, {
				accept_incompatible_backup: true,
				allow_engine_only: true,
			});
			assert.strictEqual(result.allow_engine_only, true);
			assert.strictEqual(result.blob_integrity, 'verified');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.deepStrictEqual(blobFilesOf(fixture.name), blobsBefore, 'the blob roots are as they were');
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});

		it('refuses, before anything is replaced, records whose blob files are not here, unless accept_unverified_blobs', async function () {
			const fixture = await engineOnlyDatabase();
			const name = `${fixture.name}_new`;
			databases.push(name);
			await assert.rejects(
				uploadAndRun(name, fixture.archive, { allow_engine_only: true }),
				/references blob files that are not in this instance's blob paths.*accept_unverified_blobs=true/
			);
			assert.strictEqual(readRestoreReceipt(resolveDatabasePath(name)).kind, 'absent');
			assert.strictEqual(restoreMarkerPresent(resolveDatabasePath(name)), false);
			assert.deepStrictEqual(stagingLeft(name), []);

			const { result } = await uploadAndRun(name, fixture.archive, {
				allow_engine_only: true,
				accept_unverified_blobs: true,
			});
			assert.strictEqual(result.blob_integrity, 'unverified');
			const Items = loadedItems(name);
			assert.strictEqual((await Items.get('a')).label, 'archived');
			// the blob id counter seeds above the ids restored records reference, not from the empty roots
			const written = randomBytes(BLOB_BYTES);
			await putWithBlob(Items, 'new', 'written', written);
			assert.deepStrictEqual(Buffer.from(await (await Items.get('new')).data.arrayBuffer()), written);
			await assert.rejects(
				(await Items.get('a')).data.arrayBuffer(),
				'the restored record still finds its blob missing, not the one written after'
			);
		});

		it('checks the blob files again once the database is closed, and refuses before anything is replaced', async function () {
			const fixture = await engineOnlyDatabase();
			const [[blobPath, blobBytes]] = blobFilesOf(fixture.name);
			// passes the check while the database serves, and is gone by the one after the close
			const restoreRunner = replaceExport(
				restoreChildRunnerModule,
				'runRestoreChild',
				async (command, args, options) => {
					if (command === 'apply-and-prove') rmSync(blobPath);
					return runRestoreChild(command, args, options);
				}
			);
			try {
				await assert.rejects(
					uploadAndRun(fixture.name, fixture.archive, { allow_engine_only: true }),
					/references blob files that are not in this instance's blob paths/
				);
			} finally {
				restoreRunner();
			}
			assert.strictEqual(restoreMarkerPresent(fixture.dir), false, 'nothing was replaced, so nothing is blocked');
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
			writeFileSync(blobPath, Buffer.from(blobBytes, 'base64'));
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.live);
		});

		it('restores records that reference no blob files, with nothing to check after the close', async function () {
			const name = `restore_archive_${process.pid}_${++sequence}`;
			databases.push(name);
			const Items = table(definition(name));
			await Items.put({ id: 'only-in-archive', label: 'archived' });
			const archived = await snapshot(Items);
			const archive = await archiveOf(Items, name, { excludeBlobs: true });
			await Items.put({ id: 'only-live', label: 'live' });
			await Items.primaryStore.rootStore.flush();

			const { result } = await uploadAndRun(name, archive, { allow_engine_only: true });
			assert.strictEqual(result.blob_integrity, 'verified');
			assert.deepStrictEqual(await snapshot(loadedItems(name)), archived);
			assert.deepStrictEqual(stagingLeft(name), []);
		});

		it('never gives a new blob the file of one only the history references, restored into empty blob roots', async function () {
			const name = `restore_archive_${process.pid}_${++sequence}`;
			databases.push(name);
			const Items = table(definition(name));
			const historical = await createBlob(randomBytes(BLOB_BYTES));
			await Items.put({ id: 'h', label: 'with a blob', data: historical });
			await historical.written;
			// the current record no longer references it; its audit entry still does
			await Items.put({ id: 'h', label: 'without' });
			await Items.primaryStore.rootStore.flush();
			const archive = await archiveOf(Items, name, { excludeBlobs: true });
			const clone = `${name}_clone`;
			databases.push(clone);

			const { result } = await uploadAndRun(clone, archive, { allow_engine_only: true });
			assert.strictEqual(result.blobs?.references ?? 0, 0, 'precondition: no current record references a file');

			const restored = loadedItems(clone);
			const fresh = await createBlob(randomBytes(BLOB_BYTES));
			await restored.put({ id: 'n', label: 'after the restore', data: fresh });
			await fresh.written;
			const fileOf = (database, blob) => relative(getBlobPathsForDatabaseName(database)[0], getFilePathForBlob(blob));
			assert.notStrictEqual(fileOf(clone, fresh), fileOf(name, historical));
		});

		it('with on_restart=true, is swapped in and proven by the next startup', async function () {
			const fixture = await engineOnlyDatabase();
			const blobsBefore = blobFilesOf(fixture.name);
			const { jobId } = await requestRestoreOnRestart(fixture, { allow_engine_only: true });
			assert.strictEqual(receiptOf(fixture.dir).options.allow_engine_only, true);

			await boot(fixture.name);

			const job = await jobTable().get(jobId);
			assert.strictEqual(job.status, JOB_STATUS_ENUM.COMPLETE);
			assert.strictEqual(job.result.allow_engine_only, true);
			assert.strictEqual(job.result.blob_integrity, 'verified');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.deepStrictEqual(blobFilesOf(fixture.name), blobsBefore);
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});

		it('restores with Harper stopped, from an archive file', async function () {
			const fixture = await engineOnlyDatabase();
			const file = join(scratch, `${fixture.name}.tar.gz`);
			writeFileSync(file, fixture.archive);
			await closeDatabase(fixture.name);
			const result = await restoreArchiveOffline({ database: fixture.name, allow_engine_only: true }, file);
			assert.strictEqual(result.allow_engine_only, true);
			assert.strictEqual(result.blob_integrity, 'verified');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});
	});

	describe('an interrupted archive restore', function () {
		/**
		 * Runs an upload whose child installs only the database directory and then dies, as a crash between
		 * the renames would leave it: the marker is published, the old generation is moved aside, the engine
		 * part is installed, and the blob root is still staged.
		 */
		async function interruptAfterEnginePart(fixture, options = {}) {
			const restoreRunner = replaceExport(
				restoreChildRunnerModule,
				'runRestoreChild',
				async (command, args, options) => {
					if (command !== 'apply-and-prove') return runRestoreChild(command, args, options);
					options.beforeDestruction();
					const { engine } = partsOf(args.stagingDir);
					renameSync(engine.destination, engine.previous);
					renameSync(engine.staged, engine.destination);
					throw new Error('The restore child running apply-and-prove exited on SIGKILL without a result');
				}
			);
			try {
				await assert.rejects(
					uploadAndRun(fixture.name, fixture.archive, options),
					// a status, so the CLI prints the guidance alone and not a stack trace of its wrapper
					(error) => error.statusCode === 500 && /resume=true/.test(error.message)
				);
			} finally {
				restoreRunner();
			}
		}

		it('is finished by resume=true from its staging, with no upload, and refuses a new restore meanwhile', async function () {
			const fixture = await seededDatabase();
			await createBackup({ database: fixture.name });
			await interruptAfterEnginePart(fixture);
			const receipt = receiptOf(fixture.dir);
			assert.deepStrictEqual(
				{ state: receipt.state, route: receipt.route, version: receipt.version, kind: receipt.source_kind },
				{ state: 'applying', route: 'online', version: 2, kind: 'staged_tree' }
			);
			assert.strictEqual(restoreMarkerPresent(fixture.dir), true);
			assert.strictEqual(loadedItems(fixture.name), undefined, 'the half-swapped database stays blocked');
			assert.notDeepStrictEqual(stagingLeft(fixture.name), [], 'the receipt keeps its staging');

			await assert.rejects(
				uploadAndRun(fixture.name, fixture.archive),
				(error) => error.statusCode === 409 && /resume=true/.test(error.message) && /cancel=true/.test(error.message)
			);
			await assert.rejects(requestRestore(fixture.name, {}), (error) => error.statusCode === 409);
			// a restart resume that finds it, as one routed before the record changed would, leaves it alone
			await assert.rejects(resumeRestartRestore(fixture.name, fixture.dir, 'job'), (error) => error.statusCode === 404);
			assert.strictEqual(receiptOf(fixture.dir).route, 'online');

			const { result } = await requestRestore(fixture.name, { resume: true });

			assert.strictEqual(result.restored_from, 'upload');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.strictEqual(restoreMarkerPresent(fixture.dir), false);
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});

		it('refuses resume=true while an LMDB file sits beside the database, running or stopped, and finishes once it is moved', async function () {
			const fixture = await seededDatabase();
			await interruptAfterEnginePart(fixture);
			const before = readFileSync(restoreReceiptPath(fixture.dir));
			const staged = stagingLeft(fixture.name);
			const lmdb = `${fixture.dir}.mdb`;
			writeFileSync(lmdb, 'an LMDB environment');
			try {
				const request = { ...SU, operation: 'restore_backup', database: fixture.name, resume: true };
				const stopped = () => resumeArchiveRestoreOffline(fixture.name);
				for (const resume of [validateRestoreBackup, restoreBackup, stopped]) {
					await assert.rejects(resume(request), { statusCode: 409, message: /an LMDB database already exists/ });
				}
				assert.deepStrictEqual(readFileSync(restoreReceiptPath(fixture.dir)), before);
				assert.deepStrictEqual(stagingLeft(fixture.name), staged);
				assert.strictEqual(readFileSync(lmdb, 'utf8'), 'an LMDB environment');
			} finally {
				rmSync(lmdb, { force: true });
			}

			await requestRestore(fixture.name, { resume: true });
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
		});

		it('checks an engine-only archive’s blob files where its engine part was installed, when resumed after it was', async function () {
			const fixture = await engineOnlyDatabase();
			const [[blobPath, blobBytes]] = blobFilesOf(fixture.name);
			await interruptAfterEnginePart(fixture, { allow_engine_only: true });
			rmSync(blobPath);

			// resume takes no accept_unverified_blobs, so the way out it names is cancel and send again
			await assert.rejects(
				requestRestore(fixture.name, { resume: true }),
				/references blob files that are not in this instance's blob paths.*resume again, or withdraw the restore with cancel=true/
			);
			assert.strictEqual(restoreMarkerPresent(fixture.dir), true, 'the half-swapped database stays blocked');

			writeFileSync(blobPath, Buffer.from(blobBytes, 'base64'));
			const { result } = await requestRestore(fixture.name, { resume: true });
			assert.strictEqual(result.blob_integrity, 'verified');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.strictEqual(restoreMarkerPresent(fixture.dir), false);
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});

		it('tells the job its process left unfinished to resume or cancel, not that its outcome is unknown', async function () {
			const fixture = await seededDatabase();
			await interruptAfterEnginePart(fixture);
			const jobId = receiptOf(fixture.dir).job_id;

			// the process having died mid-swap, the next boot: recovery keeps the record, then the sweep runs
			await boot(fixture.name);
			await reconcileInterruptedJobs();

			const job = await jobTable().get(jobId);
			assert.strictEqual(job.status, JOB_STATUS_ENUM.ERROR);
			assert.ok(
				job.message.endsWith(
					`exited before it finished. Its restore of database '${fixture.name}' from an archive is unfinished: finish it with restore_backup database=${fixture.name} resume=true, or withdraw it with cancel=true.`
				),
				job.message
			);
			assert.doesNotMatch(job.message, /outcome is unknown/);

			await requestRestore(fixture.name, { resume: true });
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
		});

		/**
		 * An upload whose job worker died after claiming the target and before its child announced the purge:
		 * the receipt names the proven staging, nothing is replaced and no marker is published.
		 */
		async function claimThenDie(fixture) {
			const jobId = await seedJob();
			const { stagingDir } = await stageArchive(Readable.from([fixture.archive]), {
				databaseName: fixture.name,
				databaseDir: fixture.dir,
				blobRoots: getBlobPathsForDatabaseName(fixture.name),
				acceptIncompatible: false,
				restoredFrom: 'upload',
			});
			await restoreStagedArchive(
				{
					databaseName: fixture.name,
					databaseDir: fixture.dir,
					stagingId: basename(stagingDir),
					acceptUnverifiedBlobs: false,
				},
				async (staged) => {
					const lock = acquireRestoreLock(fixture.dir);
					try {
						writeRestoreReceipt(lock, {
							...newRestoreReceipt({
								route: 'online',
								state: 'applying',
								database: fixture.name,
								database_path: fixture.dir,
								source_database: fixture.name,
								backup_dir: backupDirForDatabase(fixture.name),
								source_kind: 'staged_tree',
								staging_dir: staged.stagingDir,
								restored_from: staged.restoredFrom,
								archive_sha256: staged.archiveSha256,
								job_id: jobId,
								options: { accept_unverified_blobs: false, accept_incompatible_backup: false },
							}),
							attempts: 1,
						});
					} finally {
						releaseRestoreLock(lock);
					}
				}
			);
			return jobId;
		}

		it('keeps its record and staging when a resume stops before replacing anything, so it can be resumed again', async function () {
			if (process.platform === 'win32' || process.getuid?.() === 0) this.skip();
			const fixture = await seededDatabase();
			const jobId = await claimThenDie(fixture);
			assert.strictEqual(restoreMarkerPresent(fixture.dir), false);

			assert.strictEqual(await settleAbandonedJob(jobId), true);
			const job = await jobTable().get(jobId);
			assert.ok(
				job.message.endsWith(
					`its worker thread exited before it finished. Its restore of database '${fixture.name}' from an archive stopped before replacing anything: finish it with restore_backup database=${fixture.name} resume=true, or withdraw it with cancel=true, as the next Harper startup also does.`
				),
				job.message
			);

			const markerDir = dirname(restoringMarkerPath(fixture.dir));
			const mode = statSync(markerDir).mode & 0o777;
			const [blobRoot] = getBlobPathsForDatabaseName(fixture.name);
			const engine = statSync(fixture.dir).ino;
			const blobs = statSync(blobRoot).ino;
			const preload = require.resolve('./fixtures/unflushableMarkerRestoreChild.cjs');
			const channel = require('node:diagnostics_channel');
			let markerLanded = false;
			let hookError;
			// readable again once the child that announced the purge is gone, before the runner hears of it: only
			// the marker's flush fails
			const hooks = new Map();
			const onChild = ({ process: child }) => {
				let announced = false;
				const sawPurge = (message) => (announced ||= message?.type === 'destroying');
				const hook = () => {
					if (!announced) return;
					try {
						require('node:fs').chmodSync(markerDir, mode);
						markerLanded ||= restoreMarkerPresent(fixture.dir);
					} catch (error) {
						hookError ??= error;
					}
				};
				hooks.set(child, [sawPurge, hook]);
				child.on('message', sawPurge);
				child.once('exit', hook);
			};
			const savedExecArgv = process.execArgv;
			const refusal = 'Could not mark the target before apply-and-prove destroyed it';
			try {
				channel.subscribe('child_process', onChild);
				process.execArgv = [...savedExecArgv, '--require', preload];
				process.env.HARPER_UNFLUSHABLE_MARKER_DIR = markerDir;
				await assert.rejects(requestRestore(fixture.name, { resume: true }), (error) => {
					assert.strictEqual(error.statusCode, 500);
					assert.ok(
						error.message.endsWith(`resume=true tries again, and the next Harper startup withdraws it): ${refusal}`),
						error.message
					);
					let flush = error;
					while (flush && !(flush.code === 'EACCES' && flush.syscall === 'open' && flush.path === markerDir))
						flush = flush.cause;
					assert.ok(flush, 'opening the marker directory to flush it failed');
					return true;
				});
			} finally {
				channel.unsubscribe('child_process', onChild);
				for (const [child, [sawPurge, hook]] of hooks) {
					child.removeListener('message', sawPurge);
					child.removeListener('exit', hook);
				}
				process.execArgv = savedExecArgv;
				delete process.env.HARPER_UNFLUSHABLE_MARKER_DIR;
				require('node:fs').chmodSync(markerDir, mode);
			}
			if (hookError) throw hookError;
			assert.strictEqual(markerLanded, true, 'the marker was in place when the child was killed');
			assert.strictEqual(statSync(fixture.dir).ino, engine, 'the database directory was not moved aside');
			assert.strictEqual(statSync(blobRoot).ino, blobs);

			const kept = receiptOf(fixture.dir);
			assert.deepStrictEqual(
				{ state: kept.state, attempts: kept.attempts, last_error: kept.last_error },
				{ state: 'applying', attempts: 2, last_error: refusal }
			);
			assert.strictEqual(restoreMarkerPresent(fixture.dir), false);
			assert.notDeepStrictEqual(stagingLeft(fixture.name), [], 'the record keeps its staging');
			assert.strictEqual(
				loadedItems(fixture.name),
				undefined,
				'which still reserves the database, as before the resume'
			);

			const { result } = await requestRestore(fixture.name, { resume: true });

			assert.strictEqual(result.restored_from, 'upload');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});

		it('still tells that job after a resume with Harper stopped, which has no job of its own, fails too', async function () {
			const fixture = await seededDatabase();
			await interruptAfterEnginePart(fixture);
			const jobId = receiptOf(fixture.dir).job_id;
			await closeDatabase(fixture.name);
			const restoreRunner = replaceExport(
				restoreChildRunnerModule,
				'runRestoreChild',
				async (command, args, options) => {
					if (command !== 'apply-and-prove') return runRestoreChild(command, args, options);
					throw new Error('the blob root is still read-only');
				}
			);
			try {
				await assert.rejects(resumeArchiveRestoreOffline(fixture.name), /\(restore_backup resume=true to recover\)/);
			} finally {
				restoreRunner();
			}
			const kept = receiptOf(fixture.dir);
			assert.deepStrictEqual({ route: kept.route, job: kept.job_id }, { route: 'offline', job: undefined });
			await assert.rejects(
				uploadAndRun(fixture.name, fixture.archive),
				(error) => error.statusCode === 409 && error.message.includes(`job ${jobId}`)
			);

			await boot(fixture.name);
			await reconcileInterruptedJobs();

			const job = await jobTable().get(jobId);
			assert.ok(
				job.message.endsWith(
					`is unfinished: finish it with restore_backup database=${fixture.name} resume=true, or withdraw it with cancel=true.`
				),
				job.message
			);

			await resumeArchiveRestoreOffline(fixture.name);
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
		});

		it('after a cancel, is taken over by the next restore, which removes its staging when it publishes', async function () {
			const fixture = await seededDatabase();
			await createBackup({ database: fixture.name });
			await interruptAfterEnginePart(fixture);
			const { result: cancelled } = await requestRestore(fixture.name, { cancel: true });
			assert.strictEqual(cancelled.result.still_blocked, true);
			const abandoned = receiptOf(fixture.dir);
			assert.strictEqual(abandoned.state, 'terminal');
			await assert.rejects(
				requestRestore(fixture.name, { resume: true }),
				(error) => error.statusCode === 404 && /no archive restore was interrupted/.test(error.message)
			);
			const left = stagingLeft(fixture.name);
			assert.notDeepStrictEqual(left, [], 'the terminal receipt keeps its staging');

			let inherited;
			const restoreRunner = replaceExport(
				restoreChildRunnerModule,
				'runRestoreChild',
				async (command, args, options) => {
					if (command === 'apply-and-prove') inherited = receiptOf(fixture.dir).superseded_staging_dirs;
					return runRestoreChild(command, args, options);
				}
			);
			try {
				await requestRestore(fixture.name, {});
			} finally {
				restoreRunner();
			}

			assert.deepStrictEqual(inherited, [abandoned.staging_dir]);
			assert.deepStrictEqual(
				await snapshot(loadedItems(fixture.name)),
				fixture.live,
				'the managed backup took the live state'
			);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(stagingLeft(fixture.name), [], 'the successor removed what it took over, with no restart');
		});

		it('removes the staging a failed successor took over, when the failure leaves nothing reserved', async function () {
			const fixture = await seededDatabase();
			await interruptAfterEnginePart(fixture);
			await requestRestore(fixture.name, { cancel: true });
			const abandoned = receiptOf(fixture.dir);
			assert.strictEqual(abandoned.state, 'terminal');
			// a terminal receipt with no marker, so the successor's claim is its own
			rmSync(restoringMarkerPath(fixture.dir));

			let inherited;
			const restoreRunner = replaceExport(
				restoreChildRunnerModule,
				'runRestoreChild',
				async (command, args, options) => {
					if (command !== 'apply-and-prove') return runRestoreChild(command, args, options);
					inherited = receiptOf(fixture.dir).superseded_staging_dirs;
					throw new ClientError('refused before anything was replaced', 409);
				}
			);
			try {
				await assert.rejects(uploadAndRun(fixture.name, fixture.archive), /refused before anything was replaced/);
			} finally {
				restoreRunner();
			}

			assert.deepStrictEqual(inherited, [abandoned.staging_dir]);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(stagingLeft(fixture.name), [], 'nothing owns the inherited staging any more');
		});

		it('retires the pins of a terminal receipt it takes over, when that receipt left no marker', async function () {
			const fixture = await seededDatabase();
			await interruptAfterEnginePart(fixture);
			await requestRestore(fixture.name, { cancel: true });
			rmSync(restoringMarkerPath(fixture.dir));
			const backupDir = backupDirForDatabase(fixture.name);
			const lock = acquireRestoreLock(fixture.dir);
			try {
				writeRestoreReceipt(lock, { ...receiptOf(fixture.dir), source_pin_id: 'restore-intent-earlier' });
			} finally {
				releaseRestoreLock(lock);
			}
			pinBackup(backupDir, 'restore-intent-earlier', 1, 'an earlier restore', fixture.dir);

			await uploadAndRun(fixture.name, fixture.archive);

			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.deepStrictEqual(readBackupPins(backupDir), []);
		});

		it('is finished by a restart retry of the same swap after only the engine part was installed', async function () {
			const fixture = await seededDatabase();
			await requestRestoreOnRestart(fixture);
			// the first attempt installs the engine part and dies
			const restoreRunner = replaceExport(
				restoreChildRunnerModule,
				'runRestoreChild',
				async (command, args, options) => {
					if (command !== 'apply-and-prove') return runRestoreChild(command, args, options);
					options.beforeDestruction();
					const { engine } = partsOf(args.stagingDir);
					renameSync(engine.destination, engine.previous);
					renameSync(engine.staged, engine.destination);
					throw new Error('The restore child running apply-and-prove exited on SIGKILL without a result');
				}
			);
			try {
				await boot(fixture.name);
			} finally {
				restoreRunner();
			}
			assert.strictEqual(receiptOf(fixture.dir).attempts, 1);
			assert.strictEqual(restoreMarkerPresent(fixture.dir), true);

			await boot(fixture.name);

			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});
	});

	async function requestRestoreOnRestart(fixture, options = {}) {
		const outcome = await uploadAndRun(fixture.name, fixture.archive, { on_restart: true, ...options });
		assert.ok(outcome.result instanceof DeferredJobCompletion);
		return outcome;
	}

	describe('on_restart=true', function () {
		it('records a pending receipt naming the proven staging, and the next startup swaps it in', async function () {
			const fixture = await seededDatabase();
			const { jobId } = await requestRestoreOnRestart(fixture);
			const receipt = receiptOf(fixture.dir);
			assert.deepStrictEqual(
				{ route: receipt.route, state: receipt.state, kind: receipt.source_kind, source_pin_id: receipt.source_pin_id },
				{ route: 'on_restart', state: 'pending', kind: 'staged_tree', source_pin_id: undefined }
			);
			assert.strictEqual(readStagedRecord(receipt.staging_dir).state, 'proven');

			await boot(fixture.name);

			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
			// the rollback copy of what it replaced, in the database's own repository
			assert.ok(existsSync(join(backupDirForDatabase(fixture.name), 'meta')));
			assert.strictEqual((await jobTable().get(jobId)).status, JOB_STATUS_ENUM.COMPLETE);
		});

		it("reports the archive's database and the checks it waived, as the immediate route does", async function () {
			const fixture = await seededDatabase();
			const name = `${fixture.name}_clone`;
			databases.push(name);
			const { jobId } = await requestRestoreOnRestart({ name, archive: fixture.archive });
			const receipt = receiptOf(resolveDatabasePath(name));
			assert.strictEqual(receipt.source_database, fixture.name);
			// what accept_incompatible_backup records when it admits a manifest from a newer major
			const waived = ['archive schema 99 is newer than this Harper reads'];
			writeStagedRecord(receipt.staging_dir, { ...readStagedRecord(receipt.staging_dir), waived });

			await boot(name);

			const job = await jobTable().get(jobId);
			assert.strictEqual(job.status, JOB_STATUS_ENUM.COMPLETE);
			assert.strictEqual(job.result.source_database, fixture.name);
			assert.deepStrictEqual(job.result.compatibility_waived, waived);
			assert.deepStrictEqual(await snapshot(loadedItems(name)), fixture.archived);
		});

		it('stops at startup, keeping its staging, when configuration moved the database after it was scheduled', async function () {
			const fixture = await seededDatabase();
			const { jobId } = await requestRestoreOnRestart(fixture, { retain_previous: false });
			const staged = stagingLeft(fixture.name);
			const moved = join(scratch, `${fixture.name}-moved-root`);
			const configured = env.get(CONFIG_PARAMS.DATABASES);
			env.setProperty(CONFIG_PARAMS.DATABASES, { ...configured, [fixture.name]: { path: moved } });
			// the moved database may be using the blob directories that the LMDB refusal says to move
			const lmdb = `${fixture.dir}.mdb`;
			writeFileSync(lmdb, 'an LMDB environment');
			try {
				assert.notStrictEqual(resolveDatabasePath(fixture.name), fixture.dir, 'precondition: configuration moved it');
				await boot(fixture.name);
			} finally {
				rmSync(lmdb, { force: true });
				env.setProperty(CONFIG_PARAMS.DATABASES, configured);
			}
			const receipt = receiptOf(fixture.dir);
			assert.strictEqual(receipt.state, 'terminal');
			assert.match(receipt.last_error, /now places database .* at .*-moved-root.*This attempt replaced nothing/);
			assert.deepStrictEqual(stagingLeft(fixture.name), staged, 'the archive stays staged');
			assert.strictEqual(readStagedRecord(receipt.staging_dir).state, 'proven');
			assert.strictEqual((await jobTable().get(jobId)).status, JOB_STATUS_ENUM.ERROR);

			// with the setting put back, resume finishes it
			await requestRestore(fixture.name, { resume: true });
			await boot(fixture.name);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
		});

		it('stops at startup, touching neither, when an LMDB file appeared beside the database after it was scheduled', async function () {
			const fixture = await seededDatabase();
			await requestRestoreOnRestart(fixture, { retain_previous: false });
			const staged = stagingLeft(fixture.name);
			const lmdb = `${fixture.dir}.mdb`;
			writeFileSync(lmdb, 'an LMDB environment');
			const engine = statSync(fixture.dir).ino;
			try {
				await boot(fixture.name);
				const receipt = receiptOf(fixture.dir);
				assert.strictEqual(receipt.state, 'terminal');
				assert.match(receipt.last_error, /an LMDB database already exists/);
				assert.strictEqual(readFileSync(lmdb, 'utf8'), 'an LMDB environment');
				assert.strictEqual(statSync(fixture.dir).ino, engine, 'the database directory was not moved aside');
				assert.deepStrictEqual(stagingLeft(fixture.name), staged, 'the archive stays staged');
			} finally {
				rmSync(lmdb, { force: true });
			}
		});

		it('stops at startup before renaming anything when only its last part cannot be renamed into place', async function () {
			if (process.platform === 'win32' || process.getuid?.() === 0) this.skip();
			const fixture = await seededDatabase();
			await requestRestoreOnRestart(fixture, { retain_previous: false });
			const staged = stagingLeft(fixture.name);
			const [blobRoot] = getBlobPathsForDatabaseName(fixture.name);
			// what a mount point at the blob path does to the swap: its rename fails, though staging began on its filesystem
			const parent = dirname(blobRoot);
			const mode = statSync(parent).mode & 0o777;
			const engine = statSync(fixture.dir).ino;
			const blobs = statSync(blobRoot).ino;
			require('node:fs').chmodSync(parent, 0o555);
			try {
				await boot(fixture.name);
			} finally {
				require('node:fs').chmodSync(parent, mode);
			}
			const receipt = receiptOf(fixture.dir);
			assert.notStrictEqual(receipt.state, 'committed');
			assert.match(receipt.last_error, /cannot be written .*the swap stopped before renaming anything/);
			assert.strictEqual(statSync(fixture.dir).ino, engine, 'the first part was not touched');
			assert.strictEqual(statSync(blobRoot).ino, blobs);
			assert.deepStrictEqual(stagingLeft(fixture.name), staged, 'the archive stays staged');

			await boot(fixture.name);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
		});

		it('stops at startup before its rollback copy when a blob root became a dangling link, and resumes once it is removed', async function () {
			const fixture = await seededDatabase({ flushed: false });
			const { jobId } = await requestRestoreOnRestart(fixture);
			const staged = stagingLeft(fixture.name);
			const [blobRoot] = getBlobPathsForDatabaseName(fixture.name);
			const target = join(scratch, `${fixture.name}-lost-volume`);
			rmSync(blobRoot, { recursive: true });
			symlinkSync(target, blobRoot, 'junction');
			const engine = statSync(fixture.dir).ino;
			try {
				await boot(fixture.name);
				const receipt = receiptOf(fixture.dir);
				assert.strictEqual(receipt.state, 'terminal');
				assert.ok(
					receipt.last_error.includes(`${blobRoot} is a symbolic link to `) &&
						receipt.last_error.includes(JSON.stringify(target)) &&
						receipt.last_error.includes('which does not exist') &&
						receipt.last_error.includes('then retry. This attempt replaced nothing'),
					receipt.last_error
				);
				assert.strictEqual(
					receipt.pre_restore_backup_id,
					undefined,
					'no rollback copy was taken of the blobs it cannot reach'
				);
				assert.strictEqual(statSync(fixture.dir).ino, engine, 'the database directory was not moved aside');
				assert.strictEqual(lstatSync(blobRoot).isSymbolicLink(), true);
				assert.deepStrictEqual(stagingLeft(fixture.name), staged, 'the archive stays staged');
				assert.strictEqual((await jobTable().get(jobId)).status, JOB_STATUS_ENUM.ERROR);
			} finally {
				if (lstatSync(blobRoot, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(blobRoot);
			}

			await requestRestore(fixture.name, { resume: true });
			await boot(fixture.name);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});

		it('refuses an upload without on_restart over a pending restart restore of a backup, before reading it', async function () {
			const fixture = await seededDatabase();
			await createBackup({ database: fixture.name });
			const { result } = await requestRestore(fixture.name, { on_restart: true });
			assert.ok(result instanceof DeferredJobCompletion);
			const payload = Readable.from([fixture.archive]);
			await assert.rejects(
				restoreBackupFromUpload({ ...SU, database: fixture.name, payload }, () => assert.fail('nothing is queued')),
				(error) => error.statusCode === 409 && /pending restart restore/.test(error.message)
			);
			assert.strictEqual(payload.readableDidRead, false);
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
			await requestRestore(fixture.name, { cancel: true });
		});

		it('is withdrawn whole by cancel=true before it began, staging included', async function () {
			const fixture = await seededDatabase();
			await requestRestoreOnRestart(fixture, { retain_previous: false });
			assert.notDeepStrictEqual(stagingLeft(fixture.name), []);
			await requestRestore(fixture.name, { cancel: true });
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.live);
		});
	});

	describe('offline', function () {
		it('stages, proves and publishes an archive file with Harper stopped', async function () {
			const fixture = await seededDatabase();
			const file = join(scratch, `${fixture.name}.tar.gz`);
			writeFileSync(file, fixture.archive);
			await closeDatabase(fixture.name);
			const result = await restoreArchiveOffline({ database: fixture.name }, file);
			assert.strictEqual(result.restored_from, file);
			assert.strictEqual(result.restored_to, fixture.dir);
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});

		it('finishes a committed restore an earlier one left, which nothing else would with Harper stopped, then restores', async function () {
			const fixture = await seededDatabase();
			const file = join(scratch, `${fixture.name}.tar.gz`);
			writeFileSync(file, fixture.archive);
			await closeDatabase(fixture.name);
			// a directory in the marker's place makes clearing it, the publication step, fail as a real unlink does
			const markerPath = restoringMarkerPath(fixture.dir);
			let marker;
			const restoreRunner = replaceExport(restoreChildRunnerModule, 'runRestoreChild', async (...args) => {
				const evidence = await runRestoreChild(...args);
				if (args[0] === 'apply-and-prove') {
					marker = readFileSync(markerPath);
					rmSync(markerPath);
					mkdirSync(join(markerPath, 'occupied'), { recursive: true });
				}
				return evidence;
			});
			try {
				await assert.rejects(
					restoreArchiveOffline({ database: fixture.name }, file),
					/was applied and proven but could not be published/
				);
			} finally {
				restoreRunner();
			}
			rmSync(markerPath, { recursive: true });
			writeFileSync(markerPath, marker);
			assert.strictEqual(receiptOf(fixture.dir).state, 'committed');

			const result = await restoreArchiveOffline({ database: fixture.name }, file);

			assert.strictEqual(result.restored_from, file);
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.archived);
			assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
			assert.strictEqual(restoreMarkerPresent(fixture.dir), false);
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});

		it('reports an archive file it cannot open as the archive, leaving no staging', async function () {
			if (process.platform === 'win32' || process.getuid?.() === 0) this.skip();
			const fixture = await seededDatabase();
			const file = join(scratch, `${fixture.name}-unreadable.tar.gz`);
			writeFileSync(file, fixture.archive, { mode: 0 });
			await closeDatabase(fixture.name);
			await assert.rejects(
				restoreArchiveOffline({ database: fixture.name }, file),
				(error) => error.statusCode === 400 && /Cannot read the archive '.*': EACCES/.test(error.message)
			);
			assert.deepStrictEqual(stagingLeft(fixture.name), []);
		});
	});

	describe('request validation', function () {
		const refusals = [
			[{ backup_id: 1 }, /names a managed backup/],
			[{ immutable_source: true }, /applies to a backup repository/],
			[{ target_database: 'other' }, /omit 'target_database'/],
			[{ resume: true }, /without an archive/],
			[{ cancel: true }, /without an archive/],
			[{ sha256: 'abc' }, /64 hexadecimal/],
			[{ retain_previous: false }, /applies only with 'on_restart'/],
			[{ database: 'system' }, /stop the server and run: harper restore_backup database=system file=<archive>$/],
		];
		for (const [fields, refusal] of refusals) {
			it(`refuses ${JSON.stringify(fields)} before reading the upload`, async function () {
				const payload = Readable.from([Buffer.from('never read')]);
				await assert.rejects(
					restoreBackupFromUpload({ ...SU, database: 'refused', ...fields, payload }, () =>
						assert.fail('nothing is queued')
					),
					refusal
				);
				assert.strictEqual(payload.readableDidRead, false);
			});
		}

		it('refuses a sha256 on a request that uploads no archive, which would check nothing', async function () {
			const sha256 = 'a'.repeat(64);
			for (const fields of [{}, { backup_id: 1 }, { on_restart: true }, { resume: true }, { cancel: true }]) {
				const request = { ...SU, operation: 'restore_backup', database: 'refused', sha256, ...fields };
				await assert.rejects(validateRestoreBackup(request), /this request uploads none/, JSON.stringify(fields));
				await assert.rejects(restoreBackup(request), /this request uploads none/, JSON.stringify(fields));
			}
		});

		it('removes the staging of a queued archive when an LMDB file appears beside the database before its job runs', async function () {
			const fixture = await seededDatabase();
			const lmdb = `${fixture.dir}.mdb`;
			for (const options of [{}, { on_restart: true, retain_previous: false }]) {
				const jobId = await seedJob();
				let queued;
				const payload = Readable.from([fixture.archive]);
				await restoreBackupFromUpload(
					{ ...SU, operation: 'restore_backup', database: fixture.name, ...options, payload },
					async (json) => {
						await validateRestoreBackup(json);
						queued = json;
						return { message: `Starting job with id ${jobId}`, job_id: jobId };
					}
				);
				assert.notDeepStrictEqual(stagingLeft(fixture.name), [], 'precondition: the archive is staged');
				writeFileSync(lmdb, 'an LMDB environment');
				try {
					await assert.rejects(
						asJob(jobId, () => restoreBackup(queued)),
						/LMDB/,
						JSON.stringify(options)
					);
					assert.deepStrictEqual(stagingLeft(fixture.name), [], JSON.stringify(options));
					assert.strictEqual(readRestoreReceipt(fixture.dir).kind, 'absent');
					assert.strictEqual(readFileSync(lmdb, 'utf8'), 'an LMDB environment');
				} finally {
					rmSync(lmdb, { force: true });
				}
			}
			assert.deepStrictEqual(await snapshot(loadedItems(fixture.name)), fixture.live);
		});

		it('removes the staging of a job that will not run while an LMDB file sits beside the database', async function () {
			const fixture = await seededDatabase();
			const lmdb = `${fixture.dir}.mdb`;
			let queued;
			await restoreBackupFromUpload(
				{ ...SU, operation: 'restore_backup', database: fixture.name, payload: Readable.from([fixture.archive]) },
				async (json) => {
					queued = json;
					return { message: 'Starting job with id never-started', job_id: 'never-started' };
				}
			);
			assert.notDeepStrictEqual(stagingLeft(fixture.name), [], 'precondition: the archive is staged');
			writeFileSync(lmdb, 'an LMDB environment');
			try {
				await releaseUnclaimedStaging(queued, queued.staging_id);
				assert.deepStrictEqual(stagingLeft(fixture.name), []);
				assert.strictEqual(readFileSync(lmdb, 'utf8'), 'an LMDB environment');
			} finally {
				rmSync(lmdb, { force: true });
			}
		});

		it('refuses a database in the legacy LMDB layout, a directory of per-table files, online and offline', async function () {
			const name = `restore_archive_legacy_${process.pid}`;
			const dir = resolveDatabasePath(name);
			require('node:fs').mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, 'Items.mdb'), 'lmdb');
			try {
				const payload = Readable.from([Buffer.from('never read')]);
				await assert.rejects(
					restoreBackupFromUpload({ ...SU, database: name, payload }, () => assert.fail('nothing is queued')),
					/uses the LMDB storage engine/
				);
				assert.strictEqual(payload.readableDidRead, false);
				const file = join(scratch, `${name}.tar.gz`);
				writeFileSync(file, 'never read');
				await assert.rejects(restoreArchiveOffline({ database: name }, file), /uses the LMDB storage engine/);
				assert.ok(existsSync(join(dir, 'Items.mdb')), 'nothing was replaced');
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		it('refuses a caller that is not a super user, and a payload that is not an upload', async function () {
			await assert.rejects(
				restoreBackupFromUpload(
					{ hdb_user: { role: { permission: {} } }, database: 'x', payload: Readable.from([]) },
					() => assert.fail('nothing is queued')
				),
				(error) => error.statusCode === 403
			);
			await assert.rejects(
				restoreBackupFromUpload({ ...SU, database: 'x', payload: 'aGVsbG8=' }, () => assert.fail('nothing is queued')),
				/multipart upload/
			);
		});

		it('takes an archive only as restore_backup_archive, which a server without archive restore refuses', async function () {
			const managed = getOperationFunction({ operation: 'restore_backup' });
			const payload = Readable.from([Buffer.from('never read')]);
			await assert.rejects(
				managed.operation_function({ ...SU, operation: 'restore_backup', database: 'x', payload }),
				(error) => error.statusCode === 400 && /as operation 'restore_backup_archive'/.test(error.message)
			);
			assert.strictEqual(payload.readableDidRead, false);
			// a CLI before v5.5 sends file= as a field, which restore_backup would otherwise ignore
			await assert.rejects(
				managed.operation_function({ ...SU, operation: 'restore_backup', database: 'x', file: './x.tar.gz' }),
				(error) => error.statusCode === 400 && /v5.5 or later CLI/.test(error.message)
			);
			const upload = getOperationFunction({ operation: 'restore_backup_archive' });
			// the same job, and so the same permission and operations-allowlist entry
			assert.strictEqual(upload.job_operation_function, managed.job_operation_function);
		});

		it('refuses a staging_id from a client on every path, and a queued one that names no staging', async function () {
			for (const operation of ['restore_backup', 'restore_backup_archive']) {
				const { operation_function } = getOperationFunction({ operation });
				for (const upload of [{}, { payload: Readable.from([]) }]) {
					await assert.rejects(
						operation_function({ ...SU, operation, database: 'x', staging_id: mintStagingId(), ...upload }),
						/set by the server/,
						operation
					);
				}
			}
			await assert.rejects(
				validateRestoreBackup({ ...SU, operation: 'restore_backup', database: 'x', staging_id: mintStagingId() }),
				(error) => error.statusCode === 410
			);
			await assert.rejects(
				validateRestoreBackup({ ...SU, operation: 'restore_backup', database: 'x', staging_id: '../../etc' }),
				/does not name a staged archive/
			);
		});
	});
});
