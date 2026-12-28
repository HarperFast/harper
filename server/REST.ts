import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
	serialize,
	serializeMessage,
	getDeserializer,
	findBestSerializer,
	isHttpPassThroughEnvelope,
	waitForStreamStartup,
	discardSerializedStream,
	closesSourceOnDiscard,
} from '../server/serverHelpers/contentTypes.ts';
import { addAnalyticsListener, recordAction, recordActionBinary } from '../resources/analytics/write.ts';
import * as harperLogger from '../utility/logging/harper_logger.ts';
import { ServerError, ClientError, SubscriptionOverflowError } from '../utility/errors/hdbError.ts';
import { METRIC } from '../resources/analytics/metadata.ts';
import { Resources } from '../resources/Resources.ts';
import {
	Resource,
	WRITE_CONDITION,
	missingMethod,
	allowedMethods,
	searchOpening,
	releaseSearchOpening,
} from '../resources/Resource.ts';
import { BoundedEventQueue, IterableEventQueue, closedAQueue } from '../resources/IterableEventQueue.ts';
import { transaction } from '../resources/transaction.ts';
import { Headers, mergeHeaders, addVaryHeader } from '../server/serverHelpers/Headers.ts';
import { generateJsonApi } from '../resources/openApi.ts';
import { getConfigPath } from '../config/configUtils.ts';
import { CONFIG_PARAMS } from '../utility/hdbTerms.ts';
import { ASIDE_STAGING_DIR } from '../components/Application.ts';
import { COMPONENT_PREPARATION_LOCK_DIR } from '../components/componentPreparationLock.ts';
import { restartNeeded } from '../components/requestRestart.ts';
import {
	assertNoDeferredCredentialRejection,
	settleDeferredCredentialRejection,
} from '../security/deferredAuthentication.ts';
import { closeReasonForError, declaredStatus, toCloseReason } from './serverHelpers/webSocketCloseReason.ts';
import {
	PRE_VERDICT_LIMIT_REASON,
	PRE_VERDICT_MAX_BYTES,
	UNDECODABLE_MESSAGE_REASON,
	UNREAD_LIMIT_REASON,
	UNREAD_MAX_FRAMES,
	WEBSOCKET_INVALID_PAYLOAD,
	WEBSOCKET_MESSAGE_TOO_BIG,
	WEBSOCKET_OPEN,
	preVerdictBudget,
	closeAndStopReading,
} from './serverHelpers/webSocketAdmission.ts';
import { completeMultipartBody, cancelMultipartBody } from './serverHelpers/multipartForm.ts';
import { registeredProtocolTokens } from './serverHelpers/webSocketProtocol.ts';
import { registerWebSocketSubProtocols } from './http.ts';
import {
	EVENT_STREAM_RESUME_MODES,
	resumeTableEventStream,
	type EventStreamResume,
} from './serverHelpers/eventStreamResume.ts';

import { Request } from '../server/serverHelpers/Request.ts';
import { RequestTarget } from '../resources/RequestTarget.ts';
import { entryMap } from '../resources/RecordEncoder.ts';
import {
	evaluatePreconditions,
	hasPreconditions,
	hasWritePreconditions,
	parseHttpDate,
	versionToEtag,
} from './serverHelpers/preconditions.ts';

const { errorToString, errorForLog } = harperLogger;

const OPENAPI_DOMAIN = 'openapi';

// An error status carries a payload, not the read's projection
function serializationTarget(method: string, target: RequestTarget | undefined, status?: number) {
	return (method === 'GET' || method === 'HEAD') && !(status >= 400) ? target : undefined;
}

/**
 * Finalize a Response (or a response-like envelope carrying a `headers` field) into the response object
 * handed to the HTTP layer: merge in the accumulated headers, serialize a body from `data` or the object
 * itself when one isn't already present, and default the status. Shared by the normal return path and the
 * thrown-Response short-circuit so both honor status, headers, and body identically.
 */
function finalizeResponse(
	responseData,
	headers,
	status,
	request,
	method = request.method,
	preconditionsEnabled = true,
	target?: RequestTarget,
	resource?: typeof Resource
) {
	if (Object.isFrozen(responseData)) {
		// make a copy if it is a frozen record
		responseData = Object.assign({}, responseData);
	} else if (entryMap.has(responseData)) {
		// A table/cache record handed to us for the response is also the live object that the
		// resolving read queued for its store commit (see getFromSource in Table.ts, which shares
		// one object so the response reflects commit-stamped timestamps). Mutating it below —
		// reassigning `.headers` to a web `Headers` (whose entries are not own-enumerable, so it
		// encodes as `{}`) or defaulting `.status` — writes straight through to what gets persisted,
		// silently emptying the stored headers on the next read. On RocksDB the commit encodes before
		// this runs so it goes unnoticed; on LMDB the commit is deferred (async txn + the blob
		// durability gate widened in #1641) and encodes the corrupted object. Copy so response
		// mutations never reach the stored record. Preserving the prototype keeps computed-attribute
		// getters resolving (entryMap-backed methods like getUpdatedTime() return undefined on the
		// copy, but nothing on this path reads them); it also means a stored field that shadows a
		// same-named computed attribute would hit the prototype's setter here rather than becoming an
		// own property — a schema shape that shouldn't exist. See HarperFast/harper#1702.
		responseData = Object.assign(Object.create(Object.getPrototypeOf(responseData)), responseData);
	}
	// merge headers from response
	const responseHeaders = mergeHeaders(responseData.headers, headers);
	if (responseData.headers !== responseHeaders)
		// if we rebuilt the headers, reassign it, but we don't want to assign to a Response object (which should already
		// have a valid Headers object) or it will throw an error
		responseData.headers = responseHeaders;
	if (preconditionsEnabled && (method === 'GET' || method === 'HEAD') && hasPreconditions(request.headers.asObject)) {
		const candidate = {
			status: responseData.status ?? status ?? 200,
			headers: responseHeaders,
			body: responseData.body,
		};
		const conditional = applyReadPreconditions(
			candidate,
			request,
			method,
			request.lastModified,
			responseData.body === undefined ? ('data' in responseData ? responseData.data : responseData) : undefined
		);
		if (conditional.status === 304) {
			if (conditional === candidate && !responseData.body) {
				(candidate as any)[READ_DISCARDED] = true;
				discardReadResponse(candidate, readSource(responseData));
			}
			return conditional;
		}
	}
	// if no body, look for provided data to serialize
	if (!responseData.body) {
		let body: any;
		if ('data' in responseData) {
			// a standard Response object does not have a setter for body, so we force it
			const dataTarget = serializationTarget(method, target, responseData.status ?? status);
			body = serialize(responseData.data, request, responseData, dataTarget, resource);
		} else if (responseData.body === undefined) {
			// if there is really no body, serialize this object into the body. Note that `new Response()` creates a response
			// with a null body, and will not fall into this branch
			body = serialize(responseData, request, responseData);
		}
		if (body) {
			responseData = { status: responseData.status, headers: responseData.headers, body };
		}
	}
	responseData.status ??= status ?? 200;
	return responseData;
}

