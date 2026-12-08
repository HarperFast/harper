/**
 * Coverage for the clone sync monitor. Completion = every database's received version reaches the
 * leader's target — or, when the leader reports no target for a database (empty, or a RocksDB
 * leader whose describe omits last_updated_record, harper#2091), any positive received version,
 * which only the sender's final copy end_txn can produce (#655). Failure is stall-based (the copy
 * freezes the version watermark, so a total-time cap would fail any clone larger than the timeout
 * allows): the deadline slides forward only on arrivals for databases still pending, so a
 * synced-but-busy database cannot mask a wedged copy.
 */
import assert from 'node:assert/strict';
import { checkSyncStatus, monitorSyncLoop } from '#src/pro/cloneNode/syncMonitor';

const LEADER_URL = 'wss://leader:9933';
const noopLog = () => {};

// The same shape cluster_status emits: asDate() formats arrival stamps as UTC strings.
const utc = (ms) => new Date(ms).toUTCString();

function statusResponse(sockets) {
	return {
		connections: [{ name: 'leader', url: LEADER_URL, database_sockets: sockets }],
	};
}

describe('checkSyncStatus', () => {
	it('reports complete when every database meets its target', async () => {
		const result = await checkSyncStatus(
			{ system: 1000, data: 2000 },
			async () =>
				statusResponse([
					{ database: 'system', lastReceivedVersion: 1500, lastReceivedLocalTime: utc(5000) },
					{ database: 'data', lastReceivedVersion: 2500, lastReceivedLocalTime: utc(7000) },
				]),
			LEADER_URL,
			noopLog
		);
		assert.deepEqual(result, { syncComplete: true, latestReceivedMs: 0, socketDatabases: new Set(['system', 'data']) });
	});

	it('reports incomplete when any database is behind its target', async () => {
		const result = await checkSyncStatus(
			{ system: 1000, data: 2000 },
			async () =>
				statusResponse([
					{ database: 'system', lastReceivedVersion: 1500, lastReceivedLocalTime: utc(5000) },
					{ database: 'data', lastReceivedVersion: 1999, lastReceivedLocalTime: utc(7000) },
				]),
			LEADER_URL,
			noopLog
		);
		assert.deepEqual(result, {
			syncComplete: false,
			latestReceivedMs: 7000,
			socketDatabases: new Set(['system', 'data']),
		});
	});

	it('scans every socket for arrival stamps instead of returning on the first laggard', async () => {
		const result = await checkSyncStatus(
			{ system: 1000, data: 2000 },
			async () =>
				statusResponse([
					{ database: 'system', lastReceivedVersion: undefined, lastReceivedLocalTime: utc(4000) },
					{ database: 'data', lastReceivedVersion: 1, lastReceivedLocalTime: utc(9000) },
				]),
			LEADER_URL,
			noopLog
		);
		assert.deepEqual(result, {
			syncComplete: false,
			latestReceivedMs: 9000,
			socketDatabases: new Set(['system', 'data']),
		});
	});

	it('treats a socket without a target as pending until its watermark is positive', async () => {
		// A no-target database is a real pending copy, not an ignorable socket: its arrivals slide
		// the stall deadline, and only the final copy end_txn (positive watermark) completes it.
		const result = await checkSyncStatus(
			{ system: 1000 },
			async () =>
				statusResponse([
					{ database: 'system', lastReceivedVersion: 500, lastReceivedLocalTime: utc(1000) },
					{ database: 'untracked', lastReceivedLocalTime: utc(8000) },
				]),
			LEADER_URL,
			noopLog
		);
		assert.deepEqual(result, {
			syncComplete: false,
			latestReceivedMs: 8000,
			socketDatabases: new Set(['system', 'untracked']),
		});
	});

	it('does not pass vacuously when every target is missing (#655 regression)', async () => {
		// The RocksDB describe path reports last_updated_record for no table (harper#2091), so every
		// clone target is 0. Skipping 0-target databases made the first poll succeed with zero
		// verification, marking the clone Available seconds into a multi-GB copy.
		const result = await checkSyncStatus(
			{ system: 0, data: 0 },
			async () =>
				statusResponse([
					{ database: 'system', lastReceivedVersion: undefined },
					{ database: 'data', lastReceivedVersion: undefined },
				]),
			LEADER_URL,
			noopLog
		);
		assert.equal(result.syncComplete, false);
	});

	it('completes a no-target database once the final copy end_txn advances its watermark', async () => {
		const copyStartTime = 1785939110564;
		const result = await checkSyncStatus(
			{ system: 0, data: 0 },
			async () =>
				statusResponse([
					{ database: 'system', lastReceivedVersion: copyStartTime, lastReceivedLocalTime: utc(copyStartTime) },
					{ database: 'data', lastReceivedVersion: copyStartTime, lastReceivedLocalTime: utc(copyStartTime) },
				]),
			LEADER_URL,
			noopLog
		);
		assert.deepEqual(result, { syncComplete: true, latestReceivedMs: 0, socketDatabases: new Set(['system', 'data']) });
	});

	it('holds completion while a target database has no socket yet', async () => {
		// The system DB's small copy can finish before the data databases' subscriptions have even
		// registered with the main thread; a lone early socket must not complete the check.
		const result = await checkSyncStatus(
			{ system: 1000, data: 2000 },
			async () => statusResponse([{ database: 'system', lastReceivedVersion: 1500, lastReceivedLocalTime: utc(1000) }]),
			LEADER_URL,
			noopLog
		);
		assert.equal(result.syncComplete, false);
	});

	it('completes without a socket for a database outside requiredSocketDatabases (v4 leader)', async () => {
		// A legacy (v4) leader never replicates the system database: system sits in the targets
		// (added unconditionally) but its socket never appears, and must not wedge the clone.
		const result = await checkSyncStatus(
			{ system: 1000, data: 2000 },
			async () => statusResponse([{ database: 'data', lastReceivedVersion: 2500, lastReceivedLocalTime: utc(3000) }]),
			LEADER_URL,
			noopLog,
			['data']
		);
		assert.deepEqual(result, { syncComplete: true, latestReceivedMs: 0, socketDatabases: new Set(['data']) });
	});

	it('still verifies a non-required database whenever its socket exists', async () => {
		const result = await checkSyncStatus(
			{ system: 1000, data: 2000 },
			async () =>
				statusResponse([
					{ database: 'system', lastReceivedVersion: undefined },
					{ database: 'data', lastReceivedVersion: 2500, lastReceivedLocalTime: utc(3000) },
				]),
			LEADER_URL,
			noopLog,
			['data']
		);
		assert.equal(result.syncComplete, false);
	});

	it('ignores arrivals on already-synced databases (wedged-copy regression)', async () => {
		const result = await checkSyncStatus(
			{ system: 1000, data: 2000 },
			async () =>
				statusResponse([
					{ database: 'system', lastReceivedVersion: undefined },
					{ database: 'data', lastReceivedVersion: 2500, lastReceivedLocalTime: utc(9000) },
				]),
			LEADER_URL,
			noopLog
		);
		assert.deepEqual(result, {
			syncComplete: false,
			latestReceivedMs: 0,
			socketDatabases: new Set(['system', 'data']),
		});
	});

	it('ignores an unparseable arrival stamp', async () => {
		const result = await checkSyncStatus(
			{ system: 1000 },
			async () =>
				statusResponse([{ database: 'system', lastReceivedVersion: 500, lastReceivedLocalTime: 'not a date' }]),
			LEADER_URL,
			noopLog
		);
		assert.deepEqual(result, { syncComplete: false, latestReceivedMs: 0, socketDatabases: new Set(['system']) });
	});

	it('reports no progress when the leader connection has not appeared yet', async () => {
		for (const response of [
			null,
			{ connections: [] },
			{ connections: [{ name: 'other', url: 'wss://other:9933', database_sockets: [{ database: 'data' }] }] },
			{ connections: [{ name: 'leader', url: LEADER_URL, database_sockets: [] }] },
		]) {
			const result = await checkSyncStatus({ system: 1000 }, async () => response, LEADER_URL, noopLog);
			assert.deepEqual(result, { syncComplete: false, latestReceivedMs: 0, socketDatabases: new Set() });
		}
	});
});

