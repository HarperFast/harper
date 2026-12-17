import { suite, test, before, after } from 'node:test';
import { equal, ok } from 'node:assert';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startHarper, getNextAvailableLoopbackAddress, killHarper } from '@harperfast/integration-testing';
import { readLog, sendOperation, waitForCondition } from '../cluster/clusterShared.mjs';
import {
	ATTRIBUTES,
	DATABASE,
	TABLE,
	assertRestoredFromSnapshot,
	nodeConfig,
	put,
	startSeededLeader,
	teardownStarted,
	waitForAvailable,
	waitForCloneStatus,
	waitForLogLine,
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

const SECOND = 'snapsecond';
// Each download is held past the token's lifetime, so every snapshot request opens after the token expired.
const TOKEN_LIFETIME = '30s';
const DOWNLOAD_HOLD_MS = 45_000;

async function seedSecondDatabase(leader) {
	await sendOperation(leader, { operation: 'create_database', database: SECOND });
	await sendOperation(leader, {
		operation: 'create_table',
		database: SECOND,
		table: TABLE,
		primary_key: 'id',
		attributes: ATTRIBUTES,
	});
	await sendOperation(leader, {
		operation: 'upsert',
		database: SECOND,
		table: TABLE,
		records: Array.from({ length: 200 }, (_, i) => ({ id: `second-${i}`, value: `second-${i}` })),
	});
}

async function shortToken(leader) {
	const { operation_token } = await sendOperation(leader, {
		operation: 'create_authentication_tokens',
		username: leader.admin.username,
		password: leader.admin.password,
		expires_in: TOKEN_LIFETIME,
	});
	return operation_token;
}

async function tokenRejected(leader, token) {
	const response = await fetch(`http://${leader.hostname}:9925`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
		body: JSON.stringify({ operation: 'get_status' }),
	});
	return response.status === 401;
}

async function secondRowCount(node) {
	const { record_count } = await sendOperation(node, {
		operation: 'describe_table',
		database: SECOND,
		table: TABLE,
	});
	return record_count;
}

const sessionFile = (node) => join(node.dataRootDir, 'tmp', 'clone-leader-session.json');

function cloneOptions(leader, hostname, token, env = {}, config = {}) {
	return {
		config: { ...nodeConfig(hostname), ...config },
		env: {
			HDB_LEADER_URL: `http://${leader.hostname}:9925`,
			HDB_LEADER_TOKEN: token,
			ALLOW_SELF_SIGNED: true,
			HARPER_NO_FLUSH_ON_EXIT: true,
			...env,
		},
	};
}

suite('Clone outlasting its leader token', (ctx) => {
	const started = [];
	const expected = new Map();

	before(async () => {
		ctx.leader = await startSeededLeader(ctx, expected);
		started.push(ctx.leader);
		await seedSecondDatabase(ctx.leader);
	});

	after(async () => {
		await teardownStarted(started);
	});

	test('restores every database from the snapshot after the token expired, through a leader session', async () => {
		const token = await shortToken(ctx.leader);
		const cloneCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		started.push(cloneCtx);
		await startHarper(
			cloneCtx,
			cloneOptions(ctx.leader, cloneCtx.harper.hostname, token, {
				CLONE_SIMULATE_SNAPSHOT_DOWNLOAD_DELAY_MS: DOWNLOAD_HOLD_MS,
			})
		);
		const clone = cloneCtx.harper;
		await waitForAvailable(clone, 300_000);

		ok(await tokenRejected(ctx.leader, token), 'the bootstrap token must have expired during the clone');
		const log = await readLog(clone);
		ok(log.includes('Opened a leader session for the rest of the clone'), 'the clone must open a session');
		assertRestoredFromSnapshot(clone, ctx.leader);
		ok(log.includes(`Restored database '${SECOND}' from the leader's snapshot`), 'the second database restores too');
		ok(!log.includes('copying instead'), 'no database may fall back to a row copy');
		await waitForSameRows([clone], expected, 'the clone to hold every leader row');
		equal(await secondRowCount(clone), 200);
		await waitForCloneStatus(clone, (status) => status.status === 'Complete', 'complete');
		ok(!existsSync(sessionFile(clone)), 'a finished clone removes its saved session');
	});

	test('a clone restarted after its token expired resumes with its saved session', async () => {
		const token = await shortToken(ctx.leader);
		const cloneCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		started.push(cloneCtx);
		await startHarper(
			cloneCtx,
			cloneOptions(ctx.leader, cloneCtx.harper.hostname, token, {
				CLONE_SIMULATE_SNAPSHOT_DOWNLOAD_DELAY_MS: DOWNLOAD_HOLD_MS,
			})
		);
		await waitForLogLine(cloneCtx.harper, 'Holding the snapshot download', 'the clone to reach its first download');
		ok(existsSync(sessionFile(cloneCtx.harper)), 'the session must be saved before any download');
		await killHarper(cloneCtx);
		await waitForCondition(() => tokenRejected(ctx.leader, token), {
			timeoutMs: 60_000,
			pollMs: 1_000,
			description: 'the bootstrap token to expire',
		});

		await startHarper(cloneCtx, cloneOptions(ctx.leader, cloneCtx.harper.hostname, token));
		const clone = cloneCtx.harper;
		await waitForAvailable(clone, 300_000);
		const log = await readLog(clone);
		ok(log.includes('Using the saved leader session'), 'the restart must reuse the saved session');
		assertRestoredFromSnapshot(clone, ctx.leader);
		ok(log.includes(`Restored database '${SECOND}' from the leader's snapshot`));
		await waitForSameRows([clone], expected, 'the restarted clone to hold every leader row');
	});
});

