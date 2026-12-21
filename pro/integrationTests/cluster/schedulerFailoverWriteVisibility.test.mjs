/**
 * Post-failover write visibility on the survivor of a 2-node cluster (HarperFast/harper#1846).
 *
 * The report: after the node running a scheduled writer dies, the survivor takes the job over and its own
 * fresh rows show up in an indexed REST query without their `@createdTime`, while a plain collection scan
 * stays frozen at the pre-failure contents. This boots the reported shape — two replicated nodes, a 1s
 * interval job inserting `{ id, node }` into a table with an indexed `node` and a `Date @createdTime` — kills
 * the node running the job, and polls the survivor's two REST plans side by side for the whole failover
 * window. Every row the indexed query returns must also be in the plain scan, and every row must carry its
 * created time. Each further round restarts the dead node and kills the current leader again; the stress tier
 * runs eight, which at the reported ~1-in-5 rate should hit it at least once (20 rounds on aa6ad09b1 did not).
 */
import { suite, test, before, after } from 'node:test';
import { ok, deepEqual } from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import {
	startHarper,
	teardownHarper,
	killHarper,
	getNextAvailableLoopbackAddress,
	targz,
} from '@harperfast/integration-testing';
import { join } from 'node:path';
import { sendOperation, fetchWithRetry, waitForCondition } from './clusterShared.mjs';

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

// one round on every PR; the stress tier runs enough rounds to clear the reported ~1-in-5 rate
const ROUNDS =
	Number(process.env.SCHEDULER_FAILOVER_VISIBILITY_ROUNDS) || (process.env.HARPER_RUN_STRESS_TESTS === '1' ? 8 : 1);
// the window the report watched the survivor for, after the kill
const OBSERVE_MS = 45_000;
const POLL_MS = 1_000;
// survivor writes required inside the window before the round counts as exercised
const MIN_SURVIVOR_ROWS = 10;

function nodeStartOptions(hostname) {
	return {
		config: {
			analytics: { aggregatePeriod: -1 },
			logging: { colors: false, stdStreams: true, console: true },
			replication: { securePort: hostname + ':9933' },
		},
		env: {
			// shortened so the survivor takes the job over within seconds rather than minutes
			HARPER_SCHEDULER_HEARTBEAT_INTERVAL_MS: '1000',
			HARPER_SCHEDULER_STALE_THRESHOLD_MS: '4000',
			HARPER_SCHEDULER_FAILOVER_WATCHER_INTERVAL_MS: '1000',
		},
	};
}

