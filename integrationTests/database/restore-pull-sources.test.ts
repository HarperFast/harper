/**
 * restore_backup_archive with a `source`: Harper pulls a `get_backup` archive from an HTTPS URL, S3 or
 * Azure Blob Storage inside the restore job (harper#2639). The sources are an HTTPS double in this
 * process that checks each request's signature; a preload routes the test host names to it in every
 * worker. Each pull is checked for its result and for the source's secrets: none may reach the job row
 * (read while the job is still pulling), the job result, the response, the CLI's output or the log.
 *
 * Skipped under Bun, which ignores `threads.preloadRequire`, and on Windows, as the upload suite
 * (restore-from-archive.test.ts) is.
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, match, ok, strictEqual } from 'node:assert';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';

const require = createRequire(import.meta.url);
const {
	startDouble,
	testCertificate,
	verifySharedKey,
	verifySigV4,
} = require('../../unitTests/dataLayer/archiveSources/archiveSourceFixtures.cjs');

const run = promisify(execFile);
const HARPER_BIN = resolve(import.meta.dirname, '../../dist/bin/harper.js');
const FIXTURE_PATH = resolve(import.meta.dirname, 'restore-pull-sources');
const PRELOAD = resolve(import.meta.dirname, 'restore-pull-sources-preload.cjs');
const DATABASE = 'pull_restore';
const JOB_TIMEOUT_MS = 120_000;
const skipSuite = process.env.HARPER_RUNTIME === 'bun' || process.platform === 'win32';

const S3 = { accessKeyId: 'AKIDPULLTEST', secretAccessKey: 'SECRET-S3-ACCESS-KEY', sessionToken: 'SECRET-S3-SESSION' };
const AZURE_KEY = Buffer.from('SECRET-AZURE-ACCOUNT-KEY-0123456789').toString('base64');
const URL_TOKEN = 'SECRET-URL-TOKEN';
const URL_SIGNATURE = 'SECRET-URL-SIGNATURE';
const SECRETS = [S3.secretAccessKey, S3.sessionToken, AZURE_KEY, URL_TOKEN, URL_SIGNATURE];

function assertNoSecret(value: unknown, where: string) {
	const text = typeof value === 'string' ? value : JSON.stringify(value);
	for (const secret of SECRETS) ok(!text.includes(secret), `${where} holds a source secret: ${text}`);
}

suite(
	'restore_backup_archive pulls a get_backup archive from a source (harper#2639)',
	{ skip: skipSuite },
	(ctx: ContextWithHarper) => {
		const scratch = mkdtempSync(join(tmpdir(), 'harper-pull-restore-'));
		const archive = join(scratch, `${DATABASE}.tar.gz`);
		let archived: any[];
		let double: any;
		let hold: Promise<void> | undefined;
		let refuseWith: number | undefined;

		const sources = {
			url: () => ({
				type: 'url',
				url: `https://archive.test.invalid:${double.port}/redeem/${URL_TOKEN}/${DATABASE}.tar.gz?sig=${URL_SIGNATURE}`,
			}),
			s3: () => ({
				type: 's3',
				bucket: 'backups',
				key: `nightly/${DATABASE}.tar.gz`,
				region: 'us-east-1',
				endpoint: `https://s3.test.invalid:${double.port}`,
				credentials: {
					access_key_id: S3.accessKeyId,
					secret_access_key: S3.secretAccessKey,
					session_token: S3.sessionToken,
				},
			}),
			azure: () => ({
				type: 'azure',
				account: 'acct',
				container: 'backups',
				blob: `nightly/${DATABASE}.tar.gz`,
				endpoint_suffix: 'test.invalid',
				credentials: { account_key: AZURE_KEY },
			}),
		};

		function serve(req: any, res: any) {
			const path = req.url.split('?')[0];
			const signed =
				path === `/redeem/${URL_TOKEN}/${DATABASE}.tar.gz`
					? req.url.endsWith(`sig=${URL_SIGNATURE}`)
					: path === `/backups/nightly/${DATABASE}.tar.gz` && req.headers.host.startsWith('s3.')
						? verifySigV4(req, { secretAccessKey: S3.secretAccessKey, region: 'us-east-1' }) === undefined &&
							req.headers['x-amz-security-token'] === S3.sessionToken
						: path === `/backups/nightly/${DATABASE}.tar.gz`
							? verifySharedKey(req, { account: 'acct', accountKey: AZURE_KEY }) === undefined
							: false;
			if (!signed) return res.writeHead(403).end('<Error>signature does not match</Error>');
			if (refuseWith) return res.writeHead(refuseWith).end();
			const bytes = readFileSync(archive);
			res.writeHead(200, { 'content-length': bytes.length });
			// half now, the rest once released: a test reads the job row while the job is still pulling
			res.write(bytes.subarray(0, bytes.length >> 1));
			(hold ?? Promise.resolve()).then(() => res.end(bytes.subarray(bytes.length >> 1)));
		}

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

		async function until<T>(what: string, probe: () => Promise<T | undefined>): Promise<T> {
			const deadline = Date.now() + JOB_TIMEOUT_MS;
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
			throw new Error(`${what} did not happen within ${JOB_TIMEOUT_MS}ms; last error: ${last}`);
		}

		const settledJob = (jobId: string) =>
			until(`job ${jobId} settling`, async () => {
				const r = await op({ operation: 'get_job', id: jobId });
				const record = Array.isArray(r.body) ? r.body[0] : r.body;
				return record?.status === 'COMPLETE' || record?.status === 'ERROR' ? record : undefined;
			});

		async function jobRow(jobId: string) {
			const r = await op({
				operation: 'search_by_id',
				database: 'system',
				table: 'hdb_job',
				ids: [jobId],
				get_attributes: ['*'],
			});
			strictEqual(r.status, 200, r.text);
			return r.body[0];
		}

		async function records() {
			const r = await op({ operation: 'sql', sql: `SELECT id, label FROM ${DATABASE}.Items ORDER BY id` });
			strictEqual(r.status, 200, r.text);
			return r.body;
		}

		async function diverge() {
			const r = await op({
				operation: 'upsert',
				database: DATABASE,
				table: 'Items',
				records: [
					{ id: 'a', label: 'live' },
					{ id: 'z', label: 'live' },
				],
			});
			strictEqual(r.status, 200, r.text);
			ok(
				JSON.stringify(await records()) !== JSON.stringify(archived),
				'precondition: the live state differs from the archive'
			);
		}

		const logRoot = join(scratch, 'log');

		function logText(): string {
			// the runner points the log at its own directory when it keeps logs
			const root = (ctx.harper as any).logDir ?? logRoot;
			if (!existsSync(root)) return '';
			return readdirSync(root)
				.map((name) => join(root, name))
				.filter((path) => statSync(path).isFile())
				.map((path) => readFileSync(path, 'utf8'))
				.join('\n');
		}

		async function cli(args: string[], env: Record<string, string> = {}): Promise<{ exit: number; out: string }> {
			const { username, password } = ctx.harper.admin;
			try {
				const r = await run(
					process.execPath,
					[
						HARPER_BIN,
						...args,
						`target=${ctx.harper.operationsAPIURL}`,
						`auth_username=${username}`,
						`auth_password=${password}`,
					],
					{
						env: {
							...process.env,
							ROOTPATH: ctx.harper.dataRootDir,
							HOME: scratch,
							HARPER_CLI_TARGET: '',
							CLI_TARGET: '',
							...env,
						},
						timeout: JOB_TIMEOUT_MS,
					}
				);
				return { exit: 0, out: `${r.stdout}\n${r.stderr}` };
			} catch (e: any) {
				return { exit: typeof e.code === 'number' ? e.code : 1, out: `${e.stdout ?? ''}\n${e.stderr ?? ''}` };
			}
		}

		before(async () => {
			mkdirSync(logRoot);
			double = await startDouble(serve);
			const transport = {
				ca: testCertificate().cert,
				hosts: {
					'archive.test.invalid': '127.0.0.1',
					's3.test.invalid': '127.0.0.1',
					'acct.blob.test.invalid': `127.0.0.1:${double.port}`,
				},
				allow: [`127.0.0.1:${double.port}`],
			};
			await setupHarperWithFixture(ctx, FIXTURE_PATH, {
				config: {
					threads: { count: 2, preloadRequire: PRELOAD },
					logging: { level: 'trace', file: true, root: logRoot },
				},
				env: { HARPER_TEST_ARCHIVE_TRANSPORT: JSON.stringify(transport) },
			});
			const created = await op({
				operation: 'create_table',
				database: DATABASE,
				table: 'Items',
				primary_key: 'id',
				attributes: [
					{ name: 'id', is_primary_key: true },
					{ name: 'label', indexed: true },
				],
			});
			strictEqual(created.status, 200, created.text);
			const inserted = await op({
				operation: 'insert',
				database: DATABASE,
				table: 'Items',
				records: [
					{ id: 'a', label: 'archived' },
					{ id: 'b', label: 'archived' },
				],
			});
			strictEqual(inserted.status, 200, inserted.text);
			archived = await records();
			const downloaded = await cli(['get_backup', `database=${DATABASE}`, `out=${archive}`]);
			strictEqual(downloaded.exit, 0, downloaded.out);
		});

		after(async () => {
			await teardownHarper(ctx);
			await double?.close();
			rmSync(scratch, { recursive: true, force: true });
		});

		test('url: pulls and restores, and the pending job row records only the redacted source', async () => {
			await diverge();
			let release!: () => void;
			hold = new Promise((resolveHold) => (release = resolveHold));
			try {
				const pulled = await op({ operation: 'restore_backup_archive', database: DATABASE, source: sources.url() });
				strictEqual(pulled.status, 200, pulled.text);
				assertNoSecret(pulled.body, 'the response');
				match(pulled.body.pulling_from, /^https:\/\/archive\.test\.invalid:\d+ \(url [0-9a-f]{8}\)$/);
				const jobId = pulled.body.job_id;
				const row = await until('the job pulling', async () => {
					const current = await jobRow(jobId);
					return double.state.requests.length > 0 && current ? current : undefined;
				});
				ok(row.status !== 'COMPLETE' && row.status !== 'ERROR', `the job is still pulling: ${JSON.stringify(row)}`);
				assertNoSecret(row, 'the pending job row');
				strictEqual(row.request.source, undefined);
				deepStrictEqual(row.request.archive_source, { type: 'url', description: pulled.body.pulling_from });
				release();
				const job = await settledJob(jobId);
				strictEqual(job.status, 'COMPLETE', JSON.stringify(job));
				assertNoSecret(job, 'the settled job');
				assertNoSecret(await jobRow(jobId), 'the settled job row');
				deepStrictEqual(await records(), archived);
			} finally {
				release?.();
				hold = undefined;
			}
		});

		for (const type of ['s3', 'azure'] as const) {
			test(`${type}: pulls a signed request and restores`, async () => {
				await diverge();
				const before = double.state.requests.length;
				const pulled = await op({ operation: 'restore_backup_archive', database: DATABASE, source: sources[type]() });
				strictEqual(pulled.status, 200, pulled.text);
				assertNoSecret(pulled.body, 'the response');
				const job = await settledJob(pulled.body.job_id);
				strictEqual(job.status, 'COMPLETE', JSON.stringify(job));
				assertNoSecret(job, 'the job');
				assertNoSecret(await jobRow(pulled.body.job_id), 'the job row');
				strictEqual(double.state.requests.length, before + 1, 'one attempt');
				deepStrictEqual(await records(), archived);
			});
		}

		test('a pull asked of a worker thread runs on main, with the credential reaching the job', async () => {
			await diverge();
			const asked = await post(`${ctx.harper.httpURL}/PullFromWorker/`, { database: DATABASE, source: sources.s3() });
			strictEqual(asked.status, 200, asked.text);
			strictEqual(asked.body.isMainThread, false);
			ok(asked.body.result?.job_id, asked.text);
			assertNoSecret(asked.body, 'the worker reply');
			const job = await settledJob(asked.body.result.job_id);
			strictEqual(job.status, 'COMPLETE', JSON.stringify(job));
			deepStrictEqual(await records(), archived);
		});

		test('the CLI pulls from s3 with keys from the environment', async () => {
			await diverge();
			const pulled = await cli(
				[
					'restore_backup',
					`database=${DATABASE}`,
					`source=s3://backups/nightly/${DATABASE}.tar.gz`,
					'region=us-east-1',
					`endpoint=https://s3.test.invalid:${double.port}`,
				],
				{
					HARPER_SOURCE_ACCESS_KEY_ID: S3.accessKeyId,
					HARPER_SOURCE_SECRET_ACCESS_KEY: S3.secretAccessKey,
					HARPER_SOURCE_SESSION_TOKEN: S3.sessionToken,
				}
			);
			strictEqual(pulled.exit, 0, pulled.out);
			assertNoSecret(pulled.out, 'the CLI output');
			const jobId = /job_id: ([\w-]+)/.exec(pulled.out)?.[1];
			ok(jobId, pulled.out);
			strictEqual((await settledJob(jobId)).status, 'COMPLETE');
			deepStrictEqual(await records(), archived);
		});

		test('a refusal from the source fails the job with its status alone, and the database keeps serving', async () => {
			await diverge();
			const live = await records();
			refuseWith = 403;
			try {
				const pulled = await op({ operation: 'restore_backup_archive', database: DATABASE, source: sources.url() });
				strictEqual(pulled.status, 200, pulled.text);
				const job = await settledJob(pulled.body.job_id);
				strictEqual(job.status, 'ERROR', JSON.stringify(job));
				match(
					job.message,
					/Fetching the archive from https:\/\/archive\.test\.invalid:\d+ \(url [0-9a-f]{8}\) failed: HTTP 403/
				);
				assertNoSecret(job, 'the failed job');
			} finally {
				refuseWith = undefined;
			}
			deepStrictEqual(await records(), live);
		});

		test('no source secret reached the log', () => {
			const log = logText();
			ok(log.length > 0, 'precondition: the log was written');
			assertNoSecret(log, 'the log');
		});
	}
);
