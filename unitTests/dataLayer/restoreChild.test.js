'use strict';

require('../testUtils');
const assert = require('node:assert');
const { execFileSync, fork, spawnSync } = require('node:child_process');
const {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { fileLockRelease, RocksDatabase, tryFileLock } = require('@harperfast/rocksdb-js');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor.js');
const { releaseRestoreChildSlot } = require('../restoreChildGuard.js');
const { expectHeaderlessValues } = require('../recordHeaderCheck');
const { writeUnsupportedTableFormat } = require('./fixtures/backupFiles.js');
const { closeDatabase, table } = require('#src/resources/databases');
const { createBlob, getBlobPathsForDatabaseName, isSaving } = require('#src/resources/blob');
const { getConfigOverrides, getHdbBasePath, setProperty } = require('#src/utility/environment/environmentManager');
const { HDB_SETTINGS_NAMES } = require('#src/utility/hdbTerms');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { backupDirForDatabase, createBackupOffline } = require('#src/dataLayer/rocksdbBackup');
const { readBackupManifest } = require('#src/dataLayer/backupManifest');
const { acquireRestoreLock, releaseRestoreLock } = require('#src/dataLayer/restoreMarker');
const { newRestoreReceipt, writeRestoreReceipt } = require('#src/dataLayer/restoreReceipt');
const {
	restoreChildLockPath,
	childExecArgv,
	restoreChildSlotLockPath,
	runRestoreChild,
} = require('#src/dataLayer/restoreChildRunner');

const isPosix = process.platform !== 'win32';
const HEAP_LIMIT_SCRIPT = 'process.stdout.write(String(require("v8").getHeapStatistics().heap_size_limit))';
const describeUnlessLmdb = process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? describe.skip : describe;
const CHILD_START_MS = 30000;
const HELD_CHILD_MAX_MS = 120000;
const SOURCE = 'restorechildsource';

function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code === 'EPERM';
	}
}

// The runner does not expose its child; find it among this process's children.
function restoreChildPids() {
	return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
		.split('\n')
		.map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
		.filter((match) => match && Number(match[2]) === process.pid && match[3].includes('restoreChild'))
		.map((match) => Number(match[1]));
}

function snapshotTree(root) {
	const files = {};
	for (const name of readdirSync(root, { recursive: true }).map(String).sort()) {
		try {
			files[name] = readFileSync(join(root, name), 'utf8');
		} catch (error) {
			if (error.code !== 'EISDIR') throw error;
			files[name] = '<dir>';
		}
	}
	return files;
}

