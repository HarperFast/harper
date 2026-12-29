import { shardingFailoverShard, shardingPeerCanRelay, recordShardingWait, shardingLayout } from './shardingRecovery.ts';
import { anchorResidencySender } from './residencyTopology.ts';
/**
 * This module is responsible for managing the subscriptions for replication. It determines the connections and
 * subscriptions that are needed and delegates them to the available threads. It also manages when connections are
 * lost and delegating subscriptions through other nodes
 */
import { getDatabases } from '../../resources/databases.ts';
import { transaction } from '../../resources/transaction.ts';
import {
	onMessageByType,
	whenThreadsStarted,
	getWorkerCount,
	sinceLastWorkerReport,
	workerMembershipGeneration,
	recycleWorker,
	canRecycleWorker,
	lastingRecycleRefusal,
} from '../../server/threads/manageThreads.js';
import { collectRecordLockStatus } from './recordLockTransport.ts';
import {
	isWorkerSilent,
	replicationWorkers,
	WORKER_RECYCLE_SILENCE_MS,
	WORKER_SILENCE_THRESHOLD_MS,
} from './replicationWorkers.ts';
import { activeWorkerPools, isWorkerPoolActive } from '../../server/threads/workerPools.ts';
import { setSessionHolderReader } from './recordLockRpc.ts';
import { onWorkerResumed } from './resumeFence.ts';
import { lastTimeInAuditStore } from '../../resources/nodeIdMapping.ts';
import {
	markOwnOriginRecoveryFailed,
	openOwnOriginRecoveryEpoch,
	sameBootAsPreviousStart,
	type StartContinuity,
	startDurableFloorSampler,
} from './ownOriginRecovery.ts';
import { clearSyncFailureMarker, readBootId, readSyncFailureMarker, watchLogSyncFailures } from './bootIdentity.ts';
import {
	subscribeToNode,
	urlToNodeName,
	forEachReplicatedDatabase,
	unsubscribeFromNode,
	forceReconnectToNode,
	getSubscriptionConnectionKey,
	updateExclusionOrigins,
} from './replicator.ts';
import { getThisNodeName, getThisNodeUrl } from '../../server/nodeName.ts';
import { isMainThread, parentPort } from 'worker_threads';
import {
	subscribeToNodeUpdates,
	getHDBNodeTable,
	iterateRoutes,
	shouldReplicateFromNode,
	qualifiesForMultiHopExclusion,
	getExcludedTablesForRouteEntries,
	getReplicationSharedStatus,
	clearReplicationSharedStatus,
	type Route,
	getNodeURL,
	selfNodeReplicates,
	ownWriteRecipientNames,
} from './knownNodes.ts';
import { resetReplicationSharedStatus } from './sharedStatusSlots.ts';
import { isExplicitDatabaseSubscription, isReplicatedDatabase } from './replicatedDatabases.ts';
import { ownPrivateUrls, samePrivateUrls } from './privatePaths.ts';
import {
	RECEIVING_STATUS_POSITION,
	RECEIVING_STATUS_RECEIVING,
	RECEIVED_TIME_POSITION,
	RECEIVED_VERSION_POSITION,
	LATENCY_POSITION,
	BACK_PRESSURE_RATIO_POSITION,
	deriveConnectionTruth,
	formatTruthSnapshot,
	stampWorkerExitDown,
	describeRefusedWorkerExitStamp,
	WORKER_STALLED_ERROR_CODE,
	classifyFire,
	recordFire,
	formatFireClassification,
	type ConnectionTruth,
	type FireMechanism,
	AUTH_RETRY_MAX_MS,
} from './replicationConnection.ts';
import * as logger from '../../utility/logging/harper_logger.js';
import { createBackoff, type Backoff } from './backoff.ts';
import cloneDeep from 'lodash/cloneDeep.js';
import * as env from '../../utility/environment/environmentManager.js';
import { CONFIG_PARAMS, THREAD_TYPES } from '../../utility/hdbTerms.ts';
import { X509Certificate } from 'crypto';
import minimist from 'minimist';
const cliArgs = minimist(process.argv);

type SelfCatchupNode = {
	replicateByDefault?: boolean;
	name?: string;
	startTime: number;
	endTime: number;
	replicates: true;
};

type ConnectedWorkerStatus = {
	worker: any;
	connected?: boolean;
	latency?: number;
	// BACK_PRESSURE_RATIO_POSITION (harper-pro#431), copied off shared memory by the reconcile so the
	// orchestrator has it without an IPC round trip. Nothing here routes on it; adaptive routing (W5/#218)
	// will. Named for its unit because cluster_status publishes the same slot as `backPressurePercent`.
	backPressureRatio?: number;
	// Per-socket protocol metadata from the owning worker, with its fence. See applyConnectionMetadata.
	peerCapabilities?: Readonly<Record<string, number | undefined>>;
	unknownCommandFrames?: number;
	metadataThreadId?: number;
	metadataSessionOrdinal?: number;
	// Timestamp (ms) of the most recent transition to connected:false, used by the reconcile to
	// distinguish a connection that is briefly retrying from one that is wedged. Cleared on connect.
	disconnectedAt?: number;
	lastClose?: { code: number; reason?: string; at: number; rejected?: boolean };
	// Timestamp (ms) the entry was created. A never-connected entry (connected still undefined) never
	// receives a disconnectedAt — disconnectedFromNode only stamps that on a connected->false transition
	// — so the wedge reconcile uses disconnectedAt ?? createdAt as its "down since" clock. This lets a
	// connected:false transition that bypasses disconnectedFromNode (e.g. a connect() that never fired
	// 'open'/'close') still trip the wedge net once it's been down past the threshold. See harper-pro#466.
	createdAt?: number;
	// Wall-clock (ms) the reconcile last forced a reconnect for a connected:true / Receiving / no-progress
	// stall. The entry is re-driven again only once apply progress resumes past this point (lastReceivedTime
	// advances beyond it) — so a kick that produced no progress (already caught up / not recoverable) is not
	// re-fired every tick. Mirrors disconnectedAt for the connected:false path. See findStalledReceivingNodeUrls.
	receiveStallReconnectAt?: number;
	receiveStallGraceUntil?: number;
	// The single recovery timer the reconcile has armed for this entry (wedge re-drive or stall kick).
	reDriveTimer?: ReturnType<typeof setTimeout>;
	connectGeneration?: number;
	// Per-entry id that fences a retired owner's late reports; see isRetiredSessionReport.
	assignment?: number;
	// Set on an entry that replaced a retired owner still alive to write the shared status buffer, until the
	// entry's own assignment reports a connect: until then a CONNECTED there may be the retired owner's.
	awaitingOwnReport?: boolean;
	// Kept for the entry's life: the main thread cannot see catchup finish, so a replacement worker (a
	// recreated entry) is sent it again rather than losing the range with the worker that died mid-catchup.
	selfCatchupNode?: SelfCatchupNode;
	// The rider the current worker's primary connection has opened with; that worker re-sends it on its own
	// reconnects, so recovery re-drives to it stop carrying another historical scan.
	selfCatchupHeldByWorker?: SelfCatchupNode;
	// W1 T1 (#431) fire telemetry: the last main-thread recovery net that acted on this entry, and the
	// last shared-memory truth correction applied to it. Logged with each subsequent fire so the
	// watchdog-demotion soak can tell "sole detector" fires from ones where another layer (or the
	// truth-driven path) had already engaged. Telemetry only — never consulted for recovery decisions.
	lastRecovery?: { mechanism: string; at: number };
	lastTruthCorrection?: { direction: 'down' | 'up'; at: number };
};
type ReplicationConnectionStatus = {
	url?: string;
	// Write-only. RocksDB frees a user shared buffer once the last view of it is collected, and the owning
	// worker holds the only other durable view, so without this field the (database, peer) status buffer is
	// re-minted as zeros on worker exit. Assigned wherever the live buffer is resolvable.
	sharedStatus?: Float64Array;
	// Explicit unsubscribe keeps the entry alive for iterator/URL cleanup, but it is no longer
	// an active subscription and must not take the existing-entry reuse fast path.
	unsubscribed?: boolean;
	nodes: ({
		name: string;
		url: string;
		replicates: boolean;
		replicateByDefault: boolean;
		startTime?: number;
		endTime?: number;
		shard?: string;
		subscriptions?: any;
		worker?: any;
		isLeader?: boolean;
	} & ConnectedWorkerStatus)[];
} & ConnectedWorkerStatus;
type DBReplicationStatusMap = Map<string, ReplicationConnectionStatus> & { iterator?: any };

const NODE_SUBSCRIBE_DELAY = 200; // delay before sending node subscribe to other nodes, so operations can complete first
// When the wedge reconcile re-drives disconnected subscriptions, each one opens a new WebSocket
// (and for TLS, a full TLS handshake). Firing hundreds simultaneously can spike memory (each
// replicateOverWS instance + TLS buffer). Stagger them so at most ~1 new connection starts
// per RECONNECT_STAGGER_MS, keeping peak concurrent connection setup bounded.
const RECONNECT_STAGGER_MS = 50;
// Ceiling the subscription-setup backoff starts at, and the cap it grows to. The floor stays
// NODE_SUBSCRIBE_DELAY: that delay exists to let operations complete first, which is unrelated to retry
// pacing, so jitter is drawn above it rather than through it. See createSubscribeSetupScheduler.
const NODE_SUBSCRIBE_INITIAL_CEILING_MS = 2 * NODE_SUBSCRIBE_DELAY;
const NODE_SUBSCRIBE_MAX_DELAY_MS = 30_000;
function createSubscribeBackoff(random?: () => number): Backoff {
	return createBackoff({
		initialMs: NODE_SUBSCRIBE_INITIAL_CEILING_MS,
		maxMs: NODE_SUBSCRIBE_MAX_DELAY_MS,
		minMs: NODE_SUBSCRIBE_DELAY,
		random,
	});
}

// Cadence of the per-process safety-net reconcile that rebinds subscriptions whose
// worker no longer exists. Pure read-side filter against `workers` and
// `connectionReplicationMap` on each tick when nothing is wrong, so a short interval
// is cheap. Sized for the deploy-time rapid-restart-storm pattern (stacked
// `restart_http_workers` at ~1.5s spacing under live write traffic), where the per-
// worker exit chain races against shutdown and silently drops half the subscription
// assignments — this is the user-visible recovery latency for the resulting drift.
const RECONCILE_INTERVAL_MS = 5_000;
// A connection that is connected:false but still actively retrying reconnects within seconds (the
// retry backoff starts at 500ms). Only re-drive a connection that has stayed disconnected well
// beyond that, so the reconcile targets genuinely wedged connections (e.g. an intentionally-closed
// connection with no pending retry) rather than churning connections that are mid-reconnect.
const WEDGE_RECONCILE_THRESHOLD_MS = 30_000;
// Defense-in-depth fallback threshold for a subscription stuck connected:true / Receiving with no apply
// progress (the ping-alive base-copy wedge — follower parked connected:true, status "Receiving", version
// suppressed/frozen — harper-pro#453). The worker-local copy-progress watchdog (harper-pro#454, keyed on
// copy app-frame progress) is the primary recovery for this; this reconcile-level net only matters if that
// watchdog itself fails (event-loop block, software bug, misconfiguration). It is deliberately far longer
// than the worker watchdogs (copy-progress ~120s; byte-idle COPY_TIMEOUT 300s) so they always get first
// chance, and — most importantly — so it never tears down a healthy slow-but-progressing copy: progress is
// measured by the per-record RECEIVED_TIME watermark, which advances on every applied copy record, so a
// copy that is making progress (however slowly) keeps resetting the clock. The residual exposure is a copy
// legitimately back-pressure-PAUSED with zero applied records for this entire window; at that point a
// reconnect (resume from the persisted copy cursor, no data loss) is an acceptable trade for guaranteeing
// the wedge can never be permanent. See findStalledReceivingNodeUrls.
const RECEIVE_STALL_THRESHOLD_MS = 15 * 60_000;
// One 'exit' listener per worker (tracked here), not one per (database, node) subscription — the old
// per-subscription registration accumulated D×P listeners on the shared worker objects and tripped
// MaxListenersExceededWarning past ~10 databases (harper-pro#357).
const workersWithExitHandler = new WeakSet<any>();
// (database, peer) pairs already reported as holding status for a node that is no longer a member, so the
// 5s reconcile logs each one once rather than on every tick.
const reportedNonMemberStatus = new Set<string>();
// Same latching reason as reportedNonMemberStatus: a dead owner whose stamp keeps being refused is a
// level, not an edge, and the 5s reconcile would otherwise report it forever.
const reportedUnstampedDeadOwner = new Set<string>();
const connectionReplicationMap = new Map<string, DBReplicationStatusMap>();
let nextAssignment = 0;
// Proxies a staggered sweep move is pending for, by proxyOwnerKey, so a later tick does not schedule them twice.
const pendingProxyMoves = new Set<string>();
let nextProxyMoveAt = 0;

/**
 * The delay before a proxy move queued at `now` may run, and the next free slot: moves run `RECONNECT_STAGGER_MS`
 * apart across every tick and path, so a worker that owned proxies for many databases does not dial them all at once.
 */
export function paceProxyMove(now: number, nextFreeAt: number): { delay: number; nextFreeAt: number } {
	const fireAt = Math.max(now, nextFreeAt);
	return { delay: fireAt - now, nextFreeAt: fireAt + RECONNECT_STAGGER_MS };
}

/**
 * Whether a worker's report silence says anything about that worker. A gap longer than two reconcile
 * intervals means the main thread itself missed ticks (the process was paused), so every report is stale by
 * that gap; one on-cadence tick later every live worker has reported again and silence is readable. Bounded by
 * the cadence, not the silence threshold: a ~29 s gap is under the 30 s threshold yet still leaves healthy
 * workers reading silent, so the threshold would wrongly trust it. Ticks are on the monotonic clock, so a
 * negative gap can only come from a caller mixing clocks, and is not trusted either.
 */
export function trustWorkerSilence(lastTickAt: number | undefined, now: number): boolean {
	if (lastTickAt === undefined) return true;
	const gap = now - lastTickAt;
	return gap >= 0 && gap <= 2 * RECONCILE_INTERVAL_MS;
}

/**
 * The live workers confirmed to have stopped yielding: silent on this reconcile tick AND the previous one,
 * so a single post-pause tick reading stale report ages cannot evict a healthy worker. An untrusted tick
 * confirms nothing and restarts the count. See harper#4923.
 */
export function confirmSilentWorkers(args: {
	liveWorkers: any[];
	previouslySilent: any[];
	now: number;
	trusted: boolean;
	isSilent: (worker: any, now: number) => boolean;
}): { silentNow: any[]; confirmed: any[] } {
	const { liveWorkers, previouslySilent, now, trusted, isSilent } = args;
	if (!trusted) return { silentNow: [], confirmed: [] };
	const silentNow = liveWorkers.filter((worker) => isSilent(worker, now));
	return { silentNow, confirmed: silentNow.filter((worker) => previouslySilent.includes(worker)) };
}

/** `pool` minus the excluded workers, or the whole pool when that would empty it (nowhere to move to). */
export function poolMinusSilent(pool: any[], silent: any[]): any[] {
	if (silent.length === 0) return pool;
	const responsive = pool.filter((worker) => !silent.includes(worker));
	return responsive.length > 0 ? responsive : pool;
}

/**
 * Whether a wedged entry's re-drive is suppressed because its owner is confirmed non-yielding with nowhere to
 * relocate to (harper#4923): a silent worker never drains its port, so re-driving it cannot reconnect. A
 * silent owner is still in the pool only when poolMinusSilent had to keep it (sole replication worker, or
 * every worker silent); one with a responsive sibling is relocated by the stale path instead. Suppressing
 * stops the indefinite re-fire without the false eviction a fire-count escalation would cause on a slow hold.
 */
export function isSuppressedSilentReDrive(worker: any, confirmedSilent: readonly any[], pool: readonly any[]): boolean {
	return confirmedSilent.includes(worker) && pool.includes(worker);
}

/**
 * The reconcile's silence tracking. `update` is its only writer: it refreshes the confirmed non-yielding set
 * from this tick and the previous one and returns the pool to place on this tick. Every other placement caller
 * reads `confirmed()` rather than re-measuring report ages, which are stale right after a pause.
 */
export function createSilenceTracker(isSilent: (worker: any, now: number) => boolean = isWorkerSilent) {
	let lastTickAt: number | undefined;
	let previouslySilent: any[] = [];
	let confirmed: any[] = [];
	return {
		confirmed: () => confirmed,
		/**
		 * A worker answered its resume barrier, so its loop is turning: drop it from both readings at once rather
		 * than on the next tick. A new array, so placementPool sees the change.
		 */
		forget(worker: any): void {
			if (confirmed.includes(worker)) confirmed = confirmed.filter((candidate) => candidate !== worker);
			if (previouslySilent.includes(worker))
				previouslySilent = previouslySilent.filter((candidate) => candidate !== worker);
		},
		update(liveWorkers: any[], now: number, onCadence: boolean): any[] {
			// Only the interval timer advances the two-tick confirmation and its trust clock: two worker exits handled
			// off cadence before queued reports drain must not confirm healthy workers silent (harper#4923).
			if (!onCadence) return poolMinusSilent(liveWorkers, confirmed);
			const result = confirmSilentWorkers({
				liveWorkers,
				previouslySilent,
				now,
				trusted: trustWorkerSilence(lastTickAt, now),
				isSilent,
			});
			previouslySilent = result.silentNow;
			confirmed = result.confirmed;
			lastTickAt = now;
			return poolMinusSilent(liveWorkers, confirmed);
		},
	};
}
const silenceTracking = createSilenceTracker();
onWorkerResumed((worker) => silenceTracking.forget(worker));

// At most one recycle per this window: a replacement that wedges the same way again (a deterministic native
// hang) must not churn threads, each of which may never exit.
export const WORKER_RECYCLE_COOLDOWN_MS = 10 * 60_000;
interface RecycleState {
	lastRecycleAt: number | undefined;
	refusedReported: Set<any>;
}
const recycleState: RecycleState = { lastRecycleAt: undefined, refusedReported: new Set() };

export function recycleOnReconcileTick(args: {
	state: RecycleState;
	confirmedSilent: readonly any[];
	pool: readonly any[];
	now: number;
	dedicatedPool: boolean;
	silenceOf: (worker: any, now: number) => number | undefined;
	canRecycle: (worker: any) => boolean;
	lastingRefusal: (worker: any) => string | undefined;
	recycle: (worker: any, reason: string) => boolean;
	status: (options: { problem?: string; resolves?: string }) => { error: (...args: any[]) => void } | undefined;
}): void {
	const { state, confirmedSilent, pool, now, dedicatedPool, silenceOf, recycle, status } = args;
	const worker =
		confirmedSilent.length === 0
			? undefined
			: pickWorkerToRecycle({ ...args, lastRecycleAt: state.lastRecycleAt, confirmedSilent, pool });
	if (worker) {
		const silence = Math.round((silenceOf(worker, now) ?? 0) / 1000);
		const reason = `replication worker has not reported for ${silence}s and no responsive sibling can take its subscriptions`;
		// The cooldown counts attempts: one whose terminate later rejects waits it out too, rather than retrying each tick.
		if (recycle(worker, reason)) state.lastRecycleAt = now;
		return;
	}
	for (const reported of state.refusedReported) {
		// Recovered means reporting again, not merely unconfirmed: an untrusted tick (a paused main thread) confirms
		// nothing while the worker is still silent.
		const stillStalled =
			pool.includes(reported) &&
			(confirmedSilent.includes(reported) || (silenceOf(reported, now) ?? 0) >= WORKER_SILENCE_THRESHOLD_MS);
		if (!reported.recycled && stillStalled) continue;
		if (state.refusedReported.size === 1) status({ resolves: 'replication.recycle-refused' });
		state.refusedReported.delete(reported);
	}
	if (!dedicatedPool) return;
	for (const silent of confirmedSilent) {
		// A recycled worker that has not exited is reported by the recycle itself (threads.recycle-stuck).
		if (silent.recycled || !pool.includes(silent) || state.refusedReported.has(silent)) continue;
		if ((silenceOf(silent, now) ?? 0) < WORKER_RECYCLE_SILENCE_MS) continue;
		const refusal = args.lastingRefusal(silent);
		if (!refusal) continue;
		status({ problem: 'replication.recycle-refused' })?.error(
			`Replication worker thread ${silent.threadId} stopped yielding and will not be recycled (${refusal}); ` +
				`only a process restart recovers its subscriptions`
		);
		state.refusedReported.add(silent);
	}
}

