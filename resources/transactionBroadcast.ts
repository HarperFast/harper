import { basename } from 'node:path';
import { warn } from '../utility/logging/harper_logger.ts';
import { DatabaseClosingError, DatabaseGenerationChangedError } from '../utility/errors/hdbError.ts';
import { IterableEventQueue, CLOSES_WHEN_ENDED } from './IterableEventQueue.ts';
import { ORIGIN_FLOOR_TICK_MS, localStartBound, threadStartBound } from './originClosedFloor.ts';
import {
	LOG_CURSORS,
	type LogPosition,
	captureCertifiedFloors,
	positionBefore,
	readOriginStateEpoch,
	sameCertifiedFloors,
	type CertifiedFloors,
} from './subscriptionCheckpoint.ts';
import { keyArrayToString } from './Resources.ts';
import type { Id } from './ResourceInterface.ts';

const allSubscriptions = Object.create(null); // using it as a map that doesn't change much
const allSameThreadSubscriptions = Object.create(null); // using it as a map that doesn't change much
// The handle each database path was last opened with on this thread, kept as a token so a retired database's closed
// store graph is not retained. A registration through any other handle would join the entry the current store's
// commits drive while reading through that handle's closed stores.
const HANDLE_TOKEN = Symbol('subscription-handle');
const currentHandles = new Map<
	string,
	{ token: symbol; generationId: string | undefined; tracksGeneration: boolean }
>();

// A store with no generation (LMDB) is never replaced by a copy, so its reopen is only ever a close.
function generationChanged(
	generationId: string | null | undefined,
	currentId: string | null | undefined,
	tracksGeneration: boolean
): boolean {
	return tracksGeneration && !(generationId != null && generationId === currentId);
}

function closingError(auditStore: any, path: string): DatabaseClosingError {
	return new DatabaseClosingError(auditStore?.rootStore?.databaseName ?? basename(path));
}
/**
 * This module/function is responsible for the main work of tracking subscriptions and listening for new transactions
 * that have occurred on any thread, and then reading through the transaction log to notify listeners. This is
 * responsible for cleanup of subscriptions as well.
 * @param table
 * @param key
 * @param listener
 * @param startTime
 * @param options
 */
export function addSubscription(table, key, listener?: (key) => any, startTime?: number, options?: any) {
	const path = table.primaryStore.path;
	const tableId = table.primaryStore.tableId;
	// set up the subscriptions map. We want to just use a single map (per table) for efficient delegation
	// (rather than having every subscriber filter every transaction)
	let databaseSubscriptions;
	if (!path) {
		throw new Error('No path for table primary store');
	}
	const generationId = table.auditStore?.databaseGeneration?.id ?? null;
	const current = currentHandles.get(path);
	const replaced = current !== undefined && table.auditStore?.[HANDLE_TOKEN] !== current.token;
	if (replaced || storeStatus(table.auditStore) === 'closed') {
		if (options?.scope === 'full-database') return;
		throw replaced && generationChanged(generationId, current.generationId, current.tracksGeneration)
			? new DatabaseGenerationChangedError()
			: closingError(table.auditStore, path);
	}
	// sampled before the log is opened or drained, so a commit the subscriber could miss is above it
	let startBound: ReturnType<typeof localStartBound>;
	let committedThrough: number | undefined;
	// sampled on every registration: the drain below can end the last progress consumer and clear the certified mark
	if (options?.reportProgress && table.auditStore?.reusableIterable) {
		startBound = (options.crossThreads === false ? threadStartBound : localStartBound)(table.primaryStore.rootStore);
	} else if (options?.reportProgress && table.auditStore && !startTime) {
		// a read during a close flush arms a read-txn reset that throws on the next tick
		if (storeStatus(table.auditStore) === 'closing') throw closingError(table.auditStore, path);
		committedThrough = newestCommittedKey(table.auditStore);
	}
	if (options?.crossThreads === false) {
		// we are only listening for commits on our own thread, so we use a separate subscriber and sequencer tracker
		databaseSubscriptions = allSameThreadSubscriptions[path] || (allSameThreadSubscriptions[path] = []);
		databaseSubscriptions.sameThread = true;
		listenToCommits(table.primaryStore, table.auditStore);
	} else {
		databaseSubscriptions = allSubscriptions[path] || (allSubscriptions[path] = []);
		const auditStore = table.auditStore;
		// A new subscriber receives only what commits after it registers (resources/DESIGN.md).
		if (!databaseSubscriptions.activeCount) {
			// what a pass left belongs to the range before
			databaseSubscriptions.transactionOpen = false;
			// with rocksdb-js iterator we can and should not specify a start time so we just start at the end of the txn log
			// and still match older version numbers that may commit in the future. But we have to start
			// immediately so we are at the right position.
			if (auditStore.reusableIterable) auditStore.subscriptionLogRange = auditStore.getRange({ peekAhead: true });
			// LMDB passes read from lastTxnTime, which no pass advanced while nothing was subscribed
			else if (committedThrough !== undefined) databaseSubscriptions.lastTxnTime = committedThrough;
			else if (!storeClosing(auditStore)) databaseSubscriptions.lastTxnTime = newestCommittedKey(auditStore);
		} else if (!databaseSubscriptions.passYielded && !databaseSubscriptions.dispatching) {
			notifyFromTransactionData(
				databaseSubscriptions,
				auditStore.reusableIterable ? auditStore.subscriptionLogRange : null,
				false,
				true
			);
		}
		if (!auditStore.hasSubscriptionCommitListener) {
			// Coalesce 'committed' bursts: instead of iterating the audit log synchronously inside the
			// commit microtask (which pegs the event loop during replication backlog catch-up), defer
			// to setImmediate. Multiple commits within the same turn collapse into one notify pass.
			// notifyScheduled stays true for the full drain — including yield-and-resume — so new
			// 'committed' events that fire mid-drain don't spawn an overlapping notify pass.
			auditStore.on('committed', () => {
				if (!databaseSubscriptions.activeCount) {
					// No per-key listeners; skip the expensive audit-log iteration entirely. But still
					// rotate the nextTransaction promise so any whenNextTransaction() waiter (used by
					// outbound replication on databases with no local subscribers) wakes up.
					wakeCommitWaiters(auditStore);
					return;
				}
				if (databaseSubscriptions.notifyScheduled) {
					databaseSubscriptions.wakeOwed = true;
					return;
				}
				databaseSubscriptions.notifyScheduled = true;
				setImmediate(() => notifyFromTransactionData(databaseSubscriptions, auditStore.subscriptionLogRange, true));
			});
			auditStore.hasSubscriptionCommitListener = true;
		}
	}
	databaseSubscriptions.auditStore = table.auditStore;
	databaseSubscriptions.generationId ??= generationId;
	if (databaseSubscriptions.lastTxnTime == null) {
		databaseSubscriptions.lastTxnTime = Date.now();
	}
	if (options?.scope === 'full-database') {
		return;
	}
	let tableSubscriptions = databaseSubscriptions[tableId];
	if (!tableSubscriptions) {
		tableSubscriptions = databaseSubscriptions[tableId] = new Map();
		tableSubscriptions.envs = databaseSubscriptions;
		tableSubscriptions.tableId = tableId;
		tableSubscriptions.store = table.primaryStore;
		tableSubscriptions.idPatterns = undefined;
	}

	key = keyArrayToString(key);
	const subscription = new Subscription(listener);
	subscription.startTime = startTime;
	subscription.databaseGeneration = table.auditStore?.databaseGeneration?.id;
	joinKeySubscriptions(tableSubscriptions, key, subscription);
	databaseSubscriptions.activeCount = (databaseSubscriptions.activeCount || 0) + 1;
	if (options?.reportProgress && table.auditStore?.reusableIterable) {
		if (!databaseSubscriptions.progressConsumers) startProgressTracking(databaseSubscriptions, table.auditStore);
		databaseSubscriptions.progressConsumers = (databaseSubscriptions.progressConsumers || 0) + 1;
		subscription.reportsProgress = true;
		subscription.registeredThrough = databaseSubscriptions.certifiedThrough;
		if (startBound)
			subscription.localResumeStart = 'above' in startBound ? startBound.above : positionBefore(startBound.atOrAbove);
		const dbisDb = table.dbisDB ?? table.constructor?.dbisDB;
		if (dbisDb && !databaseSubscriptions.sameThread && !databaseSubscriptions.originFloorTimer)
			startOriginTracking(databaseSubscriptions, dbisDb);
		if (options[LOG_CURSORS] !== undefined && !databaseSubscriptions.sameThread) {
			trackLogPositions(databaseSubscriptions, table.auditStore.subscriptionLogRange);
			databaseSubscriptions.cursorConsumers = (databaseSubscriptions.cursorConsumers || 0) + 1;
			subscription.keepsCursors = true;
			subscription.missedAtRegistration = missedEntries(databaseSubscriptions);
			// a pass that yielded after a transaction's last entry, or has drained, stands between transactions
			if (
				databaseSubscriptions.transactionOpen &&
				(databaseSubscriptions.dispatching || databaseSubscriptions.passYielded)
			) {
				// this database's own range: `dispatchedLog` is cleared across a yield and names a nested pass's log
				subscription.joinedTransaction = {
					key: databaseSubscriptions.lastTxnTime,
					log: databaseSubscriptions.passRange?.lastLogName?.(),
				};
				(databaseSubscriptions.joined ??= new Set()).add(subscription);
			}
		}
	} else if (committedThrough !== undefined) subscription.localResumeStart = committedThrough;
	return subscription;
}

