import { parentPort, threadId } from 'node:worker_threads';
import {
	findIncompleteBlobRefs,
	isBlobComplete,
	blobFileMissingOrIncompleteAsync,
	getFileId,
	BlobRepairSupersededError,
} from '../../resources/blob.ts';
import { getRepairConnectionsForDB, hasRepairLinkForDB } from './replicator.ts';
import { collectBlobRepairTargets, repairOriginNameable } from './replicationConnection.ts';
import { databases } from '../../resources/databases.ts';
import { server } from '../../server/Server.ts';
import harperLogger from '../../utility/logging/harper_logger.js';
import type { Logger } from '../../utility/logging/logger.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { createBackoff, type Backoff } from './backoff.ts';
import {
	createBlobBackfillQueue,
	runExclusiveBackfill,
	type BlobBackfillOutcome,
	type BlobBackfillRequest,
} from './blobBackfill.ts';
import { createThrottleState, decideThrottledWarn } from './blobSendWarnThrottle.ts';

const logger = harperLogger.forComponent('blob-repair').conditional as Logger;

const REPAIR_RETRY_INITIAL_MS = 50;
const REPAIR_RETRY_MAX_MS = 1000;
// Do not stop the sweep when this budget is spent: a later record may still be repairable.
const REPAIR_PACING_BUDGET_MS = 60_000;
const REPAIR_UNPACED_WARN_EVERY = 100;
// A donor that keeps its socket alive but never answers must not hold a repair, or the backfill queue
// behind it, for the life of the connection.
const REPAIR_FETCH_TIMEOUT_MS = 60_000;
// A transfer is abandoned only once it stops making progress: a large blob may take longer than any fixed deadline.
const REPAIR_PROGRESS_CHECK_MS = 1_000;
// An abandoned transfer hands its file lock back only once its partial file is unlinked.
const REPAIR_ABORT_GRACE_MS = 5_000;
const noop = () => {};

export function createRepairPacing(deps: { now?: () => number; random?: () => number } = {}) {
	let backoff: Backoff | undefined;
	return {
		nextDelay() {
			backoff ??= createBackoff({
				initialMs: REPAIR_RETRY_INITIAL_MS,
				maxMs: REPAIR_RETRY_MAX_MS,
				budgetMs: REPAIR_PACING_BUDGET_MS,
				now: deps.now,
				random: deps.random,
			});
			return backoff.nextDelay();
		},
		reset() {
			backoff = undefined;
		},
	};
}

export type RecordBlobRepairOutcome =
	| 'repaired'
	| 'healthy'
	| 'no-entry'
	| 'stale'
	| 'superseded'
	| 'not-in-place'
	| 'transient'
	| 'unrepairable'
	| 'no-donor';

export interface BlobRepairDonor {
	nodeName?: string;
	isConnected?: boolean;
	getRecord(request: any): Promise<any>;
}

export interface RepairRecordBlobsOptions {
	/** The version the caller saw fail: an older stored row is not there yet, so the attempt waits. */
	version?: number;
	timeoutMs?: number;
	deps?: Partial<RepairRecordBlobsDeps>;
}

interface RepairRecordBlobsDeps {
	readEntry: (table: any, recordId: unknown) => any;
	collectTargets: typeof collectBlobRepairTargets;
	blobDamaged: typeof blobFileMissingOrIncompleteAsync;
	isComplete: typeof isBlobComplete;
	originNameable: typeof repairOriginNameable;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const expiry = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`Blob repair ${what} did not arrive within ${timeoutMs}ms`)), timeoutMs);
		timer.unref?.();
	});
	return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
}

function withIdleTimeout<T>(promise: Promise<T>, idleMs: number, lastProgress: () => number): Promise<T> {
	let lastSeen = Date.now();
	let timer: NodeJS.Timeout | undefined;
	const expiry = new Promise<never>((_, reject) => {
		timer = setInterval(
			() => {
				// latched: progress reported through a socket pause restarts the clock when the pause ends
				lastSeen = Math.max(lastSeen, lastProgress() || 0);
				if (Date.now() - lastSeen >= idleMs)
					reject(new Error(`Blob repair transfer made no progress within ${idleMs}ms`));
			},
			Math.max(1, Math.min(Math.floor(idleMs / 4), REPAIR_PROGRESS_CHECK_MS))
		);
		timer.unref?.();
	});
	return Promise.race([promise, expiry]).finally(() => clearInterval(timer));
}

