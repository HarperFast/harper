import {
	TransactionLog,
	TransactionLogUntilUnreachedError,
	RocksDatabase,
	type TransactionEntry,
	type TransactionLogIterator as LogQueryIterator,
} from '@harperfast/rocksdb-js';
import { isReservedForLocalAppend } from './originClosedFloor.ts';
import { positionAfter } from './subscriptionCheckpoint.ts';
import { ExtendedIterable } from '@harperfast/extended-iterable';
import { toBufferKey } from 'ordered-binary';
import { exportIdMapping, getIdOfRemoteNode, getNodeNameForId, getThisNodeId } from './nodeIdMapping.ts';
import {
	Decoder,
	readAuditEntry,
	ENTRY_DATAVIEW,
	type AuditRecord,
	createAuditEntry,
	recordCreatedLog,
} from './auditStore.ts';
import { HAS_STRUCTURE_UPDATE } from './RecordEncoder.ts';
import {
	createCorruptFrameReporter,
	endIteratorOnCorruptFrame,
	isMidLogBreak,
	type CorruptFrameStop,
} from './replayLogsGuards.ts';
import { EventEmitter } from 'node:events';
import { asBinary } from './asBinary.ts';
import * as harperLogger from '../utility/logging/harper_logger.ts';

// rocksdb-js flushes and closes every database on process.exit()
if (process.env.HARPER_NO_FLUSH_ON_EXIT) RocksDatabase.config({ shutdownOnExit: false });

// reserving 0x80000000 for future use if we need a flag to indicate 64-bits of flag bits for more flags
const HAS_PREVIOUS_RESIDENCY_ID = 0x40000000;
const HAS_PREVIOUS_VERSION = 0x20000000;

type TransactionLogIterator = Iterator<TransactionEntry | number> & {
	addLog(logName: string);
	removeLog(logName: string);
	sourceOf(log: TransactionLog): IterableIterator<TransactionEntry> | undefined;
	openTransactionFloor(): number | undefined;
	hasUnreturnedEntry(): boolean;
	trackPositions(enable: boolean): void;
	logPositions(): Map<string, number>;
	lastLogName(): string | undefined;
	lastKeyBefore(): number | undefined;
};
/** A log that stopped short of the range it reads `until`: not done, and not failed. */
type LogResult = IteratorResult<TransactionEntry> & { unreached?: TransactionLogUntilUnreachedError };

type TrackedIterator = IterableIterator<TransactionEntry> & {
	lastVersion?: number;
	lastEndTxn?: boolean;
	/** With positions tracked: the key of the last complete transaction returned before the one in hand; 0 for none. */
	completedKey?: number;
	/** `completedKey` is still to be found, as the predecessor of the first entry this iterator returns. */
	needsPredecessor?: boolean;
	/** How far the exact-start transaction has been validated: within it, past it, done. */
	exactPhase?: 1 | 2 | 3;
	/** The log's name, read once: on the log itself it is a native accessor. */
	logName?: string;
	peek(): IteratorResult<TransactionEntry>;
	close(): void;
	/** The log's own iterator, the only thing rocksdb-js accepts as another reader's `until`. */
	source: LogQueryIterator;
};
type NamedTransactionEntry = TransactionEntry & { logName?: string };
export type ExactStartFailure = 'missing' | 'incomplete' | 'duplicate';
/** The most entries a scan for a position in a log reads. */
const POSITION_SCAN_LIMIT = 65_536;
class PositionScanLimitError extends Error {
	constructor(log: TransactionLog) {
		super(`Transaction log ${log.name} holds too many out-of-order entries to find a position in it`);
	}
}

export type TransactionLogIterable = Iterable<AuditRecord> & {
	/** Corrupt frames that ended a log's iteration during this range. */
	corruptFrameStop: CorruptFrameStop;
	/** Physical logs whose iterators ended with an unexpected, non-corruption error. */
	failedLogs: Set<string>;
	/** Physical logs whose requested exact transaction could not form one unambiguous resume boundary. */
	exactStartFailures: Map<string, ExactStartFailure>;
	/**
	 * A log's own iterator in this range, for another range to read `until`; only on a range over every log. A log
	 * this range has not read yet is added first, and read from its start.
	 */
	sourceOf?(log: TransactionLog): IterableIterator<TransactionEntry> | undefined;
	/**
	 * On an `until` range: the lowest key of a transaction whose entries this range returned only in part, because
	 * its log stopped at the bound inside it.
	 */
	openTransactionFloor?(): number | undefined;
	/** On a `peekAhead` range: whether any log has an entry this range has not returned yet, as of now. */
	hasUnreturnedEntry?(): boolean;
	/**
	 * On a range over every log: start or stop tracking each log's read position. Starting on a `peekAhead` range that
	 * stands at the logs' committed end gives each log the key of its last complete transaction there.
	 */
	trackPositions?(enable: boolean): void;
	/**
	 * With positions tracked: by log name, the key of the last complete transaction this range has returned from the
	 * log, which an exact-start read resumes after; 0 when it has returned none and the log is read from its start.
	 */
	logPositions?(): Map<string, number>;
	/** With positions tracked: the log the entry returned last came from. */
	lastLogName?(): string | undefined;
	/** With positions tracked: the position of that log just before the transaction of the entry returned last. */
	lastKeyBefore?(): number | undefined;
};

const reportCorruptFrame = createCorruptFrameReporter(harperLogger);

/**
 * Represents a transaction log store backed by RocksDB.
 * This class provides methods that conform to a standard store interface
 * to manage and interact with transaction logs, including querying logs,
 * adding entries, and loading logs for multiple nodes or purposes.
 */
