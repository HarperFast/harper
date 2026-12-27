/**
 * `applications.lockdown` on every thread that executes requests, for an application with no JavaScript of its own.
 * No component can report on its realm here, so a `--require` preload in each thread does: it tries to add a property
 * to each prototype and records the outcome, on an interval, at exit, and when a job's operation opens its input file.
 *
 * Run: npm run test:integration -- "integrationTests/components/intrinsics-lockdown-without-javascript.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
import { authHeader, operation } from '../deploy/redeploy-restart-flag-helpers.ts';

const PRELOAD_SOURCE = `'use strict';
const { threadId, isMainThread } = require('node:worker_threads');
const fs = require('node:fs');
const { writeFileSync, renameSync } = fs;
const { join } = require('node:path');
const job = String(process.env.PROCESS_NAME).startsWith('JOB-');
const file = join(process.env.LOCKDOWN_PROBE_DIRECTORY, process.pid + '-' + threadId + '.json');
const prototypes = { object: Object.prototype, array: Array.prototype, function: Function.prototype };
const now = Date.now;
function tryAdd(target) {
	try {
		target.harperLockdownProbe = true;
		return Object.hasOwn(target, 'harperLockdownProbe') ? 'added' : 'ignored';
	} catch (error) {
		return error.name;
	} finally {
		Reflect.deleteProperty(target, 'harperLockdownProbe');
	}
}
function tryAll() {
	const add = {};
	for (const name in prototypes) add[name] = tryAdd(prototypes[name]);
	return { add, frozen: Object.isFrozen(Object.prototype) };
}
let atOperation;
function record() {
	const at = now();
	writeFileSync(file + '.tmp', JSON.stringify({ pid: process.pid, threadId, isMainThread, job, at, ...tryAll(), atOperation }));
	renameSync(file + '.tmp', file);
}
setInterval(record, 50).unref();
process.on('exit', record);
if (job) {
	const { open } = fs;
	fs.open = function (path, ...rest) {
		if (String(path).endsWith('job.csv') && !atOperation) {
			atOperation = tryAll();
			record();
		}
		return open.call(fs, path, ...rest);
	};
}
`;

type ThreadProbe = {
	pid: number;
	threadId: number;
	isMainThread: boolean;
	job: boolean;
	at: number;
	add: { object: string; array: string; function: string };
	frozen: boolean;
	atOperation?: { add: ThreadProbe['add']; frozen: boolean };
};

const UNLOCKED = { object: 'added', array: 'added', function: 'added' };
const SEALED = { object: 'TypeError', array: 'TypeError', function: 'TypeError' };
// freeze modes leave Function.prototype extensible (security/DESIGN.md)
const FROZEN = { ...SEALED, function: 'added' };

function schemaOnlySuite(
	{ lockdown, threads }: { lockdown?: string; threads: number },
	expected: { add: ThreadProbe['add']; frozen: boolean }
) {
	suite(
		`schema-only application, lockdown: ${lockdown ?? 'default'}, threads: ${threads}`,
		// Bun ignores --require in NODE_OPTIONS
		{ skip: process.env.HARPER_RUNTIME === 'bun' },
		(ctx: ContextWithHarper) => {
			let fixtureParent: string;
			let probeDirectory: string;

			before(async () => {
				fixtureParent = await mkdtemp(join(tmpdir(), 'schema-only-lockdown-'));
				probeDirectory = join(fixtureParent, 'probes');
				await mkdir(probeDirectory);
				const preload = join(fixtureParent, 'preload.cjs');
				await writeFile(preload, PRELOAD_SOURCE);
				const appDirectory = join(fixtureParent, 'schema-only-app');
				await mkdir(appDirectory);
				await writeFile(join(appDirectory, 'config.yaml'), "graphqlSchema:\n  files: '*.graphql'\nrest: true\n");
				await writeFile(
					join(appDirectory, 'schema.graphql'),
					'type SchemaOnly @table @export {\n\tid: ID @primaryKey\n\tname: String\n}\n'
				);
				await setupHarperWithFixture(ctx, appDirectory, {
					config: { threads: { count: threads }, ...(lockdown && { applications: { lockdown } }) },
					env: {
						NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require=${JSON.stringify(preload)}`,
						LOCKDOWN_PROBE_DIRECTORY: probeDirectory,
					},
				});
			});

			after(async () => {
				try {
					await teardownHarper(ctx);
				} finally {
					if (fixtureParent) await rm(fixtureParent, { recursive: true, force: true });
				}
			});

			async function readProbes(): Promise<ThreadProbe[]> {
				const files = (await readdir(probeDirectory)).filter((name) => name.endsWith('.json'));
				const probes = await Promise.all(
					files.map(async (name) => JSON.parse(await readFile(join(probeDirectory, name), 'utf8')) as ThreadProbe)
				);
				return probes.filter(({ pid }) => pid === ctx.harper.process.pid);
			}

			async function serverThreads(count: number, since: number, excluded: number[] = []): Promise<ThreadProbe[]> {
				const deadline = Date.now() + 60_000;
				let current: ThreadProbe[] = [];
				while (Date.now() < deadline) {
					current = (await readProbes()).filter(
						({ job, at, threadId }) => !job && at > since && !excluded.includes(threadId)
					);
					if (current.length >= count) return current;
					await sleep(50);
				}
				throw new Error(`only ${current.length} of ${count} server threads reported`);
			}

			function assertLockedAsExpected(probes: ThreadProbe[]) {
				for (const { threadId, isMainThread, job, add, frozen } of probes)
					deepStrictEqual({ threadId, isMainThread, job, add, frozen }, { threadId, isMainThread, job, ...expected });
			}

			test('every server thread is locked once it serves', async () => {
				const probes = await serverThreads(threads + 1, Date.now());
				strictEqual(probes.filter(({ isMainThread }) => isMainThread).length, 1);
				assertLockedAsExpected(probes);
			});

			test('the table is still served over REST and the operations API', async () => {
				const headers = { 'Authorization': authHeader(ctx), 'Content-Type': 'application/json' };
				const put = await fetch(`${ctx.harper.httpURL}/SchemaOnly/one`, {
					method: 'PUT',
					headers,
					body: JSON.stringify({ name: 'rest' }),
				});
				ok(put.ok, `PUT answered ${put.status}: ${await put.text()}`);
				await operation(ctx, { operation: 'insert', table: 'SchemaOnly', records: [{ id: 'two', name: 'operation' }] });
				const rows = await operation(ctx, {
					operation: 'search_by_value',
					table: 'SchemaOnly',
					search_attribute: 'id',
					search_value: '*',
					get_attributes: ['id', 'name'],
				});
				deepStrictEqual(rows.map(({ id, name }) => [id, name]).sort(), [
					['one', 'rest'],
					['two', 'operation'],
				]);
				const response = await fetch(`${ctx.harper.httpURL}/SchemaOnly/two`, { headers });
				strictEqual((await response.json()).name, 'operation');
			});

			test('a job thread is locked while it executes the operation', async () => {
				const csv = join(fixtureParent, 'job.csv');
				await writeFile(csv, 'id,name\nthree,job\n');
				const { job_id } = await operation(ctx, {
					operation: 'csv_file_load',
					action: 'insert',
					table: 'SchemaOnly',
					file_path: csv,
				});
				const deadline = Date.now() + 60_000;
				let job: any;
				let probe: ThreadProbe | undefined;
				while (Date.now() < deadline) {
					[job] = await operation(ctx, { operation: 'get_job', id: job_id });
					probe = (await readProbes()).find(({ atOperation }) => atOperation);
					if (job.status === 'ERROR' || (job.status === 'COMPLETE' && probe)) break;
					await sleep(100);
				}
				strictEqual(job.status, 'COMPLETE', JSON.stringify(job));
				ok(probe, 'the job thread left no probe');
				deepStrictEqual(probe.atOperation, expected);
			});

			if (threads > 0) {
				test('a restarted worker, and the main thread that reloaded components, are locked', async () => {
					const previous = (await readProbes())
						.filter(({ isMainThread, job }) => !isMainThread && !job)
						.map(({ threadId }) => threadId);
					await operation(ctx, { operation: 'restart_service', service: 'http_workers' });
					const deadline = Date.now() + 60_000;
					// The old worker may serve until the new one is ready, so only after its exit does an answer mean that.
					const oldWorkersExited = async () => {
						const info = await operation(ctx, { operation: 'system_information', attributes: ['threads'] });
						return !info.threads.some(({ threadId }) => previous.includes(threadId));
					};
					const serves = () =>
						fetch(`${ctx.harper.httpURL}/SchemaOnly/one`, { headers: { Authorization: authHeader(ctx) } }).then(
							(response) => response.ok,
							() => false
						);
					while (!((await oldWorkersExited()) && (await serves()))) {
						ok(Date.now() < deadline, 'the restarted worker never served');
						await sleep(100);
					}
					assertLockedAsExpected(await serverThreads(threads + 1, Date.now(), previous));
				});
			}
		}
	);
}

schemaOnlySuite({ threads: 1 }, { add: SEALED, frozen: false });
schemaOnlySuite({ threads: 0 }, { add: SEALED, frozen: false });
schemaOnlySuite({ lockdown: 'seal', threads: 1 }, { add: SEALED, frozen: false });
schemaOnlySuite({ lockdown: 'freeze-after-load', threads: 1 }, { add: FROZEN, frozen: true });
schemaOnlySuite({ lockdown: 'freeze', threads: 1 }, { add: FROZEN, frozen: true });
schemaOnlySuite({ lockdown: 'ses', threads: 1 }, { add: SEALED, frozen: true });
schemaOnlySuite({ lockdown: 'none', threads: 1 }, { add: UNLOCKED, frozen: false });
