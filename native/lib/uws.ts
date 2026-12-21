import { isPromise } from 'node:util/types';
import { loadAddon } from './addon.ts';

/** Bytes uWebSockets accepts: a string (sent as UTF-8), an ArrayBuffer or a typed array. */
export type RecognizedString = string | ArrayBuffer | ArrayBufferView;

/** An opaque handle for a listening socket; `false` when listening failed. */
export type ListenSocket = object;

/** The context an upgrade handler receives, valid only for upgrading that handler's response. */
export type UpgradeContext = object;

export type RouteHandler = (res: HttpResponse, req: HttpRequest) => unknown;

/**
 * A batched route handler: the request arrives as plain values in one call, so the handler may
 * keep them past `await`. `method` keeps the client's case; `query` is undefined without a `?`.
 * `headers` is a flat `[name, value, ...]` array with lowercased names, or with `headerBlock: true`
 * one `"name\0value\0..."` string. `remoteAddress` holds the address bytes (as
 * `HttpResponse.getRemoteAddress` returns them) when the route asked for it.
 */
export type BatchRouteHandler = (
	res: HttpResponse,
	method: string,
	url: string,
	query: string | undefined,
	headers: string[] | string,
	remoteAddress: ArrayBuffer | undefined
) => unknown;

export interface BatchRouteOptions {
	headerBlock?: boolean;
	remoteAddress?: boolean;
}

export interface WebSocketBehavior<UserData> {
	maxPayloadLength?: number;
	/** Seconds: 0 disables the timeout, otherwise 8 to 960. */
	idleTimeout?: number;
	maxBackpressure?: number;
	/** Only `DISABLED`: per-message deflate is not implemented. */
	compression?: number;
	closeOnBackpressureLimit?: boolean;
	sendPingsAutomatically?: boolean;
	upgrade?: (res: HttpResponse, req: HttpRequest, context: UpgradeContext) => unknown;
	open?: (ws: WebSocket<UserData>) => unknown;
	message?: (ws: WebSocket<UserData>, message: ArrayBuffer, isBinary: boolean) => unknown;
	drain?: (ws: WebSocket<UserData>) => unknown;
	close?: (ws: WebSocket<UserData>, code: number, message: ArrayBuffer) => unknown;
}

export interface AppOptions {
	key_file_name?: string;
	cert_file_name?: string;
	/**
	 * Read a PROXY protocol v1 or v2 header at the start of each connection, if it sends one, and keep its
	 * bytes for `getProxyHeader()`. Only for a listener no one but the fronting proxy can reach: whatever
	 * reaches it can claim any client.
	 */
	proxyProtocol?: boolean;
	/**
	 * Given any of these three, in milliseconds, the app times what it waits for from a client as Node's
	 * `http.Server` does with the options of the same names, in place of uWebSockets' deadline (8 to 12 seconds
	 * without a request byte, and a minimum upload rate of 16 KiB/s): `headersTimeout` and `requestTimeout`
	 * from a request's start (the connection's open, or its first byte after the previous exchange) until its
	 * headers, and its whole body, have arrived, whether the app reads that body or not; `keepAliveTimeout`
	 * from an exchange's end until the next request begins. 0 is none. An omitted one takes Node's default:
	 * 5000, `Math.min(60000, requestTimeout)` and 300000. A connection closes within 4 seconds after its
	 * deadline, never before it.
	 */
	keepAliveTimeout?: number;
	headersTimeout?: number;
	requestTimeout?: number;
}

type HttpMethodName = 'get' | 'post' | 'options' | 'del' | 'patch' | 'put' | 'head' | 'connect' | 'trace' | 'any';

export type TemplatedApp = {
	[method in HttpMethodName]: (pattern: RecognizedString, handler: RouteHandler) => TemplatedApp;
} & {
	ws<UserData>(pattern: RecognizedString, behavior: WebSocketBehavior<UserData>): TemplatedApp;
	listen(port: number, cb: (listenSocket: ListenSocket | false) => void): TemplatedApp;
	listen(host: string, port: number, cb: (listenSocket: ListenSocket | false) => void): TemplatedApp;
	listen(port: number, options: number, cb: (listenSocket: ListenSocket | false) => void): TemplatedApp;
	listen(host: string, port: number, options: number, cb: (listenSocket: ListenSocket | false) => void): TemplatedApp;
	listen_unix(cb: (listenSocket: ListenSocket | false) => void, path: RecognizedString): TemplatedApp;
	close(): TemplatedApp;
	route(
		method: HttpMethodName,
		pattern: RecognizedString,
		handler: BatchRouteHandler,
		options?: BatchRouteOptions
	): TemplatedApp;
};

