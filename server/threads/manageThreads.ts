import { nativeAddonGuardExecArgv } from './nativeAddonGuard.ts';
import { loadRuntimeModule } from '../../utility/packageUtils.js';
import {
	listenersByType,
	messagesQueuedByType,
	messageListeners,
	threadExitListeners,
	workerHooks,
} from './threadMessageState.ts';
// Install the exit guard before component dependencies evaluate.
import { realExit } from './workerProcessGuard.ts';
import * as shutdownDrainRuntimeModule from '../../components/shutdownDrain.ts';
import { onStartup } from '../../utility/lifecycle.ts';

import { Worker, MessageChannel, parentPort, isMainThread, threadId, workerData } from 'node:worker_threads';
import { spawnSync } from 'node:child_process';
import { accessSync, constants as fsConstants, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { confirmWindowsProcessTreeGone, ROOT_SPAWN_ALLOWANCE_MS } from './windowsProcessTree.ts';
import {
	activeWorkerPools,
	decideWorkerPools,
	isWorkerPoolPending,
	pendingWorkerPools,
	workerPoolDecision,
} from './workerPools.ts';
import { join, isAbsolute, extname, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { server } from '../Server.ts';
import { totalmem } from 'node:os';
import { setHeapSnapshotNearHeapLimit as _setHeapSnapshotNearHeapLimit } from 'node:v8';
const setHeapSnapshotNearHeapLimit = typeof globalThis.Bun !== 'undefined' ? undefined : _setHeapSnapshotNearHeapLimit;
import * as hdbTerms from '../../utility/hdbTerms.ts';
import * as envMgr from '../../utility/environment/environmentManager.ts';
import harperLogger from '../../utility/logging/harper_logger.ts';
import { randomBytes } from 'node:crypto';
import { getFullTextRuntimeConfiguration } from '../../resources/indexes/fullTextRuntimeConfiguration.ts';
import { getMonotonicClockBuffer } from '../../utility/lmdb/commonUtility.ts';
import { getFeatureActivationWorkerData } from '../../upgrade/featureActivation.ts';
import { _assignPackageExport } from '../../globals.js';
import { PACKAGE_ROOT, PRODUCT_NAME, RUNTIME_FILE_EXT } from '../../utility/packageUtils.js';
import { resolvePreloadModules } from './resolvePreload.ts';
import { resolveThreadHeapMemoryMb } from './threadHeapMemory.ts';
import { applyConfiguredV8Flags } from './v8Flags.ts';
import { compileCacheWorkerEnv } from './compileCache.ts';
import { getConfigPath, getRootConfigFilePath } from '../../config/configUtils.ts';
import { resolveWatchTarget } from '../../utility/watchPath.ts';
import {
	databaseDropPreparationSnapshot,
	handleDatabaseDropPreparationOwnerExit,
} from '../../resources/databaseDropPreparation.ts';
import {
	DIRECTORY_POLLING_FALLBACK_OPTIONS,
	claimLostNativeWatchError,
	guardedWatch,
	isWatcherExhaustionError,
	warnWatcherFallback,
} from '../../utility/watcherFallback.ts';
let importModules;
function getImportModules() {
	if (importModules === undefined)
		importModules = resolvePreloadModules(
			envMgr.get(hdbTerms.CONFIG_PARAMS.THREADS_PRELOAD),
			getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT),
			'threads.preload'
		);
	return importModules;
}
/** Test seam: the preloads are resolved once per process, at the first spawn, which any earlier suite may make. */
function resetPreloadModules() {
	importModules = undefined;
	requireModules = undefined;
}
let requireModules;
function getRequireModules() {
	if (requireModules === undefined)
		requireModules = resolvePreloadModules(
			envMgr.get(hdbTerms.CONFIG_PARAMS.THREADS_PRELOADREQUIRE),
			getConfigPath(hdbTerms.CONFIG_PARAMS.COMPONENTSROOT),
			'threads.preloadRequire'
		);
	return requireModules;
}
const isBun = typeof globalThis.Bun !== 'undefined';
const MB = 1024 * 1024;
const workers: any = []; // these are our child workers that we are managing
let processShuttingDown = false;
const connectedPorts: any = []; // these are all known connected worker ports (siblings, children, parents)
const MAX_UNEXPECTED_RESTARTS = 50;
// Threads get 10s to die before they're forced. In dev (`harper dev`) we widen this: a reload's old
// worker may be disposing a native runtime (e.g. @harperfast/vite's rolldown dev server) and forcing it
// down mid-disposal crashes the process, so give that teardown more room before the forced backstop.
let threadTerminationTimeout = process.env.DEV_MODE === 'true' || process.env.DEV_MODE === '1' ? 30000 : 10000;
const RESTART_TYPE = 'restart';
const RESTART_PROGRESS_HEARTBEAT_MS = 15000;
const REQUEST_THREAD_INFO = 'request_thread_info';
const REQUEST_RUNNING_ISOLATED_APPLICATIONS = 'request-running-isolated-applications';
const RESOURCE_REPORT = 'resource_report';
const OS_THREAD_ID = 'os-thread-id';
const STUCK_WORKER_REPORT = 'stuck-worker-report';
const THREAD_INFO = 'thread_info';
const RUNNING_ISOLATED_APPLICATIONS = 'running-isolated-applications';
const ADDED_PORT = 'added-port';
const ACKNOWLEDGEMENT = 'ack';
const REMOVE_PORT = 'remove-port';
const FORCE_EXIT = 'force-exit';
// Worker -> main request to push out the force-terminate backstop while the worker gracefully drains
// in-flight work (e.g. replication blob sends) before shutdown. Carries an absolute epoch deadline.
const EXTEND_SHUTDOWN_DEADLINE = 'extend-shutdown-deadline';
const LISTENERS_CLOSING = 'worker-listeners-closing';
const REGISTER_PROCESS_GROUP = 'register-process-group';
const UNREGISTER_PROCESS_GROUP = 'unregister-process-group';
// Worker -> main: ask whether a dead owner thread's tracked process groups have been confirmed
// terminated yet. Only main ever holds that state (owning threads register process groups only
// with their own parentPort, which is main), so a non-main contender must ask remotely rather
// than consult its own (always-empty) local map.
const AWAIT_PROCESS_GROUP_TERMINATION = 'await-process-group-termination';
const PROCESS_GROUP_TERMINATION_CONFIRMED = 'process-group-termination-confirmed';
const THREAD_INFO_REQUEST_TIMEOUT_MS = 1000;
let getThreadInfo;
let getRunningIsolatedApplications;
let awaitProcessGroupTermination;
// Worker-side backstop that force-exits if the graceful shutdown sequence doesn't finish in time.
let selfExitTimer;
// An extended self-exit deadline requested by a drain (absolute epoch ms), honored regardless of whether
// it is recorded before or after the SHUTDOWN handler arms the timer (the two race across listeners).
let selfExitDrainDeadline = 0;
// Set when the process is exiting on a signal (absolute epoch ms). Every shutdown backstop, on either side,
// waits at least this long: the process deadline is the bound then, not the restart timers.
let processExitDeadline = 0;
_assignPackageExport('threads', connectedPorts);

// Worker-side: (re)arm the self-exit backstop `delay` ms out, but never earlier than a drain deadline
// already requested via extendShutdownDeadline (so ordering between the SHUTDOWN handler and the drain
// extension doesn't matter).
function armSelfExit(delay?: any) {
	const { MAX_TIMER_MS } = shutdownDrainRuntimeModule;
	if (selfExitDrainDeadline) {
		// selfExitDrainDeadline is already clamped to the configured ceiling (see boundedTerminateDelay),
		// but adding threadTerminationTimeout headroom on top can push the sum back over the max timer
		// value at the extreme end of that ceiling, silently defeating the overflow guard.
		delay = Math.max(
			delay,
			Math.min(Math.max(0, selfExitDrainDeadline - Date.now()) + threadTerminationTimeout, MAX_TIMER_MS)
		);
	}
	if (processExitDeadline) delay = Math.max(delay, Math.min(processExitDeadline - Date.now(), MAX_TIMER_MS));
	if (selfExitTimer) clearTimeout(selfExitTimer);
	selfExitTimer = setTimeout(() => {
		harperLogger.warn('Thread did not voluntarily terminate', threadId);
		// Note that if this occurs, you may want to use this to debug what is currently running:
		// require('why-is-node-running')();
		realExit(0);
	}, delay).unref(); // don't block the shutdown
}

function notifyListenersClosing() {
	parentPort?.postMessage({ type: LISTENERS_CLOSING });
}

// An exclusive replacement can bind once the outgoing worker stops accepting, even if an
// accepted HTTP request is still draining. Exit also releases the port if that worker dies.
function whenListenersReleased(worker) {
	return new Promise<void>((resolve) => {
		const released = () => {
			worker.off('exit', released);
			worker.off(LISTENERS_CLOSING, released);
			resolve();
		};
		worker.once('exit', released);
		worker.once(LISTENERS_CLOSING, released);
	});
}

// Worker-side: push both termination backstops out to `deadlineMs` (an absolute epoch timestamp) so the
// worker can gracefully drain in-flight work before exiting. Extends the local self-exit timer and asks
// the main thread to extend its external force-terminate timer to match. Called from the shutdown path
// only when there is real work to drain (see threadServer / shutdownDrain), so an unrelated hang is
// still force-killed on the normal short timeout.
function extendShutdownDeadline(deadlineMs?: any) {
	selfExitDrainDeadline = Math.max(selfExitDrainDeadline, deadlineMs);
	if (selfExitTimer) armSelfExit(0); // re-arm honoring the (now recorded) drain deadline
	try {
		parentPort?.postMessage({ type: EXTEND_SHUTDOWN_DEADLINE, deadlineMs });
	} catch {}
}

// Worker-side: drop a drain extension once draining is done, restoring the normal short backstops for
// the remaining shutdown steps (closeServers / scope disposal) so a later hang is still force-killed
// promptly. Posting a now-deadline re-arms the main thread's terminate timer back to its normal window.
function restoreShutdownDeadline() {
	selfExitDrainDeadline = 0;
	if (selfExitTimer) armSelfExit(threadTerminationTimeout);
	try {
		parentPort?.postMessage({ type: EXTEND_SHUTDOWN_DEADLINE, deadlineMs: Date.now() });
	} catch {}
}

function notifyJobCleanupComplete() {
	for (const port of connectedPorts) {
		try {
			port.postMessage({ type: hdbTerms.ITC_EVENT_TYPES.JOB_CLEANUP_COMPLETE });
		} catch {}
	}
}

const { promise: whenThreadsStarted, resolve: threadsHaveStarted } = Promise.withResolvers();
export let restartNumber = workerData?.restartNumber || 1;
// Identifies this process incarnation, where the PID cannot: a container reuses PID 1. Minted once
// on the main thread and carried to workers, so live siblings agree on it — one derived per thread
// would not. `undefined` on a worker started without it; consumers must fall back, not treat that
// as a mismatch.
import { processIncarnation } from './processIncarnation.ts';

// Every value in this literal is a bare identifier: Node's CommonJS export scan, which supplies the
// named bindings an ES module import can use, stops reading the literal at the first value that is not.
export {
	startWorker,
	restartWorkers,
	canaryVerdictTimeoutMs,
	setHeldReplacementTimeout,
	shutdownWorkers,
	shutdownWorkersNow,
	forceWorkerExit,
	recycleWorker,
	canRecycleWorker,
	recycleRefusal,
	lastingRecycleRefusal,
	startReplacementWithRetry,
	startUnexpectedReplacementFor,
	workers,
	setMonitorListener,
	sampleWorkerELU,
	sinceLastWorkerReport,
	onMessageFromWorkers,
	setIsolatedWorkerReconciler,
	setRunningIsolatedApplicationsGetter,
	reconcileIsolatedApplication,
	isApplicationPrimaryWorker,
	applicationWorkerIndex,
	runsApplicationCodeSingletons,
	isDedicatedWorker,
	markBranchStorePath,
	ownsStoreMaintenance,
	workersForApplication,
	stopWorker,
	stopWorkersForExit,
	getProcessExitDeadline,
	whenAllRequestsDrained,
	whenWorkersStoppedForExit,
	runLocalShutdownListeners,
	encodeRestartScope,
	decodeRestartScope,
	onMessageByType,
	broadcast,
	broadcastWithAcknowledgement,
	broadcastWithStrictAcknowledgement,
	getWorkerIndex,
	getWorkerCount,
	getEligibleBroadcastRecipientThreadIds,
	getTicketKeys,
	setMainIsWorker,
	setTerminateTimeout,
	getTerminateTimeout,
	extendShutdownDeadline,
	notifyListenersClosing,
	restoreShutdownDeadline,
	notifyJobCleanupComplete,
	beginProcessShutdown,
	isProcessShuttingDown,
	registerWorkerDataProvider,
	onThreadExit,
	hasThreadExited,
	notifyThreadExit,
	registerProcessGroup,
	unregisterProcessGroup,
	addProcessGroup,
	removeProcessGroup,
	terminateProcessGroupsForThread,
	isProcessGroupAlive,
	isThreadRunning,
	certificationRequest,
	certificationRollout,
	setCertificationHandler,
	requestFromMainThread,
	answerMainThreadRequests,
	poolMayHold,
	onWorkerRelease,
	failedClosedInMemory,
	setCanaryVerdictTimeout,
	setRootComponentsReload,
	resetPreloadModules,
	processIncarnation,
	whenThreadsStarted,
	threadsHaveStarted,
	// Assigned further down once defined. TypeScript 7 only treats keys of this literal as exports and
	// types them from it, so only a value that cannot be built before the literal belongs here.
};

(connectedPorts as any).onMessageByType = onMessageByType;
(connectedPorts as any).sendToThread = function (threadId?: any, message?: any, transferList?: any[]) {
	if (!message?.type) throw new Error('A message with a type must be provided');
	const port = connectedPorts.find((port) => port.threadId === threadId);
	if (!port) return false;
	try {
		port.postMessage(message, transferList);
		return true;
	} catch (err) {
		// Port may have closed between find() and postMessage() — treat as unreachable.
		// Only swallow the documented "closed port" race; let serialization bugs
		// (DataCloneError) and other unexpected errors surface to the caller.
		if (err?.code === 'ERR_CLOSED_MESSAGE_PORT') return false;
		throw err;
	}
};
// Direct thread-to-thread send, so a worker can reach a sibling (e.g. the record lock owner worker)
// without a hop through main. Returns false when no port for the thread is connected.
export const sendToThread = connectedPorts.sendToThread;

// make sure this is set on all threads, including the main thread (this is no-op
// if it was already with the execArgv below)
if (envMgr.get(hdbTerms.CONFIG_PARAMS.THREADS_HEAPSNAPSHOTNEARLIMIT)) setHeapSnapshotNearHeapLimit(1);

let isMainWorker;
function setTerminateTimeout(newTimeout?: any) {
	threadTerminationTimeout = newTimeout;
}
function getTerminateTimeout(): number {
	return threadTerminationTimeout;
}
function getWorkerIndex() {
	return workerData ? workerData.workerIndex : isMainWorker ? 0 : undefined;
}
/**
 * The worker that owns `applicationName`'s per-application singletons (its scheduled jobs, its data
 * files): pool worker 0 for a shared application and for root-level plugins (which pass no name), the
 * dedicated worker for an isolated one -- never index 0, so node-wide duties stay on the pool, and
 * never a dedicated worker for anything but its own application.
 */
function isApplicationPrimaryWorker(applicationName?: any) {
	if (workerData?.isolatedApplication !== undefined) return applicationName === workerData.isolatedApplication;
	return getWorkerIndex() === 0;
}
/**
 * Stores that exist only on this thread: the branch stores an isolated application opened in its
 * dedicated worker. Registered by openBranchDatabase, so the ownership predicates below can tell them
 * from the shared stores every thread has open.
 */
const branchStorePaths: any = new Set();
function markBranchStorePath(path?: any, isBranch: any = true) {
	if (isBranch) branchStorePaths.add(path);
	else branchStorePaths.delete(path);
}
/**
 * Whether this thread runs the "last worker" per-store maintenance for `storePath` (TTL scans, storage
 * reclamation, audit cleanup). Shared stores belong to the last pool worker; a dedicated worker
 * maintains only its own branch stores, which no other thread has open.
 */
function ownsStoreMaintenance(storePath?: any) {
	if (workerData?.isolatedApplication !== undefined) return branchStorePaths.has(storePath);
	return getWorkerIndex() === getWorkerCount() - 1;
}
/**
 * Whether a singleton set up by APPLICATION CODE runs here (a caching table's `sourcedFrom`
 * subscription): pool worker 0, or a dedicated worker -- the only code that runs on one is its own
 * application's, so whatever it sets up is that application's to run. Not for root-level plugins,
 * which load on every thread and must use isApplicationPrimaryWorker(name).
 */
function runsApplicationCodeSingletons() {
	return getWorkerIndex() === 0 || workerData?.isolatedApplication !== undefined;
}
/** Whether this thread is a worker dedicated to one isolated application. */
function isDedicatedWorker() {
	return workerData?.isolatedApplication !== undefined;
}
/** The worker index as the application sees it: a dedicated worker is its application's worker 0. */
function applicationWorkerIndex() {
	return workerData?.isolatedApplication !== undefined ? 0 : getWorkerIndex();
}
/** Every started worker dedicated to `application`, including a replacement still booting. */
function workersForApplication(application?: any) {
	return workers.filter((worker) => worker.application === application);
}
/**
 * Stop one worker for good: shut it down, honour the drain extension it may ask for, force it after
 * the same backstop the rolling restart uses (FORCE_EXIT on Bun, where terminate() segfaults), and
 * resolve once it has exited. Marked as shut down first so its exit does not start a replacement.
 */
function stopWorker(worker?: any, exitDeadline?: number) {
	worker.wasPermanentlyStopped = true;
	worker.wasShutdown = true;
	return new Promise<any>((resolve) => {
		armWorkerTerminate(worker, threadTerminationTimeout * 2);
		worker.extendTerminateDeadline = (deadlineMs) => {
			const { boundedTerminateDelay, getShutdownDrainCeilingMs } = shutdownDrainRuntimeModule;
			armWorkerTerminate(
				worker,
				boundedTerminateDelay(deadlineMs, Date.now(), threadTerminationTimeout * 2, getShutdownDrainCeilingMs())
			);
		};
		worker.on('exit', () => {
			clearTimeout(worker.terminateTimer);
			worker.extendTerminateDeadline = undefined;
			noteRequestsDrained(worker);
			resolve(undefined);
		});
		try {
			worker.postMessage({
				restartNumber: restartNumber,
				type: hdbTerms.ITC_EVENT_TYPES.SHUTDOWN,
				exitDeadline: exitDeadline ?? (processExitDeadline || undefined),
			});
		} catch {
			clearTimeout(worker.terminateTimer);
			noteRequestsDrained(worker);
			resolve(undefined); // already gone
		}
	});
}

/**
 * Force-terminate `worker` after `delay` ms unless it exits first (FORCE_EXIT on Bun, where terminate()
 * segfaults). A worker has one such timer: arming replaces whatever a restart or an earlier stop armed.
 */
function armWorkerTerminate(worker: any, delay: number) {
	clearTimeout(worker.terminateTimer);
	if (processExitDeadline) delay = Math.max(delay, processExitDeadline - Date.now());
	worker.terminateTimer = setTimeout(
		() => {
			harperLogger.warn('Thread did not voluntarily terminate, terminating from the outside', worker.threadId);
			forceWorkerExit(worker);
		},
		Math.min(delay, shutdownDrainRuntimeModule.MAX_TIMER_MS)
	).unref();
}

/** Stop `worker` from outside, resolving once it has exited (at once on Bun, which is only asked). */
function forceWorkerExit(worker: any): Promise<unknown> | undefined {
	if (isBun) {
		try {
			worker.postMessage({ type: FORCE_EXIT });
		} catch {}
		return;
	}
	return worker.terminate();
}

function recycleRefusal(worker: any): string | undefined {
	if (processShuttingDown) return 'the process is shutting down';
	if (!workers.includes(worker)) return 'it is not a worker this thread manages';
	if (worker.wasShutdown || worker.recycled) return 'it is already stopping';
	// Bun can only ask a worker to exit, which one that stopped yielding never reads.
	if (isBun) return 'Bun cannot stop a worker that is not yielding';
	if (worker.unexpectedRestarts >= MAX_UNEXPECTED_RESTARTS) return 'it has used up its restart budget';
	if (worker.autoRestartRefused?.()) return 'its pool does not restart workers';
}

function lastingRecycleRefusal(worker: any): string | undefined {
	if (processShuttingDown || !workers.includes(worker) || worker.wasShutdown || worker.recycled) return undefined;
	return recycleRefusal(worker);
}

function canRecycleWorker(worker: any): boolean {
	return recycleRefusal(worker) === undefined;
}

function replacementStillWanted(worker: any): boolean {
	return !(processShuttingDown || worker.wasPermanentlyStopped || worker.autoRestartRefused?.());
}

// A replacement start that throws is retried with backoff for as long as the slot is still wanted, within the
// worker's restart budget, so a transient failure cannot leave the slot empty for the life of the process.
const MAX_REPLACEMENT_RETRY_MS = 5 * 60_000;
function startReplacementWithRetry(
	worker: any,
	onExhausted: (error: unknown, failedStarts: number) => void,
	attempt = 0
): void {
	if (!replacementStillWanted(worker)) return;
	worker.replacementExhausted = onExhausted;
	try {
		worker.startUnexpectedReplacement(attempt);
	} catch (error) {
		retryFailedReplacement(worker, error, attempt);
	}
}

function startUnexpectedReplacementFor(
	worker: any,
	options: any,
	failedStarts: number,
	start: () => any,
	defer: (options: any, start: () => void) => boolean
): void {
	options.unexpectedRestarts = worker.unexpectedRestarts + 1 + failedStarts;
	const restart = () => {
		if (!replacementStillWanted(worker)) {
			if (worker.recycled) noteCrashReplacement(worker, Promise.resolve(false));
			return;
		}
		const replacement = start();
		// Read by recycledSlotOutcome, for a restart that left this worker to its recycle.
		if (worker.recycled && replacement?.on) noteCrashReplacement(worker, whenStartedOrExited(replacement));
	};
	const deferred = () => {
		try {
			restart();
		} catch (error) {
			retryFailedReplacement(worker, error, failedStarts);
		}
	};
	if (!defer(options, deferred)) restart();
}

const CRASH_REPLACEMENT_STARTING = 'crash-replacement-starting';
function noteCrashReplacement(worker: any, starts: Promise<boolean>): void {
	worker.crashReplacementStarts = starts;
	worker.emit(CRASH_REPLACEMENT_STARTING);
}
const RECYCLE_ABANDONED = 'recycle-abandoned';
// Whether `worker` posts CHILD_STARTED before it exits; unbounded, so a caller bounds it.
function whenStartedOrExited(worker: any): Promise<boolean> {
	return new Promise((resolve) => {
		const onMessage = (message) => {
			if (message?.type !== hdbTerms.ITC_EVENT_TYPES.CHILD_STARTED) return;
			settle(true);
		};
		const onExit = () => settle(false);
		const settle = (started: boolean) => {
			worker.off('message', onMessage);
			worker.off('exit', onExit);
			resolve(started);
		};
		worker.on('message', onMessage);
		worker.once('exit', onExit);
	});
}

function retryFailedReplacement(worker: any, error: unknown, attempt: number): void {
	const onExhausted = worker.replacementExhausted ?? (() => {});
	// threadId reads -1 once the worker has exited.
	const threadId = worker.exitedThreadId ?? worker.threadId;
	if (!replacementStillWanted(worker)) {
		harperLogger.error(`Could not start a replacement for worker thread ${threadId}; it is no longer wanted`, error);
		return;
	}
	if (worker.unexpectedRestarts + attempt + 1 >= MAX_UNEXPECTED_RESTARTS) {
		harperLogger.error(`Could not start a replacement for worker thread ${threadId}`, error);
		onExhausted(error, attempt + 1);
		return;
	}
	const delay = Math.min(threadTerminationTimeout * 2 ** attempt, MAX_REPLACEMENT_RETRY_MS);
	harperLogger.error(`Could not start a replacement for worker thread ${threadId}; retrying in ${delay}ms`, error);
	const schedule = () => setTimeout(() => startReplacementWithRetry(worker, onExhausted, attempt + 1), delay).unref();
	// A worker the failed start constructed must be gone before the next one, or two would hold the slot.
	const partial = (error as any)?.partialWorker;
	if (!partial || partial.threadId === -1) schedule();
	else partial.once('exit', schedule);
}

// Recycled or half-started workers that outlived threadTerminationTimeout; threads.recycle-stuck stands until none is left.
const stuckRecycledWorkers = new Set<any>();
function watchForExit(worker: any, stuckMessage: string): () => void {
	const notExited = setTimeout(() => {
		stuckRecycledWorkers.add(worker);
		harperLogger.status({ problem: 'threads.recycle-stuck' }).error(stuckMessage);
	}, threadTerminationTimeout).unref();
	const exited = () => {
		clearTimeout(notExited);
		if (stuckRecycledWorkers.delete(worker) && stuckRecycledWorkers.size === 0)
			harperLogger.status({ resolves: 'threads.recycle-stuck' });
	};
	worker.once('exit', exited);
	return () => {
		worker.off('exit', exited);
		exited();
	};
}
/**
 * Terminate a worker whose event loop has stopped turning over; its exit takes the crash restart. See
 * server/threads/DESIGN.md. Returns whether the recycle started.
 */
function recycleWorker(worker: any, reason: string): boolean {
	if (!canRecycleWorker(worker)) return false;
	harperLogger.warn(`Recycling worker thread ${worker.threadId}: ${reason}`);
	const threadId = worker.threadId;
	// Replaced by the crash restart once it exits, never beside it: a thread blocked in native code keeps its
	// listener, its ports and any storage locks.
	const cancelWatch = watchForExit(
		worker,
		`Recycled worker thread ${threadId} has not exited after ${threadTerminationTimeout}ms, likely blocked ` +
			`in native code; it is replaced only once it exits, and a process restart recovers it now`
	);
	worker.recycled = true;
	try {
		Promise.resolve(forceWorkerExit(worker)).catch((error) => {
			harperLogger.warn(`Terminating recycled worker thread ${threadId} failed`, error);
			if (worker.threadId === -1) return;
			worker.recycled = false;
			cancelWatch();
			worker.emit(RECYCLE_ABANDONED);
		});
	} catch (error) {
		// The terminate never began, so the worker may be picked again.
		harperLogger.warn(`Terminating recycled worker thread ${threadId} failed`, error);
		worker.recycled = false;
		cancelWatch();
		return false;
	}
	return true;
}

let workersStoppedForExit: Promise<unknown> = Promise.resolve();
/**
 * Process exit: SHUTDOWN with the exit deadline to every live worker, resolving once all have exited. Not
 * filtered by `wasShutdown`: a restart sets it before it sends SHUTDOWN, and a repeat is harmless.
 */
function stopWorkersForExit(exitDeadline: number) {
	processExitDeadline = exitDeadline;
	noteRequestsDrained = shutdownDrainRuntimeModule.trackThreadDrains<any>(
		[MAIN_THREAD, ...workers.filter((worker) => worker.name !== hdbTerms.THREAD_TYPES.JOB)],
		() => {
			allRequestsDrained.resolve();
			for (const worker of workers) {
				try {
					worker.postMessage({ type: ALL_REQUESTS_DRAINED });
				} catch {} // already gone
			}
		}
	);
	workersStoppedForExit = Promise.all([...workers].map((worker) => stopWorker(worker, exitDeadline)));
	return workersStoppedForExit;
}

const REQUESTS_DRAINED = 'requests-drained';
const ALL_REQUESTS_DRAINED = 'all-requests-drained';
const MAIN_THREAD = Symbol('main thread');
const allRequestsDrained = Promise.withResolvers<void>();
let noteRequestsDrained: (thread: any) => void = () => {};
/**
 * Process exit: reports this thread's requests as finished, and resolves once no thread has one. A request on
 * one thread can be waiting on a peer's acknowledgement that arrives over another thread's WebSocket.
 */
function whenAllRequestsDrained() {
	if (isMainThread) noteRequestsDrained(MAIN_THREAD);
	else parentPort.postMessage({ type: REQUESTS_DRAINED });
	return allRequestsDrained.promise;
}

function getProcessExitDeadline(): number | undefined {
	return processExitDeadline || undefined;
}

function whenWorkersStoppedForExit() {
	return workersStoppedForExit;
}

/**
 * Main thread: run this thread's own SHUTDOWN listeners, which no message ever reaches here (a worker gets
 * them from its parent). Only the SHUTDOWN type, each isolated, so one failing listener skips no other.
 */
function runLocalShutdownListeners(message: any) {
	for (const listener of listenersByType.get(hdbTerms.ITC_EVENT_TYPES.SHUTDOWN) ?? []) {
		try {
			listener(message, null);
		} catch (error) {
			harperLogger.error('Error in a shutdown listener', error);
		}
	}
}
function getWorkerCount() {
	return workerData ? workerData.workerCount : isMainWorker ? 1 : undefined;
}
function isEligibleBroadcastRecipient(port?: any) {
	return !port.isJobWorker;
}
function getEligibleBroadcastRecipientThreadIds() {
	const recipientThreadIds: any = new Set();
	for (const port of connectedPorts) {
		if (isEligibleBroadcastRecipient(port) && port.threadId !== undefined) {
			recipientThreadIds.add(port.threadId);
		}
	}
	return recipientThreadIds;
}
function setMainIsWorker(isWorker?: any) {
	isMainWorker = isWorker;
	threadsHaveStarted(undefined);
}
let workerCount = 1; // should be assigned when workers are created

// Every workerData key core itself produces or consumes — providers may not collide with these.
// Covers the keys startWorker spreads below plus keys read elsewhere: `noServerStart` is set by
// the embedding entry point (index.ts) and read by threadServer.js to skip startServers(); a
// provider shadowing it would wedge HTTP worker startup.
const RESERVED_WORKER_DATA_KEYS: any = [
	'addPorts',
	'addThreadIds',
	'addPortIsJobWorkers',
	'workerIndex',
	'workerCount',
	'name',
	'restartNumber',
	'processIncarnation',
	'ticketKeys',
	'databaseDropPreparations',
	'noServerStart',
	'isolatedApplication',
	'certify',
	'failClosed',
	'workerPools',
	'poolIndex',
	'__proto__', // never a legitimate payload name; spread would define it as an own property
];
const workerDataProviders: any = new Map();
/**
 * Register a provider that contributes an extra `workerData` property to every worker spawned
 * from this thread. `provider(options)` receives the startWorker options (`options.name` is the
 * thread type, e.g. 'http' or 'job') and returns the value to place at `workerData[name]`, or
 * undefined to skip that worker. Values must be structured-cloneable; a provider that throws or
 * returns a non-cloneable value is logged and skipped so it can never break a spawn.
 * Returns a function that unregisters the provider.
 */
function registerWorkerDataProvider(name?: any, provider?: any) {
	if (RESERVED_WORKER_DATA_KEYS.includes(name) || workerDataProviders.has(name)) {
		throw new Error(`workerData provider name '${name}' is already in use`);
	}
	if (typeof provider !== 'function') throw new Error('workerData provider must be a function');
	workerDataProviders.set(name, provider);
	return () => {
		if (workerDataProviders.get(name) === provider) workerDataProviders.delete(name);
	};
}
// Propagate this thread's in-process config overrides (env.setProperty — installer bootstrap or
// the unit-test harness's per-run isolation) to every worker spawned from here, so a worker's
// effective config is never silently whatever happens to be installed on disk. Worker-side replay
// is environmentManager.ts's applyInheritedConfigOverrides(), invoked from initSync(). Registered
// on every thread (not just main) so a nested worker-of-a-worker also inherits the full chain.
// setProperty() clones each value as it records it, so this provider cannot hit the log-and-skip
// path below — which for this one would mean spawning the worker on the on-disk config.
registerWorkerDataProvider('configOverrides', () => envMgr.getConfigOverrides());
registerWorkerDataProvider('fullTextRuntimeConfiguration', () => getFullTextRuntimeConfiguration(false));
registerWorkerDataProvider('monotonicClock', getMonotonicClockBuffer);
registerWorkerDataProvider('featureActivation', getFeatureActivationWorkerData);
function collectProvidedWorkerData(options?: any) {
	if (workerDataProviders.size === 0) return undefined;
	let provided;
	for (const [name, provider] of workerDataProviders) {
		try {
			const value = provider(options);
			if (value === undefined) continue;
			// Use the clone, not the original: this both pre-flights cloneability (so a bad value
			// can't break the Worker spawn) and detaches the payload from accessor-backed objects
			// or later mutation that could still throw inside new Worker(). Null prototype so a
			// provider name can never collide with Object.prototype members.
			(provided ??= Object.create(null))[name] = structuredClone(value);
		} catch (error) {
			harperLogger.error(`workerData provider '${name}' failed and will be skipped for this worker:`, error);
		}
	}
	return provided;
}
let ticketKeys;
function getTicketKeys() {
	if (ticketKeys) return ticketKeys;
	ticketKeys = isMainThread ? randomBytes(48) : workerData.ticketKeys;
	return ticketKeys;
}
// What application code sees: a dedicated worker is its application's only worker, index 0 of 1, so
// the documented partitioning idiom (`hash % server.workerCount === server.workerIndex`) covers
// everything there. Node-wide duties keep using the raw getWorkerIndex/getWorkerCount.
Object.defineProperty(server, 'workerIndex', {
	get() {
		return applicationWorkerIndex();
	},
});
Object.defineProperty(server, 'workerCount', {
	get() {
		return workerData?.isolatedApplication !== undefined ? 1 : getWorkerCount();
	},
});
if (!parentPort) {
	onMessageByType(REQUEST_THREAD_INFO, (message, worker) => {
		if (worker) sendThreadInfo(worker);
	});
	onMessageByType(REQUEST_RUNNING_ISOLATED_APPLICATIONS, (message, worker) => {
		if (worker)
			worker.postMessage({
				type: RUNNING_ISOLATED_APPLICATIONS,
				requestId: message.requestId,
				applications: workerHooks.runningApplications(),
			});
	});
	onMessageByType(RESOURCE_REPORT, (message, worker) => {
		if (worker) recordResourceReport(worker, message);
	});
	onMessageByType(OS_THREAD_ID, (message, worker) => {
		if (worker) worker.osThreadId = message.osThreadId;
	});
	onMessageByType(STUCK_WORKER_REPORT, (message) => {
		for (const threadId of message.threadIds) {
			const worker = workers.find((worker) => worker.threadId === threadId);
			if (worker) logStuckWorkerDiagnostics(worker);
		}
	});
	onMessageByType(AWAIT_PROCESS_GROUP_TERMINATION, async (message, worker) => {
		if (!worker) return;
		await (pendingProcessGroupTerminations.get(message.ownerThreadId) ?? Promise.resolve());
		worker.postMessage({ type: PROCESS_GROUP_TERMINATION_CONFIRMED, requestId: message.requestId });
	});
	onMessageByType(LISTENERS_CLOSING, (_message, worker) => worker?.emit(LISTENERS_CLOSING));
	onMessageByType(EXTEND_SHUTDOWN_DEADLINE, (message, worker) => {
		worker?.extendTerminateDeadline?.(message.deadlineMs);
	});
	onMessageByType(REQUESTS_DRAINED, (_message, worker) => noteRequestsDrained(worker));
}
// Queue messages for late listeners without replacing registrations made during cyclic imports.
for (const type of [
	hdbTerms.ITC_EVENT_TYPES.CHILD_STARTED,
	hdbTerms.ITC_EVENT_TYPES.CHILD_STARTUP_PHASE,
	hdbTerms.ITC_EVENT_TYPES.SCHEMA,
	hdbTerms.ITC_EVENT_TYPES.COMPONENT_STATUS_REQUEST,
	hdbTerms.ITC_EVENT_TYPES.RESOURCE_OPENAPI_REQUEST,
	hdbTerms.ITC_EVENT_TYPES.RESOURCE_OPENAPI_RESPONSE,
	hdbTerms.ITC_EVENT_TYPES.MIDDLEWARE_CHAINS_REQUEST,
	hdbTerms.ITC_EVENT_TYPES.MIDDLEWARE_CHAINS_RESPONSE,
	hdbTerms.ITC_EVENT_TYPES.DRAIN_MQTT_WILLS,
	hdbTerms.ITC_EVENT_TYPES.OPERATION_REGISTERED,
	hdbTerms.ITC_EVENT_TYPES.OPERATION_EXECUTE_REQUEST,
	hdbTerms.ITC_EVENT_TYPES.OPERATION_EXECUTE_RESPONSE,
]) {
	if (!listenersByType.has(type)) listenersByType.set(type, null);
}
// These request/response functions register their own one-shot parentPort listener per
// call rather than going through onMessageByType, so without this, every reply would also reach
// addPort's permanent dispatcher as an "unregistered" type: notifyMessageListeners would warn and
// queue each one in messagesQueuedByType forever, and a lock-wait polls every 50ms.
listenersByType.set(THREAD_INFO, null);
listenersByType.set(RUNNING_ISOLATED_APPLICATIONS, null);
listenersByType.set(PROCESS_GROUP_TERMINATION_CONFIRMED, null);
listenersByType.set(hdbTerms.ITC_EVENT_TYPES.CHILD_COMPONENT_VERDICT, null);
listenersByType.set(hdbTerms.ITC_EVENT_TYPES.CHILD_ADMITTED, null);
listenersByType.set(hdbTerms.ITC_EVENT_TYPES.CERTIFICATION_RESPONSE, null);
listenersByType.set(hdbTerms.ITC_EVENT_TYPES.MAIN_THREAD_RESPONSE, null);

/*
 * Release certification (main thread). While a release is registered here, every HTTP worker started that places it
 * — a restart's replacement, a crash restart, a dedicated start — is held before it binds a listener. The first held
 * worker to report decides the release; the rest wait for that decision. components/DESIGN.md has the protocol.
 */
const certifications = new Map();
// A completed certification stays answerable until its requester releases it: a fast refusal can end the rollout
// before the deploy that requested it reads the decision. Keyed by release, since a later release of the component can
// complete before then too.
const settledCertifications = new Map();
const settledKey = (component, deploymentId) => `${component}\u0000${deploymentId}`;
const heldStarts = new Set<any>();
const failClosedInMemory = new Map();
let certificationHandler;
const REQUESTER_RELEASE_TIMEOUT_MS = 10000;
let canaryVerdictTimeoutOverride;

function canaryVerdictTimeoutMs() {
	return canaryVerdictTimeoutOverride ?? Math.max(threadTerminationTimeout * 2, 60000);
}

/** Test seam: the replacement backstop is at least a minute, too long to wait out in a unit test. */
function setCanaryVerdictTimeout(timeoutMs) {
	canaryVerdictTimeoutOverride = timeoutMs;
}

let rootComponentsReload;
/** Test seam: what a restart reloads on main before it replaces a worker, which a unit test has no tree for. */
function setRootComponentsReload(reload) {
	rootComponentsReload = reload;
}

/** components/canaryRollout.ts: durable decisions, the restore, and resolving a registration whose requester died. */
function setCertificationHandler(handler) {
	certificationHandler = handler;
}

function placesCertification(certification, workerOrOptions) {
	return certification.isolated
		? workerOrOptions.application === certification.component
		: !workerOrOptions.application;
}

function openCertificationsPlacedBy(workerOrOptions) {
	if (!isMainThread || workerOrOptions.name !== hdbTerms.THREAD_TYPES.HTTP) return [];
	const placed = [];
	for (const certification of certifications.values()) {
		if (!certification.decision && placesCertification(certification, workerOrOptions)) placed.push(certification);
	}
	return placed;
}

function findCertification(component, deploymentId) {
	const certification = certifications.get(component);
	if (certification?.deploymentId === deploymentId) return certification;
	return settledCertifications.get(settledKey(component, deploymentId));
}

function armCertification({ component, deploymentId, isolated, scope, requesterThreadId }) {
	const existing = certifications.get(component);
	if (existing) return { armed: false, reason: existing.deploymentId === deploymentId ? 'in-flight' : 'busy' };
	// Its last decision is still being read: arming it again would answer that reader, and take its release, instead.
	if (settledCertifications.has(settledKey(component, deploymentId))) return { armed: false, reason: 'in-flight' };
	const certification = { component, deploymentId, isolated: Boolean(isolated), scope, requesterThreadId };
	const placed = workers.some(
		(worker) =>
			worker.name === hdbTerms.THREAD_TYPES.HTTP && !worker.wasShutdown && placesCertification(certification, worker)
	);
	// An isolated application with no worker yet gets one from its rollout's reconcile, held as the canary.
	if (!placed && !(certification.isolated && workerHooks.reconcile)) return { armed: false, reason: 'unavailable' };
	// A worker already loading was not held for this release, and its load can still reach the release once it goes
	// live; it reports before it binds, and a report that comes after the commit is refused.
	for (const worker of workers) {
		if (
			worker.name === hdbTerms.THREAD_TYPES.HTTP &&
			!worker.loadReported &&
			placesCertification(certification, worker)
		) {
			(worker.loadingAcross ??= new Set()).add(certification);
		}
	}
	Object.assign(certification, {
		phase: 'armed',
		unarmed: Promise.withResolvers(),
		decided: Promise.withResolvers(),
		rolledOut: Promise.withResolvers(),
		released: Promise.withResolvers(),
		// Other deploys of the release, activating it while its decision is open: each reads that decision too.
		joiners: new Map(),
		mainJoiners: 0,
		deferredStarts: [],
		progress: new Set(),
	});
	certifications.set(component, certification);
	return { armed: true };
}

async function commitCertification(component, deploymentId) {
	const certification = findCertification(component, deploymentId);
	if (!certification || certification.phase !== 'armed') return false;
	certification.phase = 'committed';
	// Every thread that has loaded its components stops watching this one until the rollout ends: the release on disk
	// is not theirs to pick up while its canary decides, and a refused one is put back under them. Each has paused
	// before this answers, so before the requester's own deploy bracket closes.
	certification.watchersPaused = await pauseWatchersOf(component);
	certification.unarmed.resolve();
	// A release goes live in place of the refused one, or that release is being certified again.
	failClosedInMemory.delete(component);
	settleHeldStarts();
	const onProgress = (untilMs) => {
		for (const listener of certification.progress) listener(untilMs);
	};
	restartWorkers(hdbTerms.THREAD_TYPES.HTTP, undefined, true, onProgress, certification.scope, certification).then(
		(outcome) => completeCertification(certification, outcome),
		(error) => completeCertification(certification, { error })
	);
	return true;
}

function withdrawCertification(component, deploymentId) {
	const certification = findCertification(component, deploymentId);
	// A committed release is live: dropping its registration would leave its rollout replacing workers unchecked.
	if (!certification || certification.phase !== 'armed') return false;
	certifications.delete(component);
	certification.unarmed.resolve();
	certification.decision ??= { status: 'withdrawn' };
	certification.decided.resolve(certification.decision);
	certification.rolledOut.resolve(undefined);
	settleHeldStarts();
	startDeferredStarts(certification);
	return true;
}

async function completeCertification(certification, outcome) {
	if (!certification.decision && !outcome?.declined) {
		// Replacing nothing is not a verdict: a start held back for the release is its canary, as is one still loading.
		if (!certification.canary && !processShuttingDown) startDeferredStarts(certification);
		if (certification.canary) await certification.decided.promise;
	}
	// A decision already under way stands, even at shutdown: closing before it records would remove its record.
	if (certification.deciding && !certification.decision) await certification.decided.promise;
	if (!certification.decision) {
		const decision =
			outcome?.declined || outcome?.error
				? {
						status: 'interrupted',
						reason: outcome.error ? errorMessageOf(outcome.error) : 'the process is shutting down',
					}
				: { status: 'uncertified', reason: 'no replaced worker loaded it' };
		await decideCertification(certification, decision);
	}
	try {
		await certificationHandler?.complete?.(certification);
	} catch (error) {
		harperLogger.error(
			`Could not close the certification of ${certification.component}; until its record in deployment ` +
				`${certification.deploymentId} is removed, or Harper restarts, this node refuses other deploys of it`,
			error
		);
	}
	// Still registered, so no other release of it arms, until its slot is gone.
	await certification.withdrawn;
	if (certifications.get(certification.component) === certification) certifications.delete(certification.component);
	if (stillRead(certification)) {
		settledCertifications.set(settledKey(certification.component, certification.deploymentId), certification);
	}
	if (certification.watchersPaused) resumeWatchersOf(certification.component, certification.watchersPaused);
	certification.rolledOut.resolve(outcome);
	startDeferredStarts(certification);
}

/** A start made while a release is armed loaded a tree that release's verdict cannot rest on. */
async function untilNoCertificationArmed() {
	for (;;) {
		const armed = [...certifications.values()].find((pending) => pending.phase === 'armed');
		if (!armed) return;
		await armed.unarmed.promise;
	}
}

/** A deploy bracket of main's own (components/deployLifecycle.ts) over a complete tree: it holds watchers, not loads. */
function pauseWatchersOf(component) {
	return loadRuntimeModule('components/deployLifecycle').broadcastDeployStart(component, { watchersOnly: true });
}

function resumeWatchersOf(component, bracket) {
	loadRuntimeModule('components/deployLifecycle').broadcastDeployEnd(component, bracket);
}

function errorMessageOf(error) {
	return error?.message ?? String(error);
}

function verdictDecision(certification, components) {
	const entry = components?.find?.((candidate) => candidate?.component === certification.component);
	if (!entry) return { status: 'rejected', reason: `the canary reported nothing for ${certification.component}` };
	if (
		entry.loadedDeploymentId !== certification.deploymentId ||
		entry.reportedDeploymentId !== certification.deploymentId
	) {
		return {
			status: 'rejected',
			reason: `the canary loaded release ${entry.loadedDeploymentId ?? 'none'} rather than ${certification.deploymentId}`,
		};
	}
	if (entry.outcome === 'failed') {
		const failures = Array.isArray(entry.failures) ? entry.failures : [];
		return {
			status: 'rejected',
			reason: failures.map((failure) => `${failure.key}: ${failure.message}`).join('; ') || 'its load failed',
			failures,
		};
	}
	if (entry.outcome === 'loaded') return { status: 'certified' };
	return {
		status: 'uncertified',
		reason: entry.outcome === 'skipped' ? 'its load was skipped' : 'the canary did not load it',
	};
}

async function decideCertification(certification, decision, canary?: any) {
	if (certification.decision || certification.deciding) return;
	certification.deciding = true;
	certification.refusing = refusesRelease(decision);
	if (certification.refusing) await stopHeldStartsOf(certification, canary);
	let settled = await recordDecision(certification, decision);
	if (settled.status === 'certified' && settled.recordError) {
		// A certification this node could not make durable is none: its record still reads undecided, and the next boot
		// would put the predecessor back under a release that had gone on serving.
		await stopHeldStartsOf(certification);
		certification.refusing = true;
		settled = await recordDecision(certification, {
			status: 'interrupted',
			reason: `its certification could not be recorded: ${settled.recordError}`,
		});
	}
	// Queued before the decision is read, so any later reconcile runs after it; awaited by the rollout's close, not here,
	// since a worker it stops may be the requester, whose deploy answers only once it reads the decision.
	if (leavesNothingToLoad(certification, certification.component, settled)) {
		certification.withdrawn = withdrawRefusedSlot(certification);
	}
	certification.decision = settled;
	certification.decided.resolve(settled);
	settleHeldStarts();
	startDeferredStarts(certification);
}

/** Every held start loading a release about to be refused stops first, so no restore runs under one still holding it. */
function stopHeldStartsOf(certification, canary?: any) {
	const stopping = [...heldStarts].filter((held) => held.gated.includes(certification));
	if (canary && heldStarts.has(canary) && !stopping.includes(canary)) stopping.push(canary);
	return Promise.all(stopping.map((held) => stopHeldStart(held, certification)));
}

async function recordDecision(certification, decision) {
	try {
		return (await certificationHandler?.decide?.(certification, decision)) ?? decision;
	} catch (error) {
		harperLogger.error(`Could not record the certification decision for ${certification.component}`, error);
		if (refusesRelease(decision)) {
			failClosedInMemory.set(certification.component, {
				deploymentId: certification.deploymentId,
				reason: decision.reason,
			});
		}
		return { ...decision, recordError: errorMessageOf(error) };
	}
}

function deferStartBehindCertification(options, start) {
	for (const certification of openCertificationsPlacedBy(options)) {
		if (certification.phase === 'armed' || (certification.canary && !certification.decision)) {
			certification.deferredStarts.push({ application: options.application, start });
			return true;
		}
	}
	return false;
}

function startDeferredStarts(certification) {
	const starts = certification.deferredStarts.splice(0);
	for (const { application, start } of starts) {
		if (processShuttingDown) return;
		if (leavesNothingToLoad(certification, application)) continue;
		try {
			start();
		} catch (error) {
			harperLogger.error('Could not start a worker held back for a release certification', error);
		}
	}
}

/** An isolated application whose refused release stays live: its dedicated worker would load nothing. */
function leavesNothingToLoad(certification, application, decision = certification.decision) {
	const { component, deploymentId } = certification;
	if (!certification.isolated || application !== component || !decision || !refusesRelease(decision)) return false;
	return decision.failedClosed === true || failClosedInMemory.get(component)?.deploymentId === deploymentId;
}

/** Its dedicated slot is withdrawn and any worker still in it stopped, so no worker or mirror outlives the refusal. */
async function withdrawRefusedSlot(certification) {
	try {
		await workerHooks.reconcile?.(certification.component, true);
	} catch (error) {
		harperLogger.error(`Could not withdraw the dedicated worker slot of ${certification.component}`, error);
	}
}

function heldRequests(gated, checks) {
	const requests = gated.map(({ component, deploymentId }) => ({ component, deploymentId }));
	for (const check of checks ?? []) {
		if (!requests.some((request) => request.component === check.component)) requests.push(check);
	}
	return requests.length ? requests : undefined;
}

function holdStart(worker, gated, startOptions) {
	const held: any = {
		worker,
		gated,
		checks: startOptions.check ?? [],
		admission: startOptions.admission,
		managed: Boolean(startOptions.managed),
		// Booted before the release could have gone live, so its load says nothing about it.
		startedWhileArmed: new Set(gated.filter((certification) => certification.phase === 'armed')),
		components: undefined,
		settled: false,
		timer: undefined,
	};
	// The first committed start is the canary from the moment it boots, so a crash restart waits behind it and an
	// exit before any verdict still decides.
	for (const certification of gated) {
		if (certification.phase === 'committed' && !certification.canary) certification.canary = worker;
	}
	heldStarts.add(held);
	const onMessage = (message) => {
		if (message?.type !== hdbTerms.ITC_EVENT_TYPES.CHILD_COMPONENT_VERDICT || held.components) return;
		recordLoadedApplications(worker, message);
		held.components = Array.isArray(message.components) ? message.components : [];
		held.loadedAcross = loadedAcrossRelease(worker);
		clearTimeout(held.timer);
		settleHeldStart(held);
	};
	worker.on('message', onMessage);
	worker.once('exit', () => {
		clearTimeout(held.timer);
		worker.off('message', onMessage);
		heldStarts.delete(held);
		if (held.settled) return;
		held.settled = true;
		for (const certification of held.gated) {
			if (certification.canary === worker && !certification.decision) {
				void decideCertification(certification, {
					status: 'rejected',
					reason: 'the canary exited before it reported',
				});
			}
		}
	});
	held.timer = setTimeout(() => {
		if (held.components || held.settled) return;
		const reason = `the canary did not report within ${canaryVerdictTimeoutMs()}ms`;
		held.silence = reason;
		let canaryFor = false;
		for (const certification of held.gated) {
			if (
				certification.decision ||
				certification.deciding ||
				held.startedWhileArmed.has(certification) ||
				(certification.canary && certification.canary !== worker)
			)
				continue;
			certification.canary = worker;
			canaryFor = true;
			void decideCertification(certification, { status: 'rejected', reason }, held);
		}
		// Not admitted without a report, whichever decision it waited on: nothing else would end it.
		if (!canaryFor) {
			harperLogger.warn(
				`Not admitting worker ${worker.threadId}: it did not report its load within ${canaryVerdictTimeoutMs()}ms`
			);
			void stopHeldStart(held);
		}
	}, canaryVerdictTimeoutMs()).unref();
	return held;
}

function settleHeldStarts() {
	for (const held of heldStarts) settleHeldStart(held);
}

function settleHeldStart(held) {
	if (held.settled || !held.components) return;
	const open = held.gated.filter((certification) => certifications.get(certification.component) === certification);
	if (open.some((certification) => certification.phase === 'armed')) return;
	for (const certification of open) {
		if (certification.decision || certification.deciding || held.startedWhileArmed.has(certification)) continue;
		if (certification.canary && certification.canary !== held.worker) continue;
		certification.canary = held.worker;
		const decision = verdictDecision(certification, held.components);
		void decideCertification(certification, decision, decision.status === 'rejected' ? held : undefined);
	}
	if (held.gated.some((certification) => !certification.decision)) return;
	held.settled = true;
	const refusal = admissionRefusal(held) ?? held.loadedAcross;
	if (refusal) {
		harperLogger.warn(`Not admitting worker ${held.worker.threadId}: ${refusal}`);
		if (refusal === held.loadedAcross) held.worker.loadedAcrossRelease = true;
		void stopHeldStart(held);
		return;
	}
	Promise.resolve()
		.then(() => held.admission?.())
		.then(
			() => admitWorker(held.worker),
			(error) => {
				harperLogger.error(`Could not admit worker ${held.worker.threadId}`, error);
				return stopHeldStart(held);
			}
		)
		.catch(() => {});
}

/**
 * Why a worker that reports its load now must not bind: it was already loading when a release placed on it was armed,
 * and that release went live before the load ended, so the load may hold it without any gate having checked it.
 */
function loadedAcrossRelease(worker) {
	worker.loadReported = true;
	const loadingAcross = worker.loadingAcross;
	worker.loadingAcross = undefined;
	for (const certification of loadingAcross ?? []) {
		if (certification.phase !== 'committed') continue;
		return (
			`it was already loading when release ${certification.deploymentId} of ${certification.component} went live, ` +
			'and may have loaded it unchecked'
		);
	}
	return undefined;
}

/** A worker held for nothing reports its load too, before it binds, and is admitted unless that load crossed a release. */
function admitOnReport(worker, startOptions) {
	const onMessage = (message) => {
		if (message?.type !== hdbTerms.ITC_EVENT_TYPES.CHILD_COMPONENT_VERDICT) return;
		worker.off('message', onMessage);
		recordLoadedApplications(worker, message);
		const refusal = loadedAcrossRelease(worker);
		if (!refusal) {
			admitWorker(worker);
			return;
		}
		harperLogger.warn(`Not admitting worker ${worker.threadId}: ${refusal}`);
		worker.loadedAcrossRelease = true;
		void stopWorker(worker);
		// A restart replaces its own start; anything else is started again, now held for what went live.
		if (!startOptions.managed && !processShuttingDown) {
			const start = () => worker.startCopy();
			if (!deferStartBehindCertification(worker, start)) start();
		}
	};
	worker.on('message', onMessage);
	worker.once('exit', () => worker.off('message', onMessage));
}

/** Rejected, or interrupted before a canary decided: either way the release is put back, and nothing runs it. */
function refusesRelease(decision) {
	return decision.status === 'rejected' || decision.status === 'interrupted';
}

function admissionRefusal(held) {
	const entryFor = (component) => held.components.find((candidate) => candidate?.component === component);
	for (const certification of held.gated) {
		if (certification.decision.status === 'withdrawn') continue;
		if (refusesRelease(certification.decision)) {
			return `it loaded ${certification.component}, whose release was not certified`;
		}
		const entry = entryFor(certification.component);
		if (entry?.loadedDeploymentId !== certification.deploymentId) {
			return `it loaded a different release of ${certification.component} than the one certified`;
		}
		// The canary's load certified the release, not this worker's own load of it.
		if (certification.decision.status === 'certified' && entry.outcome !== 'loaded') return loadFailure(entry);
	}
	for (const check of held.checks) {
		const entry = entryFor(check.component);
		if (entry?.outcome !== 'loaded' || entry.loadedDeploymentId !== check.deploymentId) {
			return loadFailure(entry, check.component);
		}
	}
	return undefined;
}

function loadFailure(entry, component = entry.component) {
	return `${component} did not load: ${
		entry?.failures?.map((failure) => failure.message).join('; ') || entry?.outcome || 'no verdict'
	}`;
}

function stopHeldStart(held, refused?: any) {
	if (held.stopping) return held.stopping;
	held.settled = true;
	held.worker.stoppedByGate = true;
	const stopping = (held.stopping = stopWorker(held.worker));
	// Settled, its exit decides nothing, so a release it is still the canary of is decided here rather than left waiting.
	for (const certification of held.gated) {
		if (certification.canary !== held.worker || certification.decision || certification.deciding) continue;
		void decideCertification(certification, stoppedCanaryDecision(held, certification, refused));
	}
	// A restart keeps the worker a managed start would have replaced; nothing else restarts an unmanaged one. Its copy
	// starts once the decision is made, so it loads whatever release that leaves live.
	if (!held.managed && !processShuttingDown) {
		const start = () => held.worker.startCopy();
		if (!deferStartBehindCertification(held.worker, start)) start();
	}
	return stopping;
}

/** What a canary that is being stopped says of a release: its report or its silence, and only failing both, nothing. */
function stoppedCanaryDecision(held, certification, refused) {
	if (held.silence) return { status: 'rejected', reason: held.silence };
	if (held.components && !held.startedWhileArmed.has(certification)) {
		return verdictDecision(certification, held.components);
	}
	return {
		status: 'interrupted',
		reason: refused
			? `its canary was stopped when release ${refused.deploymentId} of ${refused.component}, which it also loaded, was refused`
			: 'its canary was stopped before it reported',
	};
}

function certificationDecision(component, deploymentId) {
	const certification = findCertification(component, deploymentId);
	return certification ? certification.decided.promise : Promise.resolve(undefined);
}

function certificationRollout(component, deploymentId, onProgress) {
	const certification = findCertification(component, deploymentId);
	if (!certification) return Promise.resolve(undefined);
	if (onProgress) certification.progress.add(onProgress);
	return certification.rolledOut.promise.finally(() => certification.progress.delete(onProgress));
}

function releaseCertificationRequester(component, deploymentId) {
	const certification = findCertification(component, deploymentId);
	if (!certification) return;
	certification.requesterReleased = true;
	certification.released.resolve();
	forgetIfUnread(certification);
	noteAnswered();
}

let answered = Promise.withResolvers<void>();
/** A deploy stopped answering: it released, left, or its worker exited. */
function noteAnswered() {
	answered.resolve();
	answered = Promise.withResolvers<void>();
}

/**
 * A worker's joiner is answering a deploy as its requester is; main's counts only toward keeping the decision. Joins
 * are counted per thread, since one worker can run two such deploys at once.
 */
function joinCertification(component, deploymentId, threadId) {
	const certification = findCertification(component, deploymentId);
	if (!certification) return false;
	if (threadId === undefined) certification.mainJoiners++;
	else certification.joiners.set(threadId, (certification.joiners.get(threadId) ?? 0) + 1);
	return true;
}

function leaveCertification(component, deploymentId, threadId) {
	const certification = findCertification(component, deploymentId);
	if (!certification) return;
	if (threadId === undefined) {
		certification.mainJoiners = Math.max(0, certification.mainJoiners - 1);
	} else {
		const joins = (certification.joiners.get(threadId) ?? 0) - 1;
		if (joins > 0) certification.joiners.set(threadId, joins);
		else certification.joiners.delete(threadId);
	}
	forgetIfUnread(certification);
	noteAnswered();
}

/**
 * Its requesting worker is being retired before the release could be decided, as when that release's own rollout
 * queues behind the restart retiring it. Deciding it interrupted restores as a refusal does, so the deploy answers with
 * that rather than being cut off.
 */
function interruptCertification(component, deploymentId, threadId) {
	const certification = certifications.get(component);
	if (certification?.deploymentId !== deploymentId || certification.phase !== 'committed') return false;
	if (certification.decision || certification.deciding || certification.requesterThreadId !== threadId) return false;
	void decideCertification(certification, {
		status: 'interrupted',
		reason: 'its requesting worker was retired before its canary could decide',
	});
	return true;
}

function stillRead(certification) {
	return (
		!(certification.requesterReleased || certification.requesterExited) ||
		certification.joiners.size > 0 ||
		certification.mainJoiners > 0
	);
}

function forgetIfUnread(certification) {
	const key = settledKey(certification.component, certification.deploymentId);
	if (settledCertifications.get(key) === certification && !stillRead(certification)) settledCertifications.delete(key);
}

/** Releases main refused in memory, because the record of their refusal could not be written: component → refusal. */
function failedClosedInMemory() {
	return new Map(failClosedInMemory);
}

function failClosedComponentsPlacedBy(options) {
	if (!isMainThread || options.name !== hdbTerms.THREAD_TYPES.HTTP || failClosedInMemory.size === 0) return undefined;
	const failClosed = {};
	for (const [component, refusal] of failClosedInMemory) failClosed[component] = refusal;
	return failClosed;
}

const CERTIFICATION_ACTIONS = {
	arm: (payload, requesterThreadId) =>
		armCertification({ ...payload, requesterThreadId: payload.requesterThreadId ?? requesterThreadId }),
	commit: ({ component, deploymentId }) => commitCertification(component, deploymentId),
	withdraw: ({ component, deploymentId }) => withdrawCertification(component, deploymentId),
	decision: ({ component, deploymentId }) => certificationDecision(component, deploymentId),
	release: ({ component, deploymentId }) => releaseCertificationRequester(component, deploymentId),
	join: ({ component, deploymentId }, threadId) => joinCertification(component, deploymentId, threadId),
	leave: ({ component, deploymentId }, threadId) => leaveCertification(component, deploymentId, threadId),
	interrupt: ({ component, deploymentId }, threadId) => interruptCertification(component, deploymentId, threadId),
	// Whether a preparation must wait for this release where its record cannot say: its refusal's restore must not.
	open: ({ component, deploymentId }) => {
		const certification = certifications.get(component);
		return certification?.deploymentId === deploymentId && !certification.refusing;
	},
};

let nextCertificationRequestId = 0;
/** Works on every thread: main answers directly, a worker asks main over its port. */
function certificationRequest(action, payload) {
	if (isMainThread) {
		return Promise.resolve().then(() => CERTIFICATION_ACTIONS[action](payload, undefined));
	}
	return new Promise((resolve, reject) => {
		const requestId = ++nextCertificationRequestId;
		const onMessage = (message) => {
			if (message?.type !== hdbTerms.ITC_EVENT_TYPES.CERTIFICATION_RESPONSE || message.requestId !== requestId) return;
			parentPort.off('message', onMessage);
			if (message.error) reject(new Error(message.error));
			else resolve(message.result);
		};
		parentPort.on('message', onMessage);
		try {
			parentPort.postMessage({ type: hdbTerms.ITC_EVENT_TYPES.CERTIFICATION_REQUEST, requestId, action, payload });
		} catch (error) {
			parentPort.off('message', onMessage);
			reject(error);
		}
	});
}

let nextMainThreadRequestId = 0;
/**
 * A worker asks main to do `type` for it and waits for the answer, matched by id. Main finishes the work whether or not
 * the asker is still waiting; `timeoutMs` only bounds the wait.
 */
function requestFromMainThread(type, payload, timeoutMs) {
	return new Promise((resolve, reject) => {
		const requestId = ++nextMainThreadRequestId;
		const settle = () => {
			clearTimeout(timer);
			parentPort.off('message', onMessage);
		};
		const onMessage = (message) => {
			if (message?.type !== hdbTerms.ITC_EVENT_TYPES.MAIN_THREAD_RESPONSE || message.requestId !== requestId) return;
			settle();
			if (message.error) {
				const { message: text, ...identity } = message.error;
				reject(Object.assign(new Error(text), identity));
			} else resolve(message.result);
		};
		const timer = setTimeout(() => {
			settle();
			reject(new Error(`The main thread did not answer ${type} within ${timeoutMs}ms; it may still complete it`));
		}, timeoutMs);
		parentPort.on('message', onMessage);
		try {
			parentPort.postMessage({ type, requestId, payload });
		} catch (error) {
			settle();
			reject(error);
		}
	});
}

/**
 * Main answers `type` from workers with `handler(payload, worker, answerEarly)`: what it resolves to, or what it passed
 * `answerEarly` first, for an asker the work is about to stop. An asker that is gone gets nothing.
 */
function answerMainThreadRequests(type, handler) {
	onMessageByType(type, (message, port) => {
		let answered = false;
		const answer = (reply) => {
			if (answered) return;
			answered = true;
			try {
				port?.postMessage({
					type: hdbTerms.ITC_EVENT_TYPES.MAIN_THREAD_RESPONSE,
					requestId: message.requestId,
					...reply,
				});
			} catch {
				// the asker exited
			}
		};
		Promise.resolve()
			.then(() => handler(message.payload ?? {}, port, (result) => answer({ result })))
			.then(
				(result) => answer({ result }),
				(error) =>
					answer({
						error: {
							message: typeof error?.http_resp_msg === 'string' ? error.http_resp_msg : errorMessageOf(error),
							statusCode: error?.statusCode,
							errorName: error?.constructor?.name,
							code: error?.code,
						},
					})
			);
	});
}

function registerCertificationRequests() {
	onMessageByType(hdbTerms.ITC_EVENT_TYPES.CERTIFICATION_REQUEST, (message, port) => {
		const respond = (reply) => {
			try {
				port?.postMessage({
					type: hdbTerms.ITC_EVENT_TYPES.CERTIFICATION_RESPONSE,
					requestId: message.requestId,
					...reply,
				});
			} catch {
				// the requester is gone; main owns the certification regardless
			}
		};
		const handle = CERTIFICATION_ACTIONS[message.action];
		if (!handle) return respond({ error: `Unknown certification action ${message.action}` });
		Promise.resolve()
			.then(() => handle(message.payload ?? {}, port?.threadId))
			.then(
				(result) => respond({ result }),
				(error) => respond({ error: errorMessageOf(error) })
			);
	});
	onThreadExit((threadId) => {
		for (const registry of [certifications, settledCertifications]) {
			for (const certification of [...registry.values()]) {
				if (certification.requesterThreadId === threadId) {
					certification.requesterExited = true;
					certification.released.resolve();
				}
				certification.joiners.delete(threadId);
				forgetIfUnread(certification);
			}
		}
		noteAnswered();
		for (const certification of certifications.values()) {
			if (certification.phase !== 'armed' || certification.requesterThreadId !== threadId) continue;
			Promise.resolve(certificationHandler?.resolveArmed?.(certification))
				.then((resolution) => {
					if (resolution === 'committed') void commitCertification(certification.component, certification.deploymentId);
					else withdrawCertification(certification.component, certification.deploymentId);
				})
				.catch((error) => {
					// Whether the swap happened is unknown, so the release is treated as live: a canary loading the
					// previous release instead rejects on its generation, and the restore finds that one live.
					harperLogger.error(`Could not resolve the certification of ${certification.component}`, error);
					void commitCertification(certification.component, certification.deploymentId);
				});
		}
	});
}

function startWorker(path?: any, options: any = {}, startOptions: any = {}) {
	if (processShuttingDown) {
		const error: any = new Error('Cannot start a worker while the Harper process is shutting down');
		error.code = 'ERR_HARPER_PROCESS_SHUTTING_DOWN';
		throw error;
	}
	applyConfiguredV8Flags();
	// Take a percentage of total memory to determine the max memory for each thread. The percentage is based
	// on the thread count. Generally, it is unrealistic to efficiently use the majority of total memory for a single
	// NodeJS worker since it would lead to massive swap space usage with other processes and there is significant
	// amount of total memory that is and must be used for disk (heavily used by LMDB).
	// Examples of how much we specify as the maximum memory (for old space):
	// 1 thread: 80% of total memory
	// 4 threads: 50% of total memory per thread
	// 16 threads: 20% of total memory per thread
	// 64 threads: 11% of total memory per thread
	// (and then limit to their license limit, if they have one)
	let availableMemory = process.constrainedMemory?.() || totalmem(); // used constrained memory if it is available
	// and lower than total memory
	availableMemory = Math.min(availableMemory, totalmem(), 20000 * MB);
	const maxOldMemory =
		resolveThreadHeapMemoryMb(envMgr.get(hdbTerms.CONFIG_PARAMS.THREADS_MAXHEAPMEMORY)) ??
		Math.max(Math.floor(availableMemory / MB / (10 + (options.heapShareCount || options.threadCount || 1) / 4)), 512);
	// Max young memory space (semi-space for scavenger) is 1/128 of max memory (limited to 16-64). For most of our m5
	// machines this will be 64MB (less for t3's). This is based on recommendations from:
	// https://www.alibabacloud.com/blog/node-js-application-troubleshooting-manual---comprehensive-gc-problems-and-optimization594965
	// https://github.com/nodejs/node/issues/42511
	// https://plaid.com/blog/how-we-parallelized-our-node-service-by-30x/
	const maxYoungMemory = Math.min(Math.max(maxOldMemory >> 6, 16), 64);

	const channelsToConnect: any = [];
	const portsToSend: any = [];
	for (let existingPort of connectedPorts) {
		const channel: any = new MessageChannel();
		channel.existingPort = existingPort;
		channelsToConnect.push(channel);
		portsToSend.push(channel.port2);
	}

	if (!extname(path)) path += '.js';

	const isBun = typeof globalThis.Bun !== 'undefined';
	const execArgv = isBun
		? []
		: [
				// first: --require modules run in order and before every --import, so the guard precedes the preloads below
				...nativeAddonGuardExecArgv(),
				'--experimental-vm-modules', // used for giving applications their own top level scope
				'--disable-warning=ExperimentalWarning', // yeah, yeah, we know it is experimental
				'--expose-internals', // expose Node.js internal utils so jsLoader can use `decorateErrorStack()`
			];
	// an explicit execArgv replaces inheritance, so `node --enable-source-maps` would not reach workers otherwise
	if (!isBun && process.sourceMapsEnabled) execArgv.push('--enable-source-maps');
	if (!isBun && RUNTIME_FILE_EXT === '.ts') execArgv.push('--conditions=typestrip');
	if (!isBun && envMgr.get(hdbTerms.CONFIG_PARAMS.THREADS_HEAPSNAPSHOTNEARLIMIT))
		execArgv.push('--heapsnapshot-near-heap-limit=1');
	// Preload configured modules (e.g. an APM agent like dd-trace) before the worker's entry
	// script so they can instrument all subsequent Harper and app module loads. Resolved once
	// (config and installed components are fixed for the process lifetime). `threads.preload`
	// uses --import (ESM/loader-hook registration, e.g. dd-trace/register.js — the entry that
	// instruments worker threads); `threads.preloadRequire` uses --require for CJS agents that
	// document that path (e.g. dd-trace/init, Dynatrace OneAgent). --import is URL-based, so
	// resolved paths are passed as file URLs. Not supported under Bun, which does not use
	// execArgv here. Safe mode also omits preloads because they are configured code,
	// which safe mode must not resolve or execute.
	const isSafeMode =
		process.env.HARPER_SAFE_MODE && process.env.HARPER_SAFE_MODE !== 'false' && process.env.HARPER_SAFE_MODE !== '0';
	if (!isBun && !isSafeMode) {
		for (const importPath of getImportModules()) execArgv.push('--import', pathToFileURL(importPath).href);
		for (const requirePath of getRequireModules()) execArgv.push('--require', requirePath);
	}

	// Only a start that declares the serving topology may write it; see DESIGN.md on the two workerCounts.
	if (typeof options.threadCount === 'number') workerCount = options.threadCount;

	const gated = openCertificationsPlacedBy(options);
	const certify = heldRequests(gated, startOptions.check);
	const worker: any = new Worker(isAbsolute(path) ? path : join(PACKAGE_ROOT, path), {
		resourceLimits: {
			maxOldGenerationSizeMb: maxOldMemory,
			maxYoungGenerationSizeMb: maxYoungMemory,
		},
		execArgv,
		argv: process.argv.slice(2),
		// pass these in synchronously to the worker so it has them on startup:
		workerData: {
			...collectProvidedWorkerData(options),
			addPorts: portsToSend,
			addThreadIds: channelsToConnect.map((channel) => channel.existingPort.threadId),
			addPortIsJobWorkers: channelsToConnect.map((channel) => channel.existingPort.isJobWorker === true),
			workerIndex: options.workerIndex,
			workerCount: options.threadCount,
			name: options.name,
			isolatedApplication: options.application,
			workerPools: activeWorkerPools().filter((type) => !isWorkerPoolPending(type)),
			pendingWorkerPools: pendingWorkerPools(),
			poolIndex: options.poolIndex,
			restartNumber: restartNumber,
			processIncarnation: processIncarnation,
			ticketKeys: getTicketKeys(),
			databaseDropPreparations: databaseDropPreparationSnapshot(),
			certify,
			// Main answers its load report, held or not, so it waits to be admitted before it binds.
			reportsLoad: options.name === hdbTerms.THREAD_TYPES.HTTP,
			failClosed: failClosedComponentsPlacedBy(options),
		},
		transferList: portsToSend,
		...options,
		env: compileCacheWorkerEnv(options.env),
	});
	try {
		worker.startedAt = Date.now();
		worker.on('error', (error) => {
			// log errors, and it also important that we catch errors so we can recover if a thread dies (in a recoverable
			// way)
			harperLogger.status({ problem: 'threads.worker-error', expires: 120 });
			harperLogger.error(`Worker index ${options.workerIndex} error:`, error);
		});
		// Before anything below can throw, so the catch can retire this worker safely.
		const isJobWorker = options.name === hdbTerms.THREAD_TYPES.JOB;
		// now that we have the new thread ids, we can finishing connecting the channel and notify the existing
		// worker of the new port with thread id.
		for (let { port1, existingPort } of channelsToConnect) {
			existingPort.postMessage(
				{
					type: ADDED_PORT,
					port: port1,
					threadId: worker.threadId,
					isJobWorker,
				},
				[port1]
			);
		}
		addPort(worker, true, isJobWorker);
		worker.unexpectedRestarts = options.unexpectedRestarts || 0;
		worker.replaceable = options.replaceable !== false;
		worker.startCopy = (copyOptions) => {
			// in a shutdown sequence we use overlapping restarts, starting the new thread while waiting for the old thread
			// to die, to ensure there is no loss of service and maximum availability.
			return startWorker(path, options, copyOptions);
		};
		worker.startUnexpectedReplacement = (failedStarts = 0) =>
			startUnexpectedReplacementFor(
				worker,
				options,
				failedStarts,
				() => startWorker(path, options),
				deferStartBehindCertification
			);
		worker.autoRestartRefused = () => options.autoRestart === false || options.shouldAutoRestart?.(worker) === false;
		const exitedThreadId = worker.threadId;
		worker.on('exit', (_code) => {
			const index = workers.indexOf(worker);
			if (index !== -1) workers.splice(index, 1);
			// Its native handles are closed by now, so the origin-floor bounds it published are stale; every
			// thread retires them for the databases it has open, since this one need not have them all.
			const { ORIGIN_FLOOR_RETIRE, retireOriginFloorSlots } = loadRuntimeModule('resources/originClosedFloor');
			retireOriginFloorSlots(exitedThreadId);
			broadcast({ type: ORIGIN_FLOOR_RETIRE, threadId: exitedThreadId });
			const unexpected = exitedUnexpectedly(worker);
			// An option rather than a listener on the returned worker, so that `startCopy`'s replacement
			// inherits it — see server/jobs/DESIGN.md.
			if (unexpected) runExitHandler(options.onUnexpectedExit, 'onUnexpectedExit', worker, exitedThreadId);
			else if (!processShuttingDown && worker.wasPermanentlyStopped)
				runExitHandler(options.onPermanentStop, 'onPermanentStop', worker, exitedThreadId);
			// Re-read: the handler may have begun process shutdown.
			if (
				exitedUnexpectedly(worker) &&
				options.autoRestart !== false &&
				options.shouldAutoRestart?.(worker) !== false
			) {
				// if this wasn't an intentional shutdown, restart now (unless we have tried too many times)
				worker.exitedThreadId = exitedThreadId;
				const exhausted = (_error?: unknown, failedStarts = 0) => {
					const restarts = worker.unexpectedRestarts + failedStarts;
					harperLogger
						.status({ problem: 'threads.restart-limit' })
						.error(`Thread has been restarted or failed to restart ${restarts} times and will not be restarted`);
					options.onRestartExhausted?.(worker);
					if (worker.recycled) noteCrashReplacement(worker, Promise.resolve(false));
				};
				if (worker.unexpectedRestarts < MAX_UNEXPECTED_RESTARTS) startReplacementWithRetry(worker, exhausted);
				else exhausted();
			} else if (worker.recycled) noteCrashReplacement(worker, Promise.resolve(false));
			notifyWorkerRelease();
		});
		workers.push(worker);
		startMonitoring();
		if (options.onStarted) options.onStarted(worker); // notify that it is ready
		worker.name = options.name;
		worker.workerIndex = options.workerIndex;
		worker.application = options.application; // the isolated application this worker is dedicated to, if any
		if (certify) holdStart(worker, gated, startOptions);
		else if (options.name === hdbTerms.THREAD_TYPES.HTTP) admitOnReport(worker, startOptions);
		return worker;
	} catch (error) {
		// Constructed but not fully wired: retire it, and let a retry wait for its exit before starting another.
		worker.wasShutdown = true;
		// Out of placement now, not at its exit, which a thread blocked in native code may never reach.
		const index = workers.indexOf(worker);
		if (index !== -1) workers.splice(index, 1);
		const threadId = worker.threadId;
		watchForExit(worker, `Worker thread ${threadId} failed to finish starting and has not exited`);
		try {
			Promise.resolve(forceWorkerExit(worker)).catch(() => {});
		} catch {}
		// A frozen or primitive error cannot carry the worker, so it travels on a wrapper instead.
		const carrier =
			error instanceof Error && Object.isExtensible(error)
				? error
				: new Error('Could not finish starting a worker', { cause: error });
		// Not enumerable, so logging the error does not print the whole Worker.
		Object.defineProperty(carrier, 'partialWorker', { value: worker, configurable: true, writable: true });
		throw carrier;
	}
}

const OVERLAPPING_RESTART_TYPES: any = [hdbTerms.THREAD_TYPES.HTTP, hdbTerms.THREAD_TYPES.REPLICATION];

/**
 * Restart all the worker threads
 * @param name The worker type (or array of types) to restart; all types when omitted
 * @param maxWorkersDown The maximum number of worker threads to restart at once. In restarts, we start new
 * threads at the same time we shutdown new ones. However, we usually want to limit how many we do at once to avoid
 * excessive load and to keep things responsive. This parameter throttles the restarts to minimize load from
 * thread startups.
 * @param onProgress Called each time a worker has been replaced (or its replacement has been given
 * up on), so a caller waiting on a wide pool can tell a slow restart from a stalled one.
 * @returns {Promise<{workersKeptOnOldCode: number, replacementsNotStarted: number}|{declined: true}|undefined>}
 * from the main thread, how many workers were left running the old code and how many replacements
 * never reported that they started — or `{declined: true}` when the process is already shutting down;
 * from a worker, nothing — the restart is handed to the main thread.
 */

/**
 * `application` selects which workers of the type restart: omitted preserves the historic all-worker
 * behavior, explicit undefined restarts the shared pool only, a name restarts only that application's
 * dedicated worker, and '*' restarts all.
 */
let replacementRestarts: Promise<any> = Promise.resolve();
async function restartWorkers(
	name: any = null,
	maxWorkersDown: any = Math.max(Math.floor(workerCount / 8), 1), // restart 1/8 of the threads at a time, but at least 1
	startReplacementThreads: any = true,
	onProgress: any = null,
	application: any = undefined,
	certification: any = undefined
) {
	if (arguments.length < 5) application = '*';
	if (isMainThread) {
		if (!startReplacementThreads) {
			return replaceWorkers(name, maxWorkersDown, false, onProgress, application, undefined, withPoolFor(application));
		}
		// One at a time, so no restart starts a worker on a release another restart's canary has not decided.
		const replacing = replacementRestarts.then(() =>
			replaceWorkers(name, maxWorkersDown, true, onProgress, application, certification, withPoolFor(application))
		);
		replacementRestarts = replacing.catch(() => {});
		return replacing;
	} else {
		parentPort.postMessage({
			type: RESTART_TYPE,
			workerType: name,
			scope: encodeRestartScope(application),
		});
	}
}

/**
 * A pool worker keeps the applications it loaded until it exits, whatever the config says now. Each reports them
 * before it is admitted; one that has not reported yet may hold any.
 */
function poolMayHold(application: string) {
	return workers.some(
		(worker) =>
			worker.name === hdbTerms.THREAD_TYPES.HTTP &&
			!worker.application &&
			(!worker.loadedApplications || worker.loadedApplications.has(application))
	);
}

/**
 * A deploy or `set_configuration` run on a worker (a replicated one always is) re-reads only that worker's copy of the
 * root config, so main re-reads its own before a restart reloads and reconciles from it. Under the publication lock,
 * because a refresh on main can rewrite the file. Failing the restart instead would interrupt rollouts on nodes where
 * restarts work today, so it goes ahead on main's copy.
 */
async function refreshRootConfig() {
	let locked = false;
	try {
		await loadRuntimeModule('components/rootConfigPublication').withRootConfigPublicationLock(async () => {
			locked = true;
			envMgr.reloadSync();
		});
		return;
	} catch (error) {
		if (locked || rootConfigDirectoryWritable()) return logStaleRootConfig(error);
	}
	// The lock needs write access to the config's directory, which a node taking payload deploys may lack. Nothing can
	// publish into a directory it cannot write, so a read without the lock races no writer.
	try {
		envMgr.reloadSync();
	} catch (error) {
		logStaleRootConfig(error);
	}
}

function rootConfigDirectoryWritable() {
	try {
		accessSync(dirname(getRootConfigFilePath()), fsConstants.W_OK);
		return true;
	} catch {
		return false;
	}
}

function logStaleRootConfig(error: unknown) {
	harperLogger.error('Could not re-read the root config before restarting workers; using the copy main holds', error);
}

/** Read when the restart takes its turn, so no earlier restart's replacement is still booting unreported. */
function withPoolFor(application?: string) {
	if (application === undefined || application === '*' || !poolMayHold(application)) return false;
	harperLogger.info(`Restarting the shared workers with ${application}: one of them loaded it while it was shared`);
	return true;
}

/**
 * The first admitted shared HTTP worker's report decides a pending pool; an isolated worker's tables are never
 * replicated from its thread.
 */
function admitWorker(worker) {
	if (worker.name === hdbTerms.THREAD_TYPES.HTTP && worker.application === undefined)
		decideWorkerPools(worker.poolUnsupportedTables);
	const admit = () =>
		worker.postMessage({ type: hdbTerms.ITC_EVENT_TYPES.CHILD_ADMITTED, workerPools: activeWorkerPools() });
	const decision = workerPoolDecision();
	if (decision) void decision.then(admit);
	else admit();
}

function recordLoadedApplications(worker: any, message: any) {
	worker.poolUnsupportedTables = message.poolUnsupportedTables;
	if (!Array.isArray(message.applications)) return;
	worker.loadedApplications = new Set(message.applications);
	notifyWorkerRelease();
}

const workerReleaseListeners: Array<() => void> = [];
/** Told after a worker exits or reports what it loaded, the only events that narrow what a worker may hold. */
function onWorkerRelease(listener: () => void) {
	workerReleaseListeners.push(listener);
}

function notifyWorkerRelease() {
	for (const listener of workerReleaseListeners) {
		try {
			listener();
		} catch (error) {
			harperLogger.error(error);
		}
	}
}

/** `withPool`: a named application's restart also replaces the pool workers, which may still hold that application. */
async function replaceWorkers(
	name,
	maxWorkersDown,
	startReplacementThreads,
	onProgress,
	application,
	certification?: any,
	withPool = false
) {
	{
		// Declining is not the same as delegating: a caller reporting on the restart must not read this
		// as "another thread is completing it".
		if (processShuttingDown && startReplacementThreads) return { declined: true };
		try {
			// we do this because it is possible for a component to chdir to itself, get re-deployed and then the cwd
			// inode link is invalid and it can cause a lot of problems. But process.cwd() still returns the path, for
			// some reason, so we need to reset it to the correct path.
			process.chdir(process.cwd());
		} catch (e) {
			harperLogger
				.status({ problem: 'threads.cwd', expires: 120 })
				.error('Unable to reestablish current working directory', e);
		}
		const freshlyStarted: any = new Set(); // dedicated workers the reconcile just started: already on the new code
		// One process-wide bit cannot say WHICH application is pending, so it may only be cleared by a
		// restart that demonstrably covers every worker the bit could stand for. A restart scoped to one
		// application leaves the whole pool on its old code; a pool restart replaces every pool worker and
		// reconciles dedicated slots, but leaves an already-running dedicated worker on its old modules.
		// Clearing from either would report restartRequired: false while a deployed component is still
		// loaded nowhere. So: all workers always, the pool only while no dedicated worker is running --
		// which is every node that uses no isolated application, i.e. the historic behavior unchanged.
		const coversEveryWorker =
			application === '*' || (application === undefined && !workers.some((worker) => worker.application));
		// An unregistered restart module cannot have set the flag. Keep shutdown marking synchronous.
		if (coversEveryWorker) workerHooks.resetRestartNeeded?.();
		// This is here to prevent circular dependencies
		if (startReplacementThreads) {
			const loadRootComponents = rootComponentsReload ?? (await import('../loadRootComponents.ts')).loadRootComponents;
			if (processShuttingDown) return { declined: true };
			// Installing and loading every root component reports nothing and can outlast a caller's idle
			// window on its own (a cold npm cache, a large dependency graph), so beat while it runs. The
			// caller's absolute ceiling is what bounds a load that never finishes.
			const loading = setInterval(() => onProgress?.(), RESTART_PROGRESS_HEARTBEAT_MS).unref();
			try {
				await refreshRootConfig();
				if (processShuttingDown) return { declined: true };
				await loadRootComponents();
				if (processShuttingDown) return { declined: true };
				// isolated applications added or removed by the reload get their dedicated worker started or
				// stopped; a crash-looping newcomer can take a while, so the heartbeat runs through this too
				try {
					const only = application === '*' || application === undefined ? undefined : application;
					for (const started of (await workerHooks.reconcile?.(only)) ?? []) freshlyStarted.add(started);
				} catch (error) {
					harperLogger.error('Could not reconcile isolated application workers', error);
				}
			} finally {
				clearInterval(loading);
			}
			onProgress?.();
		}

		restartNumber++;
		// `Infinity` is shutdownWorkers' "all at once" sentinel and must survive.
		if (typeof maxWorkersDown !== 'number' || Number.isNaN(maxWorkersDown)) {
			maxWorkersDown = 1;
		} else if (maxWorkersDown < 1) {
			// we accept a ratio of workers, and compute absolute maximum being down at a time from the total number of
			// threads
			maxWorkersDown = maxWorkersDown * workers.length;
		}
		// make a copy of the workers before iterating them, as the workers array mutates a lot during this
		let waitingToFinish: any = []; // promises for workers we are replacing, spliced as each is replaced
		// Every replacement that was started without being awaited first, so this function can still
		// resolve only once each one is accepting connections.
		let replacementsStarting: any = [];
		// A replacement that never came up leaves the pool in one of two very different states, and a
		// caller waiting on this restart needs them apart: the pre-start path keeps the *old* worker
		// serving old code, while a replacement that exits after its predecessor is already gone only
		// costs capacity until startWorker's auto-restart brings a fresh one up.
		let workersKeptOnOldCode = 0;
		let replacementsNotStarted = 0;
		let heldReplacementsNotStarted = 0;
		let replacementsFailedToStart = 0;
		// We can only start the replacement *before* the old worker releases its port when the OS lets
		// both listen on the same port at once (SO_REUSEPORT). Without that — Windows (no SO_REUSEPORT),
		// macOS (unreliable SO_REUSEPORT, so workers bind exclusively), and Bun — the replacement can't
		// bind a port the old worker still holds: its EADDRINUSE would be swallowed and the port left
		// unbound once the old worker exits (this silently killed worker-owned listeners like MQTT on
		// macOS after every component-reload restart). So there we keep the original ordering: shut the
		// old worker down first (server.close() releases its ports immediately), then start the
		// replacement — an unavoidable brief gap, but only for worker-owned listeners, since the main
		// thread keeps serving the HTTP ports throughout. This ordering is also what lets
		// listenOnPorts() treat a dedicated listener's EADDRINUSE as an external conflict.
		const platformCanPreStartReplacement = process.platform !== 'win32' && process.platform !== 'darwin' && !isBun;
		// Its crash restart replaces it; marking it shut down would cancel that (see DESIGN.md, recycleWorker).
		const leftToRecycle = (worker) => startReplacementThreads && worker.recycled === true;
		// Workers left to their recycle, awaited before this resolves.
		const leftToCrashRestart = new Set<any>();
		// Ended by a refusal or by shutdown, which wait on nothing they did not start.
		let endedEarly = false;
		if (startReplacementThreads) await untilNoCertificationArmed();
		const restarting = workers.slice(0);
		// Worker 0 is replaced first, so its replacement is the canary, and what an application runs only in worker 0
		// is part of the load that decides the release. The requester answers before it is replaced, so it goes last,
		// unless it is worker 0. Then, where its replacement serves beside it, it is retired once its deploy has
		// answered, after the rest; elsewhere it is retired at that replacement's admission, also once it has answered.
		const workerZero = certification
			? restarting.find(
					(worker) =>
						worker.name === hdbTerms.THREAD_TYPES.HTTP &&
						worker.workerIndex === 0 &&
						placesCertification(certification, worker)
				)
			: undefined;
		if (workerZero) restarting.unshift(...restarting.splice(restarting.indexOf(workerZero), 1));
		const requester =
			certification?.requesterThreadId !== undefined
				? restarting.find((worker) => worker.threadId === certification.requesterThreadId)
				: undefined;
		if (requester && requester !== workerZero) restarting.push(...restarting.splice(restarting.indexOf(requester), 1));
		const requesterFirst = Boolean(requester) && requester === workerZero;
		// Workers retired while their deploy waits on a decision this restart's own replacements make: each serves
		// through its drain, so it is not down, and waiting on its exit would hold back the start that decides it.
		const answering = [];
		// Workers whose replacement serves beside them already, retired once their decided deploys have answered.
		const retireOnceAnswered = [];
		const deferredUntilAnswered = new Set();
		// a worker that exited on its own mid-restart is spliced out of `workers` and auto-restarted onto the new
		// code (see the exit handler above); it is not still on the previous code even though this loop never got to it.
		const untouchedAfter = (index) =>
			restarting
				.slice(index + 1)
				.filter(
					(other) =>
						(!name || typeMatches(name, other.name)) &&
						!other.wasShutdown &&
						!leftToRecycle(other) &&
						workers.includes(other)
				).length;
		const inScope = (other) =>
			(!name || typeMatches(name, other.name)) &&
			!other.wasShutdown &&
			!(startReplacementThreads && other.replaceable === false) &&
			workers.includes(other) &&
			(application === '*' || other.application === application || (withPool && !other.application)) &&
			!(other.application && freshlyStarted.has(other.application));
		for (let index = 0; index < restarting.length; index++) {
			const worker = restarting[index];
			// Before every replacement, not just the first: one booted while another release is armed cannot decide it,
			// and that release's own rollout waits behind this one.
			if (startReplacementThreads) await untilNoCertificationArmed();
			// Terminal shutdown: stop replacing workers mid-loop — the guard for every replacement start below.
			if (processShuttingDown && startReplacementThreads) {
				endedEarly = true;
				break;
			}
			// A refusal ends the rollout wherever it was decided, including by a crash restart's canary.
			if (certification?.decision && refusesRelease(certification.decision)) {
				endedEarly = true;
				break;
			}
			// Type, a one-shot worker (a copy would re-run its work without what only its first spawn was given), one that
			// exited on its own since the snapshot (its exit handler restarts it), and the application scope.
			if (!inScope(worker)) continue;
			if (leftToRecycle(worker)) {
				leftToCrashRestart.add(worker);
				continue;
			}
			// A deploy whose release is decided waits on no rollout, and a drain would give it only the shutdown ceiling,
			// which its peers' answers can outlast: retire its worker once it has answered, after the rest.
			if (worker !== workerZero && answersDecidedDeploy(worker)) {
				if (!deferredUntilAnswered.has(worker)) {
					deferredUntilAnswered.add(worker);
					restarting.push(worker);
					continue;
				}
				await untilDecidedDeploysAnswer(worker, onProgress);
				if (!workers.includes(worker)) continue;
				if (leftToRecycle(worker)) {
					leftToCrashRestart.add(worker);
					continue;
				}
			}
			const overlapping = OVERLAPPING_RESTART_TYPES.indexOf(worker.name) > -1;
			const canPreStartReplacement = platformCanPreStartReplacement && !worker.application;
			const placed = startReplacementThreads ? openCertificationsPlacedBy(worker) : [];
			const checks =
				certification?.decision?.status === 'certified' && placesCertification(certification, worker)
					? [{ component: certification.component, deploymentId: certification.deploymentId }]
					: undefined;
			// A held replacement binds nothing until admitted, so it can boot beside its predecessor on any platform;
			// where they cannot share a port, the predecessor is retired only once the replacement is admitted.
			const held = placed.length > 0 || checks !== undefined;
			if (overlapping && startReplacementThreads && (canPreStartReplacement || held)) {
				// Overlapping restart: start the replacement and wait until it is accepting connections
				// *before* shutting down the worker it replaces. The replacement joins the (SO_REUSEPORT)
				// listener group while the old worker is still serving, so the pool never loses capacity
				// and clients never see a connection-refused gap during the restart. (Startups are awaited
				// one at a time, so at most one extra worker is booting at once regardless of maxWorkersDown.)
				// Mark the old worker shut down up front: if it happens to exit while we are booting its
				// replacement, startWorker's unexpected-exit handler must not auto-restart it (that would
				// leave a duplicate once the replacement is up). Restored below if the replacement fails.
				worker.wasShutdown = true;
				let retiredForAdmission = false;
				let predecessorExits;
				let awaitingPredecessor = false;
				let startSettled = false;
				const admission = canPreStartReplacement
					? undefined
					: async () => {
							// Its replacement takes its ports, so it cannot keep serving after the rest: it is retired here, once
							// it has answered as the requester and any decided deploy it is answering has answered.
							awaitingPredecessor = true;
							try {
								if (worker === requester && !requesterFirst) await requesterRelease(certification);
								await untilDecidedDeploysAnswer(worker, onProgress);
								// A replacement that did not come up meanwhile leaves its predecessor serving.
								if (startSettled) return;
								retiredForAdmission = true;
								if (postShutdown(worker)) predecessorExits = whenShutDownWorkerExits(worker, onProgress);
								await predecessorExits;
							} finally {
								awaitingPredecessor = false;
							}
						};
				let newWorker = worker.startCopy(held ? { managed: true, check: checks, admission } : { managed: true });
				// Likewise suppress auto-restart on the replacement *while it boots*: if it fails to come up
				// we leave the existing worker in place, and a background retry succeeding later would push the
				// pool over its configured worker count. Re-enabled once it has started.
				newWorker.wasShutdown = true;
				let started = await new Promise<any>((resolve) => {
					// Generous backstop so a replacement that deadlocks during init can't wedge the whole
					// restart forever. Far longer than any legitimate startup, so it never fires in practice.
					const giveUp = () => {
						// The ports it waits for are still held by a predecessor answering a decided deploy, or draining.
						if (awaitingPredecessor) {
							timeout = setTimeout(giveUp, heldReplacementTimeoutMs()).unref();
							return;
						}
						harperLogger.error(
							'Replacement worker did not start in time; leaving the existing worker in place',
							newWorker.threadId
						);
						cleanup();
						// The slot can be started again next, so give this replacement time to free any port it bound. Bounded,
						// since terminate() waits on a thread stuck in native code.
						const settle = () => resolve(false);
						Promise.resolve(forceWorkerExit(newWorker)).then(settle, settle);
						setTimeout(settle, Math.min(threadTerminationTimeout * 2, shutdownDrainRuntimeModule.MAX_TIMER_MS)).unref();
					};
					let timeout = setTimeout(
						giveUp,
						held ? heldReplacementTimeoutMs() : Math.max(threadTerminationTimeout * 2, 60000)
					).unref();
					const startListener = (message) => {
						if (message.type === hdbTerms.ITC_EVENT_TYPES.CHILD_STARTED) {
							harperLogger.trace('Worker has started', newWorker.threadId);
							newWorker.wasShutdown = false; // now a normal managed worker; allow future auto-restart
							cleanup();
							resolve(true);
						}
					};
					// If the replacement dies before it ever starts listening, don't wait forever — and
					// crucially, leave the still-healthy worker it was meant to replace in place rather than
					// taking the pool down (e.g. a faulty deploy whose workers keep crashing).
					const exitListener = () => {
						harperLogger.warn(
							'Replacement worker exited before starting; leaving the existing worker in place',
							newWorker.threadId
						);
						cleanup();
						resolve(false);
					};
					const cleanup = () => {
						startSettled = true;
						clearTimeout(timeout);
						newWorker.off('message', startListener);
						newWorker.off('exit', exitListener);
					};
					harperLogger.trace('Waiting for worker to start', newWorker.threadId);
					newWorker.on('message', startListener);
					newWorker.on('exit', exitListener);
				});
				for (const open of placed) await open.decided.promise;
				const rejected = Boolean(certification?.decision && refusesRelease(certification.decision));
				if (!started) {
					// Stopped for another release's refusal, or for a load that release's commit crossed, not for its own
					// load: replace this worker again. Either release now holds a start made for it, so this repeats at most
					// once for each.
					if (
						!retiredForAdmission &&
						!rejected &&
						workers.includes(worker) &&
						(newWorker.loadedAcrossRelease ||
							placed.some((open) => open !== certification && open.decision && refusesRelease(open.decision)))
					) {
						worker.wasShutdown = false;
						onProgress?.();
						index--;
						continue;
					}
					if (retiredForAdmission) {
						// Its predecessor is retired, and a held replacement boots with its auto-restart suppressed: start the
						// slot again, on whichever release is live now, once that predecessor has let go of its ports.
						await predecessorExits;
						heldReplacementsNotStarted++;
						if (!processShuttingDown) worker.startCopy();
					} else {
						// Replacement didn't come up — keep the existing worker serving. Restore its auto-restart
						// protection if it is still alive (it may have exited on its own during the wait).
						if (workers.includes(worker)) worker.wasShutdown = false;
						// A refused release leaves every worker on the release it was serving, which is the point.
						if (!rejected) workersKeptOnOldCode++;
					}
					onProgress?.();
					// A later replacement that fails its check ends the rollout, as a rejection does.
					if (checks) {
						workersKeptOnOldCode += untouchedAfter(index);
						for (const other of restarting.slice(index + 1))
							if (inScope(other) && leftToRecycle(other)) leftToCrashRestart.add(other);
						break;
					}
					continue;
				}
				if (retiredForAdmission) {
					onProgress?.();
					continue;
				}
			}
			if (worker === requester && !requesterFirst) await requesterRelease(certification);
			// A release decided while this worker's replacement booted, a requesting worker 0's among them: that replacement
			// serves already, so the worker can keep serving too until the deploy answers, after the rest.
			if (overlapping && startReplacementThreads && canPreStartReplacement && answersDecidedDeploy(worker)) {
				retireOnceAnswered.push(worker);
				continue;
			}
			if (startReplacementThreads) await untilNoCertificationArmed();
			else worker.wasPermanentlyStopped = true;
			if (leftToRecycle(worker)) {
				leftToCrashRestart.add(worker);
				continue;
			}
			harperLogger.trace('sending shutdown request to ', worker.threadId);
			// the worker exited on its own while we were starting its replacement — nothing left to
			// shut down (its overlapping replacement, if any, is already up). Skip to the next worker.
			if (!postShutdown(worker)) continue;
			let whenDone = whenShutDownWorkerExits(worker, onProgress, () => {
				// non-overlapping types have no advance replacement, so start it once the old one is gone
				if (!overlapping && startReplacementThreads && !processShuttingDown) worker.startCopy();
			});
			// A shutdown drain may hold an exclusive port long enough for an immediate replacement to miss its bind.
			let replacementStarting;
			if (overlapping && startReplacementThreads && !canPreStartReplacement && !processShuttingDown) {
				replacementStarting = (answersCertifyingDeploy(worker) ? whenDone : whenListenersReleased(worker))
					.then(() => (processShuttingDown ? false : startedCopyOf(worker)))
					.then((started) => {
						if (!started && !processShuttingDown) replacementsFailedToStart++;
						onProgress?.();
						return started;
					});
				replacementsStarting.push(replacementStarting);
			}
			// A worker counts as replaced only once its replacement is accepting connections, not merely
			// once it has exited. This promise is held unawaited between throttle points, so it must not
			// be able to reject.
			const replaced = (replacementStarting ? Promise.all([whenDone, replacementStarting]) : whenDone)
				.catch((error) => harperLogger.warn('Error waiting for a worker to be replaced', error))
				.then(() => {
					const at = waitingToFinish.indexOf(replaced);
					if (at > -1) waitingToFinish.splice(at, 1);
				});
			if ((worker === requester && requesterFirst) || awaitsDecisionPlacedBy(worker)) {
				answering.push(replaced);
			} else {
				waitingToFinish.push(replaced);
				if (waitingToFinish.length >= maxWorkersDown) {
					// throttle how many workers are down at once to limit load
					await Promise.race(waitingToFinish);
				}
			}
			// Readiness throttling bounds how many workers are down at once, but not how many *fail*: with
			// replacements that never come up, walking the rest of the pool would leave nothing serving.
			// The workers not yet touched are still running the old code, which beats none running at all.
			if (replacementsFailedToStart >= maxWorkersDown) {
				const untouched = untouchedAfter(index);
				harperLogger.error(
					`${replacementsFailedToStart} replacement worker thread(s) did not start; stopping this restart with ${untouched} worker(s) still on the previous code`
				);
				workersKeptOnOldCode += untouched;
				for (const other of restarting.slice(index + 1))
					if (inScope(other) && leftToRecycle(other)) leftToCrashRestart.add(other);
				break;
			}
		}
		await Promise.all(
			retireOnceAnswered.map(async (worker) => {
				await untilDecidedDeploysAnswer(worker, onProgress);
				if (postShutdown(worker)) answering.push(whenShutDownWorkerExits(worker, onProgress));
			})
		);
		await Promise.all(waitingToFinish);
		await Promise.all(answering);
		// A caller awaiting this needs it to mean "the pool is serving the new code", so wait out the
		// replacements that could only be started once their predecessor released its exclusive ports.
		replacementsNotStarted =
			(await Promise.all(replacementsStarting)).filter((started) => !started).length + heldReplacementsNotStarted;
		const endsEarly = () =>
			endedEarly || processShuttingDown || Boolean(certification?.decision && refusesRelease(certification.decision));
		if (!endsEarly()) {
			const outcomes = await Promise.all(
				[...leftToCrashRestart].map((worker) => recycledSlotOutcome(worker, endsEarly))
			);
			// A refusal or shutdown that came during the wait counts nothing it did not start, as at the loop's breaks.
			if (!endsEarly())
				for (const outcome of outcomes) {
					if (outcome === 'kept') workersKeptOnOldCode++;
					else if (outcome === 'not-started') replacementsNotStarted++;
				}
		}
		return certification
			? { workersKeptOnOldCode, replacementsNotStarted, certification: certification.decision }
			: { workersKeptOnOldCode, replacementsNotStarted };
	}
}
// Resolves with the first of `events` on `emitter` (its index), `-1` after `ms`, or `-2` once `ended()` reads true.
function firstEvent(emitter: any, events: string[], ms: number, ended: () => boolean): Promise<number> {
	return new Promise((resolve) => {
		const listeners = events.map((event, index) => {
			const listener = () => settle(index);
			emitter.once(event, listener);
			return listener;
		});
		const timer = setTimeout(() => settle(-1), ms).unref();
		const poll = setInterval(() => ended() && settle(-2), 250).unref();
		function settle(result: number) {
			clearTimeout(timer);
			clearInterval(poll);
			events.forEach((event, index) => emitter.off(event, listeners[index]));
			resolve(result);
		}
	});
}
/**
 * How a slot a restart left to its recycle ended: `replaced` once the crash restart's replacement has started,
 * `kept` if the terminate rejected and the worker serves on, and `not-started` if the worker never exited (stuck in
 * native code), no replacement was attempted, or it did not start within the bound a pre-started replacement gets.
 */
async function recycledSlotOutcome(worker, ended: () => boolean): Promise<'replaced' | 'kept' | 'not-started'> {
	const startBound = Math.max(threadTerminationTimeout * 2, 60000);
	if (workers.includes(worker)) {
		if (!worker.recycled) return 'kept';
		const event = await firstEvent(worker, ['exit', RECYCLE_ABANDONED], threadTerminationTimeout * 2, ended);
		if (event !== 0) return worker.recycled ? 'not-started' : 'kept';
	}
	if (!worker.crashReplacementStarts) {
		await firstEvent(worker, [CRASH_REPLACEMENT_STARTING], startBound, ended);
		if (!worker.crashReplacementStarts) return 'not-started';
	}
	let timer;
	let poll;
	const started = await Promise.race([
		worker.crashReplacementStarts,
		new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), startBound).unref();
			poll = setInterval(() => ended() && resolve(false), 250).unref();
		}),
	]).finally(() => {
		clearTimeout(timer);
		clearInterval(poll);
	});
	return started ? 'replaced' : 'not-started';
}
function typeMatches(name, workerName) {
	return Array.isArray(name) ? name.includes(workerName) : workerName === name;
}
/**
 * Its predecessor is gone, so a copy the gate stopped, or refused for a load a release's commit crossed, is started
 * again, held for whatever is open then. Each copy starts only once no release it would load is armed, since a start
 * booted then could not decide it and that release's rollout queues behind this one, and once no decision about one is
 * under way, since a refusal being recorded is restoring its predecessor, which no load may race.
 */
