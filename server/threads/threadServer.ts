declare const Bun: any;
import * as loadRootComponentsRuntimeModule from '../loadRootComponents.ts';
import * as databasesRuntimeModule from '../../resources/databases.ts';
import * as uwsServerRuntimeModule from '../serverHelpers/uwsServer.ts';
import * as inspector from 'node:inspector';
import { isMainThread, parentPort, threadId, workerData } from 'node:worker_threads';
import { createServer as createSocketServer } from 'node:net';
import { unlinkSync, existsSync, renameSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { RUNTIME_SRC_ROOT, RUNTIME_FILE_EXT, loadRuntimeModule } from '../../utility/packageUtils.js';
let componentsLoadedResolve;
export const whenComponentsLoaded: any = new Promise<any>((resolve) => {
	componentsLoadedResolve = resolve;
});

import harperLogger from '../../utility/logging/harper_logger.ts';
import { tablesAreSettled } from '../../resources/recordFilter.ts';
import { recordTlsRefusal } from '../mqttMetrics.ts';
import * as env from '../../utility/environment/environmentManager.ts';
import * as terms from '../../utility/hdbTerms.ts';
import { server, STOP_ACCEPTING } from '../Server.ts';
import { createServer as _createSecureSocketServer } from 'node:tls';
let createSecureSocketServer = _createSecureSocketServer;
import {
	restartNumber,
	getWorkerIndex,
	extendShutdownDeadline,
	notifyListenersClosing,
	restoreShutdownDeadline,
	beginProcessShutdown,
	isProcessShuttingDown,
	whenWorkersStoppedForExit,
	runLocalShutdownListeners,
	getProcessExitDeadline,
	whenAllRequestsDrained,
} from './manageThreads.ts';
import {
	runShutdownDrains,
	shutdownDrainsHaveWork,
	getShutdownDrainCeilingMs,
	shutdownDrainDeadline,
	tightenShutdownDrains,
} from '../../components/shutdownDrain.ts';
import { registerMainThreadShutdown } from './processShutdown.ts';
import { realExit } from './workerProcessGuard.ts';
import {
	thisThreadsIsolatedApplication,
	applicationSocketName,
	shouldStartUwsListenerHere,
} from './isolatedApplications.ts';
import {
	shouldBindListenerHere,
	isDedicatedPoolWorker,
	poolMemberIndex,
	claimListener,
	listenerOwner,
} from './workerPools.ts';
import { isBun } from '../serverHelpers/Request.ts';
import { getDomainSocketPathMaxBytes, isDomainSocketPathTooLong } from '../../utility/domainSocket.ts';
import { createTLSSelector, getEffectiveTlsCiphers } from '../../security/keys.ts';
import { startupLog } from '../../bin/run.ts';
import { SERVERS, setPortServerMap, portServer, socketOptionDefaults } from '../serverRegistry.ts';
import * as httpComponent from '../http.ts';
import { withProxyProtocol } from '../serverHelpers/proxyProtocol.ts';
import * as globals from '../../globals.js';
import { whenScopesClosed, startDeferredScopeCloses } from '../../components/scopeShutdown.ts';
import { getComponentName } from '../../components/componentLoader.ts';
import { onStartup } from '../../utility/lifecycle.ts';
import { flushAnalyticsForExit } from '../../resources/analytics/write.ts';

let debugThreads = env.get(terms.CONFIG_PARAMS.THREADS_DEBUG);
let inspectorInitialized = false;
const isWindows = process.platform === 'win32';
server.socket = onSocket;

function initializeInspector() {
	if (inspectorInitialized) return;
	inspectorInitialized = true;
	debugThreads = env.get(terms.CONFIG_PARAMS.THREADS_DEBUG);
	if (!isBun) {
		if (debugThreads) {
			let port;
			if (isMainThread) {
				port = env.get(terms.CONFIG_PARAMS.THREADS_DEBUG_PORT) ?? 9229;
				const closeInspector = () => {
					try {
						inspector.close();
					} catch (error) {
						harperLogger.info('Could not close debugger', error);
					}
				};
				for (const signal of ['SIGINT', 'SIGTERM', 'SIGQUIT', 'exit']) {
					process.on(signal, closeInspector);
				}
			} else {
				const startingPort = env.get(terms.CONFIG_PARAMS.THREADS_DEBUG_STARTINGPORT);
				if (startingPort && getWorkerIndex() >= 0) {
					port = startingPort + getWorkerIndex();
				}
			}
			if (port) {
				const host = env.get(terms.CONFIG_PARAMS.THREADS_DEBUG_HOST);
				const waitForDebugger = env.get(terms.CONFIG_PARAMS.THREADS_DEBUG_WAITFORDEBUGGER);
				try {
					inspector.open(port, host, waitForDebugger);
				} catch (error) {
					harperLogger.trace(`Could not start debugging on port ${port}, you may already be debugging:`, error.message);
				}
			}
		} else if (process.env.DEV_MODE && isMainThread) {
			try {
				inspector.open(9229);
			} catch (error) {
				if (restartNumber <= 1)
					harperLogger.trace('Could not start debugging on port 9229, you may already be debugging:', error.message);
			}
		}
	}
}
if (debugThreads !== undefined && !isMainThread) initializeInspector();
onStartup(initializeInspector);

// Any value can be thrown, null or one whose getters throw; a throw from this listener would end the thread.
export function reportUncaughtException(error: any) {
	try {
		if (error?.isHandled) return;
		if (error?.code === 'ECONNRESET' || error?.code === 'ECONNREFUSED') return; // that's what network connections do
		if (error?.message === 'write EIO') return; // that means the terminal is closed
		harperLogger.status({ problem: 'threads.uncaught-exception', expires: 120 });
		harperLogger.error('uncaughtException', error);
	} catch {
		harperLogger.error('uncaughtException: a value whose properties could not be read');
	}
}
process.on('uncaughtException', reportUncaughtException);
// In both Node.js 15+ and Bun, an unhandled promise rejection exits the worker unless a
// handler is registered. Without this, any async path that rejects without being caught
// (e.g. a cache-update commit error when the caller has already resolved) will kill the
// worker thread. Mirror the uncaughtException behavior: log and continue.
process.on('unhandledRejection', (reason: any) => {
	try {
		if (reason?.isHandled) return;
		harperLogger.error('unhandledRejection', reason);
	} catch {
		harperLogger.error('unhandledRejection: a value whose properties could not be read');
	}
});
export { globals };
export { listenOnDomainSocket, listenOnUwsServer };
export { listenOnPorts };
export { startServers };
export { closeServers };

function hasUnfinishedResponse(socket: any) {
	return socket._httpMessage && !socket._httpMessage.finished;
}
let serversClosing = false;
function closeServers() {
	serversClosing = true;
	if (isBun) {
		// Bun.serve's stop() settles when its pending requests finish
		const stopped: Promise<unknown>[] = [];
		for (let port in SERVERS) {
			const server = SERVERS[port];
			if (server?.stop) {
				stopped.push(Promise.resolve(server.stop()).catch(() => {}));
			} else if (server?.close) {
				stopped.push(new Promise((resolve) => server.close(resolve)));
			}
		}
		notifyListenersClosing();
		return Promise.race([Promise.all(stopped), new Promise<any>((resolve) => setTimeout(resolve, 5000).unref())]);
	}
	const promises: any = [];
	const requestDrains: Promise<void>[] = [];
	for (let port in SERVERS) {
		const server = SERVERS[port];
		const { promise: requestsDrain, resolve: requestsDrained } = Promise.withResolvers<void>();
		requestDrains.push(requestsDrain);
		// It has no requests, and its connections are its own to end
		if (server.rawSocketListener) requestsDrained();
		if (server.closeIdleConnections) {
			// Here we attempt to gracefully close all outstanding keep-alive connections,
			// repeatedly closing any connections that are idle. This allows any active requests
			// to finish sending their response, then we close their connections.
			let symbols = Object.getOwnPropertySymbols(server);
			let connectionsSymbol = symbols.find((symbol) => symbol.description.includes('connections'));
			let closeAttempts = 0;
			let timer = setInterval(() => {
				closeAttempts++;
				const forceClose = closeAttempts >= 100;
				if (!server[connectionsSymbol]) {
					if (forceClose) server.closeAllConnections?.();
					clearInterval(timer);
					return;
				}
				// Node's list holds no HTTP/2 session; that server's close callback signals its drain instead
				if (
					!server.servesHttp2 &&
					(forceClose ||
						!server[connectionsSymbol].all().some((connection) => hasUnfinishedResponse(connection.socket)))
				)
					requestsDrained();
				const connections = server[connectionsSymbol][forceClose ? 'all' : 'idle']?.() || [];
				if (connections.length === 0) {
					if (forceClose) clearInterval(timer);
					return;
				}
				if (closeAttempts === 1) harperLogger.info(`Closing ${connections.length} idle connections`);
				else if (forceClose) harperLogger.warn(`Forcefully closing ${connections.length} active connections`);
				for (let i = 0, l = connections.length; i < l; i++) {
					const socket = connections[i].socket;
					if (hasUnfinishedResponse(socket) && !forceClose) {
						continue;
					}
					if (forceClose) socket.destroySoon();
					else socket.end('HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n');
				}
			}, 25).unref();
		}
		// And we tell the server not to accept any more incoming connections
		promises.push(
			new Promise<void>((resolve) => {
				// We hope for a graceful exit once all connections have been closed, and no
				// more incoming connections are accepted, but if we need to, we eventually will exit
				const forceExit = setTimeout(() => {
					if (!server.cantCleanupProperly) harperLogger.warn('Had to forcefully exit the server', port, threadId);
					requestsDrained();
					resolve();
				}, 5000).unref();
				server.close?.(() => {
					clearTimeout(forceExit);
					requestsDrained();
					resolve();
				}, requestsDrained);
			})
		);
	}
	notifyListenersClosing();
	serversClosed = Promise.all(promises);
	requestsDrainedHere = Promise.all(requestDrains);
	closeWebSocketsForExit();
	return serversClosed.then(() => webSocketsClosedForExit);
}

const WEBSOCKET_CLOSE_WAIT_MS = 250;
let serversClosed: Promise<unknown> | undefined;
let requestsDrainedHere: Promise<unknown> | undefined;
let webSocketsClosedForExit: Promise<unknown> | undefined;
function waitAtMost(promise: Promise<unknown>, ms: number) {
	let timer: NodeJS.Timeout | undefined;
	return Promise.race([
		promise,
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, Math.max(0, ms)).unref();
		}),
	]).finally(() => clearTimeout(timer));
}
/**
 * Bounded after `serversClosed` by {@link WEBSOCKET_CLOSE_WAIT_MS} per step if another thread never reports or a
 * client never finishes closing. Exit only: during a restart a retiring worker's socket may be carrying another
 * worker's acknowledgement.
 */
