import { RUNTIME_SRC_ROOT, RUNTIME_FILE_EXT } from '../../utility/packageUtils.js';
import {
	startWorker,
	setMonitorListener,
	setMainIsWorker,
	threadsHaveStarted,
	setIsolatedWorkerReconciler,
	setRunningIsolatedApplicationsGetter,
	workersForApplication,
	stopWorker,
	isProcessShuttingDown,
	canaryVerdictTimeoutMs,
} from './manageThreads.ts';
import { admittedIsolatedApplications, failedClosedApplications } from './isolatedApplications.ts';
import { lifecycle as componentLifecycle, statusForComponent } from '../../components/status/index.ts';
import * as hdbTerms from '../../utility/hdbTerms.ts';
import * as harperLogger from '../../utility/logging/harper_logger.ts';
import { recordHostname } from '../../resources/analytics/write.ts';
import { startHealthChecks } from '../../components/status/healthChecks.ts';
import { startTransactionLogCooling } from '../transactionLogCooling.ts';
import { applyConfiguredV8Flags } from './v8Flags.ts';
import { startLongLivedTransactionReporting } from '../../resources/longLivedTransactions.ts';
import { initializeFullTextQueryPolicy } from '../../resources/indexes/fullTextNativeBinding.ts';
import { armTableCleanupScans } from '../../resources/databases.ts';
import {
	effectiveHttpThreadCount,
	isWorkerPoolActive,
	replicationPortRefusal,
	replicationThreadCount,
	setActiveWorkerPools,
	workerPoolDecision,
} from './workerPools.ts';
import { isMainThread } from 'node:worker_threads';
import { join } from 'node:path';

const workers = [];
const HTTP_WORKER_STARTUP_DIAGNOSTIC_MS = 60000;
// startHTTPThreads() can be called more than once in-process (e.g. a test harness adding more
// worker threads to an already-running server via addThreads()). The crash-path sweep below must
// run only on the very first call — a later call happens after real mirrors are already bound, and
// sweeping the sockets directory then would delete their live files, reintroducing the exact outage
// this guards against.
let sweptSocketsDirectory = false;

if (isMainThread) {
	process.on('uncaughtException', reportMainThreadUncaughtException);
}

// Any value can be thrown, null or one whose getters throw; a throw from this listener would end the process.
export function reportMainThreadUncaughtException(error: any) {
	try {
		// TODO: Maybe we should try to log the first of each type of error
		// Same `isHandled` contract as threadServer.js: an error another handler has already
		// classified (a lost native file watch, for instance) must not be logged again here.
		if (error?.isHandled) return;
		if (error?.code === 'ECONNRESET') return; // that's what network connections do
		if (error?.code === 'EIO') {
			// that means the terminal is closed
			harperLogger.disableStdio();
			return;
		}
		console.error('uncaughtException', harperLogger.errorForLog(error));
	} catch {
		console.error('uncaughtException: a value whose properties could not be read');
	}
}

