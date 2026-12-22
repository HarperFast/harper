import { ok } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import { readLog, sendOperation, stopAndTeardownNodes, waitForCondition } from '../cluster/clusterShared.mjs';

export const DATABASE = 'snap';
export const TABLE = 'Item';
export const ATTRIBUTES = [
	{ name: 'id', type: 'String' },
	{ name: 'value', type: 'String', indexed: true },
	{ name: 'payload', type: 'Blob' },
];

export const nodeConfig = (hostname, level = 'info') => ({
	analytics: { aggregatePeriod: -1 },
	logging: { colors: false, level },
	replication: { port: hostname + ':9933', securePort: null },
});

// A leader started with AUTHENTICATION_AUTHORIZELOCAL=false refuses the harness's anonymous loopback requests.
export function withAdminAuthorization(node) {
	const { username, password } = node.admin;
	node.operationsAuthorization = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
	return node;
}

export function waitForAvailable(node, timeoutMs = 180_000) {
	return waitForCondition(
		async (signal) => {
			const status = await sendOperation(node, { operation: 'get_status', id: 'availability' }, { signal }).catch(
				() => null
			);
			return status?.status === 'Available';
		},
		{ timeoutMs, pollMs: 1_000, description: `${node.hostname} to become Available` }
	);
}

/**
 * A host manager writes the joining node's row to every member before the node clones, so each member has
 * already numbered it and tried to reach it when the snapshot is taken. `untilTried: false` names a node that
 * is already listening, which a member then reaches at once.
 */
export async function nameToMembers(hostname, members, { untilTried = true } = {}) {
	for (const member of members) {
		await sendOperation(member, {
			operation: 'upsert',
			database: 'system',
			table: 'hdb_nodes',
			records: [{ name: hostname, url: `ws://${hostname}:9933`, replicates: true }],
		});
		if (!untilTried) continue;
		await waitForCondition(async () => (await readLog(member)).includes(`Failed to connect to ws://${hostname}:9933`), {
			timeoutMs: 60_000,
			pollMs: 500,
			description: `${member.hostname} to try reaching ${hostname}`,
		});
	}
}

/** Fresh start options for a clone of `leader`; a restart after a kill takes new ones without the test hooks. */
export async function cloneOptions(leader, hostname, { env = {}, logLevel = 'info', harperBinPath } = {}) {
	const token = await sendOperation(leader, {
		operation: 'create_authentication_tokens',
		username: leader.admin.username,
		password: leader.admin.password,
	});
	return {
		config: nodeConfig(hostname, logLevel),
		...(harperBinPath && { harperBinPath }),
		env: {
			HDB_LEADER_URL: `http://${leader.hostname}:9925`,
			HDB_LEADER_TOKEN: token.operation_token,
			ALLOW_SELF_SIGNED: true,
			HARPER_NO_FLUSH_ON_EXIT: true,
			...env,
		},
	};
}

/** Starts a clone of `leader` and returns its test context, which a kill and restart need. */
export async function startCloneContext(ctx, leader, { namedTo = [], ...options } = {}) {
	const cloneCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
	await nameToMembers(cloneCtx.harper.hostname, namedTo);
	await startHarper(cloneCtx, await cloneOptions(leader, cloneCtx.harper.hostname, options));
	return cloneCtx;
}

export async function startClone(ctx, leader, options) {
	return (await startCloneContext(ctx, leader, options)).harper;
}

