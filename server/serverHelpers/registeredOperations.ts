import type { MetricsFormat } from '../../resources/analytics/metrics.ts';
import { operationDispatchState, type LocalOperationDispatch } from './operationDispatchState.ts';
/**
 * Cross-thread bridge for `server.registerOperation()` (#1736).
 *
 * Components (jsResource `resources.js`, Plugin API `handleApplication`) load per-worker, so a
 * `registerOperation()` call made there lands in that worker's module-local OPERATION_FUNCTION_MAP.
 * The ops-API HTTP dispatcher runs only on the main thread and reads the main thread's copy of
 * that map, so such operations were unreachable ("Operation '<name>' not found") for every caller.
 *
 * The bridge mirrors the RESOURCE_OPENAPI request/response pattern (operationsServer.ts /
 * itc/serverHandlers.js), with one deliberate difference: executing an operation is side-effecting,
 * so a request is sent to exactly ONE registering worker (never broadcast-first-wins).
 *
 *  - Worker: `registerOperation()` announces the name (OPERATION_REGISTERED) to all threads;
 *    only the main thread records it, as name -> Set<threadId>, plus `grantable`.
 *  - Main: on an OPERATION_FUNCTION_MAP miss, `getRemoteOperationFunction()` supplies a forwarding
 *    function that sends the request body (OPERATION_EXECUTE_REQUEST) to one live registering
 *    worker and awaits the correlated OPERATION_EXECUTE_RESPONSE.
 *  - Worker: executes through the normal `chooseOperation` + `processLocalTransaction` path, so
 *    permission checks run where the operation function (and its metadata) actually exists. The
 *    main thread performs authentication only and forwards the resolved `hdb_user`.
 *
 * The same transport runs the other way for operations only the main thread registered (the
 * built-in agent's, from `startOnMainThread`): main announces them, and a worker's local miss for
 * an announced name is sent to thread 0 (#4134). A request that arrived over the bridge is
 * dispatched locally only, so the two directions cannot chain into a loop.
 */
import { MessageChannel, type MessagePort, isMainThread, threadId, workerData } from 'node:worker_threads';
import { Readable } from 'node:stream';
import * as terms from '../../utility/hdbTerms.ts';
import * as env from '../../utility/environment/environmentManager.ts';
import harperLogger from '../../utility/logging/harper_logger.ts';
import { ClientError, ServerError } from '../../utility/errors/hdbError.ts';
import PermissionResponseObject from '../../security/data_objects/PermissionResponseObject.ts';
import { sendItcEvent } from '../threads/itc.ts';
import {
	hasThreadExited,
	onMessageByType,
	onThreadExit,
	registerWorkerDataProvider,
} from '../threads/manageThreads.ts';
import {
	registerWorkerGrantableOperation,
	unregisterWorkerGrantableOperation,
} from '../../utility/operationPermissions.ts';
import { runWithOperationAuthorizationBypass } from './operationAuthorizationState.ts';
import { isOperationLogEnabled, operationLogViewOf, setOperationLogView } from '../../utility/operationLogView.ts';
import { onStartup } from '../../utility/lifecycle.ts';

const operationLog = harperLogger.loggerWithTag('operation');

// The connected-ports array with `sendToThread` — assigned to the `threads` global by
// manageThreads via _assignPackageExport (the same access pattern as itc/serverHandlers.js;
// the globals.js `exports.threads` binding is reassigned after load, so it can't be imported).
declare const threads: { sendToThread(threadId: number, message: any, transferList?: any[]): boolean };

// Fields attached to a request body by the HTTP/auth layer that must not (and often cannot)
// cross the thread boundary via structured clone.
const NON_FORWARDABLE_FIELDS = ['baseRequest', 'baseResponse', 'fastifyResponse', 'progress', 'parsed_sql_object'];

// Bound how long the main thread waits for a worker to finish a forwarded operation. Past the
// operations-API connection timeout the client socket is gone anyway; this just prevents a
// wedged-but-alive worker from leaking pending forwards forever.
let EXECUTE_TIMEOUT_MS = env.get(terms.CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT) || 120_000;
onStartup(() => {
	EXECUTE_TIMEOUT_MS = env.get(terms.CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT) || 120_000;
});

