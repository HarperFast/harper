/**
 * One HTTPS request for a server-side fetch from, or upload to, an operator-supplied location. The
 * location is untrusted in two ways: it may name an address the operator could not otherwise reach, and
 * its path, query or headers may be a bearer credential. So every hop connects only to an address the
 * policy admitted, and no URL leaves this module except as `redactUrl`.
 */
import { createHash } from 'node:crypto';
// the module object, not a bound name, so a test's patched `lookup` is seen in every load mode
import dnsPromises from 'node:dns/promises';
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { Agent, request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { Readable } from 'node:stream';

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_ERROR_BODY_BYTES = 64 * 1024;

/**
 * Test-only: `{ ca, hosts: { name: 'address' | 'address:port' }, allow: ['address:port'] }`, installed by a
 * test preload so a double on loopback is reachable under a fixed test host name (and, for a source with
 * no port of its own, on the double's port). `ca` replaces the trusted roots, and `allow` admits listed address:ports the policy denies.
 */
const TEST_TRANSPORT = Symbol.for('harper.httpsGet.testTransport');
interface TestTransport {
	ca?: string | Buffer;
	hosts?: Record<string, string>;
	allow?: string[];
}

// IANA IPv4 and IPv6 special-purpose address registries: every block that is not globally reachable,
// plus the globally reachable anycast blocks nested inside them, which no archive is served from. One list
// per family: a BlockList checks an IPv4 address against its IPv6 rules too, and ::/8 holds ::ffff:0:0/96.
const alwaysDenied = new BlockList();
const alwaysDeniedV6 = new BlockList();
for (const [network, prefix] of [
	['0.0.0.0', 8],
	['127.0.0.0', 8],
	['169.254.0.0', 16],
	['192.0.0.0', 24],
	['192.0.2.0', 24],
	['192.88.99.0', 24],
	['198.18.0.0', 15],
	['198.51.100.0', 24],
	['203.0.113.0', 24],
	['224.0.0.0', 4],
	['240.0.0.0', 4],
] as const)
	alwaysDenied.addSubnet(network, prefix, 'ipv4');
// Alibaba Cloud's metadata service, inside the shared address space a private-network opt-in admits
alwaysDenied.addAddress('100.100.100.200', 'ipv4');
for (const [network, prefix] of [
	['::', 8],
	['64:ff9b:1::', 48],
	['100::', 64],
	['100:0:0:1::', 64],
	['2001::', 23],
	['2001:db8::', 32],
	['2002::', 16],
	['3fff::', 20],
	['5f00::', 16],
	['fe80::', 10],
	['ff00::', 8],
] as const)
	alwaysDeniedV6.addSubnet(network, prefix, 'ipv6');
alwaysDeniedV6.addAddress('fd00:ec2::254', 'ipv6');

const privateRanges = new BlockList();
privateRanges.addSubnet('10.0.0.0', 8, 'ipv4');
privateRanges.addSubnet('100.64.0.0', 10, 'ipv4');
privateRanges.addSubnet('172.16.0.0', 12, 'ipv4');
privateRanges.addSubnet('192.168.0.0', 16, 'ipv4');
const privateRangesV6 = new BlockList();
privateRangesV6.addSubnet('fc00::', 7, 'ipv6');
privateRangesV6.addSubnet('fec0::', 10, 'ipv6');

/** The eight 16-bit groups of an IPv6 address; the URL parser canonicalizes an embedded dotted quad. */
function ipv6Groups(address: string): number[] | undefined {
	let canonical: string;
	try {
		canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
	} catch {
		return undefined;
	}
	const [head, tail] = canonical.split('::');
	const toGroups = (part: string | undefined) => (part ? part.split(':').map((group) => parseInt(group, 16)) : []);
	const high = toGroups(head);
	const low = toGroups(tail);
	const groups = tail === undefined ? high : [...high, ...new Array(8 - high.length - low.length).fill(0), ...low];
	return groups.length === 8 ? groups : undefined;
}

/** The IPv4 address an IPv4-mapped or NAT64 (64:ff9b::/96) address carries in its low 32 bits. */
function embeddedIPv4(groups: number[]): string | undefined {
	const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
	const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0);
	if (!mapped && !nat64) return undefined;
	return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
}

/**
 * Whether a fetch may not connect to `address`. Every special-purpose address that is not globally
 * reachable is denied, as is an IPv6 form of a denied IPv4 address; private ranges (RFC 1918, shared
 * address space, unique-local) only unless `allowPrivateNetworks`. Anything that is not an address is denied.
 */