function closeWebSocketsForExit(exitDeadline: number | undefined = getProcessExitDeadline()) {
	if (!exitDeadline || !requestsDrainedHere || webSocketsClosedForExit) return;
	// Each of the two bounded steps takes at most a quarter of what is left, so scope and branch close keep half.
	const remainingMs = () => Math.min(WEBSOCKET_CLOSE_WAIT_MS, Math.max(0, (exitDeadline - Date.now()) / 4));
	webSocketsClosedForExit = requestsDrainedHere
		.then(() => {
			const allDrained = whenAllRequestsDrained();
			if (!httpComponent.hasOpenWebSockets()) {
				return httpComponent.closeWebSockets();
			}
			return Promise.race([
				allDrained,
				// A listener whose close() threw still gets its WebSockets closed; closeServers' caller sees the error.
				Promise.resolve(serversClosed)
					.catch(() => {})
					.then(() => waitAtMost(allDrained, remainingMs())),
			]).then(() => waitAtMost(httpComponent.closeWebSockets(), remainingMs()));
		})
		.catch((error) => harperLogger.error('Error closing WebSockets during shutdown', threadId, error));
}

let shutdownPromise: Promise<void>;
let exitHold: NodeJS.Timeout | undefined;
/**
 * On a process exit a worker stays alive until it exits itself: scope and branch disposal can wait on
 * unref'd work after the servers, its last ref'd handles, close. The exit deadline bounds it.
 */
