// The in-memory, best-effort queue behind automatic blob backfill (harper#2134). Nothing here is
// durable: a crash, an overflow or a donor absent for a whole attempt sequence leaves the record
// for `repair_blob_data`.
import { toBufferKey } from 'ordered-binary';
import { createBackoff, type Backoff } from './backoff.ts';

export type BlobBackfillOutcome =
	'repaired' | 'healthy' | 'superseded' | 'retry' | 'busy' | 'unrepairable' | 'exhausted' | 'error';

export interface BlobBackfillRequest {
	database: string;
	table: string;
	id: unknown;
	version?: number;
	sourceNode?: string;
}

export interface BlobBackfillQueueOptions {
	attempt: (request: BlobBackfillRequest, attempts: number) => Promise<BlobBackfillOutcome>;
	onSettled?: (request: BlobBackfillRequest, outcome: BlobBackfillOutcome, attempts: number) => void;
	onDropped?: (request: BlobBackfillRequest, pending: number) => void;
	maxPending?: number;
	concurrency?: number;
	maxAttempts?: number;
	retryDelayMs?: number;
	cooldownMs?: number;
	/** How long a key may wait on another worker's attempt, or on a reconnecting donor link, without spending its own. */
	busyLimitMs?: number;
	busyDelayMs?: number;
	random?: () => number;
	now?: () => number;
	setTimeout?: (callback: () => void, ms: number) => unknown;
	clearTimeout?: (timer: unknown) => void;
}

interface BlobBackfillEntry {
	key: string;
	request: BlobBackfillRequest;
	attempts: number;
	backoff?: Backoff;
	timer?: unknown;
	busySince?: number;
	busyTurns?: number;
}

const DEFAULT_MAX_PENDING = 10_000;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_RETRY_DELAY_MS = 1000;
const DEFAULT_COOLDOWN_MS = 30_000;
// well past a typical fetch (a 60 s answer deadline, then an idle-bounded transfer); a longer hold spends attempts
const DEFAULT_BUSY_LIMIT_MS = 150_000;
const DEFAULT_BUSY_DELAY_MS = 2_000;
const BUSY_DELAY_MAX_FACTOR = 16;
const READY_COMPACTION_THRESHOLD = 1024;

/**
 * The stores' key identity, as `writeKeyId` in DatabaseTransaction derives it: the ordered-binary
 * encoding, under which `1n` and `1` are one record while `[0]` and `[-0]` are two. An id the encoding
 * refuses keeps a typed JSON form, with BigInts tagged outside the value space.
 */
export function blobBackfillKey(request: BlobBackfillRequest): string {
	return request.database + '\0' + request.table + '\0' + idKey(request.id);
}

function idKey(id: unknown): string {
	const stored = typeof id !== 'symbol' && id != null ? storedKey(id) : undefined;
	if (stored !== undefined) return stored;
	if (typeof id !== 'object' || id === null) return typeof id + ':' + String(id);
	try {
		return 'o:' + JSON.stringify(keyEncodable(id));
	} catch {
		return 's:' + String(id);
	}
}

function storedKey(id: unknown): string | undefined {
	try {
		return 'k:' + toBufferKey(id as any).toString('latin1');
	} catch {
		return undefined;
	}
}

function keyEncodable(value: unknown): unknown {
	if (typeof value === 'bigint') return { $bigint: value.toString() };
	if (Array.isArray(value)) return value.map(keyEncodable);
	if (value && typeof value === 'object') {
		const plain: Record<string, unknown> = {};
		for (const [name, field] of Object.entries(value)) plain[name] = keyEncodable(field);
		return plain;
	}
	return value;
}

const MAX_TRACKED_FRAMES = 1024;

/**
 * Announces a receiver's blob gaps only once the frame holding the record has committed: the stored row
 * is what a repair pairs the donor's bytes with. A gap whose frame is still applying waits for that
 * frame's commit; one whose frame failed is never announced. Frames are numbered by the caller in
 * arrival order. Both tables are bounded: a frame that never reports back is forgotten oldest-first.
 */
