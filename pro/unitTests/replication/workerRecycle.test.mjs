import assert from 'node:assert';
import { WORKER_RECYCLE_SILENCE_MS, WORKER_SILENCE_THRESHOLD_MS } from '#src/pro/replication/replicationWorkers';
import { canRecycleWorker, lastingRecycleRefusal, workers } from '#src/server/threads/manageThreads';
import {
	pickWorkerToRecycle,
	recycleOnReconcileTick,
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
		canRecycle: (worker) => !worker.recycled,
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
		const predecessor = { threadId: 4, recycled: true };
		assert.strictEqual(pick({ confirmedSilent: [predecessor, sole], pool: [predecessor, sole] }), sole);
	});
	it('picks nothing it could not recycle, rather than retrying a refusal every tick', () => {
		assert.strictEqual(pick({ canRecycle: () => false }), undefined);
	});
	it('treats a worker with no report age as not silent', () => {
		assert.strictEqual(pick({ silenceOf: () => undefined }), undefined);
	});
	it('picks one worker when every worker is silent', () => {
		const other = { threadId: 3 };
		assert.strictEqual(pick({ confirmedSilent: [sole, other], pool: [sole, other] }), sole);
	});
});

describe('recycleOnReconcileTick', () => {
	function tick(overrides = {}) {
		const calls = { recycled: [], statuses: [] };
		const args = {
			state: { lastRecycleAt: undefined, refusedReported: new Set() },
			confirmedSilent: [sole],
			pool: [sole],
			now: NOW,
			dedicatedPool: true,
			silenceOf: () => WORKER_RECYCLE_SILENCE_MS,
			canRecycle: () => true,
			lastingRefusal: () => undefined,
			recycle: (worker) => {
				calls.recycled.push(worker);
				return true;
			},
			status: (options) => {
				calls.statuses.push(options);
				return { error() {} };
			},
			...overrides,
		};
		recycleOnReconcileTick(args);
		return { calls, state: args.state, args };
	}

	it('recycles the worker the picker chooses and arms the cooldown', () => {
		const { calls, state } = tick();
		assert.deepStrictEqual(calls.recycled, [sole]);
		assert.strictEqual(state.lastRecycleAt, NOW);
	});
	it('leaves the cooldown unarmed when the recycle does not start', () => {
		const { calls, state } = tick({ recycle: () => false });
		assert.strictEqual(state.lastRecycleAt, undefined);
		assert.deepStrictEqual(calls.statuses, []);
	});
	it('raises one replication.recycle-refused for a lasting refusal, not again on later ticks', () => {
		const state = { lastRecycleAt: undefined, refusedReported: new Set() };
		const refused = { canRecycle: () => false, lastingRefusal: () => 'it serves uWebSockets.js sockets', state };
		const first = tick(refused);
		assert.deepStrictEqual(first.calls.statuses, [{ problem: 'replication.recycle-refused' }]);
		assert.deepStrictEqual(first.calls.recycled, []);
		const second = tick(refused);
		assert.deepStrictEqual(second.calls.statuses, []);
	});
	it('resolves that status once the refused worker recovers or leaves the pool', () => {
		const state = { lastRecycleAt: undefined, refusedReported: new Set([sole]) };
		const recovered = tick({ state, confirmedSilent: [], silenceOf: () => 0 });
		assert.deepStrictEqual(recovered.calls.statuses, [{ resolves: 'replication.recycle-refused' }]);
		assert.strictEqual(state.refusedReported.size, 0);
		const leftState = { lastRecycleAt: undefined, refusedReported: new Set([sole]) };
		const left = tick({ state: leftState, pool: [sibling], canRecycle: () => false });
		assert.deepStrictEqual(left.calls.statuses, [{ resolves: 'replication.recycle-refused' }]);
	});
	it('keeps that status through an untrusted tick that confirms nothing while the worker is still silent', () => {
		const state = { lastRecycleAt: undefined, refusedReported: new Set([sole]) };
		const { calls } = tick({ state, confirmedSilent: [], canRecycle: () => false });
		assert.deepStrictEqual(calls.statuses, []);
		assert.strictEqual(state.refusedReported.has(sole), true);
	});
	it('resolves that status once the refused worker is recycled', () => {
		const recycledWorker = { threadId: 5, recycled: true };
		const state = { lastRecycleAt: undefined, refusedReported: new Set([recycledWorker]) };
		const { calls } = tick({
			state,
			confirmedSilent: [recycledWorker],
			pool: [recycledWorker],
			canRecycle: () => false,
		});
		assert.deepStrictEqual(calls.statuses, [{ resolves: 'replication.recycle-refused' }]);
	});
	it('with the real refusal checks, passes over a recycled worker that has not exited without reporting a refusal', () => {
		const recycledWorker = { threadId: 6, recycled: true, unexpectedRestarts: 0 };
		workers.push(recycledWorker);
		try {
			const { calls } = tick({
				confirmedSilent: [recycledWorker],
				pool: [recycledWorker],
				canRecycle: canRecycleWorker,
				lastingRefusal: lastingRecycleRefusal,
			});
			assert.deepStrictEqual(calls.recycled, []);
			assert.deepStrictEqual(calls.statuses, []);
		} finally {
			workers.splice(workers.indexOf(recycledWorker), 1);
		}
	});
	it('with the real refusal checks, reports a lasting refusal once and nothing for a worker already stopping', () => {
		const uws = { threadId: 7, usesUwsBackend: true, unexpectedRestarts: 0 };
		const stopping = { threadId: 8, wasShutdown: true, unexpectedRestarts: 0 };
		workers.push(uws, stopping);
		try {
			const real = { canRecycle: canRecycleWorker, lastingRefusal: lastingRecycleRefusal };
			const refused = tick({ ...real, confirmedSilent: [uws], pool: [uws] });
			assert.deepStrictEqual(refused.calls.statuses, [{ problem: 'replication.recycle-refused' }]);
			const temporary = tick({ ...real, confirmedSilent: [stopping], pool: [stopping] });
			assert.deepStrictEqual(temporary.calls.statuses, []);
		} finally {
			for (const worker of [uws, stopping]) workers.splice(workers.indexOf(worker), 1);
		}
	});
	it('reports nothing for a temporary state or for replication on HTTP workers', () => {
		assert.deepStrictEqual(tick({ canRecycle: () => false }).calls.statuses, []);
		const httpPool = tick({ canRecycle: () => false, lastingRefusal: () => 'x', dedicatedPool: false });
		assert.deepStrictEqual(httpPool.calls.statuses, []);
	});
});
