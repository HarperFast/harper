import { suite, test, before, after } from 'node:test';
import { deepEqual, equal, ok } from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import { readLog, restartNode, sendOperation, stopAndTeardownNodes } from '../cluster/clusterShared.mjs';
import {
	ATTRIBUTES,
	DATABASE,
	TABLE,
	assertReplayedTo,
	assertRestoredFromSnapshot,
	nodeConfig,
	put,
	remove,
	startClone,
	waitForAvailable,
	waitForCloneStatus,
	waitForSameRows,
} from './snapshotShared.mjs';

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

const SEEDED = 2_000;
// above the 8 KiB file-storage threshold, so each is a blob file
const BLOB_PAYLOAD = 'snapshot blob '.repeat(2048);
const BLOB_IDS = ['blob-0', 'blob-1', 'blob-2'];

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
			attributes: ATTRIBUTES,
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
		await stopAndTeardownNodes([ctx.leader, ctx.member, ctx.clone, ctx.second, ctx.third].filter(Boolean));
	});

	test('a first member joins from the snapshot and both sides replicate', async () => {
		// a database records its first origin-closed floor on a 5s tick, and one without a floor is copied
		await sleep(12_000);
		ctx.member = await startClone(ctx, ctx.leader);
		await waitForAvailable(ctx.member);
		await assertRestoredFromSnapshot(ctx.member);
		const status = await waitForCloneStatus(ctx.member, (found) => found.status === 'Complete', 'report Complete');
		equal(status.step, 'complete');
		equal(status.syncVerified, true);
		equal(status.leader, `http://${ctx.leader.hostname}:9925`);
		const restored = status.databases[DATABASE];
		deepEqual([restored.method, restored.state], ['snapshot', 'restored']);
		ok(restored.bytesReceived > 0 && restored.finishedAt >= restored.startedAt, JSON.stringify(restored));
		const summary = await sendOperation(ctx.member, { operation: 'get_status' });
		ok(
			summary.systemStatus.some((entry) => entry.id === 'clone' && entry.status === 'Complete'),
			JSON.stringify(summary.systemStatus)
		);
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
			ctx.clone = await startClone(ctx, ctx.leader, { namedTo: [ctx.leader, ctx.member] });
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
		await assertReplayedTo(ctx.clone, [ctx.leader, ctx.member]);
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
		await put(ctx.leader, [record('leader-after-second', 'leader')]);
		const nodes = [ctx.leader, ctx.member, ctx.clone, ctx.second];
		await waitForSameRows(nodes, expected, 'all four nodes to agree');
		assertBlobs(ctx.second, ctx.leader);
	});

	test('a node joins from a member that never wrote to the database, so its snapshot holds no log of its own', async () => {
		const ownLog = join(ctx.second.dataRootDir, 'database', DATABASE, 'transaction_logs', 'local');
		const written = existsSync(ownLog) ? readdirSync(ownLog).filter((file) => file !== 'txn.purged') : [];
		deepEqual(written, [], 'premise: the second clone has written nothing of its own');
		ctx.third = await startClone(ctx, ctx.second);
		await waitForAvailable(ctx.third);
		await assertRestoredFromSnapshot(ctx.third);
		await put(ctx.third, [record('from-third', 'third')]);
		await put(ctx.second, [record('from-second', 'second')]);
		const nodes = [ctx.leader, ctx.member, ctx.clone, ctx.second, ctx.third];
		await waitForSameRows(nodes, expected, 'all five nodes to agree');
		assertBlobs(ctx.third, ctx.leader);
	});
});
