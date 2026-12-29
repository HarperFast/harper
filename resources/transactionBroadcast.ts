import { basename } from 'node:path';
import { warn } from '../utility/logging/harper_logger.ts';
import {
	DatabaseClosingError,
	DatabaseGenerationChangedError,
	ResumeHistoryUnavailableError,
	ServerError,
} from '../utility/errors/hdbError.ts';
import { IterableEventQueue, CLOSES_WHEN_ENDED } from './IterableEventQueue.ts';
import { ORIGIN_FLOOR_TICK_MS, localStartBound, threadStartBound, timestampAbove } from './originClosedFloor.ts';
import {
	captureCertifiedFloors,
	positionBefore,
	readOriginStateEpoch,
	sameCertifiedFloors,
	type CertifiedFloors,
} from './subscriptionCheckpoint.ts';
import { keyArrayToString } from './Resources.ts';
import type { Id } from './ResourceInterface.ts';
import type { OpenTransaction, TransactionLogIterable } from './RocksTransactionLogStore.ts';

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
		// A pass still running keeps its range: the position and open transaction it carries are that range's.
		const passRunning = databaseSubscriptions.passYielded || databaseSubscriptions.dispatching;
		if (!databaseSubscriptions.activeCount && !(passRunning && auditStore.reusableIterable)) {
			// with rocksdb-js iterator we can and should not specify a start time so we just start at the end of the txn log
			// and still match older version numbers that may commit in the future. But we have to start
			// immediately so we are at the right position.
			if (auditStore.reusableIterable) {
				// read on each entry: the range tracks each entry's log only while a wholeTransactions subscription needs it
				auditStore.subscriptionLogRangeOptions = { peekAhead: true, includeLogName: false };
				auditStore.subscriptionLogRange = auditStore.getRange(auditStore.subscriptionLogRangeOptions);
				databaseSubscriptions.wholeTransactionsFailed = false;
				// a pass paused inside a transaction of the old range continues on this one, which does not read the rest of it
				databaseSubscriptions.pendingProgressKey = undefined;
				databaseSubscriptions.progressStartsAfter = undefined;
				databaseSubscriptions.pendingProgressEndTxn = undefined;
				databaseSubscriptions.pendingProgressLogName = undefined;
				clearTransactionRecipients(databaseSubscriptions);
			}
			// LMDB passes read from lastTxnTime, which no pass advanced while nothing was subscribed
			else if (committedThrough !== undefined) databaseSubscriptions.lastTxnTime = committedThrough;
			else if (!storeClosing(auditStore)) databaseSubscriptions.lastTxnTime = newestCommittedKey(auditStore);
		} else {
			// the range is replaced only when the registry goes idle, so a refusal that says to resubscribe would loop
			const unavailable = () =>
				options?.wholeTransactions === true &&
				(databaseSubscriptions.wholeTransactionsFailed || rangeFailures(auditStore.subscriptionLogRange) > 0);
			if (unavailable()) throw wholeTransactionsUnavailable();
			if (!databaseSubscriptions.passYielded && !databaseSubscriptions.dispatching) {
				try {
					notifyFromTransactionData(
						databaseSubscriptions,
						auditStore.reusableIterable ? auditStore.subscriptionLogRange : null,
						false,
						true
					);
				} catch (error) {
					if (unavailable()) throw wholeTransactionsUnavailable();
					throw error;
				}
				// a pass that met a failure ends quietly
				if (unavailable()) throw wholeTransactionsUnavailable();
			}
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
	if (options?.wholeTransactions === true) {
		subscription.wholeTransactions = true;
		databaseSubscriptions.txnRecipients ??= [];
		const byTable: Map<number, Set<Subscription>> = (databaseSubscriptions.wholeTransactionSubscriptions ??= new Map());
		let opted = byTable.get(tableId);
		if (opted === undefined) byTable.set(tableId, (opted = new Set()));
		opted.add(subscription);
		const rangeOptions = table.auditStore?.subscriptionLogRangeOptions;
		if (rangeOptions !== undefined) rangeOptions.includeLogName = 'range';
	}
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
	} else if (committedThrough !== undefined) subscription.localResumeStart = committedThrough;
	return subscription;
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
	// framing, also for one that opts in later in the yield, needs the key a paused pass is inside; progress, starting
	// now, did not see all of it
	databaseSubscriptions.progressStartsAfter = databaseSubscriptions.pendingProgressKey;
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
						const error = changed ? new DatabaseGenerationChangedError() : closingError(auditStore, path);
						if (subscription.wholeTransactions) failWholeTransactions(subscription, error);
						else subscription.close(error);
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
 * Whether the live broadcast routes a record of `recordId` to `subscription`: the key walk `notifyFromTransactionData`
 * takes from the record up its ancestors, and the depth rule `deliverToSubscriptions` applies at the subscription's key.
 */