// Only a dedicated replication pool worker qualifies: an HTTP worker carries requests and application code.
export function pickWorkerToRecycle(args: {
	confirmedSilent: readonly any[];
	pool: readonly any[];
	now: number;
	lastRecycleAt: number | undefined;
	dedicatedPool: boolean;
	silenceOf: (worker: any, now: number) => number | undefined;
	canRecycle: (worker: any) => boolean;
}): any {
	const { confirmedSilent, pool, now, lastRecycleAt, dedicatedPool, silenceOf, canRecycle } = args;
	if (!dedicatedPool) return undefined;
	if (lastRecycleAt !== undefined && now - lastRecycleAt < WORKER_RECYCLE_COOLDOWN_MS) return undefined;
	// A recycled worker that has not exited stays silent in the pool; canRecycle passes over it.
	return confirmedSilent.find(
		(worker) =>
			pool.includes(worker) && canRecycle(worker) && (silenceOf(worker, now) ?? 0) >= WORKER_RECYCLE_SILENCE_MS
	);
}

/**
 * The workers a subscription may be placed on or dispatched to right now: live membership minus the
 * reconcile's confirmed non-yielding set (harper#4923). The session-holder reader runs this for every
 * forwarded record-lock RPC, so the result is kept until one of its inputs changes: worker membership (so an
 * exited worker is never a target), the active pools, or the confirmed set, which the tracker replaces rather
 * than mutates. Callers must not mutate the returned array.
 */
export function createPlacementPool(
	inputs: {
		membership: () => number;
		pools: () => readonly string[];
		confirmed: () => readonly any[];
		members: () => any[];
	} = {
		membership: workerMembershipGeneration,
		pools: activeWorkerPools,
		confirmed: () => silenceTracking.confirmed(),
		members: () => replicationWorkers(),
	}
): () => any[] {
	let membership: number | undefined;
	let pools: readonly string[] | undefined;
	let confirmed: readonly any[] | undefined;
	let pool: any[] = [];
	return () => {
		const nextMembership = inputs.membership();
		const nextPools = inputs.pools();
		const nextConfirmed = inputs.confirmed();
		if (nextMembership !== membership || nextPools !== pools || nextConfirmed !== confirmed) {
			pool = poolMinusSilent(inputs.members(), nextConfirmed as any[]);
			membership = nextMembership;
			pools = nextPools;
			confirmed = nextConfirmed;
		}
		return pool;
	};
}
const placementPool = createPlacementPool();

/**
 * A connect or disconnect report from the connection a previous owner of this entry still holds. It is
 * posted once that worker yields again, which can be long after its subscription was rebound, and only the
 * live owner's reports may move the entry. Main-thread corrections carry no assignment and always pass.
 */
export function isRetiredSessionReport(
	entry: { assignment?: number } | undefined,
	report: { assignment?: number; url?: string; subscriptionUrl?: string } | undefined,
	liveProxy?: { assignment?: number }
): boolean {
	// A proxied report lands on the relaying peer's entry but speaks for its own subscription, fenced by the
	// assignment its owner record holds; with no record, its proxy was retired.
	if (isProxiedReport(report)) return report.assignment !== undefined && report.assignment !== liveProxy?.assignment;
	return entry?.assignment !== undefined && report?.assignment !== undefined && report.assignment !== entry.assignment;
}

/**
 * A report from a failover subscription proxied through another peer (connectToNextWorker): its connection
 * dials the relaying peer (`url`) for a different node (`subscriptionUrl`).
 */
export function isProxiedReport(report: { url?: string; subscriptionUrl?: string } | undefined): boolean {
	return report?.subscriptionUrl !== undefined && report.subscriptionUrl !== report.url;
}

/**
 * Who runs a proxied failover subscription, and the assignment its reports carry. Kept per (database, relaying
 * peer, proxied node) because the node object is shared: it is also its own entry's `nodes[0]`, whose `worker`
 * the restore path repoints, so a proxy's teardown cannot read its owner from `node.worker` (harper#5189).
 */
interface ProxyOwner {
	worker?: any;
	onMain: boolean;
	assignment?: number;
}
export const proxyOwners = new Map<string, ProxyOwner>();

export function proxyOwnerKey(database: string, url: string, node: { url?: string; name?: string }): string {
	return `${database}\0${url}\0${node.url ?? node.name}`;
}

/** The worker running a proxy, from its owner record when it has one (see ProxyOwner). */
export function proxyWorker(database: string, url: string, node: any): any {
	const owner = proxyOwners.get(proxyOwnerKey(database, url, node));
	return owner ? owner.worker : node?.worker;
}

/**
 * Drop a proxy's owner record, which fences its later reports, and tell its owner to close it: a live worker by
 * message, the main thread directly. An exited worker has nothing to close.
 */
export function retireProxy(
	database: string,
	url: string,
	node: any,
	liveWorkers: readonly any[],
	unsubscribe: (request: any) => unknown = unsubscribeFromNode
): void {
	const key = proxyOwnerKey(database, url, node);
	const owner = proxyOwners.get(key);
	proxyOwners.delete(key);
	const worker = owner ? owner.worker : node.worker;
	const onMain = owner ? owner.onMain : !node.worker;
	const request = proxyRetirement(database, url, node);
	try {
		if (worker && liveWorkers.includes(worker)) worker.postMessage(request);
		else if (onMain)
			Promise.resolve(unsubscribe(request)).catch((error) =>
				logger.warn('Error retiring failover subscription', database, node.name, 'via', url, error)
			);
	} catch (error) {
		// Its record is gone, so a late report from it is fenced either way.
		logger.warn('Error retiring failover subscription', database, node.name, 'via', url, error);
	}
}

// Whether an entry replacing `previous` must wait for its own connect before trusting a CONNECTED in the buffer:
// an earlier retiree that has not yet drained its unsubscribe can still write it.
export function awaitsOwnReport(previous: { awaitingOwnReport?: boolean }, retiredLiveOwner: boolean): boolean {
	return retiredLiveOwner || previous.awaitingOwnReport === true;
}

export function noteOwnReport(entry: ConnectedWorkerStatus, report: { assignment?: number }): void {
	if (report.assignment !== undefined && report.assignment === entry.assignment) entry.awaitingOwnReport = undefined;
}

// A proxy relayed through this peer does not show the entry's own session opened: until that session reports,
// its connect must not mark the entry connected and hide a replacement that never opens from the wedge re-drive.
export function proxiedReportAwaitsOwn(
	entry: { awaitingOwnReport?: boolean },
	report: { url?: string; subscriptionUrl?: string }
): boolean {
	return entry.awaitingOwnReport === true && isProxiedReport(report);
}

/**
 * Record which worker runs a proxied failover subscription, once its subscribe was dispatched: only the worker
 * that was posted to holds it, so a deferred (dropped) placement records none and findSilentProxies places it
 * again. Non-enumerable, so the node object is not serialized with it in a later postMessage.
 */
export function recordProxyWorker(node: any, outcome: 'worker' | 'main' | 'deferred', worker: any): void {
	Object.defineProperty(node, 'worker', { value: outcome === 'worker' ? worker : undefined, configurable: true });
}

export function proxyRetirement(database: string, url: string, node: any): any {
	return { type: 'unsubscribe-from-node', database, url, nodes: [node], clearStatus: true };
}

// Whether a failover can move a peer's subscriptions onto this entry: it must be live and not on
// its way out, since an unsubscribed host reports connected until its close lands.
export function canRelayFailover(entry: ReplicationConnectionStatus | undefined, shard: any): boolean {
	return !!entry && !entry.unsubscribed && entry.connected !== false && entry.nodes?.[0]?.shard === shard;
}

/**
 * The relay a failover moves to: the first entry after `fromName` in the sorted node-name order every node shares
 * that is connected, still subscribed, in the failover shard and may relay the database.
 */
export function chooseFailoverRelay(args: {
	nodeNames: readonly string[];
	fromName: string;
	shard: unknown;
	excluded: ReadonlySet<string>;
	entryFor: (name: string) => any;
	canRelay: (name: string) => boolean;
}): { name: string; entry: any } | undefined {
	const { nodeNames, fromName, shard, excluded, entryFor, canRelay } = args;
	const from = nodeNames.indexOf(fromName);
	for (let step = 1; step <= nodeNames.length; step++) {
		const name = nodeNames[(from + step) % nodeNames.length];
		if (excluded.has(name)) continue;
		const entry = entryFor(name);
		if (!canRelayFailover(entry, shard) || !canRelay(name)) continue;
		return { name, entry };
	}
}

/**
 * Which of the proxies a peer hosted go through `target` once that peer stops relaying: not one whose origin is the
 * target itself (it is reached directly), one that has expired, or one the target already relays.
 */
export function planHostedProxyMoves(
	hosted: readonly any[],
	target: { name: string; entry: any } | undefined,
	now = Date.now(),
	originWanted: (node: any) => boolean = () => true
): any[] {
	if (!target) return [];
	return hosted.filter(
		(node) =>
			node &&
			node.name !== target.name &&
			originWanted(node) &&
			!(node.endTime < now) &&
			!target.entry.nodes?.some((existing) => existing?.name === node.name)
	);
}

/**
 * Failover subscriptions proxied through a peer that no worker in the placement pool runs: their worker is
 * confirmed silent or gone, or they have none at all, because it exited (clearWorkerFromEntries) or the pool was
 * empty when they were placed. Their host entry's primary may sit on a healthy worker, and the stale path reads
 * only `entry.worker`, so it never sees them. `live` says whether that worker can still be told to drop its
 * session; otherwise any session is the main thread's own. Nothing while the pool is empty: a single-threaded
 * node runs every proxy on its main thread.
 */
export function findSilentProxies(
	connectionMap: Map<string, DBReplicationStatusMap>,
	pool: any[],
	liveWorkers: any[],
	workerOf: (database: string, entry: ReplicationConnectionStatus, node: any) => any = (_d, _e, node) => node.worker
): { entry: ReplicationConnectionStatus; database: string; node: any; live: boolean }[] {
	const found = [];
	if (pool.length === 0) return found;
	for (const dbReplicationWorkers of connectionMap.values()) {
		for (const [database, entry] of dbReplicationWorkers) {
			if (entry.unsubscribed) continue; // nothing is to run through a host this node dropped
			const nodes = entry.nodes;
			for (let i = 1; i < (nodes?.length ?? 0); i++) {
				const node = nodes[i];
				if (!node) continue;
				const worker = workerOf(database, entry, node);
				if (!pool.includes(worker)) found.push({ entry, database, node, live: liveWorkers.includes(worker) });
			}
		}
	}
	return found;
}

// The primary's fresh payload, followed by the failover nodes the entry still proxies for others.
export function withHostedProxies(nodes: any[], previous: any[] | undefined): any[] {
	// A proxy with no worker still counts: a main-thread session, or one waiting to be placed again.
	const hosted = previous?.slice(1).filter((node) => node && !nodes.some((own) => own.name === node.name));
	return hosted?.length ? [...nodes, ...hosted] : nodes;
}

/**
 * The unsubscribes that drop an entry from its previous owner: the primary session, and each failover
 * subscription proxied through this peer that the same worker holds. A proxy is cached under its own node's
 * key, so the primary's unsubscribe never reaches it; left in place, it reconnects when the worker yields.
 * Releasing the status claim first keeps either teardown from stamping over the new owner's, and its
 * disconnect from being posted.
 */
export function stalledOwnerRetirements(
	entry: Pick<ReplicationConnectionStatus, 'worker' | 'nodes'>,
	database: string,
	url: string,
	name: string,
	workerOf: (node: any) => any = (node) => node?.worker
): { messages: any[]; proxies: any[] } {
	const messages: any[] = [
		{ type: 'unsubscribe-from-node', database, url, name, nodes: entry.nodes, clearStatus: true },
	];
	const proxies = entry.nodes.slice(1).filter((node: any) => node && workerOf(node) === entry.worker);
	for (const node of proxies) messages.push(proxyRetirement(database, url, node));
	return { messages, proxies };
}

/**
 * Tell a previous owner that is still a live thread to drop the subscription once it yields again. Returns
 * the failover nodes it was proxying, to be placed again, or undefined when there was no such owner: an
 * exited worker has no port to post to.
 */
function retireStalledOwner(
	entry: ReplicationConnectionStatus,
	database: string,
	url: string,
	name: string
): any[] | undefined {
	const worker = entry.worker;
	if (!worker || !replicationWorkers().includes(worker)) return undefined;
	const { messages, proxies } = stalledOwnerRetirements(entry, database, url, name, (node) =>
		proxyWorker(database, url, node)
	);
	try {
		worker.postMessage(messages[0]);
	} catch (error) {
		// The entry is replaced either way; the old session is fenced by its assignment.
		logger.warn('Error retiring a stalled owner', database, name, error);
	}
	const retired = [];
	for (let i = 1; i < messages.length; i++) {
		try {
			worker.postMessage(messages[i]);
		} catch (error) {
			// Its record still names the stalled worker, so the sweep retries the drop when it moves it.
			logger.warn('Error retiring failover subscription', database, proxies[i - 1].name, 'via', url, error);
			continue;
		}
		// Ownerless until placed again: the old session is fenced and none reads the shared node's worker.
		proxyOwners.set(proxyOwnerKey(database, url, proxies[i - 1]), { onMain: false });
		retired.push(proxies[i - 1]);
	}
	return retired;
}

interface SubscribeSchedule {
	timer?: ReturnType<typeof setTimeout>;
	backoff: Backoff;
	nodes?: any[];
}

/** Shared by the setups of one stale-worker reassignment sweep, so no two dial within `RECONNECT_STAGGER_MS` (#446). */
export interface SetupSweep {
	// Fire times on the scheduler's monotonic clock: the sweep's calls are made at different instants.
	armedAt: number[];
}

export interface SubscribeSetupScheduler {
	/**
	 * Arm a setup for this pair with `nodes` as its payload, or return undefined when one is already
	 * pending (deduped) — the payload is refreshed either way, so the newest one is what fires.
	 */
	schedule(url: string, database: string, nodes: any[], sweep?: SetupSweep): number | undefined;
	/** Replace the payload of an already-armed setup without arming one. */
	refreshPending(url: string, database: string, nodes: any[]): void;
	/** The pair reached 'open': real progress, so drop the escalated delay. */
	noteConnected(url: string, database: string): void;
	cancel(url: string, database: string): void;
	cancelUrl(url: string): void;
	pendingCount(): number;
}

/**
 * Admission control for subscription setup: **at most one pending setup per (peer URL, database)**,
 * on an escalating jittered schedule that resets when the pair connects. harper-pro#327 — see
 * DESIGN.md, "Backoff discipline", for the incident and the rest of the sites.
 *
 * Keyed in its own map rather than on the `connectionReplicationMap` entry, because the stale-worker
 * path in `onDatabase` deletes and recreates that entry — per-entry state would be wiped on exactly
 * the path that most needs the dedup. The payload rides on the schedule rather than being read back
 * off the entry at fire time: `onDatabase` replaces `entry.nodes` on its early-return path *without*
 * running the leader/url enrichment, so the entry's array is not necessarily the one a setup should be
 * sent with. That path calls `refreshPending` instead, which is what keeps "newest payload wins" true
 * without arming anything.
 */
export function createSubscribeSetupScheduler(deps: {
	dispatch: (url: string, database: string, nodes: any[]) => void;
	random?: () => number;
	setTimer?: typeof setTimeout;
	clearTimer?: typeof clearTimeout;
	now?: () => number;
}): SubscribeSetupScheduler {
	const { dispatch, random, setTimer = setTimeout, clearTimer = clearTimeout, now = () => performance.now() } = deps;
	const schedules = new Map<string, Map<string, SubscribeSchedule>>();

	function drop(url: string, database: string) {
		const forUrl = schedules.get(url);
		const schedule = forUrl?.get(database);
		if (!schedule) return;
		clearTimer(schedule.timer);
		forUrl!.delete(database);
		if (forUrl!.size === 0) schedules.delete(url);
	}

	return {
		schedule(url, database, nodes, sweep) {
			let forUrl = schedules.get(url);
			if (!forUrl) schedules.set(url, (forUrl = new Map()));
			let schedule = forUrl.get(database);
			if (!schedule) {
				schedule = { backoff: createSubscribeBackoff(random) };
				forUrl.set(database, schedule);
			}
			schedule.nodes = nodes;
			if (schedule.timer) return undefined;
			const backoffDelay = schedule.backoff.nextDelay();
			if (backoffDelay === undefined) return undefined;
			let delay = backoffDelay;
			if (sweep) {
				// Slide only past setups this sweep armed nearby: a floor chained through every setup would let
				// one pair's escalated delay drag the rest of the sweep out to its ceiling.
				const armedNow = now();
				let fireAt = armedNow + backoffDelay;
				for (let moved = true; moved;) {
					moved = false;
					for (const armedAt of sweep.armedAt) {
						const slidTo = armedAt + RECONNECT_STAGGER_MS;
						// Just below a power of two the sum can round down and stay inside the window, so a slide
						// that does not advance would repeat forever.
						if (Math.abs(armedAt - fireAt) < RECONNECT_STAGGER_MS && slidTo > fireAt) {
							fireAt = slidTo;
							moved = true;
						}
					}
				}
				sweep.armedAt.push(fireAt);
				delay = fireAt - armedNow;
			}
			schedule.timer = setTimer(() => {
				schedule.timer = undefined;
				const pending = schedule.nodes;
				schedule.nodes = undefined;
				try {
					if (pending) dispatch(url, database, pending);
				} catch (error) {
					logger.error('Error dispatching subscription setup for', database, url, error);
				}
			}, delay);
			schedule.timer.unref?.();
			return delay;
		},
		refreshPending(url, database, nodes) {
			const schedule = schedules.get(url)?.get(database);
			if (schedule?.timer) schedule.nodes = nodes;
		},
		noteConnected(url, database) {
			// An open resets pacing but does not cancel a setup whose ownership may have changed while armed.
			schedules.get(url)?.get(database)?.backoff.reset();
		},
		cancel(url, database) {
			drop(url, database);
		},
		cancelUrl(url) {
			const forUrl = schedules.get(url);
			if (!forUrl) return;
			for (const schedule of forUrl.values()) clearTimer(schedule.timer);
			schedules.delete(url);
		},
		pendingCount() {
			let count = 0;
			for (const forUrl of schedules.values()) for (const schedule of forUrl.values()) if (schedule.timer) count++;
			return count;
		},
	};
}

export function dispatchSubscriptionNodes(
	nodes: any[],
	deps: {
		startTime?: number;
		selfCatchupNode?: SelfCatchupNode;
		nodeName?: string;
		now?: () => number;
		dispatch: (nodes: any[]) => void;
		retain: (node: SelfCatchupNode) => void;
		consume: () => void;
	}
) {
	if (deps.startTime === undefined && !deps.selfCatchupNode) {
		deps.dispatch(nodes);
		return;
	}
	const selfCatchupNode =
		deps.selfCatchupNode ??
		({
			replicateByDefault: nodes[0]?.replicateByDefault,
			name: deps.nodeName,
			startTime: deps.startTime,
			endTime: (deps.now ?? Date.now)(),
			replicates: true,
		} as const);
	const dispatchNodes = attachSelfCatchupNode(nodes, selfCatchupNode);
	deps.dispatch(dispatchNodes);
	if (!deps.selfCatchupNode) deps.retain(selfCatchupNode);
	if (deps.startTime !== undefined) deps.consume();
}

export function pendingSelfCatchupNode(entry: ConnectedWorkerStatus): SelfCatchupNode | undefined {
	return entry.selfCatchupNode === entry.selfCatchupHeldByWorker ? undefined : entry.selfCatchupNode;
}

