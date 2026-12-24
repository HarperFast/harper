import { createHash } from 'node:crypto';
import { RocksDatabase, Transaction as RocksTransaction } from '@harperfast/rocksdb-js';
import { getThisNodeName } from '../server/nodeName.ts';
import { ClientError, ResumeHistoryUnavailableError } from '../utility/errors/hdbError.ts';
import { getAuditResumeFloor, getDatabaseGeneration, logHoldsHistoryOf } from './auditStore.ts';
import { commitTrackedRocksTransaction } from './DatabaseTransaction.ts';
import { RecordObject } from './RecordEncoder.ts';
import { exportIdMapping, getNodeNameForId, getThisNodeId } from './nodeIdMapping.ts';
import { getOriginClosedFloor, isValidFloor, originFloorsDurable } from './originClosedFloor.ts';

/**
 * Compact per-origin subscription checkpoint. `S = time - overlap` is the inclusive
 * replay boundary of every member not named in `exceptions`; an exception resumes at its own boundary. The member
 * set is bound by `members`, a digest over every member origin and its database generation, so healthy origins
 * are neither named nor counted while an origin the issuer never saw can still be told apart on resume.
 */
export interface SubscriptionCheckpoint {
	v: 1;
	scope: string;
	time: number;
	overlap: number;
	exceptions: { [originName: string]: number };
	members: string;
}

/** The event-origin tag a progress-reporting subscription carries on each event: the origin's local node id. */
export const ORIGIN_ID = Symbol.for('subscription-origin');
/**
 * A place in one transaction log: just after the transaction that starts at `sequence` (the log file) and `offset`
 * (the byte in it) and has `timestamp`. Entries are appended in the order their commits reach the log, so positions
 * are a total order over one log's transactions whatever their keys.
 *
 * The transaction is named because an offset alone cannot be trusted later: rocksdb-js reads from one without
 * checking it, and a log's appends are not synced at commit, so after a crash of the machine the bytes it names can
 * be lost and written over. A read resumes after the transaction only when the log still holds one with this
 * timestamp at this offset (`RocksTransactionLogStore.positionAfter`). Two transactions of one log share a timestamp
 * only when one is a re-delivery of the other.
 */
export interface LogPosition {
	sequence: number;
	offset: number;
	timestamp: number;
}
/** Before every entry a log holds: a read from it starts at the log's first retained entry. */
export const LOG_START: LogPosition = Object.freeze({ sequence: 0, offset: 0, timestamp: 0 });
/**
 * The order of two transactions of one log is the order of their positions. One transaction can be named from more
 * than one place (the end of the file before it, or behind the entries of an aborted transaction), so positions that
 * compare equal are the same one, and two that do not can still follow the same transaction.
 */
export function comparePositions(a: LogPosition, b: LogPosition): number {
	return a.sequence - b.sequence || a.offset - b.offset;
}
/** The form a position is stored in. */
export type SavedPosition = [sequence: number, offset: number, timestamp: number];
export function savePosition(position: LogPosition): SavedPosition {
	return [position.sequence, position.offset, position.timestamp];
}
/** The position a stored value names, or undefined when it is not one `savePosition` wrote. */
export function loadPosition(saved: unknown): LogPosition | undefined {
	if (!Array.isArray(saved) || saved.length !== 3) return;
	const [sequence, offset, timestamp] = saved;
	if (
		Number.isSafeInteger(sequence) &&
		Number.isSafeInteger(offset) &&
		sequence >= 0 &&
		offset >= 0 &&
		// only the start of a log names no transaction
		(sequence > 0 ? Number.isFinite(timestamp) && timestamp > 0 : offset === 0 && timestamp === 0)
	)
		return { sequence, offset, timestamp };
}
/** What saved positions were saved under: the node whose logs they are places in, and its database generation. */
export interface PositionSource {
	node: string;
	generation: string;
}
/**
 * Whether positions saved under `savedBy` are places in this node's logs: another node's, or another database
 * generation's, name nothing here, wherever they point.
 */
export function positionUsable(savedBy: PositionSource | undefined, here: PositionSource): boolean {
	return savedBy?.node === here.node && savedBy.generation === here.generation;
}
/**
 * A saved cursor as a resume here may use it, or undefined when its log must be read without it. `holds` says
 * whether the log still holds the transaction a position names; the read that starts at the cursor checks the cursor
 * itself.
 */
export function usableCursor(
	saved: LogCursor,
	savedBy: PositionSource | undefined,
	here: PositionSource,
	holds: (position: LogPosition) => boolean
): LogCursor | undefined {
	if (!saved.cursor || !positionUsable(savedBy, here)) return;
	const { cursor, readThrough } = saved;
	if (readThrough && (comparePositions(readThrough, cursor) === 0 || holds(readThrough))) return saved;
	// what the log holds after the cursor is not known to be what was sent, so all of it counts as never sent
	return { cursor, readThrough: cursor };
}
/**
 * On a subscribe request: the subscription keeps a position per transaction log (`subscription.logCursors()`), and
 * each of its events carries its log's name (`LOG_NAME`) and that log's position just before the event's
 * transaction (`LOG_BEFORE`). A `ResumeCursors` value resumes from saved positions. RocksDB collections only.
 */
export const LOG_CURSORS = Symbol('log-cursors');
export const LOG_NAME = Symbol('log-name');
export const LOG_BEFORE = Symbol('log-before');
/**
 * On an event replayed from a saved position in its log: true when its entry is after the log's saved
 * `readThrough`, so it was never sent; false when it had been sent before the save.
 */
export const ARRIVED_AFTER_SAVE = Symbol('arrived-after-save');

/** One log's saved position: where its replay starts, and what the subscription had read when it was saved. */
export interface LogCursor {
	/**
	 * Just before the transaction of the earliest delivery not yet taken. Undefined when the transaction before that
	 * one is not known (the delivery came from a log read by key): the log is read by key again.
	 */
	cursor: LogPosition | undefined;
	/**
	 * Just after the last transaction whose deliveries had all been sent to the consumer: at most what the
	 * subscription had read. What the log holds after it was never sent.
	 */
	readThrough: LogPosition | undefined;
}

