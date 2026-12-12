import { PACKAGE_ROOT } from '../../utility/packageUtils.js';
/**
 * uWebSockets.js HTTP server adapter (#914, github.com/HarperFast/harper, default-off backend).
 *
 * Creates a non-SSL uWS App — on a Unix domain socket (`socketPath`) or a TCP port (`port`) —
 * and bridges each request through Harper's existing pipeline: it builds a {@link UwsRequest}
 * (same duck-typed shape as BunRequest), invokes the supplied `handler` (i.e. `httpChain[port]`),
 * and serializes the returned Harper response descriptor back onto the uWS HttpResponse.
 * Streaming/SSE bodies are written incrementally with backpressure; a WebSocket `wsHandler`
 * (when supplied) accepts upgrades via native app.ws() bridged through {@link UwsWebSocket}.
 *
 * Two topologies, both gated default-off in http.ts:
 *  - HARPER_UWS_UDS: the plaintext-UDS-behind-symphony mirror — TLS/mTLS/HTTP-2 terminated by
 *    symphony upstream, real client IP via X-Forwarded-For, so this server never touches certs.
 *  - HARPER_UWS_HTTP: a direct plaintext TCP HTTP port (real peer IP from the socket).
 *
 * `uWebSockets.js` is an optional peer (ABI/platform-specific, installed for CI as a devDependency).
 */
import { STATUS_CODES } from 'node:http';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { UwsRequest, UwsRequestBody } from './Request.ts';
import { Headers } from './Headers.ts';
import { formatPeerAddress } from './peerAddress.ts';
import { offeredProtocols, selectProtocol } from './webSocketProtocol.ts';
import { when } from '../../utility/when.ts';
import { ClientError } from '../../utility/errors/hdbError.ts';
import {
	checkNativeAddon,
	IncompatibleNativeAddonError,
	isPointerCompressionRuntime,
} from '../../utility/nativeAddonAbi.ts';
import { errorToString, errorForLog, warn } from '../../utility/logging/harper_logger.ts';

// uWS has no npm package; it's installed from a GitHub tag and is platform/ABI-specific.
// Imported lazily so harper builds/loads on platforms without a uWS binary.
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
	 * only guards against an unconsumed body growing unbounded, since uWS gives no inbound backpressure.
	 */
	maxBodyBytes?: number;
	/** Max WebSocket frame payload; falls back to maxBodyBytes when unset. */
	wsMaxPayload?: number;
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
	ip: string;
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
}

// uWS writeStatus() needs a full "<code> <reason>" line; an empty reason phrase is rejected by
// some reverse-proxy parsers, so fall back to "Unknown" for codes Node doesn't know.
const statusText = (s: number) => `${s} ${STATUS_CODES[s] ?? 'Unknown'}`;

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

// uWS.js keeps its sockets as libuv handles that Node never closes: a thread whose JavaScript stops with one open
// aborts the whole process at teardown.
const openApps = new Set<UwsApp>();
let exitListenerInstalled = false;
function trackOpenApp(app: UwsApp): void {
	openApps.add(app);
	if (exitListenerInstalled) return;
	process.on('exit', () => {
		for (const openApp of [...openApps]) {
			try {
				closeApp(openApp);
			} catch {}
		}
	});
	exitListenerInstalled = true;
}
function closeApp(app: UwsApp): void {
	if (!openApps.delete(app)) return;
	try {
		app.close();
	} catch (error) {
		openApps.add(app);
		throw error;
	}
}

