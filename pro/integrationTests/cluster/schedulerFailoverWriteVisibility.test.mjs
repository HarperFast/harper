/**
 * HarperFast/harper#1846: once the node running a scheduled writer dies and the survivor takes the job over,
 * the survivor's own rows must be in its plain collection scan as well as its indexed query, each with its
 * `@createdTime`.
 */
import { suite, test, before, after } from 'node:test';
import { ok, deepEqual } from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import { startHarper, killHarper, getNextAvailableLoopbackAddress, targz } from '@harperfast/integration-testing';
import { join } from 'node:path';
import { sendOperation, stopAndTeardownNodes, waitForCondition } from './clusterShared.mjs';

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

const ROUNDS =
	Number(process.env.SCHEDULER_FAILOVER_VISIBILITY_ROUNDS) || (process.env.HARPER_RUN_STRESS_TESTS === '1' ? 8 : 1);
const OBSERVE_MS = 45_000;
const POLL_MS = 1_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MIN_SURVIVOR_ROWS = 10;

function nodeStartOptions(hostname) {
	return {
		config: {
			analytics: { aggregatePeriod: -1 },
			logging: { colors: false, stdStreams: true, console: true },
			replication: { securePort: hostname + ':9933' },
		},
		env: {
			// the survivor takes the job over within seconds rather than minutes
			HARPER_SCHEDULER_HEARTBEAT_INTERVAL_MS: '1000',
			HARPER_SCHEDULER_STALE_THRESHOLD_MS: '4000',
			HARPER_SCHEDULER_FAILOVER_WATCHER_INTERVAL_MS: '1000',
		},
	};
}

