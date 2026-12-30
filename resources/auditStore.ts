import { setTimeout as delay } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, renameSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { readKey, writeKey } from 'ordered-binary';
import { pack, unpack } from 'msgpackr';
import { get as envGet } from '../utility/environment/environmentManager.ts';
import { AUDIT_STORE_NAME } from '../utility/lmdb/terms.ts';
import { CONFIG_PARAMS } from '../utility/hdbTerms.ts';
import { getWorkerIndex, ownsStoreMaintenance } from '../server/threads/manageThreads.ts';
import { convertToMS } from '../utility/common_utils.ts';
import {
	LAST_TIMESTAMP_PLACEHOLDER,
	HAS_REPLICA_DEADLINE,
	HAS_STRUCTURE_UPDATE,
	PENDING_LOCAL_TIME,
	RECEIVED_IDENTITY_REF,
} from './RecordEncoder.ts';
import * as harperLogger from '../utility/logging/harper_logger.ts';
import { getRecordAtTime } from './crdt.ts';
import { decodeFromDatabase } from './blob.ts';
import { onStorageReclamation } from '../server/storageReclamation.ts';
import { RocksDatabase } from '@harperfast/rocksdb-js';
import { asBinary } from './asBinary.ts';
import { RocksTransactionLogStore } from './RocksTransactionLogStore.ts';
import { endSubscriptionsFromEarlierHandles } from './transactionBroadcast.ts';
import { abortMarkersEnabled } from './transactionLogAbortMarkers.ts';
import {
	ORIGIN_FLOOR_TICK_MS,
	certifyOriginFloor,
	forgetOriginFloorRegistry,
	isValidFloor,
	publishOriginFloor,
	originFloorsDurable,
	restoreLocalWriteFence,
	opensFenced,
	seedLocalIssuance,
	seedUnresumableThrough,
	timestampAbove,
} from './originClosedFloor.ts';
import { isReadOnlyMode, nonReplicatingCatalogTables, openCatalogStore, openRocksDatabase } from './databases.ts';
import { mappedIds, mappedNames, mappingForJoiningNode, mintedIdOf } from './nodeIdMapping.ts';
import { positionBefore } from './subscriptionCheckpoint.ts';

/**
 * This module is responsible for the binary representation of audit records in an efficient form.
 * This includes a custom key encoder that specifically encodes arrays with the first element (timestamp) as a
 * 64-bit float, second (table id) as a 32-unsigned int, and third using standard ordered-binary encoding
 *
 * This also defines a binary representation for the audit records themselves which is:
 * 1 or 2 bytes: action, describes the action of this record and any flags for which other parts are included
 * tableId
 * recordId
 * origin version
 * previous local version
 * 1 or 2 bytes: position of end of the username section. 0 if there is no username
 * 2 or 4 bytes: node-id
 * 8 bytes (optional): last version timestamp (allows for backwards traversal through history of a record)
 * username
 * remaining bytes (optional, not included for deletes/invalidation): the record itself, using the same encoding as its primary store
 */

export type AuditRecord = {
	version: number; // the record's own version: LWW ordering, @updatedTime, ETag
	txnLogKey: number; // position in the origin's transaction log
	/** Physical transaction log that yielded this entry, populated only when requested by the reader. */
	logName?: string;
	logPosition?: { sequence: number; offset: number };
	type: string;
	encodedRecord?: Buffer;
	extendedType?: number;
	residencyId?: number;
	residencySlot?: number;
	previousResidencySlot?: number;
	previousResidencyId?: number;
	expiresAt: number | null;
	originatingOperation: string;
	tableId?: number;
	recordId?: number;
	previousVersion?: number;
	user?: string;
	nodeId?: number;
	previousNodeId: number;
	previousAdditionalAuditRefs?: Array<{ version?: number; nodeId: number }>;
	key?: any;
	encoded?: any;
	size: number;
	getValue?: any;
	getBinaryValue?: any;
	structureVersion?: number;
	endTxn?: boolean;
	getBinaryRecordId?: any;
};

const ENTRY_HEADER = Buffer.alloc(2816); // this is sized to be large enough for the maximum key size (1976) plus large usernames. We may want to consider some limits on usernames to ensure this all fits
export const ENTRY_DATAVIEW = new DataView(ENTRY_HEADER.buffer, ENTRY_HEADER.byteOffset, 2816);
export const transactionKeyEncoder = {
	writeKey(key, buffer, position) {
		if (key === LAST_TIMESTAMP_PLACEHOLDER) {
			buffer.set(LAST_TIMESTAMP_PLACEHOLDER, position);
			return position + 8;
		}
		if (typeof key === 'number') {
			const dataView =
				buffer.dataView || (buffer.dataView = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength));
			dataView.setFloat64(position, key);
			return position + 8;
		} else {
			return writeKey(key, buffer, position);
		}
	},
	readKey(buffer, start, end) {
		if (buffer[start] === 66) {
			const dataView =
				buffer.dataView || (buffer.dataView = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength));
			// Without this bounds check, a truncated key buffer escapes as RangeError up
			// through lmdb-js's iterator and lands as an uncaughtException on a later tick,
			// stalling outgoing replication for the affected (peer, db) pair.
			if (start + 8 > buffer.byteLength) {
				harperLogger.warn('Audit key buffer too short for float64 read; returning NaN sentinel', {
					start,
					byteLength: buffer.byteLength,
				});
				return NaN;
			}
			return dataView.getFloat64(start);
		} else {
			return readKey(buffer, start, end);
		}
	},
};
export const AUDIT_STORE_OPTIONS = {
	encoder: {
		needsStableBuffer: true,
		encode: (auditRecord: AuditRecord) =>
			auditRecord && (auditRecord instanceof Uint8Array ? auditRecord : createAuditEntry(auditRecord)),
		decode: (encoding: Buffer) => readAuditEntry(encoding),
	},
	keyEncoder: transactionKeyEncoder,
};

export let auditRetention = convertToMS(envGet(CONFIG_PARAMS.LOGGING_AUDITRETENTION)) || 86400 * 1000;
const MAX_DELETES_PER_CLEANUP = 1000;
// setTimeout silently falls back to 1ms for delays past this, which would turn the backoff into the
// hot loop it is meant to avoid — a `logging.auditRetention` over ~248 days reaches it via retention/10
const MAX_CLEANUP_DELAY = 2 ** 31 - 1;
// separate mint/read latches so a legacy-entry read warn can't mask the still-minting signal;
// mint latch keyed per (table, type) so one entry type can't silence another's producer stack
const warnedBodylessMints = new Set<string>();
const warnedBodylessTables = new Set<number>();
// legacy-format latches, mirroring the bodyless ones above: a range scan over millions of pre-#2247
// entries must not turn a recovered read into a log flood. Recovery latches per table (the table is
// known by then); an undecodable header has no table, so it latches once per process.
const warnedRecoveredTables = new Set<number>();
let warnedUndecodableHeader = false;
// keyed per (table, type) like warnedBodylessMints, so one entry type cannot silence another's stack
const warnedPendingPreviousVersion = new Set<string>();
const FLOAT_TARGET = new Float64Array(1);
const FLOAT_BUFFER = new Uint8Array(FLOAT_TARGET.buffer);
/**
 * Key of this database's audit retention floor — the staleness horizon `getAuditFloor` reports.
 * Its *presence* is what marks the floor trustworthy, which is why it is not the `last-removed`
 * marker above: that one is written after its removals and by only one of the five prune paths, so a
 * value found there cannot be told apart from one carrying the write-ahead and monotonicity
 * guarantees `raiseAuditFloor` provides. The two coexist deliberately and answer different
 * questions.
 */
const AUDIT_FLOOR_KEY = Symbol.for('audit-floor');
// The epoch `establishAuditFloor` stamped, never raised or removed. Its PRESENCE marks the floor as
// unverified provenance — a guess bounded by what survived, blind to history a legacy prune removed
// before tracking began. No comparison retires the mark: a later prune certifies only what it
// removed, so `floor > bootstrap` says nothing about the older gap. Resume never relies on it, since a
// position is bound to a database generation and everything after its cursor was written after
// tracking began. The value records how far the guess reached. See `establishAuditFloor`.
const AUDIT_FLOOR_BOOTSTRAP_KEY = Symbol.for('audit-floor-bootstrap');
/**
 * The floor's own eight bytes, apart from the FLOAT_TARGET/FLOAT_BUFFER pair the `last-removed` marker
 * uses: decoding a floor writes into its buffer on every read, including the pre-check on each prune.
 */
const FLOOR_TARGET = new Float64Array(1);
const FLOOR_BUFFER = new Uint8Array(FLOOR_TARGET.buffer);
/** No trustworthy floor: the highest possible floor, so every cursor compares as stale. */
const AUDIT_FLOOR_UNKNOWN = Infinity;
/**
 * Which copy of this database's history this is: a sixteen-byte random id, then the float64 time the
 * generation began (0 for genesis). Every path that publishes a copy stamps a fresh one first
 * (`stampDatabaseGeneration`), so a position naming an older id is refused (harper#2451). RocksDB only,
 * like the resume floor: an LMDB database carries neither, so no position is resumable against it.
 */
const DATABASE_GENERATION_KEY = Symbol.for('database-generation');
const GENERATION_ID_BYTES = 16;
const GENERATION_RECORD_BYTES = GENERATION_ID_BYTES + 8;
/**
 * The highest prune cutoff within the current generation, encoded like the floor. Kept apart from the
 * floor, which also steers `Table.commit`'s reconciliation: resume validity must restart at a copy and
 * must not be absorbed by the floor's unknown sentinel, and doing either to the floor changes merges.
 */
const AUDIT_RESUME_FLOOR_KEY = Symbol.for('audit-resume-floor');
/**
 * The origin-closed floor this node last certified for its `local` log, encoded like the audit floor:
 * no transaction can append there with a lower key (harper-pro#922). Written before it is advertised,
 * and read at open to bound every key issued afterwards. RocksDB only.
 */
const ORIGIN_CLOSED_FLOOR_KEY = Symbol.for('origin-closed-floor');
/**
 * Above every local key issued at least a millisecond ahead of the wall clock (a record-lock claim, or a
 * clock raised past a recovered bound). Written before such a key is used and read at open to raise the
 * clock, so a restart before the wall clock passes them cannot issue them again. RocksDB only.
 */
const LOCAL_ISSUANCE_CEILING_KEY = Symbol.for('local-issuance-ceiling');
/**
 * The write fence of a node being removed from its cluster (`setLocalWriteFence`), as JSON: restored at open, before
 * any transaction can start, so a restart mid-removal admits no local write. RocksDB only.
 */
const LOCAL_WRITE_FENCE_KEY = Symbol.for('local-write-fence');
const clearedWriteFence = () => new Uint8Array(Buffer.from('null'));
const ABORT_MARKED_RECHECK_MS = 60_000;
// Amortize durability barriers across keys; restart seeds above this whole reserve.
const ISSUANCE_CEILING_HEADROOM_MS = 1000;

function isRocksStore(store: any): boolean {
	return store instanceof RocksTransactionLogStore || store instanceof RocksDatabase;
}

/** Last resort on a detached path: a failing log sink must not itself become an unhandled rejection. */
function warnContained(message: string, error: unknown) {
	try {
		harperLogger.warn(message, error);
	} catch {}
}
let DEFAULT_AUDIT_CLEANUP_DELAY = 10000; // default delay of 10 seconds
let timestampErrored = false;
export function openAuditStore(rootStore) {
	let auditStore;
	if (rootStore instanceof RocksDatabase) {
		auditStore = new RocksTransactionLogStore(rootStore);
		auditStore.env = {};
		// Before the store is cached, so a refused restore leaves nothing a retried open would skip, and before
		// any metadata pass here starts a transaction.
		seedLocalIssuance(
			rootStore,
			readLocalIssuanceCeiling(auditStore),
			(key) => coverLocalIssuance(auditStore, key),
			readOriginClosedFloor(auditStore)
		);
		let holdsEntries = true;
		try {
			holdsEntries = !isEmptyLog(auditStore.log);
		} catch {}
		seedUnresumableThrough(rootStore, holdsEntries);
		restoreLocalWriteFence(rootStore, () => readLocalWriteFence(auditStore) !== undefined || opensFenced(rootStore));
	} else {
		auditStore = rootStore.openDB(AUDIT_STORE_NAME, {
			create: false,
			...AUDIT_STORE_OPTIONS,
		});
		if (!auditStore) {
			// this means we are creating a new audit store. Initialize with the last removed timestamp (we don't want to put this in legacy audit logs since we don't know if they have had deletions or not).
			auditStore = rootStore.openDB(AUDIT_STORE_NAME, AUDIT_STORE_OPTIONS);
			// this open path is synchronous, so nothing downstream can own the write's rejection
			updateLastRemoved(auditStore, 1)?.catch?.((error) =>
				warnContained('Error initializing the audit log last-removed marker', error)
			);
		}
		const superGetRange = auditStore.getRange.bind(auditStore);
		auditStore.getRange = function (options) {
			if (options.values === false) return superGetRange(options); // getKeys shouldn't be modified
			return superGetRange(options).map(({ key, value }) => {
				value.key = value.txnLogKey = key;
				return value;
			});
		};
	}
	rootStore.auditStore = auditStore;
	auditStore.rootStore = rootStore;
	auditStore.getAuditFloor = () => getAuditFloor(auditStore);
	establishAuditFloor(auditStore);
	establishLogPurgeBounds(auditStore);
	establishDatabaseGeneration(auditStore);
	establishAbortMarkedHistory(auditStore);
	endSubscriptionsFromEarlierHandles(auditStore, isRocksStore(auditStore));
	auditStore.tableStores = [];
	const deleteCallbacks = [];
	auditStore.addDeleteRemovalCallback = function (tableId, table, callback) {
		deleteCallbacks[tableId] = callback;
		auditStore.tableStores[tableId] = table;
		auditStore.deleteCallbacks = deleteCallbacks;
		return {
			remove() {
				delete deleteCallbacks[tableId];
				if (auditStore.tableStores[tableId] === table) delete auditStore.tableStores[tableId];
			},
		};
	};
	let pendingCleanup = null;
	// resolver of the scheduled-but-not-yet-started pass, so a schedule that supersedes it can hand
	// its callers over to the replacement instead of leaving them on a promise that never settles
	let pendingCleanupResolve: (() => void) | null = null;
	let lastCleanupResolution: Promise<void>;
	let cleanupPriority = 0;
	auditStore.auditCleanupDelay = DEFAULT_AUDIT_CLEANUP_DELAY;
	let cleanupStopped = false;
	// a last-removed marker whose write failed, retried on later passes: dropping it would leave
	// getLastRemoved() reporting a boundary the entries behind it have already been deleted past
	let pendingLastRemoved: number | undefined;
	const isRocksAuditStore = auditStore instanceof RocksTransactionLogStore;
	// A pass yields, so the store can be closed underneath it. Every touch of the environment after a
	// resume — cursor advance, cursor release, marker write, re-arm — has to re-check.
	const storeClosing = () => auditStore.rootStore.status === 'closed' || auditStore.rootStore.status === 'closing';
	onStorageReclamation(rootStore.path, (priority) => {
		cleanupPriority = priority; // update the priority
		if (priority) {
			// and if we have a priority, schedule cleanup soon
			return scheduleAuditCleanup(100);
		}
	});
	/**
	 * Schedules a pass of the audit cleanup loop. The returned promise fulfills once the pass that
	 * serves this call has finished, so callers (notably tests) can await completion instead of
	 * guessing a delay. Two things it does not promise: an LMDB pass removes at most
	 * MAX_DELETES_PER_CLEANUP entries before rescheduling itself, so fulfillment means "that pass
	 * finished", not "the audit log is fully pruned"; and a pass that failed logs and fulfills rather
	 * than rejecting, since this promise doubles as the loop's serialization barrier.
	 */
	function scheduleAuditCleanup(newCleanupDelay?: number): Promise<void> {
		// Skip audit cleanup/purge in read-only mode
		if (cleanupStopped || isReadOnlyMode()) return Promise.resolve();

		if (newCleanupDelay) auditStore.auditCleanupDelay = newCleanupDelay;
		// the pass we are about to cancel has not started, so its callers are handed over to this one
		const supersededResolve = pendingCleanupResolve;
		clearTimeout(pendingCleanup);
		const resolution = new Promise<void>((resolve) => {
			pendingCleanupResolve = resolve;
			const runCleanupPass = async () => {
				pendingCleanup = null;
				pendingCleanupResolve = null; // started, so a later schedule can no longer cancel this pass
				// claim the serialization slot before yielding: assigning it after the await lets every
				// pass released by the same resolution run concurrently over the same range
				const previousCleanup = lastCleanupResolution;
				lastCleanupResolution = resolution;
				await previousCleanup;
				// query for audit entries that are old
				if (cleanupStopped || storeClosing()) {
					// nothing to clean up and nothing to reschedule, but leaving `resolution` pending would
					// wedge the loop permanently: it is now the resolution every later pass awaits
					resolve();
					return;
				}
				const passCleanupPriority = cleanupPriority;
				let deleted = 0;
				let lastKey: any;
				try {
					if (isRocksAuditStore) {
						const before = retentionCutoff(1 + passCleanupPriority * passCleanupPriority);
						raiseAuditFloor(auditStore, before, true);
						// the floor and purge bounds reach disk before the files they account for are unlinked
						if (originFloorsDurable(auditStore.rootStore)) await auditStore.rootStore.syncWal();
						if (!cleanupStopped && !storeClosing()) auditStore.rootStore.purgeLogs({ before });
					} else {
						// Driven explicitly rather than with for-of: this loop suspends on the awaits below, and a
						// close landing mid-pass closes the env under it. for-of calls next() before the body, so a
						// check inside the body advances the cursor first — the guard has to precede every next().
						// remove up until the audit retention time, reducing audit retention time if cleanup is higher priority
						const end = retentionCutoff(1 + passCleanupPriority * passCleanupPriority);
						// Probe before raising, so an idle database does not write a floor transaction on every
						// pass forever. `end` is fixed and audit keys only move forward, so an empty probe means
						// the loop below finds nothing either.
						const entries = auditStore
							.getRange({
								start: 1, // must not be zero or it will be interpreted as null and overlap with symbols in search
								snapshot: false,
								end,
							})
							[Symbol.iterator]();
						try {
							// Raised off the first eligible entry rather than a separate probe range: one cursor,
							// so a pass over an idle database writes no floor at all, and nothing else observing
							// this range sees an extra advance. Still strictly before any removal — see
							// raiseAuditFloor.
							let floorRaised = false;
							while (!cleanupStopped && !storeClosing()) {
								const entry = entries.next();
								if (entry.done) break;
								const auditRecord = entry.value;
								if (!floorRaised) {
									raiseAuditFloor(auditStore, end, true);
									floorRaised = true;
								}
								try {
									// awaited so a rejection (not just a synchronous throw) is caught here instead of
									// escaping as an unhandled rejection once a later iteration's promise replaces this one
									await removeAuditEntry(auditStore, auditRecord);
								} catch (error) {
									harperLogger.warn('Error removing audit entry', error);
									// not continue: the marker and backoff must cover a contiguous removed prefix (DESIGN.md)
									break;
								}
								lastKey = auditRecord.key;
								await new Promise(setImmediate);
								if (++deleted >= MAX_DELETES_PER_CLEANUP) {
									// limit the amount we cleanup per event turn so we don't use too much memory/CPU
									auditStore.auditCleanupDelay = 10; // and keep trying very soon
									break;
								}
							}
						} finally {
							// for-of released the underlying cursor on break; an explicit loop owes that itself.
							// Skipped only once the root is closing: releasing a cursor into a closed env reaches
							// native code, while a retirement that leaves the env open still owes the release.
							if (!storeClosing()) entries.return?.();
						}
					}
				} catch (error) {
					// a failed scan is a log line, not a retired loop: the bookkeeping and reschedule below
					// still run
					harperLogger.warn('Error during audit log cleanup', error);
				} finally {
					try {
						if (isRocksAuditStore) {
							// eligibility only changes on rotation/flush, so the LMDB backoff — keyed on a per-entry
							// delete count — would only rescan the same segments. A pass every quarter of the native
							// retention keeps each idle log's quiet time ahead of the native horizon (logPurgeBoundsCover).
							const nativeRetention = (!storeClosing() && nativeLogRetention(auditStore)) || Infinity;
							auditStore.auditCleanupDelay = Math.max(
								DEFAULT_AUDIT_CLEANUP_DELAY,
								Math.min(
									auditRetention / (1 + cleanupPriority * cleanupPriority) / 10,
									nativeRetention / 4,
									MAX_CLEANUP_DELAY
								)
							);
						} else {
							if (deleted === 0) {
								// if we didn't delete anything, we can increase the delay (double until we get to one tenth of
								// the retention time). Plain arithmetic, not `<<`/`>>`: those coerce to int32, so a
								// sub-millisecond retention collapsed the delay to 0 permanently (0 << 1 is 0), and a
								// retention over ~248 days grows it past 2^31 where halving it wraps negative.
								auditStore.auditCleanupDelay = Math.max(
									1,
									Math.min(auditStore.auditCleanupDelay * 2, auditRetention / 10, MAX_CLEANUP_DELAY)
								);
							} else {
								pendingLastRemoved = lastKey;
								// and do updates faster
								if (auditStore.auditCleanupDelay > 100) auditStore.auditCleanupDelay = auditStore.auditCleanupDelay / 2;
							}
							// skipped when the store was retired or closed mid-pass — this writes to the audit
							// store — and carried to the next pass instead, so a failed write is not lost
							if (pendingLastRemoved !== undefined && !cleanupStopped && !storeClosing()) {
								const marker = pendingLastRemoved;
								try {
									// awaited so the barrier below covers the write, and so a rejection is logged
									// here rather than escaping the detached timer callback
									await updateLastRemoved(auditStore, marker);
									if (pendingLastRemoved === marker) pendingLastRemoved = undefined;
								} catch (error) {
									harperLogger.warn('Error recording the last removed audit entry', error);
								}
							}
						}
					} finally {
						// settled and re-armed whatever the bookkeeping above threw: this promise is both the
						// serialization barrier every later pass awaits and the drain barrier
						// stopAuditCleanup() hands its callers, so never settling it wedges both
						resolve();
						// both conjuncts are backstops, not the ownership rule — see DESIGN.md: the arming
						// sites already restrict Rocks to the last worker
						if (
							!cleanupStopped &&
							!storeClosing() &&
							(!isRocksAuditStore || (ownsStoreMaintenance(rootStore.path) && !pendingCleanupResolve))
						) {
							scheduleAuditCleanup();
						}
					}
				}
				// we can run this pretty frequently since there is very little overhead to these queries
			};
			pendingCleanup = setTimeout(() => {
				// nothing owns the timer callback's promise, so anything the pass lets escape — including a
				// throw from the logging inside its own containment — would land as an unhandled rejection
				runCleanupPass().catch((error) => {
					warnContained('Error during audit log cleanup', error);
					resolve();
				});
			}, auditStore.auditCleanupDelay).unref();
		});
		if (supersededResolve) resolution.then(supersededResolve);
		return resolution;
	}
	auditStore.scheduleAuditCleanup = scheduleAuditCleanup;
	/**
	 * Retires the cleanup loop for good, and returns a drain barrier: the promise settles once the pass
	 * that was already running has finished. Retirement alone only stops the loop admitting more work —
	 * a pass suspended inside `await removeAuditEntry()` still has a write queued whose DBI the native
	 * writer consumes later, so a caller that closes or unlinks stores must await this first. The
	 * synchronous teardown paths cannot; the in-pass status checks are what covers them.
	 */
	auditStore.stopAuditCleanup = function (): Promise<void> {
		cleanupStopped = true;
		clearInterval(originFloorTimer);
		clearTimeout(floorRetry);
		if (isRocksAuditStore) forgetOriginFloorRegistry(rootStore);
		clearTimeout(pendingCleanup);
		pendingCleanup = null;
		pendingCleanupResolve?.();
		pendingCleanupResolve = null;
		return lastCleanupResolution ?? Promise.resolve();
	};
	let originFloorTimer: ReturnType<typeof setInterval> | undefined;
	let floorRetry: ReturnType<typeof setTimeout> | undefined;
	if (ownsStoreMaintenance(rootStore.path)) {
		scheduleAuditCleanup();
		if (isRocksAuditStore && !isReadOnlyMode()) {
			let floorErrorLoggedAt = 0;
			let floorSyncing = false;
			const certify = () => {
				if (storeClosing() || floorSyncing) return;
				try {
					const floor = certifyOriginFloor(rootStore);
					if (floor === null) {
						clearTimeout(floorRetry);
						floorRetry = setTimeout(certify, 50).unref();
						return;
					}
					if (floor === undefined) return;
					persistOriginClosedFloor(auditStore, floor);
					// Readers consume only the published value, so a floor is advertised only once its record is
					// on disk: a restart after power loss then still raises the clock above it.
					const sync = originFloorsDurable(rootStore) ? rootStore.syncWal() : undefined;
					if (!sync) {
						publishOriginFloor(rootStore, floor);
						return;
					}
					floorSyncing = true;
					sync.then(
						() => {
							floorSyncing = false;
							if (!storeClosing()) publishOriginFloor(rootStore, floor);
						},
						(error: unknown) => {
							floorSyncing = false;
							if (Date.now() - floorErrorLoggedAt > 60_000) {
								floorErrorLoggedAt = Date.now();
								warnContained('Error syncing the origin-closed floor', error);
							}
						}
					);
				} catch (error) {
					// The last persisted floor stays advertised; a stuck floor is reported through its lag.
					if (Date.now() - floorErrorLoggedAt > 60_000) {
						floorErrorLoggedAt = Date.now();
						warnContained('Error certifying the origin-closed floor', error);
					}
				}
			};
			originFloorTimer = setInterval(certify, ORIGIN_FLOOR_TICK_MS).unref();
		}
	}
	if (getWorkerIndex() === 0 && !timestampErrored) {
		// make sure the timestamp is valid
		for (const time of auditStore.getKeys({ reverse: true, limit: 1 })) {
			if (time > Date.now()) {
				timestampErrored = true;
				harperLogger
					.status({ problem: 'system.time-reversal' })
					.error(
						'The current time is before the last recorded entry in the audit log. Time reversal can undermine the integrity of data tracking and certificate validation and the time must be corrected.'
					);
			}
		}
	}
	return auditStore;
}