async function startedCopyOf(worker) {
	for (;;) {
		await untilQuietFor(worker);
		if (processShuttingDown) return false;
		const copy = worker.startCopy({ managed: true });
		if (await whenWorkerStarted(copy)) return true;
		if (processShuttingDown || !(copy.loadedAcrossRelease || copy.stoppedByGate)) return false;
	}
}

/** Whichever restart retires it, a worker whose certifying deploy has not answered is holding on through its drain. */
function answersCertifyingDeploy(worker) {
	for (const registry of [certifications, settledCertifications]) {
		for (const certification of registry.values()) {
			if (certification.requesterThreadId === worker.threadId && !certification.requesterReleased) return true;
			if (certification.joiners.has(worker.threadId)) return true;
		}
	}
	return false;
}

/** Whether a worker is answering a deploy whose release is decided. */
function answersDecidedDeploy(worker) {
	for (const registry of [certifications, settledCertifications]) {
		for (const certification of registry.values()) {
			if (!certification.decision) continue;
			if (
				certification.requesterThreadId === worker.threadId &&
				!certification.requesterReleased &&
				!certification.requesterExited
			) {
				return true;
			}
			if (certification.joiners.has(worker.threadId)) return true;
		}
	}
	return false;
}

/** Until a worker answers the decided deploys it is answering, or exits. Each beat says the wait is not a stall. */
async function untilDecidedDeploysAnswer(worker, onProgress) {
	const beating = setInterval(() => onProgress?.(), RESTART_PROGRESS_HEARTBEAT_MS).unref();
	try {
		while (answersDecidedDeploy(worker) && workers.includes(worker)) await answered.promise;
	} finally {
		clearInterval(beating);
	}
}

