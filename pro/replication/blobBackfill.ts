// The in-memory, best-effort queue behind automatic blob backfill (harper#2134). Nothing here is
// durable: a crash, an overflow or a donor absent for a whole attempt sequence leaves the record
// for `repair_blob_data`.
import { createBackoff, type Backoff } from './backoff.ts';

export type BlobBackfillOutcome =
	'repaired' | 'healthy' | 'superseded' | 'retry' | 'unrepairable' | 'exhausted' | 'error';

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
}

const DEFAULT_MAX_PENDING = 10_000;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_RETRY_DELAY_MS = 1000;
const DEFAULT_COOLDOWN_MS = 30_000;
const READY_COMPACTION_THRESHOLD = 1024;

// A BigInt is tagged outside the value space, so no string component can spell the same key.
function keyEncodable(value: unknown): unknown {
	if (typeof value === 'bigint') return { $bigint: value.toString() };
	if (Array.isArray(value)) return value.map(keyEncodable);
	return value;
}

/** The key type is part of the identity: `1` and `'1'` are different records. */
export function blobBackfillKey(request: BlobBackfillRequest): string {
	const id = request.id;
	const idKey =
		typeof id === 'object' && id !== null ? 'o:' + JSON.stringify(keyEncodable(id)) : typeof id + ':' + String(id);
	return request.database + '\0' + request.table + '\0' + idKey;
}

const isNewer = (candidate: number | undefined, current: number | undefined) =>
	typeof candidate === 'number' && (typeof current !== 'number' || candidate > current);

export function createBlobBackfillQueue(options: BlobBackfillQueueOptions) {
	const maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
	const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
	const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
	const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
	const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
	const now = options.now ?? Date.now;
	const schedule = options.setTimeout ?? setTimeout;
	const cancel = options.clearTimeout ?? clearTimeout;
	const pending = new Map<string, BlobBackfillEntry>();
	let ready: BlobBackfillEntry[] = [];
	let readyHead = 0;
	// key → when it settled and for which version; insertion order is settle order, which the pruning walks
	const cooldown = new Map<string, { at: number; version?: number }>();
	let running = 0;
	let dropped = 0;

	function scheduleRequest(request: BlobBackfillRequest): 'queued' | 'updated' | 'duplicate' | 'cooling' | 'dropped' {
		const key = blobBackfillKey(request);
		const existing = pending.get(key);
		if (existing) {
			if (!isNewer(request.version, existing.request.version)) return 'duplicate';
			existing.request = request;
			existing.attempts = 0;
			existing.backoff?.reset();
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
		entry.attempts++;
		let outcome: BlobBackfillOutcome;
		try {
			outcome = await options.attempt(request, entry.attempts);
		} catch {
			outcome = 'error';
		}
		running--;
		if (entry.request !== request) {
			entry.attempts = 0;
			entry.backoff?.reset();
			enqueue(entry);
		} else if (outcome === 'retry') {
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
		for (const entry of pending.values()) if (entry.timer !== undefined) cancel(entry.timer);
		pending.clear();
		ready = [];
		readyHead = 0;
		cooldown.clear();
		dropped = 0;
	}

	return { schedule: scheduleRequest, stats, clear };
}