export interface ResumeCursors {
	/**
	 * Every delivery sent before the save with a key at or below this was taken: just below the lowest key among
	 * the deliveries held at the save, or the subscription's position when none was.
	 */
	takenThrough: number;
	/** By transaction-log name on this node. */
	logs: Map<string, LogCursor>;
	savedBy: PositionSource;
}
const SEQ_KEY = Symbol.for('seq');
export const COPY_BOUND_KEY = Symbol.for('copyBound');
const COPY_FENCE_KEY = Symbol.for('copyFence');
const EPOCH_BUFFER = 'origin-state-epoch';
const epochWords = new WeakMap<object, Int32Array>();

function epochWord(rootStore: any): Int32Array | undefined {
	if (typeof rootStore?.getUserSharedBuffer !== 'function') return;
	let word = epochWords.get(rootStore);
	if (!word)
		epochWords.set(rootStore, (word = new Int32Array(rootStore.getUserSharedBuffer(EPOCH_BUFFER, new ArrayBuffer(4)))));
	return word;
}

/** Every thread sees a qualifier change once its seq row is committed; an admitted checkpoint rechecks on a change. */
export function bumpOriginStateEpoch(rootStore: any): void {
	const word = epochWord(rootStore);
	if (word) Atomics.add(word, 0, 1);
}

export function readOriginStateEpoch(rootStore: any): number {
	const word = epochWord(rootStore);
	return word ? Atomics.load(word, 0) : 0;
}
/** Above the 30 s certificate cadence plus the 5 s idle round, so a healthy cluster folds into one boundary. */
export const MAX_OVERLAP_MS = 60_000;
const MAX_ORIGINS = 1024;
const MAX_REPLACED_GENERATIONS = 8;
const MAX_EXCLUSIONS = 4;
const MAX_COMBINATIONS = 100_000;
const DIGEST_BYTES = 32;

/** One origin's checkpoint-grade state, merged over every seq row that names it. */
export interface OriginState {
	nodeId: number;
	name: string;
	/** The highest closed floor from a route whose stored prefix below it is complete and full-coverage. */
	floor?: number;
	/** The origin's database generation as certified; undefined from level-1 routes alone, or when unordered. */
	generation?: string;
	/** The origin key the route that certified `floor` has been floor-only from (`0`: the origin's first entry). */
	certifiedFrom?: number;
	fullCoverage?: boolean;
	partialHistory?: boolean;
	hole?: boolean;
	floorRevoked?: boolean;
	/** The floor of a direct route whose rows began with every row the origin had of itself (`wholeByCopy`). */
	wholeByCopyThrough?: number;
}

export interface MemberBoundary {
	boundary: number;
	generation: string;
}

function originHash(name: string, generation: string): Buffer {
	return createHash('sha256').update(name).update('\0').update(generation).digest();
}

function xorInto(target: Buffer, source: Buffer) {
	for (let i = 0; i < DIGEST_BYTES; i++) target[i] ^= source[i];
}

const originHashes = new Map<string, Buffer>();
function cachedOriginHash(name: string, generation: string): Buffer {
	const key = name + '\0' + generation;
	let hash = originHashes.get(key);
	if (!hash) {
		if (originHashes.size >= 4096) originHashes.clear();
		originHashes.set(key, (hash = originHash(name, generation)));
	}
	return hash;
}

/** Order-independent so that a resume can test candidate member sets by subtraction. */
export function membersDigest(members: Iterable<[name: string, generation: string]>): string {
	const digest = Buffer.alloc(DIGEST_BYTES);
	for (const [name, generation] of members) xorInto(digest, cachedOriginHash(name, generation));
	return digest.toString('hex');
}

/**
 * The highest record version an audit-less base copy wrote here, per origin, over every copying peer's
 * `[copyBound, peerId, ...]` rows (`{ [localOriginId]: version }`, written only by `writeCopyBounds`). This node's
 * log of the origin lacks those rows, so no route certified from at or below the bound holds the origin complete. A
 * malformed row throws: a bound read as absent would admit.
 */
export function readCopyBounds(dbisDb: any): Map<number, number> {
	return scanCopyBounds(dbisDb);
}

function scanCopyBounds(dbisDb: any, peers?: Set<number>): Map<number, number> {
	const bounds = new Map<number, number>();
	for (const { key, value } of dbisDb.getRange({ start: COPY_BOUND_KEY, end: [COPY_BOUND_KEY, Buffer.from([0xff])] })) {
		mergeCopyBoundRow(bounds, value);
		// a projection's hole row refuses on its own, through its bound
		if (peers && typeof key?.[1] === 'number' && key[2] !== 'hole') peers.add(key[1]);
	}
	return bounds;
}

function isCopyBound(bound: unknown): bound is number {
	return typeof bound === 'number' && Number.isFinite(bound) && bound >= 0;
}

function mergeCopyBoundRow(bounds: Map<number, number>, row: any): void {
	// a range read decodes a plain object, a point read a record object
	if (!(row instanceof RecordObject)) {
		const prototype = row && typeof row === 'object' ? Object.getPrototypeOf(row) : undefined;
		if (prototype !== Object.prototype && prototype !== null) throw unreadableCopyBound();
	}
	for (const key of Object.keys(row)) {
		const originId = Number(key);
		const bound = row[key];
		if (!(Number.isInteger(originId) && originId >= 0 && String(originId) === key)) throw unreadableCopyBound();
		if (!isCopyBound(bound)) throw unreadableCopyBound();
		if (!(bounds.get(originId)! >= bound)) bounds.set(originId, bound);
	}
}

/**
 * The lock a thread holds on a database's root store for a base copy pass it receives, from before the pass's
 * reservation is written until no row of the pass can still commit. Locks live in the process, so after a
 * restart every reservation is a dead pass's.
 */
export function copyPassLockKey(pass: string | number): unknown[] {
	return ['copy-pass', pass];
}

