/** The resume fence on a stalled worker's subscription-truth writes (harper#5328 item 1). */
import assert from 'node:assert';
import { MessageChannel } from 'node:worker_threads';
import { once } from 'node:events';
import {
	answerResumeBarrier,
	createResumeFence,
	ownsSubscriptionTruth,
	RESUME_BARRIER_MESSAGE,
	RESUME_FENCE_GAP_MS,
} from '#src/pro/replication/resumeFence';
import { WORKER_SILENCE_THRESHOLD_MS } from '#src/pro/replication/replicationWorkers';

function fenceAt(clock, options = {}) {
	const posted = [];
	const fence = createResumeFence({ now: () => clock.now, post: (message) => posted.push(message), ...options });
	return { fence, posted };
}

describe('resume fence on subscription-truth writes', () => {
	it('is shorter than the silence the main thread relocates on', () => {
		assert.ok(RESUME_FENCE_GAP_MS < WORKER_SILENCE_THRESHOLD_MS);
	});

	it('holds nothing while the event loop keeps turning', () => {
		const clock = { now: 0 };
		const { fence, posted } = fenceAt(clock);
		for (let i = 0; i < 60; i++) {
			clock.now += 1_000;
			fence.tick();
			assert.strictEqual(fence.fenced(), false);
		}
		assert.deepStrictEqual(posted, []);
	});

	it('holds a write the resumed loop runs before its timer, until the barrier reply', () => {
		const clock = { now: 0 };
		const { fence, posted } = fenceAt(clock);
		clock.now = RESUME_FENCE_GAP_MS;
		assert.strictEqual(fence.fenced(), true, 'a pong handled before the timer must not stamp');
		assert.deepStrictEqual(posted, [{ type: RESUME_BARRIER_MESSAGE, id: 1 }]);
		clock.now += 5;
		fence.tick();
		assert.strictEqual(fence.fenced(), true, 'the timer turning again does not lift it');
		assert.strictEqual(posted.length, 1, 'one barrier per resume');
		fence.release(1);
		assert.strictEqual(fence.fenced(), false);
	});

	it('holds a write the resumed loop runs after its timer', () => {
		const clock = { now: 0 };
		const { fence, posted } = fenceAt(clock);
		clock.now = WORKER_SILENCE_THRESHOLD_MS + 10_000;
		fence.tick();
		assert.strictEqual(posted.length, 1);
		assert.strictEqual(fence.fenced(), true);
		fence.release(posted[0].id);
		assert.strictEqual(fence.fenced(), false);
	});

	it('ignores a reply to an earlier barrier', () => {
		const clock = { now: 0 };
		const { fence, posted } = fenceAt(clock, { liftAfterMs: 1_000 });
		clock.now = RESUME_FENCE_GAP_MS;
		fence.tick();
		clock.now += 1_000;
		assert.strictEqual(fence.fenced(), false);
		clock.now += RESUME_FENCE_GAP_MS;
		assert.strictEqual(fence.fenced(), true);
		assert.deepStrictEqual(
			posted.map(({ id }) => id),
			[1, 2]
		);
		fence.release(1);
		assert.strictEqual(fence.fenced(), true, 'a late reply to barrier 1 does not lift barrier 2');
		fence.release(2);
		assert.strictEqual(fence.fenced(), false);
	});

	it('opens a new barrier for a second stall while one is open', () => {
		const clock = { now: 0 };
		const { fence, posted } = fenceAt(clock);
		clock.now = RESUME_FENCE_GAP_MS;
		fence.tick();
		clock.now += RESUME_FENCE_GAP_MS;
		fence.tick();
		assert.deepStrictEqual(
			posted.map(({ id }) => id),
			[1, 2]
		);
		fence.release(1);
		assert.strictEqual(fence.fenced(), true, 'the reply to the first stall does not cover the second');
		fence.release(2);
		assert.strictEqual(fence.fenced(), false);
	});

	it('defers an action to the release, and runs it at once with no barrier open', () => {
		const clock = { now: 0 };
		const { fence } = fenceAt(clock);
		const ran = [];
		fence.afterBarrier(() => ran.push('open'));
		clock.now = RESUME_FENCE_GAP_MS;
		assert.strictEqual(fence.fenced(), true);
		fence.afterBarrier(() => ran.push('held'));
		assert.deepStrictEqual(ran, ['open']);
		fence.release(1);
		assert.deepStrictEqual(ran, ['open', 'held']);
	});

	it('keeps a deferred action for a stall that ended with the reply queued', () => {
		const clock = { now: 0 };
		const { fence, posted } = fenceAt(clock);
		const ran = [];
		clock.now = RESUME_FENCE_GAP_MS;
		fence.fenced();
		fence.afterBarrier(() => ran.push('held'));
		clock.now += RESUME_FENCE_GAP_MS;
		fence.release(1);
		assert.deepStrictEqual(ran, []);
		assert.strictEqual(posted.length, 2);
		fence.release(2);
		assert.deepStrictEqual(ran, ['held']);
	});

	it('runs a deferred action when an unanswered barrier lifts', () => {
		const clock = { now: 0 };
		const { fence } = fenceAt(clock, { liftAfterMs: 2_000 });
		const ran = [];
		clock.now = RESUME_FENCE_GAP_MS;
		fence.fenced();
		fence.afterBarrier(() => ran.push('held'));
		clock.now += 2_000;
		assert.strictEqual(fence.fenced(), false);
		assert.deepStrictEqual(ran, ['held']);
	});

	it('the main thread counts a barrier as the worker reporting before it replies', () => {
		const replies = [];
		const worker = {
			resources: { receivedAtMonotonic: 1 },
			postMessage(message) {
				replies.push({ message, receivedAt: this.resources.receivedAtMonotonic });
			},
		};
		answerResumeBarrier({ id: 4 }, worker);
		assert.deepStrictEqual(replies[0].message, { type: RESUME_BARRIER_MESSAGE, id: 4 });
		assert.ok(replies[0].receivedAt > 1, 'stamped before the reply, so no tick after it reads the stall');
		assert.doesNotThrow(() => answerResumeBarrier({ id: 5 }, undefined));
	});

	it('lifts a barrier the main thread never answers', () => {
		const clock = { now: 0 };
		const { fence } = fenceAt(clock, { liftAfterMs: 2_000 });
		clock.now = RESUME_FENCE_GAP_MS;
		assert.strictEqual(fence.fenced(), true);
		clock.now += 1_999;
		assert.strictEqual(fence.fenced(), true);
		clock.now += 1;
		assert.strictEqual(fence.fenced(), false);
	});

	it('holds nothing when the barrier cannot be posted', () => {
		const clock = { now: 0 };
		const fence = createResumeFence({
			now: () => clock.now,
			post() {
				throw new Error('port closed');
			},
		});
		clock.now = RESUME_FENCE_GAP_MS;
		assert.strictEqual(fence.fenced(), false);
	});

	it('gates on the owner marker first (no fence runs on a thread without a parent port)', () => {
		assert.strictEqual(ownsSubscriptionTruth(undefined), false);
		assert.strictEqual(ownsSubscriptionTruth({ nodeSubscriptions: undefined }), false);
		assert.strictEqual(ownsSubscriptionTruth({ nodeSubscriptions: [] }), true);
	});

	it('the reply reaches the worker after every retirement posted before it', async () => {
		const { port1: main, port2: worker } = new MessageChannel();
		const seen = [];
		const clock = { now: 0 };
		const fence = createResumeFence({ now: () => clock.now, post: (message) => worker.postMessage(message) });
		const ownerConnection = { nodeSubscriptions: [{ name: 'peer' }] };
		const owns = () => ownerConnection.nodeSubscriptions !== undefined && !fence.fenced();
		main.postMessage({ type: 'unsubscribe-from-node', clearStatus: true });
		main.on('message', (message) => {
			if (message.type === RESUME_BARRIER_MESSAGE) answerResumeBarrier(message, main);
		});
		clock.now = RESUME_FENCE_GAP_MS + 1;
		assert.strictEqual(owns(), false, 'held from the first write after the stall');
		const released = new Promise((resolve) => {
			worker.on('message', (message) => {
				if (message.type === 'unsubscribe-from-node') {
					seen.push('retired');
					ownerConnection.nodeSubscriptions = undefined;
				} else if (message.type === RESUME_BARRIER_MESSAGE) {
					seen.push('released');
					fence.release(message.id);
					resolve();
				}
			});
		});
		await released;
		assert.deepStrictEqual(seen, ['retired', 'released']);
		assert.strictEqual(owns(), false, 'the retired session never regains the write');
		main.close();
		await once(worker, 'close', { signal: AbortSignal.timeout(2_000) });
	});
});
