/**
 * Replication stays down for hours when the worker hosting its subscriptions stops yielding (harper#4923):
 * the main-thread reconcile keeps re-driving the pinned worker, which never drains its port. This proves the
 * subscription is moved to a responsive worker within a bounded time, and that when the pinned worker later
 * resumes, its late reports and teardown do not disturb the replacement.
 *
 * The subscriber runs two HTTP workers that both own replication (replication.threads: 0). One owns the
 * (data, peer) subscription; its event loop is blocked through the preloaded workerStallInjector. The main
 * thread and the other HTTP worker stay responsive, so cluster_status keeps answering and the reconcile runs.
 *
 * Without the fix nothing moves a subscription off a still-member worker, so the owning thread never
 * changes and the relocation wait times out.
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

// replicationConnection.ts WORKER_STALLED_ERROR_CODE. Duplicated like truthResiduals' WORKER_EXIT_ERROR_CODE:
// the operator-visible contract must fail here if the constant changes without a decision to change it.
const WORKER_STALLED_ERROR_CODE = 100002;
const DB = 'data';
const TABLE = 'StallTest';
const CONNECT_TIMEOUT_MS = 60_000;
const POLL_MS = 500;
// The injector self-resumes a stalled worker after this long (keep in sync with workerStallInjector.mjs). The
// test does not resume it over HTTP: while a worker is blocked, a reusePort listener cannot reliably route a
// request onto a responsive sibling (deterministic per-client routing on macOS), so an HTTP resume can hang.
const SELF_RESUME_MS = 75_000;
// Relocation is silence (30s) + two reconcile ticks + reassign + reconnect (~45s), timer-driven and
// load-independent. The wait MUST be below SELF_RESUME_MS: a relocation that has not happened by then fails
// here with the relocation message, before the worker self-resumes and can no longer be relocated.
const RELOCATION_TIMEOUT_MS = 65_000;

function nodeConfig(hostname, env) {
	return {
		config: {
			analytics: { aggregatePeriod: -1 },
			logging: { colors: false, console: true, level: 'debug' },
			// Two HTTP workers, replication on them (not a dedicated pool): one owns the subscription and is
			// stalled, the other is the responsive relocation target.
			replication: { securePort: hostname + ':9933', databases: [DB], threads: 0 },
		},
		env,
	};
}

async function dataSocket(subscriber, signal) {
	const status = await sendOperation(subscriber, { operation: 'cluster_status' }, { signal });
	for (const connection of status.connections ?? []) {
		for (const socket of connection.database_sockets ?? []) {
			if (socket.database === DB) return socket;
		}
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

async function insert(node, id) {
	await sendOperation(node, { operation: 'insert', database: DB, table: TABLE, records: [{ id, v: id }] });
}

async function waitForReplicated(subscriber, peer, id, timeoutMs, description) {
	await insert(peer, id);
	await waitForCondition((signal) => hasRow(subscriber, id, signal), { timeoutMs, pollMs: POLL_MS, description });
}

// Fire the stall exactly once, best-effort: the StallWorker endpoint broadcasts to every thread, so whichever
// worker serves the request arms the stall on the target whether or not its own HTTP response survives the
// block. The relocation below is the confirmation that it landed. There is no resume request — the injector
// self-resumes the worker after SELF_RESUME_MS, because while a worker is blocked a reusePort listener cannot
// reliably route an HTTP request onto a responsive sibling.
async function stallWorker(subscriber, threadId) {
	await fetch(`${subscriber.httpURL}/StallWorker/${threadId}`, { signal: AbortSignal.timeout(3_000) }).catch(() => {});
}

suite('Stalled-owner subscription relocation (harper#4923)', { timeout: 450_000 }, (ctx) => {
	let stalledThreadId;

	before(async () => {
		// Each node is pushed as soon as it starts, not batched after both, so a node that starts and then a
		// sibling that throws before it starts is still torn down rather than orphaned.
		ctx.nodes = [];
		const peerCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		await startHarper(peerCtx, nodeConfig(peerCtx.harper.hostname));
		ctx.nodes.push(peerCtx.harper);
		const subscriberCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		const subscriberOptions = nodeConfig(subscriberCtx.harper.hostname, { HARPER_TEST_WORKER_STALL: '1' });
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
		const nodes = ctx.nodes ?? [];
		// No stall to release here: the injector self-resumes the worker after SELF_RESUME_MS, so a failed
		// assertion leaves a blocked worker for at most that long before teardown can stop it.
		// Settled, not all: one node failing to tear down must not leave the others running.
		await Promise.all(nodes.map((node) => teardownHarper({ harper: node }).catch(() => {})));
	});

	test('moves a subscription off a worker that stopped yielding, and survives its resume', async () => {
		const [peer, subscriber] = ctx.nodes;

		await sendOperation(subscriber, {
			operation: 'add_node',
			hostname: peer.hostname,
			port: 9933,
			rejectUnauthorized: false,
			authorization: subscriber.admin,
		});

		// Establish the link, prove it carries data, and record the worker that owns it.
		await waitForReplicated(
			subscriber,
			peer,
			'before',
			CONNECT_TIMEOUT_MS,
			'the seed row to replicate before the stall'
		);
		const owning = await waitForCondition(
			async (signal) => {
				const socket = await dataSocket(subscriber, signal);
				return socket?.connected === true && socket.threadId ? socket : false;
			},
			{
				timeoutMs: CONNECT_TIMEOUT_MS,
				pollMs: POLL_MS,
				description: 'the data subscription to report a connected owner thread',
			}
		);
		stalledThreadId = owning.threadId;

		// Block the owning worker's event loop (fire-and-forget; the relocation confirms it landed).
		await stallWorker(subscriber, stalledThreadId);
		const stallArmedAt = Date.now();

		// The owner can no longer run its subscription, so the main thread must rebind it onto the responsive
		// worker: the socket reads connected again on a DIFFERENT thread. Without the fix the thread never moves.
		// Before it reconnects the socket reads down with the distinct stalled-worker code; capture it.
		let sawStalledCode = false;
		const relocated = await waitForCondition(
			async (signal) => {
				const socket = await dataSocket(subscriber, signal);
				if (socket?.lastConnectionError?.code === WORKER_STALLED_ERROR_CODE) sawStalledCode = true;
				return socket?.connected === true && socket.threadId !== stalledThreadId ? socket : false;
			},
			{
				timeoutMs: RELOCATION_TIMEOUT_MS,
				pollMs: POLL_MS,
				description: 'the subscription to reconnect on a responsive worker after its owner stopped yielding',
			}
		);
		notEqual(relocated.threadId, stalledThreadId, 'the subscription must have moved off the stalled worker');
		ok(
			sawStalledCode,
			`cluster_status must report the stalled-worker code ${WORKER_STALLED_ERROR_CODE} while the owner is pinned`
		);
		ok(
			/stopped yielding/.test(await readLog(subscriber)),
			'the subscriber must log that it rebound a subscription off a worker that stopped yielding'
		);

		// The relocated owner carries fresh writes.
		await waitForReplicated(
			subscriber,
			peer,
			'after-relocate',
			CONNECT_TIMEOUT_MS,
			'a write to replicate on the new owner'
		);

		// Wait for the injector to self-resume the stalled worker (its Atomics.wait times out after
		// SELF_RESUME_MS). The old owner's event loop runs again and drains its queue — the retired subscription's
		// socket close and late connect/disconnect reports, which carry the retired assignment and which the fence
		// must ignore — and its teardown clears its own status claim, so the subscription must stay on the new
		// owner and keep replicating.
		const resumedThreadId = stalledThreadId;
		stalledThreadId = undefined;
		const resumeDeadline = stallArmedAt + SELF_RESUME_MS + 3_000; // +3s covers the ~1s arm-to-block skew
		if (Date.now() < resumeDeadline) await new Promise((resolve) => setTimeout(resolve, resumeDeadline - Date.now()));

		await waitForReplicated(
			subscriber,
			peer,
			'after-resume',
			CONNECT_TIMEOUT_MS,
			'replication to keep flowing on the new owner after the stalled worker resumes'
		);
		// Poll rather than sample once: a retired-owner report arrives after its worker drains its queue, so the
		// fence only has to hold for the whole window, not at one instant. Assert only the fence — the resumed
		// owner never takes the subscription back; the link's connectivity is already proven by the after-resume
		// replication above, and the old owner's socket close can briefly stamp the link DOWN before its
		// unsubscribe drains (the residual documented in DESIGN item 10), which a per-sample connected check
		// would flake on. A transient with no socket reads undefined, which is not the resumed thread either.
		const fenceDeadline = Date.now() + 5_000;
		do {
			const settled = await dataSocket(subscriber);
			notEqual(settled?.threadId, resumedThreadId, 'the resumed owner must not take the subscription back');
			await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		} while (Date.now() < fenceDeadline);
	});
});