export function createFrameGapGate(announce: (gap: BlobBackfillRequest) => void, maxTracked = MAX_TRACKED_FRAMES) {
	let lastCommitted = 0;
	const parked = new Map<number, BlobBackfillRequest[]>();
	const failed = new Set<number>();
	// every failed frame at or below this was forgotten; a late gap from that range is dropped, not announced
	let forgottenFailures = 0;
	const forgetOldest = (table: Map<number, unknown>) => {
		if (table.size < maxTracked) return;
		const oldest = table.keys().next();
		if (!oldest.done) table.delete(oldest.value);
	};
	return {
		committed(frame: number): void {
			if (frame > lastCommitted) lastCommitted = frame;
			if (parked.size === 0) return;
			const gaps = parked.get(frame);
			if (!gaps) return;
			parked.delete(frame);
			for (const gap of gaps) announce(gap);
		},
		/** `afterCommit`: the frame's rows committed and only a later step failed, so its gaps stand. */
		failed(frame: number, afterCommit = false): void {
			if (afterCommit) return;
			if (parked.size > 0) parked.delete(frame);
			if (failed.size >= maxTracked) {
				const oldest = failed.values().next().value as number;
				failed.delete(oldest);
				if (oldest > forgottenFailures) forgottenFailures = oldest;
			}
			failed.add(frame);
		},
		gap(frame: number, gap: BlobBackfillRequest): 'announced' | 'parked' | 'dropped' {
			if (failed.has(frame) || frame <= forgottenFailures) return 'dropped';
			if (frame <= lastCommitted) {
				announce(gap);
				return 'announced';
			}
			let gaps = parked.get(frame);
			if (!gaps) {
				forgetOldest(parked);
				parked.set(frame, (gaps = []));
			}
			gaps.push(gap);
			return 'parked';
		},
	};
}

interface LockingStore {
	tryLock?(key: string): unknown;
	unlock?(key: string): unknown;
}

/**
 * Run one backfill attempt under a lock every worker thread sees, so a gap relayed to several workers
 * has one fetch in flight; a worker that finds the lock taken is told 'busy' and retries later.
 */
export async function runExclusiveBackfill<T>(
	store: LockingStore | undefined,
	request: BlobBackfillRequest,
	attempt: () => Promise<T>
): Promise<T | 'busy'> {
	if (typeof store?.tryLock !== 'function') return attempt();
	const lockKey = 'blob-backfill:' + Buffer.from(blobBackfillKey(request), 'latin1').toString('hex');
	if (!store.tryLock(lockKey)) return 'busy';
	try {
		return await attempt();
	} finally {
		store.unlock?.(lockKey);
	}
}

const isNewer = (candidate: number | undefined, current: number | undefined) =>
	typeof candidate === 'number' && (typeof current !== 'number' || candidate > current);

