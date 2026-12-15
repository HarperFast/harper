/**
 * harper-pro#1426 item 1: a message a node really lost is returned by every peer that holds it during own-origin
 * recovery (replication/DESIGN.md note 39). The node applies the first return under a fresh key, so the log tie at
 * the returned key cannot find it, and every later return must still be skipped.
 *
 * A publishes on one topic while B and C hold the messages. The power loss is forced as in
 * `powerLossOwnOriginRecovery.test.mjs`: A is killed with no flush since a snapshot of its own log (`local`), and the
 * snapshot is restored. The sync-failure marker makes the next start recover. Each node runs two workers, so A
 * usually receives B's and C's returns on different threads. A's own log is the oracle: every message must be logged
 * there once. Without the fix, a second return is tied only when its message is the topic's row at that moment, so
 * most of them are logged twice.
 */
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { cp, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
const TOPIC = 'lost';
const LOST = 6;
const WAIT_MS = 120_000;
const SYNC_FAILURE_MARKER = 'own-origin-recovery-log-sync-failed';

const dataDbDir = (node) => join(node.dataRootDir, 'database', DB);
const ownLogDir = (node) => join(dataDbDir(node), 'transaction_logs', 'local');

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

/** Versions of TOPIC's messages in `log` on `node`, with how many times each is logged there. */
const loggedOn = (node, log, signal) => postToFixture(node, 'LoggedMessages', { peer: log, topic: TOPIC }, signal);

async function fileSizes(directory) {
	const sizes = {};
	for (const name of await readdir(directory)) sizes[name] = (await stat(join(directory, name))).size;
	return sizes;
}

async function tableFiles(node) {
	return (await readdir(dataDbDir(node)))
		.filter((name) => name.endsWith('.sst') || name.startsWith('MANIFEST-'))
		.sort();
}

/** rocksdb-js syncs the transaction logs when a memtable flush begins. */
async function flushesStarted(node) {
	let count = 0;
	for (const name of await readdir(dataDbDir(node))) {
		if (name !== 'LOG' && !name.startsWith('LOG.old')) continue;
		const text = await readFile(join(dataDbDir(node), name), 'utf8');
		count += text.split('"event": "flush_started"').length - 1;
	}
	return count;
}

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

suite('a message lost from its origin is applied once however many peers return it', { timeout: 900_000 }, (ctx) => {
	const contexts = [];
	let A;
	let B;
	let C;
	let snapshotDir;
	let lostVersions;

	before(async () => {
		if ((process.env.HARPER_STORAGE_ENGINE ?? 'rocksdb') !== 'rocksdb') return;
		const hostnames = await Promise.all([0, 1, 2].map(() => getNextAvailableLoopbackAddress()));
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
		[A, B, C] = contexts.map((c) => c.harper);
		await connectMesh([A, B, C]);
	});

	after(async () => {
		for (const c of contexts) {
			await stopNodeProcess(c.harper).catch(() => {});
			await teardownHarper(c).catch((error) => console.error(`teardown of ${c.harper.hostname} failed:`, error));
		}
		if (snapshotDir) await rm(snapshotDir, { recursive: true, force: true });
	});

	test('A loses messages from its own log that B and C both hold', async (t) => {
		if (!A) return t.skip('RocksDB only: LMDB syncs its commits');
		let previous;
		await waitForCondition(
			async () => {
				await delay(1000);
				const current = JSON.stringify(await fileSizes(ownLogDir(A)));
				const settled = current === previous;
				previous = current;
				return settled;
			},
			{ timeoutMs: 60_000, description: `A's own transaction log to stop growing` }
		);
		snapshotDir = await mkdtemp(join(tmpdir(), 'harper-lost-message-snapshot-'));
		await cp(ownLogDir(A), join(snapshotDir, 'local'), { recursive: true });
		const baselineTables = await tableFiles(A);
		const baselineFlushes = await flushesStarted(A);

		for (let n = 0; n < LOST; n++) await postToFixture(A, 'Publish', { topic: TOPIC, n });
		const onA = await loggedOn(A, 'local');
		assert.strictEqual(Object.keys(onA).length, LOST, `A logged ${JSON.stringify(onA)}`);
		const versions = Object.keys(onA)
			.map(Number)
			.sort((a, b) => a - b);
		for (const peer of [B, C]) {
			let held;
			await waitForCondition(
				async (signal) => {
					held = await loggedOn(peer, A.hostname, signal);
					return versions.every((version) => held[version] === 1);
				},
				{ timeoutMs: WAIT_MS, description: () => `${peer.hostname} to hold A's messages, has ${JSON.stringify(held)}` }
			);
		}

		const pid = await readNodePid(A);
		process.kill(pid, 'SIGKILL');
		await waitForProcessGone(pid);
		assert.deepStrictEqual(
			await tableFiles(A),
			baselineTables,
			'no flush or compaction wrote table files after the snapshot'
		);
		assert.strictEqual(await flushesStarted(A), baselineFlushes, 'no memtable flush started (and synced the logs)');
		// peers return the messages as soon as A starts, so the loss is checked on disk
		const logsAtKill = await fileSizes(ownLogDir(A));
		const snapshotLogs = await fileSizes(join(snapshotDir, 'local'));
		assert.ok(
			Object.keys(logsAtKill).some((name) => name.endsWith('.txnlog') && logsAtKill[name] !== snapshotLogs[name]),
			`the messages are in A's own log after the snapshot: ${JSON.stringify({ snapshotLogs, logsAtKill })}`
		);
		await rm(ownLogDir(A), { recursive: true, force: true });
		await cp(join(snapshotDir, 'local'), ownLogDir(A), { recursive: true });
		// a start that cannot vouch for its own log asks its peers for its writes back
		await writeFile(join(A.dataRootDir, SYNC_FAILURE_MARKER), 'recoveredMessageRedelivery');
		const since = Date.now();
		await startNode(ctx.name, { hostname: A.hostname, dataRootDir: A.dataRootDir }).then((restarted) => {
			contexts[0] = restarted;
			A = restarted.harper;
		});
		await waitForMesh([A, B, C]);

		let epoch;
		await waitForCondition(
			async (signal) => {
				epoch = await postToFixture(A, 'OwnOriginEpoch', {}, signal);
				return epoch.before > since && epoch.finished === true;
			},
			{
				timeoutMs: WAIT_MS,
				description: () => `A's own-origin recovery to finish, last ${JSON.stringify(epoch)}`,
			}
		);
		assert.deepStrictEqual(
			[...epoch.requiredPeers].sort(),
			[B.hostname, C.hostname].sort(),
			'both peers had to return the messages'
		);
		lostVersions = versions;
	});

	test("A's own log holds each lost message once after both peers returned it", async (t) => {
		if (!A) return t.skip('RocksDB only');
		assert.ok(lostVersions, 'runs only after the loss was simulated');
		// a return skipped while another held the message's claim is asked again on the retry backoff
		await delay(10_000);
		const onA = await loggedOn(A, 'local');
		t.diagnostic(`A's own log: ${JSON.stringify(onA)}`);
		for (const peer of [B, C])
			t.diagnostic(`${peer.hostname}'s log of A: ${JSON.stringify(await loggedOn(peer, A.hostname))}`);
		assert.deepStrictEqual(
			lostVersions.filter((version) => onA[version] !== 1).map((version) => [version, onA[version] ?? 0]),
			[],
			'lost message versions A logged other than once, with the count'
		);
	});
});