describe('monitorSyncLoop', () => {
	function fakeClock() {
		let time = 0;
		return {
			now: () => time,
			delay: async (ms) => {
				time += ms;
			},
		};
	}

	it('returns synced when the check reports completion', async () => {
		const clock = fakeClock();
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 1000 },
			clusterStatus: async () =>
				statusResponse([{ database: 'system', lastReceivedVersion: 1500, lastReceivedLocalTime: utc(1000) }]),
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			checkIntervalMs: 1000,
			log: noopLog,
			...clock,
		});
		assert.equal(outcome, 'synced');
	});

	it('ratchets a seen socket into the required set so its loss cannot complete the clone', async () => {
		const clock = fakeClock();
		// The system DB is optional (v4 leaders never replicate it) — but once its socket has been
		// seen on a v5 leader, it must be verified: dropping the socket mid-clone (here after the
		// first poll, with data synced) must hold completion, not complete around it.
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 1000, data: 2000 },
			clusterStatus: async () =>
				clock.now() === 0
					? statusResponse([
							{ database: 'system', lastReceivedVersion: undefined },
							{ database: 'data', lastReceivedVersion: undefined, lastReceivedLocalTime: utc(0) },
						])
					: statusResponse([{ database: 'data', lastReceivedVersion: 2500, lastReceivedLocalTime: utc(1000) }]),
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			checkIntervalMs: 1000,
			log: noopLog,
			requiredSocketDatabases: ['data'],
			...clock,
		});
		assert.equal(outcome, 'stalled');
	});

	it('holds a v5 clone whose data DB completes before the system socket ever registers', async () => {
		const clock = fakeClock();
		// The reverse ordering of the early-system race: data is fully synced on the very first
		// poll while the system subscription has not registered yet. With system in the required
		// set (derived from the leader version probe), completion must wait for the system socket
		// to appear and verify — never return on the data-only first poll.
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 1000, data: 2000 },
			clusterStatus: async () =>
				clock.now() < 2000
					? statusResponse([{ database: 'data', lastReceivedVersion: 2500, lastReceivedLocalTime: utc(clock.now()) }])
					: statusResponse([
							{ database: 'data', lastReceivedVersion: 2500, lastReceivedLocalTime: utc(clock.now()) },
							clock.now() < 4000
								? { database: 'system', lastReceivedVersion: undefined, lastReceivedLocalTime: utc(clock.now()) }
								: { database: 'system', lastReceivedVersion: 1500, lastReceivedLocalTime: utc(clock.now()) },
						]),
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			checkIntervalMs: 1000,
			log: noopLog,
			requiredSocketDatabases: ['data', 'system'],
			...clock,
		});
		assert.equal(outcome, 'synced');
		assert.ok(clock.now() >= 4000, 'must have waited through the late-registering system socket');
	});

	it('honors requiredSocketDatabases so a socketless system DB cannot wedge a v4-leader clone', async () => {
		const clock = fakeClock();
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 1000, data: 2000 },
			clusterStatus: async () =>
				statusResponse([{ database: 'data', lastReceivedVersion: 2500, lastReceivedLocalTime: utc(1000) }]),
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			checkIntervalMs: 1000,
			log: noopLog,
			requiredSocketDatabases: ['data'],
			...clock,
		});
		assert.equal(outcome, 'synced');
	});

	it('stalls out when no replication data ever arrives', async () => {
		const clock = fakeClock();
		let checks = 0;
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 1000 },
			clusterStatus: async () => {
				checks++;
				// No lastReceivedLocalTime at all — cluster_status omits the field until data arrives.
				return statusResponse([{ database: 'system', lastReceivedVersion: undefined }]);
			},
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			checkIntervalMs: 3000,
			log: noopLog,
			...clock,
		});
		assert.equal(outcome, 'stalled');
		// Exact poll count depends on how the fake clock ticks (the per-check timeout timer also
		// advances it); the invariant is that polling happened and the t=0 baseline never moved.
		assert.ok(checks >= 2, 'must have polled before stalling');
		assert.ok(clock.now() >= 10000, 'must fail via the stall window');
	});

	it('outlives the stall window while data keeps arriving (large-clone regression)', async () => {
		const clock = fakeClock();
		// Data arrives on every poll (arrival stamp tracks the clock) but the version watermark stays
		// frozen — the bulk-copy shape — until well past the stall window, then sync completes.
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 1000 },
			clusterStatus: async () =>
				statusResponse([
					clock.now() < 25000
						? { database: 'system', lastReceivedVersion: undefined, lastReceivedLocalTime: utc(clock.now()) }
						: { database: 'system', lastReceivedVersion: 1500, lastReceivedLocalTime: utc(clock.now()) },
				]),
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			checkIntervalMs: 3000,
			log: noopLog,
			...clock,
		});
		assert.equal(outcome, 'synced');
		assert.ok(clock.now() >= 25000, 'loop must have run well past the stall window');
	});

	it('fails after the window when data stops arriving mid-copy', async () => {
		const clock = fakeClock();
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 1000 },
			clusterStatus: async () =>
				statusResponse([
					{
						database: 'system',
						lastReceivedVersion: undefined,
						// Arrivals track the clock until t=6000, then the link goes silent.
						lastReceivedLocalTime: utc(Math.min(clock.now(), 6000)),
					},
				]),
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			checkIntervalMs: 3000,
			log: noopLog,
			...clock,
		});
		assert.equal(outcome, 'stalled');
		assert.ok(clock.now() >= 16000, 'deadline must have slid to last-arrival + window');
	});

	it('stalls out when a pending database is silent while a synced one keeps receiving', async () => {
		const clock = fakeClock();
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 1000, data: 2000 },
			clusterStatus: async () =>
				statusResponse([
					{ database: 'system', lastReceivedVersion: undefined },
					{ database: 'data', lastReceivedVersion: 2500, lastReceivedLocalTime: utc(clock.now()) },
				]),
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			checkIntervalMs: 3000,
			log: noopLog,
			...clock,
		});
		assert.equal(outcome, 'stalled');
		assert.equal(clock.now(), 12000);
	});

	it('waits through a copy with no targets and completes on the final end_txn (#655)', async () => {
		const clock = fakeClock();
		// All-zero targets (RocksDB leader, harper#2091): the loop must poll through the whole copy —
		// arrivals sliding the deadline past the stall window — and complete only when the watermark
		// turns positive, never on the first poll.
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 0, data: 0 },
			clusterStatus: async () =>
				statusResponse([
					{ database: 'system', lastReceivedVersion: 500, lastReceivedLocalTime: utc(clock.now()) },
					clock.now() < 25000
						? { database: 'data', lastReceivedVersion: undefined, lastReceivedLocalTime: utc(clock.now()) }
						: { database: 'data', lastReceivedVersion: 30000, lastReceivedLocalTime: utc(clock.now()) },
				]),
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			checkIntervalMs: 3000,
			log: noopLog,
			...clock,
		});
		assert.equal(outcome, 'synced');
		assert.ok(clock.now() >= 25000, 'loop must have run well past the stall window');
	});

	it('stalls out when the cluster status check never settles', async () => {
		const clock = fakeClock();
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 1000 },
			clusterStatus: () => new Promise(() => {}),
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			checkIntervalMs: 3000,
			log: noopLog,
			...clock,
		});
		assert.equal(outcome, 'stalled');
		assert.ok(clock.now() >= 10000, 'must fail via the stall window, not hang');
	});

	it('does not treat status-check errors as progress', async () => {
		const clock = fakeClock();
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 1000 },
			clusterStatus: async () => {
				throw new Error('cluster status unavailable');
			},
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			checkIntervalMs: 3000,
			log: noopLog,
			...clock,
		});
		assert.equal(outcome, 'stalled');
	});

	it('gives up at the maximum duration when data keeps arriving but sync never converges', async () => {
		const clock = fakeClock();
		// The non-converging shape: records keep being applied (arrivals track the clock, so the stall
		// deadline never expires) while the version watermark never reaches target.
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 1000 },
			clusterStatus: async () =>
				statusResponse([
					{ database: 'system', lastReceivedVersion: undefined, lastReceivedLocalTime: utc(clock.now()) },
				]),
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			maxDurationMs: 60000,
			checkIntervalMs: 3000,
			log: noopLog,
			...clock,
		});
		assert.equal(outcome, 'unconverged');
		assert.ok(clock.now() >= 60000, 'must run to the maximum duration, not stall early');
	});

	it('checks once and succeeds even when the ceiling has already elapsed (resumed clone at a spent budget)', async () => {
		const clock = fakeClock();
		// A resumed clone can arrive here with maxDurationMs already 0 (the persisted ceiling minus
		// elapsed time). The check must still run once — a zero-budget bail-out with no check would
		// call a clone that had actually converged 'unconverged'.
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 1000 },
			clusterStatus: async () =>
				statusResponse([{ database: 'system', lastReceivedVersion: 1500, lastReceivedLocalTime: utc(0) }]),
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			maxDurationMs: 0,
			checkIntervalMs: 3000,
			log: noopLog,
			...clock,
		});
		assert.equal(outcome, 'synced');
	});

	it('performs exactly one check before reporting unconverged when the ceiling has already elapsed', async () => {
		const clock = fakeClock();
		let checks = 0;
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 1000 },
			clusterStatus: async () => {
				checks++;
				return statusResponse([{ database: 'system', lastReceivedVersion: undefined }]);
			},
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			maxDurationMs: 0,
			checkIntervalMs: 3000,
			log: noopLog,
			...clock,
		});
		assert.equal(outcome, 'unconverged');
		assert.equal(checks, 1, 'must check exactly once, not zero times, before giving up');
	});

	it('reports stalled, not unconverged, when the one mandatory check at a spent ceiling times out', async () => {
		const clock = fakeClock();
		// The check never resolves — same shape as a wedged status pipeline — so the mandatory first
		// check times out rather than getting a definite answer. That is not evidence of
		// non-convergence, so this must not report 'unconverged' (which the caller treats as
		// terminal and clears the resume marker for).
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 1000 },
			clusterStatus: () => new Promise(() => {}),
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			maxDurationMs: 0,
			checkIntervalMs: 3000,
			log: noopLog,
			...clock,
		});
		assert.equal(outcome, 'stalled');
	});

	it('reports stalled, not unconverged, when the one mandatory check at a spent ceiling errors', async () => {
		const clock = fakeClock();
		const outcome = await monitorSyncLoop({
			targetTimestamps: { system: 1000 },
			clusterStatus: async () => {
				throw new Error('cluster status unavailable');
			},
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 10000,
			maxDurationMs: 0,
			checkIntervalMs: 3000,
			log: noopLog,
			...clock,
		});
		assert.equal(outcome, 'stalled');
	});
});