describeUnlessLmdb('restore child', function () {
	this.timeout(120000);
	let tempDir;
	let backupDir;
	let backupId;
	let manifest;
	const held = new Set();

	before(async function () {
		setupTestDBPath();
		setMainIsWorker(true);
		tempDir = mkdtempSync(join(tmpdir(), 'harper.unit-test.restore-child-'));
		const Items = table({
			table: 'Items',
			database: SOURCE,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'label', indexed: true },
			],
		});
		for (let i = 0; i < 200; i++) await Items.put({ id: i, label: `item-${i % 7}`, pad: 'x'.repeat(100) });
		await Items.primaryStore.rootStore.flush();
		await closeDatabase(SOURCE);
		backupDir = backupDirForDatabase(SOURCE);
		({ backup_id: backupId } = await createBackupOffline(SOURCE));
		manifest = await readBackupManifest(backupDir, backupId);
	});

	afterEach(async function () {
		for (const child of held) child.kill('SIGKILL');
		await waitFor(() => [...held].every((child) => child.exitCode !== null || child.signalCode !== null), {
			timeout: CHILD_START_MS,
			message: 'a held child did not exit',
		});
		held.clear();
	});

	after(function () {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
		if (backupDir) rmSync(backupDir, { recursive: true, force: true });
	});

	const verifyArgs = () => ({
		backupDir,
		backupId,
		manifest,
		databaseName: SOURCE,
		verifyWithChecksum: true,
		verifyTables: true,
	});

	const applyArgs = (databasePath) => ({
		databaseName: 'restorechildtarget',
		sourceDatabase: SOURCE,
		databasePath,
		backupDir,
		backupId,
		manifest,
		blobRoots: [join(tempDir, 'target-blobs')],
		probe: false,
		interrupted: false,
	});

	function targetWithSentinel(name) {
		const path = join(tempDir, name);
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, 'sentinel'), 'present before the child started');
		return path;
	}

	// A child started outside the runner, so a test controls when, and whether, it is authorized.
	async function startHeldChild({
		slotLockPath = join(tempDir, `slot-${held.size}.lock`),
		targetLockPath,
		beforeReady,
	} = {}) {
		const spec = {
			slotLockPath,
			targetLockPath,
			authorizeTimeoutMs: 600000,
			blockCacheSize: 8 * 1024 * 1024,
			writeBufferManagerSize: 8 * 1024 * 1024,
		};
		const child = fork(require.resolve('#src/dataLayer/restoreChild'), [], {
			env: { ...process.env, HARPER_RESTORE_CHILD_SPEC: JSON.stringify(spec) },
			stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
		});
		held.add(child);
		child.messages = [];
		child.on('message', (message) => child.messages.push(message));
		beforeReady?.(child);
		const deadline = setTimeout(() => child.kill('SIGKILL'), HELD_CHILD_MAX_MS);
		deadline.unref();
		child.exited = new Promise((resolve) =>
			child.once('exit', (code, signal) => {
				clearTimeout(deadline);
				resolve({ code, signal });
			})
		);
		await waitFor(() => child.messages.some((message) => message.type === 'ready'), {
			timeout: CHILD_START_MS,
			message: () => `the held child never reported ready: ${JSON.stringify(child.messages)}`,
		});
		return child;
	}

	// `asIfClaimed` writes the way a claimant would without taking the claim, for the cases where a
	// live child is exactly what makes every claim refuse.
	function writeReceipt(databasePath, fields = {}, { asIfClaimed = false } = {}) {
		const lock = asIfClaimed
			? { token: 0, dbPath: databasePath, preexisting: false }
			: acquireRestoreLock(databasePath);
		try {
			const receipt = newRestoreReceipt({
				route: 'online',
				state: 'applying',
				database: 'restorechildtarget',
				database_path: databasePath,
				source_database: SOURCE,
				backup_dir: backupDir,
				backup_id: backupId,
				options: {},
				...fields,
			});
			receipt.attempts = fields.attempts ?? 1;
			return writeRestoreReceipt(lock, receipt);
		} finally {
			if (!asIfClaimed) releaseRestoreLock(lock);
		}
	}

	describe('verify', function () {
		it('verifies a readable backup', async function () {
			assert.deepStrictEqual(await runRestoreChild('verify', verifyArgs()), { ok: true });
		});

		it('rejects a backup holding a table format this build cannot open, with the reason', async function () {
			const name = `${SOURCE}unsupported`;
			const Unsupported = table({ table: 'Rows', database: name, attributes: [{ name: 'id', isPrimaryKey: true }] });
			for (let i = 0; i < 200; i++) await Unsupported.put({ id: i, pad: 'y'.repeat(100) });
			await Unsupported.primaryStore.rootStore.flush();
			await closeDatabase(name);
			const unsupportedDir = backupDirForDatabase(name);
			try {
				const { backup_id: id } = await createBackupOffline(name);
				const sst = writeUnsupportedTableFormat(unsupportedDir, id);
				await assert.rejects(
					runRestoreChild('verify', {
						...verifyArgs(),
						backupDir: unsupportedDir,
						backupId: id,
						manifest: await readBackupManifest(unsupportedDir, id),
						databaseName: name,
					}),
					(error) => error.message.includes(sst) && /format_version 99/.test(error.message)
				);
			} finally {
				rmSync(unsupportedDir, { recursive: true, force: true });
			}
		});
	});

	describe('admission', function () {
		it('refuses a second child on the instance while one holds the slot, and admits once it is gone', async function () {
			const first = await startHeldChild({ slotLockPath: restoreChildSlotLockPath() });
			await assert.rejects(
				runRestoreChild('verify', verifyArgs()),
				(error) => error.statusCode === 409 && /Another restore or backup verification/.test(error.message)
			);
			first.kill('SIGKILL');
			await first.exited;
			assert.deepStrictEqual(await runRestoreChild('verify', verifyArgs()), { ok: true });
		});

		it('refuses a child for a database whose child-lifetime lock another child holds', async function () {
			const target = join(tempDir, 'locked-target');
			const first = await startHeldChild({ targetLockPath: restoreChildLockPath(target) });
			await assert.rejects(
				runRestoreChild('verify', verifyArgs(), { databasePath: target }),
				(error) =>
					error.statusCode === 409 && /A restore process for this database is still running/.test(error.message)
			);
			assert.deepStrictEqual(
				await runRestoreChild('verify', verifyArgs(), { databasePath: join(tempDir, 'other-target') }),
				{ ok: true },
				'the lock is per database'
			);
			first.kill('SIGKILL');
			await first.exited;
			assert.deepStrictEqual(await runRestoreChild('verify', verifyArgs(), { databasePath: target }), { ok: true });
		});
	});

	describe('receipt authorization', function () {
		it('takes an authorize sent before it listens for one', async function () {
			// Node holds an IPC message until the child adds a listener, so no order of the two loses it
			const child = await startHeldChild({
				beforeReady: (forked) => forked.send({ type: 'authorize', command: 'verify', args: verifyArgs() }),
			});
			assert.deepStrictEqual(await child.exited, { code: 0, signal: null });
			assert.deepStrictEqual(
				child.messages.map((message) => message.type),
				['ready', 'result']
			);
		});

		it('exits without touching the target when the receipt it was started for is not on disk', async function () {
			const target = targetWithSentinel('no-receipt');
			const before = snapshotTree(target);
			await assert.rejects(
				runRestoreChild('apply-and-prove', applyArgs(target), {
					databasePath: target,
					receipt: { databasePath: target, operationId: 'never-written', attempt: 1 },
				}),
				/exited with code 77 without a result/
			);
			assert.deepStrictEqual(snapshotTree(target), before);
		});

		it("exits without touching the target when the receipt on disk is another operation's", async function () {
			const target = targetWithSentinel('other-receipt');
			writeReceipt(target);
			const before = snapshotTree(target);
			await assert.rejects(
				runRestoreChild('apply-and-prove', applyArgs(target), {
					databasePath: target,
					receipt: { databasePath: target, operationId: 'a-superseded-operation', attempt: 1 },
				}),
				/exited with code 77/
			);
			assert.deepStrictEqual(snapshotTree(target), before);
		});

		it('applies and proves the backup when the receipt names this attempt', async function () {
			const target = targetWithSentinel('authorized');
			const receipt = writeReceipt(target);
			const evidence = await runRestoreChild('apply-and-prove', applyArgs(target), {
				databasePath: target,
				receipt: { databasePath: target, operationId: receipt.operation_id, attempt: 1 },
			});
			assert.deepStrictEqual(evidence.tables, ['Items']);
			assert.strictEqual(evidence.required_stores.Items.length, 2, 'the primary store and the label index');
			assert.deepStrictEqual(evidence.replay, { writes: 0, skipped: 0, discardedWrites: 0 });
			assert.strictEqual(evidence.blobs.blob_integrity, 'verified');
			assert.deepStrictEqual(evidence.blobs.recordsScanned, { Items: 200 });
			assert.ok(!readdirSync(target).includes('sentinel'), 'the restore replaced the target');
		});
	});

	describe('accept_unverified_blobs', function () {
		function run(args, target) {
			const receipt = writeReceipt(target);
			return runRestoreChild('apply-and-prove', args, {
				databasePath: target,
				receipt: { databasePath: target, operationId: receipt.operation_id, attempt: 1 },
			});
		}

		it('still scans every record, so a waived restore of an undecodable record is refused', async function () {
			const name = `${SOURCE}undecodable`;
			const Rows = table({ table: 'Rows', database: name, attributes: [{ name: 'id', isPrimaryKey: true }] });
			for (const id of [1, 3]) await Rows.put({ id });
			await Rows.primaryStore.rootStore.flush();
			// the same column family, without Harper's record encoding, to store bytes no record decodes from
			expectHeaderlessValues(Rows);
			const raw = RocksDatabase.open(Rows.primaryStore.rootStore.path, {
				name: Rows.primaryStore.name,
				encoding: 'binary',
			});
			try {
				raw.putSync(2, Buffer.from([0xc1, 0xc1, 0xc1]));
			} finally {
				raw.close();
			}
			await closeDatabase(name);
			const undecodableDir = backupDirForDatabase(name);
			try {
				const { backup_id: id } = await createBackupOffline(name);
				const args = {
					...applyArgs(targetWithSentinel('undecodable-target')),
					sourceDatabase: name,
					backupDir: undecodableDir,
					backupId: id,
					manifest: await readBackupManifest(undecodableDir, id),
					acceptUnverifiedBlobs: true,
				};
				await assert.rejects(run(args, args.databasePath), /Could not read record 2 of table Rows/);
			} finally {
				rmSync(undecodableDir, { recursive: true, force: true });
			}
		});

		it('records no waiver for a backup whose every blob reference verifies', async function () {
			const target = targetWithSentinel('waived-target');
			const evidence = await run({ ...applyArgs(target), acceptUnverifiedBlobs: true }, target);
			assert.strictEqual(evidence.blobs.waived, undefined);
			assert.strictEqual(evidence.blobs.blob_integrity, 'verified');
			assert.deepStrictEqual(evidence.blobs.recordsScanned, { Items: 200 });
		});
	});

	describe("the parent's view of the instance", function () {
		function withParentExecArgv(extra, run) {
			const savedExecArgv = process.execArgv;
			process.execArgv = [...savedExecArgv, ...extra];
			try {
				return run();
			} finally {
				process.execArgv = savedExecArgv;
			}
		}

		it('proves the blobs where it restored them, not where its own configuration puts them', async function () {
			const name = `${SOURCE}blobs`;
			const Files = table({
				table: 'Files',
				database: name,
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'data', type: 'Blob' },
				],
			});
			// over the file-storage threshold, so the backup snapshots it as a file
			const data = createBlob(Buffer.alloc(128 * 1024, 'b'));
			await Files.put({ id: 1, data });
			await isSaving(data);
			await Files.primaryStore.rootStore.flush();
			await closeDatabase(name);
			const repository = backupDirForDatabase(name);
			try {
				const { backup_id: id } = await createBackupOffline(name);
				const target = targetWithSentinel('blob-roots-target');
				const blobRoot = join(tempDir, 'blob-roots-target-blobs');
				assert.notDeepStrictEqual(getBlobPathsForDatabaseName('restorechildtarget'), [blobRoot]);
				const receipt = writeReceipt(target, { source_database: name, backup_dir: repository, backup_id: id });
				const evidence = await runRestoreChild(
					'apply-and-prove',
					{
						...applyArgs(target),
						sourceDatabase: name,
						backupDir: repository,
						backupId: id,
						manifest: await readBackupManifest(repository, id),
						blobRoots: [blobRoot],
					},
					{ databasePath: target, receipt: { databasePath: target, operationId: receipt.operation_id, attempt: 1 } }
				);
				assert.strictEqual(evidence.blobs.references, 1);
				assert.strictEqual(evidence.blobs.blob_integrity, 'verified');
				assert.deepStrictEqual(evidence.blobs.failures, []);
			} finally {
				rmSync(repository, { recursive: true, force: true });
			}
		});

		it("takes the root path the parent set in-process as its own, as the parent's worker threads do", function () {
			const root = join(tempDir, 'parent-root');
			const previousRoot = getHdbBasePath();
			setProperty(HDB_SETTINGS_NAMES.HDB_ROOT_KEY, root);
			let configOverrides;
			try {
				configOverrides = getConfigOverrides();
			} finally {
				setProperty(HDB_SETTINGS_NAMES.HDB_ROOT_KEY, previousRoot);
			}
			const spec = { configOverrides, blockCacheSize: 8 * 1024 * 1024, writeBufferManagerSize: 8 * 1024 * 1024 };
			const child = spawnSync(
				process.execPath,
				[...childExecArgv(process.execArgv), require.resolve('./fixtures/restoreChildEnvironment.cjs')],
				{
					env: { ...process.env, HARPER_RESTORE_CHILD_SPEC: JSON.stringify(spec) },
					encoding: 'utf8',
					timeout: CHILD_START_MS,
				}
			);
			assert.strictEqual(child.status, 0, child.stderr);
			assert.deepStrictEqual(JSON.parse(child.stdout), {
				hdbBasePath: root,
				blobPaths: [join(root, 'blobs', 'restorechildtarget')],
			});
		});

		it("keeps its heap size, and the rest of NODE_OPTIONS, under a heap percentage in the parent's NODE_OPTIONS", async function () {
			const percentage = '--max-old-space-size-percentage=90';
			const ambient = process.env.NODE_OPTIONS ?? '';
			// what the child's cap gives under the runner's own NODE_OPTIONS, without and with the percentage
			const measure = (nodeOptions) =>
				spawnSync(process.execPath, ['--max-old-space-size=1024', '-e', HEAP_LIMIT_SCRIPT], {
					env: { ...process.env, NODE_OPTIONS: nodeOptions },
					encoding: 'utf8',
					timeout: CHILD_START_MS,
				});
			const baseline = measure(ambient);
			assert.strictEqual(baseline.status, 0, baseline.stderr);
			const control = measure(`${ambient} ${percentage}`);
			// a Node release without the flag rejects it, and cannot have the defect
			if (control.status !== 0 && control.stderr.includes('--max-old-space-size-percentage')) this.skip();
			assert.strictEqual(control.status, 0, control.stderr);
			// 90% of this machine's memory must be well over the cap for the cap to be observable
			if (Number(control.stdout) < 2 * Number(baseline.stdout)) this.skip();
			// a space in the path makes the preload reach the child only if its quoting survives
			const preloadDir = join(tempDir, 'heap limit');
			mkdirSync(preloadDir, { recursive: true });
			const preload = join(preloadDir, 'heapLimitRestoreChild.cjs');
			copyFileSync(require.resolve('./fixtures/heapLimitRestoreChild.cjs'), preload);
			const limitFile = join(tempDir, 'child-heap-limit');
			const saved = {
				NODE_OPTIONS: process.env.NODE_OPTIONS,
				HARPER_HEAP_LIMIT_FILE: process.env.HARPER_HEAP_LIMIT_FILE,
			};
			process.env.NODE_OPTIONS = `${ambient} ${percentage} --require "${preload.replace(/[\\"]/g, '\\$&')}"`;
			process.env.HARPER_HEAP_LIMIT_FILE = limitFile;
			try {
				assert.deepStrictEqual(await runRestoreChild('verify', verifyArgs()), { ok: true });
			} finally {
				for (const [name, value] of Object.entries(saved)) {
					if (value === undefined) delete process.env[name];
					else process.env[name] = value;
				}
			}
			const limit = Number(readFileSync(limitFile, 'utf8'));
			assert.strictEqual(limit, Number(baseline.stdout), `percentage-flag control ${control.stdout}`);
		});

		it('starts under a parent flag whose value is the next argument', async function () {
			const result = await withParentExecArgv(['--inspect-publish-uid', 'stderr'], () =>
				runRestoreChild('verify', verifyArgs())
			);
			assert.deepStrictEqual(result, { ok: true });
		});
	});

	(isPosix ? describe : describe.skip)('bounded lifetime', function () {
		let stalledRuns = 0;
		function runStalledExit(args, options, lateMessage) {
			const pidFile = join(tempDir, `stalled-exit-${stalledRuns++}.pid`);
			const savedExecArgv = process.execArgv;
			process.execArgv = [...savedExecArgv, '--require', require.resolve('./fixtures/stalledExitRestoreChild.cjs')];
			process.env.HARPER_STALLED_CHILD_PID_FILE = pidFile;
			if (lateMessage) process.env.HARPER_STALLED_CHILD_LATE_MESSAGE = lateMessage;
			try {
				return {
					pending: runRestoreChild('verify', args, options),
					pidFile,
					pid: () => Number(readFileSync(pidFile, 'utf8')),
				};
			} finally {
				process.execArgv = savedExecArgv;
				delete process.env.HARPER_STALLED_CHILD_PID_FILE;
				delete process.env.HARPER_STALLED_CHILD_LATE_MESSAGE;
			}
		}

		it('kills a child that outlives its timeout, and frees the slot', async function () {
			const pending = runRestoreChild('verify', verifyArgs(), { timeoutMs: 2000 });
			const settled = pending.then(
				() => 'resolved',
				(error) => error
			);
			const [pid] = await waitFor(() => restoreChildPids().length > 0 && restoreChildPids(), {
				timeout: CHILD_START_MS,
				interval: 5,
				message: 'the runner never started a child',
			});
			// a stopped child cannot finish, so only the timeout can end it
			process.kill(pid, 'SIGSTOP');
			const outcome = await settled;
			assert.match(outcome?.message ?? String(outcome), /did not finish within 2000ms/);
			await waitFor(() => !alive(pid), { timeout: CHILD_START_MS, message: `child ${pid} survived its timeout` });
			assert.deepStrictEqual(await runRestoreChild('verify', verifyArgs()), { ok: true });
		});

		it('kills a child that reported its result but never exits, keeps the result, and frees the slot', async function () {
			const started = performance.now();
			const { pending, pid } = runStalledExit(verifyArgs(), { exitGraceMs: 1000, timeoutMs: 60000 });
			assert.deepStrictEqual(await pending, { ok: true });
			assert.ok(performance.now() - started < 15000, 'the grace, not the timeout, ended the child');
			assert.ok(!alive(pid()), `child ${pid()} was settled while still alive`);
			assert.deepStrictEqual(await runRestoreChild('verify', verifyArgs()), { ok: true }, 'the slot is free');
		});

		it('kills a child that reported an error but never exits, and rejects with that error', async function () {
			const started = performance.now();
			const { pending, pid } = runStalledExit(
				{ ...verifyArgs(), backupId: backupId + 1000 },
				{ exitGraceMs: 1000, timeoutMs: 60000 }
			);
			await assert.rejects(pending, /Backup \d+ of database '\w+' .*\(corrupt backup\)/);
			assert.ok(performance.now() - started < 15000, 'the grace, not the timeout, ended the child');
			assert.ok(!alive(pid()), 'the child was settled while still alive');
			assert.deepStrictEqual(await runRestoreChild('verify', verifyArgs()), { ok: true }, 'the slot is free');
		});

		it('rejects a result whose child then asks to destroy, never letting it', async function () {
			let marked = false;
			const { pending } = runStalledExit(
				verifyArgs(),
				{ exitGraceMs: 60000, timeoutMs: 60000, beforeDestruction: () => (marked = true) },
				'destroying'
			);
			await assert.rejects(pending, /reported a result, then exited on SIGKILL during teardown/);
			assert.strictEqual(marked, false);
			assert.deepStrictEqual(await runRestoreChild('verify', verifyArgs()), { ok: true }, 'the slot is free');
		});

		it('kills a refused child that never exits, and still reports the refusal', async function () {
			const target = join(tempDir, 'stalled-refusal-target');
			const holder = await startHeldChild({ targetLockPath: restoreChildLockPath(target) });
			const started = performance.now();
			const { pending, pid } = runStalledExit(verifyArgs(), {
				databasePath: target,
				exitGraceMs: 1000,
				timeoutMs: 60000,
			});
			await assert.rejects(pending, (error) => error.statusCode === 409);
			assert.ok(performance.now() - started < 15000, 'the grace, not the timeout, ended the child');
			assert.ok(!alive(pid()), 'the child was settled while still alive');
			holder.kill('SIGKILL');
			await holder.exited;
			assert.deepStrictEqual(await runRestoreChild('verify', verifyArgs()), { ok: true }, 'the slot is free');
		});

		it('kills a restore child still running after a test, so the next one is admitted', async function () {
			const { pending, pidFile, pid } = runStalledExit(verifyArgs(), { exitGraceMs: 120000, timeoutMs: 120000 });
			const settled = pending.then(
				() => 'resolved',
				(error) => error.message
			);
			await waitFor(() => existsSync(pidFile), { timeout: CHILD_START_MS, message: 'the child never started' });
			assert.strictEqual(
				await releaseRestoreChildSlot(100),
				`restore child ${pid()} was still running 100ms after the test; killed it`
			);
			assert.match(await settled, /SIGKILL/);
			assert.deepStrictEqual(await runRestoreChild('verify', verifyArgs()), { ok: true });
		});

		it('fails the run, not the rest of it, when a passing test leaves a restore child running', function () {
			const result = spawnSync(
				process.execPath,
				[
					require.resolve('mocha/bin/mocha.js'),
					require.resolve('./fixtures/leakedRestoreChild.spec.cjs'),
					'--no-config',
					'--require',
					require.resolve('../mocha.init.js'),
					'--exit',
				],
				{
					cwd: join(__dirname, '../..'),
					encoding: 'utf8',
					timeout: 90000,
					env: { ...process.env, LEAK_FIXTURE_DIR: tempDir, HARPER_TEST_RESTORE_CHILD_GRACE_MS: '500' },
				}
			);
			assert.notStrictEqual(result.status, 0, result.stdout + result.stderr);
			assert.match(result.stdout, /the next test ran/);
			assert.match(result.stdout, /2 passing/);
			assert.match(
				result.stderr,
				/A test passed but left a restore child running: .*starts a restore child.*: restore child \d+ was still running 500ms after the test; killed it/
			);
			assert.ok(!alive(Number(readFileSync(join(tempDir, 'leaked.pid'), 'utf8'))));
		});

		it('kills a child whose destroying message arrives after the run settled, and never lets it destroy', async function () {
			const pidFile = join(tempDir, 'late-child.pid');
			let destructions = 0;
			// the child inherits the parent's runtime flags: this one preloads the late-messaging fixture
			const savedExecArgv = process.execArgv;
			process.execArgv = [...savedExecArgv, '--require', require.resolve('./fixtures/lateRestoreChild.cjs')];
			process.env.HARPER_LATE_CHILD_PID_FILE = pidFile;
			let pending;
			try {
				pending = runRestoreChild('verify', verifyArgs(), { beforeDestruction: () => destructions++ });
			} finally {
				process.execArgv = savedExecArgv;
				delete process.env.HARPER_LATE_CHILD_PID_FILE;
			}
			await assert.rejects(pending, (error) => error.statusCode === 409);
			const pid = Number(readFileSync(pidFile, 'utf8'));
			await waitFor(() => !alive(pid), { timeout: CHILD_START_MS, message: `late child ${pid} was never killed` });
			assert.strictEqual(destructions, 0, 'no marker for a child the runner had already given up on');
		});

		describe('a child stopped before its authorization arrives', function () {
			async function stoppedAuthorizedChild(target) {
				const receipt = writeReceipt(target);
				const child = await startHeldChild({ targetLockPath: restoreChildLockPath(target) });
				child.kill('SIGSTOP');
				child.send({
					type: 'authorize',
					command: 'apply-and-prove',
					args: applyArgs(target),
					receipt: { databasePath: target, operationId: receipt.operation_id, attempt: 1 },
				});
				return child;
			}

			it('exits without engine work once its receipt has been superseded', async function () {
				const target = targetWithSentinel('superseded-while-stopped');
				const before = snapshotTree(target);
				const child = await stoppedAuthorizedChild(target);
				// no claim can be taken while this child lives, but a receipt naming another operation is
				// what it must refuse to act on however it got there
				assert.throws(() => acquireRestoreLock(target), /a restore process for it is still running/);
				writeReceipt(target, { state: 'committed' }, { asIfClaimed: true });
				child.kill('SIGCONT');
				assert.deepStrictEqual(await child.exited, { code: 77, signal: null });
				assert.deepStrictEqual(
					child.messages.map((message) => message.type),
					['ready']
				);
				assert.deepStrictEqual(snapshotTree(target), before);
			});

			it('holds the database against a rerun while its parent is gone, and exits without engine work on resume', async function () {
				const target = targetWithSentinel('orphaned-while-stopped');
				const before = snapshotTree(target);
				const child = await stoppedAuthorizedChild(target);
				child.disconnect();
				const token = tryFileLock(restoreChildLockPath(target));
				if (token) fileLockRelease(token);
				assert.strictEqual(token, 0, 'a stopped child still holds the database');
				assert.throws(() => acquireRestoreLock(target), /a restore process for it is still running/);
				writeReceipt(target, { state: 'committed' }, { asIfClaimed: true });
				child.kill('SIGCONT');
				const { code } = await child.exited;
				assert.ok([70, 77].includes(code), `exited ${code}, not as an orphaned or unauthorized child`);
				assert.deepStrictEqual(snapshotTree(target), before);
				const released = tryFileLock(restoreChildLockPath(target));
				assert.ok(released, 'its exit released the database');
				fileLockRelease(released);
			});
		});
	});
});