function holdOpenForExit(exitDeadline: number | undefined) {
	if (exitDeadline && !isMainThread) exitHold ??= setInterval(() => {}, 60_000);
}
/** Runs once; a later call with an `exitDeadline` only tightens the drain deadline of the run in progress. */
function shutdownServers(exitDeadline: number | undefined = getProcessExitDeadline()) {
	holdOpenForExit(exitDeadline);
	if (shutdownPromise) {
		if (exitDeadline) {
			tightenShutdownDrains(shutdownDrainDeadline(Date.now(), getShutdownDrainCeilingMs(), exitDeadline));
			closeWebSocketsForExit(exitDeadline);
		}
		return shutdownPromise;
	}
	const drainDeadline = shutdownDrainDeadline(Date.now(), getShutdownDrainCeilingMs(), exitDeadline);
	const extendedForDrain = shutdownDrainsHaveWork();
	if (extendedForDrain) extendShutdownDeadline(drainDeadline);
	const phase = (name: string, run: () => unknown) => () =>
		Promise.resolve()
			.then(run)
			.catch((error) => harperLogger.error(`Error during shutdown (${name})`, threadId, error));
	// Wait for application scopes to finish closing before exiting — some dispose a native
	// runtime asynchronously (e.g. @harperfast/vite's rolldown dev server), and exiting the
	// worker while that runtime is still live crashes the process. The manageThreads backstop
	// timers still bound this if a scope's disposal hangs.
	shutdownPromise = runShutdownDrains(drainDeadline)
		.then(() => {
			if (extendedForDrain) restoreShutdownDeadline();
		})
		.then(phase('closing servers', closeServers))
		.then(
			phase('starting scope close', async () => {
				if (isMainThread) {
					// main's scopes and branch databases outlive every worker, and no SHUTDOWN message reaches main
					await whenWorkersStoppedForExit();
					runLocalShutdownListeners({ type: terms.ITC_EVENT_TYPES.SHUTDOWN, restartNumber, exitDeadline });
				}
				startDeferredScopeCloses();
			})
		)
		.then(phase('closing scopes', whenScopesClosed))
		.then(
			phase('closing branch databases', async () => {
				const { branchDatabasesHaveWork, closeBranchDatabases } = databasesRuntimeModule;
				if (!branchDatabasesHaveWork()) return closeBranchDatabases();
				extendShutdownDeadline(Date.now() + getShutdownDrainCeilingMs());
				try {
					await closeBranchDatabases();
				} finally {
					restoreShutdownDeadline();
				}
			})
		)
		.then(phase('flushing analytics', flushAnalyticsForExit))
		.then(() => webSocketsClosedForExit)
		.then(() => {
			if (!isMainThread) realExit(0);
		});
	// Clean up per-thread UDS socket and metadata files
	httpComponent.cleanupUdsFiles();
	if (!isBun && (debugThreads || process.env.DEV_MODE)) {
		try {
			inspector.close();
		} catch (error) {
			harperLogger.info('Could not close debugger', error);
		}
	}
	return shutdownPromise;
}

let componentsLoading: Promise<unknown> | undefined;
/** After components finish loading, if they are, so no scope is created past the disposal boundary. */
function shutdownForExit(exitDeadline: number) {
	const shutdown = () => shutdownServers(exitDeadline);
	return Promise.resolve(componentsLoading).then(shutdown, shutdown);
}
if (isMainThread) registerMainThreadShutdown(shutdownForExit);

function startServers() {
	if (isProcessShuttingDown()) return shutdownServers();
	// A worker that has not yet posted child_started owns no ref'd handle: addPort()
	// (manageThreads) unrefs parentPort, component watchers are persistent:false, and the
	// reporting timers are unref'd. An await inside loadRootComponents whose completion
	// arrives through a non-ref-holding source — e.g. rocksdb-js delivers cross-thread
	// lock-release and parked-commit-retry wakes through unref'd threadsafe functions —
	// can then drain the event loop, exiting the worker cleanly (code 0) before the ready
	// handshake and aborting the whole node's startup. Hold a ref for the entire pre-ready
	// window; the SHUTDOWN path unrefs it for graceful exit as before.
	parentPort?.ref();
	let startupPhase = 'loading components';
	const reportStartupPhase = (phase) => {
		startupPhase = phase;
		try {
			parentPort?.postMessage({ type: terms.ITC_EVENT_TYPES.CHILD_STARTUP_PHASE, phase });
		} catch {}
	};
	const rootPath = env.get(terms.CONFIG_PARAMS.ROOTPATH);
	if (rootPath) {
		try {
			process.chdir(rootPath);
		} catch {
			// ignore any errors with this; just a best effort for now
		}
	}
	reportStartupPhase(startupPhase);
	let listening;
	const heldFor = workerData?.certify ?? (workerData?.reportsLoad ? [] : undefined);
	const heldStart = heldFor ? loadRuntimeModule('server/threads/heldStart') : undefined;
	let admitted: Promise<void> | undefined;
	let loaded: Promise<any>;
	parentPort?.on('message', (message) => {
		if (message.type !== terms.ITC_EVENT_TYPES.SHUTDOWN) return;
		beginProcessShutdown();
		harperLogger.trace('received shutdown request', threadId);
		holdOpenForExit(message.exitDeadline);
		// With no listener bound there is no request to wait for, and its load may not settle soon
		if (message.exitDeadline && !listening) whenAllRequestsDrained();
		const shutdown = () => shutdownServers(message.exitDeadline);
		void loaded.then(shutdown, shutdown).catch((error) => harperLogger.error('Error shutting down HTTP worker', error));
	});
	loaded = componentsLoading = Promise.resolve(heldStart?.beginHeldStart(heldFor)).then(async (loadedGenerations) => {
		await loadRootComponentsRuntimeModule.loadRootComponents(true);
		loadRuntimeModule('components/deployLifecycle').deployLifecycle._componentsLoaded();
		if (heldStart) {
			reportStartupPhase('awaiting admission');
			await new Promise<void>((resolve, reject) => {
				admitted = heldStart.awaitAdmission(heldFor, loadedGenerations, resolve);
				admitted.catch(reject);
			});
		}
	});
	const ready = loaded.then(async () => {
		await admitted;
		if (isProcessShuttingDown()) return shutdownServers();
		// not in loadRootComponents: a held worker's deferred components are still loading when that returns
		await loadRuntimeModule('security/jsLoader').finishLockdown();
		reportStartupPhase('binding listeners');
		listening = listenOnPorts();
	});
	componentsLoadedResolve(ready);
	loaded.then(tablesAreSettled, () => {});
	const started = ready
		.then(() => listening)
		.then(() => {
			// An isolated worker is reachable only through a bound mirror.
			if (thisThreadsIsolatedApplication() && !httpComponent.hasUdsMirror())
				throw new Error(`Isolated application ${thisThreadsIsolatedApplication()} has no UDS mirror`);
			if (isProcessShuttingDown()) return shutdownServers();
			reportStartupPhase('ready');
			if (getWorkerIndex() === 0) {
				try {
					startupLog(portServer);
				} catch (err) {
					console.error('Error displaying start-up log', err);
				}
			}
			parentPort?.postMessage({ type: terms.ITC_EVENT_TYPES.CHILD_STARTED });
		})
		.catch((error) => {
			if (isProcessShuttingDown()) return shutdownServers();
			const failedPhase = startupPhase;
			reportStartupPhase(`failed during ${failedPhase}`);
			harperLogger.fatal(`HTTP worker startup failed during ${failedPhase}`, error);
			if (isMainThread) throw error;
			realExit(1);
		});
	// Clean up UDS files and force-close Bun server connections on unexpected exit.
	// Without the stop(true) call, clients holding keep-alive connections to a dead Bun
	// worker never receive a FIN/RST and hang indefinitely waiting for a response.
	process.on('exit', () => {
		if (isBun) {
			for (const port in SERVERS) {
				const srv = SERVERS[port];
				if (srv?.stop) {
					try {
						srv.stop(true); // force-close all connections immediately
					} catch {}
				}
			}
		}
		httpComponent.cleanupUdsFiles();
	});
	return started;
}
/**
 * An overlong path is the only condition that can skip a domain-socket listener. Check before
 * listen() because supported Node versions differ: some reject the path while others truncate and
 * bind it somewhere clients cannot reach using the configured path.
 *
 * A per-thread mirror binds at a temp name and is renamed over its published path: libuv unlinks a
 * pipe server's bound path on close whoever owns it by then (server/threads/DESIGN.md).
 */
