/**
 * harper#5088 case 2: own-origin recovery returns this node's messages that it still holds, and a message that
 * carries a blob must be tied by the own log like any other, rather than applied again under a fresh key.
 */
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { cp, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { startHarper, teardownHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import { readNodePid, stopNodeProcess, waitForCondition } from './clusterShared.mjs';
import { connectMesh, waitForMesh } from './recordLockShared.mjs';

process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT = resolve(
	import.meta.dirname,
	'..',
	'..',
	'..',
	'dist',
	'pro',
	'bin',
	'harper.js'
);

const FIXTURE = resolve(import.meta.dirname, 'fixture-replicated-messages');
const DB = 'data';
const TOPIC = 'with-blob';
const PUBLISHES = [[0], [1], [2, 3], [4]];
const WAIT_MS = 120_000;
const SYNC_FAILURE_MARKER = 'own-origin-recovery-log-sync-failed';

function optionsFor(hostname) {
	return {
		config: {
			analytics: { aggregatePeriod: -1 },
			logging: { colors: false, stdStreams: true, console: true, level: 'warn' },
			threads: { count: 2 },
			replication: { securePort: hostname + ':9933', databases: [DB, 'system'], pingInterval: 1000, pingTimeout: 3000 },
		},
		env: { HARPER_NO_FLUSH_ON_EXIT: true },
	};
}

async function startNode(suiteName, harper) {
	const ctx = { name: suiteName, harper };
	await startHarper(ctx, optionsFor(harper.hostname));
	return ctx;
}

async function postToFixture(node, resource, body, signal) {
	const response = await fetch(`${node.httpURL}/${resource}`, {
		method: 'POST',
		signal: signal ?? AbortSignal.timeout(10_000),
		headers: {
			'Content-Type': 'application/json',
			'Authorization': 'Basic ' + Buffer.from(`${node.admin.username}:${node.admin.password}`).toString('base64'),
		},
		body: JSON.stringify(body),
	});
	if (!response.ok) throw new Error(`${resource} on ${node.hostname}: ${response.status} ${await response.text()}`);
	return response.json();
}

const loggedOn = (node, log, signal) => postToFixture(node, 'LoggedMessages', { peer: log, topic: TOPIC }, signal);

async function waitForProcessGone(pid) {
	await waitForCondition(
		() => {
			try {
				process.kill(pid, 0);
				return false;
			} catch {
				return true;
			}
		},
		{ timeoutMs: 30_000, pollMs: 100, description: `process ${pid} to exit` }
	);
}

suite('a returned own message that carries a blob is tied by the own log', { timeout: 600_000 }, (ctx) => {
	const contexts = [];
	let A;
	let B;
	let held;

	before(async () => {
		if ((process.env.HARPER_STORAGE_ENGINE ?? 'rocksdb') !== 'rocksdb') return;
		const hostnames = await Promise.all([0, 1].map(() => getNextAvailableLoopbackAddress()));
		const roots = await Promise.all(hostnames.map(() => mkdtemp(join(tmpdir(), 'harper-integration-test-'))));
		await Promise.all(
			roots.map((root) => cp(FIXTURE, join(root, 'components', basename(FIXTURE)), { recursive: true }))
		);
		const started = await Promise.allSettled(
			hostnames.map((hostname, i) => startNode(ctx.name, { hostname, dataRootDir: roots[i] }))
		);
		for (const result of started) if (result.status === 'fulfilled') contexts.push(result.value);
		const failed = started.find((result) => result.status === 'rejected');
		if (failed) throw failed.reason;
		[A, B] = contexts.map((c) => c.harper);
		await connectMesh([A, B]);
	});

	after(async () => {
		for (const c of contexts) {
			await stopNodeProcess(c.harper).catch(() => {});
			await teardownHarper(c).catch((error) => console.error(`teardown of ${c.harper.hostname} failed:`, error));
		}
	});

	test('A restarts into recovery while its own log still holds its blob messages', async (t) => {
		if (!A) return t.skip('RocksDB only: LMDB syncs its commits');
		for (const ns of PUBLISHES) await postToFixture(A, 'Publish', { topic: TOPIC, ns, blob: true });
		const onA = await loggedOn(A, 'local');
		assert.deepStrictEqual(
			Object.values(onA).sort(),
			PUBLISHES.map((ns) => ns.length).sort(),
			`A logged ${JSON.stringify(onA)}`
		);
		let onB;
		await waitForCondition(
			async (signal) => {
				onB = await loggedOn(B, A.hostname, signal);
				return Object.keys(onA).every((version) => onB[version] === onA[version]);
			},
			{ timeoutMs: WAIT_MS, description: () => `B to hold A's messages, has ${JSON.stringify(onB)}` }
		);

		const pid = await readNodePid(A);
		process.kill(pid, 'SIGKILL');
		await waitForProcessGone(pid);
		await writeFile(join(A.dataRootDir, SYNC_FAILURE_MARKER), 'returnedBlobMessageRedelivery');
		const since = Date.now();
		const restarted = await startNode(ctx.name, { hostname: A.hostname, dataRootDir: A.dataRootDir });
		contexts[0] = restarted;
		A = restarted.harper;
		await waitForMesh([A, B]);
		let epoch;
		await waitForCondition(
			async (signal) => {
				epoch = await postToFixture(A, 'OwnOriginEpoch', {}, signal);
				return epoch.before > since && epoch.finished === true;
			},
			{ timeoutMs: WAIT_MS, description: () => `A's own-origin recovery to finish, last ${JSON.stringify(epoch)}` }
		);
		held = onA;
	});

	test("A's own log holds each blob message once after B returned it", async (t) => {
		if (!A) return t.skip('RocksDB only');
		assert.ok(held, 'runs only after the restart');
		const onA = await loggedOn(A, 'local');
		t.diagnostic(`A's own log: ${JSON.stringify(onA)}`);
		assert.deepStrictEqual(onA, held, 'A logs each message once, as before the restart (version: count)');
	});
});