/**
 * Whether `entry` is the very write `auditRecord` describes. Write identity is (origin node, log key),
 * never the record version: a version is legitimately non-unique, so a version match can name a
 * different write and authorize destroying live state (a tombstone, a still-referenced blob).
 *
 * On LMDB this is exact — the audit-store key IS the record's `txnLogKey`. On RocksDB a record stores
 * its version in the compatibility word and keeps a divergent log key in `additionalAuditRefs`.
 * Absent identity answers false. The direction is deliberate: uncertainty retains.
 */
export function isAuditEntryWrite(entry: any, auditRecord: Pick<AuditRecord, 'txnLogKey' | 'nodeId'>): boolean {
	if (entry == null || auditRecord.txnLogKey == null) return false;
	const auditNodeId = auditRecord.nodeId ?? 0;
	return (
		(entry.localTime === auditRecord.txnLogKey && (entry.nodeId ?? 0) === auditNodeId) ||
		entry.additionalAuditRefs?.some(
			(ref) => ref.version === auditRecord.txnLogKey && (ref.nodeId ?? 0) === auditNodeId
		) === true
	);
}

export function removeAuditEntry(auditStore: any, auditRecord: AuditRecord): Promise<void> {
	let tombstoneRemoval: Promise<void> | undefined;
	if (auditRecord.type === 'delete') {
		// if this is a delete, we remove the delete entry from the primary table
		// at the same time so the audit table the primary table are in sync, assuming the entry is still
		// the record state this audit record wrote
		const tableId = auditRecord.tableId;
		// a failed tombstone lookup or removal doesn't mean the audit entry removal failed — only
		// auditStore.remove() below decides this function's outcome. The lookup throws for an
		// undecodable recordId, and that entry would otherwise fail on every cleanup pass.
		try {
			const tombstone = auditStore.tableStores[tableId]?.getEntry(auditRecord.recordId);
			if (isAuditEntryWrite(tombstone, auditRecord))
				tombstoneRemoval = Promise.resolve(
					auditStore.deleteCallbacks?.[tableId]?.(auditRecord.recordId, tombstone.version)
				).catch(warnTombstoneRemovalFailure);
		} catch (error) {
			warnTombstoneRemovalFailure(error);
		}
	}
	const auditRemoval = auditStore.remove(auditRecord.key);
	return tombstoneRemoval ? Promise.all([tombstoneRemoval, auditRemoval]).then(() => undefined) : auditRemoval;
}

function warnTombstoneRemovalFailure(error: unknown) {
	warnContained('Error removing deleted record while removing its audit entry', error);
}

function updateLastRemoved(auditStore, lastKey) {
	FLOAT_TARGET[0] = lastKey;
	return auditStore.put(Symbol.for('last-removed'), FLOAT_BUFFER.slice());
}

export function getLastRemoved(auditStore) {
	const lastRemoved = auditStore.get(Symbol.for('last-removed'));
	if (lastRemoved) {
		FLOAT_BUFFER.set(lastRemoved);
		return FLOAT_TARGET[0];
	}
}
/**
 * Read the recorded floor, normalizing anything we cannot trust to AUDIT_FLOOR_UNKNOWN. Reads bytes
 * rather than going through the store's value decoder, which would read these eight raw float bytes
 * as an audit entry (and as msgpack on RocksDB). Callers get a number in every case: a NaN or
 * negative floor read as a number would make one of `cursor >= floor` / `cursor < floor` report
 * safety, and which of the two a consumer writes must not decide whether corrupt metadata fails
 * closed.
 */
function decodeAuditFloor(stored: any): number {
	// RocksDB's getBinarySync is typed to also return a length; anything that is not exactly the
	// eight bytes we write is metadata written by something else.
	if (stored?.byteLength !== 8) return AUDIT_FLOOR_UNKNOWN;
	FLOOR_BUFFER.set(stored);
	const floor = FLOOR_TARGET[0];
	// `Object.is` for -0, which passes `>= 0` and would then read as a permissive zero — every cursor
	// safe — from bytes with the sign bit set that nothing here writes. raiseAuditFloor rejects the
	// same value as a cutoff; the read side has to agree or corrupt metadata fails open.
	if (!Number.isFinite(floor) || floor < 0 || Object.is(floor, -0)) return AUDIT_FLOOR_UNKNOWN;
	return floor;
}

/**
 * Did a metadata write land? A record has to be PRESENT with exactly the bytes written, not merely
 * decode to the same value: `decodeAuditFloor(undefined)` is the unknown sentinel too, so on a
 * floorless store — where the resolver writes exactly that sentinel — comparing decoded values alone
 * reported a commit for a write that never happened, and the caller pruned with nothing persisted.
 */
function writeLanded(stored: any, written: Uint8Array): boolean {
	return stored !== undefined && stored.byteLength === written.byteLength && Buffer.compare(stored, written) === 0;
}

/** Own eight bytes per write: the store must never be handed a live view of the reused module buffer. */
function encodeAuditFloor(floor: number): Uint8Array {
	FLOOR_TARGET[0] = floor;
	return FLOOR_BUFFER.slice();
}

/**
 * Read-modify-write the floor under one store transaction. `resolve` receives the recorded floor
 * (AUDIT_FLOOR_UNKNOWN when there is none) and returns the value to store, or undefined to leave it
 * alone. `key` selects the record: the floor itself, or the bootstrap-provenance record beside it,
 * which wants the same verified commit rather than a second write path.
 *
 * The transaction is the point: several paths advance the floor from different workers, and two
 * unsynchronized read-then-writes can interleave so the lower cutoff lands last — a floor below
 * history the higher one already removed. Read-only mode writes nothing, and prunes nothing.
 */
function updateAuditFloor(
	auditStore: any,
	resolve: (current: number, recorded: boolean) => number | undefined,
	key: symbol = AUDIT_FLOOR_KEY
): void {
	commitAuditMetadata(
		auditStore,
		(read) => {
			const stored = read(key);
			const floor = resolve(decodeAuditFloor(stored), stored !== undefined);
			return floor === undefined ? undefined : [[key, encodeAuditFloor(floor)]];
		},
		'audit retention floor'
	);
}

// Every caller's attempt re-reads its records, and workers minting node ids at once conflict on the one mapping
// key: rocksdb-js's default budget of three runs out with as few as two minting threads.
const AUDIT_METADATA_COMMIT_RETRIES = 1000;
/**
 * Write audit metadata records under one store transaction, all or none: every write is read back,
 * and a mismatch throws inside the transaction so it aborts — returning false commits on LMDB.
 */
export function commitAuditMetadata(
	store: any,
	plan: (read: (key: symbol) => any) => Array<[symbol, Uint8Array]> | undefined,
	what: string
): void {
	// A copy being stamped passes its RocksDB root directly. A legacy `auditPath` layout is opened as its
	// own standalone LMDB root (databases.ts) and has no `.rootStore`, so it owns the transaction itself.
	const onRocksDB = isRocksStore(store);
	const transactionOwner = store instanceof RocksDatabase ? store : (store?.rootStore ?? store);
	if (!transactionOwner?.transactionSync)
		throw new Error(`Cannot record the ${what}: this database has no audit store`);
	const notCommitted = () => new Error(`The ${what} transaction did not commit`);
	// The caller still demands an explicit `true`: a RocksDB transactionSync returns undefined for a
	// swallowed abort rather than throwing (see RecordEncoder.saveStructures). Reads inside a write
	// transaction see their own writes on both engines, so the read-back observes what commit will make
	// durable.
	const committed = onRocksDB
		? transactionOwner.transactionSync(
				(txn) => {
					const writes = plan((key) => txn.getBinarySync(key));
					if (writes) {
						for (const [key, bytes] of writes) txn.putSync(key, asBinary(bytes));
						for (const [key, bytes] of writes) if (!writeLanded(txn.getBinarySync(key), bytes)) throw notCommitted();
					}
					return true;
				},
				{ retryOnBusy: true, maxRetries: AUDIT_METADATA_COMMIT_RETRIES }
			)
		: transactionOwner.transactionSync(() => {
				const writes = plan((key) => store.getBinary(key));
				// `put` rather than `putSync`, and inside the transaction: lmdb's putSync is
				// `put(...) === SYNC_PROMISE_SUCCESS`, so it drops whatever put returns, and a rejected put
				// would leak with no owner. Within a write transaction put writes synchronously and returns
				// an already-resolved sentinel, so the value is visible immediately either way and this
				// only takes ownership of the failure case.
				// asBinary: a legacy standalone audit root's encoder has no Uint8Array passthrough, so raw
				// bytes would reach createAuditEntry and throw. This bypasses both encoders.
				if (writes) {
					for (const [key, bytes] of writes)
						store.put(key, asBinary(bytes))?.catch?.((error) => warnContained(`Error writing the ${what}`, error));
					for (const [key, bytes] of writes) if (!writeLanded(store.getBinary(key), bytes)) throw notCommitted();
				}
				return true;
			});
	if (committed !== true) throw notCommitted();
}

/**
 * The bound a prune should use — and record — in place of an unbounded cutoff.
 *
 * `Infinity` is a legitimate thing for a caller to *mean* ("remove all of it") and a ruinous thing to
 * store: it is the unknown sentinel, and the sentinel is absorbing. `raiseAuditFloor`'s lock-free
 * pre-check skips any present record no cutoff exceeds, and `establishAuditFloor` skips any store that
 * has one, so a floor at `Infinity` never comes back down — for the whole database, including sibling
 * tables whose own history was never touched. One `deleteHistory(Infinity)` would otherwise retire the
 * accessor for that database permanently (#2458).
 *
 * So bound it by what exists: strictly above the newest key currently in the log, and never below the
 * clock. Nothing already written can escape that bound, and a caller that passes it as the prune's
 * range end as well as its floor cannot remove anything the floor does not cover — which is what makes
 * the write-ahead ordering hold without an infinite bound. An entry written *after* this returns is
 * simply not history the call asked to remove.
 *
 * `Infinity` is only the extreme case. Any cutoff above this bound is the same defect by degree: a
 * finite year-2286 bound (`Date.now() * 1000`, or a bare `'9999999999999'`) is equally unreachable
 * and equally permanent, and entries written after the prune then land *below* the recorded floor,
 * so the floor's promise — nothing after it was pruned — is false about history that is still there.
 * Every cutoff is therefore clamped, not just the unbounded one.
 *
 * Non-numbers, NaN, negatives and `-0` fall through unchanged to `raiseAuditFloor`, which rejects
 * them: the numeric ones are ordered keys the prune range would honor, not bounds anyone meant, and a
 * non-number is guarded explicitly because `>` would otherwise coerce it into a bound the floor
 * accepts. `cutoff > bound` rather than `Math.min` keeps NaN falling through too.
 *
 * On RocksDB `getKeys` is unimplemented and returns `[]`, so the bound reduces to `Date.now()`. A
 * key above the clock therefore survives a purge that asked for it on that engine. That is the safe
 * direction: the entry is kept and the floor stays honest, where the alternative removes history the
 * floor does not cover.
 */
export function boundedAuditPruneEnd(auditStore: any, cutoff: number): number {
	// Non-numbers pass through untouched for `raiseAuditFloor` to reject. `>` coerces, so without this
	// a numeric STRING ('9999999999999', 'Infinity') or a future Date compares true against the bound
	// and comes back AS the bound — a number raiseAuditFloor accepts — turning a type error into a
	// whole-log prune.
	if (typeof cutoff !== 'number') return cutoff;
	let bound = Date.now();
	for (const newest of auditStore.getKeys({ reverse: true, limit: 1 })) {
		if (typeof newest === 'number' && newest >= bound) bound = newest + 1;
	}
	return cutoff > bound ? bound : cutoff;
}

/**
 * Raise the floor to `cutoff`, the exclusive lower bound of the history a prune is about to make
 * unreachable.
 *
 * **Call this before removing anything.** A floor written after the removal is lost if the process
 * dies in between, and the surviving lower floor then certifies a cursor whose history is gone.
 * Ordering it first also covers a prune that removes less than `cutoff` spans (a RocksDB purge with
 * no whole droppable file, a retention pass stopping at MAX_DELETES_PER_CLEANUP): over-reporting costs
 * one unnecessary resync, under-reporting loses data silently. The retention paths bound that
 * over-report at the configured horizon (`Date.now() - auditRetention`, never below 0); the two
 * operator-supplied bounds have no ceiling of their own and go through `boundedAuditPruneEnd` first,
 * since a bound above everything reachable would be recorded verbatim and never come down.
 *
 * Throws if the floor cannot be persisted, which is why it is called first — the throw is what stops
 * the prune from proceeding unrecorded. Never lowers the floor, so a narrower prune cannot undo a
 * wider one, and a store whose floor is unknown stays unknown rather than being talked down to a
 * cutoff that says nothing about the history it has already lost.
 *
 * The same transaction raises the per-log purge bounds of logs rocksdb-js cannot vouch for (no known purge
 * watermark). A retention prune (`observeLogs`), whose cutoff is a retention period in the past, records each
 * such log's own capped maximum; any other prune can remove keys of transactions still committing near its
 * cutoff, so it records the cutoff for every log. Without `readLogs` (the boot purge) the bounds come from the
 * record alone: a log query maps the files it reads, and a mapping outlives the purge of its file until garbage
 * collection, so reading logs about to be purged would keep their disk space allocated.
 */