export async function startSeededLeader(
	ctx,
	expected,
	{ seeded = 2_000, harperBinPath, logLevel, env = {}, config = {} } = {}
) {
	const leaderCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
	await startHarper(leaderCtx, {
		config: { ...nodeConfig(leaderCtx.harper.hostname, logLevel), ...config },
		...(harperBinPath && { harperBinPath }),
		env: { HARPER_NO_FLUSH_ON_EXIT: true, ...env },
	});
	const leader = withAdminAuthorization(leaderCtx.harper);
	await sendOperation(leader, { operation: 'create_database', database: DATABASE });
	await sendOperation(leader, {
		operation: 'create_table',
		database: DATABASE,
		table: TABLE,
		primary_key: 'id',
		attributes: ATTRIBUTES,
	});
	for (let start = 0; start < seeded; start += 500) {
		const records = Array.from({ length: Math.min(500, seeded - start) }, (_, i) => ({
			id: `seed-${start + i}`,
			value: `leader-${start + i}`,
		}));
		for (const { id, value } of records) expected.set(id, value);
		await put(leader, records);
	}
	return leader;
}

export const put = (node, records) =>
	sendOperation(node, { operation: 'upsert', database: DATABASE, table: TABLE, records });
export const remove = (node, ids) =>
	sendOperation(node, { operation: 'delete', database: DATABASE, table: TABLE, ids });

export async function rows(node) {
	const found = await sendOperation(node, {
		operation: 'search_by_conditions',
		database: DATABASE,
		table: TABLE,
		conditions: [{ search_attribute: 'id', search_type: 'starts_with', search_value: '' }],
		get_attributes: ['id', 'value'],
		limit: 1_000_000,
	});
	return new Map(found.map((row) => [row.id, row.value]));
}

export async function waitForSameRows(nodes, expected, description, timeoutMs = 120_000) {
	let differences = [];
	try {
		await waitForCondition(
			async () => {
				differences = [];
				for (const node of nodes) {
					const found = await rows(node).catch(() => undefined);
					if (!found) {
						differences.push(`${node.hostname}: unreadable`);
						continue;
					}
					const wrong = [];
					for (const [id, value] of expected)
						if (found.get(id) !== value) wrong.push(`${id} is ${found.get(id)}, not ${value}`);
					for (const id of found.keys()) if (!expected.has(id)) wrong.push(`${id} is unexpected`);
					if (wrong.length)
						differences.push(`${node.hostname}: ${wrong.length} wrong (${wrong.slice(0, 3).join(', ')})`);
				}
				return differences.length === 0;
			},
			{ timeoutMs, pollMs: 1_000, description }
		);
	} catch (error) {
		throw new Error(`${error.message}: ${differences.join('; ')}`, { cause: error });
	}
}

export async function whileWriting(nodes, expected, during) {
	let writing = true;
	let sequence = 0;
	const writers = nodes.map(async (node, index) => {
		while (writing) {
			const id = `live-${node.hostname}-${index}-${sequence++}`;
			await put(node, [{ id, value: node.hostname }]);
			expected.set(id, node.hostname);
			if (sequence % 7 === 0) {
				await remove(node, [id]);
				expected.delete(id);
			}
		}
	});
	try {
		return await during();
	} finally {
		writing = false;
		await Promise.all(writers);
	}
}

/**
 * The node restored the leader's snapshot and resumed from the leader instead of copying from it. Without a
 * leader, it asked no node for a copy; a node it has never met may still be asked, and answer from its log.
 */
export async function assertRestoredFromSnapshot(node, leader) {
	const log = await readLog(node);
	const decisions = log.split('\n').filter((line) => /snapshot|Requesting full copy of database snap/.test(line));
	ok(log.includes(`Restored database '${DATABASE}' from the leader's snapshot`), decisions.join('\n'));
	const copyRequest = leader
		? `Requesting full copy of database ${DATABASE} from ws://${leader.hostname}:`
		: `Requesting full copy of database ${DATABASE} `;
	ok(!log.includes(copyRequest), decisions.join('\n'));
}

export const replayLine = (peer) =>
	`Replaying this node's log of ${DATABASE} to ${peer.hostname} from its snapshot join, with no base copy`;
// the trailing newline keeps 127.0.0.2 from matching a line about 127.0.0.28
export const copySentLine = (peer) => `Finished copy table ${TABLE} ${peer.hostname}\n`;
export const copyStartLine = (peer) => `Starting a base copy of ${DATABASE} to ${peer.hostname}\n`;
export const copyReasonLine = (peer, reason = '') => `copying ${DATABASE} to ${peer.hostname}: ${reason}`;