export class RocksTransactionLogStore extends EventEmitter {
	log: TransactionLog;
	nodeLogs?: TransactionLog[]; // whatever the type of the read logger
	listeningForLogs?: boolean;
	logByName: Map<string, TransactionLog> = new Map();
	updates = 0; // the number of updates to the list of logs that have occurred
	rootStore: RocksDatabase;
	corruptFrameScope: string;
	reusableIterable = true; // flag indicating that iterable can be reused to resume iterating through audit log
	// Highest structureVersion appended to each per-node TransactionLog, tracked per tableId. Drives the
	// per-log HAS_STRUCTURE_UPDATE flag in put(). Keyed by (log, tableId): a per-node log interleaves entries
	// from every table, but structureVersion is per-table (each table has its own encoder / structure
	// dictionary), so a single log-wide watermark would let a high-version table suppress the flag for
	// another table's first use of a new structure. In-memory only: a reset to 0 on restart at most re-flags
	// the first entry per (log, table) — a redundant, idempotent structure resend, never an under-flag.
	structureVersionByLogTable: WeakMap<TransactionLog, Map<number, number>> = new WeakMap();
	constructor(rootDatabase: RocksDatabase) {
		super();
		this.log = rootDatabase.useLog('local');
		this.rootStore = rootDatabase;
		// Break reports are keyed per log name, but every store has its own 'local' log, so they
		// need a scope. The path, not `databaseName`: one root store can back several logical
		// databases and they share these logs, and `databaseName` is not set on it yet here.
		this.corruptFrameScope = rootDatabase.path;
	}

	/**
	 * Translate a put to an addEntry
	 * @param suggestedKey - ignored, only used by LMDB
	 * @param auditRecord - Audit record to save
	 * @param options - Options for save
	 */
	put(suggestedKey: any, auditRecord: AuditRecord | Uint8Array, options: any) {
		if (options.transaction.isRetry && !options.transaction.relogOnRetry) {
			// do not record transaction entries on retry
			return;
		}
		const log =
			options.nodeId === undefined
				? this.log
				: (this.logById(options.nodeId) ??
					(options.nodeId === getThisNodeId(this)
						? this.log
						: this.logForOrigin(
								options.nodeId,
								options.viaNodeId !== undefined && options.viaNodeId !== options.nodeId
							)));
		// An unreserved writer could append below an advertised floor, which nothing can repair.
		if (log === this.log && !isReservedForLocalAppend(options.transaction))
			throw new Error(
				`Transaction ${options.transaction.id} appends to the local transaction log without an origin-floor reservation`
			);
		let entryBinary: Uint8Array;
		if (auditRecord instanceof Uint8Array) entryBinary = auditRecord;
		else {
			// Make every per-node log self-describing for structure progression. HAS_STRUCTURE_UPDATE is a
			// one-shot, process-wide-per-table flag (saveStructures sets it; the next audit write to that table
			// consumes it), so it lands on whichever write happens to follow a mint — in whatever log that write
			// targets. Logs are partitioned per origin node (logById), so the flag can be recorded in a different
			// log than the one whose entries first *reference* the new structure; a linear reader of that other
			// log (replication) then never sees the update and decodes later entries against a stale structure set,
			// yielding undecodable records (HarperFast/harper#1348). Re-derive the flag here from the monotonic
			// per-table structureVersion so any entry that advances this (log, table) structure count carries it,
			// regardless of where the original one-shot flag was consumed. A new structure (count increase) is the
			// only structure change that affects decoding; structon's one count-stable mutation — promoting a
			// field from ascii8 to string8 — decodes identically (ASCII bytes are valid UTF-8 and both types read
			// through the same UTF-8 path), so it needs no flag. The `|=` only adds the flag, never clearing one
			// the encoder already set.
			const structureVersion = auditRecord.structureVersion ?? 0;
			let versionByTable = this.structureVersionByLogTable.get(log);
			if (!versionByTable) this.structureVersionByLogTable.set(log, (versionByTable = new Map()));
			if (structureVersion > (versionByTable.get(auditRecord.tableId) ?? 0)) {
				auditRecord.extendedType = (auditRecord.extendedType ?? 0) | HAS_STRUCTURE_UPDATE;
				// Advance the (log, table) watermark only once this entry DURABLY commits (in the commit hook
				// below) — never here. Audit entries are pending until commit and discarded if the transaction
				// aborts (or if serialization / addEntry throws), so a watermark raised now could suppress
				// HAS_STRUCTURE_UPDATE on a later committed entry at the same structureVersion and re-open the gap
				// this guards (harper#1348 review). Before commit, a same-version entry simply re-flags — a
				// redundant, harmless structure resend.
				(options.transaction.pendingStructureWatermarks ??= []).push([
					versionByTable,
					auditRecord.tableId,
					structureVersion,
				]);
			}
			const flagAndStructureVersion =
				(auditRecord.previousVersion ? HAS_PREVIOUS_VERSION : 0) |
				(auditRecord.previousResidencyId ? HAS_PREVIOUS_RESIDENCY_ID : 0) |
				auditRecord.structureVersion;
			ENTRY_DATAVIEW.setUint32(0, flagAndStructureVersion);
			let position = 4;
			if (auditRecord.previousResidencyId) {
				ENTRY_DATAVIEW.setUint32(4, auditRecord.previousResidencyId);
				position = 8;
			}
			if (auditRecord.previousNodeId) {
				ENTRY_DATAVIEW.setUint32(position, auditRecord.previousNodeId);
				position += 4;
			}
			entryBinary = createAuditEntry(auditRecord, position);
		}
		if (this.listenerCount('aftercommit')) {
			if (!(auditRecord instanceof Uint8Array)) {
				const txnLogKey = options.transaction.getTimestamp?.();
				if (txnLogKey != null) auditRecord.txnLogKey = txnLogKey;
			}
			(options.transaction.logEntries ??= []).push(auditRecord);
		}
		// One commit hook per transaction handles both deferred side effects — the `aftercommit` emit and the
		// per-(log, table) structureVersion watermark advances — so they apply only after a durable commit (never
		// on an aborted/discarded transaction). This store is the sole setter of transaction.onCommit.
		if (
			!options.transaction.logStoreCommitHook &&
			(options.transaction.logEntries || options.transaction.pendingStructureWatermarks)
		) {
			options.transaction.logStoreCommitHook = true;
			options.transaction.onCommit = () => {
				const advances = options.transaction.pendingStructureWatermarks;
				if (advances) {
					for (const [perTable, tableId, version] of advances) {
						if (version > (perTable.get(tableId) ?? 0)) perTable.set(tableId, version);
					}
				}
				const entries = options.transaction.logEntries;
				if (entries) this.emit('aftercommit', entries);
			};
		}
		log.addEntry(entryBinary, options.transaction.id);
		options.transaction.hasStagedLog = true;
	}

