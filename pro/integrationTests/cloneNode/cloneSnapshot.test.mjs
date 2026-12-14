import { suite, test, before, after } from 'node:test';
import { deepEqual, equal, ok } from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import {
	readLog,
	restartNode,
	sendOperation,
	stopAndTeardownNodes,
	waitForCondition,
} from '../cluster/clusterShared.mjs';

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

const DATABASE = 'snap';
const TABLE = 'Item';
const SEEDED = 2_000;
// above the 8 KiB file-storage threshold, so each is a blob file
const BLOB_PAYLOAD = 'snapshot blob '.repeat(2048);
const BLOB_IDS = ['blob-0', 'blob-1', 'blob-2'];

const nodeConfig = (hostname) => ({
	analytics: { aggregatePeriod: -1 },
	logging: { colors: false, level: 'info' },
	replication: { port: hostname + ':9933', securePort: null },
});

function waitForAvailable(node) {
	return waitForCondition(
		async (signal) => {
			const status = await sendOperation(node, { operation: 'get_status', id: 'availability' }, { signal }).catch(
				() => null
			);
			return status?.status === 'Available';
		},
		{ timeoutMs: 180_000, pollMs: 1_000, description: `${node.hostname} to become Available` }
	);
}

// A host manager writes the joining node's row to every member before the node clones, so each member has
// already numbered it and tried to reach it when the snapshot is taken.
async function nameToMembers(hostname, members) {
	for (const member of members) {
		await sendOperation(member, {
			operation: 'upsert',
			database: 'system',
			table: 'hdb_nodes',
			records: [{ name: hostname, url: `ws://${hostname}:9933`, replicates: true }],
		});
		await waitForCondition(async () => (await readLog(member)).includes(`Failed to connect to ws://${hostname}:9933`), {
			timeoutMs: 60_000,
			pollMs: 500,
			description: `${member.hostname} to try reaching ${hostname}`,
		});
	}
}

async function startClone(ctx, leader, namedTo = []) {
	const token = await sendOperation(leader, {
		operation: 'create_authentication_tokens',
		username: leader.admin.username,
		password: leader.admin.password,
	});
	const cloneCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
	await nameToMembers(cloneCtx.harper.hostname, namedTo);
	await startHarper(cloneCtx, {
		config: nodeConfig(cloneCtx.harper.hostname),
		env: {
			HDB_LEADER_URL: `http://${leader.hostname}:9925`,
			HDB_LEADER_TOKEN: token.operation_token,
			ALLOW_SELF_SIGNED: true,
			HARPER_NO_FLUSH_ON_EXIT: true,
		},
	});
	return cloneCtx.harper;
}

async function assertRestoredFromSnapshot(node) {
	const log = await readLog(node);
	const decisions = log.split('\n').filter((line) => /snapshot|Requesting full copy of database snap/.test(line));
	ok(log.includes(`Restored database '${DATABASE}' from the leader's snapshot`), decisions.join('\n'));
	ok(!log.includes(`Requesting full copy of database ${DATABASE} `), decisions.join('\n'));
}

const put = (node, records) => sendOperation(node, { operation: 'upsert', database: DATABASE, table: TABLE, records });
const remove = (node, ids) => sendOperation(node, { operation: 'delete', database: DATABASE, table: TABLE, ids });

async function rows(node) {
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

function blobFiles(node) {
	const root = join(node.dataRootDir, 'blobs', DATABASE);
	const files = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else files.push([relative(root, path), createHash('sha256').update(readFileSync(path)).digest('hex')]);
		}
	};
	if (existsSync(root)) walk(root);
	return files.sort();
}

function assertBlobs(node, leader) {
	const held = blobFiles(leader);
	equal(held.length, BLOB_IDS.length, 'premise: each payload is a blob file on the leader');
	deepEqual(blobFiles(node), held);
}

async function waitForSameRows(nodes, expected, description) {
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
					for (const [id, value] of expected)
						if (found.get(id) !== value) differences.push(`${node.hostname}: ${id} is ${found.get(id)}, not ${value}`);
					for (const id of found.keys())
						if (!expected.has(id)) differences.push(`${node.hostname}: ${id} is unexpected`);
				}
				return differences.length === 0;
			},
			{ timeoutMs: 120_000, pollMs: 1_000, description }
		);
	} catch (error) {
		throw new Error(`${error.message}: ${differences.slice(0, 20).join('; ')}`, { cause: error });
	}
}

