import { suite, test, after } from 'node:test';
import { ok, deepStrictEqual } from 'node:assert';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getNextAvailableLoopbackAddress, killHarper, startHarper } from '@harperfast/integration-testing';
import { logMark, readLog, readLogSince, sendOperation, waitForCondition } from '../cluster/clusterShared.mjs';
import {
	DATABASE,
	assertRestoredFromSnapshot,
	cloneOptions,
	copyStartLine,
	nodeConfig,
	put,
	remove,
	rows,
	startCloneContext,
	startSeededLeader,
	teardownStarted,
	waitForAvailable,
	waitForLogLine,
	waitForSameRows,
	withAdminAuthorization,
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

// a database records its first origin-closed floor on a 5s tick, and one without a floor is copied
const FIRST_FLOOR_MS = 12_000;
const HOLD_MS = 90_000;
const RESTORED = `Restored database '${DATABASE}' from the leader's snapshot`;

function lineTime(log, text) {
	const index = log.indexOf(text);
	ok(index >= 0, `no log line holds: ${text}`);
	const start = log.lastIndexOf('\n', index) + 1;
	const time = Date.parse(log.slice(start, start + 24));
	ok(Number.isFinite(time), `no timestamp on log line: ${log.slice(start, start + 120)}`);
	return time;
}

/**
 * A leader and a member that agree on the seed, then rows only the member holds: the leader was down while the
 * member took them, and the member stopped before the leader came back. The member joined by snapshot and had
 * written nothing before, so the leader holds no position for it, and on its next start the member, whose restart
 * lost the proof that its log is its whole history, sends the leader a base copy.
 */
async function startLeaderBehindItsMember(
	ctx,
	expected,
	started,
	{ leaderEnv = {}, copyTimeoutMs = 60_000, removedByMember = [] } = {}
) {
	const leaderCtx = { name: ctx.name, harper: await startSeededLeader(ctx, expected) };
	started.push(leaderCtx);
	await sleep(FIRST_FLOOR_MS);
	const memberCtx = await startCloneContext(ctx, leaderCtx.harper);
	started.push(memberCtx);
	await waitForAvailable(memberCtx.harper);
	await assertRestoredFromSnapshot(memberCtx.harper, leaderCtx.harper);
	await waitForSameRows([leaderCtx.harper, memberCtx.harper], expected, 'the leader and the member to agree');
	await sleep(FIRST_FLOOR_MS);

	const leaderHostname = leaderCtx.harper.hostname;
	await killHarper(leaderCtx);
	const added = Array.from({ length: 500 }, (_, i) => ({ id: `member-new-${i}`, value: `member-new-${i}` }));
	const updated = Array.from({ length: 100 }, (_, i) => ({ id: `seed-${i * 10}`, value: `member-updated-${i}` }));
	await put(memberCtx.harper, added);
	await put(memberCtx.harper, updated);
	if (removedByMember.length) await remove(memberCtx.harper, removedByMember);
	// the copy sends the end of the member's log again, which the leader logs: no write above may be that entry
	const last = [{ id: 'member-last', value: 'member-last' }];
	await put(memberCtx.harper, last);
	await sleep(FIRST_FLOOR_MS / 2);
	await killHarper(memberCtx);

	await startHarper(leaderCtx, {
		config: nodeConfig(leaderHostname),
		env: { HARPER_NO_FLUSH_ON_EXIT: true, ...leaderEnv },
	});
	const leader = withAdminAuthorization(leaderCtx.harper);
	deepStrictEqual(await rows(leader), expected, 'the leader restarted with only the seed');
	for (const { id, value } of [...added, ...updated, ...last]) expected.set(id, value);
	for (const id of removedByMember) expected.delete(id);
	await sleep(FIRST_FLOOR_MS);

	const copyIntoLeader = async () => {
		const mark = await logMark(memberCtx.harper);
		await startHarper(memberCtx, {
			config: nodeConfig(memberCtx.harper.hostname),
			env: { HARPER_NO_FLUSH_ON_EXIT: true },
		});
		const line = copyStartLine(leader);
		const log = await waitForCondition(
			async () => {
				const text = await readLogSince(memberCtx.harper, mark);
				return text.includes(line) && text;
			},
			{ timeoutMs: 60_000, pollMs: 100, description: 'the member to begin a base copy into the leader' }
		);
		await waitForSameRows([leader], expected, "the leader to hold the member's rows", copyTimeoutMs);
		return lineTime(log, line);
	};
	/** The member is gone for good, so its rows can only reach a joiner through the leader. */
	const removeMember = async () => {
		const { hostname } = memberCtx.harper;
		await killHarper(memberCtx);
		await sendOperation(leader, { operation: 'remove_node', hostname, force: true });
		const left = await sendOperation(leader, {
			operation: 'search_by_value',
			database: 'system',
			table: 'hdb_nodes',
			search_attribute: 'name',
			search_value: '*',
			get_attributes: ['name'],
		});
		ok(!left.some(({ name }) => name === hostname), JSON.stringify(left));
	};
	return { leaderCtx, leader, copyIntoLeader, removeMember };
}

async function startHeldJoiner(ctx, leader, started, holdMs) {
	const hostname = await getNextAvailableLoopbackAddress();
	const joinerCtx = { name: ctx.name, harper: { hostname } };
	await startHarper(
		joinerCtx,
		await cloneOptions(leader, hostname, { env: { CLONE_SIMULATE_AFTER_SNAPSHOT_DELAY_MS: holdMs } })
	);
	started.push(joinerCtx);
	await waitForLogLine(joinerCtx.harper, RESTORED, undefined, 60_000);
	return { joinerCtx, restoredAt: lineTime(await readLog(joinerCtx.harper), RESTORED) };
}

/** A joiner restarted at `debug` logs its requests: this one still held only its snapshot, and presented the mark. */
const waitForMarkPresented = (joiner) =>
	waitForLogLine(joiner, "snapshotCopies: '-'", `${joiner.hostname} to present the mark of its snapshot`, 60_000);

const copyReason = (joiner) =>
	`Peer ${joiner.hostname} requested replication of database ${DATABASE} from its snapshot join`;
const count = (text, part) => text.split(part).length - 1;

/**
 * A joiner restores the leader's snapshot and is held there while the leader receives the member's copy, loses the
 * member and takes `beforeJoin`. It then joins, and must end with the leader's rows by way of a base copy.
 */
async function joinAfterCopyIntoLeader(ctx, expected, started, { beforeJoin, ...options } = {}) {
	const { leader, copyIntoLeader, removeMember } = await startLeaderBehindItsMember(ctx, expected, started, options);
	const { joinerCtx, restoredAt } = await startHeldJoiner(ctx, leader, started, HOLD_MS);
	const joiner = joinerCtx.harper;
	ok(!(await rows(leader)).has('member-new-0'), "the leader lacked the member's rows at the snapshot");

	const mark = await logMark(leader);
	const copyBeganAt = await copyIntoLeader();
	await removeMember();
	await beforeJoin?.(leader);
	ok(copyBeganAt > restoredAt, 'the copy into the leader began after the joiner restored the snapshot');
	const margin = restoredAt + HOLD_MS - Date.now();
	ok(margin > 2_000, `the copy must settle before the joiner joins the leader, with ${margin}ms left`);

	await waitForAvailable(joiner, 240_000);
	await waitForSameRows([leader, joiner], expected, 'the joiner to hold what the leader holds', 60_000);
	const leaderLog = await readLogSince(leader, mark);
	ok(
		leaderLog.includes(`${copyReason(joiner)}, and this node began receiving a base copy after that snapshot`),
		`the leader did not say why it copied to the joiner: ${leaderLog.slice(-4000)}`
	);
	ok(leaderLog.includes(copyStartLine(joiner)), 'the leader sent the joiner a base copy');
	return { leader, joinerCtx, mark };
}

/** Writes made on the leader after the join reach the joiner, so the route is live and only history could be missing. */
async function assertLiveWritesReach(leader, joiner, expected) {
	await put(leader, [{ id: 'after-join', value: 'from-leader' }]);
	expected.set('after-join', 'from-leader');
	await remove(leader, ['seed-5']);
	expected.delete('seed-5');
	await waitForSameRows([leader, joiner], expected, 'the joiner to follow the leader');
}

suite(
	'Clone Node - a base copy into the leader after the snapshot reaches the joiner (harper#5204)',
	{ timeout: 900_000 },
	(ctx) => {
		const expected = new Map();
		const started = [];

		after(() => teardownStarted(started));

		test('a joiner whose snapshot predates the copy is copied to, and holds what the leader holds', async () => {
			const { leader, joinerCtx, mark } = await joinAfterCopyIntoLeader(ctx, expected, started);
			const joiner = joinerCtx.harper;
			await killHarper(joinerCtx);
			await startHarper(joinerCtx, {
				config: nodeConfig(joiner.hostname),
				env: { HARPER_NO_FLUSH_ON_EXIT: true },
			});
			await waitForAvailable(joinerCtx.harper);
			await assertLiveWritesReach(leader, joinerCtx.harper, expected);
			deepStrictEqual(count(await readLogSince(leader, mark), copyStartLine(joiner)), 1, 'one base copy to the joiner');
		});
	}
);

suite(
	'Clone Node - the copy a joiner is owed carries deletes its snapshot predates (harper#5204)',
	{ timeout: 900_000 },
	(ctx) => {
		const expected = new Map();
		const started = [];

		after(() => teardownStarted(started));

		test('a joiner drops the snapshot rows the leader has since deleted, itself or by copy', async () => {
			const { leader, joinerCtx } = await joinAfterCopyIntoLeader(ctx, expected, started, {
				removedByMember: ['seed-13'],
				beforeJoin: async (leader) => {
					ok((await rows(leader)).has('seed-7'), 'the leader still held the row at the snapshot');
					await remove(leader, ['seed-7']);
					expected.delete('seed-7');
					// a copy may send the end of the leader's log again: the delete must not be that entry
					await put(leader, [{ id: 'leader-last', value: 'leader-last' }]);
					expected.set('leader-last', 'leader-last');
				},
			});
			await assertLiveWritesReach(leader, joinerCtx.harper, expected);
		});
	}
);

suite(
	'Clone Node - a base copy into the leader before the snapshot leaves the joiner its replay (harper#5204)',
	{ timeout: 900_000 },
	(ctx) => {
		const expected = new Map();
		const started = [];

		after(() => teardownStarted(started));

		test('a joiner whose snapshot holds the copy resumes from the leader with no base copy', async () => {
			const { leader, copyIntoLeader, removeMember } = await startLeaderBehindItsMember(ctx, expected, started);
			await copyIntoLeader();
			await sleep(5_000);
			await removeMember();
			await sleep(5_000);

			const mark = await logMark(leader);
			const joinerCtx = await startCloneContext(ctx, leader);
			started.push(joinerCtx);
			const joiner = joinerCtx.harper;
			await waitForAvailable(joiner, 240_000);
			await assertRestoredFromSnapshot(joiner, leader);
			await waitForSameRows([leader, joiner], expected, 'the joiner to hold what the leader holds', 60_000);
			await assertLiveWritesReach(leader, joiner, expected);
			const leaderLog = await readLogSince(leader, mark);
			ok(!leaderLog.includes(copyStartLine(joiner)), 'the leader sent the joiner a base copy it did not need');
		});
	}
);

suite(
	'Clone Node - a joiner owed a copy waits out the base copy its leader is still receiving (harper#5204)',
	{ timeout: 900_000 },
	(ctx) => {
		const expected = new Map();
		const started = [];
		// the leader holds the first commit of the copy it receives this long, which keeps that pass live
		const PASS_MS = 90_000;
		const JOIN_HOLD_MS = 60_000;
		const ASKED_AGAIN = `is owed a base copy of ${DATABASE} over its snapshot join while this node is still receiving one`;

		after(() => teardownStarted(started));

		test('a joiner that arrives during the copy is copied to only once the copy has ended', async () => {
			const { leader, copyIntoLeader } = await startLeaderBehindItsMember(ctx, expected, started, {
				leaderEnv: {
					HARPER_TEST_COPY_COMMIT_DELAY_ONCE_DB: DATABASE,
					HARPER_TEST_COPY_COMMIT_DELAY_MS: PASS_MS,
					HARPER_TEST_COPY_PASS_SETTLE_WAIT_MS: 3_000,
				},
				copyTimeoutMs: PASS_MS + 60_000,
			});
			const { joinerCtx } = await startHeldJoiner(ctx, leader, started, JOIN_HOLD_MS);
			const joiner = joinerCtx.harper;

			const mark = await logMark(leader);
			const copied = copyIntoLeader();
			// a failure below must not leave this rejection unhandled
			copied.catch(() => {});
			await waitForLogLine(leader, `[test] delaying first base-copy commit by ${PASS_MS}ms for db "${DATABASE}"`);
			await waitForCondition(async () => (await readLogSince(leader, mark)).includes(ASKED_AGAIN), {
				timeoutMs: JOIN_HOLD_MS + 60_000,
				pollMs: 250,
				description: 'the leader to turn the joiner away while it is receiving the copy',
			});
			const during = await readLogSince(leader, mark);
			ok(during.includes(`${copyReason(joiner)}, and this node began receiving a base copy`), during.slice(-4000));
			ok(!during.includes(copyStartLine(joiner)), 'the leader began no copy to the joiner during its own');

			await copied;
			await waitForAvailable(joiner, 300_000);
			await waitForSameRows([leader, joiner], expected, 'the joiner to hold what the leader holds', 60_000);
			const leaderLog = await readLogSince(leader, mark);
			ok(leaderLog.includes(copyStartLine(joiner)), 'the leader sent the joiner a base copy once its own had ended');
			await assertLiveWritesReach(leader, joiner, expected);
		});
	}
);

suite(
	'Clone Node - a joiner that reached its leader through a relay first is still owed the copy (harper#5204)',
	{ timeout: 900_000 },
	(ctx) => {
		const expected = new Map();
		const started = [];

		after(() => teardownStarted(started));

		test('a joiner whose first news since its snapshot came through a relay is copied to once the leader is back', async () => {
			const { leaderCtx, leader, copyIntoLeader, removeMember } = await startLeaderBehindItsMember(
				ctx,
				expected,
				started
			);
			const relayCtx = await startCloneContext(ctx, leader);
			started.push(relayCtx);
			await waitForAvailable(relayCtx.harper);
			await put(leader, [{ id: 'before-join', value: 'from-leader' }]);
			await waitForCondition(async () => (await rows(relayCtx.harper)).has('before-join'), {
				timeoutMs: 60_000,
				description: 'the relay to follow the leader',
			});
			expected.set('before-join', 'from-leader');
			const joinerCtx = await startCloneContext(ctx, leader);
			started.push(joinerCtx);
			await waitForAvailable(joinerCtx.harper);
			await assertRestoredFromSnapshot(joinerCtx.harper, leader);

			// the idle leader has moved the joiner nowhere, and neither node may meet the member, whose rows must reach
			// the joiner through the leader alone
			await killHarper(joinerCtx);
			await killHarper(relayCtx);
			await copyIntoLeader();
			await removeMember();

			await startHarper(relayCtx, {
				config: nodeConfig(relayCtx.harper.hostname),
				env: { HARPER_NO_FLUSH_ON_EXIT: true },
			});
			await waitForAvailable(relayCtx.harper);
			await put(leader, [{ id: 'through-relay', value: 'from-leader' }]);
			expected.set('through-relay', 'from-leader');
			await waitForCondition(async () => (await rows(relayCtx.harper)).has('through-relay'), {
				timeoutMs: 60_000,
				description: 'the relay to follow the leader again',
			});
			ok(!(await readLog(leader)).includes(copyStartLine(joinerCtx.harper)), 'no copy was owed at the join');

			const { hostname } = leader;
			await killHarper(leaderCtx);
			const joinerConfig = nodeConfig(joinerCtx.harper.hostname, 'debug');
			// without this the joiner waits for its leader rather than ask the relay
			joinerConfig.replication.failover = true;
			await startHarper(joinerCtx, { config: joinerConfig, env: { HARPER_NO_FLUSH_ON_EXIT: true } });
			const joiner = joinerCtx.harper;
			await waitForMarkPresented(joiner);
			await waitForCondition(async () => (await rows(joiner)).has('through-relay'), {
				timeoutMs: 120_000,
				description: "the leader's write to reach the joiner through the relay",
			});
			ok(!(await rows(joiner)).has('member-new-0'), 'the relay had none of the rows the leader received by copy');

			await startHarper(leaderCtx, { config: nodeConfig(hostname), env: { HARPER_NO_FLUSH_ON_EXIT: true } });
			const restarted = withAdminAuthorization(leaderCtx.harper);
			await waitForSameRows([restarted, joiner], expected, 'the joiner to hold what the leader holds');
			const leaderLog = await readLog(restarted);
			ok(
				leaderLog.includes(`${copyReason(joiner)}, and this node began receiving a base copy`),
				leaderLog.slice(-4000)
			);
			ok(leaderLog.includes(copyStartLine(joiner)), 'the leader sent the joiner a base copy');
			await assertLiveWritesReach(restarted, joiner, expected);
		});
	}
);

suite(
	'Clone Node - a joiner that sends the leader a base copy is not copied back to (harper#5204)',
	{ timeout: 900_000 },
	(ctx) => {
		const expected = new Map();
		const started = [];
		const PASS_MS = 90_000;

		after(() => teardownStarted(started));

		test('the leader replays to a joiner whose own copy is all it received since the snapshot', async () => {
			// the leader holds the first commit of the copy it receives, which lands after the pass is recorded and
			// before the copy can finish and move the leader's log
			const leaderCtx = {
				name: ctx.name,
				harper: await startSeededLeader(ctx, expected, {
					env: {
						HARPER_TEST_COPY_COMMIT_DELAY_ONCE_DB: DATABASE,
						HARPER_TEST_COPY_COMMIT_DELAY_MS: PASS_MS,
						HARPER_TEST_COPY_PASS_SETTLE_WAIT_MS: 3_000,
					},
				}),
			};
			started.push(leaderCtx);
			const leader = leaderCtx.harper;
			await sleep(FIRST_FLOOR_MS);
			const mark = await logMark(leader);
			// a forced copy stands in for a log the joiner cannot answer from, so the leader receives a base copy
			const joinerCtx = await startCloneContext(ctx, leader, {
				env: { HARPER_TEST_FORCE_RETENTION_COPY_DATABASES: DATABASE },
			});
			started.push(joinerCtx);
			await waitForAvailable(joinerCtx.harper);
			await assertRestoredFromSnapshot(joinerCtx.harper, leader);
			const HELD = `[test] delaying first base-copy commit by ${PASS_MS}ms for db "${DATABASE}"`;
			await waitForLogLine(leader, HELD);
			const heldAt = lineTime(await readLogSince(leader, mark), HELD);

			// the joiner's first request may have reached the leader ahead of its copy; this one follows the pass, and
			// the leader has sent the joiner nothing that would move it off its join start
			await killHarper(joinerCtx);
			const margin = heldAt + PASS_MS - Date.now();
			ok(margin > 30_000, `the joiner must stop while the leader still holds its copy, with ${margin}ms left`);
			await startHarper(joinerCtx, {
				config: nodeConfig(joinerCtx.harper.hostname, 'debug'),
				env: { HARPER_NO_FLUSH_ON_EXIT: true },
			});
			const joiner = joinerCtx.harper;
			await waitForAvailable(joiner);
			await waitForMarkPresented(joiner);
			await assertLiveWritesReach(leader, joiner, expected);
			const leaderLog = await readLogSince(leader, mark);
			ok(!leaderLog.includes(copyReason(joiner)), leaderLog.slice(-4000));
			deepStrictEqual(count(leaderLog, copyStartLine(joiner)), 0, 'no base copy to the joiner');
		});
	}
);
