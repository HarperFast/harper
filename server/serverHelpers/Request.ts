import type { IncomingMessage as NodeIncomingMessage, ServerResponse as NodeServerResponse } from 'node:http';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import type { Socket } from 'node:net';
import { TLSSocket } from 'node:tls';
import { EventEmitter, setMaxListeners } from 'node:events';
import { Readable } from 'node:stream';
import { Headers as ResponseHeaders } from './Headers.ts';
import { NodeAdapterResponse, type AdaptedResponse } from './NodeAdapterResponse.ts';
import type { LoginRecord } from '../../security/user.ts';
import type { ConnectionInfo, ProxiedConnection } from './proxyProtocol.ts';
import harperLogger from '../../utility/logging/harper_logger.ts';
import type { ResourceBody } from '../../resources/ResourceInterface.ts';

export const isBun = typeof globalThis.Bun !== 'undefined';

// Some request compatible type-ing. We can handle both HTTP and HTTPS requests and the server is augmented.
interface IncomingMessage extends NodeIncomingMessage {
	authority?: string;
	socket: (Socket | TLSSocket) & {
		authorized?: boolean; // only for TLSSocket
		encrypted?: boolean; // only for TLSSocket
		getPeerCertificate?: (detailed?: boolean) => any; // only for TLSSocket
		connectionInfo?: ConnectionInfo; // set by proxyProtocol on the UDS mirror from a PROXY v2 header
		server?: {
			mtlsConfig?: any;
		};
	};
}

/**
 * We define our own request class, to ensure that it has integrity against leaks in a secure environment
 * and for better conformance to WHATWG standards.
 */
export class Request<Body = any> {
	#body: RequestBody | undefined;
	#peerCertificate: any;
	#abortController: AbortController | undefined;
	#aborted = false;
	public _nodeRequest: IncomingMessage;
	public _nodeResponse?: NodeServerResponse;
	public method: string;
	public url: string;
	public headers: RequestHeaders;
	public requestId?: number;
	public isOperationsServer?: boolean;
	public handlerPath?: string;
	public __harperdbRequestUpgraded?: boolean;
	public __harperRequestUpgraded?: boolean;
	public createdResource?: boolean;
	public newLocation?: string;
	public isWebSocket?: boolean;
	/** The WebSocket subprotocol the handshake answered, when a `server.ws()` handler on the port registered it. */
	declare webSocketProtocol?: string;
	public user?: any; // User object can be attached during authentication
	/** The record a WebSocket's login named, which a component's `server.getUser` may have answered with another user. */
	declare loginRecord?: LoginRecord;
	public response: {
		status?: number;
		headers: ResponseHeaders;
	};
	public responseHeaders?: any;
	public expiresAt?: number;
	public onlyIfCached?: boolean;
	public noCache?: boolean;
	public noCacheStore?: boolean;
	public staleIfError?: boolean;
	public mustRevalidate?: boolean;
	public replicatedConfirmation?: number;
	public replicateTo?: any;
	public replicateFrom?: any;
	public data?: ResourceBody<Body>;
	public authorize?: boolean;
	public lastModified?: number;
	public lastRefreshed?: number;
	/** The `Last-Event-ID` header an event-stream client sends when it reconnects. */
	declare public lastEventId?: string;