function requestSignal(signal) {
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function getJson(url, signal) {
	const response = await fetch(url, { headers: { accept: 'application/json' }, signal: requestSignal(signal) });
	if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`);
	return response.json();
}

async function waitForMesh(nodes) {
	await waitForCondition(
		async (signal) => {
			// a node still coming up can refuse cluster_status; keep polling until the deadline
			const statuses = await Promise.all(
				nodes.map((n) => sendOperation(n, { operation: 'cluster_status' }, { signal }))
			).catch(() => undefined);
			return statuses?.every(
				(s) =>
					s.connections.length === nodes.length - 1 &&
					s.connections.every(
						(c) => c.database_sockets.length > 0 && c.database_sockets.every((sock) => sock.connected)
					)
			);
		},
		{ timeoutMs: 60_000, description: () => 'the cluster to connect' }
	);
}

function createdAt(row) {
	return Date.parse(row.firedAt);
}

/**
 * The job keeps writing between the two requests, so the indexed query goes first: only the later scan is
 * bound to hold every row the earlier query returned.
 */
async function probe(node, name) {
	const indexed = await getJson(`${node.httpURL}/FailoverTick/?node=${encodeURIComponent(name)}`);
	const scan = await getJson(`${node.httpURL}/FailoverTick/`);
	const scanIds = new Set(scan.map((r) => r.id));
	return {
		scanCount: scan.length,
		scanOwnCount: scan.filter((r) => r.node === name).length,
		indexedCount: indexed.length,
		inIndexOnly: indexed.filter((r) => !scanIds.has(r.id)).map((r) => r.id),
		indexedWithoutCreatedTime: indexed.filter((r) => !Number.isFinite(createdAt(r))).map((r) => r.id),
		scanWithoutCreatedTime: scan.filter((r) => !Number.isFinite(createdAt(r))).map((r) => r.id),
	};
}

function diverges(result) {
	return (
		result.inIndexOnly.length > 0 ||
		result.indexedWithoutCreatedTime.length > 0 ||
		result.scanWithoutCreatedTime.length > 0 ||
		result.scanOwnCount < result.indexedCount
	);
}

async function findLeaderIndex(nodes, signal) {
	let newest;
	for (const node of nodes) {
		for (const row of await getJson(`${node.httpURL}/FailoverTick/`, signal)) {
			const time = createdAt(row);
			if (Number.isFinite(time) && !(newest && createdAt(newest) >= time)) newest = row;
		}
	}
	if (!newest || !(Date.now() - createdAt(newest) <= 3000)) return undefined;
	const index = nodes.findIndex((n) => n.writerName === newest.node);
	return index >= 0 ? index : undefined;
}

suite('scheduler failover: survivor write visibility (#1846)', { timeout: 30 * 60_000 }, (ctx) => {
	before(async () => {
		const hostnames = await Promise.all([getNextAvailableLoopbackAddress(), getNextAvailableLoopbackAddress()]);
		ctx.nodes = [];
		const started = await Promise.allSettled(
			hostnames.map(async (hostname, i) => {
				const nodeCtx = { name: ctx.name, harper: { hostname } };
				ctx.nodes[i] = nodeCtx.harper;
				try {
					await startHarper(nodeCtx, nodeStartOptions(hostname));
				} finally {
					ctx.nodes[i] = nodeCtx.harper ?? ctx.nodes[i];
				}
			})
		);
		const failed = started.find((result) => result.status === 'rejected');
		if (failed) throw failed.reason;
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
		// a peer's workers serve the old component set, or refuse connections, until their restart finishes
		await waitForCondition(
			async (signal) => {
				for (const node of ctx.nodes) {
					const body = await getJson(`${node.httpURL}/WhoAmI`, signal).catch(() => undefined);
					if (typeof body?.hostname !== 'string') return false;
					node.writerName = body.hostname;
					// a table that arrived by replication answers 503 INDEX_REBUILDING until its index is built
					const indexed = await getJson(
						`${node.httpURL}/FailoverTick/?node=${encodeURIComponent(body.hostname)}`,
						signal
					).catch(() => undefined);
					if (!indexed) return false;
				}
				return true;
			},
			{ timeoutMs: 60_000, description: () => 'the component and its index to load on both nodes' }
		);
	});

	after(async () => {
		if (ctx.nodes) await stopAndTeardownNodes(ctx.nodes);
	});

	test('the survivor sees its own writes through the scan and the index alike', async () => {
		for (let round = 1; round <= ROUNDS; round++) {
			let leaderIndex;
			await waitForCondition(
				async (signal) => (leaderIndex = await findLeaderIndex(ctx.nodes, signal).catch(() => undefined)) !== undefined,
				{
					timeoutMs: 120_000,
					description: () => `round ${round}: a leader writing fresh rows`,
				}
			);
			const leader = ctx.nodes[leaderIndex];
			const survivor = ctx.nodes[1 - leaderIndex];
			const start = await probe(survivor, survivor.writerName);
			console.log(`[#1846] round ${round}: killing ${leader.writerName}; survivor ${survivor.writerName}`);
			await killHarper({ harper: leader }, { graceMs: 0 });

			const divergences = [];
			const deadline = Date.now() + OBSERVE_MS;
			let last = start;
			while (Date.now() < deadline) {
				await delay(POLL_MS);
				last = await probe(survivor, survivor.writerName);
				if (diverges(last)) {
					divergences.push({ at: new Date().toISOString(), ...last });
					console.log(`[#1846] round ${round} DIVERGENCE`, JSON.stringify(last));
				}
			}
			console.log(`[#1846] round ${round}: end of window`, JSON.stringify(last));
			deepEqual(divergences, [], `round ${round}: the survivor answered the scan and the indexed query differently`);
			ok(
				last.indexedCount - start.indexedCount >= MIN_SURVIVOR_ROWS,
				`round ${round}: the survivor took the job over (${start.indexedCount} -> ${last.indexedCount} own rows)`
			);

			if (round < ROUNDS) {
				const restarted = { name: ctx.name, harper: leader };
				try {
					await startHarper(restarted, nodeStartOptions(leader.hostname));
				} finally {
					// a partly started node still needs teardown
					ctx.nodes[leaderIndex] = restarted.harper ?? leader;
				}
				restarted.harper.writerName = leader.writerName;
				await waitForMesh(ctx.nodes);
			}
		}
	});
});