/** Each base copy pass reservation (`[copyBound, peerId, 'reserved', pass]`) and whether its pass is still live. */
export function copyReservations(rootStore: any): { peerId: number; pass: string | number; live: boolean }[] {
	const reservations: { peerId: number; pass: string | number; live: boolean }[] = [];
	for (const { key } of rootStore.dbisDb.getRange({
		start: COPY_BOUND_KEY,
		end: [COPY_BOUND_KEY, Buffer.from([0xff])],
	})) {
		if (!Array.isArray(key) || key[2] !== 'reserved') continue;
		const [, peerId, , pass] = key;
		reservations.push({ peerId, pass, live: rootStore.hasLock(copyPassLockKey(pass)) });
	}
	return reservations;
}

export interface CopyBoundChange {
	/** Max-merged into the row `[copyBound, peerId, ...at]`. */
	raise?: ReadonlyMap<number, number>;
	at?: (string | number)[];
	/**
	 * Rows `[copyBound, peerId, ...slot]` to remove. Every copied row they covered must already be covered by a row that
	 * stays; their values need not be, since a reservation can over-approximate what its pass copied.
	 */
	release?: (string | number)[][];
	/**
	 * Max-merged into `[copyFence, peerId]`: the log position a copy from the peer started at, below which this node
	 * holds no complete log. Settling a pass never lowers it.
	 */
	fence?: number;
}

/**
 * Applies `change` to a copying peer's bound rows in one commit, under a cross-thread lock on the peer, then bumps the
 * origin-state epoch, so every capture and admitted replay that read the rows before rechecks. The bump runs even when
 * nothing changed: a retry then publishes a commit whose writer stopped before bumping. A database with no epoch is
 * refused before anything is written. Resolves whether a row changed.
 */
export async function writeCopyBounds(
	rootStore: any,
	peerId: number,
	{ raise, at = [], release = [], fence }: CopyBoundChange
): Promise<boolean> {
	const epoch = epochWord(rootStore);
	if (!epoch) {
		throw new Error(
			'This database has no origin-state epoch, so a copy bound written to it could not void the checkpoints it covers'
		);
	}
	if (!(Number.isInteger(peerId) && peerId >= 0)) throw new Error(`Invalid copy bound peer id: ${peerId}`);
	if (
		raise?.size &&
		release.some((slot) => slot.length === at.length && slot.every((part, index) => part === at[index]))
	) {
		throw new Error('A copy bound change cannot raise and release the same row');
	}
	if (raise) {
		for (const [originId, bound] of raise) {
			if (!(Number.isInteger(originId) && originId >= 0 && isCopyBound(bound))) {
				throw new Error(`Invalid copy bound for origin ${originId}: ${bound}`);
			}
		}
	}
	if (fence !== undefined && !isCopyBound(fence)) throw new Error(`Invalid copy fence: ${fence}`);
	const dbisDb = rootStore.dbisDb;
	const rowKey = [COPY_BOUND_KEY, peerId, ...at];
	const fenceKey = [COPY_FENCE_KEY, peerId];
	const plan = () => {
		let row: { [originId: number]: number } | undefined;
		if (raise && raise.size > 0) {
			const merged = new Map<number, number>();
			const existing = dbisDb.getSync(rowKey);
			// rewriting a malformed row from what parses would turn admission's refusal into a lower bound
			if (existing !== undefined) mergeCopyBoundRow(merged, existing);
			let raised = false;
			for (const [originId, bound] of raise) {
				if (!(merged.get(originId)! >= bound)) {
					merged.set(originId, bound);
					raised = true;
				}
			}
			if (raised) row = Object.fromEntries(merged);
		}
		const removals = release
			.map((slot) => [COPY_BOUND_KEY, peerId, ...slot])
			.filter((key) => dbisDb.getSync(key) !== undefined);
		let fenceRow: { fence: number } | undefined;
		if (fence !== undefined) {
			const existing = dbisDb.getSync(fenceKey);
			if (existing !== undefined && !isCopyBound(existing?.fence)) throw unreadableCopyBound();
			if (!(existing?.fence >= fence)) fenceRow = { fence };
		}
		return { row, removals, fenceRow };
	};
	let changed = false;
	if (rootStore instanceof RocksDatabase) {
		let committed = false;
		try {
			await dbisDb.withLock([COPY_BOUND_KEY, peerId], async () => {
				const { row, removals, fenceRow } = plan();
				if (row || removals.length > 0 || fenceRow) {
					const transaction = new RocksTransaction(dbisDb.store);
					try {
						if (row) dbisDb.putSync(rowKey, row, { transaction });
						if (fenceRow) dbisDb.putSync(fenceKey, fenceRow, { transaction });
						for (const key of removals) dbisDb.removeSync(key, { transaction });
						await commitTrackedRocksTransaction(transaction, dbisDb, rootStore);
						committed = true;
					} catch (error) {
						// a staged or rejected transaction stays open and would pin a snapshot
						try {
							transaction.abort();
						} catch {}
						throw error;
					}
					changed = true;
				}
				// copied rows are applied once this resolves and must not outlast the fence that refuses their gap; a
				// fence an earlier write committed and failed to sync is synced here
				if (fence !== undefined && typeof rootStore.syncWal === 'function') await rootStore.syncWal();
			});
		} catch (error) {
			// a commit whose sync then failed is still visible, so its readers recheck
			if (committed) Atomics.add(epoch, 0, 1);
			throw error;
		}
		Atomics.add(epoch, 0, 1);
		return changed;
	} else {
		// one started inside another write transaction commits with that one, or, inside an executing batch, after it
		// while that batch waits on this
		if (rootStore.env?.writeTxn)
			throw new Error('A copy bound commits in a transaction of its own, never inside another');
		changed = await rootStore.transactionAsync(() => {
			const { row, removals, fenceRow } = plan();
			if (row) dbisDb.putSync(rowKey, row);
			if (fenceRow) dbisDb.putSync(fenceKey, fenceRow);
			for (const key of removals) dbisDb.removeSync(key);
			return Boolean(row) || Boolean(fenceRow) || removals.length > 0;
		});
	}
	Atomics.add(epoch, 0, 1);
	return changed;
}

/**
 * The log position below which this node may lack history a copy skipped: the highest copy start any peer's copy
 * recorded. A peer with copy-bound rows but no fence row copied on a build that kept no fence, so where that copy
 * started is unknown and nothing is complete (`Infinity`) until `fenceUnfencedCopies` records one.
 */