/** How long position tracking outlives the last subscription that keeps cursors, so a reconnect does not re-anchor. */
const POSITION_TRACKING_LINGER_MS = 60_000;

/**
 * Turns on the broadcast range's per-log positions for subscriptions that keep cursors. The range is replaced
 * whenever the database's last subscription of any kind ends, and a new one starts untracked.
 */
function trackLogPositions(databaseSubscriptions: any, range: any) {
	clearTimeout(databaseSubscriptions.positionLinger);
	databaseSubscriptions.positionLinger = undefined;
	if (databaseSubscriptions.trackedRange === range) return;
	range.trackPositions(true);
	databaseSubscriptions.trackedRange = range;
	databaseSubscriptions.logPositions = undefined;
}

function releaseLogPositions(databaseSubscriptions: any) {
	if (--databaseSubscriptions.cursorConsumers > 0 || databaseSubscriptions.positionLinger) return;
	const range = databaseSubscriptions.trackedRange;
	databaseSubscriptions.positionLinger = setTimeout(() => {
		databaseSubscriptions.positionLinger = undefined;
		if (databaseSubscriptions.cursorConsumers > 0 || databaseSubscriptions.trackedRange !== range) return;
		databaseSubscriptions.trackedRange = undefined;
		range.trackPositions(false);
	}, POSITION_TRACKING_LINGER_MS);
	databaseSubscriptions.positionLinger.unref?.();
}

/**
 * By transaction-log name, the position just after the last transaction the broadcast has dispatched whole from that
 * log to every subscriber registered at the time. Undefined while a pass is dispatching, and once a failed read has
 * stopped progress.
 */
export function logPositions(subscription: any): Map<string, LogPosition | undefined> | undefined {
	const subscriptions = subscription.subscriptions?.tables?.envs;
	if (!subscription.keepsCursors || !subscriptions || subscriptions.dispatching) return;
	const range = subscriptions.auditStore?.subscriptionLogRange;
	if (!range || subscriptions.trackedRange !== range) return;
	if (rangeFailures(range) > 0) stopProgress(subscriptions);
	if (subscriptions.progressStopped) return;
	// the range moves only in a pass, so every subscription that asks between two passes shares one map
	return (subscriptions.logPositions ??= range.logPositions());
}

let dispatchedLog: string | undefined;
let dispatchedBefore: LogPosition | undefined;
let dispatchedRange: any;
/** The transaction log the entry being dispatched came from, when the broadcast tracks log positions. */
export function dispatchingLog(): string | undefined {
	return dispatchedLog;
}
/** That log's position just before the transaction of the entry being dispatched. */
export function dispatchingPositionBefore(): LogPosition | undefined {
	return dispatchedBefore;
}
/** Where that transaction starts in its log: with its timestamp, the position just after it. */
export function dispatchingPlaceBefore(): { sequence: number; offset: number } | undefined {
	return dispatchedRange?.lastPlaceBefore();
}

/**
 * Whether the broadcast passed over an entry it could not route since `subscription` registered: an event it then
 * delivers from that database can follow a change it never delivered.
 */
export function missedSinceRegistered(subscription: any): boolean {
	return missedEntries(subscription.subscriptions?.tables?.envs) !== subscription.missedAtRegistration;
}

/** Ends `subscription` (`subscription.endTransaction()`) at the end of a drained pass of its database that missed an entry. */
export function watchForGaps(subscription: any) {
	const databaseSubscriptions = subscription.subscriptions?.tables?.envs;
	if (databaseSubscriptions) (databaseSubscriptions.positioned ??= new Set()).add(subscription);
}

/**
 * Holds `subscription`'s events of a transaction until the broadcast dispatches that transaction's last entry from its
 * log: it then calls `subscription.endTransaction(log, key)`.
 */
export function holdUntilTransactionEnds(subscription: any) {
	const databaseSubscriptions = subscription.subscriptions?.tables?.envs;
	if (!databaseSubscriptions) return;
	(databaseSubscriptions.holding ??= new Set()).add(subscription);
	// kept on it: an ended subscription no longer reaches its database's state
	subscription.holdingIn = databaseSubscriptions;
}

export function releaseHold(subscription: any) {
	subscription.holdingIn?.holding?.delete(subscription);
	subscription.holdingIn = undefined;
}

/** A drained pass ends between transactions: a missed entry ends a positioned feed even with nothing after it. */
function checkPositionedFeeds(subscriptions: any) {
	if (subscriptions.joined?.size > 0) {
		// a transaction joined part way through has ended
		for (const subscription of subscriptions.joined) subscription.joinedTransaction = undefined;
		subscriptions.joined.clear();
	}
	if (!(subscriptions.positioned?.size > 0)) return;
	const missed = missedEntries(subscriptions);
	const range = subscriptions.auditStore?.subscriptionLogRange;
	// every feed registered at this count of this range or was checked against it, so an idle one costs a pass nothing
	if (missed === subscriptions.missedAtLastCheck && range === subscriptions.rangeAtLastCheck) return;
	subscriptions.missedAtLastCheck = missed;
	subscriptions.rangeAtLastCheck = range;
	for (const subscription of subscriptions.positioned) {
		try {
			subscription.endTransaction(undefined, undefined);
		} catch (error) {
			warn(error);
		}
	}
}

function endTransaction(databaseSubscriptions: any, key: number | undefined) {
	const log = key === undefined ? undefined : dispatchedLog;
	for (const subscription of databaseSubscriptions.holding) {
		try {
			subscription.endTransaction(log, key);
		} catch (error) {
			warn(error);
		}
	}
}