suite('Clone Node - restores the leader’s snapshot (harper#5119)', { timeout: 600_000 }, (ctx) => {
	const expected = new Map();
	const record = (id, value) => {
		expected.set(id, value);
		return { id, value };
	};

	before(async () => {
		const leaderCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		await startHarper(leaderCtx, {
			config: nodeConfig(leaderCtx.harper.hostname),
			env: { HARPER_NO_FLUSH_ON_EXIT: true },
		});
		ctx.leader = leaderCtx.harper;
		await sendOperation(ctx.leader, { operation: 'create_database', database: DATABASE });
		await sendOperation(ctx.leader, {
			operation: 'create_table',
			database: DATABASE,
			table: TABLE,
			primary_key: 'id',
			attributes: [
				{ name: 'id', type: 'String' },
				{ name: 'value', type: 'String', indexed: true },
				{ name: 'payload', type: 'Blob' },
			],
		});
		await put(
			ctx.leader,
			BLOB_IDS.map((id) => ({ ...record(id, 'blob'), payload: BLOB_PAYLOAD + id }))
		);
		for (let start = 0; start < SEEDED; start += 500) {
			await put(
				ctx.leader,
				Array.from({ length: 500 }, (_, i) => record(`seed-${start + i}`, `leader-${start + i}`))
			);
		}
	});

	after(async () => {
		await stopAndTeardownNodes([ctx.leader, ctx.member, ctx.clone, ctx.second].filter(Boolean));
	});

	test('a first member joins from the snapshot and both sides replicate', async () => {
		// a database records its first origin-closed floor on a 5s tick, and one without a floor is copied
		await sleep(12_000);
		ctx.member = await startClone(ctx, ctx.leader);
		await waitForAvailable(ctx.member);
		await assertRestoredFromSnapshot(ctx.member);
		await put(ctx.member, [record('from-member', 'member'), record('seed-1', 'member-overwrote')]);
		await put(ctx.leader, [record('after-member', 'leader')]);
		await remove(ctx.leader, ['seed-2']);
		expected.delete('seed-2');
		await remove(ctx.member, ['seed-3']);
		expected.delete('seed-3');
		await waitForSameRows([ctx.leader, ctx.member], expected, 'the leader and the first member to agree');
	});

	test('a clone its members already name joins a writing cluster from the snapshot and every node converges', async () => {
		let writing = true;
		let sequence = 0;
		const writers = [ctx.leader, ctx.member].map(async (node, index) => {
			while (writing) {
				const id = `live-${index}-${sequence++}`;
				await put(node, [record(id, node.hostname)]);
				if (sequence % 7 === 0) {
					await remove(node, [id]);
					expected.delete(id);
				}
			}
		});
		try {
			ctx.clone = await startClone(ctx, ctx.leader, [ctx.leader, ctx.member]);
			await waitForAvailable(ctx.clone);
		} finally {
			writing = false;
			await Promise.all(writers);
		}
		await assertRestoredFromSnapshot(ctx.clone);
		await put(ctx.clone, [record('from-clone', 'clone'), record('seed-4', 'clone-overwrote')]);
		// a base copy carries puts only (harper#4860); the replay asserted below carries the delete
		await remove(ctx.clone, ['seed-5']);
		expected.delete('seed-5');
		await waitForSameRows([ctx.leader, ctx.member, ctx.clone], expected, 'all three nodes to agree');
		const cloneLog = await readLog(ctx.clone);
		for (const node of [ctx.leader, ctx.member]) {
			ok(
				cloneLog.includes(`Replaying this node's log of ${DATABASE} to ${node.hostname} from its snapshot join`),
				`${node.hostname} copied the database back from the clone instead of replaying its log`
			);
		}
		assertBlobs(ctx.clone, ctx.leader);
		const status = await sendOperation(ctx.clone, { operation: 'cluster_status' });
		equal(status.connections.length, 2);
		deepEqual(
			(await sendOperation(ctx.clone, { operation: 'describe_table', database: DATABASE, table: TABLE })).record_count,
			expected.size
		);
	});

	test('the clone keeps its identity and its place in every log across a restart', async () => {
		await restartNode(ctx.clone);
		await waitForAvailable(ctx.clone);
		await put(ctx.leader, [record('leader-after-restart', 'leader')]);
		await put(ctx.member, [record('member-after-restart', 'member')]);
		await put(ctx.clone, [record('clone-after-restart', 'clone'), record('seed-6', 'clone-overwrote-again')]);
		// Deleted on the member, not the clone: a member that copies from the restarted clone again receives puts
		// only, so a deletion made on the clone does not reach it (harper#4860).
		await remove(ctx.member, ['from-member']);
		expected.delete('from-member');
		await waitForSameRows([ctx.leader, ctx.member, ctx.clone], expected, 'all three nodes to agree after the restart');
		const log = await readLog(ctx.clone);
		equal(log.split(`Requesting full copy of database ${DATABASE} `).length - 1, 0, 'the clone never copied');
		assertBlobs(ctx.clone, ctx.leader);
	});

	test('a node joins from a member that itself joined by snapshot', async () => {
		ctx.second = await startClone(ctx, ctx.member);
		await waitForAvailable(ctx.second);
		// the member copied nothing from the first clone, so it holds no unsettled copy to refuse it as a source
		await assertRestoredFromSnapshot(ctx.second);
		await put(ctx.second, [record('from-second', 'second')]);
		await put(ctx.leader, [record('leader-after-second', 'leader')]);
		const nodes = [ctx.leader, ctx.member, ctx.clone, ctx.second];
		await waitForSameRows(nodes, expected, 'all four nodes to agree');
		assertBlobs(ctx.second, ctx.leader);
	});
});