export function raiseAuditFloor(auditStore: any, cutoff: number, observeLogs = false, readLogs = true): void {
	// Throw rather than no-op on a bound we will not store: audit keys are raw float64, so NaN and
	// negatives (sign bit set) sort ABOVE every real timestamp and a range ending there spans the whole
	// log — declining the floor silently would leave the prune deleting everything. `-0` and a non-number
	// slip past a naive `< 0` check but are still ordered keys the range honors, so they are rejected too.
	// Infinity is accepted and stored, decoding back to "unknown": every production caller clamps before
	// reaching here (`boundedAuditPruneEnd`, the bridge's 400), so it stays reachable only for a caller
	// that genuinely cannot bound its prune.
	if (typeof cutoff !== 'number' || Number.isNaN(cutoff) || cutoff < 0 || Object.is(cutoff, -0))
		throw new Error(`Invalid audit prune bound: ${String(cutoff)}`);
	// Read-only mode does not exempt a prune from recording its floor; it means the prune must not
	// happen. Only scheduleAuditCleanup and purgeAgedLogs check read-only themselves, so for
	// deleteHistory and the whole-database purge this throw is the guard.
	if (isReadOnlyMode()) throw new Error('Cannot record the audit retention floor: the database is read-only');
	// Lock-free pre-check, getBinary-guarded so this optimization never decides the error a store with
	// no audit store reports. Most calls cannot move the floor (a RocksDB reclamation pass on an idle
	// database, a cutoff below one a wider prune already set), and taking the env write lock to
	// discover that serializes every worker's boot and reclamation on it. The in-transaction guards
	// below stay authoritative.
	// Skips only the case it can prove is a no-op: the floor, and on RocksDB the resume record, exist and
	// already sit at or above the cutoff, and the purge bounds already cover this prune. An absent record
	// is NOT decided here — the presence question is settled inside the transaction below, because another
	// worker's establishAuditFloor can land between this read and that write.
	const resumeTracked = isRocksStore(auditStore);
	const now = Date.now();
	let observation: LogObservation | undefined;
	let nativeHorizon: number | undefined;
	if (auditStore?.getBinary) {
		const stored = auditStore.getBinary(AUDIT_FLOOR_KEY);
		const floor = decodeAuditFloor(stored);
		const recorded = trustedLogPurgeBounds(auditStore, floor);
		nativeHorizon = nativePurgeHorizon(auditStore, now);
		// Unobserved, the cutoff bounds every log: when the native retention cannot be read, and for a cutoff
		// ahead of the clock, which could remove what is written after the probe. Nothing needs observing
		// while neither purge can reach past the epoch and the logs' quiet times are fresh.
		if (
			observeLogs &&
			nativeHorizon !== undefined &&
			cutoff <= now &&
			Number.isFinite(floor) &&
			!(
				recorded &&
				Math.max(cutoff, nativeHorizon) <= recorded.epoch &&
				(nativeHorizon === 0 || recorded.observedAt >= (now + nativeHorizon) / 2)
			)
		) {
			const base = recorded ?? freshLogPurgeBounds(auditStore, floor, nativeHorizon);
			observation = observeLogPurgeBounds(auditStore, cutoff, base, nativeHorizon, now, readLogs);
		}
		const resume = resumeTracked ? auditStore.getBinary(AUDIT_RESUME_FLOOR_KEY) : undefined;
		if (
			stored !== undefined &&
			!(cutoff > floor) &&
			(!resumeTracked || (resume !== undefined && !(cutoff > decodeAuditFloor(resume)))) &&
			(!Number.isFinite(floor) || logPurgeBoundsCover(recorded, cutoff, observation, nativeHorizon ?? 0, now))
		)
			return;
	}
	commitAuditMetadata(
		auditStore,
		(read) => {
			const writes: Array<[symbol, Uint8Array]> = [];
			const stored = read(AUDIT_FLOOR_KEY);
			// Still no record, and we are about to prune: persist the unknown sentinel. Leaving no marker
			// lets the next open stamp a FINITE epoch, and a prune bound above that epoch (a future
			// `endTime`, or a rolled-back clock) then certifies cursors whose history this prune deleted.
			// Unknown is the honest value, because a store with no record may have been pruned before this
			// run too.
			if (stored === undefined) writes.push([AUDIT_FLOOR_KEY, encodeAuditFloor(AUDIT_FLOOR_UNKNOWN)]);
			else if (cutoff > decodeAuditFloor(stored)) writes.push([AUDIT_FLOOR_KEY, encodeAuditFloor(cutoff)]);
			if (resumeTracked) {
				const resume = read(AUDIT_RESUME_FLOOR_KEY);
				if (resume === undefined || cutoff > decodeAuditFloor(resume))
					writes.push([AUDIT_RESUME_FLOOR_KEY, encodeAuditFloor(cutoff)]);
			}
			const floorBefore = stored === undefined ? AUDIT_FLOOR_UNKNOWN : decodeAuditFloor(stored);
			const bounds = raisedLogPurgeBounds(
				auditStore,
				decodeLogPurgeBounds(auditStore, read(LOG_PURGE_BOUNDS_KEY)),
				floorBefore,
				cutoff,
				observation,
				nativeHorizon,
				now
			);
			if (bounds) writes.push([LOG_PURGE_BOUNDS_KEY, bounds]);
			return writes;
		},
		'audit retention floor'
	);
}

/**
 * Per-log upper bound on every key a prune has removed (harper-pro#1229), so a replication source can tell a
 * follower that missed purged entries from one whose source wrote nothing; an empty log alone cannot.
 *
 * A log rocksdb-js vouches for answers with its purge watermark (`getPurgeWatermark()`): the largest key of every
 * file it deleted, made durable before each unlink, on every path including its own retention at open. Every other
 * log answers from this record: each log created before rocksdb-js 2.14, which it reports unknown permanently, and
 * one whose deleted file it could not read. `logs[name]` is `[bound, quietAt, maxKey]`: `bound` covers each tracked
 * prune of the log, `quietAt` is the last retention pass that found no entry in it at or past the cutoff, and
 * `maxKey` the largest key it held at the last pass (`observedAt`), when that pass found its next append at
 * `positions[name]`. `epoch` bounds every log, for prunes that observe no log, `cutoff` is the highest prune cutoff the
 * record has seen, and `observedAt` its last pass that read every log it must read, 0 before the first. Raised only
 * inside `raiseAuditFloor`'s transaction, so it shares the floor's write-ahead ordering. LMDB keeps one entry, under
 * `LMDB_PURGE_LOG`.
 *
 * A watermarked log's entry is what a prune that observed nothing would record, the cutoff: only a build from before
 * the watermark reads it, or this one once the log loses its watermark.
 *
 * `trackedFrom` is where this accounting begins, raised whenever no pass has read the logs within the native
 * retention: below it any log may have lost anything, including a log with no entry left to say so. It is a position
 * on this node, not a key of any log, so a source compares it with the follower's start on this node. A relayed log's
 * keys are its origin's and can predate this node, so a cursor for that origin below `trackedFrom` says nothing about
 * what the follower lacks.
 *
 * rocksdb-js deletes whole segments by file mtime, for `purgeLogs` and on its own (`transactionLogRetention`)
 * when a database opens, outside `raiseAuditFloor`. For a log without a watermark, a segment last written before
 * `quietAt` held only keys up to `bound`, so no native purge reaches past `bound` while `quietAt` is within the native
 * retention; once it is not, the native horizon bounds the log too, or `maxKey` if lower: every segment last
 * written before the last pass held keys up to it, in whatever order they arrived. A log written past the cutoff is bounded
 * by the cutoff, which misses a key minted ahead of this node's clock (a peer's skew) in a segment last
 * written before it, as the time-based rule did; any margin above the cutoff would sit above the position of
 * a follower that is caught up with a log that just went idle.
 */
const LOG_PURGE_BOUNDS_KEY = Symbol.for('log-purge-bounds');
const LMDB_PURGE_LOG = '';
type LogPurgeEntry = [bound: number, quietAt: number, maxKey: number];
type LogPosition = [sequence: number, offset: number];
// a largest key a log could not be read for: exposure then falls back to the native horizon
const UNKNOWN_MAXIMUM = Number.MAX_SAFE_INTEGER;
type LogPurgeBounds = {
	epoch: number;
	trackedFrom: number;
	cutoff: number;
	observedAt: number;
	logs: Record<string, LogPurgeEntry>;
	positions: Record<string, LogPosition>;
};
/**
 * `unaccounted`: a listed log has no watermark. `unreadable`: logs whose watermark could not be read, so this pass
 * did not account for every log. `unobserved`: a boot purge could observe none of them.
 */
type LogObservation = {
	entries: Map<string, LogPurgeEntry>;
	watermarked: Set<string>;
	unaccounted: boolean;
	unreadable: Set<string>;
	read: boolean;
	unobserved: boolean;
	positions: Record<string, LogPosition>;
};

function isPurgeBoundValue(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 && !Object.is(value, -0);
}

function isLogPosition(value: unknown): value is LogPosition {
	return (
		Array.isArray(value) &&
		value.length === 2 &&
		value.every((part) => Number.isSafeInteger(part) && part >= 0 && !Object.is(part, -0))
	);
}

/**
 * The stored `epoch` also covers `trackedFrom`, so a build that reads only `epoch` stays conservative after a
 * rollback; `unobserved` holds what bounds every log. A record with neither `unobserved` nor `trackedFrom` predates
 * the split: its epoch was the tracking start, folded into each log's bound, and its builds compared it only with a
 * follower's merged start, so it reads as a tracking start here too. Unreadable positions only cost a boot purge its
 * proof that a log is unchanged, so they are dropped rather than distrusting the record.
 */
function decodeLogPurgeBounds(auditStore: any, stored: any): LogPurgeBounds | undefined {
	if (stored === undefined) return undefined;
	let value: any;
	try {
		value = unpack(stored);
	} catch {
		return undefined;
	}
	if (
		!value ||
		typeof value !== 'object' ||
		!isPurgeBoundValue(value.epoch) ||
		!isPurgeBoundValue(value.cutoff) ||
		!isPurgeBoundValue(value.observedAt) ||
		(value.trackedFrom !== undefined && !isPurgeBoundValue(value.trackedFrom)) ||
		(value.unobserved !== undefined && !isPurgeBoundValue(value.unobserved))
	)
		return undefined;
	const logs = value.logs;
	if (!logs || typeof logs !== 'object' || Array.isArray(logs)) return undefined;
	for (const name in logs) {
		const entry = logs[name];
		if (!Array.isArray(entry) || entry.length !== 3 || !entry.every(isPurgeBoundValue)) return undefined;
	}
	const predatesSplit = value.trackedFrom === undefined && isRocksStore(auditStore);
	if (predatesSplit) {
		for (const name in logs) {
			const entry = logs[name];
			if (entry[0] === value.epoch) entry[0] = 0;
			if (entry[2] === value.epoch) entry[2] = 0;
		}
	}
	const positions = Object.create(null);
	if (value.positions && typeof value.positions === 'object' && !Array.isArray(value.positions))
		for (const name in value.positions)
			if (isLogPosition(value.positions[name])) positions[name] = value.positions[name];
	return {
		epoch: value.unobserved ?? (predatesSplit ? 0 : value.epoch),
		trackedFrom: value.trackedFrom ?? value.epoch,
		cutoff: value.cutoff,
		observedAt: value.observedAt,
		logs,
		positions,
	};
}

// past the native horizon too: a log that rocksdb-js emptied before tracking began may not be listed at all. LMDB's
// one log is compared only from the merged start, so its epoch keeps the tracking start.
function freshLogPurgeBounds(auditStore: any, floor: number, nativeHorizon = 0): LogPurgeBounds {
	const trackedFrom = Math.max(floor, nativeHorizon);
	return {
		epoch: isRocksStore(auditStore) ? 0 : trackedFrom,
		trackedFrom,
		cutoff: floor,
		observedAt: 0,
		logs: Object.create(null),
		positions: Object.create(null),
	};
}

/**
 * The record, if it still accounts for every tracked prune: a floor above its cutoff means something pruned
 * without raising it (an older binary, or a copy that raised the floor when it carried no log).
 */
function trustedLogPurgeBounds(auditStore: any, floor: number): LogPurgeBounds | undefined {
	if (!Number.isFinite(floor)) return undefined;
	const recorded = decodeLogPurgeBounds(auditStore, auditStore.getBinary(LOG_PURGE_BOUNDS_KEY));
	return recorded && recorded.cutoff >= floor ? recorded : undefined;
}

// a log no pass has recorded did not exist at the last one
function recordedEntry(recorded: LogPurgeBounds, name: string): LogPurgeEntry {
	return (Object.hasOwn(recorded.logs, name) && recorded.logs[name]) || [0, recorded.observedAt, 0];
}

/** A log's bound as recorded, raised to its largest key, up to the native purge horizon, once a pass has not seen it quiet within that horizon. */
function exposedBound(recorded: LogPurgeBounds, name: string, nativeHorizon: number): number {
	const [bound, quietAt, maxKey] = recordedEntry(recorded, name);
	// what no pass has seen is `trackedFrom`'s to answer
	const native = quietAt < nativeHorizon ? Math.min(nativeHorizon, maxKey) : 0;
	return Math.max(recorded.epoch, bound, native);
}

/**
 * A listed log's purge watermark: the bound rocksdb-js vouches for, null when it reports it cannot (or, before
 * 2.14, has no watermark at all), and undefined when it cannot be read, which must never read as a bound of 0.
 * Call only for a listed name: `useLog` creates the log it is asked for.
 */
function purgeWatermark(rootStore: any, name: string): number | null | undefined {
	try {
		const log = rootStore.useLog(name);
		if (typeof log.getPurgeWatermark !== 'function') return null;
		const watermark = log.getPurgeWatermark();
		if (!watermark.known) return null;
		if (isPurgeBoundValue(watermark.purgedThrough)) return watermark.purgedThrough;
		throw new Error(`invalid purge watermark ${String(watermark.purgedThrough)}`);
	} catch (error) {
		warnContained(`Error reading the purge watermark of transaction log ${name}`, error);
	}
}

/** Where the log appends next: it moves with every append and rotation, and survives a restart. */
function nextLogPosition(log: any): LogPosition | undefined {
	try {
		const { sequence, offset } = log.getStats().nextLogPosition;
		const position = [sequence, offset];
		return isLogPosition(position) ? position : undefined;
	} catch (error) {
		warnContained(`Error reading the append position of transaction log ${log?.name}`, error);
	}
}

// Uncommitted entries too: a batch already written can commit and become purgeable before the prune runs.
function firstLogKeyFrom(log: any, start: number): number | undefined {
	for (const entry of log.query({ start, readUncommitted: true })) return entry.timestamp;
}

/**
 * The largest key of a log with no entry at or past `cutoff`, never below `known`; undefined once an entry at
 * or past `cutoff` appears. A log query yields every entry keyed at or after its start even though entries
 * are not in key order (it seeks to the running-maxima index's lower bound and filters), so each probe is
 * exact, and halving the float gap bounds the search near 55 probes.
 */
function quietLogMaximum(log: any, cutoff: number, known: number): number | undefined {
	if (firstLogKeyFrom(log, cutoff) !== undefined) return undefined;
	let key = firstLogKeyFrom(log, known > 0 ? timestampAbove(known) : 0);
	if (key === undefined) return known;
	let high = cutoff;
	for (;;) {
		// inverted so a NaN key ends the search
		if (!(key < cutoff)) return undefined;
		const above = timestampAbove(key);
		if (!(above < high)) return key;
		const middle = Math.max((key + high) / 2, above);
		const found = firstLogKeyFrom(log, middle);
		if (found === undefined) high = middle;
		else key = found;
	}
}

function logMaximumFrom(log: any, from: number): number {
	let high = Date.now() + 86_400_000;
	// bounded: a garbage key near the top of the float range must not spin a pass
	for (let step = 0; step < 64; step++) {
		const found = firstLogKeyFrom(log, high);
		if (found === undefined) return quietLogMaximum(log, high, from) ?? UNKNOWN_MAXIMUM;
		if (!(found < UNKNOWN_MAXIMUM)) return UNKNOWN_MAXIMUM;
		high = Math.min(found + (found - from) + 86_400_000, UNKNOWN_MAXIMUM);
	}
	return UNKNOWN_MAXIMUM;
}

function lmdbMaximumBelow(auditStore: any, cutoff: number, known: number): number {
	// numeric keys sort above the metadata symbols; a key equal to the cutoff is not removed
	for (const key of auditStore.getKeys({ start: cutoff, end: known, reverse: true, limit: 2 }))
		if (typeof key === 'number' && key < cutoff) return Math.max(known, key);
	return known;
}

function samePosition(a: LogPosition | undefined, b: LogPosition | undefined): boolean {
	return a !== undefined && b !== undefined && a[0] === b[0] && a[1] === b[1];
}

function appendedNothingSince(recorded: LogPurgeBounds, rootStore: any, name: string): boolean {
	const position = Object.hasOwn(recorded.positions, name) ? recorded.positions[name] : undefined;
	if (position === undefined) return false;
	try {
		return samePosition(position, nextLogPosition(rootStore.useLog(name)));
	} catch (error) {
		warnContained(`Error reading the append position of transaction log ${name}`, error);
		return false;
	}
}

/**
 * Each log's entry after a retention prune at `cutoff`, at `now`. A log with a purge watermark is not read. Any
 * other is judged against the furthest either purge reaches (the cutoff, or the native horizon past it): a quiet
 * log, with no entry at or past that reach, is bounded by its largest key. A log written since it was last quiet
 * keeps its bound while that quiet pass is at or past the reach: every segment either purge can remove was last
 * written before it. Otherwise, and for a log that cannot be read, the reach bounds it. Undefined when the logs
 * cannot be listed, which records the cutoff as the epoch. A prune that reads no log keeps a log with nothing
 * appended since the last pass within that pass's largest key, and observes nothing with no pass inside the native
 * retention, or one stamped ahead of the clock, for `trackedFrom` to answer.
 */