	isLocalOrigin(nodeId: number | undefined, relayed = false): boolean {
		if (nodeId == null || nodeId === getThisNodeId(this)) return true;
		if (this.logById(nodeId)) return false;
		if (getNodeNameForId(this, nodeId, true) !== undefined) return false;
		return !relayed;
	}

	/** A log holds one origin, which keeps `txnLogKey` unique within it; see resources/DESIGN.md. */
	logForOrigin(nodeId: number, relayed: boolean) {
		const log = this.logById(nodeId);
		if (log) return log;
		let nodeName = getNodeNameForId(this, nodeId, true);
		// the cached name map can miss an id another worker minted moments ago
		if (nodeName === undefined && relayed)
			nodeName = Object.entries(exportIdMapping(this) ?? {}).find(([, id]) => id === nodeId)?.[0];
		if (nodeName === undefined) {
			if (relayed) throw new Error(`No node name is mapped to origin id ${nodeId}`);
			return this.log;
		}
		this.ensureLogExists(nodeName);
		return this.logById(nodeId);
	}
	logById(nodeId: number) {
		return nodeId > -1 ? (this.nodeLogs?.[nodeId] ?? this.loadLogs()[nodeId]) : undefined;
	}

	putSync(suggestedKey: any, value: any, options: any) {
		if (typeof suggestedKey === 'symbol') {
			this.rootStore.putSync(suggestedKey, asBinary(value), options);
		} else {
			this.put(suggestedKey, value, options);
		}
	}
	/** See `getSync` for when to pass `followingCommittedRef`. */
	get(key: any, tableId: number, recordId: any, nodeId: number, followingCommittedRef?: boolean) {
		return this.getSync(key, tableId, recordId, nodeId, followingCommittedRef);
	}
	/**
	 * A numeric key reads the record's entry in the transaction keyed by it. Pass `followingCommittedRef = true`
	 * only when the key came from committed state (a record's audit refs or an audit entry's `previous*` fields):
	 * it names a committed entry, even when that entry sits past the log's committed-read watermark because an
	 * older entry is still in flight. Duplicate checks, whose keys come from incoming messages, keep the default
	 * and read only up to the watermark.
	 */
	getSync(key: any, tableId: number, recordId: any, nodeId: number, followingCommittedRef?: boolean) {
		if (typeof key === 'number') {
			if (typeof tableId !== 'number') throw new Error('tableId must be a number');
			if (recordId === undefined) {
				throw new Error('recordId must be provided');
			}
			// this is a request for a transaction log entry by a timestamp
			const sharedLog = typeof nodeId === 'number' && !this.logById(nodeId) && nodeId !== getThisNodeId(this);
			// decoding builds a new array on each read, so a composite id matches by its stored bytes
			const recordBytes = typeof recordId === 'object' && recordId !== null ? toBufferKey(recordId) : undefined;
			for (const entry of this.getRange({
				start: key,
				exactStart: true,
				onlyStartKey: true,
				log: nodeId,
				readUncommitted: followingCommittedRef,
			})) {
				if (entry.txnLogKey !== key) return; // no longer in this transaction
				if (
					entry.tableId === tableId &&
					(recordBytes ? sameRecordBytes(entry, recordBytes) : entry.recordId === recordId) &&
					(!sharedLog || entry.nodeId === nodeId)
				) {
					return entry;
				}
			}
		} else {
			// Harper puts some metadata in the database, we will just put this in the root store instead
			return this.rootStore.getSync(key);
		}
	}
	getBinary(key: any) {
		if (typeof key === 'number') {
			throw new Error('Unsupported binary access by number');
		}
		return this.rootStore.getBinarySync(key);
	}
	getEntry() {
		throw new Error('Not implemented');
	}
	addLogToMaps(logName: string, log: TransactionLog) {
		// 'local' is always the local node's log, whatever id this database gives the node
		const nodeId = (logName === 'local' ? getThisNodeId(this) : getIdOfRemoteNode(logName, this)) as number;
		if (this.nodeLogs) {
			// `local` owns this node's slot even when a log named for this host was listed first
			if (logName === 'local') this.nodeLogs[nodeId] = log;
			else this.nodeLogs[nodeId] ??= log;
		}
		this.updates++;
		this.logByName.set(logName, log);
		return nodeId;
	}

	loadLogs() {
		if (this.nodeLogs) {
			// listLogs should only be called one time, and then listen for changes to update
			return this.nodeLogs;
		}
		this.nodeLogs = [];
		try {
			for (const logName of this.rootStore.listLogs()) {
				const log = this.rootStore.useLog(logName);
				this.addLogToMaps(logName, log);
			}
			if (!this.listeningForLogs) {
				this.rootStore.on('new-transaction-log', (logName) => {
					if (!this.nodeLogs || this.logByName.has(logName)) return; // already added, or the next call lists it
					try {
						this.addLogToMaps(logName, this.rootStore.useLog(logName));
					} catch (error) {
						this.nodeLogs = undefined;
						this.updates++;
						harperLogger.error?.(`Could not map transaction log ${logName}`, error);
					}
				});
				this.listeningForLogs = true;
			}
		} catch (error) {
			// a partial list, or one nothing keeps current, would be served as complete from here on
			this.nodeLogs = undefined;
			throw error;
		}
		return this.nodeLogs;
	}

	ensureLogExists(logName: string) {
		if (this.logByName.has(logName)) return;
		const log = this.rootStore.useLog(logName);
		recordCreatedLog(this, logName, log);
		return this.addLogToMaps(logName, log);
	}

