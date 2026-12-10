/**
 * A node whose only replication worker stops yielding has no sibling to move its subscriptions to, so before
 * harper#5189 it waited for an external restart. This proves the main thread recycles that worker once it has
 * been silent for WORKER_RECYCLE_SILENCE_MS, and that the subscription comes back on the replacement.
 *
 * The subscriber runs `threads.count: 2`, whose default dedicated replication pool is one worker, and
 * preloads the stall injector with a stall far longer than the recycle threshold. The HTTP workers and the
 * main thread stay responsive, so cluster_status keeps answering and the reconcile runs.
 *
 * Without the fix the sole worker is kept and its re-drives suppressed, so the subscription never reconnects
 * on another thread and the wait times out.
 */
import { suite, test, before, after } from 'node:test';
import { ok, notEqual } from 'node:assert/strict';
import {
	startHarper,
	teardownHarper,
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
const TABLE = 'RecycleTest';
const CONNECT_TIMEOUT_MS = 60_000;
const POLL_MS = 500;
// Longer than the recycle (silence 120s + a reconcile tick + replacement boot + reconnect): the stall must not
// self-release first, or the subscription would recover without a recycle. A recycled worker is terminated,
// which ends it sooner.
const STALL_MS = 300_000;
const RECYCLE_TIMEOUT_MS = 220_000;

function nodeConfig(hostname) {
	return {
		config: {
			analytics: { aggregatePeriod: -1 },
			logging: { colors: false, console: true, level: 'debug' },
			replication: { securePort: hostname + ':9933', databases: [DB] },
		},
	};
}

async function dataSocket(subscriber, signal) {
	const status = await sendOperation(subscriber, { operation: 'cluster_status' }, { signal });
	for (const connection of status.connections ?? []) {
		for (const socket of connection.database_sockets ?? []) if (socket.database === DB) return socket;
	}
	return undefined;
}

async function hasRow(node, id, signal) {
	const result = await sendOperation(
		node,
		{ operation: 'search_by_hash', database: DB, table: TABLE, hash_values: [id], get_attributes: ['id'] },
		{ signal }
	);
	return Array.isArray(result) && result.length === 1;
}

async function waitForReplicated(subscriber, peer, id, description) {
	await sendOperation(peer, { operation: 'insert', database: DB, table: TABLE, records: [{ id, v: id }] });
	await waitForCondition((signal) => hasRow(subscriber, id, signal), {
		timeoutMs: CONNECT_TIMEOUT_MS,
		pollMs: POLL_MS,
		description,
	});
}

suite('Sole replication worker recycle (harper#5189)', { timeout: 600_000 }, (ctx) => {
	before(async () => {
		ctx.nodes = [];
		const peerCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		await startHarper(peerCtx, nodeConfig(peerCtx.harper.hostname));
		ctx.nodes.push(peerCtx.harper);
		const subscriberCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		const subscriberOptions = nodeConfig(subscriberCtx.harper.hostname);
		subscriberOptions.env = { HARPER_TEST_WORKER_STALL: '1', HARPER_TEST_WORKER_STALL_MS: String(STALL_MS) };
		subscriberOptions.config.threads = workerStallInjectorThreads({ count: 2 });
		await setupHarperWithFixture(subscriberCtx, join(import.meta.dirname, 'fixture-worker-stall'), subscriberOptions);
		ctx.nodes.push(subscriberCtx.harper);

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

	test('recycles the only replication worker after it stops yielding', async () => {
		const [peer, subscriber] = ctx.nodes;
		await sendOperation(subscriber, {
			operation: 'add_node',
			hostname: peer.hostname,
			port: 9933,
			rejectUnauthorized: false,
			authorization: subscriber.admin,
		});
		await waitForReplicated(subscriber, peer, 'before', 'the seed row to replicate before the stall');
		const owning = await waitForCondition(
			async (signal) => {
				const socket = await dataSocket(subscriber, signal);
				return socket?.connected === true && socket.threadId ? socket : false;
			},
			{ timeoutMs: CONNECT_TIMEOUT_MS, pollMs: POLL_MS, description: 'a connected owner thread' }
		);

		await fetch(`${subscriber.httpURL}/StallWorker/${owning.threadId}`, {
			signal: AbortSignal.timeout(3_000),
		}).catch(() => {});

		const recovered = await waitForCondition(
			async (signal) => {
				const socket = await dataSocket(subscriber, signal);
				return socket?.connected === true && socket.threadId !== owning.threadId ? socket : false;
			},
			{
				timeoutMs: RECYCLE_TIMEOUT_MS,
				pollMs: POLL_MS,
				description: 'the subscription to reconnect on the replacement of the recycled replication worker',
			}
		);
		notEqual(recovered.threadId, owning.threadId);
		ok(
			new RegExp(`Recycling worker thread ${owning.threadId}:`).test(await readLog(subscriber)),
			'the subscriber must log that it recycled the stalled replication worker'
		);
		await waitForReplicated(subscriber, peer, 'after-recycle', 'a write to replicate on the replacement worker');
	});
});