function observeLogPurgeBounds(
	auditStore: any,
	cutoff: number,
	recorded: LogPurgeBounds,
	nativeHorizon: number,
	now: number,
	readLogs: boolean
): LogObservation | undefined {
	const observation: LogObservation = {
		entries: new Map(),
		watermarked: new Set(),
		unaccounted: false,
		unreadable: new Set(),
		read: readLogs,
		unobserved: false,
		positions: Object.create(null),
	};
	if (!isRocksStore(auditStore)) {
		const known = exposedBound(recorded, LMDB_PURGE_LOG, 0);
		let bound: number;
		try {
			bound = lmdbMaximumBelow(auditStore, cutoff, known);
		} catch (error) {
			warnContained('Error reading the audit log to bound a prune', error);
			bound = Math.max(known, cutoff);
		}
		observation.entries.set(LMDB_PURGE_LOG, [bound, now, bound]);
		observation.unaccounted = true;
		return observation;
	}
	const rootStore = auditStore.rootStore;
	let names: string[];
	try {
		names = rootStore.listLogs();
	} catch (error) {
		warnContained('Error listing transaction logs to bound a prune', error);
		return undefined;
	}
	const unaccounted: string[] = [];
	const { unreadable } = observation;
	for (const name of names) {
		const watermark = purgeWatermark(rootStore, name);
		if (watermark === null) unaccounted.push(name);
		else if (watermark === undefined) unreadable.add(name);
		else {
			observation.entries.set(name, [Math.max(watermark, cutoff), 0, UNKNOWN_MAXIMUM]);
			observation.watermarked.add(name);
		}
	}
	observation.unaccounted = unaccounted.length > 0 || unreadable.size > 0;
	// the furthest either purge reaches: this prune's cutoff, or rocksdb-js's own retention when it reaches further
	const reach = Math.max(cutoff, nativeHorizon);
	if (!readLogs) {
		// a pass stamped ahead of the clock says nothing about what a cutoff now reaches
		if (recorded.observedAt === 0 || recorded.observedAt < nativeHorizon || recorded.observedAt > now) {
			observation.unobserved = observation.unaccounted;
			return observation;
		}
		for (const name of [...unaccounted, ...unreadable]) {
			const [, quietAt, maxKey] = recordedEntry(recorded, name);
			const known = exposedBound(recorded, name, nativeHorizon);
			let bound = Math.max(known, reach);
			// anything written since a quiet time at or past the reach is beyond this prune
			if (quietAt >= reach) bound = known;
			else if (maxKey < UNKNOWN_MAXIMUM && appendedNothingSince(recorded, rootStore, name))
				bound = Math.max(known, maxKey);
			observation.entries.set(name, [bound, quietAt, maxKey]);
		}
	} else {
		for (const name of unaccounted) {
			const [, quietAt] = recordedEntry(recorded, name);
			const known = exposedBound(recorded, name, nativeHorizon);
			try {
				const log = rootStore.useLog(name);
				// taken before the read, so an append during it counts as one since this pass
				const position = nextLogPosition(log);
				let maxKey = quietLogMaximum(log, reach, known);
				if (maxKey !== undefined) observation.entries.set(name, [maxKey, now, maxKey]);
				else {
					maxKey = logMaximumFrom(log, reach);
					observation.entries.set(name, [quietAt >= reach ? known : Math.max(known, reach), quietAt, maxKey]);
				}
				if (position && maxKey < UNKNOWN_MAXIMUM) observation.positions[name] = position;
			} catch (error) {
				warnContained(`Error reading transaction log ${name} to bound a prune`, error);
				observation.entries.set(name, [quietAt >= reach ? known : Math.max(known, reach), quietAt, UNKNOWN_MAXIMUM]);
			}
		}
		// not read either, and refused by the reader until its watermark can be: bounded by the reach, keeping what the
		// record knew of it
		for (const name of unreadable) {
			const [, quietAt, maxKey] = recordedEntry(recorded, name);
			observation.entries.set(name, [Math.max(exposedBound(recorded, name, nativeHorizon), reach), quietAt, maxKey]);
			if (Object.hasOwn(recorded.positions, name)) observation.positions[name] = recorded.positions[name];
		}
	}
	// a recorded log with no files left is empty, so quiet
	const listed = new Set(names);
	for (const name in recorded.logs)
		if (!listed.has(name)) {
			const bound = exposedBound(recorded, name, nativeHorizon);
			observation.entries.set(name, [bound, now, bound]);
		}
	return observation;
}

/**
 * Whether the record already says what a prune at `cutoff` would write. A later quiet time is always written, so
 * an idle log's quiet time trails the last pass by at most one interval (`scheduleAuditCleanup`): it stays within
 * the native retention, and the boot purge, which reads no log, keeps its exact bound after a restart shorter
 * than the retention window less one interval.
 */
function logPurgeBoundsCover(
	recorded: LogPurgeBounds | undefined,
	cutoff: number,
	observation: LogObservation | undefined,
	nativeHorizon: number,
	now: number
): boolean {
	if (!recorded || cutoff > recorded.cutoff) return false;
	if (!observation) return recorded.epoch >= cutoff;
	if (observation.unobserved && recorded.trackedFrom < cutoff) return false;
	if (observation.read) {
		if (nativeHorizon > 0 && recorded.observedAt < (now + nativeHorizon) / 2) return false;
		for (const name in observation.positions)
			if (
				!samePosition(
					Object.hasOwn(recorded.positions, name) ? recorded.positions[name] : undefined,
					observation.positions[name]
				)
			)
				return false;
	}
	for (const [name, [bound, quietAt, maxKey]] of observation.entries) {
		const entry = Object.hasOwn(recorded.logs, name) ? recorded.logs[name] : undefined;
		if (!entry) return false;
		if (observation.watermarked.has(name)) {
			if (bound > entry[0] || entry[1] !== 0 || entry[2] !== UNKNOWN_MAXIMUM) return false;
		} else if (bound > Math.max(recorded.epoch, entry[0]) || maxKey > entry[2] || quietAt > entry[1]) return false;
	}
	return true;
}

/**
 * The record a prune at `cutoff` leaves. `floor` is the floor before this prune: an untrusted or absent record
 * restarts from it, which covers everything removed before. Without an observation the cutoff becomes the epoch, a
 * bound for every log. No record while the floor is unknown.
 */
function raisedLogPurgeBounds(
	auditStore: any,
	current: LogPurgeBounds | undefined,
	floor: number,
	cutoff: number,
	observation: LogObservation | undefined,
	nativeHorizon: number | undefined,
	now: number
): Uint8Array | undefined {
	if (!Number.isFinite(floor)) return undefined;
	const base = current && current.cutoff >= floor ? current : freshLogPurgeBounds(auditStore, floor, nativeHorizon);
	let epoch = observation ? base.epoch : Math.max(base.epoch, cutoff);
	let { trackedFrom } = base;
	// a watermark covers rocksdb-js's own purges of its log, so these answer only for logs without one
	if (observation?.unaccounted && nativeHorizon !== undefined && base.observedAt < nativeHorizon)
		trackedFrom = Math.max(trackedFrom, nativeHorizon);
	if (observation?.unobserved) trackedFrom = Math.max(trackedFrom, cutoff);
	const logs = Object.assign(Object.create(null), base.logs);
	for (const [name, [bound, quietAt, maxKey]] of observation?.entries ?? []) {
		const watermarked = observation.watermarked.has(name);
		// msgpackr renames this key on read, so the epoch carries its bound instead
		if (name === '__proto__') {
			epoch = Math.max(epoch, bound);
			continue;
		}
		const [baseBound, baseQuietAt, baseMaxKey] = logs[name] ?? [0, 0, 0];
		if (watermarked) {
			logs[name] = [Math.max(baseBound, bound), 0, UNKNOWN_MAXIMUM];
			continue;
		}
		// a concurrent pass may have seen a larger key; a real read replaces an unknown one, and a pass that read
		// nothing keeps whatever the record holds now
		const merged =
			(!observation.read || observation.unreadable.has(name)) && logs[name]
				? baseMaxKey
				: baseMaxKey === UNKNOWN_MAXIMUM
					? maxKey
					: Math.max(baseMaxKey, maxKey);
		logs[name] = [Math.max(baseBound, bound), Math.max(baseQuietAt, quietAt), merged];
	}
	// each maxKey is a log's largest key at observedAt, which only a pass that read the logs advances
	const read = observation?.read === true;
	return pack({
		epoch: Math.max(epoch, trackedFrom),
		unobserved: epoch,
		trackedFrom,
		cutoff: Math.max(base.cutoff, cutoff),
		observedAt: read && observation.unreadable.size === 0 ? now : base.observedAt,
		positions: read ? observation.positions : base.positions,
		logs,
	});
}

/** rocksdb-js's own transaction-log retention in ms: 0 on LMDB or when it has none, undefined when unreadable. */
function nativeLogRetention(auditStore: any): number | undefined {
	if (!isRocksStore(auditStore)) return 0;
	try {
		const retention = auditStore.rootStore.useLog('local').getStats().config.retentionMs;
		return Number.isFinite(retention) && retention > 0 ? retention : 0;
	} catch (error) {
		warnContained('Error reading the transaction-log retention', error);
		return undefined;
	}
}

/** Where rocksdb-js's own retention may have purged up to: 0 when it purges nothing, undefined when unreadable. */
function nativePurgeHorizon(auditStore: any, now: number): number | undefined {
	const retention = nativeLogRetention(auditStore);
	if (retention === undefined) return undefined;
	return retention > 0 ? now - retention : 0;
}

/**
 * Create the purge-bound record at open, from the floor `establishAuditFloor` just ensured, so a source can
 * answer before its first prune. A store whose floor is unknown gets none.
 */
function establishLogPurgeBounds(auditStore: any): void {
	if (isReadOnlyMode()) return;
	try {
		const floor = getAuditFloor(auditStore);
		if (!Number.isFinite(floor) || auditStore.getBinary(LOG_PURGE_BOUNDS_KEY) !== undefined) return;
		const nativeHorizon = nativePurgeHorizon(auditStore, Date.now());
		commitAuditMetadata(
			auditStore,
			(read) => {
				const recordedFloor = decodeAuditFloor(read(AUDIT_FLOOR_KEY));
				if (read(LOG_PURGE_BOUNDS_KEY) !== undefined || !Number.isFinite(recordedFloor)) return undefined;
				const fresh = freshLogPurgeBounds(auditStore, recordedFloor, nativeHorizon);
				return [[LOG_PURGE_BOUNDS_KEY, pack({ ...fresh, epoch: fresh.trackedFrom, unobserved: fresh.epoch })]];
			},
			'transaction-log purge bounds'
		);
	} catch (error) {
		warnContained('Error recording the transaction-log purge bounds', error);
	}
}

function logPurgeBoundReader(auditStore: any):
	| {
			recorded: LogPurgeBounds;
			listed: () => string[];
			trackedFrom: () => number;
			boundOf: (name: string) => number | undefined;
	  }
	| undefined {
	const recorded = trustedLogPurgeBounds(auditStore, getAuditFloor(auditStore));
	if (!recorded) return undefined;
	if (!isRocksStore(auditStore)) {
		const bound = exposedBound(recorded, LMDB_PURGE_LOG, 0);
		return { recorded, listed: () => [], trackedFrom: () => recorded.trackedFrom, boundOf: () => bound };
	}
	const nativeHorizon = nativePurgeHorizon(auditStore, Date.now());
	if (nativeHorizon === undefined) return undefined;
	const rootStore = auditStore.rootStore;
	let names: Set<string> | undefined;
	const listed = () => (names ??= new Set(rootStore.listLogs()));
	const watermarks = new Map<string, number | null | undefined>();
	const watermarkOf = (name: string) => {
		if (!watermarks.has(name)) watermarks.set(name, listed().has(name) ? purgeWatermark(rootStore, name) : null);
		return watermarks.get(name);
	};
	return {
		recorded,
		listed: () => [...listed()],
		trackedFrom: () => {
			if (recorded.observedAt >= nativeHorizon) return recorded.trackedFrom;
			for (const name of listed())
				if (typeof watermarkOf(name) !== 'number') return Math.max(recorded.trackedFrom, nativeHorizon);
			return recorded.trackedFrom;
		},
		boundOf: (name) => {
			const watermark = watermarkOf(name);
			return watermark === null ? exposedBound(recorded, name, nativeHorizon) : watermark;
		},
	};
}

/**
 * An upper bound on every key any prune removed from the named logs (every recorded or listed log when none
 * are named; LMDB has one), where tracking began included, so a resume position at or past it missed nothing a prune
 * took. Undefined when the store cannot say: no record, an unreadable one, an unknown floor, a prune the record did
 * not see, an unreadable native retention, or a named log whose purge watermark cannot be read.
 */
export function getLogPurgeBound(auditStore: any, logNames?: Iterable<string> | string): number | undefined {
	try {
		const reader = logPurgeBoundReader(auditStore);
		if (!reader) return undefined;
		const { recorded, boundOf } = reader;
		if (!isRocksStore(auditStore)) return boundOf(LMDB_PURGE_LOG);
		// no RocksDB log is named '', so this is the bound of a log no pass has recorded
		let scopeBound = Math.max(reader.trackedFrom(), boundOf(LMDB_PURGE_LOG));
		const names =
			typeof logNames === 'string' ? [logNames] : (logNames ?? [...reader.listed(), ...Object.keys(recorded.logs)]);
		for (const name of names) {
			const bound = boundOf(name);
			if (bound === undefined) return undefined;
			scopeBound = Math.max(scopeBound, bound);
		}
		return scopeBound;
	} catch (error) {
		warnContained('Error reading the transaction-log purge bounds', error);
		return undefined;
	}
}

/**
 * Each named log's bound on what tracked prunes removed, from one read of the record, or undefined as for
 * `getLogPurgeBound`. A log whose purge watermark cannot be read is left out, so a caller reads its bound as
 * unknown. What was removed before tracking began is `getLogPurgeTrackedFrom`'s.
 */
export function getLogPurgeBounds(
	auditStore: any,
	logNames: Iterable<string> | string
): Map<string, number> | undefined {
	try {
		const reader = logPurgeBoundReader(auditStore);
		if (!reader) return undefined;
		const bounds = new Map<string, number>();
		for (const name of typeof logNames === 'string' ? [logNames] : logNames) {
			const bound = reader.boundOf(name);
			if (bound !== undefined) bounds.set(name, bound);
		}
		return bounds;
	} catch (error) {
		warnContained('Error reading the transaction-log purge bounds', error);
		return undefined;
	}
}

/**
 * The position on this node below which any log may have lost anything, or undefined as for `getLogPurgeBound`.
 * Compare it with a follower's start on this node, never with a per-origin cursor: a relayed log keeps its origin's
 * keys, which can predate this node.
 */
export function getLogPurgeTrackedFrom(auditStore: any): number | undefined {
	try {
		return logPurgeBoundReader(auditStore)?.trackedFrom();
	} catch (error) {
		warnContained('Error reading the transaction-log purge bounds', error);
		return undefined;
	}
}

/**
 * Give a database a trustworthy floor if it has none: the current time, as a one-time resync epoch.
 *
 * The floor record's *presence* is the trust marker, so a store without one is a store whose
 * retention history we cannot account for. It may have been pruned by a version that recorded no
 * floor; it may be the empty audit store an LMDB→RocksDB migration deliberately leaves behind
 * (`bin/copyDb.ts` does not migrate it, so the records and their resumable cursors outlive their
 * history); or it may be a database restored from a table-scoped backup taken without
 * `include_audit`, which carries records but no audit DBI. Cursors from before this moment are
 * therefore reported stale — not because we know they are, but because we do not know they are not.
 *
 * There is no "brand new store, use a permissive baseline" case: creating the audit DBI proves only
 * that the DBI was absent, which the audit-less backup above also produces. Being conservative on a
 * genuinely new database costs nothing: every position on it is past this instant, whatever older origin
 * keys its relayed logs hold.
 *
 * In read-only mode nothing is written and the floor stays unknown — the fail-closed answer for a
 * process that cannot record what it does not know.
 *
 * **The epoch is also recorded under its own key, so this bootstrap is repairable.** The epoch is a
 * guess bounded by surviving state, and surviving state cannot see history a selective prune already
 * removed (see the clock note below). The record marks the store as one that carried a guess, and
 * preserves the value guessed — the two facts a later release needs to raise such a floor to
 * something it can stand behind. See "Audit retention floor" in DESIGN.md for the full reading.
 *
 * **The mark is the signal, not a comparison against the floor.** A store carrying this record has an
 * unverified pre-tracking window for as long as it exists, however far the floor has since moved: a
 * prune raising the floor above the epoch certifies only what that prune removed, and says nothing
 * about history removed before tracking began — which may sit above the epoch, since that is exactly
 * the case the guess cannot see. A floor that has climbed past it does not retire it. Resumable
 * positions never depend on it: each is bound to a database generation minted after tracking began,
 * so the pre-tracking window lies below every one of them (`getDatabaseGeneration`).
 *
 * Ordering. The provenance record is written **first**, so a crash between the two writes leaves a
 * record with no floor — which the next open retries, since the early return above tests the floor.
 * The epoch actually stamped is always read back from the record rather than taken from this call's
 * own `Date.now()`, so a worker whose record lost the race adopts the winner's value and the two
 * always agree. Re-adopting an older record is sound: nothing was pruned in the meantime, or a prune
 * would have written the floor this function returns early on.
 */
export function establishAuditFloor(auditStore: any): void {
	if (isReadOnlyMode()) return;
	// Every read and write in here is inside the try: the contract is that a database open never fails
	// over this metadata, and a throwing getBinary/getKeys would escape to initStores just as a
	// throwing write would.
	try {
		// Absence of the record, not `getAuditFloor() === AUDIT_FLOOR_UNKNOWN`: a record that exists but
		// decodes to unknown — corrupt bytes, or the Infinity a prune-everything stored — is already the
		// fail-closed answer, and stamping over it would LOWER a floor that is never supposed to lower.
		// The check is repeated inside the transaction (the `recorded` argument), because between this
		// read and that write another worker's prune can store exactly such a value; this read only keeps
		// the common case — a floor already established, every worker, every database, every boot — off
		// the env write lock.
		if (auditStore.getBinary(AUDIT_FLOOR_KEY) !== undefined) return;
		// Not bare Date.now(): a clock that has rolled back would bootstrap a floor BELOW history this
		// database may already have pruned, certifying a stale cursor. The newest retained entry is a
		// lower bound the clock cannot argue with — everything at or above it is demonstrably still here —
		// so take whichever is later.
		//
		// It narrows that hole; it does not close it, because the bound covers what SURVIVES rather than
		// what existed. A legacy `deleteHistory` removes one table's entries below its endTime out of the
		// shared log, so a table whose entries were the newest and all fell below that bound leaves the
		// log's newest survivor being a sibling's OLDER entry — removed history above every surviving key.
		// A clock rolled back to between the two then stamps an epoch below entries that are gone, and a
		// cursor in that window resumes over the gap (#2458). Also unclosed:
		// RocksTransactionLogStore.getKeys() is unimplemented, so on that engine this reduces to
		// Date.now() outright.
		//
		// Neither is a reason to refuse to stamp — the unknown sentinel is absorbing, so that would make
		// every upgraded deployment fail closed forever. They are the reason
		// the guess is RECORDED as a guess: written first, so it cannot be lost behind a floor that
		// outlives it, and left in place afterwards so the repair reading stays available.
		let fresh = Date.now();
		for (const newest of auditStore.getKeys({ reverse: true, limit: 1 })) {
			if (typeof newest === 'number' && newest > fresh) fresh = newest;
		}
		// A READABLE record is kept, so the epoch read back below is whatever landed first and the floor
		// always matches it. An unreadable one is replaced: unlike the floor, where a present record may
		// be a deliberate AUDIT_FLOOR_UNKNOWN and overwriting it would lower a floor, this record is only
		// a comparison basis, and undecodable bytes carry nothing worth keeping. Declining to replace
		// them pinned the store's floor to unknown forever — the resolver would skip the write on every
		// later open, the read back would fail identically, and no retry could ever succeed, which is the
		// fail-closed-forever state this bootstrap exists to avoid.
		updateAuditFloor(
			auditStore,
			(current, recorded) => (recorded && Number.isFinite(current) ? undefined : fresh),
			AUDIT_FLOOR_BOOTSTRAP_KEY
		);
		const epoch = decodeAuditFloor(auditStore.getBinary(AUDIT_FLOOR_BOOTSTRAP_KEY));
		// Never stamp a floor whose provenance cannot be read: that is the one state a later repair cannot
		// act on. Unreachable in principle, since `updateAuditFloor` throws if its write did not land.
		if (!Number.isFinite(epoch)) return;
		updateAuditFloor(auditStore, (_current, recorded) => (recorded ? undefined : epoch));
	} catch (error) {
		// An unrecorded floor already reads as unknown, which is the fail-closed answer; aborting startup
		// instead would turn a metadata failure into an outage. The next open retries.
		warnContained('Error initializing the audit retention floor', error);
	}
}

