/**
 * Snapshot clones in clusters that hold older releases (harper#5119).
 *
 * - A cluster born on a previous release and upgraded in place: a node then joins it by snapshot, its writer is
 *   removed, and another node joins. Nothing on disk from the older release marks a route whole by copy, so a node
 *   joining after the writer left still copies to members that hold it: the stated rollout limit.
 * - A member that stays on a previous release while a node joins by snapshot: it applies no log answer, so it is
 *   copied to, and it reads a base copy that carries this build's COPY_START options.
 * - A member whose writer's copy marked it whole, rolled back to a previous release and forward again: the older
 *   release moved its route row without the mark, so once the writer leaves, a joiner copies to it.
 * - A node on this build cloned from a leader still on a previous release, which names its session cookies by the
 *   rule of its own release.
 *
 * HARPER_PRO_PREVIOUS_VERSION_PATHS lists previous installs (each `.../node_modules/@harperfast/harper-pro`),
 * separated by path.delimiter; one pair of suites runs per install. Unset, the file skips.
 */
import { suite, test, before, after } from 'node:test';
import { equal, ok } from 'node:assert';
import { readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { killHarper, startHarper } from '@harperfast/integration-testing';
import { logMark, readLog, readLogSince, sendOperation } from '../cluster/clusterShared.mjs';
import {
	DATABASE,
	assertReplayedTo,
	assertRestoredFromSnapshot,
	copyReasonLine,
	nodeConfig,
	put,
	replayLine,
	startClone,
	startCloneContext,
	startSeededLeader,
	teardownStarted,
	waitForAvailable,
	waitForFloorOf,
	waitForLogLine,
	waitForSameRows,
	withAdminAuthorization,
} from './snapshotShared.mjs';

const PREVIOUS_INSTALLS = (process.env.HARPER_PRO_PREVIOUS_VERSION_PATHS ?? '').split(delimiter).filter(Boolean);
const SHUTDOWN_GRACE_MS = 30_000;

const readVersion = (install) => JSON.parse(readFileSync(join(install, 'package.json'), 'utf8')).version;

function recorder(expected) {
	return (id, value) => {
		expected.set(id, value);
		return { id, value };
	};
}

async function assertRunning(node, version) {
	const info = await sendOperation(node, { operation: 'registration_info' });
	equal(info.version, version, `${node.hostname} should be running ${version}`);
}

/** Stops `node` cleanly and starts it again over the same data directory, on this build or on `harperBinPath`. */
async function upgradeInPlace(ctx, node, harperBinPath) {
	await killHarper({ harper: node }, { graceMs: SHUTDOWN_GRACE_MS });
	const nodeCtx = { name: ctx.name, harper: node };
	await startHarper(nodeCtx, {
		config: nodeConfig(node.hostname),
		...(harperBinPath && { harperBinPath }),
		// an older release asks before running over a newer release's data
		env: { HARPER_NO_FLUSH_ON_EXIT: true, ...(harperBinPath && { CONFIRM_DOWNGRADE: 'yes' }) },
	});
	return withAdminAuthorization(nodeCtx.harper);
}

if (PREVIOUS_INSTALLS.length === 0)
	suite('snapshot clones with older releases', { skip: 'HARPER_PRO_PREVIOUS_VERSION_PATHS is not set' }, () => {});

for (const install of PREVIOUS_INSTALLS) {
	const previousVersion = readVersion(install);
	const previousBin = join(install, 'dist', 'bin', 'harper.js');
	const currentVersion = readVersion(join(import.meta.dirname, '..', '..', '..'));

	suite(
		`a cluster born on ${previousVersion}, upgraded, then grown by snapshot (harper#5119)`,
		{ timeout: 1_200_000 },
		(ctx) => {
			const expected = new Map();
			const record = recorder(expected);
			const started = [];
			before(async () => {
				ctx.writer = await startSeededLeader(ctx, expected, { harperBinPath: previousBin });
				started.push(ctx.writer);
				ctx.member = await startClone(ctx, ctx.writer, { harperBinPath: previousBin });
				started.push(ctx.member);
				await waitForAvailable(ctx.member);
				await assertRunning(ctx.member, previousVersion);
				await put(ctx.writer, [record('before-upgrade', 'old')]);
				await waitForSameRows([ctx.writer, ctx.member], expected, `both ${previousVersion} nodes to agree`);
				started.length = 0;
				ctx.writer = await upgradeInPlace(ctx, ctx.writer);
				ctx.writerMark = await logMark(ctx.writer);
				ctx.member = await upgradeInPlace(ctx, ctx.member);
				started.push(ctx.writer, ctx.member);
			});
			after(() => teardownStarted(started));

			test('the upgraded nodes keep their rows and replicate new writes both ways', async () => {
				await assertRunning(ctx.writer, currentVersion);
				await assertRunning(ctx.member, currentVersion);
				await put(ctx.writer, [record('after-upgrade-writer', 'writer')]);
				await put(ctx.member, [record('after-upgrade-member', 'member')]);
				await waitForSameRows([ctx.writer, ctx.member], expected, 'the upgraded nodes to agree');
			});

			test('a node joining the upgraded cluster restores from a snapshot and replays to both', async () => {
				// an older release names no generation in its route rows, so the upgraded writer's first certificate must land
				await waitForFloorOf([ctx.member], ctx.writer);
				ctx.joiner = await startClone(ctx, ctx.member, { namedTo: [ctx.writer], logLevel: 'debug' });
				started.push(ctx.joiner);
				await waitForAvailable(ctx.joiner);
				await assertRestoredFromSnapshot(ctx.joiner, ctx.member);
				await put(ctx.joiner, [record('from-joiner', 'joiner')]);
				await waitForSameRows(
					[ctx.writer, ctx.member, ctx.joiner],
					expected,
					'the joiner and the upgraded nodes to agree'
				);
				await assertReplayedTo(ctx.joiner, [ctx.writer, ctx.member]);
			});

			test('after the writer leaves, a node still joins and converges, replaying only to members that hold the writer whole', async () => {
				// a node added after the upgrade of a cluster an older release formed never learns the original writer's record,
				// on main too, so it reaches the writer only through the member
				await waitForFloorOf([ctx.member], ctx.writer);
				await sendOperation(ctx.member, { operation: 'remove_node', hostname: ctx.writer.hostname });
				await killHarper({ harper: ctx.writer });
				started.splice(started.indexOf(ctx.writer), 1);
				const members = [ctx.member, ctx.joiner];
				const late = await startClone(ctx, ctx.joiner, { namedTo: members });
				started.push(late);
				await waitForAvailable(late);
				await assertRestoredFromSnapshot(late, ctx.joiner);
				await put(late, [record('from-late-joiner', 'late')]);
				await waitForSameRows([...members, late], expected, 'the late joiner and the members to agree');
				// an upgrade from 5.2 resyncs by a full copy, which the writer anchors on its own log and so marks the member
				// whole; otherwise the member's route began on the older release, which recorded no mark
				const writerCopiedAfterUpgrade = (await readLogSince(ctx.writer, ctx.writerMark)).includes(
					`Starting a base copy of ${DATABASE} to ${ctx.member.hostname}\n`
				);
				if (writerCopiedAfterUpgrade) await assertReplayedTo(late, [ctx.member]);
				else
					await waitForLogLine(
						late,
						copyReasonLine(ctx.member, `the requester does not hold the whole history of ${ctx.writer.hostname}`),
						'the late joiner to copy to the member born before the mark'
					);
			});
		}
	);

	suite(
		`a member left on ${previousVersion} while a node joins by snapshot (harper#5119)`,
		{ timeout: 1_200_000 },
		(ctx) => {
			const expected = new Map();
			const record = recorder(expected);
			const started = [];
			before(async () => {
				ctx.leader = await startSeededLeader(ctx, expected);
				started.push(ctx.leader);
				// an older release cloning this build reads a base copy with this build's COPY_START options
				const oldCtx = await startCloneContext(ctx, ctx.leader, { harperBinPath: previousBin });
				ctx.old = oldCtx.harper;
				started.push(ctx.old);
				await waitForAvailable(ctx.old);
				await assertRunning(ctx.old, previousVersion);
				await waitForSameRows(
					[ctx.leader, ctx.old],
					expected,
					`the ${previousVersion} member to hold the leader's rows`
				);
			});
			after(() => teardownStarted(started));

			test('the joiner restores from a snapshot and the older member, which applies no log answer, is copied to', async () => {
				ctx.joiner = await startClone(ctx, ctx.leader, { namedTo: [ctx.old] });
				started.push(ctx.joiner);
				await waitForAvailable(ctx.joiner);
				await assertRestoredFromSnapshot(ctx.joiner, ctx.leader);
				await put(ctx.joiner, [record('from-joiner', 'joiner')]);
				await put(ctx.old, [record('from-old', 'old')]);
				await waitForSameRows([ctx.leader, ctx.old, ctx.joiner], expected, 'all three to agree');
				const log = await readLog(ctx.joiner);
				ok(!log.includes(replayLine(ctx.old)), 'the joiner must not send a log answer to an older member');
			});

			test('the older member upgrades in place and keeps replicating', async () => {
				const index = started.indexOf(ctx.old);
				ctx.old = await upgradeInPlace(ctx, ctx.old);
				started[index] = ctx.old;
				await assertRunning(ctx.old, currentVersion);
				await put(ctx.old, [record('after-upgrade', 'upgraded')]);
				await put(ctx.joiner, [record('after-upgrade-joiner', 'joiner')]);
				await waitForSameRows([ctx.leader, ctx.old, ctx.joiner], expected, 'all three to agree after the upgrade');
			});
		}
	);

	suite(
		`a member rolled back to ${previousVersion} and forward again holds a removed writer by nothing (harper#5119)`,
		{ timeout: 1_200_000 },
		(ctx) => {
			const expected = new Map();
			const record = recorder(expected);
			const started = [];
			before(async () => {
				ctx.writer = await startSeededLeader(ctx, expected, { seeded: 0 });
				started.push(ctx.writer);
				ctx.replayed = await startClone(ctx, ctx.writer);
				started.push(ctx.replayed);
				await waitForAvailable(ctx.replayed);
				await put(
					ctx.writer,
					Array.from({ length: 200 }, (_, j) => record(`seed-${j}`, `writer-${j}`))
				);
				// the writer's own anchored copy marks this member whole
				ctx.copied = await startClone(ctx, ctx.writer, { env: { CLONE_SKIP_SNAPSHOT: 'true' } });
				started.push(ctx.copied);
				await waitForAvailable(ctx.copied);
				await waitForSameRows([ctx.writer, ctx.replayed, ctx.copied], expected, 'both members to hold the writer');
				await waitForFloorOf([ctx.copied], ctx.writer);
				const index = started.indexOf(ctx.copied);
				ctx.copied = await upgradeInPlace(ctx, ctx.copied, previousBin);
				started[index] = ctx.copied;
				await assertRunning(ctx.copied, previousVersion);
				await put(ctx.writer, [record('while-rolled-back', 'writer')]);
				await waitForSameRows([ctx.writer, ctx.copied], expected, `the ${previousVersion} member to take a write`);
				ctx.copied = await upgradeInPlace(ctx, ctx.copied);
				started[index] = ctx.copied;
				await assertRunning(ctx.copied, currentVersion);
				await put(ctx.writer, [record('after-roll-forward', 'writer')]);
				await waitForSameRows([ctx.writer, ctx.replayed, ctx.copied], expected, 'all three to agree');
				await waitForFloorOf([ctx.replayed, ctx.copied], ctx.writer);
				await sendOperation(ctx.replayed, { operation: 'remove_node', hostname: ctx.writer.hostname });
				await killHarper({ harper: ctx.writer });
			});
			after(() => teardownStarted(started));

			test('a node joining after the writer left copies to the member the older release wrote', async () => {
				const joiner = await startClone(ctx, ctx.replayed, { namedTo: [ctx.replayed, ctx.copied] });
				started.push(joiner);
				await waitForAvailable(joiner);
				await assertRestoredFromSnapshot(joiner, ctx.replayed);
				await waitForLogLine(
					joiner,
					copyReasonLine(ctx.copied, `the requester does not hold the whole history of ${ctx.writer.hostname}`),
					'the joiner to copy to the member rolled back and forward'
				);
				await put(joiner, [record('from-joiner', 'joiner')]);
				await waitForSameRows([ctx.replayed, ctx.copied, joiner], expected, 'every node to agree');
				await assertReplayedTo(joiner, [ctx.replayed]);
			});
		}
	);

	suite(`a node cloned from a leader still on ${previousVersion}`, { timeout: 600_000 }, (ctx) => {
		const expected = new Map();
		const started = [];
		before(async () => {
			ctx.leader = await startSeededLeader(ctx, expected, {
				seeded: 200,
				harperBinPath: previousBin,
				// a leader that trusts loopback would answer a clone whose session it refuses
				env: { AUTHENTICATION_AUTHORIZELOCAL: 'false' },
			});
			started.push(ctx.leader);
			await assertRunning(ctx.leader, previousVersion);
		});
		after(() => teardownStarted(started));

		test('the leader accepts the session the clone opens', async () => {
			const clone = await startClone(ctx, ctx.leader);
			started.push(clone);
			await waitForAvailable(clone);
			await waitForSameRows([clone], expected, 'the clone to hold every leader row');
			const log = await readLog(clone);
			ok(log.includes('Opened a leader session for the rest of the clone'), 'the clone must open a session');
			ok(!log.includes('refused the leader session'), 'the leader must accept it');
		});
	});
}
