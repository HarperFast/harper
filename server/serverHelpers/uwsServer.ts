/**
 * uWebSockets HTTP server adapter (#914).
 *
 * Creates a non-SSL uWS App — on a Unix domain socket (`socketPath`) or a TCP port (`port`) —
 * and bridges each request through Harper's existing pipeline: it builds a {@link UwsRequest}
 * (same duck-typed shape as BunRequest), invokes the supplied `handler` (i.e. `httpChain[port]`),
 * and serializes the returned Harper response descriptor back onto the uWS HttpResponse.
 * Streaming/SSE bodies are written incrementally with backpressure; a WebSocket `wsHandler`
 * (when supplied) accepts upgrades via native app.ws() bridged through {@link UwsWebSocket}.
 *
 * Two topologies, chosen in http.ts:
 *  - the per-worker UDS mirror (http.domainSocketServer, default uws) — TLS/mTLS/HTTP-2 terminated by
 *    symphony upstream, so this server never touches certs.
 *  - HARPER_UWS_HTTP: a direct plaintext TCP HTTP port (real peer IP from the socket).
 *
 * uWS is part of Harper's native addon (native/), which npm installs from an optional platform package;
 * {@link uwsUsable} keeps HTTP on Node's server where it does not load.
 */
import { STATUS_CODES, validateHeaderName, validateHeaderValue } from 'node:http';
import { EventEmitter } from 'node:events';
import { isUint8Array } from 'node:util/types';
import { workerData } from 'node:worker_threads';
import { UwsRequest, UwsRequestBody } from './Request.ts';
import { Headers } from './Headers.ts';
import { formatPeerAddress } from './peerAddress.ts';
import { connectionFromProxyHeader, type ProxiedConnection } from './proxyProtocol.ts';
import { offeredProtocols, selectProtocol } from './webSocketProtocol.ts';
import { when } from '../../utility/when.ts';
import { ClientError } from '../../utility/errors/hdbError.ts';
import { errorToString, errorForLog, trace, warn, error as logError } from '../../utility/logging/harper_logger.ts';
import { loadAddon } from '../../native/lib/addon.ts';

type UwsApp = any;
type UwsResponse = any;
type UwsRequestRaw = any;

export interface UwsServerOptions {
	/** Bind a Unix domain socket at this path (the symphony-fronted topology). */
	socketPath?: string;
	/** Bind a TCP port instead of a UDS (plaintext HTTP, e.g. the main http port). */
	port?: number;
	/** Optional host/interface for the TCP bind (defaults to all interfaces). */
	host?: string;
	secure?: boolean;
	/** httpChain[port]-style handler: (request) => Harper response descriptor (or undefined). */
	handler: (request: UwsRequest) => Promise<HarperResponse | undefined> | HarperResponse | undefined;
	/**
	 * Coarse socket-level ceiling on request-body bytes (default 100 MiB, matching ws maxPayload). The
	 * real per-request limit is enforced downstream by streamToBuffer (HTTP_MAXREQUESTBODYSIZE); this
	 * is only a coarse ceiling.
	 */
	maxBodyBytes?: number;
	/**
	 * How long, in ms, an upload may stay paused for a consumer that has stopped reading before the
	 * connection closes; 0 waits indefinitely, as Node's requestTimeout of 0 does. uWS's idle timeout
	 * is off while a socket is paused.
	 */
	uploadStallTimeout?: number;
	/** Max WebSocket frame payload; falls back to maxBodyBytes when unset. */
	wsMaxPayload?: number;
	/**
	 * Read a PROXY protocol header at each connection's start, and take the client's address, TLS facts and
	 * certificate from it as the Node mirror does. Only for a listener no one but the fronting proxy reaches.
	 */
	proxyProtocol?: boolean;
	/** The port's mTLS configuration, which `request.mtlsConfig` reports as on the Node mirror. */
	mtlsConfig?: any;
	/**
	 * Node's http.Server timeouts in ms, which uWS then applies as Node does (native/lib/uws.ts AppOptions);
	 * unset, uWS keeps its own deadlines.
	 */
	keepAliveTimeout?: number;
	headersTimeout?: number;
	requestTimeout?: number;
	/**
	 * Optional WebSocket handler. When provided, uWS accepts upgrades on this app/port and calls this
	 * with a ws-library-shaped {@link UwsWebSocket} adapter plus the captured upgrade request, so
	 * Harper's existing websocket chain (auth + listeners) runs unchanged.
	 */
	wsHandler?: (ws: UwsWebSocket, upgrade: UwsUpgrade) => void;
	/** The subprotocols handlers on this port registered; read at each handshake, so later registrations apply. */
	wsProtocols?: ReadonlySet<string>;
}

export interface UwsUpgrade {
	url: string;
	headers: Record<string, string | string[]>;
	/** The client's address: undefined on a mirror connection that sent no PROXY header */
	ip: string | undefined;
	/** The client a PROXY header declared, with `proxyProtocol` */
	socket?: ProxiedConnection;
	/** The answered subprotocol, when a handler on the port registered it. */
	protocol?: string;
	answeredProtocol: string;
	adapter?: UwsWebSocket;
}

export interface HarperResponse {
	status?: number;
	headers?: Headers | Record<string, string | string[]>;
	body?: string | Buffer | Uint8Array | Iterable<any> | AsyncIterable<any> | { pipe?: any } | null;
	handlesHeaders?: boolean;
	wasCacheMiss?: boolean;
	/** The length of a stream body, which is then sent with this Content-Length instead of chunked. */
	contentLength?: number;
}

const METHOD_NAMES = new Map(
	['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'connect', 'trace', 'query'].map((method) => [
		method,
		method.toUpperCase(),
	])
);

/**
 * A common header name as a constant, so keying the header object skips interning uWS's fresh copy of
 * it. A switch measured faster than both that interning and a Map lookup.
 */