// Dispatch functions injected by serverUtilities at its module load (it statically imports this
// module, so a plain import here would be a cycle; a runtime require of a .ts path doesn't
// survive the dist build). A worker can only receive an execute request after announcing a
// registration — which goes through serverUtilities — so these are always set on that path.
export function setLocalOperationDispatch(dispatch: LocalOperationDispatch) {
	operationDispatchState.local = dispatch;
}

/** name -> threadIds of workers that registered it (main thread only) */
const registeredByWorker = new Map<string, Set<number>>();
// Per originator, not per name: a rolling deploy whose new generation drops `requiresSuperUser`
// must keep routing the name while retracting grantability, which a name-level flag cannot express.
const grantableByWorker = new Map<string, Set<number>>();
const pendingExecutions = new Map<
	number,
	{ targetThreadId: number; resolve: (result: any) => void; reject: (error: Error) => void }
>();
let nextRequestId = 1;
let listenersAttached = false;

const MAIN_THREAD_ID = 0;
const mainThreadOperations = new Map<string, boolean>();
// In a worker spawned by a worker, thread 0 addresses the parent, which could never answer, so
// only a worker main spawned (the one that gets a snapshot) learns names to forward.
const spawnedByMain = Array.isArray(workerData?.mainThreadOperations);
if (isMainThread) {
	// Main loads its components before it starts workers, so the snapshot covers boot with no
	// window in which a worker serves requests without the names.
	registerWorkerDataProvider('mainThreadOperations', () => [...mainThreadOperations]);
} else if (spawnedByMain) {
	for (const [name, grantable] of workerData.mainThreadOperations) recordMainThreadOperation(name, grantable);
}

export function mainThreadReachable(): boolean {
	return isMainThread || spawnedByMain;
}

function recordMainThreadOperation(name: string, grantable: boolean) {
	if (!isMainThread && !spawnedByMain) return;
	mainThreadOperations.set(name, grantable);
	if (isMainThread) return;
	if (grantable) registerWorkerGrantableOperation(name);
	else unregisterWorkerGrantableOperation(name);
}

/**
 * Announce a registration so the other side of the bridge can forward calls here. Fire-and-forget —
 * a lost announcement just means the op stays unreachable from that thread, and the broadcast has
 * its own ack timeout.
 */
export function announceRegisteredOperation(name: string, grantable = false) {
	if (isMainThread) recordMainThreadOperation(name, grantable);
	// Job workers are left out of ordinary gossip, but a job already running may call the operation.
	sendItcEvent(
		{
			type: terms.ITC_EVENT_TYPES.OPERATION_REGISTERED,
			message: { name, grantable },
		},
		isMainThread
	).catch((error) => operationLog.error(`Failed to announce registered operation '${name}'`, error));
}

export function operationRegisteredHandler(event: {
	message?: { name?: string; grantable?: boolean; originator?: number };
}) {
	const { name, grantable, originator } = event?.message ?? {};
	if (typeof name !== 'string' || typeof originator !== 'number') return;
	if (!isMainThread) {
		if (originator === MAIN_THREAD_ID) recordMainThreadOperation(name, grantable === true);
		return;
	}
	// An announcement can lose the race with its own thread's exit, and exit notification fires once
	// per thread, so without this the entry would never be cleaned up. Reads manageThreads' tombstone
	// rather than keeping a second one: job threads are one-shot workers, so a duplicate here would
	// grow per completed job, not per worker restart.
	if (hasThreadExited(originator)) {
		operationLog.debug(`Ignoring operation '${name}' announced by exited worker thread ${originator}`);
		return;
	}
	let workerIds = registeredByWorker.get(name);
	if (!workerIds) registeredByWorker.set(name, (workerIds = new Set()));
	workerIds.add(originator);
	// Mirroring only widens what an allowlist may name; enforcement stays on the worker's
	// chooseOperation. A re-announcement that drops the permission retracts this thread's claim.
	setWorkerGrantable(name, originator, grantable === true);
	operationLog.debug(`Registered operation '${name}' announced by worker thread ${originator}`);
}