/**
 * Repair one stored record's damaged file-backed blob in place from the first donor whose copy of the
 * record ties with the stored one (same version, same origin — proved on the answer, not assumed). The
 * bytes stream into the stored fileId, so the record is never rewritten. Single-blob rows only, as
 * `collectBlobRepairTargets` pairs them. `transient` is a donor that failed to deliver (a timeout, a
 * torn transfer, a publish refused by a reclaim in progress); `unrepairable` is every donor answering
 * that it holds no tied copy.
 */
export async function repairRecordBlobs(
	table: any,
	recordId: unknown,
	donors: Iterable<BlobRepairDonor>,
	options: RepairRecordBlobsOptions = {}
): Promise<RecordBlobRepairOutcome> {
	const deps: RepairRecordBlobsDeps = {
		readEntry: (table, id) => table.primaryStore.getEntry(id),
		collectTargets: collectBlobRepairTargets,
		blobDamaged: blobFileMissingOrIncompleteAsync,
		isComplete: isBlobComplete,
		originNameable: repairOriginNameable,
		...options.deps,
	};
	let entry = deps.readEntry(table, recordId);
	if (entry && typeof entry.then === 'function') entry = await entry;
	if (!entry) return 'no-entry';
	// a newer row is repaired as it stands: collectTargets picks whatever damaged blob it references now
	if (options.version !== undefined && typeof entry.version === 'number' && entry.version < options.version)
		return 'stale';
	const declines: Record<string, number> = {};
	const targets = await deps.collectTargets(
		undefined,
		recordId,
		entry.version,
		entry.nodeId ?? 0,
		deps.blobDamaged,
		declines,
		entry
	);
	if (!targets) return declines.healthy ? 'healthy' : 'not-in-place';
	if (!deps.originNameable(table, entry)) return 'unrepairable';
	const target = targets[0];
	const timeoutMs = options.timeoutMs ?? REPAIR_FETCH_TIMEOUT_MS;
	let asked = 0;
	let transient = false;
	for (const donor of donors) {
		if (donor.isConnected === false) continue;
		asked++;
		try {
			const answer = await donor.getRecord({
				table,
				id: recordId,
				blobRepairOnly: true,
				entry,
				repairTarget: target,
				timeoutMs,
			});
			if (answer === 'superseded') return 'superseded';
			if (answer === undefined || answer === 'behind') {
				transient = true;
				continue;
			}
			if (!answer) continue;
			if (answer.repairSettled) {
				try {
					await (answer.repairProgress
						? withIdleTimeout(answer.repairSettled, timeoutMs, answer.repairProgress)
						: withTimeout(answer.repairSettled, timeoutMs, 'transfer'));
				} catch (error) {
					// a stalled transfer holds the file's lock until its idle limit; drop it before the next donor
					answer.repairAbort?.();
					const released = await withTimeout(
						answer.repairSettled.then(noop, noop),
						Math.min(timeoutMs, REPAIR_ABORT_GRACE_MS),
						'abort'
					).then(
						() => true,
						() => false
					);
					if (!released) {
						// the lock may still be held, so another donor now would only be declined; leave it to the retry
						logger.debug?.('Blob repair transfer abandoned for record', recordId, 'in', table.tableName, error);
						transient = true;
						break;
					}
					throw error;
				}
			}
			if (await deps.isComplete(target)) {
				logger.info?.(
					`Repaired blob ${getFileId(target)} of record ${String(recordId)} in ${table.tableName} from ${donor.nodeName ?? 'a peer'}`
				);
				return 'repaired';
			}
			transient = true;
		} catch (error) {
			// the stored row stopped referencing the file mid-transfer: nothing to repair, from any donor
			if (error instanceof BlobRepairSupersededError) return 'superseded';
			transient = true;
			logger.debug?.('Blob repair fetch failed for record', recordId, 'in', table.tableName, error);
		}
	}
	if (transient) return 'transient';
	return asked ? 'unrepairable' : 'no-donor';
}

