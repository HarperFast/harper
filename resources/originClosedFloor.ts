import { threadId } from 'node:worker_threads';
import { raiseTimestampFloor, type Transaction as RocksTransaction, type RocksDatabase } from '@harperfast/rocksdb-js';
import * as harperLogger from '../utility/logging/harper_logger.ts';
import { ServerError } from '../utility/errors/hdbError.ts';
import { onMessageByType } from '../server/threads/manageThreads.ts';

/**
 * Origin-closed timestamp floor (harper-pro#922, item 1).
 *
 * Every key that reaches this node's `local` transaction log is reserved on its thread before the
 * handle stages its first write, which is when rocksdb-js freezes it. Each thread publishes, in a
 * per-root-store shared buffer, a lower bound on every key it may still append; a certifier
 * publishes `F ≤ min(a clock sample taken first, every thread's bound)`, so no transaction can later
 * append below `F`. Persisted before it is advertised; the open raises rocksdb-js's process-wide clock
 * above the persisted floor and issuance ceiling, so a restart behind them mints above both. That clock
 * mints for every database in the process, so each database covers its own keys that run ahead of the wall
 * clock, whatever raised it (`noteIssued`). Design: resources/DESIGN.md "Origin-closed timestamp floor".
 */

const SLOTS = 1024;
// One bound word per 64-byte line: writers on neighbouring slots must not bounce a line between cores.
const BOUND_STRIDE = 8;
export const WORD_PROPOSED = 0;
export const WORD_PUBLISHED = 1;
// The highest value this database raised the clock to. Stored after the raise: a thread that reads it and
// then mints is above it, so a handle at or below it was minted before the raise.
export const WORD_ISSUANCE_FLOOR = 2;
// At or above every key this database issued at least a millisecond ahead of the wall clock in this process,
// recorded before that key's ceiling is flushed; a requested claim floor is recorded only once covered.
export const WORD_COVERED = 3;
export const WORD_INITIAL_CEILING = 4;
// One past the highest slot ever claimed: a bounds scan stops there. Raised when a slot is claimed, before
// the claimer reads `proposed`; a sampler raises `proposed` before it loads this, so a claim the sampler's scan
// misses admits only keys above the sampler's value.
export const WORD_SLOT_LIMIT = 5;
// The highest issuance ceiling this process has flushed for this database: a key at or below it needs no flush.
export const WORD_DURABLE_CEILING = 6;
// Used only through its low 32 bits (`FENCE_INDEX`, little-endian), so every access is the same 32-bit range. Low
// bit: no new local write reservation is admitted (a node being removed from its cluster). The rest counts changes,
// so a restore from a record read before a change cannot undo it (`restoreLocalWriteFence`).
export const WORD_WRITE_FENCE = 7;
const FENCE_INDEX = WORD_WRITE_FENCE * 2;
// At or below this key no resume position is issued: the highest reload marker's, or the sample the process's
// first open took of a log that already held entries. 0 until that open decides.
export const WORD_UNRESUMABLE = 8;
// How many reload markers may have reserved a key not yet covered elsewhere: counted before the key is reserved, one in
// a transaction of its own until that settles, one in a caller's until `WORD_RELOAD_JOINED` covers its key.
export const WORD_RELOAD_PENDING = 9;
// A clock sample at or above the highest key a reload marker reserved in a caller's transaction.
export const WORD_RELOAD_JOINED = 10;
export const HEADER_WORDS = 11;
const THREAD_WORDS_OFFSET = HEADER_WORDS;
const BOUND_WORDS_OFFSET = HEADER_WORDS + SLOTS;
const BUFFER_BYTES = (HEADER_WORDS + SLOTS + SLOTS * BOUND_STRIDE) * 8;
const boundIndex = (slot: number) => BOUND_WORDS_OFFSET + slot * BOUND_STRIDE;
const BUFFER_KEY = 'origin-closed-floor';
export const ORIGIN_FLOOR_TICK_MS = 5000;
const PENDING_RETRIES = 8;
const MAX_TIMESTAMP = 8.64e15;
// rocksdb-js refuses to raise its clock more than ten years ahead of the wall clock; a claim stops a year
// short, so the ceiling it persists stays restorable at the next open.
const MAX_CLAIM_LEAD_MS = 9 * 365.25 * 86_400_000;

export const ORIGIN_FLOOR_RETIRE = 'origin-floor-retire';

const RETIRED_BIT = 1n << 40n;
const RESERVATION = Symbol('originFloorReservation');
const REGISTRY = Symbol('originFloorRegistry');
const ISSUANCE_COVER = Symbol('localIssuanceCover');