/**
 * Whether a worker's deploy waits on a decision this restart's replacements can make. One a release this restart
 * cannot place is decided only by that release's own rollout, which queues behind this one, so retiring that worker
 * waits its turn like any other.
 */
function awaitsDecisionPlacedBy(worker) {
	for (const certification of certifications.values()) {
		if (certification.decision || !placesCertification(certification, worker)) continue;
		if (certification.requesterThreadId === worker.threadId && !certification.requesterReleased) return true;
		if (certification.joiners.has(worker.threadId)) return true;
	}
	return false;
}

async function untilQuietFor(worker) {
	for (;;) {
		const deciding = openCertificationsPlacedBy(worker).find((open) => open.deciding);
		if (deciding) {
			await deciding.decided.promise;
			continue;
		}
		const armed = [...certifications.values()].find((pending) => pending.phase === 'armed');
		if (!armed) return;
		await armed.unarmed.promise;
	}
}

/** Ask a worker being replaced to shut down; false when it has already exited. */
function postShutdown(worker) {
	// An exited worker can still accept a message without complaint, and its exit would never come again.
	if (!workers.includes(worker)) return false;
	try {
		// a restart still retiring workers after a process exit began must not close their scopes early
		worker.postMessage({
			restartNumber: restartNumber,
			type: hdbTerms.ITC_EVENT_TYPES.SHUTDOWN,
			exitDeadline: processExitDeadline || undefined,
		});
	} catch (err) {
		if (err?.code === 'ERR_CLOSED_MESSAGE_PORT') return false;
		throw err;
	}
	worker.wasShutdown = true;
	worker.emit('shutdown', {});
	return true;
}

