/**
 * Runs `server.upgrade()` middleware on a uWS-served WebSocket handshake, before it completes. The
 * middleware is written against Node's `(request: IncomingMessage, socket: net.Socket, head)`, so it
 * gets stand-ins of that shape: what it writes to the socket before ending it is the response that
 * refuses the handshake, and the handshake completes when the chain reaches Harper's own WebSocket
 * upgrade (or its end). A connection cannot be handed to another server on uWS, which is why a
 * mirror whose port has such middleware is served by Node (threadServer.ts's listenOnUwsServer).
 */
import { EventEmitter } from 'node:events';
import { STATUS_CODES, validateHeaderName, validateHeaderValue } from 'node:http';
import { errorForLog, warn } from '../../utility/logging/harper_logger.ts';
import type { UwsHandshake, UwsUpgrade } from './uwsServer.ts';

/** Set on the request a uWS handshake's middleware sees; the chain's end accepts through it. */
export const UWS_HANDSHAKE = Symbol('uwsHandshake');

const EMPTY_HEAD = Buffer.alloc(0);
const SWITCHING_PROTOCOLS = /^HTTP\/1\.[01] 101 /;
let warnedTakeover = false;

/** The net.Socket surface upgrade middleware uses to answer a handshake or drop it. */
class UpgradeSocket extends EventEmitter {
	remoteAddress: string;
	remotePort = 0;
	destroyed = false;
	writable = true;
	readable = true;
	#handshake: UwsHandshake;
	#written: Buffer[] = [];
	constructor(handshake: UwsHandshake, remoteAddress: string) {
		super();
		this.#handshake = handshake;
		this.remoteAddress = remoteAddress;
	}
	write(data: any, encoding?: any, callback?: any): boolean {
		if (typeof encoding === 'function') {
			callback = encoding;
			encoding = undefined;
		}
		if (this.destroyed) {
			if (callback) process.nextTick(callback, new Error('This socket has been ended by the other party'));
			return false;
		}
		if (!this.#handshake.settled) {
			this.#written.push(Buffer.isBuffer(data) ? data : Buffer.from(data, encoding ?? 'utf8'));
			// a server taking the connection over answers 101 and keeps the socket, so this is the only sign
			if (SWITCHING_PROTOCOLS.test(Buffer.concat(this.#written).toString('latin1', 0, 13))) this.#takenOver();
		}
		if (callback) process.nextTick(callback);
		return true;
	}
	end(data?: any, encoding?: any, callback?: any): this {
		if (typeof data === 'function') {
			callback = data;
			data = undefined;
		} else if (typeof encoding === 'function') {
			callback = encoding;
			encoding = undefined;
		}
		if (data != null) this.write(data, encoding);
		this.#finish();
		if (callback) process.nextTick(callback);
		return this;
	}
	destroy(): this {
		this.#finish();
		return this;
	}
	destroySoon(): void {
		this.end();
	}
	setTimeout(): this {
		return this;
	}
	setNoDelay(): this {
		return this;
	}
	setKeepAlive(): this {
		return this;
	}
	pause(): this {
		return this;
	}
	resume(): this {
		return this;
	}
	ref(): this {
		return this;
	}
	unref(): this {
		return this;
	}
	#finish(): void {
		if (this.destroyed) return;
		this.destroyed = true;
		this.writable = this.readable = false;
		const handshake = this.#handshake;
		if (handshake.settled) handshake.close();
		else {
			const response = parseResponse(Buffer.concat(this.#written));
			if (response) handshake.reject(response.statusLine, response.headers, response.body);
			else handshake.close();
		}
		this.emit('close', false);
	}
	#takenOver(): void {
		if (!warnedTakeover) {
			warnedTakeover = true;
			warn(
				'server.upgrade() middleware tried to take over a WebSocket connection on a uWS-served listener, which cannot hand its connection to another server; the connection was closed. Serve this listener with Node.js instead.'
			);
		}
		// nothing it wrote is sent: the connection just closes
		this.#written = [];
		this.#finish();
	}
}

/** The IncomingMessage fields upgrade middleware reads, as Node's 'upgrade' event provides them. */
class UpgradeRequest extends EventEmitter {
	method = 'GET';
	httpVersion = '1.1';
	httpVersionMajor = 1;
	httpVersionMinor = 1;
	complete = true;
	upgrade = true;
	aborted = false;
	url: string;
	headers: Record<string, string | string[]>;
	socket: UpgradeSocket;
	connection: UpgradeSocket;
	[UWS_HANDSHAKE]: UwsHandshake;
	constructor(upgrade: UwsUpgrade, socket: UpgradeSocket, handshake: UwsHandshake) {
		super();
		this.url = upgrade.url;
		this.headers = upgrade.headers;
		this.socket = this.connection = socket;
		this[UWS_HANDSHAKE] = handshake;
	}
}

/**
 * Runs `chain` (a port's built upgrade middleware chain) for a uWS handshake. A middleware that throws
 * or rejects drops the connection rather than letting the handshake complete without it.
 */
export function runUpgradeChain(chain: Function, upgrade: UwsUpgrade, handshake: UwsHandshake): void {
	const socket = new UpgradeSocket(handshake, upgrade.ip);
	const request = new UpgradeRequest(upgrade, socket, handshake);
	upgrade.nodeRequest = request;
	const fail = (error: unknown) => {
		warn('Error in WebSocket upgrade middleware', errorForLog(error));
		handshake.close();
	};
	try {
		const result = chain(request, socket, EMPTY_HEAD);
		if (typeof result?.then === 'function') result.then(undefined, fail);
	} catch (error) {
		fail(error);
	}
}

/** Accepts the handshake behind `request` if it came from uWS; returns whether it did. */
export function acceptUwsHandshake(request: any): boolean {
	const handshake: UwsHandshake | undefined = request?.[UWS_HANDSHAKE];
	if (!handshake) return false;
	if (!handshake.settled) handshake.accept();
	return true;
}

interface ParsedResponse {
	status: number;
	statusLine: string;
	headers: [string, string][];
	body: Buffer;
}

/**
 * A raw HTTP/1.1 response a middleware wrote to the socket. Framing and connection fields are left
 * to uWS, which frames the body and closes the connection; a field Node would refuse is dropped.
 */
function parseResponse(bytes: Buffer): ParsedResponse | undefined {
	const headEnd = bytes.indexOf('\r\n\r\n');
	const head = bytes.toString('latin1', 0, headEnd === -1 ? bytes.length : headEnd);
	const lines = head.split('\r\n');
	const statusMatch = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(lines[0]);
	if (!statusMatch) return;
	const status = +statusMatch[1];
	const headers: [string, string][] = [];
	for (let i = 1; i < lines.length; i++) {
		const colon = lines[i].indexOf(':');
		if (colon <= 0) continue;
		const name = lines[i].slice(0, colon).trim();
		const lowerName = name.toLowerCase();
		if (lowerName === 'content-length' || lowerName === 'transfer-encoding' || lowerName === 'connection') continue;
		const value = lines[i].slice(colon + 1).trim();
		try {
			validateHeaderName(name);
			validateHeaderValue(name, value);
		} catch {
			continue;
		}
		headers.push([name, value]);
	}
	return {
		status,
		statusLine: `${status} ${statusMatch[2] || STATUS_CODES[status] || 'Unknown'}`,
		headers,
		body: headEnd === -1 ? EMPTY_HEAD : bytes.subarray(headEnd + 4),
	};
}