// Positive doubles order as their bit patterns read as signed 64-bit integers: a compare-and-swap
// maximum on the bits is one on the values, and +1 on the bits is nextafter.
const FLOAT_SCRATCH = new Float64Array(1);
const BITS_SCRATCH = new BigInt64Array(FLOAT_SCRATCH.buffer);
function toBits(value: number): bigint {
	FLOAT_SCRATCH[0] = value;
	return BITS_SCRATCH[0];
}
function fromBits(bits: bigint): number {
	BITS_SCRATCH[0] = bits;
	return FLOAT_SCRATCH[0];
}
const INFINITY_BITS = toBits(Infinity);

// The last wall-clock reading `noteIssued` took on this thread. A key within that reading's millisecond is not
// a millisecond ahead of the wall clock unless the wall clock has since stepped back.
let wallSeen = 0;

/** The next representable timestamp above a positive `value`: the step the native clock breaks ties by. */
export function timestampAbove(value: number): number {
	return fromBits(toBits(value) + 1n);
}

export function timestampBelow(value: number): number {
	return fromBits(toBits(value) - 1n);
}

function storeMaxWord(words: BigInt64Array, index: number, bits: bigint): bigint {
	for (;;) {
		const current = Atomics.load(words, index);
		if (current >= bits) return current;
		if (Atomics.compareExchange(words, index, current, bits) === current) return bits;
	}
}

function storeMax(words: BigInt64Array, index: number, value: number): number {
	return fromBits(storeMaxWord(words, index, toBits(value)));
}

type Reservation = {
	registry: ThreadRegistry;
	key: number;
	released: boolean;
	aroundCallerValue: boolean;
	// the key a retry re-minted after an attempt that wrote no log batch; `key` stays the published bound
	logKey?: number;
};

/**
 * One thread's view of one root store's floor registry. Outstanding reservations sit in a binary
 * min-heap by key with lazy deletion: commits settle roughly oldest-first, so the released key is
 * usually the minimum, and a rescan there would make draining a backlog quadratic.
 */
class ThreadRegistry {
	readonly words: BigInt64Array;
	readonly fenceWords: Int32Array;
	readonly rootStore: RocksDatabase;
	private slot = -1;
	private readonly heap: Reservation[] = [];
	private outstanding = 0;
	private retired = false;
	private released = 0;
	private settledBound = Infinity;
	private coveredThrough = 0;

	constructor(rootStore: RocksDatabase) {
		this.rootStore = rootStore;
		const buffer = rootStore.getUserSharedBuffer(BUFFER_KEY, new ArrayBuffer(BUFFER_BYTES));
		// the buffer lives as long as the process: a thread running another layout would misread every slot
		if (buffer.byteLength !== BUFFER_BYTES)
			throw new Error(
				`The origin-closed floor buffer has another layout (${buffer.byteLength} bytes); restart the process`
			);
		this.words = new BigInt64Array(buffer);
		this.fenceWords = new Int32Array(buffer);
		// a reservation's pending bound is `proposed` as it starts, so it must never be 0
		if (Atomics.load(this.words, WORD_PROPOSED) === 0n)
			storeMax(this.words, WORD_PROPOSED, rootStore.getMonotonicTimestamp());
	}

	private claimSlot(): number {
		const owner = BigInt(threadId + 1);
		for (let slot = 0; slot < SLOTS; slot++) {
			const index = THREAD_WORDS_OFFSET + slot;
			if (Atomics.load(this.words, index) === owner) return slot;
			if (Atomics.compareExchange(this.words, index, 0n, owner) === 0n) {
				Atomics.store(this.words, boundIndex(slot), INFINITY_BITS);
				this.settledBound = Infinity;
				storeMaxWord(this.words, WORD_SLOT_LIMIT, BigInt(slot + 1));
				return slot;
			}
		}
		throw new Error(`No origin-floor slot is free for thread ${threadId} on ${this.rootStore.path}`);
	}

	/**
	 * The store closed on this thread. The slot stays this registry's until its last reservation is
	 * released, flagged so a successor registry on the thread claims a fresh one.
	 */
	retire(): void {
		if (this.retired) return;
		this.retired = true;
		if (this.slot < 0) return registries.delete(this) && undefined;
		if (this.outstanding === 0) this.free();
		else {
			const owner = BigInt(threadId + 1);
			Atomics.compareExchange(this.words, THREAD_WORDS_OFFSET + this.slot, owner, owner | RETIRED_BIT);
		}
	}