	/**
	 * Get all entries matching the range, from all the transaction logs, sorted by timestamp
	 * @param options
	 */
	getRange(options: {
		start?: number;
		exactStart?: boolean;
		/** In a merged exact-start range, keep each physical log's initial contiguous run at start. */
		onlyStartKey?: boolean;
		exclusiveStart?: boolean;
		end?: number;
		log?: string | number;
		excludeLogs?: string[];
		onlyKeys?: boolean;
		startByLog?: Map<string, number>;
		startFromLastFlushed?: boolean;
		readUncommitted?: boolean;
		/** Include the source transaction-log name on each returned audit record. */
		includeLogName?: boolean;
		/** Include where each entry ends in its log, as `logPosition`; with one `log` only. */
		includeLogPosition?: boolean;
		/** Validate and consume one complete exact-start transaction per entry in `startByLog`. */
		resumeAfterExactStart?: boolean;
		/** With `startByLog`: logs read by key instead, from this exclusive start. */
		keyStartByLog?: Map<string, number>;
		/**
		 * With `resumeAfterExactStart`: called when a log's exact start is missing or incomplete. A number continues
		 * that log by key from it, exclusive (0: from the log's first retained entry); undefined ends the log.
		 */
		exactStartFallback?: (logName: string, failure: ExactStartFailure, expected: number) => number | undefined;
		/** With `resumeAfterExactStart`: resume after the first of two adjacent transactions sharing the exact-start key. */
		resumeAfterDuplicateStart?: boolean;
		/** Track each log's read position from the start (`logPositions`, `lastKeyBefore`); only on a range over every log. */
		trackPositions?: boolean;
		/**
		 * Track which version a break truncated, in `corruptFrameStop.truncatedVersions`. Costs two
		 * property stores per yielded entry (see below), so it defaults off: only boot replay reads
		 * `truncatedVersions`, but this range is also the always-on source for live subscriptions and
		 * replication, where every healthy entry would otherwise pay bookkeeping nothing consumes.
		 */
		trackCorruptTransactions?: boolean;
		/**
		 * Hold each log's next entry unconsumed until it is returned, so the log's iterator stands at the first
		 * entry this range has not returned, and another range can read `until` it.
		 */
		peekAhead?: boolean;
		/**
		 * A `peekAhead` range. Each log stops at the entry that range returns next and resumes as it advances, so
		 * a pull that reports done found every log caught up with it in that same turn. A log that cannot be read up
		 * to its bound throws `TransactionLogUntilUnreachedError` out of the pull, and every log keeps its place.
		 */
		until?: TransactionLogIterable;
	}): TransactionLogIterable {
		let iterable = new ExtendedIterable<TransactionEntry>();
		let aggregateIterator: TransactionLogIterator;
		let singleLogIterator: TrackedIterator;
		const attributeCorruption = options.trackCorruptTransactions === true;
		const includeLogPosition = options.includeLogPosition === true;
		const peekAhead = options.peekAhead === true;
		const bounded = options.until !== undefined;
		const corruptFrameStop: CorruptFrameStop = { breaks: 0, truncatedVersions: new Set(), midLogBreak: false };
		const failedLogs = new Set<string>();
		const exactStartFailures = new Map<string, ExactStartFailure>();
		const failedIterators = new WeakSet<IterableIterator<TransactionEntry>>();
		const failLog = (iterator: TrackedIterator, log: TransactionLog, error: unknown): LogResult => {
			// its entries are still there, below the bound: reporting the log done would hand off past them
			if (error instanceof TransactionLogUntilUnreachedError) return { value: undefined, done: true, unreached: error };
			failedIterators.add(iterator);
			// nothing reads this log from here on, so it no longer bounds a reader `until` it
			iterator.close();
			failedLogs.add(log.name);
			harperLogger.error('Transaction log iterator failed; terminating this log', error, {
				log: log.name,
			});
			return { value: undefined, done: true };
		};
		const safeNext = (iterator: TrackedIterator, log: TransactionLog): LogResult => {
			if (failedIterators.has(iterator)) return { value: undefined, done: true };
			try {
				return iterator.next();
			} catch (error) {
				return failLog(iterator, log, error);
			}
		};
		const safePeek = (iterator: TrackedIterator, log: TransactionLog): LogResult => {
			if (failedIterators.has(iterator)) return { value: undefined, done: true };
			try {
				return iterator.peek();
			} catch (error) {
				return failLog(iterator, log, error);
			}
		};
		const resumePastExactStart = (
			result: IteratorResult<TransactionEntry>,
			iterator: TrackedIterator,
			log: TransactionLog,
			expected: number
		): IteratorResult<TransactionEntry> => {
			if (result.done || result.value.timestamp !== expected) {
				exactStartFailures.set(log.name, 'missing');
				return { value: undefined, done: true };
			}
			while (!result.value.endTxn) {
				result = safeNext(iterator, log);
				if (result.done || result.value.timestamp !== expected) {
					exactStartFailures.set(log.name, 'incomplete');
					return { value: undefined, done: true };
				}
			}
			result = safeNext(iterator, log);
			if (!result.done && result.value.timestamp === expected) {
				exactStartFailures.set(log.name, 'duplicate');
				return { value: undefined, done: true };
			}
			return result;
		};
		// Each log's iterator carries the version and endTxn of the last entry it yielded, so a break
		// can be attributed to the source transaction whose remaining entries it swallowed — unless
		// that entry's own endTxn already closed the transaction, in which case the break fell after
		// it, not inside it. On the iterator itself, not in a map keyed by log: this is written per
		// entry on the replay/broadcast path (when `attributeCorruption`), and it stays attached when a
		// removed log is spliced out of the aggregate.
		const trackCorruptFrames = (log: TransactionLog, queryOptions: typeof options): TrackedIterator => {
			const report = reportCorruptFrame(`${this.corruptFrameScope}/${log.name}`);
			const source = log.query(queryOptions as any);
			const iterator = endIteratorOnCorruptFrame(source, (error) => {
				corruptFrameStop.breaks++;
				if (iterator.lastVersion !== undefined && iterator.lastEndTxn !== true) {
					corruptFrameStop.truncatedVersions.add(iterator.lastVersion);
				}
				if (isMidLogBreak(error)) corruptFrameStop.midLogBreak = true;
				report(error);
			}) as TrackedIterator;
			iterator.source = source;
			iterator.logName = log.name;
			// Set here, once, rather than left for the per-entry write sites below to add these fields
			// on their first call: every TrackedIterator then reaches its final shape before any entry
			// is consumed, so the hot per-entry writes hit an already-stable shape instead of each
			// triggering its own transition on that iterator's first entry.
			iterator.lastVersion = undefined;
			iterator.lastEndTxn = undefined;
			iterator.completedKey = undefined;
			iterator.needsPredecessor = false;
			return iterator;
		};
		let log: TransactionLog | undefined;
		if (typeof options.log === 'number') {
			log = this.logById(options.log) ?? (this.isLocalOrigin(options.log) ? this.log : undefined);
		} else if (options.log !== undefined) {
			log = this.logByName.get(options.log);
			if (!log) {
				this.loadLogs();
				log = this.logByName.get(options.log);
				if (!log) {
					log = this.rootStore.useLog(options.log);
					recordCreatedLog(this, options.log, log);
				}
			}
		}
		if (log) {
			const resumeAfterExactStart =
				options.resumeAfterExactStart === true && options.exactStart === true && options.start !== undefined;
			const queryOptions = resumeAfterExactStart ? { ...options, exclusiveStart: false } : options;
			const queryIterator = trackCorruptFrames(log, queryOptions);
			singleLogIterator = queryIterator;
			let exactStartObserved = !resumeAfterExactStart;
			iterable.iterate =
				options.includeLogName || resumeAfterExactStart
					? () => ({
							next: () => {
								let result = safeNext(queryIterator, log);
								if (!exactStartObserved) {
									exactStartObserved = true;
									if (resumeAfterExactStart) result = resumePastExactStart(result, queryIterator, log, options.start);
								}
								if (!result.done && options.includeLogName) (result.value as NamedTransactionEntry).logName = log.name;
								return result;
							},
							[Symbol.iterator]() {
								return this;
							},
							return: (value?: any) => queryIterator.return?.(value) ?? { value, done: true },
							throw: (error?: any) => {
								if (queryIterator.throw) return queryIterator.throw(error);
								throw error;
							},
						})
					: () => queryIterator;
		} else if (typeof options.log === 'number') {
			// A node id is a key into the id→log map, never a log name (useLog would create one): a named
			// node with no log yet has no entries here.
			iterable.iterate = () => [][Symbol.iterator]();
		} else {
			const onlyKeys = options.onlyKeys;
			let logs: TransactionLog[] = [];
			// holds the queue of next entries from each iterator
			let nextEntries: any[];
			let latestUpdates: number;
			let excludeLogsChanged = false;
			let midTransaction = false;
			const iterators: TrackedIterator[] = [];
			const expectedExactStarts: Array<number | undefined> = [];
			const observedExactStarts = new Set<string>();
			let positionsTracked = options.trackPositions === true;
			let lastReturned: TrackedIterator | undefined;
			const syncLogs = () => {
				if (latestUpdates !== this.updates || excludeLogsChanged) {
					excludeLogsChanged = false;
					const latestLogs = (this.nodeLogs || this.loadLogs()).filter(
						(log) => !options.excludeLogs?.includes(log.name)
					);
					for (let log of latestLogs) {
						if (!logs.includes(log)) {
							logs.push(log);
							let queryOptions = options;
							let expectedExactStart: number | undefined;
							let needsPredecessor = false;
							if (options.startByLog) {
								const keyStart = options.keyStartByLog?.get(log.name);
								if (options.startByLog.has(log.name)) {
									expectedExactStart = options.startByLog.get(log.name)!;
									queryOptions = {
										...options,
										start: expectedExactStart,
										exclusiveStart: options.resumeAfterExactStart ? false : options.exclusiveStart,
									};
								} else if (keyStart !== undefined) {
									queryOptions = { ...options, start: keyStart, exactStart: false, exclusiveStart: true };
									needsPredecessor = true;
								} else {
									queryOptions = { ...options, start: 0, exactStart: false, exclusiveStart: false };
								}
							} else if (latestUpdates >= 0) {
								// if this is not the first update, that means that this is a brand new log and if start wasn't specified
								// that means we are taking all future requests, so we need to start at zero so we don't introduce a race
								// condition of potentially missing an initial update
								queryOptions = { ...options, start: options.start ?? 0 };
							} else needsPredecessor = true;
							if (options.until) {
								queryOptions = { ...queryOptions, until: options.until.sourceOf(log) } as any;
							}
							const iterator = trackCorruptFrames(log, queryOptions);
							if (positionsTracked) {
								const exact = expectedExactStart !== undefined && options.exactStart === true;
								iterator.completedKey = exact ? expectedExactStart : 0;
								iterator.needsPredecessor = needsPredecessor || (!exact && expectedExactStart > 0);
							}
							iterators.push(iterator);
							expectedExactStarts.push(expectedExactStart);
						}
					}
					latestUpdates = this.updates;
					if (logs.length > latestLogs.length) {
						for (let i = 0; i < logs.length; i++) {
							let log = logs[i];
							if (!latestLogs.includes(log)) {
								logs.splice(i, 1);
								iterators.splice(i, 1);
								nextEntries?.splice(i, 1);
								observedExactStarts.delete(log.name);
								expectedExactStarts.splice(i--, 1);
							}
						}
					}
				}
			};
			const startKey = options.onlyStartKey && options.exactStart ? options.start : undefined;
			const closeSources =
				startKey === undefined
					? undefined
					: () => {
							for (const iterator of iterators) iterator.close();
							return { done: true as const, value: undefined };
						};
			const readSource = peekAhead ? safePeek : safeNext;
			const read =
				startKey === undefined
					? readSource
					: (iterator: TrackedIterator, log: TransactionLog): LogResult => {
							const result = readSource(iterator, log);
							if (result.done || result.value.timestamp === startKey) return result;
							iterator.close();
							return { done: true, value: undefined };
						};
			let trackLastEntry = attributeCorruption || bounded || positionsTracked;
			/**
			 * Reads the exact-start transaction to its end, so the log continues after it. A read short of the range's
			 * bound returns as it is and the next pull continues where this one stopped.
			 */
			const resumeAfterStart = (i: number, expected: number): LogResult => {
				const log = logs[i];
				const iterator = iterators[i];
				const fail = (failure: ExactStartFailure): LogResult => {
					iterator.exactPhase = 3;
					exactStartFailures.set(log.name, failure);
					if (!options.exactStartFallback) return { value: undefined, done: true };
					const fallback = options.exactStartFallback(log.name, failure, expected);
					iterator.close();
					if (fallback === undefined) {
						failedIterators.add(iterator);
						return { value: undefined, done: true };
					}
					let queryOptions: any = { ...options, start: fallback, exactStart: false, exclusiveStart: true };
					if (options.until) queryOptions = { ...queryOptions, until: options.until.sourceOf(log) };
					const replacement = trackCorruptFrames(log, queryOptions);
					replacement.exactPhase = 3;
					if (positionsTracked) {
						replacement.completedKey = 0;
						replacement.needsPredecessor = fallback > 0;
					}
					iterators[i] = replacement;
					return read(replacement, log);
				};
				for (;;) {
					const result = safeNext(iterator, log);
					if (result.unreached) return result;
					const inStart = !result.done && result.value.timestamp === expected;
					if (iterator.exactPhase === 2) {
						iterator.exactPhase = 3;
						return inStart && !options.resumeAfterDuplicateStart ? fail('duplicate') : result;
					}
					if (!inStart) return fail(iterator.exactPhase === 1 ? 'incomplete' : 'missing');
					iterator.exactPhase = result.value.endTxn ? 2 : 1;
				}
			};
			const pull = (i: number) => {
				const iterator = iterators[i];
				const expected = expectedExactStarts[i];
				if (expected !== undefined && options.resumeAfterExactStart && iterator.exactPhase !== 3)
					return resumeAfterStart(i, expected);
				const result = read(iterator, logs[i]);
				if (expected !== undefined && !options.resumeAfterExactStart && !observedExactStarts.has(logs[i].name)) {
					observedExactStarts.add(logs[i].name);
					if (result.done || result.value.timestamp !== expected) exactStartFailures.set(logs[i].name, 'missing');
				}
				return result;
			};
			// a position that cannot be found fails the log, so none is reported for it
			const predecessorKey = (log: TransactionLog, key: number) => {
				try {
					return this.predecessorKey(log, key);
				} catch (error) {
					failedLogs.add(log.name);
					harperLogger.error('Could not find a position in a transaction log', error, { log: log.name });
					return 0;
				}
			};
			/** Where a `peekAhead` range standing at the log's committed end is, as the key of a complete transaction. */
			const anchor = (iterator: TrackedIterator, log: TransactionLog) => {
				iterator.lastVersion = undefined;
				iterator.lastEndTxn = undefined;
				iterator.needsPredecessor = false;
				let pending = safePeek(iterator, log);
				if (pending.done) {
					const tail = this.tailKey(log);
					// nothing unreturned after the read: every entry it saw was returned, so the tail is behind this range
					pending = safePeek(iterator, log);
					if (pending.done) {
						iterator.completedKey = tail;
						return;
					}
				}
				iterator.completedKey = this.predecessorKey(log, pending.value.timestamp, true);
			};
			const updateIterators = () => {
				syncLogs();
				nextEntries = iterators.map((_iterator, i) => pull(i));
			};
			updateIterators();

			aggregateIterator = {
				next() {
					// We get up to two passes: the normal find-earliest pass, plus one retry that
					// forces nextEntries.length = 0 to re-poll every per-log iterator (each picks
					// up new entries when its log file has grown since the last `.next()` returned
					// done) and to let updateIterators pick up any new logs added since the last
					// call (e.g. a peer's log created by replication). Without the retry, a
					// `{ done: true }` slot in nextEntries carried over from a previous call
					// persists across a burst of commits that all coalesce into a single
					// notifyFromTransactionData wake-up — the find-earliest loop keeps skipping
					// the stale done slot, never re-polls the underlying iterator, and the entire
					// burst is silently dropped (no further 'committed' arrives to unstick us).
					// This was the fingerprint of the cloneNode topology bug where peer rows
					// landed in hdb_nodes via system-DB replication but subscribeToNodeUpdates
					// never received the events, so onNodeUpdate never opened replication
					// connections to those peers.
					for (let attempt = 0; attempt < 2; attempt++) {
						if (nextEntries.length === 0) {
							// on the first iteration and any time we finished all the iterators,
							// we re-retrieve all the next entries (in case we are resuming after
							// being done)
							updateIterators();
						} else if (excludeLogsChanged && !midTransaction) {
							// a re-admitted log joins at the next transaction boundary, without re-pulling the entries
							// already queued, so a log that never drains cannot starve it
							syncLogs();
							for (let i = nextEntries.length; i < logs.length; i++) nextEntries.push(pull(i));
						}
						let earliest: TransactionEntry;
						let earliestIndex = -1;
						for (let i = 0; i < nextEntries.length; i++) {
							let result: LogResult = nextEntries[i];
							if (result.done) {
								if (!bounded || result.unreached === undefined) continue;
								// nothing is returned past a log that has not reached its bound, so the merge order holds
								result = nextEntries[i] = pull(i);
								if (result.unreached) throw result.unreached;
								if (result.done) continue;
							}
							// find the earliest one that is not done
							const next = result.value;
							if (!earliest || earliest.timestamp > next.timestamp) {
								earliest = next;
								earliestIndex = i;
							}
						}
						if (earliestIndex >= 0) {
							if (options.includeLogName) (earliest as NamedTransactionEntry).logName = logs[earliestIndex].name;
							if (trackLastEntry) {
								const iterator = iterators[earliestIndex];
								if (positionsTracked) {
									if (iterator.needsPredecessor) {
										iterator.needsPredecessor = false;
										iterator.completedKey = predecessorKey(logs[earliestIndex], earliest.timestamp);
									} else if (iterator.lastEndTxn === true) iterator.completedKey = iterator.lastVersion;
									lastReturned = iterator;
								}
								// before the refill, which is where a break surfaces and needs this entry's version
								iterator.lastVersion = earliest.timestamp;
								iterator.lastEndTxn = earliest.endTxn;
							}
							if (peekAhead) {
								// consumed only once returned, so the log's iterator stands at the first entry not returned
								iterators[earliestIndex].next();
							}
							nextEntries[earliestIndex] = read(iterators[earliestIndex], logs[earliestIndex]);
							midTransaction = !earliest.endTxn;
							return {
								value: onlyKeys ? earliest.timestamp : earliest,
								done: false,
							};
						}
						if (closeSources) return closeSources();
						// All current entries are done; force the retry pass to re-poll
						nextEntries.length = 0;
					}
					return { value: undefined, done: true };
				},
				addLog(logName: string) {
					let index = options.excludeLogs?.indexOf(logName);
					if (index >= 0) options.excludeLogs.splice(index, 1);
					// even when the caller already removed it from excludeLogs: the store's log list did not change
					excludeLogsChanged = true;
				},
				removeLog: (logName: string) => {
					const log = this.logByName.get(logName);
					if (!log) return; // not found

					const index = logs.findIndex((l) => l === log);
					if (index >= 0) {
						logs.splice(index, 1);
						iterators.splice(index, 1);
						expectedExactStarts.splice(index, 1);
						nextEntries.splice(index, 1);
						observedExactStarts.delete(logName);
						options.excludeLogs.push(logName);
					}
				},
				sourceOf: (log: TransactionLog) => {
					syncLogs();
					return iterators[logs.indexOf(log)]?.source;
				},
				openTransactionFloor() {
					let floor: number | undefined;
					for (const iterator of iterators) {
						if (iterator.lastEndTxn === false && !(floor <= iterator.lastVersion)) floor = iterator.lastVersion;
					}
					return floor;
				},
				// a peeked entry stays unread, so this leaves every log's position, and any range read `until` it, in place
				hasUnreturnedEntry: () => {
					syncLogs();
					return iterators.some((iterator, i) => !safePeek(iterator, logs[i]).done);
				},
				trackPositions: (enable: boolean) => {
					if (enable === positionsTracked) return;
					if (enable) {
						syncLogs();
						for (let i = 0; i < iterators.length; i++) anchor(iterators[i], logs[i]);
					}
					positionsTracked = enable;
					trackLastEntry = attributeCorruption || bounded || enable;
					lastReturned = undefined;
				},
				logPositions: () => {
					// a log this range has not opened yet is read from its start
					syncLogs();
					const positions = new Map<string, number>();
					for (let i = 0; i < iterators.length; i++) {
						const iterator = iterators[i];
						positions.set(
							logs[i].name,
							(iterator.lastEndTxn === true ? iterator.lastVersion : iterator.completedKey) ?? 0
						);
					}
					return positions;
				},
				lastLogName: () => lastReturned?.logName,
				lastKeyBefore: () => lastReturned?.completedKey,
			};
			if (closeSources) aggregateIterator.return = closeSources;
			iterable.iterate = () => aggregateIterator;
		}
		const mappedAggregateIterable = iterable.map(({ timestamp, data, endTxn, logName }: NamedTransactionEntry) => {
			// A break surfaces on the pull after this entry, so recording it here is in time to attribute
			// that break to this entry's transaction. The aggregate branch records its own, per source
			// log, because there this callback cannot tell which log an entry came from.
			if (attributeCorruption && singleLogIterator) {
				singleLogIterator.lastVersion = timestamp;
				singleLogIterator.lastEndTxn = endTxn;
			}
			// Per-entry try/catch: a corrupt rocks prelude (first 4-16 bytes) would otherwise
			// throw a raw `RangeError: Offset is outside the bounds of the DataView` out
			// through `iterable.map`, escape the for-of consumer, and land as an
			// uncaughtException on a later tick — stalling outgoing replication at the
			// failing offset on every catch-up attempt. On error, yield a sentinel record
			// with the timestamp preserved so iteration advances past the bad entry;
			// downstream consumers already skip records with no `tableId`/`type`.
			try {
				const decoder = new Decoder(data.buffer, data.byteOffset, data.byteLength);
				(data as any).dataView = decoder;
				// This represents the data that shouldn't be transferred for replication
				let structureVersion = decoder.getUint32(0);
				let position = 4;
				let previousResidencyId: number;
				let previousVersion: number;
				if (structureVersion & HAS_PREVIOUS_RESIDENCY_ID) {
					previousResidencyId = decoder.getUint32(position);
					position += 4;
				}
				if (structureVersion & HAS_PREVIOUS_VERSION) {
					// does previous residency id and version actually require separate flags?
					previousVersion = decoder.getFloat64(position);
					position += 8;
				}
				const auditRecord = readAuditEntry(data, position, undefined);
				if (options.includeLogName) auditRecord.logName = logName;
				// mapped per pull, so the iterator's position is still the end of this entry
				if (includeLogPosition) auditRecord.logPosition = singleLogIterator?.source.position;
				auditRecord.txnLogKey = timestamp;
				auditRecord.endTxn = endTxn;
				auditRecord.previousResidencyId = previousResidencyId;
				auditRecord.previousVersion = previousVersion;
				auditRecord.structureVersion = structureVersion & 0x00ffffff;
				return auditRecord;
			} catch (error) {
				harperLogger.error('Failed to decode rocks transaction log entry; skipping', error, {
					timestamp,
					byteLength: data?.byteLength,
				});
				return {
					// the log key is all this entry still yields; its record version is undecodable
					version: timestamp,
					txnLogKey: timestamp,
					logName: options.includeLogName ? logName : undefined,
					endTxn,
					type: undefined,
					tableId: undefined,
					recordId: undefined,
					getValue: () => undefined,
					getBinaryValue: () => undefined,
					getBinaryRecordId: () => undefined,
				} as unknown as AuditRecord;
			}
		});
		// Add methods to the mapped iterable if we have an aggregate iterator
		if (aggregateIterator?.addLog) {
			mappedAggregateIterable.addLog = aggregateIterator.addLog;
			mappedAggregateIterable.removeLog = aggregateIterator.removeLog;
			mappedAggregateIterable.sourceOf = aggregateIterator.sourceOf;
			mappedAggregateIterable.openTransactionFloor = aggregateIterator.openTransactionFloor;
			mappedAggregateIterable.hasUnreturnedEntry = aggregateIterator.hasUnreturnedEntry;
			mappedAggregateIterable.trackPositions = aggregateIterator.trackPositions;
			mappedAggregateIterable.logPositions = aggregateIterator.logPositions;
			mappedAggregateIterable.lastLogName = aggregateIterator.lastLogName;
			mappedAggregateIterable.lastKeyBefore = aggregateIterator.lastKeyBefore;
		}
		mappedAggregateIterable.corruptFrameStop = corruptFrameStop;
		mappedAggregateIterable.failedLogs = failedLogs;
		mappedAggregateIterable.exactStartFailures = exactStartFailures;
		return mappedAggregateIterable as TransactionLogIterable;
	}
	/**
	 * The key of the first committed entry at or above `start`, in the log's physical order: the entry at which the
	 * log's running maximum reaches `start`. Every entry before it has a lower key.
	 */
	firstKeyFrom(log: TransactionLog, start: number): number | undefined {
		const iterator = log.query({ start });
		try {
			const result = iterator.next();
			return result.done ? undefined : result.value.timestamp;
		} finally {
			iterator.close();
		}
	}