/**
 * A component deployed to disk (via `deploy_component`) but not yet loaded into this
 * server's live router — because Harper hasn't restarted since — produces a route miss
 * indistinguishable from a URL that never existed. If the URL's first segment names a
 * components-root directory, surface that distinction instead of a generic 404 (harper#674).
 * `name` is decoded and checked for path-traversal characters before being joined into a
 * filesystem path. Uses `stat`/`isDirectory` (not `access`) so a stray non-directory file
 * directly under the components root (e.g. `README.md`, `.DS_Store`) can't be mistaken for
 * a deployed component.
 */
async function findInactiveComponent(url: string): Promise<string | undefined> {
	const firstSegment = url.split(/[/?]/, 1)[0];
	if (!firstSegment) return undefined;
	let name: string;
	try {
		name = decodeURIComponent(firstSegment);
	} catch {
		return undefined;
	}
	if (
		!name ||
		name === '.' ||
		name === '..' ||
		name === 'node_modules' ||
		name === ASIDE_STAGING_DIR ||
		name === COMPONENT_PREPARATION_LOCK_DIR ||
		name.includes('/') ||
		name.includes('\\')
	)
		return undefined;
	const componentsRoot = getConfigPath(CONFIG_PARAMS.COMPONENTSROOT);
	if (!componentsRoot || typeof componentsRoot !== 'string') return undefined;
	try {
		const stats = await stat(join(componentsRoot, name));
		return stats.isDirectory() ? name : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Emit RFC 7233-style pagination headers for a `Prefer: count=` request. Table.search returns the page
 * with a `recordCount` (total matching records, or null when an exact scan hit its guardrail or an
 * estimate was suppressed by an opaque filter). `Content-Range: items <start>-<end>/<total>` lets a
 * client paginate — `<total>` is `*` when unavailable. `Preference-Applied` echoes the count mode the
 * server actually applied (`exact` or `estimated`, after any per-mount downgrade), so a `.../*` total
 * reads as "that mode was applied but the total is unavailable" rather than "no count was requested".
 * All three headers are added to `Access-Control-Expose-Headers` so a browser can read them cross-origin
 * (they aren't safelisted).
 */
function setCountHeaders(headers: Headers, offset: number, mode: string, page: any) {
	const total = page.recordCount;
	const len = Array.isArray(page) ? page.length : 0;
	const range = len > 0 ? `${offset}-${offset + len - 1}` : '*';
	const totalStr = typeof total === 'number' ? String(total) : '*';
	headers.set('Range-Unit', 'items');
	headers.set('Content-Range', `items ${range}/${totalStr}`);
	headers.set('Preference-Applied', `count=${mode}`);
	// Append (don't overwrite) so a resource that already exposed its own headers keeps them. Compare
	// case-insensitive comma tokens, not substrings, so an unrelated existing token (e.g.
	// `X-Content-Range-Metadata`) doesn't suppress the real `Content-Range` token.
	const exposed = headers.get('Access-Control-Expose-Headers');
	const existing = new Set(
		(Array.isArray(exposed) ? exposed.join(',') : exposed || '')
			.split(',')
			.map((token) => token.trim().toLowerCase())
			.filter(Boolean)
	);
	for (const name of ['Content-Range', 'Range-Unit', 'Preference-Applied']) {
		if (!existing.has(name.toLowerCase())) headers.append('Access-Control-Expose-Headers', name, true);
	}
}

function definesOwnVerb(resource, method: string): boolean {
	return resource[method.toLowerCase()] !== Resource[method.toLowerCase()];
}

function evaluatesWritePreconditions(resource, method: string): boolean {
	return (
		Boolean(resource?.prototype?.getMetadata) &&
		resource.preconditions !== false &&
		(['PUT', 'PATCH', 'DELETE'].includes(method) || !definesOwnVerb(resource, method))
	);
}

// The record an own verb's optional condition guards, parsed as Resource parses a target: the verb may pass that record
// on by id rather than by the target object. A target the parse rejects leaves the condition unbound, so the verb
// still runs and sees the headers.
function conditionRecordId(resource, target: RequestTarget, request) {
	if (target.isCollection || target.select || target.id == null) return;
	if (resource.directURLMapping) return target.toString().slice(1);
	if (typeof target.id !== 'string') return target.id;
	// parsePath may read request state, and sets the content type from a `.json` id only for the verb's own parse
	const { requestedContentType } = request;
	try {
		const parsed = resource.parsePath(target.id, request);
		if (parsed?.property !== undefined || !parsed) return;
		return resource.coerceId(parsed);
	} catch {
		return;
	} finally {
		request.requestedContentType = requestedContentType;
	}
}

// The content type a `.cbor`/`.msgpack`/`.json` path asks for, parsed as Resource parses a target. `connect()` makes
// this parse itself, but only after the WebSocket handler has decoded the messages that arrived early, and the first
// decoded message fixes the connection's deserializer.
function pathExtensionContentType(resource, target: RequestTarget, request): string | undefined {
	if (resource.directURLMapping || typeof target.id !== 'string') return;
	const { requestedContentType } = request;
	try {
		request.requestedContentType = undefined;
		resource.parsePath(target.id, request);
		return request.requestedContentType;
	} catch {
		return;
	} finally {
		request.requestedContentType = requestedContentType;
	}
}

function logIteratorReturnFailure(error) {
	harperLogger.warn('Ending the response of a closed WebSocket connection failed:', errorForLog(error));
}

function unapplied(writeCondition): boolean {
	return Boolean(writeCondition && !writeCondition.consumed && !writeCondition.optional);
}

function isDeferredRead(data): boolean {
	return Boolean(
		data &&
		typeof data === 'object' &&
		!Array.isArray(data) &&
		!(data instanceof Uint8Array) &&
		!(data instanceof Blob) &&
		(data[Symbol.iterator] || data[Symbol.asyncIterator])
	);
}

function discardReadResponse(response, sourceData) {
	try {
		const opening = searchOpening(sourceData);
		if (typeof sourceData?.onDone === 'function') ownDiscard(sourceData.onDone());
		else if (opening?.release) releaseSearchOpening(opening);
		else if (!closesSourceOnDiscard(response.body) && isDeferredRead(sourceData)) {
			// A serializer that never started never opened the source; return() on a fresh iterator is how one
			// without onDone (a transform of search results) releases what it holds.
			const iterator = sourceData[Symbol.asyncIterator]
				? sourceData[Symbol.asyncIterator]()
				: sourceData[Symbol.iterator]();
			ownDiscard(iterator?.return?.());
		}
	} catch (error) {
		logDiscardError(error);
	}
	try {
		discardSerializedStream(response.body);
	} catch (error) {
		logDiscardError(error);
	}
}

function readSource(value) {
	return value?.headers && 'data' in value ? value.data : value;
}

const NO_BODY = Object.freeze({ body: undefined });

// Never throws: a failure to release must not replace the response or error it runs for. A value without headers
// is not a response, so its own `body` field is left alone.
function discardUnsent(response, value, source?) {
	let target = response === value ? NO_BODY : response;
	try {
		if (target === NO_BODY && value?.headers) target = value;
		source ??= readSource(value);
	} catch (error) {
		logDiscardError(error);
	}
	discardReadResponse(target, source);
}

// An awaited opening started every search a concatenation joined, and its cursor closes only the one it is reading.
function releaseWithBody(response, opening, serialized: boolean) {
	let body = response.body;
	if (typeof body?.then === 'function') {
		// Node ends the reply with what the promise settles to, so it is left as it is
		body.then((settled) => watchBody(settled, opening, serialized)).catch(() => releaseSearchOpening(opening));
		return;
	}
	// every transport adapts a non-stream async-iterable body with Readable.from; adapting it here lets the release see it end
	if (
		serialized &&
		body?.[Symbol.asyncIterator] &&
		typeof body.pipe !== 'function' &&
		!(body instanceof ReadableStream)
	)
		response.body = body = Readable.from(body);
	watchBody(body, opening, serialized);
}

function watchBody(body, opening, serialized: boolean) {
	if (typeof body?.once === 'function') body.once('close', () => releaseSearchOpening(opening, body.readableEnded));
	// a complete body REST serialized has read whatever it was going to
	else if (!isProducedBody(body)) releaseSearchOpening(opening, serialized && body != null);
}

// a stream, a Web stream or another iterable: a transport has yet to produce it
function isProducedBody(body): boolean {
	return Boolean(
		body &&
		typeof body === 'object' &&
		!(body instanceof Uint8Array) &&
		!Array.isArray(body) &&
		(body[Symbol.asyncIterator] || body[Symbol.iterator] || typeof body.pipe === 'function')
	);
}

function ownDiscard(result) {
	if (typeof result?.then === 'function') result.then(null, logDiscardError);
}

function logDiscardError(error) {
	harperLogger.warn('Error closing a discarded read source', error);
}

const VALIDATOR_HEADERS = ['ETag', 'Last-Modified'];

// An event-stream HEAD (CONNECT) is not started: a subscription's first event can be indefinitely far off.
function readStreamStartup(body, requestMethod: string, method: string) {
	if (requestMethod === 'GET' || method === 'HEAD') return waitForStreamStartup(body);
}

function setReadValidators(headers, lastModification: number, httpOptions) {
	if (!isFinite(lastModification)) return;
	if (!headers.has('ETag')) headers.set('ETag', versionToEtag(lastModification));
	if (httpOptions.lastModified && !headers.has('Last-Modified'))
		headers.set('Last-Modified', new Date(lastModification).toUTCString());
}

// Marks a 304 built here whose read was already discarded, unlike a 304 a resource returns itself.
const READ_DISCARDED = Symbol('readDiscarded');

// Discards the read only when it answers 304; when it throws, the read stays the caller's.
function applyReadPreconditions(response, request, method: string, lastModified?: number, sourceData?) {
	if ((method !== 'GET' && method !== 'HEAD') || response.status < 200 || response.status >= 300) return response;
	const incoming = request.headers.asObject;
	if (!hasPreconditions(incoming)) return response;
	const checkDate =
		(incoming['if-match'] === undefined && incoming['if-unmodified-since'] !== undefined) ||
		(incoming['if-none-match'] === undefined && incoming['if-modified-since'] !== undefined);
	const result = evaluatePreconditions(
		incoming,
		method,
		true,
		response.headers.get('ETag'),
		checkDate ? (parseHttpDate(response.headers.get('Last-Modified')) ?? lastModified) : undefined
	);
	if (!result) return response;
	if (sourceData !== undefined) {
		const binary =
			sourceData instanceof Uint8Array || sourceData instanceof Blob || isHttpPassThroughEnvelope(sourceData);
		if (!binary) {
			findBestSerializer(request);
			addVaryHeader(response.headers, 'Accept');
		}
		addVaryHeader(response.headers, 'Accept-Encoding');
	}
	if (result === 412) throw new ClientError('Request precondition failed', 412);
	// Only foreign (possibly immutable) Response headers need a copy.
	const headers =
		response.headers === request.responseHeaders ? response.headers : mergeHeaders(new Headers(), response.headers);
	for (const header of ['Content-Length', 'Content-Type', 'Content-Encoding']) headers.delete(header);
	// last: whatever throws before it leaves the read to the caller
	discardReadResponse(response, sourceData);
	return { status: 304, headers, body: undefined, [READ_DISCARDED]: true };
}

async function http(request: Request, nextHandler, resources: Resources, httpOptions: any, mountKey: string) {
	const headersObject = request.headers.asObject;
	const isSse = headersObject.accept === 'text/event-stream';
	const method = isSse ? 'CONNECT' : request.method;
	const headers = new Headers();
	const preconditionsEnabled = httpOptions.preconditions !== false && httpOptions.preconditions !== 'false';
	const conditionalRead =
		preconditionsEnabled && (method === 'GET' || method === 'HEAD') && hasPreconditions(headersObject);
	let writeCondition;
	let openedSearch;
	// declared outside the try so a thrown Response is serialized against the same target
	let target: RequestTarget;
	let resource: typeof Resource;
	let responseData;
	let unsent;
	// the source serialized from an envelope, which its own data getter may no longer return
	let unsentSource;
	try {
		request.responseHeaders = headers;
		request.response = {
			status: undefined,
			headers,
		};
		const lastEventId = headersObject['last-event-id'];
		// a repeated header reads as Node joins one, on every server
		if (lastEventId !== undefined)
			request.lastEventId = Array.isArray(lastEventId) ? lastEventId.join(', ') : lastEventId;
		const url = request.url.slice(1);

		if (url !== OPENAPI_DOMAIN) {
			const entry = resources.getMatch(url, isSse ? 'sse' : 'rest');
			if (!entry) {
				// Only surface the actionable "needs a restart" 404 when a restart is genuinely
				// pending — i.e. a component was deployed (restart:false) since this server last
				// loaded its routes, so restartNeeded() is set. Without a pending restart, a
				// directory under componentsRoot is either an already-active component (which would
				// have matched a route above) or not a live component at all, so fall back to the
				// generic 404 rather than claiming a restart would activate it. (harper#674)
				//
				// Also gated on an authenticated super_user: this check runs before any resource is
				// matched, so no auth gate has run yet for this request. Only reveal the actionable
				// message to a super_user — otherwise a caller could use the response difference
				// (actionable vs. generic 404) as an oracle to probe which component directories
				// exist on disk. `getComponents` (utility/operation_authorization.ts) already treats
				// "which components are deployed" as super_user-only information; match that here.
				if (restartNeeded() && request?.user?.role?.permission?.super_user) {
					const inactiveComponent = await findInactiveComponent(url);
					if (inactiveComponent) {
						throw new ClientError(
							`Component '${inactiveComponent}' is deployed but Harper may need to be restarted before its routes are active.`,
							404
						);
					}
				}
				return nextHandler(request); // no resource handler found
			}
			request.handlerPath = entry.path;
			target = new RequestTarget(entry.relativeURL); // TODO: We don't want to have to remove the forward slash and then re-add it
			if (entry.params) Object.assign(target, entry.params); // bind parameterised path segments (e.g. :id, *rest)

			(target as any).async = true;
			resource = entry.Resource;
			// Pagination total-count opt-in (no default): `Prefer: count=exact|estimated`. Table.search
			// reads target.count to compute the total emitted as Content-Range below. Only honored on
			// GET/HEAD reads: setting it for other methods would hand their `search()` a materialized array
			// instead of the AsyncIterable they iterate (e.g. a collection DELETE at Table.ts).
			const prefer = headersObject['prefer'];
			if (prefer && (method === 'GET' || method === 'HEAD')) {
				// Exact counting scans the full matched set, so it is opt-in per mount via
				// `rest: { exactCount: true }` (default off); count=exact is otherwise served as a cheap
				// estimate. Estimated is always available. Accept a string `"true"` too, since not every
				// config source coerces to a boolean.
				const exactEnabled = (httpOptions as any)?.exactCount === true || (httpOptions as any)?.exactCount === 'true';
				for (const pref of parseHeaderValue(prefer as any)) {
					// The header parser can hand back a non-string value (e.g. a bare `Prefer: count` with no
					// `=`), so coerce before lower-casing rather than calling `.toLowerCase()` on a boolean.
					const mode = String(pref?.value ?? '').toLowerCase();
					if (pref?.name === 'count' && (mode === 'exact' || mode === 'estimated')) {
						// A count=exact request on a mount that hasn't opted in is downgraded to estimated,
						// signaled back to the client via Preference-Applied.
						(target as any).count = mode === 'exact' && !exactEnabled ? 'estimated' : mode;
						break;
					}
				}
			}
		}
		const settledCredentialRejection = settleDeferredCredentialRejection(request);
		if (settledCredentialRejection) return settledCredentialRejection;
		if ((resource as any)?.isCaching) {
			const cacheControl = headersObject['cache-control'];
			if (cacheControl) {
				const cacheControlParts = parseHeaderValue(cacheControl as any);
				for (const part of cacheControlParts) {
					switch (part.name) {
						case 'max-age':
							request.expiresAt = part.value * 1000 + Date.now();
							break;
						case 'only-if-cached':
							request.onlyIfCached = true;
							break;
						case 'no-cache':
							request.noCache = true;
							break;
						case 'no-store':
							request.noCacheStore = true;
							break;
						case 'stale-if-error':
							request.staleIfError = true;
							break;
						case 'must-revalidate':
							request.mustRevalidate = true;
							break;
					}
				}
			}
		}
		const replicateTo = headersObject['x-replicate-to'];
		if (replicateTo) {
			if (!request.user?.role?.permission?.super_user)
				throw new ClientError('Can not specify replication parameters without super user permissions', 403);
			const parsed = parseHeaderValue(replicateTo as any).map((node: any) => {
				// we can use a component argument to indicate that number that should be confirmed
				// for example, to replicate to three nodes and wait for confirmation from two: X-Replicate-To: 3;confirm=2
				// or to specify nodes with confirm: X-Replicate-To: node-1, node-2, node-3;confirm=2
				if (node.next?.name === 'confirm' && node.next.value >= 0) {
					request.replicatedConfirmation = +node.next.value;
				}
				return node.name;
			});
			request.replicateTo =
				parsed.length === 1 && +parsed[0] >= 0 ? +parsed[0] : parsed[0] === '*' ? undefined : parsed;
		}
		const replicateFrom = headersObject['x-replicate-from'];
		if (replicateFrom === 'none') {
			request.replicateFrom = false;
		}
		if (
			preconditionsEnabled &&
			method !== 'GET' &&
			method !== 'HEAD' &&
			method !== 'OPTIONS' &&
			method !== 'TRACE' &&
			method !== 'CONNECT' &&
			method !== 'QUERY' &&
			hasWritePreconditions(headersObject) &&
			evaluatesWritePreconditions(resource, method)
		) {
			if (!['PUT', 'PATCH', 'DELETE'].includes(method))
				throw new ClientError('Conditional writes require a table PUT, PATCH or DELETE', 501);
			const optional = definesOwnVerb(resource, method);
			writeCondition = {
				Resource: resource,
				lock: httpOptions.preconditionLocks !== false && httpOptions.preconditionLocks !== 'false',
				optional,
				recordId: optional ? conditionRecordId(resource, target, request) : undefined,
				consumed: false,
				release: undefined,
				check(entry) {
					const exists = entry?.value != null && (entry.expiresAt === undefined || entry.expiresAt >= Date.now());
					const version = exists ? entry.version : undefined;
					if (
						evaluatePreconditions(
							headersObject,
							method,
							exists,
							Number.isFinite(version) ? versionToEtag(version) : undefined,
							version
						)
					)
						throw new ClientError('Request precondition failed', 412);
				},
			};
			request[WRITE_CONDITION] = writeCondition;
		}
		const dispatch = () => {
			if (headersObject['content-length'] || headersObject['transfer-encoding']) {
				// TODO: Support cancellation for buffered request bodies.
				try {
					request.data = getDeserializer(headersObject['content-type'] as any, true, true)(request.body, request);
					// Resource loading can outlive body parsing; preserve the rejection until it is awaited.
					if (writeCondition && typeof request.data?.then === 'function') request.data.then(undefined, () => {});
				} catch (error) {
					throw new ClientError(error, 400);
				}
			}
			request.authorize = true;

			if (url === OPENAPI_DOMAIN && method === 'GET') {
				target = {} as any;
				if (request?.user?.role?.permission?.super_user) {
					return completeMultipartBody(
						request.data,
						generateJsonApi(resources, `${request.protocol}://${request.hostname}`)
					);
				} else {
					throw new ServerError(`Forbidden`, 403);
				}
			}
			target.checkPermission = request.user?.role?.permission ?? {};

			switch (method) {
				case 'GET':
				case 'HEAD':
					return completeMultipartBody(
						request.data,
						resource.get ? resource.get(target, request) : missingMethod(resource, 'get')
					);
				case 'POST':
					return completeMultipartBody(
						request.data,
						resource.post ? resource.post(target, request.data, request) : missingMethod(resource, 'post')
					);
				case 'PUT':
					return completeMultipartBody(
						request.data,
						resource.put ? resource.put(target, request.data, request) : missingMethod(resource, 'put')
					);
				case 'DELETE':
					return completeMultipartBody(
						request.data,
						resource.delete ? resource.delete(target, request) : missingMethod(resource, 'delete')
					);
				case 'PATCH':
					return completeMultipartBody(
						request.data,
						resource.patch ? resource.patch(target, request.data, request) : missingMethod(resource, 'patch')
					);
				case 'OPTIONS': // used primarily for CORS
					headers.setIfNone(
						'Allow',
						allowedMethods(resource)
							.map((method) => method.toUpperCase())
							.join(', ')
					);
					return completeMultipartBody(request.data, undefined);
				case 'CONNECT':
					// websockets? and event-stream
					if (isSse) resumeTableEventStream(resource, target, request, mountResumeModes.get(mountKey)?.mode);
					return completeMultipartBody(
						request.data,
						resource.connect ? resource.connect(target, null, request) : missingMethod(resource, 'connect')
					);
				case 'TRACE':
					return completeMultipartBody(request.data, 'Harper is the terminating server');
				case 'QUERY':
					return completeMultipartBody(
						request.data,
						resource.query ? resource.query(target, request.data, request) : missingMethod(resource, 'query')
					);
				case 'COPY': // methods suggested from webdav RFC 4918
					return completeMultipartBody(
						request.data,
						resource.copy ? resource.copy(target, headersObject.destination, request) : missingMethod(resource, 'copy')
					);
				case 'MOVE':
					return completeMultipartBody(
						request.data,
						resource.move ? resource.move(target, headersObject.destination, request) : missingMethod(resource, 'move')
					);
				case 'BREW': // RFC 2324
					throw new ClientError("Harper is short and stout and can't brew coffee", 418);
				default:
					throw new ServerError(`Method ${method} is not recognized`, 501);
			}
		};
		responseData = await transaction(
			request,
			writeCondition
				? async () => {
						try {
							const result = await dispatch();
							// The status finalizeResponse will send.
							const replyStatus = result?.headers
								? (result.status ?? request.response.status)
								: request.response.status;
							if (unapplied(writeCondition) && !(replyStatus >= 400)) {
								if (result != null) discardUnsent(result, result);
								throw new ClientError('The resource did not apply the write precondition', 501);
							}
							return result;
						} finally {
							// Seal admission before the commit await: a deferred call holding this context must not
							// reuse the already-checked condition.
							writeCondition.finished = true;
						}
					}
				: dispatch
		);
		unsent = responseData;
		if (writeCondition?.release) {
			await writeCondition.release();
			writeCondition.release = undefined;
		}
		// a write has committed, and a failure status would deny it
		if (method === 'GET' || method === 'HEAD' || method === 'QUERY') {
			openedSearch = searchOpening(responseData);
			if (openedSearch) await openedSearch;
		}
		let status = request.response.status;
		let lastModification = request.lastModified;
		let deferredRead = false;
		if (responseData == undefined) {
			status ??= method === 'GET' || method === 'HEAD' ? 404 : 204;
			// deleted entries can have a timestamp of when they were deleted
			if ((httpOptions as any).lastModified && isFinite(lastModification))
				headers.setIfNone('Last-Modified', new Date(lastModification).toUTCString());
		} else if (responseData.headers) {
			// if response is a Response object (or response-like envelope with headers), use it as the response
			const data = 'data' in responseData ? responseData.data : responseData;
			unsentSource = data;
			const deferred =
				(method === 'GET' || method === 'HEAD') && responseData.body === undefined && isDeferredRead(data);
			const response = finalizeResponse(
				responseData,
				headers,
				status,
				request,
				method,
				preconditionsEnabled && !deferred,
				target,
				resource
			);
			unsent = response.status === 304 && response !== responseData && response[READ_DISCARDED] ? undefined : response;
			if (openedSearch) releaseWithBody(response, openedSearch, !responseData.body);
			const startup = readStreamStartup(response.body, request.method, method);
			if (startup) await startup;
			if (deferred) {
				// finalizeResponse copied the context headers before startup, which can set validators of its own
				for (const name of VALIDATOR_HEADERS) {
					if (!response.headers.has(name) && headers.has(name)) response.headers.set(name, headers.get(name));
				}
				lastModification = request.lastModified;
				setReadValidators(response.headers, lastModification, httpOptions);
			}
			const conditional =
				deferred && conditionalRead
					? applyReadPreconditions(response, request, method, lastModification, data)
					: response;
			if (request.method === 'HEAD' && unsent !== undefined && conditional === response) {
				unsent = undefined;
				discardReadResponse(conditional, data);
				if (!(conditional instanceof Response)) conditional.body = undefined;
			}
			return conditional;
		} else {
			deferredRead = (method === 'GET' || method === 'HEAD') && isDeferredRead(responseData);
			if (!deferredRead) setReadValidators(headers, lastModification, httpOptions);
		}
		if (request.createdResource) status = 201;
		if (request.newLocation) headers.setIfNone('Location', request.newLocation);

		let deferredReadConditions = false;
		const responseObject = {
			status: status ?? 200,
			headers,
			body: undefined,
		};
		unsent = responseObject;
		// #1565 converse: a declared `@table(cacheControl: "...")`/static cacheControl is emitted on
		// anonymous reads so a shared cache/CDN can store public responses. Emission requires the
		// explicit declaration — "the anonymous request succeeded" alone doesn't establish that the
		// content is uniformly public (an allowRead gated on IP or headers would leak across a
		// URL-keyed cache). Authenticated responses are excluded here — the auth layer applies a
		// `private` floor to them instead.
		if (!request.user && (method === 'GET' || method === 'HEAD')) {
			const responseStatus = responseObject.status;
			if (responseStatus === 200 || responseStatus === 304) {
				const cacheControl = (resource as any)?.cacheControl;
				// setIfNone: a resource-set Cache-Control (including a full no-store opt-out) always wins
				if (cacheControl) headers.setIfNone('Cache-Control', cacheControl);
			}
		}
		const loadedFromSource = target.loadedFromSource;
		if (loadedFromSource !== undefined) {
			// this appears to be a caching table with a source
			(responseObject as any).wasCacheMiss = loadedFromSource; // indicate if it was a missed cache
			if (!loadedFromSource && isFinite(lastModification)) {
				headers.setIfNone('Age', Math.round((Date.now() - (request.lastRefreshed || lastModification)) / 1000));
			}
		}
		// TODO: Handle 201 Created
		if (responseData !== undefined) {
			if (
				(target as any)?.count &&
				(method === 'GET' || method === 'HEAD') &&
				Array.isArray(responseData) &&
				(responseData as any).recordCount !== undefined
			) {
				// Array.isArray guards the single-record path: a record that happens to carry a
				// `recordCount` attribute must not be mistaken for a count page (Table.search only ever
				// returns the count as an array).
				setCountHeaders(headers, (target as any).offset || 0, (target as any).count, responseData);
			}
			deferredReadConditions = conditionalRead && deferredRead;
			const conditional =
				conditionalRead && !deferredReadConditions
					? applyReadPreconditions(responseObject, request, method, lastModification, responseData)
					: responseObject;
			if (conditional.status === 304) {
				unsent = undefined;
				if (conditional === responseObject) discardReadResponse(conditional, responseData);
				if ((target as any)?.isCollection) addVaryHeader(conditional.headers, 'Prefer');
				return conditional;
			}
			responseObject.body = serialize(
				responseData,
				request,
				responseObject,
				serializationTarget(method, target, responseObject.status),
				resource
			);
			if (openedSearch) releaseWithBody(responseObject, openedSearch, true);
			const startup = readStreamStartup(responseObject.body, request.method, method);
			if (startup) await startup;
			if (deferredRead) {
				lastModification = request.lastModified;
				setReadValidators(headers, lastModification, httpOptions);
			}
		}
		// A collection read's count headers vary by the request's `Prefer` value; serialize() just reset
		// `Vary`, so declare it here (after serialization) — otherwise a shared cache could serve count
		// headers to a request that didn't ask, or a cached non-count response to one that did.
		if ((method === 'GET' || method === 'HEAD') && (target as any)?.isCollection) addVaryHeader(headers, 'Prefer');
		const response = deferredReadConditions
			? applyReadPreconditions(responseObject, request, method, lastModification, responseData)
			: responseObject;
		if (request.method === 'HEAD' && responseData !== undefined && response === responseObject) {
			unsent = undefined;
			discardReadResponse(response, responseData);
			response.body = undefined; // we want everything else to be the same as GET, but then omit the body
		}
		return response;
	} catch (error) {
		// before the error is serialized, which can fail on the same Accept header
		if (unsent) discardUnsent(unsent, responseData, unsentSource);
		cancelMultipartBody(request.data);
		if (openedSearch) releaseSearchOpening(openedSearch);
		error ??= new Error('Unknown error occurred');
		// a thrown Response short-circuits as the response, the same as returning one
		if (error instanceof Response) {
			if (unapplied(writeCondition) && error.status < 400) {
				discardUnsent(error, error);
				error = new ClientError('The resource did not apply the write precondition', 501);
			} else {
				try {
					return finalizeResponse(
						error,
						headers,
						request.response.status,
						request,
						method,
						preconditionsEnabled,
						target,
						resource
					);
				} catch (finalizeError) {
					discardUnsent(error, error);
					error = finalizeError;
				}
			}
		}
		// the HTTP status may be carried as `statusCode` (our error classes) or `status` (e.g. a thrown plain object)
		let statusCode = error.statusCode ?? error.status ?? request.response.status;
		if (unapplied(writeCondition) && (statusCode || 500) < 400) {
			error = new ClientError('The resource did not apply the write precondition', 501);
			statusCode = 501;
		}
		if (statusCode) {
			if (statusCode === 500) harperLogger.warn(errorForLog(error));
			else harperLogger.info(errorForLog(error));
			if (statusCode === 405) {
				if (error.method) error.message += ` to handle HTTP method ${error.method.toUpperCase() || ''}`;
				if (error.allow) {
					error.allow.push('trace', 'head', 'options');
					headers.setIfNone('Allow', error.allow.map((method) => method.toUpperCase()).join(', '));
				}
			}
		} else harperLogger.error(errorForLog(error));

		// RFC 9457 Problem Details
		const status = statusCode || 500;
		// we prefer to use error classes for error codes (constructor.name), but if there is a code, it is probably a node.js
		// error that denotes error codes with a separate property
		const code = error.code ?? error.constructor.name;
		let outcomeExtensions;
		try {
			outcomeExtensions =
				error.replicationUnconfirmed === true
					? { replicationUnconfirmed: true, retryable: false }
					: error.retryable === false
						? { retryable: false }
						: undefined;
		} catch {}
		const problemDetail = {
			type: `error:${code}`, // eventually we want this to be a resolvable URI to our docs
			code,
			title: error.message ?? error.toString(),
			status,
			detail: error.detail,
			instance: request.url,
			...outcomeExtensions,
		};

		const responseObject = {
			status,
			headers,
			body: undefined,
		};
		// The error body is a different representation, so success representation and caching headers
		// accumulated before the startup failure must not survive its serialization.
		for (const header of [
			'Content-Encoding',
			'Cache-Control',
			'ETag',
			'Last-Modified',
			'Content-Range',
			'Range-Unit',
			'Preference-Applied',
			'Age',
		])
			headers.delete(header);
		responseObject.body = serialize(problemDetail, request, responseObject);
		return responseObject;
	} finally {
		if (writeCondition) {
			writeCondition.finished = true;
			if (writeCondition.release) await writeCondition.release();
		}
	}
}

// One registration per distinct route mount, not one per process. Two applications that both
// enable `rest` under different root-config mounts each need their own chain — a single global
// `started` flag registered only the first, silently 404ing the other application's REST API.
// keyed by mount: the options of the registration that serves it, or false when it serves no WebSockets
const startedMounts = new Map<string, any>();
// The route's handler serves every application's tables, but registers with the first one's options, so the
// resume mode is the route's: whichever application sets it, read when a stream opens.
const mountResumeModes = new Map<string, { mode: EventStreamResume; application: string }>();
let addedMetrics;
let connectionCount = 0;
function reportConnections(metrics) {
	if (connectionCount > 0)
		metrics.push({
			metric: 'ws-connections',
			connections: connectionCount,
			byThread: true,
		});
}

export function handleApplication(scope: import('../components/Scope.ts').Scope) {
	const httpOptions = scope.options.getAll();
	const eventStreamResume = (httpOptions as any).eventStreamResume;
	if (eventStreamResume !== undefined && !EVENT_STREAM_RESUME_MODES.includes(eventStreamResume)) {
		throw new Error(
			`rest.eventStreamResume must be one of ${EVENT_STREAM_RESUME_MODES.join(', ')}, not ${JSON.stringify(eventStreamResume)}`
		);
	}
	if ((httpOptions as any).includeExpensiveRecordCountEstimates) {
		// If they really want to enable expensive record count estimates
		(Request.prototype as any).includeExpensiveRecordCountEstimates = true;
	}
	// Captured per-mount in this closure — not a shared module-level variable — so each mount's
	// registered handler always reads ITS OWN resources/options, not whichever mount happened to
	// register last (review finding: two mounts sharing mutable module globals).
	const resources = scope.resources;
	// Key on the route this registration will actually answer on, not on the parts it is composed
	// from: two configurations that resolve to the same route are the same chain and must dedupe,
	// while two that resolve to different routes must not collide. Concatenating the mount and the
	// plugin's raw urlPath did collide (mount '/a' + 'bc' and mount '/ab' + 'c' both gave '/abc').
	const route = scope.routeFor(httpOptions as any);
	const mountKey = `${route.host ?? ''}|${route.urlPath ?? ''}`;
	const routeMode = mountResumeModes.get(mountKey);
	if (eventStreamResume !== undefined && routeMode !== undefined && routeMode.mode !== eventStreamResume) {
		throw new Error(
			`rest.eventStreamResume is ${eventStreamResume} in ${scope.appName} but ${routeMode.mode} in ${routeMode.application}, which serves the same route; it applies to every table the route serves, so set it once`
		);
	}
	const declareResumeMode = () => {
		if (eventStreamResume !== undefined && !routeMode)
			mountResumeModes.set(mountKey, { mode: eventStreamResume, application: scope.appName });
	};
	const serving = startedMounts.get(mountKey);
	if (serving !== undefined) {
		if ((httpOptions as any).webSocket !== false) {
			const subProtocol = (httpOptions as any).subProtocol;
			if (serving) registerWebSocketSubProtocols(serving, subProtocol);
			else registeredProtocolTokens(subProtocol);
		}
		return declareResumeMode();
	}
	// so an invalid token cannot leave the route marked started without its WebSocket handler
	if ((httpOptions as any).webSocket !== false) registeredProtocolTokens((httpOptions as any).subProtocol);
	scope.server.http(
		(request: any, nextHandler) =>
			request.isWebSocket ? undefined : http(request, nextHandler, resources, httpOptions, mountKey),
		{ after: 'authentication', ...(httpOptions as any) }
	);
	// set after http() so a failed registration leaves the route to the next application, and to false until ws()
	// returns so a failed ws() leaves no ports for a later application's tokens
	startedMounts.set(mountKey, false);
	declareResumeMode();
	if ((httpOptions as any).webSocket === false) return;
	scope.server.ws(
		async (ws, request: any, chainCompletion) => {
			connectionCount++;
			const incomingMessages = new BoundedEventQueue(UNREAD_MAX_FRAMES, PRE_VERDICT_MAX_BYTES);
			if (!addedMetrics) {
				addedMetrics = true;
				addAnalyticsListener(reportConnections);
			}
			// TODO: We should set a lower keep-alive ws.socket.setKeepAlive(600000);
			let hasError;
			(ws as any).on('error', (error) => {
				hasError = true;
				harperLogger.warn(errorForLog(error));
			});
			let deserializer;
			// the path extension's type once the route is known, which is before any message is decoded
			let extensionContentType: string | undefined;
			// undecoded until the verdict: a peer whose upgrade is refused reaches no deserializer
			let heldFrames: Buffer[] | undefined = [];
			const withinPreVerdictBudget = preVerdictBudget();
			let refused = false;
			const holdFrame = (body) => {
				if (withinPreVerdictBudget(body.length)) heldFrames?.push(body);
				else refuse(WEBSOCKET_MESSAGE_TOO_BIG, PRE_VERDICT_LIMIT_REASON);
			};
			const deliver = (body) => {
				if (!incomingMessages.canAccept(body.length)) {
					// before the close listeners: one that overflows the response would otherwise answer 1013, not 1009
					refused = true;
					try {
						// first: uWS runs the socket's close listeners inside the close that refuse() sends
						incomingMessages.close();
					} catch (error) {
						harperLogger.warn('A WebSocket close listener failed:', errorForLog(error));
					}
					refuse(WEBSOCKET_MESSAGE_TOO_BIG, UNREAD_LIMIT_REASON);
					return false;
				}
				let data;
				try {
					if (!deserializer)
						deserializer = getDeserializer(
							request.requestedContentType ?? extensionContentType ?? request.headers.asObject['content-type'],
							false
						);
					data = deserializer(body);
				} catch {
					refuse(WEBSOCKET_INVALID_PAYLOAD, UNDECODABLE_MESSAGE_REASON);
					// the error stays out of the log: a parser's message quotes the payload
					harperLogger.info('Closing WebSocket connection, a message could not be decoded');
					return false;
				}
				recordAction(body.length, 'bytes-received', request.handlerPath, 'message', 'ws');
				try {
					incomingMessages.deliver(data, body.length);
				} catch (error) {
					// runs inside the transport's callback, where a throw is uncaught
					harperLogger.error(errorForLog(error));
					// a listener may already have closed it for an overflow, which keeps its slow reader
					if (!refused && !closed) refuse(1011, closeReasonForError(error));
					return false;
				}
				return true;
			};
			let messageListener = holdFrame;
			const refuse = (code?: number, reason?: string) => {
				refused = true;
				heldFrames = undefined;
				onDrain();
				closeAndStopReading(ws, code, reason, messageListener);
				releaseResponse();
			};
			(ws as any).on('message', holdFrame);
			let iterator;
			let responseReleased = false;
			const releaseResponse = () => {
				if (responseReleased || !iterator) return;
				responseReleased = true;
				try {
					Promise.resolve(iterator.return?.()).catch(logIteratorReturnFailure);
				} catch (error) {
					logIteratorReturnFailure(error);
				}
			};
			const socket = (ws as any)._socket;
			let closed = false;
			let resolveDrain: (() => void) | undefined;
			const onDrain = () => {
				const resolve = resolveDrain;
				resolveDrain = undefined;
				socket?.off('drain', onDrain);
				resolve?.();
			};
			(ws as any).on('close', () => {
				closed = true;
				heldFrames = undefined;
				onDrain();
				connectionCount--;
				recordActionBinary(!hasError, 'connection', 'ws', 'disconnect');
				try {
					incomingMessages.endWhenRead();
				} catch (error) {
					harperLogger.warn('A WebSocket close listener failed:', errorForLog(error));
				} finally {
					releaseResponse();
					try {
						request._abort?.();
					} catch (error) {
						harperLogger.warn('Aborting a closed WebSocket request failed:', errorForLog(error));
					}
				}
			});
			// runs from the subscription's 'close', which must reach its other listeners
			const closeForOverflow = (error: SubscriptionOverflowError) => {
				if (refused || closed) return;
				// not refuse(): its drop after two seconds would end a slow reader before it reads the close
				refused = true;
				onDrain();
				(ws as any).removeListener('message', messageListener);
				try {
					recordActionBinary(true, METRIC.SUBSCRIPTION_OVERFLOW, 'ws');
				} catch (error) {
					harperLogger.warn(errorForLog(error));
				}
				try {
					ws.close(WS_TRY_AGAIN_LATER, toCloseReason(errorToString(error)));
				} catch (error) {
					harperLogger.warn(errorForLog(error));
				}
				releaseResponse();
			};
			try {
				await chainCompletion;
				// a shutdown can start the close before the verdict
				if (closed || refused || (ws as any).readyState > WEBSOCKET_OPEN) return;
				// before the route lookup: the same credential is a 401 over HTTP, so a rejected client
				// must not learn from the close code whether the resource exists
				assertNoDeferredCredentialRejection(request);
				const url = request.url.slice(1);
				const entry = resources.getMatch(url, 'ws');
				recordActionBinary(Boolean(entry), 'connection', 'ws', 'connect');
				if (!entry) {
					// TODO: Ideally we would like to have a 404 response before upgrading to WebSocket protocol, probably
					return refuse(1011, toCloseReason(`No resource was found to handle ${request.pathname}`));
				} else {
					request.handlerPath = entry.path;
					recordAction(
						(action) => ({
							count: action.count,
							total: connectionCount,
						}),
						'connections',
						request.handlerPath,
						'connect',
						'ws'
					);
					request.authorize = true;
					const resourceRequest = new RequestTarget(entry.relativeURL); // TODO: We don't want to have to remove the forward slash and then re-add it
					if (entry.params) Object.assign(resourceRequest, entry.params); // bind parameterised path segments
					resourceRequest.checkPermission = request.user?.role?.permission ?? {};
					const resource = entry.Resource;
					extensionContentType = pathExtensionContentType(resource, resourceRequest, request);
					const admittedFrames = heldFrames;
					heldFrames = undefined;
					messageListener = deliver;
					(ws as any).removeListener('message', holdFrame);
					(ws as any).on('message', deliver);
					for (const body of admittedFrames) if (!deliver(body)) return;
					const responseStream = await transaction(request, () => {
						return resource.connect(resourceRequest, incomingMessages, request);
					});
					iterator = responseStream[Symbol.asyncIterator]();
					if (closed || refused) {
						releaseResponse();
						return;
					}
					// the error a subscription closed with, which fails the connection
					const sourceFailure = () => {
						const closedWith = responseStream instanceof IterableEventQueue ? responseStream.closedWith : undefined;
						return closedWith instanceof Error && !(closedWith instanceof SubscriptionOverflowError)
							? closedWith
							: undefined;
					};
					// this loop can be waiting on 'drain' when the subscription overflows or fails, and would not read it again
					if (responseStream instanceof IterableEventQueue) {
						const onSourceClose = () => {
							const { closedWith } = responseStream;
							if (closedWith instanceof SubscriptionOverflowError) closeForOverflow(closedWith);
							else if (closedWith instanceof Error) onDrain();
						};
						if (responseStream.closed) onSourceClose();
						// ahead of the resource's own listeners, so one that throws cannot skip it
						else responseStream.prependOnceListener('close', onSourceClose);
					}

					while (!closed && !refused) {
						const result = await iterator.next();
						if (result.done || closed || refused) break;
						if (result.value instanceof Error) {
							if (result.value instanceof SubscriptionOverflowError) {
								closeForOverflow(result.value);
								break;
							}
							// the error a subscription ended with, also through a stream that forwards it; any other Error is a message
							if (closedAQueue(result.value)) throw result.value;
						}
						const messageBinary = await serializeMessage(result.value, request);
						if (closed || refused) break;
						ws.send(messageBinary as string | Buffer<ArrayBuffer>);
						// a send the transport dropped closed the connection, whenever its 'close' is emitted
						if (closed || socket?.closed) break;
						recordAction(messageBinary.length, 'bytes-sent', request.handlerPath, 'message', 'ws');
						// a failure during the send woke no waiter, so none is installed for it
						if (socket?.writableNeedDrain && !closed && !refused && !sourceFailure()) {
							await new Promise<void>((resolve) => {
								resolveDrain = resolve;
								socket.once('drain', onDrain);
							});
						}
					}
					// a data listener beside this loop can have taken the queue's error as its last value
					const failure = sourceFailure();
					if (failure && !closed && !refused) throw failure;
				}
			} catch (error) {
				let overflow = false;
				try {
					overflow = error instanceof SubscriptionOverflowError;
				} catch {
					// a resource can throw any object, and one whose reads throw is failed as an internal error
				}
				const statusCode = declaredStatus(error);
				if (overflow) closeForOverflow(error);
				else if (statusCode) {
					if (statusCode === 500) harperLogger.warn(errorForLog(error));
					else harperLogger.info(errorForLog(error));
				} else harperLogger.error(errorForLog(error));
				if (!refused && !closed)
					refuse(
						HTTP_TO_WEBSOCKET_CLOSE_CODES[statusCode] || // try to return a helpful code
							1011, // otherwise generic internal error
						closeReasonForError(error, statusCode)
					);
			}
			if (!refused && !closed) refuse();
		},
		{ after: 'authentication', ...(httpOptions as any) }
	);
	startedMounts.set(mountKey, httpOptions);
}
const WS_TRY_AGAIN_LATER = 1013;
const HTTP_TO_WEBSOCKET_CLOSE_CODES = {
	401: 3000,
	403: 3003,
};

/**
 * This parser is used to parse header values.
 *
 * It is used within this file for parsing the `Cache-Control` and `X-Replicate-To` headers.
 *
 * @param value
 */
export function parseHeaderValue(value: string) {
	return value
		.trim()
		.split(',')
		.map((part) => {
			let parsed;
			const components = part.trim().split(';');
			let component;
			while ((component = components.pop())) {
				if (component.includes('=')) {
					let [name, value] = component.trim().split('=');
					name = name.trim();
					if (value) value = value.trim();
					parsed = {
						name: name.toLowerCase(),
						value,
						next: parsed,
					};
				} else {
					parsed = {
						name: component.toLowerCase(),
						next: parsed,
					};
				}
			}
			return parsed;
		});
}
