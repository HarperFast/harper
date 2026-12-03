import * as itcCjsModule from '../../server/threads/itc.ts';
import * as manageThreadsCjsModule from '../../server/threads/manageThreads.ts';
/**
 * Server→client requests (#1349 §3.7) — `sampling/createMessage`,
 * `elicitation/create`, `roots/list`. A streaming `tools/call` handler can issue
 * a JSON-RPC *request* to the client (delivered on that call's SSE stream) and
 * await the client's response.
 *
 * Cross-worker correlation: the pending-request registry is per-worker (the
 * promise lives on the worker running the tool call), but the client's response
 * is a fresh POST that can land on *any* worker. So a response that doesn't match
 * a local pending entry is fanned out over ITC (`MCP_CLIENT_RESPONSE`); the worker
 * holding the pending entry resolves it. Mirrors the request/response ITC pattern
 * in `components/status/crossThread.ts`.
 *
 * Delivery requires the call's SSE stream, so this is in-band only: a tool can
 * call back into the client during a streaming `tools/call`. Out-of-band
 * (spontaneous) server requests are out of scope for v1.
 */
import { randomUUID } from 'node:crypto';
import harperLogger from '../../utility/logging/harper_logger.ts';
import { ITC_EVENT_TYPES } from '../../utility/hdbTerms.ts';

/** Default time a server→client request waits for a client response. */
const DEFAULT_TIMEOUT_MS = 30_000;
/** Cap on concurrent in-flight server→client requests per worker (backpressure). */
const MAX_PENDING = 100;
/** Per-session sub-cap so one noisy session can't exhaust the whole worker budget. */
const MAX_PENDING_PER_SESSION = 25;
/** Prefix on every server-minted request id; used to gate response fan-out. */
const SERVER_REQUEST_ID_PREFIX = 'srv-';

/** Method → the client capability that must be declared for it (#3.7 gating). */
const METHOD_CAPABILITY: Record<string, string> = {
	'sampling/createMessage': 'sampling',
	'elicitation/create': 'elicitation',
	'roots/list': 'roots',
};
/** The only client capabilities Harper reads, and only for presence. */
export const GATED_CLIENT_CAPABILITIES: readonly string[] = Object.values(METHOD_CAPABILITY);
export const GATED_CLIENT_SUBCAPABILITIES: Readonly<Record<string, readonly string[]>> = {
	elicitation: ['form', 'url'],
	sampling: ['tools'],
};