/** Resolves once a worker asked to shut down has exited, forcing it after the backstop it may extend. */
function whenShutDownWorkerExits(worker, onProgress, onExit?: any) {
	return new Promise<void>((resolve) => {
		// in case the exit inside the thread doesn't timeout, force it from the outside
		armWorkerTerminate(worker, threadTerminationTimeout * 2);
		// The worker can push this backstop out while it gracefully drains in-flight work (e.g. a
		// replication blob send) before exiting. It only asks when it actually has such work, so a
		// worker hung for an unrelated reason is still force-killed on the normal short timeout.
		// This timer is armed synchronously above, in the same tick as the SHUTDOWN post, so the
		// worker's EXTEND request can only arrive after it exists.
		worker.extendTerminateDeadline = (deadlineMs) => {
			// Clamp the worker-requested deadline to the configured ceiling (and to a finite value) so a
			// buggy/rogue message can't defer the force-kill unboundedly; a shrink (drain-done reset)
			// passes through untouched. See boundedTerminateDelay for the arithmetic + its unit tests.
			const { boundedTerminateDelay, getShutdownDrainCeilingMs } = loadRuntimeModule('components/shutdownDrain');
			const delay = boundedTerminateDelay(
				deadlineMs,
				Date.now(),
				threadTerminationTimeout * 2,
				getShutdownDrainCeilingMs()
			);
			armWorkerTerminate(worker, delay);
			// The worker is telling us it has work still moving and how long it may take, so pass that
			// on: a caller waiting on the restart must not treat a live drain as a stalled one.
			onProgress?.(Date.now() + delay);
		};
		worker.on('exit', () => {
			clearTimeout(worker.terminateTimer);
			onProgress?.();
			worker.extendTerminateDeadline = undefined;
			onExit?.();
			resolve();
		});
	});
}