async function getJson(url) {
	const response = await fetchWithRetry(url, { retries: 5, headers: { accept: 'application/json' } });
	if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`);
	return response.json();
}

async function waitForMesh(nodes) {
	await waitForCondition(
		async () => {
			const statuses = await Promise.all(nodes.map((n) => sendOperation(n, { operation: 'cluster_status' })));
			return statuses.every(
				(s) =>
					s.connections.length === nodes.length - 1 &&
					s.connections.every((c) => c.database_sockets.every((sock) => sock.connected))
			);
		},
		{ timeoutMs: 60_000, description: () => 'the cluster to connect' }
	);
}

/**
 * Reads the survivor's two REST plans back to back and reports how they disagree about `name`'s rows. The
 * indexed query goes first: the job keeps writing between the two requests, so only the later scan is bound
 * to hold every row the earlier query returned.
 */
async function probe(node, name) {
	const indexed = await getJson(`${node.httpURL}/FailoverTick/?node=${encodeURIComponent(name)}`);
	const scan = await getJson(`${node.httpURL}/FailoverTick/`);
	const scanIds = new Set(scan.map((r) => r.id));
	const scanOwn = scan.filter((r) => r.node === name);
	return {
		scanCount: scan.length,
		scanOwnCount: scanOwn.length,
		indexedCount: indexed.length,
		inIndexOnly: indexed.filter((r) => !scanIds.has(r.id)).map((r) => r.id),
		indexedWithoutCreatedTime: indexed.filter((r) => r.firedAt == null).map((r) => r.id),
		scanWithoutCreatedTime: scan.filter((r) => r.firedAt == null).map((r) => r.id),
	};
}

suite('scheduler failover: survivor write visibility (#1846)', { timeout: 30 * 60_000 }, (ctx) => {
	before(async () => {
		const hostnames = await Promise.all([getNextAvailableLoopbackAddress(), getNextAvailableLoopbackAddress()]);
		ctx.nodes = await Promise.all(
			hostnames.map(async (hostname) => {
				const nodeCtx = { name: ctx.name, harper: { hostname } };
				await startHarper(nodeCtx, nodeStartOptions(hostname));
				return nodeCtx.harper;
			})
		);
		await sendOperation(ctx.nodes[1], {
			operation: 'add_node',
			hostname: ctx.nodes[0].hostname,
			rejectUnauthorized: false,
			authorization: ctx.nodes[1].admin,
		});
		await waitForMesh(ctx.nodes);
		const payload = await targz(join(import.meta.dirname, 'fixture-scheduler-failover-visibility'));
		await sendOperation(ctx.nodes[0], {
			operation: 'deploy_component',
			project: 'failover-visibility',
			payload,
			replicated: true,
			restart: true,
		});
		await waitForCondition(
			async () => {
				for (const node of ctx.nodes) {
					node.writerName = (await getJson(`${node.httpURL}/WhoAmI`)).hostname;
				}
				return true;
			},
			{ timeoutMs: 60_000, description: () => 'the component to load on both nodes' }
		);
	});

	after(async () => {
		if (!ctx.nodes) return;
		await Promise.all(ctx.nodes.map((n) => teardownHarper({ harper: n }).catch(() => null)));
	});

	test('the survivor sees its own writes through the scan and the index alike', async () => {
		const divergences = [];
		for (let round = 1; round <= ROUNDS; round++) {
			// the leader is whichever node is writing rows now
			let leaderIndex = -1;
			await waitForCondition(
				async () => {
					const rows = await getJson(`${ctx.nodes[0].httpURL}/FailoverTick/`);
					const newest = rows.reduce((a, b) => (new Date(a.firedAt) > new Date(b.firedAt) ? a : b), rows[0]);
					if (!newest || Date.now() - new Date(newest.firedAt).getTime() > 3000) return false;
					leaderIndex = ctx.nodes.findIndex((n) => n.writerName === newest.node);
					return leaderIndex >= 0;
				},
				{ timeoutMs: 120_000, description: () => `round ${round}: a leader writing fresh rows` }
			);
			const survivorIndex = 1 - leaderIndex;
			const leader = ctx.nodes[leaderIndex];
			const survivor = ctx.nodes[survivorIndex];
			const before = await probe(survivor, survivor.writerName);
			console.log(`[#1846] round ${round}: killing ${leader.writerName}; survivor ${survivor.writerName}`, before);
			await killHarper({ harper: leader }, { graceMs: 0 });

			const deadline = Date.now() + OBSERVE_MS;
			let last;
			while (Date.now() < deadline) {
				await delay(POLL_MS);
				last = await probe(survivor, survivor.writerName);
				if (
					last.inIndexOnly.length ||
					last.indexedWithoutCreatedTime.length ||
					last.scanWithoutCreatedTime.length ||
					last.scanOwnCount < last.indexedCount
				) {
					divergences.push({ round, at: new Date().toISOString(), ...last });
					console.log(`[#1846] round ${round} DIVERGENCE`, JSON.stringify(last));
				}
			}
			console.log(`[#1846] round ${round}: end of window`, JSON.stringify(last));
			ok(
				last.indexedCount - before.indexedCount >= MIN_SURVIVOR_ROWS,
				`round ${round}: the survivor took the job over (${before.indexedCount} -> ${last.indexedCount} own rows)`
			);

			// bring the dead node back so the next round can kill whichever node leads then
			ctx.nodes[leaderIndex] = (
				await startHarper({ name: ctx.name, harper: leader }, nodeStartOptions(leader.hostname))
			).harper;
			ctx.nodes[leaderIndex].writerName = leader.writerName;
			await waitForMesh(ctx.nodes);
		}
		deepEqual(divergences, [], 'the survivor answered the scan and the indexed query differently');
	});
});