export function readCopyFence(dbisDb: any): number {
	const peers = new Set<number>();
	scanCopyBounds(dbisDb, peers);
	return fenceOver(dbisDb, peers);
}

/**
 * Where a portable position's history on this node can begin as far as copies decide it: above every copy bound and
 * at or above the copy fence (`readCopyFence`), in one pass over each range.
 */
export function readCopyHistoryStart(dbisDb: any, rootStore?: any): number {
	// every bound or fence commit bumps the epoch after it lands, so a result read across an unchanged one is current
	const epoch = rootStore && epochWord(rootStore) ? readOriginStateEpoch(rootStore) : undefined;
	const cached = copyHistoryStarts.get(dbisDb);
	if (epoch !== undefined && cached?.epoch === epoch) return cached.start;
	const peers = new Set<number>();
	let start = 0;
	for (const bound of scanCopyBounds(dbisDb, peers).values()) if (bound > start) start = bound;
	const fence = fenceOver(dbisDb, peers);
	if (fence > start) start = fence;
	if (epoch !== undefined && readOriginStateEpoch(rootStore) === epoch) copyHistoryStarts.set(dbisDb, { epoch, start });
	return start;
}
const copyHistoryStarts = new WeakMap<object, { epoch: number; start: number }>();

function fenceOver(dbisDb: any, boundedPeers: Set<number>): number {
	let fence = 0;
	for (const { key, value } of dbisDb.getRange({ start: COPY_FENCE_KEY, end: [COPY_FENCE_KEY, Buffer.from([0xff])] })) {
		if (!isCopyBound(value?.fence)) throw unreadableCopyBound();
		boundedPeers.delete(key[1]);
		if (value.fence > fence) fence = value.fence;
	}
	return boundedPeers.size > 0 ? Infinity : fence;
}

/**
 * A fence no lower than any this node can read: every readable fence and copy bound, and `now`. For a node whose own
 * fence is unknown or unreadable, so a copy from it skips no gap it holds.
 */
export function copyFenceAtLeast(dbisDb: any, now: number): number {
	let fence = now;
	for (const { value } of dbisDb.getRange({ start: COPY_FENCE_KEY, end: [COPY_FENCE_KEY, Buffer.from([0xff])] })) {
		if (isCopyBound(value?.fence) && value.fence > fence) fence = value.fence;
	}
	for (const { key, value } of dbisDb.getRange({ start: COPY_BOUND_KEY, end: [COPY_BOUND_KEY, Buffer.from([0xff])] })) {
		if (key?.[2] === 'hole' || !value || typeof value !== 'object') continue;
		for (const bound of Object.values(value)) if (isCopyBound(bound) && bound > fence) fence = bound;
	}
	return fence;
}

function copyBoundPeers(dbisDb: any): Set<number> {
	const peers = new Set<number>();
	for (const key of dbisDb.getKeys({ start: COPY_BOUND_KEY, end: [COPY_BOUND_KEY, Buffer.from([0xff])] })) {
		if (typeof key?.[1] === 'number' && key[2] !== 'hole') peers.add(key[1]);
	}
	return peers;
}

/**
 * Fences every copy that has no fence (one applied by a build that kept none) at `now`, or at its highest bound if
 * a clock ahead of this one stamped that higher: positions from before are refused on this node, and those issued
 * after resume again. Resolves the number of peers fenced.
 */
export async function fenceUnfencedCopies(rootStore: any, now: number): Promise<number> {
	const dbisDb = rootStore?.dbisDb;
	if (typeof dbisDb?.getKeys !== 'function') return 0;
	let fenced = 0;
	for (const peerId of copyBoundPeers(dbisDb)) {
		if (dbisDb.getSync([COPY_FENCE_KEY, peerId]) !== undefined) continue;
		let fence = now;
		for (const { key, value } of dbisDb.getRange({
			start: COPY_BOUND_KEY,
			end: [COPY_BOUND_KEY, Buffer.from([0xff])],
		})) {
			if (key[1] !== peerId || key[2] === 'hole') continue;
			for (const bound of Object.values(value ?? {})) if (isCopyBound(bound) && bound > fence) fence = bound;
		}
		if (await writeCopyBounds(rootStore, peerId, { fence })) fenced++;
	}
	return fenced;
}

function unreadableCopyBound(): ResumeHistoryUnavailableError {
	return new ResumeHistoryUnavailableError(
		'A copy bound record is unreadable, so no checkpoint can be shown complete; resubscribe to resynchronize'
	);
}