export function isDeniedAddress(address: string, { allowPrivateNetworks = false } = {}): boolean {
	const zoneless = address.split('%')[0];
	const family = isIP(zoneless);
	if (family === 4) {
		return alwaysDenied.check(zoneless, 'ipv4') || (!allowPrivateNetworks && privateRanges.check(zoneless, 'ipv4'));
	}
	if (family !== 6) return true;
	const groups = ipv6Groups(zoneless);
	if (!groups) return true;
	const v4 = embeddedIPv4(groups);
	if (v4) return isDeniedAddress(v4, { allowPrivateNetworks });
	const canonical = groups.map((group) => group.toString(16)).join(':');
	return alwaysDeniedV6.check(canonical, 'ipv6') || (!allowPrivateNetworks && privateRangesV6.check(canonical, 'ipv6'));
}

/**
 * The only form of a URL that may be logged, stored or reported: its origin and a short hash of the
 * whole URL. A path can carry a bearer as well as a query can.
 */
export function redactUrl(url: string): string {
	const id = createHash('sha256').update(url).digest('hex').slice(0, 8);
	let origin: string;
	try {
		const parsed = new URL(url);
		origin = parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : `${parsed.protocol}//`;
	} catch {
		origin = '<invalid URL>';
	}
	return `${origin} (url ${id})`;
}

/**
 * A failure that carries no text from the remote side or the URL: a fixed `transportCode`, or the
 * upstream `sourceStatus`. Callers render it with their own description of the source.
 */
export class HttpsGetError extends Error {
	transportCode?: string;
	sourceStatus?: number;
	/** Only when the response itself could not be returned, as for a refusal that cut the request body short. */
	sourceHeaders?: IncomingHttpHeaders;
	constructor(transportCode: string | undefined, sourceStatus?: number, sourceHeaders?: IncomingHttpHeaders) {
		super(transportCode ?? `HTTP ${sourceStatus}`);
		this.name = 'HttpsGetError';
		this.transportCode = transportCode;
		this.sourceStatus = sourceStatus;
		this.sourceHeaders = sourceHeaders;
	}
}

const TRANSPORT_CODES = new Set([
	'ECONNREFUSED',
	'ECONNRESET',
	'EHOSTUNREACH',
	'ENETUNREACH',
	'ENOTFOUND',
	'EAI_AGAIN',
	'EPIPE',
	'ETIMEDOUT',
	'ERR_STREAM_PREMATURE_CLOSE',
	'HPE_INVALID_CONSTANT',
]);
const TLS_CODE = /^(?:CERT_|ERR_TLS_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|ERR_SSL_)[A-Z0-9_]*$/;

/** A local error's code if it is one of the fixed set, else a generic one: never its message. */
export function transportCodeOf(error: any): string {
	if (error instanceof HttpsGetError && error.transportCode) return error.transportCode;
	const code = typeof error?.code === 'string' ? error.code : undefined;
	if (code && (TRANSPORT_CODES.has(code) || TLS_CODE.test(code))) return code;
	return 'TRANSPORT_ERROR';
}

/** Where a request goes: the target is written as given, never re-encoded or normalized. */
export interface HttpsGetTarget {
	/** A host name, or an IP literal (IPv6 without brackets). */
	hostname: string;
	port?: number;
	/** The request target: a path plus any query, sent byte for byte. */
	path: string;
	headers?: Record<string, string>;
}

/** A request with a method and, for an upload, the whole body: its length is sent, never chunked. */
export interface HttpsSendTarget extends HttpsGetTarget {
	method?: string;
	body?: Buffer;
}

/** What owns the request's lifetime: aborting `signal` fails it, and `track` takes every resource it opens. */
export interface HttpsGetScope {
	readonly signal: AbortSignal;
	track(resource: { destroy(error?: Error): void; once(event: 'close', listener: () => void): unknown }): void;
}

export interface HttpsGetOptions {
	scope: HttpsGetScope;
	allowPrivateNetworks: boolean;
	/** Only for a request that carries no credential header; a signed request treats a redirect as a failure. */
	followRedirects?: boolean;
	/** Called as each slice of a request body is handed to the socket, with the slice's length. */
	onBodyProgress?: (bytes: number) => void;
}