/**
 * The floor of this database's retained audit history: every audit entry at or after the returned
 * time is still retained, and below it the log may have lost anything. Returns `Infinity` when the
 * floor is unknown, which fails closed — no cursor compares as safe. A resume is decided by the
 * database generation and its resume floor (`getDatabaseGeneration`) instead: this floor survives a
 * restore, and an unknown one is absorbing.
 *
 * **One exception, and it is the only one: history removed before the floor existed.** Every prune
 * that runs with a floor recorded is covered — it raises the floor first, so it cannot remove an entry
 * the floor does not cover. But the first open stamps a floor from what *survives*
 * (`establishAuditFloor`), and a legacy `Table.deleteHistory` that removed a table's newest entries,
 * followed by a clock rollback, leaves that stamp below history that is gone; a cursor in the window
 * is then certified over the gap. So the guarantee is one-directional for tracked prunes and silent
 * about untracked ones. Resumable positions do not face it: they are checked against the database
 * generation and its resume floor (`getDatabaseGeneration`), not against this floor, which also steers
 * `Table.commit`'s reconciliation and so cannot move in the direction a cursor check would want.
 *
 * The time domain is the audit-log key: what `subscribe`'s events carry as `localTime` and what MQTT
 * durable sessions persist as `startTime`, so those compare against the floor directly.
 * **`getHistory` is not in that domain** — it reports each entry's origin `version` under the name
 * `localTime`, which a backdated or replicated write makes differ from the audit-log key. A cursor
 * saved from `getHistory` is not comparable to this floor.
 *
 * **Database-scoped**, and deliberately conservative: the audit store is per-database and its
 * entries carry a `tableId`, so a per-table floor would need a scan for the first entry matching
 * that table. For a valid cursor, `cursor >= floor` therefore means no entry of *any* table in the
 * database was removed *after* the cursor. What it never promises is anything below the FLOOR — that
 * history is exactly what a prune takes. Below the *cursor* is not the same set: for a cursor strictly
 * above the floor, `[floor, cursor)` sits below the cursor and is still covered by the guarantee. `Table.deleteHistory`
 * prunes one table out of that shared log and raises the whole database's floor, which can overstate
 * the floor for its siblings.
 *
 * **A moment-in-time observation.** Retention can advance between this call and whatever the caller
 * does with the answer, so a check-then-resume sequence has a window where the floor moves under it.
 * Closing that requires validating the position inside the resume itself (harper#2448), against the
 * generation and the resume floor; until then a lost race degrades to the truncation that happens
 * today, never to anything worse.
 *
 * **On RocksDB the floor tracks the configured horizon, not retained reality.** That branch purges at
 * whole-log-file granularity, so it cannot know before the fact which entries a purge will drop, and
 * the floor has to be written first — so every retention pass advances it to
 * `Date.now() - auditRetention / (1 + priority²)` whether or not a file was dropped. Entries below
 * that horizon are routinely still on disk, and a consumer holding a cursor among them is told to
 * resync. Conservative in the one safe direction, and the reason the LMDB branch (which can see a
 * single eligible entry) instead raises off the first one it finds.
 *
 * **Copies of a database's state.** `restore_backup` copies this record with everything else, and it
 * stays accurate for the log the restore carried; a branch checkpoint copies it with no log at all.
 * What a copy changes is which history the database is, and that is the database generation's to
 * answer: every copy path stamps a new one (`stampDatabaseGeneration`), and a copy that carried no log
 * raises this floor to the generation's epoch.
 */
export function getAuditFloor(auditStore: any): number {
	return decodeAuditFloor(auditStore.getBinary(AUDIT_FLOOR_KEY));
}

export function readOriginClosedFloor(auditStore: any): number {
	const floor = decodeAuditFloor(auditStore.getBinary(ORIGIN_CLOSED_FLOOR_KEY));
	return isValidFloor(floor) ? floor : 0;
}

export function persistOriginClosedFloor(auditStore: any, floor: number): void {
	if (!isValidFloor(floor)) throw new Error(`Invalid origin-closed floor: ${String(floor)}`);
	commitAuditMetadata(
		auditStore,
		(read) => {
			const stored = decodeAuditFloor(read(ORIGIN_CLOSED_FLOOR_KEY));
			if (Number.isFinite(stored) && stored >= floor) return undefined;
			return [[ORIGIN_CLOSED_FLOOR_KEY, encodeAuditFloor(floor)]];
		},
		'origin-closed floor'
	);
}

export interface LocalWriteFence {
	epoch: string;
	target: number;
	// 'unreadable': a record that could not be parsed; its epoch and target are not usable
	state: 'fenced' | 'removing' | 'unreadable';
}

/** An unreadable record still fences: a node that refuses writes until cancelled is better than a lost write. */
export function readLocalWriteFence(auditStore: any): LocalWriteFence | undefined {
	const stored = auditStore.getBinary?.(LOCAL_WRITE_FENCE_KEY);
	if (!stored) return;
	try {
		const fence = JSON.parse(Buffer.from(stored).toString());
		if (fence === null) return;
		if (typeof fence?.epoch === 'string' && isValidFloor(fence.target))
			return { epoch: fence.epoch, target: fence.target, state: fence.state === 'removing' ? 'removing' : 'fenced' };
	} catch {}
	return { epoch: '', target: 0, state: 'unreadable' };
}

/**
 * Persist the write fence record (`undefined` clears it) and make it durable before returning, so a caller that
 * reports it can rely on a restart restoring it. The caller sets the in-memory fence before persisting one, and
 * clears it after persisting the clear.
 */
export async function persistLocalWriteFence(auditStore: any, fence: LocalWriteFence | undefined): Promise<void> {
	const bytes = fence ? new Uint8Array(Buffer.from(JSON.stringify(fence))) : clearedWriteFence();
	commitAuditMetadata(auditStore, () => [[LOCAL_WRITE_FENCE_KEY, bytes]], 'local write fence');
	const rootStore = auditStore.rootStore ?? auditStore;
	if (originFloorsDurable(rootStore)) await rootStore.syncWal();
	else rootStore.flushSync?.({ allowWriteStall: true });
}

export function readLocalIssuanceCeiling(auditStore: any): number {
	const ceiling = decodeAuditFloor(auditStore.getBinary(LOCAL_ISSUANCE_CEILING_KEY));
	return isValidFloor(ceiling) ? ceiling : 0;
}

let issuanceCeilingErrorLoggedAt = -Infinity;

export function coverLocalIssuance(auditStore: any, key: number): number {
	const ceiling = isValidFloor(key + ISSUANCE_CEILING_HEADROOM_MS) ? key + ISSUANCE_CEILING_HEADROOM_MS : key;
	let stored = ceiling;
	try {
		commitAuditMetadata(
			auditStore,
			(read) => {
				const existing = decodeAuditFloor(read(LOCAL_ISSUANCE_CEILING_KEY));
				if (Number.isFinite(existing) && existing >= ceiling) {
					stored = existing;
					return undefined;
				}
				return [[LOCAL_ISSUANCE_CEILING_KEY, encodeAuditFloor(ceiling)]];
			},
			'local issuance ceiling'
		);
		// A WAL append alone can be lost after another node observes an issued key. An existing ceiling
		// also needs this barrier: its writer may not have completed its flush yet.
		(auditStore.rootStore ?? auditStore).flushSync({ allowWriteStall: true });
		return stored;
	} catch (error) {
		const now = performance.now();
		if (now - issuanceCeilingErrorLoggedAt >= 60_000) {
			issuanceCeilingErrorLoggedAt = now;
			warnContained('Error recording the local issuance ceiling', error);
		}
		throw error;
	}
}

export interface DatabaseGeneration {
	/** Thirty-two lowercase hex characters. */
	id: string;
	/** When the generation began, in the audit-log key domain; 0 for a genesis generation. */
	epoch: number;
}

/**
 * The generation this handle's open established, or undefined when it could not establish one, in
 * which case nothing may resume against it. Per database per node, never cluster-wide.
 */
export function getDatabaseGeneration(auditStore: any): DatabaseGeneration | undefined {
	return auditStore?.databaseGeneration;
}

/**
 * The bound a resumed position is checked against, or `Infinity` when unknown: the resume floor, but
 * never below a finite audit floor, since a binary that predates the resume floor raised only the
 * audit floor when it pruned. Such a binary pruning while the audit floor was unknown records nothing
 * either record can show.
 */
export function getAuditResumeFloor(auditStore: any): number {
	// The audit floor first: both records only rise, and an unknown audit floor stays unknown, so a prune
	// committing between the two reads is still seen through the resume floor read second.
	const auditFloor = getAuditFloor(auditStore);
	const resumeFloor = decodeAuditFloor(auditStore.getBinary(AUDIT_RESUME_FLOOR_KEY));
	return Number.isFinite(auditFloor) && auditFloor > resumeFloor ? auditFloor : resumeFloor;
}

/**
 * Whether a position may resume here: it names this handle's generation and carries a finite cursor
 * at or above the resume floor. The cursor must be progress-based — no lower than the log position
 * observed when the position was established — or a quiet scope's snapshot key falls below a floor
 * that retention keeps advancing and is refused on every resume. The answer holds as of the read: a
 * prune that commits after it returns is the caller's to order against its replay. Always false on
 * LMDB, which has no generation: a caller applies the check to RocksDB databases only.
 */
export function isResumablePosition(auditStore: any, generationId: string | undefined, cursor: number): boolean {
	const generation = getDatabaseGeneration(auditStore);
	return (
		generation !== undefined &&
		generationId === generation.id &&
		typeof cursor === 'number' &&
		Number.isFinite(cursor) &&
		cursor >= getAuditResumeFloor(auditStore)
	);
}

function newGeneration(epoch: number): DatabaseGeneration {
	return { id: randomBytes(GENERATION_ID_BYTES).toString('hex'), epoch };
}

function encodeGeneration(generation: DatabaseGeneration): Uint8Array {
	const bytes = new Uint8Array(GENERATION_RECORD_BYTES);
	bytes.set(Buffer.from(generation.id, 'hex'));
	new DataView(bytes.buffer).setFloat64(GENERATION_ID_BYTES, generation.epoch, true);
	return bytes;
}

function decodeGeneration(stored: any): DatabaseGeneration | undefined {
	if (stored?.byteLength !== GENERATION_RECORD_BYTES) return undefined;
	const epoch = new DataView(stored.buffer, stored.byteOffset, GENERATION_RECORD_BYTES).getFloat64(
		GENERATION_ID_BYTES,
		true
	);
	if (!Number.isFinite(epoch) || epoch < 0 || Object.is(epoch, -0)) return undefined;
	return { id: Buffer.from(stored.buffer, stored.byteOffset, GENERATION_ID_BYTES).toString('hex'), epoch };
}

/**
 * Establish this handle's generation at open: adopt the recorded one, or mint genesis for a RocksDB
 * store that has none (an LMDB store gets none). An undecodable record is never replaced here — an
 * ordinary open cannot know whether another worker already serves it; only a copy's stamp replaces a
 * generation. Never fails the open.
 */
export function establishDatabaseGeneration(auditStore: any): void {
	auditStore.databaseGeneration = undefined;
	if (!isRocksStore(auditStore)) return;
	try {
		let stored = auditStore.getBinary(DATABASE_GENERATION_KEY);
		if (stored === undefined) {
			if (isReadOnlyMode()) return;
			const genesis = encodeGeneration(newGeneration(0));
			commitAuditMetadata(
				auditStore,
				(read) => {
					// compare-and-set on absence, so racing workers converge on the first one's id
					if (read(DATABASE_GENERATION_KEY) !== undefined) return undefined;
					const writes: Array<[symbol, Uint8Array]> = [[DATABASE_GENERATION_KEY, genesis]];
					if (read(AUDIT_RESUME_FLOOR_KEY) === undefined) {
						// starting at the audit floor rather than 0 keeps the next prune's lock-free skip effective
						const auditFloor = decodeAuditFloor(read(AUDIT_FLOOR_KEY));
						writes.push([AUDIT_RESUME_FLOOR_KEY, encodeAuditFloor(Number.isFinite(auditFloor) ? auditFloor : 0)]);
					}
					return writes;
				},
				'database generation'
			);
			stored = auditStore.getBinary(DATABASE_GENERATION_KEY);
		}
		auditStore.databaseGeneration = decodeGeneration(stored);
		if (!auditStore.databaseGeneration)
			warnContained(
				'The database generation record is unreadable, so no subscription can resume against this database',
				new Error(`database generation record of ${stored?.byteLength} bytes`)
			);
	} catch (error) {
		warnContained('Error establishing the database generation', error);
	}
}

// From the file count, not a query: a query maps the oldest file, which the boot purge then deletes while the
// mapping holds its space. A file holding no entry still counts, and waits for its purge like any other.
function isEmptyLog(log: any): boolean {
	return log.getStats().fileCount === 0;
}

/** Whether this database's log of origin `name` holds an entry, or held one since purged; an unreadable watermark counts. */
export function logHoldsHistoryOf(auditStore: any, name: string): boolean {
	const log = (auditStore.loadLogs?.() ?? []).find((listed: any) => listed?.name === name);
	if (!log) return false;
	return !isEmptyLog(log) || purgeWatermark(auditStore.rootStore, name) !== 0;
}

const OPENED_AT_KEY_PREFIX = 'abortMarkedOpenedAt:';
const OFFSET_BITS = 0xffffffffn;

// Per database generation, so a copy that replaces the database within one process starts over; without one,
// each thread keeps its own open position
function openedAtWord(auditStore: any, name: string): BigUint64Array | undefined {
	const rootStore = auditStore.rootStore;
	const generation = auditStore.databaseGeneration?.id;
	if (!generation || typeof rootStore?.getUserSharedBuffer !== 'function') return;
	const key = `${OPENED_AT_KEY_PREFIX}${generation}:${name}`;
	return new BigUint64Array(rootStore.getUserSharedBuffer(key, new ArrayBuffer(8)));
}

/**
 * Every thread writes with abort markers on, so a thread that opens a log later must not distrust what an earlier
 * one wrote: the earliest open position any thread of the process recorded bounds them all. Zero is unset, so the
 * sequence is stored plus one.
 */
function earliestOpenedAt(auditStore: any, name: string, sequence: number, offset: number) {
	const word = sequence < 0xffffffff ? openedAtWord(auditStore, name) : undefined;
	if (!word) return { sequence, offset };
	const mine =
		(BigInt(sequence + 1) << 32n) | (Number.isInteger(offset) && offset < 0xffffffff ? BigInt(offset) : OFFSET_BITS);
	let current = Atomics.load(word, 0);
	while (current === 0n || mine < current) {
		const prior = Atomics.compareExchange(word, 0, current, mine);
		if (prior === current) {
			current = mine;
			break;
		}
		current = prior;
	}
	const low = current & OFFSET_BITS;
	return { sequence: Number(current >> 32n) - 1, offset: low === OFFSET_BITS ? Infinity : Number(low) };
}

const APPLIED_KEY_PREFIX = 'messageAppliedMax:';
const KEY_BITS = new DataView(new ArrayBuffer(8));

// A positive double's bits order like the double, so an unsigned word can hold the maximum
function keyBits(key: number): bigint {
	KEY_BITS.setFloat64(0, key);
	return KEY_BITS.getBigUint64(0);
}

function appliedKeyWord(auditStore: any, nodeId: number): BigUint64Array | undefined {
	let words: Map<number, BigUint64Array> = auditStore.appliedKeyWords;
	if (!words) auditStore.appliedKeyWords = words = new Map();
	let word = words.get(nodeId);
	if (!word) {
		const rootStore = auditStore.rootStore;
		if (typeof rootStore?.getUserSharedBuffer !== 'function') return;
		const key = `${APPLIED_KEY_PREFIX}${auditStore.databaseGeneration?.id ?? ''}:${nodeId}`;
		words.set(nodeId, (word = new BigUint64Array(rootStore.getUserSharedBuffer(key, new ArrayBuffer(8)))));
	}
	return word;
}

/**
 * Raises, before a publish from `nodeId` at origin key `key` is logged, the highest key any thread of this
 * process logged a publish at for that origin; raising first means a concurrent reader can only over-count.
 * Returns whether `key` was above it: only entries this process wrote are trusted without a record, so a message
 * above everything it logged for that origin cannot be found, and needs no read.
 */
export function raiseAppliedMessageKey(auditStore: any, nodeId: number, key: number): boolean {
	if (!(key > 0) || !Number.isFinite(key)) return false;
	const word = appliedKeyWord(auditStore, nodeId);
	if (!word) return false;
	const bits = keyBits(key);
	let current = Atomics.load(word, 0);
	while (bits > current) {
		const prior = Atomics.compareExchange(word, 0, current, bits);
		if (prior === current) return true;
		current = prior;
	}
	return false;
}

/** A log this process creates holds nothing an earlier process wrote, so a thread that opens it later trusts it all. */
export function recordCreatedLog(auditStore: any, name: string, log: any): void {
	if (!abortMarkersEnabled()) return;
	try {
		const { fileCount, currentSequenceNumber } = log.getStats();
		if (fileCount === 0) earliestOpenedAt(auditStore, name, currentSequenceNumber, 0);
	} catch (error) {
		warnContained('Error recording a new transaction log as written with abort markers', error);
	}
}

export function forgetAbortMarkedHistoryForTests(auditStore: any): void {
	for (const name of auditStore?.rootStore?.listLogs() ?? []) {
		const word = openedAtWord(auditStore, name);
		if (word) Atomics.store(word, 0, 0n);
	}
}

/**
 * Every batch past where this process began writing a log was written with abort markers on, so a committed
 * reader returns it only if it committed; an earlier one can be an orphan of a logged attempt aborted with
 * markers off, by this build or any other. Nothing is persisted: a record could not tell whether an older
 * build wrote the log since.
 */
export function establishAbortMarkedHistory(auditStore: any): void {
	auditStore.abortMarkedHistory = undefined;
	if (!isRocksStore(auditStore) || !abortMarkersEnabled()) return;
	try {
		const rootStore = auditStore.rootStore;
		const baseline = new Map<string, number>();
		const from = new Map<string, { sequence: number; offset: number }>();
		for (const name of rootStore.listLogs()) {
			const { fileCount, currentSequenceNumber: sequence, nextLogPosition } = rootStore.useLog(name).getStats();
			const offset = fileCount === 0 ? 0 : nextLogPosition?.sequence === sequence ? nextLogPosition.offset : Infinity;
			const openedAt = earliestOpenedAt(auditStore, name, sequence, offset);
			if (fileCount === 0) continue;
			baseline.set(name, openedAt.sequence);
			from.set(name, openedAt);
		}
		auditStore.abortMarkedHistory = { baseline, from, recheckAt: new Map<string, number>() };
	} catch (error) {
		warnContained('Error recording which transaction-log files predate abort markers', error);
	}
}

// 0 is a real node id: only an undefined id, or one with no log, uses `local`
function historyLogName(auditStore: any, nodeId: number | undefined): string {
	return ((nodeId !== undefined && auditStore.logById(nodeId)) || auditStore.log).name;
}

/**
 * Whether every batch a committed reader can return from the log holding `nodeId`'s entries was written
 * with abort markers on: the files that predate this process have been purged. Rechecked at most once a
 * minute per log until it holds.
 */
export function auditHistoryAbortMarked(auditStore: any, nodeId: number | undefined): boolean {
	const history = auditStore?.abortMarkedHistory;
	if (!history) return false;
	const name = historyLogName(auditStore, nodeId);
	const sequence = history.baseline.get(name);
	if (sequence === undefined) return true;
	const now = performance.now();
	if (now < (history.recheckAt.get(name) ?? -Infinity)) return false;
	history.recheckAt.set(name, now + ABORT_MARKED_RECHECK_MS);
	try {
		const rootStore = auditStore.rootStore;
		if (rootStore.listLogs().includes(name)) {
			const stats = rootStore.useLog(name).getStats();
			if (stats.fileCount > 0 && stats.oldestSequenceNumber <= sequence) return false;
		}
	} catch (error) {
		warnContained('Error checking which transaction-log files predate abort markers', error);
		return false;
	}
	history.baseline.delete(name);
	history.from?.delete(name);
	history.recheckAt.delete(name);
	return true;
}

/**
 * Where this process started writing the log holding `nodeId`'s entries: an entry a committed reader returns
 * that ends past it committed, and one at or before it may be an orphan written with abort markers off.
 * `undefined` once every entry can be trusted, and `null` when which can is unknown.
 */
export function abortMarkedFrom(
	auditStore: any,
	nodeId: number | undefined
): { sequence: number; offset: number } | null | undefined {
	if (auditHistoryAbortMarked(auditStore, nodeId)) return undefined;
	const history = auditStore?.abortMarkedHistory;
	if (!history) return null;
	return history.from?.get(historyLogName(auditStore, nodeId)) ?? null;
}

export function endsAfter(
	position: { sequence: number; offset: number } | undefined,
	from: { sequence: number; offset: number }
): boolean {
	return (
		position !== undefined &&
		(position.sequence > from.sequence || (position.sequence === from.sequence && position.offset > from.offset))
	);
}

