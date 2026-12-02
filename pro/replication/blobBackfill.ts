/**
 * The bounded, best-effort queue behind automatic blob backfill (harper#2134): one attempt sequence per
 * record whose blob a replication source could not send, run on the worker that owns the database's
 * peer connections. Nothing here is durable — a crash, an overflow or a donor that stays absent for the
 * whole sequence leaves the record for `repair_blob_data`.
 */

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
}

interface BlobBackfillEntry {
	key: string;
	request: BlobBackfillRequest;
	attempts: number;
	timer?: NodeJS.Timeout;
}

export const DEFAULT_BACKFILL_MAX_PENDING = 10_000;
export const DEFAULT_BACKFILL_CONCURRENCY = 4;
export const DEFAULT_BACKFILL_MAX_ATTEMPTS = 5;
export const DEFAULT_BACKFILL_RETRY_DELAY_MS = 1000;
export const DEFAULT_BACKFILL_COOLDOWN_MS = 30_000;

/** The key type is part of the identity: `1` and `'1'` are different records. */
export function blobBackfillKey(request: BlobBackfillRequest): string {
	const id = request.id;
	const idKey = typeof id === 'object' && id !== null ? 'o:' + JSON.stringify(id) : typeof id + ':' + String(id);
	return request.database + '\0' + request.table + '\0' + idKey;
}

export function createBlobBackfillQueue(options: BlobBackfillQueueOptions) {
	const maxPending = options.maxPending ?? DEFAULT_BACKFILL_MAX_PENDING;
	const concurrency = options.concurrency ?? DEFAULT_BACKFILL_CONCURRENCY;
	const maxAttempts = options.maxAttempts ?? DEFAULT_BACKFILL_MAX_ATTEMPTS;
	const retryDelayMs = options.retryDelayMs ?? DEFAULT_BACKFILL_RETRY_DELAY_MS;
	const cooldownMs = options.cooldownMs ?? DEFAULT_BACKFILL_COOLDOWN_MS;
	const pending = new Map<string, BlobBackfillEntry>();
	const ready: BlobBackfillEntry[] = [];
	// key → when it settled; insertion order is settle order, which is what the pruning walks
	const cooldown = new Map<string, number>();
	let running = 0;
	let dropped = 0;

	function schedule(request: BlobBackfillRequest): 'queued' | 'duplicate' | 'cooling' | 'dropped' {
		const key = blobBackfillKey(request);
		if (pending.has(key)) return 'duplicate';
		const settledAt = cooldown.get(key);
		if (settledAt !== undefined) {
			if (Date.now() - settledAt < cooldownMs) return 'cooling';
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
		ready.push(entry);
		pump();
		return 'queued';
	}

	function pump(): void {
		while (running < concurrency && ready.length > 0) {
			const entry = ready.shift();
			running++;
			void run(entry);
		}
	}

	async function run(entry: BlobBackfillEntry): Promise<void> {
		entry.attempts++;
		let outcome: BlobBackfillOutcome;
		try {
			outcome = await options.attempt(entry.request, entry.attempts);
		} catch {
			outcome = 'error';
		}
		running--;
		if (outcome === 'retry' && entry.attempts < maxAttempts) {
			entry.timer = setTimeout(() => {
				entry.timer = undefined;
				ready.push(entry);
				pump();
			}, retryDelayMs * entry.attempts);
			entry.timer.unref?.();
		} else settle(entry, outcome === 'retry' ? 'exhausted' : outcome);
		pump();
	}

	function settle(entry: BlobBackfillEntry, outcome: BlobBackfillOutcome): void {
		pending.delete(entry.key);
		cooldown.delete(entry.key);
		cooldown.set(entry.key, Date.now());
		if (cooldown.size > maxPending) pruneCooldown();
		try {
			options.onSettled?.(entry.request, outcome, entry.attempts);
		} catch {
			// a reporting failure must not stall the queue
		}
	}

	function pruneCooldown(): void {
		const cutoff = Date.now() - cooldownMs;
		for (const [key, settledAt] of cooldown) {
			if (settledAt >= cutoff) break;
			cooldown.delete(key);
		}
		let excess = cooldown.size - maxPending;
		for (const key of cooldown.keys()) {
			if (excess-- <= 0) break;
			cooldown.delete(key);
		}
	}

	function stats() {
		return { pending: pending.size, ready: ready.length, running, cooling: cooldown.size, dropped };
	}

	/** Test-only: forget every entry and cancel every retry timer. */
	function clear(): void {
		for (const entry of pending.values()) if (entry.timer) clearTimeout(entry.timer);
		pending.clear();
		ready.length = 0;
		cooldown.clear();
		dropped = 0;
	}

	return { schedule, stats, clear };
}