describe('checkSyncStatus for a sharded clone', () => {
	const NOW = 1_000_000_000_000;
	const synced = { database: 'data', lastReceivedVersion: 5000 };
	const ready = { state: 'available', waitingOrigins: [], errors: [], recovery: { phase: 'ready' } };
	const copying = {
		state: 'recovery-required',
		waitingOrigins: [],
		errors: [],
		recovery: { phase: 'recovery-required', reason: 'Waiting for a certified same-shard copy' },
	};
	const leader = (sockets) => ({ name: 'leader', url: LEADER_URL, shard: 0, database_sockets: sockets });
	const check = (response, sharding = { databases: ['data'], shard: 1 }, copyFailures) =>
		checkSyncStatus({ data: 1000 }, async () => response, LEADER_URL, noopLog, ['data'], sharding, copyFailures);

	it("is not complete on the leader's watermark alone while the owned copy is pending", async () => {
		const result = await check({ connections: [leader([synced])], sharding: { data: copying } });
		assert.equal(result.syncComplete, false);
		assert.deepEqual(result.blocked, { data: 'Waiting for a certified same-shard copy' });
	});

	it('is complete once the database reports ready', async () => {
		const result = await check({ connections: [leader([synced])], sharding: { data: ready } });
		assert.deepEqual(result, { syncComplete: true, latestReceivedMs: 0, socketDatabases: new Set(['data']) });
	});

	it('is complete while an origin waits for a source: that includes any peer that is down', async () => {
		const waiting = {
			...ready,
			waitingOrigins: [
				{ origin: 'offline', missingSource: 'Waiting for origin offline or a complete co-owner of shard 1' },
			],
		};
		const result = await check({ connections: [leader([synced])], sharding: { data: waiting } });
		assert.equal(result.syncComplete, true);
	});

	it('cannot pass when an expected database has no status: absence is not proof', async () => {
		const result = await check({ connections: [leader([synced])], sharding: {} });
		assert.equal(result.syncComplete, false);
		assert.match(result.blocked.data, /sharding status is not available/);
	});

	it('does not require sharding for a database nobody expects and that reports none', async () => {
		const result = await check({ connections: [leader([synced])] }, { databases: [] });
		assert.equal(result.syncComplete, true);
	});

	it('holds a database this node reports as sharded even when the leader did not', async () => {
		const result = await check({ connections: [leader([synced])], sharding: { data: copying } }, { databases: [] });
		assert.equal(result.syncComplete, false);
	});

	it("names the database's errors first", async () => {
		const held = { state: 'held', waitingOrigins: [], errors: ['shard map agreement with b is blocked'], recovery: {} };
		const result = await check({ connections: [leader([synced])], sharding: { data: held } });
		assert.deepEqual(result.blocked, { data: 'shard map agreement with b is blocked' });
	});

	it('counts arrivals from a same-shard peer, the source of the owned copy, once the leader is done', async () => {
		const result = await check({
			connections: [
				leader([synced]),
				{
					name: 'co-owner',
					url: 'wss://co-owner:9933',
					shard: 1,
					database_sockets: [{ database: 'data', lastReceivedVersion: 0, lastReceivedLocalTime: utc(NOW) }],
				},
			],
			sharding: { data: copying },
		});
		assert.equal(result.latestReceivedMs, NOW);
	});

	it('does not count arrivals from another shard: live traffic must not mask a stalled owned copy', async () => {
		const result = await check({
			connections: [
				leader([{ ...synced, lastReceivedLocalTime: utc(NOW) }]),
				{
					name: 'other-shard',
					url: 'wss://other:9933',
					shard: 2,
					database_sockets: [{ database: 'data', lastReceivedVersion: 9000, lastReceivedLocalTime: utc(NOW) }],
				},
			],
			sharding: { data: copying },
		});
		assert.equal(result.latestReceivedMs, 0);
	});

	it("counts the leader's arrivals when it is the owned copy's source, in the same shard", async () => {
		const result = await check(
			{
				connections: [{ ...leader([{ ...synced, lastReceivedLocalTime: utc(NOW) }]), shard: 1 }],
				sharding: { data: copying },
			},
			{ databases: ['data'], shard: 1 }
		);
		assert.equal(result.latestReceivedMs, NOW);
	});

	it('counts no peer as an owned copy source for a clone that holds no shard', async () => {
		const result = await check(
			{
				connections: [
					leader([synced]),
					{
						name: 'no-shard-peer',
						url: 'wss://peer:9933',
						database_sockets: [{ database: 'data', lastReceivedVersion: 9000, lastReceivedLocalTime: utc(NOW) }],
					},
				],
				sharding: { data: copying },
			},
			{ databases: ['data'] }
		);
		assert.equal(result.latestReceivedMs, 0);
	});

	it('holds a sharded database that a resumed snapshot of targets predates', async () => {
		const result = await checkSyncStatus(
			{ system: 1000 },
			async () => ({
				connections: [leader([{ database: 'system', lastReceivedVersion: 5000 }])],
				sharding: { data: copying },
			}),
			LEADER_URL,
			noopLog,
			['system'],
			{ databases: ['data'], shard: 1 }
		);
		assert.equal(result.syncComplete, false);
		assert.deepEqual(result.blocked, { data: 'Waiting for a certified same-shard copy' });
	});

	it('does not count arrivals on a socket whose copy keeps restarting from one position', async () => {
		const stuckCopy = { state: 'retrying', reason: 'the copy made no durable progress', count: 3 };
		const result = await check(
			{
				connections: [
					leader([{ database: 'data', lastReceivedVersion: 0, lastReceivedLocalTime: utc(NOW), stuckCopy }]),
				],
			},
			{ databases: [] }
		);
		assert.equal(result.latestReceivedMs, 0);
		assert.deepEqual(result.blocked, { data: 'the copy made no durable progress (3 times)' });
	});

	it('names the last error of a failing copy, ahead of the stuck-copy reason', async () => {
		const stuckCopy = { state: 'retrying', reason: 'the copy made no durable progress', count: 3 };
		const result = await check(
			{ connections: [leader([{ database: 'data', lastReceivedVersion: 0, stuckCopy }])] },
			{ databases: [] },
			new Map([['data', { count: 4, message: 'Local schema does not declare sharding for data.Rows' }]])
		);
		assert.deepEqual(result.blocked, {
			data: 'copy failed 4 times; last error: Local schema does not declare sharding for data.Rows',
		});
	});

	it('names a failing copy before any socket exists to report it', async () => {
		const result = await check(
			{ connections: [] },
			{ databases: [] },
			new Map([['data', { count: 1, message: 'boom' }]])
		);
		assert.equal(result.syncComplete, false);
		assert.deepEqual(result.blocked, { data: 'copy failed 1 time; last error: boom' });
	});

	it('does not name an old failure of a database that has since synced', async () => {
		const result = await check(
			{ connections: [leader([synced])] },
			{ databases: [] },
			new Map([['data', { count: 2, message: 'boom' }]])
		);
		assert.deepEqual(result, { syncComplete: true, latestReceivedMs: 0, socketDatabases: new Set(['data']) });
	});
});

