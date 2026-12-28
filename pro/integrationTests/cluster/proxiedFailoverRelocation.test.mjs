/**
 * Under replication.failover, a peer that drops has its subscription proxied through another peer. That
 * proxied subscription is not a main-thread entry, so the stale path never moved it off a worker that stopped
 * yielding (harper#5189). Its placements are read from the subscriber's debug log: no status surface reports
 * a proxied subscription's worker.
 *
 * The retired connection is unsubscribed with clearStatus, which drops its nodeSubscriptions, the gate its
 * session's status reports pass; with no late report reaching the main thread, the fence is covered by
 * proxiedFailoverFence.test.mjs instead.
 */
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import {
	startHarper,
	teardownHarper,
	killHarper,
	setupHarperWithFixture,
	getNextAvailableLoopbackAddress,
} from '@harperfast/integration-testing';
import { join } from 'node:path';
import { sendOperation, readLog, waitForCondition, workerStallInjectorThreads } from './clusterShared.mjs';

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

const DB = 'data';
const TABLE = 'ProxiedStallTest';
const CONNECT_TIMEOUT_MS = 60_000;
const POLL_MS = 500;
// Keep in sync with workerStallInjector.mjs; see stalledOwnerRelocation.test.mjs for why the stall is not
// resumed over HTTP and why the relocation wait must be shorter than it.
const SELF_RESUME_MS = 75_000;
const RELOCATION_TIMEOUT_MS = 65_000;
const PLACED = /Placed proxied failover subscription data\/(\S+) via (\S+) on worker (\d+)/g;

function nodeConfig(hostname, { failover = false } = {}) {
	return {
		config: {
			analytics: { aggregatePeriod: -1 },
			logging: { colors: false, console: true, level: 'debug' },
			replication: { securePort: hostname + ':9933', databases: [DB], threads: 0, failover },
		},
	};
}

function placements(log, nodeName) {
	return [...log.matchAll(PLACED)].filter((match) => match[1] === nodeName).map((match) => Number(match[3]));
}

async function hasRow(node, id, signal) {
	const result = await sendOperation(
		node,
		{ operation: 'search_by_hash', database: DB, table: TABLE, hash_values: [id], get_attributes: ['id'] },
		{ signal }
	);
	return Array.isArray(result) && result.length === 1;
}

async function waitForReplicated(from, to, id, description) {
	await sendOperation(from, { operation: 'insert', database: DB, table: TABLE, records: [{ id, v: id }] });
	await waitForCondition((signal) => hasRow(to, id, signal), {
		timeoutMs: CONNECT_TIMEOUT_MS,
		pollMs: POLL_MS,
		description,
	});
}

suite('Proxied failover subscription relocation (harper#5189)', { timeout: 450_000 }, (ctx) => {
	before(async () => {
		ctx.nodes = [];
		for (const name of ['peerA', 'peerB']) {
			const peerCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
			await startHarper(peerCtx, nodeConfig(peerCtx.harper.hostname));
			ctx.nodes.push(peerCtx.harper);
			ctx[name] = peerCtx.harper;
		}
		const subscriberCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		const subscriberOptions = nodeConfig(subscriberCtx.harper.hostname, { failover: true });
		subscriberOptions.env = { HARPER_TEST_WORKER_STALL: '1' };
		subscriberOptions.config.threads = workerStallInjectorThreads({ count: 2 });
		await setupHarperWithFixture(subscriberCtx, join(import.meta.dirname, 'fixture-worker-stall'), subscriberOptions);
		ctx.nodes.push(subscriberCtx.harper);
		ctx.subscriber = subscriberCtx.harper;

		for (const node of ctx.nodes) {
			await sendOperation(node, {
				operation: 'create_table',
				database: DB,
				table: TABLE,
				primary_key: 'id',
				attributes: [
					{ name: 'id', type: 'ID' },
					{ name: 'v', type: 'String' },
				],
			});
		}
	});

	after(async () => {
		await Promise.all((ctx.nodes ?? []).map((node) => teardownHarper({ harper: node }).catch(() => {})));
	});

	test('re-places a proxied subscription off a worker that stopped yielding', async () => {
		const { peerA, peerB, subscriber } = ctx;
		const addNode = (from, to) =>
			sendOperation(from, {
				operation: 'add_node',
				hostname: to.hostname,
				port: 9933,
				rejectUnauthorized: false,
				authorization: from.admin,
			});
		await addNode(peerA, peerB);
		await addNode(subscriber, peerA);
		await addNode(subscriber, peerB);
		await waitForReplicated(peerA, subscriber, 'mesh-a', 'a write on A to reach the subscriber');
		await waitForReplicated(peerB, subscriber, 'mesh-b', 'a write on B to reach the subscriber');

		const nodeNames = (await sendOperation(subscriber, { operation: 'cluster_status' })).connections.map(
			(connection) => connection.name
		);
		await killHarper({ harper: peerA });
		const proxiedOn = await waitForCondition(
			async () => {
				const log = await readLog(subscriber);
				for (const name of nodeNames) {
					const placed = placements(log, name);
					if (placed.length > 0) return { name, threadId: placed.at(-1), count: placed.length };
				}
				return false;
			},
			{ timeoutMs: CONNECT_TIMEOUT_MS, pollMs: POLL_MS, description: 'A’s subscription to fail over through B' }
		);

		await fetch(`${subscriber.httpURL}/StallWorker/${proxiedOn.threadId}`, {
			signal: AbortSignal.timeout(3_000),
		}).catch(() => {});
		const stallArmedAt = Date.now();

		const replacedOn = await waitForCondition(
			async () => {
				const log = await readLog(subscriber);
				const placed = placements(log, proxiedOn.name);
				return placed.length > proxiedOn.count && /Moving failover subscriptions off workers/.test(log)
					? placed.at(-1)
					: false;
			},
			{
				timeoutMs: RELOCATION_TIMEOUT_MS,
				pollMs: POLL_MS,
				description: 'the proxied subscription to be placed again after its worker stopped yielding',
			}
		);
		assert.notStrictEqual(replacedOn, proxiedOn.threadId, 'the proxied subscription must move off the stalled worker');
		await waitForCondition(
			async () =>
				new RegExp(`Proxied failover subscription ${DB} \\S+ via \\S+ connected on worker ${replacedOn}\\b`).test(
					await readLog(subscriber)
				),
			{
				timeoutMs: CONNECT_TIMEOUT_MS,
				pollMs: POLL_MS,
				description: 'the relocated proxied subscription to open its socket on the replacement worker',
			}
		);

		// The resumed worker drains its retirement; B's own link must be unaffected.
		const resumeDeadline = stallArmedAt + SELF_RESUME_MS + 3_000;
		if (Date.now() < resumeDeadline) await new Promise((resolve) => setTimeout(resolve, resumeDeadline - Date.now()));
		await waitForReplicated(
			peerB,
			subscriber,
			'after-resume',
			'B to keep replicating after the stalled worker resumes'
		);
	});
});