/** A joined transaction ends at its log's last entry of it, so a later one of that log reusing its key is tagged. */
function endJoinedTransactions(subscriptions: any, key: number) {
	const log = subscriptions.passRange?.lastLogName?.();
	if (log === undefined) return;
	for (const subscription of subscriptions.joined) {
		const joined = subscription.joinedTransaction;
		if (joined === undefined || !subscription.subscriptions) subscriptions.joined.delete(subscription);
		else if (joined.key === key && joined.log === log) {
			subscription.joinedTransaction = undefined;
			subscriptions.joined.delete(subscription);
		}
	}
}

/** Whether the entry being dispatched is of the transaction `subscription` registered part way through. */
export function inJoinedTransaction(subscription: any, key: number): boolean {
	const joined = subscription.joinedTransaction;
	if (joined === undefined) return false;
	if (joined.key === key) return joined.log === undefined || joined.log === dispatchedLog;
	// a later transaction of the same log: the joined one has ended
	if (joined.log !== undefined && joined.log === dispatchedLog) subscription.joinedTransaction = undefined;
	return false;
}

/** Whether a log of the broadcast `subscription` reads from has stopped on a failure: it delivers nothing more. */
export function logStopped(subscription: any): boolean {
	return rangeFailures(subscription.subscriptions?.tables?.envs?.auditStore?.subscriptionLogRange) > 0;
}

/** Entries the broadcast of a database could not read or route: a failed or corrupt log stops without one. */
function missedEntries(databaseSubscriptions: any): number {
	return (
		(databaseSubscriptions?.unroutedEntries ?? 0) +
		rangeFailures(databaseSubscriptions?.auditStore?.subscriptionLogRange)
	);
}

function noteUnrouted(databaseSubscriptions: any) {
	databaseSubscriptions.unroutedEntries = (databaseSubscriptions.unroutedEntries ?? 0) + 1;
}

/**
 * LMDB stamps each log key at commit, under the write lock, from the native realtime clock, so a commit this read
 * cannot see yet takes a higher key as long as that clock never moves backwards; a stale snapshot only lowers the
 * result. An empty log gives 1, the bottom of the log above its symbol metadata keys.
 */
function newestCommittedKey(auditStore: any): number {
	auditStore.resetReadTxn?.();
	for (const key of auditStore.getKeys({ reverse: true, limit: 1 })) if (typeof key === 'number' && key > 1) return key;
	return 1;
}

let originCaptureInterval = ORIGIN_FLOOR_TICK_MS;
/** Test-only: how often the certified floors are captured for checkpoints and held same-thread passes re-capture. */
export function setOriginCaptureIntervalForTests(ms: number = ORIGIN_FLOOR_TICK_MS) {
	originCaptureInterval = ms;
}

/**
 * Per-origin certified floors for checkpoints: every `ORIGIN_FLOOR_TICK_MS` the floors are
 * captured, then a notify pass runs; the capture a pass began with is published once that pass drains, so every
 * entry below a captured floor — all in the log before the capture — has been dispatched by then. Shared by every
 * progress-reporting subscription on the database; an idle database pays one seq-row read and an empty pass.
 */
function startOriginTracking(databaseSubscriptions: any, dbisDb: any) {
	const auditStore = databaseSubscriptions.auditStore;
	databaseSubscriptions.capturedFloors = undefined;
	databaseSubscriptions.certifiedFloors = undefined;
	const capture = () => {
		if (!databaseSubscriptions.progressConsumers || auditStore.rootStore?.status === 'closed') {
			stopOriginTracking(databaseSubscriptions);
			return;
		}
		try {
			const captured = captureCertifiedFloors(auditStore, dbisDb);
			// equal floors keep their object, so a subscription tells an unchanged capture by identity
			if (!sameCertifiedFloors(captured, databaseSubscriptions.capturedFloors))
				databaseSubscriptions.capturedFloors = captured ?? null;
		} catch (error) {
			warn('Could not read the origin floors for subscription checkpoints', error);
			databaseSubscriptions.capturedFloors = null;
		}
		if (databaseSubscriptions.notifyScheduled) return;
		databaseSubscriptions.notifyScheduled = true;
		setImmediate(() => notifyFromTransactionData(databaseSubscriptions, auditStore.subscriptionLogRange, true));
	};
	databaseSubscriptions.originFloorTimer = setInterval(capture, originCaptureInterval);
	databaseSubscriptions.originFloorTimer.unref?.();
	capture();
}

function stopOriginTracking(databaseSubscriptions: any) {
	clearInterval(databaseSubscriptions.originFloorTimer);
	databaseSubscriptions.originFloorTimer = undefined;
	databaseSubscriptions.capturedFloors = undefined;
	databaseSubscriptions.certifiedFloors = undefined;
}

/** The per-origin floors every dispatched entry below which this subscription has been handed, or undefined. */
export function certifiedFloors(subscription: any): CertifiedFloors | undefined {
	const databaseSubscriptions = subscription.subscriptions?.tables?.envs;
	if (!subscription.reportsProgress || !databaseSubscriptions || databaseSubscriptions.progressStopped) return;
	const floors: CertifiedFloors | undefined = databaseSubscriptions.certifiedFloors ?? undefined;
	if (floors && floors.epoch !== readOriginStateEpoch(databaseSubscriptions.auditStore?.rootStore)) return;
	return floors;
}

function rangeFailures(range: any): number {
	return (range?.failedLogs?.size ?? 0) + (range?.corruptFrameStop?.breaks ?? 0);
}

function startProgressTracking(databaseSubscriptions: any, auditStore: any) {
	databaseSubscriptions.pendingProgressKey = undefined;
	// a key left by an earlier stretch of tracking does not cover what was dispatched untracked since
	databaseSubscriptions.dispatchedThrough = undefined;
	databaseSubscriptions.certifiedThrough = undefined;
	databaseSubscriptions.recheckedCeiling = undefined;
	// the log store ends a failed log's iteration quietly, and nothing after lost records can be certified
	if (rangeFailures(auditStore.subscriptionLogRange) > 0) stopProgress(databaseSubscriptions);
}

function advanceProgress(subscriptions: any, key: number, range: any): boolean {
	if (rangeFailures(range) > 0) {
		stopProgress(subscriptions);
		return false;
	}
	if (!(subscriptions.dispatchedThrough >= key)) subscriptions.dispatchedThrough = key;
	return true;
}

/**
 * Preserve a completed scalar replay's observed key as a candidate, never as a certificate. Entries before
 * registration belong to the replay; the registry delivers entries committed since registration. Even a pass
 * already in progress may certify this candidate only below its pre-drain reservation ceiling, after draining.
 */
export function completedReplayThrough(subscription: any, key: number): void {
	const subscriptions = subscription.subscriptions?.tables?.envs;
	if (!subscription.reportsProgress || !subscriptions?.progressConsumers || subscriptions.progressStopped) return;
	if (subscriptions.sameThread) return;
	if (!advanceProgress(subscriptions, key, subscriptions.auditStore?.subscriptionLogRange)) return;
	if (subscriptions.notifyScheduled || subscriptions.dispatching || subscriptions.passYielded) return;
	if (subscriptions.auditStore?.rootStore?.status !== 'open') return;
	subscriptions.notifyScheduled = true;
	setImmediate(() => notifyFromTransactionData(subscriptions, subscriptions.auditStore.subscriptionLogRange, true));
}