function headerName(name: string): string {
	switch (name) {
		case 'accept':
			return 'accept';
		case 'accept-encoding':
			return 'accept-encoding';
		case 'accept-language':
			return 'accept-language';
		case 'authorization':
			return 'authorization';
		case 'cache-control':
			return 'cache-control';
		case 'connection':
			return 'connection';
		case 'content-length':
			return 'content-length';
		case 'content-type':
			return 'content-type';
		case 'cookie':
			return 'cookie';
		case 'host':
			return 'host';
		case 'if-modified-since':
			return 'if-modified-since';
		case 'if-none-match':
			return 'if-none-match';
		case 'origin':
			return 'origin';
		case 'referer':
			return 'referer';
		case 'user-agent':
			return 'user-agent';
		case 'x-forwarded-for':
			return 'x-forwarded-for';
		case 'x-forwarded-proto':
			return 'x-forwarded-proto';
	}
	return name;
}

function addHeader(headers: Record<string, string | string[]>, name: string, value: string): void {
	const existing = headers[name];
	if (typeof existing === 'string') headers[name] = [existing, value];
	else if (Array.isArray(existing)) existing.push(value);
	else headers[name] = value;
}

/**
 * The headers of a route's `"name\0value\0name\0value"` block. uWS answers 400 to a field value holding a
 * byte below 0x20 other than tab, and field names are tokens, so a NUL only ever separates fields.
 */
function parseHeaderBlock(block: string): Record<string, string | string[]> {
	const headers: Record<string, string | string[]> = {};
	let start = 0;
	while (start < block.length) {
		const nameEnd = block.indexOf('\0', start);
		if (nameEnd === -1) break;
		let valueEnd = block.indexOf('\0', nameEnd + 1);
		if (valueEnd === -1) valueEnd = block.length;
		addHeader(headers, headerName(block.slice(start, nameEnd)), block.slice(nameEnd + 1, valueEnd));
		start = valueEnd + 1;
	}
	return headers;
}

function methodName(method: string): string {
	switch (method) {
		case 'GET':
			return 'GET';
		case 'POST':
			return 'POST';
		case 'PUT':
			return 'PUT';
		case 'DELETE':
			return 'DELETE';
		case 'PATCH':
			return 'PATCH';
		case 'HEAD':
			return 'HEAD';
		case 'OPTIONS':
			return 'OPTIONS';
		case 'QUERY':
			return 'QUERY';
	}
	return METHOD_NAMES.get(method.toLowerCase()) ?? method.toUpperCase();
}

/**
 * Whether a request has no body: a method that carries none, matched case-sensitively, whose headers do not
 * declare one anyway (uWS frames a body by its headers, as Node does). Any other request gets a body stream,
 * which uWS ends at once when no body arrives.
 */