export function routesTo(subscription: any, recordId: Id): boolean {
	const keySubscriptions = subscription.subscriptions;
	if (!keySubscriptions) return false;
	const subscriptionKey = keySubscriptions.key;
	// an id that failed to decode is refused on its own path
	if (recordId === undefined) return false;
	// the walk from any record ends at the root
	if (subscriptionKey === null && subscription.includeDescendants && !subscription.onlyChildren) return true;
	// past this depth no ancestor can match, so the walk stops there
	const deepest = subscription.includeDescendants ? (subscription.onlyChildren ? 1 : Infinity) : 0;
	let matchingKey = keyArrayToString(recordId);
	// every key the walk visits is a prefix of the first
	if (
		typeof subscriptionKey === 'string' &&
		typeof matchingKey === 'string' &&
		!matchingKey.startsWith(subscriptionKey)
	)
		return false;
	let ancestorLevel = 0;
	while (true) {
		if (matchingKey === subscriptionKey) return true;
		if (matchingKey == null) return false;
		const lastSlash = matchingKey.lastIndexOf?.('/', matchingKey.length - 2);
		if (lastSlash !== matchingKey.length - 1 && ++ancestorLevel > deepest) return false;
		const parentKey = lastSlash > -1 ? matchingKey.slice(0, lastSlash + 1) : null;
		matchingKey = parentKey === matchingKey ? null : parentKey;
	}
}

const UNREADABLE_LOG = 'Part of the transaction log could not be read; resubscribe to resynchronize';

function wholeTransactionsUnavailable(): ServerError {
	return new ServerError(
		'The transaction log could not be read in full, so whole-transaction delivery is unavailable until every subscription to this database ends or Harper restarts',
		503
	);
}
type OwedReplay = {
	key: number;
	logName: string;
	deliverReplayed: (leftToLive: number) => void;
	atStart: boolean;
};
const INCOMPLETE_TRANSACTION = 'A transaction in the transaction log is incomplete; resubscribe to resynchronize';

/**
 * Hands a `wholeTransactions` replay off to live delivery, in the turn its read reported done. `open` is what the
 * replay returned in part: the transaction the bound split, whose rest the broadcast reads next in that log. With
 * none, the caller sends `replayed` itself and this returns false. With one, the broadcast owes `replayed`: it
 * calls `deliverReplayed` after the split transaction's `end_txn`, when it leaves the key, with what its `unsentTail`
 * reads then, or `Infinity` if `atStart`, since a position at the replay's start is not lowered. Then this returns true.
 * Throws the refusal for a transaction the bound did not split but tore, or one it cannot tell from another log's.
 */
export function fenceWholeTransactions(
	subscription: any,
	open: OpenTransaction[],
	deliverReplayed: (leftToLive: number) => void,
	atStart = false
): boolean {
	const subscriptions = subscription.subscriptions?.tables?.envs;
	const range = subscriptions?.auditStore?.subscriptionLogRange;
	if (!range || subscriptions.wholeTransactionsFailed || rangeFailures(range) > 0)
		throw new ResumeHistoryUnavailableError(UNREADABLE_LOG);
	// a live delivery the replay dropped may have enrolled it for an end_txn that would follow replayed
	subscription.txnInProgress = null;
	const pending = subscriptions.pendingTxnSubscribers;
	const enrolled = pending ? pending.indexOf(subscription) : -1;
	if (enrolled > -1) pending.splice(enrolled, 1);
	if (open.length === 0) return false;
	const split = open[0];
	if (open.length > 1) {
		// the broadcast returns one log's transaction contiguously, so the lower of two open keys was left torn
		if (open.some(({ key }) => key !== split.key)) throw new ResumeHistoryUnavailableError(INCOMPLETE_TRANSACTION);
		throw new ServerError('Two transaction logs hold a transaction at the same position; resubscribe to retry', 503);
	}
	if (range.nextKeyOf(split.logName) !== split.key) throw new ResumeHistoryUnavailableError(INCOMPLETE_TRANSACTION);
	// the rest of the transaction then arrives without beginTxn and is not enrolled for the drain's end_txn
	subscription.txnInProgress = split.key;
	let owed = subscriptions.owedReplays;
	if (owed === undefined) {
		owed = subscriptions.owedReplays = new Map();
		subscriptions.owedKey = split.key;
		subscriptions.owedLogName = split.logName;
	} else if (subscriptions.owedKey !== split.key || subscriptions.owedLogName !== split.logName) {
		// owed the rest of two transactions: each entry is checked against each debt
		subscriptions.owedKey = NaN;
	}
	owed.set(subscription, { key: split.key, logName: split.logName, deliverReplayed, atStart });
	if (!subscriptions.notifyScheduled && !subscriptions.passYielded && !subscriptions.dispatching) {
		subscriptions.notifyScheduled = true;
		// the range in place when it runs: an idle registry replaces it
		setImmediate(() => notifyFromTransactionData(subscriptions, subscriptions.auditStore?.subscriptionLogRange, true));
	}
	return true;
}