describe('restore child exec arguments', function () {
	const { childExecArgv } = require('#src/dataLayer/restoreChildRunner');

	it('drops code the parent was told to evaluate, its heap percentage and its debugger, and keeps the rest', function () {
		assert.deepStrictEqual(
			childExecArgv([
				'--conditions=typestrip',
				'-e',
				'require("x")',
				'--eval=1',
				'-p',
				'2',
				'--print=3',
				'--max-old-space-size-percentage=90',
				'--inspect=9229',
				'--enable-source-maps',
			]),
			['--conditions=typestrip', '--enable-source-maps']
		);
	});

	it('drops the value of a space-separated inspector port with its flag', function () {
		assert.deepStrictEqual(childExecArgv(['--inspect-port', '9230', '--enable-source-maps']), ['--enable-source-maps']);
	});

	it('drops the space-separated value of every dropped flag that takes one, and keeps a kept flag with its value', function () {
		assert.deepStrictEqual(
			childExecArgv([
				'--max-old-space-size-percentage',
				'50',
				'--inspect-publish-uid',
				'stderr',
				'--debug-port',
				'9231',
				'--conditions',
				'typestrip',
				'-pe',
				'process.version',
			]),
			['--conditions', 'typestrip']
		);
	});

	it('takes the next argument as a value only when it does not start with -, as Node does', function () {
		assert.deepStrictEqual(
			childExecArgv([
				'--print',
				'--eval',
				'1',
				'-p',
				'-e',
				'2',
				'-p',
				'--conditions=typestrip',
				'--inspect',
				'-r',
				'x',
			]),
			['--conditions=typestrip', '-r', 'x']
		);
	});

	it("keeps the parent's heap size wherever its operand is, and drops its contradiction checks so the child's own wins", function () {
		const parent = [
			'--abort-on-contradictory-flags',
			'--exit_on_contradictory_flags',
			'--max_old_space_size',
			'--conditions=typestrip',
			'-0',
			'--allow-overwriting-for-next-flag',
			'--enable-source-maps',
		];
		assert.deepStrictEqual(childExecArgv(parent), [
			'--max_old_space_size',
			'--conditions=typestrip',
			'-0',
			'--enable-source-maps',
		]);
		// the runner's own NODE_OPTIONS could move the limit this measures
		const probe = { timeout: CHILD_START_MS, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } };
		const child = spawnSync(process.execPath, [...childExecArgv(parent, 300), '-e', HEAP_LIMIT_SCRIPT], probe);
		assert.strictEqual(child.status, 0, child.stderr);
		const limit = Number(child.stdout);
		assert.ok(limit > 0 && limit < 1024 * 1024 * 1024, `heap limit ${child.stdout}`);
	});

	it("takes an escaped script that starts with - as -e's value", function () {
		assert.deepStrictEqual(childExecArgv(['-e', '\\-1', '--enable-source-maps']), ['--enable-source-maps']);
	});

	it('reads underscores in a flag name as Node does', function () {
		assert.deepStrictEqual(
			childExecArgv([
				'--max_old_space_size_percentage',
				'50',
				'--inspect_publish_uid',
				'stderr',
				'--inspect_port=9230',
				'--enable_source_maps',
			]),
			['--enable_source_maps']
		);
	});
});

