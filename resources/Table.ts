import { databaseBaselineHoldReason, isReplicationApply, REPLICATION_APPLY } from './databaseLiveGuard.ts';
/**
 * This module provides the main table implementation of the Resource API, providing full access to Harper
 * tables through the interface defined by the Resource class. This module is responsible for handling these
 * table-level interactions, loading records, updating records, querying, and more.
 */

import { CONFIG_PARAMS, OPERATIONS_ENUM, MAX_SET_TIMEOUT_MS } from '../utility/hdbTerms.ts';
import type { Database, Transaction as LMDBReadTransaction } from 'lmdb';
import { Script } from 'node:vm';
import {
	compileResidencyPolicy,
	normalizeResidencyPolicy,
	sameResidencyPolicy,
	type ResidencyPolicy,
} from './residencyPolicy.ts';
import {
	residencyOwners,
	registerResidencyRoot,
	residencyIsLocal,
	capturedResidencyIsLocal,
	requireConnectedResidencyOwner,
	validateResidencyMapWrite,
	acquireResidencyMapFence,
	assertResidencyWriteRoute,
	RESIDENCY_MAP_TABLE,
	ResidencyPlacementError,
} from './residencyMaps.ts';
import { isDeepStrictEqual, types as utilTypes } from 'node:util';
import { SOURCE_SYMBOL } from 'structon';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { getIndexedValues, getNextMonotonicTime } from '../utility/lmdb/commonUtility.ts';
import { getThisNodeId, exportIdMapping, getNodeNameForId } from './nodeIdMapping.ts';
import sortBy from 'lodash/sortBy.js';
import { ExtendedIterable, SKIP } from '@harperfast/extended-iterable';
import type {
	ResourceInterface,
	SubscriptionRequest,
	Id,
	Context,
	Condition,
	Sort,
	SubSelect,
	RequestTargetOrId,
	Query,
	SourceContext,
} from './ResourceInterface.ts';
import type { User } from '../security/user.ts';
import type { AssertNoDrift, AssertTrue, ExactlyEqual, MemberDrift, ParitySentinel } from './typeParity.ts';
import type { IterableEventQueue } from './IterableEventQueue.ts';
import type { Contract, SchemaClass } from './defineResource.ts';
import lmdbProcessRows from '../dataLayer/harperBridge/lmdbBridge/lmdbUtility/lmdbProcessRows.ts';
import { implicitPrimaryKeyPermission } from '../security/permissionsTranslator.ts';
import {
	Resource,
	SEARCH_AUTHORIZATION,
	SEARCH_OPENING,
	WRITE_CONDITION,
	transformForSelect,
	nestedSelectTransform,
	defaultAllowReads,
	convertToComparableKeys,
	ownDataProperty,
	readSelectedProperty,
	defaultGetResource,
	registerPrimitiveIdGet,
	LoadingResource,
	NOT_HANDLED,
} from './Resource.ts';
import { settleBeforeDeadline, when, promiseNormalize } from '../utility/when.ts';
import { CHECKS_BUDGET, EventLoopBudget, observePending } from '../utility/eventLoopBudget.ts';
import { assertNestedQueryOptions, hasNestedQueryOptions } from './Resource.ts';
import {
	DatabaseTransaction,
	getReadTransactionGuard,
	ImmediateTransaction,
	priorStagedWrite,
	isJoinableScope,
	isReleasedTransaction,
	TRANSACTION_STATE,
	writeKeyId,
	closeWriteInstance,
	databaseCommitsSuspended,
	databaseLiveHoldReason,
	commitTrackedRocksTransaction,
	getDatabaseCommitDrainTimeoutMilliseconds,
	type WriteGeneration,
	type Transaction as DatabaseTransactionRecord,
	confirmingResidents,
	confirmingOwnerNames,
	currentCommitHook,
	heldByAncestorHook,
	instanceWriteInSyncCommitHook,
	commitHooksRunning,
	registerStoreTable,
	requestAbortedError,
	transactionOpenTooLongError,
} from './DatabaseTransaction.ts';
import { readOnlyModeError } from './readOnlyMode.ts';
import {
	freshLocalKey,
	raiseUnresumableThrough,
	releaseLocalKey,
	reserveLocalKey,
	reservedAroundCallerValue,
	reservedLocalKey,
	timestampBelow,
	unresumableThrough,
} from './originClosedFloor.ts';
import {
	acquireRecordKey,
	admissionFloor,
	admissionStamp,
	lockAttemptKey,
	lockNotHeldError,
	resolveLockOptions,
	type RecordLockHandle,
	type RecordLockOptions,
	type ResolvedRecordLockOptions,
} from './recordLock.ts';
import { getThisNodeName } from '../server/nodeName.ts';
import * as envMngr from '../utility/environment/environmentManager.ts';
import {
	addSubscription,
	broadcastRange,
	certifiedFloors,
	certifiedThrough,
	completedReplayThrough,
	isDispatching,
} from './transactionBroadcast.ts';
import { keyArrayToString } from './Resources.ts';
import {
	ORIGIN_ID,
	admitCheckpoint,
	bumpOriginStateEpoch,
	checkpointScope,
	encodeCheckpoint,
	positionBefore,
	readCopyHistoryStart,
	readOriginStateEpoch,
	resumeBoundary,
	validateCheckpoint,
	wholeByCopyCurrent,
	withReplacedGeneration,
	type CertifiedFloors,
	type MemberBoundary,
	type ResumePlan,
	type SubscriptionCheckpoint,
} from './subscriptionCheckpoint.ts';
import { databaseDropPrepared } from './databaseDropPreparation.ts';
import {
	DerivedIndexLagError,
	IndexRebuildingError,
	DatabaseClosingError,
	DatabaseShardingHeldError,
	DatabaseDrainTimeoutError,
	DatabaseGenerationChangedError,
	ResumeHistoryUnavailableError,
	handleHDBError,
	ClientError,
	ServerError,
	AccessViolation,
	ValidationError,
	UpdateAttributesLockTimeoutError,
	LockUnavailableError,
	appendErrorContext,
	type ValidationIssue,
} from '../utility/errors/hdbError.ts';
import * as signalling from '../utility/signalling.ts';
import { SchemaEventMsg } from '../server/threads/itc.ts';
import { isDedicatedPoolWorker } from '../server/threads/workerPools.ts';
import {
	databases,
	databaseResidencyBlockReason,
	table,
	dropColumnFamily,
	markDropInProgress,
	recordRetiredGeneration,
	promoteTombstoneToDropMarker,
	tableLifecycleTime,
	isDeadGeneration,
	recordTableDrop,
	replicateIsFalse,
	isNodeLocalTable,
	isClusterReplicatedTable,
	OMIT_LIFECYCLE_STAMPS_FOR_TEST,
	sweepDroppedTableBlobs,
	storeNameFor,
	storeNamesFor,
	liveStoreNamesFor,
	isReadOnlyMode,
	requestComputedIndexRepair,
	catalogCreatedTime,
	type StorageEngine,
} from './databases.ts';
import { notifyReplicatedApplyFailure } from './replicatedApplyFailure.ts';
import {
	searchByIndex,
	releaseRelatedLeases,
	findAttribute,
	estimateCondition,
	conditionDrivesIndex,
	scansInAttributeOrder,
	estimatedEntryCount,
	flattenKey,
	COERCIBLE_OPERATORS,
	executeConditions,
	resolveComparator,
	relationshipRestriction,
	isRelationshipGroup,
	compileConditions,
	fullTextComparatorMode,
	validateFullTextFuzzyOptions,
	validateFullTextScoringOptions,
	ALTERNATE_COMPARATOR_NAMES,
	keyPredicate,
	SCALAR_TYPES,
	SQL_VALUE,
} from './search.ts';
import { logger } from '../utility/logging/logger.ts';
import { isStaticResourceInstance } from './staticResourceDispatch.ts';
import {
	addToChanges,
	mergeUpdateChanges,
	applyOwnChanges,
	assignTrackedAccessors,
	collapseChanges,
	recordOwnBaseline,
	releaseOwnBaseline,
	updateAndFreeze,
	hasChanges,
	plainPayload,
	plainRoot,
	assignedFields,
	ASSERT_TRACKED_WRITABLE,
	GET_TRACKED_WRITE_GENERATION,
} from './tracked.ts';
import { transaction, contextStorage } from './transaction.ts';
import { MAXIMUM_KEY, writeKey, compareKeys, toBufferKey } from 'ordered-binary';
import {
	getWorkerIndex,
	applicationWorkerIndex,
	ownsStoreMaintenance,
	runsApplicationCodeSingletons,
	isDedicatedWorker,
	broadcast,
	onMessageByType,
} from '../server/threads/manageThreads.ts';
import {
	HAS_BLOBS,
	LOCAL_ONLY,
	ACTION_32_BIT,
	auditRetention,
	removeAuditEntry,
	getAuditFloor,
	raiseAuditFloor,
	boundedAuditPruneEnd,
	isLockControlType,
	isNonHistoryType,
	isAuditEntryWrite,
	getAuditResumeFloor,
	isResumablePosition,
	getDatabaseGeneration,
	auditHistoryAbortMarked,
	abortMarkedFrom,
	endsAfter,
	raiseAppliedMessageKey,
	type AuditRecord,
	revokeOwnLogWhole,
} from './auditStore.ts';
import { abortMarkersEnabled } from './transactionLogAbortMarkers.ts';
import {
	acquireFullTextClearFence,
	acquireFullTextRetirementFence,
	derivedIndexWriteRejection,
	hasDerivedIndexRegistration,
	waitForFullTextClear,
} from './derivedIndexRegistry.ts';
import {
	decodeLockControlPayload,
	receiveLockControlEntry,
	encodeLockControlPayload,
	getClusterLockTransport,
	isClusterLockRequired,
	setLockCoordinatorResolver,
	LockCoordinator,
	type LockControlEntry,
} from './recordLockCoordinator.ts';
import {
	assertDerivedFieldOwnership,
	buildEmbedBefore,
	combineWriteHooks,
	type WriteHook,
	createDefaultEmbedder,
	embedQueryTexts,
	type EmbedAttribute,
	type Embedder,
} from './models/embedHook.ts';
import {
	buildDecideBefore,
	createDefaultDecider,
	type DecideAttribute,
	type DecideConfig,
	type Decider,
} from './models/decideHook.ts';
import { autoCast, autoCastBooleanStrict } from '../utility/common_utils.ts';
import {
	recordUpdater,
	removeEntry,
	PENDING_LOCAL_TIME,
	VERSION_REUSED,
	FULL_WRITE_HEAD,
	RecordObject,
	type Entry,
	type StructureCounts,
	entryMap,
	storedFieldsOnly,
	decodeStrictly,
	setNextEncoding,
	clearNextEncoding,
	METADATA,
} from './RecordEncoder.ts';
import { actionRecorder, recordAction, recordActionBinary } from './analytics/write.ts';
import {
	commutativeOpsOf,
	hasCommutativeOp,
	OPERATION_TYPES,
	operations as crdtOperations,
	rebuildUpdateBefore,
	remainingAgainstRecord,
	readAuditFrame,
} from './crdt.ts';
import { CARRY_SCAN_LIMIT, HistoryMemo, HistoryReader, ReplayReader, detachAuditEntry } from './historyReader.ts';
import { appendHeader } from '../server/serverHelpers/Headers.ts';
import fs from 'node:fs';
import {
	Blob,
	createBlob,
	cleanupUnusedBlobs,
	collectRetainedFileIds,
	captureBlobReclamation,
	getFileId,
	deleteBlobsInObject,
	findBlobsInObject,
	startPreCommitBlobsForRecord,
} from './blob.ts';
import {
	onStorageReclamation,
	getStorageReclamationPriority,
	removeStorageReclamation,
	removeStorageReclamationHandler,
	getStorageSpaceStats,
	type StorageSpaceStats,
} from '../server/storageReclamation.ts';
import { RequestTarget } from './RequestTarget.ts';
import harperLogger, { inspectForLog } from '../utility/logging/harper_logger.ts';
import { throttle } from '../server/throttle.ts';
import {
	RocksDatabase,
	Transaction as RocksTransaction,
	TransactionLogUntilUnreachedError,
	constants as rocksConstants,
} from '@harperfast/rocksdb-js';
import { LMDBTransaction, ImmediateTransaction as ImmediateLMDBTransaction } from './LMDBTransaction.ts';
import {
	contentTypes,
	isScalarSelect,
	isTupleSelect,
	buildSelectColumns,
	recordAppliedSelect,
	type ColumnsList,
} from '../server/serverHelpers/contentTypes.ts';
import {
	type AttributeDeprecation,
	type JsonSchemaFragment,
	projectAttributesToProperties,
} from './jsonSchemaTypes.ts';
import { recheckLiveSubscriptions } from '../server/liveSubscriptionAuth.ts';
import {
	bindRowAccess,
	compileRowAccess,
	isRowScopedUser,
	noteRowAccessRulesChanged,
	rowAccessRulesVersion,
	rowAccessPrincipalKey,
	type BoundRowAccess,
	type CompiledRowAccess,
	type RowAccessDefinition,
} from './rowAccess.ts';
import {
	persistedFullTextIndexNames,
	type FullTextDefinition,
	type FullTextIndexGenerations,
} from './fullTextSchema.ts';

const { validateAttribute } = lmdbProcessRows;
export type Attribute = {
	name: string;
	type: 'ID' | 'Int' | 'Float' | 'Long' | 'String' | 'Boolean' | 'Date' | 'Bytes' | 'Any' | 'BigInt' | 'Blob' | string;
	description?: string;
	hidden?: boolean;
	assignCreatedTime?: boolean;
	assignUpdatedTime?: boolean;
	nullable?: boolean;
	expiresAt?: boolean;
	isPrimaryKey?: boolean;
	indexed?: any;
	relationship?: any;
	computed?: any;
	resolve?: any;
	computedFromExpression?: any;
	computedFromHash?: string;
	embed?: { source: string; model: string };
	decide?: DecideConfig;
	deprecated?: AttributeDeprecation;
	version?: any;
	properties?: Array<Attribute>;
	elements?: Attribute;
	sealed?: boolean;

	definition?: any;
	set?: any;
	enumerable?: boolean;
	select?: any;
};

type MaybePromise<T> = T | Promise<T>;
type LogPosition = { sequence: number; offset: number };

const NULL_WITH_TIMESTAMP = new Uint8Array(9);
NULL_WITH_TIMESTAMP[8] = 0xc0; // null
const sourceWriteTypes = new Set(['put', 'patch', 'delete', 'publish', 'message', 'invalidate', 'relocate']);
type AppliedOrigin = {
	nodeId: number;
	key: number;
	peer: boolean;
	above: boolean;
	next?: AppliedOrigin;
};
const appliedOriginsByTransaction = new WeakMap<object, AppliedOrigin>();
const loggedMessagesByTransaction = new WeakMap<
	object,
	Map<string, { logged: Map<string, LogPosition | undefined> | null; markedFrom: LogPosition | null | undefined }>
>();
// the storage-key encoding, so ids the store treats as one key match
const messageIdentity = (tableId: number, id: Id, version: number) =>
	`${tableId}:${version}:${toBufferKey(id).toString('latin1')}`;
const isSourceWriteType = (type: string) => sourceWriteTypes.has(type);
const SOURCE_APPLY_POSITION = Symbol('sourceApplyPosition');
type SourceTxnStream = {
	txn: any;
	lastSequenceId: number | undefined;
	failure?: { error: unknown; position: number | undefined; event: any };
	held?: boolean;
	/** From the first event of a frame its source holds open: told once the frame can no longer commit. */
	onAbandoned?: () => void;
};
type SourceFill = {
	source: unknown;
	// read for a write, which holds the lock until its put has ended
	writeBase?: boolean;
	outcome?: Entry;
	unstoredRecord?: boolean;
	sharable?: boolean;
	failure?: unknown;
	waiters?: number;
};
// a busy record's refill can gather this many waiters; only a failed one sends them back to the source in turn
const SOURCE_FILL_WAITERS_WARNING = 50;
const KEY_FOR_LOG = { maxStringLength: 100, maxArrayLength: 4, depth: 1, breakLength: Infinity };
const UNCACHEABLE_TIMESTAMP = Infinity; // we use this when dynamic content is accessed that we can't safely cache, and this prevents earlier timestamps from change the "last" modification
const MAX_DATE_TIMESTAMP = 8.64e15;
const ABSENT_ENTRY = Object.freeze({
	then(callback) {
		return callback(undefined);
	},
});
const KEEP_STALE = Object.freeze({ allowStaleWhileRevalidate: () => true });
const sourceInstanceHooks = new WeakMap<object, boolean>();
// `$distance` is left out: it can fall back to the record
const ENTRY_SORT_ATTRIBUTES = new Set(['$id', '$updatedtime', '$updatedTime', '$expiresAt', '$score', '$highlights']);
const MAX_CONCURRENT_HISTORY_REMOVALS = 10;
const MAX_CONCURRENT_LMDB_HISTORY_REMOVALS = 1000;
// Every self-committing commit scans its link's in-flight writes, so unbounded overlap is quadratic in rows.
const MAX_CONCURRENT_QUERY_DELETES = 16;
// principals whose bound @rowAccess rules each table keeps; the least recently used goes first
const ROW_ACCESS_CACHE_SIZE = 1000;
/** A principal no row scope applies to: its scope and predicate, as `_rowAccessFor` returns them. */
const UNSCOPED: { scope: BoundRowAccess; predicate?: (record: any) => boolean } = Object.freeze({
	scope: true,
	predicate: undefined,
});
// moves whenever a table's @rowAccess rules or relationships change, so what was derived from them is recomputed
let rowAccessGeneration = 0;
// tables with @rowAccess rules; while there are none, a record's serialization skips the relationship guard
let rowAccessTableCount = 0;
let guardReachDepth = 0;
// RocksDB-only: number of eviction/tombstone removals coalesced into a single transaction commit.
// Each evict otherwise pays a full transaction commit, so batching amortizes that cost. LMDB already
// coalesces async writes per event turn (eventTurnBatching), so it keeps the per-record path.
const EVICTION_BATCH_SIZE = 100;
const COMMITTED_READ = { uncachedRead: true };
const UNRESOLVED = Symbol('unresolved');
// Cap on eviction-batch commits in flight at once, so commit I/O overlaps scan/staging without
// letting an unbounded number of open transactions (and their snapshots) accumulate.
const MAX_INFLIGHT_EVICTION_BATCHES = 4;
const CACHEABLE_STATUS_CODES = new Set([200, 203, 204, 206, 300, 301, 308, 404, 405, 410, 414, 501]);
// Guardrails for `Prefer: count=exact`: once the requested page has been collected, counting the rest
// of the match set is bounded by BOTH a row cap and a wall-clock budget, so a paginated read can't turn
// into an unbounded scan. Exceeding either reports an unknown total (Content-Range `.../*`) rather than
// truncating the page. These bound the count tail, not the page itself; a genuinely expensive query
// (large filtered full-scan, in-memory sort) should still be gated by config before broad exposure.
const MAX_EXACT_COUNT_SCAN = 1_000_000;
const MAX_EXACT_COUNT_MS = 1_000;
// Largest page a `Prefer: count=` request will materialize. A target whose limit exceeds this (or is
// not a finite, non-negative integer, e.g. `{ limit: Infinity }` / `{ limit: NaN }`) falls through to the normal
// streaming path with no count, so a count request can't be coerced into buffering an unbounded page.
const MAX_COUNT_PAGE = 10_000;
/**
 * The window is bounded as well as the page, since a huge offset would otherwise postpone the exact guardrail until
 * that offset was scanned.
 */
function countPageApplies(target: RequestTarget): boolean {
	if (!target.count) return false;
	const pageLimit = target.limit as number;
	const offset = target.offset || 0;
	return (
		Number.isInteger(pageLimit) &&
		pageLimit >= 0 &&
		pageLimit <= MAX_COUNT_PAGE &&
		Number.isInteger(offset) &&
		offset >= 0 &&
		offset + pageLimit <= MAX_EXACT_COUNT_SCAN
	);
}
const COUNT_YIELD_INTERVAL = 2_048;
// past this many rows a sort's own time is worth a clock read on a worker (EventLoopBudget.pauseNow); an
// index-ordered lead sorts one small group at a time, and the next row's check covers those
const LONG_SORT_ROWS = 256;
// Smallest forward sample `getRecordCount` will extrapolate a record rate from; below it the scan runs
// to completion and reports an exact count.
const MIN_ESTIMATOR_SAMPLE = 1_000;
// Budget intervals the forward scan may spend before it must estimate rather than keep scanning.
const MAX_ESTIMATE_CHECKPOINTS = 20;
// A store estimate's `count`, or 0 when the store answered with a shape that cannot be trusted --
// DESIGN.md's invariant for this API family is that such an answer degrades rather than poisons.
function usableCount(estimate: any): number {
	const { count, confidence } = estimate ?? {};
	// `confidence` needs its own finiteness check, not just the range: `null >= 0 && null <= 1` is true
	if (!Number.isFinite(count) || count < 0 || !Number.isFinite(confidence) || confidence < 0 || confidence > 1)
		return 0;
	return count;
}
try {
	envMngr.initSync();
} catch {
	/* tolerate ESM cycle TDZ; bin entry will re-call later */
}
const LMDB_PREFETCH_WRITES = envMngr.get(CONFIG_PARAMS.STORAGE_PREFETCHWRITES);
const LOCK_TIMEOUT = 10000;
let sourceFillLockTimeout = LOCK_TIMEOUT;
/** Tests only: how long a source fill's record lock is held before it is released; `undefined` restores it. */
export function setSourceFillLockTimeoutForTesting(ms: number | undefined) {
	sourceFillLockTimeout = ms ?? LOCK_TIMEOUT;
}
export const UPDATE_ATTRIBUTES_LOCK_TIMEOUT = 10000;
const UPDATE_ATTRIBUTES_LOCK = 'update-attributes';
// Contention is otherwise only visible once it becomes a timeout (harper#2251).
export const UPDATE_ATTRIBUTES_LOCK_SLOW_WAIT = 1000;
// raw ASCII bytes are ordered-binary's encoding of the string, so this addresses the same native
// lock as string-keyed tryLock/unlock calls
const updateAttributesLockKey = Buffer.from(UPDATE_ATTRIBUTES_LOCK);
const lockWait = new Int32Array(new SharedArrayBuffer(4));

/** The wait blocks the event loop, so the locked section must stay synchronous. */
export function acquireUpdateAttributesLock(
	rootStore: RocksDatabase,
	scopeDescription: string,
	timeout = UPDATE_ATTRIBUTES_LOCK_TIMEOUT
) {
	if (rootStore.tryLock(updateAttributesLockKey)) return;
	const startTime = performance.now();
	let waitTime = 1;
	while (!rootStore.tryLock(updateAttributesLockKey)) {
		const elapsed = performance.now() - startTime;
		if (elapsed >= timeout) {
			throw new UpdateAttributesLockTimeoutError(
				`Timed out after ${Math.round(elapsed)}ms waiting for the exclusive '${UPDATE_ATTRIBUTES_LOCK}' lock on ${scopeDescription}; the lock holder did not release it before the deadline, so this schema/attribute update cannot proceed`
			);
		}
		if (elapsed >= 2) {
			Atomics.wait(lockWait, 0, 0, Math.min(waitTime, timeout - elapsed));
			if (waitTime < 16) waitTime *= 2;
		}
	}
	const waited = performance.now() - startTime;
	// The caller cannot register its release until we return, so a throw here would leak the lock
	// with no `finally` able to reach it.
	if (waited >= UPDATE_ATTRIBUTES_LOCK_SLOW_WAIT)
		try {
			logger.warn?.(
				`Acquired the exclusive '${UPDATE_ATTRIBUTES_LOCK}' lock on ${scopeDescription} after waiting ${Math.round(waited)}ms; this worker's event loop was blocked for that wait, and a holder that runs past ${UPDATE_ATTRIBUTES_LOCK_TIMEOUT}ms fails the update outright`
			);
		} catch {}
}

export function tryUpdateAttributesLock(rootStore: RocksDatabase): boolean {
	return rootStore.tryLock(updateAttributesLockKey);
}
export function releaseUpdateAttributesLock(rootStore: RocksDatabase) {
	rootStore.unlock(updateAttributesLockKey);
}

async function acquireUpdateAttributesLockAsync(
	rootStore: RocksDatabase,
	scopeDescription: string,
	timeout = UPDATE_ATTRIBUTES_LOCK_TIMEOUT
): Promise<void> {
	if (rootStore.tryLock(updateAttributesLockKey)) return;
	const startTime = performance.now();
	let waitTime = 1;
	while (!rootStore.tryLock(updateAttributesLockKey)) {
		const elapsed = performance.now() - startTime;
		if (elapsed >= timeout) {
			throw new UpdateAttributesLockTimeoutError(
				`Timed out after ${Math.round(elapsed)}ms waiting for the exclusive '${UPDATE_ATTRIBUTES_LOCK}' lock on ${scopeDescription}; the lock holder did not release it before the deadline, so this schema/attribute update cannot proceed`
			);
		}
		await new Promise((resolve) => setTimeout(resolve, Math.min(waitTime, timeout - elapsed)));
		if (waitTime < 16) waitTime *= 2;
	}
	const waited = performance.now() - startTime;
	if (waited >= UPDATE_ATTRIBUTES_LOCK_SLOW_WAIT)
		try {
			logger.warn?.(
				`Acquired the exclusive '${UPDATE_ATTRIBUTES_LOCK}' lock on ${scopeDescription} after waiting ${Math.round(waited)}ms`
			);
		} catch {}
}

function runWithUpdateAttributesLock<Callback extends () => unknown>(
	rootStore: RocksDatabase,
	scopeDescription: string,
	callback: Callback & (ReturnType<Callback> extends PromiseLike<unknown> ? never : unknown)
): ReturnType<Callback> {
	try {
		const result = callback();
		if (typeof (result as any)?.then === 'function') {
			Promise.resolve(result).catch((error) =>
				logger.error?.(
					`Async update-attributes callback rejected after its lock was released (${scopeDescription})`,
					error
				)
			);
			throw new TypeError(
				`withUpdateAttributesLock callback must be synchronous (${scopeDescription}); asynchronous work may continue after the lock is released`
			);
		}
		return result as ReturnType<Callback>;
	} finally {
		releaseUpdateAttributesLock(rootStore);
	}
}

export function withUpdateAttributesLock<Callback extends () => unknown>(
	rootStore: RocksDatabase,
	scopeDescription: string,
	callback: Callback & (ReturnType<Callback> extends PromiseLike<unknown> ? never : unknown)
): ReturnType<Callback> {
	acquireUpdateAttributesLock(rootStore, scopeDescription);
	return runWithUpdateAttributesLock(rootStore, scopeDescription, callback);
}

export function withUpdateAttributesLockNonBlocking<Callback extends () => unknown>(
	rootStore: RocksDatabase,
	scopeDescription: string,
	callback: Callback & (ReturnType<Callback> extends PromiseLike<unknown> ? never : unknown)
): ReturnType<Callback> | Promise<ReturnType<Callback>> {
	if (rootStore.tryLock(updateAttributesLockKey))
		return runWithUpdateAttributesLock(rootStore, scopeDescription, callback);
	return acquireUpdateAttributesLockAsync(rootStore, scopeDescription).then(() =>
		runWithUpdateAttributesLock(rootStore, scopeDescription, callback)
	);
}
// Tolerate a redundant column family drop. Drops are broadcast to every worker
// thread and each holds its own handle to the same underlying family, so a
// concurrent worker may already have dropped it; the storage engine reports
// that as "Column family already dropped!". The family being gone is the
// intended outcome, so swallow that specific error and rethrow anything else.
export function ignoreAlreadyDropped(error: any): void {
	if (error?.message?.includes('Column family already dropped')) return;
	throw error;
}

/**
 * A @rowAccess-scoped principal does not write to a table with a source: the source holds the rows, and what it applies
 * itself (a `context.source` write) is not checked here. Checked per write, as a source can be attached after declaration.
 */
function refuseScopedSourceWrite(tableClass: any, context: any): void {
	if (tableClass.source && !context?.source) throw new AccessViolation(context?.user);
}

/**
 * A message to a key with no record is checked as that key's row: its own primary key is the topic's. Only a plain
 * record contributes fields; a binary or array payload has none, and spreading it would copy it one entry at a time.
 */
export function publishedRow(message: any, id: Id, primaryKey: string): any {
	return message != null &&
		typeof message === 'object' &&
		!Array.isArray(message) &&
		!ArrayBuffer.isView(message) &&
		!(message instanceof ArrayBuffer)
		? { ...message, [primaryKey]: id }
		: { [primaryKey]: id };
}

/** An out-of-scope read, reported as a missing row: with no version or refresh time, which would date a row that exists. */
function refusedRead(context: any): undefined {
	if (context) {
		context.lastModified = undefined;
		context.lastRefreshed = undefined;
	}
	return undefined;
}

function isRecordOf(id: Id | undefined, target): boolean {
	return (
		id !== undefined &&
		target?.id != null &&
		!target.isCollection &&
		!target.property &&
		!target.select &&
		writeKeyId(target.id) === writeKeyId(id)
	);
}

function declineCondition(condition, message: string): void {
	if (!condition.optional) throw new ClientError(message, 501);
	condition.declined = true;
}
async function settlePhysicalDrops(rootStore: RocksDatabase, label: string): Promise<boolean> {
	const deadline = Date.now() + LOCK_TIMEOUT;
	while ((rootStore.getStats?.()?.['columnFamily.pendingReclaims'] ?? 0) > 0) {
		if (Date.now() >= deadline) {
			logger.warn?.(
				`A physical column-family drop is still pending in ${rootStore.path} ${LOCK_TIMEOUT}ms after dropping ${label}; the final blob sweep will continue in the background`
			);
			return false;
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	return true;
}
const backgroundBlobSweeps = new WeakMap<RocksDatabase, { stores: Map<any, string>; running: boolean }>();
function finishDroppedTableBlobSweep(rootStore: RocksDatabase, primaryStore, label: string): void {
	let state = backgroundBlobSweeps.get(rootStore);
	if (!state) backgroundBlobSweeps.set(rootStore, (state = { stores: new Map(), running: false }));
	state.stores.set(primaryStore, label);
	if (state.running) return;
	state.running = true;
	void (async () => {
		let delay = 100;
		const deadline = Date.now() + LOCK_TIMEOUT;
		while (
			rootStore.status !== 'closed' &&
			Date.now() < deadline &&
			(rootStore.getStats?.()?.['columnFamily.pendingReclaims'] ?? 0) > 0
		) {
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, delay);
				timer.unref?.();
			});
			delay = Math.min(delay * 2, 60_000);
		}
		if (rootStore.status === 'closed') {
			state.stores.clear();
			return;
		}
		if ((rootStore.getStats?.()?.['columnFamily.pendingReclaims'] ?? 0) > 0)
			logger.warn?.(`Finishing the readable blob sweep in ${rootStore.path} while physical reclaims remain pending`);
		const stores = [...state.stores];
		state.stores.clear();
		for (const [store, storeLabel] of stores) await sweepDroppedTableBlobs(store, storeLabel);
	})()
		.catch((error) => logger.warn?.(`Could not finish a background blob sweep in ${rootStore.path}`, error))
		.finally(() => {
			state.running = false;
			if (state.stores.size > 0) {
				const [store, storeLabel] = state.stores.entries().next().value;
				finishDroppedTableBlobSweep(rootStore, store, storeLabel);
			}
		});
}
function isServableToWaiter(entry: Partial<Entry> | undefined): boolean {
	return Boolean(
		entry?.value &&
		!(entry.metadataFlags & (INVALIDATED | EVICTED)) &&
		!(entry.expiresAt != undefined && entry.expiresAt < Date.now())
	);
}
/**
 * Whether a cached record can be what getFromSource stores for a source that answers with a Response, whose body a
 * reader is given, or with a Buffer. A name that is `replaced` after the source answered cannot tell: it counts as theirs.
 */
function isStoredAnswer(record: any, replaced: (name: string) => boolean): boolean {
	return Boolean(
		((replaced('headers') || record.headers) &&
			('data' in record || replaced('body') || record.body instanceof Blob)) ||
		((replaced('type') || record.type === 'Buffer') && (replaced('data') || Array.isArray(record.data)))
	);
}
function holdsFields(value: any): boolean {
	return Object.prototype.toString.call(value) === '[object Object]';
}
// A put that first reads the source would otherwise land after a later write of its transaction to the key.
function afterPriorSourceWrite(
	write: any,
	writeToSource: () => any,
	assertWanted: (transaction: any, context: any) => void,
	transaction: any,
	context: any
) {
	let prior = write.priorWrite;
	while (prior && prior.sourceWritten === undefined) prior = prior.priorWrite;
	const pending = prior?.sourceWritten;
	const written = pending
		? pending.then(() => {
				assertWanted(transaction, context);
				return writeToSource();
			})
		: writeToSource();
	write.sourceWritten = written?.then ? written : null;
	return written;
}
// A hash collision only sends a write to the source for its base.
const PENDING_SOURCE_WRITE_STRIPES = 1024;
function pendingSourceWriteStripe(keyId: unknown): number {
	const key = String(keyId);
	let hash = 0;
	for (let i = 0; i < key.length; i++) hash = (Math.imul(hash, 31) + key.charCodeAt(i)) | 0;
	return (hash ^ (hash >>> 16)) & (PENDING_SOURCE_WRITE_STRIPES - 1);
}
/** The transaction's last earlier write to the key that changed the record: a message or a no-change update did not. */
function earlierRecordWrite(write: any) {
	let prior = write.priorWrite;
	while (prior?.keepsRecord) prior = prior.priorWrite;
	return prior;
}
// An inherited static verb only dispatches to an instance method, so a class that defines none does not answer it.
function sourceImplements(source: any, verb: string): boolean {
	const handler = source?.[verb];
	return Boolean(handler && (!handler.reliesOnPrototype || source.prototype?.[verb]));
}
const fieldVerbs = new WeakMap<object, { patch: boolean; put: boolean }>();
/**
 * Whether the source has a handler for the verb that may also be a class field, which only an instance shows. Decided
 * once and synchronously: RocksDB stages the write while an async source hook still waits.
 */
function sourceDefines(source: any, verb: 'patch' | 'put'): boolean {
	if (sourceImplements(source, verb)) return true;
	if (!source?.[verb]) return false;
	let verbs = fieldVerbs.get(source);
	if (!verbs) {
		try {
			const instance = new source(null, {});
			verbs = { patch: Boolean(instance.patch), put: Boolean(instance.put) };
		} catch {
			// its constructor needs a request, which the inherited static gives it: that finds the handler or refuses
			verbs = { patch: true, put: true };
		}
		fieldVerbs.set(source, verbs);
	}
	return verbs[verb];
}
const NOT_FOUND_STATUSES = new Set([404, 410]);
// Not a thrown Response: REST serves it as the response, reading its body once and merging into its headers.
function isNotFoundFailure(error: unknown): boolean {
	return utilTypes.isNativeError(error) && NOT_FOUND_STATUSES.has((error as any).statusCode ?? (error as any).status);
}
// A response consumes a stream or iterator once, merges into Headers in place and assigns onto a record
// it cannot copy, so only a copyable record of plain data goes to several requests.
function isSharableRecord(record: any): boolean {
	try {
		return entryMap.has(record) && hasPlainOwnValues(record, { nodes: 10_000 }, 0);
	} catch {
		return false; // a revoked proxy or a throwing trap is not plain data, and this runs in a lock callback
	}
}
function hasPlainOwnValues(object: any, budget: { nodes: number }, depth: number): boolean {
	for (const key of Reflect.ownKeys(object)) {
		if (typeof key === 'symbol') return false;
		const descriptor = Object.getOwnPropertyDescriptor(object, key);
		if (!('value' in descriptor) || !isPlainData(descriptor.value, budget, depth + 1)) return false;
	}
	return true;
}
function isPlainData(value: any, budget: { nodes: number }, depth: number): boolean {
	if (--budget.nodes < 0 || depth > 32) return false;
	if (value == null) return true;
	const type = typeof value;
	if (type === 'function' || type === 'symbol') return false;
	if (type !== 'object') return true;
	if (Array.isArray(value))
		return (
			value.length <= budget.nodes &&
			Object.getPrototypeOf(value) === Array.prototype &&
			hasPlainOwnValues(value, budget, depth)
		);
	if (ArrayBuffer.isView(value) || value instanceof Date) return true;
	const prototype = Object.getPrototypeOf(value);
	return (prototype === Object.prototype || prototype === null) && hasPlainOwnValues(value, budget, depth);
}
function timestampValue(attribute: Attribute, time: number): Date | string | number {
	return attribute.type === 'Date' ? new Date(time) : attribute.type === 'String' ? new Date(time).toISOString() : time;
}

// A frozen record we may need to copy-on-mutate before stamping it (records are immutable — decoded
// records are frozen and 5.2 record caching relies on it). Only plain/record objects qualify: never
// a Buffer/typed-array (spreading would corrupt the binary into a {0:.., 1:..} object) or a primitive
// (which reports as frozen and would spread into character/index keys).
function isFrozenRecordObject(value: any): boolean {
	return (
		value !== null &&
		typeof value === 'object' &&
		!ArrayBuffer.isView(value) &&
		!(value instanceof ArrayBuffer) &&
		Object.isFrozen(value)
	);
}
// Freeze a decoded record value for cache integrity, guarding the bare-TypedArray-root case:
// V8 throws "Cannot freeze array buffer views with elements" on Object.freeze of a non-empty
// TypedArray/DataView (#1298). _writeUpdate now rejects such roots on write, but this read-side
// guard still backstops records that bypass validation (source/cache population, replication of
// legacy data) and lets an already-poisoned table be read again after upgrade. The freeze is
// shallow anyway, so a typed-array root needs none. Only freeze plain objects: skip ArrayBuffer
// views/ArrayBuffers, and short-circuit primitives/null/undefined to avoid a needless native
// Object.freeze call on the hot read/scan path.
export function freezeRecord(value: any): void {
	if (value !== null && typeof value === 'object' && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer))
		Object.freeze(value);
}
const identityEntry = (entry: Entry) => entry;
// Returns a read-only VIEW of `record` for application predicate evaluation
// without mutating the original. Locally-loaded records are already frozen by loadLocalRecord, so
// this is a no-op there; the source-revalidation path hands back the SAME object its deferred
// commit still writes to (createdAt/updatedAt) and persists, so that object can't be frozen
// directly. A write-blocking Proxy is used instead of a shallow copy: a copy would eagerly invoke
// every getter (breaking a caching table's lazy structPrototype decode) and silently drop
// non-enumerable properties like Array.length. Only ordinary objects/arrays are wrapped — Date,
// Map, Set, RegExp, etc. carry internal slots that throw "incompatible receiver" when their
// methods run against anything but the exact original instance (a Proxy included), so those are
// returned unwrapped rather than risk breaking an override that calls a method on one; a cached
// record CAN legitimately be one of these (getFromSource only requires `typeof === 'object'`).
export function frozenRecordView(record: any): any {
	if (record === null || typeof record !== 'object' || ArrayBuffer.isView(record) || record instanceof ArrayBuffer)
		return record;
	if (Object.isFrozen(record)) return record;
	const tag = Object.prototype.toString.call(record);
	if (tag !== '[object Object]' && tag !== '[object Array]') return record;
	return new Proxy(record, {
		get(target, prop) {
			// receiver = target (not this proxy) so a lazy-decode getter runs with `this` bound to
			// the real record, matching its behavior when read directly.
			return Reflect.get(target, prop, target);
		},
		set() {
			return false;
		},
		defineProperty() {
			return false;
		},
		deleteProperty() {
			return false;
		},
		setPrototypeOf() {
			return false;
		},
	});
}
export const INVALIDATED = 1;
// A complete local cache, never served as a resident or counted toward confirmation. Canonical audit
// entries are independent of the cached body. Exclusive with INVALIDATED; placement metadata stays.
export const REPLICA = 4;
export const EVICTED = 8; // note that 2 is reserved for timestamps
export { FULL_WRITE_HEAD };
/**
 * The log key of a flagged row's head write, which with the writer identifies that write on every node that
 * applied it, or undefined when the row is not flagged. A flagged row's only log-key ref is its head's.
 */
export function fullWriteHeadKey(
	metadataFlags: number,
	entry: { version?: number; additionalAuditRefs?: Array<{ version: number }> }
): number | undefined {
	if (!(metadataFlags & FULL_WRITE_HEAD)) return undefined;
	return entry.additionalAuditRefs?.[0]?.version ?? entry.version;
}
export const DEFAULT_REPLICA_EXPIRATION_MS = 3_600_000;
const DEFAULT_REPLICA_REFRESH_FRACTION = 0.5;
const RETRY_NOW_VALUE = rocksConstants.RETRY_NOW_VALUE;
const MIN_REPLICA_SCAN_INTERVAL_MS = 1000;
const REPLICA_BLOB_AUDIT_READ_BUDGET = 32;
class PoolWorkerResolverRefusal extends Error {}
let minReplicaScanIntervalMs = MIN_REPLICA_SCAN_INTERVAL_MS;
const MAX_REPLICA_REFRESHES_IN_FLIGHT = 50;
const MAX_REPLICA_REFRESH_THROTTLE_KEYS = 10_000;
const REPLICA_SWEEP_YIELD_EVERY = 1000;
const REPLICA_SIZE_SAMPLE = 100;
// a reclamation run awaits each pass before the path's next handler (audit cleanup among them), so a pass starts no batch
// past budgetMs and leaves the rest for the next run
const REPLICA_RECLAIM_LIMITS = { batch: 20_000, checkEvery: 1000, budgetMs: 60_000, minAgeMs: 30_000 };
let replicaReclaimLimits = REPLICA_RECLAIM_LIMITS;
const REPLICA_EVICTION_ARMED = 'replica-eviction-armed';
const replicaEvictionArmers = new Map<string, Set<() => void>>();
onMessageByType(REPLICA_EVICTION_ARMED, ({ storePath, tableId }: { storePath: string; tableId: number }) => {
	for (const arm of replicaEvictionArmers.get(`${storePath}:${tableId}`) ?? []) arm();
});
/** Tests only: lower the replica sweep's minimum interval; `undefined` restores it. */
export function setMinReplicaScanIntervalForTesting(ms: number | undefined) {
	minReplicaScanIntervalMs = ms ?? MIN_REPLICA_SCAN_INTERVAL_MS;
}
type ReplicaStats = { count: number; sizeEstimate: number };
function tallyReplica(tally: { count: number; sampleBytes: number }, entry: Entry) {
	if (++tally.count > REPLICA_SIZE_SAMPLE) return;
	tally.sampleBytes += entry.size ?? 0;
	if (entry.metadataFlags & HAS_BLOBS)
		findBlobsInObject(entry.value, (blob) => {
			tally.sampleBytes += blob.size || 0;
		});
}
function estimatedReplicaBytes({ count, sampleBytes }: { count: number; sampleBytes: number }): number {
	return count ? Math.round((sampleBytes * count) / Math.min(count, REPLICA_SIZE_SAMPLE)) : 0;
}
export function setReplicaReclaimLimitsForTesting(limits?: Partial<typeof REPLICA_RECLAIM_LIMITS>) {
	replicaReclaimLimits = { ...REPLICA_RECLAIM_LIMITS, ...limits };
}
/** `replicaRefreshFraction`: the share of the lifetime after which a read hit renews a replica; 1 never renews. */
export function replicaRefreshFractionOf(fraction: unknown): number | undefined {
	if (fraction == null) return undefined;
	if (typeof fraction !== 'number' || !(fraction > 0) || !(fraction <= 1))
		throw new Error('replicaRefreshFraction must be a number greater than 0 and at most 1');
	return fraction;
}
/** `replicaExpiration` seconds as milliseconds; 0 keeps reads as proxy reads with no replica stored. */
export function replicaExpirationMsOf(seconds: unknown): number | undefined {
	if (seconds == null) return undefined;
	if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0)
		throw new Error('replicaExpiration must be a finite number of seconds, zero or more');
	const ms = seconds * 1000;
	if (!Number.isFinite(ms)) throw new Error('replicaExpiration is too large');
	return ms;
}
// the scan cadence of a table with no TTL, which an expiring write arms for its per-record expiry
const DEFAULT_CLEANUP_INTERVAL = 86_400_000;
// the latest Date, in seconds: an expiry past it cannot be stamped on a record
const MAX_TTL_SECONDS = 8.64e12;
/**
 * A table's `expiration`, `eviction` or `scanInterval` in seconds, as a declaration or `setTTLExpiration` gives
 * it: undefined when not given, 0 for `null` (cleared), else a number or a numeric string (a create persisted it
 * as given) that is finite and zero or more.
 */
export function ttlSecondsOf(table: string, field: string, value: unknown): number | undefined {
	if (value === undefined) return undefined;
	if (value === null) return 0;
	const seconds =
		typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
	if (seconds >= 0 && seconds <= MAX_TTL_SECONDS) return seconds;
	throw new ClientError(
		`${field} of '${table}' must be a non-negative number of seconds, got ${describeTtlValue(value)}`
	);
}
/** A TTL field as the catalog holds it: absent unless a valid positive number of seconds. */
export function savedTtlSeconds(value: unknown): number | undefined {
	const seconds = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
	return seconds > 0 && seconds <= MAX_TTL_SECONDS ? seconds : undefined;
}
/** A rejected TTL value for a message: bounded, and never a value that cannot be rendered. */
export function describeTtlValue(value: unknown): string {
	if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
	if (typeof value === 'string') return JSON.stringify(value.slice(0, 40));
	return value === null ? 'null' : typeof value;
}
const TEST_WRITE_KEY_BUFFER = Buffer.allocUnsafeSlow(8192);
const MAX_KEY_BYTES = 1978;
const EVENT_HIGH_WATER_MARK = 100;
const DEFAULT_MAX_QUEUED_EVENTS = 10_000;
// a reload re-send after go-live queues up to EVENT_HIGH_WATER_MARK rows between waits for the consumer
const MIN_MAX_QUEUED_EVENTS = 1000;
let configuredMaxQueuedEvents: unknown = Symbol('unread');
let maxQueuedEvents = DEFAULT_MAX_QUEUED_EVENTS;
export function subscriptionQueueLimit(): number {
	const configured = envMngr.get(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS);
	if (configured === configuredMaxQueuedEvents) return maxQueuedEvents;
	configuredMaxQueuedEvents = configured;
	if (configured == null) return (maxQueuedEvents = DEFAULT_MAX_QUEUED_EVENTS);
	const limit = Number(configured);
	if (Number.isSafeInteger(limit) && limit >= MIN_MAX_QUEUED_EVENTS) return (maxQueuedEvents = limit);
	harperLogger.warn?.(
		`subscriptions.maxQueuedEvents must be an integer of at least ${MIN_MAX_QUEUED_EVENTS}, but is ${configured}; using ${DEFAULT_MAX_QUEUED_EVENTS}`
	);
	return (maxQueuedEvents = DEFAULT_MAX_QUEUED_EVENTS);
}
const REPLAY_YIELD_INTERVAL = 100; // yield to the event loop every N records during subscription replay
const UNREACHED_LOG_POLL_MS = 100;
const UNREACHED_LOG_LIMIT_MS = 5000;
// Cap for the out-of-order write reconciliation audit-chain walk in commit(). A pathologically deep
// audit history (e.g. a replication full-copy of a large-history database) would otherwise walk and
// buffer the entire backward chain per record, synchronously, on every worker — pinning the JS heap
// until the worker OOMs (issue #1114). Beyond this depth we fall back to a bounded reconciliation.
const MAX_OUT_OF_ORDER_AUDIT_DEPTH = 1000;
// a replay run keeps at most this many log entries from its key scans, all keys together; a log that would pass it at a
// key is read that far and not used for proof
const MAX_REPLAY_SCAN_ENTRIES = 100_000;
// a log's scan at a key that read over REREAD_COUNTED_ENTRIES entries and was evicted this many times in one run is
// not read again; cheaper scans are re-read freely, and past MAX_REPLAY_COUNTED_EVICTIONS keys the oldest count is dropped
const MAX_REPLAY_KEY_SCANS = 3;
const REREAD_COUNTED_ENTRIES = 1000;
const MAX_REPLAY_COUNTED_EVICTIONS = 10_000;
/** A log's entries at one key by table id and stored record key; null when they could not all be read. */
type ReplayLogScan = Map<string, any[]> | null;
// a struct record (randomAccessFields) keeps its stored fields on accessors; any other record's toJSON may be the
// table's response serializer, which runs resolvers
function storedFields(record: any) {
	return record[SOURCE_SYMBOL] !== undefined && typeof record.toJSON === 'function' ? record.toJSON() : { ...record };
}
// one database's replay run: its key scans, least recently used first, how often each large one was evicted, and
// the ones refused for good
const replayRunScans = new WeakMap<
	object,
	{
		entries: number;
		scans: Map<string, { size: number; read: number; records: ReplayLogScan }>;
		evictions: Map<string, number>;
		refused: Set<string>;
	}
>();
// Cap on audit records inspected while backfilling a subscription's `previousCount` history,
// independent of `count` (the number of accepted events collected). `count` only decrements on
// records that pass a rowFilter, so an all-deny predicate would otherwise force
// a full walk of the retained audit log — this bounds that walk regardless of how many
// records the filter accepts.
const MAX_PREVIOUS_COUNT_SCAN = 10_000;
const MAX_LATE_SCAN_ENTRIES = 100_000;
const QUEUED_ORIGIN = Symbol('queued-origin');
const VERSION_CAP_REFUSAL = `More than ${MAX_PREVIOUS_COUNT_SCAN} versions follow this resume position; resubscribe to resynchronize`;
const RELOAD_REFUSAL =
	'A bulk reload after this resume position left rows with no history; resubscribe to resynchronize';
/**
 * Marks a subscription request whose consumer takes its positions only from the subscription's own events, as a
 * table's event stream does: a reload re-sends the current records instead of ending a progress report, and the
 * subscription issues no position after it.
 */
export const RESENDS_RELOAD_IN_BAND = Symbol('resendsReloadInBand');
/** Set on a subscribe request by an in-process consumer that cannot resubscribe, so no queued event limit applies. */
export const UNLIMITED_QUEUE = Symbol('unlimitedQueue');
const RESEND_FAILURE = 'The current records could not be sent again after a bulk reload; resubscribe to resynchronize';
const PORTABLE_HISTORY_REFUSAL =
	'This node holds no complete history of the table after this resume position; resubscribe to resynchronize';
const UNREADABLE_LOG_REFUSAL =
	'Part of the transaction log after this resume position could not be read; resubscribe to resynchronize';
const ID_ALLOCATION_KEY = Symbol.for('id_allocation');
const STRIP_BATCH_SIZE = 100;
const STRIP_MAX_ATTEMPTS = 20;
const STRIP_RETRY_BUDGET_MS = 30_000;
const ID_ALLOCATION_TRANSACTION_OPTIONS = { retryOnBusy: true };
const LEGACY_HEADER_COLLISION = 0x42;
const MAX_ID_REISSUES = 8;
function isSameIdAllocation(a: any, b: any): boolean {
	return a?.start === b?.start && a?.end === b?.end && a?.nodeName === b?.nodeName && a?.pid === b?.pid;
}
function isIdAllocation(value: any): boolean {
	return (
		Number.isSafeInteger(value?.start) &&
		Number.isSafeInteger(value.end) &&
		0 <= value.start &&
		value.start <= value.end &&
		typeof value.nodeName === 'string' &&
		Number.isSafeInteger(value.pid)
	);
}
class ConditionLockWait {
	fullUpdate: boolean;
	staged: Promise<unknown>;
	staging?: Promise<unknown>;
	constructor(fullUpdate: boolean) {
		this.fullUpdate = fullUpdate;
	}
}
const AUTHORIZATION_SELECT = Symbol.for('harper.authorizationSelect');
// On a select written by allowRead: its '*' leaves out relationships, because the select lists each one it returns
const RELATIONSHIPS_LISTED = Symbol.for('harper.relationshipsListed');
const SEARCH_AUTHORIZATION_TRANSFORMS = Symbol.for('harper.searchAuthorizationTransforms');
const FULL_TEXT_READ_PERMISSION = Symbol('fullTextReadPermission');
// Set beside AUTHORIZATION_SELECT only when attribute permissions (not just relationships) narrowed the select: true
// to deliver the select's names, or the role's attribute permissions to deliver its readable stored attributes.
// subscribe derives the names, so a read never builds a list only subscribe uses.
const ATTRIBUTE_PERMISSION_SELECT = Symbol('attributePermissionSelect');
const AUTHORIZATION_TRANSFORM_METHODS = ['map', 'filter', 'concat', 'flatMap', 'slice', 'mapError'];

const SEARCH_OPENING_TRANSFORMS = Symbol('searchOpeningTransforms');
const JOINED_OPENING = Symbol('joinedOpening');
const OPENING_EMBEDDED = Symbol('openingEmbedded');
const releasedJoins = new WeakSet<object>();
/** A text search starts its read when its opening is awaited, so a join starts none until every joined model call answers. */
function startJoinedOpening(joined: any): Promise<undefined> {
	const openings = [];
	const pending = [joined];
	const seen = new Set();
	while (pending.length) {
		const opening = pending.pop();
		if (!opening || seen.has(opening)) continue;
		seen.add(opening);
		const part = opening[JOINED_OPENING];
		if (part) pending.push(part.from, part.other);
		else openings.push(opening);
	}
	return Promise.all(openings.map((opening) => opening[OPENING_EMBEDDED]))
		.then(() => Promise.all(openings))
		.then(() => undefined);
}
function joinOpenings(opening: any, other: any, operand: any) {
	let started: Promise<undefined> | undefined;
	const joined: any = {
		[JOINED_OPENING]: { from: opening, other, operand },
		then: (onFulfilled?: any, onRejected?: any) =>
			(started ??= startJoinedOpening(joined)).then(onFulfilled, onRejected),
		catch: (onRejected?: any) => joined.then(undefined, onRejected),
		finally: (onFinally?: any) => (started ??= startJoinedOpening(joined)).finally(onFinally),
	};
	joined.release = (consumed?: boolean) => {
		// a recursive walk overflows the stack on a deep chain, and a reused result is reached more than once
		const pending = [joined];
		const seen = new Set();
		while (pending.length) {
			const opening = pending.pop();
			if (seen.has(opening)) continue;
			seen.add(opening);
			const part = opening?.[JOINED_OPENING];
			if (!part) {
				cleanUp(() => opening?.release?.());
				continue;
			}
			if (releasedJoins.has(opening)) continue;
			releasedJoins.add(opening);
			pending.push(part.from);
			if (part.other) pending.push(part.other);
			else if (!seen.has(part.operand)) {
				seen.add(part.operand);
				closeUnread(part.operand, true, consumed);
			}
		}
	};
	return joined;
}
/** A cleanup has no caller left to take its failure, thrown or rejected, so the failure is logged. */
function cleanUp(close: () => unknown) {
	try {
		const closing: any = close();
		if (closing?.then) closing.then(null, logCleanupFailure);
	} catch (error) {
		logCleanupFailure(error);
	}
}
function logCleanupFailure(error: unknown) {
	harperLogger.warn?.('Closing a search result failed:', error);
}
/**
 * A transform of a search result has no `onDone`; its opening's `release` reaches every search a concatenation
 * joined, where an iterator's return reaches only the first.
 */
function closeUnread(results: any, openIterators = true, consumed = false) {
	if (!results || typeof results !== 'object') return;
	cleanUp(() => {
		if (results.onDone !== undefined) return results.onDone?.();
		const release = results[SEARCH_OPENING]?.release;
		if (release) return release();
		if (!openIterators || !(results.iterate || results[Symbol.asyncIterator] || results[Symbol.iterator])) return;
		if (!consumed) return openIterator(results, { async: true }).return?.();
		// a source read to its end can refuse a new cursor (LMDB: its transaction is done), and then holds nothing
		try {
			Promise.resolve(openIterator(results, { async: true }).return?.()).catch(() => {});
		} catch {}
	});
}
function openIterator(results: any, options: any) {
	return results.iterate
		? results.iterate(options)
		: results[Symbol.asyncIterator]
			? results[Symbol.asyncIterator](options)
			: results[Symbol.iterator]();
}

function propagateSearchAuthorization(iterable: any, authorization: Promise<any>) {
	return carryThroughTransforms(iterable, SEARCH_AUTHORIZATION, authorization, SEARCH_AUTHORIZATION_TRANSFORMS, true);
}

function carryThroughTransforms(
	iterable: any,
	key: symbol,
	value: any,
	wrapped: symbol,
	inheritSelect: boolean,
	combine?: (value: any, other: any, operand: any) => any
) {
	if (!iterable || typeof iterable !== 'object') return iterable;
	iterable[key] = value;
	if (iterable[wrapped]) return iterable;
	Object.defineProperty(iterable, wrapped, { value: true });
	for (const methodName of AUTHORIZATION_TRANSFORM_METHODS) {
		const transform = iterable[methodName];
		if (typeof transform !== 'function') continue;
		Object.defineProperty(iterable, methodName, {
			configurable: true,
			value: function (...args: any[]) {
				const derived = transform.apply(this, args);
				if (inheritSelect && derived && typeof derived === 'object') {
					if (this.selectApplied) derived.selectApplied = true;
					if (this.getColumns && !derived.getColumns) derived.getColumns = this.getColumns;
				}
				const other = combine && methodName === 'concat' ? args[0]?.[key] : value;
				const carried = other !== value ? combine(value, other, args[0]) : value;
				return carryThroughTransforms(derived, key, carried, wrapped, inheritSelect, combine);
			},
		});
	}
	return iterable;
}
function deferredIterator(
	options: any,
	openResults: () => Promise<any>,
	onFinish: () => void,
	synchronousIterationMessage: string,
	acquire: (results: any, options: any, cancelled: () => boolean) => AsyncIterator<any> | undefined = openIterator
) {
	const asynchronous = options === true || options?.async;
	const iterationOptions = options === true ? { async: true } : { ...options, async: true };
	let returned = false;
	let completed = false;
	let iteratorPromise: Promise<AsyncIterator<any>>;
	let opened: AsyncIterator<any> | undefined;
	const finish = () => {
		if (completed) return;
		completed = true;
		onFinish();
	};
	const failStep = (error: any) => {
		if (returned) return { value: undefined, done: true };
		if (!error?.continueIteration) finish();
		throw error;
	};
	const getIterator = () =>
		(iteratorPromise ||= openResults().then((results: any) => {
			if (returned) return undefined;
			const iterator = acquire(results, iterationOptions, () => returned);
			// a factory can return this reader before it hands over the cursor
			if (returned) {
				if (iterator) cleanUp(() => iterator.return?.());
				return undefined;
			}
			return (opened = iterator);
		}));
	return {
		next(value?: any) {
			if (!asynchronous) {
				finish();
				throw new Error(synchronousIterationMessage);
			}
			if (returned) return Promise.resolve({ value: undefined, done: true });
			return getIterator().then(
				(iterator) => {
					if (returned) return { value: undefined, done: true };
					if (!iterator) {
						finish();
						return { value: undefined, done: true };
					}
					let step;
					try {
						step = iterator.next(value);
					} catch (error) {
						failStep(error);
					}
					return Promise.resolve(step).then((result) => {
						// a stream destroyed mid-step returns without waiting for that step
						if (returned) return { value: undefined, done: true };
						if (result.done) finish();
						return result;
					}, failStep);
				},
				(error) => {
					if (returned) return { value: undefined, done: true };
					finish();
					throw error;
				}
			);
		},
		return(value?: any) {
			returned = true;
			finish();
			const inner = opened;
			if (inner) return Promise.resolve().then(() => inner.return?.(value) ?? { value, done: true });
			// a model can ignore the abort, so close never waits for the opening
			return Promise.resolve({ value, done: true });
		},
		throw(error: any) {
			returned = true;
			finish();
			const inner = opened;
			if (inner)
				return Promise.resolve().then(() => {
					if (inner.throw) return inner.throw(error);
					throw error;
				});
			return Promise.reject(error);
		},
	};
}
const MAX_SORT_TEXTS = 8;
type SortEmbedding = { sort: Promise<any>; abort: () => void; conditions: any[] };
function copySortChain(sort: any): any {
	const copy = { ...sort };
	if (sort.next) copy.next = copySortChain(sort.next);
	return copy;
}
/** Settles as `promise` does, or rejects with the signal's reason once it aborts, for a backend that ignores the abort. */
function settleOrAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {
		promise.catch(() => {});
		return Promise.reject(signal.reason);
	}
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener('abort', onAbort);
				reject(error);
			}
		);
	});
}
function withEmbeddedTargets(sort: any, vectors: Map<any, number[]>): any {
	const copy = { ...sort };
	const vector = vectors.get(sort);
	if (vector) {
		copy.target = vector;
		delete copy.text;
	}
	if (sort.next) copy.next = withEmbeddedTargets(sort.next, vectors);
	return copy;
}
type UpdatePermission = boolean | { [attribute: string]: boolean };
const RESTRICTED_REPLACEMENT = Object.freeze({});
// a tracked payload keeps its values behind getRecord()
function materialized(record: any) {
	return typeof record?.getRecord === 'function' ? updateAndFreeze(record) : record;
}
function isRecordRoot(value: unknown): boolean {
	return (
		value !== null &&
		typeof value === 'object' &&
		typeof (value as any).then !== 'function' &&
		!Array.isArray(value) &&
		!ArrayBuffer.isView(value) &&
		!(value instanceof ArrayBuffer)
	);
}
function selectedNames(select: any): string[] {
	return (Array.isArray(select) ? select : [select])
		.map((property: any) => property?.name ?? property)
		.filter((name: unknown) => typeof name === 'string');
}
// Own properties only: a record's stored attributes are its own, while its computed and relationship attributes
// are prototype getters whose read runs a resolver. An own `undefined` is a patch removing the attribute.
function selectOwnAttributes(value: any, names: readonly string[]): any {
	if (Array.isArray(value))
		return value.map((element) =>
			element !== null && typeof element === 'object' ? selectOwnAttributes(element, names) : element
		);
	if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
	const selected: any = {};
	for (const name of names) {
		if (!Object.hasOwn(value, name)) continue;
		if (name === '__proto__')
			Object.defineProperty(selected, name, {
				value: value[name],
				enumerable: true,
				writable: true,
				configurable: true,
			});
		else selected[name] = value[name];
	}
	return selected;
}
// The wrapper a subscription keeps holds only these two arguments; a closure in subscribe() would hold its scope.
function projectDeliveries(subscription: any, deliveredAttributes: readonly string[]) {
	const sendSelected = subscription.send;
	subscription.send = function (event) {
		// a live event is shared with the record's other subscribers, so the projection goes on a copy
		if (event?.value !== null && typeof event?.value === 'object')
			event = { ...event, value: selectOwnAttributes(event.value, deliveredAttributes) };
		return sendSelected.call(this, event);
	};
}
const FULL_PERMISSIONS = {
	read: true,
	insert: true,
	update: true,
	delete: true,
	isSuperUser: true,
};
export interface ReadDenial {
	database: string;
	table: string;
	attribute?: string;
}
export interface Table {
	primaryStore: Database;
	auditStore: Database;
	indices: {};
	databasePath: string;
	tableName: string;
	databaseName: string;
	attributes: Attribute[];
	primaryKey: string;
	splitSegments?: boolean;
	replicate?: boolean;
	subscriptions: Map<any, Function[]>;
	expirationMS: number;
	indexingOperations?: Promise<void>;
	source?: new () => ResourceInterface;
	Transaction: ReturnType<typeof makeTable>;
	description?: string;
	properties?: Record<string, JsonSchemaFragment>;
	hidden?: boolean;
}
type ResidencyDefinition = number | string[] | void;

interface TableResourceInstance<Record extends object = any> {
	getProperty: (name: string) => any;
	_loadRecord(
		target: RequestTarget,
		request: Context,
		resourceOptions?: any
	): MaybePromise<TableResourceInstance<Record>>;
	/**
	 * This is a request to explicitly ensure that the record is loaded from source, rather than only using the local record.
	 * This will load from source if the current record is expired, missing, or invalidated.
	 */
	ensureLoaded(): void | Promise<void>;
	/**
	 * This retrieves the data of this resource.
	 * @param target - If included, is an identifier/query that specifies the requested target to retrieve and query
	 */
	get(target?: any): any;
	/**
	 * Determine if the user is allowed to get/read data from the current resource
	 * @deprecated Override the resource operation for application-specific authorization.
	 */
	allowRead(user: User, target: RequestTarget, context: Context): boolean;
	/**
	 * Determine if the user is allowed to update data from the current resource
	 * @deprecated Override the resource operation for application-specific authorization.
	 */
	allowUpdate(user: User, updatedData: Record, context: Context): boolean;
	allowUpdate(user: User, updatedData: Record | Promise<Record>, context: Context): boolean | Promise<boolean>;
	/**
	 * Determine if the user is allowed to create new data in the current resource
	 * @deprecated Override the resource operation for application-specific authorization.
	 */
	allowCreate(user: User, newData: Record, context: Context): boolean;
	allowCreate(user: User, newData: Record | Promise<Record>, context: Context): boolean | Promise<boolean>;
	/**
	 * Determine if the user is allowed to delete from the current resource
	 * @deprecated Override the resource operation for application-specific authorization.
	 */
	allowDelete(user: User, target: RequestTarget, context: Context): boolean;
	/**
	 * Start updating a record. The returned resource will record changes which are written
	 * once the corresponding transaction is committed. These changes can (eventually) include CRDT type operations.
	 */
	update(updates: Record & RecordObject, fullUpdate: true): any;
	update(updates: Partial<Record & RecordObject>, target?: RequestTarget): any;
	update(target: RequestTarget, updates?: any): any;
	/**
	 * Save any changes into this instance to the current transaction
	 */
	save(): any;
	addTo(property: any, value: any): void;
	subtractFrom(property: any, value: any): void;
	getMetadata(): Entry;
	getRecord(): any;
	getChanges(): any;
	_setChanges(changes: any): void;
	setRecord(record: any): void;
	invalidate(target: RequestTargetOrId): void | Promise<void>;
	_writeInvalidate(id: Id, partialRecord?: any, options?: any): void | Promise<void>;
	_writeRelocate(id: Id, options: any): void | Promise<void>;
	/**
	 * Acquire an exclusive lock on this record (or on `target`'s) and return it ready for updates
	 * (harper#483, Phase 0: exclusive across every worker thread of this node). The lock is held
	 * in process memory and does not write a lock record or audit entry. A lock admitted above the
	 * local clock within `storage.maxLockClockSkew` may persist an issuance ceiling so a restart
	 * cannot reuse a key; admission farther ahead fails with `LockUnavailableError` until wall time
	 * catches up. Admission can raise the current transaction timestamp to the admitted version; a
	 * claimed version can also put this node's local write clock ahead of wall time until it catches
	 * up. Phase 0 contract: lock() is mutually exclusive with other lock() calls on the same key;
	 * plain writes (put/patch/delete/create) are never gated or blocked. The generation expires after
	 * `lease` if it is never released.
	 *
	 * Transaction-scoped (default): write through the returned record (or the table's static verbs
	 * in the same transaction), and the commit or abort releases it. `{ hold: true }`: the lock
	 * outlives the transaction; write through the returned record and release with `unlock()`, or
	 * let the lease expire.
	 *
	 * Lock first, then write: a transaction that already has an uncommitted write to the record is
	 * refused with 409, since that write was not made under the lock. Changes set on the instance
	 * before `lock()` without staging a write (`update()`, `addTo()`) are discarded, since the lock
	 * reloads the record.
	 *
	 * One commit in flight per lock: outside `transaction()` each write through the lock commits on its
	 * own, so await one before issuing the next. A write issued while an earlier one through the same
	 * lock is still committing is refused with 409 (the lock stays usable, and outside `transaction()` so
	 * do the instance's pending changes), as is a write to the locked record from the pre-commit hook of its own commit.
	 * A pre-commit hook awaits or catches its writes; an ignored refusal is an unhandled rejection.
	 *
	 * Inside `transaction()`, while the scope's own `commit()` is in flight, re-locking a transaction-scoped lock
	 * through the instance holding it, or upgrading it to a hold through any instance, is refused with 409: that
	 * commit releases the lock, so await it, then call `Table.lock()` again. A hold stays re-entrant, and so does a
	 * scoped lock for that commit's own pre-commit hook unless it asks for a hold. A `lock()`
	 * after a mid-scope commit made while a read iterator was open is refused too, as is one from a pre-commit hook
	 * whose commit already committed the record's database, or whose transaction's final commit released the context.
	 */
	lock(target?: RequestTargetOrId | RecordLockOptions, options?: RecordLockOptions): Promise<any>;
	/**
	 * Release the lock this instance holds. Resolves true when this call cleared the native key lock.
	 * Works for both held (`{ hold: true }`) and transaction-scoped locks. After unlock() the
	 * instance is no longer lock-writable; writes through it require a fresh lock.
	 */
	unlock(): Promise<boolean>;
	/**
	 * Store the provided record data into the current resource. This is not written
	 * until the corresponding transaction is committed.
	 */
	put(
		target: RequestTarget,
		record: Record & RecordObject
	): void | (Record & Partial<RecordObject>) | Promise<void | (Record & Partial<RecordObject>)>;
	create(
		target: RequestTargetOrId,
		record: Partial<Record & RecordObject>
	): void | (Record & Partial<RecordObject>) | Promise<Record & Partial<RecordObject>>;
	patch(
		target: RequestTarget,
		recordUpdate: Partial<Record & RecordObject>
	): void | (Record & Partial<RecordObject>) | Promise<void | (Record & Partial<RecordObject>)>;
	_writeUpdate(id: Id, recordUpdate: any, fullUpdate: boolean, options?: any): any;
	delete(target: RequestTargetOrId): Promise<boolean>;
	_writeDelete(id: Id, options?: any): MaybePromise<boolean>;
	search(target: RequestTarget): AsyncIterable<Record & Partial<RecordObject>>;
	subscribe(request: SubscriptionRequest): Promise<AsyncIterable<Record>>;
	doesExist(): boolean;
	/**
	 * Publishing a message to a record adds an (observable) entry in the audit log, but does not change
	 * the record at all. This entries should be replicated and trigger subscription listeners.
	 */
	publish(target: RequestTarget, message: Record, options?: any): void | Promise<void>;
	_writePublish(id: Id, message: any, options?: any): void | Promise<void>;
	validate(record: any, patch?: boolean): void;
	getUpdatedTime(): number;
	[ASSERT_TRACKED_WRITABLE](generation?: WriteGeneration): void;
	[GET_TRACKED_WRITE_GENERATION](): WriteGeneration;
	post(target: RequestTargetOrId, newRecord: Partial<Record & RecordObject>): Promise<Record & Partial<RecordObject>>;
	get isCollection(): boolean;
	connect(
		target: RequestTarget,
		incomingMessages: IterableEventQueue<Record>
	): AsyncIterable<Record> | Promise<AsyncIterable<Record>>;
	getId(): Id;
	getContext(): Context | SourceContext;
	getCurrentUser(): User | undefined;
}

interface TableResourceClass {
	new <Record extends object = any>(identifier: Id, source: any): TableResourceInstance<Record>;
	prototype: TableResourceInstance;
	name: any;
	primaryStore: any;
	storageEngine: StorageEngine;
	storageGeneration: any;
	/** Undefined for a table that predates the stamps. */
	createdTime: number | undefined;
	isBranch: boolean;
	auditStore: any;
	primaryKey: any;
	tableName: any;
	tableId: any;
	indices: any;
	derivedIndexRuntime:
		| {
				close(dropping?: boolean): Promise<void>;
				fullTextDefinitions?(): readonly FullTextDefinition[];
				matchesCurrent?(): boolean;
				restoreAfterFailedDrop?(): TableResourceClass['derivedIndexRuntime'];
				retireAfterConfirmedDrop?(definitions?: readonly Pick<FullTextDefinition, 'name'>[]): Promise<boolean>;
				completeDrop?(dropped?: boolean): void;
		  }
		| undefined;
	audit: any;
	fullTextIndexes: FullTextDefinition[];
	get fullTextFields(): readonly string[];
	set fullTextFields(names: readonly string[]);
	assertFullTextSelection(select: unknown, sort?: any): void;
	assertFullTextRecordField(name: unknown): void;
	_readDenial(path: readonly any[], user: User, target?: RequestTarget, index?: number): ReadDenial | undefined;
	_authorizeRelatedSelection(property: any, user: User, checkPermission: any, context: Context): any;
	_authorizeSelectedRelationships(select: any[], user: User): any[];
	_referencesRelationship(target: RequestTarget): boolean;
	_readableAttributes(user: User): ReadonlySet<string> | null | undefined;
	_readableInFull(user: User, target?: RequestTarget): boolean;
	_inReadAdmission<T>(authorize: () => T): T;
	_proveReadableInFull(): any;
	_copyUnlistedAttributes(record: any, selected: any): void;
	readonly hasRelationships: boolean;
	isFullTextSearchEntryCurrent(entry: Entry): boolean;
	fullTextQueryIndexes: {
		[name: string]: {
			customIndex: unknown;
		};
	};
	hasFullTextQueryIndexes: boolean;
	fullTextIndexGenerations: FullTextIndexGenerations;
	fullTextIndexRetirements: string[];
	hasCurrentFullTextIndexRetirements(names: readonly string[]): boolean | Promise<boolean>;
	completeFullTextIndexRetirements(names: readonly string[]): void | Promise<void>;
	databasePath: any;
	databaseName: any;
	attributes: Attribute[];
	description: any;
	properties: Record<string, JsonSchemaFragment>;
	required?: readonly string[];
	hidden: any;
	cacheControl: any;
	rowAccess: CompiledRowAccess | undefined;
	setRowAccess(definition: RowAccessDefinition | null | undefined): void;
	_rowScope(context: any, kind: 'read' | 'write'): BoundRowAccess;
	_rowPredicate(context: any, kind: 'read' | 'write'): ((record: any) => boolean) | undefined;
	_rowAccessFor(context: any, kind: 'read' | 'write'): { scope: BoundRowAccess; predicate?: (record: any) => boolean };
	_rowWriteCheck(context: any): ((existing: any, next: any) => void) | undefined;
	_refuseScopedRelationships(select: any, context: any): void;
	_refuseScopedConditionPaths(conditions: any[], sort: any, context: any): void;
	_wildcardOmissions(context: any): Set<string> | undefined;
	_reachesGuardedRelationship(): boolean;
	outputSchemas:
		| {
				[verb: string]: JsonSchemaFragment;
		  }
		| undefined;
	mcp:
		| {
				annotations?: {
					[verb: string]: any;
				};
		  }
		| undefined;
	replicate: any;
	sealed: any;
	splitSegments: any;
	createdTimeProperty: Attribute;
	updatedTimeProperty: Attribute;
	propertyResolvers: any;
	enumerableRelationDefs: any;
	userResolvers: {};
	userEmbedders: {
		[name: string]: Embedder;
	};
	userSetEmbedders: Set<string>;
	embedAttributes: EmbedAttribute[];
	userDeciders: {
		[name: string]: Decider;
	};
	userSetDeciders: Set<string>;
	decideAttributes: DecideAttribute[];
	source?: any;
	sourceOptions: any;
	intermediateSource: boolean;
	getResidencyById: (id: Id) => number | void;
	readonly residency: Readonly<ResidencyPolicy> | undefined;
	_setResidencyPolicy(policy: ResidencyPolicy): void;
	_adoptCatalogExpiration(expiration?: number, eviction?: number, expiryScan?: boolean): void;
	_armCleanupScan(): void;
	getResidencySlot(id: Id, record?: object): number;
	getRecordResidency(entry: Partial<Entry>): readonly string[] | undefined;
	get expirationMS(): any;
	get evictionMS(): any;
	dbisDB: any;
	schemaDefined: any;
	/**
	 * This defines a source for a table. This effectively makes a table into a cache, where the canonical
	 * source of data (or source of truth) is provided here in the Resource argument. Additional options
	 * can be provided to indicate how the caching should be handled.
	 */
	sourcedFrom(source: any, options: any): any;
	get isCaching(): any;
	/** Indicates if the events should be revalidated when they are received. By default we do this if the get
	 * method is overriden */
	get shouldRevalidateEvents(): boolean;
	/**
	 * Gets a resource instance, as defined by the Resource class, adding the table-specific handling
	 * of also loading the stored record into the resource instance.
	 * @param resourceOptions An important option is ensureLoaded, which can be used to indicate that it is necessary for a caching table to load data from the source if there is not a local copy of the data in the table (usually not necessary for a delete, for example).
	 */
	getResource<Record extends object = any>(
		target: RequestTarget,
		request: Context,
		resourceOptions?: any
	): Promise<TableResourceInstance<Record>> | TableResourceInstance<Record>;
	_updateResource(resource: any, entry: any): void;
	getNewId(): any;
	/**
	 * Set TTL expiration for records in this table. On retrieval, record timestamps are checked for expiration.
	 * This also informs the scheduling for record eviction.
	 * @param opts Time in seconds until records expire, or an options object with `expiration`, `eviction`,
	 * and `scanInterval` (all in seconds, all optional). Number form preserves any previously configured
	 * eviction/scanInterval; object form replaces all three, unless it names only the replica options. An internal schema ownership-only call with
	 * none of those values preserves the settings already loaded from the catalog.
	 * Either form then scans for expired records every `scanInterval`, or a quarter of expiration + eviction
	 * when none is configured.
	 */
	setTTLExpiration(
		opts:
			| number
			| {
					expiration?: number;
					eviction?: number;
					scanInterval?: number;
					replicaExpiration?: number;
					replicaRefreshFraction?: number;
					fromSchema?: boolean;
					isolatedApplicationOwner?: boolean;
			  }
	): void;
	getResidencyRecord(id: Id): any;
	/**
	 * Set the nodes that store each record in full; other nodes keep an indexed stub. The node that makes a
	 * write is added to the list and keeps the full record, unless the write is a patch onto a stub it holds.
	 * Call with no function to restore the default.
	 */
	setResidency(getResidency?: (record: object, context: Context) => ResidencyDefinition): void;
	setResidencyById(getResidencyById?: (id: Id) => number | void): void;
	getResidency(record: object, context: Context): number | void | string[];
	/**
	 * Turn on auditing at runtime
	 */
	enableAuditing(): void;
	/**
	 * Coerce the id as a string to the correct type for the primary key
	 */
	coerceId(id: string): number | string;
	/**
	 * A branch's Table classes deliberately carry the BASE's logical database name so an
	 * application's schema and code resolve unchanged (harper#643). That makes every schema
	 * mutation resolve against the global catalog — a `dropTable()` through a branch would delete
	 * the live base table. Reads and writes are per-branch and unaffected; DDL is refused until a
	 * branch owns a schema identity of its own.
	 */
	assertSchemaMutable(operation: string): void;
	/**
	 * `localOnly`: a drop the caller asked not to replicate leaves no drop marker for peers. `peer`: a peer's drop,
	 * which never retires a `replicate: false` table and, with `droppedTime`, only a generation created before it.
	 * Resolves false when nothing was dropped.
	 */
	dropTable(options?: { droppedTime?: number; localOnly?: boolean; peer?: boolean }): Promise<boolean>;
	/**
	 * Keep a record fetched from a resident as a local replica of the stub `existingEntry`; resolves true when stored.
	 * Optional-cache callers must handle synchronous admission errors as well as rejected commits.
	 */
	_storeReplica(existingEntry: Entry, entry: Entry & { originNode?: string; fullWriteHead?: number }): Promise<boolean>;
	/**
	 * Evicting a record will remove it from a caching table. This is not considered a canonical data change, and it is assumed that retrieving this record from the source will still yield the same record, this is only removing the local copy of the record.
	 * `observedExpiresAt` is the expiry of the entry the caller read (`null` when it had none); omitted, only the version is checked.
	 */
	evict(
		id: any,
		existingRecord: any,
		existingVersion: any,
		observedDeadline?: number | null,
		observedExpiresAt?: number | null
	): Promise<unknown>;
	/**
	 * Static entry point: `Table.lock(id, options?, context?)` — creates an instance in the given,
	 * ambient, or a fresh context and delegates to the instance lock(). This shadows Resource.static
	 * lock so that both callers share the same transaction link (required for cross-instance upgrade
	 * detection).  lock() is an in-process API with no authorization hook of its own; it is not
	 * protocol-dispatched, so no allowUpdate/allowCreate check runs on acquisition.
	 *
	 * Dropping the trailing `context` leaks the key: the bare `{}` fallback is an
	 * ImmediateTransaction, which releases no record locks.
	 */
	lock(target?: RequestTargetOrId | RecordLockOptions, options?: RecordLockOptions, context?: any): Promise<any>;
	operation(operation: any, context: any): any;
	/** @internal */
	_prepareRelationshipSelection(
		attribute: any,
		context: any,
		filtered?: any,
		ensureLoaded?: boolean
	): (record: any, entry?: any, isSync?: boolean) => any;
	/** @internal */
	_prepareQueryConditions(
		conditions: any,
		operator: any,
		target: any,
		context: any,
		nested?: boolean
	): { conditions: any; includeFullTextHighlights: boolean };
	/** @internal */
	_assertNestedReadAccess(name: any, context: any, target: any): void;
	/**
	 * This is responsible for ordering and select()ing the attributes/properties from returned entries
	 */
	transformToOrderedSelect(
		entries: any[],
		select: (string | SubSelect)[],
		sort: Sort,
		context: Context,
		readTxn: any,
		transformToRecord: Function,
		canSkip?: boolean,
		closeScans?: (() => void)[]
	): any;
	/**
	 * This is responsible for select()ing the attributes/properties from returned entries
	 * @param rowFilter explicit row predicate applied to the record actually being
	 * returned — i.e. AFTER any caching-source revalidation replaces a stale local copy — so an
	 * authorization verdict can't be made on bytes that differ from what the caller receives.
	 * @param includeExpired when true, a row past its TTL but not yet swept is treated as a live
	 * match rather than gone (used by the SQL engine's UPDATE/DELETE row-finder).
	 * @param sort post-ordering owned by this selection
	 */
	transformEntryForSelect(
		select: any,
		context: any,
		readTxn: any,
		filtered: any,
		ensure_loaded?: any,
		canSkip?: any,
		rowFilter?: any,
		includeExpired?: any,
		sort?: any
	): (entry: Entry) => any;
	/**
	 * Subscribe on one thread unless this is a per-thread subscription
	 */
	subscribeOnThisThread(workerIndex: any, options: any): boolean;
	/**
	 * Write a single table-reload marker for this table (harper-pro#489): a LOCAL_ONLY audit entry of
	 * type 'reload' with no record, committed in its own transaction. Subscribers driven off the audit
	 * stream — hdb_nodes peer discovery and hdb_certificate CA install — treat it as "this table was
	 * bulk-reloaded, re-read it". It is needed after a copyApply base copy, whose per-row snapshot rows
	 * carry no audit entry, so the per-row events those subscribers rely on never fire. The marker is
	 * never replicated (its LOCAL_ONLY bit makes the send path skip it without decoding the
	 * peers-may-not-know type), and a lost marker self-heals on restart because each subscriber re-scans
	 * the table when it (re)subscribes.
	 */
	writeReloadMarker(context?: any): void;
	/**
	 * Write one cluster record-lock control entry (harper#483 Phase 1). Not local-only: replicating
	 * it IS the send.
	 *
	 * `recordId` must stay null. An entry carrying the locked key would share
	 * `(version, tableId, recordId, nodeId)` with the holder's own first write, which is stamped at
	 * exactly `ts_R`, and `RocksTransactionLogStore.getSync` answers with the FIRST entry at a
	 * timestamp and key — so `_writeUpdate`'s keyed dedup would find this one and drop that write.
	 * The payload goes in as bytes rather than through `recordUpdater`, which would run it through
	 * schema projection and the table's shared structure dictionary.
	 */
	writeLockControlEntry(entry: LockControlEntry): Promise<number | undefined>;
	/**
	 * The coordinator that holds this node's admissions, transport or not. Releasing and registering
	 * go here rather than through `lockCoordinator`, which answers undefined while a transport is
	 * momentarily unregistered — and a release dropped on that answer leaves the key's home holding
	 * its grant until the delegation's own deadline.
	 */
	get admittingCoordinator(): LockCoordinator | undefined;
	/**
	 * This table's cluster lock coordinator, created on first use and only while a transport is
	 * registered for the database. Nothing is allocated on the Phase 0 path.
	 */
	get lockCoordinator(): LockCoordinator | undefined;
	addAttributes(attributesToAdd: Attribute[]): Promise<any>;
	removeAttributes(names: string[]): Promise<any>;
	stripAttributeValues(names: string[]): Promise<void>;
	/**
	 * Get the size of the table in bytes (based on amount of pages stored in the database)
	 */
	getSize(): number;
	/** Sizes of this table's durable record-structure dictionaries. */
	getStructureCounts(): StructureCounts | undefined;
	getAuditSize(): number;
	/**
	 * Get available/free/size storage stats for the table's underlying volume. Async because
	 * this may need to read quota-status.json (#1976); getSize/getAuditSize stay sync because
	 * they only read in-memory store stats.
	 */
	getStorageStats(): Promise<StorageSpaceStats>;
	getRecordCount(options?: any): Promise<
		| {
				recordCount: number;
				estimatedRange?: undefined;
		  }
		| {
				recordCount: number;
				estimatedRange: number[];
		  }
	>;
	/**
	 * Read the last complete cleanup tally on eligible indexed tables, or scan primary flags for an exact count.
	 */
	getReplicaStats(options?: { exactCount?: boolean }): Promise<ReplicaStats | undefined>;
	/**
	 * When attributes have been changed, we update the accessors that are assigned to this table
	 */
	updatedAttributes(): void;
	setComputedAttribute(attribute_name: any, resolver: any): void;
	/**
	 * Indexed computed attributes whose resolver this thread does not have: one an application assigns
	 * with `setComputedAttribute` exists only on threads that ran the application.
	 */
	unresolvedComputedIndexes(): string[];
	residesOnSubset(): boolean;
	requiresApplicationCodeToReplicate(): boolean;
	/**
	 * Override the default embedder for an `@embed` attribute. Return the vector to
	 * store at `attribute_name`. The embedder receives the write payload (the fields
	 * present in the PUT/PATCH body), not the post-merge record, so multi-field
	 * concatenation only works when all source fields are in the same write.
	 */
	setEmbedAttribute(attribute_name: string, embedder: Embedder): void;
	/**
	 * Override the default decider for a `@decide` attribute. Return `{ value, probability }`
	 * to store at the attribute and its confidence attribute, or `null` to clear both. The
	 * value must be one the directive allows, and the probability is required when the
	 * directive names a confidence attribute. Like an embedder, the decider receives the write
	 * payload, not the post-merge record, and a `signal` that aborts when a sibling hook fails.
	 */
	setDecideAttribute(attribute_name: string, decider: Decider): void;
	deleteHistory(endTime?: number, cleanupDeletedRecords?: boolean): Promise<number>;
	getHistory(
		startTime?: number,
		endTime?: number
	): AsyncGenerator<
		{
			id: any;
			localTime: any;
			version: any;
			type: any;
			value: any;
			user: any;
			operation: any;
		},
		void,
		unknown
	>;
	getHistoryOfRecord(id: any): Promise<any[]>;
	clear(): any;
	/**
	 * Release everything makeTable() registered process-wide; the class must not be used afterwards. A
	 * `closing` table refuses requests as retryable, since its database reopens under a new class.
	 */
	cleanup(options?: { closing?: boolean }): void;
	closeMaintenance(deadline?: number): Promise<void>;
	resumeMaintenance(): void;
	/** @internal */
	_readTxnForContext(context: any): (LMDBReadTransaction | RocksTransaction) & {
		openTimer?: number;
		retryRisk?: number;
		isDone?: boolean;
		isCommitted?: boolean;
	};
	_txnForContext(context: any): DatabaseTransaction;
	transactions: DatabaseTransactionRecord[] & {
		timestamp: number;
	};
	path?: string;
	directURLMapping: boolean;
	loadAsInstance: boolean;
	preconditions?: boolean;
	requestContract?: Contract;
	inputSchemas?: {
		[verb: string]: {
			query?: JsonSchemaFragment;
			body?: JsonSchemaFragment;
			bodyRequired?: boolean;
		};
	};
	withSchema<Base extends new (...args: any[]) => any, const C extends Contract>(
		this: Base,
		contract: C
	): SchemaClass<Base, C>;
	get: {
		(idOrQuery: string | Id | Query, dataOrContext?: any, context?: Context): any;
		reliesOnPrototype: boolean;
	};
	put: {
		(idOrQuery: string | Id | Query, dataOrContext?: any, context?: Context): any;
		reliesOnPrototype: boolean;
	};
	patch: {
		(idOrQuery: string | Id | Query, dataOrContext?: any, context?: Context): any;
		reliesOnPrototype: boolean;
	};
	delete: {
		(idOrQuery: string | Id | Query, dataOrContext?: any, context?: Context): any;
		reliesOnPrototype: boolean;
	};
	create(idPrefix: Id, record: any, context: Context): Promise<Id>;
	create(record: any, context: Context): Promise<Id>;
	invalidate: {
		(idOrQuery: string | Id | Query, dataOrContext?: any, context?: Context): any;
		reliesOnPrototype: boolean;
	};
	post: {
		(idOrQuery: string | Id | Query, dataOrContext?: any, context?: Context): any;
		reliesOnPrototype: boolean;
	};
	update: {
		(idOrQuery: string | Id | Query, dataOrContext?: any, context?: Context): any;
		reliesOnPrototype: boolean;
	};
	connect: {
		(idOrQuery: string | Id | Query, dataOrContext?: any, context?: Context): any;
		reliesOnPrototype: boolean;
	};
	subscribe: {
		(idOrQuery: string | Id | Query, dataOrContext?: any, context?: Context): any;
		reliesOnPrototype: boolean;
	};
	publish: {
		(idOrQuery: string | Id | Query, dataOrContext?: any, context?: Context): any;
		reliesOnPrototype: boolean;
	};
	search: {
		(idOrQuery: string | Id | Query, dataOrContext?: any, context?: Context): any;
		reliesOnPrototype: boolean;
	};
	query: {
		(idOrQuery: string | Id | Query, dataOrContext?: any, context?: Context): any;
		reliesOnPrototype: boolean;
	};
	copy: {
		(idOrQuery: string | Id | Query, dataOrContext?: any, context?: Context): any;
		reliesOnPrototype: boolean;
	};
	move: {
		(idOrQuery: string | Id | Query, dataOrContext?: any, context?: Context): any;
		reliesOnPrototype: boolean;
	};
	isCollection(resource: any): any;
	parseQuery(search: any, query: any): any;
	parsePath(path: any, context: any, query: any): any;
}

/**
 * This returns a Table class for the given table settings (determined from the metadata table)
 * Instances of the returned class are Resource instances, intended to provide a consistent view or transaction of the table
 * @param options
 */
// Shallow-clone each condition entry (recursing into nested `and`/`or` groups) so
// query planning never writes through to the caller's objects (harper#1572).
// Array-form entries (`[attribute, value]`) and primitives pass through as-is;
// `chainedConditions` sub-entries are intentionally left shared: planning only
// reads them (collapsing into the parent's value/comparator), never writes them.
// Module-scoped (stateless) so it isn't re-created on every search().
// `sqlValue` marks each leaf `SQL_VALUE`, for a target the SQL engine built (sqlEngine/DESIGN.md, Pushed values).
function cloneConditions(conditions: any[], sqlValue = false): any[] {
	return conditions.map((condition) => {
		if (condition == null || typeof condition !== 'object') return condition;
		if (Array.isArray(condition)) {
			// array-form entry (`[attribute, value]`) may also carry named props
			// (comparator, estimated_count); preserve both.
			return Object.assign(condition.slice(), condition);
		}
		const copy = { ...condition };
		if (copy.conditions) copy.conditions = cloneConditions(copy.conditions, sqlValue);
		else if (sqlValue) copy[SQL_VALUE] = true;
		return copy;
	});
}

function copySelection(select) {
	if (Array.isArray(select)) {
		const copy = Object.assign([], select);
		for (let index = 0; index < copy.length; index++) copy[index] = copySelection(copy[index]);
		return copy;
	}
	if (!select || typeof select !== 'object') return select;
	const copy = { ...select };
	if (copy.select) copy.select = copySelection(copy.select);
	if (copy.sort && typeof copy.sort === 'object') copy.sort = copySelection(copy.sort);
	if (copy.next) copy.next = copySelection(copy.next);
	return copy;
}

function withIdCondition(conditions: any[], id: any): any[] {
	return id
		? [{ attribute: null, comparator: Array.isArray(id) ? 'prefix' : 'starts_with', value: id }].concat(conditions)
		: conditions;
}

function searchConditions(target: any): any[] {
	const conditions = target.conditions;
	if (!conditions) return Array.isArray(target) ? target : target[Symbol.iterator] ? Array.from(target) : [];
	if (conditions.length === undefined) return conditions[Symbol.iterator] ? Array.from(conditions) : [conditions];
	return conditions;
}

function selectRequestsProperty(select: any, propertyName: string): boolean {
	if (!select) return false;
	const selected = Array.isArray(select) ? select : [select];
	return selected.some((property) => (typeof property === 'string' ? property : property?.name) === propertyName);
}

function appendSelectProperty(select: any, propertyName: string): any[] {
	if (!Array.isArray(select)) return [select, propertyName];
	return Object.assign([...select, propertyName], select);
}

function conditionsContainFullText(entries: any[], definitions: readonly FullTextDefinition[]): boolean {
	for (const entry of entries) {
		if (isRelationshipGroup(entry)) continue;
		if (entry.conditions) {
			if (conditionsContainFullText(entry.conditions, definitions)) return true;
		} else if (
			fullTextComparatorMode(entry.comparator) &&
			typeof (entry[0] ?? entry.attribute) === 'string' &&
			definitions.some(({ name }) => name === (entry[0] ?? entry.attribute))
		)
			return true;
	}
	return false;
}
// Ambient, path-scoped cycle guard for the enumerable-struct `toJSON` serialization path. A record on
// a cyclically-enumerable table can (transitively) reference itself, which would recurse forever through
// JSON.stringify. The struct getters resolve related records by id — and without a shared cache each
// resolution decodes a fresh instance — so object-identity tracking is defeated; we key on (tableId, id).
// Only cyclic tables allocate/consult this map; acyclic-enumerable tables keep a guard-free fast path.
// Keyed by table class → set of primary keys currently on the serialization path (avoids any tableId
// stringification/collision concern).
let structSerializationVisited: Map<any, Set<any>> | null = null;
// Tables whose default projection allowRead is writing; an @enumerable edge back to one stops at its key.
let implicitProjectionPath: Set<any> | null = null;
// _readableInFull state. An admission is one request's synchronous authorization of a read, including the related
// allowRead calls for its selections and projection; results proven in it hold only for its principal. A table marked
// with the current walk is on that walk's path or already found readable there, so a revisit is a provisional success.
let readAdmissionDepth = 0;
let readAdmissionPrincipal: any;
let readableInFullAdmission = 0;
// tables whose success in the current walk rests on a table still being walked; proven once the walk succeeds
let readableInFullProvisional: any = null;
let readableInFullWalk = 0;
let readableInFullDepth = 0;
let readableInFullRevisits = 0;
// Resolve Harper records within a guarded serialization, so none escape back to an encoder that would call
// their toJSON after our path-scoped unwind and miss the cycle. Native values (Date, Buffer/typed arrays,
// ArrayBuffer, etc.) stay intact for CBOR/MessagePack.
function resolveStructForJSON(value: any): any {
	if (value == null || typeof value !== 'object') return value;
	const isRecordObject = value instanceof RecordObject;
	if (isRecordObject) {
		const toJSON = (value as any).toJSON;
		// The table-installed toJSON resolves every surfaced value through this function before returning.
		if (typeof toJSON === 'function') return toJSON.call(value);
	}
	if (Array.isArray(value)) {
		let resolvedArray: any[] | undefined;
		for (let index = 0; index < value.length; index++) {
			if (!(index in value)) continue;
			const original = value[index];
			const resolved = resolveStructForJSON(original);
			if (resolved !== original) {
				resolvedArray ??= value.slice();
				resolvedArray[index] = resolved;
			}
		}
		return resolvedArray ?? value;
	}
	const prototype = Object.getPrototypeOf(value);
	if (!isRecordObject && prototype !== Object.prototype && prototype !== null) return value;
	// Materialize eligible containers in one pass so accessors run exactly once. A RecordObject without a
	// table toJSON becomes plain response data rather than a detached record-shaped object with no entryMap metadata.
	const resolvedObject = Object.create(isRecordObject ? Object.prototype : prototype);
	for (const key of Object.keys(value)) {
		const original = value[key];
		resolvedObject[key] = resolveStructForJSON(original);
	}
	return resolvedObject;
}
/**
 * A copy of what a related record serializes to, with no relationship resolver left on it. Legacy SQL evaluates the values
 * it reads (`->`, functions that walk their argument), and a live record's relationship getters would read tables its
 * caller was never authorized for.
 */
export function relatedRecordData(value: any): any {
	if (value == null || typeof value !== 'object') return value;
	if (Array.isArray(value)) return value.map(relatedRecordData);
	const isRecordObject = value instanceof RecordObject;
	const prototype = Object.getPrototypeOf(value);
	if (!isRecordObject && prototype !== Object.prototype && prototype !== null) return value;
	const serialized = isRecordObject && typeof (value as any).toJSON === 'function';
	const source = serialized ? (value as any).toJSON() : value;
	// toJSON returns a fresh object, so only its values need copying
	const data = serialized ? source : {};
	for (const key of Object.keys(source)) {
		const copied = relatedRecordData(source[key]);
		if (key === '__proto__')
			Object.defineProperty(data, key, { value: copied, enumerable: true, writable: true, configurable: true });
		else data[key] = copied;
	}
	return data;
}
// Is `start` reachable from itself through @enumerable table-typed edges? (Includes self-loops, e.g. a
// tree table with an enumerable parent/children relationship.) Walks the per-table `enumerableRelationDefs`
// graph, resolving each definition's `.tableClass` here — this runs lazily on first serialization, by which
// point every table class is assigned (so self/forward refs whose tableClass was unset at collection time
// resolve correctly).
function detectCyclicEnumerable(start: any): boolean {
	const queue = start.enumerableRelationDefs ? [...start.enumerableRelationDefs] : [];
	const seen = new Set();
	while (queue.length) {
		const target = queue.pop()?.tableClass;
		if (!target) continue;
		if (target === start) return true;
		if (seen.has(target)) continue;
		seen.add(target);
		if (target.enumerableRelationDefs) for (const def of target.enumerableRelationDefs) queue.push(def);
	}
	return false;
}

// #section: setup-and-factory
/**
 * Identity for the apply loop's per-key write chain. Never finer-grained than the store's own key
 * identity or two writes to one record stop chaining; coarser only costs a wasted hop. Numbers and
 * bigints must go through the encoder: they share a stored key but not a `toString` (`1e21` vs `10n ** 21n`).
 */
function chainKeyForId(id: any): string {
	return typeof id === 'string' ? 's' + id : 'k' + writeKeyId(id);
}

/** Normalizes a passed `context` argument as `transactional()` does; undefined means fall back to ambient. */
function contextArgument(context: unknown): any {
	if (!context || isReleasedTransaction(context)) return undefined;
	const resolved = (context as any).getContext?.() || context;
	return resolved instanceof DatabaseTransaction ? { transaction: resolved } : resolved;
}

/** The cluster round never ran for a node-scoped handle, so no peer ever deferred to it. */
function scopeViolation(
	handle: RecordLockHandle,
	resolved: ResolvedRecordLockOptions,
	databaseName: string
): ClientError | undefined {
	if (resolved.scope !== 'cluster' || handle.clusterTsR !== undefined) return undefined;
	// The same predicate lock() fails closed on, not the transport alone: a coalesced caller re-checks
	// this after its wait, and a transport unregistered during that wait leaves the database still
	// clustered while the lookup answers undefined. Only the implicit Phase 0 case falls through.
	if (!resolved.scopeRequested && !isClusterLockRequired(databaseName) && !getClusterLockTransport(databaseName))
		return undefined;
	return new ClientError(
		'This transaction already holds a node-scoped lock on this record, so a cluster-scoped lock cannot be taken on top of it',
		409
	);
}

function rescope(resolved: ResolvedRecordLockOptions, tableReplicates: boolean): ResolvedRecordLockOptions {
	if (resolved.scopeRequested) return resolved;
	const scope = tableReplicates ? 'cluster' : 'node';
	return scope === resolved.scope ? resolved : { ...resolved, scope };
}

const retryAfterScopeCommit = Symbol('retry after the scope commit');

// The commit awaits a nested hook only through unsettled frames: work a settled hook left running is not awaited.
function isOwnCommitHook(root: DatabaseTransaction): boolean {
	for (let hook = currentCommitHook(); hook?.active; hook = hook.parent) {
		if (hook.root === root) return true;
	}
	return false;
}

/** A link that left the chain no longer reports its scope's state; the chain root does. */
function lockScopeClosure(link: DatabaseTransaction, context: unknown): Error | undefined {
	if (link.saveCommits) {
		const linkRoot = link.root ?? link;
		for (let hook = currentCommitHook(); hook; hook = hook.parent) {
			if (
				hook.active &&
				hook.root !== linkRoot &&
				hook.root.getContext() === context &&
				hook.root.scopeCommitsInFlight > 0
			)
				return new ClientError(
					"A pre-commit hook can not lock a record after its transaction's final commit released the context; lock the record before committing",
					409
				);
		}
		return;
	}
	const scope = link.leftChain ? (link.root ?? link) : link;
	if (scope.open !== TRANSACTION_STATE.CLOSED) return;
	const root = link.root ?? link;
	// ownership may already have ended with the final commit, which runs this hook
	if (root.scopeCommitsInFlight > 0 && isOwnCommitHook(root))
		return new ClientError(
			'A pre-commit hook can not lock a record whose database this commit has already committed; lock the record before committing',
			409
		);
	if (root.scopeOwned && root.closedForReadIterators)
		return new ClientError(
			'This transaction closed at a mid-scope commit made while a read iterator was open, so it can not take record locks; finish or close iterators before committing mid-scope, or lock in a new transaction()',
			409
		);
	return new ServerError('Transaction was closed while waiting for a record lock', 500);
}

function relockDuringCommitError(): ClientError {
	return new ClientError(
		"This record's lock ends with its transaction's commit, which is still in flight; await that commit, then lock the record again with Table.lock()",
		409
	);
}

function lockedChangeInOwnHookError(): ClientError {
	return new ClientError(
		"A locked record can not be changed by the pre-commit hook of its own write before the hook's first await: that write has not applied yet",
		409
	);
}

/** A lock covers only writes staged while it was held, so one acquired over a pending write would not cover it. */
function pendingWriteLockError(): ClientError {
	return new ClientError(
		'This transaction has an uncommitted write to this record; acquire the record lock before writing the record',
		409
	);
}

function transportUnavailable(databaseName: string): LockUnavailableError {
	return new LockUnavailableError(
		`Cluster-scoped record locks are not available on ${databaseName}: no record lock transport is registered`
	);
}

/** Distinguishes bare lock options from a record target (id, URL, {id:...}). */
function isPlainOptions(value: unknown): boolean {
	return (
		typeof value === 'object' &&
		value !== null &&
		!Array.isArray(value) &&
		!(value instanceof URLSearchParams) &&
		(value as any).id === undefined
	);
}

// Lets a transport push a received control entry straight to the right coordinator without
// importing Table (which would be a cycle through databases.ts).
setLockCoordinatorResolver(
	(database: string, tableName: string) => (databases as any)[database]?.[tableName]?.lockCoordinator,
	(database: string, tableName: string) => (databases as any)[database]?.[tableName]?.admittingCoordinator,
	(database: string, tableName: string) => {
		const Table = (databases as any)[database]?.[tableName];
		if (typeof Table?.writeLockControlEntry !== 'function') return undefined;
		return (entry: LockControlEntry) => Table.writeLockControlEntry(entry);
	}
);

// Valid for one synchronous notify pass, in which a key's subscribers on this thread all receive the same
// freshly decoded audit record; cleared after it so it pins no store or record once delivery is done.
let memoizedEntryAuditRecord: any;
let memoizedEntryStore: any;
let memoizedEntryId: Id;
let memoizedEntry: Entry | undefined;
function clearEntryMemo() {
	memoizedEntryAuditRecord = memoizedEntryStore = memoizedEntryId = memoizedEntry = undefined;
}
/** The live events built from an audit record for the subscriptions that share them, one per variant. */
const SHARED_LIVE_EVENTS = Symbol('sharedLiveEvents');
type SharedLiveEvent = {
	store: any;
	id: Id;
	localTime: number;
	variant: number;
	event: any;
	next: SharedLiveEvent | undefined;
};
// Field by field: spreading a stored entry or an audit record would deliver storage metadata and the audit user.
function currentRecordEvent(id: Id, entry: any) {
	return {
		id,
		localTime: entry.localTime,
		value: entry.value,
		version: entry.version,
		type: 'put',
		size: entry.size,
		fromScan: true,
	};
}
function currentEntryForAudit(store: any, id: Id, auditRecord: any): Entry | undefined {
	if (auditRecord !== memoizedEntryAuditRecord || store !== memoizedEntryStore || id !== memoizedEntryId) {
		if (memoizedEntryAuditRecord === undefined) queueMicrotask(clearEntryMemo);
		memoizedEntry = store.getEntry(id);
		memoizedEntryAuditRecord = auditRecord;
		memoizedEntryStore = store;
		memoizedEntryId = id;
	}
	return memoizedEntry;
}

/**
 * What a `Table.subscribe()` subscription's live listener shares with its replay. The listener lives as
 * long as the subscription, so it holds only this, never `subscribe()`'s own scope (the request handling,
 * the replay's state and the resource instance), which is released once the replay ends.
 */
type SubscriberState = {
	subscription: any;
	thisId: Id;
	isCollection: boolean;
	rawEvents: boolean;
	getFullRecord: boolean;
	includeSuperseded: boolean;
	allowsEvent: ((event: any) => boolean) | null;
	/** The rules version a provider principal subscribed under: a rule change ends it, and until then it gets no rows */
	rulesAtBind?: number;
	/**
	 * While the count, !omitCurrent, and non-collection branches replay older messages, real-time
	 * messages from the listener accumulate here and are drained at the end of the replay so they
	 * arrive after the replayed history, in order. The startTime branch sets this to null and
	 * uses dropDuringReplay instead — its snapshot:false cursor picks up the live tail directly.
	 */
	pendingRealTimeQueue: any[] | null;
	/**
	 * Set during the startTime audit-log replay. The cursor iterates the audit log forward with
	 * snapshot:false, which catches any commits that land during yield points; dropping in the
	 * listener avoids duplicate delivery.
	 */
	dropDuringReplay: boolean;
	/** Coalescing guards for the reload re-snapshot (harper-pro#495), driven from the listener. */
	reloadResnapshotRunning: boolean;
	reloadResnapshotPending: boolean;
	/** A re-snapshot waits for the history or snapshot in progress, whose older values would overwrite it. */
	reloadPending: boolean;
	reportingProgress: boolean;
	resendsReloadInBand: boolean;
	endsAtReload: boolean;
	/** A reload marker or a failed live event ends the subscription, since a later position would pass it. */
	closesOnGap: boolean;
	queueLimit: number;
	/** Events sent through `sendSubscriptionEvent`: while it replays, less what is queued, what the consumer took. */
	replaySent: number;
	/** How far live events held during the replay have outrun what the consumer took, as of `pendingTaken`. */
	pendingLag: number;
	pendingTaken: number;
};

type ProgressState = {
	requestedStartTime: number | undefined;
	resuming: boolean;
	collection: boolean;
	/** A checkpoint resume's plan, and the scalar shadow just below its lowest boundary. */
	plan: ResumePlan | undefined;
	planFloor: number | undefined;
	checkpointScopeId: string;
	filtersWithoutKey: boolean;
	/**
	 * Sampled once the subscription was registered: a reload marker appended before that raised it first, and
	 * one appended later reaches the listener. No position at or below it is issued.
	 */
	unresumableThrough: number;
	live: boolean;
	floor: number | undefined;
	/** A resumed replay left committed entries to live delivery, so its floor stays at the requested start. */
	replayLeftEntriesToLive: boolean;
	/**
	 * [ordinal, key] pairs in send order, for events sent below a key sent before them: one can wait in the
	 * queue behind deliveries of higher keys. A sliding-window minimum: an entry a later, lower one follows is
	 * dropped, since it leaves the window first, so the lowest is always at `lateHead`.
	 */
	lateSends: number[];
	lateHead: number;
	highestSent: number;
	/** The queue's own send(), which the tracking send() hands each event to. */
	queueSend: (event: any) => boolean;
	/** With `checkpointInterval`: sends a `checkpoint` event through the queue if a boundary advanced. */
	emitCheckpoint?: () => void;
};

function isSubscriptionActive(subscription: any): boolean {
	return !subscription.closed && Boolean(subscription.subscriptions);
}

/**
 * A reload an in-band consumer is re-sent ends its positions: the copy also removed rows without a history, which
 * the re-send cannot report, so a resume must send the client back to resynchronize rather than pass the marker.
 */
function fenceReload(state: SubscriberState, markerKey: number) {
	if (!state.resendsReloadInBand) return;
	const { subscription } = state;
	subscription.unresumableThrough = Infinity;
	const progress: ProgressState | undefined = subscription.progressState;
	if (progress) {
		progress.unresumableThrough = Infinity;
		progress.emitCheckpoint = undefined;
		subscription.send = progress.queueSend;
	}
	// during a replay the frame is one more event its reader takes, which the replay's lag is credited from
	if (subscription.send({ type: 'checkpoint', reloadedAt: markerKey }) && state.pendingRealTimeQueue)
		state.replaySent++;
}

function failSubscription(subscription: any, error: any) {
	if (subscription.closed) return;
	harperLogger.error?.('Error in real-time subscription:', error);
	try {
		subscription.close(error);
	} catch (listenerError) {
		harperLogger.error?.('Error in real-time subscription listener:', listenerError);
	}
}

// A write folded into a newer version by out-of-order resequencing is listed in the record's
// additionalAuditRefs until the next in-order write replaces the record.
function wasMergedInto(entry: any, txnLogKey: number, nodeId: number) {
	return Boolean(
		entry.metadataFlags & VERSION_REUSED &&
		entry.additionalAuditRefs?.some(
			(ref: { version: number; nodeId?: number }) => ref.version === txnLogKey && (ref.nodeId ?? 0) === nodeId
		)
	);
}

// a rule change ends a provider principal's subscription at its next event, before the recheck does and before the old
// rule filters it, so a narrowed rule sends nothing it no longer admits and a widened one skips no row. A resume that
// restarts from a time rather than a checkpoint (whose key includes the bound scope) can still pass a row
function rulesMoved(state: SubscriberState, event: any): boolean {
	return (
		state.rulesAtBind !== undefined &&
		event.type !== 'end_txn' &&
		event.type !== 'reload' &&
		rowAccessRulesVersion() !== state.rulesAtBind
	);
}

function subscriptionEventFilter(
	state: SubscriberState,
	rowFilter: Function | undefined,
	eventFilter: Function | undefined,
	subContext: any,
	rowScoped = false
): (event: any) => boolean {
	const evaluateFilter = (filter: Function, value: any, name: string): boolean => {
		try {
			const decision = filter(value, subContext);
			if (decision != null && typeof decision.then === 'function') {
				decision.then(undefined, () => {});
				throw new ClientError(`${name} must be synchronous`);
			}
			return Boolean(decision);
		} catch (error) {
			failSubscription(state.subscription, error);
			return false;
		}
	};
	return (event: any): boolean => {
		if (event.type === 'end_txn' || event.type === 'reload') return true;
		if (event.value != null) freezeRecord(event.value);
		if (eventFilter && !evaluateFilter(eventFilter, frozenRecordView(event), 'eventFilter')) return false;
		const hasAuthoritativeRow =
			!state.rawEvents && (event.type === 'put' || event.type === 'invalidate') && event.value != null;
		if (!rowFilter) return true;
		// a @rowAccess scope admits only an event with a row to check, whatever an application filter accepts
		if (!hasAuthoritativeRow) return !rowScoped && Boolean(eventFilter);
		return evaluateFilter(rowFilter, event.value, 'rowFilter');
	};
}

// the log store ends a failed or corrupt log's iteration quietly and records it on the range
function unreadableLogRefusal(range: any): Error | undefined {
	if (range.failedLogs?.size || range.corruptFrameStop?.breaks) {
		return new ResumeHistoryUnavailableError(UNREADABLE_LOG_REFUSAL);
	}
}

function resumeRefusal(auditStore: any, generationId: string | undefined, cursor: number): Error | undefined {
	// no generation to compare (checkRetention): every prune raises the audit floor before it removes anything, and
	// the cursor is exclusive, so a floor on the next key has removed nothing after it
	if (generationId === undefined)
		return cursor >= positionBefore(getAuditFloor(auditStore)) ? undefined : new ResumeHistoryUnavailableError();
	if (isResumablePosition(auditStore, generationId, cursor)) return;
	return getDatabaseGeneration(auditStore)?.id === generationId
		? new ResumeHistoryUnavailableError()
		: new DatabaseGenerationChangedError();
}

/**
 * Where this node's history of a table begins, for a position another node may have issued: the start of its
 * database generation, the table's creation here, a copy bound, above which a copy wrote rows with no history, or
 * the copy fence, below which a copy skipped the log. A bound or fence that cannot be read is an unknown start.
 */
function portableHistoryStart(table: any): number {
	const generation = getDatabaseGeneration(table.auditStore);
	if (!generation) return Infinity;
	let start = generation.epoch;
	try {
		// the class on this thread may predate a stamp another thread wrote
		const createdTime = catalogCreatedTime(table) ?? table.createdTime;
		if (createdTime > start) start = createdTime;
		const copied = readCopyHistoryStart(table.dbisDB, table.primaryStore?.rootStore);
		if (copied > start) start = copied;
	} catch (error) {
		harperLogger.warn?.(`Could not read where the history of ${table.tableName} begins on this node`, error);
		return Infinity;
	}
	return start;
}

function projectPlainValue(transformCache: Map<any, (value: any) => any>, attribute: any, value: any) {
	let transform = transformCache.get(attribute);
	if (!transform) {
		transform = nestedSelectTransform(attribute, undefined);
		transformCache.set(attribute, transform);
	}
	return transform(value);
}
const entryOf = (_resource: unknown, entry: Entry | undefined) => entry;

export function makeTable(options): TableResourceClass {
	const {
		primaryKey,
		indices,
		tableId,
		tableName,
		primaryStore,
		databasePath,
		databaseName,
		auditStore,
		schemaDefined,
		dbisDB: dbisDb,
		sealed,
		splitSegments,
		replicate,
		description,
		hidden,
		cacheControl,
		isBranch,
		fullTextIndexes = [],
		fullTextFields = [],
		fullTextIndexGenerations = Object.create(null),
		fullTextIndexRetirements = [],
	} = options;
	let declaredFullTextFields: readonly string[] = Object.freeze([...fullTextFields]);
	let fullTextFieldNames = fullTextFields.length > 0 ? new Set<string>(fullTextFields) : undefined;
	const tableRootStore = primaryStore.rootStore;
	const tableRootPath = tableRootStore.path;
	registerResidencyRoot(databaseName, tableRootStore, !!options.residency);
	let { expirationMS: expirationMs, evictionMS: evictionMs, audit, trackDeletes } = options;
	if (!audit) revokeOwnLogWhole(tableRootStore);
	const isRocksDB = primaryStore instanceof RocksDatabase;
	let residencyPolicy: Readonly<ResidencyPolicy> | undefined =
		options.residency && normalizeResidencyPolicy(options.residency);
	let calculateResidencySlot = residencyPolicy && compileResidencyPolicy(residencyPolicy);
	let replicaExpirationMs = isRocksDB ? (options.replicaExpirationMS ?? DEFAULT_REPLICA_EXPIRATION_MS) : 0;
	let replicaRefreshFraction = options.replicaRefreshFraction ?? DEFAULT_REPLICA_REFRESH_FRACTION;
	const replicaRefreshCheckedAt = new Map<Id, number>();
	const replicaRefreshCheckedAtComposite = new Map<string, number>();
	let replicaEvictionArmed = false;
	let replicaSweepGeneration = 0;
	let replicaTimerPhase: number | undefined;
	let replicaTableKnown = false;
	let nextReplicaReclaimKey: Id | undefined;
	// shared across this node's threads: [0] replica admissions, [1] whether the owner's sweep is armed;
	// a store on any thread wakes the sweep when [1] is 0
	let replicaSweepState: Int32Array | undefined;
	let replicaStatsState: BigInt64Array | undefined;
	let recordScanInterval = 0;
	const replicaRefreshInFlight = new Set<Id>();
	const replicaRefreshInFlightComposite = new Set<string>();
	// Set when the TTL exists only on this thread: either application code configured it at runtime, or
	// an isolated application's schema was declared here. Hydrating persisted metadata does not set it:
	// dedicated workers open unrelated shared tables too, whose scan remains owned by the pool.
	let ttlOwnedByThread = false;
	// Which part of the TTL in effect application code set, rather than a schema: a declaration with no
	// TTL keeps that part and clears the rest. The number form sets only the expiration.
	let applicationTtl: 'none' | 'expiration' | 'all' = 'none';
	let ttlDeclaredBySchema = false;
	let ttlFromLoad = false; // true only around a catalog load's setTTLExpiration call
	evictionMs ??= 0;
	// Eviction without explicit expiration means expiration:0. Apply at construction so
	// describe_all sees it on every worker, not just ones that ran setTTLExpiration.
	if (evictionMs > 0 && expirationMs === undefined) expirationMs = 0;
	let { attributes, properties }: { attributes: Attribute[]; properties?: Record<string, JsonSchemaFragment> } =
		options;
	if (!attributes) attributes = [];
	if (!properties) properties = projectAttributesToProperties(attributes);
	const isResidencyMapTable = databaseName === 'system' && tableName === RESIDENCY_MAP_TABLE;
	const updateRecord = recordUpdater(primaryStore, tableId, auditStore, retainedAuditBlobFiles);
	// Created on first cluster-scoped lock() or first arriving control entry, and only while a
	// transport is registered for this database.
	let lockCoordinator: LockCoordinator | undefined;
	let warnedNullSourcePut = false; // latched: one warn per table per worker (see _writeUpdate)
	let warnedFutureSourceVersion = false; // likewise (see getFromSource)
	let lastIssuanceFailureWarn = -Infinity;
	let lastSourceFillWaitersWarn = -Infinity;
	let sourceLoad: any; // if a source has a load function (replicator), record it here
	let hasSourceGet: any;
	let sourceFills: Map<unknown, SourceFill> | undefined;
	let primaryKeyAttribute: Attribute | undefined;
	let lastEvictionCompletion: Promise<void> = Promise.resolve();
	const maintenanceCommits = new Set<Promise<unknown>>();
	let maintenanceClosed = false;
	let droppingTable = false;
	// Writes whose put to the source the cache entry of their key does not reflect yet, by key stripe, for every
	// thread of the process. While a key is counted, its entry is no base for a write (`sourceWriteBase`).
	let pendingSourceWrites: Int32Array | undefined;
	const ownPendingSourceWrites = new WeakMap<object, Map<number, number>>();
	let createdTimeProperty: Attribute | undefined,
		updatedTimeProperty: Attribute | undefined,
		expiresAtProperty: Attribute | undefined;
	for (const attribute of attributes) {
		if (attribute.assignCreatedTime || attribute.name === '__createdtime__') createdTimeProperty = attribute;
		if (attribute.assignUpdatedTime || attribute.name === '__updatedtime__') updatedTimeProperty = attribute;
		if (attribute.expiresAt) expiresAtProperty = attribute;
		if (attribute.isPrimaryKey) primaryKeyAttribute = attribute;
	}
	// Copies rather than assigns: the merge onto no record can return the caller's delta itself.
	function completeCreatedRecord(record: any, id: Id, version: number) {
		const missingKey = primaryKey && record[primaryKey] == null;
		const missingCreatedTime = createdTimeProperty && record[createdTimeProperty.name] == null;
		if (!missingKey && !missingCreatedTime) return record;
		const completed = { ...record };
		if (missingKey) completed[primaryKey] = id;
		if (missingCreatedTime) completed[createdTimeProperty.name] = timestampValue(createdTimeProperty, version);
		return Object.freeze(completed);
	}
	function stampRecordTimes(record: any, base: Partial<Entry> | undefined, version: number, fullUpdate: boolean) {
		if (updatedTimeProperty) record[updatedTimeProperty.name] = timestampValue(updatedTimeProperty, version);
		if (!createdTimeProperty) return;
		// a cache stub without a created time was never stored; a residency stub's record lives on its residents
		if (
			base?.value &&
			(!(base.metadataFlags & INVALIDATED) || base.residencyId || base.value[createdTimeProperty.name] != null)
		) {
			if (fullUpdate || record[createdTimeProperty.name])
				record[createdTimeProperty.name] = base.value[createdTimeProperty.name];
		} else record[createdTimeProperty.name] = timestampValue(createdTimeProperty, version);
	}
	const tableGeneration = options.storageGeneration ?? (primaryKeyAttribute as any)?.generation;
	const createdTime: number | undefined = options.createdTime ?? (primaryKeyAttribute as any)?.createdTime;
	let deleteCallbackHandle: { remove: () => void };
	let prefetchIds = [];
	let prefetchCallbacks = [];
	let untilNextPrefetch = 1;
	let nonPrefetchSequence = 2;
	let cleanupInterval = DEFAULT_CLEANUP_INTERVAL;
	let cleanupPriority = 0;
	let lastCleanupInterval: number | undefined;
	let cleanupForExpiry = false;
	let cleanupTimer: NodeJS.Timeout | undefined;
	// a reclamation pass awaits a scheduled cleanup, which only settles from its timer
	const pendingCleanupResolvers = new Set<() => void>();
	let disposed = false;
	let constructed = false;
	// true once a table-level expiration/eviction/scanInterval has armed the periodic cleanup scan at setup
	let expirationScanScheduled = false;
	// rows stamped under a TTL since cleared keep their expiry, so their (daily) scan outlives the TTL
	let retainExpiryScan = Boolean(options.expiryScan);
	// set on the first expiring write so the unscheduled-expiration warning is evaluated at most once per table
	let expirationWarningChecked = false;
	let writerResidencyWarned = false;
	let staleWithoutEvictionWarned = false;
	let asyncStaleHookWarned = false;
	let propertyResolvers: any;
	const warnedUnresolvedComputed = new Set<string>();
	let hasRelationships = false;
	// a stored table permission (stable per role record version) -> that permission with the primary key's implicit grant
	let primaryKeyGranted = new WeakMap<object, any>();
	let readableAttributeSets = new WeakMap<object, ReadonlySet<string>>();
	let declaredAttributeNames: Set<string>;
	let deferComputedIndexRepair = false;
	// The resolver each declared function `from` installed, with its source hash (databases.ts); an attribute,
	// even one read from the catalog, that no longer carries that hash no longer has that function.
	const functionFromResolvers = new Map<string, { resolver: Function; hash: string }>();
	// Attribute names surfaced by the struct `toJSON` on the default (no-select) read: everything that is
	// @enumerable, PLUS @computed attributes whose declared type is NOT a table type (scalars/objects/arrays
	// that don't resolve to another entity — harper#1484). Table-typed computed attributes and non-enumerable
	// relationships stay lazy, preserving the edge/cycle guard. `enumerableRelationDefs` holds the type
	// definitions reached by an @enumerable *table-typed* attribute — the edges that can form a cycle. We store
	// the definition (set early, during connectPropertyType) rather than its `.tableClass` (assigned later, so
	// unset for self/forward refs at collection time); `.tableClass` is resolved lazily at detection.
	let enumerableAttributeNames: string[] = [];
	const enumerableRelationDefs = new Set<any>();
	// bound row scopes and predicates by rowAccessPrincipalKey; an entry for another rowAccess is stale
	const rowAccessCache = new Map<string, { rowAccess: any; [kind: string]: any }>();
	let guardedRelationshipsFor: { generation: number; relationships: string[]; guarded?: Set<string> } | undefined;
	let guardReachFor: { generation: number; relationships: string[]; reaches: boolean } | undefined;
	let guardReachVisiting = false;
	let serializedNamesFor: { guarded: Set<string>; from: string[]; names: string[] } | undefined;
	let enumerableRelationshipNames: string[] = [];
	let readableInFullMark = 0;
	let readableInFullProvenMark = 0;
	let readableInFullProven = false;
	let nextProvisional: any = null;
	// True when the table surfaces any non-table @computed attribute. A resolver can return a live (possibly
	// cyclic) entity at runtime regardless of its declared scalar type, and the static edge graph can't see
	// it, so such a table takes the guarded serialization path rather than the raw fast path.
	let hasSurfacedComputed = false;
	const reportedResolverCollisions = new Set<string>();
	// Reached from record materialization, so it can never be the reason a record fails to load: the
	// name is marked before the log call, and a throwing log sink is swallowed.
	function reportResolverCollision(name: string) {
		if (reportedResolverCollisions.has(name)) return;
		reportedResolverCollisions.add(name);
		try {
			logger.warn?.(
				`Table "${tableName}" has a stored value under "${name}", which is a computed attribute; the stored value is being discarded and the computed value used instead`
			);
		} catch {}
	}
	type BigInt64ArrayAndMaxSafeId = BigInt64Array & { maxSafeId: number };
	let idIncrementer: BigInt64ArrayAndMaxSafeId;
	let replicateToCount;
	const databaseReplications = envMngr.get(CONFIG_PARAMS.REPLICATION_DATABASES);
	if (Array.isArray(databaseReplications)) {
		for (const dbReplication of databaseReplications) {
			if (dbReplication.name === databaseName && dbReplication.replicateTo >= 0) {
				replicateToCount = dbReplication.replicateTo;
				break;
			}
		}
	}
	const MAX_PREFETCH_SEQUENCE = 10;
	const MAX_PREFETCH_BUNDLE = 6;
	if (audit) addDeleteRemoval();
	const reclamationHandler = (priority: number) => {
		if (!(priority > 1)) nextReplicaReclaimKey = undefined;
		if (hasSourceGet || (priority > 1 && replicaEvictionArmed)) return scheduleCleanup(priority, !hasSourceGet);
	};
	let reclamationRegistered = onStorageReclamation(primaryStore.path, reclamationHandler);

	// Install the struct `toJSON` for a table that has @enumerable getters. JSON.stringify only walks own
	// enumerable props (it skips inherited getters), so without this the enumerable getters never appear.
	// The bounded enumeration (own keys + the known enumerable names) replaces the old whole-prototype-chain
	// `for..in`, which cost O(inherited enumerables) per record. On a cyclically-enumerable table it also
	// applies the path-scoped cycle guard; acyclic tables keep the cheap raw-value fast path.
	function installEnumerableToJSON(structPrototype: any, tableClass: any, hasSurfacedComputed: boolean) {
		const enumNames = enumerableAttributeNames;
		let isCyclic: boolean | undefined; // lazily resolved on first serialization (once all tables loaded)
		Object.defineProperty(structPrototype, 'toJSON', {
			configurable: true,
			value() {
				const names =
					rowAccessTableCount > 0 && enumerableRelationshipNames.length > 0 ? serializedNames(enumNames) : enumNames;
				if (isCyclic === undefined) {
					isCyclic = detectCyclicEnumerable(tableClass);
					if (isCyclic && getWorkerIndex() === 0)
						harperLogger.warn?.(
							`Table "${tableName}" has cyclically-enumerable relationships; cyclic references will be serialized as { ${primaryKey} } reference stubs. Consider removing @enumerable from one side of the cycle.`
						);
				}
				// The fast path leaves surfaced values raw for native JSON.stringify to recurse — safe only when
				// nothing surfaced can be a live entity that cycles. Statically-cyclic tables are excluded, and so
				// are tables surfacing any non-table @computed: a resolver's runtime return could be a cyclic
				// struct the static edge graph can't see, whatever its declared type. Those take the guarded path
				// so the id-keyed guard + resolveStructForJSON catch any runtime cycle.
				if (structSerializationVisited == null && !isCyclic && !hasSurfacedComputed) {
					// fast path: bounded copy, values left raw (matches the previous for..in output). `name in json`
					// treats an own stored key (already copied above) as taking precedence over its getter.
					const json = {};
					for (const key of Object.keys(this)) json[key] = this[key];
					for (const name of names) if (!(name in json)) json[name] = this[name];
					return json;
				}
				// guarded path: track (tableClass, id) on the current serialization path and fully resolve
				// nested structs so none escape back to native stringify after we unwind. All state setup lives
				// inside the try so a throw from the primaryKey getter or the id-key normalization can never leak
				// structSerializationVisited to a non-null Map for the rest of the thread's serializations.
				const isTop = structSerializationVisited == null;
				let ids: Set<any> | undefined;
				let idKey: any;
				let added = false;
				try {
					if (isTop) structSerializationVisited = new Map();
					const id = this[primaryKey];
					// Composite/array PKs and object-typed single PKs (Bytes/Uint8Array/Date/object) decode to a
					// fresh instance each read, so identity-based membership would miss the same logical record;
					// normalize any non-primitive id to a stable string key. The replacer keeps a BigInt component
					// from throwing (JSON.stringify can't serialize BigInt natively); a primitive BigInt PK stays
					// raw (Set membership is by value).
					idKey =
						id !== null && typeof id === 'object'
							? JSON.stringify(id, (_, v) => (typeof v === 'bigint' ? v.toString() : v))
							: id;
					if (id != null) {
						ids = structSerializationVisited!.get(tableClass);
						if (!ids) structSerializationVisited!.set(tableClass, (ids = new Set()));
						if (ids.has(idKey)) return { [primaryKey]: id }; // already on the path -> reference stub
						ids.add(idKey);
						added = true;
					}
					const json = {};
					for (const key of Object.keys(this)) json[key] = resolveStructForJSON(this[key]);
					for (const name of names) if (!(name in json)) json[name] = resolveStructForJSON(this[name]);
					return json;
				} finally {
					if (added) ids!.delete(idKey);
					if (isTop) structSerializationVisited = null;
				}
			},
		});
	}
	/**
	 * A write staged without appending a log entry, a conflict retry or a crash replay, stores its record from
	 * an entry appended earlier, which chains to the head read then. When the commit base has moved past it,
	 * the record's `refs` gain what the out-of-order walk needs to reach the base: its refs the entry does not
	 * carry and its head, behind this write's own head key. A put or delete entry ends every walk.
	 */
	function withRefsMissedByLoggedEntry(
		refs: Array<{ version: number; nodeId: number }> | undefined,
		id: Id,
		base: Partial<Entry> | undefined,
		ownKey: number,
		write: any,
		transaction: any,
		options: any,
		writerNodeId: number
	): Array<{ version: number; nodeId: number }> | undefined {
		if (!isRocksDB || !base) return refs;
		let previousVersion: number | undefined,
			previousNodeId: number | undefined,
			hasPreviousNodeId = false,
			covered: Array<{ version?: number; nodeId?: number }> | undefined;
		const replayed: AuditRecord | undefined = options?.auditEntry;
		if (replayed) {
			if (replayed.type === 'put' || replayed.type === 'delete') return refs;
			previousVersion = replayed.previousVersion;
			covered = replayed.previousAdditionalAuditRefs;
			if (base.version === previousVersion) {
				previousNodeId =
					replayed.previousNodeId ??
					(covered?.length ? resolveAuditHead(id, previousVersion, undefined, covered as any).nodeId : undefined);
				hasPreviousNodeId = previousNodeId !== undefined;
			}
		} else if (transaction?.isRetry && !transaction.relogOnRetry && write.loggedBase !== undefined) {
			previousVersion = write.loggedBase?.version;
			previousNodeId = write.loggedBase?.nodeId;
			hasPreviousNodeId = write.loggedBase !== null;
			covered = write.loggedBase?.additionalAuditRefs;
		} else return refs;
		const head =
			base.version === previousVersion && (!hasPreviousNodeId || (base.nodeId ?? 0) === (previousNodeId ?? 0))
				? undefined
				: resolveAuditHead(id, base.version, base.nodeId, base.additionalAuditRefs);
		const isHead = (ref: { version: number; nodeId?: number }) =>
			head !== undefined && ref.version === head.txnLogKey && (ref.nodeId ?? 0) === (head.nodeId ?? 0);
		const missed: Array<{ version: number; nodeId: number }> = [];
		for (const ref of base.additionalAuditRefs ?? []) {
			if (!isHead(ref) && (!covered || auditRefIndex(covered, ref.version, ref.nodeId ?? 0) < 0)) missed.push(ref);
		}
		if (missed.length === 0 && !head) return refs;
		refs ??= [];
		const ownIndex = auditRefIndex(refs, ownKey, writerNodeId);
		if (ownIndex > 0) refs.unshift(refs.splice(ownIndex, 1)[0]);
		else if (ownIndex < 0) refs.unshift({ version: ownKey, nodeId: writerNodeId });
		for (const ref of missed) if (auditRefIndex(refs, ref.version, ref.nodeId ?? 0) < 0) refs.push(ref);
		// last: over budget the encoder drops refs from the front, after the first
		if (head) {
			const headIndex = auditRefIndex(refs, head.txnLogKey, head.nodeId ?? 0);
			if (headIndex !== 0) {
				if (headIndex > 0) refs.splice(headIndex, 1);
				refs.push({ version: head.txnLogKey, nodeId: head.nodeId });
			}
		}
		return refs;
	}
	// RocksDB stores no previous node, so a tie counts as late
	function isLateEntry(entry: AuditRecord): boolean {
		return entry.previousVersion >= entry.version;
	}
	const transactionIdentity = (nodeId: number | undefined, key: number) =>
		`${nodeId ?? getThisNodeId(auditStore) ?? 0}:${key}`;
	/** A write older than its record is off the version chain; only refs, and late entries' own refs, reach it. */
	function* lateTransactions(
		id: Id,
		pending: Array<{ version: number; nodeId: number }>,
		seen: Set<string>,
		budget: { remaining: number }
	): Generator<{
		pause?: true;
		key?: number;
		entries?: AuditRecord[];
		found?: boolean;
		capped?: boolean;
		range?: any;
	}> {
		while (pending.length > 0) {
			const ref = pending.pop()!;
			const identity = transactionIdentity(ref.nodeId, ref.version);
			if (seen.has(identity)) continue;
			seen.add(identity);
			const sharedLog =
				typeof ref.nodeId === 'number' && !auditStore.logById(ref.nodeId) && ref.nodeId !== getThisNodeId(auditStore);
			const range = auditStore.getRange({
				start: ref.version,
				exactStart: true,
				onlyStartKey: true,
				log: ref.nodeId,
				readUncommitted: true,
			});
			const entries: AuditRecord[] = [];
			let found = false;
			let unreadable = false;
			let capped = false;
			let sincePause = 0;
			for (const entry of range) {
				if (entry.txnLogKey !== ref.version) break;
				if (--budget.remaining < 0) {
					capped = true;
					break;
				}
				if (++sincePause >= REPLAY_YIELD_INTERVAL) {
					sincePause = 0;
					yield { pause: true };
				}
				if (
					!entry.type ||
					!Number.isFinite(entry.version) ||
					entry.tableId === undefined ||
					entry.recordId === undefined
				)
					unreadable = true;
				if (
					entry.tableId !== tableId ||
					compareKeys(entry.recordId, id) !== 0 ||
					(sharedLog && entry.nodeId !== ref.nodeId)
				)
					continue;
				found = true;
				if (!isLateEntry(entry)) continue;
				entries.push(entry);
				const previousRefs = entry.previousAdditionalAuditRefs;
				if (previousRefs)
					for (let index = previousRefs.length - 1; index >= 0; index--) pending.push(previousRefs[index]);
			}
			yield { key: ref.version, entries, found: found && !unreadable, capped, range };
			if (capped) return;
		}
	}
	function resolveAuditHead(
		id: Id,
		version: number | undefined,
		nodeId: number | undefined,
		refs?: Array<{ version: number; nodeId: number }>
	) {
		if (!refs?.length) return { txnLogKey: version, nodeId };
		const steps = resolveAuditHeadSteps(id, version, nodeId, refs);
		let result = steps.next();
		while (!result.done) result = steps.next();
		return result.value;
	}
	function* resolveAuditHeadSteps(
		id: Id,
		version: number | undefined,
		nodeId: number | undefined,
		refs?: Array<{ version: number; nodeId: number }>,
		lookup?: (key: number, keyNodeId: number | undefined, version: number | undefined) => any
	) {
		if (!refs?.length) return { txnLogKey: version, nodeId };
		const visited = new Set<string>();
		function* findHead(candidateRefs?: Array<{ version: number; nodeId: number }>) {
			if (!candidateRefs) return;
			const pending: Array<{ version: number; nodeId: number }> = candidateRefs.slice().reverse();
			while (pending.length > 0) {
				const ref = pending.pop()!;
				const identity = `${ref.nodeId ?? 0}:${ref.version}`;
				if (visited.has(identity)) continue;
				visited.add(identity);
				yield;
				const entry = lookup
					? lookup(ref.version, ref.nodeId, version)
					: auditStore.getSync(ref.version, tableId, id, ref.nodeId, true);
				if (!entry) continue;
				if (entry.version === version && (nodeId == null || (entry.nodeId ?? 0) === nodeId))
					return { txnLogKey: ref.version, nodeId: ref.nodeId, entry };
				const previousRefs = entry.previousAdditionalAuditRefs;
				if (previousRefs) {
					for (let index = previousRefs.length - 1; index >= 0; index--) pending.push(previousRefs[index]);
				}
			}
		}
		const referencedHead = yield* findHead(refs);
		if (referencedHead) return referencedHead;
		if (version != null) {
			yield;
			const directHead = lookup
				? lookup(version, nodeId, version)
				: auditStore.getSync(version, tableId, id, nodeId, true);
			if (directHead?.version === version && (nodeId == null || (directHead.nodeId ?? 0) === nodeId))
				return { txnLogKey: version, nodeId, entry: directHead };
		}
		return { txnLogKey: version, nodeId };
	}
	// Teardown rejects every producer; source/replay paths only bypass derived-index lag shedding.
	function assertDerivedIndexAdmission(options: any, transaction: any) {
		const held = transaction?.isReplay ? undefined : databaseLiveHoldReason(tableRootStore);
		if (held && !databaseResidencyBlockReason(databaseName)) throw new DatabaseShardingHeldError(databaseName, held);
		if (databaseDropPrepared(tableRootPath) || databaseCommitsSuspended(tableRootStore, true))
			throw new DatabaseClosingError(
				databaseName,
				!transaction?.root && !transaction?.snapshotFree,
				databaseResidencyBlockReason(databaseName)
			);
		if (options?.isNotification || transaction?.sourceApply || transaction?.isReplay) return;
		const reason = derivedIndexWriteRejection(auditStore, tableId);
		if (reason) throw new DerivedIndexLagError(reason);
	}
	function stageDerivedIndexEviction(transaction: RocksTransaction, id: Id, version: number) {
		if (!hasDerivedIndexRegistration(auditStore, tableId)) return;
		const nodeId = getThisNodeId(auditStore) ?? 0;
		auditStore.put(
			null,
			{
				type: 'evict',
				tableId,
				recordId: id,
				version,
				nodeId,
				extendedType: LOCAL_ONLY,
			},
			{ transaction, nodeId }
		);
	}
	function unavailableResource(): never {
		const error: any = new Error(`Table ${databaseName}.${tableName} has been dropped or unloaded on this thread`);
		error.statusCode = 404;
		throw error;
	}
	function closedResource(_target: RequestTarget, request: Context): never {
		const transaction = (request as any)?.transaction;
		throw new DatabaseClosingError(databaseName, !transaction?.root && !transaction?.snapshotFree);
	}
	function currentFullTextDescriptor(): { key: string; descriptor: any } | undefined {
		const namedKey = `${tableName}/${primaryKey}`;
		const namedDescriptor = (dbisDb as any).getSync(namedKey);
		const key = namedDescriptor?.isPrimaryKey ? namedKey : `${tableName}/`;
		const descriptor = (dbisDb as any).getSync(key);
		if (
			!descriptor ||
			(descriptor.tableId != null && descriptor.tableId !== tableId) ||
			descriptor.generation !== tableGeneration
		)
			return;
		return { key, descriptor };
	}
	const COMMIT_BASE_METHODS = new Set(['put', 'patch', 'delete']);
	const recordDbRead = actionRecorder('db-read', tableName, null);
	// a covered row is read from its index entry, whose size the scan does not report
	const recordCoveredRead = databaseName !== 'system' ? () => recordDbRead(1) : undefined;
	function conditionForWrite(context, id: Id) {
		const condition = context?.[WRITE_CONDITION];
		const matches =
			condition?.Resource.primaryStore === primaryStore &&
			condition.prepared &&
			!condition.declined &&
			writeKeyId(id) === writeKeyId(condition.id);
		if (matches && condition.finished) throw new ClientError('Conditional request already completed', 409);
		return matches ? condition : undefined;
	}
	function awaitsConditionLock(condition): boolean {
		return Boolean(condition?.lock) && isRocksDB && !condition.locked;
	}
	function lockConditionalWrite(resource, id: Id, condition) {
		if (!awaitsConditionLock(condition)) return;
		if (condition.locking) return condition.locking;
		// read (once) by the #reloadLocked this lock() runs, to tell it apart from an application lock
		condition.acquiring = resource;
		const acquisition = resource.lock(id, { hold: true });
		const settled = () => (condition.acquiring = undefined);
		acquisition.then(settled, settled);
		return (condition.locking = acquisition.then((locked) => {
			if (condition.finished)
				return locked.unlock().then(() => {
					throw new ClientError('Conditional request already completed', 409);
				});
			const link = txnForContext(resource.getContext());
			if (link?.transaction) {
				if (link.writes.length === 0 && link.readTxnsUsed <= 1) {
					link.releaseReadTxn();
					link.snapshotFree = true;
				} else if (link.timestamp && reservedLocalKey(link.transaction) === undefined) {
					link.transaction.setTimestamp(link.timestamp);
				}
			}
			condition.locked = true;
			condition.release = () => locked.unlock();
		}));
	}
	function entryBeforeWrite(loadedEntry: Entry | undefined, id: Id, transaction: any, reloadsCommitBase: boolean) {
		if (loadedEntry != null) return loadedEntry;
		if (isRocksDB && reloadsCommitBase) {
			// save() reads this write's base from the staging snapshot (harper#2259); the read handle is still opened
			// here because it is what gives the staged write coordinated conflict retries
			transaction.getReadTxn();
			return undefined;
		}
		const readTxn = transaction.getReadTxn();
		// on RocksDB only a copy-apply row reaches here
		return primaryStore.getEntry(
			id,
			isRocksDB ? { transaction: readTxn, uncachedRead: true } : { transaction: readTxn }
		);
	}
	// Table-scoped, not nested in getNewId(): a nested declaration is instantiated on every call.
	function readIdAllocation(transaction?: RocksTransaction) {
		const stored = isRocksDB
			? (primaryStore as RocksDatabase).getBinarySync(ID_ALLOCATION_KEY, transaction && { transaction })
			: primaryStore.getBinary(ID_ALLOCATION_KEY);
		if (stored == null) return undefined;
		// a range written before #1762 that starts with structure id 0x42 has no header behind that byte, and its
		// byte 8 is range data, so either reading can be the right one
		const ambiguous = isRocksDB && stored[0] === LEGACY_HEADER_COLLISION;
		const legacyFirst = ambiguous && stored[8] !== ACTION_32_BIT;
		return (
			decodeIdAllocation(stored, legacyFirst) ?? (ambiguous ? decodeIdAllocation(stored, !legacyFirst) : undefined)
		);
	}
	function isStoredKey(id: number) {
		return (isRocksDB ? (primaryStore as RocksDatabase).getBinarySync(id) : primaryStore.getBinary(id)) != null;
	}
	function decodeIdAllocation(stored: Uint8Array, noMetadata: boolean) {
		let allocation;
		try {
			// strict, so a reading that fails is not reported as a corrupt record when the other reading is right
			allocation = decodeStrictly(() => primaryStore.encoder.decode(stored, noMetadata ? { noMetadata } : undefined));
		} catch {
			return undefined;
		}
		if (allocation?.[METADATA] !== undefined) allocation = allocation.value;
		return isIdAllocation(allocation) ? allocation : undefined;
	}
	function writeIdAllocation(allocation, transaction?: RocksTransaction) {
		if (isRocksDB) {
			setNextEncoding(transaction.getTimestamp(), LOCAL_ONLY);
			try {
				primaryStore.putSync(ID_ALLOCATION_KEY, allocation, { transaction });
			} finally {
				// a put that throws before its encode would leave the header for the next write on any store (harper#1307)
				clearNextEncoding();
			}
		} else primaryStore.put(ID_ALLOCATION_KEY, allocation, Date.now());
	}
	function replaceIdAllocation(expectedAllocation, nextAllocation) {
		const storedAllocation = primaryStore.transactionSync(
			(transaction) => {
				const storedAllocation = readIdAllocation(transaction);
				if (storedAllocation && !isSameIdAllocation(storedAllocation, expectedAllocation)) return storedAllocation;
				writeIdAllocation(nextAllocation, transaction);
				return nextAllocation;
			},
			isRocksDB ? ID_ALLOCATION_TRANSACTION_OPTIONS : undefined
		);
		if (!storedAllocation) throw new Error(`Id range allocation for table ${tableName} was aborted`);
		return storedAllocation;
	}
	class TableResource<Record extends object = any> extends Resource<Record> {
		#record: any; // the stored/frozen record from the database and stored in the cache (should not be modified directly)
		#changes: any; // the changes to the record that have been made (should not be modified directly)
		#version?: number; // version of the record
		#entry?: Entry; // the entry from the database
		#entryLoaded = false;
		#savingOperation?: any; // operation for the record is currently being saved
		#baseReadTxn?: any; // staging handle this instance's uncached pre-load read through
		#baseReadEntry?: Entry; // what that read returned, reusable as the commit base only while it is still #entry
		#lockHandle?: RecordLockHandle; // the record lock acquired by lock() — scoped or hold
		#lockWritable?: boolean; // set by #reloadLocked to let save() stage lock-writable updates
		#writeGeneration?: WriteGeneration;
		// set by allowUpdate for an attribute-restricted role; restricts every later full put through this instance
		#updatableAttributes?: { [attribute: string]: boolean };
		declare getProperty: (name: string) => any;
		#evaluateWriteCondition(id: Id, condition: any, transaction: any): void {
			if (!condition) return;
			if (condition.finished) throw new ClientError('Conditional request already completed', 409);
			if (!condition.checked) {
				if (!this.#entryLoaded) {
					TableResource._updateResource(this, primaryStore.getEntry(id, { transaction: transaction.getReadTxn() }));
				}
				condition.check(this.#entry);
				condition.checked = true;
			}
		}
		[ASSERT_TRACKED_WRITABLE](generation = this.#writeGeneration): void {
			if (this.#lockWritable && instanceWriteInSyncCommitHook(this)) throw lockedChangeInOwnHookError();
			if (!generation) return;
			if (generation.internalWrites > 0) return;
			if (generation !== this.#writeGeneration || generation.closed)
				throw new ClientError('Can not modify an update instance after it has been saved; call update() again', 409);
		}
		[GET_TRACKED_WRITE_GENERATION](): WriteGeneration {
			return (this.#writeGeneration ??= { closed: false, internalWrites: 0 });
		}
		/** Nested objects tracked in discarded changes are refused rather than edited into nothing. */
		#discardChanges(): void {
			this.#changes = undefined;
			if (!this.#writeGeneration) return;
			this.#writeGeneration.closed = true;
			this.#writeGeneration = undefined;
		}

		/**
		 * Shared guard: if this instance is lock-writable but the handle is gone (expired or
		 * released), throw 409 before staging any keyed write. Every lock-writable instance carries its own
		 * handle in #lockHandle (scoped and hold alike), so we never need to search the registry here.
		 */
		#assertLiveHandle(id: Id, allowClosed = false): void {
			if (!allowClosed && this.#writeGeneration?.closed && writeKeyId(id) === writeKeyId(this.getId()))
				this[ASSERT_TRACKED_WRITABLE]();
			if (!this.#lockWritable) return;
			const handle = this.#lockHandle!;
			// Off-key writes through the same resource instance are ordinary; only guard the
			// exact key the lock was acquired for.
			if (handle.keyId !== writeKeyId(id)) return;
			if (handle.writeRefused) this.#rejectRefusedLockWrite(handle);
			if (handle.isExpired()) {
				throw lockNotHeldError(handle);
			}
		}
		#rejectRefusedLockWrite(handle: RecordLockHandle): never {
			const owner = this.#savingOperation?.stagedIn ?? txnForContext(this.getContext());
			owner.refuseLockWrites(handle, this.#savingOperation);
			throw new ClientError('This lock write was refused; unlock and acquire a fresh lock before retrying', 409);
		}
		// #section: static-config
		static name = tableName; // for display/debugging purposes
		static primaryStore = primaryStore;
		static storageEngine: StorageEngine = isRocksDB ? 'rocksdb' : 'lmdb';
		static storageGeneration = tableGeneration;
		static createdTime = createdTime;
		static auditStore = auditStore;
		static primaryKey = primaryKey;
		static tableName = tableName;
		static tableId = tableId;
		static indices = indices;
		static derivedIndexRuntime:
			| {
					close(dropping?: boolean): Promise<void>;
					fullTextDefinitions?(): readonly FullTextDefinition[];
					matchesCurrent?(): boolean;
					restoreAfterFailedDrop?(): TableResourceClass['derivedIndexRuntime'];
					retireAfterConfirmedDrop?(definitions?: readonly Pick<FullTextDefinition, 'name'>[]): Promise<boolean>;
					completeDrop?(dropped?: boolean): void;
			  }
			| undefined;
		static audit = audit;
		static fullTextIndexes: FullTextDefinition[] = fullTextIndexes;
		static get fullTextFields(): readonly string[] {
			return declaredFullTextFields;
		}
		static set fullTextFields(names: readonly string[]) {
			declaredFullTextFields = Object.freeze([...names]);
			fullTextFieldNames = names.length > 0 ? new Set(names) : undefined;
		}
		static assertFullTextSelection(select: unknown, sort?: any): void {
			assertFullTextSelection(select);
			for (let order = sort; order; order = order.next) assertRecordField(order.attribute);
		}
		static assertFullTextRecordField(name: unknown): void {
			assertFullTextRecordField(name);
		}
		static _readDenial(path: readonly any[], user: User, target?: RequestTarget, index = 0): ReadDenial | undefined {
			const permission = getTablePermissions(user, target);
			if (permission?.isSuperUser) return;
			if (!permission?.read) return { database: databaseName, table: tableName };
			// reached through a relationship: a related table's @rowAccess scope is not applied to the traversal
			if (index > 0 && TableResource.rowAccess && TableResource._rowScope({ user }, 'read') !== true)
				return { database: databaseName, table: tableName };
			if (index >= path.length) return;
			const name = path[index];
			const resolver = propertyResolvers[name];
			const attributePermissions = permission.attribute_permissions;
			if (attributePermissions?.length > 0) {
				const readable = attributesAsObject(attributePermissions, 'read');
				if (
					!readable[name] &&
					// a full-text index name is query-only, and search rejects it through a relationship
					!fullTextFieldNames?.has(name) &&
					// a forward relationship reveals no more than its foreign key; an inverse one's key lives in the related table
					!(resolver?.definition?.tableClass && !resolver.to && resolver.from && readable[resolver.from])
				)
					return { database: databaseName, table: tableName, attribute: name };
			}
			return resolver?.definition?.tableClass?._readDenial(path, user, target, index + 1);
		}
		static get hasRelationships(): boolean {
			return hasRelationships;
		}
		static _readableInFull(user: User, target?: RequestTarget): boolean {
			// a record's own serialization leaves a relationship into a table with @rowAccess out, so a read lists it
			if (TableResource._reachesGuardedRelationship()) return false;
			const principal = typeof target?.checkPermission === 'object' ? target.checkPermission : user;
			if (readAdmissionDepth === 0 || principal !== readAdmissionPrincipal) {
				readableInFullAdmission++;
				readAdmissionPrincipal = principal;
			} else if (readableInFullProvenMark === readableInFullAdmission) return readableInFullProven;
			const permission = getTablePermissions(user, target);
			if (permission?.isSuperUser) return true;
			if (!permission?.read || permission.attribute_permissions?.length > 0) return proveReadableInFull(false);
			if (enumerableRelationshipNames.length === 0) return true;
			const outermost = readableInFullDepth === 0;
			if (outermost) {
				readableInFullWalk++;
				readableInFullProvisional = null;
			} else if (readableInFullMark === readableInFullWalk) {
				readableInFullRevisits++;
				return true;
			}
			readableInFullMark = readableInFullWalk;
			const revisits = readableInFullRevisits;
			readableInFullDepth++;
			try {
				for (const name of enumerableRelationshipNames) {
					const relatedTable = propertyResolvers[name]?.definition?.tableClass;
					if (relatedTable && (rowScoped(relatedTable, user) || !relatedTable._readableInFull(user, target)))
						return proveReadableInFull(false);
				}
				if (outermost) {
					for (let table = readableInFullProvisional; table; table = table._proveReadableInFull());
					readableInFullProvisional = null;
				} else if (readableInFullRevisits !== revisits) {
					nextProvisional = readableInFullProvisional;
					readableInFullProvisional = TableResource;
					return true;
				}
				return proveReadableInFull(true);
			} finally {
				readableInFullDepth--;
			}
		}
		static _copyUnlistedAttributes(record: any, selected: any): void {
			for (const key of Object.keys(record)) {
				// a tracked instance's view carries its resolved relationships; the select lists the ones returned
				if (propertyResolvers[key]?.definition?.tableClass) continue;
				// a source-loaded record can carry an own '__proto__'; assignment would run the inherited setter
				if (key === '__proto__')
					Object.defineProperty(selected, key, {
						value: record[key],
						enumerable: true,
						writable: true,
						configurable: true,
					});
				else selected[key] = record[key];
			}
			for (const name of enumerableAttributeNames) {
				if (Object.hasOwn(selected, name) || propertyResolvers[name]?.definition?.tableClass) continue;
				const value = record[name];
				if (value !== undefined) selected[name] = value;
			}
		}
		static _proveReadableInFull(): any {
			proveReadableInFull(true);
			const next = nextProvisional;
			nextProvisional = null;
			return next;
		}
		static _inReadAdmission<T>(authorize: () => T): T {
			if (readAdmissionDepth++ === 0) readableInFullAdmission++;
			try {
				return authorize();
			} finally {
				readAdmissionDepth--;
			}
		}
		static _referencesRelationship(target: RequestTarget): boolean {
			return hasRelationships && someRelationshipPath(target, undefined, false);
		}
		/**
		 * The stored attributes the role may read here: undefined when attribute permissions do not narrow its read, null
		 * when it has no read on the table.
		 */
		static _readableAttributes(user: User): ReadonlySet<string> | null | undefined {
			const tablePermission = user?.role?.permission ? getTablePermissions(user) : undefined;
			if (!tablePermission?.read) return null;
			if (!(tablePermission.attribute_permissions?.length > 0)) return undefined;
			let readable = readableAttributeSets.get(tablePermission);
			if (!readable) {
				// what a delivery can carry: a custom-indexed (HNSW) attribute is stored, though it has a property resolver
				// and the default select omits it; a resolved attribute is a prototype getter, a full-text field query-only,
				// and a sealed table stores no undeclared one
				const resolved = primaryStore.encoder.resolvedAttributeNames;
				const stored = new Set<string>();
				for (const { attribute_name: name, read } of tablePermission.attribute_permissions)
					if (
						read &&
						!resolved?.has(name) &&
						!fullTextFieldNames?.has(name) &&
						(!sealed || declaredAttributeNames.has(name))
					)
						stored.add(name);
				readableAttributeSets.set(tablePermission, (readable = stored));
			}
			return readable;
		}
		static _authorizeRelatedSelection(property: any, user: User, checkPermission: any, context: Context): any {
			const relatedTable = propertyResolvers[property?.name || property]?.definition?.tableClass;
			if (!relatedTable) return property;
			if (relatedTable.rowAccess && relatedTable._rowScope({ user }, 'read') !== true) throw new AccessViolation(user);
			if (!property.name) property = { name: property };
			// a REST property set (`related{a,b}`) is an Array whose entries are the sub-selection
			if (Array.isArray(property) && (property as any).select == null) (property as any).select = [...property];
			// authority comes from the request being authorized, never from the selection itself
			if (checkPermission) property.checkPermission = checkPermission;
			else delete property.checkPermission;
			if (
				Array.isArray(property.conditions) &&
				someConditionPath(property.conditions, property, user, true, [property.name])
			)
				throw new AccessViolation(user);
			for (let sort = typeof property.sort === 'object' && property.sort; sort; sort = sort.next) {
				const path = Array.isArray(sort.attribute) ? sort.attribute : [sort.attribute];
				if (relatedTable._readDenial(path, user, property)) return false;
			}
			if (!new relatedTable(undefined, context).allowRead(user, property, context)) return false;
			return property.select || hasNestedQueryOptions(property) ? property : property.name;
		}
		/**
		 * Narrows each relationship a `select` names to what `user` may read of the related table, for a search made on
		 * the user's behalf without `checkPermission`. Returns `select` itself when nothing needs narrowing.
		 */
		static _authorizeSelectedRelationships(select: any[], user: User): any[] {
			const permission = user?.role?.permission;
			if (
				!hasRelationships ||
				!permission ||
				permission.super_user ||
				!select.some((property) =>
					typeof property === 'object' ? property !== null : propertyResolvers[property]?.definition?.tableClass
				)
			)
				return select;
			const context = { user };
			return TableResource._inReadAdmission(() =>
				select.map((property) => {
					const authorized = TableResource._authorizeRelatedSelection(property, user, permission, context);
					if (authorized === false) throw new AccessViolation(user);
					return authorized;
				})
			);
		}
		static isFullTextSearchEntryCurrent(entry: Entry): boolean {
			return !(entry.metadataFlags & (INVALIDATED | EVICTED | VERSION_REUSED));
		}
		static fullTextQueryIndexes: { [name: string]: { customIndex: unknown } } = Object.create(null);
		static hasFullTextQueryIndexes = false;
		static fullTextIndexGenerations: FullTextIndexGenerations = fullTextIndexGenerations;
		static fullTextIndexRetirements: string[] = fullTextIndexRetirements;
		static hasCurrentFullTextIndexRetirements(names: readonly string[]): boolean | Promise<boolean> {
			if (names.length === 0 || !(primaryStore.rootStore instanceof RocksDatabase)) return false;
			return withUpdateAttributesLockNonBlocking(
				primaryStore.rootStore,
				`verify full-text retirement for '${databaseName}.${tableName}'`,
				() => {
					const current = currentFullTextDescriptor();
					if (!current) return false;
					const pending = new Set(persistedFullTextIndexNames(current.descriptor.fullTextIndexRetirements));
					return names.every((name) => pending.has(name));
				}
			);
		}
		static completeFullTextIndexRetirements(names: readonly string[]): void | Promise<void> {
			if (names.length === 0 || !(primaryStore.rootStore instanceof RocksDatabase)) return;
			const completed = new Set(names);
			return withUpdateAttributesLockNonBlocking(
				primaryStore.rootStore,
				`complete full-text retirement for '${databaseName}.${tableName}'`,
				() => {
					const current = currentFullTextDescriptor();
					if (!current) return;
					const { key, descriptor } = current;
					const remaining = persistedFullTextIndexNames(descriptor.fullTextIndexRetirements).filter(
						(name) => !completed.has(name)
					);
					const updated = { ...descriptor };
					if (remaining.length > 0) updated.fullTextIndexRetirements = remaining.map((name) => ({ name }));
					else delete updated.fullTextIndexRetirements;
					(dbisDb as any).putSync(key, updated);
					this.fullTextIndexRetirements = remaining;
				}
			);
		}
		static databasePath = databasePath;
		static databaseName = databaseName;
		/** An application branch: its store is a copy of the base database under the base's logical name. */
		static isBranch = Boolean(isBranch);
		static attributes = attributes;
		static description = description;
		static properties = properties;
		static hidden = hidden;
		// default `Cache-Control` for anonymous REST reads (from `@table(cacheControl: "...")`), see REST.ts
		static cacheControl = cacheControl;
		/** `@rowAccess` rules, compiled; see resources/rowAccess.ts. Set by `setRowAccess` on every declaration. */
		static rowAccess: CompiledRowAccess | undefined;
		static setRowAccess(definition: RowAccessDefinition | null | undefined) {
			// validated against this declaration's attributes; a bad rule throws and leaves the previous rules in place
			const previous = this.rowAccess;
			this.rowAccess = compileRowAccess(definition, this.attributes);
			if (Boolean(previous) !== Boolean(this.rowAccess)) rowAccessTableCount += this.rowAccess ? 1 : -1;
			rowAccessGeneration++;
			// a reload that declares the same rules leaves open subscriptions alone; changed rules end those they scope
			if (JSON.stringify(previous?.definition) !== JSON.stringify(this.rowAccess?.definition)) {
				noteRowAccessRulesChanged();
				recheckLiveSubscriptions();
			}
		}
		/** `context`'s principal's row scope: `true` unless it is an identity-provider principal on a `@rowAccess` table. */
		static _rowScope(context: any, kind: 'read' | 'write'): BoundRowAccess {
			const rowAccess = this.rowAccess;
			const user = context?.user;
			if (!rowAccess || !isRowScopedUser(user)) return true;
			const cached = rowAccessCacheFor(user, rowAccess);
			return (cached[kind] ??= bindRowAccess(rowAccess, kind, user));
		}
		/** The row scope as a record predicate, values coerced as a query's are; undefined when unscoped. */
		static _rowPredicate(context: any, kind: 'read' | 'write'): ((record: any) => boolean) | undefined {
			const rowAccess = this.rowAccess;
			const user = context?.user;
			if (!rowAccess || !isRowScopedUser(user)) return undefined;
			const cached = rowAccessCacheFor(user, rowAccess);
			const scope = (cached[kind] ??= bindRowAccess(rowAccess, kind, user));
			return scope === true ? undefined : rowPredicateFor(cached, kind, scope, user);
		}
		/** The row scope and its predicate from one cache lookup, for a search or subscription that needs both. */
		static _rowAccessFor(
			context: any,
			kind: 'read' | 'write'
		): { scope: BoundRowAccess; predicate?: (record: any) => boolean } {
			const rowAccess = this.rowAccess;
			const user = context?.user;
			if (!rowAccess || !isRowScopedUser(user)) return UNSCOPED;
			const cached = rowAccessCacheFor(user, rowAccess);
			const scope = (cached[kind] ??= bindRowAccess(rowAccess, kind, user));
			return scope === true ? UNSCOPED : { scope, predicate: rowPredicateFor(cached, kind, scope, user) };
		}
		/**
		 * Whether a default serialization of this table's records leaves a relationship out anywhere below it, through
		 * `@enumerable` relationships: a read that should include it has to list it.
		 */
		static _reachesGuardedRelationship(): boolean {
			if (enumerableRelationshipNames.length === 0 || rowAccessTableCount === 0 || guardReachVisiting) return false;
			const cached = guardReachFor;
			if (cached?.generation === rowAccessGeneration && cached.relationships === enumerableRelationshipNames)
				return cached.reaches;
			const outermost = guardReachDepth === 0;
			let reaches = guardedRelationships() !== undefined;
			let resolved = true;
			guardReachVisiting = true;
			guardReachDepth++;
			try {
				for (const name of enumerableRelationshipNames) {
					if (reaches) break;
					const relatedTable = propertyResolvers?.[name]?.definition?.tableClass;
					if (!relatedTable) resolved = false;
					else if (relatedTable._reachesGuardedRelationship?.()) reaches = true;
				}
			} finally {
				guardReachVisiting = false;
				guardReachDepth--;
			}
			// a result found while a table further up is still being walked may have missed a path through it
			if (resolved && (outermost || reaches))
				guardReachFor = { generation: rowAccessGeneration, relationships: enumerableRelationshipNames, reaches };
			return reaches;
		}
		/** Refuses a condition or sort whose path crosses a table whose @rowAccess scopes `context`'s principal. */
		static _refuseScopedConditionPaths(conditions: any[], sort: any, context: any): void {
			if (hasRelationships && isRowScopedUser(context?.user)) refuseScopedConditionPaths(conditions, sort, context);
		}
		static _wildcardOmissions(context: any): Set<string> | undefined {
			if (rowAccessTableCount === 0 || enumerableRelationshipNames.length === 0) return undefined;
			return scopedRelationshipsFor((context ?? contextStorage.getStore())?.user);
		}
		/**
		 * Refuses a `select` that reaches, through a relationship at any depth, a table whose @rowAccess scopes
		 * `context`'s principal: related records are read from the store directly, past that table's scope.
		 */
		static _refuseScopedRelationships(select: any, context: any): void {
			if (!hasRelationships || !isRowScopedUser(context?.user) || select == null) return;
			for (const attribute of Array.isArray(select) ? select : [select]) {
				const relatedTable = propertyResolvers?.[attribute?.name ?? attribute]?.definition?.tableClass;
				if (!relatedTable) continue;
				if (relatedTable._rowScope(context, 'read') !== true) throw new AccessViolation(context.user);
				// a property set (`owner{notes{id}}`) is its own select list
				if (typeof attribute === 'object')
					relatedTable._refuseScopedRelationships(Array.isArray(attribute) ? attribute : attribute.select, context);
			}
		}
		/**
		 * The `@rowAccess` write check for `context`'s principal, undefined when unscoped: the row a write replaces and
		 * the row it leaves must both match the write rule. Run inside the commit, on the record the commit is based on.
		 */
		static _rowWriteCheck(context: any): ((existing: any, next: any) => void) | undefined {
			const matches = this._rowPredicate(context, 'write');
			if (!matches) return undefined;
			return (existing, next) => {
				if ((existing != null && !matches(existing)) || (next != null && !matches(next)))
					throw new AccessViolation(context.user);
			};
		}
		static outputSchemas: { [verb: string]: JsonSchemaFragment } | undefined;
		static mcp: { annotations?: { [verb: string]: any } } | undefined;
		static replicate = replicate;
		static sealed = sealed;
		static splitSegments = splitSegments ?? true;
		static createdTimeProperty = createdTimeProperty;
		static updatedTimeProperty = updatedTimeProperty;
		static propertyResolvers;
		static enumerableRelationDefs;
		static userResolvers = {};
		// `@embed` hook registry. `userSetEmbedders` records names set explicitly via
		// `setEmbedAttribute` so a schema reload refreshes defaults without clobbering them.
		static userEmbedders: { [name: string]: Embedder } = {};
		static userSetEmbedders: Set<string> = new Set();
		static embedAttributes: EmbedAttribute[] = (attributes as any[]).filter((a) => a?.embed);
		static userDeciders: { [name: string]: Decider } = {};
		static userSetDeciders: Set<string> = new Set();
		static decideAttributes: DecideAttribute[] = (attributes as any[]).filter((a) => a?.decide);
		static source?: any;
		declare static sourceOptions: any;
		declare static intermediateSource: boolean;
		static getResidencyById: (id: Id) => number | void;
		static get residency() {
			return residencyPolicy;
		}
		static _setResidencyPolicy(policy: ResidencyPolicy) {
			const normalized = normalizeResidencyPolicy(policy);
			if (residencyPolicy && !sameResidencyPolicy(residencyPolicy, normalized))
				throw new ClientError(`The @sharded policy of ${databaseName}.${tableName} is immutable`, 409);
			residencyPolicy = normalized;
			calculateResidencySlot = compileResidencyPolicy(normalized);
			registerResidencyRoot(databaseName, tableRootStore, true);
			for (const Table of Object.values(databases[databaseName] ?? {}))
				if (Table.primaryStore?.rootStore) registerResidencyRoot(databaseName, Table.primaryStore.rootStore, true);
		}
		/**
		 * Adopt the table-level expiration and eviction (seconds) another thread persisted, as a fresh catalog
		 * load would. A TTL that this thread's own schema declaration or application code set is kept, as it is
		 * across a restart, which re-applies it over the catalog.
		 */
		static _adoptCatalogExpiration(expiration?: number, eviction?: number, expiryScan?: boolean) {
			// rows another thread stamped under a TTL it since cleared need the scan whoever owns this thread's TTL
			if (expiryScan && !retainExpiryScan) {
				retainExpiryScan = true;
				scheduleCleanup();
			}
			if (ttlOwnedByThread || ttlDeclaredBySchema) return;
			expiration ||= 0;
			eviction ||= 0;
			if (expiration * 1000 === (expirationMs || 0) && eviction * 1000 === evictionMs) return;
			ttlFromLoad = true;
			try {
				TableResource.setTTLExpiration({ expiration, eviction });
			} finally {
				ttlFromLoad = false;
			}
		}
		/**
		 * Arm the cleanup scan of a table this thread loaded before it could own the scan: under `threads: 0` the
		 * main thread loads every table before it becomes worker 0.
		 */
		static _armCleanupScan() {
			if (replicaEvictionArmed) armReplicaEviction();
			armExpiryMaintenance();
		}
		static getResidencySlot(id: Id, record?: object): number {
			return calculateResidencySlot(id, record);
		}
		static getRecordResidency(entry: Partial<Entry>): readonly string[] | undefined {
			if (residencyPolicy) {
				const slot = residencyPolicy.byAttribute ? entry.residencySlot : calculateResidencySlot(entry.key);
				return residencyOwners(databaseName, slot, residencyPolicy.slots);
			}
			return entry.residencyId ? TableResource.getResidencyRecord(entry.residencyId) : undefined;
		}
		static get expirationMS() {
			return expirationMs;
		}
		static get evictionMS() {
			return evictionMs;
		}
		static dbisDB = dbisDb;
		static schemaDefined = schemaDefined;
		/**
		 * This defines a source for a table. This effectively makes a table into a cache, where the canonical
		 * source of data (or source of truth) is provided here in the Resource argument. Additional options
		 * can be provided to indicate how the caching should be handled.
		 * @param source
		 * @param options
		 * @returns
		 */
		// #section: resource-registry
		static sourcedFrom(source: any, options: any): any {
			// define a source for retrieving invalidated entries for caching purposes
			if (options) {
				this.sourceOptions = options;
				if (options.expiration || options.eviction || options.scanInterval) this.setTTLExpiration(options);
			}
			if (options?.intermediateSource) {
				source.intermediateSource = true;
				// intermediateSource should register sourceLoad and setup subscription but not assign to this.source
			} else {
				if (this.source) {
					if (this.source.name === source.name) {
						// if we are adding a source that is already set, we don't add it again
						return;
					}
					throw new Error('Can not have multiple sources');
				}
				this.source = source;
			}
			hasSourceGet = hasSourceGet || sourceImplements(source, 'get');
			sourceLoad = sourceLoad || source.load;
			// Revalidation down-converts incoming put/patch events to invalidate so a cache re-fetches
			// from its source on next read. It must apply ONLY to events from the canonical caching
			// source — never to authoritative writes arriving from a replication peer, which registers
			// as an intermediateSource (harper-pro replication/replicator.ts). This closure is created
			// per sourcedFrom() call, but the flag was read from this.source (the canonical caching
			// source) regardless of which source the subscription is actually for; on a cache-sourced
			// AND replicated table that leaked the caching source's revalidate flag onto the replication
			// subscription, turning replicated writes into invalidates and deleting file-backed blobs no
			// peer re-supplied. See HarperFast/harper#1302. Gate it off the intermediate source.
			const shouldRevalidateEvents = !options?.intermediateSource && this.source?.shouldRevalidateEvents;

			// External data source may provide a subscribe method, allowing for real-time proactive delivery
			// of data from the source to this caching table. This is generally greatly superior to expiration-based
			// caching since it much for accurately ensures freshness and maximizing caching time.
			// Here we subscribe the external data source if it is available, getting notification events
			// as they come in, and directly writing them to this table. We use the notification option to ensure
			// that we don't re-broadcast these as "requested" changes back to the source.
			(async () => {
				let pendingApplyFailures: Promise<void> | undefined;
				const reportDroppedWrite = (event, context, error) => {
					const position =
						event === context ? context[SOURCE_APPLY_POSITION] : (event.timestamp ?? context[SOURCE_APPLY_POSITION]);
					const notification = notifyReplicatedApplyFailure(
						databaseName,
						{
							nodeId: event.nodeId ?? context.nodeId,
							table: event.table ?? context.table,
							localTime: event.localTime ?? context.localTime,
						},
						position,
						error,
						tableName
					);
					pendingApplyFailures = pendingApplyFailures
						? Promise.all([pendingApplyFailures, notification]).then(noop)
						: notification;
					return notification;
				};
				/** Cluster lock coordination entries (harper#483 Phase 1) describe no record. */
				const applyLockControlEvent = (event, context) => {
					const entry = decodeLockControlPayload(event.type, event.value);
					if (!entry) {
						logger.warn?.('discarding a malformed record lock control entry from', event.nodeId, event.type);
						return reportDroppedWrite(event, context, new Error('Malformed record lock control entry'));
					}
					try {
						// The audit header's nodeId is the origin, translated on receive and preserved across
						// relays. The payload's own names are peer-supplied and prove nothing. Rebuild the id
						// map on a miss rather than waiting out the negative-cache window: a dropped release
						// leaves the key's home holding its grant until the delegation's own deadline, and
						// control entries are far too rare to drive the store.
						//
						// Inside the guard, not before it: that rebuild reads the audit store, and a throw
						// there would escape this sink and stall the apply loop for every later entry — the §8
						// rule that a receive boundary settles its callers and keeps admission closed.
						const author = getNodeNameForId(auditStore, event.nodeId, true);
						if (!author) {
							logger.warn?.('discarding a record lock control entry whose origin node could not be resolved');
							return reportDroppedWrite(event, context, new Error('Record lock control origin could not be resolved'));
						}
						// Never the `lockCoordinator` getter: it fails closed on an unusable node identity (a
						// throw here would stall the apply loop) and answers undefined while a transport is
						// momentarily unregistered.
						receiveLockControlEntry(
							databaseName,
							event.table ?? TableResource.tableName,
							entry,
							author,
							event.timestamp
						);
					} catch (error) {
						logger.warn?.('dropping a record lock control entry: the coordinator is unavailable', error);
						return reportDroppedWrite(event, context, error);
					}
				};
				// perform the write of an individual write event
				const writeUpdate = async (event, context) => {
					if (isLockControlType(event.type)) return applyLockControlEvent(event, context);
					const value = event.value;
					const Table = event.table ? databases[databaseName][event.table] : TableResource;
					if (event.id === undefined) {
						event.id = value[Table.primaryKey];
						if (event.id === undefined) throw new Error('Replication message without an id ' + JSON.stringify(event));
					}
					event.source = source;
					const options = {
						residencyId: Table.residency ? undefined : getResidencyId(event.residencyList),
						residencySlot: event.residencySlot,
						isNotification: true,
						ensureLoaded: false,
						nodeId: event.nodeId,
						viaNodeId: event.viaNodeId,
						// the origin's record version, stored as-is so every replica holds the version the
						// origin holds; the transaction's own timestamp stays the origin's log key
						version: event.version,
						// use per-event expiresAt: batched txn context only holds the first event's expiration
						expiresAt: event.expiresAt,
						// bulk base-copy snapshot frame: apply current-state directly, without an audit/transaction-log
						// entry or out-of-order resequencing (harper-pro#480). Only set for copy frames (between
						// COPY_START and COPY_COMPLETE); post-copy audit-replay frames apply normally.
						isCopyApply: event.isCopyApply,
						// any base-copy frame carries the source row's current body, not the write logged at its version
						copyFrame: event.copyFrame,
						async: true,
					};
					const id = event.id;
					if (!isSourceWriteType(event.type)) {
						logger.error?.('Unknown operation', event.type, event.id);
						const notification = reportDroppedWrite(event, context, new Error('Unknown source operation'));
						if (event.finished) await event.finished;
						return notification;
					}
					if (Table && event.type === 'put' && value == null && !shouldRevalidateEvents)
						await reportDroppedWrite(event, context, new Error('Source-applied put has no record content'));
					const resource = await Table.getResource(id, context, options);
					if (event.finished) await event.finished;
					// an aborted source transaction's released context would otherwise commit this write on its own
					if (context.sourceAborted) return;
					switch (event.type) {
						case 'put':
							return shouldRevalidateEvents
								? resource._writeInvalidate(id, value, options)
								: resource._writeUpdate(id, value, true, options);
						case 'patch':
							return shouldRevalidateEvents
								? resource._writeInvalidate(id, value, options)
								: resource._writeUpdate(id, value, false, options);
						case 'delete':
							return resource._writeDelete(id, options);
						case 'publish':
						case 'message':
							return resource._writePublish(id, value, options);
						case 'invalidate':
							return resource._writeInvalidate(id, value, options);
						case 'relocate':
							return resource._writeRelocate(id, options);
					}
				};

				/** Keeps the writes to any one key in arrival order; see DESIGN.md (harper#2211). */
				const stageWrite = (event, context) => {
					// A grant must not queue behind whatever the key it names is doing.
					if (
						isLockControlType(event.type) ||
						!isSourceWriteType(event.type) ||
						(event.type === 'put' && event.value == null && !shouldRevalidateEvents)
					)
						return writeUpdate(event, context);
					let chainKey: string | undefined;
					try {
						const Table = event.table ? databases[databaseName][event.table] : TableResource;
						const id = event.id ?? (event.value ? event.value[Table?.primaryKey] : undefined);
						if (id != null && typeof id !== 'symbol') chainKey = `${event.table ?? tableName} ${chainKeyForId(id)}`;
					} catch {
						// writeUpdate()'s own id resolution fails the same way and reports it
					}
					// no record key, nothing to order: publishes and markers stage no record, and an id
					// writeUpdate can't resolve throws there first
					if (chainKey === undefined) return writeUpdate(event, context);
					const chain = (context.writeChain ??= new Map<string, Promise<any>>());
					const prior = chain.get(chainKey);
					const staged = prior ? prior.then(() => writeUpdate(event, context)) : writeUpdate(event, context);
					chain.set(chainKey, staged);
					// Prune on success only: a rejected entry stays so later writes to the key short-circuit too
					staged.then(() => {
						if (chain.get(chainKey) === staged) chain.delete(chainKey);
					}, noop);
					return staged;
				};

				try {
					const hasSubscribe = source.subscribe;
					// if subscriptions come in out-of-order, we need to track deletes to ensure consistency
					if (hasSubscribe && trackDeletes == undefined) trackDeletes = true;
					const subscriptionOptions = {
						// this is used to indicate that all threads are (presumably) making this subscription
						// and we do not need to propagate events across threads (more efficient)
						crossThreads: false,
						// this is used to indicate that we want, if possible, immediate notification of writes
						// within the process (not supported yet)
						inTransactionUpdates: true,
						// supports transaction operations
						supportsTransactions: true,
						// don't need the current state, should be up-to-date
						omitCurrent: true,
						// the apply loop subscribes once: a limit that closed it would end the source's updates for good
						[UNLIMITED_QUEUE]: true,
					};
					const subscribeOnThisThread = source.subscribeOnThisThread
						? source.subscribeOnThisThread(applicationWorkerIndex(), subscriptionOptions)
						: runsApplicationCodeSingletons(); // set up by the defining application's code, so it runs where that code does
					const subscription =
						hasSubscribe &&
						subscribeOnThisThread &&
						!isReadOnlyMode() &&
						(await source.subscribe?.(subscriptionOptions));
					if (subscription) {
						const admitsOriginFloors = (event: any) =>
							event.originFloors?.length > 0 && event.onFailure && event.txnStream !== undefined;
						// defined once per subscription, so an end_txn allocates no updater
						const updateRecordedSequenceId = (
							event: any,
							advancesSequence: boolean,
							committingNodeId: number | undefined
						) => {
							const originCursors: [number, number][] | undefined = event.originCursors;
							// only a stream whose failures this loop can see may certify a floor (resources/DESIGN.md)
							const originFloors: [number, number, boolean, string?, boolean?][] | undefined = admitsOriginFloors(event)
								? event.originFloors
								: undefined;
							const certifyingStream = Boolean(event.onFailure) && event.txnStream !== undefined;
							const originFloorRevocations: (number | [number, string?])[] | undefined = certifyingStream
								? event.originFloorRevocations
								: undefined;
							// `[id, certifiedFrom, partialHistory, hole, generation?, fullCoverage?, answeredWhole?, copiedWhole?]`: a
							// mark derived under one origin generation says nothing about another, so a generation it names must be the row's
							const originRouteStates:
								| [number, number | undefined, boolean, boolean, string?, boolean?, boolean?, (string | false)?][]
								| undefined = certifyingStream ? event.originRouteStates : undefined;
							let qualifiersChanged = false;
							// the key for tracking the sequence ids and txn times received from this node
							const seqKey = [Symbol.for('seq'), event.remoteNodeIds[0]];
							// getSync (not get): dbisDb is the raw __dbis__ store, so on RocksDB get() returns a
							// Promise on a block-cache miss; `Promise?.nodes` is undefined and per-peer sequence
							// tracking would silently reset. The seq keyspace grows with peer count, so it evicts.
							const existingSeq = (dbisDb as any).getSync(seqKey);
							let nodeStates = existingSeq?.nodes;
							if (!nodeStates) {
								// if we don't have a list of nodes, we need to create one, with the main one using the existing seqId
								nodeStates = [];
							}
							// if we are not the only node in the list, we are getting proxied subscriptions, and we need
							// to track this separately
							// track the other nodes in the list
							if (advancesSequence) {
								for (const nodeId of event.remoteNodeIds.slice(1)) {
									let nodeState = nodeStates.find((existingNode) => existingNode.id === nodeId);
									// remove any duplicates
									nodeStates = nodeStates.filter(
										(existingNode) => existingNode.id !== nodeId || existingNode === nodeState
									);
									if (!nodeState) {
										nodeState = { id: nodeId, seqId: 0 };
										nodeStates.push(nodeState);
										qualifiersChanged = true;
									}
									nodeState.seqId = Math.max(existingSeq?.seqId ?? 1, event.localTime);
									if (nodeId === committingNodeId) {
										nodeState.lastTxnTime = event.timestamp;
									}
								}
							}
							let originCursorsChanged = false;
							const nodeCount = nodeStates.length;
							if (originCursors)
								for (const [nodeId, originLogKey] of originCursors) {
									const nodeState = nodeStateIn(nodeStates, nodeId);
									if (!(nodeState.originLogKey >= originLogKey)) {
										nodeState.originLogKey = originLogKey;
										originCursorsChanged = true;
									}
								}
							if (originFloors)
								for (const [nodeId, closedFloor, relayable, originGeneration, fullCoverage] of originFloors) {
									if (!(typeof closedFloor === 'number' && Number.isFinite(closedFloor) && closedFloor > 0)) continue;
									const nodeState = nodeStateIn(nodeStates, nodeId);
									const previousGeneration = nodeState.originGeneration ?? nodeState.lastGeneration;
									const generationChanged =
										typeof originGeneration === 'string' &&
										typeof previousGeneration === 'string' &&
										previousGeneration !== originGeneration;
									if (generationChanged) {
										// the origin itself certified one history and then another: what orders its generations
										if (nodeId === event.remoteNodeIds[0]) {
											nodeState.replacedGenerations = withReplacedGeneration(
												nodeState.replacedGenerations,
												previousGeneration,
												originGeneration
											);
										}
										// a new history identity: what was certified under the old one is void, and the route
										// must prove its prefix again (certifiedFrom) before this generation qualifies
										nodeState.floorRevoked = undefined;
										nodeState.hole = undefined;
										nodeState.closedFloor = undefined;
										nodeState.relayable = false;
										nodeState.certifiedFrom = undefined;
										nodeState.originGeneration = originGeneration;
										qualifiersChanged = true;
									}
									// a revoked origin keeps no floor within its generation: a later or higher certificate never clears it
									if (nodeState.floorRevoked === true) continue;
									if (typeof originGeneration === 'string' && nodeState.lastGeneration !== undefined) {
										nodeState.lastGeneration = undefined;
									}
									// a certificate without a generation from a route that had one: that route no longer certifies
									// at level 2, so its checkpoint-grade qualifiers no longer hold for what follows
									if (typeof originGeneration !== 'string' && typeof nodeState.originGeneration === 'string') {
										nodeState.lastGeneration = nodeState.originGeneration;
										nodeState.originGeneration = undefined;
										nodeState.fullCoverage = undefined;
										nodeState.certifiedFrom = undefined;
										qualifiersChanged = true;
									}
									// a floor or start recorded with no generation belongs to none: level 2 starts from its own
									if (typeof originGeneration === 'string' && typeof nodeState.originGeneration !== 'string') {
										nodeState.closedFloor = undefined;
										nodeState.relayable = false;
										nodeState.certifiedFrom = undefined;
									}
									if (!(nodeState.closedFloor >= closedFloor)) {
										nodeState.closedFloor = closedFloor;
										nodeState.relayable = relayable === true;
										originCursorsChanged = true;
									} else if (nodeState.closedFloor === closedFloor && relayable === true && !nodeState.relayable) {
										nodeState.relayable = true;
										originCursorsChanged = true;
									}
									// level-2 qualifiers describe this route; a level-1 certificate never sets or inherits them
									if (typeof originGeneration === 'string' && nodeState.originGeneration !== originGeneration) {
										nodeState.originGeneration = originGeneration;
										qualifiersChanged = true;
									}
									const covers = fullCoverage === true;
									if (typeof originGeneration === 'string' && nodeState.fullCoverage !== covers) {
										nodeState.fullCoverage = covers;
										qualifiersChanged = true;
									}
								}
							if (originFloorRevocations)
								for (const revocation of originFloorRevocations) {
									const nodeId = Array.isArray(revocation) ? revocation[0] : revocation;
									const generation = Array.isArray(revocation) ? revocation[1] : undefined;
									// a route that never certified the origin has nothing to revoke, and must not make it known here
									const nodeState = nodeStates.find((existingNode) => existingNode.id === nodeId);
									if (!nodeState || nodeState.floorRevoked === true) continue;
									// a route at level 1 still stands for the generation it last certified
									if (
										generation !== undefined &&
										(nodeState.originGeneration ?? nodeState.lastGeneration) !== generation
									)
										continue;
									if (generation === undefined && typeof nodeState.originGeneration !== 'string') {
										// a level-1 floor has no generation to stay revoked within: clear it, and a later certificate floors again
										if (nodeState.closedFloor !== undefined || nodeState.relayable) {
											nodeState.closedFloor = undefined;
											nodeState.relayable = false;
											originCursorsChanged = true;
										}
										continue;
									}
									nodeState.floorRevoked = true;
									nodeState.closedFloor = undefined;
									nodeState.relayable = false;
									qualifiersChanged = true;
								}
							if (originRouteStates)
								for (const [
									nodeId,
									certifiedFrom,
									partialHistory,
									hole,
									generation,
									fullCoverage,
									answeredWhole,
									copiedWhole,
								] of originRouteStates) {
									// a mark for a generation the route has not certified is ignored, so it must not add the origin
									let nodeState =
										generation === undefined
											? nodeStateIn(nodeStates, nodeId)
											: nodeStates.find((existingNode) => existingNode.id === nodeId);
									// the origin itself replays its whole log of this generation to a route that holds nothing of it,
									// before any floor names the generation
									if (
										answeredWhole === true &&
										certifiedFrom === 0 &&
										typeof generation === 'string' &&
										nodeId === event.remoteNodeIds[0] &&
										holdsNothingOfOrigin(nodeState)
									) {
										nodeState ??= nodeStateIn(nodeStates, nodeId);
										nodeState.originGeneration = generation;
										qualifiersChanged = true;
									}
									if (
										generation !== undefined &&
										(nodeState?.originGeneration ?? nodeState?.lastGeneration) !== generation
									)
										continue;
									// only the origin's own copy holds every row it has of itself; the mark names the generation it held
									if (copiedWhole !== undefined && nodeId === event.remoteNodeIds[0]) {
										const wholeByCopy = typeof copiedWhole === 'string' ? copiedWhole : undefined;
										if (wholeByCopyCurrent(nodeState.wholeByCopy, existingSeq?.seqId) !== wholeByCopy) {
											nodeState.wholeByCopy = wholeByCopy;
											qualifiersChanged = true;
										}
									}
									if (
										typeof certifiedFrom === 'number' &&
										Number.isFinite(certifiedFrom) &&
										certifiedFrom >= 0 &&
										nodeState.certifiedFrom !== certifiedFrom
									) {
										// a route certifies from one point; a new floor-only start that is not lower keeps the older mark
										if (!(nodeState.certifiedFrom <= certifiedFrom)) {
											nodeState.certifiedFrom = certifiedFrom;
											qualifiersChanged = true;
										}
									}
									if (partialHistory === false && nodeState.hole === true) {
										// a completed base copy makes the route whole again, holes included
										nodeState.hole = undefined;
										qualifiersChanged = true;
									}
									if (partialHistory !== undefined && nodeState.partialHistory !== partialHistory) {
										nodeState.partialHistory = partialHistory;
										// a widened route holds nothing below its position for the new tables
										if (partialHistory) nodeState.certifiedFrom = undefined;
										qualifiersChanged = true;
									}
									if (hole === true && nodeState.hole !== true) {
										nodeState.hole = true;
										qualifiersChanged = true;
									}
									if (
										fullCoverage === true &&
										typeof nodeState.originGeneration === 'string' &&
										nodeState.fullCoverage === false
									) {
										nodeState.fullCoverage = true;
										qualifiersChanged = true;
									}
								}
							// an origin new to the row is a new admission fact, so a replay admitted before it rechecks
							if (nodeStates.length > nodeCount) qualifiersChanged = true;
							if (qualifiersChanged) originCursorsChanged = true;
							const seqId = Math.max(existingSeq?.seqId ?? 1, event.localTime || 0);
							// compared with the persisted row, not the cache, which moves before this write lands
							if (!advancesSequence && !originCursorsChanged && seqId === existingSeq?.seqId) return;
							logger.trace?.(
								'Received txn',
								databaseName,
								seqId,
								new Date(seqId),
								event.localTime,
								new Date(event.localTime),
								event.remoteNodeIds
							);
							// the mark moves with the row, so one an earlier build carried through its own write reads as stale
							const routeNode = nodeStates.find((existingNode) => existingNode.id === event.remoteNodeIds[0]);
							if (routeNode?.wholeByCopy !== undefined) {
								const mark =
									typeof routeNode.wholeByCopy === 'string'
										? routeNode.wholeByCopy
										: wholeByCopyCurrent(routeNode.wholeByCopy, existingSeq?.seqId);
								routeNode.wholeByCopy = mark === undefined ? undefined : [mark, seqId];
							}
							const seqRecord = { seqId, nodes: nodeStates };
							// On RocksDB `put` is aliased to `putSync` (see openRocksDatabase), so writing
							// the cursor directly absorbs RocksDB write-stall back-pressure on the event
							// loop — during bulk catch-up a single call has been measured blocking for
							// 101s, which also stops this worker's keep-alives and gets the subscription
							// torn down by the sender's receive watchdog (harper-pro#603). Staging into a
							// transaction and committing it is the natively-async write path: the stage is
							// an in-memory WriteBatch append and the stall is absorbed off-thread by the
							// commit. Awaiting it keeps the same ordering as the blocking call did, and
							// back-pressures the apply loop instead of freezing it.
							if (isRocksDB) {
								const seqTransaction = new RocksTransaction((dbisDb as any).store);
								try {
									(dbisDb as any).putSync(seqKey, seqRecord, { transaction: seqTransaction });
								} catch (error) {
									// Staging failed (encoding, or the store closing under a shutdown race), so
									// nothing will commit this transaction. Abort it rather than leaking a native
									// transaction that would pin a snapshot and hold off compaction.
									try {
										seqTransaction.abort();
									} catch {}
									throw error;
								}
								return commitTrackedRocksTransaction(seqTransaction, dbisDb, (primaryStore as any).rootStore).then(
									(result) => {
										// once the row is readable on every thread, an admitted checkpoint rechecks against it
										if (qualifiersChanged) {
											try {
												bumpOriginStateEpoch((primaryStore as any).rootStore);
											} catch (error) {
												logger.warn?.('Could not publish the origin state epoch', error);
											}
										}
										return result;
									},
									(error) => {
										// A rejected commit leaves the handle open too, so release it here as well —
										// same reason as the staging failure above, and the same shape as the
										// eviction paths' commit failures (see evict/commitItems below).
										try {
											seqTransaction.abort();
										} catch {}
										throw error;
									}
								);
							}
							return dbisDb.put(seqKey, seqRecord);
						};
						const defaultStream: SourceTxnStream = { txn: undefined, lastSequenceId: undefined };
						let taggedStreams: WeakMap<object, SourceTxnStream> | undefined;
						let abandonable: Set<SourceTxnStream> | undefined;
						const abortSourceTxn = async (txn) => {
							txn.sourceAborted = true;
							txn.abortSource(new Error('Source connection ended mid-transaction'));
							try {
								await txn.committed;
							} catch {}
						};
						// we listen for events by iterating through the async iterator provided by the subscription
						for await (const event of subscription) {
							const txnStreamKey = event?.txnStream;
							let stream = defaultStream;
							if (txnStreamKey !== undefined) {
								if (typeof txnStreamKey !== 'object' || txnStreamKey === null) {
									logger.error?.('A source event txnStream must be an object; dropping the event', txnStreamKey);
									continue;
								}
								stream = (taggedStreams ??= new WeakMap()).get(txnStreamKey);
								if (!stream) taggedStreams.set(txnStreamKey, (stream = { txn: undefined, lastSequenceId: undefined }));
							}
							if (event.beginTxn && event.onAbandoned) {
								stream.onAbandoned = event.onAbandoned;
								(abandonable ??= new Set()).add(stream);
							}
							let txnInProgress = stream.txn;
							let failureEvent = event;
							let failurePosition: number | undefined;
							let applied = false;
							try {
								failurePosition = event?.timestamp;
								if (!event || typeof event !== 'object') {
									logger.error?.('Bad subscription event', event);
									continue;
								}
								const firstWrite = event.type === 'transaction' ? event.writes[0] : event;
								if (!firstWrite) {
									logger.error?.('Bad subscription event', event);
									await notifyReplicatedApplyFailure(
										databaseName,
										event,
										failurePosition,
										new Error('Subscription transaction has no writes'),
										tableName
									);
									continue;
								}
								event.source = source;
								// Writes applied here come from the canonical source of truth (a replication peer or an
								// external caching source), so a transient write conflict must never drop the write —
								// there is no re-subscribe / sequence-id-resume path to recover it. Mark the context so the
								// commit retries such conflicts without a cap (see DatabaseTransaction commit).
								event.sourceApply = true;
								event[REPLICATION_APPLY] = source.isReplicator === true;
								event[SOURCE_APPLY_POSITION] = failurePosition;
								if (event.type === 'abort_txn') {
									taggedStreams?.delete(txnStreamKey);
									stream.txn = undefined;
									if (txnInProgress) await abortSourceTxn(txnInProgress);
									applied = true;
									continue;
								}
								if (event.type === 'end_txn') {
									// Capture the in-progress transaction in a stable local: the loop variable is reset
									// once this transaction completes (below), but the commit await and the sequence record
									// still need to reference it afterward.
									const committingTxn = txnInProgress;
									if (committingTxn) {
										failureEvent = committingTxn;
										failurePosition = committingTxn[SOURCE_APPLY_POSITION];
									}
									committingTxn?.resolve();
									if (stream.held) {
										// The source is replaying from before an earlier failure, which re-delivers this
										// transaction too: commit it, but record nothing past the failure.
										try {
											if (committingTxn) await committingTxn.committed;
										} finally {
											txnInProgress = stream.txn = undefined;
										}
										applied = true;
										continue;
									}
									const advancesSequence = !!event.localTime && stream.lastSequenceId !== event.localTime;
									// Backpressure: wait for the transaction's commit to land before recording the sequence
									// id or pulling the next event. This serializes the apply loop so bulk ingest can't
									// outrun the commit/conflict-check window, and guarantees the sequence id never
									// advances past an uncommitted write (which would diverge this node from its peers).
									let committed;
									try {
										committed = committingTxn ? await committingTxn.committed : undefined;
										applied = true;
										if (event.onCommit && (stream.failure === undefined || !event.onFailure)) {
											// the onCommit callback can be async and carry associated work (e.g. blob
											// transfer); wait for it too before recording the sequence id. Pass the commit
											// resolution through, as callbacks may use the committed txn time.
											await event.onCommit(committed);
										}
									} catch (error) {
										const failure = stream.failure ?? { error, position: failurePosition, event: failureEvent };
										stream.failure = undefined;
										if (event.onFailure && (await event.onFailure(failure.error, failure.position))) {
											stream.held = true;
											applied = true; // the replay applies it, so there is no hole to report
										} else if (failure.error !== error) {
											await notifyReplicatedApplyFailure(
												databaseName,
												failure.event,
												failure.position,
												failure.error,
												tableName
											);
										}
										throw error;
									} finally {
										// Always clear the completed transaction so a later standalone write isn't appended
										// to it (and lost), and a failed commit's rejected promise isn't re-awaited on the
										// next beginTxn (which would brick the apply loop).
										txnInProgress = stream.txn = undefined;
									}
									// A transaction this end_txn closes over failed earlier (when a later beginTxn closed it), so
									// neither onCommit nor the sequence id may pass it; the source decides whether to replay.
									const failure = stream.failure;
									stream.failure = undefined;
									if (failure !== undefined) {
										if (event.onFailure && (await event.onFailure(failure.error, failure.position))) stream.held = true;
										else
											await notifyReplicatedApplyFailure(
												databaseName,
												failure.event,
												failure.position,
												failure.error,
												tableName
											);
										if (event.onFailure) continue;
									}
									// Only reached when the commit succeeded; a failure propagates to the handler's catch
									// and the sequence id is intentionally not advanced past the unapplied write.
									if (
										event.remoteNodeIds?.length > 0 &&
										(advancesSequence ||
											event.originCursors?.length > 0 ||
											admitsOriginFloors(event) ||
											event.originRouteStates?.length > 0 ||
											event.originFloorRevocations?.length > 0)
									)
										try {
											await updateRecordedSequenceId(event, advancesSequence, committingTxn?.nodeId);
										} catch (error) {
											// the transaction landed but its position and route state did not: the source that attached
											// them must learn it, or it counts them as recorded
											if (event.onFailure && (await event.onFailure(error, failurePosition, true))) stream.held = true;
											throw error;
										}
									// only once recorded: a repeat of a position whose commit or write failed must write it again
									if (advancesSequence && event.remoteNodeIds?.length > 0) stream.lastSequenceId = event.localTime;
									continue;
								}
								if (txnInProgress) {
									if (event.beginTxn) {
										// Starting a new transaction closes the existing one. When transactions are
										// delimited by consecutive beginTxn events (end_txn only arrives after the final
										// one), this is the backpressure point for all but the last transaction: wait for
										// the prior commit to land before applying the next so the sequence id can't
										// advance past an uncommitted write.
										txnInProgress.resolve();
										try {
											await txnInProgress.committed;
										} catch (error) {
											// Transient conflicts retry without limit and never reach here, so this is a
											// non-retryable commit failure on the prior transaction. Log and continue (rather
											// than rethrow) so the current beginTxn still starts a fresh transaction with
											// correct boundaries instead of having its writes applied as standalone ones.
											logger.error?.('source-applied transaction commit failed during apply', error);
											// a tagged stream's end_txn reports it, once the source has decided whether to replay it
											if (txnStreamKey === undefined)
												await notifyReplicatedApplyFailure(
													databaseName,
													txnInProgress,
													txnInProgress[SOURCE_APPLY_POSITION],
													error,
													tableName
												);
											else
												stream.failure ??= {
													error,
													position: txnInProgress[SOURCE_APPLY_POSITION],
													event: txnInProgress,
												};
										} finally {
											// Clear it regardless of outcome so a rejected commit isn't re-awaited on the
											// next beginTxn (which would brick the apply loop).
											txnInProgress = stream.txn = undefined;
										}
									} else {
										// write in the current transaction if one is in progress
										txnInProgress.writePromises.push(stageWrite(event, txnInProgress));
										continue;
									}
								}
								// A source that reports no log position of its own (no `timestamp`) has only one clock,
								// so its record version doubles as the apply transaction's timestamp. A replication
								// receiver always sets `timestamp` from the origin's log key and never reaches this.
								if (!event.timestamp && event.version) event.timestamp = event.version;
								const commitResolution = transaction(event, () => {
									if (event.type === 'transaction') {
										// if it is a transaction, we need to individually iterate through each write event
										const promises: Promise<any>[] = [];
										for (const write of event.writes) {
											try {
												promises.push(stageWrite(write, event));
											} catch (error) {
												(error as Error).message +=
													' writing ' + JSON.stringify(write) + ' of event ' + JSON.stringify(event);
												throw error;
											}
										}
										return Promise.all(promises);
									} else if (event.type === 'define_schema') {
										// ensure table has the provided attributes
										const updatedAttributes = this.attributes.slice(0);
										let hasChanges = false;
										for (const attribute of event.attributes) {
											if (!updatedAttributes.find((existing) => existing.name === attribute.name)) {
												updatedAttributes.push(attribute);
												hasChanges = true;
											}
										}
										if (hasChanges || event.fullTextIndexes !== undefined || event.fullTextFields !== undefined) {
											const schemaVersion = (this as any).schemaVersion;
											const definedTable: any = table({
												table: tableName,
												database: databaseName,
												attributes: updatedAttributes,
												fullTextIndexes: event.fullTextIndexes,
												fullTextFields: event.fullTextFields,
												origin: 'cluster',
											});
											if (definedTable.schemaVersion !== schemaVersion)
												signalling.signalSchemaChange(
													new SchemaEventMsg(process.pid, OPERATIONS_ENUM.CREATE_TABLE, databaseName, tableName)
												);
										}
									} else {
										if (event.beginTxn) {
											// if we are beginning a new transaction, we record the current
											// event/context as transaction in progress and then future events
											// are applied with that context until the next transaction begins/ends
											const txn = (txnInProgress = stream.txn = event);
											txn.writePromises = [stageWrite(event, event)];
											return new Promise((resolve, reject) => {
												// callback for when this transaction is finished (will be called on next txn begin/end).
												txn.resolve = () => resolve(Promise.all(txn.writePromises)); // and make sure we wait for the write update to finish
												txn.abortSource = reject;
											});
										}
										return writeUpdate(event, event);
									}
								});
								if (txnInProgress) txnInProgress.committed = commitResolution;

								if (event.onCommit) {
									if (txnInProgress) {
										// begin_txn: commitResolution stays pending until the matching end_txn, so it
										// can't be awaited here; onCommit is awaited at end_txn once the commit lands.
										if (commitResolution) commitResolution.then(event.onCommit, noop);
										else event.onCommit();
									} else {
										// standalone write: backpressure on the commit before pulling the next event,
										// and pass the commit resolution through to the callback.
										const committed = commitResolution ? await commitResolution : undefined;
										applied = true;
										await event.onCommit(committed);
									}
								} else if (commitResolution && !txnInProgress) {
									// standalone write with no onCommit: still backpressure on the commit.
									await commitResolution;
								}
							} catch (error) {
								logger.error?.('error in subscription handler', error);
								if (!applied)
									await notifyReplicatedApplyFailure(databaseName, failureEvent, failurePosition, error, tableName);
							} finally {
								// every exit tells the source the frame is done with, committed or not
								const type = event?.type;
								if (type === 'end_txn' || type === 'abort_txn') {
									event.onSettled?.();
									if (stream.onAbandoned) {
										stream.onAbandoned = undefined;
										abandonable!.delete(stream);
									}
								}
								while (pendingApplyFailures) {
									const notification = pendingApplyFailures;
									pendingApplyFailures = undefined;
									await notification;
								}
							}
						}
						// The queue closed mid-frame: a source apply is never aborted for its age, so without this abort the
						// frame's rows could commit after its source was told they never would.
						if (abandonable)
							for (const stream of abandonable) {
								const txn = stream.txn;
								stream.txn = undefined;
								if (txn) await abortSourceTxn(txn);
								stream.onAbandoned?.();
							}
					}
				} catch (error) {
					logger.error?.(error);
				}
			})();
			return this;
		}
		// define a caching table as one that has a origin source with a get
		static get isCaching() {
			return hasSourceGet;
		}

		/** Indicates if the events should be revalidated when they are received. By default we do this if the get
		 * method is overriden */
		static get shouldRevalidateEvents() {
			return this.prototype.get !== TableResource.prototype.get;
		}

		/**
		 * Gets a resource instance, as defined by the Resource class, adding the table-specific handling
		 * of also loading the stored record into the resource instance.
		 * @param target
		 * @param request
		 * @param resourceOptions An important option is ensureLoaded, which can be used to indicate that it is necessary for a caching table to load data from the source if there is not a local copy of the data in the table (usually not necessary for a delete, for example).
		 * @returns
		 */
		static getResource<Record extends object = any>(
			target: RequestTarget,
			request: Context,
			resourceOptions?: any
		): Promise<TableResourceInstance<Record>> | TableResourceInstance<Record> {
			const held = (request as any)?.transaction?.isReplay ? undefined : databaseLiveHoldReason(tableRootStore);
			if (held && !databaseResidencyBlockReason(databaseName)) throw new DatabaseShardingHeldError(databaseName, held);
			if (databaseDropPrepared(tableRootPath) || databaseCommitsSuspended(tableRootStore, true))
				throw new DatabaseClosingError(
					databaseName,
					!(request as any)?.transaction?.root && !(request as any)?.transaction?.snapshotFree,
					databaseResidencyBlockReason(databaseName)
				);
			if (
				residencyPolicy &&
				(target == null || (typeof target === 'object' && (target.isCollection || target.id == null)))
			) {
				const reason = databaseBaselineHoldReason(tableRootStore, request?.transaction);
				if (reason) throw new DatabaseShardingHeldError(databaseName, reason);
			}
			const resource: TableResource = super.getResource(target, request, resourceOptions) as any;
			if (this !== TableResource) recordOwnBaseline(resource); // only a subclass can declare fields
			const condition = request?.[WRITE_CONDITION];
			if (
				condition &&
				!condition.prepared &&
				// an own verb may look up other records first, or delegate through a base table class
				(condition.optional
					? condition.Resource.primaryStore === primaryStore && isRecordOf(condition.recordId, target)
					: condition.Resource === this)
			) {
				condition.prepared = true;
				// the client's validator came from the HTTP class's representation
				const { Resource: HttpClass } = condition;
				if (
					target.id == null ||
					target.isCollection ||
					target.property ||
					target.select ||
					HttpClass.source ||
					HttpClass.get !== Resource.get ||
					HttpClass.prototype.get !== TableResource.prototype.get
				) {
					declineCondition(
						condition,
						'Conditional writes require a single local table record with its default representation'
					);
				} else {
					condition.id = target.id;
					// the default-scope lock this table would take is refused while cluster record locks are off
					if (
						condition.lock &&
						isRocksDB &&
						TableResource.replicate !== false &&
						getClusterLockTransport(databaseName)?.disabled === true
					)
						condition.lock = false;
					txnForContext(request);
				}
			}
			if (this.loadAsInstance !== false) {
				return resource._loadRecord(target, request, resourceOptions);
			}
			return resource;
		}
		_loadRecord(
			target: RequestTarget,
			request: Context,
			resourceOptions?: any
		): MaybePromise<TableResourceInstance<Record>> {
			const id = target && typeof target === 'object' ? target.id : target;
			if (id == null) return this;
			checkValidId(id);
			try {
				if (this.getRecord?.()) return this; // already loaded, don't reload, current version may have modifications
				return loadRecord(
					id as Id,
					request,
					resourceOptions,
					target,
					this,
					TableResource.#installLocalEntry,
					TableResource.#installLoadedEntry
				);
			} catch (error) {
				if (error.message.includes('Unable to serialize object')) error.message += ': ' + JSON.stringify(id);
				throw error;
			}
		}
		// Reusable only for the key this instance read and while #entry is the entry that read returned: a source fill
		// or retry replaces #entry, and ensureLoaded() can evict it in place, so ensureLoaded() drops the receipt.
		#commitBaseTxn(id: Id) {
			const baseReadTxn = this.#baseReadTxn;
			if (!baseReadTxn || this.#baseReadEntry !== this.#entry) return;
			const receiverId = this.getId();
			if (Object.is(id, receiverId) || writeKeyId(id) === writeKeyId(receiverId)) return baseReadTxn;
		}
		static _updateResource(resource, entry) {
			resource.#entry = entry;
			resource.#entryLoaded = true;
			resource.#record = entry?.value ?? null;
			resource.#version = entry?.version;
		}
		static #installLocalEntry(resource: TableResource, entry: Entry | undefined, baseReadTxn?: any) {
			if (entry) {
				TableResource._updateResource(resource, entry);
			} else {
				resource.#entryLoaded = true;
				resource.#record = null;
			}
			if (baseReadTxn) {
				resource.#baseReadTxn = baseReadTxn;
				resource.#baseReadEntry = entry;
			}
			return resource;
		}
		static #installLoadedEntry(resource: TableResource, entry: Entry | undefined) {
			TableResource._updateResource(resource, entry);
			return resource;
		}
		/**
		 * This is a request to explicitly ensure that the record is loaded from source, rather than only using the local record.
		 * This will load from source if the current record is expired, missing, or invalidated.
		 * @returns
		 */
		ensureLoaded() {
			this.#baseReadTxn = undefined;
			const loadedFromSource = ensureLoadedFromSource(
				(this.constructor as any).source,
				this.getId(),
				this.#entry,
				this.getContext()
			);
			if (loadedFromSource) {
				return when(loadedFromSource as Promise<Entry>, (entry) => {
					TableResource._updateResource(this, entry);
				});
			}
		}
		// #section: lifecycle-admin
		static getNewId(): any {
			const type = primaryKeyAttribute?.type;
			// the default Resource behavior is to return a GUID, but for a table we can return incrementing numeric keys if the type is (or can be) numeric
			if (type === 'String' || type === 'ID') return super.getNewId();
			if (isReadOnlyMode()) throw readOnlyModeError();
			if (!idIncrementer) {
				// all threads will use a shared buffer to atomically increment the id; it holds zero until one seeds it
				const counter = new BigInt64Array(
					primaryStore.getUserSharedBuffer('id', new ArrayBuffer(8))
				) as BigInt64ArrayAndMaxSafeId;
				let idAllocation = readIdAllocation();
				let liveId = Atomics.load(counter, 0);
				if (liveId === 0n) {
					let lastKey;
					if (
						idAllocation &&
						idAllocation.nodeName === server.hostname &&
						(!hasOtherProcesses(primaryStore) || idAllocation.pid === process.pid)
					) {
						// the database has an existing id allocation that we can continue from
						const startingId = idAllocation.start;
						const endingId = idAllocation.end;
						lastKey = startingId;
						// once it is loaded, we need to find the last key in the allocated range and start from there
						for (const key of primaryStore.getKeys({ start: endingId, end: startingId, limit: 1, reverse: true })) {
							lastKey = key;
						}
					} else {
						// we need to create a new id allocation
						idAllocation = createNewAllocation(idAllocation);
						lastKey = idAllocation.start;
					}
					liveId = Atomics.compareExchange(counter, 0, 0n, BigInt(lastKey) + 1n);
					if (liveId === 0n) liveId = BigInt(lastKey) + 1n;
					else idAllocation = readIdAllocation();
				}
				idIncrementer = counter;
				// joining a live counter (another thread, or a clear() since) takes a stored end only if it covers the
				// counter; otherwise the first id extends from it
				const live = Number(liveId);
				idIncrementer.maxSafeId =
					idAllocation && idAllocation.start < live && live <= idAllocation.end ? idAllocation.end : 0;
			}
			// this is where we actually do the atomic incrementation. All the threads should be pointing to the same
			// memory location of this incrementer, so we can be sure that the id is unique and sequential.
			let nextId = Number(Atomics.add(idIncrementer, 0, 1n));
			const asyncIdExpansionThreshold = type === 'Int' ? 0x200 : 0x100000;
			if (nextId + asyncIdExpansionThreshold >= idIncrementer.maxSafeId) {
				const updateEnd = (inTxn?: boolean) => {
					let idAfter = (type === 'Int' ? Math.pow(2, 31) : Math.pow(2, 49)) - 1;
					const readTxn = inTxn ? undefined : primaryStore.useReadTransaction?.();
					// get the latest id after the read transaction to make sure we aren't reading any new ids that we assigned from this node
					const newestId = Number(idIncrementer[0]);
					// from the live counter, not this call's id: a queued extension runs after other ids were issued
					const proposedEnd = newestId + (type === 'Int' ? 0x3ff : 0x3fffff);
					try {
						for (const key of primaryStore.getKeys({
							start: newestId,
							end: idAfter,
							limit: 1,
							transaction: readTxn,
						})) {
							idAfter = key;
						}
					} finally {
						readTxn?.done();
					}
					const updatedIdAllocation = readIdAllocation();
					const liveId = Number(idIncrementer[0]);
					if (
						updatedIdAllocation &&
						!(updatedIdAllocation.start <= newestId && newestId <= updatedIdAllocation.end) &&
						updatedIdAllocation.start < liveId &&
						liveId <= updatedIdAllocation.end
					) {
						// a sibling relocated the counter into the stored range after this extension read it
						idIncrementer.maxSafeId = updatedIdAllocation.end;
						return;
					}
					// a range that does not hold the counter (missing, or another range) cannot bound the ids it issues
					const storedHoldsCounter = updatedIdAllocation?.start <= newestId;
					if (proposedEnd < idAfter) {
						// note that this is just a noop/direct callback if we are inside the sync transaction
						// first check to see if it actually got updated by another thread
						if (storedHoldsCounter && updatedIdAllocation.end > proposedEnd - 100) {
							// the allocation was already updated by another thread; its end can lie past the key this scan found
							idIncrementer.maxSafeId = Math.min(updatedIdAllocation.end, idAfter - 1);
							return;
						}
						if (!storedHoldsCounter)
							logger.warn?.(`Id range allocation for table ${tableName} does not hold its counter, storing it again`);
						logger.info?.('New id allocation', newestId, proposedEnd);
						idIncrementer.maxSafeId = replaceIdAllocation(updatedIdAllocation, {
							start: storedHoldsCounter ? updatedIdAllocation.start : newestId,
							end: proposedEnd,
							nodeName: server.hostname,
							pid: process.pid,
						}).end;
					} else {
						// indicate that we have run out of ids in the allocated range, so we need to allocate a new range
						logger.warn?.(
							`Id conflict detected, starting new id allocation range, attempting to allocate to ${proposedEnd}, but id of ${idAfter} detected`
						);
						const idAllocation = createNewAllocation(updatedIdAllocation);
						// reassign the incrementer to the new range/starting point
						if (!idAllocation.alreadyUpdated) Atomics.store(idIncrementer, 0, BigInt(idAllocation.start + 1));
						// and we set the maximum safe id to the end of the allocated range before we check for conflicting ids again
						idIncrementer.maxSafeId = idAllocation.end;
					}
				};
				if (nextId + asyncIdExpansionThreshold === idIncrementer.maxSafeId) {
					// if we are getting kind of close to the end, we try to update it asynchronously
					setImmediate(() => {
						if (disposed) return;
						try {
							updateEnd();
						} catch (error) {
							// the bound is unchanged, so the synchronous extension retries near the end
							logger.warn?.(`Id range extension for table ${tableName} failed`, error);
						}
					});
				} else if (nextId + 100 >= idIncrementer.maxSafeId) {
					logger.warn?.(
						`Synchronous id allocation required on table ${tableName}${
							type == 'Int'
								? ', it is highly recommended that you use Long or Float as the type for auto-incremented primary keys'
								: ''
						}`
					);
					// if we are very close to the end, synchronously update
					for (let reissues = 0; ; reissues++) {
						primaryStore.transactionSync(() => updateEnd(true));
						// the extension scans from the live counter, which is past this id, and a hard kill can lose the range
						// end that covered stored rows (harper#4609)
						if (!isStoredKey(nextId)) break;
						if (reissues === MAX_ID_REISSUES)
							throw new ServerError(`Unable to allocate a new id in table ${tableName}`, 503);
						logger.warn?.(`Id ${nextId} in table ${tableName} is already stored, issuing another`);
						nextId = Number(Atomics.add(idIncrementer, 0, 1n));
					}
				}
				//TODO: Add a check to recordUpdate to check if a new id infringes on the allocated id range
			}
			return nextId;
			function createNewAllocation(expectedAllocation) {
				// there is no id allocation (or it is for the wrong node name or used up), so we need to create one
				// start by determining the max id for the type
				const maxId = (type === 'Int' ? Math.pow(2, 31) : Math.pow(2, 49)) - 1;
				let safeDistance = maxId / 4; // we want to allocate ids in a range that is at least 1/4 of the total id space from ids in either direction
				let idBefore: number, idAfter: number;
				let complained = false;
				let lastKey;
				let idAllocation;
				do {
					// we start with a random id and verify that there is a good gap in the ids to allocate a decent range
					lastKey = Math.floor(Math.random() * maxId);
					idAllocation = {
						start: lastKey,
						end: lastKey + (type === 'Int' ? 0x400 : 0x400000),
						nodeName: server.hostname,
						pid: process.pid,
					};
					idBefore = 0;
					// now find the next id before the last key
					for (const key of primaryStore.getKeys({ start: lastKey, end: true, limit: 1, reverse: true })) {
						idBefore = key;
					}
					idAfter = maxId;
					// and next key after
					for (const key of primaryStore.getKeys({ start: lastKey + 1, end: maxId, limit: 1 })) {
						idAfter = key;
					}
					safeDistance *= 0.875; // if we fail, we try again with a smaller range, looking for a good gap without really knowing how packed the ids are
					if (safeDistance < 1000 && !complained) {
						complained = true;
						logger.error?.(
							`Id allocation in table ${tableName} is very dense, limited safe range of numbers to allocate ids in${
								type === 'Int'
									? ', it is highly recommended that you use Long or Float as the type for auto-incremented primary keys'
									: ''
							}`,
							lastKey,
							idBefore,
							idAfter,
							safeDistance
						);
					}
					// see if we maintained an adequate distance from the surrounding ids
				} while (!(safeDistance < idAfter - lastKey && (safeDistance < lastKey - idBefore || idBefore === 0)));
				const committedAllocation = replaceIdAllocation(expectedAllocation, idAllocation);
				if (committedAllocation === idAllocation) {
					logger.info?.('Allocated new id range', idAllocation);
					return idAllocation;
				}
				logger.debug?.('Looks like ids were already allocated');
				return { alreadyUpdated: true, ...committedAllocation };
			}
		}

		/**
		 * Set TTL expiration for records in this table. On retrieval, record timestamps are checked for expiration.
		 * This also informs the scheduling for record eviction.
		 * @param opts Time in seconds until records expire, or an options object with `expiration`, `eviction`,
		 * and `scanInterval` (all in seconds, all optional). Number form preserves any previously configured
		 * eviction/scanInterval; object form replaces all three, unless it names only the replica options. An internal schema ownership-only call with
		 * none of those values preserves the settings already loaded from the catalog, and so does an internal
		 * schema call with no TTL on a thread whose application code configured one.
		 * Either form then scans for expired records every `scanInterval`, or a quarter of expiration + eviction
		 * when none is configured, or daily (for per-record expiry) when the table has no TTL. A rejected value
		 * changes nothing.
		 */
		static setTTLExpiration(
			opts:
				| number
				| {
						expiration?: number;
						eviction?: number;
						scanInterval?: number;
						replicaExpiration?: number;
						replicaRefreshFraction?: number;
						fromSchema?: boolean;
						isolatedApplicationOwner?: boolean;
				  }
		) {
			if (opts == null || (typeof opts !== 'number' && typeof opts !== 'object'))
				throw new Error('Invalid expiration value type');
			const qualifiedName = `${databaseName}.${tableName}`;
			const byNumber = typeof opts === 'number';
			const expirationSeconds = ttlSecondsOf(qualifiedName, 'expiration', byNumber ? opts : opts.expiration);
			const evictionSeconds = byNumber ? undefined : ttlSecondsOf(qualifiedName, 'eviction', opts.eviction);
			const scanIntervalSeconds = byNumber ? undefined : ttlSecondsOf(qualifiedName, 'scanInterval', opts.scanInterval);
			const validatedReplicaExpirationMs = byNumber ? undefined : replicaExpirationMsOf(opts.replicaExpiration);
			const validatedRefreshFraction = byNumber ? undefined : replicaRefreshFractionOf(opts.replicaRefreshFraction);
			const previousReplicaExpirationMs = replicaExpirationMs;
			const ownedCleanup = ownsCleanup();
			if (validatedReplicaExpirationMs !== undefined)
				replicaExpirationMs = isRocksDB ? validatedReplicaExpirationMs : 0;
			if (validatedRefreshFraction !== undefined) replicaRefreshFraction = validatedRefreshFraction;
			const declaredHere = !byNumber && opts.fromSchema;
			const isolatedApplicationOwner = declaredHere && opts.isolatedApplicationOwner;
			// a schema without a TTL does not clear one this thread's application code configured
			const keepApplicationTtl =
				declaredHere && applicationTtl !== 'none' && !expirationSeconds && !evictionSeconds && !scanIntervalSeconds;
			const preserveLoadedConfiguration =
				!byNumber &&
				(declaredHere || opts.replicaExpiration !== undefined || opts.replicaRefreshFraction !== undefined) &&
				((opts.expiration === undefined && opts.eviction === undefined && opts.scanInterval === undefined) ||
					(keepApplicationTtl && applicationTtl === 'all'));
			if (((!ttlFromLoad && !declaredHere) || isolatedApplicationOwner) && !ttlOwnedByThread) {
				ttlOwnedByThread = true;
				// the scan owner may have changed with this: re-evaluate even if the interval did not
				lastCleanupInterval = undefined;
			}
			if (byNumber) {
				expirationMs = expirationSeconds * 1000;
			} else if (!preserveLoadedConfiguration) {
				// kept here means the application set only the expiration: the rest is the schema's to clear
				if (!keepApplicationTtl) expirationMs = (expirationSeconds ?? 0) * 1000;
				evictionMs = (evictionSeconds ?? 0) * 1000;
				recordScanInterval = (scanIntervalSeconds ?? 0) * 1000;
			}
			if (!preserveLoadedConfiguration && !ttlFromLoad) {
				if (keepApplicationTtl || (!declaredHere && !byNumber)) applicationTtl = 'all';
				else if (declaredHere) applicationTtl = 'none';
				else if (applicationTtl === 'none') applicationTtl = 'expiration';
			}
			if (declaredHere && !preserveLoadedConfiguration) ttlDeclaredBySchema = true;
			const scanWasScheduled = !preserveLoadedConfiguration && (expirationScanScheduled || cleanupTimer);
			if (!preserveLoadedConfiguration) {
				expirationScanScheduled = Boolean(recordScanInterval || expirationMs || evictionMs);
				cleanupInterval = recordScanInterval || (expirationMs + evictionMs) / 4 || DEFAULT_CLEANUP_INTERVAL;
				if (scanWasScheduled && cleanupForExpiry && !expirationScanScheduled) retainExpiryScan = true;
			}
			if (
				replicaTableKnown &&
				(replicaExpirationMs !== previousReplicaExpirationMs || ownsCleanup() !== ownedCleanup)
			) {
				standDownReplicaSweep();
				if (replicaExpirationMs) armReplicaEviction();
			} else if (replicaEvictionArmed) armReplicaEviction();
			armExpiryMaintenance();
		}

		static getResidencyRecord(id: Id) {
			// getSync (not get): callers consume the result synchronously (e.g. residency.includes(...) in a
			// commit callback, or store it as context.previousResidency). On RocksDB get() would return a
			// Promise on a cache miss, breaking those sync consumers once __dbis__ grows past the block cache.
			return (dbisDb as any).getSync([Symbol.for('residency_by_id'), id]);
		}

		static #residencyDeprecationLogged = false;
		static #reportResidencyDeprecation(hookName: 'setResidency' | 'setResidencyById') {
			if (TableResource.#residencyDeprecationLogged) return;
			TableResource.#residencyDeprecationLogged = true;
			const consequence =
				hookName === 'setResidencyById'
					? 'outbound replication sends invalidation entries (residency partials) and inbound replication stores residency stubs for non-resident records instead of evaluating the callback'
					: 'replicated writes that do not carry a residency list fall back to default residency placement instead of evaluating the callback';
			harperLogger.warn?.(
				`Table '${databaseName}.${tableName}' registered ${hookName}, which is deprecated as of Harper 5.4 and unsupported on replication pool workers: they load no application code, so on them ${consequence}. Use the schema @sharded directive instead, or set replication.threads: 0 in harper-config.yaml to keep using ${hookName}.`
			);
		}
		static setResidency(getResidency?: (record: object, context: Context) => ResidencyDefinition) {
			if (residencyPolicy) throw new ClientError(`Cannot call setResidency on @sharded table ${tableName}`, 409);
			if (typeof getResidency === 'function') TableResource.#reportResidencyDeprecation('setResidency');
			TableResource.getResidency = getResidency
				? (record: object, context: Context) => {
						try {
							return getResidency(record, context);
						} catch (error: unknown) {
							(error as Error).message += ` in residency function for table ${tableName}`;
							throw error;
						}
					}
				: defaultGetResidency;
		}
		static setResidencyById(getResidencyById?: (id: Id) => number | void) {
			if (residencyPolicy) throw new ClientError(`Cannot call setResidencyById on @sharded table ${tableName}`, 409);
			if (typeof getResidencyById === 'function') TableResource.#reportResidencyDeprecation('setResidencyById');
			TableResource.getResidencyById =
				getResidencyById &&
				((id: Id) => {
					try {
						return getResidencyById(id);
					} catch (error: unknown) {
						(error as Error).message += ` in residency function for table ${tableName}`;
						throw error;
					}
				});
		}
		static getResidency(record: object, context: Context) {
			if (TableResource.getResidencyById) {
				return TableResource.getResidencyById(record[primaryKey]);
			}
			let count = replicateToCount;
			if (context.replicateTo != undefined) {
				// if the context specifies where we are replicating to, use that
				if (Array.isArray(context.replicateTo)) {
					return context.replicateTo.includes(server.hostname)
						? context.replicateTo
						: [server.hostname, ...context.replicateTo];
				}
				if (context.replicateTo >= 0) count = context.replicateTo;
			}
			if (count >= 0 && server.nodes) {
				// if we are given a count, choose nodes and return them
				const replicateTo = [server.hostname]; // start with ourselves, we should always be in the list
				if (context.previousResidency) {
					// if we have a previous residency, we should preserve it
					// the stored list already names the node that wrote it; repeating this one would shed a replica
					for (const name of context.previousResidency) {
						if (replicateTo.length > count) break;
						if (name !== server.hostname) replicateTo.push(name);
					}
				} else {
					// otherwise need to create a new list of nodes to replicate to, based on available nodes
					// randomize this to ensure distribution of data
					const nodes = server.nodes.map((node) => node.name);
					const startingIndex = Math.floor(nodes.length * Math.random());
					replicateTo.push(...nodes.slice(startingIndex, startingIndex + count));
					const remainingToAdd = startingIndex + count - nodes.length;
					if (remainingToAdd > 0) replicateTo.push(...nodes.slice(0, remainingToAdd));
				}
				return replicateTo;
			}
			return; // returning undefined will return the default residency of replicating everywhere
		}

		/**
		 * Turn on auditing at runtime
		 */
		static enableAuditing() {
			if (audit) return; // already enabled
			audit = true;
			addDeleteRemoval();
			TableResource.audit = true;
		}
		/**
		 * Coerce the id as a string to the correct type for the primary key
		 * @param id
		 * @returns
		 */
		static coerceId(id: string): number | string {
			if (id === '') return null;
			return coerceType(id, primaryKeyAttribute);
		}

		/**
		 * A branch's Table classes deliberately carry the BASE's logical database name so an
		 * application's schema and code resolve unchanged (harper#643). That makes every schema
		 * mutation resolve against the global catalog — a `dropTable()` through a branch would delete
		 * the live base table. Reads and writes are per-branch and unaffected; DDL is refused until a
		 * branch owns a schema identity of its own.
		 */
		static assertSchemaMutable(operation: string) {
			if (!isBranch) return;
			const error: any = new Error(
				`Cannot ${operation} through a branched database: '${tableName}' resolves to the schema of base ` +
					`database '${databaseName}', so the change would apply to the base rather than the branch`
			);
			error.statusCode = 400;
			throw error;
		}

		static async dropTable(options?: { droppedTime?: number; localOnly?: boolean; peer?: boolean }): Promise<boolean> {
			if (databaseName === 'system' && tableName === RESIDENCY_MAP_TABLE)
				throw new ClientError('Installed shard maps cannot be cleared or dropped', 409);
			TableResource.assertSchemaMutable('drop a table');
			const rootStore = primaryStore.rootStore;
			if (
				databaseName === databasePath &&
				rootStore instanceof RocksDatabase &&
				(dbisDb as any).put !== (dbisDb as any).putSync
			)
				throw new Error(
					`Cannot drop ${databaseName}.${TableResource.tableName}: the catalog store's put is asynchronous, so the drop tombstone cannot be made durable before the column families are dropped`
				);
			let primaryCatalogKey = TableResource.tableName + '/';
			const readPrimaryMeta = () => {
				const primaryMeta = (dbisDb as any).getSync(primaryCatalogKey);
				if (primaryMeta || !primaryKey) return primaryMeta;
				const legacyPrimaryKey = `${TableResource.tableName}/${primaryKey}`;
				const legacyPrimaryMeta = (dbisDb as any).getSync(legacyPrimaryKey);
				if (!legacyPrimaryMeta?.isPrimaryKey) return undefined;
				primaryCatalogKey = legacyPrimaryKey;
				return legacyPrimaryMeta;
			};
			const isNodeLocal = (primaryMeta: any) => replicateIsFalse(primaryMeta, TableResource);
			const peerDropTime = options?.peer && Number.isFinite(options.droppedTime) ? options.droppedTime : undefined;
			const keptFromPeer = (primaryMeta: any) =>
				Boolean(options?.peer) &&
				(isNodeLocal(primaryMeta) ||
					(peerDropTime !== undefined && !isDeadGeneration(primaryMeta?.createdTime, peerDropTime)));
			// The peer's fact is kept for relay whatever happens to this generation; a legacy per-table store has no
			// database catalog to hold it.
			const recordPeerDrop = () => {
				if (peerDropTime !== undefined && databaseName === databasePath)
					recordTableDrop(databaseName, TableResource.tableName, peerDropTime);
			};
			// Keeping needs no lock; a drop is rechecked under it, and one already in flight is joined, never refused.
			const currentMeta = readPrimaryMeta();
			if (!currentMeta?.dropping && keptFromPeer(currentMeta)) {
				recordPeerDrop();
				return false;
			}
			// Release post-commit derived-index delivery before any destructive work: the runner's
			// backend must have quiesced before its stores and native file are destroyed, and a
			// same-name recreate must not race an owner still applying to the old generation.
			const derivedIndexRuntime = TableResource.derivedIndexRuntime;
			const restoreDerivedIndexesAfterFailedDrop = () => {
				TableResource.resumeMaintenance();
				try {
					const restored = derivedIndexRuntime?.restoreAfterFailedDrop?.();
					if (TableResource.derivedIndexRuntime === derivedIndexRuntime) TableResource.derivedIndexRuntime = restored;
				} catch (restoreError) {
					if (TableResource.derivedIndexRuntime === derivedIndexRuntime) TableResource.derivedIndexRuntime = undefined;
					logger.error?.(
						`Could not restore derived indexes after failed drop of ${databaseName}.${TableResource.tableName}`,
						restoreError
					);
				}
			};
			try {
				await TableResource.closeMaintenance();
			} catch (error) {
				TableResource.resumeMaintenance();
				throw error;
			}
			try {
				await derivedIndexRuntime?.close(true);
			} catch (error) {
				restoreDerivedIndexesAfterFailedDrop();
				throw error;
			}
			let releaseFullTextRetirementFence: (() => void) | undefined;
			const releaseFullTextRetirement = () => {
				const release = releaseFullTextRetirementFence;
				releaseFullTextRetirementFence = undefined;
				release?.();
			};
			const abortStaleDrop = () => {
				releaseFullTextRetirement();
				derivedIndexRuntime?.completeDrop?.(false);
				TableResource.derivedIndexRuntime = undefined;
				TableResource.cleanup();
				if (databases[databaseName]?.[tableName] === TableResource) delete databases[databaseName][tableName];
			};
			let fullTextDefinitionsForRetirement: Array<Pick<FullTextDefinition, 'name'>> = [
				...TableResource.fullTextIndexes,
			];
			let dropIdentityConfirmed = databaseName !== databasePath;
			let keptByPeerRule = false;
			let releaseLmdbDropMark: (() => void) | undefined;
			let storeGeneration: string | undefined;
			let dropGeneration: string | undefined;
			if (databaseName === databasePath) {
				// Persist a drop tombstone on the primary catalog entry BEFORE any
				// destructive work. If the process dies or a column family drop fails
				// partway through, the tombstone survives with the catalog rows, and
				// the next startup (or a same-name create) completes the drop via
				// completeInterruptedDrop in databases.ts instead of resurrecting
				// the table.
				let tombstoneWrite: any;
				const writeTombstone = () => {
					const primaryMeta = readPrimaryMeta();
					if (
						!primaryMeta ||
						(primaryMeta.tableId != null && primaryMeta.tableId !== tableId) ||
						(rootStore instanceof RocksDatabase && primaryMeta.generation !== tableGeneration)
					)
						return false;
					// Against the row under the lock: another thread may have stamped or redeclared this generation.
					if (!primaryMeta.dropping && keptFromPeer(primaryMeta)) {
						keptByPeerRule = true;
						return false;
					}
					const leavesMarker = !options?.localOnly && !isNodeLocal(primaryMeta) && !OMIT_LIFECYCLE_STAMPS_FOR_TEST;
					dropGeneration = primaryMeta.dropGeneration;
					storeGeneration = primaryMeta.generation;
					const durableFullTextDefinitions =
						rootStore instanceof RocksDatabase
							? [
									...persistedFullTextIndexNames(primaryMeta.fullTextIndexes),
									...persistedFullTextIndexNames(primaryMeta.fullTextIndexRetirements),
								].map((name) => ({ name }))
							: [];
					const attachedFullTextDefinitions = derivedIndexRuntime?.fullTextDefinitions?.() ?? [];
					const definitionsByName = new Map(
						[...durableFullTextDefinitions, ...attachedFullTextDefinitions].map((definition) => [
							definition.name,
							definition,
						])
					);
					fullTextDefinitionsForRetirement = [...definitionsByName.values()];
					if (fullTextDefinitionsForRetirement.length > 0 && !releaseFullTextRetirementFence) {
						releaseFullTextRetirementFence = acquireFullTextRetirementFence(rootStore, TableResource.tableName);
						if (!releaseFullTextRetirementFence)
							throw new ClientError(
								`Cannot drop '${databaseName}.${TableResource.tableName}' while its full-text storage is being retired`,
								409
							);
					}
					if (primaryMeta.dropping) {
						// A joining drop that replicates stamps a tombstone a local-only drop left bare, or raises it.
						const joinedTime = !leavesMarker
							? undefined
							: (peerDropTime ??
								(primaryMeta.droppedTime === undefined
									? tableLifecycleTime(primaryMeta.createdTime ?? createdTime)
									: undefined));
						if (joinedTime !== undefined && !(primaryMeta.droppedTime >= joinedTime)) {
							primaryMeta.droppedTime = joinedTime;
							tombstoneWrite = (dbisDb as any).put(primaryCatalogKey, primaryMeta);
						}
						return true;
					}
					primaryMeta.dropping = true;
					if (leavesMarker)
						primaryMeta.droppedTime = peerDropTime ?? tableLifecycleTime(primaryMeta.createdTime ?? createdTime);
					// Stamps this drop's identity so the interrupted-drop retry budget in
					// databases.ts can be scoped to THIS drop rather than the table name: a
					// worker that exhausts the budget for a table can observe the catalog
					// mid-flight between this drop's completion and a same-name recreate's
					// own drop, without ever seeing a non-tombstoned row to reset on. Keying
					// the budget by generation instead makes the new drop's tombstone carry
					// its own fresh key regardless of what any worker last observed.
					primaryMeta.dropGeneration = primaryMeta.generation ?? randomUUID();
					dropGeneration = primaryMeta.dropGeneration;
					storeGeneration = primaryMeta.generation;
					tombstoneWrite = (dbisDb as any).put(primaryCatalogKey, primaryMeta);
					return true;
				};
				try {
					if (rootStore instanceof RocksDatabase) {
						// withUpdateAttributesLock's locked section cannot be held across an await, so a durable
						// tombstone depends on put being rebound to putSync for RocksDB primary stores.
						dropIdentityConfirmed = withUpdateAttributesLock(
							rootStore,
							`drop table '${databaseName}.${TableResource.tableName}'`,
							writeTombstone
						);
					} else {
						rootStore.transactionSync(() => {
							dropIdentityConfirmed = writeTombstone();
						});
						// as on RocksDB: a schema reload on this thread leaves the tombstone to this drop instead of completing it
						if (dropIdentityConfirmed && dropGeneration) releaseLmdbDropMark = markDropInProgress(dropGeneration);
						if (typeof tombstoneWrite?.then === 'function') await tombstoneWrite;
					}
				} catch (error) {
					releaseLmdbDropMark?.();
					releaseFullTextRetirement();
					restoreDerivedIndexesAfterFailedDrop();
					throw error;
				}
			}
			if (keptByPeerRule) {
				restoreDerivedIndexesAfterFailedDrop();
				recordPeerDrop();
				return false;
			}
			if (!dropIdentityConfirmed) {
				releaseFullTextRetirement();
				abortStaleDrop();
				// the peer's drop judges the generation that replaced this one, once this thread has its class
				const current = databases[databaseName]?.[tableName];
				if (options?.peer && current && current !== TableResource) return current.dropTable(options);
				recordPeerDrop();
				return false;
			}
			TableResource.derivedIndexRuntime = undefined;
			// A get() against a sourcedFrom table resolves to its caller before the resolved
			// record's cache write has committed (see getFromSource) - the write lands "in the
			// background" for latency reasons. Flip this BEFORE removing the table from the
			// schema below: getFromSource() checks it and skips caching (treats the load as
			// noCacheStore) for any call it admits from here on, including one that slipped in
			// through a stale reference to this Table between the two steps.
			droppingTable = true;
			// Remove the table from the in-memory schema immediately so concurrent
			// requests get "table does not exist" instead of racing the column
			// family drops below. If a drop fails past this point the table stays
			// invisible, and the tombstone guarantees the drop completes on the
			// next startup (or on a same-name create).
			if (databases[databaseName]?.[tableName] === TableResource) delete databases[databaseName][tableName];
			try {
				TableResource.cleanup();
			} catch (error) {
				releaseLmdbDropMark?.();
				releaseFullTextRetirement();
				derivedIndexRuntime?.completeDrop?.();
				throw error;
			}
			if (databaseName === databasePath && rootStore instanceof RocksDatabase) {
				try {
					if (!dropGeneration)
						throw new Error(`Cannot drop ${databaseName}.${tableName}: its catalog tombstone has no drop generation`);
					// False when the tombstone stays for a pending full-text retirement, or another thread completed it
					// first; this drop retired its generation either way.
					await retireRocksStores(storeGeneration, dropGeneration);
				} catch (error) {
					releaseFullTextRetirement();
					derivedIndexRuntime?.completeDrop?.();
					throw error;
				}
				derivedIndexRuntime?.completeDrop?.();
				releaseFullTextRetirement();
				recordPeerDrop();
				return true;
			}
			try {
				for (const entry of primaryStore.getRange({ versions: true, snapshot: false, lazy: true })) {
					if (entry.metadataFlags & HAS_BLOBS && entry.value) {
						deleteBlobsInObject(entry.value);
					}
				}
			} catch (error) {
				releaseLmdbDropMark?.();
				releaseFullTextRetirement();
				derivedIndexRuntime?.completeDrop?.();
				throw error;
			}
			if (databaseName === databasePath) {
				// LMDB: drop, then remove the catalog rows, never the reverse (a removed-then-failed
				// drop orphans a store a same-name recreate would reuse), and only while this drop's
				// tombstone is the live primary row.
				const removeTombstonedCatalog = () => {
					const currentPrimary = (dbisDb as any).getSync(primaryCatalogKey);
					if (
						!currentPrimary?.dropping ||
						(currentPrimary.tableId != null && currentPrimary.tableId !== tableId) ||
						currentPrimary.dropGeneration !== dropGeneration
					)
						return false;
					for (const attribute of attributes) {
						dbisDb.remove(TableResource.tableName + '/' + attribute.name);
					}

					promoteTombstoneToDropMarker(
						rootStore,
						dbisDb,
						databaseName,
						TableResource.tableName,
						primaryCatalogKey,
						currentPrimary
					);
					dbisDb.remove(primaryCatalogKey);
					return true;
				};
				let removed: boolean;
				try {
					const currentPrimary = (dbisDb as any).getSync(primaryCatalogKey);
					if (!currentPrimary?.dropping || (currentPrimary.tableId != null && currentPrimary.tableId !== tableId)) {
						abortStaleDrop();
						recordPeerDrop();
						return true;
					}
					const drops = [];
					for (const attribute of attributes) {
						const index = indices[attribute.name];
						if (index) {
							index.customIndex?.resetDerivedStorage?.();
							drops.push(index.drop().catch(ignoreAlreadyDropped));
						}
					}
					drops.push(primaryStore.drop().catch(ignoreAlreadyDropped));
					await Promise.all(drops);
					removed = removeTombstonedCatalog();
					if (removed) await dbisDb.committed;
				} catch (error) {
					releaseFullTextRetirement();
					derivedIndexRuntime?.completeDrop?.();
					throw error;
				} finally {
					releaseLmdbDropMark?.();
				}
				if (!removed) {
					abortStaleDrop();
					throw new Error(
						`Could not complete drop of ${databaseName}.${tableName}: a replacement table became current while the LMDB stores were being dropped`
					);
				}
			} else {
				// legacy table per database. The store to retire is this table's own audit store: nothing
				// assigns `primaryStore.auditStore` — openAuditStore() assigns `rootStore.auditStore`, and
				// this is the reference makeTable() was handed. Awaited so a pass suspended mid-removal has
				// released the primary DBI before it is closed and unlinked.
				try {
					await auditStore?.stopAuditCleanup?.();
					removeStorageReclamation(primaryStore.path);
					await primaryStore.close();
					fs.unlinkSync(primaryStore.path);
				} catch (error) {
					releaseFullTextRetirement();
					derivedIndexRuntime?.completeDrop?.();
					throw error;
				}
			}
			try {
				const message: any = new SchemaEventMsg(process.pid, OPERATIONS_ENUM.DROP_TABLE, databaseName, tableName);
				message.dropTableId = tableId;
				await signalling.signalSchemaChange(message);
				await retireFullTextStorage();
				derivedIndexRuntime?.completeDrop?.();
			} finally {
				releaseFullTextRetirement();
			}
			recordPeerDrop();
			return true;

			async function retireFullTextStorage(): Promise<boolean> {
				if (fullTextDefinitionsForRetirement.length === 0) return true;
				if (derivedIndexRuntime?.retireAfterConfirmedDrop)
					return derivedIndexRuntime.retireAfterConfirmedDrop(fullTextDefinitionsForRetirement);
				else {
					const { retireFullTextIndexes } = await import('./derivedIndexes.ts');
					return retireFullTextIndexes(TableResource, fullTextDefinitionsForRetirement);
				}
			}

			async function retireRocksStores(generation: string | undefined, dropGeneration: string): Promise<boolean> {
				const releaseDropMark = markDropInProgress(dropGeneration);
				try {
					const message: any = new SchemaEventMsg(process.pid, OPERATIONS_ENUM.DROP_TABLE, databaseName, tableName);
					message.dropGeneration = dropGeneration;
					message.dropTableId = tableId;
					await signalling.signalSchemaChange(message);
					// Keep the tombstone's native index names durable until every peer writer
					// has stopped and the wrapper has retired their storage.
					if (!(await retireFullTextStorage())) return false;
					const removed = withUpdateAttributesLock(rootStore, `table '${databaseName}.${tableName}'`, () => {
						const currentPrimary = (dbisDb as any).getSync(primaryCatalogKey);
						if (
							!currentPrimary?.dropping ||
							(currentPrimary.tableId != null && currentPrimary.tableId !== tableId) ||
							currentPrimary.dropGeneration !== dropGeneration
						)
							return false;
						const stores = storeNamesFor(dbisDb, tableName, generation);
						const retiredStores = recordRetiredGeneration(
							dbisDb,
							tableName,
							dropGeneration,
							stores,
							primaryStore.name ?? storeNameFor(primaryCatalogKey, generation)
						);
						const columns = new Set<string>((rootStore as any).columns);
						const droppedStores = new Set<string>();
						for (const key of dbisDb.getKeys({ start: tableName + '/', end: tableName + '0' })) {
							const attributeName = key.slice(tableName.length + 1);
							const store = key === primaryCatalogKey ? primaryStore : indices[attributeName];
							if (!store) {
								const columnName = storeNameFor(key, generation);
								if (columns.has(columnName)) {
									dropColumnFamily(rootStore, columnName);
									droppedStores.add(columnName);
								}
								continue;
							}
							try {
								store.customIndex?.resetDerivedStorage?.();
								store.dropSync();
								droppedStores.add(store.name);
							} catch (error) {
								ignoreAlreadyDropped(error);
							}
						}
						for (const columnName of retiredStores) {
							if (!droppedStores.has(columnName) && (rootStore as any).columns.includes(columnName))
								dropColumnFamily(rootStore, columnName);
						}
						const remainingPrimary = (dbisDb as any).getSync(primaryCatalogKey);
						if (
							!remainingPrimary?.dropping ||
							(remainingPrimary.tableId != null && remainingPrimary.tableId !== tableId) ||
							remainingPrimary.dropGeneration !== dropGeneration
						)
							return false;
						for (const key of dbisDb.getKeys({ start: tableName + '/', end: tableName + '0' })) {
							if (key !== primaryCatalogKey) dbisDb.remove(key);
						}
						promoteTombstoneToDropMarker(rootStore, dbisDb, databaseName, tableName, primaryCatalogKey, currentPrimary);
						dbisDb.remove(primaryCatalogKey);
						return true;
					});
					if (!removed) {
						withUpdateAttributesLock(rootStore, `retire stale stores of '${databaseName}.${tableName}'`, () => {
							const owned = liveStoreNamesFor(dbisDb, tableName);
							const columns = new Set<string>((rootStore as any).columns);
							for (const store of [primaryStore, ...Object.values(indices)]) {
								if (store.name && columns.has(store.name) && !owned.has(store.name))
									dropColumnFamily(rootStore, store.name);
							}
						});
					} else await dbisDb.committed;
					const label = `${databaseName}.${tableName}`;
					const settled = await settlePhysicalDrops(rootStore, label);
					await sweepDroppedTableBlobs(primaryStore, label);
					if (!settled) finishDroppedTableBlobSweep(rootStore, primaryStore, label);
					return removed;
				} finally {
					releaseDropMark();
				}
			}
		}
		// #section: read-path
		/**
		 * This retrieves the data of this resource.
		 * @param target - If included, is an identifier/query that specifies the requested target to retrieve and query
		 */
		get(target?: any): any {
			const constructor: any = this.constructor;
			if (target?.parseError) throw target.parseError;
			assertNestedQueryOptions(target?.select, constructor);
			if (fullTextFieldNames || hasRelationships) assertFullTextSelection(target?.select);
			if (fullTextFieldNames) {
				assertRecordField(
					target?.property ?? (typeof target === 'string' && constructor.loadAsInstance !== false ? target : undefined)
				);
			}
			if (typeof target === 'string' && constructor.loadAsInstance !== false) return this.getProperty(target);
			if (isSearchTarget(target)) {
				// go back to the static search method so it gets a chance to override
				return constructor.search(target, this.getContext());
			}
			if (target && target.id == null && !target.toString()) {
				const description = {
					// basically a describe call
					records: './', // an href to the records themselves
					name: tableName,
					database: databaseName,
					auditSize: auditStore?.getStats().entryCount,
					attributes,
					recordCount: undefined,
					estimatedRecordRange: undefined,
				};
				// the table's size is not the principal's to see when it reads only some rows
				if (TableResource.rowAccess && TableResource._rowScope(this.getContext(), 'read') !== true) {
					description.auditSize = undefined;
					return description;
				}
				if ((this.getContext() as any)?.includeExpensiveRecordCountEstimates) {
					return TableResource.getRecordCount().then((recordCount) => {
						description.recordCount = recordCount.recordCount;
						description.estimatedRecordRange = recordCount.estimatedRange;
						return description;
					});
				}
				return description;
			}
			if (target !== undefined && constructor.loadAsInstance === false) {
				const context: any = this.getContext();
				const txn = txnForContext(context);
				const readTxn = txn.getReadTxn();
				if (readTxn?.isDone) {
					throw new Error('You can not read from a transaction that has already been committed/aborted');
				}
				const id = requestTargetToId(target);
				checkValidId(id);
				let allowed = true;
				if ((target as any)?.checkPermission) {
					// requesting authorization verification
					try {
						allowed = this.allowRead(context.user, target, context);
					} catch {
						// allow* threw — fail closed rather than letting the request proceed
						throw new AccessViolation(context.user);
					}
				}
				return promiseNormalize(
					when(
						when(allowed, (allowed: boolean) => {
							if (!allowed) {
								throw new AccessViolation(context.user);
							}
							const ensureLoaded = true;
							return loadLocalRecord(id, context, { transaction: readTxn, ensureLoaded }, false, (entry) => {
								if (context.onlyIfCached) {
									// don't go into the loading from source condition, but HTTP spec says to
									// return 504 (rather than 404) if there is no content and the cache-control header
									// dictates not to go to source
									if (!entry?.value || isHiddenExpiry(entry?.expiresAt) || outOfReadScope(context, entry.value))
										throw new ServerError('Entry is not cached', 504);
									if (hasSourceGet) setLoadedFromSource(target, false); // mark it as cached
								} else if (ensureLoaded) {
									const loadingFromSource = ensureLoadedFromSource(
										constructor.source,
										id,
										entry,
										context,
										this,
										target
									);
									if (loadingFromSource) {
										txn?.disregardReadTxn(); // this could take some time, so don't keep the transaction open if possible
										return loadingFromSource.then((entry) => entry?.value);
									} else if (hasSourceGet) setLoadedFromSource(target, false); // mark it as cached
								}
								return entry?.value;
							});
						}),
						(record) => {
							if (
								TableResource.rowAccess &&
								record != null &&
								TableResource._rowPredicate(context, 'read')?.(record) === false
							)
								return refusedRead(context);
							const select = target?.select;
							if (select && record != null) {
								TableResource._refuseScopedRelationships(select, context);
								const transform = transformForSelect(select, this.constructor);
								return recordAppliedSelect(this.getContext(), select, false, transform(record));
							}
							if (target?.property) {
								TableResource._refuseScopedRelationships(target.property, context);
								return record?.[target.property];
							}
							return record;
						}
					),
					target
				);
			}
			if (TableResource.rowAccess) {
				const context = this.getContext();
				if (this.#record != null && TableResource._rowPredicate(context, 'read')?.(this.#record) === false)
					return promiseNormalize(refusedRead(context), target);
			}
			if (target?.property) {
				TableResource._refuseScopedRelationships(target.property, this.getContext());
				return this.getProperty(target.property);
			}
			if (!constructor.getReturnMutable) {
				// if we are not explicitly using getReturnMutable, return the frozen record
				const record = this.#record;
				const select = target?.select;
				if (select && record != null && constructor.loadAsInstance !== true) {
					TableResource._refuseScopedRelationships(select, this.getContext());
					const transform = transformForSelect(select, this.constructor);
					return promiseNormalize(recordAppliedSelect(this.getContext(), select, false, transform(record)), target);
				}
				return promiseNormalize(record, target);
			}
			if (this.doesExist() || target?.ensureLoaded === false || (this.getContext() as any)?.returnNonexistent) {
				return this;
			}
			return undefined;
		}
		// #section: authz-hooks
		/**
		 * Determine if the user is allowed to get/read data from the current resource
		 * @deprecated Override the resource operation for application-specific authorization.
		 */
		allowRead(user: User, target: RequestTarget, context: Context): boolean {
			// reads nothing from `this`: a live subscription's recheck runs it without the instance (readEvaluator)
			const tablePermission = getTablePermissions(user, target);
			// Resource.search consumes checkPermission before full-text source-field authorization runs.
			if (TableResource.fullTextIndexes.length > 0 && target?.checkPermission && tablePermission)
				(target as any)[FULL_TEXT_READ_PERMISSION] = tablePermission;
			if (tablePermission?.read) {
				// a super user's read lists a relationship a record's own serialization leaves out
				if (tablePermission.isSuperUser && !TableResource._reachesGuardedRelationship()) return true;
				if (!hasRelationships) return authorizeRead(tablePermission, user, target, context);
				if (readAdmissionDepth++ === 0) readableInFullAdmission++;
				try {
					return authorizeRead(tablePermission, user, target, context);
				} finally {
					readAdmissionDepth--;
				}
			}
		}

		/**
		 * Determine if the user is allowed to update data from the current resource
		 * @deprecated Override the resource operation for application-specific authorization.
		 */
		allowUpdate(user: User, updatedData: Record, context: Context): boolean;
		allowUpdate(user: User, updatedData: Record | Promise<Record>, context: Context): boolean | Promise<boolean>;
		allowUpdate(user: User, updatedData: Record | Promise<Record>, _context: Context): boolean | Promise<boolean> {
			this.#updatableAttributes = undefined;
			const allowed = allowTableUpdate(user, updatedData);
			if (typeof (allowed as Promise<UpdatePermission>)?.then === 'function')
				return (allowed as Promise<UpdatePermission>).then((permission) => this.#setUpdatePermission(permission));
			return this.#setUpdatePermission(allowed as UpdatePermission);
		}
		#setUpdatePermission(permission: UpdatePermission): boolean {
			if (typeof permission === 'object') {
				this.#updatableAttributes = permission;
				return true;
			}
			return permission;
		}

		/**
		 * Determine if the user is allowed to create new data in the current resource
		 * @deprecated Override the resource operation for application-specific authorization.
		 */
		allowCreate(user: User, newData: Record, context: Context): boolean;
		allowCreate(user: User, newData: Record | Promise<Record>, context: Context): boolean | Promise<boolean>;
		allowCreate(user: User, newData: Record | Promise<Record>, context: Context): boolean | Promise<boolean> {
			return allowTableCreate(this, user, newData, context);
		}

		/**
		 * Determine if the user is allowed to delete from the current resource
		 * @deprecated Override the resource operation for application-specific authorization.
		 */
		// eslint-disable-next-line no-unused-vars
		allowDelete(user: User, target: RequestTarget, context: Context): boolean {
			const tablePermission = getTablePermissions(user, target);
			return !!tablePermission?.delete;
		}

		// #section: write-path-public
		/**
		 * Start updating a record. The returned resource will record changes which are written
		 * once the corresponding transaction is committed. These changes can (eventually) include CRDT type operations.
		 */
		update(updates: Record & RecordObject, fullUpdate: true);
		update(updates: Partial<Record & RecordObject>, target?: RequestTarget);
		update(target: RequestTarget, updates?: any);
		update(target: any, updates?: any) {
			const staging = this.#savingOperation?.staging;
			if (staging) {
				const next = () => this.update(target, updates);
				return this.#queueAfterStaging(staging, next);
			}
			let id: Id;
			// determine if it is a legacy call
			const directInstance =
				typeof updates === 'boolean' ||
				(updates === undefined &&
					(target == undefined || (typeof target === 'object' && !(target instanceof URLSearchParams))));
			let fullUpdate: boolean = false;
			if (directInstance) {
				// legacy, shift the arguments
				fullUpdate = updates;
				updates = target;
				id = this.getId();
			} else {
				id = requestTargetToId(target);
			}
			if (this.#writeGeneration?.closed) {
				this.#changes = undefined;
				this.#writeGeneration = undefined;
			}
			this.#assertLiveHandle(id, true);
			if (this.#lockWritable && instanceWriteInSyncCommitHook(this)) throw lockedChangeInOwnHookError();

			const context = this.getContext();
			const envTxn = txnForContext(context);
			if (!envTxn) throw new Error('Can not update a table resource outside of a transaction');
			// A self-committing link commits a write only at its save(), which the hook's own lock refuses.
			if (
				commitHooksRunning() &&
				(envTxn.saveCommits || envTxn.open !== TRANSACTION_STATE.OPEN) &&
				(this.#lockHandle || envTxn.recordLocks)
			) {
				const keyId = writeKeyId(id);
				const handle =
					this.#lockHandle?.keyId === keyId ? this.#lockHandle : envTxn.recordLocks?.get(primaryStore)?.get(keyId);
				if (handle && heldByAncestorHook(handle))
					throw new ClientError(
						"A write to a locked record from its own commit's pre-commit hook is refused: outside transaction() no commit would save this deferred update",
						409
					);
			}
			// record in the list of updating records so it can be written to the database when we commit
			// `false` is the patch-cancel sentinel, not a record root — but only incrementally.
			if (updates === false && !fullUpdate) {
				// TODO: Remove from transaction
				return this;
			}
			const previous = this.#savingOperation ? this.#mergeableWrite(id) : undefined;
			const previousChanges = previous?.pendingChanges ?? this.#changes;
			try {
				if (fullUpdate && this.#updatableAttributes) {
					const changes = restrictedReplacement(id, updates, this.#updatableAttributes);
					this.#changes =
						previous && previousChanges ? this.#mergeChanges(previousChanges, changes, previous) : changes;
					return this.#writeChanges(
						id,
						this.#changes,
						Boolean(previous?.fullUpdate),
						RESTRICTED_REPLACEMENT,
						previous,
						previousChanges
					);
				}
				if (typeof updates === 'object' && updates) {
					// the instance edits these as its changes, so they must not be another record's nested object
					updates = plainRoot(updates);
					if (fullUpdate) {
						// legacy full update where we need to update the entire record, but the instance needs to continue
						// track any further changes
						if (Object.isFrozen(updates)) updates = { ...updates };
						if (previous) previous.rollbackRecord = { value: this.#record };
						this.#record = {}; // clear out the existing record
						this.#changes = updates;
					} else if (directInstance) {
						// incremental update with legacy arguments
						const ownData = previous ? previousChanges : !this.#stagedWrite() ? this.#changes : undefined;
						if (ownData) updates = this.#mergeChanges(ownData, updates, previous);
						this.#changes = updates;
					} else {
						// standard path, where we retrieve the references record and return an instance, initialized with any
						// updates that were passed into this method
						// Authorization/loading can reject before #stageChanges owns a new capture.
						previous?.releaseChanges?.();
						let allowed: boolean | Promise<boolean> = true;
						if (target == undefined) throw new TypeError('Can not put a record without a target');
						if ((target as any)?.checkPermission) {
							// requesting authorization verification
							allowed = this.allowUpdate((context as any).user, updates, context);
						}
						return when(allowed, (allowed) => {
							if (!allowed) {
								throw new AccessViolation((context as any).user);
							}
							return this.#stageChanges(id, target, updates);
						});
					}
				}
				// Keep absent changes distinguishable from an explicit empty patch: framework-created
				// post/publish updates do not necessarily mutate or save the instance.
				// A supplied root must reach validation as itself, not as the staged changes (harper#1298).
				if (updates === undefined && previous) this.#changes = previousChanges;
				const recordRoot = updates === undefined ? this.#changes : updates;
				return this.#writeChanges(
					id,
					recordRoot,
					fullUpdate || Boolean(previous?.fullUpdate),
					undefined,
					previous,
					previousChanges
				);
			} catch (error) {
				previous?.releaseChanges?.();
				throw error;
			}
		}
		#mergeChanges(previousChanges: any, changes: any, previous: any) {
			try {
				return mergeUpdateChanges(
					previousChanges,
					changes,
					(name, value, prior) => {
						// validate() checks operations only on declared attributes, and a replacement would store
						// an unsupported one as literal data; applied separately it fails at commit
						if (!prior && previous?.fullUpdate && value?.__op__ && !crdtOperations[value.__op__])
							throw new ValidationError([
								{
									path: name,
									code: 'type',
									message: `Operation ${stringify(value.__op__)} in property ${name} is not supported`,
								},
							]);
						const field = { [name]: value?.__op__ ? { ...value } : value };
						try {
							if (!(prior && previous?.fullUpdate && value?.__op__))
								TableResource.prototype.validate.call(this, field, true);
							return field;
						} catch (error) {
							// A replacement would otherwise store an invalid operation as literal data.
							if (!prior && previous?.fullUpdate) throw error;
							// Keep invalid input intact for the normal commit-time validation.
							return;
						}
					},
					Boolean(previous?.fullUpdate)
				);
			} catch (error) {
				previous?.releaseChanges?.();
				throw error;
			}
		}

		#writeChanges(id: Id, changes: any, fullUpdate: boolean, options: any, previous: any, previousChanges: any) {
			try {
				return this.#whenStaged(this._writeUpdate(id, changes, fullUpdate, options));
			} catch (error) {
				this.#restoreUpdate(previous, previousChanges, previous, error, previous?.rollbackRecord);
				throw error;
			}
		}
		#mergeableWrite(id: Id, options?: any) {
			const previous = this.#stagedWrite();
			if (
				!previous ||
				previous.staging ||
				previous.instanceClosed ||
				previous.updateOptions?.isNotification ||
				previous.stagedIn?.sourceApply ||
				previous.stagedIn?.isReplay ||
				(previous.updateOptions !== options &&
					!(previous.updateOptions === undefined && options === RESTRICTED_REPLACEMENT) &&
					!(previous.updateOptions === RESTRICTED_REPLACEMENT && options === undefined)) ||
				(previous.keyId ?? writeKeyId(previous.key)) !== writeKeyId(id)
			)
				return;
			previous.captureChanges?.();
			return previous;
		}
		#restoreUpdate(previous: any, changes: any, failed: any, error: unknown, record?: { value: any }) {
			// A moved slot belongs to a later write; an older failure must leave it untouched.
			if (this.#savingOperation !== failed) return;
			if (previous) {
				// A draft that failed preparation stays failed and reports the newest cause; a staged or
				// still-preparable draft remains savable, so this rejection reaches only the caller.
				if (previous.stagingFailure) previous.stagingFailure = { error };
				previous.releaseChanges?.();
				this.#savingOperation = previous;
				this.#changes = changes;
				if (record) this.#record = record.value;
			} else if (failed && !failed.stagedIn) failed.stagingFailure = { error };
		}

		/** This instance's unsaved staged write, which reads #changes when it is saved. */
		#stagedWrite() {
			const operation = this.#savingOperation;
			if (!operation || operation.saved || operation.dropped || operation instanceof ConditionLockWait) return;
			return operation;
		}
		/**
		 * A fresh lock() on this record would reload over this instance's staged write, which can still be in
		 * its model hooks and so absent from `writesByKey`.
		 */
		#hasStagedWriteFor(keyId: unknown): boolean {
			return this.#stagedWrite() !== undefined && keyId === writeKeyId(this.getId());
		}
		#queueAfterStaging(staging: Promise<any>, next: () => any) {
			const queued = staging.then(next, next);
			// save() reports conditional failures even when callers discard queued edits.
			if (this.#savingOperation instanceof ConditionLockWait) queued.catch(noop);
			return queued;
		}
		#whenStaged(staging: any) {
			const updated = when(staging, () => this);
			const saving = this.#savingOperation;
			if (saving instanceof ConditionLockWait && staging === saving.staged) (updated as Promise<this>).catch(noop);
			return updated;
		}

		#stageChanges(id: Id, target: RequestTarget, changes: any, options?: any) {
			let loading: Promise<any>;
			if (!this.#entry && (this.constructor as any).loadAsInstance === false) {
				// load the record if it hasn't been done yet
				loading = this._loadRecord(target, this.getContext(), { ensureLoaded: true, async: true }) as Promise<any>;
			}
			return when(loading, () => {
				const staging = this.#savingOperation?.staging;
				if (staging) {
					const next = () => this.#stageChanges(id, target, changes, options);
					return this.#queueAfterStaging(staging, next);
				}
				const previous = this.#savingOperation ? this.#mergeableWrite(id, options) : undefined;
				const previousChanges = previous?.pendingChanges ?? this.#changes;
				this.#changes = previous && previousChanges ? this.#mergeChanges(previousChanges, changes, previous) : changes;
				return this.#writeChanges(id, this.#changes, Boolean(previous?.fullUpdate), options, previous, previousChanges);
			});
		}

		/**
		 * Save any changes into this instance to the current transaction
		 */
		save() {
			const operation = this.#savingOperation;
			if (operation?.staging) {
				const saved = operation.staging.then(() => this.save());
				saved.catch(noop);
				return saved;
			}
			if (operation instanceof ConditionLockWait) {
				const saved = operation.staged.then(() => this.save());
				saved.catch(noop);
				return saved;
			}
			const lockHandle = operation ? operation.lockHandle : this.#lockHandle;
			if (this.#lockWritable && lockHandle?.writeRefused) {
				this.#rejectRefusedLockWrite(lockHandle);
			}
			if (
				!this.#lockWritable &&
				this.#writeGeneration?.closed &&
				(!operation || operation.writeGeneration === this.#writeGeneration)
			)
				return;
			this.#assertLiveHandle(operation?.key ?? this.getId()); // a write through a released or expired lock never lands
			if ((!operation || operation.dropped) && this.#lockWritable && this.#lockHandle?.hold) {
				// A held lock's record stages its update here rather than at lock() time: it is often
				// written after the acquiring transaction has already completed, which would have
				// dropped an update staged then. Nothing set means nothing to stage — a held-but-untouched
				// id stays untouched. Scoped locks do not take this branch: #reloadLocked stages their
				// TransactionWrite at lock() time (exactly like update()), so #savingOperation is always
				// set for a live scoped lock and the ordinary path below applies.
				// Verify the hold is still alive: if #lockWritable is set but the handle expired or was
				// released between lock acquisition and this save(), throw 409 rather than silently
				// committing stale data. Every lock-writable instance carries its own handle.
				const saveHandle = this.#lockHandle!;
				if (saveHandle.isExpired()) {
					throw lockNotHeldError(saveHandle);
				}
				const changes = this.#changes;
				if ((changes && Object.keys(changes).length > 0) || Object.keys(this).length > 0) {
					this.#savingOperation = null;
					return when(this._writeUpdate(this.getId(), changes, false), () => {
						const op = this.#savingOperation;
						if (op?.dropped) {
							this.#changes = undefined;
							return;
						}
						// Clear #savingOperation so the next sequential save() enters the lock-writable
						// path and creates a fresh write (otherwise a non-null #savingOperation makes
						// save() take the #saveOperation branch with an already-committed write, which
						// is a no-op, silently dropping the new change).
						if (op?.saved) {
							this.#savingOperation = null;
							return;
						}
						return this.save();
					});
				}
				// No changes: nothing to stage. A dropped operation (detached at a scoped→hold
				// upgrade — see detachScopedUpgradeWrite) must not fall through to the ordinary
				// #saveOperation path below with its now-detached reference.
				if (!operation || operation.dropped) {
					this.#savingOperation = null;
					return;
				}
			}
			if (this.#savingOperation) {
				const operation = this.#savingOperation;
				this.#savingOperation = null;
				try {
					const result = this.#saveOperation(operation);
					if (operation.refusedDeferredWrite) this.#restoreRefusedWrite(operation);
					return result;
				} catch (error) {
					if (!operation.saved && !operation.dropped) {
						operation.releaseChanges?.();
						this.#savingOperation = operation;
					}
					throw error;
				}
			}
		}
		#restoreRefusedWrite(operation: any) {
			operation.refusedDeferredWrite = false;
			operation.releaseChanges?.();
			this.#savingOperation = operation;
		}

		#saveOperation(operation: any) {
			// LMDB validates staged writes at transaction commit, so bind a lazy update to the
			// generation selected by save() before another update can replace its changes.
			operation.captureChanges?.();
			const transaction = txnForContext(this.getContext());
			let holder = operation.stagedIn;
			if (!holder && operation.deferSave && !operation.saved && !operation.dropped) {
				if (operation.stagingFailure) throw operation.stagingFailure.error;
				operation.priorWrite = undefined;
				operation.pendingPriorWrite = undefined;
				transaction.addWrite(operation);
				holder = transaction;
			}
			// never-drop-on-conflict lives on the transaction and would not travel with the write, so an
			// apply or a replay keeps it (harper-pro#348)
			const holderOwnsPolicy = holder?.sourceApply || holder?.isReplay;
			// stagesWriteOnSave: LMDBTransaction's addWrite never runs the write (its commit applies
			// `writes`), so handing it one is a dead end
			if (
				holder &&
				holder !== transaction &&
				!holderOwnsPolicy &&
				transaction.stagesWriteOnSave &&
				isJoinableScope(transaction)
			) {
				holder.detachWrite(operation);
				// The basis chain belongs to the holder: derived from a write this scope cannot commit, the
				// merge and index diff would be relative to a record that may never land.
				operation.priorWrite = undefined;
				operation.pendingPriorWrite = undefined;
				operation.deferSave = false;
				const result = when(transaction.addWrite(operation), () => operation.promise ?? operation.result);
				this.#closeWriteChain(operation);
				return result;
			}
			const owner = holder ?? transaction;
			if (owner.save) {
				const result = owner.save(operation) || operation.promise || operation.result;
				if (!operation.refusedDeferredWrite) this.#closeWriteChain(operation);
				return result;
			}
		}
		/**
		 * Read without recordLockFor's pruning, so a lapsed lease still refuses the write. Called again after
		 * _writeUpdate's async model hooks: a handle that lapsed while bound keeps refusing it even if a
		 * re-lock replaced it, and only one released by unlock() lets it go.
		 */
		#bindWriteLock(write: any, id: Id, transaction: any): void {
			const bound = write.lockHandle;
			if (bound && (bound.expired || !bound.released)) return;
			const own = this.#lockHandle;
			const tableLocks = transaction.recordLocks?.get(primaryStore);
			if (!own && !tableLocks && !write.lockJoined) return;
			const keyId = (write.keyId ??= writeKeyId(id));
			if (own?.keyId === keyId) {
				write.lockHandle = own;
				return;
			}
			const joined = tableLocks?.get(keyId);
			if (joined) {
				write.lockHandle = joined;
				write.lockJoined = true;
			} else if (write.lockJoined) {
				write.lockHandle = undefined;
				write.lockJoined = false;
			}
		}
		#closeWriteChain(operation: any) {
			const owner = operation.stagedIn;
			for (let write = operation; write && !write.instanceClosed; write = write.priorWrite) {
				if (write === operation || owner?.ownedWrites?.has(write)) closeWriteInstance(write);
			}
		}

		addTo(property: any, value: any) {
			this[ASSERT_TRACKED_WRITABLE]();
			if (typeof value === 'number' || typeof value === 'bigint') {
				const fullUpdate = this.#savingOperation?.fullUpdate;
				if (!this.#savingOperation && !(this.#lockWritable && this.#lockHandle?.hold)) (this as any).update();
				addToChanges(this, property, value, fullUpdate);
			} else {
				throw new Error('Can not add a non-numeric value');
			}
		}
		subtractFrom(property: any, value: any) {
			if (typeof value === 'number' || typeof value === 'bigint') {
				return this.addTo(property, -value);
			} else {
				throw new Error('Can not subtract a non-numeric value');
			}
		}
		getMetadata() {
			return this.#entry;
		}
		getRecord() {
			return this.#record;
		}
		getChanges() {
			return this.#changes;
		}
		_setChanges(changes) {
			this.#changes = changes;
		}
		setRecord(record) {
			this.#record = record;
		}

		invalidate(target: RequestTargetOrId): void | Promise<void> {
			let allowed = true;
			const context = this.getContext();
			if ((target as RequestTarget)?.checkPermission) {
				// requesting authorization verification
				allowed = this.allowDelete((context as any).user, target as any, context);
			}
			return when(allowed, (allowed: boolean) => {
				if (!allowed) {
					throw new AccessViolation((context as any).user);
				}
				return this._writeInvalidate(target ? requestTargetToId(target) : this.getId());
			}) as any;
		}
		_writeInvalidate(id: Id, partialRecord?: any, options?: any): void | Promise<void> {
			this.#assertLiveHandle(id);
			const incomingRecord = partialRecord;
			const isCopyApply = isRocksDB && options?.isCopyApply === true;
			const context = this.getContext();
			checkValidId(id);
			const transaction = txnForContext(this.getContext());
			assertDerivedIndexAdmission(options, transaction);
			const writerNodeId = options?.nodeId ?? getThisNodeId(auditStore);
			const localShardingWrite = residencyPolicy && !transaction.isReplay && !isReplicationApply(transaction);
			const write: any = {
				key: id,
				store: primaryStore,
				requiresExclusiveCommit: Boolean(residencyPolicy) || isResidencyMapTable,
				nodeId: options?.nodeId,
				viaNodeId: options?.viaNodeId,
				invalidated: true,
				entry: this.#entry,
				recordVersion: options?.version,
				lockHandle: undefined,
				chainsStagedState: true,
				reloadCommitBase: true,
				commit: (txnTime, existingEntry, _retry, transaction: any, committedBy?: DatabaseTransaction) => {
					const txnLogKey = isRocksDB
						? (reservedLocalKey(transaction) ?? (context as any)?.timestamp ?? txnTime)
						: txnTime;
					write.skipped = false; // reset on each retry; cleanup happens after commit if still true
					write.stagedEntry = undefined;
					write.superseded = false;
					if (precedesDeleteBoundary(txnTime, existingEntry, writerNodeId)) {
						write.skipped = true;
						return;
					}
					const priorStagedOp = priorStagedWrite(write);
					const existingRecord = priorStagedOp ? priorStagedOp.stagedEntry.value : existingEntry?.value;
					const receivedIdentityRefs =
						audit || isCopyApply ? undefined : (priorStagedOp?.stagedEntry ?? existingEntry)?.receivedIdentityRefs;
					const residencySlot = residencyPolicy?.byAttribute
						? retryResidencySlot(
								write,
								options?.residencySlot ?? priorStagedOp?.stagedEntry.residencySlot ?? existingEntry?.residencySlot,
								transaction,
								localShardingWrite
							)
						: undefined;
					const owners =
						residencyPolicy &&
						captureResidencyOwners(
							write,
							residencyPolicy.byAttribute ? residencySlot : calculateResidencySlot(id),
							options?.isReplay,
							localShardingWrite,
							transaction
						);
					const precedesExisting = precedesExistingVersion(txnTime, existingEntry, writerNodeId);
					// A base copy from a stub holder must not downgrade the same full record at a resident.
					if (
						precedesExisting < 0 ||
						(isCopyApply && precedesExisting === 0) ||
						// re-logging a re-delivery appends an entry that every peer forwards again
						(precedesExisting === 0 &&
							committedBy?.sourceApply &&
							!committedBy.isReplay &&
							isRocksDB &&
							!followsAppliedWrite(write) &&
							isStubLeftBy(identityBase(write, existingEntry, committedBy), txnLogKey, writerNodeId)) ||
						(precedesExisting === 0 &&
							committedBy?.isReplay &&
							isRocksDB &&
							audit &&
							replayRowHolds(
								write,
								existingEntry,
								committedBy,
								txnLogKey,
								writerNodeId,
								txnTime,
								false,
								'invalidate'
							)) ||
						((!priorStagedOp || priorStagedOp.stagedEntry.unchanged) &&
							precedesExisting === 0 &&
							existingEntry?.value &&
							!(existingEntry.metadataFlags & (INVALIDATED | REPLICA)) &&
							(residencyPolicy || options?.residencyId) &&
							(owners || TableResource.getRecordResidency({ key: id, ...options }))?.includes(server.hostname))
					) {
						write.skipped = true;
						return;
					}
					// Received projections can be frozen. Missing fields in a residency projection are removals;
					// only a local/cache invalidation carries forward the committed indexed fields.
					partialRecord = incomingRecord
						? Object.create(null)
						: (residencyPolicy || options?.residencyId) && primaryKey
							? { [primaryKey]: id }
							: null;
					if (incomingRecord) for (const name in incomingRecord) partialRecord[name] = incomingRecord[name];
					for (const name in indices) {
						if (!partialRecord) partialRecord = {};
						if (primaryStore.encoder.resolvedAttributeNames?.has(name)) continue;
						// if there are any indices, we need to preserve a partial invalidated record to ensure we can still do searches
						const incomingValue = incomingRecord?.[name];
						partialRecord[name] =
							incomingValue === undefined &&
							!options?.residencyId &&
							(!residencyPolicy || (!incomingRecord && options?.nodeId === undefined))
								? existingRecord?.[name]
								: incomingValue;
					}
					// a refill takes its created time from the stub, so a cache invalidation carries it forward too
					const createdTime = createdTimeProperty?.name;
					if (
						createdTime &&
						partialRecord &&
						!options?.residencyId &&
						partialRecord[createdTime] === undefined &&
						existingRecord?.[createdTime] != null
					)
						partialRecord[createdTime] = existingRecord[createdTime];
					if (partialRecord && primaryKey) partialRecord[primaryKey] = id;
					// Computed indexes need the full record's inputs; keep them as committed until a full write.
					updateIndices(
						id,
						existingRecord,
						partialRecord,
						transaction && { transaction },
						true,
						Boolean((priorStagedOp?.stagedEntry ?? existingEntry)?.metadataFlags & INVALIDATED)
					);

					logger.trace?.(`Invalidating entry in ${tableName} id: ${id}, timestamp: ${new Date(txnTime).toISOString()}`);
					updateRecord(
						id,
						partialRecord,
						existingEntry,
						txnTime,
						INVALIDATED,
						isCopyApply ? false : audit,
						{
							user: (context as any)?.user,
							residencyId: residencyPolicy ? undefined : options?.residencyId,
							residencySlot,
							nodeId: options?.nodeId,
							viaNodeId: options?.viaNodeId,
							transaction,
							write,
							tableToTrack: isCopyApply ? null : tableName,
							recordVersion: txnTime,
							additionalAuditRefs:
								!isCopyApply && isRocksDB && audit
									? transaction?.isRetry || options?.auditEntry
										? withRefsMissedByLoggedEntry(
												txnLogKey !== txnTime ? [{ version: txnLogKey, nodeId: writerNodeId }] : undefined,
												id,
												existingEntry,
												txnLogKey,
												write,
												transaction,
												options,
												writerNodeId
											)
										: txnLogKey !== txnTime
											? [{ version: txnLogKey, nodeId: writerNodeId }]
											: undefined
									: undefined,
							receivedIdentityRefs,
							localOnly: options?.localOnly,
						},
						'invalidate'
					);
					write.stagedEntry = {
						value: partialRecord,
						metadataFlags: INVALIDATED | (options?.localOnly ? LOCAL_ONLY : 0),
						receivedIdentityRefs,
						residencyId: residencyPolicy ? undefined : options?.residencyId,
						residencySlot,
					};
					write.blobsAuditReferenced = !isCopyApply && Boolean(audit);
					if (priorStagedOp) priorStagedOp.superseded = true;
					if (write.trackRecordVersion) write.recordVersionApplied = true;
					// TODO: recordDeletion?
				},
			};
			this.#bindWriteLock(write, id, transaction);
			if (write.lockHandle) write.lockJoined = true;
			write.beforeIntermediate = preCommitBlobsForRecordBefore(write, partialRecord);
			const result = transaction.addWrite(write);
			return result?.then ? result.then(noop) : undefined;
		}
		_writeRelocate(id: Id, options: any): void | Promise<void> {
			this.#assertLiveHandle(id);
			const context = this.getContext();
			checkValidId(id);
			const transaction = txnForContext(this.getContext());
			assertDerivedIndexAdmission(options, transaction);
			const writerNodeId = options?.nodeId ?? getThisNodeId(auditStore);
			const localShardingWrite = residencyPolicy && !transaction.isReplay && !isReplicationApply(transaction);
			const write: any = {
				key: id,
				store: primaryStore,
				requiresExclusiveCommit: Boolean(residencyPolicy) || isResidencyMapTable,
				nodeId: options?.nodeId,
				viaNodeId: options?.viaNodeId,
				invalidated: true,
				entry: this.#entry,
				recordVersion: options?.version,
				lockHandle: undefined,
				reloadCommitBase: true,
				before:
					(this.constructor as any).source?.relocate && !(context as any)?.source
						? (this.constructor as any).source.relocate.bind((this.constructor as any).source, id, undefined, context)
						: undefined,
				commit: (txnTime, existingEntry, _retry, transaction: any, committedBy?: DatabaseTransaction) => {
					const txnLogKey = isRocksDB
						? (reservedLocalKey(transaction) ?? (context as any)?.timestamp ?? txnTime)
						: txnTime;
					write.skipped = false;
					const precedesExisting = precedesExistingVersion(txnTime, existingEntry, writerNodeId);
					if (
						precedesExisting < 0 ||
						precedesDeleteBoundary(txnTime, existingEntry, writerNodeId) ||
						// a re-delivered relocate would restamp the committed head, which can be another write of its transaction
						(precedesExisting === 0 &&
							committedBy?.sourceApply &&
							isRocksDB &&
							txnLogKey === txnTime &&
							isHeadIdentity(identityBase(write, existingEntry, committedBy), txnTime, options?.nodeId)) ||
						(precedesExisting === 0 &&
							committedBy?.isReplay &&
							isRocksDB &&
							audit &&
							replayRowHolds(write, existingEntry, committedBy, txnLogKey, writerNodeId, txnTime))
					) {
						write.skipped = true;
						return;
					}
					const residencySlot = residencyPolicy?.byAttribute
						? retryResidencySlot(
								write,
								options?.residencySlot ?? existingEntry?.residencySlot,
								transaction,
								localShardingWrite
							)
						: undefined;
					const residency = residencyPolicy
						? captureResidencyOwners(
								write,
								residencyPolicy.byAttribute ? residencySlot : calculateResidencySlot(id),
								options?.isReplay,
								localShardingWrite,
								transaction
							)
						: TableResource.getRecordResidency({ key: id, ...options });
					let metadata = 0;
					let newRecord = null;
					const existingRecord = existingEntry?.value;
					if (residency && !residency.includes(server.hostname)) {
						newRecord = existingRecord ? residencyStub(existingRecord, id) : null;
						metadata = INVALIDATED;
					} else {
						newRecord = existingRecord;
					}

					logger.trace?.(`Relocating entry id: ${id}, timestamp: ${new Date(txnTime).toISOString()}`);

					updateRecord(
						id,
						newRecord,
						existingEntry,
						txnTime,
						metadata,
						audit,
						{
							user: (context as any)?.user,
							residencyId: residencyPolicy ? undefined : options.residencyId,
							residencySlot,
							nodeId: options.nodeId,
							viaNodeId: options?.viaNodeId,
							expiresAt: options.expiresAt,
							transaction,
							write,
							recordVersion: txnTime,
							additionalAuditRefs:
								isRocksDB && audit
									? transaction?.isRetry || options?.auditEntry
										? withRefsMissedByLoggedEntry(
												txnLogKey !== txnTime ? [{ version: txnLogKey, nodeId: writerNodeId }] : undefined,
												id,
												existingEntry,
												txnLogKey,
												write,
												transaction,
												options,
												writerNodeId
											)
										: txnLogKey !== txnTime
											? [{ version: txnLogKey, nodeId: writerNodeId }]
											: undefined
									: undefined,
							receivedIdentityRefs: audit ? undefined : existingEntry?.receivedIdentityRefs,
							localOnly: options?.localOnly,
						},
						'relocate',
						false,
						null
					);
					if (write.trackRecordVersion) write.recordVersionApplied = true;
				},
			};
			this.#bindWriteLock(write, id, transaction);
			const result = transaction.addWrite(write);
			return result?.then ? result.then(noop) : undefined;
		}

		/**
		 * Keep a record fetched from a resident as a local replica of the stub `existingEntry`. Placement is
		 * untouched: the row keeps the stub's residency and canonical identity, gets no audit entry and never
		 * replicates. Resolves true when the replica was stored; admission can throw before a commit is submitted.
		 */
		static _storeReplica(
			existingEntry: Entry,
			entry: Entry & { originNode?: string; fullWriteHead?: number }
		): Promise<boolean> {
			if (
				(residencyPolicy ? !hasSecondaryIndices() : TableResource.getResidencyById) ||
				!replicaExpirationMs ||
				disposed ||
				maintenanceClosed ||
				droppingTable ||
				!(residencyPolicy ? existingEntry : existingEntry?.residencyId) ||
				entry?.value == null ||
				!answersStub(existingEntry, entry.value, entry.version, entry.originNode, entry.fullWriteHead)
			)
				return Promise.resolve(false);
			return writeReplica(
				existingEntry.key,
				entry.value,
				entry.version,
				entry.expiresAt,
				entry.originNode,
				entry.fullWriteHead
			);
		}
		/**
		 * Evicting a record will remove it from a caching table. This is not considered a canonical data change, and it is assumed that retrieving this record from the source will still yield the same record, this is only removing the local copy of the record.
		 */
		static evict(
			id,
			existingRecord,
			existingVersion,
			observedDeadline?: number | null,
			observedExpiresAt?: number | null
		) {
			if (maintenanceClosed || isReadOnlyMode()) return Promise.resolve();
			let entry;
			let removedRecordWithBlobs;
			// Raw on RocksDB: this method commits or aborts the handle itself, and its catch expects a conflict
			// to reject with ERR_BUSY (resources/DESIGN.md, over-time transactions).
			const lmdbTransaction = primaryStore.ifVersion
				? txnForContext({ transaction: new DatabaseTransaction() })
				: undefined;
			let transaction = lmdbTransaction ? lmdbTransaction.getReadTxn() : new RocksTransaction(primaryStore.store);
			let options = { transaction };
			let committed = false;
			try {
				if (observedDeadline === undefined && (hasSourceGet || audit) && !existingRecord) return;
				entry = primaryStore.getEntry(id, lmdbTransaction ? options : { transaction, uncachedRead: true });
				if (!entry || entry.version !== existingVersion) return;
				if (hasSourceGet) {
					// if there is a resolution in-progress, abandon the eviction
					if (primaryStore.hasLock(id, entry.version)) return;
				}
				if (observedExpiresAt !== undefined && reusedVersionChangedExpiry(entry, observedExpiresAt)) return;
				if (
					observedDeadline !== undefined &&
					(!(entry.metadataFlags & REPLICA) || (entry.replicaDeadline ?? null) !== observedDeadline)
				)
					return;
				if (isRocksDB && entry?.metadataFlags & REPLICA && entry.version === existingVersion) {
					if (hasDerivedIndexRegistration(auditStore, tableId))
						reserveLocalKey(tableRootStore, transaction as RocksTransaction);
					const demotion = demoteReplica(entry, transaction);
					committed = true;
					return trackMaintenanceCommit(
						demotion.catch((error) => {
							if (error?.code === 'ERR_BUSY') logger.trace?.('Abandoned demotion of busy replica', id);
							else if (error instanceof DatabaseShardingHeldError) logger.trace?.('Error demoting replica', id, error);
							else logger.warn?.('Error demoting replica', id, error);
						})
					);
				}
				// Eviction is not a canonical delete. Indexed caching tables add a local-only control entry so
				// their derived indexes can remove the resident projection without exposing a delete event.
				let lmdbCompletion: MaybePromise<unknown>;
				if (primaryStore.ifVersion) {
					// lmdb: the index cleanup and the record removal are both version-guarded optimistic writes.
					// Capture both promises so a real write failure on either resolves through evict()'s catch
					// below rather than escaping as an unhandled rejection from the fire-and-forget callers.
					const indexCleanup = primaryStore.ifVersion(id, existingVersion, () => {
						updateIndices(id, entry.value, null, undefined, false, Boolean(entry.metadataFlags & INVALIDATED));
					});
					const removal = removeEntry(primaryStore, entry, existingVersion);
					lmdbCompletion = Promise.all([indexCleanup, removal]);
				} else {
					if (hasDerivedIndexRegistration(auditStore, tableId))
						reserveLocalKey(primaryStore.rootStore, transaction as RocksTransaction);
					// the entry read in this transaction, not the caller's copy: a resequenced write can reuse its version
					updateIndices(id, entry.value, null, options, false, Boolean(entry.metadataFlags & INVALIDATED));
					stageDerivedIndexEviction(transaction as RocksTransaction, id, existingVersion);
					// not removeEntry: it queues blob reclamation at staging, and this commit can still conflict
					primaryStore.removeSync(id, options);
					if (entry.value && entry.metadataFlags & HAS_BLOBS) removedRecordWithBlobs = entry.value;
				}
				committed = true;
				// Eviction is best-effort cleanup, run fire-and-forget from the read path as well as the
				// concurrency-limited cleanup scan. A concurrent write to the same record
				// makes the commit conflict — that is expected, not a failure: lazy-expiry-on-read keeps queries
				// correct and the active writer resets the record's expiry/version. So evict() must (a) always
				// return a thenable (the cleanup scan awaits it for backpressure) and (b) never reject, so a
				// conflict can't escape as an unhandledRejection from the fire-and-forget callers.
				if (primaryStore.ifVersion) {
					// LMDB: committing the wrapper calls doneReadTxn(), removing it from trackedTxns. It has no
					// tracked writes (the writes went straight to the store via optimistic ifVersion), so it returns
					// a plain resolution object rather than a promise — return the store's write promises instead, so
					// the caller gets a real thenable that resolves once the removal is durable.
					(lmdbTransaction as any).commit();
					return trackMaintenanceCommit(
						Promise.resolve(lmdbCompletion).catch((error) => {
							logger.warn?.('Error evicting record', id, error);
						})
					);
				}
				// RocksDB: eviction writes went directly into the raw transaction via options; commit it directly.
				// The raw commit has no retry, so a concurrent-write conflict rejects here — swallow it
				// (abandon the eviction) and log anything unexpected, rather than letting it crash the process.
				const onCommitFailure = (error) => {
					// The commit failed, so the read-snapshot/transaction handle is still open — release it, as the
					// batched-eviction path does on its own commit failures. committed===true skips the finally abort.
					try {
						(transaction as any).abort();
					} catch {}
					if (error?.code === 'ERR_BUSY') logger.trace?.('Abandoned eviction of busy record', id);
					else if (error instanceof DatabaseShardingHeldError) logger.trace?.('Error evicting record', id, error);
					else logger.warn?.('Error evicting record', id, error);
				};
				const commit = commitTrackedRocksTransaction(transaction as RocksTransaction, primaryStore);
				if (!removedRecordWithBlobs) return trackMaintenanceCommit(commit.catch(onCommitFailure));
				return trackMaintenanceCommit(
					commit.then(() => {
						try {
							// a write committed since the eviction may reference the same files again
							deleteBlobsInObject(removedRecordWithBlobs, collectRetainedFileIds(primaryStore.getEntry(id)?.value));
						} catch (error) {
							logger.warn?.('Error deleting blobs of evicted record', id, error);
						}
					}, onCommitFailure)
				);
			} finally {
				if (!committed) {
					// Skip path or thrown error: abort instead of committing so we don't apply
					// partial work and the txn handle is released.
					if (primaryStore.ifVersion) {
						(lmdbTransaction as any).abort?.();
					} else {
						releaseLocalKey(transaction as RocksTransaction);
						(transaction as any)?.abort?.();
					}
				}
			}
		}
		/**
		 * Static entry point: `Table.lock(id, options?, context?)` — creates an instance in the given,
		 * ambient, or a fresh context and delegates to the instance lock(). This shadows Resource.static
		 * lock so that both callers share the same transaction link (required for cross-instance upgrade
		 * detection).  lock() is an in-process API with no authorization hook of its own; it is not
		 * protocol-dispatched, so no allowUpdate/allowCreate check runs on acquisition.
		 *
		 * Dropping the trailing `context` leaks the key: the bare `{}` fallback is an
		 * ImmediateTransaction, which releases no record locks.
		 */
		static async lock(
			target?: RequestTargetOrId | RecordLockOptions,
			options?: RecordLockOptions,
			context?: any
		): Promise<any> {
			if (!isRocksDB) throw new ClientError('Record locks are not supported on LMDB', 501);
			if (options === undefined && isPlainOptions(target)) {
				options = target as RecordLockOptions;
				target = undefined;
			}
			const id = target != null ? requestTargetToId(target as RequestTargetOrId) : null;
			const resolvedContext: any = contextArgument(context) ?? contextStorage.getStore() ?? {};
			const resource = new TableResource(id, resolvedContext);
			return resource.lock(target, options);
		}
		/**
		 * Acquire an exclusive lock on this record (or on `target`'s) and return it ready for updates
		 * (harper#483, Phase 0: exclusive across every worker thread of this node). The lock is held
		 * in process memory and does not write a lock record or audit entry. A lock admitted above the
		 * local clock within `storage.maxLockClockSkew` may persist an issuance ceiling so a restart
		 * cannot reuse a key; admission farther ahead fails with `LockUnavailableError` until wall time
		 * catches up. Admission can raise the current transaction timestamp to the admitted version; a
		 * claimed version can also put this node's local write clock ahead of wall time until it catches
		 * up. Phase 0 contract: lock() is mutually exclusive with other lock() calls on the same key;
		 * plain writes (put/patch/delete/create) are never gated or blocked. The generation expires after
		 * `lease` if it is never released.
		 *
		 * Transaction-scoped (default): write through the returned record (or the table's static verbs
		 * in the same transaction), and the commit or abort releases it. `{ hold: true }`: the lock
		 * outlives the transaction; write through the returned record and release with `unlock()`, or
		 * let the lease expire.
		 *
		 * Lock first, then write: a transaction that already has an uncommitted write to the record is
		 * refused with 409, since that write was not made under the lock. Changes set on the instance
		 * before `lock()` without staging a write (`update()`, `addTo()`) are discarded, since the lock
		 * reloads the record.
		 *
		 * One commit in flight per lock: outside `transaction()` each write through the lock commits on its
		 * own, so await one before issuing the next. A write issued while an earlier one through the same
		 * lock is still committing is refused with 409 (the lock stays usable, and outside `transaction()` so
		 * do the instance's pending changes), as is a write to the locked record from the pre-commit hook of its own commit.
		 * A pre-commit hook awaits or catches its writes; an ignored refusal is an unhandled rejection.
		 *
		 * Inside `transaction()`, while the scope's own `commit()` is in flight, re-locking a transaction-scoped lock
		 * through the instance holding it, or upgrading it to a hold through any instance, is refused with 409: that
		 * commit releases the lock, so await it, then call `Table.lock()` again. A hold stays re-entrant, and so does a
		 * scoped lock for that commit's own pre-commit hook unless it asks for a hold. A `lock()`
		 * after a mid-scope commit made while a read iterator was open is refused too, as is one from a pre-commit hook
		 * whose commit already committed the record's database, or whose transaction's final commit released the context.
		 */
		// async so option/id validation rejects rather than throwing past a caller's `.catch()`; the
		// body still runs to completion synchronously, which is what keeps concurrent lock() calls
		// on one key coalescing instead of racing to tryLock.
		async lock(target?: RequestTargetOrId | RecordLockOptions, options?: RecordLockOptions): Promise<any> {
			if (!isRocksDB) throw new ClientError('Record locks are not supported on LMDB', 501);
			if (isReadOnlyMode()) throw readOnlyModeError();
			if (options === undefined && isPlainOptions(target)) {
				options = target as RecordLockOptions;
				target = undefined;
			}
			const id = target != null ? requestTargetToId(target as RequestTargetOrId) : this.getId();
			checkValidId(id);
			this.#assertLiveHandle(id);
			const resolved = resolveLockOptions(options, TableResource.replicate !== false);
			const context = this.getContext();
			const link = txnForContext(context);
			const keyId = writeKeyId(id);
			// Before the re-entrant paths, not after: a transaction that already holds this key
			// node-scoped would otherwise be handed that handle back for an explicit cluster request,
			// while the same request on a fresh key fails closed.
			if (
				resolved.scope === 'cluster' &&
				(resolved.scopeRequested || isClusterLockRequired(databaseName)) &&
				!getClusterLockTransport(databaseName)
			)
				return Promise.reject(transportUnavailable(databaseName));
			const scopeRoot = link.saveCommits ? undefined : (link.root ?? link);
			// A lock() never registers into its scope's in-flight mid-scope commit: that commit would release a
			// scoped handle it never covered, and the link it would register on is about to be cut. One made by
			// that commit's own pre-commit hook belongs to it and does not wait, since the commit awaits the hook.
			const scopeCommitInFlight = () =>
				scopeRoot !== undefined &&
				scopeRoot.scopeCommitsInFlight > 0 &&
				!scopeRoot.scopeEnding &&
				!isOwnCommitHook(scopeRoot);
			// A re-entry is refused through the whole commit, the final one included: the commit releases a scoped handle,
			// and an upgrade detaches the scoped write it may be committing, even when asked by that commit's own hook.
			const relockRefused = (scoped: RecordLockHandle) =>
				!scoped.hold &&
				scopeRoot !== undefined &&
				scopeRoot.scopeCommitsInFlight > 0 &&
				(resolved.hold || !isOwnCommitHook(scopeRoot));
			const midScopeCommitInFlight = () =>
				// a hold survives the commit and stages nothing until saved; only a CLOSED root would refuse it
				(!resolved.hold || scopeRoot?.open === TRANSACTION_STATE.CLOSED) && scopeCommitInFlight();
			const held = this.#lockHandle;
			if (held && !held.isExpired() && held.keyId === keyId) {
				// Re-entrant: upgrade to hold if requested, then preserve staged changes.
				const violation = scopeViolation(held, resolved, databaseName);
				if (violation) return Promise.reject(violation);
				if (relockRefused(held)) return Promise.reject(relockDuringCommitError());
				if (!held.hold) {
					// a hook resuming after its transaction released the context resolves a link outside its commit
					const closure = lockScopeClosure(link, context);
					if (closure) return Promise.reject(closure);
				}
				if (resolved.hold && !held.hold) {
					held.upgradeToHold(resolved.lease);
					// The scoped phase eagerly staged a TransactionWrite (see #reloadLocked); hold
					// staging is deferred and explicit-save-only, so an unsaved scoped write left
					// dangling here would otherwise auto-commit at the transaction sweep and clobber
					// whatever the hold write lands. detachScopedUpgradeWrite marks it .dropped so a
					// later save() on this instance falls through to the hold branch instead of the
					// dead #savingOperation reference.
					detachScopedUpgradeWrite(link, keyId, held);
				}
				return Promise.resolve(this.#reloadLocked(id, undefined, true));
			}
			const lockStart = Date.now();
			const retryOnRemainingBudget = (failure?: Error): any => {
				if (midScopeCommitInFlight())
					return when(scopeRoot!.whenCommitSettles(resolved.timeout - (Date.now() - lockStart)), (settled) => {
						if (!settled) throw failure ?? new ClientError(`Record is locked and was not released in time`, 423);
						return retryOnRemainingBudget(failure);
					});
				// The enclosing transaction ended while we were parked. A retry re-resolves the
				// context, which no longer points at this link, so the handle it acquired would be
				// registered on a fresh transaction that no commit or abort ever releases — the
				// same abandonment the leader's own post-acquisition guard below rejects.
				const closure = lockScopeClosure(link, context);
				if (closure) throw closure;
				const remaining = resolved.timeout - (Date.now() - lockStart);
				// below the 1 ms the option accepts, it would fail validation rather than time out
				if (remaining < 1) throw failure ?? new ClientError(`Record is locked and was not released in time`, 423);
				// Carry the scope only if the caller named it: spreading the resolved options would turn
				// a defaulted 'cluster' into an explicit one, which is fail-closed when no transport is
				// registered.
				return this.lock(target, {
					lease: resolved.lease,
					timeout: remaining,
					hold: resolved.hold,
					scope: resolved.scopeRequested ? resolved.scope : undefined,
				});
			};
			const scoped = link.recordLockFor(primaryStore, keyId);
			if (scoped && !scoped.isExpired()) {
				const violation = scopeViolation(scoped, resolved, databaseName);
				if (violation) return Promise.reject(violation);
				// The in-flight commit releases a scoped handle, so this instance takes a fresh lock after it.
				if (!resolved.hold && !scoped.hold && midScopeCommitInFlight()) return retryOnRemainingBudget();
				if (relockRefused(scoped)) return Promise.reject(relockDuringCommitError());
				// Only changes a write bound to this lock reads were made under it; others are discarded, as on a
				// fresh acquisition, which also refuses an unbound staged write.
				const joined = this.#stagedWrite()?.lockHandle === scoped;
				if (!joined && this.#hasStagedWriteFor(keyId)) return Promise.reject(pendingWriteLockError());
				if (resolved.hold && !scoped.hold) {
					// Upgrade scoped → hold: flip the existing handle object to hold mode so every
					// instance that already references this handle stays valid.  Retiring and creating a
					// new handle would invalidate those other references (their save() would then throw
					// 409 against a released handle).  The native key stays locked throughout.
					scoped.upgradeToHold(resolved.lease);
					detachScopedUpgradeWrite(link, keyId, scoped);
					return Promise.resolve(this.#reloadLocked(id, scoped, joined));
				}
				return Promise.resolve(this.#reloadLocked(id, scoped, joined));
			}
			if (link.hasPendingWriteTo(primaryStore, keyId) || this.#hasStagedWriteFor(keyId))
				return Promise.reject(pendingWriteLockError());
			// Cluster scope needs a registered transport. An EXPLICIT { scope: 'cluster' } without one is
			// a caller asking for a guarantee this node cannot make, so it fails closed rather than
			// silently returning the node-local lock; the default keeps Phase 0 behavior, which is what
			// a build with no replication has anyway.
			// The getter fails closed on an unusable node identity, and lock() answers with a promise.
			let coordinator: LockCoordinator | undefined;
			try {
				coordinator = resolved.scope === 'node' ? undefined : TableResource.lockCoordinator;
			} catch (error) {
				return Promise.reject(error as Error);
			}
			const key = lockAttemptKey(tableId, id);
			if (midScopeCommitInFlight()) return retryOnRemainingBudget();
			const closure = lockScopeClosure(link, context);
			if (closure) return Promise.reject(closure);
			// Coalesce concurrent lock() calls for the same key inside one scope so they don't
			// self-block: Promise.all([T.lock(id), T.lock(id)]) would otherwise have both calls
			// reach tryLock before either registers, making the second park against the first.
			const pending = link.pendingLockFor(primaryStore, keyId);
			if (pending) {
				// Wait for the in-flight acquisition, then take the re-entrant path as if
				// recordLockFor had found it.  If the first attempt timed out, re-enter so
				// the second caller gets its own timeout.
				// The follower waits on the leader's acquisition, but only for its own timeout.
				let followerTimer: ReturnType<typeof setTimeout> | undefined;
				const followerTimedOut = Symbol('follower timeout');
				const followerDeadline = new Promise<never>((_, reject) => {
					followerTimer = setTimeout(() => reject(followerTimedOut), resolved.timeout).unref();
				});
				return Promise.race([pending, followerDeadline]).then(
					() => {
						clearTimeout(followerTimer);
						if (midScopeCommitInFlight()) return retryOnRemainingBudget();
						// A hold handle survives its scope, so finding one does not say the scope is still live.
						const closure = lockScopeClosure(link, context);
						if (closure) throw closure;
						const registeredOn = link.leftChain ? txnForContext(context) : link;
						const acquired = registeredOn.recordLockFor(primaryStore, keyId);
						if (acquired && !acquired.isExpired()) {
							const violation = scopeViolation(
								acquired,
								rescope(resolved, TableResource.replicate !== false),
								databaseName
							);
							if (violation) throw violation;
							if (relockRefused(acquired)) throw relockDuringCommitError();
							const joined = this.#stagedWrite()?.lockHandle === acquired;
							if (!joined && this.#hasStagedWriteFor(keyId)) throw pendingWriteLockError();
							if (resolved.hold && !acquired.hold) {
								acquired.upgradeToHold(resolved.lease);
								detachScopedUpgradeWrite(registeredOn, keyId, acquired);
							}
							return this.#reloadLocked(id, acquired, joined);
						}
						return retryOnRemainingBudget();
					},
					(error) => {
						clearTimeout(followerTimer);
						// A follower that simply ran out of its own wait was waiting on another caller in this
						// process, which is the contention 423 describes. But if the LEADER failed for a reason
						// that is not contention, that reason is the true one — keep it and report it if the
						// retries below also run out, rather than ending on a 423 for a key nobody held. A leader
						// 503 means the guarantee could not be established at all; retrying is still right (the
						// condition may clear) but 423 at the end is not.
						if (error === followerTimedOut) throw new ClientError(`Record is locked and was not released in time`, 423);
						return retryOnRemainingBudget(error instanceof LockUnavailableError ? error : undefined);
					}
				);
			}
			const pendingPromise = acquireRecordKey(
				link,
				primaryStore,
				key,
				keyId,
				resolved.timeout,
				resolved.lease,
				resolved.hold
			);
			const clusterStart = performance.now();
			// One read for both the floor and the reload: a write landing between two reads would be uncovered.
			let admittedEntry: any;
			let lockLink = link;
			let previousTimestamp: number | undefined;
			let raisedTimestamp: number | undefined;
			let pinnedTimestamp: number | undefined;
			let timestampChanged = false;
			let writesBeforeTimestampRaise: number | undefined;
			// What a follower waits on must span the cluster round and registration, not just the native
			// acquire. Waking it at the native hand-off leaves it in a window where the key is held but no
			// handle is registered, so it retries and parks on the leader's own lock for its full timeout
			// — inside a transaction that cannot finish until it gives up.
			const acquisition = pendingPromise.then(async (handle) => {
				if (midScopeCommitInFlight()) {
					handle.release();
					throw retryAfterScopeCommit;
				}
				// e.g. the transaction was aborted while this call waited; nothing would ever release the handle
				const closure = lockScopeClosure(link, context);
				if (closure) {
					handle.release();
					throw closure;
				}
				// Anything that fails from here must give the native key back, or it becomes a lock this
				// caller does not know it owns.
				// Re-resolved, not the snapshot taken before `acquireRecordKey`: that wait can run the
				// caller's whole timeout, long enough for harper-pro to register the transport on this
				// worker. Using the snapshot would take the native key alone and hand back a node-scoped
				// handle while a peer that already had the transport is granted the same key.
				const current = rescope(resolved, TableResource.replicate !== false);
				try {
					coordinator = current.scope === 'cluster' ? (TableResource.lockCoordinator ?? coordinator) : undefined;
				} catch (error) {
					// The getter fails closed on an unusable node identity, and that has to reach the caller
					// the same way it does before the wait. Swallowing it let an implicit cluster lock fall
					// through to node-local authority — the one outcome failing closed exists to prevent —
					// because `coordinator` is still whatever it was, including undefined.
					handle.release();
					throw error as Error;
				}
				// The entry check cannot cover this: the wait is where the call became cluster-scoped.
				if (
					current.scope === 'cluster' &&
					!coordinator &&
					(current.scopeRequested || isClusterLockRequired(databaseName))
				) {
					handle.release();
					throw transportUnavailable(databaseName);
				}
				let dependencyFloor: number | undefined;
				if (coordinator) {
					try {
						// Not a 423 when the budget is gone, and not a skip either: the native wait can consume
						// the whole timeout, and `acquire` with no wait left still admits from a live delegation
						// or a local grant without sending anything. Only if it cannot does the caller learn the
						// guarantee was unavailable — which is not the same as the key being held.
						// Capped by the native lease too: it started before this step, and a round that lands after
						// it lapsed cannot join the handle, so waiting longer could only end in the same 503
						// (record-locks.md §4.5).
						const remaining = Math.max(
							0,
							Math.min(resolved.timeout - (performance.now() - clusterStart), handle.leaseRemainingMs?.() ?? Infinity)
						);
						const round = await coordinator.acquire(id, resolved.lease, remaining);
						// Resolved through the getter rather than captured, so a transport swap between
						// acquisition and release reaches the coordinator that now owns the delegation.
						if (
							!handle.joinClusterRound(round.tsR, resolved.lease, round.mintedMono, () =>
								TableResource.admittingCoordinator?.release(id, round.admissionId)
							)
						) {
							// The round completed inside its lease but the lease elapsed before the handle
							// could take it. The coordinator still holds it, and only this call knows the
							// hold was never handed out.
							// The getter, not the captured coordinator: after a transport swap the captured one no
							// longer owns this admission, so releasing through it would be a silent no-op.
							// `.then`, not `Promise.resolve(release())`: the call can throw synchronously, and that
							// throw would escape the catch and replace the 423 below with an internal error.
							Promise.resolve()
								.then(() => TableResource.admittingCoordinator?.release(id, round.admissionId))
								.catch(noop);
							// 503, not 423: the home granted this key to US and the lease elapsed before the handle
							// could take it, so nobody ever held it. The coordinator classifies the same thing the
							// same way — see its `timeout` denial.
							throw new LockUnavailableError(
								`A cluster record lock on ${databaseName}.${tableName} was granted after its lease had elapsed`
							);
						}
						// A recall must be able to fence a write this handle staged and then unlocked, so
						// the coordinator needs a way to revoke it — see LockCoordinator.registerAdmission.
						// The getter again: a swap during the acquisition moved this admission to the
						// successor, and registering on the predecessor would revoke a handle that is fine.
						TableResource.admittingCoordinator?.registerAdmission(round.admissionId, () => handle.revokeLease());
						dependencyFloor = round.dependencyFloor;
					} catch (error) {
						handle.release();
						throw error;
					}
					if (midScopeCommitInFlight()) {
						handle.release();
						throw retryAfterScopeCommit;
					}
					const closure = lockScopeClosure(link, context);
					if (closure) {
						handle.release();
						throw closure;
					}
				}
				// What follows belongs to the link that replaced a dropped one, or no later txnForContext lookup
				// finds it.
				if (link.leftChain) lockLink = txnForContext(context);
				// Nothing awaits from here to registerRecordLock, so a write staged during the wait is seen here.
				if (lockLink.hasPendingWriteTo(primaryStore, keyId) || this.#hasStagedWriteFor(keyId)) {
					handle.release();
					throw pendingWriteLockError();
				}
				let admitted: { floor: number; stamp: number; claimed: boolean } | undefined;
				try {
					admittedEntry = (primaryStore as any).getEntry(id);
					const floor = admissionFloor(admittedEntry?.version, dependencyFloor);
					if (floor !== undefined) {
						const explicit = lockLink.open === TRANSACTION_STATE.OPEN && !lockLink.saveCommits;
						const transactionCannotAdopt =
							explicit &&
							((lockLink.transaction && reservedLocalKey(lockLink.transaction) !== undefined) ||
								lockLink.hasUnlockedWrite() ||
								(lockLink.timestamp !== undefined && lockLink.timestamp >= floor));
						admitted = admissionStamp(tableRootStore, floor, handle.acquiredAt, !transactionCannotAdopt);
					}
				} catch (error) {
					handle.release();
					throw error;
				}
				if (admitted)
					handle.noteCandidateFloor(
						admitted.claimed ? admitted.stamp : admitted.floor,
						!admitted.claimed && admitted.floor > handle.acquiredAt
					);
				lockLink.registerRecordLock(handle);
				if (lockLink.saveCommits && (context as any)?.timestamp) handle.noteCandidateFloor((context as any).timestamp);
				if (lockLink.open === TRANSACTION_STATE.OPEN && !lockLink.saveCommits) {
					// Explicit transaction() (not ImmediateTransaction): pin the clock to
					// acquiredAt when no writes have been staged yet.  When writes already
					// exist, leave the clock alone; a fixed clock below the admitted floor is
					// refused at save.  ImmediateTransaction is excluded (saveCommits=true) —
					// its clock is never pinned in lock(); each save() stamps from the handle's
					// committed version floor instead.
					if (lockLink.writes.length === 0 && !lockLink.timestamp) {
						previousTimestamp = lockLink.timestamp;
						writesBeforeTimestampRaise = lockLink.writes.length;
						timestampChanged = true;
						lockLink.timestamp = handle.acquiredAt;
						pinnedTimestamp = lockLink.timestamp;
					}
					if (
						admitted &&
						admitted.floor > lockLink.timestamp &&
						(!lockLink.transaction || reservedLocalKey(lockLink.transaction) === undefined) &&
						!lockLink.hasUnlockedWrite()
					) {
						if (!timestampChanged) {
							previousTimestamp = lockLink.timestamp;
							writesBeforeTimestampRaise = lockLink.writes.length;
							timestampChanged = true;
						}
						lockLink.timestamp = Math.max(admitted.stamp, lockLink.timestamp || handle.acquiredAt);
						raisedTimestamp = lockLink.timestamp;
					}
					if (!resolved.hold && lockLink.transaction) {
						// Scoped lock: the read snapshot may predate the lock; drop it so the
						// scope reads what it locked.  Hold locks use acquiredAt directly and
						// do not update the read snapshot.
						// The timestamp guard matches DatabaseTransaction's own setTimestamp calls: a
						// deferred update() write leaves the clock at 0, which rocksdb-js rejects.
						if (lockLink.writes.length === 0 && lockLink.readTxnsUsed <= 1) {
							lockLink.releaseReadTxn();
							lockLink.snapshotFree = true;
						} else if (lockLink.timestamp && reservedLocalKey(lockLink.transaction) === undefined) {
							// A handle already reserved against the origin-closed floor keeps its minted key; the
							// stamp is the record version either way, through `lockLink.timestamp`.
							lockLink.transaction.setTimestamp(lockLink.timestamp);
						}
					}
				}
				// ImmediateTransaction: no clock pinning in lock(); save() stamps each write
				// from the committed handle floor for both scoped and hold handles.
				return handle;
			});
			link.registerPendingLock(primaryStore, keyId, acquisition);
			return acquisition.then(
				(handle) => {
					link.unregisterPendingLock(primaryStore, keyId, acquisition);
					const releaseAfterReloadFailure = (error) => {
						detachScopedUpgradeWrite(lockLink, keyId, handle, true, true);
						lockLink.unregisterRecordLock(handle);
						handle.release();
						if (
							timestampChanged &&
							(lockLink.timestamp === raisedTimestamp || lockLink.timestamp === pinnedTimestamp) &&
							lockLink.writes.length === writesBeforeTimestampRaise
						)
							lockLink.timestamp = previousTimestamp;
						throw error;
					};
					try {
						if (this.#hasStagedWriteFor(keyId)) throw pendingWriteLockError();
						const result = this.#reloadLocked(id, handle, false, { entry: admittedEntry });
						return result?.then ? result.catch(releaseAfterReloadFailure) : result;
					} catch (error) {
						return releaseAfterReloadFailure(error);
					}
				},
				(error) => {
					link.unregisterPendingLock(primaryStore, keyId, acquisition);
					if (error === retryAfterScopeCommit) return retryOnRemainingBudget();
					throw error;
				}
			);
		}
		#reloadLocked(id: Id, holdHandle?: RecordLockHandle | null, preserveChanges = false, admitted?: { entry: any }) {
			// For freshness, read the committed entry (snapshot-free) so a hold lock sees concurrent
			// committed writes rather than a stale snapshot.  A write earlier in THIS explicit
			// transaction has not landed in that committed entry yet (harper#1968: Harper defers an
			// explicit transaction's writes until the writing call actually runs them), so pull the
			// current value the same way a chained write picks up its basis (priorStagedWrite): the
			// record comes from the prior staged write, the rest of the entry (version, audit chain,
			// blob metadata) stays the pre-transaction one.
			const context = this.getContext();
			const condition = context?.[WRITE_CONDITION];
			const forCondition = condition?.acquiring === this && writeKeyId(id) === writeKeyId(condition.id);
			if (forCondition) condition.acquiring = undefined;
			const link = txnForContext(context);
			let entryForReload: any = admitted ? admitted.entry : primaryStore.getEntry(id);
			if (link.open === TRANSACTION_STATE.OPEN) {
				const keyId = writeKeyId(id);
				const tailWrite = link.writesByKey?.get(primaryStore)?.get(keyId);
				const priorStaged =
					tailWrite && (tailWrite.stagedEntry !== undefined ? tailWrite : priorStagedWrite(tailWrite));
				if (priorStaged?.stagedEntry !== undefined) {
					entryForReload = entryForReload
						? { ...entryForReload, value: priorStaged.stagedEntry.value }
						: { value: priorStaged.stagedEntry.value };
					if (entryForReload.value && typeof entryForReload.value === 'object') {
						// Register the merged entry in entryMap so getUpdatedTime() works.
						entryMap.set(entryForReload.value, entryForReload);
					}
				}
			}
			if (writeKeyId(id) !== writeKeyId(this.getId())) {
				// lock(target) where target differs from this record: return a separate instance.
				const fresh = new (this.constructor as any)(id, this.getContext());
				if (this.constructor !== TableResource) recordOwnBaseline(fresh);
				TableResource._updateResource(fresh, entryForReload);
				if (holdHandle != null) {
					fresh.#lockHandle = holdHandle;
					// Do not clear this.#lockHandle: the original instance keeps its own lock on its
					// own id; the fresh instance owns the lock on the target id independently.
				}
				fresh.#lockWritable = true;
				// Scoped (not hold) stages exactly like update(): create the TransactionWrite now so
				// save() is the ordinary #savingOperation path.  Hold keeps deferred staging (the
				// acquiring transaction may commit before the holder ever writes).
				if (!fresh.#lockHandle!.hold) fresh._writeUpdate(id, fresh.#changes, false);
				return fresh;
			}
			// Store the handle for both scoped and hold locks; undefined (re-entrant hold fast-path)
			// must not clear a handle already set.
			if (holdHandle != null) this.#lockHandle = holdHandle;
			this.#baseReadTxn = undefined;
			this.#baseReadEntry = undefined;
			const callerRecord = this.#record;
			TableResource._updateResource(this, entryForReload);
			if (forCondition) {
				// the precondition's own lock: refresh only what its predicate reads
				if (callerRecord !== undefined && this.#savingOperation instanceof ConditionLockWait)
					this.#record = callerRecord;
				return this;
			}
			// Preserve staged changes when upgrading the same instance from scoped to hold so that
			// set() calls made under the scoped lock survive the reload.
			if (!preserveChanges) this.#discardChanges();
			this.#lockWritable = true;
			// Scoped (not hold): stage now, same as update() would.  Skip if a write from an earlier
			// lock() cycle on this instance is still pending (re-entrant call before its save()).
			if (!this.#lockHandle!.hold && !this.#savingOperation) this._writeUpdate(id, this.#changes, false);
			return this;
		}
		/**
		 * Release the lock this instance holds. Resolves true when this call cleared the native key lock;
		 * false when it was already released, or when a commit of this lock's writes is still in flight
		 * and the native key is returned once that commit settles.
		 * Works for both held (`{ hold: true }`) and transaction-scoped locks. After unlock() the
		 * instance is no longer lock-writable; writes through it require a fresh lock.
		 */
		unlock(): Promise<boolean> {
			// Always clear the local lock-writable state so subsequent writes on this instance are
			// ungated, regardless of whether the handle was already released.
			const handle = this.#lockHandle;
			this.#lockHandle = undefined;
			this.#lockWritable = false;
			if (!handle) return Promise.resolve(false);
			const saving = this.#savingOperation;
			// A scoped lock staged its write at lock() time; released before commit, that write must not
			// run into the released-handle guard at the sweep. A joined write is the caller's own and
			// stays, as an ordinary write (detachScopedUpgradeWrite). A dropped one would swallow the next save().
			if (saving?.dropped || (saving && !saving.saved && saving.lockHandle === handle && !saving.lockJoined))
				this.#savingOperation = null;
			// Changes made under the lock are abandoned with it, unless a kept write still reads them.
			if (!this.#stagedWrite()) this.#discardChanges();
			const context = this.getContext();
			// A released handle stays registered, refusing writes, until this — unless its transaction already
			// completed, taking the registry with it.
			if (handle.released && (!context?.transaction || isReleasedTransaction(context.transaction)))
				return Promise.resolve(false);
			const link = txnForContext(context);
			detachScopedUpgradeWrite(link, writeKeyId(this.getId()), handle, true);
			link.unregisterRecordLock(handle);
			return Promise.resolve(handle.release());
		}
		static operation(operation, context) {
			operation.table ||= tableName;
			operation.schema ||= databaseName;
			return (global as any).operation(operation, context);
		}

		/**
		 * Store the provided record data into the current resource. This is not written
		 * until the corresponding transaction is committed.
		 */
		// @ts-expect-error The implementation intentionally uses a different argument order for back-compat
		put(
			target: RequestTarget,
			record: Record & RecordObject
		): void | (Record & Partial<RecordObject>) | Promise<void | (Record & Partial<RecordObject>)> {
			const staging = this.#savingOperation?.staging;
			if (staging) {
				const next = () => this.put(target, record);
				return this.#queueAfterStaging(staging, next);
			}
			if (record === undefined || record instanceof URLSearchParams) {
				// legacy argument position, shift the arguments and go through the update method for back-compat.
				// `when` settles the embed hook before `save()` so the write is staged first.
				return when((this as any).update(target, true), () => this.save() as any) as any;
			} else {
				let allowed: boolean | Promise<boolean> = true;
				if (target == undefined) throw new TypeError('Can not put a record without a target');
				const context = this.getContext();
				if ((target as any).checkPermission) {
					// requesting authorization verification
					try {
						allowed = this.allowUpdate((context as any).user, record, context);
					} catch {
						throw new AccessViolation((context as any).user);
					}
				}
				return when(
					allowed,
					(allowed) => {
						if (!allowed) {
							throw new AccessViolation((context as any).user);
						}
						if (this.#updatableAttributes) {
							const id = requestTargetToId(target as any);
							return when(
								this.#stageChanges(
									id,
									target,
									restrictedReplacement(id, record, this.#updatableAttributes),
									RESTRICTED_REPLACEMENT
								),
								() => this.save() as any
							);
						}
						// standard path, handle arrays as multiple updates, and otherwise do a direct update
						if (Array.isArray(record)) {
							const condition = context?.[WRITE_CONDITION];
							if (
								condition?.Resource.primaryStore === primaryStore &&
								(!condition.optional || isRecordOf(condition.id, target))
							)
								declineCondition(condition, 'Conditional writes require a single record body');
							// Capture each element's operation synchronously (before any async `@embed`
							// hook resolves): `#savingOperation` is a single field that parallel writes
							// would otherwise clobber, so a deferred `save()` would commit the wrong op
							// — e.g. one element's save running before a later element's vector is written.
							const pending = this.#savingOperation;
							let writes;
							try {
								writes = record.map((element) => {
									const id = element[primaryKey];
									// An element is its own eager write, so it must not merge into a pending update this
									// instance holds: once a model hook has run, the merge settles on that update's operation,
									// not the one captured below, and the callback would save the wrong one.
									this.#savingOperation = null;
									const writePromise = this._writeUpdate(id, element, true);
									const operation = this.#savingOperation;
									return when(writePromise, () => {
										// Array elements have no instance that can retry a deferred refusal.
										operation.deferSave = false;
										return this.#saveOperation(operation);
									});
								});
							} catch (error) {
								this.#savingOperation = pending;
								throw error;
							}
							this.#savingOperation = null;
							return Promise.all(writes) as any;
						} else {
							const id = requestTargetToId(target as any);
							return when(this._writeUpdate(id, record, true), () => this.save() as any);
						}
					},
					() => {
						throw new AccessViolation((context as any).user);
					}
				) as any;
			}
			// always return undefined
		}

		create(
			target: RequestTargetOrId,
			record: Partial<Record & RecordObject>
		): void | (Record & Partial<RecordObject>) | Promise<Record & Partial<RecordObject>> {
			let allowed: boolean | Promise<boolean> = true;
			const context = this.getContext();
			if (!record && !(target instanceof URLSearchParams)) {
				// single argument, shift arguments
				record = target as any;
				target = undefined;
			}
			if (!record || typeof record !== 'object' || Array.isArray(record)) {
				throw new TypeError('Can not create a record without an object');
			}
			if ((target as any)?.checkPermission) {
				// requesting authorization verification
				allowed = this.allowCreate((context as any).user, record as any, context);
			}
			return when(allowed, (allowed) => {
				if (!allowed) {
					throw new AccessViolation((context as any).user);
				}
				let id = requestTargetToId(target as any) ?? record[primaryKey];
				if (id === undefined) {
					id = (this.constructor as any).getNewId();
					record[primaryKey] = id; // make this immediately available
				} else {
					const existing = primaryStore.getSync(id);
					if (existing) {
						throw new ClientError('Record already exists', 409);
					}
				}
				// `_writeUpdate` may return a promise when an `@embed` directive
				// requires running an embedder before the per-write `commit(...)`
				// closure. `when()` passes through synchronous returns.
				const staged = this._writeUpdate(id, record, true);
				const write = this.#savingOperation; // holds a copy when the record held tracked objects
				return when(staged, () => write?.pendingChanges ?? record);
			}) as any;
		}

		// @ts-expect-error The implementation handles the possibility of target and recordUpdate being swapped
		patch(
			target: RequestTarget,
			recordUpdate: Partial<Record & RecordObject>
		): void | (Record & Partial<RecordObject>) | Promise<void | (Record & Partial<RecordObject>)> {
			if (recordUpdate === undefined || recordUpdate instanceof URLSearchParams) {
				// legacy argument position, shift the arguments and go through the update method for back-compat.
				// `when` settles the embed hook before `save()` so the write is staged first.
				return when(this.update(target, false), () => this.save() as any) as any;
			} else {
				// standard path, ensure there is no return object
				return when(this.update(target, recordUpdate), () => {
					return when(this.save() as any, () => undefined); // wait for the update and save, but return undefined
				}) as any;
			}
		}
		// #section: write-path-internals
		// perform the actual write operation; this may come from a user request to write (put, post, etc.), or
		// a notification that a write has already occurred in the canonical data source, we need to update our
		// local copy
		_writeUpdate(id: Id, recordUpdate: any, fullUpdate: boolean, options?: any) {
			this.#assertLiveHandle(id);
			let previous = this.#savingOperation ? this.#mergeableWrite(id, options) : undefined;
			let previousChanges = previous?.pendingChanges;
			let previousRecord = previous?.rollbackRecord;
			if (previous?.updateOptions === RESTRICTED_REPLACEMENT && options === undefined && !fullUpdate)
				options = RESTRICTED_REPLACEMENT;
			const context = this.getContext();
			const condition = conditionForWrite(context, id);
			if (awaitsConditionLock(condition)) {
				// Installed before lock(), whose re-entrant reload runs synchronously. Every deferral reacts to the
				// one lock promise, so they stage in program order and the slot keeps the newest write, as on the
				// unlocked path.
				const prior = this.#savingOperation;
				const wait = new ConditionLockWait(fullUpdate);
				this.#savingOperation = wait;
				const staging = lockConditionalWrite(this, id, condition).then(() => {
					const pending = this.#savingOperation;
					const staged = this._writeUpdate(id, recordUpdate, fullUpdate, options);
					if (pending !== wait) this.#savingOperation = pending;
					else if (this.#savingOperation === wait) this.#savingOperation = null;
					return staged;
				});
				wait.staged = prior instanceof ConditionLockWait ? Promise.all([prior.staged, staging]) : staging;
				wait.staging = wait.staged;
				// callers may discard update(); save(), or REST's 501 when nothing saves, reports the failure
				const settled = () => {
					wait.staging = undefined;
				};
				wait.staged.then(settled, settled);
				return wait.staged;
			}
			const transaction = txnForContext(context);
			this.#evaluateWriteCondition(id, condition, transaction);
			const replaying = transaction.isReplay === true;
			assertDerivedIndexAdmission(options, transaction);
			let thisNodeId: number | undefined;
			const writerNodeId = options?.nodeId ?? (thisNodeId = getThisNodeId(auditStore));
			const writtenHere = !options?.isNotification && !transaction.sourceApply && !replaying;
			const rowWriteCheck = writtenHere && TableResource.rowAccess ? TableResource._rowWriteCheck(context) : undefined;
			if (rowWriteCheck) refuseScopedSourceWrite(this.constructor, context);
			const localShardingWrite = residencyPolicy && !replaying && !isReplicationApply(transaction);
			const writerReplicaEligible = Boolean(
				residencyPolicy && writtenHere && replicaExpirationMs && hasSecondaryIndices()
			);

			checkValidId(id);
			if (
				residencyPolicy?.byAttribute &&
				writtenHere &&
				!fullUpdate &&
				(recordUpdate !== undefined || this.#changes !== undefined) &&
				this.#entry?.metadataFlags & INVALIDATED &&
				!hasExpired(this.#entry)
			) {
				const tail = transaction.writesByKey?.get(primaryStore)?.get(writeKeyId(id));
				const prior = tail && (tail.stagedEntry ? tail : priorStagedWrite(tail));
				let replacement = transaction.stagesWriteOnSave ? undefined : tail;
				while (replacement && 'fullUpdate' in replacement && !replacement.fullUpdate)
					replacement = replacement.priorWrite;
				if (!prior?.completeResidencyRecord && !replacement?.fullUpdate) {
					if (
						!sourceLoad ||
						(context && 'replicateFrom' in context && context.replicateFrom === false) ||
						(context && 'onlyIfCached' in context && context.onlyIfCached)
					)
						throw new ClientError('An attribute sharding patch requires the complete resident record', 503);
					const updates = recordUpdate === undefined ? this.#changes : recordUpdate;
					transaction.disregardReadTxn();
					return when(this.ensureLoaded(), () => {
						if (!this.#entry?.value || this.#entry.metadataFlags & INVALIDATED)
							throw new ClientError('An attribute sharding patch requires the complete resident record', 503);
						return this._writeUpdate(id, updates, fullUpdate, options);
					});
				}
			}
			if (fullUpdate && recordUpdate == null && options?.isNotification) {
				// A source/replication-applied put must carry the record; these applies skip record
				// validation, so this is the one path a nullish full update reaches (isNotification scopes
				// this to the apply dispatcher, not instance flows that fill from #changes). Applying it
				// stores nothing and mints an audit-only entry misrepresenting the write (#2153) — skip it;
				// a redelivery re-skips and a later real write supersedes.
				logger.trace?.('Skipped valueless source put', tableName, id, options?.nodeId);
				if (!warnedNullSourcePut) {
					warnedNullSourcePut = true;
					logger.warn?.(
						`Skipping a source-applied put with no record content for ${tableName} id ${id} from node ${options?.nodeId}`,
						new Error('valueless source put')
					);
				}
				return;
			}
			// validate derives the committed patch from these each time it runs, so a correction after a failed
			// validation is picked up
			const usesInstanceChanges = recordUpdate === undefined || recordUpdate === this.#changes;
			const tracksInstance = !fullUpdate && usesInstanceChanges;
			// an instance can be given tracked objects until validate runs, so its full update is made plain there
			let instanceUpdate, plainUpdate;
			if (!usesInstanceChanges && !transaction.isReplay && !isReplicationApply(transaction))
				recordUpdate = plainPayload(recordUpdate);
			let instanceChanges = tracksInstance ? recordUpdate : undefined;
			let ownKeys: string[] | undefined;
			let captureChanges, releaseChanges;
			if (recordUpdate === undefined) {
				let captured = false;
				captureChanges = () => {
					if (!captured) {
						captured = true;
						recordUpdate = this.#changes;
						write.pendingChanges = recordUpdate;
						if (tracksInstance) instanceChanges = write.trackedChanges = recordUpdate;
					}
				};
				releaseChanges = () => {
					captured = false;
				};
			}
			const reloadsCommitBase = options?.isCopyApply !== true;
			const loadedEntry = this.#entry;
			const entry = entryBeforeWrite(this.#entry, id, transaction, reloadsCommitBase);
			const baseReadTxn = this.#commitBaseTxn(id);
			const source = (this.constructor as any).source;
			let putsMergedRecord = false;
			let putsOwnRecord = false;
			let ownRecord: any;
			let writeTime: number;
			const writeToSource = () => {
				if (!source || (context as any)?.source) return;
				if (fullUpdate) {
					// full update is a put
					if (source.put) return () => source.put(id, recordUpdate, context);
					return;
				}
				if (options === RESTRICTED_REPLACEMENT ? sourceImplements(source, 'patch') : sourceDefines(source, 'patch'))
					return () => source.patch(id, recordUpdate, context);
				const readable = sourceImplements(source, 'get');
				// A source that cannot be read is not a cache's: the table's own record is the whole one. A Resource
				// subclass, whose inherited patch answers 405, is given only a restricted replacement this way.
				if (!readable && source.put && (!source.patch?.reliesOnPrototype || options === RESTRICTED_REPLACEMENT)) {
					putsOwnRecord = true;
					return () => source.put(id, ownRecord, context);
				}
				// a restricted replacement is a put, which a `put` that is a class field takes too
				if (
					readable &&
					(options === RESTRICTED_REPLACEMENT ? sourceDefines(source, 'put') : sourceImplements(source, 'put'))
				) {
					putsMergedRecord = true;
					return () =>
						when(sourceWriteBase(source, id, context, write, transaction), (base: any) => {
							// held since the read of the source: a fill in between would cache the record from before
							const release: (() => void) | undefined = base?.releaseWriteBase;
							let written: any;
							let putSettled: ((accepted: boolean) => void) | undefined;
							try {
								assertSourceWriteWanted(transaction, context);
								const baseRecord = base?.value ?? null;
								// RocksDB has run this write's commit by the time a source read resolves, so the
								// instance's record is put back once the merge has read the base through it
								const held = this.#record;
								this.#record = baseRecord;
								let merged: any;
								try {
									merged = updateAndFreeze(this, recordUpdate, !tracksInstance);
								} finally {
									this.#record = held;
								}
								// validation stamps a created time only where it finds no local record
								const created = createdTimeProperty?.name;
								if (!baseRecord) merged = completeCreatedRecord(merged ?? {}, id, writeTime);
								else if (created && baseRecord[created] != null && merged[created] !== baseRecord[created])
									merged = Object.freeze({ ...merged, [created]: baseRecord[created] });
								putSettled = noteSourceWritePending(write, id, transaction);
								written = source.put(id, merged, context);
							} catch (error) {
								putSettled?.(false);
								release?.();
								throw error;
							}
							if (written?.then)
								written.then(
									() => (putSettled?.(true), release?.()),
									() => (putSettled?.(false), release?.())
								);
							else {
								putSettled?.(true);
								release?.();
							}
							return written;
						});
				}
				if (source.patch) return () => source.patch(id, recordUpdate, context);
			};
			const sourceWrite = writeToSource();
			const originHoldsDelta =
				!fullUpdate &&
				(Boolean(sourceWrite) ||
					(source !== undefined &&
						((context as any)?.source === source ||
							// the peer it replicated from forwarded it, as this node would
							(isReplicationApply(transaction) && (sourceDefines(source, 'patch') || sourceDefines(source, 'put'))))));

			const receiverId = this.getId();
			const closesReceiver =
				!this.isCollection &&
				!isSearchTarget(receiverId) &&
				(id === receiverId || writeKeyId(id) === writeKeyId(receiverId));
			let write: any = {
				key: id,
				store: primaryStore,
				requiresExclusiveCommit: Boolean(residencyPolicy) || isResidencyMapTable,
				nodeId: options?.nodeId,
				viaNodeId: options?.viaNodeId,
				entry,
				baseReadTxn,
				nodeName: (context as any)?.nodeName,
				fullUpdate,
				updateOptions: options,
				pendingChanges: recordUpdate,
				chainsStagedState: true,
				// copy-apply rows keep their (uncached) pre-read base: one read per row, healed by the post-copy replay
				reloadCommitBase: reloadsCommitBase,
				deferSave: true,
				// the origin's record version on an applied write; absent for a locally-originated one
				recordVersion: options?.version,
				lockHandle: undefined,
				writeGeneration: !this.#lockWritable && closesReceiver ? this[GET_TRACKED_WRITE_GENERATION]() : undefined,
				stagedBy: this,
				trackedInstance: tracksInstance ? this : undefined,
				trackedChanges: instanceChanges,
				captureChanges,
				releaseChanges,
				validate: (txnTime, committedBy = transaction) => {
					writeTime = txnTime;
					write.captureChanges?.();
					const rootUpdate = tracksInstance ? instanceChanges : recordUpdate;
					if (!(context as any)?.source && (fullUpdate || rootUpdate !== undefined)) {
						// A record must be a plain object. Reject primitive, string/number, bare-binary,
						// and bare-array roots — e.g. a raw Buffer from an application/octet-stream PUT, a
						// JSON string/number body, or a top-level JSON array. Such roots carry no primary
						// key or attributes, are meaningless to SQL/get-attributes, and a bare TypedArray
						// root additionally throws on Object.freeze during scans (#1298). Binary data belongs
						// in a Bytes/Blob attribute. (Messages go through _writePublish, not here, so raw
						// publish payloads are unaffected.)
						const isBinaryRoot = ArrayBuffer.isView(rootUpdate) || rootUpdate instanceof ArrayBuffer;
						if (rootUpdate === null || typeof rootUpdate !== 'object' || isBinaryRoot || Array.isArray(rootUpdate)) {
							// Avoid dumping every byte of a large binary body or huge payload into the error.
							let received: string;
							if (isBinaryRoot) {
								received = `${rootUpdate.constructor?.name ?? 'binary'} of ${rootUpdate.byteLength} bytes`;
							} else {
								const full = stringify(rootUpdate) ?? typeof rootUpdate;
								received = full.length > 200 ? full.slice(0, 200) + '...' : full;
							}
							throw new ClientError(
								`A record must be an object, but received ${received}. To store binary data, put it ` +
									`in a Bytes or Blob attribute (e.g. a record like { "${primaryKey ?? 'id'}": …, "data": <bytes> }).`
							);
						}
					}
					let ownMerged = false;
					if (tracksInstance) {
						const collapseOwn = (this.constructor as any).loadAsInstance !== false;
						ownKeys = collapseOwn ? Object.keys(this) : [];
						recordUpdate = collapseChanges(this, instanceChanges, ownKeys);
						ownMerged = ownKeys.length > 0 && recordUpdate !== instanceChanges;
						// the patch is final only now (blobs can be assigned after staging, or as own properties), so its
						// blobs are found here; before/beforeIntermediate run after validate
						write.beforeIntermediate = preCommitBlobsForRecordBefore(write, recordUpdate);
					} else if (usesInstanceChanges) {
						if (recordUpdate !== plainUpdate) instanceUpdate = recordUpdate;
						recordUpdate = plainUpdate = plainPayload(instanceUpdate);
					}
					if ((context as any)?.source && !committedBy.isReplay) assertFullTextWrite(recordUpdate, true);
					if (fullUpdate || (tracksInstance ? recordUpdate !== undefined : recordUpdate && hasChanges(recordUpdate))) {
						if (!(context as any)?.source) {
							committedBy.checkOverloaded();
							// Records are intentionally immutable: decoded records are frozen (and 5.2 record
							// caching relies on it), so mutating in place would corrupt cached/shared state.
							// validate() coerces values and we stamp created/updated times + the primary key
							// below, so copy-on-mutate when recordUpdate is frozen (e.g. a record decoded during
							// log replay) instead of writing through the frozen object.
							if (isFrozenRecordObject(recordUpdate)) recordUpdate = { ...recordUpdate };
							// Skip schema validation during crash-recovery replay (transaction.isReplay is set
							// by replayLogs). Records were valid when originally written; post-crash schema
							// evolution (e.g. newly required fields) must not prevent replaying them
							// (harper#1316, facet b).
							if (!committedBy.isReplay) {
								this.validate(
									recordUpdate,
									!fullUpdate && !(options === RESTRICTED_REPLACEMENT && !write.entry?.value)
								);
								if (ownMerged) applyOwnChanges(this, recordUpdate, ownKeys);
							}
							// the reloaded commit base, not the pre-read one: a full PUT racing a create
							// would otherwise stamp a fresh created time over the real one
							stampRecordTimes(recordUpdate, write.entry, txnTime, fullUpdate);
							if (primaryKey && recordUpdate[primaryKey] !== id && (fullUpdate || primaryKey in recordUpdate)) {
								// ensure that the primary key is correct, if there is supposed to be one
								recordUpdate[primaryKey] = id;
							}
							if (fullUpdate) {
								recordUpdate = updateAndFreeze(recordUpdate); // this flatten and freeze the record
							}
							// TODO: else freeze after we have applied the changes
						}
					} else {
						// every own change already equals the record
						if (ownKeys?.length > 0) releaseOwnBaseline(this, undefined, ownKeys);
						write.keepsRecord = true;
						(committedBy as any).removeWrite?.(write);
						return false;
					}
				},
				before:
					sourceWrite &&
					(() => {
						// Decided before the engine stages this write, which RocksDB does while a queued hook still
						// waits: the put merges onto what the source holds after the earlier write, not onto what
						// that write staged.
						if (putsMergedRecord && earlierRecordWrite(write)) write.baseFromSource = true;
						// likewise: once staged, the instance's record already holds this update
						if (putsOwnRecord) ownRecord = updateAndFreeze(this, recordUpdate, !tracksInstance);
						return afterPriorSourceWrite(write, sourceWrite, assertSourceWriteWanted, transaction, context);
					}),
				commit: (
					txnTime: number,
					existingEntry: Entry,
					retry: boolean,
					transaction: any,
					committedBy?: DatabaseTransaction
				) => {
					// Whether a prior attempt of THIS write appended its own audit entry (sticky, set in
					// save(); log entries are not part of the aborted rocks transaction, so they survive).
					// Only such a write can find its own orphaned entry in the dedup lookups below and must
					// not treat it as "already applied". Per-write on purpose: the transaction-wide retry
					// flag would also suppress dedup for a genuine re-delivered duplicate co-batched with
					// the conflicting write (double-applying it) and for fresh writes staged through a
					// reused transaction whose retries counter is stale. Sticky on purpose: a proxy read
					// from the last attempt's skipped state launders when a recommit round self-skips
					// (walk identity tie against its own staged record) before a fresh-transaction replay.
					const stagedOwnAuditEntry = retry && write.appendedAuditEntry === true;
					// Only an entry appended with abort markers off can be this write's own orphan: with markers a
					// committed reader skips an aborted batch and stops before an unresolved one. Until the log
					// holding this write's identity is all marker-era, another attempt's orphan can still match it,
					// which a first attempt that ran in order never looked up.
					const mayReadOwnOrphan =
						stagedOwnAuditEntry &&
						(write.appendedUnmarkedAuditEntry === true || !auditHistoryAbortMarked(auditStore, options?.nodeId));
					write.skipped = false; // reset on each retry; cleanup happens after commit if still true
					write.stagedEntry = undefined; // likewise: only set once this round actually stores a record
					write.completeResidencyRecord = undefined;
					write.superseded = false; // likewise: a later write to this key re-marks it this round
					// The record a preceding write in this transaction left for this key is what this write
					// applies to (see priorStagedWrite): a staged write is not visible to a read, so without
					// this the index diff re-removes the values that write already removed and never removes
					// the ones it added — orphaning them — and an incremental update merges onto the
					// pre-transaction record, dropping that write's changes entirely (harper#1968). Only the
					// record (and an audit:false identity list) comes from the earlier write. The rest of the
					// entry is the pre-transaction one on LMDB; RocksDB reloads it through this transaction, so it
					// also carries an earlier same-key write's audit refs, which the re-delivery checks below read
					// past (identityBase).
					const priorStagedOp = priorStagedWrite(write);
					const priorStaged = priorStagedOp?.stagedEntry;
					let existingRecord =
						priorStagedOp?.completeResidencyRecord ?? (priorStaged ? priorStaged.value : existingEntry?.value);
					// A batch re-logged after a refusal can commit under a new version (a fresh key) and onto a
					// base the retry reloaded, neither of which validate stamped against.
					if (
						retry &&
						transaction?.relogOnRetry === true &&
						recordUpdate &&
						!(context as any)?.source &&
						(updatedTimeProperty || createdTimeProperty)
					) {
						const frozen = Object.isFrozen(recordUpdate);
						recordUpdate = { ...recordUpdate };
						stampRecordTimes(recordUpdate, priorStaged ?? existingEntry, txnTime, fullUpdate);
						if (frozen) Object.freeze(recordUpdate);
					}
					if (databaseName === 'system' && tableName === RESIDENCY_MAP_TABLE) {
						try {
							if (!fullUpdate) throw new ClientError('A shard map must be written as a complete snapshot', 400);
							if (!validateResidencyMapWrite(String(id), recordUpdate, existingRecord, replaying)) {
								write.skipped = true;
								return;
							}
							if (!replaying)
								write.releaseResidencyMapFence ??= acquireResidencyMapFence(String(id), committedBy ?? transaction);
							if (!validateResidencyMapWrite(String(id), recordUpdate, existingRecord, replaying)) {
								write.skipped = true;
								return;
							}
						} catch (error) {
							if (!writtenHere && error instanceof ClientError && !(error instanceof ResidencyPlacementError))
								throw Object.assign(new ResidencyPlacementError(error.message, error.statusCode), { cause: error });
							throw error;
						}
					}
					if (
						residencyPolicy?.byAttribute &&
						writtenHere &&
						!fullUpdate &&
						!priorStagedOp?.completeResidencyRecord &&
						(priorStaged ?? existingEntry)?.metadataFlags & INVALIDATED
					) {
						if (
							priorStaged ||
							!loadedEntry?.value ||
							loadedEntry.metadataFlags & INVALIDATED ||
							loadedEntry.version !== existingEntry.version ||
							((loadedEntry as Entry & { originNode?: string }).originNode
								? (loadedEntry as Entry & { originNode?: string }).originNode !==
									((existingEntry.nodeId ?? 0) === (thisNodeId ??= getThisNodeId(auditStore))
										? server.hostname
										: getNodeNameForId(auditStore, existingEntry.nodeId ?? 0, true))
								: loadedEntry.nodeId !== existingEntry.nodeId)
						)
							throw new ClientError(
								'Load the current complete record before changing attribute sharding; retry the write',
								409
							);
						existingRecord = loadedEntry.value;
					}
					const priorChange = priorStaged?.unchanged ? undefined : priorStaged;
					if (retry) {
						if (context && existingEntry?.version > (context.lastModified || 0))
							context.lastModified = existingEntry.version;
						this.#entry = existingEntry;
						if (existingRecord && existingRecord.getRecord)
							throw new Error('Can not assign a record to a record, check for circular references');
						if (!fullUpdate) this.#record = existingRecord ?? null;
					}
					this.#changes = undefined; // once we are committing to write this update, we no longer should track the changes, and want to avoid double application (of any CRDTs)
					this.#version = txnTime;
					let incrementalUpdateToApply: any;
					let lacksSourceValue = false;
					let applyAsReplacement = fullUpdate;

					this.#savingOperation = null;
					write.stagedIn = undefined; // nothing may pin this write's transaction past its commit
					let omitLocalRecord = false;
					let keepWriterReplica = false;
					const appendedLogKey = isRocksDB
						? (reservedLocalKey(transaction) ?? (context as any)?.timestamp ?? txnTime)
						: txnTime;
					const txnLogKey = options?.version != null ? appendedLogKey : txnTime;
					// What a re-delivery of this write carries: the origin's log key for an apply (the context's
					// timestamp, even when the floor moved this handle's key), the explicit value otherwise.
					const receivedLogKey = options?.version != null ? ((context as any)?.timestamp ?? txnLogKey) : txnTime;
					// Decided by provenance, never by comparing the two values: a key minted around a caller's value can
					// equal it, and that write's identity is still the caller's value.
					const identityIsNotKey = receivedLogKey !== appendedLogKey || reservedAroundCallerValue(transaction);

					// we use optimistic locking to only commit if the existing record state still holds true.
					// this is superior to using an async transaction since it doesn't require JS execution
					//  during the write transaction.
					// A write that follows another write to this key in this transaction is ordered by program
					// order, not by timestamp: every write in a transaction carries the transaction's single
					// timestamp, so a version comparison against what the earlier write landed (e.g. on a
					// retry round after a partial apply) is a tie (0), and the out-of-order resequencing below
					// would treat this write as a re-delivered duplicate and drop it (the 4.7 behavior this fix
					// must not reintroduce). Program order only breaks the tie, though: a strictly newer
					// existing version (< 0) can only be a concurrent transaction's write observed on a retry
					// round, and must still go through the out-of-order merge below or its changes would be
					// silently overwritten.
					let precedesExisting = precedesExistingVersion(txnTime, existingEntry, writerNodeId);
					if (priorChange && precedesExisting >= 0) precedesExisting = 1;
					let auditRecordToStore: any; // what to store in the audit record. For a full update, this can be left undefined in which case it is the same as full record update and optimized to use a binary copy
					let type = fullUpdate ? 'put' : 'patch';
					let residencyId: number | undefined;
					let residencySlot: number | undefined;
					if (options?.residencyId != undefined) residencyId = options.residencyId;
					// options/context expiresAt are the most specific overrides, except that a source-applied write
					// skips the context's: the apply loop shares one context (its first event, or the transaction
					// event) across the whole source transaction. A record @expiresAt field (resolved below, once
					// recordToStore is merged) overrides the table default in both directions; the table default is
					// the final fallback. -1 means no expiration.
					let expiresAt: number | undefined = options?.expiresAt ?? undefined;
					if (expiresAt === undefined) {
						const contextExpiresAt = context?.expiresAt;
						if (contextExpiresAt != undefined && !options?.isNotification) expiresAt = contextExpiresAt;
					}
					let auditExpiresAt: number | undefined;
					let additionalAuditRefs: Array<{ version: number; nodeId: number }> = []; // track additional audit refs to store
					let receivedIdentityRefs: Array<{ version: number; nodeId: number }> | undefined;
					// Bulk base-copy snapshot apply: store current-state directly with no audit/transaction-log entry
					// and no out-of-order resequencing/dedup (the source of the O(n) keyed-lookup spin in
					// harper-pro#480). Durability for these (WAL-off) rows comes from an explicit RocksDB flush that
					// gates the copy resume cursor on the receiver, not from an audit entry.
					// RocksDB-only: with the singular version/localTime, a copied row's stored version === its replay
					// sequence, so `version < copyStartTime` (the receiver's gate) reliably means "not re-delivered by
					// the post-copy replay". On LMDB, localTime is stored separately from version and audit=false would
					// drop it (breaking a later downstream full copy) and the replay cursor can diverge from version
					// (risking a missed dedup), so LMDB falls back to the normal audited apply. Replication targets
					// RocksDB anyway. (harper-pro#480)
					const isCopyApply = options?.isCopyApply === true && isRocksDB;
					// Ahead of the version comparison, which an LMDB merge's older stored version (#3388) can invert.
					// Only when no earlier write in this transaction staged a change: those writes share this identity,
					// and a re-delivery whose earlier put re-applies must re-apply its patches on the new body.
					if (!audit && !fullUpdate && !priorChange) {
						// A first attempt has staged nothing but unchanged publishes, whose list is the committed one
						const committedRefs = (
							retry ? identityBase(write, existingEntry, committedBy) : (priorStaged ?? existingEntry)
						)?.receivedIdentityRefs;
						if (committedRefs && auditRefIndex(committedRefs, receivedLogKey, writerNodeId) >= 0) {
							write.skipped = true;
							return writeCommit(false);
						}
					}

					// Whatever the head's residency: unlike a null stub, the boundary is a delete, and a write it precedes
					// would otherwise fold into a stub.
					if (precedesDeleteBoundary(txnTime, existingEntry, writerNodeId)) {
						write.skipped = true;
						return;
					}
					if (
						precedesExisting <= 0 &&
						!(isCopyApply && precedesExisting === 0 && fullUpdate && needsOwnerBody(id, existingEntry))
					) {
						if (isCopyApply) {
							// A base-copy snapshot row must never regress a newer-or-equal live write that landed
							// during the copy; those are re-delivered by the post-copy audit replay from copyStartTime.
							write.skipped = true;
							return;
						}
						// This block is to handle the case of saving an update where the transaction timestamp is older than the
						// existing timestamp, which means that we received updates out of order, and must resequence the application
						// of the updates to the record to ensure consistency across the cluster
						// TODO: can the previous version be older, but even more previous version be newer?
						let belowAuditFloor = false;
						let auditFloor: number | undefined;
						if (audit && precedesExisting < 0) {
							// A newer full write supersedes this one, which is where the walk below stops when the head's
							// entry is retained and this write is above the floor; otherwise that reconciliation decides.
							const headKey = fullWriteHeadKey(existingEntry.metadataFlags, existingEntry);
							if (headKey !== undefined) {
								// A delete supersedes every older write; a base-copied one has no audit entry for the walk to reach.
								if (existingEntry.value == null && !(existingEntry.metadataFlags & (INVALIDATED | REPLICA))) {
									write.skipped = true;
									return;
								}
								auditFloor = getAuditFloor(auditStore);
								if (Number.isFinite(auditFloor) && txnTime >= auditFloor && headKey >= auditFloor) {
									write.skipped = true;
									return;
								}
							}
						}
						if (
							replaying &&
							isRocksDB &&
							audit &&
							!replayFloorDecides(precedesExisting, txnTime, fullUpdate, existingRecord, recordUpdate) &&
							replayRowHolds(
								write,
								existingEntry,
								committedBy,
								appendedLogKey,
								writerNodeId,
								txnTime,
								fullUpdate && precedesExisting === 0
							)
						) {
							write.skipped = true;
							return;
						}
						let hasOwnPendingHead = false;
						let readsOwnStaging = false;
						let dedupVersionCouldBeRetained: (version: number) => boolean;
						if (audit) {
							let identityRecord: Partial<Entry> | undefined | typeof UNRESOLVED = UNRESOLVED;
							if (
								committedBy?.sourceApply &&
								isRocksDB &&
								!replaying &&
								precedesExisting === 0 &&
								receivedLogKey === txnTime &&
								!identityIsNotKey &&
								isHeadIdentity(
									(identityRecord = identityBase(write, existingEntry, committedBy)),
									txnTime,
									options?.nodeId
								) &&
								!(fullUpdate && needsOwnerBody(id, identityRecord as Partial<Entry>))
							) {
								write.skipped = true;
								return;
							}
							// A re-delivered out-of-order write (full-copy audit-replay re-delivers writes) must not have
							// its commutative ops re-folded. additionalAuditRefs is the record's own list of folded
							// out-of-order versions, read with read-your-writes consistency, so this skips the duplicate up
							// front — before the audit-log walk below, which can miss it: the walk stops at the depth cap, or
							// breaks early on a not-yet-visible audit entry, before reaching txnTime, and the keyed
							// transaction-log lookup it would otherwise use can lag a back-to-back re-delivery (that lag
							// silently double-applied the increment — #1137). This covers the re-delivery while the ref is
							// still on the record; a later in-order write rewrites the record and drops the ref (it survives
							// only as previousAdditionalAuditRefs on the audit log), so that case falls back to the
							// best-effort keyed lookup in the capped block below — see #1148. precedesExistingVersion(...)
							// === 0 is the identity tie: same version AND same node (the local node is id 0, so an undefined
							// options?.nodeId resolves to the same 0 the ref stored). Not after an earlier write of this
							// transaction to this key: every write in it shares one log key, so the ref that write left is
							// this one's identity too. A re-delivery still dedups, because its first write is skipped here
							// and stages nothing. Nor when a retry reads back its own prior staging, recognized by its head
							// ref being the key minted for this handle.
							let refBase: Partial<Entry> | undefined;
							if (!priorChange) {
								refBase =
									identityRecord === UNRESOLVED ? identityBase(write, existingEntry, committedBy) : identityRecord;
								const ownMintedKey = isRocksDB ? reservedLocalKey(transaction) : undefined;
								readsOwnStaging =
									stagedOwnAuditEntry &&
									ownMintedKey != null &&
									refBase?.additionalAuditRefs != null &&
									auditRefIndex(refBase.additionalAuditRefs, ownMintedKey, writerNodeId) >= 0;
							}
							const isSameOrigin = (ref: { nodeId?: number }) =>
								precedesExistingVersion(
									txnTime,
									{ version: txnTime, localTime: appendedLogKey, key: id, nodeId: ref.nodeId },
									options?.nodeId
								) === 0;
							if (
								!priorChange &&
								!readsOwnStaging &&
								(refBase?.additionalAuditRefs?.some((ref) => ref.version === appendedLogKey && isSameOrigin(ref)) ||
									(identityIsNotKey &&
										refBase?.receivedIdentityRefs?.some((ref) => ref.version === receivedLogKey && isSameOrigin(ref))))
							) {
								write.skipped = true;
								return; // out-of-order write already folded into this record
							}
							if (!priorChange && isRocksDB && !replaying && refBase !== existingEntry) {
								const precedesCommitted = refBase ? precedesExistingVersion(txnTime, refBase, writerNodeId) : 1;
								if (precedesCommitted <= 0) {
									// A same-transaction publish or relocate restamped existingEntry; restore the committed head.
									existingEntry = {
										...existingEntry,
										version: refBase.version,
										nodeId: refBase.nodeId,
										additionalAuditRefs: refBase.additionalAuditRefs,
										receivedIdentityRefs: refBase.receivedIdentityRefs,
									};
									precedesExisting = precedesCommitted;
								} else if (
									precedesExisting === 0 &&
									(existingEntry.nodeId ?? 0) === writerNodeId &&
									transaction.hasStagedLog
								) {
									hasOwnPendingHead = true;
								}
							} else if (readsOwnStaging && precedesExisting === 0 && transaction.hasStagedLog) {
								hasOwnPendingHead = true;
							}
							// The keyed dedup lookups in this block (the up-front check below, and the depth-cap /
							// fully-superseded `isReDeliveredDuplicate` checks later) read the per-node transaction log
							// by version. That log has time-based retention — auditRetention purges whole log files — so a
							// lookup for a version older than the log's oldest retained entry has (essentially always)
							// been purged. On RocksDB an exactStart miss scans the whole log to end-of-log (~17ms each in
							// the field, all 100% misses while applying aged hdb_analytics during a system-DB copy,
							// pegging the worker at ~100% CPU — harper-pro#480). Both of these lookups are already
							// documented as best-effort-may-miss: a miss at the up-front check falls through to the walk
							// (the additionalAuditRefs read-your-writes check above is the real duplicate guard, #1137),
							// and the depth-cap check notes the lookup "can intermittently miss under load" with the
							// authoritative full-copy record restoring exact convergence (#1148). This guard turns that
							// tolerated miss into a deliberate skip for pre-retention versions — staying within the
							// existing contract. The first appended entry does not bound the log: a late-relayed entry appends below
							// it, so where the walk cannot reach this write's own entry, `isReDeliveredDuplicate` looks it up
							// anyway above the audit floor (resources/audit-retention.md).
							// Resolve the oldest retained entry once, for the same log the dedup reads.
							let oldestRetainedAuditTime: number | undefined;
							let oldestRetainedAuditTimeResolved = false;
							dedupVersionCouldBeRetained = (version: number): boolean => {
								if (!isRocksDB) return true; // LMDB keeps its exact, unbounded lookup (keyed by local audit time)
								// an unnamed origin's entries sit in `local` under minted keys, never at its received key
								if (
									options?.nodeId != null &&
									auditStore.isLocalOrigin(options.nodeId) &&
									options.nodeId !== (thisNodeId ??= getThisNodeId(auditStore))
								)
									return false;
								if (!oldestRetainedAuditTimeResolved) {
									oldestRetainedAuditTimeResolved = true;
									// Mirror replicationConnection's retention check and the cleanup key basis (`txnLogKey`).
									// Fall back to the nominal time-based purge floor when the log is empty/unavailable.
									for (const entry of auditStore.getRange({ start: 1, log: options?.nodeId })) {
										oldestRetainedAuditTime = entry.txnLogKey;
										break;
									}
									oldestRetainedAuditTime ??= Date.now() - auditRetention;
								}
								return version >= oldestRetainedAuditTime!;
							};
							// Up-front keyed dedup (RocksDB): a re-delivered out-of-order write whose exact
							// (version, nodeId) is already in the audit log is a duplicate that was already applied — skip
							// it here instead of paying the O(depth) resequencing walk below only to discard it in the
							// depth-cap block. This is the same keyed lookup that block performs, hoisted ahead of the walk.
							// It is what catches transitive/proxied re-deliveries: they arrive buried below the record head
							// (so replication's head-tie fast-skip can't see them) yet are exact duplicates. Keyed by nodeId,
							// so it is correct across multiple source nodes. The lookup key is what a re-delivery carries: for a
							// replication apply, the origin's log key, not its version, since only the key addresses the entry
							// (harper#2412).
							// RocksDB-only: LMDB audit entries are keyed by local audit time, so this lookup doesn't apply
							// there (LMDB keeps the exact unbounded walk). A miss (the keyed lookup can lag a back-to-back re-delivery — #1137)
							// simply falls through to the walk, so this never changes correctness; the additionalAuditRefs
							// check above remains the read-your-writes guard. Not when `mayReadOwnOrphan`: a recommit of the
							// same transaction survived skipping its own orphan only because the old write batch still carried
							// the put; a fresh-transaction replay would drop it.
							// For a write whose identity is not its key this finds an entry keyed at its explicit value: one
							// written before every local key was minted, or one whose minted key equals it. A hit still needs
							// both stored clocks to match. Committed entries only, here and in `isReDeliveredDuplicate`: another
							// delivery's entry whose transaction has not committed is no proof the write applied.
							if (isRocksDB && !replaying && !mayReadOwnOrphan && dedupVersionCouldBeRetained(receivedLogKey)) {
								const priorAudit = auditStore.get(receivedLogKey, tableId, id, options?.nodeId);
								if (
									priorAudit &&
									priorAudit.txnLogKey === receivedLogKey &&
									priorAudit.version === (options?.version ?? txnTime) &&
									precedesExistingVersion(
										txnTime,
										{ version: txnTime, localTime: txnLogKey, key: id, nodeId: priorAudit.nodeId },
										options?.nodeId
									) === 0
								) {
									write.skipped = true;
									return; // duplicate already applied; avoid the resequencing walk
								}
							}
							// The walk terminates at this write only by reaching an audit entry whose log key is at or below
							// txnTime (the loop condition below), so below the floor it cannot: it runs the whole retained
							// chain to an outcome the floor already determines (harper#2642). txnTime is the coordinate
							// because it is the one that loop compares; txnLogKey addresses this write's own entry, a
							// different question that dedupVersionCouldBeRetained already answers. An unknown floor is
							// Infinity, which fails closed for a cursor check but has to fail OPEN here — walk rather than
							// discard. RocksDB only: LMDB keeps its exact, unbounded reconciliation.
							if (isRocksDB && precedesExisting < 0) {
								auditFloor ??= getAuditFloor(auditStore);
								belowAuditFloor = Number.isFinite(auditFloor) && txnTime < auditFloor;
							}
						}
						// A relocate, or a publish with nothing pending before it, saves when it is added and restamps the head, before or
						// after this deferred write, so a tie it made says nothing about this write: order it against the
						// committed head. LMDB commits pass no committedBy, so it keeps the predecessor exception below.
						if (isRocksDB && !audit && precedesExisting === 0)
							precedesExisting = precedesExistingVersion(
								txnTime,
								identityBase(write, existingEntry, committedBy),
								options?.nodeId
							);
						if (audit && !belowAuditFloor) {
							// incremental CRDT updates are only available with audit logging on
							const initialAuditHead: { txnLogKey: number; nodeId: number; entry?: any } = isRocksDB
								? hasOwnPendingHead
									? { txnLogKey: appendedLogKey, nodeId: existingEntry.nodeId }
									: resolveAuditHead(id, existingEntry.version, existingEntry.nodeId, existingEntry.additionalAuditRefs)
								: { txnLogKey: existingEntry.localTime, nodeId: existingEntry.nodeId };
							let localTime = initialAuditHead.txnLogKey;
							let resolvedEntry = initialAuditHead.entry;
							let auditedVersion = existingEntry.version;
							logger.debug?.(
								'Applying CRDT update to record with id: ',
								id,
								'txn time',
								new Date(txnTime),
								'applying later update from:',
								new Date(auditedVersion),
								'local recorded time',
								new Date(localTime)
							);

							// Normalized here and not at the lookup, because the two sources of an undefined nodeId do not
							// mean the same thing: a record's own nodeId is resolved by the same expression as the id its
							// audit entry is logged under, which applies `?? 0` (RecordEncoder), so absent means log 0;
							// `previousNodeId` is never encoded, so absent there means the log is unknown and only the
							// aggregate lookup can resolve a cross-origin predecessor.
							let nodeId = initialAuditHead.nodeId ?? 0;
							const headNodeId = nodeId;
							const headLogKey = localTime;
							let succeedingUpdates = []; // record the "future" updates, as we need to apply the updates in reverse order
							const auditRefsToVisit: Array<{ localTime: number; nodeId: number }> = [];
							if (existingEntry.additionalAuditRefs) {
								for (const ref of existingEntry.additionalAuditRefs) {
									if (isBranchRef(ref, initialAuditHead))
										auditRefsToVisit.push({ localTime: ref.version, nodeId: ref.nodeId });
								}
							}

							// Out-of-order merges retain every existing branch head; per-origin log keys are not globally ordered.
							if (existingEntry.additionalAuditRefs) {
								for (const ref of existingEntry.additionalAuditRefs) {
									additionalAuditRefs.push(ref);
								}
							}
							receivedIdentityRefs = existingEntry.receivedIdentityRefs?.slice();
							let addedAuditRef = false;
							let nextRef: { localTime: number; nodeId: number };
							const visitedAuditRefs = new Set<string>();
							const resolvedAuditRefs = isRocksDB ? new Set<string>() : undefined;
							const visitedAuditLogKeys = isRocksDB ? new Set<number>() : undefined;
							let isAdditionalAuditRef = false;
							let previousHeadOf: any;
							let previousHead: { txnLogKey: number; nodeId: number; entry?: any };
							const resolvePreviousHead = (auditRecord) => {
								if (previousHeadOf !== auditRecord) {
									const previousRefs = auditRecord.previousAdditionalAuditRefs;
									previousHeadOf = auditRecord;
									previousHead =
										isRocksDB && previousRefs?.length
											? resolveAuditHead(id, auditRecord.previousVersion, auditRecord.previousNodeId, previousRefs)
											: { txnLogKey: auditRecord.previousVersion, nodeId: auditRecord.previousNodeId };
								}
								return previousHead;
							};
							let auditHistoryMissing =
								fullUpdate && auditRefsToVisit.some((ref) => !Number.isFinite(ref.localTime) || ref.localTime < 0);
							const queuePreviousAuditRefs = (auditRecord) => {
								const previousRefs = auditRecord.previousAdditionalAuditRefs;
								if (previousRefs) {
									const head = resolvePreviousHead(auditRecord);
									for (const ref of previousRefs) {
										if (fullUpdate && (!Number.isFinite(ref.version) || ref.version < 0)) auditHistoryMissing = true;
										if (!isBranchRef(ref, head)) continue;
										auditRefsToVisit.push({ localTime: ref.version, nodeId: ref.nodeId });
										logger.debug?.('Adding audit ref from audit record to visit queue', {
											version: ref.version,
											nodeId: ref.nodeId,
										});
									}
								}
							};
							const advanceToPreviousAudit = (auditRecord) => {
								const head = resolvePreviousHead(auditRecord);
								localTime = head.txnLogKey;
								nodeId = head.nodeId;
								resolvedEntry = head.entry;
								if (fullUpdate && localTime != null && (!Number.isFinite(localTime) || localTime < 0))
									auditHistoryMissing = true;
							};
							let walkSteps = 0;
							let probeSteps = 0;
							let auditWalkCapped = false;
							let cappedProbeDepth: number | undefined;
							// Early-out residual: as we walk the chain newest-first, fold each succeeding patch into a
							// throwaway copy of this write purely to detect when every field has been overwritten by
							// newer writes. When it empties — and there is no alternate audit branch — the write is
							// fully superseded and the rest of the O(depth) walk can be skipped; this is equivalent to
							// walking to the end and taking the `writeCommit(false)` escape after the fold below
							// (#1114/#1316). It is NOT used as the applied value: the sorted fold still computes that for
							// the non-empty (legit merge) case, so merge correctness is unchanged.
							let earlyOutResidual: any;
							let fullySuperseded = false;
							// A re-delivered write whose exact (version, nodeId) is already in the audit log was already
							// applied; drop it rather than re-applying it (double-applying commutative ops) or writing a
							// duplicate audit-only record.
							// Never a duplicate for a write that may read its own orphan (see the up-front keyed dedup above).
							const isReDeliveredDuplicate = () => {
								if (replaying || mayReadOwnOrphan) return false;
								if (!dedupVersionCouldBeRetained(receivedLogKey)) {
									if (
										options?.nodeId != null &&
										auditStore.isLocalOrigin(options.nodeId) &&
										options.nodeId !== (thisNodeId ??= getThisNodeId(auditStore))
									)
										return false;
									auditFloor ??= getAuditFloor(auditStore);
									if (!(receivedLogKey >= auditFloor)) return false; // pre-retention log key — skip the end-of-log scan (best-effort; see above)
								}
								const duplicate = auditStore.get(receivedLogKey, tableId, id, options?.nodeId);
								return (
									duplicate &&
									duplicate.txnLogKey === receivedLogKey &&
									duplicate.version === (options?.version ?? txnTime) &&
									precedesExistingVersion(
										txnTime,
										{ version: txnTime, localTime: txnLogKey, key: id, nodeId: duplicate.nodeId },
										options?.nodeId
									) === 0
								);
							};
							do {
								while (localTime > txnTime || (auditedVersion >= txnTime && localTime > 0)) {
									const auditIdentity = `${nodeId ?? (isRocksDB ? 'unknown' : 0)}:${localTime}`;
									if (visitedAuditRefs.has(auditIdentity) || resolvedAuditRefs?.has(auditIdentity)) break;
									visitedAuditRefs.add(auditIdentity);
									// An earlier same-key write in this transaction is not in the committed log yet; an uncommitted read
									// on retry would see this handle's own unresolved batch from the failed attempt.
									const ownPendingEntry =
										localTime === appendedLogKey &&
										((hasOwnPendingHead && !isAdditionalAuditRef) ||
											((priorStaged || readsOwnStaging) &&
												isRocksDB &&
												!replaying &&
												transaction.hasStagedLog &&
												(nodeId ?? 0) === writerNodeId));
									if (ownPendingEntry) break;
									const revisitedLogKey = visitedAuditLogKeys?.has(localTime);
									visitedAuditLogKeys?.add(localTime);
									let probedAuditRef = false;
									if (revisitedLogKey && nodeId == null) {
										probedAuditRef = true;
										if (resolvedEntry?.txnLogKey !== localTime) resolvedEntry = undefined;
										if (fullUpdate && !resolvedEntry) {
											if (probeSteps >= MAX_OUT_OF_ORDER_AUDIT_DEPTH) {
												auditHistoryMissing = true;
												cappedProbeDepth = probeSteps;
											} else
												for (const entry of auditStore.getRange({
													start: localTime,
													exactStart: true,
													onlyStartKey: true,
													readUncommitted: true,
												})) {
													if (entry.txnLogKey !== localTime) break;
													if (++probeSteps > MAX_OUT_OF_ORDER_AUDIT_DEPTH) {
														auditHistoryMissing = true;
														cappedProbeDepth = probeSteps;
														break;
													}
													if (!entry.type || !Number.isFinite(entry.version)) auditHistoryMissing = true;
													if (entry.tableId === tableId) {
														const entryId = entry.recordId;
														if (entryId === undefined) auditHistoryMissing = true;
														if (entryId === id) {
															resolvedEntry = entry;
															break;
														}
													}
												}
										} else {
											resolvedEntry ??= auditStore.get(localTime, tableId, id, nodeId, true);
										}
										if (
											resolvedEntry &&
											resolvedAuditRefs?.has(`${resolvedEntry.nodeId ?? 0}:${resolvedEntry.txnLogKey ?? localTime}`)
										)
											break;
									}
									// Bound the walk only for RocksDB, where the OOM was observed (issue #1114): each step
									// is a transaction-log range scan + msgpackr decode, and the per-node logs can be huge.
									// LMDB audit entries are keyed by local audit time (not version), so the duplicate
									// shortcut below would not apply — keep its exact, unbounded reconciliation.
									if (isRocksDB && !fullUpdate && ++walkSteps > MAX_OUT_OF_ORDER_AUDIT_DEPTH) {
										auditWalkCapped = true;
										break;
									}
									let auditRecord;
									let extraFrameEntries: any[] | undefined;
									if (isRocksDB && fullUpdate) {
										let frameComplete = false;
										// A keyed lookup hides unreadable siblings before its first match, and a message or older
										// version can precede newer mutations in the same frame. Read past the committed watermark.
										if (!probedAuditRef || resolvedEntry) {
											for (const entry of auditStore.getRange({
												start: localTime,
												exactStart: true,
												onlyStartKey: true,
												log: nodeId,
												readUncommitted: true,
											})) {
												if (entry.txnLogKey !== localTime) break;
												if (++walkSteps > MAX_OUT_OF_ORDER_AUDIT_DEPTH) {
													auditWalkCapped = true;
													break;
												}
												if (!entry.type || !Number.isFinite(entry.version)) auditHistoryMissing = true;
												if (entry.tableId === tableId) {
													const entryId = entry.recordId;
													if (entryId === undefined) auditHistoryMissing = true;
													if (entryId === id) {
														if (!auditRecord) auditRecord = entry;
														else (extraFrameEntries ??= []).push(entry);
													}
												}
												if (auditRecord && entry.endTxn) {
													frameComplete = true;
													break;
												}
											}
										}
										if (auditWalkCapped && !auditRecord) break;
										if (auditRecord && !frameComplete) auditHistoryMissing = true;
									} else {
										auditRecord =
											probedAuditRef || resolvedEntry?.txnLogKey === localTime
												? resolvedEntry
												: auditStore.get(localTime, tableId, id, nodeId, true);
									}
									resolvedEntry = undefined;
									if (!auditRecord) {
										auditHistoryMissing = true;
										break;
									}
									if (resolvedAuditRefs) {
										const resolvedAuditIdentity = `${auditRecord.nodeId ?? 0}:${auditRecord.txnLogKey ?? localTime}`;
										if (resolvedAuditRefs.has(resolvedAuditIdentity)) break;
										resolvedAuditRefs.add(resolvedAuditIdentity);
									}
									isAdditionalAuditRef = false;
									if (!auditRecord.type || !Number.isFinite(auditRecord.version)) auditHistoryMissing = true;
									queuePreviousAuditRefs(auditRecord);
									if (
										isRocksDB &&
										!replaying &&
										!mayReadOwnOrphan &&
										localTime === appendedLogKey &&
										precedesExistingVersion(
											txnTime,
											{ version: txnTime, localTime: appendedLogKey, key: id, nodeId: auditRecord.nodeId },
											options?.nodeId
										) === 0
									) {
										write.skipped = true;
										return;
									}
									if (auditRecord.type === 'message' && auditRecord.version < txnTime && !extraFrameEntries) {
										advanceToPreviousAudit(auditRecord);
										continue;
									}
									auditedVersion = auditRecord.version;
									let hasNewerEntryInFrame = false;
									if (auditedVersion >= txnTime) {
										let precedesAudited = -1;
										if (auditedVersion === txnTime) {
											precedesAudited = precedesExistingVersion(
												txnTime,
												{ version: auditedVersion, localTime: localTime, key: id, nodeId: auditRecord.nodeId },
												options?.nodeId
											);
											if (precedesAudited === 0) {
												if (isRocksDB && localTime !== appendedLogKey && !identityIsNotKey) {
													// Same origin and record version, but a distinct write. Its per-origin log key
													// orders the otherwise non-unique record clock without comparing keys across origins.
													// Only for a write whose identity is its key. A write that carries a caller's value or
													// an unmapped origin's key is filed in `local` under a minted key, so it never takes
													// this branch: its equal version is a re-delivery.
													precedesAudited = appendedLogKey > localTime ? 1 : -1;
												} else if (replaying || mayReadOwnOrphan) {
													// The log entry being replayed (or staged by this write's failed attempt) is
													// the write itself, not proof that its primary-store mutation committed.
													precedesAudited = 1;
												} else {
													logger.debug?.(
														'The transaction time and log key match the existing write, treating as duplicate',
														id
													);
													write.skipped = true;
													return;
												}
												if (precedesExisting === 0 && (nodeId ?? 0) === headNodeId && localTime === headLogKey)
													precedesExisting = precedesAudited;
											}
										}
										if (precedesAudited < 0) {
											hasNewerEntryInFrame = true;
											if (auditRecord.type === 'patch') {
												logger.debug?.('out of order patch will be applied', id, auditRecord);
												// Retaining audit records pins log buffers and decoders on deep chains (#1114).
												// Keep only ordering metadata and the materialized patch value.
												const newerPatch = auditRecord.getValue(primaryStore);
												if (newerPatch == null) auditHistoryMissing = true;
												succeedingUpdates.push({
													version: auditedVersion,
													nodeId: auditRecord.nodeId ?? 0,
													logKey: auditRecord.txnLogKey ?? localTime,
													value: newerPatch,
												});
												auditRecordToStore = recordUpdate; // use the original update for the audit record
												// rebuildUpdateBefore only ever DROPS plain fields the newer patch overwrites and
												// KEEPS commutative ops — so whether the residual
												// empties is order-independent, and a commutative op never triggers the early-out.
												// Supersession is monotonic, so once empty stop folding (an unscanned branch may still
												// be deferring the early-out below). RocksDB only — see the early-out below. Guard on
												// newerPatch: a corrupt/undecodable audit value can be undefined, and folding it would
												// throw in rebuildUpdateBefore's `in` check; it supersedes nothing, so skip it (the
												// pre-existing fold below already tolerates this case by returning earlier).
												if (isRocksDB && !fullUpdate && !fullySuperseded && newerPatch) {
													earlyOutResidual = rebuildUpdateBefore(earlyOutResidual ?? recordUpdate, newerPatch);
													if (!earlyOutResidual) fullySuperseded = true;
												}
											} else if (
												auditRecord.type === 'put' ||
												auditRecord.type === 'delete' ||
												(fullUpdate && auditRecord.type === 'invalidate')
											) {
												// There is newer full record update, so this incremental update is completely superseded.
												// An older patch is not superseded by an invalidation: it folds into the stub's indexed fields.
												write.skipped = true;
												return;
											}
										}
									}
									if (extraFrameEntries) {
										for (const entry of extraFrameEntries) {
											if (entry.version > auditedVersion) auditedVersion = entry.version;
											if (entry.version < txnTime) continue;
											let precedes =
												entry.version > txnTime
													? -1
													: precedesExistingVersion(
															txnTime,
															{ version: entry.version, localTime, key: id, nodeId: entry.nodeId },
															options?.nodeId
														);
											if (precedes === 0) {
												if (localTime !== appendedLogKey && !identityIsNotKey) {
													precedes = appendedLogKey > localTime ? 1 : -1;
												} else if (replaying || mayReadOwnOrphan) {
													precedes = 1;
												} else {
													write.skipped = true;
													return;
												}
											}
											if (precedes < 0) {
												hasNewerEntryInFrame = true;
												if (
													entry.type === 'put' ||
													entry.type === 'delete' ||
													(fullUpdate && entry.type === 'invalidate')
												) {
													write.skipped = true;
													return;
												}
												if (entry.type === 'patch') {
													const newerPatch = entry.getValue(primaryStore);
													if (newerPatch == null) auditHistoryMissing = true;
													succeedingUpdates.push({
														version: entry.version,
														nodeId: entry.nodeId ?? 0,
														logKey: entry.txnLogKey ?? localTime,
														value: newerPatch,
													});
													auditRecordToStore = recordUpdate;
												}
											}
										}
									}
									if (auditedVersion >= txnTime && !hasNewerEntryInFrame) {
										if (auditWalkCapped) break;
										// if the existing version is older, we can skip this update
										advanceToPreviousAudit(auditRecord);
										continue;
									}
									if (!addedAuditRef && isRocksDB) {
										addedAuditRef = true;
										// Add a reference to this older audit record if we had out-of-order writes. The stored
										// value is a LOG key, not a record version: every consumer follows it straight into
										// `auditStore.get` (see the `auditRefsToVisit` mapping above and below), and on an
										// applied write those two clocks differ. An earlier write of this transaction to this key
										// may already have carried it over.
										if (auditRefIndex(additionalAuditRefs, appendedLogKey, writerNodeId) < 0)
											additionalAuditRefs.push({ version: appendedLogKey, nodeId: writerNodeId });
										logger.debug?.('Adding additional audit ref for out-of-order write', {
											txnLogKey: appendedLogKey,
											nodeId: options?.nodeId,
										});
									}
									if (auditWalkCapped) break;
									// Every field of this write is overwritten by newer writes, and there is no alternate
									// audit branch left to scan, so it is fully superseded — the same outcome as walking to
									// the end and taking the `writeCommit(false)` escape below, reached without paying the rest
									// of the deep walk (#1114/#1316). additionalAuditRefs is already final here (the out-of-order
									// ref is pushed once, above), so the audit record written is identical. RocksDB only: LMDB has
									// no up-front keyed dedup, so it must keep walking until inline duplicate detection reaches the
									// matching entry. A re-delivered duplicate is dropped via the keyed lookup (as the depth-cap
									// block does) rather than written as a duplicate audit-only record; a genuine first delivery
									// writes the audit record. (A newer full put/delete on this single chain is caught above before
									// the residual could empty, so it cannot be reached here.)
									if (isRocksDB && fullySuperseded && auditRefsToVisit.length === 0) {
										if (isReDeliveredDuplicate()) {
											write.skipped = true;
											return; // re-delivered duplicate already applied
										}
										return writeCommit(false);
									}

									advanceToPreviousAudit(auditRecord);
								}
								// Check if we need to scan additional audit refs from this record
								if (auditWalkCapped) break;
								nextRef = auditRefsToVisit.shift();
								if (nextRef) {
									isAdditionalAuditRef = true;
									// A ref is a log key, not a version: the branch's version is unknown until its head is read,
									// and a minted key sits below an explicit version it stores.
									localTime = nextRef.localTime;
									auditedVersion = Infinity;
									nodeId = nextRef.nodeId;
									resolvedEntry = undefined;
									logger.debug?.('Following additional audit ref to continue scanning', { localTime, nodeId });
								}
							} while (nextRef);
							if (auditHistoryMissing && isRocksDB && isReDeliveredDuplicate()) {
								write.skipped = true;
								return;
							}
							if (!localTime && !auditWalkCapped) {
								// if we reached the end of the audit trail, we can just apply the update
								logger.debug?.(
									'No further audit history, applying incremental updates based on available history',
									id,
									'existing version preserved',
									existingEntry
								);
							}
							if (fullUpdate && !isRocksDB && !auditWalkCapped && !auditHistoryMissing) {
								const frameUpdates = [];
								const collectedKeys = new Set<number>();
								for (const update of succeedingUpdates) {
									if (collectedKeys.has(update.logKey)) continue;
									let foundRecord = false;
									let frameSteps = 0;
									// LMDB sibling writes can share a version without linking to each other.
									for (const entry of auditStore.getRange({ start: update.logKey, reverse: true })) {
										if (!entry.type || !Number.isFinite(entry.version)) auditHistoryMissing = true;
										if (entry.version !== update.version) break;
										if (++frameSteps > MAX_OUT_OF_ORDER_AUDIT_DEPTH) {
											auditHistoryMissing = true;
											break;
										}
										const matchesTable = entry.tableId === tableId;
										const entryId = matchesTable ? entry.recordId : undefined;
										// Control entries use null; an undecodable ID is undefined.
										if (matchesTable && entryId === undefined) auditHistoryMissing = true;
										if (matchesTable && entryId === id) {
											foundRecord = true;
											if (collectedKeys.has(entry.txnLogKey)) continue;
											collectedKeys.add(entry.txnLogKey);
											const precedes = precedesExistingVersion(txnTime, entry, writerNodeId);
											if (precedes < 0 || (precedes === 0 && !identityIsNotKey && entry.txnLogKey > appendedLogKey)) {
												if (
													entry.type === 'put' ||
													entry.type === 'delete' ||
													(fullUpdate && entry.type === 'invalidate')
												) {
													write.skipped = true;
													return;
												}
												if (entry.type === 'patch') {
													const value = entry.getValue(primaryStore);
													if (value == null) auditHistoryMissing = true;
													auditRecordToStore = recordUpdate;
													frameUpdates.push({
														version: entry.version,
														nodeId: entry.nodeId ?? 0,
														logKey: entry.txnLogKey,
														value,
													});
												}
											}
										}
									}
									if (!foundRecord) auditHistoryMissing = true;
									if (auditHistoryMissing) break;
								}
								if (!auditHistoryMissing) succeedingUpdates = frameUpdates;
							}
							if (auditWalkCapped || cappedProbeDepth !== undefined) {
								// Unresolved history can hide an applied receipt; check again before replaying its operations.
								// A subsequent full copy restores history beyond these reconciliation limits.
								logger.warn?.(
									auditWalkCapped
										? 'Out-of-order audit reconciliation exceeded depth cap; reconciling against collected updates only'
										: 'Out-of-order audit identity probe reached its limit; reconciling available history only',
									{
										table: tableName,
										id,
										depth: auditWalkCapped ? walkSteps : undefined,
										probeDepth: cappedProbeDepth,
										fullUpdate,
									}
								);
								if (isReDeliveredDuplicate()) {
									write.skipped = true;
									return; // duplicate write already applied
								}
							}
							// Fold the retained succeeding updates (the full chain, or — when capped — the most recent
							// window) onto this older write so newer fields win; for a capped walk this layers in only
							// what we collected before the cap.
							// Replacing with incomplete history would erase newer writes we could not collect.
							if (auditWalkCapped || auditHistoryMissing) applyAsReplacement = false;
							succeedingUpdates.sort((a, b) => {
								const versionOrder = a.version - b.version;
								if (versionOrder || !applyAsReplacement) return versionOrder;
								if (a.nodeId === b.nodeId) return a.logKey - b.logKey;
								return precedesExistingVersion(a.version, b, a.nodeId);
							});
							for (const { version: patchVersion, value: newerUpdate } of succeedingUpdates) {
								logger.debug?.('Rebuilding update with future patch:', new Date(patchVersion), newerUpdate);
								incrementalUpdateToApply = applyAsReplacement
									? updateAndFreeze(incrementalUpdateToApply ?? recordUpdate, newerUpdate)
									: rebuildUpdateBefore(incrementalUpdateToApply ?? recordUpdate, newerUpdate, fullUpdate);
								if (!incrementalUpdateToApply) return writeCommit(false); // if all changes are overwritten, nothing left to do
							}
							if (
								fullUpdate &&
								!incrementalUpdateToApply &&
								precedesExisting < 0 &&
								(!applyAsReplacement || Boolean(existingEntry.metadataFlags & INVALIDATED))
							) {
								// Out-of-order full update whose audit walk could not verify replacement (or whose head is
								// invalidated) and found no succeeding patches: the existing record is strictly newer
								// (precedesExisting < 0), so this older full update is superseded. Falling through with
								// incomplete history would merge stale fields onto the newer record; when replacement is
								// verified and the head is only newer because of a message, falling through replaces the
								// record at the head's version. Bare return (no writeCommit) matches the superseded-by-newer-put
								// branch above so no audit record is written referencing this losing update's pre-saved blobs.
								// Gated on precedesExisting < 0 (not <= 0) so a same-transaction put-after-delete —
								// which arrives as a tie (precedesExisting === 0) with no committed audit yet —
								// still falls through and applies. (harperdb/harper#1170)
								write.skipped = true;
								return;
							}
						} else if (belowAuditFloor) {
							// The walk cannot reach this write, so it may contribute only what is order-independent: its
							// commutative ops. Whether a plain field survives depends on what newer writes did to that key,
							// which is what the purged history no longer answers, so applying one would resurrect state a
							// newer put may have erased. Everything else loses to the strictly newer head: a full update, a
							// head carrying no record (a delete or a residency-omitted record, which an op must not
							// resurrect), and an op-less patch. Bare return, no writeCommit, so no audit record references
							// the losing update's pre-saved blobs.
							incrementalUpdateToApply = fullUpdate || existingRecord == null ? null : commutativeOpsOf(recordUpdate);
							if (!incrementalUpdateToApply) {
								write.skipped = true;
								return;
							}
							// The surviving head's addressable log-key pointer lives in these, wherever the record and log
							// clocks differ.
							if (existingEntry.additionalAuditRefs) {
								for (const ref of existingEntry.additionalAuditRefs) {
									additionalAuditRefs.push(ref);
								}
							}
							receivedIdentityRefs = existingEntry.receivedIdentityRefs?.slice();
							// Once the walk no longer runs, this ref is what the read-your-writes check above matches a
							// re-delivery of these ops on. Best-effort, like every other guard here: the encoder bounds
							// the persisted list, so an identity can age out of it (harper#1148's full-copy convergence
							// is the backstop).
							if (auditRefIndex(additionalAuditRefs, appendedLogKey, writerNodeId) < 0)
								additionalAuditRefs.push({ version: appendedLogKey, nodeId: writerNodeId });
						} else if (precedesExisting > 0 || (!isRocksDB && precedesExisting === 0 && followsAppliedWrite(write))) {
							// Newer than the committed head, or on LMDB tied after an unskipped earlier write: applies in order.
						} else if (fullUpdate) {
							// if no audit, we can't accurately do incremental updates, so we just assume the last update
							// was the same type. Assuming a full update this record update loses and there are no changes —
							// without audit no record references the pre-saved blobs, so they have to be cleaned up.
							write.skipped = true;
							return writeCommit(false);
						} else {
							// no audit, assume updates are overwritten except CRDT operations or properties that didn't exist.
							// A tie with the head is a re-delivery, and an older write must not give a deleted or publish-only
							// head a record.
							if (precedesExisting === 0 || existingRecord == null) {
								write.skipped = true;
								return writeCommit(false);
							}
							incrementalUpdateToApply = remainingAgainstRecord(recordUpdate, existingRecord);
							logger.debug?.('Rebuilding update without audit:', incrementalUpdateToApply);
							if (!incrementalUpdateToApply) {
								write.skipped = true;
								return writeCommit(false);
							}
							// fields dropped from the update leave their pre-saved blobs unreferenced; the commit's
							// superseded cleanup keeps any the merged record retained
							if (incrementalUpdateToApply !== recordUpdate) write.superseded = true;
							if (existingEntry.additionalAuditRefs) additionalAuditRefs.push(...existingEntry.additionalAuditRefs);
						}
						logger.trace?.('Rebuilt record to save:', incrementalUpdateToApply, ' is full update:', fullUpdate);
						lacksSourceValue =
							!fullUpdate &&
							hasSourceGet &&
							incrementalUpdateToApply &&
							keepsOtherValue(recordUpdate, incrementalUpdateToApply, existingRecord);
					}
					if (!audit) {
						receivedIdentityRefs = (priorStaged ?? existingEntry)?.receivedIdentityRefs;
						if (applyAsReplacement) {
							const receiptIndex = receivedIdentityRefs
								? auditRefIndex(receivedIdentityRefs, receivedLogKey, writerNodeId)
								: -1;
							receivedIdentityRefs = receiptIndex >= 0 ? [receivedIdentityRefs[receiptIndex]] : undefined;
						} else if (
							hasCommutativeOp(incrementalUpdateToApply ?? recordUpdate) &&
							!(receivedIdentityRefs && auditRefIndex(receivedIdentityRefs, receivedLogKey, writerNodeId) >= 0)
						)
							receivedIdentityRefs = [
								...(receivedIdentityRefs ?? []),
								{ version: receivedLogKey, nodeId: writerNodeId },
							];
					}
					let recordToStore: any;
					if (applyAsReplacement) recordToStore = incrementalUpdateToApply ?? recordUpdate;
					else {
						if ((this.constructor as any).loadAsInstance === false)
							recordToStore = updateAndFreeze(existingRecord, incrementalUpdateToApply ?? recordUpdate);
						else {
							this.#record = existingRecord;
							// collapseChanges already took this instance's own properties into the patch; merging them again
							// would overwrite a newer base's values for the ones it left out as unchanged
							recordToStore = updateAndFreeze(this, incrementalUpdateToApply ?? recordUpdate, !tracksInstance);
						}
					}
					// A patch that merges onto no record may lack both fields (a retry is not re-logged); fill them identically on every node
					if (!fullUpdate && existingRecord == null && recordToStore)
						recordToStore = completeCreatedRecord(recordToStore, id, options?.version ?? txnTime);
					// on the record this commit is based on, so a concurrent write cannot move a row past the rule
					rowWriteCheck?.(existingRecord, recordToStore);
					this.#record = recordToStore;
					if (recordToStore && recordToStore.getRecord)
						throw new Error('Can not assign a record to a record, check for circular references');
					// A patch onto an incomplete base must stay invalidated; any residency list still names
					// the nodes holding the complete record.
					const baseEntry = priorStaged ?? existingEntry;
					const flaggedStub = Boolean(
						baseEntry?.metadataFlags & (residencyPolicy ? INVALIDATED : INVALIDATED | REPLICA)
					);
					// A delta the origin holds, onto a base a read would send to the source, is not a record this
					// cache can serve. Residency reads an invalidated entry from its residents, so it is left out.
					const unservedCacheBase =
						!fullUpdate &&
						!flaggedStub &&
						hasSourceGet &&
						!residencyPolicy &&
						!baseEntry?.residencyId &&
						originHoldsDelta &&
						((context as any)?.noCache || write.baseFromSource || !isServableToWaiter(baseEntry));
					const patchesStub =
						!fullUpdate &&
						(residencyPolicy || !TableResource.getResidencyById) &&
						(flaggedStub || unservedCacheBase) &&
						!(
							residencyPolicy &&
							writtenHere &&
							(priorStagedOp?.completeResidencyRecord ||
								(existingRecord === loadedEntry?.value && !(loadedEntry?.metadataFlags & INVALIDATED)))
						);
					if (residencyPolicy?.byAttribute && !patchesStub) write.completeResidencyRecord = recordToStore;
					if (residencyPolicy) {
						if (!transaction?.isRetry) write.requiresOwnerConfirmation = false;
						let slot =
							residencyPolicy.byAttribute && patchesStub
								? retryResidencySlot(
										write,
										options?.residencySlot ?? baseEntry.residencySlot,
										transaction,
										localShardingWrite
									)
								: calculateWriteResidencySlot(write, recordToStore, transaction, localShardingWrite);
						if (isRetainedResidencyWrite(write, transaction, localShardingWrite)) {
							if (write.residencyBaseSlot === write.residencyOwnerSlot && baseEntry?.residencySlot !== slot)
								slot = retryResidencySlot(
									write,
									slot,
									transaction,
									localShardingWrite,
									'the retry base now requires a slot move'
								);
						} else write.residencyBaseSlot = baseEntry?.residencySlot;
						const owners = captureResidencyOwners(write, slot, options?.isReplay, localShardingWrite, transaction);
						residencyId = undefined;
						if (residencyPolicy.byAttribute) residencySlot = slot;
						omitLocalRecord = patchesStub || !owners.includes(server.hostname);
						if (
							residencyPolicy.byAttribute &&
							baseEntry?.residencySlot !== undefined &&
							baseEntry.residencySlot !== slot
						) {
							if (writtenHere && omitLocalRecord) {
								if (options?.localOnly) {
									if (
										!isCopyApply &&
										localShardingWrite &&
										!transaction?.isRetry &&
										!owners.includes(server.hostname)
									) {
										const error = new ResidencyPlacementError(
											`Cannot move record ${String(keyArrayToString(id)).slice(0, 256)} in table ${databaseName}.${tableName}: a local-only write cannot deliver the moved record to its new owners`,
											400
										);
										const refuse = () => {
											throw error;
										};
										write.commit = write.checkResidency = refuse;
										throw error;
									}
								} else if (!transaction?.isRetry) {
									requireConnectedResidencyOwner(databaseName, owners);
									const committer = committedBy ?? transaction;
									write.requiresOwnerConfirmation = true;
									committer.requiresOwnerConfirmation = true;
									const checkOwners = write.checkResidency;
									write.checkResidency = () => {
										checkOwners();
										requireConnectedResidencyOwner(databaseName, owners);
									};
								}
							}
							auditRecordToStore = recordToStore;
							type = 'put';
						}
					} else if (patchesStub) {
						omitLocalRecord = true;
						residencyId ??= baseEntry?.residencyId;
					} else if (residencyId == undefined) {
						if (existingEntry?.residencyId)
							(context as any).previousResidency = TableResource.getResidencyRecord(existingEntry.residencyId);
						let residency = residencyFromFunction(TableResource.getResidency(recordToStore, context));
						if (residency && !residency.includes(server.hostname)) {
							if (writtenHere && !TableResource.getResidencyById) {
								residency = [...residency, server.hostname];
								warnWriterKeptResident(residency);
							} else omitLocalRecord = true;
						}
						residencyId = getResidencyId(residency);
					}
					// a caller that catches the refusal must not be able to commit it, even on a retry
					if (
						(residencyId || write.residencyOwners) &&
						committedBy?.requestedConfirmationCount &&
						!transaction?.isRetry &&
						audit &&
						!isCopyApply &&
						!options?.localOnly
					) {
						try {
							if (write.residencyOwners)
								confirmingOwnerNames(primaryStore, write.residencyOwners, committedBy.requestedConfirmationCount, id);
							else confirmingResidents(primaryStore, residencyId, committedBy.requestedConfirmationCount, id);
						} catch (error) {
							write.skipped = true;
							write.skipReplicationConfirmation = true;
							write.commit = () => {
								write.skipped = true;
							};
							throw error;
						}
					}
					keepWriterReplica = omitLocalRecord && writerReplicaEligible && !patchesStub;
					if (omitLocalRecord) auditRecordToStore ??= recordToStore;
					if (omitLocalRecord && !keepWriterReplica) {
						recordToStore = residencyPolicy
							? hasSecondaryIndices()
								? residencyStub(recordToStore, id)
								: undefined
							: TableResource.getResidencyById
								? undefined
								: residencyStub(recordToStore, id);
					}
					if (expiresAt == undefined) {
						// an @expiresAt field overrides the table default in both directions; readers and the cleanup
						// scan check the header, which is why the field is copied there
						const fieldDeadline = fieldExpiresAtMs(recordToStore);
						expiresAt = Number.isFinite(fieldDeadline) ? fieldDeadline : expirationMs ? expirationMs + Date.now() : -1;
					}
					// The head is what the write merged onto; not existingEntry once the transaction wrote the key, since
					// RocksDB reloads that through the transaction and LMDB does not.
					if (precedesExisting < 0 && Object.is(fieldExpiresAtMs(recordToStore), fieldExpiresAtMs(existingRecord))) {
						auditExpiresAt = expiresAt;
						expiresAt = (priorStaged ?? existingEntry).expiresAt ?? -1;
					}
					if (!fullUpdate && type !== 'put') {
						// we use our own data as the basis for the audit record, which will include information about the incremental updates, even if it was overwritten by CRDT resolution
						auditRecordToStore = recordUpdate;
					}
					// a retry that is not logged again leaves the first attempt's entry, which may be a patch
					const logsEntry = hasSourceGet && (!transaction?.isRetry || transaction.relogOnRetry);
					if (unservedCacheBase && patchesStub) {
						// Replay and peers apply a logged patch without this table's source, onto whatever base
						// they hold; an invalidation leaves the stub on each of them. Its entry holds no delta,
						// so the files the delta saved are no longer referenced.
						type = 'invalidate';
						auditRecordToStore = undefined;
						if (logsEntry) write.loggedStub = true;
						if (write.loggedStub) write.superseded = true;
					} else if (logsEntry && write.loggedStub) write.loggedStub = false;
					logger.trace?.(
						`Saving record with id: ${id}, timestamp: ${new Date(txnTime).toISOString()}${
							expiresAt > 0 ? ', expires at: ' + new Date(expiresAt).toISOString() : ''
						}${
							existingEntry?.version
								? ', replaces entry from: ' + new Date(existingEntry.version).toISOString()
								: ', new entry'
						}`,
						(() => {
							try {
								return JSON.stringify(recordToStore).slice(0, 100);
							} catch {
								return '';
							}
						})()
					);
					// an id-based omission writes no row (the stored one, if any, stays), so its indexes stay too
					if (!omitLocalRecord || recordToStore !== undefined)
						updateIndices(
							id,
							existingRecord,
							recordToStore,
							transaction && { transaction },
							omitLocalRecord && !keepWriterReplica,
							Boolean(baseEntry?.metadataFlags & INVALIDATED)
						);

					// Preserve an addressable audit head when the record and log clocks diverge, and always for a write
					// whose identity is not its key, so a retry finds its own minted key here (`readsOwnStaging`). A
					// write that leaves the record at the existing head's version and node is not its head: its key
					// stays a branch.
					if (isRocksDB && audit && !isCopyApply && (appendedLogKey !== txnTime || identityIsNotKey)) {
						const headIndex = auditRefIndex(additionalAuditRefs, appendedLogKey, writerNodeId);
						if (existingEntry?.version > txnTime || precedesExisting < 0) {
							if (headIndex < 0) additionalAuditRefs.push({ version: appendedLogKey, nodeId: writerNodeId });
						} else if (headIndex > 0) additionalAuditRefs.unshift(additionalAuditRefs.splice(headIndex, 1)[0]);
						else if (headIndex < 0) additionalAuditRefs.unshift({ version: appendedLogKey, nodeId: writerNodeId });
					}
					if (
						isRocksDB &&
						audit &&
						!isCopyApply &&
						!fullUpdate &&
						precedesExisting > 0 &&
						(transaction?.isRetry || options?.auditEntry)
					)
						additionalAuditRefs =
							withRefsMissedByLoggedEntry(
								additionalAuditRefs,
								id,
								existingEntry,
								appendedLogKey,
								write,
								transaction,
								options,
								writerNodeId
							) ?? additionalAuditRefs;
					// A write whose received identity is not its key keeps that identity on the record too, so a
					// re-delivery matches it without a walk that may stop short.
					if (
						isRocksDB &&
						audit &&
						!isCopyApply &&
						identityIsNotKey &&
						!(receivedIdentityRefs && auditRefIndex(receivedIdentityRefs, receivedLogKey, writerNodeId) >= 0)
					)
						(receivedIdentityRefs ??= []).push({ version: receivedLogKey, nodeId: writerNodeId });
					writeCommit(true);
					// not before: a throw while staging (residency, indexes) leaves a retry comparing against the baselines
					if (ownKeys?.length > 0) releaseOwnBaseline(this, recordUpdate, ownKeys);
					if (write.trackRecordVersion) write.recordVersionApplied = true;
					if (expiresAt >= 0) {
						scheduleCleanup(); // arm for replicated writes too, not just local-context writes
						// A runtime per-record expiresAt on a table with no table-level expiration/eviction, no expiresAt
						// attribute, and no source has no setup-time arming of the cleanup scan: the scan is only armed
						// best-effort from this write path, on whichever worker happened to handle the write, and is not
						// re-armed after a restart with no further writes. Warn once per table so the misconfiguration is
						// visible and the operator can configure reliable, setup-armed eviction. See issue #1339.
						// Evaluate at most once per table (on the first expiring write); later writes short-circuit on one check.
						if (!expirationWarningChecked) {
							expirationWarningChecked = true;
							if (!evictsRecords()) {
								logger.warn?.(
									`A per-record expiresAt was set on table "${tableName}" which has no table-level expiration/eviction, no expiresAt attribute, and no source; expiration will not be reliably enforced (the eviction scan is only armed best-effort on write and does not survive a restart with no writes). Configure a table-level expiration, eviction or scanInterval for reliable eviction.`
								);
							}
						}
					}
					function writeCommit(storeRecord: boolean) {
						const replicaDeadline = storeRecord && keepWriterReplica ? replicaDeadlineFor(expiresAt) : undefined;
						// we need to write the commit. if storeRecord then we need to store the record, otherwise we just need to store the audit record
						updateRecord(
							id,
							storeRecord ? recordToStore : undefined,
							// with no record stored (audit-only, or an id-based omission) the stored row and its blobs stay
							storeRecord && recordToStore !== undefined ? existingEntry : { ...existingEntry, value: undefined },
							isRocksDB
								? Math.max(txnTime, existingEntry?.version ?? 0) // RocksDB uses a singular version/local time, so it must be most recent
								: txnTime,
							(keepWriterReplica ? REPLICA : omitLocalRecord ? INVALIDATED : 0) |
								(isRocksDB &&
								audit &&
								// a full update that merged (unverifiable history) did not replace the body
								applyAsReplacement &&
								precedesExisting >= 0 &&
								!incrementalUpdateToApply &&
								!isCopyApply &&
								!options?.copyFrame &&
								// a ref this write did not add (a tie inherits the prior head's) would hide which write is the head
								(additionalAuditRefs.length === 0 ||
									(additionalAuditRefs.length === 1 && additionalAuditRefs[0].version === appendedLogKey))
									? FULL_WRITE_HEAD
									: 0),
							// copy-apply rows are snapshots, not transactions: write the record + indices but no audit entry
							isCopyApply ? false : audit,
							{
								omitLocalRecord,
								user: (context as any)?.user,
								residencyId,
								residencySlot,
								replicaDeadline,
								expiresAt,
								auditExpiresAt,
								recordVersion: txnTime,
								// an absent stored id is the holder of 0, which is not this node unless its id is 0
								recordNodeId:
									precedesExisting < 0
										? (existingEntry?.nodeId ?? ((thisNodeId ?? getThisNodeId(auditStore)) === 0 ? undefined : -1))
										: options?.nodeId,
								nodeId: options?.nodeId,
								viaNodeId: options?.viaNodeId,
								originatingOperation: (context as any)?.originatingOperation,
								transaction,
								write,
								// no per-row db-write analytics for a bulk copy; system tables never track
								tableToTrack: isCopyApply || databaseName === 'system' ? null : options?.replay ? null : tableName,
								additionalAuditRefs: additionalAuditRefs.length > 0 ? additionalAuditRefs : undefined,
								receivedIdentityRefs,
								// local-only marks the record so the replication send path skips it (see LOCAL_ONLY)
								localOnly: options?.localOnly,
								copyFrame: options?.copyFrame,
								copyApply: isCopyApply,
							},
							type,
							false,
							storeRecord ? auditRecordToStore : (auditRecordToStore ?? recordUpdate)
						);
						if (storeRecord && keepWriterReplica) {
							(transaction.replicaCommitNotifications ??= new Set()).add(noteReplicaStored);
						}
						if ((residencyId || write.residencyId) && audit && !isCopyApply && !transaction?.isRetry)
							write.residencyId = residencyId;
						// publish what this write left for the key, for any later write to it in this
						// transaction (an audit-only commit stored no record, so it stages nothing and the
						// earlier staged record, if any, remains the basis)
						if (storeRecord) {
							// blobs this write saved are referenced by its audit entry (if it wrote one), which
							// then owns their lifetime
							write.blobsAuditReferenced =
								Boolean(isCopyApply ? false : audit) && (type !== 'invalidate' || !write.loggedStub);
							// an id-based omission stores no row, so the stored or earlier staged one stays the basis
							if (recordToStore !== undefined) {
								const staged: Partial<Entry> & { lacksSourceValue?: boolean } = { value: recordToStore };
								const stagedFlags =
									(keepWriterReplica ? REPLICA : omitLocalRecord ? INVALIDATED : 0) |
									(options?.localOnly ? LOCAL_ONLY : 0);
								if (replicaDeadline !== undefined) staged.replicaDeadline = replicaDeadline;
								if (stagedFlags) staged.metadataFlags = stagedFlags;
								if (residencyId !== undefined && !keepWriterReplica) staged.residencyId = residencyId;
								if (expiresAt >= 0) staged.expiresAt = expiresAt;
								if (residencySlot !== undefined) staged.residencySlot = residencySlot;
								if (!audit && receivedIdentityRefs) staged.receivedIdentityRefs = receivedIdentityRefs;
								if (lacksSourceValue) staged.lacksSourceValue = true;
								write.stagedEntry = staged;
								// any record an earlier write in this transaction stored is now replaced, so mark those
								// writes for the superseded-blob cleanup; only the nearest staged prior needs marking:
								// anything older was already superseded by its own staged successor earlier in this round
								if (priorStagedOp) priorStagedOp.superseded = true;
							}
						}
					}
				},
			};
			if (previous) {
				write.lockHandle = previous.lockHandle;
				write.lockJoined = previous.lockJoined;
			}
			this.#bindWriteLock(write, id, transaction);
			this.#savingOperation = write;
			// The hooks run before `addWrite` so the derived values are on the record at commit (the
			// txn `before` slot runs after commit). They see the payload before whole-record validation, and a
			// tracked-instance mutation that sets the source via accessors after update() is not seen.
			let modelHooksBefore: WriteHook | undefined;
			try {
				modelHooksBefore =
					(TableResource.embedAttributes.length || TableResource.decideAttributes.length) && !isReadOnlyMode()
						? combineWriteHooks(
								buildEmbedBefore(
									recordUpdate,
									context,
									options,
									TableResource.embedAttributes,
									TableResource.userEmbedders
								),
								buildDecideBefore(
									recordUpdate,
									context,
									options,
									TableResource.decideAttributes,
									TableResource.userDeciders
								)
							)
						: undefined;
			} catch (err) {
				this.#restoreUpdate(previous, previousChanges, write, err, previousRecord);
				return Promise.reject(err);
			}
			const proceed = (): any => {
				try {
					if (condition?.finished) throw new ClientError('Conditional request already completed', 409);
					if (modelHooksBefore) this.#bindWriteLock(write, id, transaction);
					// On a source/replication apply (`isNotification`), the record's already-saved blobs were
					// received out-of-band for THIS write, so track them for skip/abort cleanup (harper-pro#406).
					if (!tracksInstance)
						write.beforeIntermediate = preCommitBlobsForRecordBefore(
							write,
							recordUpdate,
							undefined,
							undefined,
							options?.isNotification
						);
					if (previous?.instanceClosed)
						throw new ClientError(
							'Can not modify an update instance after it has been saved; call update() again',
							409
						);
					// No blob cleanup for the replaced draft: a commit marks a write saved or closed before
					// it saves blobs, so any file in a mergeable draft's savedBlobs belongs to another write.
					let result;
					if (
						previous &&
						!previous.saved &&
						!previous.dropped &&
						(!previous.stagedIn || previous.stagedIn === transaction) &&
						(transaction.stagesWriteOnSave || transaction.open === TRANSACTION_STATE.OPEN)
					) {
						if (!previous.stagedIn) {
							previous.priorWrite = undefined;
							previous.pendingPriorWrite = undefined;
						}
						const deferred = previous.deferSave;
						previous.deferSave = true;
						try {
							transaction.addWrite(previous);
						} catch (error) {
							previous.deferSave = deferred;
							throw error;
						}
						for (const key of Object.keys(previous)) {
							if (
								key !== 'stagedIn' &&
								key !== 'priorWrite' &&
								key !== 'pendingPriorWrite' &&
								key !== 'keyId' &&
								!Object.hasOwn(write, key)
							)
								previous[key] = undefined;
						}
						write = Object.assign(previous, write);
						this.#savingOperation = write;
						result = write;
					} else {
						result = transaction.addWrite(write as any);
						if (previous && !previous.saved) {
							previous.stagedIn?.detachWrite(previous);
							previous.dropped = true;
						}
					}
					previous = undefined;
					previousChanges = undefined;
					previousRecord = undefined;
					if (condition) condition.consumed = true;
					return result;
				} catch (error) {
					this.#restoreUpdate(previous, previousChanges, write, error, previousRecord);
					throw error;
				}
			};
			if (!modelHooksBefore) return proceed();
			// each handler clears staging itself; a .finally would add a promise to every hooked write
			write.staging = modelHooksBefore((context as any)?.signal).then(
				() => {
					write.staging = undefined;
					return proceed();
				},
				(error: any) => {
					write.staging = undefined;
					this.#restoreUpdate(previous, previousChanges, write, error, previousRecord);
					throw error;
				}
			);
			return write.staging;
		}

		async delete(target: RequestTargetOrId): Promise<boolean> {
			if (isSearchTarget(target)) {
				let scanTarget = target;
				if ((target as any).checkPermission && (this.constructor as any).loadAsInstance === false) {
					// False mode keeps model hooks at request scope. Authorize the destructive operation
					// once before its scan, then prevent search() from substituting allowRead.
					const context = this.getContext() as any;
					let allowed;
					try {
						allowed = await this.allowDelete(context?.user, target as any, context);
					} catch {
						throw new AccessViolation(context?.user);
					}
					if (!allowed) throw new AccessViolation(context?.user);
					// The delete's internal scan is private dispatch state. Do not mutate or mark the
					// caller target: another concurrent search using that identity must still run allowRead.
					scanTarget = Object.assign(
						new RequestTarget(target instanceof URLSearchParams ? target.toString() : undefined),
						target
					);
					(scanTarget as any).checkPermission = false;
				}
				(scanTarget as any).select = ['$id']; // just get the primary key of each record so we can delete them
				let inFlight: Set<Promise<void>> | undefined;
				let freeSlot: (() => void) | undefined;
				let failure: { error: unknown } | undefined;
				try {
					for await (const entry of this.search(scanTarget)) {
						if (failure) break;
						const deletion = this._writeDelete((entry as any).$id);
						if (!(deletion instanceof Promise)) continue;
						const settled: Promise<void> = deletion
							.then(noop, (error) => {
								failure ??= { error };
							})
							.then(() => {
								inFlight!.delete(settled);
								freeSlot?.();
							});
						(inFlight ??= new Set()).add(settled);
						if (inFlight.size >= MAX_CONCURRENT_QUERY_DELETES)
							await new Promise<void>((resolve) => {
								freeSlot = resolve;
							});
					}
				} catch (error) {
					failure ??= { error };
				}
				if (inFlight) await Promise.all(inFlight);
				if (failure) throw failure.error;
				return true;
			}
			if (target) {
				let allowed = true;
				const context = this.getContext();
				if ((target as any)?.checkPermission) {
					// requesting authorization verification
					allowed = this.allowDelete((context as any).user, target as any, context);
				}
				return when(allowed, (allowed: boolean) => {
					if (!allowed) {
						throw new AccessViolation((context as any).user);
					}
					const id = requestTargetToId(target as any);
					return this._writeDelete(id);
				}) as any;
			}
			const deletion = this._writeDelete(this.getId());
			if (deletion instanceof Promise) await deletion;
			return Boolean(this.#record);
		}
		_writeDelete(id: Id, options?: any): MaybePromise<boolean> {
			this.#assertLiveHandle(id);
			if (databaseName === 'system' && tableName === RESIDENCY_MAP_TABLE)
				throw new ClientError('Installed shard maps cannot be deleted', 409);
			const context = this.getContext();
			const condition = conditionForWrite(context, id);
			const locking = lockConditionalWrite(this, id, condition);
			if (locking) return locking.then(() => this._writeDelete(id, options));
			const transaction = txnForContext(context);
			const localShardingWrite = residencyPolicy && !transaction.isReplay && !isReplicationApply(transaction);
			this.#evaluateWriteCondition(id, condition, transaction);
			assertDerivedIndexAdmission(options, transaction);
			const writerNodeId = options?.nodeId ?? getThisNodeId(auditStore);
			checkValidId(id);
			const entry = entryBeforeWrite(this.#entry, id, transaction, true);
			const baseReadTxn = this.#commitBaseTxn(id);
			const isCopyApply = isRocksDB && options?.isCopyApply === true;
			const rowWriteCheck =
				TableResource.rowAccess && !options?.isNotification && !transaction.sourceApply && !transaction.isReplay
					? TableResource._rowWriteCheck(context)
					: undefined;
			if (rowWriteCheck) refuseScopedSourceWrite(this.constructor, context);

			const write: any = {
				key: id,
				store: primaryStore,
				requiresExclusiveCommit: Boolean(residencyPolicy) || isResidencyMapTable,
				nodeId: options?.nodeId,
				viaNodeId: options?.viaNodeId,
				entry,
				baseReadTxn,
				chainsStagedState: true,
				reloadCommitBase: true,
				nodeName: (context as any)?.nodeName,
				recordVersion: options?.version,
				lockHandle: undefined,
				before:
					(this.constructor as any).source?.delete && !(context as any)?.source
						? () =>
								afterPriorSourceWrite(
									write,
									() => (this.constructor as any).source.delete(id, undefined, context),
									assertSourceWriteWanted,
									transaction,
									context
								)
						: undefined,
				commit: (txnTime, existingEntry, retry, transaction: any, committedBy?: DatabaseTransaction) => {
					write.stagedEntry = undefined; // reset per round; set below once the removal is applied
					write.superseded = false; // reset per round, as in the update path
					write.skipped = false;
					// what a preceding write in this transaction left for this key is what gets removed
					// from the indices here, not the pre-transaction record (harper#1968)
					const priorStagedOp = priorStagedWrite(write);
					const priorStaged = priorStagedOp?.stagedEntry;
					const existingRecord = priorStaged ? priorStaged.value : existingEntry?.value;
					const txnLogKey = isRocksDB
						? (reservedLocalKey(transaction) ?? (context as any)?.timestamp ?? txnTime)
						: txnTime;
					if (retry) {
						if (context && existingEntry?.version > (context.lastModified || 0))
							context.lastModified = existingEntry.version;
						TableResource._updateResource(this, existingEntry);
					}
					// a strictly newer record exists locally, so this delete loses. An earlier write in this
					// transaction can never trip this guard — it shares this transaction's timestamp and
					// compares as a tie (0), not < 0 — so a negative result always means a genuinely newer
					// write (a concurrent transaction observed on a retry round, or an out-of-order delivery)
					// that a chained delete must not destroy.
					const precedesExisting = precedesExistingVersion(txnTime, existingEntry, writerNodeId);
					if (
						precedesExisting < 0 ||
						(isCopyApply && precedesExisting === 0) ||
						precedesDeleteBoundary(txnTime, existingEntry, writerNodeId)
					) {
						if (
							isCopyApply &&
							audit &&
							precedesExisting < 0 &&
							!priorStaged &&
							outranksBoundary(txnTime, writerNodeId, existingEntry.copiedDeleteBoundary)
						)
							rewriteRecordMetadata(id, existingEntry, { version: txnTime, nodeId: writerNodeId }, transaction);
						write.skipped = true;
						return;
					}
					if (
						precedesExisting === 0 &&
						committedBy?.isReplay &&
						isRocksDB &&
						audit &&
						replayRowHolds(write, existingEntry, committedBy, txnLogKey, writerNodeId, txnTime, true, 'delete')
					) {
						write.skipped = true;
						return;
					}
					rowWriteCheck?.(existingRecord, null);
					let residencySlot: number | undefined;
					if (residencyPolicy) {
						residencySlot = residencyPolicy.byAttribute
							? retryResidencySlot(
									write,
									options?.residencySlot ?? priorStaged?.residencySlot ?? existingEntry?.residencySlot,
									transaction,
									localShardingWrite
								)
							: undefined;
						if (residencyPolicy.byAttribute && residencySlot === undefined)
							throw new ClientError(
								'Attribute sharding slot is unknown; retry the delete after placement is available',
								503
							);
						const slot = residencySlot ?? calculateResidencySlot(id);
						captureResidencyOwners(write, slot, options?.isReplay, localShardingWrite, transaction);
					}
					const stagedRemoval = {
						value: undefined,
						localTime: isCopyApply ? txnTime : txnLogKey,
						nodeId: writerNodeId,
						metadataFlags: options?.localOnly ? LOCAL_ONLY : 0,
						residencySlot,
					};
					if (
						existingRecord == null &&
						isAuditEntryWrite(removalBefore(write, existingEntry), { txnLogKey, nodeId: writerNodeId })
					) {
						write.stagedEntry = stagedRemoval;
						write.skipped = true;
						return;
					}
					updateIndices(
						id,
						existingRecord,
						null,
						transaction && { transaction },
						false,
						Boolean((priorStaged ?? existingEntry)?.metadataFlags & INVALIDATED)
					);

					if (audit || trackDeletes) {
						updateRecord(
							id,
							null,
							existingEntry,
							txnTime,
							isRocksDB && audit ? FULL_WRITE_HEAD : 0,
							isCopyApply ? false : audit,
							{
								user: (context as any)?.user,
								residencySlot,
								nodeId: options?.nodeId,
								viaNodeId: options?.viaNodeId,
								transaction,
								write,
								tableToTrack: isCopyApply ? null : tableName,
								recordVersion: txnTime,
								additionalAuditRefs:
									isRocksDB && audit && !isCopyApply && txnLogKey !== txnTime
										? [{ version: txnLogKey, nodeId: writerNodeId }]
										: undefined,
								localOnly: options?.localOnly,
								copiedDeleteBoundary:
									isCopyApply && audit
										? outranksBoundary(txnTime, writerNodeId, existingEntry?.copiedDeleteBoundary)
											? { version: txnTime, nodeId: writerNodeId }
											: existingEntry.copiedDeleteBoundary
										: undefined,
							},
							'delete'
						);
						if (!audit || isRocksDB) scheduleCleanup();
					} else {
						// Only RocksDB's remove() takes an options object; on LMDB the 2nd arg is ifVersion, and its writes already join the batched txn.
						removeEntry(primaryStore, existingEntry, isRocksDB && transaction ? { transaction } : undefined);
					}
					write.stagedEntry = stagedRemoval; // the key holds no record for the rest of this transaction
					if (write.trackRecordVersion) write.recordVersionApplied = true;
					// the removal supersedes the nearest record an earlier write in this transaction stored
					// (older ones were already marked by their staged successors), so its saved blobs are
					// cleaned up post-commit unless its audit entry references them
					if (priorStagedOp) priorStagedOp.superseded = true;
				},
			};
			this.#bindWriteLock(write, id, transaction);
			if (write.lockHandle) write.lockJoined = true;
			const result = transaction.addWrite(write);
			if (condition) condition.consumed = true;
			return result?.then ? result.then(returnTrue) : true;
		}

		// #section: search-query
		search(target: RequestTarget): AsyncIterable<Record & Partial<RecordObject>> {
			const context = this.getContext();
			const txn = txnForContext(context);
			if (!target) throw new Error('No query provided');
			if (target.parseError) throw target.parseError; // if there was a parse error, we can throw it now
			assertNestedQueryOptions(target.select, this.constructor);
			if (fullTextFieldNames || hasRelationships) assertFullTextSelection(target.select);
			if (target.checkPermission) {
				// Direct instance callers may request the same one-shot operation gate used by the
				// transactional Resource API. Application row filtering is explicit via target.rowFilter.
				let allowed;
				try {
					allowed = this.allowRead((context as any).user, target, context);
				} catch {
					throw new AccessViolation((context as any).user);
				}
				if (allowed != null && typeof (allowed as any).then === 'function') {
					const getColumns = (): ColumnsList => buildSelectColumns(target.select, attributes) ?? [];
					const self = this;
					const gatedResults: any = new ExtendedIterable();
					let resolvedResults: any;
					let earlyColumns: ColumnsList | undefined;
					let gateClosed = false;
					let acquiring = false;
					let handedOver = false;
					let acquireFailed = false;
					const acquire = (results: any, options: any, cancelled: () => boolean) => {
						if (gateClosed) return undefined;
						const held = handedOver;
						acquiring = true;
						try {
							const iterator = openIterator(results, options);
							if (!iterator) throw new TypeError('A search result returned no iterator');
							handedOver = true;
							if (cancelled() && !iterator?.return && !held) closeUnread(results, false);
							return iterator;
						} catch (error) {
							acquireFailed = true;
							if (gateClosed && !held) closeUnread(results, false);
							throw error;
						} finally {
							acquiring = false;
						}
					};
					gatedResults.pendingAuth = true;
					const authorization = Promise.resolve(allowed).then(
						async (resolved) => {
							if (!resolved) return { allowed: false };
							if (gateClosed) return { allowed: true, results: [], gate: gatedResults };
							target.checkPermission = false;
							try {
								// Initialize the real search before the static transaction settles so it reserves
								// the same stable read snapshot as a synchronously-authorized search.
								resolvedResults = await self.search(target);
								if (gateClosed) {
									closeUnread(resolvedResults);
									return { allowed: true, results: [], gate: gatedResults };
								}
								delete gatedResults.pendingAuth;
								if (earlyColumns) {
									const resolvedColumns = resolvedResults?.getColumns ? resolvedResults.getColumns() : getColumns();
									earlyColumns.splice(0, earlyColumns.length, ...resolvedColumns);
									if (resolvedColumns.scalar) earlyColumns.scalar = true;
									else delete earlyColumns.scalar;
									if (resolvedColumns.asArray) earlyColumns.asArray = true;
									else delete earlyColumns.asArray;
								}
								return { allowed: true, results: resolvedResults, gate: gatedResults };
							} catch (error) {
								return { allowed: true, error };
							}
						},
						() => ({ allowed: false })
					);
					gatedResults.selectApplied = true;
					gatedResults.getColumns = () =>
						resolvedResults?.getColumns ? resolvedResults.getColumns() : (earlyColumns ??= getColumns());
					let readers = 0;
					gatedResults.iterate = (options: any = {}) => {
						const reader = deferredIterator(
							options,
							() =>
								authorization.then((state: any) => {
									if (state.error) throw state.error;
									if (!state.allowed) throw new AccessViolation((context as any).user);
									return state.results;
								}),
							// one reader ending leaves a result another reader or a replay can still use
							() => {
								if (--readers === 0 && !handedOver) gatedResults.onDone?.();
							},
							'Can not synchronously iterate while allowRead is asynchronous',
							acquire
						);
						readers++;
						return reader;
					};
					gatedResults.onDone = () => {
						gatedResults.onDone = null;
						gateClosed = true;
						if (!handedOver && !acquiring) closeUnread(resolvedResults, !acquireFailed);
					};
					return propagateSearchAuthorization(gatedResults, authorization);
				}
				if (!allowed) {
					throw new AccessViolation((context as any).user);
				}
				target.checkPermission = false;
			}
			const rowFilter = typeof target.rowFilter === 'function' ? target.rowFilter : undefined;
			if (rowFilter?.constructor?.name === 'AsyncFunction') {
				throw new ClientError('rowFilter must be synchronous');
			}
			if (context) context.lastModified = UNCACHEABLE_TIMESTAMP;
			const sort = typeof target.sort === 'object' && target.sort;
			if (sort && (sort.text !== undefined || sort.next)) {
				// a read scope that admits no row has nothing to order, so it bills no model call for a sort text
				if (TableResource.rowAccess && TableResource._rowScope(context, 'read') === false)
					return this.#searchSorted(target, undefined, context, txn, rowFilter);
				const embedding = embedSortTexts(sort, context, target, target.id ?? this.getId());
				if (embedding) return this.#searchAfterEmbedding(target, embedding, context, rowFilter);
			}
			return this.#searchSorted(target, sort, context, txn, rowFilter);
		}

		/** The search starts only after the model call, through `transaction()`: a model call has no deadline, so no read snapshot is reserved across it. */
		#searchAfterEmbedding(target: RequestTarget, embedding: SortEmbedding, context: any, rowFilter: any): any {
			const scope = context ?? {};
			const search = (sort: any) => {
				if (context?.signal?.aborted) throw Object.assign(requestAbortedError(), { cause: context.signal.reason });
				return transaction(scope, () =>
					this.#searchSorted(target, sort, context, txnForContext(scope), rowFilter, embedding.conditions)
				);
			};
			if (target.explain || countPageApplies(target)) return embedding.sort.then(search);
			const deferred: any = new ExtendedIterable();
			let results: any;
			let discarded = false;
			let started: Promise<any> | undefined;
			const start = () => {
				if (started) return started;
				started = embedding.sort
					.then(
						(sort) => (discarded ? [] : search(sort)),
						(error) => {
							if (discarded) return [];
							throw error;
						}
					)
					.then((searched) => {
						results = searched;
						if (discarded) searched.onDone?.();
						return searched;
					});
				started.catch(() => {});
				return started;
			};
			embedding.sort.catch(() => {});
			const opening: any = {
				[OPENING_EMBEDDED]: embedding.sort,
				then: (onFulfilled?: any, onRejected?: any) => start().then(onFulfilled, onRejected),
				catch: (onRejected?: any) => start().catch(onRejected),
				finally: (onFinally?: any) => start().finally(onFinally),
			};
			opening.release = () => cleanUp(() => deferred.onDone?.());
			carryThroughTransforms(deferred, SEARCH_OPENING, opening, SEARCH_OPENING_TRANSFORMS, false, joinOpenings);
			deferred.iterate = (options: any = {}) =>
				deferredIterator(
					options,
					() => opening,
					() => deferred.onDone?.(),
					'Can not synchronously iterate a search whose sort embeds text'
				);
			deferred.onDone = () => {
				deferred.onDone = null;
				discarded = true;
				embedding.abort();
				results?.onDone?.();
			};
			deferred.selectApplied = true;
			deferred.getColumns = () =>
				results?.getColumns ? results.getColumns() : (buildSelectColumns(target.select, attributes) ?? []);
			return deferred;
		}

		#searchSorted(
			target: RequestTarget,
			sort: any,
			context: any,
			txn: any,
			rowFilter: any,
			conditionList?: any[]
		): any {
			let effectiveSelect: any;
			const getColumns = (): ColumnsList => buildSelectColumns(effectiveSelect ?? target.select, attributes) ?? [];
			let conditions: any = withIdCondition(conditionList ?? searchConditions(target), target.id ?? this.getId());
			// Never mutate the caller's conditions in place. Query planning annotates
			// and restructures conditions as it runs — it pushes a `{ comparator: 'sort' }`
			// pseudo-condition for index-order alignment, sets `descending`, caches
			// `estimated_count`, collapses chained conditions, and coerces values — all
			// on the entry objects. When the caller reuses the same array/objects across
			// queries those annotations leak: a leaked pseudo-condition throws a coercion
			// error, a stale `descending` reverses a scan, a cached `estimated_count`
			// misplans (harper#1572). Copy the array and every entry (recursing into
			// nested `and`/`or` groups) up front so all downstream mutation is on our own
			// objects. Entries are small and shallow; the clone is cheap next to the query.
			conditions = cloneConditions(conditions, target[SQL_VALUE] === true);
			if (hasRelationships && isRowScopedUser(context?.user)) refuseScopedConditionPaths(conditions, sort, context);
			let orderAlignedCondition;
			let syntheticOrderCondition;
			const filtered = {};

			function orderConditions(conditions: Condition[], operator: string) {
				if (target.enforceExecutionOrder) return conditions; // don't rearrange conditions
				for (const condition of conditions) {
					// a same-record group picks its own lead from the related table (searchRelatedGroup)
					if (condition.conditions && !isRelationshipGroup(condition))
						condition.conditions = orderConditions(condition.conditions, condition.operator);
				}
				// Sort the query by narrowest to broadest, so we can use the fastest index as possible with minimal filtering.
				// Note, that we do allow users to disable condition re-ordering, in case they have knowledge of a preferred
				// order for their query.
				if (conditions.length > 1 && operator !== 'or') {
					const ordered = sortBy(conditions, estimateCondition(TableResource));
					// a leading sort streams a sorted page, so it keeps the lead (resources/DESIGN.md, estimator and lead rules)
					const streamsSort =
						ordered[0] === syntheticOrderCondition ||
						(ordered[0] === orderAlignedCondition &&
							target.allowFullScan !== false &&
							scansInAttributeOrder(TableResource, orderAlignedCondition));
					if (!streamsSort) {
						let lead = 0;
						while (lead < ordered.length && !conditionDrivesIndex(TableResource, ordered[lead])) lead++;
						if (lead > 0 && lead < ordered.length) {
							const driving = ordered[lead];
							for (let i = lead; i > 0; i--) ordered[i] = ordered[i - 1];
							ordered[0] = driving;
						}
					}
					return ordered;
				} else return conditions;
			}
			let operator: any = target.operator;
			// @rowAccess: the principal's read scope is ANDed into the query, so the scan itself is scoped, and
			// checked again as a row filter, as an application rowFilter is, after cache or source materialization
			const { scope: readScope, predicate: inScope } = TableResource.rowAccess
				? TableResource._rowAccessFor(context, 'read')
				: UNSCOPED;
			if (readScope !== true) {
				if (operator === 'or' && conditions.length > 1) conditions = [{ operator: 'or', conditions }];
				// a scope that binds to nothing leads the query, an enforced order included, as one primary-key lookup
				// ('0' coerces to any key type) the row filter then refuses, rather than a scan for a row that never matches
				if (readScope === false) conditions.unshift({ attribute: primaryKey, comparator: 'equals', value: '0' });
				else conditions.push(cloneConditions([readScope])[0]);
				operator = 'and';
				const applicationFilter = rowFilter;
				rowFilter = applicationFilter
					? (record: any, context: any) => inScope(record) && applicationFilter(record, context)
					: (record: any) => inScope(record);
			}
			const prepared = TableResource._prepareQueryConditions(conditions, operator, target, context);
			conditions = prepared.conditions;
			const includeFullTextHighlights = prepared.includeFullTextHighlights;
			if (
				TableResource.fullTextIndexes.length > 0 &&
				conditionsContainFullText(conditions, TableResource.fullTextIndexes)
			) {
				if ((target as any).reverse)
					throw new ClientError('Full-text results can only use descending $score order', 400);
				if (sort && (sort.attribute !== '$score' || sort.next || sort.descending !== true))
					throw new ClientError('Full-text results can only use descending $score order', 400);
				sort = undefined;
			}
			for (let order = sort; order; order = order.next) {
				if (fullTextFieldNames) assertRecordField(order.attribute);
				// a condition on the head can stand in for its definition
				if (order !== sort) assertSortAttribute(order.attribute);
				if (typeof order.attribute !== 'string') continue;
				const customIndex = indices[order.attribute]?.customIndex;
				if (customIndex?.exactDistance) customIndex.exactDistance(order, null);
			}
			let postOrdering;
			if (sort) {
				// TODO: Support index-assisted sorts of unions, which will require potentially recursively adding/modifying an order aligned condition and be able to recursively undo it if necessary
				if ((operator as any) !== 'or') {
					const attribute_name = sort.attribute;
					if (attribute_name == undefined) throw new ClientError('Sort requires an attribute');
					orderAlignedCondition = conditions.find(
						(condition) => flattenKey(condition.attribute as any) === flattenKey(attribute_name as any)
					);
					if (orderAlignedCondition) {
						// if there is a condition on the same attribute as the first sort, we can use it to align the sort
						// and avoid a sort operation
					} else {
						const attribute = findAttribute(attributes, attribute_name);
						if (!attribute)
							throw handleHDBError(
								new Error(),
								`${
									Array.isArray(attribute_name) ? (attribute_name as any).join('.') : attribute_name
								} is not a defined attribute`,
								404
							);
						if (attribute.indexed || attribute.isPrimaryKey) {
							// if it is indexed, we add a pseudo-condition to align with the natural sort order of the index.
							// the primary key has no secondary index, but the primary store is itself keyed in
							// primary-key order, so scanning it is already aligned with the sort
							orderAlignedCondition = syntheticOrderCondition = { ...sort, comparator: 'sort' };
							conditions.push(orderAlignedCondition);
						} else if (conditions.length === 0 && !target.allowFullScan)
							throw handleHDBError(
								new Error(),
								`${
									Array.isArray(attribute_name) ? (attribute_name as any).join('.') : attribute_name
								} is not indexed and not combined with any other conditions`,
								404
							);
					}
					if (orderAlignedCondition) {
						orderAlignedCondition.descending = Boolean(sort.descending);
						if (orderAlignedCondition.maxIndexLagMilliseconds === undefined)
							orderAlignedCondition.maxIndexLagMilliseconds = sort.maxIndexLagMilliseconds;
						if (orderAlignedCondition.waitForIndexMilliseconds === undefined)
							orderAlignedCondition.waitForIndexMilliseconds = sort.waitForIndexMilliseconds;
					}
				}
			}
			conditions = orderConditions(conditions, operator);
			if (sort) {
				if (
					orderAlignedCondition &&
					conditions[0] === orderAlignedCondition &&
					scansInAttributeOrder(TableResource, orderAlignedCondition)
				) {
					// The db index is providing the order for the first sort, may need post ordering next sort order
					if (sort.next) {
						postOrdering = {
							dbOrderedAttribute: sort.attribute,
							dbOrderedSort: sort,
							attribute: sort.next.attribute,
							descending: sort.next.descending,
							next: sort.next.next,
							target: (sort.next as any).target,
							distance: (sort.next as any).distance,
						};
					}
				} else {
					// if we had to add an aligned condition that isn't first, we remove it and do ordering later —
					// only the one we added; a caller's own condition on the sort attribute is still a filter
					const syntheticIndex = syntheticOrderCondition ? conditions.indexOf(syntheticOrderCondition) : -1;
					if (syntheticIndex >= 0) conditions.splice(syntheticIndex, 1);
					postOrdering = sort;
				}
			}
			const select = (effectiveSelect = includeFullTextHighlights
				? target.select === undefined
					? ['*', '$highlights']
					: selectRequestsProperty(target.select, '$highlights')
						? target.select
						: appendSelectProperty(target.select, '$highlights')
				: target.select);
			// Whether the caller supplied real filter conditions — read from the raw request, NOT the
			// planner-augmented `conditions` (which by now may carry a synthetic `sort` pseudo-condition and
			// injected full-scan condition). Used to pick the count-estimate source below.
			const hasUserConditions = Array.isArray(target.conditions) && target.conditions.length > 0;
			if (conditions.length === 0) {
				conditions = [{ attribute: primaryKey, comparator: 'greater_than', value: true }];
			}
			if (target.explain) {
				return {
					conditions,
					operator,
					postOrdering,
					selectApplied: Boolean(select),
				} as any;
			}
			// we mark the read transaction as in use (necessary for a stable read
			// transaction, and we really don't care if the
			// counts are done in the same read transaction because they are just estimates) until the search
			// results have been iterated and finished.
			// When the query opts out of a snapshot (`snapshot: false`, e.g. long-running analytics
			// scans), the read transaction reads against the latest committed data without pinning a
			// consistent snapshot, so the scan doesn't hold a snapshot that blocks compaction.
			const readTxn = txn.useReadTxn(target.snapshot === false);
			const readTxnGeneration = txn.readTxnGeneration;
			// The explicit row filter participates in query execution: it is pushed into HNSW
			// traversal for vector sorts, applied after conditions otherwise, and checked again after
			// cache/source materialization below. A policy error aborts the query instead of silently
			// returning a partial result set.
			const boundRowFilter = rowFilter
				? (record: any) => {
						const result = rowFilter(record, context as Context);
						if (typeof (result as any)?.then === 'function') {
							(result as any).then(undefined, () => {});
							throw new ClientError('rowFilter must be synchronous');
						}
						return Boolean(result);
					}
				: undefined;
			const recordAccess =
				boundRowFilter || typeof target.vectorFilter === 'function'
					? { rowFilter: boundRowFilter, vectorFilter: target.vectorFilter }
					: undefined;
			const closeScans: (() => void)[] = [];
			try {
				const coveredAttribute =
					select !== undefined &&
					!postOrdering &&
					!recordAccess &&
					(context as Context)?.replicateFrom !== false &&
					!residencyPolicy
						? coveredSelectAttribute(select)
						: undefined;
				const entries = executeConditions(
					conditions,
					operator,
					TableResource,
					readTxn,
					target,
					context,
					(results: any[], filters: Function[]) =>
						transformToEntries(results, select, context, readTxn, filters, closeScans),
					filtered,
					recordAccess,
					undefined,
					coveredAttribute === undefined ? undefined : { attribute: coveredAttribute, recordRead: recordCoveredRead }
				);
				const ensure_loaded = (target as any).ensureLoaded !== false;
				// The guards inside executeConditions evaluate the
				// LOCAL record, but on a caching table transformEntryForSelect may then revalidate an
				// expired/invalidated row from source and return a DIFFERENT record. The explicit row filter
				// must hold on the record actually returned, so it is re-checked
				// there, after materialization (the earlier evaluation stays as a prune that also bounds HNSW
				// traversal). vectorFilter and condition filters intentionally keep the local-record
				// semantics all query filters have on caching tables.
				//
				// A row that is past its TTL but not yet swept by the background eviction
				// scan is still physically present. A write that is about to overwrite it
				// anyway (e.g. the SQL engine locating UPDATE/DELETE targets) needs to see
				// it as a match — the same leniency a direct by-id put/patch already gets,
				// since those never run the ensureLoaded-gated freshness check this transform
				// otherwise applies unconditionally to every read.
				const includeExpired = (target as any).includeExpired === true;
				const transformToRecord = (this.constructor as typeof TableResource).transformEntryForSelect(
					select,
					context,
					readTxn,
					filtered,
					ensure_loaded,
					true,
					boundRowFilter,
					includeExpired,
					postOrdering
				);
				let results = TableResource.transformToOrderedSelect(
					entries,
					select,
					postOrdering,
					context,
					readTxn,
					transformToRecord,
					true,
					closeScans
				);
				const offset = target.offset || 0;
				const end = target.limit !== undefined ? offset + (target.limit as number) : undefined;
				// `Prefer: count=` (REST pagination): materialize the requested page and attach a total record
				// count so the HTTP layer can emit a Content-Range. `exact` drains the full matched set once,
				// windowing the page in the same pass; `estimated` returns just the page plus a cheap planner/
				// table estimate. Opt-in only — the default streaming path below is untouched.
				const pageLimit = target.limit as number;
				if (countPageApplies(target)) {
					const wantExact = target.count === 'exact';
					const pageEnd = offset + pageLimit;
					const countStart = performance.now();
					// A custom-index (vector/HNSW) traversal returns a bounded, approximate candidate set whose size is
					// chosen from `minResults` (offset + limit), so `scanned` over it tracks the requested page size, not
					// the true match count — the same query at limit(5) vs limit(200) would otherwise advertise two
					// different `count=exact` totals. Any query whose execution touches a custom index is affected: a
					// custom-index sort (its aligned pseudo-condition lands in `conditions`), a custom-index threshold
					// filter (an HNSW `lt`/`le` is the same minResults-widened traversal as a sort), or an opaque vector
					// filter. Report the total as unavailable for those rather than advertising it as count=exact
					// (mirroring how the estimated branch below bails to null for an opaque row/vector filter). A vector
					// sort applied as in-memory post-ordering leaves no custom-index condition here and stays exact.
					const touchesCustomIndex = (conds: any[], table: any = TableResource): boolean =>
						conds.some((c: any) => {
							if (!c) return false;
							if (isRelationshipGroup(c)) {
								let related = table;
								for (const hop of [].concat(c.attribute))
									related = related?.propertyResolvers?.[hop]?.definition?.tableClass;
								return Boolean(related) && touchesCustomIndex(c.conditions, related);
							}
							if (c.conditions) return touchesCustomIndex(c.conditions, table);
							const attr = Array.isArray(c.attribute) ? c.attribute[0] : (c.attribute ?? c[0]);
							if (typeof attr !== 'string') return false;
							return fullTextComparatorMode(c.comparator)
								? Boolean(table.fullTextQueryIndexes?.[attr]?.customIndex)
								: Boolean(table.indices?.[attr]?.customIndex);
						});
					const approximateResultSet = typeof target.vectorFilter === 'function' || touchesCustomIndex(conditions);
					return (async () => {
						const page: any = [];
						let scanned = 0;
						let exact = true;
						const budget = results[CHECKS_BUDGET] ? undefined : new EventLoopBudget();
						try {
							for await (const record of results) {
								if (scanned >= offset && scanned < pageEnd) page.push(record);
								scanned++;
								const pause = budget?.pause();
								if (pause) await pause;
								// The page window [offset, pageEnd) is always collected in full first — the guardrail
								// only ever abandons the running TOTAL, never truncates the page body.
								if (scanned >= pageEnd) {
									// `estimated` needs nothing past the page; an approximate (vector) exact total is going to
									// be reported unavailable anyway, so don't drain its tail for a number we won't publish.
									if (!wantExact || approximateResultSet) break;
									// `exact` keeps counting the tail, bounded by a row cap AND a time budget so a
									// large match set can't turn a bounded page fetch into an unbounded scan.
									if (scanned > MAX_EXACT_COUNT_SCAN || performance.now() - countStart > MAX_EXACT_COUNT_MS) {
										exact = false;
										break;
									}
								}
							}
						} finally {
							// Count pages have no streaming onDone consumer to release their cursors.
							try {
								(transformToRecord as any).return?.();
							} finally {
								try {
									if (readTxn) txn.doneReadTxn(readTxnGeneration);
								} finally {
									releaseRelatedLeases(filtered);
								}
							}
						}
						let total: number | null;
						if (wantExact) {
							// `scanned` is only an authoritative total when the iteration was exhaustive and deterministic;
							// an approximate (vector/HNSW) result set is neither, so report the total as unavailable.
							total = exact && !approximateResultSet ? scanned : null;
						} else if (boundRowFilter || typeof target.vectorFilter === 'function') {
							// An opaque row/vector filter shapes the result but isn't reflected in the index/condition
							// estimate; guessing would both mislead and disclose cardinality the filter hides.
							total = null;
						} else if (!hasUserConditions) {
							total = estimatedEntryCount(primaryStore);
						} else {
							// Estimate from the real conditions only — drop the planner's synthetic `sort`
							// pseudo-condition, which otherwise contributes a bogus (entryCount/2) cardinality.
							const est = estimateCondition(TableResource)({
								conditions: conditions.filter((c: any) => c.comparator !== 'sort'),
								operator: operator ? String(operator).toLowerCase() : 'and',
							});
							total = isFinite(est) ? Math.round(est) : null;
						}
						// For an estimate, never report a total below the last row actually returned — keeps the
						// Content-Range valid (start-end/total) when an estimate undershoots a non-empty page.
						// Exact totals are authoritative (and an empty page past the end must not be clamped up).
						if (!wantExact && total != null && page.length > 0 && total < offset + page.length) {
							total = offset + page.length;
						}
						page.recordCount = total;
						page.recordCountExact = wantExact && exact && !approximateResultSet;
						page.selectApplied = true;
						page.getColumns = getColumns;
						return page;
					})() as any;
				}
				// apply any offset/limit after all the sorting and filtering
				if (target.offset || target.limit !== undefined) {
					const checked = results[CHECKS_BUDGET];
					results = results.slice(offset, end);
					if (checked) results[CHECKS_BUDGET] = true;
				}
				results.onDone = () => {
					results.onDone = null; // ensure that it isn't called twice
					for (const closeScan of closeScans) closeScan();
					try {
						(transformToRecord as any).return?.();
						txn.unregisterReadIterator(results);
						if (readTxn) txn.doneReadTxn(readTxnGeneration);
					} finally {
						releaseRelatedLeases(filtered);
					}
				};
				// Recorded ownership: if the request dies before anything consumes these results, the
				// transaction closes them itself rather than leaving its read snapshot pinned.
				txn.registerReadIterator(results);
				results.selectApplied = true;
				results.getColumns = getColumns;
				return results;
			} catch (error) {
				try {
					if (readTxn) txn.doneReadTxn(readTxnGeneration);
				} finally {
					releaseRelatedLeases(filtered);
				}
				throw error;
			}
		}
		static _prepareRelationshipSelection(
			attribute,
			context,
			filtered?,
			ensureLoaded = true
		): (record: any, entry?: any, isSync?: boolean) => any {
			if (attribute.conditions !== undefined && !Array.isArray(attribute.conditions))
				throw new ClientError('Nested conditions must be an array');
			const resolver = propertyResolvers[attribute.name];
			const targetTable = resolver.definition.tableClass;
			// the related records are read from the store directly, past the related table's @rowAccess scope
			if (targetTable.rowAccess && targetTable._rowScope(context, 'read') !== true)
				throw new AccessViolation(context?.user);
			targetTable._refuseScopedConditionPaths(attribute.conditions ?? [], attribute.sort, context);
			const offset = attribute.offset ?? 0;
			const limit = attribute.limit ?? Infinity;
			if (
				!Number.isSafeInteger(offset) ||
				offset < 0 ||
				(attribute.limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))
			)
				throw new ClientError('Nested limit and offset must be non-negative safe integers');
			const childFiltered = Object.assign(Object.create(null), relationshipRestriction(filtered, attribute.name));
			const rejectUnsupported = (conditions) => {
				for (const condition of conditions) {
					if (condition.conditions) rejectUnsupported(condition.conditions);
					else if (fullTextComparatorMode(condition.comparator))
						throw new ClientError('Full-text predicates are not supported in relationship selections');
				}
			};
			rejectUnsupported(attribute.conditions || []);
			const conditions = targetTable._prepareQueryConditions(
				cloneConditions(attribute.conditions || []),
				attribute.operator,
				attribute,
				context,
				true
			).conditions;
			for (let sort = typeof attribute.sort === 'object' && attribute.sort; sort; sort = sort.next)
				targetTable._assertNestedReadAccess(sort.attribute, context, attribute);
			const predicate = conditions.length
				? compileConditions(conditions, attribute.operator, targetTable, context, Object.create(null))
				: undefined;
			const plural = Boolean(resolver.to || attributes.find((item) => item.name === attribute.name)?.elements);
			if (limit === 0)
				return (record) => {
					if (resolver.from && !resolver.to && record[resolver.from] == null) return record[resolver.from];
					return plural ? [] : undefined;
				};
			let transform;
			let offsetGuard;
			let transformReadTxn;
			const active = new Set<() => void>();
			let selectionStopped = false;
			let candidateBudget: EventLoopBudget;
			const relationshipSelection = (record, entry?, isSync = false) => {
				if (selectionStopped) return undefined;
				const filterMap: any = relationshipRestriction(filtered, attribute.name);
				const readsKeys =
					!isSync && (filterMap ? !filterMap.hasMappings && resolver.toMany : Boolean(resolver.resolveKeys));
				let value;
				if (filterMap?.hasMappings) {
					const key = resolver.from ? record[resolver.from] : flattenKey(entry?.key ?? record[primaryKey]);
					value = filterMap.get(key) || [];
				} else if (filterMap) value = filterMap.fromRecord?.(record, isSync);
				else if (readsKeys) value = resolver.resolveKeys(record, context);
				else value = resolver(record, context, entry, true, undefined, undefined, true);
				return when(value, (value) => {
					if (selectionStopped) return undefined;
					if (value == null) return value;
					const many = readsKeys
						? resolver.toMany
						: Array.isArray(value) ||
							typeof value[Symbol.iterator] === 'function' ||
							typeof value[Symbol.asyncIterator] === 'function';
					const readTxn = targetTable._readTxnForContext(context);
					const source = readsKeys
						? new ExtendedIterable(many ? value : [value]).map((key) =>
								when(targetTable.primaryStore.getEntry(key, { transaction: readTxn, async: true }), freezeRelatedEntry)
							)
						: many
							? value
							: [value];
					const skipMissing = readsKeys && resolver.filterMissing;
					let candidates = new ExtendedIterable();
					candidates.iterate = (options) => {
						const sourceIterator =
							options?.async && source[Symbol.asyncIterator]
								? source[Symbol.asyncIterator]()
								: source[Symbol.iterator]();
						let ended = false;
						return {
							next: () => (stopped || ended ? { done: true } : sourceIterator.next()),
							return: () => {
								if (ended) return { done: true };
								return when(sourceIterator.return?.() || { done: true }, (result) => {
									ended = true;
									return result;
								});
							},
						};
					};
					const readOptions = isSync ? { transaction: readTxn } : { transaction: readTxn, async: true };
					const checkActive = getReadTransactionGuard(readTxn);
					const matchCandidate = predicate && (isSync ? predicate : (predicate.maybeAsync ?? predicate));
					const readCandidate = (pending) =>
						when(pending, (candidate) => {
							if (stopped) return SKIP;
							// a candidate that settled later reads on a snapshot that may have retired meanwhile
							if (pending !== candidate) checkActive?.();
							if (candidate == null) return predicate || skipMissing ? SKIP : candidate;
							const entry =
								typeof candidate === 'object' && candidate.key !== undefined
									? candidate
									: when(targetTable.primaryStore.getEntry(candidate, readOptions), freezeRelatedEntry);
							if (!predicate) return entry;
							return when(entry, (entry) => {
								if (stopped || !entry?.value) return SKIP;
								checkActive?.();
								return when(matchCandidate(entry.value, entry), (matches) => {
									if (!matches || stopped) return SKIP;
									checkActive?.();
									return entry;
								});
							});
						});
					const budget = isSync ? undefined : (candidateBudget ??= new EventLoopBudget());
					candidates = candidates.map((candidate) => {
						const pause = budget?.pause();
						if (!pause) return readCandidate(candidate);
						// a pending read held across the pause must not reject unobserved if the scan stops meanwhile
						observePending(candidate);
						return pause.then(() => {
							if (stopped) return SKIP;
							checkActive?.();
							return readCandidate(candidate);
						});
					});
					if (budget) candidates[CHECKS_BUDGET] = true;
					let select = attribute.select || (Array.isArray(attribute) ? attribute : undefined);
					const sort = typeof attribute.sort === 'object' && attribute.sort;
					let nestedSort = false;
					for (let order = sort; order; order = order.next) nestedSort ||= Array.isArray(order.attribute);
					if (nestedSort) select = copySelection(select);
					const ordered = targetTable.transformToOrderedSelect(
						candidates,
						select,
						sort,
						context,
						readTxn,
						(entry) => entry
					);
					if (!transform || transformReadTxn !== readTxn || nestedSort) {
						transform = targetTable.transformEntryForSelect(
							select,
							context,
							readTxn,
							childFiltered,
							ensureLoaded,
							Boolean(predicate),
							predicate
						);
						offsetGuard =
							predicate && offset
								? targetTable.transformEntryForSelect(
										undefined,
										context,
										readTxn,
										undefined,
										ensureLoaded,
										true,
										predicate
									)
								: undefined;
						transformReadTxn = readTxn;
					}
					const projectEntry = transform;
					const checkOffsetEntry = offsetGuard;
					const iterator = ordered[isSync ? Symbol.iterator : Symbol.asyncIterator]();
					const results = [];
					const txn = txnForContext(context);
					let stopped = false;
					let closed = false;
					let closing;
					const close = () => {
						stopped = true;
						if (closed) return;
						if (closing) return closing;
						const complete = () => {
							closed = true;
							active.delete(owned.onDone);
							txn.unregisterReadIterator(owned);
						};
						const failed = (error) => {
							closing = undefined;
							txn.registerReadIterator(owned);
							throw error;
						};
						try {
							const returned = iterator.return?.();
							if (typeof returned?.then === 'function') return (closing = returned.then(complete, failed));
							complete();
						} catch (error) {
							return failed(error);
						}
					};
					const owned = {
						onDone: () => {
							(projectEntry as any).return?.();
							(checkOffsetEntry as any)?.return?.();
							const completion = close();
							if (typeof completion?.catch === 'function')
								completion.catch((error) => logger.warn?.('Failed to close a nested relationship iterator', error));
						},
					};
					active.add(owned.onDone);
					txn.registerReadIterator(owned);
					let skipped = 0;
					const finish = () => when(close(), () => (many ? results : results[0]));
					const fail = (error) => {
						const rethrow = () => {
							throw error;
						};
						let completion;
						try {
							completion = close();
						} catch {
							throw error;
						}
						if (typeof completion?.then === 'function') return completion.then(rethrow, rethrow);
						throw error;
					};
					const advance = () => {
						if (stopped) return finish();
						try {
							return consume(iterator.next());
						} catch (error) {
							return fail(error);
						}
					};
					const consume = (iteration) => {
						try {
							if (typeof iteration?.then === 'function') return iteration.then(consume, fail);
							while (!iteration.done && !stopped) {
								if (skipped < offset) {
									const checked = checkOffsetEntry
										? checkOffsetEntry.call({ isSync }, iteration.value)
										: iteration.value;
									if (typeof checked?.then === 'function')
										return checked.then((value) => {
											if (stopped) return finish();
											if (value !== SKIP) skipped++;
											return advance();
										}, fail);
									if (checked !== SKIP) skipped++;
								} else {
									const projected = projectEntry.call({ isSync }, iteration.value);
									if (typeof projected?.then === 'function')
										return projected.then((value) => {
											if (stopped) return finish();
											if (value !== SKIP) results.push(value);
											return results.length >= limit ? finish() : advance();
										}, fail);
									if (projected !== SKIP) results.push(projected);
									if (results.length >= limit) return finish();
								}
								iteration = iterator.next();
								if (typeof iteration?.then === 'function') return iteration.then(consume, fail);
							}
							return finish();
						} catch (error) {
							return fail(error);
						}
					};
					return advance();
				});
			};
			(relationshipSelection as any).return = () => {
				selectionStopped = true;
				for (const close of [...active]) {
					try {
						close();
					} catch (error) {
						logger.warn?.('Failed to close a nested relationship iterator', error);
					}
				}
			};
			return relationshipSelection;
		}
		static _assertNestedReadAccess(name, context, target) {
			if (!target.checkPermission) return;
			if (TableResource._readDenial(Array.isArray(name) ? name : [name ?? primaryKey], context?.user, target))
				throw new AccessViolation(context?.user);
		}
		static _prepareQueryConditions(conditions, operator, target, context, nested = false) {
			validateFullTextScoringOptions(target);
			let includeFullTextHighlights = false;
			const QueryError = nested ? ClientError : Error;
			function prepareConditions(conditions: any[], operator: string) {
				// some validation:
				switch (operator) {
					case 'and':
					case undefined:
						if (conditions.length < 1) throw new QueryError('An "and" operator requires at least one condition');
						break;
					case 'or':
						if (conditions.length < 2) throw new QueryError('An "or" operator requires at least two conditions');
						break;
					default:
						throw new QueryError('Invalid operator ' + operator);
				}
				for (let index = 0; index < conditions.length; index++) {
					const condition = conditions[index];
					if (isRelationshipGroup(condition)) {
						const prepared = prepareRelationshipGroup(condition);
						if (prepared.attribute === undefined && operator !== 'or' && prepared.operator !== 'or') {
							conditions.splice(index, 1, ...prepared.conditions);
							index += prepared.conditions.length - 1;
						} else conditions[index] = prepared;
						continue;
					}
					if (condition.conditions) {
						validateFullTextFuzzyOptions(condition);
						validateFullTextScoringOptions(condition);
						condition.conditions = prepareConditions(condition.conditions, condition.operator);
						continue;
					}
					// Normalize `not_X` comparator forms passed in via structured queries.
					// The REST parser already does this, but programmatic callers may
					// pass `not_in`, `not_starts_with`, etc. directly.
					if (condition.comparator) {
						const resolved = resolveComparator(condition.comparator);
						if (resolved.negated) {
							condition.comparator = resolved.comparator;
							condition.negated = true;
						}
					}
					const attribute_name = condition[0] ?? condition.attribute;
					if (nested) TableResource._assertNestedReadAccess(attribute_name, context, target);
					const fullTextMode =
						TableResource.fullTextIndexes.length > 0 ||
						Array.isArray(attribute_name) ||
						(typeof attribute_name === 'string' && fullTextFieldNames?.has(attribute_name))
							? fullTextComparatorMode(condition.comparator)
							: undefined;
					if (!fullTextMode && (fullTextFieldNames || hasRelationships)) assertFullTextRecordField(attribute_name);
					const fullTextDefinition =
						fullTextMode && typeof attribute_name === 'string'
							? TableResource.fullTextIndexes.find((definition) => definition.name === attribute_name)
							: undefined;
					validateFullTextFuzzyOptions(condition, fullTextMode);
					validateFullTextScoringOptions(condition, fullTextMode);
					if (fullTextMode && Array.isArray(attribute_name))
						throw new ClientError('Full-text predicates must directly name an index on the queried table', 400);
					if (fullTextMode && !fullTextDefinition) throwUnknownFullTextIndex(context, target, attribute_name);
					if (fullTextDefinition) {
						let sourceNames = validateFullTextLeaf(condition, fullTextMode, context, target, fullTextDefinition);
						let defaultFields: string[] | undefined;
						if (condition.should)
							condition.should = condition.should.map((clause) => {
								sourceNames = validateFullTextLeaf(
									clause,
									fullTextComparatorMode(clause.comparator),
									context,
									target,
									fullTextDefinition,
									sourceNames
								);
								return {
									...clause,
									fields: clause.fields
										? [...clause.fields]
										: defaultFields
											? defaultFields.slice()
											: (defaultFields = fullTextDefinition.fields.map(({ name }) => name)),
								};
							});
						condition.includeHighlights =
							condition.includeHighlights === true || selectRequestsProperty(target.select, '$highlights');
						if (condition.includeHighlights && !fullTextDefinition.highlighting)
							throw new ClientError(`Full-text index '${attribute_name}' does not enable highlighting`, 400);
						if (!TableResource.fullTextQueryIndexes[attribute_name]?.customIndex)
							throw new IndexRebuildingError(`Full-text index '${attribute_name}' is not ready`);
						includeFullTextHighlights ||= condition.includeHighlights;
						continue;
					}
					const leafAttribute =
						attribute_name == null ? primaryKeyAttribute : findAttribute(attributes, attribute_name);
					let attribute = leafAttribute;
					if (!attribute && Array.isArray(attribute_name) && attribute_name.length > 1) {
						// Plain JSON nested path: the leaf may not be declared in the
						// schema. Fall back to the root attribute so we can validate
						// existence without requiring the inner structure to be typed.
						attribute = findAttribute(attributes, attribute_name[0]);
					}
					if (!attribute) {
						if (attribute_name != null && !target.allowConditionsOnDynamicAttributes)
							throw handleHDBError(new Error(), `${attribute_name} is not a defined attribute`, 404);
					} else if (leafAttribute && condition.target === undefined && !condition[SQL_VALUE]) {
						if (condition[1] === undefined)
							condition.value = coerceConditionValue(condition.value, condition.comparator, leafAttribute);
						else condition[1] = coerceConditionValue(condition[1], condition.comparator, leafAttribute);
					}
					if (condition.chainedConditions) {
						if (condition.operator === 'or')
							throw new ClientError('Chaining a condition with |= is not supported, use | with the attribute name');
						if (condition.operator && condition.operator !== 'and')
							throw new ClientError(`Unknown chained condition operator ${condition.operator}`);
						if (condition.chainedConditions.length !== 1)
							throw new ClientError('Chaining more than one condition onto a condition is not supported');
						const chained = condition.chainedConditions[0];
						const conditionComparator = ALTERNATE_COMPARATOR_NAMES[condition.comparator] || condition.comparator;
						const chainedComparator = ALTERNATE_COMPARATOR_NAMES[chained.comparator] || chained.comparator;
						const chainedIsLower = chainedComparator === 'gt' || chainedComparator === 'ge';
						const lowerComparator = chainedIsLower ? chainedComparator : conditionComparator;
						const upperComparator = chainedIsLower ? conditionComparator : chainedComparator;
						if (
							(lowerComparator !== 'gt' && lowerComparator !== 'ge') ||
							(upperComparator !== 'lt' && upperComparator !== 'le')
						) {
							throw new ClientError(
								'Invalid chained condition, only a greater than and a less than condition can be chained together'
							);
						}
						// chained children are shared with the caller (cloneConditions), so convert into locals
						const primaryValue = condition[1] === undefined ? condition.value : condition[1];
						const chainedRawValue = chained[1] === undefined ? chained.value : chained[1];
						const chainedValue =
							leafAttribute && condition.target === undefined && chained.target === undefined
								? coerceConditionValue(chainedRawValue, chained.comparator, leafAttribute)
								: chainedRawValue;
						condition.comparator = (lowerComparator + upperComparator) as any;
						condition.value = chainedIsLower ? [chainedValue, primaryValue] : [primaryValue, chainedValue];
						if (condition[1] !== undefined) condition[1] = condition.value;
					}
				}
				return conditions;
			}
			function prepareRelationshipGroup(group: any) {
				validateFullTextScoringOptions(group);
				const attributeName = group.attribute;
				const path = Array.isArray(attributeName) ? attributeName : [attributeName];
				const label = path.join('.');
				if (group.comparator !== undefined || (group.value ?? group[1]) !== undefined || group.negated)
					throw new ClientError(`${label}[...] takes conditions, not a comparator, value or negation`, 400);
				if (!Array.isArray(group.conditions) || group.conditions.length === 0)
					throw new ClientError(`${label}[...] requires at least one condition`, 400);
				const relationship = findAttribute(attributes, path[0]);
				const relatedTable = relationship?.relationship
					? relationship.definition?.tableClass || relationship.elements?.definition?.tableClass
					: undefined;
				if (!relatedTable) throw new ClientError(`${label}[...] requires a relationship attribute`, 400);
				if (nested) TableResource._assertNestedReadAccess(path, context, target);
				rejectFullTextInGroup(group.conditions);
				// a path's earlier hops are existential, so `a.b[...]` is `a[b[...]]`
				const inner =
					path.length > 1
						? [{ attribute: path.slice(1), operator: group.operator, conditions: group.conditions }]
						: group.conditions;
				const prepared = relatedTable._prepareQueryConditions(
					inner,
					path.length > 1 ? undefined : group.operator,
					target,
					context,
					true
				).conditions;
				const operator = path.length > 1 ? undefined : group.operator;
				if (!relationship.elements)
					return {
						operator,
						conditions: prepared.map((condition) => throughRelationship(condition, path[0], relatedTable.primaryKey)),
					};
				return {
					attribute: [path[0]],
					operator,
					conditions: operator === 'or' ? prepared : prepared.flatMap(flattenAnd),
				};
			}
			function flattenAnd(condition: any) {
				return condition.conditions && !isRelationshipGroup(condition) && condition.operator !== 'or'
					? condition.conditions.flatMap(flattenAnd)
					: [condition];
			}
			function throughRelationship(condition: any, name: string, relatedKey: string) {
				if (isRelationshipGroup(condition)) {
					return { ...condition, attribute: [name].concat(condition.attribute) };
				}
				if (condition.conditions)
					return {
						...condition,
						conditions: condition.conditions.map((child) => throughRelationship(child, name, relatedKey)),
					};
				const attribute = condition[0] ?? condition.attribute;
				const copy = { ...condition, value: condition[1] === undefined ? condition.value : condition[1] };
				delete copy[0];
				delete copy[1];
				copy.attribute = [
					name,
					...(attribute == null ? [relatedKey] : Array.isArray(attribute) ? attribute : [attribute]),
				];
				return copy;
			}
			function rejectFullTextInGroup(conditions: any[]) {
				for (const condition of conditions) {
					if (condition.conditions) rejectFullTextInGroup(condition.conditions);
					else if (fullTextComparatorMode(condition.comparator))
						throw new ClientError('Full-text predicates must directly name an index on the queried table', 400);
				}
			}
			return {
				conditions: conditions.length > 0 || operator ? prepareConditions(conditions, operator) : conditions,
				includeFullTextHighlights,
			};
		}
		/**
		 * This is responsible for ordering and select()ing the attributes/properties from returned entries
		 * @param select
		 * @param context
		 * @param filtered
		 * @param ensure_loaded
		 * @param canSkip
		 * @returns
		 */
		static transformToOrderedSelect(
			entries: any[],
			select: (string | SubSelect)[],
			sort: Sort,
			context: Context,
			readTxn: any,
			transformToRecord: Function,
			canSkip = false,
			searchCloseScans?: (() => void)[]
		) {
			let results = new ExtendedIterable();
			if (sort) {
				const skipInvalidated = canSkip && context?.replicateFrom === false;
				// there might be some situations where we don't need to transform to entries for sorting, not sure
				const closeScans: (() => void)[] = searchCloseScans ?? [];
				entries = transformToEntries(entries, select, context, readTxn, null, closeScans);
				// Sort keys are resolved as entries are collected, so comparison never dereferences a record: a
				// cached entry holds its record only weakly, and a re-read per comparison is what this avoids.
				const clauses: Sort[] = [];
				for (let order = sort; order; order = order.next) {
					clauses.push(order);
					// a primary key never ties, so a later clause cannot change the order
					if (isPrimaryKeyAttribute(order.attribute)) break;
				}
				const clauseCount = clauses.length;
				const prepareForSort = sortReadsRecord(clauses) ? (transformToRecord as any).prepareForSort : undefined;
				// if we are doing post-ordering, we need to get records first, then sort them
				results.iterate = function (options: { async: boolean }) {
					let ordered: any[];
					let orderedKeys: any[][];
					let sortedPositions: number[];
					let sortedIndex: number;
					const dbIterator =
						options?.async && entries[Symbol.asyncIterator]
							? entries[Symbol.asyncIterator]()
							: entries[Symbol.iterator]();
					let dbDone: boolean;
					let closed = false;
					// A released read snapshot ends the scan the way a range read over it does: RocksDB's guard
					// throws the expired-snapshot error (teardown runs onDone() without returning this iterator),
					// and an LMDB transaction reports isDone
					const checkActive = getReadTransactionGuard(readTxn);
					const stopped = () => {
						if (closed) return true;
						checkActive?.();
						return readTxn?.isDone;
					};
					const dbOrderedAttribute = (sort as any).dbOrderedAttribute;
					let enqueuedEntryForNextGroup: any;
					let lastGroupingValue: any;
					let firstEntry = true;
					function collect(entry): Promise<unknown> | undefined {
						if (prepareForSort && entry.metadataFlags & (INVALIDATED | EVICTED)) {
							const prepared = prepareForSort(entry);
							// the read can close during the reload, or synchronously from a stale-while-revalidate hook
							if (prepared?.then) return prepared.then((prepared) => (stopped() ? undefined : collectKeys(prepared)));
							return stopped() ? undefined : collectKeys(prepared);
						}
						return collectKeys(entry);
					}
					function collectKeys(entry): Promise<unknown> | undefined {
						if (entry === SKIP) return;
						ordered.push(entry);
						let pending: Promise<void>[];
						try {
							for (let i = 0; i < clauseCount; i++) {
								const clause = clauses[i];
								const keys = orderedKeys[i];
								const value = getAttributeValue(entry, clause.attribute, context, clause, stopped);
								if (value?.then) {
									const position = keys.push(undefined) - 1;
									(pending ??= []).push(
										value.then((value) => {
											keys[position] = convertToComparableKeys(value);
										})
									);
								} else keys.push(convertToComparableKeys(value));
							}
						} catch (error) {
							if (pending) Promise.all(pending).catch(() => {});
							throw error;
						}
						if (pending) return Promise.all(pending);
					}
					function comparePositions(positionA: number, positionB: number): number {
						for (let i = 0; i < clauseCount; i++) {
							const keys = orderedKeys[i];
							const diff = clauses[i].descending
								? compareKeys(keys[positionB], keys[positionA])
								: compareKeys(keys[positionA], keys[positionB]);
							if (diff !== 0) return diff;
						}
						return 0;
					}
					function nextSorted(): IteratorResult<any> {
						if (sortedIndex < sortedPositions.length)
							return { done: false, value: ordered[sortedPositions[sortedIndex++]] };
						return { done: true, value: undefined };
					}
					const budget = options?.async ? new EventLoopBudget() : undefined;
					const collectionChecks = !entries[CHECKS_BUDGET];
					return {
						async next() {
							try {
								for (;;) {
									const pause = budget?.pause();
									if (pause) await pause;
									if (stopped()) return { done: true, value: undefined };
									let iteration: IteratorResult<any>;
									if (sortedPositions) {
										iteration = nextSorted();
										if (iteration.done) {
											if (dbDone) {
												if (results.onDone) results.onDone();
												return iteration;
											}
										} else {
											const value = await transformToRecord.call(this, iteration.value);
											if (stopped()) return { done: true, value: undefined };
											if (value !== SKIP) return { value };
											continue;
										}
									}
									ordered = [];
									orderedKeys = [];
									for (let i = 0; i < clauseCount; i++) orderedKeys.push([]);
									if (enqueuedEntryForNextGroup) {
										const collecting = collect(enqueuedEntryForNextGroup);
										if (collecting) await collecting;
									}
									// need to load all the entries into ordered
									do {
										if (collectionChecks) {
											const pause = budget?.pause();
											if (pause) await pause;
										}
										if (stopped()) return { done: true, value: undefined };
										iteration = await dbIterator.next();
										if (stopped()) return { done: true, value: undefined };
										if (iteration.done) {
											dbDone = true;
											if (!ordered.length) {
												if (results.onDone) results.onDone();
												return iteration;
											} else break;
										} else {
											let entry = iteration.value;
											if (entry?.then) {
												entry = await entry;
												if (stopped()) return { done: true, value: undefined };
											}
											if (entry === SKIP) continue;
											if (skipInvalidated && entry?.metadataFlags & INVALIDATED) continue;
											// if the index has already provided the first order of sorting, we only need to sort
											// within each grouping
											if (dbOrderedAttribute) {
												let groupingValue = getAttributeValue(
													entry,
													dbOrderedAttribute,
													context,
													(sort as any).dbOrderedSort,
													stopped
												);
												if (groupingValue?.then) {
													groupingValue = await groupingValue;
													if (stopped()) return { done: true, value: undefined };
												}
												if (firstEntry) {
													firstEntry = false;
													lastGroupingValue = groupingValue;
												} else if (groupingValue !== lastGroupingValue) {
													lastGroupingValue = groupingValue;
													enqueuedEntryForNextGroup = entry;
													break;
												}
											}
											const collecting = collect(entry);
											if (collecting) await collecting;
										}
									} while (true);
									if (stopped()) return { done: true, value: undefined };
									if ((sort as any).isGrouped) {
										// TODO: Return grouped results
									}
									sortedPositions = [];
									for (let i = 0; i < ordered.length; i++) sortedPositions.push(i);
									sortedPositions.sort(comparePositions);
									sortedIndex = 0;
									const afterSort = ordered.length > LONG_SORT_ROWS ? budget?.pauseNow() : undefined;
									if (afterSort) {
										await afterSort;
										if (stopped()) return { done: true, value: undefined };
									}
									iteration = nextSorted();
									if (!iteration.done) {
										const value = await transformToRecord.call(this, iteration.value);
										if (stopped()) return { done: true, value: undefined };
										if (value !== SKIP) return { value };
										continue;
									}
									if (!dbDone) continue;
									if (results.onDone) results.onDone();
									return iteration;
								}
							} catch (error) {
								// a rejected next() is never followed by return(), so close the range iterator here
								if (!dbDone && !closed) {
									closed = true;
									try {
										dbIterator.return?.()?.catch?.(() => {});
									} catch {}
								}
								throw error;
							}
						},
						return() {
							closed = true;
							for (const closeScan of closeScans) closeScan();
							if (results.onDone) results.onDone();
							return dbIterator.return?.() ?? { done: true, value: undefined };
						},
						throw(error) {
							closed = true;
							for (const closeScan of closeScans) closeScan();
							if (results.onDone) results.onDone();
							if (dbIterator.throw) return dbIterator.throw(error);
							throw error;
						},
					};
				};
				const applySortingOnSelect = (sort) => {
					if (typeof select === 'object' && Array.isArray(sort.attribute)) {
						for (let i = 0; i < select.length; i++) {
							const column = select[i];
							let columnSort;
							if ((column as any).name === sort.attribute[0]) {
								columnSort = (column as any).sort || ((column as any).sort = {});
								while (columnSort.next) columnSort = columnSort.next;
								columnSort.attribute = sort.attribute.slice(1);
								columnSort.descending = sort.descending;
							} else if (column === sort.attribute[0]) {
								select[i] = columnSort = {
									name: column,
									sort: {
										attribute: sort.attribute.slice(1),
										descending: sort.descending,
									},
								} as any;
							}
						}
					}
					if (sort.next) applySortingOnSelect(sort.next);
				};
				applySortingOnSelect(sort);
			} else {
				results.iterate = (options: { async: boolean }) => {
					if (options?.async && entries[Symbol.asyncIterator]) return entries[Symbol.asyncIterator]();
					else return entries[Symbol.iterator]();
				};
				let budget: EventLoopBudget;
				let checkActive: (() => void) | undefined;
				const checked = Boolean(entries[CHECKS_BUDGET]);
				results = results.map(function transformEntry(entry) {
					if (!checked && !this?.isSync) {
						const pause = (budget ??= new EventLoopBudget()).pause();
						if (pause) {
							checkActive ??= getReadTransactionGuard(readTxn) ?? (() => {});
							return pause.then(() => {
								checkActive();
								return transformEntry.call(this, entry);
							});
						}
					}
					try {
						// because this is a part of a stream of results, we will often be continuing to iterate over the results when there are errors,
						// but to improve the legibility of the error, we attach the primary key to the error
						const result = transformToRecord.call(this, entry);
						// if it is a catchable thenable (promise)
						if (typeof result?.catch === 'function')
							return result.catch((error) => {
								error.partialObject = { [primaryKey]: entry?.key ?? entry };
								throw error;
							});
						return result;
					} catch (error) {
						error.partialObject = { [primaryKey]: entry?.key ?? entry };
						throw error;
					}
				});
			}
			results[CHECKS_BUDGET] = true;
			return results;
		}
		/**
		 * This is responsible for select()ing the attributes/properties from returned entries
		 * @param select
		 * @param context
		 * @param filtered
		 * @param ensure_loaded
		 * @param canSkip
		 * @param rowFilter explicit row predicate applied to the record actually being
		 * returned — i.e. AFTER any caching-source revalidation replaces a stale local copy — so an
		 * authorization verdict can't be made on bytes that differ from what the caller receives.
		 * @param includeExpired when true, a row past its TTL but not yet swept is treated as a live
		 * match rather than gone (used by the SQL engine's UPDATE/DELETE row-finder).
		 * @param sort post-ordering owned by this selection
		 * @returns
		 */
		static transformEntryForSelect(
			select,
			context,
			readTxn,
			filtered,
			ensure_loaded?,
			canSkip?,
			rowFilter?,
			includeExpired?,
			sort?
		) {
			let checkLoaded;
			if (
				ensure_loaded &&
				(hasSourceGet || sourceLoad) &&
				// determine if we need to fully loading the records ahead of time, this is why we would not need to load the full record:
				!(typeof select === 'string' ? [select] : Array.isArray(select) ? select : null)?.every((attribute) => {
					let attribute_name;
					if (typeof attribute === 'object') {
						attribute_name = attribute.name;
					} else attribute_name = attribute;
					// TODO: Resolvers may not need a full record, either because they are not using the record, or because they are a redirected property
					return (
						(indices[attribute_name] && !primaryStore.encoder.resolvedAttributeNames?.has(attribute_name)) ||
						attribute_name === primaryKey
					);
				})
			) {
				checkLoaded = true;
			}
			let transformCache: Map<any, (value: any) => any>;
			const selectsPrototype =
				select === '__proto__' ||
				(Array.isArray(select) && select.some((attribute) => (attribute?.name ?? attribute) === '__proto__'));
			const scalarSelect = isScalarSelect(select);
			const tupleSelect = isTupleSelect(select);
			let relationshipSelections;
			TableResource._refuseScopedRelationships(select, context);
			// a wildcard copy walks the relationship getters as well, so it leaves out what toJSON would
			const omittedRelationships =
				Array.isArray(select) && !select[RELATIONSHIPS_LISTED] ? scopedRelationshipsFor(context?.user) : undefined;
			for (const attribute of Array.isArray(select) ? select : select?.name !== undefined ? [select] : []) {
				if (propertyResolvers?.[attribute.name]?.definition?.tableClass && hasNestedQueryOptions(attribute)) {
					(relationshipSelections ||= Object.create(null))[attribute.name] = this._prepareRelationshipSelection(
						attribute,
						context,
						filtered,
						ensure_loaded
					);
				}
			}
			const source = this.source;
			const resourceClass = this;
			let selectionStopped = false;
			const lazy = select?.length < 4;
			const syncLoadOptions = { transaction: readTxn, lazy, ensureLoaded: checkLoaded };
			// loadLocalRecord sets `async` on the options of an async load, so sync loads need their own
			const asyncLoadOptions = { transaction: readTxn, lazy, ensureLoaded: checkLoaded, async: true };
			// so the materializer does not consult the stale-while-revalidate hook a second time
			let staleKept: WeakSet<Entry>;
			let sortLoaded: WeakSet<Entry>;
			let residentAnswers: WeakMap<Entry, Id>;
			// loadResidentRecord flags the answers the local read loaded from a resident node
			const noteResident = sourceLoad
				? (entry: Entry, id: Id, resident?: boolean) => {
						if (resident && entry) (residentAnswers ??= new WeakMap()).set(entry, id);
						return entry;
					}
				: identityEntry;
			const loadForSelect =
				(hasSourceGet || sourceLoad) &&
				((entry: Entry, staleHook?: any) => {
					const resident = needsResidentLoad(entry, context);
					// captured before yielding, as loadResidentRecord does
					const checkActive = resident && hasSourceGet ? getReadTransactionGuard(readTxn) : undefined;
					const loading = ensureLoadedFromSource(
						source,
						entry.key ?? entry,
						entry,
						context,
						staleHook,
						undefined,
						resident
					);
					if (!resident || !hasSourceGet || !loading?.then) return loading;
					return loading.then((loaded: Entry) => {
						if (selectionStopped || !refreshesFromSource(loaded, includeExpired)) return loaded;
						checkActive?.();
						if (readTxn?.isDone) return undefined;
						return refreshFromSource(resourceClass, context, loaded, loaded.key ?? entry.key);
					});
				});
			// Transform an entry to a record. Note that *this* instance is intended to be the iterator.
			const transform = function (entry: Entry) {
				if (selectionStopped) return SKIP;
				let record;
				if (context?.transaction?.stale) context.transaction.stale = false;
				if (entry != undefined) {
					record = entry.deref ? entry.deref() : entry.value;
					if (checkLoaded && entry.metadataFlags & REPLICA && record) refreshReplicaOnRead(entry);
					if (!record && (entry.key === undefined || entry.deref)) {
						// if the record is not loaded, either due to the entry actually be a key, or the entry's value
						// being GC'ed, we need to load it now
						entry = loadLocalRecord(
							entry.key ?? entry,
							context,
							this?.isSync ? syncLoadOptions : asyncLoadOptions,
							this?.isSync,
							noteResident
						);
						if ((entry as any)?.then) return (entry as any).then(transform.bind(this));
						record = entry?.value;
					}
					if (context?.replicateFrom === false && canSkip && entry?.metadataFlags & INVALIDATED) {
						return SKIP;
					}
					if (
						// unset when the query began before the table had a source
						loadForSelect &&
						((checkLoaded && entry?.metadataFlags & (INVALIDATED | EVICTED)) || // invalidated or evicted should go to load from source
							(!includeExpired && hasSourceGet && !context?.onlyIfCached && hasExpired(entry))) &&
						!sortLoaded?.has(entry)
					) {
						if (context.onlyIfCached) {
							if (isHiddenExpiry(entry?.expiresAt)) return canSkip ? SKIP : undefined;
							return {
								[primaryKey]: entry.key,
								message: 'This entry has expired',
							};
						}
						const loadingFromSource = residentAnswers?.has(entry)
							? refreshesFromSource(entry, includeExpired) &&
								refreshFromSource(resourceClass, context, entry, entry.key ?? residentAnswers.get(entry))
							: loadForSelect(
									entry,
									staleKept?.has(entry) ? KEEP_STALE : staleResource(resourceClass, context, entry, record)
								);
						if (loadingFromSource?.then) {
							return loadingFromSource.then((loaded: Entry) => sourceAnswered.call(this, loaded));
						}
					}
				}
				return finishRecord.call(this, record, entry);
			};
			// Serves a source's answer as get() does: checking it again would reload without end when the source
			// answers still expired or still invalidated.
			const sourceAnswered = function (entry: Entry) {
				if (selectionStopped) return SKIP;
				if (context?.transaction?.stale) context.transaction.stale = false;
				if (context?.replicateFrom === false && canSkip && entry?.metadataFlags & INVALIDATED) return SKIP;
				return finishRecord.call(this, entry?.deref ? entry.deref() : entry?.value, entry);
			};
			const finishRecord = function (record, entry: Entry) {
				if (record == null) return canSkip ? SKIP : record;
				// Source revalidation (above) may have replaced the record the query filters saw. The view is frozen
				// because that revalidation's deferred commit still writes and encodes this record.
				if (rowFilter) {
					const matches = (!this?.isSync && rowFilter.maybeAsync ? rowFilter.maybeAsync : rowFilter)(
						frozenRecordView(record)
					);
					if (!matches) return canSkip ? SKIP : undefined;
					if (typeof matches.then === 'function')
						return matches.then((matches) =>
							matches && !selectionStopped ? selectRecord.call(this, record, entry) : canSkip ? SKIP : undefined
						);
				}
				return selectRecord.call(this, record, entry);
			};
			const selectRecord = function (record, entry) {
				if (
					select &&
					!(select[0] === '*' && select.length === 1 && !(select as any).asArray && !select[RELATIONSHIPS_LISTED])
				) {
					let promises: Promise<any>[];
					const selectAttribute = (attribute, callback) => {
						let attribute_name;
						if (typeof attribute === 'object') {
							attribute_name = attribute.name;
						} else attribute_name = attribute;
						const resolver = propertyResolvers?.[attribute_name];
						let value;
						if (resolver) {
							const selection = relationshipSelections?.[attribute_name];
							if (selection) {
								const selected = selection(record, entry, this.isSync);
								if (typeof selected?.then === 'function') {
									if (!promises) promises = [];
									promises.push(selected.then((value) => callback(value, attribute_name)));
								} else callback(selected, attribute_name);
								return;
							}
							const filterMap: any = relationshipRestriction(filtered, attribute_name);
							if (filterMap) {
								if (filterMap.hasMappings) {
									const key = resolver.from ? record[resolver.from] : flattenKey(entry.key);
									value = filterMap.get(key);
									if (!value) value = [];
								} else {
									value = filterMap.fromRecord?.(record, this?.isSync);
								}
							} else if (resolver.loadEntries && !this?.isSync) {
								value = resolver.loadEntries(record, context);
							} else {
								value = resolver(record, context, entry, true, sort);
							}
							const handleResolvedValue = (value: any): Promise<void> | void => {
								if (resolver.directReturn) {
									if (attribute_name !== attribute && value && typeof value === 'object' && !(value instanceof Date)) {
										value = projectPlainValue((transformCache ??= new Map()), attribute, value);
										if (typeof value?.then === 'function')
											return value.then((value: any) => callback(value, attribute_name));
									}
									callback(value, attribute_name);
									return;
								}
								if (value && typeof value === 'object') {
									const targetTable = resolver.definition?.tableClass || TableResource;
									if (!transformCache) transformCache = new Map();
									// Use the target table's own read transaction; each table's readTxn is
									// scoped to its RocksDB column family and cannot read another table's store.
									const targetReadTxn =
										targetTable === TableResource ? readTxn : targetTable._readTxnForContext(context);
									let transform = transformCache.get(attribute);
									if (!transform) {
										transform = targetTable.transformEntryForSelect(
											// if it is a simple string, there is no select for the next level,
											// otherwise pass along the nested selected
											attribute_name === attribute
												? null
												: attribute.select || (Array.isArray(attribute) ? attribute : null),
											context,
											targetReadTxn,
											filterMap,
											ensure_loaded,
											undefined,
											undefined,
											undefined,
											typeof attribute.sort === 'object' && attribute.sort
										);
										transformCache.set(attribute, transform);
									}
									if (Array.isArray(value)) {
										const results = [];
										let orderedIterable = targetTable.transformToOrderedSelect(
											value,
											attribute.select,
											typeof attribute.sort === 'object' && attribute.sort,
											context,
											targetReadTxn,
											transform
										);
										const offset =
											Number.isInteger(attribute.offset) && attribute.offset >= 0 ? attribute.offset : undefined;
										const limit =
											Number.isInteger(attribute.limit) && attribute.limit >= 0 ? attribute.limit : undefined;
										if (offset !== undefined || limit !== undefined) {
											const start = offset ?? 0;
											const end = limit !== undefined ? start + limit : undefined;
											orderedIterable = orderedIterable.slice(start, end);
										}
										const iterator = orderedIterable[this.isSync ? Symbol.iterator : Symbol.asyncIterator]();
										const nextValue = (iteration: IteratorResult<any> & Promise<any>) => {
											while (!iteration.done) {
												if (typeof iteration?.then === 'function') return iteration.then(nextValue);
												results.push(iteration.value);
												iteration = iterator.next();
											}
											callback(results, attribute_name);
										};
										return nextValue(iterator.next());
									} else {
										value = transform.call(this, value);
										if (typeof value?.then === 'function')
											return value.then((value: any) => callback(value, attribute_name));
									}
								}
								callback(value, attribute_name);
							};
							const pending =
								typeof value?.then === 'function' ? value.then(handleResolvedValue) : handleResolvedValue(value);
							if (pending) {
								if (!promises) promises = [];
								promises.push(pending);
							}
							return;
						} else {
							value = selectsPrototype ? readSelectedProperty(record, attribute_name) : record[attribute_name];
							if (typeof value === 'function') value = undefined;
							else if (value && typeof value === 'object' && attribute_name !== attribute && !(value instanceof Date)) {
								value = projectPlainValue((transformCache ??= new Map()), attribute, value);
								if (typeof value?.then === 'function') {
									if (!promises) promises = [];
									promises.push(value.then((value: any) => callback(value, attribute_name)));
									return;
								}
							}
						}
						callback(value, attribute_name);
					};
					let selected: any;
					try {
						if (scalarSelect) {
							selectAttribute(select, (value) => {
								selected = value;
							});
						} else if (tupleSelect) {
							selected = [];
							select.forEach((attribute, index) => {
								if (attribute === '*') selected[index] = record;
								else selectAttribute(attribute, (value) => (selected[index] = value));
							});
						} else if (Array.isArray(select)) {
							selected = {};
							if (selectsPrototype) Object.defineProperty(selected, '__proto__', ownDataProperty);
							const forceNulls = (select as any).forceNulls;
							for (const attribute of select) {
								if (attribute === '*') {
									if (select[RELATIONSHIPS_LISTED]) TableResource._copyUnlistedAttributes(record, selected);
									else
										for (const key in record) {
											if (omittedRelationships?.has(key)) continue;
											const value = record[key];
											if (typeof value === 'function') continue;
											if (key === '__proto__') Object.defineProperty(selected, key, { ...ownDataProperty, value });
											else selected[key] = value;
										}
								} else if (typeof attribute === 'string' && !selectsPrototype && !propertyResolvers?.[attribute]) {
									let value = record[attribute];
									if (typeof value === 'function') value = undefined;
									selected[attribute] = value === undefined && forceNulls ? null : value;
								} else
									selectAttribute(attribute, (value, attribute_name) => {
										if (value === undefined && forceNulls) value = null;
										selected[attribute_name] = value;
									});
							}
						} else throw new ClientError('Invalid select' + select);
					} catch (error) {
						// related reads already started for this row would otherwise reject unobserved
						if (promises) Promise.all(promises).catch(() => {});
						throw error;
					}
					if (promises) {
						return Promise.all(promises).then(() => selected);
					}
					return selected;
				}
				return record;
			};
			(transform as any).return = () => {
				selectionStopped = true;
				if (relationshipSelections)
					for (const child of Object.values(relationshipSelections)) (child as any).return?.();
				if (transformCache) for (const child of transformCache.values()) (child as any).return?.();
			};
			if (ensure_loaded && loadForSelect)
				(transform as any).prepareForSort = (entry: Entry) => {
					if (selectionStopped) return SKIP;
					if (!(entry.metadataFlags & (INVALIDATED | EVICTED)) || context?.onlyIfCached) return entry;
					const id = entry.key;
					if (hasSourceGet && !context?.noCache && !needsResidentLoad(entry, context)) {
						let staleEntry = entry;
						let record = entry.deref ? entry.deref() : entry.value;
						if (record == null) {
							// a collected lazy record: the hook reads the stale record from the entry it is given
							staleEntry = primaryStore.getEntry(id);
							record = staleEntry?.value;
						}
						if (
							record &&
							allowsStale(staleResource(resourceClass, context, entry, record), source, staleEntry, id, context)
						) {
							(staleKept ??= new WeakSet()).add(entry);
							return selectionStopped ? SKIP : entry;
						}
						if (selectionStopped) return SKIP;
					}
					const loading = loadForSelect(entry);
					if (!loading?.then) return entry;
					// an absent row stays absent: returning the flagged stub would send the materializer to the source again
					return loading.then((loaded: Entry) => {
						if (selectionStopped || (canSkip && loaded?.value == null)) return SKIP;
						if (!loaded) return { key: id, value: null };
						(sortLoaded ??= new WeakSet()).add(loaded);
						return loaded;
					});
				};
			return transform;
		}

		// #section: pub-sub
		async subscribe(request: SubscriptionRequest): Promise<AsyncIterable<Record>> {
			if (!request) request = {} as any;
			const loadAsInstance = (this.constructor as any).loadAsInstance;
			if (loadAsInstance === false && (request as any).checkPermission) {
				const context = this.getContext() as any;
				let allowed;
				try {
					allowed = await this.allowRead(context?.user, request as any, context);
				} catch {
					throw new AccessViolation(context?.user);
				}
				(request as any).checkPermission = false;
				if (!allowed) throw new AccessViolation(context?.user);
			}
			if (!auditStore) throw new Error('Can not subscribe to a table without an audit log');
			// a caller's own select is not applied to deliveries, only the one attribute permissions narrowed
			const permissionSelect = (request as any)[ATTRIBUTE_PERMISSION_SELECT];
			const deliveredAttributes: string[] | undefined =
				permissionSelect === true
					? selectedNames(request.select)
					: permissionSelect && permittedScalarAttributes(permissionSelect);
			const thisId = requestTargetToId(request) ?? null; // treat undefined and null as the root
			// the principal's @rowAccess read scope filters every delivery, and keys the checkpoint so a position is only
			// resumed under the same bound rules; hashed, since a bound claim can be longer than a checkpoint may carry
			const { scope: readScope, predicate: inReadScope } = TableResource.rowAccess
				? TableResource._rowAccessFor(this.getContext(), 'read')
				: UNSCOPED;
			const rowScopeKey =
				readScope === true
					? undefined
					: `rowAccess:${createHash('sha256').update(JSON.stringify(readScope)).digest('base64url')}`;
			const scope = () =>
				checkpointScope({
					database: databaseName,
					table: tableName,
					tableGeneration,
					target: thisId,
					collection: request.isCollection ?? thisId == null,
					rawEvents: request.rawEvents,
					includeSuperseded: request.includeSuperseded ?? request.rawEvents,
					onlyChildren: request.onlyChildren,
					filterKey: rowScopeKey
						? [request.filterKey, rowScopeKey].filter((key) => key != null).join('|')
						: request.filterKey,
				});
			const portable = request.portablePositions === true;
			if (
				portable &&
				(request.reportProgress ||
					request.resume !== undefined ||
					request.databaseGeneration !== undefined ||
					request.rawEvents)
			) {
				throw new ClientError(
					'portablePositions can not be combined with reportProgress, resume, databaseGeneration or rawEvents'
				);
			}
			// a branch, and a table not held whole on every node, differs between nodes under the same names
			if (portable && (isBranch || !isClusterReplicatedTable(TableResource)))
				throw new ClientError(
					'portablePositions is not supported on an application branch or a table not replicated whole to every node'
				);
			const checkpointToken = request.resume === undefined ? undefined : validateCheckpoint(request.resume);
			let plan: ResumePlan | undefined;
			let admittedEpoch = 0;
			if (checkpointToken) {
				if (
					request.startTime !== undefined ||
					request.databaseGeneration !== undefined ||
					request.previousCount != null
				) {
					throw new ClientError('resume can not be combined with startTime, databaseGeneration or previousCount');
				}
				if (!isRocksDB) throw new ClientError('Checkpoints are issued and resumed on RocksDB only', 409);
				// the bound row scope keys itself (rowScopeKey); only an application filter needs a key from the caller
				if ((request.rowFilter || request.eventFilter) && !request.filterKey) {
					throw new ClientError(
						'A subscription resumed from a checkpoint with a rowFilter or eventFilter must name its filterKey'
					);
				}
				if (checkpointToken.scope !== scope()) {
					throw new ClientError('The checkpoint was issued for a different subscription scope', 409);
				}
				// read before the admission, so a change that lands during it is seen at the first recheck
				admittedEpoch = readOriginStateEpoch(auditStore.rootStore);
				plan = admitCheckpoint(auditStore, TableResource.dbisDB, checkpointToken);
				request.reportProgress = true;
			}
			if (request.checkpointInterval !== undefined) {
				if (!(
					typeof request.checkpointInterval === 'number' &&
					Number.isFinite(request.checkpointInterval) &&
					request.checkpointInterval >= 1000 &&
					request.checkpointInterval <= 2_147_483_647
				)) {
					throw new ClientError('checkpointInterval must be a number of milliseconds between 1000 and 2147483647');
				}
				if (!request.reportProgress) throw new ClientError('checkpointInterval requires reportProgress');
			}
			const resumeGeneration = request.databaseGeneration;
			const resuming = resumeGeneration !== undefined || request.checkRetention === true;
			const portableResume = resuming && portable && isRocksDB;
			let historyStart: number | undefined;
			let historyStartEpoch: number | undefined;
			// A copy may begin during the replay and fill in history-less rows anywhere after the position, so the start
			// is held against the position itself; a prune only removes from below, so the floor is held against what
			// the replay has read. `floorThrough` is undefined where a record's own history walk stands for the floor.
			const portableRefusal = portableResume
				? (floorThrough?: number): Error | undefined => {
						let floor = -Infinity;
						try {
							// sampled before the read, so a bound written during it is read again at the next check
							const epoch = readOriginStateEpoch(auditStore.rootStore);
							if (historyStart === undefined || epoch !== historyStartEpoch) {
								historyStart = portableHistoryStart(TableResource);
								historyStartEpoch = epoch;
							}
							if (floorThrough !== undefined) floor = getAuditResumeFloor(auditStore);
						} catch (error) {
							logger.warn?.(`Could not check a resume position of ${tableName} against this node's history`, error);
							return new ResumeHistoryUnavailableError(PORTABLE_HISTORY_REFUSAL);
						}
						if (!(request.startTime >= historyStart))
							return new ResumeHistoryUnavailableError(PORTABLE_HISTORY_REFUSAL);
						// the position is exclusive, so a floor on the next key has removed nothing after it
						if (floorThrough !== undefined && !(floor < Infinity && floorThrough >= positionBefore(floor)))
							return new ResumeHistoryUnavailableError();
					}
				: undefined;
			if (resuming) {
				// the floor alone cannot tell a replaced database, which a generation does
				if (resumeGeneration === undefined && isRocksDB && !portable) {
					throw new ClientError(
						'checkRetention without databaseGeneration is for LMDB; name the generation on RocksDB'
					);
				}
				if (typeof request.startTime !== 'number' || !Number.isFinite(request.startTime)) {
					throw new ClientError('A checked resume requires a finite startTime');
				}
				if (request.previousCount != null) {
					throw new ClientError('previousCount can not be combined with a resume position');
				}
				// a record's own history walk proves its replay complete, so only a collection needs the floor here
				const refusal = portableRefusal
					? portableRefusal((request.isCollection ?? thisId == null) ? request.startTime : undefined)
					: (request.isCollection ?? thisId == null)
						? resumeRefusal(auditStore, resumeGeneration, request.startTime)
						: resumeGeneration === undefined || getDatabaseGeneration(auditStore)?.id === resumeGeneration
							? undefined
							: new DatabaseGenerationChangedError();
				if (refusal) throw refusal;
			}
			if (!audit) {
				// Turning auditing on is a schema write, and a branch's Table classes carry the base's
				// logical name: without this a subscribe through a branched application would enable
				// auditing on the live base table for every other consumer, with no DDL call involved.
				TableResource.assertSchemaMutable('enable auditing for a subscription');
				table({ table: tableName, database: databaseName, schemaDefined, attributes, audit: true });
			}
			const inBand = (request as any)[RESENDS_RELOAD_IN_BAND] === true;
			// Only a whole table's re-send covers what a copy changed: a record's cannot report that the copy removed
			// it, and a prefix's scan range is not its scope (string-path descendants are missed, harper#3481, and other
			// keys can fall inside it). Those end at a reload, on LMDB too.
			const isCollection = request.isCollection ?? thisId == null;
			const resendCoversScope = isCollection && thisId == null;
			const state: SubscriberState = {
				subscription: undefined,
				thisId,
				isCollection,
				rawEvents: Boolean(request.rawEvents),
				getFullRecord: !request.rawEvents,
				includeSuperseded: request.includeSuperseded ?? request.rawEvents ?? false,
				allowsEvent: null,
				pendingRealTimeQueue: [],
				dropDuringReplay: false,
				reloadResnapshotRunning: false,
				reloadResnapshotPending: false,
				reloadPending: false,
				reportingProgress: false,
				resendsReloadInBand: inBand && resendCoversScope,
				endsAtReload: inBand && !resendCoversScope,
				closesOnGap: portable,
				queueLimit: (request as any)[UNLIMITED_QUEUE] === true ? Infinity : subscriptionQueueLimit(),
				replaySent: 0,
				pendingLag: 0,
				pendingTaken: 0,
			};
			const { getFullRecord, includeSuperseded } = state;
			const resnapshotsReload = !request.rawEvents && databaseName !== 'system';
			const subContext = this.getContext() as any;
			const applicationRowFilter = typeof request.rowFilter === 'function' ? request.rowFilter : undefined;
			if (isRowScopedUser(subContext?.user)) state.rulesAtBind = rowAccessRulesVersion();
			const rowFilter = inReadScope
				? applicationRowFilter
					? (record: any, context: any) => inReadScope(record) && applicationRowFilter(record, context)
					: inReadScope
				: applicationRowFilter;
			const eventFilter = typeof request.eventFilter === 'function' ? request.eventFilter : undefined;
			if (applicationRowFilter?.constructor?.name === 'AsyncFunction') {
				throw new ClientError('rowFilter must be synchronous');
			}
			if (eventFilter?.constructor?.name === 'AsyncFunction') {
				throw new ClientError('eventFilter must be synchronous');
			}
			const allowsEvent = (state.allowsEvent =
				rowFilter || eventFilter
					? subscriptionEventFilter(state, rowFilter, eventFilter, subContext, Boolean(inReadScope))
					: null);
			const subscription = (state.subscription = addSubscription(
				TableResource,
				thisId,
				subscriptionListener,
				request.startTime || 0,
				request
			));
			subscription.state = state;
			if (plan) subscription.ungated = true;
			// Every delivery (live, replay, history, current record, reload re-snapshot) passes send; a path that
			// bypassed it would deliver attributes the role cannot read. Installed before the progress hooks, which
			// wrap whatever send is in place, so they track the event this delivers.
			if (deliveredAttributes) projectDeliveries(subscription, deliveredAttributes);
			const isActive = () => isSubscriptionActive(subscription);
			const send = (event: any, alreadyFiltered = false) => sendSubscriptionEvent(state, event, alreadyFiltered);
			if (request.reportProgress && subscription.reportsProgress) {
				state.reportingProgress = state.closesOnGap = true;
				trackSubscriptionProgress(
					subscription,
					request,
					resuming,
					state.isCollection,
					plan,
					scope(),
					Boolean(applicationRowFilter || eventFilter) && !request.filterKey
				);
			} else if (portable && isRocksDB) {
				const start = historyStart ?? portableHistoryStart(TableResource);
				const reloadedThrough = unresumableThrough(auditStore.rootStore);
				subscription.unresumableThrough = reloadedThrough > start ? reloadedThrough : start;
			}
			let settleResume: ((verified: boolean) => void) | undefined;
			if (resuming || plan) subscription.resumeVerified = new Promise<boolean>((resolve) => (settleResume = resolve));
			// Each check compares the floor with the position the replay had reached at the previous check: a
			// prune raises the floor before it deletes anything below it, so a pass means nothing unread was deleted.
			let resumeCheckedThrough = request.startTime;
			const checkResume = resuming
				? (refusal?: Error): boolean => {
						refusal ??= portableRefusal
							? portableRefusal(resumeCheckedThrough)
							: resumeRefusal(auditStore, resumeGeneration, resumeCheckedThrough);
						return refusal ? refuseReplay(subscription, tableName, refusal) : true;
					}
				: undefined;
			// request.reportProgress, not reportingProgress: an LMDB consumer keeps positions it gets no certificate for
			const replayRefusesReload =
				checkResume !== undefined ||
				(resnapshotsReload && (request.reportProgress || portable) && !state.resendsReloadInBand);
			// Attach the request.listener BEFORE invoking the IIFE so that sync sends from the
			// IIFE's prologue go directly to the listener via emit('data') instead of accumulating
			// in subscription.queue. Without this, the IIFE can fill the queue past
			// EVENT_HIGH_WATER_MARK and hit waitForDrain before the consumer's listener exists.
			if (request.listener) subscription!.on('data', request.listener);
			let replayReader =
				includeSuperseded && getFullRecord
					? new ReplayReader(primaryStore, tableId, replayCanCarry, { maxBytes: 128 * 1024, maxEntries: 256 })
					: undefined;
			let replayMemo: HistoryMemo | undefined;
			const newestFirstMemo = () =>
				(replayMemo ??=
					replayReader && new HistoryMemo(primaryStore, tableId, { maxBytes: 128 * 1024, maxEntries: 256 }));
			const result = (async () => {
				const isCollection = request.isCollection ?? thisId == null;
				if (isCollection) {
					subscription.includeDescendants = true;
					if (request.onlyChildren) subscription.onlyChildren = true;
				}
				if (request.supportsTransactions) subscription.supportsTransactions = true;
				let count = request.previousCount;
				if (count > 1000) count = 1000; // don't allow too many, we have to hold these in memory
				let startTime = request.startTime;
				let recordsSinceYield = 0;

				if (plan) {
					state.pendingRealTimeQueue = null;
					state.dropDuringReplay = true;
					const targetKey = isCollection ? undefined : keyArrayToString(thisId);
					const prefix = thisId == null ? '' : String(keyArrayToString(thisId)).replace(/\/$/, '') + '/';
					const inScope = (id: Id): boolean => {
						if (!isCollection) return keyArrayToString(id) === targetKey;
						if (thisId != null && !isDescendantId(thisId, id)) return false;
						if (!request.onlyChildren) return true;
						// a direct child, as live routing's ancestor depth decides it
						const path = String(keyArrayToString(id));
						const rest = (path.startsWith(prefix) ? path.slice(prefix.length) : path).replace(/\/$/, '');
						return !rest.includes('/');
					};
					const refuse = (refusal: Error): false => {
						logger.debug?.(`Refused resuming a subscription to ${tableName} from a checkpoint: ${refusal.message}`);
						try {
							subscription.close(refusal);
						} finally {
							if (!subscription.closed) subscription.close();
						}
						return false;
					};
					// a log is read in physical order, so an unread entry can carry any key above its start: a prune
					// that passes the lowest certified start may have deleted one, whatever has been read so far
					let lowestStart = Infinity;
					for (const start of plan.startByLog.values()) if (start > 0 && start < lowestStart) lowestStart = start;
					// admission facts are mutable: a revocation, hole or generation change bumps the epoch
					const recheck = (range: any): boolean => {
						const unreadable = unreadableLogRefusal(range);
						if (unreadable) return refuse(unreadable);
						if (getAuditResumeFloor(auditStore) > lowestStart || !plan!.retainsZeroStarts()) {
							return refuse(
								new ResumeHistoryUnavailableError(
									'The history after a checkpoint boundary is no longer retained; resubscribe to resynchronize'
								)
							);
						}
						const epoch = readOriginStateEpoch(auditStore.rootStore);
						if (epoch !== admittedEpoch) {
							try {
								admittedEpoch = epoch;
								admitCheckpoint(auditStore, TableResource.dbisDB, checkpointToken!, { checkRetention: false });
							} catch (error) {
								return refuse(error);
							}
						}
						return true;
					};
					const replayRange = auditStore.getRange({
						startByLog: plan.startByLog,
						exclusiveStart: false,
						exactStart: false,
						includeLogName: true,
						snapshot: false, // the live tail appended during the replay is read by it
					});
					try {
						for (const auditRecord of replayRange) {
							if (++recordsSinceYield >= REPLAY_YIELD_INTERVAL) {
								recordsSinceYield = 0;
								await rest();
								if (!isActive()) return;
								if (!recheck(replayRange)) return;
							}
							if (auditRecord.type === undefined) {
								refuse(new ResumeHistoryUnavailableError(UNREADABLE_LOG_REFUSAL));
								return;
							}
							if (auditRecord.tableId !== tableId || auditRecord.type === 'evict') continue;
							if (isLockControlType(auditRecord.type)) continue;
							if (auditRecord.type === 'reload') {
								refuse(new ResumeHistoryUnavailableError(RELOAD_REFUSAL));
								return;
							}
							const id = auditRecord.recordId;
							if (id === undefined) {
								refuse(new ResumeHistoryUnavailableError(UNREADABLE_LOG_REFUSAL));
								return;
							}
							if (!inScope(id)) continue;
							// a lagging origin's write can be merged into another origin's newer one already delivered below
							// that origin's boundary, so it is the only delivery of the merged state, as live
							const event = eventFromAudit(
								state,
								id,
								auditRecord,
								auditRecord.txnLogKey,
								undefined,
								true,
								replayReader
							);
							if (!event) continue;
							event[ORIGIN_ID] = auditRecord.nodeId ?? 0;
							if (!send(event)) return;
							if (subscription.queue?.length > EVENT_HIGH_WATER_MARK) {
								if (!recheck(replayRange)) return;
								if ((await subscription.waitForDrain()) === false) return;
							}
						}
						if (!recheck(replayRange)) return;
					} finally {
						state.dropDuringReplay = false;
					}
				} else if (isCollection) {
					// a collection should retrieve all descendant ids
					if (startTime || resuming) {
						if (count)
							throw new ClientError('startTime and previousCount can not be combined for a table level subscription');
						// start time specified, get the audit history for this time range. We drop real-time
						// messages during this loop because the snapshot:false cursor will pick them up itself.
						state.pendingRealTimeQueue = null;
						state.dropDuringReplay = true;
						// subscription.replayedThrough is the resume cursor (exclusive) and RocksDB gives every record of a
						// transaction the same txnLogKey, so it only moves to a key once all of that key's records are
						// handled; an early return leaves it before a partly delivered transaction.
						let handledTxnLogKey: number | undefined;
						const liveRange = broadcastRange(subscription);
						// from a listener: the entry being dispatched is already past the bound, and may still reach this subscription
						if (liveRange && isDispatching(subscription)) {
							await rest();
							if (!isActive()) return;
						}
						const replayRange = auditStore.getRange({
							start: startTime,
							exclusiveStart: true,
							snapshot: false, // no need for a snapshot, audits don't change
							until: liveRange,
						});
						const recordCursor = (key: number) => {
							// live delivery finishes a transaction the bound split, so a resume must start below it
							const open = replayRange.openTransactionFloor?.();
							subscription.replayedThrough = open <= key ? positionBefore(open) : key;
							// LMDB and same-thread replays hand off by key
							if (!liveRange) subscription.startTime = key;
						};
						let replayIterator = replayRange[Symbol.iterator]();
						let replayEnded = false;
						let unreachedSince: number | undefined;
						try {
							for (;;) {
								let next: IteratorResult<any>;
								try {
									next = replayIterator.next();
									unreachedSince = undefined;
								} catch (error) {
									// a log the broadcast has read past cannot be read up to it yet: ending here would hand off past it
									if (!(error instanceof TransactionLogUntilUnreachedError)) throw error;
									if (unreachedSince === undefined) {
										unreachedSince = performance.now();
										logger.warn?.(`Subscription replay on ${tableName} is waiting for a transaction log`, error);
									} else if (performance.now() - unreachedSince > UNREACHED_LOG_LIMIT_MS) {
										throw new ServerError(
											'The transaction log could not be read up to live delivery; resubscribe to retry',
											503
										);
									}
									await sleep(UNREACHED_LOG_POLL_MS);
									if (!isActive()) return;
									if (checkResume && !checkResume(unreadableLogRefusal(replayRange))) return;
									replayIterator = replayRange[Symbol.iterator]();
									continue;
								}
								if (next.done) {
									replayEnded = true;
									break;
								}
								const auditRecord = next.value;
								if (++recordsSinceYield >= REPLAY_YIELD_INTERVAL) {
									recordsSinceYield = 0;
									await rest();
									if (!isActive()) return;
									if (checkResume) {
										if (!checkResume(unreadableLogRefusal(replayRange))) return;
										// every key below the record in hand has been read
										resumeCheckedThrough = auditRecord.txnLogKey;
									}
								}
								// an entry that failed to decode names no table, so a checked replay cannot rule it out
								if (checkResume && auditRecord.type === undefined) {
									checkResume(new ResumeHistoryUnavailableError(UNREADABLE_LOG_REFUSAL));
									return;
								}
								if (auditRecord.tableId !== tableId || auditRecord.type === 'evict') continue;
								if (isLockControlType(auditRecord.type)) continue;
								const isReload = auditRecord.type === 'reload';
								// the rows a reload back-filled have no history, so no replay can deliver them
								if (isReload && replayRefusesReload)
									return void refuseReplay(subscription, tableName, new ResumeHistoryUnavailableError(RELOAD_REFUSAL));
								const resnapshots = isReload && resnapshotsReload;
								// the cursor passes a marker only once the current scope it calls for is handed off
								if (state.reloadPending && !resnapshots) {
									state.reloadPending = false;
									if (!(await sendCurrentScope(state))) return;
								}
								if (
									!state.reloadPending &&
									handledTxnLogKey !== undefined &&
									auditRecord.txnLogKey !== handledTxnLogKey
								) {
									recordCursor(handledTxnLogKey);
								}
								const id = auditRecord.recordId;
								if (checkResume && id === undefined) {
									checkResume(new ResumeHistoryUnavailableError(UNREADABLE_LOG_REFUSAL));
									return;
								}
								// a marker is table-wide, as the live broadcast delivers it
								if (resnapshots) {
									state.reloadPending = true;
									fenceReload(state, auditRecord.txnLogKey);
									if (!isActive()) return;
								} else if (thisId == null || isReload || isDescendantId(thisId, id)) {
									// as live delivery converts it: a live entry dropped during the replay is delivered only here
									const event = eventFromAudit(
										state,
										id,
										auditRecord,
										auditRecord.txnLogKey,
										undefined,
										true,
										replayReader
									);
									if (event) {
										if (state.reportingProgress) event[ORIGIN_ID] = auditRecord.nodeId ?? 0;
										if (!send(event)) return;
										if (subscription.queue?.length > EVENT_HIGH_WATER_MARK) {
											// a prune while the consumer drains may reach what was read before the wait
											if (checkResume) {
												if (!checkResume(unreadableLogRefusal(replayRange))) return;
												resumeCheckedThrough = auditRecord.txnLogKey;
											}
											if ((await subscription.waitForDrain()) === false) return;
										}
									}
								}
								handledTxnLogKey = auditRecord.txnLogKey;
							}
							// the finished cursor reads no more commits, so live ones wait behind the scan
							if (state.reloadPending) state.pendingRealTimeQueue = [];
							// in the turn the read reported done, so no broadcast pass runs between them
							state.dropDuringReplay = false;
							if (resuming && state.reportingProgress && liveRange?.hasUnreturnedEntry())
								(subscription as any).progressState.replayLeftEntriesToLive = true;
							if (state.reloadPending) {
								state.reloadPending = false;
								if (!(await sendCurrentScope(state))) return;
								if (!liveRange) {
									const replayedThrough = handledTxnLogKey;
									state.pendingRealTimeQueue = state.pendingRealTimeQueue.filter(
										(event) => (event.localTime ?? event.version) > replayedThrough
									);
								}
								if (!includeSuperseded) {
									let kept = 0;
									for (const event of state.pendingRealTimeQueue) {
										const current = keepCurrentRecordEvent(event, getFullRecord);
										if (current) state.pendingRealTimeQueue[kept++] = current;
									}
									state.pendingRealTimeQueue.length = kept;
								}
							}
							if (handledTxnLogKey !== undefined) recordCursor(handledTxnLogKey);
							if (checkResume && !checkResume(unreadableLogRefusal(replayRange))) return;
						} finally {
							// replay is done, we can start sending real-time messages again
							state.dropDuringReplay = false;
							// an LMDB range releases its cursor and read transaction here
							if (!replayEnded) replayIterator.return?.();
						}
					} else if (count) {
						const history = [];
						let cursorMaxTime = 0;
						let inspected = 0;
						// we are collecting the history in reverse order to get the right count, then reversing to send
						for (const auditRecord of auditStore.getRange({ start: 'z', end: false, reverse: true })) {
							if (++recordsSinceYield >= REPLAY_YIELD_INTERVAL) {
								recordsSinceYield = 0;
								await rest();
								if (!isActive()) return;
							}
							try {
								if (auditRecord.tableId !== tableId || auditRecord.type === 'evict') continue;
								if (isLockControlType(auditRecord.type)) continue;
								const id = auditRecord.recordId;
								if (thisId == null || auditRecord.type === 'reload' || isDescendantId(thisId, id)) {
									// Bound entries INSPECTED for THIS scope, independent of `count` (entries
									// ACCEPTED) — an all-deny rowFilter must not force a full walk of the retained
									// audit log, even though it returns fewer than `count` accepted events. Counted
									// only once a record is known to be in scope (right
									// table, right id) so unrelated cross-table/cross-scope audit traffic in a busy
									// shared log can't spuriously cut a backfill short.
									if (++inspected > MAX_PREVIOUS_COUNT_SCAN) {
										logger.warn?.(
											`previousCount backfill on ${tableName} stopped after inspecting ${MAX_PREVIOUS_COUNT_SCAN} in-scope audit records without collecting ${request.previousCount} accepted event(s); returning ${history.length} instead`
										);
										break;
									}
									cursorMaxTime = Math.max(cursorMaxTime, auditRecord.txnLogKey);
									if (auditRecord.type === 'reload' && resnapshotsReload) {
										if (replayRefusesReload)
											return void refuseReplay(
												subscription,
												tableName,
												new ResumeHistoryUnavailableError(RELOAD_REFUSAL)
											);
										state.reloadPending = true;
										fenceReload(state, auditRecord.txnLogKey);
										if (!isActive()) return;
										continue;
									}
									const historyEntry = eventFromAudit(
										state,
										id,
										auditRecord,
										auditRecord.txnLogKey,
										undefined,
										undefined,
										newestFirstMemo()
									);
									if (!historyEntry) continue;
									// Filter rows before they consume a previousCount slot.
									if (allowsEvent && !allowsEvent(historyEntry)) {
										if (!isActive()) return;
										continue;
									}
									history.push(historyEntry);
									if (--count <= 0) break;
								}
							} catch (error) {
								logger.error?.('Error getting history entry', auditRecord.txnLogKey, error);
								if (!isActive()) return;
							}
						}
						for (let i = history.length; i > 0;) {
							if (!send(history[--i], true)) return;
						}
						if (cursorMaxTime) subscription!.startTime = cursorMaxTime;
						// In-flight pre-subscribe 'committed' callbacks may have queued duplicates of
						// records the cursor saw while subscription.startTime was still 0. Filter them.
						if (state.pendingRealTimeQueue && cursorMaxTime) {
							state.pendingRealTimeQueue = state.pendingRealTimeQueue.filter(
								(event) => (event.localTime ?? event.version) > cursorMaxTime
							);
						}
					} else if (!request.omitCurrent && !inReadScope) {
						// Not for a @rowAccess-scoped principal, which reads the current rows with a scoped query and
						// subscribes from that point, or asks for history by startTime or previousCount.
						// The latest record-time the cursor saw, tombstones included; only includeSuperseded
						// subscribers without progress reporting gate on it (audit-log time domain).
						let cursorMaxTime = 0;
						let now = Date.now();
						// Retained-message semantics: subscriber may legitimately receive a record twice
						// if a post-subscribe write hits a key the cursor also visits. This is
						// idempotent for "current state then live updates" — both deliveries land at
						// the same final state. We don't dedupe.
						for (const { key: id, value, version, localTime, expiresAt, size } of primaryStore.getRange({
							start: thisId ?? false,
							end: thisId == null ? undefined : [thisId, MAXIMUM_KEY],
							versions: true,
							snapshot: false, // no need for a snapshot, just want the latest data
						})) {
							if (++recordsSinceYield >= REPLAY_YIELD_INTERVAL) {
								recordsSinceYield = 0;
								await rest();
								if (!isActive()) return;
								now = Date.now();
							}
							// Update cursorMaxTime BEFORE the !value / expiresAt checks so deletion tombstones
							// (which have null value but a real localTime/version) and expired rows still raise the gate.
							const t = localTime ?? version;
							if (t > cursorMaxTime) cursorMaxTime = t;
							if (!value) continue;
							if (isHiddenExpiry(expiresAt, now)) continue;
							if (!send({ id, localTime, value, version, type: 'put', size, fromScan: true })) return;
							if (subscription.queue?.length > EVENT_HIGH_WATER_MARK) {
								// if we have too many messages, we need to pause and let the client catch up
								if ((await subscription.waitForDrain()) === false) return;
								now = Date.now();
							}
						}
						if (includeSuperseded && !state.reportingProgress) {
							if (cursorMaxTime) {
								subscription!.startTime = cursorMaxTime;
								if (state.pendingRealTimeQueue) {
									state.pendingRealTimeQueue = state.pendingRealTimeQueue.filter(
										(event) => (event.localTime ?? event.version) > cursorMaxTime
									);
								}
							}
						} else if (!includeSuperseded && !state.reportingProgress && state.pendingRealTimeQueue) {
							let kept = 0;
							for (const event of state.pendingRealTimeQueue) {
								const current = keepCurrentRecordEvent(event, getFullRecord);
								if (current) state.pendingRealTimeQueue[kept++] = current;
							}
							state.pendingRealTimeQueue.length = kept;
						}
					}
				} else {
					if (count && !startTime) startTime = 0;
					let entry = this.#entry;
					let localTime = entry?.localTime;
					if (!entry) {
						entry = primaryStore.getEntry(thisId);
						localTime = entry?.localTime;
					} else if (localTime === PENDING_LOCAL_TIME) {
						// we can't use the pending commit because it doesn't have the local audit time yet,
						// so try to retrieve the previous/committed record
						primaryStore.cache?.delete(thisId);
						entry = primaryStore.getEntry(thisId);
						logger.trace?.('re-retrieved record', localTime, this.#entry?.localTime);
						localTime = entry?.localTime;
					}
					let nodeId = entry?.nodeId;
					// the head locates history; with no startTime (and no count) none is read below
					if (isRocksDB && entry && startTime !== undefined) {
						const head = resolveAuditHead(thisId, entry.version, nodeId, entry.additionalAuditRefs);
						localTime = head.txnLogKey;
						nodeId = head.nodeId;
					}
					logger.trace?.('Subscription from', startTime, 'from', thisId, localTime);
					let newestRefKey = 0;
					if (isRocksDB)
						for (const ref of entry?.additionalAuditRefs ?? [])
							if (ref.version > newestRefKey) newestRefKey = ref.version;
					if (startTime < localTime || startTime < newestRefKey) {
						// start time specified, get the audit history for this record. Raise startTime up
						// front so the listener gate skips any in-flight 'committed' for this version
						// during the yields below — otherwise that event would be queued and drained as a
						// duplicate of the entry send.
						subscription!.startTime = Math.max(subscription!.startTime, localTime ?? entry?.version ?? 0);
						const history = [];
						let inspected = 0;
						let missingVersion = false;
						let nextTime = localTime;
						// [entry, key, nodeId] newest-first; values are computed after the walk, oldest-first, so each patch
						// can carry the one before it
						const walked: any[] | undefined = replayReader && !count && !allowsEvent ? [] : undefined;
						const floorBefore = walked && getAuditFloor(auditStore);
						const lateRefs = isRocksDB && entry?.additionalAuditRefs ? [...entry.additionalAuditRefs] : [];
						const chainTransactions = new Set<string>();
						const wanted = count;
						do {
							if (++recordsSinceYield >= REPLAY_YIELD_INTERVAL) {
								recordsSinceYield = 0;
								await rest();
								if (!isActive()) return;
							}
							if (++inspected > MAX_PREVIOUS_COUNT_SCAN) break;
							const auditRecord = auditStore.getSync(nextTime, tableId, thisId, nodeId, true);
							if (auditRecord && !(checkResume && auditRecord.type === undefined)) {
								if (isRocksDB) {
									chainTransactions.add(transactionIdentity(auditRecord.nodeId, nextTime));
									chainTransactions.add(transactionIdentity(nodeId, nextTime));
									if (auditRecord.previousAdditionalAuditRefs)
										lateRefs.push(...auditRecord.previousAdditionalAuditRefs);
								}
								if (startTime < nextTime) {
									if (walked) walked.push(detachAuditEntry(auditRecord), nextTime, nodeId);
									else {
										const event = eventFromAudit(
											state,
											thisId,
											auditRecord,
											nextTime,
											undefined,
											undefined,
											newestFirstMemo()
										);
										if (event && state.reportingProgress) event[ORIGIN_ID] = auditRecord.nodeId ?? 0;
										if (event && (!allowsEvent || allowsEvent(event))) {
											request.omitCurrent = true;
											history.push(event);
											if (count) count--;
										} else if (!isActive()) return;
									}
								}
								const previousHead = isRocksDB
									? resolveAuditHead(
											thisId,
											auditRecord.previousVersion,
											auditRecord.previousNodeId,
											auditRecord.previousAdditionalAuditRefs
										)
									: { txnLogKey: auditRecord.previousVersion, nodeId: auditRecord.previousNodeId };
								nextTime = previousHead.txnLogKey;
								nodeId = previousHead.nodeId;
								if (isRocksDB) chainTransactions.add(transactionIdentity(nodeId, nextTime));
							} else {
								missingVersion = auditRecord != null || nextTime > startTime;
								break;
							}
						} while (nextTime > startTime && count !== 0);
						let lateEvents: any[] | undefined;
						const lateOrigins = new Map<any, number>();
						if (lateRefs.length > 0 && inspected <= MAX_PREVIOUS_COUNT_SCAN) {
							const budget = { remaining: MAX_LATE_SCAN_ENTRIES };
							for (const { pause, key, entries, found, capped } of lateTransactions(
								thisId,
								lateRefs,
								chainTransactions,
								budget
							)) {
								if (pause || ++recordsSinceYield >= REPLAY_YIELD_INTERVAL) {
									recordsSinceYield = 0;
									await rest();
									if (!isActive()) return;
									if (pause) continue;
								}
								if (capped || ++inspected > MAX_PREVIOUS_COUNT_SCAN) {
									inspected = MAX_PREVIOUS_COUNT_SCAN + 1;
									break;
								}
								if (!(startTime < key)) continue;
								if (!found) missingVersion = true;
								for (const auditRecord of entries) {
									if (auditRecord.type !== 'message') continue;
									const event = eventFromAudit(
										state,
										thisId,
										auditRecord,
										key,
										undefined,
										undefined,
										newestFirstMemo()
									);
									if (event && state.reportingProgress) event[ORIGIN_ID] = auditRecord.nodeId ?? 0;
									if (event && (!allowsEvent || allowsEvent(event))) {
										(lateEvents ??= []).push(event);
										lateOrigins.set(event, auditRecord.nodeId ?? 0);
									} else if (!isActive()) return;
								}
							}
						}
						const capped = inspected > MAX_PREVIOUS_COUNT_SCAN;
						if (checkResume) {
							if (capped || missingVersion) {
								checkResume(new ResumeHistoryUnavailableError(capped ? VERSION_CAP_REFUSAL : undefined));
								return;
							}
							// a first version may be a record recreated after retention pruned its tombstone
							if (!(nextTime > 0) && !checkResume()) return;
						}
						if (walked?.length) {
							for (let i = walked.length - 3; i >= 0; i -= 3) {
								if (++recordsSinceYield >= REPLAY_YIELD_INTERVAL) {
									recordsSinceYield = 0;
									await rest();
									if (!isActive()) return;
								}
								const auditRecord = walked[i];
								const event = eventFromAudit(
									state,
									thisId,
									auditRecord,
									walked[i + 1],
									undefined,
									undefined,
									replayReader
								);
								if (event && state.reportingProgress) event[ORIGIN_ID] = auditRecord.nodeId ?? 0;
								walked[i] = event;
							}
							// The walk proved the walked entries present, but values were computed after it and read further
							// back, so a prune since may have deleted what they read. A prune raises the floor before it removes
							// anything below it.
							const floor = getAuditFloor(auditStore);
							const read = replayReader.memo;
							let retained =
								Object.is(floor, floorBefore) || (!read.exhausted && !read.closed && !(floor > read.lowest));
							for (let i = walked.length - 3; retained && i >= 0 && walked[i + 1] < floor; i -= 3) {
								if (!auditStore.getSync(walked[i + 1], tableId, thisId, walked[i + 2], true)) {
									retained = false;
									break;
								}
							}
							if (!retained && checkResume) {
								checkResume(new ResumeHistoryUnavailableError());
								return;
							}
							for (let i = 0; i < walked.length; i += 3) {
								let event = walked[i];
								if (!retained) {
									if (++recordsSinceYield >= REPLAY_YIELD_INTERVAL) {
										recordsSinceYield = 0;
										await rest();
										if (!isActive()) return;
									}
									const auditRecord = auditStore.getSync(walked[i + 1], tableId, thisId, walked[i + 2], true);
									if (!auditRecord) break;
									event = eventFromAudit(
										state,
										thisId,
										auditRecord,
										walked[i + 1],
										undefined,
										undefined,
										newestFirstMemo()
									);
									if (event && state.reportingProgress) event[ORIGIN_ID] = auditRecord.nodeId ?? 0;
								}
								if (!event) continue;
								request.omitCurrent = true;
								history.push(event);
							}
						}
						if (lateEvents) {
							request.omitCurrent = true;
							for (const event of lateEvents) history.push(event);
							history.sort((a, b) => b.version - a.version);
							if (wanted > 0 && history.length > wanted) history.length = wanted;
							// the live gate is one key across origins, so a replayed late message that also committed during
							// the replay is dropped from the queue rather than by raising the gate
							if (state.pendingRealTimeQueue) {
								const replayed = new Map<string, number>();
								for (const event of history) {
									const origin = lateOrigins.get(event);
									if (origin === undefined) continue;
									const identity = `${origin}|${event.localTime}|${event.version}`;
									replayed.set(identity, (replayed.get(identity) ?? 0) + 1);
								}
								state.pendingRealTimeQueue = state.pendingRealTimeQueue.filter((event) => {
									if (event.type !== 'message') return true;
									const identity = `${event[QUEUED_ORIGIN]}|${event.localTime}|${event.version}`;
									const left = replayed.get(identity);
									if (!left) return true;
									replayed.set(identity, left - 1);
									return false;
								});
							}
						}
						for (let i = history.length; i > 0;) {
							if (!send(history[--i], true)) return;
						}
						// with no entry, a pruned tombstone may have taken the history with it
					} else if (checkResume && !entry && !checkResume()) return;
					if (!request.omitCurrent && entry?.value && !isHiddenExpiry(entry?.expiresAt)) {
						// if retain and it exists, send the current value first
						if (!send(currentRecordEvent(thisId, entry))) return;
					}
				}
				// a record's walk reads no copy bound, and a copy can land after a collection's last check
				if (!isActive()) return;
				const lateRefusal = portableRefusal?.();
				if (lateRefusal) return void refuseReplay(subscription, tableName, lateRefusal);
				// now send any queued messages
				if (state.pendingRealTimeQueue) {
					for (const event of state.pendingRealTimeQueue) {
						if (!send(event)) return;
					}
					state.pendingRealTimeQueue = null;
				}
				// a resumed record's history goes out unpaced, and counting it would close the subscription on every reconnect
				const taken = state.replaySent - (subscription.queue?.length ?? 0);
				subscription.limitQueued(state.queueLimit, Math.max(0, state.pendingLag - (taken - state.pendingTaken)));
				if (state.reloadPending) scheduleReloadResnapshot(state);
				settleResume?.(isActive());
				if (state.reportingProgress) goLive(subscription);
			})().finally(() => {
				replayReader?.memo.close();
				replayMemo?.close();
				replayMemo = replayReader = undefined;
				if (!isActive()) state.pendingRealTimeQueue = null;
			});
			result.catch((error) => {
				failSubscription(subscription, error);
				if (!isActive()) state.pendingRealTimeQueue = null;
			});
			if (settleResume) {
				const settleUnverified = () => settleResume?.(false);
				result.then(settleUnverified, settleUnverified);
			}
			return subscription;
		}

		/**
		 * Subscribe on one thread unless this is a per-thread subscription
		 * @param workerIndex
		 * @param options
		 */
		static subscribeOnThisThread(workerIndex, options) {
			return workerIndex === 0 || options?.crossThreads === false;
		}
		doesExist() {
			return Boolean(this.#record || this.#savingOperation);
		}

		/**
		 * Publishing a message to a record adds an (observable) entry in the audit log, but does not change
		 * the record at all. This entries should be replicated and trigger subscription listeners.
		 * @param id
		 * @param message
		 * @param options
		 */
		publish(target: RequestTarget, message: Record, options?: any): void | Promise<void> {
			const falseModeDispatch = (this.constructor as any).loadAsInstance === false && isStaticResourceInstance(this);
			if (!falseModeDispatch && (message === undefined || message instanceof URLSearchParams)) {
				// legacy arg format, shift the args
				return this._writePublish(this.getId(), target, message);
			} else {
				let allowed: boolean | Promise<boolean> = true;
				const context = this.getContext();
				if ((target as any)?.checkPermission) {
					// requesting authorization verification
					try {
						allowed = this.allowCreate((context as any).user, message, context);
					} catch {
						throw new AccessViolation((context as any).user);
					}
				}
				return when(
					allowed,
					(allowed: boolean) => {
						if (!allowed) {
							throw new AccessViolation((context as any).user);
						}
						const id = requestTargetToId(target);
						return this._writePublish(id, message, options);
					},
					() => {
						throw new AccessViolation((context as any).user);
					}
				) as any;
			}
		}
		_writePublish(id: Id, message, options?: any): void | Promise<void> {
			const transaction = txnForContext(this.getContext());
			id ??= null;
			if (id !== null) checkValidId(id); // note that we allow the null id for publishing so that you can publish to the root topic
			const context = this.getContext();
			const keyed = id !== null;
			if (keyed) this.#assertLiveHandle(id, true);
			const writerNodeId = options?.nodeId ?? getThisNodeId(auditStore);
			// @rowAccess: a scoped principal publishes only to a record the write rule admits, or, when there is
			// no record, a message the rule admits; never to the table's root topic
			const rowWriteCheck =
				TableResource.rowAccess && !options?.isNotification && !transaction.sourceApply && !transaction.isReplay
					? TableResource._rowWriteCheck(context)
					: undefined;
			if (rowWriteCheck && !keyed) throw new AccessViolation((context as any)?.user);
			if (rowWriteCheck) refuseScopedSourceWrite(this.constructor, context);
			if (!transaction.isReplay && !isReplicationApply(transaction)) message = plainPayload(message);
			const write: any = {
				key: id,
				store: primaryStore,
				keepsRecord: true,
				lockHandle: undefined,
				requiresExclusiveCommit: Boolean(residencyPolicy) || isResidencyMapTable,
				nodeId: options?.nodeId,
				viaNodeId: options?.viaNodeId,
				entry: keyed ? entryBeforeWrite(this.#entry, id, transaction, true) : this.#entry,
				baseReadTxn: keyed ? this.#commitBaseTxn(id) : undefined,
				chainsStagedState: keyed,
				reloadCommitBase: keyed,
				nodeName: (context as any)?.nodeName,
				recordVersion: options?.version,
				validate: () => {
					if (!(context as any)?.source) {
						transaction.checkOverloaded();
						// Skip schema validation during crash-recovery replay (see _writeUpdate; harper#1316).
						if (!transaction.isReplay) this.validate(message);
					}
				},
				before:
					(this.constructor as any).source?.publish && !(context as any)?.source
						? (this.constructor as any).source.publish.bind((this.constructor as any).source, id, message, context)
						: undefined,
				commit: (txnTime, existingEntry, retry, transaction: any, committedBy?: DatabaseTransaction) => {
					write.skipped = false;
					write.stagedEntry = undefined;
					write.completeResidencyRecord = undefined;
					write.superseded = false;
					const precedes =
						existingEntry?.version !== undefined ? precedesExistingVersion(txnTime, existingEntry, writerNodeId) : 1;
					// A record at or above the message vouches that it was logged here. Below it, the message can still have been
					// logged where the table can drop records: eviction and a replayed earlier write move the version back. A retry
					// recommits the batch its first attempt staged; an earlier process can have logged an unmarked aborted batch,
					// so without a record to vouch only an entry this process wrote counts.
					const vouched = existingEntry !== undefined && precedes <= 0;
					if (committedBy?.sourceApply && !committedBy.isReplay && isRocksDB && abortMarkersEnabled()) {
						const originKey = (context as any)?.timestamp;
						// every table's publishes count: a table can start dropping records after it logged a message
						const origin =
							options?.nodeId != null && Number.isFinite(originKey)
								? appliedOrigin(committedBy, options.nodeId, originKey)
								: undefined;
						if (
							!(retry && write.appendedAuditEntry === true) &&
							(vouched || ((evictsRecords() || !audit) && origin?.peer && !origin.above)) &&
							isMessageLogged(committedBy, originKey, id, options?.nodeId, options?.version ?? txnTime, !vouched)
						) {
							write.skipped = true;
							return;
						}
					}
					if (rowWriteCheck) {
						const existing = existingEntry?.value;
						rowWriteCheck(existing, existing == null ? publishedRow(message, id, primaryKey) : null);
					}
					// A reserved handle's admitted key; an unreserved one is a remote apply keyed by its context.
					const appendedLogKey = reservedLocalKey(transaction) ?? (context as any)?.timestamp ?? txnTime;
					if (
						committedBy?.isReplay &&
						isRocksDB &&
						audit &&
						keyed &&
						precedes <= 0 &&
						replayRowHolds(write, existingEntry, committedBy, appendedLogKey, writerNodeId, txnTime)
					) {
						write.skipped = true;
						return;
					}
					if (existingEntry === undefined && trackDeletes && !audit) {
						scheduleCleanup();
					}
					logger.trace?.(`Publishing message to id: ${id}, timestamp: ${new Date(txnTime).toISOString()}`);
					const priorStagedOp = keyed ? priorStagedWrite(write) : undefined;
					const base = priorStagedOp?.stagedEntry ?? existingEntry;
					const value = base?.value ?? null;
					const metadataFlags = (base?.metadataFlags ?? 0) & (LOCAL_ONLY | INVALIDATED | REPLICA);
					const late = precedes < 0;
					// a late message is a branch: the record's head stays its first ref, the one the head lookup reads first
					const ownRefs = late
						? isRocksDB
							? audit
								? withAuditRef(
										existingEntry.additionalAuditRefs?.length
											? existingEntry.additionalAuditRefs
											: [{ version: existingEntry.version, nodeId: existingEntry.nodeId }],
										appendedLogKey,
										writerNodeId
									)
								: existingEntry.additionalAuditRefs
							: undefined
						: appendedLogKey !== txnTime
							? [{ version: appendedLogKey, nodeId: writerNodeId }]
							: undefined;
					// TODO: Use direct writes in the future (copying binary data is hard because it invalidates the cache)
					const result = updateRecord(
						id,
						value,
						existingEntry,
						late ? existingEntry.version : txnTime,
						metadataFlags,
						true,
						{
							recordVersion: late ? txnTime : undefined,
							recordNodeId: late ? (existingEntry.nodeId ?? -1) : undefined,
							user: (context as any)?.user,
							// the message's residency routes it; the record keeps its own
							residencyId: residencyPolicy ? undefined : options?.residencyId,
							recordResidencyId: base?.residencyId ?? 0,
							residencySlot: residencyPolicy?.byAttribute
								? (base?.residencySlot ?? existingEntry?.residencySlot)
								: undefined,
							expiresAt: base?.expiresAt,
							replicaDeadline: base?.replicaDeadline,
							nodeId: options?.nodeId,
							viaNodeId: options?.viaNodeId,
							transaction,
							write,
							tableToTrack: tableName,
							auditLocalOnly: options?.localOnly,
							additionalAuditRefs:
								(transaction?.isRetry || options?.auditEntry) && !late
									? withRefsMissedByLoggedEntry(
											ownRefs,
											id,
											existingEntry,
											appendedLogKey,
											write,
											transaction,
											options,
											writerNodeId
										)
									: ownRefs,
							receivedIdentityRefs: audit ? undefined : base?.receivedIdentityRefs,
						},
						'message',
						false,
						message
					);
					if (keyed) {
						// a later delete's re-delivery check must see the removal it would without this publish
						const removal = value === null ? removalBefore(write, existingEntry) : undefined;
						write.stagedEntry = {
							value,
							metadataFlags,
							residencyId: base?.residencyId,
							expiresAt: base?.expiresAt,
							replicaDeadline: base?.replicaDeadline,
							residencySlot: residencyPolicy?.byAttribute
								? (base?.residencySlot ?? existingEntry?.residencySlot)
								: undefined,
							localTime: removal?.localTime,
							nodeId: removal?.nodeId,
							additionalAuditRefs: removal?.additionalAuditRefs,
							unchanged: !priorStagedOp || priorStagedOp.stagedEntry.unchanged === true,
							receivedIdentityRefs: audit ? undefined : base?.receivedIdentityRefs,
						};
						write.completeResidencyRecord = priorStagedOp?.completeResidencyRecord;
						write.blobsAuditReferenced = true;
						if (priorStagedOp) priorStagedOp.superseded = true;
						if (write.trackRecordVersion) write.recordVersionApplied = true;
					}
					return result;
				},
			};
			if (keyed) this.#bindWriteLock(write, id, transaction);
			if (write.lockHandle) write.lockJoined = true;
			// because transaction log entries can be deleted at any point, we must save the blobs in the record, there is no cleanup of them
			write.beforeIntermediate = preCommitBlobsForRecordBefore(write, message, undefined, true);
			const result = transaction.addWrite(write);
			return result?.then ? result.then(noop) : undefined;
		}
		/**
		 * Write a single table-reload marker for this table (harper-pro#489): a LOCAL_ONLY audit entry of
		 * type 'reload' with no record, committed in its own transaction. Subscribers driven off the audit
		 * stream — hdb_nodes peer discovery and hdb_certificate CA install — treat it as "this table was
		 * bulk-reloaded, re-read it". It is needed after a copyApply base copy, whose per-row snapshot rows
		 * carry no audit entry, so the per-row events those subscribers rely on never fire. The marker is
		 * never replicated (its LOCAL_ONLY bit makes the send path skip it without decoding the
		 * peers-may-not-know type), and a lost marker self-heals on restart because each subscriber re-scans
		 * the table when it (re)subscribes.
		 */
		static writeReloadMarker(context?: any) {
			return transaction(context ?? {}, (txn: any) => {
				// Bind the fresh transaction to this table's database (claims db + timestamp) exactly as the
				// instance write paths do; a bare transaction() has no db and would fault in save().
				const tableTxn = txnForContext({ transaction: txn } as any);
				tableTxn.addWrite({
					key: null,
					store: primaryStore,
					requiresExclusiveCommit: Boolean(residencyPolicy) || isResidencyMapTable,
					skipReplicationConfirmation: true,
					commit: (txnTime: number, _existingEntry: any, _retry: any, transaction: any) => {
						// before the marker is staged, so a subscription that registers after the append samples its key
						if (isRocksDB) raiseUnresumableThrough(auditStore.rootStore, reservedLocalKey(transaction));
						return updateRecord(
							null, // recordId: null — a whole-table signal, not a per-row change
							undefined, // no record to store: this writes the audit entry only
							undefined,
							txnTime,
							0,
							true, // audit: emit the marker to the transaction log
							{ nodeId: getThisNodeId(auditStore) ?? 0, transaction, localOnly: true, tableToTrack: null },
							'reload',
							false,
							undefined
						);
					},
				});
			});
		}
		/**
		 * Write one cluster record-lock control entry (harper#483 Phase 1). Not local-only: replicating
		 * it IS the send.
		 *
		 * `recordId` must stay null. An entry carrying the locked key would share
		 * `(version, tableId, recordId, nodeId)` with the holder's own first write, which is stamped at
		 * exactly `ts_R`, and `RocksTransactionLogStore.getSync` answers with the FIRST entry at a
		 * timestamp and key — so `_writeUpdate`'s keyed dedup would find this one and drop that write.
		 * The payload goes in as bytes rather than through `recordUpdater`, which would run it through
		 * schema projection and the table's shared structure dictionary.
		 */
		static writeLockControlEntry(entry: LockControlEntry): Promise<number | undefined> {
			const encodedRecord = encodeLockControlPayload(entry);
			const nodeId = getThisNodeId(auditStore) ?? 0;
			let position: number;
			// No entry pins its clock, the request included. `ts_R` is minted before the write, so pinning
			// to it can land the entry behind a peer's replication cursor if any write to this table
			// commits in between — the same hazard that rules it out for grants and releases, which are
			// written later still. The protocol reads `ts_R` from the payload, so the entry's own log key
			// never has to equal it.
			const context = {};
			return Promise.resolve(
				transaction(context as any, (txn: any) => {
					const tableTxn = txnForContext({ transaction: txn } as any);
					tableTxn.addWrite({
						key: null,
						store: primaryStore,
						requiresExclusiveCommit: Boolean(residencyPolicy) || isResidencyMapTable,
						skipReplicationConfirmation: true,
						commit: (txnTime: number, _existingEntry: any, _retry: any, nativeTransaction: any) => {
							position = txnTime;
							return auditStore[isRocksDB ? 'putSync' : 'put'](
								null,
								{
									version: txnTime,
									tableId,
									recordId: null,
									nodeId,
									type: entry.type,
									encodedRecord,
									extendedType: 0,
									// Zero, not the table's count: these bytes were packed by the private control `Packr`
									// and carry none of the table's structures. `RocksTransactionLogStore` raises the
									// per-(log, table) structure watermark from this field and flags the entry that does
									// it, so claiming the table's version would let a release take `HAS_STRUCTURE_UPDATE`
									// and leave the next real write at that version unflagged — a receiver that learns
									// structures only from flagged entries then decodes later records against a stale set
									// (harper#1348's class). A payload with no table structures cannot advance them.
									structureVersion: 0,
								},
								{ instructedWrite: true, transaction: nativeTransaction, nodeId, viaNodeId: nodeId }
							);
						},
					});
				})
			).then(() => position);
		}
		/**
		 * The coordinator that holds this node's admissions, transport or not. Releasing and registering
		 * go here rather than through `lockCoordinator`, which answers undefined while a transport is
		 * momentarily unregistered — and a release dropped on that answer leaves the key's home holding
		 * its grant until the delegation's own deadline.
		 */
		static get admittingCoordinator(): LockCoordinator | undefined {
			return lockCoordinator;
		}

		/**
		 * This table's cluster lock coordinator, created on first use and only while a transport is
		 * registered for the database. Nothing is allocated on the Phase 0 path.
		 */
		static get lockCoordinator(): LockCoordinator | undefined {
			const transport = getClusterLockTransport(databaseName);
			if (!transport) {
				// Deliberately NOT closed. harper-pro unregisters without a standalone claim during a
				// reconnect, and closing here would drop this node's record of the delegations it has
				// issued as a home — so the next registration would start empty and could grant a key
				// whose delegate is still admitting. The coordinator keeps ticking, its grants expire on
				// their own deadlines, and `isClusterLockRequired` is what fails an acquire closed in the
				// meantime. A genuine standalone claim clears the requirement and the coordinator with it.
				if (!isClusterLockRequired(databaseName)) {
					lockCoordinator?.close();
					lockCoordinator = undefined;
				}
				return undefined;
			}
			if (lockCoordinator?.transport !== transport) {
				// The transport object changed, but this node's delegations and the handles they admitted
				// did not. The successor adopts that live authority in its constructor; the predecessor
				// is closed afterwards so nothing is dropped in between. See LockCoordinatorOptions.adopt.
				const predecessor = lockCoordinator;
				lockCoordinator = new LockCoordinator({
					database: databaseName,
					table: tableName,
					nodeId: getThisNodeName(),
					transport,
					adopt: predecessor,
					// Writing to the local transaction log IS the send, so a transport that only computes
					// the participant set gets core's writer.
					writeControl: transport.writeControl
						? (entry: LockControlEntry) => transport.writeControl!(tableName, entry)
						: (entry: LockControlEntry) => TableResource.writeLockControlEntry(entry),
					keyIdOf: writeKeyId,
					nextTimestamp: () => freshLocalKey(tableRootStore),
					grantableAfterMono: transport.grantableAfterMono,
				});
				predecessor?.close();
			}
			return lockCoordinator;
		}
		// #section: validation
		validate(record: any, patch?: boolean) {
			if (fullTextFieldNames) assertFullTextWrite(record);
			// Accumulate structured per-field issues so the 400 carries `{ path, code,
			// message }[]` matching the emitted OpenAPI, instead of a single joined string. The joined
			// message is still built for the HTTP title, preserving back-compat for callers that read it.
			let validationErrors: ValidationIssue[] | undefined;
			const addError = (path: string, code: string, message: string) => {
				(validationErrors || (validationErrors = [])).push({ path, code, message });
			};
			const validateValue = (value, attribute: Attribute, name) => {
				if (attribute.type && value != null) {
					if (attribute.properties) {
						if (typeof value !== 'object' || Array.isArray(value)) {
							addError(
								name,
								'type',
								`Value ${stringify(value)} in property ${name} must be an object${
									attribute.type ? ' (' + attribute.type + ')' : ''
								}`
							);
						} else {
							const properties = attribute.properties;
							let fields;
							for (let i = 0, l = properties.length; i < l; i++) {
								const attribute = properties[i];
								if (attribute.relationship || attribute.computed) {
									fields ??= assignedFields(value);
									if (Object.hasOwn(fields, attribute.name)) {
										addError(
											`${name}.${attribute.name}`,
											'computed',
											`Computed property ${name}.${attribute.name} may not be directly assigned a value`
										);
									}
									continue;
								}
								const updated = validateValue(value[attribute.name], attribute, name + '.' + attribute.name);
								if (updated !== undefined) value[attribute.name] = updated;
							}
							if (attribute.sealed) {
								for (const key in value) {
									if (!properties.find((property) => property.name === key)) {
										addError(
											`${name}.${key}`,
											'unknown_property',
											`Property ${key} is not allowed within object in property ${name}`
										);
									}
								}
							}
						}
					} else {
						switch (attribute.type) {
							case 'Int':
								if (typeof value !== 'number' || value >> 0 !== value)
									addError(
										name,
										'type',
										`Value ${stringify(value)} in property ${name} must be an integer (from -2147483648 to 2147483647)`
									);
								break;
							case 'Long':
								if (typeof value !== 'number' || !(Math.floor(value) === value && Math.abs(value) <= 9007199254740992))
									addError(
										name,
										'type',
										`Value ${stringify(
											value
										)} in property ${name} must be an integer (from -9007199254740992 to 9007199254740992)`
									);
								break;
							case 'Float':
								if (typeof value !== 'number')
									addError(name, 'type', `Value ${stringify(value)} in property ${name} must be a number`);
								break;
							case 'ID':
								if (!(
									typeof value === 'string' ||
									(value?.length > 0 && value.every?.((value) => typeof value === 'string'))
								))
									addError(
										name,
										'type',
										`Value ${stringify(value)} in property ${name} must be a string, or an array of strings`
									);
								break;
							case 'String':
								if (typeof value !== 'string')
									addError(name, 'type', `Value ${stringify(value)} in property ${name} must be a string`);
								break;
							case 'Boolean':
								if (typeof value !== 'boolean')
									addError(name, 'type', `Value ${stringify(value)} in property ${name} must be a boolean`);
								break;
							case 'Date':
								if (!(value instanceof Date)) {
									if (typeof value === 'string' || typeof value === 'number') return new Date(value);
									else addError(name, 'type', `Value ${stringify(value)} in property ${name} must be a Date`);
								}
								break;
							case 'BigInt':
								if (typeof value !== 'bigint') {
									// do coercion because otherwise it is rather difficult to get numbers to consistently be bigints
									if (typeof value === 'string' || typeof value === 'number') return BigInt(value);
									addError(name, 'type', `Value ${stringify(value)} in property ${name} must be a bigint`);
								}
								break;
							case 'Bytes':
								if (!(value instanceof Uint8Array)) {
									if (typeof value === 'string') return Buffer.from(value);
									const decoded = decodeBytesObject(value);
									if (decoded) return decoded;
									addError(
										name,
										'type',
										`Value ${stringify(value)} in property ${name} must be a Buffer or Uint8Array`
									);
								}
								break;
							case 'Blob':
								if (!(value instanceof Blob)) {
									if (typeof value === 'string') value = Buffer.from(value);
									if (value instanceof Buffer) {
										return createBlob(value, { type: 'text/plain' });
									}
									addError(name, 'type', `Value ${stringify(value)} in property ${name} must be a Blob`);
								}
								break;
							case 'array':
								if (Array.isArray(value)) {
									if (attribute.elements) {
										for (let i = 0, l = value.length; i < l; i++) {
											const element = value[i];
											const updated = validateValue(element, attribute.elements, name + '[*]');
											if (updated !== undefined) value[i] = updated;
										}
									}
								} else addError(name, 'type', `Value ${stringify(value)} in property ${name} must be an Array`);

								break;
						}
					}
				}
				if (attribute.nullable === false && value == null) {
					addError(name, 'required', `Property ${name} is required (and not does not allow null values)`);
				}
			};
			for (let i = 0, l = attributes.length; i < l; i++) {
				const attribute = attributes[i];
				if (attribute.relationship || attribute.computed) {
					if (Object.hasOwn(record, attribute.name)) {
						addError(
							attribute.name,
							'computed',
							`Computed property ${attribute.name} may not be directly assigned a value`
						);
					}
					continue;
				}
				if (!patch || attribute.name in record) {
					const name = attribute.name;
					const value = record[name];
					if (patch && typeof value === 'object' && value?.__op__) {
						// A patch operation (`{ __op__: 'add', value }`) is applied at commit, and only on top-level
						// properties, so it stays in the record with its operand coerced.
						const operand = value.value;
						if (!crdtOperations[value.__op__]) {
							addError(name, 'type', `Operation ${stringify(value.__op__)} in property ${name} is not supported`);
						} else if (attribute.type && !OPERATION_TYPES.has(attribute.type)) {
							addError(
								name,
								'type',
								`Operation ${value.__op__} in property ${name} requires a numeric property, not ${attribute.type}`
							);
						} else if (
							typeof operand !== 'bigint' &&
							!Number.isFinite(operand) &&
							!(attribute.type === 'BigInt' && typeof operand === 'string')
						) {
							addError(
								name,
								'type',
								`Value ${typeof operand === 'number' ? String(operand) : stringify(operand)} for operation ${value.__op__} in property ${name} must be numeric`
							);
						} else {
							const coerced = validateValue(operand, attribute, name);
							if (coerced !== undefined) {
								if (Object.isFrozen(value)) record[name] = { __op__: value.__op__, value: coerced };
								else value.value = coerced;
							}
						}
					} else {
						const updated = validateValue(value, attribute, name);
						if (updated !== undefined) record[name] = updated;
					}
				}
			}
			if (sealed) {
				for (const key in record) {
					if (!attributes.find((attribute) => attribute.name === key)) {
						addError(key, 'unknown_property', `Property ${key} is not allowed`);
					}
				}
			}

			if (validationErrors) {
				throw new ValidationError(validationErrors, validationErrors.map((issue) => issue.message).join('. '));
			}
		}
		// #section: stats-admin
		getUpdatedTime() {
			return this.#version;
		}
		static async addAttributes(attributesToAdd: Attribute[]) {
			TableResource.assertSchemaMutable('add attributes');
			if (isReadOnlyMode()) throw readOnlyModeError();
			const new_attributes = attributes.slice(0);
			for (const attribute of attributesToAdd) {
				if (!attribute.name) throw new ClientError('Attribute name is required');
				if (attribute.name.match(/[`/]/))
					throw new ClientError('Attribute names cannot include backticks or forward slashes');
				validateAttribute(attribute.name);
				new_attributes.push(attribute);
			}
			table({
				table: tableName,
				database: databaseName,
				schemaDefined,
				attributes: new_attributes,
			});
			return (TableResource as any).indexingOperation;
		}
		static async removeAttributes(names: string[]) {
			TableResource.assertSchemaMutable('remove attributes');
			// A table() call without schemaDefined can flag a different attribute than the storage key, and
			// table() re-adds that flagged descriptor, so both names are the primary key here.
			const declaredPrimaryKey = attributes.find((attribute) => attribute.isPrimaryKey)?.name;
			if (names.includes(primaryKey) || (declaredPrimaryKey !== undefined && names.includes(declaredPrimaryKey)))
				throw new ClientError('You cannot drop a hash attribute');
			const new_attributes = attributes.filter((attribute) => !names.includes(attribute.name));
			table({
				table: tableName,
				database: databaseName,
				schemaDefined,
				attributes: new_attributes,
			});
			return (TableResource as any).indexingOperation;
		}
		/**
		 * Remove the named properties only after their schema attributes and indexes have been removed.
		 */
		static async stripAttributeValues(names: string[]) {
			assertAttributesRemoved(names);
			let keys: Id[] = [];
			for (const key of primaryStore.getKeys({ start: true, snapshot: false })) {
				keys.push(key);
				if (keys.length < STRIP_BATCH_SIZE) continue;
				await stripBatch(keys, names);
				keys = [];
			}
			if (keys.length > 0) await stripBatch(keys, names);
		}
		/**
		 * Get the size of the table in bytes (based on amount of pages stored in the database)
		 * @param options
		 */
		static getSize() {
			if (isRocksDB) {
				return primaryStore.getDBIntProperty('rocksdb.estimate-live-data-size') ?? 0;
			}
			const stats = primaryStore.getStats();
			return (stats.treeBranchPageCount + stats.treeLeafPageCount + stats.overflowPages) * stats.pageSize;
		}
		/** Sizes of this table's durable record-structure dictionaries. */
		static getStructureCounts(): StructureCounts | undefined {
			return primaryStore.encoder?.getStructureCounts?.();
		}
		static getAuditSize(): number {
			const stats = auditStore?.getStats();
			return (
				stats &&
				(stats.totalSize ??
					(stats.treeBranchPageCount + stats.treeLeafPageCount + stats.overflowPages) * stats.pageSize)
			);
		}
		/**
		 * Get available/free/size storage stats for the table's underlying volume. Async because
		 * this may need to read quota-status.json (#1976); getSize/getAuditSize stay sync because
		 * they only read in-memory store stats.
		 */
		static async getStorageStats() {
			return getStorageSpaceStats(primaryStore.path);
		}
		static async getRecordCount(options?: any) {
			const store = options?.store ?? primaryStore;
			// iterate through the metadata entries to exclude their count and exclude the deletion counts
			const exactCount = options?.exactCount;
			const TIME_LIMIT = options?.timeLimit ?? 1000 / 2; // one second time limit, enforced by seeing if we are halfway through at 500ms
			const start = performance.now();
			let entryCount = 0;
			let remainderPhysical = 0;
			let estimator;
			// feature-detected per DESIGN.md's invariant for this API family; LMDB stores do not implement it
			const canEstimate = typeof store.createCountEstimator === 'function' && typeof store.estimateCount === 'function';
			let estimatorFailed = false;
			let warnedNoBase = false;
			let checkpoints = 0;
			let checkpointedEntries = 0;
			let recordCount = 0;
			let entriesScanned = 0;
			let lastKey;
			let limit: number;
			let nextCheckAt = start + TIME_LIMIT;
			const budget = new EventLoopBudget();
			for (const { key, value } of store.getRange({ start: true, lazy: true, snapshot: false })) {
				if (value != null) recordCount++;
				entriesScanned++;
				lastKey = key;
				const pause = budget.pause();
				if (pause) await pause;
				// a table too small to reach the floor is small enough to finish exactly
				if (exactCount || entriesScanned < MIN_ESTIMATOR_SAMPLE) continue;
				const now = performance.now();
				if (now <= nextCheckAt) continue;
				nextCheckAt = now + TIME_LIMIT;
				checkpoints++;
				if (canEstimate && !estimatorFailed) {
					try {
						estimator ??= store.createCountEstimator({ start: true });
						estimator.advance(lastKey, entriesScanned - checkpointedEntries);
						checkpointedEntries = entriesScanned;
						entryCount = usableCount(estimator.estimate());
					} catch (error) {
						// a store closing concurrently -- drop_table can, while this scan is parked in a yield
						logger.debug?.('Count estimator unavailable, falling back to an exact scan', error);
						estimatorFailed = true;
						estimator = undefined;
						entryCount = 0;
					}
				} else if (!canEstimate) {
					// `canEstimate` false is not the same as "LMDB": a RocksDB store whose native module predates
					// the estimator API lands here too, and `RocksDatabase.getStats()` carries no `entryCount`.
					try {
						const stats = store.getStats?.();
						entryCount = Number.isFinite(stats?.entryCount) && stats.entryCount > 0 ? stats.entryCount : 0;
					} catch {
						entryCount = 0;
					}
				}
				if (!entryCount && canEstimate && !estimatorFailed) {
					// Range estimates are block-granular and can report 0 for a store whose entries are still
					// in the memtable. Without a base the escape cannot fire at all, so fall back to the
					// whole-store property rather than silently walking the table.
					try {
						const wholeStore = store.getEstimatedKeyCount();
						entryCount = Number.isFinite(wholeStore) && wholeStore > 0 ? wholeStore : 0;
					} catch {
						entryCount = 0;
					}
					if (!entryCount && !warnedNoBase) {
						warnedNoBase = true;
						logger.debug?.(`No usable key-count estimate for ${tableName}; counting records by full scan`);
					}
				}
				// Zero is "no usable base": degrade to the exact scan. The checkpoint ceiling is what stops a
				// base that keeps undershooting from holding the halfway test false forever and walking the
				// whole table; the reverse sample is bounded by `limit` in turn.
				if (
					entryCount > 0 &&
					(checkpoints >= MAX_ESTIMATE_CHECKPOINTS || entriesScanned < Math.floor(entryCount / 2))
				) {
					if (canEstimate) {
						try {
							const remaining = store.estimateCount({ start: lastKey, exclusiveStart: true });
							// widened by its own reported untrustworthiness: block-granular, so it can land below
							// the live count it is meant to bound
							const remainingCount = usableCount(remaining);
							remainderPhysical = remainingCount > 0 ? remainingCount * (2 - remaining.confidence) : 0;
						} catch {
							remainderPhysical = 0;
						}
						// A zero or unusable remainder is valid -- entries still in the memtable read as none
						// through range statistics -- but it would leave `baseMax` resting on the sampled ends
						// alone. The whole-store property is a separate, non-range source, so fall back to it.
						if (!remainderPhysical) {
							try {
								const wholeStore = store.getEstimatedKeyCount();
								if (Number.isFinite(wholeStore)) remainderPhysical = Math.max(wholeStore - entriesScanned, 0);
							} catch {
								remainderPhysical = 0;
							}
						}
					}
					limit = entriesScanned;
					break;
				}
			}
			if (limit) {
				// in this case we are going to make an estimate of the table count using the first thousand
				// entries and last thousand entries
				const firstRecordCount = recordCount;
				const firstKey = lastKey;
				recordCount = 0;
				// Bound the reverse scan explicitly. The getRange `limit` option is honored by lmdb-js but
				// ignored by rocksdb-js; without this break the scan reads the whole table, so `recordRate`
				// blows up to ~entryCount/(2*limit) and the estimate scales with entryCount^2 -- the source
				// of the wildly inflated `record_count` (e.g. 20,000,000 for ~105k rows) on large RocksDB
				// tables.
				let reverseScanned = 0;
				// Sized independently of the forward scan. `entriesScanned` is whatever the forward pass
				// covered before it escaped, and the checkpoint ceiling lets that run twenty budget
				// intervals when the base keeps undershooting; matching it here would read that same count
				// again and double the wall clock of the call this path exists to bound.
				const reverseLimit = Math.min(limit, MIN_ESTIMATOR_SAMPLE);
				// Disjointness is enforced against the forward scan's own last key rather than inferred from
				// the base, which is an estimate that can overshoot by more than 2x.
				let sampledWholeTable = false;
				for (const { key, value } of store.getRange({
					start: '\uffff',
					reverse: true,
					lazy: true,
					limit: reverseLimit,
					snapshot: false,
				})) {
					if (compareKeys(key, firstKey) <= 0) {
						sampledWholeTable = true;
						break;
					}
					if (value != null) recordCount++;
					reverseScanned++;
					const pause = budget.pause();
					if (pause) await pause;
					if (reverseScanned >= reverseLimit) break;
				}
				// the samples met, so between them they covered every entry
				if (sampledWholeTable) return { recordCount: recordCount + firstRecordCount };
				// Use the actual entries sampled, not limit*2: the reverse scan can yield fewer than `limit`
				// (concurrent deletions under snapshot:false, or an overestimated entryCount), and counting
				// those un-scanned slots would inflate the denominator and underestimate the rate.
				const sampledRecords = recordCount + firstRecordCount;
				const recordRate = sampledRecords / (limit + reverseScanned);
				// Endpoints for the extrapolation base, spanning both ways an estimated base can be wrong:
				// every remaining entry superseded (only what was sampled is live) through every remaining
				// entry live (the uncalibrated physical count). Churn concentrated outside the sampled ends
				// calibrates to nothing, so an interval derived from the estimator's confidence would sit
				// narrowly around the wrong number. Both endpoints are themselves estimates on RocksDB, so
				// this is a widened heuristic interval, not a guaranteed bound on the live count.
				const baseMin = entriesScanned + reverseScanned;
				const baseMax = Math.max(entriesScanned + remainderPhysical, entryCount, baseMin);
				const estimatedRecordCount = Math.round(recordRate * Math.max(entryCount, baseMin));
				// The samples counted these directly, and the entries between them can only add; everything
				// outside the samples could be live. A statistical interval inside those endpoints would be
				// narrowest exactly where the ends are least representative of the middle -- sampled ends
				// that are all deletion entries give a rate of 0, collapsing an upper end to ~0 with live
				// rows in between -- so the endpoints are the evidence itself.
				const lower = sampledRecords;
				const upper = Math.round(baseMax);
				// Report only the precision the interval supports, but never so coarse a unit that the
				// estimate rounds away: `baseMax` is physical and can exceed a calibrated estimate by
				// orders of magnitude, which a single division cannot walk back.
				let significantUnit = Math.pow(10, Math.round(Math.log10(Math.max((upper - lower) / 2, 1))));
				while (significantUnit > estimatedRecordCount && significantUnit > 1) significantUnit /= 10;
				recordCount = Math.min(
					Math.max(Math.round(estimatedRecordCount / significantUnit) * significantUnit, lower),
					upper
				);
				return {
					recordCount,
					estimatedRange: [lower, upper],
				};
			}
			return {
				recordCount,
			};
		}
		static async getReplicaStats({ exactCount = false } = {}): Promise<ReplicaStats | undefined> {
			if (!replicaExpirationMs || !residencyPolicy || !hasSecondaryIndices()) return;
			if (!exactCount) {
				const shared = sharedReplicaStats();
				for (;;) {
					const generation = Atomics.load(shared, 0);
					if (!generation) return;
					const slot = 1 + 2 * Number(generation & 1n);
					const count = Number(Atomics.load(shared, slot));
					const sizeEstimate = Number(Atomics.load(shared, slot + 1));
					if (generation === Atomics.load(shared, 0)) return { count, sizeEstimate };
				}
			}
			const tally = { count: 0, sampleBytes: 0 };
			let walked = 0;
			for (const entry of primaryStore.getRange({ versions: true, lazy: true, snapshot: false })) {
				if (entry.metadataFlags & REPLICA) tallyReplica(tally, entry);
				if (++walked % COUNT_YIELD_INTERVAL === 0) {
					await rest();
					if (disposed) return;
				}
			}
			return { count: tally.count, sizeEstimate: estimatedReplicaBytes(tally) };
		}
		/**
		 * When attributes have been changed, we update the accessors that are assigned to this table
		 */
		static updatedAttributes() {
			const computedResolvers = new Map();
			for (const attribute of this.attributes) {
				if (!attribute.relationship && attribute.computed) {
					if (typeof attribute.computed.from === 'function') {
						computedResolvers.set(attribute, attribute.computed.from);
					} else if (attribute.computedFromExpression) {
						const attributesFallback: { [key: string]: undefined } = {};
						for (const attr of this.attributes) attributesFallback[attr.name] = undefined;
						computedResolvers.set(attribute, createComputedFrom(attribute.computedFromExpression, attributesFallback));
					}
				}
			}
			// Refresh on every call: schema reload mutates `attributes` in place, so the
			// class-construction snapshot would otherwise go stale.
			declaredAttributeNames = new Set((this.attributes as any[]).map((attribute) => attribute.name));
			primaryKeyGranted = new WeakMap();
			readableAttributeSets = new WeakMap();
			// Declarations are refused before they are saved; here a descriptor an earlier build
			// accepted must still load, so a violation is logged and the table keeps working.
			try {
				assertDerivedFieldOwnership(this.attributes as any[]);
			} catch (error) {
				console.error(`Derived attributes of table "${tableName}" conflict: ${(error as Error).message}`);
			}
			this.embedAttributes = (this.attributes as any[]).filter((a) => a?.embed);
			this.decideAttributes = (this.attributes as any[]).filter((a) => a?.decide);
			const nextExpiresAtProperty = this.attributes.find((attribute) => attribute.expiresAt);
			// Drop registry entries for attributes that are no longer `@embed` / `@decide`, so a dropped
			// directive doesn't leave a stale hook or block a default refresh on re-add.
			const embedNames = new Set(this.embedAttributes.map((a) => a.name));
			for (const name of Object.keys(this.userEmbedders)) if (!embedNames.has(name)) delete this.userEmbedders[name];
			for (const name of this.userSetEmbedders) if (!embedNames.has(name)) this.userSetEmbedders.delete(name);
			const decideNames = new Set(this.decideAttributes.map((a) => a.name));
			for (const name of Object.keys(this.userDeciders)) if (!decideNames.has(name)) delete this.userDeciders[name];
			for (const name of this.userSetDeciders) if (!decideNames.has(name)) this.userSetDeciders.delete(name);
			const computedByName = new Map<string, any>();
			for (const a of this.attributes as any[]) if (a?.computed && !a.relationship) computedByName.set(a.name, a);
			for (const name of Object.keys(this.userResolvers)) {
				const attribute = computedByName.get(name);
				const declared = functionFromResolvers.get(name);
				if (
					!attribute ||
					(!attribute.computedFromExpression && schemaExpressionResolvers.has(this.userResolvers[name])) ||
					(declared !== undefined &&
						declared.resolver === this.userResolvers[name] &&
						declared.hash !== attribute.computedFromHash)
				) {
					delete this.userResolvers[name];
					functionFromResolvers.delete(name);
				}
			}
			// null prototype: a selected or indexed name like `toString` must not find an Object.prototype member
			// (setPrototypeOf keeps fast properties; Object.create(null) starts in dictionary mode)
			const nextPropertyResolvers = Object.setPrototypeOf(
				{
					$id: (object, context, entry) => ({ value: entry.key }),
					$updatedtime: (object, context, entry) => entry.version,
					$updatedTime: (object, context, entry) => entry.version,
					$expiresAt: (object, context, entry) => entry.expiresAt,
					$record: (object, context, entry) => (entry ? { value: object } : object),
					$score: (object, context, entry) => entry?.$score,
					$highlights: (object, context, entry) => entry?.$highlights,
					$distance: (object, context, entry, returnEntry, sort) => {
						if (!entry) return;
						if (entry.distance !== undefined) return entry.distance;
						let distanceSort = sort;
						while (
							distanceSort &&
							(typeof distanceSort.attribute !== 'string' ||
								!Array.isArray(distanceSort.target) ||
								!indices[distanceSort.attribute]?.customIndex?.propertyResolver)
						)
							distanceSort = distanceSort.next;
						if (!distanceSort) return;
						const customIndex = indices[distanceSort.attribute].customIndex;
						const vector = object[distanceSort.attribute];
						const distanceCache = context?.vectorDistanceCaches?.get(distanceSort);
						const cachedDistance = distanceCache?.get(entry) ?? distanceCache?.get(vector);
						if (cachedDistance !== undefined) return cachedDistance;
						return customIndex.propertyResolver(vector, context, entry, distanceSort);
					},
				},
				null
			);
			nextPropertyResolvers.$highlights.directReturn = true;
			nextPropertyResolvers.$record.definition = { tableClass: TableResource };
			let nextPrimaryKeyAttribute, nextCreatedTimeProperty, nextUpdatedTimeProperty;
			let nextHasRelationships = false;
			for (const attribute of this.attributes) {
				if (attribute.isPrimaryKey) nextPrimaryKeyAttribute = attribute;
				if (attribute.assignCreatedTime || attribute.name === '__createdtime__') nextCreatedTimeProperty = attribute;
				if (attribute.assignUpdatedTime || attribute.name === '__updatedtime__') nextUpdatedTimeProperty = attribute;
				attribute.resolve = null; // reset this
				// Also the setter, or a reload that turns a @relationship into a @computed keeps the
				// relationship's setter and writes a foreign key from a computed assignment.
				attribute.set = null;
				const relationship = attribute.relationship;
				const computed = attribute.computed;
				// Register the default embedder unless an author override is set. Sits outside
				// the resolver chain below so `@embed` fields still flow through auto-HNSW indexing.
				if (attribute.embed && !this.userSetEmbedders.has(attribute.name)) {
					this.userEmbedders[attribute.name] = createDefaultEmbedder(attribute.embed);
				}
				if (attribute.decide && !this.userSetDeciders.has(attribute.name)) {
					this.userDeciders[attribute.name] = createDefaultDecider(attribute.decide);
				}
				if (relationship) {
					if (attribute.indexed) {
						console.error(
							`A relationship property can not be directly indexed, (but you may want to index the foreign key attribute)`
						);
					}
					if (computed) {
						console.error(
							`A relationship property is already computed and can not be combined with a computed function (the relationship will be given precedence)`
						);
					}
					nextHasRelationships = true;
					if (relationship.to) {
						if (attribute.elements?.definition) {
							const searchRelated = (
								object,
								context,
								transaction = attribute.elements.definition.tableClass._readTxnForContext(context)
							) =>
								searchByIndex(
									{ attribute: relationship.to, value: object[relationship.from ? relationship.from : primaryKey] },
									transaction,
									false,
									attribute.elements.definition.tableClass,
									{ allowFullScan: false }
								) as any;
							nextPropertyResolvers[attribute.name] = attribute.resolve = (
								object,
								context,
								entry,
								returnEntry?,
								_sort?,
								_comparing?,
								lazy?
							) => {
								const relatedTable = attribute.elements.definition.tableClass;
								if (returnEntry) {
									const transaction = relatedTable._readTxnForContext(context);
									const candidates = searchRelated(object, context, transaction).map((entry) => {
										if (entry && entry.key !== undefined) return entry;
										return relatedTable.primaryStore.getEntry(entry, { transaction });
									});
									return lazy ? candidates : candidates.asArray;
								}
								const id = object[relationship.from ? relationship.from : primaryKey];
								return relatedTable.search([{ attribute: relationship.to, value: id }], context).asArray;
							};
							attribute.resolve.resolveKeys = (object, context) => searchRelated(object, context).asArray;
							attribute.resolve.loadEntries = (object, context) => {
								const keys = attribute.resolve.resolveKeys(object, context);
								const relatedTable = attribute.elements.definition.tableClass;
								return keys?.then
									? keys.then((keys) => loadRelatedEntries(keys, relatedTable, context))
									: loadRelatedEntries(keys, relatedTable, context);
							};
							attribute.resolve.toMany = true;
							attribute.set = () => {
								// ideally we want to throw an error here, but if the user had (accidently?) set a property into storage
								// conflicts with this attribute, we don't want to prevent loading
								// throw new Error('Setting a one-to-many relationship property is not supported');
							};
							attribute.resolve.definition = attribute.elements.definition;
							// preserve relationship information for searching
							attribute.resolve.to = relationship.to;
							if (relationship.from) attribute.resolve.from = relationship.from;
						} else
							console.error(
								`The one-to-many/many-to-many relationship property "${attribute.name}" in table "${tableName}" must have an array type referencing a table as the elements`
							);
					} else if (relationship.from) {
						const definition = attribute.definition || attribute.elements?.definition;
						if (definition) {
							nextPropertyResolvers[attribute.name] = attribute.resolve = (
								object,
								context,
								entry,
								returnEntry?,
								_sort?,
								_comparing?,
								lazy?
							) => {
								const ids = object[relationship.from];
								if (ids == null) return ids;
								if (attribute.elements) {
									// tolerate a scalar id in an array-typed FK field (legacy data written
									// before attribute.set normalized single records to a one-element array)
									const normalizedIds = Array.isArray(ids) ? ids : [ids];
									// a fresh array, not `normalizedIds` itself: when ids was already an array,
									// normalizedIds === ids is the record's own stored FK array, and returning it
									// would let a caller's mutation (e.g. record.manyToMany.push(x)) alias into it
									if (normalizedIds.length === 0) return [];
									markRelatedReadUncacheable(context);
									// getSync (not get): relationship accessors are a synchronous contract (as in v4);
									// on RocksDB get() returns a Promise on a block-cache miss, which would leak an
									// intermittent MaybePromise into user code
									const store = definition.tableClass.primaryStore;
									const method = returnEntry ? 'getEntry' : 'getSync';
									const options = { transaction: definition.tableClass._readTxnForContext(context) };
									const results = (lazy ? new ExtendedIterable(normalizedIds) : normalizedIds).map((id) => {
										const value = store[method](id, options);
										if (TableResource.loadAsInstance === false) freezeRecord(returnEntry ? value?.value : value);
										return value;
									});
									return relationship.filterMissing ? results.filter(exists) : results;
								}
								markRelatedReadUncacheable(context);
								const value = definition.tableClass.primaryStore[returnEntry ? 'getEntry' : 'getSync'](ids, {
									transaction: definition.tableClass._readTxnForContext(context),
								});
								if (TableResource.loadAsInstance === false) freezeRecord(returnEntry ? value?.value : value);
								return value;
							};
							attribute.set = (object, related) => {
								if (Array.isArray(related)) {
									const targetIds = related.map(
										(related) => related.getId?.() || related[definition.tableClass.primaryKey]
									);
									object[relationship.from] = targetIds;
								} else {
									const targetId = related.getId?.() || related[definition.tableClass.primaryKey];
									// an elements attribute always stores an array of ids, so a single
									// composite (array) id is not misread as multiple scalar ids
									object[relationship.from] = attribute.elements ? [targetId] : targetId;
								}
							};
							attribute.resolve.resolveKeys = (object, context) => {
								const ids = object[relationship.from];
								if (ids == null) return ids;
								const keys = !attribute.elements || Array.isArray(ids) ? ids : [ids];
								if (!attribute.elements || keys.length > 0) markRelatedReadUncacheable(context);
								return keys;
							};
							attribute.resolve.loadEntries = (object, context) => {
								const keys = attribute.resolve.resolveKeys(object, context);
								if (keys == null) return keys;
								if (keys.length === 0 && attribute.elements) return [];
								if (attribute.elements)
									return loadRelatedEntries(keys, definition.tableClass, context, relationship.filterMissing);
								return loadRelatedEntry(keys, definition.tableClass, context);
							};
							attribute.resolve.toMany = Boolean(attribute.elements);
							attribute.resolve.filterMissing = Boolean(attribute.elements && relationship.filterMissing);
							attribute.resolve.definition = attribute.definition || attribute.elements?.definition;
							attribute.resolve.from = relationship.from;
						} else {
							console.error(
								`The relationship property "${attribute.name}" in table "${tableName}" must be a type that references a table`
							);
						}
					} else {
						console.error(
							`The relationship directive on "${attribute.name}" in table "${tableName}" must use either "from" or "to" arguments`
						);
					}
				} else if (computed) {
					nextPropertyResolvers[attribute.name] = attribute.resolve = (object, context, entry) => {
						const value = typeof computed.from === 'string' ? object[computed.from] : object;
						const userResolver = this.userResolvers[attribute.name];
						if (userResolver) return userResolver(value, context, entry);
						// a pool worker would otherwise maintain this index with undefined values, silently
						if (indices[attribute.name] && isDedicatedPoolWorker())
							throw new PoolWorkerResolverRefusal(
								`Computed index "${attribute.name}" of table "${tableName}" is resolved by application code, which this replication worker does not run`
							);
						if (warnedUnresolvedComputed.has(attribute.name)) return;
						logger.warn?.(
							`Computed attribute "${attribute.name}" does not have a function assigned to it. Please use setComputedAttribute('${attribute.name}', resolver) to assign a resolver function.`
						);
						// silence future warnings but just returning undefined; a pool worker caches nothing, so that the
						// throw above still applies if the attribute is indexed later
						if (isDedicatedPoolWorker()) warnedUnresolvedComputed.add(attribute.name);
						else this.userResolvers[attribute.name] = Object.assign(() => {}, { unresolved: true });
					};
					attribute.resolve.directReturn = true;
				} else if (indices[attribute.name]?.customIndex?.propertyResolver) {
					const customIndex = indices[attribute.name].customIndex;
					nextPropertyResolvers[attribute.name] = (object, context, entry, returnEntry, sort, comparing) => {
						const value = object[attribute.name];
						const sortAttribute = sort?.attribute;
						const resolvesSort =
							comparing === true &&
							(sortAttribute === attribute.name ||
								(Array.isArray(sortAttribute) && sortAttribute[sortAttribute.length - 1] === attribute.name));
						return customIndex.propertyResolver(value, context, entry, resolvesSort ? sort : undefined);
					};
					nextPropertyResolvers[attribute.name].directReturn = true;
				}
			}
			// one repair request for all of them, so their rebuilds share one scan
			deferComputedIndexRepair = true;
			try {
				for (const [attribute, resolver] of computedResolvers) {
					if (attribute.computedFromExpression) {
						schemaExpressionResolvers.add(resolver);
						this.userResolvers[attribute.name] = resolver;
					} else {
						functionFromResolvers.set(attribute.name, { resolver, hash: attribute.computedFromHash });
						this.setComputedAttribute(attribute.name, resolver);
					}
				}
			} finally {
				deferComputedIndexRepair = false;
			}
			if (!isBranch && computedResolvers.size > 0) requestComputedIndexRepair(TableResource);
			propertyResolvers = this.propertyResolvers = nextPropertyResolvers;
			primaryKeyAttribute = nextPrimaryKeyAttribute;
			const gainedExpiresAt = nextExpiresAtProperty && !expiresAtProperty;
			// the rows it stamped keep their expiry, so the scan stays
			if (expiresAtProperty && !nextExpiresAtProperty) retainExpiryScan = true;
			expiresAtProperty = nextExpiresAtProperty;
			if (gainedExpiresAt && constructed) armExpiryMaintenance();
			hasRelationships = nextHasRelationships;
			this.createdTimeProperty = createdTimeProperty = nextCreatedTimeProperty;
			this.updatedTimeProperty = updatedTimeProperty = nextUpdatedTimeProperty;
			assignTrackedAccessors(this, this);
			// updatedAttributes() re-runs on every schema reload, so rebuild these from scratch rather than
			// accumulating stale/duplicate entries across reloads.
			enumerableAttributeNames = [];
			enumerableRelationDefs.clear();
			enumerableRelationshipNames = [];
			rowAccessGeneration++;
			hasSurfacedComputed = false;
			const resolvedAttributeNames: string[] = [];
			for (const attribute of attributes) {
				const name = attribute.name;
				if (attribute.resolve) {
					resolvedAttributeNames.push(name);
					Object.defineProperty(primaryStore.encoder.structPrototype, name, {
						get() {
							return attribute.resolve(this, contextStorage.getStore()); // it is only possible to get the context from ALS, we don't have a direct reference to the current context
						},
						set(related) {
							// A read-only resolver must never be the reason a record fails to materialize — the
							// same reason the one-to-many branch above installs a no-op.
							if (!attribute.set) reportResolverCollision(name);
							else attribute.set(this, related);
						},
						configurable: true,
						enumerable: attribute.enumerable,
					});
					// The type definition (set early) marks a table-typed attribute; its `.tableClass` may not be
					// assigned yet for self/forward refs, so key table-typedness off the definition, not tableClass.
					const relationDef = attribute.definition || attribute.elements?.definition;
					// Surface on the default read when @enumerable, or when a @computed attribute is NOT
					// table-typed (harper#1484 — computed scalars). Table-typed computeds stay lazy.
					if (attribute.enumerable || (attribute.computed && !relationDef)) enumerableAttributeNames.push(name);
					// Only @enumerable *table-typed* attributes create a serialization edge that can cycle.
					if (attribute.enumerable && relationDef) enumerableRelationDefs.add(relationDef);
					if (attribute.enumerable && attribute.relationship) enumerableRelationshipNames.push(name);
					// Any surfaced non-table @computed can return a live (possibly cyclic) entity at runtime,
					// regardless of its declared scalar type — the static edge graph can't see it — so route it
					// through the guarded serialization path.
					if (attribute.computed && !relationDef) hasSurfacedComputed = true;
				}
			}
			this.enumerableRelationDefs = enumerableRelationDefs;
			// Re-install each reload so the toJSON closure captures the rebuilt name list; if a reload
			// removed all enumerable/computed-scalar attributes, drop the now-unneeded toJSON.
			if (enumerableAttributeNames.length > 0)
				installEnumerableToJSON(primaryStore.encoder.structPrototype, this, hasSurfacedComputed);
			else if (primaryStore.encoder.structPrototype.toJSON) delete primaryStore.encoder.structPrototype.toJSON;
			// Undefined rather than an empty set for a table with no resolved attributes: that is the
			// check which keeps the projection off an unaffected store's write path.
			const resolvedAttributeNamesSet = resolvedAttributeNames.length > 0 ? new Set(resolvedAttributeNames) : undefined;
			for (const name of primaryStore.encoder.resolvedAttributeNamesList ?? []) {
				if (!resolvedAttributeNamesSet?.has(name)) delete primaryStore.encoder.structPrototype[name];
			}
			primaryStore.encoder.resolvedAttributeNames = resolvedAttributeNamesSet;
			primaryStore.encoder.resolvedAttributeNamesList = resolvedAttributeNames;
			primaryStore.encoder.surfacedToJSON = primaryStore.encoder.structPrototype.toJSON;
		}
		/** Whether a record can reside on only some nodes: a residency policy or hook, or the database's `replicateTo`. */
		static residesOnSubset(): boolean {
			return Boolean(
				residencyPolicy ||
				TableResource.getResidency !== defaultGetResidency ||
				TableResource.getResidencyById ||
				replicateToCount >= 0
			);
		}
		static requiresApplicationCodeToReplicate(): boolean {
			if (TableResource.getResidency !== defaultGetResidency || TableResource.getResidencyById) return true;
			for (const attribute of attributes) {
				if (!attribute.computed || !(indices[attribute.name] || attribute.indexed)) continue;
				const resolver = this.userResolvers[attribute.name];
				const schemaExpression = attribute.computedFromExpression && schemaExpressionResolvers.has(resolver);
				if (typeof resolver === 'function' && !resolver.unresolved && !schemaExpression) return true;
			}
			return false;
		}
		// #section: computed-history
		static unresolvedComputedIndexes(): string[] {
			const unresolved = [];
			for (const attribute of attributes) {
				if (!attribute.computed || !indices[attribute.name]) continue;
				const resolver = this.userResolvers[attribute.name];
				if (!resolver || resolver.unresolved) unresolved.push(attribute.name);
			}
			return unresolved;
		}
		static #computedIndexDeprecationLogged = false;
		static setComputedAttribute(attribute_name, resolver) {
			const attribute = findAttribute(attributes, attribute_name);
			if (!attribute) {
				console.error(`The attribute "${attribute_name}" does not exist in the table "${tableName}"`);
				return;
			}
			if (!attribute.computed) {
				console.error(`The attribute "${attribute_name}" is not defined as computed in the table "${tableName}"`);
				return;
			}
			if (
				typeof resolver === 'function' &&
				!resolver.unresolved &&
				Boolean(indices[attribute_name] || attribute.indexed)
			) {
				if (!TableResource.#computedIndexDeprecationLogged) {
					TableResource.#computedIndexDeprecationLogged = true;
					harperLogger.warn?.(
						`Table '${databaseName}.${tableName}' assigned setComputedAttribute for the indexed @computed attribute '${attribute_name}', which is deprecated as of Harper 5.4 and unsupported on replication pool workers: they load no application code, cannot maintain this index, and refuse to replicate the database. Define the attribute with @computed(from: "<expression>"), which every thread evaluates, or set replication.threads: 0 in harper-config.yaml to keep using setComputedAttribute.`
					);
				}
			}
			this.userResolvers[attribute_name] = resolver;
			if (deferComputedIndexRepair) return;
			// registered by the application, so a later declaration that drops a function `from` keeps it
			functionFromResolvers.delete(attribute_name);
			if (!isBranch) requestComputedIndexRepair(TableResource);
		}
		/**
		 * Override the default embedder for an `@embed` attribute. Return the vector to
		 * store at `attribute_name`. The embedder receives the write payload (the fields
		 * present in the PUT/PATCH body), not the post-merge record, so multi-field
		 * concatenation only works when all source fields are in the same write.
		 */
		static setEmbedAttribute(attribute_name: string, embedder: Embedder): void {
			const attribute = findAttribute(attributes, attribute_name);
			if (!attribute) {
				console.error(`The attribute "${attribute_name}" does not exist in the table "${tableName}"`);
				return;
			}
			if (!attribute.embed) {
				console.error(`The attribute "${attribute_name}" is not declared with @embed in the table "${tableName}"`);
				return;
			}
			this.userEmbedders[attribute_name] = embedder;
			this.userSetEmbedders.add(attribute_name);
		}
		/**
		 * Override the default decider for a `@decide` attribute. Return `{ value, probability }`
		 * to store at the attribute and its confidence attribute, or `null` to clear both. The
		 * value must be one the directive allows, and the probability is required when the
		 * directive names a confidence attribute. Like an embedder, the decider receives the write
		 * payload, not the post-merge record, and a `signal` that aborts when a sibling hook fails.
		 */
		static setDecideAttribute(attribute_name: string, decider: Decider): void {
			const attribute = findAttribute(attributes, attribute_name);
			if (!attribute) {
				console.error(`The attribute "${attribute_name}" does not exist in the table "${tableName}"`);
				return;
			}
			if (!attribute.decide) {
				console.error(`The attribute "${attribute_name}" is not declared with @decide in the table "${tableName}"`);
				return;
			}
			this.userDeciders[attribute_name] = decider;
			this.userSetDeciders.add(attribute_name);
		}
		static async deleteHistory(endTime = 0, cleanupDeletedRecords = false): Promise<number> {
			// a RocksDB log, shared by every table in the database, loses only whole files
			if (isRocksDB && !cleanupDeletedRecords) return 0;
			const maxConcurrentRemovals = isRocksDB ? MAX_CONCURRENT_HISTORY_REMOVALS : MAX_CONCURRENT_LMDB_HISTORY_REMOVALS;
			const inFlightRemovals = new Set<Promise<void>>();
			const removalSlotWaiters: Array<() => void> = [];
			let removalsAttempted = 0;
			let removalsSucceeded = 0;
			let firstRemovalError: unknown;
			function startRemoval(remove: () => MaybePromise<void>, errorMessage: string, onSuccess?: () => void): void {
				removalsAttempted++;
				const removal = new Promise<void>((resolve) => resolve(remove()))
					.then(
						() => {
							removalsSucceeded++;
							onSuccess?.();
						},
						(error) => {
							// capture before logging: a throwing logger must not cost us the error we may rethrow
							if (firstRemovalError === undefined) firstRemovalError = error;
							harperLogger.warn(errorMessage, error);
						}
					)
					.catch(() => undefined)
					.finally(() => {
						inFlightRemovals.delete(removal);
						removalSlotWaiters.shift()?.();
					});
				inFlightRemovals.add(removal);
			}
			function queueRemoval(
				remove: () => MaybePromise<void>,
				errorMessage: string,
				onSuccess?: () => void
			): Promise<void> | undefined {
				if (inFlightRemovals.size >= maxConcurrentRemovals) {
					return new Promise<void>((resolve) => {
						removalSlotWaiters.push(resolve);
					}).then(() => startRemoval(remove, errorMessage, onSuccess));
				}
				startRemoval(remove, errorMessage, onSuccess);
			}
			const drainRemovals = () => Promise.all(inFlightRemovals);
			let entriesDeleted = 0;
			let pruneEnd = endTime;
			if (!isRocksDB) {
				// A bound above everything reachable must not be recorded as the floor: the floor only rises
				// and a store with a record is never re-stamped, so it would never come down, for every table in
				// this database. `boundedAuditPruneEnd` clamps the cutoff to just above the newest key in the
				// log, and the scan below uses that same value as its range end, so the prune cannot remove an
				// entry the floor does not cover.
				pruneEnd = boundedAuditPruneEnd(auditStore, endTime);
				raiseAuditFloor(auditStore, pruneEnd);
				try {
					for (const auditRecord of auditStore.getRange({
						// must not be zero: 0 encodes to all zero bytes and so overlaps the symbol keys, as in
						// getHistory below
						start: 1,
						end: pruneEnd,
					})) {
						await rest(); // yield to other async operations
						if (auditRecord.tableId !== tableId) continue;
						const backpressure = queueRemoval(
							() => removeAuditEntry(auditStore, auditRecord),
							'Error removing audit entry during deleteHistory',
							() => {
								entriesDeleted++;
							}
						);
						if (backpressure) await backpressure;
					}
				} finally {
					await drainRemovals();
				}
			}
			if (cleanupDeletedRecords) {
				// this is separate procedure we can do if the records are not being cleaned up by the audit log. This shouldn't
				// ever happen, but if there are cleanup failures for some reason, we can run this to clean up the records
				try {
					for (const entry of primaryStore.getRange({ start: 0, versions: true })) {
						const { key, value, localTime, version } = entry;
						await rest(); // yield to other async operations
						const auditTime =
							isRocksDB && version != null
								? resolveAuditHead(key, version, entry.nodeId, entry.additionalAuditRefs).txnLogKey
								: localTime;
						if (value === null && version != null && auditTime < pruneEnd) {
							const backpressure = queueRemoval(
								() => primaryStore.remove(key, version),
								'Error removing deleted record during deleteHistory'
							);
							if (backpressure) await backpressure;
						}
					}
				} finally {
					await drainRemovals();
				}
			}
			if (removalsAttempted > 0 && removalsSucceeded === 0) {
				// zero progress must not report the same success as "nothing was eligible" (see DESIGN.md);
				// partial failures stay best-effort, logged and excluded from the returned count
				throw firstRemovalError ?? new Error('Every removal attempted during deleteHistory failed');
			}
			return entriesDeleted;
		}
		static async *getHistory(startTime = 0, endTime = Infinity) {
			const historyEntry = historyEntryReader();
			try {
				for (const auditRecord of auditStore.getRange({
					start: startTime || 1, // if startTime is 0, we actually want to shift to 1 because 0 is encoded as all zeros with audit store's special encoder, and will include symbols
					end: endTime,
				})) {
					await rest(); // yield to other async operations
					if (isHistoryEntry(auditRecord)) yield historyEntry(auditRecord);
				}
			} finally {
				historyEntry.close();
			}
		}
		static async getHistoryOfRecord(id) {
			const history = [];
			if (id == undefined) throw new Error('An id is required');
			const historyEntry = historyEntryReader(id, true);
			try {
				const isEntryOfRecord = (auditRecord) => {
					if (auditRecord.tableId !== tableId) return false;
					const recordId = auditRecord.recordId;
					if (
						recordId === undefined &&
						(auditRecord.type === 'put' ||
							auditRecord.type === 'patch' ||
							auditRecord.type === 'delete' ||
							auditRecord.type === 'invalidate')
					)
						historyEntry.memo.stopOptimizing();
					return compareKeys(recordId, id) === 0;
				};
				const unlinkedEntries = async (end: number) => {
					const entries = [];
					let sinceYield = 0;
					historyEntry.memo.beginRange();
					const range = auditStore.getRange({ start: 1, end });
					for (const auditRecord of range) {
						const matches = isEntryOfRecord(auditRecord);
						historyEntry.memo.observe(auditRecord, matches);
						if (auditRecord.txnLogKey < end && matches && isHistoryEntry(auditRecord))
							entries.push(historyEntry(auditRecord));
						if (++sinceYield >= REPLAY_YIELD_INTERVAL) {
							sinceYield = 0;
							await rest();
						}
					}
					historyEntry.memo.finishRange(range);
					return entries;
				};
				const entry = primaryStore.getEntry(id);
				if (!entry) return await historyEntry.settle(await unlinkedEntries(Infinity));
				let nextVersion = isRocksDB
					? resolveAuditHead(id, entry.version, entry.nodeId, entry.additionalAuditRefs).txnLogKey
					: entry.localTime;
				if (!nextVersion) return history;
				const auditWindow = 100;
				let start: number;
				let endsAtUnlinkedWrite: boolean;
				const lateRefs = isRocksDB && entry.additionalAuditRefs ? [...entry.additionalAuditRefs] : [];
				const returned = new Set<string>();
				do {
					await rest(); // yield to other async operations
					const windowItems = [];
					let highestPreviousVersion = 0;
					start = nextVersion - auditWindow;
					endsAtUnlinkedWrite = false;
					historyEntry.memo.beginRange();
					const range = auditStore.getRange({ start, end: nextVersion + 0.001 });
					for (const auditRecord of range) {
						const matches = isEntryOfRecord(auditRecord);
						historyEntry.memo.observe(auditRecord, matches);
						if (matches && isHistoryEntry(auditRecord)) {
							const oldestInWindow = windowItems.length === 0;
							windowItems.push(historyEntry(auditRecord));
							if (isRocksDB) {
								returned.add(transactionIdentity(auditRecord.nodeId, auditRecord.txnLogKey));
								if (auditRecord.previousAdditionalAuditRefs) lateRefs.push(...auditRecord.previousAdditionalAuditRefs);
							}
							const previousVersion = isRocksDB
								? resolveAuditHead(
										id,
										auditRecord.previousVersion,
										auditRecord.previousNodeId,
										auditRecord.previousAdditionalAuditRefs
									).txnLogKey
								: auditRecord.previousVersion;
							if (oldestInWindow) endsAtUnlinkedWrite = !previousVersion;
							if (previousVersion > highestPreviousVersion && previousVersion < start) {
								highestPreviousVersion = previousVersion;
							}
						}
					}
					historyEntry.memo.finishRange(range);
					for (const item of windowItems.reverse()) history.push(item);
					nextVersion = highestPreviousVersion;
				} while (nextVersion);
				history.reverse();
				if (lateRefs.length > 0) {
					let lateItems: any[] | undefined;
					let sinceYield = 0;
					const budget = { remaining: Infinity };
					for (const { pause, entries, range } of lateTransactions(id, lateRefs, returned, budget)) {
						if (pause || ++sinceYield >= REPLAY_YIELD_INTERVAL) {
							sinceYield = 0;
							await rest();
							if (pause) continue;
						}
						historyEntry.memo.beginRange();
						for (const auditRecord of entries) {
							historyEntry.memo.observe(auditRecord, true);
							if (auditRecord.type === 'message') (lateItems ??= []).push(historyEntry(auditRecord));
						}
						historyEntry.memo.finishRange(range);
					}
					if (lateItems) {
						for (const item of lateItems) history.push(item);
						history.sort((a, b) => a.version - b.version);
					}
				}
				// a re-insert after eviction has no predecessor link, so an evictable record may have older history
				if (endsAtUnlinkedWrite && (evictsRecords() || entry.expiresAt != undefined))
					return await historyEntry.settle((await unlinkedEntries(start)).concat(history));
				return await historyEntry.settle(history);
			} finally {
				historyEntry.close();
			}
		}
		static async clear() {
			if (databaseName === 'system' && tableName === RESIDENCY_MAP_TABLE)
				throw new ClientError('Installed shard maps cannot be cleared or dropped', 409);
			const rootStore = primaryStore.rootStore;
			const assertNoFullTextDeclaration = () => {
				const namedPrimaryDescriptor = (dbisDb as any).getSync(`${tableName}/${primaryKey}`);
				const primaryDescriptor = namedPrimaryDescriptor?.isPrimaryKey
					? namedPrimaryDescriptor
					: (dbisDb as any).getSync(`${tableName}/`);
				if (
					TableResource.fullTextIndexes.length > 0 ||
					(rootStore instanceof RocksDatabase &&
						persistedFullTextIndexNames(primaryDescriptor?.fullTextIndexes).length > 0)
				)
					throw new ClientError(
						`Table.clear() is not supported on full-text table '${databaseName}.${tableName}' until whole-table invalidation is crash-safe`,
						501
					);
			};
			let releaseFullTextClearFence: (() => void) | undefined;
			let waitForExistingClear: Promise<boolean> | undefined;
			let admission: void | Promise<void>;
			if (rootStore instanceof RocksDatabase) {
				admission = withUpdateAttributesLockNonBlocking(rootStore, `clear table '${databaseName}.${tableName}'`, () => {
					assertNoFullTextDeclaration();
					releaseFullTextClearFence = acquireFullTextClearFence(rootStore, tableId);
					if (!releaseFullTextClearFence) waitForExistingClear = waitForFullTextClear(rootStore, tableId);
				});
			} else assertNoFullTextDeclaration();
			const startClear = () => {
				if (waitForExistingClear) return waitForExistingClear.then(() => TableResource.clear());
				// clear the primary store and every secondary index dbi (same pattern used by
				// runIndexing when rebuilding from scratch), so clear() doesn't leave stale
				// index entries pointing at records that no longer exist.
				const promises = [];
				// The cleared index store held a derived index's durable cursor, and no log entry records the
				// clear, so an idle derived index would otherwise not notice until the next logged write.
				const rebuildDerivedIndexes = () => {
					for (const key in indices) {
						try {
							indices[key].customIndex?.requestDerivedRebuild?.();
						} catch (error) {
							logger.warn?.(`Could not request a rebuild of cleared index ${key} on ${tableName}`, error);
						}
					}
				};
				const settleStartedClears = (synchronousFailure?: { error: unknown }) =>
					Promise.allSettled(promises)
						.then((results) => {
							if (synchronousFailure) throw synchronousFailure.error;
							const values = [];
							for (const result of results) {
								if (result.status === 'rejected') throw result.reason;
								values.push(result.value);
							}
							return values;
						})
						.finally(rebuildDerivedIndexes)
						.finally(releaseFullTextClearFence);
				try {
					promises.push(primaryStore.clear());

					for (const key in indices) {
						const index = indices[key];
						index.customIndex?.resetDerivedStorage?.();
						promises.push(index.clearAsync ? index.clearAsync() : index.clear());
					}
					return settleStartedClears();
				} catch (error) {
					if (promises.length > 0) return settleStartedClears({ error });
					releaseFullTextClearFence?.();
					throw error;
				}
			};
			return admission instanceof Promise ? admission.then(startClear) : startClear();
		}
		/** Release everything makeTable() registered process-wide; the class must not be used afterwards. */
		static cleanup({ closing = false }: { closing?: boolean } = {}) {
			disposed = true;
			const armerKey = `${primaryStore.path}:${tableId}`;
			const armers = replicaEvictionArmers.get(armerKey);
			armers?.delete(armReplicaEviction);
			if (armers?.size === 0) replicaEvictionArmers.delete(armerKey);
			TableResource.getResource = closing ? closedResource : unavailableResource;
			void TableResource.derivedIndexRuntime
				?.close()
				.catch((error) => logger.warn?.(`Derived index shutdown failed for ${databaseName}.${tableName}`, error));
			stopMaintenance();
			deleteCallbackHandle?.remove();
			removeStorageReclamationHandler(primaryStore.path, reclamationHandler);
		}
		static async closeMaintenance(deadline?: number): Promise<void> {
			const startedAt = Date.now();
			const defaultTimeout = getDatabaseCommitDrainTimeoutMilliseconds();
			const timeoutMilliseconds = deadline === undefined ? defaultTimeout : Math.max(0, deadline - startedAt);
			const resolvedDeadline = deadline ?? startedAt + timeoutMilliseconds;
			stopMaintenance();
			const timeoutError = () => new DatabaseDrainTimeoutError(databaseName, timeoutMilliseconds);
			await settleBeforeDeadline([lastEvictionCompletion], resolvedDeadline, timeoutError);
			for (;;) {
				const pending = [...maintenanceCommits];
				if (pending.length === 0) return;
				await settleBeforeDeadline(pending, resolvedDeadline, timeoutError);
			}
		}
		static resumeMaintenance(): void {
			if (disposed || !maintenanceClosed) return;
			maintenanceClosed = false;
			lastCleanupInterval = undefined;
			armExpiryMaintenance();
			if (replicaEvictionArmed) armReplicaEviction();
		}
		static _readTxnForContext(context) {
			return txnForContext(context).getReadTxn();
		}
		static _txnForContext(context) {
			return txnForContext(context);
		}
	}
	type _TableResourceMatchesItsDeclaredTypes = [
		AssertNoDrift<MemberDrift<TableResource<ParitySentinel>, TableResourceInstance<ParitySentinel>>>,
		AssertNoDrift<MemberDrift<Omit<typeof TableResource, 'prototype'>, Omit<TableResourceClass, 'prototype'>>>,
		AssertTrue<ExactlyEqual<ConstructorParameters<typeof TableResource>, ConstructorParameters<TableResourceClass>>>,
		AssertTrue<ExactlyEqual<InstanceType<TableResourceClass>, TableResourceInstance<object>>>,
		AssertTrue<ExactlyEqual<TableResourceClass['prototype'], TableResourceInstance>>,
	];
	const tablePrototype = TableResource.prototype;
	// see resources/DESIGN.md before adding a hook
	const tableGetResource = TableResource.getResource;
	const updateResource = TableResource._updateResource;
	const {
		get: tableGet,
		_loadRecord: tableLoadRecord,
		getRecord: tableGetRecord,
		doesExist: tableDoesExist,
	} = tablePrototype;
	registerPrimitiveIdGet(TableResource, (id, context: any, resourceOptions) => {
		if (
			disposed ||
			hasSourceGet ||
			TableResource.loadAsInstance === false ||
			(TableResource as any).getReturnMutable ||
			TableResource.getResource !== tableGetResource ||
			Resource.getResource !== defaultGetResource ||
			TableResource._updateResource !== updateResource ||
			tablePrototype.get !== tableGet ||
			tablePrototype._loadRecord !== tableLoadRecord ||
			tablePrototype.getRecord !== tableGetRecord ||
			tablePrototype.doesExist !== tableDoesExist ||
			context.authorize ||
			context.onlyIfCached ||
			context.isCollection ||
			(TableResource.rowAccess && isRowScopedUser(context.user)) ||
			context[WRITE_CONDITION] ||
			// the general path calls it again on the resolved context (getResource, the Resource constructor)
			context.getContext != null ||
			databaseDropPrepared(tableRootPath) ||
			databaseCommitsSuspended(tableRootStore)
		)
			return NOT_HANDLED;
		checkValidId(id);
		const entry = loadRecord(id, context, resourceOptions, undefined, undefined, entryOf, entryOf);
		if ((entry as any)?.then) {
			// authorization and the instance get run after an asynchronous load on the general path, so they do here
			return new LoadingResource(
				(entry as Promise<Entry>).then((entry) => {
					const resource = new TableResource(id, context);
					TableResource._updateResource(resource, entry);
					return resource;
				})
			);
		}
		return (entry as Entry)?.value ?? null;
	});
	const defaultGetResidency = TableResource.getResidency;
	const throttledCallToSource = throttle(
		async (source, id, sourceContext, existingEntry) => {
			// call the data source if it exists and will fulfill our request for data
			if (sourceImplements(source, 'get')) {
				if (source.available?.(existingEntry) !== false) {
					sourceContext.source = source;
					const resolvedData = await source.get(id, sourceContext);
					if (resolvedData) return resolvedData;
				}
			}
		},
		() => {
			throw new ServerError('Service unavailable, exceeded request queue limit for resolving cache record', 503);
		},
		undefined,
		`cache resolution for ${tableName}`
	);

	defaultAllowReads.add(TableResource.prototype.allowRead);
	try {
		TableResource.updatedAttributes(); // on creation, update accessors as well
		// Cold cleanup also covers replicas admitted before an index was dropped.
		// Select the joint interval before a catalog TTL arms the first timer.
		replicaTableKnown = Boolean(options.catalogMayHaveReplicas);
		replicaEvictionArmed = Boolean(replicaTableKnown && replicaExpirationMs);
		// anything but absent or zero is validated here: a peer's definition reaches a create unvalidated
		if ((expirationMs !== undefined && expirationMs !== 0) || evictionMs !== 0) {
			ttlFromLoad = true;
			try {
				TableResource.setTTLExpiration({ expiration: (expirationMs ?? 0) / 1000, eviction: evictionMs / 1000 });
			} finally {
				ttlFromLoad = false;
			}
		} else armExpiryMaintenance();
		constructed = true;
	} catch (error) {
		TableResource.cleanup();
		throw error;
	}
	if (isRocksDB) {
		const armerKey = `${primaryStore.path}:${tableId}`;
		let armers = replicaEvictionArmers.get(armerKey);
		if (!armers) replicaEvictionArmers.set(armerKey, (armers = new Set()));
		armers.add(armReplicaEviction);
		if (replicaEvictionArmed) armReplicaEviction();
	}
	registerStoreTable(primaryStore, () => isNodeLocalTable(TableResource));
	tableSubscribeMethods.add(TableResource.prototype.subscribe);
	return TableResource;
	/**
	 * Every subscription's live listener, one function for the table: the commit broadcast calls it with
	 * `this` bound to the subscription, which carries its `state`.
	 */
	function subscriptionListener(this: any, id: Id, auditRecord?: any, txnLogKey?: any, beginTxn?: any) {
		const state: SubscriberState = this.state;
		if (state.dropDuringReplay) return;
		try {
			if (isLockControlType(auditRecord.type)) return;
			if (auditRecord.type === 'reload' && !state.rawEvents && databaseName !== 'system') {
				// back-filled rows have no history, so no later position or certificate can pass the marker
				if ((state.closesOnGap && !state.resendsReloadInBand) || state.endsAtReload)
					return void this.close(new ResumeHistoryUnavailableError(RELOAD_REFUSAL));
				fenceReload(state, txnLogKey);
				if (state.pendingRealTimeQueue) return void (state.reloadPending = true);
				return scheduleReloadResnapshot(state);
			}
			const event = this.sharesLiveEvents
				? sharedLiveEvent(state, id, auditRecord, txnLogKey, beginTxn)
				: liveEventFor(state, id, auditRecord, txnLogKey, beginTxn);
			if (!event) return;
			if (rulesMoved(state, event)) {
				if (!this.closed) this.close();
				return;
			}
			// Filtered on arrival. An event held for after a replay is filtered again when the replay sends it, since what
			// it sends can be refreshed to the record's current value.
			if (state.allowsEvent && !state.allowsEvent(event)) return;
			if (state.pendingRealTimeQueue) {
				event[QUEUED_ORIGIN] = auditRecord.nodeId ?? 0;
				state.pendingRealTimeQueue.push(event);
				// credited with the replay events the reader took since the last. A reader holding nothing it was sent is not
				// behind: the replay has nothing for it yet (a history it is still collecting, rows its filter hides)
				const queued = this.queue?.length ?? 0;
				const taken = state.replaySent - queued;
				state.pendingLag = Math.max(0, state.pendingLag - (taken - state.pendingTaken));
				state.pendingTaken = taken;
				if (queued > 0 && ++state.pendingLag > state.queueLimit) {
					state.pendingRealTimeQueue.length = 0;
					this.overflow();
				}
			} else {
				if (databaseName !== 'system') {
					recordAction(auditRecord.size ?? 1, 'db-message', tableName, null);
				}
				this.send(event);
			}
		} catch (error) {
			logger.error?.(error);
			// a later position or certificate cannot pass an event it failed to deliver
			if (state.closesOnGap) this.close(error);
		}
	}
	/**
	 * Tracks what a progress-reporting subscription sends and installs its `progress()` and checkpoints: shared
	 * functions over the `progressState` it carries, each installed as a closure over the subscription alone,
	 * so it can be called detached. `goLive` marks it live once its replay is done.
	 */
	function trackSubscriptionProgress(
		subscription: any,
		request: SubscriptionRequest,
		resuming: boolean,
		collection: boolean,
		plan: ResumePlan | undefined,
		checkpointScopeId: string,
		filtersWithoutKey: boolean
	): void {
		// a checkpoint resume's scalar shadow is just below its lowest boundary, which is not yet delivered; a
		// zero boundary stays 0, the start of the log
		let planFloor: number | undefined;
		if (plan) {
			for (const { boundary } of plan.boundaries.values()) if (!(planFloor <= boundary)) planFloor = boundary;
			if (planFloor > 0) planFloor = positionBefore(planFloor);
		}
		const progress: ProgressState = {
			requestedStartTime: request.startTime,
			resuming,
			collection,
			plan,
			planFloor,
			checkpointScopeId,
			filtersWithoutKey,
			unresumableThrough: isRocksDB ? unresumableThrough(auditStore.rootStore) : 0,
			live: false,
			floor: undefined,
			replayLeftEntriesToLive: false,
			lateSends: [],
			lateHead: 0,
			highestSent: -Infinity,
			queueSend: subscription.send,
		};
		subscription.progressState = progress;
		subscription.unresumableThrough = progress.unresumableThrough;
		subscription.sentCount = 0;
		subscription.send = sendTrackingLate;
		subscription.lowestLateUnconsumed = (consumed: number) => lowestLateUnconsumed(subscription, consumed);
		subscription.progress = () => subscriptionProgress(subscription);
		subscription.checkpoint = (holds?: Map<number, number>) => subscriptionCheckpoint(subscription, holds);
		// the lowest boundary, for a consumer that only needs to know what can no longer be delivered anew
		subscription.checkpointFloor = (holds?: Map<number, number>) => subscriptionCheckpointFloor(subscription, holds);
		if (request.checkpointInterval !== undefined) {
			let lastEmitted: string | undefined;
			// What the last checkpoint was computed from. A capture of equal floors keeps their object, and a queue
			// that nothing entered or left holds what it held, so the same three mean the same checkpoint.
			let emittedFloors: CertifiedFloors | undefined;
			let emittedQueued = 0;
			let emittedSent = 0;
			progress.emitCheckpoint = () => {
				// a replay's boundaries can name origins the client's token did not, so they wait for the replay to be verified
				if (!progress.live) return;
				try {
					const floors = certifiedFloors(subscription);
					const queued = subscription.queue?.length ?? 0;
					if (
						floors !== undefined &&
						floors === emittedFloors &&
						queued === emittedQueued &&
						(queued === 0 || subscription.sentCount === emittedSent)
					)
						return;
					const checkpoint = subscription.checkpoint!();
					if (!checkpoint) return;
					const encoded = JSON.stringify(checkpoint);
					if (encoded !== lastEmitted && !subscription.send({ type: 'checkpoint', checkpoint })) return;
					lastEmitted = encoded;
					emittedFloors = floors;
					emittedQueued = subscription.queue?.length ?? 0;
					emittedSent = subscription.sentCount;
				} catch (error) {
					failSubscription(subscription, error);
				}
			};
			const timer = setInterval(() => {
				if (!isSubscriptionActive(subscription) || !progress.emitCheckpoint) return clearInterval(timer);
				progress.emitCheckpoint();
			}, request.checkpointInterval);
			timer.unref?.();
			subscription.on('close', () => clearInterval(timer));
		}
	}
	function sendTrackingLate(this: any, event: any) {
		const progress: ProgressState = this.progressState;
		const lateSends = progress.lateSends;
		// a for-await consumer takes the next event only after finishing the last, so only that one can be in hand;
		// a close's final message follows a queue it emptied, whose late events were discarded, not consumed
		if (lateSends.length > 0 && this.closedWith === undefined)
			pruneLate(progress, this.sentCount - (this.queue?.length ?? 0) - 1);
		const ordinal = ++this.sentCount;
		const key = event?.localTime;
		if (typeof key === 'number' && !event.fromScan) {
			if (key < progress.highestSent) {
				while (lateSends.length > progress.lateHead && lateSends[lateSends.length - 1] >= key) lateSends.length -= 2;
				lateSends.push(ordinal, key);
			} else progress.highestSent = key;
		}
		return progress.queueSend.call(this, event);
	}
	function pruneLate(progress: ProgressState, through: number) {
		const lateSends = progress.lateSends;
		while (progress.lateHead < lateSends.length && lateSends[progress.lateHead] <= through) progress.lateHead += 2;
		if (progress.lateHead === lateSends.length) lateSends.length = progress.lateHead = 0;
		else if (progress.lateHead > 64 && progress.lateHead * 2 > lateSends.length) {
			lateSends.splice(0, progress.lateHead);
			progress.lateHead = 0;
		}
	}
	function lowestLateUnconsumed(subscription: any, consumed: number): number | undefined {
		const progress: ProgressState = subscription.progressState;
		pruneLate(progress, consumed);
		return progress.lateHead < progress.lateSends.length ? progress.lateSends[progress.lateHead + 1] : undefined;
	}
	function beforeLive(subscription: any): number | undefined {
		const progress: ProgressState = subscription.progressState;
		return progress.plan
			? progress.planFloor
			: progress.resuming
				? progress.collection
					? (subscription.replayedThrough ?? progress.requestedStartTime)
					: progress.requestedStartTime
				: progress.requestedStartTime === undefined
					? subscription.registeredThrough
					: undefined;
	}
	function subscriptionProgress(subscription: any): number | undefined {
		if (!isSubscriptionActive(subscription)) return;
		const progress: ProgressState = subscription.progressState;
		if (!progress.live) return beforeLive(subscription);
		const certified = certifiedThrough(subscription);
		if (progress.floor === undefined) return certified;
		return certified === undefined || certified < progress.floor ? progress.floor : certified;
	}
	function goLive(subscription: any) {
		const progress: ProgressState = subscription.progressState;
		progress.floor = beforeLive(subscription);
		if (progress.resuming && progress.collection && !progress.plan) {
			const replayThrough = progress.floor;
			const sameThread = subscription.subscriptions.tables.envs.sameThread === true;
			// The replay walked committed keys; only the pre-replay sample also bounds still-open writes. One that
			// left committed entries to the broadcast may have passed their keys, so a pass certifies its key.
			const walked = progress.replayLeftEntriesToLive ? progress.requestedStartTime : replayThrough;
			progress.floor =
				sameThread || subscription.localResumeStart === undefined
					? undefined
					: Math.min(walked, subscription.localResumeStart);
			if (!sameThread && replayThrough > progress.requestedStartTime)
				completedReplayThrough(subscription, replayThrough);
		}
		progress.live = true;
		// a certified subscription takes every live entry from here: the key gate would drop a late
		// lower-key commit that a floor then certifies as delivered
		subscription.ungated = true;
		// a consumer that drops before the first interval would otherwise hold no checkpoint
		progress.emitCheckpoint?.();
	}
	function replayBoundaries(progress: ProgressState): Map<string, MemberBoundary> | undefined {
		if (!progress.plan) return;
		for (const { generation } of progress.plan.boundaries.values()) if (typeof generation !== 'string') return;
		return progress.plan.boundaries;
	}
	function liveBoundaries(subscription: any, holds?: Map<number, number>): Map<string, MemberBoundary> | undefined {
		const certified = certifiedFloors(subscription);
		if (!certified) return;
		// an event handed to the queue and not yet taken holds its origin's boundary
		const queued = new Map<number, number>();
		// an event with no origin tag holds every boundary; a snapshot row (`fromScan`) is state, not a log
		// position, and is never replayed, so it holds nothing
		let untagged = Infinity;
		for (const event of subscription.queue ?? []) {
			const key = event?.localTime;
			if (typeof key !== 'number' || event.fromScan) continue;
			const origin = event[ORIGIN_ID];
			if (typeof origin !== 'number') {
				if (key < untagged) untagged = key;
				continue;
			}
			if (!(queued.get(origin) <= key)) queued.set(origin, key);
		}
		const boundaries = new Map<string, MemberBoundary>();
		for (const [nodeId, state] of certified.origins) {
			let boundary = state.floor!;
			if (untagged < boundary) boundary = untagged;
			const pending = queued.get(nodeId);
			if (pending < boundary) boundary = pending;
			const held = holds?.get(nodeId);
			if (held < boundary) boundary = held;
			boundaries.set(state.name, { boundary, generation: state.generation! });
		}
		// the local log is where a reload marker lies, and a resume reads it from the folded start
		const localStart = resumeBoundary(boundaries, certified.origins.get(getThisNodeId(auditStore))?.name);
		if (!(localStart > subscription.progressState.unresumableThrough)) return;
		return boundaries;
	}
	function currentBoundaries(subscription: any, holds?: Map<number, number>) {
		const progress: ProgressState = subscription.progressState;
		if (!isSubscriptionActive(subscription) || progress.filtersWithoutKey || !isRocksDB) return;
		return progress.live ? liveBoundaries(subscription, holds) : replayBoundaries(progress);
	}
	function subscriptionCheckpoint(subscription: any, holds?: Map<number, number>): SubscriptionCheckpoint | undefined {
		const boundaries = currentBoundaries(subscription, holds);
		if (!boundaries) return;
		return Object.freeze(encodeCheckpoint(subscription.progressState.checkpointScopeId, boundaries));
	}
	function subscriptionCheckpointFloor(subscription: any, holds?: Map<number, number>): number | undefined {
		const boundaries = currentBoundaries(subscription, holds);
		if (!boundaries) return;
		let floor = Infinity;
		for (const { boundary } of boundaries.values()) if (boundary < floor) floor = boundary;
		return floor;
	}
	/** The event a buffered live event is kept as once the record has moved on: undefined drops it. */
	function keepCurrentRecordEvent(event: any, getFullRecord: boolean) {
		const type = event.type;
		if (
			event.id === undefined ||
			!(type === 'put' || type === 'patch' || type === 'delete' || type === 'invalidate' || type === 'relocate')
		)
			return event;
		const entry = primaryStore.getEntry(event.id);
		if (!entry || entry.version <= event.version) return event;
		if (!getFullRecord) return;
		// a live event is shared with the record's other subscribers (sharedLiveEvent), so it is copied, not rewritten
		return {
			...event,
			value: entry.value,
			version: entry.version,
			type: entry.metadataFlags & INVALIDATED ? 'invalidate' : entry.value ? 'put' : 'delete',
		};
	}
	function liveEventFor(state: SubscriberState, id: Id, auditRecord: any, localTime: number, beginTxn: any) {
		const event = eventFromAudit(state, id, auditRecord, localTime, beginTxn, true);
		if (event && state.reportingProgress) event[ORIGIN_ID] = auditRecord.nodeId ?? 0;
		return event;
	}
	/**
	 * The live event for one audit record, built once and shared by every subscription of the record on this thread
	 * that takes shared events (`sharesLiveEvents`) and whose inputs to eventFromAudit match: the commit broadcast
	 * hands each the same audit record, id and log key, so only the subscriber's own flags and its transaction
	 * delimiter can differ, and a progress-reporting subscriber's origin tag is one of those flags. Each delivery path
	 * writes to an event it does not own only through a copy (projectDeliveries, keepCurrentRecordEvent).
	 *
	 * The events are kept on the audit record, which a notify pass decodes afresh and drops once it has delivered it,
	 * so they live no longer than it and need nothing of their own to clear them.
	 */
	function sharedLiveEvent(state: SubscriberState, id: Id, auditRecord: any, localTime: number, beginTxn: any) {
		const variant =
			(state.getFullRecord ? 1 : 0) |
			(state.includeSuperseded ? 2 : 0) |
			(state.reportingProgress ? 4 : 0) |
			(beginTxn ? 8 : 0);
		const first: SharedLiveEvent | undefined = auditRecord[SHARED_LIVE_EVENTS];
		for (let shared = first; shared; shared = shared.next) {
			if (
				shared.variant === variant &&
				shared.store === primaryStore &&
				shared.id === id &&
				shared.localTime === localTime
			)
				return shared.event;
		}
		const event = liveEventFor(state, id, auditRecord, localTime, beginTxn);
		auditRecord[SHARED_LIVE_EVENTS] = { store: primaryStore, id, localTime, variant, event, next: first };
		return event;
	}
	function eventFromAudit(
		state: SubscriberState,
		id: Id,
		auditRecord: any,
		localTime: number,
		beginTxn?: boolean,
		live?: boolean,
		history?: ReplayReader | HistoryMemo
	) {
		const { getFullRecord } = state;
		let type = auditRecord.type;
		let value;
		let version = auditRecord.version;
		const isMutation =
			type === 'put' || type === 'patch' || type === 'delete' || type === 'invalidate' || type === 'relocate';
		if (isMutation && !state.includeSuperseded) {
			if (id === undefined) return;
			const entry = currentEntryForAudit(primaryStore, id, auditRecord);
			if (!entry) return;
			if (entry.version !== auditRecord.version) {
				// The newer version's event may have gone out before this write was merged into it.
				if (!(live && getFullRecord && wasMergedInto(entry, localTime, auditRecord.nodeId ?? 0))) return;
				version = entry.version;
			}
			if (getFullRecord) {
				value = entry?.value;
				type = entry?.metadataFlags & INVALIDATED ? 'invalidate' : value ? 'put' : 'delete';
			} else value = auditRecord.getValue?.(primaryStore, false, localTime);
		} else {
			value =
				history instanceof ReplayReader
					? history.read(auditRecord, localTime)
					: auditRecord.getValue?.(primaryStore, getFullRecord, localTime, history);
			if (getFullRecord && type === 'patch') type = 'put';
		}
		return { id, localTime, value, version, type, beginTxn, size: auditRecord.size };
	}
	function sendSubscriptionEvent(state: SubscriberState, event: any, alreadyFiltered = false) {
		const { subscription, allowsEvent } = state;
		if (!isSubscriptionActive(subscription)) return false;
		if (rulesMoved(state, event)) {
			if (!subscription.closed) subscription.close();
			return false;
		}
		// Covers the pendingRealTimeQueue drain and the reload re-snapshot (#495) delivery.
		if (!alreadyFiltered && allowsEvent && !allowsEvent(event)) return isSubscriptionActive(subscription);
		if (!isSubscriptionActive(subscription)) return false;
		if (databaseName !== 'system') {
			recordAction(event.size ?? 1, 'db-message', tableName, null);
		}
		if (!subscription.send(event)) return false;
		state.replaySent++;
		return true;
	}
	// A copyApply base copy back-fills rows as snapshots with NO per-row audit entries, so the live
	// listener never fires for them and an already-connected subscriber would miss them until
	// the next direct write. After the copy, a whole-table 'reload' marker is delivered to it (id=null).
	// For a user table we react by re-delivering the subscription's current scope as ordinary 'put'
	// events — so EVERY consumer that funnels through subscribe() (MQTT, SSE, WS) recovers the records
	// uniformly, with no per-protocol handling. System-DB reloads are NOT re-snapshotted: their
	// subscribers (knownNodes peer-discovery, hdb_certificate CA install) run a bespoke whole-table
	// rescan off the raw marker, which a per-row re-emit cannot express (it can't drop stale rows).
	// Yields the latest committed value (snapshot:false) and skips tombstones, mirroring the
	// omitCurrent initial-snapshot scan.
	async function* currentScopeRecords(state: SubscriberState) {
		const { thisId, subscription } = state;
		if (!isSubscriptionActive(subscription)) return;
		if (state.isCollection) {
			let sinceYield = 0;
			let now = Date.now();
			for (const { key: id, value, version, localTime, expiresAt, size } of primaryStore.getRange({
				start: thisId ?? false,
				end: thisId == null ? undefined : [thisId, MAXIMUM_KEY],
				versions: true,
				snapshot: false, // no need for a snapshot, just want the latest data
			})) {
				if (++sinceYield >= REPLAY_YIELD_INTERVAL) {
					sinceYield = 0;
					await rest();
					if (!isSubscriptionActive(subscription)) return;
					now = Date.now();
				}
				if (!value) continue; // skip tombstones
				if (isHiddenExpiry(expiresAt, now)) continue;
				yield { id, localTime, value, version, type: 'put', size, fromScan: true };
				if (subscription.queue?.length > EVENT_HIGH_WATER_MARK) {
					// the queue can drain and then close before this resumes
					if ((await subscription.waitForDrain()) === false || !isSubscriptionActive(subscription)) return;
					now = Date.now();
				}
			}
		} else {
			const entry = primaryStore.getEntry(thisId);
			if (entry?.value && !isHiddenExpiry(entry?.expiresAt)) yield currentRecordEvent(thisId, entry);
		}
	}
	// Drain the current scope into the subscription with the same back-pressure as the live path.
	// Coalesced: a marker that arrives while a re-snapshot is running just re-arms it once more (so
	// markers for several tables, or a marker landing mid-scan, are not lost), and we never run two
	// scans concurrently. The first thing it does is `await rest()` (a setImmediate macrotask), so the
	// scan never executes inside the synchronous broadcast listener — which on the same-thread
	// aftercommit path holds an inter-thread lock that must not span event-loop turns.
	async function runReloadResnapshot(state: SubscriberState) {
		const { subscription } = state;
		state.reloadResnapshotRunning = true;
		try {
			await rest(); // defer off the broadcast listener's stack before scanning
			while (state.reloadResnapshotPending) {
				state.reloadResnapshotPending = false;
				// Subscription.end() nulls `subscriptions`; bail the moment it closes — before, between,
				// or mid-scan — so we never scan + send into a dead queue. pending is already cleared, so
				// the finally re-arm won't re-loop.
				if (!subscription.subscriptions) return;
				if (!(await sendCurrentScope(state))) return;
			}
		} catch (error) {
			// left open, it would stay past rows it never received
			failSubscription(subscription, error);
		} finally {
			state.reloadResnapshotRunning = false;
			// A marker that landed after the last pending-check but before we cleared the flag would
			// otherwise be dropped — re-arm if so (unless the subscription has since closed).
			if (subscription.subscriptions && state.reloadResnapshotPending) scheduleReloadResnapshot(state);
		}
	}
	async function sendCurrentScope(state: SubscriberState): Promise<boolean> {
		try {
			for await (const record of currentScopeRecords(state)) {
				if (!sendSubscriptionEvent(state, record)) return false;
			}
		} catch (error) {
			if (!state.resendsReloadInBand) throw error;
			// An event stream sends its client what the subscription closes with, and a fault's message is the
			// server's. The client's position is void either way: the records it was owed did not all arrive.
			logger.error?.(`Error re-sending ${tableName} after a reload:`, error);
			throw new ResumeHistoryUnavailableError(RESEND_FAILURE);
		}
		return isSubscriptionActive(state.subscription);
	}
	function scheduleReloadResnapshot(state: SubscriberState) {
		if (!state.subscription.subscriptions) return;
		state.reloadResnapshotPending = true;
		if (!state.reloadResnapshotRunning) runReloadResnapshot(state);
	}
	function resolveOverStub(resolver: (record: any) => any, stub: any, name: string) {
		try {
			return resolver(stub);
		} catch (error) {
			// raised by this attribute's resolver or by one it reads through, the refusal must surface
			if (error instanceof PoolWorkerResolverRefusal) throw error;
			logger.trace?.(`No prior value for computed index ${name} of ${tableName} over a stub`, error);
		}
	}
	// For preserveComputed and existingIsStub (an INVALIDATED base is a projection, not a record) see
	// resources/DESIGN.md, residency stubs.
	function updateIndices(
		id: any,
		existingRecord: any,
		record: any,
		options: any,
		preserveComputed: boolean,
		existingIsStub: boolean
	) {
		let hasChanges;
		// iterate the entries from the record
		// for-in is about 5x as fast as for-of Object.entries, and this is extremely time sensitive since it can be
		// inside a write transaction
		// TODO: Make an array version of indices that is faster
		for (const key in indices) {
			const index = indices[key];
			const isIndexing = index.isIndexing;
			const resolver = propertyResolvers[key];
			if (preserveComputed && primaryStore.encoder.resolvedAttributeNames?.has(key)) continue;
			// A null/undefined `record` means the record is being removed entirely (delete/eviction pass
			// record=null), so there are NO values to index — resolve to undefined, not null. `record &&`
			// yields `null` for record===null, which getIndexedValues() then treats as a genuine null field
			// value and (for an indexNulls index — the default for @indexed) re-adds a [null, id] entry after
			// the real [value, id] entry was removed, orphaning it against the now-deleted record. A record
			// that is present but whose attribute is null is a different case (record is a truthy object) and
			// still indexes under null. See harper#1894 (F-149).
			const value = record == null ? undefined : resolver ? resolver(record) : record[key];
			const overStub = existingIsStub && resolver && primaryStore.encoder.resolvedAttributeNames?.has(key);
			const existingValue =
				existingRecord == null
					? undefined
					: resolver
						? overStub
							? resolveOverStub(resolver, existingRecord, key)
							: resolver(existingRecord)
						: existingRecord[key];
			if (value === existingValue && !isIndexing && !overStub) {
				continue;
			}
			if (index.customIndex) {
				index.customIndex.index(id, value, existingValue, options);
				continue;
			}
			hasChanges = true;
			const indexNulls = index.indexNulls;
			// determine what index values need to be removed and added
			let valuesToAdd = getIndexedValues(value, indexNulls) as any[];
			let valuesToRemove = getIndexedValues(existingValue, indexNulls) as any[];
			let isLMDB = !!index.prefetch;
			if (valuesToRemove?.length > 0) {
				// put this in a conditional so we can do a faster version for new records
				// determine the changes/diff from new values and old values
				const setToRemove = new Set(valuesToRemove);
				valuesToAdd = valuesToAdd
					? valuesToAdd.filter((value) => {
							if (setToRemove.has(value)) {
								// a retained value is not removed, and not re-added unless the old value was a guess over a stub
								setToRemove.delete(value);
								return overStub;
							} else {
								// keep in the list of values to add to index
								return true;
							}
						})
					: [];
				valuesToRemove = Array.from(setToRemove);
				if (isLMDB && (valuesToRemove.length > 0 || valuesToAdd.length > 0) && LMDB_PREFETCH_WRITES) {
					// prefetch any values that have been removed or added
					const valuesToPrefetch = valuesToRemove.concat(valuesToAdd).map((v) => ({ key: v, value: id }));
					index.prefetch(valuesToPrefetch, noop);
				}
				//if the update cleared out the attribute value we need to delete it from the index
				for (let i = 0, l = valuesToRemove.length; i < l; i++) {
					index.remove(valuesToRemove[i], id, options);
				}
			} else if (isLMDB && valuesToAdd?.length > 0 && LMDB_PREFETCH_WRITES) {
				// no old values, just new
				index.prefetch(
					valuesToAdd.map((v) => ({ key: v, value: id })),
					noop
				);
			}
			if (valuesToAdd) {
				for (let i = 0, l = valuesToAdd.length; i < l; i++) {
					index.put(valuesToAdd[i], id, options);
				}
			}
		}
		return hasChanges;
	}
	function checkValidId(id) {
		switch (typeof id) {
			case 'number':
				if (isNaN(id)) throw new ClientError('Invalid primary key of NaN', 400);
				return true;
			case 'string':
				if (id.length < 659) return true; // max number of characters that can't expand our key size limit
				if (id.length > MAX_KEY_BYTES) {
					// we can quickly determine this is too big
					throw new ClientError('Primary key size is too large: ' + id.length, 400);
				}
				// TODO: We could potentially have a faster test here, Buffer.byteLength is close, but we have to handle characters < 4 that are escaped in ordered-binary
				break; // otherwise we have to test it, in this range, unicode characters could put it over the limit
			case 'object':
				if (id === null) {
					throw new ClientError('Invalid primary key of null', 400);
				}
				break; // otherwise we have to test it
			case 'bigint':
				if (id < 2n ** 64n && id > -(2n ** 64n)) return true;
				break; // otherwise we have to test it
			default:
				throw new ClientError('Invalid primary key type: ' + typeof id, 400);
		}
		// otherwise it is difficult to determine if the key size is too large
		// without actually attempting to serialize it
		let length: number;
		try {
			length = writeKey(id, TEST_WRITE_KEY_BUFFER, 0);
		} catch (error) {
			if (error instanceof RangeError) throw new ClientError('Primary key size is too large', 400);
			throw error;
		}
		if (length > MAX_KEY_BYTES) throw new ClientError('Primary key size is too large: ' + id.length, 400);
		return true;
	}
	function requestTargetToId(target: RequestTargetOrId): Id {
		return typeof target === 'object' && target ? (target as any).id : (target as Id);
	}
	function isSearchTarget(target: RequestTargetOrId): target is RequestTarget {
		return typeof target === 'object' && target && (target as RequestTarget).isCollection;
	}
	/** installLocal runs before any source load starts: stale-while-revalidate reads the installed instance. */
	function loadRecord<T>(
		id: Id,
		request: Context,
		resourceOptions: any,
		target: RequestTarget | undefined,
		resource: TableResource | undefined,
		installLocal: (resource: TableResource | undefined, entry: Entry | undefined, baseReadTxn?: any) => T,
		installLoaded: (resource: TableResource | undefined, entry: Entry | undefined) => T
	): MaybePromise<T> {
		if (typeof id === 'object' && id && !Array.isArray(id)) {
			throw new Error(`Invalid id ${JSON.stringify(id)}`);
		}
		// RocksDB's async get already returns in-memory reads synchronously; a cached record does not
		// mean its block is still resident, so the hint would only turn a storage miss into a blocking read
		const sync = target?.sync || (!isRocksDB && primaryStore.cache?.get?.(id));
		const txn = txnForContext(request);
		const readTxn = txn.getReadTxn();
		if (readTxn?.isDone) {
			throw new Error('You can not read from a transaction that has already been committed/aborted');
		}
		const readsCommitBase =
			isRocksDB &&
			COMMIT_BASE_METHODS.has(resourceOptions?.method) &&
			!resourceOptions?.ensureLoaded &&
			readTxn &&
			!(readTxn as any).snapshotDisabled;
		// a copy row writes from this load without reloading it, so not from another worker's cached copy
		const readsCopyBase = isRocksDB && resourceOptions?.isCopyApply === true;
		return loadLocalRecord(
			id,
			request,
			{
				transaction: readTxn,
				ensureLoaded: resourceOptions?.ensureLoaded,
				uncachedRead: readsCommitBase || readsCopyBase || undefined,
			},
			sync,
			(entry) => {
				const installed = installLocal(resource, entry, readsCommitBase ? readTxn : undefined);
				if (request.onlyIfCached) {
					// don't go into the loading from source condition, but HTTP spec says to
					// return 504 (rather than 404) if there is no content and the cache-control header
					// dictates not to go to source
					// a primitive-id get that went async has no instance (onlyIfCached can be set while it reads), so check the entry
					if (
						!(resource ? resource.doesExist() : entry?.value) ||
						isHiddenExpiry(entry?.expiresAt) ||
						outOfReadScope(request, entry?.value)
					)
						throw new ServerError('Entry is not cached', 504);
					if (hasSourceGet) setLoadedFromSource(target, false); // mark it as cached
				} else if (resourceOptions?.ensureLoaded) {
					const loadingFromSource = ensureLoadedFromSource(
						((resource ? resource.constructor : TableResource) as any).source,
						id,
						entry,
						request,
						resource,
						target
					);
					if (loadingFromSource) {
						txn?.disregardReadTxn(); // this could take some time, so don't keep the transaction open if possible
						return when(loadingFromSource as Promise<Entry>, (entry) => installLoaded(resource, entry));
					} else if (hasSourceGet) setLoadedFromSource(target, false); // mark it as cached
				}
				return installed;
			}
		);
	}
	function loadLocalRecord(id, context, options, sync, withEntry) {
		if (
			(residencyPolicy ? !residencyPolicy.byAttribute && !hasSecondaryIndices() : TableResource.getResidencyById) &&
			options.ensureLoaded &&
			context?.replicateFrom !== false
		) {
			// this is a special case for when the residency can be determined from the id alone (hash-based sharding),
			// allow for a fast path to load the record from the correct node
			const residency = residencyPolicy
				? residencyOwners(databaseName, calculateResidencySlot(id), residencyPolicy.slots)
				: residencyFromFunction(TableResource.getResidencyById(id));
			if (residency) {
				if (!residency.includes(server.hostname) && sourceLoad) {
					// this record is not on this node, so we shouldn't load it here
					return loadResidentRecord({ key: id, residency }, id, options, withEntry);
				}
			}
		}
		// TODO: determine if we use lazy access properties
		// To prefetch or not to prefetch is one of the biggest questions Harper has to make.
		// Prefetching has important benefits as it allows any page fault to be executed asynchronously
		// in the work threads, and it provides event turn yielding, allowing other async functions
		// to execute. However, prefetching is expensive, and the cost of enqueuing a task with the
		// worker threads and enqueuing the callback on the JS thread and the downstream promise handling
		// is usually at least several times more expensive than skipping the prefetch and just directly
		// getting the entry.
		// Determining if we should prefetch is challenging. It is not possible to determine if a page
		// fault will happen, OSes intentionally hide that information. So here we use some heuristics
		// to evaluate if prefetching is a good idea.
		// First, the caller can tell us. If the record is in our local cache, we use that as indication
		// that we can get the value very quickly without a page fault.
		if (sync || isRocksDB) return loadPrefetchedRecord(id, context, options, sync, withEntry);
		// Next, we allow for non-prefetch mode where we can execute some gets without prefetching,
		// but we will limit the number before we do another prefetch
		if (untilNextPrefetch > 0) {
			untilNextPrefetch--;
			return loadPrefetchedRecord(id, context, options, sync, withEntry);
		}
		// Now, we are going to prefetch before loading, so need a promise:
		return new Promise((resolve, reject) => {
			if (untilNextPrefetch === 0) {
				// If we were in non-prefetch mode and used up our non-prefetch gets, we immediately trigger
				// a prefetch for the current id
				untilNextPrefetch--;
				primaryStore.prefetch([id], () => {
					prefetch();
					load();
				});
			} else {
				// If there is a prefetch in flight, we accumulate ids so we can attempt to batch prefetch
				// requests into a single or just a few async operations, reducing the cost of async queuing.
				prefetchIds.push(id);
				prefetchCallbacks.push(load);
				if (prefetchIds.length > MAX_PREFETCH_BUNDLE) {
					untilNextPrefetch--;
					prefetch();
				}
			}
			function prefetch() {
				if (prefetchIds.length > 0) {
					const callbacks = prefetchCallbacks;
					primaryStore.prefetch(prefetchIds, () => {
						if (untilNextPrefetch === -1) {
							prefetch();
						} else {
							// if there is another prefetch callback pending, we don't need to trigger another prefetch
							untilNextPrefetch++;
						}
						for (const callback of callbacks) callback();
					});
					prefetchIds = [];
					prefetchCallbacks = [];
					// Here is the where the feedback mechanism informs future execution. If we were able
					// to enqueue multiple prefetch requests, this is an indication that we have concurrency
					// and/or page fault/slow data retrieval, and the prefetches are valuable to us, so
					// we stay in prefetch mode.
					// We also reduce the number of non-prefetches we allow in next non-prefetch sequence
					if (nonPrefetchSequence > 2) nonPrefetchSequence--;
				} else {
					// If we have not enqueued any prefetch requests, this is a hint that prefetching may
					// not have been that advantageous, so we let it go back to the non-prefetch mode,
					// for the next few requests. We also increment the number of non-prefetches that
					// we allow so there is a "memory" of how well prefetch vs non-prefetch is going.
					untilNextPrefetch = nonPrefetchSequence;
					if (nonPrefetchSequence < MAX_PREFETCH_SEQUENCE) nonPrefetchSequence++;
				}
			}
			function load() {
				try {
					resolve(loadPrefetchedRecord(id, context, options, sync, withEntry));
				} catch (error) {
					reject(error);
				}
			}
		});
	}
	function loadPrefetchedRecord(id, context, options, sync, withEntry) {
		if (context?.transaction?.stale) context.transaction.stale = false;
		// if the transaction was closed, which can happen if we are iterating
		// through query results and the iterator ends (abruptly)
		if (options.transaction?.isDone) return withEntry(null, id);
		if (sync) return withLocalEntry(primaryStore.getEntry(id, options), id, context, options, withEntry);
		options.async = true;
		const entry = primaryStore.getEntry(id, options);
		if (entry?.then) return entry.then((entry) => withLocalEntry(entry, id, context, options, withEntry));
		return withLocalEntry(entry, id, context, options, withEntry);
	}
	function loadResidentRecord(entry, id, options, withEntry) {
		// Capture the owner before yielding: abort releases the context, and RocksDB handles do not expose isDone.
		const checkActive = options.transaction && getReadTransactionGuard(options.transaction);
		return sourceLoad(entry).then((loaded) => {
			checkActive?.();
			return withEntry(options.transaction?.isDone ? null : loaded, id, true);
		});
	}
	function withLocalEntry(entry, id, context, options, withEntry) {
		if (options.transaction?.isDone) return withEntry(null, id);
		if (residencyPolicy && (!entry?.value || entry.metadataFlags & INVALIDATED)) {
			const reason = databaseBaselineHoldReason(tableRootStore, context?.transaction);
			if (reason) {
				const slot = residencyPolicy.byAttribute ? entry?.residencySlot : calculateResidencySlot(id);
				if (slot === undefined || residencyIsLocal(databaseName, slot, residencyPolicy.slots)) {
					if (slot !== undefined && options.ensureLoaded && sourceLoad && context?.replicateFrom !== false)
						return loadResidentRecord({ ...entry, key: id, residencySlot: slot }, id, options, withEntry);
					throw new DatabaseShardingHeldError(databaseName, reason);
				}
			}
		}
		// skip recording reads for most system tables except hdb_analytics
		// we want to track analytics reads in licensing, etc.
		if (databaseName !== 'system' && (options.type === 'read' || !options.type)) {
			logger.trace?.('Recording db-read action for', `${databaseName}.${tableName}`);
			recordDbRead(entry?.size ?? 1);
		}

		// we need to freeze entry records to ensure the integrity of the cache;
		// but we only do this when users have opted into loadAsInstance/freezeRecords to avoid back-compat
		// issues
		freezeRecord(entry?.value);
		if (
			!entry?.value &&
			residencyPolicy &&
			!residencyPolicy.byAttribute &&
			options.ensureLoaded &&
			context?.replicateFrom !== false
		) {
			const owners = residencyOwners(databaseName, calculateResidencySlot(id), residencyPolicy.slots);
			if (!owners.includes(server.hostname) && sourceLoad)
				return loadResidentRecord({ key: id, residency: owners }, id, options, withEntry);
		}
		if (options.ensureLoaded && needsResidentLoad(entry, context)) {
			// load from other node
			return loadResidentRecord(entry, id, options, withEntry);
		}
		if (options.ensureLoaded && entry?.metadataFlags & REPLICA) refreshReplicaOnRead(entry);
		if (entry && context) {
			const newerVersion = entry.version > (context.lastModified || 0);
			const firstRefresh = entry.localTime && !context.lastRefreshed;
			// last, because it may read the clock
			if ((newerVersion || firstRefresh) && !isHiddenExpiry(entry?.expiresAt)) {
				if (newerVersion) context.lastModified = entry.version;
				if (firstRefresh) context.lastRefreshed = entry.localTime;
			}
		}
		return withEntry(entry, id);
	}

	function allowTableUpdate<Record extends object>(
		user: User,
		updatedData: Record | Promise<Record>
	): UpdatePermission | Promise<UpdatePermission> {
		const tablePermission = getTablePermissions(user);
		if (tablePermission?.update) {
			const attribute_permissions = tablePermission.attribute_permissions;
			if (attribute_permissions?.length > 0) {
				// Direct instance callers can pass promises; dispatch resolves request bodies before this check.
				if (typeof (updatedData as any)?.then === 'function')
					return (updatedData as any).then((data: Record) => allowTableUpdate(user, data));
				// an array body's keys are indices, not attributes, and its elements are later written unchecked
				if (Array.isArray(updatedData)) return false;
				const attrsForType = attributesAsObject(attribute_permissions, 'update');
				for (const key in materialized(updatedData)) {
					if (!attrsForType[key]) return false;
				}
				return attrsForType;
			}
			return true;
		}
	}

	function allowTableCreate<Record extends object>(
		resource: TableResource<Record>,
		user: User,
		newData: Record | Promise<Record>,
		context: Context
	): boolean | Promise<boolean> {
		if (resource.isCollection) {
			const tablePermission = getTablePermissions(user);
			if (tablePermission?.insert) {
				const attribute_permissions = tablePermission.attribute_permissions;
				if (attribute_permissions?.length > 0) {
					if (typeof (newData as any)?.then === 'function')
						return (newData as any).then((data: Record) => allowTableCreate(resource, user, data, context));
					if (Array.isArray(newData)) return false;
					const attrsForType = attributesAsObject(attribute_permissions, 'insert');
					for (const key in materialized(newData)) {
						if (!attrsForType[key]) return false;
					}
				}
				return true;
			}
		} else {
			// creating *within* a record resource just means we are adding some data to a current record, which is
			// an update to the record, it is not an insert of a new record into the table, so not a table create operation
			// so does not use table insert permissions
			return resource.allowUpdate(user, newData, context);
		}
	}

	function getTablePermissions(user: User, target?: RequestTarget) {
		let permission = target?.checkPermission; // first check to see the request target specifically provides the permissions to authorize
		if (typeof permission !== 'object') {
			if (!user?.role) return;
			permission = user.role.permission;
		}
		if (permission.super_user) return FULL_PERMISSIONS;
		let table: any;
		const tables = permission[databaseName]?.tables;
		if (tables) table = tables[tableName];
		else if (databaseName === 'data') {
			table = permission[tableName];
			if (table?.tables) return;
		}
		return table?.attribute_permissions?.length > 0 ? withPrimaryKeyPermission(table) : table;
	}
	function withPrimaryKeyPermission(tablePermission: any) {
		let effective = primaryKeyGranted.get(tablePermission);
		if (!effective) {
			const attributePermissions = tablePermission.attribute_permissions;
			effective =
				!primaryKey || attributePermissions.some((permission: any) => permission.attribute_name === primaryKey)
					? tablePermission
					: {
							...tablePermission,
							attribute_permissions: [
								...attributePermissions,
								implicitPrimaryKeyPermission(
									// a sealed table can never store an undeclared attribute, so it grants nothing
									sealed
										? attributePermissions.filter((permission: any) =>
												declaredAttributeNames.has(permission.attribute_name)
											)
										: attributePermissions,
									primaryKey
								),
							],
						};
			primaryKeyGranted.set(tablePermission, effective);
		}
		return effective;
	}
	function restrictedReplacement(id: Id, record: any, updatableAttributes: { [attribute: string]: boolean }) {
		record = materialized(record);
		if (!isRecordRoot(record)) throw new ClientError('A restricted full replacement requires a record', 400);
		const changes: any = { ...record };
		if (primaryKey)
			Object.defineProperty(changes, primaryKey, { value: id, enumerable: true, writable: true, configurable: true });
		// a full put keeps the stored created time whatever the payload says; the write stamps both times
		if (createdTimeProperty) delete changes[createdTimeProperty.name];
		if (updatedTimeProperty) delete changes[updatedTimeProperty.name];
		for (const key in updatableAttributes) {
			if (
				updatableAttributes[key] &&
				!Object.hasOwn(record, key) &&
				key !== primaryKey &&
				key !== createdTimeProperty?.name &&
				key !== updatedTimeProperty?.name &&
				!(propertyResolvers && Object.hasOwn(propertyResolvers, key)) &&
				(!sealed || declaredAttributeNames.has(key)) &&
				!fullTextFieldNames?.has(key)
			)
				Object.defineProperty(changes, key, { value: undefined, enumerable: true, writable: true, configurable: true });
		}
		return changes;
	}
	function permittedScalarAttributes(attribute_permissions: any[]): string[] {
		return attribute_permissions
			.filter(
				(attribute) =>
					attribute.read &&
					!fullTextFieldNames?.has(attribute.attribute_name) &&
					!propertyResolvers[attribute.attribute_name]
			)
			.map((attribute) => attribute.attribute_name);
	}
	function authorizeRead(tablePermission: any, user: User, target: RequestTarget, context: Context): boolean {
		if (hasRelationships && target && someRelationshipPath(target, user, true)) return false;
		const attribute_permissions = tablePermission.attribute_permissions;
		const property = target?.property;
		if (
			property !== undefined &&
			attribute_permissions?.length > 0 &&
			TableResource._readDenial([property], user, target)
		)
			return false;
		if (property !== undefined && propertyResolvers[property]?.definition?.tableClass) {
			const selection = TableResource._authorizeRelatedSelection(
				target.select == null ? property : { name: property, select: target.select },
				user,
				(target as any).checkPermission,
				context
			);
			if (!selection) return false;
			target.select = selection;
			delete target.property;
			(target as any)[AUTHORIZATION_SELECT] = true;
			// subscribe delivers this record, not the related one, so it gets the readable stored attributes
			if (attribute_permissions?.length > 0) (target as any)[ATTRIBUTE_PERMISSION_SELECT] = attribute_permissions;
			return true;
		}
		let select: any = target?.select;
		const canListRelationships = () =>
			enumerableRelationshipNames.length > 0 &&
			!(attribute_permissions?.length > 0) &&
			!TableResource._readableInFull(user, target);
		const listRelationships =
			(select == null || select === '*' || (Array.isArray(select) && select.includes('*'))) && canListRelationships();
		if (listRelationships && select == null) select = '*';
		if (attribute_permissions?.length > 0 || (hasRelationships && select)) {
			// If attribute permissions are defined, we need to ensure there is a select that only returns the attributes the user has permission to
			// or if there are relationships, we need to ensure that the user has permission to read from the related table
			if (!target) target = {} as any;
			if (select) {
				const selectArray = Array.isArray(select) ? select : [select];
				const attrsForType = attribute_permissions?.length > 0 && attributesAsObject(attribute_permissions, 'read');
				let authorizedSelect: any[] = selectArray.flatMap((property: any) => {
					if (property === '*' && attrsForType) return permittedScalarAttributes(attribute_permissions);
					const propertyName = property.name || property;
					if (
						!attrsForType ||
						attrsForType[propertyName] ||
						fullTextFieldNames?.has(propertyName) ||
						propertyName === '$score' ||
						propertyName === '$highlights'
					) {
						const entry = TableResource._authorizeRelatedSelection(
							property,
							user,
							(target as any).checkPermission,
							context
						);
						return entry ? [entry] : [];
					}
					return [];
				});
				if (listRelationships)
					listEnumerableRelationships(authorizedSelect, user, (target as any).checkPermission, context);
				// Braced sub-selects (`related{name}`) are parsed as Array instances; when all listed fields
				// in a braced sub-select are denied, fall back to the role's default projection for the table.
				if (Array.isArray(target) && authorizedSelect.length === 0) {
					if (attrsForType) {
						authorizedSelect = permittedScalarAttributes(attribute_permissions);
					} else if (canListRelationships()) {
						authorizedSelect = ['*'];
						listEnumerableRelationships(authorizedSelect, user, (target as any).checkPermission, context);
					} else if (hasNestedQueryOptions(target)) {
						authorizedSelect = ['*'];
					} else {
						delete (target as any).select;
						(target as any)[AUTHORIZATION_SELECT] = true;
						return true;
					}
				}
				(target as any).select = authorizedSelect;
			} else {
				target.select = permittedScalarAttributes(attribute_permissions);
			}
			(target as any)[AUTHORIZATION_SELECT] = true;
			if (attribute_permissions?.length > 0) (target as any)[ATTRIBUTE_PERMISSION_SELECT] = true;
			return true;
		} else {
			return true;
		}
	}
	function proveReadableInFull(readable: boolean): boolean {
		readableInFullProvenMark = readableInFullAdmission;
		readableInFullProven = readable;
		return readable;
	}
	function rowScoped(table: any, user: User): boolean {
		return Boolean(table.rowAccess) && table._rowScope({ user }, 'read') !== true;
	}
	/** The @enumerable relationships a select for `user` leaves out, as a REST default read does. */
	function scopedRelationshipsFor(user: any): Set<string> | undefined {
		if (enumerableRelationshipNames.length === 0 || !isRowScopedUser(user)) return undefined;
		let omitted: Set<string> | undefined;
		for (const name of enumerableRelationshipNames) {
			const relatedTable = propertyResolvers?.[name]?.definition?.tableClass;
			if (relatedTable && rowScoped(relatedTable, user)) (omitted ??= new Set()).add(name);
		}
		return omitted;
	}
	/** The @enumerable relationships into a table with @rowAccess; a record's own serialization leaves them out. */
	function guardedRelationships(): Set<string> | undefined {
		if (enumerableRelationshipNames.length === 0) return undefined;
		const cached = guardedRelationshipsFor;
		if (cached?.generation === rowAccessGeneration && cached.relationships === enumerableRelationshipNames)
			return cached.guarded;
		let guarded: Set<string> | undefined;
		let resolved = true;
		for (const name of enumerableRelationshipNames) {
			const relatedTable = propertyResolvers?.[name]?.definition?.tableClass;
			if (!relatedTable) resolved = false;
			else if (relatedTable.rowAccess) (guarded ??= new Set()).add(name);
		}
		if (resolved)
			guardedRelationshipsFor = {
				generation: rowAccessGeneration,
				relationships: enumerableRelationshipNames,
				guarded,
			};
		return guarded;
	}
	/**
	 * The enumerable names a record's own serialization writes. Who it is serialized for (a response written after the
	 * request's context, a message subscribers share) is not known there, so a REST read lists the others explicitly.
	 */
	function serializedNames(enumNames: string[]): string[] {
		const guarded = guardedRelationships();
		if (!guarded) return enumNames;
		const cached = serializedNamesFor;
		if (cached?.guarded === guarded && cached.from === enumNames) return cached.names;
		const names = enumNames.filter((name) => !guarded.has(name));
		serializedNamesFor = { guarded, from: enumNames, names };
		return names;
	}

	function refuseScopedConditionPaths(conditions: any[], sort: any, context: any, prefix?: any[]): void {
		for (const condition of conditions) {
			if (condition?.conditions) {
				const attribute = condition.attribute;
				const path = attribute == null ? prefix : (prefix ?? []).concat(attribute);
				if (path) refuseScopedPath(path, context);
				refuseScopedConditionPaths(condition.conditions, undefined, context, path);
				continue;
			}
			const attribute = condition?.[0] ?? condition?.attribute;
			if (prefix) refuseScopedPath(attribute == null ? prefix : prefix.concat(attribute), context);
			else if (attribute != null) refuseScopedPath([].concat(attribute), context);
		}
		for (let order = typeof sort === 'object' && sort; order; order = order.next)
			if (order.attribute != null) refuseScopedPath([].concat(order.attribute), context);
	}
	function refuseScopedPath(path: any[], context: any): void {
		let table: any = TableResource;
		for (const name of path) {
			table = table?.propertyResolvers?.[name]?.definition?.tableClass;
			if (!table) return;
			if (rowScoped(table, context.user)) throw new AccessViolation(context.user);
		}
	}
	/** `scope` (bound, not `true`) as a cached record predicate. */
	function rowPredicateFor(cached: any, kind: 'read' | 'write', scope: any, user: object): (record: any) => boolean {
		const key = kind + 'Predicate';
		if (cached[key]) return cached[key];
		if (scope === false) return (cached[key] = () => false);
		// a rule names only the table's own scalar attributes, so the compiled filter depends on nothing else in context;
		// the cache outlives the request, so it must not hold the request's context
		const bindingContext = { user };
		const prepared = TableResource._prepareQueryConditions(
			cloneConditions([scope]),
			'and',
			{},
			bindingContext
		).conditions;
		const filter = compileConditions(prepared, 'and', TableResource, bindingContext, undefined);
		return (cached[key] = (record) =>
			record != null && Boolean(filter(record, { key: record[primaryKey], value: record })));
	}
	function rowAccessCacheFor(user: object, rowAccess: any) {
		const key = rowAccessPrincipalKey(user);
		let cached = rowAccessCache.get(key);
		if (cached) rowAccessCache.delete(key);
		else if (rowAccessCache.size >= ROW_ACCESS_CACHE_SIZE) rowAccessCache.delete(rowAccessCache.keys().next().value);
		if (cached?.rowAccess !== rowAccess) cached = { rowAccess };
		// re-inserted, so the least recently used principal is evicted first
		rowAccessCache.set(key, cached);
		return cached;
	}
	function listEnumerableRelationships(select: any[], user: User, checkPermission: any, context: Context): void {
		let named: Set<string> | undefined;
		for (const property of select) if (property !== '*') (named ??= new Set()).add(property?.name ?? property);
		const outermost = implicitProjectionPath === null;
		implicitProjectionPath ??= new Set();
		implicitProjectionPath.add(TableResource);
		try {
			for (const name of enumerableRelationshipNames) {
				if (named?.has(name)) continue;
				const relatedTable = propertyResolvers[name]?.definition?.tableClass;
				// left out rather than refused: the principal did not ask for it, and its rows would be read past the scope
				if (!relatedTable || rowScoped(relatedTable, user)) continue;
				const property = implicitProjectionPath.has(relatedTable) ? { name, select: [relatedTable.primaryKey] } : name;
				const entry = TableResource._authorizeRelatedSelection(property, user, checkPermission, context);
				if (entry) select.push(entry);
			}
		} finally {
			implicitProjectionPath.delete(TableResource);
			if (outermost) implicitProjectionPath = null;
		}
		(select as any)[RELATIONSHIPS_LISTED] = true;
	}
	function relationshipPathMatches(attribute: any, target: RequestTarget, user: User, checkDenial: boolean): boolean {
		const first = Array.isArray(attribute) ? attribute[0] : attribute;
		if (propertyResolvers[first]?.definition?.tableClass === undefined) return false;
		if (!checkDenial) return true;
		return TableResource._readDenial(Array.isArray(attribute) ? attribute : [attribute], user, target) !== undefined;
	}
	// `prefix` is the relationship path of the same-record groups around these conditions, which are relative to it
	function someConditionPath(
		conditions: Iterable<any>,
		target: RequestTarget,
		user: User,
		checkDenial: boolean,
		prefix?: any[]
	): boolean {
		for (const condition of conditions) {
			if (condition?.conditions) {
				const attribute = condition.attribute;
				const path = attribute == null ? prefix : (prefix ?? []).concat(attribute);
				if (attribute != null && relationshipPathMatches(path, target, user, checkDenial)) return true;
				if (someConditionPath(condition.conditions, target, user, checkDenial, path)) return true;
				continue;
			}
			const attribute = condition?.[0] ?? condition?.attribute;
			// a condition without an attribute is on the related table's primary key
			const path = prefix ? prefix.concat(attribute ?? relatedPrimaryKey(prefix)) : attribute;
			if (relationshipPathMatches(path, target, user, checkDenial)) return true;
		}
		return false;
	}
	function relatedPrimaryKey(path: any[]) {
		let related: any = TableResource;
		for (const name of path) related = related?.propertyResolvers?.[name]?.definition?.tableClass;
		return related?.primaryKey;
	}
	function someRelationshipPath(target: RequestTarget, user: User, checkDenial: boolean): boolean {
		let conditions: any = target.conditions;
		if (conditions == null) {
			// a selection's property set (a named array) lists attributes, not conditions
			if (
				typeof target[Symbol.iterator] === 'function' &&
				(target as any).size !== 0 &&
				(target as any).name === undefined
			) {
				conditions = searchConditions(target);
				if (!Array.isArray(target) && !(target instanceof URLSearchParams)) (target as any).conditions = conditions;
			}
		} else {
			// search reads the conditions again, so a one-shot iterator is materialized
			if (!Array.isArray(conditions) && conditions[Symbol.iterator]) target.conditions = Array.from(conditions);
			conditions = searchConditions(target);
		}
		if (conditions && someConditionPath(conditions, target, user, checkDenial)) return true;
		for (let sort = typeof target.sort === 'object' && target.sort; sort; sort = sort.next) {
			if (relationshipPathMatches(sort.attribute, target, user, checkDenial)) return true;
		}
		return false;
	}
	function assertSortAttribute(name: any): void {
		if (name == null || name === '' || (Array.isArray(name) && (name.length === 0 || name.includes(''))))
			throw new ClientError('Sort requires an attribute');
		// an open table can store attributes it does not declare, and they order its records
		if (!sealed) return;
		const root = String(Array.isArray(name) ? name[0] : name);
		if (!propertyResolvers?.[root] && !declaredAttributeNames.has(root))
			throw new ClientError(`${Array.isArray(name) ? name.join('.') : name} is not a defined attribute`, 404);
	}
	function assertRecordField(name: unknown): void {
		const field = Array.isArray(name) ? name[0] : name;
		if (typeof field === 'string' && fullTextFieldNames?.has(field))
			throw new ClientError(
				`Full-text field "${field}" is query-only; use a full-text comparator and select $score or $highlights`,
				400
			);
	}

	function assertFullTextRecordField(name: unknown): void {
		if (!Array.isArray(name)) return assertRecordField(name);
		const [first, ...remaining] = name;
		assertRecordField(first);
		if (remaining.length === 0) return;
		propertyResolvers[first]?.definition?.tableClass?.assertFullTextRecordField?.(
			remaining.length === 1 ? remaining[0] : remaining
		);
	}

	function assertFullTextSelection(select: unknown): void {
		if (!fullTextFieldNames && !hasRelationships) return;
		if (typeof select === 'string') assertRecordField(select);
		else if (Array.isArray(select)) {
			for (const property of select) {
				const name = typeof property === 'object' ? property?.name : property;
				assertRecordField(name);
				if (property && typeof property === 'object')
					propertyResolvers[name]?.definition?.tableClass?.assertFullTextSelection?.(
						property.select || (Array.isArray(property) ? property : undefined),
						property.sort
					);
			}
		}
	}

	function assertFullTextWrite(record: any, sourceFill = false): void {
		if (!fullTextFieldNames || !record || typeof record !== 'object') return;
		for (const name in record) {
			if (fullTextFieldNames.has(name)) {
				if (sourceFill)
					throw new ServerError(`Source for ${tableName} returned query-only full-text field "${name}"`, 502);
				throw new ClientError(`Full-text field "${name}" is query-only and cannot be written`, 400);
			}
		}
	}

	function validateFullTextLeaf(
		leaf: any,
		mode: string,
		context: Context | undefined,
		target: RequestTarget,
		definition: FullTextDefinition,
		sourceNames?: ReadonlySet<string>
	): ReadonlySet<string> | undefined {
		const fields = leaf.fields;
		if (fields !== undefined) {
			if (!Array.isArray(fields) || fields.length === 0 || fields.some((field) => typeof field !== 'string'))
				throw new ClientError(`Full-text index '${definition.name}' requires a non-empty fields list`, 400);
			assertFullTextReadAccess(context, target, definition, fields);
		} else assertFullTextReadAccess(context, target, definition);
		const value = leaf[1] ?? leaf.value;
		if (typeof value !== 'string' || value.length === 0)
			throw new ClientError(
				`Full-text index '${definition.name}' requires a full-text comparator and non-empty string value`,
				400
			);
		if (mode === 'phrase' && !definition.positions)
			throw new ClientError(`Full-text index '${definition.name}' does not store phrase positions`, 400);
		if ((mode === 'prefix' || mode === 'fuzzy-prefix') && !definition.surfaceTerms)
			throw new ClientError(`Full-text index '${definition.name}' does not store surface terms`, 400);
		if (fields !== undefined) {
			sourceNames ??= new Set(definition.fields.map(({ name }) => name));
			if (new Set(fields).size !== fields.length || fields.some((field) => !sourceNames.has(field)))
				throw new ClientError(`Full-text index '${definition.name}' contains an unknown or duplicate field`, 400);
		}
		return sourceNames;
	}

	function assertFullTextReadAccess(
		context: Context | undefined,
		target: RequestTarget,
		definition: FullTextDefinition,
		requestedFields?: string[]
	) {
		const user = (context as any)?.user;
		const permission = (target as any)[FULL_TEXT_READ_PERMISSION] ?? getTablePermissions(user, target);
		// Calls without a principal or explicit permission are trusted internal calls, matching allowRead.
		if (!permission && !user) return;
		if (permission?.isSuperUser || !permission?.attribute_permissions?.length) return;
		const readable = attributesAsObject(permission.attribute_permissions, 'read');
		if (
			requestedFields
				? requestedFields.some((name) => !readable[name])
				: definition.fields.some(({ name }) => !readable[name])
		)
			throw new AccessViolation(user);
	}
	function throwUnknownFullTextIndex(
		context: Context | undefined,
		target: RequestTarget,
		attributeName?: unknown
	): never {
		const user = (context as any)?.user;
		const permission = (target as any)[FULL_TEXT_READ_PERMISSION] ?? getTablePermissions(user, target);
		if (permission?.attribute_permissions?.length) throw new AccessViolation(user);
		if (typeof attributeName === 'string' && fullTextFieldNames?.has(attributeName))
			throw new IndexRebuildingError(`Full-text index '${attributeName}' is unavailable`);
		throw new ClientError('Full-text comparator requires a declared @fullText index', 400);
	}

	/** Whether `context`'s principal may not read `record`, which a cache-only read then reports as not cached. */
	function outOfReadScope(context: any, record: any): boolean {
		return (
			Boolean(TableResource.rowAccess) &&
			record != null &&
			TableResource._rowPredicate(context, 'read')?.(record) === false
		);
	}
	function setLoadedFromSource(target: RequestTarget | undefined, loadedFromSource: boolean) {
		// cache disposition is a per-get result, recorded on the RequestTarget of the get (#1576)
		// target may be a primitive id on instance-API calls, which can't hold the flag
		if (target && typeof target === 'object') target.loadedFromSource = loadedFromSource;
	}
	function isHiddenExpiry(expiresAt: number | undefined, now?: number) {
		return !hasSourceGet && expiresAt != undefined && expiresAt < (now ?? Date.now());
	}
	function evictsRecords() {
		return Boolean(
			expirationMs || evictionMs || expirationScanScheduled || retainExpiryScan || expiresAtProperty || hasSourceGet
		);
	}
	function isHistoryEntry(auditRecord): boolean {
		return auditRecord.tableId === tableId && !isNonHistoryType(auditRecord.type);
	}
	/** `plainOnly`: refuse a chain with any operation, whose reversal the plain rebuild can type differently. */
	function historyCanCarry(id, current, memo: HistoryMemo, limit = CARRY_SCAN_LIMIT, plainOnly = false) {
		if (!TableResource.schemaDefined || residencyPolicy || !current) return false;
		if (current.metadataFlags & (INVALIDATED | REPLICA | VERSION_REUSED) || current.additionalAuditRefs?.length)
			return false;
		try {
			let { txnLogKey: key, nodeId } = isRocksDB
				? resolveAuditHead(id, current.version, current.nodeId, current.additionalAuditRefs)
				: { txnLogKey: current.localTime, nodeId: current.nodeId };
			let newer = Infinity;
			let inspected = 0;
			while (key > 0 && ++inspected <= limit) {
				const frame = readAuditFrame(auditStore, tableId, id, key, nodeId, true, memo);
				const audited = frame[0];
				if (frame.length !== 1 || !audited || audited.previousAdditionalAuditRefs?.length || !(audited.version < newer))
					return false;
				if (audited.type === 'put' || audited.type === 'delete') return true;
				if (audited.type === 'invalidate' || audited.type === undefined) return false;
				if (audited.type === 'patch') {
					const update = audited.getValue(primaryStore, false);
					if (update == null || Object.prototype.toString.call(update) !== '[object Object]') return false;
					for (const value of Object.values(update) as any[])
						if (
							value &&
							typeof value === 'object' &&
							value.__op__ &&
							(plainOnly || typeof crdtOperations[value.__op__] !== 'function')
						)
							return false;
				}
				newer = audited.version;
				key = audited.previousVersion;
				nodeId = audited.previousNodeId;
			}
		} catch {}
		return false;
	}
	function replayCanCarry(id, current, memo: HistoryMemo, limit: number) {
		return historyCanCarry(id, current, memo, limit, true);
	}
	function historyEntryReader(recordId?, deferred = false) {
		const reader = new HistoryReader(
			primaryStore,
			tableId,
			historyCanCarry,
			deferred ? undefined : { maxBytes: 2 * 1024 * 1024, maxEntries: 8192 },
			recordId
		);
		const pending = new Map<any, () => any>();
		let loggedEntryError = false;
		const report = (time, error) => {
			if (!loggedEntryError) {
				loggedEntryError = true;
				logger.error?.('Error getting history entry', time, error);
			}
		};
		const read = (auditRecord) => {
			let value, resolve;
			try {
				resolve = deferred ? reader.defer(auditRecord) : undefined;
				if (!resolve) value = reader.read(auditRecord);
			} catch (error) {
				report(auditRecord.txnLogKey, error);
			}
			const item = {
				id: auditRecord.recordId,
				localTime: isRocksDB ? auditRecord.txnLogKey : auditRecord.version,
				version: auditRecord.version,
				type: auditRecord.type,
				value,
				user: auditRecord.user,
				operation: auditRecord.originatingOperation,
			};
			if (resolve) pending.set(item, resolve);
			return item;
		};
		read.settle = async (items: any[]): Promise<any[]> => {
			let sinceYield = 0;
			for (const item of items) {
				const resolve = pending.get(item);
				if (!resolve) continue;
				try {
					item.value = resolve();
				} catch (error) {
					report(item.localTime, error);
				}
				pending.delete(item);
				if (++sinceYield >= REPLAY_YIELD_INTERVAL) {
					sinceYield = 0;
					await rest();
				}
			}
			return items;
		};
		read.memo = reader.memo;
		read.close = () => {
			pending.clear();
			reader.memo.close();
		};
		return read;
	}
	// as the engines check after the hooks: a commit poisoned once a store has submitted rides its cascade
	function assertSourceWriteWanted(transaction: any, context: Context) {
		if (!transaction.poisonedMidCommit) {
			if (transaction.timedOut) throw transactionOpenTooLongError();
			if (transaction.disconnected || (context as any)?.signal?.aborted) throw requestAbortedError();
		}
		const held = transaction.isReplay ? undefined : databaseLiveHoldReason(tableRootStore);
		if (held) throw new DatabaseShardingHeldError(databaseName, held);
		if (databaseCommitsSuspended(tableRootStore, true))
			throw new DatabaseClosingError(databaseName, !transaction.root && !transaction.snapshotFree);
		if (droppingTable) throw new ServerError(`Table ${tableName} is being dropped`, 503);
		if (transaction.open === TRANSACTION_STATE.CLOSED && transaction.writes?.length === 0)
			throw new ServerError('Transaction was aborted while a write to its source was waiting', 500);
	}
	function sourceReadOutlivedLock(id: Id) {
		return new ServerError(`The source took too long to supply record ${id} of ${tableName} for a write`, 503);
	}
	function replacedAfterRead(name: string): boolean {
		return (
			name === primaryKey ||
			name === updatedTimeProperty?.name ||
			Boolean(primaryStore.encoder.resolvedAttributeNames?.has(name))
		);
	}
	function assertHoldsFields(id: Id, answer: any) {
		if (!holdsFields(answer))
			throw new ServerError(
				`The source answered a read of record ${id} of ${tableName} with something that is not a record`,
				502
			);
	}
	function pendingSourceWriteCounts(): Int32Array {
		return (pendingSourceWrites ??= new Int32Array(
			(primaryStore as any).getUserSharedBuffer(
				['source-write-pending', tableName],
				new ArrayBuffer(PENDING_SOURCE_WRITE_STRIPES * Int32Array.BYTES_PER_ELEMENT)
			)
		));
	}
	/**
	 * Counts the write in, under the record's lock and before its put. It is counted out once it has left its
	 * transaction and the returned function has been given the put's outcome.
	 */
	function noteSourceWritePending(write: any, id: Id, transaction: object): ((accepted: boolean) => void) | undefined {
		if (write.sourceWriteSettled) return;
		const counts = pendingSourceWriteCounts();
		const stripe = pendingSourceWriteStripe(write.keyId ?? writeKeyId(id));
		let own = ownPendingSourceWrites.get(transaction);
		if (!own) ownPendingSourceWrites.set(transaction, (own = new Map()));
		own.set(stripe, (own.get(stripe) ?? 0) + 1);
		Atomics.add(counts, stripe, 1);
		const countOut = () => {
			Atomics.sub(counts, stripe, 1);
		};
		let accepted: boolean | undefined;
		let unstored = false;
		const settleUnstored = (): Promise<void> | void => {
			// a put the source refused is taken as not made
			if (!accepted) return countOut();
			// The source holds the change. Left counted when the entry cannot be invalidated: writes to the stripe
			// then keep asking the source.
			return invalidateUnreflectedSourceWrite(id).then(
				(invalidated) => {
					if (invalidated) countOut();
				},
				(error) => {
					if (primaryStore.status === 'open' && !droppingTable)
						logger.warn?.(
							`Could not invalidate record ${inspectForLog(id, KEY_FOR_LOG)} of ${tableName} after a write that reached its source was not stored`,
							error
						);
				}
			);
		};
		write.sourceWriteSettled = (stored: boolean) => {
			// a write staged again counts its next put in
			write.sourceWriteSettled = undefined;
			const pending = own.get(stripe) - 1;
			if (pending > 0) own.set(stripe, pending);
			else own.delete(stripe);
			// a commit can keep a newer row, or a newer write's value for one of the fields
			if (stored && write.stagedEntry && !write.stagedEntry.lacksSourceValue) countOut();
			// an abort can come while the put is on its way
			else if (accepted === undefined) unstored = true;
			else return settleUnstored();
		};
		return (outcome: boolean) => {
			accepted = outcome;
			if (unstored) settleUnstored();
		};
	}
	function sourceWritePending(id: Id, write: any, transaction: object): boolean {
		const stripe = pendingSourceWriteStripe(write.keyId ?? writeKeyId(id));
		// other keys this transaction is writing say nothing about this one
		const own = ownPendingSourceWrites.get(transaction)?.get(stripe) ?? 0;
		return Atomics.load(pendingSourceWriteCounts(), stripe) > own;
	}
	/** Whether an update resequenced behind newer writes leaves a field with another value than it gave. */
	function keepsOtherValue(update: any, applied: any, record: any): boolean {
		for (const name in update) {
			const kept = Object.hasOwn(applied, name) ? applied[name] : record?.[name];
			if (!Object.is(kept, update[name]) && name !== updatedTimeProperty?.name) return true;
		}
		return false;
	}
	/** Whether the entry is no longer a base for a write: false leaves the write counted. */
	async function invalidateUnreflectedSourceWrite(id: Id): Promise<boolean> {
		const stopping = () => droppingTable || maintenanceClosed || primaryStore.status !== 'open';
		// out of the commit or abort that reported the outcome
		await undefined;
		if (stopping()) return false;
		const entry = latestCommittedEntry(id);
		// an expired entry is no base either, but stale-while-revalidate still answers reads with it
		if (!entry?.value || entry.metadataFlags & (INVALIDATED | EVICTED)) return true;
		// residency reads an invalidated entry from its residents, as where a commit decides on a stub
		if (residencyPolicy || entry.residencyId || TableResource.getResidencyById) return !isServableToWaiter(entry);
		// the writer waits for this commit, and must not wait for peers it did not ask to confirm
		await trackMaintenanceCommit(
			Promise.resolve(TableResource.invalidate({ id } as any, { replicatedConfirmation: 0 } as Context))
		);
		// a version ahead of this node's clock outranks the invalidation
		return !stopping() && latestCommittedEntry(id)?.version !== entry.version;
	}
	/** The committed entry as of now: an earlier read of this turn pins LMDB's shared snapshot. */
	function latestCommittedEntry(id: Id): Entry | undefined {
		if (!isRocksDB) (primaryStore as any).resetReadTxn?.();
		return primaryStore.getEntry(id);
	}
	function heldRecordLock(id: Id): () => void {
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			clearTimeout(tenure);
			releaseRecordLock(id);
		};
		const tenure = setTimeout(release, sourceFillLockTimeout);
		tenure.unref?.();
		return release;
	}
	/**
	 * The entry a put to a source without `patch` is merged onto: the committed one while a read would serve it and
	 * no put it lacks is counted, else the source's own answer. The record's fill lock is held until
	 * `releaseWriteBase`, once the put has ended: held until the commit, two transactions that write the same two
	 * keys would wait on each other.
	 */
	function sourceWriteBase(
		source: TableResourceClass,
		id: Id,
		context: Context,
		write: any,
		transaction: object
	): MaybePromise<{ value?: any; releaseWriteBase?: () => void } | undefined> {
		let lockHeld = false;
		// An earlier write's source call has settled, and its local entry can be staged from an older read (RocksDB)
		// or not staged yet (LMDB), so the source is asked.
		if (!earlierRecordWrite(write) && !context?.noCache && primaryStore.tryLock(id)) {
			lockHeld = true;
			let local: Entry | undefined;
			let servable: boolean;
			try {
				// the count is read first: a write counts itself out after its commit, which the read below then sees
				if (!sourceWritePending(id, write, transaction)) local = latestCommittedEntry(id);
				servable =
					isServableToWaiter(local) && holdsFields(local.value) && !isStoredAnswer(local.value, replacedAfterRead);
			} catch (error) {
				releaseRecordLock(id);
				throw error;
			}
			// not the instance's record: one held across other writes, or loaded stale, can be older
			if (servable) return { value: local.value, releaseWriteBase: heldRecordLock(id) };
		}
		if (context?.onlyIfCached) {
			if (lockHeld) releaseRecordLock(id);
			throw new ServerError('Entry is not cached', 504);
		}
		write.baseFromSource = true;
		// A writer that found the lock taken waits for it there: the source then holds the put it waited for.
		return getFromSource(source, id, undefined, context, undefined, lockHeld, true).catch((error) => {
			if (utilTypes.isNativeError(error)) throw error;
			// REST sends a thrown Response as the answer: a write is not given what the source said to a read
			throw new ServerError(`The source failed to supply record ${id} of ${tableName} for a write`, 502);
		});
	}
	// residentRoute pins the loader a caller already chose, so a clock tick between its check and this one cannot switch it
	function ensureLoadedFromSource(
		source: TableResourceClass,
		id,
		entry,
		context,
		resource?,
		target?,
		residentRoute?: boolean
	) {
		if (context?.onlyIfCached) {
			if (!entry?.value || isHiddenExpiry(entry?.expiresAt)) throw new ServerError('Entry is not cached', 504);
			return;
		}
		if (residentRoute ?? needsResidentLoad(entry, context))
			return sourceLoad(entry).then((loaded) => {
				if (context && loaded?.version > (context.lastModified || 0)) context.lastModified = loaded.version;
				return loaded;
			});
		if (hasSourceGet) {
			let needsSourceData = false;
			if (context.noCache) needsSourceData = true;
			else {
				if (entry) {
					if (
						!entry.value ||
						entry.metadataFlags & (INVALIDATED | EVICTED) || // invalidated or evicted should go to load from source
						(entry.expiresAt != undefined && entry.expiresAt < Date.now())
					)
						needsSourceData = true;
					// else needsSourceData is left falsy
					// TODO: Allow getEntryByVariation to find a sub-variation of this record and determine if
					// it still needs to be loaded from source
				} else needsSourceData = true;
				recordActionBinary(!needsSourceData, 'cache-hit', tableName);
			}
			if (needsSourceData) {
				// no resource means a forced load
				const servesStale = Boolean(entry?.value && resource && allowsStale(resource, source, entry, id, context));
				if (servesStale) {
					let acquired: boolean;
					try {
						acquired = primaryStore.tryLock(id);
					} catch (error) {
						logger.warn?.(error);
						return;
					}
					if (!acquired) return;
				}
				const loadingFromSource = getFromSource(source, id, entry, context, target, servesStale).then((entry) => {
					if (entry?.value && entry?.value.getRecord?.())
						logger.error?.('Can not assign a record that is already a resource');
					if (context) {
						if (entry?.version > (context.lastModified || 0)) context.lastModified = entry.version;
						context.lastRefreshed = Date.now(); // localTime is probably not available yet
					}
					return entry;
				});
				if (servesStale) {
					// since we aren't waiting for it any errors won't propagate so we should at least log them
					loadingFromSource.catch((error) => logger.warn?.(error));
					return; // go ahead and return and let the current stale value be used while we re-validate
				} else return loadingFromSource; // return the promise for the resolved value
			}
		} else if (entry?.value) {
			if (hasExpired(entry)) {
				// nulling the shared cached entry would not hide the record from LMDB's weak reference
				if (isReadOnlyMode()) return ABSENT_ENTRY;
				// if it has expired and there is no source, we evict it and then return null, using a fake promise to indicate that this is providing the response
				TableResource.evict(entry.key, entry.value, entry.version, undefined, entry.expiresAt);
				entry.value = null;
				return {
					then(callback) {
						return callback(entry); // return undefined, no source to get data from
					},
				};
			}
		}
	}
	// resources/DESIGN.md, Per-row read work on RocksDB index scans
	function coveredSelectAttribute(select: any): string | undefined {
		if (primaryKey == null || !coverableAttribute(primaryKey)) return;
		if (typeof select === 'string') return select === primaryKey || coverableAttribute(select) ? select : undefined;
		if (!Array.isArray(select) || select.length === 0) return;
		let attribute: string | undefined;
		for (const name of select) {
			if (name === primaryKey) continue;
			if (typeof name !== 'string' || (attribute !== undefined && name !== attribute) || !coverableAttribute(name))
				return;
			attribute = name;
		}
		return attribute ?? primaryKey;
	}
	function coverableAttribute(name: string): boolean {
		const attribute = findAttribute(attributes, name);
		const isPrimary = name === primaryKey;
		const index = !isPrimary && Object.hasOwn(indices, name) ? indices[name] : undefined;
		return (
			(isPrimary
				? attribute?.type === undefined || attribute.type === 'ID' || SCALAR_TYPES.has(attribute.type)
				: index !== undefined && !index.customIndex && SCALAR_TYPES.has(attribute?.type)) &&
			!attribute?.elements &&
			!propertyResolvers?.[name] &&
			!primaryStore.encoder.resolvedAttributeNames?.has(name)
		);
	}
	/** A leading index's checks run here only when no condition can lead instead (#searchSorted plans the rest). */
	function embedSortTexts(sort: any, context: any, target: any, id: any): SortEmbedding | undefined {
		let textsByAttribute: Map<string, { attribute: any; orders: any[] }> | undefined;
		let texts = 0;
		for (let order = sort; order; order = order.next) {
			if (order.text === undefined) continue;
			if (order !== sort) assertSortAttribute(order.attribute);
			// every text is billed before the row limit applies
			if (++texts > MAX_SORT_TEXTS) throw new ClientError(`A sort can embed at most ${MAX_SORT_TEXTS} texts`);
			const name = Array.isArray(order.attribute) ? order.attribute.join('.') : order.attribute;
			if (typeof order.text !== 'string' || order.text.trim() === '')
				throw new ClientError(`The sort text for "${name}" must be a non-empty string`);
			if (order.target !== undefined) throw new ClientError(`A sort on "${name}" can have text or a target, not both`);
			if (order.model !== undefined)
				throw new ClientError(`A sort can not set a model; its text is embedded with the @embed model of "${name}"`);
			const attributeName =
				Array.isArray(order.attribute) && order.attribute.length === 1 ? order.attribute[0] : order.attribute;
			const attribute = typeof attributeName === 'string' ? findAttribute(attributes, attributeName) : undefined;
			if (!attribute?.embed) {
				if (typeof attributeName === 'string' && !attribute)
					throw new ClientError(`${name} is not a defined attribute`, 404);
				throw new ClientError(`A sort with text requires an @embed attribute of this table, and "${name}" is not one`);
			}
			const customIndex = indices[attribute.name]?.customIndex;
			if (typeof customIndex?.exactDistance !== 'function')
				throw new ClientError(`A sort with text requires a vector index, and "${name}" has none`);
			customIndex.exactDistance({ target: [], distance: order.distance }, null);
			textsByAttribute ??= new Map();
			let group = textsByAttribute.get(attribute.name);
			if (!group) textsByAttribute.set(attribute.name, (group = { attribute, orders: [] }));
			group.orders.push(order);
		}
		if (!textsByAttribute) return;
		// the caller can change its sort objects while the model answers, so the search uses a copy made now
		const captured = copySortChain(sort);
		const copies = new Map();
		for (let order = sort, copy = captured; order; order = order.next, copy = copy.next) copies.set(order, copy);
		for (const group of textsByAttribute.values()) group.orders = group.orders.map((order) => copies.get(order));
		for (let order = sort; order; order = order.next) {
			if (order.text !== undefined) continue;
			if (fullTextFieldNames) assertRecordField(order.attribute);
			if (order !== sort) assertSortAttribute(order.attribute);
			const attribute =
				Array.isArray(order.attribute) && order.attribute.length === 1 ? order.attribute[0] : order.attribute;
			if (typeof attribute === 'string') indices[attribute]?.customIndex?.exactDistance?.(order, null);
		}
		// read once, so a one-shot iterator gives the preflight and the search the same conditions
		const conditionList = searchConditions(target);
		const prepared = TableResource._prepareQueryConditions(
			cloneConditions(withIdCondition(conditionList, id)),
			target.operator,
			target,
			context
		).conditions;
		if (TableResource.fullTextIndexes.length > 0 && conditionsContainFullText(prepared, TableResource.fullTextIndexes))
			throw new ClientError('Full-text results can only use descending $score order', 400);
		const head = sort.attribute;
		const headName = Array.isArray(head) ? head.join('.') : head;
		if (head == null && target.operator !== 'or') throw new ClientError('Sort requires an attribute');
		if (
			head != null &&
			target.operator !== 'or' &&
			!findAttribute(attributes, head) &&
			!prepared.some((condition) => flattenKey(condition.attribute) === flattenKey(head))
		)
			throw new ClientError(`${headName} is not a defined attribute`, 404);
		// a condition on the sort's own attribute would order the search in its place
		if (
			sort.text !== undefined &&
			target.operator !== 'or' &&
			prepared.some((condition) => flattenKey(condition.attribute) === flattenKey(head))
		)
			throw new ClientError(
				`A sort with text on "${headName}" can not be combined with a condition on "${headName}"; sort by the condition's target`
			);
		const headAttribute = head != null && findAttribute(attributes, head);
		if (
			prepared.length === 0 &&
			!target.allowFullScan &&
			headAttribute &&
			!headAttribute.indexed &&
			!headAttribute.isPrimaryKey
		)
			throw new ClientError(`${headName} is not indexed and not combined with any other conditions`, 404);
		if (prepared.length === 0 && !target.explain) {
			const leading = Array.isArray(head) && head.length === 1 ? head[0] : head;
			if (typeof leading === 'string')
				indices[leading]?.customIndex?.searchDistance?.(
					sort.descending,
					sort.distance,
					sort.maxIndexLagMilliseconds,
					sort.waitForIndexMilliseconds
				);
		}
		const controller = new AbortController();
		const signal = context?.signal ? AbortSignal.any([controller.signal, context.signal]) : controller.signal;
		const vectors = new Map<any, number[]>();
		const embedded = [];
		for (const [name, { attribute, orders }] of textsByAttribute) {
			embedded.push(
				embedQueryTexts(
					orders.map((order) => order.text),
					attribute.embed,
					name,
					signal
				).then((embeddings) => orders.forEach((order, index) => vectors.set(order, embeddings[index])))
			);
		}
		return {
			sort: (context?.signal ? settleOrAbort(Promise.all(embedded), context.signal) : Promise.all(embedded)).then(
				() => withEmbeddedTargets(captured, vectors),
				(error) => {
					controller.abort();
					if (context?.signal?.aborted && error === context.signal.reason)
						throw Object.assign(requestAbortedError(), { cause: error });
					throw error;
				}
			),
			abort: () => controller.abort(),
			conditions: conditionList,
		};
	}

	function clockLink(context: Context): any {
		if (!isRocksDB || context?.timestamp) return;
		for (let txn: any = context?.transaction; txn && !isReleasedTransaction(txn); txn = txn.next) {
			if (txn.db?.path !== primaryStore.path) continue;
			return txn.open === TRANSACTION_STATE.OPEN ? txn : undefined;
		}
	}

	function pinnedClock(link: any): number | undefined {
		return link && (link.timestamp || reservedLocalKey(link.transaction));
	}

	// A fill handed to a transaction from outside its snapshot can be versioned above its clock; a clock no write has
	// pinned yet moves past it, so the transaction's own later write still supersedes the fill. A read never mints
	// the key: the write's reservation issues and covers it.
	function advanceClockPast(link: any, version: number): void {
		if (!pinnedClock(link)) moveClockPast(link?.transaction, version);
	}

	function moveClockPast(handle: any, version: number): void {
		if (!handle || !(version > 0) || handle.getTimestamp() > version) return;
		const clock = (primaryStore as RocksDatabase).getMonotonicTimestamp();
		if (clock > version) handle.setTimestamp(clock);
	}

	function txnForContext(context: Context) {
		let transaction = context?.transaction;
		if (isReleasedTransaction(transaction)) transaction = undefined;
		if (transaction) {
			if (!transaction.db && isRocksDB) {
				// this is an uninitialized DatabaseTransaction, we can claim it
				transaction.db = primaryStore as any;
				if (context?.timestamp) transaction.timestamp = context.timestamp;
				return transaction;
			}
			do {
				// See if this is a transaction for our database and if so, use it
				if (transaction.db?.path === primaryStore.path) return transaction;
				// try the next one:
				let nextTxn = transaction.next;
				// A self-committing link is CLOSED once it has committed, and a further write through it
				// commits on a native handle nothing awaits (#2323). Spent — closed, handle detached, none of
				// its OWN writes left (hasPendingWrites walks successors, which is not this question) — it
				// holds no writes, so drop it; its record locks pass to the link that replaces it. A run of
				// them can be spent, hence the loop. A timeout-poisoned link is kept: reusing it is what
				// makes the rest of the operation fail atomically (#1411).
				while (
					nextTxn?.saveCommits &&
					nextTxn.open !== TRANSACTION_STATE.OPEN &&
					!nextTxn.timedOut &&
					!nextTxn.transaction &&
					!nextTxn.writes.some((write) => write)
				) {
					transaction.detachNext();
					nextTxn = transaction.next;
				}
				if (!nextTxn) {
					// no next one, then add our database
					// A staging link under a self-committing head is committed only if the head's own database
					// is written again and cascades the chain, so a handler writing this one last loses it (#2292).
					transaction.next = transaction.saveCommits
						? ((isRocksDB
								? new ImmediateTransaction(primaryStore as any)
								: new ImmediateLMDBTransaction(primaryStore as any)) as any)
						: isRocksDB
							? new DatabaseTransaction()
							: new LMDBTransaction();
					// The chain root, so a link that only ever receives a blind write is supervised by the
					// long-transaction monitor as part of its logical transaction rather than as its own
					// timeout root (issue #2231).
					transaction.next.root = transaction.root ?? transaction;
					// Inherit never-drop-on-conflict so a source-applied multi-store transaction doesn't
					// drop the canonical write when a secondary store hits a transient conflict.
					transaction.next.sourceApply = transaction.sourceApply;
					transaction.next.timeoutBudget = transaction.timeoutBudget;
					// Inherit the replay marker so a multi-table replay transaction skips validation on
					// every store, not just the first (harper#1316).
					transaction.next.isReplay = transaction.isReplay;
					// Inherit which resource/method started this logical operation, so a chained (second
					// table) transaction's long-transaction-abort log (DatabaseTransaction.ts) can still
					// identify the request that caused it instead of leaving that field blank. The
					// checkOverloaded() stuck-commit log reads this too — every chained link's own native
					// commit is tracked with its own identity (DatabaseTransaction.ts's trackOutstandingCommit),
					// so a wedged second-store commit is named just as precisely as a wedged first one.
					transaction.next.startedFrom = transaction.startedFrom;
					// A second database joined after a mid-scope commit belongs to the same snapshot-free
					// generation as the head, or its reads would re-pin what the commit just unpinned.
					transaction.next.snapshotFree = transaction.snapshotFree;
					if (transaction.open === TRANSACTION_STATE.CLOSED && !transaction.next.saveCommits) {
						// if the current transaction is already closed, we need to retain that state on new databases we work with
						// Never onto a self-committing link: it commits per write regardless of this state, and
						// starting CLOSED would route its first write through the nested immediateCommit re-entry (#2323).
						transaction.next.open = TRANSACTION_STATE.CLOSED;
					}
					// A poison flag must travel with `open`, or a link created after the poisoning (a
					// handler touching this database for the first time post-poison) sees CLOSED but not
					// the reason, takes save()'s immediateCommit path, and commits on behalf of a request
					// that was supposed to have been cut off.
					if (transaction.timedOut) transaction.next.timedOut = true;
					if (transaction.disconnected) transaction.next.disconnected = true;
					if (transaction.postSubmitPoisoned) transaction.next.postSubmitPoisoned = true;
					transaction = transaction.next;
					transaction.db = primaryStore;
					transaction.root.adoptDetachedRecordLocks(transaction);
					return transaction;
				}
				transaction = nextTxn;
			} while (true);
		} else {
			transaction = (
				isRocksDB ? new ImmediateTransaction(primaryStore as any) : new ImmediateLMDBTransaction(primaryStore as any)
			) as any;
			if (context) {
				context.transaction = transaction;
				if (context.timestamp) transaction.timestamp = context.timestamp;
				if (!context.sourceApply) transaction.requestSignalSource = context;
			}
			return transaction;
		}
	}
	/**
	 * Detach an unsaved TransactionWrite that a scoped lock() eagerly staged (see #reloadLocked)
	 * once its handle upgrades to hold: hold staging is deferred and explicit-save-only, so a
	 * dangling scoped write would otherwise auto-commit at the transaction sweep and clobber
	 * whatever the hold write lands. Marking it .dropped lets a later save() on the instance that
	 * owns it (checked via #savingOperation === this write) fall through to the hold branch
	 * instead of resolving a detached, dead reference. A joined write is the caller's own: an upgrade
	 * keeps it, and a release within the lease (`releasing`) returns it to an ordinary unlocked write,
	 * which is what it would be had it been staged after the unlock. Past the lease it keeps the handle,
	 * so its save is refused like any lapsed lock write. A `lockFailed` lock() was never handed to the
	 * caller, so its joined writes always revert.
	 */
	function detachScopedUpgradeWrite(
		link: any,
		keyId: unknown,
		handle: RecordLockHandle,
		releasing = false,
		lockFailed = false
	): void {
		for (const write of link.writes) {
			if (!write || write.saved || write.lockHandle !== handle || writeKeyId(write.key) !== keyId) continue;
			if (!write.lockJoined) {
				write.dropped = true;
				link.detachWrite(write);
			} else if (lockFailed || (releasing && !handle.isLeaseExpired())) {
				write.lockHandle = undefined;
				write.lockJoined = false;
				link.unlockedWriteScan = undefined;
			}
		}
	}
	// must settle to what the relationship resolver returns with returnEntry
	function loadRelatedEntries(keys: any[], relatedTable: any, context: Context, filterMissing?: boolean) {
		const options = { transaction: relatedTable._readTxnForContext(context), async: true };
		const entries = [];
		for (let i = 0; i < keys.length; i++) {
			const key = keys[i];
			const entry = key && key.key !== undefined ? key : relatedTable.primaryStore.getEntry(key, options);
			entries.push(entry);
			if (entry?.then)
				return loadRemainingRelatedEntries(keys, i + 1, entries, relatedTable, options).then((entries) =>
					settleRelatedEntries(entries, filterMissing)
				);
		}
		return settleRelatedEntries(entries, filterMissing);
	}
	// Once one related read has to go to storage, the rest are read at most RELATED_READS_IN_FLIGHT at a time:
	// a row with thousands of related ids must not queue them all ahead of every other request's background reads
	async function loadRemainingRelatedEntries(keys: any[], start: number, entries: any[], relatedTable, options) {
		const checkActive = getReadTransactionGuard(options.transaction);
		try {
			// entries[start - 1] is the read already in flight, so it counts toward the first window
			for (let i = start; i < keys.length; i++) {
				if ((i - start + 1) % RELATED_READS_IN_FLIGHT === 0) {
					await Promise.all(entries.slice(i - RELATED_READS_IN_FLIGHT));
					checkActive?.();
				}
				const key = keys[i];
				entries.push(key && key.key !== undefined ? key : relatedTable.primaryStore.getEntry(key, options));
			}
			return await Promise.all(entries);
		} catch (error) {
			// the reads still pending would otherwise reject unobserved
			Promise.all(entries).catch(() => {});
			throw error;
		}
	}
	function settleRelatedEntries(entries: any[], filterMissing?: boolean) {
		if (TableResource.loadAsInstance === false) for (const entry of entries) freezeRecord(entry?.value);
		return filterMissing ? entries.filter(exists) : entries;
	}
	function markRelatedReadUncacheable(context: Context) {
		const ctx = context ?? contextStorage.getStore();
		if (ctx && !('replacingVersion' in ctx)) ctx.lastModified = UNCACHEABLE_TIMESTAMP;
	}
	function loadRelatedEntry(key: any, relatedTable: any, context: Context) {
		const entry = relatedTable.primaryStore.getEntry(key, {
			transaction: relatedTable._readTxnForContext(context),
			async: true,
		});
		return entry?.then ? entry.then(freezeRelatedEntry) : freezeRelatedEntry(entry);
	}
	function freezeRelatedEntry(entry: any) {
		if (TableResource.loadAsInstance === false) freezeRecord(entry?.value);
		return entry;
	}
	// Stale-while-revalidate is an instance method, but a query has no per-row resource
	// instance to consult (the single-record `get` path passes `this`). Construct one for this
	// row — via the same `new constructor(id, context)` the framework's getResource uses — so
	// the hook sees the current row's identity (this.getId()) and record state, matching the
	// single-record path. It must be a real instance, not the bare class prototype: every
	// resource prototype chain ends in a tracked-property Proxy, so reading an absent property
	// (probing for an undefined `allowStaleWhileRevalidate`, or a hook touching `this.x`) on a
	// non-instance invokes getChanges() with no backing state and throws (harper#1578). We also
	// load the stale entry into it (as the single-record path does via _updateResource) so a
	// hook consulting this.getRecord()/this.<field> sees the stale row, not undefined. `entry`
	// here may be lazy (its `.value` is a GC-able deref, undefined once collected), so we set the
	// already-dereferenced `record` explicitly rather than relying on `entry.value`. This runs
	// only for the expired/invalidated rows already headed to source, so the cost is negligible.
	function staleResource(resourceClass, context: Context, entry: Entry, record) {
		const resource = new resourceClass(entry.key ?? entry, context);
		if (resourceClass !== TableResource) recordOwnBaseline(resource);
		resourceClass._updateResource(resource, entry);
		resource.setRecord(record);
		return resource;
	}
	function allowsStale(resource, source, entry: Entry, id: Id, context: Context): boolean {
		let allowed;
		if (typeof resource.allowStaleWhileRevalidate === 'function')
			allowed = resource.allowStaleWhileRevalidate(entry, id);
		else if (context?.noCache || context?.mustRevalidate) allowed = false;
		else if (typeof source?.allowStaleWhileRevalidate === 'function')
			allowed = source.allowStaleWhileRevalidate(entry, id);
		else if (typeof source === 'function' && sourceDefinesInstanceHook(source)) {
			const sourceInstance = new source(id, context);
			// an instance field can shadow an inherited hook
			if (typeof sourceInstance.allowStaleWhileRevalidate === 'function')
				allowed = sourceInstance.allowStaleWhileRevalidate(entry, id);
		}
		if (typeof allowed?.then === 'function') {
			allowed.then(undefined, (error) => logger.warn?.(error));
			allowed = false;
			if (!asyncStaleHookWarned) {
				asyncStaleHookWarned = true;
				logger.warn?.(
					`allowStaleWhileRevalidate for table "${tableName}" returned a promise, which does not allow serving a stale record; return a boolean synchronously.`
				);
			}
		}
		if (allowed && entry.expiresAt != undefined && !evictionMs && !staleWithoutEvictionWarned) {
			staleWithoutEvictionWarned = true;
			logger.warn?.(
				`Table "${tableName}" allows stale-while-revalidate but has no eviction time, so its next cleanup scan removes expired records and later reads wait for the source. Set an eviction time (@table(eviction: ...) or the sourcedFrom eviction option) to keep serving stale records.`
			);
		}
		return Boolean(allowed);
	}
	function sourceDefinesInstanceHook(source): boolean {
		let defines = sourceInstanceHooks.get(source);
		if (defines === undefined) {
			defines = false;
			// own properties only: reading through the Proxy at the end of a resource prototype chain runs its get trap
			for (let prototype = source.prototype; prototype && prototype !== Object.prototype;) {
				const descriptor = Object.getOwnPropertyDescriptor(prototype, 'allowStaleWhileRevalidate');
				if (descriptor) {
					defines = typeof descriptor.value === 'function';
					break;
				}
				prototype = Object.getPrototypeOf(prototype);
			}
			sourceInstanceHooks.set(source, defines);
		}
		return defines;
	}
	function isPrimaryKeyAttribute(attribute) {
		return (
			attribute === primaryKey || (Array.isArray(attribute) && attribute.length === 1 && attribute[0] === primaryKey)
		);
	}
	function sortReadsRecord(clauses: Sort[]) {
		for (const clause of clauses) {
			let attribute = clause.attribute;
			if (Array.isArray(attribute) && attribute.length === 1) attribute = attribute[0];
			if (attribute !== primaryKey && !ENTRY_SORT_ATTRIBUTES.has(attribute as string)) return true;
		}
		return false;
	}
	function getAttributeValue(entry, attribute_name, context, sort?, stopped?: () => boolean) {
		if (!entry) {
			return;
		}
		const record = (entry.deref ? entry.deref() : entry.value) ?? primaryStore.getEntry(entry.key)?.value;
		if (record == null && Array.isArray(attribute_name) && attribute_name.length === 1) {
			const name = attribute_name[0];
			if (name === primaryKey) return entry.key;
			if (ENTRY_SORT_ATTRIBUTES.has(name)) attribute_name = name;
		} else if (record == null && attribute_name === primaryKey) return entry.key;
		if (typeof attribute_name === 'object') {
			// attribute_name is an array of attributes, pointing to nested attribute
			return getPathValue(record, attribute_name, 0, propertyResolvers, entry, context, sort, stopped);
		}
		const resolver = propertyResolvers[attribute_name];
		if (resolver?.loadEntries)
			return getPathValue(
				record,
				(resolver.path ??= [attribute_name]),
				0,
				propertyResolvers,
				entry,
				context,
				sort,
				stopped
			);
		return resolver ? resolver(record, context, entry, false, sort, true) : record?.[attribute_name];
	}
	function getPathValue(value, path, start, resolvers, entry, context, sort, stopped?: () => boolean) {
		for (let i = start, l = path.length; i < l; i++) {
			const attribute = path[i];
			const resolver = resolvers?.[attribute];
			resolvers = resolver?.definition?.tableClass?.propertyResolvers;
			if (resolver?.loadEntries && value) {
				const loaded = resolver.loadEntries(value, context);
				if (loaded?.then) {
					const nextResolvers = resolvers;
					return loaded.then((loaded) =>
						stopped?.()
							? undefined
							: relatedPathValue(resolver, loaded, path, i + 1, nextResolvers, context, sort, stopped)
					);
				}
				if (resolver.toMany) return relatedPathValue(resolver, loaded, path, i + 1, resolvers, context, sort, stopped);
				value = loaded?.value;
			} else {
				value =
					resolver && value
						? resolver(value, context, entry, false, i === l - 1 ? sort : undefined, true)
						: value?.[attribute];
			}
			entry = null; // can't use this in the nested object
		}
		return value;
	}
	function relatedPathValue(resolver, loaded, path, start, resolvers, context, sort, stopped) {
		if (!resolver.toMany) return getPathValue(loaded?.value, path, start, resolvers, null, context, sort, stopped);
		if (!loaded) return undefined;
		const values = [];
		for (let i = 0; i < loaded.length; i++) {
			const value = getPathValue(loaded[i]?.value, path, start, resolvers, null, context, sort, stopped);
			values.push(value);
			if (value?.then)
				return remainingRelatedPathValues(loaded, i + 1, values, path, start, resolvers, context, sort, stopped);
		}
		return values;
	}
	// one RELATED_READS_IN_FLIGHT budget per path: serial while a deeper to-many hop (with its own window) remains
	async function remainingRelatedPathValues(loaded, start, values, path, pathStart, resolvers, context, sort, stopped) {
		const checkActive = getReadTransactionGuard(txnForContext(context).getReadTxn());
		const window = reachesToMany(path, pathStart, resolvers) ? 1 : RELATED_READS_IN_FLIGHT;
		try {
			for (let i = start; i < loaded.length; i++) {
				if ((i - start + 1) % window === 0) {
					await Promise.all(values.slice(i - window));
					checkActive?.();
					if (stopped?.()) {
						Promise.all(values).catch(() => {});
						return;
					}
				}
				values.push(getPathValue(loaded[i]?.value, path, pathStart, resolvers, null, context, sort, stopped));
			}
			const resolved = await Promise.all(values);
			checkActive?.();
			return resolved;
		} catch (error) {
			Promise.all(values).catch(() => {});
			throw error;
		}
	}
	function reachesToMany(path, start, resolvers) {
		for (let i = start; i < path.length; i++) {
			const resolver = resolvers?.[path[i]];
			if (resolver?.toMany) return true;
			resolvers = resolver?.definition?.tableClass?.propertyResolvers;
		}
		return false;
	}
	function transformToEntries(ids, select, context, readTxn, filters?, closeScans?: (() => void)[]) {
		// TODO: Test and ensure that we break out of these loops when a connection is lost
		const filtersLength = filters?.length ?? 0;
		const loadOptions = {
			transaction: readTxn,
			lazy: filtersLength > 0 || typeof select === 'string' || select?.length < 4,
			alwaysPrefetch: true,
		};
		let closed = false;
		// for filter operations, we intentionally use async and yield the event turn so that scanning queries
		// do not hog resources and give more processing opportunity for more efficient index-driven queries.
		// this also gives an opportunity to prefetch and ensure any page faults happen in a different thread
		const matchers = filters?.some((filter) => filter.maybeAsync)
			? filters.map((filter) => filter.maybeAsync ?? filter)
			: undefined;
		// an id filter compares the whole key, where a record filter tests each element of an array key
		function processEntry(entry: Entry, id?) {
			const record = entry?.value;
			if (!record && !(entry?.metadataFlags & (INVALIDATED | EVICTED))) return SKIP;
			const key = id === undefined ? entry.key : id;
			for (let i = 0; i < filtersLength; i++) {
				const filter = filters[i];
				const keyTest = keyPredicate(filter);
				if (keyTest ? !keyTest(key) : !record || !filter(record, entry)) return SKIP;
			}
			if (id !== undefined) entry.key = id;
			return entry;
		}
		function processEntryMaybeAsync(entry: Entry, id?) {
			if (closed) return SKIP;
			const record = entry?.value;
			if (!record && !(entry?.metadataFlags & (INVALIDATED | EVICTED))) return SKIP;
			return applyFilters(record, entry, id, id === undefined ? entry.key : id, 0);
		}
		function applyFilters(record, entry: Entry, id, key, start: number) {
			for (let i = start; i < filtersLength; i++) {
				const keyTest = keyPredicate(filters[i]);
				if (keyTest) {
					if (!keyTest(key)) return SKIP;
					continue;
				}
				if (!record) return SKIP;
				const matches = matchers[i](record, entry);
				if (matches?.then)
					return matches.then((matches) => (matches && !closed ? applyFilters(record, entry, id, key, i + 1) : SKIP));
				if (!matches) return SKIP;
			}
			if (id !== undefined) entry.key = id;
			return entry;
		}
		if (filtersLength > 0 || !ids.hasEntries) {
			// an eager array map would hand the SKIP filter below a promise; with filters this can skip most rows
			const checked = Array.isArray(ids) || Boolean(ids[CHECKS_BUDGET]);
			let budget: EventLoopBudget;
			let checkActive: (() => void) | undefined;
			let results = ids.map(function admitEntry(this: any, idOrEntry) {
				if (!checked && !this?.isSync) {
					const pause = (budget ??= new EventLoopBudget()).pause();
					if (pause) {
						checkActive ??= getReadTransactionGuard(readTxn) ?? (() => {});
						return pause.then(() => {
							// another iterator can keep the snapshot alive after this one returned
							if (closed) return SKIP;
							checkActive();
							return admitEntry.call(this, idOrEntry);
						});
					}
				}
				// an in-flight step keeps scanning past rejected rows after the search ended
				if (closed) return SKIP;
				const process = matchers && !this?.isSync && !Array.isArray(ids) ? processEntryMaybeAsync : processEntry;
				if (typeof idOrEntry === 'object' && idOrEntry?.key !== undefined)
					return filtersLength > 0 ? process(idOrEntry) : idOrEntry; // already an entry
				if (idOrEntry == undefined) {
					return SKIP;
				}
				// it is an id, so any id filters that are available can rule it out before loading the record (note that
				// these can come into existence later, during the query)
				for (let i = 0; i < filtersLength; i++) {
					const keyTest = keyPredicate(filters[i]);
					if (keyTest && !keyTest(idOrEntry)) return SKIP; // didn't match filters
				}
				// a synchronous iteration cannot take the Promise an async entry read can return
				return loadLocalRecord(idOrEntry, context, loadOptions, Boolean(this?.isSync), process);
			});
			if (Array.isArray(ids)) results = results.filter((entry) => entry !== SKIP);
			else {
				results[CHECKS_BUDGET] = true;
				if (!checked) results.onDone = () => (closed = true);
				closeScans?.push(() => (closed = true));
			}
			results.hasEntries = true;
			return results;
		}
		return ids;
	}

	/**
	 * What left a delete's key without a record, for the re-delivery check (resources/DESIGN.md): the
	 * nearest earlier write in the transaction that staged state, else the stored entry. Only writes marked
	 * skipped are passed over, because a relocate can store a null stub without staging it.
	 */
	function removalBefore(write: any, existingEntry: Entry | undefined): Partial<Entry> | undefined {
		for (let prior = write.priorWrite; prior; prior = prior.priorWrite) {
			if (prior.stagedEntry) return prior.stagedEntry;
			if (!prior.skipped) return;
		}
		if (!(existingEntry?.metadataFlags & INVALIDATED)) return existingEntry;
	}

	/**
	 * Whether `entry` is the stub this invalidate already left. Every write of one transaction shares its identity,
	 * so a sibling's put or delete carries it too; only a stub says the invalidate applied last.
	 */
	function isStubLeftBy(entry: Partial<Entry> | undefined, txnLogKey: number, nodeId: number): boolean {
		return Boolean(entry?.metadataFlags & INVALIDATED) && isAuditEntryWrite(entry, { txnLogKey, nodeId });
	}

	/** Below the audit floor an older write applies only its commutative ops, so nothing else needs proof. */
	function replayFloorDecides(
		precedesExisting: number,
		txnTime: number,
		fullUpdate: boolean,
		existingRecord: any,
		recordUpdate: any
	): boolean {
		if (precedesExisting >= 0) return false;
		const auditFloor = readAuditFloorForReplay();
		if (!(Number.isFinite(auditFloor) && txnTime < auditFloor)) return false;
		return fullUpdate || existingRecord == null || !hasCommutativeOp(recordUpdate);
	}

	/** Replay finds its own entry in the log either way, so only the committed row can prove it holds the write. */
	function replayRowHolds(
		write: any,
		existingEntry: Entry | undefined,
		committedBy: DatabaseTransaction,
		txnLogKey: number,
		origin: number,
		version: number,
		fillsStub = false,
		ends?: 'delete' | 'invalidate'
	): boolean {
		// the store holds a transaction whole: once this record's earlier write in it re-applied, the later ones must
		if (followsAppliedWrite(write)) return false;
		const row = identityBase(write, existingEntry, committedBy);
		if (!row) return false;
		const id = write.key;
		const recordKey = replayRecordKey(id);
		if (
			fillsStub &&
			needsOwnerBody(id, row) &&
			frameEnd(committedBy, txnLogKey, origin, recordKey)?.type !== 'invalidate'
		)
			return false;
		// a row the write's own transaction left shows how that transaction ended for the record; live apply logs a
		// delete or invalidate at a tie with a row that does not, such as a base copy at the same identity
		const showsFrameEnd = () => {
			if (!ends) return true;
			const end = frameEnd(committedBy, txnLogKey, origin, recordKey);
			if (!end || end.patchedAfter) return false;
			if (end.type === 'delete') return row.value == null;
			if (end.type === 'invalidate') return Boolean(row.metadataFlags & INVALIDATED);
			if (row.value == null || row.metadataFlags & INVALIDATED) return false;
			try {
				const put = end.entry.getValue(primaryStore);
				return put != null && typeof put === 'object' && isDeepStrictEqual(storedFields(row.value), storedFields(put));
			} catch {
				return false;
			}
		};
		let atRow = true;
		const budget = { steps: MAX_OUT_OF_ORDER_AUDIT_DEPTH };
		let unreadable = false;
		const lookup = (key: number, keyNodeId: number | undefined, wanted?: number) => {
			if (keyNodeId == null) {
				const found = originLessEntry(committedBy, key, recordKey, wanted);
				if (found === null) unreadable = true;
				return found ?? undefined;
			}
			const entries = replayLoggedEntries(committedBy, key, keyNodeId, recordKey);
			if (entries === null) unreadable = true;
			return entries?.find((entry) => entry.version === wanted) ?? entries?.[0];
		};
		let refs = row.additionalAuditRefs;
		let headVersion = row.version;
		let headNodeId: number | undefined = row.nodeId ?? 0;
		for (;;) {
			if (refs?.length && auditRefIndex(refs, txnLogKey, origin) >= 0) return true;
			const head = boundedAuditHead(id, headVersion, headNodeId, refs, budget, lookup);
			if (!head || head.txnLogKey == null || unreadable) return false;
			if (refs?.length && !replayHeadVerified(head, headVersion, headNodeId, refs, recordKey, committedBy, budget))
				return false;
			const key = head.txnLogKey;
			const keyOrigin = head.nodeId;
			// with no refs the head's key is its version, and the replayed write at that key and version wrote the row:
			// live apply discards a peer's update or relocate at its own ref-less identity without logging it, and a
			// local key is minted once, never from a caller's value (reserveLocalKey)
			if (!refs?.length && key === txnLogKey && keyOrigin === origin && version === headVersion)
				return !atRow || showsFrameEnd();
			if (--budget.steps < 0) return false;
			let entry = head.entry;
			if (!entry && keyOrigin == null) {
				entry = originLessEntry(committedBy, key, recordKey, headVersion);
			} else if (!entry) {
				entry = replayLoggedEntries(committedBy, key, keyOrigin, recordKey)?.find(
					(logged) => logged.version === headVersion
				);
			}
			if (!entry) return false;
			if (key === txnLogKey && (keyOrigin ?? entry.nodeId ?? 0) === origin) return !atRow || showsFrameEnd();
			if (!(entry.version >= version)) return false;
			atRow = false;
			refs = entry.previousAdditionalAuditRefs;
			headVersion = entry.previousVersion;
			headNodeId = entry.previousNodeId;
		}
	}

	function boundedAuditHead(
		id: Id,
		version: number | undefined,
		nodeId: number | undefined,
		refs: Array<{ version: number; nodeId: number }> | undefined,
		budget: { steps: number },
		lookup: (key: number, keyNodeId: number | undefined, version: number | undefined) => any
	): { txnLogKey: number | undefined; nodeId: number | undefined; entry?: any } | undefined {
		const steps = resolveAuditHeadSteps(id, version, nodeId, refs, lookup);
		let result = steps.next();
		while (!result.done) {
			if (--budget.steps < 0) return;
			result = steps.next();
		}
		return result.value;
	}

	/**
	 * A head no ref names is the entry logged at the record's version, which stands in for the head only when every
	 * ref is readable and none of a ref's entries is itself at that version.
	 */
	function replayHeadVerified(
		head: { txnLogKey: number | undefined; nodeId: number | undefined; entry?: any },
		headVersion: number | undefined,
		headNodeId: number | undefined,
		refs: Array<{ version: number; nodeId: number }>,
		recordKey: string,
		committedBy: DatabaseTransaction,
		budget: { steps: number }
	): boolean {
		if (!head.entry) return false;
		if (head.nodeId != null && auditRefIndex(refs, head.txnLogKey, head.nodeId) >= 0) return true;
		for (const ref of refs) {
			if (--budget.steps < 0) return false;
			const entries = replayLoggedEntries(committedBy, ref.version, ref.nodeId ?? 0, recordKey);
			if (
				!entries?.length ||
				entries.some(
					(entry) => entry.version === headVersion && (headNodeId == null || (entry.nodeId ?? 0) === headNodeId)
				)
			)
				return false;
		}
		return true;
	}

	/**
	 * The last put, delete or invalidate of the record in a write's transaction, and whether another write followed
	 * it; null when its log could not be read.
	 */
	function frameEnd(
		committedBy: DatabaseTransaction,
		txnLogKey: number,
		origin: number,
		recordKey: string
	): { type: string; entry: any; patchedAfter: boolean } | null | undefined {
		const entries = replayLoggedEntries(committedBy, txnLogKey, origin, recordKey);
		if (entries === null) return null;
		let end: { type: string; entry: any; patchedAfter: boolean } | undefined;
		for (const entry of entries ?? []) {
			if (entry.type === 'put' || entry.type === 'delete' || entry.type === 'invalidate')
				end = { type: entry.type, entry, patchedAfter: false };
			else if (end && entry.type !== 'message') end.patchedAfter = true;
		}
		return end;
	}

	/**
	 * This record's entries at a log key as `getSync` reads them, from the origin's own log or else its entries in
	 * `local`; null when that log could not be read there.
	 */
	function replayLoggedEntries(
		committedBy: DatabaseTransaction,
		txnLogKey: number,
		origin: number,
		recordKey: string
	): any[] | null | undefined {
		const ownLog = Boolean(auditStore.logById(origin));
		if (!ownLog && !auditStore.isLocalOrigin(origin)) return;
		const thisNodeId = getThisNodeId(auditStore);
		const logId = ownLog ? origin : thisNodeId;
		const scan = replayLogScan(committedBy, txnLogKey, logId);
		if (scan === null) return null;
		const entries = scan.get(recordKey);
		// local also holds the entries of origins without a log of their own
		if (logId !== thisNodeId || !entries || entries.every((entry) => (entry.nodeId ?? 0) === origin)) return entries;
		return entries.filter((entry) => (entry.nodeId ?? 0) === origin);
	}

	function readAuditFloorForReplay(): number {
		try {
			return getAuditFloor(auditStore);
		} catch {
			return Infinity;
		}
	}

	/**
	 * This record's entry at a log key no origin was recorded for, carrying the version its successor recorded, read
	 * from every log at once as `getSync` reads such a key. None when two origins logged one there, since either could
	 * be the predecessor, or below the audit floor, where pruning can have removed the real one; null when a log could
	 * not be read.
	 */
	function originLessEntry(
		committedBy: DatabaseTransaction,
		txnLogKey: number,
		recordKey: string,
		version: number | undefined
	): any {
		if (!(txnLogKey >= readAuditFloorForReplay())) return;
		const scan = replayLogScan(committedBy, txnLogKey, undefined);
		if (scan === null) return null;
		let found: any;
		for (const entry of scan.get(recordKey) ?? []) {
			if (entry.version !== version) continue;
			if (found && (found.nodeId ?? 0) !== (entry.nodeId ?? 0)) return;
			found ??= entry;
		}
		return found;
	}

	/** One log's transactions at a log key, or every log's, by table and record key, kept for the run within its bound. */
	function replayLogScan(
		committedBy: DatabaseTransaction,
		txnLogKey: number,
		logId: number | undefined
	): ReplayLogScan {
		const run = committedBy.replayRun ?? committedBy;
		let cache = replayRunScans.get(run);
		if (!cache)
			replayRunScans.set(run, (cache = { entries: 0, scans: new Map(), evictions: new Map(), refused: new Set() }));
		const scanKey = `${logId ?? '*'}:${txnLogKey}`;
		const cached = cache.scans.get(scanKey);
		if (cached) {
			cache.scans.delete(scanKey);
			cache.scans.set(scanKey, cached);
			return cached.records;
		}
		let records: ReplayLogScan = new Map();
		let size = 1;
		let read = 0;
		// over the bound, a corrupt frame or an undecodable entry stays so for the run; a thrown read may not
		let permanent = false;
		if (cache.refused.has(scanKey)) records = null;
		else {
			try {
				const range = auditStore.getRange({ start: txnLogKey, exactStart: true, log: logId, readUncommitted: true });
				for (const entry of range) {
					if (entry.txnLogKey !== txnLogKey) break;
					const recordBytes = entry.tableId === undefined ? undefined : entry.getBinaryRecordId?.();
					read++;
					if (!recordBytes || ++size > MAX_REPLAY_SCAN_ENTRIES) {
						records = null;
						permanent = true;
						break;
					}
					const recordKey = `${entry.tableId}:${Buffer.from(recordBytes.buffer, recordBytes.byteOffset, recordBytes.byteLength).toString('latin1')}`;
					const entries = records.get(recordKey);
					if (entries) entries.push(entry);
					else records.set(recordKey, [entry]);
				}
				// a corrupt frame ends a log's iteration as if it were done
				if (range.corruptFrameStop?.breaks > 0) permanent = true;
				if (permanent || range.failedLogs?.size > 0) records = null;
			} catch {
				records = null;
			}
		}
		if (records === null) {
			// a failure that may not last is retried, up to the re-read limit
			if (!permanent && (cache.evictions.get(scanKey) ?? 0) + 1 < MAX_REPLAY_KEY_SCANS) {
				cache.evictions.set(scanKey, (cache.evictions.get(scanKey) ?? 0) + 1);
				return null;
			}
			size = 1;
			cache.evictions.delete(scanKey);
			cache.refused.add(scanKey);
		}
		for (const [key, evicted] of cache.scans) {
			if (cache.entries + size <= MAX_REPLAY_SCAN_ENTRIES) break;
			cache.scans.delete(key);
			cache.entries -= evicted.size;
			if (evicted.read > REREAD_COUNTED_ENTRIES) {
				if (cache.evictions.size >= MAX_REPLAY_COUNTED_EVICTIONS && !cache.evictions.has(key))
					cache.evictions.delete(cache.evictions.keys().next().value);
				const evictions = (cache.evictions.get(key) ?? 0) + 1;
				if (evictions >= MAX_REPLAY_KEY_SCANS) {
					cache.evictions.delete(key);
					cache.refused.add(key);
				} else cache.evictions.set(key, evictions);
			}
		}
		cache.scans.set(scanKey, { size, read, records });
		cache.entries += size;
		return records;
	}

	/** A record's key in this table's replay scans: its table id and stored key bytes. */
	function replayRecordKey(id: Id): string {
		return `${tableId}:${toBufferKey(id).toString('latin1')}`;
	}

	/**
	 * The applying transaction's record of an origin transaction: whether it is a peer, and whether its key was above
	 * every key the process logged a publish at for that origin, settled as its first message raises the maximum. One
	 * per origin key, usually the only one, so later messages match it without allocating.
	 */
	function appliedOrigin(applying: DatabaseTransaction, nodeId: number, key: number): AppliedOrigin {
		const first = appliedOriginsByTransaction.get(applying);
		for (let origin = first; origin; origin = origin.next)
			if (origin.key === key && origin.nodeId === nodeId) return origin;
		// this node's own id is never looked up; a peer's log can be created by the publish itself
		const peer = nodeId !== getThisNodeId(auditStore);
		const origin: AppliedOrigin = {
			nodeId,
			key,
			peer,
			// a message above the maximum is logged next: the skip needs one at or below it
			above: peer && raiseAppliedMessageKey(auditStore, nodeId, key),
			next: first,
		};
		appliedOriginsByTransaction.set(applying, origin);
		return origin;
	}

	/**
	 * An origin transaction commits here all at once, so one read answers for all its messages for the applying
	 * transaction; no write that staged its entry asks again on a retry.
	 */
	function isMessageLogged(
		applying: DatabaseTransaction,
		txnLogKey: number | undefined,
		id: Id,
		nodeId: number | undefined,
		version: number,
		unvouched: boolean
	): boolean {
		if (!Number.isFinite(txnLogKey) || nodeId == null) return false;
		// an unnamed origin's entries sit in `local` under minted keys, never at its received key
		if (!auditStore.logById(nodeId)) return false;
		// an unvouched caller settled the origin as a peer at or below the applied maximum
		if (unvouched ? !auditStore.abortMarkedHistory : nodeId === getThisNodeId(auditStore)) return false;
		const originKey = `${nodeId}:${txnLogKey}`;
		let byOriginKey = loggedMessagesByTransaction.get(applying);
		if (!byOriginKey) loggedMessagesByTransaction.set(applying, (byOriginKey = new Map()));
		let read = byOriginKey.get(originKey);
		if (!read) {
			const markedFrom = abortMarkedFrom(auditStore, nodeId);
			// not cached, so a message a record vouches for later in the transaction still reads the log
			if (unvouched && markedFrom === null) return false;
			// any message of the origin transaction, on any table, can need the positions
			read = { markedFrom, logged: loggedMessagesAt(txnLogKey, nodeId, Boolean(markedFrom)) };
			byOriginKey.set(originKey, read);
		}
		const { markedFrom, logged } = read;
		if (unvouched && markedFrom === null) return false;
		if (!logged) return false;
		if (!unvouched || markedFrom === undefined) return logged.has(messageIdentity(tableId, id, version));
		return markedFrom !== null && endsAfter(logged.get(messageIdentity(tableId, id, version)), markedFrom);
	}

	// The exact start is the first entry at the key: when an earlier process wrote that one, a later entry at the same
	// key is not reached, so an unvouched message is applied again (HarperFast/rocksdb-js#1089).
	function loggedMessagesAt(
		txnLogKey: number,
		nodeId: number,
		includeLogPosition: boolean
	): Map<string, LogPosition | undefined> | null {
		let logged: Map<string, LogPosition | undefined> | null = null;
		for (const entry of auditStore.getRange({
			start: txnLogKey,
			exactStart: true,
			log: nodeId,
			includeLogPosition,
		})) {
			if (entry.txnLogKey !== txnLogKey) break;
			if (entry.type === 'message')
				(logged ??= new Map()).set(messageIdentity(entry.tableId, entry.recordId, entry.version), entry.logPosition);
		}
		return logged;
	}

	// Not stagedEntry: a relocate restamps the record without staging it, and a publish's restamp counts too.
	function followsAppliedWrite(write: any): boolean {
		for (let prior = write.priorWrite; prior; prior = prior.priorWrite) {
			if (!prior.skipped) return true;
		}
		return false;
	}

	// The commit base is the committed record unless another write to the key already saved without being
	// skipped and restamped it: a relocate always saves when it is added, a publish when nothing before it is pending.
	function identityBase(write: any, existingEntry: Entry, transaction: DatabaseTransaction | undefined) {
		for (let other = transaction?.writesByKey?.get(write.store)?.get(write.keyId); other; other = other.priorWrite) {
			if (other !== write && other.saved && !other.skipped) return committedEntry(write.key);
		}
		return existingEntry;
	}

	function committedEntry(id: Id): Entry | undefined {
		return primaryStore.getEntry(id, COMMITTED_READ);
	}

	function needsOwnerBody(id: Id, entry: Partial<Entry> | undefined): boolean {
		if (!(entry?.metadataFlags & INVALIDATED)) return false;
		try {
			if (residencyPolicy) {
				const slot = residencyPolicy.byAttribute ? entry.residencySlot : calculateResidencySlot(id);
				if (!Number.isInteger(slot) || slot < 0 || slot >= residencyPolicy.slots) return true;
				return residencyIsLocal(databaseName, slot, residencyPolicy.slots);
			}
			return !entry.residencyId || TableResource.getRecordResidency({ key: id, ...entry })?.includes(server.hostname);
		} catch {
			return true;
		}
	}
	function isHeadIdentity(entry: Partial<Entry> | undefined, version: number, nodeId?: number): boolean {
		return (
			entry?.version === version &&
			(entry.nodeId ?? 0) === (nodeId ?? getThisNodeId(auditStore)) &&
			!entry.additionalAuditRefs?.length
		);
	}

	function precedesExistingVersion(txnTime: number, existingEntry: Partial<Entry>, nodeId?: number): number {
		if (nodeId == null) {
			nodeId = getThisNodeId(auditStore);
		}

		if (txnTime <= existingEntry?.version) {
			if (existingEntry?.version === txnTime && nodeId !== undefined) {
				// if we have a timestamp tie, we break the tie by comparing the node name of the
				// existing entry to the node name of the update
				const nodeNameToId = exportIdMapping(auditStore);
				let existingNodeId = existingEntry.nodeId ?? 0;
				if (nodeId === existingNodeId) {
					return 0; // early match for a tie
				}
				let updatedNodeName, existingNodeName;
				for (const node_name in nodeNameToId) {
					if (nodeNameToId[node_name] === nodeId) updatedNodeName = node_name;
					if (nodeNameToId[node_name] === existingNodeId) existingNodeName = node_name;
				}
				// Distinct ids never tie: callers read 0 as a re-delivery. A name can be missing (v4-era, or
				// relayed before its name arrives).
				if (updatedNodeName !== undefined && existingNodeName !== undefined)
					// if the updated node name is greater (alphabetically), it wins (it doesn't precede the existing version)
					return updatedNodeName > existingNodeName ? 1 : -1;
				if (updatedNodeName !== undefined) return 1;
				if (existingNodeName !== undefined) return -1;
				return nodeId > existingNodeId ? 1 : -1;
			}
			// transaction time is older than existing version, so we treat that as an update that loses to the existing record version
			return -1;
		}
		return 1;
	}

	/**
	 * This is used to record that a retrieve a record from source
	 */
	async function getFromSource(
		source: TableResourceClass,
		id: Id,
		existingEntry: Entry,
		context: Context,
		target?,
		lockHeld?: boolean,
		// the base of a write to the source: the source's own answer or a failure, never stored
		writeBase?: boolean
	): Promise<Entry> {
		const metadataFlags = existingEntry?.metadataFlags;

		const existingVersion = existingEntry?.version;
		const existingRecord = existingEntry?.value;
		// a 304 stores existingRecord, so it keeps the list that describes that body, not the commit base's
		const existingIdentityRefs = existingEntry?.receivedIdentityRefs;
		let inheritedTimestamp: number;
		let fillKey: unknown;
		let sourceTimestamp: number;
		let issuanceFailed = false;
		// read before the source is awaited: the database can close while it runs
		let thisNodeId: number;
		try {
			thisNodeId = getThisNodeId(auditStore);
			inheritedTimestamp = context?.timestamp || (isRocksDB ? undefined : context?.transaction?.timestamp);
			fillKey = writeKeyId(id);
			sourceTimestamp = inheritedTimestamp;
			if (!sourceTimestamp) {
				if (!isRocksDB) sourceTimestamp = getNextMonotonicTime();
				else {
					try {
						sourceTimestamp = freshLocalKey(tableRootStore);
					} catch (error) {
						// Keep the read available, but never cache a version that could repeat an unstaged holder's.
						issuanceFailed = true;
						sourceTimestamp = (primaryStore as RocksDatabase).getMonotonicTimestamp();
						const now = performance.now();
						if (now - lastIssuanceFailureWarn >= 60_000) {
							lastIssuanceFailureWarn = now;
							logger.warn?.(
								`Failed to allocate local issuance key for source read on ${tableName}; serving uncached`,
								error
							);
						}
					}
				}
			}
		} catch (error) {
			// a lock handed over by a stale read has no other owner to release it
			if (lockHeld) releaseRecordLock(id);
			throw error;
		}
		let wake: () => void;
		const heldFill = sourceFills?.get(fillKey);
		// We start by locking the record so that there is only one resolution happening at once;
		// if there is already a resolution in process, we want to use the results of that resolution
		// tryLock() will return true if we got the lock, and the callback won't be called.
		// If another thread has the lock it returns false and then the callback is called once
		// the other thread releases the lock.
		// The callback only wakes this request: it can fire during a database close, where reading
		// the store would throw inside a native callback and leave the request unsettled.
		const lockAcquired = lockHeld || primaryStore.tryLock(id, () => wake());

		if (!lockAcquired) {
			let timer: ReturnType<typeof setTimeout>;
			if (heldFill) heldFill.waiters = (heldFill.waiters ?? 0) + 1;
			await new Promise<void>((resolve) => {
				wake = resolve;
				// only the fill holding the lock releases it; this thread's closed handle never hears of another
				// thread's release, and its hasLock() throws, so a wait still settles
				const recheck = () => {
					if (recordLockHeld(id)) timer = setTimeout(recheck, sourceFillLockTimeout);
					else resolve();
				};
				timer = setTimeout(recheck, sourceFillLockTimeout);
			});
			clearTimeout(timer);
			if (heldFill) heldFill.waiters--;
			// a write's base is the source's answer to this request, not another request's fill
			if (writeBase) {
				if (context?.signal?.aborted) throw requestAbortedError();
				return getFromSource(source, id, undefined, context, target, false, true);
			}
			// what a write left in the cache is not the source's answer, and another worker's lock can be a write's
			if (context?.noCache && (!heldFill || heldFill.writeBase))
				return getFromSource(source, id, primaryStore.getEntry(id), context, target);
			const entry = primaryStore.getEntry(id);
			if (!isServableToWaiter(entry)) {
				const outcome = heldFill?.source === source ? heldFill.outcome : undefined;
				if (
					outcome &&
					(!heldFill.unstoredRecord || context?.noCacheStore) &&
					(outcome.value == null || (heldFill.sharable ??= isSharableRecord(outcome.value)))
				) {
					setLoadedFromSource(target, false);
					advanceClockPast(clockLink(context), outcome.version);
					return outcome;
				}
				if (heldFill?.source === source && heldFill.failure) throw heldFill.failure;
				// try again — entry still not valid, need to actually fetch from source
				return getFromSource(source, id, primaryStore.getEntry(id), context, target);
			} else {
				// served from cache after waiting for another request to resolve
				setLoadedFromSource(target, false);
				advanceClockPast(clockLink(context), entry.version);
				return entry;
			}
		}
		// lock acquired — this request will actually load from source
		setLoadedFromSource(target, true);
		const fill: SourceFill = writeBase ? { source, writeBase } : { source };
		(sourceFills ??= new Map()).set(fillKey, fill);
		let tenure: ReturnType<typeof setTimeout>;
		let lockReleased = false;
		const releaseFill = () => {
			if (lockReleased) return;
			lockReleased = true;
			clearTimeout(tenure);
			if (sourceFills.get(fillKey) === fill) sourceFills.delete(fillKey);
			releaseRecordLock(id);
		};
		// a fill still running after its tenure lets the next request have the key; its late release is a no-op
		tenure = setTimeout(releaseFill, sourceFillLockTimeout);
		tenure.unref?.();

		// it is important to remember that this is _NOT_ part of the current transaction; nothing is changing
		// with the canonical data, we are simply fulfilling our local copy of the canonical data.
		// we create a new context for the source, we want to determine the timestamp and don't want to
		// attribute this to the current user
		const sourceContext = {
			requestContext: context,
			// provide access to previous data; a stub is no body a 304 could stand for
			replacingRecord: metadataFlags & INVALIDATED ? undefined : existingRecord,
			replacingEntry: existingEntry,
			replacingVersion: metadataFlags & INVALIDATED ? undefined : existingVersion,
			// Once dropTable() has started, no new source-fill write may begin; still resolve the
			// caller's read with fresh source data, just don't cache it into a table that's going away.
			// No write can commit on a read-only node, so a fill there is served but never staged.
			noCacheStore: issuanceFailed || droppingTable || isReadOnlyMode() || Boolean(writeBase),
			source: null,
			transaction: undefined,
			expiresAt: undefined,
			lastModified: undefined,
			// a fill is a copy the source can supply again, so a configured confirmation default does not apply
			replicatedConfirmation: 0,
		};
		const responseHeaders = (context as any)?.responseHeaders;
		return new Promise((resolve, reject) => {
			// we don't want to wait for the transaction because we want to return as fast as possible
			// and let the transaction commit in the background
			let resolved, sharedEntry: Entry;
			let heldForWrite = false;
			// The caller's put runs under the lock this read took: a fill in between would cache the record from
			// before. A read that outlived its tenure cannot tell what took the key meanwhile.
			const handToWrite =
				writeBase &&
				((entry: any) => {
					heldForWrite = true;
					clearTimeout(tenure);
					tenure = setTimeout(releaseFill, sourceFillLockTimeout);
					tenure.unref?.();
					entry.releaseWriteBase = releaseFill;
					return entry;
				});
			let stagedWrite: any;
			let removedRecordWithBlobs;
			const commitPromise = transaction(sourceContext, async (_txn) => {
				const start = performance.now();
				let updatedRecord, createdTimeToAssign, sourceVersion, uncappedAtPin: number;
				let reusedCachedRecord = false;
				let hasChanges, invalidated;
				let answeredRecord = false;
				try {
					updatedRecord = await throttledCallToSource(source, id, sourceContext, existingEntry);
					answeredRecord = true;
					// the call sets the context's source only once the source agreed to be asked
					if (writeBase && sourceContext.source !== source)
						throw new ServerError(
							`The source of ${tableName} is not available to supply record ${id} for a write`,
							503
						);
					invalidated = metadataFlags & INVALIDATED;
					const reportedVersion = sourceContext.lastModified;
					const validReportedVersion =
						typeof reportedVersion === 'number' &&
						Number.isFinite(reportedVersion) &&
						reportedVersion > 0 &&
						reportedVersion <= MAX_DATE_TIMESTAMP;
					if (validReportedVersion) {
						// A record version is also this node's ordering token (precedesExistingVersion), so a
						// source-reported version ahead of local time would make every subsequent local write look
						// out-of-order and be discarded until wall-clock caught up — freezing the row. Honor what
						// the source reports, but never beyond now.
						const versionCeiling = Math.max(sourceTimestamp, Date.now());
						sourceVersion = Math.min(reportedVersion, versionCeiling);
						if (sourceVersion !== reportedVersion) {
							logger.trace?.(
								`Capping future source version for ${tableName} id ${id}: ${reportedVersion} -> ${sourceVersion}`
							);
							if (!warnedFutureSourceVersion) {
								warnedFutureSourceVersion = true;
								logger.warn?.(
									`The source for ${tableName} reported a lastModified ahead of local time (${new Date(reportedVersion).toISOString()}) for id ${id}; capping cached record versions at local time`
								);
							}
						}
					} else sourceVersion = sourceTimestamp;
					hasChanges = invalidated || (validReportedVersion && reportedVersion > existingVersion) || !existingRecord;
					const resolveDuration = performance.now() - start;
					recordAction(resolveDuration, 'cache-resolution', tableName, null, 'success');
					if (responseHeaders)
						appendHeader(responseHeaders, 'Server-Timing', `cache-resolve;dur=${resolveDuration.toFixed(2)}`, true);
					if (expirationMs && sourceContext.expiresAt == undefined) sourceContext.expiresAt = Date.now() + expirationMs;
					if (updatedRecord) {
						if (typeof updatedRecord !== 'object') throw new Error('Only objects can be cached and stored in tables');
						if (updatedRecord.status > 0 && updatedRecord.headers) {
							// if the source has a status code and headers, treat it as a response
							const status = updatedRecord.status;
							if (writeBase && NOT_FOUND_STATUSES.has(status)) {
								answeredRecord = false;
								throw new ServerError(`The source holds no record ${id} of ${tableName}`, status);
							}
							// not the whole record: a 304 here names no cached one, a 206 is part of one, any other status a
							// read would cache is an answer about the record, and one below 400 would report the write as made
							if (writeBase && status !== 200 && status !== 203 && (status < 400 || CACHEABLE_STATUS_CODES.has(status)))
								throw new ServerError(
									`The source answered ${status} to a read of the whole record ${id} of ${tableName}`,
									502
								);
							if (status === 304) {
								// revalidation of our current cached record
								updatedRecord = existingRecord;
								reusedCachedRecord = true;
								sourceVersion = existingVersion;
							} else if (!CACHEABLE_STATUS_CODES.has(status)) {
								// non-cacheable status - propagate to client without caching
								throw new ServerError((!writeBase && updatedRecord.body) || 'Error from source', status);
							} else {
								let headers: any;
								const sourceHeaders = updatedRecord.headers;
								if (sourceHeaders[Symbol.iterator]) {
									headers = {};
									for (let [name, value] of sourceHeaders) {
										headers[name.toLowerCase()] = value;
									}
								} else {
									headers = sourceHeaders; // just a plain object
								}
								const contentType = sourceHeaders.get?.('Content-Type');
								let data: any;
								if (contentType === 'application/json' && updatedRecord.json) {
									// use native .json() if possible
									data = await updatedRecord.json();
								} else {
									const contentTypeHandler = contentType && contentTypes.get(contentType);
									if (contentTypeHandler?.deserialize) {
										data = contentTypeHandler.deserialize(
											await (contentType.startsWith('text/') ? updatedRecord.text() : updatedRecord.bytes())
										);
									}
								}
								if (writeBase) {
									// a put replaces the record, which is the body and not the response stored for it
									updatedRecord = data;
								} else if (data !== undefined) {
									// we have structured data that we have parsed
									delete headers['content-type']; // don't store the content type if we have already parsed it
									updatedRecord = { headers, data };
								} else {
									updatedRecord = { headers, body: createBlob(updatedRecord.body) };
								}
								if (status !== 200 && !writeBase) updatedRecord.status = status;
							}
						}
						if (writeBase) assertHoldsFields(id, updatedRecord);
						const answer = updatedRecord;
						if (typeof answer.toJSON === 'function') {
							updatedRecord = answer.toJSON();
							if (writeBase) assertHoldsFields(id, updatedRecord);
						}
						if (
							!(holdsFields(answer) && holdsFields(updatedRecord)) &&
							!Array.isArray(updatedRecord) &&
							!ArrayBuffer.isView(updatedRecord) &&
							!Buffer.isBuffer(answer) && // isStoredAnswer knows it
							sourceImplements(source, 'put') &&
							// a restricted replacement is put past a `patch` that is a class field
							!sourceImplements(source, 'patch')
						)
							sourceContext.noCacheStore = true; // stored as an object, a later partial update would take it for the record
						// updatedRecord may still be a frozen record (e.g. a reused existingRecord); copy-on-mutate
						// before stamping the primary key and created/updated times below (records are immutable —
						// 5.2 record caching relies on it — so we must not write through the frozen object).
						if (isFrozenRecordObject(updatedRecord)) updatedRecord = { ...updatedRecord };
						// A writable resolver (a relationship) keeps its meaning for source payloads: a source
						// returning the related object instead of the foreign key gets the key derived, the way
						// the promotion setter used to. Derivation runs against a probe first — a malformed
						// value (a scalar, an object without the related primary key) derives undefined, and
						// applying that would durably wipe the foreign key. The projection then drops the
						// resolver-owned key itself, so the cache-fill response cannot be the one read
						// reporting the source's value.
						const resolvedNames = primaryStore.encoder.resolvedAttributeNamesList;
						if (resolvedNames) {
							for (const name of resolvedNames) {
								if (Object.hasOwn(updatedRecord, name)) {
									const resolvedAttribute = findAttribute(attributes, name);
									if (resolvedAttribute?.set && updatedRecord[name] != null) {
										const probe = {};
										resolvedAttribute.set(probe, updatedRecord[name]);
										for (const key in probe) {
											const derived = probe[key];
											const usable = Array.isArray(derived) ? derived.every((one) => one != null) : derived != null;
											if (usable) updatedRecord[key] = derived;
										}
									}
								}
							}
						}
						updatedRecord = storedFieldsOnly(primaryStore.encoder, updatedRecord);
						if (
							writeBase ||
							(!reusedCachedRecord && !issuanceFailed && !context?.noCacheStore && !sourceContext.noCacheStore)
						)
							updatedRecord = plainPayload(updatedRecord);
						if (!reusedCachedRecord) assertFullTextWrite(updatedRecord, true);
						if (primaryKey && updatedRecord[primaryKey] !== id) updatedRecord[primaryKey] = id;
					}
					if (residencyPolicy && updatedRecord && !writeBase)
						assertLocalShardWrite(
							residencyOwners(databaseName, calculateResidencySlot(id, updatedRecord), residencyPolicy.slots)
						);
					// a reload can rebind createdTimeProperty before the commit below runs
					createdTimeToAssign =
						createdTimeProperty && updatedRecord?.[createdTimeProperty.name] == null ? createdTimeProperty : undefined;
					// decided at resolve, as a write during the source call can pin the requester's clock
					const requesterLink = clockLink(context);
					const requesterPin = pinnedClock(requesterLink);
					if (requesterPin > 0) {
						const cap = timestampBelow(requesterPin);
						if (sourceVersion > cap && !(existingVersion >= cap)) {
							let committedVersion: number | undefined;
							try {
								committedVersion = committedEntry(id)?.version;
							} catch (error) {
								logger.debug?.(`Capping a source fill in ${tableName}: the committed version could not be read`, error);
							}
							if (committedVersion > requesterPin) uncappedAtPin = requesterPin;
							else sourceVersion = cap;
						}
					}
					resolved = true;
					const resolvedVersion =
						isRocksDB && updatedRecord && existingVersion != null
							? Math.max(sourceVersion, existingVersion)
							: sourceVersion;
					// before resolve(): a write that is not skipped commits at exactly resolvedVersion
					if (updatedRecord) {
						if (updatedTimeProperty) {
							updatedRecord[updatedTimeProperty.name] = timestampValue(updatedTimeProperty, resolvedVersion);
						}
						if (createdTimeToAssign) {
							updatedRecord[createdTimeToAssign.name] =
								existingRecord?.[createdTimeToAssign.name] ?? timestampValue(createdTimeToAssign, resolvedVersion);
						}
					}
					const resolvedEntry: Entry = {
						key: id,
						version: resolvedVersion,
						value: updatedRecord,
						expiresAt: sourceContext.expiresAt,
						metadataFlags: 0,
						size: 0,
						localTime: 0,
						nodeId: thisNodeId,
						residencyId: 0,
						receivedIdentityRefs: reusedCachedRecord && !audit ? existingIdentityRefs : undefined,
					} as any;
					// Give the plain object the RecordObject prototype so getExpiresAt/getUpdatedTime
					// are available on the immediately-resolved entry.
					if (updatedRecord && updatedRecord.constructor === Object) {
						Object.setPrototypeOf(updatedRecord, primaryStore.encoder.structPrototype);
						entryMap.set(updatedRecord, resolvedEntry);
					}
					if (!issuanceFailed && !sourceContext.noCacheStore && !writeBase) {
						sharedEntry = resolvedEntry;
						if (!requesterPin) moveClockPast(requesterLink?.transaction, resolvedVersion);
					}
					if (writeBase) {
						if (lockReleased) throw sourceReadOutlivedLock(id);
						handToWrite(resolvedEntry);
					}
					resolve(resolvedEntry);
				} catch (error) {
					// A source may reject with anything at all, so deciding how to settle is itself
					// fallible: `message` is not assignable on every error (a DOMException from
					// AbortSignal.timeout), and a nullish rejection makes the reads below throw.
					// Leaving this promise unsettled hangs the caller forever, so every path here
					// has to end in resolve() or reject().
					try {
						appendErrorContext(error, ` while resolving record ${id} for ${tableName}`);
						if (writeBase && sourceContext.source === source && !answeredRecord && isNotFoundFailure(error)) {
							if (lockReleased) reject(sourceReadOutlivedLock(id));
							else resolve(handToWrite({ key: id, value: undefined }));
						} else if (
							existingRecord &&
							(((error.code === 'ECONNRESET' || error.code === 'ECONNREFUSED' || error.code === 'EAI_AGAIN') &&
								!context?.mustRevalidate) ||
								(context?.staleIfError &&
									(error.statusCode === 500 ||
										error.statusCode === 502 ||
										error.statusCode === 503 ||
										error.statusCode === 504)))
						) {
							// these are conditions under which we can use stale data after an error
							resolve({
								key: id,
								version: existingVersion,
								value: existingRecord,
								receivedIdentityRefs: audit ? undefined : existingIdentityRefs,
							} as any);
							logger.trace?.((error as Error)?.message, '(returned stale record)');
						} else {
							if (!issuanceFailed && !sourceContext.noCacheStore && isNotFoundFailure(error)) fill.failure = error;
							reject(error);
						}
					} catch (settlingError) {
						reject(error ?? settlingError);
					}
					const resolveDuration = performance.now() - start;
					recordAction(resolveDuration, 'cache-resolution', tableName, null, 'fail');
					if (responseHeaders)
						appendHeader(responseHeaders, 'Server-Timing', `cache-resolve;dur=${resolveDuration.toFixed(2)}`, true);
					if (!fill.failure) warnWaitersOfFailedFill(fill, id, error);
					sourceContext.transaction.abort();
					return;
				}
				if (writeBase || issuanceFailed || context?.noCacheStore || sourceContext.noCacheStore || droppingTable) {
					// abort before we write any change. droppingTable is re-checked live (not just
					// the noCacheStore snapshot taken at call start) because a call admitted before
					// dropTable() began can still be sitting here after it started - the await above
					// waited on the source, which may take arbitrarily long.
					sourceContext.transaction.abort();
					return;
				}
				const dbTxn = txnForContext(sourceContext);
				// no validate hook: the source is the record's source of truth, so a schema it disagrees with is what is wrong
				const sourceWrite: any = {
					key: id,
					store: primaryStore,
					requiresExclusiveCommit: Boolean(residencyPolicy) || isResidencyMapTable,
					entry: undefined,
					reloadCommitBase: true,
					nodeName: 'source',
					commit: (_txnTime, existingEntry, _retry, transaction: any) => {
						sourceWrite.skipped = false; // reset on each retry; cleanup happens after commit if still true
						removedRecordWithBlobs = undefined;
						const racedVersion = existingEntry?.version;
						// A first fill may replace a record that raced it only when its candidate version strictly
						// orders after that record. The comparison has to be replica-independent, so a tie leaves the
						// raced record in place: precedesExistingVersion() would break the tie with *this* node's
						// name, and a fill from a shared source has no node identity of its own, so two replicas
						// resolving the same tie could keep different values at the same version.
						const replacesRacedRecord = racedVersion == null || sourceVersion > racedVersion;
						if (
							// The source wrote this key through its context: that write is ahead of the fill in this
							// transaction, and LMDB's optimistic path reads existingEntry as committed, which cannot show it.
							(!isRocksDB && followsAppliedWrite(sourceWrite)) ||
							// An uncapped fill is stored only over a record above its requester's pin, or it would outrank
							// that requester's own write; the record seen at resolve can be gone by now.
							(uncappedAtPin && !(racedVersion > uncappedAtPin)) ||
							(racedVersion !== existingVersion &&
								// Revalidations retain exact-CAS semantics; first fills use deterministic ordering.
								(existingVersion != null || !updatedRecord || !replacesRacedRecord))
						) {
							logger.trace?.(
								`Discarding resolved record from source with id: ${id}, source version: ${sourceVersion}, current version: ${racedVersion}`
							);
							sourceWrite.skipped = true;
							return;
						}
						const currentRecord = existingEntry?.value;
						const recordVersion =
							isRocksDB && racedVersion != null ? Math.max(sourceVersion, racedVersion) : sourceVersion;
						const txnLogKey = isRocksDB ? transaction?.getTimestamp?.() : recordVersion;
						// never reassign updatedRecord: a retried commit starts again from the source's answer
						let recordToStore = updatedRecord;
						let auditRecord: any;
						let omitLocalRecord = false;
						let residencyId: number;
						let slot: number;
						if (updatedRecord) {
							// a first fill replacing a record that landed during the source call keeps its created time,
							// as a put would; copied, since the caller already holds updatedRecord
							const racedCreatedTime =
								createdTimeToAssign && existingVersion == null ? currentRecord?.[createdTimeToAssign.name] : undefined;
							if (racedCreatedTime != null) {
								recordToStore = Object.setPrototypeOf({ ...updatedRecord }, Object.getPrototypeOf(updatedRecord));
								recordToStore[createdTimeToAssign.name] = racedCreatedTime;
								const fillEntry = entryMap.get(updatedRecord);
								if (fillEntry) entryMap.set(recordToStore, fillEntry);
							}
							if (existingEntry && !residencyPolicy) {
								context.previousResidency = TableResource.getResidencyRecord(existingEntry.residencyId);
							}
							slot = residencyPolicy && calculateWriteResidencySlot(sourceWrite, recordToStore, transaction, true);
							const residency = residencyPolicy
								? captureResidencyOwners(sourceWrite, slot, false, true, transaction)
								: residencyFromFunction(TableResource.getResidency(recordToStore, context));
							if (residency) {
								if (!residency.includes(server.hostname)) {
									// if we aren't in the residency list, specify that our local record should be omitted or be partial
									auditRecord = recordToStore;
									omitLocalRecord = true;
									recordToStore = (residencyPolicy ? !hasSecondaryIndices() : TableResource.getResidencyById)
										? undefined
										: residencyStub(auditRecord, id);
								}
								if (!residencyPolicy) residencyId = getResidencyId(residency);
							}
						}
						// an id-based omission writes no row (the stored one, if any, stays), so its indexes stay too
						if (!omitLocalRecord || recordToStore !== undefined)
							updateIndices(
								id,
								currentRecord,
								recordToStore,
								transaction && { transaction },
								omitLocalRecord,
								Boolean(existingEntry?.metadataFlags & INVALIDATED)
							);

						if (updatedRecord) {
							logger.trace?.(
								`Writing resolved record from source with id: ${id}, timestamp: ${new Date(recordVersion).toISOString()}`
							);
							const writeAudit = (audit && (hasChanges || omitLocalRecord)) || null;
							updateRecord(
								id,
								recordToStore,
								// an id-based omission stores no row, so the stored one keeps its blobs
								recordToStore === undefined ? { ...existingEntry, value: undefined } : existingEntry,
								recordVersion,
								omitLocalRecord ? INVALIDATED : 0,
								writeAudit,
								{
									user: (sourceContext as any)?.user,
									expiresAt: sourceContext.expiresAt,
									residencyId,
									residencySlot: residencyPolicy?.byAttribute ? slot : undefined,
									transaction,
									write: sourceWrite,
									tableToTrack: tableName,
									thisNodeId,
									additionalAuditRefs:
										writeAudit && txnLogKey !== recordVersion
											? [{ version: txnLogKey, nodeId: thisNodeId }]
											: undefined,
									receivedIdentityRefs: reusedCachedRecord && !audit ? existingIdentityRefs : undefined,
								},
								'put',
								Boolean(invalidated),
								auditRecord
							);
							// arm the eviction scanner, mirroring the .put() path
							if (sourceContext.expiresAt) scheduleCleanup();
						} else if (existingEntry) {
							logger.trace?.(
								`Deleting resolved record from source with id: ${id}, timestamp: ${new Date(recordVersion).toISOString()}`
							);
							if (audit || trackDeletes) {
								updateRecord(
									id,
									null,
									existingEntry,
									recordVersion,
									0,
									(audit && hasChanges) || null,
									{
										user: (sourceContext as any)?.user,
										transaction,
										write: sourceWrite,
										tableToTrack: tableName,
										recordVersion,
										thisNodeId,
										additionalAuditRefs:
											audit && hasChanges && txnLogKey !== recordVersion
												? [{ version: txnLogKey, nodeId: thisNodeId }]
												: undefined,
									},
									'delete',
									Boolean(invalidated)
								);
							} else if (isRocksDB) {
								// not removeEntry, which would queue the blob files for deletion before this commit lands
								primaryStore.remove(id, { transaction });
								if (existingEntry.value && existingEntry.metadataFlags & HAS_BLOBS)
									removedRecordWithBlobs = existingEntry.value;
							} else {
								// joins LMDB's conditional batch; its promise gates the blob deletion
								removeEntry(primaryStore, existingEntry, existingVersion);
							}
						}
					},
				};
				// The fill is shared by every reader, so it takes no request signal; a hook failure aborts
				// only the cache write.
				const modelHooksBefore = combineWriteHooks(
					buildEmbedBefore(
						updatedRecord,
						sourceContext,
						undefined,
						TableResource.embedAttributes,
						TableResource.userEmbedders
					),
					buildDecideBefore(
						updatedRecord,
						sourceContext,
						undefined,
						TableResource.decideAttributes,
						TableResource.userDeciders
					)
				);
				if (modelHooksBefore) await modelHooksBefore();
				if (droppingTable) {
					// Re-check right before staging the write: dropTable() may have started
					// while we were awaiting the embed step above (harper#1381).
					sourceContext.transaction.abort();
					return;
				}
				sourceWrite.beforeIntermediate = preCommitBlobsForRecordBefore(sourceWrite, updatedRecord);
				dbTxn.addWrite(sourceWrite);
				stagedWrite = sourceWrite;
			});
			when(
				commitPromise,
				() => {
					if (sharedEntry && (!stagedWrite || stagedWrite.skipped === false)) {
						fill.outcome = sharedEntry;
						fill.unstoredRecord = !stagedWrite && (sharedEntry.value != null || existingEntry != null);
					}
					if (!heldForWrite) releaseFill();
					if (removedRecordWithBlobs) {
						try {
							// a write committed since the removal may reference the same files again
							deleteBlobsInObject(removedRecordWithBlobs, collectRetainedFileIds(primaryStore.getEntry(id)?.value));
						} catch (error) {
							logger.warn?.(`Error deleting blobs of record ${id} removed from ${tableName}`, error);
						}
					}
				},
				(error) => {
					const dropped = disposed && error?.code === 'ERR_COLUMN_FAMILY_DROPPED';
					if (!dropped) warnWaitersOfFailedFill(fill, id, error);
					releaseFill();
					if (resolved && !dropped) logger.error?.('Error committing cache update', error);
					// else the error was already propagated as part of the promise that we returned
				}
			);
		});
	}

	function warnWaitersOfFailedFill(fill: SourceFill, id: Id, error: any): void {
		const waiting = fill.waiters;
		if (!(waiting >= SOURCE_FILL_WAITERS_WARNING)) return;
		const now = performance.now();
		if (now - lastSourceFillWaitersWarn < 60_000) return;
		try {
			if (isServableToWaiter(primaryStore.getEntry(id))) return;
			lastSourceFillWaitersWarn = now;
			const failure =
				error?.statusCode ??
				error?.status ??
				(typeof error?.code === 'string' ? error.code : undefined) ??
				(typeof error?.cause?.code === 'string' ? error.cause.code : undefined) ??
				(error?.name && error.name !== 'Error' ? error.name : error?.message || error?.name || error);
			logger.warn?.(
				`A fetch of record ${inspectForLog(id, KEY_FOR_LOG)} of ${tableName} from its source failed with ${inspectForLog(failure, KEY_FOR_LOG)} while ${waiting} requests on this thread waited on it; they now fetch it again in turn`
			);
		} catch {}
	}
	/**
	 * Closing the handle that owns a record lock releases it (the RocksDB handle, or the LMDB
	 * environment), so an unlock that fails after close had nothing left to release.
	 */
	function releaseRecordLock(id: Id): void {
		try {
			primaryStore.unlock(id);
		} catch (error) {
			if (primaryStore.status === 'open' && tableRootStore.status === 'open')
				logger.error?.(`Error releasing the cache resolution lock for ${id} in ${tableName}`, error);
		}
	}
	function recordLockHeld(id: Id): boolean {
		try {
			return primaryStore.hasLock(id);
		} catch {
			return false;
		}
	}

	function trackMaintenanceCommit<T>(commit: Promise<T>): Promise<T> {
		const tracked = commit.finally(() => maintenanceCommits.delete(tracked));
		maintenanceCommits.add(tracked);
		return tracked;
	}
	function stopMaintenance() {
		maintenanceClosed = true;
		clearTimeout(cleanupTimer);
		cleanupTimer = undefined;
		settlePendingCleanup();
	}
	// RocksDB-only: coalesces eviction/tombstone removals into shared transactions so the cleanup
	// scan pays one commit per batch instead of one per record. Descriptors hold only the decoded
	// primary key and the version seen during the scan (both stable primitives — the scanned record
	// value lives in a reused iterator buffer, so it is re-read fresh at commit time). Each record is
	// version-guarded inside the commit transaction, and RocksDB's optimistic conflict detection
	// catches anything modified between staging and commit: on conflict (ERR_BUSY) we re-stage once
	// into a fresh transaction (dropping the now-changed record) and otherwise skip the batch, leaving
	// those records for the next cleanup cycle.
	function createEvictionBatcher() {
		type EvictItem = { type: 'evict' | 'tombstone'; key: any; version: number; expiresAt: number | undefined };
		let pending: EvictItem[] = [];
		const inFlight = new Set<Promise<void>>();

		// Apply a batch's removals to the given transaction, re-reading each record fresh and skipping
		// any that changed since the scan. Returns the number of removals actually staged.
		function stageInto(transaction: RocksTransaction, items: EvictItem[]): number {
			const options = { transaction };
			let staged = 0;
			for (const item of items) {
				const entry = primaryStore.getEntry(item.key, options);
				if (!entry || entry.version !== item.version) continue; // gone or changed since the scan; leave for next cycle
				if (reusedVersionChangedExpiry(entry, item.expiresAt)) continue;
				if (item.type === 'tombstone') {
					if (entry.value != null) continue; // resurrected since the scan
				} else {
					if (entry.value == null) continue; // already removed
					// a same-version write can add these after the scan routed the record here
					if (entry.metadataFlags & (HAS_BLOBS | REPLICA)) continue;
					if (hasSourceGet && primaryStore.hasLock(item.key, entry.version)) continue; // resolution in progress
					updateIndices(item.key, entry.value, null, options, false, Boolean(entry.metadataFlags & INVALIDATED));
					stageDerivedIndexEviction(transaction, item.key, entry.version);
				}
				removeEntry(primaryStore, entry, options);
				staged++;
			}
			return staged;
		}

		async function commitItems(items: EvictItem[]) {
			for (let attempt = 0; attempt < 2; attempt++) {
				if (maintenanceClosed || disposed || isReadOnlyMode()) return;
				// Create the transaction inside the try: if the store is closing mid-scan, the constructor
				// can throw, and this promise is not always awaited (in-flight under the cap), so an
				// uncaught throw here would surface as an unhandled rejection.
				let transaction: RocksTransaction | undefined;
				let staged: number;
				try {
					transaction = new RocksTransaction(primaryStore.store);
					if (hasDerivedIndexRegistration(auditStore, tableId)) reserveLocalKey(primaryStore.rootStore, transaction);
					staged = stageInto(transaction, items);
				} catch (error) {
					releaseLocalKey(transaction);
					try {
						transaction?.abort();
					} catch {}
					logger.warn?.(`Eviction batch staging error for ${tableName}:`, error);
					return;
				}
				if (staged === 0) {
					releaseLocalKey(transaction);
					try {
						transaction.abort();
					} catch {}
					return;
				}
				try {
					await commitTrackedRocksTransaction(transaction, primaryStore);
					return;
				} catch (error: any) {
					try {
						transaction.abort();
					} catch {}
					if (attempt === 0 && error?.code === 'ERR_BUSY') {
						logger.debug?.(`Eviction batch conflict for ${tableName}, retrying once`);
						continue; // re-stage into a fresh transaction; version guards drop the conflicting record(s)
					}
					if (error instanceof DatabaseShardingHeldError)
						logger.trace?.(`Eviction batch commit error for ${tableName}:`, error);
					else logger.warn?.(`Eviction batch commit error for ${tableName}:`, error);
					return;
				}
			}
		}

		// Track an in-flight commit and, once the cap is reached, return a promise the caller can await
		// for backpressure (resolves as soon as any in-flight commit finishes).
		function track(commit: Promise<void>): Promise<void> | void {
			const tracked = commit.finally(() => inFlight.delete(tracked));
			inFlight.add(tracked);
			if (inFlight.size >= MAX_INFLIGHT_EVICTION_BATCHES) return Promise.race(inFlight);
		}

		return {
			add(type: 'evict' | 'tombstone', key: any, version: number, expiresAt: number | undefined): Promise<void> | void {
				pending.push({ type, key, version, expiresAt });
				if (pending.length >= EVICTION_BATCH_SIZE) {
					const items = pending;
					pending = [];
					return track(commitItems(items));
				}
			},
			async drain(): Promise<void> {
				if (pending.length > 0) {
					const items = pending;
					pending = [];
					track(commitItems(items));
				}
				await Promise.all(inFlight);
			},
		};
	}
	function settlePendingCleanup() {
		for (const resolve of pendingCleanupResolvers) resolve();
		pendingCleanupResolvers.clear();
	}
	function scheduleCleanup(priority?: number, replicaOnly = false): Promise<void> | void {
		// a reclamation run may still hold this class's handler after cleanup(); a promise here would never settle
		if (disposed || maintenanceClosed || isReadOnlyMode()) return;
		if (!replicaOnly) cleanupForExpiry = true;
		const interval = replicaEvictionArmed
			? Math.min(
					cleanupForExpiry ? cleanupInterval : Infinity,
					Math.max(replicaExpirationMs / 4, minReplicaScanIntervalMs)
				)
			: cleanupInterval;
		let runImmediately = replicaEvictionArmed && priority > 1;
		if (priority !== undefined) {
			// run immediately if there is a big increase in priority
			if (priority - cleanupPriority > 1) runImmediately = true;
			cleanupPriority = priority;
		}
		// Periodically evict expired records and deleted records searching for records who expiresAt timestamp is before now
		if (interval === lastCleanupInterval && !runImmediately) return;
		// Left unrecorded by a thread with no worker index yet: under threads: 0 the main thread loads tables
		// before it becomes worker 0, and its next call for this interval has to arm the scan then.
		if (getWorkerIndex() !== undefined) lastCleanupInterval = interval;
		if (ownsCleanup()) {
			// run on the last thread so we aren't overloading lower-numbered threads
			if (cleanupTimer) clearTimeout(cleanupTimer);
			// This pass adopts the awaiters of the pass whose timer it just cleared: they settle when
			// this pass's scan completes, so a reclamation run is never told the storage was reclaimed
			// before any scan ran. It has to run now, though — that run blocks its whole path on the
			// promise, and the replacement's own slot can be a full interval out.
			if (pendingCleanupResolvers.size > 0) runImmediately = true;
			return new Promise<void>((resolve) => {
				pendingCleanupResolvers.add(resolve);
				const startOfYear = new Date();
				startOfYear.setMonth(0);
				startOfYear.setDate(1);
				startOfYear.setHours(0);
				startOfYear.setMinutes(0);
				startOfYear.setSeconds(0);
				const nextInterval = interval / (1 + (Number.isFinite(cleanupPriority) ? cleanupPriority : 0));
				// find the next scheduled run based on regular cycles from the beginning of the year (if we restart, this enables a good continuation of scheduling)
				if (replicaEvictionArmed && replicaTimerPhase === undefined) {
					const identity = JSON.stringify([databaseName, tableId]);
					replicaTimerPhase = createHash('sha256').update(identity).digest().readUInt32BE() / 0x100000000;
				}
				const phase = replicaEvictionArmed ? replicaTimerPhase * nextInterval : 0;
				const gridStart = startOfYear.getTime() + phase;
				const nextScheduled = runImmediately
					? Date.now()
					: Math.ceil((Date.now() - gridStart) / nextInterval) * nextInterval + gridStart;
				const startNextTimer = (nextScheduled) => {
					if (disposed || maintenanceClosed) return;
					logger.trace?.(`Scheduled next cleanup scan at ${new Date(nextScheduled)}`);
					// noinspection JSVoidFunctionReturnValueUsed
					const timer = setTimeout(
						() =>
							(lastEvictionCompletion = lastEvictionCompletion.then(async () => {
								if (timer !== cleanupTimer) return;
								if (disposed || maintenanceClosed || (!cleanupForExpiry && !ownsCleanup())) {
									settlePendingCleanup();
									return;
								}
								// schedule the next run for when the next cleanup interval should occur (or now if it is in the past)
								startNextTimer(Math.max(nextScheduled + interval, Date.now()));
								const rootStore = primaryStore.rootStore;
								if (rootStore.status !== 'open') {
									clearTimeout(cleanupTimer);
									settlePendingCleanup();
									return;
								}
								// snapshot: an awaiter that arrives during this scan belongs to the pass that supersedes it
								const settling = [...pendingCleanupResolvers];
								pendingCleanupResolvers.clear();
								const passPriority = cleanupPriority;
								cleanupPriority = 0;
								try {
									await runCleanup(passPriority);
								} finally {
									for (const settle of settling) settle();
								}
							})),
						Math.max(0, Math.min(nextScheduled - Date.now(), MAX_SET_TIMEOUT_MS)) // make sure it can fit in 32-bit signed number
					);
					cleanupTimer = timer.unref();
				};
				startNextTimer(nextScheduled);
			});
		}
	}
	async function runCleanup(priority: number) {
		const MAX_CLEANUP_CONCURRENCY = 50;
		const outstandingCleanupOperations = new Array(MAX_CLEANUP_CONCURRENCY);
		let cleanupIndex = 0;
		const evictThreshold =
			Math.pow(priority, 8) * (envMngr.get(CONFIG_PARAMS.STORAGE_RECLAMATION_EVICTIONFACTOR) ?? 100000);
		const adjustedEviction = evictionMs / Math.pow(Math.max(priority, 1), 4);
		logger.debug?.(
			`Starting cleanup scan for ${tableName}, evict threshold ${evictThreshold}, adjusted eviction ${adjustedEviction}ms`
		);
		function shouldEvict(expiresAt: number, version: number, metadataFlags: number, record: any) {
			const evictWhen = expiresAt + adjustedEviction - Date.now();
			if (evictWhen < 0) return true;
			else if (priority) {
				let size = primaryStore.lastSize;
				if (metadataFlags & HAS_BLOBS) {
					findBlobsInObject(record, (blob) => {
						if (blob.size) size += blob.size;
					});
				}
				logger.trace?.(
					`shouldEvict adjusted ${evictWhen} ${size}, ${(evictWhen * (expiresAt - version)) / size} < ${evictThreshold}`
				);
				// heuristic to determine if we should perform early eviction based on priority
				return (evictWhen * (expiresAt - version)) / size < evictThreshold;
			}
			return false;
		}

		try {
			let count = 0;
			const sweepState = replicaEvictionArmed && ownsCleanup() && replicaSweep();
			const admissionsAtStart = sweepState && Atomics.load(sweepState, 0);
			const sweepGeneration = replicaSweepGeneration;
			const replicaPassActive = () => sweepState && replicaEvictionArmed && sweepGeneration === replicaSweepGeneration;
			const canContinue = () =>
				!maintenanceClosed &&
				!disposed &&
				!isReadOnlyMode() &&
				ownsCleanup() &&
				(cleanupForExpiry || replicaPassActive());
			let seenReplicas = false;
			let interrupted = false;
			let walked = 0;
			let pressure = sweepState && priority > 1 ? await getStorageReclamationPriority(primaryStore.path) : 0;
			if (sweepState && priority > 1 && !(pressure > 1)) nextReplicaReclaimKey = undefined;
			const started = Date.now();
			const { checkEvery, minAgeMs, batch, budgetMs } = replicaReclaimLimits;
			const budgetEnd = performance.now() + budgetMs;
			let attempted = 0;
			let madeProgress = false;
			const reclaiming = pressure > 1;
			const resumeKey = reclaiming ? nextReplicaReclaimKey : undefined;
			const tally =
				sweepState && resumeKey === undefined && residencyPolicy && hasSecondaryIndices()
					? { count: 0, sampleBytes: 0 }
					: undefined;
			let budgetReached = false;
			let cutoff = replicaPressureCutoff(started, pressure);
			const removeDeletedRecords = !audit || isRocksDB;
			// RocksDB coalesces eviction/tombstone removals into shared transactions to amortize
			// the per-record commit cost; LMDB keeps the per-record path (eventTurnBatching already
			// coalesces async writes per event turn).
			const batcher = isRocksDB ? createEvictionBatcher() : undefined;
			let fieldStamps: Id[] = [];
			const stampFields = async () => {
				const keys = fieldStamps;
				fieldStamps = [];
				try {
					await stampFieldExpiries(keys);
				} catch (error) {
					logger.warn?.(`Error copying @expiresAt fields of ${tableName} into their records' expiry`, error);
				}
			};
			if (!canContinue()) return;
			const entries = primaryStore
				.getRange({
					start: resumeKey ?? (sweepState ? undefined : false),
					snapshot: false,
					versions: true,
					lazy: true,
				})
				[Symbol.iterator]();
			try {
				while (canContinue()) {
					const next = entries.next();
					if (next.done) break;
					const entry = next.value;
					let sweepReplicas = replicaPassActive();
					if (!sweepReplicas) pressure = 0;
					if (!(priority > 1) && cleanupPriority > 1 && walked % checkEvery === 0) {
						interrupted = true;
						break;
					}
					if (
						pressure > 1 &&
						(budgetReached || (walked >= batch && walked % checkEvery === 0 && performance.now() >= budgetEnd))
					) {
						nextReplicaReclaimKey = entry.key;
						interrupted = true;
						break;
					}
					if (pressure > 1 && walked && walked % checkEvery === 0) {
						pressure = await getStorageReclamationPriority(primaryStore.path);
						if (!(pressure > 1)) nextReplicaReclaimKey = undefined;
						sweepReplicas = replicaPassActive();
						if (!sweepReplicas) pressure = 0;
						cutoff = replicaPressureCutoff(started, pressure);
						if (!canContinue() || (!(pressure > 1) && !cleanupForExpiry)) {
							interrupted = true;
							break;
						}
					}
					walked++;
					const { key, version, expiresAt, metadataFlags, replicaDeadline } = entry;
					if (sweepReplicas && metadataFlags & REPLICA) {
						seenReplicas = true;
						const expired = !(replicaDeadline > Date.now());
						const reclaim =
							pressure > 1 &&
							Date.now() - version >= minAgeMs &&
							(replicaDeadline <= cutoff || replicaDeadline > Date.now() + replicaExpirationMs);
						const evictForExpiry =
							!expired &&
							!reclaim &&
							cleanupForExpiry &&
							expiresAt != undefined &&
							(hasSourceGet || !priority
								? shouldEvict(expiresAt, version, metadataFlags, entry.value)
								: expiresAt + evictionMs < Date.now());
						let demoted;
						if (expired || reclaim || evictForExpiry) {
							try {
								demoted = await TableResource.evict(
									key,
									undefined,
									version,
									replicaDeadline ?? null,
									expiresAt ?? null
								);
							} catch (error) {
								logger.warn?.('Error demoting replica', key, error);
							}
							if (reclaim) {
								madeProgress ||= demoted === true;
								if (++attempted % batch === 0) {
									if (!madeProgress) {
										logger.warn?.(`Could not demote any of ${batch} replicas of ${tableName} under storage pressure`);
										interrupted = true;
										break;
									}
									madeProgress = false;
									budgetReached = performance.now() >= budgetEnd;
								}
							}
						}
						if (tally && demoted !== true) tallyReplica(tally, entry);
						if (walked % REPLICA_SWEEP_YIELD_EVERY === 0) await rest();
						continue;
					}
					if (!cleanupForExpiry) {
						if (walked % REPLICA_SWEEP_YIELD_EVERY === 0) await rest();
						continue;
					}
					const record = entry.value;
					// if there is no auditing cleanup and we are tracking deletion, need to do cleanup of
					// these deletion entries (LMDB audit cleanup has its own scheduled job for this)
					let action: 'tombstone' | 'evict' | undefined;
					if (record === null && removeDeletedRecords && version + auditRetention < Date.now()) {
						action = 'tombstone';
					} else if (
						expiresAt != undefined &&
						(hasSourceGet || !priority
							? shouldEvict(expiresAt, version, metadataFlags, record)
							: expiresAt + evictionMs < Date.now())
					) {
						action = 'evict';
						count++;
					} else if (
						expiresAt == undefined &&
						expiresAtProperty &&
						record != null &&
						!(metadataFlags & (INVALIDATED | EVICTED | REPLICA))
					) {
						// a header with no expiry (written before 5.2, or with -1) takes the field's here
						const fieldDeadline = storedFieldExpiresAtMs(record);
						if (fieldDeadline < Date.now()) {
							action = 'evict';
							count++;
						} else if (Number.isFinite(fieldDeadline)) {
							fieldStamps.push(key);
							if (fieldStamps.length >= STRIP_BATCH_SIZE) await stampFields();
						}
					}
					if (action) {
						// Blob-bearing records stay on the per-record evict() path, which reclaims their blob
						// files only after its own commit; the batcher's removeEntry would queue them at staging.
						if (batcher && !(action === 'evict' && metadataFlags & (HAS_BLOBS | REPLICA))) {
							await batcher.add(action, key, version, expiresAt);
						} else {
							const resolution =
								action === 'tombstone'
									? removeEntry(primaryStore, entry, version)
									: TableResource.evict(key, record, version, undefined, expiresAt ?? null);
							if (resolution) {
								await outstandingCleanupOperations[cleanupIndex];
								outstandingCleanupOperations[cleanupIndex] = resolution.catch((error) => {
									logger.error?.('Cleanup error', error);
								});
								if (++cleanupIndex >= MAX_CLEANUP_CONCURRENCY) cleanupIndex = 0;
							}
						}
					}
					await rest();
				}
			} finally {
				entries.return?.();
			}
			if (fieldStamps.length > 0 && canContinue()) await stampFields();
			if (!canContinue()) interrupted = true;
			if (reclaiming && !interrupted) nextReplicaReclaimKey = undefined;
			await Promise.all(outstandingCleanupOperations.filter(Boolean));
			if (batcher) await batcher.drain();
			if (tally && !interrupted && replicaPassActive() && canContinue()) {
				// Owners can overlap during handoff. If another publisher holds this short lock,
				// its complete sample suffices until the next pass.
				const key = `replica-stats-publisher:${tableId}`;
				if (tableRootStore.tryLock(key)) {
					try {
						const shared = sharedReplicaStats();
						const generation = Atomics.load(shared, 0) + 1n;
						const slot = 1 + 2 * Number(generation & 1n);
						Atomics.store(shared, slot, BigInt(tally.count));
						Atomics.store(shared, slot + 1, BigInt(estimatedReplicaBytes(tally)));
						Atomics.store(shared, 0, generation);
					} finally {
						tableRootStore.unlock(key);
					}
				}
			}
			if (
				replicaPassActive() &&
				resumeKey === undefined &&
				!interrupted &&
				!seenReplicas &&
				canContinue() &&
				Atomics.load(sweepState, 0) === admissionsAtStart
			) {
				standDownReplicaSweep();
				if (Atomics.load(sweepState, 0) !== admissionsAtStart) armReplicaEviction();
			}
			logger.debug?.(`Finished cleanup scan for ${tableName}, evicted ${count} entries`);
		} catch (error) {
			logger.warn?.(`Error in cleanup scan for ${tableName}:`, error);
		}
	}
	function addDeleteRemoval() {
		deleteCallbackHandle = auditStore?.addDeleteRemovalCallback(tableId, primaryStore, (id: Id, version: number) => {
			return primaryStore.remove(id, version);
		});
	}
	/** Whether the cleanup scan has expiries to remove: a TTL, rows a cleared TTL left, or @expiresAt rows. */
	function expiryScanArmed(): boolean {
		return Boolean(expirationScanScheduled || evictionMs || retainExpiryScan || expiresAtProperty);
	}
	function armExpiryMaintenance() {
		if (expiryScanArmed()) scheduleCleanup();
	}
	/**
	 * Copies each row's @expiresAt field into its header where the header has none, rereading each row in the
	 * writing transaction; a field that has passed since the scan queued the row expires it at once. A row whose
	 * write conflicts is left to the next scan.
	 */
	function stampFieldExpiries(keys: Id[], attempt = 1, deadline = Date.now() + STRIP_RETRY_BUDGET_MS): Promise<void> {
		if (maintenanceClosed || disposed) return Promise.resolve();
		const completions: Promise<unknown>[] = [];
		const stampKeys = (transaction?: RocksTransaction) => {
			completions.length = 0;
			for (const key of keys) {
				const entry = primaryStore.getEntry(key, transaction && { transaction, uncachedRead: true });
				if (!entry?.value || entry.expiresAt !== undefined || entry.metadataFlags & (INVALIDATED | EVICTED | REPLICA))
					continue;
				const fieldDeadline = storedFieldExpiresAtMs(entry.value);
				if (!Number.isFinite(fieldDeadline)) continue;
				const completion = stampExpiry(key, entry, fieldDeadline, transaction);
				if (completion?.then) {
					completion.then(undefined, () => {});
					completions.push(completion);
				}
			}
		};
		if (!isRocksDB)
			return Promise.resolve(
				primaryStore.transaction(() => {
					if (!maintenanceClosed && !disposed) stampKeys();
				})
			).then(() => Promise.all(completions).then(() => {}));
		const transaction = new RocksTransaction(primaryStore.store, { coordinatedRetry: true });
		try {
			stampKeys(transaction);
		} catch (error) {
			(transaction as any).abort();
			throw error;
		}
		return commitRawTransaction(transaction).then((committed) => {
			if (committed) return Promise.all(completions).then(() => {});
			if (attempt >= STRIP_MAX_ATTEMPTS || Date.now() > deadline) return;
			return sleep(Math.ceil(Math.min(attempt * 20, 1000) * Math.random())).then(() =>
				stampFieldExpiries(keys, attempt + 1, deadline)
			);
		});
	}
	/**
	 * Rewrites a row's header with an expiry at the same version, appending no audit entry and replicating nothing.
	 * The reused version is flagged, so another thread's cache rereads the header, except on a table with full-text
	 * indexes, whose admission drops a row so flagged: there a cached copy keeps the old header until re-read.
	 */
	function stampExpiry(key: Id, entry: Entry, expiresAt: number, transaction?: RocksTransaction) {
		return updateRecord(
			key,
			entry.value,
			withoutBlobRelease(entry),
			entry.version,
			entry.metadataFlags & (LOCAL_ONLY | FULL_WRITE_HEAD),
			false,
			{
				expiresAt,
				replicaDeadline: entry.replicaDeadline,
				residencyId: entry.residencyId,
				recordNodeId: entry.nodeId,
				additionalAuditRefs: entry.additionalAuditRefs,
				receivedIdentityRefs: entry.receivedIdentityRefs,
				copiedDeleteBoundary: entry.copiedDeleteBoundary,
				unchangedValue: Boolean(TableResource.fullTextIndexes?.length),
				transaction,
			},
			'put',
			true // on LMDB, keeps the local time while its audit entry exists
		);
	}
	function residencyFromFunction(shardOrResidencyList: ResidencyDefinition): string[] | void {
		if (shardOrResidencyList == undefined) return;
		if (Array.isArray(shardOrResidencyList)) return shardOrResidencyList;
		if (typeof shardOrResidencyList === 'number') {
			if (shardOrResidencyList >= 65536) throw new Error(`Shard id ${shardOrResidencyList} must be below 65536`);
			const residencyList = server.shards?.get?.(shardOrResidencyList);
			if (residencyList) {
				logger.trace?.(
					`Shard ${shardOrResidencyList} mapped to ${residencyList.map((node) => (node as any).name).join(', ')}`
				);
				return residencyList.map((node) => (node as any).name);
			}
			throw new Error(`Shard ${shardOrResidencyList} is not defined`);
		}
		throw new Error(
			`Shard or residency list ${shardOrResidencyList} is not a valid type, must be a shard number or residency list of node hostnames`
		);
	}
	function assertLocalShardWrite(owners: readonly string[]): void {
		assertResidencyWriteRoute(databaseName, owners, tableRootStore);
		if (owners.includes(server.hostname)) {
			const reason = databaseBaselineHoldReason(tableRootStore);
			if (reason) throw new DatabaseShardingHeldError(databaseName, reason);
		}
	}
	function isRetainedResidencyWrite(write: any, txn: any, localWrite: boolean): boolean {
		return localWrite && txn?.isRetry && write.residencyTransaction === txn && Boolean(write.residencyOwners);
	}
	function retryResidencySlot(write: any, slot: number, txn: any, localWrite: boolean, reason?: string): number {
		if (!isRetainedResidencyWrite(write, txn, localWrite) || (!reason && slot === write.residencyOwnerSlot))
			return slot;
		if (typeof txn.usesAbortMarkers === 'function' && txn.usesAbortMarkers() === true) {
			const error = new ResidencyPlacementError(
				`Slot changed during native retry for table ${databaseName}.${tableName} record ${String(keyArrayToString(write.key)).slice(0, 256)}; retry the write`,
				409
			);
			(error as any).retryable = true;
			throw error;
		}
		// Without abort markers the logged placement cannot be retracted.
		if (write.warnedResidencyRetry !== txn) {
			write.warnedResidencyRetry = txn;
			logger.warn?.(
				`Logged retry without abort markers for table ${databaseName}.${tableName} record ${String(keyArrayToString(write.key)).slice(0, 256)} keeps admitted slot ${write.residencyOwnerSlot}: ${reason ?? `merged slot ${slot}`}`
			);
		}
		return write.residencyOwnerSlot;
	}
	function calculateWriteResidencySlot(write: any, record: any, txn: any, localWrite: boolean): number {
		if (!isRetainedResidencyWrite(write, txn, localWrite)) return calculateResidencySlot(write.key, record);
		let slot: number;
		try {
			slot = calculateResidencySlot(write.key, record);
		} catch (error) {
			return retryResidencySlot(
				write,
				undefined,
				txn,
				localWrite,
				`invalid merged slot: ${String(error.message).slice(0, 256)}`
			);
		}
		return retryResidencySlot(write, slot, txn, localWrite);
	}
	function captureResidencyOwners(
		write: any,
		slot: number,
		replay = false,
		localWrite = false,
		txn?: any
	): readonly string[] {
		// Crash replay restores local rows before peer discovery.
		if (replay) return residencyIsLocal(databaseName, slot, residencyPolicy.slots) ? [server.hostname] : [];
		if (txn?.isRetry && write.residencyTransaction === txn && write.residencyOwners) {
			if (write.residencyOwnerSlot === slot) return write.residencyOwners;
			return capturedResidencyIsLocal(write.residencyOwners, slot) ? [server.hostname] : [];
		}
		write.residencyTransaction = txn;
		const owners = residencyOwners(databaseName, slot, residencyPolicy.slots);
		if (localWrite) assertLocalShardWrite(owners);
		write.residencyOwners = owners;
		write.residencyOwnerSlot = slot;
		write.checkResidency = () => {
			const current = residencyOwners(databaseName, slot, residencyPolicy.slots);
			if (localWrite) assertLocalShardWrite(current);
			if (current.length !== owners.length || current.some((name) => !owners.includes(name)))
				throw new ResidencyPlacementError('Shard owners changed before commit; retry the write', 409);
		};
		return owners;
	}
	function hasSecondaryIndices(): boolean {
		for (const name in indices) if (Object.hasOwn(indices, name)) return true;
		return false;
	}
	function residencyStub(record: any, id: Id) {
		const stub = primaryKey ? { [primaryKey]: id } : {};
		for (const name in indices) {
			// reading a computed name would run its resolver; a stub keeps no computed values
			if (primaryStore.encoder.resolvedAttributeNames?.has(name)) continue;
			stub[name] = record?.[name];
		}
		if (createdTimeProperty && record?.[createdTimeProperty.name] != null) {
			stub[createdTimeProperty.name] = record[createdTimeProperty.name];
		}
		return stub;
	}
	function hasExpired(entry: Partial<Entry> | undefined): boolean {
		return entry?.expiresAt != undefined && entry.expiresAt < Date.now();
	}
	// A resident copy can itself be past its expiry. get() reads that copy before its own source check, so a query
	// asks the source once more for it; every other answer a query gets is final.
	function refreshesFromSource(answer: Entry | undefined, includeExpired: boolean): boolean {
		return hasSourceGet && !includeExpired && hasExpired(answer);
	}
	function refreshFromSource(resourceClass, context: Context, answer: Entry, id: Id) {
		const refreshing = ensureLoadedFromSource(
			resourceClass.source,
			id,
			answer,
			context,
			staleResource(resourceClass, context, answer, answer.deref ? answer.deref() : answer.value),
			undefined,
			false
		);
		return refreshing?.then ? refreshing : answer;
	}
	function needsResidentLoad(entry: Partial<Entry> | undefined, context: Context | undefined): boolean {
		return Boolean(
			(residencyPolicy || entry?.residencyId) &&
			sourceLoad &&
			context?.replicateFrom !== false &&
			entry?.metadataFlags & INVALIDATED &&
			!hasExpired(entry)
		);
	}
	/**
	 * The @expiresAt field as an epoch, or NaN when unset or not a timestamp shape. Only a finite,
	 * non-negative epoch counts: negatives collide with the -1 "no expiration" sentinel.
	 */
	function fieldExpiresAtMs(record: any): number {
		const fieldExpiresAt = expiresAtProperty ? record?.[expiresAtProperty.name] : undefined;
		let epoch = NaN;
		if (typeof fieldExpiresAt === 'number' || typeof fieldExpiresAt === 'bigint') epoch = Number(fieldExpiresAt);
		else if (fieldExpiresAt instanceof Date) epoch = fieldExpiresAt.getTime();
		else if (typeof fieldExpiresAt === 'string' && fieldExpiresAt.trim() !== '') {
			const numeric = Number(fieldExpiresAt);
			epoch = Number.isFinite(numeric) ? numeric : Date.parse(fieldExpiresAt);
		}
		return Number.isFinite(epoch) && epoch >= 0 ? epoch : NaN;
	}
	/** fieldExpiresAtMs for maintenance, where a field whose getter throws counts as unset rather than ending the scan. */
	function storedFieldExpiresAtMs(record: any): number {
		try {
			return fieldExpiresAtMs(record);
		} catch (error) {
			logger.trace?.(`Could not read the @expiresAt field of a ${tableName} record`, error);
			return NaN;
		}
	}
	/** The record's own expiry for a replica row: the resident's reported one, else the table's rule. */
	function rowExpiresAtFor(record: any, residentExpiresAt?: number): number | undefined {
		if (residentExpiresAt >= 0) return residentExpiresAt;
		const fieldDeadline = fieldExpiresAtMs(record);
		if (Number.isFinite(fieldDeadline)) return fieldDeadline;
		return expirationMs ? Date.now() + expirationMs : undefined;
	}
	function replicaDeadlineFor(rowExpiresAt: number | undefined): number {
		const deadline = Date.now() + replicaExpirationMs;
		return rowExpiresAt >= 0 && rowExpiresAt < deadline ? rowExpiresAt : deadline;
	}
	function replicaNeedsRefresh(entry: Entry, now: number): boolean {
		return (
			Boolean(entry.metadataFlags & FULL_WRITE_HEAD) &&
			entry.replicaDeadline !== undefined &&
			entry.replicaDeadline - now <= replicaExpirationMs * (1 - replicaRefreshFraction)
		);
	}
	function refreshReplicaOnRead(entry: Entry) {
		if (replicaRefreshFraction >= 1 || !replicaExpirationMs || !sourceLoad) return;
		const now = Date.now();
		if (!replicaNeedsRefresh(entry, now)) return;
		const throttle = Math.min(replicaRefreshFraction, 1 - replicaRefreshFraction) * replicaExpirationMs;
		const key = entry.key;
		const composite = typeof key === 'object';
		const keyId = composite ? chainKeyForId(key) : key;
		const checkedAt = composite ? replicaRefreshCheckedAtComposite : replicaRefreshCheckedAt;
		const inFlight = composite ? replicaRefreshInFlightComposite : replicaRefreshInFlight;
		const checked = checkedAt.get(keyId as any);
		if (checked !== undefined && now - checked < throttle) return;
		if (
			replicaRefreshInFlight.size + replicaRefreshInFlightComposite.size >= MAX_REPLICA_REFRESHES_IN_FLIGHT ||
			inFlight.has(keyId as any)
		)
			return;
		if (checkedAt.size >= MAX_REPLICA_REFRESH_THROTTLE_KEYS) {
			for (const [checkedKey, at] of checkedAt) if (now - at >= throttle) checkedAt.delete(checkedKey as any);
			if (checkedAt.size >= MAX_REPLICA_REFRESH_THROTTLE_KEYS) checkedAt.clear();
		}
		checkedAt.set(keyId as any, now);
		inFlight.add(keyId as any);
		let pending: Promise<boolean>;
		try {
			pending = refreshReplica(entry);
		} catch (error) {
			inFlight.delete(keyId as any);
			logger.warn?.('Error refreshing replica', key, error);
			return;
		}
		pending
			.catch((error) => logger.warn?.('Error refreshing replica', key, error))
			.finally(() => inFlight.delete(keyId as any));
	}
	function refreshReplica(observed: Entry): Promise<boolean> {
		if (disposed || maintenanceClosed || droppingTable || isReadOnlyMode()) return Promise.resolve(false);
		const transaction = new RocksTransaction(primaryStore.store, { coordinatedRetry: true });
		let submitted = false;
		try {
			const entry = primaryStore.getEntry(observed.key, { transaction, uncachedRead: true });
			if (
				!entry ||
				entry.version !== observed.version ||
				!(entry.metadataFlags & REPLICA) ||
				!replicaNeedsRefresh(entry, Date.now())
			)
				return Promise.resolve(false);
			const deadline = replicaDeadlineFor(entry.expiresAt);
			if (deadline <= entry.replicaDeadline) return Promise.resolve(false);
			// Renew at the canonical version without appending an audit entry or changing indexes.
			rewriteRecordMetadata(entry.key, entry, entry.copiedDeleteBoundary, transaction, deadline);
			const completion = commitRawTransaction(transaction);
			submitted = true;
			return trackMaintenanceCommit(completion);
		} finally {
			if (!submitted) transaction.abort();
		}
	}
	/**
	 * Store a resident's complete record as a REPLICA row, with its deadline in the primary header. The row keeps the stub's canonical identity: version, origin and audit refs, so history and
	 * conflict ordering are unchanged and a later stub for the key still wins, and the record's own
	 * expiry exactly as the resident reported it.
	 */
	function writeReplica(
		id: Id,
		body: any,
		responseVersion: number,
		residentExpiresAt: number | undefined,
		originNode: string | undefined,
		fullWriteHead: number
	): Promise<boolean> {
		if (disposed || maintenanceClosed || droppingTable || isReadOnlyMode()) return Promise.resolve(false);
		const preCommit = startPreCommitBlobsForRecord(body, primaryStore.rootStore);
		if (!preCommit) return storeReplicaRow(id, body, responseVersion, residentExpiresAt, originNode, fullWriteHead);
		// the blob transfer is not a maintenance commit: closing maintenance waits for the row, not the stream.
		// Only files this write creates are released on a refusal; files received out of band stay with
		// their receiver, which keeps them while another fetch may still share them
		const created = preCommit.blobs.filter((blob) => getFileId(blob) == null);
		const releaseUnused = () => {
			if (created.length === 0) return;
			let retained: Set<string> | undefined;
			try {
				retained = collectRetainedFileIds(primaryStore.getEntry(id)?.value);
			} catch {
				// a closed store's rows may reopen holding these files; a dropped table's cannot
				if (!droppingTable) return;
			}
			cleanupUnusedBlobs(created, retained);
		};
		return preCommit.complete().then(
			() => {
				let stored: Promise<boolean>;
				try {
					stored = storeReplicaRow(id, body, responseVersion, residentExpiresAt, originNode, fullWriteHead);
				} catch (error) {
					releaseUnused();
					throw error;
				}
				return stored.then((kept) => {
					if (!kept) releaseUnused();
					return kept;
				});
			},
			(error) => {
				logger.warn?.('Error saving the blobs of a replica', id, error);
				releaseUnused();
				return false;
			}
		);
	}
	function storeReplicaRow(
		id: Id,
		body: any,
		responseVersion: number,
		residentExpiresAt: number | undefined,
		originNode: string | undefined,
		fullWriteHead: number
	): Promise<boolean> {
		if (disposed || maintenanceClosed || droppingTable || isReadOnlyMode() || !replicaExpirationMs)
			return Promise.resolve(false);
		const transaction = new RocksTransaction(primaryStore.store, { coordinatedRetry: true });
		let committed = false;
		try {
			const current: Entry = primaryStore.getEntry(id, { transaction, uncachedRead: true });
			if (
				!(residencyPolicy ? current : current?.residencyId) ||
				!(current.metadataFlags & INVALIDATED) ||
				!answersStub(current, body, responseVersion, originNode, fullWriteHead)
			)
				return Promise.resolve(false);
			if (residencyPolicy && TableResource.getRecordResidency(current).includes(server.hostname))
				return Promise.resolve(false);
			if (residencyPolicy?.byAttribute && calculateResidencySlot(id, body) !== current.residencySlot)
				return Promise.resolve(false);
			const rowExpiresAt = rowExpiresAtFor(body, residentExpiresAt);
			const deadline = replicaDeadlineFor(rowExpiresAt);
			const writeOptions = {
				expiresAt: rowExpiresAt,
				replicaDeadline: deadline,
				residencyId: current.residencyId,
				residencySlot: current.residencySlot,
				recordNodeId: current.nodeId ?? -1,
				transaction,
			};
			// The replaced row's blobs are released only once the write is known to have committed (the encoder
			// would otherwise unlink them before a write that may still lose).
			const base = withoutBlobRelease(current);
			if (hasDerivedIndexRegistration(auditStore, tableId)) reserveLocalKey(primaryStore.rootStore, transaction);
			updateRecord(id, body, base, current.version, REPLICA | FULL_WRITE_HEAD, false, writeOptions, 'put', true);
			const releaseBlobs = captureReplacedBlobs(current);
			const completion = commitRawTransaction(transaction);
			committed = true;
			return trackMaintenanceCommit(
				completion.then(
					(stored) => {
						// the row is committed; nothing after this may turn a kept replica into "not kept"
						if (stored) {
							try {
								noteReplicaStored();
								releaseBlobs?.();
							} catch (error) {
								logger.warn?.('Error after storing replica', id, error);
							}
						}
						return stored;
					},
					(error) => {
						if (error?.code === 'ERR_BUSY') logger.trace?.('Abandoned replica write of busy record', id);
						else if (error instanceof DatabaseShardingHeldError) logger.trace?.('Error storing replica', id, error);
						else logger.warn?.('Error storing replica', id, error);
						return false;
					}
				)
			);
		} finally {
			if (!committed) {
				releaseLocalKey(transaction);
				transaction.abort();
			}
		}
	}
	/**
	 * Whether an answer is the stub's own write, in a state no later fold can change: the resident's full-write
	 * head (`fullWriteHead`), logged at the stub's version by the stub's writer (by name; an answer with no
	 * writer, or an unmapped origin, cannot be told apart), with the stored index fields the stub keeps. The stub
	 * must carry no audit ref: a ref is a fold, or the head of another write at the same version that hides the
	 * one logged at it.
	 */
	function answersStub(
		stub: Entry,
		body: any,
		version: number,
		originNode: string | undefined,
		fullWriteHead: unknown
	) {
		if (version !== stub.version || fullWriteHead !== stub.version) return false;
		if (stub.additionalAuditRefs?.length || stub.receivedIdentityRefs?.length) return false;
		const stubNodeId = stub.nodeId ?? 0;
		if (
			!originNode ||
			originNode !==
				(stubNodeId === getThisNodeId(auditStore) ? server.hostname : getNodeNameForId(auditStore, stubNodeId, true))
		)
			return false;
		for (const name in indices) {
			if (primaryStore.encoder.resolvedAttributeNames?.has(name)) continue;
			if (!isDeepStrictEqual(body[name], stub.value?.[name])) return false;
		}
		return true;
	}
	/** A raw handle's commit under coordinated retry resolves RETRY_NOW on a conflict; that is a loss, not a commit. */
	function commitRawTransaction(transaction: RocksTransaction): Promise<boolean> {
		return commitTrackedRocksTransaction(transaction, primaryStore).then(
			(result) => {
				if (result !== RETRY_NOW_VALUE) return true;
				try {
					transaction.abort();
				} catch {}
				return false;
			},
			(error) => {
				try {
					transaction.abort();
				} catch {}
				throw error;
			}
		);
	}
	function assertAttributesRemoved(names: string[]) {
		const declaredName = names.find((name) => attributes.some((attribute) => attribute.name === name));
		if (declaredName !== undefined)
			throw new ClientError(
				`Cannot strip ${declaredName} from ${tableName} while it is still declared; remove the attribute from the schema first`,
				409
			);
	}
	function stripBatch(
		keys: Id[],
		names: string[],
		attempt = 1,
		deadline = Date.now() + STRIP_RETRY_BUDGET_MS
	): Promise<unknown> {
		assertAttributesRemoved(names);
		const completions: Promise<unknown>[] = [];
		const stripKeys = (transaction?: RocksTransaction) => {
			for (const key of keys) {
				const entry = primaryStore.getEntry(key, transaction && { transaction, uncachedRead: true });
				const completion = stripRecord(key, entry, names, transaction);
				if (completion?.then) {
					completion.then(undefined, () => {});
					completions.push(completion);
				}
			}
		};
		// nested in an open lmdb-js write transaction, transaction() runs the callback inline and returns its result
		if (!isRocksDB)
			return when(
				primaryStore.transaction(() => stripKeys()),
				() => Promise.all(completions)
			);
		const transaction = new RocksTransaction(primaryStore.store, { coordinatedRetry: true });
		try {
			stripKeys(transaction);
		} catch (error) {
			(transaction as any).abort();
			throw error;
		}
		return commitRawTransaction(transaction).then((committed) => {
			if (committed) return Promise.all(completions);
			if (attempt >= STRIP_MAX_ATTEMPTS || Date.now() > deadline)
				throw new ServerError(
					`Could not remove ${names.join(', ')} from ${tableName}: a batch of records conflicted with other writes ${attempt} times; run drop_attribute again`,
					503
				);
			// randomized so two strips crossing on the same keys stop retrying in lockstep
			return sleep(Math.ceil(Math.min(attempt * 20, 1000) * Math.random())).then(() =>
				stripBatch(keys, names, attempt + 1, deadline)
			);
		});
	}

	function stripRecord(key: Id, entry: Entry | undefined, names: string[], transaction?: RocksTransaction) {
		const record = entry?.value;
		if (record == null || typeof record !== 'object' || !names.some((name) => Object.hasOwn(record, name))) return;
		const stripped = { ...record };
		for (const name of names) delete stripped[name];
		return updateRecord(
			key,
			stripped,
			withoutBlobRelease(entry),
			// a row a raw put stored has no version; RocksDB cannot decode a metadata word without one
			entry.version ?? (isRocksDB ? (primaryStore as RocksDatabase).getMonotonicTimestamp() : getNextMonotonicTime()),
			// the record-state flags; the rest are re-derived from the payloads they announce
			entry.metadataFlags & (INVALIDATED | REPLICA | EVICTED | LOCAL_ONLY),
			false,
			{
				expiresAt: entry.expiresAt,
				replicaDeadline: entry.replicaDeadline,
				residencyId: entry.residencyId,
				recordNodeId: entry.nodeId ?? -1,
				additionalAuditRefs: entry.additionalAuditRefs,
				receivedIdentityRefs: entry.receivedIdentityRefs,
				transaction,
			},
			'put',
			true // on LMDB, keeps the local time while its audit entry exists
		);
	}
	function outranksBoundary(
		version: number,
		nodeId: number | undefined,
		boundary?: { version: number; nodeId: number }
	) {
		return !boundary || precedesExistingVersion(version, boundary, nodeId) > 0;
	}
	function precedesDeleteBoundary(version: number, entry: Entry | undefined, nodeId: number | undefined) {
		const boundary = entry?.copiedDeleteBoundary;
		return boundary !== undefined && precedesExistingVersion(version, boundary, nodeId) < 0;
	}
	function rewriteRecordMetadata(
		key: Id,
		entry: Entry,
		copiedDeleteBoundary: { version: number; nodeId: number },
		transaction: any,
		replicaDeadline = entry.replicaDeadline
	) {
		updateRecord(
			key,
			entry.value,
			withoutBlobRelease(entry),
			entry.version,
			entry.metadataFlags & (INVALIDATED | REPLICA | EVICTED | LOCAL_ONLY | FULL_WRITE_HEAD),
			false,
			{
				expiresAt: entry.expiresAt,
				replicaDeadline,
				residencyId: entry.residencyId,
				recordNodeId: entry.nodeId ?? -1,
				additionalAuditRefs: entry.additionalAuditRefs,
				receivedIdentityRefs: entry.receivedIdentityRefs,
				copiedDeleteBoundary,
				unchangedValue: true,
				transaction,
			},
			'put'
		);
	}
	function withoutBlobRelease(entry: Entry): Entry {
		return entry.metadataFlags & HAS_BLOBS ? { ...entry, metadataFlags: entry.metadataFlags & ~HAS_BLOBS } : entry;
	}
	function retainedAuditBlobFiles(
		id: Id,
		entry: Entry,
		alreadyRetained?: Set<string>,
		transaction?: any,
		releaseBlobs?: ReturnType<typeof captureBlobReclamation>
	): Set<string> | null | undefined {
		if (!residencyPolicy || !audit || !(entry?.metadataFlags & REPLICA)) return;
		const candidates = collectRetainedFileIds(entry.value) ?? new Set<string>();
		for (const file of alreadyRetained ?? []) candidates.delete(file);
		if (!candidates.size) return;
		const retained = new Set<string>(alreadyRetained);
		function* scan() {
			const visited = new Set<string>();
			let { version, nodeId, additionalAuditRefs } = entry;
			while (version) {
				const head = yield* resolveAuditHeadSteps(id, version, nodeId, additionalAuditRefs);
				const identity = `${head.nodeId ?? 0}:${head.txnLogKey}`;
				if (visited.has(identity)) break;
				visited.add(identity);
				let record = 'entry' in head && head.entry;
				if (!record) {
					yield;
					record = auditStore.getSync(head.txnLogKey, tableId, id, head.nodeId, true);
				}
				if (!record) break;
				for (const file of collectRetainedFileIds(record.getValue(primaryStore)) ?? []) {
					if (candidates.delete(file)) retained.add(file);
				}
				if (!candidates.size || record.type === 'put' || record.type === 'delete') break;
				version = record.previousVersion;
				nodeId = record.previousNodeId;
				additionalAuditRefs = record.previousAdditionalAuditRefs;
			}
		}
		const steps = scan();
		let next = steps.next();
		const batch = () => {
			for (let reads = 0; reads < REPLICA_BLOB_AUDIT_READ_BUDGET && !next.done; reads++) next = steps.next();
		};
		batch();
		if (next.done) return retained;
		const releasesForCaller = !!releaseBlobs;
		releaseBlobs ??= captureBlobReclamation(entry.value);
		const finish = () => {
			void trackMaintenanceCommit(
				(async () => {
					do {
						await rest();
						if (maintenanceClosed || disposed) return;
						batch();
					} while (!next.done);
					for (const file of collectRetainedFileIds(primaryStore.getEntry(id)?.value) ?? []) retained.add(file);
					releaseBlobs(retained);
				})().catch((error) => logger.warn?.('Error releasing replica blobs', id, error))
			);
		};
		if (transaction) (transaction.replicaCommitNotifications ??= new Set()).add(finish);
		else finish();
		// null: this walk makes the caller's one release when it finishes
		return releasesForCaller ? null : new Set([...retained, ...candidates]);
	}

	function noteReplicaStored(): void {
		const state = replicaSweep();
		Atomics.add(state, 0, 1);
		if (Atomics.load(state, 1) === 0)
			void broadcast({ type: REPLICA_EVICTION_ARMED, storePath: primaryStore.path, tableId }, true);
	}
	function captureReplacedBlobs(replaced: Entry): (() => void) | undefined {
		if (!(replaced.metadataFlags & HAS_BLOBS)) return;
		const releaseBlobs = captureBlobReclamation(replaced.value);
		return () => {
			const live = primaryStore.getEntry(replaced.key);
			const retained = collectRetainedFileIds(live?.value) ?? new Set<string>();
			const auditRetained = retainedAuditBlobFiles(replaced.key, replaced, retained, undefined, releaseBlobs);
			if (auditRetained === null) return;
			for (const file of auditRetained ?? []) retained.add(file);
			releaseBlobs(retained);
		};
	}
	function sharedReplicaStats(): BigInt64Array {
		return (replicaStatsState ??= new BigInt64Array(
			primaryStore.getUserSharedBuffer(`replica-stats:${tableId}`, new ArrayBuffer(5 * BigInt64Array.BYTES_PER_ELEMENT))
		));
	}
	function replicaSweep(): Int32Array {
		return (replicaSweepState ??= new Int32Array(
			primaryStore.getUserSharedBuffer(`replica-sweep:${tableId}`, new ArrayBuffer(8))
		));
	}
	function ownsCleanup(): boolean {
		return ownsStoreMaintenance(primaryStore.path) || (ttlOwnedByThread && isDedicatedWorker());
	}
	// an already-armed thread may own the timer only now (the main thread under threads: 0 loads
	// tables before it is worker 0), so the flag and the timer are settled on every wake
	function armReplicaEviction() {
		replicaTableKnown = true;
		if (disposed || !replicaExpirationMs) return;
		replicaEvictionArmed = true;
		if (!ownsCleanup()) return;
		reclamationRegistered ||= onStorageReclamation(primaryStore.path, reclamationHandler, true);
		Atomics.store(replicaSweep(), 1, 1);
		scheduleCleanup(undefined, !expiryScanArmed());
	}
	function replicaPressureCutoff(now: number, priority: number): number {
		return (
			now +
			replicaExpirationMs -
			Math.max(replicaExpirationMs / priority, Math.min(replicaExpirationMs, replicaReclaimLimits.minAgeMs))
		);
	}
	function standDownReplicaSweep() {
		if (!replicaEvictionArmed) return;
		replicaSweepGeneration++;
		replicaEvictionArmed = false;
		nextReplicaReclaimKey = undefined;
		if (ownsCleanup()) Atomics.store(replicaSweep(), 1, 0);
		clearTimeout(cleanupTimer);
		cleanupTimer = undefined;
		lastCleanupInterval = undefined;
		if (cleanupForExpiry) scheduleCleanup();
		else settlePendingCleanup();
	}
	/**
	 * Rewrite an expired replica as the stub it was fetched over: indexed fields, created time and the
	 * residency, identity and record expiry it already carries. No audit entry, nothing replicates. The caller rechecks the version and deadline in this transaction.
	 * Release the body's blobs only after its replacement commits.
	 */
	function demoteReplica(entry: Entry, transaction: any): Promise<unknown> {
		const stub = residencyStub(entry.value, entry.key);
		const base = withoutBlobRelease(entry);
		const writeOptions = {
			expiresAt: entry.expiresAt,
			residencyId: entry.residencyId,
			residencySlot: entry.residencySlot,
			recordNodeId: entry.nodeId ?? -1,
			additionalAuditRefs: entry.additionalAuditRefs,
			transaction,
		};

		const releaseReplaced = captureReplacedBlobs(entry);
		const releaseBlobs = (stored: unknown) => {
			if (stored !== false) releaseReplaced?.();
			return stored;
		};
		updateIndices(entry.key, entry.value, stub, { transaction }, true, false);
		updateRecord(
			entry.key,
			stub,
			base,
			entry.version,
			INVALIDATED | (entry.metadataFlags & FULL_WRITE_HEAD),
			false,
			writeOptions,
			'invalidate',
			false,
			null
		);
		return commitRawTransaction(transaction as RocksTransaction).then(releaseBlobs);
	}
	function warnWriterKeptResident(residency: string[]) {
		if (writerResidencyWarned) return;
		writerResidencyWarned = true;
		logger.warn?.(
			`The residency function for table "${tableName}" excluded this node (${server.hostname}) for a write made here; this node keeps the full record and was added to its residency: ${residency.join(', ')}`
		);
	}
	function getResidencyId(ownerNodeNames) {
		if (ownerNodeNames) {
			const setKey = ownerNodeNames.join(',');
			// getSync (not get): a get() Promise on a RocksDB cache miss is always truthy, so this would
			// return the Promise as the residencyId and skip minting a new one, corrupting the mapping.
			let residencyId = (dbisDb as any).getSync([Symbol.for('residency_by_set'), setKey]);
			if (residencyId) return residencyId;
			// An id names one list for good (readers cache it), so it is claimed in one transaction: a
			// concurrent mint of the same set or the same candidate id conflicts and retries instead of
			// overwriting. (LMDB's sync transaction is exclusive and passes no handle.)
			const claimed = (dbisDb as any).transactionSync(
				(transaction: any) => {
					const db = transaction ?? dbisDb;
					const minted = db.getSync([Symbol.for('residency_by_set'), setKey]);
					if (minted) return minted;
					let candidate: number;
					do candidate = Math.floor(Math.random() * 0x7fff0000) + 0xffff;
					while (db.getSync([Symbol.for('residency_by_id'), candidate]) !== undefined);
					db.putSync([Symbol.for('residency_by_id'), candidate], ownerNodeNames);
					db.putSync([Symbol.for('residency_by_set'), setKey], candidate);
					return candidate;
				},
				isRocksDB ? { retryOnBusy: true } : undefined
			);
			if (claimed === undefined) throw new Error(`Unable to claim a residency id for ${setKey}`);
			return claimed;
		}
	}
	function preCommitBlobsForRecordBefore(
		write: any,
		record: any,
		before?: () => Promise<void> | void,
		saveInRecord?: boolean,
		trackPersistedBlobs?: boolean
	): any {
		const preCommit = startPreCommitBlobsForRecord(record, primaryStore.rootStore, saveInRecord, trackPersistedBlobs);
		if (preCommit) {
			// track the blobs on the write so abort/skip paths can clean up the files if the commit doesn't reference them
			write.savedBlobs = write.savedBlobs ? [...new Set([...write.savedBlobs, ...preCommit.blobs])] : preCommit.blobs;
			// if there are blobs that we have started saving, they need to be saved and completed before we commit, so we need to wait for
			// them to finish and we return a new callback for the before phase of the commit
			const callSources = before;
			return callSources
				? async (): Promise<any> => {
						// if we are calling the sources first and waiting for blobs, do those in order
						const result = callSources();
						if (result && (result as any).then) await result;
						await preCommit.complete();
					}
				: () => preCommit.complete();
		}
		return before as any;
	}
}

// a reused version names more than one stored value (RecordEncoder.ts VERSION_REUSED)
function reusedVersionChangedExpiry(entry: Entry, observedExpiresAt: number | null | undefined): boolean {
	return Boolean(entry.metadataFlags & VERSION_REUSED) && (entry.expiresAt ?? null) !== (observedExpiresAt ?? null);
}
function attributesAsObject(attribute_permissions, type) {
	const attrObject = attribute_permissions.attr_object || (attribute_permissions.attr_object = {});
	let attrsForType = attrObject[type];
	if (attrsForType) return attrsForType;
	attrsForType = attrObject[type] = Object.create(null);
	for (const permission of attribute_permissions) {
		attrsForType[permission.attribute_name] = permission[type];
	}
	return attrsForType;
}
function noop() {
	// prefetch callback
}
function returnTrue() {
	return true;
}

// Compiled from a schema @computed(from:) expression, so every thread, pool workers included, has it.
const schemaExpressionResolvers = new WeakSet<Function>();
const tableSubscribeMethods = new WeakSet<Function>();
/** Whether this is a table's own `subscribe`, rather than an application's override of it. */
export function isTableSubscribe(method: unknown): boolean {
	return typeof method === 'function' && tableSubscribeMethods.has(method);
}
/**
 * Recreate a computed "from" function from a stored expression string. This is used when a table
 * is loaded from metadata on a thread that hasn't loaded the GraphQL schema, so the computed
 * function needs to be reconstructed from the persisted expression.
 */
function createComputedFrom(computedFromExpression: string, attributesFallback?: any) {
	const script = new Script(
		attributesFallback
			? `function computed(attributes) { return function(record) { with(attributes) { with (record) { return ${computedFromExpression}; } } } } computed;`
			: `function computed() { return function(record) { with (record) { return ${computedFromExpression}; } } } computed;`
	);
	return script.runInThisContext()(attributesFallback);
}

const STRING_PATTERN_COMPARATORS = new Set(['contains', 'starts_with', 'ends_with']);
const ELEMENT_VALUE_COMPARATORS = new Set<string | undefined>([
	undefined,
	'equals',
	'ne',
	'lt',
	'le',
	'gt',
	'ge',
	'in',
	'between',
	'gele',
	'gelt',
	'gtlt',
	'gtle',
]);
function coerceConditionValue(value: any, comparator: string, attribute: Attribute) {
	const resolvedComparator = ALTERNATE_COMPARATOR_NAMES[comparator] || comparator;
	if (typeof value === 'string' && STRING_PATTERN_COMPARATORS.has(resolvedComparator)) return value;
	const compared =
		attribute.elements?.type && ELEMENT_VALUE_COMPARATORS.has(resolvedComparator) ? attribute.elements : attribute;
	if (!compared.type && !COERCIBLE_OPERATORS[comparator]) return value;
	if (Array.isArray(value)) return value.map((value) => coerceType(value, compared, attribute.name));
	return coerceType(value, compared, attribute.name);
}
const ENDS_WITH_TIMEZONE = /[+-][0-9]{2}:[0-9]{2}|[a-zA-Z]$/;
/**
 * Coerce a string to the type defined by the attribute
 * @param value
 * @param attribute
 * @returns
 */
export function coerceType(value: any, attribute: any, name?: string): any {
	const type = attribute?.type;
	//if a type is String is it safe to execute a .toString() on the value and return? Does not work for Array/Object so we would need to detect if is either of those first
	if (value === null) {
		return value;
	} else if (value === '' && type && type !== 'String' && type !== 'Any') {
		return null;
	}
	try {
		switch (type) {
			case 'Int':
			case 'Long':
				// allow $ prefix as special syntax for more compact numeric representations and then use parseInt to force being an integer (might consider Math.floor, which is a little faster, but rounds in a different way with negative numbers).
				if (value[0] === '$') return rejectNaN(parseInt(value.slice(1), 36));
				if (value === 'null') return null;
				// strict check to make sure it is really an integer (there is also a sensible conversion from dates)
				if (!/^-?[0-9]+$/.test(value) && !(value instanceof Date)) throw new SyntaxError();
				return rejectNaN(+value); // numeric conversion is stricter than parseInt
			case 'Float':
				return value === 'null' ? null : rejectNaN(+value); // numeric conversion is stricter than parseFloat
			case 'BigInt':
				return value === 'null' ? null : BigInt(value);
			case 'Boolean':
				return autoCastBooleanStrict(value);
			case 'Date':
				if (isNaN(value)) {
					if (value === 'null') return null;
					//if the value is not an integer (to handle epoch values) and does not end in a timezone we suffiz with 'Z' tom make sure the Date is GMT timezone
					if (!ENDS_WITH_TIMEZONE.test(value)) {
						value += 'Z';
					}
					const date = new Date(value);
					rejectNaN(date.getTime());
					return date;
				}
				return new Date(+value); // epoch ms number
			case undefined:
			case 'Any':
				return autoCast(value);
			default:
				return value;
		}
	} catch (error) {
		error.message = `Invalid value for attribute ${name ?? attribute?.name}: "${value}", expecting ${type}`;
		error.statusCode = 400;
		throw error;
	}
}
const BASE64_CHARACTERS = /^[A-Za-z0-9+/]*$/;
/**
 * The bytes of a JSON form of a Bytes value, or undefined if the value is not one. The forms are what export writes,
 * `{"$base64": "..."}`, and the two a Buffer or Uint8Array serialized to before that:
 * `{"type":"Buffer","data":[...]}` and `{"0": 65, "1": 66, ...}`. A string is not decoded here: it is the UTF-8 text of the bytes.
 */
function decodeBytesObject(value: any): Buffer | undefined {
	if (!value || typeof value !== 'object') return;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return;
	const keys = Object.keys(value);
	if (keys.length === 1 && keys[0] === '$base64') return decodeBase64(value.$base64);
	let numbers = value;
	let length = keys.length;
	if (length === 2 && value.type === 'Buffer' && Array.isArray(value.data)) {
		numbers = value.data;
		length = numbers.length;
	}
	// a sparse array is caught at its ends before it can size an allocation
	if (length > 0 && !(isOwnByte(numbers, 0) && isOwnByte(numbers, length - 1))) return;
	// n keys that are all 0..n-1; each value is read once, so the bytes are the ones that were checked
	const bytes = Buffer.allocUnsafe(length);
	for (let i = 0; i < length; i++) {
		if (!Object.prototype.propertyIsEnumerable.call(numbers, i)) return;
		const byte = numbers[i];
		if (!isByte(byte)) return;
		bytes[i] = byte;
	}
	return bytes;
}
function isOwnByte(numbers: any, index: number) {
	return Object.prototype.propertyIsEnumerable.call(numbers, index) && isByte(numbers[index]);
}
/**
 * The value of a CSV cell for a Bytes attribute: an exported cell (a JSON form of Bytes, or a JSON array of them for an
 * array of Bytes) is decoded, any other text stays text. A cell that is meant as a form but malformed throws, so the load
 * fails before it writes a row.
 */
export function decodeBytesCell(value: any, attribute: any): any {
	if (typeof value !== 'string') return value;
	const text = value.trim();
	const elementCell = attribute.type === 'array' && attribute.elements?.type === 'Bytes';
	if (elementCell ? !(text.startsWith('[') && text.endsWith(']')) : !(text.startsWith('{') && text.endsWith('}')))
		return value;
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return value;
	}
	const decodeForm = (form: any) => {
		if (form == null && attribute.elements?.nullable === false)
			throw new ClientError(`Property ${attribute.name} does not allow null elements`);
		if (form == null) return form;
		// as a Bytes write stores text, and out of reach of the file loader's JSON autocast
		if (typeof form === 'string') return Buffer.from(form);
		const decoded = decodeBytesObject(form);
		if (!decoded) throw new ClientError(`Invalid Bytes value ${stringify(form)} in attribute ${attribute.name}`);
		return decoded;
	};
	if (elementCell) return Array.isArray(parsed) ? parsed.map(decodeForm) : value;
	// an object that is none of the forms is ordinary text
	return isBytesForm(parsed) ? decodeForm(parsed) : value;
}
function isBytesForm(value: any) {
	return (
		Object.hasOwn(value, '$base64') ||
		(value.type === 'Buffer' && 'data' in value) ||
		Object.hasOwn(value, '0') ||
		Object.keys(value).length === 0
	);
}
// a scan rather than a regex over the groups, which overflows the stack on a multi-megabyte value
function decodeBase64(text: any): Buffer | undefined {
	if (typeof text !== 'string') return;
	const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
	if (padding ? text.length % 4 !== 0 : text.length % 4 === 1) return;
	if (!BASE64_CHARACTERS.test(padding ? text.slice(0, -padding) : text)) return;
	return Buffer.from(text, 'base64');
}
function isByte(value: any): boolean {
	return Number.isInteger(value) && value >= 0 && value <= 255;
}
// This is a simple function to throw on NaNs that can come out of parseInt, parseFloat, etc.
function rejectNaN(value: number) {
	if (isNaN(value)) throw new SyntaxError(); // will set the message in the catch block with more context
	return value;
}

function holdsNothingOfOrigin(nodeState: any): boolean {
	return (
		!nodeState ||
		(nodeState.originGeneration === undefined &&
			nodeState.lastGeneration === undefined &&
			nodeState.replacedGenerations === undefined &&
			nodeState.closedFloor === undefined &&
			nodeState.certifiedFrom === undefined &&
			nodeState.floorRevoked === undefined &&
			nodeState.partialHistory === undefined &&
			nodeState.hole === undefined)
	);
}

/** The seq row's state for `nodeId`, added to `nodeStates` when the row has none. */
function nodeStateIn(nodeStates: any[], nodeId: number): any {
	let nodeState = nodeStates.find((existingNode) => existingNode.id === nodeId);
	if (!nodeState) nodeStates.push((nodeState = { id: nodeId }));
	return nodeState;
}

function refuseReplay(subscription: any, tableName: string, refusal: Error): false {
	logger.debug?.(`Refused resuming a subscription to ${tableName}: ${refusal.message}`);
	try {
		subscription.close(refusal);
	} finally {
		// a listener that throws on the refusal must not leave the subscription open
		if (!subscription.closed) subscription.close();
	}
	return false;
}
function isDescendantId(ancestorId, descendantId): boolean {
	if (ancestorId == null) return true; // ancestor of all ids
	if (descendantId == null) return false;
	if (!Array.isArray(descendantId)) return ancestorId === descendantId || descendantId.startsWith?.(ancestorId);
	if (Array.isArray(ancestorId)) {
		let al = ancestorId.length;
		if (ancestorId[al - 1] === null) al--;
		if (descendantId.length >= al) {
			for (let i = 0; i < al; i++) {
				if (descendantId[i] !== ancestorId[i]) return false;
			}
			return true;
		}
		return false;
	} else if (descendantId[0] === ancestorId) return true;
}

// wait for an event turn (via a promise)
const rest = () => new Promise(setImmediate);

// The head is where the walk starts; queued, it would keep the fully-superseded early-out from firing.
function isBranchRef(ref: { version: number; nodeId?: number }, head: { txnLogKey: number; nodeId?: number }): boolean {
	return ref.version !== head.txnLogKey || (ref.nodeId ?? 0) !== (head.nodeId ?? 0);
}

function auditRefIndex(refs: Array<{ version?: number; nodeId?: number }>, version: number, nodeId: number): number {
	for (let index = 0; index < refs.length; index++) {
		if (refs[index].version === version && (refs[index].nodeId ?? 0) === nodeId) return index;
	}
	return -1;
}
// last, because the encoder never drops a record's last ref
function withAuditRef(
	refs: Array<{ version: number; nodeId: number }> | undefined,
	version: number,
	nodeId: number
): Array<{ version: number; nodeId: number }> {
	const result = refs ? refs.filter((ref) => ref.version !== version || (ref.nodeId ?? 0) !== nodeId) : [];
	result.push({ version, nodeId });
	return result;
}

const RELATED_READS_IN_FLIGHT = 16;
// for filtering
function exists(value) {
	return value != null;
}

function stringify(value) {
	try {
		return JSON.stringify(value);
	} catch {
		return value;
	}
}
function hasOtherProcesses(store) {
	const pid = process.pid;
	return store.env
		.readerList?.()
		.slice(1)
		.some((line) => {
			// if the pid from the reader list is different than ours, must be another process accessing the database
			return +line.match(/\d+/)?.[0] != pid;
		});
}