export function createBlobBackfillQueue(options: BlobBackfillQueueOptions) {
	const maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
	const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
	const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
	const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
	const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
	const busyLimitMs = options.busyLimitMs ?? DEFAULT_BUSY_LIMIT_MS;
	const busyDelayMs = options.busyDelayMs ?? DEFAULT_BUSY_DELAY_MS;
	const random = options.random ?? Math.random;
	const now = options.now ?? Date.now;
	const schedule = options.setTimeout ?? setTimeout;
	const cancel = options.clearTimeout ?? clearTimeout;
	const pending = new Map<string, BlobBackfillEntry>();
	let ready: BlobBackfillEntry[] = [];
	let readyHead = 0;
	// settle-ordered, so pruneCooldown can stop at the first entry still cooling
	const cooldown = new Map<string, { at: number; version?: number }>();
	let running = 0;
	let dropped = 0;
	let generation = 0;

	function scheduleRequest(request: BlobBackfillRequest): 'queued' | 'updated' | 'duplicate' | 'cooling' | 'dropped' {
		const key = blobBackfillKey(request);
		const existing = pending.get(key);
		if (existing) {
			if (!isNewer(request.version, existing.request.version)) return 'duplicate';
			existing.request = request;
			existing.attempts = 0;
			existing.backoff?.reset();
			existing.busySince = undefined;
			existing.busyTurns = 0;
			if (existing.timer !== undefined) {
				cancel(existing.timer);
				existing.timer = undefined;
				enqueue(existing);
			}
			return 'updated';
		}
		const settled = cooldown.get(key);
		if (settled !== undefined) {
			if (now() - settled.at < cooldownMs && !isNewer(request.version, settled.version)) return 'cooling';
			cooldown.delete(key);
		}
		if (pending.size >= maxPending) {
			dropped++;
			try {
				options.onDropped?.(request, pending.size);
			} catch {
				// a reporting failure must not reach the receive path
			}
			return 'dropped';
		}
		const entry: BlobBackfillEntry = { key, request, attempts: 0 };
		pending.set(key, entry);
		enqueue(entry);
		return 'queued';
	}

	function enqueue(entry: BlobBackfillEntry): void {
		ready.push(entry);
		pump();
	}

	function dequeue(): BlobBackfillEntry | undefined {
		if (readyHead >= ready.length) return undefined;
		const entry = ready[readyHead++];
		if (readyHead >= READY_COMPACTION_THRESHOLD && readyHead * 2 >= ready.length) {
			ready = ready.slice(readyHead);
			readyHead = 0;
		}
		return entry;
	}

	function pump(): void {
		while (running < concurrency) {
			const entry = dequeue();
			if (!entry) break;
			running++;
			void run(entry);
		}
	}

	async function run(entry: BlobBackfillEntry): Promise<void> {
		const request = entry.request;
		const started = generation;
		entry.attempts++;
		let outcome: BlobBackfillOutcome;
		try {
			outcome = await options.attempt(request, entry.attempts);
		} catch {
			outcome = 'error';
		}
		running--;
		if (started !== generation) {
			// cleared while running: the entry is gone, and its key may already be admitted again
		} else if (entry.request !== request) {
			entry.attempts = 0;
			entry.backoff?.reset();
			entry.busySince = undefined;
			entry.busyTurns = 0;
			enqueue(entry);
		} else if (outcome === 'busy' && now() - (entry.busySince ??= now()) < busyLimitMs) {
			// another worker is fetching this record, or every donor link is reconnecting: wait without spending an
			// attempt, backing off so a burst of waiting keys does not poll once a second each
			entry.attempts--;
			const turns = (entry.busyTurns = (entry.busyTurns ?? 0) + 1);
			entry.timer = schedule(
				() => {
					entry.timer = undefined;
					enqueue(entry);
				},
				Math.round(busyDelayMs * Math.min(2 ** (turns - 1), BUSY_DELAY_MAX_FACTOR) * (0.5 + random() / 2))
			);
			(entry.timer as { unref?: () => void } | undefined)?.unref?.();
		} else if (outcome === 'retry' || outcome === 'busy') {
			// a key whose busy allowance is spent keeps it spent
			if (outcome === 'retry') {
				entry.busySince = undefined;
				entry.busyTurns = 0;
			}
			entry.backoff ??= createBackoff({
				initialMs: retryDelayMs,
				maxMs: retryDelayMs * maxAttempts,
				maxAttempts: maxAttempts - 1,
				random: options.random,
				now: options.now,
			});
			const delay = entry.backoff.nextDelay();
			if (delay === undefined) settle(entry, 'exhausted');
			else {
				entry.timer = schedule(() => {
					entry.timer = undefined;
					enqueue(entry);
				}, delay);
				(entry.timer as { unref?: () => void } | undefined)?.unref?.();
			}
		} else settle(entry, outcome);
		pump();
	}

	function settle(entry: BlobBackfillEntry, outcome: BlobBackfillOutcome): void {
		pending.delete(entry.key);
		cooldown.delete(entry.key);
		cooldown.set(entry.key, { at: now(), version: entry.request.version });
		if (cooldown.size > maxPending) pruneCooldown();
		try {
			options.onSettled?.(entry.request, outcome, entry.attempts);
		} catch {
			// a reporting failure must not stall the queue
		}
	}

	function pruneCooldown(): void {
		const cutoff = now() - cooldownMs;
		for (const [key, settled] of cooldown) {
			if (settled.at >= cutoff) break;
			cooldown.delete(key);
		}
		let excess = cooldown.size - maxPending;
		for (const key of cooldown.keys()) {
			if (excess-- <= 0) break;
			cooldown.delete(key);
		}
	}

	function stats() {
		return { pending: pending.size, ready: ready.length - readyHead, running, cooling: cooldown.size, dropped };
	}

	function clear(): void {
		generation++;
		for (const entry of pending.values()) if (entry.timer !== undefined) cancel(entry.timer);
		pending.clear();
		ready = [];
		readyHead = 0;
		cooldown.clear();
		dropped = 0;
	}

	return { schedule: scheduleRequest, stats, clear };
}