	/** Whether the named log, one this store already holds, has a committed transaction keyed `key`. */
	holdsTransaction(logName: string, key: number): boolean {
		const log = this.logByName.get(logName);
		if (!log || !(key > 0)) return false;
		const iterator = log.query({ start: key, exactStart: true });
		try {
			const result = iterator.next();
			return !result.done && result.value.timestamp === key;
		} finally {
			iterator.close();
		}
	}

	/** The highest key among the log's committed entries, found on its running-maximum index. */
	highestKey(log: TransactionLog): number | undefined {
		const now = Date.now();
		// recent first: a start of 0 maps the log's oldest file
		let low =
			this.firstKeyFrom(log, now - 1_000) ?? this.firstKeyFrom(log, now - 3_600_000) ?? this.firstKeyFrom(log, 0);
		if (low === undefined) return;
		// `low` is a key the log holds and it holds none at or above `high`: gallop until a probe is empty, then bisect
		let high: number | undefined;
		let step = 1;
		for (let probes = 0; probes < 256; probes++) {
			let target = high === undefined ? low + step : low + (high - low) / 2;
			if (!(target > low)) target = positionAfter(low);
			if (high !== undefined && !(target < high)) break;
			step *= 4;
			const found = this.firstKeyFrom(log, target);
			if (found === undefined) high = target;
			else low = found;
		}
		return low;
	}