const URL_TARGET = /^https:\/\/([^/?#]*)([^#]*)/i;
// a space, a control character or anything beyond ASCII: Node refuses to send them unescaped
const UNSENDABLE = /[^\x21-\x7e]/;

/** The target of an `https:` URL, its path and query taken from the string as written so a signature over them holds. */
export function targetOfUrl(url: string): HttpsGetTarget {
	const match = URL_TARGET.exec(url);
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new HttpsGetError('INVALID_URL');
	}
	if (parsed.protocol !== 'https:' || !match) throw new HttpsGetError('NOT_HTTPS');
	if (parsed.username || parsed.password) throw new HttpsGetError('URL_USERINFO');
	let path = match[2];
	if (path === '' || path.startsWith('?')) path = '/' + path;
	if (UNSENDABLE.test(path)) throw new HttpsGetError('INVALID_URL');
	const hostname = parsed.hostname.startsWith('[') ? parsed.hostname.slice(1, -1) : parsed.hostname;
	if (!hostname) throw new HttpsGetError('INVALID_URL');
	return { hostname, port: parsed.port ? Number(parsed.port) : undefined, path };
}

function testTransport(): TestTransport | undefined {
	return (globalThis as any)[TEST_TRANSPORT];
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener('abort', onAbort);
				reject(error);
			}
		);
	});
}

/** The one address this hop will dial, admitted by the policy: an IP literal as written, or every address its name resolves to. */
async function admittedAddress(
	hostname: string,
	port: number,
	options: HttpsGetOptions
): Promise<{ address: string; family: number; port: number }> {
	const test = testTransport();
	const literalFamily = isIP(hostname);
	const mapped = literalFamily ? undefined : test?.hosts?.[hostname]?.match(/^(.*?)(?::(\d+))?$/);
	if (mapped?.[2]) port = Number(mapped[2]);
	const admitted = (address: string) =>
		test?.allow?.includes(`${address}:${port}`) ||
		!isDeniedAddress(address, { allowPrivateNetworks: options.allowPrivateNetworks });
	if (literalFamily) {
		if (!admitted(hostname)) throw new HttpsGetError('ADDRESS_DENIED');
		return { address: hostname, family: literalFamily, port };
	}
	let addresses: { address: string; family: number }[];
	if (mapped) addresses = [{ address: mapped[1], family: isIP(mapped[1]) }];
	else {
		try {
			addresses = await abortable(
				dnsPromises.lookup(hostname, { all: true, order: 'ipv4first' }),
				options.scope.signal
			);
		} catch (error) {
			if (options.scope.signal.aborted) throw options.scope.signal.reason;
			throw new HttpsGetError(transportCodeOf(error));
		}
	}
	if (addresses.length === 0) throw new HttpsGetError('ENOTFOUND');
	// one denied answer denies the name, so a rebinding resolver cannot alternate
	if (!addresses.every(({ address }) => admitted(address))) throw new HttpsGetError('ADDRESS_DENIED');
	return { ...addresses[0], port };
}

const BODY_SLICE_BYTES = 256 * 1024;

/**
 * Writes `body` a slice at a time, each only once the socket took the last, so progress is the peer's.
 * Resolves once the request finished, or false when it closed first: bytes Node still queues point into
 * `body`, which the caller reuses.
 */
async function writeBody(request: ClientRequest, body: Buffer, onProgress?: (bytes: number) => void): Promise<boolean> {
	for (let offset = 0; offset < body.length && !request.destroyed; offset += BODY_SLICE_BYTES) {
		const slice = body.subarray(offset, offset + BODY_SLICE_BYTES);
		if (!request.write(slice)) {
			// `close` too: a request the store refused early never drains
			await new Promise<void>((resolve) => {
				const done = () => {
					request.off('drain', done);
					request.off('close', done);
					resolve();
				};
				request.once('drain', done);
				request.once('close', done);
			});
			if (request.destroyed) return false;
		}
		onProgress?.(slice.length);
	}
	if (request.destroyed) return false;
	await new Promise<void>((resolve) => {
		const done = () => {
			request.off('finish', done);
			request.off('close', done);
			resolve();
		};
		request.once('finish', done);
		request.once('close', done);
		request.end();
	});
	return request.writableFinished;
}

/**
 * Sends one request under the address policy and returns the response, whatever its status. No redirect
 * is followed. A response never returns while `body` is still being written: the caller may reuse it.
 */
