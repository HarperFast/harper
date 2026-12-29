import { existsSync } from 'node:fs';
import { shardingNativeRoots, shardingBaselineState } from '../../resources/shardingCompleteness.ts';
import {
	shardingInitialFloor,
	noteShardingOriginStart,
	shardingOriginStarts,
	noteShardingResumeBound,
	noteShardingCopyBound,
	missingShardingOriginStart,
	canResumeShardingHistory,
} from './shardingBootstrap.ts';
import { databaseBaselineHoldReason } from '../../resources/databaseLiveGuard.ts';
import { SHARDING_BOOTSTRAP_OPERATION, receiveShardingBootstrap } from './shardingBootstrapRpc.ts';
import {
	shardingLayout,
	shardingSourceAgreement,
	shardingSourceCertificate,
	shardingCertificate,
	onShardingRecoveryChange,
	shardingRecoveryScopes,
	certifyShardingCopy,
	revokeShardingCertificate,
	agreedPeerShard,
	admitsShardedCopy,
	publishShardingCertificate,
	shardingCursorAdmission,
	recordShardingWait,
} from './shardingRecovery.ts';
import { HAS_RESIDENCY_SLOT, FULL_WRITE_HEAD } from '../../resources/RecordEncoder.ts';
import { writeKeyId } from '../../resources/DatabaseTransaction.ts';
import {
	readResidencyMap,
	installResidencyMap,
	residencyOwners,
	residencyIsLocal,
	getResidencyConfiguration,
	ResidencyPlacementError,
	ResidencyConfigurationError,
} from '../../resources/residencyMaps.ts';
import {
	sameResidencyPolicy,
	validateResidencyMap,
	type ResidencyMapSnapshot,
} from '../../resources/residencyPolicy.ts';
import {
	recordResidencyConfiguration,
	recordShardingRecoveryCapability,
	recordResidencyMapAgreement,
	recordResidencyPolicyAgreement,
	residencyConfigurationDigest,
	registerResidencySender,
} from './residencyTopology.ts';
import {
	ResidencyWireReferences,
	createWireAuditEntry,
	encodeResidencyWireRecord,
	resolveSlotReference,
	isResidencyRecord,
} from './residencyWire.ts';
import { peerSupportsResidencySlots } from './protocolCapabilities.ts';
import { onShardingConfigurationChange } from '../../config/shardingConfiguration.ts';
import type { Logger } from '../../utility/logging/logger.ts';
import { createHash, randomUUID, type Hash } from 'node:crypto';
import { toBufferKey } from 'ordered-binary';
import {
	getDatabases,
	databases,
	databaseResidencyBlockReason,
	table as ensureTable,
	onUpdatedTable,
	onRemovedDB,
	onTableDropRecorded,
	getTableDrops,
	recordTableDrop,
	isDeadGeneration,
	isDroppedPeerGeneration,
	catalogCreatedBefore,
	catalogCreatedTime,
	catalogExpiration,
	tableDropEpoch,
	stampTableCreatedTime,
	tableLifecycleTime,
	databaseStorageExists,
} from '../../resources/databases.ts';
import { TableGenerationDroppedError, DatabaseShardingHeldError } from '../../utility/errors/hdbError.ts';
import { validateDropMarkers, mergeDropMarkers, rowsAround, MAX_DROP_MARKERS_PER_FRAME } from './tableLifecycle.ts';
import type { TableDropMarker } from '../../resources/databases.ts';
import {
	createAuditEntry,
	Decoder,
	HAS_CURRENT_RESIDENCY_ID,
	HAS_EXPIRATION_EXTENDED_TYPE,
	HAS_PREVIOUS_RESIDENCY_ID,
	REMOTE_SEQUENCE_UPDATE,
	HAS_BLOBS,
	COPIED_RECORD,
	AuditRecord,
	readAuditEntry,
	ACTION_32_BIT,
	auditRetention,
	LOCAL_ONLY,
	isLockControlType,
	readOriginClosedFloor,
	getDatabaseGeneration,
	getAuditFloor,
	getLogPurgeBound,
	getLogPurgeBounds,
	getLogPurgeTrackedFrom,
	awaitOwnLogProof,
	ownLogProvenWhole,
	ownLogRevoked,
	readSnapshotJoin,
	type SnapshotJoin,
} from '../../resources/auditStore.ts';
import { isValidFloor, originFloorsDurable } from '../../resources/originClosedFloor.ts';
import {
	COPY_BOUND_KEY,
	type CopyBoundChange,
	copyPassLockKey,
	requesterHoldsOwnWrites,
	generationsNamedFor,
	originsHeldWhole,
	positionBefore,
	copyFenceAtLeast,
	fenceUnfencedCopies,
	readCopyBounds,
	readCopyFence,
	readOriginStateEpoch,
	writeCopyBounds,
} from '../../resources/subscriptionCheckpoint.ts';
import { RocksDatabase } from '@harperfast/rocksdb-js';
import {
	exportIdMapping,
	getIdOfRemoteNode,
	getNodeNameForId,
	invalidateNodeNames,
	remoteToLocalNodeId,
	getThisNodeId,
} from '../../resources/nodeIdMapping.ts';
import { whenNextTransaction } from '../../resources/transactionBroadcast.ts';
import { contextStorage } from '../../resources/transaction.ts';
import {
	replicationCertificateAuthorities,
	forEachReplicatedDatabase,
	enabledDatabases,
	urlToNodeName,
} from './replicator.ts';
import { redactOperationForLog } from './logRedaction.ts';
import { CopyCursorWatermark } from './copyCursorWatermark.ts';
import {
	CONFIRMATION_STATUS_POSITION,
	RECEIVED_VERSION_POSITION,
	RECEIVED_TIME_POSITION,
	SENDING_TIME_POSITION,
	LATENCY_POSITION,
	RECEIVING_STATUS_POSITION,
	BACK_PRESSURE_RATIO_POSITION,
	BLOB_FAILURE_COUNT_POSITION,
	LAST_BLOB_FAILURE_TIME_POSITION,
	CONNECTION_STATE_POSITION,
	CONNECTION_STATE_CONNECTED,
	LAST_LIVENESS_TIME_POSITION,
	LAST_ERROR_CODE_POSITION,
	LAST_ERROR_TIME_POSITION,
	FIRE_MECHANISMS,
	FIRE_COUNTER_BASE_POSITION,
	PEER_CERTIFIES_FLOORS_POSITION,
	LAST_SEND_LOG_BREAK_RECONNECT_TIME_POSITION,
	ACKED_CONFIRMATION_MARKER_POSITION,
	PEER_CONFIRMATION_MARKERS_POSITION,
	CONFIRMATION_MARKERS_SUPPORTED,
	CONFIRMATION_MARKERS_UNKNOWN,
	CONFIRMATION_MARKERS_UNSUPPORTED,
	CONNECTION_PATH_POSITION,
	PATH_PRIVATE,
	PATH_PUBLIC,
	PATH_PUBLIC_FALLBACK,
} from './sharedStatusSlots.ts';
import {
	localNetworks,
	privatePathKey,
	privatePaths,
	privateUrlOn,
	publicTlsIdentity,
	PRIVATE_DIAL_TIMEOUT_MS,
	PRIVATE_IDENTIFY_TIMEOUT_MS,
	type Dial,
	type PrivatePathWaiter,
} from './privatePaths.ts';
import {
	recordPeerLockCapability,
	recordPeerLockLevel,
	recordPeerHomesDigest,
	currentHomesDigest,
	recordLockBarrierApplied,
	registerHomesDigestAnnouncer,
} from './recordLockTransport.ts';
import { ANY_TABLE, markReclonedIfLockHistory, poison as poisonRecordLockPair } from './recordLockPoison.ts';
import { recoveryRangeFor, settleOwnOriginReport } from './ownOriginRecovery.ts';
import { decodeLockControlPayload } from '../../resources/recordLockCoordinator.ts';
import { CLUSTER_RECORD_LOCKS_ENABLED } from './recordLockConfig.ts';
import { requiresLegacyCopyVerification, verifyLegacyCopyBaseline } from './legacyCopy.ts';
import { getThisNodeName } from '../../server/nodeName.ts';
import { isDedicatedPoolWorker } from '../../server/threads/workerPools.ts';
import { broadcast, onMessageByType } from '../../server/threads/manageThreads.js';
import * as env from '../../utility/environment/environmentManager.js';
import { CONFIG_PARAMS, THREAD_TYPES } from '../../utility/hdbTerms.ts';
import { registerBlobSend, noteBlobSendProgress, endBlobSend, isDrainingBlobSends } from './blobSendDrain.ts';
import {
	PARK_WARN_MS,
	WARN_THROTTLE_MS,
	createThrottleState,
	decideThrottledWarn,
	type ThrottleState,
} from './blobSendWarnThrottle.ts';
import {
	ABSENT_PEER_CAPABILITIES,
	buildLocalCapabilities,
	createUnknownCommandState,
	noteUnknownCommand,
	peerSupportsConfirmationMarkers,
	peerSupportsOriginCursors,
	peerSupportsOwnOriginRecovery,
	peerSupportsBlobResend,
	peerSupportsLogAnswer,
	peerSupportsOriginFloors,
	peerCertifiesCheckpointFloors,
	peerSupportsRecordLocks,
	peerSupportsResidencyNotResident,
	peerSupportsResidencyStubCopy,
	peerSupportsTableLifecycle,
	resolvePeerCapabilities,
	samePeerCapabilities,
	subscriptionSetupCapabilityFrom,
	type ResolvedPeerCapabilities,
} from './protocolCapabilities.ts';
import {
	HAS_STRUCTURE_UPDATE,
	isMissingStructureError,
	lastMetadata,
	lastValueEncoding,
	METADATA,
	storedFieldsOnly,
} from '../../resources/RecordEncoder.ts';
import { INVALIDATED, REPLICA, fullWriteHeadKey } from '../../resources/Table.ts';
import { server } from '../../server/Server.ts';
import { decode, encode, Packr } from 'msgpackr';
import { createStructon } from 'structon';
import { WebSocket } from 'ws';
import { threadId, workerData } from 'node:worker_threads';
import harperLogger from '../../utility/logging/harper_logger.js';
const { forComponent, errorToString } = harperLogger;
import { disconnectedFromNode, connectedToNode, ensureNode } from './subscriptionManager.ts';
import { materializeOperationResponse, withRequestId } from './materializeOperationResponse.ts';
import { deferSubscribeUntilSessionForTest, subscribeDeferralAllowedForTest } from './subscribeDeferralForTest.ts';
import {
	copyStartHoldDatabaseForTest,
	holdCopyStartForTest,
	holdsCopyStartFromPeerForTest,
} from './copyStartHoldForTest.ts';
import { EventEmitter } from 'events';
import { createTLSSelector } from '../../security/keys.js';
import * as tls from 'node:tls';
import {
	getHDBNodeTable,
	getNodeURL,
	getReplicationSharedStatus,
	getExcludedTablesForRouteEntries,
	getConfigRouteReplicates,
	iterateRoutes,
	routeEntriesIncludePeer,
	resolveNodeForSendAuth,
	isGenuineNodeDeletion,
	probeNodeRow,
	SEND_AUTH_UNCHANGED,
	confirmationDemand,
	DEMAND_MARKER,
	DEMAND_WAITERS,
} from './knownNodes.ts';
import * as process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { isIP, type Socket } from 'node:net';
import { describeBuiltInAnalytics, recordAction } from '../../resources/analytics/write.ts';
import {
	createBlob,
	createBlobFromStoredBody,
	decodeBlobsWithWrites,
	decodeFromDatabase,
	decodeWithBlobCallback,
	collectRetainedFileIds,
	deleteBlob,
	saveBlob,
	getFileId,
	getFilePathForBlob,
	findBlobsInObject,
	blobFileMissingOrIncompleteAsync,
	openStoredBlobBody,
	repairBlobFile,
	holdBlobFile,
	registerBlobReceiveInFlight,
	unregisterBlobReceiveInFlight,
	BLOB_UNAVAILABLE_STATUS,
} from '../../resources/blob.ts';
import { PassThrough, Readable, Transform, pipeline } from 'node:stream';
import { createInflate } from 'node:zlib';
import { FrameWriter } from './frameWriter.ts';
import { isExplicitDatabaseSubscription, tableReplicates } from './replicatedDatabases.ts';
import {
	cloneAttemptSource,
	cloneHoldsNewDatabases,
	cloneMayProveJoinedDatabases,
	liveCloneAttempt,
	reportCloneCopyFailure as postCloneCopyFailure,
} from '../cloneNode/cloneAttempt.ts';
import { createBackoff, type Backoff, type BackoffOptions } from './backoff.ts';
import { redactUrlCredentials } from '../../utility/urlCredentials.ts';
import {
	CopyStallTracker,
	COPY_STALL_HOLD_MIN_MS,
	STUCK_COPY_OWNER_REFUSED,
	STUCK_COPY_ORIGIN_REFUSED,
	STUCK_COPY_HELD,
	OWNED_SLOTS_COPY_REFUSAL,
	copyStartKey,
	describeStuckCopy,
	type StuckCopyTransition,
} from './copyStall.ts';
import { ownUnnamedOriginId, unnamedOriginName } from './unnamedOrigins.ts';

// ws exposes no public accessor for the underlying socket, but replication's keep-alive and
// blob-send backpressure both need it, so the private field is declared here rather than at each read.
type ReplicationWebSocket = WebSocket & {
	_socket: Socket | null;
	dial?: Dial;
	peerIdentified?: boolean;
	attemptSession?: Promise<any>;
	privateFailureNoted?: boolean;
};

const logger = forComponent('replication').conditional as Logger;
let lmdbGetLastVersion: typeof import('lmdb').getLastVersion;

// msgpackr v2 removed the built-in `randomAccessStructure` option; that random-access
// struct support now lives in the `structon` package (the same wrapper core's
// RecordEncoder uses). Replication decoders must be structon-wrapped so they install
// the `_readStruct` hook and can decode typed-struct records — without it, struct
// marker bytes (0x20–0x3f) decode as plain integers and the decode aborts with
// "Data read, but end of buffer not reached".
const StructonPackr = createStructon(Packr);

// these are the codes we use for the different commands
const SUBSCRIPTION_REQUEST = 129;
const NODE_NAME = 140;
const NODE_NAME_TO_ID_MAP = 141;
const DISCONNECT = 142;
const RESIDENCY_LIST = 130;
const TABLE_FIXED_STRUCTURE = 132;
const GET_RECORD = 133; // request a specific record
const GET_RECORD_RESPONSE = 134; // request a specific record
export const OPERATION_REQUEST = 136;
const OPERATION_RESPONSE = 137;
const SEQUENCE_ID_UPDATE = 143;
const COMMITTED_UPDATE = 144;
const DB_SCHEMA = 145;
const BLOB_CHUNK = 146;
const SUBSCRIPTION_UPDATE = 147;
const COPY_START = 148; // leader -> follower: a bulk table copy is starting; carries copyStartTime + copy-order version
const COPY_COMPLETE = 149; // leader -> follower: the bulk table copy finished; follower clears its resume cursor
// A dedicated message, not a `NODE_NAME` resend (harper-pro#825, RECORD_LOCK_HOMES_DESIGN.md §6):
// reusing NODE_NAME's handler for a live update would also re-run its other handshake side effects
// (e.g. sendSubscriptionRequestUpdate). Sent at initial handshake alongside NODE_NAME, and standalone
// whenever this node's own active home-map digest for the database changes (on activate).
const RECORD_LOCK_HOMES_DIGEST = 150;
// sender -> receiver: the receiver's own-origin recovery range has been sent in full (harper-pro#1364)
const OWN_ORIGIN_SENT = 151;
const OWN_ORIGIN_RETRY_MS = 5_000;
const OWN_ORIGIN_RETRY_MAX_MS = 300_000;
// Sender → receiver after a send pass that began once `[1]` was taken (knownNodes.ts `confirmationDemand`); the
// receiver answers CONFIRMATION_MARKER_ACK once every frame sent before it has committed. Only to a peer
// advertising `confirmationMarkers`.
const CONFIRMATION_MARKER = 152;
const CONFIRMATION_MARKER_ACK = 153;
// sender -> receiver: a snapshot-born node answers a request with no position for it from its own log, which is
// its whole history; carries the replay start and this database's generation. Sent only to a `noCursor` request.
const LOG_ANSWER = 154;
// sender -> receiver: the copy anchored on the sender's own log of this generation holds every row it has of its own,
// proven by a clean scan of the tail; `false` withdraws the mark from the route
const ROUTE_WHOLE = 155;
// Identifies the table ordering the leader copies in (see orderTablesForCopy). The resume skip-loop
// trusts that every table before the cursor's currentTable was already copied — only true if the
// resume runs under the SAME order that built the cursor. Bump this whenever orderTablesForCopy
// changes so a leader resuming a cursor stamped with a different (or absent) version recopies from
// scratch instead of silently skipping tables the old order had not yet reached (#421).
const COPY_ORDER_VERSION = 1;
// `[OWNED_COPY_PENDING, sourceNodeId]` in __dbis__: an owned sharding copy from that source started and is
// not yet certified, so the next subscription to it copies again.
const OWNED_COPY_PENDING = Symbol.for('shardingOwnedCopyPending');
export {
	CONFIRMATION_STATUS_POSITION,
	RECEIVED_VERSION_POSITION,
	RECEIVED_TIME_POSITION,
	SENDING_TIME_POSITION,
	LATENCY_POSITION,
	RECEIVING_STATUS_POSITION,
	BACK_PRESSURE_RATIO_POSITION,
	BLOB_FAILURE_COUNT_POSITION,
	LAST_BLOB_FAILURE_TIME_POSITION,
	CONNECTION_STATE_POSITION,
	LAST_LIVENESS_TIME_POSITION,
	LAST_ERROR_CODE_POSITION,
	LAST_ERROR_TIME_POSITION,
	FIRE_MECHANISMS,
	FIRE_COUNTER_BASE_POSITION,
};
// Per-connection blob save failures before we log one escalation line (above the per-blob errors). A
// handful of failures on one connection indicates a persistently failing link, not a one-off blip.
const SUSTAINED_BLOB_FAILURE_THRESHOLD = 5;
export const RECEIVING_STATUS_WAITING = 0;
export const RECEIVING_STATUS_RECEIVING = 1;
// SENDING_TIME_POSITION while a bulk copy is sending records; a real sending time is an audit key, never 1.
export const SENDING_TIME_COPYING = 1;
export const CONNECTION_STATE_DOWN = 0;
export { CONNECTION_STATE_CONNECTED } from './sharedStatusSlots.ts';
// LAST_ERROR_CODE for a disconnect this node INFERRED rather than observed on the wire: the worker thread
// that owned the (db, peer) subscription is gone, so no close frame or socket error ever reported a code.
// Deliberately outside the 16-bit WebSocket close-code space so it can never collide with a real one, and
// so an operator reading `lastConnectionError` can tell "the owning worker died" from "the peer closed us".
export const WORKER_EXIT_ERROR_CODE = 100_001;
// The owning worker is alive but its event loop has not turned over for WORKER_SILENCE_THRESHOLD_MS
// (replicationWorkers.ts), so the main thread rebinds its subscriptions as if it had exited (harper#4923).
export const WORKER_STALLED_ERROR_CODE = 100_002;
// LIVENESS_STALE_MS is defined below, after PING_TIMEOUT, so it can be derived from the configured
// keepalive window rather than a fixed default.
export type ConnectionTruth = {
	connected: boolean;
	state: number;
	lastLiveness: number;
	errorCode?: number;
	errorTime?: number;
};
// Pure derivation of connection truth from a status buffer, separated from the buffer fetch so it can be
// unit-tested without a live auditStore. `connected` requires the CONNECTED state AND fresh liveness, so a
// worker that died/wedged without writing DOWN reads as not-connected once its liveness goes stale.
export function deriveConnectionTruth(status: Float64Array, now: number = Date.now()): ConnectionTruth {
	const state = status[CONNECTION_STATE_POSITION];
	const lastLiveness = status[LAST_LIVENESS_TIME_POSITION];
	const connected = state === CONNECTION_STATE_CONNECTED && lastLiveness > 0 && now - lastLiveness < LIVENESS_STALE_MS;
	return {
		connected,
		state,
		lastLiveness,
		errorCode: status[LAST_ERROR_CODE_POSITION] || undefined,
		errorTime: status[LAST_ERROR_TIME_POSITION] || undefined,
	};
}
// Read the authoritative connection truth for an outbound (db, peer) subscription from shared memory.
export function readConnectionTruth(
	auditStore: any,
	databaseName: string,
	nodeName: string,
	now: number = Date.now()
): ConnectionTruth | undefined {
	if (!auditStore || !databaseName || !nodeName) return;
	return deriveConnectionTruth(getReplicationSharedStatus(auditStore, databaseName, nodeName), now);
}
// W1 (harper-pro#431): the connection-truth slots (CONNECTION_STATE / LAST_LIVENESS / LAST_ERROR)
// describe the OUTBOUND SUBSCRIPTION for a (db, peer) and are read by the main-thread reconcile as the
// source of truth for that entry. The shared buffer is keyed ONLY by (db, peer), so an inbound server
// connection or a cache-miss retrieval connection to the same peer resolves the same buffer — and would
// otherwise stamp these slots for a link the truth is not about, masking a dead subscription (the
// reconcile up-corrects it to connected) or spuriously downing a healthy one. Only the connection that
// owns the subscription may write them, checked inline below as `connection?.nodeSubscriptions !==
// undefined`: it's the reliable marker, set by subscribe() and never set on a retrieval connection (it only
// connect()s) or an inbound connection (no options.connection at all). It is cleared in exactly one place —
// releaseSharedStatusOnUnsubscribe, when the peer leaves the cluster — which is how a departing session is
// stopped from writing to a buffer a re-added membership will resolve.
// Checked at write time, not via the open-time `isSubscriptionConnection` snapshot, so it holds
// regardless of subscribe()/open ordering.
// W1 T1 (harper-pro#431): one-line truth snapshot appended to every watchdog / reconcile-net fire log,
// so the watchdog-demotion soak can grep fires and see what the authoritative connection truth said at
// that moment. A fire while truth reads connected with fresh liveness is an invariant-violation
// candidate (the watchdog saw something truth did not); a fire while truth already reads down means the
// truth-driven recovery path had — or should have — taken over. Pure formatter so it is unit-testable
// and never throws into a recovery path.
export function formatTruthSnapshot(truth: ConnectionTruth | undefined, now: number = Date.now()): string {
	if (!truth) return 'truth=unavailable';
	const liveness = truth.lastLiveness > 0 ? `${Math.round((now - truth.lastLiveness) / 1000)}s ago` : 'never';
	const closeCode = truth.errorCode ? `, lastCloseCode: ${truth.errorCode}` : '';
	return `truth={connected: ${truth.connected}, state: ${truth.state}, liveness: ${liveness}${closeCode}}`;
}
// Mark an outbound subscription DOWN because its owning worker is gone (harper-pro#431) rather than
// because a close was observed — otherwise the buffer keeps the dead worker's CONNECTED stamp until liveness
// passes LIVENESS_STALE_MS (>= 120s). `lastLiveness` is left in place as the record of when the dead link was
// last proven alive; deriveConnectionTruth reads DOWN as not-connected regardless of its freshness.
//
// The CALLER owns the ownership guard. Refusing to overwrite a state that is not CONNECTED keeps this
// idempotent across both writers and stops it rewriting a real close code with the inferred one.
export function stampWorkerExitDown(
	status: Float64Array | undefined,
	now: number = Date.now(),
	code: number = WORKER_EXIT_ERROR_CODE
): boolean {
	if (!status || status[CONNECTION_STATE_POSITION] !== CONNECTION_STATE_CONNECTED) return false;
	status[CONNECTION_STATE_POSITION] = CONNECTION_STATE_DOWN;
	status[LAST_ERROR_CODE_POSITION] = code;
	status[LAST_ERROR_TIME_POSITION] = now;
	return true;
}
// CONNECTION_STATE_DOWN is 0, the same value an untouched buffer holds, so state alone cannot say
// whether an owner ever wrote here — only the error time can. No reconnect path clears the error slots,
// so a close code can outlive its session by hours; its age is what says whether it is this one's.
export function describeRefusedWorkerExitStamp(status: Float64Array | undefined, now: number = Date.now()): string {
	if (!status) return 'status=unavailable';
	const age = (time: number) => (time > 0 ? `${Math.round((now - time) / 1000)}s ago` : 'never');
	return (
		`state=${status[CONNECTION_STATE_POSITION]} liveness=${age(status[LAST_LIVENESS_TIME_POSITION])} ` +
		`closeCode=${status[LAST_ERROR_CODE_POSITION] || 'none'} ${age(status[LAST_ERROR_TIME_POSITION])}`
	);
}
// Fire classification (harper-pro#431). Every watchdog / recovery-net fire records whether the
// shared-memory connection truth ALSO judged the link down at that moment:
// - `redundant`     — truth already read down, so the truth-driven path had (or should have had) it too.
// - `load-bearing`  — truth read up, so this mechanism is the only layer that saw the problem.
// - `unknown`       — the fire came from a connection that does not own the (db, peer) subscription truth
//                     (an inbound server socket or a cache-miss retrieval connection), or truth could not
//                     be read at all. Counted in NEITHER bucket: the buffer describes a different link, so
//                     scoring the fire against it would bias the evidence.
// This is measurement only. No net is demoted, no threshold moves, and no fire predicate consults it — the
// demotion decision (the byte-silence receive watchdog is the candidate) is a later, data-driven one.
export type FireClassification = 'redundant' | 'load-bearing' | 'unknown';
export type FireMechanism = (typeof FIRE_MECHANISMS)[number];
// These counters are the one read-modify-write on this buffer, safe only under the single-writer-per-slot-
// pair invariant stated in DESIGN.md. unitTests/replication/fireCounters.test.mjs pins its disjointness half.
export function fireCounterPositions(mechanism: string): { redundant: number; loadBearing: number } | undefined {
	const index = (FIRE_MECHANISMS as readonly string[]).indexOf(mechanism);
	if (index < 0) return;
	return { redundant: FIRE_COUNTER_BASE_POSITION + index * 2, loadBearing: FIRE_COUNTER_BASE_POSITION + index * 2 + 1 };
}
// `isOwner` must be the same `nodeSubscriptions !== undefined` marker the truth WRITES are gated on, or a
// fire from an inbound/retrieval socket is scored against truth describing a different link.
// A buffer that has never reported liveness OR an error says nothing about the link: `deriveConnectionTruth`
// reads all-zero as not-connected because that is the safe default for the reconcile, but scoring a fire
// against it as `redundant` would claim a detection that never happened, inflating the bucket the demotion
// decision reads. A watchdog can fire on a link whose transport connected but never handshook.
export function classifyFire(truth: ConnectionTruth | undefined, isOwner: boolean): FireClassification {
	if (!isOwner || !truth) return 'unknown';
	if (truth.lastLiveness <= 0 && !truth.errorTime) return 'unknown';
	return truth.connected ? 'load-bearing' : 'redundant';
}
// Increment this mechanism's counter for the classification and return both current values, or undefined
// when nothing was recorded: an unrecognized mechanism, no buffer, a buffer too short to hold the pair (a
// defensive guard, since an out-of-range Float64Array write is a silent no-op that would otherwise report
// fabricated counts), or an `unknown` classification. Unknown returns nothing rather than the current
// totals: those totals belong to the OWNING link, and printing them beside an unknown fire invites reading
// another link's history as this fire's.
export function recordFire(
	status: Float64Array | undefined,
	mechanism: string,
	classification: FireClassification
): { redundant: number; loadBearing: number } | undefined {
	const positions = fireCounterPositions(mechanism);
	if (!positions || !status || status.length <= positions.loadBearing) return;
	if (classification === 'redundant') status[positions.redundant] += 1;
	else if (classification === 'load-bearing') status[positions.loadBearing] += 1;
	else return;
	return { redundant: status[positions.redundant], loadBearing: status[positions.loadBearing] };
}
// The structured suffix appended to every fire log line, alongside formatTruthSnapshot's.
export function formatFireClassification(
	mechanism: string,
	classification: FireClassification,
	counts?: { redundant: number; loadBearing: number }
): string {
	const running = counts ? `, redundant: ${counts.redundant}, loadBearing: ${counts.loadBearing}` : '';
	return `fire={mechanism: ${mechanism}, class: ${classification}${running}}`;
}
// Mechanisms that have never fired are omitted, so a healthy link reports nothing rather than eight zeroed
// pairs.
export function readFireCounters(
	status: Float64Array | undefined
): Record<string, { redundant: number; loadBearing: number }> | undefined {
	if (!status) return;
	let counters: Record<string, { redundant: number; loadBearing: number }> | undefined;
	for (const mechanism of FIRE_MECHANISMS) {
		const positions = fireCounterPositions(mechanism);
		if (!positions || status.length <= positions.loadBearing) continue;
		const redundant = status[positions.redundant];
		const loadBearing = status[positions.loadBearing];
		if (!redundant && !loadBearing) continue;
		(counters ??= {})[mechanism] = { redundant, loadBearing };
	}
	return counters;
}

/**
 * Read a millisecond timeout from config, falling back to `defaultMs` for anything that isn't a positive
 * number. An operator-supplied non-numeric value would otherwise reach a timer as `NaN`, and a `NaN`
 * timeout fails SILENTLY in both directions: `setTimeout` coerces it to ~0 (the bound fires immediately)
 * while every `elapsed >= threshold` watchdog comparison against it is false (the watchdog never fires at
 * all). Same defensive shape as COPY_CHECKPOINT_MAX_INTERVAL_MS's floor below.
 *
 * Exported for unit coverage (unitTests/replication/resolveDatabaseStores.test.mjs).
 */
export function positiveMsOr(value: unknown, defaultMs: number): number {
	const ms = Number(value);
	return ms > 0 ? ms : defaultMs;
}

/**
 * Read a non-negative integer setting, falling back to `defaultValue` for anything else (unset, empty,
 * non-numeric, negative, Infinity); fractions floor. Unlike `positiveMsOr`, an explicit 0 is kept: for
 * the blob-gap escalation bounds it is the documented disable, and `Infinity` must not pass as a bound
 * that silently never trips.
 */
export function nonNegativeIntegerOr(value: unknown, defaultValue: number): number {
	if (typeof value !== 'number' && typeof value !== 'string') return defaultValue;
	if (typeof value === 'string' && value.trim() === '') return defaultValue;
	const n = Number(value);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : defaultValue;
}

/**
 * Coerce the configured inbound-queue budget. Nothing non-numeric may reach the gate: a NaN disables
 * neither ceiling but fails every comparison, so every frame would pause AND every settle resume —
 * `ws.pause()`/`ws.resume()`, four watchdog handoffs and a blob-stream walk per frame, silently, on
 * the receive hot path. An explicit 0 is the documented disable; anything else is floored at one
 * socket read chunk, below which the budget cannot hold even a single frame.
 */
export function receiveQueueBudget(value: unknown, defaultBytes = 33554432): number {
	if (value == null || value === '') return defaultBytes;
	const bytes = Number(value);
	if (!Number.isFinite(bytes) || bytes < 0) return defaultBytes;
	if (bytes === 0) return 0;
	return Math.max(SOCKET_READ_CHUNK_BYTES, Math.floor(bytes));
}

const MAX_PAYLOAD = env.get('replication_maxPayload') ?? 100_000_000;
// Flush a bulk-copy batch once it approaches the payload cap, so a run of large rows can't assemble a
// single oversized frame (harper-pro#711) that would throw and wedge the copy with no operator escape
// (existing rows can't be split). Leaves headroom for the in-progress record; a single row above this
// still relies on raising replication_maxPayload.
const COPY_FLUSH_BYTES = Math.floor(MAX_PAYLOAD * 0.9);

/**
 * Claims a copy-tail alias for one record (replication/DESIGN.md note 8), or returns undefined when it cannot be used.
 * The stored file is held before it is probed, so a reclaim queued in between cannot remove it. A borrow (a log
 * frame's record of the alias's own row) hands that hold to its frame; any other record (including a GET_RECORD
 * read, whose decode hands nothing to a frame) copies, and releases the hold once its read of the file has taken its
 * own.
 */
export function claimCopyTailAlias(
	alias: { blob: any; table: string; keyId: unknown },
	tableName: string | undefined,
	id: any,
	logKey: number | undefined,
	holdFile: (blob: any) => (() => void) | null,
	storedFilePresent: (blob: any) => boolean,
	incomingType?: string
): { release: () => void; borrow: boolean } | undefined {
	// a borrow returns the stored descriptor, so an update that changes the type has to copy
	const borrow =
		logKey !== undefined &&
		alias.table === tableName &&
		alias.keyId === writeKeyId(id) &&
		alias.blob.type === incomingType;
	const release = holdFile(alias.blob);
	if (release === null) return undefined;
	let present = false;
	try {
		present = storedFilePresent(alias.blob);
	} finally {
		if (!present) release();
	}
	if (!present) return undefined;
	return { release, borrow };
}

/** Where each row's last write starts in a log frame. A frame holds one transaction, whose writes share a version. */
function lastWriteStarts(body: Uint8Array, decoder: any): Map<string, number> {
	const resume = decoder.position;
	const starts = new Map<string, number>();
	decoder.position = 8;
	while (decoder.position < body.byteLength) {
		const length = decoder.readInt();
		const start = decoder.position;
		if (!(length > 0) || (length === 9 && decoder.getUint8(start) === REMOTE_SEQUENCE_UPDATE)) break;
		const entry = readAuditEntry(body, start, start + length);
		// a publication leaves the row's value
		if (entry.type !== 'message') starts.set(rowWriteKey(entry.nodeId, entry.tableId, entry.recordId), start);
		decoder.position = start + length;
	}
	decoder.position = resume;
	return starts;
}

const rowWriteKey = (nodeId: number, tableId: number, id: any): string =>
	`${nodeId}\0${tableId}\0${String(writeKeyId(id))}`;

export function releaseBorrowHolds(holds: (() => void)[] | undefined): void {
	if (holds) for (const release of holds) release();
}

/**
 * Sends a frame's end_txn, whose onCommit or onFailure releases the borrow holds and queued copy rows it carries. A
 * refused send runs neither, so they are released here. Returns whether the event was taken.
 */
export function sendFrameEndTxn(
	subscription: any,
	endTxnEvent: any,
	borrowHolds: (() => void)[] | undefined,
	queuedCopyRows: any[] | undefined,
	releaseQueuedCopyRows: (queued: any[]) => void
): boolean {
	if (subscription.send(endTxnEvent) !== false) return true;
	if (queuedCopyRows) releaseQueuedCopyRows(queuedCopyRows);
	releaseBorrowHolds(borrowHolds);
	return false;
}

/**
 * Retires every copy-tail tie target that points at a file whose save failed: its aliases, and the queued copy rows
 * still awaiting their commit, so no later re-delivery is skipped and aliased to a file that will never hold its
 * bytes. A committed row's re-delivery then repairs it in place; a row still queued heals only through the reconnect
 * the failed save holds, since core drops a re-delivery that ties behind it. A save still pending keeps its tie.
 * Returns whether an alias was retired: its re-delivery was discarded, so only a reconnect sends the bytes again.
 */
export function retireFailedCopyTieTargets(
	failedFileId: string,
	aliases: Map<string, { blob: any }>,
	queuedRows: Map<string, Map<unknown, { blob: any }>>,
	fileIdOf: (blob: any) => string
): boolean {
	let aliasRetired = false;
	for (const [key, alias] of aliases)
		if (fileIdOf(alias.blob) === failedFileId) aliasRetired = aliases.delete(key) || aliasRetired;
	for (const [table, rows] of queuedRows) {
		for (const [key, queued] of rows) if (queued.blob && fileIdOf(queued.blob) === failedFileId) rows.delete(key);
		if (rows.size === 0) queuedRows.delete(table);
	}
	return aliasRetired;
}

/**
 * Drops an incoming transfer no record will consume. With no stream yet, a tombstone drops its chunks until the final
 * one; `onlyActive` is for a transfer whose chunks may already have finished, where a tombstone has no final chunk to
 * retire it and would drop a later send of the same file key.
 */
export function discardIncomingTransfer(
	streamKey: any,
	blobsInFlight: Map<any, any>,
	skippedBlobIds: Map<any, number>,
	unregister: (fileId: any) => void,
	onlyActive = false
): void {
	const stream = blobsInFlight.get(streamKey);
	if (stream?.connectedToBlob) return;
	if (!stream) {
		if (!onlyActive) skippedBlobIds.set(streamKey, Date.now());
		return;
	}
	if (stream.writableEnded) {
		blobsInFlight.delete(streamKey);
		unregister(stream.fileId);
		return;
	}
	skippedBlobIds.set(streamKey, Date.now());
	stream.destroy?.();
}

/**
 * Drops a chunk of a discarded transfer. A record can still claim the transfer before it ends and would save only the
 * chunks that follow, so a partial drop leaves a destroyed stream that fails that save.
 */
export function dropDiscardedChunk(
	streamKey: any,
	fileId: string,
	finished: boolean,
	blobsInFlight: Map<any, any>,
	skippedBlobIds: Map<any, number>,
	register: (fileId: any) => void,
	unregister: (fileId: any) => void
): void {
	if (finished) {
		skippedBlobIds.delete(streamKey);
		if (blobsInFlight.delete(streamKey)) unregister(fileId);
		return;
	}
	skippedBlobIds.set(streamKey, Date.now());
	if (blobsInFlight.has(streamKey)) return;
	const stream: any = createBlobReceiveStream();
	stream.fileId = fileId;
	stream.lastChunk = Date.now();
	stream.destroy(new Error(`Part of blob ${fileId} was discarded before a record claimed it`));
	blobsInFlight.set(streamKey, stream);
	register(fileId);
}

/**
 * Whether a failed blob save at `logKey` lies at or below the next request's resume start, so no reconnect re-sends
 * it. A probe that throws is in doubt, and a doubtful key counts as unreplayable.
 */
export function blobSaveBelowResume(
	resumeStart: () => number | undefined,
	logKey: number,
	log?: { warn?: (...args: any[]) => void }
): boolean {
	let start: number | undefined;
	try {
		start = resumeStart();
	} catch (error) {
		log?.warn?.('Could not read the resume start for a failed blob save; treating it as unreplayable', error);
		return true;
	}
	return start !== undefined && logKey <= start;
}

// Pure oversized-frame predicate, extracted so it is unit-testable (the frameWriter/copyFlushPacer
// pattern, harper-pro#440). A frame at exactly the cap is allowed; only a strictly larger one is rejected.
export function exceedsMaxPayload(messageSize: number, maxPayload: number = MAX_PAYLOAD): boolean {
	return messageSize > maxPayload;
}
// Throttle the oversized-send error: it closes and reconnects the leg, so it would otherwise re-log on
// every reconnect cycle. Module-level so the throttle survives across the per-cycle connection instances.
const oversizedSendWarnThrottle = createThrottleState();
// When receiving a replication message, we apply per-record backpressure to keep a single
// large batch from synchronously decoding thousands of records and ballooning the worker
// heap past its limit. If the local replicator queue grows beyond this threshold we pause
// the WS connection and wait for it to drain before continuing the decode loop.
const RECEIVE_EVENT_HIGH_WATER_MARK = env.get('replication_receiveEventHighWaterMark') ?? 100;
// Times a frame whose transaction failed is replayed (by reconnecting from the durable cursor) before the
// receiver moves past it, so a failure that recurs on every delivery cannot stall a peer's replication forever.
const FAILED_FRAME_REPLAYS = env.get('replication_failedFrameReplays') ?? 5;
const failedFrameAttempts = new Map<string, { position: number; attempts: number }>();
// `<peer>/<database>` routes that skipped a frame or a blob the source could not send: a later marker would cover
// the skipped write, so this process acknowledges none on any later connection of that route
const markersWithheldRoutes = new Set<string>();
/** Attempts are counted per peer and database across reconnects; a later position's commit clears them. */
export function holdFailedFrame(
	attemptsByPeer: Map<string, { position: number; attempts: number }>,
	peerKey: string,
	position: number,
	maxReplays: number,
	error?: unknown,
	requiresCompleteHistory = false
): boolean {
	// Placement can recover without changing the frame; skipping it would permanently lose a valid write.
	if (requiresCompleteHistory || error instanceof ResidencyPlacementError || error instanceof DatabaseShardingHeldError)
		return true;
	const prior = attemptsByPeer.get(peerKey);
	const attempts = prior && prior.position === position ? prior.attempts + 1 : 1;
	attemptsByPeer.set(peerKey, { position, attempts });
	return attempts <= maxReplays;
}
// Even when the consumer keeps up (queue below the high-water mark), a single large inbound message
// would otherwise decode thousands of records in one synchronous turn — pegging the worker, blocking
// replication ping responses, and tripping core's "JavaScript execution has taken too long" monitor
// (MAX_EVENT_DELAY_TIME = 3 s). Yield the event loop at least this often (ms) while decoding so the
// worker stays responsive during a bulk copy/clone.
const RECEIVE_YIELD_INTERVAL = env.get('replication_receiveYieldInterval') ?? 100;

// One pending turn is shared across senders so the yield cost does not multiply with peer count.
const SEND_YIELD_INTERVAL = workerData?.name === THREAD_TYPES.REPLICATION ? 2 : 0.5;
let lastSendYieldTime = 0;
let pendingSendYield: Promise<void> | undefined;

export function yieldSendLoop(): Promise<void> | undefined {
	if (pendingSendYield) return pendingSendYield;
	if (performance.now() - lastSendYieldTime >= SEND_YIELD_INTERVAL) {
		return (pendingSendYield = new Promise<void>((resolve) => {
			setImmediate(() => {
				lastSendYieldTime = performance.now();
				pendingSendYield = undefined;
				resolve();
			});
		}));
	}
}

// A queued frame is usually a subarray of the socket read chunk it arrived in, so it pins the whole
// chunk, not its own length. Both the frame ceiling and the honest retention bound are stated in these
// units rather than in frame lengths.
const SOCKET_READ_CHUNK_BYTES = 65536;
// Ceiling (bytes) on inbound frames accepted but not yet processed: `ws.on('message')` chains each
// frame onto `messageProcessing`, whose links retain the frame bodies, so a receive loop slower than
// the peer grows that chain at the inbound line rate (harper-pro#659). RECEIVE_EVENT_HIGH_WATER_MARK
// bounds a later stage — decoded records awaiting apply — and cannot bound this one. 0 disables.
// The bound is PER CONNECTION: this budget plus the one frame that crosses it, and that frame is
// itself bounded only by the accepting side's `maxPayload` (replicator.ts), not by this. A worker
// holding many (peer, database) links admits that much per link.
const RECEIVE_QUEUE_HIGH_WATER_MARK = receiveQueueBudget(env.get(CONFIG_PARAMS.REPLICATION_RECEIVEQUEUEHIGHWATERMARK));
// During a bulk clone copy the leader flushes a checkpoint transaction every this many records so the
// follower commits incrementally and persists a resume cursor. On reconnect the copy resumes from that
// cursor instead of restarting from zero. Larger = less overhead but coarser resume granularity.
const COPY_CHECKPOINT_RECORDS = env.get('replication_copyCheckpointRecords') ?? 1000;
// How long the receive path waits for this database's local subscription queue to be registered before
// giving up on the connection. Inbound records can only be delivered to the resolved queue, and the
// registration normally lands within milliseconds of the connection (harper-pro#622), so this bound only
// covers the pathological case: a database we subscribed to that never gets registered locally at all
// (e.g. a non-`data` database the peer streams but whose schema we drop because it does not exist here).
// Waiting unbounded there would silently wedge the serialized message chain with no watchdog to catch it
// — the receive watchdog keeps being reset by the very frames we are not processing — so we close instead
// and let reconnect backoff retry, which costs one log line per attempt rather than one per message.
const SUBSCRIPTION_RESOLVE_TIMEOUT = positiveMsOr(env.get('replication_subscriptionResolveTimeout'), 60000);
// Bounded cross-reconnect escalation for a source blob that keeps answering 503 (harper-pro#432): once one
// delivery has held the resume cursor for this many reconnect cycles, or this long since its first hold,
// the receiver skips it like a permanent source failure (see createBlobGapEscalationBudget). 0 disables
// that bound; both 0 restores the unbounded pre-#432 hold.
const BLOB_GAP_ESCALATION_CYCLES = nonNegativeIntegerOr(env.get(CONFIG_PARAMS.REPLICATION_BLOBGAPESCALATIONCYCLES), 10);
const BLOB_GAP_ESCALATION_MS = nonNegativeIntegerOr(env.get(CONFIG_PARAMS.REPLICATION_BLOBGAPESCALATIONMS), 1_800_000);
const BLOB_GAP_ESCALATION_ENABLED = BLOB_GAP_ESCALATION_CYCLES > 0 || BLOB_GAP_ESCALATION_MS > 0;
// Distinct held deliveries one connection's budget tracks; beyond it, holds without an exhausted entry to
// displace stay untracked (held) until one exhausts.
export const BLOB_GAP_BUDGET_MAX_TRACKED = 10_000;
const SEND_SUBSCRIPTION_RESOLVE_TIMEOUT = positiveMsOr(
	process.env.HARPER_TEST_SEND_SUBSCRIPTION_RESOLVE_TIMEOUT_MS,
	SUBSCRIPTION_RESOLVE_TIMEOUT
);

// Wall-clock ceiling on the gap between socket flushes / event-loop yields during a bulk copy.
// Reading a large cold table out of RocksDB dominates copy cost (decompress + decode), so a purely
// count-based checkpoint can let a single batch run longer than the receive watchdog window with no
// non-ping bytes on the wire: the sender's own idle-ping check then self-terminates and the follower's
// receive watchdog also fires, churning the connection ~once a window for hours. Flushing + yielding at
// least this often keeps real bytes moving and the ping timer alive. Stays comfortably under
// RECEIVE_SILENCE_THRESHOLD_MS (the watchdog timeout). Floored at 1ms: a non-positive misconfig would
// make the pacer fire on every record (a setImmediate yield per row), throttling the copy to a crawl —
// the very pathology this bounds — so clamp rather than trust the operator-supplied value.
const COPY_CHECKPOINT_MAX_INTERVAL_MS = Math.max(env.get('replication_copyCheckpointMaxIntervalMs') ?? 5000, 1);

// Leading-duplicate fast-skip (PR B, stacks on the #368 clamp work). On resume the leader re-streams
// from the follower's resume cursor, so the first records of a resumed stream are records this follower
// already applied. Each such record otherwise flows into core Table.ts's apply loop and triggers the
// per-record CRDT resequencing walk (`auditStore.get` scans) only to be dropped as a duplicate. When this
// is enabled, the receive path recognizes a *provably-already-applied* leading duplicate and skips
// dispatching it, avoiding the audit-walk cost during catch-up. This is a pure optimization: it only ever
// suppresses dispatch of a record the apply loop would itself have dropped as an identity tie. Disable
// (set false) to fall back to dispatching everything to the apply loop. See LeadingDuplicateSkip below.
const LEADING_DUP_SKIP_ENABLED = env.get(CONFIG_PARAMS.REPLICATION_LEADINGDUPLICATESKIP) ?? true;
// Distinctive log substring tests grep for to confirm the fast-skip path engaged. Keep stable.
export const LEADING_DUP_SKIP_LOG = 'leading-duplicate fast-skip';
// Process-wide counter of records suppressed by the fast-skip, for in-process tests/observability.
export let leadingDuplicateSkipCount = 0;

/**
 * Decide whether an incremental replication start must be upgraded to a bounded base copy because a prune
 * may have removed an entry the peer has not received. Audit-log retention is time-based, so a peer behind
 * the purge cannot be caught up incrementally: serving it replay would silently skip the purged entries
 * (data loss) or replay an unbounded history (the heap-unbounded path that OOMs, harper#1114). Returning
 * true routes the peer through the base-copy path (startTime = 0). See harper-pro#277.
 *
 * Used only when the store has no trusted purge bound (`replayStartUnderPurge` decides otherwise,
 * harper-pro#1229): the floor is then the oldest retained entry, the nominal cutoff or the recorded audit
 * floor, whichever is highest — an empty log alone cannot tell "never written" from "fully purged".
 *
 * @param requestedStartTime peer's requested incremental start (epoch ms); 0 already means base copy
 * @param oldestRetainedTime timestamp of the oldest retained audit entry, or undefined if none retained
 * @param retentionCutoffTime Date.now() - auditRetention, the nominal time-based purge floor
 * @param auditFloor the database's recorded audit floor (Infinity when unknown)
 */
export function shouldForceBaseCopyForRetention(
	requestedStartTime: number,
	oldestRetainedTime: number | undefined,
	retentionCutoffTime: number,
	auditFloor?: number
): boolean {
	// 0 means a base copy was already requested; guard against non-positive/NaN starts too.
	if (!(requestedStartTime > 0)) return false;
	const floor = auditFloor !== undefined && Number.isFinite(auditFloor) ? auditFloor : 0;
	return requestedStartTime < Math.max(oldestRetainedTime ?? 0, retentionCutoffTime, floor);
}

/**
 * The logs a subscription's replay reads, named as core's purge bounds name them: the subscribed log, or
 * every log the aggregate range does not exclude. LMDB has one log, and the bound ignores the names.
 */
export function purgeBoundLogNames(
	auditStore: any,
	logName: string | undefined,
	excludedNodes: string[] | undefined
): string[] | undefined {
	if (logName !== undefined) return [logName];
	if (typeof auditStore?.loadLogs !== 'function') return undefined;
	const names: string[] = [];
	for (const log of auditStore.loadLogs()) {
		if (log?.name && !excludedNodes?.includes(log.name)) names.push(log.name);
	}
	return names;
}

/**
 * The first log the replay reads whose bound is above where the follower holds it, or undefined. A relayed
 * origin with a resume floor is compared from its cursor, the floor plus `ORIGIN_CURSOR_OVERLAP_MS`: the
 * follower holds that origin's entries up to it, and the overlap below exists for commits that land out of key
 * order, so comparing the floor would force a copy whenever the origin's last key sits inside it, as an idle
 * origin's does. Every other log is compared from the merged start.
 */
export function replayStartUnderPurge(
	logNames: string[],
	start: number,
	originFloors: Map<string, number> | undefined,
	boundOf: (logName: string) => number | undefined
): { log: string; start: number; bound: number | undefined } | undefined {
	for (const log of logNames) {
		const bound = boundOf(log);
		const floor = originFloors?.get(log);
		const logStart = floor === undefined ? start : floor + ORIGIN_CURSOR_OVERLAP_MS;
		if (bound === undefined || logStart < bound) return { log, start: logStart, bound };
	}
	return undefined;
}

/**
 * Did the follower certify its floor-only start under another copy of this database (a restore or replacement)?
 * Then its position names nothing here, and the purge bounds, which describe this copy's own prunes, cannot vouch
 * for it.
 */
export function floorFromAnotherGeneration(auditStore: any, floorGeneration: unknown): boolean {
	return typeof floorGeneration === 'string' && getDatabaseGeneration(auditStore)?.id !== floorGeneration;
}

/**
 * Compared from the follower's start for this node: a listed proxied origin's start is that origin's key, which can
 * predate this node with nothing missing, so it reaches only the merged start and is never compared here.
 */
export function predatesPurgeTracking(
	subscriptions: { name: string; startTime?: number }[],
	thisNodeName: string,
	mergedStart: number,
	trackedFrom: number
): boolean {
	return (subscriptions.find(({ name }) => name === thisNodeName)?.startTime ?? mergedStart) < trackedFrom;
}

/** Whether a single-log store's retained log still holds everything after a start that predates prune tracking. */
export function retainedLogCoversStart(
	start: number,
	oldestRetainedTime: number | undefined,
	retentionCutoff: number,
	trackedFrom: number | undefined,
	logNames: string[],
	boundOf: (logName: string) => number | undefined,
	singleLog: boolean
): boolean {
	if (!singleLog || !(start > 0) || trackedFrom === undefined || !(start < trackedFrom)) return false;
	if (oldestRetainedTime === undefined || oldestRetainedTime > start || start < retentionCutoff) return false;
	for (const log of logNames) {
		const bound = boundOf(log);
		if (bound === undefined || bound > trackedFrom) return false;
	}
	return true;
}

/**
 * Why a node still owes a base copy to a requester that holds no position for it; undefined when the node joined
 * its cluster from a snapshot in this process, so its own log from the join floor is its whole history, and
 * every other origin it holds reaches the requester directly (`excluded`) or by replay from the requester's own
 * cursor for it (`originCursors`, which a removed origin has). The caller then resumes from below the floor.
 */
export function logAnswerRefusal(state: {
	thisNodeName: string;
	requesterName: string | undefined;
	/** The requester's database is the one whose writes this node recorded, or this node holds none of them. */
	requesterHistoryIntact: boolean;
	joined: SnapshotJoin | undefined;
	ownLogWhole: boolean;
	/** An inbound copy records the origins it carried, so no record of this node's id means none of its rows came by copy. */
	recordsCopyBounds: boolean;
	ownRowsCopiedIn: boolean;
	heldOrigins: Iterable<string>;
	excluded: readonly string[] | undefined;
	/** Where the requester's own cursor for each origin starts the replay. */
	originCursors: { get(name: string): number | undefined } | undefined;
	/** Origins the requester holds whole, each with the floor it holds it through and the generation it holds. */
	wholeOrigins: Readonly<Record<string, readonly [number, string]>> | undefined;
	/** Every generation of an origin this node's route rows name. */
	generationsHeld: (name: string) => ReadonlySet<string>;
	/** The highest version of an origin's rows a copy wrote here, which this node's log does not hold. */
	copiedThrough: (name: string) => number | undefined;
	plainRequest: boolean;
	peerRecordsPosition: boolean;
	peerAppliesLogAnswer: boolean;
}): string | undefined {
	if (!state.plainRequest) return "the request asks for more than this node's own log";
	if (state.joined?.node !== state.thisNodeName || !isValidFloor(state.joined.floor))
		return 'this node did not join from a snapshot';
	if (!state.ownLogWhole) return 'its log is not proven to hold every write it made';
	if (!state.recordsCopyBounds || state.ownRowsCopiedIn) return 'rows of its own may have arrived by copy';
	if (!state.peerRecordsPosition) return 'the requester cannot record a position without a copy';
	if (!state.peerAppliesLogAnswer) return 'the requester does not apply a log answer';
	if (!state.excluded) return 'the request excludes no origin';
	for (const name of state.heldOrigins) {
		if (name === 'local' || name === state.thisNodeName) continue;
		// a requester always excludes itself, so its own writes are left out only when it still holds them
		if (name === state.requesterName) {
			if (state.requesterHistoryIntact) continue;
			return 'the requester may have lost writes of its own that this node holds';
		}
		if (state.excluded.includes(name)) continue;
		const start = state.originCursors?.get(name);
		if (start === undefined) return `the requester has no other route to ${name}`;
		const claim = state.wholeOrigins && Object.hasOwn(state.wholeOrigins, name) ? state.wholeOrigins[name] : undefined;
		const through = claim?.[0];
		if (!isValidFloor(through)) return `the requester does not hold the whole history of ${name}`;
		// rows of another incarnation under the same name are no part of what the requester holds whole
		const held = state.generationsHeld(name);
		if (held.size === 0) return `this node cannot name the generation of ${name} it holds`;
		if (held.size > 1) return `this node holds rows of more than one generation of ${name}`;
		if (!held.has(claim![1])) return `the requester holds the whole history of another generation of ${name}`;
		// the start is exclusive and the floor's own key can be a transaction still open at the origin
		if (start >= through) return `the requester's cursor for ${name} is not below the history it holds whole`;
		// a replay sends no row a copy wrote, and the requester may lack the transaction at its own floor
		const copied = state.copiedThrough(name);
		if (copied !== undefined && copied >= through)
			return `this node holds rows of ${name} by copy that the requester's whole history does not reach`;
	}
	return undefined;
}

interface CopyPassHold {
	pass: string;
	lockKey: unknown[];
	rootStore: any;
	/** Frames of the pass sent to the apply loop that have neither committed nor been aborted. */
	inFlight: number;
	ended: boolean;
	released: boolean;
}

const COPY_PASS_UNLOCK_RETRIES = 6;

function releaseIdleCopyPassHold(hold: CopyPassHold, attempt = 0): void {
	if (!hold.ended || hold.inFlight > 0 || hold.released) return;
	try {
		hold.rootStore.unlock(hold.lockKey);
		hold.released = true;
	} catch (error) {
		// closing the database released its locks
		if (hold.rootStore.isOpen?.() === false) return void logger.debug?.('A base copy pass lock closed with its store');
		// nothing settles an ended pass again, so only a retry can still release it
		if (attempt < COPY_PASS_UNLOCK_RETRIES) {
			logger.debug?.('Could not release a base copy pass lock; retrying', error);
			setTimeout(releaseIdleCopyPassHold, 1000 << attempt, hold, attempt + 1).unref();
		} else
			logger.warn?.(
				'Could not release a base copy pass lock; snapshots of this database for joining nodes are refused until it is released or this node restarts',
				error
			);
	}
}

/** Releases a frame's share of `hold` once, whichever of the frame's exits reports first. */
function copyPassFrameSettler(hold: CopyPassHold): () => void {
	let settled = false;
	return () => {
		if (settled) return;
		settled = true;
		hold.inFlight--;
		releaseIdleCopyPassHold(hold);
	};
}

/** An unreadable copy bound proves nothing whole, so the request claims no origin. */
function wholeOriginsOrNone(auditStore: any, dbisDB: any): Record<string, [number, string]> {
	if (!auditStore || !dbisDB) return {};
	try {
		return originsHeldWhole(auditStore, dbisDB);
	} catch {
		return {};
	}
}

function parseWholeOrigins(value: unknown): Record<string, [number, string]> | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
	const whole: Record<string, [number, string]> = {};
	for (const [name, claim] of Object.entries(value))
		if (Array.isArray(claim) && isValidFloor(claim[0]) && typeof claim[1] === 'string')
			whole[name] = [claim[0], claim[1]];
	return whole;
}

/**
 * A receiver that owns sharding slots this node cannot copy (`restricted`) refuses every base copy, so a start this
 * node cannot vouch for replays what is retained there instead (harper-pro#1278).
 */
export function retentionResumeDecision(
	forceForTest: boolean,
	otherGeneration: boolean,
	retentionGap: boolean,
	restricted: boolean,
	retainedForLegacyCopy = false
): 'copy' | 'replay' | 'replay-unvouched' | 'replay-retained' {
	if (forceForTest) return 'copy';
	if (!retentionGap && !otherGeneration) return 'replay';
	if (retainedForLegacyCopy && !otherGeneration) return 'replay-retained';
	return restricted ? 'replay-unvouched' : 'copy';
}

export function receiverRefusesCopies(
	entries: { name?: string; refusesCopies?: unknown }[],
	thisNodeName: string,
	inferred: boolean
): boolean {
	const declared = entries.find((entry) => entry?.name === thisNodeName)?.refusesCopies;
	return typeof declared === 'boolean' ? declared : inferred;
}

const purgedThrough = (bound: number | undefined) => (bound === undefined ? 'unknown' : new Date(bound).toISOString());

const unvouchedReplayWarned = new Map<string, string>();
export function shouldWarnUnvouchedReplay(database: string, peer: string, reason: string): boolean {
	const key = database + '\0' + peer;
	if (unvouchedReplayWarned.get(key) === reason) return false;
	unvouchedReplayWarned.set(key, reason);
	return true;
}

// Integration tests force the retention copy for the named databases to exercise what a receiver does with
// a copy it cannot accept (harper-pro#1231), until HARPER_TEST_FORCE_RETENTION_COPY_UNTIL (epoch ms) when set.
const FORCE_RETENTION_COPY_DATABASES_FOR_TEST = process.env.HARPER_TEST_FORCE_RETENTION_COPY_DATABASES?.split(',');
const FORCE_RETENTION_COPY_UNTIL_FOR_TEST = Number(process.env.HARPER_TEST_FORCE_RETENTION_COPY_UNTIL) || Infinity;
function forceRetentionCopyForTest(databaseName: string): boolean {
	return (
		FORCE_RETENTION_COPY_DATABASES_FOR_TEST?.includes(databaseName) === true &&
		Date.now() < FORCE_RETENTION_COPY_UNTIL_FOR_TEST
	);
}

// A peer naming more new origins than this on one connection is not sending orphan v4-era ids.
const MAX_MINTED_ORIGINS_PER_CONNECTION = 64;
// A peer that misses one repair fetch is skipped for the rest of the pass, so this bounds only a pathological backlog.
const MAX_DRAIN_ONLY_REQUESTS = 1024;
// How many deadlines a record request may wait in total while this node's own receive queue holds frames.
const REPAIR_FETCH_BACKLOG_GRACE = 5;
// Integration tests stand in for a build without orphan-origin naming on either side (harper-pro#1235).
const SKIP_ORIGIN_NAMING_FOR_TEST = process.env.HARPER_TEST_SKIP_ORPHAN_ORIGIN_NAMING === '1';
// Integration tests make one copy row fail on every attempt, to exercise the same-position bound.
const COPY_APPLY_FAILURE_KEY_FOR_TEST = process.env.HARPER_TEST_COPY_APPLY_FAILURE_KEY;

/**
 * The stored id map as this node sends it. A name derived for one of this node's own unnamed origins belongs to
 * that origin's id while no node holds the id, whatever id an earlier version stored it under when a peer
 * relayed it back (harper-pro#1246); once a node holds the id, the stored entry is that name's identity.
 */
function sentIdMapping(auditStore: any, thisNodeName: string): Record<string, number> {
	const stored = exportIdMapping(auditStore);
	const nodeIds = idsOfNodes(stored, thisNodeName);
	let mapping = stored;
	for (const name in stored) {
		const ownId = ownUnnamedOriginId(name, thisNodeName);
		if (ownId === undefined || nodeIds.has(ownId) || stored[name] === ownId) continue;
		if (mapping === stored) mapping = { ...stored };
		mapping[name] = ownId;
	}
	return mapping;
}

/**
 * Names this node sends with another id than its transaction log of that name holds: the log of a stored derived
 * name still holds the entries applied under the id an earlier version stored it under, so that log takes no
 * start from the follower's cursor for the name.
 */
export function namesSentUnderAnotherId(auditStore: any): Set<string> | undefined {
	const stored = exportIdMapping(auditStore);
	const sent = sentIdMapping(auditStore, getThisNodeName());
	let names: Set<string> | undefined;
	for (const name in sent) if (sent[name] !== stored[name]) (names ??= new Set()).add(name);
	return names;
}

function idsOfNodes(nameToId: Record<string, number>, thisNodeName: string): Set<number> {
	const ids = new Set<number>();
	for (const name in nameToId) if (ownUnnamedOriginId(name, thisNodeName) === undefined) ids.add(nameToId[name]);
	return ids;
}

/**
 * The id map a sender sends: every named origin, plus a name for each sent origin id this node has none for
 * (v4-era data, a node whose mapping is gone), so the receiver can translate every row (harper-pro#1235).
 * The name is derived, not stored here, so this node's own reading of the id does not change; a peer that
 * relays it back is mapped home by `translateIdMap`.
 */
export function exportIdMappingWithUnnamed(auditStore: any, sentNodeIds: Iterable<number>): Record<string, number> {
	if (SKIP_ORIGIN_NAMING_FOR_TEST) return exportIdMapping(auditStore);
	const thisNodeName = getThisNodeName();
	const nameToId = sentIdMapping(auditStore, thisNodeName);
	let named: Set<number> | undefined;
	let exported = nameToId;
	for (const id of sentNodeIds) {
		if (!(Number.isSafeInteger(id) && id > 0)) continue;
		named ??= new Set(Object.values(nameToId));
		if (named.has(id)) continue;
		if (exported === nameToId) exported = { ...nameToId };
		exported[unnamedOriginName(thisNodeName, id)] = id;
	}
	return exported;
}

/**
 * A peer's id map translated to local ids. A name this node derived for one of its own unnamed origins comes
 * back to that id rather than becoming a second identity for the same writes, unless the id has been given
 * to a node since.
 */
export function translateIdMap(remoteMapping: Record<string, number>, auditStore: any): Map<number, number> {
	const thisNodeName = getThisNodeName();
	let named: Record<string, number> | undefined;
	let own: Array<[string, number]> | undefined;
	for (const name in remoteMapping) {
		if (ownUnnamedOriginId(name, thisNodeName) === undefined) continue;
		named ??= { ...remoteMapping };
		delete named[name];
		(own ??= []).push([name, remoteMapping[name]]);
	}
	const translated = remoteToLocalNodeId(named ?? remoteMapping, auditStore);
	if (!own) return translated;
	// after the mint above, so a peer it just named cannot share the id
	const nodeIds = idsOfNodes(exportIdMapping(auditStore), thisNodeName);
	for (const [name, remoteId] of own) {
		const ownId = ownUnnamedOriginId(name, thisNodeName);
		translated.set(remoteId, nodeIds.has(ownId) ? getIdOfRemoteNode(name, auditStore) : ownId);
	}
	return translated;
}

export function hostnameFromNodeUrl(url: unknown): string | undefined {
	if (typeof url !== 'string') return undefined;
	try {
		return new URL(url).hostname;
	} catch {
		return undefined;
	}
}

// WS close reasons are capped at 123 UTF-8 bytes (RFC 6455) or ws.close() throws. A raw byte cut can
// split a character; decoding the split tail as U+FFFD can then re-encode past 123 again, so shrink
// until what decoding produced actually re-encodes within the limit.
export function truncateCloseReason(reason: unknown): string | undefined {
	if (typeof reason !== 'string') return undefined;
	const buffer = Buffer.from(reason, 'utf8');
	let end = buffer.byteLength;
	if (end <= 123) return reason;
	end = 123;
	let truncated = buffer.subarray(0, end).toString('utf8');
	while (Buffer.byteLength(truncated, 'utf8') > 123) truncated = buffer.subarray(0, --end).toString('utf8');
	return truncated;
}

/**
 * Is this indexed attribute's value owned by a resolver (`@computed`/`@relationship`)? Resolver
 * output is never replicated (HarperFast/harper#2359): a residency partial carries stored indexed
 * fields only, and a non-resident peer that lacks the stored inputs simply does not index the
 * resolved attribute. The core durable projection enforces the same rule on the receiving side.
 */
export function isResolverOwnedIndexedName(table: any, name: string): boolean {
	return table.primaryStore?.encoder?.resolvedAttributeNames?.has(name) === true;
}

// per table, rebuilt when its schema version moves: the stub projection runs once per write per non-resident peer
const storedIndexNames = new WeakMap<any, { schemaVersion: any; names: string[] }>();
function storedIndexNamesOf(table: any): string[] {
	const cached = storedIndexNames.get(table);
	if (cached && cached.schemaVersion === table.schemaVersion) return cached.names;
	const names: string[] = [];
	for (const name in table.indices) if (!isResolverOwnedIndexedName(table, name)) names.push(name);
	storedIndexNames.set(table, { schemaVersion: table.schemaVersion, names });
	return names;
}
function hasStoredIndexes(table: any): boolean {
	return storedIndexNamesOf(table).length > 0;
}
function residencyStubOf(table: any, record: any): Record<string, any> | null {
	const names = storedIndexNamesOf(table);
	if (names.length === 0) return null;
	const stub: Record<string, any> = {};
	for (const name of names) stub[name] = record[name];
	return stub;
}

export function getResidencyProjectionRecord(auditRecord: any, primaryStore: any, txnLogKey = auditRecord.txnLogKey) {
	// The third argument reconstructs the record AT the audit timestamp, so a partial (patch) entry
	// yields the merged record rather than an undefined body. That reconstruction reads the current
	// entry with no null guard in core, and this runs inside the synchronous send loop: a record
	// deleted/expired before a lagging peer reaches this entry would otherwise throw, close the
	// subscription BEFORE startTime advances, and replay the same entry on reconnect — a permanent
	// stall. No current entry -> undefined, which the caller's existing no-record break handles.
	if (!primaryStore.getEntry(auditRecord.recordId)) return undefined;
	// reconstruct at the entry's log position, the domain the audit chain is walked in; the synthetic
	// copy-walk record has no log key and carries a full record anyway
	return auditRecord.getValue(primaryStore, true, txnLogKey);
}

/**
 * Encodes a full-copy row's value with resolver-owned names projected out: the copied row is a
 * materialized record whose response toJSON the encoder would otherwise consult, and this path does
 * not pass through recordUpdater's projection. Exported so the wiring itself is unit-testable.
 */
export function encodeCopyRecordValue(primaryStore: any, value: any, onBlob: (blob: Blob) => void) {
	decodeWithBlobCallback(() => primaryStore.encoder.encode(storedFieldsOnly(primaryStore.encoder, value)), onBlob);
	return lastValueEncoding!;
}

/**
 * Should a base copy withhold the records the requesting peer itself originated? Only while this node is
 * being cloned FROM that peer — see the base-copy section of replication/DESIGN.md for the legacy-v4
 * wedge this avoids, why the filter is per record, and what it knowingly does not cover. Every input is
 * matched conservatively: an unrecognized peer, or no clone in flight, copies in full.
 */
export function shouldWithholdPeerOwnRecords({
	cloneSource,
	peerNames,
	peerIsOurLeader,
}: {
	cloneSource: string | undefined;
	peerNames: (string | undefined)[];
	peerIsOurLeader: boolean;
}): boolean {
	return !!cloneSource && peerIsOurLeader && peerNames.includes(cloneSource);
}

export const tableUpdateListeners = new Map();
// This a map of the database name to the subscription object, for the subscriptions from our tables to the replication module
// when we receive messages from other nodes, we then forward them on to as a notification on these subscriptions
export const databaseSubscriptions = new Map();
const DEBUG_MODE = true;
// when we skip messages (usually because we aren't the originating node), we still need to occassionally send a sequence update
// so that catchup occurs more quickly
const SKIPPED_MESSAGE_SEQUENCE_UPDATE_DELAY = 300;
// The amount time to await after a commit before sending out a committed update (and aggregating all updates).
// We want it be fairly quick so we can let the sending node know that we have received and committed the update.
// (but still allow for batching so we aren't sending out a message for every update under load)
const COMMITTED_UPDATE_DELAY = 2;
const PING_INTERVAL = env.get(CONFIG_PARAMS.REPLICATION_PINGINTERVAL) ?? 30000;
// Time (ms) without any socket activity before a connection is treated as dead.
export const PING_TIMEOUT = env.get(CONFIG_PARAMS.REPLICATION_PINGTIMEOUT) ?? PING_INTERVAL * 2;
// During an initial base copy of a large table the *sender* can be stuck in writableNeedDrain
// backpressure for a long stretch, so no socket bytes reach the receiver for well over PING_TIMEOUT
// (default 60s) even though the copy is healthy and will resume. Timing the receiver out on that gap
// reconnects → resumes the same checkpoint → stalls again, starving the copy (harper-pro#460). So while
// inCopyMode the byte-level idle watchdog uses this higher copy-phase threshold instead of PING_TIMEOUT;
// the copy-progress watchdog (#453) still catches a genuinely frozen copy on its own clock.
const COPY_TIMEOUT = env.get(CONFIG_PARAMS.REPLICATION_COPYTIMEOUT) ?? 300000;
// Zero-progress bound on the base-copy FINALIZATION window (COPY_COMPLETE → copy actually finished); see
// createCopyFinalizeWatchdog for why that window has no other guard. Deliberately shares
// `replication.copyTimeout` rather than adding a knob: both answer "how long may a copy sit still before
// we stop believing in it", and the final copy-cursor flush of a large base copy is the slowest step
// either has to tolerate. The env override exists only so the regression test does not have to wait it out.
const TEST_COPY_FINALIZE_TIMEOUT_MS = Number(process.env.HARPER_TEST_COPY_FINALIZE_TIMEOUT_MS);
const COPY_FINALIZE_TIMEOUT = positiveMsOr(TEST_COPY_FINALIZE_TIMEOUT_MS, COPY_TIMEOUT);
// Consecutive copy-durability-flush timeouts per database. A fixed bound cannot tell a flush that will
// never settle from one that is merely slower than we guessed, and rejecting the slow one pins the node in
// a permanent copy-retry loop it can never escape. Each timeout therefore doubles the next attempt's bound
// (capped) so a legitimately slow flush outgrows the bound within a retry or two, while one that never
// settles keeps failing loudly instead of blocking the apply loop forever.
const copyFlushTimeoutsByDatabase = new Map<string, number>();
const COPY_FLUSH_BOUND_MAX_DOUBLINGS = 3;
// Native flushes we have stopped waiting on but that are still running. Capped rather than serialized: a
// retry must be able to start a real flush (chaining behind a stalled one can never make the newly rewritten
// copy rows durable, and if the first never settles the chain never runs), but a permanently stalled store
// must not accumulate one queued flush per retry forever.
const copyFlushOutstandingByDatabase = new Map<string, number>();
const MAX_OUTSTANDING_COPY_FLUSHES = 3;
// Ceiling on the whole finalization window, as a multiple of the (escalating) threshold, past which no
// progress signal may keep deferring the watchdog.
const COPY_FINALIZE_DEADLINE_MULTIPLE = 4;
// W1 (harper-pro#431): safety net behind the explicit DOWN write — a link whose last liveness is older
// than this reads as down even if still marked CONNECTED, so a worker that died/wedged without writing
// DOWN can't pin a stale CONNECTED. Derived from the configured keepalive (not a fixed default) so a
// raised replication.pingInterval/pingTimeout doesn't falsely mark a healthy idle link down before its
// next ping; floored at 120s for the default 30s/60s case. A backpressure pause refreshes liveness in
// sendPing so a legitimate local stall is exempt, matching shouldTerminateIdlePing's pauseReasons guard.
export const LIVENESS_STALE_MS = Math.max(120_000, PING_TIMEOUT * 2);
// On RocksDB a peer resumes from a position in the origin's transaction log, so a received frame's
// log key is a valid resume-cursor value. On LMDB the receiver's own audit keys are local times it
// assigns itself, unrelated to the sender's, so the cursor there must stay on the sender's audit
// sequence id. Mirrors core databases.ts.
const STORAGE_IS_ROCKSDB = (process.env.HARPER_STORAGE_ENGINE || env.get(CONFIG_PARAMS.STORAGE_ENGINE)) !== 'lmdb';
// A replication frame's leading float64 is the origin's log key for every record in it. It reaches
// `RocksTransaction.setTimestamp`, the durable resume cursor and the status watermark, so a corrupt or
// hostile peer's value must never get that far: the same bound core caps source-reported versions at.
const MAX_DATE_TIMESTAMP = 8.64e15;
/** A copy bound at or above every route start: the origin certifies nothing here, as with a route-row hole. */
export const HOLE_COPY_BOUND = MAX_DATE_TIMESTAMP;
function isValidReplicationClock(value: unknown): boolean {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_DATE_TIMESTAMP;
}
export function isValidFrameTxnLogKey(value: unknown): boolean {
	return isValidReplicationClock(value);
}
export function isValidRecordVersion(value: unknown): boolean {
	return isValidReplicationClock(value);
}
/** Whether a retained delete boundary outranks a head's own identity, in core's order: version, then origin name. */
export function boundaryOutranksHead(
	auditStore: any,
	boundary: { version: number; nodeId?: number },
	head: { version: number; nodeId?: number }
): boolean {
	if (boundary.version !== head.version) return boundary.version > head.version;
	const boundaryId = boundary.nodeId ?? 0;
	const headId = head.nodeId ?? 0;
	if (boundaryId === headId) return false;
	// Cached because the copy walk reaches this on every tied row. Core ranks against the live mapping, so a
	// miss reads it, and drops a cache that turns out to be behind.
	const nameOf = (id: number) => {
		const cached = getNodeNameForId(auditStore, id, true);
		if (cached !== undefined) return cached;
		const live = Object.entries(exportIdMapping(auditStore) ?? {}).find(([, mapped]) => mapped === id)?.[0];
		if (live !== undefined) invalidateNodeNames(auditStore);
		return live;
	};
	const boundaryName = nameOf(boundaryId);
	const headName = nameOf(headId);
	if (boundaryName !== undefined && headName !== undefined) return boundaryName > headName;
	if (boundaryName !== undefined) return true;
	if (headName !== undefined) return false;
	return boundaryId > headId;
}
export function getCopyTxnLogKey(entry: any, auditStore: any, tableId: number, recordNodeId = entry.nodeId): number {
	if (STORAGE_IS_ROCKSDB && entry.additionalAuditRefs?.length) {
		let readError: unknown;
		for (const ref of entry.additionalAuditRefs) {
			if ((ref.nodeId ?? 0) !== (recordNodeId ?? 0)) continue;
			try {
				const head = auditStore.get(ref.version, tableId, entry.key, ref.nodeId);
				if (head?.version === entry.version && (head.nodeId ?? 0) === (recordNodeId ?? 0)) return ref.version;
			} catch (error) {
				readError ??= error;
			}
		}
		if (readError) throw readError;
	}
	// Audit retention can remove a referenced head while its live record remains. A base-copy row is
	// a snapshot, not a replayed transaction, so the bounded record clock preserves copy-apply behavior
	// without making one expired reference permanently wedge bootstrap.
	return entry.localTime;
}
// The receive-side watchdog fires after this much silence on a replication WS. Both client and
// server arm it: the client also runs an active 30s sendPing tick that should normally catch a
// silent peer first, but if that tick is missed (event-loop stall, ws.terminate() not propagating
// to 'close', etc.) this timer-based watchdog is the belt-and-suspenders that forces the
// reconnect — see harper-pro#233.
const RECEIVE_SILENCE_THRESHOLD_MS = PING_TIMEOUT;
// Application-level setup must complete after the transport handshake. A live ping/pong socket is not
// proof that the peer got past its send-authorization/database-subscription awaits and entered the replay
// loop (harper-pro#642). Keep this strictly behind both sequential sender subscription-resolution bounds
// so the sender gets first chance to identify the exact gate and close/retry, with the receiver-side
// watchdog as the independent net. The extra ping interval prevents equal-deadline timer races.
const TEST_SUBSCRIPTION_SETUP_TIMEOUT_MS = Number(process.env.HARPER_TEST_SUBSCRIPTION_SETUP_TIMEOUT_MS);
const SUBSCRIPTION_SETUP_TIMEOUT_MS = positiveMsOr(
	TEST_SUBSCRIPTION_SETUP_TIMEOUT_MS,
	Math.max(PING_TIMEOUT * 2, SUBSCRIPTION_RESOLVE_TIMEOUT * 2 + PING_INTERVAL)
);
const SEND_SUBSCRIPTION_SETUP_BUDGET_MS = SEND_SUBSCRIPTION_RESOLVE_TIMEOUT * 2 + PING_INTERVAL;
const TEST_FORCE_ORIGIN_FLOORS_LEVEL_1 = process.env.HARPER_TEST_FORCE_ORIGIN_FLOORS_LEVEL_1 === '1';
// Test-only: the bag of a released build that certifies floors but predates `LOG_ANSWER`.
const TEST_OMIT_LOG_ANSWER = process.env.HARPER_TEST_OMIT_LOG_ANSWER_CAPABILITY === '1';
const getLocalCapabilities = (store?: any) => {
	const local = buildLocalCapabilities(
		SEND_SUBSCRIPTION_SETUP_BUDGET_MS,
		CLUSTER_RECORD_LOCKS_ENABLED,
		STORAGE_IS_ROCKSDB,
		!TEST_FORCE_ORIGIN_FLOORS_LEVEL_1 && originFloorsDurable(store?.rootStore ?? RocksDatabase.prototype)
	);
	if (!TEST_OMIT_LOG_ANSWER) return local;
	const { logAnswer: _omitted, ...released } = local;
	return released;
};
// Shared by every socket in this worker thread, so one peer cannot emit a warn line per socket per
// window by sending a single unrecognized frame on each. Per-socket counts stay on each connection.
const unknownCommandWarnThrottle = createThrottleState();
// Monotonic within this worker, so a (threadId, ordinal) pair totally orders this worker's sessions for
// the main thread's stale-update fence. A wall clock cannot: two workers can start a session in the same
// millisecond, and an NTP step backwards would make every later session compare older.
let nextConnectionSessionOrdinal = 0;
const TEST_OMIT_CAPABILITIES = process.env.HARPER_TEST_OMIT_REPLICATION_CAPABILITIES === '1';
// Test-only: the tail behind a copy anchored on this node's own log fails once, as a broken boundary would.
const TEST_FAIL_TAIL_AFTER_COPY = process.env.HARPER_TEST_FAIL_TAIL_AFTER_COPY === '1';
const TEST_ORIGIN_FLOOR_INTERVAL_MS = Number(process.env.HARPER_TEST_ORIGIN_FLOOR_INTERVAL_MS);
// Test-only: certify no floor to any peer, so a receiver resumes with none (harper-pro#1454).
const TEST_WITHHOLD_ORIGIN_FLOORS = process.env.HARPER_TEST_WITHHOLD_ORIGIN_FLOORS === '1';
/** Authorized drop markers for a database not open on this thread yet: they cannot be recorded until it is. */
const markersAwaitingDatabase = new Map<string, TableDropMarker[]>();
/** Clears the held list a pass recorded, unless an overlapping pass has since merged in markers it has not. */
function releaseHeldMarkers(databaseName: string, recorded: TableDropMarker[]) {
	if (markersAwaitingDatabase.get(databaseName) === recorded) markersAwaitingDatabase.delete(databaseName);
}
/** Test-only read of the markers this thread holds for `databaseName`. */
export function heldDropMarkersFor(databaseName: string): readonly TableDropMarker[] | undefined {
	return markersAwaitingDatabase.get(databaseName);
}
/**
 * The catalog's stamp when this thread's class predates another thread's backfill. Test-only: a pre-stamp sender
 * has no capability bag and no lifecycle stamps on its definitions.
 */
function advertisedCreatedTime(table: any): number | undefined {
	return TEST_OMIT_CAPABILITIES ? undefined : (table.createdTime ?? catalogCreatedTime(table));
}
// A stamp lands in the catalog and on the stamping thread's class; every other thread's class learns it here, so a
// sender there sees it change and resends the table's structure.
const TABLE_STAMPED = 'replication-table-stamped';
onMessageByType(TABLE_STAMPED, ({ databaseName, tableName, createdTime }) => {
	const table: any = getDatabases()?.[databaseName]?.[tableName];
	if (table && table.createdTime === undefined && Number.isFinite(createdTime)) table.createdTime = createdTime;
});
/** A peer's table-level expiration or eviction, in seconds: unset unless positive and a representable deadline. */
function peerTableSeconds(value: unknown): number | undefined {
	return typeof value === 'number' && value > 0 && !Number.isNaN(new Date(Date.now() + value * 1000).getTime())
		? value
		: undefined;
}
// Only 200-255: every allocated command code is below 200, so a mis-set value cannot make a real node
// emit a live DISCONNECT or drive its peer into copy mode.
const TEST_UNKNOWN_COMMAND_CODE = Number(process.env.HARPER_TEST_SEND_UNKNOWN_COMMAND_CODE);
const TEST_UNKNOWN_COMMAND_VALID = TEST_UNKNOWN_COMMAND_CODE >= 200 && TEST_UNKNOWN_COMMAND_CODE <= 255;
// While the receive socket is paused for back-pressure the byte-silence watchdog above is stopped —
// `ws.pause()` freezes `bytesRead`, so it can no longer tell a healthy back-pressure pause from a peer
// that died mid-pause — and the active sendPing is exempt while `pauseReasons > 0`. That left a paused
// leg with NO liveness check, so a base copy stalled at ~100% back-pressure whose peer restarted could
// wedge `connected:false` forever (harper-pro#466, the deferred third recovery layer of PR #467). The
// pause-stall watchdog (createPauseStallWatchdog) covers that window instead, keyed on local consumer
// progress. This is how long the consumer must make ZERO progress while paused before we conclude the
// pause can never self-clear and force a reconnect.
//
// Threshold sizing (cross-model review): the only consumer-progress signals that advance WHILE paused are
// whole-batch commits (onCommit) and blob-stream drains — there is no sub-operation hook without a core
// change. So a single legitimately-slow local operation (a huge transaction applying/committing, or a slow
// blob write) that produces no commit/drain for the whole window would trip a false positive. We make that
// vanishingly unlikely by defaulting to TWICE the longest single-operation duration the system already
// tolerates (`blobTimeout` — the bound after which a stalled blob stream is itself destroyed), floored at
// `PING_TIMEOUT * 2`. A false positive here is in any case benign-not-lossy: forceReconnect re-streams from
// the durable resume cursor (re-applying only not-yet-committed work, idempotently), so the worst case is
// connection churn on an already-pathologically-slow leg, never data loss. A finer-grained drain-progress
// hook from core's IterableEventQueue would let us tighten this — tracked as a follow-up. Override with
// `replication_pauseStallTimeout` for clusters with extreme single-transaction sizes.
//
// Floored at SUBSCRIPTION_RESOLVE_TIMEOUT so an operator who lowers the override can't make this watchdog
// fire during a legitimate subscription-resolve wait (which pauses intake with zero consumer progress by
// construction — see awaitPendingSubscription). That would only churn the connection, not lose data, but
// the two bounds are ordered by intent, so enforce it rather than document it. positiveMsOr guards the
// whole expression, not each input: a NaN from ANY of the three config reads would leave this watchdog
// permanently disarmed (every `elapsed >= NaN` is false), so nothing non-numeric may escape here.
const PAUSE_STALL_THRESHOLD_MS = Math.max(
	positiveMsOr(
		env.get('replication_pauseStallTimeout'),
		Math.max(PING_TIMEOUT * 2, positiveMsOr(env.get(CONFIG_PARAMS.REPLICATION_BLOBTIMEOUT), 900000) * 2)
	),
	SUBSCRIPTION_RESOLVE_TIMEOUT
);

// Grace the dynamic send-authorization watch gives a present-but-undecodable hdb_nodes row before it
// fails closed. Sized well past the seconds-scale self-heal the #352/#1163 misread window takes (the
// base-copy resync re-encodes the row against local structures), so a decode blip never de-authorizes
// a healthy peer, while still bounding how long a revocation carried by an undecodable write can go
// unenforced. Only reached on a genuine decode failure — a decodable row is evaluated on the first probe.
const SEND_AUTH_REPROBE_INITIAL_MS = 500;
const SEND_AUTH_REPROBE_MAX_MS = 5_000;
const SEND_AUTH_REPROBE_BUDGET_MS = 30_000;
const SEND_AUTH_REPROBE_ATTEMPTS = 120;

/**
 * Decide whether the dynamic send-authorization watch (the per-subscriber `getHDBNodeTable().subscribe`
 * loop in the SUBSCRIPTION_REQUEST handler) should close a replication connection in response to one
 * hdb_nodes change event.
 *
 * Evaluates the authoritative hdb_nodes row, not the event payload: a whole-table `reload` marker
 * (system-DB base copy — every joining/cloning node emits one) is delivered to every subscriber with no
 * value, a `patch` carries only the patched fields, and a decode blip yields a nullish value. Treating
 * any of those as de-authorization closed every live connection with a spurious 1008 mid-cluster-
 * formation.
 *
 * A genuine tombstone is the one case the event decides, not the row read: a point read can be served
 * from a snapshot that predates the delete commit (harper#1163), which would hand back the
 * still-authorizing row and leave a removed peer receiving.
 *
 * A present-but-undecodable row carries no verdict. Neither answer is safe on its own — closing lets a
 * decode blip knock a healthy peer offline (harper#1163 / harper-pro#352, which heals within seconds),
 * and continuing forever would let a revocation carried by that same undecodable write never take
 * effect. So re-probe for a bounded grace period, then fail closed.
 *
 * The reprobe loop awaits between checks, so the connection can close while it's suspended; `isClosed`
 * is re-checked before acting on a stale resolution so a decode blip that outlives the connection
 * doesn't trigger a redundant close/warn.
 *
 * Returns true iff the connection should be closed as no longer authorized; false means no action —
 * either the peer is still authorized, or the connection already closed while this resolution was
 * pending. `resolve`/`sleep` are injected so this stays unit-testable without a live store or real timers.
 */
export async function shouldCloseSendAuthWatch(
	event: { type: string },
	name: string,
	databaseName: string,
	deps: {
		isClosed: () => boolean;
		onReprobeTimeout?: () => void;
		resolve?: (name: string) => any;
		sleep?: (ms: number) => Promise<void>;
		reprobeAttempts?: number;
		reprobeBudgetMs?: number;
		now?: () => number;
	}
): Promise<boolean> {
	const resolve = deps.resolve ?? resolveNodeForSendAuth;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref()));

	let node = isGenuineNodeDeletion(event.type) ? undefined : resolve(name);
	let backoff: Backoff | undefined;
	while (node === SEND_AUTH_UNCHANGED && !deps.isClosed()) {
		backoff ??= createBackoff({
			initialMs: SEND_AUTH_REPROBE_INITIAL_MS,
			maxMs: SEND_AUTH_REPROBE_MAX_MS,
			budgetMs: deps.reprobeBudgetMs ?? SEND_AUTH_REPROBE_BUDGET_MS,
			maxAttempts: deps.reprobeAttempts ?? SEND_AUTH_REPROBE_ATTEMPTS,
			now: deps.now,
		});
		const delay = backoff.nextDelay();
		if (delay === undefined) break;
		await sleep(delay);
		if (backoff.exhausted) break;
		node = resolve(name);
		// The read itself can cross the deadline: fail closed on elapsed time, not on what it returned.
		if (backoff.exhausted) {
			node = SEND_AUTH_UNCHANGED;
			break;
		}
	}
	if (node === SEND_AUTH_UNCHANGED) {
		if (deps.isClosed()) return false;
		deps.onReprobeTimeout?.();
		node = undefined;
	}
	if (deps.isClosed()) return false;
	return !(
		node?.replicates === true ||
		node?.replicates?.receives ||
		// routeEntriesIncludePeer (not a strict source+database match): a self-record entry may omit
		// `database` (a wildcard for all databases — what a full-replication neighbor's directional
		// self-record advertises), and absent source means any peer. A strict `sub.database ===
		// databaseName` here would reject a full-replication neighbor's per-database subscription once
		// this node is opted-in to directional routing, silently stopping replication and
		// reconnect-churning. (PR #572 review — Chris Barber.)
		routeEntriesIncludePeer(node?.replicates?.receivesFrom, getThisNodeName(), databaseName)
	);
}

/**
 * Decide whether an idle replication connection should be terminated as dead.
 *
 * Liveness is measured from the last observed socket byte movement (in either direction), not from a
 * single ping interval. A bulk transfer — notably the initial clone copy of a large table — makes
 * slow but real progress: the sender's socket buffer drains in bursts as the peer consumes, so bytes
 * keep moving within the timeout window even while it is otherwise stalled. A genuinely dead or
 * unreachable peer moves no bytes at all, so it still trips the timeout. We deliberately do NOT exempt
 * the sender's `isPausedForBackPressure` drain-wait here: if the peer dies after we have filled our
 * socket buffer, the drain event never fires, and exempting it would hang the connection forever.
 *
 * The one exemption is `pauseReasons > 0`: the receiver has intentionally stopped reading to drain its
 * own queue. That stall is local and self-clearing (it does not depend on the peer), so it is never a
 * death signal; the caller keeps liveness fresh while paused and resumes normal detection afterward.
 */
export function shouldTerminateIdlePing(idleMs: number, pingTimeout: number, pauseReasons: number): boolean {
	return pauseReasons === 0 && idleMs >= pingTimeout;
}

/**
 * Keyed on `options.url`, which the dialing side supplies: without a keepalive nothing is written
 * while the peer works, and the receive watchdog kills the socket mid-operation.
 */
export function shouldRunKeepalive(options?: { url?: string }): boolean {
	return Boolean(options?.url);
}

/** `ws.ping()` throws while CONNECTING, so a session created before 'open' defers its first ping. */
export function keepaliveArmsOnOpen(readyState: number): boolean {
	return readyState === WebSocket.CONNECTING;
}

/**
 * Handle an error that escaped `onWSMessage` (the inbound handler in `replicateOverWS`).
 *
 * Historically this was logged and swallowed. That silently dropped the rest of the failed frame
 * while later frames kept applying and confirming ever-higher sequence ids — a permanent,
 * undetected `[error, head]` gap on the receiver (epic harper-pro#430 Theme B; workstream
 * harper-pro#440). Recovery instead rides the established transient-close path:
 *
 *   1. `markInboundClosed` FIRST — frames already queued behind this one on the
 *      `messageProcessing` chain must not apply (they would commit past the hole), and after
 *      `ws.close()` the peer can still deliver frames until the close handshake completes.
 *   2. `close(1011)` (internal error — distinct from the 1008 policy closes) WITHOUT the
 *      `intentional` flag, so `NodeReplicationConnection`'s normal retry path reconnects with
 *      backoff and resumes from the last durable cursor, re-streaming everything past it.
 *      Records applied before the error redeliver idempotently (version dedup).
 *
 * A deterministic error (e.g. a genuinely undecodable frame) becomes a visible, backed-off
 * reconnect loop instead of silent loss; bounding that with an escalation budget is W2
 * (harper-pro#432) territory.
 *
 * Coverage: FRAME-level errors (header/command decode, audit-entry structure, unexpected rejections
 * from awaited handler work) reach the outer catch directly. A per-record VALUE decode failure never
 * reaches here: the inner catch around `decodeBlobsWithWrites` disposes of it per
 * `classifyReplicationDecodeError` — skip-and-count for a genuinely undecodable value
 * (harper-pro#537), or its own hold-and-reconnect close when the fault is local blob setup
 * (harper-pro#715); an unknown tableId (transient schema propagation) holds via the missing-decoder
 * branch before decode is attempted.
 *
 * Exported for unit tests (`closeOnInboundMessageError.test.mjs`); the production caller is the
 * catch in `onWSMessage`.
 */
export function closeOnInboundMessageError(
	error: unknown,
	deps: {
		connectionId: string | number;
		logger?: { error?: (...args: unknown[]) => void };
		markInboundClosed: () => void;
		close: (code: number, reason: string) => void;
		reportFailure?: (error: unknown) => void;
	}
): void {
	deps.markInboundClosed();
	// The log must never prevent the close — this handler is the last line of defense, so the
	// logger access is fully guarded rather than trusted.
	deps.logger?.error?.(
		deps.connectionId,
		'Error handling incoming replication message; closing so replication resumes from the last durable cursor',
		error
	);
	deps.reportFailure?.(error);
	deps.close(1011, 'Error handling incoming replication message');
}

/** One bounded log line: this runs in the last-resort close path, so an unreadable error must not throw here. */
export function copyFailureText(error: unknown): string {
	try {
		return String((error as Error)?.message ?? error)
			.replace(/\s+/g, ' ')
			.slice(0, 500);
	} catch {
		return 'an error whose message could not be read';
	}
}

/**
 * The close-vs-skip decision for a per-record value-decode failure inside `onWSMessage`'s inner
 * catch (around `decodeBlobsWithWrites`): a resolved `tableDecoder` means the offending bytes are a
 * real record whose structures forked from the sender's (#1163/#1453), so the caller latches the
 * error to re-throw onto `closeOnInboundMessageError`'s close-and-reconnect path instead of skipping
 * past it — see the inline comment at the call site for the full reasoning. An unresolved decoder
 * (unknown tableId) is transient schema propagation, not a fork, and still skips.
 *
 * Exported for unit tests (`closeOnInboundMessageError.test.mjs`); the production caller is the
 * inner value-decode catch in `onWSMessage`.
 */
export function shouldCloseOnRecordDecodeFailure(tableDecoder: unknown): boolean {
	return !!tableDecoder;
}

/**
 * Decide whether the empty-subscription delayed close inside `replicateOverWS`'s `scheduleClose` should
 * be classified as INTENTIONAL/finished (mark `isFinished`/`intentionallyUnsubscribed`, emit `'finished'`,
 * remove the connection from the worker map, never reconnect) vs a transient close that falls through to
 * `NodeReplicationConnection`'s normal retry path so it self-heals.
 *
 * The close fires when the WIRE subscription went 0-length and the peer has been idle for
 * `DELAY_CLOSE_TIME`. The wire subscription is a 1:1 map of `connection.nodeSubscriptions` (it is built by
 * `.map()`-ing it), so at this point that array is itself empty — keying the decision on
 * `connection.nodeSubscriptions` would be a no-op: it is empty in BOTH the genuine-unsubscribe and the
 * spurious-empty cases (a later repopulating `subscribe()` would have cleared `delayedClose` before this
 * timer fired). An empty `subscribe([])` comes from subscribeToNode's `nodes.filter(shouldReplicateFromNode)`
 * collapsing to `[]` (a drop itself unsubscribes, `retireDroppedDatabase`). Two cases follow:
 *   - the local database is gone, e.g. on a thread the drop has not reached (#5262). Genuinely terminal → finish.
 *   - the database is still present — e.g. the harper-pro#470 self-record gate misread emptied the filter for a
 *     STILL-desired peer. Finishing THAT close strands the still-wanted peer at `connected:false` with no
 *     reconnect (the observed permanent wedge on a 4-node preprod cluster). Must stay retryable.
 *
 * So the real discriminator is durable state, NOT `connection.nodeSubscriptions`: the genuine-terminal
 * path is exactly "the local database for this connection is gone". `databasePresent` is read at close
 * time from `getDatabases()` so the predicate stays pure and unit-testable. (The genuine user-unsubscribe
 * path, `unsubscribe()`, sets `intentionallyUnsubscribed` directly and closes the socket itself — it never
 * reaches this delayed close, so it is unaffected.)
 */
export function shouldFinishEmptySubscriptionClose(databasePresent: boolean): boolean {
	return !databasePresent;
}

/**
 * Decide whether an in-flight blob stream has genuinely stalled and should be destroyed by the
 * `blobsTimer` sweep. The clock (`lastChunk`) advances every time a chunk is processed, so a healthy
 * transfer never trips this. The subtlety — and the bug this guards (harper-pro#368, the
 * soak-rolling-restarts trigger) — is that the receiver pauses its OWN socket reads under back-pressure
 * (commit backlog / consumer queue / blob-write drain). While paused no chunks are processed, so
 * `lastChunk` freezes even though the transfer is fine; counting that paused interval against
 * `blobTimeout` spuriously destroys the stream, which surfaces downstream as a swallowed "Blob save
 * failed" and replication record loss. The fix keeps the predicate purely about elapsed (non-paused)
 * time: callers refresh `lastChunk` on resume (see `refreshBlobStreamsOnResume`) so paused time never
 * accumulates here. A genuinely stuck local blob write still trips it — its stream is not paused, so its
 * clock keeps advancing.
 *
 * Exported as a pure predicate so the accounting can be unit-tested deterministically (mirrors
 * `shouldTerminateIdlePing`); production callers go through the `blobsTimer` in `replicateOverWS`.
 */
export function isBlobStreamTimedOut(lastChunk: number, blobTimeout: number, now: number): boolean {
	return lastChunk + blobTimeout < now;
}

/**
 * Race a backpressure `drain` wait against the connection going away, so a mid-flush peer disconnect
 * always lets the waiter settle instead of parking forever on a `drain` that will never fire.
 *
 * `sendBlobs` awaits this whenever `ws._socket.writableNeedDrain` is true (both the mid-loop wait and
 * the terminal-frame flush wait have this exact shape). Without racing `close`/`error`, a peer that
 * closes the connection while backpressured leaves the await unsettled, so `sendBlobs`'s `finally`
 * never runs: `endBlobSend` is skipped and the drain token leaks in `blobSendDrain`'s module-global
 * `activeSends` for the rest of the worker's life (harper-pro#529 review, cb1kenobi). Listening on both
 * the raw socket (`drain`/`close`/`error`) and the WebSocket wrapper (`close`) covers a close that
 * surfaces on either emitter; all listeners are removed once one fires, so nothing is left registered
 * after the promise settles.
 *
 * Exported so the race itself is unit-testable with plain EventEmitters standing in for the socket/ws.
 */
export function waitForDrainOrSocketEnd(socket: EventEmitter, ws: EventEmitter): Promise<void> {
	return new Promise<void>((resolve) => {
		const done = () => {
			socket.off('drain', done);
			socket.off('close', done);
			socket.off('error', done);
			ws.off('close', done);
			resolve();
		};
		socket.once('drain', done);
		socket.once('close', done);
		socket.once('error', done);
		ws.once('close', done);
	});
}

/**
 * Credit the back-pressure pause back to every in-flight blob stream at the moment the receiver resumes
 * (the point where the pause-reason refcount drops to zero). Because reads are suspended while paused,
 * these streams processed no chunks during the pause and their `lastChunk` would otherwise make
 * `isBlobStreamTimedOut` fire on the next sweep even though the transfer is healthy. Shifting `lastChunk`
 * forward by EXACTLY `pausedMs` (not resetting to `now`) discounts only the paused interval while
 * preserving any genuine pre-pause idle time — so repeated pause/resume churn can't keep a truly stuck
 * stream alive forever (a reset-to-now would). See harper-pro#368 — this is the spurious-timeout trigger
 * of the soak-rolling-restarts record loss.
 *
 * Exported so the resume accounting can be unit-tested in isolation; production callers go through
 * `removePauseReason` in `replicateOverWS`. `blobsInFlight` values are the stream objects.
 */
export function refreshBlobStreamsOnResume(blobsInFlight: Map<any, { lastChunk?: number }>, pausedMs: number): void {
	if (!(pausedMs > 0)) return;
	for (const stream of blobsInFlight.values()) {
		if (stream.lastChunk !== undefined) stream.lastChunk += pausedMs;
	}
}

/**
 * Byte-and-frame budget for the inbound frame queue (`ws.on('message')` → `messageProcessing`).
 *
 * Pure bookkeeping so the policy is unit-testable: `admit` returns true when the caller should pause
 * the socket, `settle` returns true when it should resume; the caller owns the pause reasons.
 *
 * Pausing here is deadlock-free, unlike the BLOB_CHUNK back-pressure pause, because it waits only on
 * frames already accepted: nothing in the receive loop awaits a FUTURE frame — blob saves are
 * fire-and-forget via `outstandingBlobsToFinish` (the `await Promise.all(...)` that did create a
 * circular wait was removed in #426), the apply-queue wait drains from the apply loop, and the blob
 * drain wait is satisfied by `saveBlob` consuming what it already holds. So a pause taken here lifts.
 *
 * Both ceilings are load-bearing: bytes alone leave many small frames unbounded, and each pins the
 * read chunk it slices rather than its own length. The frame ceiling is derived from the byte budget
 * in read-chunk units, so one knob moves both and the worst case lands at the budget.
 */
export function createReceiveQueueGate(highWaterMark: number): {
	admit(byteLength: number): boolean;
	settle(byteLength: number): boolean;
	readonly queuedBytes: number;
	readonly queuedFrames: number;
	readonly paused: boolean;
	readonly peakQueuedBytes: number;
	readonly peakQueuedFrames: number;
	readonly maxFrames: number;
	readonly pauses: number;
} {
	// Defensive: production goes through receiveQueueBudget, but this is exported, and a non-finite
	// budget here fails every comparison — every frame would pause and every settle resume. Route junk
	// through the same coercion the config path uses, so there is one definition of the policy and junk
	// lands on the default with the bound still active rather than restoring the unbounded queue.
	highWaterMark = receiveQueueBudget(highWaterMark);
	const lowWaterMark = Math.max(1, Math.floor(highWaterMark / 2));
	// In read-chunk units, so `maxFrames * SOCKET_READ_CHUNK_BYTES <= highWaterMark`: the worst case,
	// every queued frame pinning a whole chunk, lands at the byte budget instead of a multiple of it.
	// No floor above 1 — a floor would decouple the two ceilings below `64 * SOCKET_READ_CHUNK_BYTES`
	// and silently restore that multiple. The budget's own floor keeps this >= 1.
	const maxFrames = Math.max(1, Math.floor(highWaterMark / SOCKET_READ_CHUNK_BYTES));
	const lowWaterFrames = Math.max(1, Math.floor(maxFrames / 2));
	let queuedBytes = 0;
	let queuedFrames = 0;
	let paused = false;
	let peakQueuedBytes = 0;
	let peakQueuedFrames = 0;
	let pauses = 0;
	return {
		admit(byteLength: number): boolean {
			queuedBytes += byteLength;
			queuedFrames++;
			if (queuedBytes > peakQueuedBytes) peakQueuedBytes = queuedBytes;
			if (queuedFrames > peakQueuedFrames) peakQueuedFrames = queuedFrames;
			// A frame larger than the whole budget is still accepted (it already arrived) and still
			// pauses: the queue drains to zero and resumes, so it costs one pause cycle, never a wedge.
			if (paused || highWaterMark <= 0) return false;
			if (queuedBytes <= highWaterMark && queuedFrames <= maxFrames) return false;
			paused = true;
			pauses++;
			return true;
		},
		settle(byteLength: number): boolean {
			queuedBytes -= byteLength;
			queuedFrames--;
			if (!paused || queuedBytes > lowWaterMark || queuedFrames > lowWaterFrames) return false;
			paused = false;
			return true;
		},
		get queuedBytes() {
			return queuedBytes;
		},
		get queuedFrames() {
			return queuedFrames;
		},
		get paused() {
			return paused;
		},
		get peakQueuedBytes() {
			return peakQueuedBytes;
		},
		get peakQueuedFrames() {
			return peakQueuedFrames;
		},
		get maxFrames() {
			return maxFrames;
		},
		get pauses() {
			return pauses;
		},
	};
}

/**
 * Abort each still-receiving blob when the replication connection closes, rather than leaving the
 * half-written stream for core's source-idle watchdog to reap `blobTimeout` (REPLICATION_BLOBTIMEOUT,
 * up to 15 min) later. A worker restart on the sender — routine in the deploy_component lifecycle —
 * closes the WS mid-blob; without this the receiver holds the stream until that watchdog fires, only
 * then stamping a PENDING stub, so the diverged blob lingers for the whole timeout before the reconnect
 * can re-request it. Destroying with a plain Error is classified TRANSIENT by `receiveBlobs`'s `.catch`
 * (not `sourceBlobUnavailable`, not a permanent source error), which sets `hasBlobGap` → the resume
 * cursor clamps at the last durable transaction → the reconnect re-streams the blob promptly. Each
 * abort's `.finally` in `receiveBlobs` unregisters its in-flight marker, so `onAbort` (the sweep's
 * explicit unregister) is redundant but harmless and keeps parity with the `blobsTimer` sweep.
 *
 * A COMPLETED-but-unconnected stream (`writableEnded`, its chunks arrived ahead of its record) is
 * skipped: its bytes are fully buffered and an in-flight message handler that was paused when the close
 * fired can still attach to it via `receiveBlobs` and save it — destroying it would discard received
 * data and force an unnecessary re-request. Left in the map, it is either attached during teardown or
 * discarded with the connection's `blobsInFlight` on reconnect (re-streamed from the resume cursor).
 *
 * That stream's core-level receive-in-flight marker (`registerBlobReceiveInFlight`, taken by the chunk
 * handler when the stream was created) is released here too, via `onAbort`, even though the stream
 * itself is preserved. If its record never arrives, nothing else ever releases that marker: `blobsTimer`
 * is already cleared above, and `receiveBlobs`'s `.finally` — the normal release site — never runs for a
 * stream it never touched. Left unreleased, `isBlobReceiveInFlight` for this fileId would stay true for
 * the process lifetime, permanently 503-ing reads of that blob (harper-pro#527 review). This trades a
 * brief window — an in-flight handler on THIS closing connection could still attach and save the stream
 * after its marker is gone — for closing a leak that otherwise never heals; that window is bounded to
 * this one connection's already-queued work, and `unregisterBlobReceiveInFlight` is idempotent (guarded
 * on absent state), so `receiveBlobs`'s own later release for the same stream, if it does still run, is a
 * safe no-op rather than a double-release.
 *
 * Exported so the teardown can be unit-tested in isolation; the production caller is the ws `'close'`
 * handler in `replicateOverWS`. Deleting the current entry mid-iteration is safe for a Map.
 */
export function abortInFlightBlobsOnClose(
	blobsInFlight: Map<string, { destroy?: (error: Error) => void; writableEnded?: boolean; fileId?: string }>,
	remoteNodeName: string,
	onAbort?: (blobId: string, stream: { fileId?: string }) => void
): number {
	let aborted = 0;
	for (const [blobId, stream] of blobsInFlight) {
		if (stream.writableEnded) {
			// Fully received, waiting for its record — preserve its bytes, but release its marker (see above).
			onAbort?.(blobId, stream);
			continue;
		}
		blobsInFlight.delete(blobId);
		onAbort?.(blobId, stream);
		stream.destroy?.(createReplicationConnectionClosedError(remoteNodeName, blobId));
		aborted++;
	}
	return aborted;
}

function createReplicationConnectionClosedError(remoteNodeName: string, blobId: string) {
	const error = new Error(
		`Replication connection to ${remoteNodeName || 'unknown'} closed before blob ${blobId} finished; will re-request on reconnect`
	) as Error & { replicationConnectionClosed?: boolean };
	error.replicationConnectionClosed = true;
	return error;
}

export function abortLateBlobReceiveAfterClose(
	connectionClosed: boolean,
	stream: { writableEnded?: boolean; destroyed?: boolean; destroy: (error: Error) => void },
	remoteNodeName: string,
	blobId: string
): boolean {
	if (!connectionClosed || stream.writableEnded || stream.destroyed) return false;
	stream.destroy(createReplicationConnectionClosedError(remoteNodeName, blobId));
	return true;
}

/**
 * Whether a blob-save rejection came from {@link abortInFlightBlobsOnClose} — i.e. the replication
 * connection closed mid-blob (e.g. a peer worker restart in the deploy_component lifecycle). This is a
 * TRANSIENT, self-healing interruption: `receiveBlobs` clamps the resume cursor and the reconnect
 * re-requests the blob, so it should NOT be logged as an error or counted as a divergence
 * (cluster_status.blobReplicationFailures) — that would spam logs and inflate the metric on every deploy.
 */
export function isReplicationConnectionClosedError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as { replicationConnectionClosed?: boolean }).replicationConnectionClosed === true
	);
}

/** Settled record frames after a blob's final chunk before its unclaimed stream is released; one is margin. */
export const ORPHANED_BLOB_RECORD_FRAMES = 2;
const ORPHANED_BLOB_TOMBSTONE_MAX = 10_000;

type ReclaimableBlobStream = { connectedToBlob?: boolean };

/**
 * Releases fully received blob streams whose record is no longer coming (harper-pro#659); why two settled
 * record frames prove that is replication/DESIGN.md item 40. A released copy transfer is tombstoned so a
 * record that still arrives for it fails transiently (the cursor holds and the reconnect re-streams).
 */
export function createOrphanedBlobReclaimer(maxTombstones: number = ORPHANED_BLOB_TOMBSTONE_MAX) {
	let recordFramesProcessed = 0;
	// A sender without BLOB_RESEND_CAPABILITY may replay a live blob's record without resending it.
	let releaseFileKeys = false;
	// insertion order is completion order, so the due entries are always at the front
	const awaitingRecord = new Map<string, { stream: ReclaimableBlobStream; frames: number }>();
	const reclaimed = new Map<string, number>();
	return {
		completedUnconnected(streamKey: string, stream: ReclaimableBlobStream): void {
			if (!releaseFileKeys && streamKey.startsWith('file:')) return;
			awaitingRecord.delete(streamKey);
			awaitingRecord.set(streamKey, { stream, frames: recordFramesProcessed });
		},
		forget(streamKey: string): void {
			awaitingRecord.delete(streamKey);
		},
		peerResendsBlobs(resends: boolean): void {
			releaseFileKeys = resends;
		},
		recordFrameProcessed<S extends ReclaimableBlobStream>(
			blobsInFlight: Map<string, S>,
			onReclaim: (streamKey: string, stream: S) => void,
			now?: number
		): number {
			// Frames that settle with nothing waiting cannot matter to an entry added later.
			if (awaitingRecord.size === 0) return 0;
			recordFramesProcessed++;
			let count = 0;
			for (const [streamKey, entry] of awaitingRecord) {
				if (recordFramesProcessed - entry.frames < ORPHANED_BLOB_RECORD_FRAMES) break;
				awaitingRecord.delete(streamKey);
				const stream = blobsInFlight.get(streamKey);
				if (stream !== entry.stream || stream.connectedToBlob) continue;
				blobsInFlight.delete(streamKey);
				// A `file:` key is reused whenever a later record sends the same file, so a tombstone on it
				// would fail that valid delivery; a copy transfer id is never reused on a connection.
				if (streamKey.startsWith('transfer:')) {
					reclaimed.delete(streamKey);
					reclaimed.set(streamKey, (now ??= Date.now()));
					if (reclaimed.size > maxTombstones) reclaimed.delete(reclaimed.keys().next().value);
				}
				onReclaim(streamKey, stream);
				count++;
			}
			return count;
		},
		wasReclaimed(streamKey: string): boolean {
			return reclaimed.has(streamKey);
		},
		expireReclaimed(cutoff: number): void {
			for (const [streamKey, reclaimedAt] of reclaimed) {
				if (reclaimedAt > cutoff) break;
				reclaimed.delete(streamKey);
			}
		},
		get awaitingRecordCount(): number {
			return awaitingRecord.size;
		},
		get reclaimedCount(): number {
			return reclaimed.size;
		},
	};
}

/**
 * Which blobs a connection is already sending, so a second record referencing the same blob does not
 * send it twice. A claim belongs to the subscription that made it: a superseding subscription drops the
 * old one's unflushed frame and replays its records, so the old claim must not stop the replay from
 * resending (`sendBlobs` still waits for the old send of that file to finish before starting), and the
 * old send's release must not drop the replay's claim.
 */
export function createBlobSendClaims() {
	const claims = new Map<unknown, number>();
	let generation = 0;
	return {
		/** The claim's generation, for `release`; undefined when this subscription already sends the blob. */
		claim(key: unknown): number | undefined {
			if (claims.get(key) === generation) return undefined;
			claims.set(key, generation);
			return generation;
		},
		release(key: unknown, claimedIn: number): void {
			if (claims.get(key) === claimedIn) claims.delete(key);
		},
		superseded(): void {
			generation++;
		},
	};
}

/** Keeps separate copy transfers of a reused file id from sharing receive state. */
export function getBlobTransferKey(fileId: unknown, transferId: number | undefined): string {
	return transferId === undefined ? `file:${fileId}` : `transfer:${transferId}`;
}

let nextCopyBlobTransferId = 1;

/** Core's blob codec only carries own enumerable metadata, so scope the temporary tag to one synchronous encode. */
export function encodeWithCopyBlobTransferTags(
	value: unknown,
	encodeRecord: () => Buffer,
	fileIdForBlob: (blob: Blob) => unknown = getFileId
): Buffer {
	const taggedBlobs: Array<{
		blob: Blob & { replicationTransferId?: number };
		transferId: number;
		previousTransferId: number | undefined;
		hadTransferId: boolean;
	}> = [];
	const transferIdByBlob = new WeakMap<Blob, number>();
	try {
		findBlobsInObject(value, (blob) => {
			if (!fileIdForBlob(blob)) return;
			let transferId = transferIdByBlob.get(blob);
			if (transferId !== undefined) return;
			transferId = nextCopyBlobTransferId++;
			transferIdByBlob.set(blob, transferId);
			const taggedBlob = blob as Blob & { replicationTransferId?: number };
			taggedBlobs.push({
				blob: taggedBlob,
				transferId,
				previousTransferId: taggedBlob.replicationTransferId,
				hadTransferId: Object.hasOwn(taggedBlob, 'replicationTransferId'),
			});
			taggedBlob.replicationTransferId = transferId;
		});
		return encodeRecord();
	} finally {
		for (const { blob, transferId, previousTransferId, hadTransferId } of taggedBlobs) {
			if (blob.replicationTransferId !== transferId) continue;
			if (hadTransferId) blob.replicationTransferId = previousTransferId;
			else delete blob.replicationTransferId;
		}
	}
}

export function collectAuditRecordBlobsFromBinary(
	auditRecord: { getBinaryValue?: () => Buffer },
	tableDecoder: { decoder: { decode: (value: Buffer, options: { noMetadata: boolean }) => unknown } },
	rootStore?: any
): Blob[] {
	if (!auditRecord.getBinaryValue) throw new TypeError('Copy audit record does not expose its binary value');
	const blobs: Blob[] = [];
	decodeWithBlobCallback(
		() => {
			tableDecoder.decoder.decode(auditRecord.getBinaryValue(), { noMetadata: true });
		},
		(blob) => {
			blobs.push(blob);
		},
		rootStore
	);
	return blobs;
}

/**
 * Inflates a stored-codec repair delivery for `repairBlobFile`, which verifies byte counts against the
 * uncompressed descriptor and republishes uncompressed. A pipeline, not a pipe: the destroy a declined
 * repair issues on the receive stream must settle here rather than surface as an unhandled inflater
 * error, and the output is capped at `expectedSize` so a peer body cannot inflate without bound.
 */
export function createRepairInflater(stream: Readable, expectedSize: number): Readable {
	// The output cap is the only bound on a peer-supplied deflate body, so a non-finite/negative size
	// makes `inflatedLength > expectedSize` never true and turns the bomb guard into a no-op. The
	// receive ladder already refuses to bind a codec announced with such a size; refuse here too so the
	// enforcing layer cannot be handed a size that silently disables its own bound.
	if (!Number.isSafeInteger(expectedSize) || expectedSize < 0)
		throw new Error(`Blob repair inflater requires a valid expected size, received ${expectedSize}`);
	let inflatedLength = 0;
	const bounded = new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			inflatedLength += chunk.length;
			if (inflatedLength > expectedSize)
				return callback(new Error(`Blob repair body inflates past its expected size of ${expectedSize}`));
			callback(null, chunk);
		},
	});
	pipeline(stream, createInflate(), bounded, () => {});
	// The receive stream's idle watchdog must reach the writer, which reads it from its own source.
	(bounded as { blobStreamIdleTimeoutMs?: number }).blobStreamIdleTimeoutMs = (
		stream as { blobStreamIdleTimeoutMs?: number }
	).blobStreamIdleTimeoutMs;
	return bounded;
}

/**
 * Whether every file-backed blob reachable from a stored record is provably whole on disk — the same
 * classification the in-place repair uses, so a compressed body ties only once it has inflated to its
 * declared size and a torn one (which a length check cannot see) does not.
 */
async function storedBlobsAreComplete(value: unknown): Promise<boolean> {
	if (value == null) return false;
	const blobs: Blob[] = [];
	findBlobsInObject(value, (blob: Blob) => {
		if (getFileId(blob)) blobs.push(blob);
	});
	// The header claimed blobs but none was reachable (e.g. one living only in a patch chain): we
	// cannot prove the local copy is whole, so it must not tie.
	if (blobs.length === 0) return false;
	for (const blob of blobs) if ((await blobFileMissingOrIncompleteAsync(blob)) !== false) return false;
	return true;
}

/**
 * Whether an incoming record is a provably-already-applied identity tie with the one stored locally:
 * same version AND same origin node — the condition core's `precedesExistingVersion` early-matches as a
 * tie — and, for a blob-carrying record, every one of the STORED record's file-backed blobs durably finalized on
 * disk (the incoming duplicate's own blobs are still in flight, so they prove nothing). Anything
 * ambiguous returns false and the record flows to the apply loop.
 *
 * A finalized header, not mere file presence: a PENDING/truncated stub must NOT take this fast-skip path. Its
 * recovery remains owned by the normal apply/backfill paths, and this optimization must not preempt
 * either one by treating an incomplete local value as durable.
 */
export async function isDurableIdentityTie(
	existing: { version?: number; nodeId?: number; value?: unknown } | undefined,
	incomingVersion: number,
	sourceNodeId: number | undefined,
	hasBlobs: boolean,
	verifyBlobs: (value: unknown) => Promise<boolean> = storedBlobsAreComplete
): Promise<boolean> {
	if (sourceNodeId === undefined) return false;
	if (!existing) return false;
	if (existing.version !== incomingVersion) return false;
	if ((existing.nodeId ?? 0) !== sourceNodeId) return false;
	if (!hasBlobs) return true;
	try {
		return await verifyBlobs(existing.value);
	} catch {
		return false;
	}
}

/**
 * Record a blob-replication divergence (a receive-side blob save failure) in the per-peer shared status
 * so cluster_status can surface it. Bumps the cumulative failure count and stamps the most-recent
 * failure time, returning the new cumulative count. A blob failure means a record committed without its
 * bytes being durable — the resume cursor holds (`hasBlobGap`) and a sustained failing link can silently
 * diverge toward unrecoverable loss (harper-pro#386). Surfacing it as a metric makes that observable
 * instead of leaving it as per-blob error spam an operator would not notice.
 *
 * Exported as a pure helper so the accounting is unit-testable (mirrors `isBlobStreamTimedOut`); the
 * production caller is the blob-save `.catch` in `receiveBlobs`. `now` is injected for determinism.
 */
export function recordBlobReplicationFailure(sharedStatus: Float64Array | undefined, now: number): number {
	if (!sharedStatus) return 0;
	// Bump the count BEFORE stamping the time: the writes aren't atomic as a pair, so a concurrent
	// reader should at worst see a fresh count with a slightly-stale time (count is the divergence
	// signal), never a fresh time alongside a stale/zero count.
	const count = ++sharedStatus[BLOB_FAILURE_COUNT_POSITION];
	sharedStatus[LAST_BLOB_FAILURE_TIME_POSITION] = now;
	return count;
}

/**
 * Decide whether a blob-save failure is the point at which we emit the one-per-connection sustained-
 * divergence escalation log: the connection-local failure count has reached the threshold and we have
 * not logged yet. Pure (the latch lives at the call site) so the threshold/latch logic is unit-testable.
 */
export function shouldLogSustainedBlobDivergence(
	failureCount: number,
	threshold: number,
	alreadyLogged: boolean
): boolean {
	return failureCount >= threshold && !alreadyLogged;
}

// Test-only fault injection for the harper-pro#420 regression test. When HARPER_TEST_REPLICATION_WEDGE_DB
// names a database, the FIRST receive (subscription) connection for it is forced into the open-but-idle
// wedge: the socket is paused (no frames arrive, so nothing re-arms the watchdog) and its terminate/close
// are neutralized so no 'close' event ever fires. The caller also freezes the watchdog's observed byte
// count for this connection — `socket.bytesRead` counts OS-buffered bytes (incl. pong frames) even while
// paused, so without freezing it the watchdog would keep seeing "activity" and never trip. Together these
// reproduce the field condition where recovery cannot come from the close handler and must come from
// forceReconnect's close-independent reconnect — so the test stays wedged on the pre-#420 bare-terminate()
// code and only recovers with the fix. One-shot per worker thread, so the reconnect's fresh socket
// recovers normally. Never arms in production: the env var is set only by the regression test.
let replicationWedgeForTestArmed = false;
export function armReplicationWedgeForTest(connection: any, ws: ReplicationWebSocket, databaseName?: string): boolean {
	// Guard the env var first: an unset var is undefined, and `undefined !== undefined` is false, so a
	// connection with an undefined databaseName would otherwise arm the wedge in production.
	if (!process.env.HARPER_TEST_REPLICATION_WEDGE_DB) return false;
	if (!connection || replicationWedgeForTestArmed || process.env.HARPER_TEST_REPLICATION_WEDGE_DB !== databaseName)
		return false;
	replicationWedgeForTestArmed = true;
	logger.warn?.(`[test] forcing open-but-idle replication wedge for db "${databaseName}" (harper-pro#420)`);
	ws.terminate = () => {};
	ws.close = () => {};
	ws._socket?.pause();
	return true; // tell the watchdog to treat this connection's byte count as frozen
}

// Test-only fault injection for the stale-watchdog-fire regression test. When
// HARPER_TEST_LEAK_CONNECTION_AFTER_COPY_START_DB names a database, the FIRST receive connection for it
// is turned into a leaked instance right after COPY_START: terminate/close are neutralized (no 'close'
// ever fires, so closeConnection never retires this instance's watchdogs) and the socket is paused (no
// further frames). The caller also flips the byte watchdog's frozen-bytes flag so it reaps the leg at
// copyTimeout, exactly the production shape: a silent leg born, reaped at the copy timeout, leaving a
// live armed copy-progress timer behind. One-shot per worker thread, so the reconnect's fresh socket
// completes the copy normally. Never arms in production: the env var is set only by the regression test.
let leakConnectionForTestArmed = false;
export function maybeLeakConnectionAfterCopyStartForTest(
	connection: any,
	ws: ReplicationWebSocket,
	databaseName?: string
): boolean {
	if (!process.env.HARPER_TEST_LEAK_CONNECTION_AFTER_COPY_START_DB) return false;
	if (
		!connection ||
		leakConnectionForTestArmed ||
		process.env.HARPER_TEST_LEAK_CONNECTION_AFTER_COPY_START_DB !== databaseName
	)
		return false;
	leakConnectionForTestArmed = true;
	logger.warn?.(`[test] leaking replication connection after COPY_START for db "${databaseName}"`);
	ws.terminate = () => {};
	ws.close = () => {};
	ws._socket?.pause();
	return true;
}

// Test-only fault injection for harper-pro#453. When HARPER_TEST_COPY_STALL_ONCE_DB names a database,
// the FIRST outbound base copy for it is stalled mid-flight: right after COPY_START the send loop awaits
// a promise that never resolves, so no further copy frames (and no COPY_COMPLETE) are sent — but the
// independent sendPing timer keeps the socket ping-alive. This reproduces the field wedge where the
// receiver settles connected:true / "Receiving" with the copy frozen: keepalive pings keep its byte-level
// receive watchdog from firing and the connected:false wedge-reconcile passes it by, so only the
// copy-progress watchdog recovers it. One-shot per process, so the post-reconnect copy completes normally.
// Never arms in production: the env var is set only by the regression test.
let copyStallForTestArmed = false;
export function maybeStallCopyForTest(databaseName?: string): Promise<void> | undefined {
	if (!process.env.HARPER_TEST_COPY_STALL_ONCE_DB) return undefined;
	if (copyStallForTestArmed || process.env.HARPER_TEST_COPY_STALL_ONCE_DB !== databaseName) return undefined;
	copyStallForTestArmed = true;
	logger.warn?.(`[test] stalling outbound base copy mid-flight for db "${databaseName}" (harper-pro#453)`);
	return new Promise<void>(() => {}); // never resolves; the sendPing timer keeps pings flowing
}

// Test-only, once per worker thread: the first outbound subscription for this database scans a drained
// audit iterable carrying a corrupt-frame stop, which is what core's `endIteratorOnCorruptFrame` leaves on
// a reusable range.
// `HARPER_TEST_DEAD_AUDIT_ITERABLE_ONCE_DB=<db>` reports a torn tail; `<db>:midlog` a mid-log break.
const DEAD_AUDIT_ITERABLE_SPEC_FOR_TEST = process.env.HARPER_TEST_DEAD_AUDIT_ITERABLE_ONCE_DB;
let deadAuditIterableForTestArmed = false;
export function maybeDeadAuditIterableForTest<T>(databaseName: string | undefined): T | undefined {
	if (!DEAD_AUDIT_ITERABLE_SPEC_FOR_TEST || deadAuditIterableForTestArmed) return undefined;
	const [specDb, shape] = DEAD_AUDIT_ITERABLE_SPEC_FOR_TEST.split(':');
	if (specDb !== databaseName) return undefined;
	deadAuditIterableForTestArmed = true;
	const midLogBreak = shape === 'midlog';
	logger.warn?.(
		`[test] serving a drained audit iterable stopped at a ${midLogBreak ? 'mid-log' : 'torn-tail'} corrupt frame for db "${databaseName}"`
	);
	return {
		[Symbol.iterator]: () => ({ next: () => ({ done: true, value: undefined }) }),
		corruptFrameStop: { breaks: 1, truncatedVersions: new Set(), midLogBreak },
	} as T;
}

// Minimum spacing of send-log-break reconnects per (database, peer), across workers. A peer cursor behind
// a tear that is still there re-stops the replacement session, so without this floor a stopped log beside
// busy healthy logs would reconnect on every commit.
export const SEND_LOG_BREAK_RECONNECT_INTERVAL_MS = 5 * 60_000;
// Spread on a deferred reconnect, so peers whose floors started together do not reconnect together.
const SEND_LOG_BREAK_RECONNECT_JITTER_MS = 30_000;
export function sendLogBreakReconnectDelayMs(
	lastAt: number,
	now: number,
	intervalMs: number = SEND_LOG_BREAK_RECONNECT_INTERVAL_MS
): number {
	return lastAt > 0 ? Math.min(intervalMs, Math.max(0, intervalMs - (now - lastAt))) : 0;
}

// Test-only fault injection for the copy-progress false-fire repro: when HARPER_TEST_COPY_COMMIT_DELAY_ONCE_DB
// names a database, the FIRST copy-batch commit for it is delayed by HARPER_TEST_COPY_COMMIT_DELAY_MS (default
// 4000) at the top of onCommit. outstandingCommits stays elevated for the delay, so the commit-backlog
// back-pressure pause stays open that long — simulating a receiver whose apply is slow but progressing.
// One-shot per process so the copy converges promptly once the pause window has been exercised.
// Never arms in production: the env vars are set only by the regression test.
let copyCommitDelayForTestArmed = false;
export function maybeDelayCopyCommitForTest(databaseName?: string): Promise<void> | undefined {
	if (!process.env.HARPER_TEST_COPY_COMMIT_DELAY_ONCE_DB) return undefined;
	if (copyCommitDelayForTestArmed || process.env.HARPER_TEST_COPY_COMMIT_DELAY_ONCE_DB !== databaseName)
		return undefined;
	copyCommitDelayForTestArmed = true;
	const ms = Number(process.env.HARPER_TEST_COPY_COMMIT_DELAY_MS) || 4000;
	logger.warn?.(`[test] delaying first base-copy commit by ${ms}ms for db "${databaseName}"`);
	return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

// Test-only fault injection for the copy-finalization watchdog. When HARPER_TEST_COPY_FINALIZE_STALL_ONCE_DB
// names a database, the FIRST copy-cursor flush for it never settles on the RECEIVER: the copy's onCommit
// awaits it forever, so `maybeFinishCopy` never runs and the node parks in copy mode permanently — the wedge
// shape, but with the event loop still alive so a JS watchdog can act on it. One-shot per process, so the
// copy after the forced reconnect finalizes normally.
let copyFinalizeStallForTestArmed = false;
export function maybeStallCopyFinalizeForTest(databaseName?: string): Promise<never> | undefined {
	if (!process.env.HARPER_TEST_COPY_FINALIZE_STALL_ONCE_DB) return;
	if (copyFinalizeStallForTestArmed || process.env.HARPER_TEST_COPY_FINALIZE_STALL_ONCE_DB !== databaseName) return;
	copyFinalizeStallForTestArmed = true;
	logger.warn?.(`[test] stalling copy finalization flush for db "${databaseName}"`);
	return new Promise<never>(() => {});
}

// Test-only fault injection for harper-pro#642: one-shot per process, so a receiver watchdog reconnect
// reaches the normal setup path. Never arms in production — only the regression test sets the env var.
let subscriptionSetupStallForTestArmed = false;
export function maybeStallSubscriptionSetupForTest(databaseName?: string): Promise<never> | undefined {
	if (!process.env.HARPER_TEST_SUBSCRIPTION_SETUP_STALL_ONCE_DB) return;
	if (subscriptionSetupStallForTestArmed || process.env.HARPER_TEST_SUBSCRIPTION_SETUP_STALL_ONCE_DB !== databaseName)
		return;
	subscriptionSetupStallForTestArmed = true;
	logger.warn?.(`[test] stalling subscription setup before DB_SCHEMA for db "${databaseName}" (harper-pro#642)`);
	return new Promise<never>(() => {});
}

// Test-only fault injection for harper-pro#537 symptom characterization. When
// HARPER_TEST_INJECT_COPY_CURSOR_JSON is set on the RECEIVER node, the subscription handshake
// overrides the copyCursor with the JSON-parsed value — as if a prior interrupted copy had left a
// poisoned resume cursor in the __dbis__ store. This lets integration tests demonstrate the
// cursor-trust behavior (leader resumes at afterKey, skipping all earlier rows) without filesystem
// manipulation or a real interrupted copy. One-shot via env-clear so the post-test reconnect uses the
// real (absent) cursor.  Never arms in production: the env var is set only by the regression test.
export function maybeInjectCopyCursorForTest(existingCursor: any, databaseName?: string): any {
	if (!process.env.HARPER_TEST_INJECT_COPY_CURSOR_JSON) return existingCursor;
	if (existingCursor) return existingCursor; // never override a real cursor
	let injected: any;
	try {
		injected = JSON.parse(process.env.HARPER_TEST_INJECT_COPY_CURSOR_JSON);
	} catch {
		return existingCursor;
	}
	// Only fire for the named db (the JSON encodes { db, cursor }), so a two-database node doesn't
	// inject on the wrong database leg.
	if (injected.db && injected.db !== databaseName) return existingCursor;
	process.env.HARPER_TEST_INJECT_COPY_CURSOR_JSON = ''; // one-shot: clear so reconnect uses real cursor
	logger.warn?.(
		`[test] injecting synthetic copyCursor for cursor-trust characterization (harper-pro#537), db ${databaseName}`
	);
	return injected.cursor;
}

// Test-only fault injection for the harper-pro#537/#545 decode-drop recovery test. When
// HARPER_TEST_DECODE_FAIL_RECORD_PREFIX is set on the RECEIVER, the value decode for any record whose
// id starts with that prefix throws the field's torn-value error, driving the classify-skip catch
// below without needing a genuinely corrupt blob on the sender. This reproduces the wedge trigger
// (#521 closed-and-resumed on exactly this throw, looping forever) so the test can assert #545 skips
// it and keeps the leg alive. Never arms in production: the env var is set only by the regression test.
//
// The prefix is read ONCE at module load, not per record: the hook is called on the per-record
// receive-apply hot path, and a `process.env` read there is a native getter on every record. These
// test env vars are set before the Harper process starts, so a load-time read is both correct and
// free — the unset (production) path is a single cached-undefined check.
const DECODE_FAIL_RECORD_PREFIX_FOR_TEST = process.env.HARPER_TEST_DECODE_FAIL_RECORD_PREFIX;
export function maybeInjectDecodeFailureForTest(recordId: unknown): void {
	if (
		DECODE_FAIL_RECORD_PREFIX_FOR_TEST &&
		typeof recordId === 'string' &&
		recordId.startsWith(DECODE_FAIL_RECORD_PREFIX_FOR_TEST)
	) {
		throw new Error('Unexpected end of MessagePack data (test-injected, harper-pro#537)');
	}
}

// Test-only fault injection for the failed-frame hold/escalate test (harper#1162). HARPER_TEST_FAIL_APPLY on the
// RECEIVER is a list of `<recordId>:<deliveries>`; the first <deliveries> applies of each named record fail as a
// non-retryable apply error. Read once at module load, like the hook above.
const FAIL_APPLY_FOR_TEST = process.env.HARPER_TEST_FAIL_APPLY
	? new Map(
			process.env.HARPER_TEST_FAIL_APPLY.split(',').map((entry) => {
				const [recordId, deliveries] = entry.split(':');
				return [recordId, Number(deliveries)];
			})
		)
	: undefined;
export function maybeFailApplyForTest(event: any): void {
	const remaining = FAIL_APPLY_FOR_TEST?.get(event.id);
	if (!(remaining > 0)) return;
	FAIL_APPLY_FOR_TEST.set(event.id, remaining - 1);
	const failure = Promise.reject(new Error(`Apply failure for ${event.id} (test-injected, harper#1162)`));
	failure.catch(() => {});
	event.finished = failure;
}

// Test-only override for a source that resolved to NO resume cursor. Unarmed (production) it returns
// undefined and the caller requests a full copy (harper-pro#428). When HARPER_TEST_DISABLE_CURSORLESS_FULL_COPY=1
// is set on the RECEIVER it returns the pre-#428 start for a non-leader source — `now - 60s`, which silently
// skips whatever backlog the source holds that is older than a minute — so
// integrationTests/cluster/relayedOriginResumeGap.test.mjs can prove its convergence assertion catches that
// loss. Read per call: it runs once per subscription build.
export function maybeLegacyCursorlessResumeStartForTest(
	isLeader: boolean | undefined,
	now: number = Date.now()
): number | undefined {
	if (isLeader || process.env.HARPER_TEST_DISABLE_CURSORLESS_FULL_COPY !== '1') return undefined;
	return now - 60000;
}

/**
 * Mark an error as a *source-reported* blob unavailability: the sender told us (via a BLOB_CHUNK
 * `error` marker) that it cannot provide this blob — classically `ENOENT` because the blob was
 * evicted/expired at the origin. Set on the error the receive loop destroys the blob stream with, so
 * the blob-save `.catch` in `receiveBlobs` can tell it apart from a local/transient save fault.
 */
export function markSourceBlobUnavailable(error: Error, escalation?: BlobGapEscalation): Error {
	(error as { sourceBlobUnavailable?: boolean }).sourceBlobUnavailable = true;
	if (escalation) (error as { blobGapEscalation?: BlobGapEscalation }).blobGapEscalation = escalation;
	return error;
}

/** The escalation that reclassified this held delivery as unrecoverable, if the budget did (harper-pro#432). */
export function getBlobGapEscalation(error: unknown): BlobGapEscalation | undefined {
	return typeof error === 'object' && error !== null
		? (error as { blobGapEscalation?: BlobGapEscalation }).blobGapEscalation
		: undefined;
}

/**
 * Stamp the origin's forwarded read status on the destroy error. The frame handler cannot know whether
 * a delivery will hold the cursor (a peer can send error frames for file ids no record references), so
 * the save `.catch` — which does — is what budgets a 503 hold (harper-pro#432).
 */
export function markSourceBlobStatus(error: Error, status: unknown): Error {
	if (typeof status === 'number') (error as { sourceBlobStatus?: number }).sourceBlobStatus = status;
	return error;
}

/**
 * A source-reported 503 (transiently unavailable at the origin: a PENDING placeholder or read timeout)
 * — the one transient class the escalation budget bounds. Local save faults and code-less older senders
 * keep holding indefinitely.
 */
export function isBudgetedSourceBlobError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as { sourceBlobStatus?: number }).sourceBlobStatus === BLOB_UNAVAILABLE_STATUS
	);
}

/**
 * Whether a blob-save failure is unrecoverable *at the source* (see `markSourceBlobUnavailable`).
 * Such a blob cannot be re-streamed — a reconnect reproduces the identical error — so the receiver
 * advances the resume cursor past it (recorded loudly) rather than holding `hasBlobGap` forever and
 * wedging the whole connection. Local/transient save faults (disk full, mid-stream timeout) are NOT
 * this and still hold so a reconnect can re-save them. See harper-pro#403; the diverged record is
 * left for proactive blob backfill (harper-pro#388). Pure so the classification is unit-testable.
 */
export function isUnrecoverableSourceBlobError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as { sourceBlobUnavailable?: boolean }).sourceBlobUnavailable === true
	);
}

/**
 * Whether a sender-forwarded blob read-error denotes a PERMANENT failure at the origin — re-streaming on
 * reconnect reproduces the identical error, so the receiver may advance the resume cursor past it rather
 * than holding `hasBlobGap` forever and wedging the whole connection (harper-pro#403/#429). Two signals,
 * either of which marks permanent:
 *
 *   - `errorCode === 'ENOENT'` — the classic case: the blob was evicted/expired at the origin. Kept for
 *     pre-#1425 senders, whose read paths reject with the raw fs error (it carries `.code`).
 *   - `errorStatus` 404 or 500 — the HTTP-style status core PR harper#1425 attaches to `BlobReadError`.
 *     404 = the file is cleanly gone; 500 = confidently corrupt/incomplete (a self-consistent truncation,
 *     or an incomplete read after the writer finished — harper-pro#429). Both are unrecoverable.
 *
 * 503 (write-in-progress / read-timeout) is TRANSIENT and deliberately excluded, as are transient fs
 * faults (`EIO`, `EMFILE`) and a missing code/status (older sender that forwards neither) — all return
 * false so the receiver HOLDS the gap and a reconnect retries, never silently skipping a recoverable blob.
 *
 * NB once harper#1425 lands, core wraps even ENOENT into a code-less `BlobReadError(404)`, so the
 * `errorStatus` arm is what preserves the #405 advance-past for a missing source blob — not just the new
 * #429 incomplete case. The `errorCode` arm remains for senders still running pre-#1425 core.
 */
export function isPermanentSourceBlobErrorCode(errorCode: unknown, errorStatus?: unknown): boolean {
	return errorCode === 'ENOENT' || errorStatus === 404 || errorStatus === 500;
}

// Escalating waits for re-reading a source blob whose read failed with a 503 before forwarding the
// error to the receiver. The dominant 503 is a PENDING placeholder left by a concurrent replication
// receive (harper-pro#481) — a rolling population that heals within seconds at this node — while a
// forwarded 503 latches the receiver's blob gap and pins its resume cursor until a reconnect (#683).
// A few short in-place retries are far cheaper than that whole-link cost. Unjittered: the retried read is
// local, so there is no fleet to decorrelate, and full jitter would halve the time the placeholder gets to heal.
export const BLOB_SEND_RETRY_BACKOFF: BackoffOptions = { initialMs: 250, maxMs: 2000, maxAttempts: 4, jitter: 'none' };

/**
 * Whether a failed source blob read is worth retrying in place before forwarding the error to the
 * receiver: 503 means transiently unavailable at this node (pending replication receive, or a read
 * mid-write) — unlike the permanent classes above (ENOENT/404/500) or a local fs fault, both of which
 * should be forwarded immediately (#683).
 */
export function isRetriableSourceBlobReadError(error: unknown): boolean {
	return typeof error === 'object' && error !== null && (error as { statusCode?: number }).statusCode === 503;
}

/**
 * Whether `sendBlobs` should retry a failed source blob read in place instead of forwarding the
 * error frame (#683): only a 503-class fault, only while the receiver holds no partial state
 * (nothing sent yet), and never on a closed connection or one draining for worker shutdown (the peer
 * re-requests on reconnect, #527). The attempt bound is `BLOB_SEND_RETRY_BACKOFF`'s.
 */
export function shouldRetrySourceBlobRead(state: {
	error: unknown;
	sentAnyChunk: boolean;
	wsClosed: boolean;
	draining: boolean;
}): boolean {
	return !state.sentAnyChunk && !state.wsClosed && !state.draining && isRetriableSourceBlobReadError(state.error);
}

export type BlobGapEscalation = { cycles: number; heldMs: number; cohort?: boolean };
export type BlobGapEscalationBudget = ReturnType<typeof createBlobGapEscalationBudget>;

/**
 * One held delivery's identity across re-streams. Valid record ids use the same ordered-binary bytes
 * as the primary stores, then the whole tuple is hashed so no delimiter can alias two deliveries and
 * no user-controlled id remains retained on the long-lived connection. Invalid ids take a total,
 * non-throwing fallback because this runs inside the blob-save settlement chain.
 */
export function blobGapDeliveryKey(fileId: unknown, recordId: unknown, tableName?: string): string {
	const hash = createHash('sha256');
	updateBlobGapKeyHash(hash, safeBlobGapKeyText(fileId));
	updateBlobGapKeyHash(hash, tableName ?? '');
	try {
		updateBlobGapKeyHash(hash, toBufferKey(recordId as any));
	} catch {
		updateBlobGapKeyHash(hash, `invalid:${typeof recordId}`);
	}
	return hash.digest('base64url');
}

function updateBlobGapKeyHash(hash: Hash, part: string | Uint8Array): void {
	const length = typeof part === 'string' ? Buffer.byteLength(part) : part.byteLength;
	hash.update(`${length}:`).update(part);
}

function safeBlobGapKeyText(value: unknown): string {
	if (typeof value === 'string') return value;
	try {
		return `${typeof value}:${String(value)}`;
	} catch {
		return typeof value;
	}
}

// Active socket generations (ones that held a delivery or settled a tracked one) a delivery may go unseen
// before its entry is dropped. The #683 timer reconnects precisely to re-stream every held delivery, so
// one that two such generations did not re-hold has healed, been skipped past, or been superseded by a
// new source file id — it will never be charged again and would otherwise occupy the budget for the
// process lifetime. Sockets that die before settling anything (a peer in a restart loop, a copy the
// watchdogs keep terminating) do not count, so an unstable link cannot reset a held delivery's clock.
const BLOB_GAP_RETIRE_AFTER_GENERATIONS = 2;

/**
 * Cross-reconnect escalation budget for held source-blob gaps (harper-pro#432; policy in
 * replication/DESIGN.md item 8). Lives on the persistent `NodeReplicationConnection`; charges one cycle
 * per socket generation per delivery. Invariants the wiring relies on: exhaustion is STICKY until a
 * successful save of that delivery (forgetting it lets two deliveries with offset phases leapfrog
 * forever); a charge or resolve from a generation older than the newest begun is ignored (a retired
 * socket's late settlements must not touch the live budget); live progress is never dropped for room,
 * and every hold has a terminal bound even at capacity — the oldest exhausted entry not re-held this
 * generation makes room, and a hold that still cannot be tracked is charged against one shared cohort
 * entry with the same bounds (it conflates its members, which is why `maxTracked` is generous; without
 * it, `maxTracked + 1` persistent gaps could rotate forever with no gap-free generation). Entries unseen
 * for BLOB_GAP_RETIRE_AFTER_GENERATIONS active socket generations are retired.
 */
export function createBlobGapEscalationBudget(opts: {
	maxCycles: number;
	maxHoldMs: number;
	maxTracked?: number;
	now?: () => number;
	generation?: number;
	onCapacity?: (tracked: number) => void;
}) {
	const maxTracked = opts.maxTracked ?? BLOB_GAP_BUDGET_MAX_TRACKED;
	const now = opts.now ?? (() => performance.now());
	type Entry = { firstHeldAt: number; cycles: number; lastGeneration: number; lastEpoch: number; exhausted: boolean };
	const held = new Map<string, Entry>();
	let cohort: Entry | undefined;
	let currentGeneration = opts.generation ?? 0;
	let capacityWarnedGeneration = -1;
	// Activity epochs: one per socket generation that held a delivery or settled a tracked one. Unrelated
	// successful saves do not count — a socket that dies after saving other blobs but before reaching the
	// held delivery must not look like a generation that could have re-held it.
	let activeEpoch = 0;
	let activeGeneration = -1;
	const noteActivity = (generation: number) => {
		if (generation !== activeGeneration) {
			activeGeneration = generation;
			activeEpoch++;
		}
	};
	const isStale = (generation: number) => {
		if (generation < currentGeneration) return true;
		currentGeneration = generation;
		return false;
	};
	const newEntry = (at: number): Entry => ({
		firstHeldAt: at,
		cycles: 0,
		lastGeneration: -1,
		lastEpoch: activeEpoch,
		exhausted: false,
	});
	const advance = (entry: Entry, generation: number, at: number): BlobGapEscalation | undefined => {
		entry.lastEpoch = activeEpoch;
		if (entry.lastGeneration !== generation) {
			entry.cycles++;
			entry.lastGeneration = generation;
		}
		const heldMs = at - entry.firstHeldAt;
		if (!entry.exhausted) {
			entry.exhausted =
				(opts.maxCycles > 0 && entry.cycles >= opts.maxCycles) || (opts.maxHoldMs > 0 && heldMs >= opts.maxHoldMs);
		}
		return entry.exhausted ? { cycles: entry.cycles, heldMs } : undefined;
	};
	// Oldest exhausted entry this socket has not re-held (Map iteration is insertion order): its record
	// was skipped past, so dropping it touches no live progress; a re-held one keeps its stickiness.
	const evictExhausted = (generation: number): boolean => {
		for (const [key, entry] of held) {
			if (entry.exhausted && entry.lastGeneration < generation) {
				held.delete(key);
				return true;
			}
		}
		return false;
	};
	return {
		beginGeneration(generation: number): void {
			if (generation <= currentGeneration) return;
			currentGeneration = generation;
			const silentSince = activeEpoch - BLOB_GAP_RETIRE_AFTER_GENERATIONS;
			for (const [key, entry] of held) {
				if (entry.lastEpoch <= silentSince) held.delete(key);
			}
			if (cohort && cohort.lastEpoch <= silentSince) cohort = undefined;
		},
		/**
		 * `key` is holding the cursor in socket `generation`; returns the escalation to apply once its budget
		 * is exhausted, else undefined (keep holding).
		 */
		charge(key: string, generation: number): BlobGapEscalation | undefined {
			if (isStale(generation)) return undefined;
			noteActivity(generation);
			const at = now();
			let entry = held.get(key);
			if (!entry) {
				if (held.size >= maxTracked && !evictExhausted(generation)) {
					if (capacityWarnedGeneration !== generation) {
						capacityWarnedGeneration = generation;
						try {
							opts.onCapacity?.(held.size);
						} catch {}
					}
					cohort ??= newEntry(at);
					const escalation = advance(cohort, generation, at);
					return escalation && { ...escalation, cohort: true };
				}
				entry = newEntry(at);
				held.set(key, entry);
			}
			return advance(entry, generation, at);
		},
		/** `key` is settled (saved, or skipped past for good); a later hold of it starts a fresh budget. */
		resolve(key: string, generation: number): void {
			if (held.size === 0 || isStale(generation)) return;
			if (held.delete(key)) noteActivity(generation);
		},
		get size(): number {
			return held.size;
		},
	};
}

// A module-level factory so the budget, which outlives every socket, retains only these two strings and
// not the allocating socket's whole replicateOverWS scope.
function blobGapCapacityWarning(peer: string, database: string): (tracked: number) => void {
	return (tracked) =>
		logger.warn?.(
			`Blob-gap escalation budget for ${peer} (db: "${database}") is tracking ${tracked} held deliveries, its capacity; ` +
				`further held deliveries share one capacity budget until a tracked one settles (harper-pro#432)`
		);
}

export function describeBlobGapEscalation(
	escalation: BlobGapEscalation,
	limits: { maxCycles: number; maxHoldMs: number }
): string {
	return (
		`blob-gap escalation budget exhausted after ${escalation.cycles} reconnect cycle(s) holding it for ${Math.round(escalation.heldMs)}ms ` +
		`(limits: ${limits.maxCycles || 'no'} cycles / ${limits.maxHoldMs || 'no'} ms` +
		(escalation.cohort
			? '; charged against the shared capacity budget, the connection tracks its maximum of held deliveries'
			: '') +
		')'
	);
}

const scheduleNotKeptCleanupDefault = (cleanup: () => unknown) => setTimeout(cleanup, 60_000).unref();
let scheduleNotKeptCleanup: (cleanup: () => unknown) => unknown = scheduleNotKeptCleanupDefault;
export function scheduleNotKeptCleanupForTest(scheduler?: (cleanup: () => unknown) => unknown) {
	scheduleNotKeptCleanup = scheduler ?? scheduleNotKeptCleanupDefault;
}

/**
 * A live identity-tie delivery on a stream a repair_blob_data fetch has bound must not adopt a file other
 * than its own repair target, or its stored record stays on the damaged one while the cursor moves past it.
 */
export function liveRepairBlockedBySweep(
	sweepDelivery: boolean | undefined,
	targetFileId: string | undefined,
	streamFileId: string | undefined,
	sweptStream: boolean | undefined
): boolean {
	return !sweepDelivery && !!targetFileId && !!sweptStream && !!streamFileId && streamFileId !== targetFileId;
}

/**
 * Whether the stored row is still the version a sweep fetched for and still references every repair target,
 * read when the answer arrives: a row written since must not get its old file back.
 */
async function storedRowStillMatches(
	table: any,
	key: unknown,
	repair: { repairTargets?: any[]; repairVersion?: number }
): Promise<boolean> {
	try {
		const stored = await table?.primaryStore.getEntry(key);
		if (!stored || stored.version !== repair.repairVersion) return false;
		const referenced = collectRetainedFileIds(stored.value);
		return !!repair.repairTargets?.every((target) => referenced?.has(getFileId(target)));
	} catch {
		return false;
	}
}

export function sweepRepairTargets(
	answer: { version?: number; originNode?: string },
	repair: { repairTargets?: any[]; repairVersion?: number; repairOrigin?: string }
): any[] | undefined {
	const { repairTargets, repairVersion, repairOrigin } = repair;
	if (!repairTargets || repairVersion == null || repairOrigin == null) return undefined;
	return answer.version === repairVersion && answer.originNode === repairOrigin ? repairTargets : undefined;
}

/**
 * For an incoming record that is a provable identity-tie DUPLICATE of the locally stored record
 * (same version AND same source node — the exact condition core's apply loop uses to drop it),
 * return the stored record's file-backed blobs positionally, with `undefined` at positions whose
 * file is healthy and the existing Blob at positions whose file is missing/incomplete. The
 * receive path streams the re-delivered bytes INTO those existing fileIds (core
 * `repairBlobFile`), healing the dangling reference the tie-skip would otherwise preserve forever
 * (harper-pro#699 — a transiently-failed save leaves a PENDING stub, harper-pro#481, and the
 * re-stream otherwise lands under a fresh fileId the record never references). Returns null when
 * this record is not a tie, has no stored counterpart, or has no damaged blob — the caller then
 * uses the normal fresh-save path. A tie guarantees content identity, so bytes-for-bytes overwrite
 * of the existing file is sound; positional pairing is sound for the same reason (identical
 * structure). MaybePromise reads are awaited because resumed spans are commonly cold. Never
 * throws: any read/decode surprise returns null (normal path, no repair).
 */
export async function collectBlobRepairTargets(
	tableDecoder: any,
	id: any,
	incomingVersion: number,
	sourceNodeId: number | undefined,
	blobFileDamaged: (blob: any) => Promise<boolean | undefined> | boolean | undefined,
	declines?: Record<string, number>,
	preloadedEntry?: any
): Promise<any[] | null> {
	const decline = (reason: string) => {
		if (declines) declines[reason] = (declines[reason] ?? 0) + 1;
		return null;
	};
	try {
		if (sourceNodeId === undefined) return decline('no-source-node');
		let existing = preloadedEntry;
		if (existing === undefined) {
			existing = tableDecoder?.getEntry?.(id);
			if (existing && typeof existing.then === 'function') existing = await existing;
		}
		if (!existing) return decline('no-stored-entry');
		if (existing.version !== incomingVersion) return decline('version-mismatch');
		if ((existing.nodeId ?? 0) !== sourceNodeId) return decline('node-mismatch');
		const blobs: any[] = [];
		findBlobsInObject(existing.value, (blob: any) => {
			blobs.push(blob);
		});
		// Single-blob rows only: with one stored blob the incoming record's (single) blob stream is
		// unambiguously its counterpart. Multi-blob rows would require pairing the stored blobs to the
		// incoming decode callbacks positionally — an unverified cross-traversal ordering assumption
		// where a mismatch writes one field's bytes into another field's file — so they are left to
		// backfill (harper-pro#388). The field population is single-blob rows.
		if (blobs.length !== 1) return decline(blobs.length === 0 ? 'no-file-blobs' : 'multi-blob');
		const damaged = await blobFileDamaged(blobs[0]);
		return damaged === true ? [blobs[0]] : decline(damaged === false ? 'healthy' : 'not-probeable');
	} catch {
		return decline('error');
	}
}

const COPY_TAIL_CLOCK_SKEW_MS = 60_000;
const COPY_FRAME_NOT_TIED = Object.freeze({ tie: false, repairTargets: null });
const COPY_FRAME_TIED: { readonly tie: boolean; readonly repairTargets: null; readonly storedBlob?: any } =
	Object.freeze({ tie: true, repairTargets: null });

/**
 * The stored-state decision for a blob-carrying copy frame, from one stored-entry read: `tie` when the
 * frame may be skipped as a durable identity tie, else the in-place repair targets for a same-version,
 * same-node row whose stored blob is damaged. Asked on every copy frame, cursor or not: a reconnect
 * that banked no copy cursor is another full copy over committed rows, possibly on PENDING stubs. A
 * cold entry is awaited, unlike the live leading-duplicate skip, because repair needs the stored row.
 *
 * `storedBlobSaving`, when given, names a stored blob whose save this receiver started and has not
 * settled: a tie on it is skipped rather than repaired, since a repair cannot take the file lock that
 * save holds. A transient failure of that save holds the cursor; one escalated as unrecoverable at the
 * source forfeits this re-delivery as it forfeits every other.
 */
export async function resolveCopyFrameStoredBlobs(
	tableDecoder: any,
	id: any,
	incomingVersion: number,
	sourceNodeId: number | undefined,
	blobFileDamaged: (blob: any) => Promise<boolean | undefined> | boolean | undefined,
	declines: Record<string, number>,
	verifyBlobs?: (value: unknown) => Promise<boolean>,
	storedBlobSaving?: (blob: any) => boolean
): Promise<{ readonly tie: boolean; readonly repairTargets: any[] | null; readonly storedBlob?: any }> {
	let entry: any;
	try {
		entry = tableDecoder?.getEntry?.(id);
		if (entry && typeof entry.then === 'function') entry = await entry;
	} catch {
		declines['entry-read-error'] = (declines['entry-read-error'] ?? 0) + 1;
		return COPY_FRAME_NOT_TIED;
	}
	if (entry == null || entry.version !== incomingVersion || (entry.nodeId ?? 0) !== sourceNodeId)
		return COPY_FRAME_NOT_TIED;
	let storedBlob: any;
	if (storedBlobSaving) {
		let saving = false;
		let count = 0;
		try {
			findBlobsInObject(entry.value, (blob: any) => {
				// an inline blob has no transfer of its own
				if (getFileId(blob) === null) return;
				storedBlob = blob;
				count++;
				if (storedBlobSaving(blob)) saving = true;
			});
		} catch {}
		if (count !== 1) storedBlob = undefined;
		// with any blob still saving there is nothing to repair; only a single blob can be aliased (no storedBlob otherwise)
		if (saving) return { tie: true, repairTargets: null, storedBlob };
	}
	if (await isDurableIdentityTie(entry, incomingVersion, sourceNodeId, true, verifyBlobs))
		return storedBlobSaving ? { tie: true, repairTargets: null, storedBlob } : COPY_FRAME_TIED;
	const repairTargets = await collectBlobRepairTargets(
		tableDecoder,
		id,
		incomingVersion,
		sourceNodeId,
		blobFileDamaged,
		declines,
		entry
	);
	return repairTargets ? { tie: false, repairTargets } : COPY_FRAME_NOT_TIED;
}

/**
 * Whether a `replicateOverWS` closure no longer owns its (peer, db) link (#683). `wsClosed` alone
 * is NOT sufficient: `forceReconnect`'s teardown of the old socket is best-effort and may never
 * fire 'close' (the #420 open-but-idle wedge), while the replacement installs a new `socket` on
 * the shared connection object — so ownership is socket identity, the same test the close handler
 * uses. An inbound connection (no `connection` object) degrades to `wsClosed`.
 */
export function isConnectionSuperseded(
	wsClosed: boolean,
	connection: { socket?: unknown } | null | undefined,
	ws: unknown
): boolean {
	return wsClosed || (connection != null && connection.socket !== ws);
}

/**
 * Repeating reconnect timer for a held blob gap (#683). `hasBlobGap` latches on the first transient
 * blob-save failure and nothing in the connection's lifetime clears it — only a reconnect (fresh
 * connection state) re-streams the gapped blob, whose source-side fault typically heals within
 * seconds. A gapped connection keeps flowing frames and answering pings, so no byte/frame watchdog
 * ever notices it; without this timer the durable cursors stay pinned until an UNRELATED reconnect
 * happens along (observed 3.7h in the field), and each such reconnect resumes a whole-table base
 * copy. Armed at the first latch; fires `onGapHeld` after each `timeoutMs` the connection remains
 * up, re-arming itself — `forceReconnect()` can be a no-op (a retry already scheduled and later
 * abandoned), and a one-shot fire landing there would leave the wedge unbounded again. `stop()`
 * cancels on connection close.
 */
export function createBlobGapReconnectTimer(opts: { timeoutMs: number; onGapHeld: () => void }): {
	arm: () => void;
	stop: () => void;
	isArmed: () => boolean;
} {
	let timer: NodeJS.Timeout | undefined;
	const arm = () => {
		if (timer) return;
		timer = setTimeout(() => {
			timer = undefined;
			arm();
			// A throw from the callback in a bare timer would crash the worker — and, re-armed, repeat
			// the crash every cycle. The callback logs before acting, so swallowing loses no signal.
			try {
				opts.onGapHeld();
			} catch {}
		}, opts.timeoutMs);
		timer.unref?.();
	};
	return {
		arm,
		stop() {
			if (timer) clearTimeout(timer);
			timer = undefined;
		},
		isArmed: () => timer !== undefined,
	};
}

/**
 * Create the PassThrough that receives a blob's bytes on the way to its file store. It carries a no-op
 * `'error'` listener from creation so that destroying it with an error — most importantly the blobsTimer
 * sweep tearing down a blob whose save never wired up, leaving the stream orphaned in `blobsInFlight`
 * after an app/source error (harper-pro#1337) — cannot promote a stream `'error'` into a process-level
 * uncaughtException. saveBlob's pipeline still observes and reports real errors via its completion
 * callback; this listener only suppresses the unhandled-error crash, never the handling.
 */
export function createBlobReceiveStream(idleTimeoutMs?: number): PassThrough {
	const stream = new PassThrough();
	stream.on('error', () => {});
	// Arm core's source-idle watchdog (harper#1444) on this receive source: a sender that stops mid-blob
	// without a closing/error BLOB_CHUNK would otherwise leave writeBlobWithStream's pipeline waiting
	// forever, pinning the per-database apply consumer at lastReceivedStatus="Receiving". The watchdog is
	// off in core by default — bounding a source's liveness is the owning caller's job — so the replication
	// receiver, which knows its source is a network-fed PassThrough that can wedge, opts in here.
	if (idleTimeoutMs && idleTimeoutMs > 0)
		(stream as { blobStreamIdleTimeoutMs?: number }).blobStreamIdleTimeoutMs = idleTimeoutMs;
	return stream;
}

/**
 * On reconnect the follower reads its persisted copy-resume cursor (`{copyStartTime, currentTable,
 * afterKey}` under `dbisDB[Symbol.for('copyCursor'), nodeId]`) and forwards it to the leader so the
 * bulk copy can resume mid-stream. If the cursor on disk is malformed — specifically `currentTable`
 * missing or nullish (harper-pro#321) — the leader's resume check falls into the warn-and-recopy
 * branch on every reconnect: the cluster never converges, and COPY_COMPLETE never arrives to clear
 * the cursor while the loop is active.
 *
 * Recovery: detect the bad cursor and remove it from disk so the next subscription request goes out
 * as a clean full-copy request instead of forwarding the malformed value. Returns the cursor
 * unchanged when well-formed; returns `undefined` after a side-effecting `remove` when malformed.
 *
 * Exported so the predicate + side effect can be exercised in isolation by
 * `unitTests/replication/discardMalformedCopyCursor.test.mjs`; production callers go through
 * `replicateOverWS`.
 */
export function discardMalformedCopyCursor(
	copyCursor: DbisCursor | undefined,
	dbisDB: DbisStore | undefined,
	nodeId: any,
	warn?: () => void
): DbisCursor | undefined {
	// copyCursor is DbisCursor | undefined (not any) so the #485 invariant reaches this path too: passing a
	// raw dbisDB.get() result (a MaybePromise on a RocksDB cache miss) is a tsc error here, not a Promise that
	// reads as malformed and gets remove()d from disk — i.e. a spurious full-recopy on reconnect (#321).
	if (!copyCursor || copyCursor.currentTable) return copyCursor;
	warn?.();
	if (nodeId !== undefined) dbisDB?.remove?.([Symbol.for('copyCursor'), nodeId]);
	return undefined;
}

type MaybePromise<T> = T | Promise<T>;

/**
 * A per-source resume cursor as stored in the `__dbis__` store under `[Symbol.for('seq'|'copyCursor'), id]`:
 * a `seq` row (`{ seqId, nodes, lastTxnTime }`) or a `copyCursor` row (`{ copyStartTime, currentTable, … }`).
 * All fields optional because the two shapes share one keyspace; consumers read the subset they expect.
 */
type DbisCursor = {
	seqId?: number;
	nodes?: any[];
	lastTxnTime?: number;
	copyStartTime?: number;
	currentTable?: string;
	afterKey?: any;
	copyOrder?: number;
	cloneAttempt?: string;
	widened?: boolean;
	fullCoverage?: boolean;
	restartFullCopy?: boolean;
	maxCopiedVersionByOrigin?: Record<number, number>;
};

/**
 * Typed view of the raw `__dbis__` store for the resume-cursor read path. `get()` is honestly a
 * `MaybePromise` (RocksDB returns a Promise on a block-cache miss), so any *synchronous* consumption of
 * `get()` — `store.get(k)?.seqId`, truthiness, spread — is a compile error: use `getSync()` (forces the
 * inline read) or `await`. Everything else (`put`/`remove`/`getRange`/…) falls through the index signature,
 * so there is no broad retype / blast radius. This makes the #484 fix a compile-time invariant: see
 * readDbisCursorSync below. (harper-pro#485; mirrors the `NodeStore` typing in knownNodes.ts / #477.)
 */
export type DbisStore = {
	get(key: any): MaybePromise<DbisCursor | undefined>;
	getSync(key: any): DbisCursor | undefined;
	[key: string]: any;
};

/**
 * Synchronous point-read of a per-source replication resume cursor (`seq` or `copyCursor`) from the raw
 * __dbis__ store.
 *
 * getSync (not get): __dbis__ is RocksDB, whose get() is a MaybePromise — it returns the value when the
 * key is in the block cache / memtable, but a *Promise* on a cache miss that needs a disk read. The
 * subscription handshake runs right after a restart/upgrade, exactly when the cursor key is cold. An
 * un-awaited get() there returns a Promise: for a `seq` row `Promise?.seqId` is undefined, so startTime
 * collapses to 1 and the handshake treats a node with a valid persisted cursor as having no resume point
 * — forcing an unnecessary FULL COPY. This is worse the larger the system database, since more block-cache
 * pressure makes the seq key likelier to be evicted (the field signature: large-system-DB nodes full-copy
 * on upgrade while small ones resume incrementally). For a `copyCursor` row the Promise reads as a
 * malformed/absent cursor and an interrupted-copy resume point is dropped. getSync forces the inline read
 * regardless of cache state, mirroring the writer (core Table.ts updateRecordedSequenceId, nodeIdMapping.ts).
 *
 * Exported for unit coverage (unitTests/replication/readDbisCursorSync.test.mjs); production callers go
 * through `replicateOverWS`.
 */
export function readDbisCursorSync(
	dbisDB: DbisStore | undefined,
	kind: 'seq' | 'copyCursor' | 'cloneCopyComplete',
	id: any
): DbisCursor | undefined {
	// getSync is load-bearing here: reverting it to get() would return a MaybePromise that no longer
	// satisfies the DbisCursor | undefined return type — a tsc error, not a silent full-copy regression.
	return dbisDB?.getSync([Symbol.for(kind), id]);
}

export function matchesCloneCopyCompletion(marker: DbisCursor | undefined, cloneAttempt: string | undefined): boolean {
	return (
		typeof cloneAttempt === 'string' &&
		marker?.cloneAttempt === cloneAttempt &&
		typeof marker.copyStartTime === 'number' &&
		Number.isFinite(marker.copyStartTime)
	);
}

/**
 * A database's local subscription: either the resolved `IterableEventQueue` that `Replicator.subscribe()`
 * registers, or the still-unresolved placeholder Promise a connection is handed before that registration
 * happens (see createPendingDatabaseSubscription).
 */
export type DatabaseSubscription = {
	then?: unknown; // present only on the unresolved placeholder
	retired?: boolean; // an expired placeholder, or a subscription whose stores closed; never usable again
	auditStore?: any;
	dbisDB?: DbisStore;
	[key: string]: any;
};

/**
 * The audit + `__dbis__` stores for a database, resolved without requiring its local subscription to
 * have been registered yet. Both stores are per-DATABASE (`rootStore.auditStore` / `rootStore.dbisDb`,
 * surfaced on every table of the database); the subscription queue is only a carrier that
 * `Replicator.subscribe()` copies them onto from the first table that registers.
 *
 * That distinction is load-bearing. Until the registration happens, a connection's subscription is an
 * unresolved placeholder Promise whose `auditStore`/`dbisDB` are `undefined`. Reading them off it made
 * "this thread has not registered the subscription yet" indistinguishable from "this source has no
 * resume cursor": `nodeId` came back undefined, no `seq` cursor resolved, `startTime` collapsed to 1
 * and the handshake requested a FULL DATABASE COPY while a current cursor sat on disk — on every
 * restart, for every database that lost the race (harper-pro#622). Same failure shape as the
 * MaybePromise read in readDbisCursorSync above, a different source of `undefined`.
 *
 * Returns empty stores only when the database has no local tables at all — an empty node bootstrapping
 * from its leader, which is the case a full copy genuinely exists for.
 *
 * Exported for unit coverage (unitTests/replication/resolveDatabaseStores.test.mjs).
 */
export function resolveDatabaseStores(
	subscription: DatabaseSubscription | undefined,
	tables: Record<string, any> | undefined
): { auditStore?: any; dbisDB?: DbisStore } {
	// Never read the stores off an unresolved placeholder; it carries neither.
	const resolved = subscription?.then ? undefined : subscription;
	let auditStore = resolved?.auditStore;
	let dbisDB = resolved?.dbisDB;
	if (!auditStore || !dbisDB) {
		for (const tableName in tables) {
			const table = tables[tableName];
			auditStore ??= table?.auditStore;
			dbisDB ??= table?.dbisDB;
			if (auditStore && dbisDB) break;
		}
	}
	return { auditStore, dbisDB };
}

const SETUP_TIMED_OUT = Symbol('setup timed out');

async function awaitWithTimeoutOutcome<T>(
	value: T | PromiseLike<T> | undefined,
	timeout: number
): Promise<T | undefined | typeof SETUP_TIMED_OUT> {
	if (!value || typeof (value as any).then !== 'function') return value as T | undefined;
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			value,
			new Promise<typeof SETUP_TIMED_OUT>((resolve) => {
				timer = setTimeout(() => resolve(SETUP_TIMED_OUT), timeout);
				timer.unref();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export async function awaitWithTimeout<T>(
	value: T | PromiseLike<T> | undefined,
	timeout: number
): Promise<T | undefined> {
	const outcome = await awaitWithTimeoutOutcome(value, timeout);
	return outcome === SETUP_TIMED_OUT ? undefined : outcome;
}

/**
 * Resolve the two sender-side gates that precede DB_SCHEMA/replay, reporting the exact gate that failed
 * to settle. Rejections intentionally propagate to the existing subscription-handler catch; only timeout
 * is converted to `undefined` so the caller can close and retry without losing the durable cursor.
 */
export async function resolveSendSubscriptionSetup<TAuthorization, TDatabase>(
	authorizationSubscription: TAuthorization | PromiseLike<TAuthorization> | undefined,
	databaseSubscription: TDatabase | PromiseLike<TDatabase> | undefined,
	timeout: number,
	onFailure: (gate: 'authorization' | 'database', reason: 'timeout' | 'unavailable') => void
): Promise<TDatabase | undefined> {
	if (authorizationSubscription) {
		const resolvedAuthorizationSubscription = await awaitWithTimeoutOutcome(authorizationSubscription, timeout);
		if (resolvedAuthorizationSubscription === SETUP_TIMED_OUT || !resolvedAuthorizationSubscription) {
			onFailure('authorization', resolvedAuthorizationSubscription === SETUP_TIMED_OUT ? 'timeout' : 'unavailable');
			return;
		}
	}
	const resolvedDatabaseSubscription = await awaitWithTimeoutOutcome(databaseSubscription, timeout);
	if (resolvedDatabaseSubscription === SETUP_TIMED_OUT || !resolvedDatabaseSubscription) {
		onFailure('database', resolvedDatabaseSubscription === SETUP_TIMED_OUT ? 'timeout' : 'unavailable');
		return;
	}
	return resolvedDatabaseSubscription;
}

/**
 * Await a database subscription that may still be the pending placeholder, bounded by `timeout` ms.
 * Resolves to the registered `IterableEventQueue`, or to `undefined` if the registration did not land in
 * time. A subscription that is already resolved (or absent) is returned as-is without yielding.
 *
 * `backpressure` (the receive path's `addPauseReason`/`removePauseReason`) is applied around the wait and
 * ONLY around a wait that actually happens. It is load-bearing rather than defensive: the receive path
 * awaits this from inside the serialized `messageProcessing` chain, but blocking that chain does not stop
 * `ws.on('message')` from appending closures that each retain a whole inbound `body` — so without pausing
 * the socket, a peer mid-copy queues a full timeout's worth of large frames and exhausts the worker heap
 * before the timeout can close the connection. Paired in a `finally` so the pause is balanced on every
 * outcome, including a rejection.
 */
export async function awaitPendingSubscription(
	subscription: DatabaseSubscription | undefined,
	timeout: number,
	backpressure?: { pause: () => void; resume: () => void }
): Promise<DatabaseSubscription | undefined> {
	if (!subscription?.then) return subscription;
	backpressure?.pause();
	try {
		return await awaitWithTimeout(subscription, timeout);
	} finally {
		backpressure?.resume();
	}
}

export function isSubscriptionSetupProgressFrame(
	command: number | undefined,
	requestedDatabase: string | undefined,
	frameDatabase: string | undefined,
	requestId: number | undefined,
	frameRequestId: number | undefined
): boolean {
	return (
		command === DB_SCHEMA &&
		requestId !== undefined &&
		frameDatabase === requestedDatabase &&
		frameRequestId === requestId
	);
}

/**
 * The blob codecs this node is willing to receive in stored (compressed) form, advertised in the
 * NODE_NAME capabilities object. A peer that sees the advertisement may stream a deflate-stored
 * blob's raw body instead of inflating it (harper#2443); a peer that sees nothing sends today's
 * inflated stream, so mixed-version clusters are unaffected. HARPER_REPLICATION_ACCEPT_BLOB_CODECS
 * is the operational kill switch: set it to '0'/'false'/'none' to stop advertising (existing
 * stored blobs are untouched; only future transfers revert to inflated form).
 */
export function acceptedBlobCodecs(env: NodeJS.ProcessEnv = process.env): string[] {
	const raw = env.HARPER_REPLICATION_ACCEPT_BLOB_CODECS;
	if (raw != null && ['0', 'false', 'none', ''].includes(raw.trim().toLowerCase())) return [];
	return ['deflate'];
}

/** The peer's advertised stored-blob codecs, from the NODE_NAME capabilities object (message[4]). */
export function parseAcceptedBlobCodecs(capabilities: unknown): Set<string> {
	const codecs = (capabilities as { acceptBlobCodecs?: unknown })?.acceptBlobCodecs;
	return new Set(Array.isArray(codecs) ? codecs.filter((codec) => typeof codec === 'string') : []);
}

export function resolveSubscriptionSetupCapability(
	capabilities: any,
	localTimeoutMs: number,
	usePeerBudget = true
): { supported: boolean; timeoutMs: number } {
	return subscriptionSetupCapabilityFrom(resolvePeerCapabilities(capabilities), localTimeoutMs, usePeerBudget);
}

export function createSubscriptionSetupWatchdog(opts: { timeoutMs: number | (() => number); onTimeout: () => void }): {
	arm: () => void;
	complete: () => void;
	pause: () => void;
	resume: () => void;
	stop: () => void;
} {
	let timer: NodeJS.Timeout | undefined;
	let pending = false;
	let pauseDepth = 0;
	// Remaining budget (ms) for the current pending window, consumed as time elapses. Only `arm()`
	// resets it to a full window (a superseding request); `pause()`/`resume()` preserve whatever was
	// left, so a link with recurring, short back-pressure pauses can't keep re-granting a full window
	// forever and never trip this independent recovery net.
	let remainingMs = 0;
	let scheduledAt = 0;
	const clearTimer = () => {
		if (timer) {
			clearTimeout(timer);
			timer = undefined;
		}
	};
	const fire = () => {
		timer = undefined;
		pending = false;
		opts.onTimeout();
	};
	const schedule = () => {
		clearTimer();
		if (!pending || pauseDepth > 0) return;
		scheduledAt = performance.now(); // monotonic — immune to wall-clock adjustments
		timer = setTimeout(fire, remainingMs).unref();
	};
	return {
		arm() {
			pending = true;
			remainingMs = typeof opts.timeoutMs === 'function' ? opts.timeoutMs() : opts.timeoutMs;
			schedule();
		},
		complete() {
			pending = false;
			clearTimer();
		},
		pause() {
			if (pauseDepth++ > 0) return;
			if (pending && timer) remainingMs = Math.max(0, remainingMs - (performance.now() - scheduledAt));
			clearTimer();
		},
		resume() {
			if (pauseDepth === 0 || --pauseDepth > 0) return;
			schedule();
		},
		stop() {
			pending = false;
			clearTimer();
		},
	};
}

/**
 * Create (and register) the placeholder used for a database whose local subscription queue does not
 * exist yet: `Replicator.subscribe()` runs when the first table of the database is set up on this
 * thread, which can happen after a replication connection is accepted or an outbound subscription is
 * requested. It resolves to the real `IterableEventQueue` when `Replicator.subscribe()` calls `.ready`.
 *
 * Consumers must treat a subscription with a `.then` as unresolved and never read `send`/`auditStore`/
 * `dbisDB` off it — see resolveDatabaseStores and harper-pro#622.
 */
export function createPendingDatabaseSubscription(
	databaseName: string,
	subscriptions: Map<string, any> = databaseSubscriptions
): DatabaseSubscription {
	let ready: (subscription: any) => void;
	const pending: DatabaseSubscription = new Promise((resolve) => (ready = resolve)) as any;
	pending.ready = ready;
	// Register in the same map the resolver reads, so Replicator.subscribe() finds and resolves this one.
	subscriptions.set(databaseName, pending);
	return pending;
}

export function activeDatabaseSubscription(subscription?: DatabaseSubscription): DatabaseSubscription | undefined {
	return subscription?.retired ? undefined : subscription;
}

function storeClosing(store: any): boolean {
	const status = store?.status;
	return status === 'closing' || status === 'closed';
}

export function databaseSubscriptionClosed(subscription?: DatabaseSubscription): boolean {
	if (!subscription || subscription.then) return false;
	const { auditStore, dbisDB } = subscription;
	// a standalone legacy LMDB audit root has no rootStore, and a database close shuts dbisDB before the root
	return storeClosing(auditStore?.rootStore ?? auditStore) || storeClosing(dbisDB);
}

const retiredQueueSessionChecks = new Set<(retired: DatabaseSubscription) => void>();

export function retireDatabaseSubscription(
	databaseName: string,
	subscription: DatabaseSubscription,
	subscriptions: Map<string, any>
): void {
	if (subscription.retired) return;
	subscription.retired = true;
	if (subscriptions.get(databaseName) === subscription) subscriptions.delete(databaseName);
	try {
		subscription.close?.();
	} catch (error) {
		logger.warn?.('could not close the retired subscription queue for', databaseName, error);
	}
	for (const closeIfBound of retiredQueueSessionChecks) {
		try {
			closeIfBound(subscription);
		} catch (error) {
			logger.warn?.('could not close a replication session for the retired subscription to', databaseName, error);
		}
	}
}

export function retireClosedDatabaseSubscriptions(subscriptions: Map<string, any>): void {
	for (const [databaseName, subscription] of subscriptions) {
		if (databaseSubscriptionClosed(subscription)) retireDatabaseSubscription(databaseName, subscription, subscriptions);
	}
}

export function registeredDatabaseSubscription(
	databaseName: string,
	subscriptions: Map<string, any>
): DatabaseSubscription | undefined {
	const subscription = subscriptions.get(databaseName);
	if (!databaseSubscriptionClosed(subscription)) return activeDatabaseSubscription(subscription);
	retireDatabaseSubscription(databaseName, subscription, subscriptions);
}

export function cachedDatabaseSubscription(
	cached: DatabaseSubscription | undefined,
	databaseName: string,
	subscriptions: Map<string, any>
): DatabaseSubscription | undefined {
	// a settled placeholder resolved to a queue that may since have been retired; the registry holds what replaced it
	if (cached?.then) return subscriptions.get(databaseName) === cached ? activeDatabaseSubscription(cached) : undefined;
	if (databaseSubscriptionClosed(cached)) retireDatabaseSubscription(databaseName, cached, subscriptions);
	return activeDatabaseSubscription(cached);
}

export function subscriptionForConnection(
	cached: DatabaseSubscription | undefined,
	databaseName: string,
	subscriptions: Map<string, any>
): DatabaseSubscription {
	return (
		cachedDatabaseSubscription(cached, databaseName, subscriptions) ??
		subscriptionForDatabase(databaseName, subscriptions)
	);
}

export function subscriptionForDatabase(databaseName: string, subscriptions: Map<string, any>): DatabaseSubscription {
	return (
		registeredDatabaseSubscription(databaseName, subscriptions) ??
		createPendingDatabaseSubscription(databaseName, subscriptions)
	);
}

/**
 * Settle and unregister a database-subscription placeholder that is still pending, returning whether it
 * did so.
 *
 * A placeholder resolves only when `Replicator.subscribe()` runs for the first table of the database on
 * this thread. When that never happens — classically because this node does not host the database — the
 * promise is unsettleable, and it stays reachable from `dbSubscriptions` for the life of the database.
 * A bounded waiter that closes and lets the peer retry would then attach a fresh reaction (retaining that
 * connection's setup state) to the same retained promise on every attempt, so a permanent mismatch would
 * grow waiters without bound. Settling releases every accumulated waiter — they see `undefined` and take
 * their existing no-subscription path — and unregistering lets the next request start from a fresh
 * placeholder that a late `Replicator.subscribe()` can still resolve.
 *
 * A placeholder already superseded in the map is left alone: the real subscription is authoritative.
 *
 * The `retired` mark is what makes this safe to do to a shared object. Outbound connections cache the
 * subscription they were constructed with and seed every reconnect from it, and sibling connections for
 * the same database cache the SAME placeholder — so without the mark, a socket would re-seed itself with
 * a placeholder that now resolves to `undefined`, close immediately, and never converge even once
 * `Replicator.subscribe()` registers the real queue. Every consumer must treat a retired placeholder as
 * absent and re-derive from the map.
 */
export function expirePendingDatabaseSubscription(
	databaseName: string,
	subscription: DatabaseSubscription | undefined,
	subscriptions: Map<string, any>
): boolean {
	if (!subscription?.then || typeof subscription.ready !== 'function') return false;
	if (subscriptions.get(databaseName) !== subscription) return false;
	subscriptions.delete(databaseName);
	subscription.retired = true;
	subscription.ready(undefined);
	return true;
}

// Small control-plane tables whose convergence gates cluster operations: hdb_deployment gates
// deploy_component (awaitDeploymentRow), hdb_nodes gates membership. Copying them first keeps a
// large, high-churn, largely node-local table (notably hdb_analytics, which by insertion order sorts
// ahead of them) from gating control-plane convergence during a base copy (#421). Listed order is
// the copy order within this group.
export const COPY_PRIORITY_TABLES = ['hdb_deployment', 'hdb_nodes'];
// High-volume tables copied last so they can never gate the tables above. hdb_analytics is ~node-local
// telemetry that can reach millions of rows; it must not sit ahead of control-plane tables in the copy.
export const COPY_DEPRIORITIZED_TABLES = ['hdb_analytics'];
// System tables whose subscribers drive cluster machinery off the audit `aftercommit` stream and so
// must be re-read after a copyApply base copy (whose snapshot rows carry no per-row audit events): a
// whole-table "reload" marker is emitted for each once the system-DB copy is durable. hdb_nodes feeds
// peer discovery / outbound subscriptions, hdb_certificate feeds CA install, hdb_waf_rules feeds each
// worker's compiled matcher. (harper-pro#489)
export const SYSTEM_RELOAD_TABLES = ['hdb_nodes', 'hdb_certificate', 'hdb_waf_rules'];

/**
 * Order a database's table names for a base copy: COPY_PRIORITY_TABLES first (in listed order), then
 * everything else in its original (insertion) order, then COPY_DEPRIORITIZED_TABLES last. Only the
 * `system` database contains these names, so user databases are returned in unchanged insertion order.
 *
 * The ordering is a pure function of the table-name set, so it is identical on every run for a given
 * set — which the resume skip-loop relies on (it skips tables "before" the cursor's currentTable). A
 * resume that runs under a DIFFERENT order than the one that built the cursor is unsafe; that cross-
 * version case is guarded by COPY_ORDER_VERSION at the loop, not here. Bump COPY_ORDER_VERSION if this
 * ordering changes.
 *
 * Exported for `unitTests/replication/orderTablesForCopy.test.mjs`; production calls it inline below.
 */
export function orderTablesForCopy(tableNames: string[]): string[] {
	const rankOf = (name: string): number => {
		const priority = COPY_PRIORITY_TABLES.indexOf(name);
		if (priority !== -1) return priority; // 0..(P-1): copied first, in listed order
		const deprioritized = COPY_DEPRIORITIZED_TABLES.indexOf(name);
		// P+1+i for deprioritized so they all rank after every "middle" table (which share rank P).
		if (deprioritized !== -1) return COPY_PRIORITY_TABLES.length + 1 + deprioritized;
		return COPY_PRIORITY_TABLES.length; // everything else, keeping insertion order via the index tiebreak
	};
	return (
		tableNames
			// rank computed once per table here, not inside the comparator (which would re-scan per compare).
			.map((name, index) => ({ name, index, rank: rankOf(name) }))
			// Stable sort: equal ranks keep insertion order, so the result is deterministic for a given set.
			.sort((a, b) => a.rank - b.rank || a.index - b.index)
			.map((entry) => entry.name)
	);
}

/**
 * Whether a leader may trust a resume cursor's skip-loop: true only when the cursor was built under the
 * SAME copy order the leader uses now (orderTablesForCopy / COPY_ORDER_VERSION). A cursor from a
 * pre-versioning leader carries no `copyOrder` — both an absent field and an explicit `undefined` decode
 * to `undefined` here, which is (correctly) incompatible with any real version, forcing a full recopy
 * rather than a skip that could omit tables the old order had not yet reached. Exported for
 * `unitTests/replication/orderTablesForCopy.test.mjs`. (#421)
 */
export function isCopyResumeOrderCompatible(copyOrder: number | undefined, orderVersion: number): boolean {
	return copyOrder === orderVersion;
}

/**
 * The key of the latest committed transaction in `logName`, for anchoring a base copy (harper-pro#876).
 * The log yields entries only up to its committed watermark, which advances past a transaction only
 * once its RocksDB commit has succeeded, and only across a contiguous prefix. So every entry up to
 * and including the one returned is visible to the copy's reads, and every transaction still in
 * flight appends after it, whatever its key.
 *
 * The log reads only forward, but a range seeks by key and its first entry sits at the seek position,
 * so this bisects for the largest committed key one pulled entry per probe, never scanning history.
 * Any committed entry would be a sound anchor; the latest only minimizes what the tail replays.
 *
 * 0 when the log holds no committed entry at all. Undefined when it could not be read cleanly, which
 * leaves the caller on the wall-clock anchor.
 */
export function findLastCommittedLogKey(auditStore: any, logName: string, now = Date.now()): number | undefined {
	const firstKeyFrom = (start: number): number | undefined => {
		const range: any = auditStore.getRange({ log: logName, start, snapshot: false });
		for (const entry of range) return entry.txnLogKey;
		// An empty pull is only "no such entry" if the read itself was clean.
		if (range.failedLogs?.size > 0 || range.corruptFrameStop?.breaks > 0) {
			throw new Error(`transaction log ${logName} could not be read cleanly`);
		}
		return undefined;
	};
	try {
		let key = firstKeyFrom(now);
		if (key === undefined) {
			key = firstKeyFrom(0);
			if (key === undefined) return 0;
			// An entry is keyed at or after `low`, and none at or after `high`.
			let low = key;
			let high = now;
			while (high - low > 1) {
				const middle = (low + high) / 2;
				const found = firstKeyFrom(middle);
				if (found === undefined) {
					high = middle;
				} else {
					low = middle;
					key = found;
				}
			}
		}
		return isValidFrameTxnLogKey(key) ? key : undefined;
	} catch (error) {
		logger.warn?.('could not read the last committed log entry', logName, error);
		return undefined;
	}
}

/**
 * Whether a blob save is tracked for a copy-tail tie (replication/DESIGN.md note 8): a walk save while either window
 * is open, a log frame's save only while its own origin's window is, so a link whose relayed-origin clock window never
 * sees a closing frame stops tracking once the source's bound closes its window.
 */
export function copyTailSaveTracked(
	isCopyFrame: boolean,
	originId: number | undefined,
	tieBelowKey: number,
	sourceOpen: boolean,
	sourceBound: number | undefined,
	sourceOriginId: number | undefined
): boolean {
	if (isCopyFrame) return tieBelowKey !== 0 || sourceOpen;
	return sourceBound !== undefined && originId === sourceOriginId ? sourceOpen : tieBelowKey !== 0;
}

/**
 * The largest committed key in `logName`, or undefined when it cannot be bounded: `findLastCommittedLogKey` lands within
 * about a millisecond of it, so the entries from there are read forward. Capped, since a key above the bound a copy
 * tail sends would close the follower's tie window early.
 */
export function lastCommittedLogKeyExact(auditStore: any, logName: string, maxScan = 10_000): number | undefined {
	const near = findLastCommittedLogKey(auditStore, logName);
	if (!near) return undefined;
	let max = near;
	let scanned = 0;
	try {
		const range: any = auditStore.getRange({ log: logName, start: Math.max(1, near - 1), snapshot: false });
		for (const entry of range) {
			if (entry.txnLogKey > max) max = entry.txnLogKey;
			if (++scanned >= maxScan) return undefined;
		}
		if (range.failedLogs?.size > 0 || range.corruptFrameStop?.breaks > 0) return undefined;
	} catch {
		return undefined;
	}
	return isValidFrameTxnLogKey(max) ? max : undefined;
}

/**
 * Whether `anchor` names an entry of `logName`, which decides whether an append-order resume past it
 * is possible. A pre-#876 `Date.now()` cursor, a wall-clock fallback, or a purged entry names nothing
 * and keeps the timestamp resume.
 *
 * `unreadable` stays distinct from `absent` so a caller can tell "provably not there" apart from
 * "could not tell" — today's one caller treats them the same, degrading to the timestamp resume
 * rather than failing closed, same as every other unformed boundary here. Read once per copy, never
 * per entry.
 */
export function classifyResumeAnchor(
	auditStore: any,
	anchor: number,
	logName: string
): 'entry' | 'absent' | 'unreadable' {
	if (!isValidFrameTxnLogKey(anchor)) return 'absent';
	let range: any;
	try {
		range = auditStore.getRange({ start: anchor, exactStart: true, log: logName, snapshot: false });
		for (const entry of range) {
			// Prove it is the entry AT the anchor, not merely the first one the range offered.
			return entry.txnLogKey === anchor ? 'entry' : 'absent';
		}
	} catch (error) {
		logger.warn?.('could not read the resume anchor entry', logName, anchor, error);
		return 'unreadable';
	}
	// Empty. That is only `absent` — purged, or a key from a log this node never had — if the read
	// itself was clean. These flags are populated during the pull above, never at construction, so a
	// failed iterator or a corrupt frame looks exactly like an absent entry until they are consulted.
	if (range?.failedLogs?.size > 0 || range?.corruptFrameStop?.breaks > 0) {
		logger.warn?.('the resume anchor entry could not be read cleanly', logName, anchor);
		return 'unreadable';
	}
	return 'absent';
}

// Metric fired when a received replication record can't be decoded because its shared structure is
// genuinely absent on this node. Mirrors core RecordEncoder's `MISSING_STRUCTURE_METRIC` (that const
// is not exported; kept in sync by name) so the copy/audit-apply drop is surfaced through the same
// `decode-missing-structure` counter as the local-read drop. (harper#1163)
export const DECODE_MISSING_STRUCTURE_METRIC = 'decode-missing-structure';

// Every dropped/held record is counted, so a stuck-but-retrying node can't look identical to a healthy
// one and a silent skip can't masquerade as "caught up" (harper-pro#537 review). `decode-drop`: record
// skipped and the cursor advanced (any decode failure that is not the missing-structure class above).
// `decode-hold`: record retained, connection closed to resync, cursor NOT advanced (unknown table
// id, or a local blob-setup fault per harper-pro#715).
export const DECODE_DROP_METRIC = 'decode-drop';
export const DECODE_HOLD_METRIC = 'decode-hold';
export const FAILED_FRAME_SKIP_METRIC = 'failed-frame-skip';
const REPLICATION_LATENCY_METRIC = 'replication-latency';
describeBuiltInAnalytics(REPLICATION_LATENCY_METRIC, { unit: 'milliseconds' });

/**
 * Marks a synchronous throw from `receiveBlobs`'s setup prologue (stream creation, in-flight
 * registration into the root store, the synchronous `saveBlob` start) so
 * `classifyReplicationDecodeError` can tell a local blob-store fault apart from a genuinely
 * undecodable record value. Thrown only by the decode blob callback in `onWSMessage`; the original
 * fault rides `cause`. Constraint: the decode stack must surface this object with its own properties
 * intact — the classifier matches the `isBlobSetupError` brand (with `instanceof` as a same-realm
 * fallback), so a layer that rethrows a *new* error would silently demote the verdict to a
 * cursor-advancing skip. (harper-pro#715)
 */
export class BlobSetupError extends Error {
	readonly isBlobSetupError = true;
	constructor(cause: unknown) {
		super('Blob setup failed while decoding a replication record', { cause });
	}
}

/**
 * Classify a decode error thrown while applying a received copy/audit record. (harper-pro#537, #715)
 *
 * The skip verdicts drop the record and let the resume cursor advance — a genuine decode error
 * reaching this catch is permanent (every known decode-failure source has been root-caused as
 * unrecoverable old-version/corrupt data that a re-copy re-ships byte-identically; holding the leg
 * would only wedge it). They differ only in observability:
 *
 * - `skip-missing-structure`: the record references a shared structure genuinely absent on this node
 *   (`isMissingStructureError` — structon/msgpackr already reloaded structures from durable storage
 *   and retried before throwing; harper#1163). Surfaced through the same `decode-missing-structure`
 *   metric core's local-read path fires, so it is alertable rather than laundered as emptiness.
 * - `skip`: any other decode failure — unexpected post-root-cause, so it is logged loudly at error
 *   level for investigation.
 *
 * `hold-blob-setup` is the exception (harper-pro#715): a `BlobSetupError` did not come from the
 * value decoder at all — `receiveBlobs` runs synchronously inside the decode callback, so a local,
 * typically transient blob-store fault (EMFILE, directory creation, a store error registering the
 * in-flight marker) surfaces through the same catch. That record is still deliverable; skipping
 * would seal it under the advancing resume cursor, so the caller holds: close, reconnect, resume
 * from the durable cursor, and re-request it — mirroring the missing-decoder hold.
 *
 * Exported so the policy can be exercised in isolation by
 * `unitTests/replication/classifyReplicationDecodeError.test.mjs`.
 */
export function classifyReplicationDecodeError(error: unknown): 'hold-blob-setup' | 'skip-missing-structure' | 'skip' {
	if ((error as BlobSetupError)?.isBlobSetupError || error instanceof BlobSetupError) return 'hold-blob-setup';
	return isMissingStructureError(error) ? 'skip-missing-structure' : 'skip';
}

/**
 * Whether a copy-complete "reload" marker should be emitted for a table (harper-pro#495).
 *
 * A reload marker re-drives a table's live subscribers to re-read their scope, recovering rows that a
 * copyApply base copy wrote as audit-less snapshots (invisible to the live-notify path). It only needs
 * to fire for a table that actually received such a snapshot row:
 *  - System DB: a fixed cluster-machinery list (`SYSTEM_RELOAD_TABLES`) that must always re-drive its
 *    subscribers (peer discovery / CA install), so `isSystem` short-circuits to true.
 *  - User DB: only tables present in `copiedTables` — the set of tables that received an audit-less
 *    copy-apply row in this pass. An empty, non-replicated, or fully-audited table copied nothing
 *    invisible, so emitting for it would be wasted work (cb1kenobi review, PR #507).
 *
 * A table without a `writeReloadMarker` method (nothing to signal) never emits. Exported for
 * `unitTests/replication/shouldEmitCopyReloadMarker.test.mjs`; production calls it inline in
 * `emitCopyReloadMarkers`.
 */
export function shouldEmitCopyReloadMarker(
	isSystem: boolean,
	tableName: string,
	table: { writeReloadMarker?: unknown } | undefined,
	copiedTables: Set<string>
): boolean {
	if (typeof table?.writeReloadMarker !== 'function') return false;
	if (isSystem) return true;
	return copiedTables.has(tableName);
}

const RELOAD_MARKER_RETRY = { initialMs: 1000, maxMs: 30_000 };
const pendingReloadMarkerRetries = new WeakSet<object>();

/**
 * Write one table's copy-complete reload marker, retrying until it commits. A subscriber whose iterator
 * survived the copy has no other signal, and copy finalization must never wait on the marker, so the retry
 * runs on its own schedule. A duplicate marker only causes one more re-read.
 */
export function writeReloadMarkerWithRetry(
	getTable: () => { writeReloadMarker(): unknown; auditStore?: any } | undefined,
	description: string,
	retry: Pick<BackoffOptions, 'initialMs' | 'maxMs' | 'minMs'> = RELOAD_MARKER_RETRY
): void {
	const backoff = createBackoff(retry);
	const attempt = () => {
		const table = getTable();
		if (!table) return; // dropped, so nothing is left to re-read
		// `.then()` so a synchronous throw reaches the catch, never copy finalization.
		Promise.resolve()
			.then(() => table.writeReloadMarker())
			.catch((error: unknown) => {
				logger.warn?.(`failed to emit reload marker for ${description}`, error);
				// A pending retry commits after this copy too. A closed store can never commit, and reopening it
				// ends every subscription on it, whose subscribers re-read.
				const status = table.auditStore?.rootStore?.status;
				if (pendingReloadMarkerRetries.has(table) || status === 'closing' || status === 'closed') return;
				pendingReloadMarkerRetries.add(table);
				setTimeout(() => {
					pendingReloadMarkerRetries.delete(table);
					attempt();
				}, backoff.nextDelay()).unref();
			});
	};
	attempt();
}

/**
 * Build the "newest lastTxnTime per source node" map from the dbisDB `seq` entries, tolerating a
 * `seq` row that fails to decode.
 *
 * Each entry's `value` is decoded lazily by the store iterator. During a rolling upgrade a `seq`
 * row can be encoded against a structure shape this node decodes differently; the decode then
 * yields `null` (logged as "Error decoding record: Data read, but end of buffer not reached"; see
 * harper-pro#352). The bare `entry.value.nodes` deref previously threw on that `null`, escaping
 * `sendSubscriptionRequestUpdate` — so the inbound subscription handshake never completed (1006
 * reconnect storm) and the node received nothing while still reporting a connected socket. This is
 * the subscription-setup sibling of the cert-auth fallback #352 already landed for `hdb_nodes`.
 *
 * Skipping an undecodable entry is safe: `lastTxnTimes` only ever RAISES a resume start point as an
 * optimization, so a missing entry falls back to the persisted `seqId` cursor and re-overlaps a
 * little (replication dedupes incoming records) — it never advances past unseen data. Skipping also
 * breaks the self-sustaining wedge: once the handshake completes the node resumes, and the next
 * cursor write rewrites the `seq` row against the current structures, healing it.
 *
 * Exported so the decode-tolerance can be exercised in isolation by
 * `unitTests/replication/collectLastTxnTimes.test.mjs`; production callers go through
 * `sendSubscriptionRequestUpdate` in `replicateOverWS`.
 */
export function collectLastTxnTimes(seqEntries: Iterable<{ value: any }>): Map<any, number> {
	const lastTxnTimes = new Map();
	for (const entry of seqEntries) {
		let value: any;
		try {
			value = entry.value;
		} catch {
			// A `seq` row that throws on value access (rather than decoding to null) is the same
			// undecodable case — skip it instead of failing the whole subscription request.
			continue;
		}
		// `value` is null for the observed undecodable row; require a real array before iterating so a
		// partially-decoded row with a non-array `nodes` can't throw out of the loop either.
		const nodes = value?.nodes;
		if (!Array.isArray(nodes)) continue;
		for (const node of nodes) {
			// Guard each element too: a partially-decoded row can yield null/non-object entries or a
			// non-numeric lastTxnTime, which would throw out of the loop (defeating the crash-tolerance) or
			// pollute the map with a nullish key. Only fold in well-formed entries.
			if (node && typeof node === 'object' && typeof node.lastTxnTime === 'number' && node.id != null) {
				if (node.lastTxnTime > (lastTxnTimes.get(node.id) ?? 0)) lastTxnTimes.set(node.id, node.lastTxnTime);
			}
		}
	}
	return lastTxnTimes;
}

/**
 * How far below a subscriber's per-origin cursor a sender starts that origin's log (harper-pro#989). A log is
 * appended in commit order, not key order, so an entry can land after a higher-keyed one; the overlap resends
 * what may have landed late rather than skip it. Not a proven bound — harper-pro#922's closed floor replaces it.
 */
export const ORIGIN_CURSOR_OVERLAP_MS = 60_000;
/** How long a node still cloning holds a peer's request for the proof that follows its restore. */
const OWN_LOG_PROOF_WAIT_MS = Number(process.env.HARPER_TEST_OWN_LOG_PROOF_WAIT_MS) || 60_000;
// Test-only: holds a peer's request for this node's log, so an inbound copy can start before it is answered.
const LOG_ANSWER_DELAY_MS_FOR_TEST = Number(process.env.HARPER_TEST_LOG_ANSWER_DELAY_MS) || 0;

/**
 * How often a sender certifies floors to one peer: the idle wake of its subscription loop and the minimum interval
 * between two floor vectors. The certifier itself ticks every `ORIGIN_FLOOR_TICK_MS`.
 */
const ORIGIN_FLOOR_INTERVAL_MS = 30_000;
const originFloorIntervalMs =
	Number.isFinite(TEST_ORIGIN_FLOOR_INTERVAL_MS) && TEST_ORIGIN_FLOOR_INTERVAL_MS > 0
		? TEST_ORIGIN_FLOOR_INTERVAL_MS
		: ORIGIN_FLOOR_INTERVAL_MS;

const FLOOR_SCRATCH = new Float64Array(1);
const FLOOR_BITS = new BigInt64Array(FLOOR_SCRATCH.buffer);
/**
 * The direct resume start is exclusive, and a floor can equal the key of a transaction still open at the origin (the
 * floor is that reservation's bound), so resume starts just below it.
 */
export function cursorBelowFloor(floor: number): number {
	FLOOR_SCRATCH[0] = floor;
	FLOOR_BITS[0] -= 1n;
	return FLOOR_SCRATCH[0];
}

/**
 * Raise a non-negative status slot to `value` unless it already holds as much. Sockets on different workers write the
 * same slot; a non-negative double's bits order like the number, so a compare-and-swap on them never lowers it.
 */
const statusBits = new WeakMap<Float64Array, BigInt64Array>();
export function raiseStatusSlot(status: Float64Array, position: number, value: number): boolean {
	let bits = statusBits.get(status);
	if (!bits) statusBits.set(status, (bits = new BigInt64Array(status.buffer, status.byteOffset, status.length)));
	FLOOR_SCRATCH[0] = value;
	const next = FLOOR_BITS[0];
	for (;;) {
		const current = Atomics.load(bits, position);
		if (current >= next) return false;
		if (Atomics.compareExchange(bits, position, current, next) === current) return true;
	}
}

/**
 * A valid floor is the proven start. A received position above it is a key maximum: an entry reserved below that
 * position and committed after the link dropped would be filtered by the sender while later floors certify past it.
 */
export function resumeStartWithFloor(position: number, closedFloor: unknown): number {
	return isValidFloor(closedFloor) ? cursorBelowFloor(closedFloor) : position;
}

/**
 * What a receiver with no valid floor for a sender asks it to resume its own log past (harper-pro#1454): the highest
 * key applied from it. Those frames arrive in the sender's append order from a proven start, so everything appended
 * before that entry is held whatever its key, while a key filter at the received maximum drops a lower-keyed entry
 * appended after it.
 */
export function ownLogResumeAnchor(ownState: any): number | undefined {
	return isValidFloor(ownState?.closedFloor) || !isValidFrameTxnLogKey(ownState?.originLogKey)
		? undefined
		: ownState.originLogKey;
}

/** Honored only by a store whose log reads can resume past an exact entry, and never on a copy. */
export function ownLogAppendAnchor(ownSubscription: any, resumesPastEntries: boolean): number | undefined {
	if (!resumesPastEntries || !(ownSubscription?.startTime > 1)) return undefined;
	return isValidFrameTxnLogKey(ownSubscription.resumeAfter) ? ownSubscription.resumeAfter : undefined;
}

/** The key filter on this node's rows in an append-order read or a forced copy: none but an `add_node` start_time cutoff. */
export function ownLogFilterStart(ownSubscription: any): number {
	return isValidFrameTxnLogKey(ownSubscription?.startCutoff) ? ownSubscription.startCutoff : 0;
}

/**
 * The generation a full copy of this node's own rows proves the receiver holds whole, if any. Anchored on its own
 * log's exact boundary, or with its own log empty, the copy holds every row this node has of its own; a projection,
 * a start_time cutoff or a table the copy does not send leaves some out.
 */
export function copyEarnsWholeRoute(copy: {
	projection: boolean;
	anchoredInLogOrder: boolean;
	anchoredOnOwnLog: boolean;
	ownLogEmpty: boolean;
	filterStart: number;
	/** Walks the catalog, so it is asked only once every cheaper condition holds. */
	sendsEveryTable: boolean | (() => boolean);
	ownGeneration: unknown;
	peerTakesLogAnswer: boolean;
}): string | undefined {
	return !copy.projection &&
		copy.anchoredInLogOrder &&
		copy.filterStart === 0 &&
		(copy.anchoredOnOwnLog || copy.ownLogEmpty) &&
		typeof copy.ownGeneration === 'string' &&
		copy.peerTakesLogAnswer &&
		(typeof copy.sendsEveryTable === 'function' ? copy.sendsEveryTable() : copy.sendsEveryTable)
		? copy.ownGeneration
		: undefined;
}

export function ownLogPastAnchorRange(anchor: number) {
	return {
		log: 'local',
		start: anchor,
		exactStart: true,
		resumeAfterExactStart: true,
		snapshot: false,
		trackCorruptTransactions: true,
	};
}

/**
 * Whether a corrupt frame cut the transaction keyed `key` short in `range`: core records the key of the transaction
 * whose last returned entry did not end it (`trackCorruptTransactions`).
 */
export function cutByCorruptFrame(range: any, key: number): boolean {
	return range?.corruptFrameStop?.breaks > 0 && range.corruptFrameStop.truncatedVersions?.has(key) === true;
}

const NO_STOPPED_RANGES: readonly any[] = [];

/** Own-log entries yielded per pass before the other logs are served; a live local tail would otherwise starve them. */
export const OWN_LOG_SLICE_ENTRIES = 1000;

export function ownLogReadFailed(range: any): boolean {
	return range?.exactStartFailures?.size > 0 || range?.failedLogs?.size > 0 || range?.corruptFrameStop?.breaks > 0;
}

/** A slice ends only with a transaction, since a frame carries one. */
export function endsOwnLogSlice(count: number, entry: { endTxn?: boolean }): boolean {
	return count >= OWN_LOG_SLICE_ENTRIES && entry.endTxn === true;
}

/**
 * Where a completed sharding projection resumes its peer's own log. The received position is a key maximum: an
 * entry reserved below it and committed after the link dropped would be filtered by the sender. From a peer that
 * certifies floors, the route's certified floor (`directState`) is what it has delivered, so it starts below that,
 * and before the first floor it starts again at the projection, the last proven prefix. A peer that does not
 * certify keeps the position.
 */
export function shardingRouteResumeStart(
	projectionStart: number,
	position: number,
	certifies: boolean,
	directState: any
): number {
	if (!certifies) return Math.max(projectionStart, position);
	return directState?.floorRevoked !== true && isValidFloor(directState?.closedFloor)
		? Math.max(projectionStart, cursorBelowFloor(directState.closedFloor))
		: projectionStart;
}

/** A level-2 certificate: `floor` alone from a level-1 peer; `generation` and `fullCoverage` from level 2; `revoked` for `0`. */
export interface OriginCertificate {
	floor?: number;
	generation?: string;
	fullCoverage?: boolean;
	revoked?: boolean;
}

/**
 * `{ origin: floor | [floor, generation, fullCoverage] | 0 }`: a malformed entry is dropped, so that origin keeps
 * what it had; `0` is a revocation.
 */
export function parseOriginCertificates(value: unknown): Map<string, OriginCertificate> {
	const certificates = new Map<string, OriginCertificate>();
	if (!value || typeof value !== 'object' || Array.isArray(value)) return certificates;
	for (const [name, entry] of Object.entries(value)) {
		if (entry === 0) certificates.set(name, { revoked: true });
		else if (isValidFloor(entry)) certificates.set(name, { floor: entry });
		else if (
			Array.isArray(entry) &&
			isValidFloor(entry[0]) &&
			typeof entry[1] === 'string' &&
			entry[1].length > 0 &&
			entry[1].length <= 128
		) {
			certificates.set(name, { floor: entry[0], generation: entry[1], fullCoverage: entry[2] === true });
		}
	}
	return certificates;
}

/** The wire form of a certificate for a peer at `level`; undefined when the peer cannot take it. */
export function encodeOriginCertificate(certificate: OriginCertificate, level: number): unknown {
	if (certificate.revoked) return level >= 2 ? 0 : undefined;
	if (certificate.floor === undefined) return undefined;
	if (level >= 2 && typeof certificate.generation === 'string') {
		return [certificate.floor, certificate.generation, certificate.fullCoverage === true];
	}
	return certificate.floor;
}

/**
 * The certificates this node may relay for its direct origins: a revoked row relays `0`; the level-2 fields are
 * forwarded only from a row whose own socket certifies at level 2 now (`certifies(name)` returns the level), so a
 * downgraded origin's checkpoint-grade qualifiers stop at this hop.
 */
export function collectRelayableCertificates(
	seqRows: Map<number, DbisCursor>,
	originNames: Iterable<string>,
	nameToId: Record<string, number> | undefined,
	certifies: (name: string) => boolean | number,
	requestedStart?: (name: string) => number | undefined,
	maxCopiedVersionByOrigin?: ReadonlyMap<number, number>
): Map<string, OriginCertificate> {
	const certificates = new Map<string, OriginCertificate>();
	if (!nameToId) return certificates;
	for (const name of originNames) {
		if (!Object.hasOwn(nameToId, name) || typeof nameToId[name] !== 'number') continue;
		const id = nameToId[name];
		const nodes = seqRows.get(id)?.nodes;
		const state = Array.isArray(nodes) ? nodes.find((node) => node?.id === id) : undefined;
		if (!state) continue;
		if (state.floorRevoked === true) {
			certificates.set(name, { revoked: true });
			continue;
		}
		const level = certifies(name);
		if (!level) continue;
		// a level-2 row whose socket dropped a level is revoked next: a bare floor sent first would strip the
		// generation downstream, and the revocation would then land on a row with none to revoke within
		if (level !== 2 && typeof state.originGeneration === 'string') continue;
		if (state.relayable !== true || !isValidFloor(state.closedFloor)) continue;
		const certificate: OriginCertificate = { floor: state.closedFloor };
		const start = requestedStart?.(name);
		const copyBound = maxCopiedVersionByOrigin?.get(id);
		if (
			level === 2 &&
			typeof state.originGeneration === 'string' &&
			state.fullCoverage === true &&
			state.partialHistory !== true &&
			state.hole !== true &&
			typeof state.certifiedFrom === 'number' &&
			(copyBound === undefined || state.certifiedFrom > copyBound) &&
			state.certifiedFrom <= cursorBelowFloor(state.closedFloor) &&
			(state.certifiedFrom === 0 || (start !== undefined && state.certifiedFrom <= start))
		) {
			certificate.generation = state.originGeneration;
			certificate.fullCoverage = true;
		}
		certificates.set(name, certificate);
	}
	return certificates;
}

/** A row whose floor resumes floor-only: certified with its generation over a whole route, and not revoked. */
export function checkpointGradeRow(node: any): boolean {
	return (
		typeof node?.originGeneration === 'string' &&
		node.fullCoverage === true &&
		node.partialHistory !== true &&
		node.hole !== true &&
		node.floorRevoked !== true &&
		isValidFloor(node.closedFloor)
	);
}

/** Route state core merges into the seq row (`originRouteStates`); core ignores a mark whose generation is no longer the row's. */
type OriginRouteState = [
	id: number,
	certifiedFrom: number | undefined,
	partialHistory: boolean | undefined,
	hole: boolean | undefined,
	generation?: string,
	fullCoverage?: boolean,
	// the origin answered with its whole log of `generation`, so a route that holds nothing of it starts there
	answeredWhole?: boolean,
	// a completed copy from the origin itself: the origin generation whose every row it held the copy carried, or
	// false when the copy proves no such thing
	copiedWhole?: string | false,
];
function dropAnsweredWhole(mark: OriginRouteState): void {
	if (mark.length <= 6) return;
	if (mark[7] === undefined) mark.length = 6;
	else mark[6] = undefined;
}
type PendingRouteMarkEntry = {
	mark: OriginRouteState;
	clearCertifiedFirst: boolean;
	version: number;
	clearVersion: number;
};
type PendingRouteRevocationEntry = {
	revocation: [id: number, generation?: string];
	version: number;
};
type SettledRouteStateVersions = {
	marks: Map<number, number | undefined>;
	clears: Map<number, number | undefined>;
	revocations: Map<number, number | undefined>;
	certifiedSinceClear: Map<number, { clearVersion: number; start: number; generation?: string } | undefined>;
};
type UnverifiedRouteStateBatch = {
	event: any;
	marks: Map<number, PendingRouteMarkEntry> | undefined;
	revocations: Map<number, PendingRouteRevocationEntry> | undefined;
	settled: SettledRouteStateVersions;
};
/**
 * Keeps this connection's route marks and revocations until the carrying sequence update's `onCommit` runs
 * (restoring on `onFailure` or when post-commit verification finds the `[seq, peer]` row did not persist).
 */
export class PendingRouteState {
	private marks: Map<number, PendingRouteMarkEntry> | undefined;
	private revocations: Map<number, PendingRouteRevocationEntry> | undefined;
	private nextVersion = 0;
	private settledMarkVersion = new Map<number, number>();
	private settledClearVersion = new Map<number, number>();
	private settledRevokeVersion = new Map<number, number>();
	private settledCertifiedSinceClear = new Map<number, { clearVersion: number; start: number; generation?: string }>();
	private takenEvents = new WeakSet<object>();
	private unverifiedBatches: UnverifiedRouteStateBatch[] = [];
	private onSettled?: (event: any) => void;
	constructor(onSettled?: (event: any) => void) {
		this.onSettled = onSettled;
	}
	setOnSettled(onSettled?: (event: any) => void): void {
		this.onSettled = onSettled;
	}
	retainOnlySafetyMarks(): void {
		for (const batch of this.unverifiedBatches) {
			for (const [, entry] of batch.marks ?? []) {
				entry.mark[1] = undefined;
				entry.mark[5] = undefined;
				dropAnsweredWhole(entry.mark);
				if (entry.mark[7] !== false) entry.mark[7] = undefined;
			}
		}
		if (!this.marks) return;
		for (const [originId, entry] of this.marks) {
			const isPartialTrue = entry.mark[2] === true;
			const isClear = Boolean(entry.clearCertifiedFirst);
			const isHole = entry.mark[3] === true;
			if (!isPartialTrue && !isClear && !isHole) {
				this.marks.delete(originId);
			} else {
				entry.mark[1] = undefined;
				entry.mark[5] = undefined;
				dropAnsweredWhole(entry.mark);
				if (entry.mark[7] !== false) entry.mark[7] = undefined;
				if (!isPartialTrue) entry.mark[2] = isClear ? false : undefined;
			}
		}
	}
	hasPending(): boolean {
		return Boolean(this.marks?.size || this.revocations?.size);
	}
	hasPendingPartialHistory(originId: number): boolean {
		return this.marks?.get(originId)?.mark[2] === true;
	}
	hasPendingRevocation(originId: number): boolean {
		return this.revocations?.has(originId) === true;
	}
	certifiedFrom(originId: number, start: number, generation?: string, answeredWhole?: boolean): void {
		const entry = this.entry(originId, generation);
		if (entry.mark[2] === true) return;
		if (!(entry.mark[1] <= start)) {
			entry.mark[1] = start;
			entry.version = ++this.nextVersion;
		}
		if (answeredWhole && start === 0 && entry.mark[6] !== true) {
			entry.mark[6] = true;
			entry.version = ++this.nextVersion;
		}
	}
	partialHistory(originId: number, partial: boolean, generation?: string): void {
		const entry = this.entry(originId, generation);
		const version = ++this.nextVersion;
		if (partial) {
			entry.mark[1] = undefined;
			dropAnsweredWhole(entry.mark);
			entry.clearCertifiedFirst = true;
			entry.clearVersion = version;
		}
		entry.mark[2] = partial;
		entry.version = version;
	}
	hole(originId: number, generation?: string): void {
		const entry = this.entry(originId, generation);
		entry.mark[3] = true;
		entry.version = ++this.nextVersion;
	}
	copiedWhole(originId: number, generation: string | false): void {
		const entry = this.entry(originId, undefined);
		if (entry.mark[7] === generation) return;
		entry.mark[7] = generation;
		entry.version = ++this.nextVersion;
	}
	fullCoverage(originId: number, generation: string): void {
		const entry = this.entry(originId, generation);
		if (entry.mark[5] === true) return;
		entry.mark[5] = true;
		entry.version = ++this.nextVersion;
	}
	revoke(originId: number, generation?: string): void {
		(this.revocations ??= new Map()).set(originId, {
			revocation: [originId, generation],
			version: ++this.nextVersion,
		});
	}
	private entry(originId: number, generation: string | undefined): PendingRouteMarkEntry {
		let entry = (this.marks ??= new Map()).get(originId);
		const targetGen = generation !== undefined ? generation : entry?.mark[4];
		if (!entry || (entry.mark[4] !== undefined && targetGen !== undefined && entry.mark[4] !== targetGen)) {
			entry = {
				mark: [originId, undefined, undefined, undefined, targetGen],
				clearCertifiedFirst: false,
				version: ++this.nextVersion,
				clearVersion: 0,
			};
			this.marks.set(originId, entry);
		} else if (entry.mark[4] === undefined && targetGen !== undefined) {
			entry.mark[4] = targetGen;
			entry.version = ++this.nextVersion;
		}
		return entry;
	}
	private writeEventFields(
		event: any,
		marks: Map<number, PendingRouteMarkEntry> | undefined,
		revocations: Map<number, PendingRouteRevocationEntry> | undefined
	): void {
		if (marks?.size) {
			const states: OriginRouteState[] = [];
			for (const [, entry] of marks) {
				if (entry.clearCertifiedFirst && entry.mark[2] !== true) {
					states.push([entry.mark[0], undefined, true, undefined, entry.mark[4]]);
					const markCopy = [...entry.mark] as OriginRouteState;
					if (markCopy[2] === undefined) markCopy[2] = false;
					states.push(markCopy);
				} else {
					states.push([...entry.mark] as OriginRouteState);
				}
			}
			event.originRouteStates = states;
		} else if ('originRouteStates' in event) {
			event.originRouteStates = undefined;
		}
		if (revocations?.size) {
			event.originFloorRevocations = [...revocations.values()].map((r) => [...r.revocation] as [number, string?]);
		} else if ('originFloorRevocations' in event) {
			event.originFloorRevocations = undefined;
		}
	}
	private snapshot(
		event: any
	):
		[Map<number, PendingRouteMarkEntry> | undefined, Map<number, PendingRouteRevocationEntry> | undefined] | undefined {
		if (!this.marks?.size && !this.revocations?.size) return;
		if (Array.isArray(event?.remoteNodeIds) && event.remoteNodeIds.length === 0) return;
		const marks = this.marks?.size
			? new Map(
					[...this.marks].map(([originId, entry]) => [
						originId,
						{
							mark: [...entry.mark] as OriginRouteState,
							clearCertifiedFirst: entry.clearCertifiedFirst,
							version: entry.version,
							clearVersion: entry.clearVersion,
						},
					])
				)
			: undefined;
		const revocations = this.revocations?.size
			? new Map(
					[...this.revocations].map(([originId, entry]) => [
						originId,
						{
							revocation: [...entry.revocation] as [number, string?],
							version: entry.version,
						},
					])
				)
			: undefined;
		this.writeEventFields(event, marks, revocations);
		return [marks, revocations];
	}
	private filterUnsettledMarks(
		marks: Map<number, PendingRouteMarkEntry> | undefined
	): Map<number, PendingRouteMarkEntry> | undefined {
		if (!marks?.size) return undefined;
		let active: Map<number, PendingRouteMarkEntry> | undefined;
		for (const [originId, sent] of marks) {
			if (sent.version <= (this.settledMarkVersion.get(originId) ?? 0)) continue;
			const clearSettled =
				sent.clearCertifiedFirst && sent.clearVersion <= (this.settledClearVersion.get(originId) ?? 0);
			(active ??= new Map()).set(originId, clearSettled ? { ...sent, clearCertifiedFirst: false } : sent);
		}
		return active;
	}
	private filterUnsettledRevocations(
		revocations: Map<number, PendingRouteRevocationEntry> | undefined
	): Map<number, PendingRouteRevocationEntry> | undefined {
		if (!revocations?.size) return undefined;
		let active: Map<number, PendingRouteRevocationEntry> | undefined;
		for (const [originId, sent] of revocations) {
			if (sent.version <= (this.settledRevokeVersion.get(originId) ?? 0)) continue;
			(active ??= new Map()).set(originId, sent);
		}
		return active;
	}
	private settle(
		marks: Map<number, PendingRouteMarkEntry> | undefined,
		revocations: Map<number, PendingRouteRevocationEntry> | undefined
	): SettledRouteStateVersions {
		const prevMarks = new Map<number, number | undefined>();
		const prevClears = new Map<number, number | undefined>();
		const prevRevocations = new Map<number, number | undefined>();
		const prevCertifiedSinceClear = new Map<
			number,
			{ clearVersion: number; start: number; generation?: string } | undefined
		>();
		for (const [originId, sent] of marks ?? []) {
			prevMarks.set(originId, this.settledMarkVersion.get(originId));
			prevCertifiedSinceClear.set(originId, this.settledCertifiedSinceClear.get(originId));
			if (sent.version > (this.settledMarkVersion.get(originId) ?? 0)) {
				this.settledMarkVersion.set(originId, sent.version);
			}
			if (sent.mark[2] === true || sent.clearCertifiedFirst) {
				prevClears.set(originId, this.settledClearVersion.get(originId));
				const clearVer = sent.clearVersion || sent.version;
				if (clearVer > (this.settledClearVersion.get(originId) ?? 0)) {
					this.settledClearVersion.set(originId, clearVer);
				}
				if (sent.mark[2] !== true && typeof sent.mark[1] === 'number') {
					this.settledCertifiedSinceClear.set(originId, {
						clearVersion: clearVer,
						start: sent.mark[1],
						generation: sent.mark[4],
					});
				} else {
					this.settledCertifiedSinceClear.delete(originId);
				}
			} else if (typeof sent.mark[1] === 'number') {
				const existing = this.settledCertifiedSinceClear.get(originId);
				const clearVer = this.settledClearVersion.get(originId) ?? 0;
				if (
					existing &&
					existing.clearVersion === clearVer &&
					(existing.generation === sent.mark[4] || existing.generation === undefined || sent.mark[4] === undefined)
				) {
					this.settledCertifiedSinceClear.set(originId, {
						clearVersion: clearVer,
						start: Math.min(existing.start, sent.mark[1]),
						generation: sent.mark[4] ?? existing.generation,
					});
				} else {
					this.settledCertifiedSinceClear.set(originId, {
						clearVersion: clearVer,
						start: sent.mark[1],
						generation: sent.mark[4],
					});
				}
			}
			const current = this.marks?.get(originId);
			if (!current) continue;
			if (
				current.version === sent.version ||
				(current.clearCertifiedFirst === sent.clearCertifiedFirst &&
					current.mark.every((value, i) => value === sent.mark[i]))
			) {
				this.marks!.delete(originId);
			} else if (
				current.mark[4] === sent.mark[4] &&
				(sent.mark[2] === true || sent.clearCertifiedFirst) &&
				current.clearVersion <= (sent.clearVersion || sent.version)
			) {
				current.clearCertifiedFirst = false;
			}
		}
		for (const [originId, sent] of revocations ?? []) {
			prevRevocations.set(originId, this.settledRevokeVersion.get(originId));
			if (sent.version > (this.settledRevokeVersion.get(originId) ?? 0)) {
				this.settledRevokeVersion.set(originId, sent.version);
			}
			const current = this.revocations?.get(originId);
			if (
				current &&
				(current.version === sent.version ||
					(current.revocation[0] === sent.revocation[0] && current.revocation[1] === sent.revocation[1]))
			) {
				this.revocations!.delete(originId);
			}
		}
		return {
			marks: prevMarks,
			clears: prevClears,
			revocations: prevRevocations,
			certifiedSinceClear: prevCertifiedSinceClear,
		};
	}
	private restore(
		marks: Map<number, PendingRouteMarkEntry> | undefined,
		revocations: Map<number, PendingRouteRevocationEntry> | undefined,
		settled?: SettledRouteStateVersions
	): void {
		if (settled) {
			for (const [originId, prev] of settled.marks) {
				if (prev === undefined) this.settledMarkVersion.delete(originId);
				else this.settledMarkVersion.set(originId, prev);
			}
			for (const [originId, prev] of settled.clears) {
				if (prev === undefined) this.settledClearVersion.delete(originId);
				else this.settledClearVersion.set(originId, prev);
			}
			for (const [originId, prev] of settled.revocations) {
				if (prev === undefined) this.settledRevokeVersion.delete(originId);
				else this.settledRevokeVersion.set(originId, prev);
			}
			for (const [originId, prev] of settled.certifiedSinceClear) {
				if (prev === undefined) this.settledCertifiedSinceClear.delete(originId);
				else this.settledCertifiedSinceClear.set(originId, prev);
			}
		}
		for (const [originId, sent] of marks ?? []) {
			const current = this.marks?.get(originId);
			if (!current) {
				(this.marks ??= new Map()).set(originId, {
					mark: [...sent.mark] as OriginRouteState,
					clearCertifiedFirst: sent.clearCertifiedFirst,
					version: sent.version,
					clearVersion: sent.clearVersion,
				});
			} else if (current.mark[4] === sent.mark[4] || current.mark[4] === undefined || sent.mark[4] === undefined) {
				if (current.mark[4] === undefined && sent.mark[4] !== undefined) current.mark[4] = sent.mark[4];
				if (sent.mark[2] === true || sent.clearCertifiedFirst) {
					current.clearCertifiedFirst = true;
					if (!current.clearVersion) current.clearVersion = sent.clearVersion || sent.version;
					if (current.mark[2] === undefined) {
						if (sent.mark[2] === true) {
							current.mark[2] = true;
							current.mark[1] = undefined;
							dropAnsweredWhole(current.mark);
						} else {
							current.mark[2] = false;
						}
					}
				} else if (sent.mark[2] === false && current.mark[2] === undefined) {
					current.mark[2] = false;
				}
				if (sent.mark[3] === true) current.mark[3] = true;
				if (current.mark[7] === undefined && sent.mark[7] !== undefined) current.mark[7] = sent.mark[7];
				if (typeof sent.mark[1] === 'number' && current.mark[2] !== true && sent.mark[2] !== true) {
					if (!(current.mark[1] <= sent.mark[1])) current.mark[1] = sent.mark[1];
					if (sent.mark[6] === true && current.mark[1] === 0) current.mark[6] = true;
				}
			}
		}
		for (const [originId, sent] of revocations ?? []) {
			if (!this.revocations?.has(originId)) {
				(this.revocations ??= new Map()).set(originId, {
					revocation: [...sent.revocation] as [number, string?],
					version: sent.version,
				});
			}
		}
	}
	private recordUnverifiedBatch(
		event: any,
		marks: Map<number, PendingRouteMarkEntry> | undefined,
		revocations: Map<number, PendingRouteRevocationEntry> | undefined,
		settled: SettledRouteStateVersions
	): UnverifiedRouteStateBatch | undefined {
		let safetyMarks: Map<number, PendingRouteMarkEntry> | undefined;
		for (const [originId, entry] of marks ?? []) {
			const isPartialTrue = entry.mark[2] === true;
			const isClear = Boolean(entry.clearCertifiedFirst);
			const isHole = entry.mark[3] === true;
			if (!isPartialTrue && !isClear && !isHole) continue;
			(safetyMarks ??= new Map()).set(originId, {
				mark: [
					entry.mark[0],
					undefined,
					isPartialTrue ? true : isClear ? false : undefined,
					isHole ? true : undefined,
					entry.mark[4],
				],
				clearCertifiedFirst: isClear || isPartialTrue ? true : undefined,
				version: entry.version,
				clearVersion: entry.clearVersion,
			});
		}
		if (!safetyMarks?.size && !revocations?.size) return undefined;
		const batch: UnverifiedRouteStateBatch = { event, marks: safetyMarks, revocations, settled };
		this.unverifiedBatches.push(batch);
		this.onSettled?.(event);
		return batch;
	}
	private removeUnverifiedBatch(batch: UnverifiedRouteStateBatch | undefined): void {
		if (!batch) return;
		const idx = this.unverifiedBatches.indexOf(batch);
		if (idx !== -1) this.unverifiedBatches.splice(idx, 1);
	}
	hasUnverifiedBatches(): boolean {
		return this.unverifiedBatches.length > 0;
	}
	/** Checks each batch against the nodes of the `[seq, id]` row its own event wrote (`nodesFor(event)`). */
	verifyPersisted(nodesFor: (event: any) => any[] | undefined, targetEvent?: any): boolean {
		if (this.unverifiedBatches.length === 0) return true;
		const matching: UnverifiedRouteStateBatch[] = [];
		const remaining: UnverifiedRouteStateBatch[] = [];
		for (const batch of this.unverifiedBatches) {
			if (targetEvent === undefined || batch.event === targetEvent) matching.push(batch);
			else remaining.push(batch);
		}
		// read before any batch is consumed: a reader that throws leaves them all for the next check
		const rows = matching.map((batch) => nodesFor(batch.event));
		this.unverifiedBatches = remaining;
		let allPersisted = true;
		for (const [index, batch] of matching.entries()) {
			const peerNodes = rows[index];
			let batchPersisted = true;
			for (const [originId, entry] of batch.marks ?? []) {
				const [, certifiedFrom, partialHistory, hole, gen] = entry.mark;
				const node = Array.isArray(peerNodes) ? peerNodes.find((n: any) => n?.id === originId) : undefined;
				if (gen !== undefined && node?.originGeneration !== gen) {
					continue;
				}
				if (!node) {
					batchPersisted = false;
					break;
				}
				if (partialHistory !== undefined && node.partialHistory !== partialHistory) {
					batchPersisted = false;
					break;
				}
				if (hole === true && node.hole !== true) {
					batchPersisted = false;
					break;
				}
				if (entry.clearCertifiedFirst || partialHistory === true) {
					const batchClearVer = entry.clearVersion || entry.version;
					const newerClearSettled = (this.settledClearVersion.get(originId) ?? 0) > batchClearVer;
					if (!newerClearSettled) {
						const recert = partialHistory === true ? undefined : this.settledCertifiedSinceClear.get(originId);
						const expectedCertified =
							recert &&
							recert.clearVersion === batchClearVer &&
							(gen === undefined || recert.generation === undefined || recert.generation === gen)
								? recert.start
								: certifiedFrom;
						if (
							typeof node.certifiedFrom === 'number' &&
							(typeof expectedCertified !== 'number' || node.certifiedFrom !== expectedCertified)
						) {
							batchPersisted = false;
							break;
						}
					}
				}
			}
			if (batchPersisted) {
				for (const [originId, entry] of batch.revocations ?? []) {
					const [, gen] = entry.revocation;
					const node = Array.isArray(peerNodes) ? peerNodes.find((n: any) => n?.id === originId) : undefined;
					if (gen !== undefined && node?.originGeneration !== gen) {
						continue;
					}
					// a level-1 floor is cleared rather than revoked, and a later certificate may floor it again
					if (gen === undefined && typeof node?.originGeneration !== 'string') continue;
					if (node?.floorRevoked !== true) {
						batchPersisted = false;
						break;
					}
				}
			}
			if (!batchPersisted) {
				this.restore(batch.marks, batch.revocations, batch.settled);
				allPersisted = false;
			}
		}
		return allPersisted;
	}
	/**
	 * Attaches what is pending; it is settled when `onCommit` runs (chained after any the event has), and
	 * `onFailure` restores settled entries if the transaction or an `onCommit` callback fails before
	 * `updateRecordedSequenceId` persists the sequence row.
	 */
	attachTo(event: any): void {
		const sent = this.snapshot(event);
		if (!sent) return;
		let settled: SettledRouteStateVersions | undefined;
		let unverifiedBatch: UnverifiedRouteStateBatch | undefined;
		let activeMarks: Map<number, PendingRouteMarkEntry> | undefined = sent[0];
		let activeRevocations: Map<number, PendingRouteRevocationEntry> | undefined = sent[1];
		const onCommit = event.onCommit;
		event.onCommit = async (...args: unknown[]) => {
			if (onCommit) await onCommit(...args);
			activeMarks = this.filterUnsettledMarks(sent[0]);
			activeRevocations = this.filterUnsettledRevocations(sent[1]);
			if (!this.takenEvents.has(event)) {
				this.writeEventFields(event, activeMarks, activeRevocations);
			}
			settled = this.settle(activeMarks, activeRevocations);
			unverifiedBatch = this.recordUnverifiedBatch(event, activeMarks, activeRevocations, settled);
		};
		const prevOnFailure = event.onFailure;
		event.onFailure = (error: unknown, position: number, afterCommit?: boolean) => {
			this.removeUnverifiedBatch(unverifiedBatch);
			this.restore(activeMarks, activeRevocations, settled);
			return prevOnFailure ? prevOnFailure(error, position, afterCommit) : false;
		};
	}
	/** For a commit callback already running: attaches and settles at once, restoring on failure. */
	takeInto(event: any): void {
		const sent = this.snapshot(event);
		if (!sent) return;
		if (event && typeof event === 'object') this.takenEvents.add(event);
		const settled = this.settle(sent[0], sent[1]);
		const unverifiedBatch = this.recordUnverifiedBatch(event, sent[0], sent[1], settled);
		const prevOnFailure = event.onFailure;
		event.onFailure = (error: unknown, position: number, afterCommit?: boolean) => {
			this.removeUnverifiedBatch(unverifiedBatch);
			this.restore(sent[0], sent[1], settled);
			return prevOnFailure ? prevOnFailure(error, position, afterCommit) : false;
		};
	}
	get size(): number {
		return (this.marks?.size ?? 0) + (this.revocations?.size ?? 0);
	}
}

/** Keeps the floors a sequence update carried until the blob rule lets them be persisted. */
type ReceivedOriginFloor = [number, number, boolean, string?, boolean?];
export class PendingOriginFloors {
	private pending: Map<number, ReceivedOriginFloor> | undefined;
	private generations = new Map<number, string>();
	note(floors: Iterable<ReceivedOriginFloor> | undefined): void {
		if (!floors) return;
		for (const floor of floors) {
			const existing = (this.pending ??= new Map()).get(floor[0]);
			const knownGen = this.generations.get(floor[0]);
			// a certificate naming another generation (or a generation-stamped lower floor replacing an un-stamped one) starts the origin over
			const newGeneration =
				typeof floor[3] === 'string' &&
				(typeof existing?.[3] === 'string'
					? floor[3] !== existing[3]
					: knownGen !== undefined
						? floor[3] !== knownGen
						: existing !== undefined && floor[1] < existing[1]);
			if (typeof floor[3] === 'string') this.generations.set(floor[0], floor[3]);
			if (!existing || existing[1] < floor[1] || newGeneration) {
				this.pending.set(floor[0], [...floor] as ReceivedOriginFloor);
			} else if (existing[1] === floor[1]) {
				if (floor[2] && !existing[2]) existing[2] = true;
				// a level-2 certificate for the same floor carries what a level-1 one lacks, or updates fullCoverage
				if (floor[3] !== undefined && (existing[3] === undefined || floor[3] === existing[3])) {
					existing[3] = floor[3];
					existing[4] = floor[4];
				}
			}
		}
	}
	/** A revoked origin's held certificate must not land after the revocation. */
	drop(originId: number): void {
		this.pending?.delete(originId);
	}
	take(blocked: boolean): ReceivedOriginFloor[] | undefined {
		if (!this.pending?.size || blocked) return undefined;
		const floors = [...this.pending.values()];
		this.pending.clear();
		return floors;
	}
	takeForCommit(event: any, blocked: boolean): void {
		if (!this.pending?.size || blocked) return;
		const batch = new Map(this.pending);
		this.pending.clear();
		event.originFloors = [...batch.values()];
		const prevOnFailure = event.onFailure;
		event.onFailure = (error: unknown, position: number, afterCommit?: boolean) => {
			this.restore(batch);
			return prevOnFailure ? prevOnFailure(error, position, afterCommit) : false;
		};
	}
	private restore(batch: Map<number, ReceivedOriginFloor>): void {
		const current = this.pending ? [...this.pending.values()] : undefined;
		this.pending = new Map(batch);
		if (current) this.note(current);
	}
	get size(): number {
		return this.pending?.size ?? 0;
	}
}

/** The `[Symbol.for('seq'), id]` rows of `__dbis__` by id, skipping any row that does not decode (harper-pro#352). */
export function collectSeqRows(seqEntries: Iterable<{ key: any; value: any }>): Map<number, DbisCursor> {
	const rows = new Map<number, DbisCursor>();
	for (const entry of seqEntries) {
		let value: any;
		try {
			value = entry.value;
		} catch {
			continue;
		}
		const id = entry.key?.[1];
		if (typeof id === 'number' && value && typeof value === 'object') rows.set(id, value);
	}
	return rows;
}

type CopyPassState = {
	passId: number;
	startTime: number;
	resumed: boolean;
	resumedWithWidening: boolean;
	fullCoverage?: boolean;
	seqDurableAtCopyStart: boolean;
	completeReceived: boolean;
	restored: boolean;
	originGenerations?: ReadonlyMap<number, string | undefined>;
	holedOrigins?: ReadonlySet<number> | ReadonlyMap<number, string | undefined>;
	/** The `[seq, id]` row this pass's marks were written to. */
	routeId?: number;
	/** The sender's generation, when the sender anchored this copy on its own log's exact boundary. */
	wholeOwnGeneration?: string;
	/** What the sender's tail after the copy proved: the generation it holds whole, or `false` when it fell back. */
	tailProven?: string | false;
};

/**
 * Restores `partialHistory: false` once a full base copy has both received `COPY_COMPLETE` and durably
 * reached `copyStartTime` in the current pass. Never sets `certifiedFrom`: base-copy rows are applied
 * without audit entries (`isCopyApply`), so `certifiedFrom` is earned only by a later floor-only resume.
 * A copy the sender anchored on its own log's exact boundary marks the route as holding every row the sender has of
 * its own (`copiedWhole`) once a clean scan of the tail behind it proves the generation (`ROUTE_WHOLE`); any other
 * completed copy clears that mark.
 */
export function restoreCompletedCopyPass(
	pass: CopyPassState | undefined,
	currentPass: number,
	partialMarked: Set<number> | Map<number, string | undefined>,
	pendingRouteState: PendingRouteState
): boolean {
	if (!pass || pass.restored || !pass.completeReceived || !pass.seqDurableAtCopyStart) return false;
	if (pass.passId !== currentPass) return false;
	pass.restored = true;
	if (!pass.resumedWithWidening && pass.fullCoverage !== false) {
		for (const entry of partialMarked) {
			const id = Array.isArray(entry) ? entry[0] : entry;
			const markedGen = Array.isArray(entry) ? entry[1] : undefined;
			const gen = pass.originGenerations?.get(id) ?? markedGen;
			pendingRouteState.partialHistory(id, false, gen);
			if (pass.holedOrigins?.has(id)) {
				const holeGen = pass.holedOrigins instanceof Map ? pass.holedOrigins.get(id) : undefined;
				if (holeGen === undefined || gen === undefined || holeGen === gen) {
					pendingRouteState.hole(id, holeGen ?? gen);
				}
			}
		}
		partialMarked.clear();
		if (pass.routeId !== undefined)
			pendingRouteState.copiedWhole(
				pass.routeId,
				typeof pass.wholeOwnGeneration === 'string' && pass.tailProven === pass.wholeOwnGeneration
					? pass.wholeOwnGeneration
					: false
			);
	}
	return true;
}

type SharedRouteSafetyState = {
	pendingRouteState: PendingRouteState;
	partialMarked: Map<number, string | undefined>;
	holedOrigins: Map<number, string | undefined>;
	revokedOrigins: Map<number, string | undefined>;
	ownerConnectionId?: string;
};
const sharedRouteSafetyByDb = new WeakMap<object, Map<string, SharedRouteSafetyState>>();
const COPY_BOUND_HEADROOM_MS = 60_000;
// Terminal and shared by every socket: no fold mutates an empty exclusion set.
const EVERY_TABLE_REQUESTED = { allowlist: false, names: new Set<string>() };
/**
 * The bound a copy-applied row reserves: the copy start covers every row below it, and past the start the
 * reservation reaches ahead by at least the row's distance, so any series of explicit versions above the start
 * costs a logarithmic number of bound commits. Over-reserving only voids more route starts.
 */
export function copyBoundReservation(version: number, copyStart: number): number {
	return version > copyStart ? version + Math.max(version - copyStart, COPY_BOUND_HEADROOM_MS) : copyStart;
}

function mergeCopyBoundRecordInto(target: Map<number, number>, source: unknown): void {
	if (!source || typeof source !== 'object') return;
	for (const [k, v] of Object.entries(source)) {
		const originId = Number(k);
		if (Number.isInteger(originId) && typeof v === 'number' && Number.isFinite(v)) {
			const prev = target.get(originId) ?? 0;
			if (v > prev) target.set(originId, v);
		}
	}
}

/**
 * Merges every peer's `[copyBound, peerId]` row (core's `readCopyBounds`, which throws on a malformed row) and an
 * optional copy cursor's `maxCopiedVersionByOrigin` into `target`. Without `holes`, a `[copyBound, *, 'hole']` row is
 * left out of the connection's own certification gate: admission and the relay gate read hole rows themselves.
 */
export function mergePersistedCopyBounds(
	target: Map<number, number>,
	dbisDB: DbisStore | undefined,
	cursor?: DbisCursor,
	holes = true
): Map<number, number> {
	if (typeof dbisDB?.getRange === 'function') {
		if (holes) {
			for (const [originId, bound] of readCopyBounds(dbisDB)) {
				if (!(target.get(originId)! >= bound)) target.set(originId, bound);
			}
		} else {
			// a malformed row is skipped here rather than refused: admission refuses on its own read of it
			for (const { key, value } of dbisDB.getRange({
				start: COPY_BOUND_KEY,
				end: [COPY_BOUND_KEY, Buffer.from([0xff])],
			}) as Iterable<{ key: any; value: unknown }>) {
				if (key[2] !== HOLE_ROW) mergeCopyBoundRecordInto(target, value);
			}
		}
	}
	mergeCopyBoundRecordInto(target, cursor?.maxCopiedVersionByOrigin);
	return target;
}

/**
 * The rows a copy from `peerId` owns, which no other writer touches: `[copyBound, peerId]` holds the exact highest
 * version each completed pass copied per origin, and `[copyBound, peerId, 'reserved', pass]` the bounds the pass
 * that started at `pass` reserved ahead of its rows. Core's admission reads them all and core's `writeCopyBounds`
 * writes them; route `[seq, *]` rows are never written here. A pass that never settles leaves its reservation,
 * which keeps voiding the starts it covers.
 *
 * The bounds that stay committed: every settled row, and this pass's own reservation (others' can be dropped).
 */
export function readCommittedCopyBounds(dbisDB: DbisStore, peerId: number, pass: number | string): Map<number, number> {
	readCopyBounds(dbisDB);
	const committed = new Map<number, number>();
	for (const { key, value } of dbisDB.getRange!({
		start: COPY_BOUND_KEY,
		end: [COPY_BOUND_KEY, Buffer.from([0xff])],
	}) as Iterable<{ key: any; value: unknown }>) {
		if (key.length === 2 || (key[1] === peerId && key[2] === 'reserved' && key[3] === pass)) {
			mergeCopyBoundRecordInto(committed, value);
		}
	}
	return committed;
}

/** The bounds core accepts; a malformed one is dropped here, as it always was, rather than refusing the write. */
function validBounds(bounds: ReadonlyMap<number, number>): Map<number, number> {
	const valid = new Map<number, number>();
	for (const [originId, bound] of bounds) {
		if (Number.isInteger(originId) && originId >= 0 && Number.isFinite(bound) && bound >= 0) valid.set(originId, bound);
	}
	return valid;
}

/**
 * Core's `writeCopyBounds` is the one writer of these rows. It merges past an unrelated malformed row and releases a
 * malformed reservation unread, so the refusal admission makes on one is kept here: a malformed row anywhere fails the
 * write, and the rejection (never a `false`, which means unchanged) leaves the pass's reservation in place.
 */
async function writeCopyBoundRows(
	dbisDB: DbisStore,
	peerId: number,
	rootStore: any,
	change: CopyBoundChange
): Promise<boolean> {
	const root = rootStore ?? (dbisDB as any).rootStore;
	readCopyBounds(root?.dbisDb ?? dbisDB);
	return writeCopyBounds(root, peerId, change);
}

/**
 * Reserves `bounds` for a pass in progress, and raises the peer's copy fence to `fence`, in one commit; resolves true
 * once a raised reservation or fence is committed.
 */
export function persistMergedCopyBounds(
	dbisDB: DbisStore | undefined,
	bounds: ReadonlyMap<number, number>,
	peerId = 0,
	rootStore?: any,
	pass: number | string = 0,
	fence?: number
): Promise<boolean> {
	if (!dbisDB?.put || (bounds.size === 0 && fence === undefined)) return Promise.resolve(false);
	return writeCopyBoundRows(dbisDB, peerId, rootStore, { raise: validBounds(bounds), at: ['reserved', pass], fence });
}

/**
 * Where a copy's skipped log ends: the copy start, a relayed origin's anchor above it, from which this node resumes
 * that origin's log (`drainCopyOriginAnchors`), or the fence the leader advertised (`advertisedCopyFence`, 0 when it has
 * none and pruned nothing). A leader from before copy fences advertises none and may have pruned history above its
 * copy start, so that copy, or one advertising anything but a position, is fenced at `now`.
 */
export function copyFenceFor(
	copyStart: number,
	originAnchors: ReadonlyMap<string, number> | undefined,
	leaderFence: unknown,
	now: number
): number {
	let fence = copyStart;
	for (const anchor of originAnchors?.values() ?? []) if (anchor > fence) fence = anchor;
	const advertised = leaderFence === 0 || isValidFrameTxnLogKey(leaderFence) ? (leaderFence as number) : now;
	if (advertised > fence) fence = advertised;
	return fence;
}

/**
 * Why this thread must not send a base copy of a database, or undefined. A copy is complete by construction, so one
 * iterated from a catalog holding none of the database's tables would arrive empty and marked complete; the peer
 * reconnects instead, and the new connection binds the live catalog.
 */
export function copyNotHeldReason(
	databaseName: string,
	boundTables: Record<string, any> | undefined,
	liveTables: Record<string, any> | undefined,
	holdsNewDatabases: boolean,
	storageExists: () => boolean
): string | undefined {
	const holdsTables = (catalog: Record<string, any> | undefined) =>
		Object.values(catalog ?? {}).some((table: any) => table?.attributes);
	if (databaseName === 'system' || holdsTables(boundTables)) return;
	if (holdsNewDatabases) return 'this worker has not loaded the tables the clone restored';
	// a loaded database that has no tables yet
	if (boundTables && boundTables === liveTables) return;
	if (!holdsTables(liveTables) && !storageExists()) return;
	return boundTables
		? 'this connection bound an earlier instance of the database'
		: 'this connection opened before the database loaded here';
}

const copyRefusals = new Map<string, number>();
const COPY_REFUSAL_WARN_AT = 10;

/**
 * The fence a copy from this node advertises: its own copy fence, raised to what its log prunes removed, since the
 * receiver cannot serve history this node no longer holds. A bound it cannot read is taken as `now`, which covers
 * every pruned key while clocks agree within the retention period (the clock limit the SSE reference states).
 */
export function advertisedCopyFence(ownFence: number, purgeBound: number | undefined, now: number): number {
	return Math.max(ownFence, purgeBound ?? now);
}

/**
 * The fence a copy from this node passes on, once any copy it holds with no fence is fenced. One it still cannot place
 * (an unreadable row) is taken as no lower than anything it can read; a read failure never stops the copy.
 */
async function leaderCopyFence(dbisDB: DbisStore | undefined, rootStore: any): Promise<number> {
	if (!dbisDB) return 0;
	try {
		await fenceUnfencedCopies(rootStore, Date.now());
		const fence = readCopyFence(dbisDB);
		if (Number.isFinite(fence)) return fence;
	} catch {}
	try {
		return copyFenceAtLeast(dbisDB, Date.now());
	} catch {
		return Date.now();
	}
}

const fencedRoots = new WeakSet<object>();
/** Once per process and database: fences the copies a build that kept no fence applied, so their gap is refused. */
function fenceEarlierCopiesOnce(rootStore: any): void {
	if (!rootStore || fencedRoots.has(rootStore)) return;
	fencedRoots.add(rootStore);
	fenceUnfencedCopies(rootStore, Date.now()).catch((error) => {
		fencedRoots.delete(rootStore);
		logger.warn?.('could not fence the copies applied before copy fences were kept', error);
	});
}

const HOLE_ROW = 'hole';
/** A copy pass's record of the records it dropped, as one `[copyBound, peerId, 'hole', pass, revision, lossKey]` row. */
export type CopyHole = { peerId: number; slot: (string | number)[]; origins: number[]; lossKey: number };

/**
 * Records that the copy pass `pass` from `peerId` dropped records of `origins`, the highest keyed at `lossKey`, at
 * `HOLE_COPY_BOUND`, which no route start passes. A row is never rewritten: the pass's next drop writes the next
 * revision, carrying every origin and the highest key so far, and releases `previous` in the same commit.
 */
export function persistCopyHole(
	dbisDB: DbisStore | undefined,
	peerId: number,
	rootStore: any,
	pass: string,
	revision: number,
	origins: Iterable<number>,
	lossKey: number,
	previous?: (string | number)[]
): Promise<boolean> {
	// no store must not read as "unchanged": a hole that is not written would let the projection complete
	if (!dbisDB?.put) return Promise.reject(new Error('No store to record a copy hole in'));
	return writeCopyBoundRows(dbisDB, peerId, rootStore, {
		raise: new Map(Array.from(origins, (originId) => [originId, HOLE_COPY_BOUND])),
		at: [HOLE_ROW, pass, revision, lossKey],
		release: previous ? [previous] : [],
	});
}

export function readCopyHoles(dbisDB: DbisStore | undefined): CopyHole[] {
	const holes: CopyHole[] = [];
	if (typeof dbisDB?.getRange !== 'function') return holes;
	for (const { key, value } of dbisDB.getRange({
		start: COPY_BOUND_KEY,
		end: [COPY_BOUND_KEY, Buffer.from([0xff])],
	}) as Iterable<{ key: any; value: unknown }>) {
		if (key[2] !== HOLE_ROW || typeof key[1] !== 'number') continue;
		holes.push({
			peerId: key[1],
			slot: key.slice(2),
			origins: Object.keys(value ?? {}).map(Number),
			lossKey: typeof key[5] === 'number' ? key[5] : HOLE_COPY_BOUND,
		});
	}
	return holes;
}

function copyHoleOriginNames(auditStore: any, origins: Iterable<number>): string[] {
	return Array.from(origins, (originId) => getNodeNameForId(auditStore, originId) ?? `node#${originId}`);
}

/** The hole rows standing in a database, for `cluster_status`: each voids checkpoint admission for its origins. */
export function copyHoleStatus(
	dbisDB: DbisStore | undefined,
	auditStore: any
): { source: string; origins: string[]; lostAt?: string }[] {
	return readCopyHoles(dbisDB).map(({ peerId, origins, lossKey }) => ({
		source: getNodeNameForId(auditStore, peerId) ?? `node#${peerId}`,
		origins: copyHoleOriginNames(auditStore, origins),
		lostAt: lossKey < HOLE_COPY_BOUND ? new Date(lossKey).toISOString() : undefined,
	}));
}

/**
 * Once a pass's rows are durable: merges the exact versions it copied into the settled row and drops its
 * reservation in the same commit, so a route can certify again from just above what was actually copied. It releases
 * no hole row: nothing a copy reports shows that its walk carried a lost record.
 */
export function settleCopyBounds(
	dbisDB: DbisStore | undefined,
	copied: ReadonlyMap<number, number>,
	peerId = 0,
	rootStore?: any,
	pass: number | string = 0
): Promise<boolean> {
	if (!dbisDB?.put) return Promise.resolve(false);
	const raise = validBounds(copied);
	return writeCopyBoundRows(dbisDB, peerId, rootStore, {
		raise: raise.size > 0 ? raise : undefined,
		release: [['reserved', pass]],
	});
}

/**
 * Never borrows another peer's row: that subscription can cover a different table scope. A removed origin (its
 * `hdb_nodes` row deleted) was excluded on every relay while it was a direct peer, so only its own connection's
 * row records what this node holds of it: its own-origin cursor, or `seqId` on a row older than origin cursors.
 */
export function buildOriginCursorVector(
	seqRows: Map<number, DbisCursor>,
	peerId: number,
	nameForId: (id: number) => string | undefined,
	isMember: (name: string) => boolean,
	useFloors = false,
	admits?: (source: number, origin: number) => boolean,
	/** Called with each origin resumed floor-only (a level-2 row on a level-2 route), its start and generation. */
	floorOnly?: (originId: number, start: number, generation: string) => void,
	/** Highest copied record version per origin from an audit-less base copy; a floor at or below it must not resume floor-only. */
	minFloorOnlyStart?: ReadonlyMap<number, number>,
	ownId = 0
): Record<string, number> {
	const cursorOf = (node: any, allowFloorOnly: boolean, member: boolean): number | undefined => {
		const position = isValidFrameTxnLogKey(node?.originLogKey) ? node.originLogKey : undefined;
		if (!useFloors || !isValidFloor(node?.closedFloor)) return position;
		// a checkpoint-grade row resumes exactly below its floor, so a transaction reserved below the
		// position and committed after it is re-sent rather than filtered by the sender's position
		if (allowFloorOnly && floorOnly && checkpointGradeRow(node)) {
			const start = cursorBelowFloor(node.closedFloor);
			const minStart = minFloorOnlyStart?.get(node.id);
			if (!(minStart !== undefined && start <= minStart)) {
				floorOnly(node.id, start, node.originGeneration);
				return start;
			}
		}
		// A removed origin's floor stops advancing, so resuming below it would resend everything since on every
		// reconnect (harper-pro#989). It commits nothing past its position any more (fenced and drained, or forced
		// out and no longer sent here), and the sender starts it ORIGIN_CURSOR_OVERLAP_MS below the cursor.
		if (!member)
			return position === undefined
				? cursorBelowFloor(node.closedFloor)
				: Math.max(position, cursorBelowFloor(node.closedFloor));
		return cursorBelowFloor(node.closedFloor);
	};
	const cursors = new Map<string, number>();
	const peerNodes = seqRows.get(peerId)?.nodes;
	for (const node of Array.isArray(peerNodes) ? peerNodes : []) {
		if (!node || typeof node !== 'object' || node.id === ownId || (admits && !admits(peerId, node.id))) continue;
		const name = nameForId(node.id);
		if (name === undefined) continue;
		const cursor = cursorOf(node, true, isMember(name));
		if (cursor !== undefined) cursors.set(name, cursor);
	}
	for (const [id, row] of seqRows) {
		if (id === peerId || id === ownId || (admits && !admits(id, id))) continue;
		const name = nameForId(id);
		if (name === undefined || cursors.has(name) || isMember(name)) continue;
		const ownNodes = Array.isArray(row.nodes) ? row.nodes : [];
		const cursor =
			cursorOf(
				ownNodes.find((node) => node?.id === id),
				false,
				false
			) ?? row.seqId;
		if (isValidFrameTxnLogKey(cursor) && cursor > 1) cursors.set(name, cursor);
	}
	return Object.fromEntries(cursors);
}

/**
 * A peer-supplied `{ originName: logKey }` map — a cursor vector or a copy's relayed-log anchors — as a Map of its
 * valid entries. A malformed map or entry is dropped: that origin then starts at 0, as without the capability.
 */
export function parseOriginKeyMap(value: unknown): Map<string, number> {
	const keys = new Map<string, number>();
	if (!value || typeof value !== 'object' || Array.isArray(value)) return keys;
	for (const [name, logKey] of Object.entries(value)) {
		if (isValidFrameTxnLogKey(logKey)) keys.set(name, logKey as number);
	}
	return keys;
}

export function resolveOriginFloors(
	vector: unknown,
	nameToId: Record<string, number> | undefined
): Map<string, number> {
	const floors = new Map<string, number>();
	if (!nameToId) return floors;
	for (const [name, cursor] of parseOriginKeyMap(vector)) {
		// An origin this node has no id for has no log here to bound, and a lookup must not mint one.
		if (!Object.hasOwn(nameToId, name) || typeof nameToId[name] !== 'number') continue;
		const floor = cursor - ORIGIN_CURSOR_OVERLAP_MS;
		if (floor > 0) floors.set(name, floor);
	}
	return floors;
}

export interface OwnOriginRecoveryRange {
	name: string;
	startTime: number;
	endTime: number;
}

// replication/DESIGN.md note 39: re-applying a held own write would log it again under a fresh local key
export function isHeldOwnWrite(
	held: { version?: number; nodeId?: number } | undefined,
	version: number,
	ownId = 0
): boolean {
	return held !== undefined && held.version === version && (held.nodeId ?? 0) === ownId;
}

const ownMessageIdentity = (tableId: number, id: any, version: number) =>
	`${tableId}:${version}:${toBufferKey(id).toString('latin1')}`;

/**
 * The messages this node's own log holds at `txnLogKey`, from transactions read through their `endTxn` only:
 * replayLogs may not restore a torn transaction's readable prefix.
 */
export function ownMessagesLoggedAt(auditStore: any, txnLogKey: number): Set<string> {
	const logged = new Set<string>();
	// several transactions can share a key
	let unfinished: string[] = [];
	try {
		const range: any = auditStore.getRange({ start: txnLogKey, exactStart: true, log: 'local' });
		for (const entry of range) {
			if (entry.txnLogKey !== txnLogKey) break;
			if (entry.type === 'message') unfinished.push(ownMessageIdentity(entry.tableId, entry.recordId, entry.version));
			if (entry.endTxn) {
				for (const identity of unfinished) logged.add(identity);
				unfinished = [];
			}
		}
		if (unfinished.length > 0 || range.failedLogs?.size > 0 || range.corruptFrameStop?.breaks > 0)
			throw new Error('the own log could not be read through every transaction');
	} catch (error) {
		logger.warn?.(
			`Own-origin recovery: could not read the own log at ${txnLogKey}; a returned message it holds may be published again`,
			error
		);
	}
	return logged;
}

export function isHeldOwnMessage(logged: Set<string>, tableId: number | undefined, id: any, version: number): boolean {
	if (logged.size === 0 || tableId === undefined) return false;
	try {
		return logged.has(ownMessageIdentity(tableId, id, version));
	} catch {
		return false;
	}
}

/**
 * The receiver applies its own residency records of a sharded table only from a snapshot copy, and closes the
 * link on one sent live (non-obvious behavior 39, "Known limits"), so the recovery pass leaves them out.
 */
export function returnedByOwnOriginRecovery(table: { residency?: unknown } | undefined, type: string): boolean {
	return !(table?.residency && isResidencyRecord(type));
}

/**
 * The node subscription the receiver tagged as its own writes, asked back after a restart
 * (`ownOriginRecovery.ts`). Only from a receiver that advertised the capability; a failover self catch-up
 * names the receiver too and keeps its old handling.
 */
export function findOwnOriginRecoveryRange(
	nodeSubscriptions: any[],
	receiver: string | undefined,
	supported: boolean
): OwnOriginRecoveryRange | undefined {
	if (!supported || !receiver) return undefined;
	return nodeSubscriptions.find(
		(node) =>
			node?.ownOriginRecovery === true &&
			node.name === receiver &&
			isValidFrameTxnLogKey(node.startTime) &&
			isValidFrameTxnLogKey(node.endTime) &&
			node.startTime < node.endTime
	);
}

/**
 * `timeRange` is `false` for an excluded origin, `{ startTime, endTime }` for a listed one, and `undefined` for
 * neither, which matches only under an exclusion list (a multi-log range) and only above the origin's `floor`.
 */
export function matchesSubscriptionPosition(
	timeRange: { startTime: number; endTime?: number } | false | undefined,
	includesUnlisted: boolean,
	floor: number | undefined,
	position: number
): boolean {
	if (timeRange === undefined) return includesUnlisted && !(position <= floor);
	return !!timeRange && timeRange.startTime < position && (!timeRange.endTime || timeRange.endTime > position);
}

/**
 * The last committed key of every log a base copy's tail reads besides the sender's own (`skipLogs` names the
 * rest). The copy holds everything committed before its anchor, so the tail resumes each such log in append
 * order past this key (`resumeAfterExactStart`), with no time assumption. An empty or unreadable log gets no
 * anchor and starts at 0.
 */
export function collectRelayedLogAnchors(auditStore: any, skipLogs: Set<string>): Map<string, number> {
	const anchors = new Map<string, number>();
	auditStore.loadLogs?.();
	for (const logName of auditStore.logByName?.keys() ?? []) {
		if (logName === 'local' || skipLogs.has(logName)) continue;
		const key = findLastCommittedLogKey(auditStore, logName);
		if (key) anchors.set(logName, key);
	}
	return anchors;
}

/**
 * Pulls one entry so every exact boundary in `rangeOptions` has been checked. A throw is the same outcome as a recorded
 * failure. When the failure is attributed to particular logs, it is the set of their names; a corrupt frame is not.
 */
export function rangeBoundaryFailure(auditStore: any, rangeOptions: any): unknown {
	try {
		const probe: any = auditStore.getRange(rangeOptions);
		const probeIterator = probe[Symbol.iterator]();
		try {
			probeIterator.next();
		} finally {
			// releases the single-log iterator now; a no-op on the multi-log aggregate, which has no teardown hook
			probeIterator.return?.();
		}
		if (probe.corruptFrameStop?.breaks > 0) return true;
		if (!(probe.exactStartFailures?.size > 0 || probe.failedLogs?.size > 0)) return false;
		return new Set<string>([...(probe.exactStartFailures?.keys() ?? []), ...(probe.failedLogs ?? [])]);
	} catch (error) {
		return error;
	}
}

/** The anchors a failed boundary probe did not name, or undefined when that leaves nothing narrower to probe. */
export function anchorsWithoutFailedLogs(
	anchors: Map<string, number>,
	failure: unknown
): Map<string, number> | undefined {
	if (!(failure instanceof Set)) return undefined;
	const kept = new Map([...anchors].filter(([logName]) => !failure.has(logName)));
	return kept.size > 0 && kept.size < anchors.size ? kept : undefined;
}

/**
 * Merges `anchor - ORIGIN_CURSOR_OVERLAP_MS` for each relayed anchor into `originFloors`, keeping the higher
 * floor, and builds `originFloorById` from the result, omitting `exactAnchors`.
 */
export function applyRelayedAnchorFloors(
	originFloors: Map<string, number> | undefined,
	relayedAnchors: ReadonlyMap<string, number> | undefined,
	exactAnchors: ReadonlyMap<string, number> | undefined,
	nameToId: Record<string, number> | undefined
): { originFloors: Map<string, number> | undefined; originFloorById: number[] | undefined } {
	if (!originFloors?.size && !relayedAnchors?.size) {
		return { originFloors: undefined, originFloorById: undefined };
	}
	const floors = new Map(originFloors);
	if (relayedAnchors?.size) {
		for (const [logName, floor] of resolveOriginFloors(Object.fromEntries(relayedAnchors), nameToId)) {
			if (floor > (floors.get(logName) ?? 0)) floors.set(logName, floor);
		}
	}
	let originFloorById: number[] | undefined;
	if (nameToId) {
		for (const [logName, floor] of floors) {
			if (exactAnchors?.has(logName) || !Object.hasOwn(nameToId, logName)) continue;
			const id = nameToId[logName];
			if (typeof id === 'number') (originFloorById ??= [])[id] = floor;
		}
	}
	return { originFloors: floors.size > 0 ? floors : undefined, originFloorById };
}

/**
 * Receive-side silence watchdog. Arm with `reset()` whenever incoming activity is observed
 * (peer ping, pong, message). If `intervalMs` elapses with the underlying socket's `bytesRead`
 * unchanged, `onSilence` is invoked exactly once.
 *
 * Only `bytesRead` is checked — `bytesWritten` reflects our own outbound traffic (pings, blob
 * sends) and is not proof that the peer is alive. Including it would let our own keepalive
 * pings suppress the watchdog in the exact missed-sendPing scenario this is meant to recover.
 *
 * Callers should suspend the watchdog (via `stop()`) when the underlying WS is intentionally
 * paused for backpressure: `bytesRead` is frozen by design while paused and would otherwise
 * cause a spurious termination of a healthy connection.
 *
 * Exported so the timer logic can be exercised in isolation by `unitTests/replication/
 * receiveWatchdog.test.mjs` — production callers go through `replicateOverWS`.
 */
export function createReceiveWatchdog(opts: {
	// A function lets the threshold change per-arm without rebuilding the watchdog — used so the byte
	// watchdog can widen the window to COPY_TIMEOUT while inCopyMode and fall back to PING_TIMEOUT after
	// (harper-pro#460). A plain number is still accepted for the fixed-threshold callers.
	intervalMs: number | (() => number);
	getBytesRead: () => number;
	// Transport-evidence gate (harper-pro#697): with a sampler supplied, a primary-silent window
	// fires only when the sampled counter moved during it AND keeps moving through one extra
	// confirmIntervalMs (buffered bytes can drain moments after a re-arm, so single-window movement
	// may be stale residue). Silence on both counters, an undefined sample, or a sampler throw is
	// never licence to fire: stand down (reporting unobservability once) and leave the state to the
	// byte-silence watchdog. Full rationale in replication/DESIGN.md item 15(c).
	getTransportActivity?: () => number | undefined;
	confirmIntervalMs?: number;
	onTransportUnobservable?: () => void;
	onSilence: () => void;
}): { reset: () => void; stop: () => void } {
	let timer: NodeJS.Timeout | undefined;
	let bytesReadAtArm = 0;
	let lastResetAt = 0;
	let transportAtArm = 0;
	let transportKnown = false;
	let transportEvidencePending = false;
	let reportedUnobservable = false;
	const resolveIntervalMs = () => (typeof opts.intervalMs === 'function' ? opts.intervalMs() : opts.intervalMs);
	const snapshotTransport =
		opts.getTransportActivity &&
		(() => {
			let sampled;
			try {
				sampled = opts.getTransportActivity();
			} catch {
				sampled = undefined; // a throwing sampler must degrade to "unobservable", never crash the timer
			}
			transportKnown = sampled !== undefined;
			transportAtArm = sampled ?? 0;
		});
	// Coalesce rapid reset() calls (e.g. message frames arriving thousands of times per second
	// during a large copy) so we do not churn setTimeout/clearTimeout per frame. Granularity loss
	// is small relative to intervalMs — at worst the watchdog fires this much earlier or later.
	const throttleMs = Math.min(1000, Math.max(100, resolveIntervalMs() / 30));
	function check() {
		const current = opts.getBytesRead();
		if (current === bytesReadAtArm) {
			if (snapshotTransport) {
				const hadBaseline = transportKnown;
				const baseline = transportAtArm;
				snapshotTransport();
				const transportMoved = hadBaseline && transportKnown && transportAtArm !== baseline;
				if (!transportMoved || !transportEvidencePending) {
					// Either no positive evidence the peer was alive during this window (bytes frozen,
					// or the socket unobservable at either end of it), or first-window evidence that
					// could still be buffered residue: re-arm and hold the strike for confirmation.
					transportEvidencePending = transportMoved;
					if ((!hadBaseline || !transportKnown) && !reportedUnobservable) {
						reportedUnobservable = true;
						try {
							opts.onTransportUnobservable?.();
						} catch {
							// diagnostics must never crash the timer callback
						}
					}
					lastResetAt = Date.now();
					timer = setTimeout(
						check,
						transportEvidencePending ? (opts.confirmIntervalMs ?? resolveIntervalMs()) : resolveIntervalMs()
					).unref();
					return;
				}
			}
			timer = undefined;
			opts.onSilence();
			return;
		}
		// Bytes advanced since the last arm — but the activity may have been swallowed by the
		// reset() throttle, so we cannot rely on an external caller to re-arm us. Re-arm from
		// the new baseline; otherwise a throttled-reset-then-silence sequence would leave the
		// watchdog permanently inactive (see PR #234 review).
		bytesReadAtArm = current;
		snapshotTransport?.();
		transportEvidencePending = false;
		lastResetAt = Date.now();
		timer = setTimeout(check, resolveIntervalMs()).unref();
	}
	return {
		reset() {
			const now = Date.now();
			if (timer && now - lastResetAt < throttleMs) return;
			lastResetAt = now;
			if (timer) clearTimeout(timer);
			bytesReadAtArm = opts.getBytesRead();
			snapshotTransport?.();
			transportEvidencePending = false;
			timer = setTimeout(check, resolveIntervalMs()).unref();
		},
		stop() {
			if (timer) {
				clearTimeout(timer);
				timer = undefined;
			}
		},
	};
}

/**
 * Wall-clock pacer for the bulk-copy send loop. The copy normally flushes to the socket on a
 * record-count checkpoint, but reading a large cold table dominates copy cost, so a single
 * count-batch can exceed the receive watchdog window with no bytes on the wire — and the LOCAL_ONLY
 * skip path bypasses normal record sending and its budgeted yield. Either starves the watchdog into killing
 * the connection mid-copy. This bounds the wall-clock gap between flushes/yields: `due(now)` reports
 * whether at least `intervalMs` has elapsed since the last one, and callers `mark(now)` after each
 * flush or yield (whether triggered by this pacer or the count checkpoint) so the window restarts.
 * Clock is injected via `now` arguments so the cadence is unit-testable.
 */
export function createCopyFlushPacer(
	intervalMs: number,
	initialNow: number
): { due: (now: number) => boolean; mark: (now: number) => void } {
	let lastFlushAt = initialNow;
	return {
		due: (now: number) => now - lastFlushAt >= intervalMs,
		mark: (now: number) => {
			lastFlushAt = now;
		},
	};
}

/**
 * Liveness watchdog for the BACK-PRESSURE-PAUSED state, the companion to `createReceiveWatchdog`.
 *
 * While the receive socket is paused (`pauseReasons > 0`) the byte-silence watchdog is stopped:
 * `ws.pause()` freezes `bytesRead`, so it can no longer distinguish a healthy back-pressure pause
 * (the receiver intentionally not reading while it drains its own queue) from a peer that died
 * mid-pause. The active sendPing is exempt for the same reason. That left a paused leg with NO
 * recovery driver, so a base copy stalled at ~100% back-pressure whose peer restarted could wedge
 * `connected:false` forever — the receive-watchdog `forceReconnect` path (harper-pro#420/#424) was
 * removed for exactly the stall it exists to catch. See harper-pro#466 / PR #467.
 *
 * This watchdog runs ONLY while paused (armed by `reset()` on pause, `stop()`ed on resume) and keys
 * off a monotonic local consumer-progress counter instead of socket `bytesRead`. That counter
 * advances on signals that survive `ws.pause()` — the apply loop committing already-queued records,
 * and in-flight blob streams draining to disk — so a pause that is legitimately making progress
 * re-arms every window and never fires. Only a pause with ZERO consumer progress for the full
 * `thresholdMs` (the consumer can never drain it, so it will never self-clear) trips `onStall`.
 *
 * Implemented on top of `createReceiveWatchdog` so the throttled stall-timer is defined and unit
 * tested in one place; this wrapper only swaps the activity source (`bytesRead` → progress counter)
 * and the threshold. Like its byte-silence sibling it self-re-arms when progress is observed, so the
 * caller need not `reset()` on every tick — it only arms on pause and stops on resume. Detection
 * latency is therefore between `thresholdMs` and `2 × thresholdMs` (progress can arrive just after an
 * arm), which is fine for an otherwise-permanent wedge and keeps the hot commit path untouched.
 *
 * Exported so the pause-stall behavior can be exercised in isolation by
 * `unitTests/replication/pauseStallWatchdog.test.mjs`.
 */
export function createPauseStallWatchdog(opts: {
	thresholdMs: number;
	getProgress: () => number;
	onStall: () => void;
}): { reset: () => void; stop: () => void } {
	return createReceiveWatchdog({
		intervalMs: opts.thresholdMs,
		getBytesRead: opts.getProgress,
		onSilence: opts.onStall,
	});
}

/**
 * Reject with `timeoutError` if `work` has not settled within `timeoutMs`, leaving the original promise to
 * settle (or not) on its own. For awaits whose caller has a defined failure path but no defined behavior
 * for "never returns". The error is supplied rather than built here so the caller can distinguish its own
 * timeout from a genuine failure of `work` by identity.
 */
export function rejectIfUnsettled<T>(work: Promise<T>, timeoutMs: number, timeoutError: Error): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	return Promise.race([
		work,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(timeoutError), timeoutMs);
			timer.unref?.();
		}),
	]).finally(() => clearTimeout(timer));
}

/**
 * Liveness watchdog for the base-copy FINALIZATION window — COPY_COMPLETE until the copy actually
 * finishes (commits drained, blobs durable, copy cursor flushed, copy mode exited). Until that completes
 * the received-version watermark stays suppressed, so the node can never reach Available.
 *
 * Every other guard is off for precisely this window, which is why it needs its own:
 *   - `copyProgressWatchdog` is `stop()`ed at COPY_COMPLETE and returns early on `copyCompleteReceived`
 *     (there are no more copy frames to count — #453).
 *   - `receiveWatchdog` is widened to COPY_TIMEOUT while `inCopyMode` (#460) and the sender has nothing
 *     left to send, so byte silence here is expected rather than evidence of a stall.
 *   - `subscriptionSetupWatchdog` is paused for the duration of the copy.
 *
 * Keyed on finalization progress rather than wall clock, so a large-but-progressing drain re-arms every
 * window; only ZERO progress for the full threshold fires. Built on `createReceiveWatchdog` for the
 * shared throttled timer, so it self-re-arms on progress and detects between 1x and 2x `thresholdMs`.
 *
 * Reach: this covers stalls that leave the event loop alive. It cannot recover one wedged inside a
 * blocking native call (rocksdb-js#755's WriteBufferManager stall parked the worker in a futex, where no
 * JS timer can fire) — that belongs to the binding, and was fixed in rocksdb-js 2.7.1.
 *
 * Exported for `unitTests/replication/copyFinalizeWatchdog.test.mjs`.
 */
export function createCopyFinalizeWatchdog(opts: {
	thresholdMs: number | (() => number);
	getProgress: () => number;
	onStall: () => void;
}): { reset: () => void; stop: () => void } {
	return createReceiveWatchdog({
		intervalMs: opts.thresholdMs,
		getBytesRead: opts.getProgress,
		onSilence: opts.onStall,
	});
}
/**
 * Wait for a TLS selector's certificate state, each caller for at most `timeoutMs`. A selector stays pending
 * while its thread has no usable certificate, so per-caller races on its `.ready` would each stay attached to
 * it; this attaches one reaction per `.ready` promise however many callers time out on it. Returns undefined
 * once the state is known.
 */
export function createBoundedTLSWait(
	getSelector: () => { initialize(target: object): Promise<unknown> },
	target: object,
	timeoutMs: number
): (description: string) => Promise<void> | undefined {
	let ready: Promise<unknown> | undefined;
	let watched: Promise<unknown> | undefined;
	const waiters = new Set<(error?: Error) => void>();
	const wake = (error?: Error) => {
		for (const settle of waiters) settle(error);
	};
	return (description) => {
		const current = getSelector().initialize(target);
		if (current === ready) return;
		if (current !== watched) {
			watched = current;
			current.then(
				() => {
					ready = current;
					wake();
				},
				(error) => {
					watched = undefined;
					wake(error);
				}
			);
		}
		return new Promise((resolve, reject) => {
			const settle = (error?: Error) => {
				clearTimeout(timer);
				waiters.delete(settle);
				if (error) reject(error);
				else resolve();
			};
			const timer = setTimeout(
				() => settle(new Error(`Certificates are not available yet for ${description}`)),
				timeoutMs
			);
			timer.unref?.();
			waiters.add(settle);
		});
	};
}

let replicationTLSSelector: ReturnType<typeof createTLSSelector>;
const replicationTLS: { secureContexts: Map<string, tls.SecureContext> | null } = { secureContexts: null };
const waitForReplicationTLS = createBoundedTLSWait(
	() => (replicationTLSSelector ??= createTLSSelector('replication')),
	replicationTLS,
	PING_TIMEOUT
);
/**
 * Handles reconnection, and requesting catch-up
 */

type NodeSubscription = {
	name: string;
	replicateByDefault: boolean;
	tables: string[];
	startTime: number;
	endTime: number;
	excluded?: string[];
};

let replicationSecureContext: tls.SecureContext & { caCount?: number; derivedFromContext?: tls.SecureContext };

/**
 * Build the trusted-CA list for a replication TLS connection: the replication CA set (every hdb_nodes row's
 * ca, plus the public root CAs unless replication.enableRootCAs is false, kept current on each dialing thread
 * by monitorNodeCAs) combined with the secure context's own CAs, plus `nodeCA`, the target peer's own CA, for
 * an operation dial (sendOperationToNode).
 */
export function mergeReplicationCAs(availableCAs?: Iterable<string>, nodeCA?: string): string[] {
	const cas = [...replicationCertificateAuthorities, ...(availableCAs ?? [])];
	if (nodeCA) cas.push(nodeCA);
	return cas;
}

export async function createWebSocket(
	url: string,
	options: {
		authorization?: string;
		// a session on the target, which authenticates through the same HTTP fallback as `authorization`
		cookie?: string;
		rejectUnauthorized?: boolean;
		serverName?: string;
		nodeCA?: string;
		// override what ws and node:tls derive from `url`; servername '' sends no SNI
		servername?: string;
		checkHost?: string;
		handshakeTimeout?: number;
	}
): Promise<ReplicationWebSocket> {
	const { authorization, cookie, rejectUnauthorized, nodeCA } = options || {};

	const node_name = getThisNodeName();
	let secureContext;
	if (url == null) {
		throw new TypeError(`Invalid URL: Expected a string URL for node "${node_name}" but received ${url}`);
	}
	if (url.includes('wss://')) {
		const waiting = waitForReplicationTLS(`a replication connection to ${url}`);
		if (waiting) await waiting;
		const secureContexts = replicationTLS.secureContexts;
		secureContext = secureContexts.get(node_name);
		if (secureContext) {
			logger.debug?.(
				'Creating web socket for URL',
				url,
				'with certificate named:',
				secureContext.name,
				'is_self_signed',
				secureContext.is_self_signed
			);
		}
		if (!secureContext && rejectUnauthorized !== false) {
			throw new Error(
				'Unable to find a valid certificate to use for replication to connect to ' +
					url +
					' available:' +
					Array.from(secureContexts.keys())
			);
		}
	}
	const headers: Record<string, string> = {};
	if (authorization) {
		headers.Authorization = authorization;
	}
	if (cookie) {
		headers.Cookie = cookie;
	}
	const wsOptions: Record<string, any> = {
		headers,
		localAddress: node_name?.startsWith('127.0') ? node_name : undefined, // this is to make sure we use the correct network interface when doing our local loopback testing
		servername: options?.servername ?? (isIP(options?.serverName) ? undefined : options?.serverName), // use the node name for the SNI negotiation (as long as it is not an IP)
		noDelay: true, // we want to send the data immediately
		// we set this very high (2x times the v22 default) because it performs better
		highWaterMark: 128 * 1024,
		// Match the server's accept cap (replicator.ts) so the configurable send guard (replication_maxPayload)
		// is the binding limit on client-initiated legs too. Otherwise ws defaults to 100 MiB here, just under
		// the 100 MB send default, and raising replication_maxPayload to clear a wedge would hit a silent 1009.
		maxPayload: 10 * 1024 * 1024 * 1024,
		rejectUnauthorized: rejectUnauthorized !== false,
		secureContext: undefined,
		handshakeTimeout: options?.handshakeTimeout ?? PING_TIMEOUT,
	};
	const checkHost = options?.checkHost;
	// only when set: node:tls spreads these options over its defaults, so an undefined value would replace the default check
	if (checkHost !== undefined)
		wsOptions.checkServerIdentity = (_host, cert) => tls.checkServerIdentity(checkHost, cert);
	if (secureContext) {
		if (nodeCA) {
			// the CA is per-target, so the shared replicationSecureContext cannot carry it
			wsOptions.secureContext = tls.createSecureContext({
				...secureContext.options,
				ca: mergeReplicationCAs(secureContext.options.availableCAs?.values(), nodeCA),
			});
		} else {
			// check to see if our cached secure context is still valid
			if (
				replicationSecureContext?.caCount !== replicationCertificateAuthorities.size ||
				replicationSecureContext?.derivedFromContext !== secureContext
			) {
				// create a secure context and cache by the number of replication CAs (if that changes, we need to create a new secure context)
				replicationSecureContext = tls.createSecureContext({
					...secureContext.options,
					ca: mergeReplicationCAs(secureContext.options.availableCAs?.values()), // add CA if secure context had one
				});
				replicationSecureContext.caCount = replicationCertificateAuthorities.size;
				replicationSecureContext.derivedFromContext = secureContext;
			}
			wsOptions.secureContext = replicationSecureContext;
		}
	}
	return new WebSocket(url, 'harperdb-replication-v1', wsOptions) as ReplicationWebSocket;
}

const INITIAL_RETRY_TIME = 500;
const MAX_RETRY_TIME = 30_000;
const AUTH_REJECTION_PERSISTENCE_MS = 30_000;
const AUTH_RETRY_INITIAL_MS = 30_000;
export const AUTH_RETRY_MAX_MS = 600_000;
// Added to twice the next delay: the entry outlives one missed attempt, not a dialer that stopped.
const AUTH_STATUS_GRACE_MS = 60_000;
// 1008 alone cannot classify: it also carries internal faults and the dialer's own empty-subscription close.
const POLICY_CLOSE_REASONS = [
	/^Unauthorized\b/,
	/^Node name mismatch/,
	/^no hdb_nodes entry for /,
	/^Access to database .* is not permitted/,
	/^certificate not accepted/,
];
const TLS_TRUST_ERROR_CODES = new Set([
	'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
	'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
	'UNABLE_TO_GET_ISSUER_CERT',
	'SELF_SIGNED_CERT_IN_CHAIN',
	'DEPTH_ZERO_SELF_SIGNED_CERT',
	'CERT_HAS_EXPIRED',
	'CERT_NOT_YET_VALID',
	'ERR_TLS_CERT_ALTNAME_INVALID',
]);
export function isAuthRejection(
	closeCode: number | undefined,
	reason: string | undefined,
	socketErrorCode?: string
): boolean {
	if (socketErrorCode !== undefined && TLS_TRUST_ERROR_CODES.has(socketErrorCode)) return true;
	return (
		closeCode === 1008 && typeof reason === 'string' && POLICY_CLOSE_REASONS.some((pattern) => pattern.test(reason))
	);
}
// The upgrade's authentication rejects with a 4xx when it refuses the peer's credentials; anything else is a fault
// on this side, which must close with 1011 so the dialer keeps its transient schedule instead of pacing a refusal.
export function authorizationFailureClose(error: unknown): [number, string] {
	const statusCode = (error as { statusCode?: unknown } | null | undefined)?.statusCode;
	return typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500
		? [1008, 'Unauthorized']
		: [1011, 'Authorization failed'];
}
function describeTlsTrustError(url: string, error: NodeJS.ErrnoException): string {
	if (error.code === 'SELF_SIGNED_CERT_IN_CHAIN')
		return `this server does not have a certificate authority for the certificate provided by ${url} (${error.code})`;
	if (error.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE')
		return `the certificate provided by ${url} is not trusted; this node needs to be added to the cluster, or a certificate authority needs to be added (${error.code})`;
	return `the certificate provided by ${url} was refused: ${error.message} (${error.code})`;
}
type AuthRejection = {
	key: string;
	code: number;
	reason: string;
	count: number;
	since: number;
	reported: boolean;
	clearedAt?: number;
};
const COPY_STALL_ATTEMPTS = 5;
const COPY_FLUSH_RETRY_INITIAL_MS = 250;
const COPY_FLUSH_RETRY_MAX_MS = 30_000;
/**
 * This represents a persistent connection to a node for replication, which handles
 * sockets that may be disconnected and reconnected
 */
export class NodeReplicationConnection extends EventEmitter implements PrivatePathWaiter {
	socket: ReplicationWebSocket;
	startTime: number;
	retryBackoff?: Backoff;
	authBackoff?: Backoff;
	authRejection?: AuthRejection;
	pendingReconnect?: { cancel: () => void };
	acceptanceTimer?: ReturnType<typeof setTimeout>;
	// past the peer's own authorization re-probe budget, which starts after the subscription request
	acceptanceDelayMs = AUTH_REJECTION_PERSISTENCE_MS + SEND_AUTH_REPROBE_BUDGET_MS;
	closeRejected = false;
	clearedRejection?: AuthRejection;
	authBackoffEscalated = false;
	now = Date.now;
	creditedDurableSequence = 0;
	sendFailed = false;
	progressWhileSendFailed = false;

	random = Math.random;
	setReconnectTimer = setTimeout;
	retries = 0;
	isConnected = true; // we start out assuming we will be connected
	isFinished = false;
	// Set when this connection should never reconnect: user-driven unsubscribe(), or the
	// empty-subscription delayed close inside replicateOverWS. Distinct from `isFinished`,
	// which is the post-close terminal marker. Anything else (protocol errors, peer
	// DISCONNECT, etc.) leaves this false so the close handler schedules a retry.
	intentionallyUnsubscribed = false;
	// Set while a reconnect has already been scheduled (by forceReconnect or the close handler) so the
	// two paths never both arm a connect() for the same drop — see forceReconnect / harper-pro#420.
	reconnectScheduled = false;
	nodeSubscriptions?: NodeSubscription[];
	// Main-thread-computed multi-hop exclusion set for this database (subscriptionManager's
	// computeExclusionOrigins), carried on subscribe-to-node and refreshed by
	// update-exclusion-origins; the session reads it when building SUBSCRIPTION_REQUEST.
	exclusionOrigins?: string[];
	/** Whether the last subscription request on this route carried every table. */
	routeFullCoverage?: boolean;
	latency = 0;
	replicateTablesByDefault: boolean;
	session: any; // this is a promise that resolves to the session object, which is the object that handles the replication
	// The one live replicateOverWS instance bound to `this.socket`, kept as a direct handle (not just the
	// `session` promise, which resetSession() replaces on every reconnect) so any path that replaces the
	// socket can retire the instance it supersedes synchronously. Cleared by retireSession().
	liveSession?: any;
	sessionResolve: Function;
	sessionReject: Function;
	url: string;
	subscription: any;
	databaseName: string;
	nodeName?: string;
	authorization?: string;
	tentativeNode?: any;
	// The node actually dialed, independent of an origin subscribed through a failover peer.
	configuredNodeName?: string;
	// The subscription half of this connection's key; differs from `url` only for a proxied failover subscription.
	subscriptionUrl?: string;
	// The main thread's assignment this connection serves, set from the subscribe-to-node that placed it. Its
	// reports carry it, with subscriptionUrl, so a retired owner's late report cannot speak for its replacement:
	// a primary is fenced by its entry's assignment, a proxied failover subscription by its own.
	assignment?: number;
	// Shared-memory connection-health buffer for this outbound (db, peer) link, stashed by replicateOverWS
	// once resolved so close()/forceReconnect() can record DOWN/error without re-resolving auditStore (W1).
	sharedStatus?: Float64Array;
	// Cross-reconnect escalation budget for held source-blob gaps (harper-pro#432), allocated by the first
	// budgeted hold. `blobGapGeneration` numbers this connection's replicateOverWS instances so a retired
	// socket's late blob settlements cannot charge or resolve the live one's budget.
	blobGapBudget?: BlobGapEscalationBudget;
	blobGapGeneration = 0;
	discardedResendReconnectAt?: number; // see reconnectForDiscardedResend
	copyStall = new CopyStallTracker(COPY_STALL_ATTEMPTS);
	quietSessionTimer?: ReturnType<typeof setTimeout>;
	// The current socket's frozen effective peer capabilities (harper-pro#440), replaced on every handshake.
	// `undefined` means NOT YET LEARNED on this socket — including every reconnect window — and never "the
	// peer does not support it": a peer that advertised nothing is the frozen defaults object. A future
	// consumer must treat the two apart. Observability only; the socket-local resolution enforces.
	peerCapabilities?: ResolvedPeerCapabilities;
	// The address the latest connect() chose; `url` stays the public URL every key and report uses.
	dial?: Dial;
	// this node dials from a private network, so a peer's advertisement can move this link at any time
	onPrivateNetwork = false;
	privateIdentifyTimeoutMs = PRIVATE_IDENTIFY_TIMEOUT_MS;
	// sessions of attempts abandoned for another path (a failed private dial, a promotion off the public
	// fallback, or a peer's changed address); reads waiting on one retry on the next session. Weak, so a
	// retired session is not kept alive by its mark.
	sessionsAbandonedForPath = new WeakSet<Promise<any>>();
	constructor(url: string, subscription: any, databaseName: string, nodeName?: string, authorization?: string) {
		super();
		this.url = url;
		this.subscription = subscription;
		this.databaseName = databaseName;
		this.authorization = authorization;
		this.configuredNodeName = nodeName ?? urlToNodeName(url);
		this.nodeName = this.configuredNodeName;
	}

	async connect() {
		if (this.intentionallyUnsubscribed) return;
		// The connection outlives the request that first needed it: its timers, socket callbacks and session
		// must not run as that request.
		if (contextStorage.getStore() !== undefined) return contextStorage.exit(() => this.connect());
		if (!this.session) this.resetSession();
		// a newer attempt takes over this.session and its resolvers through resetSession()
		const { session: attemptSession, sessionResolve, sessionReject } = this;
		// The handlers below compare this attempt's socket with this.socket: forceReconnect can install a newer
		// one before this socket's (possibly delayed) terminate() fires close. See harper-pro#420.
		let socket: ReplicationWebSocket;
		const dial = this.chooseDial();
		try {
			socket = await createWebSocket(dial.url, this.dialOptions(dial));
		} catch (error) {
			if (this.session !== attemptSession || this.intentionallyUnsubscribed) return;
			// A wss: public dial rejects the same way, so this says nothing about the private address; a ws: public
			// dial needs no certificate and is the way out.
			if (dial.path === PATH_PRIVATE && !this.url.includes('wss://'))
				this.privateDialFailed(dial, error.message, attemptSession);
			// createWebSocket can reject before any socket exists or any open/error/close listener is
			// attached — e.g. no valid replication certificate yet, or SNICallback.initialize() failing
			// while a freshly-restarted peer rebuilds its TLS secure contexts. This connect() is invoked
			// from setTimeout(() => this.connect()) in the close handler / forceReconnect with no .catch(),
			// so without rescheduling here the rejection escapes as an unhandled rejection and the only
			// pending retry vanishes: no socket, no timer, connected:false forever (harper-pro#466). Funnel
			// it into the same backoff retry path the close handler uses so the connection self-heals once
			// the peer's certs settle. scheduleReconnect re-arms reconnectScheduled, so the close-handler
			// early-return invariant still holds and there is always a pending retry.
			if (++this.retries % 20 === 1)
				logger.warn?.(
					`Failed to create web socket to ${this.url} (db: "${this.databaseName}"), retrying: ${error.message}`
				);
			// as for a socket that errors before 'open': Replicator.load skips the node rather than wait on a retry
			this.reportDisconnected(false, 0);
			this.scheduleReconnect(error);
			return;
		}
		if (this.session !== attemptSession || this.intentionallyUnsubscribed) {
			// terminating a socket that is still opening emits 'error' on the next tick
			socket.on('error', () => {});
			socket.terminate();
			return;
		}
		socket.dial = dial;
		socket.attemptSession = attemptSession;
		this.socket = socket;
		// The socket this connection owns has just been replaced, so the session bound to the previous one
		// is superseded by definition: retire it here rather than relying on that socket's 'close', which
		// for an open-but-idle/paused wedge may arrive late or never. Without this, the old instance's
		// keepalive (still refreshing shared liveness), sweep/back-pressure intervals, subscriptions,
		// pending requests, and watchdog timers survive — one leaked instance per reconnect cycle.
		// retireInstance is idempotent, so the real close doing this later is a no-op.
		this.retireSession('socket replaced by reconnect');
		// A forceReconnect-scheduled reconnect is now realized — stop suppressing the close handler's own
		// retry. Clearing this only after this.socket is reassigned (rather than in the scheduling timer)
		// keeps a late close from the superseded socket from arming a second connect() during the
		// createWebSocket await window. Only on the success path: a createWebSocket rejection takes the
		// catch above, which leaves reconnectScheduled true for its own pending retry. See harper-pro#420.
		this.reconnectScheduled = false;

		let session;
		logger.debug?.(`Connecting to ${this.url}, db: ${this.databaseName}, process ${process.pid}`);
		this.socket.on('open', () => {
			this.socket._socket.unref();
			// in normal startup, just use info, but adjust log level to warn if we were previously disconnected, because there was a warn message on the disconnect and we want to keep symmetry
			const connected = `Connected to ${this.url}${dial.path === PATH_PRIVATE ? ` at its private address ${dial.url}` : ''}, db: ${this.databaseName}`;
			if (this.authRejection?.reported)
				logger.debug?.(
					`${connected}; awaiting the peer's decision after ${this.authRejection.count} rejected attempt(s)`
				);
			else logger[this.isConnected ? 'info' : 'warn']?.(connected);
			if (this.authRejection && this.socket === socket) this.armAcceptance(socket);
			// Reset backoff on progress (onFrameSent / onDurableProgress), not here on open: a leg that reopens and
			// immediately fails to send (an oversized frame throws and closes it) must keep escalating toward the
			// 30 s cap instead of hot-looping at 500 ms and accumulating native TLS state (harper-pro#339).
			// if we have already connected, we need to send a reconnected event
			if (this.nodeSubscriptions && this.socket === socket) {
				connectedToNode({
					name: this.nodeName,
					database: this.databaseName,
					url: this.url,
					threadId,
					subscriptionUrl: this.subscriptionUrl,
					assignment: this.assignment,
					// This socket has learned nothing yet, so anything the main-thread entry still holds came
					// from the socket this one replaces. Only the connect edge sets it; a reconcile
					// up-correction replays the same path and must not blank a live socket's capabilities.
					newSocket: true,
				});
			}
			this.isConnected = true;
			this.armQuietSession(socket);
			try {
				session = replicateOverWS(
					this.socket,
					{
						database: this.databaseName,
						subscription: this.subscription,
						url: this.url,
						connection: this,
						isSubscriptionConnection: this.nodeSubscriptions !== undefined,
					},
					{ replicates: true } // pre-authorized, but should only make publish: true if we are allowing reverse subscriptions
				);
				// Only the instance on the current socket is live. If this open raced a replacement, the
				// instance is born superseded: retire it immediately rather than leave it running, and do
				// not resolve — the replacement already rejected this attempt's session, and readers wait on
				// the replacement's.
				if (this.socket !== socket) {
					session.retire?.('superseded before open');
					return;
				}
				this.liveSession = session;
				sessionResolve(session);
			} catch (error) {
				// replicateOverWS does a fair amount of synchronous setup (setDatabase, audit
				// store wiring, ping bookkeeping) and any of it can throw — most worryingly,
				// audit decoder corruption surfaced via setDatabase or the immediate getRange.
				// Without this guard the throw escapes the WS 'open' listener as an
				// uncaughtException, the socket stays open, sessionResolve is never called, no
				// 'close' fires, and the retry timer in the close handler never gets scheduled —
				// leaving the (peer, db) pair stuck with `connected: false` on main but no further
				// activity until a process restart. Terminating the socket forces the close
				// handler to run, which now retries.
				logger.error?.(
					`Error setting up replication session to ${this.url} (db: "${this.databaseName}"), terminating to retry`,
					error
				);
				sessionReject(error);
				this.socket.terminate();
			}
		});
		let socketError: string | undefined;
		let socketErrorCode: string | undefined;
		this.socket.on('error', (error: NodeJS.ErrnoException & { isHandled?: boolean }) => {
			socketError = error.message;
			const privateFailure = dial.path === PATH_PRIVATE && !socket.peerIdentified;
			if (privateFailure) this.abandonForPath(attemptSession);
			sessionReject(error);
			// reported once per outage, by the close; a private-path failure says nothing about the peer's policy
			if (privateFailure) return;
			socketErrorCode = error.code;
			if (TLS_TRUST_ERROR_CODES.has(error.code)) {
				socketError = describeTlsTrustError(this.url, error);
				error.isHandled = true;
			} else if (error.code !== 'ECONNREFUSED') {
				logger.error?.(`Error in connection to ${this.url} due to ${error.message}`);
			}
		});
		if (dial.path === PATH_PRIVATE) {
			// an open socket that answers pings but never identifies would otherwise hold this link off public
			const identifyDeadline = setTimeout(() => {
				if (socket.peerIdentified) return;
				this.noteUnidentifiedSocketEnded(
					socket,
					`the peer did not identify itself within ${this.privateIdentifyTimeoutMs} ms`
				);
				// as the watchdogs do: an open socket may never emit the close the reconnect would wait on
				if (this.socket === socket) this.forceReconnect();
				socket.terminate();
			}, this.privateIdentifyTimeoutMs).unref();
			socket.once('close', () => clearTimeout(identifyDeadline));
		}
		this.socket.on('close', (code, reasonBuffer) => {
			// Ignore a late close from a socket we have already replaced — forceReconnect may have scheduled
			// a fresh connect() that swapped in a new this.socket before this superseded socket's terminate()
			// finally propagated its close. Acting on it would wrongly tear down the live connection (mark it
			// disconnected, drop its subscription listener, reset its session). See harper-pro#420.
			if (this.socket !== socket) return;
			this.noteUnidentifiedSocketEnded(socket, socketError ?? (reasonBuffer?.toString() || `code ${code}`));
			// This socket's own close listener (retireInstance) has already torn the instance down.
			if (this.liveSession === session) this.liveSession = undefined;
			// Only treat the close as terminal when something explicitly marked it as a deliberate
			// teardown (user unsubscribe or the empty-subscription delayed close). Protocol-level
			// closes — peer DISCONNECT, unauthorized after open, node-name-mismatch, invalid
			// sequence id, etc. — used to also set `isFinished` via replicateOverWS's close()
			// helper, which left the connection silently dead and required hdb_nodes churn to
			// recover. Those now fall through to the retry path below.
			const intentional = this.intentionallyUnsubscribed;
			const reason = redactUrlCredentials(reasonBuffer?.toString() || socketError || '');
			const authRejected = !intentional && isAuthRejection(code, reason, socketErrorCode);
			if (!intentional) this.retries++;
			if (authRejected) this.noteAuthRejection(code ?? 0, reason);
			const rejectionWait = this.persistentRejection(authRejected) !== undefined;
			this.closeRejected = authRejected;
			this.reportDisconnected(intentional, code ?? 0, reason, rejectionWait);
			this.removeAllListeners('subscriptions-updated');
			this.removeAllListeners('exclusion-origins-updated');

			if (intentional) {
				this.isFinished = true;
				session?.end();
				this.emit('finished');
				return;
			}
			if (!authRejected && this.retries % 20 === 1) {
				logger.warn?.(
					`${session ? 'Disconnected from' : 'Failed to connect to'} ${this.url} (db: "${this.databaseName}"), due to ${
						reason ? '"' + reason + '" ' : ''
					}(code: ${code})`
				);
			}
			session = null;
			// forceReconnect (receive-watchdog path) may have already scheduled the reconnect before
			// this close fired — don't arm a second connect() for the same drop.
			if (this.reconnectScheduled) return;
			this.scheduleReconnect();
		});
	}
	// Arm exactly one backoff retry of connect() and mark reconnectScheduled so the close handler's
	// early-return and forceReconnect's guard don't double-arm a second connect() for the same drop.
	// connect()'s success path clears reconnectScheduled once the new socket is installed; a
	// createWebSocket rejection routes back through here, keeping the flag true with a fresh pending
	// retry. Shared by the close handler, forceReconnect, and the connect()-reject path (harper-pro#466).
	scheduleReconnect(reason?: Error) {
		this.reconnectScheduled = true;
		this.resetSession(reason);
		// The 500 ms floor preserves the TLS-state safety bound from #339; jitter decorrelates fleet redials.
		this.retryBackoff ??= createBackoff({
			initialMs: INITIAL_RETRY_TIME,
			maxMs: MAX_RETRY_TIME,
			minMs: INITIAL_RETRY_TIME,
			random: this.random,
		});
		const rejection = this.persistentRejection(this.closeRejected);
		this.closeRejected = false;
		const delay = rejection ? this.nextAuthRetryDelay() : this.retryBackoff.nextDelay();
		if (delay === undefined) return;
		const { holdMs, transition } = this.copyStall.noteClosed();
		const wait = Math.max(delay, holdMs);
		this.armReconnect(wait, holdMs, rejection ? delay : 0);
		if (rejection) this.reportAuthRejection(rejection, wait);
		this.reportStuckCopy(transition);
	}
	// A close that is not itself a rejection continues an episode only once that episode is reported: an old,
	// unreported rejection must not turn a later outage into a slow, reported one.
	persistentRejection(closeRejected = false): AuthRejection | undefined {
		const rejection = this.authRejection;
		return rejection &&
			(closeRejected || rejection.reported) &&
			this.now() - rejection.since >= AUTH_REJECTION_PERSISTENCE_MS
			? rejection
			: undefined;
	}
	nextAuthRetryDelay() {
		this.authBackoff ??= createBackoff({
			initialMs: AUTH_RETRY_INITIAL_MS,
			maxMs: AUTH_RETRY_MAX_MS,
			minMs: AUTH_RETRY_INITIAL_MS,
			random: this.random,
		});
		return this.authBackoff.nextDelay();
	}
	// A copy hold that ends early must not let a rejected link redial before its own delay (floorMs) is up.
	armReconnect(delayMs: number, holdMs = 0, floorMs = 0) {
		this.pendingReconnect?.cancel();
		const armedAt = this.now();
		const reconnect = () => {
			this.pendingReconnect = undefined;
			stopWakeWatch?.();
			this.connect();
		};
		const timer = this.setReconnectTimer(reconnect, delayMs).unref();
		// A leg held while this node's owned copy runs has been waiting for it to finish, and may have minutes left.
		const stopWakeWatch = holdMs
			? onShardingRecoveryChange((database) => {
					if (database !== this.databaseName) return;
					clearTimeout(timer);
					const remaining = armedAt + floorMs - this.now();
					if (remaining > 0) this.armReconnect(remaining);
					else reconnect();
				})
			: undefined;
		this.pendingReconnect = {
			cancel: () => {
				clearTimeout(timer);
				stopWakeWatch?.();
				this.pendingReconnect = undefined;
			},
		};
	}
	// A rejection returning within the slow cap of an acceptance continues that episode: the peer's authorization
	// watch can refuse after its setup ack, and a fresh episode would restart the 30 s grace every time.
	revivedRejection(): AuthRejection | undefined {
		const cleared = this.clearedRejection;
		this.clearedRejection = undefined;
		return cleared?.clearedAt !== undefined && this.now() - cleared.clearedAt < AUTH_RETRY_MAX_MS ? cleared : undefined;
	}
	noteAuthRejection(code: number, reason: string) {
		const previous = this.authRejection ?? this.revivedRejection();
		if (!previous) this.resetAuthBackoff();
		this.authRejection = {
			key: previous?.key ?? this.authStatusKey(),
			code,
			reason,
			count: (previous?.count ?? 0) + 1,
			since: previous?.since ?? this.now(),
			reported: previous?.reported ?? false,
		};
	}
	peerLabel() {
		// the dialed peer: subscribeToNode sets nodeName to the origin a proxied failover link relays for
		return this.configuredNodeName ?? this.nodeName ?? redactUrlCredentials(this.url);
	}
	authStatusKey() {
		// a database name may contain '.' but never '/'; '@' would read as a thread label in the status collection
		return `replication.connection.${this.peerLabel().replaceAll('@', '_')}/${this.databaseName}`;
	}
	reportAuthRejection(rejection: AuthRejection, waitMs: number) {
		const { code, reason, count, since } = rejection;
		const message = `Replication to ${this.peerLabel()} (${redactUrlCredentials(this.url)}, db: "${this.databaseName}") rejected ${count} time${count === 1 ? '' : 's'} since ${new Date(since).toISOString()}: code ${code}${reason ? ` "${reason}"` : ''}; next attempt in ${Math.round(waitMs / 1000)}s`;
		// A retrieval connection is never unsubscribed, so an entry it raised could never resolve, and it would share
		// the subscription link's key.
		if (this.nodeSubscriptions === undefined) {
			logger.warn?.(message);
			return;
		}
		rejection.reported = true;
		const expires = Math.ceil((waitMs * 2 + AUTH_STATUS_GRACE_MS) / 1000);
		(logger.status?.({ problem: rejection.key, expires }) ?? harperLogger).error(message);
	}
	// A session that merely stayed open can still be refused, so only durable progress restarts the schedule.
	clearAuthRejection(how: 'accepted' | 'open' | 'unsubscribed') {
		const rejection = this.authRejection;
		if (!rejection) return;
		this.authRejection = undefined;
		// an unreported episode that real progress cleared was formation noise, not a refusal worth resuming
		this.clearedRejection = rejection.reported || how === 'open' ? { ...rejection, clearedAt: this.now() } : undefined;
		if (how === 'open') this.authBackoffEscalated = true;
		else this.resetAuthBackoff();
		if (!rejection.reported) return;
		const status = logger.status?.({ resolves: rejection.key });
		if (how === 'unsubscribed') return;
		(status ?? harperLogger).warn(
			`Replication to ${this.peerLabel()} (db: "${this.databaseName}") accepted again after ${rejection.count} rejected attempt${rejection.count === 1 ? '' : 's'}`
		);
	}
	resetAuthBackoff() {
		this.authBackoffEscalated = false;
		this.authBackoff?.reset();
	}
	armAcceptance(socket: ReplicationWebSocket) {
		clearTimeout(this.acceptanceTimer);
		this.acceptanceTimer = setTimeout(() => {
			if (this.socket !== socket || socket.readyState !== WebSocket.OPEN || !this.authRejection) return;
			// an empty subscription gives the peer nothing to accept
			if (this.nodeSubscriptions?.length !== 0) this.clearAuthRejection('open');
		}, this.acceptanceDelayMs);
		this.acceptanceTimer.unref?.();
	}
	reportStuckCopy(transition: StuckCopyTransition | undefined) {
		if (!transition) return;
		try {
			const message = `Replication of ${this.databaseName} from ${this.nodeName}: ${describeStuckCopy(transition)}`;
			if (transition.to === STUCK_COPY_HELD) logger.error?.(message);
			else if (transition.to) logger.warn?.(message);
			else logger.info?.(message);
		} catch {
			// a log sink failure must not stop the reconnect it reports on
		}
	}
	armQuietSession(socket: ReplicationWebSocket) {
		clearTimeout(this.quietSessionTimer);
		this.copyStall.noteOpened();
		if (!this.copyStall.state && !this.copyStall.attempts) return;
		this.quietSessionTimer = setTimeout(() => {
			if (this.socket !== socket || !this.isConnected) return;
			this.reportStuckCopy(this.copyStall.noteSessionQuiet());
		}, COPY_STALL_HOLD_MIN_MS);
		this.quietSessionTimer.unref?.();
	}
	resetRetryBackoff() {
		if (this.retries !== 0 || this.retryBackoff?.attempts) {
			this.retries = 0;
			this.retryBackoff?.reset();
		}
	}
	onFrameSent() {
		this.sendFailed = false;
		this.progressWhileSendFailed = false;
		this.resetRetryBackoff();
	}
	onSendFailed() {
		this.sendFailed = true;
	}
	// A loop stuck on an oversized frame never catches up, so this cannot clear the veto for it.
	onSenderCaughtUp() {
		if (!this.sendFailed) return;
		this.sendFailed = false;
		if (this.progressWhileSendFailed) this.resetRetryBackoff();
		this.progressWhileSendFailed = false;
	}
	// A subscriber's outbound leg sends no transaction frames, so this is its progress signal. A watermark this
	// connection already credited is a replay, not progress, and a leg whose own sends fail has not recovered.
	onDurableProgress(sequence: number) {
		if (!(sequence > this.creditedDurableSequence) || !isValidReplicationClock(sequence)) return;
		this.creditedDurableSequence = sequence;
		if (this.authRejection) this.clearAuthRejection('accepted');
		else if (this.authBackoffEscalated) {
			this.resetAuthBackoff();
			if (!this.clearedRejection?.reported) this.clearedRejection = undefined;
		}
		this.reportStuckCopy(this.copyStall.noteDurableProgress());
		if (this.sendFailed) this.progressWhileSendFailed = true;
		else this.resetRetryBackoff();
	}
	// Retire the live replicateOverWS instance: the single enforcement point for "at most one live session
	// per connection". Every path that supersedes a session (socket replaced in connect(), forceReconnect)
	// calls this; the socket's own 'close' does the same teardown through retireInstance, which is
	// idempotent, so whichever happens first wins and the other is a no-op.
	retireSession(reason: string) {
		const session = this.liveSession;
		this.liveSession = undefined;
		try {
			session?.retire?.(reason);
		} catch (error) {
			// Teardown must never abort the recovery it is part of: forceReconnect still has a reconnect to
			// schedule after this, and connect() a fresh socket to finish wiring up.
			logger.warn?.(
				`Error retiring superseded replication session to ${this.url} (db: "${this.databaseName}"): ${error.message}`
			);
		}
	}
	resetSession(reason?: Error) {
		// reads already waiting on the outgoing session would otherwise wait on a promise nothing settles
		this.sessionReject?.(
			reason ?? new Error(`Replication connection to ${this.url} (db: "${this.databaseName}") was reset`)
		);
		this.session = new Promise((resolve, reject) => {
			this.sessionResolve = resolve;
			this.sessionReject = reject;
		});
		this.session.catch(() => {}); // suppress any unhandled errors
	}
	subscribe(nodeSubscriptions, replicateTablesByDefault) {
		if (
			subscribeDeferralAllowedForTest &&
			deferSubscribeUntilSessionForTest(this, nodeSubscriptions, replicateTablesByDefault)
		)
			return;
		const restored = this.nodeSubscriptions?.length === 0 && nodeSubscriptions?.length > 0;
		this.nodeSubscriptions = nodeSubscriptions;
		this.replicateTablesByDefault = replicateTablesByDefault;
		this.emit('subscriptions-updated', nodeSubscriptions);
		// the peer judges the restored request afresh, so it gets the full acceptance window from now
		if (restored && this.authRejection && this.socket?.readyState === WebSocket.OPEN) this.armAcceptance(this.socket);
	}
	describeDisconnect(finished: boolean, closeCode?: number, closeReason?: string, rejectionWait = false) {
		const report: {
			name?: string;
			database: string;
			url: string;
			subscriptionUrl?: string;
			finished: boolean;
			closeCode?: number;
			closeReason?: string;
			rejected?: boolean;
			assignment?: number;
		} = {
			name: this.nodeName,
			database: this.databaseName,
			url: this.url,
			subscriptionUrl: this.subscriptionUrl,
			finished,
			assignment: this.assignment,
		};
		if (closeCode !== undefined) report.closeCode = closeCode;
		if (closeReason) report.closeReason = closeReason;
		if (rejectionWait) report.rejected = true;
		return report;
	}
	// Every isConnected true -> false transition goes through here: the main thread's failover and wedge
	// reconcile only learn of a down link from this report. The shared-memory DOWN stamp covers a disconnect
	// message that is never processed (W1 / harper-pro#431). 0 is a failure with no close code; forceReconnect
	// passes none because the socket it tears down has not closed.
	reportDisconnected(finished: boolean, closeCode?: number, closeReason?: string, rejectionWait = false) {
		// A link in a rejection wait reports every attempt, reopened or not: the main thread then holds its latest
		// reason and close time, which is what keeps the wedge reconcile off it.
		if (!this.isConnected && !rejectionWait) return;
		if (this.nodeSubscriptions)
			disconnectedFromNode(this.describeDisconnect(finished, closeCode, closeReason, rejectionWait));
		this.isConnected = false;
		if (this.sharedStatus && this.nodeSubscriptions !== undefined) {
			this.sharedStatus[CONNECTION_STATE_POSITION] = CONNECTION_STATE_DOWN;
			this.sharedStatus[CONNECTION_PATH_POSITION] = 0;
			if (closeCode !== undefined) {
				this.sharedStatus[LAST_ERROR_CODE_POSITION] = closeCode;
				this.sharedStatus[LAST_ERROR_TIME_POSITION] = Date.now();
			}
		}
	}
	unsubscribe() {
		this.intentionallyUnsubscribed = true;
		this.clearAuthRejection('unsubscribed');
		this.pendingReconnect?.cancel();
		clearTimeout(this.acceptanceTimer);
		privatePaths.forget(this.dial?.pathKey, this);
		// No later attempt will settle readers still waiting for a session. An open session is already settled,
		// and its close handler still needs isConnected to report the disconnect.
		if (!this.liveSession) {
			this.reportDisconnected(true, 1008, 'No longer subscribed');
			this.sessionReject?.(new Error(`Replication connection to ${this.url} was unsubscribed`));
		}
		this.socket?.close(1008, 'No longer subscribed');
	}
	// Drive recovery when the receive watchdog detects a silent connection. The normal recovery path is
	// the close handler's retry, but an open-but-idle socket (copy stalls, no transport close) may never
	// emit 'close' — and even when terminate() does fire one, the wedge reconciler skips a (peer, db)
	// whose node entry is still connected:true, and the cached connection is still "reusable" so a
	// re-subscribe hands back the same dead socket (replicator.isReusableConnection). So drive recovery
	// here, independent of the close event: notify the main thread the node is disconnected (flipping the
	// entry to connected:false for the reconciler backstop), tear the socket down, and schedule one fresh
	// connect. See harper-pro#420.
	forceReconnect() {
		if (this.intentionallyUnsubscribed || this.isFinished || this.reconnectScheduled) return;
		this.reportDisconnected(false);
		// Drop this connection's stale subscription listener before reconnecting. The close handler
		// normally does this (removeAllListeners), but its socket-identity guard early-returns for a
		// superseded socket, so an open-but-idle wedge — whose old socket never fires a timely close —
		// would otherwise leak one 'subscriptions-updated' listener per recovery cycle (eventually a
		// MaxListenersExceededWarning). The fresh connect re-registers its own. See harper-pro#420.
		this.removeAllListeners('subscriptions-updated');
		this.removeAllListeners('exclusion-origins-updated');
		const socket = this.socket;
		// Retire the superseded session now, not when the replacement socket arrives: this path recovers a
		// wedged-but-open socket, so its keepalive would keep refreshing shared liveness (masking an
		// unhealthy replacement) and its watchdogs stay armed for the whole backoff window. terminate()
		// below is best-effort and the 'close' it should trigger may never deliver, which is exactly why
		// this cannot be left to the close listener. retireInstance is idempotent.
		this.retireSession('superseded by forceReconnect');
		if (socket) this.noteUnidentifiedSocketEnded(socket, 'no response from the peer');
		// Sets reconnectScheduled and arms one backoff retry (matching the close-handler backoff so a
		// repeatedly-wedging peer backs off the same way, #339). connect() clears reconnectScheduled once
		// the new socket is installed, which keeps a late close from the old socket from double-scheduling.
		this.scheduleReconnect();
		// Best-effort teardown of the dead socket; recovery above does not depend on the close it fires.
		try {
			socket?.terminate();
		} catch {
			// already destroyed — the scheduled connect still runs
		}
	}

	getRecord(request) {
		const attempt = this.session;
		const read = attempt.then((session) => session.getRecord(request));
		if (!this.onPrivateNetwork) return read;
		// also covers a read sent on a socket that later ended for the path change
		return read.catch((error) => {
			if (!this.sessionsAbandonedForPath.has(attempt) || this.intentionallyUnsubscribed) throw error;
			// the abandoned socket's reconnect installs the next session
			return new Promise((resolve) => setImmediate(resolve)).then(() => {
				if (this.session === attempt || this.intentionallyUnsubscribed) throw error;
				return this.getRecord(request);
			});
		});
	}

	chooseDial(): Dial {
		const networks = localNetworks();
		this.onPrivateNetwork = networks.size > 0;
		let privateUrl: string | undefined;
		if (networks.size > 0 && this.configuredNodeName) {
			try {
				privateUrl = privateUrlOn(getHDBNodeTable().primaryStore.getSync(this.configuredNodeName), networks);
			} catch (error) {
				logger.debug?.(`Unable to read the hdb_nodes row of ${this.configuredNodeName}, dialing ${this.url}`, error);
			}
		}
		const pathKey =
			privateUrl && privatePathKey(privateUrl, publicTlsIdentity(this.url, this.configuredNodeName).checkHost);
		if (this.dial?.pathKey && this.dial.pathKey !== pathKey) privatePaths.forget(this.dial.pathKey, this);
		return (this.dial = privatePaths.choose(this.url, privateUrl, pathKey, this));
	}

	dialOptions(dial: Dial) {
		// A failover subscription sets nodeName to its origin until the handshake; both legs of a private-capable
		// link name the node dialed. A link without a private address dials exactly as before.
		const serverName = dial.path === PATH_PUBLIC ? this.nodeName : this.configuredNodeName;
		const options = { serverName, authorization: this.authorization };
		if (dial.path !== PATH_PRIVATE) return options;
		return {
			...options,
			...publicTlsIdentity(this.url, this.configuredNodeName),
			handshakeTimeout: PRIVATE_DIAL_TIMEOUT_MS,
		};
	}

	// A private socket counts as working only once the peer is identified: the server can still refuse this
	// node after the WebSocket opens.
	onPeerIdentified(socket: ReplicationWebSocket) {
		socket.peerIdentified = true;
		const { dial } = socket;
		if (dial?.path === PATH_PRIVATE && privatePaths.identified(dial.pathKey))
			logger.info?.(`Replicating with ${this.configuredNodeName} over its private address ${dial.url} again`);
	}

	noteUnidentifiedSocketEnded(socket: ReplicationWebSocket, reason: string) {
		const { dial } = socket;
		if (!dial?.pathKey || socket.peerIdentified || socket.privateFailureNoted) return;
		if (this.intentionallyUnsubscribed) return;
		// forceReconnect and the socket's later close both end it
		socket.privateFailureNoted = true;
		if (dial.path === PATH_PRIVATE) this.privateDialFailed(dial, reason, socket.attemptSession);
		// the public dial failed too, so the peer itself is down
		else if (dial.path === PATH_PUBLIC_FALLBACK) privatePaths.publicDialFailed(dial.pathKey);
	}

	privateDialFailed(dial: Dial, reason: string, attemptSession: Promise<any>) {
		this.abandonForPath(attemptSession);
		if (privatePaths.failed(dial.pathKey, dial.privateUrl, this))
			logger.warn?.(
				`The private address ${dial.url} of ${this.configuredNodeName} did not connect (${reason}); replicating over ${this.url} until it does`
			);
	}

	probePrivatePath(privateUrl: string): Promise<boolean> {
		return createWebSocket(privateUrl, this.dialOptions({ url: privateUrl, path: PATH_PRIVATE, privateUrl })).then(
			(socket) =>
				new Promise<boolean>((resolve) => {
					const settle = (reachable: boolean) => {
						socket.removeAllListeners();
						socket.on('error', () => {});
						socket.terminate();
						resolve(reachable);
					};
					if (this.intentionallyUnsubscribed) return settle(false);
					socket.once('open', () => settle(true));
					socket.once('error', () => settle(false));
					socket.once('close', () => settle(false));
				}),
			() => false
		);
	}

	// A connection whose private dial just failed still shows the private dial until its retry runs.
	isWaitingFor(pathKey: string): boolean {
		return !this.intentionallyUnsubscribed && !this.isFinished && this.dial?.pathKey === pathKey;
	}

	promoteToPrivatePath(pathKey: string): boolean {
		if (!this.isWaitingFor(pathKey) || this.dial.path !== PATH_PUBLIC_FALLBACK || this.reconnectScheduled) return false;
		this.redialForPathChange();
		return true;
	}

	abandonForPath(session: Promise<any> | undefined) {
		if (session) this.sessionsAbandonedForPath.add(session);
	}

	redialForPathChange() {
		if (this.reconnectScheduled) return;
		this.abandonForPath(this.session);
		// a private socket left for another address mid-handshake says nothing about that address
		if (this.socket) this.socket.privateFailureNoted = true;
		// a planned move is not a failure: a retrieval connection's backoff is otherwise only reset by
		// replication traffic it never carries, so each move would wait longer, up to MAX_RETRY_TIME
		this.resetRetryBackoff();
		this.forceReconnect();
	}
}

function configuredPeerIdentity(
	authorization: any,
	options: any,
	announced: string,
	configuredName?: string
): string | undefined {
	const subscription = options.connection?.nodeSubscriptions?.[0];
	const expected = authorization?.name ?? configuredName;
	if (!expected) return undefined;
	let discoveryHost: string;
	if (!authorization?.name && subscription?.name === expected && subscription.url) {
		const endpoint = new URL(subscription.url);
		if (expected === endpoint.hostname || expected === endpoint.host) discoveryHost = endpoint.hostname;
	}
	// A dialed address is a legacy discovery label, not a second canonical node record.
	// Only explicit configured records may bind that connection for residency metadata.
	const configured = [authorization, ...iterateRoutes(options), ...(server.nodes ?? [])];
	if (subscription && !discoveryHost) configured.push(subscription);
	if (expected === announced && configured.some((record) => record?.name === expected)) return expected;
	// URL.hostname brackets/compresses IPv6, while authenticated socket addresses are bare.
	// Normalize only host aliases; canonical node names remain exact identifiers.
	const hostAlias = (name: string): string => {
		if (isIP(name) !== 6) return name;
		try {
			return new URL(`https://[${name}]`).hostname;
		} catch {
			return name;
		}
	};
	const expectedHost = discoveryHost ?? hostAlias(expected);
	const announcedHost = hostAlias(announced);
	const aliases = (record: any): string[] => {
		if (!record?.name || !record.url) return [];
		try {
			return [new URL(record.url).hostname];
		} catch {
			return [];
		}
	};
	// Resolve the authenticated alias before looking at the claim. Otherwise two nodes on one
	// host could select either identity just by announcing it, even though the IP proves neither.
	const candidates = configured.filter(
		(record) => aliases(record).length && (record.name === expected || aliases(record).includes(expectedHost))
	);
	const names = new Set(candidates.map((record) => record.name));
	if (
		!names.size &&
		!configured.some((record) => record?.name === expected) &&
		!(server.nodes ?? []).some((node) => node.name === announced)
	)
		return undefined;
	if (names.size !== 1) throw new Error('Node name mismatch');
	const canonical = candidates[0].name;
	if (!candidates.some((record) => record.name === announced || aliases(record).includes(announcedHost)))
		throw new Error('Node name mismatch');
	if (announced !== canonical && (server.nodes ?? []).some((node) => node.name === announced))
		throw new Error('Node name belongs to another known node');
	return canonical;
}

const isErrorStatus = (status: unknown): status is number =>
	Number.isInteger(status) && (status as number) >= 400 && (status as number) <= 599;

const peerAnswerStatuses = new WeakMap<Error, number>();

/** A local failure can carry a `statusCode` too, so only a status decoded from a peer's answer is returned. */
export function peerAnswerStatus(error: unknown): number | undefined {
	return peerAnswerStatuses.get(error as Error);
}

// Earlier versions send and read the session's `requestId` inside the body, so it is taken off here, not moved.
function takeRequestId(frame: any): unknown {
	if (frame === null || typeof frame !== 'object') return undefined;
	const requestId = frame.requestId;
	delete frame.requestId;
	return requestId;
}

const encodeOperationResponse = (answer: unknown) => encode([OPERATION_RESPONSE, answer]);

function operationErrorAnswer(requestId: unknown, error: unknown) {
	const text = errorToString(error);
	// the requester reads an answer without error text as a success
	const answer: { requestId: unknown; error: string; statusCode?: number } = {
		requestId,
		error: typeof text === 'string' && text ? text : 'Error',
	};
	try {
		const statusCode = (error as { statusCode?: unknown })?.statusCode;
		if (isErrorStatus(statusCode)) answer.statusCode = statusCode;
	} catch {}
	return answer;
}

/**
 * The operations API reports `statusCode` as the HTTP status, so only an error status is taken from a peer. A peer
 * from before answers carried one names a refusal by its class alone, and 400 is that class's default.
 */
export function operationAnswerError(answer: { error: unknown; statusCode?: unknown }) {
	// text a peer did not send must not name an error class, which callers match on
	const text = typeof answer.error === 'string' ? answer.error : 'The peer answered with an error that is not text';
	const error: Error & { statusCode?: number } = new Error(text);
	if (isErrorStatus(answer.statusCode)) error.statusCode = answer.statusCode;
	else if (/^ClientError\b/.test(text)) error.statusCode = 400;
	if (error.statusCode !== undefined) peerAnswerStatuses.set(error, error.statusCode);
	return error;
}

function hasNodeOrReplicationGrant(authorization: any): boolean {
	return !!(authorization?.name || authorization?.replicates);
}

function hasReplicationPrincipal(authorization: any): boolean {
	return hasNodeOrReplicationGrant(authorization) || !!authorization?.role?.permission?.super_user;
}

/**
 * This handles both incoming and outgoing WS allowing either one to issue a subscription and get replication and/or handle subscription requests
 */
export function replicateOverWS(
	ws: ReplicationWebSocket,
	options: any,
	authorization: any,
	mode?: 'operation-replies'
) {
	const operationRepliesOnly = mode === 'operation-replies';
	const p = options.port || options.securePort;
	const connectionId =
		(process.pid % 1000) +
		'-' +
		threadId +
		(p ? 's:' + p : 'c:' + options.url?.slice(-4)) +
		' ' +
		Math.random().toString().slice(2, 3);
	const sessionOrdinal = ++nextConnectionSessionOrdinal;
	logger.debug?.(connectionId, 'Initializing replication connection', authorization);
	let databaseName = options.database;
	// Above every call made during setup: `setDatabase` and an already-open socket's first keepalive read them.
	let wsClosed = false;
	let unregisterHomesDigestAnnouncer: (() => void) | undefined;
	const dbSubscriptions = options.databaseSubscriptions || databaseSubscriptions;
	let auditStore: any;
	let replicationSharedStatus: Float64Array;
	// this is the subscription that the local table makes to this replicator, and incoming messages
	// are sent to this subscription queue:
	let subscribed = false;
	/**
	 * Set once this socket has sent a subscription request. Only its first request certifies a floor-only start: a later
	 * one, or an include update, replaces a subscription the sender may still be streaming, whose certificates come
	 * from a scan that never re-sent what the new start covers.
	 */
	let subscriptionRequestSent = false;
	// Re-derive rather than trusting the cached reference: the connection seeds every reconnect from the
	// subscription it was built with, which may since have been retired (expirePendingDatabaseSubscription).
	let tableSubscriptionToReplicator: DatabaseSubscription = options.subscription
		? subscriptionForConnection(options.subscription, databaseName, dbSubscriptions)
		: undefined;
	if (tableSubscriptionToReplicator?.then)
		(tableSubscriptionToReplicator as Promise<any>)
			.then((sub) => {
				if (!sub || wsClosed || connectionSuperseded() || !adoptSubscription(sub)) return;
				if (tableSubscriptionToReplicator.auditStore) auditStore = tableSubscriptionToReplicator.auditStore;
				bindReceivingNodeIds();
			})
			// This handler is detached — nothing awaits it — so a rejection here would surface as a
			// process-level unhandled rejection rather than a connection error (the DESIGN item-12 /
			// harper-pro#466 trap). The placeholder has no reject path today (only `.ready` resolves it), but
			// the receive path's bounded wait already recovers a subscription that never resolves, so log and
			// let that close-and-reconnect handle it instead of crashing the worker.
			.catch((error) => logger.warn?.(connectionId, 'Subscription to database failed to resolve', error));
	let tables = options.tables || (databaseName && getDatabases()[databaseName]);
	/**
	 * This database's audit + `__dbis__` stores. Goes through resolveDatabaseStores so they stay readable
	 * while the local subscription is still the unresolved placeholder (harper-pro#622). `tables` is
	 * captured above at construction and is undefined for a database that only came into existence
	 * afterwards, so re-read the database when it is unset.
	 */
	function getDatabaseStores() {
		return resolveDatabaseStores(
			tableSubscriptionToReplicator,
			tables || (databaseName ? getDatabases()?.[databaseName] : undefined)
		);
	}
	let remoteNodeName: string;
	let residencyIdentityBound = false;
	const configuredPeerName = options.connection?.tentativeNode
		? undefined
		: (options.connection?.configuredNodeName ??
			options.connection?.nodeName ??
			options.connection?.nodeSubscriptions?.[0]?.name);
	const awaitingResponse = new Map();
	// Timed-out record requests kept only to consume a late answer without an in-place write, oldest first.
	const drainOnlyRequests: number[] = [];
	let receivingDataFromNodeIds = [];
	let requestedNodeNames: string[] = [];
	/**
	 * A request sent before this database existed here resolved no ids, and without them core writes no `[seq, id]` row:
	 * no resume cursor and no certified floors for this connection.
	 */
	function bindReceivingNodeIds(): void {
		if (!auditStore || receivingDataFromNodeIds.length === requestedNodeNames.length) return;
		if (wsClosed || connectionSuperseded()) return;
		const ids: number[] = [];
		for (const name of requestedNodeNames) {
			auditStore.ensureLogExists?.(name);
			const nodeId = getIdOfRemoteNode(name, auditStore);
			if (nodeId !== undefined) ids.push(nodeId);
		}
		receivingDataFromNodeIds = ids;
	}
	/**
	 * The `[seq, id]` row core writes for this connection's sequence updates (`remoteNodeIds[0]`): the first subscribed
	 * node, which on a failover subscription is not the socket peer. Route state is read and marked there only.
	 */
	const routeRowId = (): number | undefined => receivingDataFromNodeIds[0];
	remoteNodeName = authorization?.name;
	if (remoteNodeName && options.connection) options.connection.nodeName = remoteNodeName;
	const blobGapGeneration: number = options.connection ? ++options.connection.blobGapGeneration : 0;
	options.connection?.blobGapBudget?.beginGeneration(blobGapGeneration);
	let lastSequenceIdReceived, lastSequenceIdCommitted;
	// Bulk-copy resume state (receiver side). While inCopyMode, each committed batch persists a cursor
	// (copyStartTime + last committed table/key) so an interrupted copy can resume instead of restarting.
	let inCopyMode = false;
	let projectionCopy = false;
	let projectionRequested = false;
	let copyCertification: { layout: string; scopes: ReturnType<typeof shardingRecoveryScopes> } | undefined;
	let copyCertificationPending = false;
	let copyCertificateRevoked = false;
	let failedOwnedBlobSaves = 0;
	let copyModeStartTime = 0;
	let copyModeOrderVersion; // copy-order version the leader announced in COPY_START; persisted in the cursor (#421)
	let copyFromNodeId; // local id of the node we are copying from — the key for the persisted cursor
	let copyCompleteReceived = false;
	// User-DB tables that received at least one audit-less copy-apply snapshot row in the current copy
	// pass (harper-pro#495). Only these need a reload marker: an empty (or fully-audited) table delivered
	// nothing invisible to its live subscribers, so emitting a marker for it would be wasted work. Reset
	// on every COPY_START; the sender's table gate (`tableToTableEntry`) skips non-replicated tables, so
	// this set is inherently replicated-only. (System-DB reload tables are a fixed list and don't consult this.)
	const copiedTablesThisPass = new Set<string>();
	// Durable-eligible copy resume cursor awaiting persist (#426). The copy cursor
	// (`{currentTable, afterKey, ...}` = "fully copied through this key") is KEY-based and, exactly like
	// the sequence watermark, must only be PERSISTED once the copied key's blob — and every earlier
	// blob — is durable. We must NOT await blobs in onCommit to achieve that (the same `ws.pause()` ×
	// in-flight-blob circular wait that deadlocked the non-copy path deadlocks copy mode too). onCommit
	// stages each committed frame's cursor into `copyWatermark`, which orders it against in-flight and
	// gapped blobs by walk position; the durable-advance points (onCommit and the blob save `.finally`)
	// pull the highest eligible cursor here and persist via flushDurableCopyCursor(). A transient blob
	// fault clamps persistence only from its own frame onward (harper-pro#699), so everything walked
	// before the first fault still banks and the healing reconnect resumes there instead of from scratch.
	let pendingCopyCursor: {
		copyStartTime: number;
		currentTable: any;
		afterKey: any;
		copyOrder: any;
		widened?: boolean;
		fullCoverage?: boolean;
	} | null = null;
	const copyWatermark = new CopyCursorWatermark();
	// Durability gate for copy-apply rows (harper-pro#480): bulk-copy frames are applied WAL-off with NO
	// transaction-log entry, so the resume cursor must only advance behind an explicit RocksDB flush
	// (memtable -> SST). flushDurableCopyCursor() flushes the copied DB on a size/time cadence (or immediately
	// when finishing) and persists the cursor staged at flush time; a crash before a flush re-copies
	// idempotently from the last durable cursor. Flushing per batch would be too frequent (write amplification,
	// tiny SSTs), so we batch by COPY_CURSOR_FLUSH_BYTES / _INTERVAL_MS.
	let copyBytesSinceFlush = 0;
	let copyFlushInFlight = false;
	let lastCopyFlushTime = 0;
	// Backoff for a failing copy-cursor flush (e.g. disk-full / I/O error). Without it, the .catch re-stages
	// the cursor and the .finally re-invokes maybeFinishCopy → flushDurableCopyCursor immediately, busy-looping
	// at ~100% CPU and flooding logs on a persistent failure. Escalating backoff + a scheduled retry paces it:
	// transient errors self-heal, a persistent one idles until the operator (or a higher-level watchdog) acts.
	let copyFlushBackoffUntil = 0;
	let copyFlushBackoff: Backoff | undefined;
	let copyFlushRetryTimer;
	const COPY_CURSOR_FLUSH_BYTES = env.get('replication_copyCursorFlushBytes') ?? 64 * 1024 * 1024;
	const COPY_CURSOR_FLUSH_INTERVAL_MS = Math.max(env.get('replication_copyCursorFlushIntervalMs') ?? 5000, 1);
	// copyApply (and its WAL-off durability gate) engages for every RocksDB copy, the system DB included. The
	// system DB's tables drive event-based machinery off the audit `aftercommit` stream — hdb_nodes feeds
	// subscribeToNodeUpdates (peer discovery / connection setup) and hdb_certificate feeds CA install — which
	// copyApply's audit-less snapshot writes would otherwise suppress. A per-table "reload" marker emitted once
	// the copy is durable (emitCopyReloadMarkers) re-drives those subscribers, so a freshly-copied node still
	// forms its cluster while copyApply also covers hdb_analytics — retiring the system-DB exclusion and the
	// #480 system-analytics spin's interim retention-horizon guard. LMDB stays excluded (copy rows stay
	// audited/durable via the transaction log). (harper-pro#489)
	const copyApplyActive = () => STORAGE_IS_ROCKSDB;
	// Emit a whole-table reload marker for each table whose live subscribers saw no per-row events once a
	// copyApply base copy is durable (the snapshotted rows carry no audit entries), so those subscribers
	// re-read the table. For the system DB this re-drives cluster machinery off the cluster-machinery
	// tables (hdb_nodes peer discovery / hdb_certificate CA install); other system tables (e.g.
	// hdb_analytics) have no live re-read consumer, so it stays the fixed SYSTEM_RELOAD_TABLES list there.
	// For a user DB a table's copyApply snapshot is invisible to live subscribers, so a marker is emitted
	// for every table that actually received an audit-less copy-apply row in this pass (tracked in
	// `copiedTablesThisPass`); Table.subscribe re-delivers the current scope on 'reload', so every live
	// subscriber (MQTT/SSE/WS all funnel through subscribe()) recovers the snapshotted rows (harper-pro#495).
	// A user table that got zero copied rows this pass — empty, non-replicated, or fully audited — has
	// nothing invisible to recover and is skipped (cb1kenobi review, PR #507). A no-op for
	// audited (LMDB / non-copyApply) copies, which already delivered per-row events. Fire-and-forget: each
	// marker is its own tiny transaction that retries on failure, and it must never block or fail copy
	// finalization. (harper-pro#489)
	function emitCopyReloadMarkers() {
		if (!copyApplyActive()) return;
		const isSystem = databaseName === 'system';
		const tableNames = isSystem ? SYSTEM_RELOAD_TABLES : Object.keys(tables ?? {});
		for (const tableName of tableNames) {
			const table = (tables as any)?.[tableName];
			if (!shouldEmitCopyReloadMarker(isSystem, tableName, table, copiedTablesThisPass)) continue;
			writeReloadMarkerWithRetry(() => (tables as any)?.[tableName], `${databaseName}.${tableName} (${connectionId})`);
		}
	}
	// `wsClosed` alone is not ownership: forceReconnect() schedules the replacement without waiting for this
	// socket's close event, so a late callback from a superseded connection can still see wsClosed === false
	// and clear the cursor the replacement copy is relying on.
	const supersededOrClosed = () => wsClosed || (options.connection != null && options.connection.socket !== ws);
	// Progress toward FINALIZING, deliberately not `consumerProgress`: that counter advances on every commit,
	// so live traffic from a busy leader would re-arm the watchdog forever while the copy stayed stuck. Only
	// a finalization gate actually closing counts — the commit queue reaching empty, a blob finishing, a
	// cursor flush succeeding. Commits that merely churn a non-empty queue are not progress toward a copy
	// that can only finish at zero. Off entirely outside the window it guards, so the default apply path
	// pays nothing for it.
	function noteCopyFinalizeProgress(fromCommit = false) {
		if (fromCommit && outstandingCommits > 0) return;
		// Ceiling on how long progress may keep deferring the watchdog. Live traffic can drain the commit
		// queue to zero over and over while a different gate stays stuck, so "some gate closed recently"
		// cannot be the only guard. Past the ceiling nothing counts, so the watchdog fires on its next
		// check — this bounds the wedge at the ceiling plus one (possibly escalated) threshold rather than
		// firing exactly at it. A false positive costs a resumed copy, not data.
		if (performance.now() - copyCompleteAt > COPY_FINALIZE_DEADLINE_MULTIPLE * COPY_FINALIZE_TIMEOUT) return;
		copyFinalizeProgress++;
	}
	// Finish the copy — leave copy mode and remove the resume cursor — only once COPY_COMPLETE has been
	// received AND every copied batch has committed (outstandingCommits drained, which includes the final
	// end_txn that advances the resume seqId to copyStartTime). We deliberately stay in copy mode until
	// then so batches still committing keep advancing the cursor (onCommit). Finishing earlier — e.g.
	// synchronously when COPY_COMPLETE is decoded while batches are still queued — would freeze the cursor
	// and risk a crash that loses both the cursor and the not-yet-durable rows, leaving the next start to
	// resume from seqId with gaps.
	let pendingCopyCursorRemovalNodeId: number | undefined;
	let copyCursorRemovalRetryTimer: NodeJS.Timeout | undefined;
	function deferCopyCursorRemoval(nodeId: number): void {
		pendingCopyCursorRemovalNodeId = nodeId;
		if (!copyCursorRemovalRetryTimer && !connectionSuperseded()) {
			copyCursorRemovalRetryTimer = setTimeout(() => {
				copyCursorRemovalRetryTimer = undefined;
				if (!connectionSuperseded() && pendingCopyCursorRemovalNodeId !== undefined) {
					flushRouteState();
				}
			}, 1000);
			copyCursorRemovalRetryTimer.unref?.();
		}
	}
	function isCopyPassRouteRestoredDurable(): boolean {
		if (pendingRouteState.size > 0 || pendingRouteState.hasUnverifiedBatches()) return false;
		if (!currentCopyPass || currentCopyPass.startTime <= 0) {
			return true;
		}
		if (!currentCopyPass.restored) return false;
		if (currentCopyPass.resumedWithWidening || currentCopyPass.fullCoverage === false) {
			return true;
		}
		const { dbisDB } = getDatabaseStores();
		const routeId = currentCopyPass.routeId;
		if (dbisDB) {
			const seqEntry = readDbisCursorSync(dbisDB, 'seq', routeId);
			if (Array.isArray(seqEntry?.nodes)) {
				const peerNode = seqEntry.nodes.find((n: any) => n?.id === routeId);
				if (peerNode?.fullCoverage === false) {
					return false;
				}
				for (const [originId, gen] of currentCopyPass.originGenerations ?? []) {
					if (partialMarked.has(originId)) return false;
					const nodeState = seqEntry.nodes.find((n: any) => n?.id === originId);
					if (!nodeState) return false;
					if (gen !== undefined && nodeState.originGeneration !== gen) {
						continue;
					}
					if (nodeState.partialHistory !== false) {
						pendingRouteState.partialHistory(originId, false, gen);
						if (holedOrigins.has(originId)) {
							pendingRouteState.hole(originId, holedOrigins.get(originId) ?? gen);
						}
						return false;
					}
				}
			} else if ((currentCopyPass.originGenerations?.size ?? 0) > 0) {
				return false;
			}
		}
		return true;
	}
	/** A copy run with full coverage makes the route whole again: the mark rides this route's next update. */
	function restoreRouteFullCoverage(): void {
		if (!currentCopyPass || currentCopyPass.resumedWithWidening || currentCopyPass.fullCoverage === false) return;
		const routeId = currentCopyPass.routeId;
		const node = readDbisCursorSync(getDatabaseStores().dbisDB, 'seq', routeId)?.nodes?.find(
			(state: any) => state?.id === routeId
		);
		if (node?.fullCoverage === false && typeof node.originGeneration === 'string') {
			pendingRouteState.fullCoverage(routeId, node.originGeneration);
		}
	}
	function attachCopyCursorRemoval(event: any, nodeId: number | undefined, afterSeqWrite = false): void {
		if (nodeId === undefined) return;
		const prevOnCommit = event.onCommit;
		event.onCommit = async (...args: unknown[]) => {
			if (prevOnCommit) await prevOnCommit(...args);
			if (connectionSuperseded()) return;
			if (!afterSeqWrite) {
				if (!frameOpen && tableSubscriptionToReplicator?.send && !tableSubscriptionToReplicator?.then) {
					const barrierEvent: any = {
						type: 'end_txn',
						remoteNodeIds: [],
						txnStream,
					};
					attachCopyCursorRemoval(barrierEvent, nodeId, true);
					if (tableSubscriptionToReplicator.send(barrierEvent) === false) afterRefusedSend(nodeId);
				} else {
					deferCopyCursorRemoval(nodeId);
				}
				return;
			}
			if (!verifySettledRouteState()) {
				scheduleRouteStateFlushRetry();
			}
			restoreRouteFullCoverage();
			if (connectionSuperseded()) return;
			if (!isCopyPassRouteRestoredDurable()) {
				deferCopyCursorRemoval(nodeId);
				return;
			}
			const persisted = await settlePassCopyBounds();
			if (!connectionSuperseded() && isCopyPassRouteRestoredDurable()) {
				if (persisted) {
					try {
						await removeFinishedCopyCursor(nodeId);
					} catch (error) {
						logger.warn?.(connectionId, 'could not remove copy cursor for', databaseName, error);
						deferCopyCursorRemoval(nodeId);
					}
				} else {
					deferCopyCursorRemoval(nodeId);
				}
			} else if (!connectionSuperseded()) {
				deferCopyCursorRemoval(nodeId);
			}
		};
		const prevOnFailure = event.onFailure;
		event.onFailure = (error: unknown, position: number, afterCommit?: boolean) => {
			if (!connectionSuperseded()) {
				deferCopyCursorRemoval(nodeId);
			}
			return prevOnFailure ? prevOnFailure(error, position, afterCommit) : false;
		};
	}
	function drainCopyOriginAnchors(): void {
		const store = auditStore ?? getDatabaseStores().auditStore;
		if (!copyOriginAnchors?.size || !store) return;
		try {
			// a peer-supplied name must not mint an id; an origin the copy carried rows for already has one
			const nameToId = exportIdMapping(store);
			for (const [originName, anchor] of copyOriginAnchors) {
				if (Object.hasOwn(nameToId, originName) && typeof nameToId[originName] === 'number') {
					noteOriginProgress(nameToId[originName], anchor);
				}
			}
		} catch (error) {
			// without the anchors those origins resume from 0, as they would without the capability
			logger.warn?.(connectionId, 'could not record the copy anchors for', databaseName, error);
		}
		copyOriginAnchors = undefined;
	}
	async function pendingOwnedCopyBlob(stillCurrent: () => boolean): Promise<{ table: any; id: any } | undefined> {
		let scanned = 0;
		for (const table of Object.values(getDatabases()[databaseName] ?? {}) as any[]) {
			if (!table.residency || !tableReplicates(table)) continue;
			for (const entry of table.primaryStore.getRange({ versions: true, snapshot: false, lazy: true })) {
				if (!stillCurrent()) return;
				if (entry.value && entry.metadataFlags & HAS_BLOBS) {
					const slot = table.residency.byAttribute ? entry.residencySlot : table.getResidencySlot(entry.key);
					if (
						residencyIsLocal(databaseName, slot, table.residency.slots) &&
						!(await storedBlobsAreComplete(entry.value))
					)
						return { table, id: entry.key };
					if (!stillCurrent()) return;
				}
				if (++scanned % 256 === 0) await delay(0);
			}
		}
	}
	/**
	 * Reconnects now when a failed save's bytes were discarded from the tail, since only a reconnect sends them again.
	 * Waits until no commit, save, cursor write or open frame is pending, so the resume cursor is already stored; the
	 * last of them to finish calls maybeFinishCopy again.
	 * Once per watchdog interval on the connection, so a save that keeps failing falls back to the watchdogs' pace.
	 */
	function reconnectForDiscardedResend() {
		const { connection } = options;
		if (!connection || frameOpen || pendingCopyCursor != null || !copyWatermark.isDrained || copyFlushInFlight) return;
		discardedResendNeeded = false;
		const now = performance.now();
		if (now - connection.discardedResendReconnectAt < blobGapReconnectMs) return;
		connection.discardedResendReconnectAt = now;
		logger.warn?.(
			connectionId,
			`A blob save failed after its re-delivery from ${remoteNodeName} was skipped; reconnecting now to receive it again`
		);
		connection.forceReconnect();
	}
	function maybeFinishCopy() {
		// The removal below targets the same [copyCursor, nodeId] key the ownership guards in
		// persistCopyCursor protect: a superseded closure's late flush `.finally` reaching here would
		// delete the REPLACEMENT connection's cursor and force a from-scratch re-copy (#683).
		if (connectionSuperseded()) return;
		// Finishing REMOVES the copy resume cursor and exits copy mode, so it must only happen once the copy
		// is fully durable: COPY_COMPLETE received, every batch committed (outstandingCommits drained), AND —
		// since onCommit no longer awaits blobs (#426) — every copied blob durably saved with no held gap.
		// Removing the cursor while a blob is still in flight or a transient gap is held would let a crash
		// resume from the post-copy seqId and skip re-streaming the not-yet-durable blob, losing it.
		const copySettled = copyCompleteReceived && outstandingCommits === 0 && outstandingBlobsToFinish.length === 0;
		if (copySettled && inCopyMode && discardedResendNeeded) return reconnectForDiscardedResend();
		if (copySettled && !hasBlobGap) {
			// copy-apply rows are WAL-off with no transaction-log entry: the last copied rows must be durably
			// flushed before the cursor is removed, or a crash after removal loses them (resume-from-seqId can't
			// re-stream base-copy rows). Force the final flush, then finish on its completion. (harper-pro#480)
			if (pendingCopyCursor != null || !copyWatermark.isDrained) {
				flushDurableCopyCursor(); // copyCompleteReceived forces a flush; re-invokes maybeFinishCopy when durable
				return;
			}
			if (copyFlushInFlight) return; // a flush is persisting the final cursor; finish on its completion
			if (projectionCopy || copyCertification) {
				// A yielded live frame has queued its prefix but not its own end_txn yet.
				// Its commit re-enters finalization after the complete frame is queued.
				if (frameOpen) return;
				if (copyCertificationPending) return;
				copyCertificationPending = true;
				const certification = copyCertification;
				const projection = projectionCopy;
				const pass = copyWatermark.currentPass;
				const anchor = copyModeStartTime;
				const source = copyFromNodeId;
				const failedBlobsAtSentinel = failedOwnedBlobSaves;
				const stillCurrent = () => !connectionSuperseded() && copyWatermark.currentPass === pass;
				const failCertification = (error: unknown) => {
					if (!stillCurrent()) return;
					wsClosed = true;
					close(1011, 'Sharding copy could not establish a durable baseline');
					logger.warn?.(connectionId, 'Sharding copy certification failed', error);
				};
				async function finishOwnedCopy() {
					while (stillCurrent()) {
						const incomplete = await pendingOwnedCopyBlob(stillCurrent);
						if (!stillCurrent()) return;
						if (!incomplete) break;
						if (!copyCertificateRevoked) {
							copyCertificateRevoked = true;
							await revokeShardingCertificate(databaseName);
							if (!stillCurrent()) return;
						}
						const { dbisDB } = getDatabaseStores();
						if (source !== undefined && !dbisDB.getSync([Symbol.for('copyCursor'), source])) {
							await dbisDB.put([Symbol.for('copyCursor'), source], {
								copyStartTime: anchor,
								currentTable: incomplete.table.tableName,
								afterKey: incomplete.id,
								copyOrder: copyModeOrderVersion,
							});
							if (!stillCurrent()) return;
							await dbisDB.flush({ allowWriteStall: true });
							if (!stillCurrent()) return;
						}
						logger.warn?.(
							connectionId,
							`Sharding recovery required for ${databaseName}.${incomplete.table.tableName} record ${String(incomplete.id).slice(0, 256)}: an owned blob is pending or incomplete; waiting for completion or repair_blob_data before certifying the copy`
						);
						while (stillCurrent()) {
							await delay(1000, undefined, { ref: false });
							if (!stillCurrent()) return;
							const entry = await incomplete.table.primaryStore.getEntry(incomplete.id);
							if (!stillCurrent()) return;
							if (!entry?.value || !(entry.metadataFlags & HAS_BLOBS) || (await storedBlobsAreComplete(entry.value)))
								break;
						}
					}
					if (!stillCurrent()) return;
					if (outstandingBlobsToFinish.length) await Promise.allSettled(outstandingBlobsToFinish.slice());
					if (!stillCurrent()) return;
					if (failedOwnedBlobSaves !== failedBlobsAtSentinel || hasBlobGap) {
						copyCertificationPending = false;
						copyFinalizeWatchdog?.reset();
						maybeFinishCopy();
						return;
					}
					await certifyShardingCopy(databaseName, certification.layout, certification.scopes);
					if (!stillCurrent()) return;
					copyCertification = undefined;
					copyCertificationPending = false;
					copyCompleteAt = performance.now();
					copyFinalizeWatchdog?.reset();
					maybeFinishCopy();
				}

				tableSubscriptionToReplicator.send({
					type: 'end_txn',
					remoteNodeIds: [],
					txnStream,
					onFailure: onFrameFailure,
					async onCommit() {
						try {
							await flushCopyRowsDurable();
							if (!stillCurrent()) return;
							if (projection) {
								// the attempt's reservation must not outlive a completed projection
								if (!(await settlePassCopyBounds())) throw new Error('could not settle the projection copy bounds');
								if (!stillCurrent()) return;
								const { dbisDB } = getDatabaseStores();
								await dbisDB.put([Symbol.for('shardingProjectionComplete'), source], {
									anchor,
									agreement: shardingSourceAgreement(databaseName),
								});
								if (!stillCurrent()) return;
								await dbisDB.flush({ allowWriteStall: true });
								if (!stillCurrent()) return;
								// owned origins replay only from the projection's start, so reconnect now rather than after the backoff
								options.connection?.resetRetryBackoff?.();
								wsClosed = true;
								close(1011, 'Sharding projection complete; resuming owned origins separately');
								return;
							}
							copyFinalizeWatchdog?.stop();
							void finishOwnedCopy().catch(failCertification);
						} catch (error) {
							failCertification(error);
						}
					},
				});
				return;
			}
			const cloneAttempt = process.env.HARPER_CLONE_ATTEMPT;
			if (cloneAttempt && copyFromNodeId !== undefined) {
				try {
					getDatabaseStores().dbisDB?.put([Symbol.for('cloneCopyComplete'), copyFromNodeId], {
						cloneAttempt,
						copyStartTime: copyModeStartTime,
					});
				} catch (error) {
					logger.warn?.(connectionId, 'failed to persist clone copy completion', databaseName, error);
					close(1011, 'Failed to persist clone copy completion');
					return;
				}
			}
			// guard only the cursor removal on a known node id; ALWAYS exit copy mode, otherwise a
			// COPY_START whose getIdOfRemoteNode returned undefined would strand the node in copy mode
			// (received-version watermark suppressed) and it could never reach Available.
			if (!projectionCopy && copyFromNodeId !== undefined)
				getDatabaseStores().dbisDB?.remove([OWNED_COPY_PENDING, copyFromNodeId]);
			const hadCopyOriginAnchors = Boolean(copyOriginAnchors?.size && (auditStore ?? getDatabaseStores().auditStore));
			const copyPassPendingRestore = Boolean(
				currentCopyPass && currentCopyPass.startTime > 0 && !currentCopyPass.restored
			);
			tryRestoreCopyPass(currentCopyPass, undefined, true);
			drainCopyOriginAnchors();
			const copyNodeId = copyFromNodeId;
			inCopyMode = false;
			logger.debug?.(connectionId, 'base copy of', databaseName, 'finished from', remoteNodeName);
			copyWasResumed = false;
			copyResumedWithWidening = false;
			if (hadCopyOriginAnchors || pendingRouteState.size > 0 || copyPassPendingRestore) {
				if (frameOpen) {
					pendingCopyCursorRemovalNodeId = copyNodeId;
					drainEndTxnDeferred = true;
				} else if (tableSubscriptionToReplicator?.send && !tableSubscriptionToReplicator?.then) {
					const finishEvent = seqUpdateEndTxn(
						Math.max(lastSequenceIdReceived ?? 0, lastDurableSequenceId),
						undefined,
						true
					);
					attachCopyCursorRemoval(finishEvent, copyNodeId);
					if (tableSubscriptionToReplicator.send(finishEvent) === false) afterRefusedSend(copyNodeId);
				} else {
					pendingCopyCursorRemovalNodeId = copyNodeId;
					flushRouteState();
				}
			} else if (copyNodeId !== undefined) {
				if (!isCopyPassRouteRestoredDurable()) {
					if (!frameOpen && tableSubscriptionToReplicator?.send && !tableSubscriptionToReplicator?.then) {
						const barrierEvent: any = {
							type: 'end_txn',
							remoteNodeIds: [],
							txnStream,
						};
						attachCopyCursorRemoval(barrierEvent, copyNodeId, true);
						if (tableSubscriptionToReplicator.send(barrierEvent) === false) afterRefusedSend(copyNodeId);
					} else {
						deferCopyCursorRemoval(copyNodeId);
					}
				} else {
					void settlePassCopyBounds()
						.then((ok) => {
							if (connectionSuperseded()) return;
							if (ok && isCopyPassRouteRestoredDurable()) {
								return removeFinishedCopyCursor(copyNodeId);
							}
							deferCopyCursorRemoval(copyNodeId);
						})
						.catch((error) => {
							logger.warn?.(connectionId, 'could not remove copy cursor for', databaseName, error);
							if (!connectionSuperseded()) deferCopyCursorRemoval(copyNodeId);
						});
				}
			}
			creditDurableProgress();
			subscriptionSetupWatchdog?.resume();
			// Retired before the flags its onStall re-checks are cleared, so the timer stops waking the
			// event loop for the rest of the connection's life.
			copyFinalizeWatchdog?.stop();
			copyCompleteReceived = false;
			copyFromNodeId = undefined;
			pendingCopyCursor = null;
			copyProgressWatchdog?.stop(); // copy is done; no longer watching for copy-progress stalls (#453)
			// Copy is over: narrow the byte watchdog back from COPY_TIMEOUT to PING_TIMEOUT so an idle/dead
			// connection in normal replication is still detected on the normal timeout. stop()+reset() so the
			// per-frame throttle can't swallow this transition re-arm (mirrors the COPY_START widen). (#460)
			receiveWatchdog?.stop();
			receiveWatchdog?.reset();
			// The copy's rows are now durable; signal the audit-stream subscribers to re-read the tables
			// copyApply snapshotted without per-row events — cluster-machinery system tables (harper-pro#489)
			// and user-DB tables with live MQTT/SSE/WS subscribers (harper-pro#495).
			emitCopyReloadMarkers();
		}
	}
	// Persist the highest durable-eligible staged copy cursor and, if the copy is now fully durable,
	// finish it. This is the copy-mode analog of the `lastDurableSequenceId` advance: it runs from every
	// durable-advance point (onCommit, and the blob save `.finally`) so the key-based cursor advances
	// without the apply loop ever blocking on blobs. The watermark orders staged cursors against
	// in-flight and gapped blobs by walk position, so a held gap clamps only from its own frame onward
	// (harper-pro#699) while the pre-gap prefix keeps banking below.
	let flushingDurableCopyCursor = false;
	function flushDurableCopyCursor() {
		// Re-entrancy latch: maybeFinishCopy re-enters here when the watermark is undrained, and the
		// synchronous non-copyApply persist calls maybeFinishCopy back — eligibility cannot change
		// within one synchronous body (settles arrive via promise callbacks), so the inner re-entry
		// could only repeat the outer call's work, or recurse unboundedly if a future change ever let
		// staged entries sit below an unreachable limit.
		if (flushingDurableCopyCursor) return;
		flushingDurableCopyCursor = true;
		try {
			const eligible = copyWatermark.takeDurable();
			if (eligible) pendingCopyCursor = eligible;
			if (pendingCopyCursor && copyFromNodeId !== undefined) {
				// Once a held barrier has no unsettled blob below it, this is the last persist the
				// connection will ever perform and the gap watchdog may reconnect at any moment — flush
				// immediately so the reconnect finds it on disk. Earlier gap-path eligibles stay on the
				// cadence: forcing a full store flush per settling blob would chain tiny SSTs (#480).
				persistCopyCursor(pendingCopyCursor, copyWatermark.barrierDrained);
				return;
			}
			maybeFinishCopy();
		} finally {
			flushingDurableCopyCursor = false;
		}
	}
	// Persist a durable-eligible copy cursor. The normal path keeps the #480 cadence; `immediate`
	// (barrier held) forces the flush now — see flushDurableCopyCursor.
	function persistCopyCursor(cursor: typeof pendingCopyCursor, immediate: boolean) {
		// Once this closure no longer owns the link its persists must stop: a replacement connection
		// owns the same [copyCursor, nodeId] key and has moved (or removed) it, so a late write from
		// here — the flush-failure retry timer, or a flush `.then` that resolves late — would overwrite
		// newer resume state with stale, or resurrect a cursor for a completed copy.
		if (connectionSuperseded() || copyFromNodeId === undefined) return;
		// A same-socket COPY_START replaces the walk without superseding the connection; a persist (or
		// its async flush completion) from the prior pass writing under the new pass would claim keys the
		// new walk has not delivered — validated at every asynchronous edge below, not just staging.
		const passAtPersist = copyWatermark.currentPass;
		const reconnectAtDrainedBarrier = () => {
			if (!immediate || !copyWatermark.barrierDrained) return;
			logger.warn?.(
				`Banked copy cursor at held blob gap for ${remoteNodeName}; reconnecting immediately to re-stream from it (harper-pro#699)`
			);
			if (options.connection) options.connection.forceReconnect();
			else ws.terminate();
		};
		// Restore the staged state, back off, and schedule a re-drive. Shared by the async
		// flush `.catch` and the synchronous catch at the bottom: this function runs from the blob-save
		// `.finally` whose promise onCommit awaits, so a synchronous store throw (dbisDB.put, or
		// flushRootStore() evaluated before Promise.resolve — likely the same ENOSPC that failed the
		// blob save) must not escape as a rejection of that awaited promise.
		const onPersistFailure = (error: unknown) => {
			if (wsClosed || connectionSuperseded()) return;
			if (passAtPersist === copyWatermark.currentPass) pendingCopyCursor ??= cursor; // hold the staged cursor
			// Escalating backoff (250ms → 30s cap) instead of an immediate re-flush, so a persistent flush
			// failure idles rather than busy-looping; a scheduled retry drives progress without another event.
			// Jittered on the shared schedule so a cluster-wide I/O episode does not re-flush in lockstep,
			// keeping 250ms as the hard floor the backoff guard below depends on.
			copyFlushBackoff ??= createBackoff({
				initialMs: COPY_FLUSH_RETRY_INITIAL_MS,
				maxMs: COPY_FLUSH_RETRY_MAX_MS,
				minMs: COPY_FLUSH_RETRY_INITIAL_MS,
			});
			const copyFlushRetryMs = copyFlushBackoff.nextDelay() ?? COPY_FLUSH_RETRY_INITIAL_MS;
			copyFlushBackoffUntil = performance.now() + copyFlushRetryMs;
			clearTimeout(copyFlushRetryTimer);
			copyFlushRetryTimer = setTimeout(() => {
				copyFlushRetryTimer = undefined;
				// This timer IS the backoff expiring: timers can fire fractionally early relative to
				// performance.now(), and an early fire hitting the backoff guard would no-op with nothing
				// left to re-drive a quiescent link.
				copyFlushBackoffUntil = 0;
				flushDurableCopyCursor();
			}, copyFlushRetryMs);
			copyFlushRetryTimer.unref?.();
			logger.warn?.(connectionId, `copy cursor flush failed; backing off ${copyFlushRetryMs}ms`, error);
		};
		try {
			if (!copyApplyActive()) {
				// Non-copyApply copies (LMDB, or the system DB) stay audited (durable via the transaction log), so
				// the cursor needs no RocksDB flush gate — persist it directly, exactly as before copyApply. (#480)
				writeCopyCursor(copyFromNodeId, cursor);
				void persistCopyBounds();
				if (pendingCopyCursor === cursor) pendingCopyCursor = null;
				logger.trace?.(connectionId, 'copy cursor advanced (blobs durable)');
				maybeFinishCopy();
				reconnectAtDrainedBarrier();
				return;
			}
			// copy-apply rows are WAL-off with no transaction-log entry, so the cursor must sit behind an explicit
			// RocksDB flush (memtable -> SST). Flush the copied DB on a size/time cadence (or immediately when
			// finishing) and persist the staged cursor only once the flush resolves; never persist without a
			// durable flush, or a crash would lose the unflushed rows the cursor claims. If the store isn't
			// reachable, hold the cursor rather than risk loss. (harper-pro#480)
			const flushRootStore = copyStoreFlush();
			const flushNow =
				immediate ||
				copyCompleteReceived ||
				copyBytesSinceFlush >= COPY_CURSOR_FLUSH_BYTES ||
				performance.now() - lastCopyFlushTime >= COPY_CURSOR_FLUSH_INTERVAL_MS;
			if (!flushNow || copyFlushInFlight || !flushRootStore || performance.now() < copyFlushBackoffUntil) return;
			const cursorAtFlush = cursor;
			if (pendingCopyCursor === cursor) pendingCopyCursor = null;
			copyBytesSinceFlush = 0;
			lastCopyFlushTime = performance.now();
			// flushRootStore() can throw synchronously; invoke it BEFORE taking the in-flight flag so the
			// catch below never clears a flag a different, genuinely in-flight flush owns.
			const flushStarted = flushRootStore();
			copyFlushInFlight = true;
			Promise.resolve(flushStarted)
				.then(() => {
					// A superseded connection must not touch shared copy state: its replacement is already
					// copying, and persisting this cursor (or finishing below) would rewind or clear the live
					// copy's progress.
					if (supersededOrClosed()) return;
					// rows up to cursorAtFlush are now durable in SST; dbisDB is WAL-on, so this persist is durable.
					// Order (flush data -> persist cursor) keeps the cursor from ever pointing past durable rows.
					// The ownership and pass checks mirror the entry guards: the flush may resolve after this
					// closure died, or after a same-socket COPY_START replaced the walk.
					if (connectionSuperseded() || passAtPersist !== copyWatermark.currentPass) return;
					if (copyFromNodeId !== undefined) {
						writeCopyCursor(copyFromNodeId, cursorAtFlush);
						void persistCopyBounds();
					}
					copyFlushBackoffUntil = 0;
					copyFlushBackoff?.reset();
					if (copyCompleteReceived) noteCopyFinalizeProgress();
					logger.trace?.(connectionId, 'copy cursor advanced (rows flushed durable)');
					// A persist under a drained barrier is the connection's LAST possible progress: every
					// later frame is unbankable and only a reconnect (re-stream from this cursor) heals the
					// gap. Reconnect NOW instead of burning the rest of the watchdog interval applying work
					// the next pass re-delivers — this is what makes gap-heal cadence track walk time rather
					// than blobGapReconnectMs. Banking-gated by construction (this persist IS banked
					// progress), so a link that banks nothing still paces at the watchdog interval. (#699)
					reconnectAtDrainedBarrier();
				})
				.catch(onPersistFailure)
				.finally(() => {
					copyFlushInFlight = false;
					if (supersededOrClosed()) return;
					maybeFinishCopy();
					// A cursor that became eligible while THIS flush was in flight deferred its persist on
					// copyFlushInFlight; on a quiescent link (e.g. a barrier latched, nothing left to drain)
					// nothing else re-invokes it, so re-enter now (#683).
					if (pendingCopyCursor || !copyWatermark.isDrained) flushDurableCopyCursor();
				});
		} catch (error) {
			onPersistFailure(error);
		}
	}
	// Select the copied DB's flush primitive: RocksDB exposes flush() (memtable -> SST); LMDB exposes a
	// `flushed` promise. Returns undefined if neither is reachable. (replication targets RocksDB; the LMDB
	// suite exercises this path.)
	function copyStoreFlush(): (() => Promise<unknown>) | undefined {
		const rootStore = auditStore?.rootStore;
		const flush =
			typeof rootStore?.flush === 'function'
				? () => rootStore.flush()
				: rootStore?.flushed !== undefined
					? () => Promise.resolve(rootStore.flushed)
					: undefined;
		if (!flush) return undefined;
		// A flush that never settles is strictly worse than one that fails. onCommit awaits this, and the
		// per-database apply subscription is REUSED across reconnects (subscriptionForDatabase returns the
		// cached active one), so the hung await bricks that database's apply loop for the life of the process
		// — a watchdog reconnect cannot clear it, as the recovery test proves. Rejecting on a bound routes a
		// hang into the failure path this code already handles: core skips the seq persist, the subscription
		// unwinds, and the copy re-runs from the durable cursor rather than resuming past undurable rows.
		return () => {
			// The bound rejects our WAIT, never the flush itself — the native call cannot be cancelled and is
			// still running. Refuse to start another once too many are outstanding, so a permanently stalled
			// store fails fast instead of queueing one more native flush on every retry.
			const outstanding = copyFlushOutstandingByDatabase.get(databaseName) ?? 0;
			if (outstanding >= MAX_OUTSTANDING_COPY_FLUSHES)
				return Promise.reject(
					new Error(
						`copy durability flush for database "${databaseName}" not started: ${outstanding} earlier flushes are still unsettled`
					)
				);
			copyFlushOutstandingByDatabase.set(databaseName, outstanding + 1);
			// `.then` on a resolved promise so a SYNCHRONOUS throw from flush() becomes a rejection that
			// releases the slot below, rather than escaping past the release and leaking capacity until no
			// copy for this database can ever flush again.
			const underlying = Promise.resolve().then(() => maybeStallCopyFinalizeForTest(databaseName) ?? flush());
			const release = () => {
				copyFlushOutstandingByDatabase.set(databaseName, (copyFlushOutstandingByDatabase.get(databaseName) ?? 1) - 1);
			};
			underlying.then(release, release);
			const doublings = copyFlushTimeoutsByDatabase.get(databaseName) ?? 0;
			const boundMs = COPY_FINALIZE_TIMEOUT * 2 ** Math.min(doublings, COPY_FLUSH_BOUND_MAX_DOUBLINGS);
			const timeoutError = new Error(
				`copy durability flush for database "${databaseName}" from ${remoteNodeName} did not settle within ${boundMs}ms`
			);
			return rejectIfUnsettled(underlying, boundMs, timeoutError).then(
				(value) => {
					copyFlushTimeoutsByDatabase.delete(databaseName);
					return value;
				},
				(error) => {
					// Identity, not message: a genuine flush failure (disk full, store closing) is not evidence
					// that the bound was too tight and must not widen it. Deliberately not fenced by connection
					// ownership — the bound tracks the STORE's behavior, which a replacement connection inherits.
					if (error === timeoutError) copyFlushTimeoutsByDatabase.set(databaseName, doublings + 1);
					throw error;
				}
			);
		};
	}
	// Force the copied DB durable and await it. Gates [seq] = copyStartTime behind the copyApply rows'
	// durability: those rows are WAL-off with no transaction-log entry, and core awaits the end_txn onCommit
	// before persisting [seq] (Table.ts updateRecordedSequenceId), so awaiting here orders flush-before-seq.
	// A flush rejection propagates out of onCommit, so core skips the seq persist and the copy re-runs rather
	// than resuming past undurable rows. (harper-pro#480)
	async function flushCopyRowsDurable(): Promise<void> {
		const flush = copyStoreFlush();
		if (flush) await flush();
	}
	// Build an empty sequence-update end_txn. ONLY the RocksDB copy-apply path needs the durability flush gate:
	// those rows are WAL-off with no transaction-log entry. The final copy sequence update (seqId >=
	// copyStartTime) gets an onCommit that flushes before core persists [seq] (core awaits onCommit, then
	// updateRecordedSequenceId). Every other seq-update — normal replication, LMDB (copy rows stay
	// audited/durable), mid-copy updates below copyStartTime, and projections that publish no cursor — is a plain end_txn with no flush gate. (harper-pro#480)
	// An update queued before a hole was marked takes its floors at commit: a holed origin's floor must not commit
	// ahead of the durable hole mark and satisfy a removal receipt for the write this node skipped.
	function dropHoledFloors() {
		if (holedOrigins.size === 0 || pendingOriginFloors.size === 0) return;
		for (const id of holedOrigins.keys()) pendingOriginFloors.drop(id);
	}
	function seqUpdateEndTxn(seqId: number, originFloors?: ReceivedOriginFloor[], releasePending = false): any {
		if (projectionCopy)
			return {
				type: 'end_txn',
				remoteNodeIds: [],
				txnStream,
				onFailure: onFrameFailure,
			};
		const originCursors = takeDurableOriginCursors();
		const copyPassForSeq =
			currentCopyPass &&
			!currentCopyPass.restored &&
			!currentCopyPass.seqDurableAtCopyStart &&
			currentCopyPass.startTime > 0 &&
			seqId >= currentCopyPass.startTime
				? currentCopyPass
				: undefined;
		if (copyPassForSeq) {
			const hasFloors = Boolean(originFloors || (releasePending && pendingOriginFloors.size > 0));
			const flushCopyOnCommit = copyApplyActive() && inCopyMode;
			const event: any = {
				type: 'end_txn',
				localTime: seqId,
				remoteNodeIds: receivingDataFromNodeIds,
				txnStream,
				onFailure: onFrameFailure,
				originCursors,
				async onCommit() {
					if (copyPassForSeq.passId === copyWatermark.currentPass && !copyPassForSeq.seqDurableAtCopyStart) {
						if (flushCopyOnCommit) await flushCopyRowsDurable();
						// a base copy holds every table from its start: the route's history is whole again, so the
						// mark rides this update, after the copied rows are durable
						copyPassForSeq.seqDurableAtCopyStart = true;
						tryRestoreCopyPass(copyPassForSeq, event);
					}
					if (hasFloors) {
						pendingOriginFloors.note(originFloors);
						dropHoledFloors();
						pendingOriginFloors.takeForCommit(event, cursorBlockedByBlob());
					}
					if (releasePending) queueCommitConfirmation(seqId);
				},
			};
			pendingRouteState.attachTo(event);
			return event;
		}
		// Blob drain must refresh a receipt that the earlier record commit clamped below its blob.
		if (!originFloors && !releasePending) {
			const event: any = {
				type: 'end_txn',
				localTime: seqId,
				remoteNodeIds: receivingDataFromNodeIds,
				txnStream,
				onFailure: onFrameFailure,
				originCursors,
			};
			pendingRouteState.attachTo(event);
			return event;
		}
		// eligible only in this update's own onCommit: an earlier frame's late commit must not persist a floor
		// past records still queued below it
		const event: any = {
			type: 'end_txn',
			localTime: seqId,
			remoteNodeIds: receivingDataFromNodeIds,
			txnStream,
			onFailure: onFrameFailure,
			originCursors,
			onCommit() {
				pendingOriginFloors.note(originFloors);
				dropHoledFloors();
				pendingOriginFloors.takeForCommit(event, cursorBlockedByBlob());
				if (releasePending) queueCommitConfirmation(seqId);
			},
		};
		pendingRouteState.attachTo(event);
		return event;
	}
	/**
	 * Route marks queued outside a frame (a resume start, a downgrade) ride a sequence update of their own, once
	 * the subscription has resolved. Never waits on it: the handshake must not block on the placeholder (item 13),
	 * so an unresolved subscription is retried from a timer, and the next frame carries the marks anyway.
	 */
	const clampedPosition = () =>
		cursorBlockedByBlob() ? lastDurableSequenceId : (lastSequenceIdReceived ?? lastDurableSequenceId ?? 0);
	let routeStateDeferred = false;
	function flushRouteState(attempt = 0) {
		if (
			(pendingRouteState.size === 0 && pendingCopyCursorRemovalNodeId === undefined) ||
			wsClosed ||
			connectionSuperseded()
		)
			return;
		try {
			if (tableSubscriptionToReplicator?.retired) {
				if (closeIfQueueRetired()) return;
				const current = subscriptionForConnection(tableSubscriptionToReplicator, databaseName, dbSubscriptions);
				if (!adoptSubscription(current)) return;
			}
			if (!tableSubscriptionToReplicator?.send) {
				if (attempt < 60) {
					setTimeout(() => flushRouteState(attempt + 1), 1000).unref();
				} else {
					logger.warn?.(
						connectionId,
						'Subscription never resolved while flushing route state; closing to retry',
						databaseName
					);
					close(1011, 'Subscription setup timed out while flushing route state');
				}
				return;
			}
			// a bare update inside an open frame would close the frame's transaction: sent once the frame closes
			if (frameOpen) {
				routeStateDeferred = true;
				return;
			}
			const event = seqUpdateEndTxn(clampedPosition());
			const removalNodeId = pendingCopyCursorRemovalNodeId;
			if (removalNodeId !== undefined) {
				pendingCopyCursorRemovalNodeId = undefined;
				attachCopyCursorRemoval(event, removalNodeId);
			}
			if (tableSubscriptionToReplicator.send(event) === false) afterRefusedSend(removalNodeId);
		} catch (error) {
			logger.warn?.(connectionId, 'could not send the route marks for', databaseName, error);
		}
	}
	// Resolves true to hold: core then records no cursor for this connection's later frames either.
	async function onFrameFailure(error: unknown, position: number): Promise<boolean> {
		if (
			holdFailedFrame(
				failedFrameAttempts,
				`${remoteNodeName}/${databaseName}`,
				position,
				FAILED_FRAME_REPLAYS,
				error,
				Boolean(admittedLayout)
			)
		) {
			logger.warn?.(connectionId, 'Replicated transaction failed; reconnecting to replay it', position, error);
			reportCloneCopyFailure(error);
			close(1011, 'Replicated transaction failed');
			return true;
		} else {
			logger.error?.(
				connectionId,
				`Replicated transaction failed on ${FAILED_FRAME_REPLAYS + 1} deliveries; moving past it`,
				position,
				error
			);
			recordAction(true, FAILED_FRAME_SKIP_METRIC, `${remoteNodeName}.${databaseName}`);
			markersWithheldRoutes.add(`${remoteNodeName}/${databaseName}`);
			ownOriginFrameSkips++;
			// the frame's writes are missing here for good, so no floor this route certifies may vouch for them
			const recorded = await recordReplicationHole(
				undefined,
				ANY_TABLE,
				`transaction failed on ${FAILED_FRAME_REPLAYS + 1} deliveries`,
				position
			);
			return !recorded;
		}
	}
	const txnStream = {};
	// true while a frame's records are queued without its end_txn; an end_txn queued meanwhile would close it
	let frameOpen = false;
	let frameSettle: (() => void) | undefined;
	let drainEndTxnDeferred = false;
	let sendPingInterval, lastPingTime;
	let receiveWatchdog: { reset: () => void; stop: () => void } | undefined;
	// Re-learned from every NODE_NAME and never carried across sockets: the peer may have been upgraded or
	// downgraded between reconnects, and the persistent NodeReplicationConnection outlives the socket.
	let peerCapabilities: ResolvedPeerCapabilities = ABSENT_PEER_CAPABILITIES;
	// Until a NODE_NAME lands, the defaults above are an assumption, not an observation. Reporting them as
	// one would make a peer that wedges before its handshake (the #642 failure this registry exists to make
	// diagnosable) indistinguishable from a genuinely pre-#646 peer.
	let peerCapabilitiesLearned = false;
	// Sender: the highest marker sent on this socket, the bound on an acknowledgement it accepts. Receiver: a marker
	// whose acknowledgement waits for blobs.
	let lastConfirmationMarkerSent = 0;
	let heldConfirmationMarkerAck = 0;
	let lastPostedPeerCapabilities: ResolvedPeerCapabilities | undefined;
	let peerSupportsSubscriptionSetupAck = false;
	let peerAcceptedBlobCodecs = new Set<string>();
	const localAcceptedBlobCodecs = new Set(acceptedBlobCodecs());
	let nextSubscriptionSetupRequestId = 0;
	let pendingSubscriptionSetupRequestId: number | undefined;
	let subscriptionSetupTimeoutMs = SUBSCRIPTION_SETUP_TIMEOUT_MS;
	const unknownCommands = createUnknownCommandState();
	// -1, not 0, so this socket's first post carries its own zero and clears whatever count the retired
	// socket left on the main-thread entry.
	let lastPostedUnknownCommandCount = -1;
	// Outbound-only application setup guard (harper-pro#642). Unlike receiveWatchdog it deliberately
	// ignores ping/pong bytes: those prove the socket is alive, not that the peer entered its replay loop.
	let subscriptionSetupWatchdog:
		| {
				arm: () => void;
				complete: () => void;
				pause: () => void;
				resume: () => void;
				stop: () => void;
		  }
		| undefined;
	// Companion to receiveWatchdog that guards the back-pressure-paused window the byte watchdog is
	// blind to (harper-pro#466). Armed on pause, stopped on resume — see addPauseReason/removePauseReason.
	let pauseStallWatchdog: { reset: () => void; stop: () => void } | undefined;
	// Copy-progress watchdog (harper-pro#453): keyed on base-copy app-frame progress rather than raw
	// socket bytes, so keepalive pings (WS control frames, not 'message' events) can't suppress it the way
	// they do the byte-level receiveWatchdog. `copyProgressFrames` advances on every received 'message'
	// while in copy mode; if it stalls past the threshold while still `connected`, the copy has wedged.
	let copyProgressWatchdog: { reset: () => void; stop: () => void } | undefined;
	let blobGapReconnectTimer: ReturnType<typeof createBlobGapReconnectTimer> | undefined;
	let copyProgressFrames = 0;
	// Guards COPY_COMPLETE → copy actually finished, the one phase the three watchdogs above all leave
	// unguarded. Armed at COPY_COMPLETE, stopped when copy mode exits. See createCopyFinalizeWatchdog.
	let copyFinalizeWatchdog: { reset: () => void; stop: () => void } | undefined;
	let copyFinalizeProgress = 0;
	let copyCompleteAt = 0;
	// Count ONLY base-copy frames as progress — COPY_START, the per-batch copy records (isCopyFrame), and
	// copy BLOB_CHUNKs — not every 'message'. replicateOverWS is bidirectional, so counting arbitrary
	// frames (schema/subscription updates, reverse-direction traffic) could re-arm the watchdog once per
	// threshold and mask a genuinely stalled copy. Re-arms the watchdog while copying. (harper-pro#453)
	const noteCopyProgress = () => {
		copyProgressFrames++;
		// Not while paused for back-pressure: the commit-backlog pause trips mid-frame, and the same
		// frame's (or an already-buffered frame's) progress note would re-arm the watchdog addPauseReason
		// just stopped. A pause outlasting blobTimeout then reads as a copy stall and the watchdog kills a
		// healthy, actively-committing leg. Same invariant as resetPingTimer (harper-pro#466 review):
		// while paused the pause-stall watchdog is the liveness guard; removePauseReason re-arms this one.
		if (pauseReasons === 0) copyProgressWatchdog?.reset();
	};
	let blobsTimer;
	const DELAY_CLOSE_TIME = 60000; // amount of time to wait before closing the connection if we haven't any activity and there are no subscriptions
	let delayedClose: NodeJS.Timeout;
	let lastMessageTime = 0;
	let lastReceivedTime = 0;
	let residencySender: ReturnType<typeof registerResidencySender>;
	// track bytes read and written so we can verify if a connection is really dead on pings
	let bytesRead = 0;
	let bytesWritten = 0;
	// wall-clock time of the last observed socket activity (bytes moved in either direction); the
	// keep-alive timeout is measured from this so a legitimately slow-but-progressing transfer stays
	// alive while a truly idle/dead peer is still terminated.
	let lastByteActivity = performance.now();
	// Multiple independent conditions can ask to pause receive on this WS (commit backlog, consumer
	// queue full, blob write backpressure). We refcount the reasons so that resuming one does not race
	// ahead of another that still wants the WS paused. Declared before the ping setup below because the
	// immediate sendPing() reads it.
	let pauseReasons = 0;
	// Monotonic local-consumer progress tick sampled by pauseStallWatchdog. Unlike socket `bytesRead`
	// (frozen by `ws.pause()`), this keeps advancing while the receive socket is paused for back-pressure
	// — bumped when the apply loop commits a queued batch (onCommit) and when an in-flight blob stream
	// drains to disk — so the watchdog can tell a healthy back-pressure pause (consumer draining) from a
	// leg that died mid-pause (harper-pro#466). Only meaningful while paused.
	let consumerProgress = 0;
	// Default 15min: a 120s cap dropped ~4,500 blobs to permanent divergence when a rolling
	// upgrade + concurrent writes had blob transfers routinely stalling past the timeout, the
	// receive watchdog then killed the subscription, and the audit cursor advanced past the
	// missing blob. 900000 lets in-flight transfers complete across a peer restart window.
	const blobTimeout = env.get(CONFIG_PARAMS.REPLICATION_BLOBTIMEOUT) ?? 900000;
	const blobsInFlight = new Map();
	// Blobs whose file was (or is being) repaired IN PLACE (#699): these are files a committed
	// record already references, so they must never enter a decode-failure/relocation cleanup list.
	const inPlaceRepairedBlobs = new WeakSet();
	// Only files a repair_blob_data answer minted may go in its not-kept cleanup.
	let sweepMintedBlobs: WeakSet<object> | undefined;
	let sweepSaves: WeakMap<object, Promise<unknown>> | undefined;
	// Latch a resume's leading-duplicate repair window OFF once the resumed stream has passed the
	// re-delivered span: a run of stored-entry misses means later records are new and the per-record
	// getEntry would be a pure miss tax.
	const repairWindowMissRunByNode = new Map<number | undefined, number>();
	const repairDeclines: Record<string, number> = {};
	// replication/DESIGN.md note 8
	let copyTailTieBelowKey = 0;
	let copySourceOriginId: number | undefined;
	// the source's last committed key when it sent COPY_COMPLETE; older senders send none
	let copyTailSourceBound: number | undefined;
	// the copy source's own frames, once it sent a bound: they close the window by that bound alone
	let copyTailSourceOpen = false;
	const copyTailWindowOpen = (isCopyFrame: boolean, originId: number | undefined) =>
		copyTailSaveTracked(
			isCopyFrame,
			originId,
			copyTailTieBelowKey,
			copyTailSourceOpen,
			copyTailSourceBound,
			copySourceOriginId
		);
	// Not yet readable when the tail's re-delivery of them can arrive.
	const queuedCopyRows = new Map<string, Map<unknown, { version: number; nodeId: number; blob: any }>>();
	function releaseQueuedCopyRows(queued: any[]) {
		for (let i = 0; i < queued.length; i += 3) {
			const rows = queuedCopyRows.get(queued[i]);
			if (rows?.get(queued[i + 1]) !== queued[i + 2]) continue;
			rows.delete(queued[i + 1]);
			if (rows.size === 0) queuedCopyRows.delete(queued[i]);
		}
	}
	const blobSavesInFlight = new Map<string, number>();
	const blobSaveInFlight = (blob: any) => blobSavesInFlight.has(getFileId(blob));
	// a save can fail while the record loop still holds a tie resolved on it
	const failedCopySaves = new Set<string>();
	// the bytes of a failed save were discarded from the tail, so its rows stay unreadable until a reconnect
	let discardedResendNeeded = false;
	function releaseBlobSaveInFlight(fileId: string) {
		const saves = blobSavesInFlight.get(fileId);
		if (saves > 1) blobSavesInFlight.set(fileId, saves - 1);
		else blobSavesInFlight.delete(fileId);
	}
	const aliasFilePresent = (blob: any) => {
		if (blobSaveInFlight(blob)) return true;
		const path = getFilePathForBlob(blob);
		return !!path && existsSync(path);
	};
	// Log-frame transfers of a tied record, by stream key, to the row's stored blob. The sender streams a file once
	// for every record of its send, so a later record sharing a dropped transfer takes the same file instead.
	const tiedLogBlobAliases = new Map<string, { blob: any; at: number; table: string; keyId: unknown }>();
	// a borrow's file hold, handed synchronously from receiveBlobs to the frame that releases it; set only by a borrow, so
	// it also marks the returned blob as a committed row's file that the decode-failure cleanup must not unlink
	let lastBorrowHold: (() => void) | undefined;
	// Blob-transfer ids whose record was skipped as an identity tie. The chunk handler drops their chunks on sight,
	// so a blob whose bytes arrive after its record never opens a stream no consumer will ever drain.
	// Retired by the blob's own final chunk, by a record that does apply the same transfer, or by
	// the connection closing.
	const skippedBlobIds = new Map<any, number>();
	const orphanedBlobs = createOrphanedBlobReclaimer();
	let frameCarriedRecords = false;
	const orphanedBlobWarnThrottle = createThrottleState();
	const outstandingBlobsToFinish: Promise<void>[] = [];
	let outstandingBlobsBeingSent = 0;
	const blobSentCallbacks: Array<(v?: any) => void> = [];
	// Refresh the keep-alive liveness clock from observed socket byte movement. If the underlying
	// _socket isn't observable (test mocks, pre-connect, or a change in the ws library internals),
	// bytesRead/bytesWritten read as undefined; we can't measure activity, so treat the connection as
	// live rather than let the keep-alive falsely terminate a healthy peer.
	function noteByteActivity(): void {
		const read = ws._socket?.bytesRead;
		const written = ws._socket?.bytesWritten;
		if (read === undefined || written === undefined || read !== bytesRead || written !== bytesWritten) {
			lastByteActivity = performance.now();
		}
	}
	// The idle-silence window the byte-level liveness checks tolerate. While receiving a base copy the
	// sender can sit in writableNeedDrain backpressure with no bytes reaching us for far longer than
	// PING_TIMEOUT even though the copy is healthy, so widen the window to COPY_TIMEOUT during copy and
	// fall back to the normal ping timeout otherwise (harper-pro#460). Evaluated per check/arm because
	// inCopyMode flips during the connection's life.
	const currentReceiveSilenceThresholdMs = () => (inCopyMode ? COPY_TIMEOUT : RECEIVE_SILENCE_THRESHOLD_MS);
	if (shouldRunKeepalive(options)) {
		const sendPing = () => {
			// Note any socket activity since the last interval (incoming pong/data or our send buffer
			// draining as the peer consumes) — either proves the peer is still alive.
			noteByteActivity();
			if (
				shouldTerminateIdlePing(performance.now() - lastByteActivity, currentReceiveSilenceThresholdMs(), pauseReasons)
			) {
				ws.terminate(); // no socket activity within the timeout — peer is gone
				return;
			}
			// While paused for receiver backpressure, keep our own liveness fresh: the stall is local and
			// self-clearing (it doesn't depend on the peer), so we must not time the peer out for it.
			if (pauseReasons > 0) {
				lastByteActivity = performance.now();
				// Keep the shared-memory liveness fresh too, so the main thread's connection truth (W1 / #431)
				// does not falsely flip this healthy-but-paused link to down and trigger a needless reconcile.
				// LAST_LIVENESS_TIME_POSITION holds a wall-clock timestamp (Date.now()), since the main thread
				// compares it against Date.now() in deriveConnectionTruth — not performance.now() like
				// lastByteActivity above (which is the keepalive's own monotonic clock). See gemini review on #445.
				// Only the owning subscription may refresh the (db, peer) truth; a paused inbound/retrieval
				// connection sharing the buffer must not keep a dead subscription's link alive.
				const pausedStatus = getSharedStatus();
				if (pausedStatus && options.connection?.nodeSubscriptions !== undefined)
					pausedStatus[LAST_LIVENESS_TIME_POSITION] = Date.now();
			}
			// Bounds a peer's stale record of our digest to one interval: its sockets to us can be on different
			// threads, so an older frame can be recorded after a newer one.
			try {
				sendRecordLockHomesDigestFrame();
			} catch (error) {
				logger.debug?.(connectionId, 'could not re-send the record lock home map digest', error);
			}
			// Always send the keep-alive ping. ws.pause() only stops reads, not writes, and the accepted
			// peer relies on our pings to keep its own receive timer alive even when it has no data to send
			// us. Record byte counts AFTER the ping so the ping's own bytes aren't later mistaken for peer
			// activity.
			lastPingTime = performance.now();
			ws.ping();
			bytesRead = ws._socket?.bytesRead;
			bytesWritten = ws._socket?.bytesWritten;
		};
		// Both call sites are callbacks — an interval, and the 'open' listener below — where a throw is
		// an uncaught exception rather than something a caller can reject. Stop the tick instead of
		// crashing; the receive watchdog still guards liveness.
		const tick = () => {
			try {
				sendPing();
			} catch (error) {
				clearInterval(sendPingInterval);
				logger.warn?.(connectionId, 'stopped replication keepalive', remoteNodeName, error);
			}
		};
		const startKeepalive = () => {
			sendPingInterval = setInterval(tick, PING_INTERVAL).unref();
			tick(); // ping immediately so we can measure latency
		};
		if (keepaliveArmsOnOpen(ws.readyState)) ws.once('open', startKeepalive);
		else startKeepalive();
	}
	// Both client and server arm the receive watchdog. On the client this is independent of the
	// sendPing tick above: if that tick is missed or its ws.terminate() does not propagate a
	// 'close' event, the watchdog forces the reconnect path. See harper-pro#233 for the failure
	// modes observed in the field.
	// `let` so the leak-after-COPY_START test hook can flip it mid-connection (see COPY_START below).
	let wedgedForTest = armReplicationWedgeForTest(options.connection, ws, databaseName);
	// W1 T1 (#431): truth snapshot for watchdog fire logs — what the shared-memory connection truth said
	// at the moment a worker-local watchdog decided to act (see formatTruthSnapshot for how the
	// demotion soak reads this) — plus the R4 fire classification, which records the same judgement as a
	// per-mechanism counter so the soak can read totals out of cluster_status instead of aggregating logs.
	// Recording happens HERE rather than at each callback so every fire site is measured identically and
	// no watchdog's internals are touched (see classifyFire for what `unknown` protects). It RECORDS as well
	// as formats, which is why every call site assigns it to a local first: `logger` in this file is the
	// conditional component logger, whose disabled-level methods are undefined, so an inlined
	// `logger.warn?.(…, recordFireForLog(…))` would stop counting under `logging.level: error`.
	const recordFireForLog = (mechanism: FireMechanism) => {
		// This telemetry feeds the watchdog fire logs, emitted from the onSilence/onStall recovery
		// callbacks immediately before forceReconnect()/ws.terminate(). getSharedStatus() and
		// deriveConnectionTruth() read shared memory / the auditStore and can throw if that state is
		// unexpected; an unhandled throw here would abort the recovery callback and leave the connection
		// permanently wedged — the opposite of what a recovery net is for. Swallow (trace-log) so a
		// telemetry failure degrades the log line to a marker and recovery always proceeds. (harper-pro#431)
		try {
			const status = getSharedStatus();
			const truth = status && deriveConnectionTruth(status);
			const classification = classifyFire(truth, options.connection?.nodeSubscriptions !== undefined);
			const counts = recordFire(status, mechanism, classification);
			return `${formatTruthSnapshot(truth)} ${formatFireClassification(mechanism, classification, counts)}`;
		} catch (error) {
			logger.trace?.(connectionId, 'failed to build connection-truth snapshot for watchdog fire log', error);
			return `truth=error ${formatFireClassification(mechanism, 'unknown')}`;
		}
	};
	// Watchdog fires act on the SHARED connection object, but the watchdogs are per replicateOverWS
	// instance. An instance whose socket was already replaced on the connection (its teardown never ran,
	// e.g. close suppressed on a paused socket) firing forceReconnect would tear down the CURRENT healthy
	// leg — observed in production as one "no base-copy progress" kill per churn cycle against a live,
	// committing copy. Mirror the close handler's socket-identity guard (NodeReplicationConnection
	// connect()): a superseded instance runs its own full retirement and stands down instead of acting.
	// The connection retires the session it supersedes (retireSession, on forceReconnect and on socket
	// replacement in connect()), so this fires only for a leak that escaped those — a backstop, not the
	// primary teardown.
	const firingFromSupersededInstance = (watchdogName: string) => {
		if (!options.connection || options.connection.socket === ws) return false;
		const dbContext = databaseName ? ` (db: "${databaseName}")` : '';
		logger.warn?.(
			`${watchdogName} fired on a superseded connection instance for ${remoteNodeName}${dbContext}; ignoring and retiring this instance`
		);
		retireInstance(undefined, 'superseded instance retired by stale watchdog fire');
		return true;
	};
	receiveWatchdog = createReceiveWatchdog({
		intervalMs: currentReceiveSilenceThresholdMs,
		getBytesRead: () => (wedgedForTest ? 0 : (ws._socket?.bytesRead ?? 0)),
		onSilence: () => {
			if (firingFromSupersededInstance('Receive watchdog')) return;
			// Warn-level: if the active sendPing was healthy this watchdog should not have fired,
			// so it is a signal that something is wrong upstream (event-loop stall, keepalive timer
			// misbehaving, peer accepting bytes but not progressing the protocol). Surface it so
			// operators have something to grep for.
			const dbContext = databaseName ? ` (db: "${databaseName}")` : '';
			const direction = options.url ? 'no activity from' : 'no ping from';
			const fireDetail = recordFireForLog('receive-watchdog');
			logger.warn?.(
				`Receive watchdog: ${direction} ${remoteNodeName}${dbContext} for ${currentReceiveSilenceThresholdMs()}ms — terminating connection and reconnecting — ${fireDetail}`
			);
			// On the client (subscription) side drive recovery through the connection so it does not depend
			// on terminate() propagating a 'close' (an open-but-idle socket may never emit one). A
			// server-accepted connection has no connection object to reconnect — the remote client
			// reconnects — so just terminate. See harper-pro#420.
			if (options.connection) options.connection.forceReconnect();
			else ws.terminate();
		},
	});
	// Guards the window the receive watchdog cannot: while the socket is paused for back-pressure the
	// byte watchdog is stopped (bytesRead frozen) and the sendPing is exempt, so a leg that dies
	// mid-pause has no recovery driver. This one keys off consumer progress instead and is armed only
	// while paused (addPauseReason → reset, removePauseReason → stop). Same recovery as above. (harper-pro#466)
	pauseStallWatchdog = createPauseStallWatchdog({
		thresholdMs: PAUSE_STALL_THRESHOLD_MS,
		getProgress: () => consumerProgress,
		onStall: () => {
			if (firingFromSupersededInstance('Pause-stall watchdog')) return;
			const dbContext = databaseName ? ` (db: "${databaseName}")` : '';
			const fireDetail = recordFireForLog('pause-stall');
			logger.warn?.(
				`Receive watchdog: no consumer progress from ${remoteNodeName}${dbContext} for ${PAUSE_STALL_THRESHOLD_MS}ms while paused for back-pressure — terminating connection and reconnecting — ${fireDetail}`
			);
			if (options.connection) options.connection.forceReconnect();
			else ws.terminate();
		},
	});
	// Re-arm the byte watchdog on observed frame activity — but NOT while the socket is paused for
	// back-pressure. The 'message'/'ping'/'pong' handlers call this on every frame; without the guard a
	// frame delivered around a pause boundary could re-arm the byte watchdog after addPauseReason stopped
	// it, and since `ws.pause()` freezes `bytesRead` it would then spuriously fire `forceReconnect` after
	// PING_TIMEOUT on a healthy paused leg — breaking the "exactly one of {receiveWatchdog,
	// pauseStallWatchdog} armed while paused" invariant. While paused the pause-stall watchdog is the
	// liveness guard; removePauseReason re-arms the byte watchdog on resume. (harper-pro#466 review)
	const resetPingTimer = () => {
		lastReceivedTime = Date.now();
		if (residencySender && !connectionSuperseded()) residencySender.touch(lastReceivedTime);
		if (pauseReasons === 0) receiveWatchdog?.reset();
	};
	resetPingTimer();
	// Copy-progress watchdog: the byte-level receiveWatchdog above can't catch a base copy that stalls
	// while the socket stays ping-alive — keepalive pings keep `bytesRead` advancing, so it never fires
	// (a customer's 5.1.7 deploy wedge, harper-pro#453: follower parked connected:true, status "Receiving",
	// version frozen,
	// while the connected:false wedge-reconcile and this byte watchdog both pass it by). This watchdog is
	// keyed on copy app-frame progress instead, so pings can't suppress it. Armed only while in copy mode
	// (reset on COPY_START and on each in-copy 'message'; stopped on copy finish / pause). On a stall it
	// forces the same close-independent reconnect, which restarts the copy from the leader. (harper-pro#453)
	// blobTimeout (REPLICATION_BLOBTIMEOUT) defaults to 900000 and is shared with blobsTimer; guard
	// against a misconfigured 0/negative that would otherwise forceReconnect in a tight loop.
	const effectiveBlobTimeoutMs = blobTimeout > 0 ? blobTimeout : 900000;
	copyProgressWatchdog = createReceiveWatchdog({
		intervalMs: effectiveBlobTimeoutMs,
		getBytesRead: () => copyProgressFrames,
		// ws.pause() freezes bytesRead, but addPauseReason stops this watchdog, so a frozen sample
		// at check time always means a silent peer, never local back-pressure. (harper-pro#697)
		getTransportActivity: () => ws._socket?.bytesRead,
		// Two ping cycles: long enough for a live peer's fresh pong, far below blobTimeout.
		confirmIntervalMs: Math.max(PING_INTERVAL * 2, 1000),
		onTransportUnobservable: () =>
			logger.debug?.(
				connectionId,
				'copy-progress watchdog cannot observe socket byte activity; standing down in favor of the byte-silence watchdogs'
			),
		onSilence: () => {
			if (firingFromSupersededInstance('Copy-progress watchdog')) return;
			if (!inCopyMode || copyCompleteReceived) return; // only act on an actively-receiving, stalled copy
			const dbContext = databaseName ? ` (db: "${databaseName}")` : '';
			const fireDetail = recordFireForLog('copy-progress');
			logger.warn?.(
				`Copy-progress watchdog: no base-copy progress from ${remoteNodeName}${dbContext} for ${effectiveBlobTimeoutMs}ms (and through a ${Math.max(PING_INTERVAL * 2, 1000)}ms confirmation) while peer bytes kept arriving — terminating connection and reconnecting to restart the copy (harper-pro#453) — ${fireDetail}`
			);
			if (options.connection) options.connection.forceReconnect();
			else ws.terminate();
		},
	});
	// Blob-gap watchdog: a connection whose `hasBlobGap` latched keeps flowing frames and answering
	// pings, so neither the byte watchdog nor the copy-progress watchdog above ever notices it — yet
	// its durable cursors are pinned and only a reconnect (which re-streams the gapped blob) can heal
	// it. Bound that state to blobTimeout instead of waiting for an unrelated reconnect (#683).
	// Tunable separately from blobTimeout: the copy cursor now banks up to the gap (#699), so a
	// shorter cycle retries the gapped blob sooner without also shortening blob stream timeouts.
	const blobGapReconnectMs = Math.max(
		positiveMsOr(env.get('replication_blobGapReconnectMs'), effectiveBlobTimeoutMs),
		1000
	);
	blobGapReconnectTimer = createBlobGapReconnectTimer({
		timeoutMs: blobGapReconnectMs,
		onGapHeld: () => {
			// The repeating fire must die with ownership, not just with 'close': the forced reconnect's
			// teardown of THIS socket is best-effort and may never fire 'close' (#420), and a zombie
			// closure re-firing every cycle would terminate each healthy replacement mid-copy.
			if (connectionSuperseded()) {
				blobGapReconnectTimer?.stop();
				return;
			}
			const dbContext = databaseName ? ` (db: "${databaseName}")` : '';
			const fireDetail = recordFireForLog('blob-gap');
			logger.warn?.(
				`Blob-gap watchdog: a blob gap from ${remoteNodeName}${dbContext} has pinned the resume cursor for ${blobGapReconnectMs}ms while connected — terminating connection and reconnecting to re-stream the gapped blob (harper-pro#683) — ${fireDetail}`
			);
			if (options.connection) options.connection.forceReconnect();
			else ws.terminate();
		},
	});
	// The stuck-state detail is logged inline because the forced reconnect immediately clears it, and it is
	// the only record of WHY finalization never completed.
	copyFinalizeWatchdog = createCopyFinalizeWatchdog({
		// Widens with the flush bound. A fixed threshold would force-reconnect at 1x while the escalation was
		// still waiting out a slow-but-honest flush at 2x or 4x, so the escalation could never take effect.
		thresholdMs: () =>
			COPY_FINALIZE_TIMEOUT *
			2 ** Math.min(copyFlushTimeoutsByDatabase.get(databaseName) ?? 0, COPY_FLUSH_BOUND_MAX_DOUBLINGS),
		getProgress: () => copyFinalizeProgress,
		onStall: () => {
			// Finalization may have completed between the last arm and this fire; a finished copy must not be
			// reconnected out from under itself.
			if (supersededOrClosed() || !inCopyMode || !copyCompleteReceived) return;
			const dbContext = databaseName ? ` (db: "${databaseName}")` : '';
			const fireDetail = recordFireForLog('copy-finalize');
			logger.error?.(
				`Copy-finalization watchdog: base copy from ${remoteNodeName}${dbContext} received COPY_COMPLETE but did not finalize within ${COPY_FINALIZE_TIMEOUT}ms — this node stays in copy mode and can never become available; terminating connection and reconnecting to resume the copy — stuck on {outstandingCommits: ${outstandingCommits}, outstandingBlobs: ${outstandingBlobsToFinish.length}, blobGap: ${hasBlobGap}, copyFlushInFlight: ${copyFlushInFlight}, pendingCopyCursor: ${pendingCopyCursor != null}} — ${fireDetail}`
			);
			if (options.connection) options.connection.forceReconnect();
			else ws.terminate();
		},
	});
	subscriptionSetupWatchdog = createSubscriptionSetupWatchdog({
		timeoutMs: () => subscriptionSetupTimeoutMs,
		onTimeout: () => {
			if (firingFromSupersededInstance('Subscription-setup watchdog')) return;
			if (wsClosed || inCopyMode) return;
			pendingSubscriptionSetupRequestId = undefined;
			const dbContext = databaseName ? ` (db: "${databaseName}")` : '';
			const fireDetail = recordFireForLog('subscription-setup');
			logger.warn?.(
				`Subscription-setup watchdog: no application response from ${remoteNodeName}${dbContext} for ${subscriptionSetupTimeoutMs}ms while transport remained connected — reconnecting from the durable cursor (harper-pro#642) — ${fireDetail}`
			);
			if (options.connection) options.connection.forceReconnect();
			else ws.terminate();
		},
	});
	ws._socket?.setMaxListeners(200); // we should allow a lot of drain listeners for concurrent blob streams
	let ratioOfBackPressureTime = 0;
	let lastBackPressureCheck = 0;
	let isPausedForBackPressure = false;
	const BACK_PRESSURE_INTERVAL = 30_000;
	function updateBackPressureRatio() {
		// we only want to track/record backpressure for sending data for incoming subscriptions
		if (activeNodeSubscriptions?.length > 0) {
			const now = performance.now();
			const durationSinceCheck = now - lastBackPressureCheck;
			// calculate the running average ratio of back-pressure time, logarithmically decaying towards 1 if paused, towards 0 if not paused
			ratioOfBackPressureTime =
				(ratioOfBackPressureTime * BACK_PRESSURE_INTERVAL + (isPausedForBackPressure ? durationSinceCheck : 0)) /
				(BACK_PRESSURE_INTERVAL + durationSinceCheck);
			if (replicationSharedStatus) replicationSharedStatus[BACK_PRESSURE_RATIO_POSITION] = ratioOfBackPressureTime;
			lastBackPressureCheck = now;
		}
	}
	const backPressureInterval = setInterval(updateBackPressureRatio, BACK_PRESSURE_INTERVAL).unref();
	function getSharedStatus() {
		if (!remoteNodeName || !databaseName || !auditStore) {
			return;
		}
		if (!replicationSharedStatus) {
			replicationSharedStatus = getReplicationSharedStatus(auditStore, databaseName, remoteNodeName);
			// Make the buffer available to the connection's lifecycle methods (close/forceReconnect) so they
			// can record DOWN/error without re-resolving auditStore. See W1 (harper-pro#431).
			if (options.connection) options.connection.sharedStatus = replicationSharedStatus;
			if (options.connection?.nodeSubscriptions !== undefined && !connectionSuperseded())
				options.connection.copyStall?.attachStatus(replicationSharedStatus);
			publishPeerCertifiesFloors(replicationSharedStatus);
		}
		return replicationSharedStatus;
	}
	/**
	 * Only this node's direct subscription link to the peer owns the slot: it is the socket that receives the
	 * peer's certificates. A retrieval socket, an inbound socket and a failover subscription that reaches another
	 * node's data through this peer share the peer's buffer and must neither set nor clear it.
	 */
	const ownsPeerCertifiesFloorsSlot = () =>
		peerCapabilitiesLearned && options.connection?.nodeSubscriptions?.[0]?.name === remoteNodeName;
	function publishPeerCertifiesFloors(status: Float64Array) {
		if (instanceRetired || !ownsPeerCertifiesFloorsSlot()) return;
		status[PEER_CERTIFIES_FLOORS_POSITION] = peerCertifiesCheckpointFloors(peerCapabilities)
			? 2
			: peerSupportsOriginFloors(peerCapabilities)
				? 1
				: 0;
	}
	// A record its route owed that this node will not apply is a hole in that origin's stream. The record-lock
	// poison entry is persisted BEFORE the drop completes, and the route hole mark is queued for `[seq, peer]`;
	// a store that cannot take the poison row holds the frame instead of advancing the cursor over an unrecorded hole.
	// One closure per connection, not per frame: an ordinary frame never touches it.
	async function recordReplicationHole(
		originId: number | undefined,
		tableName: string,
		reason: string,
		lossKey = Date.now(),
		// false where holding would re-deliver the same unrecoverable record forever (a blob its source cannot send)
		holdSharded = true
	) {
		if (holdSharded && admittedLayout && tables?.[tableName]?.residency) {
			wsClosed = true;
			close(1011, 'Sharded record was not applied; recovery cursor held: ' + reason);
			return false;
		}
		const origin = getNodeNameForId(auditStore, originId, true);
		const pass = copyPassToken;
		const premarked: number[] = [];
		try {
			const { auditStore: databaseAuditStore, dbisDB } = getDatabaseStores();
			const store = auditStore ?? databaseAuditStore;
			// an origin this node cannot name could be any it knows
			const lost =
				originId !== undefined
					? [originId]
					: [0, ...Object.values(exportIdMapping(store)).filter((id): id is number => typeof id === 'number')];
			// in memory before any await, so an update committing meanwhile takes no floor for it (dropHoledFloors)
			if (!projectionCopy)
				for (const lostId of lost) {
					const calls = holedOrigins.has(lostId) ? provisionalHoles.get(lostId) : 0;
					if (calls === undefined) continue;
					holedOrigins.set(lostId, undefined);
					provisionalHoles.set(lostId, calls + 1);
					premarked.push(lostId);
				}
			await poisonRecordLockPair(databaseName, origin ?? `node#${originId}`, tableName, reason);
			// nothing bounded can replay the dropped record, so no checkpoint may certify this origin here again
			if (projectionCopy) {
				// a projection's end_txn names no route, so its hole is a copy bound no route start passes, durable
				// before the frame moves on and so before the projection can complete; at any level, so a later engine
				// that certifies still refuses it, and for a pass this socket has since replaced too, whose replacement
				// may resume past the record
				if (copyApplyActive()) {
					const prior = holesByPass.get(pass);
					const hole = {
						revision: (prior?.revision ?? 0) + 1,
						origins: new Set([...(prior?.origins ?? []), ...lost]),
						lossKey: Math.max(prior?.lossKey ?? 0, lossKey),
						slot: undefined as (string | number)[] | undefined,
					};
					await persistCopyHole(
						dbisDB,
						ownCopyPeerId(),
						store?.rootStore,
						pass,
						hole.revision,
						hole.origins,
						hole.lossKey,
						prior?.slot
					);
					hole.slot = [HOLE_ROW, pass, hole.revision, hole.lossKey];
					holesByPass.set(pass, hole);
					// once per newly holed origin, not per dropped record: an excluded table drops every record it has
					if (hole.origins.size > (prior?.origins.size ?? 0))
						logger.warn?.(
							connectionId,
							`Sharding projection of ${databaseName} from ${remoteNodeName} dropped a record of ${tableName} (${reason}); checkpoint admission is void for ${copyHoleOriginNames(store, hole.origins).join(', ')} (cluster_status sharding.${databaseName}.checkpointHoles). Rebuilding or replacing this node fills it (drain its unreplicated writes, remove_node it on its peers, add_node an empty node under a new name), but a multi-shard database admits no checkpoint across shards yet (tracked separately), so that restores no admission today`
						);
				}
			} else {
				const routeId = routeRowId();
				const nodes = routeId !== undefined ? readDbisCursorSync(dbisDB, 'seq', routeId)?.nodes : undefined;
				for (const lostId of lost) {
					const existingGen = nodes?.find?.((state: any) => state?.id === lostId)?.originGeneration;
					const gen = typeof existingGen === 'string' ? existingGen : undefined;
					holedOrigins.set(lostId, gen);
					provisionalHoles.delete(lostId);
					pendingRouteState.hole(lostId, gen);
				}
				flushRouteState();
			}
			// The connection can close during the write; the caller must not keep applying frames then.
			return !wsClosed;
		} catch (error) {
			// the frame is held and replayed, so the hole this call assumed is not one
			// unless another call still holds it or it became durable meanwhile
			for (const lostId of premarked) {
				const calls = provisionalHoles.get(lostId);
				if (calls === undefined) continue;
				if (calls > 1) provisionalHoles.set(lostId, calls - 1);
				else {
					provisionalHoles.delete(lostId);
					holedOrigins.delete(lostId);
				}
			}
			logger.error?.(connectionId, 'could not record a replication hole for record locks; holding', error);
			wsClosed = true;
			close(1011, 'could not record a replication hole; reconnecting');
			return false;
		}
	}
	// A record its route never owed (a table it filters, a local-only record): a correct sender skips it and advances
	// the cursor, so dropping it is no checkpoint hole. Record locks still cannot vouch for the pair.
	async function recordUnowedDrop(originId: number | undefined, tableName: string, reason: string) {
		if (admittedLayout && tables?.[tableName]?.residency) {
			wsClosed = true;
			close(1011, 'Sharded record was not applied; recovery cursor held: ' + reason);
			return false;
		}
		try {
			const origin = getNodeNameForId(auditStore, originId, true);
			await poisonRecordLockPair(databaseName, origin ?? `node#${originId}`, tableName, reason);
			return !wsClosed;
		} catch (error) {
			logger.error?.(connectionId, 'could not record a dropped record for record locks; holding', error);
			wsClosed = true;
			close(1011, 'could not record a dropped record; reconnecting');
			return false;
		}
	}
	// Both sides of every link write it: the record-lock owner reads the peer's answer from shared
	// memory because an inbound-only peer's socket may live on another thread. Re-run once the
	// database's audit store is known, since the inbound side learns the database after the bag.
	function recordPeerLockCapabilityFromHandshake() {
		if (!peerCapabilitiesLearned) return;
		const status = getSharedStatus();
		if (status) {
			recordPeerLockCapability(status, peerSupportsRecordLocks(peerCapabilities));
			recordPeerLockLevel(status, peerCapabilities.recordLocks);
			publishPeerCertifiesFloors(status);
		}
	}
	let schemaUpdateListener, dbRemovalListener, dropRecordedListener;
	const tableDecoders = [];
	// The declaration to judge a send by. The live map wins: a drop removes the entry and a recreate
	// replaces the object, so a cached class can outlive both. A connection that never resolved its
	// database keeps the cached one instead, since treating that as "dropped" would stop replication
	// rather than protect anything.
	const liveDeclaration = (cached: any, tableName: string) => (tables ? tables[tableName] : cached);
	let receivingDataFromNodeNames;
	const residencyMap = [];
	const sentResidencyLists = [];
	const receivedResidencyLists = new Map<number, any>();
	const receivedResidencyMaps = new Map<string, ResidencyMapSnapshot>();
	const referenceSnapshots = new WeakMap<object, ResidencyMapSnapshot>();
	const sentResidencyMaps = new Map<string, string>();
	let receiverMembership: typeof server.shards;
	let receiverShardKnown = false;
	let peerExplicitlyUnsharded = false;
	let peerShardAnnounced = false;
	let announcedPeerShard: unknown;
	let peerShardingStarts: unknown;
	let peerShardingCertificate: unknown;
	let restrictedOrigins = false;
	let directShardingOriginId: number | undefined;
	let shardingAdmissionDirty = true;
	let admissionMembership: unknown;
	let admissionConfiguration: unknown;
	let admittedLayout: string | undefined;
	// Only "no table declares a policy" is cached: gaining one comes with an updateTable event (the listener
	// below) or a structure message, while losing one (a drop) leaves the cache correct.
	let declaresNoResidency = false;
	function databaseDeclaresResidency(): boolean {
		if (declaresNoResidency) return false;
		const current = databases[databaseName];
		for (const name in current) if (current[name].residency) return true;
		declaresNoResidency = current !== undefined;
		return false;
	}
	// Shard maps cannot be deleted or cleared (Table.ts refuses both), so a seen map is latched. A database
	// with no declared table skips the native map read that would otherwise run on every received frame.
	let mapSeen = false;
	function residencyMapInstalled(): boolean {
		return mapSeen || (databaseDeclaresResidency() && (mapSeen = !!readResidencyMap(databaseName)));
	}
	function refreshShardingAdmission() {
		const configuration = admittedLayout ? getResidencyConfiguration() : undefined;
		if (!shardingAdmissionDirty && admissionMembership === server.nodes && admissionConfiguration === configuration)
			return admittedLayout;
		const layout = shardingSourceAgreement(databaseName);
		admittedLayout = layout;
		admissionMembership = server.nodes;
		admissionConfiguration = layout ? getResidencyConfiguration() : undefined;
		shardingAdmissionDirty = false;
		const peerShard = residencyIdentityBound ? agreedPeerShard(remoteNodeName, announcedPeerShard) : undefined;
		directShardingOriginId = layout && auditStore ? getIdOfRemoteNode(remoteNodeName, auditStore) : undefined;
		restrictedOrigins =
			!!layout && !admitsShardedCopy(layout, getResidencyConfiguration().shard, peerShard, peerShardingCertificate);
		if (ownsPeerCertifiesFloorsSlot() && !connectionSuperseded()) {
			const status = getSharedStatus();
			if (status) publishShardingCertificate(status, peerShard, peerShardingCertificate);
		}
		return layout;
	}
	function refuseShardingSource(origin: string, copying = false) {
		recordShardingWait(databaseName, origin, true);
		// a refusal on a live incremental stream is not a stuck copy
		if (copying || inCopyMode)
			noteCopyStall((tracker) => tracker.noteRefusal(copying ? STUCK_COPY_OWNER_REFUSED : STUCK_COPY_ORIGIN_REFUSED));
		wsClosed = true;
		close(
			1011,
			copying ? OWNED_SLOTS_COPY_REFUSAL : `Sharded origin ${origin} requires its origin or a complete co-owner`
		);
	}
	function admitsIncomingOrigins(value: unknown): boolean {
		if (!restrictedOrigins || value == null) return true;
		for (const name of Object.keys(value))
			if (name !== remoteNodeName) {
				refuseShardingSource(name);
				return false;
			}
		return true;
	}
	const sendResidencyReference = (value, id) => ws.send(encode([RESIDENCY_LIST, value, id]));
	const slotWireReferences = new ResidencyWireReferences();
	const MAX_OUTSTANDING_COMMITS = env.get(CONFIG_PARAMS.REPLICATION_RECORDCONCURRENCY) ?? 150; // maximum before requesting that other nodes pause
	const MAX_OUTSTANDING_BLOBS_BEING_SENT = env.get(CONFIG_PARAMS.REPLICATION_BLOBCONCURRENCY) ?? 5;
	let outstandingCommits = 0;
	const recordRequestTables = new Map<
		number,
		{
			name: string;
			table: any;
			typedLength: number;
			structureLength: number;
			schemaVersion: number;
			schemaDefined: boolean;
		}
	>();
	let commitBacklogPaused = false;
	// Wall-clock at which the current back-pressure pause began (0 when not paused). Used to discount the
	// paused interval from the blob-stream timeout: while paused no chunks are processed so every in-flight
	// stream's `lastChunk` freezes, and counting that time against `blobTimeout` would spuriously destroy a
	// healthy transfer (harper-pro#368). The blobsTimer adds the *ongoing* pause duration in its check, and
	// `removePauseReason` shifts each stream's `lastChunk` forward by the *total* paused duration on resume.
	let pauseStartTime = 0;
	function addPauseReason(): void {
		if (pauseReasons === 0) {
			ws.pause();
			pauseStartTime = Date.now();
			subscriptionSetupWatchdog?.pause();
			// Suspend the receive watchdog while the socket is intentionally paused — `bytesRead`
			// is frozen by `ws.pause()` so the byte check cannot tell legitimate backpressure
			// from peer silence, and firing here would terminate a healthy mid-ingest connection.
			receiveWatchdog?.stop();
			// Hand liveness off to the pause-stall watchdog for the paused window: the byte watchdog is now
			// blind, but a leg can still die mid-pause, so guard it by consumer progress instead (harper-pro#466).
			pauseStallWatchdog?.reset();
			// Same reasoning for the copy-progress watchdog: paused means no 'message' frames arrive, so
			// `copyProgressFrames` legitimately freezes — don't count backpressure as a copy stall (#453).
			copyProgressWatchdog?.stop();
		}
		pauseReasons++;
	}
	function removePauseReason(): void {
		if (pauseReasons === 0) return;
		pauseReasons--;
		if (pauseReasons === 0) {
			ws.resume();
			subscriptionSetupWatchdog?.resume();
			// Resuming: the byte watchdog can see the socket again, so retire the pause-stall watchdog and
			// restart the silence window from the resume point — we deliberately do not penalize the
			// connection for the time it spent paused.
			pauseStallWatchdog?.stop();
			receiveWatchdog?.reset();
			// Restart the copy-progress window too, but only while still copying (#453).
			if (inCopyMode && !copyCompleteReceived) copyProgressWatchdog?.reset();
			// Same reasoning for in-flight blob streams: while paused we stop reading the socket, so no
			// blob chunks are processed and each stream's `lastChunk` clock goes stale even though the
			// transfer is perfectly healthy. The blobsTimer below would then count the paused interval
			// against blobTimeout and spuriously destroy a live stream — observed as a swallowed "Blob save
			// failed" during post-restart catch-up, the root-cause trigger of the soak-rolling-restarts
			// record loss (harper-pro#368). Shift each stream's `lastChunk` forward by EXACTLY the paused
			// duration so only time spent *not* paused counts toward the timeout — and, crucially, so genuine
			// pre-pause idle time is preserved (resetting to `now` would let repeated pause/resume churn keep
			// a truly stuck stream alive forever). A genuinely stuck local blob write still times out: its
			// clock keeps advancing across resumes since the shift only credits actual paused time.
			refreshBlobStreamsOnResume(blobsInFlight, Date.now() - pauseStartTime);
		}
	}
	let auditSubscription;
	let activeNodeSubscriptions;
	let updateSendingSubscription: ((data: any) => void) | undefined;
	// undefined = not yet computed; null = nothing blocked; Map = table name -> why it is dropped.
	let receiveBlockedTables: Map<string, string> | null | undefined;
	// Discarded on a table replacement, or a pre-fix sender keeps writing into a table that has left
	// the live map for the life of the socket. Per connection: the receive path also runs on
	// inbound-only sockets, which never reach the sender-side listener below.
	const blockedTablesInvalidator = onUpdatedTable((table) => {
		if (!databaseName || table?.databaseName === databaseName) {
			receiveBlockedTables = undefined;
			shardingAdmissionDirty = true;
			declaresNoResidency = false;
			if (
				residencyIdentityBound &&
				admittedLayout &&
				shardingSourceAgreement(databaseName) !== admittedLayout &&
				!wsClosed
			) {
				wsClosed = true;
				close(1011, 'Sharding policy changed; refreshing source agreement');
			}
		}
	});
	ws.on('close', () => blockedTablesInvalidator.remove());
	let remoteShortIdToLocalId: Map<number, number>;
	let mintedOrigins = 0;
	/**
	 * The local id for a sender's origin id. A sender that predates naming its unnamed origins sends rows whose
	 * origin has no name in its map (harper-pro#1235); this mints the name an upgraded sender would send, so
	 * the row applies under the same identity either way.
	 */
	function translateOrigin(remoteId: number): number | undefined {
		// no map yet means the sender broke protocol, not that the origin is unnamed
		if (!remoteShortIdToLocalId) return undefined;
		const known = remoteShortIdToLocalId.get(remoteId);
		if (known !== undefined) return known;
		if (!auditStore || !remoteNodeName || !(Number.isSafeInteger(remoteId) && remoteId > 0)) return undefined;
		if (SKIP_ORIGIN_NAMING_FOR_TEST) throw new Error(`No node name mapped for origin id ${remoteId}`);
		const name = unnamedOriginName(remoteNodeName, remoteId);
		// only new names count, so a reconnect does not spend the cap on the ones minted before it
		if (exportIdMapping(auditStore)[name] === undefined) {
			if (mintedOrigins >= MAX_MINTED_ORIGINS_PER_CONNECTION) return undefined;
			mintedOrigins++;
		}
		const localId = getIdOfRemoteNode(name, auditStore);
		remoteShortIdToLocalId.set(remoteId, localId);
		logger.warn?.(
			connectionId,
			`${remoteNodeName} sent ${databaseName} records from origin id ${remoteId}, which has no name there; applying them as origin ${name}`
		);
		return localId;
	}
	let wakeSender: (() => void) | undefined;
	let lastFloorCaptureAt = 0;
	let certifiedFloors: Map<string, number> | undefined;
	let certifiedGenerations: Map<string, string | undefined> | undefined;
	const lastSentBareFloorCursors = new Map<string, number>();
	// Serialize message handling so that async backpressure inside onWSMessage doesn't allow
	// the WS library to start processing the next frame before the current one is fully decoded.
	// Without serialization, awaiting inside the handler would let concurrent message handlers
	// share the consumer queue and defeat the per-record backpressure below.
	let messageProcessing: Promise<void> = Promise.resolve();
	const stopShardingRecoveryWatch = onShardingRecoveryChange((database) => {
		if (database !== databaseName || wsClosed || !residencyIdentityBound) return;
		wsClosed = true;
		close(1011, 'Sharding completeness changed; refreshing source agreement');
	});
	ws.on('close', stopShardingRecoveryWatch);
	const stopShardingConfigurationWatch = onShardingConfigurationChange(() => {
		if (wsClosed || !residencyIdentityBound) return;
		wsClosed = true;
		residencySender?.close();
		close(1011, 'Sharding configuration changed; refreshing peer agreement');
	});
	// Anything this closure persists (copy cursors, their removal) or forces (the blob-gap
	// watchdog's reconnect) after losing ownership would act against the replacement's state.
	const connectionSuperseded = () => isConnectionSuperseded(wsClosed, options.connection, ws);
	// The clone's sync monitor runs on the main thread and names this in place of "no data received yet". Only
	// during an attempt: nothing else reads it, and the text already went to the log above. This thread's env var
	// outlives the attempt; the marker does not.
	function reportCloneCopyFailure(error: unknown) {
		if (!options.isSubscriptionConnection || !cloneAttemptSource()) return;
		postCloneCopyFailure({ database: databaseName, message: copyFailureText(error) });
	}
	function noteCopyStall(note: (tracker: CopyStallTracker) => StuckCopyTransition | undefined) {
		const connection = options.connection;
		if (!connection?.copyStall || connection.nodeSubscriptions === undefined || connectionSuperseded()) return;
		connection.reportStuckCopy(note(connection.copyStall));
	}
	function writeCopyCursor(nodeId: number, cursor: any) {
		const dbisDB = getDatabaseStores().dbisDB;
		if (projectionCopy || !dbisDB) return;
		const persisted = dbisDB.put([Symbol.for('copyCursor'), nodeId], cursor);
		const credit = () => noteCopyStall((tracker) => tracker.noteCursorPersisted(copyStartKey(cursor, encode)));
		if (persisted?.then)
			persisted.then(credit, (error: unknown) =>
				logger.warn?.(connectionId, 'failed to persist the copy cursor', error)
			);
		else credit();
	}
	async function removeFinishedCopyCursor(nodeId: number) {
		const dbisDB = getDatabaseStores().dbisDB;
		if (!dbisDB?.remove) return;
		await dbisDB.remove([Symbol.for('copyCursor'), nodeId]);
		noteCopyStall((tracker) => tracker.noteDurableProgress());
	}
	// Receive-side resume-cursor durability watermark. A record is "fully durable" only once it is
	// committed AND its blob (and all earlier blobs) have finished saving; the persisted replication
	// resume cursor must never advance past that point. We track this with an ASYNC watermark rather
	// than blocking the apply loop on blobs:
	//   - `committedSequence` = the highest sequence id from an end_txn event the apply loop has
	//     committed so far. Commit == visibility; this advances synchronously in onCommit.
	//   - `lastDurableSequenceId` = the durable watermark = the highest committed sequence whose blobs
	//     (and all earlier ones) are durably saved. It is what we persist as the resume cursor.
	// The watermark advances to `committedSequence` only when there is no in-flight blob AND no gap:
	// in onCommit when `outstandingBlobsToFinish` is empty, and in the blob save `.finally` (success
	// path) when the last in-flight blob drains. Because the cursor only ever advances to a sequence
	// whose blobs are all durable, a crash/restart resumes from the watermark and re-streams — and
	// re-saves — any record whose blob wasn't durable; nothing is lost.
	// `hasBlobGap` is set when a blob save FAILS (see receiveBlobs); from then on the watermark holds
	// (the advance is gated on `!hasBlobGap`) until a reconnect re-streams the disrupted blob.
	// This design removes the synchronous `await Promise.all(outstandingBlobsToFinish)` that used to
	// run inside onCommit, which (combined with receive backpressure pausing the WS, and thus the
	// BLOB_CHUNK frames those blobs need) produced a circular wait / permanent deadlock during
	// catch-up. The apply loop now never blocks on blobs; the cursor simply lags within the bounded
	// in-flight window (sender caps concurrent blobs at MAX_OUTSTANDING_BLOBS_BEING_SENT) and holds on
	// a gap. See onCommit, the blob save `.finally`, and the sequence-update branches.
	let hasBlobGap = false;
	let lastDurableSequenceId = 0;
	let committedSequence = 0;
	function creditDurableProgress() {
		// Copy-apply rows are not durable until the copy's final flush, so they are not progress yet.
		if (!projectionCopy && !(copyApplyActive() && inCopyMode) && !supersededOrClosed())
			options.connection?.onDurableProgress?.(lastDurableSequenceId);
	}
	function advanceDurableWatermark() {
		lastDurableSequenceId = committedSequence;
		creditDurableProgress();
		if (heldConfirmationMarkerAck) acknowledgeConfirmationMarker(heldConfirmationMarkerAck);
	}
	/** From an empty sequence update's onCommit, which runs after every frame received before the marker committed. */
	function acknowledgeConfirmationMarker(marker: number) {
		if (markersWithheldRoutes.has(`${remoteNodeName}/${databaseName}`) || wsClosed || connectionSuperseded()) return;
		if (cursorBlockedByBlob()) {
			if (marker > heldConfirmationMarkerAck) heldConfirmationMarkerAck = marker;
			return;
		}
		try {
			ws.send(encode([CONFIRMATION_MARKER_ACK, marker]));
			heldConfirmationMarkerAck = 0;
		} catch (error) {
			if (marker > heldConfirmationMarkerAck) heldConfirmationMarkerAck = marker;
			logger.debug?.(connectionId, 'could not acknowledge a confirmation marker', error);
		}
	}
	function queueCommitConfirmation(sequence: number) {
		if (projectionCopy || !sequence || connectionSuperseded()) return;
		if (!lastSequenceIdCommitted) {
			setTimeout(() => {
				// Never confirm past the durable resume cursor: a record can commit before its blobs.
				const confirmed = Math.min(lastSequenceIdCommitted, lastDurableSequenceId);
				lastSequenceIdCommitted = null;
				if (connectionSuperseded()) return;
				ws.send(encode([COMMITTED_UPDATE, confirmed]));
				logger.trace?.(connectionId, 'sent confirmation of a commit at', confirmed);
			}, COMMITTED_UPDATE_DELAY);
		}
		lastSequenceIdCommitted = Math.max(lastSequenceIdCommitted ?? 0, sequence);
	}
	// Blob-divergence escalation (harper-pro#386). Each blob save failure already logs at `error`, but a
	// sustained failing link emits that per-blob spam without a single line naming it as ongoing
	// divergence. Once this connection crosses SUSTAINED_BLOB_FAILURE_THRESHOLD failures we log one
	// escalation line pointing the operator at cluster_status, then stay quiet (the per-blob errors and
	// the metric carry the rest). Connection-scoped so it re-arms on reconnect.
	let blobFailureCount = 0;
	let sustainedBlobFailureLogged = false;
	// The cursor must not advance past a sequence id whose blobs are not yet durable — whether a blob has
	// already failed (`hasBlobGap`) OR is still in flight and might fail. A sequence-update can arrive while
	// a slow blob (e.g. one about to hit the stream timeout) is still saving; advancing on it would push the
	// cursor past a blob that then fails, before `hasBlobGap` is ever set. The data-record onCommit awaits
	// `outstandingBlobsToFinish` before it clamps, so it only needs `hasBlobGap`; the sequence-update sites
	// don't await, so they also gate on outstanding blobs.
	const cursorBlockedByBlob = () => hasBlobGap || outstandingBlobsToFinish.length > 0;
	// Origin progress is held under the durable watermark's blob rule; a copy's anchors wait for the copy to finish.
	let pendingOriginCursors: Map<number, number> | undefined;
	let copyOriginAnchors: Map<string, number> | undefined;
	// A frame's log key is its origin's own log key only on RocksDB, on both ends.
	const recordsOriginCursors = () =>
		STORAGE_IS_ROCKSDB && peerCapabilitiesLearned && peerSupportsOriginCursors(peerCapabilities);
	function noteOriginProgress(originId: number, logKey: number) {
		if (projectionCopy) return;
		pendingOriginCursors ??= new Map();
		if (!(pendingOriginCursors.get(originId) >= logKey)) pendingOriginCursors.set(originId, logKey);
	}
	function takeDurableOriginCursors(): [number, number][] | undefined {
		if (!pendingOriginCursors?.size || cursorBlockedByBlob()) return undefined;
		const cursors = [...pendingOriginCursors];
		pendingOriginCursors.clear();
		return cursors;
	}
	const certifiesOriginFloors = () =>
		STORAGE_IS_ROCKSDB && peerCapabilitiesLearned && peerSupportsOriginFloors(peerCapabilities);
	const certifiesCheckpointFloors = () =>
		STORAGE_IS_ROCKSDB && peerCapabilitiesLearned && peerCertifiesCheckpointFloors(peerCapabilities);
	const supportsCheckpointFloors = () =>
		STORAGE_IS_ROCKSDB &&
		originFloorsDurable((auditStore ?? getDatabaseStores().auditStore)?.rootStore ?? RocksDatabase.prototype);
	const pendingOriginFloors = new PendingOriginFloors();
	let pendingRouteState = new PendingRouteState((event) => scheduleRouteStateVerification(event));
	/** Origins marked partial on this route (`originId -> generation`), cleared only by a copy begun after the mark. */
	let partialMarked = new Map<number, string | undefined>();
	/** Origins with a durable replication hole on this route (`originId -> generation`), preserved across copy-pass restoration. */
	let holedOrigins = new Map<number, string | undefined>();
	/** Holes marked in memory by `recordReplicationHole` calls still writing (`originId -> calls`); a durable mark removes the entry. */
	const provisionalHoles = new Map<number, number>();
	/** Origins revoked on this route (`originId -> generation`), re-asserted if a settled write fails to persist. */
	let revokedOrigins = new Map<number, string | undefined>();
	/** Origins optimistically marked certifiedFrom by the latest subscription request before knowing if the peer copies. */
	const optimisticCertifiedOrigins = new Map<number, { start: number; generation?: string }>();
	let boundSharedRouteSafety: SharedRouteSafetyState | undefined;
	function bindSharedRouteSafety(): void {
		// a closed or replaced socket must not take the route's state from the socket that replaced it
		if (wsClosed || connectionSuperseded()) return;
		// keyed by route, not socket peer: a failover connection reaches another node's route through the same peer,
		// and a socket with no subscription carries no route state to share
		const routeName = options.connection?.nodeSubscriptions?.[0]?.name;
		if (!routeName || !databaseName) return;
		try {
			const { auditStore: dbAuditStore, dbisDB } = getDatabaseStores();
			const store = auditStore ?? dbAuditStore;
			const rootObj = (store?.rootStore ?? (dbisDB as any)?.rootStore ?? dbisDB) as object | undefined;
			if (!rootObj || typeof rootObj !== 'object') return;
			if (boundSharedRouteSafety) return;
			let byRoute = sharedRouteSafetyByDb.get(rootObj);
			if (!byRoute) {
				byRoute = new Map();
				sharedRouteSafetyByDb.set(rootObj, byRoute);
			}
			let shared = byRoute.get(routeName);
			if (!shared) {
				pendingRouteState.retainOnlySafetyMarks();
				shared = {
					pendingRouteState,
					partialMarked,
					holedOrigins,
					revokedOrigins,
					ownerConnectionId: connectionId,
				};
				byRoute.set(routeName, shared);
			} else {
				if (shared.ownerConnectionId !== connectionId) {
					shared.pendingRouteState.retainOnlySafetyMarks();
					shared.ownerConnectionId = connectionId;
				}
				for (const [k, v] of partialMarked) shared.partialMarked.set(k, v);
				for (const [k, v] of holedOrigins) shared.holedOrigins.set(k, v);
				for (const [k, v] of revokedOrigins) shared.revokedOrigins.set(k, v);
				pendingRouteState = shared.pendingRouteState;
				partialMarked = shared.partialMarked;
				holedOrigins = shared.holedOrigins;
				revokedOrigins = shared.revokedOrigins;
			}
			pendingRouteState.setOnSettled((event) => scheduleRouteStateVerification(event));
			boundSharedRouteSafety = shared;
		} catch {
			// Stores not yet initialized; will bind once available.
		}
	}
	let postSeqWriteBarrierInFlight = false;
	let postSeqWriteCheckDeferred = false;
	let postSeqWriteNeedsAnotherPass = false;
	let routeStateRetryTimer: NodeJS.Timeout | undefined;
	ws.once('close', () => {
		clearTimeout(routeStateRetryTimer);
		routeStateRetryTimer = undefined;
		if (!boundSharedRouteSafety || boundSharedRouteSafety.ownerConnectionId === connectionId) {
			pendingRouteState.retainOnlySafetyMarks();
			pendingRouteState.setOnSettled(undefined);
		}
	});
	const nodesOfEventRow = (event: any): any[] | undefined =>
		readDbisCursorSync(getDatabaseStores().dbisDB, 'seq', event.remoteNodeIds[0])?.nodes;
	function verifySettledRouteState(targetEvent?: any): boolean {
		bindSharedRouteSafety();
		if (!pendingRouteState.hasUnverifiedBatches()) return true;
		if (connectionSuperseded() || wsClosed) {
			if (!boundSharedRouteSafety || boundSharedRouteSafety.ownerConnectionId === connectionId) {
				pendingRouteState.retainOnlySafetyMarks();
			}
			return true;
		}
		try {
			return pendingRouteState.verifyPersisted(nodesOfEventRow, targetEvent);
		} catch {
			return false;
		}
	}
	function scheduleRouteStateFlushRetry(): void {
		if (routeStateRetryTimer || wsClosed || connectionSuperseded()) return;
		routeStateRetryTimer = setTimeout(() => {
			routeStateRetryTimer = undefined;
			if (wsClosed || connectionSuperseded()) return;
			if (pendingRouteState.hasPending() && !frameOpen) {
				flushRouteState();
			} else if (pendingRouteState.hasUnverifiedBatches()) {
				enqueuePostSeqWriteBarrier();
			}
		}, 250);
		routeStateRetryTimer.unref?.();
	}
	async function runPostSeqWriteChecks(): Promise<void> {
		if (wsClosed || connectionSuperseded()) {
			if (!boundSharedRouteSafety || boundSharedRouteSafety.ownerConnectionId === connectionId) {
				pendingRouteState.retainOnlySafetyMarks();
			}
			return;
		}
		bindSharedRouteSafety();
		try {
			const routeId = routeRowId();
			if (routeId !== undefined) {
				loadPersistedCopyBounds();
				// a covered start is voided through this route's own end_txn; admission ignores it meanwhile
				for (const node of readDbisCursorSync(getDatabaseStores().dbisDB, 'seq', routeId)?.nodes ?? []) {
					const bound = node && typeof node.id === 'number' ? maxCopiedVersionByOrigin.get(node.id) : undefined;
					if (bound !== undefined) clearCopyBoundedCertification(node.id, bound, { ...node });
				}
			}
		} catch {
			// Ignore transient store lookup errors; retry timer handles unverified route state.
		}
		// a failed check restored its marks: retry them on the timer, so a check that cannot pass never holds the thread
		if (!verifySettledRouteState()) scheduleRouteStateFlushRetry();
		else if (pendingRouteState.hasPending() && !frameOpen) flushRouteState();
		else if (pendingRouteState.hasPending() || pendingRouteState.hasUnverifiedBatches()) scheduleRouteStateFlushRetry();
	}
	function enqueuePostSeqWriteBarrier(): void {
		if (wsClosed || connectionSuperseded()) {
			postSeqWriteCheckDeferred = false;
			if (!boundSharedRouteSafety || boundSharedRouteSafety.ownerConnectionId === connectionId) {
				pendingRouteState.retainOnlySafetyMarks();
			}
			return;
		}
		if (frameOpen) {
			postSeqWriteCheckDeferred = true;
			return;
		}
		postSeqWriteCheckDeferred = false;
		if (postSeqWriteBarrierInFlight) {
			postSeqWriteNeedsAnotherPass = true;
			return;
		}
		if (tableSubscriptionToReplicator?.send && !tableSubscriptionToReplicator?.then) {
			postSeqWriteBarrierInFlight = true;
			postSeqWriteNeedsAnotherPass = false;
			const barrierEvent: any = {
				type: 'end_txn',
				remoteNodeIds: [],
				txnStream,
				async onFailure() {
					postSeqWriteBarrierInFlight = false;
					await runPostSeqWriteChecks();
					return false;
				},
				async onCommit() {
					postSeqWriteBarrierInFlight = false;
					await runPostSeqWriteChecks();
					if (postSeqWriteNeedsAnotherPass) {
						postSeqWriteNeedsAnotherPass = false;
						enqueuePostSeqWriteBarrier();
					}
				},
			};
			if (tableSubscriptionToReplicator.send(barrierEvent) === false) {
				postSeqWriteBarrierInFlight = false;
				afterRefusedSend();
			}
		} else {
			setImmediate(() => void runPostSeqWriteChecks());
		}
	}
	/**
	 * A closed queue refuses an event, so neither its onCommit nor its onFailure runs: the event's marks stay pending and
	 * a cursor removal it carried goes back in line. The cached subscription might not be retired, so the replacement the
	 * database now holds, if any, is taken explicitly, and a placeholder is adopted once it resolves: nothing marks it
	 * retired, so the retries would otherwise keep reading the placeholder.
	 */
	function afterRefusedSend(removalNodeId?: number): void {
		if (closeIfQueueRetired(true)) return;
		const replacement = subscriptionForDatabase(databaseName, dbSubscriptions);
		if (!adoptSubscription(replacement)) return;
		if (replacement.then)
			(replacement as Promise<DatabaseSubscription | undefined>)
				.then((resolved) => {
					if (!resolved?.send || tableSubscriptionToReplicator !== replacement || wsClosed || connectionSuperseded())
						return;
					adoptSubscription(resolved);
				})
				.catch((error) => logger.warn?.(connectionId, 'replacement subscription failed for', databaseName, error));
		if (removalNodeId !== undefined) deferCopyCursorRemoval(removalNodeId);
		else scheduleRouteStateFlushRetry();
	}
	// a session still holding a closed generation's stores reconnects rather than pair them with a newer queue
	function adoptSubscription(subscription: DatabaseSubscription): boolean {
		tableSubscriptionToReplicator = subscription;
		if (subscription.then) return true;
		if (closeIfQueueRetired(true)) return false;
		const held = resolveDatabaseStores(undefined, tables);
		if (databaseSubscriptionClosed(held) || databaseSubscriptionClosed({ auditStore })) {
			closeForRetiredQueue();
			return false;
		}
		auditStore ??= subscription.auditStore;
		return true;
	}
	let closedForRetiredQueue = false;
	function closeIfQueueRetired(checkStores = false): boolean {
		const subscription = tableSubscriptionToReplicator;
		if (!subscription || subscription.then) return false;
		if (!subscription.retired) {
			if (!checkStores || !databaseSubscriptionClosed(subscription)) return false;
			retireDatabaseSubscription(databaseName, subscription, dbSubscriptions);
		}
		closeForRetiredQueue();
		return true;
	}
	function closeForRetiredQueue(): void {
		if (closedForRetiredQueue) return;
		closedForRetiredQueue = true;
		// inbound off before the close, as closeOnInboundMessageError does: queued frames must not apply after it
		wsClosed = true;
		logger.info?.(connectionId, 'the subscription for', databaseName, 'was retired; reconnecting');
		close(1011, `Subscription for database ${databaseName} was retired`);
	}
	function closeIfBoundTo(retired: DatabaseSubscription): void {
		if (retired === tableSubscriptionToReplicator) closeForRetiredQueue();
	}
	function scheduleRouteStateVerification(_event?: any): void {
		enqueuePostSeqWriteBarrier();
	}
	let copyWasResumed = false;
	let copyResumedWithWidening = false;
	let requestIsCopy = false;
	/** The peer's id when the latest request asked it, with no position for it, to answer from its log. */
	let logAnswerAskedOf: number | undefined;
	const holesByPass = new Map<
		string,
		{ revision: number; origins: Set<number>; lossKey: number; slot?: (string | number)[] }
	>();
	/**
	 * Which tables every subscription request on this socket, in every entry the sender could serve, left out: only a
	 * record of one of them was never owed, since a copy or frame names no request or entry and a table redeclared after a
	 * request is still owed by it. While every entry was an explicit list, `names` is their union (everything else was
	 * left out); once one listed exclusions, `names` is what all of them excluded. Undefined until a request is sent.
	 */
	let socketRequestScope: { allowlist: boolean; names: Set<string> } | undefined;
	const requestsLeftOut = (tableName: string) =>
		socketRequestScope !== undefined && socketRequestScope.allowlist !== socketRequestScope.names.has(tableName);
	const foldSentRequestScope = (entries: { replicateByDefault?: boolean; tables: string[] }[]) => {
		for (const { replicateByDefault, tables: listedTables } of entries) {
			if (socketRequestScope && !socketRequestScope.allowlist && socketRequestScope.names.size === 0) return;
			if (replicateByDefault && listedTables.length === 0) {
				socketRequestScope = EVERY_TABLE_REQUESTED;
				return;
			}
			const listed = new Set<string>(listedTables);
			if (!socketRequestScope) socketRequestScope = { allowlist: !replicateByDefault, names: listed };
			else if (!replicateByDefault) {
				if (socketRequestScope.allowlist) for (const name of listed) socketRequestScope.names.add(name);
				else for (const name of listed) socketRequestScope.names.delete(name);
			} else if (socketRequestScope.allowlist) {
				const asked = socketRequestScope.names;
				socketRequestScope = { allowlist: false, names: new Set([...listed].filter((name) => !asked.has(name))) };
			} else {
				for (const name of socketRequestScope.names) if (!listed.has(name)) socketRequestScope.names.delete(name);
			}
		}
	};
	/** Highest audit-less copyApply record version applied per origin, bounding floor-only resume. */
	const maxCopiedVersionByOrigin = new Map<number, number>();
	/**
	 * What this pass reserves, the only bounds its reservation row carries: another pass's reservation is dropped by
	 * that pass's settle, so one copied into this row would outlive it.
	 */
	const passReservedBounds = new Map<number, number>();
	/** The copy fence this pass must commit before it applies a row, and the highest one it has committed. */
	let passFence = 0;
	let committedFence = 0;
	/** What is committed in a `[copyBound, *]` row; a copied row above it waits for `persistCopyBounds`. */
	const committedCopyBounds = new Map<number, number>();
	/** The exact highest version this pass copied per origin, carried in the copy cursor across a resume. */
	const copiedVersionByOrigin = new Map<number, number>();
	/**
	 * Names this attempt's reservation row: an attempt deletes only its own at settle, so an earlier attempt's, which
	 * may cover rows it applied past its saved cursor, stays and keeps voiding the starts it covers.
	 */
	let copyPassToken = '';
	let committedPass: string | undefined;
	let settledPass: string | undefined;
	/**
	 * The lock a node taking a snapshot for a joining node reads to tell this pass from a dead one, released once no
	 * row of the pass can still commit. It finds the pass by its reservation row, so the pass writes one before any
	 * row of it commits.
	 */
	let copyPassHold: CopyPassHold | undefined;
	let copyPassHoldRequired = false;
	let passOwnReservationWritten = true;
	function takeCopyPassHold(pass: string): CopyPassHold | undefined {
		const stores = getDatabaseStores();
		const rootStore = (auditStore ?? stores.auditStore)?.rootStore ?? (stores.dbisDB as any)?.rootStore;
		const lockKey = copyPassLockKey(pass);
		if (typeof rootStore?.tryLock !== 'function' || !rootStore.tryLock(lockKey)) return undefined;
		return { pass, lockKey, rootStore, inFlight: 0, ended: false, released: false };
	}
	function endCopyPassHold(hold: CopyPassHold | undefined): void {
		if (!hold || hold.ended) return;
		hold.ended = true;
		releaseIdleCopyPassHold(hold);
	}
	ws.once('close', () => endCopyPassHold(copyPassHold));
	let lastCopyBoundLoadEpoch = -1;
	let copyBoundPersist: Promise<boolean> | undefined;
	let lastCopyBoundWarnAt = 0;
	function loadPersistedCopyBounds(cursor?: DbisCursor): void {
		if (!supportsCheckpointFloors()) return;
		const { dbisDB } = getDatabaseStores();
		fenceEarlierCopiesOnce((auditStore ?? getDatabaseStores().auditStore)?.rootStore);
		// a reservation counts as committed only for its own pass, which a later settle may drop
		if (committedPass !== copyPassToken) {
			committedCopyBounds.clear();
			committedPass = copyPassToken;
			lastCopyBoundLoadEpoch = -1;
		}
		// every bound commit bumps the origin-state epoch, so an unchanged epoch means unchanged rows
		const epoch = readOriginStateEpoch((auditStore ?? getDatabaseStores().auditStore)?.rootStore);
		if (!cursor && epoch === lastCopyBoundLoadEpoch) return;
		try {
			mergePersistedCopyBounds(maxCopiedVersionByOrigin, dbisDB, cursor, false);
			// neither a cursor's versions nor another pass's reservation, which its settle drops, count as committed
			if (dbisDB) {
				const committed = readCommittedCopyBounds(dbisDB, ownCopyPeerId(), copyPassToken);
				for (const [originId, bound] of committed) {
					if (!(committedCopyBounds.get(originId)! >= bound)) committedCopyBounds.set(originId, bound);
				}
				lastCopyBoundLoadEpoch = epoch;
			}
		} catch (error) {
			// admission refuses on the same read, and the relay gate certifies nothing; the connection carries on
			const now = Date.now();
			if (now - lastCopyBoundWarnAt >= 60_000) {
				lastCopyBoundWarnAt = now;
				logger.warn?.(connectionId, 'could not read copy bounds for', databaseName, error);
			}
		}
	}
	function ownCopyPeerId(): number {
		const store = auditStore ?? getDatabaseStores().auditStore;
		return copyFromNodeId ?? (remoteNodeName && store ? getIdOfRemoteNode(remoteNodeName, store) : undefined) ?? 0;
	}
	const copyBoundsCommitted = () => {
		if (!passOwnReservationWritten || !(committedFence >= passFence)) return false;
		for (const [originId, bound] of passReservedBounds) {
			if (!(committedCopyBounds.get(originId)! >= bound)) return false;
		}
		return true;
	};
	/**
	 * A copy-applied row's frame key is below the copy start, so reserving the start for every known origin covers the
	 * pass with one commit, the origins it carries no rows for included. A row no committed bound covers waits for it.
	 * A node joining by snapshot in this process leaves its own id out: its join was refused unless the source held no
	 * row of its name, so a row of its origin that a copy brings is one of its own writes, which its log holds. After a
	 * restart, or once a write skips its log, it reserves as any node does.
	 */
	function reserveCopyStartBounds(copyStart: number, fence: number): void {
		if (!(copyStart > 0)) return;
		if (fence > passFence) passFence = fence;
		const store = auditStore ?? getDatabaseStores().auditStore;
		const ids = [0, ...Object.values(store ? exportIdMapping(store) : {})];
		let joined: ReturnType<typeof readSnapshotJoin>;
		try {
			joined = store && readSnapshotJoin(store);
		} catch {
			// an unreadable stamp leaves every origin reserved, as for a node that never joined
		}
		const joinedHere =
			joined?.node === getThisNodeName() &&
			(ownLogProvenWhole(store.rootStore) || (cloneMayProveJoinedDatabases() && !ownLogRevoked(store.rootStore)));
		const ownId = joinedHere ? getThisNodeId(store) : undefined;
		for (const originId of ids) {
			if (typeof originId !== 'number' || originId === ownId) continue;
			if (!(passReservedBounds.get(originId)! >= copyStart)) passReservedBounds.set(originId, copyStart);
			if (!(maxCopiedVersionByOrigin.get(originId)! >= copyStart)) {
				maxCopiedVersionByOrigin.set(originId, copyStart);
				clearCopyBoundedCertification(originId, copyStart);
			}
		}
		void persistCopyBounds();
	}
	/** Commits every reserved bound; one persist runs at a time and later reservations join it. */
	function persistCopyBounds(): Promise<boolean> {
		if (connectionSuperseded() || wsClosed) return Promise.resolve(false);
		// a settled pass applies no more rows; writing again would recreate the reservation its settle dropped
		if (!supportsCheckpointFloors() || copyBoundsCommitted() || settledPass === copyPassToken) {
			return Promise.resolve(true);
		}
		if (copyBoundPersist) return copyBoundPersist;
		const run = (async () => {
			try {
				const { auditStore: dbAuditStore, dbisDB } = getDatabaseStores();
				const store = auditStore ?? dbAuditStore;
				const peerId =
					copyFromNodeId ?? (remoteNodeName && store ? getIdOfRemoteNode(remoteNodeName, store) : undefined) ?? 0;
				while (!copyBoundsCommitted()) {
					if (connectionSuperseded() || wsClosed) return false;
					const reserved = new Map(passReservedBounds);
					const fence = passFence;
					const pass = copyPassToken;
					if (!dbisDB) return false;
					// a reservation with no lock reads as a dead pass, so the pass writes none until it holds its lock
					if (copyPassHoldRequired && copyPassHold?.pass !== pass) {
						copyPassHold = takeCopyPassHold(pass);
						if (!copyPassHold) return false;
					}
					const advanced = await persistMergedCopyBounds(
						dbisDB,
						reserved,
						peerId,
						store?.rootStore ?? (dbisDB as any).rootStore,
						pass,
						fence > 0 ? fence : undefined
					);
					if (advanced) logger.debug?.(connectionId, 'committed copy bounds for', databaseName, reserved);
					if (pass !== copyPassToken || connectionSuperseded() || wsClosed) continue;
					passOwnReservationWritten = true;
					if (fence > committedFence) committedFence = fence;
					loadPersistedCopyBounds();
					for (const [originId, bound] of reserved) {
						if (!(committedCopyBounds.get(originId)! >= bound)) committedCopyBounds.set(originId, bound);
					}
				}
				return !connectionSuperseded() && !wsClosed;
			} catch (error) {
				const now = Date.now();
				if (now - lastCopyBoundWarnAt >= 60_000) {
					lastCopyBoundWarnAt = now;
					logger.warn?.(connectionId, 'could not persist copy bounds for', databaseName, error);
				}
				return false;
			}
		})();
		copyBoundPersist = run;
		void run.finally(() => {
			if (copyBoundPersist === run) copyBoundPersist = undefined;
		});
		return run;
	}
	/**
	 * At the end of a pass whose rows are durable: the exact versions replace the reservation, so a route reconnecting
	 * soon after the copy can certify from just above what was copied rather than above the copy start.
	 */
	async function settlePassCopyBounds(): Promise<boolean> {
		const pass = copyPassToken;
		const passState = currentCopyPass;
		const passId = passState?.passId ?? copyWatermark.currentPass;
		// COPY_START moves the watermark before it mints the token
		const replaced = () =>
			pass !== copyPassToken ||
			passState !== currentCopyPass ||
			passId !== copyWatermark.currentPass ||
			connectionSuperseded() ||
			wsClosed;
		if (replaced()) return false;
		// every copied row was applied behind a committed bound, so settling writes no reservation; one already in
		// flight lands first, or it would recreate the reservation this drops
		if (copyBoundPersist && !(await copyBoundPersist)) return false;
		if (replaced()) return false;
		if (!supportsCheckpointFloors() || !copyApplyActive()) return true;
		try {
			const { auditStore: dbAuditStore, dbisDB } = getDatabaseStores();
			const store = auditStore ?? dbAuditStore;
			if (!dbisDB?.put) return false;
			const peerId =
				copyFromNodeId ?? (remoteNodeName && store ? getIdOfRemoteNode(remoteNodeName, store) : undefined) ?? 0;
			const rootStore = store?.rootStore ?? (dbisDB as any)?.rootStore;
			await settleCopyBounds(dbisDB, copiedVersionByOrigin, peerId, rootStore, pass);
			settledPass = pass;
			if (copyPassHold?.pass === pass) endCopyPassHold(copyPassHold);
			if (copyPassToken === pass) {
				committedCopyBounds.clear();
				lastCopyBoundLoadEpoch = -1;
				loadPersistedCopyBounds();
			}
			return !replaced();
		} catch (error) {
			logger.warn?.(connectionId, 'could not settle copy bounds for', databaseName, error);
			return false;
		}
	}
	function clearCopyBoundedCertification(originId: number, bound: number, state?: any, generation?: string): void {
		const optimistic = optimisticCertifiedOrigins.get(originId);
		const storedInvalid = typeof state?.certifiedFrom === 'number' && state.certifiedFrom <= bound;
		const optimisticInvalid = optimistic !== undefined && optimistic.start <= bound;
		if (!storedInvalid && !optimisticInvalid) return;
		if (state && typeof state.certifiedFrom === 'number') state.certifiedFrom = undefined;
		optimisticCertifiedOrigins.delete(originId);
		if (!partialMarked.has(originId) && !pendingRouteState.hasPendingPartialHistory(originId)) {
			const gen =
				generation ?? (typeof state?.originGeneration === 'string' ? state.originGeneration : optimistic?.generation);
			pendingRouteState.partialHistory(originId, true, gen);
			pendingRouteState.partialHistory(originId, false, gen);
			if (holedOrigins.has(originId) || state?.hole === true) {
				pendingRouteState.hole(originId, gen);
			}
		}
	}
	let currentCopyPass: CopyPassState | undefined;
	/** The latest copy pass on this connection, when the sender anchored it on its own log. */
	let anchoredCopyPass: CopyPassState | undefined;
	function tryRestoreCopyPass(pass: CopyPassState | undefined, eventForImmediateTake?: any, deferFlush = false): void {
		// the marks are shared with a replacement connection, whose own pass owns them now
		if (connectionSuperseded()) return;
		if (!restoreCompletedCopyPass(pass, copyWatermark.currentPass, partialMarked, pendingRouteState)) return;
		drainCopyOriginAnchors();
		if (eventForImmediateTake) {
			const cursors = takeDurableOriginCursors();
			if (cursors) {
				eventForImmediateTake.originCursors = eventForImmediateTake.originCursors
					? [...eventForImmediateTake.originCursors, ...cursors]
					: cursors;
			}
			pendingRouteState.takeInto(eventForImmediateTake);
		} else if (!deferFlush) {
			flushRouteState();
		}
	}
	/**
	 * A received floor vector as `[localOriginId, floor, relayable]` entries. Names resolve through the durable id
	 * mapping and never mint an id; this node's own floor is not a certificate for it; a copy's updates carry none.
	 * `relayable` records whether this node receives the origin directly with full table coverage (the main thread's
	 * exclusion-origin set), which is what lets a relay forward the floor to its own subscribers. A sharding-restricted
	 * route keeps it: the bare floor it then relays is what clears a downstream route's level-2 qualifiers.
	 */
	function receivedOriginFloors(value: unknown): ReceivedOriginFloor[] | undefined {
		if (projectionCopy || value == null || !certifiesOriginFloors()) return undefined;
		const certificates = parseOriginCertificates(value);
		if (certificates.size === 0) return undefined;
		const checkpointGrade = certifiesCheckpointFloors();
		// a copy's updates certify nothing, but a revocation is sent once and must not be lost to one
		const floorsAccepted = !(inCopyMode && !copyCompleteReceived);
		let entries: ReceivedOriginFloor[] | undefined;
		try {
			bindSharedRouteSafety();
			const { auditStore: dbAuditStore, dbisDB } = getDatabaseStores();
			const store = auditStore ?? dbAuditStore;
			const nameToId = exportIdMapping(store);
			const thisNodeName = getThisNodeName();
			const directFullCoverage: string[] = options.connection?.exclusionOrigins ?? [];
			const routeFullCoverage = !restrictedOrigins && directFullCoverage.includes(remoteNodeName);
			loadPersistedCopyBounds();
			const routeId = routeRowId();
			const peerNodes: any[] | undefined =
				routeId === undefined ? undefined : readDbisCursorSync(dbisDB, 'seq', routeId)?.nodes;
			for (const [name, certificate] of certificates) {
				if (name === thisNodeName || !Object.hasOwn(nameToId, name) || typeof nameToId[name] !== 'number') continue;
				const id = nameToId[name];
				const rawState = Array.isArray(peerNodes) ? peerNodes.find((n: any) => n?.id === id) : undefined;
				const state = rawState ? { ...rawState } : undefined;
				if (partialMarked.has(id)) {
					const partialGen = partialMarked.get(id);
					if (
						partialGen !== undefined &&
						((typeof state?.originGeneration === 'string' && state.originGeneration !== partialGen) ||
							(!certificate.revoked &&
								typeof certificate.generation === 'string' &&
								certificate.generation !== partialGen))
					) {
						partialMarked.delete(id);
					} else if (
						state?.partialHistory !== true &&
						(typeof state?.originGeneration === 'string' || partialGen === undefined)
					) {
						const gen =
							typeof state?.originGeneration === 'string' ? (partialGen ?? state.originGeneration) : undefined;
						pendingRouteState.partialHistory(id, true, gen);
					}
				}
				if (holedOrigins.has(id)) {
					const holedGen = holedOrigins.get(id);
					if (
						holedGen !== undefined &&
						((typeof state?.originGeneration === 'string' && state.originGeneration !== holedGen) ||
							(!certificate.revoked &&
								typeof certificate.generation === 'string' &&
								certificate.generation !== holedGen))
					) {
						holedOrigins.delete(id);
					} else if (state?.hole !== true && (typeof state?.originGeneration === 'string' || holedGen === undefined)) {
						const gen = typeof state?.originGeneration === 'string' ? (holedGen ?? state.originGeneration) : undefined;
						pendingRouteState.hole(id, gen);
					}
				}
				if (revokedOrigins.has(id)) {
					const revokedGen = revokedOrigins.get(id);
					if (
						state?.floorRevoked === true ||
						(revokedGen !== undefined &&
							((typeof state?.originGeneration === 'string' && state.originGeneration !== revokedGen) ||
								(!certificate.revoked &&
									typeof certificate.generation === 'string' &&
									certificate.generation !== revokedGen)))
					) {
						revokedOrigins.delete(id);
					} else if (typeof state?.originGeneration === 'string') {
						pendingRouteState.revoke(id, revokedGen ?? state.originGeneration);
					}
				}
				const copyBound = maxCopiedVersionByOrigin.get(id);
				if (copyBound !== undefined) {
					clearCopyBoundedCertification(id, copyBound, state, certificate.generation);
				}
				if (certificate.revoked) {
					pendingOriginFloors.drop(id);
					const gen = typeof state?.originGeneration === 'string' ? state.originGeneration : undefined;
					if (checkpointGrade && typeof gen === 'string') {
						revokedOrigins.set(id, gen);
						pendingRouteState.revoke(id, gen);
					} else if (gen === undefined) {
						// core clears a level-1 floor on a revocation that names no generation
						pendingRouteState.revoke(id, undefined);
					}
					continue;
				}
				if (!floorsAccepted || pendingRouteState.hasPendingRevocation(id)) continue;
				const entry: ReceivedOriginFloor = [id, certificate.floor!, directFullCoverage.includes(name)];
				if (checkpointGrade && typeof certificate.generation === 'string') {
					entry[3] = certificate.generation;
					// complete here only if the whole route is: this socket carries every table, and so did the
					// sender's own route to a relayed origin
					entry[4] = routeFullCoverage && (name === remoteNodeName || certificate.fullCoverage === true);
					const optimistic = optimisticCertifiedOrigins.get(id);
					if (entry[4] === true && optimistic !== undefined) {
						if (
							!partialMarked.has(id) &&
							!pendingRouteState.hasPendingPartialHistory(id) &&
							(optimistic.generation === undefined || optimistic.generation === certificate.generation)
						) {
							pendingRouteState.certifiedFrom(id, optimistic.start, certificate.generation);
						}
						optimisticCertifiedOrigins.delete(id);
					} else if (entry[4] !== true && (optimistic !== undefined || typeof state?.certifiedFrom === 'number')) {
						optimisticCertifiedOrigins.delete(id);
						if (
							typeof state?.certifiedFrom === 'number' &&
							!partialMarked.has(id) &&
							!pendingRouteState.hasPendingPartialHistory(id)
						) {
							pendingRouteState.partialHistory(id, true, certificate.generation);
							pendingRouteState.partialHistory(id, false, certificate.generation);
							if (holedOrigins.has(id) || state?.hole === true) {
								pendingRouteState.hole(id, certificate.generation);
							}
						}
					}
				} else if (
					checkpointGrade &&
					certificate.generation === undefined &&
					name !== remoteNodeName &&
					isValidFloor(certificate.floor)
				) {
					const optimistic = optimisticCertifiedOrigins.get(id);
					if (optimistic !== undefined || typeof state?.certifiedFrom === 'number') {
						optimisticCertifiedOrigins.delete(id);
						if (!partialMarked.has(id) && !pendingRouteState.hasPendingPartialHistory(id)) {
							const gen = typeof state?.originGeneration === 'string' ? state.originGeneration : optimistic?.generation;
							pendingRouteState.partialHistory(id, true, gen);
							pendingRouteState.partialHistory(id, false, gen);
							if (holedOrigins.has(id) || state?.hole === true) {
								pendingRouteState.hole(id, gen);
							}
						}
					}
					const floorCursor = cursorBelowFloor(certificate.floor!);
					if (floorCursor > (lastSentBareFloorCursors.get(name) ?? 0)) {
						try {
							ws.send(encode([SUBSCRIPTION_UPDATE, { originCursors: { [name]: floorCursor } }]));
							lastSentBareFloorCursors.set(name, floorCursor);
						} catch (error) {
							logger.debug?.(connectionId, 'could not send bare-floor originCursor update for', name, error);
						}
					}
				}
				(entries ??= []).push(entry);
			}
		} catch (error) {
			// Without the mapping no floor is recorded; the position update itself still applies.
			logger.warn?.(connectionId, 'could not resolve the origins of a floor certificate for', databaseName, error);
			return undefined;
		}
		return entries;
	}

	// ── Leading-duplicate fast-skip state ───────────────────────────────────────────────────────────
	// Per *source node* (NOT a single global flag): the resume cursor we asked this node to re-stream
	// from. On resume the leader re-streams from this version, so every incoming record from that node
	// whose version is `<= cursor` is a record we already received and applied before the disconnect —
	// a leading duplicate. A proxied/multi-node subscription interleaves records from independent source
	// nodes with independent version spaces, so the latch MUST be keyed by source node id, and gated by
	// version: once a record from a node arrives with `version > cursor`, that node has streamed past the
	// already-applied tail and we drop its entry so nothing newer is ever treated as a duplicate.
	// Keyed by the *local* node id (matching `event.nodeId` = remoteShortIdToLocalId.get(...)).
	const leadingDupCursorByNode: Map<number, number> = new Map();
	const ownNodeIds = new WeakMap<object, number>();
	function ownNodeIdOf(store: any): number {
		// a legacy root with no audit path leaves a table without a store
		if (!store) return getThisNodeId(store);
		let ownNodeId = ownNodeIds.get(store);
		if (ownNodeId === undefined) ownNodeIds.set(store, (ownNodeId = getThisNodeId(store)));
		return ownNodeId;
	}

	/**
	 * Decide whether an incoming record is a *provably-already-applied* leading duplicate that can be
	 * skipped before it ever reaches core's apply loop. CORRECTNESS IS PARAMOUNT: this returns true only
	 * for a TRUE identity tie (same version AND same source node as the record already stored locally),
	 * within the per-node resume-cursor window, and only when skipping cannot lose data or block a repair.
	 * Anything ambiguous (older version, different node, no existing record, missing blob, decode/read
	 * failure) returns false and the record flows to the apply loop untouched — exactly as today.
	 *
	 * @param tableDecoder per-table decoder (exposes getEntry against the live primaryStore)
	 * @param id           record primary key
	 * @param incomingVersion incoming record version (scalar timestamp)
	 * @param sourceNodeId    local id of the originating node (`event.nodeId`)
	 * @param hasBlobs        whether the audit header's HAS_BLOBS bit is set on the incoming record
	 *
	 * NOTE: the blob-present check intentionally inspects the EXISTING (already-applied) record's blobs,
	 * not the incoming duplicate's — they share content, and the existing record reflects the durable
	 * on-disk state we must not skip a repair for. So the incoming value is not needed here.
	 */
	async function isSkippableLeadingDuplicate(
		tableDecoder: any,
		id: any,
		incomingVersion: number,
		incomingTxnLogKey: number,
		sourceNodeId: number | undefined,
		hasBlobs: boolean
	): Promise<boolean> {
		if (!LEADING_DUP_SKIP_ENABLED) return false;
		// No mapped source node id → cannot reason about its version space. Let it flow.
		if (sourceNodeId === undefined) return false;
		const cursor = leadingDupCursorByNode.get(sourceNodeId);
		if (cursor === undefined) return false; // this node has already streamed past its resume tail
		const incomingPosition = STORAGE_IS_ROCKSDB ? incomingTxnLogKey : incomingVersion;
		if (incomingPosition > cursor) {
			// This node has caught up to live data; stop treating anything from it as a leading duplicate.
			leadingDupCursorByNode.delete(sourceNodeId);
			return false;
		}
		// Within the leading-duplicate window. Read the existing record to confirm a TRUE identity tie.
		return isDurableIdentityTie(readLocalEntry(tableDecoder, id), incomingVersion, sourceNodeId, hasBlobs);
	}

	/**
	 * The locally stored entry for `id`, or undefined when it cannot be read as a plain synchronous entry —
	 * a getEntry throw, or a store that hands back a thenable. Both mean "we cannot prove anything about the
	 * local state", which every caller treats as "let the record flow".
	 */
	function readLocalEntry(tableDecoder: any, id: any) {
		let existing;
		try {
			existing = tableDecoder?.getEntry?.(id);
			if (existing && typeof existing.then === 'function') return undefined;
		} catch (error) {
			logger.trace?.(connectionId, 'identity-tie: getEntry threw, letting record flow', id, error);
			return undefined;
		}
		if (existing && typeof existing.then === 'function') {
			logger.trace?.(connectionId, 'identity-tie: getEntry returned a promise, letting record flow', id);
			return undefined;
		}
		return existing;
	}

	function getBlobTransferId(blob: Blob): number | undefined {
		return (blob as Blob & { replicationTransferId?: number }).replicationTransferId;
	}

	/**
	 * Discard the incoming transfers of a record skipped as an identity tie. False when they cannot be
	 * enumerated, or a copy frame's cannot all be named by transfer id (an older peer): adjacent copy rows can
	 * share a file id across distinct transfers. A log frame's blobs are never tagged and stream by file id, which
	 * a later record of the same send can share, so a log frame needs exactly one blob, aliased to `storedBlob`.
	 * On false the record must apply as usual.
	 */
	function discardTiedRecordBlobs(
		auditRecord: any,
		tableDecoder: any,
		id: any,
		isCopyFrame: boolean,
		storedBlob?: any
	): boolean {
		let skippedBlobs: Blob[] | undefined;
		try {
			skippedBlobs = collectAuditRecordBlobsFromBinary(auditRecord, tableDecoder, auditStore?.rootStore);
		} catch (error) {
			logger.trace?.(connectionId, 'copy identity-tie: could not enumerate skipped blobs', id, error);
		}
		if (
			!skippedBlobs ||
			skippedBlobs.length === 0 ||
			(isCopyFrame && !skippedBlobs.every((blob) => Object.hasOwn(blob, 'replicationTransferId')))
		)
			return false;
		if (!isCopyFrame && skippedBlobs.length !== 1) return false;
		for (const blob of skippedBlobs) discardIncomingBlobStream(blob);
		if (!isCopyFrame)
			tiedLogBlobAliases.set(getBlobTransferKey(getFileId(skippedBlobs[0]), getBlobTransferId(skippedBlobs[0])), {
				blob: storedBlob,
				at: Date.now(),
				table: tableDecoder.name,
				keyId: writeKeyId(id),
			});
		return true;
	}

	function discardIncomingBlobStream(blob: Blob, onlyActive = false) {
		const streamKey = getBlobTransferKey(getFileId(blob), getBlobTransferId(blob));
		discardIncomingTransfer(
			streamKey,
			blobsInFlight,
			skippedBlobIds,
			(fileId) => {
				orphanedBlobs.forget(streamKey);
				unregisterBlobReceiveInFlight(fileId, auditStore?.rootStore);
			},
			onlyActive
		);
	}

	/**
	 * Records resolve by table name, so a peer generation accepted earlier is judged again once the local table changes
	 * or a drop marker is recorded on any thread, rather than written into a generation that retired it.
	 */
	function peerGenerationRefused(tableDecoder: any): boolean {
		if (tableDecoder.refused) return true;
		const epoch = tableDropEpoch();
		if (tableDecoder.dropEpoch === epoch && tables[tableDecoder.name] === tableDecoder.table) return false;
		tableDecoder.dropEpoch = epoch;
		tableDecoder.table = tables[tableDecoder.name];
		return (tableDecoder.refused = isDroppedPeerGeneration(databaseName, tableDecoder.name, tableDecoder.createdTime));
	}

	function reclaimOrphanedBlobs() {
		let bytes = 0;
		const reclaimed = orphanedBlobs.recordFrameProcessed(blobsInFlight, (streamKey, stream) => {
			bytes += (stream.readableLength ?? 0) + (stream.writableLength ?? 0);
			logger.debug?.(connectionId, 'Reclaiming orphaned blob stream', streamKey, 'from', remoteNodeName);
			unregisterBlobReceiveInFlight(stream.fileId, auditStore?.rootStore);
			stream.destroy(new Error(`Blob ${stream.fileId} from ${remoteNodeName} was never claimed by a record`));
		});
		if (reclaimed > 0)
			warnThrottled(orphanedBlobWarnThrottle, 'Released received blobs no replicated record claimed', {
				database: databaseName,
				node: remoteNodeName,
				streams: reclaimed,
				bytes,
			});
	}

	// Blobs are announced ahead of their record, so a skipped record's are already buffered; without this they
	// would sit until the blobsTimer sweep a blobTimeout later (900s default).
	function discardRecordBlobs(auditRecord: AuditRecord, tableDecoder: { decoder: any }) {
		try {
			for (const blob of collectAuditRecordBlobsFromBinary(auditRecord, tableDecoder, auditStore?.rootStore))
				discardIncomingBlobStream(blob);
		} catch (error) {
			logger.trace?.(connectionId, 'could not enumerate the blobs of a skipped record', auditRecord.recordId, error);
		}
	}

	/**
	 * Stamp the receive-side liveness signals for a record we just processed — including one we skipped,
	 * which is still proof the link is delivering. Callers must have refreshed `replicationSharedStatus`
	 * (getSharedStatus()) first.
	 */
	function noteReceiveLiveness() {
		replicationSharedStatus[RECEIVED_TIME_POSITION] = Date.now();
		replicationSharedStatus[RECEIVING_STATUS_POSITION] = RECEIVING_STATUS_RECEIVING;
		if (options.connection?.nodeSubscriptions !== undefined) {
			replicationSharedStatus[CONNECTION_STATE_POSITION] = CONNECTION_STATE_CONNECTED;
			replicationSharedStatus[LAST_LIVENESS_TIME_POSITION] = replicationSharedStatus[RECEIVED_TIME_POSITION];
		}
	}

	const receiveQueue = createReceiveQueueGate(RECEIVE_QUEUE_HIGH_WATER_MARK);
	const receiveQueueWarnThrottle = createThrottleState();
	ws.on('message', (body: Buffer) => {
		if (wsClosed) return;
		// Reset the receive watchdog synchronously on every frame — async processing below may
		// take a long time and we want a single late frame to count as proof of life immediately.
		resetPingTimer();
		const queuedBytes = body.byteLength;
		const processThenSettle = async () => {
			try {
				if (!wsClosed) await onWSMessage(body);
			} finally {
				try {
					// A settled frame is consumer progress made WHILE the socket is paused — tick it or the
					// pause-stall watchdog reads a draining queue as a dead leg (#466).
					consumerProgress++;
					if (receiveQueue.settle(queuedBytes)) removePauseReason();
					if (frameCarriedRecords) {
						frameCarriedRecords = false;
						// After close, the close sweep owns what is left in blobsInFlight and has released its markers.
						if (orphanedBlobs.awaitingRecordCount > 0 && !connectionSuperseded()) reclaimOrphanedBlobs();
					}
				} catch (error) {
					// Nothing handles the tail of `messageProcessing`, so a throw here would surface as an
					// unhandled rejection with the pause refcount half-updated.
					logger.error?.(connectionId, 'Error settling inbound frame accounting', error);
				}
			}
		};
		// Enqueue BEFORE the gate: a throw between arrival and enqueue (a logger fault, say) would drop
		// this frame while later frames kept applying and confirming higher sequence ids — the silent
		// receiver gap closeOnInboundMessageError exists to prevent (harper-pro#440).
		messageProcessing = messageProcessing.then(processThenSettle, processThenSettle);
		try {
			if (receiveQueue.admit(queuedBytes)) {
				addPauseReason();
				warnThrottled(receiveQueueWarnThrottle, 'Pausing replication receive: inbound frame queue over its budget', {
					database: databaseName,
					node: remoteNodeName,
					queuedBytes: receiveQueue.queuedBytes,
					queuedFrames: receiveQueue.queuedFrames,
					peakQueuedBytes: receiveQueue.peakQueuedBytes,
					peakQueuedFrames: receiveQueue.peakQueuedFrames,
					highWaterMark: RECEIVE_QUEUE_HIGH_WATER_MARK,
					maxFrames: receiveQueue.maxFrames,
				});
			}
		} catch (error) {
			logger.error?.(connectionId, 'Error applying inbound frame queue back-pressure', error);
		}
	});
	function checkAuthorization(): void {
		if (operationRepliesOnly) return;
		if (!hasReplicationPrincipal(authorization)) {
			if (authorization) {
				rejectAuthorization('Unauthorized replication principal');
				logger.warn?.(
					connectionId,
					`Credential ${JSON.stringify(String(authorization.username ?? '<unknown>'))} is not authorized for replication`
				);
			} else if (rejectAuthorization('Unauthorized')) {
				logger.error?.(connectionId, 'No authorization provided');
			}
			return;
		}
		remoteNodeName ??= authorization.name;
		if (databaseName) {
			setDatabase(databaseName);
			bindSharedRouteSafety();
		}
	}
	function rejectAuthorization(reason: string, code = 1008): boolean {
		wsClosed = true;
		if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) return false;
		close(code, reason);
		return true;
	}
	function closeOnDatabaseSetupError(error: unknown, sendDisconnect = false): void {
		wsClosed = true;
		try {
			logger.warn?.(connectionId, 'Error setting database', error);
		} catch {
			// The socket still needs to close if the log sink fails.
		}
		if (sendDisconnect) ws.send(encode([DISCONNECT]));
		close(1008, sendDisconnect && error instanceof Error ? error.message : 'Replication database setup failed');
	}
	/**
	 * Resolve `tableSubscriptionToReplicator` before the receive path delivers to it. Until
	 * `Replicator.subscribe()` registers this database's queue on this thread, it is the unresolved
	 * placeholder Promise, and `.send()` on a Promise throws `<x>.send is not a function` — which the outer
	 * catch logged once per inbound message while dropping every record in it (harper-pro#622).
	 *
	 * Awaiting here is safe and order-preserving: ws messages are serialized through `messageProcessing`.
	 * It must NOT be awaited ahead of the handshake commands, though — NODE_NAME/DB_SCHEMA are what create
	 * the tables whose registration resolves the placeholder, so blocking them would deadlock a bootstrap.
	 *
	 * Returns false (after closing for a backoff retry) if the subscription never resolved; the caller must
	 * then abandon the message rather than fall through to a `.send()`.
	 */
	async function whenSubscriptionResolved(): Promise<boolean> {
		if (tableSubscriptionToReplicator?.retired) {
			if (closeIfQueueRetired()) return false;
			const current = subscriptionForConnection(tableSubscriptionToReplicator, databaseName, dbSubscriptions);
			if (!adoptSubscription(current)) return false;
		}
		if (!tableSubscriptionToReplicator?.then) return true;
		// Socket intake is paused for the duration of the wait — see awaitPendingSubscription. Liveness while
		// paused belongs to the pause-stall watchdog, whose threshold is floored above
		// SUBSCRIPTION_RESOLVE_TIMEOUT so it can never pre-empt this wait.
		const resolved = await awaitPendingSubscription(tableSubscriptionToReplicator, SUBSCRIPTION_RESOLVE_TIMEOUT, {
			pause: addPauseReason,
			resume: removePauseReason,
		});
		if (!resolved?.send) {
			// A timeout (`undefined`) leaves the placeholder pending: settle it, or the peer's retry stacks
			// another waiter on the same promise (see expirePendingDatabaseSubscription).
			if (!resolved) expirePendingDatabaseSubscription(databaseName, tableSubscriptionToReplicator, dbSubscriptions);
			logger.error?.(
				connectionId,
				`No local subscription registered for database ${databaseName} after ${SUBSCRIPTION_RESOLVE_TIMEOUT}ms; closing so replication resumes from the last durable cursor`
			);
			// 1011 (internal error), no `finish`: same transient-close semantics as an inbound message error,
			// so the normal retry path reconnects with backoff and re-streams from the durable cursor.
			// inbound off first: a queued frame applied now would move the cursor past this abandoned one
			wsClosed = true;
			close(1011, `No local subscription registered for database ${databaseName}`);
			return false;
		}
		// a timed-out wait above still expires the placeholder of a session that has closed
		if (wsClosed || connectionSuperseded()) return false;
		return adoptSubscription(resolved);
	}
	async function onWSMessage(body: Buffer): Promise<void> {
		// A replication header should begin with either a transaction timestamp or messagepack message of
		// of an array that begins with the command code
		if (databaseName && databaseResidencyBlockReason(databaseName)) {
			wsClosed = true;
			close(1011, 'Database sharding configuration is quarantined; restart after repair');
			return;
		}
		lastMessageTime = performance.now();
		// a frame's copy-tail borrow holds; its end_txn takes them, and the finally releases them on any other exit
		let frameBorrowHolds: (() => void)[] | undefined;
		try {
			if (operationRepliesOnly) {
				const [command, data] = body[0] > 127 ? decode(body) : [];
				if (command === OPERATION_RESPONSE) receiveOperationResponse(data);
				else if (command === DISCONNECT) {
					wsClosed = true;
					close();
				} else rejectAuthorization('Expected an operation response');
				return;
			}
			const decoder = ((body as any).dataView = new Decoder(body.buffer, body.byteOffset, body.byteLength));
			if (body[0] > 127) {
				// not a transaction, special message
				const message = decode(body);
				const [command, data, tableId] = message;
				switch (command) {
					case NODE_NAME: {
						if (data) {
							const announcedDatabase = databaseName ?? message[2];
							if (databaseResidencyBlockReason(announcedDatabase)) {
								wsClosed = true;
								close(1011, 'Database sharding configuration is quarantined; restart after repair');
								return;
							}
							peerCapabilities = resolvePeerCapabilities(
								message[4],
								getLocalCapabilities(auditStore ?? getDatabaseStores().auditStore).originFloors
							);
							const setupCapability = subscriptionSetupCapabilityFrom(
								peerCapabilities,
								SUBSCRIPTION_SETUP_TIMEOUT_MS,
								!(TEST_SUBSCRIPTION_SETUP_TIMEOUT_MS > 0)
							);
							peerSupportsSubscriptionSetupAck = setupCapability.supported;
							peerAcceptedBlobCodecs = parseAcceptedBlobCodecs(message[4]);
							subscriptionSetupTimeoutMs = setupCapability.timeoutMs;
							peerCapabilitiesLearned = true;
							orphanedBlobs.peerResendsBlobs(peerSupportsBlobResend(peerCapabilities));
							// The slot must stay replaceable — this object outlives the socket and is re-mirrored
							// on every handshake.
							if (options.connection) options.connection.peerCapabilities = peerCapabilities;
							let canonical: string;
							try {
								canonical = configuredPeerIdentity(authorization, options, data, configuredPeerName);
								if (remoteNodeName && !canonical) throw new Error('Node name mismatch');
							} catch (error) {
								logger.warn?.(connectionId, 'Replication peer identity mismatch', (error as Error)?.message);
								ws.send(encode([DISCONNECT]));
								close(1008, 'Node name mismatch');
								return;
							}
							residencyIdentityBound = Boolean(canonical);
							recordShardingRecoveryCapability(canonical ?? data, peerCapabilities, residencyIdentityBound);

							remoteNodeName = canonical ?? data;
							if (options.connection?.tentativeNode) {
								const nodeToAdd = options.connection.tentativeNode;
								nodeToAdd.name = remoteNodeName;
								options.connection.tentativeNode = null;
								ensureNode(remoteNodeName, nodeToAdd);
							}
							if (options.connection) options.connection.nodeName = remoteNodeName;
							// before the sharding flush below, which can outlast the private identification deadline
							options.connection?.onPeerIdentified?.(ws);
							bindSharedRouteSafety();
							if (hasResidencySchemaAuthority(databaseName ?? message[2])) {
								recordResidencyConfiguration(remoteNodeName, message[5]?.shardsDigest);
								peerExplicitlyUnsharded = message[5]?.shard === null;
								peerShardAnnounced = message[5]?.shard !== undefined;
								announcedPeerShard = message[5]?.shard;
								peerShardingCertificate = message[5]?.shardingCertificate;
								peerShardingStarts = message[5]?.shardingStarts;
								if (residencyIdentityBound)
									await noteShardingOriginStart(announcedDatabase, remoteNodeName, peerShardingStarts);
								if (connectionSuperseded()) return;
								shardingAdmissionDirty = true;
								receiverMembership = undefined;
							}
							// After the peer is identified, so the post carries the same node name every other
							// connected-to-node message does.
							if (databaseName) refreshShardingAdmission();
							postConnectionMetadata();
							// Mark the link connected as soon as the handshake identifies the peer, so the main thread's
							// connection truth (W1 / #431) reflects an established-but-idle link immediately rather than
							// waiting for the first post-handshake pong up to a ping interval later — otherwise a
							// reconnected idle link reads as connected:false until then (replicationReconnect tests).
							const handshakeStatus = getSharedStatus();
							if (handshakeStatus && options.connection?.nodeSubscriptions !== undefined) {
								handshakeStatus[CONNECTION_STATE_POSITION] = CONNECTION_STATE_CONNECTED;
								handshakeStatus[LAST_LIVENESS_TIME_POSITION] = Date.now();
								if (options.connection.socket === ws)
									handshakeStatus[CONNECTION_PATH_POSITION] = ws.dial?.path ?? PATH_PUBLIC;
							}
							//const url = message[3] ?? thisNodeUrl;
							logger.debug?.(connectionId, 'received node name:', remoteNodeName, 'db:', databaseName ?? message[2]);
							if (!databaseName) {
								// this means we are the server
								try {
									databaseName = message[2];
									if (databaseResidencyBlockReason(databaseName)) {
										wsClosed = true;
										close(1011, 'Database sharding configuration is quarantined; restart after repair');
										return;
									}
									setDatabase(databaseName);
									if (databaseName === 'system') {
										schemaUpdateListener = forEachReplicatedDatabase(options, (database, databaseName) => {
											if (checkDatabaseAccess(databaseName)) sendDBSchema(databaseName);
										});
										dropRecordedListener = onTableDropRecorded((database) => {
											if (databases[database] && checkDatabaseAccess(database)) scheduleSchemaResend(database);
										});
										// onWSMessage is async, so the WS may have already closed by the time we get
										// here — in that case 'close' has fired and adding the cleanup listener now
										// would silently leak. Drop the registration immediately.
										if (wsClosed) {
											schemaUpdateListener.remove();
											dropRecordedListener.remove();
											schemaUpdateListener = undefined;
											dropRecordedListener = undefined;
										} else {
											ws.on('close', () => {
												schemaUpdateListener?.remove();
												dropRecordedListener?.remove();
											});
										}
									}
								} catch (error) {
									closeOnDatabaseSetupError(error, true);
									return;
								}
							}
							recordPeerLockCapabilityFromHandshake();
							// Now that the peer's own capabilities are known, the sender-side gate on the digest
							// frame can finally pass — nothing else re-triggers this send once databaseName was
							// already set before this NODE_NAME arrived.
							sendRecordLockHomesDigestFrame();
							sendSubscriptionRequestUpdate();
						}
						break;
					}
					case DB_SCHEMA: {
						if (
							isSubscriptionSetupProgressFrame(
								command,
								databaseName,
								message[2],
								pendingSubscriptionSetupRequestId,
								message[3]
							)
						) {
							pendingSubscriptionSetupRequestId = undefined;
							subscriptionSetupWatchdog?.complete();
						}
						logger.debug?.(
							connectionId,
							'Received table definitions for',
							data.map((t) => t.table)
						);
						const schemaDatabaseName = message[2];
						const incomingMarkers = validateDropMarkers(message[4]);
						const hasResidencyMetadata =
							message[5] ||
							incomingMarkers.some((marker) => databases[schemaDatabaseName]?.[marker.table]?.residency) ||
							data.some(
								(definition) =>
									definition.residency !== undefined || databases[schemaDatabaseName]?.[definition.table]?.residency
							);
						const residencyAuthorized =
							!hasResidencyMetadata ||
							(databaseName === 'system'
								? hasResidencySchemaAuthority(schemaDatabaseName)
								: authorizeResidencySchema(schemaDatabaseName));
						if (message[5] && residencyAuthorized) {
							recordResidencyConfiguration(remoteNodeName, message[5].shardsDigest);
							try {
								const snapshot = validateResidencyMap(message[5].snapshot, schemaDatabaseName);
								await installResidencyMap(snapshot);
								if (connectionSuperseded()) return;
								receivedResidencyMaps.set(schemaDatabaseName, snapshot);
								recordResidencyMapAgreement(schemaDatabaseName, remoteNodeName);
							} catch (error) {
								if (connectionSuperseded()) return;
								recordResidencyMapAgreement(schemaDatabaseName, remoteNodeName, error);
								wsClosed = true;
								close(1011, 'shard map setup failed');
								throw error;
							}
						}
						if (databaseResidencyBlockReason(schemaDatabaseName)) break;
						// Markers drop tables, so they need the authority the subscription path requires to receive.
						// filtered by this peer's receive route here, so held markers keep their sender's rules
						const routeExcluded = excludedTablesFromPeer(schemaDatabaseName);
						const peerDropMarkers =
							hasReplicationPrincipal(authorization) && checkDatabaseAccess(schemaDatabaseName)
								? incomingMarkers.filter(
										(marker) =>
											!routeExcluded?.has(marker.table) &&
											(residencyAuthorized || !databases[schemaDatabaseName]?.[marker.table]?.residency)
									)
								: [];
						// A stale local generation goes before this frame's definitions are compared. Markers for a database
						// not open here wait, refusing what they retire, until a definition opens it.
						const waiting = markersAwaitingDatabase.get(schemaDatabaseName);
						let pendingMarkers = waiting ? mergeDropMarkers(waiting, peerDropMarkers) : peerDropMarkers;
						if (!databases[schemaDatabaseName]) {
							if (pendingMarkers.length > 0) markersAwaitingDatabase.set(schemaDatabaseName, pendingMarkers);
						} else if (pendingMarkers.length > 0) {
							if (waiting) markersAwaitingDatabase.set(schemaDatabaseName, pendingMarkers);
							await applyPeerDropMarkers(schemaDatabaseName, pendingMarkers, data);
							if (connectionSuperseded()) return;
							releaseHeldMarkers(schemaDatabaseName, pendingMarkers);
							pendingMarkers = [];
						}
						for (const tableDefinition of data) {
							if (
								!residencyAuthorized &&
								(tableDefinition.residency !== undefined ||
									databases[schemaDatabaseName]?.[tableDefinition.table]?.residency)
							)
								continue;
							const newDatabaseName = schemaDatabaseName;
							tableDefinition.database = newDatabaseName;
							let table: any;
							if (checkDatabaseAccess(newDatabaseName)) {
								if (
									isDroppedPeerGeneration(newDatabaseName, tableDefinition.table, tableDefinition.createdTime) ||
									frameRetires(pendingMarkers, tableDefinition)
								) {
									refuseDeadDefinition(newDatabaseName, tableDefinition, 'DB_SCHEMA');
									continue;
								}
								if (newDatabaseName !== 'system' && !databases[newDatabaseName] && cloneHoldsNewDatabases()) {
									logger.info?.(
										connectionId,
										'Not creating database',
										newDatabaseName,
										'until this clone has decided on its snapshot'
									);
									continue;
								}
								try {
									if (databaseName === 'system') {
										// the system connection allows us to create new databases (which wouldn't otherwise have an existing connection)
										if (
											!databases[newDatabaseName]?.[tableDefinition.table] ||
											tableDefinition.residency ||
											databases[newDatabaseName]?.[tableDefinition.table]?.residency
										) {
											table = ensureTableIfChanged(
												tableDefinition,
												databases[newDatabaseName]?.[tableDefinition.table]
											);
										}
									} else {
										// a database connection is not allowed to create new databases, so we need to check if the database exists
										if (newDatabaseName !== 'data' && !databases[newDatabaseName]) {
											logger.warn?.('Database not found', newDatabaseName);
											return;
										}
										table = ensureTableIfChanged(tableDefinition, databases[newDatabaseName]?.[tableDefinition.table]);
									}
								} catch (error) {
									if (
										databaseName === 'system' &&
										(error.code === 'DATABASE_SHARDING_HELD' || error instanceof ResidencyConfigurationError)
									) {
										recordResidencyPolicyAgreement(newDatabaseName, remoteNodeName, error);
										continue;
									}
									if (!(error instanceof TableGenerationDroppedError)) throw error;
									refuseDeadDefinition(newDatabaseName, tableDefinition, 'DB_SCHEMA');
									continue;
								}
								if (!auditStore) auditStore = table?.auditStore;
								if (!tables) tables = getDatabases()?.[newDatabaseName];
							}
						}
						if (schemaDatabaseName === databaseName) bindReceivingNodeIds();
						if (pendingMarkers.length > 0 && databases[schemaDatabaseName]) {
							await applyPeerDropMarkers(schemaDatabaseName, pendingMarkers, data);
							if (!connectionSuperseded()) releaseHeldMarkers(schemaDatabaseName, pendingMarkers);
						}
						const declaredTables = Object.values(databases[schemaDatabaseName] ?? {}).filter(
							(table) => table.residency && tableReplicates(table) && !routeExcluded?.has(table.tableName)
						);
						if (
							!connectionSuperseded() &&
							hasResidencySchemaAuthority(schemaDatabaseName) &&
							declaredTables.every((table) =>
								data.some(
									(definition) =>
										definition.table === table.tableName &&
										definition.residency &&
										sameResidencyPolicy(table.residency, definition.residency)
								)
							)
						)
							recordResidencyPolicyAgreement(schemaDatabaseName, remoteNodeName);
						break;
					}
					case DISCONNECT:
						close();
						break;
					case OPERATION_REQUEST: {
						const requestId = takeRequestId(data);
						try {
							if (data?.operation === SHARDING_BOOTSTRAP_OPERATION) {
								receiveShardingBootstrap(data, authorization)
									.then(
										(response) => answerOperation(data, { ...response, requestId }),
										(error) => answerOperationError(data, requestId, error)
									)
									.catch((error) => logger.warn?.('Could not answer private sharding bootstrap request', error));
								break;
							}
							const isAuthorizedNode = hasNodeOrReplicationGrant(authorization) || authorization?.subscribers;
							// data may carry a secret (registry token / ssh key / password); redact before
							// logging. The conditional logger skips arg evaluation when debug is inactive.
							logger.debug?.('Received operation request', redactOperationForLog(data), 'from', remoteNodeName);
							// Core's drop_table applies a forwarded drop as a peer's (conditional on its time, never to a
							// node-local table); the context carries that, where a client's body cannot. An operation
							// connection sends no NODE_NAME, so the peer is named by its authorization.
							const replicatedFrom =
								isAuthorizedNode && data?.operation === 'drop_table'
									? (remoteNodeName ?? authorization.name ?? authorization.username)
									: undefined;
							server.operation(data, { user: authorization, replicatedFrom }, !isAuthorizedNode).then(
								async (response) => {
									try {
										logger.debug?.('Requested request from finished', remoteNodeName, response);
										// Drain streaming responses (e.g. get_analytics) into a concrete value so this
										// single replication message can be encoded — see materializeOperationResponse.
										answerOperationResult(data, requestId, await materializeOperationResponse(response));
									} catch (error) {
										logger.debug?.('Failed encoding operation response for', remoteNodeName, error);
										answerOperationError(data, requestId, error);
									}
								},
								(error) => {
									logger.debug?.('Failed requested operation from', remoteNodeName, error);
									answerOperationError(data, requestId, error);
								}
							);
						} catch (error) {
							answerOperationError(data, requestId, error);
						}
						break;
					}
					case OPERATION_RESPONSE:
						receiveOperationResponse(data);
						break;
					case TABLE_FIXED_STRUCTURE:
						declaresNoResidency = false;
						if (data.residency !== undefined) authorizeResidencySchema(databaseName);
						const tableName = message[3];
						if (!tables) {
							if (databaseName) logger.error?.(connectionId, 'No database found for', databaseName);
							else logger.error?.(connectionId, 'Database name never received');
							close();
							return;
						}
						let table = tables[tableName];
						// replication messages come across in binary format of audit log entries from the source node,
						// so we need to have the same structure and decoder configuration to decode them. We keep a map
						// of the table id to the decoder so we can decode the binary data for each table.
						const decoder = new StructonPackr({
							useBigIntExtension: true,
							freezeData: true,
							typedStructs: data.typedStructs,
							structures: data.structures,
						} as any);
						let refused = isDroppedPeerGeneration(databaseName, tableName, data.createdTime);
						if (!refused) {
							try {
								table = ensureTableIfChanged(
									{
										table: tableName,
										database: databaseName,
										attributes: data.attributes,
										schemaDefined: data.schemaDefined,
										residency: data.residency,
										createdTime: data.createdTime,
										expiration: data.expiration,
										eviction: data.eviction,
									},
									table
								);
							} catch (error) {
								if (!(error instanceof TableGenerationDroppedError)) throw error;
								refused = true;
							}
						}
						if (refused) {
							refuseDeadDefinition(
								databaseName,
								{ table: tableName, createdTime: data.createdTime },
								'TABLE_FIXED_STRUCTURE'
							);
							// The decoder only enumerates the blobs of the records that are skipped.
							tableDecoders[tableId] = { name: tableName, refused: true, decoder };
							break;
						}
						if (!auditStore) auditStore = getDatabaseStores().auditStore;
						bindReceivingNodeIds();
						// A pool worker never ran the application, so it cannot maintain an index whose resolver the
						// application assigns; applying here would leave the index silently wrong. Latch inbound off
						// and drop a decoder from an earlier structure message, so queued frames cannot apply either.
						if (isDedicatedPoolWorker()) {
							const unresolved = table?.unresolvedComputedIndexes?.();
							if (unresolved?.length) {
								const reason = `${databaseName}.${tableName} has computed indexes (${unresolved.join(', ')}) resolved by application code while the replication worker pool is active (replication.threads > 0, or defaulted for threads.count >= 2); no table of ${databaseName} replicates from this peer, set replication.threads: 0 to run replication on HTTP workers`;
								logger.error?.(connectionId, `Refusing to replicate: ${reason}`);
								wsClosed = true;
								delete tableDecoders[tableId];
								close(1011, reason);
								return;
							}
						}
						tableDecoders[tableId] = {
							name: tableName,
							decoder,
							table,
							createdTime: data.createdTime,
							dropEpoch: tableDropEpoch(),
							// the class a rejudge rebinds to, not the one this structure was first accepted against
							getEntry(id) {
								return this.table.primaryStore.getEntry(id);
							},
							rootStore: table.primaryStore.rootStore,
						};
						break;
					case RECORD_LOCK_HOMES_DIGEST:
						// `data` (`message[1]`) is the digest; `message[2]` names the database — the same slot
						// NODE_NAME uses for it — since one socket carries every database's traffic and the
						// digest is per-database (harper-pro#825).
						if (typeof data === 'string' && typeof remoteNodeName === 'string' && message[2] === databaseName)
							recordPeerHomesDigest(databaseName, remoteNodeName, data);
						break;
					case NODE_NAME_TO_ID_MAP:
						// this is the mapping of node names to short local ids. if there is no auditStore (yet), just make an empty map, but not sure why that would happen.
						remoteShortIdToLocalId = auditStore ? translateIdMap(data, auditStore) : new Map();
						receivingDataFromNodeNames = message[2];
						logger.debug?.(
							connectionId,
							`Acknowledged subscription request, receiving messages for nodes: ${receivingDataFromNodeNames}`
						);
						break;
					case RESIDENCY_LIST:
						// we need to keep track of the remote node's residency list by id
						const residencyId = tableId;
						if (!Number.isInteger(residencyId) || residencyId < 1 || residencyId > 0xffffffff)
							throw new Error('Invalid connection sharding reference');
						receivedResidencyLists.set(residencyId, data);
						if (data && typeof data === 'object' && !Array.isArray(data)) {
							const snapshot = receivedResidencyMaps.get(databaseName);
							if (snapshot?.digest === data.mapDigest && snapshot.version === data.mapVersion)
								referenceSnapshots.set(data, snapshot);
						}
						break;
					case CONFIRMATION_MARKER_ACK: {
						// a marker this socket sent; any socket's acknowledgement stays a proof, so the slot only rises
						if (!Number.isSafeInteger(data) || data <= 0 || data > lastConfirmationMarkerSent) break;
						const status = getSharedStatus();
						if (raiseStatusSlot(status, ACKED_CONFIRMATION_MARKER_POSITION, data)) (status.buffer as any).notify();
						break;
					}
					case COMMITTED_UPDATE:
						// we need to record the sequence number that the remote node has received
						getSharedStatus()[CONFIRMATION_STATUS_POSITION] = data;
						logger.info?.(
							connectionId,
							'received and broadcasting committed update',
							data,
							'from',
							databaseName,
							remoteNodeName
						);
						recordAction(
							body.length,
							'bytes-received',
							`${remoteNodeName}.${databaseName}`,
							'replication',
							'committed-update'
						);
						(getSharedStatus().buffer as any).notify();
						break;
					case COPY_START: {
						shardingAdmissionDirty = true;
						refreshShardingAdmission();
						projectionCopy = message[4]?.shardingProjection === true;
						if ((projectionCopy && !projectionRequested) || (restrictedOrigins && !projectionCopy)) {
							refuseShardingSource(remoteNodeName, true);
							return;
						}
						if (!isValidFrameTxnLogKey(data)) {
							// The anchor becomes this node's persisted copy cursor and its resume seqId. A non-finite or
							// non-positive value would be echoed back on every reconnect and wedge the link on the same
							// frame, so refuse it before any copy-mode state is written (harper-pro#876).
							logger.error?.(connectionId, 'COPY_START carried an invalid copy anchor', databaseName, data);
							close(1008, 'Invalid copy anchor');
							return;
						}
						// the leader is (re)starting a bulk copy; track a resume cursor for it
						const layout = shardingLayout(databaseName);
						copyCertification =
							layout && !projectionCopy ? { layout, scopes: shardingRecoveryScopes(databaseName) } : undefined;
						// Revoke every old callback's pass before revocation itself can yield.
						copyWatermark.beginPass();
						copyCertificateRevoked = false;
						copyCertificationPending = false;
						copyCompleteReceived = false;
						pendingCopyCursor = null;
						if (copyCertification && process.env.HARPER_CLONE_ATTEMPT) {
							copyCertificateRevoked = true;
							await revokeShardingCertificate(databaseName);
							if (connectionSuperseded()) return;
						}
						const copyWasAlreadyActive = inCopyMode;
						repairWindowMissRunByNode.clear();
						inCopyMode = true;
						copyTailTieBelowKey = Infinity;
						copyTailSourceBound = undefined;
						copyTailSourceOpen = true;
						tiedLogBlobAliases.clear();
						queuedCopyRows.clear();
						if (!copyWasAlreadyActive) subscriptionSetupWatchdog?.pause();
						copiedTablesThisPass.clear(); // reset per-pass reload-marker tracking (harper-pro#495)
						copyBytesSinceFlush = 0; // reset the copy-apply flush gate for this (re)start (harper-pro#480)
						lastCopyFlushTime = performance.now();
						// The byte watchdog was already (re)armed for THIS frame back in the synchronous
						// ws.on('message') handler — before inCopyMode flipped — so it is still sized to
						// PING_TIMEOUT. Re-arm it now that we're in copy mode so it picks up the wider
						// COPY_TIMEOUT; otherwise a sender that goes silent immediately after COPY_START would
						// trip the ping timeout and reconnect, the exact starvation loop #460 avoids. stop()
						// first so the per-frame reset() throttle can't swallow this transition re-arm.
						receiveWatchdog?.stop();
						receiveWatchdog?.reset();
						noteCopyProgress(); // COPY_START is itself copy progress; arm the watchdog (#453)
						// Test-only: turn this instance into a leaked, silent leg now that the copy-progress
						// watchdog is armed — reproduces the stale-fire class the identity guard suppresses.
						if (maybeLeakConnectionAfterCopyStartForTest(options.connection, ws, databaseName)) wedgedForTest = true;
						copyModeStartTime = data; // copyStartTime anchor chosen by the leader
						copyPassToken = `${data}:${randomUUID()}`;
						passReservedBounds.clear();
						endCopyPassHold(copyPassHold);
						copyPassHoldRequired = copyApplyActive() && supportsCheckpointFloors();
						copyPassHold = copyPassHoldRequired ? takeCopyPassHold(copyPassToken) : undefined;
						passOwnReservationWritten = !copyPassHoldRequired;
						passFence = committedFence = 0;
						const copyMarkOrigins = new Map<number, string | undefined>();
						// only an engine that can certify a checkpoint has a route history to mark partial; a sharding
						// projection publishes no route state (its end_txn carries no remote ids), so there is nothing to mark
						if (!projectionCopy && supportsCheckpointFloors()) {
							const routeIdForCopy = routeRowId();
							const seqEntryForCopy =
								routeIdForCopy !== undefined
									? readDbisCursorSync(getDatabaseStores().dbisDB, 'seq', routeIdForCopy)
									: undefined;
							for (const state of seqEntryForCopy?.nodes ?? []) {
								if (state && typeof state.id === 'number') {
									const gen = typeof state.originGeneration === 'string' ? state.originGeneration : undefined;
									copyMarkOrigins.set(state.id, gen);
									if (state.hole === true) {
										holedOrigins.set(state.id, gen);
										provisionalHoles.delete(state.id);
									}
								}
							}
							if (routeIdForCopy !== undefined && !copyMarkOrigins.has(routeIdForCopy)) {
								copyMarkOrigins.set(routeIdForCopy, undefined);
							}
							for (const [originId, gen] of partialMarked) {
								if (!copyMarkOrigins.has(originId)) copyMarkOrigins.set(originId, gen);
							}
							for (const [originId, { generation }] of optimisticCertifiedOrigins) {
								copyMarkOrigins.set(originId, generation ?? copyMarkOrigins.get(originId));
							}
							optimisticCertifiedOrigins.clear();
							for (const [originId, generation] of copyMarkOrigins) {
								pendingRouteState.partialHistory(originId, true, generation);
								partialMarked.set(originId, generation);
							}
							if (copyMarkOrigins.size > 0) flushRouteState();
						}
						pendingCopyCursorRemovalNodeId = undefined;
						clearTimeout(copyCursorRemovalRetryTimer);
						copyCursorRemovalRetryTimer = undefined;
						currentCopyPass = {
							passId: copyWatermark.currentPass,
							startTime: data,
							resumed: copyWasResumed,
							resumedWithWidening: copyResumedWithWidening,
							fullCoverage: options.connection?.routeFullCoverage !== false,
							seqDurableAtCopyStart: false,
							completeReceived: false,
							restored: false,
							originGenerations: copyMarkOrigins,
							holedOrigins,
							routeId: routeRowId(),
						};
						// Copy-order version (message[2]); undefined from a pre-versioning leader. Persisted in the
						// cursor and echoed back so a future leader can reject a cursor built under a different order. (#421)
						copyModeOrderVersion = message[2];
						copyOriginAnchors = !projectionCopy && recordsOriginCursors() ? parseOriginKeyMap(message[3]) : undefined;
						copyFromNodeId = getIdOfRemoteNode(remoteNodeName, auditStore);
						copySourceOriginId = copyFromNodeId;
						const anchoredGeneration = message[4]?.anchoredGeneration;
						anchoredCopyPass = undefined;
						// only a grant after a clean scan of the tail (ROUTE_WHOLE) makes it a mark
						if (
							currentCopyPass &&
							typeof anchoredGeneration === 'string' &&
							!projectionCopy &&
							copyFromNodeId !== undefined &&
							currentCopyPass.routeId === copyFromNodeId
						) {
							currentCopyPass.wholeOwnGeneration = anchoredGeneration;
							anchoredCopyPass = currentCopyPass;
						}
						noteCopyStall((tracker) =>
							tracker.noteCopyStart(
								copyStartKey(readDbisCursorSync(getDatabaseStores().dbisDB, 'copyCursor', copyFromNodeId), encode)
							)
						);
						loadPersistedCopyBounds();
						if (copyApplyActive() && supportsCheckpointFloors()) {
							reserveCopyStartBounds(
								copyModeStartTime,
								copyFenceFor(copyModeStartTime, copyOriginAnchors, message[4]?.copyFence, Date.now())
							);
							// a copy that applies no row still skipped the log below its start
							if (!(await persistCopyBounds()) || wsClosed || connectionSuperseded()) {
								if (!connectionSuperseded()) {
									wsClosed = true;
									ws.close(1011, 'Copy fence persistence failed');
								}
								return;
							}
						}
						if (
							copyStartHoldDatabaseForTest &&
							copyStartHoldDatabaseForTest === databaseName &&
							holdsCopyStartFromPeerForTest(remoteNodeName)
						) {
							await holdCopyStartForTest(connectionSuperseded);
							if (connectionSuperseded()) return;
						}
						const cloneAttempt = process.env.HARPER_CLONE_ATTEMPT;
						const sharedStatus = getSharedStatus();
						if (cloneAttempt && sharedStatus) sharedStatus[RECEIVED_VERSION_POSITION] = 0;
						if (databaseName && (cloneAttempt || missingShardingOriginStart(databaseName))) {
							// Durable before the first copied row, so a crash mid-copy leaves the flag, never the ambiguity.
							try {
								// The raw variable outlives the attempt in every worker; only a live attempt counts.
								const flagged = await markReclonedIfLockHistory(
									databaseName,
									missingShardingOriginStart(databaseName) ? undefined : liveCloneAttempt
								);
								if (connectionSuperseded()) return;
								if (flagged) {
									for (const { catalog } of shardingNativeRoots(databaseName)) {
										if (typeof catalog.flush === 'function') await catalog.flush({ allowWriteStall: true });
										else await catalog.flushed; // LMDB exposes its durability barrier as a promise.
										if (connectionSuperseded()) return;
									}
								}
							} catch (error) {
								logger.error?.(connectionId, 'failed to record the clone for record locks', databaseName, error);
								wsClosed = true;
								close(1011, 'Failed to record the clone for record locks');
								return;
							}
						}
						if (cloneAttempt && copyFromNodeId !== undefined) {
							try {
								getDatabaseStores().dbisDB?.remove([Symbol.for('cloneCopyComplete'), copyFromNodeId]);
							} catch (error) {
								closeOnInboundMessageError(error, {
									connectionId,
									logger,
									markInboundClosed: () => (wsClosed = true),
									close,
									reportFailure: reportCloneCopyFailure,
								});
								return;
							}
						}
						if (copyCertification && copyFromNodeId !== undefined) {
							// With no copied key there is no copy cursor, so an interrupted certification of an empty
							// copy would otherwise resume incrementally from the copy's committed sequence.
							try {
								await getDatabaseStores().dbisDB?.put([OWNED_COPY_PENDING, copyFromNodeId], {
									layout: copyCertification.layout,
								});
								if (connectionSuperseded()) return;
							} catch (error) {
								logger.error?.(connectionId, 'failed to record the owned sharding copy', databaseName, error);
								wsClosed = true;
								close(1011, 'Failed to record the owned sharding copy');
								return;
							}
						}
						logger.debug?.(
							connectionId,
							'bulk copy starting from',
							remoteNodeName,
							databaseName ? `(db: "${databaseName}")` : '',
							new Date(copyModeStartTime)
						);
						break;
					}
					case LOG_ANSWER: {
						// the sender replays its whole log, so this route holds its history from the first entry; a
						// copy that starts later replaces this mark (COPY_START marks partial history)
						const peerId = logAnswerAskedOf;
						if (peerId === undefined || inCopyMode || !isValidFrameTxnLogKey(data)) break;
						const generation = typeof message[2] === 'string' ? message[2] : undefined;
						logAnswerAskedOf = undefined;
						if (partialMarked.has(peerId) || pendingRouteState.hasPendingPartialHistory(peerId)) break;
						pendingRouteState.certifiedFrom(peerId, 0, generation, true);
						optimisticCertifiedOrigins.set(peerId, { start: 0, generation });
						// held only in memory until written, and the joiner's first restart drops this connection
						flushRouteState();
						break;
					}
					case ROUTE_WHOLE: {
						const generation = typeof data === 'string' ? data : false;
						const pass = anchoredCopyPass;
						if (generation === false) {
							if (pass) pass.tailProven = false;
							const routeId = routeRowId();
							if (routeId !== undefined) {
								pendingRouteState.copiedWhole(routeId, false);
								flushRouteState();
							}
							break;
						}
						if (!pass || pass.wholeOwnGeneration !== generation || pass.tailProven === false) {
							logger.debug?.(
								connectionId,
								`ignoring a whole-route mark from ${remoteNodeName}: no matching anchored copy`
							);
							break;
						}
						pass.tailProven = generation;
						logger.debug?.(connectionId, `${remoteNodeName} proved its copy whole`, pass.restored);
						// a pass not yet restored grants it when it is (restoreCompletedCopyPass)
						if (pass.restored && pass.routeId !== undefined && !connectionSuperseded()) {
							pendingRouteState.copiedWhole(pass.routeId, generation);
							flushRouteState();
						}
						break;
					}
					case OWN_ORIGIN_SENT: {
						const epoch = ownOriginRecoveryRequested;
						if (epoch === undefined || data?.epoch !== epoch || !databaseName) break;
						if (ownOriginRecoveryRequestId !== undefined && data.request !== ownOriginRecoveryRequestId) break;
						ownOriginRecoveryRequested = undefined;
						const pass = ownOriginPass;
						if (!(await whenSubscriptionResolved()) || wsClosed || connectionSuperseded()) break;
						const report = {
							epoch,
							...(isValidFrameTxnLogKey(data.purgedThrough) && { purgedThrough: data.purgedThrough }),
							...(data.failed === true && { failed: true }),
						};
						const peer = remoteNodeName;
						const reportDatabase = databaseName;
						const rootStore = (auditStore ?? getDatabaseStores().auditStore)?.rootStore;
						// its onCommit runs only after every entry received before it committed
						const barrierEvent: any = {
							type: 'end_txn',
							remoteNodeIds: [],
							txnStream,
							onFailure(error: unknown, position: number) {
								askOwnOriginAgain();
								return onFrameFailure(error, position);
							},
							onCommit() {
								// a returned row is recovered only once its blobs are saved
								Promise.allSettled(outstandingBlobsToFinish.slice()).then(() => {
									if (connectionSuperseded()) return;
									if (hasBlobGap || ownOriginFrameSkips > pass.skipsBefore) askOwnOriginAgain();
									else settleOwnOriginReport(reportDatabase, peer, report, rootStore, askOwnOriginAgain);
								});
							},
						};
						if (tableSubscriptionToReplicator.send(barrierEvent) === false) askOwnOriginAgain();
						break;
					}
					case COPY_COMPLETE:
						// Copy signalled complete. Stay in copy mode so batches still committing keep advancing the
						// cursor; maybeFinishCopy exits copy mode and clears the cursor once those commits drain.
						copyCompleteReceived = true;
						if (copyTailTieBelowKey) {
							copyTailTieBelowKey = Date.now() + COPY_TAIL_CLOCK_SKEW_MS;
							// the log store itself, not the STORAGE_IS_ROCKSDB snapshot, which can misreport the engine in a worker
							copyTailSourceBound =
								(auditStore ?? getDatabaseStores().auditStore)?.reusableIterable === true && isValidFrameTxnLogKey(data)
									? data
									: undefined;
							copyTailSourceOpen = copyTailSourceBound !== undefined;
						}
						if (currentCopyPass && currentCopyPass.passId === copyWatermark.currentPass)
							currentCopyPass.completeReceived = true;
						// No more copy frames will arrive, so stop watching for copy-progress stalls now rather
						// than leaving the timer to wake the event loop until the commit drain finishes (#453).
						copyProgressWatchdog?.stop();
						copyCompleteAt = performance.now();
						maybeFinishCopy();
						if (inCopyMode && !connectionSuperseded()) copyFinalizeWatchdog?.reset();
						logger.debug?.(connectionId, 'bulk copy complete from', remoteNodeName);
						break;
					case CONFIRMATION_MARKER: {
						if (!Number.isSafeInteger(data) || data <= 0 || projectionCopy) break;
						if (!(await whenSubscriptionResolved()) || wsClosed || connectionSuperseded()) return;
						const marker = data;
						const event = seqUpdateEndTxn(clampedPosition());
						const priorOnCommit = event.onCommit;
						event.onCommit = function () {
							const result = priorOnCommit?.call(this);
							if (result?.then) return result.then(() => acknowledgeConfirmationMarker(marker));
							acknowledgeConfirmationMarker(marker);
							return result;
						};
						tableSubscriptionToReplicator.send(event);
						break;
					}
					case SEQUENCE_ID_UPDATE:
						refreshShardingAdmission();
						if (!admitsIncomingOrigins(message[2])) return;
						// we need to record the sequence number that the remote node has received
						lastSequenceIdReceived = data;
						// The resume cursor is persisted by the subscription queue, so this needs the resolved
						// subscription just like the record path below (harper-pro#622).
						if (!(await whenSubscriptionResolved()) || wsClosed || connectionSuperseded()) return;
						// Clamp: a sequence-id update carries no commit/blob-durability gate, so while any blob is not
						// yet durable it must not push the resume cursor past the last fully-durable point (same as the
						// inline REMOTE_SEQUENCE_UPDATE branch below). seqUpdateEndTxn also gates copy-apply durability.
						tableSubscriptionToReplicator.send(
							seqUpdateEndTxn(
								cursorBlockedByBlob() ? lastDurableSequenceId : lastSequenceIdReceived,
								receivedOriginFloors(message[2])
							)
						);
						getSharedStatus();
						replicationSharedStatus[RECEIVED_VERSION_POSITION] = Math.max(
							// ensure monotonicity
							lastSequenceIdReceived,
							replicationSharedStatus[RECEIVED_VERSION_POSITION]
						);

						replicationSharedStatus[RECEIVED_TIME_POSITION] = Date.now();
						replicationSharedStatus[RECEIVING_STATUS_POSITION] = RECEIVING_STATUS_WAITING;
						break;
					case BLOB_CHUNK: {
						if (inCopyMode) noteCopyProgress(); // copy blob chunk arriving — the copy is advancing (#453)
						// this is a blob chunk, we need to write it to the blob store
						const blobInfo = message[1];
						const { fileId, transferId, size, finished, error, errorCode, errorStatus, codec } = blobInfo;
						const streamKey = getBlobTransferKey(fileId, transferId);
						let stream = blobsInFlight.get(streamKey);
						logger.debug?.(
							'Received blob',
							fileId,
							'has stream',
							!!stream,
							'connectedToBlob',
							!!stream?.connectedToBlob,
							'length',
							message[2].length,
							'finished',
							finished
						);

						if (skippedBlobIds.has(streamKey)) {
							// The record that announced these bytes was skipped as an identity tie. Drop the chunk rather
							// than let it open (or feed) a reader-less stream holding the whole blob until the sweep.
							dropDiscardedChunk(
								streamKey,
								fileId,
								finished,
								blobsInFlight,
								skippedBlobIds,
								(id) => registerBlobReceiveInFlight(id, auditStore?.rootStore),
								(id) => unregisterBlobReceiveInFlight(id, auditStore?.rootStore)
							);
							break;
						}
						if (stream?.writableEnded && !stream.destroyed && !stream.connectedToBlob) {
							// A completed transfer gets no more chunks, so this one is the same file sent again (a
							// superseding subscription's replay): take it in place of the unclaimed copy.
							blobsInFlight.delete(streamKey);
							orphanedBlobs.forget(streamKey);
							unregisterBlobReceiveInFlight(stream.fileId, auditStore?.rootStore);
							stream.destroy();
							stream = undefined;
						}
						if (!stream) {
							stream = createBlobReceiveStream(blobTimeout);
							stream.fileId = fileId;
							// expectedSize is set only by the validated assignment below, so an invalid first
							// size (NaN/Infinity/negative) is never stored — a codec is then refused without a
							// valid size rather than binding to a bad bound.
							blobsInFlight.set(streamKey, stream);
							registerBlobReceiveInFlight(fileId, auditStore?.rootStore);
						}
						// Only ever store a valid size, and freeze it once a codec is bound: a codec-less chunk
						// carries no codec to violate, so without the freeze a peer could announce a small size
						// alongside the codec (passing the codec-binding guard below) and then widen it with a
						// later codec-less chunk, disabling createRepairInflater's output cap on a compressed
						// repair delivery.
						if (size !== undefined && Number.isSafeInteger(size) && size >= 0 && stream.codec === undefined)
							stream.expectedSize = size;
						if (codec !== undefined && !stream.destroyed) {
							// The codec decides the on-disk header the save stamps from its first byte, so it binds
							// immutably to the transfer: unknown, unadvertised, changed mid-transfer, or announced
							// after the record attached its save is a protocol violation, not something to adapt to.
							// A valid size is required alongside it: the inflated length is the only bound on a raw
							// body, so a non-finite/negative size (NaN, Infinity) would leave the repair inflater's
							// output cap disabled — a compression-bomb hole — and must be rejected like a missing one.
							const codecViolation =
								codec !== 'deflate' || !localAcceptedBlobCodecs.has(codec)
									? 'is not an accepted codec'
									: !Number.isSafeInteger(size) || size < 0
										? 'was announced without a valid size'
										: stream.codec === undefined && stream.connectedToBlob
											? 'arrived after the record began saving'
											: stream.codec !== undefined && stream.codec !== codec
												? 'changed mid-transfer'
												: undefined;
							if (codecViolation) {
								stream.destroy(
									new Error(`Blob codec '${codec}' for ${fileId} from ${remoteNodeName} ${codecViolation}`)
								);
							} else {
								stream.codec = codec;
							}
						}
						stream.lastChunk = Date.now();
						const blobBody = message[2];
						recordAction(
							blobBody.byteLength,
							'bytes-received',
							`${remoteNodeName}.${databaseName}`,
							'replication',
							'blob'
						);
						try {
							if (finished) {
								if (error) {
									// the stream already carries a no-op 'error' listener from createBlobReceiveStream
									const blobError = new Error(
										'Blob error: ' + error + ' for record ' + (stream.recordId ?? 'unknown') + ' from ' + remoteNodeName
									);
									// A PERMANENT source failure — the blob is gone (ENOENT/404) or confidently
									// corrupt/incomplete (500, harper-pro#429) at the origin — is unrecoverable:
									// re-streaming reproduces it, so the save `.catch` advances the resume cursor past
									// it instead of holding forever (harper-pro#403). A transient source read fault
									// (EIO, EMFILE, timeout, 503 write-in-progress) is left UNMARKED so the receiver
									// holds the gap and a reconnect retries. An older sender that sends neither
									// `errorCode` nor `errorStatus` also stays unmarked — the safe (hold) default for a
									// mixed-version cluster. A 503 additionally carries its status so the save `.catch`
									// can charge the cross-reconnect escalation budget (harper-pro#432).
									if (isPermanentSourceBlobErrorCode(errorCode, errorStatus)) markSourceBlobUnavailable(blobError);
									else markSourceBlobStatus(blobError, errorStatus);
									stream.destroy(blobError);
								} else if (stream.destroyed || stream.writableEnded) {
									// The stream was torn down mid-blob and intentionally left in blobsInFlight
									// (see the destroyed branch below) so intervening chunks were dropped rather
									// than recreating a reader-less stream. Now that the blob is complete it will
									// never connect to a record — forget it instead of writing to a dead stream.
									blobsInFlight.delete(streamKey);
									orphanedBlobs.forget(streamKey);
									unregisterBlobReceiveInFlight(stream.fileId, auditStore?.rootStore);
								} else {
									stream.end(blobBody);
									if (!stream.connectedToBlob && !stream.destroyed)
										orphanedBlobs.completedUnconnected(streamKey, stream);
								}
								if (stream.connectedToBlob) blobsInFlight.delete(streamKey);
							} else if (stream.destroyed || stream.writableEnded) {
								// The stream was already torn down before this mid-blob chunk arrived —
								// typically because saveBlob's pipeline failed (e.g. ENOENT on
								// createWriteStream) and destroyed the PassThrough source, firing 'close'.
								// We must NOT fall into the backpressure branch below: writing to a dead
								// stream returns false, and pausing to wait for a 'drain'/'close' that has
								// already fired strands the pause reason forever, wedging the entire
								// receive loop (observed in prod: receiver goes silent, sender stuck
								// reconnecting, replication never recovers). Drop the orphaned chunk.
								// Deliberately keep the dead stream in blobsInFlight: deleting it here would
								// make the next chunk for this fileId recreate a fresh, reader-less PassThrough
								// that backpressures and re-wedges the WS. Holding the destroyed stream routes
								// every subsequent chunk back through this branch (dropped), and it is removed
								// when the final chunk arrives (above) or by the blobsTimer timeout sweep.
							} else if (!stream.write(blobBody)) {
								// The PassThrough's internal queue is over its HWM, meaning the downstream
								// file write (via pipeline in saveBlob) can't keep up. Pause the WS until the
								// stream drains so blob chunks don't accumulate in memory faster than they
								// can be flushed to disk.
								if (stream.destroyed || stream.writableEnded) {
									// write() itself may have torn the stream down (e.g. a late error). If so,
									// 'drain'/'close' won't arrive — skip pausing rather than strand the reason.
									// Keep the dead stream in blobsInFlight for the same reason as above.
								} else if (!stream.connectedToBlob) {
									// No consumer is attached yet: the blob's chunks have outrun its record, so
									// saveBlob — the only thing that drains this PassThrough — has not started
									// (receiveBlobs sets connectedToBlob when the record is decoded). Pausing here
									// would block the very record that attaches the consumer behind the pause,
									// stranding it forever (the same wedge class as the destroyed/ended guard above,
									// but for a not-yet-connected stream — the base-copy receive deadlock). Let the
									// chunk buffer instead; saveBlob attaches and drains it once the record arrives.
									// The sender's in-flight cap does NOT bound this (a blob leaves it once sent, not
									// once attached); what does is that its record arrives within the next record frame,
									// so createOrphanedBlobReclaimer releases a completed stream whose record never came
									// (harper-pro#659), and the blobsTimer sweep one that never completes.
								} else {
									addPauseReason();
									const release = () => {
										stream.off('drain', release);
										stream.off('close', release);
										// Consumer-progress tick for pauseStallWatchdog: the blob's buffered bytes drained to
										// disk — progress that survives the pause even if another reason keeps the socket
										// paused after this one clears (harper-pro#466).
										consumerProgress++;
										removePauseReason();
									};
									stream.on('drain', release);
									stream.on('close', release);
								}
							}
						} catch (error) {
							logger.error?.(
								`Error receiving blob for ${stream.recordId} from ${remoteNodeName} and streaming to storage`,
								error
							);
							blobsInFlight.delete(streamKey);
							if (!stream.connectedToBlob) unregisterBlobReceiveInFlight(stream.fileId, auditStore?.rootStore);
						}
						break;
					}
					case GET_RECORD: {
						// this is a request for a record, we need to send it back
						const requestId = data;
						let responseData: Buffer;
						try {
							const recordId = message[3];
							const previous = recordRequestTables.get(tableId);
							const tableName = message[4] ?? previous?.name;
							// Resolved per request, not cached: a cached class outlives a drop.
							const table = tables && Object.hasOwn(tables, tableName) ? tables[tableName] : undefined;
							// A subscription uses this sender's ids. An older repair client may send
							// its own id; announcing under it could replace another streamed table's decoder.
							if (!table || !tableReplicates(table) || (activeNodeSubscriptions && tableId !== table.tableId)) {
								// One wording for every case, so a guessing peer cannot tell them apart.
								logger.warn?.(
									connectionId,
									'Refusing record request for',
									databaseName,
									tableName,
									'from',
									remoteNodeName
								);
								ws.send(
									encode([
										GET_RECORD_RESPONSE,
										requestId,
										{ error: `Table ${databaseName}.${tableName} is not available for replication` },
									])
								);
								break;
							}
							if (
								table.residency &&
								(missingShardingOriginStart(databaseName) || databaseBaselineHoldReason(table.primaryStore.rootStore))
							) {
								ws.send(
									encode(
										peerCapabilitiesLearned && peerSupportsResidencyNotResident(peerCapabilities)
											? [GET_RECORD_RESPONSE, requestId, false]
											: [GET_RECORD_RESPONSE, requestId, { error: 'Owned sharding data is not certified on this node' }]
									)
								);
								break;
							}
							const encoder = table.primaryStore.encoder;
							// Read an exact-sized, stable value before its dictionaries: another worker may
							// commit a record with a new structure between these reads.
							const binaryEntry = encoder.isRocksDB
								? table.primaryStore.getBinarySync(recordId)
								: table.primaryStore.getBinary(recordId);
							// A subsequent dictionary read also changes LMDB's thread-local last version.
							const recordVersion = encoder.isRocksDB
								? undefined
								: (lmdbGetLastVersion ??= (require('lmdb') as typeof import('lmdb')).getLastVersion)();
							// Local encoder arrays can lag another worker's writes. Check durable counts,
							// but avoid rebuilding unchanged dictionaries or loading them for a repeat miss.
							// The receiver also takes the table's schema from this frame. Schema reloads edit
							// `attributes` in place, so compare the version they bump, not the array.
							const counts = binaryEntry && previous?.table === table ? encoder.getStructureCounts() : undefined;
							if (
								previous?.table !== table ||
								previous.schemaVersion !== table.schemaVersion ||
								previous.schemaDefined !== table.schemaDefined ||
								(counts && (previous.typedLength !== counts.typed || previous.structureLength !== counts.classic))
							) {
								encoder._mergeStructures(encoder.getStructures());
								const typedLength = encoder.typedStructs?.length ?? 0;
								const structureLength = encoder.structures?.length ?? 0;
								ws.send(
									encode([
										TABLE_FIXED_STRUCTURE,
										{
											typedStructs: encoder.typedStructs,
											structures: encoder.structures,
											attributes: table.attributes,
											schemaDefined: table.schemaDefined,
											...catalogExpiration(table),
											...(peerSupportsResidencySlots(peerCapabilities) && table.residency
												? { residency: table.residency }
												: {}),
											createdTime: advertisedCreatedTime(table),
										},
										tableId,
										table.tableName,
									])
								);
								recordRequestTables.set(tableId, {
									name: tableName,
									table,
									typedLength,
									structureLength,
									schemaVersion: table.schemaVersion,
									schemaDefined: table.schemaDefined,
								});
							}
							if (binaryEntry) {
								let valueBuffer = table.primaryStore.decoder.decode(binaryEntry, { valueAsBuffer: true });
								const entry: any = lastMetadata || {};
								if (
									entry[METADATA] & (INVALIDATED | REPLICA) ||
									(table.residency &&
										!table
											.getRecordResidency({ key: recordId, residencySlot: entry.residencySlot })
											.includes(server.hostname))
								) {
									ws.send(
										encode(
											peerCapabilitiesLearned && peerSupportsResidencyNotResident(peerCapabilities)
												? [GET_RECORD_RESPONSE, requestId, false]
												: [GET_RECORD_RESPONSE, requestId]
										)
									);
									break;
								}
								// RocksDB carries the version inline; unwrap its metadata's value bytes.
								if (encoder.isRocksDB) {
									if (valueBuffer === entry) {
										valueBuffer = entry.value;
									}
								} else {
									entry.version = recordVersion;
								}
								if (entry[METADATA] & HAS_BLOBS) {
									// if there are blobs, we need to find them and send their contents
									// but first, the decoding process can destroy our buffer above, so we need to copy it
									valueBuffer = Buffer.from(valueBuffer);
									decodeWithBlobCallback(
										() => table.primaryStore.decoder.decode(binaryEntry),
										(blob) => sendBlobs(blob, recordId),
										table.primaryStore.rootStore
									);
								}
								const answer: any = {
									value: valueBuffer,
									expiresAt: entry.expiresAt,
									version: entry.version,
									residencyId: entry.residencyId,
									residencySlot: entry.residencySlot,
									nodeId: entry.nodeId,
									// the writer by name: the reader's retrieval socket has no map for this node's ids, and an
									// id this node cannot name is left unnamed rather than claimed
									originNode:
										(entry.nodeId ?? 0) === ownNodeIdOf(table.auditStore)
											? server.hostname
											: getNodeNameForId(table.auditStore, entry.nodeId ?? 0, true),
									user: entry.user,
								};
								// every uncertified answer encodes as before
								const fullWriteHead = fullWriteHeadKey(entry[METADATA], entry);
								if (fullWriteHead !== undefined) answer.fullWriteHead = fullWriteHead;
								responseData = encode([GET_RECORD_RESPONSE, requestId, answer]);
							} else {
								responseData = encode([GET_RECORD_RESPONSE, requestId]);
							}
						} catch (error) {
							if (supersededOrClosed()) break;
							responseData = encode([
								GET_RECORD_RESPONSE,
								requestId,
								{
									error: error.message,
								},
							]);
						}
						ws.send(responseData);
						break;
					}
					case GET_RECORD_RESPONSE: {
						// this is a response to a record request, we need to resolve the promise
						const pending = awaitingResponse.get(message[1]);
						if (!pending) break;
						const { resolve, reject, tableId, key, table: requestedTable, repair } = pending;
						const entry = message[2];
						let inPlaceTargets = !pending.drainOnly && repair && entry && sweepRepairTargets(entry, repair);
						let rowWasRead = false;
						if (inPlaceTargets) {
							rowWasRead = true;
							if (!(await storedRowStillMatches(requestedTable, key, repair))) inPlaceTargets = undefined;
						}
						// The request may have timed out, or the link closed, while the stored row was read.
						if (pending.drainOnly || (rowWasRead && awaitingResponse.get(message[1]) !== pending)) {
							awaitingResponse.delete(message[1]);
							const drained = drainOnlyRequests.indexOf(message[1]);
							if (drained > -1) drainOnlyRequests.splice(drained, 1);
							// Consumed like any sweep answer minus the in-place write: a peer coalesces one file's transfer
							// across the records that reference it, so a live delivery may share these chunks and adopt
							// the fresh file. The file goes unless a delivery or the stored row took it.
							const decoder = tableDecoders[tableId];
							if (wsClosed || !entry?.value || !decoder?.decoder) break;
							// the slot may name another table by now; its decoder cannot read this record
							if (requestedTable && decoder.name !== requestedTable.tableName) break;
							if (peerGenerationRefused(decoder)) {
								discardRecordBlobs({ getBinaryValue: () => entry.value, recordId: key } as any, decoder);
								break;
							}
							let lateBlobs: any[] | undefined;
							const lateSaves: Promise<unknown>[] = [];
							decodeBlobsWithWrites(
								() => decoder.decoder.decode(entry.value),
								auditStore?.rootStore,
								(remoteBlob) => {
									const localBlob = receiveBlobs(
										remoteBlob,
										key,
										undefined,
										undefined,
										decoder.name,
										undefined,
										undefined,
										true
									);
									(lateBlobs ??= []).push(localBlob);
									const saving = sweepSaves?.get(localBlob);
									if (saving) lateSaves.push(saving);
									return localBlob;
								}
							);
							// The cleanup delay starts once the bytes are in, so a long transfer a live delivery joins late
							// is not queued for deletion while it is still arriving.
							if (lateBlobs)
								void Promise.allSettled(lateSaves).then(() =>
									scheduleNotKeptCleanup(async () => {
										let retained: Set<string> | undefined;
										try {
											retained = collectRetainedFileIds((await requestedTable?.primaryStore.getEntry(key))?.value);
										} catch {
											// the table is gone: no row of it can hold these files
										}
										for (const blob of lateBlobs) {
											try {
												if (sweepMintedBlobs?.has(blob) && !retained?.has(getFileId(blob))) deleteBlob(blob);
											} catch (error) {
												logger.debug?.(connectionId, 'Could not clean up a late answer blob of', key, error);
											}
										}
									})
								);
							break;
						}
						if (entry?.error) reject(new Error(entry.error));
						else if (entry && (!tableDecoders[tableId]?.decoder || peerGenerationRefused(tableDecoders[tableId]))) {
							if (tableDecoders[tableId]?.decoder && entry.value)
								discardRecordBlobs({ getBinaryValue: () => entry.value, recordId: key } as any, tableDecoders[tableId]);
							reject(
								new Error(`No usable structure for table id ${tableId}; the peer's generation of the table was refused`)
							);
						} else if (entry) {
							let blobsToDelete: any[];
							let sweepSettles: Promise<unknown>[] | undefined;
							let repairIndex = 0;
							decodeBlobsWithWrites(
								() => {
									const record = tableDecoders[tableId].decoder.decode(entry.value);
									entry.value = record;
									entry.key = key;
									if (repair) entry.blobsSettled = Promise.all(sweepSettles ?? []);
									// the row write must not hold up later frames on this socket
									void resolve(entry).then((kept) => {
										if (!kept && blobsToDelete) {
											// The blobs are asynchronously used, and it is very difficult to actually know
											// when they can be safely deleted (we might be able to use a WeakRef with CleanupRegistry).
											// For now, this should give us plenty of time and provide adequate cleanup measures.
											// A concurrent fetch of the same record shares these files, so only the ones the
											// row does not reference by then go. A sweep's delay starts once its saves settle.
											const removeUnkept = async () => {
												let retained: Set<string> | undefined;
												try {
													retained = collectRetainedFileIds((await requestedTable?.primaryStore.getEntry(key))?.value);
												} catch {
													// the table is gone: no row of it can hold these files
												}
												for (const blob of blobsToDelete) {
													try {
														if (
															!retained?.has(getFileId(blob)) &&
															!inPlaceRepairedBlobs.has(blob) &&
															(!repair || sweepMintedBlobs?.has(blob))
														)
															deleteBlob(blob);
													} catch (error) {
														logger.debug?.(connectionId, 'Could not clean up a fetched blob of', key, error);
													}
												}
											};
											if (repair)
												void Promise.allSettled(sweepSettles ?? []).then(() => scheduleNotKeptCleanup(removeUnkept));
											else scheduleNotKeptCleanup(removeUnkept);
										}
									});
								},
								auditStore?.rootStore,
								(remoteBlob) => {
									const localBlob = receiveBlobs(
										remoteBlob,
										key,
										undefined,
										inPlaceTargets?.[repairIndex++],
										tableDecoders[tableId]?.name,
										undefined,
										undefined,
										repair !== undefined
									);
									// track the blobs that were written in case we need to delete them if the record is not kept as a replica
									// Never a file a stored record references: an in-place repair, perhaps another fetch's.
									if (!inPlaceRepairedBlobs.has(localBlob) && (!repair || sweepMintedBlobs?.has(localBlob)))
										(blobsToDelete ??= []).push(localBlob);
									const saving = repair && sweepSaves?.get(localBlob);
									if (saving) (sweepSettles ??= []).push(saving);
									return localBlob;
								}
							);
						} else resolve(entry === false ? false : undefined);
						awaitingResponse.delete(message[1]);
						break;
					}
					case SUBSCRIPTION_UPDATE: {
						updateSendingSubscription?.(data);
						break;
					}
					case SUBSCRIPTION_REQUEST: {
						if (missingShardingOriginStart(databaseName)) {
							wsClosed = true;
							close(
								1011,
								'Sharding source has no frozen origin start; restore its complete audit or use a new node name'
							);
							return;
						}
						if (
							!residencyIdentityBound &&
							Object.values(databases[databaseName] ?? {}).some((Table) => Table.residency)
						)
							throw new Error('Sharding requires a configured peer identity');
						const receiverShard = residencyIdentityBound
							? agreedPeerShard(remoteNodeName, announcedPeerShard)
							: undefined;
						const receiverLayout =
							receiverShard === undefined ? undefined : shardingSourceAgreement(databaseName, receiverShard);
						const restrictedSendingOrigins =
							!!receiverLayout && shardingSourceCertificate(databaseName) !== receiverLayout;
						// a peer too old to declare it: a wrong guess of copy is a held, reported refusal, a wrong replay loses rows
						const refusesCopies = receiverRefusesCopies(data, getThisNodeName(), restrictedSendingOrigins);
						const sendingProjection = data.some((node) => node.shardingProjection === true);
						if (sendingProjection && !receiverLayout)
							throw new Error('Sharding projection requires authenticated owned slots');
						const nodeSubscriptions = restrictedSendingOrigins
							? data.filter((node) => node.name === getThisNodeName())
							: data;
						const excludedNodes: string[] | undefined = restrictedSendingOrigins ? undefined : message[2]; // use the third argument for exclusion list
						const ownOriginRange = excludedNodes
							? findOwnOriginRecoveryRange(
									nodeSubscriptions,
									remoteNodeName,
									peerCapabilitiesLearned && peerSupportsOwnOriginRecovery(peerCapabilities)
								)
							: undefined;
						let ownOriginRangeSettled = false;
						// an exclusion of the recovery origin skips its records, so the pass cannot vouch for them
						let ownOriginRangeCut = false;
						if (ownOriginRange && !excludedNodes.includes(ownOriginRange.name)) excludedNodes.push(ownOriginRange.name);
						const subscriptionSetupRequestId = message[3];
						let requestedOriginCursors: Record<string, number> | undefined =
							peerCapabilitiesLearned && peerSupportsOriginCursors(peerCapabilities)
								? Object.fromEntries(parseOriginKeyMap(message[4]))
								: undefined;
						// permission check to make sure that this node is allowed to subscribe to this database, that is that
						// we have publish permission for this node/database
						let subscriptionToHdbNodes, whenSubscribedToHdbNodes;
						let sentNodeIds = new Set<number>();
						let closed = false;
						let auditLogIterable: Iterable<AuditRecord> & {
							removeLog?: (name: string) => void;
							addLog?: (name: string) => void;
						}; // reusable iterator for a subscription
						// The log whose boundary `auditLogIterable` was built to resume PAST, when it was built as an
						// append-order range; undefined for an ordinary timestamp range. Needed because
						// `exactStartFailures` is NOT a boundary-health signal on its own: the aggregate iterator records
						// an expected start for every log named in `startByLog`, `exactStart` or not, and reports
						// `missing` whenever the first entry's key differs from the cursor — which is the ordinary,
						// healthy case for a plain resume. Only a log we actually asked to resume past can fail closed.
						let boundaryLogName: string | undefined;
						// Until a drained pass proves a floor, `ownLogRange` reads this node's log past the receiver's anchor
						// in append order with no key filter, and the other logs' range excludes it (harper-pro#1454).
						let ownLogAnchor: number | undefined;
						let ownLogFromStart = false;
						let ownLogRange: any;
						let ownLogRangeFailed = false;
						let ownLogMaxKeySent = 0;
						// an own-log range stopped at a corrupt frame, reported and recovered like the main range
						let ownLogCorruptRange: any;
						const ownLogSlice = { drained: true };
						let subscribedNodeIds: Array<boolean | { startTime: number; endTime?: number }> | undefined; // map of node IDs to their subscription time ranges
						// `liveStartByLog` is the live incremental range's own map, so an `includeNodes` update reaches the range
						let originFloors: Map<string, number> | undefined;
						let originFloorById: number[] | undefined;
						let liveStartByLog: Map<string, number> | undefined;
						const frame = new FrameWriter();
						const settleOwnOriginRange = (recovery: OwnOriginRecoveryRange, range: any) => {
							if (closed || wsClosed) return;
							const purgeBound = getLogPurgeBounds(auditStore, recovery.name)?.get(recovery.name);
							const failed = ownOriginRangeCut || range?.failedLogs?.size > 0 || range?.corruptFrameStop?.breaks > 0;
							try {
								ws.send(
									encode([
										OWN_ORIGIN_SENT,
										{
											epoch: recovery.endTime,
											...(subscriptionSetupRequestId !== undefined && { request: subscriptionSetupRequestId }),
											...(purgeBound > recovery.startTime && { purgedThrough: purgeBound }),
											...(failed && { failed: true }),
										},
									])
								);
							} catch (error) {
								// the receiver asks again on its next connection
								logger.warn?.(connectionId, 'could not report returned own-origin writes to', remoteNodeName, error);
								close(1011, 'Could not report returned own-origin writes');
								return;
							}
							logger.debug?.(connectionId, 'returned own-origin writes to', remoteNodeName, databaseName, { failed });
							if (subscribedNodeIds) subscribedNodeIds[getIdOfRemoteNode(recovery.name, auditStore)] = false;
						};
						let skippedMessageSequenceUpdateTimer: ReturnType<typeof setTimeout> | undefined;
						let copying = false;
						if (closeIfQueueRetired(true)) return;
						// dbSubscriptions, not the module-level map: that is the map Replicator.subscribe() resolves
						// from for this connection, so writing anywhere else would leave a placeholder pending forever.
						tableSubscriptionToReplicator = subscriptionForConnection(
							tableSubscriptionToReplicator,
							databaseName,
							dbSubscriptions
						);
						if (!tableSubscriptionToReplicator.then && databaseName !== tableSubscriptionToReplicator.databaseName) {
							logger.error?.(
								'Subscription request for wrong database',
								databaseName,
								tableSubscriptionToReplicator.databaseName
							);
							return;
						}
						logger.debug?.(connectionId, 'received subscription request for', databaseName, 'at', nodeSubscriptions);
						if (tableSubscriptionToReplicator.then)
							logger.debug?.('Waiting for subscription to database ' + databaseName);
						// Local config-route directionality for this peer, resolved once and reused by the send
						// authority gate below and the send-side excludeTables further down. harper-pro#498.
						const sendRoute = getConfigRouteReplicates(options, remoteNodeName);
						const sendRouteDirectional = sendRoute && typeof sendRoute === 'object' ? sendRoute : undefined;
						if (authorization.name) {
							// Send authority (do WE send to this subscriber for this database). A directional config
							// route (the controlled-flow object form) is authoritative — unlike the receive path, the
							// server-side handler has no subscription payload to read routeReplicates from, but it does
							// have the raw replication `options` (with routes). A boolean/subscriptions-only route yields
							// undefined here and keeps the existing dynamic hdb_nodes path. harper-pro#498.
							const configSendDecision = sendRouteDirectional
								? !!(
										sendRouteDirectional.sends ||
										routeEntriesIncludePeer(sendRouteDirectional.sendsTo, remoteNodeName, databaseName)
									)
								: undefined;
							if (configSendDecision === false) {
								// Our config route to this peer does not authorize sending to them for this database;
								// reject up front rather than optimistically wiring up the send path.
								logger.warn?.(
									connectionId,
									`Config route does not authorize sending ${JSON.stringify(String(databaseName))} to declared peer ${JSON.stringify(String(remoteNodeName))} (authenticated as ${JSON.stringify(String(authorization.name))}); closing the subscription`
								);
								closed = true;
								close(1008, `Unauthorized database subscription to ${databaseName}`);
								return;
							}
							// configSendDecision === true → the config route is authoritative (and static until reload),
							// so skip the hdb_nodes auth watch entirely. Only when there is no directional config route
							// (undefined) do we watch the subscriber's hdb_nodes record for dynamic (de)authorization.
							if (configSendDecision === undefined) {
								whenSubscribedToHdbNodes =
									maybeStallSubscriptionSetupForTest(databaseName) ?? getHDBNodeTable().subscribe(authorization.name);
								whenSubscribedToHdbNodes
									.then(async (subscription) => {
										// The setup wait below is bounded. If it timed out and closed this socket before this
										// promise resolved, retire the late subscription instead of leaking a global hdb_nodes
										// listener past the close event.
										if (closed || wsClosed) {
											subscription?.end();
											return;
										}
										subscriptionToHdbNodes = subscription;
										for await (const event of subscriptionToHdbNodes) {
											const shouldClose = await shouldCloseSendAuthWatch(event, authorization.name, databaseName, {
												isClosed: () => closed,
												onReprobeTimeout: () =>
													logger.warn?.(
														connectionId,
														`hdb_nodes row for ${authorization.name} did not decode within ${SEND_AUTH_REPROBE_BUDGET_MS}ms; failing closed so a revocation carried by an undecodable write cannot be missed`
													),
											});
											if (shouldClose) {
												logger.warn?.(
													connectionId,
													`hdb_nodes no longer authorizes ${authorization.name} to receive ${databaseName}; closing the subscription`
												);
												closed = true;
												close(1008, `Unauthorized database subscription to ${databaseName}`);
												return;
											}
										}
										if (!closed && !wsClosed) {
											closed = true;
											close(1011, `Replication authorization watch ended for ${databaseName}`);
										}
									})
									.catch((error) => {
										logger.error?.(connectionId, 'Error subscribing to HDB nodes', error);
										// This catch also receives a throw from the watch loop itself, after the subscription
										// resolved. Logging alone would leave the replay loop running with no live
										// authorization watcher, so a later revocation would go unobserved: fail closed and
										// let the retry rebuild the watch.
										if (!closed && !wsClosed) {
											closed = true;
											close(1011, `Replication authorization watch failed for ${databaseName}`);
										}
									});
							}
						} else if (!hasReplicationPrincipal(authorization)) {
							logger.warn?.(
								connectionId,
								`Credential ${JSON.stringify(String(authorization.username ?? '<unknown>'))} is not authorized to subscribe to ${JSON.stringify(String(databaseName))}: no super_user permission and no replicates grant; closing the subscription`
							);
							ws.send(encode([DISCONNECT]));
							close(1008, `Unauthorized database subscription to ${databaseName}`);
							return;
						}
						// A recovery bound holds this node's sharded writes across restart, so only a subscriber
						// that may receive this database can set one. The hdb_nodes watch above judges the current
						// row asynchronously (an absent row emits nothing); judge it the same way before writing.
						if (residencyIdentityBound && !sendingProjection) {
							if (
								whenSubscribedToHdbNodes &&
								resolveNodeForSendAuth(authorization.name) !== undefined &&
								(await shouldCloseSendAuthWatch({ type: 'put' }, authorization.name, databaseName, {
									isClosed: () => closed || wsClosed,
								}))
							) {
								closed = true;
								close(1008, `Unauthorized database subscription to ${databaseName}`);
								return;
							}
							if (closed || supersededOrClosed()) return;
							const localName = getThisNodeName();
							const requested = Math.max(
								requestedOriginCursors?.[localName] ?? 0,
								...nodeSubscriptions.filter((node) => node.name === localName).map((node) => node.startTime ?? 0)
							);
							try {
								await noteShardingResumeBound(databaseName, requested, remoteNodeName);
							} catch (error) {
								if (!(error instanceof ResidencyPlacementError) || error.statusCode !== 503) throw error;
								logger.debug?.(connectionId, error.message);
								wsClosed = true;
								close(1011, 'Sharding subscription is waiting for local origin certification');
								return;
							}
							if (closed || supersededOrClosed()) return;
						}

						if (auditSubscription) {
							// any subscription will supersede the previous subscription, so end that one
							logger.debug?.(connectionId, 'stopping previous subscription', databaseName);
							auditSubscription.emit('close');
						}
						// a send this connection started earlier may still hold its claim even with no subscription open
						if (peerSupportsBlobResend(peerCapabilities)) blobsBeingSent.superseded();
						activeNodeSubscriptions = nodeSubscriptions;
						updateSendingSubscription = undefined;
						if (nodeSubscriptions.length === 0)
							// this means we are unsubscribing
							return;
						const firstNode = nodeSubscriptions[0];
						// Tables excluded from outgoing replication to this peer+database. Prefer this node's
						// config-route sendsTo (the `sendRoute` resolved above), falling back to the peer's hdb_nodes
						// authorization.replicates.sendsTo for add_node-configured peers. Previously this read only
						// hdb_nodes, so config-route excludeTables never applied on the send side. harper-pro#498.
						const sendsToForExclusions = sendRouteDirectional?.sendsTo
							? sendRouteDirectional.sendsTo
							: authorization?.replicates && typeof authorization.replicates === 'object'
								? authorization.replicates.sendsTo
								: undefined;
						const sendExcludedTables = getExcludedTablesForRouteEntries(
							sendsToForExclusions,
							remoteNodeName,
							databaseName
						);
						// Route exclusions belong here rather than per record: the copy loop opens a row's blobs
						// before the per-record filters run, so a skipped table's blobs would stream anyway.
						// The live database map also reflects drop/recreate replacements.
						const tableToTableEntry = (table) => {
							if (
								table &&
								tableReplicates(liveDeclaration(table, table.tableName)) &&
								!sendExcludedTables?.has(table.tableName) &&
								(firstNode.replicateByDefault
									? !firstNode.tables.includes(table.tableName)
									: firstNode.tables.includes(table.tableName))
							) {
								return { table };
							}
						};
						const liveTableSet = (included: (table: any) => unknown) => {
							const live = getDatabases()[databaseName] ?? {};
							return Object.keys(live)
								.filter((name) => included(live[name]))
								.sort()
								.join('\0');
						};
						const sentTableSet = () => liveTableSet(tableToTableEntry);
						const replicatingTableSet = () =>
							liveTableSet((table) => table && tableReplicates(liveDeclaration(table, table.tableName)));
						const sourceReadiness =
							receiverLayout && !restrictedSendingOrigins
								? shardingNativeRoots(databaseName).map(({ root }) => shardingBaselineState(root, databaseName))
								: [];
						const sourceNotReady = (word: Int32Array) => Atomics.load(word, 0) !== 1;
						// `open`: origins whose part of the queued transaction has had no closing entry read, sent or filtered out
						const currentTransaction = { txnLogKey: 0, open: new Set<number>() };
						const trackOpenTransaction = (auditRecord) => {
							if (auditRecord.endTxn === true) currentTransaction.open.delete(auditRecord.nodeId);
							else currentTransaction.open.add(auditRecord.nodeId);
						};
						let tableById;
						let currentSequenceId = Infinity; // the last sequence number in the audit log that we have processed, set this with a finite number from the subscriptions
						let sentSequenceId; // the last sequence number we have sent
						// The queued frame holds part of a transaction a corrupt frame cut short: sent, the peer would commit half
						// a source transaction and its cursor would pass the rest, so the whole frame is withheld. A frame whose
						// every origin read its closing entry is whole, even when another log's cut transaction shares its key.
						const dropTransactionCutByCorruptFrame = (stoppedRange?: any): boolean => {
							const key = currentTransaction.txnLogKey;
							if (
								currentTransaction.open.size === 0 ||
								(!cutByCorruptFrame(auditLogIterable, key) &&
									!cutByCorruptFrame(ownLogRange, key) &&
									!cutByCorruptFrame(ownLogCorruptRange, key) &&
									!cutByCorruptFrame(stoppedRange, key))
							)
								return false;
							logger.warn?.(
								connectionId,
								`Withholding transaction ${key} from ${remoteNodeName} on ${databaseName}: a corrupt transaction-log frame cut it short`
							);
							frame.position = frame.encodingStart;
							currentTransaction.txnLogKey = 0;
							return true;
						};
						const sendAuditRecord = (
							auditRecord,
							cursor,
							subscriptionNodeId = auditRecord.nodeId,
							encodeCopy?: () => Buffer,
							// a delete a copy sends in place of the publish over it is also selected at the publish's key
							copyHeadKey?: number
						) => {
							if (closed || wsClosed) return;
							if (sourceReadiness.some(sourceNotReady)) throw new Error('Sharding source completeness was revoked');
							if (auditRecord.txnLogKey === currentTransaction.txnLogKey) trackOpenTransaction(auditRecord);
							if (auditRecord.type === 'end_txn') {
								if (currentTransaction.txnLogKey && !dropTransactionCutByCorruptFrame()) {
									if (frame.encodingBuffer[frame.encodingStart] !== 66) {
										logger.error?.(
											new Error('Invalid encoding of message to'),
											remoteNodeName,
											databaseName,
											frame.encodingBuffer
										);
									}
									frame.writeInt(9); // replication message of nine bytes long
									frame.writeInt(REMOTE_SEQUENCE_UPDATE); // action id
									frame.writeFloat64((sentSequenceId = cursor)); // send the log key so we know what sequence number to start from next time.
									sendQueuedData();
								}
								frame.encodingStart = frame.position;
								currentTransaction.txnLogKey = 0;
								return; // end of transaction, nothing more to do
							}
							// Local-only records (e.g. a v4 bridge peer's hdb_nodes row) are never forwarded to
							// peers. The flag rides the audit entry's extendedType, so this is a pure bitmask test
							// on an already-decoded integer — no record value decode is added to the send path.
							if (auditRecord.extendedType & LOCAL_ONLY) {
								return skipAuditRecord();
							}
							// Lock control entries (harper-pro#438) are the first capability-gated frame: a peer that
							// has not advertised `recordLocks` would apply them as records. Skipping one can only
							// cost the requester a 423, never a second holder.
							if (
								isLockControlType(auditRecord.type) &&
								!(peerCapabilitiesLearned && peerSupportsRecordLocks(peerCapabilities))
							) {
								return skipAuditRecord();
							}
							const nodeId = auditRecord.nodeId;
							const tableId = auditRecord.tableId;
							let tableEntry = tableById[tableId];
							if (!tableEntry) {
								tableEntry = tableById[tableId] = tableToTableEntry(tableSubscriptionToReplicator.tableById[tableId]);
								if (!tableEntry) {
									logger.debug?.('Not subscribed to table', tableId);
									return skipAuditRecord();
								}
							}
							const table = tableEntry.table;
							const liveTable = liveDeclaration(table, table.tableName);
							if (!liveTable || !tableReplicates(liveTable)) {
								return skipAuditRecord();
							}
							const primaryStore = table.primaryStore;
							const encoder = primaryStore.encoder;
							// Audit scans provide the canonical origin key; copy-walk records use the cursor supplied
							// by the primary-store iterator and pre-stage-0b producers fall back to the record version.
							const txnLogKey = STORAGE_IS_ROCKSDB
								? (auditRecord.txnLogKey ?? cursor ?? auditRecord.version)
								: auditRecord.version;
							const subscriptionPosition = STORAGE_IS_ROCKSDB ? txnLogKey : cursor;
							// Force a reload the first time this connection touches each table:
							// `primaryStore.encoder` is a process-wide singleton, so its typedStructs
							// may have been populated to a stale length by prior activity on this
							// thread, and this connection's initial TABLE_FIXED_STRUCTURE must reflect
							// what's actually in LMDB right now. After this, HAS_STRUCTURE_UPDATE on
							// subsequent audit records keeps the encoder in sync, since every
							// typed-struct addition produces a flagged audit record. A shared-structure save that
							// throws resets this encoder without an audit record; a pack would reload it, but this
							// path forwards stored bytes, and the peer's decoder is replaced by what is sent below.
							if (
								!tableEntry.structuresLoaded ||
								auditRecord.extendedType & HAS_STRUCTURE_UPDATE ||
								!encoder.typedStructs ||
								encoder.structures.uninitialized ||
								auditRecord.structureVersion > encoder.typedStructs.length + encoder.structures.length
							) {
								// there is a structure update, we need to reload the structure from storage.
								// this is copied from msgpackr's struct, may want to expose as public method
								encoder._mergeStructures(encoder.getStructures());
								if (encoder.typedStructs) encoder.lastTypedStructuresLength = encoder.typedStructs.length;
								tableEntry.structuresLoaded = true;
							}
							const timeRange = subscribedNodeIds?.[subscriptionNodeId];
							// if we have a list of excluded nodes, that means we are including nodes by default so if the nodeId is not
							// in the subscribedNodeIds list, than it matches the subscription
							const matchesSubscription =
								matchesSubscriptionPosition(
									timeRange as any,
									!!excludedNodes,
									originFloorById?.[subscriptionNodeId],
									subscriptionPosition
								) ||
								(copyHeadKey !== undefined &&
									matchesSubscriptionPosition(
										timeRange as any,
										!!excludedNodes,
										originFloorById?.[subscriptionNodeId],
										copyHeadKey
									));
							if (!matchesSubscription) {
								if (DEBUG_MODE)
									logger.trace?.(
										connectionId,
										'skipping replication update',
										auditRecord.recordId,
										'to:',
										remoteNodeName,
										'from:',
										nodeId,
										'subscribed:',
										subscribedNodeIds
									);
								// we are skipping this message because it is being sent from another node, but we still want to
								// occasionally send a sequence update so that if we reconnect we don't have to go back to far in the
								// audit log
								return skipAuditRecord();
							}
							if (DEBUG_MODE)
								logger.trace?.(
									connectionId,
									'sending replication update',
									auditRecord.recordId,
									'to:',
									remoteNodeName,
									'from:',
									nodeId,
									'subscribed:',
									subscribedNodeIds
								);
							let residencyId = auditRecord.residencyId;
							const hasSlot = table.residency && isResidencyRecord(auditRecord.type);
							const slot = hasSlot
								? table.residency.byAttribute
									? auditRecord.residencySlot
									: table.getResidencySlot(auditRecord.recordId)
								: undefined;
							const residency = hasSlot
								? residencyOwners(table.databaseName, slot, table.residency.slots)
								: getResidence(residencyId, table);
							if (hasSlot) {
								if (receiverMembership !== server.shards) {
									receiverMembership = server.shards;
									receiverShardKnown = Array.from(server.shards?.values() ?? []).some((members) =>
										members.some((node: any) => (typeof node === 'string' ? node : node.name) === remoteNodeName)
									);
									receiverShardKnown ||= peerExplicitlyUnsharded;
									if (!receiverShardKnown && !peerShardAnnounced) {
										const Nodes = getHDBNodeTable();
										const peer = Nodes.primaryStore.getEntry(remoteNodeName);
										receiverShardKnown = Boolean(
											peer?.value?.url &&
											peer.value.shard === undefined &&
											peer.nodeId &&
											getNodeNameForId(Nodes.auditStore, peer.nodeId, true) === remoteNodeName
										);
									}
								}
								if (!receiverShardKnown)
									throw new Error(`Unknown shard for peer ${remoteNodeName}; holding replication`);
								if (!residency.includes(remoteNodeName) && !hasStoredIndexes(table)) return skipAuditRecord();
								const snapshot = readResidencyMap(table.databaseName);
								if (
									peerSupportsResidencySlots(peerCapabilities) &&
									sentResidencyMaps.get(table.databaseName) !== snapshot.digest
								)
									sendDBSchema(table.databaseName);
							}
							if (hasSlot && residency.includes(remoteNodeName) && auditRecord.type === 'invalidate')
								throw new Error(`A projection cannot fill owned sharding slots on ${remoteNodeName}`);
							let previousResidencyId;
							let reframe = false;
							if (hasSlot) {
								residencyId = slotWireReferences.reference(
									table,
									slot,
									peerSupportsResidencySlots(peerCapabilities),
									sendResidencyReference
								);
								previousResidencyId =
									auditRecord.previousResidencySlot === undefined
										? undefined
										: slotWireReferences.reference(
												table,
												auditRecord.previousResidencySlot,
												peerSupportsResidencySlots(peerCapabilities),
												sendResidencyReference
											);
								reframe = true;
							} else if (
								table.residency &&
								(auditRecord.residencySlot !== undefined || auditRecord.previousResidencySlot !== undefined)
							) {
								previousResidencyId = auditRecord.previousResidencyId;
								reframe = true;
							}
							let invalidationEntry;
							if (residency && !residency.includes(remoteNodeName)) {
								// If this node won't have residency, we need to send out invalidation messages
								if (table.residency ? !hasStoredIndexes(table) : table.getResidencyById) {
									return skipAuditRecord();
								}
								if (!hasSlot) previousResidencyId = auditRecord.previousResidencyId;
								// send out invalidation messages
								logger.trace?.(
									connectionId,
									'sending invalidation',
									auditRecord.recordId,
									remoteNodeName,
									'from',
									nodeId
								);
								let extendedType = 0;
								if (residencyId) extendedType |= HAS_CURRENT_RESIDENCY_ID;
								if (previousResidencyId) extendedType |= HAS_PREVIOUS_RESIDENCY_ID;
								let partialRecord = null;
								if (hasStoredIndexes(table)) {
									const fullRecord = getResidencyProjectionRecord(auditRecord, primaryStore, txnLogKey);
									if (fullRecord) partialRecord = residencyStubOf(table, fullRecord);
								}
								invalidationEntry = createWireAuditEntry(auditRecord, {
									tableId,
									nodeId,
									type: auditRecord.type === 'put' || auditRecord.type === 'patch' ? 'invalidate' : auditRecord.type,
									extendedType,
									residencyId,
									previousResidencyId,
									encodedRecord: encoder.encode(partialRecord), // use the store's encoder; note that this may actually result in a new structure being created
								});
								// entry is encoded, send it after checks for new structure and residency
							}

							// Every skip branch must share the yield budget so the sequence-update timer can fire.
							function skipAuditRecord() {
								logger.trace?.(connectionId, 'skipping audit record', auditRecord.recordId);
								if (!skippedMessageSequenceUpdateTimer) {
									skippedMessageSequenceUpdateTimer = setTimeout(() => {
										skippedMessageSequenceUpdateTimer = undefined;
										if (closed || wsClosed || copying || currentTransaction.txnLogKey) return;
										// check to see if we are too far behind, but if so, send a sequence update
										if ((sentSequenceId || 0) + SKIPPED_MESSAGE_SEQUENCE_UPDATE_DELAY / 2 < currentSequenceId) {
											if (DEBUG_MODE)
												logger.trace?.(connectionId, 'sending skipped sequence update', currentSequenceId);
											ws.send(encode([SEQUENCE_ID_UPDATE, currentSequenceId]));
										}
									}, SKIPPED_MESSAGE_SEQUENCE_UPDATE_DELAY).unref();
								}
								return yieldSendLoop();
							}
							if (!sentNodeIds.has(auditRecord.nodeId)) {
								sentNodeIds.add(auditRecord.nodeId);
								// If this is a nodeId that we have not sent yet, send a message to the remote node with the node id
								// mapping, indicating how each node name is mapped to a short id
								// and a list of the node names that are subscribed to this node
								ws.send(
									encode([
										NODE_NAME_TO_ID_MAP,
										exportIdMappingWithUnnamed(tableSubscriptionToReplicator.auditStore, sentNodeIds),
										nodeSubscriptions.map(({ name }) => name),
									])
								);
							}

							// Copy encoding starts blob transfers and may add encoder structures. Do it only
							// after placement selects a complete body, before advertising those structures.
							if (!invalidationEntry && encodeCopy) auditRecord.encoded = encodeCopy();
							const typedStructs = encoder.typedStructs;
							const structures = encoder.structures;
							// A table stamped since its structure went out (an upgraded node's unstamped generation, judged newer than
							// a drop) is sent again: the peer refused the unstamped one and skips its records until it sees the stamp.
							if (
								typedStructs?.length != tableEntry.typed_length ||
								structures.length != tableEntry.structure_length ||
								table.createdTime !== tableEntry.createdTime
							) {
								tableEntry.typed_length = typedStructs?.length;
								tableEntry.structure_length = structures.length;
								tableEntry.createdTime = table.createdTime;
								// the structure used for encoding records has changed, so we need to send the new structure
								logger.debug?.(connectionId, 'send table struct', tableEntry.typed_length, tableEntry.structure_length);
								if (!tableEntry.sentName) {
									tableEntry.sentName = true;
								}
								ws.send(
									encode([
										TABLE_FIXED_STRUCTURE,
										{
											typedStructs,
											structures,
											attributes: table.attributes,
											schemaDefined: table.schemaDefined,
											...catalogExpiration(table),
											...(peerSupportsResidencySlots(peerCapabilities) && table.residency
												? { residency: table.residency }
												: {}),
											createdTime: advertisedCreatedTime(table),
										},
										tableId,
										tableEntry.table.tableName,
									])
								);
							}
							if (!hasSlot && residencyId && !sentResidencyLists[residencyId]) {
								ws.send(encode([RESIDENCY_LIST, residency, residencyId]));
								sentResidencyLists[residencyId] = true;
							}
							if (currentTransaction.txnLogKey !== txnLogKey) {
								// send the queued transaction
								if (currentTransaction.txnLogKey && !dropTransactionCutByCorruptFrame()) {
									if (DEBUG_MODE)
										logger.trace?.(connectionId, 'new txn log key, sending queued txn', currentTransaction.txnLogKey);
									if (frame.encodingBuffer[frame.encodingStart] !== 66) {
										logger.error?.('Invalid encoding of message');
									}
									sendQueuedData();
								}
								currentTransaction.txnLogKey = txnLogKey;
								currentTransaction.open.clear();
								trackOpenTransaction(auditRecord);
								frame.encodingStart = frame.position;
								frame.writeFloat64(txnLogKey);
							}

							/*
						TODO: At some point we may want fancier logic to elide the version when it equals txnLogKey
							and username from subsequent audit entries in multiple entry transactions*/
							if (invalidationEntry) {
								// if we have an invalidation entry to send, do that now
								frame.writeInt(invalidationEntry.length);
								frame.writeBytes(invalidationEntry);
							} else {
								// directly write the audit record.
								const encoded = reframe
									? encodeResidencyWireRecord(auditRecord, residencyId, previousResidencyId)
									: auditRecord.encoded;
								if (auditRecord.extendedType & HAS_BLOBS) {
									// if there are blobs, we need to find them and send their contents
									decodeWithBlobCallback(
										() => auditRecord.getValue(primaryStore),
										(blob) => sendBlobs(blob, auditRecord.recordId),
										primaryStore.rootStore
									);
								}
								// If it starts with the previous local time, we omit that
								const start = encoded[0] === 66 ? 8 : 0;
								frame.writeInt(encoded.length - start);
								frame.writeBytes(encoded, start);
								logger.debug?.(
									'wrote record',
									auditRecord.recordId,
									'length:',
									encoded.length,
									'remoteNode',
									remoteNodeName,
									databaseName
								);
							}
							// wait if there is back-pressure
							if (ws._socket.writableNeedDrain) {
								isPausedForBackPressure = true;
								updateBackPressureRatio();
								return new Promise<void>((resolve) => {
									logger.debug?.(
										`Waiting for remote node ${remoteNodeName} to allow more commits ${ws._socket.writableNeedDrain ? 'due to network backlog' : 'due to requested flow directive'}`
									);
									const onDrain = () => {
										ws.off('close', onClose);
										isPausedForBackPressure = false;
										updateBackPressureRatio();
										// Also wait out blob saturation before admitting the next record; as an
										// else-if this check was unreachable while the socket stayed congested.
										// The !wsClosed guard matters: a drain queued behind the close event would
										// otherwise push onto an already-flushed callback list and park forever.
										if (outstandingBlobsBeingSent >= MAX_OUTSTANDING_BLOBS_BEING_SENT && !wsClosed) {
											blobSentCallbacks.push(resolve);
										} else resolve();
									};
									const onClose = () => {
										// a closed socket never drains; resolve so the loop can observe closed and exit
										ws._socket?.off('drain', onDrain);
										resolve();
									};
									ws._socket.once('drain', onDrain);
									ws.once('close', onClose);
								});
							} else if (outstandingBlobsBeingSent >= MAX_OUTSTANDING_BLOBS_BEING_SENT && !wsClosed) {
								return new Promise((resolve) => {
									blobSentCallbacks.push(resolve);
								});
							} else return yieldSendLoop();
						};
						const sendQueuedData = () => {
							if (closed || wsClosed) return;
							if (frame.position - frame.encodingStart > 8) {
								// if we have more than just a txn time, send it
								// Throw, don't return: a silent return skips this transaction while later ones
								// keep advancing the peer's resume cursor past it, losing it permanently. Throwing
								// closes the leg so it resumes from the un-advanced cursor (as the blob path does).
								if (checkExcessMessageSize(frame.position - frame.encodingStart))
									throw new Error('Replication message too large to send');
								ws.send(frame.encodingBuffer.subarray(frame.encodingStart, frame.position));
								// A frame actually went out: tell the outbound connection so it can reset its reconnect
								// backoff on genuine progress rather than on bare socket-open (harper-pro#339).
								if (!supersededOrClosed()) options.connection?.onFrameSent?.();
								logger.debug?.(connectionId, 'Sent message, size:', frame.position - frame.encodingStart);
								if (databaseName !== 'system') {
									recordAction(
										frame.position - frame.encodingStart,
										'bytes-sent',
										`${remoteNodeName}.${databaseName}`,
										'replication',
										'egress'
									);
								}
							} else logger.debug?.(connectionId, 'skipping empty transaction');
						};

						let subscriptionResidencySender: ReturnType<typeof registerResidencySender>;
						auditSubscription = new EventEmitter();
						auditSubscription.once('close', () => {
							closed = true;
							clearTimeout(skippedMessageSequenceUpdateTimer);
							subscriptionResidencySender?.close();
							subscriptionToHdbNodes?.end();
							wakeSender?.(); // an idle sender settles now rather than at the next transaction
						});
						updateSendingSubscription = (data) => {
							// Handle dynamic updates to subscription exclusion list
							const nodesToExclude = data?.excludeNodes || [];
							const nodesToInclude = data?.includeNodes || [];

							logger.debug?.(
								connectionId,
								'received subscription update, excluding:',
								nodesToExclude,
								'including:',
								nodesToInclude
							);

							if (closed || wsClosed || restrictedSendingOrigins || excludedNodes === undefined) return;

							if (ownOriginRange && nodesToExclude.includes(ownOriginRange.name)) {
								ownOriginRangeCut = true;
								if (!ownOriginRangeSettled) {
									ownOriginRangeSettled = true;
									settleOwnOriginRange(ownOriginRange, undefined);
								}
							}
							// Add new excluded nodes (remove their logs from the iterator)
							for (const nodeName of nodesToExclude) {
								if (!excludedNodes.includes(nodeName)) {
									excludedNodes.push(nodeName);
									delete requestedOriginCursors?.[nodeName];
									// Update the subscribedNodeIds to mark this node as excluded
									if (auditStore && subscribedNodeIds) {
										const localId = getIdOfRemoteNode(nodeName, auditStore);
										subscribedNodeIds[localId] = false;
									}
									// Remove this log from the iterator
									auditLogIterable?.removeLog?.(nodeName);
									logger.debug?.(connectionId, 'removed log from iterator:', nodeName);
								}
							}

							// Remove nodes from exclusion list (add their logs to the iterator)
							const acceptIncludeCursors =
								auditStore?.reusableIterable === true &&
								peerCapabilitiesLearned &&
								peerSupportsOriginCursors(peerCapabilities);
							const includeCursors = acceptIncludeCursors ? parseOriginKeyMap(data?.originCursors) : undefined;
							const sentMapping = acceptIncludeCursors ? sentIdMapping(auditStore, getThisNodeName()) : undefined;
							const includeFloors = sentMapping ? resolveOriginFloors(data?.originCursors, sentMapping) : undefined;
							const relabeled = sentMapping ? namesSentUnderAnotherId(auditStore) : undefined;
							for (const nodeName of nodesToInclude) {
								const index = excludedNodes.indexOf(nodeName);
								if (index !== -1) {
									excludedNodes.splice(index, 1);
									const requestedCursor = includeCursors?.get(nodeName);
									if (requestedCursor === undefined) delete requestedOriginCursors?.[nodeName];
									else (requestedOriginCursors ??= {})[nodeName] = requestedCursor;
									// Update the subscribedNodeIds to remove the exclusion
									if (auditStore && subscribedNodeIds) {
										const localId = getIdOfRemoteNode(nodeName, auditStore);
										// the id this node sends the name with, which its cursor was earned on
										const floorId = sentMapping?.[nodeName] ?? localId;
										delete subscribedNodeIds[localId];
										// Bound the log before addLog re-admits it: the live range reads its start from this map.
										const floor = includeFloors?.get(nodeName);
										if (floor === undefined) {
											originFloors?.delete(nodeName);
											if (originFloorById) delete originFloorById[floorId];
											liveStartByLog?.delete(nodeName);
										} else {
											(originFloors ??= new Map()).set(nodeName, floor);
											(originFloorById ??= [])[floorId] = floor;
											if (!relabeled?.has(nodeName)) liveStartByLog?.set(nodeName, floor);
										}
									}
									// Add this log back to the iterator
									auditLogIterable?.addLog(nodeName);
									wakeSender?.();
									logger.debug?.(connectionId, 'added log to iterator:', nodeName);
								}
							}
							if (includeCursors?.size) {
								let advancedBareOrigin = false;
								for (const [nodeName, requestedCursor] of includeCursors) {
									if (excludedNodes?.includes(nodeName) || nodesToInclude.includes(nodeName)) continue;
									const prevCursor = requestedOriginCursors?.[nodeName] ?? 0;
									if (requestedCursor > prevCursor) {
										(requestedOriginCursors ??= {})[nodeName] = requestedCursor;
										if (certifiedFloors?.has(nodeName) && certifiedGenerations?.get(nodeName) === undefined) {
											advancedBareOrigin = true;
										}
									}
								}
								if (advancedBareOrigin) {
									lastFloorCaptureAt = 0;
									wakeSender?.();
								}
							}
						};
						// find the earliest start time of the subscriptions
						let copyResume:
							{ copyStartTime: number; currentTable: string; afterKey: any; copyOrder?: number } | undefined;
						for (const subscription of nodeSubscriptions) {
							if (subscription !== ownOriginRange && subscription.startTime < currentSequenceId)
								currentSequenceId = subscription.startTime;
							// a follower resuming an interrupted bulk copy sends back where it left off. This keeps the
							// last cursor if several subscriptions carry one — the single-cursor assumption is load-bearing
							// for the copy loop below (the order-version guard, skip-loop, and copyStartTime anchor all key
							// off this one copyResume); per-source resume would need a cursor per source.
							if (subscription.copyResume) copyResume = subscription.copyResume;
						}
						const ownSubscription = nodeSubscriptions.find(({ name }) => name === getThisNodeName());

						const sendSubscription = auditSubscription;
						// A promise that never settles here would leave this WS ping-alive forever with the
						// receiver seeing no application frames and no cursor progress (harper-pro#642). Bound
						// each gate separately so the log identifies which one stuck, then close transiently so
						// the peer retries from its last durable cursor.
						Promise.resolve()
							.then(async () => {
								const resolvedDatabaseSubscription = await resolveSendSubscriptionSetup(
									whenSubscribedToHdbNodes,
									tableSubscriptionToReplicator,
									SEND_SUBSCRIPTION_RESOLVE_TIMEOUT,
									(gate, reason) => {
										if (closed || wsClosed) return;
										closed = true;
										subscriptionToHdbNodes?.end();
										// Settle the placeholder we timed out on, or every retry attaches another waiter to
										// the same permanently-pending promise (see expirePendingDatabaseSubscription).
										if (gate === 'database' && reason === 'timeout')
											expirePendingDatabaseSubscription(databaseName, tableSubscriptionToReplicator, dbSubscriptions);
										const databaseHint =
											gate === 'database' ? '; this can also mean this node does not host the database' : '';
										const failure =
											reason === 'timeout'
												? `Timed out waiting for ${gate} subscription setup`
												: `${gate} subscription setup resolved without a subscription`;
										logger.error?.(
											connectionId,
											`${failure} for ${databaseName}${databaseHint}; closing so the subscriber retries from its durable cursor (harper-pro#642)`
										);
										close(1011, `Replication ${gate} setup ${reason === 'timeout' ? 'timed out' : 'unavailable'}`);
									}
								);
								if (!resolvedDatabaseSubscription || closed || wsClosed || connectionSuperseded()) return;
								if (!adoptSubscription(resolvedDatabaseSubscription)) return;
								auditStore = tableSubscriptionToReplicator.auditStore;
								bindReceivingNodeIds();
								residencySender = subscriptionResidencySender = registerResidencySender(
									auditStore,
									databaseName,
									remoteNodeName,
									lastReceivedTime
								);
								recordPeerLockCapabilityFromHandshake();
								sendRecordLockHomesDigestFrame();
								tableById = tableSubscriptionToReplicator.tableById.map(tableToTableEntry);
								subscribedNodeIds = [];
								if (excludedNodes) {
									for (let node of excludedNodes) {
										const localId = getIdOfRemoteNode(node, auditStore);
										subscribedNodeIds[localId] = false;
									}
								}
								let subscribedNodeName: string;
								for (const subscription of nodeSubscriptions) {
									const { name, startTime, endTime } = subscription;
									const localId = getIdOfRemoteNode(name, auditStore);
									logger.debug?.('subscription to', name, 'using local id', localId, 'starting', startTime);
									subscribedNodeIds[localId] = { startTime, endTime };
									if (subscription !== ownOriginRange) subscribedNodeName = name;
								}
								// a peer that refuses copies skips the anchor probe, so a missing anchor would reconnect forever
								ownLogAnchor = ownLogAppendAnchor(
									ownSubscription,
									auditStore.reusableIterable === true && !refusesCopies
								);
								// Only a multi-log range reads unlisted origins, and only per-origin logs carry their keys.
								if (excludedNodes && auditStore.reusableIterable === true) {
									const nameToId = sentIdMapping(auditStore, getThisNodeName());
									originFloors = resolveOriginFloors(requestedOriginCursors, nameToId);
									for (const name of [
										getThisNodeName(),
										...excludedNodes,
										...nodeSubscriptions.map(({ name }) => name),
									]) {
										originFloors.delete(name);
										delete requestedOriginCursors?.[name];
									}
									// left undefined without floors, so the per-record predicate pays one check
									originFloorById = originFloors.size > 0 ? [] : undefined;
									for (const [name, floor] of originFloors) originFloorById[nameToId[name]] = floor;
								}
								if (ownSubscription?.noCursor === true && currentSequenceId === 0) {
									let refusal: string | undefined;
									let joined: SnapshotJoin | undefined;
									const ownId = getThisNodeId(auditStore);
									// a peer can ask while this process is still between the restore and its proof
									let stampedHere = false;
									if (cloneMayProveJoinedDatabases()) {
										try {
											stampedHere = readSnapshotJoin(auditStore)?.node === getThisNodeName();
										} catch {
											// an unreadable stamp is read again below, where it refuses the log answer
										}
									}
									if (stampedHere) {
										if (!ownLogProvenWhole(auditStore.rootStore))
											logger.debug?.(
												connectionId,
												`Waiting for this node's own-log proof of ${databaseName} before answering ${remoteNodeName}`
											);
										await awaitOwnLogProof(
											auditStore.rootStore,
											OWN_LOG_PROOF_WAIT_MS,
											() => closed || wsClosed || connectionSuperseded()
										);
										if (closed || wsClosed || connectionSuperseded()) return;
									}
									if (LOG_ANSWER_DELAY_MS_FOR_TEST > 0) {
										await delay(LOG_ANSWER_DELAY_MS_FOR_TEST);
										if (closed || wsClosed || connectionSuperseded()) return;
									}
									try {
										joined = readSnapshotJoin(auditStore);
										const held = (auditStore.loadLogs?.() ?? []).map((log: any) => log?.name).filter(Boolean);
										const copyBounds = mergePersistedCopyBounds(new Map(), getDatabaseStores().dbisDB);
										const localIds = exportIdMapping(auditStore);
										refusal = logAnswerRefusal({
											thisNodeName: getThisNodeName(),
											requesterName: remoteNodeName,
											requesterHistoryIntact: requesterHoldsOwnWrites(
												auditStore,
												getDatabaseStores().dbisDB,
												remoteNodeName,
												ownSubscription.generation,
												joined,
												Object.values(getDatabases()[databaseName] ?? {}).every((table: any) => table?.audit === true)
											),
											joined,
											ownLogWhole: ownLogProvenWhole(auditStore.rootStore),
											recordsCopyBounds: supportsCheckpointFloors(),
											ownRowsCopiedIn: copyBounds.has(ownId),
											heldOrigins: [...held, ...Object.keys(exportIdMapping(auditStore))],
											excluded: excludedNodes,
											originCursors: originFloors,
											wholeOrigins: parseWholeOrigins(ownSubscription.wholeOrigins),
											generationsHeld: (name) => generationsNamedFor(auditStore, getDatabaseStores().dbisDB, name),
											copiedThrough: (name) =>
												Object.hasOwn(localIds, name) ? copyBounds.get(localIds[name]) : undefined,
											plainRequest:
												databaseName !== 'system' &&
												!restrictedSendingOrigins &&
												!refusesCopies &&
												!ownSubscription.isLeader &&
												!ownSubscription.copyResume &&
												!ownSubscription.shardingProjection &&
												ownSubscription.startCutoff === undefined &&
												nodeSubscriptions.every(
													(subscription) => subscription === ownSubscription || subscription === ownOriginRange
												),
											peerRecordsPosition: certifiesCheckpointFloors(),
											peerAppliesLogAnswer: peerCapabilitiesLearned && peerSupportsLogAnswer(peerCapabilities),
										});
									} catch (error) {
										refusal = `its join record could not be read (${(error as Error).message})`;
									}
									if (refusal) {
										const message = `copying ${databaseName} to ${remoteNodeName}: ${refusal}`;
										// a snapshot-born node normally answers from its log; Fabric logs at warn, and a copy here must be seen
										if (joined?.node === getThisNodeName()) logger.warn?.(connectionId, message);
										else logger.debug?.(connectionId, message);
									} else {
										const start = positionBefore(joined!.floor);
										ownSubscription.startTime = start;
										subscribedNodeIds[ownId] = { startTime: start, endTime: ownSubscription.endTime };
										currentSequenceId = start;
										ws.send(encode([LOG_ANSWER, start, getDatabaseGeneration(auditStore)?.id]));
										logger.info?.(
											connectionId,
											`Replaying this node's log of ${databaseName} to ${remoteNodeName} from its snapshot join, with no base copy`
										);
									}
								}

								sendDBSchema(databaseName, subscriptionSetupRequestId);
								if (!schemaUpdateListener) {
									schemaUpdateListener = onUpdatedTable((table) => {
										if (table.databaseName === databaseName) {
											sendDBSchema(databaseName);
										}
									});
									dropRecordedListener = onTableDropRecorded((database) => {
										if (database === databaseName) scheduleSchemaResend(databaseName);
									});
									dbRemovalListener = onRemovedDB((db) => {
										// I guess if a database is removed then we disconnect. This is kind of weird situation for replication,
										// as the replication system will try to preserve consistency between nodes and their databases, and
										// it is unclear what to do if a database is removed and what that means for consistency seekingd
										if (db === databaseName) {
											ws.send(encode([DISCONNECT]));
											close();
										}
									});
									// We are inside an async .then(); if the WS closed while waiting for it to
									// resolve, attaching a 'close' handler now will not fire and the listeners
									// above would stay subscribed on the global databaseEventsEmitter forever.
									if (wsClosed) {
										schemaUpdateListener.remove();
										dropRecordedListener.remove();
										dbRemovalListener.remove();
										schemaUpdateListener = undefined;
										dropRecordedListener = undefined;
										dbRemovalListener = undefined;
										return;
									}
									ws.on('close', () => {
										schemaUpdateListener?.remove();
										dropRecordedListener?.remove();
										dbRemovalListener?.remove();
									});
								}

								lastFloorCaptureAt = 0;
								let floorTimer: ReturnType<typeof setTimeout> | undefined;
								let capturedFloors: Map<string, OriginCertificate> | undefined;
								const confirmationStatus = getSharedStatus();
								const sendsOwnLog = excludedNodes
									? !excludedNodes.includes(getThisNodeName())
									: nodeSubscriptions.some(({ name }) => name === getThisNodeName());
								// LMDB keeps the key rule: its shared buffers have no listener removal. Gated on the store, not
								// STORAGE_IS_ROCKSDB, a config snapshot that can misreport the engine in a worker.
								const markersSupported =
									auditStore?.reusableIterable === true &&
									sendsOwnLog &&
									peerCapabilitiesLearned &&
									peerSupportsConfirmationMarkers(peerCapabilities);
								const demand = markersSupported
									? confirmationDemand(auditStore, databaseName, () => wakeSender?.())
									: undefined;
								lastConfirmationMarkerSent = 0;
								if (sendsOwnLog && confirmationStatus) {
									confirmationStatus[PEER_CONFIRMATION_MARKERS_POSITION] = !peerCapabilitiesLearned
										? CONFIRMATION_MARKERS_UNKNOWN
										: markersSupported
											? CONFIRMATION_MARKERS_SUPPORTED
											: CONFIRMATION_MARKERS_UNSUPPORTED;
									(confirmationStatus.buffer as any).notify();
								}
								const uncoveredMarker = () =>
									demand && Atomics.load(demand.words, DEMAND_WAITERS) > 0n
										? Number(Atomics.load(demand.words, DEMAND_MARKER))
										: 0;
								const connectionCertifiedFloors = new Map<string, number>();
								const connectionCertifiedGenerations = new Map<string, string | undefined>();
								certifiedFloors = connectionCertifiedFloors;
								certifiedGenerations = connectionCertifiedGenerations;
								const certifiedFullCoverage = new Map<string, boolean | undefined>();
								const lastKnownGenerations = new Map<string, string>();
								const revokedSent = new Set<string>();
								let floorEmissionLatchedRange: unknown;
								// the generation a copy anchored on this node's own log offers, until a clean scan of the tail proves it
								let wholeTailOwed: string | undefined;
								// the range the copy left to tail: a scan of it, and of no rebuilt one, proves the copy whole
								let wholeTailRange: unknown;
								// the replicating tables the copy sent; the grant is withheld if the set changes before it
								let wholeTableSet: string | undefined;
								const withdrawRouteWhole = () => {
									wholeTailOwed = undefined;
									wholeTailRange = undefined;
									wholeTableSet = undefined;
									if (peerCapabilitiesLearned && peerSupportsLogAnswer(peerCapabilities) && !closed && !wsClosed)
										ws.send(encode([ROUTE_WHOLE, false]));
								};
								// set once a scan may have skipped an entry: no later marker on this connection proves delivery
								let markersUnproven = false;
								const stopMarkers = () => {
									if (markersUnproven) return;
									markersUnproven = true;
									if (demand)
										logger.warn?.(
											connectionId,
											`A transaction-log scan for ${remoteNodeName} may have skipped an entry; writes waiting for confirmation from it time out until this connection reconnects`
										);
								};
								// No more of this node's log goes out here: a key-filtered read could deliver a later entry past one it
								// skipped, and the peer would resume past both. A corrupt frame is handled as on the main range, which
								// sends every transaction before it and withholds the one it cut short; any other failure closes before
								// the pending frame is flushed, and returns true so the peer resumes from what it holds.
								const failOwnLogRead = (): boolean => {
									const range = ownLogRange;
									ownLogRangeFailed = true;
									stopMarkers();
									ownLogRange = undefined;
									subscribedNodeIds[getThisNodeId(auditStore)] = false;
									if (range.corruptFrameStop?.breaks > 0) {
										ownLogCorruptRange = range;
										return false;
									}
									logger.error?.(
										connectionId,
										`The append-order read of this node's log for ${remoteNodeName} on ${databaseName} failed; this node's writes are not sent on this connection, which reconnects`
									);
									range[Symbol.iterator]().return?.();
									if (!supersededOrClosed()) {
										closed = true;
										close(1011, "this node's log could not be read in append order; reconnecting");
									}
									return true;
								};
								let attachedNextTransaction: Promise<void> | undefined;
								let wakeSenderFailed: ((error: unknown) => void) | undefined;
								const originCertifies = (name: string): number => {
									const level = getReplicationSharedStatus(auditStore, databaseName, name)[
										PEER_CERTIFIES_FLOORS_POSITION
									];
									return level >= 1 ? level : 0;
								};
								const captureOriginFloors = (): Map<string, OriginCertificate> | undefined => {
									if (TEST_WITHHOLD_ORIGIN_FLOORS) return undefined;
									let floors: Map<string, OriginCertificate> | undefined;
									try {
										const thisNodeName = getThisNodeName();
										const own = readOriginClosedFloor(auditStore);
										if (isValidFloor(own) && !excludedNodes?.includes(thisNodeName)) {
											// own origin: the local log covers every table, and its generation is this database's
											const generation = getDatabaseGeneration(auditStore)?.id;
											(floors ??= new Map()).set(
												thisNodeName,
												typeof generation === 'string' ? { floor: own, generation, fullCoverage: true } : { floor: own }
											);
										}
										// only a multi-log range sends unlisted origins, and only per-origin logs have names
										if (excludedNodes && auditStore.reusableIterable === true) {
											const listed = new Set(nodeSubscriptions.map(({ name }) => name));
											const names: string[] = [];
											for (const log of auditStore.loadLogs()) {
												const name = log?.name;
												if (!name || name === 'local' || name === thisNodeName || listed.has(name)) continue;
												if (!excludedNodes.includes(name)) names.push(name);
											}
											const { dbisDB } = names.length > 0 ? getDatabaseStores() : ({} as any);
											if (dbisDB) {
												const seqRows = collectSeqRows(
													dbisDB.getRange({ start: Symbol.for('seq'), end: [Symbol.for('seq'), Buffer.from([0xff])] })
												);
												for (const [name, certificate] of collectRelayableCertificates(
													seqRows,
													names,
													exportIdMapping(auditStore),
													originCertifies,
													(name) =>
														Math.max(
															requestedOriginCursors?.[name] ?? 0,
															liveStartByLog?.get(name) ?? originFloors?.get(name) ?? 0
														) || currentSequenceId,
													mergePersistedCopyBounds(new Map(), dbisDB)
												))
													(floors ??= new Map()).set(name, certificate);
											}
										}
									} catch (error) {
										// metadata only: the data stream is unaffected, and the next interval retries
										logger.debug?.(
											connectionId,
											'could not read the origin floors to certify for',
											databaseName,
											error
										);
										return undefined;
									}
									return floors;
								};
								const certifyOriginFloors = (floors: Map<string, OriginCertificate>) => {
									let rising: Map<string, unknown> | undefined;
									const thisNodeName = getThisNodeName();
									const peerLevel = certifiesCheckpointFloors() ? 2 : 1;
									for (const [name, certificate] of floors) {
										if (excludedNodes?.includes(name)) continue;
										if (certificate.revoked) {
											// once per connection and generation: the receiver's revocation is sticky within one
											const revokedKey = name + '\0' + (lastKnownGenerations.get(name) ?? '');
											if (peerLevel < 2 || revokedSent.has(revokedKey)) continue;
											(rising ??= new Map()).set(name, 0);
											continue;
										}
										const floor = certificate.floor!;
										// an origin a SUBSCRIPTION_UPDATE excluded during the pass had its scan cut short, and
										// one whose socket stopped certifying during it may be an older binary now
										const level = name === thisNodeName ? 2 : originCertifies(name);
										if (!level) continue;
										// captured from a level-2 row whose socket has dropped a level since: withheld, as at capture,
										// until its revocation, which a bare floor sent first would leave nothing to revoke within
										if (certificate.generation !== undefined && level < 2) continue;
										const qualifiersChanged =
											certificate.generation !== undefined
												? connectionCertifiedGenerations.get(name) !== certificate.generation ||
													certifiedFullCoverage.get(name) !== certificate.fullCoverage
												: connectionCertifiedGenerations.get(name) !== undefined;
										if (!qualifiersChanged && connectionCertifiedFloors.get(name) >= floor) continue;
										const encoded = encodeOriginCertificate(certificate, peerLevel);
										if (encoded === undefined) continue;
										(rising ??= new Map()).set(name, encoded);
									}
									if (!rising || closed || wsClosed) return;
									ws.send(encode([SEQUENCE_ID_UPDATE, currentSequenceId, Object.fromEntries(rising)]));
									for (const [name, encoded] of rising) {
										if (encoded === 0) {
											revokedSent.add(name + '\0' + (lastKnownGenerations.get(name) ?? ''));
											continue;
										}
										for (const key of revokedSent) {
											if (key === name || key.startsWith(name + '\0')) revokedSent.delete(key);
										}
										connectionCertifiedFloors.set(name, Array.isArray(encoded) ? encoded[0] : (encoded as number));
										const gen = Array.isArray(encoded) ? encoded[1] : undefined;
										connectionCertifiedGenerations.set(name, gen);
										certifiedFullCoverage.set(name, Array.isArray(encoded) ? encoded[2] === true : undefined);
										if (typeof gen === 'string') lastKnownGenerations.set(name, gen);
									}
									logger.debug?.(connectionId, 'certified origin floors to', remoteNodeName, rising);
								};
								let isFirst = true;
								// The generation pending when the scan that first saw a torn-tail stop began. Only a commit
								// after it can need delivery past the tear.
								let sendLogStopGeneration: Promise<unknown> | undefined;
								// A commit landed after the stop while reconnects were in their floor: still owed once it ends.
								let sendLogRecoveryPending = false;
								let sendLogRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
								const reportedMidLogBreakRanges = new WeakSet<object>();
								// A `return` from inside the loop (close, rejection) still runs this finally, so a timer
								// armed in the exiting pass can never outlive it to wake a later, superseding loop that
								// reused the connection-wide `wakeSender`.
								try {
									do {
										// We run subscriptions as a loop where retrieve entries from the audit log, since the last entry
										// and sending out the results while applying back-pressure from the socket. When we are out of entries
										// then we switch to waiting/listening for the next transaction notifications before resuming the iteration
										// through the audit log.
										if (!isFinite(currentSequenceId)) {
											logger.warn?.('Invalid sequence id ' + currentSequenceId);
											close(1008, 'Invalid sequence id' + currentSequenceId);
										}
										if (isFirst && !closed) {
											isFirst = false;
											// If the requested incremental start predates the transaction-log history we still
											// retain, the entries needed to catch up incrementally have been purged (retention is
											// time-based). Upgrade to the bounded base-copy path instead of audit replay, which would
											// otherwise silently skip the purged entries or replay an unbounded history (harper#1114).
											const otherGeneration =
												ownSubscription !== undefined &&
												floorFromAnotherGeneration(auditStore, ownSubscription.floorGeneration);
											let legacyCopyProbe: Promise<boolean> | undefined;
											const probeLegacyCopy = () =>
												(legacyCopyProbe ??= requiresLegacyCopyVerification(
													peerCapabilities.safeCopyAudit,
													sendOperation,
													(error) =>
														logger.warn?.(
															`Version probe for peer ${remoteNodeName} failed; treating it as a legacy peer`,
															error
														)
												));
											if (currentSequenceId > 0) {
												const oldestLogName = subscribedNodeName === getThisNodeName() ? 'local' : subscribedNodeName;
												// Mirror the replay scope below (single log, or all non-excluded logs) and take the
												// first (oldest) entry; getRange yields ascending by audit-log key. Use the same key
												// basis as the replay loop (`txnLogKey`) and retention cleanup.
												const readOldestRetainedTime = (): number | undefined => {
													for (const entry of auditStore.getRange({
														start: 1,
														log: excludedNodes ? undefined : oldestLogName,
														excludeLogs: excludedNodes,
														snapshot: false,
													}))
														return entry.txnLogKey;
												};
												const oldestRetainedTime = readOldestRetainedTime();
												const scopedLogs = purgeBoundLogNames(
													auditStore,
													excludedNodes ? undefined : oldestLogName,
													excludedNodes
												);
												// LMDB has one bound for every name, and an empty scope would drop a prune's bound on every log
												const purgeScope = scopedLogs?.length ? scopedLogs : [oldestLogName];
												// trackedFrom is read after the bounds: a prune between the reads can only raise it, which errs toward a copy
												const readBounds = getLogPurgeBounds(auditStore, purgeScope);
												const trackedFrom = readBounds && getLogPurgeTrackedFrom(auditStore);
												const purgeBounds = trackedFrom === undefined ? undefined : readBounds;
												// a log holding another id's entries than its name is sent with replays from the merged start
												const relabeledLogs = originFloors?.size ? namesSentUnderAnotherId(auditStore) : undefined;
												const comparedFloors = relabeledLogs
													? new Map([...originFloors].filter(([name]) => !relabeledLogs.has(name)))
													: originFloors;
												const purgedLog = purgeBounds
													? replayStartUnderPurge(purgeScope, currentSequenceId, comparedFloors, (name) =>
															purgeBounds.get(name)
														)
													: undefined;
												const predatesTracking =
													purgeBounds !== undefined &&
													predatesPurgeTracking(nodeSubscriptions, getThisNodeName(), currentSequenceId, trackedFrom);
												const retentionGap =
													!(
														receiverLayout && canResumeShardingHistory(databaseName, receiverShard, currentSequenceId)
													) &&
													(purgeBounds
														? purgedLog !== undefined || predatesTracking
														: shouldForceBaseCopyForRetention(
																currentSequenceId,
																oldestRetainedTime,
																Date.now() - auditRetention,
																getAuditFloor(auditStore)
															));
												const forceCopy = forceRetentionCopyForTest(databaseName);
												const coversRetained = (
													oldest: number | undefined,
													bounds: Map<string, number> | undefined,
													tracked: number | undefined
												) =>
													retainedLogCoversStart(
														currentSequenceId,
														oldest,
														Date.now() - auditRetention,
														tracked,
														purgeScope,
														(name) => bounds?.get(name),
														auditStore.reusableIterable !== true
													);
												let retainedForLegacyCopy = false;
												if (
													retentionGap &&
													!otherGeneration &&
													!forceCopy &&
													coversRetained(oldestRetainedTime, purgeBounds, trackedFrom)
												) {
													const legacyPeer = await probeLegacyCopy();
													if (closed || wsClosed) return;
													const boundsAfterProbe = getLogPurgeBounds(auditStore, purgeScope);
													retainedForLegacyCopy =
														legacyPeer &&
														coversRetained(
															readOldestRetainedTime(),
															boundsAfterProbe,
															boundsAfterProbe && getLogPurgeTrackedFrom(auditStore)
														);
												}
												const decision = retentionResumeDecision(
													forceCopy,
													otherGeneration,
													retentionGap,
													refusesCopies,
													retainedForLegacyCopy
												);
												if (decision === 'replay-retained') {
													if (shouldWarnUnvouchedReplay(databaseName, remoteNodeName, 'retained before tracking'))
														logger.warn?.(
															`Peer ${remoteNodeName} requested replication of database ${databaseName} from ${new Date(currentSequenceId).toISOString()}, before ${new Date(trackedFrom).toISOString()} where this node began accounting for its transaction-log history; the retained log reaches back to that start and the peer cannot take an unverified copy, so replay continues from there.`
														);
												} else if (decision === 'replay-unvouched') {
													const from = new Date(currentSequenceId).toISOString();
													const purged = otherGeneration
														? undefined
														: purgedThrough(purgedLog ? purgedLog.bound : predatesTracking ? trackedFrom : undefined);
													if (shouldWarnUnvouchedReplay(databaseName, remoteNodeName, purged ?? 'another generation'))
														logger.warn?.(
															`Peer ${remoteNodeName} requested replication of database ${databaseName} ${purged === undefined ? 'from a floor this node certified under another database generation' : `from ${from}, under transaction-log history purged through ${purged}`}; it owns sharding slots this node cannot copy, so replay continues from ${from}, and writes from this node it has not received may be missing there.`
														);
												} else if (decision === 'copy') {
													logger.warn?.(
														otherGeneration
															? `Peer ${remoteNodeName} requested replication of database ${databaseName} from a floor this node certified under another database generation; forcing a bounded base-copy resync.`
															: purgedLog
																? `Peer ${remoteNodeName} requested replication of database ${databaseName}, whose log ${purgedLog.log} it would replay from ${new Date(purgedLog.start).toISOString()}, under transaction-log history purged through ${purgedThrough(purgedLog.bound)}; forcing a bounded base-copy resync.`
																: predatesTracking
																	? `Peer ${remoteNodeName} requested replication of database ${databaseName} from before ${new Date(trackedFrom).toISOString()}, where this node began accounting for its transaction-log history; forcing a bounded base-copy resync.`
																	: `Peer ${remoteNodeName} requested replication of database ${databaseName} from ${new Date(currentSequenceId).toISOString()}, which predates retained transaction-log history (oldest retained ${oldestRetainedTime ? new Date(oldestRetainedTime).toISOString() : 'none'}, purge bound unknown, retention ${auditRetention}ms); forcing a bounded base-copy resync.`
													);
													currentSequenceId = 0;
												}
											}
											if (ownLogAnchor !== undefined && currentSequenceId > 0 && !refusesCopies) {
												const failure = rangeBoundaryFailure(auditStore, ownLogPastAnchorRange(ownLogAnchor));
												if (failure) {
													const purgedThrough = getLogPurgeBounds(auditStore, 'local')?.get('local');
													const trackedFrom = getLogPurgeTrackedFrom(auditStore);
													// past an anchor that may be purged the entries the peer lacks may be gone too, and only a copy restores them
													if (!(purgedThrough < ownLogAnchor && trackedFrom <= ownLogAnchor)) {
														logger.warn?.(
															`Peer ${remoteNodeName} holds no floor for this node on ${databaseName} and resumes this node's log past an entry (${ownLogAnchor}) that may be purged; forcing a bounded base-copy resync.`
														);
														currentSequenceId = 0;
													} else {
														logger.warn?.(
															connectionId,
															`${remoteNodeName} holds no floor for this node on ${databaseName}, and this node's log cannot resume past the entry it names (${ownLogAnchor}); resending the log from its oldest retained entry`,
															failure instanceof Error ? failure : undefined
														);
														ownLogFromStart = true;
													}
												}
											}
											// The copy filters this node's rows at or below the start, which holds only for a position taken
											// from this copy. A start the receiver asked for is a key maximum or a floor, and a row keyed below
											// it can have been appended after the receiver's last apply, so on a copy this pass forced (another
											// generation, a purged anchor, retention, or another subscription's start of 0) only an
											// `add_node` start_time cutoff still filters them (harper-pro#1454).
											if (currentSequenceId === 0) {
												const ownId = getThisNodeId(auditStore);
												const own = subscribedNodeIds[ownId];
												if (typeof own === 'object' && own.startTime > 0)
													subscribedNodeIds[ownId] = { ...own, startTime: ownLogFilterStart(ownSubscription) };
											}
											// a projection goes only to a receiver that asked for it, so it is accepted too
											if (currentSequenceId > 0 || sendingProjection) subscriptionResidencySender?.replaying();
											if (currentSequenceId === 0) {
												copying = true;
												ownLogAnchor = undefined;
												const legacyCopy = await probeLegacyCopy();
												if (legacyCopy) copyResume = undefined;
												if (closed || wsClosed) return;
												logger.info?.('Replicating all tables to', remoteNodeName, 'for database', databaseName);
												// Anchored in this node's own `local` log only. It does NOT depend on the tail being single-log:
												// `excluded` is always an array here, so the range below is normally the multi-log aggregate, and
												// that aggregate applies `exactStart` only to the logs named in `startByLog`. Gated on the store
												// itself, not STORAGE_IS_ROCKSDB: that is a config snapshot that can misreport the engine in a
												// worker, and an LMDB audit store would read these range options as a scan from its start.
												const logName =
													auditStore.reusableIterable === true && excludedNodes
														? 'local'
														: subscribedNodeName === getThisNodeName()
															? 'local'
															: subscribedNodeName;
												const canResumePastAnchor = auditStore.reusableIterable === true && logName === 'local';
												// If resuming, the follower already committed every table before currentTable (records commit
												// in stable iteration order), so skip to currentTable and continue after its last committed key.
												let reachedResumeTable = !copyResume;
												let anchoredInLogOrder = false;
												const resumeAnchorKind =
													copyResume && canResumePastAnchor
														? classifyResumeAnchor(auditStore, copyResume.copyStartTime, logName)
														: 'absent';
												// Validated before the anchor is read below, because a cursor that cannot be honoured must
												// surrender its ANCHOR as well as its walk position.
												// currentTable must be one the loop below will actually visit (present in `tables` AND passing
												// the same replication filter); otherwise the skip loop never reaches it and would omit every
												// later table. Mirror the loop's own check so a dropped/unreplicated cursor table forces a restart.
												// `tables` can be undefined on a freshly-joined peer, and a malformed cursor can have an
												// undefined currentTable (#321); the `?.` makes both fall into the warn-and-recopy branch
												// instead of throwing, which would bubble to the outer .catch and close the channel (1008).
												if (copyResume && !isCopyResumeOrderCompatible(copyResume.copyOrder, COPY_ORDER_VERSION)) {
													// An absent and an explicit-undefined copyOrder both decode to undefined here, and neither is
													// compatible. Recopy from scratch: idempotent puts, and a fresh anchor. (#421)
													logger.warn?.(
														'Copy-resume order version mismatch, restarting full copy',
														copyResume.copyOrder,
														'!=',
														COPY_ORDER_VERSION
													);
													copyResume = undefined;
													reachedResumeTable = true;
												} else if (copyResume && !isValidFrameTxnLogKey(copyResume.copyStartTime)) {
													// The anchor is peer-supplied. A non-finite or non-positive value would reach the resume cursor
													// and the tail's range start, and every reconnect would wedge on the same cursor.
													logger.warn?.(
														'Copy-resume anchor is not a valid log key, restarting full copy',
														copyResume.copyStartTime
													);
													copyResume = undefined;
													reachedResumeTable = true;
												} else if (copyResume && !tableToTableEntry(tables?.[copyResume.currentTable])) {
													// cursor table is gone, unreplicated, or the cursor itself is malformed — the skip loop would
													// never reach it and would omit every later table, so recopy from scratch.
													logger.warn?.(
														'Copy-resume table missing or unreplicated, restarting full copy',
														copyResume.currentTable
													);
													copyResume = undefined;
													reachedResumeTable = true;
												}
												// Copy control-plane tables before bulk tables so a large table (hdb_analytics) can't gate
												// convergence of small tables that gate cluster operations (hdb_deployment). Ordering is a
												// pure function of the table-name set, so it stays stable across runs — which the skip-loop
												// above (reachedResumeTable) relies on; cross-version cursors are rejected by the guard above. (#421)
												const orderedTableNames = orderTablesForCopy(tables ? Object.keys(tables) : []);
												// A position in the log's APPEND order, not a timestamp: a transaction's key is fixed when it is
												// created but its batch is appended when it commits, so every transaction in flight here appends
												// AFTER the last committed entry while it may sort before it numerically. A resumed copy keeps its
												// original anchor — a later one would lose everything committed between the two. (harper-pro#876)
												const anchorKey =
													copyResume || !canResumePastAnchor ? undefined : findLastCommittedLogKey(auditStore, logName);
												// An empty log (anchorKey 0) still sends the wall clock, never a sentinel below every key: the
												// follower persists it, and shouldForceBaseCopyForRetention reads such a cursor as purged history.
												const copyStartTime = copyResume?.copyStartTime ?? (anchorKey || Date.now());
												// The copy holds every relayed entry committed before now. A resumed copy's walk began earlier.
												const relayedAnchors =
													!copyResume && canResumePastAnchor && excludedNodes
														? collectRelayedLogAnchors(auditStore, new Set(excludedNodes))
														: undefined;
												const boundaryFailure = (rangeOptions: any) => rangeBoundaryFailure(auditStore, rangeOptions);
												// Relayed logs whose boundary probe succeeded and therefore resume in append order.
												let exactAnchors: Map<string, number> | undefined;
												// A resumed copy resumes in append order only if its anchor still NAMES an entry of the log;
												// anything else — a pre-#876 wall-clock anchor, a purged entry, a log that cannot be read — keeps
												// the timestamp resume every build before this one used for every cursor. `resumeAnchorKind`
												// describes the ORIGINAL copyResume, so it is only trustworthy while that copyResume is still live;
												// the guards above can null it out, and this must not answer for a resume that no longer exists.
												if (anchorKey === 0) {
													// An empty log: everything it will ever yield commits after this point, so an ordinary range from
													// its start is already the boundary.
													const emptyLogRange = {
														start: 0,
														log: excludedNodes ? undefined : logName,
														excludeLogs: excludedNodes,
														snapshot: false,
														trackCorruptTransactions: true,
													};
													let anchors = relayedAnchors;
													let relayedRange: any;
													while (anchors?.size) {
														relayedRange = {
															...emptyLogRange,
															exactStart: true,
															resumeAfterExactStart: true,
															startByLog: anchors,
														};
														const failure = boundaryFailure(relayedRange);
														if (!failure) break;
														anchors = anchorsWithoutFailedLogs(anchors, failure);
													}
													if (anchors?.size) {
														auditLogIterable = auditStore.getRange(relayedRange);
														boundaryLogName = logName;
														exactAnchors = anchors;
													} else auditLogIterable = auditStore.getRange(emptyLogRange);
													anchoredInLogOrder = true;
												} else if (
													canResumePastAnchor &&
													(anchorKey !== undefined || (copyResume && resumeAnchorKind === 'entry'))
												) {
													// Built before the walk: getRange resolves the boundary's position and maps the log file
													// eagerly, so the anchor stays reachable for the whole copy. The options must match the ones
													// the tail would build for itself, because it reuses this iterable — a single-log range here
													// would silently stop tailing every peer's log.
													const boundaryRange = {
														start: copyStartTime,
														exactStart: true,
														exclusiveStart: true,
														resumeAfterExactStart: true,
														log: excludedNodes ? undefined : logName,
														startByLog: new Map([[logName, copyStartTime], ...(relayedAnchors ?? [])]),
														excludeLogs: excludedNodes,
														snapshot: false,
														trackCorruptTransactions: true,
													};
													let anchors = relayedAnchors;
													let unusable = boundaryFailure(boundaryRange);
													while (unusable && anchors?.size) {
														anchors = anchorsWithoutFailedLogs(anchors, unusable);
														boundaryRange.startByLog = new Map([[logName, copyStartTime], ...(anchors ?? [])]);
														unusable = boundaryFailure(boundaryRange);
													}
													if (!unusable) exactAnchors = anchors;
													if (unusable) {
														// Degrade rather than refuse, for the same reason. The anchor stays the entry's key, which
														// under the timestamp range still replays everything keyed after it.
														logger.error?.(
															`Base copy of ${databaseName} could not form a resume boundary at ${copyStartTime}; falling back to a timestamp resume, so a transaction in flight now can be missed`,
															unusable instanceof Error ? unusable : undefined
														);
													} else {
														auditLogIterable = auditStore.getRange(boundaryRange);
														boundaryLogName = logName;
														anchoredInLogOrder = true;
													}
												}
												if (originFloors?.size || relayedAnchors?.size) {
													({ originFloors, originFloorById } = applyRelayedAnchorFloors(
														originFloors,
														relayedAnchors,
														exactAnchors,
														exportIdMapping(auditStore)
													));
												}
												if (relayedAnchors?.size && exactAnchors?.size !== relayedAnchors.size) {
													const degradedLogs = [...relayedAnchors.keys()].filter((name) => !exactAnchors?.has(name));
													logger.warn?.(
														`Base copy of ${databaseName} to ${remoteNodeName} could not resume relayed log(s) ${degradedLogs.join(', ')} in append order; falling back to ${ORIGIN_CURSOR_OVERLAP_MS}ms overlap floor`
													);
												}
												if (!anchoredInLogOrder && (copyResume || orderedTableNames.length > 0)) {
													// A degraded anchor is otherwise indistinguishable from a log-order one in the logs.
													logger.warn?.(
														`Base copy of ${databaseName} to ${remoteNodeName} is anchored on a timestamp, not a log-order position; a transaction in flight now can be missed`
													);
												}
												const nodeId = getThisNodeId(auditStore);
												if (legacyCopy) {
													// Legacy no-op puts can corrupt the receiver's audit log.
													await verifyLegacyCopyBaseline({
														peerName: remoteNodeName,
														databaseName,
														tables: Object.fromEntries(
															Object.entries(tables ?? {}).filter(
																([name, table]) => !sendExcludedTables?.has(name) && tableToTableEntry(table)
															)
														),
														request: (operation) => sendOperation(operation, 30_000),
														isClosed: () => closed || wsClosed,
													});
													if (closed || wsClosed) return;
												}
												// The copy holds every entry of this node's own log through an anchor that names one, so a
												// follower with no floor yet resumes this log past it (harper-pro#1454).
												const copyAnchors =
													anchoredInLogOrder && boundaryLogName === logName && anchorKey !== 0
														? new Map([...(relayedAnchors ?? []), [getThisNodeName(), copyStartTime]])
														: relayedAnchors;
												// the copy below iterates `tables`, so that is the catalog to check
												const notHeldHere = copyNotHeldReason(
													databaseName,
													tables,
													getDatabases()[databaseName],
													cloneHoldsNewDatabases(),
													() => databaseStorageExists(databaseName)
												);
												const refusalKey = `${databaseName}\0${remoteNodeName}`;
												if (notHeldHere) {
													const refusals = (copyRefusals.get(refusalKey) ?? 0) + 1;
													copyRefusals.set(refusalKey, refusals);
													const message = `Not copying ${databaseName} to ${remoteNodeName}: ${notHeldHere}`;
													if (refusals === 1) logger.info?.(message);
													else if (refusals === COPY_REFUSAL_WARN_AT)
														logger.warn?.(
															`${message} (refused ${refusals} times; no thread here has offered the copy yet)`
														);
													else logger.debug?.(message);
													wsClosed = true;
													close(1013, 'Database not held whole on this thread');
													return;
												}
												copyRefusals.delete(refusalKey);
												logger.info?.(`Starting a base copy of ${databaseName} to ${remoteNodeName}`);
												const copyAuditStore = auditStore ?? getDatabaseStores().auditStore;
												const copyFence = advertisedCopyFence(
													await leaderCopyFence(getDatabaseStores().dbisDB, copyAuditStore?.rootStore),
													getLogPurgeBound(copyAuditStore),
													Date.now()
												);
												if (closed || wsClosed) return;
												const ownGeneration = getDatabaseGeneration(auditStore)?.id;
												wholeTailOwed = copyEarnsWholeRoute({
													projection: sendingProjection,
													anchoredInLogOrder,
													anchoredOnOwnLog: Boolean(copyAnchors?.has(getThisNodeName())),
													ownLogEmpty: anchorKey === 0,
													filterStart: ownLogFilterStart(ownSubscription),
													sendsEveryTable: () => sentTableSet() === replicatingTableSet(),
													ownGeneration,
													peerTakesLogAnswer: peerCapabilitiesLearned && peerSupportsLogAnswer(peerCapabilities),
												});
												// so the first floor certified after the copy is sent again, from a scan of the tail
												wholeTailRange = wholeTailOwed !== undefined ? auditLogIterable : undefined;
												wholeTableSet = wholeTailOwed !== undefined ? sentTableSet() : undefined;
												if (wholeTailOwed !== undefined) connectionCertifiedFloors.delete(getThisNodeName());
												logger.debug?.(
													connectionId,
													`copy of ${databaseName} to ${remoteNodeName} ${wholeTailOwed !== undefined ? 'is' : 'is not'} anchored on this node's own log`
												);
												const copyStartOptions = {
													...(sendingProjection && { shardingProjection: true }),
													copyFence,
													...(wholeTailOwed !== undefined && { anchoredGeneration: wholeTailOwed }),
												};
												// Tell the follower a bulk copy is starting, its anchor, and the copy-cursor version, so it tracks
												// a resume cursor a later leader can validate before trusting the skip or the anchor.
												ws.send(
													encode(
														copyAnchors?.size && peerCapabilitiesLearned && peerSupportsOriginCursors(peerCapabilities)
															? [
																	COPY_START,
																	copyStartTime,
																	COPY_ORDER_VERSION,
																	Object.fromEntries(copyAnchors),
																	copyStartOptions,
																]
															: [COPY_START, copyStartTime, COPY_ORDER_VERSION, undefined, copyStartOptions]
													)
												);
												// Test-only (#453): one-shot stall here leaves the follower in copy mode with no
												// further frames while pings keep flowing — the connected:true copy wedge.
												const copyStallForTest = maybeStallCopyForTest(databaseName);
												if (copyStallForTest) await copyStallForTest;
												let recordsSinceCheckpoint = 0;
												// Paces the flush/yield cadence inside the copy loop below (see
												// COPY_CHECKPOINT_MAX_INTERVAL_MS). Marked on every in-loop flush/yield.
												const copyFlushPacer = createCopyFlushPacer(COPY_CHECKPOINT_MAX_INTERVAL_MS, Date.now());
												const resumeCurrentTable = copyResume?.currentTable;
												const resumeAfterKey = copyResume?.afterKey;
												// Every read here can come back missing or unreadable, and the answer to all of them is to
												// copy in full: withholding is the only outcome that can lose data, and a throw would reach
												// the outer catch and close the channel, turning a metadata hiccup into a reconnect loop.
												let withheldOriginNodeId: number | undefined;
												let withheldRecordCount = 0;
												try {
													const peerNodeRow = !legacyCopy && getHDBNodeTable().primaryStore.getSync(remoteNodeName);
													if (
														shouldWithholdPeerOwnRecords({
															cloneSource: cloneAttemptSource(),
															// the marker records the host from the leader URL, which need not be the peer's
															// node name — match either
															peerNames: [remoteNodeName, hostnameFromNodeUrl(peerNodeRow?.url)],
															peerIsOurLeader: !!peerNodeRow?.isLeader,
														})
													) {
														// NOT getIdOfRemoteNode: it mints and persists an id for an unseen name, and a fresh id
														// matches no stored record — it would withhold nothing while reporting that it had.
														const peerOriginNodeId = exportIdMapping(auditStore)?.[remoteNodeName];
														// our own id resolves for everything we authored, so filtering on it would withhold
														// this node's whole dataset
														withheldOriginNodeId = peerOriginNodeId === nodeId ? undefined : peerOriginNodeId;
														logger.warn?.(
															withheldOriginNodeId === undefined
																? `Copying ${databaseName} to ${remoteNodeName} in full: the clone-source gate is active for that peer, but this node holds no record attributed to it (harper-pro#737).`
																: `Copying ${databaseName} to ${remoteNodeName} without the records that peer originated: the clone-source gate is active for it (harper-pro#737).`
														);
													}
												} catch (error) {
													withheldOriginNodeId = undefined;
													logger.warn?.(
														`Could not determine whether ${remoteNodeName} is this node's clone source; copying ${databaseName} in full`,
														error
													);
												}
												for (const tableName of legacyCopy ? [] : orderedTableNames) {
													const table = tables[tableName];
													if (!tableToTableEntry(table)) continue; // if we aren't replicating this table, skip it
													if (!reachedResumeTable) {
														if (tableName !== resumeCurrentTable) continue; // already committed on the follower
														reachedResumeTable = true;
													}
													const rangeOptions: any = { snapshot: false, versions: true };
													// values: false, // TODO: eventually, we don't want to decode, we want to use fast binary transfer
													if (tableName === resumeCurrentTable) {
														// resume this table after the last key the follower committed
														rangeOptions.start = resumeAfterKey;
														rangeOptions.exclusiveStart = true;
													}
													for (const entry of table.primaryStore.getRange(rangeOptions)) {
														if (closed) return;
														// Bound the wall-clock gap between socket flushes and event-loop yields,
														// independent of record count. The count checkpoint below alone can let a cold
														// batch run past the watchdog window with no bytes flushed (reads dominate cost),
														// and the LOCAL_ONLY `continue` below skips normal record sending and its budgeted yield
														// entirely — a contiguous skipped run would then never reach the timers phase, so
														// the ping timer and receive side starve. Flush any pending batch (plain flush, NOT
														// an end_txn — see the watermark note below) and yield a macrotask on this cadence
														// so both watchdog variants stay satisfied regardless of which records we walk.
														const now = Date.now();
														if (copyFlushPacer.due(now)) {
															copyFlushPacer.mark(now);
															if (frame.position - frame.encodingStart > 8) {
																recordsSinceCheckpoint = 0;
																sendQueuedData();
																frame.encodingStart = frame.position;
																currentTransaction.txnLogKey = 0;
															}
															await new Promise(setImmediate);
															if (closed) return;
														}
														// After the yield, so no await separates this from the encode below, which opens the
														// row's blobs. See DESIGN.md note 24 for what a live change can and cannot be.
														const liveCopyTable = liveDeclaration(table, tableName);
														if (!liveCopyTable || !tableReplicates(liveCopyTable)) break;
														// Local-only records must never be full-copied to a peer. metadataFlags is the
														// already-available record metadata integer from the range entry — a pure bitmask
														// test, no record value decode added to this send path.
														if (entry.metadataFlags & LOCAL_ONLY) continue;
														if (
															sendingProjection &&
															liveCopyTable.residency &&
															liveCopyTable
																.getRecordResidency({ key: entry.key, residencySlot: entry.residencySlot })
																.includes(remoteNodeName)
														)
															continue;
														const retainedDelete =
															entry.value == null &&
															!(entry.metadataFlags & (INVALIDATED | REPLICA)) &&
															(!(entry.metadataFlags & FULL_WRITE_HEAD) ||
																(entry.copiedDeleteBoundary &&
																	boundaryOutranksHead(auditStore, entry.copiedDeleteBoundary, entry)))
																? entry.copiedDeleteBoundary
																: undefined;
														// same origin normalization as recordNodeId below: a row with no id reads as id 0
														if (
															withheldOriginNodeId !== undefined &&
															(retainedDelete ? retainedDelete.nodeId : (entry.nodeId ?? 0)) === withheldOriginNodeId
														) {
															withheldRecordCount++;
															continue;
														}
														logger.trace?.(
															connectionId,
															'Copying record from',
															databaseName,
															tableName,
															entry.key,
															entry.localTime
														);
														getSharedStatus()[SENDING_TIME_POSITION] = SENDING_TIME_COPYING;
														// The record's ORIGIN, not ours: stamping a copy with the copier's id
														// re-attributes every copied record, so it can never tie against its true
														// origin on the follower. `entry.nodeId` is this node's local id for that
														// origin (absent reads as 0, as the encoder writes it) — the same id space the wire uses.
														const recordNodeId = entry.nodeId ?? 0;
														const headTxnLogKey = getCopyTxnLogKey(entry, auditStore, table.tableId, recordNodeId);
														const isReplica = Boolean(entry.metadataFlags & REPLICA);
														const isStub = Boolean(entry.metadataFlags & (INVALIDATED | REPLICA));
														const stubAsInvalidation =
															isStub && peerCapabilitiesLearned && peerSupportsResidencyStubCopy(peerCapabilities);
														const legacyStubCopy = isStub && !stubAsInvalidation;
														if (legacyStubCopy && table.residency) continue;
														const tombstoneAsDelete =
															entry.value == null &&
															!isStub &&
															Boolean(entry.metadataFlags & FULL_WRITE_HEAD || retainedDelete);
														const copyVersion = retainedDelete ? retainedDelete.version : entry.version;
														const copyNodeId = retainedDelete ? retainedDelete.nodeId : recordNodeId;
														const copyTxnLogKey = retainedDelete ? retainedDelete.version : headTxnLogKey;
														const copyType = stubAsInvalidation ? 'invalidate' : tombstoneAsDelete ? 'delete' : 'put';
														// a replica's body and lifetime are this node's alone; the peer gets what a stub holder sends
														let copyValue = entry.value;
														if (isReplica) {
															// in core's demotion order (`residencyStub`), so it encodes as the demoted stub does
															copyValue = table.primaryKey ? { [table.primaryKey]: entry.key } : {};
															Object.assign(copyValue, residencyStubOf(table, entry.value));
															const createdTimeName = table.createdTimeProperty?.name;
															if (createdTimeName && entry.value[createdTimeName] != null)
																copyValue[createdTimeName] = entry.value[createdTimeName];
														}
														const copyExtendedType =
															(entry.metadataFlags &
																~0xff &
																~(HAS_RESIDENCY_SLOT | FULL_WRITE_HEAD) &
																~(ACTION_32_BIT << 24) &
																(isReplica ? ~(HAS_EXPIRATION_EXTENDED_TYPE | HAS_BLOBS) : -1)) |
															(entry.residencyId && !legacyStubCopy ? HAS_CURRENT_RESIDENCY_ID : 0);
														const encodeCopyRecord = () =>
															createAuditEntry({
																version: copyVersion,
																tableId: table.tableId,
																recordId: entry.key,
																previousVersion: null,
																nodeId: copyNodeId,
																type: copyType,
																encodedRecord: tombstoneAsDelete
																	? undefined
																	: encodeCopyRecordValue(table.primaryStore, copyValue, (blob) =>
																			sendBlobs(blob, entry.key)
																		),
																extendedType: copyExtendedType,
																residencyId: entry.residencyId,
																residencySlot: entry.residencySlot,
																previousResidencyId: null,
																expiresAt: isReplica ? undefined : entry.expiresAt,
															} as any);
														let encoded: Buffer | undefined;
														const encodeCopy = () =>
															(encoded =
																entry.metadataFlags & HAS_BLOBS && copyValue === entry.value
																	? encodeWithCopyBlobTransferTags(entry.value, encodeCopyRecord)
																	: encodeCopyRecord());
														await sendAuditRecord(
															{
																// make it look like an audit record
																recordId: entry.key,
																tableId: table.tableId,
																type: copyType,
																getValue() {
																	return copyValue;
																},
																encoded,
																version: copyVersion,
																residencyId: entry.residencyId,
																residencySlot: entry.residencySlot,
																nodeId: copyNodeId,
																extendedType: copyExtendedType,
																expiresAt: isReplica ? undefined : entry.expiresAt,
															},
															copyTxnLogKey,
															nodeId,
															encodeCopy,
															retainedDelete ? headTxnLogKey : undefined
														);
														if (closed || wsClosed) return;
														logger.debug?.(
															'sent record from table',
															entry.key,
															'length:',
															encoded?.length,
															encoded?.slice(0, 10)
														);
														// Periodically flush the accumulated records as a message so the follower commits this
														// batch and advances its resume cursor. This is a plain flush with NO sequence update:
														// emitting an end_txn here would advance the follower's received-version watermark to
														// copyStartTime mid-copy, which monitorSync could read as "caught up" and mark the clone
														// Available/cloned with rows still uncopied. (Records with differing versions already flush
														// naturally above; this also bounds same-version bulk data into committable batches.) The
														// watermark is only advanced to copyStartTime by the single end_txn after the whole copy.
														if (
															(++recordsSinceCheckpoint >= COPY_CHECKPOINT_RECORDS ||
																frame.position - frame.encodingStart >= COPY_FLUSH_BYTES) &&
															frame.position - frame.encodingStart > 8
														) {
															recordsSinceCheckpoint = 0;
															copyFlushPacer.mark(Date.now());
															sendQueuedData();
															frame.encodingStart = frame.position;
															currentTransaction.txnLogKey = 0;
														}
													}
													logger.info?.('Finished copy table', tableName, remoteNodeName);
												}
												if (closed || wsClosed) return;
												if (withheldOriginNodeId !== undefined)
													logger.warn?.(
														`Copied ${databaseName} to ${remoteNodeName} without ${withheldRecordCount} record(s) that peer originated (harper-pro#737)`
													);
												currentSequenceId = copyStartTime;
												if (!currentTransaction.txnLogKey) {
													// no records pending (none sent, or the last batch landed on a checkpoint flush):
													// force a txn so the end_txn below still carries the sequence update
													currentTransaction.txnLogKey = copyStartTime;
													frame.encodingStart = frame.position;
													frame.writeFloat64(copyStartTime);
												}
												// ALWAYS emit the final end_txn at copyStartTime. It carries the REMOTE_SEQUENCE_UPDATE
												// that advances the follower's seqId and received-version watermark to copyStartTime —
												// the sole signal that the copy is synced (per-record watermark advance is suppressed
												// during the copy). Skipping it when the last rows landed exactly on a checkpoint flush
												// would leave the clone unable to ever reach Available.
												sendAuditRecord(
													{
														type: 'end_txn',
													},
													currentSequenceId
												);
												// The full copy is done — tell the follower to clear its resume cursor and fall back to
												// normal audit-log replication from the persisted seqId (which is copyStartTime).
												// A tail re-delivery was committed before this, so it is keyed at or below this log's last
												// committed key; the follower closes its tie window at the first own-log frame above it.
												const copyTailBound = canResumePastAnchor
													? lastCommittedLogKeyExact(auditStore, logName)
													: undefined;
												ws.send(encode(copyTailBound ? [COPY_COMPLETE, copyTailBound] : [COPY_COMPLETE]));
												copying = false;
												if (sendingProjection) return;
												getSharedStatus()[SENDING_TIME_POSITION] = 0;
												currentSequenceId = copyStartTime;
											}
										}
										const logName = subscribedNodeName === getThisNodeName() ? 'local' : subscribedNodeName;
										// Capture the current generation before scanning. A commit after this live scan
										// drains must wake this iteration; subscribing afterward can miss that commit.
										const nextTransaction = whenNextTransaction(auditStore);
										capturedFloors = undefined;
										// taken before the scan: every waiter holding a marker at or below it committed before the scan began
										const passMarker = uncoveredMarker();
										if (certifiesOriginFloors() && Date.now() - lastFloorCaptureAt >= originFloorIntervalMs) {
											lastFloorCaptureAt = Date.now();
											capturedFloors = captureOriginFloors();
										}
										const deadAuditIterableForTest =
											maybeDeadAuditIterableForTest<typeof auditLogIterable>(databaseName);
										if (deadAuditIterableForTest) {
											boundaryLogName = undefined;
											auditLogIterable = deadAuditIterableForTest;
										} else if (!(auditStore.reusableIterable && auditLogIterable)) {
											// This range starts each log at a key, and a log read from a key skips every lower-keyed entry
											// appended after it. Only the copy's pre-positioned range above, and `ownLogRange` for a
											// receiver with no floor, resume past an entry in append order (harper-pro#876, #1454).
											boundaryLogName = undefined;
											const ownLogSent = excludedNodes
												? !excludedNodes.includes(getThisNodeName())
												: logName === 'local';
											if (ownLogAnchor !== undefined && !ownLogRange && ownLogSent) {
												ownLogRange = auditStore.getRange(
													ownLogFromStart
														? { log: 'local', start: 0, snapshot: false, trackCorruptTransactions: true }
														: ownLogPastAnchorRange(ownLogAnchor)
												);
												// the peer holds every own key up to its anchor, so a handoff below it would resend them
												ownLogMaxKeySent = ownLogAnchor;
												ownLogAnchor = undefined;
												const ownId = getThisNodeId(auditStore);
												const own = subscribedNodeIds[ownId];
												if (typeof own === 'object')
													subscribedNodeIds[ownId] = { ...own, startTime: ownLogFilterStart(ownSubscription) };
												if (excludedNodes && !excludedNodes.includes('local')) excludedNodes.push('local');
											}
											if (ownLogRange && !excludedNodes) auditLogIterable = ownLogRange;
											else {
												const relabeled = originFloors?.size ? namesSentUnderAnotherId(auditStore) : undefined;
												liveStartByLog = new Map([
													[logName, currentSequenceId || 1],
													...[...(originFloors ?? [])].filter(([name]) => !relabeled?.has(name)),
												]);
												auditLogIterable = auditStore.getRange({
													start: currentSequenceId || 1,
													exclusiveStart: true,
													exactStart: false,
													log: excludedNodes ? undefined : logName,
													startByLog: liveStartByLog,
													excludeLogs: excludedNodes,
													snapshot: false, // don't want to use a snapshot, and we want to see new entries
													trackCorruptTransactions: true, // a transaction a corrupt frame cuts short is withheld
												});
											}
										}
										const ownLogSliced = ownLogRange !== undefined && ownLogRange !== auditLogIterable;
										// read before the scan: every own key below it has settled, so a drained slice delivered them
										const ownFloorAtPassStart = ownLogSliced ? readOriginClosedFloor(auditStore) : undefined;
										if (ownLogSliced) {
											// a cut pass skipped the end-of-pass flush; a failed own read must not drop another log's transaction
											if (frame.position - frame.encodingStart > 8)
												sendAuditRecord({ type: 'end_txn' }, currentSequenceId);
											ownLogSlice.drained = false;
											const own = ownLogRange[Symbol.iterator]();
											for (let count = 0; ; count++) {
												const next = own.next();
												if (next.done) {
													ownLogSlice.drained = true;
													break;
												}
												const key: number = next.value.txnLogKey;
												const status = getSharedStatus();
												if (key > status[SENDING_TIME_POSITION]) status[SENDING_TIME_POSITION] = key;
												if (key > currentSequenceId) currentSequenceId = key;
												if (key > ownLogMaxKeySent) ownLogMaxKeySent = key;
												await sendAuditRecord(next.value, key);
												if (closed || wsClosed) return;
												if (endsOwnLogSlice(count, next.value)) break;
											}
											// before a record of another log can flush the frame a failure cut short
											if (ownLogReadFailed(ownLogRange) && failOwnLogRead()) return;
										}
										for (const auditRecord of auditLogIterable) {
											const key: number = auditRecord.txnLogKey;
											if (closed || wsClosed) return;
											logger.debug?.('sending audit record', key, auditRecord.recordId);
											if (tables?.test)
												logger.debug?.(
													'audit record version',
													auditRecord.version,
													'table record version',
													tables.test.primaryStore.getEntry(auditRecord.recordId)?.version
												);
											// Clamped like the cursors below: append order is not key order, so a late-committed
											// older entry would otherwise report send progress going backwards in cluster_status.
											const status = getSharedStatus();
											if (key > status[SENDING_TIME_POSITION]) status[SENDING_TIME_POSITION] = key;
											// The frame carries the real key; this cursor only climbs. Append order is not key order, so a
											// late-committed older entry would otherwise drag the resume point back over records sent.
											if (key > currentSequenceId) currentSequenceId = key;
											await sendAuditRecord(auditRecord, key);
											if (closed || wsClosed) return;
											if (key > auditSubscription.startTime) auditSubscription.startTime = key; // don't double send
										}
										if (closed || wsClosed) return;
										if (
											ownLogRange &&
											ownLogRange === auditLogIterable &&
											ownLogReadFailed(ownLogRange) &&
											failOwnLogRead()
										)
											return;
										if (ownLogSliced && ownLogRange) {
											// a cut slice left entries of this log unsent, so this pass proves nothing: send the rest now
											if (!ownLogSlice.drained) continue;
											// Every own key below the floor is delivered, so the other logs' range carries this log from just below
											// it. Only once the floor passes every key already sent: that range then resends none of them, however
											// long a held transaction keeps the floor low.
											if (isValidFloor(ownFloorAtPassStart) && ownFloorAtPassStart > ownLogMaxKeySent) {
												const start = Math.max(
													cursorBelowFloor(ownFloorAtPassStart),
													ownLogFilterStart(ownSubscription)
												);
												ownLogRange[Symbol.iterator]().return?.();
												ownLogRange = undefined;
												const ownId = getThisNodeId(auditStore);
												const own = subscribedNodeIds[ownId];
												if (typeof own === 'object') subscribedNodeIds[ownId] = { ...own, startTime: start };
												liveStartByLog?.set('local', start);
												const index = excludedNodes.indexOf('local');
												if (index !== -1) excludedNodes.splice(index, 1);
												auditLogIterable.addLog?.('local');
											}
										}
										// Backstop for the pre-COPY_START probe, which pulled a different iterable. Every failure signal
										// counts, not just the boundary one: a local iterator that dies mid-pass leaves the reusable
										// iterable exhausted while the follower's cursor keeps advancing. Drop the append-order range and
										// let the next pass rebuild an ordinary one — closing instead would reconnect straight back into
										// the same failing boundary.
										const range: any = auditLogIterable;
										if (
											boundaryLogName &&
											((TEST_FAIL_TAIL_AFTER_COPY && wholeTailOwed !== undefined) ||
												range?.exactStartFailures?.size > 0 ||
												range?.failedLogs?.size > 0 ||
												range?.corruptFrameStop?.breaks > 0)
										) {
											logger.error?.(
												connectionId,
												'the resume boundary failed while tailing; falling back to a timestamp resume',
												databaseName,
												boundaryLogName
											);
											// before the range that holds the evidence is dropped, so the next pass cannot flush a cut transaction
											if (currentTransaction.txnLogKey) dropTransactionCutByCorruptFrame();
											boundaryLogName = undefined;
											auditLogIterable = undefined;
											stopMarkers();
											withdrawRouteWhole();
											if (originFloors?.size) {
												({ originFloors, originFloorById } = applyRelayedAnchorFloors(
													originFloors,
													undefined,
													undefined,
													exportIdMapping(auditStore)
												));
											}
											// Retry now, not on the next commit: whatever this boundary failed to deliver needs an
											// ordinary range rebuilt from currentSequenceId, not a wait for unrelated future activity
											// that may never come on an otherwise-idle database.
											continue;
										}
										if (frame.position - frame.encodingStart > 8) {
											sendAuditRecord(
												{
													type: 'end_txn',
												},
												currentSequenceId
											);
										}
										// after the first live pass, so after any base copy
										if (ownOriginRange && !ownOriginRangeSettled) {
											ownOriginRangeSettled = true;
											auditStore.loadLogs?.();
											// a range over a log this node never had would create it
											const recoveryRange: any = auditStore.logByName?.has(ownOriginRange.name)
												? auditStore.getRange({
														log: ownOriginRange.name,
														start: ownOriginRange.startTime,
														end: ownOriginRange.endTime,
														exclusiveStart: true,
														snapshot: false,
														trackCorruptTransactions: true,
													})
												: [];
											for (const auditRecord of recoveryRange) {
												if (closed || wsClosed) return;
												if (ownOriginRangeCut) break;
												const recordTable = tableSubscriptionToReplicator.tableById?.[auditRecord.tableId];
												if (
													!returnedByOwnOriginRecovery(
														liveDeclaration(recordTable, recordTable?.tableName),
														auditRecord.type
													)
												) {
													await yieldSendLoop();
													continue;
												}
												await sendAuditRecord(auditRecord, auditRecord.txnLogKey);
											}
											if (closed || wsClosed) return;
											if (currentTransaction.txnLogKey) dropTransactionCutByCorruptFrame(recoveryRange);
											if (frame.position - frame.encodingStart > 8)
												sendAuditRecord({ type: 'end_txn' }, currentSequenceId);
											settleOwnOriginRange(ownOriginRange, recoveryRange);
										}
										// Core latches a log's iterator done at a corrupt frame, and a reusable range is kept for the
										// session, so that log sends nothing more on this connection. Recover by reconnecting: the
										// peer's durable and per-origin cursors position the next range, which a sender-side reseed
										// cannot do safely (harper-pro#876). The stopped range stays in place until then, so the
										// certification check below still sees its failure.
										const stoppedRanges =
											range?.corruptFrameStop?.breaks > 0 || ownLogCorruptRange
												? [...new Set([range, ownLogCorruptRange])].filter(
														(stopped: any) => stopped?.corruptFrameStop?.breaks > 0
													)
												: NO_STOPPED_RANGES;
										// a torn tail recovers by reconnecting, even while another log is held at a mid-log break
										const tornTailStopped = stoppedRanges.some((stopped: any) => !stopped.corruptFrameStop.midLogBreak);
										if (stoppedRanges.length > 0 && auditStore.reusableIterable) {
											for (const stopped of stoppedRanges) {
												if (!stopped.corruptFrameStop.midLogBreak || reportedMidLogBreakRanges.has(stopped)) continue;
												reportedMidLogBreakRanges.add(stopped);
												logger.error?.(
													connectionId,
													`Replication send to ${remoteNodeName} (db: "${databaseName}") stopped at a mid-log corrupt transaction-log frame; entries behind it are not sent on this connection. Repair the transaction log or re-clone this node.`
												);
											}
											if (!tornTailStopped) {
												// Core's fail-stop: no fresh range can cross a mid-log break, so reconnecting would only churn.
												sendLogRecoveryPending = false;
											} else if (sendLogStopGeneration === undefined) {
												sendLogStopGeneration = nextTransaction;
											} else if (
												sendLogRecoveryTimer === undefined &&
												(sendLogRecoveryPending || sendLogStopGeneration !== nextTransaction)
											) {
												// A superseded loop must not tear down its replacement's socket.
												if (supersededOrClosed()) return;
												const status = getSharedStatus();
												const now = Date.now();
												const delayMs = sendLogBreakReconnectDelayMs(
													status?.[LAST_SEND_LOG_BREAK_RECONNECT_TIME_POSITION] ?? 0,
													now
												);
												if (delayMs === 0) {
													if (status) status[LAST_SEND_LOG_BREAK_RECONNECT_TIME_POSITION] = now;
													closed = true;
													const fireDetail = recordFireForLog('send-log-break');
													logger.warn?.(
														connectionId,
														`Replication send to ${remoteNodeName} (db: "${databaseName}") stopped at a torn transaction-log frame; reconnecting so the peer resumes from its cursor — ${fireDetail}`
													);
													// A graceful close, not forceReconnect's terminate: the socket is healthy, and the
													// transaction flushed above must reach the peer. The close handler's retry reconnects.
													close(1011, 'send range stopped at a torn transaction-log frame; reconnecting');
													return;
												}
												sendLogRecoveryPending = true;
												sendLogRecoveryTimer = setTimeout(
													() => {
														sendLogRecoveryTimer = undefined;
														wakeSender?.();
													},
													delayMs + Math.random() * SEND_LOG_BREAK_RECONNECT_JITTER_MS
												).unref();
											}
										} else if (sendLogRecoveryPending) sendLogRecoveryPending = false;
										if (capturedFloors) {
											const liveRange: any = auditLogIterable;
											// exactStartFailures alone is not a scan-integrity signal on an ordinary range: core
											// reports `missing` whenever the first polled entry isn't exactly the cursor, which is
											// the ordinary, healthy case for a plain (non-boundary) resume (see boundaryLogName's
											// comment above). failedLogs and corruptFrameStop are genuine scan failures on ANY
											// range and must still withhold certification even when there is no boundary.
											if (
												(boundaryLogName && liveRange?.exactStartFailures?.size > 0) ||
												liveRange?.failedLogs?.size > 0 ||
												liveRange?.corruptFrameStop?.breaks > 0
											) {
												// a scan that may have skipped an entry can certify nothing more on this range
												if (floorEmissionLatchedRange !== liveRange) {
													logger.warn?.(
														connectionId,
														`A transaction-log scan for ${remoteNodeName} reported a failure; origin floors are no longer certified on this connection until it reconnects`
													);
													withdrawRouteWhole();
												}
												floorEmissionLatchedRange = liveRange;
											} else if (floorEmissionLatchedRange !== liveRange && !ownLogRangeFailed) {
												certifyOriginFloors(capturedFloors);
												// this scan read the tail from the copy's anchor in append order through the floor it certified
												if (wholeTailOwed !== undefined && wholeTableSet !== sentTableSet()) {
													logger.debug?.(
														connectionId,
														`the tables sent to ${remoteNodeName} changed after the copy; the route is not marked whole`
													);
													withdrawRouteWhole();
												} else if (
													wholeTailOwed !== undefined &&
													wholeTailRange !== undefined &&
													auditLogIterable === wholeTailRange &&
													connectionCertifiedFloors.has(getThisNodeName()) &&
													!closed &&
													!wsClosed
												) {
													ws.send(encode([ROUTE_WHOLE, wholeTailOwed]));
													logger.debug?.(
														connectionId,
														`the tail behind the copy to ${remoteNodeName} is proven; marking the route whole`
													);
													wholeTailOwed = undefined;
												} else if (wholeTailOwed !== undefined)
													logger.debug?.(
														connectionId,
														`the tail behind the copy to ${remoteNodeName} is not proven yet`,
														auditLogIterable === wholeTailRange,
														connectionCertifiedFloors.has(getThisNodeName())
													);
											}
											capturedFloors = undefined;
										}
										let markersProven = false;
										if (demand) {
											const liveRange: any = auditLogIterable;
											if (
												(boundaryLogName && liveRange?.exactStartFailures?.size > 0) ||
												liveRange?.failedLogs?.size > 0 ||
												liveRange?.corruptFrameStop?.breaks > 0
											)
												stopMarkers();
											markersProven = !markersUnproven;
											if (markersProven && passMarker > lastConfirmationMarkerSent && !closed && !wsClosed) {
												ws.send(encode([CONFIRMATION_MARKER, passMarker]));
												lastConfirmationMarkerSent = passMarker;
											}
										}
										getSharedStatus()[SENDING_TIME_POSITION] = 0;
										if (!supersededOrClosed()) options.connection?.onSenderCaughtUp?.();
										// a timed wake can land after the socket was marked closed, before the close event
										if (closed || wsClosed) return;
										// A commit that landed during the scan rotated the promise captured before it: rescan
										// immediately, without paying for timer setup, a Promise/executor allocation or a waker.
										if (whenNextTransaction(auditStore) !== nextTransaction) continue;
										// The recovery timer fired during this pass, when no waker was parked to receive it.
										if (sendLogRecoveryPending && sendLogRecoveryTimer === undefined) continue;
										// a waiter registered during the pass (its wake found no parked waker) needs a pass that begins after it
										if (markersProven && uncoveredMarker() > lastConfirmationMarkerSent) continue;
										// an `includeNodes` update re-admits a log whose entries are already committed
										let wake: () => void;
										// one timer per loop; an exit that skips the clear leaks nothing but one unreferenced timer
										if (certifiesOriginFloors()) {
											if (floorTimer) floorTimer.refresh();
											else floorTimer = setTimeout(() => wakeSender?.(), originFloorIntervalMs).unref();
										}
										try {
											await new Promise<void>((resolve, reject) => {
												wake = wakeSender = resolve;
												wakeSenderFailed = reject;
												// One reaction per transaction generation: a timed wake sees the same pending promise
												// again, and a reaction per wake would accumulate on an idle database.
												if (attachedNextTransaction !== nextTransaction) {
													attachedNextTransaction = nextTransaction;
													nextTransaction.then(
														() => wakeSender?.(),
														(error) => wakeSenderFailed?.(error)
													);
												}
											});
										} finally {
											// a superseded loop must not clear the live loop's waker
											if (wakeSender === wake) wakeSender = undefined;
										}
										// a timed wake can land after the socket was marked closed, before the close event
										if (closed || wsClosed) return;
									} while (!closed);
								} finally {
									clearTimeout(floorTimer);
									clearTimeout(sendLogRecoveryTimer);
									demand?.buffer.cancel();
								}
							})
							.catch((error) => {
								logger.error?.(connectionId, 'Error handling subscription to node', error);
								// A replaced subscription's failure must not set the veto its replacement inherits.
								if (auditSubscription === sendSubscription && !supersededOrClosed())
									options.connection?.onSendFailed?.();
								// An authorization-watch rejection before it resolves reaches this chain too (the setup
								// gate awaits the same promise), and that chain has already closed with a more accurate
								// code — so a second close here would only overwrite the reason.
								if (closed || wsClosed) return;
								closed = true;
								// 1011, never 1008: an internal fault must stay on the transient retry schedule
								close(1011, 'Error handling subscription to node ' + error);
							});
						break;
					}
					default: {
						// Counted and warned, never closed, and the resume cursor still advances past it — see
						// the unrecognized-command contract in DESIGN.md.
						const logCommand = noteUnknownCommand(unknownCommands, command);
						const { emit, suppressedCount } = decideThrottledWarn(unknownCommandWarnThrottle, Date.now());
						if (emit) {
							// Only the code and the counts: the frame body is peer-controlled and can carry
							// credentials (see redactOperationForLog).
							logger.warn?.(connectionId, 'Ignoring unrecognized replication command frame', {
								command: logCommand,
								database: databaseName,
								node: remoteNodeName,
								countOnThisConnection: unknownCommands.count,
								suppressedCountOnWorker: suppressedCount,
							});
						}
						break;
					}
				}
				return;
			}

			/* If we are past the commands, we are now handling an incoming replication message, the next block
			 * handles parsing and transacting these replication messages */
			// Every record in this body is delivered with `tableSubscriptionToReplicator.send()`, so resolve the
			// subscription before decoding any of it rather than throwing per record (harper-pro#622).
			if (!residencyIdentityBound && databaseDeclaresResidency())
				throw new Error('Sharding requires a configured peer identity');
			if (!(await whenSubscriptionResolved())) return;
			if (connectionSuperseded()) return;
			refreshShardingAdmission();
			// The origin's log key for every record in this body, read once. It is what the apply
			// transaction commits under, so the destination's log for this origin keeps the origin's clock
			// and a downstream peer's resume cursor stays comparable with it (harper-pro#790).
			// Read only after proving the header is there: a body shorter than its own 8-byte header is
			// malformed, and getFloat64 would throw a RangeError past every graceful path below.
			const frameTxnLogKey = body.byteLength >= 8 ? decoder.getFloat64(0) : NaN;
			const ownNodeId = ownNodeIdOf(auditStore);
			if (!isValidFrameTxnLogKey(frameTxnLogKey)) {
				// Hold rather than skip, as the missing-table-decoder path does: nothing durable or
				// status-visible has moved yet, so closing leaves the cursor where it was and the peer
				// re-sends from it. Latch inbound off BEFORE closing so queued frames cannot advance it.
				recordAction(true, DECODE_HOLD_METRIC, databaseName + '.frame-log-key');
				logger.error?.(
					connectionId,
					`Replication frame from ${remoteNodeName} for ${databaseName} carries an out-of-range transaction-log key (${frameTxnLogKey}); holding and reconnecting`
				);
				wsClosed = true;
				close(1011, 'invalid replication frame log key');
				return;
			}
			// A valid prefix must not commit the frame cursor past a later forbidden origin or owner projection.
			const messageIsCopyFrame = inCopyMode && !copyCompleteReceived;
			let frameOwnMessages: Set<string> | undefined;
			let selfCopyBound = 0;
			if (admittedLayout || residencyMapInstalled()) {
				decoder.position = 8;
				while (decoder.position < body.byteLength) {
					const length = decoder.readInt();
					const start = decoder.position;
					if (length === 9 && decoder.getUint8(start) === REMOTE_SEQUENCE_UPDATE) break;
					if (!(length > 0) || start + length > body.byteLength) {
						wsClosed = true;
						close(1011, 'Invalid sharded replication frame');
						return;
					}
					const record = readAuditEntry(body, start, start + length);
					const origin = remoteShortIdToLocalId.get(record.nodeId);
					if (!projectionCopy && restrictedOrigins && (origin === undefined || origin !== directShardingOriginId)) {
						refuseShardingSource(
							origin === undefined ? String(record.nodeId) : (getNodeNameForId(auditStore, origin) ?? `node#${origin}`)
						);
						return;
					}
					const tableDecoder = tableDecoders[record.tableId];
					// The apply loop skips a refused generation's records; holding the frame for one would
					// re-send it on every reconnect.
					if (tableDecoder && peerGenerationRefused(tableDecoder)) {
						decoder.position = start + length;
						continue;
					}
					const Table = tableDecoder?.table;
					if (Table?.residency && origin === ownNodeId && isResidencyRecord(record.type)) {
						if (!messageIsCopyFrame || !isValidRecordVersion(record.version)) {
							recordAction(true, DECODE_HOLD_METRIC, databaseName + '.self-origin');
							recordShardingWait(databaseName, getThisNodeName(), true);
							wsClosed = true;
							close(1011, 'Sharded self-origin recovery requires a valid snapshot');
							return;
						}
						selfCopyBound = Math.max(selfCopyBound, record.version, frameTxnLogKey);
					}
					if (record.type === 'invalidate' && !Table) {
						wsClosed = true;
						close(1011, 'Missing sharding table structure');
						return;
					}
					if ((projectionCopy || record.type === 'invalidate') && Table?.residency) {
						const reference = receivedResidencyLists.get(record.residencyId);
						const slot =
							reference && !Array.isArray(reference)
								? resolveSlotReference(Table, record.recordId, reference, referenceSnapshots.get(reference))
								: undefined;
						if (
							(Table.residency.byAttribute && slot === undefined) ||
							Table.getRecordResidency({ key: record.recordId, residencySlot: slot }).includes(server.hostname)
						) {
							recordShardingWait(databaseName, remoteNodeName, true);
							wsClosed = true;
							close(1011, 'An owned sharding slot requires a complete record body');
							return;
						}
					}
					decoder.position = start + length;
				}
			}
			if (selfCopyBound) {
				try {
					await noteShardingCopyBound(databaseName, selfCopyBound, remoteNodeName);
				} catch (error) {
					logger.warn?.(connectionId, 'Holding sharding copy until its origin bound is durable', error);
					wsClosed = true;
					close(1011, 'Sharding copy origin bound is not durable');
					return;
				}
				if (connectionSuperseded()) return;
			}
			decoder.position = 8;
			let beginTxn = true;
			let txnNodeId: number;
			let event;
			let sequenceIdReceived;
			let maxBatchTxnLogKey; // this batch's origin log key; end_txn resume cursor when no sequence-update set lastSequenceIdReceived
			// The log key is one value for the whole body, so the cursor and watermark below are recorded
			// on the first record that is not part of a bulk copy rather than re-derived per record.
			let recordedFrameTxnLogKey = false;
			// `lockBarrier` control records in this body, reported as applied from the frame's onCommit —
			// the successor-freshness proof (recordLockFreshness.ts) is the committed entry, never the frame.
			let frameBarriers: { originId: number | undefined; nonce: number }[] | undefined;
			// Last copy-frame key seen in this message body, applied OR skipped as an identity tie — the copy
			// resume cursor must cover skipped keys too, or a copy whose records we all already hold would
			// never advance it and every reconnect would restart the copy from the beginning.
			let lastCopyFrameKey: { table: string; id: any } | undefined;
			let frameQueuedCopyRows: any[] | undefined;
			let lastYieldTime = performance.now();
			// Latch the copy-frame status ONCE for this whole WS message body. The decode loop below awaits
			// (waitForDrain / setImmediate) and ws does not serialize async message handlers, so a later
			// COPY_COMPLETE could otherwise flip copyCompleteReceived mid-body and make trailing rows fall back to
			// the audited/resequencing path — reintroducing the O(n) copy-time work this avoids. (harper-pro#480)
			// a copy frame's key is a walk position, not a log key
			const recordFrameOrigins = !messageIsCopyFrame && recordsOriginCursors();
			// almost every frame holds one origin; a second one allocates
			let frameOrigin: number | undefined;
			let frameMoreOrigins: number[] | undefined;
			// Copy frames get a walk position, and everything staging or blob-tagging against it is
			// captured NOW (decode time): onCommit runs later from the apply queue, by which time a
			// same-socket COPY_START may have replaced the pass and its copyStartTime/copyOrder — staging
			// this frame's key under those new values would claim keys the new walk has not delivered.
			// Non-copy frames never touch the watermark (live replication pays no bookkeeping, #699).
			const copyFrameIndex = messageIsCopyFrame ? copyWatermark.beginFrame() : undefined;
			const copyFramePass = copyWatermark.currentPass;
			const copyFrameStartTime = copyModeStartTime;
			const copyFrameOrder = copyModeOrderVersion;
			const copyFrameWidened = Boolean(
				currentCopyPass?.resumedWithWidening || options.connection?.routeFullCoverage === false
			);
			const copyFrameFullCoverage = options.connection?.routeFullCoverage !== false;
			const copyFrameSupportsCheckpoints = messageIsCopyFrame && copyApplyActive() && supportsCheckpointFloors();
			let lastWrites: Map<string, number> | undefined;
			do {
				getSharedStatus();
				const eventLength = decoder.readInt();
				if (eventLength === 9 && decoder.getUint8(decoder.position) == REMOTE_SEQUENCE_UPDATE) {
					// this is an empty txn ending, but need to record the timestamps
					decoder.position++;
					lastSequenceIdReceived = sequenceIdReceived = decoder.readFloat64();
					replicationSharedStatus[RECEIVED_VERSION_POSITION] = Math.max(
						// ensure monotonicity
						lastSequenceIdReceived,
						replicationSharedStatus[RECEIVED_VERSION_POSITION]
					);
					replicationSharedStatus[RECEIVED_TIME_POSITION] = Date.now();
					replicationSharedStatus[RECEIVING_STATUS_POSITION] = RECEIVING_STATUS_WAITING;
					// Clamp: an empty sequence update carries no commit/blob-durability gate, so while any blob is
					// not yet durable it must not push the resume cursor past the last fully-durable point.
					// seqUpdateEndTxn also gates copy-apply durability (flush before [seq] = copyStartTime).
					tableSubscriptionToReplicator.send(
						seqUpdateEndTxn(cursorBlockedByBlob() ? lastDurableSequenceId : lastSequenceIdReceived)
					);
					logger.trace?.('received remote sequence update', lastSequenceIdReceived, databaseName);
					break;
				}
				const start = decoder.position;
				frameCarriedRecords = true;
				const auditRecord = readAuditEntry(body, start, start + eventLength);
				if (!isValidRecordVersion(auditRecord.version)) {
					recordAction(true, DECODE_HOLD_METRIC, databaseName + '.record-version');
					logger.error?.(
						connectionId,
						`Replication record from ${remoteNodeName} for ${databaseName} carries an out-of-range version (${auditRecord.version}); holding and reconnecting`
					);
					wsClosed = true;
					close(1011, 'invalid replication record version');
					return;
				}
				const localSourceNodeId = translateOrigin(auditRecord.nodeId);
				const fromThisNode = localSourceNodeId === ownNodeId;
				if (localSourceNodeId === undefined) {
					// past the per-connection cap, or not an id at all: hold rather than mint without bound
					recordAction(true, DECODE_HOLD_METRIC, databaseName + '.origin');
					logger.error?.(
						connectionId,
						`Replication record from ${remoteNodeName} for ${databaseName} carries origin id ${auditRecord.nodeId}, which cannot be given a name; holding and reconnecting`
					);
					wsClosed = true;
					close(1011, 'untranslatable replication origin');
					return;
				}
				if (!projectionCopy && restrictedOrigins && localSourceNodeId !== directShardingOriginId) {
					refuseShardingSource(getNodeNameForId(auditStore, localSourceNodeId) ?? `node#${localSourceNodeId}`);
					return;
				}
				if (
					COPY_APPLY_FAILURE_KEY_FOR_TEST !== undefined &&
					messageIsCopyFrame &&
					COPY_APPLY_FAILURE_KEY_FOR_TEST === String(auditRecord.recordId)
				)
					throw new Error(`HARPER_TEST_COPY_APPLY_FAILURE_KEY: refusing copy row ${auditRecord.recordId}`);
				const tableDecoder = tableDecoders[auditRecord.tableId];
				if (!tableDecoder) {
					// No structure/decoder for this table id yet. tableDecoders is populated only by a
					// TABLE_FIXED_STRUCTURE message, which the sender always emits BEFORE the first record of a
					// table (see the length-gated send at ~2882) over an ordered WS — so reaching here means the
					// structure sync was missed (a reset/edge case) or the table's schema has not propagated to
					// this node yet (#1497 family). Both are TRANSIENT/recoverable — categorically unlike an
					// undecodable record (handled as permanent below). So HOLD rather than skip-and-advance: skipping
					// would seal a still-deliverable record under the resume cursor, and falling through would crash
					// (the decode throws on `tableDecoder.name`, then the catch's `tableDecoder.decoder` deref throws
					// again and escapes the catch — a wedge). Close so the leg reconnects and resumes from the durable
					// cursor, which re-sends TABLE_FIXED_STRUCTURE and lets the record decode. The cursor is not
					// advanced (we return before this record applies), so nothing is lost.
					logger.error?.(
						connectionId,
						`No decoder for table id ${auditRecord.tableId} in ${databaseName}; holding and reconnecting to resync table structures`
					);
					recordAction(true, DECODE_HOLD_METRIC, databaseName + '.' + auditRecord.tableId);
					// Latch inbound off BEFORE closing (markInboundClosed-first, #440): frames already queued on the
					// messageProcessing chain — or delivered by the peer before the close handshake completes — would
					// otherwise run onWSMessage and advance the resume cursor past this held record, silently turning
					// the hold into a skip. `close()` alone does not set `wsClosed`.
					wsClosed = true;
					close(1011, 'missing table structure; reconnecting to resync');
					return;
				}
				if (peerGenerationRefused(tableDecoder)) {
					// A dead generation's records are skipped, and its peer retires the table once it learns the marker.
					logger.trace?.(
						connectionId,
						'skipping record of a dropped table generation',
						databaseName + '.' + tableDecoder.name
					);
					if (auditRecord.extendedType & HAS_BLOBS) discardRecordBlobs(auditRecord, tableDecoder);
					decoder.position = start + eventLength;
					continue;
				}
				// Route exclusions plus this node's non-replicating tables: a backstop for an older
				// sender that still forwards both. The sender's gate is the enforcement point.
				if (receiveBlockedTables === undefined) {
					const firstNode = options.connection?.nodeSubscriptions?.[0];
					const receivesFromEntries =
						firstNode?.routeReplicates?.receivesFrom ??
						(authorization?.replicates && typeof authorization.replicates === 'object'
							? authorization.replicates.receivesFrom
							: undefined);
					const blocked = new Map<string, string>();
					const routeExcluded = getExcludedTablesForRouteEntries(receivesFromEntries, remoteNodeName, databaseName);
					if (routeExcluded)
						for (const tableName of routeExcluded) blocked.set(tableName, 'table excluded by the receive route');
					for (const tableName in tables)
						if (!tableReplicates(tables[tableName]) && !blocked.has(tableName))
							blocked.set(tableName, 'table does not replicate on this node');
					receiveBlockedTables = blocked.size > 0 ? blocked : null;
				}
				const dropReason = receiveBlockedTables && tableDecoder && receiveBlockedTables.get(tableDecoder.name);
				if (dropReason) {
					logger.trace?.(
						connectionId,
						'dropping incoming replication for',
						databaseName + '.' + tableDecoder.name,
						'from',
						remoteNodeName,
						dropReason
					);
					if (auditRecord.extendedType & HAS_BLOBS) discardRecordBlobs(auditRecord, tableDecoder);
					const originId = remoteShortIdToLocalId.get(auditRecord.nodeId);
					if (
						!(requestsLeftOut(tableDecoder.name) || auditRecord.extendedType & LOCAL_ONLY
							? await recordUnowedDrop(originId, tableDecoder.name, dropReason)
							: await recordReplicationHole(
									originId,
									tableDecoder.name,
									dropReason,
									Math.max(frameTxnLogKey, auditRecord.version || 0)
								)) ||
						connectionSuperseded()
					)
						return;
					decoder.position = start + eventLength;
					continue;
				}
				// Defense-in-depth: a correct sender never forwards local-only records, but if one ever
				// arrives (older/misconfigured peer), drop it here. The flag rides the audit entry's
				// extendedType — a bitmask test on the already-decoded header, no record value decode.
				if (auditRecord.extendedType & LOCAL_ONLY) {
					logger.trace?.(
						connectionId,
						'dropping incoming local-only replication record',
						databaseName,
						auditRecord.recordId,
						'from',
						remoteNodeName
					);
					if (
						!(await recordUnowedDrop(
							remoteShortIdToLocalId.get(auditRecord.nodeId),
							tableDecoder?.name ?? ANY_TABLE,
							'local-only record forwarded by the peer'
						)) ||
						connectionSuperseded()
					)
						return;
					decoder.position = start + eventLength;
					continue;
				}
				let residencyList;
				if (auditRecord.residencyId) {
					residencyList = receivedResidencyLists.get(auditRecord.residencyId);
					if (
						residencyList === undefined &&
						(tableDecoder.table?.residency ||
							auditRecord.residencyId >= 0x80000000 ||
							!receivedResidencyLists.has(auditRecord.residencyId))
					) {
						wsClosed = true;
						close(1011, 'unknown sharding reference');
						throw new Error('Unknown connection sharding reference; holding replication cursor');
					}
					logger.trace?.(
						connectionId,
						'received residency list',
						residencyList,
						auditRecord.type,
						auditRecord.recordId
					);
				}
				const id = auditRecord.recordId;
				let residencySlot: number | undefined;
				if (
					residencyList &&
					!Array.isArray(residencyList) &&
					(!tableDecoder.table?.residency || !isResidencyRecord(auditRecord.type))
				) {
					if (connectionSuperseded()) return;
					const error = new Error('Received a slot reference without its table policy');
					recordResidencyPolicyAgreement(databaseName, remoteNodeName, error);
					throw error;
				}

				let incompleteCopyTie = false;
				const boundsBySource = copyTailSourceBound !== undefined && localSourceNodeId === copySourceOriginId;
				// each rule closes only on frames it bounds, so a source frame past the clock leaves relayed origins open
				if (!messageIsCopyFrame) {
					if (boundsBySource) {
						if (copyTailSourceOpen && frameTxnLogKey > copyTailSourceBound) copyTailSourceOpen = false;
					} else if (copyTailTieBelowKey !== 0 && frameTxnLogKey >= copyTailTieBelowKey) copyTailTieBelowKey = 0;
				}
				const inCopyTail =
					!messageIsCopyFrame &&
					auditRecord.type !== 'message' &&
					(boundsBySource ? copyTailSourceOpen : frameTxnLogKey < copyTailTieBelowKey);
				const queuedCopyRow =
					inCopyTail && auditRecord.extendedType & HAS_BLOBS
						? queuedCopyRows.get(tableDecoder.name)?.get(writeKeyId(id))
						: undefined;
				const queuedCopyTie =
					queuedCopyRow?.version === auditRecord.version && queuedCopyRow.nodeId === localSourceNodeId;
				const copyStored = queuedCopyTie
					? COPY_FRAME_TIED
					: (messageIsCopyFrame || inCopyTail) && auditRecord.extendedType & HAS_BLOBS
						? await resolveCopyFrameStoredBlobs(
								tableDecoder,
								id,
								auditRecord.version,
								remoteShortIdToLocalId?.get(auditRecord.nodeId),
								blobFileMissingOrIncompleteAsync,
								repairDeclines,
								messageIsCopyFrame && copyCertification
									? async (value) => {
											const complete = await storedBlobsAreComplete(value);
											incompleteCopyTie = !complete;
											return complete;
										}
									: undefined,
								messageIsCopyFrame ? undefined : blobSaveInFlight
							)
						: undefined;
				if (connectionSuperseded()) return;
				// A copy frame is applied as a snapshot with no duplicate detection, so it re-mints the
				// record's blobs as fresh local files and dereferences the durable ones we already hold —
				// and if the copy is interrupted mid-blob the record is left on a PENDING stub the source
				// cannot fill. Skip a frame that ties with what we have, which copy mode would otherwise
				// never detect: it is outside the leading-duplicate window (a copy has no resume cursor).
				// Blob-carrying records only; re-applying an identical blob-less record is harmless.
				if (messageIsCopyFrame && copyStored?.tie && discardTiedRecordBlobs(auditRecord, tableDecoder, id, true)) {
					noteReceiveLiveness();
					if (tableDecoder?.name) lastCopyFrameKey = { table: tableDecoder.name, id };
					logger.trace?.(connectionId, 'copy identity-tie skip', 'id', id, 'version', auditRecord.version);
					decoder.position = start + eventLength;
					continue;
				}
				if (
					fromThisNode &&
					ownOriginRecoveryRequested !== undefined &&
					!messageIsCopyFrame &&
					!(auditRecord.extendedType & HAS_BLOBS) &&
					(isHeldOwnWrite(readLocalEntry(tableDecoder, id), auditRecord.version, localSourceNodeId) ||
						(auditRecord.type === 'message' &&
							isHeldOwnMessage(
								(frameOwnMessages ??= ownMessagesLoggedAt(auditStore, frameTxnLogKey)),
								tableDecoder.table?.tableId,
								id,
								auditRecord.version
							)))
				) {
					decoder.position = start + eventLength;
					continue;
				}
				const isCopyApply =
					messageIsCopyFrame &&
					copyApplyActive() &&
					(frameTxnLogKey < copyModeStartTime ||
						(tableDecoder.table?.residency && fromThisNode) ||
						(STORAGE_IS_ROCKSDB && auditRecord.type === 'invalidate'));
				let receivedBlobs: any[] | undefined;
				let recordLocalBlobs: any[] | undefined;
				// Dangling-blob repair pairing (#699): computed only for blob-carrying records in the windows
				// where identity-tie duplicates occur — every copy frame, a copy's tail and a resume's leading-duplicate tail —
				// so live replication never pays the existing-entry read. A tie's re-delivered bytes stream
				// INTO the stored record's damaged fileIds (repairBlobFile), so the tie-skipped record needs
				// no rewrite and its dangling reference heals in place. MUST be computed BEFORE
				// decodeBlobsWithWrites: getEntry decodes the stored value, and doing that while this
				// record's blob callback is installed re-enters the callback on the stored record's own blob
				// references (unbounded recursion).

				if (recordFrameOrigins) {
					if (frameOrigin === undefined) frameOrigin = localSourceNodeId;
					else if (frameOrigin !== localSourceNodeId && !frameMoreOrigins?.includes(localSourceNodeId))
						(frameMoreOrigins ??= []).push(localSourceNodeId);
				}
				// A later write of this transaction replaced this entry's value: the row at this version does not hold its
				// blobs, so it is neither applied, aliased nor used to repair the row. Its transfer is left for a record that
				// shares it, and the orphan reclaim releases it otherwise.
				const superseded =
					!messageIsCopyFrame &&
					(copyStored?.tie || copyStored?.repairTargets != null) &&
					(lastWrites ??= lastWriteStarts(body, decoder)).get(
						rowWriteKey(auditRecord.nodeId, auditRecord.tableId, id)
					) > start;
				const tiedStoredBlob =
					!superseded && !messageIsCopyFrame && copyStored?.tie
						? queuedCopyTie
							? queuedCopyRow.blob
							: copyStored.storedBlob
						: undefined;
				if (
					superseded ||
					(tiedStoredBlob &&
						!failedCopySaves.has(getFileId(tiedStoredBlob)) &&
						discardTiedRecordBlobs(auditRecord, tableDecoder, id, false, tiedStoredBlob))
				) {
					if (!inCopyMode && !recordedFrameTxnLogKey && !fromThisNode) {
						recordedFrameTxnLogKey = true;
						replicationSharedStatus[RECEIVED_VERSION_POSITION] = Math.max(
							frameTxnLogKey,
							replicationSharedStatus[RECEIVED_VERSION_POSITION]
						);
						if (STORAGE_IS_ROCKSDB) maxBatchTxnLogKey = frameTxnLogKey;
					}
					noteReceiveLiveness();
					logger.trace?.(connectionId, 'copy tail identity-tie skip', 'id', id, 'version', auditRecord.version);
					decoder.position = start + eventLength;
					continue;
				}
				event = undefined; // reset before each decode attempt
				if (auditRecord.type === 'lockBarrier') {
					// Captured now, reported from this frame's onCommit: a barrier is proof only once committed.
					let barrier;
					try {
						barrier = decodeLockControlPayload('lockBarrier', auditRecord.getValue(tableDecoder));
					} catch {
						barrier = undefined;
					}
					if (barrier?.type === 'lockBarrier')
						(frameBarriers ??= []).push({ originId: localSourceNodeId, nonce: barrier.nonce });
				}
				let repairTargets: any[] | null = null;
				if (copyStored) {
					repairTargets = copyStored.repairTargets;
				} else if (
					auditRecord.extendedType & HAS_BLOBS &&
					(repairWindowMissRunByNode.get(localSourceNodeId) ?? 0) < 8 &&
					leadingDupCursorByNode.has(localSourceNodeId as any)
				) {
					let storedEntry: any = null;
					let entryReadResolved = false;
					try {
						storedEntry = tableDecoder?.getEntry?.(id);
						if (storedEntry && typeof storedEntry.then === 'function') storedEntry = await storedEntry;
						entryReadResolved = true;
					} catch {
						repairDeclines['entry-read-error'] = (repairDeclines['entry-read-error'] ?? 0) + 1;
					}
					if (storedEntry != null) {
						repairWindowMissRunByNode.delete(localSourceNodeId);
						repairTargets = await collectBlobRepairTargets(
							tableDecoder,
							id,
							auditRecord.version,
							localSourceNodeId,
							blobFileMissingOrIncompleteAsync,
							repairDeclines,
							storedEntry
						);
					} else if (entryReadResolved) {
						repairWindowMissRunByNode.set(
							localSourceNodeId,
							(repairWindowMissRunByNode.get(localSourceNodeId) ?? 0) + 1
						);
						repairDeclines['no-stored-entry'] = (repairDeclines['no-stored-entry'] ?? 0) + 1;
					}
					if (connectionSuperseded()) return;
				}
				if (messageIsCopyFrame && copyCertification && incompleteCopyTie && !copyCertificateRevoked) {
					copyCertificateRevoked = true;
					await revokeShardingCertificate(databaseName);
				}
				// Async repair inspection may have outlived this socket; do not mint files after its close sweep.
				if (connectionSuperseded()) return;
				let repairIndex = 0;
				try {
					maybeInjectDecodeFailureForTest(id);
					decodeBlobsWithWrites(
						() => {
							event = {
								table: tableDecoder.name,
								id: auditRecord.recordId,
								type: auditRecord.type,
								nodeId: localSourceNodeId,
								viaNodeId: receivingDataFromNodeIds[0],
								residencyList,
								residencySlot,
								timestamp: STORAGE_IS_ROCKSDB ? frameTxnLogKey : auditRecord.version,
								version: auditRecord.version,
								value: auditRecord.getValue(tableDecoder),
								user: auditRecord.user,
								// a frame can hold several origins' transactions (replication/DESIGN.md); copy-apply rows write
								// no log entry, so they never split one
								beginTxn: beginTxn || (STORAGE_IS_ROCKSDB && !isCopyApply && localSourceNodeId !== txnNodeId),
								txnStream,
								expiresAt: auditRecord.expiresAt,
							};
						},
						auditStore?.rootStore,
						(blob) => {
							const repairTarget = repairTargets?.[repairIndex++];
							let localBlob;
							try {
								localBlob = receiveBlobs(
									blob,
									id,
									copyFrameIndex,
									repairTarget,
									tableDecoder.name,
									localSourceNodeId,
									messageIsCopyFrame ? undefined : frameTxnLogKey
								);
							} catch (blobSetupFault) {
								// A sync throw here is a local blob-store fault, not an undecodable value; tag it so
								// the catch below holds instead of skip-and-advancing (harper-pro#715).
								throw new BlobSetupError(blobSetupFault);
							}
							// An in-place-repaired blob is a file a committed record already references (possibly a
							// coalesced reuse from an earlier record in this message) — never let the decode-failure
							// cleanup below unlink it.
							if (lastBorrowHold) {
								(frameBorrowHolds ??= []).push(lastBorrowHold);
								lastBorrowHold = undefined;
							} else if (!inPlaceRepairedBlobs.has(localBlob)) (receivedBlobs ??= []).push(localBlob);
							if (messageIsCopyFrame) (recordLocalBlobs ??= []).push(localBlob);
							return localBlob;
						}
					);
				} catch (error) {
					// tableDecoder is guaranteed set here (the unknown-tableId case returns above), so the derefs
					// below are safe without optional chaining. Every failure is counted; classifyReplicationDecodeError
					// picks the disposition (skip labels per harper-pro#537, hold for blob-setup faults per #715).
					// The old bare catch skipped silently — no metric, no class.
					const decodeErrorVerdict = classifyReplicationDecodeError(error);
					if (decodeErrorVerdict === 'hold-blob-setup') {
						// Local blob-store fault from receiveBlobs's synchronous setup, not an undecodable record —
						// skipping would seal a still-deliverable record under the resume cursor (harper-pro#715).
						// Blobs already accepted for this record are deliberately NOT unlinked: the reconnect
						// re-stream re-saves the same fileIds (the transient-gap rule in receiveBlobs's .catch).
						recordAction(true, DECODE_HOLD_METRIC, databaseName + '.' + tableDecoder.name);
						logger.warn?.(
							connectionId,
							`Blob setup failed while decoding record ${id} in ${tableDecoder.name}; holding and reconnecting to retry`,
							(error as BlobSetupError).cause
						);
						wsClosed = true;
						close(1011, 'blob setup failed while decoding; reconnecting to retry');
						return;
					}
					if (decodeErrorVerdict === 'skip-missing-structure') {
						// Missing shared structure (harper#1163): genuinely absent on this node, re-copy re-ships the
						// same undecodable bytes. Surface it through the same metric core's local-read path fires so
						// the drop is alertable rather than laundered as emptiness. Kept concise: this is the #537
						// flood path (an interrupted copy can replay thousands of these), so we do NOT stringify the
						// decoder's full struct dictionaries per record — the metric carries the volume and `error`
						// already names the specific missing structure.
						recordAction(true, DECODE_MISSING_STRUCTURE_METRIC, databaseName + '.' + tableDecoder.name);
						logger.warn?.(
							connectionId,
							`Skipping replication record referencing a shared structure missing on this node (permanent; see harper#1163), table: ${tableDecoder.name}, record id: ${id}`,
							error
						);
					} else {
						// Any other decode failure: skip + advance, and COUNT it (decode-drop) — the class we don't
						// recognize is the one an operator most needs a number for (harper-pro#537 review). What lands
						// here is a truncated/mis-framed or structure-forked record VALUE buffer: a blob reference
						// decodes to a lazy handle (no read on this path), so an in-flight blob produces no decode error
						// at all — its transient (503 → hold) vs permanent split is the async receiveBlobs/#403 path,
						// not this catch. Decoder dictionaries passed as objects (not eager JSON.stringify) so the
						// format cost is paid only when the log emits.
						recordAction(true, DECODE_DROP_METRIC, databaseName + '.' + tableDecoder.name);
						logger.error?.(
							connectionId,
							'Error decoding replication message, record id: ' + id,
							'typed structures for current decoder',
							tableDecoder.decoder.typedStructs,
							'structures for current decoder',
							tableDecoder.decoder.structures,
							'encoded message',
							auditRecord.encoded.subarray(0, 1000),
							auditRecord,
							error
						);
					}
				}
				if (event && tableDecoder.table?.residency && isResidencyRecord(auditRecord.type)) {
					const Table = tableDecoder.table;
					try {
						if (residencyList && !Array.isArray(residencyList)) {
							const slot = resolveSlotReference(Table, id, residencyList, referenceSnapshots.get(residencyList));
							if (Table.residency.byAttribute) residencySlot = slot;
						} else if (Table.residency.byAttribute) {
							if (auditRecord.type !== 'put')
								throw new Error('An attribute sharding update requires a slot-capable sender or a complete record');
							residencySlot = Table.getResidencySlot(id, event.value);
						}
						if (
							Table.residency.byAttribute &&
							residencyList &&
							!Array.isArray(residencyList) &&
							auditRecord.type === 'put' &&
							Table.getResidencySlot(id, event.value) !== residencySlot
						)
							throw new Error(`Peer sent an incorrect attribute-derived slot for ${databaseName}.${Table.tableName}`);
						Table.getRecordResidency({ key: id, residencySlot });
						event.residencyList = undefined;
						event.residencySlot = residencySlot;
					} catch (error) {
						if (receivedBlobs) setTimeout(() => receivedBlobs.forEach(deleteBlob), 60000).unref();
						if (connectionSuperseded()) return;
						if (error.statusCode !== 503) recordResidencyMapAgreement(databaseName, remoteNodeName, error);
						wsClosed = true;
						close(1011, 'sharding agreement failed');
						throw error;
					}
				}
				if (
					!event &&
					!(await recordReplicationHole(
						localSourceNodeId,
						tableDecoder.name,
						'undecodable record',
						Math.max(frameTxnLogKey, auditRecord.version || 0)
					))
				)
					return;
				if (!event && receivedBlobs) {
					// decode failed mid-message; the blobs that were already accepted will never be referenced. Give in-flight reads
					// a window to complete, then unlink the files. (mirrors the pattern at the relocate path above.)
					setTimeout(() => receivedBlobs.forEach(deleteBlob), 60000).unref();
				}
				// During a bulk copy, do NOT advance the received-version watermark per copied record:
				// records arrive in primary-key order carrying their original (possibly newest) versions, so a
				// single record at the leader's latest timestamp would otherwise let checkSyncStatus mark the
				// clone Available with rows still uncopied. The watermark is advanced to copyStartTime by the
				// single end_txn after the whole copy (the REMOTE_SEQUENCE_UPDATE branch above).
				// this node's own writes returned after a restart carry its clock, not the sender's position
				if (!inCopyMode && !recordedFrameTxnLogKey && !fromThisNode) {
					recordedFrameTxnLogKey = true;
					replicationSharedStatus[RECEIVED_VERSION_POSITION] = Math.max(
						// the sender's log position, the same domain lastSequenceIdReceived reports
						frameTxnLogKey,
						replicationSharedStatus[RECEIVED_VERSION_POSITION]
					);
					// Only on RocksDB does the receiver key this origin's log by the origin's own clock, making
					// the frame's log key a valid resume cursor. On LMDB the cursor must stay on the sender's
					// audit sequence id (lastSequenceIdReceived); the receiver's own audit keys are unrelated.
					if (STORAGE_IS_ROCKSDB) maxBatchTxnLogKey = frameTxnLogKey;
				}
				noteReceiveLiveness();

				if (event) {
					// Leading-duplicate fast-skip: on a resumed stream the first records re-streamed from the
					// resume cursor are records this follower already applied. If this is a provably-already-
					// applied identity-tie duplicate (and not part of a bulk copy), suppress the dispatch so it
					// never incurs core's per-record CRDT resequencing walk. This only ever drops a record the
					// apply loop would itself have discarded as a tie — see isSkippableLeadingDuplicate.
					if (
						!inCopyMode &&
						(await isSkippableLeadingDuplicate(
							tableDecoder,
							event.id,
							auditRecord.version,
							frameTxnLogKey,
							event.nodeId,
							!!(auditRecord.extendedType & HAS_BLOBS)
						))
					) {
						leadingDuplicateSkipCount++;
						logger.trace?.(
							connectionId,
							LEADING_DUP_SKIP_LOG,
							'id',
							event.id,
							'version',
							auditRecord.version,
							'nodeId',
							event.nodeId,
							'table',
							event.table
						);
						// A skipped record still carries any blob chunks (delivered as their own BLOB_CHUNK
						// messages and written independently) and does not affect txn framing: we simply do not
						// enqueue it for the apply loop. Leave `beginTxn` as-is so the first record we *do*
						// dispatch still correctly opens the transaction. Advance the decoder past this record.
						decoder.position = start + eventLength;
						continue;
					}
					beginTxn = false;
					if (!isCopyApply) txnNodeId = localSourceNodeId;
					// TODO: Once it is committed, also record the localtime in the table with symbol metadata, so we can resume from that point
					logger.debug?.(
						connectionId,
						'received replication message',
						auditRecord.type,
						'id',
						event.id,
						'version',
						new Date(auditRecord.version),
						'logKey',
						new Date(frameTxnLogKey),
						'nodeId',
						event.nodeId
					);
					// Mark base-copy frames so core applies them as snapshots: record + indices only, no
					// audit/transaction-log entry and no out-of-order resequencing/dedup (harper-pro#480).
					// Only writes before the replay boundary are audit-less snapshots. Strict `<` keeps the
					// boundary transaction audited.
					event.isCopyApply = isCopyApply;
					if (messageIsCopyFrame && auditRecord.extendedType & HAS_BLOBS && event.table) {
						let rows = queuedCopyRows.get(event.table);
						if (!rows) queuedCopyRows.set(event.table, (rows = new Map()));
						const queued = {
							version: auditRecord.version,
							nodeId: localSourceNodeId,
							blob: recordLocalBlobs?.length === 1 ? recordLocalBlobs[0] : undefined,
						};
						const rowKey = writeKeyId(id);
						rows.set(rowKey, queued);
						(frameQueuedCopyRows ??= []).push(event.table, rowKey, queued);
					}
					// every copy frame, and a relayed entry of one (COPIED_RECORD), carries a copied body: never certified
					event.copyFrame = messageIsCopyFrame || Boolean(auditRecord.extendedType & COPIED_RECORD);
					// Record which tables actually received an audit-less snapshot row so only those get a
					// reload marker at copy finalization (harper-pro#495). isCopyApply is exactly "invisible to
					// live subscribers" — a copy frame at or after copyStartTime carries a real audit entry
					// and already delivers per-row events, so it needs no marker and is intentionally excluded.
					if (event.isCopyApply && event.table) copiedTablesThisPass.add(event.table);
					if (event.isCopyApply && copyFrameSupportsCheckpoints && typeof event.nodeId === 'number') {
						const version = auditRecord.version;
						if (!(copiedVersionByOrigin.get(event.nodeId)! >= version))
							copiedVersionByOrigin.set(event.nodeId, version);
						const committed =
							passOwnReservationWritten &&
							committedCopyBounds.get(event.nodeId)! >= version &&
							committedFence >= passFence;
						if (!committed && !(passReservedBounds.get(event.nodeId)! >= version)) {
							const reserved = copyBoundReservation(version, copyModeStartTime);
							passReservedBounds.set(event.nodeId, reserved);
							if (!(maxCopiedVersionByOrigin.get(event.nodeId)! >= reserved)) {
								maxCopiedVersionByOrigin.set(event.nodeId, reserved);
								clearCopyBoundedCertification(event.nodeId, reserved);
							}
						}
						// the row is applied only behind a committed bound, so admission never sees it uncovered
						if (!committed && (!(await persistCopyBounds()) || wsClosed || connectionSuperseded())) {
							if (!connectionSuperseded()) {
								wsClosed = true;
								ws.close(1011, 'Copy bound persistence failed before applying snapshot row');
							} else {
								wsClosed = true;
							}
							return;
						}
					}
					if (messageIsCopyFrame && event.table) lastCopyFrameKey = { table: event.table, id: event.id };
					maybeFailApplyForTest(event);
					if (!frameOpen && copyPassHold) {
						// a row of an ended pass could commit after its lock is gone, while a snapshot lists the pass as dead
						if (!copyPassHold.ended) {
							copyPassHold.inFlight++;
							// the apply loop settles a frame it took up; one the queue refused or dropped first never commits
							frameSettle = event.onAbandoned = event.onDropped = copyPassFrameSettler(copyPassHold);
						} else if (messageIsCopyFrame) return;
					}
					if (tableSubscriptionToReplicator.send(event) === false && !frameOpen) frameSettle?.();
					frameOpen = true;
					// Per-record backpressure: a single large WS message can synchronously decode
					// thousands of records, each holding a decoded value object and a closure over
					// the source buffer. Without yielding here the consumer can never drain the
					// queue mid-message and the worker heap balloons until it OOMs.
					const queueLength = tableSubscriptionToReplicator.queue?.length ?? 0;
					if (queueLength > RECEIVE_EVENT_HIGH_WATER_MARK) {
						addPauseReason();
						try {
							await tableSubscriptionToReplicator.waitForDrain();
						} finally {
							removePauseReason();
						}
						lastYieldTime = performance.now();
					} else if (performance.now() - lastYieldTime >= RECEIVE_YIELD_INTERVAL) {
						// The high-water-mark pause only fires under heap pressure. When the consumer keeps
						// up, yield on a time budget anyway so a large message doesn't decode in one
						// synchronous turn and stall ping responses (see RECEIVE_YIELD_INTERVAL).
						await new Promise(setImmediate);
						lastYieldTime = performance.now();
					}
					if (wsClosed) return;
				}
				decoder.position = start + eventLength;
			} while (decoder.position < body.byteLength);
			outstandingCommits++;
			if (databaseName !== 'system') {
				recordAction(
					body.byteLength,
					'bytes-received',
					`${remoteNodeName}.${databaseName}.${event?.table || 'unknown_table'}`,
					'replication',
					'ingest'
				);
			}
			if (outstandingCommits > MAX_OUTSTANDING_COMMITS && !commitBacklogPaused) {
				commitBacklogPaused = true;
				addPauseReason();
				logger.debug?.(
					`Commit backlog causing replication back-pressure, requesting that ${remoteNodeName} pause replication`
				);
			}
			// Is this a bulk-copy frame? Only frames received before COPY_COMPLETE are part of the
			// primary-key copy; later audit-replay frames must not be recorded as the resume cursor.
			const isCopyFrame = messageIsCopyFrame; // latched above (consistent across the body despite awaits)
			if (isCopyFrame) {
				copyBytesSinceFlush += body.byteLength; // feed the copy-apply flush cadence (harper-pro#480)
				noteCopyProgress(); // a copy record batch arrived — the copy is advancing (#453)
			}
			// Capture the end_txn in a const so onCommit can clamp its `localTime` before the apply loop reads
			// it: core Table.ts awaits onCommit and only THEN reads `event.localTime` to persist the resume
			// cursor (same object — onCommit being callable proves the event isn't cloned across send()).
			let endTxnBorrowHolds: (() => void)[] | undefined;
			const endTxnEvent: any = {
				type: 'end_txn',
				localTime:
					isCopyFrame || maxBatchTxnLogKey == null
						? lastSequenceIdReceived
						: Math.max(lastSequenceIdReceived ?? 0, maxBatchTxnLogKey), // resume cursor from the batch even without a sequence-update
				remoteNodeIds: projectionCopy ? [] : receivingDataFromNodeIds,
				txnStream,
				// core skips this frame's onCommit when the transaction fails, so release what onCommit would have;
				// a failed sequence-row write comes after onCommit already did
				onFailure(error: unknown, position: number, afterCommit?: boolean) {
					if (frameQueuedCopyRows) releaseQueuedCopyRows(frameQueuedCopyRows);
					releaseBorrowHolds(endTxnBorrowHolds);
					if (!afterCommit) {
						outstandingCommits--;
						if (commitBacklogPaused) {
							commitBacklogPaused = false;
							removePauseReason();
						}
					}
					return onFrameFailure(error, position);
				},
				async onCommit() {
					// Test-only: hold this copy commit (and so the commit-backlog pause) open — see the hook.
					const testCommitDelay = isCopyFrame && maybeDelayCopyCommitForTest(databaseName);
					if (testCommitDelay) await testCommitDelay;
					if (frameQueuedCopyRows) releaseQueuedCopyRows(frameQueuedCopyRows);
					releaseBorrowHolds(endTxnBorrowHolds);
					if (event) {
						const latency = Date.now() - event.timestamp;
						if (databaseName !== 'system') {
							recordAction(
								latency,
								REPLICATION_LATENCY_METRIC,
								remoteNodeName + '.' + databaseName + '.' + event.table,
								event.type,
								'ingest'
							);
						}
					}
					outstandingCommits--;
					// Consumer-progress tick for pauseStallWatchdog: the apply loop committed a queued batch,
					// which advances even while the receive socket is paused for back-pressure (harper-pro#466).
					consumerProgress++;
					if (copyCompleteReceived) noteCopyFinalizeProgress(true);
					if (commitBacklogPaused) {
						commitBacklogPaused = false;
						removePauseReason();
						logger.debug?.(`Replication resuming ${remoteNodeName}`);
					}
					// Record the highest committed sequence (this batch's resume cursor value). Commit ==
					// visibility; this is monotonic across batches. The durable watermark below only ever
					// catches up TO this value, never past it.
					committedSequence = Math.max(committedSequence, endTxnEvent.localTime ?? 0);
					if (failedFrameAttempts.size > 0) {
						const peerKey = `${remoteNodeName}/${databaseName}`;
						if (endTxnEvent.localTime >= failedFrameAttempts.get(peerKey)?.position)
							failedFrameAttempts.delete(peerKey);
					}
					// Advance the durable watermark WITHOUT awaiting blobs — for copy AND non-copy frames alike.
					// COPY MODE used to keep a synchronous `await Promise.all(outstandingBlobsToFinish)` here on
					// the assumption only the non-copy catch-up path could deadlock. That was wrong (#426): the
					// receive loop ws.pause()s on apply-queue backpressure, which starves the very BLOB_CHUNK
					// frames the await waits on — a circular wait that hangs base copies too once a copy is
					// blob-heavy enough to push the apply queue past the high-water mark mid-blob. So copy mode
					// now uses the same async watermark: advance immediately only when nothing is in flight and
					// there is no gap (the common blob-less / already-saved case); otherwise the watermark stays
					// put and the in-flight blobs' `.finally` advances it once the last one drains. A failed blob
					// (`hasBlobGap`) holds the watermark until a reconnect re-streams it. Because the watermark
					// only ever includes durable blobs, the persisted cursor never advances past an unfinished or
					// failed blob — preserving the no-data-loss guarantee — while the apply loop never blocks.
					if (outstandingBlobsToFinish.length === 0 && !hasBlobGap) advanceDurableWatermark();
					endTxnEvent.localTime = lastDurableSequenceId;
					if (frameOrigin !== undefined) noteOriginProgress(frameOrigin, frameTxnLogKey);
					if (frameMoreOrigins) for (const originId of frameMoreOrigins) noteOriginProgress(originId, frameTxnLogKey);
					endTxnEvent.originCursors = takeDurableOriginCursors();
					if (!projectionCopy) {
						dropHoledFloors();
						pendingOriginFloors.takeForCommit(endTxnEvent, cursorBlockedByBlob());
					}
					// When this end_txn advances the durable seq to copyStartTime, the copyApply snapshot rows
					// (frameTxnLogKey < copyStartTime, WAL-off, no transaction-log entry) must be flushed to SST BEFORE
					// core persists [seq] = copyStartTime. Otherwise a small copy that finished before the cadence
					// flush persists the cursor with rows still in the memtable and no copyCursor, and a crash loses
					// them (resume-from-seq skips pre-copyStartTime rows). core awaits this onCommit, then calls
					// updateRecordedSequenceId, so awaiting the flush here orders flush-before-seq. (harper-pro#480)
					if (!projectionCopy && inCopyMode && copyModeStartTime > 0 && lastDurableSequenceId >= copyModeStartTime) {
						if (copyApplyActive()) await flushCopyRowsDurable();
						if (
							currentCopyPass &&
							currentCopyPass.passId === copyFramePass &&
							lastDurableSequenceId >= currentCopyPass.startTime
						) {
							currentCopyPass.seqDurableAtCopyStart = true;
							tryRestoreCopyPass(currentCopyPass, endTxnEvent);
						}
					}
					if (isCopyFrame) {
						// Stage this copied key as the copy resume cursor. It is only PERSISTED once its blob (and
						// every earlier blob) is durable — by flushDurableCopyCursor() just below when eligible, or
						// otherwise from the blob save `.finally`. Same key-based durability guarantee as before; it
						// just no longer comes from blocking onCommit. Pass/anchor values were captured at decode
						// time; a stale-pass staging is dropped inside the watermark.
						if ((event?.table || lastCopyFrameKey) && copyFromNodeId !== undefined) {
							copyWatermark.stageCursor(copyFrameIndex, copyFramePass, {
								copyStartTime: copyFrameStartTime,
								currentTable: event?.table ?? lastCopyFrameKey!.table,
								afterKey: event?.id ?? lastCopyFrameKey!.id,
								copyOrder: copyFrameOrder, // validated by the leader before it trusts the resume skip (#421)
								...(copyFrameWidened ? { widened: true } : undefined),
								fullCoverage: copyFrameFullCoverage,
								...(copiedVersionByOrigin.size > 0
									? { maxCopiedVersionByOrigin: Object.fromEntries(copiedVersionByOrigin) }
									: undefined),
							});
						} else if (event && !event.table && copyFromNodeId !== undefined) {
							logger.warn?.(connectionId, 'copy cursor not advanced: event has no table name', databaseName);
						}
					}
					// Persist any staged copy cursor + (when durable) finish the copy. Called on EVERY commit —
					// copy frame or not — because the copy can complete on a trailing NON-copy frame: the sender
					// streams catch-up audit-replay frames right after COPY_COMPLETE, and the commit that finally
					// drains outstandingCommits to 0 may be one of those (isCopyFrame === false). If only copy
					// frames re-checked, that trailing frame would leave the clone stuck in copy mode forever
					// (cursor never cleared, per-record received-version updates suppressed → never Available).
					// This restores the original unconditional maybeFinishCopy() call; the blob-durability gate
					// now lives inside flushDurableCopyCursor()/maybeFinishCopy().
					flushDurableCopyCursor();
					queueCommitConfirmation(sequenceIdReceived);
					logger.debug?.(
						'last sequence committed',
						lastSequenceIdCommitted ? new Date(lastSequenceIdCommitted) : 'none',
						databaseName
					);
					if (frameBarriers && isValidFrameTxnLogKey(frameTxnLogKey)) {
						for (const { originId, nonce } of frameBarriers) {
							const origin = getNodeNameForId(auditStore, originId, true);
							if (origin) recordLockBarrierApplied(databaseName, origin, frameTxnLogKey, nonce);
						}
					}
				},
			};
			pendingRouteState.attachTo(endTxnEvent);
			if (frameSettle) endTxnEvent.onSettled = frameSettle;
			endTxnBorrowHolds = frameBorrowHolds;
			frameBorrowHolds = undefined;
			// a held stream runs neither onCommit nor onFailure. A queue closed with this event still buffered releases
			// nothing, so the holds' shared count stays raised: core may be committing an earlier transaction of this frame.
			if (frameQueuedCopyRows || endTxnBorrowHolds) {
				const release = () => {
					if (frameQueuedCopyRows) releaseQueuedCopyRows(frameQueuedCopyRows);
					releaseBorrowHolds(endTxnBorrowHolds);
				};
				const settle = frameSettle;
				endTxnEvent.onSettled = settle ? () => (settle(), release()) : release;
			}
			sendFrameEndTxn(
				tableSubscriptionToReplicator,
				endTxnEvent,
				endTxnBorrowHolds,
				frameQueuedCopyRows,
				releaseQueuedCopyRows
			);
			frameSettle = undefined;
			frameOpen = false;
			if (drainEndTxnDeferred) {
				drainEndTxnDeferred = false;
				const drainEvent = seqUpdateEndTxn(
					Math.max(lastSequenceIdReceived ?? 0, lastDurableSequenceId),
					undefined,
					true
				);
				const removalNodeId = pendingCopyCursorRemovalNodeId;
				if (removalNodeId !== undefined) {
					pendingCopyCursorRemovalNodeId = undefined;
					attachCopyCursorRemoval(drainEvent, removalNodeId);
				}
				if (tableSubscriptionToReplicator.send(drainEvent) === false) afterRefusedSend(removalNodeId);
			}
			if (routeStateDeferred) {
				routeStateDeferred = false;
				const routeEvent = seqUpdateEndTxn(clampedPosition());
				const removalNodeId = pendingCopyCursorRemovalNodeId;
				if (removalNodeId !== undefined) {
					pendingCopyCursorRemovalNodeId = undefined;
					attachCopyCursorRemoval(routeEvent, removalNodeId);
				}
				if (tableSubscriptionToReplicator.send(routeEvent) === false) afterRefusedSend(removalNodeId);
			}
			if (postSeqWriteCheckDeferred) {
				enqueuePostSeqWriteBarrier();
			}
		} catch (error) {
			closeOnInboundMessageError(error, {
				connectionId,
				logger,
				markInboundClosed: () => (wsClosed = true),
				close,
				reportFailure: reportCloneCopyFailure,
			});
		} finally {
			releaseBorrowHolds(frameBorrowHolds);
			if (frameOpen) {
				frameOpen = false;
				tableSubscriptionToReplicator.send({ type: 'abort_txn', txnStream, onSettled: frameSettle });
			}
			frameSettle = undefined;
			if (postSeqWriteCheckDeferred) {
				enqueuePostSeqWriteBarrier();
			}
		}
	}
	ws.on('ping', resetPingTimer);
	// The accepting side runs no keepalive of its own, so the dialer's ping is its re-send bound.
	if (CLUSTER_RECORD_LOCKS_ENABLED && !shouldRunKeepalive(options))
		ws.on('ping', () => {
			try {
				sendRecordLockHomesDigestFrame();
			} catch (error) {
				logger.debug?.(connectionId, 'could not re-send the record lock home map digest', error);
			}
		});
	ws.on('pong', resetPingTimer);
	ws.on('pong', () => {
		if (options.connection) {
			// every pong we can use to update our connection information (and latency)
			const latency = performance.now() - lastPingTime;
			options.connection.latency = latency;
			if (getSharedStatus()) {
				replicationSharedStatus[LATENCY_POSITION] = latency;
				// A pong confirms the link is alive in both directions; record it as the authoritative state —
				// but only from the connection that owns the (db, peer) subscription truth (an inbound or
				// cache-miss retrieval connection shares the buffer key and must not stamp CONNECTED for it).
				if (options.connection?.nodeSubscriptions !== undefined) {
					replicationSharedStatus[CONNECTION_STATE_POSITION] = CONNECTION_STATE_CONNECTED;
					replicationSharedStatus[LAST_LIVENESS_TIME_POSITION] = Date.now();
				}
			}
			// update the manager with latest connection information
			if (options.isSubscriptionConnection) {
				// A superseded socket may still receive an in-flight pong; let it refresh latency as it always
				// has, but not speak for its replacement's protocol metadata.
				const metadata = wsClosed || options.connection?.socket !== ws ? undefined : pendingConnectionMetadata();
				connectedToNode({
					name: remoteNodeName,
					database: databaseName,
					url: options.url,
					latency,
					subscriptionUrl: options.connection?.subscriptionUrl,
					assignment: options.connection?.assignment,
					...metadata,
				});
				commitConnectionMetadata(metadata);
			}
		}
		lastPingTime = null;
	});
	/**
	 * Builds the changed-since-last-post half of a `connected-to-node` message. Pure, because the caller
	 * commits the watermark only once the post is actually issued.
	 */
	function pendingConnectionMetadata(): Record<string, unknown> | undefined {
		const metadata: Record<string, unknown> = {};
		let changed = false;
		if (peerCapabilitiesLearned && !samePeerCapabilities(lastPostedPeerCapabilities, peerCapabilities)) {
			metadata.peerCapabilities = peerCapabilities;
			changed = true;
		}
		if (unknownCommands.count !== lastPostedUnknownCommandCount) {
			metadata.unknownCommandFrames = unknownCommands.count;
			changed = true;
		}
		if (!changed) return undefined;
		metadata.threadId = threadId;
		metadata.sessionOrdinal = sessionOrdinal;
		return metadata;
	}
	function commitConnectionMetadata(metadata: Record<string, unknown> | undefined) {
		if (!metadata) return;
		// From what was posted, not from live state: anything that changed between building and posting
		// must stay unposted, or it is suppressed until it changes again.
		if (metadata.peerCapabilities !== undefined)
			lastPostedPeerCapabilities = metadata.peerCapabilities as ResolvedPeerCapabilities;
		if (metadata.unknownCommandFrames !== undefined)
			lastPostedUnknownCommandCount = metadata.unknownCommandFrames as number;
	}
	function postConnectionMetadata() {
		// Only a subscription connection owns the main thread's (database, peer) entry, and a socket that
		// has already been replaced must not speak for its replacement.
		if (!options.isSubscriptionConnection || wsClosed || options.connection?.socket !== ws) return;
		const metadata = pendingConnectionMetadata();
		if (!metadata) return;
		connectedToNode({
			name: remoteNodeName,
			database: databaseName,
			url: options.url,
			// connectedToNode assigns latency unconditionally, so omitting it here would blank the
			// cluster_status latency for this link until the next pong.
			latency: options.connection.latency,
			subscriptionUrl: options.connection.subscriptionUrl,
			assignment: options.connection.assignment,
			...metadata,
		});
		commitConnectionMetadata(metadata);
	}
	// Complete teardown of THIS replicateOverWS instance: every interval, watchdog, subscription,
	// pending request, and in-flight blob it owns. Runs on the socket's real 'close' and on explicit
	// supersession (forceReconnect retiring the previous session, or a stale watchdog fire detecting
	// its socket was replaced) — a superseded instance whose close never fires would otherwise keep
	// its keepalive refreshing shared liveness and leak an instance per recovery cycle. Idempotent so
	// supersession followed by a late real close runs it once.
	let instanceRetired = false;
	function retireInstance(code?, reasonBuffer?) {
		if (instanceRetired) return;
		instanceRetired = true;
		wsClosed = true;
		endCopyPassHold(copyPassHold);
		retiredQueueSessionChecks.delete(closeIfBoundTo);
		stopShardingConfigurationWatch();
		unregisterHomesDigestAnnouncer?.();
		if (residencySender && code === 1011 && reasonBuffer?.toString() === OWNED_SLOTS_COPY_REFUSAL) {
			try {
				if (residencySender.refused())
					logger.warn?.(
						`${remoteNodeName} refuses replication of database ${databaseName} from this node; writes through this node for its sharding slots return 503 until it accepts a subscription`
					);
			} catch (error) {
				logger.debug?.(connectionId, 'could not record the refusal', error);
			}
		}
		residencySender?.close();
		// Identity-guarded: a late-retiring superseded instance must not clear its replacement's mirror.
		if (options.connection?.peerCapabilities === peerCapabilities) {
			options.connection.peerCapabilities = undefined;
			// the peer's floor capability describes this socket; the replacement writes its own
			if (replicationSharedStatus && ownsPeerCertifiesFloorsSlot()) {
				replicationSharedStatus[PEER_CERTIFIES_FLOORS_POSITION] = 0;
				publishShardingCertificate(replicationSharedStatus, undefined, undefined);
			}
		}
		pendingSubscriptionSetupRequestId = undefined;
		clearInterval(sendPingInterval);
		receiveWatchdog?.stop();
		subscriptionSetupWatchdog?.stop();
		pauseStallWatchdog?.stop();
		copyProgressWatchdog?.stop();
		blobGapReconnectTimer?.stop();
		copyFinalizeWatchdog?.stop();
		// A pending copy-cursor flush retry must die with the connection: persistCopyCursor guards on
		// wsClosed, and leaving the timer would only wake a closure whose persists are all no-ops now.
		clearTimeout(copyFlushRetryTimer);
		copyFlushRetryTimer = undefined;
		clearTimeout(copyCursorRemovalRetryTimer);
		copyCursorRemovalRetryTimer = undefined;
		clearInterval(blobsTimer);
		clearInterval(backPressureInterval);
		// The blobsTimer that would otherwise reap stalled receives is now cleared, and the connection is
		// gone, so abort any in-flight blob receives immediately instead of waiting up to blobTimeout for
		// core's source-idle watchdog. This clamps the resume cursor (transient failure) so the reconnect
		// re-requests them promptly — a worker restart on the sender (deploy_component lifecycle) closes the
		// WS mid-blob, and holding the stream for the full timeout is what leaves the blob diverged.
		// Tombstones only matter while the sender that queued those chunks is still attached; a reconnect
		// re-streams from the resume cursor, so carrying them across would drop chunks we do want.
		skippedBlobIds.clear();
		if (blobsInFlight.size > 0) {
			const aborted = abortInFlightBlobsOnClose(blobsInFlight, remoteNodeName, (_blobId, stream) =>
				unregisterBlobReceiveInFlight(stream.fileId, auditStore?.rootStore)
			);
			logger.debug?.(connectionId, `aborted ${aborted} in-flight blob receive(s) on close for re-request`);
		}
		if (auditSubscription) auditSubscription.emit('close');
		// Wake queued blob senders and writer waits so they observe wsClosed instead of parking forever
		while (blobSentCallbacks.length > 0) blobSentCallbacks.shift()?.();
		for (const callbacks of blobFileSentCallbacks.values()) {
			while (callbacks.length > 0) callbacks.shift()?.();
		}
		blobFileSentCallbacks.clear();
		// a drain-only entry has no caller left to reject
		for (const [_id, { reject }] of awaitingResponse) {
			reject?.(new Error(`Connection closed ${reasonBuffer?.toString()} ${code}`));
		}
		// An answer still awaiting its stored-row check finds its entry gone and drains instead of writing.
		awaitingResponse.clear();
		if (Object.keys(repairDeclines).length > 0)
			logger.warn?.(connectionId, 'blob repair declines for this connection', repairDeclines);
		logger.debug?.(connectionId, 'closed', code, reasonBuffer?.toString());
	}
	ws.on('close', retireInstance);
	retiredQueueSessionChecks.add(closeIfBoundTo);

	function close(code?, reason?, intentional?: boolean) {
		try {
			// Only the deliberate "we are done with this connection" call sites pass intentional=true
			// (currently just the empty-subscription delayed close below). Everything else — auth
			// failures after open, peer-initiated DISCONNECT, schema/sequence errors — is a
			// transient protocol close that should reconnect, so we let the WS close event fall
			// through to NodeReplicationConnection's normal retry path instead of marking the
			// connection as finished or emitting 'finished' (which would remove it from the
			// worker's connections map).
			if (intentional && options.connection) {
				options.connection.intentionallyUnsubscribed = true;
				options.connection.clearAuthRejection?.('unsubscribed');
			}
			logger.debug?.(connectionId, 'closing', remoteNodeName, databaseName, code, reason);
			ws.close(code, truncateCloseReason(reason));
			if (intentional) options.connection?.emit('finished'); // synchronously indicate that the connection is finished, so it is not accidentally reused
		} catch (error) {
			logger.error?.(connectionId, 'Error closing connection', error);
		}
	}
	// The requester stops waiting at its own deadline or when it restarts, and this node's work goes on,
	// so an answer can be ready after its connection is gone. A send then drops it without a trace.
	function canAnswerOperation(request): boolean {
		if (ws.readyState === WebSocket.OPEN) return true;
		logger.warn?.(
			`${request?.operation ?? 'An operation'} requested by ${remoteNodeName ?? authorization?.name} finished after its connection closed; the answer was not delivered`
		);
		return false;
	}
	function answerOperation(request, answer) {
		if (canAnswerOperation(request)) ws.send(encodeOperationResponse(answer));
	}
	function answerOperationResult(request, requestId, result) {
		if (canAnswerOperation(request)) ws.send(withRequestId(result, requestId, encodeOperationResponse));
	}
	// An encode or send failure in a detached promise reaction must not become an unhandled rejection.
	function answerOperationError(request, requestId, error) {
		try {
			answerOperation(request, operationErrorAnswer(requestId, error));
		} catch (sendError) {
			logger.warn?.('Could not answer a failed operation request from', remoteNodeName, sendError);
		}
	}
	function receiveOperationResponse(data) {
		const requestId = takeRequestId(data);
		const pending = awaitingResponse.get(requestId);
		logger.debug?.('Received completed operation request', remoteNodeName, data);
		if (!pending) return;
		// Read before the entry is retired: if the answer throws here, the closing socket still rejects it.
		const refusal = data.error ? operationAnswerError(data) : undefined;
		awaitingResponse.delete(requestId);
		if (refusal) pending.reject(refusal);
		else pending.resolve(data);
	}
	// Track the blobs being sent, so we can wait for them to finish before sending the next blob.
	// The same blobs can't be sent concurrently of the packets will get mixed up. The receiving
	// end should handle aggregated the results of the same blob for separate record requests.
	const blobsBeingSent = createBlobSendClaims();
	// Copy frames use a per-record transfer id so a skipped record cannot suppress an applied record
	// with the same file id. Keep those transfers serialized by file id: a mixed-version receiver only
	// knows the file id and would otherwise merge concurrent streams into one corrupt blob.
	const fileIdsBeingSent = new Set();
	const blobFileSentCallbacks = new Map<any, Array<() => void>>();
	let blobSendErrorsSuppressed = 0;
	let lastBlobSendErrorLog = 0;
	// Throttle state for the blob-send visibility warnings below (park-on-cap, unpark, declined).
	// Each bucket is throttled independently so a burst under one cause can't drown the others.
	const parkWarnThrottle = createThrottleState();
	const unparkWarnThrottle = createThrottleState();
	const declineWarnThrottle = createThrottleState();
	function warnThrottled(state: ThrottleState, message: string, details: Record<string, unknown>) {
		const { emit, suppressedCount } = decideThrottledWarn(state, Date.now());
		if (!emit) return;
		if (suppressedCount > 0) {
			logger.warn?.(`Suppressed ${suppressedCount} additional "${message}" warnings in the last ${WARN_THROTTLE_MS}ms`);
		}
		logger.warn?.(message, details);
	}
	function warnBlobSendDeclined(id, reason: string) {
		warnThrottled(declineWarnThrottle, 'Not sending blob; peer will rely on re-request to converge', {
			fileId: id,
			database: databaseName,
			node: remoteNodeName,
			reason,
		});
	}
	async function sendBlobs(blob: Blob, recordId: any) {
		// found a blob, start sending it
		const id = getFileId(blob);
		const transferId = (blob as Blob & { replicationTransferId?: number }).replicationTransferId;
		const blobSendKey = transferId ?? id;
		if (wsClosed) {
			warnBlobSendDeclined(id, 'connection closed');
			return;
		}
		if (isDrainingBlobSends()) {
			// The worker is draining for shutdown; don't start a new send that we'd only tear down (or
			// hold the drain open for). The peer re-requests this blob on reconnect (harper-pro#527).
			warnBlobSendDeclined(id, 'worker draining for shutdown');
			return;
		}
		const sendClaim = blobsBeingSent.claim(blobSendKey);
		if (sendClaim === undefined) {
			logger.debug?.('Blob already being sent', id);
			return;
		}
		// Retain the file for as long as this send needs it. The blob was resolved from the record
		// being replicated, but the file is not opened until `blob.stream()` below — and between here
		// and there this send can park on the outstanding-sends cap for an unbounded time. A write
		// that supersedes the record in that gap reclaims the file, so the send reads a missing file
		// and reports it to the peer as unrecoverable at source; the peer then advances its resume
		// cursor past a record whose bytes it will never have (harper-pro#403/#388).
		// A null hold means reclamation already claimed the file: the read below will fail, and the
		// error frame it produces is the honest answer for the peer.
		const releaseBlobHold = holdBlobFile(blob);
		if (!releaseBlobHold) logger.debug?.(`Blob ${id} is already being reclaimed; sending it will report it missing`);
		// Announced synchronously, before the owning record's frame (DESIGN.md invariant 19); the
		// `storedCodec` hint only prefilters — the open confirms against the local file header.
		let storedBody: ReturnType<typeof openStoredBlobBody>;
		if (peerAcceptedBlobCodecs.has('deflate') && (blob as Blob & { storedCodec?: string }).storedCodec === 'deflate') {
			storedBody = openStoredBlobBody(blob);
			if (storedBody) {
				try {
					ws.send(
						encode([
							BLOB_CHUNK,
							{ fileId: id, transferId, size: storedBody.size, codec: storedBody.codec },
							Buffer.alloc(0),
						])
					);
				} catch (announceError) {
					// A synchronous throw while building or sending the announcement (an encode failure, or
					// an invalid-argument error out of ws.send) would otherwise propagate before any cleanup
					// runs. openStoredBlobBody already closed its sniff fd, so close() here releases the
					// stored-body hold (not a live descriptor); leaking would also strand the blob hold and
					// the blobsBeingSent claim — the last of which blocks every later send of this blob.
					// Release all three and stop; the peer re-requests this blob on reconnect, the same
					// recovery the wsClosed early-returns below rely on.
					storedBody.close();
					releaseBlobHold?.();
					blobsBeingSent.release(blobSendKey, sendClaim);
					logger.debug?.(
						`Blob ${id} codec announcement send failed; releasing and deferring to reconnect`,
						announceError
					);
					return;
				}
			}
		}
		// Acquire a send slot before opening the blob stream. Enforcing the cap only at the audit
		// writer's backpressure check didn't bound concurrency: there it sat in an else-if behind the
		// drain wait (unreachable while the socket stayed congested) and the GET_RECORD path never
		// checked it at all, so concurrent sends grew by one per drain event (200+ drain listeners
		// on one TLSSocket observed in the field).
		let parkWarned = false;
		let parkStartedAt = 0;
		let parkWarnTimer: NodeJS.Timeout | undefined;
		if (outstandingBlobsBeingSent >= MAX_OUTSTANDING_BLOBS_BEING_SENT) {
			parkStartedAt = Date.now();
			// Only fires if still parked once PARK_WARN_MS elapses; cleared below the moment we unpark
			// or bail out, so a send that acquires a slot quickly never logs anything.
			parkWarnTimer = setTimeout(() => {
				parkWarned = true;
				warnThrottled(parkWarnThrottle, 'Blob send parked on the outstanding-sends cap', {
					fileId: id,
					database: databaseName,
					node: remoteNodeName,
					outstandingBlobsBeingSent,
					waitedMs: Date.now() - parkStartedAt,
				});
			}, PARK_WARN_MS);
			parkWarnTimer.unref?.();
		}
		while (outstandingBlobsBeingSent >= MAX_OUTSTANDING_BLOBS_BEING_SENT) {
			await new Promise((resolve) => blobSentCallbacks.push(resolve));
			if (wsClosed) {
				clearTimeout(parkWarnTimer);
				blobsBeingSent.release(blobSendKey, sendClaim);
				storedBody?.close();
				releaseBlobHold?.();
				return;
			}
			if (isDrainingBlobSends()) {
				// A shutdown drain can start while this send was queued behind the concurrency cap;
				// don't let a freshly-dequeued send start after that point (same reasoning as the
				// pre-queue check above).
				clearTimeout(parkWarnTimer);
				warnBlobSendDeclined(id, 'worker draining for shutdown (while parked on the outstanding-sends cap)');
				blobsBeingSent.release(blobSendKey, sendClaim);
				storedBody?.close();
				releaseBlobHold?.();
				return;
			}
		}
		clearTimeout(parkWarnTimer);
		if (parkWarned) {
			warnThrottled(unparkWarnThrottle, 'Blob send unparked after waiting on the outstanding-sends cap', {
				fileId: id,
				database: databaseName,
				node: remoteNodeName,
				waitedMs: Date.now() - parkStartedAt,
			});
		}
		while (fileIdsBeingSent.has(id)) {
			await new Promise<void>((resolve) => {
				const callbacks = blobFileSentCallbacks.get(id);
				if (callbacks) callbacks.push(resolve);
				else blobFileSentCallbacks.set(id, [resolve]);
			});
			if (wsClosed || isDrainingBlobSends()) {
				if (!wsClosed) warnBlobSendDeclined(id, 'worker draining for shutdown (while waiting for the same file id)');
				blobsBeingSent.release(blobSendKey, sendClaim);
				storedBody?.close();
				releaseBlobHold?.();
				return;
			}
		}
		let fileSendClaimed = false;
		let outstandingSlotClaimed = false;
		let drainToken: ReturnType<typeof registerBlobSend> | undefined;
		try {
			fileIdsBeingSent.add(id);
			fileSendClaimed = true;
			while (outstandingBlobsBeingSent >= MAX_OUTSTANDING_BLOBS_BEING_SENT) {
				await new Promise((resolve) => blobSentCallbacks.push(resolve));
				if (wsClosed) return;
				if (isDrainingBlobSends()) {
					warnBlobSendDeclined(id, 'worker draining for shutdown (after waiting for the same file id)');
					return;
				}
			}
			// Track this send so a worker restart can gracefully drain it (finish it if it's still making
			// progress) before shutting down, rather than tearing it down mid-stream. See blobSendDrain.ts.
			drainToken = registerBlobSend();
			outstandingBlobsBeingSent++;
			outstandingSlotClaimed = true;
			// Per-chunk timeout: races each iterator.next() against a setTimeout reject so a stuck
			// underlying read can't park the send loop forever. The local blob file may be missing or
			// confidently corrupt; the read stream then sits without emitting `data`, `end`, or
			// `error`, the for-await waits indefinitely, no finishing BLOB_CHUNK is ever sent, and the
			// receiver's apply consumer wedges at `lastReceivedStatus:"Receiving"` until its own idle
			// watchdog fires (core/resources/blob.ts) 120s later. With the timeout, the catch below
			// emits the finishing error frame so the receiver advances cleanly.
			// Defaults ON to the replication blob timeout (REPLICATION_BLOBTIMEOUT, 900000 default) so a
			// stalled send can't silently wedge a base copy out of the box (harper-pro#453). The
			// HARPER_BLOB_SEND_CHUNK_TIMEOUT_MS env var overrides it; set it to 0 to disable.
			const rawEnv = process.env.HARPER_BLOB_SEND_CHUNK_TIMEOUT_MS;
			const chunkTimeoutMs = rawEnv != null && rawEnv !== '' ? Math.max(0, Number(rawEnv) || 0) : blobTimeout;
			// Once any chunk is on the wire the receiver holds partial state, so a failed read can only be
			// resolved by the error frame; before that, a 503 read fault (transiently unavailable at this
			// node — typically a PENDING placeholder from a concurrent receive, which heals within seconds)
			// is retried in place rather than forwarded, since a forwarded 503 latches the receiver's blob
			// gap and pins its resume cursor until a reconnect (#683).
			let sentAnyChunk = false;
			let readRetryBackoff: Backoff | undefined;
			while (true) {
				// Opened inside the try: if core surfaces the 503 synchronously from stream() rather than
				// from the first iterator.next(), the retry (and the error frame) must still engage.
				let iterator: AsyncIterator<Uint8Array> | undefined;
				try {
					iterator = storedBody ? storedBody.stream()[Symbol.asyncIterator]() : blob.stream()[Symbol.asyncIterator]();
					let lastBuffer: Buffer;
					while (true) {
						let result: IteratorResult<any>;
						if (chunkTimeoutMs > 0) {
							let timer: NodeJS.Timeout | undefined;
							try {
								result = await Promise.race([
									iterator.next(),
									new Promise<never>((_, reject) => {
										timer = setTimeout(
											() => reject(new Error(`Blob send chunk timeout after ${chunkTimeoutMs}ms (fileId=${id})`)),
											chunkTimeoutMs
										);
										timer.unref();
									}),
								]);
							} finally {
								if (timer) clearTimeout(timer);
							}
						} else {
							result = await iterator.next();
						}
						if (result.done) break;
						const buffer = result.value as Buffer;
						if (lastBuffer) {
							logger.debug?.('Sending blob chunk', id, 'length', lastBuffer.length);
							// do the previous buffer so we know if it is the last one or not
							ws.send(
								encode([
									BLOB_CHUNK,
									storedBody
										? { fileId: id, transferId, size: storedBody.size, codec: storedBody.codec }
										: { fileId: id, transferId, size: blob.size },
									lastBuffer,
								])
							);
							sentAnyChunk = true;
						}
						lastBuffer = buffer;
						// Optional-chain the guard: the connection can close during an await, leaving `_socket` null.
						if (ws._socket?.writableNeedDrain) {
							logger.debug?.('draining', id);
							// Waiting on the socket to flush IS progress — mark it so a shutdown drain doesn't misread a
							// slow-but-alive peer (a large chunk taking longer than the stall window to flush) as stalled.
							noteBlobSendProgress(drainToken);
							// Races against close/error so a mid-flush disconnect still lets `finally` below run
							// (endBlobSend/outstandingBlobsBeingSent cleanup) instead of hanging on a `drain` that
							// will never fire (harper-pro#529 review, cb1kenobi).
							await waitForDrainOrSocketEnd(ws._socket, ws);
							logger.debug?.('drained', id);
						}
						recordAction(buffer.length, 'bytes-sent', `${remoteNodeName}.${databaseName}`, 'replication', 'blob');
						noteBlobSendProgress(drainToken);
					}
					// A zero-chunk stream (a legitimately empty blob) leaves lastBuffer unset; send the
					// terminal frame with an empty body rather than throwing. The old TypeError here fed the
					// receiver a code-less error frame, classified transient, latching its gap — with the
					// repeating watchdog that would now mean a reconnect cycle every blobTimeout, forever.
					lastBuffer ??= Buffer.alloc(0);
					logger.debug?.('Sending final blob chunk', id, 'length', lastBuffer.length);
					if (checkExcessMessageSize(lastBuffer.length)) throw new Error('Blob chunk too large');
					ws.send(
						encode([
							BLOB_CHUNK,
							storedBody
								? { fileId: id, transferId, size: storedBody.size, codec: storedBody.codec, finished: true }
								: { fileId: id, transferId, size: blob.size, finished: true },
							lastBuffer,
						])
					);
					sentAnyChunk = true;
					noteBlobSendProgress(drainToken);
					// Keep this send "in flight" until the terminal frame has actually flushed to the socket, so a
					// concurrent shutdown drain waits for the `finished:true` frame rather than exiting with it still
					// buffered (which would leave the peer's blob diverged until it re-requests). Only waits under
					// backpressure; if the peer stops reading, the drain's stall detection abandons it after the
					// stall window and the receiver re-requests (harper-pro#527).
					if (ws._socket?.writableNeedDrain) {
						// Same close/error race as the mid-loop wait above — otherwise a peer that disconnects
						// while this terminal-frame flush is parked on backpressure never lets `finally` run.
						await waitForDrainOrSocketEnd(ws._socket, ws);
						noteBlobSendProgress(drainToken);
					}
					break;
				} catch (error) {
					try {
						await iterator?.return?.();
					} catch {}
					// A stored-body send never retries in place: its reader is single-use and a settled
					// published file has no transient read faults to wait out.
					const retryDelay =
						!storedBody && shouldRetrySourceBlobRead({ error, sentAnyChunk, wsClosed, draining: isDrainingBlobSends() })
							? (readRetryBackoff ??= createBackoff(BLOB_SEND_RETRY_BACKOFF)).nextDelay()
							: undefined;
					if (retryDelay !== undefined) {
						logger.debug?.(
							'Blob read transiently unavailable; retrying before forwarding the error',
							id,
							'attempt',
							readRetryBackoff!.attempts,
							errorToString(error)
						);
						// Deliberately NOT noted as blob-send progress: a purely-retrying send has moved no
						// bytes, and a shutdown drain should be free to reap it (the peer re-requests, #527).
						await delay(retryDelay);
						continue;
					}
					// Throttle the warn (a peer backfilling thousands of already-deleted blobs makes this fire
					// at kHz); the error frame below is unconditional
					const errorLogTime = Date.now();
					if (errorLogTime - lastBlobSendErrorLog >= 5000) {
						if (blobSendErrorsSuppressed > 0) {
							logger.warn?.(`Suppressed ${blobSendErrorsSuppressed} additional blob send errors in the last 5s`);
						}
						blobSendErrorsSuppressed = 0;
						lastBlobSendErrorLog = errorLogTime;
						logger.warn?.('Error sending blob', error, 'blob id', id, 'for record', recordId);
					} else blobSendErrorsSuppressed++;
					// Forward the error CODE and STATUS alongside the message so the receiver can tell a PERMANENT
					// source failure — the blob is gone (ENOENT/404) or confidently corrupt/incomplete (500,
					// harper-pro#429) — from a TRANSIENT read fault (EIO, EMFILE, timeout, 503 write-in-progress —
					// a reconnect may succeed). Only the former lets the receiver advance the resume cursor past the
					// blob; the latter must still hold so the gap is retried. `errorCode` is the fs `.code` (set by
					// pre-#1425 core); `errorStatus` is the HTTP-style status core PR harper#1425 attaches to
					// `BlobReadError` (its read paths no longer carry a raw fs `.code`). See harper-pro#403 and
					// receiveBlobs's classification.
					ws.send(
						encode([
							BLOB_CHUNK,
							{
								fileId: id,
								transferId,
								finished: true,
								error: errorToString(error),
								errorCode: (error as { code?: string })?.code,
								errorStatus: (error as { statusCode?: number })?.statusCode,
							},
							Buffer.alloc(0),
						])
					);
					break;
				}
			}
		} finally {
			if (drainToken) endBlobSend(drainToken);
			blobsBeingSent.release(blobSendKey, sendClaim);
			storedBody?.close();
			releaseBlobHold?.();
			if (fileSendClaimed) {
				fileIdsBeingSent.delete(id);
				const nextFileSend = blobFileSentCallbacks.get(id)?.shift();
				if (nextFileSend) nextFileSend();
				else blobFileSentCallbacks.delete(id);
			}
			if (outstandingSlotClaimed) {
				outstandingBlobsBeingSent--;
				while (outstandingBlobsBeingSent < MAX_OUTSTANDING_BLOBS_BEING_SENT && blobSentCallbacks.length > 0) {
					blobSentCallbacks.shift()?.();
				}
			}
		}
	}
	// A budget with nothing tracked costs one size check, so the healthy path builds no key.
	function settleBlobGapBudget(blobId: string, id: unknown, tableName: string | undefined) {
		const budget = options.connection?.blobGapBudget;
		if (budget && budget.size > 0) budget.resolve(blobGapDeliveryKey(blobId, id, tableName), blobGapGeneration);
	}
	// The key the next subscription request resumes the copy source's own log from (replication/DESIGN.md note 8).
	function ownLogResumeStart(originId: number): number | undefined {
		const routeId = routeRowId();
		const row = routeId !== undefined ? readDbisCursorSync(getDatabaseStores().dbisDB, 'seq', routeId) : undefined;
		const keyStart = row?.seqId ?? lastDurableSequenceId;
		if (!(keyStart > 1) || !certifiesOriginFloors()) return keyStart;
		const state = row?.nodes?.find?.((node: any) => node?.id === originId);
		const revoking = pendingRouteState.hasPendingRevocation(originId);
		if (!revoking && isValidFloor(state?.closedFloor)) return cursorBelowFloor(state.closedFloor);
		if (
			!restrictedOrigins &&
			copyTailSourceBound !== undefined &&
			ownLogResumeAnchor(revoking ? { ...state, closedFloor: undefined } : state) !== undefined
		)
			return undefined;
		return keyStart;
	}
	async function reportUnreplayableBlobSave(
		blobId,
		id,
		originId: number | undefined,
		tableName: string,
		logKey: number
	) {
		// the log store itself, not the STORAGE_IS_ROCKSDB snapshot, which can misreport the engine in a worker
		if (
			(auditStore ?? getDatabaseStores().auditStore)?.reusableIterable !== true ||
			copySourceOriginId === undefined ||
			originId !== copySourceOriginId ||
			inCopyMode ||
			wsClosed ||
			logKey === undefined
		)
			return;
		if (!blobSaveBelowResume(() => ownLogResumeStart(originId), logKey, logger)) return;
		markersWithheldRoutes.add(`${remoteNodeName}/${databaseName}`);
		if (
			!(await recordReplicationHole(
				originId,
				tableName ?? ANY_TABLE,
				'blob save failed below the resume cursor',
				logKey,
				false
			))
		)
			logger.error?.(
				`Blob ${blobId} for record ${id} failed below the resume cursor from ${remoteNodeName} and its hole could not be recorded; the record stays dangling`
			);
		else
			logger.error?.(
				`Blob ${blobId} for record ${id} failed below the resume cursor from ${remoteNodeName}; no reconnect re-sends it, so it is recorded as a replication hole until the node is recloned`
			);
	}
	function holdForSweepRepair(stream: any, copyFrameIndex: number | undefined) {
		copyWatermark.trackBlob(copyFrameIndex);
		const held = stream.sweepSettled.then(() => {
			const retired = isConnectionSuperseded(wsClosed, options.connection, ws);
			if (stream.sweepFailed) {
				hasBlobGap = true;
				if (!retired) blobGapReconnectTimer?.arm();
			}
			copyWatermark.settleBlob(copyFrameIndex, Boolean(stream.sweepFailed));
			const index = outstandingBlobsToFinish.indexOf(held);
			if (index > -1) outstandingBlobsToFinish.splice(index, 1);
			if (!retired) drainSettledBlob();
		});
		outstandingBlobsToFinish.push(held);
	}
	function drainSettledBlob() {
		if (copyCompleteReceived) noteCopyFinalizeProgress();
		// Advance the durable watermark when the LAST in-flight blob settles without a held gap. Callers
		// remove the settled blob first so the length check sees the post-removal count. A local/transient
		// save FAILURE set `hasBlobGap` in the `.catch` (which runs before the `.finally`), so the
		// `!hasBlobGap` guard keeps the watermark pinned until a reconnect re-streams it. A clean drain
		// — OR an unrecoverable source-missing blob that was skipped (which intentionally leaves
		// `hasBlobGap` unset, see the `.catch`) — lets the watermark catch up to the highest committed
		// sequence, which the next end_txn/sequence-update persists as the resume cursor.
		if (outstandingBlobsToFinish.length === 0 && !hasBlobGap) {
			advanceDurableWatermark();
			// The last in-flight blob is now durable. Any resume-cursor update we sent earlier while it
			// was outstanding was clamped to the pre-drain watermark (cursorBlockedByBlob() at the
			// REMOTE_SEQUENCE_UPDATE / SEQUENCE_ID_UPDATE sites). Re-emit an end_txn at the now-durable
			// received sequence so core persists the advance. Without this, a copy that completes and
			// then goes quiescent — no later sequence-update to carry the clamp forward — would leave the
			// persisted resume cursor below copyStartTime and force a needless base copy on restart (#426).
			// Safe: at drain with no gap, every received record (incl. blobs) through lastSequenceIdReceived
			// is durable, and core applies this end_txn after the records already enqueued ahead of it, so
			// the cursor never advances past an uncommitted/undurable point. max() keeps it monotonic.
			if (frameOpen) drainEndTxnDeferred = true;
			else
				tableSubscriptionToReplicator.send(
					seqUpdateEndTxn(Math.max(lastSequenceIdReceived ?? 0, lastDurableSequenceId), undefined, true)
				);
		}
		// In copy mode, the last blob draining is also what makes the staged key-based copy cursor
		// durable: persist it (and finish the copy if COPY_COMPLETE already arrived). No-op outside
		// copy mode or while blobs/gaps remain. This is the copy analog of the watermark advance above.
		flushDurableCopyCursor();
	}
	function receiveBlobs(
		remoteBlob: Blob,
		id: string | number,
		copyFrameIndex?: number,
		repairTarget?: any,
		tableName?: string,
		originId?: number,
		logKey?: number,
		sweepDelivery?: boolean
	) {
		// write the blob to the blob store
		const blobId = getFileId(remoteBlob);
		const transferId = getBlobTransferId(remoteBlob);
		const streamKey = getBlobTransferKey(blobId, transferId);
		if (sweepDelivery && blobsInFlight.get(streamKey)?.connectedToBlob) {
			const { blob: liveBlob, liveSave } = blobsInFlight.get(streamKey);
			if (liveBlob && liveSave) (sweepSaves ??= new WeakMap()).set(liveBlob, liveSave);
			return liveBlob;
		}
		const tiedAlias = repairTarget || tiedLogBlobAliases.size === 0 ? undefined : tiedLogBlobAliases.get(streamKey);
		let aliasCopySource: any;
		let aliasSource: Readable | undefined;
		if (tiedAlias) {
			let usable = false;
			let borrowHold: (() => void) | undefined;
			// The sent bytes are discarded only once the stored file is held (a borrow, until its frame commits or
			// fails) or open (a copy), so a fault falls back to them.
			try {
				const claim = claimCopyTailAlias(
					tiedAlias,
					tableName,
					id,
					logKey,
					holdBlobFile,
					aliasFilePresent,
					remoteBlob.type
				);
				if (claim?.borrow) borrowHold = claim.release;
				else if (claim) {
					// stream() takes its own hold as it is built, so the claim's is released only after it
					try {
						aliasSource = Readable.fromWeb(tiedAlias.blob.stream());
					} finally {
						claim.release();
					}
				}
				usable = claim !== undefined;
			} catch (error) {
				usable = false;
				logger.debug?.(connectionId, 'copy tail alias unusable, taking the sent bytes', 'id', id, error);
			}
			if (usable) {
				try {
					discardIncomingBlobStream(remoteBlob, true);
				} catch (error) {
					// a sync throw here holds and reconnects (BlobSetupError), so the claim must not outlive it
					borrowHold?.();
					aliasSource?.destroy();
					throw error;
				}
				if (borrowHold) {
					lastBorrowHold = borrowHold;
					return tiedAlias.blob;
				}
				aliasCopySource = tiedAlias.blob;
				logger.trace?.(connectionId, 'copy tail alias copied', 'id', id, 'from file', getFileId(aliasCopySource));
			} else tiedLogBlobAliases.delete(streamKey);
		}
		let stream: any;
		let reclaimedBeforeRecord = false;
		if (aliasCopySource) {
			try {
				stream = createBlobReceiveStream(blobTimeout);
				stream.fileId = blobId;
				registerBlobReceiveInFlight(blobId, auditStore?.rootStore);
			} catch (error) {
				aliasSource.destroy();
				throw error;
			}
			pipeline(aliasSource, stream, (error) => {
				if (error) logger.debug?.(connectionId, 'copy tail alias copy ended early', 'id', id, error);
			});
		} else {
			// A record that IS being applied always outranks a tombstone for the same transfer. A matching
			// file id alone is insufficient: adjacent copy records can share an id while requiring distinct
			// transfers, and clearing either one's tombstone would route the other record's chunks incorrectly.
			skippedBlobIds.delete(streamKey);
			stream = blobsInFlight.get(streamKey);
			logger.debug?.(
				'Received transaction with blob',
				blobId,
				'has stream',
				!!stream,
				'ended',
				!!stream?.writableEnded
			);
			if (stream) {
				orphanedBlobs.forget(streamKey);
				if (stream.writableEnded) blobsInFlight.delete(streamKey);
			} else {
				// No chunk of a released transfer comes again, so its late record's stream stays out of
				// blobsInFlight; the tombstone stays to fail any other record of that transfer the same way.
				reclaimedBeforeRecord = orphanedBlobs.wasReclaimed(streamKey);
				stream = createBlobReceiveStream(blobTimeout);
				stream.fileId = blobId;
				if (!reclaimedBeforeRecord) blobsInFlight.set(streamKey, stream);
				registerBlobReceiveInFlight(blobId, auditStore?.rootStore);
			}
		}
		stream.connectedToBlob = true;
		stream.lastChunk = Date.now();
		stream.recordId = id;
		if (remoteBlob.size === undefined && stream.expectedSize !== undefined)
			(remoteBlob as any).size = stream.expectedSize;
		const blockedBySweep =
			!!repairTarget &&
			!!stream.sweptStream &&
			liveRepairBlockedBySweep(sweepDelivery, getFileId(repairTarget), stream.blob && getFileId(stream.blob), true);
		if (!blockedBySweep && stream.blob && inPlaceRepairedBlobs.has(stream.blob)) {
			if (!sweepDelivery && stream.sweepSettled) holdForSweepRepair(stream, copyFrameIndex);
			return stream.blob;
		}
		// In-place dangling-reference repair (#699): this record is an identity-tie duplicate and
		// `repairTarget` is the stored record's damaged blob — stream the re-delivered bytes INTO its
		// existing fileId instead of minting a fresh one the tie-skipped record would never reference.
		// A repair that cannot acquire its file lock fails this delivery and holds the resume cursor;
		// saving fresh would let the tie-skipped record keep its damaged reference while the cursor advances.
		let localBlob: any;
		let finished: Promise<void> | undefined;
		let repairingInPlace = false;
		let sweepMinted = false;
		try {
			if (blockedBySweep) {
				repairDeclines['repair-stream-taken'] = (repairDeclines['repair-stream-taken'] ?? 0) + 1;
				localBlob = repairTarget;
				inPlaceRepairedBlobs.add(repairTarget);
				finished = Promise.reject(
					new Error(`Blob repair deferred for damaged file ${getFileId(repairTarget)} (stream taken by a sweep)`)
				);
			} else if (repairTarget && !stream.blob) {
				const sizesMatch =
					repairTarget.size === undefined || remoteBlob.size === undefined || repairTarget.size === remoteBlob.size;
				if (sizesMatch) {
					// Bound the inflater by the LOCAL repair descriptor, not the peer-announced expectedSize:
					// sizesMatch above already proves repairTarget.size and remoteBlob.size agree whenever both
					// are known, so this is the same value without a wire-controlled path to it. This bound must
					// be fixed now, before any bytes reach the inflater.
					const repairSize = repairTarget.size ?? remoteBlob.size;
					// A refused sweep repair falls back to a fresh save of this stream, so a sweep's inflater reads it
					// only once the repair is accepted.
					const sweepFeed = sweepDelivery && stream.codec ? new PassThrough() : undefined;
					if (sweepFeed) (sweepFeed as any).blobStreamIdleTimeoutMs = stream.blobStreamIdleTimeoutMs;
					const repairSource = stream.codec ? createRepairInflater(sweepFeed ?? stream, repairSize) : stream;
					// The verification callback below runs lazily at stream-finish (core/resources/blob.ts), by
					// which point a record-before-chunks race (record frame processed before this transfer's own
					// chunks) may have since populated stream.expectedSize from a later chunk. Re-read it live
					// here rather than freezing it alongside repairSize above, or that race permanently wedges
					// every retry of a repair whose local descriptor never carries a size (harper-pro#699).
					finished = decodeFromDatabase(
						() => repairBlobFile(repairTarget, repairSource, () => repairSize ?? stream.expectedSize),
						tableSubscriptionToReplicator.auditStore?.rootStore
					);
					if (sweepFeed) {
						if (finished) pipeline(stream, sweepFeed, () => {});
						else sweepFeed.destroy();
					}
				}
				if (!finished) {
					const reason = sizesMatch ? 'repair-start-declined' : 'repair-size-mismatch';
					repairDeclines[reason] = (repairDeclines[reason] ?? 0) + 1;
					// A sweep shares this stream with live deliveries, so it saves fresh rather than destroy it.
					if (!sweepDelivery) {
						const error = new Error(`Blob repair deferred for damaged file ${getFileId(repairTarget)} (${reason})`);
						stream.destroy(error);
						finished = Promise.reject(error);
					}
				}
				if (finished) {
					localBlob = repairTarget;
					inPlaceRepairedBlobs.add(repairTarget);
					repairingInPlace = true;
				}
			}
			if (!localBlob) {
				if (sweepDelivery && !stream.blob) sweepMinted = true;
				else if (!sweepDelivery && stream.blob) sweepMintedBlobs?.delete(stream.blob);
				// the receiver's own compression config does not apply to a stored-codec transfer (no recompress)
				localBlob =
					stream.blob ??
					(stream.codec
						? createBlobFromStoredBody(stream, {
								type: (remoteBlob as { type?: string }).type,
								size: (remoteBlob as { size?: number }).size,
								codec: stream.codec,
							})
						: createBlob(stream, remoteBlob));
				// start the save immediately. TODO: If we could add support for blobs to directly pass on a stream to the consumer
				// we would skip this
				try {
					finished = decodeFromDatabase(
						() => saveBlob(localBlob).saving,
						tableSubscriptionToReplicator.auditStore?.rootStore
					);
				} catch (error) {
					if (!aliasCopySource) throw error;
					// the sender's bytes were discarded, so a copy that cannot start must still hold the cursor and
					// release its claim through the failed-save path
					stream.destroy(error);
					finished = Promise.reject(error);
				}
			}
		} catch (error) {
			// Outside blobsInFlight, no sweep or close would release the marker a failed setup leaves.
			if (reclaimedBeforeRecord) unregisterBlobReceiveInFlight(blobId, auditStore?.rootStore);
			throw error;
		}
		if (!blockedBySweep) stream.blob = localBlob; // record the blob so we can reuse it if another request uses the same blob
		if (sweepDelivery) stream.sweptStream = true;
		if (sweepMinted) (sweepMintedBlobs ??= new WeakSet()).add(localBlob);
		if (reclaimedBeforeRecord && !stream.destroyed) {
			// Its bytes were released as orphaned and will not be sent again on this connection. A plain error
			// is transient to the save's .catch: it holds the resume cursor and the reconnect re-streams the blob.
			logger.warn?.(
				connectionId,
				`Record ${id} arrived for blob ${blobId} after its bytes were released as unclaimed; re-requesting it on reconnect`
			);
			stream.destroy(new Error(`Blob ${blobId} from ${remoteNodeName} was released before its record arrived`));
		}
		if (finished && !stream.writableEnded && !stream.destroyed) {
			// The close handler may have swept blobsInFlight before this already-queued record handler
			// creates and attaches its stream. Without this post-attach ownership check, the orphaned
			// source has no producer or connection timer left and an in-place repair holds its file lock
			// until core's long source-idle timeout. Fail it now so the next connection can repair it.
			abortLateBlobReceiveAfterClose(
				isConnectionSuperseded(wsClosed, options.connection, ws),
				stream,
				remoteNodeName,
				blobId
			);
		}
		if (finished) {
			// A copy-frame blob gates the copy cursor by walk position; a gapped settle clamps the
			// watermark from this frame onward while earlier frames keep banking (#699).
			copyWatermark.trackBlob(copyFrameIndex);
			// A failed sweep save holds no cursor, so a tail re-delivery must not tie on one.
			const savingFileId =
				!sweepDelivery &&
				(copyTailTieBelowKey !== 0 || copyTailSourceOpen) &&
				copyTailWindowOpen(copyFrameIndex !== undefined, originId)
					? getFileId(localBlob)
					: undefined;
			let savingCounted = false;
			if (savingFileId) {
				blobSavesInFlight.set(savingFileId, (blobSavesInFlight.get(savingFileId) ?? 0) + 1);
				savingCounted = true;
			}
			let copyBlobGapped = false;
			let saveFailed = false;
			// We log the rejection via .catch() and also need the resulting promise — not the
			// raw `finished` — to be what we hand to `Promise.all(outstandingBlobsToFinish)` in
			// the end_txn onCommit path below. If we pushed `finished` directly, a save
			// rejection would surface to that `await Promise.all(...)` as an unhandled error
			// even though we already logged it here, and it would escape onCommit as an
			// uncaughtException — observed in prod as ~35/sec ENOENT spam during catch-up.
			const tracked = finished
				.catch(async (err) => {
					// This .catch runs inside the same microtask chain that onCommit's
					// `await Promise.all(outstandingBlobsToFinish)` is waiting on; we deliberately do NOT tear
					// down here. Classify the failure to decide whether the resume cursor holds or advances.
					saveFailed = true;
					if (sweepDelivery) {
						// Outside the stream: no cursor hold, budget charge, withheld marker or copy failure.
						logger.warn?.(connectionId, `Blob repair fetch of ${blobId} for record ${id} failed`, err);
						stream.sweepFailed = true;
						try {
							if (sweepMintedBlobs?.has(localBlob)) deleteBlob(localBlob);
						} catch (deleteError) {
							logger.debug?.(connectionId, 'Could not clean up a failed sweep save of', id, deleteError);
						}
						return;
					}
					// no longer saving from here: the awaits below must not let a re-delivery tie on it again
					if (savingCounted) {
						savingCounted = false;
						releaseBlobSaveInFlight(savingFileId);
					}
					if (savingFileId) failedCopySaves.add(savingFileId);
					const resendDiscarded = retireFailedCopyTieTargets(
						getFileId(localBlob),
						tiedLogBlobAliases,
						queuedCopyRows,
						getFileId
					);
					if (isReplicationConnectionClosedError(err)) {
						// The connection closed mid-blob (e.g. a peer worker restart in the deploy_component
						// lifecycle). Clamp like any transient gap so the reconnect re-requests it, but skip the
						// error log and the divergence metric below — this is routine and self-healing, and would
						// otherwise spam logs / inflate cluster_status.blobReplicationFailures on every deploy.
						logger.debug?.(
							connectionId,
							`Blob ${blobId} receive interrupted by connection close; will re-request on reconnect`
						);
						// No watchdog arm here: this branch only runs because the connection is already closing,
						// so the healing reconnect is already in motion (#683).
						hasBlobGap = true;
						copyBlobGapped = true;
						return;
					}
					// A source-reported 503 would hold below; charge it against the connection's cross-reconnect
					// budget first, so a delivery the origin keeps failing is reclassified as unrecoverable once
					// its budget is spent and skipped exactly like a 404/500 (harper-pro#432). Charged here, not
					// at the frame, because only a failed save proves the delivery holds the cursor.
					// Budget bookkeeping must never throw into this chain: a throw here would skip both the hold
					// and the advance-past branch, and in the `.finally` below it would leave the blob in flight
					// for good.
					try {
						if (
							BLOB_GAP_ESCALATION_ENABLED &&
							options.connection &&
							isBudgetedSourceBlobError(err) &&
							!isUnrecoverableSourceBlobError(err)
						) {
							const budget = (options.connection.blobGapBudget ??= createBlobGapEscalationBudget({
								maxCycles: BLOB_GAP_ESCALATION_CYCLES,
								maxHoldMs: BLOB_GAP_ESCALATION_MS,
								generation: options.connection.blobGapGeneration,
								onCapacity: blobGapCapacityWarning(remoteNodeName, databaseName),
							}));
							const escalation = budget.charge(blobGapDeliveryKey(blobId, id, tableName), blobGapGeneration);
							if (escalation) markSourceBlobUnavailable(err, escalation);
						} else if (isUnrecoverableSourceBlobError(err)) {
							settleBlobGapBudget(blobId, id, tableName);
						}
					} catch (budgetError) {
						logger.warn?.(`Blob-gap escalation budget error for ${blobId} from ${remoteNodeName}`, budgetError);
					}
					if (isUnrecoverableSourceBlobError(err)) {
						// The sender reported it cannot provide this blob (BLOB_CHUNK `error` marker — typically
						// ENOENT because the blob was evicted/expired at the origin). Re-streaming on reconnect
						// reproduces the identical error, so holding `hasBlobGap` would wedge the connection
						// forever and block every healthy record behind it (harper-pro#403). Leave `hasBlobGap`
						// unset so the watermark advances past it; the diverged record is left for proactive
						// blob backfill (harper-pro#388). Recorded loudly below so the skip is never silent.
						// The cursor may pass it, but no marker may vouch for delivery: one held now, or any later.
						markersWithheldRoutes.add(`${remoteNodeName}/${databaseName}`);
						const escalation = getBlobGapEscalation(err);
						// A source that still holds the bytes (a transient failure escalated past its budget) leaves a
						// write this node lacks, so no floor of this route may vouch for it. A blob the source reports
						// gone is gone there too: a receipt for that origin loses nothing more.
						if (
							escalation &&
							!(await recordReplicationHole(
								originId,
								tableName ?? ANY_TABLE,
								'blob its source could not send',
								undefined,
								false
							))
						) {
							// the hole was not recorded and the connection is closing: hold, so the reconnect re-streams it
							hasBlobGap = true;
							copyBlobGapped = true;
							return;
						}
						logger.error?.(
							escalation
								? `Blob ${blobId} for record ${id} stayed transiently unavailable at source ${remoteNodeName} (${errorToString(err)}) — ` +
										describeBlobGapEscalation(escalation, {
											maxCycles: BLOB_GAP_ESCALATION_CYCLES,
											maxHoldMs: BLOB_GAP_ESCALATION_MS,
										}) +
										`; advancing the resume cursor past it — the record's blob stays diverged until backfilled (repair_blob_data, harper-pro#388/#432).`
								: `Blob ${blobId} for record ${id} is unrecoverable at source ${remoteNodeName} (${errorToString(err)}); ` +
										`advancing the resume cursor past it — the record's blob stays diverged until backfilled (harper-pro#388).`
						);
						// Missing is the unambiguous backfill signal for a freshly minted file. An in-place repair
						// target is the file the stored record already referenced, left as it was by the failed
						// repair: one peer lacking the bytes does not make it ours to destroy (it may be the
						// origin's own file, or fillable from another peer).
						if (!inPlaceRepairedBlobs.has(localBlob)) deleteBlob(localBlob);
					} else {
						logger.error?.(`Blob save failed for ${blobId} from ${remoteNodeName}`, err);
						// A local/transient save fault. Mark a blob gap so onCommit and the sequence-update branch
						// clamp the persisted resume cursor at the last fully-durable transaction
						// (lastDurableSequenceId) instead of advancing over the gap; records keep flowing live and
						// the next reconnect/restart resumes from the clamp and re-saves the disrupted blob. A
						// transient catch-up fault (e.g. a blob-stream timeout) clears on resume. Nothing else in
						// the connection's lifetime clears the latch, so bound it: the watchdog forces the healing
						// reconnect if none happens on its own (#683).
						hasBlobGap = true;
						copyBlobGapped = true;
						if (resendDiscarded) discardedResendNeeded = true;
						blobGapReconnectTimer?.arm();
						await reportUnreplayableBlobSave(blobId, id, originId, tableName, logKey).catch((reportError) => {
							markersWithheldRoutes.add(`${remoteNodeName}/${databaseName}`);
							logger.error?.(`Could not report the failed blob ${blobId} for record ${id}`, reportError);
						});
					}
					// Either failure is an observable divergence: surface the metric (cluster_status) and, on a
					// sustained link, one escalation line — see harper-pro#386.
					recordBlobReplicationFailure(getSharedStatus(), Date.now());
					if (
						shouldLogSustainedBlobDivergence(
							++blobFailureCount,
							SUSTAINED_BLOB_FAILURE_THRESHOLD,
							sustainedBlobFailureLogged
						)
					) {
						sustainedBlobFailureLogged = true;
						logger.error?.(
							`Sustained blob replication divergence from ${remoteNodeName}: ${blobFailureCount} blob saves have failed on this connection ` +
								`(cluster_status.blobReplicationFailures reports the cumulative total across connections); ` +
								`transient gaps hold the resume cursor for re-streaming, unrecoverable (source-missing) blobs are skipped past. ` +
								`Check cluster_status (blobReplicationFailures/lastBlobFailure).`
						);
					}
				})
				.finally(() => {
					if (sweepDelivery) {
						unregisterBlobReceiveInFlight(blobId, auditStore?.rootStore);
						return;
					}
					if (saveFailed && !copyBlobGapped && copyCertification) {
						try {
							const table = getDatabases()[databaseName]?.[tableName];
							if (
								table?.residency &&
								(table.residency.byAttribute ||
									residencyIsLocal(databaseName, table.getResidencySlot(id), table.residency.slots))
							)
								failedOwnedBlobSaves++;
						} catch (error) {
							failedOwnedBlobSaves++;
							logger.warn?.(`Could not classify failed blob for ${databaseName}.${tableName} record ${id}`, error);
						}
					}
					logger.debug?.(`Finished receiving blob stream ${blobId}`);
					unregisterBlobReceiveInFlight(blobId, auditStore?.rootStore);
					if (savingCounted) releaseBlobSaveInFlight(savingFileId);
					if (!saveFailed) {
						try {
							settleBlobGapBudget(blobId, id, tableName);
						} catch (budgetError) {
							logger.warn?.(`Blob-gap escalation budget error for ${blobId} from ${remoteNodeName}`, budgetError);
						}
					}
					// Settle before flushDurableCopyCursor below so the watermark sees this blob's outcome
					// (an unrecoverable-source skip settles un-gapped — the cursor advances past it, #403).
					copyWatermark.settleBlob(copyFrameIndex, copyBlobGapped);
					const index = outstandingBlobsToFinish.indexOf(tracked);
					if (index > -1) outstandingBlobsToFinish.splice(index, 1);
					drainSettledBlob();
				});
			if (sweepDelivery) {
				(sweepSaves ??= new WeakMap()).set(localBlob, tracked);
				if (repairingInPlace) stream.sweepSettled = tracked;
			} else {
				(tracked as any).blobId = blobId;
				outstandingBlobsToFinish.push(tracked);
				if (!blockedBySweep) stream.liveSave = tracked;
			}
		}
		return localBlob;
	}
	let lastSentExcludedNodes: string[] = [];
	let ownOriginRecoveryRequested: number | undefined;
	let ownOriginRecoveryRequestId: number | undefined;
	// A frame given up on since a request may be a returned own write this node never applied, so that
	// request's report is not clean; the next request's pass re-sends it. Counted, not flagged: a frame can
	// fail after a newer request is sent, and it counts against every request still settling.
	let ownOriginFrameSkips = 0;
	let ownOriginPass = { skipsBefore: 0 };
	let ownOriginRetryTimer: ReturnType<typeof setTimeout> | undefined;
	const ownOriginRetryBackoff = createBackoff({
		initialMs: OWN_ORIGIN_RETRY_MS,
		maxMs: OWN_ORIGIN_RETRY_MAX_MS,
		minMs: OWN_ORIGIN_RETRY_MS / 2,
	});
	function currentOriginCursorVector(
		recordOptimistic = false,
		allowedOptimisticNames?: Set<string>
	): Record<string, number> | undefined {
		const connectedNodeName = options.connection?.nodeSubscriptions?.[0]?.name;
		if (!connectedNodeName || !recordsOriginCursors()) return undefined;
		const { auditStore: databaseAuditStore, dbisDB } = getDatabaseStores();
		const store = auditStore ?? databaseAuditStore;
		if (!store || !dbisDB) return undefined;
		try {
			const seqRows = collectSeqRows(
				dbisDB.getRange({ start: Symbol.for('seq'), end: [Symbol.for('seq'), Buffer.from([0xff])] })
			);
			const peerId = getIdOfRemoteNode(connectedNodeName, store);
			loadPersistedCopyBounds();
			if (peerId !== undefined) {
				const peerRow = seqRows.get(peerId);
				if (peerRow?.nodes) {
					seqRows.set(peerId, {
						...peerRow,
						nodes: peerRow.nodes.map((node: any) => {
							if (!node || typeof node.id !== 'number') return node;
							let copy: any = node;
							const bound = maxCopiedVersionByOrigin.get(node.id);
							if (bound !== undefined && typeof copy.certifiedFrom === 'number' && copy.certifiedFrom <= bound) {
								copy = { ...copy };
								clearCopyBoundedCertification(node.id, bound, copy);
							}
							if (
								pendingRouteState.hasPendingRevocation(node.id) ||
								(!certifiesCheckpointFloors() && typeof copy.originGeneration === 'string')
							) {
								copy = { ...copy, closedFloor: undefined, relayable: false };
							}
							return copy;
						}),
					});
				}
			}
			return buildOriginCursorVector(
				seqRows,
				peerId,
				(id) => getNodeNameForId(store, id, true),
				// a removed node leaves a tombstone, which reads as a clean null; an undecodable row stays a member
				(name) => probeNodeRow(getHDBNodeTable().primaryStore, name).outcome !== 'deleted',
				certifiesOriginFloors(),
				shardingCursorAdmission(databaseName, store),
				// a copy's rows carry no audit entries, so its request proves no prefix for anyone
				recordOptimistic && certifiesCheckpointFloors() && !requestIsCopy && !restrictedOrigins
					? (originId, start, generation) => {
							if (partialMarked.has(originId) || pendingRouteState.hasPendingPartialHistory(originId)) return;
							if (allowedOptimisticNames) {
								const name = getNodeNameForId(store, originId, true);
								if (!name || !allowedOptimisticNames.has(name)) return;
							}
							if (originId !== peerId) {
								const rowNode =
									peerId !== undefined ? seqRows.get(peerId)?.nodes?.find((n: any) => n?.id === originId) : undefined;
								const armKey = Math.max(rowNode?.originLogKey ?? 0, rowNode?.seqId ?? 0, start);
								if (armKey > 1) {
									leadingDupCursorByNode.set(originId, armKey);
								}
							}
							if (subscriptionRequestSent) return;
							if (originId === peerId) pendingRouteState.certifiedFrom(originId, start, generation);
							optimisticCertifiedOrigins.set(originId, { start, generation });
						}
					: undefined,
				maxCopiedVersionByOrigin,
				getThisNodeId(store)
			);
		} catch (error) {
			// Without cursors every unlisted origin starts at 0, as it would without the capability.
			logger.warn?.(connectionId, 'could not read the per-origin resume cursors for', databaseName, error);
			return undefined;
		}
	}
	function askOwnOriginAgain() {
		if (ownOriginRetryTimer !== undefined) return;
		ownOriginRetryTimer = setTimeout(() => {
			ownOriginRetryTimer = undefined;
			if (wsClosed || connectionSuperseded() || options.connection?.isFinished) return;
			try {
				sendSubscriptionRequestUpdate();
			} catch (error) {
				logger.warn?.(connectionId, 'could not ask again for own-origin writes', databaseName, error);
				askOwnOriginAgain();
			}
		}, ownOriginRetryBackoff.nextDelay() ?? OWN_ORIGIN_RETRY_MAX_MS).unref();
	}
	function sendSubscriptionRequestUpdate() {
		refreshShardingAdmission();
		// once we have received the node name, and we know the database name that this connection is for,
		// we can send a subscription request, if no other threads have subscribed.
		if (!subscribed) {
			subscribed = true;
			options.connection?.on('subscriptions-updated', sendSubscriptionRequestUpdate);

			// Apply recomputed exclusion-origin sets pushed from the main thread (subscriptionManager's
			// update-exclusion-origins broadcast on hdb_nodes changes). The set is authoritative: diff it
			// against what this session last sent and update the peer both directions. This worker never
			// derives eligibility from hdb_nodes rows itself; it has no view of the effective per-origin
			// config (harper-pro#498).
			if (options.connection) {
				options.connection.on('exclusion-origins-updated', (origins: string[]) => {
					refreshShardingAdmission();
					if (restrictedOrigins) return;
					const shouldExclude = new Set(
						[getThisNodeName(), ...(origins || [])].filter(
							(nodeName) => nodeName && !options.connection?.nodeSubscriptions?.some((sub) => sub.name === nodeName)
						)
					);
					const excludeNodes = [...shouldExclude].filter((nodeName) => !lastSentExcludedNodes.includes(nodeName));
					const includeNodes = lastSentExcludedNodes.filter((nodeName) => !shouldExclude.has(nodeName));
					if (excludeNodes.length) {
						logger.debug?.(connectionId, 'sending subscription update to exclude nodes:', excludeNodes);
						ws.send(encode([SUBSCRIPTION_UPDATE, { excludeNodes }]));
					}
					if (includeNodes.length) {
						logger.debug?.(connectionId, 'sending subscription update to include nodes:', includeNodes);
						const vector = currentOriginCursorVector(true, new Set(includeNodes));
						flushRouteState();
						const originCursors =
							vector &&
							Object.fromEntries(
								includeNodes.filter((name) => Object.hasOwn(vector, name)).map((name) => [name, vector[name]])
							);
						ws.send(encode([SUBSCRIPTION_UPDATE, originCursors ? { includeNodes, originCursors } : { includeNodes }]));
					}
					if (excludeNodes.length || includeNodes.length) lastSentExcludedNodes = [...shouldExclude];
				});
			}
		}
		if (options.connection?.isFinished)
			throw new Error('Can not make a subscription request on a connection that is already closed');
		let lastTxnTimes = new Map();
		// Resolve the audit/__dbis__ stores from the database itself, so a subscription that is still the
		// unresolved placeholder can't make a database with a current resume cursor on disk look like one with
		// no baseline and trigger a full copy (harper-pro#622).
		const { auditStore: databaseAuditStore, dbisDB } = getDatabaseStores();
		// if it hasn't been set yet, do so now
		if (!auditStore) auditStore = databaseAuditStore;
		bindSharedRouteSafety();
		pendingRouteState.retainOnlySafetyMarks();
		// iterate through all the sequence entries and find the newest txn time for each node.
		// collectLastTxnTimes tolerates a `seq` row that fails to decode (harper-pro#352) so one
		// undecodable cursor entry can't crash the subscription handshake.
		try {
			const seqEntries = dbisDB?.getRange({
				start: Symbol.for('seq'),
				end: [Symbol.for('seq'), Buffer.from([0xff])],
			});
			if (seqEntries && !shardingLayout(databaseName)) lastTxnTimes = collectLastTxnTimes(seqEntries);
		} catch (error) {
			// if the database is closed, just proceed (matches multiple error messages)
			if (!error.message.includes('Can not re')) throw error;
		}
		const connectedNode = options.connection?.nodeSubscriptions?.[0];
		receivingDataFromNodeIds = [];
		requestedNodeNames = [];
		lastSentBareFloorCursors.clear();
		requestIsCopy = false;
		logAnswerAskedOf = undefined;
		copyWasResumed = false;
		copyResumedWithWidening = false;
		let directFloorOnlyNodeId: number | undefined;
		let directFloorOnlyStart: number | undefined;
		let directFloorOnlyGeneration: string | undefined;
		// settlement retains these exact versions; an update during an unsettled pass must not erase them
		if (copyPassToken === '' || settledPass === copyPassToken) copiedVersionByOrigin.clear();
		const nodeSubscriptions = options.connection?.nodeSubscriptions
			?.filter((node: any) => {
				const admitted = !restrictedOrigins || node.name === remoteNodeName;
				if (!admitted) recordShardingWait(databaseName, node.name, true);
				return admitted;
			})
			?.map((node: any) => {
				const tableSubs = [];
				let { replicateByDefault } = node;
				// Tables excluded by this node's receivesFrom config for this peer+database
				const receiverExcludedTables = getExcludedTablesForRouteEntries(
					node.routeReplicates?.receivesFrom,
					node.name,
					databaseName
				);
				if (node.subscriptions) {
					// if the node has explicit subscriptions, we need to use that to determine subscriptions
					for (const subscription of node.subscriptions) {
						// if there is an explicit subscription listed
						if (subscription.subscribe && (subscription.schema || subscription.database) === databaseName) {
							const tableName = subscription.table;
							if (tableReplicates(tables?.[tableName]) && !receiverExcludedTables?.has(tableName))
								// if replication is enabled for this table and not excluded
								tableSubs.push(tableName);
						}
					}
					replicateByDefault = false; // now turn off the default replication because it was an explicit list of subscriptions
				} else {
					// note that if replicateByDefault is enabled, we are listing the *excluded* tables
					for (const tableName in tables) {
						if (
							replicateByDefault
								? !tableReplicates(tables[tableName]) || receiverExcludedTables?.has(tableName)
								: tables[tableName].replicate && !receiverExcludedTables?.has(tableName)
						) {
							tableSubs.push(tableName);
						}
					}
				}

				const nodeId = auditStore && getIdOfRemoteNode(node.name, auditStore);
				auditStore?.ensureLogExists?.(node.name);
				const sequenceEntry = readDbisCursorSync(dbisDB, 'seq', nodeId);
				// A persisted copy cursor means a bulk copy from this node was interrupted mid-stream. We must
				// resume that copy (not treat the persisted seqId as a normal start point — the un-copied table
				// data predates copyStartTime and would never be delivered by an audit-log resume).
				let copyCursor = maybeInjectCopyCursorForTest(
					discardMalformedCopyCursor(
						nodeId === undefined ? undefined : readDbisCursorSync(dbisDB, 'copyCursor', nodeId),
						dbisDB,
						nodeId,
						() =>
							logger.warn?.('Discarding malformed copy-resume cursor (no currentTable) for', node.name, databaseName)
					),
					databaseName
				);
				loadPersistedCopyBounds(copyCursor);
				mergeCopyBoundRecordInto(copiedVersionByOrigin, copyCursor?.maxCopiedVersionByOrigin);
				const cloneAttempt = process.env.HARPER_CLONE_ATTEMPT;
				const copyCompletion = cloneAttempt ? readDbisCursorSync(dbisDB, 'cloneCopyComplete', nodeId) : undefined;
				if (!copyCursor && matchesCloneCopyCompletion(copyCompletion, cloneAttempt)) {
					const sharedStatus = getSharedStatus();
					if (sharedStatus)
						sharedStatus[RECEIVED_VERSION_POSITION] = Math.max(
							sharedStatus[RECEIVED_VERSION_POSITION],
							copyCompletion.copyStartTime!
						);
				}
				// if we are connected directly to the node, we start from the last sequence number we received at the top level
				// setNode persists the operator's start point as `start_time` (snake); routes/the Node type use
				// `startTime` (camel). Read both, else an add_node start point is dropped and the join full-copies.
				const nodeStartTime = node.startTime ?? (node as any).start_time;
				const parsedStartTime = typeof nodeStartTime === 'string' ? new Date(nodeStartTime).getTime() : nodeStartTime;
				// setNode validates start_time at the boundary, so a non-finite value here is a legacy/corrupt
				// stored row: warn and ignore it rather than letting NaN poison the resume bound.
				if (nodeStartTime != null && !Number.isFinite(parsedStartTime))
					logger.warn?.('Ignoring unparseable stored start_time for node', node.name, nodeStartTime);
				// Never apply the operator's data cutoff to the system database: a joining node needs its cluster
				// metadata (auth, roles, membership, schema) in full, so only user databases honor start_time.
				const startCutoff =
					databaseName === 'system' || !Number.isFinite(parsedStartTime) ? undefined : parsedStartTime;
				let startTime = Math.max(sequenceEntry?.seqId ?? 1, startCutoff ?? 1);
				// A genuine resume = we have a persisted last-received sequence id (>1) for this node. Only then
				// does the leader re-stream an already-applied tail worth fast-skipping. A fresh subscription
				// (no persisted seqId, which later falls back to a full copy, startTime 0) has no such tail, so we
				// must NOT arm the latch from that synthetic start point. This checks the DIRECT sequence cursor;
				// a proxied/indirect subscription has no direct cursor and instead arms from `proxiedSkipCursor`
				// (set in the indirect block below).
				const hasPersistedResumeCursor = (sequenceEntry?.seqId ?? 0) > 1;
				let floorOnlyStart: number | undefined;
				let floorOnlyGeneration: string | undefined;
				let floorBoundedStart = false;
				let ownLogResumeAfter: number | undefined;
				if (copyCursor) requestIsCopy = true;
				const allNodes: any[] = (sequenceEntry?.nodes ?? [])
					.filter((state: any) => state && typeof state.id === 'number')
					.map((state: any) => ({ ...state }));
				const level2Rows: any[] = allNodes.filter((state: any) => typeof state.originGeneration === 'string');
				const downgradedInPass = new Set<number>();
				if (nodeId !== undefined && connectedNode === node && peerCapabilitiesLearned && !certifiesCheckpointFloors()) {
					// the peer stopped certifying at level 2 (a rollback, or a downgrade to none): it may write below
					// the floor it certified, and nothing it relayed is checkpoint-grade any more
					for (const state of level2Rows) {
						revokedOrigins.set(state.id, state.originGeneration);
						if (state.floorRevoked !== true) downgradedInPass.add(state.id);
						pendingRouteState.revoke(state.id, state.originGeneration);
						state.floorRevoked = true;
						state.closedFloor = undefined;
					}
				}
				optimisticCertifiedOrigins.clear();
				for (const state of allNodes) {
					const stateGen = typeof state.originGeneration === 'string' ? state.originGeneration : undefined;
					if (stateGen === undefined && pendingRouteState.hasPendingRevocation(state.id)) {
						state.closedFloor = undefined;
						state.relayable = false;
					}
					if (state.partialHistory === true) {
						partialMarked.set(state.id, stateGen);
					} else if (partialMarked.has(state.id)) {
						const partialGen = partialMarked.get(state.id);
						if (partialGen !== undefined && stateGen !== undefined && stateGen !== partialGen) {
							partialMarked.delete(state.id);
						} else if (stateGen !== undefined || partialGen === undefined) {
							pendingRouteState.partialHistory(state.id, true, stateGen !== undefined ? partialGen : undefined);
							state.partialHistory = true;
							state.certifiedFrom = undefined;
						}
					}
					if (state.hole === true) {
						holedOrigins.set(state.id, stateGen);
						provisionalHoles.delete(state.id);
					} else if (holedOrigins.has(state.id)) {
						const holedGen = holedOrigins.get(state.id);
						if (holedGen !== undefined && stateGen !== undefined && stateGen !== holedGen) {
							holedOrigins.delete(state.id);
						} else if (stateGen !== undefined || holedGen === undefined) {
							pendingRouteState.hole(state.id, stateGen !== undefined ? holedGen : undefined);
							state.hole = true;
						}
					}
					if (revokedOrigins.has(state.id) && !downgradedInPass.has(state.id)) {
						const revokedGen = revokedOrigins.get(state.id);
						if (
							state.floorRevoked === true ||
							(revokedGen !== undefined && stateGen !== undefined && stateGen !== revokedGen)
						) {
							revokedOrigins.delete(state.id);
						} else if (stateGen !== undefined) {
							pendingRouteState.revoke(state.id, revokedGen ?? stateGen);
							state.floorRevoked = true;
							state.closedFloor = undefined;
						}
					}
					const copyBound = maxCopiedVersionByOrigin.get(state.id);
					if (copyBound !== undefined) {
						clearCopyBoundedCertification(state.id, copyBound, state);
					}
				}
				let forceFullCopyOnWidening = false;
				if (
					nodeId !== undefined &&
					connectedNode === node &&
					options.connection &&
					supportsCheckpointFloors() &&
					certifiesCheckpointFloors()
				) {
					const fullCoverage = !restrictedOrigins && (options.connection.exclusionOrigins ?? []).includes(node.name);
					const previous = options.connection.routeFullCoverage;
					options.connection.routeFullCoverage = fullCoverage;
					const ownState = allNodes.find((state) => state.id === nodeId);
					const copyFromPartialCoverage =
						copyCursor?.fullCoverage === true
							? Boolean(copyCursor.widened === true || previous === false)
							: Boolean(
									copyCursor?.widened === true ||
									copyCursor?.fullCoverage === false ||
									previous === false ||
									ownState?.fullCoverage === false
								);
					const persistedPartial = ownState?.partialHistory === true;
					const narrowedFromFullCoverage =
						!fullCoverage &&
						(previous === true ||
							allNodes.some((state) => state.fullCoverage === true || typeof state.certifiedFrom === 'number'));
					if (
						(fullCoverage && (copyFromPartialCoverage || persistedPartial)) ||
						copyCursor?.widened === true ||
						narrowedFromFullCoverage
					) {
						for (const state of allNodes) {
							const gen = typeof state.originGeneration === 'string' ? state.originGeneration : undefined;
							pendingRouteState.partialHistory(state.id, true, gen);
							partialMarked.set(state.id, gen);
						}
						if (!allNodes.some((state) => state.id === nodeId)) {
							pendingRouteState.partialHistory(nodeId, true);
							partialMarked.set(nodeId, undefined);
						}
						if (fullCoverage && copyCursor && copyFromPartialCoverage) {
							copyCursor = { ...copyCursor, widened: undefined, fullCoverage: true, restartFullCopy: true };
							try {
								dbisDB
									?.put?.([Symbol.for('copyCursor'), nodeId], copyCursor)
									?.catch?.((error: unknown) =>
										logger.warn?.(connectionId, 'could not persist restarted full-copy cursor for', databaseName, error)
									);
							} catch (error) {
								logger.warn?.(connectionId, 'could not persist restarted full-copy cursor for', databaseName, error);
							}
						} else if (
							fullCoverage &&
							(previous === false || ownState?.fullCoverage === false || ownState?.partialHistory === true) &&
							!copyCursor
						) {
							forceFullCopyOnWidening = true;
							requestIsCopy = true;
							logger.warn?.(
								connectionId,
								`Route coverage widened to full for ${node.name} on database ${databaseName} without an active copy; requesting a full copy to populate newly covered tables`
							);
						}
					}
				}
				// A floor the peer certified is a proven start, used only while the peer still certifies: a
				// downgraded peer may write below a floor it saved.
				if (!forceFullCopyOnWidening && hasPersistedResumeCursor && connectedNode === node && certifiesOriginFloors()) {
					const ownState = allNodes.find((state: any) => state?.id === nodeId);
					if (
						nodeId !== undefined &&
						!copyCursor &&
						// a sharded route certifies no coverage, and its completed-projection resume picks its own start
						!restrictedOrigins &&
						certifiesCheckpointFloors() &&
						checkpointGradeRow(ownState) &&
						!partialMarked.has(nodeId) &&
						!pendingRouteState.hasPendingPartialHistory(nodeId) &&
						!pendingRouteState.hasPendingRevocation(nodeId)
					) {
						// exactly below the floor, never the higher position — a transaction reserved below the
						// position and committed during the disconnect is re-sent instead of filtered by the sender
						const ownFloorStart = cursorBelowFloor(ownState.closedFloor);
						const minDirectFloorStart = maxCopiedVersionByOrigin.get(nodeId);
						if (!(minDirectFloorStart !== undefined && ownFloorStart <= minDirectFloorStart)) {
							startTime = ownFloorStart;
							floorOnlyStart = startTime;
							floorOnlyGeneration = ownState.originGeneration;
						} else {
							startTime = ownFloorStart;
							floorBoundedStart = true;
						}
					} else if (nodeId === undefined || !pendingRouteState.hasPendingRevocation(nodeId)) {
						startTime = resumeStartWithFloor(startTime, ownState?.closedFloor);
						floorBoundedStart = isValidFloor(ownState?.closedFloor);
					}
					// a revocation pending clears the floor this row holds, so only the peer's log order is proven
					if (!floorBoundedStart && floorOnlyStart === undefined && !restrictedOrigins)
						ownLogResumeAfter = ownLogResumeAnchor(
							nodeId !== undefined && pendingRouteState.hasPendingRevocation(nodeId)
								? { ...ownState, closedFloor: undefined }
								: ownState
						);
				}
				if (copyCursor) {
					copyWasResumed = !copyCursor.restartFullCopy;
					copyResumedWithWidening = Boolean(copyCursor.widened && !copyCursor.restartFullCopy);
				}
				// For a proxied/indirect subscription: the relayed per-source resume cursor, used ONLY to arm the
				// leading-duplicate fast-skip (it does not move `startTime` — see the indirect block for why).
				let proxiedSkipCursor: number | undefined;
				logger.debug?.(
					'Starting time recorded in db',
					node.name,
					nodeId,
					databaseName,
					sequenceEntry?.seqId,
					'start time:',
					startTime,
					new Date(startTime)
				);
				if (connectedNode !== node) {
					// Indirect (proxied) subscription: this source node's writes reach us relayed through
					// `connectedNode`. The relayed per-source resume cursor lives in the proxy connection's seq
					// node-states, which are keyed by node *id* (see Table.ts `updateRecordedSequenceId`, which
					// builds `{ id, seqId, lastTxnTime }` and never sets a `name`).
					const connectedNodeId = auditStore && getIdOfRemoteNode(connectedNode.name, auditStore);
					// getSync via readDbisCursorSync: a get() Promise on a cache miss has no `.nodes`, silently
					// disarming the proxied leading-duplicate fast-skip (#399) and forcing the per-record walk.
					const proxySeqEntry = readDbisCursorSync(dbisDB, 'seq', connectedNodeId);
					for (const seqNode of proxySeqEntry?.nodes || []) {
						// Guard `nodeId !== undefined` first: if both `nodeId` and a malformed `seqNode.id` were
						// undefined the `===` would spuriously match an unrelated entry. (Arming is gated on a
						// defined nodeId downstream too, but match it here so intent is explicit.)
						const proxiedAppliedKey = Math.max(seqNode.seqId ?? 0, seqNode.originLogKey ?? 0);
						if (nodeId !== undefined && seqNode.id === nodeId && proxiedAppliedKey > 1) {
							// Arm the leading-duplicate fast-skip from this relayed cursor so the proxy's re-streamed
							// already-applied tail (the high-volume out-of-order re-delivery in #399) is dropped
							// cheaply at the receive layer instead of driving the core resequencing walk per record.
							// We deliberately do NOT raise `startTime` from this value: the relayed seqId is the proxy
							// connection's local time, which for an out-of-order source can sit ahead of what we have
							// actually applied for this source, so using it as the leader's resume lower bound could
							// skip un-applied writes. (Tightening the proxied resume start itself is #399 direction 1
							// and needs the `lastTxnTime` overlap as a data-loss floor.) The skip stays safe regardless
							// of this cursor's precision — it only ever elides a TRUE identity tie against the stored
							// record, so an imprecise cursor at worst skips nothing.
							proxiedSkipCursor = proxiedAppliedKey;
							logger.debug?.(
								'Proxied leading-dup-skip cursor from proxy node',
								connectedNode.name,
								node.name,
								proxiedSkipCursor
							);
						}
					}
				}
				requestedNodeNames.push(node.name);
				if (nodeId !== undefined) receivingDataFromNodeIds.push(nodeId);
				else if (auditStore) logger.warn('Starting subscription request from node', node, 'but no node id found');
				// if another node had previously acted as a proxy, it may not have the same sequence ids, but we can use the last
				// originating txn time, and sequence ids should always be higher than their originating txn time, and starting from them should overlap
				// a floor-only start is the proven one; a recorded transaction time above it would let the sender filter
				// what committed between them, the gap the floor exists to close
				if (
					!forceFullCopyOnWidening &&
					floorOnlyStart === undefined &&
					!floorBoundedStart &&
					lastTxnTimes.get(nodeId) > startTime
				) {
					startTime = lastTxnTimes.get(nodeId);
					logger.debug?.('Updating start time from more recent txn recorded', connectedNode.name, startTime);
				}
				if (
					!forceFullCopyOnWidening &&
					floorOnlyStart !== undefined &&
					startTime === floorOnlyStart &&
					nodeId !== undefined
				) {
					directFloorOnlyNodeId = nodeId;
					directFloorOnlyStart = startTime;
					directFloorOnlyGeneration = floorOnlyGeneration;
				}
				let cursorless = false;
				if (forceFullCopyOnWidening) {
					startTime = 0;
				} else if (startTime === 1) {
					// We resolved no resume cursor for this source (no direct seqId, no recorded lastTxnTime).
					// That means we have no proven baseline for it, so we must fully copy: a `Date.now() - 60000`
					// incremental start would silently claim "I already hold everything older than a minute" and
					// drop the un-acquired backlog. That assumption breaks when an initial copy never completed
					// (e.g. interrupted by restart churn) — the node then resumes from now-60s and permanently
					// loses the gap, even though it never lost the connection (harper-pro#426). A full copy is
					// idempotent, and the leader collapses redundant requests via the per-connection
					// min(startTime); the cost of an occasional extra copy is acceptable versus silent data loss.
					const legacyStartForTest = maybeLegacyCursorlessResumeStartForTest(node.isLeader);
					if (legacyStartForTest !== undefined) {
						startTime = legacyStartForTest;
						logger.warn?.(
							`HARPER_TEST_DISABLE_CURSORLESS_FULL_COPY: resuming database ${databaseName} from ${getNodeURL(node)} at ${new Date(startTime).toISOString()} with no resume cursor for this source`
						);
					} else {
						if (node.isLeader) {
							logger.warn?.(`Requesting full copy of database ${databaseName} from ${getNodeURL(node)}`);
						} else {
							logger.warn?.(
								`Requesting full copy of database ${databaseName} from ${getNodeURL(node)} (no resume cursor for this source)`
							);
						}
						startTime = 0; // use this to indicate that we want to fully copy
						cursorless = true;
					}
				}
				let shardingProjection = false;
				if (admittedLayout && restrictedOrigins) {
					const complete = (nodeId === undefined
						? undefined
						: dbisDB?.getSync([Symbol.for('shardingProjectionComplete'), nodeId])) as unknown as
						{ agreement: string; anchor: number } | undefined;
					const floor = shardingInitialFloor(databaseName, node.name);
					if (complete?.agreement === admittedLayout && floor !== undefined) {
						startTime = shardingRouteResumeStart(
							Math.min(floor, complete.anchor),
							Math.max(sequenceEntry?.seqId ?? 0, lastTxnTimes.get(nodeId) ?? 0),
							certifiesOriginFloors(),
							allNodes.find((state: any) => state.id === nodeId)
						);
					} else {
						startTime = 0;
						shardingProjection = true;
						projectionRequested = true;
					}
					// a projection persists no cursor, so one here predates the restriction and asks for a copy this node refuses
					if (copyCursor) {
						logger.warn?.(
							`Discarding the copy-resume cursor for ${node.name} on database ${databaseName}: this node owns sharding slots that peer cannot copy, so it resumes ${shardingProjection ? 'by projection' : 'from its floor'} instead`
						);
						copyCursor = undefined;
						if (nodeId !== undefined)
							Promise.resolve()
								.then(() => connectionSuperseded() || dbisDB?.remove?.([Symbol.for('copyCursor'), nodeId]))
								.catch((error) =>
									logger.warn?.(connectionId, 'could not remove the copy-resume cursor for', databaseName, error)
								);
					}
				}
				const ownedCopyPending =
					nodeId === undefined || copyCursor || restrictedOrigins
						? undefined
						: (dbisDB?.getSync([OWNED_COPY_PENDING, nodeId]) as { layout: string } | undefined);
				if (ownedCopyPending) {
					if (
						ownedCopyPending.layout === shardingLayout(databaseName) &&
						shardingCertificate(databaseName) !== ownedCopyPending.layout
					) {
						startTime = 0;
						cursorless = false;
						logger.warn?.(
							`Requesting full copy of database ${databaseName} from ${getNodeURL(node)}: its owned copy was not certified`
						);
					} else dbisDB.remove([OWNED_COPY_PENDING, nodeId]);
				}
				let copyResume;
				if (copyCursor && !shardingProjection) {
					startTime = 0; // request a copy; the cursor tells the leader where to resume
					if (!copyCursor.restartFullCopy) {
						copyResume = {
							copyStartTime: copyCursor.copyStartTime,
							currentTable: copyCursor.currentTable,
							afterKey: copyCursor.afterKey,
							copyOrder: copyCursor.copyOrder, // leader rejects the resume if this != its current COPY_ORDER_VERSION (#421)
						};
						logger.warn?.(
							`Resuming interrupted copy of database ${databaseName} from ${getNodeURL(node)} at table ${copyCursor.currentTable} after key ${copyCursor.afterKey}`
						);
					} else {
						logger.warn?.(
							`Restarting full copy of database ${databaseName} from ${getNodeURL(node)} because route coverage widened during an interrupted copy`
						);
					}
				}
				logger.trace?.(connectionId, 'defining subscription request', node.name, databaseName, new Date(startTime));
				// Arm the leading-duplicate fast-skip for this source node. Incoming records from this node with
				// version <= the arming cursor are the already-applied tail the leader re-streams on resume.
				//   - DIRECT resume → arm from `startTime` (the persisted direct cursor we asked to resume from).
				//   - PROXIED resume → arm from `proxiedSkipCursor` (the relayed per-source cursor; startTime is
				//     left conservative, so the skip absorbs the re-streamed tail #399 produces).
				// Only arm for a genuine incremental resume from a real prior cursor:
				//   - copyResume / startTime === 0  → a bulk copy re-streams in key order carrying original
				//     (possibly newest) versions, so "version <= cursor" is NOT a duplicate signal there.
				//   - no direct or proxied cursor / a fresh "now - 60s" start → no prior applied tail to dedupe.
				// Keyed by local node id so a proxied multi-node subscription gets an independent latch.
				// Branch on the connection type rather than falling back: a node that previously had a DIRECT
				// subscription leaves a persisted direct cursor (`hasPersistedResumeCursor`) on disk, so once it
				// fails over to a PROXIED subscription we must still arm from the live `proxiedSkipCursor` — a
				// fallback that preferred the stale direct `startTime` would dedupe against an old, narrower window.
				const leadingDupArmCursor =
					connectedNode === node
						? hasPersistedResumeCursor && startTime > 1
							? Math.max(sequenceEntry?.seqId ?? 0, startTime)
							: undefined
						: proxiedSkipCursor;
				if (nodeId !== undefined && !copyResume && leadingDupArmCursor !== undefined && leadingDupArmCursor > 1) {
					leadingDupCursorByNode.set(nodeId, leadingDupArmCursor);
					logger.debug?.(
						connectionId,
						'armed leading-duplicate fast-skip',
						node.name,
						nodeId,
						databaseName,
						connectedNode === node ? 'direct resume cursor' : 'proxied resume cursor',
						leadingDupArmCursor
					);
				} else if (nodeId !== undefined) {
					// Re-subscription without a resumable cursor (or a copy): clear any stale latch so we never
					// dedupe against an old window.
					leadingDupCursorByNode.delete(nodeId);
				}
				// a full copy's rows carry no audit entries either, so its request proves no prefix for anyone
				if (startTime === 0) requestIsCopy = true;
				// the zero has one cause, a source this node holds no position for: a sender whose log is
				// its whole history may answer from it; every other zero is owed its copy
				const asksLogAnswer =
					cursorless &&
					startTime === 0 &&
					!copyCursor &&
					!shardingProjection &&
					certifiesOriginFloors() &&
					peerSupportsLogAnswer(peerCapabilities);
				if (asksLogAnswer && node.name === remoteNodeName) logAnswerAskedOf = nodeId;
				return {
					name: node.name,
					replicateByDefault,
					tables: tableSubs, // omitted or included based on flag above
					startTime,
					isLeader: node.isLeader,
					endTime: node.endTime,
					shardingProjection,
					refusesCopies: restrictedOrigins,
					copyResume, // present only when resuming an interrupted bulk copy
					...(floorOnlyStart !== undefined && startTime === floorOnlyStart && { floorGeneration: floorOnlyGeneration }),
					// an older sender ignores it and filters its log by `startTime`
					...(ownLogResumeAfter !== undefined &&
						startTime > 1 &&
						!copyResume &&
						!shardingProjection && { resumeAfter: ownLogResumeAfter }),
					// carried on its own, so a copy the sender forces still honors it
					...(startCutoff !== undefined && { startCutoff }),
					...(asksLogAnswer && {
						noCursor: true,
						wholeOrigins: wholeOriginsOrNone(auditStore, dbisDB),
						generation: getDatabaseGeneration(auditStore)?.id,
					}),
				};
			});
		if (
			!subscriptionRequestSent &&
			!requestIsCopy &&
			directFloorOnlyNodeId !== undefined &&
			directFloorOnlyStart !== undefined &&
			!partialMarked.has(directFloorOnlyNodeId) &&
			!pendingRouteState.hasPendingPartialHistory(directFloorOnlyNodeId)
		) {
			pendingRouteState.certifiedFrom(directFloorOnlyNodeId, directFloorOnlyStart, directFloorOnlyGeneration);
			optimisticCertifiedOrigins.set(directFloorOnlyNodeId, {
				start: directFloorOnlyStart,
				generation: directFloorOnlyGeneration,
			});
		}
		let requestedOwnOrigin: number | undefined;
		if (
			nodeSubscriptions?.length &&
			!restrictedOrigins &&
			peerCapabilitiesLearned &&
			peerSupportsOwnOriginRecovery(peerCapabilities)
		) {
			let recovery: ReturnType<typeof recoveryRangeFor>;
			try {
				recovery = recoveryRangeFor(dbisDB, remoteNodeName);
			} catch (error) {
				logger.warn?.(connectionId, 'could not read the own-origin recovery epoch for', databaseName, error);
				askOwnOriginAgain();
			}
			if (recovery) {
				const connected = nodeSubscriptions[0];
				nodeSubscriptions.push({
					name: getThisNodeName(),
					replicateByDefault: connected.replicateByDefault,
					tables: connected.tables,
					startTime: recovery.startTime,
					endTime: recovery.endTime,
					ownOriginRecovery: true,
				});
				requestedOwnOrigin = recovery.endTime;
			}
		}
		let excluded: string[];
		// Build the excluded-origins list for this subscription: our own log, plus the origins the main
		// thread determined we receive directly with full coverage (subscriptionManager's
		// computeExclusionOrigins, carried on the subscribe-to-node payload). This worker must not decide
		// from hdb_nodes rows itself: the advertised sendsTo is not the effective receive decision, which
		// needs the config routes only the main thread has (harper-pro#498). With no set supplied we
		// exclude nothing beyond ourselves: redundant relay delivery is recoverable, a wrong exclusion
		// silently drops the origin's records.
		if (nodeSubscriptions && !restrictedOrigins) {
			const exclusionOrigins: string[] = options.connection?.exclusionOrigins || [];
			excluded = [...new Set([getThisNodeName(), ...exclusionOrigins])].filter(
				(nodeName) => nodeName && !nodeSubscriptions.some((subscription) => nodeName === subscription.name)
			);
		}

		if (nodeSubscriptions) {
			logger.debug?.(connectionId, 'sending subscription request', nodeSubscriptions, dbisDB?.path);
			clearTimeout(delayedClose);
			if (nodeSubscriptions.length > 0) {
				const requestId = peerSupportsSubscriptionSetupAck ? ++nextSubscriptionSetupRequestId : undefined;
				const originCursors = currentOriginCursorVector(true);
				logger.debug?.(connectionId, 'per-origin resume cursors', originCursors);
				// a downgraded peer sends no update to carry a revocation, so the marks ride one of this node's own
				flushRouteState();
				ws.send(
					encode(
						originCursors
							? [SUBSCRIPTION_REQUEST, nodeSubscriptions, excluded, requestId, originCursors]
							: [SUBSCRIPTION_REQUEST, nodeSubscriptions, excluded, requestId]
					)
				);
				subscriptionRequestSent = true;
				// ws drops a send on a closing socket without throwing, while frames already received still arrive
				if (ws.readyState === WebSocket.OPEN) foldSentRequestScope(nodeSubscriptions);
				// Start a fresh request -> first application-response window on every non-empty request. This is
				// intentionally after send(): a synchronous send failure must not leave an orphaned timer.
				if (requestId === undefined) {
					pendingSubscriptionSetupRequestId = undefined;
					subscriptionSetupWatchdog?.stop();
				} else {
					pendingSubscriptionSetupRequestId = requestId;
					subscriptionSetupWatchdog?.arm();
				}
				// Track the excluded list we just sent. While the peer returns our own writes, our origin counts as
				// already excluded, so an exclusion update does not cut that range short.
				lastSentExcludedNodes = excluded ? [...excluded] : [];
				if (requestedOwnOrigin !== undefined) {
					lastSentExcludedNodes.push(getThisNodeName());
					ownOriginPass = { skipsBefore: ownOriginFrameSkips };
					clearTimeout(ownOriginRetryTimer);
					ownOriginRetryTimer = undefined;
				}
				ownOriginRecoveryRequested = requestedOwnOrigin;
				ownOriginRecoveryRequestId = requestId;
			} else {
				ownOriginRecoveryRequested = undefined;
				pendingSubscriptionSetupRequestId = undefined;
				subscriptionSetupWatchdog?.stop();
				// no nodes means we are unsubscribing/disconnecting
				// don't immediately close the connection, but wait a bit to see if we get any messages, since opening new connections is a bit expensive
				const scheduleClose = () => {
					const scheduled = performance.now();
					delayedClose = setTimeout(() => {
						// if we have not received any messages in a while, we can close the connection
						if (lastMessageTime <= scheduled)
							// Only finish (no reconnect) when the local database is genuinely gone; an empty
							// subscription while the database is still present is spurious (e.g. a #470 filter
							// misread for a still-desired peer) and must self-heal. See
							// shouldFinishEmptySubscriptionClose.
							close(
								1008,
								'Connection has no subscriptions and is no longer used',
								shouldFinishEmptySubscriptionClose(getDatabases()?.[databaseName] != null)
							);
						else scheduleClose();
					}, DELAY_CLOSE_TIME).unref();
				};
				scheduleClose();
			}
		}
	}

	function getResidence(residencyId, table) {
		if (!residencyId) return;
		let residency = residencyMap[residencyId];
		if (!residency) {
			residency = table.getResidencyRecord(residencyId);
			residencyMap[residencyId] = residency;
			// TODO: Send the residency record
		}
		return residency;
	}

	function hasResidencySchemaAuthority(targetDatabase: string): boolean {
		try {
			authorizeResidencySchema(targetDatabase);
			return true;
		} catch {
			return false;
		}
	}
	function authorizeResidencySchema(targetDatabase: string): boolean {
		if (!residencyIdentityBound)
			throw new Error('Sharding metadata requires an authenticated or configured node identity');
		if (databaseName && databaseName !== 'system' && databaseName !== targetDatabase)
			throw new Error('Sharding metadata does not belong to an authorized database frame');
		const superUser = authorization?.role?.permission?.super_user;
		if (!hasReplicationPrincipal(authorization))
			throw new Error('Only an authorized replication peer may declare sharding policies');
		const subscription = options.connection?.nodeSubscriptions?.[0];
		const configuredRoute = Array.from(iterateRoutes(options)).find((route) => route.name === remoteNodeName);
		const route = subscription?.configRouteReplicates ?? configuredRoute?.replicates;
		const selective = isExplicitDatabaseSubscription(
			subscription?.subscriptions ?? configuredRoute?.subscription,
			targetDatabase
		);
		// A peer's hdb_nodes grant describes its sends; a local configured route describes our receives.
		const grant = authorization?.replicates;
		const receives =
			route === undefined
				? superUser ||
					(typeof grant === 'object'
						? grant?.sends || routeEntriesIncludePeer(grant.sendsTo, getThisNodeName(), targetDatabase)
						: !!grant)
				: selective ||
					(typeof route === 'object'
						? route.receives || routeEntriesIncludePeer(route.receivesFrom, remoteNodeName, targetDatabase)
						: route);
		if (!checkDatabaseAccess(targetDatabase) || !receives) {
			throw new Error('The receive route does not authorize this sharded database');
		}
		return true;
	}

	function checkDatabaseAccess(databaseName: string) {
		if (
			enabledDatabases &&
			enabledDatabases != '*' &&
			!enabledDatabases[databaseName] &&
			!enabledDatabases.includes?.(databaseName) &&
			!enabledDatabases.some?.((dbConfig) => dbConfig.name === databaseName)
		) {
			return false;
		}
		return true;
	}
	function setDatabase(databaseName) {
		if (!checkDatabaseAccess(databaseName)) {
			throw new Error(`Access to database "${databaseName}" is not permitted`);
		}
		// unbound first: a handshake has no positions yet, so retiring a closed cached queue must not close it
		const cached = tableSubscriptionToReplicator;
		tableSubscriptionToReplicator = undefined;
		tableSubscriptionToReplicator =
			cachedDatabaseSubscription(cached, databaseName, dbSubscriptions) ??
			registeredDatabaseSubscription(databaseName, dbSubscriptions);
		if (!tableSubscriptionToReplicator) {
			logger.warn?.(`No database named "${databaseName}" was declared and registered`);
		}
		auditStore = tableSubscriptionToReplicator?.auditStore;
		if (!tables) tables = getDatabases()?.[databaseName];

		const thisNodeName = getThisNodeName();
		if (thisNodeName === remoteNodeName) {
			if (!thisNodeName) throw new Error('Node name not defined');
			else throw new Error('Should not connect to self: ' + thisNodeName);
		}
		sendNodeDBName(thisNodeName, databaseName);
		return true;
	}
	// The table definitions a peer may learn from this node. A non-replicating table is never among
	// them: the frame cannot carry the flag, so the peer would materialize a replicated-by-default
	// twin of it. `subscribed` further scopes them where a subscription does.
	function tableDefinitionsForPeer(databaseName: string, subscribed?: (tableName: string) => boolean) {
		const database = getDatabases()?.[databaseName];
		const definitions = [];
		for (const tableName in database) {
			const table = database[tableName];
			// A non-table property on the map has no `attributes` to read below, and reads as replicating.
			if (!table?.attributes) continue;
			if (!tableReplicates(table) || (subscribed && !subscribed(tableName))) continue;
			definitions.push({
				table: tableName,
				schemaDefined: table.schemaDefined,
				...catalogExpiration(table),
				...(peerSupportsResidencySlots(peerCapabilities) && table.residency ? { residency: table.residency } : {}),
				attributes: table.attributes.map((attr) => ({
					name: attr.name,
					type: attr.type,
					isPrimaryKey: attr.isPrimaryKey,
					...(table.residency ? { indexed: attr.indexed } : {}),
				})),
			});
		}
		return definitions;
	}
	function sendNodeDBName(thisNodeName, databaseName) {
		const tableDefinitions = tableDefinitionsForPeer(databaseName);
		logger.trace?.('Sending database info for node', thisNodeName, 'database name', databaseName);
		// Test-only: a pre-#646 peer that sends no capability element, and a peer speaking a frame code this
		// build does not know.
		if (TEST_OMIT_CAPABILITIES) ws.send(encode([NODE_NAME, thisNodeName, databaseName, tableDefinitions]));
		else
			ws.send(
				encode([
					NODE_NAME,
					thisNodeName,
					databaseName,
					tableDefinitions,
					{
						...getLocalCapabilities(auditStore ?? getDatabaseStores().auditStore),
						acceptBlobCodecs: acceptedBlobCodecs(),
					},
					{
						shardsDigest: residencyConfigurationDigest(),
						shard: env.get('replication_shard') ?? null,
						shardingCertificate: shardingSourceCertificate(databaseName),
						shardingStarts: shardingOriginStarts(databaseName),
					},
				])
			);
		if (TEST_UNKNOWN_COMMAND_VALID) ws.send(encode([TEST_UNKNOWN_COMMAND_CODE]));
		sendRecordLockHomesDigestFrame();
	}
	/**
	 * This connection's database's digest, not part of `getLocalCapabilities` (per-database capabilities
	 * resolved at handshake — harper-pro#825, RECORD_LOCK_HOMES_DESIGN.md §6): the active
	 * generation digest travels on its own, from whatever this node's transport cache currently holds.
	 * No-op with the feature off or before this node has an active generation — the peer's fail-closed
	 * default already covers "no digest received."
	 */
	function sendRecordLockHomesDigestFrame() {
		if (!CLUSTER_RECORD_LOCKS_ENABLED || wsClosed) return;
		// Sender-side gating discipline (DESIGN.md, "Sender-side gating discipline"): do not emit a
		// frame the peer has not advertised support for.
		if (!(peerCapabilitiesLearned && peerSupportsRecordLocks(peerCapabilities))) return;
		if (!unregisterHomesDigestAnnouncer && typeof databaseName === 'string')
			unregisterHomesDigestAnnouncer = registerHomesDigestAnnouncer(databaseName, sendRecordLockHomesDigestFrame);
		const digest = currentHomesDigest(databaseName);
		if (digest && ws.readyState === WebSocket.OPEN) ws.send(encode([RECORD_LOCK_HOMES_DIGEST, digest, databaseName]));
	}
	function sendDBSchema(databaseName, subscriptionSetupRequestId?) {
		const database = getDatabases()?.[databaseName];
		const tableDefinitions = tableDefinitionsForPeer(databaseName, tableSentToPeer);
		// The stamp rides only the DB_SCHEMA frame, not the shared NODE_NAME[3] definitions, so it is
		// attached here rather than inside `tableDefinitionsForPeer`.
		for (const definition of tableDefinitions)
			definition.createdTime = advertisedCreatedTime(database[definition.table]);
		// Sender-side gating discipline: the marker list goes only to a peer that reads it.
		const dropMarkers =
			peerCapabilitiesLearned && peerSupportsTableLifecycle(peerCapabilities)
				? getTableDrops(databaseName)
						.filter((marker) => tableSentToPeer(marker.table))
						// a receiver keeps the first MAX_DROP_MARKERS_PER_FRAME: a live table's own drop first, since a node's
						// position ids name it, then the newest, the ones a peer most likely missed
						.sort(
							(a, b) =>
								Number(Boolean(database?.[b.table])) - Number(Boolean(database?.[a.table])) ||
								b.droppedTime - a.droppedTime
						)
						.slice(0, MAX_DROP_MARKERS_PER_FRAME)
				: [];
		const frame: any[] = [DB_SCHEMA, tableDefinitions, databaseName, subscriptionSetupRequestId];
		const snapshot = peerSupportsResidencySlots(peerCapabilities) && readResidencyMap(databaseName);
		if (dropMarkers.length || snapshot) frame[4] = dropMarkers;
		if (snapshot) frame[5] = { shardsDigest: residencyConfigurationDigest(), snapshot };
		ws.send(encode(frame));
		if (snapshot) sentResidencyMaps.set(databaseName, snapshot.digest);
	}
	function tableSentToPeer(tableName: string): boolean {
		return (
			!activeNodeSubscriptions ||
			activeNodeSubscriptions.some((node) =>
				node.replicateByDefault ? !node.tables.includes(tableName) : node.tables.includes(tableName)
			)
		);
	}
	function excludedTablesFromPeer(forDatabase: string): Set<string> | null {
		const firstNode = options.connection?.nodeSubscriptions?.[0];
		const receivesFromEntries =
			firstNode?.routeReplicates?.receivesFrom ??
			(authorization?.replicates && typeof authorization.replicates === 'object'
				? authorization.replicates.receivesFrom
				: undefined);
		return getExcludedTablesForRouteEntries(receivesFromEntries, remoteNodeName, forDatabase) ?? null;
	}
	const pendingSchemaResends = new Set<string>();
	/** One re-announce per database per tick, however many markers a frame taught this node. */
	function scheduleSchemaResend(database: string) {
		if (pendingSchemaResends.size === 0)
			setImmediate(() => {
				const databasesToSend = [...pendingSchemaResends];
				pendingSchemaResends.clear();
				if (wsClosed) return;
				try {
					for (const db of databasesToSend) sendDBSchema(db);
				} catch (error) {
					// the reconnect's handshake re-announces every marker
					logger.error?.(connectionId, 'Could not re-announce a schema after a drop marker', error);
					close(1011, 'schema re-announce failed');
				}
			});
		pendingSchemaResends.add(database);
	}
	/**
	 * Core decides each drop under its catalog lock (`replication/DESIGN.md` item 28). A failed drop rethrows, closing the
	 * connection, so the frame is re-delivered rather than its definitions merging into the stale store.
	 */
	async function applyPeerDropMarkers(
		schemaDatabaseName: string,
		markers: Array<{ table: string; droppedTime: number }>,
		definitions: Array<{ table: string; createdTime?: unknown }>
	) {
		for (const { table: tableName, droppedTime } of markers) {
			if (connectionSuperseded()) return;
			const localTable = databases[schemaDatabaseName]?.[tableName];
			if (!localTable) {
				recordTableDrop(schemaDatabaseName, tableName, droppedTime);
				continue;
			}
			if (tableReplicates(localTable) && catalogCreatedTime(localTable) === undefined) {
				await adoptPreStampGeneration(schemaDatabaseName, localTable, droppedTime, definitions);
				if (connectionSuperseded()) return;
			}
			try {
				if (await localTable.dropTable({ peer: true, droppedTime }))
					logger.warn?.(
						connectionId,
						`Dropped ${schemaDatabaseName}.${tableName}: a drop relayed by ${remoteNodeName} postdates this generation, which missed it`
					);
			} catch (error) {
				logger.error?.(
					connectionId,
					`Could not drop ${schemaDatabaseName}.${tableName} for a peer's drop marker`,
					error
				);
				try {
					recordTableDrop(schemaDatabaseName, tableName, droppedTime);
				} catch (recordError) {
					logger.error?.(connectionId, `Could not record the drop of ${schemaDatabaseName}.${tableName}`, recordError);
				}
				throw error;
			}
		}
	}
	/**
	 * Upgrade-only, for a table created on a build that stored no stamp, against a drop older than its `createdBefore`:
	 * one holding no row older than the drop is stamped newer when the frame carries the peer's newer definition or it
	 * holds a row written after the drop.
	 */
	async function adoptPreStampGeneration(
		schemaDatabaseName: string,
		localTable: any,
		droppedTime: number,
		definitions: Array<{ table: string; createdTime?: unknown }>
	) {
		// created before a drop recorded after its bound: core retires it
		const createdBefore = catalogCreatedBefore(localTable);
		if (createdBefore !== undefined && droppedTime > createdBefore) return;
		const rows = await rowsAround(localTable, droppedTime, connectionSuperseded);
		if (!rows || rows.older) return;
		const definitionStamp = definitions.find((definition) => definition.table === localTable.tableName)?.createdTime;
		const peerStamp =
			typeof definitionStamp === 'number' && !isDeadGeneration(definitionStamp, droppedTime)
				? definitionStamp
				: undefined;
		if (peerStamp === undefined && !rows.newer) return;
		if (connectionSuperseded()) return;
		const createdTime = peerStamp ?? tableLifecycleTime(droppedTime);
		if (stampTableCreatedTime(localTable, createdTime)) {
			logger.warn?.(
				connectionId,
				`Stamped ${schemaDatabaseName}.${localTable.tableName} as a generation newer than the drop ${remoteNodeName} relays: it was created on a build that kept no stamp and holds no row older than the drop`
			);
			broadcast({
				type: TABLE_STAMPED,
				databaseName: schemaDatabaseName,
				tableName: localTable.tableName,
				createdTime,
			}).catch((error) =>
				// an unhandled rejection would surface far from here; the stamp on this thread stands either way
				logger.warn?.(connectionId, 'could not tell the other threads about the table stamp', error)
			);
		}
	}
	/** A peer's marker for a definition, while its database is not open here to record it in. */
	function frameRetires(markers: Array<{ table: string; droppedTime: number }>, definition: any) {
		const marker = markers.find((candidate) => candidate.table === definition.table);
		return marker !== undefined && isDeadGeneration(definition.createdTime, marker.droppedTime);
	}
	function refuseDeadDefinition(
		schemaDatabaseName: string,
		definition: { table: string; createdTime?: unknown },
		frame: string
	) {
		logger.warn?.(
			connectionId,
			`Refusing ${frame} for ${schemaDatabaseName}.${definition.table} from ${remoteNodeName}: its generation (created ${definition.createdTime ?? 'before stamps'}) predates a drop of that table`
		);
	}
	blobsTimer = setInterval(
		() => {
			const now = Date.now();
			// Discount the time spent in the *current* (not-yet-ended) back-pressure pause: a pause can outlast
			// blobTimeout, and this sweep fires independently of the pause, so without crediting the ongoing
			// pause it would destroy a healthy stream mid-pause before `removePauseReason` ever runs (harper-pro
			// #368). Shifting `lastChunk` forward by the ongoing pause duration here mirrors the permanent shift
			// `removePauseReason` applies on resume.
			const ongoingPauseMs = pauseReasons > 0 ? now - pauseStartTime : 0;
			for (const [blobId, stream] of blobsInFlight) {
				if (isBlobStreamTimedOut(stream.lastChunk + ongoingPauseMs, blobTimeout, now)) {
					logger.warn?.(
						`Timeout waiting for blob stream to finish ${blobId} for record ${stream.recordId ?? 'unknown'} from ${remoteNodeName}`
					);
					blobsInFlight.delete(blobId);
					orphanedBlobs.forget(blobId);
					unregisterBlobReceiveInFlight(stream.fileId ?? blobId, auditStore?.rootStore);
					stream.destroy(new Error(`Timeout waiting for blob stream in replication from ${remoteNodeName}`));
				}
			}
			for (const [streamKey, skippedAt] of skippedBlobIds) {
				if (skippedAt + blobTimeout <= now) skippedBlobIds.delete(streamKey);
			}
			for (const [streamKey, { at }] of tiedLogBlobAliases) {
				if (at + blobTimeout <= now) tiedLogBlobAliases.delete(streamKey);
			}
			orphanedBlobs.expireReclaimed(now - blobTimeout);
			// Sweep more often than the idle threshold: with the interval coupled to blobTimeout (900s
			// default), an orphaned stream could hold its buffered chunks for up to 2x blobTimeout.
		},
		Math.max(Math.min(blobTimeout > 0 ? blobTimeout : 900000, 60000), 1000)
	).unref();

	let nextId = 1;
	function sendOperation(operation, timeoutMs?: number): Promise<any> {
		const requestId = nextId++;
		return new Promise((resolve, reject) => {
			// Retire the entry ourselves: a peer that never answers must not pin it (and the caller) for
			// the life of the socket.
			const timer = timeoutMs
				? setTimeout(() => {
						if (awaitingResponse.delete(requestId))
							reject(new Error(`${operation.operation} to ${remoteNodeName} did not answer within ${timeoutMs}ms`));
					}, timeoutMs).unref()
				: undefined;
			awaitingResponse.set(requestId, {
				resolve(result) {
					clearTimeout(timer);
					resolve(result);
				},
				reject(error) {
					clearTimeout(timer);
					reject(error);
				},
			});
			try {
				if (wsClosed) throw new Error('Connection closed before operation request');
				ws.send(encode([OPERATION_REQUEST, { ...operation, requestId }]));
			} catch (error) {
				awaitingResponse.delete(requestId);
				clearTimeout(timer);
				reject(error);
			}
		});
	}
	if (typeof authorization?.then === 'function') {
		let authorizationResolved = false;
		messageProcessing = Promise.resolve(authorization)
			.then((principal) => {
				if (connectionSuperseded()) {
					wsClosed = true;
					return;
				}
				authorization = principal;
				authorizationResolved = true;
				checkAuthorization();
			})
			.catch((error) => {
				if (connectionSuperseded()) {
					wsClosed = true;
					return;
				}
				if (authorizationResolved) {
					closeOnDatabaseSetupError(error);
					return;
				}
				const [code, reason] = authorizationFailureClose(error);
				rejectAuthorization(reason, code);
				logger.error?.(connectionId, 'Authorization failed', error);
			});
	} else checkAuthorization();
	return {
		end() {
			// cleanup
			if (auditSubscription) auditSubscription.emit('close');
		},
		// Full teardown for a session whose socket is being replaced without a delivered 'close'
		// (forceReconnect on an open-but-wedged socket). See retireInstance.
		retire(reason?: string) {
			retireInstance(undefined, reason);
		},
		blobGapStateForTest() {
			return { hasBlobGap, outstandingBlobs: outstandingBlobsToFinish.length };
		},
		getRecord(request) {
			// send a request for a specific record
			const requestId = nextId++;
			return new Promise((resolve, reject) => {
				// a retired instance has already rejected its pending requests; ws drops a send on a closing socket
				if (wsClosed) return reject(new Error('Replication connection closed before the record request was sent'));
				let tableId = request.table.tableId;
				if (request.blobRepairOnly) {
					// Repair shares the subscription stream's decoder namespace: use the peer's id, not ours. Until
					// a frame of the table has arrived on this socket (a quiet table after a reconnect) there is
					// none, so ask under this node's id: the responder answers only when that is its own id for
					// the same table, and announces the structure first, so the answer decodes like a retrieval.
					// Only while that id is free here: a slot already holding a structure (a refused generation
					// of this table, or another table) would be overwritten by that announcement.
					const peerTableId = Object.keys(tableDecoders).find(
						(id) => tableDecoders[id]?.name === request.table.tableName && !peerGenerationRefused(tableDecoders[id])
					);
					if (peerTableId !== undefined) tableId = Number(peerTableId);
					else if (tableDecoders[tableId])
						return reject(
							new Error(
								`No subscription decoder for ${request.table.tableName} from ${remoteNodeName}, and this node's id ${tableId} already names another structure on the socket`
							)
						);
				}
				const message = [GET_RECORD, requestId, tableId, request.id, request.table.tableName];
				ws.send(encode(message));
				lastMessageTime = performance.now();
				// The caller stops waiting, and the entry turns drain-only: a late answer is saved fresh, never in
				// place (an in-place write would hold the file's lock against the next donor).
				let timer: ReturnType<typeof setTimeout> | undefined;
				if (request.timeoutMs) {
					const sentAt = performance.now();
					const expire = () => {
						// Frames this node has received but not yet processed may hold the answer: the deadline is
						// the peer's, not this node's backlog. Bounded, so a busy link cannot hold a silent peer forever.
						if (
							receiveQueue.queuedFrames > 0 &&
							performance.now() - sentAt < request.timeoutMs * REPAIR_FETCH_BACKLOG_GRACE
						) {
							timer = setTimeout(expire, request.timeoutMs).unref();
							return;
						}
						if (awaitingResponse.has(requestId)) {
							// Only what the drain needs, not the request and its repair targets.
							awaitingResponse.set(requestId, { drainOnly: true, tableId, key: request.id, table: request.table });
							drainOnlyRequests.push(requestId);
							if (drainOnlyRequests.length > MAX_DRAIN_ONLY_REQUESTS)
								awaitingResponse.delete(drainOnlyRequests.shift());
						}
						reject(
							Object.assign(
								new Error(`${remoteNodeName} did not answer record ${request.id} within ${request.timeoutMs} ms`),
								{ timedOut: true }
							)
						);
					};
					timer = setTimeout(expire, request.timeoutMs).unref();
				}
				awaitingResponse.set(requestId, {
					tableId,
					key: request.id,
					table: request.table,
					repair: request.blobRepairOnly && request.repairTargets ? request : undefined,
					resolve(entry) {
						const { table, entry: existingEntry, blobRepairOnly, repairTargets } = request;
						if (timer) clearTimeout(timer);
						// we can immediately resolve this because the data is available.
						resolve(entry);
						if (blobRepairOnly || !entry) return Promise.resolve(Boolean(blobRepairOnly) && !repairTargets);
						return new Promise<boolean>((kept) => kept(table._storeReplica(existingEntry, entry))).catch((error) => {
							logger.warn?.(connectionId, 'Could not keep a replica of', request.id, 'from', remoteNodeName, error);
							return false;
						});
					},
					reject: timer
						? (error) => {
								clearTimeout(timer);
								reject(error);
							}
						: reject,
				});
			});
		},
		/**
		 * Send an operation request to the remote node, returning a promise for the result
		 * @param operation
		 */
		sendOperation,
	};

	function checkExcessMessageSize(messageSize) {
		if (exceedsMaxPayload(messageSize)) {
			const { emit, suppressedCount } = decideThrottledWarn(oversizedSendWarnThrottle, Date.now());
			if (emit)
				logger.error?.(
					connectionId,
					'Message too large to send, size:',
					messageSize,
					'remote node:',
					remoteNodeName,
					'database:',
					databaseName,
					suppressedCount ? `(${suppressedCount} suppressed)` : ''
				);
			return true;
		}
	}
	// Check the attributes in the msg vs the table and if they dont match call ensureTable to create them
	function ensureTableIfChanged(tableDefinition: any, existingTable: any) {
		if (tableDefinition.residency || existingTable?.residency) authorizeResidencySchema(tableDefinition.database);
		try {
			return updateTableDefinition(tableDefinition, existingTable);
		} catch (error) {
			if (
				!connectionSuperseded() &&
				error.code !== 'DATABASE_SHARDING_HELD' &&
				!(error instanceof TableGenerationDroppedError) &&
				(tableDefinition.residency || existingTable?.residency)
			)
				recordResidencyPolicyAgreement(tableDefinition.database, remoteNodeName, error);
			throw error;
		}
	}
	function updateTableDefinition(tableDefinition: any, existingTable: any) {
		if (existingTable && !tableReplicates(existingTable)) return existingTable;
		if (!existingTable) existingTable = {};
		const wasSchemaDefined = existingTable.schemaDefined;
		let hasChanges = false;
		if (
			existingTable.residency &&
			tableDefinition.residency === undefined &&
			peerSupportsResidencySlots(peerCapabilities)
		)
			throw new Error(`Missing sharding policy for ${tableDefinition.database}.${tableDefinition.table}`);
		if (tableDefinition.residency !== undefined) {
			if (wasSchemaDefined && !existingTable.residency)
				throw new Error(
					`Local schema does not declare sharding for ${tableDefinition.database}.${tableDefinition.table}`
				);
			if (existingTable.residency && !sameResidencyPolicy(existingTable.residency, tableDefinition.residency))
				throw new Error(`Conflicting sharding policy for ${tableDefinition.database}.${tableDefinition.table}`);
			if (!existingTable.residency) hasChanges = true;
		}
		const schemaDefined = tableDefinition.schemaDefined;
		const attributes = existingTable.attributes?.slice() || [];
		for (let i = 0; i < tableDefinition.attributes?.length; i++) {
			const ensureAttribute = tableDefinition.attributes[i];
			const existingAttribute = attributes.find((attr) => attr.name === ensureAttribute.name);
			if (!existingAttribute || existingAttribute.type !== ensureAttribute.type) {
				// a difference in the attribute definitions was found
				if (wasSchemaDefined) {
					// if the schema is defined, we will not change, we will honor our local definition, as it is just going to cause a battle between nodes if there are differences that we try to propagate
					logger.error?.(
						`Schema for '${databaseName}.${tableDefinition.table}' is defined locally, but attribute '${ensureAttribute.name}: ${ensureAttribute.type}' from '${
							remoteNodeName
						}' does not match local attribute ${existingAttribute ? "'" + existingAttribute.name + ': ' + existingAttribute.type + "'" : 'which does not exist'}`
					);
				} else {
					hasChanges = true;
					if (!schemaDefined) ensureAttribute.indexed = true; // if it is a dynamic schema, we need to index (all) the attributes
					if (existingAttribute) attributes[attributes.indexOf(existingAttribute)] = ensureAttribute;
					else attributes.push(ensureAttribute);
				}
			}
		}
		if (hasChanges) {
			logger.debug?.('(Re)creating', tableDefinition);
			return ensureTable({
				table: tableDefinition.table,
				database: tableDefinition.database,
				schemaDefined: tableDefinition.schemaDefined,
				...existingTable,
				// keep after the spread — a live Table's own attributes/origin/createdTime would otherwise override
				// the merge; the stamp only matters on a create, where there is no live Table to spread
				attributes,
				residency: tableDefinition.residency ?? existingTable.residency,
				origin: 'cluster',
				createdTime: typeof tableDefinition.createdTime === 'number' ? tableDefinition.createdTime : undefined,
				// like the stamp, these only take effect on a create
				expiration: peerTableSeconds(tableDefinition.expiration),
				eviction: peerTableSeconds(tableDefinition.eviction),
			});
		}
		return existingTable;
	}
}