export function attachSelfCatchupNode(nodes: any[], selfCatchupNode?: SelfCatchupNode): any[] {
	return selfCatchupNode && !nodes.includes(selfCatchupNode) ? [...nodes, selfCatchupNode] : nodes;
}

export function claimRecovery(
	entry: ConnectedWorkerStatus,
	stamp: 'disconnectedAt' | 'receiveStallReconnectAt',
	now: number
): boolean {
	if (entry.reDriveTimer) return false;
	entry[stamp] = now;
	return true;
}

/**
 * Send the subscribe-to-node the scheduler armed. The entry can have been unsubscribed, deleted, or
 * reassigned to another worker during the (now up to 30s) wait, so ownership is re-checked against
 * live state and the message goes to the entry's current worker. `connected` is deliberately NOT
 * re-checked: a re-subscribe after an unsubscribe is legitimately scheduled while the closing connection
 * still reads connected:true, and a redundant subscribe on a live connection is a no-op reuse.
 */
function dispatchSubscribeSetup(url: string, database: string, nodes: any[]) {
	const entry = connectionReplicationMap.get(url)?.get(database);
	if (!entry || entry.unsubscribed || !nodes[0]) return;
	const startTime = env.get(CONFIG_PARAMS.REPLICATION_FAILOVER) ? selfCatchupOfDatabase.get(database) : undefined;
	dispatchSubscriptionNodes(nodes, {
		startTime,
		selfCatchupNode: pendingSelfCatchupNode(entry),
		nodeName: getThisNodeName(),
		dispatch(dispatchNodes) {
			const request = {
				...dispatchNodes[0],
				type: 'subscribe-to-node',
				database,
				nodes: dispatchNodes,
				// Computed at send time so the worker's initial excludeNodes list reflects the
				// current registry, not the state when this subscribe was scheduled.
				exclusionOrigins: computeExclusionOrigins(database),
				assignment: entry.assignment,
			};
			const target = dispatchSubscriptionRequest(
				entry,
				request,
				placementPool(),
				getWorkerCount() === 1,
				subscribeToNode
			);
			if (target === 'deferred')
				logger.warn('Deferring replication subscription until a live replication worker owns it', url, database);
		},
		consume() {
			selfCatchupOfDatabase.delete(database);
		},
		retain(selfCatchupNode) {
			entry.selfCatchupNode = selfCatchupNode;
		},
	});
}

/**
 * The one gate between a placed subscription request and the thread that opens it. `mainFallback` lets the
 * main thread open it when no live worker owns it; never while the replication pool runs, since the pool
 * then owns every replication socket, even while all of its members are restarting.
 */
export function dispatchSubscriptionRequest(
	entry: { worker?: { postMessage: (request: any) => void } },
	request: any,
	liveWorkers: any[],
	mainFallback: boolean,
	dispatchOnMain: (request: any) => void
): 'worker' | 'main' | 'deferred' {
	if (entry.worker && liveWorkers.includes(entry.worker)) {
		entry.worker.postMessage(request);
		return 'worker';
	}
	if (mainFallback && !isWorkerPoolActive(THREAD_TYPES.REPLICATION)) {
		dispatchOnMain(request);
		return 'main';
	}
	return 'deferred';
}

const subscribeSetupScheduler = createSubscribeSetupScheduler({ dispatch: dispatchSubscribeSetup });

// Resolve an auditStore for a database (any table's will do — the per-(db, peer) shared-memory status
// buffer is keyed by database, not table) so the main thread can read the authoritative connection truth
// written by the owning worker. See W1 (harper-pro#431).
function getAuditStoreForDatabase(databaseName: string): any {
	const database = getDatabases()[databaseName];
	if (!database) return;
	for (const tableName in database) {
		const auditStore = database[tableName]?.auditStore;
		if (auditStore) return auditStore;
	}
}

// Contained: this only decorates a subscription, so a database torn down mid-lookup must not abandon setup.
function resolveSharedStatus(databaseName: string, nodeName: string | undefined): Float64Array | undefined {
	if (!nodeName) return;
	try {
		const auditStore = getAuditStoreForDatabase(databaseName);
		if (!auditStore) return;
		anchorResidencySender(auditStore, databaseName, nodeName);
		return getReplicationSharedStatus(auditStore, databaseName, nodeName);
	} catch (error) {
		logger.warn('Error resolving replication connection truth for', databaseName, nodeName, error);
	}
}

// harper-pro#351 defense-in-depth. Pure helper so the fail-loud identity check (and its unit
// tests) don't need the live subscription machinery. Given this node's resolved name/url and
// the set of nodes registered in hdb_nodes, return a loud warning string when there ARE
// registered peers but none of them is this node (by name or url) — i.e. this node's identity
// does not match what the cluster knows it as. In that state
// `primaryStore.get(thisName)?.replicates` is undefined, which is treated as "replication off"
// and silently unsubscribes from every peer for user databases (system keeps syncing, so the
// node looks healthy). Returns undefined when there's no mismatch (or no registered peers yet,
// since a brand-new/unjoined node legitimately has no self row).
export function describeIdentityMismatch(
	thisName: string | undefined,
	thisUrl: string | undefined,
	nodes: Array<{ name?: string; url?: string } | null | undefined>
): string | undefined {
	if (!nodes || nodes.length === 0) return undefined;
	const selfRow = nodes.find((node) => (thisName && node?.name === thisName) || (thisUrl && node?.url === thisUrl));
	if (selfRow) return undefined;
	const registered = nodes
		.map((n) => n?.name)
		.filter(Boolean)
		.join(', ');
	return (
		`Replication identity mismatch: this node identifies as "${thisName}" (url ${thisUrl}) but no matching row ` +
		`exists in system.hdb_nodes (which has ${nodes.length} node(s): ${registered}). User-database replication ` +
		`will NOT run for this node until its identity matches a registered node name. This usually means ` +
		`node.hostname / replication.hostname resolves to the wrong value (e.g. an in-place v4->v5 upgrade boot ` +
		`planted node.hostname: localhost — see harper-pro#351). Set node.hostname to the name this node is ` +
		`registered under in hdb_nodes, or remove it to fall back to replication.hostname.`
	);
}

/**
 * Apply a worker's per-socket protocol metadata (harper-pro#440) to the main-thread entry for that
 * (database, peer). Observability only — the worker's socket-local resolution enforces.
 *
 * The fence is a (worker thread id, per-worker session ordinal) pair, not a timestamp: a thread id is
 * exact and an ordinal is monotonic by construction, whereas two workers can open a session in the same
 * millisecond and a wall clock can step backwards.
 *
 * This clears a retired session's capabilities when a NEW session posts without any. The connect edge
 * (`newSocket`) closes the same gap earlier, for the window before any fenced post arrives.
 */
export function applyConnectionMetadata(entry: any, connection: any): boolean {
	if (connection.peerCapabilities === undefined && connection.unknownCommandFrames === undefined) return false;
	const owningThreadId = entry.worker?.threadId;
	if (owningThreadId !== undefined && connection.threadId !== owningThreadId) return false;
	// The ordinal orders sessions only within one worker, so it is consulted only when the reporting
	// worker is the one that last reported; a reassignment restarts the sequence.
	if (entry.metadataThreadId === connection.threadId && !(connection.sessionOrdinal >= entry.metadataSessionOrdinal))
		return false;
	// A post from a session this entry has not heard from before, carrying no capabilities, means the new
	// socket has not learned any yet. Clearing is what makes the main-thread entry honor the same contract
	// the worker mirror does: the retired session's bag must not stand in for the live one. Without this a
	// peer that answers pings but never sends NODE_NAME reads as connected with its previous capabilities,
	// which is the wedge class this registry exists to make visible.
	const newSession =
		entry.metadataThreadId !== connection.threadId || entry.metadataSessionOrdinal !== connection.sessionOrdinal;
	entry.metadataThreadId = connection.threadId;
	entry.metadataSessionOrdinal = connection.sessionOrdinal;
	if (connection.peerCapabilities !== undefined) entry.peerCapabilities = connection.peerCapabilities;
	else if (newSession) entry.peerCapabilities = undefined;
	if (connection.unknownCommandFrames !== undefined) entry.unknownCommandFrames = connection.unknownCommandFrames;
	return true;
}

export function canClearCapabilitiesForNewSocket(entry: any, connection: any): boolean {
	return (
		connection.newSocket === true &&
		(entry.worker?.threadId === undefined || connection.threadId === entry.worker.threadId)
	);
}

// harper-pro#351 defense-in-depth. Emit the identity-mismatch error at most once per process: the
// silent-disable decision point below runs per-database, so without this the same warning would be
// logged once for every user database. `describeIdentityMismatch` is the gate — it returns undefined
// (no log) whenever a self row exists, so a node with replication legitimately off, or a correct
// identity that is merely mid-boot, never trips it; only a genuine name/url mismatch does.
let identityMismatchReported = false;
function reportIdentityMismatchOnce(nodes: Array<{ name?: string; url?: string } | null | undefined>): void {
	if (identityMismatchReported) return;
	const warning = describeIdentityMismatch(getThisNodeName(), getThisNodeUrl(), nodes);
	if (warning) {
		identityMismatchReported = true;
		logger.error(warning);
	}
}

// Returns the set of node URLs whose replication entries either point at a worker no longer
// in the supplied replication pool, OR have no worker assigned at all while live workers exist.
// The second case covers "all workers were down at registration time" — onDatabase stores
// `worker: undefined` when replicationPool is empty, and without this the entry would never
// get reassigned once workers came back. Pure helper so the reconcile pass below — and its
// unit tests — can verify the broken-chain detection without spinning up real workers.
// Clear a dead worker from every subscription entry it owned, so findStaleNodeUrls re-binds those
// entries on a live worker. Pure helper (like findStaleNodeUrls) so its behavior is unit-testable without
// real worker threads. Returns whether the worker owned any entries. See harper-pro#357.
//
// (harper-pro#431) `onOwnedEntry` fires for each (database, peer) this worker owned BEFORE the ownership
// reference is dropped, so the caller's down-stamp runs while the dead worker is still provably the owner.
// Injected rather than done here so this helper stays pure.
export function clearWorkerFromEntries(
	connectionMap: Map<string, DBReplicationStatusMap>,
	worker: any,
	onOwnedEntry?: (databaseName: string, nodeName: string | undefined) => void
): boolean {
	let owned = false;
	for (const dbReplicationWorkers of connectionMap.values()) {
		for (const [databaseName, entry] of dbReplicationWorkers) {
			if (entry.worker === worker) {
				onOwnedEntry?.(databaseName, entry.nodes?.[0]?.name);
				entry.worker = undefined;
				// The armed recovery posts to this worker and closes over it; disarm rather than leave the
				// exited Worker (and its request) retained until the timer's fire-time guard no-ops.
				clearTimeout(entry.reDriveTimer);
				entry.reDriveTimer = undefined;
				owned = true;
			}
			// Also drop the dead worker from per-node refs (entry.nodes[].worker); connectToNextWorker sets
			// those via Object.defineProperty (configurable, non-writable), so delete (not assign) clears them
			// and avoids retaining the exited Worker. See gemini review on #446.
			if (entry.nodes) {
				for (const node of entry.nodes) {
					if (node?.worker === worker) {
						delete node.worker;
						owned = true;
					}
				}
			}
		}
	}
	return owned;
}

// Whether an armed receive-stall kick should still fire, and whether it owes the entry its throttle stamp
// back. `receiveStallReconnectAt` both claims the kick and throttles re-detection (which needs
// `lastReceivedTime` past the stamp), so a decision to skip has to say whether the epoch was actually
// spent: a reconnect inside the stagger window means no kick happened and a fresh socket that stalls too
// must still be detectable, while progress means the stall resolved and the stamp is correct as it stands.
export function shouldFireStallKick(args: {
	current: any;
	armed: any;
	armedWorker: any;
	armedAt: number;
	armedGeneration: number;
	stalledAtWatermark?: number;
	currentWatermark?: number;
}): { fire: boolean; releaseThrottle: boolean } {
	const { current, armed, armedWorker, armedAt, armedGeneration, stalledAtWatermark, currentWatermark } = args;
	if (current !== armed || armed.receiveStallReconnectAt !== armedAt || armed.unsubscribed)
		return { fire: false, releaseThrottle: false };
	if (armed.worker !== armedWorker) return { fire: false, releaseThrottle: true };
	if ((armed.connectGeneration ?? 0) !== armedGeneration) return { fire: false, releaseThrottle: true };
	if (stalledAtWatermark != null && currentWatermark != null && currentWatermark > stalledAtWatermark)
		return { fire: false, releaseThrottle: false };
	return { fire: true, releaseThrottle: false };
}

// The worker 'exit' handler is the fast path for correcting truth after an owner dies, not the correctness
// boundary: a worker that wedges or is dropped from the pool without its 'exit' ever landing leaves entries
// pointing at an owner that is gone. The reconcile applies this per entry so the bound is one tick either way.
//
// It requires a worker OBJECT that is no longer in the pool it is handed: exited, or absent from placementPool
// because its event loop stopped turning over (harper#4923). `worker: undefined` is
// NOT that: in single-thread mode the entry's subscription runs on the main thread, and that main-thread
// session writes CONNECTED into the same buffer. Stamping it would flap a healthy link DOWN on every tick and
// leave a sticky worker-exit code on it. An entry registered while the pool was empty defers its setup until
// findStaleNodeUrls rebinds it; this must not pre-empt that. (harper-pro#431)
export function hasDeadOwner(entry: { worker?: any }, replicationPool: any[]): boolean {
	return Boolean(entry.worker) && !replicationPool.includes(entry.worker);
}

