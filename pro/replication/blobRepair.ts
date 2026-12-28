import { findIncompleteBlobRefs, isBlobComplete, blobFileMissingOrIncompleteAsync } from '../../resources/blob.ts';
import { getRepairConnectionsForDB } from './replicator.ts';
import { collectBlobRepairTargets } from './replicationConnection.ts';
import { databases } from '../../resources/databases.ts';
import { server } from '../../server/Server.ts';
import harperLogger from '../../utility/logging/harper_logger.js';
import type { Logger } from '../../utility/logging/logger.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { createBackoff, type Backoff } from './backoff.ts';
import { isMainThread, parentPort } from 'node:worker_threads';
import { onMessageByType } from '../../server/threads/manageThreads.js';
import { subscriptionOwnersOfDatabase } from './subscriptionManager.ts';
import { getNodeNameForId, getThisNodeId } from '../../resources/nodeIdMapping.ts';
import { ClientError } from '../../utility/errors/hdbError.js';

const logger = harperLogger.forComponent('blob-repair').conditional as Logger;

const REPAIR_RETRY_INITIAL_MS = 50;
const REPAIR_RETRY_MAX_MS = 1000;
// Do not stop the sweep when this budget is spent: a later record may still be repairable.
const REPAIR_PACING_BUDGET_MS = 60_000;
const REPAIR_UNPACED_WARN_EVERY = 100;
// A peer that keeps its socket alive but never answers would hold the pass forever; the answer itself is
// small (its blob bytes follow separately, bounded by the receive stream's idle watchdog).
const REPAIR_FETCH_TIMEOUT_MS = 60_000;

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
	deps: {
		sleep?: (ms: number) => Promise<unknown>;
		now?: () => number;
		shouldStop?: () => boolean;
		connections?: (dbName: string) => any[];
		onProgress?: (progress: RepairResult) => void;
	} = {}
): Promise<RepairResult> {
	const database = (databases as any)[dbName];
	if (!database) throw new Error(`Unknown database '${dbName}'`);
	const pause = deps.sleep ?? sleep;

	let checked = 0;
	let repaired = 0;
	let failed = 0;
	let noConnection = 0;
	const pacing = createRepairPacing({ now: deps.now });
	// A current peer always sends the originNode key, even when it cannot name the origin; an older one never does.
	const peersWithoutOrigin = new WeakSet<object>();
	// One unanswered fetch is enough: a peer that stays connected but silent would cost the timeout per record.
	const unresponsivePeers = new WeakSet<object>();
	let pacingSpent = false;
	// Every unrepaired row goes through the same sampled warning and pacing, whatever stopped it.
	const noteFailure = async (...detail: unknown[]) => {
		failed++;
		if (!pacingSpent || failed % REPAIR_UNPACED_WARN_EVERY === 0)
			logger.warn?.(
				...detail,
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
	};

	for await (const { tableName, table, recordId } of findIncompleteBlobRefs(database, dbName)) {
		if (deps.shouldStop?.()) {
			logger.warn?.('Blob repair pass for', dbName, 'was abandoned by the main thread; stopping');
			break;
		}
		checked++;
		// Refresh connection list per record — connections can change mid-sweep, and this is a
		// cold-path operation so the overhead of re-querying is acceptable.
		const peerConnections = (deps.connections ?? getRepairConnectionsForDB)(dbName);
		if (!peerConnections.length) {
			noConnection++;
			logger.warn?.('No peer connections available for blob repair, stopping', dbName, 'checked so far', checked);
			break;
		}

		// The bytes must land in the file the stored row references; one damaged blob per row.
		let stored: any;
		let repairOrigin: string | undefined;
		try {
			stored = await table.primaryStore.getEntry(recordId);
			// Names, not ids: the peer numbers nodes its own way, and names its own writes `server.hostname`.
			// This node's own id need not be 0 (#5204), and 0 may then name another node.
			if (stored) {
				const nodeId = stored.nodeId ?? 0;
				repairOrigin =
					nodeId === getThisNodeId(table.auditStore)
						? server.hostname
						: getNodeNameForId(table.auditStore, nodeId, true);
			}
		} catch (error) {
			await noteFailure('Could not read record', recordId, 'in', tableName, 'for blob repair', error);
			continue;
		}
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
		if (!repairTargets || repairOrigin == null) {
			if (!stored || declines.healthy) continue;
			if (repairTargets) declines['origin-unnamed'] = 1;
			await noteFailure('Cannot repair blob in place for record', recordId, 'in', tableName, declines);
			continue;
		}
		const [target] = repairTargets;

		// Once unpaced, the per-record warns fire at peer-RTT rate for the rest of the sweep; sample them.
		const logRecord = !pacingSpent || (failed + 1) % REPAIR_UNPACED_WARN_EVERY === 0;
		let peerRepaired = false;
		for (const connection of peerConnections) {
			try {
				if (deps.shouldStop?.()) break;
				if (peersWithoutOrigin.has(connection) || unresponsivePeers.has(connection)) continue;
				const entry: any = await connection.getRecord({
					table,
					id: recordId,
					blobRepairOnly: true,
					repairTargets,
					repairVersion: stored.version,
					repairOrigin,
					timeoutMs: REPAIR_FETCH_TIMEOUT_MS,
				});
				if (!entry?.value) continue; // peer doesn't have the record
				if (!('originNode' in entry)) {
					peersWithoutOrigin.add(connection);
					logger.warn?.(
						'Peer',
						connection.nodeName ?? connection.url,
						'does not report record origins (an older version), so blobs cannot be repaired in place from it'
					);
					continue; // its answer can never write the stored file
				}

				await entry.blobsSettled;
				if (!(await isBlobComplete(target))) continue;

				repaired++;
				peerRepaired = true;
				logger.info?.('Repaired blob for record', recordId, 'in', tableName);
				break;
			} catch (error) {
				if ((error as { timedOut?: boolean })?.timedOut) {
					unresponsivePeers.add(connection);
					logger.warn?.(
						'Peer',
						connection.nodeName ?? connection.url,
						'did not answer; skipping it for the rest of the pass'
					);
				} else if (logRecord) logger.warn?.('Blob repair fetch failed for record', recordId, 'in', tableName, error);
			}
		}

		if (!peerRepaired && deps.shouldStop?.()) break; // abandoned mid-record: not a failure of this record
		if (peerRepaired) {
			pacing.reset();
			pacingSpent = false;
			deps.onProgress?.({ checked, repaired, failed, noConnection });
		} else
			await noteFailure('Could not repair blob for record', recordId, 'in', tableName, '— no peer had a complete copy');
	}

	logger.warn?.('Blob repair complete for', dbName, { checked, repaired, failed, noConnection });
	return { checked, repaired, failed, noConnection };
}

const REPAIR_REQUEST = 'repair-blob-data';
const REPAIR_RESULT = 'repair-blob-data-done';
const REPAIR_ALIVE = 'repair-blob-data-alive';
const REPAIR_CANCEL = 'repair-blob-data-cancel';
// Worker: passes the main thread abandoned, which must stop rather than run beside a later sweep.
const cancelledRepairs = new Set<number>();
const runningRepairs = new Set<number>();
const REPAIR_ALIVE_INTERVAL_MS = 30_000;
// A pass can take hours, so the main thread gives up only on a worker that stops answering at all.
const REPAIR_WORKER_SILENCE_MS = 5 * 60_000;

const repairResolvers = new Map<
	number,
	{
		resolve: (result: RepairResult) => void;
		reject: (error: Error) => void;
		lastHeard: number;
		progress?: RepairResult;
	}
>();
let nextRepairRequestId = 1;
const sweepsRunning = new Set<string>();

// The resolver removes itself as it settles, after reading the pass's last reported progress.
export function noteRepairResult(message: { requestId: number; result?: RepairResult; error?: string }) {
	const pending = repairResolvers.get(message.requestId);
	if (!pending) return;
	if (message.error !== undefined) pending.reject(new Error(message.error || 'blob repair failed on the worker'));
	else pending.resolve(message.result);
}
onMessageByType(REPAIR_RESULT, noteRepairResult);

export function noteRepairAlive(message: { requestId: number; progress?: RepairResult }) {
	const pending = repairResolvers.get(message.requestId);
	if (!pending) return;
	pending.lastHeard = Date.now();
	if (message.progress) pending.progress = message.progress;
}
onMessageByType(REPAIR_ALIVE, noteRepairAlive);

// A cancel that lands after its pass ended has nothing to stop and must not stay in the set.
onMessageByType(REPAIR_CANCEL, (message) => {
	if (runningRepairs.has(message.requestId)) cancelledRepairs.add(message.requestId);
});

onMessageByType(REPAIR_REQUEST, async (message) => {
	runningRepairs.add(message.requestId);
	let progress: RepairResult | undefined;
	const reportAlive = () => {
		try {
			parentPort?.postMessage({ type: REPAIR_ALIVE, requestId: message.requestId, progress });
		} catch (error) {
			logger.debug?.('Could not report blob repair progress for', message.database, error);
		}
	};
	const alive = setInterval(reportAlive, REPAIR_ALIVE_INTERVAL_MS).unref();
	try {
		const result = await repairBlobs(message.database, {
			shouldStop: () => cancelledRepairs.has(message.requestId),
			// Each repair is reported as it lands, so a worker that dies later does not take it out of the totals.
			onProgress: (latest) => {
				progress = latest;
				reportAlive();
			},
		});
		parentPort?.postMessage({ type: REPAIR_RESULT, requestId: message.requestId, result });
	} catch (error) {
		try {
			const reply = {
				type: REPAIR_RESULT,
				requestId: message.requestId,
				error: (error as Error)?.message ?? String(error),
			};
			parentPort?.postMessage(reply);
		} catch (postError) {
			logger.error?.('Could not report blob repair failure for', message.database, error, postError);
		}
	} finally {
		clearInterval(alive);
		runningRepairs.delete(message.requestId);
		cancelledRepairs.delete(message.requestId);
	}
});

export function repairOnWorker(
	worker: any,
	dbName: string,
	silenceMs = REPAIR_WORKER_SILENCE_MS
): Promise<RepairResult> {
	// A worker that exited while an earlier pass ran will never emit 'exit' again or answer.
	const { threadId } = worker;
	if (threadId === -1) return Promise.reject(new Error(`worker exited before blob repair of ${dbName}`));
	const requestId = nextRepairRequestId++;
	return new Promise((resolve, reject) => {
		let cancelled = false;
		// The pass's last reported totals ride on the rejection, so its repairs still count.
		const interrupted = (reason: string, partial = repairResolvers.get(requestId)?.progress) =>
			Object.assign(new Error(`worker ${threadId} ${reason} during blob repair of ${dbName}`), { partial });
		const settle = (outcome: () => void) => {
			repairResolvers.delete(requestId);
			worker.off('exit', onExit);
			clearInterval(watchdog);
			outcome();
		};
		const watchdog = setInterval(
			() => {
				const pending = repairResolvers.get(requestId);
				if (!pending || Date.now() - pending.lastHeard <= silenceMs) return;
				// The database stays reserved until the worker acknowledges the cancel or exits, so a later sweep
				// cannot run beside a pass that is still writing.
				clearInterval(watchdog);
				cancelled = true;
				try {
					worker.postMessage({ type: REPAIR_CANCEL, requestId });
				} catch {
					// a worker that cannot take the message cannot be running the pass either
					const error = interrupted('stopped answering');
					settle(() => reject(error));
					return;
				}
				logger.warn?.(
					'Worker',
					threadId,
					'stopped answering during blob repair of',
					dbName,
					'; waiting for it to stop'
				);
			},
			Math.min(REPAIR_ALIVE_INTERVAL_MS, silenceMs / 2)
		).unref();
		const onExit = () => {
			const error = interrupted('exited');
			settle(() => reject(error));
		};
		worker.once('exit', onExit);
		repairResolvers.set(requestId, {
			resolve: (result) =>
				settle(() => (cancelled ? reject(interrupted('stopped answering', result)) : resolve(result))),
			reject: (error) => {
				const partial = repairResolvers.get(requestId)?.progress;
				settle(() => reject(Object.assign(error, { partial })));
			},
			lastHeard: Date.now(),
		});
		try {
			worker.postMessage({ type: REPAIR_REQUEST, requestId, database: dbName });
		} catch (error) {
			settle(() => reject(error));
		}
	});
}

// One owning worker at a time, so two threads never repair the same record's blob.
export async function repairBlobsWhereConnected(
	dbName: string,
	deps: {
		owners?: (dbName: string) => any[];
		runLocal?: (dbName: string) => Promise<RepairResult>;
		runOnWorker?: (worker: any, dbName: string) => Promise<RepairResult>;
	} = {}
): Promise<RepairResult & { workersFailed?: number; incomplete?: boolean }> {
	const owners = deps.owners ?? subscriptionOwnersOfDatabase;
	const ownerCount = owners(dbName).length;
	if (!ownerCount) return (deps.runLocal ?? repairBlobs)(dbName);
	const runOnWorker = deps.runOnWorker ?? repairOnWorker;
	let checked = 0;
	let repaired = 0;
	let failed = 0;
	let noConnection = 0;
	let workersFailed = 0;
	let incomplete = false;
	// Re-read before each pass: a worker restarted mid-sweep hands its subscriptions to a new one.
	const swept = new Set<any>();
	for (let worker; swept.size < ownerCount * 2 && (worker = owners(dbName).find((owner) => !swept.has(owner)));) {
		swept.add(worker);
		const { threadId } = worker;
		try {
			const result = await runOnWorker(worker, dbName);
			checked = Math.max(checked, result.checked);
			repaired += result.repaired;
			// A pass that stopped for want of a connection did not try the rest.
			failed = result.noConnection ? Math.max(failed - result.repaired, result.failed) : result.failed;
			noConnection += result.noConnection;
		} catch (error) {
			workersFailed++;
			// An interrupted pass's totals are only what it reported before it stopped.
			incomplete = true;
			const partial = (error as { partial?: RepairResult })?.partial;
			if (partial) {
				checked = Math.max(checked, partial.checked);
				repaired += partial.repaired;
			}
			logger.error?.('Blob repair failed on worker', threadId, 'for', dbName, error);
			// Do not follow a sweep that takes down every worker it runs on through each respawn.
			if (workersFailed >= ownerCount) break;
		}
	}
	const total = { checked, repaired, failed, noConnection, workersFailed, ...(incomplete && { incomplete }) };
	logger.warn?.('Blob repair finished for', dbName, 'on', swept.size, 'worker(s)', total);
	return total;
}

export function startBlobRepair(
	dbName: string,
	run: (dbName: string) => Promise<unknown> = repairBlobsWhereConnected
): void {
	if (sweepsRunning.has(dbName)) throw new ClientError(`Blob repair is already running for database '${dbName}'`, 409);
	sweepsRunning.add(dbName);
	run(dbName)
		.catch((error) => logger.error?.('Blob repair failed', dbName, error))
		.finally(() => sweepsRunning.delete(dbName));
}

// Main thread only: single-sweep admission lives there, and a worker that receives the operation forwards it.
export function registerRepairOperation(target: any = server, mainThread = isMainThread): void {
	if (!mainThread) return;
	target.registerOperation?.({
		name: 'repair_blob_data',
		execute: async (request: any) => {
			if (!request.database) throw new Error('Must provide "database" name for blob repair');
			const dbName = request.database;
			if (!(databases as any)[dbName]) throw new Error(`Unknown database '${dbName}'`);
			startBlobRepair(dbName);
			return { message: 'Blob repair started, check logs for progress' };
		},
		httpMethod: 'POST',
	});
}
registerRepairOperation();
