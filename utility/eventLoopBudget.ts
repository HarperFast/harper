import { types } from 'node:util';
import { isMainThread } from 'node:worker_threads';

// invariants: resources/DESIGN.md, Per-row read work on RocksDB index scans
export const EVENT_LOOP_BUDGET_MS = 2;
// one clock read per row cost about 4% of an indexed 100-row REST query on a worker
const CHECKS_PER_CLOCK_READ = isMainThread ? 1 : 32;
export const CHECKS_BUDGET = Symbol('checks event-loop budget');

let drainedAt = 0;
const waiting: (() => void)[] = [];
let drainScheduled = false;

// one paused reader per check phase, in arrival order, so the readers waiting never add up to more than one budget
function drain() {
	const resume = waiting.shift();
	drainScheduled = false;
	drainedAt = performance.now();
	// resolving runs no code yet, so the reader is released before anything here can throw
	resume?.();
	scheduleDrain();
}

function scheduleDrain() {
	if (drainScheduled || waiting.length === 0) return;
	try {
		setImmediate(drain);
	} catch {
		// with no turn to wait for, the waiting readers resume rather than hang
		for (const resume of waiting.splice(0)) resume();
		return;
	}
	drainScheduled = true;
}

function waitForTurn(resolve: () => void) {
	waiting.push(resolve);
	scheduleDrain();
}

const noop = () => {};
/**
 * Marks a promise held across a pause as observed, so a rejection meanwhile is not reported as unhandled; its
 * consumer still sees it. A promise from another realm (a component's VM context) counts, a custom thenable does not.
 */
export function observePending(value: unknown) {
	if (typeof (value as any)?.then === 'function' && types.isPromise(value)) Promise.prototype.catch.call(value, noop);
}

export class EventLoopBudget {
	#since = 0;
	#unread = 0;
	/** Undefined within budget, so a caller awaits only when one is due. */
	pause(): Promise<void> | undefined {
		if (--this.#unread > 0) return;
		this.#unread = CHECKS_PER_CLOCK_READ;
		const now = performance.now();
		if (this.#since === 0) {
			// a stage first checked inside a drained run shares that run's budget
			this.#since = now - drainedAt < EVENT_LOOP_BUDGET_MS ? drainedAt : now;
			return;
		}
		if (now - (drainedAt > this.#since ? drainedAt : this.#since) < EVENT_LOOP_BUDGET_MS) return;
		return new Promise(waitForTurn);
	}
	/** pause(), reading the clock on every thread: the check after a long synchronous step. */
	pauseNow(): Promise<void> | undefined {
		this.#unread = 0;
		return this.pause();
	}
}