/**
 * A worker that dies mid-execution can never respond, so fail its in-flight forwards rather than
 * waiting out the timeout, and forget its registrations (a replacement re-registers on load).
 */
function handleThreadExit(deadThreadId: number) {
	for (const [name, workerIds] of registeredByWorker) {
		if (!workerIds.delete(deadThreadId)) continue;
		// A surviving worker that never declared a permission must not keep the name admissible.
		if (workerIds.size === 0) dropRegistration(name);
		else setWorkerGrantable(name, deadThreadId, false);
	}
	for (const [requestId, pending] of pendingExecutions) {
		if (pending.targetThreadId === deadThreadId) {
			pendingExecutions.delete(requestId);
			pending.reject(new ServerError('The worker thread executing this operation exited', 503));
		}
	}
}

function setWorkerGrantable(name: string, threadId: number, grantable: boolean) {
	let grantableIds = grantableByWorker.get(name);
	if (grantable) {
		if (!grantableIds) grantableByWorker.set(name, (grantableIds = new Set()));
		grantableIds.add(threadId);
		registerWorkerGrantableOperation(name);
	} else if (grantableIds?.delete(threadId) && grantableIds.size === 0) {
		grantableByWorker.delete(name);
		unregisterWorkerGrantableOperation(name);
	}
}

/**
 * Forget an operation no live worker offers any more. Both prune paths — thread exit, and a failed
 * send discovering a dead port — route through here so a name can never keep a route without an
 * owner. Grantability is dropped per owner instead, in `setWorkerGrantable`.
 */
function dropRegistration(name: string) {
	registeredByWorker.delete(name);
	grantableByWorker.delete(name);
	unregisterWorkerGrantableOperation(name);
}

let rotation = 0;
/**
 * Dispatch fallback for a local miss: if the other side of the bridge registered `name`, return a
 * forwarding operation function for it; otherwise undefined (caller falls through to the usual
 * "not found" error). Permission checks are intentionally NOT run on the calling thread for
 * forwarded operations — the function and metadata that `verifyPerms` needs only exist on the
 * registering thread, which runs the full `chooseOperation` check with the forwarded `hdb_user`.
 */
export function getRemoteOperationFunction(
	name: string,
	bypassAuth = false
): ((body: any) => Promise<any>) | undefined {
	if (!isRemoteOperation(name)) return undefined;
	if (isMainThread) return (body: any) => executeRemoteOperation(name, body, bypassAuth);
	return (body: any) => executeMainThreadOperation(name, body, bypassAuth);
}

export function isRemoteOperation(name: string): boolean {
	return isMainThread ? registeredByWorker.has(name) : mainThreadOperations.has(name);
}

/**
 * A forwarding operation function for an operation that, for this request, must run on the main thread
 * though this thread has it too (a pull restore, whose job worker main spawns with its credentials).
 */
export function forwardToMainThread(
	name: string,
	bypassAuth = false,
	metricsFormat?: MetricsFormat
): (body: any) => Promise<any> {
	return (body: any) => {
		if (!spawnedByMain)
			throw new ServerError(`Operation '${name}' runs on the main thread, which this thread cannot reach`, 503);
		return executeMainThreadOperation(name, body, bypassAuth, metricsFormat);
	};
}

function attachListeners() {
	if (listenersAttached) return;
	listenersAttached = true;
	onMessageByType(terms.ITC_EVENT_TYPES.OPERATION_EXECUTE_RESPONSE, (event: any) => {
		const { requestId, originator, result, error, stream } = event.message ?? {};
		const pending = pendingExecutions.get(requestId);
		// Defense-in-depth: only the thread the request was sent to may settle it.
		if (!pending || originator !== pending.targetThreadId) {
			stream?.close();
			return;
		}
		pendingExecutions.delete(requestId);
		if (error) pending.reject(toForwardedError(error));
		else if (stream) pending.resolve(readStreamedResult(stream));
		else pending.resolve(result);
	});
	if (!isMainThread) return;
	onThreadExit(handleThreadExit);
	// A registration broadcast while a worker was still loading can reach it before its ITC
	// listener exists, and is then dropped; its snapshot predates the registration.
	onMessageByType(terms.ITC_EVENT_TYPES.CHILD_STARTED, (_message: any, worker: any) => {
		if (typeof worker?.threadId !== 'number') return;
		for (const [name, grantable] of mainThreadOperations) {
			threads.sendToThread(worker.threadId, {
				type: terms.ITC_EVENT_TYPES.OPERATION_REGISTERED,
				message: { name, grantable, originator: MAIN_THREAD_ID },
			});
		}
	});
}

