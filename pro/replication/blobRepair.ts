import {
	findIncompleteBlobRefs,
	isBlobComplete,
	blobFileMissingOrIncompleteAsync,
	getFileId,
	BlobReclamationBusyError,
} from '../../resources/blob.ts';
import { getRepairConnectionsForDB } from './replicator.ts';
import { collectBlobRepairTargets } from './replicationConnection.ts';
import { databases } from '../../resources/databases.ts';
import { server } from '../../server/Server.ts';
import harperLogger from '../../utility/logging/harper_logger.js';
import type { Logger } from '../../utility/logging/logger.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { createBackoff, type Backoff } from './backoff.ts';
import { createBlobBackfillQueue, type BlobBackfillOutcome, type BlobBackfillRequest } from './blobBackfill.ts';
import { createThrottleState, decideThrottledWarn } from './blobSendWarnThrottle.ts';

const logger = harperLogger.forComponent('blob-repair').conditional as Logger;

const REPAIR_RETRY_INITIAL_MS = 50;
const REPAIR_RETRY_MAX_MS = 1000;
// Do not stop the sweep when this budget is spent: a later record may still be repairable.
const REPAIR_PACING_BUDGET_MS = 60_000;
const REPAIR_UNPACED_WARN_EVERY = 100;
// A donor that keeps its socket alive but never answers must not hold a repair, or the backfill queue
// behind it, for the life of the connection.
export const REPAIR_FETCH_TIMEOUT_MS = 60_000;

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
	'repaired' | 'healthy' | 'no-entry' | 'stale' | 'superseded' | 'not-in-place' | 'unrepairable' | 'no-donor';

export interface BlobRepairDonor {
	nodeName?: string;
	isConnected?: boolean;
	getRecord(request: any): Promise<any>;
}

export interface RepairRecordBlobsOptions {
	/** The version the caller saw fail: an older stored row is not there yet, a newer one no longer needs this. */
	version?: number;
	timeoutMs?: number;
	deps?: Partial<RepairRecordBlobsDeps>;
}

interface RepairRecordBlobsDeps {
	readEntry: (table: any, recordId: unknown) => any;
	collectTargets: typeof collectBlobRepairTargets;
	blobDamaged: typeof blobFileMissingOrIncompleteAsync;
	isComplete: typeof isBlobComplete;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const expiry = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`Blob repair ${what} did not arrive within ${timeoutMs}ms`)), timeoutMs);
		timer.unref?.();
	});
	return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
}

/**
 * Repair one stored record's damaged file-backed blob in place from the first donor whose copy of the
 * record ties with the stored one (same version, same origin — proved on the answer, not assumed). The
 * bytes stream into the stored fileId, so the record is never rewritten; a donor without a tied copy
 * is skipped. Single-blob rows only, as `collectBlobRepairTargets` pairs them.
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
		...options.deps,
	};
	let entry = deps.readEntry(table, recordId);
	if (entry && typeof entry.then === 'function') entry = await entry;
	if (!entry) return 'no-entry';
	if (options.version !== undefined && typeof entry.version === 'number') {
		if (entry.version < options.version) return 'stale';
		if (entry.version > options.version) return 'superseded';
	}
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
	const target = targets[0];
	const timeoutMs = options.timeoutMs ?? REPAIR_FETCH_TIMEOUT_MS;
	let asked = 0;
	for (const donor of donors) {
		if (donor.isConnected === false) continue;
		asked++;
		try {
			const answer = await withTimeout(
				donor.getRecord({ table, id: recordId, blobRepairOnly: true, entry, repairTarget: target }),
				timeoutMs,
				'answer'
			);
			if (!answer) continue;
			if (answer.repairSettled) await withTimeout(answer.repairSettled, timeoutMs, 'transfer');
			if (await deps.isComplete(target)) {
				logger.info?.(
					`Repaired blob ${getFileId(target)} of record ${String(recordId)} in ${table.tableName} from ${donor.nodeName ?? 'a peer'}`
				);
				return 'repaired';
			}
		} catch (error) {
			// the stub's own deletion is landing; the next attempt finds the path free
			if (error instanceof BlobReclamationBusyError) return 'stale';
			logger.debug?.('Blob repair fetch failed for record', recordId, 'in', table.tableName, error);
		}
	}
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
		} else {
			failed++;
			if (logRecord)
				logger.warn?.(
					'Could not repair blob for record',
					recordId,
					'in',
					tableName,
					`— ${outcome === 'not-in-place' ? 'the row is not repairable in place' : 'no peer had a tied complete copy'}`,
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

async function backfillAttempt(request: BlobBackfillRequest): Promise<BlobBackfillOutcome> {
	const table = (databases as any)[request.database]?.[request.table];
	if (!table) return 'unrepairable';
	// the source reported the bytes gone; every other link of the database is a candidate donor
	const donors = getRepairConnectionsForDB(request.database).filter(
		(connection) => request.sourceNode === undefined || connection.nodeName !== request.sourceNode
	);
	const outcome = await repairRecordBlobs(table, request.id, donors, { version: request.version });
	switch (outcome) {
		case 'no-entry':
		case 'stale':
		case 'no-donor':
			return 'retry';
		case 'not-in-place':
			return 'unrepairable';
		default:
			return outcome;
	}
}

const dropWarnThrottle = createThrottleState();
const backfillQueue = createBlobBackfillQueue({
	attempt: backfillAttempt,
	onSettled(request, outcome, attempts) {
		if (outcome === 'repaired' || outcome === 'healthy' || outcome === 'superseded') return;
		logger.debug?.(
			`Blob backfill for record ${String(request.id)} in ${request.database}.${request.table} ended ${outcome} after ${attempts} attempt(s)`
		);
	},
	onDropped(request, pending) {
		const { emit, suppressedCount } = decideThrottledWarn(dropWarnThrottle, Date.now());
		if (emit)
			logger.warn?.(
				`Blob backfill queue is full (${pending} pending); record ${String(request.id)} in ${request.database}.${request.table} is left for repair_blob_data` +
					(suppressedCount ? ` (${suppressedCount} more dropped since the last warning)` : '')
			);
	},
});

/**
 * Queue a best-effort in-place backfill of a record's blob from the database's other peers, for a
 * record this node committed after its source reported the blob unrecoverable (harper#2134).
 */
export function scheduleBlobBackfill(request: BlobBackfillRequest) {
	return backfillQueue.schedule(request);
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
