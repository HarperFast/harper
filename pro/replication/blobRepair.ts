import { findIncompleteBlobRefs, isBlobComplete, blobFileMissingOrIncompleteAsync } from '../../resources/blob.ts';
import { getRepairConnectionsForDB } from './replicator.ts';
import { collectBlobRepairTargets, whenInPlaceRepairSettles } from './replicationConnection.ts';
import { databases } from '../../resources/databases.ts';
import { server } from '../../server/Server.ts';
import harperLogger from '../../utility/logging/harper_logger.js';
import type { Logger } from '../../utility/logging/logger.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { createBackoff, type Backoff } from './backoff.ts';
import { parentPort } from 'node:worker_threads';
import { onMessageByType } from '../../server/threads/manageThreads.js';
import { subscriptionOwnersOfDatabase } from './subscriptionManager.ts';

const logger = harperLogger.forComponent('blob-repair').conditional as Logger;

const REPAIR_RETRY_INITIAL_MS = 50;
const REPAIR_RETRY_MAX_MS = 1000;
// Do not stop the sweep when this budget is spent: a later record may still be repairable.
const REPAIR_PACING_BUDGET_MS = 60_000;
const REPAIR_UNPACED_WARN_EVERY = 100;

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

type RepairResult = { checked: number; repaired: number; failed: number; noConnection: number };