function stopProgress(databaseSubscriptions: any) {
	if (databaseSubscriptions.progressStopped) return;
	databaseSubscriptions.progressStopped = true;
	warn(
		'The transaction log could not be read in full; durable subscription positions on it stop advancing, and on the system database live-subscription revocation falls back to periodic full rechecks'
	);
}

/**
 * Whether every transaction-log record since `subscription` registered was read and routable, so it missed
 * none addressed to it. Known only for a subscription that tracks progress, and only while it is open.
 */
export function deliveryCertified(subscription: any): boolean {
	const databaseSubscriptions = subscription.subscriptions?.tables?.envs;
	if (!subscription.reportsProgress || !databaseSubscriptions) return false;
	// a failed read ends a drain as if the log were exhausted, so no later record may come to latch it
	if (rangeFailures(databaseSubscriptions.auditStore?.subscriptionLogRange) > 0) stopProgress(databaseSubscriptions);
	return !databaseSubscriptions.progressStopped;
}

/**
 * The key below which every local write the registry delivers (every thread's for the cross-thread registry,
 * this thread's for a `crossThreads: false` one) has been dispatched to every subscriber registered at the time,
 * and none can still land. A completed scalar replay may supply a candidate from before registration, outside
 * the registry's live-delivery contract. Either candidate is held at the ceiling the dispatching pass
 * captured (`captureCeiling`). Undefined before a pass has certified one since progress tracking began.
 */
export function certifiedThrough(subscription: any): number | undefined {
	return subscription.subscriptions?.tables?.envs?.certifiedThrough;
}

/**
 * Captured before a pass drains the log: a local key at or below it was committed before the capture, so the
 * drain reads it; a key reserved later is above the capture's sample, and one outstanding at the capture is
 * above its bound. A reservation is released a microtask after its commit settles and its entry is read only by
 * the next pass, so a scan after a drain, or on a read, would take a released key for a dispatched one.
 */
function captureCeiling(subscriptions: any, auditStore: any): void {
	subscriptions.passCeiling = undefined;
	subscriptions.passCeilingReserved = false;
	const rootStore = auditStore?.rootStore;
	if (!rootStore || rootStore.status === 'closed') return;
	const bound = (subscriptions.sameThread === true ? threadStartBound : localStartBound)(rootStore);
	if (bound === undefined) return;
	if ('above' in bound) subscriptions.passCeiling = bound.above;
	else {
		subscriptions.passCeiling = positionBefore(bound.atOrAbove);
		subscriptions.passCeilingReserved = true;
	}
}

function certifyProgress(subscriptions: any, readEntries: boolean): void {
	const through = subscriptions.dispatchedThrough;
	const ceiling = subscriptions.passCeiling;
	if (through === undefined || ceiling === undefined) return;
	const certified = ceiling < through ? ceiling : through;
	if (!(subscriptions.certifiedThrough >= certified)) subscriptions.certifiedThrough = certified;
	// a commit's own pass can capture before its reservation is released, which lands after the commit settles:
	// a pass that dispatched entries and was held gets one follow-up pass, whose capture sees the release. A pass
	// that read nothing and was held by a clock sample, not a reservation, is held by another origin's key ahead of
	// this clock (every local key it had read is below the sample): only time certifies it, so no pass follows
	if (
		ceiling < through &&
		(readEntries || (subscriptions.passCeilingReserved && !(subscriptions.recheckedCeiling >= ceiling)))
	) {
		subscriptions.recheckedCeiling = ceiling;
		subscriptions.recheckPending = true;
	}
	if (!(ceiling < through)) {
		// a follow-up a synchronous drain requested while this pass was pending has nothing left to certify
		subscriptions.recheckPending = false;
		if (subscriptions.recaptureTimer) {
			clearTimeout(subscriptions.recaptureTimer);
			subscriptions.recaptureTimer = undefined;
		}
	}
	// a same-thread registry runs no capture tick (its pass would drain the cross-thread registry's log range), so
	// a hold that ends in an abort is re-captured on its own timer
	if (ceiling < through && subscriptions.sameThread && !subscriptions.recaptureTimer) {
		subscriptions.recaptureTimer = setTimeout(() => {
			subscriptions.recaptureTimer = undefined;
			if (
				subscriptions.dispatching ||
				subscriptions.notifyScheduled ||
				subscriptions.auditStore?.rootStore?.status === 'closed'
			)
				return;
			subscriptions.notifyScheduled = true;
			notifyFromTransactionData(subscriptions, [], true);
		}, originCaptureInterval);
		subscriptions.recaptureTimer.unref?.();
	}
}

/**
 * End every subscription this thread registered on the database before `auditStore` reopened it: its commit
 * listener and its table's stores belong to the closed handle, so it can never deliver again. On a store that
 * tracks generations, another or an unknown one must resynchronize; otherwise the retryable
 * `DatabaseClosingError`. `auditStore` becomes the only handle `addSubscription` accepts on the path before
 * any listener runs.
 */
export function endSubscriptionsFromEarlierHandles(auditStore: any, tracksGeneration: boolean): void {
	const path = auditStore.rootStore.path;
	const generationId = auditStore.databaseGeneration?.id;
	const token = Symbol(basename(path));
	auditStore[HANDLE_TOKEN] = token;
	currentHandles.set(path, { token, generationId, tracksGeneration });
	for (const registry of [allSubscriptions, allSameThreadSubscriptions]) {
		const databaseSubscriptions = registry[path];
		if (!databaseSubscriptions) continue;
		delete registry[path];
		const changed = generationChanged(databaseSubscriptions.generationId, generationId, tracksGeneration);
		for (const tableId in databaseSubscriptions) {
			const tableSubscriptions = databaseSubscriptions[tableId];
			if (!(tableSubscriptions instanceof Map)) continue;
			for (const keySubscriptions of tableSubscriptions.values()) {
				for (const subscription of [...keySubscriptions]) {
					try {
						subscription.close(changed ? new DatabaseGenerationChangedError() : closingError(auditStore, path));
					} catch (error) {
						try {
							warn(error);
						} catch {}
					}
				}
			}
		}
	}
}

function endSubscription(this: Subscription) {
	this.end();
}
/**
 * The range the broadcast reads, which a replay reads `until` so the two meet at one log position: every entry
 * below it is the replay's, every entry at or above it the broadcast's. Undefined keeps a replay on the key gate:
 * LMDB reads by key, so a key is a position, and a same-thread registry has no shared cursor (harper#3980).
 * Destroying a log (`purgeLogs({ destroy: true })`, which nothing in Harper calls) would void its bounds.
 */
export function broadcastRange(subscription: any): any {
	const subscriptions = subscription.subscriptions?.tables?.envs;
	if (!subscriptions || subscriptions.sameThread) return;
	return subscriptions.auditStore?.subscriptionLogRange;
}

export function isDispatching(subscription: any): boolean {
	return subscription.subscriptions?.tables?.envs?.dispatching === true;
}

/**
 * This is the class that is returned from subscribe calls and provide the interface to set a callback, end the
 * subscription and get the initial state.
 */
