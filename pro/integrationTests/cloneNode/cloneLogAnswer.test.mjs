import { suite, test, before, after } from 'node:test';
import { ok } from 'node:assert';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getNextAvailableLoopbackAddress, killHarper, startHarper } from '@harperfast/integration-testing';
import {
	readLog,
	readLogSince,
	logMark,
	restartNode,
	sendOperation,
	waitForCondition,
} from '../cluster/clusterShared.mjs';
import {
	ATTRIBUTES,
	DATABASE,
	TABLE,
	assertReplayedTo,
	assertRestoredFromSnapshot,
	cloneOptions,
	copyReasonLine,
	copySentLine,
	copyStartLine,
	nameToMembers,
	put,
	remove,
	replayLine,
	startClone,
	startCloneContext,
	startSeededLeader,
	teardownStarted,
	waitForAvailable,
	waitForCloneStatus,
	waitForCloneMarker,
	waitForFloorOf,
	waitForLogLine,
	waitForSameRows,
	whileWriting,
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

const RESTORED = `Restored database '${DATABASE}' from the leader's snapshot`;

function recorder(expected) {
	return (id, value) => {
		expected.set(id, value);
		return { id, value };
	};
}

async function startClusterWithMember(ctx, expected) {
	const leader = await startSeededLeader(ctx, expected);
	await sleep(FIRST_FLOOR_MS);
	const member = await startClone(ctx, leader);
	await waitForAvailable(member);
	await assertRestoredFromSnapshot(member, leader);
	return { leader, member };
}

/** The time a log line was written, from its leading ISO timestamp. */
function lineTime(log, index) {
	const start = log.lastIndexOf('\n', index) + 1;
	const time = Date.parse(log.slice(start, start + 24));
	ok(Number.isFinite(time), `no timestamp on log line: ${log.slice(start, start + 120)}`);
	return time;
}

suite(
	'Clone Node - nodes that joined by snapshot replay their log as the cluster changes (harper#5119)',
	{ timeout: 900_000 },
	(ctx) => {
		const expected = new Map();
		const record = recorder(expected);
		const started = [];

		before(async () => {
			Object.assign(ctx, await startClusterWithMember(ctx, expected));
			started.push(ctx.leader, ctx.member);
		});

		after(() => teardownStarted(started));

		test('a node joining a writing cluster replays its log to every member instead of being copied from', async () => {
			ctx.firstCtx = await whileWriting([ctx.leader, ctx.member], expected, async () => {
				const cloneCtx = await startCloneContext(ctx, ctx.leader, { namedTo: [ctx.leader, ctx.member] });
				started.push(cloneCtx);
				await waitForAvailable(cloneCtx.harper);
				return cloneCtx;
			});
			const first = ctx.firstCtx.harper;
			await assertRestoredFromSnapshot(first, ctx.leader);
			await put(first, [record('from-first', 'first'), record('seed-10', 'first-overwrote')]);
			await remove(first, ['seed-11']);
			expected.delete('seed-11');
			await waitForSameRows([ctx.leader, ctx.member, first], expected, 'the first joiner and the members to agree');
			await assertReplayedTo(first, [ctx.leader, ctx.member]);
		});

		test('after a drained removal, the next joiner replays to members that hold the removed node whole', async () => {
			const first = ctx.firstCtx.harper;
			await sendOperation(ctx.leader, { operation: 'remove_node', hostname: first.hostname });
			await killHarper(ctx.firstCtx);
			ctx.secondCtx = await startCloneContext(ctx, ctx.leader, { namedTo: [ctx.leader, ctx.member] });
			const second = ctx.secondCtx.harper;
			started.push(ctx.secondCtx);
			await waitForAvailable(second);
			await assertRestoredFromSnapshot(second, ctx.leader);
			await put(second, [record('from-second', 'second')]);
			await remove(second, ['seed-12']);
			expected.delete('seed-12');
			await waitForSameRows([ctx.leader, ctx.member, second], expected, 'the second joiner and the members to agree');
			await assertReplayedTo(second, [ctx.leader, ctx.member]);
		});

		test('after a forced removal of a stopped node, the next joiner still replays to every member', async () => {
			const second = ctx.secondCtx.harper;
			// the members can show they hold its whole history only from a floor it sent them
			await waitForFloorOf([ctx.leader, ctx.member], second);
			await killHarper(ctx.secondCtx);
			await sendOperation(ctx.leader, { operation: 'remove_node', hostname: second.hostname, force: true });
			const third = await startClone(ctx, ctx.leader, { namedTo: [ctx.leader, ctx.member] });
			started.push(third);
			await waitForAvailable(third);
			await assertRestoredFromSnapshot(third, ctx.leader);
			await put(third, [record('from-third', 'third')]);
			await remove(third, ['seed-13']);
			expected.delete('seed-13');
			await waitForSameRows([ctx.leader, ctx.member, third], expected, 'the third joiner and the members to agree');
			await assertReplayedTo(third, [ctx.leader, ctx.member]);
		});
	}
);

suite(
	'Clone Node - a base copy after a log answer holds the joiner whole by the copy, not by the answer (harper#5119)',
	{ timeout: 600_000 },
	(ctx) => {
		const expected = new Map();
		const record = recorder(expected);
		const started = [];

		before(async () => {
			Object.assign(ctx, await startClusterWithMember(ctx, expected));
			started.push(ctx.leader, ctx.member);
		});

		after(() => teardownStarted(started));

		test('a joiner forced to copy after its log answer is replayed to once it is removed, as its own copy held it whole', async () => {
			// stands in for a log purged below the join floor: the answer is announced, then the copy follows
			const cloneCtx = await startCloneContext(ctx, ctx.leader, {
				namedTo: [ctx.leader, ctx.member],
				env: { HARPER_TEST_FORCE_RETENTION_COPY_DATABASES: DATABASE },
			});
			const copied = cloneCtx.harper;
			started.push(cloneCtx);
			await waitForAvailable(copied);
			await assertRestoredFromSnapshot(copied, ctx.leader);
			// puts only: a base copy carries no deletion (harper#4860)
			await put(copied, [record('from-copied', 'copied')]);
			await waitForSameRows(
				[ctx.leader, ctx.member, copied],
				expected,
				'the forced-copy joiner and the members to agree'
			);
			for (const peer of [ctx.leader, ctx.member]) {
				await waitForLogLine(
					copied,
					copySentLine(peer),
					`${copied.hostname} to follow its answer to ${peer.hostname} with a copy`
				);
				ok(
					(await readLog(copied)).includes(
						`Replaying this node's log of ${DATABASE} to ${peer.hostname} from its snapshot join, with no base copy`
					),
					`${copied.hostname} did not announce a log answer to ${peer.hostname}`
				);
			}

			// a route is held whole only through a floor its origin certified after the copy
			await waitForFloorOf([ctx.leader, ctx.member], copied);
			await sendOperation(ctx.leader, { operation: 'remove_node', hostname: copied.hostname });
			await killHarper(cloneCtx);
			const next = await startClone(ctx, ctx.leader, { namedTo: [ctx.leader, ctx.member], logLevel: 'debug' });
			started.push(next);
			await waitForAvailable(next);
			await assertRestoredFromSnapshot(next, ctx.leader);
			await waitForSameRows([ctx.leader, ctx.member, next], expected, 'the next joiner and the members to agree');
			// the copy voided the answer's claim from the first entry; the copy anchored on the joiner's own log holds it whole
			await assertReplayedTo(next, [ctx.leader, ctx.member]);
		});
	}
);

suite('Clone Node - a member whose database was recreated is copied to (harper#5119)', { timeout: 600_000 }, (ctx) => {
	const expected = new Map();
	const record = recorder(expected);
	const started = [];

	before(async () => {
		Object.assign(ctx, await startClusterWithMember(ctx, expected));
		started.push(ctx.leader, ctx.member);
	});

	after(() => teardownStarted(started));

	test('a joiner does not leave out the writes of a member that lost them', async () => {
		await put(ctx.member, [record('member-own-1', 'member'), record('member-own-2', 'member')]);
		const joiner = await startClone(ctx, ctx.leader, { namedTo: [ctx.leader, ctx.member], logLevel: 'debug' });
		started.push(joiner);
		await waitForAvailable(joiner);
		await assertRestoredFromSnapshot(joiner, ctx.leader);
		await waitForSameRows([ctx.leader, ctx.member, joiner], expected, 'the joiner and the members to agree');
		await assertReplayedTo(joiner, [ctx.member]);

		const mark = await logMark(joiner);
		// drop_database goes to every node unless told otherwise
		await sendOperation(ctx.member, { operation: 'drop_database', database: DATABASE, replicated: false });
		const unlessCreated = (error) => {
			if (!/already exists/.test(error.message)) throw error;
		};
		await sendOperation(ctx.member, { operation: 'create_database', database: DATABASE }).catch(unlessCreated);
		await sendOperation(ctx.member, {
			operation: 'create_table',
			database: DATABASE,
			table: TABLE,
			primary_key: 'id',
			attributes: ATTRIBUTES,
		}).catch(unlessCreated);
		// the running replication workers keep the dropped database closed; a restart opens the new one
		await restartNode(ctx.member);
		await waitForSameRows([ctx.leader, ctx.member, joiner], expected, 'the recreated member to get every row back');
		// which gap the refusal names first depends on what the restarted member has reconnected to; a copy is owed either way
		const since = await waitForCondition(
			async () => {
				const text = await readLogSince(joiner, mark);
				return text.includes(copySentLine(ctx.member)) && text;
			},
			{ timeoutMs: 120_000, pollMs: 500, description: `${joiner.hostname} to copy back to the recreated member` }
		);
		ok(
			since.includes(copyReasonLine(ctx.member)),
			since
				.split('\n')
				.filter((line) => line.includes(ctx.member.hostname))
				.slice(-5)
				.join('\n')
		);
		ok(
			!since.includes(replayLine(ctx.member)),
			`${joiner.hostname} replayed to the recreated member instead of copying`
		);
	});
});

suite(
	'Clone Node - a peer that asks before the restore is proven waits for the proof (harper#5119)',
	{ timeout: 600_000 },
	(ctx) => {
		const expected = new Map();
		const record = recorder(expected);
		const started = [];

		before(async () => {
			Object.assign(ctx, await startClusterWithMember(ctx, expected));
			started.push(ctx.leader, ctx.member);
		});

		after(() => teardownStarted(started));

		async function joinAskedEarly(env) {
			const cloneCtx = await startCloneContext(ctx, ctx.leader, {
				logLevel: 'debug',
				env: { CLONE_SIMULATE_OWN_LOG_PROOF_DELAY_MS: 15_000, ...env },
			});
			const node = cloneCtx.harper;
			started.push(cloneCtx);
			await waitForLogLine(node, RESTORED);
			await nameToMembers(node.hostname, [ctx.member], { untilTried: false });
			await waitForAvailable(node);
			await assertRestoredFromSnapshot(node, ctx.leader);
			return node;
		}

		test('a request that arrives before the proof is answered from the log once the proof lands', async () => {
			const joiner = await joinAskedEarly({});
			const log = await readLog(joiner);
			ok(
				log.includes(`Waiting for this node's own-log proof of ${DATABASE} before answering ${ctx.member.hostname}`),
				`${ctx.member.hostname} did not ask ${joiner.hostname} before its proof`
			);
			await assertReplayedTo(joiner, [ctx.member]);
			await put(joiner, [record('from-waited', 'waited')]);
			await waitForSameRows([ctx.leader, ctx.member, joiner], expected, 'the joiner and the members to agree');
			ctx.waited = joiner;
		});

		test('a proof that does not land in time leaves the requester a copy', async () => {
			const joiner = await joinAskedEarly({ HARPER_TEST_OWN_LOG_PROOF_WAIT_MS: 2_000 });
			await waitForLogLine(
				joiner,
				copyReasonLine(ctx.member, 'its log is not proven to hold every write it made'),
				`${joiner.hostname} to refuse ${ctx.member.hostname} an answer from an unproven log`
			);
			await waitForLogLine(joiner, copySentLine(ctx.member), `${joiner.hostname} to copy to ${ctx.member.hostname}`);
			await put(joiner, [record('from-timed-out', 'timed-out')]);
			await waitForSameRows(
				[ctx.leader, ctx.member, ctx.waited, joiner],
				expected,
				'every node to agree after the timed-out wait'
			);
		});
	}
);

suite(
	'Clone Node - a clone stopped mid-setup restarts and still answers from its log (harper#5119)',
	{ timeout: 900_000 },
	(ctx) => {
		const expected = new Map();
		const record = recorder(expected);
		const started = [];

		before(async () => {
			Object.assign(ctx, await startClusterWithMember(ctx, expected));
			started.push(ctx.leader, ctx.member);
		});

		after(() => teardownStarted(started));

		// a restarted node logs to a new file where the run keeps logs, so only what it logged since is checked
		const copyRequestTo = (peer) => `Requesting full copy of database ${DATABASE} from ws://${peer.hostname}:`;

		/** Starts a clone with `env`, stops it once `stage()` passes, and restarts it without the test hooks. */
		async function stopAndResume(env, stage) {
			const cloneCtx = await startCloneContext(ctx, ctx.leader, { env });
			started.push(cloneCtx);
			await stage(cloneCtx.harper);
			await killHarper(cloneCtx);
			const mark = await logMark(cloneCtx.harper);
			await startHarper(cloneCtx, await cloneOptions(ctx.leader, cloneCtx.harper.hostname));
			await waitForAvailable(cloneCtx.harper);
			return { node: cloneCtx.harper, resumed: await readLogSince(cloneCtx.harper, mark) };
		}

		async function joinsTheMember(node, id) {
			await nameToMembers(node.hostname, [ctx.member], { untilTried: false });
			await put(node, [record(id, node.hostname)]);
			await waitForSameRows([ctx.leader, ctx.member, node], expected, `${node.hostname} and the members to agree`);
			await assertReplayedTo(node, [ctx.member]);
		}

		test('stopped while downloading the snapshot, it restores it on the next start', async () => {
			const { node, resumed } = await stopAndResume({ CLONE_SIMULATE_SNAPSHOT_DOWNLOAD_DELAY_MS: 60_000 }, (node) =>
				waitForLogLine(node, `Holding the snapshot download of '${DATABASE}'`)
			);
			ok(resumed.includes(RESTORED), resumed);
			await assertRestoredFromSnapshot(node, ctx.leader);
			await joinsTheMember(node, 'from-download-resumed');
		});

		test('stopped after the restore, before joining the leader, it keeps the restored database', async () => {
			const { node, resumed } = await stopAndResume({ CLONE_SIMULATE_AFTER_SNAPSHOT_DELAY_MS: 60_000 }, (node) =>
				waitForLogLine(node, RESTORED)
			);
			ok(resumed.includes(`Database '${DATABASE}' was already restored from the leader's snapshot`), resumed);
			ok(!resumed.includes(copyRequestTo(ctx.leader)), resumed);
			await assertReplayedTo(node, [ctx.leader]);
			await joinsTheMember(node, 'from-restore-resumed');
		});

		test('stopped after joining the leader, before setup finished, it resumes and proves the restore', async () => {
			const { node, resumed } = await stopAndResume({ CLONE_SIMULATE_SETUP_DELAY_MS: 60_000 }, (node) =>
				waitForCloneMarker(
					node.dataRootDir,
					(marker) => marker.replicationEstablished && !marker.setupComplete,
					'replication established with setup pending'
				)
			);
			ok(resumed.includes('Clone sync already in progress'), resumed);
			ok(!resumed.includes(copyRequestTo(ctx.leader)), resumed);
			await joinsTheMember(node, 'from-setup-resumed');
		});
	}
);

suite(
	'Clone Node - a joiner waits out a source still receiving a base copy, then restores (harper#5119)',
	{ timeout: 900_000 },
	(ctx) => {
		const expected = new Map();
		const started = [];
		const WAITING = `Database '${DATABASE}' cannot be restored from the leader's snapshot yet`;

		before(async () => {
			// holds the leader's first base-copy commit open, so its copy pass stays live that long
			ctx.leader = await startSeededLeader(ctx, expected, {
				env: { HARPER_TEST_COPY_COMMIT_DELAY_ONCE_DB: DATABASE, HARPER_TEST_COPY_COMMIT_DELAY_MS: 90_000 },
			});
			started.push(ctx.leader);
			await sleep(FIRST_FLOOR_MS);
			// a forced copy stands in for a log the member cannot answer from, so the leader receives a base copy
			const memberCtx = await startCloneContext(ctx, ctx.leader, {
				env: { HARPER_TEST_FORCE_RETENTION_COPY_DATABASES: DATABASE },
			});
			started.push(memberCtx);
			ctx.member = memberCtx.harper;
			await waitForAvailable(ctx.member);
			await waitForLogLine(ctx.leader, `[test] delaying first base-copy commit by 90000ms for db "${DATABASE}"`);
		});

		after(() => teardownStarted(started));

		test('a joiner whose wait runs out stops setup without copying', async () => {
			const cloneCtx = await startCloneContext(ctx, ctx.leader, {
				env: { CLONE_SIMULATE_SNAPSHOT_WAIT_LIMIT_MS: 5_000 },
			});
			started.push(cloneCtx);
			ctx.gaveUp = cloneCtx;
			const node = cloneCtx.harper;
			await waitForLogLine(node, `Could not restore database '${DATABASE}' from the leader's snapshot in`);
			const log = await readLog(node);
			ok(log.includes(WAITING) && log.includes('receiving a base copy'), log);
			ok(!log.includes('copying instead'), log);
			ok(!log.includes(`Requesting full copy of database ${DATABASE} `), log);
			const status = await sendOperation(node, { operation: 'get_status', id: 'availability' });
			ok(status?.status !== 'Available', JSON.stringify(status));
			const clone = await waitForCloneStatus(node, (found) => found.status === 'Failed', 'report Failed');
			ok(clone.message.includes(`Could not restore database '${DATABASE}'`), JSON.stringify(clone));
			ok(clone.databases[DATABASE].reason.includes('receiving a base copy'), JSON.stringify(clone));
			await killHarper(cloneCtx);
		});

		test('a joiner waits for the source to finish its copy and restores from its snapshot', async () => {
			const joiner = await startClone(ctx, ctx.leader);
			started.push(joiner);
			await waitForLogLine(joiner, WAITING);
			ok((await readLog(joiner)).includes('receiving a base copy'));
			const waiting = await waitForCloneStatus(
				joiner,
				(found) => found.databases?.[DATABASE]?.state === 'waiting',
				'report the wait'
			);
			ok(waiting.status === 'Cloning' && waiting.step === 'snapshots', JSON.stringify(waiting));
			ok(waiting.databases[DATABASE].reason.includes('receiving a base copy'), JSON.stringify(waiting));
			await waitForAvailable(joiner, 300_000);
			await assertRestoredFromSnapshot(joiner, ctx.leader);
			await waitForSameRows([ctx.leader, ctx.member, joiner], expected, 'the waiting joiner and the members to agree');
		});

		test('the joiner that gave up restores from the snapshot on its next start', async () => {
			const mark = await logMark(ctx.gaveUp.harper);
			await startHarper(ctx.gaveUp, await cloneOptions(ctx.leader, ctx.gaveUp.harper.hostname));
			// a start replaces the node object on its context
			const node = ctx.gaveUp.harper;
			await waitForAvailable(node);
			ok((await readLogSince(node, mark)).includes(RESTORED));
			await waitForSameRows([ctx.leader, ctx.member, node], expected, 'the resumed joiner and the members to agree');
		});
	}
);

suite(
	'Clone Node - a source left with a base copy its sender never finished still serves snapshots (harper#5119)',
	{ timeout: 900_000 },
	(ctx) => {
		const expected = new Map();
		const started = [];
		const DELAY_MS = 15_000;

		before(async () => {
			ctx.leader = await startSeededLeader(ctx, expected, {
				env: { HARPER_TEST_COPY_COMMIT_DELAY_ONCE_DB: DATABASE, HARPER_TEST_COPY_COMMIT_DELAY_MS: DELAY_MS },
			});
			started.push(ctx.leader);
			await sleep(FIRST_FLOOR_MS);
			const senderCtx = await startCloneContext(ctx, ctx.leader, {
				env: { HARPER_TEST_FORCE_RETENTION_COPY_DATABASES: DATABASE },
			});
			started.push(senderCtx);
			await waitForLogLine(ctx.leader, `[test] delaying first base-copy commit by ${DELAY_MS}ms for db "${DATABASE}"`);
			// the sender goes for good while the leader holds its copy's first commit: that pass never settles
			const sender = senderCtx.harper;
			await killHarper(senderCtx);
			await sendOperation(ctx.leader, { operation: 'remove_node', hostname: sender.hostname, force: true });
			await sleep(DELAY_MS + 5_000);
		});

		after(() => teardownStarted(started));

		test('a joiner restores from the snapshot without waiting', async () => {
			const mark = await logMark(ctx.leader);
			const joiner = await startClone(ctx, ctx.leader);
			started.push(joiner);
			await waitForAvailable(joiner);
			await assertRestoredFromSnapshot(joiner, ctx.leader);
			const joinerLog = await readLog(joiner);
			ok(!joinerLog.includes('cannot be restored from the leader'), joinerLog);
			const leaderLog = await readLogSince(ctx.leader, mark);
			const found = leaderLog.match(
				new RegExp(
					`Snapshot of '${DATABASE}' for a joining node holds (\\d+) base copies that stopped before finishing \\((\\d+) with a resume cursor\\)`
				)
			);
			ok(found && Number(found[1]) >= 1, `the leader held no dead copy: ${leaderLog.slice(-4000)}`);
			await waitForSameRows([ctx.leader, joiner], expected, 'the joiner and the leader to agree');
		});
	}
);

suite(
	'Clone Node - nodes joining at the same moment replay their logs to the cluster and to each other (harper#5119)',
	{ timeout: 900_000 },
	(ctx) => {
		const expected = new Map();
		const record = recorder(expected);
		const started = [];

		before(async () => {
			Object.assign(ctx, await startClusterWithMember(ctx, expected));
			started.push(ctx.leader, ctx.member);
		});

		after(() => teardownStarted(started));

		test('three nodes cloning one leader at once each restore its snapshot, and no node copies to another', async () => {
			const members = [ctx.leader, ctx.member];
			const hostnames = [];
			for (let i = 0; i < 3; i++) hostnames.push(await getNextAvailableLoopbackAddress());
			for (const hostname of hostnames) await nameToMembers(hostname, members);
			const marks = await Promise.all(members.map((node) => logMark(node)));
			const joiners = await whileWriting(members, expected, () =>
				Promise.all(
					hostnames.map(async (hostname) => {
						const cloneCtx = { name: ctx.name, harper: { hostname } };
						await startHarper(cloneCtx, await cloneOptions(ctx.leader, hostname));
						started.push(cloneCtx);
						await waitForAvailable(cloneCtx.harper);
						return cloneCtx.harper;
					})
				)
			);
			for (const joiner of joiners) await assertRestoredFromSnapshot(joiner, ctx.leader);
			for (const [index, joiner] of joiners.entries()) {
				await put(joiner, [record(`from-joiner-${index}`, joiner.hostname)]);
				await remove(joiner, [`seed-${20 + index}`]);
				expected.delete(`seed-${20 + index}`);
			}
			const everyone = [...members, ...joiners];
			await waitForSameRows(everyone, expected, 'the joiners and the members to agree');
			for (const joiner of joiners)
				await assertReplayedTo(
					joiner,
					everyone.filter((node) => node !== joiner)
				);
			const logs = [
				...(await Promise.all(members.map((node, index) => readLogSince(node, marks[index])))),
				...(await Promise.all(joiners.map((node) => readLog(node)))),
			];
			for (const [index, log] of logs.entries())
				ok(
					!log.includes(`Starting a base copy of ${DATABASE} to `),
					`${everyone[index].hostname} began a base copy of ${DATABASE}`
				);
		});
	}
);

suite(
	'Clone Node - a joiner that is copied to at its join still replays its log to the members (harper#5119)',
	{ timeout: 900_000 },
	(ctx) => {
		const expected = new Map();
		const record = recorder(expected);
		const started = [];

		before(async () => {
			Object.assign(ctx, await startClusterWithMember(ctx, expected));
			started.push(ctx.leader, ctx.member);
		});

		after(() => teardownStarted(started));

		test('a copy arriving from a sibling joiner does not turn its answers to the members into copies', async () => {
			const members = [ctx.leader, ctx.member];
			const [joinerName, siblingName] = [
				await getNextAvailableLoopbackAddress(),
				await getNextAvailableLoopbackAddress(),
			];
			for (const hostname of [joinerName, siblingName]) await nameToMembers(hostname, members);
			const joinerCtx = { name: ctx.name, harper: { hostname: joinerName } };
			const siblingCtx = { name: ctx.name, harper: { hostname: siblingName } };
			// the members' requests wait until the sibling's copy into the joiner has started, and it stays open
			const joinerOptions = await cloneOptions(ctx.leader, joinerName, {
				env: {
					HARPER_TEST_LOG_ANSWER_DELAY_MS: '10000',
					HARPER_TEST_COPY_COMMIT_DELAY_ONCE_DB: DATABASE,
					HARPER_TEST_COPY_COMMIT_DELAY_MS: '45000',
				},
			});
			// stands in for any reason a peer copies to the joiner, such as a writer that left before this build
			const siblingOptions = await cloneOptions(ctx.leader, siblingName, {
				env: { HARPER_TEST_FORCE_RETENTION_COPY_DATABASES: DATABASE },
			});
			const starts = await Promise.allSettled([
				startHarper(joinerCtx, joinerOptions),
				startHarper(siblingCtx, siblingOptions),
			]);
			// only a node whose start succeeded is torn down; a failed start reports its own error
			for (const [index, outcome] of starts.entries()) {
				if (outcome.status === 'fulfilled') started.push([joinerCtx, siblingCtx][index]);
			}
			for (const outcome of starts) if (outcome.status === 'rejected') throw outcome.reason;
			const [joiner, sibling] = [joinerCtx.harper, siblingCtx.harper];
			await Promise.all([waitForAvailable(joiner), waitForAvailable(sibling)]);
			await assertRestoredFromSnapshot(joiner, ctx.leader);
			await waitForLogLine(sibling, copyStartLine(joiner), `${sibling.hostname} to copy to ${joiner.hostname}`);
			await put(joiner, [record('from-joiner', 'joiner')]);
			await waitForSameRows([...members, joiner, sibling], expected, 'the joiners and the members to agree');
			await assertReplayedTo(joiner, members, 120_000);
			// an answer sent before the copy opened, or after it settled, would pass without the fix: each must fall
			// inside the 45 s the first commit is held
			const log = await readLog(joiner);
			const copyOpen = log.indexOf(`[test] delaying first base-copy commit by 45000ms for db "${DATABASE}"`);
			ok(copyOpen >= 0, `the sibling's copy into ${joiner.hostname} never reached its first commit`);
			const openedAt = lineTime(log, copyOpen);
			const heldUntil = openedAt + 45_000;
			for (const member of members) {
				const answered = log.indexOf(replayLine(member));
				// file order alone could pass a line another thread stamped earlier and wrote later
				ok(
					answered > copyOpen && lineTime(log, answered) >= openedAt,
					`${joiner.hostname} answered ${member.hostname} before the sibling's copy was open`
				);
				ok(
					lineTime(log, answered) < heldUntil,
					`${joiner.hostname} answered ${member.hostname} only after the sibling's copy could have settled`
				);
			}
		});
	}
);

for (const [build, env, reason, copyLine] of [
	[
		'a build that certifies floors but predates log answers (simulated by omitting the capability)',
		{ HARPER_TEST_OMIT_LOG_ANSWER_CAPABILITY: '1' },
		'the requester does not apply a log answer',
		copySentLine,
	],
	[
		'a build that sends no capabilities (simulated by omitting them), which is only shown the copy starting',
		{ HARPER_TEST_OMIT_REPLICATION_CAPABILITIES: '1' },
		'the requester cannot record a position without a copy',
		// it gets the legacy copy, which the joiner's worker restart during setup can cut short
		copyStartLine,
	],
])
	suite(`Clone Node - a member on ${build} is copied to (harper#5119)`, { timeout: 900_000 }, (ctx) => {
		const expected = new Map();
		const record = recorder(expected);
		const started = [];

		before(async () => {
			ctx.leader = await startSeededLeader(ctx, expected);
			started.push(ctx.leader);
			await sleep(FIRST_FLOOR_MS);
			// it joined the way such a build does, by copying every row
			ctx.older = await startClone(ctx, ctx.leader, { env: { ...env, CLONE_SKIP_SNAPSHOT: 'true' } });
			started.push(ctx.older);
			await waitForAvailable(ctx.older);
			const copied = await waitForCloneStatus(ctx.older, (found) => found.status === 'Complete', 'report Complete');
			ok(
				copied.snapshotsSkipped === 'CLONE_SKIP_SNAPSHOT is set' && !copied.databases[DATABASE],
				JSON.stringify(copied)
			);
		});

		after(() => teardownStarted(started));

		test('a node joining by snapshot starts a copy to it, replays to the leader, and every node agrees', async () => {
			const members = [ctx.leader, ctx.older];
			const joinerCtx = await whileWriting(members, expected, async () => {
				const cloneCtx = await startCloneContext(ctx, ctx.leader, { namedTo: members });
				started.push(cloneCtx);
				await waitForAvailable(cloneCtx.harper);
				return cloneCtx;
			});
			const joiner = joinerCtx.harper;
			await assertRestoredFromSnapshot(joiner, ctx.leader);
			await waitForLogLine(joiner, copyReasonLine(ctx.older, reason));
			await waitForLogLine(joiner, copyLine(ctx.older));
			await put(joiner, [record('from-joiner', 'joiner')]);
			// A copy sends no deletions (harper#4860), so a delete is safe only once the copy has finished; a legacy
			// copy cut short by the worker restart starts again at a time this test cannot see.
			if (copyLine === copySentLine) {
				await remove(joiner, ['seed-30']);
				expected.delete('seed-30');
			}
			await waitForSameRows([ctx.leader, ctx.older, joiner], expected, 'the joiner and both members to agree');
			await assertReplayedTo(joiner, [ctx.leader]);
			ok(
				!(await readLog(joiner)).includes(replayLine(ctx.older)),
				`${joiner.hostname} replayed its log to ${ctx.older.hostname}`
			);
			await put(joiner, [record('after-copy', 'joiner')]);
			await waitForSameRows(
				[ctx.leader, ctx.older, joiner],
				expected,
				"the joiner's later write to reach both members"
			);
		});
	});

suite(
	'Clone Node - a copy whose tail falls back holds the removed writer by nothing (harper#5119)',
	{ timeout: 600_000 },
	(ctx) => {
		const expected = new Map();
		const record = recorder(expected);
		const started = [];

		before(async () => {
			ctx.writer = await startSeededLeader(ctx, expected, {
				seeded: 0,
				env: { HARPER_TEST_FAIL_TAIL_AFTER_COPY: '1' },
			});
			started.push(ctx.writer);
			await sleep(FIRST_FLOOR_MS);
			ctx.replayed = await startClone(ctx, ctx.writer);
			started.push(ctx.replayed);
			await waitForAvailable(ctx.replayed);
			await put(
				ctx.writer,
				Array.from({ length: 500 }, (_, j) => record(`seed-${j}`, `writer-${j}`))
			);
			ctx.copied = await startClone(ctx, ctx.writer, { env: { CLONE_SKIP_SNAPSHOT: 'true' } });
			started.push(ctx.copied);
			await waitForAvailable(ctx.copied);
			await waitForLogLine(
				ctx.writer,
				'the resume boundary failed while tailing; falling back to a timestamp resume',
				'the writer to fall back from the copy’s anchor'
			);
			await put(ctx.writer, [record('after-fallback', 'writer')]);
			await waitForSameRows([ctx.writer, ctx.replayed, ctx.copied], expected, 'both members to hold the writer');
			await waitForFloorOf([ctx.replayed, ctx.copied], ctx.writer);
			await sendOperation(ctx.replayed, { operation: 'remove_node', hostname: ctx.writer.hostname });
			await killHarper({ harper: ctx.writer });
		});

		after(() => teardownStarted(started));

		test('a node joining after the writer left copies to the member whose copy the tail never proved', async () => {
			const members = [ctx.replayed, ctx.copied];
			const joiner = await startClone(ctx, ctx.replayed, { namedTo: members });
			started.push(joiner);
			await waitForAvailable(joiner);
			await assertRestoredFromSnapshot(joiner, ctx.replayed);
			await waitForLogLine(
				joiner,
				copyReasonLine(ctx.copied, `the requester does not hold the whole history of ${ctx.writer.hostname}`),
				'the joiner to refuse a log answer to the member whose copy was never proven whole'
			);
			await put(joiner, [record('from-joiner', 'joiner')]);
			await waitForSameRows([...members, joiner], expected, 'the joiner and both members to agree');
			await assertReplayedTo(joiner, [ctx.replayed]);
		});
	}
);

suite(
	'Clone Node - a joiner replays to members that hold a removed writer by copy and replay (harper#5119)',
	{ timeout: 900_000 },
	(ctx) => {
		const expected = new Map();
		const record = recorder(expected);
		const started = [];

		before(async () => {
			ctx.writer = await startSeededLeader(ctx, expected, { seeded: 0 });
			started.push(ctx.writer);
			await sleep(FIRST_FLOOR_MS);
			// one member holds the writer's rows only by replay, the other by a row copy
			ctx.replayed = await startClone(ctx, ctx.writer);
			started.push(ctx.replayed);
			await waitForAvailable(ctx.replayed);
			for (let i = 0; i < 2_000; i += 500)
				await put(
					ctx.writer,
					Array.from({ length: 500 }, (_, j) => record(`seed-${i + j}`, `writer-${i + j}`))
				);
			ctx.copied = await startClone(ctx, ctx.writer, { env: { CLONE_SKIP_SNAPSHOT: 'true' } });
			started.push(ctx.copied);
			await waitForAvailable(ctx.copied);
			await waitForSameRows([ctx.writer, ctx.replayed, ctx.copied], expected, 'both members to hold the writer');
			await waitForFloorOf([ctx.replayed, ctx.copied], ctx.writer);
			await sendOperation(ctx.replayed, { operation: 'remove_node', hostname: ctx.writer.hostname });
			await killHarper({ harper: ctx.writer });
		});

		after(() => teardownStarted(started));

		test('a node joining after the writer left replays its log to every member', async () => {
			const members = [ctx.replayed, ctx.copied];
			const joiner = await startClone(ctx, ctx.replayed, { namedTo: members });
			ctx.joiner = joiner;
			started.push(joiner);
			await waitForAvailable(joiner);
			await assertRestoredFromSnapshot(joiner, ctx.replayed);
			await put(joiner, [record('from-joiner', 'joiner')]);
			await waitForSameRows([...members, joiner], expected, 'the joiner and both members to agree');
			await assertReplayedTo(joiner, members);
		});

		test("a member that holds the writer only by another member's copy is copied to, and converges", async () => {
			// joins after the writer left, so the writer never copied to it: its writer rows came from another member
			ctx.relayCopied = await startClone(ctx, ctx.replayed, { env: { CLONE_SKIP_SNAPSHOT: 'true' } });
			started.push(ctx.relayCopied);
			await waitForAvailable(ctx.relayCopied);
			const members = [ctx.replayed, ctx.copied, ctx.joiner];
			await waitForSameRows([...members, ctx.relayCopied], expected, 'the relay-copied member to hold every row');
			const next = await startClone(ctx, ctx.replayed, { namedTo: [...members, ctx.relayCopied] });
			started.push(next);
			await waitForAvailable(next);
			// refused by whichever check sees it first: no route of its own to the writer, or no whole history of it
			await waitForLogLine(
				next,
				copyReasonLine(ctx.relayCopied),
				'the next joiner to refuse a log answer to the member whose writer rows came from another member'
			);
			await waitForLogLine(next, copyStartLine(ctx.relayCopied), 'the next joiner to copy to that member');
			await put(next, [record('from-next', 'next')]);
			await waitForSameRows([...members, ctx.relayCopied, next], expected, 'every node to agree');
			await assertReplayedTo(next, members);
		});

		test('two nodes joining at once after the writer left replay to the marked members and to each other', async () => {
			const members = [ctx.replayed, ctx.copied, ctx.joiner];
			const [first, second] = await Promise.all([
				startClone(ctx, ctx.replayed, { namedTo: [...members, ctx.relayCopied] }),
				startClone(ctx, ctx.copied, { namedTo: [...members, ctx.relayCopied] }),
			]);
			started.push(first, second);
			await Promise.all([waitForAvailable(first), waitForAvailable(second)]);
			await assertRestoredFromSnapshot(first, ctx.replayed);
			await assertRestoredFromSnapshot(second, ctx.copied);
			await put(first, [record('from-first', 'first')]);
			await put(second, [record('from-second', 'second')]);
			await waitForSameRows(
				[...members, ctx.relayCopied, first, second],
				expected,
				'both new nodes and every member to agree'
			);
			await assertReplayedTo(first, [...members, second]);
			await assertReplayedTo(second, [...members, first]);
		});
	}
);