export async function createUwsServer(options: UwsServerOptions): Promise<{ app: UwsApp; close: () => void }> {
	// The process.dlopen guard refuses a standard-ABI uWS binary too, but uws.js rethrows any load
	// error as a misleading "supports only Node.js versions …" Error; checking here keeps the real one.
	// uWS always links V8's C++ API, so a binary the scanner cannot read (Mach-O, PE) needs evidence too.
	if (isPointerCompressionRuntime()) {
		const uwsBinary = join(
			dirname(createRequire(join(PACKAGE_ROOT, 'package.json')).resolve('uWebSockets.js')),
			`uws_${process.platform}_${process.arch}_${process.versions.modules}.node`
		);
		// a missing binary is an unsupported Node.js version, which uws.js itself reports accurately
		const verdict = statSync(uwsBinary, { throwIfNoEntry: false })?.isFile() ? checkNativeAddon(uwsBinary) : undefined;
		if (verdict && (!verdict.loadable || verdict.reason === 'not-elf64')) {
			const error = new IncompatibleNativeAddonError(uwsBinary, verdict);
			error.message += ' To serve HTTP without uWebSockets.js, unset HARPER_UWS_HTTP and HARPER_UWS_UDS.';
			throw error;
		}
	}
	const { default: uWS } = await import('uWebSockets.js' as any);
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
	} = options;
	const app: UwsApp = uWS.App();
	trackOpenApp(app);

	// Accept WebSocket upgrades on this app/port when a ws handler is supplied. Registered before the
	// HTTP routes so uWS routes upgrade requests here; normal requests still fall through to app.get/any.
	if (wsHandler) registerWsBehavior(app, wsHandler, wsMaxPayload ?? maxBodyBytes, wsProtocols);

	const onRequest = (res: UwsResponse, req: UwsRequestRaw, hasBody: boolean, method: string) => {
		// uWS HttpRequest is only valid synchronously inside this callback — copy everything now.
		const query = req.getQuery();
		const url = req.getUrl() + (query ? '?' + query : '');
		const headers: Record<string, string | string[]> = {};
		req.forEach((name: string, v: string) => {
			const k = headerName(name);
			// uWS calls this once per header line, so preserve repeats (e.g. multiple Cookie/Forwarded).
			const existing = headers[k];
			if (existing === undefined) headers[k] = v;
			else if (Array.isArray(existing)) existing.push(v);
			else headers[k] = [existing, v];
		});

		// Capture the peer address synchronously (res is only valid in this callback). Only populated for
		// the direct-TCP path, where it's authoritative; behind symphony on a UDS it's left unset so the
		// real client IP comes from X-Forwarded-For (UwsRequest.ip falls back to XFF only when no socket
		// address is set). request.ip feeds local-auth (security/auth.ts AUTHORIZE_LOCAL), rate limiting,
		// and logging.
		const ip = port != null ? readPeerAddress(res) : undefined;
		const body = hasBody ? new UwsRequestBody() : undefined;
		const request = new UwsRequest({ method, url, headers, secure, body, ip });

		let bodyDrainTimeout: ReturnType<typeof setTimeout> | undefined;
		let finishRejectedResponse: (() => void) | undefined;
		let tearDownBody: ((error?: Error) => void) | undefined;
		res.onAborted(() => {
			clearTimeout(bodyDrainTimeout);
			finishRejectedResponse = undefined;
			tearDownBody?.(new Error('request aborted'));
			request._abort();
		});
		// A second handler response is invalid in uWS. The deferred 413 end instead uses its
		// own finisher, which native onAborted invalidates independently of handler cancellation.
		let responseCompleted = false;

		if (body) {
			// Stream the body: dispatch immediately with a push-based Readable and feed each chunk in as it
			// arrives, so consumers (streamToBuffer, streaming deserializers) don't wait on — or hold — the
			// whole body. streamToBuffer owns concatenation and the configurable per-request size limit;
			// maxBodyBytes is only the coarse ceiling below, since uWS offers no way to pause the socket.
			let total = 0;
			let ended = false;
			// Only surface a teardown as a stream 'error' when a consumer is listening; destroying with an
			// error and no 'error' listener would throw. An unconsumed body just gets its chunks released.
			tearDownBody = (error?: Error) => {
				if (ended || body.destroyed) return;
				ended = true;
				body.destroy(error && body.listenerCount('error') > 0 ? error : undefined);
				body.removeAllListeners('data');
				while (body.readableLength) body.read(Math.min(body.readableLength, body.readableHighWaterMark));
			};
			res.onData((chunk: ArrayBuffer, isLast: boolean) => {
				if (ended || body.destroyed) {
					if (isLast) finishRejectedResponse?.();
					return;
				}
				total += chunk.byteLength;
				if (total > maxBodyBytes) {
					const error = new ClientError(`Request body exceeds ${maxBodyBytes} bytes`, 413);
					// Only send 413 if nothing has been written yet: the handler may have already responded
					// (or streamed) without consuming the body, and writing to that completed response aborts.
					if (!request.isAborted && !responseCompleted) {
						responseCompleted = true;
						const connection = Array.isArray(headers.connection) ? headers.connection[0] : headers.connection;
						res.cork(() => {
							res.writeStatus('413 Payload Too Large');
							if (!isLast && typeof connection === 'string' && connection.toLowerCase() === 'close') {
								res.writeHeader('Connection', 'close');
								res.writeHeader('content-type', 'text/plain');
								res.write(errorToString(error));
								finishRejectedResponse = () => {
									if (!finishRejectedResponse) return;
									finishRejectedResponse = undefined;
									clearTimeout(bodyDrainTimeout);
									res.cork(() => res.end());
								};
								bodyDrainTimeout = setTimeout(finishRejectedResponse, 1_000);
								bodyDrainTimeout.unref();
							} else res.end();
						});
					}
					tearDownBody(error);
					request._abort();
					return;
				}
				// uWS neuters/reuses the ArrayBuffer once this callback returns, and the body is read
				// asynchronously by the consumer — so copy the bytes out now. `Buffer.from(arrayBuffer)`
				// would alias uWS's memory; wrapping in a Uint8Array first forces an owned copy.
				body.push(Buffer.from(new Uint8Array(chunk)));
				if (isLast) {
					ended = true;
					body.push(null);
				}
			});
		}

		// when() keeps a synchronously-returning handler synchronous (no extra microtask/promise).
		when(
			handler(request),
			(response) => {
				if (request.isAborted || responseCompleted) return;
				responseCompleted = true;
				writeResponse(res, response, request, method);
			},
			(error) => {
				if (request.isAborted || responseCompleted) return;
				responseCompleted = true;
				const status = (error && error.statusCode) || 500;
				res.cork(() => {
					res.writeStatus(statusText(status));
					res.writeHeader('content-type', 'text/plain');
					// the same renderer as the Node and Bun terminal handlers: the class name is the
					// error code a client branches on, and it must not depend on the runtime
					res.end(errorToString(error));
				});
			}
		);
	};

	// Route the known-bodyless methods so they dispatch immediately, and treat everything else —
	// including non-standard body-bearing methods like QUERY (REST vector search) — as having a
	// body. uWS still fires onData(len=0, isLast=true) for a bodyless request that lands on the
	// any() fallback, so this can't stall the connection.
	app.get('/*', (res: UwsResponse, req: UwsRequestRaw) => onRequest(res, req, false, 'GET'));
	app.head('/*', (res: UwsResponse, req: UwsRequestRaw) => onRequest(res, req, false, 'HEAD'));
	app.options('/*', (res: UwsResponse, req: UwsRequestRaw) => onRequest(res, req, false, 'OPTIONS'));
	app.connect('/*', (res: UwsResponse, req: UwsRequestRaw) => onRequest(res, req, false, 'CONNECT'));
	app.trace('/*', (res: UwsResponse, req: UwsRequestRaw) => onRequest(res, req, false, 'TRACE'));
	app.any('/*', (res: UwsResponse, req: UwsRequestRaw) => {
		const method = req.getMethod();
		onRequest(res, req, true, METHOD_NAMES.get(method) ?? method.toUpperCase());
	});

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
		const onListen = (listenSocket: unknown) => {
			if (settled) return;
			settled = true;
			clearTimeout(bindTimeout);
			if (listenSocket) resolve();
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
		closeApp(app);
		throw error;
	});

	return {
		app,
		close: () => closeApp(app),
	};
}