	private free(): void {
		Atomics.store(this.words, boundIndex(this.slot), INFINITY_BITS);
		Atomics.store(this.words, THREAD_WORDS_OFFSET + this.slot, 0n);
		this.slot = -1;
		if (this.retired) registries.delete(this);
	}

	private minKey(): number {
		const heap = this.heap;
		while (heap.length > 0 && heap[0].released) {
			this.popMin();
			this.released--;
		}
		return heap.length > 0 ? heap[0].key : Infinity;
	}

	private compact(): void {
		const live = this.heap.filter((reservation) => !reservation.released);
		this.heap.length = 0;
		for (const reservation of live) this.pushHeap(reservation);
		this.released = 0;
	}

	private pushHeap(reservation: Reservation): void {
		const heap = this.heap;
		heap.push(reservation);
		let index = heap.length - 1;
		while (index > 0) {
			const parent = (index - 1) >> 1;
			if (heap[parent].key <= heap[index].key) break;
			[heap[parent], heap[index]] = [heap[index], heap[parent]];
			index = parent;
		}
	}

	private popMin(): void {
		const heap = this.heap;
		const last = heap.pop()!;
		if (heap.length === 0) return;
		heap[0] = last;
		let index = 0;
		for (;;) {
			const left = 2 * index + 1;
			const right = left + 1;
			let smallest = index;
			if (left < heap.length && heap[left].key < heap[smallest].key) smallest = left;
			if (right < heap.length && heap[right].key < heap[smallest].key) smallest = right;
			if (smallest === index) break;
			[heap[smallest], heap[index]] = [heap[index], heap[smallest]];
			index = smallest;
		}
	}

	private publish(bound: number): void {
		if (this.slot < 0) return;
		this.settledBound = bound;
		Atomics.store(this.words, boundIndex(this.slot), toBits(bound));
	}

	freshKey(): number {
		const key = this.rootStore.getMonotonicTimestamp();
		this.noteIssued(key);
		return key;
	}

	/**
	 * A key minted at least a millisecond ahead of the wall clock, after a raise for any database in the
	 * process, would be minted again by a restart before wall time reaches it, so this database's ceiling
	 * covers it before it is used. A key less ahead than that is not covered: a restart takes longer, so the
	 * restarted wall clock is already past it.
	 */
	noteIssued(key: number): void {
		if (key <= this.coveredThrough || (key >= wallSeen && key < wallSeen + 1)) return;
		wallSeen = Date.now();
		if (key >= wallSeen + 1) this.covered(key, true);
	}

	/**
	 * Persist a ceiling above `key` before it is used; open raises the clock above that ceiling. An issued key
	 * counts as issued ahead whether or not its ceiling lands, so a hold step taken during the flush sees it.
	 */
	private covered(key: number, issued: boolean): void {
		if (key <= this.coveredThrough) return;
		const cover: ((key: number) => number) | undefined = (this.rootStore as any)[ISSUANCE_COVER];
		if (!cover) return;
		if (issued) storeMax(this.words, WORD_COVERED, key);
		const durable = fromBits(Atomics.load(this.words, WORD_DURABLE_CEILING));
		this.coveredThrough = key <= durable ? durable : cover(key);
		storeMax(this.words, WORD_DURABLE_CEILING, this.coveredThrough);
		storeMax(this.words, WORD_COVERED, this.coveredThrough);
	}

	coverBeforeClaim(floor: number): void {
		this.covered(floor, false);
	}

	reserve(handle: RocksTransaction, explicit: number | undefined): number {
		const words = this.words;
		if (this.slot < 0) this.slot = this.claimSlot();
		// Pending until the key is decided, carrying a lower bound on it, negated: admission below compares the
		// key against `proposed` after this store, and every outstanding key is at or above the settled bound.
		const pending = Math.min(this.settledBound, fromBits(Atomics.load(words, WORD_PROPOSED)));
		Atomics.store(words, boundIndex(this.slot), toBits(-pending));
		try {
			const current = handle.getTimestamp();
			const bits = toBits(current);
			// Admitting a caller's value would let two local transactions share a key, and a later mint land on
			// it. Every site that installs a caller's value on a handle hands it to `save` as `txnTime`, so a
			// handle without `explicit` carries its own mint.
			const admissible =
				explicit == null &&
				bits >= Atomics.load(words, WORD_PROPOSED) &&
				bits > Atomics.load(words, WORD_ISSUANCE_FLOOR);
			let key = current;
			if (admissible) this.noteIssued(key);
			else {
				key = this.freshKey();
				handle.setTimestamp(key);
			}
			const reservation: Reservation = { registry: this, key, released: false, aroundCallerValue: explicit != null };
			(handle as any)[RESERVATION] = reservation;
			this.pushHeap(reservation);
			this.outstanding++;
			return key;
		} finally {
			this.publish(this.minKey());
		}
	}