export async function startHTTPThreads(threadCount = 2, dynamicThreads?: boolean) {
	if (isMainThread) await initializeFullTextQueryPolicy();
	applyConfiguredV8Flags();
	const workerSlots = [];
	if (isProcessShuttingDown()) return [];
	let dedicatedPools: { type: string; count: number }[] = [];
	// Crash-path defense: a hard crash can skip a worker's exit-time UDS cleanup and leave stale
	// mirror files behind. This runs before any worker below can start (and thus before any mirror
	// can bind), so it can only ever clear files nothing is using yet — never a live mirror. The
	// inode ownership guard in cleanupUdsFiles()/markUdsBindFailed() (see http.ts) is the matching
	// defense for the in-process rolling-restart case, which this sweep does not cover.
	// Lazy dynamic import (not a top-level one), matching server/status/index.ts's own lazy import of
	// http.ts: http.ts's module graph reaches security/auth.ts, whose module-scope table() call needs
	// config already initialized — pulling that graph in at this file's own top level (which
	// bin/run.ts imports before parsing argv / initializing config) breaks startup with "Unable to
	// determine database storage path" before main() ever runs.
	if (isMainThread && !sweptSocketsDirectory) {
		sweptSocketsDirectory = true;
		const { cleanupSocketsDirectory, prepareUwsDomainSockets } = await import('../http.ts');
		if (isProcessShuttingDown()) return [];
		cleanupSocketsDirectory();
		prepareUwsDomainSockets();
	}
	recordHostname().catch((err) => harperLogger.error?.('Error recording hostname for analytics:', err));
	// Drive transaction-log cooling from the main thread (the registry is a
	// process-global singleton; see startTransactionLogCooling). Runs for all
	// thread modes below, including the single-threaded (threadCount === 0) path.
	startTransactionLogCooling();
	startLongLivedTransactionReporting();
	try {
		if (dynamicThreads) {
			// No caller currently passes dynamicThreads. If one ever does, note that the main thread
			// does not bind ports in this mode, so on platforms without SO_REUSEPORT (macOS/Windows)
			// worker 0's exclusive HTTP bind would silently swallow an external EADDRINUSE — the
			// external-conflict detection in listenOnPorts() assumes the main thread binds first.
			const slot = startWorkerSlot(0, 1);
			workerSlots.push(slot);
			poolSlots.push(slot);
		} else {
			const { loadRootComponents } = await import('../loadRootComponents.ts');
			if (isProcessShuttingDown()) return [];
			if (threadCount === 0) {
				const { count, explicit } = replicationThreadCount(0);
				if (explicit && count > 0)
					harperLogger.warn(
						'replication.threads is ignored because threads.count is 0: replication runs on the main thread'
					);
				setMainIsWorker(true);
				const threadServer = await import('./threadServer.ts');
				if (isProcessShuttingDown()) return [];
				await threadServer.startServers();
				if (isProcessShuttingDown()) return [];
				// After the components' declarations, so a stale saved TTL never arms a scan that a schema replaces.
				// Workers need no such pass: they have a worker index before loading components, so each table
				// arms its own scan as it loads.
				armTableCleanupScans();
				// startServers() schedules listener startup after loading components; await its cached
				// batch so a bind failure reaches bin/run.ts and exits non-zero in single-thread mode too.
				await threadServer.listenOnPorts();
				startHealthChecks();
				return Promise.resolve([]);
			}
			// Windows does not support SO_REUSEPORT, so only a single HTTP worker is supported.
			// Normalize before admittedWorkerPools() so the default pool size uses the effective count.
			threadCount = effectiveHttpThreadCount(threadCount);
			if (!dedicatedPoolsStarted) {
				dedicatedPools = admittedWorkerPools(threadCount);
				const types = dedicatedPools.map((pool) => pool.type);
				setActiveWorkerPools(types, replicationThreadCount(threadCount).explicit ? [] : types);
			}
			await loadRootComponents();
			if (isProcessShuttingDown()) return [];
			const { finishLockdown } = await import('../../security/jsLoader.ts');
			await finishLockdown();
			const { listenOnPorts } = await import('./threadServer.ts');
			if (isProcessShuttingDown()) return [];
			await listenOnPorts();
		}
		if (isProcessShuttingDown()) return [];
		poolSize = threadCount;
		nextIsolatedIndex = Math.max(nextIsolatedIndex, threadCount);
		const failedClosed = await readFailedClosedApplications();
		if (isProcessShuttingDown()) return [];
		const isolated = admitIsolatedWorkers([...isolatedSlots.keys()], failedClosed);
		if (dedicatedPools.length > 0) dedicatedWorkerCount = 0;
		for (const pool of dedicatedPools) dedicatedWorkerCount += pool.count;
		let heapShareCount = threadCount + dedicatedWorkerCount + isolated.length;
		const httpSlots = [];
		for (let i = 0; i < threadCount; i++) {
			const slot = startWorkerSlot(i, threadCount, undefined, heapShareCount);
			httpSlots.push(slot);
			workerSlots.push(slot);
			poolSlots.push(slot);
		}
		const poolDecision = workerPoolDecision();
		if (poolDecision) {
			// A worker becomes ready only once admitted, which waits on the decision; so this ends either way.
			await Promise.race([poolDecision, Promise.all(httpSlots.map((slot) => slot.ready))]);
			if (isProcessShuttingDown()) return [];
			const declined = dedicatedPools.filter((pool) => !isWorkerPoolActive(pool.type));
			if (declined.length > 0) {
				dedicatedPools = dedicatedPools.filter((pool) => isWorkerPoolActive(pool.type));
				for (const pool of declined) dedicatedWorkerCount -= pool.count;
				heapShareCount = threadCount + dedicatedWorkerCount + isolated.length;
				for (const slot of httpSlots) slot.setHeapShareCount(heapShareCount);
			}
			dedicatedPoolsStarted = true; // decided once per process, admitted or not
		}
		// Dedicated pools are numbered past the HTTP pool for the same reason isolated workers are.
		for (const pool of dedicatedPools) {
			for (let poolIndex = 0; poolIndex < pool.count; poolIndex++) {
				const slot = startWorkerSlot(nextIsolatedIndex++, threadCount, undefined, heapShareCount, pool.type, poolIndex);
				workerSlots.push(slot);
				poolSlots.push(slot);
			}
		}
		if (dedicatedPools.length > 0) dedicatedPoolsStarted = true;
		// One dedicated worker per isolated application, numbered past the pool so no pool-only duty
		// (worker 0's startup log, the last worker's cleanup) ever lands on it.
		for (const application of isolated) {
			if (isolatedSlots.has(application)) continue;
			const slot = startWorkerSlot(nextIsolatedIndex++, threadCount, application, heapShareCount);
			isolatedSlots.set(application, slot);
			workerSlots.push(slot);
			void watchDedicatedStart(application, slot);
		}
		await Promise.all(workerSlots.filter((slot) => !slot.application).map((slot) => slot.ready));
		startHealthChecks();
	} finally {
		for (const slot of workerSlots) if (!slot.application) slot.finishStartup();
		threadsHaveStarted(undefined as any);
	}
}