function listenOnDomainSocket(port?: any, server?: any) {
	const bindPath = server.isPerThreadSocket && !isWindows ? mirrorBindPath(port) : port;
	const overlong = [port, bindPath].find((path) => isDomainSocketPathTooLong(path));
	if (overlong) return skipOverlongDomainSocket(port, overlong, server.name);
	if (bindPath === port && existsSync(port)) unlinkSync(port);
	return new Promise<any>((resolve, reject) => {
		function onError(error?: any) {
			reject(error);
		}
		function onListening() {
			server.removeListener('error', onError);
			if (bindPath !== port) {
				try {
					renameSync(bindPath, port);
				} catch (error) {
					server.close(); // libuv unlinks the temp name, which still exists
					return reject(error);
				}
			}
			// Record ownership of the inode we just bound, so cleanupUdsFiles()/markUdsBindFailed()
			// (see http.ts) can tell this worker's own file apart from a replacement's later rebind
			// at the same path (see registerUdsCleanupPaths). A no-op for domain sockets that aren't
			// UDS mirrors (e.g. the operations API's primary socket), which were never registered.
			httpComponent.recordUdsBindSuccess(port);
			harperLogger.info('Domain socket listening on ' + port);
			resolve({ port, name: server.name, protocol_name: server.protocol_name });
		}
		try {
			server.once('error', onError);
			server.listen({ path: bindPath }, onListening);
		} catch (error) {
			server.removeListener('error', onError);
			reject(error);
		}
	});
}

function skipOverlongDomainSocket(port: string, path: string, name?: string) {
	httpComponent.markUdsBindFailed(port);
	harperLogger.error(
		`Not binding domain socket listener${name ? ` for '${name}'` : ''} at ${port}: the ${Buffer.byteLength(path)}-byte path ${path} exceeds the platform limit of ${getDomainSocketPathMaxBytes()} bytes. Continuing without this domain socket.`
	);
	return Promise.resolve({ port, failed: true });
}

let mirrorBindSequence = 0;
function mirrorBindPath(socketPath?: any) {
	return join(dirname(socketPath), `.${threadId}.${++mirrorBindSequence}`);
}

const POOL_BIND_RETRY_MS = 60_000;
/**
 * A per-thread mirror skipped here was registered while its owning pool was still pending, so its metadata is
 * retracted: a proxy reading the sockets directory must not route to it.
 */