	release(reservation: Reservation): void {
		if (reservation.released) return;
		reservation.released = true;
		this.outstanding--;
		this.released++;
		if (this.outstanding === 0) {
			this.heap.length = 0;
			this.released = 0;
			if (this.retired) return this.free();
		} else if (this.released > 64 && this.released > this.outstanding) this.compact();
		this.publish(this.minKey());
	}

	private slotLimit(): number {
		return Math.min(Number(Atomics.load(this.words, WORD_SLOT_LIMIT)), SLOTS);
	}

	holders(): Array<{ threadId: number; bound: number }> {
		const result = [];
		const limit = this.slotLimit();
		for (let slot = 0; slot < limit; slot++) {
			const owner = Atomics.load(this.words, THREAD_WORDS_OFFSET + slot);
			if (owner === 0n) continue;
			const bound = Math.abs(fromBits(Atomics.load(this.words, boundIndex(slot))));
			if (bound !== Infinity) result.push({ threadId: Number(owner & ~RETIRED_BIT) - 1, bound });
		}
		return result;
	}

	lowestOutstanding(): number {
		return this.minKey();
	}

	/**
	 * The lowest bound over owned slots, negated while any slot is pending: a reservation in progress (its
	 * magnitude still bounds that thread), or a `0` — the initial word of a slot whose claimer has not stored
	 * its first bound, and so has reserved nothing yet. A reused slot's stale word in that window only errs low.
	 */
	minBound(): number {
		let min = Infinity;
		let pending = false;
		const limit = this.slotLimit();
		for (let slot = 0; slot < limit; slot++) {
			if (Atomics.load(this.words, THREAD_WORDS_OFFSET + slot) === 0n) continue;
			const bits = Atomics.load(this.words, boundIndex(slot));
			if (bits > 0n) {
				const bound = fromBits(bits);
				if (bound < min) min = bound;
				continue;
			}
			pending = true;
			const bound = -fromBits(bits);
			if (bound > 0 && bound < min) min = bound;
		}
		return pending ? -min : min;
	}
}

const registries = new Set<ThreadRegistry>();

function registryFor(rootStore: RocksDatabase): ThreadRegistry {
	let registry: ThreadRegistry = (rootStore as any)[REGISTRY];
	if (!registry) {
		registry = (rootStore as any)[REGISTRY] = new ThreadRegistry(rootStore);
		registries.add(registry);
	}
	return registry;
}

/** The native timestamp domain: a floor outside it would seed keys `setTimestamp` rejects. */
export function isValidFloor(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < MAX_TIMESTAMP;
}

function assertValidTimestamp(value: number): void {
	if (!(typeof value === 'number' && Number.isFinite(value) && value > 0 && value < MAX_TIMESTAMP))
		throw new Error(`Invalid transaction timestamp: ${String(value)}`);
}

/**
 * Reserve the key `handle` appends to the `local` log with, before its first staged write: the handle's
 * own minted key when admissible, else a fresh one installed on the handle. `explicit` (a context or
 * lock timestamp) is validated and stays the record version; it is never the key, which is what keeps a
 * key unique within the `local` log. Returns the key the handle now carries.
 */
export function reserveLocalKey(rootStore: RocksDatabase, handle: RocksTransaction, explicit?: number): number {
	const existing: Reservation | undefined = (handle as any)[RESERVATION];
	if (existing) return existing.logKey ?? existing.key;
	if (explicit !== undefined) assertValidTimestamp(explicit);
	return registryFor(rootStore).reserve(handle, explicit);
}

export class LocalWritesFencedError extends ServerError {
	constructor(rootStore: RocksDatabase) {
		super(
			`This node is being removed from its cluster and no longer accepts writes to database ${(rootStore as any).databaseName ?? rootStore.path}`,
			503
		);
	}
}

/**
 * `reserveLocalKey` for a write a peer must receive: refused while the database is fenced. Only a new reservation
 * is checked; a handle that already reserved commits what it staged. The second check follows the bound's
 * publication, so a reservation it admits was visible to every floor certified after the fence was set.
 */
