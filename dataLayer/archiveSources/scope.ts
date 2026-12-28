import logger from '../../utility/logging/harper_logger.ts';
import { HttpsGetError, type HttpsGetScope } from '../../utility/httpsGet.ts';
import type { OpenedArchive } from './types.ts';

type Resource = Parameters<HttpsGetScope['track']>[0];

// a resource that never emits `close` once destroyed must not hold the extraction lock forever
const SETTLE_FALLBACK_MS = 5000;
const SETTLED = new HttpsGetError('SETTLED');
const ignore = () => {};

/**
 * Owns everything one archive acquisition opens. Created before the source is opened, so a stall before
 * headers, an `open()` rejection and a refusal mid-body are torn down the same way: `settle()` aborts,
 * destroys every tracked resource, and resolves once each has closed, or after a bounded wait.
 */
export class AcquisitionScope implements HttpsGetScope {
	readonly deadline: number;
	readonly idleTimeoutMs: number;
	readonly settleFallbackMs: number;
	#controller = new AbortController();
	#open = new Map<Resource, Promise<void>>();
	#deadlineTimer: NodeJS.Timeout | undefined;
	#idleTimer: NodeJS.Timeout | undefined;
	#timersStopped = false;
	#idlePaused = false;

	constructor({
		deadline,
		idleTimeoutMs,
		settleFallbackMs = SETTLE_FALLBACK_MS,
	}: {
		deadline: number;
		idleTimeoutMs: number;
		settleFallbackMs?: number;
	}) {
		this.deadline = deadline;
		this.idleTimeoutMs = idleTimeoutMs;
		this.settleFallbackMs = settleFallbackMs;
		this.#deadlineTimer = setTimeout(
			() => this.fail(new HttpsGetError('DEADLINE')),
			Math.max(0, deadline - Date.now())
		);
		this.touch();
	}

	get signal(): AbortSignal {
		return this.#controller.signal;
	}

	touch(): void {
		if (this.#timersStopped || this.signal.aborted) return;
		// called per chunk: re-arm one timer rather than allocate one
		if (this.#idleTimer && !this.#idlePaused) this.#idleTimer.refresh();
		else {
			clearTimeout(this.#idleTimer);
			this.#idleTimer = setTimeout(() => this.fail(new HttpsGetError('IDLE_TIMEOUT')), this.idleTimeoutMs);
		}
		this.#idlePaused = false;
	}

	/** The consumer is not reading, so a quiet source is not idle. */
	pauseIdle(): void {
		clearTimeout(this.#idleTimer);
		this.#idlePaused = true;
	}

	/** The source has delivered everything; nothing it does now can fail the restore. */
	stopTimers(): void {
		this.#timersStopped = true;
		clearTimeout(this.#idleTimer);
		clearTimeout(this.#deadlineTimer);
	}

	fail(reason: Error): void {
		if (this.signal.aborted) return;
		this.#controller.abort(reason);
		for (const resource of this.#open.keys()) resource.destroy();
	}

	track(resource: Resource): void {
		if (this.#open.has(resource)) return;
		// a late socket error after teardown is absorbed here, never uncaught
		(resource as any).on?.('error', ignore);
		// it will not emit `close` again, and waiting on it would hold settle() for the fallback
		if ((resource as any).closed === true) return;
		this.#open.set(
			resource,
			new Promise<void>((resolve) =>
				resource.once('close', () => {
					this.#open.delete(resource);
					resolve();
				})
			)
		);
		if (this.signal.aborted) resource.destroy();
	}

	/** Never rejects. */
	async settle(): Promise<void> {
		this.stopTimers();
		this.fail(SETTLED);
		const pending = [...this.#open.values()];
		if (pending.length === 0) return;
		let fallback: NodeJS.Timeout;
		const closed = await Promise.race([
			Promise.all(pending).then(() => true),
			new Promise<false>((resolve) => (fallback = setTimeout(() => resolve(false), this.settleFallbackMs))),
		]);
		clearTimeout(fallback!);
		if (!closed) logger.warn(`An archive source left ${this.#open.size} resource(s) unclosed after it was destroyed`);
	}
}

export function wasSettled(reason: unknown): boolean {
	return reason === SETTLED;
}

/** What `stageArchive` opens under its extraction lock: the source is opened only inside a scope it owns. */
export class ArchiveAcquisition {
	readonly deadline: number;
	readonly idleTimeoutMs: number;
	readonly open: (scope: AcquisitionScope) => Promise<OpenedArchive>;
	constructor(
		open: ArchiveAcquisition['open'],
		{ deadline, idleTimeoutMs }: { deadline: number; idleTimeoutMs: number }
	) {
		this.open = open;
		this.deadline = deadline;
		this.idleTimeoutMs = idleTimeoutMs;
	}
}