export async function repairBlobs(
	dbName: string,
	deps: { sleep?: (ms: number) => Promise<unknown>; now?: () => number } = {}
): Promise<{ checked: number; repaired: number; failed: number; noConnection: number }> {
	const database = (databases as any)[dbName];
	if (!database) throw new Error(`Unknown database '${dbName}'`);
	const pause = deps.sleep ?? sleep;

	let checked = 0;
	let repaired = 0;
	let failed = 0;
	let noConnection = 0;
	const pacing = createRepairPacing({ now: deps.now });
	let pacingSpent = false;

	for await (const { tableName, table, recordId } of findIncompleteBlobRefs(database, dbName)) {
		checked++;
		// Refresh connection list per record — connections can change mid-sweep, and this is a
		// cold-path operation so the overhead of re-querying is acceptable.
		const peerConnections = getRepairConnectionsForDB(dbName);
		if (!peerConnections.length) {
			noConnection++;
			logger.warn?.('No peer connections available for blob repair, stopping', dbName, 'checked so far', checked);
			break;
		}

		// Once unpaced, the per-record warns fire at peer-RTT rate for the rest of the sweep; sample them.
		const logRecord = !pacingSpent || (failed + 1) % REPAIR_UNPACED_WARN_EVERY === 0;
		const outcome = await repairRecordBlobs(table, recordId, peerConnections);
		if (outcome === 'repaired') {
			repaired++;
			pacing.reset();
			pacingSpent = false;
		} else if (outcome === 'no-donor') {
			noConnection++;
			logger.warn?.('No peer connections available for blob repair, stopping', dbName, 'checked so far', checked);
			break;
		} else if (outcome === 'unrepairable' || outcome === 'transient' || outcome === 'not-in-place') {
			failed++;
			if (logRecord)
				logger.warn?.(
					'Could not repair blob for record',
					recordId,
					'in',
					tableName,
					`— ${
						outcome === 'not-in-place'
							? 'the row is not repairable in place'
							: outcome === 'transient'
								? 'a peer failed to deliver its copy'
								: 'no peer had a tied complete copy'
					}`,
					pacingSpent ? `(${failed} failed so far; sampling 1 in ${REPAIR_UNPACED_WARN_EVERY})` : ''
				);
			const delay = pacing.nextDelay();
			if (delay === undefined) {
				if (!pacingSpent) {
					pacingSpent = true;
					logger.warn?.(
						'Blob repair pacing budget spent for',
						dbName,
						`after ${REPAIR_PACING_BUDGET_MS}ms of unrepairable records; continuing the sweep unpaced`
					);
				}
			} else await pause(delay);
		}
	}

	logger.warn?.('Blob repair complete for', dbName, { checked, repaired, failed, noConnection });
	return { checked, repaired, failed, noConnection };
}

/**
 * What an attempt with no connected donor does. A donor link that is reconnecting is waited for without
 * spending an attempt (a restart outlasts the retries); with no donor link at all the attempt is spent.
 */
export function donorWait(connectedDonors: number, hasLink: boolean): 'busy' | 'retry' | undefined {
	if (connectedDonors > 0) return undefined;
	return hasLink ? 'busy' : 'retry';
}

async function backfillAttempt(request: BlobBackfillRequest): Promise<BlobBackfillOutcome> {
	const table = (databases as any)[request.database]?.[request.table];
	if (!table) return 'unrepairable';
	const donors = getRepairConnectionsForDB(request.database).filter(
		(connection) => request.sourceNode === undefined || connection.nodeName !== request.sourceNode
	);
	// the stored row is classified before any wait, so a row healed or superseded meanwhile settles at once
	const outcome = await runExclusiveBackfill(table.primaryStore?.rootStore ?? table.primaryStore, request, () =>
		repairRecordBlobs(table, request.id, donors, { version: request.version })
	);
	switch (outcome) {
		case 'no-donor':
			// no donor answered connected, whatever the count was before the row was read
			return donorWait(0, hasDonorLink(request)) ?? 'retry';
		case 'no-entry':
		case 'stale':
		case 'transient':
			return 'retry';
		case 'not-in-place':
			return 'unrepairable';
		default:
			return outcome;
	}
}

