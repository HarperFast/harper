import assert from 'node:assert';
import { NodeReplicationConnection } from '#src/pro/replication/replicationConnection';
import { notifyShardingRecoveryChange } from '#src/pro/replication/shardingRecovery';

describe('NodeReplicationConnection.nudgeReconnect', () => {
	const realClearTimeout = globalThis.clearTimeout;
	afterEach(() => {
		globalThis.clearTimeout = realClearTimeout;
	});
	function connectionWithClock({ random = () => 0, holdMs = 0 } = {}) {
		const connection = new NodeReplicationConnection(null, null, 'db', 'peer');
		const timers = { armed: [], connects: 0, now: 1_000_000 };
		connection.now = () => timers.now;
		connection.random = random;
		connection.setReconnectTimer = (fire, ms) => {
			const timer = { fire, ms, cleared: false, unref: () => timer };
			timers.armed.push(timer);
			return timer;
		};
		globalThis.clearTimeout = (timer) => {
			if (timers.armed.includes(timer)) timer.cleared = true;
			else realClearTimeout(timer);
		};
		connection.copyStall.noteClosed = () => ({ holdMs });
		connection.connect = () => timers.connects++;
		return { connection, timers };
	}
	function failedAttempts(connection, attempts) {
		for (let i = 0; i < attempts; i++) {
			connection.reconnectScheduled = false;
			connection.scheduleReconnect();
		}
	}

	it('pulls a retry that its outage escalated forward to just above the floor', () => {
		const { connection, timers } = connectionWithClock({ random: () => 0.999 });
		failedAttempts(connection, 6);
		const escalated = timers.armed.at(-1).ms;
		assert.ok(escalated > 10_000, `escalated delay ${escalated}`);

		connection.random = () => 0.5;
		const escalatedTimer = timers.armed.at(-1);
		assert.equal(connection.nudgeReconnect(), true);
		assert.equal(escalatedTimer.cleared, true, 'the escalated retry must not also fire');
		const nudged = timers.armed.at(-1);
		assert.equal(nudged.ms, 750);
		assert.equal(connection.pendingReconnect.dueAt, timers.now + 750);
		nudged.fire();
		assert.equal(timers.connects, 1);
		assert.equal(connection.pendingReconnect, undefined);
	});

	it('never waits below the TLS-safety floor', () => {
		const { connection, timers } = connectionWithClock({ random: () => 0.999 });
		failedAttempts(connection, 6);
		connection.random = () => 0;
		connection.nudgeReconnect();
		assert.equal(timers.armed.at(-1).ms, 500);
	});

	it('nudges a leg once per failure episode', () => {
		const { connection, timers } = connectionWithClock({ random: () => 0.999 });
		failedAttempts(connection, 6);
		assert.equal(connection.nudgeReconnect(), true);
		const armed = timers.armed.length;
		assert.equal(connection.nudgeReconnect(), false);
		assert.equal(timers.armed.length, armed);

		timers.now += 600_000;
		failedAttempts(connection, 1);
		assert.equal(connection.nudgeReconnect(), false, 'time alone does not end the episode');
	});

	it('a leg whose nudged dials keep failing is not nudged again, however often its peer arrives', () => {
		const { connection, timers } = connectionWithClock({ random: () => 0.999 });
		let nudges = 0;
		for (let second = 0; second < 600; second++) {
			failedAttempts(connection, 1);
			connection.socketOpenedAt = timers.now;
			timers.now += 1_000;
			connection.noteSocketClosed();
			if (connection.nudgeReconnect()) nudges++;
		}
		assert.equal(nudges, 1);
	});

	it('a socket that stayed open for a backoff ceiling ends the episode, so an idle leg is nudged again', () => {
		const { connection, timers } = connectionWithClock({ random: () => 0.999 });
		failedAttempts(connection, 6);
		assert.equal(connection.nudgeReconnect(), true);
		connection.socketOpenedAt = timers.now;
		timers.now += 30_000;
		connection.noteSocketClosed();
		failedAttempts(connection, 5);
		assert.equal(connection.nudgeReconnect(), true);
	});

	it('progress after a nudge lets the next outage be nudged at once', () => {
		const { connection, timers } = connectionWithClock({ random: () => 0.999 });
		failedAttempts(connection, 6);
		assert.equal(connection.nudgeReconnect(), true);
		connection.onDurableProgress(1000);
		timers.now += 8_000;
		failedAttempts(connection, 5);
		assert.equal(connection.nudgeReconnect(), true);
	});

	it('does not reset the backoff, so a nudged dial that fails keeps escalating', () => {
		const { connection } = connectionWithClock({ random: () => 0.999 });
		failedAttempts(connection, 4);
		const { ceiling, attempts } = connection.retryBackoff;
		assert.equal(connection.nudgeReconnect(), true);
		assert.equal(connection.retryBackoff.ceiling, ceiling);
		assert.equal(connection.retryBackoff.attempts, attempts);
		failedAttempts(connection, 1);
		assert.equal(connection.retryBackoff.attempts, attempts + 1);
		assert.ok(
			connection.retryBackoff.ceiling > ceiling,
			'the failed nudged dial escalates from where the outage left it'
		);
	});

	it('a nudged dial that fails redials no later than the retry the nudge replaced', () => {
		const { connection, timers } = connectionWithClock({ random: () => 0.999 });
		failedAttempts(connection, 6);
		const replacedDueAt = connection.pendingReconnect.dueAt;
		timers.now = replacedDueAt - 3_000;
		connection.random = () => 0.5;
		assert.equal(connection.nudgeReconnect(), true);
		timers.now += 750;
		timers.armed.at(-1).fire();
		connection.random = () => 0.999;
		failedAttempts(connection, 1);
		assert.equal(timers.armed.at(-1).ms, replacedDueAt - timers.now);
		assert.equal(connection.retryBackoff.attempts, 7, 'the failure still escalates the schedule');

		timers.now += timers.armed.at(-1).ms;
		failedAttempts(connection, 1);
		assert.ok(timers.armed.at(-1).ms > 10_000, 'only the failure right after the nudge is capped');
	});

	it('a nudged dial that connected is not capped when it later drops', () => {
		const { connection, timers } = connectionWithClock({ random: () => 0.999 });
		failedAttempts(connection, 6);
		timers.now = connection.pendingReconnect.dueAt - 5_000;
		connection.random = () => 0.5;
		assert.equal(connection.nudgeReconnect(), true);
		timers.now += 750;
		timers.armed.at(-1).fire();
		connection.noteSocketOpened();
		timers.now += 10_000;
		connection.noteSocketClosed();
		connection.random = () => 0.999;
		failedAttempts(connection, 1);
		assert.ok(timers.armed.at(-1).ms > 10_000, `${timers.armed.at(-1).ms} ms`);
	});

	it('leaves a retry that is already due sooner alone', () => {
		const { connection, timers } = connectionWithClock({ random: () => 0 });
		failedAttempts(connection, 1);
		assert.equal(timers.armed.at(-1).ms, 500);
		connection.random = () => 0.5;
		assert.equal(connection.nudgeReconnect(), false);
		assert.equal(timers.armed.length, 1);
	});

	it('leaves an escalated retry that is close to firing alone', () => {
		const { connection, timers } = connectionWithClock({ random: () => 0.999 });
		failedAttempts(connection, 6);
		timers.now = connection.pendingReconnect.dueAt - 200;
		connection.random = () => 0.5;
		assert.equal(connection.nudgeReconnect(), false);
	});

	it('does nothing without an armed retry (connected, or a dial in flight)', () => {
		const { connection, timers } = connectionWithClock();
		assert.equal(connection.nudgeReconnect(), false);
		assert.equal(timers.armed.length, 0);
	});

	it('keeps a copy-stall hold on its schedule', () => {
		const { connection, timers } = connectionWithClock({ random: () => 0.999, holdMs: 900_000 });
		failedAttempts(connection, 1);
		assert.ok(timers.armed.at(-1).ms >= 900_000);
		assert.equal(connection.nudgeReconnect(), false);
		assert.equal(timers.armed.length, 1);
	});

	it('keeps a persistent auth rejection on its own backoff', () => {
		const { connection, timers } = connectionWithClock({ random: () => 0.999 });
		connection.authRejection = { since: timers.now - 60_000, count: 5, reported: true, code: 1008 };
		connection.reportAuthRejection = () => {};
		failedAttempts(connection, 1);
		assert.ok(timers.armed.at(-1).ms >= 30_000);
		assert.equal(connection.nudgeReconnect(), false);
	});

	it('a copy hold that ends early re-arms the rest of the rejection floor once, still held', () => {
		const { connection, timers } = connectionWithClock();
		connection.armReconnect(60_000, 60_000, 30_000);
		timers.now += 5_000;
		notifyShardingRecoveryChange('db');
		assert.equal(timers.armed.length, 2);
		assert.equal(timers.armed[1].ms, 25_000);
		assert.equal(connection.pendingReconnect.held, true);
		assert.equal(connection.nudgeReconnect(), false);
		notifyShardingRecoveryChange('db');
		assert.equal(timers.armed.length, 2, 'the re-armed floor registers no wake watch of its own');
		assert.equal(timers.connects, 0);
	});

	it('does nothing once the leg is unsubscribed', () => {
		const { connection } = connectionWithClock({ random: () => 0.999 });
		failedAttempts(connection, 6);
		connection.intentionallyUnsubscribed = true;
		assert.equal(connection.nudgeReconnect(), false);
	});
	// Two peers each holding a leg to the other: every dial one makes is an arrival at the other.
	function simulatePair({ socketLifetimeMs, durationMs, nudge = true }) {
		const clock = { now: 1_000_000 };
		const events = [];
		globalThis.clearTimeout = (timer) => {
			if (events.includes(timer)) timer.cleared = true;
			else realClearTimeout(timer);
		};
		const legs = [0, 1].map((i) => {
			const connection = new NodeReplicationConnection(null, null, 'db', 'peer');
			connection.now = () => clock.now;
			// the backoff keeps the generator it was created with, so a nudge's own draw leaves the
			// jittered schedule identical with and without nudges
			let seed = 0x9e3779b9 + i;
			connection.random = () => (seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0) / 2 ** 32;
			connection.setReconnectTimer = (fire, ms) => {
				const timer = { at: clock.now + ms, fire, cleared: false, unref: () => timer };
				events.push(timer);
				return timer;
			};
			connection.copyStall.noteClosed = () => ({ holdMs: 0 });
			return { connection, dials: 0, nudges: 0 };
		});
		legs.forEach((leg, i) => {
			const peer = legs[1 - i];
			leg.connection.connect = () => {
				leg.dials++;
				leg.connection.socketOpenedAt = clock.now;
				if (nudge && peer.connection.nudgeReconnect()) peer.nudges++;
				const close = { at: clock.now + socketLifetimeMs, cleared: false };
				close.fire = () => {
					leg.connection.noteSocketClosed();
					leg.connection.reconnectScheduled = false;
					leg.connection.scheduleReconnect();
				};
				events.push(close);
			};
			// out of step, as two independently escalated outages are
			failedAttempts(leg.connection, 6 - 2 * i);
			leg.connection.random = () => 0.5;
		});
		const end = clock.now + durationMs;
		for (;;) {
			const live = events.filter((event) => !event.cleared);
			if (!live.length) break;
			const next = live.reduce((a, b) => (b.at < a.at ? b : a));
			if (next.at > end) break;
			next.cleared = true;
			clock.now = next.at;
			next.fire();
		}
		return legs;
	}

	it('two peers whose legs fail right after identifying redial each other no faster than their backoff', () => {
		const durationMs = 600_000;
		const baseline = simulatePair({ socketLifetimeMs: 1_000, durationMs, nudge: false });
		const nudged = simulatePair({ socketLifetimeMs: 1_000, durationMs });
		assert.ok(nudged[0].nudges + nudged[1].nudges > 0, 'the arrivals must land while a retry is pending');
		for (let i = 0; i < 2; i++) {
			assert.ok(nudged[i].nudges <= 1, `leg ${i}: ${nudged[i].nudges} nudges`);
			assert.ok(nudged[i].dials <= baseline[i].dials + 1, `leg ${i}: ${nudged[i].dials} vs ${baseline[i].dials}`);
		}
	});

	it('two peers whose idle legs live a backoff ceiling redial each other at most once per ceiling', () => {
		const durationMs = 600_000;
		const legs = simulatePair({ socketLifetimeMs: 30_000, durationMs });
		for (const leg of legs) assert.ok(leg.dials <= durationMs / 30_000 + 1, `${leg.dials} dials`);
	});
});
