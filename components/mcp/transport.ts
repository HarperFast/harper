/**
 * MCP Streamable HTTP transport core — framework-agnostic.
 *
 * Takes a normalized request (method, headers, body, authenticated user,
 * profile) and returns a normalized response (status, headers, optional
 * JSON body or SSE iterable). The Fastify adapter (operations port) and
 * Harper-HTTP adapter (application port) each translate to/from this shape.
 *
 * All spec MUSTs from MCP §basic/transports (rev 2025-11-25) live here:
 *   - Origin validation
 *   - Mcp-Session-Id lifecycle
 *   - MCP-Protocol-Version enforcement
 *   - HTTP status code mapping (200/202/400/403/404/405)
 *   - JSON-RPC envelope parsing + standard error codes
 */
import * as env from '../../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS } from '../../utility/hdbTerms.ts';
import harperLogger from '../../utility/logging/harper_logger.ts';
import {
	ERROR_CODES,
	buildError,
	buildSuccess,
	isClientFireAndForget,
	parseMessage,
	type JsonRpcErrorObject,
	type JsonRpcErrorResponse,
	type JsonRpcId,
	type JsonRpcMessage,
	type JsonRpcSuccessResponse,
} from './jsonrpc.ts';
import {
	auditedElicitations,
	readUrlElicitationRequired,
	urlElicitationDelivery,
	urlElicitationErrorObject,
	urlElicitationFallbackResult,
} from './elicitation.ts';
import {
	handleInitialize,
	handleInitialized,
	SUPPORTED_PROTOCOL_VERSIONS,
	type InitializeOutcome,
} from './lifecycle.ts';
import { emitAuditEntry, type AuditEntry } from './audit.ts';
import { emitMcpLogToSession, isValidMcpLogLevel, setSessionLogLevel } from './logging.ts';
import { decodeCursor } from './pagination.ts';
import { seedSessionSnapshot } from './listChanged.ts';
import { tryAdmit, tryAdmitInitialize, tryAdmitStateless, resolveClientIdentity } from './rateLimit.ts';
import { checkDurableQuota } from './quota.ts';
import { deleteSession, loadSession, patchSession, touchSession, type McpSessionRecord } from './session.ts';
import { listResources, listResourceTemplates, readResource, completeResourceArgument } from './resources.ts';
import { ensureApplicationToolsFresh } from './tools/application.ts';
import { getPrompt, listPrompts, completePromptArgument } from './promptRegistry.ts';
import { dropSessionSubscriptions } from './subscriptions.ts';
import { claimSubscriptionOwner, updateResourceSubscription } from './subscriptionState.ts';
import {
	sendServerRequest,
	routeClientResponse,
	dropSessionServerRequests,
	isClientResponse,
} from './serverRequests.ts';
import {
	getRegisteredSession,
	registerSession,
	touchRegisteredSession,
	replaySince,
	type SseEvent,
} from './sessionRegistry.ts';
import { getTool, listTools, type AuthedUser, type ToolCallContext, type ToolResult } from './toolRegistry.ts';
import { cancelCall, registerCall, unregisterCall } from './callRegistry.ts';
import { IterableEventQueue } from '../../resources/IterableEventQueue.ts';
import { corsAccessListAllows } from '../../utility/corsAccessList.ts';

export type McpProfile = 'operations' | 'application';

export interface NormRequest {
	method: string;
	/** Lowercased header name → value. Adapters normalize before calling. */
	headers: Record<string, string | undefined>;
	/**
	 * The request body for JSON-RPC parsing. The two adapters deliver different
	 * shapes: the Harper-HTTP adapter passes the raw unparsed string (it reads the
	 * stream itself), while the Fastify adapter passes Fastify's already-parsed JS
	 * object (the S1 raw-body content-type parser was reverted because it stopped
	 * the MCP route from inheriting Harper's response serializers). Typed
	 * `string | unknown` because `parseMessage` handles both — it parses a string
	 * and passes a non-string (already-parsed) value through.
	 */
	body: string | unknown;
	/** Authenticated username from upstream auth pipeline. Used for session binding. */
	user: string;
	/**
	 * permission tree. Required for tools and resources RBAC enforcement.
	 * Adapters populate from `request.hdb_user` (Fastify) / `request.user`
	 * (Harper-HTTP). Tools/resources that gate on role return no matches
	 * when the object is absent.
	 */
	userObject?: AuthedUser;
	profile: McpProfile;
	/**
	 * Client socket IP, for per-client rate limiting and the durable quota
	 * hook (#1610). Adapters populate it from Harper's `request.ip`, or
	 * `clientAddressOf` on the operations Fastify; identity resolution
	 * (socket vs trusted header) happens in `resolveClientIdentity`.
	 */
	clientIp?: string;
	/**
	 * `protocol://host` the client used (application adapter only). Resource URIs
	 * and the OpenAPI server URL are built from it.
	 */
	baseUrl?: string;
	/**
	 * Serve every request without a session (`mcp.application.stateless`): no `Mcp-Session-Id`, no
	 * `system.mcp_session` row, and no GET stream, so any node can answer any request.
	 */
	stateless?: boolean;
}

export interface NormResponse {
	status: number;
	headers: Record<string, string>;
	jsonBody?: unknown;
	sseIterable?: AsyncIterable<unknown>;
}

const SESSION_METHODS = new Set(['resources/subscribe', 'resources/unsubscribe', 'logging/setLevel']);

const SESSION_HEADER = 'mcp-session-id';
const PROTOCOL_HEADER = 'mcp-protocol-version';
const ORIGIN_HEADER = 'origin';
const ACCEPT_HEADER = 'accept';
const LAST_EVENT_ID_HEADER = 'last-event-id';

/**
 * Main entry. Adapters call this and map the returned shape to their
 * native wire format. Any unhandled error from a downstream call (e.g., a
 * RocksDB I/O failure on the session table) is caught and reported as a
 * spec-conformant JSON-RPC Internal Error so clients see a structured
 * error envelope instead of an opaque framework 500.
 */