export function bindsDomainSocketHere(port: string, server: any): boolean {
	if (thisThreadsIsolatedApplication() && !server.isPerThreadSocket) return false;
	if (shouldBindListenerHere(port)) return true;
	if (server.isPerThreadSocket) httpComponent.markUdsBindFailed(port);
	return false;
}
/** Listeners a shutdown drain stopped, which a bind that had not yet begun must not start. */
const stoppedListeners = new WeakSet<object>();
let listening;
function listenOnPorts() {
	if (isProcessShuttingDown()) return Promise.resolve([]);
	if (listening) return Promise.all(listening);
	if (isBun) return Promise.all((listening = [listenOnPortsBun()]));
	listening = [];
	for (let port in SERVERS) {
		const server = SERVERS[port];
		if (stoppedListeners.has(server)) continue;

		// If server is unix domain socket
		// A worker dedicated to an isolated application binds only its own per-thread mirrors: not the shared
		// ports (the kernel would hand it every application's connections) and not a global domain socket
		// such as the operations API's, which it would take from the main thread.
		if (port.includes?.('/')) {
			if (bindsDomainSocketHere(port, server)) listening.push(listenOnDomainSocket(port, server));
			continue;
		}
		if (thisThreadsIsolatedApplication() || !shouldBindListenerHere(port)) continue;
		// A pool worker binds only its type's own listeners, which http.threadRange does not cover.
		const poolWorker = isDedicatedPoolWorker();
		let listen_on;
		let ownerWorkerIndex = 0; // lowest eligible worker index for this port
		const threadRange = env.get(terms.CONFIG_PARAMS.HTTP_THREADRANGE);
		if (threadRange && !poolWorker) {
			let threadRangeArray = typeof threadRange === 'string' ? threadRange.split('-') : threadRange;
			let threadIndex = getWorkerIndex();
			if (threadIndex < threadRangeArray[0] || threadIndex > threadRangeArray[1]) {
				continue;
			}
			ownerWorkerIndex = +threadRangeArray[0];
		}

		try {
			const lastColon = port.lastIndexOf(':');
			if (lastColon > 0)
				// if there is a colon, we assume it is a host:port pair, and then strip brackets as that is a common way to
				// specify an IPv6 address
				listen_on = {
					host: port.slice(0, lastColon).replace(/[[\]]/g, ''),
					port: +port.slice(lastColon + 1),
					reusePort: !isWindows && !server.noReusePort,
				};
			else listen_on = { port: +port, host: '::', reusePort: !isWindows && !server.noReusePort };
			if (isNaN(listen_on.port)) continue;
		} catch (error) {
			harperLogger.error(`Unable to bind to port ${port}`, error);
			continue;
		}
		// An exclusive (non-reusePort) bind of a dedicated listener (see onSocket()) or of a pool-owned
		// listener has a single deterministic owner -- the lowest eligible worker index, or pool member 0 --
		// instead of every worker racing for it. Nothing else in-process can then hold its port (the main
		// thread doesn't bind these, and restarts of the owner are non-overlapping on non-reusePort
		// platforms, see restartWorkers()), which makes the owner's EADDRINUSE below unambiguously external.
		if (poolWorker) {
			if (!listen_on.reusePort && poolMemberIndex() !== 0) continue;
		} else if (
			server.dedicatedListener &&
			!listen_on.reusePort &&
			!isMainThread &&
			getWorkerIndex() !== ownerWorkerIndex
		)
			continue;
		let bindRetryDeadline;
		listening.push(
			new Promise<any>((resolve, reject) => {
				server
					.listen(listen_on, () => {
						resolve({ port, name: server.name, protocol_name: server.protocol_name });
						harperLogger.trace('Listening on port ' + port, threadId);
					})
					.on('error', (err) => {
						if (err.code !== 'EADDRINUSE') return reject(err);
						// A pool worker exists to serve the listeners its type owns, and its siblings co-bind
						// (reusePort) or defer to pool member 0, so this conflict is external: failing startup is
						// what keeps a pool with no reachable listener from reporting ready.
						if (poolWorker) {
							// Without reusePort the outgoing member 0 of a restart may still hold the port while it drains.
							bindRetryDeadline ??= Date.now() + POOL_BIND_RETRY_MS;
							if (!listen_on.reusePort && !serversClosing && Date.now() < bindRetryDeadline) {
								setTimeout(() => (serversClosing ? reject(err) : server.listen(listen_on)), 250).unref();
								return;
							}
							logExternalBindConflict(port, err);
							return reject(err);
						}
						// An EADDRINUSE here is unambiguously an unrelated external process already
						// holding the port (which will silently receive this listener's traffic) when:
						// - the listener uses reusePort: Harper's supported Node fully supports
						//   SO_REUSEPORT, so sibling workers share the port and never raise EADDRINUSE,
						//   even across an overlapping restart (the replacement co-binds while the old
						//   worker is still up); or
						// - this is the main thread: it binds the HTTP/operations ports (awaited) before
						//   any worker starts and never restarts, so nothing in-process can already hold
						//   them; or
						// - this is a dedicated listener's owner worker (gated above): no other thread
						//   binds it, and its restarts are non-overlapping without reusePort.
						// The remaining case — a worker's exclusive HTTP bind on macOS/Windows —
						// deterministically loses to the main thread's earlier bind; that benign
						// EADDRINUSE stays swallowed silently. Resolve either way so one unavailable
						// port doesn't stall the rest of this thread's boot.
						if (listen_on.reusePort || isMainThread || server.dedicatedListener) logExternalBindConflict(port, err);
						resolve({ port, name: server.name, protocol_name: server.protocol_name });
					});
			})
		);
	}
	const uwsServeConfigs = httpComponent.uwsServeConfigs;
	if (uwsServeConfigs) {
		for (const key in uwsServeConfigs) {
			const started = listenOnUwsServer(key, uwsServeConfigs[key]);
			if (started) listening.push(started);
		}
	}
	return Promise.all(listening);
}

/** Undefined when this thread does not bind the uWS server. */
function listenOnUwsServer(key: string, cfg: any) {
	if (!shouldStartUwsListenerHere(cfg)) return; // dedicated worker: its own mirrors only
	if (!shouldBindListenerHere(key)) {
		httpComponent.markUdsBindFailed(key);
		return;
	}
	// a UDS mirror, which the Node server serves whenever uWS cannot
	const fallbackServer = cfg.fallbackServer;
	if (fallbackServer) {
		if (!uwsServerRuntimeModule.uwsUsable()) {
			harperLogger.debug?.(`Serving ${key} with the Node.js HTTP server: the uWS server cannot load`);
			return listenOnNodeMirror(key, cfg);
		}
		if (nodeServesPort(cfg.chainPort)) {
			harperLogger.info(`Serving ${key} with the Node.js HTTP server: ${new NodeServesPort(cfg.chainPort).message}`);
			return listenOnNodeMirror(key, cfg);
		}
	}
	const socketPath = cfg.socketPath;
	let bindPath = socketPath;
	if (socketPath) {
		if (fallbackServer && !isWindows) bindPath = mirrorBindPath(socketPath);
		const overlong = [socketPath, bindPath].find((path) => isDomainSocketPathTooLong(path));
		if (overlong) return skipOverlongDomainSocket(key, overlong);
		if (bindPath === socketPath && existsSync(socketPath)) unlinkSync(socketPath);
	}
	const { createUwsServer } = uwsServerRuntimeModule;
	return createUwsServer(bindPath === socketPath ? cfg : { ...cfg, socketPath: bindPath })
		.then((uws) => {
			// One continuation from the shutdown check to SERVERS, so closeServers() either finds this
			// listener or it is never published: a shutdown that began during the bind must not displace
			// the mirror still serving this path.
			try {
				if (serversClosing || isProcessShuttingDown()) throw new Error(`Not publishing ${key}: shutting down`);
				// registered while uWS was binding: the Node server is what serves such a port
				if (fallbackServer && nodeServesPort(cfg.chainPort)) throw new NodeServesPort(cfg.chainPort);
				// published by rename, as listenOnDomainSocket does, so the path never stops naming a listener
				if (bindPath !== socketPath) renameSync(bindPath, socketPath);
			} catch (error) {
				uws.close();
				if (bindPath !== socketPath) {
					try {
						unlinkSync(bindPath);
					} catch {}
				}
				throw error;
			}
			const { drain } = uws;
			// no closeIdleConnections: closeServers() waits on drain() instead of its Node keep-alive loop
			SERVERS[key] = {
				// Requests drain first; like a Node server, the listener is closed once its WebSockets are too.
				close(callback, requestsDrained) {
					drain(() => {
						requestsDrained?.();
						httpComponent.whenUwsWebSocketsClosed(cfg).then(() => callback?.());
					});
				},
			};
			if (fallbackServer) cfg.servedBy = 'uws';
			// createUwsServer() only resolves once uWS's own listen_unix() confirms the bind, so
			// ownership is confirmed now (see http.ts's ownership-aware cleanupUdsFiles()).
			if (socketPath) httpComponent.recordUdsBindSuccess(socketPath);
			harperLogger.info('uWS listening on ' + (socketPath ?? cfg.port));
			return { port: key };
		})
		.catch((error) => {
			if (!fallbackServer || serversClosing || isProcessShuttingDown()) throw error;
			if (error instanceof NodeServesPort)
				harperLogger.info(`Serving ${key} with the Node.js HTTP server: ${error.message}`);
			else harperLogger.error(`Serving ${key} with the Node.js HTTP server: the uWS server could not bind it`, error);
			return listenOnNodeMirror(key, cfg);
		});
}