/** Reads every `[seq, peerId]` row and merges the checkpoint-grade state of each origin it names. */
function readOriginStates(auditStore: any, dbisDb: any): Map<number, OriginState> {
	const states = new Map<number, OriginState>();
	const entries = new Map<number, { node: any; routeId: number; seqId: unknown }[]>();
	const generation = getDatabaseGeneration(auditStore)?.id;
	const thisNodeId = getThisNodeId(auditStore);
	const own: OriginState = {
		nodeId: thisNodeId,
		name: getThisNodeName(),
		generation,
		certifiedFrom: 0,
		fullCoverage: true,
	};
	// the own floor certifies only when it was on disk before it was published (`syncWal`)
	const published = originFloorsDurable(auditStore.rootStore) ? getOriginClosedFloor(auditStore.rootStore) : undefined;
	if (published) own.floor = published.floor;
	states.set(thisNodeId, own);
	const copyBounds = readCopyBounds(dbisDb);
	// a copy can restore this node's own lost rows too, which its own log then lacks
	const ownBound = copyBounds.get(thisNodeId);
	if (ownBound !== undefined) own.certifiedFrom = positionAfter(ownBound);
	const checkpointGradeRoute = (node: any) =>
		isValidFloor(node.closedFloor) &&
		typeof node.originGeneration === 'string' &&
		node.fullCoverage === true &&
		node.partialHistory !== true &&
		node.hole !== true &&
		node.floorRevoked !== true;
	const routeCertifies = (node: any) =>
		checkpointGradeRoute(node) &&
		typeof node.certifiedFrom === 'number' &&
		!(node.certifiedFrom > node.closedFloor) &&
		!(node.certifiedFrom <= copyBounds.get(node.id)!);
	for (const { key, value } of dbisDb.getRange({ start: SEQ_KEY, end: [SEQ_KEY, Buffer.from([0xff])] })) {
		const nodes = value?.nodes;
		const routeId = key?.[1];
		if (!Array.isArray(nodes) || typeof routeId !== 'number') continue;
		for (const node of nodes) {
			if (!node || typeof node.id !== 'number' || node.id === thisNodeId) continue;
			let originEntries = entries.get(node.id);
			if (!originEntries) {
				const name = getNodeNameForId(auditStore, node.id, true);
				if (name === undefined) continue;
				states.set(node.id, { nodeId: node.id, name });
				entries.set(node.id, (originEntries = []));
			}
			originEntries.push({ node, routeId, seqId: value.seqId });
		}
	}
	for (const [nodeId, originEntries] of entries) {
		const state = states.get(nodeId)!;
		state.generation = currentGeneration(nodeId, originEntries);
		if (state.generation === undefined) continue;
		// only rows of the current generation speak for the origin, a route at level 1 since included
		for (const { node, routeId, seqId } of originEntries) {
			if ((node.originGeneration ?? node.lastGeneration) !== state.generation) continue;
			if (node.floorRevoked === true) state.floorRevoked = true;
			if (node.hole === true) state.hole = true;
			if (
				routeId === nodeId &&
				wholeByCopyCurrent(node.wholeByCopy, seqId) === state.generation &&
				checkpointGradeRoute(node) &&
				!(state.wholeByCopyThrough >= node.closedFloor)
			)
				state.wholeByCopyThrough = node.closedFloor;
			if (!(state.floor >= node.closedFloor) && routeCertifies(node)) {
				// the route that certified the floor is the one whose prefix below it is complete: another whole
				// route's start says nothing about this one, since their coverage can be disjoint
				state.floor = node.closedFloor;
				state.certifiedFrom = node.certifiedFrom;
				state.fullCoverage = true;
			}
		}
	}
	return states;
}

/**
 * The generation a route's copy mark names, while the row has not moved since a build that keeps the mark wrote it:
 * an earlier build rewrites the row, and can run a copy over it, without updating a field it does not know.
 */
export function wholeByCopyCurrent(mark: unknown, rowSeqId: unknown): string | undefined {
	return Array.isArray(mark) && typeof mark[0] === 'string' && mark[1] === rowSeqId ? mark[0] : undefined;
}

/**
 * Removes every route's copy mark from a database's sequence rows, returning how many rows changed. Run when data last
 * ran on a build without the mark, which could have repeated a copy without moving the row's sequence id.
 */
export function clearWholeByCopyMarks(dbisDb: any): number {
	const rewrites: { key: unknown; value: any }[] = [];
	for (const { key, value } of dbisDb.getRange({ start: SEQ_KEY, end: [SEQ_KEY, Buffer.from([0xff])] })) {
		const nodes = value?.nodes;
		if (!Array.isArray(nodes) || !nodes.some((node) => node?.wholeByCopy !== undefined)) continue;
		const cleared = nodes.map((node) => {
			if (node?.wholeByCopy === undefined) return node;
			const copy = { ...node };
			delete copy.wholeByCopy;
			return copy;
		});
		rewrites.push({ key, value: { ...value, nodes: cleared } });
	}
	for (const { key, value } of rewrites) dbisDb.putSync(key, value);
	return rewrites.length;
}

/**
 * The origins this node holds whole, each with the floor it holds it through and the generation it holds: every row the origin wrote at or below
 * that floor is here, or a later version of it. Either the route that certified the floor did so from the origin's first
 * entry, or a direct route began with every row the origin had of itself (a copy it anchored on its own log, or a
 * snapshot of its database) and has stayed whole since. The second is state, not history: it never sets `certifiedFrom`.
 */
export function originsHeldWhole(auditStore: any, dbisDb: any): Record<string, [number, string]> {
	const whole: Record<string, [number, string]> = {};
	const thisNodeId = getThisNodeId(auditStore);
	for (const state of readOriginStates(auditStore, dbisDb).values()) {
		if (state.nodeId === thisNodeId) continue;
		let through = qualifies(state) && state.certifiedFrom === 0 ? state.floor : undefined;
		if (state.hole !== true && state.floorRevoked !== true && state.wholeByCopyThrough > (through ?? 0))
			through = state.wholeByCopyThrough;
		if (through !== undefined && typeof state.generation === 'string') whole[state.name] = [through, state.generation];
	}
	return whole;
}

/**
 * Whether a requester asking under database `generation` still holds the writes of its own that this node holds:
 * the one generation route rows name for it is that one, or this node holds none of its writes, by its log of it and
 * the copy bounds. The source of a snapshot join is named by the generation that wrote the log it handed over.
 * An unaudited table applies received writes without logging them, so with one present the log proves nothing.
 */
export function requesterHoldsOwnWrites(
	auditStore: any,
	dbisDb: any,
	name: string,
	generation: unknown,
	joined?: { source: string; sourceGeneration?: string },
	everyTableAudited = true
): boolean {
	const mapping = exportIdMapping(auditStore);
	const named =
		Object.hasOwn(mapping, name) && typeof mapping[name] === 'number'
			? generationsNamed(dbisDb, mapping[name])
			: new Set<string>();
	if (joined?.source === name && typeof joined.sourceGeneration === 'string') named.add(joined.sourceGeneration);
	if (named.size > 0) return named.size === 1 && typeof generation === 'string' && named.has(generation);
	// a row under an id with no name is refused at join, so an unmapped requester's writes are not here
	if (!Object.hasOwn(mapping, name)) return true;
	return everyTableAudited && !logHoldsHistoryOf(auditStore, name) && !readCopyBounds(dbisDb).has(mapping[name]);
}

/** Every generation of the named origin that this node's route rows name, the ones a route saw it leave included. */
export function generationsNamedFor(auditStore: any, dbisDb: any, name: string): Set<string> {
	const mapping = exportIdMapping(auditStore);
	return Object.hasOwn(mapping, name) && typeof mapping[name] === 'number'
		? generationsNamed(dbisDb, mapping[name])
		: new Set<string>();
}