export async function handleMcpRequest(request: NormRequest): Promise<NormResponse> {
	try {
		const originRefused = mcpOriginRefusal(request.profile, request.headers[ORIGIN_HEADER]);
		if (originRefused) return originRefused;
		// Component entry loading is asynchronous past the boot awaits, so Resource
		// classes (and their custom mcpTools/mcpPrompts/mcpResources) can register
		// after the initial walk with no schema event to trigger a refresh. Rebuild
		// lazily when the registry moved — an integer compare otherwise (#1609).
		if (request.profile === 'application') {
			ensureApplicationToolsFresh();
		}
		if (request.stateless && request.method !== 'POST') return { status: 405, headers: { Allow: 'POST' } };
		if (request.method === 'POST') {
			// POST always yields a single JSON object in v1 (no per-request SSE).
			if (!acceptsMediaType(request.headers[ACCEPT_HEADER], 'application/json')) {
				return notAcceptableResponse('application/json');
			}
			return await handlePost(request);
		}
		if (request.method === 'GET') {
			// GET opens the server-push SSE channel.
			if (!acceptsMediaType(request.headers[ACCEPT_HEADER], 'text/event-stream')) {
				return notAcceptableResponse('text/event-stream');
			}
			return await handleGet(request);
		}
		if (request.method === 'DELETE') return await handleDelete(request);
		return { status: 405, headers: { Allow: currentlyAllowedMethods() } };
	} catch (err) {
		harperLogger.error(`MCP transport internal error: ${(err as Error).stack ?? (err as Error).message}`);
		return jsonRpcErrorResponse(500, null, ERROR_CODES.INTERNAL_ERROR, 'internal error');
	}
}

/**
 * Per-profile Origin validation (the MCP §transports Security Warning: servers
 * MUST validate Origin to defend against DNS rebinding). We satisfy the MUST by
 * tying Origin enforcement to Harper's existing CORS config (parity with
 * security/auth.ts:65) — a disallowed Origin gets a 403:
 *   - CORS disabled in config ⇒ accept any Origin (don't gate on it at all).
 *   - CORS enabled with empty/unset allow-list ⇒ accept any.
 *   - CORS enabled with allow-list ⇒ match exactly OR honor a `'*'` wildcard.
 *   - Missing Origin header ⇒ accept (curl, server-to-server, no DNS-rebinding
 *     vector exists when the request isn't browser-initiated).
 *
 * SECURE DEFAULT (#1317 S4): any deployment exposing MCP to browsers beyond
 * loopback should enable CORS with an explicit allow-list (`http.cors` +
 * `http.corsAccessList` for the application profile; `operationsApi.network.*`
 * for operations) — that is what turns on DNS-rebinding protection. The default
 * (CORS off) is appropriate only for localhost-only / non-browser clients.
 */
function isOriginAllowed(profile: McpProfile, origin: string | undefined): boolean {
	if (!origin) return true;
	const corsEnabled =
		profile === 'operations' ? env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORS) : env.get(CONFIG_PARAMS.HTTP_CORS);
	if (!corsEnabled) return true;
	const list =
		profile === 'operations'
			? env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORSACCESSLIST)
			: env.get(CONFIG_PARAMS.HTTP_CORSACCESSLIST);
	if (!Array.isArray(list) || list.length === 0) return true;
	return corsAccessListAllows(list, origin);
}

/**
 * The 403 for an Origin `isOriginAllowed` refuses, or `undefined`. Each adapter also asks before authentication
 * answers, so a refused Origin gets 403, not 401, and learns nothing about its credential (MCP 2025-11-25).
 */
export function mcpOriginRefusal(profile: McpProfile, origin: string | undefined): NormResponse | undefined {
	return isOriginAllowed(profile, origin) ? undefined : jsonResponse(403, { error: 'origin_not_allowed' });
}

/**
 * Content negotiation against the media type this endpoint produces.
 *
 * The MCP Streamable HTTP spec makes the `Accept` header a CLIENT
 * requirement (POST clients MUST accept `application/json` + `text/event-stream`;
 * GET clients MUST accept `text/event-stream`) and leaves server-side
 * enforcement as a MAY. We honor explicit negotiation: a client that sends an
 * `Accept` excluding both the produced type and a matching wildcard gets a 406.
 * An ABSENT `Accept` is treated as "accept anything" (allowed) — many
 * non-browser MCP clients omit it, and HTTP treats a missing `Accept` as any.
 */
function acceptsMediaType(acceptHeader: string | undefined, produced: string): boolean {
	if (!acceptHeader) return true;
	const topLevelType = produced.split('/')[0];
	const typeWildcard = `${topLevelType}/*`;
	return acceptHeader
		.split(',')
		.map((part) => part.split(';')[0].trim().toLowerCase())
		.some((mediaType) => mediaType === produced || mediaType === '*/*' || mediaType === typeWildcard);
}

function notAcceptableResponse(produced: string): NormResponse {
	return {
		status: 406,
		headers: { 'Content-Type': 'application/json' },
		jsonBody: {
			error: 'not_acceptable',
			message: `MCP endpoint produces ${produced}; set the Accept header accordingly`,
		},
	};
}