function isBodyless(method: string, headers: Record<string, string | string[]>): boolean {
	const length = headers['content-length'];
	if (headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0')) return false;
	return isBodylessMethod(method);
}

function isBodylessMethod(method: string): boolean {
	switch (method) {
		case 'GET':
		case 'HEAD':
		case 'OPTIONS':
		case 'CONNECT':
		case 'TRACE':
			return true;
	}
	return false;
}

const MAX_TIMER_DELAY = 2 ** 31 - 1;

/** Whether a Connection field's value lists the `close` option, as uWS reads a request's. */
function listsClose(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(listsClose);
	return typeof value === 'string' && /(?:^|,)[ \t]*close[ \t]*(?:,|$)/i.test(value);
}

export interface UwsServer {
	app: UwsApp;
	/** Closes every connection at once. */
	close: () => void;
	/**
	 * Stops accepting connections and calls `done` once no response is in flight, closing the
	 * connections of those still in flight after `backstopMs`.
	 */
	drain: (done: () => void, backstopMs?: number) => void;
}

// closeServers forces a Node server's connections after 100 rounds of 25 ms
const DRAIN_BACKSTOP_MS = 2_500;

const usable = new Map<() => unknown, boolean>();

function loadUws(): unknown {
	const { uws } = loadAddon() as { uws?: Record<string, unknown> };
	if (typeof uws?.appCreate !== 'function') throw new Error("Harper's native addon has no uWS part");
	return uws;
}

/**
 * Whether this thread can serve HTTP through uWS: whether the uWS part of Harper's native addon loads.
 * Where it does not, listeners stay on Node's server; every worker decides for itself, and the first
 * worker says why.
 */
export function uwsUsable(load: () => unknown = loadUws): boolean {
	let result = usable.get(load);
	if (result === undefined) {
		try {
			load();
			result = true;
		} catch (error) {
			result = false;
			((workerData?.workerIndex ?? 0) === 0 ? warn : trace)(
				`The uWS HTTP server cannot load, so Node's HTTP server serves instead: ${(error as Error).message}. To stop trying uWS, unset HARPER_UWS_HTTP, or set http.domainSocketServer to node for Unix domain sockets.`
			);
		}
		usable.set(load, result);
	}
	return result;
}

/** Makes {@link uwsUsable} answer `result` for the addon, or, with no argument, check again on next use. */
export function setUwsUsableForTests(result?: boolean): void {
	if (result === undefined) usable.delete(loadUws);
	else usable.set(loadUws, result);
}

/** Ends the request's hold on the drain list, and drops a body no one has started reading. */
type Release = () => void;

export async function createUwsServer(options: UwsServerOptions): Promise<UwsServer> {
	const uWS = await import('../../native/lib/uws.ts');
	const {
		socketPath,
		port,
		host,
		secure = false,
		handler,
		wsHandler,
		wsMaxPayload,
		wsProtocols = new Set<string>(),
		maxBodyBytes = 100 * 1024 * 1024,
		proxyProtocol = false,
		mtlsConfig,
		keepAliveTimeout,
		headersTimeout,
		requestTimeout,
	} = options;
	// `??`, not a destructuring default: a YAML key with no value arrives as null; a delay past the
	// timer ceiling would fire after 1 ms
	const stallOption = options.uploadStallTimeout ?? 120_000;
	if (!Number.isSafeInteger(stallOption) || stallOption < 0) {
		throw new TypeError(
			`The server timeout must be a non-negative integer of milliseconds, not ${String(stallOption)}`
		);
	}
	const uploadStallTimeout = Math.min(stallOption, MAX_TIMER_DELAY);
	const app: UwsApp = uWS.App({ proxyProtocol, keepAliveTimeout, headersTimeout, requestTimeout });
	let listenSocket: object | undefined;
	// Worker shutdown: responses in flight finish and close their connections, as closeServers lets a
	// Node server's do. Connections left idle close with the worker.
	type InFlight = { res: UwsResponse | undefined; prev: InFlight | null; next: InFlight | null };
	const inFlight: InFlight = { res: undefined, prev: null, next: null };
	inFlight.prev = inFlight.next = inFlight;
	let inFlightCount = 0;
	let draining = false;
	let onDrained: (() => void)[] | undefined;
	let drainBackstop: ReturnType<typeof setTimeout> | undefined;
	const isDraining = () => draining;
	const finishDrain = () => {
		if (!onDrained || inFlightCount > 0) return;
		const callbacks = onDrained;
		onDrained = undefined;
		clearTimeout(drainBackstop);
		drainBackstop = undefined;
		for (const done of callbacks) done();
	};

	// Accept WebSocket upgrades on this app/port when a ws handler is supplied. Registered before the
	// HTTP route so uWS routes upgrade requests here; other requests reach the route below.
	if (wsHandler)
		registerWsBehavior(app, wsHandler, wsMaxPayload ?? maxBodyBytes, isDraining, proxyProtocol, wsProtocols);

	// Unlike uWS's HttpRequest, the route's arguments stay valid after this call returns.
	const onRequest = (
		res: UwsResponse,
		rawMethod: string,
		path: string,
		query: string | undefined,
		headerBlock: string,
		remoteAddress: ArrayBuffer | undefined
	) => {
		if (draining) {
			// as closeServers answers a request on a Node connection that was idle when it closed
			respondWithoutBody(res, '408 Request Timeout', true);
			return;
		}
		// linked once onAborted is set, so the backstop's close settles it; the callback waits a turn
		const entry: InFlight = { res, prev: null, next: null };
		const settle = () => {
			const { prev, next } = entry;
			if (!prev) return;
			prev.next = next;
			next!.prev = prev;
			entry.prev = entry.next = null;
			if (--inFlightCount === 0 && onDrained) setImmediate(finishDrain);
		};
		let socket: ProxiedConnection | undefined;
		if (proxyProtocol) {
			socket = connectionOf(res);
			if (!socket) return;
		}
		const url = query ? path + '?' + query : path;
		const headers = parseHeaderBlock(headerBlock);
		const method = methodName(rawMethod);
		// the peer address, asked for on a TCP listener, where it is the client's
		const ip = remoteAddress === undefined ? undefined : peerAddressText(remoteAddress);
		const body = isBodyless(rawMethod, headers) ? undefined : new UwsRequestBody();
		const request = new UwsRequest({ method, url, headers, secure, body, ip, socket, mtlsConfig, response: res });

		let bodyDrainTimeout: ReturnType<typeof setTimeout> | undefined;
		let finishRejectedResponse: (() => void) | undefined;
		let tearDownBody: ((error?: Error) => void) | undefined;
		// uWS retires the response handle once the response completes or aborts; a handle whose request
		// body is still arriving keeps pausing and resuming that read until the body ends (`reading`)
		let responseLive = true;
		let reading = true;
		let release: Release = () => settle();
		res.onAborted(() => {
			settle();
			responseLive = false;
			reading = false;
			clearTimeout(bodyDrainTimeout);
			finishRejectedResponse = undefined;
			tearDownBody?.(new Error('request aborted'));
			request._abort();
		});
		entry.prev = inFlight.prev;
		entry.next = inFlight;
		inFlight.prev!.next = entry;
		inFlight.prev = entry;
		inFlightCount++;
		// A second handler response is invalid in uWS. The deferred 413 end instead uses its
		// own finisher, which native onAborted invalidates independently of handler cancellation.
		let responseCompleted = false;

		if (body) {
			// Stream the body: dispatch immediately with a push-based Readable and feed each chunk in as it
			// arrives, so consumers (streamToBuffer, streaming deserializers) don't wait on — or hold — the
			// whole body. streamToBuffer owns concatenation and the configurable per-request size limit;
			// maxBodyBytes is only the coarse ceiling below. While the consumer is behind, the socket
			// stops reading, so an upload holds the stream's buffer and one socket read, not the body.
			let total = 0;
			let ended = false;
			let paused = false;
			// pause() stops only reading, and without receive deadlines (HARPER_UWS_HTTP) uWS times nothing
			// while the app holds the read, so a consumer that stops reading is bounded here
			let stallTimer: ReturnType<typeof setTimeout> | undefined;
			const resumeUpload = () => {
				if (!paused) return;
				paused = false;
				clearTimeout(stallTimer);
				if (reading) res.resume();
			};
			const closeStalledUpload = () => {
				if (!paused || !reading) return;
				reading = false;
				res.close();
				settle();
			};
			body.onRead = resumeUpload;
			// A body no one has started reading is dropped with the response, as Node dumps one; a consumer
			// already reading keeps receiving it, paused while it is behind, unless the reply closes the
			// connection.
			release = () => {
				// even a body that has all arrived, which a teardown leaves to the reader it may have
				if (body.readableFlowing === null && !body.readableDidRead) {
					resumeUpload();
					discardBody();
				}
				responseLive = false;
				settle();
			};
			// Only surface a teardown as a stream 'error' when a consumer is listening; destroying with an
			// error and no 'error' listener would throw. An unconsumed body just gets its chunks released.
			const discardBody = (error?: Error) => {
				if (body.destroyed) return;
				ended = true;
				body.destroy(error && body.listenerCount('error') > 0 ? error : undefined);
				body.removeAllListeners('data');
				while (body.readableLength) body.read(Math.min(body.readableLength, body.readableHighWaterMark));
			};
			tearDownBody = (error?: Error) => {
				clearTimeout(stallTimer);
				if (!ended) discardBody(error);
			};
			res.onData((chunk: ArrayBuffer, isLast: boolean, aborted?: boolean) => {
				// the connection closed before the body ended, after the response (onAborted reports it before)
				if (aborted) {
					reading = false;
					tearDownBody?.(new Error('request aborted'));
					return;
				}
				if (ended || body.destroyed) {
					if (isLast) finishRejectedResponse?.();
					return;
				}
				total += chunk.byteLength;
				if (total > maxBodyBytes) {
					const error = new ClientError(`Request body exceeds ${maxBodyBytes} bytes`, 413);
					// Only send 413 if nothing has been written yet: the handler may have already responded
					// (or streamed) without consuming the body, and writing to that completed response aborts.
					const responseUnderWay = responseCompleted;
					resumeUpload();
					if (!request.isAborted && !responseCompleted) {
						responseCompleted = true;
						request.endEarlyHints();
						res.cork(() => {
							res.writeStatus('413 Payload Too Large');
							if (!isLast && listsClose(headers.connection)) {
								res.writeHeader('Connection', 'close');
								res.writeHeader('content-type', 'text/plain');
								res.write(errorToString(error));
								finishRejectedResponse = () => {
									if (!finishRejectedResponse) return;
									finishRejectedResponse = undefined;
									clearTimeout(bodyDrainTimeout);
									responseLive = false;
									res.cork(() => res.end());
									settle();
								};
								bodyDrainTimeout = setTimeout(finishRejectedResponse, 1_000);
								bodyDrainTimeout.unref();
							} else {
								responseLive = false;
								res.end(undefined, draining);
								settle();
							}
						});
					}
					tearDownBody(error);
					request._abort();
					// a streamed response has already sent its head, so the connection ends instead of a 413
					if (responseUnderWay && responseLive) {
						responseLive = false;
						res.close();
						settle();
					}
					return;
				}
				let wantsMore: boolean;
				try {
					// each chunk is an ArrayBuffer of its own that stays intact, so the Buffer can share it
					wantsMore = body.push(Buffer.from(chunk));
					if (isLast) {
						ended = true;
						body.push(null);
					}
				} catch (error) {
					// A listener threw inside push(): the body fails and a pending response is answered. One
					// that throws on a later, buffered delivery escapes, as from Node's IncomingMessage.
					clearTimeout(stallTimer);
					discardBody(error as Error);
					// a response already under way may be waiting on this body, so its connection closes
					if (responseCompleted) closeIfLive(res);
					else onError(error);
					return;
				}
				// reading again, so the client leaving is seen; uWS times no read once the body has ended
				if (isLast) {
					resumeUpload();
					reading = false;
				} else if (!wantsMore && !paused) {
					paused = true;
					res.pause();
					if (uploadStallTimeout > 0) {
						stallTimer = setTimeout(closeStalledUpload, uploadStallTimeout);
						stallTimer.unref();
					}
				}
			});
		}

		const onError = (error: unknown) => {
			if (request.isAborted || responseCompleted) return;
			responseCompleted = true;
			request.endEarlyHints();
			respondWithError(res, method, release, error, draining);
		};
		let handled: ReturnType<typeof handler>;
		try {
			handled = handler(request);
		} catch (error) {
			return onError(error);
		}
		// when() keeps a synchronously-returning handler synchronous (no extra microtask/promise).
		when(
			handled,
			(response) => {
				if (request.isAborted || responseCompleted) {
					// the stream may hold a subscription or file open, and nothing else will read or end it
					discardSource(response?.body);
					return;
				}
				responseCompleted = true;
				request.endEarlyHints();
				try {
					writeResponse(res, response, request, method, release, draining, isDraining);
				} catch (error) {
					// the response may be part-written, so closing the connection is all that is safe
					logError(errorForLog(error));
					release();
					closeIfLive(res);
				}
			},
			onError
		);
	};

	// uWS fires onData(len=0, isLast=true) for a bodyless request, so a method given a body stream
	// (any but the known-bodyless ones, QUERY included) can't stall the connection.
	app.route('any', '/*', onRequest, { headerBlock: true, remoteAddress: port != null });

	await new Promise<void>((resolve, reject) => {
		let settled = false;
		// Backstop against the native listen callback never firing at all — without it, a stuck
		// bind is indistinguishable from a slow one, and nothing here ever rejects.
		const bindTimeout = setTimeout(() => {
			if (settled) return;
			settled = true;
			reject(
				new Error(`uWS timed out waiting to bind ${host ?? ''}:${port ?? socketPath} (listen callback never fired)`)
			);
		}, 30_000);
		const onListen = (socket: object | false) => {
			if (settled) return;
			settled = true;
			clearTimeout(bindTimeout);
			listenSocket = socket || undefined;
			if (socket) resolve();
			else reject(new Error(`uWS failed to bind ${host ?? ''}:${port ?? socketPath}`));
		};
		// uWS shares the port across workers (SO_REUSEPORT) by default, matching the Node reusePort path.
		if (port != null) {
			if (host) app.listen(host, port, onListen);
			else app.listen(port, onListen);
		} else {
			app.listen_unix(onListen, socketPath!);
		}
	}).catch((error) => {
		app.close();
		throw error;
	});

	return {
		app,
		close: () => app.close(),
		drain(done, backstopMs = DRAIN_BACKSTOP_MS) {
			if (!draining) {
				draining = true;
				if (listenSocket) uWS.us_listen_socket_close(listenSocket);
			}
			(onDrained ??= []).push(done);
			if (!drainBackstop) {
				drainBackstop = setTimeout(() => {
					// copied first: each close runs its onAborted, which unlinks its entry
					const stuck: UwsResponse[] = [];
					for (let e = inFlight.next!; e !== inFlight; e = e.next!) stuck.push(e.res!);
					// an abort listener can complete another of them first
					for (const res of stuck) closeIfLive(res);
					finishDrain();
				}, backstopMs);
				drainBackstop.unref();
			}
			setImmediate(finishDrain);
		},
	};
}

function respondWithError(
	res: UwsResponse,
	method: string,
	release: Release,
	error: any,
	closeConnection = false
): void {
	release();
	let head: string;
	try {
		head = statusLine((error && error.statusCode) || 500);
	} catch {
		head = statusLine(500);
	}
	// the same renderer as the Node and Bun terminal handlers: the class name is the
	// error code a client branches on, and it must not depend on the runtime
	if (method === 'HEAD') respondWithoutBody(res, head + '\r\ncontent-type: text/plain', closeConnection);
	else res.respond(head + '\r\ncontent-type: text/plain', errorToString(error), closeConnection);
}

// uWS's end() writes Content-Length: 0 for an empty body, where Node writes none on a response that has
// no body and passes through one the handler set (a HEAD's is the length a GET would have)
function respondWithoutBody(res: UwsResponse, head: string | Buffer, closeConnection: boolean): void {
	res.cork(() => {
		res.writeStatus(head);
		res.endWithoutBody(undefined, closeConnection);
	});
}

const statusLines: string[] = [];
const NON_ASCII = /[\x80-\xff]/;

/**
 * The status as uWS's writeStatus takes it, coerced and range-checked as Node's writeHead does. Some
 * reverse-proxy parsers reject an empty reason phrase, so a code Node doesn't know gets "Unknown".
 */
function statusLine(status: unknown): string {
	const code = (status as number) | 0;
	if (code < 100 || code > 999) {
		throw Object.assign(new RangeError(`Invalid status code: ${status}`), { code: 'ERR_HTTP_INVALID_STATUS_CODE' });
	}
	return (statusLines[code] ??= `${code} ${STATUS_CODES[code] ?? 'Unknown'}`);
}

function headerLine(head: string, name: string, value: unknown): string {
	// converted once, so the string that is checked is the string that is written
	const text = value === undefined ? value : String(value);
	validateHeaderValue(name, text as string);
	return head + '\r\n' + name + ': ' + text;
}

let headClosesConnection = false;

/**
 * The status line and header lines for uWS's writeStatus, checked as Node's writeHead checks them, so a
 * header Node would reject throws before anything is written. uWS frames the body itself, so
 * Content-Length and Transfer-Encoding are left out, except a Content-Length on a response without a
 * body (HEAD, 204, 304), which Node passes through; characters 0x80–0xff go out as the single
 * bytes Node writes rather than as UTF-8. uWS does not read the head it is given, so a Connection field
 * that lists close is left out too and reported in {@link headClosesConnection}, for uWS to write and
 * act on.
 */
function renderHead(status: unknown, headers: Headers, bodyless: boolean): string | Buffer {
	let head = statusLine(status);
	headClosesConnection = false;
	// WHATWG Headers comma-join Set-Cookie on iteration, which merges multiple cookies into one and
	// corrupts values containing commas (e.g. `expires=` dates). Emit them individually via
	// getSetCookie() and skip the joined entry from the main loop. A Harper Headers has no
	// getSetCookie(); it stores multiple cookies as an array, handled by the Array.isArray branch.
	const setCookies =
		typeof (headers as any).getSetCookie === 'function' ? ((headers as any).getSetCookie() as string[]) : null;
	for (const [name, value] of headers) {
		if (value == null) continue;
		// toLowerCase() never shortens a string and only lengthens one with non-ASCII, so other lengths cannot match
		const length = (name as string).length;
		if (length === 14 && (name as string).toLowerCase() === 'content-length') {
			if (bodyless) {
				if (Array.isArray(value)) for (const element of value) head = headerLine(head, name, element);
				else head = headerLine(head, name, value);
				continue;
			}
			if (Array.isArray(value)) for (const element of value) validateHeaderValue(name, element);
			else validateHeaderValue(name, value);
			continue;
		}
		if (length === 17 && (name as string).toLowerCase() === 'transfer-encoding') {
			// uWS writes the framing itself, but a value Node would refuse is still refused
			if (Array.isArray(value)) for (const element of value) validateHeaderValue(name, element);
			else validateHeaderValue(name, value);
			continue;
		}
		if (length === 10) {
			const lowerName = (name as string).toLowerCase();
			if (setCookies && lowerName === 'set-cookie') continue;
			if (lowerName === 'connection' && listsClose(value)) {
				if (Array.isArray(value)) for (const element of value) validateHeaderValue(name, element);
				else validateHeaderValue(name, value);
				headClosesConnection = true;
				continue;
			}
		}
		validateHeaderName(name);
		if (Array.isArray(value)) for (const element of value) head = headerLine(head, name, element);
		else head = headerLine(head, name, value);
	}
	if (setCookies) for (const cookie of setCookies) head = headerLine(head, 'set-cookie', cookie);
	return NON_ASCII.test(head) ? Buffer.from(head, 'latin1') : head;
}

function writeResponse(
	res: UwsResponse,
	response: HarperResponse | undefined,
	request: UwsRequest,
	method: string,
	release: Release,
	closing: boolean,
	isClosing: () => boolean
): void {
	if (!response) {
		release();
		if (method === 'HEAD') respondWithoutBody(res, '404 Not Found', closing);
		else res.respond('404 Not Found', 'Not found\n', closing);
		return;
	}
	const status = response.status || 200;
	const code = (status as number) | 0;
	// Node's ServerResponse sends no body for these whatever the handler returns; uWS has no such guard
	const bodyless = method === 'HEAD' || code === 204 || code === 304;
	let body = response.body;
	if (bodyless && body != null) {
		discardSource(body);
		body = null;
	}

	// Normalize headers to something iterable with .get. Keep an existing Headers-like object
	// (Harper or WHATWG) as-is — converting a WHATWG Headers via `new Headers()` would comma-join
	// Set-Cookie on iteration before renderHead can split it back out via getSetCookie(). Only
	// plain objects get wrapped.
	const rawHeaders = response.headers as any;
	const headers =
		rawHeaders && typeof rawHeaders.get === 'function' && rawHeaders[Symbol.iterator]
			? (rawHeaders as Headers)
			: new Headers(rawHeaders);
	const streaming = body != null && typeof (body as any).pipe === 'function';
	let head: string | Buffer;
	try {
		head = renderHead(status, headers, bodyless);
	} catch (error) {
		discardSource(body);
		// the request was already recorded with the handler's status, so this is where the 500 shows
		logError(errorForLog(error));
		return respondWithError(res, method, release, error, closing);
	}
	const closeConnection = headClosesConnection || closing;
	if (!streaming) {
		release();
		try {
			if (bodyless) respondWithoutBody(res, head, closeConnection);
			else res.respond(head, (body ?? undefined) as any, closeConnection);
		} catch (error) {
			// thrown before anything was written: a body type uWS cannot send
			logError(errorForLog(error));
			respondWithError(res, method, release, error, closing);
		}
		return;
	}
	const isSse = String(headers.get('content-type') ?? '').includes('text/event-stream');
	streamResponse(
		res,
		head,
		closeConnection,
		isClosing,
		isSse,
		body as any,
		request.signal,
		release,
		response.contentLength
	);
}

function discardSource(body: unknown): void {
	if (body == null || typeof (body as any).pipe !== 'function' || typeof (body as any).on !== 'function') return;
	// nothing reads this source, so a later failure would otherwise throw
	(body as any).on('error', ignoreError);
	destroyQuietly(body);
}

function destroyQuietly(source: { destroy?: Function }): void {
	try {
		source.destroy?.();
	} catch (error) {
		warn(errorForLog(error));
	}
}

function ignoreError(): void {}

function closeIfLive(res: UwsResponse): void {
	try {
		res.close();
	} catch {
		// already complete: uWS retired the handle
	}
}

/**
 * Stream a Node Readable to the uWS response with backpressure. uWS only flushes the status/headers
 * on the first body write, so for text/event-stream (SSE) — where the client must see the stream
 * open before any event — we emit a spec-valid comment line to force the flush. Client disconnect
 * (via `signal`) destroys the source and stops writing (writing to an aborted uWS response is
 * invalid).
 *
 * The response is completed only when the source ends cleanly. A source that errors, or closes
 * without ending, aborts the connection instead: `res.end()` would write the chunked terminator and
 * hand the client a truncated body as a complete response. With a `totalSize` the body goes out with
 * that Content-Length (tryEnd), and a source that ends short of it, or runs past it, aborts the
 * connection too.
 */
function streamResponse(
	res: UwsResponse,
	head: string | Buffer,
	closeConnection: boolean,
	isClosing: () => boolean,
	isSse: boolean,
	source: {
		on: Function;
		once: Function;
		pause: Function;
		resume: Function;
		destroy?: Function;
		destroyed?: boolean;
		errored?: Error | null;
		readableEnded?: boolean;
	},
	signal: AbortSignal | undefined,
	release: Release,
	totalSize?: number
): void {
	const sized = totalSize !== undefined && totalSize > 0;
	let finished = false;
	const finish = (cleanly: boolean) => {
		if (finished) return;
		finished = true;
		signal?.removeEventListener('abort', onAbort);
		release();
		if (!cleanly) {
			destroyQuietly(source);
			// runs onAborted, so `finished` has to be set by now; tryEnd may have retired the handle already
			closeIfLive(res);
		} else if (!sized) {
			// a stream that began before a worker shutdown still closes its connection once it ends
			res.cork(() => res.end(undefined, closeConnection || isClosing()));
		}
	};
	const fail = (error?: Error | null) => {
		if (finished) return;
		if (error) warn(errorForLog(error));
		finish(false);
	};
	function onAbort() {
		if (finished) return;
		finished = true;
		destroyQuietly(source);
	}
	// Attached before anything can return: destroy(error) emits on a later tick, and an 'error' with
	// no listener is thrown. Not once(), because a source may emit more than one.
	source.on('error', fail);
	if (signal?.aborted) return onAbort();
	// the handler resolves asynchronously, so a source can be destroyed, and its 'close' already
	// emitted, before this gets to listen for it
	if (source.destroyed) return fail(source.errored);
	signal?.addEventListener('abort', onAbort, { once: true });

	res.cork(() => {
		res.writeStatus(head);
		if (closeConnection) res.writeHeader('Connection', 'close');
		// SSE comment: flushes headers immediately, ignored by clients (a sized body has no room for it)
		if (isSse && !sized) res.write(':\n\n');
	});
	if (sized) streamSized(res, source, totalSize, release, () => finished, finish, fail);
	else {
		// uWS calls this once the socket takes queued output again; the source pauses below until it does
		res.onWritable(() => {
			if (finished) return true;
			try {
				source.resume();
			} catch (error) {
				fail(error);
			}
			return true;
		});
		source.on('data', (chunk: Buffer) => {
			if (finished) return;
			try {
				let ok = true;
				res.cork(() => {
					ok = res.write(chunk);
				});
				if (!ok) source.pause();
			} catch (error) {
				fail(error);
			}
		});
		source.once('end', () => finish(true));
	}
	// a paused source can end, and then close, while its last chunk still waits for the socket
	source.once('close', () => {
		if (!source.readableEnded) fail();
	});
}

/**
 * The body of a response whose head declared `totalSize` (tryEnd frames it with that Content-Length).
 * tryEnd retires the response once it has taken the last byte, so that is where the response is done;
 * a source that ends short of the total, or runs past it, fails it.
 */
function streamSized(
	res: UwsResponse,
	source: { on: Function; once: Function; pause: Function; resume: Function; readableEnded?: boolean },
	totalSize: number,
	release: Release,
	isFinished: () => boolean,
	finish: (cleanly: boolean) => void,
	fail: (error?: Error | null) => void
): void {
	// the part of a chunk tryEnd has not taken yet, and the body offset it starts at
	let unsent: Buffer | undefined;
	let unsentOffset = 0;
	/** Offers `chunk`, starting at body offset `offset`, to tryEnd; returns whether it all went. */
	const send = (chunk: Buffer, offset: number): boolean => {
		let taken = false;
		let complete = false;
		res.cork(() => {
			[taken, complete] = res.tryEnd(chunk, totalSize);
		});
		if (complete) {
			unsent = undefined;
			finish(true);
			return true;
		}
		if (taken) {
			unsent = undefined;
			return true;
		}
		unsent = chunk;
		unsentOffset = offset;
		return false;
	};
	res.onWritable((offset: number) => {
		if (isFinished()) return true;
		try {
			if (unsent && !send(unsent.subarray(offset - unsentOffset), offset)) return true;
			if (isFinished()) return true;
			if (source.readableEnded) fail(new Error(`Response body ended short of its Content-Length of ${totalSize}`));
			else source.resume();
		} catch (error) {
			fail(error);
		}
		return true;
	});
	source.on('data', (chunk: Buffer) => {
		if (isFinished()) return;
		try {
			const offset = res.getWriteOffset();
			// tryEnd refuses a chunk past the total, as the client would a body past its Content-Length
			if (offset + chunk.length > totalSize) {
				return fail(new Error(`Response body is longer than its Content-Length of ${totalSize}`));
			}
			if (!send(chunk, offset)) source.pause();
		} catch (error) {
			fail(error);
		}
	});
	source.once('end', () => {
		// still waiting for the socket to take the last chunk, which onWritable then settles
		if (unsent || isFinished()) return;
		fail(new Error(`Response body ended short of its Content-Length of ${totalSize}`));
	});
}

// This thread's previous peer, so a keep-alive client's requests share one address string.
const lastPeer = new Uint8Array(16);
let lastPeerLength = -1;
let lastPeerText = '';

/** The peer's address bytes as Node's `socket.remoteAddress` would give them (see {@link formatPeerAddress}). */
function peerAddressText(address: ArrayBuffer): string {
	const bytes = new Uint8Array(address);
	if (!isLastPeer(bytes)) {
		lastPeerText = formatPeerAddress(bytes);
		lastPeer.set(bytes);
		lastPeerLength = bytes.length;
	}
	return lastPeerText;
}

function isLastPeer(bytes: Uint8Array): boolean {
	if (bytes.length !== lastPeerLength) return false;
	for (let i = 0; i < bytes.length; i++) if (bytes[i] !== lastPeer[i]) return false;
	return true;
}

// uWS refuses a send once a connection already has this much queued (its default is 64 KiB), so a
// connection holds at most this plus the message that crossed it. Harper's senders wait for 'drain'
// after each message, so a backlog this deep means a reader that has stopped.
const WS_MAX_BACKPRESSURE = 16 * 1024 * 1024;
const WS_SEND_DROPPED = 2;

/**
 * The client the connection's PROXY header declared, decoded on its first request and kept with the
 * connection. A header that does not decode closes the connection, and gives undefined.
 */
function connectionOf(res: UwsResponse): ProxiedConnection | undefined {
	try {
		let socket = res.getConnectionData() as ProxiedConnection | undefined;
		if (socket) return socket;
		const header = res.getProxyHeader();
		socket = connectionFromProxyHeader(header && Buffer.from(header));
		if (socket) {
			res.setConnectionData(socket);
			return socket;
		}
	} catch (error) {
		warn('Closing a connection whose PROXY header failed to decode:', errorForLog(error));
	}
	res.close();
	return undefined;
}

function registerWsBehavior(
	app: UwsApp,
	wsHandler: (ws: UwsWebSocket, upgrade: UwsUpgrade) => void,
	maxPayload: number,
	isDraining: () => boolean,
	proxyProtocol: boolean,
	protocols: ReadonlySet<string>
): void {
	app.ws('/*', {
		// uWS's option key — a plain `maxPayload` is silently ignored (default 16 KiB cap)
		maxPayloadLength: maxPayload,
		maxBackpressure: WS_MAX_BACKPRESSURE,
		// Capture the upgrade request synchronously (uWS's HttpRequest is only valid here) and upgrade.
		// Auth runs after open() in the ws chain, matching the Node path (which upgrades then authorizes).
		upgrade: (res: UwsResponse, req: UwsRequestRaw, context: unknown) => {
			// as a plain request on a connection that was idle when the drain started
			if (isDraining()) return respondWithoutBody(res, '408 Request Timeout', true);
			let socket: ProxiedConnection | undefined;
			if (proxyProtocol) {
				// read before the upgrade, which ends the connection's HTTP state and its value with it
				socket = connectionOf(res);
				if (!socket) return;
			}
			const query = req.getQuery();
			const url = req.getUrl() + (query ? '?' + query : '');
			const headers: Record<string, string | string[]> = {};
			req.forEach((name: string, value: string) => addHeader(headers, headerName(name), value));
			const offer = headers['sec-websocket-protocol'];
			let answeredProtocol = '';
			if (offer !== undefined) {
				const offered = offeredProtocols(offer);
				if (offered === undefined) {
					res.writeStatus('400 Bad Request').end('Invalid Sec-WebSocket-Protocol header');
					return;
				}
				// uWS answers what it is given up to its first comma, so the selection is made here
				answeredProtocol = selectProtocol(offered, protocols) ?? '';
			}
			const ip = socket ? socket.remoteAddress : peerAddressText(res.getRemoteAddress());
			const upgradeData: UwsUpgrade = {
				url,
				headers,
				ip,
				socket,
				answeredProtocol,
				protocol: protocols.has(answeredProtocol) ? answeredProtocol : undefined,
			};
			res.upgrade(
				upgradeData,
				req.getHeader('sec-websocket-key'),
				answeredProtocol,
				req.getHeader('sec-websocket-extensions'),
				context
			);
		},
		open: (ws: any) => {
			const data = ws.getUserData() as UwsUpgrade;
			const adapter = new UwsWebSocket(ws);
			adapter._socket.remoteAddress = data.ip;
			adapter.protocol = data.answeredProtocol;
			data.adapter = adapter;
			wsHandler(adapter, data);
		},
		message: (ws: any, message: ArrayBuffer, isBinary: boolean) =>
			ws.getUserData().adapter?._message(message, isBinary),
		drain: (ws: any) => ws.getUserData().adapter?._drain(),
		close: (ws: any, code: number, message: ArrayBuffer) => ws.getUserData().adapter?._closed(code, message),
	});
}

/**
 * A backpressure-aware stand-in for the `ws` library's underlying socket. Harper's WS consumers read
 * `remoteAddress` and gate on `writableNeedDrain` / `'drain'`; uWS surfaces those via getBufferedAmount()
 * and the behavior's drain callback.
 */
class UwsSocketShim extends EventEmitter {
	remoteAddress = '';
	// set once no more can be sent, as `net.Socket#closed` is; MQTT reads it to tell delivery from loss
	closed = false;
	#raw: any;
	constructor(raw: any) {
		super();
		this.#raw = raw;
	}
	get writableNeedDrain(): boolean {
		if (this.closed) return false;
		try {
			return this.#raw.getBufferedAmount() > 0;
		} catch {
			return false;
		}
	}
}

const MAX_CLOSE_REASON_BYTES = 123;
const CLOSED_UWS_WEBSOCKET_CODE = 'ERR_UWS_WEBSOCKET_CLOSED';
const CLOSED_UWS_WEBSOCKET_MESSAGE = 'Invalid access of closed uWS.WebSocket/SSLWebSocket.';

function isValidCloseCode(code: number): boolean {
	return (
		Number.isInteger(code) &&
		((code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
			(code >= 3000 && code <= 4999))
	);
}

function isClosedUwsSocketError(error: unknown): boolean {
	return (
		error instanceof Error &&
		((error as NodeJS.ErrnoException).code === CLOSED_UWS_WEBSOCKET_CODE ||
			error.message === CLOSED_UWS_WEBSOCKET_MESSAGE)
	);
}

/**
 * Adapts a uWS WebSocket to the subset of the `ws` library's WebSocket interface that Harper's WS
 * consumers use (MQTT-over-WS in server/mqtt.ts, subscriptions in server/REST.ts): send/close/
 * terminate/ping, the 'message'/'close'/'error' events, `_socket`, and `readyState`. This lets the
 * existing websocket chain run unchanged on the uWS transport.
 */
export class UwsWebSocket extends EventEmitter {
	#raw: any;
	#open = true;
	#refused = false;
	#closeEmitted = false;
	#drainPending = false;
	#flushDrain = () => {
		this.#drainPending = false;
		if (this.#open && !this._socket.writableNeedDrain) this._socket.emit('drain');
	};
	public _socket: UwsSocketShim;
	public binaryType = 'nodebuffer';
	public protocol = '';

	constructor(raw: any) {
		super();
		this.#raw = raw;
		this._socket = new UwsSocketShim(raw);
	}
	get readyState(): number {
		return this.#open ? 1 /* OPEN */ : 3; /* CLOSED */
	}
	send(data: any, optionsOrCb?: any, maybeCb?: any): void {
		// ws-library signature is send(data[, options][, callback]); tolerate either arrangement.
		const cb: ((error?: Error) => void) | undefined =
			typeof optionsOrCb === 'function' ? optionsOrCb : typeof maybeCb === 'function' ? maybeCb : undefined;
		if (!this.#open) {
			cb?.(new Error('WebSocket is not open'));
			return;
		}
		let result: number;
		try {
			const isBinary = typeof data !== 'string';
			const payload = isBinary && !Buffer.isBuffer(data) && !(data instanceof Uint8Array) ? Buffer.from(data) : data;
			result = this.#raw.send(payload, isBinary);
		} catch (error) {
			cb?.(error as Error);
			return;
		}
		if (result === WS_SEND_DROPPED) {
			// Nothing sent after a refused message may reach the peer ahead of it, so the connection
			// closes, on a later turn as `ws` closes after a failed write.
			this.#open = false;
			this.#refused = true;
			this._socket.closed = true;
			setImmediate(this.#closeRaw);
			cb?.(new Error('WebSocket send refused: the peer is not reading'));
			return;
		}
		cb?.();
	}
	#closeRaw = () => {
		if (this.#closeEmitted) return;
		try {
			this.#raw.close();
		} catch {
			/* already closed by the peer */
		}
	};
	close(code?: number, reason?: string | Uint8Array): void {
		if (!this.#open) return;
		if (code !== undefined) {
			if (typeof code !== 'number' || !isValidCloseCode(code)) {
				throw new TypeError('First argument must be a valid error code number');
			}
			if (reason !== undefined) {
				if (typeof reason !== 'string' && !isUint8Array(reason)) {
					throw new TypeError('Second argument must be a string or a Uint8Array');
				}
				if (Buffer.byteLength(reason) > MAX_CLOSE_REASON_BYTES) {
					throw new RangeError('The message must not be greater than 123 bytes');
				}
			}
		}
		try {
			if (code !== undefined) this.#raw.end(code, reason);
			else this.#raw.end();
		} catch (error) {
			if (!isClosedUwsSocketError(error)) throw error;
		}
		this.#open = false;
	}
	terminate(): void {
		if (!this.#open) return;
		this.#open = false;
		this._socket.closed = true;
		try {
			this.#raw.close();
		} catch {
			/* already closed */
		}
	}
	ping(): void {
		try {
			this.#raw.ping();
		} catch {
			/* not open */
		}
	}
	// uWS behavior hooks:
	_message(message: ArrayBuffer, isBinary: boolean): void {
		if (this.#refused) return;
		this.emit('message', Buffer.from(message), isBinary);
	}
	_drain(): void {
		if (this.#drainPending) return;
		this.#drainPending = true;
		setImmediate(this.#flushDrain);
	}
	_closed(code: number, message: ArrayBuffer): void {
		this.#open = false;
		this._socket.closed = true;
		if (this.#closeEmitted) return;
		this.#closeEmitted = true;
		this.emit('close', code, message ? Buffer.from(message) : Buffer.alloc(0));
		// a sender waiting for 'drain' (MQTT's delivery) would otherwise wait forever; `closed` tells it nothing drained
		if (this._socket.listenerCount('drain') > 0) this._socket.emit('drain');
	}
}