type Handle = number;

interface NativeHooks {
	request(routeId: number, h: Handle): void;
	requestBatch(
		routeId: number,
		h: Handle,
		method: string,
		url: string,
		query: string | undefined,
		headers: string[] | string,
		remoteAddress: ArrayBuffer | undefined
	): void;
	aborted(h: Handle): void;
	writable(h: Handle, offset: number): boolean;
	wsUpgrade(routeId: number, h: Handle, context: UpgradeContext): void;
	wsOpen(routeId: number, h: Handle): void;
	wsMessage(h: Handle, message: ArrayBuffer, isBinary: boolean): void;
	wsDrain(h: Handle): void;
	wsClose(h: Handle, code: number, message: ArrayBuffer): void;
}

interface NativeBinding {
	init(hooks: NativeHooks): void;
	appCreate(proxyProtocol: boolean): number;
	appReceiveDeadlines(appId: number, keepAliveTimeout: number, headersTimeout: number, requestTimeout: number): void;
	appRoute(
		appId: number,
		method: number,
		pattern: RecognizedString,
		routeId: number,
		mode: number,
		remoteAddress: boolean
	): void;
	appWs(
		appId: number,
		pattern: RecognizedString,
		routeId: number,
		maxPayloadLength: number | undefined,
		idleTimeout: number | undefined,
		maxBackpressure: number | undefined,
		closeOnBackpressureLimit: boolean | undefined,
		sendPingsAutomatically: boolean | undefined,
		hasUpgrade: boolean,
		hasMessage: boolean,
		hasDrain: boolean
	): void;
	appListen(
		appId: number,
		host: string,
		port: number,
		options: number,
		cb: (listenSocket: ListenSocket | false) => void
	): void;
	appListenUnix(appId: number, path: RecognizedString, cb: (listenSocket: ListenSocket | false) => void): void;
	appClose(appId: number): void;
	appFree(appId: number): void;
	appIdle(appId: number): boolean;
	listenSocketClose(listenSocket: ListenSocket): void;
	socketLocalPort(listenSocket: ListenSocket): number;
	reqGetUrl(): string;
	reqGetQuery(key?: RecognizedString): string | undefined;
	reqGetMethod(): string;
	reqGetCaseSensitiveMethod(): string;
	reqGetHeader(name: RecognizedString): string;
	reqGetParameter(index: number | RecognizedString): string | undefined;
	reqHeaders(): string[];
	reqGetProxyHeader(): ArrayBuffer | undefined;
	resWriteStatus(h: Handle, status: RecognizedString): void;
	resWriteEarlyHints(h: Handle, headerLines: RecognizedString): boolean;
	resWriteHeader(h: Handle, key: RecognizedString, value: RecognizedString): void;
	resWrite(h: Handle, data: RecognizedString): boolean;
	resEnd(h: Handle, data: RecognizedString | undefined, closeConnection: boolean): void;
	resEndWithoutBody(h: Handle, reportedContentLength: number | undefined, closeConnection: boolean): void;
	resTryEnd(h: Handle, data: RecognizedString, totalSize: number): [boolean, boolean];
	resCork(h: Handle, fn: () => void): void;
	resRespond(
		h: Handle,
		statusAndHeaders: RecognizedString,
		body: RecognizedString | undefined,
		closeConnection: boolean
	): void;
	resRespondHeaders(
		h: Handle,
		status: RecognizedString,
		headers: RecognizedString[],
		body: RecognizedString | undefined,
		closeConnection: boolean
	): void;
	resClose(h: Handle): void;
	resGetRemoteAddress(h: Handle): ArrayBuffer;
	resGetProxyHeader(h: Handle): ArrayBuffer | undefined;
	resGetConnectionData(h: Handle): object | undefined;
	resSetConnectionData(h: Handle, value: object | undefined): void;
	resGetWriteOffset(h: Handle): number;
	resPause(h: Handle): void;
	resResume(h: Handle): void;
	resOnData(h: Handle, fn: (chunk: ArrayBuffer, isLast: boolean, aborted?: boolean) => void): void;
	resOnWritable(h: Handle): void;
	resUpgrade(
		h: Handle,
		secWebSocketKey: RecognizedString,
		secWebSocketProtocol: RecognizedString,
		secWebSocketExtensions: RecognizedString,
		context: UpgradeContext
	): void;
	wsSend(h: Handle, message: RecognizedString, isBinary: boolean, compress: boolean): number;
	wsEnd(h: Handle, code?: number, shortMessage?: RecognizedString): void;
	wsClose(h: Handle): void;
	wsPing(h: Handle, message?: RecognizedString): number;
	wsGetBufferedAmount(h: Handle): number;
	wsGetRemoteAddress(h: Handle): ArrayBuffer;
	readOutlivesResponse?: boolean;
}