/** The requesting worker answers its operation before it is replaced, within a bound. */
function requesterRelease(certification) {
	return Promise.race([
		certification.released.promise,
		new Promise((resolve) => setTimeout(resolve, REQUESTER_RELEASE_TIMEOUT_MS).unref()),
	]);
}

let heldReplacementTimeoutOverride;
/** Test seam: the backstop below is minutes long, too long to wait out in a unit test. */
function setHeldReplacementTimeout(timeoutMs) {
	heldReplacementTimeoutOverride = timeoutMs;
}

/** A held replacement's verdict, the predecessor's retirement where they cannot share a port, and its bind. */
function heldReplacementTimeoutMs() {
	if (heldReplacementTimeoutOverride !== undefined) return heldReplacementTimeoutOverride;
	const { getShutdownDrainCeilingMs } = loadRuntimeModule('components/shutdownDrain');
	return canaryVerdictTimeoutMs() + Math.max(threadTerminationTimeout * 2, 60000) + getShutdownDrainCeilingMs();
}

/**
 * Resolve once a newly started worker reports that it is accepting connections, or gives up on it.
 * There is no old worker left to fall back on here, so a replacement that fails to start is left to
 * startWorker's own auto-restart handling; this only stops waiting on it.
 * @param newWorker The replacement worker
 * @returns {Promise<boolean>} whether the worker reported that it started
 */