// Write every response header except Content-Length (uWS derives that from end(body); for streaming
// there is no fixed length and it must be omitted so uWS uses chunked transfer encoding).
function writeHeaders(res: UwsResponse, headers: Headers): void {
	// WHATWG Headers comma-join Set-Cookie on iteration, which merges multiple cookies into one and
	// corrupts values containing commas (e.g. `expires=` dates). Emit them individually via
	// getSetCookie() and skip the joined entry from the main loop. A Harper Headers has no
	// getSetCookie(); it stores multiple cookies as an array, handled by the Array.isArray branch.
	const setCookies =
		typeof (headers as any).getSetCookie === 'function' ? ((headers as any).getSetCookie() as string[]) : null;
	for (const [name, value] of headers) {
		// toLowerCase() never shortens a string and only lengthens one with non-ASCII, so other lengths cannot match
		const length = (name as string).length;
		if (length === 14 && (name as string).toLowerCase() === 'content-length') continue;
		if (setCookies && length === 10 && (name as string).toLowerCase() === 'set-cookie') continue;
		if (Array.isArray(value)) for (const v of value) res.writeHeader(name, String(v));
		else if (value != null) res.writeHeader(name, String(value));
	}
	if (setCookies) for (const cookie of setCookies) res.writeHeader('set-cookie', cookie);
}