	constructor(nodeRequest: IncomingMessage, nodeResponse?: NodeServerResponse) {
		this.method = nodeRequest.method;
		const url = nodeRequest.url;
		this._nodeRequest = nodeRequest;
		this._nodeResponse = nodeResponse;
		this.url = url;
		this.headers = new RequestHeaders(nodeRequest.headers);
		this.__harperRequestUpgraded = false;
		if (typeof nodeResponse?.on === 'function') {
			if (nodeResponse.closed) {
				// It closed while this request waited in the throttle queue, so no 'close' is coming.
				this.#aborted = !nodeResponse.writableFinished;
			} else {
				// 'close' also fires on clean completion, and an end() after a disconnect reports the response as
				// finished, so a disconnect is recorded when it happens. Prepended so no earlier listener can end
				// the response first.
				nodeResponse.prependListener('close', () => {
					if (nodeResponse.writableFinished) return;
					this.#aborted = true;
					this.#abortController?.abort();
				});
			}
		}
	}
	get signal(): AbortSignal {
		if (!this.#abortController) this.#createAbortController();
		return this.#abortController.signal;
	}
	#createAbortController() {
		const controller = (this.#abortController = new AbortController());
		setMaxListeners(0, controller.signal);
		if (this.#disconnected()) controller.abort();
		else if (typeof this._nodeResponse?.on !== 'function') this.#abortOnSocketClose(controller);
	}
	#disconnected(): boolean {
		if (this.#aborted) return true;
		const response = this._nodeResponse;
		// Node sets `closed` before it emits 'close', so a read from a listener that runs ahead of the one
		// registered in the constructor sees it first.
		if (typeof response?.on === 'function') {
			if (response.closed === true && !response.writableFinished) this.#aborted = true;
		} else if (this._nodeRequest.socket?.destroyed === true) this.#aborted = true;
		return this.#aborted;
	}
	#abortOnSocketClose(controller: AbortController) {
		// No response on this Request — typically the WebSocket-upgrade path
		// (http.ts creates the Request before the ws library takes over). The TCP
		// socket close is the fallback abort trigger; REST.ts's ws.on('close') hook
		// also calls _abort() and is the primary signal in the WS case. The two
		// are redundant by design (idempotent abort) so any future single-arg
		// caller still gets disconnect semantics without relying on the WS layer.
		const socket = this._nodeRequest.socket;
		if (typeof socket?.once === 'function') socket.once('close', () => controller.abort());
	}
	/**
	 * Abort this request's signal. Used by transports (e.g. WebSocket) that need to
	 * signal client-side cancellation independently of the Node response lifecycle.
	 */
	_abort(): void {
		this.#aborted = true;
		this.#abortController?.abort();
	}
	get absoluteURL() {
		return this.protocol + '://' + this.host + this.url;
	}
	get pathname() {
		const queryStart = this.url.indexOf('?');
		if (queryStart > -1) return this.url.slice(0, queryStart);
		return this.url;
	}
	set pathname(pathname) {
		const queryStart = this.url.indexOf('?');
		if (queryStart > -1) this.url = pathname + this.url.slice(queryStart);
		else this.url = pathname;
	}
	get protocol() {
		// A directly-terminated TLS socket reports `encrypted`. The UDS mirror is a plain
		// node:http server, so a connection the client made over TLS shows encrypted=undefined;
		// the fronting proxy's PROXY v2 SSL TLV (connectionInfo.tls) tells us it was really TLS.
		if (this._nodeRequest.socket.encrypted || this._nodeRequest.socket.connectionInfo?.tls) return 'https';
		return 'http';
	}
	get ip() {
		return this._nodeRequest.socket.remoteAddress;
	}
	get authorized() {
		return this._nodeRequest.socket.authorized;
	}
	get peerCertificate() {
		// Cache the certificate to avoid repeated parsing overhead
		// getPeerCertificate() calls translatePeerCertificate which parses
		// the raw certificate data each time (via handle.getPeerCertificate() -> SSL_get_peer_certificate)
		// This issue persists in Node.js v24 - https://github.com/nodejs/node/blob/v24.x/lib/_tls_wrap.js#L1117
		if (this.#peerCertificate === undefined) {
			// Pass true to include the full certificate chain with issuerCertificate properties
			// This is required for OCSP verification which needs both the peer cert and its issuer
			this.#peerCertificate = this._nodeRequest.socket.getPeerCertificate?.(true) || null;
		}
		return this.#peerCertificate;
	}
	get mtlsConfig() {
		return this._nodeRequest.socket.server.mtlsConfig;
	}
	/**
	 * TLS facts a fronting proxy (e.g. symphony) forwarded over a PROXY v2 header on the
	 * UDS mirror: negotiated ALPN, SNI authority, TLS version/cipher, the client's JA3/JA4
	 * fingerprint, and the verified mTLS client certificate chain. `undefined` when the
	 * connection carried no PROXY v2 header (direct connection, or a v1 header). Never
	 * populated from a request header — only from the trusted proxy-protocol channel.
	 */
	get connectionInfo(): ConnectionInfo | undefined {
		return this._nodeRequest.socket.connectionInfo;
	}
	get body() {
		return this.#body || (this.#body = new RequestBody(this._nodeRequest, this._nodeResponse));
	}
	get host() {
		return this._nodeRequest.authority || this._nodeRequest.headers.host;
	}
	get hostname() {
		return this._nodeRequest.headers.host;
	}
	get httpVersion() {
		return this._nodeRequest.httpVersion;
	}
	get isAborted() {
		return this.#abortController ? this.#abortController.signal.aborted : this.#disconnected();
	}
	// Expose node request for cases that need direct access (e.g., replication)
	get nodeRequest() {
		return this._nodeRequest;
	}
	/**
	 * Invokes `handler` with a Node.js IncomingMessage/ServerResponse pair that adapts this Request
	 * into the Node HTTP API, and returns a Promise that resolves to a Harper Response once the handler
	 * writes its status and headers. Useful for integrating third-party Node middleware that expects
	 * the native node http request/response objects.
	 *
	 * The IncomingMessage mirrors the current Request state (method, url, headers may have been modified
	 * by middleware) while delegating body reading to the underlying stream. The ServerResponse captures
	 * status, headers, and body, resolving the returned promise as soon as headers are available with a
	 * streaming body that can be piped back through the Harper middleware chain.
	 *
	 * Consume the returned body with `pipeline()`, `finished()` or async iteration so stored stream errors
	 * and premature closes are reported.
	 *
	 * Example:
	 *   server.http((request, next) =>
	 *     request.withNodeAdapter((req, res) => someNodeMiddleware(req, res))
	 *   );
	 */
	withNodeAdapter(
		handler: (request: NodeIncomingMessage, response: NodeServerResponse) => void | Promise<void>
	): Promise<AdaptedResponse> {
		return adaptToNode(this, this._nodeRequest, this._nodeResponse, handler);
	}
	sendEarlyHints(link: string, headers: Record<string, any> = {}) {
		headers.link = link;
		this._nodeResponse.writeEarlyHints(headers);
	}
}

/** Request.withNodeAdapter() and UwsRequest.withNodeAdapter(), for a request whose IncomingMessage is `target`. */
function adaptToNode(
	request: { method: string; url: string; headers: Iterable<[string, any]>; signal: AbortSignal },
	target: object,
	nodeResponse: NodeServerResponse | undefined,
	handler: (request: NodeIncomingMessage, response: NodeServerResponse) => void | Promise<void>,
	overrides?: Record<string, unknown>
): Promise<AdaptedResponse> {
	const reqHeaders: Record<string, string | string[]> = {};
	for (const [key, value] of request.headers) {
		const lowerKey = key.toLowerCase();
		if (lowerKey === '__proto__')
			Object.defineProperty(reqHeaders, lowerKey, { value, configurable: true, enumerable: true, writable: true });
		else reqHeaders[lowerKey] = value;
	}

	// Proxy the underlying IncomingMessage (or the body stream standing in for it) so body streaming works,
	// but expose the current Request's (possibly middleware-mutated) method/url/headers.
	const nodeReq = new Proxy(target, {
		get(target, prop, receiver) {
			if (prop === 'method') return request.method;
			if (prop === 'url') return request.url;
			if (prop === 'headers') return reqHeaders;
			if (overrides && typeof prop === 'string' && Object.hasOwn(overrides, prop)) return overrides[prop];
			return Reflect.get(target, prop, receiver);
		},
	}) as NodeIncomingMessage;

	let nodeRes!: NodeAdapterResponse;
	const response = new Promise<AdaptedResponse>((resolve, reject) => {
		nodeRes = new NodeAdapterResponse(nodeReq, nodeResponse, resolve, reject);
	});

	const signal = request.signal;
	const onAbort = () => nodeRes.destroy(nodeRes.headersSent ? undefined : signal.reason);
	if (signal.aborted) onAbort();
	else {
		signal.addEventListener('abort', onAbort, { once: true });
		nodeRes.once('close', () => signal.removeEventListener('abort', onAbort));
	}

	const onHandlerFailure = (error: Error) => {
		if (!nodeRes.writableEnded) nodeRes.destroy(error);
		else harperLogger.warn('withNodeAdapter handler failed after ending its response', error);
	};
	let handlerResult: void | Promise<void>;
	try {
		handlerResult = handler(nodeReq, nodeRes);
	} catch (error) {
		onHandlerFailure(error as Error);
		return response;
	}
	if (typeof (handlerResult as Promise<void>)?.then === 'function') {
		Promise.resolve(handlerResult).catch(onHandlerFailure);
	}
	return response;
}

/**
 * Bun-compatible Request adapter. Wraps a Web Fetch API Request (from Bun.serve's fetch handler)
 * to present the same interface as the Node.js-based Request class.
 */
export class BunRequest {
	#body: BunRequestBody | undefined;
	#ip: string | undefined;
	#isSecure: boolean;
	public _webRequest: globalThis.Request;
	public _bunServer: any;
	// Provide _nodeRequest as null for code that checks it; _nodeResponse is not applicable
	public _nodeRequest: any = null;
	public _nodeResponse: any = null;
	public method: string;
	public url: string;
	public headers: RequestHeaders;
	public isWebSocket?: boolean;
	public user?: any;
	public response: {
		status?: number;
		headers: ResponseHeaders;
	};
	public __harperRequestUpgraded: boolean;