export function reserveLocalWriteKey(rootStore: RocksDatabase, handle: RocksTransaction, explicit?: number): number {
	const existing: Reservation | undefined = (handle as any)[RESERVATION];
	if (existing) return existing.logKey ?? existing.key;
	if (explicit !== undefined) assertValidTimestamp(explicit);
	const registry = registryFor(rootStore);
	if (Atomics.load(registry.fenceWords, FENCE_INDEX) & 1) throw new LocalWritesFencedError(rootStore);
	const key = registry.reserve(handle, explicit);
	if (Atomics.load(registry.fenceWords, FENCE_INDEX) & 1) {
		releaseLocalKey(handle);
		throw new LocalWritesFencedError(rootStore);
	}
	return key;
}

function changeWriteFence(words: Int32Array, from: number, fenced: boolean): boolean {
	return Atomics.compareExchange(words, FENCE_INDEX, from, (((from >>> 1) + 1) << 1) | (fenced ? 1 : 0) | 0) === from;
}

/**
 * Set or clear the write fence on every thread of this process. A floor certified at or above the returned target
 * was certified once every reservation admitted before the fence had settled, including a retry that re-keyed
 * above the target (`rekeyLocalRetry`): its original, lower bound holds the floor until it settles.
 */
export function setLocalWriteFence(rootStore: RocksDatabase, fenced: boolean): number {
	// LMDB has no `local` reservations to refuse: a fence there would refuse nothing
	if (!originFloorsDurable(rootStore))
		throw new ServerError('A write fence needs a RocksDB database with a durable origin-closed floor', 400);
	const words = registryFor(rootStore).fenceWords;
	while (!changeWriteFence(words, Atomics.load(words, FENCE_INDEX), fenced));
	return timestampAbove(Math.max(rootStore.getMonotonicTimestamp(), localIssuedAheadThrough(rootStore)));
}

let newRootFence: ((rootStore: RocksDatabase) => boolean) | undefined;

/**
 * Registered by the cluster layer: whether a root opened now starts fenced. A node being removed persists its
 * removal before fencing its roots, so a database created after the removal's last scan admits no local write
 * that the removal's receipts would miss.
 */
export function setNewRootWriteFence(fenced: ((rootStore: RocksDatabase) => boolean) | undefined): void {
	newRootFence = fenced;
}

export function opensFenced(rootStore: RocksDatabase): boolean {
	return newRootFence?.(rootStore) === true;
}

/** Set the fence at open when `fenced` says so (a persisted record, or the new-root predicate), unless the fence changed after it started reading. */
export function restoreLocalWriteFence(rootStore: RocksDatabase, fenced: () => boolean): void {
	const words = registryFor(rootStore).fenceWords;
	const before = Atomics.load(words, FENCE_INDEX);
	if (!(before & 1) && fenced()) changeWriteFence(words, before, true);
}

export function localWritesFenced(rootStore: RocksDatabase): boolean {
	if (typeof rootStore?.getUserSharedBuffer !== 'function') return false;
	return (Atomics.load(registryFor(rootStore).fenceWords, FENCE_INDEX) & 1) !== 0;
}

/**
 * The handle that re-stages a reserved handle's writes (a replay past an open iterator) takes over
 * the reservation and its key, replacing the explicit timestamp the caller installed on it; the
 * retained handle's own batch is never appended, so it holds nothing further.
 */
export function transferLocalKey(from: RocksTransaction, to: RocksTransaction): void {
	const reservation: Reservation | undefined = (from as any)[RESERVATION];
	if (!reservation || (to as any)[RESERVATION]) return;
	const key = reservation.logKey ?? reservation.key;
	if (to.getTimestamp() !== key) to.setTimestamp(key);
	(from as any)[RESERVATION] = undefined;
	(to as any)[RESERVATION] = reservation;
}

export function releaseLocalKey(handle: RocksTransaction | null | undefined): void {
	const reservation: Reservation | undefined = handle && (handle as any)[RESERVATION];
	if (!reservation) return;
	(handle as any)[RESERVATION] = undefined;
	try {
		reservation.registry.release(reservation);
	} catch (error) {
		harperLogger.warn('Error releasing an origin-floor reservation', error);
	}
}

export function isReservedForLocalAppend(handle: RocksTransaction): boolean {
	return (handle as any)[RESERVATION] !== undefined;
}

export function reservedLocalKey(handle: RocksTransaction | undefined): number | undefined {
	const reservation: Reservation | undefined = handle && (handle as any)[RESERVATION];
	return reservation && (reservation.logKey ?? reservation.key);
}