class Subscription extends IterableEventQueue {
	listener: (recordId: Id, auditEntry: any, txnLogKey: number, beginTxn: boolean) => void;
	/** What the subscriber's listener, called with `this` bound to the subscription, keeps about it. */
	state: any;
	subscriptions: any;
	startTime?: number;
	databaseGeneration?: string;
	includeDescendants?: boolean;
	// set only for a resumed, progress-reporting, checkpointed or transactional subscription, so not defined on every one
	declare resumeVerified?: Promise<boolean>;
	declare reportsProgress?: boolean;
	/** The broadcast tracks log positions for it (`logPositions`), and its events carry their log and position. */
	declare keepsCursors?: boolean;
	declare missedAtRegistration?: number;
	declare joinedTransaction?: { key: number; log: string | undefined };
	/** With held transactions (`holdUntilTransactionEnds`): called when one of a log's transactions ends. */
	declare endTransaction?: (log: string | undefined, key: number | undefined) => void;
	declare holdingIn?: any;
	declare registeredThrough?: number;
	declare unresumableThrough?: number;
	/**
	 * With no `registeredThrough`: an exclusive start that skips no local key reserved (LMDB: committed) when it
	 * registered or later.
	 */
	declare localResumeStart?: number;
	declare sentCount?: number;
	declare lowestLateUnconsumed?: (consumed: number) => number | undefined;
	declare progress?: () => number | undefined;
	declare checkpoint?: (holds?: Map<number, number>) => any;
	declare checkpointFloor?: (holds?: Map<number, number>) => number | undefined;
	/** A checkpoint-resumed subscription takes every live entry: its replay seeks per log, so no key gate applies. */
	declare ungated?: boolean;
	/** A collection replay's resume cursor (exclusive), apart from `startTime`, which gates live delivery. */
	declare replayedThrough?: number;
	declare supportsTransactions?: boolean;
	declare onlyChildren?: boolean;
	/**
	 * Set by a consumer that never writes to an event (the MQTT session): a table's live listener then hands it the
	 * event object it built for the record's other such subscriptions, rather than building one of its own.
	 */
	declare sharesLiveEvents?: boolean;
	constructor(listener) {
		super();
		this.listener = listener;
		// own from the start, so arming the limit when it goes live changes no subscription's shape
		this.maxQueued = Infinity;
		this.queueCeiling = Infinity;
		this.on('close', endSubscription);
	}
	end() {
		const subscriptions = this.subscriptions;
		if (subscriptions) {
			this.subscriptions = null;
			const envSubscriptions = subscriptions.tables?.envs;
			if (envSubscriptions?.activeCount > 0) envSubscriptions.activeCount--;
			if (this.reportsProgress) {
				this.reportsProgress = false;
				if (envSubscriptions?.progressConsumers > 0) envSubscriptions.progressConsumers--;
				if (envSubscriptions && !envSubscriptions.progressConsumers) stopOriginTracking(envSubscriptions);
			}
			if (this.keepsCursors) {
				// an inactive subscription drops what it holds
				this.endTransaction?.(undefined, undefined);
				releaseHold(this);
				envSubscriptions?.positioned?.delete(this);
				this.keepsCursors = false;
				if (envSubscriptions) releaseLogPositions(envSubscriptions);
			}
			// splicing would shift the next subscriber past a loop walking this array, which compacts it when it finishes
			if (subscriptions.traversals > 0) subscriptions.hasEnded = true;
			else {
				const index = subscriptions.indexOf(this);
				if (index > -1) subscriptions.splice(index, 1);
				if (subscriptions.length === 0) detachKeySubscriptions(subscriptions);
			}
		}
		this.close();
	}
	toJSON() {
		return { name: 'subscription' };
	}
}
// end() always closes the queue, which emits 'close'
Subscription.prototype[CLOSES_WHEN_ENDED] = true;
function endTraversal(keySubscriptions) {
	if (--keySubscriptions.traversals === 0 && keySubscriptions.hasEnded) {
		keySubscriptions.hasEnded = false;
		let kept = 0;
		for (let i = 0; i < keySubscriptions.length; i++) {
			const subscription = keySubscriptions[i];
			if (subscription.subscriptions) keySubscriptions[kept++] = subscription;
		}
		keySubscriptions.length = kept;
		if (kept === 0) detachKeySubscriptions(keySubscriptions);
	}
}
function detachKeySubscriptions(keySubscriptions) {
	const tableSubscriptions = keySubscriptions.tables;
	if (tableSubscriptions) {
		// TODO: Handle cleanup of wildcard
		tableSubscriptions.delete(keySubscriptions.key);
		if (typeof keySubscriptions.key === 'symbol') detachIdPattern(tableSubscriptions, keySubscriptions);
		if (tableSubscriptions.size === 0) delete tableSubscriptions.envs[tableSubscriptions.tableId];
	}
}
function deliverToSubscriptions(
	keySubscriptions: any,
	length: number,
	recordId: Id,
	auditRecord: any,
	timestamp: number,
	txnKey: number,
	ancestorLevel: number,
	subscribersWithTxns: any[] | undefined
): any[] | undefined {
	keySubscriptions.traversals++;
	try {
		for (let i = 0; i < length; i++) {
			const subscription = keySubscriptions[i];
			if (!subscription.subscriptions) continue;
			if (
				ancestorLevel > 0 && // only ancestors if the subscription is for ancestors (and apply onlyChildren filtering as necessary)
				!(subscription.includeDescendants && !(subscription.onlyChildren && ancestorLevel > 1))
			)
				continue;
			if (!subscription.ungated && subscription.startTime >= timestamp) {
				continue;
			}
			try {
				let beginTxn;
				if (subscription.supportsTransactions && subscription.txnInProgress !== txnKey) {
					// if the subscriber supports transactions, we mark this as the beginning of a new transaction
					// tracking the subscription so that we can delimit the transaction on next transaction
					// (with a beginTxn flag, which may be on an endTxn event)
					beginTxn = true;
					if (!subscription.txnInProgress) {
						// if first txn for subscriber of this cycle, add to the transactional subscribers that we are tracking
						if (!subscribersWithTxns) subscribersWithTxns = [subscription];
						else subscribersWithTxns.push(subscription);
					}
					subscription.txnInProgress = txnKey;
				}
				subscription.listener(recordId, auditRecord, timestamp, beginTxn);
			} catch (error) {
				warn(error);
			}
		}
	} finally {
		endTraversal(keySubscriptions);
	}
	return subscribersWithTxns;
}

function joinKeySubscriptions(tableSubscriptions: any, key: unknown, subscription: Subscription) {
	let subscriptions: any = tableSubscriptions.get(key);
	if (subscriptions) subscriptions.push(subscription);
	else {
		tableSubscriptions.set(key, (subscriptions = [subscription]));
		subscriptions.tables = tableSubscriptions;
		subscriptions.key = key;
		subscriptions.traversals = 0;
		subscriptions.hasEnded = false;
	}
	subscription.subscriptions = subscriptions;
	return subscriptions;
}

/**
 * Moves a subscription that `addSubscription` returned to delivery by an MQTT-style pattern over the levels of its
 * record ids (`site/+/temp`, `site/+/temp/#`), so the key walk hands it only the records the pattern matches.
 * The caller vouches that a table's own `subscribe()` (`isTableSubscribe`) made the subscription for the instance the
 * dispatch resolved (`RESOLVED_SUBSCRIBER`): that hands on every event as the record it was stored as, which a pattern
 * over the stored ids matches, while an override may not (a narrowed target, a filter, rewritten events).
 */