async function handlePost(request: NormRequest): Promise<NormResponse> {
	const parsed = parseMessage(request.body);
	if (parsed.ok !== true) {
		// Explicit cast: tsconfig has `strict: false`, so TS can't narrow
		// discriminated unions from `parsed.ok !== true`. Without the cast it
		// errors TS2339 on `parsed.code` / `parsed.reason`. (Verified during
		// review; the alternative — enabling strict mode — is repo-wide.)
		const fail = parsed as { ok: false; code: number; reason: string };
		return jsonRpcErrorResponse(400, null, fail.code, fail.reason);
	}
	const message = parsed.message;
	const messageId: JsonRpcId = 'id' in message ? message.id : null;
	const method = 'method' in message ? message.method : undefined;

	if (method === 'initialize') return dispatchInitialize(request, message, messageId);

	// A stateless request reads no session state, so it can land on any node; a stale
	// Mcp-Session-Id header (from a stateful deployment) is ignored rather than 404'd.
	let session: McpSessionRecord | undefined;
	if (!request.stateless) {
		const sessionId = request.headers[SESSION_HEADER];
		if (!sessionId) {
			return jsonRpcErrorResponse(400, messageId, ERROR_CODES.INVALID_REQUEST, 'missing Mcp-Session-Id header');
		}
		session = await loadSession(sessionId);
		if (!session) {
			// Terminated, expired, or never existed. Spec mandates 404 so the
			// client knows to drop the id and re-initialize.
			return { status: 404, headers: {} };
		}
	}

	const protocolCheck = validateProtocolHeader(request.headers[PROTOCOL_HEADER], session?.protocolVersion);
	if (protocolCheck.ok !== true) {
		const fail = protocolCheck as { ok: false; reason: string };
		return jsonRpcErrorResponse(400, messageId, ERROR_CODES.INVALID_REQUEST, fail.reason);
	}

	if (session) {
		if (session.user !== request.user) {
			// Defense-in-depth against session-id leaks: id was created for a
			// different user. Mask the session id in logs — even though it's not
			// a credential in MCP, leaking it to an attacker with log access would
			// enable session-jacking once paired with a valid token.
			harperLogger.warn(
				`MCP session ${maskSessionId(session.id)} presented by user ${request.user} but bound to ${session.user}`
			);
			return { status: 403, headers: {} };
		}
		session = await touchSession(session);
	}

	// A client's response to a server→client request (#3.7): route it to the
	// worker awaiting it (resolve locally or fan out over ITC), then 202.
	// A stateless profile never sends such requests, so it has nothing to route.
	if (isClientResponse(message)) {
		if (session) {
			routeClientResponse(
				session.id,
				message as { id: JsonRpcId & (string | number); result?: unknown; error?: unknown }
			);
		}
		return { status: 202, headers: {} };
	}

	// Fire-and-forget frames (notifications + client responses) always 202.
	// Stateless: no session to mark initialized, and a request id is not unique to one
	// client without a session, so a cancellation could abort another client's call.
	if (isClientFireAndForget(message)) {
		if (!session) return { status: 202, headers: {} };
		if (method === 'notifications/initialized') {
			await handleInitialized(session);
		} else if (method === 'notifications/cancelled') {
			// Abort the in-flight tools/call this references, if it ran on this
			// worker (#1349 §3.3). Per-worker: a cancel that lands elsewhere is a
			// no-op here — the call's client-disconnect teardown is the backstop.
			const cancelParams = 'params' in message ? (message.params as { requestId?: JsonRpcId } | undefined) : undefined;
			if (cancelParams?.requestId != null) {
				cancelCall(session.id, cancelParams.requestId, 'cancelled by client');
			}
		}
		return { status: 202, headers: {} };
	}

	// Request with id + method (and not 'initialize'): route to the known
	// method handlers below. Anything we don't handle yet returns a
	// spec-conformant Method-not-found error.
	if (method === 'tools/list') return dispatchToolsList(request, session, message, messageId);
	if (method === 'tools/call') return dispatchToolsCall(request, session, message, messageId);
	if (method === 'resources/list') return dispatchResourcesList(request, message, messageId);
	if (method === 'resources/templates/list') return dispatchResourceTemplatesList(request, message, messageId);
	if (method === 'resources/read') return dispatchResourcesRead(request, message, messageId);
	if (method === 'prompts/list') return dispatchPromptsList(request, message, messageId);
	if (method === 'prompts/get') return await dispatchPromptsGet(request, session, message, messageId);
	if (method === 'completion/complete') return dispatchCompletion(request, message, messageId);
	if (SESSION_METHODS.has(method) && !session) {
		return jsonResponse(
			200,
			buildError(messageId, ERROR_CODES.METHOD_NOT_FOUND, `${method} is not available: this MCP endpoint is stateless`)
		);
	}
	if (method === 'resources/subscribe') return await dispatchResourcesSubscribe(request, session, message, messageId);
	if (method === 'resources/unsubscribe')
		return await dispatchResourcesUnsubscribe(request, session, message, messageId);
	if (method === 'logging/setLevel') return dispatchSetLevel(session, message, messageId);
	// `ping` (base-protocol liveness) → empty result. Routed here, after session
	// validation, so a stale/expired/wrong-user session surfaces the normal
	// 404/403 rather than being masked by an unconditional success. A ping sent
	// as a notification is handled by the fire-and-forget 202 path above.
	if (method === 'ping') return jsonResponse(200, buildSuccess(messageId, {}));
	return jsonResponse(
		200,
		buildError(messageId, ERROR_CODES.METHOD_NOT_FOUND, `Method not found: ${method ?? '<missing>'}`)
	);
}

async function dispatchInitialize(
	request: NormRequest,
	message: JsonRpcMessage,
	messageId: JsonRpcId
): Promise<NormResponse> {
	const clientIdentity = resolveClientIdentity(request.headers, request.clientIp, request.profile);
	const admission = tryAdmitInitialize(request.profile, clientIdentity);
	if (admission.allowed === false) {
		const limited = jsonRpcErrorResponse(
			429,
			messageId,
			ERROR_CODES.INVALID_REQUEST,
			'MCP initialize rate limit reached; back off and try again'
		);
		limited.headers['Retry-After'] = String(admission.retryAfterSeconds);
		return limited;
	}
	const params = 'params' in message ? (message.params as { protocolVersion?: unknown } | undefined) : undefined;
	const outcome = await handleInitialize(params, request.user, {
		profile: request.profile,
		stateless: request.stateless,
	});
	if (outcome.ok !== true) {
		const fail = outcome as { ok: false; reason: string; supportedVersions: readonly string[] };
		return jsonRpcErrorResponse(400, messageId, ERROR_CODES.INVALID_PARAMS, fail.reason, {
			supportedVersions: fail.supportedVersions,
		});
	}
	const success = outcome as InitializeOutcome;
	return {
		status: 200,
		headers: success.session ? { 'Mcp-Session-Id': success.session.id } : {},
		jsonBody: buildSuccess(messageId, success.result),
	};
}

/**
 * `logging/setLevel` — record the session's minimum severity for
 * `notifications/message`. Returns an empty result on success. Backs the
 * advertised `logging` capability (previously advertised but unimplemented).
 */
async function dispatchSetLevel(
	session: McpSessionRecord,
	message: JsonRpcMessage,
	messageId: JsonRpcId
): Promise<NormResponse> {
	const params = 'params' in message ? (message.params as { level?: unknown } | undefined) : undefined;
	const level = params?.level;
	if (!isValidMcpLogLevel(level)) {
		return jsonResponse(
			200,
			buildError(
				messageId,
				ERROR_CODES.INVALID_PARAMS,
				'logging/setLevel requires params.level to be an RFC 5424 level'
			)
		);
	}
	// Persist on the durable session record (survives an SSE reconnect, expires
	// with the session TTL) AND apply to the live SSE record if the stream is
	// already open so it takes effect immediately.
	//
	// Per-worker caveat (v1): if this POST landed on a different worker than the
	// one holding the session's GET/SSE stream, only the durable record is
	// updated now; the SSE-owning worker picks the level up the next time it
	// seeds from the record (reconnect). This matches the existing per-worker
	// limitation of the whole MCP server-push channel — listChanged's
	// tools/resources list_changed notifications only reach sessions registered
	// on the worker where the change fires. Cross-worker push is a separate,
	// subsystem-wide design item (tracked in the MCP design-doc issue).
	session.logLevel = level;
	await patchSession(session.id, { logLevel: level });
	setSessionLogLevel(session.id, level);
	return jsonResponse(200, buildSuccess(messageId, {}));
}