let poolSize = 0;
let dedicatedPoolsStarted = false;
let dedicatedWorkerCount = 0;
const refusedIsolated = new Set<string>(); // reported once, not on every reconcile
// What this thread reported of each dedicated worker, by revision (every status write replaces `lastChecked`): a later
// ready, or the application no longer being isolated, replaces or clears only a report that is still this thread's.
const dedicatedWorkerReports = new Map<string, Date>();

function reportDedicatedWorker(application: string, report: () => void) {
	report();
	dedicatedWorkerReports.set(application, statusForComponent(application).get()!.lastChecked);
}

function reportIsolatedFailure(application: string, error: Error, message: string) {
	reportDedicatedWorker(application, () => componentLifecycle.dedicatedWorkerFailed(application, error, message));
}

// The failure marks are this thread's record of the worker, so a running worker clears them even when a later report
// on the application's key means its public status is no longer this thread's to replace.
export function markDedicatedWorkerRunning(application: string): void {
	componentLifecycle.completed(application);
	if (dedicatedWorkerOwnsStatus(application)) {
		reportDedicatedWorker(application, () =>
			componentLifecycle.dedicatedWorkerRunning(application, `Dedicated worker for '${application}' is running`)
		);
	}
}

function dedicatedWorkerOwnsStatus(application: string): boolean {
	const current = statusForComponent(application).get();
	return !current || current.lastChecked === dedicatedWorkerReports.get(application);
}
// A first release's start is held as its canary, so it may take the canary's whole report window before it binds.
const isolatedWorkerReadyTimeoutMs = () => canaryVerdictTimeoutMs() + 60_000;
let nextIsolatedIndex = 0;
type IsolatedSlot = {
	ready: Promise<void>;
	finishStartup: () => void;
	shutdown: () => Promise<void>;
	setHeapShareCount: (count: number) => void;
	application?: string;
};
const isolatedSlots = new Map<string, IsolatedSlot>();

export function setIsolatedSlotForTests(application: string, slot: IsolatedSlot): void {
	isolatedSlots.set(application, slot);
}

export function setPoolSizeForTests(size: number): void {
	poolSize = size;
}

export function resetIsolatedApplicationForTests(application: string): void {
	isolatedSlots.delete(application);
	refusedIsolated.delete(application);
	dedicatedWorkerReports.delete(application);
}
const poolSlots: IsolatedSlot[] = [];

/**
 * Everything refused is refused loudly and loaded nowhere -- never downgraded to the pool. A reconcile of one
 * application reports nothing about the others, whose workers it leaves as they are.
 */
function admitIsolatedWorkers(
	running: string[],
	failedClosed: Map<string, Error> | undefined,
	only?: string
): string[] {
	const { admitted, refused } = admittedIsolatedApplications(running, failedClosed);
	for (const [name, refusal] of refused) {
		if (only === undefined || only === name) reportIsolatedRefusal(name, refusal);
	}
	for (const name of refusedIsolated) if (!refused.has(name)) refusedIsolated.delete(name);
	return admitted;
}