export function subscriptionOwnersOfDatabase(
	database: string,
	replicationPool: any[] = replicationWorkers(),
	connectionMap: Map<string, DBReplicationStatusMap> = connectionReplicationMap
): any[] {
	const owners = new Set<any>();
	for (const dbReplicationWorkers of connectionMap.values()) {
		const entry = dbReplicationWorkers.get(database);
		if (entry?.worker && !entry.unsubscribed && replicationPool.includes(entry.worker)) owners.add(entry.worker);
	}
	return [...owners];
}
export function findStaleNodeUrls(
	connectionMap: Map<string, DBReplicationStatusMap>,
	replicationPool: any[]
): Set<string> {
	const staleNodeUrls = new Set<string>();
	// No live workers to reassign to — flagging here would cause endless no-op reassignments.
	if (replicationPool.length === 0) return staleNodeUrls;
	for (const [url, dbReplicationWorkers] of connectionMap) {
		for (const entry of dbReplicationWorkers.values()) {
			if (!entry.worker || !replicationPool.includes(entry.worker)) {
				staleNodeUrls.add(url);
				break;
			}
		}
	}
	return staleNodeUrls;
}
// Its retry is armed on the rejection schedule, so a re-drive would only warn; the bound still catches a lost retry.
export function inRejectionWait(
	entry: { lastClose?: { at: number; rejected?: boolean } },
	now: number,
	thresholdMs: number
): boolean {
	const close = entry.lastClose;
	return close !== undefined && close.rejected === true && now - close.at < AUTH_RETRY_MAX_MS + thresholdMs;
}
// Returns the set of node URLs that have a desired replication subscription but have been
// connected:false on a *live* worker for longer than `thresholdMs`. This is the recovery path for a
// connection that wedged without a pending retry — most notably the empty-subscription delayed close
// (intentionallyUnsubscribed) firing during a peer restart and then never re-establishing even though
// the peer is reachable and still subscribed. findStaleNodeUrls does not catch this because the
// worker is alive. Re-driving these through onNodeUpdate creates a fresh connection (the prior one is
// no longer reusable — see replicator.isReusableConnection). A threshold well above the normal
// reconnect backoff keeps this from firing on connections that are merely mid-retry.
// `isDesired` must be the same predicate onDatabase uses to decide shouldSubscribe
// (shouldReplicateFromNode), so a connection intentionally unsubscribed because this node should NOT
// subscribe (replication off, or a sendsTo/subscription targeting another database) is not flagged
// and re-driven forever. See harper-pro#233 / #289.
export function findWedgedNodeUrls(
	connectionMap: Map<string, DBReplicationStatusMap>,
	replicationPool: any[],
	now: number,
	thresholdMs: number,
	isDesired: (node: any, database: string) => boolean
): Set<string> {
	const wedgedNodeUrls = new Set<string>();
	if (replicationPool.length === 0) return wedgedNodeUrls;
	for (const [url, dbReplicationWorkers] of connectionMap) {
		for (const [database, entry] of dbReplicationWorkers) {
			// connected !== true (not === false) so a never-connected entry — connected still undefined
			// because its connect() never fired 'open' — is caught too, not only an entry that flipped
			// false via disconnectedFromNode. downSince falls back to createdAt for that never-connected
			// case so the threshold gate still uses a real timestamp and a fresh/mid-initial-connect entry
			// is never flagged (it clears to connected:true within seconds on a healthy 'open'). See #466.
			const downSince = entry.disconnectedAt ?? entry.createdAt;
			if (
				entry.connected !== true &&
				entry.worker &&
				replicationPool.includes(entry.worker) &&
				downSince != null &&
				now - downSince >= thresholdMs &&
				!inRejectionWait(entry, now, thresholdMs) &&
				isDesired(entry.nodes?.[0], database)
			) {
				wedgedNodeUrls.add(url);
				break;
			}
		}
	}
	return wedgedNodeUrls;
}
// W1 (harper-pro#431): reconcile the main thread's edge-triggered `connected` bit against the
// authoritative shared-memory truth the owning worker writes (readConnectionTruth). Corrections:
// - DOWN (entry true/undefined, truth not connected): the worker wedged/died or the disconnect edge
//   was lost (#289/#233); flip to false and stamp disconnectedAt so the wedge re-drive threshold
//   starts counting from the correction.
// - UP (entry false, truth CONNECTED with fresh liveness): the connect edge was lost or never
//   processed (#289); without a correction, findWedgedNodeUrls force-reconnects a perfectly healthy
//   link once the 30s threshold lapses. This is detection ONLY — the caller routes the restore
//   through connectedToNode (the same path the connect edge uses) so `latency` and, under
//   REPLICATION_FAILOVER, the failover-restore block (consolidating migrated subscriptions back off
//   the failover peer) run too, rather than a partial bit-only mirror. Deliberately NOT applied to a
//   never-connected (undefined) entry: that is mid-connect and owned by the connect/retry path.
// Truth must have reported liveness at least once (lastLiveness > 0) for either correction; a
// never-yet-written buffer says nothing about the link. Applies the DOWN bit-correction in place
// (it is self-contained — the wedge re-drive keys off connected:false + disconnectedAt) and returns
// which correction is needed — or undefined on agreement — so the reconcile loop owns the UP restore
// (via connectedToNode) and the telemetry.
export function reconcileEntryWithTruth(
	entry: { connected?: boolean; disconnectedAt?: number; awaitingOwnReport?: boolean },
	truth: ConnectionTruth | undefined,
	now: number
): 'down' | 'up' | undefined {
	if (!truth || truth.lastLiveness <= 0) return;
	if (entry.connected !== false && !truth.connected) {
		entry.connected = false;
		if (entry.disconnectedAt == null) entry.disconnectedAt = now;
		return 'down';
	}
	if (entry.connected === false && truth.connected && !entry.awaitingOwnReport) return 'up';
	return undefined;
}
// the main-thread twin of replicateOverWS's recordFireForLog. Both reconcile nets
// act on the entry that OWNS the (db, peer) subscription, so their fires are always owner-backed. Wrapped so
// a telemetry failure can never abort a recovery pass.
function recordMainThreadFire(
	mechanism: FireMechanism,
	databaseName: string,
	nodeName: string | undefined,
	entry: any,
	now: number
): string {
	let truth: ConnectionTruth | undefined;
	let counts: { redundant: number; loadBearing: number } | undefined;
	let classification: ReturnType<typeof classifyFire> = 'unknown';
	try {
		const auditStore = nodeName ? getAuditStoreForDatabase(databaseName) : undefined;
		const status = auditStore ? getReplicationSharedStatus(auditStore, databaseName, nodeName) : undefined;
		truth = status && deriveConnectionTruth(status, now);
		classification = classifyFire(truth, true);
		counts = recordFire(status, mechanism, classification);
	} catch (error) {
		logger.trace?.('Failed to record recovery-fire classification for', databaseName, nodeName, error);
	}
	return `${databaseName}: ${formatTruthSnapshot(truth, now)} ${formatFireClassification(
		mechanism,
		classification,
		counts
	)} ${describePriorSignals(entry, now)}`;
}
// (harper-pro#431) `latency` is only copied when the buffer carries one: it is written on pong, so a
// link that has not ponged yet reads 0 and copying that would replace the value connectedToNode mirrored
// from the connect edge with a false instant reading. `backPressureRatio` is copied unconditionally — 0 is
// its meaningful "no back-pressure" value. replicator.ts's cache-miss picker still reads the slot directly.
export function copyLinkMetricsToEntry(
	entry: { latency?: number; backPressureRatio?: number },
	status: Float64Array,
	connected: boolean
) {
	const latency = status[LATENCY_POSITION];
	// Gated on truth because the LATENCY slot has more writers than the owner; see DESIGN.md.
	if (connected && latency > 0) entry.latency = latency;
	entry.backPressureRatio = status[BACK_PRESSURE_RATIO_POSITION];
}
// W1 T1 (#431) fire telemetry: describe what already engaged on this entry before the current net
// fired — the last recovery mechanism and/or the last truth correction, with ages — so a fire log
// answers "was this net the sole detector, or was recovery already underway?" without correlating
// timestamps across log lines by hand. Returns 'prior=none' when nothing has acted on the entry.
export function describePriorSignals(
	entry:
		| { lastRecovery?: { mechanism: string; at: number }; lastTruthCorrection?: { direction: string; at: number } }
		| null
		| undefined,
	now: number
): string {
	if (!entry) return 'prior=none';
	const parts: string[] = [];
	if (entry.lastRecovery && typeof entry.lastRecovery.at === 'number')
		parts.push(`${entry.lastRecovery.mechanism} ${Math.round((now - entry.lastRecovery.at) / 1000)}s ago`);
	if (entry.lastTruthCorrection && typeof entry.lastTruthCorrection.at === 'number')
		parts.push(
			`truth-corrected-${entry.lastTruthCorrection.direction} ${Math.round((now - entry.lastTruthCorrection.at) / 1000)}s ago`
		);
	return parts.length ? `prior={${parts.join('; ')}}` : 'prior=none';
}
// The per-(database, node) replication progress signals the main-thread reconcile reads out of the
// process-shared status buffer (auditStore.getUserSharedBuffer, written by the worker that owns the
// connection — see getReplicationSharedStatus / replicationConnection.ts). `lastReceivedTime` is the
// wall-clock time the last record was applied and `status` is RECEIVING_STATUS_RECEIVING while a batch
// (including a base copy) is mid-apply.
type ReceiveStatus = { status: number; lastReceivedTime: number; version: number };
// A connection is "stalled receiving" when it claims to be actively Receiving but its apply watermark has
// not advanced for the whole threshold. RECEIVED_TIME and RECEIVING_STATUS=RECEIVING are written together
// per applied record, so Receiving implies lastReceivedTime was set (>0); the explicit >0 guard also keeps
// a freshly-zeroed buffer (never received anything) from reading as "stalled since epoch". Typed as a
// predicate so callers can read status.lastReceivedTime without re-narrowing.
export function isReceiveStalled(
	status: ReceiveStatus | undefined,
	now: number,
	thresholdMs: number
): status is ReceiveStatus {
	return (
		status != null &&
		status.status === RECEIVING_STATUS_RECEIVING &&
		status.lastReceivedTime > 0 &&
		now - status.lastReceivedTime >= thresholdMs
	);
}
// Defense-in-depth companion to findWedgedNodeUrls for the OTHER wedge shape: a subscription stuck
// connected:true / Receiving with no apply progress (the ping-alive base-copy stall — harper-pro#453).
// findWedgedNodeUrls only catches connected:false entries; a copy that parks connected:true with the
// received-version watermark suppressed (frozen, e.g. 0 on a fresh clone) is invisible to it, and the
// byte-level receive watchdog can't see it either because keepalive pings keep the socket's bytesRead
// advancing. The worker-local copy-progress watchdog (harper-pro#454) is the primary recovery; this is the
// reconcile-level net for when that watchdog itself fails to fire. Returns url -> set of databases whose
// entry is stalled, so the reconcile re-drives exactly those (a forceReconnect, not a re-subscribe, since a
// connected:true connection is reused unchanged). `getReceiveStatus` reads the shared status buffer and is
// injected so this stays a pure, unit-testable helper. `isDesired` mirrors findWedgedNodeUrls so a
// legitimately-unsubscribed entry is never re-driven.
export function findStalledReceivingNodeUrls(
	connectionMap: Map<string, DBReplicationStatusMap>,
	replicationPool: any[],
	now: number,
	thresholdMs: number,
	isDesired: (node: any, database: string) => boolean,
	getReceiveStatus: (database: string, nodeName: string) => ReceiveStatus | undefined
): Map<string, Set<string>> {
	const stalledByUrl = new Map<string, Set<string>>();
	if (replicationPool.length === 0) return stalledByUrl;
	for (const [url, dbReplicationWorkers] of connectionMap) {
		for (const [database, entry] of dbReplicationWorkers) {
			// connected:false entries are the findWedgedNodeUrls path; only consider live-worker,
			// still-desired connections that have not reported a disconnect.
			if (
				entry.connected === false ||
				(entry.receiveStallGraceUntil != null && now < entry.receiveStallGraceUntil) ||
				!entry.worker ||
				!replicationPool.includes(entry.worker) ||
				!isDesired(entry.nodes?.[0], database)
			)
				continue;
			const nodeName = entry.nodes?.[0]?.name;
			if (!nodeName) continue;
			const status = getReceiveStatus(database, nodeName);
			// Re-drive only when there has been NO apply progress since the last forced reconnect. A kick that
			// resumed the copy advances lastReceivedTime past receiveStallReconnectAt, so a fresh re-stall is
			// still caught; a kick that changed nothing — the peer was already caught up but its shared status
			// is cosmetically stuck at "Receiving" (e.g. the wedge landed on the end_txn boundary), or the
			// stall is not reconnect-recoverable — leaves lastReceivedTime behind, and reconnecting a healthy
			// connection every threshold would just churn it. The first detection (receiveStallReconnectAt
			// unset) always fires. This also subsumes a time throttle: a kick still settling has not advanced
			// lastReceivedTime, so it is not re-driven on the next tick. A new socket also gets one full
			// threshold before this old watermark is eligible again.
			if (
				isReceiveStalled(status, now, thresholdMs) &&
				(entry.receiveStallReconnectAt == null || status.lastReceivedTime > entry.receiveStallReconnectAt)
			) {
				let databases = stalledByUrl.get(url);
				if (!databases) stalledByUrl.set(url, (databases = new Set<string>()));
				databases.add(database);
			}
		}
	}
	return stalledByUrl;
}
// Tear down the failover subscription(s) a restored node left behind on another connection's
// worker, and prune it from that entry's nodes list. The unsubscribe must mirror the subscribe-time
// connectionKey built in replicator.getSubscriptionConnection (connectingUrl + '-' + subscriptionUrl),
// so `url` is the failover entry's own (connecting) url, not the restored node's url.
export function removeRestoredNodeFromFailoverEntry(
	failOverConnections: ReplicationConnectionStatus,
	restoredNode: { name: string },
	database: string,
	unsubscribe: (request: any) => unknown = unsubscribeFromNode
) {
	const failOverNodes = failOverConnections.nodes;
	const filtered = failOverNodes.filter((node) => {
		if (!node) return false;
		if (node.name !== restoredNode.name) return true;
		// clearStatus, like every proxy retirement: the proxy's close must not stamp the relay's live buffer DOWN.
		const request = proxyRetirement(database, failOverConnections.url, node);
		// The owner record names the proxy's worker; node.worker is shared with the restored node's own entry.
		const key = proxyOwnerKey(database, failOverConnections.url, node);
		const owner = proxyOwners.get(key);
		const worker = owner ? owner.worker : node.worker;
		try {
			// single-threaded instances have no worker assigned; unsubscribe directly on this thread
			if (worker) worker.postMessage(request);
			else if (!owner || owner.onMain)
				// unsubscribeFromNode is async: its rejection is not this filter's throw, so log it like retireProxy does.
				Promise.resolve(unsubscribe(request)).catch((error) =>
					logger.warn('Error tearing down a restored node’s failover subscription', database, node.name, error)
				);
		} catch (error) {
			logger.warn('Error tearing down a restored node’s failover subscription', database, node.name, error);
			return true; // still listed, so the next restore tries again
		}
		proxyOwners.delete(key);
		return false;
	});
	if (filtered.length < failOverNodes.length) {
		// if we were in the list, reset the nodes list
		failOverConnections.nodes = filtered;
	}
}
export let disconnectedFromNode; // this is set by thread to handle when a node is disconnected (or notify main thread so it can handle)
export let connectedToNode; // this is set by thread to handle when a node is connected (or notify main thread so it can handle)
const nodeMap = new Map(); // this is a map of all nodes that are available to connect to
const selfCatchupOfDatabase = new Map<string, number>(); // this is a map of databases that need to catch up to themselves, and the time of the last audit entry (to start from)
const routes: Route[] = [];

export function replaceConfiguredRoutes(nextRoutes: Route[]): void {
	routes.splice(0, routes.length, ...nextRoutes);
}

export function deriveEffectiveLeader(args: {
	persistedIsLeader?: boolean;
	hasExplicitLeader: boolean;
	leaderName?: string;
	nodeName?: string;
}): boolean {
	const { persistedIsLeader, hasExplicitLeader, leaderName, nodeName } = args;
	// The "first other node in hdb_nodes" fallback is only a guess and never names a leader: honoring it would
	// make a responder with no leader config treat an add_node requester as its leader and full-copy backwards.
	return (
		persistedIsLeader === true ||
		(persistedIsLeader !== false && (!leaderName || (hasExplicitLeader && nodeName === leaderName)))
	);
}

// A worker can carry an entry's primary connection and a proxied failover subscription over the same URL;
// only the primary's socket-open edge speaks for the connection a stall kick targets.
export function connectReportAdvancesGeneration(
	entry: { worker?: { threadId?: number }; nodes?: { url?: string }[] },
	report: { newSocket?: boolean; threadId?: number; subscriptionUrl?: string }
): boolean {
	return (
		report.newSocket === true &&
		(entry.worker?.threadId === undefined || report.threadId === entry.worker.threadId) &&
		report.subscriptionUrl === entry.nodes?.[0]?.url
	);
}

export function advanceConnectGeneration(entry: ConnectedWorkerStatus, now: number, stallThresholdMs: number): void {
	entry.connectGeneration = (entry.connectGeneration ?? 0) + 1;
	entry.receiveStallReconnectAt = undefined;
	entry.receiveStallGraceUntil = now + stallThresholdMs;
	entry.selfCatchupHeldByWorker = entry.selfCatchupNode;
}

/**
 * Read a single hdb_nodes row synchronously.
 *
 * MUST use getSync, never get: on RocksDB `primaryStore.get()` returns a MaybePromise — the record
 * synchronously when it is in the block cache / memtable, but a *Promise* on a cache miss. Callers here
 * consume the row synchronously (`?.replicates`, `!row`, spread), and a Promise is truthy with no fields,
 * so an un-awaited get() silently disables replication once hdb_nodes grows past the block cache.
 * Exported for unit coverage (unitTests/replication/readNodeRowSync.test.mjs).
 */
export function readNodeRowSync(store, name) {
	return store.getSync(name);
}

/** The normalized route list this node was started with (populated by startOnMainThread). Exposed so
 * the registry-set path (setNode/addNodeBack) can derive the same directional self-record as the
 * config-route path instead of re-deriving from a replication `options` it doesn't have in scope. */
export function getConfiguredRoutes(): Route[] {
	return routes;
}

/**
 * The origins whose logs a relay peer may be told to omit for `databaseName`: this node receives them
 * directly, with full table coverage, so relayed copies are pure duplicates. Owned HERE because only the
 * main thread has the effective per-origin configuration: `routes` lives in this module, and
 * shouldReplicateFromNode gives a config route's receives/receivesFrom precedence over the origin's
 * advertised sends/sendsTo (harper-pro#498). The http workers never decide this themselves; they apply
 * the set carried on the subscribe-to-node payload and the update-exclusion-origins messages (see
 * scheduleExclusionOriginsBroadcast), and with no set supplied they exclude nothing: redundant relay
 * delivery is a duplicate, a wrong exclusion is silent data loss.
 *
 * An origin qualifies only when ALL of:
 *  - the effective local receive decision accepts a direct subscription (shouldReplicateFromNode over
 *    the payload-shaped node, configRouteReplicates attached the same way onDatabase does);
 *  - the origin's own row advertises delivering this database to us with no table exclusions
 *    (qualifiesForMultiHopExclusion; the sender derives its send-side skip from its own view, which we
 *    cannot read, so its advertised row is the conservative proxy for send coverage);
 *  - our receive-side filter drops nothing from it (routeReplicates.receivesFrom excludeTables; those
 *    tables arrive on the direct path and are discarded, so the relay copy is the only real delivery).
 */
export function computeExclusionOrigins(databaseName: string): string[] {
	const thisNodeName = getThisNodeName();
	const origins: string[] = [];
	const shardedFailover = shardingLayout(databaseName) && env.get(CONFIG_PARAMS.REPLICATION_FAILOVER);
	if (!thisNodeName) return origins;
	for (const node of getHDBNodeTable().search([])) {
		if (!node.name || node.name === thisNodeName) continue;
		if (shardedFailover && connectionReplicationMap.get(getNodeURL(node))?.get(databaseName)?.connected === false)
			continue;
		const matchingRoute = routes.find((r) => r.name === node.name);
		const routeReplicates =
			typeof matchingRoute?.replicates === 'object'
				? matchingRoute.replicates
				: node.replicates && typeof node.replicates === 'object'
					? node.replicates
					: null;
		const configRouteReplicates = matchingRoute ? matchingRoute.replicates : undefined;
		if (!shouldReplicateFromNode({ ...node, routeReplicates, configRouteReplicates } as any, databaseName)) continue;
		if (!qualifiesForMultiHopExclusion(node, thisNodeName, databaseName)) continue;
		if (getExcludedTablesForRouteEntries(routeReplicates?.receivesFrom, node.name, databaseName)) continue;
		origins.push(node.name);
	}
	return origins;
}

/**
 * Whether this node subscribes to `databaseName` directly from `nodeName`. Off the main thread the configured routes,
 * which take precedence over the peer's row, are not loaded, so it answers false only for what routes cannot change
 * (no row for the peer, a database this node does not replicate with it) and undefined otherwise.
 */
export function receivesDirectlyFrom(nodeName: string, databaseName: string): boolean | undefined {
	const node = getHDBNodeTable().primaryStore.getSync(nodeName);
	if (!node) return false;
	// a database it does not replicate with that peer never arrives from it, whether or not it exists here
	if (
		!isExplicitDatabaseSubscription(node.subscriptions, databaseName) &&
		!(
			isReplicatedDatabase(
				env.get(CONFIG_PARAMS.REPLICATION_DATABASES),
				databaseName,
				() => node.shard === env.get(CONFIG_PARAMS.REPLICATION_SHARD),
				false
			) && selfNodeReplicates(getHDBNodeTable().primaryStore, getThisNodeName())
		)
	)
		return false;
	// a database not created here yet may still arrive, so its absence is not an answer
	if (!getDatabases()[databaseName]) return undefined;
	if (!isMainThread) return undefined;
	const matchingRoute = routes.find((route) => route.name === nodeName);
	const routeReplicates =
		typeof matchingRoute?.replicates === 'object'
			? matchingRoute.replicates
			: node.replicates && typeof node.replicates === 'object'
				? node.replicates
				: null;
	const configRouteReplicates = matchingRoute ? matchingRoute.replicates : undefined;
	return shouldReplicateFromNode({ ...node, routeReplicates, configRouteReplicates } as any, databaseName);
}

function updateShardingFailover(database: string): void {
	const entries = [...connectionReplicationMap.values()].map((databases) => databases.get(database)).filter(Boolean);
	const canRelay =
		env.get(CONFIG_PARAMS.REPLICATION_FAILOVER) &&
		entries.some((entry) => entry.connected === true && shardingPeerCanRelay(database, entry.nodes[0]?.name));
	for (const entry of entries) {
		const origin = entry.nodes[0]?.name;
		if (origin) recordShardingWait(database, origin, entry.connected === false && !canRelay);
	}
	scheduleExclusionOriginsBroadcast();
}

// Re-derive the exclusion-origin set for every database with a live subscription entry and push it to
// the owning workers. Coalesced through a timer because one hdb_nodes write often arrives as several
// onNodeUpdate calls (and startup replays every row); the recompute reads current state, so the last
// broadcast wins. Worker application is a diff against the connection's last-sent list, so repeated
// identical sets are no-ops on the wire.
let exclusionBroadcastScheduled = false;
function scheduleExclusionOriginsBroadcast() {
	if (exclusionBroadcastScheduled) return;
	exclusionBroadcastScheduled = true;
	const timer = setTimeout(() => {
		exclusionBroadcastScheduled = false;
		try {
			const originsByDatabase = new Map<string, string[]>();
			// One message per (worker, database): application is database-wide on the worker, so
			// entries for different peer URLs on the same worker would repeat identical work.
			const notifiedByTarget = new Map<any, Set<string>>();
			for (const dbReplicationWorkers of connectionReplicationMap.values()) {
				for (const [databaseName, entry] of dbReplicationWorkers) {
					const target = entry.worker ?? updateExclusionOrigins;
					let notified = notifiedByTarget.get(target);
					if (!notified) notifiedByTarget.set(target, (notified = new Set()));
					if (notified.has(databaseName)) continue;
					notified.add(databaseName);
					let origins = originsByDatabase.get(databaseName);
					if (!origins) {
						try {
							origins = computeExclusionOrigins(databaseName);
						} catch (error) {
							// Fail OPEN per database: pushing the empty set turns exclusions off (relay
							// duplicates) until a later broadcast recomputes. Keeping the last-sent set
							// instead could pin an exclusion for an origin that lost direct coverage,
							// which is silent data loss.
							logger.error('Error computing exclusion origins for', databaseName, error);
							origins = [];
						}
						originsByDatabase.set(databaseName, origins);
					}
					const message = { type: 'update-exclusion-origins', database: databaseName, origins };
					if (entry.worker) entry.worker.postMessage(message);
					else updateExclusionOrigins(message);
				}
			}
		} catch (error) {
			// Backstop for delivery failures (e.g. a torn-down worker mid-iteration); a worker that
			// misses a broadcast this way is one whose connections are going away with it. Compute
			// failures are handled per database above, failing open to the empty set.
			logger.error('Error broadcasting exclusion-origin update', error);
		}
	}, 0);
	timer.unref?.();
}

/**
 * Derive a node's OWN hdb_nodes `replicates` record from its config routes. Instead of a blanket
 * `replicates: true` (which advertises a full mesh), produce a DIRECTIONAL record so that when the
 * `system` database is replicated for discovery the record propagates cluster-wide and the existing
 * controlled-flow gates (shouldReplicateFromNode / the send-side authority gate — harper-pro#498)
 * keep a discovered non-neighbor peer from opening a direct connection: they consult this node's
 * advertised sendsTo/receivesFrom rather than a permissive boolean. This is what lets `system`
 * replicate (users/roles/schema propagate everywhere) while user databases stay on the configured
 * roadside→middle→core topology.
 *
 * The directional record is OPT-IN: it is produced only when the node has at least one DIRECTIONAL
 * route (a `replicates` object — the controlled-flow form, whether `{sends/receives}` booleans or
 * `{sendsTo/receivesFrom}` entries). A node with no routes, or only non-directional routes
 * (full-replication `true` or subscriptions-only), keeps the legacy `replicates: true` (full mesh), so
 * existing clusters — including seed-based transitive auto-mesh — are unaffected. Once a directional
 * route exists, full-replication neighbors on the SAME node still contribute both-direction entries
 * (they are fully replicated), while everyone else is constrained. Entry target/source default to the
 * route's peer so the propagated record is fully qualified (peer + database) for the discovered-peer
 * gates. A directional route that authorizes nothing yields an empty record (NOT `true`), so a node
 * configured to replicate nothing does not silently re-advertise a full mesh.
 */