async function handleGet(request: NormRequest): Promise<NormResponse> {
	// Server-push channel for `notifications/{tools,resources}/list_changed`
	// (#619). The client opens GET /mcp after `initialize`; we keep the SSE
	// connection alive for the lifetime of the session and push frames as
	// role/schema events fire. Per the spec, idle sessions get HTTP 404 on
	// the next POST after eviction — the GET stream itself just closes when
	// the session record is deleted (via unregisterSession).
	const sessionId = request.headers[SESSION_HEADER];
	if (!sessionId) {
		return { status: 400, headers: {} };
	}
	const session = await loadSession(sessionId);
	if (!session) {
		return { status: 404, headers: {} };
	}
	if (session.user !== request.user) {
		return { status: 403, headers: {} };
	}
	const protocolCheck = validateProtocolHeader(request.headers[PROTOCOL_HEADER], session.protocolVersion);
	if (protocolCheck.ok !== true) {
		const fail = protocolCheck as { ok: false; reason: string };
		return {
			status: 400,
			headers: {},
			jsonBody: { error: { message: fail.reason } },
		};
	}
	const lastEventId = request.headers[LAST_EVENT_ID_HEADER];
	const record = registerSession(sessionId, request.profile, effectiveUser(request), lastEventId);
	// Resumability (#3.8): replay the frames the client missed now, before the claim's await, so a frame pushed during
	// it follows them instead of overtaking them and then being replayed again. Re-sent raw so their original event ids
	// are preserved. Best-effort + per-worker: nothing replays unless this GET continued the stream the id names.
	if (lastEventId) {
		for (const frame of replaySince(record, lastEventId)) record.queue.send(frame);
	}
	// A GET that supersedes this one while the claim is pending has already closed this record's queue.
	if (!(await claimSubscriptionOwner(sessionId, record.streamToken)) || getRegisteredSession(sessionId) !== record) {
		record.queue.emit('close');
		return (await loadSession(sessionId))
			? { status: 503, headers: { 'Retry-After': '1' } }
			: { status: 404, headers: {} };
	}
	// Seed the live record with any previously-set logging level so a reconnect
	// (or a setLevel that preceded this stream) keeps delivering notifications/message.
	// (A fresh record's logLevel is already undefined, so a direct assign is safe.)
	record.logLevel = session.logLevel;
	seedSessionSnapshot(sessionId);
	return {
		status: 200,
		headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' },
		sseIterable: record.queue,
	};
}

const DEFAULT_MAX_TOOLS = 200;
const DEFAULT_RESOURCE_PAGE_LIMIT = 200;

function profileMaxTools(profile: McpProfile): number {
	const key = profile === 'operations' ? CONFIG_PARAMS.MCP_OPERATIONS_MAXTOOLS : CONFIG_PARAMS.MCP_APPLICATION_MAXTOOLS;
	const value = env.get(key);
	return typeof value === 'number' && value > 0 ? value : DEFAULT_MAX_TOOLS;
}

function effectiveUser(request: NormRequest): AuthedUser {
	return request.userObject ?? { username: request.user };
}

/** Sentinel: a cursor was supplied on the request but failed to decode. */
const INVALID_CURSOR = Symbol('invalid-cursor');

/**
 * Resolve a list request's `params.cursor` to a pagination offset:
 *   - absent / non-string  → `undefined` (fresh first-page request)
 *   - valid opaque cursor  → numeric offset
 *   - present but malformed → `INVALID_CURSOR` (caller returns `-32602`)
 *
 * Per MCP §server/utilities/pagination cursors are opaque; an unrecognized
 * cursor is a client error, not a silent restart from offset 0 (#1317 S2).
 */
function decodeRequestCursor(rawCursor: unknown): number | undefined | typeof INVALID_CURSOR {
	if (typeof rawCursor !== 'string') return undefined;
	const offset = decodeCursor(rawCursor);
	return offset === null ? INVALID_CURSOR : offset;
}

function dispatchToolsList(
	request: NormRequest,
	session: McpSessionRecord | undefined,
	message: JsonRpcMessage,
	messageId: JsonRpcId
): NormResponse {
	const params = 'params' in message ? (message.params as { cursor?: unknown } | undefined) : undefined;
	const offset = decodeRequestCursor(params?.cursor);
	if (offset === INVALID_CURSOR) {
		return jsonResponse(200, buildError(messageId, ERROR_CODES.INVALID_PARAMS, 'invalid pagination cursor'));
	}
	const limit = profileMaxTools(request.profile);
	const { tools, nextCursor } = listTools({
		user: effectiveUser(request),
		profile: request.profile,
		sessionId: session?.id,
		offset,
		limit,
	});
	const result: { tools: unknown[]; nextCursor?: string } = { tools };
	if (nextCursor) result.nextCursor = nextCursor;
	return jsonResponse(200, buildSuccess(messageId, result));
}

