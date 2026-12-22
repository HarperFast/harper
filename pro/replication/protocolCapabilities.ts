/**
 * The single normalization point for the `NODE_NAME[4]` capability bag: nothing else in replication may
 * read the raw bag. Wire contract, per-key kinds and the sender-side gating discipline are in DESIGN.md.
 */

/** Bump only for a SHAPE change (frame layout, field meaning). An additive feature gets its own key. */
export const LOCAL_PROTOCOL_VERSION = 2;

/**
 * Descriptive only — nothing disconnects or degrades on it. A floor consulted by mistake closes every
 * link in the mesh at once, with no rollback but a redeploy, so adding one is a separate decision.
 */
export const MINIMUM_PROTOCOL_VERSION = 1;

/** Level at which a peer supports the correlated subscription-setup acknowledgement (harper-pro#642). */
export const SUBSCRIPTION_SETUP_ACK_CAPABILITY = 1;

/**
 * Cluster record locks, VERSIONED and mutually exclusive: a node advertises exactly one level, and a
 * peer at a different level is not a lock participant at all. Level 1 was the Ricart–Agrawala rule
 * (harper#2498 before its replacement); it never shipped enabled and no node advertises it. Level 2
 * was amortized per-record ownership against core's now-superseded static-epoch/`epoch()` interface;
 * it never shipped enabled either. Level 3 is the same protocol against core's operator-agreed
 * `homeMap()` interface (harper-pro#825) — the wire shape changed (`epoch` → `generation` in the
 * delegation request; a new `RECORD_LOCK_HOMES_DIGEST` message) even though no prior level ever ran
 * in production, so the bump still applies: a cluster running two levels would have two independent
 * arbiters for one key, which is why `peerSupportsRecordLocks` requires this level exactly rather
 * than "at least 1". Level 4 adds successor freshness (harper#2613, harper#2625): the release payload
 * is a versioned tuple carrying lineage, a `lockBarrier` control entry rides the table log, and a
 * level-4 node admits a handoff only after that barrier has applied — a level-3 peer would admit
 * without the fence, so the levels stay mutually exclusive.
 */
export const RECORD_LOCKS_CAPABILITY = 4;

/**
 * Level at which a peer sends and applies the per-origin cursor vector (harper-pro#989, W4 harper-pro#434):
 * `SUBSCRIPTION_REQUEST[4]`, `originCursors` on an `includeNodes` update, and the relayed-log anchors on
 * `COPY_START[3]`. Advertised only by a build whose transaction logs are per origin (RocksDB).
 */
export const ORIGIN_CURSORS_CAPABILITY = 1;

/**
 * Level at which a peer sends and applies origin-closed floor certificates on `SEQUENCE_ID_UPDATE[2]`, stored as
 * `nodes[].closedFloor`, and resumes at a stored floor. Level 1: `{ origin: floor }`. Level 2: checkpoint-grade
 * certificates `{ origin: [floor, generation, fullCoverage] | 0 }` behind a power-loss durable advertisement,
 * floor-only resume and sticky revocation. Advertised only by a build whose transaction logs are per origin
 * (RocksDB), at level 2 only when its engine can sync the floor record (`syncWal`).
 */
export const ORIGIN_FLOORS_CAPABILITY = 2;
const CHECKPOINT_FLOORS_LEVEL = 2;

/**
 * Table lifecycle stamps: a peer at this level reads `createdTime` on definitions and structure frames and
 * the drop-marker list in `DB_SCHEMA[4]`, which is sent only to such a peer. The stamps ride existing
 * fields older receivers ignore.
 */
export const TABLE_LIFECYCLE_CAPABILITY = 1;

/**
 * Level at which a peer applies an equal-version residency invalidation without demoting a full record it
 * holds as a resident (core harper#3322). Only then may the base copy send a stored stub as `invalidate`;
 * an older receiver would turn its full row into a stub, so it gets the stub as a `put` it skips.
 */