	/**
	 * The key of the last complete transaction at the log's committed end, which an exact-start read resumes after
	 * to read only what is appended from now on; 0 for a log with no committed entry. Throws when more entries
	 * follow the highest key than a scan may read.
	 */
	tailKey(log: TransactionLog): number {
		const highest = this.highestKey(log);
		if (highest === undefined) return 0;
		let tail: number | undefined;
		let scanned = 0;
		// entries committed after the highest key have lower keys, and an exact start reads them all
		for (const entry of log.query({ start: highest, exactStart: true })) {
			if (entry.endTxn) tail = entry.timestamp;
			if (++scanned > POSITION_SCAN_LIMIT) throw new PositionScanLimitError(log);
		}
		return tail ?? this.predecessorKey(log, highest, true);
	}

	/**
	 * The key of the last complete transaction before the first entry keyed `key`, in the log's physical order; 0
	 * when that entry is the log's first. A scan that runs past its limit settles for the last one it reached, which
	 * is still before the entry, or throws when the position must be `exact`: a reader that starts at an earlier one
	 * is handed entries from before the position was asked for.
	 */
	predecessorKey(log: TransactionLog, key: number, exact = false): number {
		// the first entry at or above the key is at or before the entry; with another key it is strictly before it
		let from = this.firstKeyFrom(log, key);
		if (from === undefined || from === key) {
			// the entry raised the running maximum, so the highest key below it is the last such entry before it
			from = undefined;
			for (let step = 1, probes = 0; probes < 256 && from === undefined; step *= 4, probes++) {
				const start = key - step;
				const found = this.firstKeyFrom(log, start > 0 ? start : 0);
				if (found !== undefined && found < key) from = found;
				else if (!(start > 0)) return 0;
			}
			if (from === undefined) return 0;
			let high = key;
			for (let probes = 0; probes < 256; probes++) {
				let target = from + (high - from) / 2;
				if (!(target > from)) target = positionAfter(from);
				if (!(target < high)) break;
				const found = this.firstKeyFrom(log, target);
				if (found !== undefined && found < key) from = found;
				else high = target;
			}
		}
		let before = 0;
		let scanned = 0;
		for (const entry of log.query({ start: from, exactStart: true })) {
			if (entry.timestamp === key) break;
			if (++scanned > POSITION_SCAN_LIMIT) {
				if (exact) throw new PositionScanLimitError(log);
				break;
			}
			if (entry.endTxn) before = entry.timestamp;
		}
		return before;
	}