export function computeSelfReplicates(routeList: Iterable<any>): true | { sendsTo: any[]; receivesFrom: any[] } {
	const sendsTo: any[] = [];
	const receivesFrom: any[] = [];
	let sawDirectional = false;
	for (const route of routeList) {
		const rep = route.replicates;
		const peer = route.name;
		if (rep && typeof rep === 'object') {
			sawDirectional = true;
			if (rep.sends) sendsTo.push({ target: peer });
			if (rep.receives) receivesFrom.push({ source: peer });
			// Array.isArray (not `|| []`): route config comes from YAML and isn't schema-validated, so a
			// misconfigured non-array sendsTo/receivesFrom (object or string) must not crash boot in a
			// `for...of`. Matches the same guard in routeEntriesIncludePeer.
			for (const e of Array.isArray(rep.sendsTo) ? rep.sendsTo : []) {
				const entry = typeof e === 'string' ? { target: e } : { ...e };
				if (!entry.target) entry.target = peer;
				sendsTo.push(entry);
			}
			for (const e of Array.isArray(rep.receivesFrom) ? rep.receivesFrom : []) {
				const entry = typeof e === 'string' ? { source: e } : { ...e };
				if (!entry.source) entry.source = peer;
				receivesFrom.push(entry);
			}
		} else if (rep === true || rep == undefined) {
			// full-replication neighbor: advertise both directions to it (only matters once this node has
			// at least one directional route, i.e. sawDirectional — otherwise we return legacy `true` below).
			sendsTo.push({ target: peer });
			receivesFrom.push({ source: peer });
		}
		// rep === false is a subscriptions-only route; it contributes nothing to the directional
		// record and is not itself a directional declaration (handled by the node.subscriptions path).
	}
	// Opt-in: no directional route → preserve the legacy full-mesh self-record.
	if (!sawDirectional) return true;
	return { sendsTo, receivesFrom };
}

/** Structural equality for a self-record `replicates` value, used to decide whether a config change
 * requires rewriting this node's hdb_nodes row. Both operands are produced by computeSelfReplicates
 * (deterministic entry order) or are the legacy boolean, so a stable JSON compare is sufficient. */
function replicatesEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== typeof b) return false;
	return JSON.stringify(a) === JSON.stringify(b);
}