function writeResponse(
	res: UwsResponse,
	response: HarperResponse | undefined,
	request: UwsRequest,
	method?: string
): void {
	if (!response) {
		res.cork(() => res.writeStatus('404 Not Found').end('Not found\n'));
		return;
	}
	const status = response.status || 200;
	// A HEAD response must carry no body. The REST layer already nulls it, but uWS (unlike Node's
	// ServerResponse) has no HEAD guard, so enforce it here for any handler that returns one.
	const isHead = method === 'HEAD';
	const body = isHead ? null : response.body;

	// Normalize headers to something iterable with .get. Keep an existing Headers-like object
	// (Harper or WHATWG) as-is — converting a WHATWG Headers via `new Headers()` would comma-join
	// Set-Cookie on iteration before writeHeaders can split it back out via getSetCookie(). Only
	// plain objects get wrapped.
	const rawHeaders = response.headers as any;
	const headers =
		rawHeaders && typeof rawHeaders.get === 'function' && rawHeaders[Symbol.iterator]
			? (rawHeaders as Headers)
			: new Headers(rawHeaders);

	// Streaming body (Node stream / normalized async-iterable): write incrementally with backpressure.
	if (body != null && typeof (body as any).pipe === 'function') {
		streamResponse(res, status, headers, body as any, request.signal);
		return;
	}

	res.cork(() => {
		res.writeStatus(statusText(status));
		writeHeaders(res, headers);
		if (body == null) res.end();
		else res.end(body as any); // string | Buffer | Uint8Array
	});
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
 * hand the client a truncated body as a complete response.
 */
function streamResponse(
	res: UwsResponse,
	status: number,
	headers: Headers,
	source: {
		on: Function;
		once: Function;
		pause: Function;
		resume: Function;
		destroy?: Function;
		destroyed?: boolean;
		errored?: Error | null;
	},
	signal?: AbortSignal
): void {
	let finished = false;
	const finish = (sourceEnded: boolean) => {
		if (finished) return;
		finished = true;
		signal?.removeEventListener('abort', onAbort);
		if (sourceEnded) res.cork(() => res.end());
		else {
			source.destroy?.();
			// runs the onAborted callback, so `finished` has to be set by now
			res.close();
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
		source.destroy?.();
	}
	// Attached before anything can return: destroy(error) emits on a later tick, and an 'error' with
	// no listener is thrown. Not once(), because a source may emit more than one.
	source.on('error', fail);
	if (signal?.aborted) return onAbort();
	// the handler resolves asynchronously, so a source can be destroyed, and its 'close' already
	// emitted, before this gets to listen for it
	if (source.destroyed) return fail(source.errored);
	signal?.addEventListener('abort', onAbort, { once: true });

	const isSse = String(headers.get('content-type') ?? '').includes('text/event-stream');
	res.cork(() => {
		res.writeStatus(statusText(status));
		writeHeaders(res, headers);
		if (isSse) res.write(':\n\n'); // SSE comment: flushes headers immediately, ignored by clients
	});

	source.on('data', (chunk: Buffer) => {
		if (finished) return;
		let ok = true;
		res.cork(() => {
			ok = res.write(chunk);
		});
		if (!ok) {
			// Backpressure: pause the source until uWS drains, then resume.
			source.pause();
			res.onWritable(() => {
				if (!finished) source.resume();
				return true;
			});
		}
	});
	source.once('end', () => finish(true));
	source.once('close', () => fail());
}

// This thread's previous peer, so a keep-alive client's requests share one address string.
const lastPeer = new Uint8Array(16);
let lastPeerLength = -1;
let lastPeerText = '';

/**
 * The peer's address as Node's `socket.remoteAddress` would give it (see {@link formatPeerAddress}).
 * `res` must still be live, and the bytes it returns can be uWS's memory, so they are compared and
 * copied here and never kept.
 */
function readPeerAddress(res: UwsResponse): string {
	const bytes = new Uint8Array(res.getRemoteAddress());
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

function registerWsBehavior(
	app: UwsApp,
	wsHandler: (ws: UwsWebSocket, upgrade: UwsUpgrade) => void,
	maxPayload: number,
	protocols: ReadonlySet<string>
): void {
	app.ws('/*', {
		// uWS's option key — a plain `maxPayload` is silently ignored (default 16 KiB cap)
		maxPayloadLength: maxPayload,
		// Capture the upgrade request synchronously (uWS's HttpRequest is only valid here) and upgrade.
		// Auth runs after open() in the ws chain, matching the Node path (which upgrades then authorizes).
		upgrade: (res: UwsResponse, req: UwsRequestRaw, context: unknown) => {
			const query = req.getQuery();
			const url = req.getUrl() + (query ? '?' + query : '');
			const headers: Record<string, string | string[]> = {};
			req.forEach((k: string, v: string) => {
				const existing = headers[k];
				if (existing === undefined) headers[k] = v;
				else if (Array.isArray(existing)) existing.push(v);
				else headers[k] = [existing, v];
			});
			const offered = offeredProtocols(headers['sec-websocket-protocol']);
			if (offered === undefined) {
				// as the Node transport refuses it
				res.writeStatus('400 Bad Request').end('Invalid Sec-WebSocket-Protocol header');
				return;
			}
			const ip = readPeerAddress(res);
			// uWS answers what it is given up to its first comma, so the selection is made here
			const answeredProtocol = selectProtocol(offered, protocols) ?? '';
			const upgradeData: UwsUpgrade = {
				url,
				headers,
				ip,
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

// uWS WebSocket.send's result for a message it discarded (1 is sent, 0 is buffered)
const UWS_SEND_DROPPED = 2;

/**
 * A backpressure-aware stand-in for the `ws` library's underlying socket. Harper's WS consumers read
 * `remoteAddress` and gate on `writableNeedDrain` / `'drain'`; uWS surfaces those via getBufferedAmount()
 * and the behavior's drain callback.
 */
class UwsSocketShim extends EventEmitter {
	remoteAddress = '';
	/** As a `net.Socket`'s: a sender checks it, and a closed socket never drains. */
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

/**
 * Adapts a uWS WebSocket to the subset of the `ws` library's WebSocket interface that Harper's WS
 * consumers use (MQTT-over-WS in server/mqtt.ts, subscriptions in server/REST.ts): send/close/
 * terminate/ping, the 'message'/'close'/'error' events, `_socket`, and `readyState`. This lets the
 * existing websocket chain run unchanged on the uWS transport.
 */
export class UwsWebSocket extends EventEmitter {
	#raw: any;
	#open = true;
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
		let failure: Error | undefined;
		try {
			const isBinary = typeof data !== 'string';
			const payload = isBinary && !Buffer.isBuffer(data) && !(data instanceof Uint8Array) ? Buffer.from(data) : data;
			if (this.#raw.send(payload, isBinary) === UWS_SEND_DROPPED) {
				// uWS drops a message once the peer's buffer is over maxBackpressure; carrying on would leave a gap in the stream
				failure = new Error('WebSocket send buffer is full; the connection is closed');
				this.close(1011, 'Send buffer full');
			}
		} catch (error) {
			failure = error as Error;
		}
		cb?.(failure);
	}
	close(code?: number, reason?: string): void {
		if (!this.#open) return;
		this.#open = false;
		this._socket.closed = true;
		try {
			if (code != null) this.#raw.end(code, reason);
			else this.#raw.end();
		} catch {
			/* already closed by the peer */
		}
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
		// Copy out of uWS's buffer — it's neutered once this callback returns and consumers read async.
		this.emit('message', Buffer.from(new Uint8Array(message)), isBinary);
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
		this.emit('close', code, message ? Buffer.from(new Uint8Array(message)) : Buffer.alloc(0));
	}
}