const native = loadAddon().uws as NativeBinding;

// A response whose request body is still arriving keeps pause(), resume() and close() after it completes, until
// the body ends, and completing it leaves a paused read paused. An older addon resumes reading at completion
// and retires the handle, so there pause and resume do nothing once the response is released.
const readOutlivesResponse = native.readOutlivesResponse === true;

const SLOT = 0x1000000;
const RESPONSE_GONE =
	'uWS.HttpResponse must not be accessed after uWS.HttpResponse.onAborted callback, or after a successful response.';
const liveResponses: (HttpResponse | undefined)[] = [];
const liveSockets: (WebSocket<unknown> | undefined)[] = [];
const socketRoutes: (WebSocketRoute | undefined)[] = [];
// Native routes call back by index. A table holds an app's handlers only while the app serves, so a
// closed app, and anything its handlers reach, can be collected.
interface HandlerTable<T> {
	handlers: (T | undefined)[];
	free: number[];
}
const routes: HandlerTable<RouteHandler> = { handlers: [], free: [] };
const batchRoutes: HandlerTable<BatchRouteHandler> = { handlers: [], free: [] };
// A WebSocket route's callbacks, read once when the route is added and called on its behavior, kept
// apart from the behavior so that nothing a callback can reach changes them.
type WebSocketRoute = Pick<WebSocketBehavior<any>, (typeof WEBSOCKET_CALLBACKS)[number]> & {
	behavior: WebSocketBehavior<any>;
};
const wsRoutes: HandlerTable<WebSocketRoute> = { handlers: [], free: [] };

// What a collected app leaves to release. It must not reach the app or its handlers, since the
// registry holds it strongly.
interface AppLease {
	id: number;
	serving: boolean;
	collected: boolean;
	listeners: Set<ListenSocket>;
	slots: [HandlerTable<unknown>, number][];
}
function freeApp(lease: AppLease) {
	native.appFree(lease.id);
	for (const [table, index] of lease.slots) {
		table.handlers[index] = undefined;
		table.free.push(index);
	}
}
// The dispatch tables hold a serving app's handlers, and through any handler that references it,
// the app. Once its last listen socket and connection have closed nothing can be dispatched to
// them, so they are dropped then, and an app that was already collected is freed.
const draining = new Set<AppLease>();
let drainTimer: ReturnType<typeof setInterval> | undefined;
function releaseIdleApps() {
	for (const lease of draining) {
		if (!native.appIdle(lease.id)) {
			continue;
		}
		draining.delete(lease);
		if (lease.collected) {
			freeApp(lease);
		} else {
			lease.serving = false;
			for (const [table, index] of lease.slots) {
				table.handlers[index] = undefined;
			}
		}
	}
	if (draining.size === 0) {
		clearInterval(drainTimer);
		drainTimer = undefined;
	}
}
function drainWhenIdle(lease: AppLease) {
	draining.add(lease);
	drainTimer ??= setInterval(releaseIdleApps, 1000).unref();
}
// A serving app is freed by releaseIdleApps, which its last listen socket's close schedules.
const apps = new FinalizationRegistry<AppLease>((lease) => {
	lease.collected = true;
	if (!lease.serving) {
		draining.delete(lease);
		freeApp(lease);
	}
});
const listenerApps = new WeakMap<ListenSocket, AppLease>();
let pendingUserData: unknown;

// Native code answers for whichever request it is dispatching, and drains microtasks only after
// the handler returns, so each request gets its own object that stops working when its handler does.
let activeRequest: HttpRequest | undefined;