class NodeServesPort extends Error {
	constructor(port: number | string) {
		super(
			`port ${port} has server.upgrade() middleware, a server registered with server.http(), or a replication listener`
		);
	}
}

/**
 * Upgrade middleware may hand the connection's socket to another server, a server registered with
 * server.http(server) is reached through the Node server's 'unhandled' cascade, and replication reads the
 * Node socket: uWS can do none of these.
 */
function nodeServesPort(port: number | string): boolean {
	return (
		httpComponent.hasUpgradeMiddleware(port) ||
		httpComponent.hasCascadedServer(port) ||
		httpComponent.hasReplicationListener(port)
	);
}

function listenOnNodeMirror(key: string, cfg: any) {
	cfg.servedBy = 'node';
	SERVERS[key] = cfg.fallbackServer;
	return listenOnDomainSocket(key, cfg.fallbackServer);
}

/**
 * Log that a port could not be bound because an unrelated process already holds it — meaning that
 * process, not this listener, will receive the port's traffic. Only called once in-process
 * collisions have been ruled out (reusePort sharing, or the main thread's first-bind ordering),
 * so this is unambiguously external.
 */
function logExternalBindConflict(port?: any, err?: any) {
	// `port` is a string key from `for..in SERVERS`, but portServer may be keyed by the numeric
	// port setPortServerMap() was called with, so fall back to a numeric lookup.
	const registered = portServer.get(port) ?? portServer.get(Number(port));
	const owner = registered?.[registered.length - 1];
	harperLogger.error(
		`Failed to bind ${owner?.protocol_name ?? 'socket'} listener${owner?.name ? ` for component '${owner.name}'` : ''} to port ${port}: address already in use by another process`,
		err
	);
}