export async function startOnMainThread(options) {
	// we do all of the main management of tracking connections and subscriptions on the main thread and delegate
	// the actual work to the worker threads
	let nextWorkerIndex = 0;
	setSessionHolderReader((nodeName, database) => {
		const node = nodeMap.get(nodeName);
		const entry = node ? connectionReplicationMap.get(getNodeURL(node))?.get(database) : undefined;
		if (!entry || hasDeadOwner(entry, placementPool())) return undefined;
		return entry.worker;
	});
	// Round-robin regardless of record-lock ownership: a control entry applied off the coordinating
	// worker is relayed to it (harper-pro#977).
	function placeSubscription(_databaseName: string, replicationPool: any[]) {
		// `% 0` would leave the index NaN for the life of the process
		if (replicationPool.length === 0) return undefined;
		nextWorkerIndex = nextWorkerIndex % replicationPool.length; // wrap around as necessary
		return replicationPool[nextWorkerIndex++];
	}
	const databases = getDatabases();
	const epochSyncs: Array<{ database: string; synced: Promise<void> }> = [];
	const rootPath = env.getHdbBasePath();
	watchLogSyncFailures(rootPath);
	const syncFailure = rootPath ? readSyncFailureMarker(rootPath) : { present: true };
	const continuity: StartContinuity = { bootId: readBootId(), syncFailure: syncFailure.present };
	// before any epoch opens: read from the one `system` holds from the previous start
	continuity.sameBootAsPreviousStart = sameBootAsPreviousStart(continuity);
	let epochFailed = false;
	// find all the databases last recorded audit entry so that we can inquire from the first node for self catch-up
	// of any records that may have been missed
	for (const dbName of Object.getOwnPropertyNames(databases)) {
		const database = databases[dbName];
		for (const tableName in database) {
			const table = database[tableName];
			if (table.auditStore) {
				selfCatchupOfDatabase.set(dbName, lastTimeInAuditStore(table.auditStore) as number);
				try {
					const synced = openOwnOriginRecoveryEpoch(dbName, table.auditStore, table.dbisDB, continuity, () =>
						ownWriteRecipientNames(dbName)
					);
					if (synced) epochSyncs.push({ database: dbName, synced });
				} catch (error) {
					epochFailed = true;
					markOwnOriginRecoveryFailed(dbName);
					logger.error?.(
						`Own-origin recovery: could not open the recovery epoch of ${dbName}; cluster locks refuse this node's own lineage there until a restart opens one`,
						error
					);
				}
				break;
			}
		}
	}
	const syncResults = await Promise.allSettled(epochSyncs.map(({ synced }) => synced));
	syncResults.forEach((result, index) => {
		if (result.status === 'fulfilled') return;
		const { database } = epochSyncs[index];
		epochFailed = true;
		markOwnOriginRecoveryFailed(database);
		logger.error?.(
			`Own-origin recovery: could not sync the recovery epoch of ${database}; cluster locks refuse this node's own lineage there until a restart opens one`,
			result.reason
		);
	});
	// every epoch this marker called for is now durable, so a later start on this boot may continue them
	if (syncFailure.token !== undefined && !epochFailed) clearSyncFailureMarker(rootPath, syncFailure.token);
	startDurableFloorSampler();
	// we need to wait for the threads to start before we can start adding nodes
	// but don't await this because this start function has to finish before the threads can start
	whenThreadsStarted.then(async () => {
		// Publish all routes at once because the previous keyed watcher remains live across component reloads.
		const nextRoutes: Route[] = [];
		const tentativeRouteNodes = [];
		const nodes = [];
		// if we are getting notified of system table updates, hdbNodes could be absent
		for await (const node of databases.system.hdb_nodes?.search([]) || []) {
			nodes.push(node);
		}
		const thisName = getThisNodeName();
		// Fail loud on identity mismatch (harper-pro#351 defense-in-depth). If there are peers
		// registered in hdb_nodes but none of them is THIS node (by name or url), then this
		// node's identity does not match what the cluster knows it as. Downstream that means
		// `getHDBNodeTable().primaryStore.get(thisName)?.replicates` is undefined, which is
		// treated as "replication off" and silently unsubscribes from every peer for user
		// databases while system keeps syncing — the node looks healthy but quietly drops
		// replicated writes (silent split-brain). Surface it loudly instead of failing silent.
		// This early check is a no-op when hdb_nodes hasn't loaded yet on this boot path (empty
		// nodes → brand-new-node case); the authoritative check is at the unsubscribe decision
		// point in onDatabase below, which has the loaded hdb_nodes rows in hand (harper-pro#351).
		reportIdentityMismatchOnce(nodes);
		function ensureThisNode() {
			// If it doesn't exist and or needs to be updated.
			// getSync (not get): on RocksDB, get() returns a Promise on a block-cache miss, which is
			// truthy and has no .url/.shard, so the existence + diff checks below would misfire as
			// hdb_nodes grows out of cache. This is a tiny system record; a sync point read is fine.
			const existing = getHDBNodeTable().primaryStore.getSync(thisName);
			if (existing !== null) {
				// if this was null it has previously been deleted, and we don't want to recreate nodes for deleted nodes
				const url = options.url ?? getThisNodeUrl();
				// Recompute the DIRECTIONAL self-record from the current config routes and compare it
				// structurally, not just url/shard: a topology change (e.g. legacy `true` → directional, or a
				// changed route direction) leaves url/shard untouched, so without this the existing row would
				// keep a stale record forever. startOnMainThread runs once per process (componentLoader's
				// `mainThreadInitialized`, harper-pro#460), and replication routes are process config, so a
				// route change takes effect on the next restart — where this rewrite fires.
				const selfReplicates = computeSelfReplicates(iterateRoutes(options));
				const privateUrls = ownPrivateUrls();
				if (
					existing === undefined ||
					existing.url !== url ||
					existing.shard !== options.shard ||
					!replicatesEqual(existing.replicates, selfReplicates) ||
					!samePrivateUrls(existing?.private_urls, privateUrls)
				) {
					const record: any = { name: thisName, url, shard: options.shard, replicates: selfReplicates };
					// ensureNode patches, so an advertisement removed from config has to be cleared explicitly
					if (privateUrls || existing?.private_urls) record.private_urls = privateUrls ?? null;
					return ensureNode(thisName, record);
				}
			}
		}
		if (getHDBNodeTable().primaryStore.getSync(thisName)) ensureThisNode(); // if this node record already exists, check for config changes (getSync: a get() Promise on a cache miss is always truthy)
		for (const route of iterateRoutes(options) as any) {
			try {
				const replicateAll = !route.subscriptions;
				if (replicateAll) {
					await ensureThisNode();
				}
				if (replicateAll) {
					if (route.replicates == undefined) route.replicates = true;
				}
				nextRoutes.push(route);
				if (nodes.find((node) => node.name === route.name)) continue;
				tentativeRouteNodes.push(route);
			} catch (error) {
				console.error(error);
			}
		}
		replaceConfiguredRoutes(nextRoutes);
		for (const route of tentativeRouteNodes) onNodeUpdate(route);
		// keyed 'subscription-manager' so a deploy_component reload (which re-fires this callback)
		// supersedes only this watcher, while the CA-monitor and replication-confirmation watchers
		// keyed elsewhere keep running concurrently (harper-pro#460).
		subscribeToNodeUpdates(onNodeUpdate, 'subscription-manager');
	});
	let isFullyReplicating;
	/**
	 * This is called when a new node is added to the hdbNodes table
	 * @param node
	 */
	function onNodeUpdate(node, hostname = node?.name, forceResubscribe = false, subscribeStagger?: SetupSweep) {
		// Any row change (including a delete) can flip an origin's exclusion eligibility for any
		// database. Deferred through a timer, so it reads the map state after this call's own
		// subscribe/unsubscribe bookkeeping has been applied.
		scheduleExclusionOriginsBroadcast();
		const isSelf =
			(getThisNodeName() && hostname === getThisNodeName()) || (getThisNodeUrl() && node?.url === getThisNodeUrl());
		if (isSelf) {
			// this is just this node, we don't need to connect to ourselves, but if we get removed, we need to remove all fully replicating connections,
			// so we update each one
			const shouldFullyReplicate = Boolean(node?.replicates);
			if (isFullyReplicating !== undefined && isFullyReplicating !== shouldFullyReplicate) {
				for (const node of getHDBNodeTable().search([])) {
					if (node.replicates && node.name !== hostname) onNodeUpdate(node, node.name);
				}
			}
			isFullyReplicating = shouldFullyReplicate;
		}
		logger.info('Setting up node replication for', node);
		if (!node) {
			// deleted node
			const removedNode = nodeMap.get(hostname);
			nodeMap.delete(hostname);
			let url = removedNode ? getNodeURL(removedNode) : undefined;
			let dbReplicationWorkers = url && connectionReplicationMap.get(url);

			// Fall back to the entry scan for legacy/incomplete nodeMap state. Normally the URL is
			// resolved above, which keeps cleanup working even when worker reassignment emptied the map.
			if (!dbReplicationWorkers) {
				for (const [candidateUrl, entries] of connectionReplicationMap) {
					let foundNode = false;
					for (const { nodes } of entries.values()) {
						if (nodes[0]?.name === hostname) {
							foundNode = true;
							break;
						}
					}
					if (foundNode) {
						url = candidateUrl;
						dbReplicationWorkers = entries;
						break;
					}
				}
			}
			// Before the early return: a proxy relaying it does not depend on this node holding an entry of its own.
			retireProxiesOf(hostname);
			if (!dbReplicationWorkers || !url) return;
			for (const [database, entry] of dbReplicationWorkers) {
				// The proxies it relayed go to the next relay before its own session is torn down.
				moveHostedProxies(entry, database, hostname, true);
				const { worker, nodes } = entry;
				clearTimeout(entry.reDriveTimer);
				dbReplicationWorkers.delete(database);
				logger.warn('Node was deleted, unsubscribing from node', hostname, database, url);
				// `clearStatus` has the owning session drop its claim on the shared buffer, so nothing it writes
				// during teardown can land on the buffer a re-added membership resolves. Sent before the clear
				// below, and the clear is contained, so neither can leave the old owner still subscribed.
				//
				// The `else` matters: an entry created while the HTTP pool was empty is owned by the MAIN
				// thread (onDatabase calls subscribeToNode inline), and without it that session is never told
				// to stop — it keeps its socket, keeps replicating with the removed peer, and keeps re-stamping
				// the buffer the removal just zeroed. Mirrors the sibling unsubscribe site below.
				const request = {
					type: 'unsubscribe-from-node',
					node: hostname,
					nodes,
					database,
					url,
					clearStatus: true,
				};
				if (worker) worker.postMessage(request);
				else unsubscribeFromNode(request);
				// The buffer is keyed by (database, peer) and process-scoped, so a re-add inside this process
				// resolves the SAME one and would otherwise read the departed membership's values.
				try {
					const auditStore = getAuditStoreForDatabase(database);
					if (auditStore) clearReplicationSharedStatus(auditStore, database, hostname);
				} catch (error) {
					logger.warn('Error clearing replication status for removed node', hostname, database, error);
				}
			}
			dbReplicationWorkers.iterator?.remove();
			connectionReplicationMap.delete(url);
			subscribeSetupScheduler.cancelUrl(url);
			return;
		}
		if (isSelf) return;
		let dbReplicationWorkers = connectionReplicationMap.get(getNodeURL(node));
		if (dbReplicationWorkers) dbReplicationWorkers.iterator.remove(); // we need to remove the old iterator so we can create a new one
		if (
			!(
				node.replicates === true ||
				node.replicates?.sends ||
				node.replicates?.receives || // a receive-only directional route still needs a connection (harper-pro#498)
				node.replicates?.sendsTo?.length ||
				node.replicates?.receivesFrom?.length
			) &&
			!node.subscriptions?.length &&
			!dbReplicationWorkers
		)
			return; // we don't have any subscriptions and we haven't connected yet, so just return
		logger.info(`Added node ${node.name} at ${getNodeURL(node)} for process ${getThisNodeName()}`);
		if (node.replicates && node.subscriptions) {
			node = { ...node, subscriptions: null }; // if we have replicates flag set and have subscriptions, remove the subscriptions, they are just there for NATS
		}
		if (node.name) {
			// don't add to a map if we don't have a name (yet)
			// replace any node with same url
			for (const [key, existingNode] of nodeMap) {
				if (node.url === existingNode.url) {
					nodeMap.delete(key);
					break;
				}
			}
			const previousNode = nodeMap.get(node.name);
			const previousUrl = previousNode && getNodeURL(previousNode);
			if (previousUrl && previousUrl !== getNodeURL(node)) subscribeSetupScheduler.cancelUrl(previousUrl);
			nodeMap.set(node.name, node);
		}
		const databases = getDatabases();
		if (!dbReplicationWorkers) {
			dbReplicationWorkers = new Map();
			connectionReplicationMap.set(getNodeURL(node), dbReplicationWorkers);
		}
		let leaderContext: { hasExplicitLeader: boolean; leaderName?: string; nodeName?: string } | undefined;
		function getLeaderContext() {
			if (leaderContext) return leaderContext;
			const leaderUrl: string | undefined = cliArgs.HDB_LEADER_URL ?? process.env.HDB_LEADER_URL ?? routes[0]?.url;
			const hasExplicitLeader = !!leaderUrl;
			let leaderName: string | undefined;
			if (leaderUrl) {
				leaderName = new URL(leaderUrl).hostname;
			} else {
				for (const candidate of getHDBNodeTable().primaryStore.getKeys({})) {
					if (candidate !== getThisNodeName()) {
						leaderName = candidate;
						break;
					}
				}
			}
			const nodeName = node.name ?? (node.url && new URL(node.url).hostname);
			return (leaderContext = { hasExplicitLeader, leaderName, nodeName });
		}
		dbReplicationWorkers.iterator = forEachReplicatedDatabase(options, (database, databaseName, replicateByDefault) => {
			if (replicateByDefault) {
				onDatabase(databaseName, true, forceResubscribe);
			} else {
				onDatabase(databaseName, false, forceResubscribe);
			}
		});
		// check to see if there are any explicit subscriptions to databases that don't exist yet
		if (node.subscriptions) {
			// if we can't find any more granular subscriptions, then we skip this database
			// check to see if we have any explicit node subscriptions
			for (const sub of node.subscriptions) {
				const databaseName = sub.database || sub.schema;
				if (!databases[databaseName]) {
					logger.warn(`Database ${databaseName} not found for node ${node.name}, making a subscription anyway`);
					onDatabase(databaseName, false, forceResubscribe);
				}
			}
		}
		// When this peer is our leader, bootstrap subscriptions for configured databases
		// that don't exist locally yet — they need a full-table copy from the leader.
		// forEachReplicatedDatabase above only iterates local databases, so an empty node
		// joining a populated leader would never schedule the catchup without this.
		if (node.isLeader && Array.isArray(options?.databases)) {
			for (const dbConfig of options.databases) {
				const databaseName = typeof dbConfig === 'string' ? dbConfig : dbConfig?.name;
				if (databaseName && !databases[databaseName]) {
					logger.warn(
						`isLeader: bootstrapping full-copy subscription for non-existent database ${databaseName} from ${node.name}`
					);
					onDatabase(databaseName, true, forceResubscribe);
				}
			}
		}

		function onDatabase(databaseName, tablesReplicateByDefault, forceResubscribe = false) {
			logger.trace('Setting up replication for database', databaseName, 'on node', node.name);
			let existingEntry = dbReplicationWorkers.get(databaseName);
			const retainedSelfCatchupNode = existingEntry?.selfCatchupNode;
			let worker;
			// Find the matching route config for this peer so we can pass its receivesFrom/sendsTo
			// exclusions to the worker thread (via the node subscription payload). For dynamic
			// routes (add_node), fall back to the node's own hdb_nodes replicates object.
			const matchingRoute = routes.find((r) => r.name === node.name);
			const routeReplicates =
				typeof matchingRoute?.replicates === 'object'
					? matchingRoute.replicates
					: node.replicates && typeof node.replicates === 'object'
						? node.replicates
						: null;
			// Config-route directionality kept DISTINCT from routeReplicates: the receive gate
			// (shouldReplicateFromNode) reads the route's receives/receivesFrom and must NOT fall back
			// to an hdb_nodes object (whose direction is encoded as sends/sendsTo) the way routeReplicates
			// does for table-exclusion. undefined when no config route matches this peer. harper-pro#498.
			const configRouteReplicates = matchingRoute ? matchingRoute.replicates : undefined;
			const nodes = [{ replicateByDefault: tablesReplicateByDefault, ...node, routeReplicates, configRouteReplicates }];
			let shouldSubscribe = shouldReplicateFromNode(nodes[0] as any, databaseName);
			if (shouldSubscribe || existingEntry?.nodes?.[0]?.isLeader) {
				const { hasExplicitLeader, leaderName, nodeName } = getLeaderContext();
				nodes[0].isLeader = deriveEffectiveLeader({
					persistedIsLeader: node.isLeader,
					hasExplicitLeader,
					leaderName,
					nodeName,
				});
				if (!shouldSubscribe) shouldSubscribe = shouldReplicateFromNode(nodes[0] as any, databaseName);
			}
			// Existing-entry re-drives also consume this payload, so resolve its URL before the early return.
			nodes[0].url ??= getNodeURL(nodes[0] as any);
			const replicationPool = placementPool();
			// Defensively detect entries that point at a worker no longer in the replication pool.
			// This happens when the worker.on('exit') handler below never fired (hung WebSocket
			// refs blocking exit), the identity check rejected the reassignment, or its
			// setTimeout retry was lost. We also catch the case where the entry has no worker
			// assigned at all (all workers were down at registration time) so it gets rebound
			// once workers come back. Without these checks, the early-return branch keeps the
			// entry stuck and the subscription never recovers.
			// Keeps the outgoing buffer alive across the delete/recreate below; a fresh resolve still wins,
			// since a peer renamed while its worker was down owns a different buffer.
			let carriedSharedStatus: Float64Array | undefined;
			let replacesLiveOwner = false;
			let retiredProxies: any[] | undefined;
			let hostedProxies: any[] | undefined; // the outgoing entry's nodes, whose failover proxies the replacement keeps
			if (existingEntry && replicationPool.length > 0 && !replicationPool.includes(existingEntry.worker as any)) {
				clearTimeout(existingEntry.reDriveTimer);
				dbReplicationWorkers.delete(databaseName);
				carriedSharedStatus = existingEntry.sharedStatus;
				retiredProxies = retireStalledOwner(existingEntry, databaseName, getNodeURL(node), node.name);
				hostedProxies = existingEntry.nodes;
				const retiredLiveOwner = retiredProxies !== undefined;
				replacesLiveOwner = awaitsOwnReport(existingEntry, retiredLiveOwner);
				if (retiredLiveOwner)
					logger.warn(
						`Subscription for ${databaseName} on node ${node.name} is on a worker that stopped yielding; reassigning`
					);
				else logger.warn(`Subscription for ${databaseName} on node ${node.name} has no live worker; reassigning`);
				existingEntry = undefined;
			}
			if (existingEntry) {
				worker = existingEntry.worker;
				existingEntry.nodes = withHostedProxies(nodes, existingEntry.nodes);
				// Reached again once a database that did not exist at creation appears, which is the earliest
				// the main thread can hold its buffer. Never clears an anchor a failed resolve cannot replace.
				const resolvedSharedStatus = resolveSharedStatus(databaseName, nodes[0]?.name);
				if (resolvedSharedStatus) existingEntry.sharedStatus = resolvedSharedStatus;
				// Normally an existing subscribed entry is left alone. Only the wedge reconcile passes
				// forceResubscribe for a connection that has been connected:false past the threshold: that
				// falls through to re-post subscribe-to-node on the same worker (the worker then reuses a
				// still-retrying connection or builds a fresh one — replicator.isReusableConnection). We
				// deliberately do NOT re-subscribe every connected:false entry on an ordinary onNodeUpdate —
				// doing so disrupts in-flight replication (e.g. an active legacy-node base copy).
				if (
					shouldSubscribe &&
					!existingEntry.unsubscribed &&
					!(forceResubscribe && existingEntry.connected === false)
				) {
					// An armed setup would otherwise fire with the payload from before this update.
					subscribeSetupScheduler.refreshPending(getNodeURL(node), databaseName, nodes);
					return;
				}
				if (shouldSubscribe && existingEntry.unsubscribed) {
					existingEntry.unsubscribed = false;
					existingEntry.disconnectedAt = undefined;
					existingEntry.createdAt = Date.now();
					if (existingEntry.lastClose?.rejected)
						existingEntry.lastClose = { ...existingEntry.lastClose, rejected: false };
				}
			} else if (shouldSubscribe) {
				worker = placeSubscription(databaseName, replicationPool);
				if (!worker) {
					logger.warn('No replication workers available to subscribe to node', node.name, getNodeURL(node));
				}
				dbReplicationWorkers.set(databaseName, {
					worker,
					nodes,
					url: getNodeURL(node),
					selfCatchupNode: retainedSelfCatchupNode,
					// "Down since" baseline for the wedge reconcile. A subscription that is created here but
					// never reaches 'open' (so connectedToNode never clears it and disconnectedFromNode never
					// stamps disconnectedAt) would otherwise be invisible to findWedgedNodeUrls. See harper-pro#466.
					createdAt: Date.now(),
					assignment: ++nextAssignment,
					awaitingOwnReport: replacesLiveOwner || undefined,
					// Before the subscribe dispatched below. Resolves nothing for a database the main thread
					// cannot see yet (clone/leader bootstrap), which leaves the worker sole holder until one
					// of the re-takes above reaches it.
					sharedStatus: resolveSharedStatus(databaseName, nodes[0]?.name) ?? carriedSharedStatus,
				});
				ensureWorkerExitHandler(worker);
				if (hostedProxies) {
					// Kept in the entry, apart from the primary's payload, so a restored node still tears its proxy down.
					dbReplicationWorkers.get(databaseName).nodes = withHostedProxies(nodes, hostedProxies);
					for (const proxied of retiredProxies ?? [])
						queueProxyMove(dbReplicationWorkers.get(databaseName), databaseName, proxied);
				}
			}
			if (shouldSubscribe) {
				const { leaderName, nodeName } = getLeaderContext();
				// Stagger the subscribe when reassigning (subscribeStagger set) so N databases on one peer
				// don't dial N catchup connections simultaneously. See #446.
				const subscribeDelay = subscribeSetupScheduler.schedule(
					getNodeURL(node),
					databaseName,
					nodes,
					subscribeStagger
				);
				if (subscribeDelay !== undefined) {
					logger.warn(`Setting up subscription with leader ${leaderName} for node ${nodeName} in ${subscribeDelay}ms`);
				}
			} else {
				logger.info('Node no longer should be used, unsubscribing from node', {
					replicates: node.replicates,
					databaseName,
					node,
					subscriptions: node.subscriptions,
					hasDatabase: !!databases[databaseName],
					thisReplicates: getHDBNodeTable().primaryStore.getSync(getThisNodeName())?.replicates,
				});
				const nodeStore = getHDBNodeTable().primaryStore;
				// readNodeRowSync (getSync, not get): an un-awaited get() Promise on a block-cache miss has no
				// .replicates, so `!selfNodeRow?.replicates` would silently disable replication. This is the
				// authoritative silent-disable gate — it MUST read sync. See readNodeRowSync above.
				const selfNodeRow = readNodeRowSync(nodeStore, getThisNodeName());
				if (!selfNodeRow?.replicates) {
					// if we are not fully replicating because it is turned off, make sure we set this
					// flag so that we actually turn on subscriptions if full replication is turned on
					isFullyReplicating = false;
					logger.info('Disabling replication, this node name', getThisNodeName(), selfNodeRow, databaseName);
					// harper-pro#351: this is the authoritative silent-disable point — it runs with the
					// loaded hdb_nodes rows in hand, unlike the brand-new-node startup check which sees an
					// empty table. Reaching it with NO self row (as opposed to a self row with
					// replicates:false, the legitimate "replication off") while OTHER nodes are registered
					// means this node's identity doesn't match what the cluster knows it as, so replication
					// is being silently disabled for a harmful reason. Surface it loudly. Only enumerate the
					// table when the self row is actually absent, so the legitimate replication-off path
					// stays a cheap point read.
					if (!selfNodeRow) {
						const registeredNodes = Array.from(nodeStore.getKeys({})).map((name) => ({
							name,
							...readNodeRowSync(nodeStore, name),
						}));
						reportIdentityMismatchOnce(registeredNodes);
					}
				}
				// Keep the entry for URL/iterator cleanup, but bypass the reuse fast path after an
				// explicit unsubscribe so restoring membership can schedule subscribe-to-node again.
				// Its hosted proxies would keep relaying through a peer this node dropped. Only a peer that stopped
				// relaying hands them on; this node no longer replicating the database moves nothing.
				const keepsRelaying = Boolean(selfNodeRow?.replicates) && Boolean(databases[databaseName]);
				retireProxiesOf(node.name, databaseName);
				if (existingEntry) {
					existingEntry.unsubscribed = true;
					moveHostedProxies(existingEntry, databaseName, node.name, keepsRelaying);
				} else if (hostedProxies) {
					// A stale owner's entry was dropped above, and no replacement takes its proxies.
					moveHostedProxies({ url: getNodeURL(node), nodes: hostedProxies }, databaseName, node.name, keepsRelaying);
				}
				subscribeSetupScheduler.cancel(getNodeURL(node), databaseName);
				if (existingEntry) {
					clearTimeout(existingEntry.reDriveTimer);
					existingEntry.reDriveTimer = undefined;
				}
				const request = {
					type: 'unsubscribe-from-node',
					database: databaseName,
					url: getNodeURL(node),
					name: node.name,
					nodes,
				};
				if (worker) {
					worker.postMessage(request);
				} else unsubscribeFromNode(request);
			}
		}
	}
	// only assign these if we are on the main thread
	disconnectedFromNode = function (connection) {
		// if a node is disconnected, we need to reassign the subscriptions to another node
		// we try to do this in a deterministic way so that we don't end up with a cycle that short circuits
		// a node that may have more recent updates, so we try to go to the next node in the list, using
		// a sorted list of node names that all nodes should have and use.
		try {
			logger.info('Disconnected from node', connection.name, connection.url, 'finished', !!connection.finished);
			const nodeMapKeys = Array.from(nodeMap.keys());
			const nodeNames = nodeMapKeys.sort();
			const existingIndex = nodeNames.indexOf(connection.name || urlToNodeName(connection.url));
			if (existingIndex === -1) {
				logger.warn('Disconnected node not found in node map', connection.name, nodeMapKeys);
				return;
			}
			let dbReplicationWorkers = connectionReplicationMap.get(connection.url);
			const existingWorkerEntry = dbReplicationWorkers?.get(connection.database);
			if (!existingWorkerEntry) {
				logger.warn('Disconnected node not found in replication map', connection.database, dbReplicationWorkers);
				return;
			}
			if (isRetiredSessionReport(existingWorkerEntry, connection, liveProxyFor(connection))) {
				logger.info('Ignoring a disconnect reported by a retired owner of', connection.database, connection.url);
				return;
			}
			// Record the first transition to disconnected so the reconcile can tell a wedged connection
			// from one that is briefly mid-retry; don't reset it on repeated disconnect notifications.
			if (existingWorkerEntry.connected !== false) existingWorkerEntry.disconnectedAt = Date.now();
			existingWorkerEntry.connected = false;
			if (typeof connection.closeCode === 'number')
				existingWorkerEntry.lastClose = {
					code: connection.closeCode,
					reason: connection.closeReason,
					at: Date.now(),
					rejected: connection.rejected === true,
				};
			// Intentionally closed, or a peer this node has unsubscribed from, which is no failover origin any more.
			if (connection.finished || existingWorkerEntry.unsubscribed) return;
			if (shardingLayout(connection.database)) {
				updateShardingFailover(connection.database);
				return;
			}
			if (!env.get(CONFIG_PARAMS.REPLICATION_FAILOVER)) {
				for (const node of existingWorkerEntry.nodes) recordShardingWait(connection.database, node.name, true);
				// if failover is disabled, immediately return
				return;
			}
			const mainNode: any = existingWorkerEntry.nodes[0];
			if (!(
				mainNode.replicates === true ||
				mainNode.replicates?.sends ||
				mainNode.replicates?.sendsTo?.length ||
				mainNode.replicates?.receivesFrom?.length ||
				mainNode.subscriptions?.length
			)) {
				// no replication, so just return
				return;
			}
			const shard = shardingFailoverShard(connection.database, mainNode.shard);
			let nextIndex = (existingIndex + 1) % nodeNames.length;
			while (existingIndex !== nextIndex) {
				const nextNodeName = nodeNames[nextIndex];
				const nextNode = nodeMap.get(nextNodeName);
				dbReplicationWorkers = connectionReplicationMap.get(getNodeURL(nextNode));
				const failoverWorkerEntry = dbReplicationWorkers?.get(connection.database);
				if (!canRelayFailover(failoverWorkerEntry, shard) || !shardingPeerCanRelay(connection.database, nextNodeName)) {
					// try the next node if this isn't connected or isn't in the same shard
					nextIndex = (nextIndex + 1) % nodeNames.length;
					continue;
				}
				const { nodes } = failoverWorkerEntry;
				// record which node we are now redirecting to
				let hasMovedNodes = false;
				const liveWorkers = replicationWorkers();
				const moving = existingWorkerEntry.nodes;
				existingWorkerEntry.nodes = [moving[0]]; // only keep our own subscription
				for (const node of moving) {
					let onRelay = false;
					try {
						// A proxy this peer hosted for another node moves too, a main-thread one included; its own session
						// would reconnect with this peer.
						if (node !== moving[0]) retireProxy(connection.database, existingWorkerEntry.url, node, liveWorkers);
						if (nodes.some((n) => n.name === node.name)) {
							logger.info(`Disconnected node is already failing over to ${nextNodeName} for ${connection.database}`);
							continue;
						}
						if (node.endTime < Date.now()) continue; // already expired
						nodes.push(node);
						onRelay = true;
						recordShardingWait(connection.database, node.name, false);
						logger.info(`Failing over ${connection.database} from ${connection.name} to ${nextNodeName}`);
						connectToNextWorker(node, connection.database, failoverWorkerEntry.nodes[0]);
						hasMovedNodes = true;
					} catch (error) {
						// The rest still move. One the relay does not list yet stays listed here for the next failover from
						// this host; one it lists is left to the relay, never on both.
						if (node !== moving[0] && !onRelay) existingWorkerEntry.nodes.push(node);
						logger.error('Error failing over node', connection.database, node.name, error);
					}
				}
				if (!hasMovedNodes) {
					logger.info(`Disconnected node ${connection.name} has no nodes to fail over to ${nextNodeName}`);
				}
				return;
			}
			for (const node of existingWorkerEntry.nodes) recordShardingWait(connection.database, node.name, true);
			logger.warn('Unable to find any other node to fail over to', connection.name, connection.url);
		} catch (error) {
			logger.error('Error failing over node', error);
		}
	};

	connectedToNode = function (connection) {
		// Basically undo what we did in disconnectedFromNode and also update the latency
		const dbReplicationWorkers = connectionReplicationMap.get(connection.url);
		const mainWorkerEntry = dbReplicationWorkers?.get(connection.database);
		if (!mainWorkerEntry) {
			logger.warn(
				'Connected node not found in replication map, this may be because the node is being removed',
				connection.database,
				dbReplicationWorkers
			);
			return;
		}
		if (isRetiredSessionReport(mainWorkerEntry, connection, liveProxyFor(connection))) {
			logger.info('Ignoring a connect reported by a retired owner of', connection.database, connection.url);
			return;
		}
		if (connection.newSocket && isProxiedReport(connection))
			logger.debug?.(
				`Proxied failover subscription ${connection.database} ${connection.subscriptionUrl} via ${connection.url} connected on worker ${connection.threadId}`
			);
		if (proxiedReportAwaitsOwn(mainWorkerEntry, connection)) return;
		noteOwnReport(mainWorkerEntry, connection);
		mainWorkerEntry.connected = true;
		if (mainWorkerEntry.lastClose?.rejected)
			mainWorkerEntry.lastClose = { ...mainWorkerEntry.lastClose, rejected: false };
		if (connectReportAdvancesGeneration(mainWorkerEntry, connection))
			advanceConnectGeneration(mainWorkerEntry, Date.now(), RECEIVE_STALL_THRESHOLD_MS);
		subscribeSetupScheduler.noteConnected(connection.url, connection.database);
		mainWorkerEntry.disconnectedAt = undefined;
		mainWorkerEntry.latency = connection.latency;
		if (canClearCapabilitiesForNewSocket(mainWorkerEntry, connection)) mainWorkerEntry.peerCapabilities = undefined;
		applyConnectionMetadata(mainWorkerEntry, connection);
		const restoredNode = mainWorkerEntry.nodes[0];
		if (!restoredNode) {
			logger.warn('Newly connected node has no node subscriptions', connection.database, mainWorkerEntry);
			return;
		}
		if (!restoredNode.name) {
			logger.debug('Connected node is not named yet', connection.database, mainWorkerEntry.url);
			return;
		}
		if (shardingLayout(connection.database)) {
			updateShardingFailover(connection.database);
			return;
		}
		if (!env.get(CONFIG_PARAMS.REPLICATION_FAILOVER)) {
			// if failover is disabled, immediately return, we don't need to restore anything
			return;
		}

		// The entry's own failovers were moved off it (and its list trimmed) when it disconnected, so what follows
		// nodes[0] here is proxied through this peer for other nodes: their restore still needs them listed to
		// tear the proxy down, and a pong reaches this path as often as a reconnect does.
		recordShardingWait(connection.database, restoredNode.name, false);
		for (const nodeWorkers of connectionReplicationMap.values()) {
			const failOverConnections = nodeWorkers.get(connection.database);
			if (!failOverConnections || failOverConnections == mainWorkerEntry) continue;
			const { nodes: failOverNodes, connected } = failOverConnections;
			if (!failOverNodes) continue;
			if (
				connected === false &&
				shardingFailoverShard(connection.database, failOverNodes[0].shard) === restoredNode.shard &&
				shardingPeerCanRelay(connection.database, restoredNode.name) &&
				connection.url === restoredNode.url
			) {
				// if it is not connected and has extra nodes, grab them
				for (const node of failOverNodes) connectToNextWorker(node, connection.database);
			} else {
				// remove the restored node from any other connections list of node
				removeRestoredNodeFromFailoverEntry(failOverConnections, restoredNode, connection.database);
			}
		}
	};
	function connectToNextWorker(node: any, database: string, connectingNode = node) {
		// The worker keys the connection by nodes[0].url, and so does the owner record.
		node.url ??= getNodeURL(node);
		const replicationPool = placementPool();
		const worker = placeSubscription(database, replicationPool);
		const url = getNodeURL(connectingNode);
		// Only a proxy gets an assignment of its own: a direct restore shares the primary connection's key on the
		// worker and must not replace the primary's.
		const proxied = node.url !== url;
		const key = proxied ? proxyOwnerKey(database, url, node) : undefined;
		// Ownerless until dispatched, and before anything below can throw, so a placement that fails or is dropped
		// reads as having no worker (never the shared node's) and the sweep places it again; its reports are fenced
		// meanwhile.
		if (proxied) proxyOwners.set(key, { onMain: false });
		const request: any = {
			url,
			name: connectingNode.name,
			type: 'subscribe-to-node',
			database,
			nodes: [node],
			exclusionOrigins: computeExclusionOrigins(database),
		};
		if (proxied) request.assignment = ++nextAssignment;
		const outcome = dispatchSubscriptionRequest({ worker }, request, replicationPool, true, subscribeToNode);
		recordProxyWorker(node, outcome, worker);
		if (proxied) {
			if (outcome === 'worker') ensureWorkerExitHandler(worker);
			if (outcome !== 'deferred') {
				proxyOwners.set(key, {
					worker: outcome === 'worker' ? worker : undefined,
					onMain: outcome === 'main',
					assignment: request.assignment,
				});
				logger.debug?.(
					`Placed proxied failover subscription ${database}/${node.name} via ${connectingNode.name} on worker ${worker?.threadId}`
				);
			}
		}
		if (outcome === 'deferred')
			logger.warn('No replication workers available to fail over', database, 'to node', connectingNode.name);
	}
	function liveProxyFor(report: { database?: string; url?: string; subscriptionUrl?: string; assignment?: number }) {
		if (report.assignment === undefined || !isProxiedReport(report)) return undefined;
		return proxyOwners.get(proxyOwnerKey(report.database, report.url, { url: report.subscriptionUrl }));
	}
	// The relay a normal failover from `fromName` would pick: the next connected, still-subscribed entry in the same
	// shard, in the sorted node order every node shares. A removed peer keeps its place in that order.
	function nextFailoverRelay(database: string, fromName: string, shard: unknown) {
		const nodeNames = Array.from(nodeMap.keys());
		if (!nodeNames.includes(fromName)) nodeNames.push(fromName);
		return chooseFailoverRelay({
			nodeNames: nodeNames.sort(),
			fromName,
			shard,
			excluded: new Set([fromName]),
			entryFor: (name) => {
				const node = nodeMap.get(name);
				return node ? connectionReplicationMap.get(getNodeURL(node))?.get(database) : undefined;
			},
			canRelay: (name) => shardingPeerCanRelay(database, name),
		});
	}
	/**
	 * Move the failover proxies `entry` hosts to the relay a disconnect would pick, because its peer stopped
	 * relaying (unsubscribed or removed); with `relay` false, or no relay to go to, they are only retired. One
	 * whose origin is the relay itself, or has expired, is retired and not placed again.
	 */
	function moveHostedProxies(entry: any, database: string, fromName: string, relay: boolean) {
		const hosted = entry.nodes?.slice(1).filter(Boolean) ?? [];
		if (hosted.length === 0) return;
		entry.nodes = [entry.nodes[0]];
		const liveWorkers = replicationWorkers();
		const target = relay
			? nextFailoverRelay(database, fromName, shardingFailoverShard(database, entry.nodes[0]?.shard))
			: undefined;
		// An origin this node has stopped subscribing to is not relayed onward.
		const placed = planHostedProxyMoves(
			hosted,
			target,
			Date.now(),
			(node) => !connectionReplicationMap.get(getNodeURL(node))?.get(database)?.unsubscribed
		);
		for (const node of hosted) {
			try {
				retireProxy(database, entry.url, node, liveWorkers);
				if (!placed.includes(node)) continue;
				target.entry.nodes.push(node);
				logger.info(`Failing over ${database} for ${node.name} from ${fromName} to ${target.name}`);
				connectToNextWorker(node, database, target.entry.nodes[0]);
			} catch (error) {
				logger.warn('Error moving failover subscription', database, node.name, 'from', fromName, error);
			}
		}
	}
	// A removed peer, or one this node unsubscribed from for `onlyDatabase`, is no failover origin any more there:
	// retire every proxy that relays it.
	function retireProxiesOf(name: string, onlyDatabase?: string) {
		if (!name) return;
		const liveWorkers = replicationWorkers();
		for (const dbReplicationWorkers of connectionReplicationMap.values()) {
			for (const [database, entry] of dbReplicationWorkers) {
				if (onlyDatabase !== undefined && database !== onlyDatabase) continue;
				const nodes = entry.nodes;
				if (!nodes || nodes.length < 2 || !nodes.slice(1).some((node) => node?.name === name)) continue;
				for (const node of nodes.slice(1)) if (node?.name === name) retireProxy(database, entry.url, node, liveWorkers);
				entry.nodes = [nodes[0], ...nodes.slice(1).filter((node) => node?.name !== name)];
			}
		}
	}
	// Read the per-(database, node) replication progress out of the process-shared status buffer the owning
	// worker writes (the same buffer cluster_status reports from). Used by findStalledReceivingNodeUrls to
	// detect a connected:true / Receiving connection whose apply watermark has frozen.
	function getReceiveStatus(database: string, nodeName: string) {
		const db = getDatabases()[database];
		if (!db) return undefined;
		let auditStore;
		for (const table of Object.values(db) as any[]) {
			if (table?.auditStore) {
				auditStore = table.auditStore;
				break;
			}
		}
		if (!auditStore) return undefined;
		const shared = getReplicationSharedStatus(auditStore, database, nodeName);
		return {
			status: shared[RECEIVING_STATUS_POSITION],
			lastReceivedTime: shared[RECEIVED_TIME_POSITION],
			version: shared[RECEIVED_VERSION_POSITION],
		};
	}
	// Periodic safety net for stale subscription entries. The existing per-database
	// worker.on('exit') chain reassigns to a healthy worker after a worker dies, but a
	// single broken link in that chain (identity check failing, setTimeout retry being
	// lost under load, shouldSubscribe early-return pinning to a dead worker before
	// the defensive check was added) used to leave the entry permanently pointing at
	// an exited worker, silently breaking outbound replication for the lifetime of the
	// process. This reconciles independently of the chain so the broken-state node
	// can never get stuck.
	// One 'exit' handler per worker (harper-pro#357). When a worker dies, clear it from any subscriptions it
	// owned so findStaleNodeUrls re-binds them, then run the reconcile immediately (fast path) instead of
	// waiting up to RECONCILE_INTERVAL_MS. Registered at most once per worker via workersWithExitHandler; the
	// 5s reconcile remains the backstop if a worker exit never fires (hung refs).
	function ensureWorkerExitHandler(worker) {
		if (!worker || workersWithExitHandler.has(worker)) return;
		workersWithExitHandler.add(worker);
		worker.once('exit', () => {
			// the dead worker cannot write its own DOWN — that is the whole defect —
			// so the main thread stamps it for every (db, peer) the worker owned, while it is still the
			// recorded owner. Without this the buffer keeps its last CONNECTED stamp and only reads down
			// once liveness ages past LIVENESS_STALE_MS (>= 120s); the reconcile below then corrects the
			// entry on this same tick instead. A live successor re-stamps CONNECTED on handshake or pong.
			let unstamped: string[] | undefined;
			if (
				clearWorkerFromEntries(connectionReplicationMap, worker, (databaseName, nodeName) => {
					const reason = stampWorkerExitTruth(databaseName, nodeName);
					if (reason) (unstamped ??= []).push(`${databaseName}/${nodeName} ${reason}`);
				})
			)
				reconcileWorkers(false); // off cadence, see createSilenceTracker
			reportUnstamped('worker exit', unstamped);
			// The sweep places these proxies again; nothing is left to post to.
			for (const owner of proxyOwners.values()) if (owner.worker === worker) owner.worker = undefined;
		});
	}
	// Ownership is the CALLER's guard; this only refuses to overwrite a state that is not CONNECTED. Never
	// throws into the exit/reconcile path — a telemetry-grade failure must not stop the re-binding those
	// paths exist to do. Every way of NOT stamping returns its own reason, so an absent line means the
	// stamp landed and cannot also mean the buffer was never reached.
	function stampWorkerExitTruth(databaseName: string, nodeName: string | undefined): string | undefined {
		if (!nodeName) return 'no peer name';
		try {
			const auditStore = getAuditStoreForDatabase(databaseName);
			if (!auditStore) return 'no audit store';
			const status = getReplicationSharedStatus(auditStore, databaseName, nodeName);
			if (stampWorkerExitDown(status)) return;
			return describeRefusedWorkerExitStamp(status);
		} catch (error) {
			logger.trace?.('Failed to stamp worker-exit connection truth for', databaseName, nodeName, error);
			return 'threw';
		}
	}
	// `writer` distinguishes the two: the exit handler reports an edge, at the moment of exit, while the
	// sweep reports a latched level for a worker that may have died minutes earlier — which the payload
	// alone cannot say. Contained because neither caller has an outer catch.
	function reportUnstamped(writer: string, unstamped: string[] | undefined) {
		if (!unstamped) return;
		try {
			logger.debug?.(`Worker-exit truth stamp did not land (${writer}):`, unstamped.join(', '));
		} catch {
			/* a failing log sink is not worth the recovery path */
		}
	}
	// Once per proxy until its move runs; false when one is already queued.
	function queueProxyMove(entry: any, database: string, node: any): boolean {
		const key = proxyOwnerKey(database, entry.url, node);
		if (pendingProxyMoves.has(key)) return false;
		pendingProxyMoves.add(key);
		// Monotonic, so a clock stepped back cannot push the queue's next slot out by the step.
		const { delay, nextFreeAt } = paceProxyMove(performance.now(), nextProxyMoveAt);
		nextProxyMoveAt = nextFreeAt;
		const move = () => moveSilentProxy(key, entry.url, database, node);
		if (delay === 0) move();
		else setTimeout(move, delay).unref();
		return true;
	}
	// Contained per proxy, like the truth pass. Rechecked when it runs, against the relay's entry then: a staggered move
	// can find its proxy moved, retired, back on a responsive worker, or taken over by a stale owner's replacement.
	function moveSilentProxy(key: string, url: string, database: string, node: any) {
		pendingProxyMoves.delete(key);
		const entry = connectionReplicationMap.get(url)?.get(database);
		try {
			if (!entry || entry.unsubscribed || !entry.nodes?.includes(node)) return;
			const pool = placementPool();
			if (pool.length === 0 || pool.includes(proxyWorker(database, entry.url, node))) return;
			retireProxy(database, entry.url, node, replicationWorkers());
			connectToNextWorker(node, database, entry.nodes[0]);
		} catch (error) {
			logger.warn('Error moving failover subscription', database, node.name, 'via', url, error);
		}
	}
	function reconcileWorkers(onCadence = true) {
		const now = Date.now();
		// Worker silence is measured on the monotonic clock (sinceLastWorkerReport), so a wall-clock step
		// neither evicts a healthy worker nor holds a stalled one; `now` stays wall-clock for the shared buffer.
		const tickAt = performance.now();
		// Pool members that stopped yielding are absent from replicationPool but still threads to retire.
		const liveWorkers = replicationWorkers();
		const replicationPool = silenceTracking.update(liveWorkers, tickAt, onCadence);
		if (onCadence)
			recycleOnReconcileTick({
				state: recycleState,
				confirmedSilent: silenceTracking.confirmed(),
				pool: replicationPool,
				now: tickAt,
				dedicatedPool: isWorkerPoolActive(THREAD_TYPES.REPLICATION),
				silenceOf: sinceLastWorkerReport,
				canRecycle: canRecycleWorker,
				lastingRefusal: lastingRecycleRefusal,
				recycle: recycleWorker,
				status: (options) => logger.status(options),
			});
		// Diagnostics for the two lifecycle corrections below, batched into one line each so a mass worker
		// exit does not emit one log per (database, peer). Allocated only once something is actually wrong.
		let stampedDeadOwner: string[] | undefined;
		let stampedStalledOwner: string[] | undefined;
		let unstampedDeadOwner: string[] | undefined;
		let clearedNonMembers: string[] | undefined;
		// Reconcile the inferred `connected` flag against the authoritative shared-memory truth the owning
		// worker writes, in BOTH directions (see reconcileEntryWithTruth): down-corrections feed the wedge
		// recovery below (findWedgedNodeUrls keys on connected:false + disconnectedAt past the threshold);
		// up-corrections stop that same recovery from force-reconnecting a healthy link whose connect edge
		// was lost. Each correction is logged — the edge bit and the truth disagreeing is exactly the
		// desync class W1 exists to retire, so its frequency in production should be observable.
		let upCorrections;
		for (const [url, dbWorkers] of connectionReplicationMap) {
			for (const [databaseName, entry] of dbWorkers) {
				const nodeName = entry.nodes?.[0]?.name;
				if (!nodeName) continue;
				// Resolving the audit store or the shared buffer can throw if a database is torn down between
				// the lookup and the read. This runs from a setInterval and from the worker 'exit' listener's
				// immediate reconcile, neither of which has an outer catch, so an escaping error would take
				// the process down and would in any case abandon every entry after this one — including the
				// wedge recovery below. Contain it per entry. (harper-pro#431)
				let status: Float64Array;
				try {
					const auditStore = getAuditStoreForDatabase(databaseName);
					if (!auditStore) continue;
					// One buffer read serves every job on this entry: the two lifecycle corrections, the truth
					// derivation, and the R3 metrics bridge.
					status = getReplicationSharedStatus(auditStore, databaseName, nodeName);
					// Every tick: a renamed peer or recreated database resolves a different buffer here.
					entry.sharedStatus = status;
					// a tracked peer that is no longer a cluster member must read zero
					// shared status, or a same-process re-add inherits its CONNECTED/liveness/error values.
					// Skipped while nodeMap is empty — mid-boot, nothing has been processed yet, so every entry
					// would falsely read as removed.
					const key = `${databaseName}/${nodeName}`;
					if (nodeMap.size > 0 && !nodeMap.has(nodeName)) {
						if (resetReplicationSharedStatus(status)) {
							// Reported once while the condition holds, not on every tick: a live writer that kept
							// re-populating a buffer this keeps zeroing would otherwise log every 5s forever. The
							// key is dropped again below when the peer is a member, so a genuine recurrence is
							// reported afresh.
							if (!reportedNonMemberStatus.has(key)) {
								reportedNonMemberStatus.add(key);
								(clearedNonMembers ??= []).push(key);
							}
						}
					} else {
						reportedNonMemberStatus.delete(key);
						// The entry's owning worker is gone from the live pool. Stamped before the truth read below
						// so the correction lands on this tick rather than the next one.
						if (!hasDeadOwner(entry, replicationPool)) reportedUnstampedDeadOwner.delete(key);
						else if (liveWorkers.includes(entry.worker)) {
							if (stampWorkerExitDown(status, now, WORKER_STALLED_ERROR_CODE))
								(stampedStalledOwner ??= []).push(
									`${key} (worker ${entry.worker.threadId}, no report for ${Math.round((sinceLastWorkerReport(entry.worker, tickAt) ?? 0) / 1000)}s)`
								);
							reportedUnstampedDeadOwner.delete(key);
						} else if (stampWorkerExitDown(status, now)) {
							(stampedDeadOwner ??= []).push(key);
							reportedUnstampedDeadOwner.delete(key);
						} else if (!reportedUnstampedDeadOwner.has(key)) {
							// This sweep is the backstop for a worker dropped from the pool without ever firing
							// 'exit', so a refusal here is the only record of that half (harper-pro#357).
							reportedUnstampedDeadOwner.add(key);
							(unstampedDeadOwner ??= []).push(`${key} ${describeRefusedWorkerExitStamp(status, now)}`);
						}
					}
				} catch (error) {
					logger.warn('Error reading replication connection truth for', databaseName, nodeName, error);
					continue;
				}
				const truth = deriveConnectionTruth(status, now);
				copyLinkMetricsToEntry(entry, status, truth?.connected === true);
				const correction = reconcileEntryWithTruth(entry, truth, now);
				if (correction) entry.lastTruthCorrection = { direction: correction, at: now };
				if (correction && truth)
					logger.warn(
						`Corrected replication connection state (${correction === 'down' ? 'connected -> down' : 'disconnected -> up'}) ` +
							`from shared-memory truth for ${databaseName} from ${nodeName}: state=${truth.state}, ` +
							`liveness ${now - truth.lastLiveness}ms ago${truth.errorCode ? `, last close code ${truth.errorCode}` : ''}`
					);
				// Defer the up-correction restore until after this read pass: connectedToNode mutates
				// connectionReplicationMap (the failover-restore block), which must not run while we iterate it.
				if (correction === 'up') {
					// The truth stands in for an open edge that never arrived.
					advanceConnectGeneration(entry, now, RECEIVE_STALL_THRESHOLD_MS);
					(upCorrections ??= []).push({ url, database: databaseName, latency: entry.latency });
				}
			}
		}
		// Route each up-correction through the SAME restore path the connect edge uses (connectedToNode)
		// rather than a partial bit-only mirror, so latency and — under REPLICATION_FAILOVER — the
		// failover-restore block (pull migrated subscriptions back off the failover peer) run. Passing the
		// entry's current latency avoids clobbering it, since the shared-memory truth carries none.
		if (stampedDeadOwner)
			logger.warn(
				'Marked replication connection truth down for subscriptions whose owning worker is gone:',
				stampedDeadOwner.join(', ')
			);
		if (stampedStalledOwner)
			logger.warn(
				'Marked replication connection truth down for subscriptions whose owning worker stopped yielding:',
				stampedStalledOwner.join(', ')
			);
		reportUnstamped('reconcile sweep', unstampedDeadOwner);
		if (clearedNonMembers)
			logger.warn(
				'Cleared stale replication status for peers that are no longer cluster members (their removal ' +
					'did not zero it):',
				clearedNonMembers.join(', ')
			);
		if (upCorrections) for (const connection of upCorrections) connectedToNode(connection);
		const silentProxies = findSilentProxies(
			connectionReplicationMap,
			replicationPool,
			liveWorkers,
			(database, entry, node) => proxyWorker(database, entry.url, node)
		);
		let movedProxies: string[] | undefined;
		for (const { entry, database, node } of silentProxies) {
			if (queueProxyMove(entry, database, node))
				(movedProxies ??= []).push(`${database}/${node.name} via ${entry.url}`);
		}
		if (movedProxies)
			logger.warn(
				'Moving failover subscriptions off workers that stopped yielding or are gone:',
				movedProxies.join(', ')
			);
		const staleNodeUrls = findStaleNodeUrls(connectionReplicationMap, replicationPool);
		const wedgedNodeUrls = findWedgedNodeUrls(
			connectionReplicationMap,
			replicationPool,
			now,
			WEDGE_RECONCILE_THRESHOLD_MS,
			shouldReplicateFromNode
		);
		// Defense-in-depth net for the connected:true / Receiving / no-progress copy wedge (harper-pro#453),
		// recovered primarily by the worker-local copy-progress watchdog (harper-pro#454); this only matters
		// if that watchdog fails to fire. See findStalledReceivingNodeUrls / RECEIVE_STALL_THRESHOLD_MS.
		const stalledByUrl = findStalledReceivingNodeUrls(
			connectionReplicationMap,
			replicationPool,
			now,
			RECEIVE_STALL_THRESHOLD_MS,
			shouldReplicateFromNode,
			getReceiveStatus
		);
		if (staleNodeUrls.size === 0 && wedgedNodeUrls.size === 0 && stalledByUrl.size === 0) return;
		// A large staggered sweep can overlap later reconcile ticks; preserve each pending attempt.
		const armReDrive = (entry: any, delay: number, url: string, database: string, fire: () => void) => {
			const timer = setTimeout(() => {
				entry.reDriveTimer = undefined;
				try {
					fire();
				} catch (error) {
					logger.error('Error dispatching replication recovery for', url, database, error);
				}
			}, delay);
			timer.unref();
			return timer;
		};
		// One draw for the sweep preserves the 50 ms spacing between consecutive recovery attempts.
		const reDriveBaseDelay = createSubscribeBackoff().nextDelay() ?? NODE_SUBSCRIBE_DELAY;
		if (staleNodeUrls.size > 0)
			logger.warn(
				'Reconciling replication subscriptions for nodes pointing at exited or non-yielding workers:',
				Array.from(staleNodeUrls)
			);
		if (wedgedNodeUrls.size > 0)
			logger.warn(
				'Reconciling replication subscriptions for nodes wedged disconnected on a live worker:',
				Array.from(wedgedNodeUrls)
			);
		if (stalledByUrl.size > 0)
			logger.warn(
				'Reconciling replication subscriptions stalled connected:true with no receive progress:',
				Array.from(stalledByUrl.keys())
			);
		const staleNodesToReassign: any[] = []; // reassigned after the loop so onNodeUpdate doesn't mutate nodeMap mid-iteration
		for (const node of nodeMap.values()) {
			const url = getNodeURL(node);
			const isWedged = wedgedNodeUrls.has(url);
			const stalledDatabases = stalledByUrl.get(url);
			if (!staleNodeUrls.has(url) && !isWedged && !stalledDatabases) continue;
			if (isWedged) {
				// Re-drive ONLY the existing connected:false entries, not the full onNodeUpdate pass.
				//
				// onNodeUpdate calls forEachReplicatedDatabase → Object.getOwnPropertyNames(databases),
				// which fires subscribe-to-node for EVERY database in the process — including any that
				// aren't yet in dbReplicationWorkers. In a cluster with many databases this creates
				// hundreds of simultaneous replicateOverWS + TLS-handshake instances and can OOM.
				// The updatedListener in forEachReplicatedDatabase already handles newly-added databases
				// during normal operation; the wedge reconcile should only reconnect entries that are
				// already tracked and stuck in connected:false.
				const entries = connectionReplicationMap.get(url);
				if (!entries) continue;
				let reconnectCount = 0;
				let suppressedSilentNoTarget = 0;
				const reconcileNow = Date.now();
				const fireDetails: string[] = []; // W1 T1 (#431): per-entry truth snapshot + prior signals
				for (const [databaseName, entry] of entries) {
					// Apply the SAME wedged predicate findWedgedNodeUrls uses, per database — the URL is in
					// wedgedNodeUrls because *some* db on this peer is wedged, but a sibling db may be a healthy
					// connection or one still inside its initial-connect grace period. Re-checking here keeps a
					// just-created entry (connected undefined, createdAt below threshold) and a not-desired entry
					// from being force-reconnected and interrupting an in-flight dial. Mirrors findWedgedNodeUrls:
					// connected !== true, downSince = disconnectedAt ?? createdAt, past threshold, still desired.
					if (entry.connected === true) continue;
					const downSince = entry.disconnectedAt ?? entry.createdAt;
					if (downSince == null || reconcileNow - downSince < WEDGE_RECONCILE_THRESHOLD_MS) continue;
					if (inRejectionWait(entry, reconcileNow, WEDGE_RECONCILE_THRESHOLD_MS)) continue;
					if (!shouldReplicateFromNode(entry.nodes?.[0] as any, databaseName)) continue;
					// Restart the disconnect clock so this entry is not re-driven on every reconcile
					// tick until it either connects or exceeds the threshold again. Stamping disconnectedAt
					// also gives a never-connected entry a real "down since" for subsequent ticks.
					const worker = entry.worker;
					const nodes = entry.nodes;
					if (!worker || !nodes) continue;
					// The stale path reassigns an owner dropped from the placement pool.
					if (!replicationPool.includes(worker)) continue;
					// Stamping disconnectedAt keeps findWedgedNodeUrls on its normal cadence; a pending re-drive
					// timer already owns the entry, so count only a claim.
					if (isSuppressedSilentReDrive(worker, silenceTracking.confirmed(), replicationPool)) {
						if (claimRecovery(entry, 'disconnectedAt', reconcileNow)) suppressedSilentNoTarget++;
						continue;
					}
					if (!claimRecovery(entry, 'disconnectedAt', reconcileNow)) continue;
					// W1 T1 (#431): record the fire and what the truth + earlier layers said at this moment.
					const ownerSilence = isWorkerSilent(worker)
						? ` owner=no report for ${Math.round((sinceLastWorkerReport(worker) ?? 0) / 1000)}s`
						: '';
					fireDetails.push(
						recordMainThreadFire('wedge-reconcile', databaseName, entry.nodes?.[0]?.name, entry, reconcileNow) +
							ownerSilence
					);
					entry.lastRecovery = { mechanism: 'wedge-reconcile', at: reconcileNow };
					// Stagger reconnects (RECONNECT_STAGGER_MS apart) so opening N TLS connections
					// simultaneously does not spike memory when there are many databases; jitter the base so
					// every node in a fleet reacting to the same peer outage doesn't fire on the same tick.
					const delay = reDriveBaseDelay + reconnectCount * RECONNECT_STAGGER_MS;
					reconnectCount++;
					entry.reDriveTimer = armReDrive(entry, delay, url, databaseName, () => {
						// The stamp is our claim on this entry: connectedToNode clears disconnectedAt and a later
						// reconcile re-stamps it, either of which means this re-drive is stale and would interrupt
						// a connection that has already recovered or been re-driven.
						if (entries.get(databaseName) !== entry || entry.disconnectedAt !== reconcileNow) return;
						if (entry.unsubscribed) return; // forceReconnect would reopen work we just told the worker to drop
						if (entry.worker !== worker) return;
						if (!entry.nodes?.[0]) return;
						// The primary's own subscription only: the proxies listed after it run on their own connections.
						const requestNodes = attachSelfCatchupNode([entry.nodes[0]], pendingSelfCatchupNode(entry));
						worker.postMessage({
							...requestNodes[0],
							type: 'subscribe-to-node',
							database: databaseName,
							nodes: requestNodes,
							forceReconnect: true,
							assignment: entry.assignment,
						});
					});
				}
				if (reconnectCount > 0)
					logger.warn(
						`Reconciling ${reconnectCount} wedged subscription(s) for ${url} (staggered over ${reconnectCount * RECONNECT_STAGGER_MS}ms) [${fireDetails.join(' | ')}]`
					);
				if (suppressedSilentNoTarget > 0)
					logger.warn(
						`Suppressed ${suppressedSilentNoTarget} wedge re-drive(s) for ${url} to a non-yielding owner with no ` +
							`responsive worker to relocate to (sole replication worker, or every worker silent) — a dedicated ` +
							`replication worker is recycled after ${WORKER_RECYCLE_SILENCE_MS / 1000}s of silence unless that is refused ` +
							`(restart budget or Bun), or it does not exit; ` +
							`otherwise only a restart recovers it`
					);
			}
			if (stalledDatabases) {
				// connected:true but no apply progress — force a reconnect (a re-subscribe is a no-op for a
				// still-connected connection). Only the specific stalled (database) entries flagged by
				// findStalledReceivingNodeUrls, staggered like the wedged path to bound concurrent reconnect
				// setup. forceReconnectToNode on the worker drops + reconnects the existing connection.
				const entries = connectionReplicationMap.get(url);
				let reconnectCount = 0;
				const fireDetails: string[] = []; // W1 T1 (#431): per-entry truth snapshot + prior signals
				for (const databaseName of stalledDatabases) {
					const entry = entries?.get(databaseName);
					const worker = entry?.worker;
					const nodes = entry?.nodes;
					if (!entry || !worker || !nodes) continue;
					// Throttle clock so this entry is not re-kicked until the threshold elapses again. A
					// pending attempt owns the entry even when a large staggered sweep crosses reconcile ticks.
					if (!claimRecovery(entry, 'receiveStallReconnectAt', now)) continue;
					// W1 T1 (#431): record the fire and what the truth + earlier layers said at this moment.
					fireDetails.push(recordMainThreadFire('receive-stall-net', databaseName, nodes[0]?.name, entry, now));
					entry.lastRecovery = { mechanism: 'receive-stall-net', at: now };
					// Watermark this decision was made against, so progress arriving during the delay cancels it,
					// and the connect generation so a reconnect inside the delay does too.
					const stalledAtWatermark = getReceiveStatus(databaseName, nodes[0]?.name)?.lastReceivedTime;
					const stalledAtGeneration = entry.connectGeneration ?? 0;
					const stalledAtWorker = worker;
					const request = {
						...nodes[0],
						type: 'force-reconnect-node',
						database: databaseName,
						nodes,
					};
					const delay = reDriveBaseDelay + reconnectCount * RECONNECT_STAGGER_MS;
					reconnectCount++;
					entry.reDriveTimer = armReDrive(entry, delay, url, databaseName, () => {
						const verdict = shouldFireStallKick({
							current: entries?.get(databaseName),
							armed: entry,
							armedWorker: stalledAtWorker,
							armedAt: now,
							armedGeneration: stalledAtGeneration,
							stalledAtWatermark,
							currentWatermark: getReceiveStatus(databaseName, nodes[0]?.name)?.lastReceivedTime,
						});
						if (verdict.releaseThrottle) {
							entry.receiveStallReconnectAt = undefined;
							entry.receiveStallGraceUntil = Date.now() + RECEIVE_STALL_THRESHOLD_MS;
						}
						if (verdict.fire) worker.postMessage(request);
					});
				}
				if (reconnectCount > 0)
					logger.warn(
						`Reconciling ${reconnectCount} stalled connected:true subscription(s) for ${url} (no receive progress for ${RECEIVE_STALL_THRESHOLD_MS}ms; staggered over ${reconnectCount * RECONNECT_STAGGER_MS}ms) [${fireDetails.join(' | ')}]`
					);
			}
			if (staleNodeUrls.has(url)) staleNodesToReassign.push(node);
		}
		if (staleNodesToReassign.length > 0) {
			// A dead worker can own subscriptions across many nodes, and onNodeUpdate re-drives EVERY
			// replicated database for a node in one tick. Re-driving them all opens a burst of catchup
			// WebSocket/TLS handshakes that can spike memory — the OOM the per-(db,node) worker-exit
			// staggering guarded against before #357 made the reconcile the single reassignment path. A
			// per-node stagger alone left the per-database burst (a peer with N databases dialed N at once),
			// so stagger per DATABASE across the whole sweep like the wedge path does. See cb1kenobi review on #446.
			const subscribeStagger: SetupSweep = { armedAt: [] };
			for (const node of staleNodesToReassign) {
				// The node may have been removed or replaced since we flagged it; only re-drive it if it is
				// still the current entry in nodeMap, so a deleted node isn't resurrected (gemini review).
				if (nodeMap.get(node.name) !== node) continue;
				try {
					onNodeUpdate(node, node.name, false, subscribeStagger);
				} catch (error) {
					logger.error('Error reconciling node', node?.name, error);
				}
			}
		}
	}
	setInterval(reconcileWorkers, RECONCILE_INTERVAL_MS).unref();
	onMessageByType('disconnected-from-node', disconnectedFromNode);
	onMessageByType('connected-to-node', connectedToNode);
	onMessageByType('request-cluster-status', requestClusterStatus);
}

