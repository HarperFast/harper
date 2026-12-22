import { isMainThread, parentPort } from 'node:worker_threads';
import { onMessageByType } from '../../server/threads/manageThreads.js';
import { WORKER_SILENCE_THRESHOLD_MS } from './replicationWorkers.ts';
import * as logger from '../../utility/logging/harper_logger.js';

/**
 * The fence on a resumed worker's subscription-truth writes (harper#5328 item 1, harper#5624).
 *
 * The (database, peer) shared status buffer records no owner. When the main thread moves a subscription off a
 * worker that stopped yielding (harper#4923), it posts that worker an `unsubscribe-from-node {clearStatus}`,
 * which drops the session's owner marker (`nodeSubscriptions`) when the worker drains it. Until then, a pong,
 * handshake or record the resumed worker handles first can stamp `CONNECTED` and fresh liveness (or a close's
 * `DOWN`) over the replacement's state. Nothing in the buffer can tell those writes apart, but the worker
 * itself can tell it was stalled: its own timer stopped firing.
 *
 * So a worker that sees its event loop was held for `gapMs` holds every subscription-truth write until a round
 * trip to the main thread completes. The request goes up `parentPort` and the reply comes back down the same
 * channel the main thread posted the retirement on, after it, so once the reply arrives every retirement
 * posted while the worker was stalled has run and cleared its session's marker. The main thread counts the
 * request as the worker's report, and drops it from the confirmed-silent set, before replying, so no later
 * placement relocates it on the stale age.
 *
 * A held up-write (CONNECTED, liveness) is dropped; the next pong restores it. A held close is deferred to the
 * release (`afterResumeBarrier`) and applied only if its session still owns the subscription then.
 *
 * The gap is checked both on the timer and at each write, so it holds whichever the resumed event loop runs
 * first, and while a barrier is open, so a second stall opens a new one. Half the main thread's silence
 * threshold: a worker relocated after 30 s without a report has not turned its timer for 15 s.
 */
export const RESUME_FENCE_GAP_MS = WORKER_SILENCE_THRESHOLD_MS / 2;
const RESUME_FENCE_TICK_MS = 1_000;
// Lifts the fence if the reply never comes, so a lost message cannot silence this worker's truth for good.
const RESUME_FENCE_LIFT_MS = WORKER_SILENCE_THRESHOLD_MS;
export const RESUME_BARRIER_MESSAGE = 'replication-resume-barrier';

export interface ResumeFence {
	/** Whether subscription-truth writes are held right now; opens a barrier if the loop was just held. */
	fenced(): boolean;
	/** The timer's turn: records that the loop is turning, opening a barrier first if it was held. */
	tick(): void;
	release(id: number): void;
	afterBarrier(action: () => void): void;
}

export function createResumeFence({
	now = () => performance.now(),
	post,
	gapMs = RESUME_FENCE_GAP_MS,
	liftAfterMs = RESUME_FENCE_LIFT_MS,
}: {
	now?: () => number;
	post: (message: { type: string; id: number }) => void;
	gapMs?: number;
	liftAfterMs?: number;
}): ResumeFence {
	let lastTurnAt = now();
	let barrier: number | undefined;
	let openedAt = 0;
	let nextId = 0;
	let deferred: (() => void)[] = [];
	function lift() {
		barrier = undefined;
		const actions = deferred;
		deferred = [];
		for (const action of actions) {
			try {
				action();
			} catch (error) {
				logger.error('Error applying a write held by the replication resume barrier', error);
			}
		}
	}
	function check(at: number): boolean {
		const held = at - lastTurnAt;
		if (held >= gapMs) {
			lastTurnAt = at;
			barrier = ++nextId;
			openedAt = at;
			logger.info(
				`Replication worker resumed after ${Math.round(held / 1000)}s; holding subscription truth until the main thread confirms its queued messages have run`
			);
			try {
				post({ type: RESUME_BARRIER_MESSAGE, id: barrier });
				return true;
			} catch (error) {
				logger.warn('Could not post the replication resume barrier', error);
				lift();
				return false;
			}
		}
		if (barrier === undefined) return false;
		if (at - openedAt < liftAfterMs) return true;
		logger.warn(`Replication resume barrier ${barrier} got no reply in ${liftAfterMs}ms; lifting it`);
		lift();
		return false;
	}
	return {
		fenced: () => check(now()),
		tick() {
			const at = now();
			check(at);
			lastTurnAt = at;
		},
		release(id) {
			// A stall that ended with the reply queued opens a new barrier, which this reply does not answer.
			check(now());
			if (id === barrier) lift();
		},
		afterBarrier(action) {
			if (barrier === undefined) action();
			else deferred.push(action);
		},
	};
}

let fence: ResumeFence | undefined;
/**
 * Starts this worker's fence when a session takes ownership of a subscription, so a stall from then on is
 * measured, and a worker that never owns one (a job or an isolated application's worker) runs no timer.
 */
export function armResumeFence(): ResumeFence | undefined {
	if (fence || !parentPort) return fence;
	const port = parentPort;
	fence = createResumeFence({ post: (message) => port.postMessage(message) });
	setInterval(() => fence.tick(), RESUME_FENCE_TICK_MS).unref();
	onMessageByType(RESUME_BARRIER_MESSAGE, (message) => fence.release(message.id));
	return fence;
}

/**
 * Whether `connection` may write the (database, peer) subscription truth (state, liveness, close code): it
 * owns the subscription (`nodeSubscriptions`, harper-pro#431) and this worker is not waiting out a resume
 * barrier. Every owner-class write and the fire classification read this, never the marker alone.
 *
 * Performance: once armed, this reads `performance.now()` on every call, including once per received record
 * (`noteReceiveLiveness`): about 18 ns per call on Node 24, against microseconds to decode and write the
 * record. The read can't move to the timer: a resumed loop may handle a pong or record before the timer turns.
 */
export function ownsSubscriptionTruth(connection: { nodeSubscriptions?: unknown } | undefined): boolean {
	return connection?.nodeSubscriptions !== undefined && !fence?.fenced();
}

export function afterResumeBarrier(action: () => void): void {
	if (fence) fence.afterBarrier(action);
	else action();
}

let workerResumed: ((worker: unknown) => void) | undefined;

/** Main thread: `listener` runs with the worker before each barrier reply (the reconcile's silence tracking). */
export function onWorkerResumed(listener: (worker: unknown) => void): void {
	workerResumed = listener;
}

/**
 * Main thread: answers a worker's resume barrier down the channel its retirements were posted on. The request
 * proves the worker's loop is turning, so it is recorded as a report first, and the worker leaves the confirmed
 * silent set: a placement after this reply then neither reads the stall's age nor excludes it on an earlier
 * confirmation, so it cannot post a retirement the reply did not precede.
 */
export function answerResumeBarrier(
	message: { id: number },
	port: { postMessage(message: unknown): void; resources?: { receivedAtMonotonic?: number } },
	resumed = workerResumed
) {
	if (!port) return;
	// A worker that has not sent its first resource report yet would otherwise keep its start time as its age.
	(port.resources ??= {}).receivedAtMonotonic = performance.now();
	resumed?.(port);
	try {
		port.postMessage({ type: RESUME_BARRIER_MESSAGE, id: message.id });
	} catch (error) {
		logger.warn('Could not answer a replication resume barrier', error);
	}
}

// At load: a barrier replayed from the queue arrives without its port and gets no reply.
if (isMainThread) onMessageByType(RESUME_BARRIER_MESSAGE, (message, port) => answerResumeBarrier(message, port));