// Armed at load rather than on first use: serverUtilities imports this module during its own load,
// before any worker exists. Thread-exit notification fires once per thread and is dropped outright
// if no listener is attached yet, so a worker dying before its first announcement is processed
// would otherwise leave a registration nothing could ever clean up.
attachListeners();

// `code` and `retryable` tell a caller whether resubmitting is safe (the agent's saved-but-not-run
// prompt is not), so they survive the hop along with the status. Errors render by class name, which is
// public, so a client error is rebuilt as one, under the name it was thrown with.
function toForwardedError(error: {
	message: string;
	statusCode?: number;
	code?: string;
	retryable?: boolean;
	errorName?: string;
	clientError?: boolean;
	permissionReport?: PermissionResponseObject;
}) {
	const forwarded: any = error.clientError
		? new (forwardedErrorClass(error.errorName))(error.message, error.statusCode || 400)
		: new ServerError(error.message, error.statusCode || 500);
	if (error.code !== undefined) forwarded.code = error.code;
	if (error.retryable !== undefined) forwarded.retryable = error.retryable;
	// Structured clone left a plain object; a rebuilt instance is what the next hop's sender recognizes.
	if (error.permissionReport !== undefined) {
		forwarded.http_resp_msg = Object.assign(new PermissionResponseObject(), error.permissionReport);
	}
	return forwarded;
}

const forwardedErrorClasses = new Map<string, typeof ClientError>();

function forwardedErrorClass(name: string | undefined): typeof ClientError {
	if (!name || name === 'ClientError' || !/^[A-Za-z_$][\w$]*$/.test(name)) return ClientError;
	let errorClass = forwardedErrorClasses.get(name);
	if (!errorClass) {
		errorClass = { [name]: class extends ClientError {} }[name];
		forwardedErrorClasses.set(name, errorClass);
	}
	return errorClass;
}

function withoutNonForwardableFields(body: any) {
	const forwardBody = { ...body };
	for (const field of NON_FORWARDABLE_FIELDS) delete forwardBody[field];
	return forwardBody;
}

// The receiving thread needs a view whenever the body has one (its error logging keys off it), but the
// full view only when the operation log will print it. A view never holds a sealed value.
function forwardedLogView(body: any): Record<string, unknown> | undefined {
	const view = operationLogViewOf(body);
	return view && (isOperationLogEnabled() ? view() : { operation: body.operation });
}

/** Resolves with the correlated response; undefined when the target's port is gone. */
function sendExecuteRequest(
	name: string,
	targetThreadId: number,
	forwardBody: any,
	bypassAuth: boolean,
	logView: Record<string, unknown> | undefined,
	metricsFormat?: MetricsFormat
): Promise<any> | undefined {
	const requestId = nextRequestId++;
	let sent;
	try {
		sent = threads.sendToThread(targetThreadId, {
			type: terms.ITC_EVENT_TYPES.OPERATION_EXECUTE_REQUEST,
			message: { requestId, body: forwardBody, bypassAuth, originator: threadId, logView, metricsFormat },
		});
	} catch (error) {
		// Structured-clone failure (e.g. a function or native handle on the request body) is a
		// server-side limitation, not a malformed client request — 500, not 400. No other thread
		// will fare better with the same body.
		operationLog.error(`Failed to forward operation '${name}' to thread ${targetThreadId}`, error);
		throw new ServerError(
			`Operation '${name}' request could not be forwarded to another thread: ${error.message}`,
			500
		);
	}
	if (!sent) return undefined;
	return new Promise((promiseResolve, promiseReject) => {
		const timer = setTimeout(() => {
			pendingExecutions.delete(requestId);
			promiseReject(new ServerError(`Timed out waiting for another thread to execute operation '${name}'`, 503));
		}, EXECUTE_TIMEOUT_MS);
		timer.unref();
		pendingExecutions.set(requestId, {
			targetThreadId,
			resolve(result) {
				clearTimeout(timer);
				promiseResolve(result);
			},
			reject(error) {
				clearTimeout(timer);
				promiseReject(error);
			},
		});
	});
}