/**
 * This is called when a request is made to get the cluster status. This should be executed only on the main thread
 * and will return the status of all replication connections (for each database)
 * @param message
 * @param port
 */
export async function requestClusterStatus(message?, port?) {
	const connections = [];
	for (const [node_name, node] of nodeMap) {
		try {
			const dbReplicationMap = connectionReplicationMap.get(getNodeURL(node));
			logger.info('Getting cluster status for', node_name, getNodeURL(node), 'has dbs', dbReplicationMap?.size);
			const databases = [];
			if (dbReplicationMap) {
				for (const [
					database,
					{
						worker,
						connected,
						nodes,
						latency,
						backPressureRatio,
						peerCapabilities,
						unknownCommandFrames,
						lastClose,
						awaitingOwnReport,
					},
				] of dbReplicationMap) {
					databases.push({
						database,
						connected,
						latency,
						// the reconcile's copy of the owning worker's back-pressure ratio,
						// 0..1 — the same slot clusterStatus.ts publishes as `backPressurePercent`, carried on the
						// entry adaptive routing will read. Named for its unit so the two cannot be confused.
						backPressureRatio,
						threadId: worker?.threadId,
						peerCapabilities,
						// Omitted on a healthy link (harper-pro#440), matching blobReplicationFailures.
						unknownCommandFrames: unknownCommandFrames || undefined,
						lastClose,
						// Read and removed by clusterStatus.ts, like lastClose (see reportedConnected).
						awaitingOwnReport,
						nodes: nodes.filter((node) => !(node.endTime < Date.now())).map((node) => node.name),
					});
				}

				const res = cloneDeep(node);
				res.database_sockets = databases;
				delete res.ca;
				delete res.node_name;
				delete res.__updatedtime__;
				delete res.__createdtime__;
				connections.push(res);
			}
		} catch (error) {
			logger.warn('Error getting cluster status for', node?.url, error);
		}
	}
	const recordLocks = await collectRecordLockStatus();
	port?.postMessage({
		type: 'cluster-status',
		// Echoed so the requesting worker can pair the answer with its own call: the fan-out above
		// takes long enough that two cluster_status requests on one worker can overlap.
		requestId: message?.requestId,
		connections,
		recordLocks,
	});
	return { connections, recordLocks };
}

