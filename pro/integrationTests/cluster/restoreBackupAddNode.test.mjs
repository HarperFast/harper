/**
 * The documented recovery flow: restore a database online on a standalone node, then add a fresh peer without
 * restarting. A restore closes the database on every thread and reloads it under new stores; replication must not
 * keep serving the subscription bound to the closed ones, or every socket for the database closes 1011 with
 * "Database not open" and nothing replicates until a restart. A failed restore (the backup fails verification after
 * the close) reloads the unmodified files, which leaves the same closed subscription behind.
 *
 * Each suite: node A creates `restored.Items` with blob-backed rows, backs it up, writes past the backup, restores
 * (or fails to), and node B joins with `add_node isLeader:true`. Rows and blob hashes must reach B, writes and live
 * SSE events must flow both ways, A must still be the same process, and neither log may report "Database not open".
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, equal, match, ok } from 'node:assert';
import { closeSync, existsSync, openSync, readdirSync, writeSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { startHarper, getNextAvailableLoopbackAddress, targz } from '@harperfast/integration-testing';
import {
	fetchWithRetry,
	logMark,
	postOperation,
	readLogSince,
	readNodePid,
	sendOperation,
	stopAndTeardownNodes,
	waitForCondition,
} from './clusterShared.mjs';

process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT = join(
	import.meta.dirname ?? new URL('.', import.meta.url).pathname,
	'..',
	'..',
	'..',
	'dist',
	'pro',
	'bin',
	'harper.js'
);

const DATABASE = 'restored';
const PROJECT = 'restore-add-node';
const FIXTURE_PATH = join(import.meta.dirname ?? new URL('.', import.meta.url).pathname, 'fixture-restore-add-node');
const JOB_TIMEOUT_MS = 120_000;
const skipSuite = process.env.HARPER_RUNTIME === 'bun' || process.platform === 'win32';

const config = (hostname) => ({
	config: {
		analytics: { aggregatePeriod: -1 },
		logging: { colors: false, stdStreams: false, console: true },
		replication: { port: hostname + ':9933', securePort: null, databases: [DATABASE] },
	},
	env: { HARPER_NO_FLUSH_ON_EXIT: true },
});

function authorization(node) {
	return 'Basic ' + Buffer.from(`${node.admin.username}:${node.admin.password}`).toString('base64');
}

async function fixture(node, body, signal) {
	const response = await fetch(`${node.httpURL}/RestoreAddNode/`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Authorization': authorization(node) },
		body: JSON.stringify(body),
		signal: signal ?? AbortSignal.timeout(30_000),
	});
	const text = await response.text();
	equal(response.status, 200, `${body.action} on ${node.hostname}: ${text}`);
	return JSON.parse(text);
}

async function deployFixture(node) {
	await sendOperation(node, {
		operation: 'deploy_component',
		project: PROJECT,
		payload: await targz(FIXTURE_PATH),
		replicated: false,
		restart: true,
	});
	await waitForCondition(
		async (signal) => {
			const response = await fetchWithRetry(`${node.httpURL}/RestoreAddNode/`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'Authorization': authorization(node) },
				body: JSON.stringify({ action: 'snapshot' }),
				retries: 0,
				signal,
			}).catch(() => null);
			return response?.status === 200;
		},
		{ timeoutMs: 60_000, description: `the fixture route on ${node.hostname}` }
	);
}

async function runJob(node, operation) {
	const started = await sendOperation(node, operation);
	const jobId = /Starting job with id ([\w-]+)/.exec(started?.message ?? '')?.[1];
	ok(jobId, `no job id in ${JSON.stringify(started)}`);
	return waitForCondition(
		async (signal) => {
			const response = await sendOperation(node, { operation: 'get_job', id: jobId }, { signal });
			const record = Array.isArray(response) ? response[0] : response;
			return record?.status === 'COMPLETE' || record?.status === 'ERROR' ? record : undefined;
		},
		{ timeoutMs: JOB_TIMEOUT_MS, description: `${operation.operation} job ${jobId}` }
	);
}

// Located by its `private/<id>` engine directory, as restore-backup-preflight does, since the backups root is an
// implementation detail; overwriting the RocksDB MANIFEST makes the backup fail verification, which runs after the
// close (dataLayer/DESIGN.md).
function corruptBackup(node, backupId) {
	for (const top of readdirSync(node.dataRootDir)) {
		const dir = join(node.dataRootDir, top, DATABASE, 'private', String(backupId));
		if (!existsSync(dir)) continue;
		const manifest = readdirSync(dir).find((file) => file.startsWith('MANIFEST-'));
		ok(manifest, `no MANIFEST-* in ${dir}`);
		const fd = openSync(join(dir, manifest), 'r+');
		try {
			writeSync(fd, Buffer.alloc(64, 0x5a), 0, 64, 0);
		} finally {
			closeSync(fd);
		}
		return;
	}
	throw new Error(`no backup repository for ${DATABASE}#${backupId} under ${node.dataRootDir}`);
}

async function tableExists(node, table, signal) {
	const { status, body } = await postOperation(
		node,
		{ operation: 'describe_table', database: DATABASE, table },
		{ signal: signal ?? AbortSignal.timeout(30_000) }
	);
	if (status === 200) return true;
	equal(status, 404, `describe_table ${table} on ${node.hostname}: ${JSON.stringify(body)}`);
	return false;
}

function openEvents(node) {
	const url = new URL(node.httpURL);
	const events = [];
	let buffered = '';
	const request = httpRequest(
		{
			hostname: url.hostname,
			port: url.port,
			method: 'GET',
			path: '/RestoreAddNodeEvents/',
			headers: { Accept: 'text/event-stream', Authorization: authorization(node) },
		},
		(response) => {
			response.setEncoding('utf8');
			response.on('data', (chunk) => {
				buffered += chunk;
				let end;
				while ((end = buffered.indexOf('\n\n')) !== -1) {
					const data = buffered
						.slice(0, end)
						.split('\n')
						.filter((line) => line.startsWith('data:'))
						.map((line) => line.slice(5).trim())
						.join('');
					buffered = buffered.slice(end + 2);
					if (data) events.push(JSON.parse(data));
				}
			});
		}
	);
	request.on('error', () => {});
	request.end();
	return {
		ids: () => new Set(events.map((event) => event.id ?? event.value?.id)),
		close: () => request.destroy(),
	};
}

// SSE headers flush with the first event, so a subscriber proves it is attached by seeing a local write.
function waitForAttachment(node, events) {
	let attempt = 0;
	return waitForCondition(
		async (signal) => {
			await fixture(node, { action: 'put', id: 'probe', value: String(attempt++) }, signal);
			return events.ids().has('probe');
		},
		{ timeoutMs: 30_000, description: `the SSE subscriber on ${node.hostname} to attach` }
	);
}

function waitForRecord(node, id, expected) {
	return waitForCondition(
		async (signal) => {
			const record = (await fixture(node, { action: 'snapshot' }, signal))[id];
			return record?.sha256 === expected.sha256 && record?.value === expected.value ? record : undefined;
		},
		{ timeoutMs: 90_000, description: `${id} to replicate to ${node.hostname}` }
	);
}

for (const failedRestore of [false, true]) {
	suite(
		`add_node after ${failedRestore ? 'a failed' : 'an'} online restore, without a restart`,
		{ skip: skipSuite, timeout: 600_000 },
		(ctx) => {
			const subscriptions = [];
			let pidBeforeRestore;
			let expectedOnA;

			before(async () => {
				const [hostnameA, hostnameB] = await Promise.all([
					getNextAvailableLoopbackAddress(),
					getNextAvailableLoopbackAddress(),
				]);
				const nodeA = { name: ctx.name, harper: { hostname: hostnameA } };
				const nodeB = { name: ctx.name, harper: { hostname: hostnameB } };
				const starts = await Promise.allSettled([
					startHarper(nodeA, config(hostnameA)),
					startHarper(nodeB, config(hostnameB)),
				]);
				ctx.nodeA = nodeA.harper;
				ctx.nodeB = nodeB.harper;
				const startErrors = starts.filter((result) => result.status === 'rejected').map((result) => result.reason);
				if (startErrors.length) throw new AggregateError(startErrors, 'Failed to start the nodes');
				await Promise.all([deployFixture(ctx.nodeA), deployFixture(ctx.nodeB)]);

				const { nodeA: a, nodeB: b } = ctx;
				// Declared up front on A, so no write redeclares the table and leaks a handle the restore must close. B
				// declares the database too: a peer's database connection can add tables to it but not create it.
				const items = {
					operation: 'create_table',
					database: DATABASE,
					table: 'Items',
					primary_key: 'id',
					attributes: [{ name: 'id', is_primary_key: true }, { name: 'value' }, { name: 'data' }],
				};
				await sendOperation(a, items);
				await sendOperation(b, items);
				await fixture(a, { action: 'put', id: 'base-1', value: 'backed up', blob: 'first ' });
				await fixture(a, { action: 'put', id: 'base-2', value: 'backed up', blob: 'second ' });
				await fixture(a, { action: 'put', id: 'base-3', value: 'backed up' });
				const backup = await runJob(a, { operation: 'create_backup', database: DATABASE });
				equal(backup.status, 'COMPLETE', `create_backup: ${JSON.stringify(backup)}`);
				const backupId = backup.result?.backup_id ?? backup.message?.backup_id;
				ok(Number.isInteger(backupId), `no backup_id in ${JSON.stringify(backup)}`);
				const backedUp = await fixture(a, { action: 'snapshot' });

				await sendOperation(a, {
					operation: 'create_table',
					database: DATABASE,
					table: 'Later',
					primary_key: 'id',
					attributes: [{ name: 'id', is_primary_key: true }],
				});
				await sendOperation(a, { operation: 'insert', database: DATABASE, table: 'Later', records: [{ id: 1 }] });
				await fixture(a, { action: 'put', id: 'post-backup', value: 'after the backup', blob: 'later ' });
				const beforeRestore = await fixture(a, { action: 'snapshot' });

				pidBeforeRestore = await readNodePid(a);
				if (failedRestore) corruptBackup(a, backupId);
				const restore = await runJob(a, { operation: 'restore_backup', database: DATABASE, backup_id: backupId });
				if (failedRestore) {
					equal(restore.status, 'ERROR', `the corrupt backup must not restore: ${JSON.stringify(restore)}`);
					match(String(restore.message), /failed verification, so this restore did not modify/);
					expectedOnA = beforeRestore;
				} else {
					equal(restore.status, 'COMPLETE', `restore_backup: ${JSON.stringify(restore)}`);
					expectedOnA = backedUp;
				}
				deepStrictEqual(await fixture(a, { action: 'snapshot' }), expectedOnA);
				equal(await tableExists(a, 'Later'), failedRestore, 'Later exists exactly when the restore failed');
			});

			after(async () => {
				for (const subscription of subscriptions) subscription.close();
				await stopAndTeardownNodes([ctx.nodeA, ctx.nodeB]);
			});

			test('a fresh peer replicates the database both ways', async () => {
				const { nodeA: a, nodeB: b } = ctx;
				const marks = [await logMark(a), await logMark(b)];

				await sendOperation(b, {
					operation: 'add_node',
					hostname: a.hostname,
					rejectUnauthorized: false,
					isLeader: true,
					authorization: a.admin,
				});
				for (const [id, record] of Object.entries(expectedOnA)) await waitForRecord(b, id, record);
				if (failedRestore)
					await waitForCondition((signal) => tableExists(b, 'Later', signal), {
						timeoutMs: 60_000,
						description: 'Later on B',
					});
				else equal(await tableExists(b, 'Later'), false, 'the table the restore removed never reaches B');

				const eventsOnA = openEvents(a);
				const eventsOnB = openEvents(b);
				subscriptions.push(eventsOnA, eventsOnB);
				await waitForAttachment(a, eventsOnA);
				await waitForAttachment(b, eventsOnB);

				await fixture(b, { action: 'put', id: 'from-b', value: 'written on B', blob: 'peer ' });
				const fromB = (await fixture(b, { action: 'snapshot' }))['from-b'];
				ok(fromB.sha256, 'premise: the row written on B carries a blob');
				await waitForRecord(a, 'from-b', fromB);
				await fixture(a, { action: 'put', id: 'from-a', value: 'written on A', blob: 'restored ' });
				await waitForRecord(b, 'from-a', (await fixture(a, { action: 'snapshot' }))['from-a']);

				await waitForCondition(() => eventsOnA.ids().has('from-b'), {
					timeoutMs: 30_000,
					description: "A's subscriber to see B's write",
				});
				await waitForCondition(() => eventsOnB.ids().has('from-a'), {
					timeoutMs: 30_000,
					description: "B's subscriber to see A's write",
				});

				equal(await readNodePid(a), pidBeforeRestore, 'A was never restarted');
				for (const [index, node] of [a, b].entries()) {
					const log = await readLogSince(node, marks[index]);
					ok(!log.includes('Database not open'), `${node.hostname} logged "Database not open"`);
				}
			});
		}
	);
}