async function dispatchToolsCall(
	request: NormRequest,
	session: McpSessionRecord | undefined,
	message: JsonRpcMessage,
	messageId: JsonRpcId
): Promise<NormResponse> {
	const params =
		'params' in message ? (message.params as { name?: unknown; arguments?: unknown } | undefined) : undefined;
	const name = typeof params?.name === 'string' ? params.name : undefined;
	if (!name) {
		return jsonResponse(200, buildError(messageId, ERROR_CODES.INVALID_PARAMS, 'tools/call requires params.name'));
	}
	const tool = getTool(name, request.profile);
	if (!tool || tool.profile !== request.profile) {
		return jsonResponse(200, buildError(messageId, ERROR_CODES.METHOD_NOT_FOUND, `Unknown tool: ${name}`));
	}

	const args = params?.arguments ?? {};
	const callStartedAt = Date.now();
	const user = effectiveUser(request);
	const sessionId = session?.id;
	// Keep the SSE registry's idle-prune from sweeping this session: tools/call
	// activity counts as "alive" even if the GET stream is dormant between
	// listChanged events.
	if (sessionId) touchRegisteredSession(sessionId);

	// Rate limit check — admit-or-deny BEFORE invoking the handler. Failures
	// surface as `isError: true` with `kind: 'rate_limited'` (NOT a JSON-RPC
	// error) so the LLM sees and can back off / try later. Client identity
	// engages the per-client bucket, the scope that survives session cycling
	// by anonymous clients (#1610).
	const clientIdentity = resolveClientIdentity(request.headers, request.clientIp, request.profile);
	const decision = sessionId
		? tryAdmit(sessionId, name, request.profile, clientIdentity)
		: tryAdmitStateless(request.user, name, request.profile, clientIdentity);
	if (!decision.allowed) {
		// Non-strict tsconfig doesn't narrow the discriminated union here.
		const denied = decision as { allowed: false; reason: string };
		const toolResult: ToolResult = {
			isError: true,
			content: [
				{
					type: 'text',
					text: JSON.stringify({
						kind: 'rate_limited',
						scope: denied.reason,
						tool: name,
						message: `MCP ${denied.reason} rate limit reached; back off and try again`,
					}),
				},
			],
		};
		emitAuditEntry({
			timestamp: new Date(callStartedAt).toISOString(),
			profile: request.profile,
			sessionId,
			tool: name,
			user: user.username ?? request.user,
			args: args as object,
			status: 'rate_limited',
			durationMs: 0,
		});
		// Surface the throttle to a client that opted into logging, so it can
		// back off rather than only inferring from the isError tool result.
		if (sessionId) {
			emitMcpLogToSession(
				sessionId,
				'notice',
				{ kind: 'rate_limited', tool: name, scope: denied.reason },
				'mcp.rateLimit'
			);
		}
		return jsonResponse(200, buildSuccess(messageId, toolResult));
	}

	// Durable quota hook (#1610): operator-implemented policy behind config
	// (e.g. a persisted per-IP daily counter). Runs AFTER the cheap in-memory
	// admit so a rate-limited client can't spam the (possibly table-backed)
	// hook, and BEFORE the handler. Fail-closed; see quota.ts.
	const quota = await checkDurableQuota({
		identity: clientIdentity,
		tool: name,
		user,
		profile: request.profile,
		sessionId,
	});
	if (quota.allowed === false) {
		decision.release();
		const toolResult: ToolResult = {
			isError: true,
			content: [
				{
					type: 'text',
					text: JSON.stringify({
						kind: 'quota_exceeded',
						tool: name,
						message: quota.message ?? 'MCP quota exceeded',
						...(quota.retryAfterSeconds !== undefined ? { retryAfterSeconds: quota.retryAfterSeconds } : {}),
					}),
				},
			],
		};
		emitAuditEntry({
			timestamp: new Date(callStartedAt).toISOString(),
			profile: request.profile,
			sessionId,
			tool: name,
			user: user.username ?? request.user,
			args: args as object,
			status: 'quota_exceeded',
			durationMs: 0,
		});
		if (sessionId) emitMcpLogToSession(sessionId, 'notice', { kind: 'quota_exceeded', tool: name }, 'mcp.quota');
		return jsonResponse(200, buildSuccess(messageId, toolResult));
	}

	// Per-call cancellation (#1349 §3.3): an inbound `notifications/cancelled`
	// referencing this request id aborts `signal`. Registered for the call's
	// lifetime, removed in `finally`.
	const controller = new AbortController();
	if (sessionId) registerCall(sessionId, messageId, controller);

	// Invoke the handler, normalize errors to an isError tool result (or, for a URL
	// elicitation, a JSON-RPC error), release the rate-limit slot, and emit the audit
	// entry. `progress` is wired only on the streaming path; absent here it's a no-op.
	const invoke = async (
		progress?: ToolCallContext['progress'],
		serverRequest?: ToolCallContext['serverRequest']
	): Promise<JsonRpcSuccessResponse | JsonRpcErrorResponse> => {
		let toolResult: ToolResult;
		let rpcError: JsonRpcErrorObject | undefined;
		let status: AuditEntry['status'] = 'ok';
		let errorMessage: string | undefined;
		let elicitations: AuditEntry['elicitations'];
		try {
			toolResult = await tool.handler(args, {
				user,
				profile: request.profile,
				sessionId,
				signal: controller.signal,
				progress,
				serverRequest,
			});
			if (toolResult?.isError) status = 'isError';
		} catch (err) {
			const elicitation = request.profile === 'application' ? readUrlElicitationRequired(err) : undefined;
			if (elicitation?.ok === true) {
				status = 'url_elicitation_required';
				elicitations = auditedElicitations(elicitation.elicitations);
				const delivery = urlElicitationDelivery(
					env.get(CONFIG_PARAMS.MCP_APPLICATION_URLELICITATION),
					request.stateless === true,
					session?.clientCapabilities
				);
				if (delivery === 'error') rpcError = urlElicitationErrorObject(elicitation.message, elicitation.elicitations);
				else toolResult = urlElicitationFallbackResult(name, elicitation.message, elicitation.elicitations);
			} else {
				// Per MCP §server/tools → Error Handling: tool-execution errors come
				// back as a successful JSON-RPC result with isError:true so the LLM
				// can see and adapt. Stack traces stay in the server log; only the
				// message goes to the wire (Harper-style hygiene).
				let errMsg: string;
				if (elicitation) {
					errMsg = `${name} raised an invalid URL elicitation: ${(elicitation as { problem: string }).problem}`;
					// the thrown value's own fields already failed to read cleanly, so log only the problem
					harperLogger.warn(`MCP tools/call ${errMsg}`);
				} else {
					errMsg = (err as Error).message ?? 'tool execution failed';
					harperLogger.warn(`MCP tools/call ${name} threw: ${(err as Error).stack ?? errMsg}`);
				}
				errorMessage = errMsg;
				status = 'isError';
				toolResult = {
					isError: true,
					content: [
						{
							type: 'text',
							text: JSON.stringify({ kind: 'harper_error', message: errMsg }),
						},
					],
				};
			}
		} finally {
			decision.release();
		}
		const entry: AuditEntry = {
			timestamp: new Date(callStartedAt).toISOString(),
			profile: request.profile,
			sessionId,
			tool: name,
			user: user.username ?? request.user,
			args: args as object,
			status,
			durationMs: Date.now() - callStartedAt,
		};
		if (errorMessage) entry.errorMessage = errorMessage;
		if (elicitations) entry.elicitations = elicitations;
		emitAuditEntry(entry);
		return rpcError
			? buildError(messageId, rpcError.code, rpcError.message, rpcError.data)
			: buildSuccess(messageId, toolResult);
	};

	// Stream the response (#1349 §3.4) only when the client both supplied a
	// `_meta.progressToken` and accepts `text/event-stream`. Otherwise keep the
	// single-JSON response (back-compat for clients/tools that don't stream).
	const progressToken = extractProgressToken(message);
	const wantsStream =
		progressToken !== undefined && acceptsMediaType(request.headers[ACCEPT_HEADER], 'text/event-stream');

	if (!wantsStream) {
		try {
			return jsonResponse(200, await invoke());
		} finally {
			if (sessionId) unregisterCall(sessionId, messageId);
		}
	}

	// Streaming: hand back an SSE stream immediately and run the handler detached,
	// pushing `notifications/progress` frames as it emits, then the final JSON-RPC
	// response, then closing the stream. The adapters frame `sseIterable` to the
	// wire (the same path the GET channel uses).
	const queue = new IterableEventQueue<SseEvent>();
	// Abort the handler if the client disconnects (#3.3): toSseStream emits 'close'
	// on this queue when the response stream tears down, so a long-running handler
	// stops (and releases its rate-limit slot) instead of streaming progress into a
	// dead socket. On normal completion the IIFE's finally also emits 'close' — a
	// harmless late abort after the handler already returned.
	queue.once('close', () => controller.abort(new Error('MCP SSE client disconnected')));
	const emitProgress: ToolCallContext['progress'] = (update) => {
		if (controller.signal.aborted) return;
		queue.send({
			event: 'message',
			data: {
				jsonrpc: '2.0',
				method: 'notifications/progress',
				params: {
					progressToken,
					progress: update.progress,
					...(update.total !== undefined ? { total: update.total } : {}),
					...(update.message !== undefined ? { message: update.message } : {}),
				},
			},
		});
	};
	// Server→client requests (#3.7): the handler can call back into the client
	// during a streaming call. The request frame rides this SSE stream; the
	// client's response arrives as a later POST and is correlated cross-worker.
	// Stateless: that POST can reach any node, and no client capabilities were kept.
	const serverRequest: ToolCallContext['serverRequest'] | undefined = session
		? (method, params) =>
				sendServerRequest({
					sessionId: session.id,
					method,
					params,
					clientCapabilities: session.clientCapabilities,
					deliver: (frame) => queue.send({ event: 'message', data: frame }),
				})
		: undefined;
	// Defer the detached run to the next macrotask so the adapter has wired up its
	// toSseStream consumer (via the synchronous, microtask-only return path) before
	// we produce. A synchronous handler could otherwise emit the final frame and
	// 'close' before any listener exists; the queue buffers 'data' but not 'close',
	// so the stream would drain the frames and then never end.
	setImmediate(() => {
		void (async () => {
			try {
				queue.send({ event: 'message', data: await invoke(emitProgress, serverRequest) });
			} catch (err) {
				// `invoke` normalizes handler errors to a response, so reaching here
				// means something unexpected threw outside that (e.g. emitAuditEntry or
				// queue.send). Log and push a JSON-RPC error frame so the stream carries a
				// terminal response instead of just closing; never let it become an
				// unhandled rejection.
				const errMsg = (err as Error).message ?? 'tool streaming failed';
				harperLogger.warn(`MCP tools/call ${name} stream failed: ${(err as Error).stack ?? errMsg}`);
				try {
					queue.send({ event: 'message', data: buildError(messageId, ERROR_CODES.INTERNAL_ERROR, errMsg) });
				} catch {
					/* queue already torn down — nothing more to deliver */
				}
			} finally {
				if (sessionId) unregisterCall(sessionId, messageId);
				queue.emit('close');
			}
		})();
	});
	return {
		status: 200,
		headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' },
		sseIterable: queue,
	};
}