// the most entries a handoff reads that the broadcast has not, and logs it looks at: past it, `through` stays at the
// replay's start
const UNREAD_TAIL_LIMIT = 10_000;
/**
 * A reader of the lowest key the broadcast has still to send: `nextKey`, of an entry it has read, that of any it has not
 * read, as `unreturnedTail` reads it, or the lowest this node's transactions can still commit at.
 */
export function unsentTail(
	auditStore: any,
	range: TransactionLogIterable | undefined,
	nextKey = Infinity
): () => number {
	const lowestUnread = range?.unreturnedTail?.(UNREAD_TAIL_LIMIT);
	return () => {
		// before the logs are read: a transaction that has committed by now is in its log
		const bound = localStartBound(auditStore.rootStore);
		if (bound === undefined) return -Infinity;
		const uncommitted = 'above' in bound ? timestampAbove(bound.above) : bound.atOrAbove;
		return Math.min(nextKey, uncommitted, lowestUnread?.() ?? Infinity);
	};
}

/** What a `wholeTransactions` subscription whose listener failed ends with; the caller logs the original, which a peer is not sent. */
export function deliveryFailure(): ServerError {
	return new ServerError('The subscription could not deliver an event; resubscribe to resynchronize');
}

/**
 * Ends a `wholeTransactions` subscription with `error`, detached first, so the broadcast hands it nothing more,
 * not even the end_txn or replayed it owes, and nothing a listener does on the error can reach it.
 */
// a set rather than a field, so the subscriptions the delivery loop still reads keep one shape
const failing = new WeakSet<object>();
// truthy, so a subscription whose transaction ended stays enrolled once for the drain's cleanup, and never a log key
const ENDED_TRANSACTION = -1;
export function failWholeTransactions(subscription: any, error: Error): void {
	// a terminal callback can fail it again before close() marks it closed
	if (subscription.closed || failing.has(subscription)) return;
	failing.add(subscription);
	subscription.detach();
	try {
		subscription.close(error);
	} catch (listenerError) {
		warn('A subscription listener failed on the error that ended it', listenerError);
	} finally {
		if (!subscription.closed) subscription.close();
	}
}

function failAllWholeTransactions(subscriptions: any, refusal: () => Error, tableSubscriptions?: any): void {
	const byTable: Map<number, Set<Subscription>> | undefined = subscriptions.wholeTransactionSubscriptions;
	if (byTable === undefined) return;
	for (const [tableId, opted] of [...byTable]) {
		if (tableSubscriptions !== undefined && tableSubscriptions.tableId !== tableId) continue;
		for (const subscription of [...opted]) failWholeTransactions(subscription, refusal());
	}
}

const unreadableLog = () => new ResumeHistoryUnavailableError(UNREADABLE_LOG);
const interruptedHandoff = () =>
	new ServerError('Another transaction arrived inside the one the replay ended in; resubscribe to retry', 503);

/**
 * An owed `replayed` follows the rest of the split transaction, which the range returns next: an entry of
 * another transaction it would be sent before that rest would come between the two parts, so it ends.
 */