async function listenOnPortsBun() {
	const isMac = process.platform === 'darwin';
	const bunServeConfigs = httpComponent.bunServeConfigs;
	for (let port in bunServeConfigs) {
		const config = bunServeConfigs[port];
		if (!shouldBindListenerHere(port)) continue;
		const threadRange = env.get(terms.CONFIG_PARAMS.HTTP_THREADRANGE);
		if (threadRange && !thisThreadsIsolatedApplication() && !isDedicatedPoolWorker()) {
			let threadRangeArray = typeof threadRange === 'string' ? threadRange.split('-') : threadRange;
			let threadIndex = getWorkerIndex();
			if (threadIndex < threadRangeArray[0] || threadIndex > threadRangeArray[1]) {
				continue;
			}
		}
		try {
			// Parse "host:port" strings the same way as listenOnPorts() does for Node
			let portHostname;
			let portNumber;
			const lastColon = String(port).lastIndexOf(':');
			if (lastColon > 0 && !String(port).startsWith('/')) {
				portHostname = String(port).slice(0, lastColon).replace(/[[\]]/g, '');
				portNumber = +String(port).slice(lastColon + 1);
			} else {
				portNumber = +port;
			}
			const serveOptions: any = {
				port: portNumber,
				// Respect the per-server reusePort decision made in http.ts (the operations API
				// opts out so it stays exclusive); fall back to the platform default otherwise.
				reusePort: config.reusePort ?? (!isWindows && !isMac),
				fetch: config.fetch,
			};
			// as in listenOnPorts(): an exclusive pool-owned bind belongs to pool member 0 alone
			if (!serveOptions.reusePort && isDedicatedPoolWorker() && poolMemberIndex() !== 0) continue;
			if (portHostname) serveOptions.hostname = portHostname;
			// Add TLS config if this is a secure server
			if (config.isSecure && config.tlsSelector) {
				// Wait for TLS certs to be loaded
				const defaultContext = await config.tlsSelector.ready;
				if (defaultContext) {
					const tlsOpts: any = {
						cert: defaultContext.options.cert,
						key: defaultContext.options.key,
					};
					// Bun expects ca as string or array of strings; only include if valid
					let ca = defaultContext.options.ca;
					if (ca) {
						if (Array.isArray(ca)) ca = ca.filter((entry) => typeof entry === 'string');
						if (typeof ca === 'string' || (Array.isArray(ca) && ca.length > 0)) {
							tlsOpts.ca = ca;
						}
					}
					serveOptions.tls = tlsOpts;
				}
				// Set up listener for cert updates to reload TLS
				const pseudoServer = config.pseudoServer;
				if (pseudoServer?.secureContextsListeners) {
					pseudoServer.secureContextsListeners.push(() => {
						const updatedCtx = config.tlsSelector.defaultContext;
						if (updatedCtx && SERVERS[port]?.reload) {
							const tlsUpdate: any = {
								cert: updatedCtx.options.cert,
								key: updatedCtx.options.key,
							};
							let ca = updatedCtx.options.ca;
							if (ca) {
								if (Array.isArray(ca)) ca = ca.filter((entry) => typeof entry === 'string');
								if (typeof ca === 'string' || (Array.isArray(ca) && ca.length > 0)) {
									tlsUpdate.ca = ca;
								}
							}
							SERVERS[port].reload({ tls: tlsUpdate });
						}
					});
				}
			}
			// Add WebSocket handlers if configured
			if (config.websocket) {
				serveOptions.websocket = config.websocket;
			}
			// If this is a unix domain socket path
			if (String(port).includes('/')) {
				if (existsSync(port)) unlinkSync(port);
				serveOptions.unix = port;
				delete serveOptions.port;
			}
			if (isNaN(serveOptions.port)) continue;
			// Keep ownership independent of address syntax: adding a Bun UDS route later must not widen
			// a dedicated worker's ingress beyond its application-addressed mirror below.
			if (!thisThreadsIsolatedApplication()) {
				const bunServer = Bun.serve(serveOptions);
				SERVERS[port] = bunServer;
				harperLogger.trace('Bun listening on port ' + port, threadId);
			}

			// Create a corresponding Unix Domain Socket mirror for secure ports
			const socketsDir =
				config.isSecure && env.get(terms.CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS)
					? httpComponent.ensureSocketsDirectory()
					: undefined;
			if (socketsDir) {
				const isolatedApplication = thisThreadsIsolatedApplication();
				const socketName = isolatedApplication
					? applicationSocketName(isolatedApplication, port)
					: `${getWorkerIndex()}-${port}`;
				const udsPath = join(socketsDir, `${socketName}.sock`);
				const yamlPath = join(socketsDir, `${socketName}.yaml`);
				if (existsSync(udsPath)) unlinkSync(udsPath);

				// Create a plain HTTP Bun server on the UDS (no TLS)
				const udsServer = Bun.serve({
					unix: udsPath,
					fetch: config.fetch,
					websocket: config.websocket,
				});
				SERVERS[udsPath] = udsServer;
				httpComponent.registerUdsCleanupPaths(udsPath, yamlPath);
				// Bun.serve() above already succeeded (a bind failure throws synchronously into the
				// surrounding catch), so this worker's ownership of udsPath is confirmed now.
				httpComponent.recordUdsBindSuccess(udsPath);

				const writeMetadata = () => httpComponent.writeUdsMetadata(yamlPath, port, config.pseudoServer);
				httpComponent.publishUdsMetadata(udsPath, config.tlsSelector.ready, config.pseudoServer, writeMetadata);
				harperLogger.info('Domain socket listening on ' + udsPath);
			}
		} catch (error) {
			harperLogger.status({ problem: 'server.port-bind' }).error(`Unable to start Bun server on port ${port}`, error);
			if (thisThreadsIsolatedApplication() || isDedicatedPoolWorker()) throw error;
		}
	}
	// Also start any non-HTTP servers (raw socket servers) that were registered in SERVERS
	const rawListeners: any = [];
	for (let port in SERVERS) {
		const server = SERVERS[port];
		// Skip Bun servers (they're already listening) and config objects
		if (server?.stop || bunServeConfigs[port] || stoppedListeners.has(server)) continue;
		if (server?.listen) {
			if (port.includes?.('/')) {
				if (bindsDomainSocketHere(port, server)) rawListeners.push(listenOnDomainSocket(port, server));
			} else {
				if (!shouldBindListenerHere(port)) continue;
				const lastColon = String(port).lastIndexOf(':');
				const rawHostname = lastColon > 0 ? String(port).slice(0, lastColon).replace(/[[\]]/g, '') : null;
				const portNum = lastColon > 0 ? +String(port).slice(lastColon + 1) : +port;
				// These raw-socket listens bind exclusively (no reusePort), so a dedicated listener
				// gets a single owner worker — same reasoning as listenOnPorts(). Bun restarts are
				// already non-overlapping (see restartWorkers()).
				if (
					isDedicatedPoolWorker()
						? poolMemberIndex() !== 0
						: server.dedicatedListener && !isMainThread && getWorkerIndex() !== 0
				) {
					rawListeners.push(Promise.resolve({ port }));
					continue;
				}
				rawListeners.push(
					new Promise<any>((resolve, reject) => {
						server
							.listen({ port: portNum, host: rawHostname || (isMac ? '0.0.0.0' : '::') }, () => {
								resolve({ port });
								harperLogger.trace('Listening on port ' + port, threadId);
							})
							.on('error', (err) => {
								if (err.code !== 'EADDRINUSE' || isDedicatedPoolWorker()) return reject(err);
								// The main thread binds before any worker and never restarts, and a
								// dedicated listener's owner worker is the only thread that binds it — in
								// both cases EADDRINUSE can only come from an unrelated external process;
								// surface it (see listenOnPorts()). Otherwise another worker already bound
								// the port — that's fine.
								if (isMainThread || server.dedicatedListener) logExternalBindConflict(port, err);
								resolve({ port });
							});
					})
				);
			}
		}
	}
	return Promise.all(rawListeners);
}
if (
	!isMainThread &&
	!workerData?.noServerStart &&
	process.argv[1] &&
	existsSync(process.argv[1]) &&
	realpathSync(process.argv[1]) === join(RUNTIME_SRC_ROOT, `server/threads/threadServer${RUNTIME_FILE_EXT}`)
) {
	// The shared module graph also loads here in job and user workers, which must not bind listeners.
	(async () => {
		parentPort?.ref();
		env.initSync();
		const { runStartup } = await import('../../utility/lifecycle.ts');
		await runStartup();
		if (isProcessShuttingDown()) return shutdownServers();
		await startServers();
	})().catch((err) => {
		if (isProcessShuttingDown()) return shutdownServers();
		harperLogger.fatal('Worker failed to start', err);
		realExit(1);
	});
}

/**
 * Direct socket listener
 * @param listener
 * @param options
 */
