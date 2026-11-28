import { isMainThread } from 'node:worker_threads';

/**
 * Cooperative time budget for long async loops on a shared event loop: a loop checks once per row and pauses only
 * after EVENT_LOOP_BUDGET_MS of continuous work, instead of yielding on every row or never. See utility/DESIGN.md.
 */
export const EVENT_LOOP_BUDGET_MS = 2;
/**
 * Whether the stages every read passes through (record transform, JSON serializer) check too. Only the main thread
 * pays that per-row clock read: it serves the operations domain socket and analytics; a worker's scans still pause
 * where they skip rows.
 */
export const BUDGET_EVERY_STAGE = isMainThread;
/** Marks an iterable whose own iteration checks the budget once per row, so a stage reading it need not check again. */
export const CHECKS_BUDGET = Symbol('checks event-loop budget');

let drainedAt = 0;
const waiting: (() => void)[] = [];
let drainScheduled = false;

// one paused reader per check phase, in arrival order, so the readers waiting never add up to more than one budget
function drain() {
	const resume = waiting.shift();
	drainScheduled = waiting.length > 0;
	if (drainScheduled) setImmediate(drain);
	drainedAt = performance.now();
	resume();
}

function waitForTurn(resolve: () => void) {
	waiting.push(resolve);
	if (!drainScheduled) {
		drainScheduled = true;
		setImmediate(drain);
	}
}

export class EventLoopBudget {
	#since = 0;
	/**
	 * Returns undefined while the current run is within budget; otherwise a promise that resolves on the reader's next
	 * turn. Callers branch on the result, so a run within budget allocates nothing and awaits nothing.
	 */
	pause(): Promise<void> | undefined {
		const now = performance.now();
		if (this.#since === 0) {
			// a stage first checked inside a drained run shares that run's budget
			this.#since = now - drainedAt < EVENT_LOOP_BUDGET_MS ? drainedAt : now;
			return;
		}
		if (now - (drainedAt > this.#since ? drainedAt : this.#since) < EVENT_LOOP_BUDGET_MS) return;
		return new Promise(waitForTurn);
	}
}
