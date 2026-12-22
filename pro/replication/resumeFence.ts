import { parentPort } from 'worker_threads';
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
 * posted while the worker was stalled has run and cleared its session's marker. A stall too short to have
 * been relocated costs one round trip of held writes, which the next pong restores.
 *
 * The gap check runs both from the timer and at each write, so it holds whichever the resumed event loop runs
 * first. Half the main thread's silence threshold: a worker relocated after 30 s without a report has
 * certainly not turned its timer for 15 s.
 */
export const RESUME_FENCE_GAP_MS = WORKER_SILENCE_THRESHOLD_MS / 2;
const RESUME_FENCE_TICK_MS = 1_000;
// Lifts the fence if the reply never comes, so a lost message cannot silence this worker's truth for good.
const RESUME_FENCE_LIFT_MS = WORKER_SILENCE_THRESHOLD_MS;
export const RESUME_BARRIER_MESSAGE = 'replication-resume-barrier';

export interface ResumeFence {
	/** Whether subscription-truth writes are held right now; opens the barrier if the loop was just held. */
	fenced(): boolean;
	/** The timer's turn: records that the loop is turning, opening the barrier first if it was held. */
	tick(): void;
	/** A barrier reply from the main thread. */
	release(id: number): void;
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
	function check(at: number): boolean {
		if (barrier !== undefined) {
			if (at - openedAt < liftAfterMs) return true;
			logger.warn(`Replication resume barrier ${barrier} got no reply in ${liftAfterMs}ms; lifting it`);
			barrier = undefined;
		}
		const held = at - lastTurnAt;
		if (held < gapMs) return false;
		barrier = ++nextId;
		openedAt = at;
		// The loop is turning again from here on, so the next check measures from now.
		lastTurnAt = at;
		logger.info(
			`Replication worker resumed after ${Math.round(held / 1000)}s; holding subscription truth until the main thread confirms its queued messages have run`
		);
		try {
			post({ type: RESUME_BARRIER_MESSAGE, id: barrier });
		} catch (error) {
			logger.warn('Could not post the replication resume barrier', error);
			barrier = undefined;
			return false;
		}
		return true;
	}
	return {
		fenced: () => check(now()),
		tick() {
			const at = now();
			check(at);
			lastTurnAt = at;
		},
		release(id) {
			if (id === barrier) barrier = undefined;
		},
	};
}

let fence: ResumeFence | undefined;
if (parentPort) {
	const port = parentPort;
	fence = createResumeFence({ post: (message) => port.postMessage(message) });
	setInterval(() => fence.tick(), RESUME_FENCE_TICK_MS).unref();
	onMessageByType(RESUME_BARRIER_MESSAGE, (message) => fence.release(message.id));
}

/**
 * Whether `connection` may write the (database, peer) subscription truth (state, liveness, close code): it
 * owns the subscription (`nodeSubscriptions`, harper-pro#431) and this worker is not waiting out a resume
 * barrier. Every owner-class write and the fire classification read this, never the marker alone.
 */
export function ownsSubscriptionTruth(connection: { nodeSubscriptions?: unknown } | undefined): boolean {
	return connection?.nodeSubscriptions !== undefined && !fence?.fenced();
}

/** Main thread: answers a worker's resume barrier down the channel its retirements were posted on. */
export function answerResumeBarrier(message: { id: number }, port: { postMessage(message: unknown): void }) {
	try {
		port?.postMessage({ type: RESUME_BARRIER_MESSAGE, id: message.id });
	} catch (error) {
		logger.warn('Could not answer a replication resume barrier', error);
	}
}