	constructor(webRequest: globalThis.Request, bunServer: any, isSecure: boolean) {
		this._webRequest = webRequest;
		this._bunServer = bunServer;
		this.#isSecure = isSecure;
		this.method = webRequest.method;
		// Web Request.url is a full URL; extract the path + query to match Node's IncomingMessage.url
		const fullUrl = webRequest.url;
		const protocolEnd = fullUrl.indexOf('//');
		const pathStart = fullUrl.indexOf('/', protocolEnd + 2);
		this.url = pathStart >= 0 ? fullUrl.slice(pathStart) : '/';
		// Convert Web Headers to plain object for our RequestHeaders wrapper
		const headersObj: Record<string, string> = {};
		webRequest.headers.forEach((value, key) => {
			headersObj[key] = value;
		});
		this.headers = new RequestHeaders(headersObj);
		this.__harperRequestUpgraded = false;
	}
	get absoluteURL() {
		return this._webRequest.url;
	}
	get pathname() {
		const queryStart = this.url.indexOf('?');
		if (queryStart > -1) return this.url.slice(0, queryStart);
		return this.url;
	}
	set pathname(pathname) {
		const queryStart = this.url.indexOf('?');
		if (queryStart > -1) this.url = pathname + this.url.slice(queryStart);
		else this.url = pathname;
	}
	get protocol() {
		return this.#isSecure ? 'https' : 'http';
	}
	get ip() {
		if (this.#ip === undefined) {
			const addr = this._bunServer?.requestIP?.(this._webRequest);
			this.#ip = addr?.address || '';
		}
		return this.#ip;
	}
	get authorized() {
		// TLS client authorization is not directly accessible via Bun.serve()
		return undefined;
	}
	get peerCertificate() {
		// Peer certificates are not accessible via Bun.serve()
		return null;
	}
	get mtlsConfig() {
		return undefined;
	}
	get connectionInfo() {
		// No PROXY v2 decoding on the Bun.serve() path
		return undefined;
	}
	get body() {
		return this.#body || (this.#body = new BunRequestBody(this._webRequest));
	}
	get host() {
		return this.headers.get('host') as string;
	}
	get hostname() {
		return this.headers.get('host') as string;
	}
	get httpVersion() {
		return '1.1';
	}
	get isAborted() {
		return this._webRequest.signal?.aborted ?? false;
	}
	get signal(): AbortSignal {
		// Bun.serve() aborts this signal on HTTP client disconnect. Behavior on
		// WebSocket-upgrade is implementation-defined; if the WS path needs
		// guaranteed abort-on-close under Bun, wire it through Bun's ws close
		// handler with a Bun-side AbortController, similar to REST.ts on Node.
		return this._webRequest.signal;
	}
	_abort(): void {
		// On Bun, abort is driven by the underlying Web Request's signal; no-op for parity with Node path.
	}
	get nodeRequest() {
		return null;
	}
	sendEarlyHints(_link: string, _headers: Record<string, any> = {}) {
		// Early hints not supported on Bun
	}
}

/**
 * uWS Request adapter. Wraps the data extracted from a uWS HttpRequest/HttpResponse (which is only valid
 * synchronously inside the route handler) into Harper's request interface. On a per-worker mirror the client,
 * its TLS facts and its certificate come from the connection's PROXY header (`socket`), read as Request reads
 * the Node mirror's socket; on a TCP listener, from the peer address.
 */
export class UwsRequest {
	#body: UwsRequestBody | undefined;
	#isSecure: boolean;
	#ip: string | undefined;
	#socket: ProxiedConnection | undefined;
	#mtlsConfig: any;
	#peerCertificate: any;
	#response:
		{ cork(callback: () => void): unknown; writeEarlyHints(headerLines: string | Uint8Array): boolean } | undefined;
	#signal: AbortSignal | undefined;
	#abortController: AbortController | undefined;
	#transportAborted = false;
	public _nodeRequest: any = null;
	public _nodeResponse: any = null;
	public method: string;
	public url: string;
	public headers: RequestHeaders;
	public isWebSocket?: boolean;
	/** The WebSocket subprotocol the handshake answered, when a `server.ws()` handler on the port registered it. */
	declare webSocketProtocol?: string;
	public user?: any;
	public response: {
		status?: number;
		headers: ResponseHeaders;
	};
	public __harperRequestUpgraded: boolean;