/**
 * A retry whose attempt wrote no log batch logs afresh, under a fresh key, so its version stays above the
 * writes that beat it; the published bound stays at the original, smaller key, which still bounds it.
 * Returns the new key, or undefined when the handle has no reservation or reserved around a caller's value:
 * that write's version is the caller's value whatever its key, so a fresh key would order nothing, and the
 * key it reserved is still unused and above the floor.
 */
export function rekeyLocalRetry(handle: RocksTransaction): number | undefined {
	const reservation: Reservation | undefined = (handle as any)[RESERVATION];
	if (!reservation || reservation.aroundCallerValue) return undefined;
	const key = reservation.registry.freshKey();
	try {
		handle.setTimestamp(key);
	} catch {
		return undefined;
	}
	reservation.logKey = key;
	return key;
}

export function reservedAroundCallerValue(handle: RocksTransaction | undefined): boolean {
	return (handle && (handle as any)[RESERVATION]?.aroundCallerValue) === true;
}

/** The highest value this database raised the clock to: a reservation re-keys a handle minted at or below it. */
export function localIssuanceFloor(rootStore: RocksDatabase): number {
	return fromBits(Atomics.load(registryFor(rootStore).words, WORD_ISSUANCE_FLOOR));
}

/**
 * At or above every key this database issued ahead of the wall clock in this process, by more than a
 * millisecond: such keys are dense, one ulp apart, so a version one ulp above another may already be a key.
 */
export function localIssuedAheadThrough(rootStore: RocksDatabase): number {
	const words = registryFor(rootStore).words;
	return Math.max(fromBits(Atomics.load(words, WORD_ISSUANCE_FLOOR)), fromBits(Atomics.load(words, WORD_COVERED)));
}

export function freshLocalKey(rootStore: any): number {
	return typeof rootStore?.getUserSharedBuffer === 'function'
		? registryFor(rootStore).freshKey()
		: rootStore.getMonotonicTimestamp();
}

/**
 * Claim a record-version floor with a fresh local key, leaving all later local keys above it. A floor
 * ahead of the clock persists its ceiling first, then raises the clock to it.
 */
export function claimLocalKey(rootStore: RocksDatabase, floor: number): number {
	const registry = registryFor(rootStore);
	const below = timestampBelow(floor);
	const sample = rootStore.getMonotonicTimestamp();
	const ahead = sample < floor;
	if (ahead) {
		if (!(floor - Date.now() <= MAX_CLAIM_LEAD_MS))
			throw new ServerError(`A local key cannot be claimed at ${floor}: it is too far ahead of the clock to restore`);
		registry.coverBeforeClaim(floor);
		raiseTimestampFloor(below);
	}
	// even when the clock had passed the floor: a handle minted before the claim must not reserve below it
	storeMax(registry.words, WORD_ISSUANCE_FLOOR, below);
	if (ahead) return registry.freshKey();
	registry.noteIssued(sample);
	return sample;
}

/**
 * Restore a database's persisted bounds before anything on this thread can start a transaction on it: raise
 * the process-wide clock above the origin-closed floor and the issuance ceiling, publish the floor, and
 * install ceiling coverage. The ceiling is the first opener's snapshot: a later opener must not turn
 * headroom another thread reserved into a lead. Persists nothing, so a read-only open stays read-only.
 */
export function seedLocalIssuance(
	rootStore: RocksDatabase,
	ceiling: number,
	cover: (key: number) => number,
	floor = 0
): void {
	if (typeof rootStore?.getUserSharedBuffer !== 'function') return;
	(rootStore as any)[ISSUANCE_COVER] = cover;
	const words = registryFor(rootStore).words;
	const encoded = isValidFloor(ceiling) ? toBits(ceiling) : -1n;
	const prior = Atomics.compareExchange(words, WORD_INITIAL_CEILING, 0n, encoded);
	const initial = prior === 0n ? encoded : prior;
	const recovered = Math.max(initial === -1n ? 0 : fromBits(initial), isValidFloor(floor) ? floor : 0);
	if (recovered > 0) {
		try {
			raiseTimestampFloor(recovered);
		} catch (error) {
			// Minting below a bound this node advertised is the loss the floor exists to prevent, so the open fails.
			throw new ServerError(
				`The persisted transaction-log bounds cannot be restored (origin-closed floor ${floor}, issuance ceiling ${ceiling}): ${(error as Error).message}. Correct the host clock and restart; if it is already correct, the bound was persisted while it ran ahead, and the database opens only once wall time is within ten years of it, with the clock raised that far ahead`
			);
		}
		storeMax(words, WORD_ISSUANCE_FLOOR, recovered);
	}
	publishOriginFloor(rootStore, floor);
}