function failInterruptedHandoffs(
	subscriptions: any,
	owed: Map<Subscription, { key: number; logName: string }>,
	key: number,
	logName: string | undefined,
	tableId: number | undefined,
	recordId: Id
): void {
	// the debts left, summarized again: one transaction for all of them restores the check by key and log
	let owedKey: number | undefined;
	let owedLogName: string | undefined;
	for (const [subscription, owing] of owed) {
		if (
			!(owing.key === key && (logName === undefined || owing.logName === logName)) &&
			subscription.subscriptions?.tables?.tableId === tableId &&
			(subscription.ungated || subscription.startTime < key) &&
			routesTo(subscription, recordId)
		) {
			owed.delete(subscription);
			failWholeTransactions(subscription, interruptedHandoff());
			continue;
		}
		if (owedKey === undefined) {
			owedKey = owing.key;
			owedLogName = owing.logName;
		} else if (owedKey !== owing.key || owedLogName !== owing.logName) owedKey = NaN;
	}
	subscriptions.owedKey = owedKey;
	subscriptions.owedLogName = owedLogName;
	if (owed.size === 0 && subscriptions.owedReplays === owed) subscriptions.owedReplays = undefined;
}
const incompleteTransaction = () => new ResumeHistoryUnavailableError(INCOMPLETE_TRANSACTION);

/**
 * The broadcast has read the last entry of the transaction at `key` (a later key followed it, or the log drained):
 * every `wholeTransactions` subscription ends if a log failed or the transaction ended without `endTxn`; otherwise
 * each one the transaction reached is sent its end_txn, and one owed `replayed` past this key is sent that next.
 * `nextKey` is the key of the entry read past it, if any, which is not sent yet.
 */
function leaveTransaction(
	subscriptions: any,
	key: number,
	endTxn: boolean,
	range: any,
	logName?: string,
	nextKey?: number
): void {
	try {
		if (rangeFailures(range) > 0) return failAllWholeTransactions(subscriptions, unreadableLog);
		if (!endTxn) return failAllWholeTransactions(subscriptions, incompleteTransaction);
		// first: each ends its split transaction here, and its cleared txnInProgress keeps the loop below from ending it again
		const owed: Map<Subscription, OwedReplay> | undefined = subscriptions.owedReplays;
		const owedKey: number | undefined = subscriptions.owedKey;
		// while every debt is for one transaction, the end of another visits none of them
		const owedHere =
			typeof owedKey !== 'number' ||
			Number.isNaN(owedKey) ||
			(owedKey === key && (logName === undefined || subscriptions.owedLogName === logName));
		if (owed !== undefined && owedHere) {
			// one reader for all of them: any number can be owed the same transaction
			let lowestUnsent: (() => number) | undefined;
			for (const [subscription, { key: owedKey, logName: owedLog, deliverReplayed, atStart }] of owed) {
				if (owedKey !== key || (logName !== undefined && owedLog !== logName)) continue;
				owed.delete(subscription);
				subscription.txnInProgress = null;
				if (!subscription.subscriptions) continue;
				try {
					subscription.listener(null, { type: 'end_txn' }, key, true);
					if (!subscription.subscriptions) continue;
					let leftToLive = Infinity;
					try {
						// after the listeners before it, which can run while another thread commits
						if (!atStart) leftToLive = (lowestUnsent ??= unsentTail(subscriptions.auditStore, range, nextKey))();
					} catch (error) {
						warn('A transaction log could not be read past a replayed transaction', error);
						return failAllWholeTransactions(subscriptions, unreadableLog);
					}
					deliverReplayed(leftToLive);
				} catch (error) {
					warn(error);
					failWholeTransactions(subscription, deliveryFailure());
				}
			}
			if (owed.size === 0 && subscriptions.owedReplays === owed) subscriptions.owedReplays = undefined;
		}
		const recipients: Subscription[] | undefined = subscriptions.txnRecipients;
		if (recipients === undefined) return;
		for (let i = 0; i < recipients.length; i++) {
			const subscription = recipients[i];
			if (subscription.txnInProgress !== key || !subscription.subscriptions) continue;
			if (owed !== undefined && owed.has(subscription)) continue;
			// a later commit at this key, from another log, begins a transaction of its own
			subscription.txnInProgress = ENDED_TRANSACTION;
			try {
				subscription.listener(null, { type: 'end_txn' }, key, true);
			} catch (error) {
				warn(error);
				failWholeTransactions(subscription, deliveryFailure());
			}
		}
	} finally {
		clearTransactionRecipients(subscriptions);
	}
}