/**
 * Give a copy of a database a generation of its own, before anything can read it; the caller holds
 * the copy exclusively and makes the stamp durable before publishing. A copy that kept no
 * transaction log has nothing below its epoch, so a finite floor is raised to it — raising it over
 * history a copy carried would change `Table.commit`'s reconciliation, and an unknown floor stays
 * unknown. `generation` lets a caller replay a value it recorded durably first.
 */
export function stampDatabaseGeneration(
	store: any,
	{ carriesLog, generation = newGeneration(Date.now()) }: { carriesLog: boolean; generation?: DatabaseGeneration }
): DatabaseGeneration {
	if (
		!/^[0-9a-f]{32}$/.test(generation?.id) ||
		decodeGeneration(encodeGeneration(generation))?.epoch !== generation.epoch
	)
		throw new Error(`Invalid database generation: ${JSON.stringify(generation)}`);
	const stamp: Array<[symbol, Uint8Array]> = [
		[DATABASE_GENERATION_KEY, encodeGeneration(generation)],
		[AUDIT_RESUME_FLOOR_KEY, encodeAuditFloor(0)],
		// a write fence belongs to the node being removed, not to a copy of its database
		[LOCAL_WRITE_FENCE_KEY, clearedWriteFence()],
	];
	commitAuditMetadata(
		store,
		(read) => {
			if (carriesLog) return stamp;
			const stored = read(AUDIT_FLOOR_KEY);
			const floor = decodeAuditFloor(stored);
			return stored !== undefined && Number.isFinite(floor) && floor < generation.epoch
				? [...stamp, [AUDIT_FLOOR_KEY, encodeAuditFloor(generation.epoch)]]
				: stamp;
		},
		'database generation'
	);
	return generation;
}

/**
 * Stamp the RocksDB database at `path`, which nothing else may have open, and flush it: a root-store
 * write alone is not power-loss durable, and directory fsync is best-effort where unsupported.
 */
export async function stampDatabaseDirectory(
	path: string,
	options: { carriesLog: boolean; generation?: DatabaseGeneration }
): Promise<DatabaseGeneration> {
	const database = openRocksDatabase(path, { disableWAL: false });
	try {
		const generation = stampDatabaseGeneration(database, options);
		await database.flush({ allowWriteStall: true });
		return generation;
	} finally {
		database.close();
	}
}

const SNAPSHOT_JOIN_KEY = Symbol.for('snapshot-join');
const SEQ_KEY = Symbol.for('seq');
const REMOTE_NODE_IDS_KEY = Symbol.for('remote-ids');
const COPY_BOUND_KEY = Symbol.for('copyBound');
const COPY_FENCE_KEY = Symbol.for('copyFence');

export interface SnapshotJoinIdentity {
	/** The node the copy was taken from, as that node reported its own name. */
	sourceName: string;
	nodeName: string;
	/** Catalogue symbols holding state of the source node itself: each key and its `[key, …]` rows are removed. */
	nodeLocalKeys?: string[];
	/** Catalogue symbols whose presence means work in flight on the source, which a copy cannot take over. */
	refusedKeys?: string[];
	/** Refused when the copy maps a node name starting with one of these. */
	refusedNamePrefixes?: string[];
	/**
	 * The base copy pass reservations, as `[peerId, pass]`, the source found dead as it took the snapshot. Absent
	 * means the source did not say, and every reservation is refused.
	 */
	deadCopyReservations?: [number, string | number][];
}

export interface SnapshotJoin {
	source: string;
	node: string;
	sourceId: number;
	ownNodeId: number;
	floor: number;
	/** The source's database generation in the copy: the one that wrote its log. */
	sourceGeneration?: string;
	/** The copy held no log of the source's own: a backup leaves out a log never written to. */
	emptySourceLog?: true;
}

/**
 * The copy is intact and unchanged, and cannot become a joining node's database. `retryable`: a snapshot taken later
 * can, once work the source had in flight has finished.
 */
export class SnapshotJoinRefused extends Error {
	retryable: boolean;
	constructor(message: string, retryable = false) {
		super(message);
		this.retryable = retryable;
	}
}

export function readSnapshotJoin(store: any): SnapshotJoin | undefined {
	const stored = store.getBinarySync ? store.getBinarySync(SNAPSHOT_JOIN_KEY) : store.getBinary(SNAPSHOT_JOIN_KEY);
	return stored ? unpack(stored) : undefined;
}

function assertLogName(name: string): void {
	if (
		typeof name !== 'string' ||
		!name ||
		name.startsWith('.') ||
		/[\\/:\0]/.test(name) ||
		/^(local|__proto__)$/i.test(name)
	)
		throw new SnapshotJoinRefused(`${JSON.stringify(name)} cannot name a node's transaction log`);
}

function catalogueRange(key: symbol) {
	return { start: key, end: [key, Buffer.from([0xff])] };
}

// A log that was only opened holds its purge watermark file, recording nothing purged, and nothing else; one
// written to keeps its state file, and a watermark, after every segment is purged.
function logWasWritten(rootStore: any, logDirectory: string, name: string): boolean {
	if (!existsSync(logDirectory)) return false;
	return readdirSync(logDirectory).some((file) => file !== 'txn.purged') || purgeWatermark(rootStore, name) !== 0;
}

/**
 * Makes the copy of `sourceName`'s database at `path`, which nothing has opened, the database of `nodeName`
 * joining the source's cluster: the source's ids and rows stay as they are, its `local` log, if any, becomes the log of
 * its name, and this node takes an id of its own. The source's sequence row is a plain position below its
 * origin-closed floor, under which its log is complete in the copy; a route's certification is earned by
 * receiving, never written here. A refusal leaves the copy unchanged.
 */
export async function stampSnapshotJoin(path: string, identity: SnapshotJoinIdentity): Promise<SnapshotJoin> {
	const { sourceName, nodeName } = identity;
	assertLogName(sourceName);
	assertLogName(nodeName);
	if (sourceName === nodeName) throw new SnapshotJoinRefused(`${nodeName} cannot join from a copy of itself`);
	const logs = join(path, 'transaction_logs');
	const local = join(logs, 'local');
	const handedOver = join(logs, sourceName);
	const named = join(logs, nodeName);
	const root = openRocksDatabase(path, { disableWAL: false });
	try {
		const catalogue = openCatalogStore(root as any);
		try {
			// a marker for another join is the source's own history: it joined its cluster this way too
			let joined = readSnapshotJoin(root);
			if (joined?.source !== sourceName || joined.node !== nodeName) joined = undefined;
			if (!joined) {
				if (existsSync(handedOver))
					throw new SnapshotJoinRefused(`The copy already holds a log named for ${sourceName}`);
				const emptySourceLog = !existsSync(local);
				if (logWasWritten(root, named, nodeName))
					throw new SnapshotJoinRefused(`The copy holds a log ${nodeName} wrote to`);
				const storedMapping = root.getBinarySync(REMOTE_NODE_IDS_KEY);
				const unproven = mappedNames(storedMapping).find((name) =>
					identity.refusedNamePrefixes?.some((prefix) => name.startsWith(prefix))
				);
				if (unproven)
					throw new SnapshotJoinRefused(`The copy holds rows of an origin it has no name for (${unproven})`);
				const mintedId = mintedIdOf(storedMapping, nodeName);
				// an id with no name could be handed to this node as its own, with that origin's rows
				const namedIds = mappedIds(storedMapping);
				const unnamed = (id: unknown) => {
					if (typeof id === 'number' && !namedIds.has(id))
						throw new SnapshotJoinRefused(`The copy holds rows of origin id ${id}, which it has no name for`);
				};
				for (const { key, value } of catalogue.getRange(catalogueRange(SEQ_KEY))) {
					unnamed(key[1]);
					for (const node of Array.isArray(value?.nodes) ? value.nodes : []) unnamed(node?.id);
					if (mintedId !== undefined)
						if (key[1] === mintedId || value?.nodes?.some?.((node: any) => node?.id === mintedId))
							throw new SnapshotJoinRefused(`The copy holds what the source received from ${nodeName}`);
				}
				const nodeLocalTables = nonReplicatingCatalogTables(catalogue);
				if (nodeLocalTables.length > 0)
					throw new SnapshotJoinRefused(`The copy holds tables that do not replicate: ${nodeLocalTables.join(', ')}`);
				for (const name of identity.refusedKeys ?? []) {
					for (const _row of catalogue.getRange(catalogueRange(Symbol.for(name))))
						throw new SnapshotJoinRefused(`The source had ${name} work in flight`);
				}
				const dead = identity.deadCopyReservations;
				// A pass commits its reservation before its rows and its cursor after them, so with the source's list of
				// dead passes a cursor is one this node resumes exactly as the source would. Without it the copy may be live.
				if (!dead)
					for (const _row of catalogue.getRange(catalogueRange(Symbol.for('copyCursor'))))
						throw new SnapshotJoinRefused('The source had copyCursor work in flight');
				for (const { key, value } of catalogue.getRange(catalogueRange(COPY_BOUND_KEY))) {
					if (Array.isArray(key) && key[2] === 'reserved') {
						if (!dead) throw new SnapshotJoinRefused('The source holds a base copy that was never settled');
						if (!dead.some(([peerId, pass]) => peerId === key[1] && pass === key[3]))
							throw new SnapshotJoinRefused('The source began a base copy as the snapshot was taken', true);
					}
					if (Array.isArray(key)) unnamed(key[1]);
					for (const originId of Object.keys(value ?? {})) unnamed(Number(originId));
					// rows of that name that arrived by copy leave no log and no seq row
					if (mintedId !== undefined && value && Object.hasOwn(value, mintedId))
						throw new SnapshotJoinRefused(`The copy holds what the source received from ${nodeName}`);
				}
				for (const { key } of catalogue.getRange(catalogueRange(COPY_FENCE_KEY))) {
					// a fence is read for its peer, so one naming no numeric peer cannot be adopted
					if (!Array.isArray(key) || typeof key[1] !== 'number')
						throw new SnapshotJoinRefused(
							`The copy holds a copy fence for peer ${String(Array.isArray(key) ? key[1] : undefined)}, which is not a node id`
						);
					unnamed(key[1]);
					if (mintedId !== undefined && key[1] === mintedId)
						throw new SnapshotJoinRefused(`The copy holds what the source received from ${nodeName}`);
				}
				commitAuditMetadata(
					root,
					(read) => {
						const floor = decodeAuditFloor(read(ORIGIN_CLOSED_FLOOR_KEY));
						// a database certifies its first floor seconds after it opens
						if (!isValidFloor(floor)) throw new SnapshotJoinRefused('The copy records no origin-closed floor', true);
						let assigned: ReturnType<typeof mappingForJoiningNode>;
						try {
							assigned = mappingForJoiningNode(read(REMOTE_NODE_IDS_KEY), sourceName, nodeName);
						} catch (error) {
							throw new SnapshotJoinRefused((error as Error).message);
						}
						joined = {
							source: sourceName,
							node: nodeName,
							sourceId: assigned.sourceId,
							ownNodeId: assigned.ownNodeId,
							floor,
							sourceGeneration: decodeGeneration(read(DATABASE_GENERATION_KEY))?.id,
						};
						if (emptySourceLog) joined.emptySourceLog = true;
						const writes: Array<[symbol, Uint8Array]> = [
							[REMOTE_NODE_IDS_KEY, assigned.mapping],
							// the floor was the source's promise about its own log, which is no longer this node's
							[ORIGIN_CLOSED_FLOOR_KEY, encodeAuditFloor(0)],
							[SNAPSHOT_JOIN_KEY, pack(joined)],
						];
						// this node mints nothing at or below the floor, so its log from there is its whole history
						const ceiling = decodeAuditFloor(read(LOCAL_ISSUANCE_CEILING_KEY));
						if (!(Number.isFinite(ceiling) && ceiling >= floor))
							writes.push([LOCAL_ISSUANCE_CEILING_KEY, encodeAuditFloor(floor)]);
						const bounds = read(LOG_PURGE_BOUNDS_KEY);
						const recorded = bounds === undefined ? undefined : unpack(bounds);
						if (recorded?.logs || recorded?.positions) {
							for (const byName of [recorded.logs, recorded.positions]) {
								if (!byName) continue;
								if (Object.hasOwn(byName, 'local')) byName[sourceName] = byName.local;
								delete byName.local;
								// what the source recorded of this node's log is now a record of its own
								if (Object.hasOwn(byName, nodeName)) byName.local = byName[nodeName];
								delete byName[nodeName];
							}
							writes.push([LOG_PURGE_BOUNDS_KEY, pack(recorded)]);
						}
						return writes;
					},
					'snapshot join'
				);
			}
			// retired-segment markers sit beside the logs, by log name
			const boundaries = join(logs, '.append-boundaries');
			// after a rerun, `local` can be the log adopted below; only the marker says the source had none
			if (!joined!.emptySourceLog && existsSync(local) && !existsSync(handedOver)) {
				if (existsSync(join(boundaries, 'local'))) renameSync(join(boundaries, 'local'), join(boundaries, sourceName));
				renameSync(local, handedOver);
			}
			// the log the source opened for this node when the cluster named it is this node's own, with its watermark
			if (existsSync(named) && !existsSync(local)) {
				if (existsSync(join(boundaries, nodeName))) renameSync(join(boundaries, nodeName), join(boundaries, 'local'));
				renameSync(named, local);
			}
			const { sourceId, floor, sourceGeneration } = joined!;
			catalogue.transactionSync(() => {
				for (const { key, value } of catalogue.getRange(catalogueRange(SEQ_KEY))) {
					// what a peer relayed back of a node's own writes is never read while they are its own
					const kept = value?.nodes?.filter?.((node: any) => node?.id !== sourceId);
					if (kept && kept.length !== value.nodes.length) catalogue.putSync(key, { seqId: value.seqId, nodes: kept });
				}
				// the snapshot is the source's database, so it holds every row the source has of its own generation
				const seqId = positionBefore(floor);
				catalogue.putSync([SEQ_KEY, sourceId], {
					seqId,
					nodes: typeof sourceGeneration === 'string' ? [{ id: sourceId, wholeByCopy: [sourceGeneration, seqId] }] : [],
				});
				for (const name of identity.nodeLocalKeys ?? [])
					for (const { key } of catalogue.getRange(catalogueRange(Symbol.for(name)))) catalogue.removeSync(key);
			});
			await root.flush({ allowWriteStall: true });
			return joined!;
		} finally {
			catalogue.close();
		}
	} finally {
		root.close();
	}
}

const OWN_LOG_PROVEN = 1;
const OWN_LOG_REVOKED = 2;
const ownLogProofs = new WeakMap<object, Int32Array>();
function ownLogProof(rootStore: any): Int32Array | undefined {
	if (typeof rootStore?.getUserSharedBuffer !== 'function') return undefined;
	let proof = ownLogProofs.get(rootStore);
	if (!proof) {
		proof = new Int32Array(rootStore.getUserSharedBuffer('snapshot-join-own-log', new ArrayBuffer(4)));
		ownLogProofs.set(rootStore, proof);
	}
	return proof;
}
/**
 * Records, for this process only, whether the `local` log of a database just joined from a snapshot holds every
 * write this node makes to it: `whole` is false when a table runs unaudited. Nothing persists it, since a build
 * that does not know to revoke it could write between two runs of one that does.
 */
export function proveOwnLogWhole(rootStore: any, whole: boolean): boolean {
	const proof = ownLogProof(rootStore);
	if (!proof) return false;
	if (!whole) Atomics.store(proof, 0, OWN_LOG_REVOKED);
	else Atomics.compareExchange(proof, 0, 0, OWN_LOG_PROVEN);
	return Atomics.load(proof, 0) === OWN_LOG_PROVEN;
}
/** A table of this database is about to take writes that reach no log. Never undone. */
export function revokeOwnLogWhole(rootStore: any): void {
	const proof = ownLogProof(rootStore);
	if (!proof) return;
	Atomics.store(proof, 0, OWN_LOG_REVOKED);
}
export function ownLogProvenWhole(rootStore: any): boolean {
	const proof = ownLogProof(rootStore);
	return proof !== undefined && Atomics.load(proof, 0) === OWN_LOG_PROVEN;
}
export function ownLogRevoked(rootStore: any): boolean {
	const proof = ownLogProof(rootStore);
	return proof !== undefined && Atomics.load(proof, 0) === OWN_LOG_REVOKED;
}
/** Waits, up to `timeoutMs` or until `stop()`, for a clone still restoring in this process to prove or revoke the own log. */
export async function awaitOwnLogProof(rootStore: any, timeoutMs: number, stop?: () => boolean): Promise<boolean> {
	const proof = ownLogProof(rootStore);
	if (!proof) return false;
	// the engine's shared buffer is not a SharedArrayBuffer, so it cannot be waited on
	const deadline = performance.now() + timeoutMs;
	while (Atomics.load(proof, 0) === 0 && performance.now() < deadline && !stop?.()) await delay(50);
	return Atomics.load(proof, 0) === OWN_LOG_PROVEN;
}

/**
 * A check for the origin ids a joined copy's rows and retained history may carry: every id the copy names but
 * the joining node's own. A row under the joining node's id, or under an id with no name (which is the next
 * one a mapping hands out), would count as this node's write with nothing in its log. Returns why an id is refused.
 */
export function joinedOriginIdCheck(
	rootStore: any,
	joined: SnapshotJoin
): (id: number | undefined) => string | undefined {
	const named = mappedIds(rootStore.getBinarySync(REMOTE_NODE_IDS_KEY));
	return (id) => {
		const originId = id ?? 0;
		if (originId === joined.ownNodeId)
			return `The copy holds rows of origin id ${originId}, which ${joined.node} takes`;
		if (!named.has(originId)) return `The copy holds rows of origin id ${originId}, which it has no name for`;
	};
}

export function setAuditRetention(retentionTime, defaultDelay = DEFAULT_AUDIT_CLEANUP_DELAY) {
	auditRetention = retentionTime;
	DEFAULT_AUDIT_CLEANUP_DELAY = defaultDelay;
}

/**
 * The retention cutoff a prune uses: `Date.now() - auditRetention`, scaled down by `divisor` for a
 * higher-priority pass, and never below 0. A retention above ~55.7 years (or `Infinity`, to keep
 * logs indefinitely) would otherwise go negative, and a negative bound is not "nothing eligible" —
 * `raiseAuditFloor` rejects it, so every boot purge and retention pass would warn and the floor
 * would never be raised on that install. At 0 the pass is a harmless no-op: nothing sits before
 * the epoch, and a floor that already exists is never lowered to it.
 */
function retentionCutoff(divisor = 1): number {
	return Math.max(0, Date.now() - auditRetention / divisor);
}

/**
 * One-shot purge of transaction-log files already older than the audit retention window,
 * intended to run during startup/recovery before transaction-log replay. The steady-state
 * cleanup loop (scheduleAuditCleanup) only starts once a worker reaches steady state, so a node
 * that crash-loops during recovery never purges and its aged backlog only grows, enlarging the
 * next replay/full-copy. Safe to run before replay: the native purge only deletes log files
 * entirely before the last-flushed-to-RocksDB position, so unflushed entries that replay still
 * needs are never removed. Returns the names of the purged files. See harper#1115.
 */
export function purgeAgedLogs(rootStore: RocksDatabase): string[] {
	// Mirror the read-only guard in scheduleAuditCleanup: never delete log files in read-only mode.
	if (isReadOnlyMode()) return [];
	const before = retentionCutoff();
	// The audit store is reachable this early because initStores opens it before replayLogs runs this.
	raiseAuditFloor((rootStore as any).auditStore, before, true, false);
	// With nothing to unlink there is nothing to order the floor ahead of, and an ordinary boot writes no SST.
	if (!hasPurgeableLogFile(rootStore, before)) return [];
	// The floor and purge bounds reach disk before the files they account for are unlinked. Replay follows
	// synchronously (harper#1115), so this cannot await `syncWal` as the other purge paths do.
	const notFlushed = flushBootFloor(rootStore);
	if (notFlushed !== undefined) return purgeBehindUnsyncedFloor(rootStore, before, notFlushed);
	return rootStore.purgeLogs({ before });
}