/**
 * A reload marker an earlier process appended is known to this one only through the log, so the process's first
 * open of a log that holds entries voids every position at or below a sample taken now: the open has raised the
 * clock above the persisted bounds, so the sample is above every key minted before it. Call after
 * `seedLocalIssuance`.
 */
export function seedUnresumableThrough(rootStore: RocksDatabase, holdsEntries: boolean): void {
	if (typeof rootStore?.getUserSharedBuffer !== 'function') return;
	const words = registryFor(rootStore).words;
	const sample = holdsEntries
		? Math.max(rootStore.getMonotonicTimestamp(), fromBits(Atomics.load(words, WORD_ISSUANCE_FLOOR)))
		: Number.MIN_VALUE;
	Atomics.compareExchange(words, WORD_UNRESUMABLE, 0n, toBits(sample));
}

export function raiseUnresumableThrough(rootStore: RocksDatabase, key: number | undefined): void {
	if (typeof rootStore?.getUserSharedBuffer !== 'function' || !isValidFloor(key)) return;
	storeMax(registryFor(rootStore).words, WORD_UNRESUMABLE, key);
}

/**
 * Counts a reload marker until `reloadSettled`: one in a transaction of its own until that settles, one in a caller's
 * until its key is reserved and `reloadJoined` holds a sample above it. Called before the
 * marker raises `WORD_UNRESUMABLE`, which a stream reads before `reloadInFlight`, so one that samples the raised word
 * sees the count. Returns whether it counted, for the caller to settle only then.
 */
export function reloadPending(rootStore: RocksDatabase): boolean {
	if (typeof rootStore?.getUserSharedBuffer !== 'function') return false;
	Atomics.add(registryFor(rootStore).words, WORD_RELOAD_PENDING, 1n);
	return true;
}

/** A reload marker reserved a key at or below `key` in a caller's transaction, which this process does not see settle. */
export function reloadJoined(rootStore: RocksDatabase, key: number | undefined): void {
	if (typeof rootStore?.getUserSharedBuffer !== 'function' || !isValidFloor(key)) return;
	storeMax(registryFor(rootStore).words, WORD_RELOAD_JOINED, key);
}

export function reloadSettled(rootStore: RocksDatabase): void {
	if (typeof rootStore?.getUserSharedBuffer !== 'function') return;
	Atomics.sub(registryFor(rootStore).words, WORD_RELOAD_PENDING, 1n);
}

/**
 * Whether a reload marker may have reserved its key and not yet been appended: one in its own transaction has not
 * settled, or one in a caller's has no published floor above it (a floor is published once nothing can append below).
 */
export function reloadInFlight(rootStore: RocksDatabase): boolean {
	if (typeof rootStore?.getUserSharedBuffer !== 'function') return false;
	const words = registryFor(rootStore).words;
	if (Atomics.load(words, WORD_RELOAD_PENDING) > 0n) return true;
	const joined = fromBits(Atomics.load(words, WORD_RELOAD_JOINED));
	return joined > 0 && !(fromBits(Atomics.load(words, WORD_PUBLISHED)) > joined);
}

export function unresumableThrough(rootStore: RocksDatabase): number {
	if (typeof rootStore?.getUserSharedBuffer !== 'function') return 0;
	return fromBits(Atomics.load(registryFor(rootStore).words, WORD_UNRESUMABLE));
}

/** Whether this engine can make a floor record power-loss durable before it is advertised (`syncWal`). */
export function originFloorsDurable(rootStore: any): boolean {
	return typeof rootStore?.syncWal === 'function';
}

/**
 * Advertise a floor at or below the clock: a certified one is, and the open raises the clock above a
 * restored one before publishing it.
 */
export function publishOriginFloor(rootStore: RocksDatabase, floor: number): void {
	if (typeof rootStore?.getUserSharedBuffer !== 'function') return;
	const words = registryFor(rootStore).words; // every opener can retire a dead thread's bounds, floor or no floor
	if (!isValidFloor(floor)) return;
	storeMax(words, WORD_PROPOSED, floor);
	storeMax(words, WORD_PUBLISHED, floor);
}

/**
 * One certification round: the clock sample and the admission bound come before the bounds are read,
 * so a key minted or adopted after the read is above the candidate. The caller persists, then publishes.
 * `null`: a thread was mid-reservation on every read; the caller retries after a yield, not a tick.
 */