/** Every generation of an origin that a route row names, the ones a route saw it leave included. */
function generationsNamed(dbisDb: any, nodeId: number): Set<string> {
	const generations = new Set<string>();
	for (const { value } of dbisDb.getRange({ start: SEQ_KEY, end: [SEQ_KEY, Buffer.from([0xff])] })) {
		if (!Array.isArray(value?.nodes)) continue;
		for (const node of value.nodes) {
			if (node?.id !== nodeId) continue;
			const replaced = Array.isArray(node.replacedGenerations) ? node.replacedGenerations : [];
			for (const generation of [node.originGeneration, node.lastGeneration, ...replaced])
				if (typeof generation === 'string') generations.add(generation);
		}
	}
	return generations;
}

/**
 * The origin's generation its rows show current: the one its direct route last certified, when that route saw it
 * replace every other generation the rows name, or else the only one they name; either way one a row certifies at
 * level 2. A row at level 1 names the generation it last certified. A floor cannot order generations: floors sample the
 * origin's clock, which a restore can set back. A relayed route is no witness either: a restored relay can forward a
 * generation older than one it already forwarded. Undefined when nothing orders them, so the origin certifies nothing.
 */
function currentGeneration(nodeId: number, originEntries: { node: any; routeId: number }[]): string | undefined {
	const named = new Set<string>();
	const certified = new Set<string>();
	let direct: any;
	for (const { node, routeId } of originEntries) {
		if (routeId === nodeId) direct = node;
		const generation = node.originGeneration ?? node.lastGeneration;
		if (typeof generation === 'string') named.add(generation);
		if (typeof node.originGeneration === 'string') certified.add(node.originGeneration);
	}
	const latest = direct?.originGeneration ?? direct?.lastGeneration;
	if (typeof latest !== 'string') {
		const [only] = named;
		return named.size === 1 && certified.has(only) ? only : undefined;
	}
	const replaced = Array.isArray(direct.replacedGenerations) ? direct.replacedGenerations : [];
	if (!certified.has(latest)) return;
	// the origin certified a generation it had already left: its history is not one line
	if (replaced.includes(latest)) return;
	for (const generation of named) if (generation !== latest && !replaced.includes(generation)) return;
	return latest;
}

/**
 * `replaced` appended to the generations the direct route saw its origin leave, keeping the newest
 * `MAX_REPLACED_GENERATIONS`: a reversal to an older one than those goes unseen. A generation the origin returns to stays
 * listed, never the one dropped, so a reversal reads as the contradiction it is.
 */
export function withReplacedGeneration(replacedGenerations: unknown, replaced: string, current: string): string[] {
	const generations = Array.isArray(replacedGenerations)
		? replacedGenerations.filter((generation) => typeof generation === 'string' && generation !== replaced)
		: [];
	generations.push(replaced);
	while (generations.length > MAX_REPLACED_GENERATIONS) generations.splice(generations[0] === current ? 1 : 0, 1);
	return generations;
}

function qualifies(state: OriginState): boolean {
	return (
		isValidFloor(state.floor) &&
		typeof state.generation === 'string' &&
		state.fullCoverage === true &&
		state.partialHistory !== true &&
		state.hole !== true &&
		state.floorRevoked !== true &&
		typeof state.certifiedFrom === 'number' &&
		!(state.certifiedFrom > state.floor!)
	);
}

/** The logs the audit store holds, by name; each is an origin this node has history of. */
function knownLogNames(auditStore: any): string[] {
	const names: string[] = [];
	for (const log of auditStore.loadLogs?.() ?? []) {
		if (log?.name && log.name !== 'local') names.push(log.name);
	}
	return names;
}

export interface CertifiedFloors {
	/** By local origin node id. */
	origins: Map<number, OriginState>;
	/** The origin-state epoch read before the capture: a qualifier or copy bound committed since may void it. */
	epoch: number;
}

/**
 * Strict availability: every origin this database knows — its own, every seq-row origin and every log — must hold
 * a qualifying floor, or nothing is captured.
 */
export function captureCertifiedFloors(auditStore: any, dbisDb: any): CertifiedFloors | undefined {
	const epoch = readOriginStateEpoch(auditStore.rootStore);
	const states = readOriginStates(auditStore, dbisDb);
	if (states.size > MAX_ORIGINS) return;
	for (const state of states.values()) if (!qualifies(state)) return;
	const byName = new Map<string, OriginState>();
	for (const state of states.values()) byName.set(state.name, state);
	for (const name of knownLogNames(auditStore)) if (!byName.has(name)) return;
	return { origins: states, epoch };
}

/** Whether two captures certify the same checkpoint: one epoch, and the same origins with equal name, floor and generation. */
export function sameCertifiedFloors(
	a: CertifiedFloors | null | undefined,
	b: CertifiedFloors | null | undefined
): boolean {
	if (!a || !b || a.epoch !== b.epoch || a.origins.size !== b.origins.size) return false;
	for (const [nodeId, state] of a.origins) {
		const other = b.origins.get(nodeId);
		if (other?.floor !== state.floor || other.generation !== state.generation || other.name !== state.name)
			return false;
	}
	return true;
}

const KEY_SCRATCH = new Float64Array(1);
const KEY_BITS = new BigInt64Array(KEY_SCRATCH.buffer);
/** The greatest double below a log key, so a replay after it starts at the key. */
export function positionBefore(key: number): number {
	if (key === 0) return -Number.MIN_VALUE;
	// doubles of one sign order by their bit patterns, read as signed integers
	KEY_SCRATCH[0] = key;
	KEY_BITS[0] += key > 0 ? -1n : 1n;
	return KEY_SCRATCH[0];
}

function positionAfter(key: number): number {
	if (key === 0) return Number.MIN_VALUE;
	KEY_SCRATCH[0] = key;
	KEY_BITS[0] += 1n;
	return KEY_SCRATCH[0];
}

function foldBoundaries(boundaries: Map<string, MemberBoundary>): { time: number; common: number } {
	let time = 0;
	let lowest = Infinity;
	for (const { boundary } of boundaries.values()) {
		if (boundary > time) time = boundary;
		if (boundary < lowest) lowest = boundary;
	}
	return { time, common: Math.max(lowest, time - MAX_OVERLAP_MS) };
}