async function executeMainThreadOperation(
	name: string,
	body: any,
	bypassAuth: boolean,
	metricsFormat?: MetricsFormat
): Promise<any> {
	const pending = sendExecuteRequest(
		name,
		MAIN_THREAD_ID,
		withoutNonForwardableFields(body),
		bypassAuth,
		forwardedLogView(body),
		metricsFormat
	);
	if (!pending) throw new ServerError(`Operation '${name}' runs on the main thread, which is unreachable`, 503);
	return pending;
}

async function executeRemoteOperation(name: string, body: any, bypassAuth: boolean): Promise<any> {
	const workerIds = registeredByWorker.get(name);
	const forwardBody = withoutNonForwardableFields(body);
	const logView = forwardedLogView(body);

	// Pick one live registering worker (rotating for spread), pruning ids whose port is gone.
	// sendToThread returning false means the worker exited; try the next one.
	while (workerIds?.size) {
		const candidates = [...workerIds];
		const targetThreadId = candidates[rotation++ % candidates.length];
		const pending = sendExecuteRequest(name, targetThreadId, forwardBody, bypassAuth, logView);
		if (pending) return pending;
		// The port is gone, so this thread's claims go with it — grantability included, which
		// handleThreadExit would otherwise not retract while other workers still route the name.
		workerIds.delete(targetThreadId);
		setWorkerGrantable(name, targetThreadId, false);
	}
	if (registeredByWorker.get(name)?.size === 0) dropRegistration(name);
	throw new ServerError(
		`Operation '${name}' is registered by a component but no worker thread is available to run it`,
		503
	);
}

/**
 * ITC handler, receiving side: execute a forwarded operation through the normal dispatch path
 * (permission check + processLocalTransaction) and send the result back to the requesting thread.
 */
export async function operationExecuteRequestHandler(event: {
	message: {
		requestId: number;
		body: any;
		bypassAuth?: boolean;
		metricsFormat?: MetricsFormat;
		originator: number;
		logView?: Record<string, unknown>;
	};
}) {
	const { requestId, body, bypassAuth, originator, logView } = event.message;
	if (logView) setOperationLogView(body, () => logView);
	let response;
	let transfer: MessagePort[] | undefined;
	try {
		const localDispatch = operationDispatchState.local;
		if (!localDispatch) throw new ServerError('This worker thread cannot execute operations', 503);
		// Authorization state travels in the trusted same-process ITC envelope, never in the
		// caller-controlled operation body. This preserves server.operation(..., false) across
		// worker forwarding without creating a client-spoofable request property.
		const trustedBypassAuth = bypassAuth === true;
		const result = await runWithOperationAuthorizationBypass(trustedBypassAuth, () => {
			const operationFunction = localDispatch.chooseOperation(
				body,
				trustedBypassAuth,
				true,
				event.message.metricsFormat
			);
			return localDispatch.processLocalTransaction({ body }, operationFunction);
		});
		if (result instanceof Readable || typeof result?.pipe === 'function') {
			// A byte stream would need its own transfer protocol — explicitly unsupported across threads for now
			// (#1736), rather than failing opaquely. The handler already ran and the stream may hold an open
			// fd/cursor/socket; destroy it rather than abandoning it to GC finalization.
			result.destroy?.();
			throw new ServerError(
				`Operation '${body.operation}' returned a stream; streaming results are not supported for an operation that runs on another thread`,
				501
			);
		}
		if (STREAMED_RESULT_OPERATIONS.has(body.operation) && isRowIterable(result)) {
			// rows cannot be cloned as an iterable, and collecting them could hold a whole wide read on this thread
			const { port1, port2 } = new MessageChannel();
			serveStreamedResult(result, port1);
			response = { requestId, stream: port2 };
			transfer = [port2];
		} else response = { requestId, result };
	} catch (error) {
		response = { requestId, error: toWireError(error) };
	}
	try {
		sendExecuteResponse(originator, response, transfer);
	} catch (error) {
		// The result itself failed to structured-clone; report that instead of leaving the requester
		// to time out.
		operationLog.error(`Failed to send result of operation '${body?.operation}' back to its requester`, error);
		response.stream?.close();
		sendExecuteResponse(originator, {
			requestId,
			error: {
				message: `Operation '${body?.operation}' result could not be returned across threads: ${error.message}`,
				statusCode: 500,
			},
		});
	}
}