const dropWarnThrottle = createThrottleState();
const settleWarnThrottle = createThrottleState();
const backfillQueue = createBlobBackfillQueue({
	attempt: backfillAttempt,
	onSettled(request, outcome, attempts) {
		if (outcome === 'repaired' || outcome === 'healthy' || outcome === 'superseded') return;
		const message = `Blob backfill for record ${String(request.id)} in ${request.database}.${request.table} ended ${outcome} after ${attempts} attempt(s)`;
		// every worker holding a link of the database queues a relayed gap; only one with a donor link could heal it
		if (!hasDonorLink(request)) return logger.debug?.(message);
		const { emit, suppressedCount } = decideThrottledWarn(settleWarnThrottle, Date.now());
		if (emit)
			logger.warn?.(
				`${message}; its blob stays missing until repair_blob_data runs for ${request.database}` +
					(suppressedCount ? ` (${suppressedCount} more unhealed since the last warning)` : '')
			);
	},
	onDropped(request, pending) {
		const { emit, suppressedCount } = decideThrottledWarn(dropWarnThrottle, Date.now());
		if (emit)
			logger.warn?.(
				`Blob backfill queue is full (${pending} pending); record ${String(request.id)} in ${request.database}.${request.table} is left to the other workers' queues and repair_blob_data` +
					(suppressedCount ? ` (${suppressedCount} more dropped since the last warning)` : '')
			);
	},
});

export function scheduleBlobBackfill(request: BlobBackfillRequest) {
	return backfillQueue.schedule(request);
}

function hasDonorLink(gap: BlobBackfillRequest): boolean {
	return hasRepairLinkForDB(gap.database, gap.sourceNode);
}

const gapListeners = new Set<(gap: BlobBackfillRequest) => void>();
let mainThreadRelay: ((message: any) => void) | undefined;

/** The main thread's relay, for a gap a link on the main thread detects (it has no parentPort to post to). */
export function setMainThreadBlobGapRelay(relay: (message: any) => void): void {
	mainThreadRelay = relay;
}

/**
 * The relay message for a gap. Only a thread that queued the gap names itself as origin: the relay drops the
 * echo to its origin, so a thread that queued nothing still receives the gap once a donor link lands on it.
 */
export function blobGapRelayMessage(gap: BlobBackfillRequest, queuedHere: boolean, ownThreadId = threadId) {
	return queuedHere ? { type: 'blob-backfill', origin: ownThreadId, ...gap } : { type: 'blob-backfill', ...gap };
}

/** Observe the gaps this worker announces (tests). Returns the function that stops observing. */
export function onBlobGapAnnounced(listener: (gap: BlobBackfillRequest) => void): () => void {
	gapListeners.add(listener);
	return () => gapListeners.delete(listener);
}

/**
 * Announce a gap this worker detected: queue it here and hand it to the main thread, which relays it to
 * every other worker holding a link of the database — links are placed across workers, so the donor
 * is usually elsewhere. Never throws into the receive path.
 */
export function announceBlobGap(gap: BlobBackfillRequest): void {
	for (const listener of gapListeners) {
		try {
			listener(gap);
		} catch (error) {
			logger.debug?.('A blob gap listener threw', error);
		}
	}
	try {
		// a worker with no donor link queues nothing here: the relay brings the gap back to it with every other
		// worker holding a link of the database, in case its donor link is placed but not yet created
		const admitted = hasDonorLink(gap) ? scheduleBlobBackfill(gap) : undefined;
		if (admitted === 'duplicate' || admitted === 'cooling') return;
		const message = blobGapRelayMessage(gap, admitted !== undefined);
		if (parentPort) parentPort.postMessage(message);
		else mainThreadRelay?.(message);
	} catch (error) {
		logger.warn?.(
			`Could not queue a blob backfill for record ${String(gap.id)} in ${gap.database}.${gap.table}`,
			error
		);
	}
}

server.registerOperation?.({
	name: 'repair_blob_data',
	execute: async (request: any) => {
		if (!request.database) throw new Error('Must provide "database" name for blob repair');
		const dbName = request.database;
		if (!(databases as any)[dbName]) throw new Error(`Unknown database '${dbName}'`);
		// fire and forget — repair can take hours on large datasets
		repairBlobs(dbName).catch((err) => logger.error?.('Blob repair failed', dbName, err));
		return { message: 'Blob repair started, check logs for progress' };
	},
	httpMethod: 'POST',
});
