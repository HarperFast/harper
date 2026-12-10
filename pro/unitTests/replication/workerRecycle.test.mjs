import assert from 'node:assert';
import { WORKER_RECYCLE_SILENCE_MS, WORKER_SILENCE_THRESHOLD_MS } from '#src/pro/replication/replicationWorkers';
import {
	MAX_RECYCLED_STILL_RUNNING,
	pickWorkerToRecycle,
	WORKER_RECYCLE_COOLDOWN_MS,
} from '#src/pro/replication/subscriptionManager';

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
		canRecycle: (worker) => !worker.wasShutdown,
		recycledStillRunning: 0,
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
	it('skips a recycled predecessor that never exited, so its stalled replacement is picked', () => {
		const predecessor = { threadId: 4, wasShutdown: true };
		assert.strictEqual(pick({ confirmedSilent: [predecessor, sole], pool: [predecessor, sole] }), sole);
	});
	it('picks nothing it could not recycle, rather than retrying a refusal every tick', () => {
		assert.strictEqual(pick({ canRecycle: () => false }), undefined);
	});
	it('treats a worker with no report age as not silent', () => {
		assert.strictEqual(pick({ silenceOf: () => undefined }), undefined);
	});
	it('stops recycling while too many recycled predecessors never exited', () => {
		assert.strictEqual(pick({ recycledStillRunning: MAX_RECYCLED_STILL_RUNNING }), undefined);
		assert.strictEqual(pick({ recycledStillRunning: MAX_RECYCLED_STILL_RUNNING - 1 }), sole);
	});
	it('picks one worker when every worker is silent', () => {
		const other = { threadId: 3 };
		assert.strictEqual(pick({ confirmedSilent: [sole, other], pool: [sole, other] }), sole);
	});
});