function sendExecuteResponse(requestOriginator: number, message: any, transfer?: MessagePort[]) {
	// Stamp this threadId so the requester can verify the response came from the thread the
	// request was actually sent to.
	message.originator = threadId;
	if (
		!threads.sendToThread(
			requestOriginator,
			{ type: terms.ITC_EVENT_TYPES.OPERATION_EXECUTE_RESPONSE, message },
			transfer
		)
	) {
		operationLog.trace(`Dropping operation execute response for request ${message.requestId}: requester unreachable`);
		message.stream?.close();
	}
}

function toWireError(error: any) {
	const responseMessage = error?.http_resp_msg;
	const wireError: any = {
		message: responseMessage?.error ?? responseMessage ?? error?.message,
		statusCode: error?.statusCode,
		code: typeof error?.code === 'string' ? error.code : undefined,
		retryable: typeof error?.retryable === 'boolean' ? error.retryable : undefined,
	};
	if (error instanceof ClientError) {
		wireError.clientError = true;
		wireError.errorName = error.constructor.name;
	}
	// Only a permission report: serverErrorHandler appends `code`/`retryable` to a scalar body but
	// sends an object body as is, so any other object body must keep forwarding as a scalar message.
	if (responseMessage instanceof PermissionResponseObject) wireError.permissionReport = responseMessage;
	return wireError;
}

/** A lazily produced result (an async generator, a search result), as opposed to a value structured clone copies. */
function isRowIterable(result: any): boolean {
	if (result === null || typeof result !== 'object') return false;
	if (Array.isArray(result) || ArrayBuffer.isView(result) || result instanceof ArrayBuffer) return false;
	if (result instanceof Map || result instanceof Set) return false;
	return typeof result[Symbol.asyncIterator] === 'function' || typeof result[Symbol.iterator] === 'function';
}

const STREAM_CHUNK_ITEMS = 500;
// a scrape streams text chunks, so a message is bounded by characters too, unless one chunk alone exceeds it
const STREAM_CHUNK_CHARACTERS = 256 * 1024;
// Operations whose iterable result streams back over a port. The rows are pulled after the operation's own request
// context has exited, so only an operation whose rows read no context belongs here; any other iterable result fails to
// clone as before.
const STREAMED_RESULT_OPERATIONS = new Set<string>([terms.OPERATIONS_ENUM.GET_ANALYTICS]);

/**
 * Producer side of a streamed result: each `next` request gets the next chunk, so this thread holds and clones at most
 * one chunk at a time. A cancel, a closed port (the requester exited) or no request within the execute timeout ends
 * the iterator.
 */