// a context is torn down through its latest node: a restart puts a new node object on it
export function teardownStarted(started) {
	return stopAndTeardownNodes(started.map((entry) => entry.harper ?? entry));
}

/** The node answered each peer from its log once that peer asked, and sent none of them a base copy. */
export async function assertReplayedTo(node, peers, timeoutMs = 60_000) {
	for (const peer of peers) {
		const log = await waitForCondition(
			async () => {
				const text = await readLog(node);
				return (text.includes(replayLine(peer)) || text.includes(copyReasonLine(peer))) && text;
			},
			{ timeoutMs, pollMs: 250, description: `${peer.hostname} to ask ${node.hostname} for its database` }
		);
		const reason = log.split('\n').find((line) => line.includes(copyReasonLine(peer)));
		ok(log.includes(replayLine(peer)), `${node.hostname} did not replay its log to ${peer.hostname}: ${reason}`);
		// a write of the node reaches the peer only past the retention check, which can force a copy with no refusal reason
		const probe = `replay-probe-${peer.hostname}-${Date.now()}`;
		await put(node, [{ id: probe, value: 'probe' }]);
		await waitForCondition(async () => (await rows(peer)).has(probe), {
			timeoutMs,
			pollMs: 250,
			description: `${node.hostname}'s write to reach ${peer.hostname}`,
		});
		await remove(node, [probe]);
		await waitForCondition(async () => !(await rows(peer)).has(probe), {
			timeoutMs,
			pollMs: 250,
			description: `${node.hostname}'s delete to reach ${peer.hostname}`,
		});
		const after = await readLog(node);
		ok(!after.includes(copyStartLine(peer)), `${node.hostname} began a base copy to ${peer.hostname}: ${reason}`);
	}
}

/** Waits until each node has recorded a certified floor for `origin`, which a sender sends a peer at most every 30s. */
export async function waitForFloorOf(nodes, origin, timeoutMs = 90_000) {
	for (const node of nodes) {
		await waitForCondition(
			async (signal) => {
				const receipt = await sendOperation(
					node,
					{ operation: 'get_received_origin_floors', origin: origin.hostname, databases: [DATABASE] },
					{ signal }
				);
				return typeof receipt?.databases?.[DATABASE]?.closedFloor === 'number';
			},
			{ timeoutMs, description: `${node.hostname} to record a certified floor for ${origin.hostname}` }
		);
	}
}

export async function waitForLogLine(node, text, description, timeoutMs = 120_000) {
	await waitForCondition(async () => (await readLog(node)).includes(text), {
		timeoutMs,
		pollMs: 100,
		description: description ?? `${node.hostname} to log "${text}"`,
	});
}

export async function waitForCloneStatus(node, isReady, description, timeoutMs = 120_000) {
	let last;
	try {
		return await waitForCondition(
			async (signal) => {
				last = await sendOperation(node, { operation: 'get_status', id: 'clone' }, { signal });
				return last && isReady(last) ? last : undefined;
			},
			{ timeoutMs }
		);
	} catch (error) {
		throw new Error(
			`Timed out waiting for the clone status of ${node.hostname} to ${description}: ${JSON.stringify(last)}`,
			{
				cause: error,
			}
		);
	}
}

// The marker cloneNode moves through intent -> replication established -> setup complete.
export async function waitForCloneMarker(dataRootDir, isReady, description, timeoutMs = 120_000) {
	const markerPath = join(dataRootDir, 'tmp', 'clone-sync-started.json');
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		if (existsSync(markerPath)) {
			try {
				last = JSON.parse(readFileSync(markerPath, 'utf8'));
				if (isReady(last)) return;
			} catch {
				// being rewritten
			}
		}
		await sleep(25);
	}
	throw new Error(`clone did not reach ${description}; last marker: ${last ? JSON.stringify(last) : 'none'}`);
}