function whenWorkerStarted(newWorker?: any) {
	const newWorkerThreadId = newWorker.threadId;
	return new Promise<any>((resolve) => {
		const cleanup = () => {
			clearTimeout(timeout);
			newWorker.off('message', startListener);
			newWorker.off('exit', exitListener);
		};
		const timeout = setTimeout(
			() => {
				harperLogger.error('Replacement worker did not start in time', newWorkerThreadId);
				cleanup();
				// Its predecessor is already gone, so a replacement wedged in boot is a worker slot serving
				// nothing until the process restarts. Stop it and let startWorker's exit handling replace it.
				forceWorkerExit(newWorker);
				resolve(false);
			},
			Math.max(threadTerminationTimeout * 2, 60000)
		).unref();
		const startListener = (message) => {
			if (message.type === hdbTerms.ITC_EVENT_TYPES.CHILD_STARTED) {
				cleanup();
				resolve(true);
			}
		};
		const exitListener = () => {
			harperLogger.warn('Replacement worker exited before starting', newWorkerThreadId);
			cleanup();
			resolve(false);
		};
		newWorker.on('message', startListener);
		newWorker.on('exit', exitListener);
	});
}
function shutdownWorkers(name?: any) {
	return restartWorkers(name, Infinity, false, null, '*');
}
function beginProcessShutdown() {
	processShuttingDown = true;
}
function isProcessShuttingDown() {
	return processShuttingDown;
}
function exitedUnexpectedly(worker?: any) {
	return !processShuttingDown && !worker.wasShutdown;
}
/**
 * A caller's exit handler must not be able to take the process down with it: inside an 'exit'
 * listener a synchronous throw is uncaught, and an async handler's rejection is unhandled.
 */
function runExitHandler(handler: any, handlerName: string, worker: any, threadId: number) {
	if (!handler) return;
	const failed = (error) => harperLogger.error(`${handlerName} handler failed for thread`, threadId, error);
	try {
		Promise.resolve(handler(worker)).catch(failed);
	} catch (error) {
		failed(error);
	}
}
async function shutdownWorkersNow(name?: any) {
	if (name == null) beginProcessShutdown();
	shutdownWorkers(name); // set the state of all the workers to shut down. this should finish the important stuff synchronously
	await Promise.all(workers.filter((worker) => !name || typeMatches(name, worker.name)).map(forceWorkerExit));
}

/**
 * The restart scope on the wire: a worker cannot post `undefined` and have it mean "the pool" (a
 * message with no scope at all means "everything", as every pre-existing sender intends).
 */
function encodeRestartScope(application?: any) {
	return application === undefined ? '' : application; // '' is not a legal application name
}
function decodeRestartScope(message?: any) {
	if (message.scope === undefined) return '*';
	return message.scope === '' ? undefined : message.scope;
}

/** Registered by socketRouter: starts and stops dedicated workers to match the root config's isolated applications. */
function setIsolatedWorkerReconciler(reconcile?: any) {
	workerHooks.reconcile = reconcile;
}
function reconcileIsolatedApplication(application: string) {
	return workerHooks.reconcile?.(application) ?? Promise.resolve([]);
}
function setRunningIsolatedApplicationsGetter(getter?: any) {
	workerHooks.runningApplications = getter;
}

function onMessageFromWorkers(listener?: any) {
	messageListeners.push(listener);
}
function onMessageByType(type?: any, listener?: any) {
	let listeners = listenersByType.get(type);
	if (!listeners) listenersByType.set(type, (listeners = []));
	listeners.push(listener);
	if (messagesQueuedByType.has(type)) {
		for (let message of messagesQueuedByType.get(type)) {
			// enqueue in next event turn; messages always come as events, and trying to do this synchronously can be
			// problematic for getting mixed up with module loading
			setImmediate(() => listener(message));
		}
		messagesQueuedByType.delete(type);
	}
}

const MAX_SYNC_BROADCAST = 10;
async function broadcast(message?: any, includeSelf?: any) {
	let count = 0;
	for (let port of connectedPorts) {
		try {
			port.postMessage(message);
			if (count++ > MAX_SYNC_BROADCAST) {
				// posting messages can be somewhat expensive, so we yield the event turn occassionally to not cause any delays.
				count = 0;
				await new Promise<any>(setImmediate);
			}
		} catch (error) {
			harperLogger.error(`Unable to send message to worker`, error);
		}
	}
	if (includeSelf) {
		notifyMessageListeners(message, null);
	}
}

const awaitingResponses: any = new Map();
let nextId = 1;
// Backstop so a wedged-but-alive worker (one whose event loop is blocked and never acks, yet
// whose port hasn't closed) can't hang a mutating admin/DDL op forever. Ordinary broadcasts happen
// after the durable write and proceed best-effort; strict preparation broadcasts reject on timeout.
const DEFAULT_ACK_TIMEOUT_MS = 30000;
function settleAcknowledgementsForClosedWorker(matches?: any, jobCleanupComplete?: any, exitConfirmed?: any) {
	for (const [, ackHandler] of awaitingResponses) {
		if (!matches(ackHandler.port)) continue;
		if (ackHandler.allowNormalJobExit && !jobCleanupComplete && !exitConfirmed) continue;
		ackHandler(ackHandler.allowNormalJobExit && jobCleanupComplete ? undefined : ackHandler.closeResponse);
	}
}

function settleAcknowledgementsForClosedPort(port?: any, jobCleanupComplete: any = false, exitConfirmed: any = false) {
	settleAcknowledgementsForClosedWorker((candidate) => candidate === port, jobCleanupComplete, exitConfirmed);
}

function settleAcknowledgementsForClosedThread(
	threadId?: any,
	jobCleanupComplete: any = false,
	exitConfirmed: any = false
) {
	settleAcknowledgementsForClosedWorker(
		(candidate) => candidate.threadId === threadId,
		jobCleanupComplete,
		exitConfirmed
	);
}

/** @param {boolean|'active'} includeJobWorkers */
function broadcastWithAcknowledgement(
	message?: any,
	timeout: any = DEFAULT_ACK_TIMEOUT_MS,
	strict: any = false,
	includeJobWorkers: any = false
) {
	return new Promise<any>((resolve, reject) => {
		let waitingCount = 0;
		let timer;
		let initializing = true;
		const failures: any = [];
		// Tracks the handlers still awaiting an ack for THIS broadcast. Doubles as an
		// idempotency guard: a port's handler runs at most once whether it's driven by an ack,
		// the close listener, or the timeout below.
		const pending: any = new Set();
		const finish = () => {
			if (timer) {
				clearTimeout(timer);
				timer = undefined;
			}
			if (strict && failures.length > 0) {
				if (
					failures.length === 1 &&
					(failures[0].name === 'DatabaseDroppingError' || failures[0].name === 'DatabaseDrainTimeoutError')
				) {
					reject(failures[0]);
					return;
				}
				const error: any = new AggregateError(failures, 'A worker could not prepare for the schema change');
				for (const property of ['name', 'code', 'statusCode', 'retryable']) {
					const value = failures[0][property];
					if (property === 'name' && value === 'Error') continue;
					if (value != null && failures.every((failure) => failure[property] === value)) error[property] = value;
				}
				reject(error);
			} else resolve(undefined);
		};
		for (let port of connectedPorts) {
			// Ordinary schema gossip excludes job workers to avoid re-entrant waits. Destructive
			// preparation opts them in because every native handle must be closed before deletion.
			if (
				port.isJobWorker &&
				(!includeJobWorkers || (includeJobWorkers === 'active' && port.jobCleanupComplete === true))
			)
				continue;
			let ackHandler;
			let postingToRecipient = false;
			try {
				let requestId = nextId++;
				ackHandler = (response) => {
					if (!pending.delete(ackHandler)) return; // already settled for this port
					if (response?.error) {
						const error: any = new Error(
							`Worker ${port.threadId} could not prepare for the schema change: ${response.error.message ?? response.error}`
						);
						error.cause = response.error;
						for (const property of ['name', 'code', 'statusCode', 'retryable']) {
							if (response.error[property] != null) error[property] = response.error[property];
						}
						failures.push(error);
					}
					awaitingResponses.delete(requestId);
					if (--waitingCount === 0 && !initializing) {
						finish();
					}
					if (port !== parentPort && --port.refCount === 0) {
						port.unref();
					}
				};
				ackHandler.port = port;
				ackHandler.allowNormalJobExit = strict && includeJobWorkers && port.isJobWorker;
				ackHandler.closeResponse = strict
					? {
							error: {
								message: 'exited before acknowledging preparation',
								code: 'E_ITC_RECIPIENT_EXITED',
								retryable: true,
							},
						}
					: undefined;
				pending.add(ackHandler);
				waitingCount++;
				port.refCount = (port.refCount || 0) + 1;
				port.ref();
				awaitingResponses.set((message.requestId = requestId), ackHandler);
				if (!port.hasAckCloseListener) {
					// just set a single close listener that can clean up all the ack handlers for a port that is closed
					port.hasAckCloseListener = true;
					port.on(port.close ? 'close' : 'exit', () =>
						settleAcknowledgementsForClosedPort(port, port.jobCleanupComplete === true)
					);
				}
				postingToRecipient = true;
				port.postMessage(message);
			} catch (error) {
				harperLogger.error(`Unable to send message to worker`, error);
				ackHandler?.({
					error: {
						message: error.message ?? String(error),
						...(postingToRecipient ? { code: 'E_ITC_RECIPIENT_EXITED', retryable: true } : null),
					},
				});
			}
		}
		initializing = false;
		if (waitingCount === 0) return finish();
		if (timeout > 0) {
			timer = setTimeout(() => {
				timer = undefined;
				const stuck: any = [];
				for (let ackHandler of [...pending]) {
					stuck.push(ackHandler.port);
					ackHandler(
						strict
							? {
									error: {
										message: `did not acknowledge within ${timeout}ms`,
										code: 'E_ITC_ACK_TIMEOUT',
										retryable: true,
									},
								}
							: undefined
					); // same cleanup path as an ack/close; drives waitingCount to 0 and settles
				}
				harperLogger.warn(
					`ITC broadcast (type ${message.type}) not acknowledged by worker thread(s) ${stuck.map((port) => port?.threadId).join(', ')} within ${timeout}ms; ${strict ? 'failing the coordinated operation' : 'proceeding best-effort'}`
				);
				if (isMainThread) for (let port of stuck) logStuckWorkerDiagnostics(port);
				else if (parentPort) {
					// Only main holds the Worker objects (and tids), so a worker-originated timeout is sampled there.
					const threadIds = stuck.map((port) => port?.threadId).filter((threadId) => threadId > 0);
					if (threadIds.length > 0) parentPort.postMessage({ type: STUCK_WORKER_REPORT, threadIds });
				}
			}, timeout);
			timer.unref?.();
		}
	});
}

/** @param {boolean|'active'} includeJobWorkers */
function broadcastWithStrictAcknowledgement(
	message?: any,
	timeout: any = DEFAULT_ACK_TIMEOUT_MS,
	includeJobWorkers: any = false
) {
	return broadcastWithAcknowledgement(message, timeout, true, includeJobWorkers);
}

// Linux only: /proc/thread-self resolves to <pid>/task/<tid> for the calling thread.
function getOsThreadId() {
	try {
		const tid = Number(readlinkSync('/proc/thread-self').split('/').pop());
		return Number.isInteger(tid) && tid > 0 ? tid : undefined;
	} catch {
		return undefined;
	}
}

function readTaskFile(tid?: any, name?: any) {
	try {
		return readFileSync(`/proc/self/task/${tid}/${name}`, 'utf8').trim();
	} catch {
		return undefined;
	}
}

// Kernel-side view of one thread. Every field is best-effort and reported individually, since
// wchan/syscall need ptrace read access that a hardened container may deny while stat is open.
function finiteOrUndefined(value?: any) {
	const number = Number(value);
	return Number.isFinite(number) ? number : undefined;
}