export function routeByIdPattern(subscription: unknown, pattern: string): boolean {
	// an event filter would no longer see the records the pattern skips, and could fail the stream on one
	if (
		!(subscription instanceof Subscription) ||
		!subscription.includeDescendants ||
		subscription.onlyChildren ||
		subscription.state?.allowsEvent
	)
		return false;
	const from = subscription.subscriptions;
	// topic levels can not contain U+0000, which keeps the bound values IdPatternGroup joins with it distinct
	if (!from || from.traversals > 0 || pattern.includes('\0')) return false;
	const prefixKey = patternPrefixKey(pattern);
	if (prefixKey === undefined || (from.key ?? null) !== prefixKey) return false;
	// from the end, where a new subscription was appended; a proxy passes instanceof but is not what the bucket holds
	const index = from.lastIndexOf(subscription);
	if (index === -1) return false;
	const tableSubscriptions = from.tables;
	const groups: Map<string | null, IdPatternGroup> = (tableSubscriptions.idPatterns ??= new Map());
	let group = groups.get(prefixKey);
	if (!group) groups.set(prefixKey, (group = new IdPatternGroup()));
	const key = group.keyFor(pattern);
	const added = !tableSubscriptions.has(key);
	const to = joinKeySubscriptions(tableSubscriptions, key, subscription);
	if (added) group.add(pattern, to);
	// joined first, so leaving the last bucket of the table does not drop the table's subscriptions
	from.splice(index, 1);
	if (from.length === 0) detachKeySubscriptions(from);
	return true;
}

function patternPrefixKey(pattern: string): string | null | undefined {
	const levels = pattern.split('/');
	const firstWildcard = levels.indexOf('+');
	if (firstWildcard === -1) return;
	return firstWildcard === 0 ? null : levels.slice(0, firstWildcard).join('/') + '/';
}

function idLevels(id: Id): unknown[] | undefined {
	if (Array.isArray(id)) return id;
	if (typeof id === 'string' && id.indexOf('/') > -1) return id.split('/');
}

interface PatternShape {
	bound: number[];
	depth: number;
	prefix: boolean;
	buckets: Map<string, any>;
}

function patternShape(pattern: string) {
	const levels = pattern.split('/');
	const prefix = levels[levels.length - 1] === '#';
	if (prefix) levels.length--;
	const bound: number[] = [];
	for (let i = 0; i < levels.length; i++) if (levels[i] !== '+') bound.push(i);
	return {
		name: bound.join(',') + '|' + levels.length + (prefix ? '#' : ''),
		bound,
		depth: levels.length,
		prefix,
		values: bound.map((index) => levels[index]).join('\0'),
	};
}

/**
 * The pattern subscriptions under one fixed prefix, which the key walk visits at that prefix's key. Patterns that
 * leave the same levels unbound share a shape, which keys them by their bound levels' values, so a record finds the
 * subscriptions it matches with one Map lookup per shape; filtering every subscriber under the prefix would cost
 * every one of them per record.
 */
class IdPatternGroup {
	readonly #keys = new Map<string, symbol>();
	readonly #shapes = new Map<string, PatternShape>();

	/** A Symbol, so no record id's key walk reaches the pattern's subscribers. */
	keyFor(pattern: string): symbol {
		let key = this.#keys.get(pattern);
		if (!key) this.#keys.set(pattern, (key = Symbol(pattern)));
		return key;
	}

	add(pattern: string, keySubscriptions: any) {
		const { name, bound, depth, prefix, values } = patternShape(pattern);
		let shape = this.#shapes.get(name);
		if (!shape) this.#shapes.set(name, (shape = { bound, depth, prefix, buckets: new Map() }));
		shape.buckets.set(values, keySubscriptions);
	}