/** The request; valid only synchronously inside its route handler. */
export class HttpRequest {
	#check(): void {
		if (activeRequest !== this) {
			throw new Error('uWS.HttpRequest must not be accessed after await or route handler return.');
		}
	}
	getUrl(): string {
		this.#check();
		return native.reqGetUrl();
	}
	getQuery(): string | undefined;
	getQuery(key: RecognizedString): string | undefined;
	getQuery(key?: RecognizedString): string | undefined {
		this.#check();
		return key === undefined ? native.reqGetQuery() : native.reqGetQuery(key);
	}
	/**
	 * The method, lowercased. uWebSockets lowercases it in place, so `getCaseSensitiveMethod` returns
	 * the lowercased method once this has run.
	 */
	getMethod(): string {
		this.#check();
		return native.reqGetMethod();
	}
	getCaseSensitiveMethod(): string {
		this.#check();
		return native.reqGetCaseSensitiveMethod();
	}
	/** A header's value, decoded as UTF-8 as `forEach` does, or `''` when absent. `name` must be lowercase. */
	getHeader(name: RecognizedString): string {
		this.#check();
		return native.reqGetHeader(name);
	}
	/** A route parameter, by position or by its `:name` in the route pattern; undefined if absent. */
	getParameter(index: number | RecognizedString): string | undefined {
		this.#check();
		return native.reqGetParameter(index);
	}
	/** As `HttpResponse.getProxyHeader()`, for the connection this request arrived on. */
	getProxyHeader(): ArrayBuffer | undefined {
		this.#check();
		return native.reqGetProxyHeader();
	}
	/** Calls `cb` once per header line, repeats included, with lowercased names. */
	forEach(cb: (key: string, value: string) => void): void {
		this.#check();
		const headers = native.reqHeaders();
		for (let index = 0; index < headers.length; index += 2) {
			cb(headers[index], headers[index + 1]);
		}
	}
}

let runAborted: (response: HttpResponse) => void;
let runWritable: (response: HttpResponse, offset: number) => boolean;

export class HttpResponse {
	readonly #handle: Handle;
	#onAborted: (() => void) | undefined;
	#onWritable: ((offset: number) => boolean) | undefined;