function readOsThreadState(tid?: any) {
	const thread: any = { tid };
	const stat = readTaskFile(tid, 'stat');
	if (stat !== undefined) {
		// Fields after the parenthesized comm, so state is [0], utime/stime [11]/[12], starttime [19].
		const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
		thread.state = fields[0];
		const utime = finiteOrUndefined(fields[11]);
		const stime = finiteOrUndefined(fields[12]);
		if (utime !== undefined && stime !== undefined) thread.cpuTicks = utime + stime;
		thread.startTime = fields[19];
	}
	const wchan = readTaskFile(tid, 'wchan');
	if (wchan !== undefined) thread.wchan = wchan;
	// First token only: the syscall number, "running", or -1 (blocked outside a syscall). The
	// remainder is argument registers and the stack/instruction pointers, which don't belong in a log.
	const syscall = readTaskFile(tid, 'syscall');
	if (syscall !== undefined) thread.syscall = syscall.split(' ')[0];
	const status = readTaskFile(tid, 'status');
	if (status !== undefined) {
		thread.voluntarySwitches = finiteOrUndefined(/^voluntary_ctxt_switches:\s*(\d+)/m.exec(status)?.[1]);
		thread.nonvoluntarySwitches = finiteOrUndefined(/^nonvoluntary_ctxt_switches:\s*(\d+)/m.exec(status)?.[1]);
	}
	return thread;
}

function snapshotWorkerThread(worker?: any) {
	const snapshot: any = { at: Date.now() };
	if (worker.resources?.updated) snapshot.sinceResourceReport = snapshot.at - worker.resources.updated;
	const eventLoop = worker.performance?.eventLoopUtilization?.();
	if (eventLoop) snapshot.eventLoop = { idle: eventLoop.idle, active: eventLoop.active };
	if (worker.osThreadId) snapshot.osThread = readOsThreadState(worker.osThreadId);
	return snapshot;
}

function describeThreadState(thread?: any) {
	return `state=${thread.state ?? '?'} wchan=${thread.wchan ?? '?'} syscall=${thread.syscall ?? '?'}`;
}

function describeSnapshot(snapshot?: any) {
	const parts: any = [
		snapshot.sinceResourceReport === undefined
			? 'no resource report received'
			: `last resource report ${snapshot.sinceResourceReport}ms ago`,
	];
	if (snapshot.eventLoop)
		parts.push(
			`event loop active ${Math.round(snapshot.eventLoop.active)}ms idle ${Math.round(snapshot.eventLoop.idle)}ms`
		);
	const thread = snapshot.osThread;
	if (!thread) parts.push('os thread state unavailable');
	else
		parts.push(
			`os tid ${thread.tid} ${describeThreadState(thread)} cpuTicks=${thread.cpuTicks ?? '?'} ctxtSwitches=${thread.voluntarySwitches ?? '?'}/${thread.nonvoluntarySwitches ?? '?'}`
		);
	return parts.join('; ');
}

function describeDelta(before?: any, after?: any) {
	return Number.isFinite(before) && Number.isFinite(after) ? `+${after - before}` : '?';
}

function describeProgress(first?: any, second?: any) {
	const parts: any = [];
	if (first.eventLoop && second.eventLoop)
		parts.push(
			`event loop active +${Math.round(second.eventLoop.active - first.eventLoop.active)}ms idle +${Math.round(second.eventLoop.idle - first.eventLoop.idle)}ms`
		);
	const before = first.osThread;
	const after = second.osThread;
	if (before && after)
		parts.push(
			`cpuTicks ${describeDelta(before.cpuTicks, after.cpuTicks)} ctxtSwitches ${describeDelta(before.voluntarySwitches, after.voluntarySwitches)}/${describeDelta(before.nonvoluntarySwitches, after.nonvoluntarySwitches)} ${describeThreadState(after)}`
		);
	return parts.join('; ');
}

// A blocked event loop cannot report itself; two kernel-state samples a second apart separate
// "parked on a lock" (no CPU ticks, no context switches) from "spinning".
const STUCK_WORKER_SAMPLE_INTERVAL_MS = 1000;
const STUCK_WORKER_DIAGNOSTIC_COOLDOWN_MS = 30000;
function logStuckWorkerDiagnostics(worker?: any) {
	if (!worker || !workers.includes(worker)) return;
	const now = Date.now();
	if (worker.stuckDiagnosticAt !== undefined && now - worker.stuckDiagnosticAt < STUCK_WORKER_DIAGNOSTIC_COOLDOWN_MS)
		return;
	worker.stuckDiagnosticAt = now;
	const threadId = worker.threadId; // Node resets it to -1 once the worker exits
	const first = snapshotWorkerThread(worker);
	harperLogger.warn(`Worker thread ${threadId} at ack timeout: ${describeSnapshot(first)}`);
	if (!first.eventLoop && !first.osThread) return;
	setTimeout(() => {
		if (!workers.includes(worker)) {
			harperLogger.warn(`Worker thread ${threadId} exited before its follow-up sample`);
			return;
		}
		const second = snapshotWorkerThread(worker);
		// A recycled tid after a thread exit would attribute another thread's activity to this worker.
		if (second.osThread && second.osThread.startTime !== first.osThread?.startTime) second.osThread = undefined;
		harperLogger.warn(
			`Worker thread ${threadId} over the next ${second.at - first.at}ms: ${describeProgress(first, second) || 'no further state available'}`
		);
	}, STUCK_WORKER_SAMPLE_INTERVAL_MS).unref();
}

function sendThreadInfo(targetWorker?: any) {
	targetWorker.postMessage({
		type: THREAD_INFO,
		workers: getChildWorkerInfo(),
	});
}

function getChildWorkerInfo() {
	let now = Date.now();
	return workers.map((worker) => ({
		threadId: worker.threadId,
		name: worker.name,
		application: worker.application,
		heapTotal: worker.resources?.heapTotal,
		heapUsed: worker.resources?.heapUsed,
		externalMemory: worker.resources?.external,
		arrayBuffers: worker.resources?.arrayBuffers,
		sinceLastUpdate: now - worker.resources?.updated,
		...worker.recentELU,
	}));
}

/** Record update from worker on stats that it self-reports
 *
 * @param worker
 * @param message
 */
function recordResourceReport(worker?: any, message?: any) {
	worker.resources = message;
	// we want to record when this happens so we know if it has reported recently
	worker.resources.updated = Date.now();
}

/**
 * Milliseconds since `worker` last turned its event loop over, measured by its 1 s resource report: a
 * loop that has stopped yielding cannot post one. Before the first report, the time since the worker was
 * started; undefined only for a worker object this thread did not start.
 */
function sinceLastWorkerReport(worker?: any, now = Date.now()): number | undefined {
	const since = worker?.resources?.updated ?? worker?.startedAt;
	return since > 0 ? now - since : undefined;
}

function setMonitorListener(listener?: any) {
	workerHooks.monitorListener = listener;
}

const MONITORING_INTERVAL = 1000;

// See server/threads/DESIGN.md.
const PINNED_ELU_UTILIZATION_THRESHOLD = 0.99;
const PINNED_ELU_SUSTAINED_MS = 30_000;
const PINNED_ELU_SUSTAINED_TICKS = Math.ceil(PINNED_ELU_SUSTAINED_MS / MONITORING_INTERVAL);
export { PINNED_ELU_UTILIZATION_THRESHOLD };
export { PINNED_ELU_SUSTAINED_TICKS };

function describePinnedWorker(worker?: any) {
	const identity = [worker.name, worker.application].filter(Boolean).join('/');
	return `Worker thread ${worker.threadId}${identity ? ` (${identity})` : ''}`;
}

function checkPinnedWorkerELU(worker?: any, recentELU?: any) {
	const { utilization } = recentELU;
	// idle can briefly read negative while a worker tears down, producing a nonsense ratio
	// outside [0, 1]; treat that tick as unmeasured rather than counting or resetting on it.
	if (!(utilization >= 0 && utilization <= 1)) return;
	if (utilization >= PINNED_ELU_UTILIZATION_THRESHOLD) {
		worker.pinnedELUTicks = (worker.pinnedELUTicks || 0) + 1;
		if (worker.pinnedELUTicks === PINNED_ELU_SUSTAINED_TICKS) {
			worker.pinnedELUWarned = true;
			harperLogger.warn(
				`${describePinnedWorker(worker)} event loop utilization has been pinned at ${Math.round(utilization * 100)}% for ${PINNED_ELU_SUSTAINED_MS / 1000}s; the worker may be wedged`
			);
		}
	} else {
		if (worker.pinnedELUWarned)
			harperLogger.warn(
				`${describePinnedWorker(worker)} event loop utilization has recovered to ${Math.round(utilization * 100)}% after being pinned`
			);
		worker.pinnedELUTicks = 0;
		worker.pinnedELUWarned = false;
	}
}

function sampleWorkerELU(worker?: any) {
	if (!isBun && worker.performance?.eventLoopUtilization) {
		let current_ELU = worker.performance.eventLoopUtilization();
		let recent_ELU;
		// Excludes Node's pre-online placeholder ({ idle: 0, active: 0 }, truthy but not a real
		// sample) as well as a worker's first real sample, which is a lifetime total, not a 1s delta.
		const hadBaseline = worker.lastTotalELU?.active > 0 || worker.lastTotalELU?.idle > 0;
		if (hadBaseline) {
			// get the difference between current and last to determine the last second of utilization
			recent_ELU = worker.performance.eventLoopUtilization(current_ELU, worker.lastTotalELU);
		} else {
			recent_ELU = current_ELU;
		}
		worker.lastTotalELU = current_ELU;
		worker.recentELU = recent_ELU;
		if (hadBaseline) checkPinnedWorkerELU(worker, recent_ELU);
	} else {
		// Bun doesn't support eventLoopUtilization, use a default idle value
		worker.recentELU = worker.recentELU || { idle: 1, active: 0, utilization: 0 };
	}
}

let monitoring = false;
function startMonitoring() {
	if (monitoring) return;
	monitoring = true;
	// we periodically get the event loop utilitization so we have a reasonable time frame to check the recent
	// utilization levels (last second) and so we don't have to make these calls to frequently
	setInterval(() => {
		for (let worker of workers) sampleWorkerELU(worker);
		if (workerHooks.monitorListener) workerHooks.monitorListener();
	}, MONITORING_INTERVAL).unref();
}
const REPORTING_INTERVAL = 1000;

if (parentPort && workerData?.addPorts) {
	// Main thread always has threadId 0 (worker_threads convention). Stamp it on
	// parentPort so sendToThread(0, ...) and similar lookups can route back to main.
	// @ts-expect-error - stamping threadId on MessagePort for routing purposes
	parentPort.threadId = 0;
	addPort(parentPort);
	const osThreadId = getOsThreadId();
	if (osThreadId !== undefined) parentPort.postMessage({ type: OS_THREAD_ID, osThreadId });
	for (let i = 0, l = workerData.addPorts.length; i < l; i++) {
		let port: any = workerData.addPorts[i];
		port.threadId = workerData.addThreadIds[i];
		addPort(port, false, workerData.addPortIsJobWorkers?.[i]);
	}
	setInterval(() => {
		// post our memory usage as a resource report, reporting our memory usage
		let memoryUsage = process.memoryUsage();
		parentPort.postMessage({
			type: RESOURCE_REPORT,
			heapTotal: memoryUsage.heapTotal,
			heapUsed: memoryUsage.heapUsed,
			external: memoryUsage.external,
			arrayBuffers: memoryUsage.arrayBuffers,
		});
	}, REPORTING_INTERVAL).unref();
	getThreadInfo = (timeoutMs) =>
		new Promise<any>((resolve, reject) => {
			// Request thread info from the parent thread and wait for it to respond with info on all threads.
			let timeout;
			parentPort.on('message', receiveThreadInfo);
			try {
				parentPort.postMessage({ type: REQUEST_THREAD_INFO });
			} catch (error) {
				cleanup();
				reject(error);
				return;
			}
			function receiveThreadInfo(message?: any) {
				if (message.type === THREAD_INFO) {
					cleanup();
					resolve(message.workers);
				}
			}
			function cleanup() {
				if (timeout) clearTimeout(timeout);
				parentPort.off('message', receiveThreadInfo);
			}
			if (timeoutMs != null) {
				timeout = setTimeout(() => {
					cleanup();
					const error: any = new Error(`Timed out waiting for thread information after ${timeoutMs}ms`);
					error.code = 'ERR_THREAD_INFO_TIMEOUT';
					reject(error);
				}, timeoutMs);
			}
		});
	let nextRunningIsolatedApplicationsRequestId = 0;
	getRunningIsolatedApplications = (timeoutMs) =>
		new Promise<any>((resolve, reject) => {
			const requestId = ++nextRunningIsolatedApplicationsRequestId;
			let timeout;
			parentPort.on('message', receiveApplications);
			try {
				parentPort.postMessage({ type: REQUEST_RUNNING_ISOLATED_APPLICATIONS, requestId });
			} catch (error) {
				cleanup();
				reject(error);
				return;
			}
			function receiveApplications(message?: any) {
				if (message.type === RUNNING_ISOLATED_APPLICATIONS && message.requestId === requestId) {
					cleanup();
					resolve(message.applications);
				}
			}
			function cleanup() {
				if (timeout) clearTimeout(timeout);
				parentPort.off('message', receiveApplications);
			}
			if (timeoutMs != null) {
				timeout = setTimeout(() => {
					cleanup();
					const error: any = new Error(`Timed out waiting for isolated application topology after ${timeoutMs}ms`);
					error.code = 'ERR_ISOLATED_APPLICATIONS_TIMEOUT';
					reject(error);
				}, timeoutMs);
			}
		});
	let awaitTerminationRequestId = 0;
	awaitProcessGroupTermination = (ownerThreadId, signal) =>
		new Promise<any>((resolve) => {
			// Deliberately no timeout: a contender must not reclaim a dead owner's lock while its
			// process group might still be alive and mutating files, so this mirrors the unbounded
			// wait Application.ts's waitForConfirmedTermination uses for the same reason. A caller
			// that needs its own bound (isThreadRunning) passes `signal` so this listener still gets
			// torn down when that caller gives up, instead of leaking for the life of the worker.
			const requestId = ++awaitTerminationRequestId;
			parentPort.on('message', receiveConfirmation);
			signal?.addEventListener('abort', cleanup, { once: true });
			parentPort.postMessage({ type: AWAIT_PROCESS_GROUP_TERMINATION, ownerThreadId, requestId });
			function cleanup() {
				parentPort.off('message', receiveConfirmation);
			}
			function receiveConfirmation(message?: any) {
				if (message.type === PROCESS_GROUP_TERMINATION_CONFIRMED && message.requestId === requestId) {
					cleanup();
					resolve(undefined);
				}
			}
		});
} else {
	getThreadInfo = getChildWorkerInfo;
	getRunningIsolatedApplications = isMainThread
		? () => workerHooks.runningApplications()
		: () => {
				const error: any = new Error('No channel to the main thread for isolated application topology');
				error.code = 'ERR_ISOLATED_APPLICATIONS_UNAVAILABLE';
				return Promise.reject(error);
			};
	awaitProcessGroupTermination = (ownerThreadId) =>
		pendingProcessGroupTerminations.get(ownerThreadId) ?? Promise.resolve(undefined);
}
export { getThreadInfo };
export { getRunningIsolatedApplications };

// Listeners notified when a connected thread's port closes (worker exit/restart), so
// modules holding per-thread state (e.g. registeredOperations' registry and in-flight
// forwards) can clean up.
function onThreadExit(listener?: any) {
	threadExitListeners.push(listener);
}

// Thread ids already reported to threadExitListeners, so a dead worker is only reported once
// regardless of which of the two removal paths below observes it first. Node worker_threads
// ids are monotonically increasing and never reused within a process, so this never needs
// pruning (unbounded growth is one entry per worker restart over the process lifetime).
const notifiedDeadThreadIds: any = new Set();
const processGroupsByThread: any = new Map();
// A dead thread's process groups are killed asynchronously (SIGKILL/taskkill only queue the
// request). While that termination is in flight, isThreadRunning must keep reporting the owner
// as alive — otherwise a contender can delete the dead worker's lock claim and start a new
// preparation before its old process tree is confirmed gone, reopening the concurrent-writer
// window component-preparation locking exists to close.
const pendingProcessGroupTerminations: any = new Map();
const PROCESS_GROUP_TERMINATION_POLL_MS = 25;
const ZOMBIE_GROUP_MEMBER_SCAN_INTERVAL_MS = 1000;
const PROCESS_GROUP_LIVENESS_WARNING_MS = 30000;
// Bounds isThreadRunning's own wait (below); Application.ts's waitForConfirmedTermination stays
// deliberately unbounded.
const THREAD_RUNNING_TERMINATION_BACKSTOP_MS = PROCESS_GROUP_LIVENESS_WARNING_MS;
const zombieGroupScanTimes: any = new Map();
const processGroupLivenessStates: any = new Map();
// When each group's root was registered — by then it was already running, which is what lets the
// Windows scan tell our root from a later process that recycled its PID.
const processGroupSpawnedAt: any = new Map();
let processGroupRegistrationGeneration = 0;

function processGroupExists(processGroupId?: any) {
	try {
		process.kill(-processGroupId, 0);
		return true;
	} catch (error) {
		return error.code === 'EPERM';
	}
}

function processProbeError(error?: any) {
	return error?.code ?? error?.message ?? String(error ?? 'unknown error');
}

function processGroupLeaderState(processGroupId?: any, platform?: any, readStat?: any) {
	if (platform !== 'linux') {
		return { state: 'unknown', reason: `zombie-process detection is unavailable on ${platform}` };
	}
	let stat;
	try {
		stat = readStat(`/proc/${processGroupId}/stat`, 'utf8');
	} catch (error) {
		if (error.code === 'ENOENT' || error.code === 'ESRCH') return { state: 'missing' };
		return {
			state: 'unknown',
			reason: `reading /proc/${processGroupId}/stat failed (${processProbeError(error)})`,
		};
	}
	const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
	if (Number(fields[2]) !== processGroupId) return { state: 'missing' };
	return { state: fields[0] === 'Z' ? 'zombie' : 'alive' };
}

function scanLinuxProcessGroup(processGroupId?: any, readDirectory?: any, readStat?: any) {
	let processIds;
	try {
		processIds = readDirectory('/proc');
	} catch (error) {
		return {
			isAlive: null,
			reason: `reading /proc failed (${processProbeError(error)})`,
		};
	}
	for (const processId of processIds) {
		if (!/^\d+$/.test(processId)) continue;
		let stat;
		try {
			stat = readStat(`/proc/${processId}/stat`, 'utf8');
		} catch (error) {
			if (error.code === 'ENOENT' || error.code === 'ESRCH') continue; // already gone
			// EACCES/EPERM (e.g. hidepid/ProtectProc) can only happen on a pid we don't own — we
			// spawned our own group's members as this same user, so their stat is always readable —
			// so it's not one of ours. Anything else is genuinely unknown, not "not ours".
			if (error.code === 'EACCES' || error.code === 'EPERM') continue;
			return {
				isAlive: null,
				reason: `reading /proc/${processId}/stat failed (${processProbeError(error)})`,
			};
		}
		const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
		const pgrp = Number(fields[2]);
		if (!Number.isFinite(pgrp)) {
			return { isAlive: null, reason: `/proc/${processId}/stat had an unparseable process-group field` };
		}
		if (pgrp !== processGroupId) continue;
		if (fields[0] !== 'Z') return { isAlive: true, reason: `a live member was observed at pid ${processId}` };
	}
	return { isAlive: false };
}

function keepProcessGroupAlive(processGroupId?: any, reason?: any, observationTime?: any, warn?: any) {
	let livenessState = processGroupLivenessStates.get(processGroupId);
	if (!livenessState) {
		livenessState = { observedAt: observationTime, reason, warned: false };
		processGroupLivenessStates.set(processGroupId, livenessState);
	} else {
		livenessState.reason = reason;
	}
	if (!livenessState.warned && observationTime - livenessState.observedAt >= PROCESS_GROUP_LIVENESS_WARNING_MS) {
		livenessState.warned = true;
		warn(
			`Process group ${processGroupId} termination remains unconfirmed after ${PROCESS_GROUP_LIVENESS_WARNING_MS}ms: ${livenessState.reason}`
		);
	}
	return true;
}

function clearProcessGroupLivenessState(processGroupId?: any) {
	zombieGroupScanTimes.delete(processGroupId);
	processGroupLivenessStates.delete(processGroupId);
}