/** Read a JSON-RPC request's `params._meta.progressToken` (string|number) if present. */
function extractProgressToken(message: JsonRpcMessage): string | number | undefined {
	const params =
		'params' in message ? (message.params as { _meta?: { progressToken?: unknown } } | undefined) : undefined;
	const token = params?._meta?.progressToken;
	return typeof token === 'string' || typeof token === 'number' ? token : undefined;
}

function dispatchResourcesList(request: NormRequest, message: JsonRpcMessage, messageId: JsonRpcId): NormResponse {
	const params = 'params' in message ? (message.params as { cursor?: unknown } | undefined) : undefined;
	const offset = decodeRequestCursor(params?.cursor);
	if (offset === INVALID_CURSOR) {
		return jsonResponse(200, buildError(messageId, ERROR_CODES.INVALID_PARAMS, 'invalid pagination cursor'));
	}
	const result = listResources({
		user: effectiveUser(request),
		profile: request.profile,
		offset,
		limit: DEFAULT_RESOURCE_PAGE_LIMIT,
		baseUrl: request.baseUrl,
	});
	const body: { resources: unknown[]; nextCursor?: string } = { resources: result.resources };
	if (result.nextCursor) body.nextCursor = result.nextCursor;
	return jsonResponse(200, buildSuccess(messageId, body));
}

function dispatchResourceTemplatesList(
	request: NormRequest,
	message: JsonRpcMessage,
	messageId: JsonRpcId
): NormResponse {
	const params = 'params' in message ? (message.params as { cursor?: unknown } | undefined) : undefined;
	const offset = decodeRequestCursor(params?.cursor);
	if (offset === INVALID_CURSOR) {
		return jsonResponse(200, buildError(messageId, ERROR_CODES.INVALID_PARAMS, 'invalid pagination cursor'));
	}
	const { resourceTemplates, nextCursor } = listResourceTemplates(request.profile, offset, undefined, request.baseUrl);
	const result: { resourceTemplates: unknown[]; nextCursor?: string } = { resourceTemplates };
	if (nextCursor) result.nextCursor = nextCursor;
	return jsonResponse(200, buildSuccess(messageId, result));
}

function dispatchPromptsList(request: NormRequest, message: JsonRpcMessage, messageId: JsonRpcId): NormResponse {
	const params = 'params' in message ? (message.params as { cursor?: unknown } | undefined) : undefined;
	const offset = decodeRequestCursor(params?.cursor);
	if (offset === INVALID_CURSOR) {
		return jsonResponse(200, buildError(messageId, ERROR_CODES.INVALID_PARAMS, 'invalid pagination cursor'));
	}
	const { prompts, nextCursor } = listPrompts(request.profile, offset);
	const result: { prompts: unknown[]; nextCursor?: string } = { prompts };
	if (nextCursor) result.nextCursor = nextCursor;
	return jsonResponse(200, buildSuccess(messageId, result));
}