export async function repairBlobs(
	dbName: string,
	deps: { sleep?: (ms: number) => Promise<unknown>; now?: () => number } = {}
): Promise<RepairResult> {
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

		// The peer's bytes must land in the file the stored record references, not a fresh one it never would
		// (harper-pro#684). Same pairing rule as a re-delivered copy frame (#699): one damaged blob per row.
		const stored = await table.primaryStore.getEntry(recordId);
		const declines: Record<string, number> = {};
		const repairTargets = stored
			? await collectBlobRepairTargets(
					undefined,
					recordId,
					stored.version,
					stored.nodeId ?? 0,
					blobFileMissingOrIncompleteAsync,
					declines,
					stored
				)
			: null;
		if (!repairTargets) {
			if (!stored || declines.healthy) continue; // deleted or healed since the scan
			failed++;
			logger.warn?.('Cannot repair blob in place for record', recordId, 'in', tableName, declines);
			continue;
		}
		const [target] = repairTargets;

		// Once unpaced, the per-record warns fire at peer-RTT rate for the rest of the sweep; sample them.
		const logRecord = !pacingSpent || (failed + 1) % REPAIR_UNPACED_WARN_EVERY === 0;
		let peerRepaired = false;
		for (const connection of peerConnections) {
			try {
				const entry = await connection.getRecord({
					table,
					id: recordId,
					blobRepairOnly: true,
					repairTargets,
					repairVersion: stored.version,
				});
				if (!entry?.value) continue; // peer doesn't have the record

				// Unset when the peer answered another version, or sent no blob data.
				const settling = whenInPlaceRepairSettles(target);
				if (!settling) continue;
				await settling;

				// Verify the stored record's file is now complete — the peer may have sent empty bytes if its own
				// copy was also incomplete, or the repair may have been declined.
				if (!(await isBlobComplete(target))) continue; // try next peer

				repaired++;
				peerRepaired = true;
				logger.info?.('Repaired blob for record', recordId, 'in', tableName);
				break;
			} catch (error) {
				if (logRecord) logger.warn?.('Blob repair fetch failed for record', recordId, 'in', tableName, error);
			}
		}

		if (peerRepaired) {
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
					'— no peer had a complete copy',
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

const REPAIR_REQUEST = 'repair-blob-data';
const REPAIR_RESULT = 'repair-blob-data-done';

// Keyed by request id: two repair_blob_data calls can each be waiting on a worker at once.
const repairResolvers = new Map<number, { resolve: (result: RepairResult) => void; reject: (error: Error) => void }>();
let nextRepairRequestId = 1;

// Main thread: answers from the worker that ran a sweep.
onMessageByType(REPAIR_RESULT, (message) => {
	const pending = repairResolvers.get(message.requestId);
	if (!pending) return;
	repairResolvers.delete(message.requestId);
	if (message.error) pending.reject(new Error(message.error));
	else pending.resolve(message.result);
});

// Worker: sweep with this thread's subscription connections and report back.
onMessageByType(REPAIR_REQUEST, async (message) => {
	let reply: { result?: RepairResult; error?: string };
	try {
		reply = { result: await repairBlobs(message.database) };
	} catch (error) {
		reply = { error: (error as Error)?.message ?? String(error) };
	}
	parentPort?.postMessage({ type: REPAIR_RESULT, requestId: message.requestId, ...reply });
});

/** Main thread: runs one sweep of `dbName` on `worker`; rejects if the worker exits before it answers. */
function repairOnWorker(worker: any, dbName: string): Promise<RepairResult> {
	const requestId = nextRepairRequestId++;
	return new Promise((resolve, reject) => {
		const onExit = () => {
			repairResolvers.delete(requestId);
			reject(new Error(`worker ${worker.threadId} exited during blob repair of ${dbName}`));
		};
		worker.once('exit', onExit);
		repairResolvers.set(requestId, {
			resolve: (result) => {
				worker.off('exit', onExit);
				resolve(result);
			},
			reject: (error) => {
				worker.off('exit', onExit);
				reject(error);
			},
		});
		worker.postMessage({ type: REPAIR_REQUEST, requestId, database: dbName });
	});
}

/**
 * Runs the repair sweep where the subscription connections are. The operation executes on the main thread,
 * but each (peer, database) connection lives on the worker that owns that subscription, and one database's
 * peers can be spread over several workers (harper-pro#684). So each owning worker sweeps in turn, with its
 * own peers. One at a time, so two threads never write the same record's blob, and a record an earlier pass
 * repaired is no longer incomplete for the next. With no owning worker (single-thread mode, where the
 * subscriptions run on this thread) the sweep runs here.
 *
 * The total: `checked` is the most records any pass checked, `repaired` the sum, and `failed` how many of
 * those were still not repaired.
 */
export async function repairBlobsWhereConnected(
	dbName: string,
	deps: {
		owners?: (dbName: string) => any[];
		runLocal?: (dbName: string) => Promise<RepairResult>;
		runOnWorker?: (worker: any, dbName: string) => Promise<RepairResult>;
	} = {}
): Promise<RepairResult> {
	const owners = (deps.owners ?? subscriptionOwnersOfDatabase)(dbName);
	if (!owners.length) return (deps.runLocal ?? repairBlobs)(dbName);
	const runOnWorker = deps.runOnWorker ?? repairOnWorker;
	let checked = 0;
	let repaired = 0;
	let noConnection = 0;
	for (const worker of owners) {
		try {
			const result = await runOnWorker(worker, dbName);
			checked = Math.max(checked, result.checked);
			repaired += result.repaired;
			noConnection += result.noConnection;
		} catch (error) {
			// The next worker's peers may still have a complete copy.
			logger.error?.('Blob repair failed on worker', worker.threadId, 'for', dbName, error);
		}
	}
	const total = { checked, repaired, failed: Math.max(0, checked - repaired), noConnection };
	logger.warn?.('Blob repair finished for', dbName, 'on', owners.length, 'worker(s)', total);
	return total;
}

server.registerOperation?.({
	name: 'repair_blob_data',
	execute: async (request: any) => {
		if (!request.database) throw new Error('Must provide "database" name for blob repair');
		const dbName = request.database;
		if (!(databases as any)[dbName]) throw new Error(`Unknown database '${dbName}'`);
		// fire and forget — repair can take hours on large datasets
		repairBlobsWhereConnected(dbName).catch((err) => logger.error?.('Blob repair failed', dbName, err));
		return { message: 'Blob repair started, check logs for progress' };
	},
	httpMethod: 'POST',
});