// threadServer.js starts servers at import time on non-main workers, and job workers import this
// module (replication is a HARPER_BUILTIN_COMPONENT), so importing it at module load would spuriously
// start servers / keep job workers alive. Lazily import it only when a subscribe/unsubscribe actually
// arrives — which only happens on HTTP/replication workers, where threadServer is already loaded, so
// the dynamic import resolves to the cached module with no side effect. Cached after first use.
let componentsLoadedPromise: Promise<unknown> | undefined;
function whenWorkerComponentsLoaded(): Promise<unknown> {
	return (componentsLoadedPromise ??= import('../../server/threads/threadServer.js')
		.then((threadServer) => threadServer.whenComponentsLoaded)
		.catch((error) => {
			componentsLoadedPromise = undefined;
			throw error;
		}));
}

export function createWorkerSubscriptionAdmission(deps: {
	whenReady: () => Promise<unknown>;
	key: (message: any) => string;
	dispatch: (message: any) => void;
	onError: (message: any | undefined, error: unknown) => void;
	retry?: (delayMs: number, attempt: () => void) => void;
	random?: () => number;
}) {
	const retry = deps.retry ?? ((delayMs: number, attempt: () => void) => void setTimeout(attempt, delayMs).unref());
	let ready = false;
	let flushScheduled = false;
	let retryArmed = false;
	let retryBackoff: Backoff | undefined;
	const pending = new Map<string, any>();

	function dispatch(message: any) {
		try {
			deps.dispatch(message);
		} catch (error) {
			deps.onError(message, error);
		}
	}
	function scheduleFlush() {
		// Keep one readiness attempt or retry regardless of how many messages are retained.
		if (flushScheduled || retryArmed) return;
		flushScheduled = true;
		deps
			.whenReady()
			.then(() => {
				ready = true;
				retryBackoff?.reset();
				for (const [key, message] of pending) {
					pending.delete(key);
					dispatch(message);
				}
			})
			.catch((error) => deps.onError(undefined, error))
			.finally(() => {
				flushScheduled = false;
				if (!ready && pending.size > 0) {
					retryBackoff ??= createSubscribeBackoff(deps.random);
					const delay = retryBackoff.nextDelay();
					if (delay !== undefined) {
						retryArmed = true;
						retry(delay, () => {
							retryArmed = false;
							scheduleFlush();
						});
					}
				}
			});
	}

	return {
		submit(message: any) {
			if (ready && pending.size === 0) {
				dispatch(message);
				return;
			}
			pending.set(deps.key(message), message);
			scheduleFlush();
		},
		pendingCount() {
			return pending.size;
		},
	};
}

if (parentPort) {
	const subscriptionAdmission = createWorkerSubscriptionAdmission({
		whenReady: whenWorkerComponentsLoaded,
		key: (message) => getSubscriptionConnectionKey(message.url, message.nodes?.[0]?.url) + '\0' + message.database,
		dispatch(message) {
			if (message.type === 'subscribe-to-node') subscribeToNode(message);
			else unsubscribeFromNode(message);
		},
		onError(message, error) {
			if (message)
				logger.error(
					'Error applying deferred replication subscription action for',
					message.url,
					message.database,
					error
				);
			else logger.error('Error waiting for worker components before replication subscription setup', error);
		},
	});
	disconnectedFromNode = (connection) => {
		parentPort.postMessage({ type: 'disconnected-from-node', ...connection });
	};
	connectedToNode = (connection) => {
		parentPort.postMessage({ type: 'connected-to-node', ...connection });
	};
	onMessageByType('subscribe-to-node', (message) => {
		// Defer until this worker has finished loading components (databases/tables + persisted hdb_nodes
		// rows). subscribeToNode re-checks shouldReplicateFromNode, which reads that thread-local state; if
		// it runs before the state is loaded it filters the request down to empty and arms a permanent
		// "no subscriptions" close, wedging the (peer, db) until restart (harper-pro#289 / #233). Once
		// components are loaded the predicate is authoritative. In steady state the promise is already
		// resolved, so this is effectively synchronous.
		subscriptionAdmission.submit(message);
	});
	onMessageByType('unsubscribe-from-node', (message) => {
		// Before readiness no connection can exist, so the latest action for the pair is authoritative;
		// after readiness both handlers run inline in parentPort delivery order.
		subscriptionAdmission.submit(message);
	});
	onMessageByType('update-exclusion-origins', (message) => {
		// Same component-load gate as subscribe-to-node so an update can never race ahead of the
		// subscribe that creates the connection it targets; applying to a connection that doesn't
		// exist yet would silently drop the set (the subscribe carries its own copy anyway).
		whenWorkerComponentsLoaded().then(() => updateExclusionOrigins(message));
	});
	onMessageByType('force-reconnect-node', (message) => {
		// Reconcile-driven recovery for a connected:true / Receiving / no-progress stall. Acts on an
		// already-established connection (no new subscription state needed), so it runs directly rather
		// than through the component-load gate; if the connection isn't found it is a no-op.
		forceReconnectToNode(message);
	});
}

export async function ensureNode(name: string, node, options?: { localOnly?: boolean }) {
	const table = getHDBNodeTable();
	name = name ?? urlToNodeName(node.url);
	node.name = name;

	try {
		if (node.ca) {
			const cert = new X509Certificate(node.ca);
			node.ca_info = {
				issuer: cert.issuer.replace(/\n/g, ' '),
				subject: cert.subject.replace(/\n/g, ' '),
				subjectAltName: cert.subjectAltName,
				serialNumber: cert.serialNumber,
				validFrom: cert.validFrom,
				validTo: cert.validTo,
			};
		}
	} catch (err) {
		logger.error('Error parsing replication CA info for hdb_nodes table', err.message);
	}

	// A miss here drops the revoked_certificates merge below and defeats the sticky LOCAL_ONLY check
	// (existing?.isLeader), reopening harper-pro#246, so the read must reflect a write from this same
	// request sequence moments earlier.
	const existing = await table.get(name);
	logger.debug(`Ensuring node ${name} at ${getNodeURL(node)}, existing record:`, existing, 'new record:', node);
	if (existing && Array.isArray(node.revoked_certificates)) {
		const existingRevoked = existing.revoked_certificates || [];
		node.revoked_certificates = [...new Set([...existingRevoked, ...node.revoked_certificates])];
	}
	if (existing) logger.info(`Updating node ${name} at ${getNodeURL(node)}`);

	// LOCAL_ONLY is sticky: once a node row is a cross-cluster bridge peer (harper-pro #246) it must
	// STAY local-only across subsequent writes, even when this particular update doesn't request it
	// (e.g. an `update_node` or a reconnect path that omits `isLeader`). The metadata bit is per-write,
	// not inherited, so without re-asserting it the next plain patch() would clear it and the row would
	// replicate to the mesh again, re-opening #246. We key off the existing record's `isLeader` field
	// (already loaded above; written together with the LOCAL_ONLY bit by setNode) rather than the
	// metadata bit — `isLeader === true` IS the bridge-peer marker. `node.isLeader === false` is an
	// explicit demotion, which is allowed to clear it.
	const alreadyLocalOnly = existing?.isLeader === true && node.isLeader !== false;

	// Use an explicit, isolated context for this write instead of relying on ambient fallback
	// (contextStorage.getStore()). This is internal node-registry bookkeeping, not a user-authored
	// write: ensureNode() runs both for genuine admin-initiated add_node calls AND for internal
	// inter-node bookkeeping (addNodeBack, received over the replication socket, whose "hdb_user" is
	// just the resolved auth principal of the peer connection) — neither should be stamped onto a
	// system table row as if a user directly wrote it (see core's registerLiveSubscriptionForContext:
	// "Internal watchers, replication and local-bypass have no user principal").
	//
	// This was also, until harper#1720, a correctness bug, not just an attribution one:
	// processLocalTransaction (core#1591/#1592) wraps an entire operation handler invocation in one
	// contextStorage.run(...) call, installing a single, long-lived, mutable context object as the
	// ambient store for the whole handler. Because setNode()/addNodeBack() each call ensureNode()
	// twice in sequence (once for this node's own record, once for the peer's), the second call could
	// see the first call's already-completed transaction still attached to the shared context and
	// wrongly join it instead of starting its own — silently dropping one of the two writes (verified
	// via instrumented harper-pro integrationTests/cluster/replicationTopology.test.mjs against core
	// commit af646222d: a peer's `ca` field failed to persist into hdb_nodes, producing
	// SELF_SIGNED_CERT_IN_CHAIN on subsequent mesh connections). harper#1720 fixes that generally at
	// the core level. Passing a fresh context per call here restores the pre-#1591 behavior (every
	// internal static Resource API call always got its own throwaway `{}` context) as defense in
	// depth, and fixes the attribution issue regardless of the core fix.
	const writeContext: any = {};
	if (options?.localOnly || alreadyLocalOnly) {
		// Persist the node row with the LOCAL_ONLY metadata bit so it never replicates to peers
		// (e.g. a v4 bridge peer that must stay invisible to the rest of the v5 mesh — harper-pro #246).
		// The public patch() API has no per-write option slot, so write through the resource's internal
		// _writeUpdate, which threads { localOnly } down to the record encoder. Wrapped in a transaction
		// to mirror the transactional() boundary that the public patch()/put() path provides.
		await transaction(writeContext, async (txn) => {
			const context = (txn as any).getContext();
			const resource: any = await table.getResource(name, context, { async: true });
			await resource._writeUpdate(name, node, false, { localOnly: true });
			await resource.save?.();
		});
	} else {
		await table.patch(node, writeContext);
	}
}