interface PendingRequest {
	resolve: (result: unknown) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingRequest>();

function key(sessionId: string, id: string | number): string {
	return `${sessionId}\u0000${id}`;
}

/** Count in-flight server→client requests for one session (enforces the per-session cap). */
function countSessionPending(sessionId: string): number {
	// Derive the prefix from key() so it always matches the real separator (a NUL byte).
	const prefix = key(sessionId, '');
	let count = 0;
	for (const k of pending.keys()) if (k.startsWith(prefix)) count++;
	return count;
}

// ── ITC seam ────────────────────────────────────────────────────────────────
// Lazy-required so importing this module in unit tests doesn't pull in the
// thread machinery; a test seam injects a fake.
interface ItcBridge {
	send: (event: { type: string; message: unknown }) => void;
	onMessage: (type: string, cb: (payload: { message: any }) => void) => void;
}
let _itcOverride: ItcBridge | undefined;
let _itcWired = false;

export function _setItcForTest(fake: ItcBridge | undefined): void {
	_itcOverride = fake;
	_itcWired = false;
}

function itc(): ItcBridge {
	if (_itcOverride) return _itcOverride;
	const { sendItcEvent } = itcCjsModule;
	const { onMessageByType } = manageThreadsCjsModule;
	return { send: sendItcEvent, onMessage: onMessageByType };
}

/** Wire the cross-worker response listener once per worker (idempotent). */
function ensureItcWired(): void {
	if (_itcWired) return;
	_itcWired = true;
	itc().onMessage(ITC_EVENT_TYPES.MCP_CLIENT_RESPONSE, ({ message }) => {
		resolveLocal(message.sessionId, message.id, message);
	});
}

/** Resolve/reject a local pending entry from a response payload. Returns true if found. */
function resolveLocal(sessionId: string, id: string | number, payload: { result?: unknown; error?: any }): boolean {
	const entry = pending.get(key(sessionId, id));
	if (!entry) return false;
	clearTimeout(entry.timer);
	pending.delete(key(sessionId, id));
	if (payload.error) entry.reject(new Error(payload.error?.message ?? 'client returned an error'));
	else entry.resolve(payload.result);
	return true;
}

export interface ServerRequestError extends Error {
	code?: number;
}

/**
 * Issue a server→client request and await the client's response. `deliver` pushes
 * the JSON-RPC request frame onto the call's SSE stream. Rejects if the client
 * lacks the required capability, the registry is saturated, or it times out.
 */
export function sendServerRequest(args: {
	sessionId: string;
	method: string;
	params: unknown;
	clientCapabilities: Record<string, unknown> | undefined;
	deliver: (frame: { jsonrpc: '2.0'; id: string; method: string; params: unknown }) => void;
	timeoutMs?: number;
}): Promise<unknown> {
	const { sessionId, method, params, clientCapabilities, deliver } = args;
	const requiredCapability = METHOD_CAPABILITY[method];
	if (requiredCapability && !clientCapabilities?.[requiredCapability]) {
		const err: ServerRequestError = new Error(`client did not declare the '${requiredCapability}' capability`);
		err.code = -32601;
		return Promise.reject(err);
	}
	const full = overCapacity(sessionId);
	if (full) return Promise.reject(full);
	let wireParams = params;
	if (method === 'elicitation/create' || method === 'sampling/createMessage') {
		if (!gatedFieldsSentAsRead(params)) {
			// Gate on what the client will receive: JSON drops inherited and non-enumerable fields and applies
			// `toJSON`, called with the key the SSE frame gives it.
			try {
				wireParams = JSON.parse(JSON.stringify({ params })).params;
			} catch (cause) {
				return Promise.reject(new Error(`'${method}' params cannot be sent as JSON`, { cause }));
			}
			// Again: a `toJSON` may have sent a request of its own.
			const fullAfterCopy = overCapacity(sessionId);
			if (fullAfterCopy) return Promise.reject(fullAfterCopy);
		}
		const undeclared = undeclaredRequestShape(method, wireParams, clientCapabilities);
		if (undeclared) {
			const err: ServerRequestError = new Error(undeclared);
			err.code = -32602;
			return Promise.reject(err);
		}
	}
	ensureItcWired();
	// UUID, not a per-worker counter: in a multi-worker deployment two workers would
	// both start a counter at 1 and collide on `(sessionId, id)`, resolving the wrong
	// pending promise.
	const id = `${SERVER_REQUEST_ID_PREFIX}${randomUUID()}`;
	const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			pending.delete(key(sessionId, id));
			reject(new Error(`server request '${method}' timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		pending.set(key(sessionId, id), { resolve, reject, timer });
		try {
			deliver({ jsonrpc: '2.0', id, method, params: wireParams });
		} catch (err) {
			clearTimeout(timer);
			pending.delete(key(sessionId, id));
			reject(err as Error);
		}
	});
}

function overCapacity(sessionId: string): Error | undefined {
	if (pending.size >= MAX_PENDING) return new Error('too many in-flight server→client requests');
	if (countSessionPending(sessionId) >= MAX_PENDING_PER_SESSION) {
		return new Error('too many in-flight server→client requests for this session');
	}
	return undefined;
}

const FORM_ONLY: Readonly<Record<string, unknown>> = Object.freeze({ form: Object.freeze({}) });
const NONE: Readonly<Record<string, unknown>> = Object.freeze({});
const GATED_PARAM_FIELDS = ['mode', 'tools', 'toolChoice'];

/**
 * Whether JSON will send the fields the gate reads exactly as they read now, so the common object literal needs no
 * copy: a plain object with no `toJSON`, whose gated fields are absent or enumerable data properties.
 */
function gatedFieldsSentAsRead(params: unknown): boolean {
	if (params === undefined) return true;
	if (!params || typeof params !== 'object') return false;
	try {
		if ('toJSON' in params) return false;
		const proto = Object.getPrototypeOf(params);
		if (proto !== Object.prototype && proto !== null) return false;
		for (const field of GATED_PARAM_FIELDS) {
			const descriptor = Object.getOwnPropertyDescriptor(params, field);
			if (descriptor && (!descriptor.enumerable || !('value' in descriptor))) return false;
		}
		return true;
	} catch {
		return false; // a revoked Proxy, say: the copy rejects it
	}
}

/**
 * MCP 2025-11-25: a server MUST NOT send an elicitation in a mode the client did not declare (`elicitation: {}` is
 * form mode only, and a request without `mode` is form mode), nor a sampling request with `tools` to a client that
 * did not declare `sampling.tools`.
 */
function undeclaredRequestShape(
	method: string,
	params: unknown,
	clientCapabilities: Record<string, unknown> | undefined
): string | undefined {
	const fields = params && typeof params === 'object' ? (params as Record<string, unknown>) : NONE;
	const own = (name: string): unknown => (Object.hasOwn(fields, name) ? fields[name] : undefined);
	if (method === 'elicitation/create') {
		const declaredMode = own('mode');
		const mode = declaredMode === undefined ? 'form' : declaredMode;
		if (typeof mode !== 'string') return 'elicitation mode must be a string';
		const declared = subCapabilities(clientCapabilities, 'elicitation');
		const modes = Object.hasOwn(declared, 'form') || Object.hasOwn(declared, 'url') ? declared : FORM_ONLY;
		if (!Object.hasOwn(modes, mode)) return `client did not declare elicitation mode '${mode}'`;
	} else if (
		method === 'sampling/createMessage' &&
		(own('tools') !== undefined || own('toolChoice') !== undefined) &&
		!Object.hasOwn(subCapabilities(clientCapabilities, 'sampling'), 'tools')
	) {
		return "client did not declare the 'sampling.tools' capability";
	}
	return undefined;
}

function subCapabilities(
	clientCapabilities: Record<string, unknown> | undefined,
	name: string
): Record<string, unknown> {
	const declared = clientCapabilities?.[name];
	return declared && typeof declared === 'object' && !Array.isArray(declared)
		? (declared as Record<string, unknown>)
		: NONE;
}

/**
 * Route a client's JSON-RPC response (to a server→client request) to the worker
 * awaiting it: resolve locally if present, otherwise fan out over ITC.
 */
export function routeClientResponse(
	sessionId: string,
	message: { id: string | number; result?: unknown; error?: any }
): void {
	const payload = 'error' in message ? { error: message.error } : { result: message.result };
	if (resolveLocal(sessionId, message.id, payload)) return;
	// Only fan out ids shaped like one this cluster mints. A response whose id can't
	// match any pending server→client request (wrong shape, duplicate already-resolved
	// frame, or a client echoing an arbitrary id) would otherwise trigger one ITC
	// broadcast to every worker per frame — pure amplification with no possible match.
	if (typeof message.id !== 'string' || !message.id.startsWith(SERVER_REQUEST_ID_PREFIX)) {
		harperLogger.trace(`MCP: ignoring client response with non-server-request id ${String(message.id)}`);
		return;
	}
	try {
		itc().send({ type: ITC_EVENT_TYPES.MCP_CLIENT_RESPONSE, message: { sessionId, id: message.id, ...payload } });
	} catch (err) {
		harperLogger.trace(`MCP server-request response fan-out failed: ${(err as Error).message}`);
	}
}

/** Reject and clear every pending server→client request for a session (on teardown). */
export function dropSessionServerRequests(sessionId: string): void {
	const prefix = `${sessionId}\u0000`;
	for (const [k, entry] of pending) {
		if (k.startsWith(prefix)) {
			clearTimeout(entry.timer);
			pending.delete(k);
			entry.reject(new Error('session closed before the client responded'));
		}
	}
}

/** True if a JSON-RPC message is a response (id + result/error, no method). */
export function isClientResponse(
	message: unknown
): message is { id: string | number; result?: unknown; error?: unknown } {
	if (!message || typeof message !== 'object') return false;
	const m = message as Record<string, unknown>;
	return 'id' in m && !('method' in m) && ('result' in m || 'error' in m);
}

/** Test seam — count of pending server→client requests. */
export function _pendingServerRequestCount(): number {
	return pending.size;
}

/** Test seam — reject + clear all pending. */
export function _resetServerRequestsForTest(): void {
	for (const entry of pending.values()) {
		clearTimeout(entry.timer);
		entry.reject(new Error('reset'));
	}
	pending.clear();
}
