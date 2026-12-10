/**
 * A sole replication worker that stopped yielding has no sibling to take its subscriptions, so the reconcile
 * recycles it once it has been silent long enough (harper#5189).
 */
import assert from 'node:assert';
import { WORKER_RECYCLE_SILENCE_MS, WORKER_SILENCE_THRESHOLD_MS } from '#src/pro/replication/replicationWorkers';
import { pickWorkerToRecycle, WORKER_RECYCLE_COOLDOWN_MS } from '#src/pro/replication/subscriptionManager';

const NOW = 1_700_000_000_000;
const sole = { threadId: 1 };
const sibling = { threadId: 2 };

function pick(overrides = {}) {
	return pickWorkerToRecycle({
		confirmedSilent: [sole],
		pool: [sole],
		now: NOW,
		lastRecycleAt: undefined,
		dedicatedPool: true,
		silenceOf: () => WORKER_RECYCLE_SILENCE_MS,
		...overrides,
	});
}

describe('pickWorkerToRecycle', () => {
	it('picks a confirmed-silent worker the pool had to keep, once silent past the recycle threshold', () => {
		assert.strictEqual(pick(), sole);
	});
	it('waits until the silence reaches the recycle threshold, past the detection one', () => {
		assert.ok(WORKER_RECYCLE_SILENCE_MS > WORKER_SILENCE_THRESHOLD_MS);
		assert.strictEqual(pick({ silenceOf: () => WORKER_RECYCLE_SILENCE_MS - 1 }), undefined);
	});
	it('leaves a silent worker that a responsive sibling replaced in the pool to the stale path', () => {
		assert.strictEqual(pick({ pool: [sibling] }), undefined);
	});
	it('picks nothing that is not confirmed silent', () => {
		assert.strictEqual(pick({ confirmedSilent: [] }), undefined);
	});
	it('never recycles replication that runs on HTTP workers', () => {
		assert.strictEqual(pick({ dedicatedPool: false }), undefined);
	});
	it('recycles at most once per cooldown', () => {
		assert.strictEqual(pick({ lastRecycleAt: NOW - WORKER_RECYCLE_COOLDOWN_MS + 1 }), undefined);
		assert.strictEqual(pick({ lastRecycleAt: NOW - WORKER_RECYCLE_COOLDOWN_MS }), sole);
	});
	it('picks one worker when every worker is silent', () => {
		const other = { threadId: 3 };
		assert.strictEqual(pick({ confirmedSilent: [sole, other], pool: [sole, other] }), sole);
	});
});
