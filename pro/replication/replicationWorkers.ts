import { sinceLastWorkerReport, workers } from '../../server/threads/manageThreads.js';
import { isWorkerPoolActive } from '../../server/threads/workerPools.ts';
import { THREAD_TYPES } from '../../utility/hdbTerms.ts';

/**
 * Whether `worker` may own replication work: a (peer, database) subscription or a database's record-lock
 * coordination. The dedicated `replication` pool's workers whenever the pool runs — even while all of its
 * members are restarting, so placement defers rather than moving to HTTP workers that do not own the
 * replication port — and otherwise the `http` workers. A worker dedicated to an isolated application is an
 * `http` worker too, but its event loop and lifecycle belong to that one application, so it is excluded. It
 * still loads replication and can serve `lock()`, so it stays in every record-lock broadcast and fence
 * (harper-pro#974).
 */
export function isReplicationWorker(worker: any): boolean {
	if (isWorkerPoolActive(THREAD_TYPES.REPLICATION)) return worker.name === THREAD_TYPES.REPLICATION;
	return worker.name === THREAD_TYPES.HTTP && worker.application === undefined;
}

export function replicationWorkers(liveWorkers: any[] = workers): any[] {
	return liveWorkers.filter(isReplicationWorker);
}

/**
 * A worker whose event loop has not turned over for this long cannot run a subscription: the re-drives and
 * unsubscribes posted to it sit in its port until it yields again, which in the field was hours (harper#4923).
 * Matches the bound core's pinned-event-loop warning and ITC acknowledgement timeout already use.
 */
export const WORKER_SILENCE_THRESHOLD_MS = 30_000;

/**
 * A sole replication worker silent this long is recycled (harper#5189): no responsive sibling can take its
 * subscriptions, so nothing else recovers them short of a restart. Four times the detection threshold, so a
 * long synchronous stretch that does end is not mistaken for a wedge.
 */
export const WORKER_RECYCLE_SILENCE_MS = 120_000;

/** `now` is on the monotonic clock `sinceLastWorkerReport` reads (`performance.now()`). */
export function isWorkerSilent(worker: any, now = performance.now()): boolean {
	const silence = sinceLastWorkerReport(worker, now);
	return silence !== undefined && silence >= WORKER_SILENCE_THRESHOLD_MS;
}

/**
 * Main thread: every worker that can call a cluster `lock()` or hold a relayed lock handle, so must hear
 * every owner change and fence: HTTP workers (isolated ones included, they run application code) and the
 * replication pool. Not job workers.
 */
export function recordLockParticipantWorkers(liveWorkers: any[] = workers): any[] {
	return liveWorkers.filter((worker) => worker.name === THREAD_TYPES.HTTP || worker.name === THREAD_TYPES.REPLICATION);
}