export const RESIDENCY_STUB_COPY_CAPABILITY = 1;
export const RESIDENCY_SLOTS_CAPABILITY = 1;
export const SHARDING_RECOVERY_CAPABILITY = 2;

export const RESIDENCY_NOT_RESIDENT_CAPABILITY = 1;

/**
 * Level at which a receiver acknowledges `CONFIRMATION_MARKER` with `CONFIRMATION_MARKER_ACK` once every frame sent
 * before the marker has committed: a sender counts a `replicatedConfirmation` waiter delivered by that, not by the
 * key maximum `COMMITTED_UPDATE` carries (harper-pro#1351).
 */
export const CONFIRMATION_MARKERS_CAPABILITY = 1;

/**
 * Level at which a peer serves a receiver's own-origin recovery range in isolation (outside its replay start,
 * retention decision and log choice) and ends it with `OWN_ORIGIN_SENT`, and asks for its own (harper-pro#1364).
 * Level 2 echoes the subscription request id in `OWN_ORIGIN_SENT`; level 1 never shipped in a release and is
 * not used. Advertised only by a build whose transaction logs are per origin (RocksDB).
 */
export const OWN_ORIGIN_RECOVERY_CAPABILITY = 2;

/**
 * Level at which a peer resends a live blob when a superseding subscription replays its record, and as a
 * receiver takes a resent copy of a blob it already completed in place of that copy, so a completed,
 * unclaimed live (`file:`) stream may be released after two settled record frames (harper-pro#659).
 */
export const BLOB_RESEND_CAPABILITY = 1;

/**
 * Level at which a requester that asked for a base copy applies `LOG_ANSWER` in its place, marking the route whole
 * from the sender's first entry (harper#5119). An older receiver ignores the frame and would hold no such mark, so it
 * is sent the copy. Advertised only by a build whose transaction logs are per origin (RocksDB).
 */
export const LOG_ANSWER_CAPABILITY = 1;

/**
 * Level at which a sender compares the `snapshotCopies` mark of a requester still on its snapshot-join start with the
 * base copy passes it has received, and copies instead of replaying when they differ. A sender below it would ignore
 * the mark and replay, so such a requester asks it for a base copy. Advertised only by a build that records the
 * passes it receives (RocksDB).
 */
export const SNAPSHOT_COPIES_CAPABILITY = 1;

/** Effective values for one socket: versions and levels are already `min(local, peer)`. */
export interface ResolvedPeerCapabilities {
	safeCopyAudit: number;
	protocolVersion: number;
	subscriptionSetupAck: number;
	subscriptionSetupBudgetMs: number | undefined;
	recordLocks: number;
	originCursors: number;
	originFloors: number;
	tableLifecycle: number;
	residencyStubCopy: number;
	residencyNotResident: number;
	residencySlots: number;
	shardingRecovery: number;
	confirmationMarkers: number;
	ownOriginRecovery: number;
	blobResend: number;
	logAnswer: number;
	snapshotCopies: number;
}

/** Coerces, because the comparison it replaces did: see the kind table in DESIGN.md. */
function resolveLevel(value: unknown, localLevel: number, absentLevel: number): number {
	let level: number;
	try {
		level = Number(value);
	} catch {
		return absentLevel;
	}
	if (Number.isNaN(level)) return absentLevel;
	// A level this build does not implement cannot be used.
	return Math.min(localLevel, Math.max(absentLevel, Math.floor(level)));
}

/**
 * A level that is compared for EQUALITY rather than "at least": coerced and floored like a level,
 * but never min-clamped to what this build implements. Clamping would fold a future level-3 peer
 * down to 2 and admit it to the ring as a supported participant, defeating the mutual exclusion the
 * `recordLocks` level exists for.
 */
function resolveExactLevel(value: unknown, absentLevel: number): number {
	const level = Number(value);
	if (Number.isNaN(level)) return absentLevel;
	return Math.max(absentLevel, Math.floor(level));
}