	constructor(source: {
		method: string;
		url: string;
		headers: Record<string, string | string[]>;
		ip?: string;
		secure?: boolean;
		body?: UwsRequestBody;
		signal?: AbortSignal;
		socket?: ProxiedConnection;
		mtlsConfig?: any;
		/** The uWS response, for early hints */
		response?: { cork(callback: () => void): unknown; writeEarlyHints(headerLines: string | Uint8Array): boolean };
	}) {
		this.method = source.method;
		this.url = source.url;
		this.headers = new RequestHeaders(source.headers);
		this.#isSecure = !!source.secure;
		this.#ip = source.ip;
		this.#socket = source.socket;
		this.#mtlsConfig = source.mtlsConfig;
		this.#response = source.response;
		this.#body = source.body;
		this.#signal = source.signal;
		if (this.#signal) setMaxListeners(0, this.#signal);
		this.__harperRequestUpgraded = false;
	}
	get absoluteURL() {
		return this.protocol + '://' + this.host + this.url;
	}
	get pathname() {
		const queryStart = this.url.indexOf('?');
		if (queryStart > -1) return this.url.slice(0, queryStart);
		return this.url;
	}
	set pathname(pathname) {
		const queryStart = this.url.indexOf('?');
		if (queryStart > -1) this.url = pathname + this.url.slice(queryStart);
		else this.url = pathname;
	}
	get protocol() {
		if (this.#socket) return this.#socket.connectionInfo?.tls ? 'https' : 'http';
		const xfp = this.headers.get('x-forwarded-proto');
		if (xfp) return Array.isArray(xfp) ? xfp[0] : xfp;
		return this.#isSecure ? 'https' : 'http';
	}
	get ip() {
		// a mirror connection without a PROXY header has no client address, as the Node mirror's has none
		if (this.#socket) return this.#socket.remoteAddress;
		return this.#ip ?? '';
	}
	get authorized() {
		return this.#socket?.authorized;
	}
	get peerCertificate() {
		if (!this.#socket) return null;
		// parsed once per connection: the socket's getPeerCertificate caches it
		if (this.#peerCertificate === undefined) this.#peerCertificate = this.#socket.getPeerCertificate(true) || null;
		return this.#peerCertificate;
	}
	get mtlsConfig() {
		return this.#mtlsConfig;
	}
	get connectionInfo(): ConnectionInfo | undefined {
		return this.#socket?.connectionInfo;
	}
	get body() {
		// Bodyless requests get an already-ended empty stream so consumers can still read it uniformly.
		if (!this.#body) {
			this.#body = new UwsRequestBody();
			this.#body.push(null);
		}
		return this.#body;
	}
	get host() {
		return this.headers.get('host') as string;
	}
	get hostname() {
		return this.headers.get('host') as string;
	}
	get httpVersion() {
		return '1.1';
	}
	get isAborted() {
		return this.#transportAborted || (this.#signal?.aborted ?? false);
	}
	get signal(): AbortSignal {
		if (!this.#signal) {
			this.#abortController = new AbortController();
			if (this.#transportAborted) this.#abortController.abort();
			this.#signal = this.#abortController.signal;
			setMaxListeners(0, this.#signal);
		}
		return this.#signal;
	}
	/**
	 * The transport is gone (uWS res.onAborted) or refused the request (an oversized body): cancel it.
	 * A signal supplied to the constructor (WebSocket upgrades, see server/http.ts's wsHandler) is
	 * aborted by its own owner.
	 */
	_abort(): void {
		this.#transportAborted = true;
		this.#abortController?.abort();
	}
	get nodeRequest() {
		return null;
	}
	/**
	 * As Request.withNodeAdapter(). uWS has no IncomingMessage, so the body stream stands in for one, with
	 * the request line and a socket that carries the client's address.
	 */
	withNodeAdapter(
		handler: (request: NodeIncomingMessage, response: NodeServerResponse) => void | Promise<void>
	): Promise<AdaptedResponse> {
		const body = this.body;
		// readable and complete as on-finished reads an IncomingMessage: finished once its body has ended. It
		// listens on the socket too, which closes when the client leaves.
		const proxied = this.#socket;
		const socket = Object.assign(new EventEmitter(), {
			remoteAddress: this.ip || undefined,
			// a mirror's socket is plain, as the Node mirror's is; the PROXY header's facts come with it
			encrypted: proxied ? undefined : this.#isSecure,
			remotePort: proxied?.remotePort,
			authorized: proxied?.authorized,
			getPeerCertificate: proxied?.getPeerCertificate,
			connectionInfo: proxied?.connectionInfo,
		});
		const signal = this.signal;
		Object.defineProperty(socket, 'readable', {
			get: () => !body.readableEnded && !body.destroyed && !signal.aborted,
		});
		Object.defineProperty(socket, 'writable', { get: () => !signal.aborted });
		if (signal.aborted) queueMicrotask(() => socket.emit('close'));
		else signal.addEventListener('abort', () => socket.emit('close'), { once: true });
		return adaptToNode(this, body, undefined, handler, {
			httpVersion: '1.1',
			httpVersionMajor: 1,
			httpVersionMinor: 1,
			socket,
			connection: socket,
			get complete() {
				return body.readableEnded;
			},
		});
	}
	sendEarlyHints(link: string, headers: Record<string, any> = {}) {
		const response = this.#response;
		if (!response || this.isAborted) return;
		headers.link = link;
		let lines = '';
		// Link first, as Node's writeEarlyHints writes it
		for (const name of ['link', ...Object.keys(headers).filter((key) => key !== 'link')]) {
			const value = headers[name];
			if (value === undefined) continue;
			const text = Array.isArray(value) ? value.join(', ') : String(value);
			validateHeaderName(name);
			validateHeaderValue(name, text);
			lines += `${name}: ${text}\r\n`;
		}
		// a header getter above can abort the request or select its final response
		if (this.#response !== response || this.isAborted) return;
		try {
			// latin1, as Node writes header bytes; a response that has ended throws
			response.cork(() => response.writeEarlyHints(Buffer.from(lines, 'latin1')));
		} catch {}
	}
	/** The final response has been selected, so no more early hints */
	endEarlyHints() {
		this.#response = undefined;
	}
}

// A push-based Readable: the uWS server pushes each request-body chunk (and the terminating null) in
// as it arrives off the socket, so consumers (streamToBuffer, future streaming deserializers) see a
// real stream instead of a pre-buffered blob. Extends Readable so it matches the RequestBody/
// BunRequestBody contract — on/pipe, `for await` async iteration, destroy() for abort handling.
// The server pauses the socket when push() reports a full buffer and resumes it through onRead.
export class UwsRequestBody extends Readable {
	onRead: (() => void) | undefined;
	_read() {
		this.onRead?.();
	}
	// a destroyed body is never read again, so a paused upload resumes and its rest is dropped
	_destroy(error: Error | null, callback: (error?: Error | null) => void) {
		this.onRead?.();
		callback(error);
	}
}

class RequestBody {
	#nodeRequest: IncomingMessage;
	#nodeResponse?: NodeServerResponse;
	constructor(nodeRequest: IncomingMessage, nodeResponse?: NodeServerResponse) {
		this.#nodeRequest = nodeRequest;
		this.#nodeResponse = nodeResponse;
	}
	on(event: string, listener: (...args: any[]) => void) {
		this.#nodeRequest.on(event, listener);
		return this;
	}
	pipe(destination: any, options?: any) {
		return this.#nodeRequest.pipe(destination, options);
	}
	destroy(error?: Error) {
		this.#nodeRequest.destroy(error);
	}
	afterResponse(callback: () => void): () => void {
		const response = this.#nodeResponse;
		if (!response || response.writableFinished || response.destroyed) {
			callback();
			return () => {};
		}
		const detach = () => {
			response.off('finish', done);
			response.off('close', done);
		};
		const done = () => {
			detach();
			callback();
		};
		response.once('finish', done);
		response.once('close', done);
		return detach;
	}
	// Delegate async iteration to the underlying request, which is natively
	// async-iterable. Without this, `for await (const chunk of request.body)`
	// throws `TypeError: body is not async iterable` (#1317).
	[Symbol.asyncIterator]() {
		return this.#nodeRequest[Symbol.asyncIterator]();
	}
}

class BunRequestBody {
	#webRequest: any;
	#readable: any; // lazily created Readable stream
	constructor(webRequest: any) {
		this.#webRequest = webRequest;
	}
	#getReadable() {
		if (!this.#readable) {
			const body = this.#webRequest.body;
			if (body) {
				this.#readable = Readable.fromWeb(body as any);
			} else {
				// No body — create an empty readable that immediately ends
				this.#readable = new Readable({
					read() {
						this.push(null);
					},
				});
			}
		}
		return this.#readable;
	}
	on(event: string, listener: (...args: any[]) => void) {
		this.#getReadable().on(event, listener);
		return this;
	}
	pipe(destination: any, options?: any) {
		return this.#getReadable().pipe(destination, options);
	}
	destroy(error?: Error) {
		this.#getReadable().destroy(error);
	}
	// Mirror RequestBody: delegate async iteration to the underlying Readable
	// (natively async-iterable) so `for await` consumers work on Bun too (#1317).
	[Symbol.asyncIterator]() {
		return this.#getReadable()[Symbol.asyncIterator]();
	}
}

class RequestHeaders {
	public asObject: Record<string, string | string[]>;

	constructor(asObject: Record<string, string | string[]>) {
		this.asObject = asObject;
	}

	set(name: string, value: string | string[]) {
		this.asObject[name.toLowerCase()] = value;
	}
	get(name: string): string | string[] | undefined {
		return this.asObject[name.toLowerCase()];
	}
	has(name: string): boolean {
		return Object.prototype.hasOwnProperty.call(this.asObject, name.toLowerCase());
	}
	[Symbol.iterator]() {
		return Object.entries(this.asObject)[Symbol.iterator]();
	}
	keys() {
		return Object.keys(this.asObject);
	}
	values() {
		return Object.values(this.asObject);
	}
	delete(name: string) {
		delete this.asObject[name.toLowerCase()];
	}
	forEach(callback: (value: string | string[], key: string, headers: RequestHeaders) => void) {
		for (const [key, value] of this) {
			callback(value, key, this);
		}
	}
}