suite('Clone from a leader without sessions', (ctx) => {
	const started = [];
	const expected = new Map();

	before(async () => {
		const leaderCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		await startHarper(leaderCtx, {
			config: { ...nodeConfig(leaderCtx.harper.hostname), authentication: { enableSessions: false } },
			env: { HARPER_NO_FLUSH_ON_EXIT: true },
		});
		ctx.leader = leaderCtx.harper;
		started.push(leaderCtx);
		await sendOperation(ctx.leader, { operation: 'create_database', database: DATABASE });
		await sendOperation(ctx.leader, {
			operation: 'create_table',
			database: DATABASE,
			table: TABLE,
			primary_key: 'id',
			attributes: ATTRIBUTES,
		});
		const records = Array.from({ length: 300 }, (_, i) => ({ id: `seed-${i}`, value: `leader-${i}` }));
		for (const { id, value } of records) expected.set(id, value);
		await put(ctx.leader, records);
		await seedSecondDatabase(ctx.leader);
	});

	after(async () => {
		await teardownStarted(started);
	});

	test('keeps using a token that lasts the clone', async () => {
		const { operation_token } = await sendOperation(ctx.leader, {
			operation: 'create_authentication_tokens',
			username: ctx.leader.admin.username,
			password: ctx.leader.admin.password,
		});
		const cloneCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		started.push(cloneCtx);
		await startHarper(cloneCtx, cloneOptions(ctx.leader, cloneCtx.harper.hostname, operation_token));
		const clone = cloneCtx.harper;
		await waitForAvailable(clone, 300_000);
		const log = await readLog(clone);
		ok(/using the leader token for every leader request/i.test(log), 'the clone must say it stays on its token');
		assertRestoredFromSnapshot(clone, ctx.leader);
		await waitForSameRows([clone], expected, 'the clone to hold every leader row');
	});

	test('stops on an expired token instead of copying the database', async () => {
		const token = await shortToken(ctx.leader);
		const cloneCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		started.push(cloneCtx);
		await startHarper(
			cloneCtx,
			cloneOptions(ctx.leader, cloneCtx.harper.hostname, token, {
				CLONE_SIMULATE_SNAPSHOT_DOWNLOAD_DELAY_MS: DOWNLOAD_HOLD_MS,
			})
		);
		const clone = cloneCtx.harper;
		const status = await waitForCloneStatus(clone, (record) => record.status === 'Failed', 'fail', 300_000);
		ok(/rejected this clone's credentials/.test(status.message), status.message);
		// a database that fell back would show as copying
		await sleep(2_000);
		const log = await readLog(clone);
		ok(!log.includes('copying instead'), 'an auth failure must never select a row copy');
	});
});