describe('restore child NODE_OPTIONS', function () {
	const { childEnvironment, childNodeOptions } = require('#src/dataLayer/restoreChildRunner');

	it('leaves an unset or empty NODE_OPTIONS as it is', function () {
		assert.strictEqual(childNodeOptions(undefined), undefined);
		assert.strictEqual(childNodeOptions(''), '');
	});

	it('drops what the exec arguments drop, in each spelling, and keeps the rest in order', function () {
		assert.strictEqual(
			childNodeOptions(
				'--conditions=typestrip --max-old-space-size-percentage=90 --require ./a.cjs --max_old_space_size_percentage 50 ' +
					'--inspect=9229 --inspect-port 9230 --max-old-space-size=4000 --import=./b.mjs'
			),
			'--conditions=typestrip --require ./a.cjs --max-old-space-size=4000 --import=./b.mjs'
		);
		assert.strictEqual(childNodeOptions('--max-old-space-size-percentage=90'), '');
	});

	it('splits as Node does and quotes what it keeps so Node splits it back the same way', function () {
		assert.strictEqual(
			childNodeOptions(
				'  --require   "./pre load/a.cjs" --title="x"y"z" --max-old-space-size-percentage "90" --conditions "q\\"t\\\\" --require C:\\a\\b.cjs'
			),
			'--require "./pre load/a.cjs" --title=xyz --conditions "q\\"t\\\\" --require C:\\a\\b.cjs'
		);
	});

	it('filters every spelling of NODE_OPTIONS on Windows, and only NODE_OPTIONS elsewhere', function () {
		const parent = {
			NODE_OPTIONS: '--max-old-space-size-percentage=90 --conditions=a',
			node_options: '--max-old-space-size-percentage=90 --conditions=b',
			PATH: '/bin',
		};
		assert.deepStrictEqual(childEnvironment(parent, 'win32'), {
			NODE_OPTIONS: '--conditions=a',
			node_options: '--conditions=b',
			PATH: '/bin',
		});
		assert.deepStrictEqual(childEnvironment(parent, 'linux'), { ...parent, NODE_OPTIONS: '--conditions=a' });
		assert.deepStrictEqual(childEnvironment({ PATH: '/bin' }, 'linux'), { PATH: '/bin' });
		assert.strictEqual(
			parent.NODE_OPTIONS,
			'--max-old-space-size-percentage=90 --conditions=a',
			'the parent is unchanged'
		);
	});
});