/**
 * Whether `purgeLogs({ before })` could unlink a file: one last written before `before`, or one past rocksdb-js's own
 * retention, which `purgeLogs` also applies. Log stats map no segment.
 */
function hasPurgeableLogFile(rootStore: RocksDatabase, before: number): boolean {
	const now = Date.now();
	try {
		for (const name of rootStore.listLogs()) {
			const { purge, config } = rootStore.useLog(name).getStats();
			if (
				purge.oldestFileAgeMs > now - before ||
				(config.retentionMs > 0 && purge.oldestFileAgeMs > config.retentionMs)
			)
				return true;
		}
		return false;
	} catch (error) {
		warnContained('Error reading transaction-log file ages before the boot purge', error);
		return true;
	}
}

/**
 * RocksDB resumes writes after a no-space flush failure only once free space reaches its largest write buffer
 * (16 MiB, rocksdb-js's default), checking every few seconds. Below it a failed boot flush would leave replay unable
 * to write, so the boot purge does not attempt one.
 */
const RESUMABLE_FREE_SPACE = 16 * 1024 * 1024;
const RESUME_AFTER_FAILED_FLUSH_MS = 10_000;
const PAUSE_CELL = new Int32Array(new SharedArrayBuffer(4));

function flushBootFloor(rootStore: RocksDatabase): unknown {
	let available = Infinity;
	try {
		const stats = statfsSync(rootStore.path);
		available = stats.bavail * stats.bsize;
	} catch {}
	if (available < RESUMABLE_FREE_SPACE)
		return `${available} bytes free, below what RocksDB needs to resume after a failed flush`;
	try {
		rootStore.flushSync({ allowWriteStall: true });
	} catch (error) {
		return error;
	}
}

/**
 * The boot purge on a full disk, after the floor's commit landed (harper#2486): a flush needs a new SST, which a full
 * disk cannot hold even when the floor's WAL append fit, and these files are what a full node sheds to recover. The
 * floor precedes the unlink across a process crash, not across a power loss. A failed flush leaves RocksDB refusing
 * writes until it recovers, and replay writes next, synchronously, so this waits for writes to resume (harper#4261).
 */
function purgeBehindUnsyncedFloor(rootStore: RocksDatabase, before: number, reason: unknown): string[] {
	try {
		const purged = rootStore.purgeLogs({ before });
		harperLogger.warn(
			`Purged ${purged.length} aged transaction-log file(s) in ${rootStore.path} behind an audit floor that is not yet power-loss durable`,
			reason
		);
		return purged;
	} finally {
		awaitResumedWrites(rootStore);
	}
}

function awaitResumedWrites(rootStore: RocksDatabase): void {
	const deadline = Date.now() + RESUME_AFTER_FAILED_FLUSH_MS;
	for (;;) {
		try {
			rootStore.resume();
			return;
		} catch (error) {
			if (Date.now() >= deadline) {
				harperLogger.error(
					`RocksDB in ${rootStore.path} still refuses writes, so replay cannot apply the transaction log until space is freed`,
					error
				);
				return;
			}
			Atomics.wait(PAUSE_CELL, 0, 0, 100);
		}
	}
}

const HAS_RECORD = 16;
const HAS_PARTIAL_RECORD = 32; // will be used for CRDTs
const PUT = 1;
const DELETE = 2;
const MESSAGE = 3;
const INVALIDATE = 4;
const PATCH = 5;
const RELOCATE = 6;
const STRUCTURES = 7;
// Whole-table "reload" marker: a control entry (no record) signalling that a table was bulk-reloaded
// and subscribers should re-read it. Used after a copyApply base copy, whose per-row snapshot writes
// carry no audit entry (harper-pro#489). The entry type lives in the low nibble of the action byte
// (decoded via `action & 0xf`); 1–7 are the record actions above, 8 is reload, 9 is eviction, leaving 10–15 free for
// future actions. Reload markers are always written LOCAL_ONLY so an unknown type never reaches a
// peer; the lock control entries below deliberately are not, and rely on the capability gate instead.
const RELOAD = 8;
const EVICT = 9;
export const ACTION_32_BIT = 14;
export const ACTION_64_BIT = 15;
/** Used to indicate we have received a remote local time update */
export const REMOTE_SEQUENCE_UPDATE = 11;
/**
 * Cluster record-lock coordination (harper#483 Phase 1). This replicates — unlike the reload marker
 * it is NOT `LOCAL_ONLY` — and carries a control payload rather than a record, so it is written with
 * `recordId: null`: an entry sharing a real record's `(version, tableId, recordId, nodeId)` would be
 * returned by `RocksTransactionLogStore.getSync` ahead of that record's own audit entry and make
 * `_writeUpdate`'s keyed dedup drop the holder's write.
 *
 * Two entries exist: the release, and the barrier — a replicated no-op a member commits on request
 * so its own log position can serve as the §7.2 recovery fence (harper#2625). Nibbles 9 and 10
 * briefly held `lockRequest`/`lockGrant` for the Ricart–Agrawala arbitration rule that
 * `docs/record-lock-ownership.md` replaces; that rule never shipped enabled, so they were retired
 * rather than migrated — and 9 has since been taken by eviction. 10 is spare; 14/15 are the width
 * flags.
 */
export const LOCK_RELEASE = 12;
export const LOCK_BARRIER = 13;
export const HAS_CURRENT_RESIDENCY_SLOT = 0x10000;
export const HAS_PREVIOUS_RESIDENCY_SLOT = 0x20000;
export const HAS_CURRENT_RESIDENCY_ID = 512;
export const HAS_PREVIOUS_RESIDENCY_ID = 1024;
export const HAS_ORIGINATING_OPERATION = 2048;
export const HAS_EXPIRATION_EXTENDED_TYPE = 0x1000;
export const HAS_BLOBS = 0x2000;
export const HAS_ADDITIONAL_AUDIT_REFS = 0x4000;
/**
 * Marks a record (and its audit entry) as local-only: it is persisted on this node but must
 * never be forwarded to replication peers. The bit lives in the record metadata bitmap (and is
 * mirrored into the audit entry's extendedType) so the replication send path can skip it by a
 * bitmask test on the already-decoded metadataFlags/extendedType integer — without decoding the
 * record value (a critical send-path throughput optimization). Bit 15 (0x8000) was confirmed
 * unused across the record metadata bitmap and the audit extendedType space; it sits below the
 * lower-byte action region (which extendedType forbids) and within the always-32-bit metadata form.
 */
export const LOCAL_ONLY = 0x8000;
/**
 * Marks a put that applied a base-copy frame (`copyFrame`): its record is the source row's body, not the
 * write logged at its version. Relays forward the entry's bytes unchanged, and receivers and crash replay
 * map the flag back to `copyFrame`, so no node certifies the row as a full-write head. Clear of the record
 * bits the copy walk mirrors into this word; an older reader ignores it.
 */
export const COPIED_RECORD = 0x100000;
// 0x80000 stays unassigned in this word: it is the record word's NULL_RECORD, which a build without that flag's
// decode mask mirrors into copy frames (`nullRecordFlag.test.js`).
const EVENT_TYPES = {
	put: PUT | HAS_RECORD,
	[PUT]: 'put',
	delete: DELETE,
	[DELETE]: 'delete',
	message: MESSAGE | HAS_RECORD,
	[MESSAGE]: 'message',
	invalidate: INVALIDATE | HAS_PARTIAL_RECORD,
	[INVALIDATE]: 'invalidate',
	patch: PATCH | HAS_PARTIAL_RECORD,
	[PATCH]: 'patch',
	relocate: RELOCATE,
	[RELOCATE]: 'relocate',
	structures: STRUCTURES,
	[STRUCTURES]: 'structures',
	reload: RELOAD,
	[RELOAD]: 'reload',
	evict: EVICT,
	[EVICT]: 'evict',
	remoteSequenceUpdate: REMOTE_SEQUENCE_UPDATE,
	[REMOTE_SEQUENCE_UPDATE]: 'remoteSequenceUpdate',
	lockRelease: LOCK_RELEASE | HAS_RECORD,
	[LOCK_RELEASE]: 'lockRelease',
	lockBarrier: LOCK_BARRIER | HAS_RECORD,
	[LOCK_BARRIER]: 'lockBarrier',
};
/**
 * The LMDB audit entry states the presence of its leading 8-byte previousVersion field with that
 * field's own first byte. The same test is what harperdb 4.x's reader uses and what both versions'
 * replication senders use to strip the field before framing an entry for the wire, so it is a
 * cross-version contract, not a local convention: a field written with any other leading byte is
 * skipped by every reader and shifts action/nodeId/tableId/recordId/version by 8. See harper#2247.
 */
const PREVIOUS_VERSION_FIRST_BYTE = 66;
/**
 * Which first bytes can begin an action, and so cannot be a previousVersion field. Derived from what
 * the encoding can express, not from the types defined today: nibbles 9-15 are reserved for future
 * entry types, and a peer one version ahead must keep decoding rather than look corrupt here.
 */
const ACTION_FIRST_BYTE = new Uint8Array(256);
// single-byte form; 0 is not an entry type, so a zero low nibble cannot start one
for (let firstByte = 1; firstByte <= (HAS_RECORD | HAS_PARTIAL_RECORD | 0xf); firstByte++) {
	if (firstByte & 0xf) ACTION_FIRST_BYTE[firstByte] = 1;
}
// extended form, written as `action | extendedType | 0xc0000000`; 0xff is the five-byte readInt form
for (let firstByte = 0xc0; firstByte < 0xff; firstByte++) ACTION_FIRST_BYTE[firstByte] = 1;
let knownActionFlags: number | undefined;
/**
 * Whether an action word decodes wholly into what this version understands. Consulted only to accept
 * or reject a legacy prefix recovery — never to validate a normally-framed entry, where an unknown
 * future flag must stay forwards-compatible rather than corrupt. The mask is built on first use
 * because HAS_STRUCTURE_UPDATE crosses the RecordEncoder import cycle: read at module scope it
 * resolves to undefined whenever RecordEncoder is the cycle's entry, silently dropping that bit.
 */
function isDecodableAction(action: number) {
	knownActionFlags ??=
		0xf |
		HAS_RECORD |
		HAS_PARTIAL_RECORD |
		HAS_STRUCTURE_UPDATE |
		HAS_CURRENT_RESIDENCY_SLOT |
		HAS_PREVIOUS_RESIDENCY_SLOT |
		HAS_CURRENT_RESIDENCY_ID |
		HAS_PREVIOUS_RESIDENCY_ID |
		HAS_ORIGINATING_OPERATION |
		HAS_EXPIRATION_EXTENDED_TYPE |
		HAS_BLOBS |
		HAS_ADDITIONAL_AUDIT_REFS |
		LOCAL_ONLY |
		COPIED_RECORD;
	return (action & 0xf) !== 0 && !(action & ~knownActionFlags);
}

/**
 * Cluster lock coordination entries. They ride the replicated audit stream but describe no record,
 * so every consumer that surfaces audit entries as record activity — subscriber fan-out, the
 * `startTime` replay, the `previousCount` backfill, the replicated-event sink — must exclude them.
 * An equality chain rather than a Set: this runs once per audit entry on the replay and fan-out
 * paths, where the common answer is false on the first comparison.
 */
export function isLockControlType(type: unknown): boolean {
	return type === 'lockRelease' || type === 'lockBarrier';
}

/** Not for replay or backfill: those refuse or re-snapshot on a `reload` marker rather than skipping it. */
export function isNonHistoryType(type: unknown): boolean {
	return type === 'evict' || type === 'reload' || isLockControlType(type);
}
const ORIGINATING_OPERATIONS = {
	insert: 1,
	update: 2,
	upsert: 3,
	// `put` must be persisted, not inferred: the physical write type is also `put` for an `upsert`
	// that happened to create a record, so the history readers cannot tell the two apart from the
	// type alone. Without an id here the originating operation decoded as undefined, the readers fell
	// back to the physical type, and replication catch-up replayed a `put` as an `upsert` — patching
	// the replica and RETAINING attributes the source had removed.
	put: 4,
	1: 'insert',
	2: 'update',
	3: 'upsert',
	4: 'put',
};

/**
 * Creates a binary audit entry
 * @param txnTime
 * @param tableId
 * @param recordId
 * @param previousVersion
 * @param nodeId
 * @param user
 * @param type
 * @param encodedRecord
 * @param extendedType
 * @param residencyId
 * @param previousResidencyId
 */
export function createAuditEntry(auditRecord: AuditRecord, start = 0) {
	const {
		version,
		tableId,
		recordId,
		previousVersion,
		nodeId,
		user,
		type,
		encodedRecord,
		residencyId,
		previousResidencyId,
		residencySlot,
		previousResidencySlot,
		expiresAt,
		originatingOperation,
		previousAdditionalAuditRefs,
	} = auditRecord;
	// Full-copy senders may pass the primary row's flags. Replica lifetime is local to its holder.
	const extendedType = auditRecord.extendedType & ~HAS_REPLICA_DEADLINE;
	let action = EVENT_TYPES[type];
	if (!action) {
		throw new Error(`Invalid audit entry type ${type}`);
	}
	if (action & (HAS_RECORD | HAS_PARTIAL_RECORD) && !encodedRecord?.length) {
		// Readers decode the remainder whenever HAS_RECORD is set, so an audit-only commit minted with
		// no body must not advertise one (#2153). HAS_PARTIAL_RECORD is kept: it also drives
		// record-history reconstruction, and the read path tolerates the empty body.
		if (!warnedBodylessMints.has(`${tableId}:${type}`)) {
			warnedBodylessMints.add(`${tableId}:${type}`);
			// the Error's stack identifies which write path delivered the missing value
			harperLogger.warn(
				`Audit entry (${type}) for record ${recordId} in table ${tableId} has no record body`,
				new Error('bodyless audit mint')
			);
		}
		action &= ~HAS_RECORD;
	}
	let hasPreviousVersion: boolean;
	if (start > 0) {
		// RocksTransactionLogStore states presence with its own prelude flag, derived from this same
		// truthiness, so this container's field stays unconditional and its value is unconstrained.
		hasPreviousVersion = !!previousVersion;
		if (hasPreviousVersion) ENTRY_DATAVIEW.setFloat64(start, previousVersion);
	} else if (previousVersion == null || previousVersion === 0) {
		// absence is stated, not inferred from truthiness: NaN is falsy and would otherwise be
		// silently dropped rather than rejected below
		hasPreviousVersion = false;
	} else if (previousVersion === PENDING_LOCAL_TIME) {
		// The previous entry has no log position yet, and a format whose presence signal is the value's
		// own first byte cannot express "to be filled in at commit". The superseded code deferred to
		// lmdb-js's instructed-write substitution, which resolves to 2.0 whenever no previous time was
		// recorded — the unreadable entry behind harper-pro#737. It resolved correctly when one was, so
		// this trades a lost link on that path for never minting the unreadable form. Not a throw: a
		// pending previous is a producer state, unlike a value the format cannot hold.
		hasPreviousVersion = false;
		if (!warnedPendingPreviousVersion.has(`${tableId}:${type}`)) {
			warnedPendingPreviousVersion.add(`${tableId}:${type}`);
			warnContained(
				`Audit entry (${type}) for record ${recordId} in table ${tableId} has a pending previous version; recording it without a previous-version link`,
				new Error('pending audit previousVersion')
			);
		}
	} else {
		ENTRY_DATAVIEW.setFloat64(start, previousVersion);
		if (ENTRY_HEADER[start] !== PREVIOUS_VERSION_FIRST_BYTE) {
			throw new Error(
				`Audit entry previousVersion ${previousVersion} for record ${recordId} in table ${tableId} is not representable. ` +
					'The LMDB audit format signals this field with its own leading 0x42 byte, so only values in [2**33, 2**49) can be written; ' +
					'writing any other value produces an entry every reader parses 8 bytes off.'
			);
		}
		hasPreviousVersion = true;
	}
	let position = start + (hasPreviousVersion ? 9 : 1);
	if (extendedType) {
		if (extendedType & 0xff) {
			throw new Error('Illegal extended type');
		}
		position += 3;
	}

	writeInt(nodeId);
	writeInt(tableId);
	writeValue(recordId);
	// TODO: Once we support multiple format versions, we can conditionally write the version (and the previousResidencyId)
	//	if (formatVersion === 1) {
	ENTRY_DATAVIEW.setFloat64(position, version);
	position += 8;
	if (extendedType & HAS_CURRENT_RESIDENCY_ID) writeInt(residencyId);
	if (extendedType & HAS_PREVIOUS_RESIDENCY_ID) writeInt(previousResidencyId);
	if (extendedType & HAS_CURRENT_RESIDENCY_SLOT) writeInt(residencySlot);
	if (extendedType & HAS_PREVIOUS_RESIDENCY_SLOT) writeInt(previousResidencySlot);
	if (extendedType & HAS_EXPIRATION_EXTENDED_TYPE) {
		ENTRY_DATAVIEW.setFloat64(position, expiresAt);
		position += 8;
	}
	if (extendedType & HAS_ORIGINATING_OPERATION) {
		writeInt(ORIGINATING_OPERATIONS[originatingOperation]);
	}
	if (extendedType & HAS_ADDITIONAL_AUDIT_REFS) {
		if (previousAdditionalAuditRefs && previousAdditionalAuditRefs.length > 0) {
			ENTRY_HEADER[position++] = previousAdditionalAuditRefs.length;
			for (const ref of previousAdditionalAuditRefs) {
				ENTRY_DATAVIEW.setFloat64(position, ref.version);
				position += 8;
				writeInt(ref.nodeId);
			}
		} else {
			ENTRY_HEADER[position++] = 0;
		}
	}

	if (user) writeValue(user);
	else ENTRY_HEADER[position++] = 0;
	const actionPosition = start + (hasPreviousVersion ? 8 : 0);
	if (extendedType) ENTRY_DATAVIEW.setUint32(actionPosition, action | extendedType | 0xc0000000);
	else ENTRY_HEADER[actionPosition] = action;
	const header = ENTRY_HEADER.subarray(0, position);
	if (encodedRecord) {
		return Buffer.concat([header, encodedRecord]);
	}
	// lmdb-js writes from the buffer's address after this returns, so it cannot alias ENTRY_HEADER; the
	// RocksDB log (the only start > 0 caller) copies the entry inside addEntry
	return start > 0 ? header : Buffer.from(header);
	function writeValue(value) {
		const valueLengthPosition = position;
		position += 1;
		position = writeKey(value, ENTRY_HEADER, position);
		const keyLength = position - valueLengthPosition - 1;
		if (keyLength > 0x7f) {
			if (keyLength > 0x3fff) {
				harperLogger.error('Key or username was too large for audit entry', value);
				position = valueLengthPosition + 1;
				ENTRY_HEADER[valueLengthPosition] = 0;
			} else {
				// requires two byte length header, need to move the value/key to make room for it
				ENTRY_HEADER.copyWithin(valueLengthPosition + 2, valueLengthPosition + 1, position);
				// now write a two-byte length header
				ENTRY_DATAVIEW.setUint16(valueLengthPosition, keyLength | 0x8000);
				// must adjust the position by one since we moved everything one position
				position++;
			}
		} else {
			// one byte length header, as expected
			ENTRY_HEADER[valueLengthPosition] = keyLength;
		}
	}
	function writeInt(number) {
		if (number < 128) {
			ENTRY_HEADER[position++] = number;
		} else if (number < 0x4000) {
			ENTRY_DATAVIEW.setUint16(position, number | 0x8000);
			position += 2;
		} else if (number < 0x3f000000) {
			ENTRY_DATAVIEW.setUint32(position, number | 0xc0000000);
			position += 4;
		} else {
			ENTRY_HEADER[position] = 0xff;
			ENTRY_DATAVIEW.setUint32(position + 1, number);
			position += 5;
		}
	}
}