function clearTransactionRecipients(subscriptions: any): void {
	const recipients: Subscription[] | undefined = subscriptions.txnRecipients;
	if (recipients !== undefined) recipients.length = 0;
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
	/**
	 * Ended, never left open, by a record it could not be handed whole: see `failWholeTransactions`. Defined on every
	 * subscription: set on only some, it gives the property reads of the delivery loop and the pass drain two shapes, a
	 * measured ~40% per record.
	 */
	wholeTransactions = false;
	/** Leaves a resume owed its `replayed` unverified, as the queue closes and before any close listener runs. */
	settleUnverified: (() => void) | undefined = undefined;
	declare txnInProgress?: number | null;
	constructor(listener) {
		super();
		this.listener = listener;
		// own from the start, so arming the limit when it goes live changes no subscription's shape
		this.maxQueued = Infinity;
		this.queueCeiling = Infinity;
		this.on('close', endSubscription);
	}
	close(finalMessage?: any) {
		const settleUnverified = this.settleUnverified;
		if (settleUnverified !== undefined) {
			this.settleUnverified = undefined;
			settleUnverified();
		}
		super.close(finalMessage);
	}
	end() {
		this.detach();
		this.close();
	}
	/** Takes it off the registry, so no pass hands it anything more, and leaves its queue open. */
	detach() {
		const subscriptions = this.subscriptions;
		if (subscriptions) {
			this.subscriptions = null;
			const envSubscriptions = subscriptions.tables?.envs;
			if (envSubscriptions?.activeCount > 0) envSubscriptions.activeCount--;
			if (this.wholeTransactions && envSubscriptions) {
				const byTable = envSubscriptions.wholeTransactionSubscriptions;
				const tableId = subscriptions.tables?.tableId;
				const opted = byTable?.get(tableId);
				if (opted?.delete(this) && opted.size === 0) {
					byTable.delete(tableId);
					if (byTable.size === 0) {
						envSubscriptions.wholeTransactionSubscriptions = undefined;
						// a pass that stops tracking now leaves no transaction to clear them
						clearTransactionRecipients(envSubscriptions);
						const rangeOptions = envSubscriptions.auditStore?.subscriptionLogRangeOptions;
						if (rangeOptions !== undefined) {
							rangeOptions.includeLogName = false;
							// no longer set, so a later opt-in in this pass does not read an old log
							const lastReturned = envSubscriptions.auditStore.subscriptionLogRange?.lastReturned;
							if (lastReturned !== undefined) lastReturned.logName = undefined;
						}
					}
				}
				const owed = envSubscriptions.owedReplays;
				if (owed?.delete(this) && owed.size === 0) envSubscriptions.owedReplays = undefined;
			}
			if (this.reportsProgress) {
				this.reportsProgress = false;
				if (envSubscriptions?.progressConsumers > 0) envSubscriptions.progressConsumers--;
				if (envSubscriptions && !envSubscriptions.progressConsumers) stopOriginTracking(envSubscriptions);
			}
			// splicing would shift the next subscriber past a loop walking this array, which compacts it when it finishes
			if (subscriptions.traversals > 0) subscriptions.hasEnded = true;
			else {
				const index = subscriptions.indexOf(this);
				if (index > -1) subscriptions.splice(index, 1);
				if (subscriptions.length === 0) detachKeySubscriptions(subscriptions);
			}
		}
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
					// so the transaction's end visits only the subscriptions it reached
					if (subscription.wholeTransactions) subscription.subscriptions.tables.envs.txnRecipients.push(subscription);
				}
				subscription.listener(recordId, auditRecord, timestamp, beginTxn);
			} catch (error) {
				warn(error);
				if (subscription.wholeTransactions) failWholeTransactions(subscription, deliveryFailure());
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
		subscription.state?.allowsEvent ||
		// its replay scopes records by the key walk, which a pattern bucket leaves
		subscription.wholeTransactions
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
/** The actions a subscription is sent live; a `wholeTransactions` replay sends the same. */
export const ACTIONS_OF_INTEREST = ['put', 'patch', 'delete', 'message', 'invalidate'];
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
	let optedIn = subscriptions.wholeTransactionSubscriptions !== undefined;
	let watching = trackProgress || optedIn;
	let progressKey = watching ? subscriptions.pendingProgressKey : undefined;
	let progressEndTxn: boolean = subscriptions.pendingProgressEndTxn;
	let progressLogName: string | undefined = subscriptions.pendingProgressLogName;
	// the floors a fresh pass starts with are certified once it drains; a continuation keeps its pass's capture
	const freshPass = !subscriptions.passYielded;
	if (freshPass) subscriptions.passCapture = subscriptions.capturedFloors;
	subscriptions.dispatching = true;
	subscriptions.passYielded = false;
	try {
		try {
			if (!auditLogIterable)
				auditLogIterable = auditStore.getRange({
					start: subscriptions.lastTxnTime,
					exclusiveStart: true,
				});
			iterator = auditLogIterable[Symbol.iterator]?.() ?? auditLogIterable;
		} catch (error) {
			// whatever the pass skips is unknown, so no wholeTransactions subscription is taken until the range is replaced
			subscriptions.wholeTransactionsFailed = true;
			failAllWholeTransactions(subscriptions, unreadableLog);
			if (registrationDrain) throw error;
			warn('Audit log iterator failed during broadcast; stopping this pass', error);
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
				if (trackProgress) stopProgress(subscriptions);
				subscriptions.wholeTransactionsFailed = true;
				failAllWholeTransactions(subscriptions, unreadableLog);
				break;
			}
			if (result.done) break;
			const auditRecord = result.value;
			const timestamp: number = auditRecord.txnLogKey;
			subscriptions.lastTxnTime = timestamp;
			if (watching) {
				if (optedIn) {
					// a listener may have ended the last one on the entry before
					if (subscriptions.wholeTransactionSubscriptions === undefined) {
						optedIn = false;
						watching = trackProgress;
					}
					// before this entry is routed or the key it follows is left: a log can fail while another still returns entries
					else if (
						(auditRecord.type === undefined && auditRecord.tableId === undefined) ||
						rangeFailures(auditLogIterable) > 0
					) {
						failAllWholeTransactions(subscriptions, unreadableLog);
						optedIn = subscriptions.wholeTransactionSubscriptions !== undefined;
						watching = trackProgress || optedIn;
					}
				}
				if (timestamp !== progressKey) {
					// a transaction's records share its key and are appended together, so a new key completes the last one
					if (progressKey !== undefined) {
						if (trackProgress && progressKey !== subscriptions.progressStartsAfter)
							trackProgress = advanceProgress(subscriptions, progressKey, auditLogIterable);
						if (optedIn) {
							leaveTransaction(
								subscriptions,
								progressKey,
								progressEndTxn,
								auditLogIterable,
								progressLogName,
								timestamp
							);
							optedIn = subscriptions.wholeTransactionSubscriptions !== undefined;
						}
						watching = trackProgress || optedIn;
					}
					progressKey = timestamp;
					progressLogName = undefined;
				}
				if (optedIn) {
					const logName: string | undefined = auditLogIterable.lastReturned?.logName;
					// another commit at this key, after one that ended or from another log: the one before it ends here,
					// or ends every subscription if it did not
					if (progressLogName !== undefined && (logName === progressLogName ? progressEndTxn : logName !== undefined)) {
						leaveTransaction(subscriptions, progressKey, progressEndTxn, auditLogIterable, progressLogName);
						optedIn = subscriptions.wholeTransactionSubscriptions !== undefined;
						watching = trackProgress || optedIn;
					}
					progressLogName = logName;
					const owed = subscriptions.owedReplays;
					// the owed rest itself, the usual entry while one is owed, is told apart without visiting each debt
					if (
						owed !== undefined &&
						(timestamp !== subscriptions.owedKey || (logName !== undefined && logName !== subscriptions.owedLogName)) &&
						// only an entry live delivery would send it: a reload or a decode failure ends it on its own path
						ACTIONS_OF_INTEREST.includes(auditRecord.type)
					) {
						failInterruptedHandoffs(subscriptions, owed, timestamp, logName, auditRecord.tableId, auditRecord.recordId);
						optedIn = subscriptions.wholeTransactionSubscriptions !== undefined;
						watching = trackProgress || optedIn;
					}
				}
				if (optedIn) progressEndTxn = auditRecord.endTxn;
				if (auditRecord.type === undefined) {
					// the decoder's sentinel for an entry it could not read names no table to rule out
					if (trackProgress) {
						stopProgress(subscriptions);
						trackProgress = false;
					}
					// an action this version cannot read: its table's whole-transaction subscribers would miss it
					if (auditRecord.tableId === undefined) failAllWholeTransactions(subscriptions, unreadableLog);
					else if (subscriptions[auditRecord.tableId] !== undefined)
						failAllWholeTransactions(subscriptions, unreadableLog, subscriptions[auditRecord.tableId]);
					optedIn = subscriptions.wholeTransactionSubscriptions !== undefined;
					watching = trackProgress || optedIn;
				}
			}
			// the transaction extent: RocksDB entries committed together share the log key (record
			// versions may differ); LMDB's transaction-log key is per-entry, so version delimits there
			const txnKey = auditStore.reusableIterable ? timestamp : auditRecord.version;
			if (ACTIONS_OF_INTEREST.includes(auditRecord.type)) {
				const tableSubscriptions = subscriptions[auditRecord.tableId];
				if (tableSubscriptions) {
					const recordId = auditRecord.recordId;
					if (recordId === undefined && watching) {
						// a record id that failed to decode cannot be routed, so its subscribers miss it
						if (trackProgress) {
							stopProgress(subscriptions);
							trackProgress = false;
						}
						failAllWholeTransactions(subscriptions, unreadableLog, tableSubscriptions);
						optedIn = subscriptions.wholeTransactionSubscriptions !== undefined;
						watching = trackProgress || optedIn;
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
									if (subscription.wholeTransactions) failWholeTransactions(subscription, deliveryFailure());
								}
							}
						} finally {
							endTraversal(keySubscriptions);
						}
					}
				}
			}
			if ((allowYield || registrationDrain) && ++processed >= NOTIFY_BATCH_SIZE) {
				// Yield the event loop. Save in-progress txn state so the next batch can resume.
				// Reusable iterables (rocksdb) can be passed back in directly; LMDB-style iterables
				// are recreated from the advanced lastTxnTime. The same-thread aftercommit path does not
				// set allowYield because it holds an inter-thread lock that must not span event-loop turns.
				subscriptions.pendingTxnSubscribers = subscribersWithTxns;
				// this entry's, also when nothing watched: one that opts in during the yield may be owed the rest of its key
				subscriptions.pendingProgressKey = timestamp;
				subscriptions.pendingProgressEndTxn = optedIn ? progressEndTxn : auditRecord.endTxn !== false;
				subscriptions.pendingProgressLogName = optedIn ? progressLogName : undefined;
				yielded = true;
				subscriptions.passYielded = true;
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
		if (
			trackProgress &&
			progressKey !== undefined &&
			progressKey !== subscriptions.progressStartsAfter &&
			!iteratorFailed
		) {
			trackProgress = advanceProgress(subscriptions, progressKey, auditLogIterable);
		}
		if (trackProgress && !iteratorFailed && rangeFailures(auditLogIterable) === 0)
			certifyProgress(subscriptions, progressKey !== undefined);
		subscriptions.passCeiling = undefined;
		subscriptions.progressStartsAfter = undefined;
		subscriptions.pendingProgressKey = undefined;
		subscriptions.pendingProgressEndTxn = undefined;
		subscriptions.pendingProgressLogName = undefined;
		// a log fails at the refill after its last returned entry, so a drain can end on one
		// what this pass tracked: one that opted in during it has no transaction it read
		if (optedIn && !iteratorFailed) {
			if (progressKey !== undefined)
				leaveTransaction(subscriptions, progressKey, progressEndTxn, auditLogIterable, progressLogName);
			else if (rangeFailures(auditLogIterable) > 0) failAllWholeTransactions(subscriptions, unreadableLog);
		}
		// the first opt-ins, registered during a pass that tracked no transaction, were enrolled for none
		else if (!optedIn) clearTransactionRecipients(subscriptions);
		if (subscriptions.passCapture !== undefined) {
			// a pass that read every entry appended before its capture certifies the capture's floors
			subscriptions.certifiedFloors =
				trackProgress && !iteratorFailed && !subscriptions.progressStopped && rangeFailures(auditLogIterable) === 0
					? (subscriptions.passCapture ?? undefined)
					: undefined;
			subscriptions.passCapture = undefined;
		}
		if (subscribersWithTxns) {
			// any subscribers with open transactions need to have an event to indicate that their transaction has been ended
			for (const subscription of subscribersWithTxns) {
				subscription.txnInProgress = null; // clean up
				if (!subscription.subscriptions || subscription.wholeTransactions) continue;
				try {
					subscription.listener(null, { type: 'end_txn' }, subscriptions.lastTxnTime, true);
				} catch (error) {
					warn(error);
				}
			}
		}
	} finally {
		subscriptions.dispatching = false;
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