/** Where a resume of these boundaries' checkpoint starts `name`: at its own boundary, or the common one it folds to. */
export function resumeBoundary(boundaries: Map<string, MemberBoundary>, name: string | undefined): number | undefined {
	const own = boundaries.get(name!)?.boundary;
	if (own === undefined) return;
	const { time, common } = foldBoundaries(boundaries);
	// as `resolveMembership` decodes it, from the stored overlap
	return own < common ? own : time - (time - common);
}

/** Folds per-origin boundaries into the compact form; a boundary is never raised. */
export function encodeCheckpoint(scope: string, boundaries: Map<string, MemberBoundary>): SubscriptionCheckpoint {
	const { time, common } = foldBoundaries(boundaries);
	const exceptions: { [originName: string]: number } = {};
	const members: [string, string][] = [];
	for (const [name, { boundary, generation }] of boundaries) {
		if (boundary < common) exceptions[name] = boundary;
		members.push([name, generation]);
	}
	return { v: 1, scope, time, overlap: time - common, exceptions, members: membersDigest(members) };
}

export function validateCheckpoint(value: unknown): SubscriptionCheckpoint {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ClientError('resume must be a checkpoint');
	const token = value as any;
	if (token.v !== 1) throw new ClientError('Unsupported checkpoint version; this node supports checkpoint v1');
	if (typeof token.scope !== 'string' || token.scope.length === 0 || token.scope.length > 4096) {
		throw new ClientError('A checkpoint names its scope');
	}
	const inKeyDomain = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
	if (!inKeyDomain(token.time) || !(token.time === 0 || isValidFloor(token.time))) {
		throw new ClientError('A checkpoint time must be a log key');
	}
	if (!inKeyDomain(token.overlap) || token.overlap > token.time) {
		throw new ClientError('A checkpoint overlap must be between 0 and its time');
	}
	if (typeof token.members !== 'string' || !/^[0-9a-f]{64}$/.test(token.members)) {
		throw new ClientError('A checkpoint carries a 64-hex members digest');
	}
	const exceptions = token.exceptions ?? {};
	if (!exceptions || typeof exceptions !== 'object' || Array.isArray(exceptions)) {
		throw new ClientError('Checkpoint exceptions must map origin names to log keys');
	}
	const names = Object.keys(exceptions);
	if (names.length > MAX_ORIGINS) throw new ClientError(`A checkpoint names at most ${MAX_ORIGINS} exceptions`);
	const common = token.time - token.overlap;
	for (const name of names) {
		const boundary = exceptions[name];
		if (name.length === 0 || name.length > 512) throw new ClientError('A checkpoint exception names an origin');
		if (!inKeyDomain(boundary) || !(boundary === 0 || isValidFloor(boundary)) || !(boundary < common)) {
			throw new ClientError(`Checkpoint exception for ${name} must be a log key below the common boundary`);
		}
	}
	return {
		v: 1,
		scope: token.scope,
		time: token.time,
		overlap: token.overlap,
		exceptions: { ...exceptions },
		members: token.members,
	};
}

export interface Membership {
	/** Member origins by name, with the boundary the token certifies for each. */
	members: Map<string, number>;
	/** Candidate origins the token does not certify. */
	excluded: Set<string>;
}

/**
 * Finds the subset of `candidates` whose digest is the token's, excluding at most `MAX_EXCLUSIONS` of the
 * candidates in `excludable`, in order of exclusion count; undefined when no bounded subset matches.
 */
export function resolveMembership(
	token: SubscriptionCheckpoint,
	candidates: Map<string, string>,
	excludable: Iterable<string>
): Membership | undefined {
	const wanted = Buffer.from(token.members, 'hex');
	const all = Buffer.alloc(DIGEST_BYTES);
	const hashes = new Map<string, Buffer>();
	for (const [name, generation] of candidates) {
		const hash = originHash(name, generation);
		hashes.set(name, hash);
		xorInto(all, hash);
	}
	// target: the XOR of the excluded set's hashes
	const target = Buffer.alloc(DIGEST_BYTES);
	xorInto(target, all);
	xorInto(target, wanted);
	const pool = [...excludable].filter((name) => hashes.has(name));
	const common = token.time - token.overlap;
	const build = (excluded: string[]): Membership => {
		const members = new Map<string, number>();
		const excludedSet = new Set(excluded);
		for (const name of candidates.keys()) {
			if (excludedSet.has(name)) continue;
			members.set(name, Object.hasOwn(token.exceptions, name) ? token.exceptions[name] : common);
		}
		return { members, excluded: excludedSet };
	};
	if (target.equals(Buffer.alloc(DIGEST_BYTES))) return build([]);
	let combinations = 0;
	const scratch = Buffer.alloc(DIGEST_BYTES);
	const chosen: number[] = [];
	const search = (size: number, from: number): string[] | undefined => {
		if (chosen.length === size) {
			if (++combinations > MAX_COMBINATIONS) return;
			scratch.fill(0);
			for (const index of chosen) xorInto(scratch, hashes.get(pool[index])!);
			return scratch.equals(target) ? chosen.map((index) => pool[index]) : undefined;
		}
		for (let i = from; i <= pool.length - (size - chosen.length); i++) {
			chosen.push(i);
			const found = search(size, i + 1);
			chosen.pop();
			if (found || combinations > MAX_COMBINATIONS) return found;
		}
	};
	for (let size = 1; size <= Math.min(MAX_EXCLUSIONS, pool.length); size++) {
		const excluded = search(size, 0);
		if (excluded) return build(excluded);
		if (combinations > MAX_COMBINATIONS) return;
	}
}

export interface ResumePlan {
	/** Inclusive start per transaction-log name; `0` for an admitted late joiner. */
	startByLog: Map<string, number>;
	/** Whether every log started at 0 still holds its first segment; a prune there ends a reader silently. */
	retainsZeroStarts: () => boolean;
	/** The per-origin boundaries the replay reports until it has handled past them, by origin name. */
	boundaries: Map<string, MemberBoundary>;
}