	getKeys(_options?: any) {
		return []; // TODO: implement this
		// options.onlyKeys = true;
		// return this.getRange(options);
	}
	getStats() {
		let totalSize = 0;
		const logs = [];
		for (const log of this.loadLogs()) {
			if (!log) continue;
			const size = log.getLogFileSize();
			totalSize += size;
			logs.push({ name: log.name, size });
		}
		return {
			logs,
			totalSize,
		};
	}

	getUserSharedBuffer(key: string | symbol, defaultBuffer: ArrayBuffer, options?: { callback?: () => void }) {
		return this.rootStore.getUserSharedBuffer(key, defaultBuffer, options);
	}
	on(eventName: string, listener: any): any {
		if (eventName === 'aftercommit') {
			return super.on('aftercommit', listener);
		} else {
			return this.rootStore.on(eventName, listener);
		}
	}
	tryLock(key: any, onUnlocked?: () => void): boolean {
		return this.rootStore.tryLock(key, onUnlocked);
	}
	unlock(key: any): void {
		this.rootStore.unlock(key);
	}
	get path() {
		return this.rootStore.path;
	}

	/** Removes nothing: a transaction log loses entries only as whole files (`purgeLogs`). */
	async remove() {}
}

function sameRecordBytes(entry: any, recordBytes: Buffer): boolean {
	const stored = entry.getBinaryRecordId?.();
	return stored !== undefined && Buffer.compare(stored, recordBytes) === 0;
}
