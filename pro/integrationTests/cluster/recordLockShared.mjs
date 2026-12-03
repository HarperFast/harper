/**
 * Fixture, node lifecycle and operator helpers shared by the cluster record-lock suites
 * (`recordLockCluster.test.mjs` and the other `recordLock*.test.mjs` suites). See the header of the
 * former for what these suites prove and why nodes default to one http worker.
 */
import assert from 'node:assert/strict';
import { cp, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { startHarper, teardownHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import { sendOperation, stopNodeProcess, waitForCondition } from './clusterShared.mjs';

process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT = join(
	import.meta.dirname,
	'..',
	'..',
	'..',
	'dist',
	'pro',
	'bin',
	'harper.js'
);

const FIXTURE = join(import.meta.dirname, 'fixture-record-locks');
export const DB = 'data';
export const CONVERGE_TIMEOUT_MS = 90_000;
/**
 * With the replication pool on, the pool owns subscriptions and record-lock coordination, so a multi-worker
 * node gets as many pool workers as http workers. At 2 pool workers, round-robin over (peer, database) with two
 * databases would put every peer's `data` stream on one worker, never off the coordinating one.
 */
function poolEnv(threadsCount) {
	if (threadsCount <= 1) return {};
	const shared = process.env.HARPER_CONFIG ? JSON.parse(process.env.HARPER_CONFIG) : undefined;
	if (shared?.replication?.threads <= 0) return {};
	return {
		HARPER_CONFIG: JSON.stringify({ ...shared, replication: { ...shared?.replication, threads: threadsCount } }),
	};
}

function optionsFor(
	hostname,
	env = {},
	threadsCount = 1,
	preload,
	recordLocks = true,
	extraDatabases = [],
	replication = {}
) {
	const options = {
		config: {
			analytics: { aggregatePeriod: -1 },
			logging: { colors: false, stdStreams: true, console: true, level: 'warn' },
			threads: { count: threadsCount, preload },
			replication: {
				securePort: hostname + ':9933',
				databases: [DB, 'system', ...extraDatabases],
				recordLocks,
				pingInterval: 1000,
				pingTimeout: 3000,
				...replication,
			},
		},
		env: {
			HARPER_NO_FLUSH_ON_EXIT: true,
			HARPER_TEST_RECORD_LOCK_MIN_DRAIN_BACKSTOP_MS: '0',
			...poolEnv(threadsCount),
			...env,
		},
	};
	if (recordLocks === null) delete options.config.replication.recordLocks;
	return options;
}

/** A node with the fixture pre-installed, bound to a pre-allocated address (see cacheReplicationSource).
 * `threadsCount > 1` runs several http workers, so a cluster lock() served on a non-owner worker relays
 * its admission to the coordinating worker (harper-pro#852). */
export async function startNode(
	suiteName,
	env,
	threadsCount = 1,
	preload,
	recordLocks = true,
	extraDatabases = [],
	replication
) {
	const hostname = await getNextAvailableLoopbackAddress();
	const dataRootDir = await mkdtemp(join(tmpdir(), 'harper-integration-test-'));
	await cp(FIXTURE, join(dataRootDir, 'components', basename(FIXTURE)), { recursive: true, dereference: true });
	const ctx = { name: suiteName, harper: { hostname, dataRootDir }, recordLocks, extraDatabases, replication };
	await startHarper(ctx, optionsFor(hostname, env, threadsCount, preload, recordLocks, extraDatabases, replication));
	return ctx;
}

export async function restartStoppedNode(ctx, env, threadsCount = 1) {
	const { hostname, dataRootDir } = ctx.harper;
	const restarted = { name: ctx.name, harper: { hostname, dataRootDir } };
	await startHarper(
		restarted,
		optionsFor(hostname, env, threadsCount, undefined, ctx.recordLocks, ctx.extraDatabases, ctx.replication)
	);
	ctx.harper = restarted.harper;
	return ctx;
}

export async function stopNode(ctx) {
	if (!ctx?.harper) return;
	await stopNodeProcess(ctx.harper).catch(() => {});
	await teardownHarper(ctx).catch((error) => console.error(`teardown of ${ctx.harper.hostname} failed:`, error));
}

/** POST to a fixture endpoint; resolves { status, body } rather than throwing on a non-2xx answer. */
export async function call(node, path, body, signal) {
	const response = await fetch(`${node.httpURL}/${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
		body: JSON.stringify(body),
		signal,
	});
	const text = await response.text();
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = text;
	}
	return { status: response.status, body: parsed };
}

export async function counter(node, id, signal) {
	const response = await fetch(`${node.httpURL}/Counter/${id}`, { headers: { Accept: 'application/json' }, signal });
	if (response.status === 404) return undefined;
	// Read the body once: an `await response.text()` inside the assert message is evaluated eagerly,
	// which consumes the body before a `.json()` on the success path could.
	const text = await response.text();
	assert.equal(response.status, 200, text);
	return JSON.parse(text);
}

export async function putCounter(node, id, n) {
	const response = await fetch(`${node.httpURL}/Counter/${id}`, {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ id, n }),
	});
	assert.ok(response.ok, await response.text());
}

export async function controlEntries(node, signal) {
	const response = await fetch(`${node.httpURL}/LockControlEntries/`, {
		headers: { Accept: 'application/json' },
		signal,
	});
	const text = await response.text();
	assert.equal(response.status, 200, text);
	return JSON.parse(text);
}

export async function increments(node, id, signal) {
	const response = await fetch(`${node.httpURL}/CounterIncrement/?counter=${encodeURIComponent(id)}`, {
		headers: { Accept: 'application/json' },
		signal,
	});
	const text = await response.text();
	assert.equal(response.status, 200, text);
	return JSON.parse(text).map((row) => row.id);
}

export function waitForCounter(nodes, id, expected) {
	let last;
	return waitForCondition(
		async (signal) => {
			last = await Promise.all(nodes.map((node) => counter(node, id, signal).then((record) => record?.n)));
			return last.every((n) => n === expected) ? last : undefined;
		},
		{
			timeoutMs: CONVERGE_TIMEOUT_MS,
			description: () =>
				`Counter/${id} to read ${expected} on every node; last read ${JSON.stringify(
					Object.fromEntries(nodes.map((node, index) => [node.hostname, last?.[index]]))
				)}`,
		}
	);
}

export async function clusterStatusOf(node, signal) {
	return sendOperation(node, { operation: 'cluster_status' }, { signal });
}

export async function lockStats(node, signal) {
	return (await clusterStatusOf(node, signal)).recordLocks?.[DB];
}

/**
 * A fresh key homed on `target`: the node whose `granted` count rises when `from` locks it, so the ring
 * hash is never re-implemented in a test. A probe refused with 503 (the key's home is quarantined) is
 * skipped. `from` is left holding a released delegation for the key.
 */
export async function keyHomedOn(nodes, target, from, prefix) {
	for (let i = 0; i < 64; i++) {
		const id = `${prefix}-${Date.now()}-${i}`;
		await putCounter(from, id, 0);
		await waitForCounter(nodes, id, 0);
		const before = await Promise.all(nodes.map((node) => lockStats(node).then((stats) => stats?.granted ?? 0)));
		const held = await call(from, 'LockHold/', { id, lease: 5_000, timeout: 10_000 });
		if (held.status === 503) continue;
		assert.equal(held.status, 200, JSON.stringify(held.body));
		await call(from, 'LockRelease/', { token: held.body.token });
		const after = await Promise.all(nodes.map((node) => lockStats(node).then((stats) => stats?.granted ?? 0)));
		const home = nodes.findIndex((_, index) => after[index] > before[index]);
		if (home >= 0 && nodes[home] === target) return id;
	}
	throw new Error(`no key homed on ${target.hostname} found in 64 probes`);
}

/** Every node sees every other node's `data` socket connected and has learned its capabilities. */
export function waitForMesh(nodes) {
	return waitForCondition(
		async (signal) => {
			const statuses = await Promise.all(nodes.map((node) => clusterStatusOf(node, signal).catch(() => undefined)));
			return statuses.every(
				(status) =>
					status &&
					status.connections.length === nodes.length - 1 &&
					status.connections.every((connection) =>
						connection.database_sockets.some(
							(socket) => socket.database === DB && socket.connected && socket.peerCapabilities
						)
					)
			)
				? statuses
				: undefined;
		},
		{ timeoutMs: CONVERGE_TIMEOUT_MS, description: 'every node to be connected to every other node' }
	);
}

/** Every node's transport reports the full member set: the ring is agreed before any lock is taken. */
export function waitForRing(nodes, expectedSize) {
	return waitForCondition(
		async (signal) => {
			const statuses = await Promise.all(nodes.map((node) => clusterStatusOf(node, signal).catch(() => undefined)));
			const members = statuses.map((status) => status?.recordLocks?.[DB]?.members);
			return members.every((list) => Array.isArray(list) && list.length === expectedSize) ? members : undefined;
		},
		{ timeoutMs: CONVERGE_TIMEOUT_MS, description: `every node to see a ${expectedSize}-member ring` }
	);
}

/**
 * The operator's side of harper-pro#825's §4.3 transition: stage generation 1 (naming every node) on
 * every node, then activate it on every node. Nothing in the code enforces the real drain wait between
 * the two — `HARPER_TEST_RECORD_LOCK_MIN_DRAIN_BACKSTOP_MS=0` (set in `optionsFor`) disables even the
 * small backstop, so this bootstraps immediately; that is safe here specifically because every node is
 * freshly started with no prior generation, not something a real reconfiguration could skip.
 * `afterActivate`, when supplied, runs after each activation response and before starting the next.
 * `signal`, when supplied, aborts every request.
 */
export async function bootstrapHomeMap(nodes, afterActivate, signal) {
	const homes = [];
	for (const node of nodes) {
		const status = await clusterStatusOf(node, signal);
		homes.push(status.node_name);
	}
	for (const node of nodes)
		await sendOperation(
			node,
			{
				operation: 'record_lock_stage_generation',
				database: DB,
				generation: 1,
				homes,
				quiesce: homes,
				authorization: node.admin,
			},
			{ signal }
		);
	for (const node of nodes) {
		await sendOperation(
			node,
			{
				operation: 'record_lock_activate_generation',
				database: DB,
				generation: 1,
				homes,
				authorization: node.admin,
			},
			{ signal }
		);
		await afterActivate?.(node);
	}
	return homes;
}

export async function connectMesh(nodes) {
	const { operation_token: token } = await sendOperation(nodes[0], {
		operation: 'create_authentication_tokens',
		authorization: nodes[0].admin,
	});
	for (const node of nodes.slice(1)) {
		await sendOperation(node, {
			operation: 'add_node',
			rejectUnauthorized: false,
			hostname: nodes[0].hostname,
			authorization: 'Bearer ' + token,
		});
	}
	return waitForMesh(nodes);
}

/** POST an operation; resolves { status, body } so a refusal's body can be inspected. */
export async function operation(node, body) {
	const response = await fetch(node.operationsAPIURL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ ...body, authorization: node.admin }),
	});
	return { status: response.status, body: await response.json() };
}

export function apply(node, fields) {
	return sendOperation(node, {
		operation: 'record_lock_apply_homes',
		database: DB,
		...fields,
		authorization: node.admin,
	});
}

/**
 * A cluster lock on `node`: 200 while it serves an active generation, 503 while staged or excluded.
 * Taken and released inside one request: a separate release could be served by another http worker
 * than the one holding the lock.
 */
export async function lockStatus(node, id) {
	return (await call(node, 'LockOnce/', { id, timeout: 2_000 })).status;
}

export async function assertLocks(nodes, expected, why) {
	const id = 'apply-' + Date.now();
	for (const node of nodes) assert.equal(await lockStatus(node, id), expected, `${node.hostname}: ${why}`);
}

export async function nodeNames(nodes) {
	const names = [];
	for (const node of nodes) names.push((await clusterStatusOf(node)).node_name);
	return names;
}

/** Every node's coordinating thread can prove a drain: attested by the restart recall, or core's `unprovenOwnershipMs` has run down. */
export function waitForProvableDrain(nodes) {
	return waitForCondition(
		async (signal) => {
			const statuses = await Promise.all(nodes.map((node) => clusterStatusOf(node, signal)));
			return statuses.every((status) => status.recordLocks?.[DB]?.unprovenMs === 0) ? statuses : undefined;
		},
		{ timeoutMs: 420_000, pollMs: 5_000, description: 'every node to be able to prove a drain' }
	);
}

/** This node's own durable row, as `record_lock_propose_homes` reports it: what a stage or activate wrote here. */
export async function currentRow(node) {
	const proposal = await sendOperation(node, {
		operation: 'record_lock_propose_homes',
		database: DB,
		authorization: node.admin,
	});
	return proposal.current;
}
