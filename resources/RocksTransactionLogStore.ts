import {
	TransactionLog,
	TransactionLogGapError,
	TransactionLogUntilUnreachedError,
	RocksDatabase,
	type TransactionEntry,
	type TransactionLogIterator as LogQueryIterator,
} from '@harperfast/rocksdb-js';
import { isReservedForLocalAppend } from './originClosedFloor.ts';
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
import { LOG_START, type LogPosition } from './subscriptionCheckpoint.ts';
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
	logPositions(): Map<string, LogPosition | undefined>;
	lastLogName(): string | undefined;
	lastPositionBefore(): LogPosition | undefined;
	lastPlaceBefore(): RawPosition | undefined;
	lastTransactionEnd(): RawPosition | undefined;
	close(): void;
};
/** A place in a log as rocksdb-js reports and reads it: unchecked, so only one a read of this process returned is read from. */
type RawPosition = { sequence: number; offset: number };
/** A log that stopped short of the range it reads `until`: not done, and not failed. */
type LogResult = IteratorResult<TransactionEntry> & { unreached?: TransactionLogUntilUnreachedError };

type TrackedIterator = IterableIterator<TransactionEntry> & {
	lastVersion?: number;
	lastEndTxn?: boolean;
	/** Returns every entry from where it started, so each transaction starts where the one returned before it ended. */
	unfiltered?: boolean;
	/** With positions tracked, on an unfiltered log: just after the last transaction returned whole, or where it started. */
	end?: RawPosition;
	/** With positions tracked: the last transaction returned whole, as a position; undefined when it is not known. */
	completed?: LogPosition;
	/** `completed` has not been looked for yet (`positionBefore`). */
	unmarked?: boolean;
	/** With positions tracked: `completed` and `end` as they were before the transaction of the entry returned last. */
	before?: LogPosition;
	placeBefore?: RawPosition;
	/** With positions tracked: the next entry starts a transaction. */
	boundary?: boolean;
	/** `completed` was found by this range, not passed in: a saved position can name its transaction another way. */
	trusted?: boolean;
	/** Read from a saved position whose segment turned out to be purged. */
	gap?: boolean;
	/** The log's name, read once: on the log itself it is a native accessor. */
	logName?: string;
	peek(): IteratorResult<TransactionEntry>;
	close(): void;
	/** The log's own iterator, the only thing rocksdb-js accepts as another reader's `until`. */
	source: IterableIterator<TransactionEntry> & { readonly position: RawPosition };
};
type NamedTransactionEntry = TransactionEntry & { logName?: string };
export type ExactStartFailure = 'missing' | 'incomplete' | 'duplicate';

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
	 * On a range over every log: start or stop tracking each log's read position. A log starts at where its iterator
	 * stands, which on a `peekAhead` range is just after the last entry it returned.
	 */
	trackPositions?(enable: boolean): void;
	/**
	 * With positions tracked: by log name, the position just after the last transaction this range returned whole
	 * from the log, or where its read of the log started. A read from it returns what the range has yet to return.
	 * Undefined for a log read by key, where the transaction before that place is not known.
	 */
	logPositions?(): Map<string, LogPosition | undefined>;
	/** With positions tracked: the log the entry returned last came from. */
	lastLogName?(): string | undefined;
	/** With positions tracked: that log's position just before the transaction of the entry returned last. */
	lastPositionBefore?(): LogPosition | undefined;
	/**
	 * With positions tracked: the same place as rocksdb-js reports it, which is one place for every read of the log,
	 * so it orders exactly against what `positionAfter` returns.
	 */
	lastPlaceBefore?(): RawPosition | undefined;
	/** With positions tracked, at a transaction's last entry: where that transaction ends in the log, as read. */
	lastTransactionEnd?(): RawPosition | undefined;
	/** On a range over every log: closes the reader of each log, for a range that is not read to its end. */
	close?(): void;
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
	/** By log name: the furthest place a read on this thread has stood at, with the transaction before it. */
	knownPositions: Map<string, { end: RawPosition; position: LogPosition; next: RawPosition }> = new Map();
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
		/**
		 * Read each log it names from that position, in the order the log was appended, whatever the keys; a log it
		 * does not name is read from its start. Only on a range over every log, and not with `start` or `startByLog`.
		 * Each position is checked first (`positionAfter`).
		 */
		startPositions?: Map<string, LogPosition | undefined>;
		/**
		 * With `startPositions`: called for a log named with no position, or with one the log no longer holds the
		 * transaction of. A number reads that log by key from it, exclusive; undefined ends the log.
		 */
		positionFallback?: (logName: string) => number | undefined;
		/** With `startPositions`: a log it does not name is not read, instead of read from its start. */
		onlyNamedLogs?: boolean;
		/** Track each log's read position from the start (`logPositions`, `lastPositionBefore`); only on a range over every log. */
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
			if (iterator.gap === false && error instanceof TransactionLogGapError) {
				iterator.gap = true;
				return { value: undefined, done: true };
			}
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
			iterator.source = source as unknown as TrackedIterator['source'];
			iterator.logName = log.name;
			// Set here, once, rather than left for the per-entry write sites below to add these fields
			// on their first call: every TrackedIterator then reaches its final shape before any entry
			// is consumed, so the hot per-entry writes hit an already-stable shape instead of each
			// triggering its own transition on that iterator's first entry.
			iterator.lastVersion = undefined;
			iterator.lastEndTxn = undefined;
			iterator.unfiltered = undefined;
			iterator.end = undefined;
			iterator.completed = undefined;
			iterator.unmarked = undefined;
			iterator.before = undefined;
			iterator.placeBefore = undefined;
			iterator.boundary = undefined;
			iterator.trusted = undefined;
			iterator.gap = undefined;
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
			let positionsTracked = options.trackPositions === true;
			let lastReturned: TrackedIterator | undefined;
			const expectedExactStarts: Array<number | undefined> = [];
			const observedExactStarts = new Set<string>();
			const syncLogs = () => {
				if (latestUpdates !== this.updates || excludeLogsChanged) {
					excludeLogsChanged = false;
					// named logs come from the name map: the id array holds one log per id, and `local` can take a named log's slot
					let candidates = this.nodeLogs || this.loadLogs();
					if (options.onlyNamedLogs)
						candidates = Array.from(options.startPositions!.keys(), (name) => this.logByName.get(name)).filter(Boolean);
					const latestLogs = candidates.filter((log) => !options.excludeLogs?.includes(log.name));
					for (let log of latestLogs) {
						if (!logs.includes(log)) {
							logs.push(log);
							let queryOptions = options;
							let expectedExactStart: number | undefined;
							const savedPosition = options.startPositions?.get(log.name);
							const startPosition = savedPosition?.sequence ? this.positionAfter(log, savedPosition) : undefined;
							if (startPosition) queryOptions = { ...options, startPosition } as any;
							else if (options.startPositions) queryOptions = { ...options, start: 0 };
							else if (options.startByLog) {
								if (options.startByLog.has(log.name)) {
									expectedExactStart = options.startByLog.get(log.name)!;
									queryOptions = {
										...options,
										start: expectedExactStart,
										exclusiveStart: options.resumeAfterExactStart ? false : options.exclusiveStart,
									};
								} else {
									queryOptions = { ...options, start: 0, exactStart: false, exclusiveStart: false };
								}
							} else if (latestUpdates >= 0) {
								// if this is not the first update, that means that this is a brand new log and if start wasn't specified
								// that means we are taking all future requests, so we need to start at zero so we don't introduce a race
								// condition of potentially missing an initial update
								queryOptions = { ...options, start: options.start ?? 0 };
							}
							if (options.until) {
								queryOptions = { ...queryOptions, until: options.until.sourceOf(log) } as any;
							}
							let iterator: TrackedIterator | undefined;
							if (startPosition) {
								try {
									iterator = trackCorruptFrames(log, queryOptions);
									if (options.positionFallback) iterator.gap = false;
									iterator.unfiltered = true;
									if (positionsTracked) trackFrom(iterator, savedPosition, false);
								} catch (error) {
									// a position the log refuses outright is no more usable than one in a purged file
									harperLogger.warn('Could not read a transaction log from a saved position', error, { log: log.name });
									iterator?.close();
									iterator = undefined;
								}
							}
							try {
								// named with no position, or with one the log does not hold or would not open at
								if (!iterator && (savedPosition?.sequence || (!savedPosition && options.startPositions?.has(log.name))))
									iterator = openFallback(log);
								if (!iterator) {
									iterator = trackCorruptFrames(log, queryOptions);
									iterator.unfiltered = readsEveryEntry(queryOptions);
									// read from the log's first entry, there is no transaction before where it starts
									if (positionsTracked)
										trackFrom(iterator, iterator.unfiltered && queryOptions.start === 0 ? LOG_START : undefined);
								}
							} catch (error) {
								// unlisted again, so the next sync opens it, and the caller sees the failure
								iterator?.close();
								logs.pop();
								throw error;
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
			/** Tracks a log's position from where its iterator stands; `completed` is the transaction before that, when known. */
			const trackFrom = (iterator: TrackedIterator, completed?: LogPosition, trusted = true) => {
				// a log read by key skips entries without moving, so where a returned transaction starts is not known
				iterator.end = iterator.unfiltered ? iterator.source.position : undefined;
				iterator.completed = completed;
				iterator.unmarked = completed === undefined && iterator.end !== undefined;
				iterator.boundary = completed !== undefined;
				iterator.trusted = trusted;
				iterator.before = iterator.placeBefore = undefined;
			};
			/**
			 * A transaction is never split across files, and one that is not the first of its file is named from where the
			 * transaction before it ended; the first is named from the start of its file, as `transactionBefore` names it.
			 * `after` is a place inside or just after the transaction.
			 */
			const nameInFile = (i: number, after: RawPosition) => {
				const iterator = iterators[i];
				const place = iterator.end;
				if (!place || after.sequence <= place.sequence) return;
				const fileStart = startOfFile(i, after.sequence);
				iterator.end = fileStart;
				if (iterator.placeBefore === place) iterator.placeBefore = fileStart;
			};
			/** Undefined when it can not be found: the log has moved past this entry, so the range names it nothing. */
			const startOfFile = (i: number, sequence: number): RawPosition | undefined => {
				try {
					return this.fileStart(logs[i], sequence);
				} catch (error) {
					harperLogger.warn('Could not find where a transaction log file starts; its positions stop', error, {
						log: logs[i].name,
					});
				}
			};
			/** With the entry that starts a transaction of more than one entry, once the log has returned it. */
			const startTransaction = (i: number) => {
				if (!iterators[i].boundary) return;
				iterators[i].boundary = false;
				nameInFile(i, iterators[i].source.position);
			};
			/** The transaction just returned whole becomes the log's position: it starts where the one before it ended. */
			const passTransaction = (i: number, timestamp: number) => {
				const iterator = iterators[i];
				if (!iterator.end) return;
				// read once per transaction; rocksdb-js returns a new object each time, which the next transaction completes
				const after = iterator.source.position;
				if (iterator.boundary) nameInFile(i, after);
				const completed = iterator.end as LogPosition | undefined;
				if (!completed) return;
				iterator.end = after;
				iterator.boundary = true;
				iterator.trusted = true;
				completed.timestamp = timestamp;
				iterator.completed = completed;
			};
			const findCompleted = (i: number) => {
				const iterator = iterators[i];
				iterator.unmarked = false;
				iterator.trusted = true;
				const here = iterator.end!;
				const before = this.transactionBefore(logs[i], here);
				iterator.completed = before?.position;
				if (!before) {
					// no place every reader would name the next transaction from: give it none rather than another
					iterator.end = undefined;
					return;
				}
				// tracking can start inside a transaction or past an aborted one: the next transaction is named as every other
				// read of the log names it, and one in the file tracking started in is in that file
				iterator.end =
					before.end.sequence < here.sequence
						? startOfFile(i, here.sequence)
						: { sequence: before.end.sequence, offset: before.end.offset };
				iterator.boundary = !before.partial;
			};
			/** Leaves each log's position for a later range to find its own from (`positionBefore`). */
			const rememberPositions = () => {
				for (const { end, completed, logName, trusted } of iterators)
					if (end && completed && trusted) this.notePosition(logName!, end, completed);
			};
			/** Reads by key a log that cannot be read from a saved position. */
			const openFallback = (log: TransactionLog): TrackedIterator => {
				const fallback = options.positionFallback?.(log.name);
				let queryOptions: any = { ...options, start: fallback ?? 0, exclusiveStart: true };
				if (options.until) queryOptions = { ...queryOptions, until: options.until.sourceOf(log) };
				const iterator = trackCorruptFrames(log, queryOptions);
				if (fallback === undefined) {
					iterator.close();
					failedIterators.add(iterator);
					if (!options.positionFallback) failedLogs.add(log.name);
				}
				return iterator;
			};
			const readPastGap = (i: number): LogResult => {
				iterators[i].close();
				iterators[i] = openFallback(logs[i]);
				return read(iterators[i], logs[i]);
			};
			const pull = (i: number) => {
				const iterator = iterators[i];
				let result = read(iterator, logs[i]);
				// a purged start is reported by the log's first read, which is always one of these
				if (iterator.gap) result = readPastGap(i);
				else if (iterator.gap === false && !result.done) iterator.gap = undefined;
				const expected = expectedExactStarts[i];
				if (expected !== undefined && !observedExactStarts.has(logs[i].name)) {
					observedExactStarts.add(logs[i].name);
					if (options.resumeAfterExactStart) return resumePastExactStart(result, iterator, logs[i], expected);
					if (result.done || result.value.timestamp !== expected) exactStartFailures.set(logs[i].name, 'missing');
				}
				return result;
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
									lastReturned = iterator;
									if (iterator.unmarked) findCompleted(earliestIndex);
									// a new timestamp inside an open transaction: that one lost its end, and what follows has no known place
									if (
										!iterator.boundary &&
										iterator.lastEndTxn === false &&
										earliest.timestamp !== iterator.lastVersion
									)
										iterator.end = undefined;
									iterator.before = iterator.completed;
									iterator.placeBefore = iterator.end;
									if (!peekAhead) {
										// this entry is the last one pulled from its log
										if (earliest.endTxn) passTransaction(earliestIndex, earliest.timestamp);
										else startTransaction(earliestIndex);
									}
								}
								// before the refill, which is where a break surfaces and needs this entry's version
								iterator.lastVersion = earliest.timestamp;
								iterator.lastEndTxn = earliest.endTxn;
							}
							if (peekAhead) {
								// consumed only once returned, so the log's iterator stands at the first entry not returned
								iterators[earliestIndex].next();
								if (positionsTracked) {
									if (earliest.endTxn) passTransaction(earliestIndex, earliest.timestamp);
									else startTransaction(earliestIndex);
								}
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
					if (positionsTracked) rememberPositions();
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
						for (const iterator of iterators) trackFrom(iterator);
					}
					positionsTracked = enable;
					trackLastEntry = attributeCorruption || bounded || enable;
					lastReturned = undefined;
				},
				logPositions: () => {
					// a log this range has not opened yet is read from its start
					syncLogs();
					const positions = new Map<string, LogPosition | undefined>();
					for (let i = 0; i < iterators.length; i++) {
						if (iterators[i].unmarked) findCompleted(i);
						positions.set(iterators[i].logName!, iterators[i].completed);
					}
					rememberPositions();
					return positions;
				},
				close: () => {
					for (const iterator of iterators) iterator.close();
				},
				lastLogName: () => lastReturned?.logName,
				lastPositionBefore: () => lastReturned?.before,
				lastPlaceBefore: () => lastReturned?.placeBefore,
				lastTransactionEnd: () => lastReturned?.end,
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
			mappedAggregateIterable.lastPositionBefore = aggregateIterator.lastPositionBefore;
			mappedAggregateIterable.lastPlaceBefore = aggregateIterator.lastPlaceBefore;
			mappedAggregateIterable.lastTransactionEnd = aggregateIterator.lastTransactionEnd;
			mappedAggregateIterable.close = aggregateIterator.close;
		}
		mappedAggregateIterable.corruptFrameStop = corruptFrameStop;
		mappedAggregateIterable.failedLogs = failedLogs;
		mappedAggregateIterable.exactStartFailures = exactStartFailures;
		return mappedAggregateIterable as TransactionLogIterable;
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

	/**
	 * Where a read resumes after the transaction `position` names: the place just after it, or undefined when the log
	 * does not hold, at that offset, a transaction with that timestamp. Nothing reads from a saved offset except
	 * through here.
	 */
	positionAfter(log: TransactionLog, position: LogPosition): RawPosition | undefined {
		let reader: TrackedIterator['source'] | undefined;
		try {
			reader = log.query({ startPosition: { sequence: position.sequence, offset: position.offset } } as any) as any;
			for (;;) {
				const { value: entry, done } = reader!.next();
				if (done || entry.timestamp !== position.timestamp) return;
				if (entry.endTxn) return reader!.position;
			}
		} catch (error) {
			// an offset outside the file, a purged file, or bytes that are no entry
			harperLogger.debug?.('A saved transaction log position could not be read', error, { log: log.name });
		} finally {
			(reader as any)?.close();
		}
	}

	/**
	 * The last transaction `log` returns before `end`, a place a read of it stands at. A log cannot be read backwards,
	 * so it is read forwards: from the furthest position known for it in the file `end` is in, else from the start of
	 * that file (16 MB by default), and on into the file before when that file holds no whole transaction before
	 * `end`. `LOG_START` when no retained file holds a transaction before `end`; undefined when none can be found.
	 */
	positionBefore(log: TransactionLog, end: RawPosition): LogPosition | undefined {
		return this.transactionBefore(log, end)?.position;
	}

	/**
	 * `positionBefore`, with the place every read names the next transaction from (`end`), and whether `end` is
	 * inside a transaction (`partial`). Before `LOG_START` the next transaction is named from the first retained place.
	 */
	transactionBefore(
		log: TransactionLog,
		end: RawPosition,
		stats?: any
	): { position: LogPosition; end: RawPosition; partial: boolean } | undefined {
		let known = this.knownPositions.get(log.name);
		// a transaction found before can have been purged since
		if (known?.position.sequence && this.filePurged(log, known.position.sequence, stats ?? log.getStats())) {
			this.knownPositions.delete(log.name);
			known = undefined;
		}
		const sameFile = known?.end.sequence === end.sequence && known.end.offset <= end.offset;
		if (sameFile && known!.end.offset === end.offset)
			return { position: known!.position, end: known!.next, partial: false };
		let found: LogPosition | undefined = sameFile ? known!.position : undefined;
		let foundEnd: RawPosition | undefined = sameFile ? known!.next : undefined;
		let partial = false;
		/** Reads on from `sequence`/`offset` up to `end`, naming the first transaction from `place`; returns where it started. */
		const readOn = (sequence: number, offset: number, place?: RawPosition): RawPosition => {
			const reader: TrackedIterator['source'] = log.query({ startPosition: { sequence, offset } } as any) as any;
			try {
				const from = reader.position;
				// nothing is read from `end` on: what follows can be a transaction of any size
				if (from.sequence === end.sequence && from.offset >= end.offset) return from;
				let start = place ?? from;
				// entries of a transaction not yet ended were read before `end`
				let begun = false;
				// the open transaction's timestamp, and where its last entry read ended
				let open: number | undefined;
				let openEnd: RawPosition | undefined;
				for (;;) {
					const { value: entry, done } = reader.next();
					if (done) {
						// the log ends inside a transaction that lost its end: what is appended next is named from after it
						if (sequence === end.sequence && begun && found) foundEnd = openEnd;
						break;
					}
					// a new timestamp inside an open transaction: that one lost its end, and this one starts where it stopped
					if (open !== undefined && entry.timestamp !== open) start = openEnd!;
					open = entry.endTxn ? undefined : entry.timestamp;
					if (!entry.endTxn) {
						const at = (openEnd = reader.position);
						// the read of the file before runs into the file `end` is in, at or past `end`
						if (sequence !== end.sequence && at.sequence !== sequence) break;
						if (at.sequence < end.sequence || (at.sequence === end.sequence && at.offset <= end.offset)) {
							begun = true;
							continue;
						}
						// `end` is inside this transaction, however many entries it has past it
						if (sequence === end.sequence && begun) partial = true;
						break;
					}
					const after = reader.position;
					if (after.sequence > end.sequence || (after.sequence === end.sequence && after.offset > end.offset)) {
						if (sequence === end.sequence && begun) partial = true;
						break;
					}
					begun = false;
					found = { sequence: start.sequence, offset: start.offset, timestamp: entry.timestamp };
					foundEnd = after;
					if (after.sequence === end.sequence && after.offset === end.offset) break;
					start = after;
				}
				return from;
			} finally {
				(reader as any).close();
			}
		};
		let firstPlace: RawPosition | undefined;
		try {
			const from = sameFile
				? readOn(
						end.sequence,
						known!.end.offset,
						known!.next.sequence === end.sequence ? known!.next : this.fileStart(log, end.sequence)
					)
				: readOn(end.sequence, 0);
			if (!found) {
				if (end.sequence === 1) return { position: LOG_START, end: from, partial };
				firstPlace = from;
				readOn(end.sequence - 1, 0);
			}
		} catch (error) {
			// the file before is purged, so nothing before `end` is retained
			if (firstPlace && error instanceof TransactionLogGapError)
				return { position: LOG_START, end: firstPlace, partial };
			harperLogger.debug?.('Could not find the transaction before a transaction log position', error, {
				log: log.name,
			});
			return;
		}
		if (!found) return;
		// a place between transactions is noted too, so a read that stands there again finds it without reading
		this.notePosition(log.name, partial ? foundEnd! : end, found, foundEnd);
		return { position: found, end: foundEnd!, partial };
	}

	/** Where a log file starts: where every read names the first transaction in that file from. */
	fileStart(log: TransactionLog, sequence: number): RawPosition {
		const reader = log.query({ startPosition: { sequence, offset: 0 } } as any) as any;
		try {
			const { offset } = reader.position;
			return { sequence, offset };
		} finally {
			reader.close();
		}
	}

	/**
	 * The committed head of `log`: the last transaction every reader on any thread can see, and a state read started
	 * after this call sees (rocksdb-js advances the committed position only once the commit is visible).
	 */
	committedHead(log: TransactionLog): LogPosition | undefined {
		const stats = log.getStats();
		const { lastCommittedPosition: head, fileCount, currentSequenceNumber } = stats;
		// retention removes every file of an idle log, and the next transaction goes to a new one
		if (!head || fileCount === 0) return currentSequenceNumber > 1 ? fileFrontier(currentSequenceNumber) : LOG_START;
		const position = this.transactionBefore(log, head, stats)?.position;
		// retention as it stands after the lookup, which a purge can have overtaken
		const now = log.getStats();
		if (
			// the head's own file removed while it was looked for
			(position === undefined && this.filePurged(log, head.sequence, now)) ||
			// nothing retained before the head, but transactions were: what follows is named from the file it is in
			(position === LOG_START && this.filePurged(log, 1, now)) ||
			(position?.sequence && this.filePurged(log, position.sequence, now))
		)
			return fileFrontier(now.fileCount === 0 ? now.currentSequenceNumber : now.oldestSequenceNumber);
		return position;
	}

	/**
	 * Whether retention removed file `sequence` of the log (files go in order, oldest first). A log with no file left
	 * was written to only if it moved past its first.
	 */
	filePurged(log: TransactionLog, sequence: number, stats = log.getStats()): boolean {
		const { oldestSequenceNumber, currentSequenceNumber } = stats;
		return oldestSequenceNumber === 0 ? currentSequenceNumber > sequence : oldestSequenceNumber > sequence;
	}

	/** `end` is a place between transactions that `position` is the last before; `next` is where the next is named from. */
	notePosition(logName: string, end: RawPosition, position: LogPosition, next: RawPosition = end) {
		const known = this.knownPositions.get(logName);
		if (known && (known.end.sequence - end.sequence || known.end.offset - end.offset) >= 0) return;
		this.knownPositions.set(logName, { end, position, next });
	}

	/** Removes nothing: a transaction log loses entries only as whole files (`purgeLogs`). */
	async remove() {}
}

/** Before the first transaction of file `sequence`: a position for a log none of whose transactions is retained. */
function fileFrontier(sequence: number): LogPosition {
	return { sequence, offset: 0, timestamp: 0 };
}

/** Whether a log query returns every committed entry from where it starts, so none is skipped between two it returns. */
function readsEveryEntry(queryOptions: any): boolean {
	return (
		!queryOptions.start &&
		queryOptions.end === undefined &&
		!queryOptions.exactStart &&
		!queryOptions.startFromLastFlushed &&
		!queryOptions.readUncommitted
	);
}

function sameRecordBytes(entry: any, recordBytes: Buffer): boolean {
	const stored = entry.getBinaryRecordId?.();
	return stored !== undefined && Buffer.compare(stored, recordBytes) === 0;
}