describe('monitorSyncLoop naming a failing copy', () => {
	function clock() {
		let time = 0;
		return { now: () => time, delay: async (ms) => void (time += ms) };
	}

	it('says which database and why in place of "no replication data received yet", and at the verdict', async () => {
		const logged = [];
		const outcome = await monitorSyncLoop({
			targetTimestamps: { data: 1000 },
			clusterStatus: async () => statusResponse([{ database: 'data', lastReceivedVersion: 0 }]),
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 9000,
			checkIntervalMs: 3000,
			log: (message, level) => logged.push({ message, level }),
			copyFailures: new Map([['data', { count: 3, message: 'Local schema does not declare sharding' }]]),
			...clock(),
		});
		assert.equal(outcome, 'stalled');
		const messages = logged.map(({ message }) => message);
		assert.ok(!messages.some((message) => message.includes('no replication data received yet')), messages.join('\n'));
		assert.ok(
			messages.some((message) =>
				message.includes('Sync incomplete; database data: copy failed 3 times; last error: Local schema')
			),
			messages.join('\n')
		);
		assert.deepEqual(logged.at(-1), {
			message:
				'Clone sync did not finish for database data: copy failed 3 times; last error: Local schema does not declare sharding',
			level: 'error',
		});
	});

	it('fails at the stall deadline when a stuck copy keeps re-delivering records', async () => {
		const { now, delay } = clock();
		let checks = 0;
		const outcome = await monitorSyncLoop({
			targetTimestamps: { data: 1000 },
			clusterStatus: async () => {
				checks++;
				return statusResponse([
					{
						database: 'data',
						lastReceivedVersion: 0,
						lastReceivedLocalTime: utc(now()),
						stuckCopy: { state: 'retrying', reason: 'no durable progress', count: checks },
					},
				]);
			},
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 9000,
			maxDurationMs: 3_600_000,
			checkIntervalMs: 3000,
			log: noopLog,
			now,
			delay,
		});
		assert.equal(outcome, 'stalled');
		assert.ok(checks <= 4, `reached the stall deadline, not the ceiling (${checks} checks)`);
	});

	it('fails at the stall deadline while a busy leader in another shard keeps delivering', async () => {
		const { now, delay } = clock();
		let checks = 0;
		const outcome = await monitorSyncLoop({
			targetTimestamps: { data: 1000 },
			clusterStatus: async () => {
				checks++;
				return {
					connections: [
						{
							name: 'leader',
							url: LEADER_URL,
							shard: 0,
							database_sockets: [{ database: 'data', lastReceivedVersion: 5000, lastReceivedLocalTime: utc(now()) }],
						},
					],
					sharding: {
						data: { state: 'recovery-required', waitingOrigins: [], errors: [], recovery: { reason: 'owned copy' } },
					},
				};
			},
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 9000,
			maxDurationMs: 3_600_000,
			checkIntervalMs: 3000,
			log: noopLog,
			sharding: { databases: ['data'], shard: 1 },
			now,
			delay,
		});
		assert.equal(outcome, 'stalled');
		assert.ok(checks <= 4, `reached the stall deadline, not the ceiling (${checks} checks)`);
	});

	it('passes the sharding expectation through, so the leader watermark alone cannot finish', async () => {
		const { now, delay } = clock();
		const outcome = await monitorSyncLoop({
			targetTimestamps: { data: 1000 },
			clusterStatus: async () => ({
				...statusResponse([{ database: 'data', lastReceivedVersion: 5000 }]),
				sharding: {
					data: { state: 'recovery-required', waitingOrigins: [], errors: [], recovery: { reason: 'owned copy' } },
				},
			}),
			leaderReplicationURL: LEADER_URL,
			stallTimeoutMs: 9000,
			checkIntervalMs: 3000,
			log: noopLog,
			sharding: { databases: ['data'], shard: 1 },
			now,
			delay,
		});
		assert.equal(outcome, 'stalled');
	});
});