export async function httpsSend(target: HttpsSendTarget, options: HttpsGetOptions): Promise<IncomingMessage> {
	const { scope } = options;
	if (scope.signal.aborted) throw scope.signal.reason;
	const port = target.port ?? 443;
	const { address, family, port: dialPort } = await admittedAddress(target.hostname, port, options);
	if (scope.signal.aborted) throw scope.signal.reason;
	const hostHeader =
		(family === 6 && isIP(target.hostname) ? `[${target.hostname}]` : target.hostname) +
		(port === 443 ? '' : `:${port}`);
	const headers: Record<string, string> = { 'host': hostHeader, 'accept-encoding': 'identity', 'user-agent': 'Harper' };
	const { body } = target;
	if (body !== undefined) headers['content-length'] = String(body.length);
	for (const [name, value] of Object.entries(target.headers ?? {})) headers[name.toLowerCase()] = value;
	// a fresh agent: no pooled socket, and none of the server's own TLS identity
	const agent = new Agent({ keepAlive: false, maxSockets: 1, ca: testTransport()?.ca });
	const request = httpsRequest({
		agent,
		host: address,
		family,
		port: dialPort,
		path: target.path,
		method: target.method ?? 'GET',
		headers,
		// checked against the name, though the connection goes to the admitted address
		servername: isIP(target.hostname) ? undefined : target.hostname,
		setHost: false,
	});
	scope.track(request);
	request.once('close', () => agent.destroy());
	try {
		let writing: Promise<boolean> | undefined;
		const response = await abortable(
			new Promise<IncomingMessage>((resolve, reject) => {
				request.once('response', resolve);
				request.once('error', reject);
				if (body === undefined || body.length === 0) request.end();
				else (writing = writeBody(request, body, options.onBodyProgress)).catch(reject);
			}),
			scope.signal
		);
		scope.track(response);
		if (writing !== undefined && !request.writableFinished) {
			// answered before it took the body: a refusal ends the write, and a success without it is not one
			const status = response.statusCode!;
			const refused = status < 200 || status > 299;
			if (refused) request.destroy();
			const written = await abortable(writing, scope.signal);
			if (refused) throw new HttpsGetError(undefined, status, response.headers);
			if (!written) throw new HttpsGetError('BODY_NOT_SENT');
		}
		// tracking a response under an aborted scope destroys it: not an answer to act on
		if (scope.signal.aborted) throw scope.signal.reason;
		return response;
	} catch (error) {
		if (error instanceof HttpsGetError && error.sourceStatus !== undefined) throw error;
		request.destroy();
		if (scope.signal.aborted) throw scope.signal.reason;
		throw new HttpsGetError(transportCodeOf(error));
	}
}

/**
 * Sends a GET under the address policy and returns the response, whatever its status. With
 * `followRedirects`, up to five redirects are followed, each to `https:` and re-checked, and none
 * carries the first request's headers.
 */
export async function httpsGet(target: HttpsGetTarget, options: HttpsGetOptions): Promise<IncomingMessage> {
	let current = target;
	for (let hop = 0; ; hop++) {
		const response = await httpsSend(current, options);
		if (!options.followRedirects || !REDIRECT_STATUSES.has(response.statusCode!)) return response;
		response.destroy();
		const location = response.headers.location;
		if (!location) throw new HttpsGetError(undefined, response.statusCode);
		if (hop >= MAX_REDIRECTS) throw new HttpsGetError('TOO_MANY_REDIRECTS');
		let next: string;
		try {
			const base = `https://${current.hostname.includes(':') ? `[${current.hostname}]` : current.hostname}${current.port ? `:${current.port}` : ''}${current.path}`;
			next = /^https:\/\//i.test(location) ? location : new URL(location, base).href;
		} catch {
			throw new HttpsGetError('INVALID_REDIRECT');
		}
		current = targetOfUrl(next);
	}
}

/** Reads at most `limit` bytes of a body, then destroys it: enough for a status line, never an echo. */
export async function readBoundedBody(body: Readable, limit = MAX_ERROR_BODY_BYTES): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let total = 0;
	try {
		for await (const chunk of body) {
			const remaining = limit - total;
			chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
			total += Math.min(chunk.length, remaining);
			if (total >= limit) break;
		}
	} catch {
		// a body that breaks while being discarded changes nothing about the status
	} finally {
		body.destroy();
	}
	return Buffer.concat(chunks);
}

/** Reads a store's receipt whole. One over `limit`, or cut short, is not a receipt: STORE_ERROR. */
export async function readReceipt(body: Readable, limit = MAX_ERROR_BODY_BYTES): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let total = 0;
	try {
		for await (const chunk of body) {
			total += chunk.length;
			if (total > limit) throw new HttpsGetError('STORE_ERROR');
			chunks.push(chunk);
		}
	} catch {
		throw new HttpsGetError('STORE_ERROR');
	} finally {
		body.destroy();
	}
	return Buffer.concat(chunks);
}

export function declaredLength(headers: IncomingHttpHeaders): number | undefined {
	const header = headers['content-length'];
	return typeof header === 'string' && /^\d+$/.test(header) ? Number(header) : undefined;
}