function onSocket(listener?: any, options?: any) {
	let socketServer: any;
	const created: any[] = [];
	const { threadType } = options;
	for (const port of [options.securePort, options.port]) {
		if (!port) continue;
		const owner = listenerOwner(port);
		if (threadType) {
			if (SERVERS[port] && owner === undefined)
				throw new Error(
					`Port ${port} already serves listeners on every worker, so '${threadType}' workers cannot own it`
				);
			claimListener(port, threadType);
		} else if (owner !== undefined)
			throw new Error(`Port ${port} is owned by '${owner}' workers, so it cannot serve listeners on every worker`);
	}
	if (options.securePort) {
		setPortServerMap(options.securePort, { protocol_name: 'TLS', name: getComponentName() });
		// usageType lets a caller's certificates (tagged via hdb_certificate.uses) win the quality
		// bonus in createTLSSelector for this listener, the same way http.ts's usageType does for
		// operations-api/http listeners; falls back to the generic 'server' type for callers that
		// don't specify one.
		const usageType = options.usageType ?? 'server';
		const SNICallback = createTLSSelector(usageType, options.mtls);
		// OpenSSL takes the cipher list (and its @SECLEVEL) from the context the server was created with;
		// a context swapped in by the SNI callback doesn't carry its own cipher list onto the connection.
		// The listener-level string is therefore the only one honored — resolve it from every configured
		// source (see resolveEffectiveTlsCiphers in keys.ts).
		const effectiveCiphers = getEffectiveTlsCiphers(usageType, options.mtls);
		// Own const, NOT the shared `socketServer` binding: a caller registering both ports (MQTT's
		// port + securePort) reaches the plain-TCP branch below, which reassigns `socketServer` to
		// the 1883 server. The writeMetadata closure below outlives this function, so capturing the
		// mutable binding made every secure-port metadata write read `secureContexts` off the plain
		// TCP server (undefined) and publish an empty `certificates:` list — the #1998 bug that let
		// an SNI-routing proxy (Symphony) fall back to the node certificate on 8883.
		const secureSocketServer: any = createSecureSocketServer(
			{
				rejectUnauthorized: Boolean(options.mtls?.required),
				requestCert: Boolean(options.mtls),
				...socketOptionDefaults,
				ciphers: effectiveCiphers,
				SNICallback,
			},
			listener
		);
		socketServer = secureSocketServer;
		created.push(secureSocketServer);
		// a handshake that fails never reaches the listener, so it is counted here
		if (options.usageType === 'mqtt') secureSocketServer.on('tlsClientError', recordTlsRefusal);
		secureSocketServer.appliedCiphers = effectiveCiphers ?? null;
		secureSocketServer.verifiesClientCerts = Boolean(options.mtls);
		secureSocketServer.mtlsRequired = Boolean(options.mtls?.required);
		SNICallback.initialize(secureSocketServer);
		// Only opt out of reusePort on macOS, which doesn't reliably support SO_REUSEPORT on all
		// socket types (ENOTSUP). Everywhere else, sharing the port lets every worker accept
		// connections for this listener (e.g. MQTT), matching how HTTP servers are bound; without
		// it only the first worker to bind serves the port and every sibling's listen() fails with
		// a silently-swallowed EADDRINUSE.
		if (process.platform === 'darwin') secureSocketServer.noReusePort = true;
		// Unlike HTTP/operations ports, these component listeners are never bound by the main
		// thread (components don't run handleApplication there), so a worker owns them. Marking
		// them lets listenOnPorts() give an exclusive (non-reusePort) one a single deterministic
		// owner worker, which makes any EADDRINUSE on it unambiguously an external process.
		secureSocketServer.dedicatedListener = true;
		secureSocketServer.rawSocketListener = true;
		SERVERS[options.securePort] = secureSocketServer;

		// Create a corresponding Unix Domain Socket mirror for the secure socket
		const socketsDir =
			env.get(terms.CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS) && shouldBindListenerHere(options.securePort)
				? httpComponent.ensureSocketsDirectory()
				: undefined;
		if (socketsDir) {
			const isolatedApplication = thisThreadsIsolatedApplication();
			const socketName = isolatedApplication
				? applicationSocketName(isolatedApplication, options.securePort)
				: `${getWorkerIndex()}-${options.securePort}`;
			const udsPath = join(socketsDir, `${socketName}.sock`);
			const yamlPath = join(socketsDir, `${socketName}.yaml`);

			// Strip the PROXY header (v1 or v2) a fronting proxy (e.g. symphony) prepends,
			// BEFORE invoking the listener: raw-protocol handlers (MQTT) read
			// socket.authorized/remoteAddress at connection time, so the data-interception
			// approach the HTTP UDS mirror uses (enableProxyProtocol) would apply the
			// forwarded mTLS identity too late.
			const udsServer: any = createSocketServer({ ...socketOptionDefaults }, withProxyProtocol(listener));

			udsServer.isPerThreadSocket = true;
			udsServer.rawSocketListener = true;
			created.push(udsServer);
			if (threadType) claimListener(udsPath, threadType);
			SERVERS[udsPath] = udsServer;
			httpComponent.registerUdsCleanupPaths(udsPath, yamlPath);

			const writeMetadata = () =>
				httpComponent.writeUdsMetadata(yamlPath, options.securePort, secureSocketServer, undefined, undefined, true);
			httpComponent.publishUdsMetadata(udsPath, SNICallback.ready, secureSocketServer, writeMetadata);
		}
	}
	if (options.port) {
		setPortServerMap(options.port, { protocol_name: 'TCP', name: getComponentName() });
		socketServer = createSocketServer({ ...socketOptionDefaults }, listener);
		// See the securePort path above: opt out of reusePort only on macOS so every worker can
		// accept connections for this listener elsewhere, and mark it worker-owned.
		if (process.platform === 'darwin') socketServer.noReusePort = true;
		socketServer.dedicatedListener = true;
		socketServer.rawSocketListener = true;
		SERVERS[options.port] = socketServer;
		created.push(socketServer);
	}
	if (socketServer)
		socketServer[STOP_ACCEPTING] = () => {
			for (const server of created) {
				stoppedListeners.add(server);
				try {
					server.close();
				} catch (error) {
					harperLogger.trace('Could not stop a socket listener accepting', error);
				}
			}
		};
	return socketServer;
}
