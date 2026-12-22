/**
 * export_backup_archive: a job streams a database's `get_backup` archive to Amazon S3 or Azure Blob
 * Storage in parts (harper#5578). The stores are an HTTPS double in this process that implements S3's
 * multipart API and Azure's staged blocks and checks each request's signature; a preload routes the test
 * host names to it in every worker. Each export is checked for what the store ends up holding, for what
 * `restore_backup_archive` makes of it, and for the destination's secrets: none may reach the job row
 * (read while the job is still uploading), the job result, the response, the CLI's output or the log.
 *
 * Skipped under Bun, which ignores `threads.preloadRequire`, and on Windows, as the pull suite
 * (restore-pull-sources.test.ts) is.
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, match, ok, strictEqual } from 'node:assert';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';

const require = createRequire(import.meta.url);
const { startDouble, testCertificate } = require('../../unitTests/dataLayer/archiveSources/archiveSourceFixtures.cjs');
const { objectStoreHandler } = require('../../unitTests/dataLayer/archiveDestinations/archiveDestinationFixtures.cjs');

const run = promisify(execFile);
const HARPER_BIN = resolve(import.meta.dirname, '../../dist/bin/harper.js');
const FIXTURE_PATH = resolve(import.meta.dirname, 'export-backup-archive');
const PRELOAD = resolve(import.meta.dirname, 'restore-pull-sources-preload.cjs');
const DATABASE = 'export_archive';
const JOB_TIMEOUT_MS = 180_000;
const FIRST_PART_BYTES = 16 * 1024 * 1024;
const skipSuite = process.env.HARPER_RUNTIME === 'bun' || process.platform === 'win32';

const S3 = {
	accessKeyId: 'AKIDEXPORTTEST',
	secretAccessKey: 'SECRET-S3-ACCESS-KEY',
	sessionToken: 'SECRET-S3-SESSION',
};
const AZURE_KEY = Buffer.from('SECRET-AZURE-ACCOUNT-KEY-0123456789').toString('base64');
const SECRETS = [S3.secretAccessKey, S3.sessionToken, AZURE_KEY, 'STORE-ERROR-BODY'];
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function assertNoSecret(value: unknown, where: string) {
	const text = typeof value === 'string' ? value : JSON.stringify(value);
	for (const secret of SECRETS) ok(!text.includes(secret), `${where} holds a destination secret`);
}

suite(
	'export_backup_archive sends a get_backup archive to S3 or Azure (harper#5578)',
	{ skip: skipSuite },
	(ctx: ContextWithHarper) => {
		const scratch = mkdtempSync(join(tmpdir(), 'harper-export-archive-'));
		let exported: any[];
		let double: any;
		let store: any;

		const destinations = {
			s3: (key: string, extra: Record<string, unknown> = {}) => ({
				type: 's3',
				bucket: 'backups',
				key,
				region: 'us-east-1',
				endpoint: `https://s3.test.invalid:${double.port}`,
				credentials: {
					access_key_id: S3.accessKeyId,
					secret_access_key: S3.secretAccessKey,
					session_token: S3.sessionToken,
				},
				...extra,
			}),
			azure: (blob: string, extra: Record<string, unknown> = {}) => ({
				type: 'azure',
				account: 'acct',
				container: 'backups',
				blob,
				endpoint_suffix: 'test.invalid',
				credentials: { account_key: AZURE_KEY },
				...extra,
			}),
		};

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

		async function getJob(jobId: string) {
			const r = await op({ operation: 'get_job', id: jobId });
			return Array.isArray(r.body) ? r.body[0] : r.body;
		}

		const settledJob = (jobId: string) =>
			until(`job ${jobId} settling`, async () => {
				const record = await getJob(jobId);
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
					{ id: 'a000', label: 'live' },
					{ id: 'zzzz', label: 'live' },
				],
			});
			strictEqual(r.status, 200, r.text);
			ok(JSON.stringify(await records()) !== JSON.stringify(exported), 'precondition: the live state differs');
		}

		/** An export admitted while another holds the instance is refused; the worker's exit lets the next in. */
		async function exportWhenAdmitted(request: Record<string, any>, ask = op) {
			return until('the export being admitted', async () => {
				const asked = await ask({ operation: 'export_backup_archive', database: DATABASE, ...request });
				return asked.status === 409 ? undefined : asked;
			});
		}

		async function restoreFrom(source: Record<string, unknown>, pin: string) {
			await diverge();
			const pulled = await op({ operation: 'restore_backup_archive', database: DATABASE, source, sha256: pin });
			strictEqual(pulled.status, 200, pulled.text);
			const job = await settledJob(pulled.body.job_id);
			strictEqual(job.status, 'COMPLETE', JSON.stringify(job));
			deepStrictEqual(await records(), exported);
		}

		const logRoot = join(scratch, 'log');

		function logText(): string {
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
			store = objectStoreHandler({
				s3: { secretAccessKey: S3.secretAccessKey, region: 'us-east-1' },
				azure: { account: 'acct', accountKey: AZURE_KEY },
			});
			double = await startDouble(store.handler);
			const transport = {
				ca: testCertificate().cert,
				hosts: {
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
				attributes: [{ name: 'id', is_primary_key: true }, { name: 'label', indexed: true }, { name: 'filler' }],
			});
			strictEqual(created.status, 200, created.text);
			// incompressible, so the gzipped archive is larger than one 16 MiB part
			for (let batch = 0; batch < 8; batch++) {
				const inserted = await op({
					operation: 'insert',
					database: DATABASE,
					table: 'Items',
					records: Array.from({ length: 40 }, (_, index) => ({
						id: `a${String(batch * 40 + index).padStart(3, '0')}`,
						label: 'exported',
						filler: randomBytes(75_000).toString('base64'),
					})),
				});
				strictEqual(inserted.status, 200, inserted.text);
			}
			exported = await records();
			strictEqual(exported.length, 320);
		});

		after(async () => {
			await teardownHarper(ctx);
			await double?.close();
			rmSync(scratch, { recursive: true, force: true });
		});

		test('s3: uploads in parts, shows progress, admits no second export, and restores to the same records', async () => {
			const key = `nightly/${DATABASE} 1.tar.gz`;
			let release!: () => void;
			const hold = new Promise<void>((resolveHold) => (release = resolveHold));
			let heldAtSecondPart = false;
			store.state.intercept = async (req: any) => {
				if (req.method === 'PUT' && req.url.includes('partNumber=2')) {
					heldAtSecondPart = true;
					await hold;
				}
				return undefined;
			};
			try {
				const asked = await op({
					operation: 'export_backup_archive',
					database: DATABASE,
					destination: destinations.s3(key),
				});
				strictEqual(asked.status, 200, asked.text);
				assertNoSecret(asked.body, 'the response');
				strictEqual(asked.body.exporting_to, `s3://backups/${key} at https://s3.test.invalid:${double.port}`);
				const jobId = asked.body.job_id;

				const pending = await until('the first part being recorded', async () => {
					const job = await getJob(jobId);
					return heldAtSecondPart && job?.progress ? job : undefined;
				});
				strictEqual(pending.status, 'IN_PROGRESS', JSON.stringify(pending));
				deepStrictEqual(pending.progress, { bytes_written: FIRST_PART_BYTES, parts: 1 });
				const row = await jobRow(jobId);
				assertNoSecret(row, 'the pending job row');
				strictEqual(row.request.destination, undefined);
				deepStrictEqual(row.request.archive_destination, {
					type: 's3',
					bucket: 'backups',
					key,
					region: 'us-east-1',
					endpoint: `https://s3.test.invalid:${double.port}`,
				});
				strictEqual(store.state.objects.size, 0, 'nothing reads as an archive while parts are still going up');

				const second = await op({
					operation: 'export_backup_archive',
					database: DATABASE,
					destination: destinations.azure('second.tar.gz'),
				});
				strictEqual(second.status, 409, second.text);
				match(second.text, /already running on this instance/);

				release();
				const job = await settledJob(jobId);
				strictEqual(job.status, 'COMPLETE', JSON.stringify(job));
				assertNoSecret(job, 'the settled job');
				assertNoSecret(await jobRow(jobId), 'the settled job row');
				deepStrictEqual(store.state.rejected, []);
				const object = store.state.objects.get(`/backups/nightly/${DATABASE}%201.tar.gz`);
				ok(object, [...store.state.objects.keys()].join());
				ok(object.parts >= 2, `the archive went up in ${object.parts} parts`);
				deepStrictEqual(job.result, {
					database: DATABASE,
					destination: asked.body.exporting_to,
					bytes: object.body.length,
					sha256: sha256(object.body),
					gzip: true,
					blobs: true,
				});
				deepStrictEqual(job.progress, { bytes_written: object.body.length, parts: object.parts });
				store.state.intercept = undefined;
				// a caller that waited for this job is admitted at once: no 409 while the job's worker winds down
				const next = await op({
					operation: 'export_backup_archive',
					database: DATABASE,
					exclude_blobs: true,
					destination: destinations.azure('straight after.tar.gz'),
				});
				strictEqual(next.status, 200, next.text);
				strictEqual((await settledJob(next.body.job_id)).status, 'COMPLETE');
				await restoreFrom(destinations.s3(key), job.result.sha256);
			} finally {
				release();
				store.state.intercept = undefined;
			}
		});

		test('azure: an export asked of a worker thread runs on main, and its archive restores', async () => {
			const asked = await exportWhenAdmitted({ destination: destinations.azure('from worker.tar.gz') }, (body) =>
				post(`${ctx.harper.httpURL}/ExportFromWorker/`, body).then((reply) => ({
					...reply,
					status: reply.body?.statusCode ?? reply.status,
				}))
			);
			strictEqual(asked.status, 200, asked.text);
			strictEqual(asked.body.isMainThread, false);
			ok(asked.body.result?.job_id, asked.text);
			assertNoSecret(asked.body, 'the worker reply');
			const job = await settledJob(asked.body.result.job_id);
			strictEqual(job.status, 'COMPLETE', JSON.stringify(job));
			assertNoSecret(job, 'the job');
			assertNoSecret(await jobRow(asked.body.result.job_id), 'the job row');
			deepStrictEqual(store.state.rejected, []);
			const object = store.state.objects.get('/backups/from%20worker.tar.gz');
			ok(object, [...store.state.objects.keys()].join());
			strictEqual(job.result.sha256, sha256(object.body));
			strictEqual(store.state.blocks.size, 0, 'every staged block was committed');
			await restoreFrom(destinations.azure('from worker.tar.gz'), job.result.sha256);
		});

		test('the CLI exports to s3 with keys from the environment, and refuses to replace the object without overwrite', async () => {
			const environment = {
				HARPER_DESTINATION_ACCESS_KEY_ID: S3.accessKeyId,
				HARPER_DESTINATION_SECRET_ACCESS_KEY: S3.secretAccessKey,
				HARPER_DESTINATION_SESSION_TOKEN: S3.sessionToken,
			};
			const args = [
				'export_backup_archive',
				`database=${DATABASE}`,
				'destination=s3://backups/cli/export.tar',
				'region=us-east-1',
				`endpoint=https://s3.test.invalid:${double.port}`,
				'gzip=false',
			];
			const sent = await until('the CLI export being admitted', async () => {
				const attempt = await cli(args, environment);
				return /already running on this instance/.test(attempt.out) ? undefined : attempt;
			});
			strictEqual(sent.exit, 0, sent.out);
			assertNoSecret(sent.out, 'the CLI output');
			const jobId = /job_id: ([\w-]+)/.exec(sent.out)?.[1];
			ok(jobId, sent.out);
			const job = await settledJob(jobId);
			strictEqual(job.status, 'COMPLETE', JSON.stringify(job));
			const first = store.state.objects.get('/backups/cli/export.tar');
			ok(first);
			strictEqual(first.body.subarray(257, 262).toString(), 'ustar', 'gzip=false sends a plain tar');
			strictEqual(job.result.gzip, false);

			const again = await exportWhenAdmitted({ destination: destinations.s3('cli/export.tar') });
			strictEqual(again.status, 200, again.text);
			const refused = await settledJob(again.body.job_id);
			strictEqual(refused.status, 'ERROR', JSON.stringify(refused));
			match(refused.message, /^s3:\/\/backups\/cli\/export\.tar at \S+ already exists, so the archive was not written/);
			assertNoSecret(refused, 'the refused job');
			strictEqual(store.state.objects.get('/backups/cli/export.tar'), first, 'the object was not replaced');
			strictEqual(store.state.uploads.size, 0, 'the refused upload was discarded');

			const replaced = await until('the CLI export being admitted', async () => {
				const attempt = await cli([...args, 'overwrite=true'], environment);
				return /already running on this instance/.test(attempt.out) ? undefined : attempt;
			});
			strictEqual(replaced.exit, 0, replaced.out);
			const replacedJob = await settledJob(/job_id: ([\w-]+)/.exec(replaced.out)![1]);
			strictEqual(replacedJob.status, 'COMPLETE', JSON.stringify(replacedJob));
			ok(store.state.objects.get('/backups/cli/export.tar') !== first, 'overwrite=true replaced the object');
		});

		for (const type of ['s3', 'azure'] as const) {
			test(`${type}: an upload the store cuts off fails the job, leaves no object, and the database keeps serving`, async () => {
				const name = `cut-off-${type}.tar.gz`;
				let partsSeen = 0;
				store.state.intercept = (req: any) => {
					if (req.method !== 'PUT' || req.url.includes('blocklist')) return undefined;
					// the first part lands; every attempt at the second is refused
					return ++partsSeen > 1 ? 403 : undefined;
				};
				try {
					const asked = await exportWhenAdmitted({ destination: destinations[type](name) });
					strictEqual(asked.status, 200, asked.text);
					const job = await settledJob(asked.body.job_id);
					strictEqual(job.status, 'ERROR', JSON.stringify(job));
					match(job.message, new RegExp(`^Sending the archive to ${type}://[^ ]*${name} at \\S+ failed: HTTP 403$`));
					assertNoSecret(job, 'the failed job');
					assertNoSecret(await jobRow(asked.body.job_id), 'the failed job row');
					ok(partsSeen >= 2, 'the first part reached the store before the refusal');
					ok(![...store.state.objects.keys()].some((path) => path.includes(name)), 'no object was published');
					strictEqual(store.state.uploads.size, 0, 'the multipart upload was discarded');
				} finally {
					store.state.intercept = undefined;
				}
				deepStrictEqual(await records(), exported);
			});
		}

		test('refuses a request it cannot run without creating a job', async () => {
			for (const [request, status, pattern] of [
				[{ database: 'system', destination: destinations.s3('x') }, 400, /'system' database/],
				[{ database: DATABASE, table: 'Items', destination: destinations.s3('x') }, 400, /whole database/],
				[{ database: DATABASE }, 400, /'destination'/],
				[{ database: DATABASE, destination: { type: 'url', url: 'https://host/x' } }, 400, /'destination.type'/],
				[{ database: DATABASE, archive_destination: destinations.s3('x') }, 400, /set by the server/],
				[
					{ database: DATABASE, destination: { ...destinations.s3('x'), endpoint: 'https://169.254.169.254' } },
					200,
					undefined,
				],
			] as const) {
				const asked = await until('the request being answered', async () => {
					const reply = await op({ operation: 'export_backup_archive', ...request });
					return reply.status === 409 ? undefined : reply;
				});
				strictEqual(asked.status, status, asked.text);
				assertNoSecret(asked.text, 'the refusal');
				if (pattern) match(asked.text, pattern);
				else {
					// admitted, then refused by the address policy before any connection
					const job = await settledJob(asked.body.job_id);
					strictEqual(job.status, 'ERROR', JSON.stringify(job));
					match(job.message, /failed: ADDRESS_DENIED$/);
				}
			}
		});

		test('no destination secret reached the log', () => {
			const log = logText();
			ok(log.length > 0, 'precondition: the log was written');
			assertNoSecret(log, 'the log');
		});
	}
);