function isProcessGroupAlive(processGroupId?: any, options?: any) {
	const platform = options?.platform ?? process.platform;
	const groupExists = options?.processGroupExists ?? processGroupExists;
	const readDirectory = options?.readDirectory ?? readdirSync;
	const readStat = options?.readStat ?? readFileSync;
	const observationTime = options?.now?.() ?? performance.now();
	const warn = options?.warn ?? ((message) => harperLogger.warn(message));
	if (!groupExists(processGroupId)) {
		clearProcessGroupLivenessState(processGroupId);
		return false;
	}
	const leaderState = processGroupLeaderState(processGroupId, platform, readStat);
	if (leaderState.state === 'alive')
		return keepProcessGroupAlive(processGroupId, 'the process-group leader is still alive', observationTime, warn);
	if (leaderState.state === 'unknown')
		return keepProcessGroupAlive(processGroupId, leaderState.reason, observationTime, warn);
	const scanTime = observationTime;
	const lastScan = zombieGroupScanTimes.get(processGroupId);
	if (lastScan !== undefined && scanTime >= lastScan && scanTime - lastScan < ZOMBIE_GROUP_MEMBER_SCAN_INTERVAL_MS) {
		const reason = processGroupLivenessStates.get(processGroupId)?.reason ?? 'the previous Linux scan is still current';
		return keepProcessGroupAlive(processGroupId, reason, observationTime, warn);
	}
	zombieGroupScanTimes.set(processGroupId, scanTime);
	let scanResult = scanLinuxProcessGroup(processGroupId, readDirectory, readStat);
	if (scanResult.isAlive !== false)
		return keepProcessGroupAlive(processGroupId, scanResult.reason, observationTime, warn);
	// A second snapshot catches a member omitted after forking inside the first readdir/stat window.
	// It narrows rather than closes the race because the second synchronous pass has the same gap.
	scanResult = scanLinuxProcessGroup(processGroupId, readDirectory, readStat);
	if (scanResult.isAlive !== false)
		return keepProcessGroupAlive(processGroupId, scanResult.reason, observationTime, warn);
	clearProcessGroupLivenessState(processGroupId);
	return false;
}

function processGroupIsAlive(processGroupId?: any) {
	return isProcessGroupAlive(processGroupId);
}

async function waitForProcessGroupExit(processGroupId?: any, registration?: any) {
	while (true) {
		const currentRegistration = processGroupSpawnedAt.get(processGroupId);
		if (currentRegistration !== undefined && currentRegistration !== registration) return;
		if (!processGroupIsAlive(processGroupId)) return;
		await delay(PROCESS_GROUP_TERMINATION_POLL_MS);
	}
}

// The initial taskkill in terminateProcessGroupsForThread is fired synchronously (required so
// that call still works from a process `exit` handler). A nonzero exit there is ambiguous between
// a real failure and the target having already exited, so only a reported success bounds the
// root's lifetime up front (a terminated process cannot spawn); otherwise the scan latches the
// root's exit itself, re-terminating the root while it is still found running as ours. Either
// way the wait confirms via the process table — reclamation must not proceed on a guess. The
// root was created inside the spawner's spawn() call, whose start and return times travel with the
// registration so the cross-thread hop adds nothing to the window before it.
function waitForWindowsGroupExit(processGroupId?: any, spawn?: any, killedAt?: any) {
	return confirmWindowsProcessTreeGone(
		{
			rootPid: processGroupId,
			rootKnownAt: spawn?.spawnedAt ?? killedAt ?? Date.now(),
			rootStartedWithinMs:
				spawn?.spawnStartedAt !== undefined ? spawn.spawnedAt - spawn.spawnStartedAt : ROOT_SPAWN_ALLOWANCE_MS,
			rootExitedAt: killedAt,
		},
		{ pollMs: PROCESS_GROUP_TERMINATION_POLL_MS, label: `process group ${processGroupId}` }
	);
}

function addProcessGroup(
	ownerThreadId?: any,
	processGroupId?: any,
	spawnedAt?: any,
	spawnStartedAt?: any,
	registrationGeneration?: any
) {
	if (!Number.isInteger(processGroupId) || processGroupId <= 0) return;
	const previousRegistration = processGroupSpawnedAt.get(processGroupId);
	if (
		previousRegistration &&
		(previousRegistration.ownerThreadId !== ownerThreadId ||
			previousRegistration.registrationGeneration !== registrationGeneration)
	) {
		clearProcessGroupLivenessState(processGroupId);
	}
	let processGroups = processGroupsByThread.get(ownerThreadId);
	if (!processGroups) processGroupsByThread.set(ownerThreadId, (processGroups = new Set()));
	processGroups.add(processGroupId);
	// The map is keyed by PID, which the OS reuses the instant a process exits. Owner distinguishes
	// threads; generation distinguishes two children of the same thread that receive the same PID.
	processGroupSpawnedAt.set(processGroupId, {
		ownerThreadId,
		registrationGeneration,
		spawnedAt: Number.isFinite(spawnedAt) ? spawnedAt : Date.now(),
		spawnStartedAt: Number.isFinite(spawnStartedAt) && spawnStartedAt <= spawnedAt ? spawnStartedAt : undefined,
	});
}

function removeProcessGroup(ownerThreadId?: any, processGroupId?: any, registrationGeneration?: any) {
	const currentRegistration = processGroupSpawnedAt.get(processGroupId);
	const sameOwnerNewerGeneration =
		currentRegistration?.ownerThreadId === ownerThreadId &&
		currentRegistration.registrationGeneration !== registrationGeneration;
	if (!sameOwnerNewerGeneration) {
		const processGroups = processGroupsByThread.get(ownerThreadId);
		if (processGroups?.delete(processGroupId) && processGroups.size === 0) {
			processGroupsByThread.delete(ownerThreadId);
		}
	}
	if (currentRegistration?.ownerThreadId !== ownerThreadId || sameOwnerNewerGeneration) return;
	clearProcessGroupLivenessState(processGroupId);
	processGroupSpawnedAt.delete(processGroupId);
}

// Returns a promise that resolves once every process group tracked for `ownerThreadId` is
// confirmed terminated. Callers that only need to fire the termination (e.g. the `exit` handler
// below) can ignore the returned promise; isThreadRunning awaits it before declaring a dead
// owner reclaimable. On POSIX the kill signal for every group is sent synchronously, before any
// `await` — this runs from a process `exit` handler too, where nothing queued after a suspension
// point is guaranteed to run, and a process-group SIGKILL is directed at the group id, not a PID
// Windows could have already reissued. On Windows a synchronous `taskkill /pid` has no such
// process-group semantics — a PID whose process already exited is indistinguishable from one that
// never will be, so an unconditional pre-kill can hit whatever now holds a recycled PID (the exact
// harper#2273 unrelated-process kill this module exists to prevent). `fromExitHandler` restricts
// that blind pre-kill to the one caller that genuinely cannot await anything first (a synchronous
// scan via spawnSync before killing is possible there too, just not done); every other
// caller lets the identity-checked confirmation loop below issue the first kill, after its own
// scan has verified who the PID currently belongs to — UNLESS the process itself is already
// shutting down (`processShuttingDown`, set before a restart tears its workers down too): that
// path has no guarantee the async loop gets even one scan in before `process.exit()` runs, and by
// then this function has already dropped the registration the exit handler would otherwise have
// caught, so the blind kill has to fire here instead.
function terminateProcessGroupsForThread(ownerThreadId?: any, { fromExitHandler = false } = {}) {
	const processGroups = processGroupsByThread.get(ownerThreadId);
	if (!processGroups) return pendingProcessGroupTerminations.get(ownerThreadId) ?? Promise.resolve(undefined);
	processGroupsByThread.delete(ownerThreadId);
	// Membership is not ownership: a PID is reusable the moment its process exits.
	const groupIds = [...processGroups].filter((processGroupId) => {
		if (processGroupSpawnedAt.get(processGroupId)?.ownerThreadId === ownerThreadId) return true;
		harperLogger.warn(
			`Not terminating process group ${processGroupId} for thread ${ownerThreadId}: it is no longer registered to this thread`
		);
		return false;
	});
	const killedAt: any = new Map();
	for (const processGroupId of groupIds) {
		try {
			if (process.platform === 'win32') {
				if (!fromExitHandler && !processShuttingDown) continue;
				const result = spawnSync('taskkill', ['/pid', String(processGroupId), '/T', '/F'], {
					stdio: 'ignore',
					windowsHide: true,
				});
				if (result.status === 0) killedAt.set(processGroupId, Date.now());
			} else {
				process.kill(-processGroupId, 'SIGKILL');
			}
		} catch (error) {
			if (error.code !== 'ESRCH') harperLogger.warn(`Failed to terminate process group ${processGroupId}:`, error);
		}
	}
	const termination = Promise.all(
		groupIds.map((processGroupId) => {
			const registration = processGroupSpawnedAt.get(processGroupId);
			const wait =
				process.platform === 'win32'
					? waitForWindowsGroupExit(processGroupId, registration, killedAt.get(processGroupId))
					: waitForProcessGroupExit(processGroupId, registration);
			return wait.finally(() => {
				if (processGroupSpawnedAt.get(processGroupId) === registration) {
					processGroupSpawnedAt.delete(processGroupId);
				}
			});
		})
	).finally(() => {
		if (pendingProcessGroupTerminations.get(ownerThreadId) === termination) {
			pendingProcessGroupTerminations.delete(ownerThreadId);
		}
	});
	pendingProcessGroupTerminations.set(ownerThreadId, termination);
	return termination;
}

// `spawnedAt` / `spawnStartedAt`: the caller's clock as its spawn() of the group's root returned and
// as it was called — the root was created between the two.
function registerProcessGroup(processGroupId?: any, spawnedAt: any = Date.now(), spawnStartedAt?: any) {
	const registrationGeneration = ++processGroupRegistrationGeneration;
	if (isMainThread) addProcessGroup(threadId, processGroupId, spawnedAt, spawnStartedAt, registrationGeneration);
	else {
		parentPort?.postMessage({
			type: REGISTER_PROCESS_GROUP,
			processGroupId,
			spawnedAt,
			spawnStartedAt,
			registrationGeneration,
		});
	}
	return registrationGeneration;
}

function unregisterProcessGroup(processGroupId?: any, registrationGeneration?: any) {
	if (isMainThread) removeProcessGroup(threadId, processGroupId, registrationGeneration);
	else parentPort?.postMessage({ type: UNREGISTER_PROCESS_GROUP, processGroupId, registrationGeneration });
}

class ProcessGroupTerminationUnconfirmedError extends Error {
	code = 'ERR_PROCESS_GROUP_TERMINATION_UNCONFIRMED';
	constructor(ownerThreadId, timeoutMs) {
		super(`Thread ${ownerThreadId}'s process-group termination could not be confirmed after ${timeoutMs}ms`);
		this.name = 'ProcessGroupTerminationUnconfirmedError';
	}
}

// Bounds awaitProcessGroupTermination for isThreadRunning below. Throws rather than resolving to
// "not running": componentPreparationLock's ownerIsAlive/ownerLivenessConfirmed already treat a
// throwing isOwnerAlive as "can't confirm — don't steal the claim, don't renew the deadline", so
// the lock's own bounded wait is what eventually fails the waiter.
async function awaitConfirmedProcessGroupTermination(ownerThreadId?: any) {
	const abortController: any = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		abortController.abort();
	}, THREAD_RUNNING_TERMINATION_BACKSTOP_MS);
	timer.unref?.();
	try {
		await Promise.race([
			awaitProcessGroupTermination(ownerThreadId, abortController.signal),
			new Promise<any>((resolve) => abortController.signal.addEventListener('abort', resolve, { once: true })),
		]);
	} finally {
		clearTimeout(timer);
	}
	if (timedOut) {
		harperLogger.warn(
			`Thread ${ownerThreadId}'s process-group termination could not be confirmed after ${THREAD_RUNNING_TERMINATION_BACKSTOP_MS}ms`
		);
		throw new ProcessGroupTerminationUnconfirmedError(ownerThreadId, THREAD_RUNNING_TERMINATION_BACKSTOP_MS);
	}
}

async function isThreadRunning(ownerThreadId?: any, timeoutMs: any = THREAD_INFO_REQUEST_TIMEOUT_MS) {
	if (ownerThreadId === threadId || ownerThreadId === 0) return true;
	if ((await getThreadInfo(timeoutMs)).some((worker) => worker.threadId === ownerThreadId)) return true;
	// The thread itself is gone, but it may still own process groups whose forced termination is
	// in flight — wait for that to be confirmed before reporting the owner as reclaimable.
	await awaitConfirmedProcessGroupTermination(ownerThreadId);
	return false;
}

if (isMainThread) {
	process.on('exit', () => {
		for (const ownerThreadId of [...processGroupsByThread.keys()])
			terminateProcessGroupsForThread(ownerThreadId, { fromExitHandler: true });
	});
}

/**
 * Whether a thread has already been reported dead. Sync, unlike `isThreadRunning`, because it only
 * reads the tombstone `notifyThreadExit` records below — callers on the exit path need an answer
 * without awaiting process-group confirmation.
 */
function hasThreadExited(threadId?: any) {
	return notifiedDeadThreadIds.has(threadId);
}

function notifyThreadExit(deadThreadId?: any) {
	if (deadThreadId == null || notifiedDeadThreadIds.has(deadThreadId)) return;
	notifiedDeadThreadIds.add(deadThreadId);
	handleDatabaseDropPreparationOwnerExit(deadThreadId);
	for (const listener of threadExitListeners) {
		try {
			listener(deadThreadId);
		} catch (error) {
			harperLogger.error(error);
		}
	}
}

function removePort(port?: any, deadThreadId?: any) {
	// A sibling may already have announced this dead thread and removed its port. Process-group
	// cleanup must still run when the authoritative close/exit event reaches this thread.
	if (deadThreadId != null) terminateProcessGroupsForThread(deadThreadId);
	const exitConfirmed = !port.close;
	settleAcknowledgementsForClosedPort(port, port.jobCleanupComplete === true, exitConfirmed);
	const idx = connectedPorts.indexOf(port);
	if (idx === -1) return;
	connectedPorts.splice(idx, 1);
	if (deadThreadId != null) notifyThreadExit(deadThreadId);
	// Notify remaining peers to remove this dead sibling port. In Bun, sibling
	// MessagePorts don't emit 'close' when a peer worker exits, so we broadcast
	// a REMOVE_PORT message from here (which fires reliably on Worker 'exit')
	// instead. This is also harmless on Node.js — peers that already cleaned up
	// via 'close' will simply find threadId missing and skip the splice.
	if (deadThreadId != null) {
		for (let remainingPort of connectedPorts) {
			try {
				remainingPort.postMessage({
					type: REMOVE_PORT,
					threadId: deadThreadId,
					jobCleanupComplete: port.jobCleanupComplete === true,
					exitConfirmed,
				});
			} catch {
				// port may already be dead; ignore
			}
		}
	}
}

function addPort(port?: any, keepRef?: any, isJobWorker?: any) {
	if (isJobWorker) port.isJobWorker = true;
	connectedPorts.push(port);
	// Capture threadId now — Bun resets port.threadId to -1 by the time 'exit' fires.
	const portThreadId = port.threadId;
	port
		.on('message', (message) => {
			if (message.type === REGISTER_PROCESS_GROUP) {
				addProcessGroup(
					portThreadId,
					message.processGroupId,
					message.spawnedAt,
					message.spawnStartedAt,
					message.registrationGeneration
				);
			} else if (message.type === UNREGISTER_PROCESS_GROUP) {
				removeProcessGroup(portThreadId, message.processGroupId, message.registrationGeneration);
			} else if (message.type === hdbTerms.ITC_EVENT_TYPES.JOB_CLEANUP_COMPLETE) {
				port.jobCleanupComplete = true;
				settleAcknowledgementsForClosedPort(port, true);
			} else if (message.type === ADDED_PORT) {
				message.port.threadId = message.threadId;
				addPort(message.port, false, message.isJobWorker);
			} else if (message.type === ACKNOWLEDGEMENT) {
				let completion = awaitingResponses.get(message.id);
				if (completion) {
					completion(message);
				}
			} else if (message.type === REMOVE_PORT) {
				const removedPort = connectedPorts.find((candidate) => candidate.threadId === message.threadId);
				if (removedPort && !removedPort.close && !message.exitConfirmed) return;
				settleAcknowledgementsForClosedThread(
					message.threadId,
					message.jobCleanupComplete === true,
					message.exitConfirmed === true
				);
				if (removedPort) {
					if (message.jobCleanupComplete) removedPort.jobCleanupComplete = true;
					settleAcknowledgementsForClosedPort(removedPort, removedPort.jobCleanupComplete === true);
					connectedPorts.splice(connectedPorts.indexOf(removedPort), 1);
				}
				// A sibling's port-to-the-dead-worker can close (and broadcast this) before this
				// thread's OWN port to that worker fires its 'close'/'exit' — at which point
				// removePort() would no-op (already spliced) and threadExitListeners would never
				// fire. Notify here too; notifyThreadExit dedupes so it isn't reported twice.
				notifyThreadExit(message.threadId);
			} else {
				notifyMessageListeners(message, port);
			}
		})
		.on('close', () => {
			// A worker's parentPort closing is this worker leaving, not main exiting (server/threads/DESIGN.md).
			removePort(port, port === parentPort ? undefined : portThreadId);
		})
		.on('exit', () => {
			// Let a cleanup proof already queued by the worker reach this port before exit becomes
			// authoritative. The next turn still fails closed if no proof arrives.
			if (port.isJobWorker && !port.jobCleanupComplete) setImmediate(() => removePort(port, portThreadId));
			else removePort(port, portThreadId);
		});
	if (keepRef) port.refCount = 100;
	else port.unref();
}
function notifyMessageListeners(message?: any, port?: any) {
	for (let listener of messageListeners) {
		listener(message, port);
	}
	if (message.type) {
		let listeners = listenersByType.get(message.type);
		if (listeners) {
			for (let listener of listeners) {
				try {
					listener(message, port);
				} catch (error) {
					harperLogger.error(error);
				}
			}
		} else if (listeners !== null) {
			// null means it is registered for a later listener
			harperLogger.warn?.(`No listener registered for worker message type ${message.type}, queuing message`);
			let messages = messagesQueuedByType.get(message.type);
			if (!messages) {
				messagesQueuedByType.set(message.type, (messages = []));
			}
			messages.push(message);
		}
	}
}
export let watchDir;
if (isMainThread) {
	let beforeRestart, queuedRestart;
	let changedFiles: any = new Set();
	const ignoredPaths: any = ['node_modules', '.git'];
	watchDir = async (dir, beforeRestartCallback) => {
		if (beforeRestartCallback) beforeRestart = beforeRestartCallback;
		const watchTarget = resolveWatchTarget(dir);
		let usingPolling = watchTarget.mustPoll;
		let liveWatcher;
		const openWatcher = () => {
			const opened = (liveWatcher = guardedWatch(watchTarget.path, {
				persistent: false,
				...(usingPolling ? DIRECTORY_POLLING_FALLBACK_OPTIONS : {}),
				ignored: (path) => {
					return ignoredPaths.some((ignoredPath) => path.includes(ignoredPath));
				},
			}));
			opened
				// This runs on the thread that owns every worker, and chokidar emits 'error' unguarded for
				// anything but ENOENT/ENOTDIR.
				.on('error', (error) => {
					if (claimLostNativeWatchError(error)) return;
					if (isWatcherExhaustionError(error)) {
						if (usingPolling || liveWatcher !== opened) return;
						warnWatcherFallback(dir);
						usingPolling = true;
						Promise.resolve()
							.then(() => opened.close())
							.catch(() => {})
							.then(openWatcher)
							.catch((reopenError) =>
								console.error(`Could not reopen the ${dir} component-reload watch on polling:`, reopenError)
							);
						return;
					}
					console.error(`Error watching ${dir} for component reloads:`, error);
				})
				.on('change', (path) => {
					changedFiles.add(path);
					if (queuedRestart) clearTimeout(queuedRestart);
					queuedRestart = setTimeout(async () => {
						if (beforeRestart) await beforeRestart();
						await restartWorkers(undefined, undefined, true, null, '*');
						console.log(`Reloaded ${PRODUCT_NAME} components, changed files:`, Array.from(changedFiles));
						changedFiles.clear();
					}, 100);
				});
		};
		openWatcher();
	};
	if (process.env.WATCH_DIR) watchDir(process.env.WATCH_DIR);
} else {
	onMessageByType(hdbTerms.ITC_EVENT_TYPES.SHUTDOWN, async (message) => {
		restartNumber = message.restartNumber;
		if (message.exitDeadline) processExitDeadline = message.exitDeadline;
		beginProcessShutdown();
		parentPort.unref(); // remove this handle
		armSelfExit(threadTerminationTimeout);
	});
	onMessageByType(ALL_REQUESTS_DRAINED, () => allRequestsDrained.resolve());
	// Sent where terminate() would crash the process: on Bun (a NAPI segfault).
	onMessageByType(FORCE_EXIT, () => {
		realExit(0);
	});
}

if (isMainThread) registerCertificationRequests();

// Required here, not from logging, which must never import this module; last in the file because it
// calls onThreadExit.
onStartup(async () => {
	await import('./logRotationTransport.ts');
});