/** Whether this node's log of the origin is whole from the origin's first entry and still retains it. */
function retainsBeginning(auditStore: any, state: OriginState): boolean {
	// only the route that certifies the floor proves a continuous prefix, so a whole-log replay needs that route
	// to have begun at the origin's first entry; a revoked or floorless origin cannot be shown whole
	if (!qualifies(state) || state.certifiedFrom !== 0) return false;
	// read, never useLog: that would create the log
	const log = auditStore.logByName?.get(state.nodeId === getThisNodeId(auditStore) ? 'local' : state.name);
	if (!log) return true; // no log yet: nothing of the origin has arrived, so nothing is behind
	try {
		const stats = log.getStats();
		return stats.fileCount === 0 || stats.oldestSequenceNumber === 1;
	} catch {
		return false;
	}
}

/**
 * Admission against this node's current origin state: membership through the digest,
 * every member boundary above the resume floor, its origin not revoked, and this node holding a complete
 * full-coverage route for it from at or below the boundary. Throws 410 with the reason; the planned replay seeks
 * each member's log inclusively at its boundary.
 */
export function admitCheckpoint(
	auditStore: any,
	dbisDb: any,
	token: SubscriptionCheckpoint,
	{ checkRetention = true } = {}
): ResumePlan {
	const states = readOriginStates(auditStore, dbisDb);
	const thisNodeId = getThisNodeId(auditStore);
	if (typeof states.get(thisNodeId)?.generation !== 'string') {
		throw new ClientError('This database has no readable generation; resubscribe to resynchronize', 409);
	}
	// an origin with no generation is no membership candidate, so a token issued before it was known would match
	// without accounting for it, and a copy can have written its rows with no log here to catch that
	for (const state of states.values()) {
		if (typeof state.generation !== 'string') {
			throw new ResumeHistoryUnavailableError(
				`Origin ${state.name} has no single certified generation here, so no checkpoint accounts for its history; resubscribe to resynchronize`
			);
		}
	}
	const candidates = new Map<string, string>();
	const byName = new Map<string, OriginState>();
	const excludable: string[] = [];
	for (const state of states.values()) {
		byName.set(state.name, state);
		if (typeof state.generation === 'string') candidates.set(state.name, state.generation);
		if (retainsBeginning(auditStore, state)) excludable.push(state.name);
	}
	const membership = resolveMembership(token, candidates, excludable);
	if (!membership) {
		throw new ResumeHistoryUnavailableError(
			'The checkpoint certifies an origin set this node cannot serve (an origin it lacks, a changed origin generation, or a route that does not certify); resubscribe to resynchronize'
		);
	}
	const resumeFloor = getAuditResumeFloor(auditStore);
	const startByLog = new Map<string, number>();
	const boundaries = new Map<string, MemberBoundary>();
	const logName = (state: OriginState) => (state.nodeId === thisNodeId ? 'local' : state.name);
	for (const [name, boundary] of membership.members) {
		const state = byName.get(name)!;
		if (boundary === 0) {
			// a whole-log replay is complete while the log keeps its beginning, whatever the key-domain floor
			if (!retainsBeginning(auditStore, state)) {
				throw new ResumeHistoryUnavailableError(
					`The log of origin ${name} is no longer retained from its beginning; resubscribe to resynchronize`
				);
			}
			startByLog.set(logName(state), 0);
			boundaries.set(name, { boundary: 0, generation: state.generation! });
			continue;
		}
		if (checkRetention && !(boundary >= resumeFloor)) {
			throw new ResumeHistoryUnavailableError(
				`The history after the checkpoint boundary of ${name} is no longer retained; resubscribe to resynchronize`
			);
		}
		if (state.floorRevoked && boundary > 0) {
			throw new ResumeHistoryUnavailableError(
				`Origin ${name} may have written below its certified floor; resubscribe to resynchronize`
			);
		}
		if (state.nodeId === thisNodeId && !(state.certifiedFrom! <= boundary)) {
			throw new ResumeHistoryUnavailableError(
				`A copy restored rows of this node's own origin above the checkpoint boundary; resubscribe to resynchronize`
			);
		}
		if (state.nodeId !== thisNodeId && !(qualifies(state) && state.certifiedFrom <= boundary)) {
			throw new ResumeHistoryUnavailableError(
				`This node holds no complete route for origin ${name} from the checkpoint boundary; resubscribe to resynchronize`
			);
		}
		startByLog.set(logName(state), boundary);
		boundaries.set(name, { boundary, generation: state.generation! });
	}
	for (const name of membership.excluded) {
		const state = byName.get(name)!;
		startByLog.set(logName(state), 0);
		boundaries.set(name, { boundary: 0, generation: state.generation! });
	}
	// logs with no seq-row state at all (a legacy origin) were not candidates, so they are not members
	for (const name of knownLogNames(auditStore)) {
		if (!startByLog.has(name)) {
			throw new ResumeHistoryUnavailableError(
				`Origin ${name} has history here that no certificate covers; resubscribe to resynchronize`
			);
		}
	}
	const zeroStartLogs = [...startByLog].filter(([, start]) => start === 0).map(([name]) => name);
	const retainsZeroStarts = () =>
		zeroStartLogs.every((name) => {
			const log = auditStore.logByName?.get(name);
			if (!log) return true;
			try {
				const stats = log.getStats();
				return stats.fileCount === 0 || stats.oldestSequenceNumber === 1;
			} catch {
				return false;
			}
		});
	return { startByLog, boundaries, retainsZeroStarts };
}

/** Canonical scope identity: what a checkpoint's evaluation guarantee is bound to. */
export function checkpointScope(parts: {
	database: string;
	table: string;
	tableGeneration?: string | number;
	target: unknown;
	collection: boolean;
	rawEvents?: boolean;
	includeSuperseded?: boolean;
	onlyChildren?: boolean;
	filterKey?: string;
}): string {
	return JSON.stringify([
		parts.database,
		parts.table,
		parts.tableGeneration ?? null,
		parts.target ?? null,
		parts.collection,
		Boolean(parts.rawEvents),
		Boolean(parts.includeSuperseded),
		Boolean(parts.onlyChildren),
		parts.filterKey ?? null,
	]);
}