/** Undefined when the refusals cannot be read, which keeps running workers running and starts no new one. */
async function readFailedClosedApplications(): Promise<Map<string, Error> | undefined> {
	try {
		return await failedClosedApplications();
	} catch (error) {
		harperLogger.error('Could not read which releases are refused; starting no new dedicated worker', error);
		return undefined;
	}
}

// Logged once, but marked again whenever the mark is gone, as after a retry clears the entry.
export function reportIsolatedRefusal(name: string, refusal: string) {
	const logged = refusedIsolated.has(name);
	if (logged && statusForComponent(name).get()?.loadFailedOnWorker) return;
	refusedIsolated.add(name);
	const error = new Error(
		`Application '${name}' is isolated but gets no dedicated worker: ${refusal}; it is not loaded anywhere`
	);
	if (!logged) harperLogger.error(error.message);
	reportDedicatedWorker(name, () =>
		componentLifecycle.dedicatedWorkerFailed(name, error, `Component '${name}' failed to load`)
	);
}

/**
 * Wait for a dedicated worker to become ready, with the pool replacement path's backstop. A worker that
 * fails, or stays alive without ever reporting ready, is recorded as a failed component, stopped, and
 * only then has its slot freed, so the next reconcile retries against a worker that has exited.
 * Resolves whether it became ready.
 */
export function watchDedicatedStart(application: string, slot: IsolatedSlot): Promise<boolean> {
	return Promise.race([
		slot.ready,
		new Promise<never>((_, reject) =>
			setTimeout(
				() => reject(new Error(`Dedicated worker for '${application}' did not become ready in time`)),
				isolatedWorkerReadyTimeoutMs()
			).unref()
		),
	])
		.then(() => {
			if (isolatedSlots.get(application) === slot) markDedicatedWorkerRunning(application);
			return true;
		})
		.catch(async (error) => {
			if (isolatedSlots.get(application) !== slot) return false;
			harperLogger.error(`Dedicated worker for isolated application '${application}' failed to start`, error);
			reportIsolatedFailure(application, error, `Component '${application}' failed to load`);
			// The slot IS the lease: holding it until the failed worker has actually exited is what stops a
			// reconcile from starting a replacement over its still-bound UDS mirror and still-open stores,
			// and what makes a concurrent drop's `await slot.shutdown()` cover this worker too.
			await slot.shutdown();
			if (isolatedSlots.get(application) !== slot) return false; // a drop already withdrew this lease
			isolatedSlots.delete(application);
			const { cleanupApplicationSockets } = await import('../http.ts');
			// A reconcile may have installed a replacement while that import resolved. Never unlink its mirror.
			if (!isolatedSlots.has(application)) cleanupApplicationSockets(application);
			return false;
		})
		.catch((error) => {
			harperLogger.error(`Could not clean up the failed dedicated worker of '${application}'`, error);
			return false;
		})
		.finally(() => slot.finishStartup());
}

/**
 * Bring the dedicated workers in line with the root config: start one for each isolated application
 * that has none, stop the one of an application that is no longer isolated, no longer configured, or
 * whose live release is refused. Runs on the main thread after every root-component reload (deploy,
 * restart) and for a drop. With `only`, it starts or stops that application's worker and no other.
 */
let reconciling: Promise<string[]> = Promise.resolve([]);
export function reconcileIsolatedWorkers(only?: string, refused = false): Promise<string[]> {
	const reconcile = () => reconcileIsolatedWorkersNow(only, refused);
	// serialized: two reloads in flight must not compute `wanted` against each other's half-done work
	reconciling = reconciling.then(reconcile, reconcile);
	return reconciling;
}