export function serveStreamedResult(result: any, port: MessagePort): void {
	const iterator =
		typeof result[Symbol.asyncIterator] === 'function' ? result[Symbol.asyncIterator]() : result[Symbol.iterator]();
	let finished = false;
	let idle: NodeJS.Timeout | undefined;
	let carried: { item: any } | undefined;
	const finish = () => {
		if (finished) return;
		finished = true;
		clearTimeout(idle);
		port.close();
		Promise.resolve()
			.then(() => iterator.return?.())
			.catch(() => {});
	};
	const awaitRequest = () => {
		clearTimeout(idle);
		idle = setTimeout(finish, EXECUTE_TIMEOUT_MS);
		idle.unref();
	};
	port.on('message', async (request: any) => {
		if (finished) return;
		if (request?.type !== 'next') return finish();
		clearTimeout(idle);
		const items = [];
		let text = 0;
		try {
			let done = false;
			while (items.length < STREAM_CHUNK_ITEMS && text < STREAM_CHUNK_CHARACTERS && !finished) {
				let item;
				if (carried) {
					item = carried.item;
					carried = undefined;
				} else {
					const step = await iterator.next();
					if (finished) return;
					if (step.done) {
						done = true;
						break;
					}
					item = await step.value;
				}
				const length = typeof item === 'string' ? item.length : 0;
				if (items.length > 0 && text + length > STREAM_CHUNK_CHARACTERS) {
					carried = { item };
					break;
				}
				items.push(item);
				text += length;
			}
			if (finished) return;
			port.postMessage({ items, done });
			if (done) finish();
			else awaitRequest();
		} catch (error) {
			// the rows produced before the error still reach the reader, ahead of it, unless they are what failed to clone
			if (!finished) {
				try {
					port.postMessage({ items, error: toWireError(error) });
				} catch (cloneError) {
					try {
						port.postMessage({ items: [], error: toWireError(cloneError) });
					} catch {}
				}
			}
			finish();
		}
	});
	port.on('close', finish);
	port.unref();
	awaitRequest();
}

/** Requester side: an async iterable that pulls the producer's chunks as it is read. */
export function readStreamedResult(port: MessagePort): AsyncIterable<any> {
	port.unref();
	let open = true;
	// the producer closes the port when it gives up waiting, which a pull must not then wait out
	let peerClosed = false;
	port.once('close', () => (peerClosed = true));
	const close = (cancel: boolean) => {
		if (!open) return;
		open = false;
		if (cancel) {
			try {
				port.postMessage({ type: 'cancel' });
			} catch {}
		}
		port.close();
	};
	const pull = () =>
		new Promise<any>((resolve, reject) => {
			if (peerClosed)
				return reject(new ServerError('The thread producing an operation result stopped before it finished', 503));
			const onMessage = (reply: any) => {
				clearTimeout(timer);
				port.off('close', onClose);
				resolve(reply);
			};
			const onClose = () => {
				clearTimeout(timer);
				port.off('message', onMessage);
				reject(new ServerError('The thread producing an operation result stopped before it finished', 503));
			};
			const timer = setTimeout(() => {
				port.off('message', onMessage);
				port.off('close', onClose);
				reject(new ServerError('Timed out waiting for another thread to continue an operation result', 503));
			}, EXECUTE_TIMEOUT_MS);
			timer.unref();
			port.once('message', onMessage);
			port.once('close', onClose);
			try {
				port.postMessage({ type: 'next' });
			} catch (error) {
				clearTimeout(timer);
				port.off('message', onMessage);
				port.off('close', onClose);
				reject(error);
			}
		});
	let iterator: AsyncIterator<any> | undefined;
	return {
		// one port carries one sequence, so every iteration shares one reader
		[Symbol.asyncIterator]() {
			if (iterator) return iterator;
			let items: any[] = [];
			let index = 0;
			let done = false;
			let failure: Error | undefined;
			// overlapping calls take turns, so no two of them read the same reply
			let turn: Promise<unknown> = Promise.resolve();
			const step = async () => {
				while (index >= items.length) {
					if (failure) {
						const error = failure;
						failure = undefined;
						throw error;
					}
					if (done || !open) return { done: true, value: undefined };
					let reply;
					try {
						reply = await pull();
					} catch (error) {
						// return() closes the port under a pull it does not wait for
						if (done) return { done: true, value: undefined };
						close(true);
						throw error;
					}
					// return() may have ended the read while this pull was in flight
					if (done) return { done: true, value: undefined };
					items = reply?.items ?? [];
					index = 0;
					if (reply?.error) {
						close(false);
						done = true;
						failure = toForwardedError(reply.error);
					}
					if (reply?.done) {
						done = true;
						close(false);
					}
				}
				return { done: false, value: items[index++] };
			};
			return (iterator = {
				next() {
					const result = turn.then(step);
					turn = result.catch(() => {});
					return result;
				},
				// cancels at once, so a stalled pull does not keep the producer running; a pending next() then ends done
				async return() {
					close(!done);
					done = true;
					items = [];
					index = 0;
					failure = undefined;
					return { done: true, value: undefined };
				},
			});
		},
	};
}
