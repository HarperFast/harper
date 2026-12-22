import assert from 'node:assert';
import { NodeReplicationConnection } from '#src/pro/replication/replicationConnection';
import { notifyShardingRecoveryChange } from '#src/pro/replication/shardingRecovery';

// harper#5382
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
		const ceiling = connection.retryBackoff.ceiling;
		connection.nudgeReconnect();
		assert.equal(connection.retryBackoff.ceiling, ceiling);
		assert.equal(connection.retries, 0, 'scheduleReconnect alone does not count retries');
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
});