export function certifyOriginFloor(rootStore: RocksDatabase): number | null | undefined {
	const closed = sampleClosedBounds(rootStore);
	if (!closed.settled) return null;
	const candidate = Math.min(closed.sample, closed.bound);
	if (toBits(candidate) <= Atomics.load(registryFor(rootStore).words, WORD_PUBLISHED)) return;
	return candidate;
}

/**
 * Where a new local reader starts so it skips no key reserved now or later: `atOrAbove` is the lowest
 * outstanding reservation (the start is just below it), and `above` is a sample every later key exceeds.
 * A thread still mid-reservation after the retries contributes the lower bound its slot carries.
 */
export function localStartBound(rootStore: RocksDatabase): { atOrAbove: number } | { above: number } | undefined {
	// a closed store's registry is retired; recreating it would retain the closed store
	if (rootStore.status === 'closed') return;
	// A floor published before the sample bounds every key still outstanding at the scan, and is the tighter
	// bound when a carried one is stale. One read after the scan could pass a key the scan saw commit meanwhile.
	const published = fromBits(Atomics.load(registryFor(rootStore).words, WORD_PUBLISHED));
	const closed = sampleClosedBounds(rootStore);
	const bound = Math.max(closed.bound, published);
	return bound <= closed.sample ? { atOrAbove: bound } : { above: closed.sample };
}

/**
 * `localStartBound` for a reader that sees only this thread's commits: the bound is this thread's own lowest
 * outstanding reservation, read without the shared scan; `proposed` is still raised, so a handle minted earlier
 * cannot be admitted below the sample afterwards.
 */
export function threadStartBound(rootStore: RocksDatabase): { atOrAbove: number } | { above: number } | undefined {
	if (rootStore.status === 'closed') return;
	const registry = registryFor(rootStore);
	const words = registry.words;
	const sample = Math.max(rootStore.getMonotonicTimestamp(), fromBits(Atomics.load(words, WORD_ISSUANCE_FLOOR)));
	storeMax(words, WORD_PROPOSED, sample);
	const bound = registry.lowestOutstanding();
	return bound <= sample ? { atOrAbove: bound } : { above: sample };
}

function sampleClosedBounds(rootStore: RocksDatabase): { sample: number; bound: number; settled: boolean } {
	const registry = registryFor(rootStore);
	const words = registry.words;
	const sample = Math.max(rootStore.getMonotonicTimestamp(), fromBits(Atomics.load(words, WORD_ISSUANCE_FLOOR)));
	storeMax(words, WORD_PROPOSED, sample);
	let bound = registry.minBound();
	for (let attempt = 1; attempt < PENDING_RETRIES && bound < 0; attempt++) bound = registry.minBound();
	return bound < 0 ? { sample, bound: -bound, settled: false } : { sample, bound, settled: true };
}

export function getOriginClosedFloor(
	rootStore: RocksDatabase
): { floor: number; lagMs: number; holders: Array<{ threadId: number; bound: number }> } | undefined {
	if (typeof rootStore?.getUserSharedBuffer !== 'function') return;
	const registry = registryFor(rootStore);
	const floor = fromBits(Atomics.load(registry.words, WORD_PUBLISHED));
	if (!(floor > 0)) return;
	return { floor, lagMs: Date.now() - floor, holders: registry.holders() };
}

export function forgetOriginFloorRegistry(rootStore: RocksDatabase): void {
	const registry: ThreadRegistry | undefined = (rootStore as any)?.[REGISTRY];
	if (!registry) return;
	registry.retire(); // leaves the retirement scan once its last reservation has freed its slot
	(rootStore as any)[REGISTRY] = undefined;
}

/**
 * Free a dead thread's slots. Called only after the worker's native env teardown, which closes its
 * handles with their commits drained (main's `worker.on('exit')`); the worker's own exit event fires
 * before that, while a queued commit can still append. One compare-and-swap per slot: an unowned
 * slot's bound is never read, and a claimer writes its own bound after it owns the slot, so there is
 * no window in which a stale store could erase a successor's bound.
 */
export function retireOriginFloorSlots(exitedThreadId: number): void {
	const owner = BigInt(exitedThreadId + 1);
	for (const registry of registries) {
		for (let slot = 0; slot < SLOTS; slot++) {
			const index = THREAD_WORDS_OFFSET + slot;
			if (Atomics.compareExchange(registry.words, index, owner, 0n) === owner) continue;
			Atomics.compareExchange(registry.words, index, owner | RETIRED_BIT, 0n);
		}
	}
}

onMessageByType(ORIGIN_FLOOR_RETIRE, (message: { threadId: number }) => retireOriginFloorSlots(message.threadId));