	constructor(handle: Handle) {
		this.#handle = handle;
	}
	get handle(): Handle {
		return this.#handle;
	}
	// The slot may already hold a later response.
	#release(): void {
		if (liveResponses[this.#handle % SLOT] === this) {
			liveResponses[this.#handle % SLOT] = undefined;
		}
	}
	writeStatus(status: RecognizedString): HttpResponse {
		native.resWriteStatus(this.#handle, status);
		return this;
	}
	/**
	 * Sends a 103 Early Hints response ahead of the status, with header lines each ending in CRLF, which the
	 * caller has validated. Returns false, sending nothing, once the status has been written.
	 */
	writeEarlyHints(headerLines: RecognizedString): boolean {
		// an addon built before this existed sends no hints, which a client may always go without
		if (typeof native.resWriteEarlyHints !== 'function') return false;
		return native.resWriteEarlyHints(this.#handle, headerLines);
	}
	writeHeader(key: RecognizedString, value: RecognizedString): HttpResponse {
		native.resWriteHeader(this.#handle, key, value);
		return this;
	}
	/** Writes a chunk; `false` means it was buffered under backpressure. */
	write(chunk: RecognizedString): boolean {
		return native.resWrite(this.#handle, chunk);
	}
	end(body?: RecognizedString, closeConnection?: boolean): HttpResponse {
		native.resEnd(this.#handle, body, !!closeConnection);
		this.#release();
		return this;
	}
	endWithoutBody(reportedContentLength?: number, closeConnection?: boolean): HttpResponse {
		native.resEndWithoutBody(this.#handle, reportedContentLength, !!closeConnection);
		this.#release();
		return this;
	}
	/** Returns `[ok, hasResponded]`. */
	tryEnd(fullBodyOrChunk: RecognizedString, totalSize: number): [boolean, boolean] {
		const result = native.resTryEnd(this.#handle, fullBodyOrChunk, totalSize);
		if (result[1]) {
			this.#release();
		}
		return result;
	}
	cork(cb: () => void): HttpResponse {
		native.resCork(this.#handle, cb);
		return this;
	}
	close(): HttpResponse {
		if (readOutlivesResponse || liveResponses[this.#handle % SLOT] === this) native.resClose(this.#handle);
		this.#release();
		return this;
	}
	onAborted(handler: () => void): HttpResponse {
		if (liveResponses[this.#handle % SLOT] !== this) {
			throw new Error(RESPONSE_GONE);
		}
		requireFunction(handler, 'onAborted');
		this.#onAborted = handler;
		return this;
	}
	onData(handler: (chunk: ArrayBuffer, isLast: boolean, aborted?: boolean) => void): HttpResponse {
		native.resOnData(this.#handle, handler);
		return this;
	}
	onWritable(handler: (offset: number) => boolean): HttpResponse {
		requireFunction(handler, 'onWritable');
		native.resOnWritable(this.#handle);
		this.#onWritable = handler;
		return this;
	}
	getRemoteAddress(): ArrayBuffer {
		return native.resGetRemoteAddress(this.#handle);
	}
	/**
	 * A copy of the PROXY protocol header the connection began with, or undefined: see
	 * `AppOptions.proxyProtocol`. Every request on the connection sees the same header.
	 */
	getProxyHeader(): ArrayBuffer | undefined {
		return native.resGetProxyHeader(this.#handle);
	}
	/**
	 * The value `setConnectionData` stored for the connection this response is on, or undefined. Every request
	 * on the connection, and its upgrade request, sees the same value.
	 */
	getConnectionData(): object | undefined {
		return native.resGetConnectionData(this.#handle);
	}
	/**
	 * Keeps an object (or function) for the connection this response is on, until the connection closes or
	 * upgrades, or another value or undefined replaces it.
	 */
	setConnectionData(value: object | undefined): HttpResponse {
		native.resSetConnectionData(this.#handle, value);
		return this;
	}
	getWriteOffset(): number {
		return native.resGetWriteOffset(this.#handle);
	}
	/**
	 * Stops reading the request body; queued output keeps draining. After the response completes, it still
	 * pauses and resumes the body until the body ends, and completing the response leaves a paused read paused.
	 */
	pause(): HttpResponse {
		if (readOutlivesResponse || liveResponses[this.#handle % SLOT] === this) native.resPause(this.#handle);
		return this;
	}
	resume(): HttpResponse {
		if (readOutlivesResponse || liveResponses[this.#handle % SLOT] === this) native.resResume(this.#handle);
		return this;
	}
	upgrade<UserData>(
		userData: UserData,
		secWebSocketKey: RecognizedString,
		secWebSocketProtocol: RecognizedString,
		secWebSocketExtensions: RecognizedString,
		context: UpgradeContext
	): void {
		// Native retires the response before it runs open inline, or throws having left it live.
		const owner = liveResponse(this.#handle);
		if (owner !== undefined) {
			liveResponses[this.#handle % SLOT] = undefined;
		}
		pendingUserData = userData;
		try {
			native.resUpgrade(this.#handle, secWebSocketKey, secWebSocketProtocol, secWebSocketExtensions, context);
		} catch (error) {
			if (owner !== undefined) {
				liveResponses[this.#handle % SLOT] = owner;
			}
			throw error;
		} finally {
			pendingUserData = undefined;
		}
	}
	/**
	 * Batched response in one native call: `statusAndHeaders` is the status line, optionally followed
	 * by pre-rendered `"\r\nName: value"` header lines.
	 */
	respond(statusAndHeaders: RecognizedString, body?: RecognizedString, closeConnection?: boolean): void {
		native.resRespond(this.#handle, statusAndHeaders, body, !!closeConnection);
		this.#release();
	}
	/** Batched response in one native call: a status line, a flat `[name, value, ...]` array and a body. */
	respondHeaders(
		status: RecognizedString,
		headers: RecognizedString[],
		body?: RecognizedString,
		closeConnection?: boolean
	): void {
		native.resRespondHeaders(this.#handle, status, headers, body, !!closeConnection);
		this.#release();
	}

	static {
		// The native hooks reach a response's handlers through these, which stay out of the API.
		runAborted = (response) => {
			const handler = response.#onAborted;
			if (handler !== undefined) {
				handler();
			}
		};
		runWritable = (response, offset) => {
			const handler = response.#onWritable;
			return handler === undefined ? true : handler(offset);
		};
	}
}

export class WebSocket<UserData> {
	readonly #handle: Handle;
	readonly #userData: UserData;
	readonly behavior: WebSocketBehavior<UserData>;

	constructor(handle: Handle, userData: UserData, behavior: WebSocketBehavior<UserData>) {
		this.#handle = handle;
		this.#userData = userData;
		this.behavior = behavior;
	}
	get handle(): Handle {
		return this.#handle;
	}
	getUserData(): UserData {
		return this.#userData;
	}
	/** Returns 1 when sent, 0 when buffered under backpressure, 2 when dropped. */
	send(message: RecognizedString, isBinary?: boolean, compress?: boolean): number {
		return native.wsSend(this.#handle, message, !!isBinary, !!compress);
	}
	end(code?: number, shortMessage?: RecognizedString): void {
		native.wsEnd(this.#handle, code, shortMessage);
	}
	close(): void {
		native.wsClose(this.#handle);
	}
	ping(message?: RecognizedString): number {
		return native.wsPing(this.#handle, message);
	}
	getBufferedAmount(): number {
		return native.wsGetBufferedAmount(this.#handle);
	}
	getRemoteAddress(): ArrayBuffer {
		return native.wsGetRemoteAddress(this.#handle);
	}
}

function liveResponse(h: Handle): HttpResponse | undefined {
	const response = liveResponses[h % SLOT];
	return response !== undefined && response.handle === h ? response : undefined;
}

function liveSocket(h: Handle): WebSocket<unknown> | undefined {
	const socket = liveSockets[h % SLOT];
	return socket !== undefined && socket.handle === h ? socket : undefined;
}

function requireFunction(handler: unknown, method: string): void {
	if (typeof handler !== 'function') {
		throw new TypeError(`${method} requires a function`);
	}
}
const WEBSOCKET_CALLBACKS = ['upgrade', 'open', 'message', 'drain', 'close'] as const;
// Function.prototype.call, captured at load, so replacing Reflect.apply or a callback's own call
// later cannot change how a callback is invoked.
const callFunction = Reflect.apply(Function.prototype.bind, Function.prototype.call, [Function.prototype.call]) as <
	A extends unknown[],
>(
	fn: (...args: A) => unknown,
	receiver: unknown,
	...args: A
) => unknown;

const promiseThen = Promise.prototype.then;

// A route or upgrade handler that rejects has the response it left pending closed, so its client is
// not left waiting, and the rejection is passed on to unhandledRejection. As with await, a thenable's then
// is read once, and a then getter or call that throws counts as a rejection.
function closeOnRejection(result: unknown, response: HttpResponse, h: Handle): void {
	if ((typeof result !== 'object' || result === null) && typeof result !== 'function') {
		return;
	}
	let then: unknown;
	try {
		then = (result as PromiseLike<unknown>).then;
	} catch (error) {
		result = Promise.reject(error);
		then = promiseThen;
	}
	if (typeof then !== 'function') {
		return;
	}
	if (then !== promiseThen) {
		const thenable = result;
		result = new Promise((resolve, reject) => Reflect.apply(then, thenable, [resolve, reject]));
	} else if (liveResponses[h % SLOT] !== response && isPromise(result)) {
		// Nothing is left to close, and a promise's rejection reaches unhandledRejection unaided.
		return;
	}
	const close = (error: unknown): never => {
		if (liveResponses[h % SLOT] === response) {
			response.close();
		}
		throw error;
	};
	try {
		Reflect.apply(promiseThen, result, [undefined, close]);
	} catch (error) {
		Reflect.apply(promiseThen, Promise.reject(error), [undefined, close]);
	}
}

function openResponse(h: Handle): HttpResponse {
	const response = new HttpResponse(h);
	liveResponses[h % SLOT] = response;
	return response;
}

native.init({
	request(routeId, h) {
		const request = new HttpRequest();
		const previous = activeRequest;
		activeRequest = request;
		const response = openResponse(h);
		let result: unknown;
		try {
			result = routes.handlers[routeId]!(response, request);
		} finally {
			activeRequest = previous;
		}
		closeOnRejection(result, response, h);
	},
	requestBatch(routeId, h, method, url, query, headers, remoteAddress) {
		const response = openResponse(h);
		closeOnRejection(batchRoutes.handlers[routeId]!(response, method, url, query, headers, remoteAddress), response, h);
	},
	aborted(h) {
		const response = liveResponse(h);
		if (response === undefined) {
			return;
		}
		liveResponses[h % SLOT] = undefined;
		runAborted(response);
	},
	writable(h, offset) {
		const response = liveResponse(h);
		return response === undefined ? true : runWritable(response, offset);
	},
	wsUpgrade(routeId, h, context) {
		const response = openResponse(h);
		const route = wsRoutes.handlers[routeId]!;
		const request = new HttpRequest();
		const previous = activeRequest;
		activeRequest = request;
		let result: unknown;
		try {
			result = route.upgrade!(response, request, context);
		} finally {
			activeRequest = previous;
		}
		closeOnRejection(result, response, h);
	},
	wsOpen(routeId, h) {
		const route = wsRoutes.handlers[routeId]!;
		const userData = pendingUserData === undefined ? {} : pendingUserData;
		const socket = new WebSocket(h, userData, route.behavior);
		liveSockets[h % SLOT] = socket;
		socketRoutes[h % SLOT] = route;
		route.open?.(socket);
	},
	wsMessage(h, message, isBinary) {
		const socket = liveSocket(h);
		if (socket !== undefined) {
			socketRoutes[h % SLOT]!.message!(socket, message, isBinary);
		}
	},
	wsDrain(h) {
		const socket = liveSocket(h);
		if (socket !== undefined) {
			socketRoutes[h % SLOT]!.drain!(socket);
		}
	},
	wsClose(h, code, message) {
		const socket = liveSocket(h);
		if (socket === undefined) {
			return;
		}
		const route = socketRoutes[h % SLOT]!;
		liveSockets[h % SLOT] = undefined;
		socketRoutes[h % SLOT] = undefined;
		route.close?.(socket, code, message);
	},
});

const METHODS: Record<HttpMethodName, number> = {
	get: 0,
	post: 1,
	options: 2,
	del: 3,
	patch: 4,
	put: 5,
	head: 6,
	connect: 7,
	trace: 8,
	any: 9,
};

const ROUTE_MODE_PLAIN = 0;
const ROUTE_MODE_BATCH_HEADER_ARRAY = 1;
const ROUTE_MODE_BATCH_HEADER_BLOCK = 2;

/** The app's [keepAliveTimeout, headersTimeout, requestTimeout] when it sets any, checked as Node checks them. */
function receiveDeadlines(options: AppOptions | undefined): [number, number, number] | undefined {
	if (!options) return undefined;
	const { keepAliveTimeout = 5000, requestTimeout = 300000 } = options;
	if (
		options.keepAliveTimeout === undefined &&
		options.headersTimeout === undefined &&
		options.requestTimeout === undefined
	) {
		return undefined;
	}
	const headersTimeout = options.headersTimeout ?? Math.min(60000, requestTimeout);
	for (const [name, value] of [
		['keepAliveTimeout', keepAliveTimeout],
		['headersTimeout', headersTimeout],
		['requestTimeout', requestTimeout],
	] as const) {
		if (!Number.isSafeInteger(value) || value < 0) {
			throw new RangeError(`${name} must be a non-negative integer number of milliseconds`);
		}
	}
	if (headersTimeout > 0 && requestTimeout > 0 && headersTimeout > requestTimeout) {
		throw new RangeError('headersTimeout must not be greater than requestTimeout');
	}
	return [keepAliveTimeout, headersTimeout, requestTimeout];
}

/** Creates a plain-HTTP app. TLS is not built: pass the TLS options to fail loudly. */
export function App(options?: AppOptions): TemplatedApp {
	if (options?.key_file_name || options?.cert_file_name) {
		throw new Error("Harper's uWS binding is built without TLS; terminate TLS in front of it");
	}
	const deadlines = receiveDeadlines(options);
	// an addon built before these options existed (a checkout's stale build) would ignore them
	if (
		(deadlines && typeof native.appReceiveDeadlines !== 'function') ||
		(options?.proxyProtocol &&
			(typeof native.resSetConnectionData !== 'function' || typeof native.resGetConnectionData !== 'function'))
	) {
		throw new Error("Harper's native addon predates these App options; rebuild it with npm run build:native");
	}
	const lease: AppLease = {
		id: native.appCreate(options?.proxyProtocol === true),
		serving: false,
		collected: false,
		listeners: new Set(),
		slots: [],
	};
	if (deadlines) native.appReceiveDeadlines(lease.id, ...deadlines);
	const owned: unknown[] = [];
	// Native close runs abort and close callbacks while it walks the app's sockets and contexts; a
	// change made from one would be undone when close returns, or would reallocate what it walks.
	let closing = false;
	const assertNotClosing = () => {
		if (closing) {
			throw new Error('uWS.App cannot be changed from a callback that its close() runs');
		}
	};
	const register = <T>(table: HandlerTable<T>, handler: T, registerNative: (index: number) => void) => {
		assertNotClosing();
		const index = table.free.pop() ?? table.handlers.push(undefined) - 1;
		try {
			registerNative(index);
		} catch (error) {
			table.free.push(index);
			throw error;
		}
		lease.slots.push([table, index]);
		owned.push(handler);
		if (lease.serving) {
			table.handlers[index] = handler;
		}
	};
	const serve = (serving: boolean) => {
		lease.serving = serving;
		for (let index = 0; index < owned.length; index++) {
			const [table, slot] = lease.slots[index];
			table.handlers[slot] = serving ? owned[index] : undefined;
		}
	};
	const onListen = (cb: (listenSocket: ListenSocket | false) => void) => (socket: ListenSocket | false) => {
		if (socket) {
			listenerApps.set(socket, lease);
			lease.listeners.add(socket);
			draining.delete(lease);
			serve(true);
		}
		cb(socket);
	};
	const app = {
		ws<UserData>(pattern: RecognizedString, behavior: WebSocketBehavior<UserData>) {
			if (behavior.compression !== undefined && behavior.compression !== DISABLED) {
				throw new RangeError(
					"Harper's uWS binding does not implement per-message deflate: compression must be DISABLED"
				);
			}
			// A getter read again could pass validation and later return something else.
			const { upgrade, open, message, drain, close } = behavior;
			const callbacks = { upgrade, open, message, drain, close };
			for (const name of WEBSOCKET_CALLBACKS) {
				if (callbacks[name] !== undefined) {
					requireFunction(callbacks[name], `ws ${name}`);
				}
			}
			// Function.prototype.bind would read each callback's name and length.
			const route: WebSocketRoute = {
				behavior,
				upgrade: upgrade && ((res, req, context) => callFunction(upgrade, behavior, res, req, context)),
				open: open && ((ws) => callFunction(open, behavior, ws)),
				message: message && ((ws, data, isBinary) => callFunction(message, behavior, ws, data, isBinary)),
				drain: drain && ((ws) => callFunction(drain, behavior, ws)),
				close: close && ((ws, code, data) => callFunction(close, behavior, ws, code, data)),
			};
			register(wsRoutes, route, (index) =>
				native.appWs(
					lease.id,
					pattern,
					index,
					behavior.maxPayloadLength,
					behavior.idleTimeout,
					behavior.maxBackpressure,
					behavior.closeOnBackpressureLimit,
					behavior.sendPingsAutomatically,
					upgrade !== undefined,
					message !== undefined,
					drain !== undefined
				)
			);
			return app;
		},
		listen(...args: unknown[]) {
			assertNotClosing();
			const cb = args.pop();
			const host = typeof args[0] === 'string' ? (args.shift() as string) : '';
			if (typeof cb !== 'function' || args.length < 1 || args.length > 2) {
				throw new TypeError('listen expects ([host], port, [options], callback)');
			}
			native.appListen(
				lease.id,
				host,
				args[0] as number,
				(args.length === 2 ? args[1] : 0) as number,
				onListen(cb as (listenSocket: ListenSocket | false) => void)
			);
			return app;
		},
		listen_unix(cb: (listenSocket: ListenSocket | false) => void, path: RecognizedString) {
			assertNotClosing();
			requireFunction(cb, 'listen_unix');
			native.appListenUnix(lease.id, path, onListen(cb));
			return app;
		},
		close() {
			if (closing) {
				return app;
			}
			closing = true;
			try {
				native.appClose(lease.id);
			} finally {
				closing = false;
			}
			for (const socket of lease.listeners) {
				listenerApps.delete(socket);
			}
			lease.listeners.clear();
			serve(false);
			return app;
		},
		route(
			method: HttpMethodName,
			pattern: RecognizedString,
			handler: BatchRouteHandler,
			{ headerBlock = false, remoteAddress = false }: BatchRouteOptions = {}
		) {
			const code = typeof method === 'string' && Object.hasOwn(METHODS, method) ? METHODS[method] : undefined;
			if (code === undefined) {
				throw new TypeError(
					`Unknown method ${typeof method === 'string' ? method : typeof method}: expected one of ${Object.keys(METHODS).join(', ')}`
				);
			}
			requireFunction(handler, 'route');
			register(batchRoutes, handler, (index) =>
				native.appRoute(
					lease.id,
					code,
					pattern,
					index,
					headerBlock ? ROUTE_MODE_BATCH_HEADER_BLOCK : ROUTE_MODE_BATCH_HEADER_ARRAY,
					remoteAddress
				)
			);
			return app;
		},
	} as TemplatedApp;
	for (const [name, code] of Object.entries(METHODS) as [HttpMethodName, number][]) {
		app[name] = (pattern: RecognizedString, handler: RouteHandler) => {
			requireFunction(handler, name);
			register(routes, handler, (index) => native.appRoute(lease.id, code, pattern, index, ROUTE_MODE_PLAIN, false));
			return app;
		};
	}
	apps.register(app, lease);
	return app;
}

/** Closes a listen socket; a no-op once it or its app is closed. */
export function us_listen_socket_close(listenSocket: ListenSocket): void {
	native.listenSocketClose(listenSocket);
	const lease = listenerApps.get(listenSocket);
	if (lease === undefined) {
		return;
	}
	listenerApps.delete(listenSocket);
	lease.listeners.delete(listenSocket);
	if (lease.listeners.size === 0 && lease.serving) {
		drainWhenIdle(lease);
	}
}

/** The port a listen socket is bound to; throws once it or its app is closed. */
export function us_socket_local_port(listenSocket: ListenSocket): number {
	return native.socketLocalPort(listenSocket);
}

/** `listen` option: fail instead of sharing the port with another process (no SO_REUSEPORT). */
export const LIBUS_LISTEN_EXCLUSIVE_PORT = 1;
export const DISABLED = 0;