/** Does NOT coerce, unlike a level, and is never min-clamped: see the kind table in DESIGN.md. */
function resolveBudget(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Keys this build does not know are dropped, so nothing downstream can consult one by accident.
 * `localOriginFloors`: the level this build advertises (`buildLocalCapabilities`), the ceiling of the resolved one.
 */
export function resolvePeerCapabilities(
	bag: any,
	localOriginFloors: number = ORIGIN_FLOORS_CAPABILITY
): ResolvedPeerCapabilities {
	return Object.freeze({
		safeCopyAudit: bag?.safeCopyAudit === 1 ? 1 : 0,
		protocolVersion: resolveLevel(bag?.protocolVersion, LOCAL_PROTOCOL_VERSION, MINIMUM_PROTOCOL_VERSION),
		subscriptionSetupAck: resolveLevel(bag?.subscriptionSetupAck, SUBSCRIPTION_SETUP_ACK_CAPABILITY, 0),
		subscriptionSetupBudgetMs: resolveBudget(bag?.subscriptionSetupBudgetMs),
		recordLocks: resolveExactLevel(bag?.recordLocks, 0),
		originCursors: resolveLevel(bag?.originCursors, ORIGIN_CURSORS_CAPABILITY, 0),
		originFloors: resolveLevel(bag?.originFloors, localOriginFloors, 0),
		tableLifecycle: resolveLevel(bag?.tableLifecycle, TABLE_LIFECYCLE_CAPABILITY, 0),
		residencyStubCopy: resolveLevel(bag?.residencyStubCopy, RESIDENCY_STUB_COPY_CAPABILITY, 0),
		residencyNotResident: resolveLevel(bag?.residencyNotResident, RESIDENCY_NOT_RESIDENT_CAPABILITY, 0),
		residencySlots: resolveLevel(bag?.residencySlots, RESIDENCY_SLOTS_CAPABILITY, 0),
		shardingRecovery: resolveLevel(bag?.shardingRecovery, SHARDING_RECOVERY_CAPABILITY, 0),
		confirmationMarkers: resolveLevel(bag?.confirmationMarkers, CONFIRMATION_MARKERS_CAPABILITY, 0),
		ownOriginRecovery: resolveLevel(bag?.ownOriginRecovery, OWN_ORIGIN_RECOVERY_CAPABILITY, 0),
		blobResend: resolveLevel(bag?.blobResend, BLOB_RESEND_CAPABILITY, 0),
		logAnswer: resolveLevel(bag?.logAnswer, LOG_ANSWER_CAPABILITY, 0),
		snapshotCopies: resolveLevel(bag?.snapshotCopies, SNAPSHOT_COPIES_CAPABILITY, 0),
	});
}

export function peerSupportsTableLifecycle(resolved: ResolvedPeerCapabilities): boolean {
	return resolved.tableLifecycle >= TABLE_LIFECYCLE_CAPABILITY;
}

export function peerSupportsResidencyStubCopy(resolved: ResolvedPeerCapabilities): boolean {
	return resolved.residencyStubCopy >= RESIDENCY_STUB_COPY_CAPABILITY;
}

export function peerSupportsResidencyNotResident(resolved: ResolvedPeerCapabilities): boolean {
	return resolved.residencyNotResident >= RESIDENCY_NOT_RESIDENT_CAPABILITY;
}

export function peerSupportsResidencySlots(resolved: ResolvedPeerCapabilities): boolean {
	return resolved.residencySlots >= RESIDENCY_SLOTS_CAPABILITY;
}

export function peerSupportsShardingRecovery(resolved: ResolvedPeerCapabilities): boolean {
	return resolved.shardingRecovery >= SHARDING_RECOVERY_CAPABILITY;
}

export function peerSupportsConfirmationMarkers(resolved: ResolvedPeerCapabilities): boolean {
	return resolved.confirmationMarkers >= CONFIRMATION_MARKERS_CAPABILITY;
}

export function peerSupportsOwnOriginRecovery(resolved: ResolvedPeerCapabilities): boolean {
	return resolved.ownOriginRecovery >= OWN_ORIGIN_RECOVERY_CAPABILITY;
}

export function peerSupportsBlobResend(resolved: ResolvedPeerCapabilities): boolean {
	return resolved.blobResend >= BLOB_RESEND_CAPABILITY;
}

export function peerSupportsLogAnswer(resolved: ResolvedPeerCapabilities): boolean {
	return resolved.logAnswer >= LOG_ANSWER_CAPABILITY;
}

export function peerComparesSnapshotCopies(resolved: ResolvedPeerCapabilities): boolean {
	return resolved.snapshotCopies >= SNAPSHOT_COPIES_CAPABILITY;
}

/** The only reader of the `recordLocks` level: the send gate and the participant set both go through here. */
export function peerSupportsRecordLocks(resolved: ResolvedPeerCapabilities): boolean {
	return resolved.recordLocks === RECORD_LOCKS_CAPABILITY;
}

export function peerSupportsOriginCursors(resolved: ResolvedPeerCapabilities): boolean {
	return resolved.originCursors >= ORIGIN_CURSORS_CAPABILITY;
}

export function peerSupportsOriginFloors(resolved: ResolvedPeerCapabilities): boolean {
	return resolved.originFloors >= 1;
}

/** Both sides certify at level 2: durable floors, floor-only resume, revocation. */
export function peerCertifiesCheckpointFloors(resolved: ResolvedPeerCapabilities): boolean {
	return resolved.originFloors >= CHECKPOINT_FLOORS_LEVEL;
}

/** A peer that advertised nothing — the pre-registry baseline. */
export const ABSENT_PEER_CAPABILITIES: ResolvedPeerCapabilities = resolvePeerCapabilities(undefined);

/**
 * The `recordLocks` level this node ADVERTISES — the only thing a peer can act on. A node whose bag
 * is suppressed (the test's `HARPER_TEST_OMIT_REPLICATION_CAPABILITIES`, or any future path that sends
 * no bag) advertises 0 even with the feature enabled, and must then treat itself as a non-member too:
 * every peer will exclude it from their ring while it would still include itself, and two nodes
 * computing different rings for one key is the two-arbiter hazard the versioned level exists to
 * prevent. The transport's `homeMap()` withholds unless this is exactly `RECORD_LOCKS_CAPABILITY`.
 */
export function advertisedRecordLocksLevel(recordLocksEnabled: boolean, bagOmitted: boolean): number {
	return recordLocksEnabled && !bagOmitted ? RECORD_LOCKS_CAPABILITY : 0;
}

/**
 * The budget is passed in, not derived here: it comes from `PING_INTERVAL`, an `env.get` read evaluated
 * when `replicationConnection.ts` loads. Deriving it behind this module's import graph would let an
 * earlier importer evaluate it before config loads and silently advertise a default-derived budget.
 */
export function buildLocalCapabilities(
	subscriptionSetupBudgetMs: number,
	recordLocksEnabled: boolean,
	perOriginLogs: boolean,
	durableFloors = false
): Readonly<Record<string, number>> {
	return Object.freeze({
		safeCopyAudit: 1,
		protocolVersion: LOCAL_PROTOCOL_VERSION,
		subscriptionSetupAck: SUBSCRIPTION_SETUP_ACK_CAPABILITY,
		subscriptionSetupBudgetMs,
		// A node that has not enabled cluster locks never grants, so it must not claim it would.
		recordLocks: advertisedRecordLocksLevel(recordLocksEnabled, false),
		// LMDB keys one shared audit log by local time, so it has no origin cursor to send or apply.
		originCursors: perOriginLogs ? ORIGIN_CURSORS_CAPABILITY : 0,
		originFloors: perOriginLogs ? (durableFloors ? ORIGIN_FLOORS_CAPABILITY : 1) : 0,
		tableLifecycle: TABLE_LIFECYCLE_CAPABILITY,
		residencyStubCopy: RESIDENCY_STUB_COPY_CAPABILITY,
		residencyNotResident: RESIDENCY_NOT_RESIDENT_CAPABILITY,
		residencySlots: RESIDENCY_SLOTS_CAPABILITY,
		shardingRecovery: perOriginLogs ? SHARDING_RECOVERY_CAPABILITY : 0,
		confirmationMarkers: CONFIRMATION_MARKERS_CAPABILITY,
		ownOriginRecovery: perOriginLogs ? OWN_ORIGIN_RECOVERY_CAPABILITY : 0,
		blobResend: BLOB_RESEND_CAPABILITY,
		logAnswer: perOriginLogs ? LOG_ANSWER_CAPABILITY : 0,
		snapshotCopies: perOriginLogs ? SNAPSHOT_COPIES_CAPABILITY : 0,
	});
}

/** Field comparison, not identity: every handshake resolves a fresh object, so identity always differs. */
export function samePeerCapabilities(a: ResolvedPeerCapabilities | undefined, b: ResolvedPeerCapabilities): boolean {
	return (
		a !== undefined &&
		a.safeCopyAudit === b.safeCopyAudit &&
		a.protocolVersion === b.protocolVersion &&
		a.subscriptionSetupAck === b.subscriptionSetupAck &&
		a.subscriptionSetupBudgetMs === b.subscriptionSetupBudgetMs &&
		a.recordLocks === b.recordLocks &&
		a.originCursors === b.originCursors &&
		a.originFloors === b.originFloors &&
		a.tableLifecycle === b.tableLifecycle &&
		a.residencyStubCopy === b.residencyStubCopy &&
		a.residencyNotResident === b.residencyNotResident &&
		a.residencySlots === b.residencySlots &&
		a.shardingRecovery === b.shardingRecovery &&
		a.confirmationMarkers === b.confirmationMarkers &&
		a.ownOriginRecovery === b.ownOriginRecovery &&
		a.blobResend === b.blobResend &&
		a.logAnswer === b.logAnswer &&
		a.snapshotCopies === b.snapshotCopies
	);
}

/**
 * The subscription-setup view over a resolved set, separate because the clamp needs the caller's runtime
 * local timeout. The upper bound is what stops a peer disabling the receiver's independent recovery net.
 */
export function subscriptionSetupCapabilityFrom(
	resolved: ResolvedPeerCapabilities,
	localTimeoutMs: number,
	usePeerBudget: boolean
): { supported: boolean; timeoutMs: number } {
	const supported = resolved.subscriptionSetupAck >= SUBSCRIPTION_SETUP_ACK_CAPABILITY;
	const peerBudgetMs = resolved.subscriptionSetupBudgetMs;
	const maxPeerSetupBudgetMs = Math.max(localTimeoutMs * 4, 10 * 60_000);
	const timeoutMs =
		usePeerBudget && supported && peerBudgetMs !== undefined
			? Math.max(localTimeoutMs, Math.min(peerBudgetMs, maxPeerSetupBudgetMs))
			: localTimeoutMs;
	// The setup watchdog hands this straight to `setTimeout`, where a NaN or non-positive value fires on
	// the next tick — on every link at once, since every node advertises the same bag. This bounds the
	// peer-derived branch; `localTimeoutMs` is the caller's own guarantee (`positiveMsOr`).
	return { supported, timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : localTimeoutMs };
}

export interface UnknownCommandState {
	count: number;
	lastCommand: number | undefined;
}

export function createUnknownCommandState(): UnknownCommandState {
	return { count: 0, lastCommand: undefined };
}

/** `command` is whatever the peer put in element 0: all values count, only a safe integer is logged. */
export function noteUnknownCommand(state: UnknownCommandState, command: unknown): number | 'non-numeric' {
	const safe = Number.isSafeInteger(command) ? (command as number) : undefined;
	state.count++;
	state.lastCommand = safe;
	return safe ?? 'non-numeric';
}
