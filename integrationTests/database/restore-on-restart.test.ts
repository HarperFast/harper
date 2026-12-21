/**
 * restore_backup on_restart=true on a database a component holds: the request records an intent and
 * asks for a drained restart; the next startup applies, proves and publishes the backup before the
 * component loads. Harper runs with HARPER_EXIT_ON_RESTART, so its restart exits the process the way a
 * container restart does, and the test starts it again on the same data directory — the harness can
 * only track a process it started itself.
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
	killHarper,
	setupHarperWithFixture,
	startHarper,
	teardownHarper,
	type ContextWithHarper,
} from '@harperfast/integration-testing';

const FIXTURE_PATH = resolve(import.meta.dirname, 'restore-on-restart');
const DATABASE = 'restore_on_restart';
const OPTIONS = {
	config: { threads: { count: 2 }, logging: { console: true, level: 'warn' } },
	env: { HARPER_EXIT_ON_RESTART: '1' },
};
const RESTORE_SAFE_MODE_LOG = 'has not published, so this boot starts in safe mode and loads no component';
const READ_ONLY_SKIP_LOG = 'Read-only mode: skipping startup restore recovery for';
const JOB_TIMEOUT_MS = 120_000;
const RESTART_EXIT_TIMEOUT_MS = 60_000;
const skipSuite = process.env.HARPER_RUNTIME === 'bun' || process.platform === 'win32';

suite('restore_backup on_restart restores a component-held database', { skip: skipSuite }, (ctx: ContextWithHarper) => {
	function authorization() {
		const { username, password } = ctx.harper.admin;
		return 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
	}

	async function post(url: string, body: Record<string, any>): Promise<{ status: number; body: any; text: string }> {
		const res = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'Authorization': authorization() },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(60_000),
		});
		const text = await res.text();
		let parsed: any = text;
		try {
			parsed = JSON.parse(text);
		} catch {
			/* keep text */
		}
		return { status: res.status, body: parsed, text };
	}

	const op = (operation: Record<string, any>) => post(ctx.harper.operationsAPIURL, operation);

	async function blobs(body: Record<string, any>): Promise<any> {
		const r = await post(`${ctx.harper.httpURL}/RestoreRestartBlobs/`, body);
		strictEqual(r.status, 200, `${body.action} failed: ${r.text}`);
		return r.body;
	}

	async function until<T>(what: string, timeoutMs: number, probe: () => Promise<T | undefined>): Promise<T> {
		const deadline = Date.now() + timeoutMs;
		let last: unknown;
		while (Date.now() < deadline) {
			try {
				const value = await probe();
				if (value !== undefined) return value;
			} catch (error) {
				last = error;
			}
			await sleep(250);
		}
		throw new Error(`${what} did not happen within ${timeoutMs}ms; last error: ${last}`);
	}

	function startJob(started: { status: number; body: any; text: string }): string {
		strictEqual(started.status, 200, started.text);
		const jobId = /Starting job with id ([\w-]+)/.exec(started.body?.message ?? '')?.[1];
		ok(jobId, `no job id in ${started.text}`);
		return jobId;
	}

	const settledJob = (jobId: string) =>
		until(`job ${jobId} settling`, JOB_TIMEOUT_MS, async () => {
			const r = await op({ operation: 'get_job', id: jobId });
			const record = Array.isArray(r.body) ? r.body[0] : r.body;
			return record?.status === 'COMPLETE' || record?.status === 'ERROR' ? record : undefined;
		});

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, OPTIONS);
		await until('the component route', JOB_TIMEOUT_MS, async () => {
			const r = await post(`${ctx.harper.httpURL}/RestoreRestartBlobs/`, { action: 'snapshot' });
			return r.status === 200 ? true : undefined;
		});
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	test('publishes the backup exactly after the restart, and keeps a rollback copy', async () => {
		await blobs({ action: 'put', id: 'a', label: 'backed-up', seed: 'a-backed-up' });
		await blobs({ action: 'put', id: 'b', label: 'backed-up' });
		const backedUp = await blobs({ action: 'snapshot' });
		ok(backedUp.a.size > 0, `precondition: the backed-up record has a blob: ${JSON.stringify(backedUp)}`);
		const backup = await settledJob(startJob(await op({ operation: 'create_backup', database: DATABASE })));
		strictEqual(backup.status, 'COMPLETE', `create_backup failed: ${JSON.stringify(backup)}`);
		const backupId = backup.result?.backup_id;
		ok(Number.isInteger(backupId), `no backup_id in ${JSON.stringify(backup)}`);

		await blobs({ action: 'put', id: 'a', label: 'live', seed: 'a-live' });
		await blobs({ action: 'delete', id: 'b' });
		await blobs({ action: 'put', id: 'c', label: 'live' });
		const live = await blobs({ action: 'snapshot' });
		ok(live.a.sha256 !== backedUp.a.sha256 && !live.b && live.c, 'precondition: the live state differs');

		const firstProcess = ctx.harper.process;
		const exited = new Promise<void>((resolveExit) => {
			if (firstProcess.exitCode !== null || firstProcess.signalCode !== null) resolveExit();
			else firstProcess.once('exit', () => resolveExit());
		});
		const jobId = startJob(
			await op({ operation: 'restore_backup', database: DATABASE, backup_id: backupId, on_restart: true })
		);

		let exitTimer: NodeJS.Timeout | undefined;
		await Promise.race([
			exited,
			new Promise((_, reject) => {
				exitTimer = setTimeout(
					() => reject(new Error('Harper did not restart for the pending restore')),
					RESTART_EXIT_TIMEOUT_MS
				);
			}),
		]).finally(() => clearTimeout(exitTimer));

		await startHarper(ctx, OPTIONS);

		const restored = await settledJob(jobId);
		strictEqual(restored.status, 'COMPLETE', `restore_backup failed: ${JSON.stringify(restored)}`);
		strictEqual(restored.result?.backup_id, backupId);
		const preRestoreId = restored.result?.pre_restore_backup_id;
		ok(Number.isInteger(preRestoreId), `no pre_restore_backup_id in ${JSON.stringify(restored)}`);

		const after = await until('the component route after the restart', JOB_TIMEOUT_MS, async () => {
			const r = await post(`${ctx.harper.httpURL}/RestoreRestartBlobs/`, { action: 'snapshot' });
			return r.status === 200 ? r.body : undefined;
		});
		deepStrictEqual(after, backedUp, 'exact records and blob bytes from the backup');

		const listed = await op({ operation: 'list_backups', database: DATABASE });
		strictEqual(listed.status, 200, listed.text);
		ok(
			listed.body.some((entry: any) => entry.backup_id === preRestoreId),
			`the pre-restore backup is listed: ${listed.text}`
		);
	});

	test('skips a pending on_restart restore on read-only boot (HARPER_READONLY and storage.readOnly), leaves disk byte-identical without entering safe mode, and runs it on the next writable boot', async () => {
		function treeSnapshot(paths: string[]): Record<string, string> {
			const out: Record<string, string> = {};
			function walk(target: string): void {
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

		const logDirs = new Set<string>();
		function logText(): string {
			if (ctx.harper.logDir) logDirs.add(ctx.harper.logDir);
			const files = [...logDirs].map((dir) => join(dir, 'hdb.log'));
			files.push(join(ctx.harper.dataRootDir, 'log', 'hdb.log'));
			return [...new Set(files)]
				.filter((file) => existsSync(file))
				.map((file) => readFileSync(file, 'utf8'))
				.join('\n');
		}

		await blobs({ action: 'put', id: 'ro-a', label: 'ro-backed-up', seed: 'ro-a-backed-up' });
		const backedUp = await blobs({ action: 'snapshot' });
		const backup = await settledJob(startJob(await op({ operation: 'create_backup', database: DATABASE })));
		strictEqual(backup.status, 'COMPLETE', `create_backup failed: ${JSON.stringify(backup)}`);
		const backupId = backup.result?.backup_id;
		ok(Number.isInteger(backupId), `no backup_id in ${JSON.stringify(backup)}`);

		await blobs({ action: 'put', id: 'ro-a', label: 'ro-live', seed: 'ro-a-live' });
		await blobs({ action: 'put', id: 'ro-only-live', label: 'ro-live' });
		const live = await blobs({ action: 'snapshot' });
		ok(live['ro-a'].sha256 !== backedUp['ro-a'].sha256 && live['ro-only-live'], 'precondition: live differs');

		const proc = ctx.harper.process;
		const exited = new Promise<void>((resolveExit) => {
			if (proc.exitCode !== null || proc.signalCode !== null) resolveExit();
			else proc.once('exit', () => resolveExit());
		});
		const jobId = startJob(
			await op({
				operation: 'restore_backup',
				database: DATABASE,
				backup_id: backupId,
				on_restart: true,
				retain_previous: false,
			})
		);
		let exitTimer: NodeJS.Timeout | undefined;
		await Promise.race([
			exited,
			new Promise((_, reject) => {
				exitTimer = setTimeout(
					() => reject(new Error('Harper did not restart for the pending restore')),
					RESTART_EXIT_TIMEOUT_MS
				);
			}),
		]).finally(() => clearTimeout(exitTimer));

		const dataRoot = ctx.harper.dataRootDir;
		const metaDir = join(dataRoot, 'database', '`restore`');
		const stagedArea = join(metaDir, 'readonly-test.staged', 'dead-incarnation-1');
		mkdirSync(stagedArea, { recursive: true });
		writeFileSync(join(stagedArea, 'part.bin'), 'staged-bytes');
		const lockFile = join(dataRoot, '.restore-extraction.lock');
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
			join(dataRoot, 'database', DATABASE),
			join(dataRoot, 'blobs'),
			join(dataRoot, 'backup', DATABASE),
			metaDir,
			lockFile,
		];
		const before = treeSnapshot(watchedPaths);
		const warningsBefore = logText().split(READ_ONLY_SKIP_LOG).length - 1;

		// Boot 1: read-only via HARPER_READONLY=1
		await startHarper(ctx, {
			...OPTIONS,
			env: { ...OPTIONS.env, HARPER_READONLY: '1' },
		});
		const jobAfterEnvReadOnly = await op({ operation: 'get_job', id: jobId });
		const row1 = Array.isArray(jobAfterEnvReadOnly.body) ? jobAfterEnvReadOnly.body[0] : jobAfterEnvReadOnly.body;
		strictEqual(row1?.status, 'IN_PROGRESS', `pending job must stay IN_PROGRESS: ${jobAfterEnvReadOnly.text}`);
		strictEqual(row1?.deferred_to, 'restore-intent');
		await until('read-only skip warning in hdb.log (HARPER_READONLY=1)', 15_000, async () => {
			const text = logText();
			return text.split(READ_ONLY_SKIP_LOG).length - 1 >= warningsBefore + 1 && text.includes(DATABASE)
				? true
				: undefined;
		});
		await killHarper(ctx);
		deepStrictEqual(
			treeSnapshot(watchedPaths),
			before,
			'HARPER_READONLY=1 boot must leave live DB, blobs, backup repo, receipts, markers, staging and extraction lock byte-identical'
		);
		strictEqual(logText().includes(RESTORE_SAFE_MODE_LOG), false, 'HARPER_READONLY=1 boot must not enter safe mode');

		// Boot 2: read-only via storage.readOnly: true
		const warningsBeforeConfig = logText().split(READ_ONLY_SKIP_LOG).length - 1;
		await startHarper(ctx, {
			config: { ...OPTIONS.config, storage: { readOnly: true } },
			env: { ...OPTIONS.env },
		});
		const jobAfterConfigReadOnly = await op({ operation: 'get_job', id: jobId });
		const row2 = Array.isArray(jobAfterConfigReadOnly.body)
			? jobAfterConfigReadOnly.body[0]
			: jobAfterConfigReadOnly.body;
		strictEqual(row2?.status, 'IN_PROGRESS', `pending job must stay IN_PROGRESS: ${jobAfterConfigReadOnly.text}`);
		await until('read-only skip warning in hdb.log (storage.readOnly=true)', 15_000, async () => {
			return logText().split(READ_ONLY_SKIP_LOG).length - 1 >= warningsBeforeConfig + 1 ? true : undefined;
		});
		await killHarper(ctx);
		deepStrictEqual(
			treeSnapshot(watchedPaths),
			before,
			'storage.readOnly=true boot must leave live DB, blobs, backup repo, receipts, markers, staging and extraction lock byte-identical'
		);
		strictEqual(
			logText().includes(RESTORE_SAFE_MODE_LOG),
			false,
			'storage.readOnly=true boot must not enter safe mode'
		);

		// Boot 3: writable boot runs the pending restore
		await startHarper(ctx, OPTIONS);
		const restored = await settledJob(jobId);
		strictEqual(restored.status, 'COMPLETE', `restore_backup failed on writable boot: ${JSON.stringify(restored)}`);
		strictEqual(restored.result?.backup_id, backupId);
		strictEqual(existsSync(stagedArea), false, 'writable boot sweeps orphaned staging dir');
		strictEqual(existsSync(lockFile), false, 'writable boot clears stale extraction lock');

		const after = await until('the component route after writable boot', JOB_TIMEOUT_MS, async () => {
			const r = await post(`${ctx.harper.httpURL}/RestoreRestartBlobs/`, { action: 'snapshot' });
			return r.status === 200 ? r.body : undefined;
		});
		deepStrictEqual(after, backedUp, 'following writable boot restores exact records and blob bytes');
	});
});