	remove(pattern: string, keySubscriptions: any): boolean {
		if (this.#keys.get(pattern) === keySubscriptions.key) this.#keys.delete(pattern);
		const { name, values } = patternShape(pattern);
		const shape = this.#shapes.get(name);
		if (shape?.buckets.get(values) === keySubscriptions) {
			shape.buckets.delete(values);
			if (shape.buckets.size === 0) this.#shapes.delete(name);
		}
		return this.#keys.size === 0;
	}

	/** The buckets the record's levels match, each with its length, held from traversal; deliverMatches releases them. */
	collect(levels: unknown[]): any[] | undefined {
		let matched: any[] | undefined;
		for (const shape of this.#shapes.values()) {
			if (shape.prefix ? levels.length < shape.depth : levels.length !== shape.depth) continue;
			let values = '';
			let comparable = true;
			for (let i = 0; i < shape.bound.length; i++) {
				const level = levels[shape.bound[i]];
				if (typeof level !== 'string') {
					comparable = false;
					break;
				}
				values = i === 0 ? level : values + '\0' + level;
			}
			if (!comparable) continue;
			const keySubscriptions = shape.buckets.get(values);
			if (!keySubscriptions) continue;
			keySubscriptions.traversals++;
			(matched ??= []).push(keySubscriptions, keySubscriptions.length);
		}
		return matched;
	}
}

function deliverMatches(
	matched: any[],
	recordId: Id,
	auditRecord: any,
	timestamp: number,
	txnKey: number,
	subscribersWithTxns: any[] | undefined
): any[] | undefined {
	try {
		for (let i = 0; i < matched.length; i += 2) {
			subscribersWithTxns = deliverToSubscriptions(
				matched[i],
				matched[i + 1],
				recordId,
				auditRecord,
				timestamp,
				txnKey,
				0,
				subscribersWithTxns
			);
		}
	} finally {
		for (let i = 0; i < matched.length; i += 2) endTraversal(matched[i]);
	}
	return subscribersWithTxns;
}

function detachIdPattern(tableSubscriptions: any, keySubscriptions: any) {
	const pattern = keySubscriptions.key.description;
	const prefixKey = patternPrefixKey(pattern) ?? null;
	const groups: Map<string | null, IdPatternGroup> | undefined = tableSubscriptions.idPatterns;
	if (groups?.get(prefixKey)?.remove(pattern, keySubscriptions)) {
		groups.delete(prefixKey);
		if (groups.size === 0) tableSubscriptions.idPatterns = undefined;
	}
}
const ACTIONS_OF_INTEREST = ['put', 'patch', 'delete', 'message', 'invalidate'];
// Maximum audit records processed per synchronous turn before yielding back to the event loop.
// Sized to keep per-batch wall time within a few ms on commodity hardware while keeping the
// scheduling overhead amortized; tune if profiling shows different shapes.
const NOTIFY_BATCH_SIZE = 256;
function notifyFromTransactionData(subscriptions, auditLogIterable?, allowYield = false, registrationDrain = false) {
	if (!subscriptions) return; // if no subscriptions to this env path, don't need to read anything
	// If no real subscribers are attached, skip the iteration. The reusable iterator preserves its
	// position and will pick up from where we left it once a subscriber is added.
	if (!subscriptions.activeCount) {
		const continuation = subscriptions.passYielded;
		subscriptions.pendingTxnSubscribers = null; // discard any carry-over from a yielded run
		subscriptions.passYielded = false;
		if (allowYield) subscriptions.notifyScheduled = false;
		// a continuation's entry already woke for the commit that scheduled it
		if (!subscriptions.sameThread && (!continuation || subscriptions.wakeOwed)) {
			subscriptions.wakeOwed = false;
			wakeCommitWaiters(subscriptions.auditStore);
		}
		return;
	}
	const auditStore = subscriptions.auditStore;
	subscriptions.wakeOwed = false;
	if (auditStore.nextTransaction) wakeCommitWaiters(auditStore);
	else resetReadSnapshot(auditStore);
	// A commit notification can arrive while or after its store closes (LMDB flushes pending writes during close and
	// delivers the notification from native code). This store's subscriptions end when the database reopens; reading
	// it now throws out of setImmediate, and on LMDB arms a read-txn reset timer that throws again.
	if (storeClosing(auditStore)) {
		subscriptions.pendingTxnSubscribers = null;
		subscriptions.passYielded = false;
		if (allowYield) subscriptions.notifyScheduled = false;
		return;
	}
	// subscribersWithTxns is carried across batches so the end_txn signal fires only once the
	// iterator truly drains, not at each yield point.
	let subscribersWithTxns = subscriptions.pendingTxnSubscribers;
	let iterator;
	let processed = 0;
	let yielded = false;
	let iteratorFailed = false;
	let trackProgress = subscriptions.progressConsumers > 0 && !subscriptions.progressStopped;
	let progressKey = trackProgress ? subscriptions.pendingProgressKey : undefined;
	// the floors a fresh pass starts with are certified once it drains; a continuation keeps its pass's capture
	const freshPass = !subscriptions.passYielded;
	if (freshPass) subscriptions.passCapture = subscriptions.capturedFloors;
	// a listener can subscribe to another database, whose pass then runs inside this one's fan-out
	const outerLog = dispatchedLog;
	const outerBefore = dispatchedBefore;
	const outerRange = dispatchedRange;
	dispatchedLog = dispatchedBefore = dispatchedRange = undefined;
	subscriptions.dispatching = true;
	subscriptions.passYielded = false;
	// a listener registers inside the transaction of the entry it is given
	subscriptions.transactionOpen = true;
	try {
		try {
			if (!auditLogIterable)
				auditLogIterable = auditStore.getRange({
					start: subscriptions.lastTxnTime,
					exclusiveStart: true,
				});
			iterator = auditLogIterable[Symbol.iterator]?.() ?? auditLogIterable;
			subscriptions.passRange = auditLogIterable;
		} catch (error) {
			if (registrationDrain) throw error;
			warn('Audit log iterator failed during broadcast; stopping this pass', error);
			noteUnrouted(subscriptions);
			subscriptions.transactionOpen = false;
			checkPositionedFeeds(subscriptions);
			if (trackProgress) stopProgress(subscriptions);
			return; // before end_txn: open transactions finish in a later pass
		}
		if (freshPass) {
			if (trackProgress) captureCeiling(subscriptions, auditStore);
			else subscriptions.passCeiling = undefined;
		}
		while (true) {
			let result;
			try {
				result = iterator.next();
			} catch (error) {
				// We run from setImmediate, so an iterator throw here becomes an
				// uncaughtException that kills the worker (RocksTransactionLogStore's
				// own safeNext should already prevent this for the corrupt-entry case,
				// but defense in depth — a stale crash here permanently silences this
				// subscription set on every commit). Stop draining this pass; the next
				// commit reschedules another notify cycle.
				warn('Audit log iterator failed during broadcast; stopping this pass', error);
				iteratorFailed = true;
				noteUnrouted(subscriptions);
				if (trackProgress) stopProgress(subscriptions);
				break;
			}
			if (result.done) break;
			const auditRecord = result.value;
			const timestamp: number = auditRecord.txnLogKey;
			subscriptions.lastTxnTime = timestamp;
			// read per entry: a listener can register the first subscription that keeps cursors during the pass
			if (subscriptions.trackedRange === auditLogIterable) {
				dispatchedLog = auditLogIterable.lastLogName();
				dispatchedBefore = auditLogIterable.lastPositionBefore();
				dispatchedRange = auditLogIterable;
			}
			if (trackProgress && timestamp !== progressKey) {
				// a transaction's records share its key and are appended together, so a new key completes the last one
				if (progressKey !== undefined) trackProgress = advanceProgress(subscriptions, progressKey, auditLogIterable);
				progressKey = timestamp;
			}
			if (auditRecord.type === undefined) {
				noteUnrouted(subscriptions);
				if (trackProgress) {
					// the decoder's sentinel for an entry it could not read names no table to rule out
					stopProgress(subscriptions);
					trackProgress = false;
				}
			}
			// the transaction extent: RocksDB entries committed together share the log key (record
			// versions may differ); LMDB's transaction-log key is per-entry, so version delimits there
			const txnKey = auditStore.reusableIterable ? timestamp : auditRecord.version;
			if (ACTIONS_OF_INTEREST.includes(auditRecord.type)) {
				const tableSubscriptions = subscriptions[auditRecord.tableId];
				if (tableSubscriptions) {
					const recordId = auditRecord.recordId;
					// a damaged key can decode to null, which routes a record's change to the root alone
					if (recordId === undefined || (recordId === null && auditRecord.type !== 'message')) {
						noteUnrouted(subscriptions);
						if (trackProgress) {
							// a record id that failed to decode cannot be routed, so its subscribers miss it
							stopProgress(subscriptions);
							trackProgress = false;
						}
					}
					// TODO: How to handle invalidation
					let matchingKey = keyArrayToString(recordId);
					let ancestorLevel = 0;
					const idPatterns: Map<string | null, IdPatternGroup> | undefined = tableSubscriptions.idPatterns;
					let levels: unknown[] | null | undefined;
					do {
						// we iterate through the key hierarchy, notifying all subscribers for each key,
						// so for an id like resource/foo/bar, we notify subscribers for resource/foo/bar, resource/foo/, resource/, and the root (null)
						// this allows for efficient subscriptions to children ids/topics
						// this key's pattern matches are taken before its listeners run, so a pattern one of them registers
						// starts with the next record, as a subscription one of them adds to this key's bucket does
						let matched: any[] | undefined;
						if (idPatterns !== undefined) {
							const patternGroup = idPatterns.get(matchingKey);
							if (patternGroup !== undefined && (levels ??= idLevels(recordId) ?? null) !== null) {
								matched = patternGroup.collect(levels);
							}
						}
						const keySubscriptions = tableSubscriptions.get(matchingKey);
						if (keySubscriptions) {
							subscribersWithTxns = deliverToSubscriptions(
								keySubscriptions,
								keySubscriptions.length,
								recordId,
								auditRecord,
								timestamp,
								txnKey,
								ancestorLevel,
								subscribersWithTxns
							);
						}
						if (matched !== undefined) {
							subscribersWithTxns = deliverMatches(
								matched,
								recordId,
								auditRecord,
								timestamp,
								txnKey,
								subscribersWithTxns
							);
						}
						if (matchingKey == null) break;
						const lastSlash = matchingKey.lastIndexOf?.('/', matchingKey.length - 2);
						if (lastSlash !== matchingKey.length - 1) {
							ancestorLevel++; // don't increase the ancestor level for this going from resource/ to resource
						}
						// lastIndexOf clamps a negative fromIndex to 0, so '/' would otherwise yield itself forever
						const parentKey = lastSlash > -1 ? matchingKey.slice(0, lastSlash + 1) : null;
						matchingKey = parentKey === matchingKey ? null : parentKey;
					} while (true);
				}
			} else if (auditRecord.type === 'reload') {
				// Whole-table reload marker (harper-pro#489): a copyApply base copy back-filled this table's
				// rows as snapshots with no per-row audit entries, so deliver one signal to EVERY subscriber on
				// the table (regardless of key — there is no recordId to walk the key hierarchy) so each re-reads
				// the bulk-reloaded table. hdb_nodes peer discovery and hdb_certificate CA install rely on this.
				const tableSubscriptions = subscriptions[auditRecord.tableId];
				if (tableSubscriptions) {
					// keys added during the walk are appended, so this cap keeps listeners from extending it
					let remainingKeys = tableSubscriptions.size;
					for (const keySubscriptions of tableSubscriptions.values()) {
						if (remainingKeys-- === 0) break;
						keySubscriptions.traversals++;
						try {
							for (let i = 0, length = keySubscriptions.length; i < length; i++) {
								const subscription = keySubscriptions[i];
								if (!subscription.subscriptions || (!subscription.ungated && subscription.startTime >= timestamp))
									continue;
								try {
									subscription.listener(null, auditRecord, timestamp, false);
								} catch (error) {
									warn(error);
								}
							}
						} finally {
							endTraversal(keySubscriptions);
						}
					}
				}
			}
			// a log's transaction is whole at its own last entry, whichever table that entry is for
			if (auditRecord.endTxn && subscriptions.holding?.size > 0) endTransaction(subscriptions, timestamp);
			if (auditRecord.endTxn && subscriptions.joined?.size > 0) endJoinedTransactions(subscriptions, timestamp);
			if ((allowYield || registrationDrain) && ++processed >= NOTIFY_BATCH_SIZE) {
				// Yield the event loop. Save in-progress txn state so the next batch can resume.
				// Reusable iterables (rocksdb) can be passed back in directly; LMDB-style iterables
				// are recreated from the advanced lastTxnTime. The same-thread aftercommit path does not
				// set allowYield because it holds an inter-thread lock that must not span event-loop turns.
				subscriptions.pendingTxnSubscribers = subscribersWithTxns;
				subscriptions.pendingProgressKey = progressKey;
				yielded = true;
				subscriptions.passYielded = true;
				subscriptions.transactionOpen = !auditRecord.endTxn;
				if (registrationDrain) {
					if (subscriptions.notifyScheduled) return;
					subscriptions.notifyScheduled = true;
				}
				setImmediate(() =>
					notifyFromTransactionData(
						subscriptions,
						auditStore.reusableIterable ? auditStore.subscriptionLogRange : null,
						true
					)
				);
				return;
			}
		}
		subscriptions.pendingTxnSubscribers = null;
		subscriptions.transactionOpen = false;
		if (trackProgress && progressKey !== undefined && !iteratorFailed) {
			trackProgress = advanceProgress(subscriptions, progressKey, auditLogIterable);
		}
		if (trackProgress && !iteratorFailed && rangeFailures(auditLogIterable) === 0)
			certifyProgress(subscriptions, progressKey !== undefined);
		subscriptions.passCeiling = undefined;
		subscriptions.pendingProgressKey = undefined;
		if (subscriptions.passCapture !== undefined) {
			// a pass that read every entry appended before its capture certifies the capture's floors
			subscriptions.certifiedFloors =
				trackProgress && !iteratorFailed && !subscriptions.progressStopped && rangeFailures(auditLogIterable) === 0
					? (subscriptions.passCapture ?? undefined)
					: undefined;
			subscriptions.passCapture = undefined;
		}
		checkPositionedFeeds(subscriptions);
		if (subscribersWithTxns) {
			// any subscribers with open transactions need to have an event to indicate that their transaction has been ended
			for (const subscription of subscribersWithTxns) {
				subscription.txnInProgress = null; // clean up
				if (!subscription.subscriptions) continue;
				try {
					subscription.listener(null, { type: 'end_txn' }, subscriptions.lastTxnTime, true);
				} catch (error) {
					warn(error);
				}
			}
		}
	} finally {
		subscriptions.dispatching = false;
		subscriptions.logPositions = undefined;
		// a same-thread pass's range is the commit's own records
		if (!yielded) subscriptions.passRange = undefined;
		dispatchedLog = outerLog;
		dispatchedBefore = outerBefore;
		dispatchedRange = outerRange;
		// If we yielded, the continuation owns notifyScheduled; otherwise (drain or any throw) we
		// must clear it here so a stuck flag doesn't permanently silence future commits.
		if (allowYield && !yielded) subscriptions.notifyScheduled = false;
		if (!yielded && subscriptions.recheckPending && !subscriptions.notifyScheduled) {
			subscriptions.recheckPending = false;
			subscriptions.notifyScheduled = true;
			setImmediate(() =>
				notifyFromTransactionData(subscriptions, subscriptions.sameThread ? [] : auditStore.subscriptionLogRange, true)
			);
		}
	}
}
/**
 * Interface with database to listen for commits and traverse the audit log only on the same thread.
 * @param primaryStore
 * @param auditStore
 */
export function listenToCommits(primaryStore, auditStore) {
	const store = auditStore || primaryStore;
	const path = primaryStore.path;
	const lmdbEnv = store.env;
	if (!lmdbEnv.hasAfterCommitListener) {
		lmdbEnv.hasAfterCommitListener = true;
		store.on('aftercommit', (logEntries) => {
			const subscriptions = allSameThreadSubscriptions[path]; // there is a different set of subscribers for same-thread subscriptions
			if (!subscriptions) return;
			// With RocksTransactionLog, we actually have direct access to the list of log entries:
			if (Array.isArray(logEntries)) {
				return notifyFromTransactionData(subscriptions, logEntries);
			}
			// we want each thread to do this mutually exclusively so that we don't have multiple threads trying to process the same data (the intended purpose of crossThreads=false)
			const acquiredLock = () => {
				// we have the lock, so we can now read the last sequence/local write time and continue to read the audit log from there
				if (!store.threadLocalWrites)
					// initiate the shared buffer if needed
					store.threadLocalWrites = new Float64Array(
						store.getUserSharedBuffer('last-thread-local-write', new ArrayBuffer(8))
					);
				subscriptions.txnTime = store.threadLocalWrites[0] || Date.now(); // start from last one
				try {
					notifyFromTransactionData(subscriptions);
				} finally {
					store.threadLocalWrites[0] = subscriptions.lastTxnTime; // update shared buffer
					store.unlock('thread-local-writes'); // and release the lock
				}
			};
			// try to get lock or wait for it
			if (!store.tryLock('thread-local-writes', acquiredLock)) return;
			acquiredLock();
		});
	}
}
function nextTransaction(auditStore) {
	auditStore.nextTransaction?.resolve();
	let nextResolve;
	auditStore.nextTransaction = new Promise((resolve) => {
		nextResolve = resolve;
	});
	auditStore.nextTransaction.resolve = nextResolve;
}

/** A standalone legacy LMDB audit root has no `rootStore`. */
function storeStatus(auditStore): string | undefined {
	return auditStore && (auditStore.rootStore ?? auditStore).status;
}

function storeClosing(auditStore): boolean {
	const status = storeStatus(auditStore);
	return status === 'closing' || status === 'closed';
}

function resetReadSnapshot(auditStore) {
	if (!auditStore.resetReadTxn || storeClosing(auditStore)) return;
	// callers are native callbacks and scheduled passes, which must still wake and scan
	try {
		auditStore.resetReadTxn();
	} catch (error) {
		warn('Could not reset the read snapshot', error);
	}
}

function wakeCommitWaiters(auditStore) {
	if (!auditStore?.nextTransaction) return;
	resetReadSnapshot(auditStore);
	nextTransaction(auditStore);
}

export function whenNextTransaction(auditStore) {
	if (!auditStore.hasSubscriptionCommitListener)
		addSubscription(
			{
				primaryStore: auditStore,
				auditStore,
			},
			null,
			null,
			0,
			{ scope: 'full-database' }
		);
	if (!auditStore.hasSubscriptionCommitListener) throw closingError(auditStore, auditStore.path);
	if (!auditStore.nextTransaction) {
		// a commit announced before this first wait woke nothing, so nothing reset the snapshot for it
		resetReadSnapshot(auditStore);
		nextTransaction(auditStore);
	}
	return auditStore.nextTransaction;
}