async function reconcileIsolatedWorkersNow(only?: string, refused = false): Promise<string[]> {
	if (!isMainThread || poolSize === 0) return [];
	const wanted = new Set(admitIsolatedWorkers([...isolatedSlots.keys()], await readFailedClosedApplications(), only));
	// main already knows its release is refused, whatever this reading of the records says, so it records the refusal
	// itself rather than clearing the application's status below
	if (refused && only !== undefined) {
		wanted.delete(only);
		reportIsolatedRefusal(only, 'its live release is refused');
	}
	for (const application of dedicatedWorkerReports.keys()) {
		if (wanted.has(application) || refusedIsolated.has(application)) continue;
		if (only !== undefined && application !== only) continue;
		if (dedicatedWorkerOwnsStatus(application)) componentLifecycle.cleared(application);
		else componentLifecycle.completed(application);
		dedicatedWorkerReports.delete(application);
	}
	const stopping = [];
	for (const [application, slot] of isolatedSlots) {
		if (wanted.has(application) || (only !== undefined && application !== only)) continue;
		isolatedSlots.delete(application);
		// awaited: a caller that goes on to remove the application's storage must see its worker gone
		stopping.push(slot.shutdown().then(() => application));
	}
	const stoppedApplications = await Promise.all(stopping);
	if (stoppedApplications.length > 0) {
		const { cleanupApplicationSockets } = await import('../http.ts');
		for (const application of stoppedApplications) cleanupApplicationSockets(application);
	}
	if (isProcessShuttingDown()) return [];
	const starting = [...wanted].filter(
		(application) => !isolatedSlots.has(application) && (only === undefined || application === only)
	);
	const heapShareCount = poolSize + dedicatedWorkerCount + isolatedSlots.size + starting.length;
	for (const slot of poolSlots) slot.setHeapShareCount(heapShareCount);
	for (const slot of isolatedSlots.values()) slot.setHeapShareCount(heapShareCount);
	for (const application of starting) {
		const slot = startWorkerSlot(nextIsolatedIndex++, poolSize, application, heapShareCount);
		isolatedSlots.set(application, slot);
		void watchDedicatedStart(application, slot);
	}
	return starting;
}
if (isMainThread) {
	setIsolatedWorkerReconciler(reconcileIsolatedWorkers);
	setRunningIsolatedApplicationsGetter(() => [...isolatedSlots.keys()]);
}

export { effectiveHttpThreadCount, replicationThreadCount };

/**
 * The dedicated pools to start, refusing an explicit configuration the pool cannot serve and
 * falling back to 0 with a warning when `replication.threads` was defaulted. A replication pool
 * needs a replication port of its own: without one, replication falls back to the operations API
 * ports, which only the main thread binds, and a port shared with HTTP or the operations API cannot
 * be owned by one worker type.
 */
export function admittedWorkerPools(httpThreadCount: number): { type: string; count: number }[] {
	const { count, explicit } = replicationThreadCount(httpThreadCount);
	if (!Number.isInteger(count) || count < 0)
		throw new Error(`replication.threads must be a non-negative integer, got ${count}`);
	if (count === 0) return [];
	const refusal = replicationPortRefusal();
	if (refusal) {
		if (explicit) throw new Error(refusal);
		harperLogger.warn(`${refusal}; falling back to replication.threads: 0`);
		return [];
	}
	if (count > 1 && (process.platform === 'darwin' || process.platform === 'win32'))
		harperLogger.warn(
			`replication.threads is ${count}, but without SO_REUSEPORT only one replication worker listens on the replication port; the others carry outbound subscriptions only`
		);
	return [{ type: hdbTerms.THREAD_TYPES.REPLICATION, count }];
}

