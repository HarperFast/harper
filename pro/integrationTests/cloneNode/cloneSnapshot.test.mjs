/**
 * harper#5119: a clone restores a `get_backup` snapshot of each eligible database from the leader and joins by
 * resuming from it, instead of copying every row. Runs under writes on the leader and an existing member.
 */
import { suite, test, before, after } from 'node:test';
import { deepEqual, equal, ok } from 'node:assert';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import { readLog, sendOperation, stopAndTeardownNodes, waitForCondition } from '../cluster/clusterShared.mjs';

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

async function startClone(ctx, leader) {
	const token = await sendOperation(leader, {
		operation: 'create_authentication_tokens',
		username: leader.admin.username,
		password: leader.admin.password,
	});
	const cloneCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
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

function waitForSameRows(nodes, expected, description) {
	return waitForCondition(
		async () => {
			for (const node of nodes) {
				const found = await rows(node).catch(() => undefined);
				if (!found || found.size !== expected.size) return false;
				for (const [id, value] of expected) if (found.get(id) !== value) return false;
			}
			return true;
		},
		{ timeoutMs: 120_000, pollMs: 1_000, description }
	);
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
			],
		});
		for (let start = 0; start < SEEDED; start += 500) {
			await put(
				ctx.leader,
				Array.from({ length: 500 }, (_, i) => record(`seed-${start + i}`, `leader-${start + i}`))
			);
		}
	});

	after(async () => {
		await stopAndTeardownNodes([ctx.leader, ctx.member, ctx.clone].filter(Boolean));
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

	test('a clone joins a writing cluster from the snapshot and every node converges', async () => {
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
			ctx.clone = await startClone(ctx, ctx.leader);
			await waitForAvailable(ctx.clone);
		} finally {
			writing = false;
			await Promise.all(writers);
		}
		await assertRestoredFromSnapshot(ctx.clone);
		await put(ctx.clone, [record('from-clone', 'clone'), record('seed-4', 'clone-overwrote')]);
		await remove(ctx.clone, ['seed-5']);
		expected.delete('seed-5');
		await waitForSameRows([ctx.leader, ctx.member, ctx.clone], expected, 'all three nodes to agree');
		const status = await sendOperation(ctx.clone, { operation: 'cluster_status' });
		equal(status.connections.length, 2);
		deepEqual(
			(await sendOperation(ctx.clone, { operation: 'describe_table', database: DATABASE, table: TABLE })).record_count,
			expected.size
		);
	});
});