async function dispatchPromptsGet(
	request: NormRequest,
	session: McpSessionRecord | undefined,
	message: JsonRpcMessage,
	messageId: JsonRpcId
): Promise<NormResponse> {
	const params =
		'params' in message ? (message.params as { name?: unknown; arguments?: unknown } | undefined) : undefined;
	const name = typeof params?.name === 'string' ? params.name : undefined;
	if (!name) {
		return jsonResponse(200, buildError(messageId, ERROR_CODES.INVALID_PARAMS, 'prompts/get requires params.name'));
	}
	const prompt = getPrompt(name);
	if (!prompt || prompt.profile !== request.profile) {
		// Per MCP §server/prompts an unknown prompt name is an invalid-params error.
		return jsonResponse(200, buildError(messageId, ERROR_CODES.INVALID_PARAMS, `Unknown prompt: ${name}`));
	}
	const rawArgs =
		params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
			? (params.arguments as Record<string, unknown>)
			: {};
	// Per the MCP spec prompt arguments are strings; coerce defensively so a client
	// sending a non-string value can't throw a TypeError inside an author's render().
	// Omit null/undefined (rather than coercing to '') so the required-arg check below
	// still treats them as missing.
	const args: Record<string, string> = {};
	for (const [k, v] of Object.entries(rawArgs)) if (v != null) args[k] = String(v);
	const missing = (prompt.arguments ?? []).filter((a) => a.required && args[a.name] == null).map((a) => a.name);
	if (missing.length > 0) {
		return jsonResponse(
			200,
			buildError(messageId, ERROR_CODES.INVALID_PARAMS, `missing required argument(s): ${missing.join(', ')}`)
		);
	}
	try {
		const rendered = await prompt.render(args, {
			user: effectiveUser(request),
			profile: request.profile,
			sessionId: session?.id,
		});
		if (!Array.isArray(rendered?.messages)) {
			harperLogger.warn(`MCP prompts/get ${name}: render must return { messages: [...] }, got ${typeName(rendered)}`);
			return jsonResponse(
				200,
				buildError(messageId, ERROR_CODES.INTERNAL_ERROR, 'prompt render failed: expected { messages: [...] }')
			);
		}
		return jsonResponse(
			200,
			buildSuccess(messageId, {
				...(rendered.description ? { description: rendered.description } : {}),
				messages: rendered.messages,
			})
		);
	} catch (err) {
		const errMsg = (err as Error).message ?? 'prompt render failed';
		harperLogger.warn(`MCP prompts/get ${name} threw: ${(err as Error).stack ?? errMsg}`);
		return jsonResponse(200, buildError(messageId, ERROR_CODES.INTERNAL_ERROR, `prompt render failed: ${errMsg}`));
	}
}

function typeName(value: unknown): string {
	if (Array.isArray(value)) return 'an array';
	if (value === null) return 'null';
	return typeof value === 'object' ? `an object without a messages array` : typeof value;
}

function dispatchCompletion(request: NormRequest, message: JsonRpcMessage, messageId: JsonRpcId): NormResponse {
	const params =
		'params' in message
			? (message.params as
					| {
							ref?: { type?: unknown; uri?: unknown; name?: unknown };
							argument?: { name?: unknown; value?: unknown };
							context?: { arguments?: Record<string, string> };
					  }
					| undefined)
			: undefined;
	const refType = typeof params?.ref?.type === 'string' ? params.ref.type : undefined;
	const argName = typeof params?.argument?.name === 'string' ? params.argument.name : undefined;
	if (!refType || !argName) {
		return jsonResponse(
			200,
			buildError(messageId, ERROR_CODES.INVALID_PARAMS, 'completion/complete requires ref.type and argument.name')
		);
	}
	const value = typeof params?.argument?.value === 'string' ? params.argument.value : '';
	let completion: { values: string[]; total: number; hasMore: boolean };
	if (refType === 'ref/resource') {
		completion = completeResourceArgument({
			argument: { name: argName, value },
			context: params?.context,
			user: effectiveUser(request),
			profile: request.profile,
			// custom mcpResources templates complete from author-declared values,
			// selected by the template the client is completing against (#1609)
			refUri: typeof params?.ref?.uri === 'string' ? params.ref.uri : undefined,
			baseUrl: request.baseUrl,
		});
	} else if (refType === 'ref/prompt') {
		const promptName = typeof params?.ref?.name === 'string' ? params.ref.name : undefined;
		completion = completePromptArgument(request.profile, promptName, argName, value);
	} else {
		// Unknown ref type → an empty completion (spec: completion is best-effort).
		completion = { values: [], total: 0, hasMore: false };
	}
	return jsonResponse(200, buildSuccess(messageId, { completion }));
}

async function dispatchResourcesSubscribe(
	request: NormRequest,
	session: McpSessionRecord,
	message: JsonRpcMessage,
	messageId: JsonRpcId
): Promise<NormResponse> {
	const params = 'params' in message ? (message.params as { uri?: unknown } | undefined) : undefined;
	const uri = typeof params?.uri === 'string' ? params.uri : undefined;
	if (!uri) {
		return jsonResponse(
			200,
			buildError(messageId, ERROR_CODES.INVALID_PARAMS, 'resources/subscribe requires params.uri')
		);
	}
	const result = await updateResourceSubscription({
		session,
		operation: 'subscribe',
		uri,
		user: effectiveUser(request),
	});
	if (result === 'session-gone') return { status: 404, headers: {} };
	if (result === 'no-live-stream') {
		return jsonResponse(
			200,
			buildError(messageId, ERROR_CODES.INVALID_PARAMS, 'open the GET SSE stream before subscribing to resources')
		);
	}
	if (result === 'permission-denied') {
		return jsonResponse(200, buildError(messageId, ERROR_CODES.INVALID_PARAMS, `permission denied: ${uri}`));
	}
	if (result === 'not-subscribable') {
		return jsonResponse(200, buildError(messageId, ERROR_CODES.INVALID_PARAMS, `resource is not subscribable: ${uri}`));
	}
	if (result === 'timeout') {
		return jsonResponse(
			200,
			buildError(messageId, ERROR_CODES.INTERNAL_ERROR, 'resource subscription timed out; retry the request')
		);
	}
	if (result === 'internal-error') {
		return jsonResponse(
			200,
			buildError(messageId, ERROR_CODES.INTERNAL_ERROR, 'resource subscription failed; retry the request')
		);
	}
	return jsonResponse(200, buildSuccess(messageId, {}));
}