function startWorkerSlot(
	index,
	threadCount = 1,
	application?: string,
	heapShareCount?: number,
	type: string = hdbTerms.THREAD_TYPES.HTTP,
	poolIndex?: number
) {
	const { promise: ready, resolve: resolveReady, reject: rejectReady } = Promise.withResolvers<void>();
	let waitingForInitialReady = true;
	let finishCurrentStartup = () => {};
	let startupAttempts = 0;
	// A Worker's threadId reads back as -1 once it has exited, which is exactly when the diagnostics
	// below run, so each attempt records its id while the worker is still alive.
	let lastThreadId = -1;
	let isolatedSlot: IsolatedSlot | undefined;
	const finishStartup = () => {
		waitingForInitialReady = false;
		finishCurrentStartup();
	};
	const failStartup = (error) => {
		if (!waitingForInitialReady) return;
		waitingForInitialReady = false;
		finishCurrentStartup();
		rejectReady(error);
	};
	const slotLabel = type === hdbTerms.THREAD_TYPES.HTTP ? 'HTTP' : type;
	let shutdownPromise: Promise<void> | undefined;
	const workerOptions = {
		name: type,
		workerIndex: index,
		poolIndex,
		threadCount,
		application,
		heapShareCount,
		// A slot being shut down is not refilled either, so a pending replacement retry cannot start a worker for it.
		shouldAutoRestart: application
			? () => isolatedSlot !== undefined && isolatedSlots.get(application) === isolatedSlot && !shutdownPromise
			: undefined,
		onStarted(worker) {
			const attempt = ++startupAttempts;
			const threadId = (lastThreadId = worker.threadId);
			let startupPhase = 'starting';
			let workerReady = false;
			let startupDiagnostic;
			const removeWorker = () => {
				const workerPosition = workers.indexOf(worker);
				if (workerPosition > -1) workers.splice(workerPosition, 1);
			};
			const cleanupStartup = () => {
				clearTimeout(startupDiagnostic);
				worker.off('message', onMessage);
			};
			const describeStartup = (event) =>
				`${slotLabel} worker slot ${index}${application ? ` (isolated application '${application}')` : ''} ${event} before ready (thread ${threadId}, attempt ${attempt}, phase ${startupPhase})`;
			const onMessage = (message) => {
				if (message.type === hdbTerms.ITC_EVENT_TYPES.CHILD_STARTUP_PHASE) {
					startupPhase = message.phase;
					return;
				}
				if (message.type !== hdbTerms.ITC_EVENT_TYPES.CHILD_STARTED) return;
				workerReady = true;
				cleanupStartup();
				if (waitingForInitialReady) {
					waitingForInitialReady = false;
					resolveReady();
				}
				if (!workers.includes(worker)) workers.push(worker);
				worker.on('shutdown', removeWorker);
			};
			const onExit = () => {
				cleanupStartup();
				if (workerReady) removeWorker();
				// A rolling restart marks both the outgoing worker and its still-booting replacement
				// wasShutdown, so a shutdown landing mid-boot is routine, not a startup failure.
				else if (!worker.wasShutdown) harperLogger.error(describeStartup('exited'));
			};
			worker.on('message', onMessage);
			worker.on('exit', onExit);
			if (waitingForInitialReady) {
				startupDiagnostic = setTimeout(() => {
					if (workerReady || !waitingForInitialReady) return;
					const message = describeStartup(`has not become ready after ${HTTP_WORKER_STARTUP_DIAGNOSTIC_MS}ms`);
					harperLogger.error(message);
				}, HTTP_WORKER_STARTUP_DIAGNOSTIC_MS).unref();
				finishCurrentStartup = cleanupStartup;
			}
		},
		onRestartExhausted() {
			const error = new Error(`${slotLabel} worker slot ${index} exhausted restarts (thread ${lastThreadId})`);
			if (waitingForInitialReady) failStartup(error);
			else if (application && isolatedSlot && isolatedSlots.get(application) === isolatedSlot) {
				isolatedSlots.delete(application);
				reportIsolatedFailure(application, error, `Component '${application}' worker failed`);
				void import('../http.ts').then(
					({ cleanupApplicationSockets }) => {
						// A config reconciliation may already have installed a replacement after the
						// exhausted slot released its lease. Never unlink that replacement's mirror.
						if (isolatedSlots.has(application)) return;
						cleanupApplicationSockets(application);
					},
					(cleanupError) => {
						harperLogger.error(
							`Could not clean sockets for failed isolated application '${application}'`,
							cleanupError
						);
					}
				);
			}
		},
	};
	startWorker(join(RUNTIME_SRC_ROOT, `server/threads/threadServer${RUNTIME_FILE_EXT}`), workerOptions);
	// Stop of a dedicated worker whose application is gone: every worker carrying the application,
	// a crashed one's replacement still booting included, so none is left running the removed app.
	const shutdown = (): Promise<void> => {
		if (!application) return Promise.resolve();
		if (shutdownPromise) return shutdownPromise;
		shutdownPromise = Promise.all(workersForApplication(application).map((worker) => stopWorker(worker))).then(
			() => undefined
		);
		failStartup(new Error(`Dedicated worker for '${application}' was stopped before it became ready`));
		return shutdownPromise;
	};
	const setHeapShareCount = (count: number) => {
		workerOptions.heapShareCount = count;
	};
	isolatedSlot = { ready, finishStartup, shutdown, setHeapShareCount, application };
	return isolatedSlot;
}

// basically, the amount of additional idleness to expect based on previous idleness (some work will continue, some
// won't)
const EXPECTED_IDLE_DECAY = 1000;

/**
 * Updates the idleness statistics for each worker
 */
export function updateWorkerIdleness() {
	for (const worker of workers) {
		worker.expectedIdle = worker.recentELU.idle + EXPECTED_IDLE_DECAY;
		worker.requests = 1;
	}
	workers.sort((a, b) => (a.expectedIdle > b.expectedIdle ? -1 : 1));
}

setMonitorListener(updateWorkerIdleness);
