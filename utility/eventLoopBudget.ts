import { isMainThread } from 'node:worker_threads';

// utility/DESIGN.md: async read loops pause on a shared time budget
export const EVENT_LOOP_BUDGET_MS = 2;
// the main thread serves the operations domain socket and analytics, so there every stage of a read checks
export const BUDGET_EVERY_STAGE = isMainThread;
// on an iterable whose own iteration checks once per row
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
	/** Undefined within budget, so a caller awaits only when one is due. */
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