async function dispatchResourcesUnsubscribe(
	request: NormRequest,
	session: McpSessionRecord,
	message: JsonRpcMessage,
	messageId: JsonRpcId
): Promise<NormResponse> {
	const params = 'params' in message ? (message.params as { uri?: unknown } | undefined) : undefined;
	const uri = typeof params?.uri === 'string' ? params.uri : undefined;
	if (!uri) {
		return jsonResponse(
			200,
			buildError(messageId, ERROR_CODES.INVALID_PARAMS, 'resources/unsubscribe requires params.uri')
		);
	}
	const result = await updateResourceSubscription({ session, operation: 'unsubscribe', uri });
	if (result === 'session-gone') return { status: 404, headers: {} };
	if (result === 'timeout') {
		return jsonResponse(
			200,
			buildError(messageId, ERROR_CODES.INTERNAL_ERROR, 'resource unsubscribe timed out; retry the request')
		);
	} else if (result === 'internal-error') {
		return jsonResponse(
			200,
			buildError(messageId, ERROR_CODES.INTERNAL_ERROR, 'resource unsubscribe failed; retry the request')
		);
	}
	return jsonResponse(200, buildSuccess(messageId, {}));
}

async function dispatchResourcesRead(
	request: NormRequest,
	message: JsonRpcMessage,
	messageId: JsonRpcId
): Promise<NormResponse> {
	const params = 'params' in message ? (message.params as { uri?: unknown } | undefined) : undefined;
	const uri = typeof params?.uri === 'string' ? params.uri : undefined;
	if (!uri) {
		return jsonResponse(200, buildError(messageId, ERROR_CODES.INVALID_PARAMS, 'resources/read requires params.uri'));
	}
	const outcome = await readResource({
		uri,
		user: effectiveUser(request),
		profile: request.profile,
		baseUrl: request.baseUrl,
	});
	if (outcome.ok !== true) {
		const fail = outcome as { ok: false; reason: string };
		// Per MCP §server/resources, "resource not found" and access-control
		// failures are protocol errors, not isError tool results — resources/*
		// returns JSON-RPC errors rather than success-with-isError. We pick
		// -32602 (Invalid params) for bad inputs and -32601 (Method not found)
		// for unknown resources, matching the spec's mapping for analogous
		// situations and the precedent already in place for tools/call.
		const code = /not found|no resource matches/.test(fail.reason)
			? ERROR_CODES.METHOD_NOT_FOUND
			: ERROR_CODES.INVALID_PARAMS;
		return jsonResponse(200, buildError(messageId, code, fail.reason));
	}
	return jsonResponse(200, buildSuccess(messageId, { contents: outcome.contents }));
}

async function handleDelete(request: NormRequest): Promise<NormResponse> {
	const allow = env.get(CONFIG_PARAMS.MCP_SESSION_ALLOWCLIENTDELETE);
	if (allow !== true) {
		return { status: 405, headers: { Allow: currentlyAllowedMethods() } };
	}
	const sessionId = request.headers[SESSION_HEADER];
	if (!sessionId) {
		return { status: 400, headers: {} };
	}
	const session = await loadSession(sessionId);
	if (!session) {
		return { status: 404, headers: {} };
	}
	if (session.user !== request.user) {
		return { status: 403, headers: {} };
	}
	const protocolCheck = validateProtocolHeader(request.headers[PROTOCOL_HEADER], session.protocolVersion);
	if (protocolCheck.ok !== true) {
		const fail = protocolCheck as { ok: false; reason: string };
		return { status: 400, headers: {}, jsonBody: { error: { message: fail.reason } } };
	}
	// Explicit teardown: stop live subscriptions and reject any pending server→client
	// requests for this session (the GET 'close' covers subscriptions on disconnect,
	// but a DELETE may arrive with no open GET stream, and server-requests aren't
	// GET-tied at all).
	dropSessionSubscriptions(sessionId);
	dropSessionServerRequests(sessionId);
	await deleteSession(sessionId);
	return { status: 204, headers: {} };
}

function validateProtocolHeader(
	headerValue: string | undefined,
	sessionVersion?: string
): { ok: true } | { ok: false; reason: string } {
	// A missing header is accepted as the session's own negotiated version
	// (#1611). The spec's assume-2025-03-26 compatibility rule exists for
	// clients that predate the header entirely; an established session already
	// IS the version authority, and assuming the backcompat version here made
	// every headerless request on a 2025-06-18 session fail the mismatch check
	// below — needlessly rejecting common clients that only send the header on
	// some requests. A header that IS present must still name a supported
	// version and match the negotiated one.
	if (headerValue === undefined) return { ok: true };
	if (!SUPPORTED_PROTOCOL_VERSIONS.includes(headerValue as (typeof SUPPORTED_PROTOCOL_VERSIONS)[number])) {
		return { ok: false, reason: `unsupported MCP-Protocol-Version: ${headerValue}` };
	}
	if (sessionVersion !== undefined && headerValue !== sessionVersion) {
		return {
			ok: false,
			reason: `MCP-Protocol-Version mismatch: session negotiated ${sessionVersion}, request sent ${headerValue}`,
		};
	}
	return { ok: true };
}

function jsonResponse(status: number, body: unknown): NormResponse {
	return {
		status,
		headers: { 'Content-Type': 'application/json' },
		jsonBody: body,
	};
}

function jsonRpcErrorResponse(
	status: number,
	id: JsonRpcId,
	code: number,
	message: string,
	data?: unknown
): NormResponse {
	return {
		status,
		headers: { 'Content-Type': 'application/json' },
		jsonBody: buildError(id, code, message, data),
	};
}

/**
 * Mask an MCP session id for log output. Sessions aren't credentials in the
 * strict sense, but a leaked id paired with a stolen token enables session
 * jacking, so we don't print the full value in routine logs.
 */
function maskSessionId(id: string): string {
	if (id.length <= 8) return '***';
	return `${id.slice(0, 8)}…`;
}

/**
 * Build the `Allow` header value for a 405 response. Per RFC 9110 §9.1 the
 * server MUST list only currently-supported methods. In v1, POST is always
 * supported; GET opens the server-push SSE channel for
 * `notifications/{tools,resources}/list_changed`; DELETE is conditional on
 * `mcp.session.allowClientDelete`.
 */
function currentlyAllowedMethods(): string {
	const allow = ['POST', 'GET'];
	if (env.get(CONFIG_PARAMS.MCP_SESSION_ALLOWCLIENTDELETE) === true) allow.push('DELETE');
	return allow.join(', ');
}