/**
 * Header reads for readAuditEntry, indexing the entry's bytes: a DataView per entry cost more than the header read,
 * and a cached one would pin a purged log file's mapping. Reads stop at the entry's end (the buffer's when none is
 * given), so a short frame followed by another entry throws into readAuditEntry's catch instead of reading the next
 * entry's bytes.
 */
// shared by every decode: anything that runs inside readAuditEntry and may decode another entry saves and restores both
let readPosition = 0;
let readLimit = 0;
const FLOAT64_BYTES = new Uint8Array(8);
const FLOAT64_VIEW = new DataView(FLOAT64_BYTES.buffer);
function entryOverrun(needed: number): RangeError {
	return new RangeError(
		`Audit entry read of ${needed} byte(s) at position ${readPosition} passes its end ${readLimit}`
	);
}
function readEntryInt(buffer: Uint8Array): number {
	if (readPosition >= readLimit) throw entryOverrun(1);
	const first = buffer[readPosition++];
	if (first < 0x80) return first;
	if (first < 0xc0) {
		if (readPosition >= readLimit) throw entryOverrun(1);
		return ((first & 0x3f) << 8) | buffer[readPosition++];
	}
	if (first === 0xff) {
		if (readPosition + 4 > readLimit) throw entryOverrun(4);
		const number =
			buffer[readPosition] * 0x1000000 +
			((buffer[readPosition + 1] << 16) | (buffer[readPosition + 2] << 8) | buffer[readPosition + 3]);
		readPosition += 4;
		return number;
	}
	if (readPosition + 3 > readLimit) throw entryOverrun(3);
	const number =
		((first & 0x3f) << 24) | (buffer[readPosition] << 16) | (buffer[readPosition + 1] << 8) | buffer[readPosition + 2];
	readPosition += 3;
	return number;
}
export function entryUint32At(buffer: Uint8Array, position: number): number {
	// negated, so a NaN or fractional position fails too
	if (!(position >= 0 && position + 4 <= buffer.byteLength && Number.isInteger(position))) {
		throw new RangeError(`Error reading uint32 at position ${position} (byteLength ${buffer.byteLength})`);
	}
	return (
		buffer[position] * 0x1000000 + ((buffer[position + 1] << 16) | (buffer[position + 2] << 8) | buffer[position + 3])
	);
}
/** Bounded by `limit` and the buffer; does not move the read position. */
export function entryFloat64At(buffer: Uint8Array, position: number, limit = buffer.byteLength): number {
	if (!(position >= 0 && position + 8 <= Math.min(limit, buffer.byteLength) && Number.isInteger(position))) {
		throw new RangeError(`Error reading float64 at position ${position} (end ${limit})`);
	}
	FLOAT64_BYTES[0] = buffer[position];
	FLOAT64_BYTES[1] = buffer[position + 1];
	FLOAT64_BYTES[2] = buffer[position + 2];
	FLOAT64_BYTES[3] = buffer[position + 3];
	FLOAT64_BYTES[4] = buffer[position + 4];
	FLOAT64_BYTES[5] = buffer[position + 5];
	FLOAT64_BYTES[6] = buffer[position + 6];
	FLOAT64_BYTES[7] = buffer[position + 7];
	return FLOAT64_VIEW.getFloat64(0);
}
function readEntryFloat64(buffer: Uint8Array): number {
	const value = entryFloat64At(buffer, readPosition, readLimit);
	readPosition += 8;
	return value;
}

// undefined is a decoded id (a corrupt one), so an unread id needs its own marker
const UNDECODED = Symbol('undecoded');

class AuditEntry {
	#buffer: Uint8Array;
	#start: number;
	#end: number | undefined;
	#entryStart: number;
	#recordIdStart: number;
	#recordIdEnd: number;
	#usernameStart: number;
	#usernameEnd: number;
	#value: any;
	#action: number;
	#recordId: any;
	declare residencySlot?: number;
	declare previousResidencySlot?: number;
	declare type: string;
	declare logName: string | undefined;
	declare logPosition: { sequence: number; offset: number } | undefined;
	declare tableId: number;
	declare nodeId: number;
	declare version: number;
	declare previousVersion: number | undefined;
	declare extendedType: number;
	declare residencyId: number | undefined;
	declare previousResidencyId: number | undefined;
	declare expiresAt: number | undefined;
	declare originatingOperation: string | undefined;
	declare previousAdditionalAuditRefs: Array<{ version?: number; nodeId: number }> | undefined;
	declare txnLogKey: number | undefined;
	declare endTxn: boolean | undefined;
	declare structureVersion: number | undefined;
	constructor(
		buffer: Uint8Array,
		start: number,
		end: number | undefined,
		entryStart: number,
		action: number,
		nodeId: number,
		tableId: number,
		recordIdStart: number,
		recordIdEnd: number,
		version: number,
		previousVersion: number | undefined,
		residencyId: number | undefined,
		previousResidencyId: number | undefined,
		expiresAt: number | undefined,
		originatingOperation: string | undefined,
		previousAdditionalAuditRefs: Array<{ version?: number; nodeId: number }> | undefined,
		usernameStart: number,
		usernameEnd: number
	) {
		// The entry type is the low nibble of the action byte (1–7 record actions, 8 reload, 9 eviction, 10–15
		// reserved); the flag bits (HAS_RECORD, HAS_PARTIAL_RECORD, …) sit above it. `& 0xf` is
		// identical to the historical `& 7` for every pre-reload entry (bit 3 was always clear).
		this.type = EVENT_TYPES[action & 0xf];
		this.logName = undefined;
		this.logPosition = undefined;
		this.tableId = tableId;
		this.nodeId = nodeId;
		this.version = version;
		this.previousVersion = previousVersion;
		this.extendedType = action;
		this.residencyId = residencyId;
		this.previousResidencyId = previousResidencyId;
		this.expiresAt = expiresAt;
		this.originatingOperation = originatingOperation;
		this.previousAdditionalAuditRefs = previousAdditionalAuditRefs;
		// the log reader assigns these three; declaring them here keeps that from changing the object's shape
		this.txnLogKey = undefined;
		this.endTxn = undefined;
		this.structureVersion = undefined;
		this.#buffer = buffer;
		this.#action = action;
		this.#start = start;
		this.#end = end;
		this.#entryStart = entryStart;
		this.#recordIdStart = recordIdStart;
		this.#recordIdEnd = recordIdEnd;
		this.#usernameStart = usernameStart;
		this.#usernameEnd = usernameEnd;
		this.#recordId = UNDECODED;
	}
	get recordId() {
		// A primitive id is kept, since several readers each read it; an array id is decoded afresh on every read, so
		// a reader that mutates the one it got cannot change the next reader's. It lives outside readAuditEntry's
		// try/catch, so a corrupt recordId region would otherwise escape as an uncaught RangeError on property access.
		// Catch and return undefined; callers already treat missing recordId as a skip-eligible entry.
		if (this.#recordId !== UNDECODED) return this.#recordId;
		const buffer = this.#buffer;
		const recordIdStart = this.#recordIdStart;
		const recordIdEnd = this.#recordIdEnd;
		try {
			// use a subarray to protect against the underlying buffer being modified
			const recordId = readKey(buffer.subarray(0, recordIdEnd), recordIdStart, recordIdEnd);
			if (typeof recordId !== 'object') this.#recordId = recordId;
			return recordId;
		} catch (error) {
			harperLogger.warn('Failed to decode audit recordId; treating as corrupt', error);
			return (this.#recordId = undefined);
		}
	}
	getBinaryRecordId() {
		return this.#buffer.subarray(this.#recordIdStart, this.#recordIdEnd);
	}
	get user() {
		const buffer = this.#buffer;
		const usernameStart = this.#usernameStart;
		const usernameEnd = this.#usernameEnd;
		try {
			return usernameEnd > usernameStart
				? readKey(buffer.subarray(0, usernameEnd), usernameStart, usernameEnd)
				: undefined;
		} catch (error) {
			harperLogger.warn('Failed to decode audit username; treating as corrupt', error);
			return undefined;
		}
	}
	get encoded() {
		// On a recovered entry this drops the unannounced prefix, so a replication sender —
		// which strips by the same leading-0x42 test and frames by encoded.length — forwards a
		// clean entry instead of passing the same misparse to the next hop.
		return this.#entryStart || this.#end !== undefined
			? this.#buffer.subarray(this.#entryStart, this.#end)
			: this.#buffer;
	}
	get size() {
		// only the recovered prefix is discounted; every other case keeps its existing basis
		return (
			(this.#end !== undefined ? this.#end - this.#start : this.#buffer.byteLength) - (this.#entryStart - this.#start)
		);
	}
	getValue(store, fullRecord?, auditTime?, historyMemo?) {
		const action = this.#action;
		if (action & HAS_RECORD || (action & HAS_PARTIAL_RECORD && !fullRecord)) {
			if (this.#value) return this.#value;
			const buffer = this.#buffer;
			const end = this.#end;
			const valueStart = this.#usernameEnd;
			if (valueStart >= (end ?? buffer.byteLength)) {
				const tableId = this.tableId;
				// Entry advertises a record but has no body (minted before #2153): nothing to decode, and
				// return undefined rather than falling through — this branch means the caller asked for the
				// entry's own content (full-record consumers with an auditTime never enter it for partials
				// and still reconstruct below). Warn latched per table: this getter runs inside range scans.
				if (!warnedBodylessTables.has(tableId)) {
					warnedBodylessTables.add(tableId);
					harperLogger.warn(
						`Audit entry (${EVENT_TYPES[action & 0xf]}) for table ${tableId} advertises a record but has no body; treating as having no record`
					);
				}
				return;
			}
			return (this.#value = decodeFromDatabase(
				// the audit value has no on-disk timestamp/metadata prefix (the audit entry carries
				// its own time), so skip the prefix heuristic — otherwise a classic record whose
				// structure-id byte is 66 (0x42) is misread as a rocksdb timestamp. See RecordEncoder.decode.
				() => store.decoder.decode(buffer.subarray(valueStart, end), { noMetadata: true }),
				store.rootStore
			));
		}
		if (action & HAS_PARTIAL_RECORD && auditTime) {
			const recordId = this.recordId;
			return getRecordAtTime(
				store.getEntry(recordId),
				auditTime,
				store,
				this.tableId,
				recordId,
				this.nodeId,
				historyMemo
			);
		} // TODO: If we store a partial and full record, may need to read both sequentially
	}
	getBinaryValue() {
		return this.#buffer.subarray(this.#usernameEnd, this.#end);
	}
}

/**
 * Reads an audit entry from binary data. On an entry that decodes, the record's `recordId`, `user`, `encoded`,
 * `size`, `getValue`, `getBinaryValue` and `getBinaryRecordId` are on its prototype and need the record itself as
 * their receiver: a spread or `Object.keys` carries the data fields only, and a detached method or an
 * `Object.create` copy throws.
 */
export function readAuditEntry(buffer: Uint8Array, start = 0, end = undefined): AuditRecord {
	try {
		readPosition = start;
		readLimit = end === undefined || end > buffer.byteLength ? buffer.byteLength : end;
		let previousVersion;
		let entryStart = start;
		const firstByte = start < readLimit ? buffer[start] : 0; // 0 starts no action and no previousVersion
		if (firstByte === PREVIOUS_VERSION_FIRST_BYTE) {
			previousVersion = readEntryFloat64(buffer);
		} else if (ACTION_FIRST_BYTE[firstByte] !== 1) {
			// Written before the writer enforced the leading-0x42 contract (harper#2247): the field is
			// physically here but does not announce itself, so the action sits 8 bytes further on.
			// Recover only when the bytes cannot be anything else, and never for the RocksDB container,
			// whose prelude flag already consumed its previousVersion before this offset.
			if (start !== 0 || start + 9 > readLimit || ACTION_FIRST_BYTE[buffer[start + 8]] !== 1) {
				return corruptEntry(buffer, start, end, firstByte);
			}
			// > 1 is exactly what the superseded writer's own guard could emit, the tightest available
			// bound on "these bytes really are an old previousVersion"
			if (!(entryFloat64At(buffer, start, readLimit) > 1)) return corruptEntry(buffer, start, end, firstByte);
			entryStart = readPosition = start + 8;
			// The value itself is dropped, not reported. It cannot lead with 0x42 (that is the branch
			// above), and audit keys carry the same constraint, so it could never have addressed a
			// retrievable entry; reporting it would only feed an unrepresentable value back to
			// createAuditEntry through the resolveRecord re-mint in RecordEncoder, which now rejects it.
		}
		const action = readEntryInt(buffer);
		if (entryStart !== start && !isDecodableAction(action)) {
			return corruptEntry(buffer, start, end, firstByte);
		}
		const nodeId = readEntryInt(buffer);
		const tableId = readEntryInt(buffer);
		if (entryStart !== start && !warnedRecoveredTables.has(tableId)) {
			warnedRecoveredTables.add(tableId);
			// a log sink that reads an audit entry while it handles this would move the shared cursor
			const position = readPosition;
			const limit = readLimit;
			warnContained('Audit entry carries an unannounced previousVersion field; recovering its field offsets', {
				tableId,
				firstByte,
			});
			readPosition = position;
			readLimit = limit;
		}
		let length = readEntryInt(buffer);
		// A corrupt length field (e.g., a 0xff-prefixed uint32) would otherwise push
		// the read position hundreds of megabytes past the entry; the next float64 read
		// then throws with the bogus position in the message. Failing fast here keeps
		// the throw inside this try/catch so we surface a sentinel instead.
		if (length < 0 || readPosition + length > readLimit) {
			throw new RangeError(
				`Audit entry recordId length ${length} exceeds remaining entry (position ${readPosition}, end ${readLimit})`
			);
		}
		const recordIdStart = readPosition;
		const recordIdEnd = (readPosition += length);
		// TODO: Once we support multiple format versions, we can conditionally read the version (and the previousResidencyId)
		const version = readEntryFloat64(buffer);
		let residencyId,
			previousResidencyId,
			residencySlot,
			previousResidencySlot,
			expiresAt,
			originatingOperation,
			previousAdditionalAuditRefs;
		if (action & HAS_CURRENT_RESIDENCY_ID) {
			residencyId = readEntryInt(buffer);
		}
		if (action & HAS_PREVIOUS_RESIDENCY_ID) {
			previousResidencyId = readEntryInt(buffer);
		}
		if (action & HAS_CURRENT_RESIDENCY_SLOT) residencySlot = readEntryInt(buffer);
		if (action & HAS_PREVIOUS_RESIDENCY_SLOT) previousResidencySlot = readEntryInt(buffer);
		if (residencySlot > 65535 || previousResidencySlot > 65535) throw new RangeError('Invalid audit sharding slot');
		if (action & HAS_EXPIRATION_EXTENDED_TYPE) {
			expiresAt = readEntryFloat64(buffer);
		}
		if (action & HAS_ORIGINATING_OPERATION) {
			const operationId = readEntryInt(buffer);
			originatingOperation = ORIGINATING_OPERATIONS[operationId];
		}
		if (action & HAS_ADDITIONAL_AUDIT_REFS) {
			if (readPosition >= readLimit) throw entryOverrun(1);
			const count = buffer[readPosition++];
			if (count > 0) {
				previousAdditionalAuditRefs = [];
				for (let i = 0; i < count; i++) {
					const refVersion = readEntryFloat64(buffer);
					const refNodeId = readEntryInt(buffer);
					// a build that predates the kind bit copies a record's identity refs here as they read
					if (refNodeId < RECEIVED_IDENTITY_REF)
						previousAdditionalAuditRefs.push({ version: refVersion, nodeId: refNodeId });
				}
			}
		}
		length = readEntryInt(buffer);
		if (length < 0 || readPosition + length > readLimit) {
			throw new RangeError(
				`Audit entry username length ${length} exceeds remaining entry (position ${readPosition}, end ${readLimit})`
			);
		}
		const usernameStart = readPosition;
		const usernameEnd = (readPosition += length);
		const entry = new AuditEntry(
			buffer,
			start,
			end,
			entryStart,
			action,
			nodeId,
			tableId,
			recordIdStart,
			recordIdEnd,
			version,
			previousVersion,
			residencyId,
			previousResidencyId,
			expiresAt,
			originatingOperation,
			previousAdditionalAuditRefs,
			usernameStart,
			usernameEnd
		) as any;
		if (residencySlot !== undefined) entry.residencySlot = residencySlot;
		if (previousResidencySlot !== undefined) entry.previousResidencySlot = previousResidencySlot;
		return entry;
	} catch (error) {
		// Offsets, not the bytes: with an explicit end the buffer can hold other entries and their payloads. Contained,
		// so a throwing log sink cannot carry this out of the decode and stall the iteration running it.
		try {
			harperLogger.error('Reading audit entry error', error, { start, end, byteLength: buffer.byteLength });
		} catch {}
		return createCorruptAuditSentinel(buffer, start, end);
	}
}

/**
 * Reject a header whose first byte can be neither an action nor a previousVersion field, returning the sentinel
 * directly rather than through readAuditEntry's catch.
 */
function corruptEntry(buffer: Uint8Array, start: number, end: number | undefined, firstByte: number): AuditRecord {
	if (!warnedUndecodableHeader) {
		warnedUndecodableHeader = true;
		warnContained('Audit entry header begins with neither an action nor a previousVersion; treating as corrupt', {
			firstByte,
			// the 8 prefix bytes plus the action byte, stopping before the recordId and inside the entry (a negative
			// subarray end would count from the end of the buffer)
			header: Buffer.from(
				buffer.subarray(start, Math.max(start, Math.min(start + 9, end ?? buffer.byteLength, buffer.byteLength)))
			).toString('hex'),
		});
	}
	return createCorruptAuditSentinel(buffer, start, end);
}

/**
 * Build a structurally complete audit record for an entry that failed to decode. The fields
 * mirror the happy-path shape so downstream consumers that access (e.g.) `getValue` or the
 * `recordId` getter don't blow up with a `TypeError: not a function` / `undefined.is(...)`
 * after the header decode already failed. Consumers identify these by the undefined
 * `tableId`/`type` (the same signal lmdb has produced from this catch since before this
 * change) and skip them — `classifyAuditEntryForReplay` calls them out as `corrupt-header`,
 * and the dispatch loops in Table.ts / transactionBroadcast.ts filter via tableId guards.
 */
function createCorruptAuditSentinel(buffer: Uint8Array, start: number, end: number | undefined): AuditRecord {
	return {
		type: undefined,
		logName: undefined,
		tableId: undefined,
		nodeId: undefined,
		recordId: undefined,
		version: undefined,
		previousVersion: undefined,
		user: undefined,
		extendedType: undefined,
		residencyId: undefined,
		previousResidencyId: undefined,
		expiresAt: undefined,
		originatingOperation: undefined,
		previousAdditionalAuditRefs: undefined,
		get encoded() {
			return start || end !== undefined ? buffer.subarray(start, end) : buffer;
		},
		get size() {
			return start !== undefined && end !== undefined ? end - start : buffer.byteLength;
		},
		getBinaryRecordId() {
			return undefined;
		},
		getValue() {
			return undefined;
		},
		getBinaryValue() {
			return undefined;
		},
	} as any;
}

export class Decoder extends DataView<ArrayBufferLike> {
	position = 0;
	readInt() {
		let number;
		number = this.getUint8(this.position++);
		if (number >= 0x80) {
			if (number >= 0xc0) {
				if (number === 0xff) {
					number = this.getUint32(this.position);
					this.position += 4;
					return number;
				}
				number = this.getUint32(this.position - 1) & 0x3fffffff;
				this.position += 3;
				return number;
			}
			number = this.getUint16(this.position - 1) & 0x7fff;
			this.position++;
			return number;
		}
		return number;
	}
	readFloat64() {
		try {
			const value = this.getFloat64(this.position);
			this.position += 8;
			return value;
		} catch (error) {
			error.message = `Error reading float64: ${error.message} at position ${this.position}`;
			throw error;
		}
	}
}
