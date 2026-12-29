// @ts-nocheck
/**
 * This module represents the HTTP component for Harper, and receives the HTTP options and uses them to configure
 * HTTP servers
 */
import { currentThreadId } from '@harperfast/rocksdb-js';
import { Scope } from '../components/Scope.ts';
import { Socket } from 'node:net';
import { setMaxListeners } from 'node:events';
import harperLogger from '../utility/logging/harper_logger.ts';
import { ClientError } from '../utility/errors/hdbError.ts';
import { parentPort } from 'node:worker_threads';
import * as env from '../utility/environment/environmentManager.ts';
import * as terms from '../utility/hdbTerms.ts';
import { atomicWriteFile, getConfigPath } from '../config/configUtils.ts';
import { getTicketKeys, getWorkerIndex } from './threads/manageThreads.ts';
import {
	applicationSocketName,
	isolatedApplicationRoute,
	thisThreadsIsolatedApplication,
} from './threads/isolatedApplications.ts';
import { claimListener, listenerOwner, shouldBindListenerHere } from './threads/workerPools.ts';
import { createTLSSelector, getEffectiveTlsCiphers } from '../security/keys.ts';
import { allowedSourcesFor, watchNetworkAccess } from '../security/networkAccess.ts';
import { createSecureServer, createServer as createH2CServer } from 'node:http2';
import { createServer as createSecureServerHttp1 } from 'node:https';
import {
	createServer,
	IncomingMessage,
	maxHeaderSize,
	STATUS_CODES,
	validateHeaderName,
	validateHeaderValue,
} from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { Request, BunRequest, UwsRequest, isBun } from './serverHelpers/Request.ts';
import {
	appendHeader,
	addVaryHeader,
	bridgeChainHeadersToNodeResponse,
	Headers,
	mergeChainHeadersIntoFallback,
	type SessionHeaders,
	stageSessionHeaders,
	toWriteHeadHeaders,
	withSessionHeaders,
} from './serverHelpers/Headers.ts';
import {
	decodeProxyHeader,
	applyProxyHeader,
	applyDefaultPeerCertificate,
	withProxyProtocol,
} from './serverHelpers/proxyProtocol.ts';
import { Blob } from '../resources/blob.ts';
import { checkAnalyticsEnabled, recordAction, recordActionBinary } from '../resources/analytics/write.ts';
import { METRIC } from '../resources/analytics/metadata.ts';
import { PassThrough, Readable, Writable, finished, pipeline } from 'node:stream';
import { mkdirSync, unlinkSync, readdirSync, statSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { server, type ServerOptions, type HttpOptions, type UpgradeOptions, type UpgradeListener } from './Server.ts';
import { setPortServerMap, SERVERS, socketOptionDefaults } from './serverRegistry.ts';
import { getComponentName } from '../components/componentLoader.ts';
import { rejectWhenLoopDelayed, throttle } from './throttle.ts';
import { makeCallbackChain as buildCallbackChain, describeChains, type HttpEntry } from './middlewareChain.ts';
import { isolatedApplicationUnavailable } from './isolatedHostGuard.ts';
import { corsAccessListAllows } from '../utility/corsAccessList.ts';
import { WebSocketServer } from 'ws';
import { loadNativePackage } from '../utility/packageUtils.js';
import { uwsUsable } from './serverHelpers/uwsServer.ts';
import { injectWithBaseRequest } from './serverHelpers/fastifyInjectContext.ts';
import { registeredProtocolTokens, selectProtocol } from './serverHelpers/webSocketProtocol.ts';

const { errorToString, errorForLog } = harperLogger;
const websocketServers = {};
let bunWebSocketServer;
const httpServers = {},
	httpChain = {},
	httpResponders: {
		listener: Function;
		port: number | string;
		name?: string;
		before?: string;
		after?: string;
		urlPath?: string;
		host?: string;
	}[] = [];
let httpOptions: HttpOptions = {};
export const universalHeaders: [string, string][] = [];
// Bun-specific: stores fetch handler configs per port, used by threadServer.js to call Bun.serve()
export const bunServeConfigs: Record<string | number, any> = {};
// uWS backend (#914): serve configs keyed by UDS path (the per-worker mirrors, see servesDomainSocketWithUws)
// or by port (HARPER_UWS_HTTP); threadServer.ts consumes these and calls createUwsServer().
export const uwsServeConfigs: Record<string, any> = {};

/**
 * Whether a secure port's per-worker HTTP/1.1 mirror is served by uWS (`http.domainSocketServer`, default
 * `uws`). The operations API's mirror stays on Node: its Fastify instance is reached through the Node
 * server's 'unhandled' event, which uWS has no counterpart of. So do a replication port's (also when
 * replication registers on a port another registration built: see hasReplicationListener).
 */
function servesDomainSocketWithUws(usageType?: string): boolean {
	return (
		// Bun binds its mirrors itself and never reads uwsServeConfigs. listenOnPorts() reads a Windows path (no '/')
		// as a TCP address and skips the Node mirror, which uWS would bind.
		!isBun &&
		process.platform !== 'win32' &&
		usageType !== 'operations-api' &&
		usageType !== 'replication' &&
		(env.get(terms.CONFIG_PARAMS.HTTP_DOMAINSOCKETSERVER) ?? 'uws') === 'uws'
	);
}

/**
 * Main thread, before any worker starts. uWS reads its header-size limit (default 4 KiB) from the
 * process environment once, when the addon first loads in the process, so it is set here to the
 * limit the Node server applies; workers inherit it.
 */
export function prepareUwsDomainSockets(): void {
	if (isBun || !env.get(terms.CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS) || !servesDomainSocketWithUws()) return;
	process.env.UWS_HTTP_MAX_HEADERS_SIZE ??= String(env.get(terms.CONFIG_PARAMS.HTTP_MAXHEADERSIZE) || maxHeaderSize);
}
// Stores non-function listeners (e.g. Fastify servers) per port for fallback delegation on the
// backends that don't register their own Node http server (Bun, and the uWS HTTP path). Keeping
// them out of SERVERS is what prevents a competing Node server from binding the same port.
const fallbackServers: Record<string | number, any> = {};
// `ino`/`dev` are set once this worker's own bind is confirmed (see recordUdsBindSuccess) and are
// what make cleanupUdsFiles/markUdsBindFailed ownership-aware: on an overlapping restart (see
// restartWorkers()), the replacement worker rebinds this exact path before the outgoing worker
// exits, so by the time the outgoing worker cleans up, the identity on disk may already belong to
// the replacement, not to it. Captured as bigint (statSync's `{ bigint: true }` form): a plain
// Number loses precision above 2^53, which some filesystems (e.g. XFS with inode64) can exceed,
// letting two genuinely different inodes compare equal.
const udsCleanupPaths: {
	socketPath: string;
	yamlPath: string;
	identity?: { dev: bigint; ino: bigint };
	onBound: (() => void)[];
}[] = [];
// Sockets whose listen() was skipped or failed (see threadServer.ts's fail-soft UDS handling).
const failedUdsPaths = new Set<string>();

export function registerUdsCleanupPaths(socketPath: string, yamlPath: string) {
	udsCleanupPaths.push({ socketPath, yamlPath, onBound: [] });
}

export function hasUdsMirror(): boolean {
	return udsCleanupPaths.some((entry) => !failedUdsPaths.has(entry.socketPath));
}

/**
 * Record that this worker's own bind at `socketPath` succeeded, capturing the (dev, inode) pair that
 * proves ownership. Call right after a mirror socket starts listening (see the bind sites in
 * threadServer.js — the Node/h2/raw-socket mirrors via listenOnDomainSocket's onListening, the Bun
 * path right after Bun.serve() returns, and the uWS path once createUwsServer() resolves). A no-op
 * if `socketPath` was never registered.
 */
export function recordUdsBindSuccess(socketPath: string) {
	const entry = udsCleanupPaths.find((candidate) => candidate.socketPath === socketPath);
	if (!entry) return;
	try {
		const stat = statSync(socketPath, { bigint: true });
		entry.identity = { dev: stat.dev, ino: stat.ino };
	} catch (error) {
		// Extremely unlikely (we just bound this path). Without an identity this worker can neither
		// publish the mirror nor clean it up, so count it as failed: an isolated worker left with no
		// other mirror fails startup instead of reporting ready while unreachable. A yaml there may
		// belong to a worker that has since rebound the path, so it is retracted only when the path is
		// verifiably empty (markUdsBindFailed).
		harperLogger.error(`Could not stat freshly bound UDS mirror at ${socketPath}`, error);
		markUdsBindFailed(socketPath);
		return;
	}
	for (const publish of entry.onBound) {
		try {
			publish();
		} catch (error) {
			harperLogger.error(`Could not publish UDS mirror metadata for ${socketPath}`, error);
		}
	}
}

/**
 * 'owned' — the (dev, inode) this worker recorded at bind time still matches what's on disk.
 * 'foreign' — a socket exists at the path, but with a different identity (or none was ever
 *   recorded): something else — almost always a replacement worker — currently owns it. Also the
 *   safe default when statSync fails for any reason other than ENOENT (e.g. EACCES): we can't
 *   confirm the path is genuinely empty, so treat it as though something we can't verify owns it.
 * 'absent' — statSync confirmed ENOENT: nothing is on disk at the path. There is no live owner to
 *   protect.
 */
function ownershipOf(entry: {
	socketPath: string;
	identity?: { dev: bigint; ino: bigint };
}): 'owned' | 'foreign' | 'absent' {
	let current: { dev: bigint; ino: bigint };
	try {
		const stat = statSync(entry.socketPath, { bigint: true });
		current = { dev: stat.dev, ino: stat.ino };
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'foreign';
	}
	return entry.identity !== undefined && current.dev === entry.identity.dev && current.ino === entry.identity.ino
		? 'owned'
		: 'foreign';
}

/**
 * Mark a Unix domain socket's listen() as failed: suppress its metadata, and remove any already
 * written UNLESS a live socket at this path currently belongs to someone else (a replacement worker
 * that already rebound it). Unlike cleanupUdsFiles, a failed bind never produced a socket of its own,
 * so 'absent' here just means no bind ever won this path — not evidence of a live replacement — and
 * is safe to retract stale metadata for (see server/DESIGN.md's UDS ownership note for why this can't
 * require 'owned': its callers, an overlong path, a per-thread mirror skipped because its pool owns
 * it, and a bind whose identity could not be read, never record this worker's own identity).
 */
export function markUdsBindFailed(socketPath: string) {
	failedUdsPaths.add(socketPath);
	const entry = udsCleanupPaths.find((candidate) => candidate.socketPath === socketPath);
	if (!entry || ownershipOf(entry) === 'foreign') return;
	try {
		unlinkSync(entry.yamlPath);
	} catch {}
}

export function cleanupUdsFiles() {
	for (const entry of udsCleanupPaths) {
		// ownershipOf() and the unlinks below are separate syscalls, so a replacement that unlinks
		// and rebinds in the gap between them would still lose its files — unavoidable in Node
		// (no unlink-if-inode-matches primitive), but this narrows that window from the
		// seconds-wide one this fix closes down to microseconds.
		const ownership = ownershipOf(entry);
		// Consume this entry's recorded identity on first use, regardless of outcome. This function
		// runs twice per worker (threadServer.js's SHUTDOWN handler, while this worker's own
		// socket is still open, then again from process.on('exit') after closeServers() has
		// released it) — and a freed inode can be handed to an unrelated later bind before the
		// second call runs. Leaving the stale value in place would let that second call
		// coincidentally re-match a path it no longer has any claim to; clearing it here makes a
		// repeat call a guaranteed no-op instead of a second chance to delete a stranger's files.
		entry.identity = undefined;
		// 'absent' is not ours to retract: the second (exit-time) call can land seconds after the
		// first, so a yaml found then is no proof of this worker's ownership. A stale one is left for
		// markUdsBindFailed or the startup sweep.
		if (ownership !== 'owned') continue;
		try {
			unlinkSync(entry.socketPath);
		} catch {}
		try {
			unlinkSync(entry.yamlPath);
		} catch {}
	}
}

/**
 * Write YAML metadata for a UDS mirror socket, describing the TLS certs from the corresponding secure server.
 * Returns whether the file now holds it. A server in a network access scope writes nothing until that
 * scope's allowlist has been read, so a restricted port is never advertised as unrestricted.
 */
export function writeUdsMetadata(
	yamlPath: string,
	port: number | string,
	secureServer: any,
	protocol?: string,
	route: { application: string; hosts: string[] } | undefined = isolatedApplicationRoute(),
	proxyProtocolV2 = false
): boolean {
	const allowedSources = secureServer.networkAccessScope && allowedSourcesFor(secureServer.networkAccessScope);
	if (secureServer.networkAccessScope && !allowedSources) return false;
	const contexts = secureServer.secureContexts;
	let yaml = `pid: ${process.pid}\ntid: ${currentThreadId()}\nport: ${port}\n`;
	// Routing identity, separate from certificate coverage: a proxy sends this application's hosts to
	// this socket alone, whatever hostnames the (shared, possibly wildcard) certificates carry.
	if (route) {
		yaml += `application: ${JSON.stringify(route.application)}\n`;
		if (route.hosts.length === 0) yaml += `applicationHosts: []\n`;
		else {
			yaml += `applicationHosts:\n`;
			for (const host of route.hosts) yaml += `  - ${JSON.stringify(host)}\n`;
		}
	}
	// Which application protocol this socket speaks (absent = http/1.1, the historical
	// default) — lets a fronting proxy route by negotiated ALPN.
	if (protocol) yaml += `protocol: ${protocol}\n`;
	// host-manager sends a route without mTLS PROXY v2 only when every socket on it declares this, and then
	// to all of them, so only a socket that decodes v2 may declare it.
	if (proxyProtocolV2) yaml += `proxyProtocolV2: true\n`;
	// Whether the mirrored port verifies client certificates: a fronting proxy that
	// terminates TLS should request client certs (mtlsRequired: reject when absent)
	// and forward the verified chain via PROXY v2 TLVs.
	if (secureServer.verifiesClientCerts) {
		yaml += `mtls: true\n`;
		if (secureServer.mtlsRequired) yaml += `mtlsRequired: true\n`;
	}
	// absent = unrestricted
	if (allowedSources?.length > 0) {
		yaml += `allowedSources:\n`;
		for (const cidr of allowedSources) yaml += `  - ${JSON.stringify(cidr)}\n`;
	}
	yaml += `certificates:\n`;
	if (contexts?.size > 0) {
		const seen = new Set();
		for (const [, ctx] of contexts) {
			if (seen.has(ctx.name)) continue;
			seen.add(ctx.name);
			yaml += `  - name: ${JSON.stringify(ctx.name)}\n`;
			yaml += `    hostnames:\n`;
			for (const [h, c] of contexts) {
				if (c.name === ctx.name) yaml += `      - ${JSON.stringify(h)}\n`;
			}
			if (ctx.options.key_file) {
				yaml += `    privateKeyFile: ${JSON.stringify(join(env.get(terms.CONFIG_PARAMS.ROOTPATH), 'keys', ctx.options.key_file))}\n`;
			}
			if (ctx.options.cert) {
				yaml += `    certificate: |\n`;
				for (const line of ctx.options.cert.trimEnd().split('\n')) {
					yaml += `      ${line}\n`;
				}
			}
			if (ctx.certificateAuthorities?.length > 0) {
				yaml += `    certificateAuthorities:\n`;
				for (const [, ca] of ctx.certificateAuthorities) {
					yaml += `      - |\n`;
					for (const line of ca.trimEnd().split('\n')) {
						yaml += `          ${line}\n`;
					}
				}
			}
		}
	}
	try {
		atomicWriteFile(yamlPath, yaml, { maxRetries: 0 });
		return true;
	} catch (error) {
		harperLogger.error('Error writing UDS metadata to ' + yamlPath, error);
		return false;
	}
}

/** Writes only while the socket on disk is still this worker's own bind (server/threads/DESIGN.md). */
export function publishUdsMetadata(
	socketPath: string,
	ready: Promise<unknown>,
	secureServer: any,
	writeMetadata: () => boolean
) {
	const entry = udsCleanupPaths.find((candidate) => candidate.socketPath === socketPath);
	if (!entry) return;
	const write = () => ownershipOf(entry) === 'owned' && writeMetadata();
	let tlsReady = false;
	const publish = () => {
		if (!tlsReady || entry.identity === undefined) return;
		if (secureServer.networkAccessScope) watchNetworkAccess(secureServer.networkAccessScope, write);
		else write();
	};
	// a certificate change also settles TLS after a boot pass that rejected `ready`
	const tlsSettled = () => {
		tlsReady = true;
		publish();
	};
	entry.onBound.push(publish);
	ready.then(tlsSettled, (error) => harperLogger.error('TLS initialization failed for a UDS mirror', error));
	secureServer.secureContextsListeners?.push(tlsSettled);
}

export function ensureSocketsDirectory(): string | undefined {
	const socketsDir = join(env.getHdbBasePath(), 'sockets');
	try {
		mkdirSync(socketsDir, { recursive: true, mode: 0o700 });
		if (process.platform === 'win32') return socketsDir;
		const mode = statSync(socketsDir).mode & 0o777;
		if (mode !== 0o700) {
			chmodSync(socketsDir, 0o700);
			harperLogger.warn(`Set UDS sockets directory ${socketsDir} to mode 700 (was ${mode.toString(8)})`);
		}
		return socketsDir;
	} catch (error) {
		harperLogger.error('Unable to secure UDS sockets directory ' + socketsDir + ', skipping UDS mirrors', error);
		return undefined;
	}
}

/**
 * Clean all files in the sockets directory. Call from main thread on process startup, before any
 * worker can bind. Unconditional on the current TLS_UNIXDOMAINSOCKETS setting — the directory is
 * Harper-owned and holds nothing but mirror .sock/.yaml files, so a crash that left stale ones
 * behind while UDS was enabled must still be swept even if this boot has since disabled it.
 */
export function cleanupSocketsDirectory() {
	const socketsDir = join(env.getHdbBasePath(), 'sockets');
	try {
		for (const file of readdirSync(socketsDir)) {
			try {
				unlinkSync(join(socketsDir, file));
			} catch {}
		}
	} catch {}
}

export function cleanupApplicationSockets(application: string) {
	const socketsDir = join(env.getHdbBasePath(), 'sockets');
	const prefix = applicationSocketName(application, '');
	try {
		for (const file of readdirSync(socketsDir)) {
			if (!file.startsWith(prefix) || (!file.endsWith('.sock') && !file.endsWith('.yaml'))) continue;
			try {
				unlinkSync(join(socketsDir, file));
			} catch {}
		}
	} catch {}
}

// Entries in `universalHeaders` that were pushed by `applySecurityHeaders`, so a config
// hot-reload can remove exactly the entries it owns without clobbering entries pushed by
// other components.
let ownedSecurityHeaders: [string, string][] = [];

/** Validate and apply `http.securityHeaders` config into `universalHeaders`, replacing any entries owned by a prior call. */
function applySecurityHeaders(securityHeaders: HttpOptions['securityHeaders']) {
	for (const entry of ownedSecurityHeaders) {
		const index = universalHeaders.indexOf(entry);
		if (index !== -1) universalHeaders.splice(index, 1);
	}
	ownedSecurityHeaders = [];
	if (!securityHeaders) return;
	if (typeof securityHeaders !== 'object' || Array.isArray(securityHeaders)) {
		harperLogger.error('Invalid http.securityHeaders value: expected a map of header names to values');
		return;
	}
	for (const [name, rawValue] of Object.entries(securityHeaders)) {
		const value = '' + rawValue;
		try {
			validateHeaderName(name);
			validateHeaderValue(name, value);
		} catch (error) {
			harperLogger.error(`Invalid http.securityHeaders entry "${name}": ${errorToString(error)}`);
			continue;
		}
		const entry: [string, string] = [name, value];
		ownedSecurityHeaders.push(entry);
		universalHeaders.push(entry);
	}
}

/** Merge `universalHeaders` into `headers` as defaults: a header the app already set (matched by name) is never overridden (app-wins precedence). */
function applyUniversalHeaders(headers: { has(name: string): boolean; set(name: string, value: string): void }) {
	for (const [key, value] of universalHeaders) {
		if (!headers.has(key)) headers.set(key, value);
	}
}

function addSessionHeaders(headers: globalThis.Headers, request: any) {
	const added = request?._sessionHeaders.take();
	if (added) for (const [name, value] of added) headers.append(name, value);
}

// Only the first http scope to load (the root config) owns securityHeaders: 'http' is a
// trusted plugin key, so an application config.yaml with an `http:` block re-invokes
// handleApplication, and without this guard that call would wipe root-configured headers.
let securityHeadersOwned = false;

/** Test seam: reset the module-level guard so tests can re-invoke handleApplication. */
export function _resetSecurityHeadersOwnedForTest(): void {
	applySecurityHeaders(undefined);
	securityHeadersOwned = false;
}

export function handleApplication(scope: Scope) {
	httpOptions = scope.options.getAll() as HttpOptions;
	const ownsSecurityHeaders = !securityHeadersOwned;
	securityHeadersOwned = true;
	if (ownsSecurityHeaders) applySecurityHeaders(httpOptions.securityHeaders);
	scope.options.on('change', (_key) => {
		// TODO: Check to see if the key is something we can or can't handle
		httpOptions = scope.options.getAll() as HttpOptions;
		if (ownsSecurityHeaders) applySecurityHeaders(httpOptions.securityHeaders);
	});
}
export function getHttpOptions() {
	return httpOptions;
}

export function deliverSocket(fdOrSocket, port, data) {
	// Create a socket and deliver it to the HTTP server
	// HTTP server likes to allow half open sockets
	const socket = fdOrSocket?.read
		? fdOrSocket
		: new Socket({ fd: fdOrSocket, readable: true, writable: true, allowHalfOpen: true });
	// for each socket, deliver the connection to the HTTP server handler/parser
	const server = SERVERS[port];
	if (server.isSecure) {
		socket.startTime = performance.now();
	}
	if (server) {
		if (typeof server === 'function') server(socket);
		else server.emit('connection', socket);
		if (data) socket.emit('data', data);
	} else {
		const retry = (retries) => {
			// in case the server hasn't registered itself yet
			setTimeout(() => {
				const server = SERVERS[port];
				if (server) {
					if (typeof server === 'function') server(socket);
					else server.emit('connection', socket);
					if (data) socket.emit('data', data);
				} else if (retries < 5) retry(retries + 1);
				else {
					harperLogger
						.status({ problem: 'server.port-registration', expires: 120 })
						.error(`Server on port ${port} was not registered`);
					socket.destroy();
				}
			}, 1000);
		};
		retry(1);
	}
	return socket;
}

const requestMap = new Map();
export function proxyRequest(message) {
	const { port, event, data, requestId } = message;
	let socket;
	socket = requestMap.get(requestId);
	switch (event) {
		case 'connection':
			socket = deliverSocket(undefined, port);
			requestMap.set(requestId, socket);
			socket.write = (data, encoding, callback) => {
				parentPort.postMessage({
					requestId,
					event: 'data',
					data: data.toString('latin1'),
				});
				if (callback) callback();
				return true;
			};
			socket.end = (data, encoding, callback) => {
				parentPort.postMessage({
					requestId,
					event: 'end',
					data: data?.toString('latin1'),
				});
				if (callback) callback();
				return true;
			};
			const originalDestroy = socket.destroy;
			socket.destroy = () => {
				originalDestroy.call(socket);
				parentPort.postMessage({
					requestId,
					event: 'destroy',
				});
			};
			break;
		case 'data':
			if (!socket._readableState.destroyed) socket.emit('data', Buffer.from(data, 'latin1'));
			break;
		case 'drain':
			if (!socket._readableState.destroyed) socket.emit('drain', {});
			break;
		case 'end':
			if (!socket._readableState.destroyed) socket.emit('end', {});
			break;
		case 'error':
			if (!socket._readableState.destroyed) socket.emit('error', {});
			break;
	}
}

export function registerServer(server, port, checkPort = true) {
	if (!port) {
		// if no port is provided, default to custom functions port
		port = env.get(terms.CONFIG_PARAMS.HTTP_PORT);
	}
	const existingServer = SERVERS[port];
	if (existingServer) {
		// if there is an existing server on this port, we create a cascading delegation to try the request with one
		// server and if doesn't handle the request, cascade to next server (until finally we 404)
		const lastServer = existingServer.lastServer || existingServer;
		if (lastServer === server) throw new Error(`Can not register the same server twice for the same port ${port}`);
		if (checkPort && Boolean(lastServer.sessionIdContext) !== Boolean(server.sessionIdContext) && +port)
			throw new Error(`Can not mix secure HTTPS and insecure HTTP on the same port ${port}`);
		if (httpServers[port]?.udsMirrorUwsConfig?.servedBy === 'uws') {
			harperLogger.warn(
				`A server registered on port ${port} ('${getComponentName()}') is not reached through its uWS-served Unix domain sockets. Restart to serve them with Node.`
			);
		}
		lastServer.off('unhandled', defaultNotFound);
		lastServer.on('unhandled', (request, response) => {
			// fastify can't clean up properly, and as soon as we have received a fastify request, must mark our mode
			// as such
			if (server.cantCleanupProperly) existingServer.cantCleanupProperly = true;
			server.emit('request', request, response);
		});
		existingServer.lastServer = server;
	} else {
		SERVERS[port] = server;
	}
	server.on('unhandled', defaultNotFound);
}

function getPorts(options) {
	let ports = [];
	let port = options?.securePort;
	if (port) ports.push({ port, secure: true });
	port = options?.port;
	if (port) ports.push({ port, secure: false });
	// The operations API must never fall back to the app http ports: it binds on its own
	// configured port(s)/domain socket only. Falling back here lets a port-less operations-api
	// registration (e.g. an app config that carries an `operationsApi` block with no port)
	// claim http.port/http.securePort on the main thread with noReusePort and no upgrade
	// handler, which locks the http workers out of those ports and breaks all WebSockets (#1420).
	if (ports.length === 0 && options?.usageType !== 'operations-api') {
		// if no port is provided, default to http port
		ports = [];
		if (env.get(terms.CONFIG_PARAMS.HTTP_PORT) != null)
			ports.push({
				port: env.get(terms.CONFIG_PARAMS.HTTP_PORT),
				secure: env.get(terms.CONFIG_PARAMS.CUSTOMFUNCTIONS_NETWORK_HTTPS),
			});
		if (env.get(terms.CONFIG_PARAMS.HTTP_SECUREPORT) != null)
			ports.push({ port: env.get(terms.CONFIG_PARAMS.HTTP_SECUREPORT), secure: true });
	}

	if (options?.usageType === 'operations-api' && env.get(terms.CONFIG_PARAMS.OPERATIONSAPI_NETWORK_DOMAINSOCKET)) {
		ports.push({
			port: getConfigPath(terms.CONFIG_PARAMS.OPERATIONSAPI_NETWORK_DOMAINSOCKET),
			secure: false,
		});
	}
	return ports;
}
export function httpServer(listener, options) {
	const servers = [];

	for (const { port, secure } of getPorts(options)) {
		const getServer = isBun ? getBunHTTPServer : getHTTPServer;
		servers.push(getServer(port, secure, options));
		if (typeof listener === 'function') {
			const entry = {
				listener,
				port,
				name: options?.name ?? getComponentName(),
				before: options?.before,
				after: options?.after,
				urlPath: options?.urlPath || undefined,
				host: options?.host || undefined,
			};
			httpResponders[options?.runFirst ? 'unshift' : 'push'](entry);
		} else if (isBun) {
			// On Bun, store non-function listeners (e.g. Fastify's http.Server) for fallback delegation
			registerFallbackServer(port, listener);
		} else if ((httpServers[port] as any)?.uws) {
			// uWS HTTP path (#914, HARPER_UWS_HTTP): the port is backed by uWS, not a Node
			// http server, so a raw non-function listener (e.g. Fastify's http.Server via
			// server.http(fastify.server)) must NOT go through registerServer() — that would put it in
			// SERVERS and threadServer would bind a Node http server competing with uWS on the same TCP
			// port. Divert it to the fallback map like the Bun path; makeUwsHandler delegates unhandled
			// requests to it via inject(). The { uws: true } marker is guaranteed present here: the
			// getServer(port) call above (same loop iteration) sets it before this branch runs.
			registerFallbackServer(port, listener);
		} else {
			listener.isSecure = secure;
			registerServer(listener, port, false);
		}
		buildChains(httpChain, httpResponders, port);
	}

	return servers;
}

/**
 * Pipe a stream response body to a Node http response, tracking bytes-sent analytics and tearing
 * the whole chain down on client disconnect or a source error. A bare `pipe()` doesn't forward the
 * source's 'error' event to the destination, and Node throws an unhandled 'error' as an
 * uncaughtException — a generator that throws mid-iteration (e.g. an SSE resource) would otherwise
 * crash the process and leave the response hanging instead of closing (#1763). `pipeline()` wires
 * up destroy-propagation in both directions (client disconnect destroys the source, a source error
 * destroys the response) and, unlike a clean `.end()`, closes the response abruptly on error — which
 * correctly signals a failed/truncated transfer to the client instead of implying it completed.
 *
 * A body that writes its own head (`handlesHeaders`, an unknown-size Blob) reaches here with the head
 * unwritten: a failure before its first byte is still an HTTP error, which `pipeline()` cannot answer.
 */
export function pipeBodyToResponse(
	body: Readable,
	nodeResponse: any,
	handlerPath: string,
	method: string,
	endTime: number,
	sessionHeaders?: SessionHeaders
) {
	if (nodeResponse.destroyed || nodeResponse.writableEnded) {
		body.destroy();
		return;
	}
	let bytesSent = 0;
	body.on('data', (data) => {
		bytesSent += typeof data === 'string' ? Buffer.byteLength(data) : data.length;
	});
	const complete = (error?: Error | null) => {
		if (error) {
			// a client closing the connection mid-stream surfaces as a premature-close error here;
			// that's a routine disconnect, not a failure worth a warning
			if ((error as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') harperLogger.warn(errorForLog(error));
		} else {
			recordAction(performance.now() - endTime, 'transfer', handlerPath, method);
			recordAction(bytesSent, 'bytes-sent', handlerPath, method);
			endConnectionIfClientExpectsClose(nodeResponse);
		}
	};
	if (nodeResponse.headersSent) pipeline(body, nodeResponse, complete);
	else pipeBeforeHeaders(body, nodeResponse, complete, sessionHeaders);
}

function prematureCloseError(): NodeJS.ErrnoException {
	return Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
}

function pipeBeforeHeaders(
	body: Readable,
	nodeResponse: any,
	complete: (error?: Error | null) => void,
	sessionHeaders?: SessionHeaders
) {
	let failed = false;
	let bodyEnded = false;
	const fail = (error: NodeJS.ErrnoException) => {
		// Later source events (a 'close' after its 'error') must not abort the replacement response
		if (failed) return;
		const premature = error.code === 'ERR_STREAM_PREMATURE_CLOSE';
		const declaredStatus = errorStatus(error);
		if (!premature) harperLogger[declaredStatus && declaredStatus < 500 ? 'info' : 'warn'](errorForLog(error));
		// An error after the source ended must not cut off the response the pipe is still flushing
		if (bodyEnded) return;
		failed = true;
		body.unpipe?.(nodeResponse);
		body.destroy?.();
		if (
			!premature &&
			!nodeResponse.headersSent &&
			!nodeResponse.destroyed &&
			!nodeResponse.writableEnded &&
			answerBeforeHeaders(nodeResponse, error, sessionHeaders)
		)
			return;
		nodeResponse.destroy(error);
	};
	// 'error' goes on first: a source that is destroyed with an error emits it on a later tick
	body.on('error', (error) => fail(error ?? prematureCloseError()));
	body.on('end', () => {
		bodyEnded = true;
	});
	body.on('close', () => {
		if (!bodyEnded && !nodeResponse.writableEnded && !nodeResponse.destroyed) fail(prematureCloseError());
	});
	finished(nodeResponse, (error) => {
		if (failed) {
			if (!error) endConnectionIfClientExpectsClose(nodeResponse);
			return;
		}
		if (error || !nodeResponse.writableFinished) body.destroy?.();
		complete(error);
	});
	// A source destroyed before the listeners above attached emits nothing later
	if (body.destroyed && !body.readableEnded) fail(body.errored ?? prematureCloseError());
	else body.pipe(nodeResponse);
}

function errorStatus(error: any): number | undefined {
	const status = Number(error?.statusCode ?? error?.status);
	return Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
}

const STAGED_ENTITY_HEADERS = [
	'content-length',
	'content-type',
	'content-range',
	'content-encoding',
	'etag',
	'last-modified',
	'accept-ranges',
];

/** The status, headers and body that answer an error raised before any header was sent. */
function errorBeforeHeaders(error: any): { status: number; headers: Record<string, any>; body: string } {
	const status = errorStatus(error) ?? 500;
	// the body is ours, so a length the error declared for another one would leave the client waiting
	const declared = toWriteHeadHeaders(error?.headers);
	const headers = {};
	for (const name in declared) if (name.toLowerCase() !== 'content-length') headers[name] = declared[name];
	// Only a message written for clients is sent; others (a blob or filesystem error) can name a path.
	// The class name stays: it is the public error code.
	const body =
		(error?.expose ?? error instanceof ClientError)
			? errorToString(error)
			: `${error?.constructor?.name ?? 'Error'}: ${STATUS_CODES[status]}`;
	return { status, headers, body };
}

function answerBeforeHeaders(nodeResponse: any, error: any, sessionHeaders?: SessionHeaders): boolean {
	try {
		const { status, headers, body } = errorBeforeHeaders(error);
		for (const name of STAGED_ENTITY_HEADERS) nodeResponse.removeHeader(name);
		nodeResponse.setHeader('Cache-Control', 'no-store');
		nodeResponse.writeHead(status, withSessionHeaders(headers, sessionHeaders, nodeResponse));
		nodeResponse.end(body);
		return true;
	} catch {
		return false;
	}
}

/**
 * Bun's node:http never derives keep-alive from the request, so a stream-ended response delivers its
 * full body and then leaves the client attached until its own timeout (#2210). Ending the *request's*
 * socket is the only remedy that works there, and it is graceful, so nothing is truncated (measured
 * on plain TCP and TLS). DESIGN.md carries the measurements and the alternatives that don't work.
 */
function endConnectionIfClientExpectsClose(nodeResponse: any) {
	if (!isBun) return;
	const nodeRequest = nodeResponse.req;
	if (nodeRequest?.httpVersionMajor !== 1) return;
	const socket = nodeRequest.socket;
	// a peer that RSTs right after the terminal chunk can leave this callback holding a destroyed
	// socket; end()ing it would throw from inside stream internals, i.e. an uncaughtException
	if (!socket || socket.destroyed) return;
	const connection = nodeRequest.headers?.connection;
	const tokens = typeof connection === 'string' ? connection.split(',') : [];
	if (hasConnectionToken(tokens, 'close')) {
		socket.end();
		return;
	}
	// HTTP/1.0 persistence needs an explicit keep-alive AND a length to read to, so a 1.0 response
	// that got no Content-Length is delimited by the close — the same line Node draws
	if (
		nodeRequest.httpVersionMinor === 0 &&
		!(hasConnectionToken(tokens, 'keep-alive') && nodeResponse.hasHeader?.('content-length'))
	)
		socket.end();
}

function hasConnectionToken(tokens: string[], wanted: string) {
	for (const token of tokens) {
		if (token.trim().toLowerCase() === wanted) return true;
	}
	return false;
}

/**
 * A `threadType` registration makes the port that worker type's own (see server/threads/workerPools.ts).
 * Owned and unowned listeners never share a port: the unowned ones expect every HTTP worker to bind it,
 * and an owned port is bound only by its pool, which loads no application.
 */
function claimPortForThreadType(port: number | string, options: ServerOptions | undefined) {
	const threadType = options?.threadType;
	const owner = listenerOwner(port);
	if (!threadType) {
		if (owner !== undefined)
			throw new Error(`Port ${port} is owned by '${owner}' workers, so it cannot serve listeners on every worker`);
		return;
	}
	if (httpServers[port] && owner === undefined)
		throw new Error(`Port ${port} already serves listeners on every worker, so '${threadType}' workers cannot own it`);
	claimListener(port, threadType);
}

function isReadMethod(method) {
	return method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
}

function markOperationsRequest(request: any) {
	request.isOperationsServer = true;
	// A credential refusal can precede Fastify. Metrics formats only apply to successful scrapes.
	if ((request.method === 'GET' || request.method === 'HEAD') && request.pathname === '/metrics')
		request.requestedContentType = 'application/json';
}

function readRejectionHeaders(isOperationsServer: boolean) {
	const prefix = isOperationsServer ? 'operationsApi_network' : 'http';
	const cors = env.get(prefix + '_cors');
	const accessList = env.get(prefix + '_corsAccessList');
	const allowCredentials = env.get(terms.CONFIG_PARAMS.AUTHENTICATION_ENABLESESSIONS) ?? true;
	const allowHeaders =
		env.get(terms.CONFIG_PARAMS.HTTP_CORSACCESSCONTROLALLOWHEADERS) ?? 'Accept, Content-Type, Authorization';
	return (origin: string | null | undefined) => {
		const headers = new Headers({ 'content-type': 'text/plain' });
		applyUniversalHeaders(headers);
		if (cors) {
			addVaryHeader(headers, 'Origin');
			if (origin && corsAccessListAllows(accessList, origin)) {
				headers.set('Access-Control-Allow-Origin', origin);
				if (allowCredentials) headers.set('Access-Control-Allow-Credentials', 'true');
				headers.set('Access-Control-Allow-Methods', 'POST, GET, PUT, DELETE, PATCH, OPTIONS');
				headers.set('Access-Control-Allow-Headers', allowHeaders);
			}
		}
		return headers;
	};
}

function throttleRequests(
	port,
	handler,
	onLimitExceeded,
	requestQueueLimit,
	readRequestQueueLimit,
	queueWrites = true
) {
	const writes = queueWrites
		? throttle(handler, onLimitExceeded, requestQueueLimit, `HTTP request queue on port ${port}`)
		: handler;
	const reads =
		readRequestQueueLimit === false
			? handler
			: rejectWhenLoopDelayed(
					handler,
					onLimitExceeded,
					readRequestQueueLimit ?? 5000,
					`HTTP read admission on port ${port}`
				);
	if (reads === handler && writes === handler) return handler;
	return (request, response) => {
		if (isReadMethod(request.method)) return reads(request, response);
		if (queueWrites && checkAnalyticsEnabled()) request.receivedAt = performance.now();
		return writes(request, response);
	};
}

function getHTTPServer(port: number, secure: boolean, options: ServerOptions) {
	claimPortForThreadType(port, options);
	const threadType = options?.threadType;
	const { mtls: isMtls, usageType } = options || {};
	if (usageType === 'replication') {
		replicationPorts.add(String(port));
		if (httpServers[port]?.udsMirrorUwsConfig?.servedBy === 'uws') {
			harperLogger.warn(
				`A replication listener registered on port ${port} is not reached through its uWS-served Unix domain sockets. Restart to serve them with Node.`
			);
		}
	}
	const isOperationsServer = usageType === 'operations-api';
	setPortServerMap(port, { protocol_name: secure ? 'HTTPS' : 'HTTP', name: getComponentName() });
	if (!httpServers[port]) {
		// TODO: These should all come from httpOptions or operationsApiOptions
		const serverPrefix = isOperationsServer ? 'operationsApi_network' : (usageType ?? 'http');
		// uWS plaintext-HTTP path (#914, HARPER_UWS_HTTP): back a non-secure TCP HTTP port with
		// uWS directly instead of a Node http server. This is the flag used to run the
		// integration suite through uWS (no symphony/UDS needed). WebSocket upgrades are wired on this
		// path via onWebSocket's uWS branch; it's opt-in and separate from the UDS mirrors (http.domainSocketServer).
		const lastColon = String(port).lastIndexOf(':');
		const uwsPort = lastColon > 0 ? +String(port).slice(lastColon + 1) : +port;
		if (
			process.env.HARPER_UWS_HTTP &&
			!secure &&
			!isOperationsServer &&
			!String(port).includes('/') &&
			!Number.isNaN(uwsPort) &&
			uwsUsable()
		) {
			uwsServeConfigs[port] = {
				port: uwsPort,
				host: lastColon > 0 ? String(port).slice(0, lastColon).replace(/[[\]]/g, '') : undefined,
				secure: false,
				handler: makeUwsHandler(
					port,
					isOperationsServer,
					env.get(serverPrefix + '_requestQueueLimit'),
					env.get(terms.CONFIG_PARAMS.HTTP_READREQUESTQUEUELIMIT)
				),
				uploadStallTimeout: env.get(serverPrefix + '_timeout'),
			};
			// Marker so the httpServers guard is satisfied and the caller has a truthy handle; the
			// actual listen happens in threadServer.js from uwsServeConfigs. onWebSocket() detects
			// this marker (server.uws) and wires native uWS WebSocket handling into the same config.
			httpServers[port] = { uws: true, port } as any;
			return httpServers[port];
		}
		const keepAliveTimeout = env.get(serverPrefix + '_keepAliveTimeout');
		const requestTimeout = env.get(serverPrefix + '_timeout');
		const headersTimeout = env.get(serverPrefix + '_headersTimeout');
		const options = {
			keepAliveTimeout,
			headersTimeout,
			requestTimeout,
			// we set this higher (2x times the default in v22, 8x times the default in v20) because it can help with
			// performance
			highWaterMark: 128 * 1024,
			...socketOptionDefaults,
			maxHeaderSize: env.get(terms.CONFIG_PARAMS.HTTP_MAXHEADERSIZE),
		};
		const mtls = env.get(serverPrefix + '_mtls');
		const mtlsRequired = env.get(serverPrefix + '_mtls_required');
		let http2;

		if (secure) {
			// check if we want to enable HTTP/2; operations server doesn't use HTTP/2 because it doesn't allow the
			// ALPNCallback to work with our custom protocol for replication
			http2 = env.get(serverPrefix + '_http2');
			// If we are in secure mode, we use HTTP/2 (createSecureServer from http2), with back-compat support
			// HTTP/1. We do not use HTTP/2 for insecure mode for a few reasons: browsers do not support insecure
			// HTTP/2. We have seen slower performance with HTTP/2, when used for directly benchmarking. We have
			// also seen problems with insecure HTTP/2 clients negotiating properly (Java HttpClient).
			// TODO: Add an option to not accept the root certificates, and only use the CA
			Object.assign(options, {
				allowHTTP1: true,
				rejectUnauthorized: Boolean(mtlsRequired),
				requestCert: Boolean(mtls || isMtls),
				ticketKeys: getTicketKeys(),
				SNICallback: createTLSSelector(usageType ?? 'server', mtls),
				// the listener-level cipher string is the only one OpenSSL honors (SNI contexts can't
				// carry their own), so resolve it from every configured source
				ciphers: getEffectiveTlsCiphers(usageType ?? 'server', mtls || isMtls),
			});
		}
		const requestHandler = async (nodeRequest: IncomingMessage, nodeResponse: any) => {
			const startTime = performance.now();
			const receivedAt = (nodeRequest as any).receivedAt;
			let requestId = 0;
			let request: Request;
			try {
				request = new Request(nodeRequest, nodeResponse);
				if (isOperationsServer) markOperationsRequest(request);
				if (httpOptions.logging?.id) request.requestId = requestId = getRequestId();
				// assign a more WHATWG compliant headers object, this is our real standard interface
				let response = isolatedApplicationUnavailable(request, isOperationsServer) ?? (await httpChain[port](request));
				if (!response) {
					// this means that the request was completely handled, presumably through the
					// nodeResponse and we are actually just done
					if (request._nodeResponse.statusCode) {
						logRequest(nodeRequest, request._nodeResponse.statusCode, requestId, performance.now() - startTime);
						return;
					}
					response = unhandled(request);
				}
				if (!response.headers?.set) {
					response.headers = new Headers(response.headers);
				}
				if (universalHeaders.length > 0) applyUniversalHeaders(response.headers);
				if (response.status === -1) {
					// This means the HDB stack didn't handle the request, and we can then cascade the request
					// to the server-level handler, forming the bridge to the slower legacy fastify framework that expects
					// to interact with a node HTTP server object.
					bridgeChainHeadersToNodeResponse(response.headers, nodeResponse, request._sessionHeaders);
					nodeRequest.baseRequest = request;
					nodeResponse.baseResponse = response;
					return httpServers[port].emit('unhandled', nodeRequest, nodeResponse);
				}
				const status = response.status || 200;
				nodeResponse.statusCode = status;
				const endTime = performance.now();
				const executionTime = endTime - startTime;
				let body = response.body;
				let sentBody;
				let deferWriteHead = false;
				if (response.handlesHeaders) request._sessionHeaders.sent = true; // it goes out without them
				if (!response.handlesHeaders) {
					const headers = response.headers || new Headers();
					if (!body) {
						if (request.method !== 'HEAD') {
							headers.set('Content-Length', '0');
						}
						sentBody = true;
					} else if (body.length >= 0) {
						if (typeof body === 'string') headers.set('Content-Length', Buffer.byteLength(body));
						else headers.set('Content-Length', body.length);
						sentBody = true;
					} else if (body instanceof Blob) {
						// if the size is available now, immediately set it
						if (body.size) headers.set('Content-Length', body.size);
						else if (body.on) {
							deferWriteHead = true;
							body.on('size', (size) => {
								// we can also try to set the Content-Length once the header is read and
								// the size available. but if writeHead is called, this will have no effect. So we
								// need to defer writeHead if we are going to set this
								if (!nodeResponse.headersSent) nodeResponse.setHeader('Content-Length', size);
							});
						}
						body = body.stream();
					}
					let serverTiming = `hdb;dur=${executionTime.toFixed(2)}`;
					if (response.wasCacheMiss) {
						serverTiming += ', miss';
					}
					appendHeader(headers, 'Server-Timing', serverTiming, true);
					if (!nodeResponse.headersSent) {
						if (deferWriteHead) {
							// if we are deferring, we need to set the statusCode and headers, let any other headers be set later
							// until the first write

							if (headers) {
								if (headers[Symbol.iterator]) {
									for (const [name, value] of headers) {
										nodeResponse.setHeader(name, value);
									}
								} else {
									for (const name in headers) {
										nodeResponse.setHeader(name, headers[name]);
									}
								}
							}
							stageSessionHeaders(nodeResponse, request._sessionHeaders);
						} // else the fast path, if we don't have to defer
						// toWriteHeadHeaders converts iterable headers to an object writeHead accepts (a flat
						// array form is required otherwise, and `Array.from` would pass invalid nested tuples).
						else
							nodeResponse.writeHead(
								status,
								withSessionHeaders(toWriteHeadHeaders(headers), request._sessionHeaders, nodeResponse)
							);
					}
					if (sentBody) nodeResponse.end(body);
				} else if (universalHeaders.length > 0 && !nodeResponse.headersSent) {
					// Known limitation: a handler that synchronously calls writeHead before
					// returning { handlesHeaders: true } has already sent headers and cannot
					// receive universal headers (no in-tree component does this).
					// handlesHeaders responses (e.g. static's send() stream) write their own headers
					// directly to nodeResponse; pre-set universal headers as defaults — a header the
					// stream sets itself (same name) will overwrite these
					for (const [key, value] of universalHeaders) {
						if (!nodeResponse.hasHeader(key)) nodeResponse.setHeader(key, value);
					}
				}
				const handlerPath = request.handlerPath;
				const method = request.method;
				const cacheType =
					response.wasCacheMiss == undefined ? undefined : response.wasCacheMiss ? 'cache-miss' : 'cache-hit';
				recordAction(executionTime, 'duration', handlerPath, method, cacheType);
				if (receivedAt !== undefined)
					recordAction(endTime - receivedAt, METRIC.REQUEST_TIME, handlerPath, method, cacheType);
				if (!sentBody) {
					if (body instanceof ReadableStream) body = Readable.fromWeb(body);
					// Only wrap non-stream iterables. Re-wrapping an existing Node stream in
					// `Readable.from()` is redundant and breaks destroy propagation: on client
					// disconnect we destroy the wrapper, which does NOT close the wrapped stream
					// (so e.g. an SSE PassThrough never sees 'close' and its session leaks). A
					// real stream already has `.pipe`, so it flows through the branch below.
					else if (!(body instanceof Readable) && (body[Symbol.iterator] || body[Symbol.asyncIterator]))
						body = Readable.from(body);

					// the head may still turn into an error status, so record what the response carries on close
					if (body?.pipe && !nodeResponse.headersSent && !nodeResponse.destroyed)
						nodeResponse.once('close', () =>
							recordOutcome(nodeResponse.statusCode, nodeRequest, requestId, executionTime, handlerPath, method)
						);
					else recordOutcome(status, nodeRequest, requestId, executionTime, handlerPath, method);

					// if it is a stream, pipe it
					if (body?.pipe) pipeBodyToResponse(body, nodeResponse, handlerPath, method, endTime, request._sessionHeaders);
					// else just send the buffer/string
					else if (body?.then)
						body.then((body) => {
							nodeResponse.end(body);
						}, onError);
					else nodeResponse.end(body);
				} else recordOutcome(status, nodeRequest, requestId, executionTime, handlerPath, method);
			} catch (error) {
				onError(error);
			}
			function onError(error) {
				const headers = error.headers;
				// the HTTP status may be carried as `statusCode` (our error classes) or `status` (e.g. a thrown plain object)
				const statusCode = error.statusCode ?? error.status;
				const status = statusCode || 500;
				try {
					if (universalHeaders.length > 0 && !nodeResponse.headersSent) {
						// universal headers apply to error responses too; writeHead's explicit
						// headers take precedence, so error-provided headers still win
						for (const [key, value] of universalHeaders) {
							if (!nodeResponse.hasHeader(key)) nodeResponse.setHeader(key, value);
						}
					}
					nodeResponse.writeHead(
						status,
						withSessionHeaders(toWriteHeadHeaders(headers), request?._sessionHeaders, nodeResponse)
					);
				} catch {
					// silently ignore errors writing headers, because they may have been set already
					if (!nodeResponse.headersSent) stageSessionHeaders(nodeResponse, request?._sessionHeaders);
				}
				nodeResponse.end(errorToString(error));
				logRequest(nodeRequest, status, requestId, performance.now() - startTime);
				// a status code is interpreted as an expected error, so just info or warn, otherwise log as error
				if (statusCode) {
					if (statusCode === 500) harperLogger.warn(errorForLog(error));
					else harperLogger.info(errorForLog(error));
				} else harperLogger.error(errorForLog(error));
			}
		};
		const rejectionHeaders = readRejectionHeaders(isOperationsServer);
		const queuedRequestHandler = throttleRequests(
			port,
			requestHandler,
			(nodeRequest: IncomingMessage, nodeResponse: any) => {
				// if the request queue is taking too long, we want to return an error
				if (isReadMethod(nodeRequest.method)) {
					for (const [name, value] of rejectionHeaders(nodeRequest.headers.origin)) nodeResponse.setHeader(name, value);
				}
				nodeResponse.statusCode = 503;
				nodeResponse.end('Service unavailable, exceeded request queue limit');
				recordAction(true, 'service-unavailable', port);
			},
			env.get(serverPrefix + '_requestQueueLimit'),
			env.get(terms.CONFIG_PARAMS.HTTP_READREQUESTQUEUELIMIT)
		);
		const server = (httpServers[port] = (
			secure ? (http2 ? createSecureServer : createSecureServerHttp1) : createServer
		)(options, queuedRequestHandler));
		if (http2) (server as any).servesHttp2 = true;

		// Node v16 and earlier required setting this as a property; but carefully, we must only set if it is actually a
		// number or it will actually crash the server
		if (keepAliveTimeout >= 0) server.keepAliveTimeout = keepAliveTimeout;
		if (headersTimeout >= 0) server.headersTimeout = headersTimeout;

		/* Should we use HTTP2 on upgrade?:
		httpServers[port].on('upgrade', function upgrade(request, socket, head) {
			wss.handleUpgrade(request, socket, head, function done(ws) {
				wss.emit('connection', ws, request);
			});
		});*/
		if (secure) {
			if (!server.ports) server.ports = [];
			server.ports.push(port);
			server.appliedCiphers = options.ciphers ?? null;
			server.verifiesClientCerts = Boolean(mtls || isMtls);
			server.mtlsRequired = Boolean(mtlsRequired);
			if (isOperationsServer) server.networkAccessScope = 'operations';
			options.SNICallback.initialize(server);
			if (mtls) server.mtlsConfig = mtls;
			server.on('secureConnection', (socket) => {
				if (socket._parent.startTime) recordAction(performance.now() - socket._parent.startTime, 'tls-handshake', port);
				recordAction(socket.isSessionReused(), 'tls-reused', port);
			});
			server.isSecure = true;
		}
		registerServer(server, port);
		// macOS doesn't support SO_REUSEPORT on all socket types; operations API also doesn't need it
		if (isOperationsServer || process.platform === 'darwin') server.noReusePort = true;

		// Operations API domain socket connections bypass auth (equivalent to local access)
		if (isOperationsServer && String(port).includes('/')) server.bypassLocalAuth = true;

		// Create a corresponding Unix Domain Socket mirror for secure ports, on the threads that bind the port
		const socketsDir =
			secure && env.get(terms.CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS) && shouldBindListenerHere(port)
				? ensureSocketsDirectory()
				: undefined;
		if (socketsDir) {
			const isolatedApplication = thisThreadsIsolatedApplication();
			const socketName = isolatedApplication
				? applicationSocketName(isolatedApplication, port)
				: `${getWorkerIndex()}-${port}`;
			const udsPath = join(socketsDir, `${socketName}.sock`);
			const yamlPath = join(socketsDir, `${socketName}.yaml`);
			if (threadType) claimListener(udsPath, threadType);

			// Built for every mirror: it serves the socket when uWS is not chosen, and is what a uWS mirror
			// falls back to when the uWS one cannot be served (see threadServer.ts's listenOnUwsServer).
			const udsServer = createServer(
				{
					keepAliveTimeout,
					headersTimeout,
					requestTimeout,
					highWaterMark: 128 * 1024,
					...socketOptionDefaults,
					maxHeaderSize: env.get(terms.CONFIG_PARAMS.HTTP_MAXHEADERSIZE),
				},
				queuedRequestHandler
			);

			udsServer.isPerThreadSocket = true;
			// Mirror the secure server's mTLS config so a client cert forwarded by the
			// fronting proxy (PROXY v2 TLVs) authenticates exactly like one this worker
			// terminated itself.
			udsServer.verifiesClientCerts = server.verifiesClientCerts;
			udsServer.mtlsRequired = server.mtlsRequired;
			if (mtls) udsServer.mtlsConfig = mtls;
			enableProxyProtocol(udsServer);
			// Let onWebSocket() attach its 'upgrade' dispatch to this mirror too — a Node
			// HTTP server with no 'upgrade' listener destroys upgrade sockets with no
			// response and no log.
			server.udsMirror = udsServer;
			if (servesDomainSocketWithUws(usageType)) {
				// threadServer.ts binds this with createUwsServer(), or binds udsServer in its place
				uwsServeConfigs[udsPath] = {
					socketPath: udsPath,
					secure: true,
					handler: makeUwsHandler(
						port,
						isOperationsServer,
						env.get(serverPrefix + '_requestQueueLimit'),
						env.get(terms.CONFIG_PARAMS.HTTP_READREQUESTQUEUELIMIT)
					),
					// the client, its TLS facts and certificate come in the PROXY header, as on the Node mirror
					proxyProtocol: true,
					mtlsConfig: udsServer.mtlsConfig,
					// as the Node mirror applies them (Node resolved their defaults); uWS then bounds a paused
					// upload by requestTimeout, so the adapter's own stall timer stays off
					keepAliveTimeout: udsServer.keepAliveTimeout,
					headersTimeout: udsServer.headersTimeout,
					requestTimeout: udsServer.requestTimeout,
					uploadStallTimeout: 0,
					// the Node mirror sets no ceiling of its own; the per-request limit is http.maxRequestBodySize
					maxBodyBytes: Number.MAX_SAFE_INTEGER,
					wsMaxPayload: 100 * 1024 * 1024,
					chainPort: port,
					fallbackServer: udsServer,
				};
				// Let onWebSocket() install its wsHandler on this mirror too
				server.udsMirrorUwsConfig = uwsServeConfigs[udsPath];
			} else SERVERS[udsPath] = udsServer;
			registerUdsCleanupPaths(udsPath, yamlPath);

			// both servers decode PROXY v2 there, client certificates included
			const writeMetadata = () => writeUdsMetadata(yamlPath, port, server, undefined, undefined, true);
			publishUdsMetadata(udsPath, options.SNICallback.ready, server, writeMetadata);

			// Optional cleartext HTTP/2 mirror (spike: HARPER_H2C_UDS=1). A separate socket
			// (`<worker>-<port>-h2.sock`) so a fronting proxy can route by negotiated ALPN:
			// h2 connections here, http/1.1 to the plain mirror above. The metadata yaml
			// carries `protocol: h2` so the proxy can discover which socket speaks what.
			if (process.env.HARPER_H2C_UDS) {
				const udsPathH2 = join(socketsDir, `${socketName}-h2.sock`);
				const yamlPathH2 = join(socketsDir, `${socketName}-h2.yaml`);
				if (threadType) claimListener(udsPathH2, threadType);
				const h2Server = createH2CServer({}, queuedRequestHandler);
				// A stray non-h2 client (or a truncated preface) fails the session, not the worker.
				h2Server.on('sessionError', (error: Error) => {
					harperLogger.debug('h2c UDS session error:', error);
				});
				const h2Front = createH2CProxyFront(h2Server) as any;
				h2Front.isPerThreadSocket = true;
				// Same mTLS mirroring as the h1 UDS server. Set on both servers: the
				// compat req.socket.server resolves through the accepting net server
				// (the front), but guard against Node reassigning socket.server during
				// the h2 connection handoff.
				h2Front.verifiesClientCerts = server.verifiesClientCerts;
				h2Front.mtlsRequired = server.mtlsRequired;
				(h2Server as any).verifiesClientCerts = server.verifiesClientCerts;
				(h2Server as any).mtlsRequired = server.mtlsRequired;
				if (mtls) {
					h2Front.mtlsConfig = mtls;
					(h2Server as any).mtlsConfig = mtls;
				}
				SERVERS[udsPathH2] = h2Front;
				registerUdsCleanupPaths(udsPathH2, yamlPathH2);

				const writeMetadataH2 = () => writeUdsMetadata(yamlPathH2, port, server, 'h2', undefined, true);
				publishUdsMetadata(udsPathH2, options.SNICallback.ready, server, writeMetadataH2);
			}
		}
	}
	return httpServers[port];
}

/**
 * uWS backend (#914): builds the per-request handler for a uWS UDS server. Mirrors the Bun
 * fetchHandler's post-processing (httpChain, unhandled, universalHeaders, Server-Timing,
 * analytics, logging) but returns a plain Harper response descriptor for createUwsServer to
 * serialize onto the uWS HttpResponse. When the chain doesn't handle the request (status === -1)
 * and a Fastify fallback is registered for the port, it delegates via inject() (see injectToFastify),
 * mirroring the Bun path — so legacy Fastify routes work behind uWS too.
 */
export function makeUwsHandler(
	port: number | string,
	isOperationsServer: boolean,
	requestQueueLimit?: number,
	readRequestQueueLimit?: number | false | null
) {
	// Build a fresh response descriptor rather than mutating what the chain returned: a handler may
	// return a WHATWG `Response` (read-only `status`/`body` accessors), which the Bun path also never
	// mutates. `headers` is normalized in place the same way the Bun path does.
	const handle = async (request: any) => {
		const startTime = performance.now();
		const receivedAt = request.receivedAt;
		let requestId = 0;
		if (isOperationsServer) markOperationsRequest(request);
		if (httpOptions.logging?.id) request.requestId = requestId = getRequestId();
		let response = isolatedApplicationUnavailable(request, isOperationsServer) ?? (await httpChain[port](request));
		if (!response) response = unhandled(request);
		let headers = response.headers;
		if (!headers?.set) headers = new Headers(headers);
		if (response.status === -1) {
			// The chain didn't handle it. If a Fastify fallback is registered for this port (legacy
			// custom-function routes via server.http(fastify.server)), delegate to it via inject(),
			// mirroring the Bun path; otherwise it's a genuine 404. Neither branch below reuses
			// `headers` above (both build a fresh Headers from the fallback response), so universal
			// headers must be (re-)applied on whichever Headers object actually gets returned.
			const fastify = fastifyInstances[port];
			if (fastify) {
				const injectResult = await injectWithBaseRequest(request, () =>
					injectToFastify(fastify, {
						method: request.method,
						url: request.url,
						headers: request.headers.asObject,
						body: request.body, // stream; inject() consumes it as the payload
						ip: isOperationsServer ? request.ip : undefined,
						remoteAddress: request.ip,
					})
				);
				const respHeaders = new Headers();
				for (const [k, v] of Object.entries(injectResult.headers)) {
					if (v == null) continue;
					// Keep Set-Cookie multi-valued (Harper Headers + writeHeaders emit each separately);
					// only comma-join other repeated headers.
					if (Array.isArray(v)) respHeaders.set(k, k.toLowerCase() === 'set-cookie' ? v : v.join(', '));
					else respHeaders.set(k, String(v));
				}
				mergeChainHeadersIntoFallback(headers, respHeaders);
				if (universalHeaders.length > 0) applyUniversalHeaders(respHeaders);
				logHttpRequest(request, injectResult.statusCode, requestId, performance.now() - startTime);
				const responseStream = injectResult.stream();
				if (streamInjectedResponse(injectResult, responseStream, request)) {
					return { status: injectResult.statusCode, headers: respHeaders, body: responseStream };
				}
				const chunks: Buffer[] = [];
				for await (const chunk of responseStream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
				return {
					status: injectResult.statusCode,
					headers: respHeaders,
					body: chunks.length > 0 ? Buffer.concat(chunks) : null,
				};
			}
			logHttpRequest(request, 404, requestId, performance.now() - startTime);
			const notFoundHeaders = new Headers({ 'content-type': 'text/plain' });
			mergeChainHeadersIntoFallback(headers, notFoundHeaders);
			if (universalHeaders.length > 0) applyUniversalHeaders(notFoundHeaders);
			return { status: 404, headers: notFoundHeaders, body: 'Not found\n' };
		}
		if (universalHeaders.length > 0) applyUniversalHeaders(headers);
		const status = response.status || 200;
		const endTime = performance.now();
		const executionTime = endTime - startTime;
		if (!response.handlesHeaders) {
			let serverTiming = `hdb;dur=${executionTime.toFixed(2)}`;
			if (response.wasCacheMiss) serverTiming += ', miss';
			appendHeader(headers, 'Server-Timing', serverTiming, true);
		}
		const cacheType =
			response.wasCacheMiss == undefined ? undefined : response.wasCacheMiss ? 'cache-miss' : 'cache-hit';
		recordAction(executionTime, 'duration', request.handlerPath, request.method, cacheType);
		if (receivedAt !== undefined)
			recordAction(endTime - receivedAt, METRIC.REQUEST_TIME, request.handlerPath, request.method, cacheType);
		recordActionBinary(status < 400, 'success', request.handlerPath, request.method);
		if (checkAnalyticsEnabled()) recordActionBinary(1, 'response_' + status, request.handlerPath, request.method);
		logHttpRequest(request, status, requestId, executionTime);
		// Static handlers (the only handlesHeaders producers) return a `send` SendStream, which writes its
		// own head and body to a Node ServerResponse and starts only once piped to one.
		if (response.handlesHeaders && response.body && typeof response.body.pipe === 'function') {
			// send() may return 304 (conditional GET) or 206/416 (Range) — honor the status it set.
			const sent = await startSendStream(response.body, headers, status, request.signal);
			return {
				status: sent.status,
				headers,
				handlesHeaders: true,
				body: sent.body,
				contentLength: sent.contentLength,
			};
		}
		let body = response.body;
		// framed with its length when the blob knows it, as the Node mirror does
		const contentLength = body instanceof Blob && body.size > 0 ? body.size : undefined;
		if (contentLength !== undefined && request.method === 'HEAD') headers.set('content-length', String(contentLength));
		if (body instanceof Blob && contentLength === undefined && request.method !== 'HEAD') {
			try {
				body = await startBlobStream(body, request);
			} catch (error) {
				if (request.isAborted) throw error;
				// answered as the Node mirror's pipeBeforeHeaders answers it
				const answer = errorBeforeHeaders(error);
				for (const name of STAGED_ENTITY_HEADERS) headers.delete(name);
				headers.set('cache-control', 'no-store');
				for (const name in answer.headers) headers.set(name, answer.headers[name]);
				return { status: answer.status, headers, body: answer.body };
			}
		} else if (body == null) body = null;
		else if (!isFinalUwsBody(body)) body = await normalizeUwsBody(body, request);
		return { status, headers, handlesHeaders: response.handlesHeaders, body, contentLength };
	};
	const rejectionHeaders = readRejectionHeaders(isOperationsServer);
	return throttleRequests(
		port,
		handle,
		(request: any) => {
			recordAction(true, 'service-unavailable', port);
			return {
				status: 503,
				headers: isReadMethod(request.method)
					? rejectionHeaders(request.headers.get('origin'))
					: new Headers({ 'content-type': 'text/plain' }),
				body: 'Service unavailable, exceeded request queue limit',
			};
		},
		requestQueueLimit,
		readRequestQueueLimit
	);
}

/**
 * Start a `send` SendStream against a ServerResponse stand-in and resolve once it has settled its
 * head: the status (send's 304, 206 and 416 included) and the headers it set, which it writes onto
 * `headers`. The file then streams through the returned body with backpressure, with its
 * Content-Length; a response send ends without streaming a file (304, HEAD, a redirect) resolves
 * with what it wrote. A failure before then (send's 404 and 416 among them) resolves with the error
 * response the Node mirror writes for it.
 */
function startSendStream(
	sendStream: any,
	headers: Headers,
	defaultStatus: number,
	signal?: AbortSignal
): Promise<{ status: number; body: Readable | Buffer | null; contentLength?: number }> {
	return new Promise((resolve, reject) => {
		// a file stream's chunks are 64 KiB; a smaller highWaterMark would stall the pipe once per chunk
		const dest: any = new PassThrough({ highWaterMark: 64 * 1024 });
		Object.assign(dest, {
			setHeader: (n: string, v: any) => headers.set(n, v),
			getHeader: (n: string) => headers.get(n),
			removeHeader: (n: string) => (headers as any).delete(n.toLowerCase()),
			// send conveys 304/206/416 via statusCode and/or writeHead's status arg — capture both so
			// conditional-GET and Range responses aren't flattened to the default 200.
			writeHead: (s: number, hdrs?: any) => {
				if (s) dest.statusCode = s;
				if (hdrs) for (const k in hdrs) headers.set(k, hdrs[k]);
			},
			statusCode: defaultStatus,
			headersSent: false,
			// 'on-finished' (used by 'send') treats a non-false `finished` as already-done and destroys
			// the read stream before data flows; keep it false so it waits for the 'finish' event.
			finished: false,
		});
		// streamResponse() takes over its errors, but one can come first
		dest.on('error', () => {});
		// What send ends without a file (a redirect page; nothing for 304 or HEAD) is the whole body. It is
		// taken here: through the PassThrough, a body past its highWaterMark would hold 'finish' for a reader.
		let fileStarted = false;
		let bodyWithoutFile: Buffer | null = null;
		const endDest = dest.end;
		dest.end = function (chunk?: any, encoding?: any, callback?: any) {
			if (fileStarted || chunk == null || typeof chunk === 'function')
				return endDest.call(this, chunk, encoding, callback);
			bodyWithoutFile = Buffer.isBuffer(chunk)
				? chunk
				: Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8');
			return endDest.call(this, typeof encoding === 'function' ? encoding : callback);
		};
		let settled = false;
		const onAbort = () => {
			settled = true;
			sendStream.destroy?.();
			dest.destroy();
			reject(new Error('client aborted'));
		};
		const settle = (streaming: boolean) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener('abort', onAbort);
			const status = dest.statusCode || defaultStatus;
			if (!streaming) return resolve({ status, body: bodyWithoutFile ?? dest.read() });
			const length = Number(headers.get('content-length'));
			resolve({ status, body: dest, contentLength: Number.isSafeInteger(length) && length >= 0 ? length : undefined });
		};
		if (signal) {
			if (signal.aborted) return onAbort();
			signal.addEventListener('abort', onAbort, { once: true });
		}
		sendStream.once('stream', (fileStream: Readable) => {
			fileStarted = true;
			// the response stopped reading (the client left, or the transfer failed): close the file
			if (dest.destroyed) return fileStream.destroy();
			dest.once('close', () => fileStream.destroy());
			// settled once the file is open, so failing to open it is still an error response
			fileStream.once('ready', () => settle(true));
		});
		dest.once('finish', () => settle(false));
		sendStream.on('error', (error: Error) => {
			if (settled) return dest.destroy(error);
			settled = true;
			signal?.removeEventListener('abort', onAbort);
			// answered as the Node mirror answers it (answerBeforeHeaders): send's 404 and 416 with no path
			// in the message, and the 416's Content-Range
			try {
				const answer = errorBeforeHeaders(error);
				for (const name of STAGED_ENTITY_HEADERS) headers.delete(name);
				headers.set('cache-control', 'no-store');
				for (const name in answer.headers) headers.set(name, answer.headers[name]);
				resolve({ status: answer.status, body: Buffer.from(answer.body) });
			} catch {
				reject(new Error('Internal Server Error'));
			}
		});
		sendStream.pipe(dest);
	});
}

function isFinalUwsBody(body: unknown): body is string | Uint8Array {
	return typeof body === 'string' || body instanceof Uint8Array;
}

/**
 * uWS: normalize a Harper response body into what the adapter can serialize. Finite bodies collapse
 * to a string/Buffer; a Blob, Node stream or async-iterable is returned as a Readable so writeResponse can
 * stream it incrementally (buffering an SSE/event-stream body here would never return). A client
 * disconnect stops the collapse of a sync iterable.
 */
async function normalizeUwsBody(
	body: any,
	request: { readonly isAborted: boolean }
): Promise<string | Buffer | Uint8Array | Readable | null> {
	if (body == null) return null;
	if (isFinalUwsBody(body)) return body;
	if (body instanceof Blob) return Readable.fromWeb(body.stream() as any);
	if (typeof body.then === 'function') return normalizeUwsBody(await body, request);
	// Already a Node stream — stream it as-is (re-wrapping in Readable.from breaks destroy propagation).
	if (typeof body.pipe === 'function') return body;
	// Async-iterable (e.g. an event queue) — adapt to a Readable and stream it.
	if (body[Symbol.asyncIterator]) return Readable.from(body);
	// Sync iterable — small/finite, collapse to a buffer.
	if (body[Symbol.iterator]) {
		const chunks: Buffer[] = [];
		for (const chunk of body) {
			if (request.isAborted) throw new Error('client aborted');
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		return Buffer.concat(chunks);
	}
	return String(body);
}

/**
 * A Blob of unknown size (one still being written) can fail before its first byte, which still has a status
 * to answer with, as the Node mirror's pipeBeforeHeaders does; so its first chunk is read before the head.
 */
async function startBlobStream(blob: Blob, request: { readonly isAborted: boolean }): Promise<Readable> {
	const reader = blob.stream().getReader();
	// cancelling releases the blob's file; it settles at once on a stream that already ended or failed
	const cancel = (reason?: unknown) => reader.cancel(reason).catch(() => {});
	let next: Promise<ReadableStreamReadResult<Uint8Array>> | undefined = reader.read();
	await next;
	if (request.isAborted) {
		cancel();
		throw new Error('client aborted');
	}
	return new Readable({
		async read() {
			try {
				const chunk = await (next ?? reader.read());
				next = undefined;
				this.push(chunk.done ? null : chunk.value);
			} catch (error) {
				this.destroy(error);
			}
		},
		destroy(error, callback) {
			cancel(error);
			callback(error);
		},
	});
}

/**
 * Bun-specific HTTP server setup. Instead of creating a Node http.Server, we store a fetch handler config
 * that will be passed to Bun.serve() when listenOnPorts() is called in threadServer.js.
 */
function getBunHTTPServer(port: number, secure: boolean, options: ServerOptions) {
	claimPortForThreadType(port, options);
	const { usageType } = options || {};
	const isOperationsServer = usageType === 'operations-api';
	setPortServerMap(port, { protocol_name: secure ? 'HTTPS' : 'HTTP', name: getComponentName() });
	if (!httpServers[port]) {
		const serverPrefix = isOperationsServer ? 'operationsApi_network' : (usageType ?? 'http');

		const fetchHandler = async (webRequest: globalThis.Request, bunServer: any): Promise<Response> => {
			const startTime = performance.now();
			let requestId = 0;
			let request: any;
			try {
				request = new BunRequest(webRequest, bunServer, secure);
				if (isOperationsServer) markOperationsRequest(request);
				if (httpOptions.logging?.id) request.requestId = requestId = getRequestId();
				let response = isolatedApplicationUnavailable(request, isOperationsServer) ?? (await httpChain[port](request));
				if (!response) {
					response = unhandled(request);
				}
				if (!response.headers?.set) {
					response.headers = new Headers(response.headers);
				}
				if (universalHeaders.length > 0) applyUniversalHeaders(response.headers);
				if (response.status === -1) {
					const fallbackServer = fallbackServers[port];
					if (fallbackServer) {
						// Delegate to the fallback server (e.g. Fastify) via node:http compatibility.
						// We create a Node-compatible IncomingMessage/ServerResponse and emit 'request'
						// on the fallback server, then capture the response.
						const answer = await bunDelegateToNodeServer(fallbackServer, webRequest, request, response.headers);
						addSessionHeaders(answer.headers, request);
						return answer;
					}
					logHttpRequest(request, 404, requestId, performance.now() - startTime);
					const notFoundHeaders = new globalThis.Headers();
					mergeChainHeadersIntoFallback(response.headers, notFoundHeaders);
					if (universalHeaders.length > 0) applyUniversalHeaders(notFoundHeaders);
					addSessionHeaders(notFoundHeaders, request);
					return new Response('Not found\n', { status: 404, headers: notFoundHeaders });
				}
				const status = response.status || 200;
				const endTime = performance.now();
				const executionTime = endTime - startTime;
				let body = response.body;
				const responseHeaders = new globalThis.Headers();
				if (response.handlesHeaders) request._sessionHeaders.sent = true; // it goes out without them
				if (!response.handlesHeaders) {
					const headers = response.headers || new Headers();
					let serverTiming = `hdb;dur=${executionTime.toFixed(2)}`;
					if (response.wasCacheMiss) {
						serverTiming += ', miss';
					}
					appendHeader(headers, 'Server-Timing', serverTiming, true);
					// Convert Harper Headers to Web Headers
					if (headers[Symbol.iterator]) {
						for (const [name, value] of headers) {
							if (Array.isArray(value)) {
								for (const v of value) responseHeaders.append(name, v);
							} else if (value != null) {
								responseHeaders.set(name, String(value));
							}
						}
					}
					addSessionHeaders(responseHeaders, request);
					if (!body) {
						if (request.method !== 'HEAD') {
							responseHeaders.set('Content-Length', '0');
						}
						body = null;
					} else if (body.length >= 0) {
						if (typeof body === 'string') responseHeaders.set('Content-Length', String(Buffer.byteLength(body)));
						else responseHeaders.set('Content-Length', String(body.length));
					} else if (body instanceof Blob) {
						if (body.size) responseHeaders.set('Content-Length', String(body.size));
						body = body.stream();
					}
				} else if (universalHeaders.length > 0) {
					// handlesHeaders responses write their own headers via the pipe shim below;
					// pre-set universal headers as defaults — the stream's own setHeader calls
					// (same name) overwrite these
					for (const [key, value] of universalHeaders) {
						responseHeaders.set(key, value);
					}
				}
				// Propagate Connection: close so Bun closes the TCP connection after this response,
				// preventing stale keep-alive sockets from causing silent hangs on subsequent requests.
				if (webRequest.headers.get('connection')?.toLowerCase() === 'close') {
					responseHeaders.set('connection', 'close');
				}
				const handlerPath = request.handlerPath;
				const method = request.method;
				const cacheType =
					response.wasCacheMiss == undefined ? undefined : response.wasCacheMiss ? 'cache-miss' : 'cache-hit';
				recordAction(executionTime, 'duration', handlerPath, method, cacheType);
				recordActionBinary(status < 400, 'success', handlerPath, method);
				if (checkAnalyticsEnabled()) recordActionBinary(1, 'response_' + status, handlerPath, method);
				logHttpRequest(request, status, requestId, executionTime);
				// Convert body to something Bun's Response can accept
				if (body instanceof ReadableStream) {
					return new Response(body, { status, headers: responseHeaders });
				}
				if (body?.[Symbol.iterator] || body?.[Symbol.asyncIterator]) {
					body = Readable.from(body);
				}
				if (body?.pipe) {
					// Some streams (e.g. SendStream from 'send') call setHeader/writeHead on the
					// pipe destination, expecting an http.ServerResponse. Use a Writable with a
					// minimal shim so those calls capture headers, and buffer the data before
					// returning a Response (avoids Readable.toWeb() compat issues with Bun).
					const chunks: Buffer[] = [];
					const buffer = await new Promise<Buffer>((resolve, reject) => {
						const dest = new Writable({
							write(chunk, _encoding, callback) {
								chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
								callback();
							},
							final(callback) {
								callback();
								resolve(Buffer.concat(chunks));
							},
						});
						Object.assign(dest, {
							setHeader: (n: string, v: string) => responseHeaders.set(n, String(v)),
							getHeader: (n: string) => responseHeaders.get(n),
							removeHeader: (n: string) => responseHeaders.delete(n),
							writeHead: (_s: number, hdrs?: any) => {
								if (hdrs) for (const [k, v] of Object.entries(hdrs)) responseHeaders.set(k, String(v));
							},
							statusCode: status,
							headersSent: false,
							// 'on-finished' (used by 'send') checks msg.finished to see if stream is done.
							// Writable.finished is undefined in Bun (not boolean), so isFinished() returns undefined
							// which !== false, causing on-finished to call cleanup() immediately and destroy the
							// ReadStream before data flows. Setting finished: false makes it wait for 'finish' event.
							finished: false,
						});
						body.on('error', reject);
						dest.on('error', reject);
						body.pipe(dest);
					});
					responseHeaders.set('Content-Length', String(buffer.length));
					return new Response(buffer, { status, headers: responseHeaders });
				}
				if (body?.then) {
					body = await body;
				}
				return new Response(body, { status, headers: responseHeaders });
			} catch (error) {
				// the HTTP status may be carried as `statusCode` (our error classes) or `status` (e.g. a thrown plain object)
				const statusCode = error.statusCode ?? error.status;
				const status = statusCode || 500;
				logHttpRequest(null, status, requestId, performance.now() - startTime);
				if (statusCode) {
					if (statusCode === 500) harperLogger.warn(errorForLog(error));
					else harperLogger.info(errorForLog(error));
				} else harperLogger.error(errorForLog(error));
				const errorHeaders = error.headers;
				const sessionHeaders = request?._sessionHeaders.take();
				if (errorHeaders || sessionHeaders || universalHeaders.length > 0) {
					const headers = new globalThis.Headers();
					// error.headers may be an iterable Headers or a plain object, same as
					// toWriteHeadHeaders accepts on the Node path
					if (errorHeaders?.[Symbol.iterator]) {
						for (const [key, value] of errorHeaders) headers.append(key, String(value));
					} else if (errorHeaders) {
						for (const [key, value] of Object.entries(errorHeaders)) {
							if (Array.isArray(value)) for (const item of value) headers.append(key, String(item));
							else headers.set(key, String(value));
						}
					}
					// universal headers apply to error responses too; error-provided headers win
					applyUniversalHeaders(headers);
					if (sessionHeaders) for (const [name, value] of sessionHeaders) headers.append(name, value as string);
					return new Response(errorToString(error), { status, headers });
				}
				return new Response(errorToString(error), { status });
			}
		};

		// Store the config for Bun.serve() — will be started by threadServer.js listenOnPorts()
		// The operations API is main-thread-only and must NOT use SO_REUSEPORT — it's the one
		// exclusive port, which lets tooling (e.g. the integration-test loopback pool) detect an
		// address that's already in use instead of silently co-binding. Mirrors the Node path,
		// which sets server.noReusePort for isOperationsServer (see above).
		const rejectionHeaders = readRejectionHeaders(isOperationsServer);
		const config: any = {
			fetch: throttleRequests(
				port,
				fetchHandler,
				(request) => {
					recordAction(true, 'service-unavailable', port);
					return new Response('Service unavailable, exceeded request queue limit', {
						status: 503,
						headers: [...rejectionHeaders(request.headers.get('origin'))],
					});
				},
				undefined,
				env.get(terms.CONFIG_PARAMS.HTTP_READREQUESTQUEUELIMIT),
				false
			),
			reusePort: !isOperationsServer && process.platform !== 'darwin' && process.platform !== 'win32',
		};
		if (secure) {
			// TLS config for Bun
			// The resolved listener cipher string (getEffectiveTlsCiphers) is deliberately not applied
			// here: Bun terminates TLS with BoringSSL, which has no OpenSSL @SECLEVEL concept, and the
			// pseudo-server carries no appliedCiphers stamp so updateTLS's restart warning stays quiet.
			const mtls = env.get(serverPrefix + '_mtls');
			const tlsSelector = createTLSSelector(usageType ?? 'server', mtls);
			// Create a pseudo-server object so the TLS selector can store secureContexts on it
			const pseudoServer: any = { ports: [port], secureContexts: null, secureContextsListeners: [] };
			if (isOperationsServer) pseudoServer.networkAccessScope = 'operations';
			tlsSelector.initialize(pseudoServer);
			config.tlsSelector = tlsSelector;
			config.pseudoServer = pseudoServer;
			config.isSecure = true;
		}

		// Operations API domain socket connections bypass auth
		if (isOperationsServer && String(port).includes('/')) config.bypassLocalAuth = true;

		bunServeConfigs[port] = config;
		httpServers[port] = config; // sentinel so we don't create twice
	}
	return httpServers[port];
}

/**
 * Bridge a Bun fetch request to a Node.js http.Server (e.g. Fastify) by using Fastify's inject()
 * method to send the request through its internal router without needing a real socket.
 */
let fastifyInstances: Record<string | number, any> = {};
/**
 * Whether a request the port's chain leaves unhandled cascades to a server registered with
 * server.http(server) (a legacy Fastify app's included). The Node mirror cascades through 'unhandled'; the
 * uWS one has no counterpart, and its Fastify inject() buffers finite replies whole.
 */
export function hasCascadedServer(port: number | string): boolean {
	return Boolean(SERVERS[port]?.lastServer);
}

// Ports a replication listener registered on, whichever registration built the port's server
const replicationPorts = new Set<string>();

/** Replication reads its connection's Node socket (its certificate's authorizationError, unref()). */
export function hasReplicationListener(port: number | string): boolean {
	return replicationPorts.has(String(port));
}

export function registerFastifyInstance(port: string | number, instance: any) {
	fastifyInstances[port] = instance;
}

export function registerFallbackServer(port: string | number, listener: any) {
	fallbackServers[port] = listener;
}
const INTERNAL_USER_HEADER = 'x-harper-internal-pre-auth-user';

/**
 * Run a request through a Fastify instance via inject() — its internal router, no socket needed.
 * Shared by the Bun and uWS fallback-delegation paths. Strips any forged pre-auth header from the
 * client. Under Bun, when Harper's auth middleware resolved a user without credentials (e.g.
 * AUTHORIZE_LOCAL for loopback in dev), it is forwarded in that header so Fastify can skip its own
 * auth — only when no Authorization header was supplied; the uWS path passes Harper's request instead
 * (injectWithBaseRequest). `payloadAsStream` makes inject() resolve as soon as the response headers
 * are written and exposes the body as a Readable, so a long-lived SSE response (the MCP server-push
 * GET) streams instead of buffering forever.
 */
function injectToFastify(
	fastify: any,
	req: {
		method: string;
		url: string;
		headers: Record<string, any>;
		body?: Buffer | Readable;
		user?: any;
		ip?: string;
		remoteAddress?: string;
	}
) {
	const headers: Record<string, any> = {};
	for (const key in req.headers) {
		const lowerKey = key.toLowerCase();
		if (lowerKey !== INTERNAL_USER_HEADER && lowerKey !== terms.INTERNAL_CLIENT_ADDRESS_HEADER)
			headers[key] = req.headers[key];
	}
	if (req.ip) headers[terms.INTERNAL_CLIENT_ADDRESS_HEADER] = req.ip;
	// Both callers pass already-lowercased header keys (uWS lowercases at the protocol level →
	// RequestHeaders.asObject; Bun's webRequest.headers.forEach yields lowercase), so the literal
	// 'authorization' lookup is reliable — the pre-auth user is only forwarded when the client sent
	// no credentials of its own.
	if (req.user && !headers['authorization']) {
		headers[INTERNAL_USER_HEADER] = JSON.stringify(req.user);
	}
	return fastify.inject({
		method: req.method,
		url: req.url,
		headers,
		payload: req.body,
		payloadAsStream: true,
		remoteAddress: req.remoteAddress || undefined,
	});
}

// A cancelled injected stream must close the synthetic reply too. Otherwise Fastify keeps
// pulling the scrape or leaves the event-stream subscription alive after its client has gone.
function streamInjectedResponse(result: any, stream: Readable, request: { signal?: AbortSignal }) {
	const type = String(result.headers['content-type'] ?? '');
	const metrics = type.startsWith('application/openmetrics-text;') || type.startsWith('text/plain; version=0.0.4');
	if (!metrics && !type.includes('text/event-stream')) return false;
	const signal = metrics ? request.signal : undefined;
	const cancel = () => stream.destroy();
	stream.once('close', () => {
		signal?.removeEventListener('abort', cancel);
		result.raw?.res?.destroy?.();
	});
	if (signal?.aborted) cancel();
	else signal?.addEventListener('abort', cancel, { once: true });
	return true;
}

export async function bunDelegateToNodeServer(
	nodeServer: any,
	webRequest: globalThis.Request,
	bunRequest?: any,
	chainHeaders?: any
): Promise<Response> {
	// Check if there's a Fastify instance registered for this port (preferred path)
	for (const port in fallbackServers) {
		if (fallbackServers[port] === nodeServer && fastifyInstances[port]) {
			const fastify = fastifyInstances[port];
			const url = new URL(webRequest.url);
			const body = webRequest.body ? Buffer.from(await webRequest.arrayBuffer()) : undefined;
			const headers: Record<string, string> = {};
			webRequest.headers.forEach((value, key) => {
				headers[key] = value;
			});
			const injectResult = await injectToFastify(fastify, {
				method: webRequest.method,
				url: url.pathname + url.search,
				headers,
				body,
				user: bunRequest?.user,
				ip: bunRequest?.isOperationsServer ? bunRequest.ip : undefined,
			});
			const webHeaders = new globalThis.Headers();
			for (const [k, v] of Object.entries(injectResult.headers)) {
				if (v == null) continue;
				if (Array.isArray(v)) {
					if (k.toLowerCase() === 'set-cookie') {
						for (const single of v) webHeaders.append(k, String(single));
					} else webHeaders.set(k, v.join(', '));
				} else webHeaders.set(k, String(v));
			}
			// Propagate Connection: close so Bun closes the TCP connection after this response,
			// preventing stale keep-alive sockets from causing silent hangs on subsequent requests.
			if (webRequest.headers.get('connection')?.toLowerCase() === 'close') {
				webHeaders.set('connection', 'close');
			}
			mergeChainHeadersIntoFallback(chainHeaders, webHeaders);
			if (universalHeaders.length > 0) applyUniversalHeaders(webHeaders);
			const responseStream = injectResult.stream();
			if (streamInjectedResponse(injectResult, responseStream, webRequest)) {
				return new Response(Readable.toWeb(responseStream) as unknown as BodyInit, {
					status: injectResult.statusCode,
					headers: webHeaders,
				});
			}
			const chunks: Buffer[] = [];
			for await (const chunk of responseStream) chunks.push(Buffer.from(chunk));
			const payload = Buffer.concat(chunks);
			return new Response(payload.length > 0 ? payload : null, {
				status: injectResult.statusCode,
				headers: webHeaders,
			});
		}
	}
	// No Fastify instance found — return 404
	const notFoundHeaders = new globalThis.Headers();
	mergeChainHeadersIntoFallback(chainHeaders, notFoundHeaders);
	if (universalHeaders.length > 0) applyUniversalHeaders(notFoundHeaders);
	return new Response('Not found\n', { status: 404, headers: notFoundHeaders });
}

type SerializedRoute = { host?: string; urlPath?: string; order: string[] };
// Resolved order captured at chain-build time, keyed identically to httpChain/upgradeChains/
// websocketChains (kind → port → routes). Reporting the stored build-time order rather than
// recomputing from current responders guarantees get_status matches the callback chain actually
// serving that port: buildChains() writes both in the same pass, so a description can never
// describe an order the port isn't running (#1573).
const resolvedChainDescriptions: Record<string, Record<string, SerializedRoute[]>> = {
	http: {},
	upgrade: {},
	websocket: {},
};

const builtChainPorts: Record<string, Map<string, number | string>> = {
	http: new Map(),
	upgrade: new Map(),
	websocket: new Map(),
};

// A late registration on 'all' must rebuild every already-bound concrete port (#2418).
function buildChains(
	chains: Record<string, Function>,
	listeners: HttpEntry[],
	port: number | string,
	requestArgIndex: number = 0,
	kind: string = 'http'
) {
	builtChainPorts[kind].set(String(port), port);
	if (port !== 'all') {
		chains[port] = makeCallbackChain(listeners, port, requestArgIndex, kind);
		return;
	}
	for (const builtPort of builtChainPorts[kind].values()) {
		chains[builtPort] = makeCallbackChain(listeners, builtPort, requestArgIndex, kind);
	}
}

function makeCallbackChain(
	responders: typeof httpResponders,
	portNum: number | string,
	requestArgIndex: number = 0,
	kind: string = 'http'
) {
	const onCycle = () => {
		harperLogger.warn(
			`Cycle detected in ${kind} middleware before/after ordering on port ${portNum}; falling back to registration order.`
		);
	};
	// describeChains reuses the same resolvers as buildCallbackChain, so this is the served order.
	// onCycle is omitted: the build call owns the single cycle warning, and on a cycle describeChains
	// falls back to registration order exactly as the built chain does.
	const routes: SerializedRoute[] = describeChains(responders, portNum).map((route) => ({
		host: route.host,
		urlPath: route.urlPath,
		order: route.order.map((entry) => entry.name ?? '(anonymous)'),
	}));
	resolvedChainDescriptions[kind][portNum] = routes;
	if (harperLogger.debug) {
		for (const route of routes) {
			const scope = route.host || route.urlPath ? ` [${route.host ?? '*'}${route.urlPath ?? ''}]` : '';
			harperLogger.debug(
				`Resolved ${kind} middleware chain on port ${portNum}${scope}: ${route.order.join(' → ') || '(empty)'}`
			);
		}
	}
	return buildCallbackChain(
		responders,
		portNum,
		unhandled,
		onCycle,
		requestArgIndex,
		({ entryName, kind: refKind, target }) => {
			harperLogger.warn(
				`Middleware ordering: ${entryName ? `'${entryName}'` : 'a handler'} requested \`${refKind}: '${target}'\` but no handler named '${target}' is registered on port ${portNum}, so the constraint is ignored. Handler names are the config keys as registered (e.g. 'rest').`
			);
		}
	);
}

/**
 * Returns the resolved middleware order for every built HTTP, upgrade, and WebSocket chain on the
 * current thread, as plain serializable data (listeners omitted). Surfaced via the `get_status`
 * operation so chain placement can be verified on a running instance (#1573). The 'all' pseudo-port
 * is excluded: makeCallbackChain builds a chain for it, but it is not a bound listener (its
 * responders already fold into every concrete port's chain).
 *
 * Note: this reflects the calling thread's built chains. All HTTP worker threads register
 * identically, so any worker's view is representative.
 */
export function describeMiddlewareChains() {
	const concretePorts = (byPort: Record<string, SerializedRoute[]>) => {
		const out: Record<string, SerializedRoute[]> = {};
		for (const port of Object.keys(byPort)) if (port !== 'all') out[port] = byPort[port];
		return out;
	};
	return {
		http: concretePorts(resolvedChainDescriptions.http),
		upgrade: concretePorts(resolvedChainDescriptions.upgrade),
		websocket: concretePorts(resolvedChainDescriptions.websocket),
	};
}
function unhandled(request) {
	if (request.user && request._nodeRequest) {
		// pass on authentication information to the next server (Node fallback delegation via the
		// 'unhandled' event chain). The Bun/uWS adapters have no _nodeRequest; they forward the
		// resolved user to the Fastify fallback via injectToFastify's INTERNAL_USER_HEADER instead.
		request._nodeRequest.user = request.user;
	}
	return {
		status: -1,
		body: 'Not found',
		headers: new Headers(),
	};
}
function onRequest(listener, options) {
	httpServer(listener, { requestOnly: true, ...options });
}
// workaround for inability to defer upgrade from https://github.com/nodejs/node/issues/6339#issuecomment-570511836
Object.defineProperty(IncomingMessage.prototype, 'upgrade', {
	get() {
		return (
			'connection' in this.headers &&
			'upgrade' in this.headers &&
			this.headers.connection.toLowerCase().includes('upgrade') &&
			this.headers.upgrade.toLowerCase() == 'websocket'
		);
	},
	set(_v) {},
});

const upgradeListeners = [],
	upgradeChains = {};

/**
 * Whether `port` has upgrade middleware besides Harper's own WebSocket upgrade. uWS completes a
 * handshake natively, before any such middleware could run or take the socket over, so a mirror of
 * such a port is served by Node (threadServer.ts's listenOnUwsServer).
 */
export function hasUpgradeMiddleware(port: number | string): boolean {
	return upgradeListeners.some(
		// chains are kept by object key, so a registration under '9443' runs on port 9443 too
		(entry) =>
			(String(entry.port) === String(port) || entry.port === 'all') && !(entry.listener as any).isDefaultWsUpgrade
	);
}

/**
 * Middleware registered for a listener uWS already serves (a HARPER_UWS_HTTP port, or a mirror bound
 * with uWS before the middleware arrived) never runs; say so instead of skipping it silently.
 */
function warnIfUpgradeMiddlewareUnreachable(name: string, port: number | string) {
	for (const serverPort of port === 'all' ? Object.keys(httpServers) : [port]) {
		const server: any = httpServers[serverPort];
		if (server?.uws || server?.udsMirrorUwsConfig?.servedBy === 'uws') {
			harperLogger.warn(
				`Upgrade middleware ('${name}') is not applied on uWS-served listeners for port ${serverPort}; uWS accepts WebSocket handshakes natively, so pre-handshake upgrade middleware only runs on Node-served listeners. Restart to serve this port's Unix domain sockets with Node.`
			);
		}
	}
}

function onUpgrade(listener: UpgradeListener, options: UpgradeOptions) {
	for (const { port } of getPorts(options)) {
		if (!(listener as any).isDefaultWsUpgrade) warnIfUpgradeMiddlewareUnreachable(getComponentName(), port);
		const entry = {
			listener,
			port,
			name: options?.name ?? getComponentName(),
			before: options?.before,
			after: options?.after,
			urlPath: options?.urlPath || undefined,
			host: options?.host || undefined,
		};
		upgradeListeners[options?.runFirst ? 'unshift' : 'push'](entry);
		buildChains(upgradeChains, upgradeListeners, port, 0, 'upgrade');
	}
}

type OnWebSocketOptions = {
	port?: number;
	securePort?: number;
	maxPayload?: number;
	usageType?: string;
	threadType?: string;
	mtls?: boolean;
	runFirst?: boolean;
	name?: string;
	before?: string;
	after?: string;
	urlPath?: string;
	host?: string;
	subProtocol?: string | readonly string[];
};
const websocketListeners = [],
	websocketChains = {};
// A uWS-served port's WebSockets, which no ws server tracks
const uwsWebSockets = new Set<any>();
let uwsWebSocketsClosing = false;
const uwsListenerWebSockets = new WeakMap<object, { open: Set<any>; closed?: PromiseWithResolvers<void> }>();
/** Settles once the listener serving `cfg` has no WebSocket open, as a Node server's close() waits for its upgraded sockets. */
export function whenUwsWebSocketsClosed(cfg: object): Promise<void> {
	const listener = uwsListenerWebSockets.get(cfg);
	if (!listener?.open.size) return Promise.resolve();
	listener.closed ??= Promise.withResolvers<void>();
	return listener.closed.promise;
}
// one set per port, shared by the Node server and the uWS serve configs of the port and its UDS mirror; keyed
// as the servers and chains are, so 9926 and '9926' are one port. A chain also runs the handlers registered on
// 'all', so every port's set holds their tokens too
const webSocketProtocolsByPort = new Map<string, Set<string>>();
function webSocketProtocols(port: number | string): Set<string> {
	const key = String(port);
	let protocols = webSocketProtocolsByPort.get(key);
	if (!protocols) {
		protocols = new Set(key === 'all' ? undefined : webSocketProtocolsByPort.get('all'));
		webSocketProtocolsByPort.set(key, protocols);
	}
	return protocols;
}
function registerWebSocketProtocols(port: number | string, tokens: readonly string[]) {
	for (const token of tokens) webSocketProtocols(port).add(token);
	if (String(port) !== 'all') return;
	for (const protocols of webSocketProtocolsByPort.values()) for (const token of tokens) protocols.add(token);
}
export function hasOpenWebSockets(): boolean {
	if (uwsWebSockets.size > 0) return true;
	for (const port in websocketServers) {
		if (websocketServers[port].clients.size > 0) return true;
	}
	return false;
}
export function closeWebSockets() {
	const closed: Promise<void>[] = [];
	for (const port in websocketServers) {
		closed.push(new Promise<void>((resolve) => websocketServers[port].close(() => resolve()))); // an upgrade still arriving gets a 503
		for (const ws of websocketServers[port].clients) ws.close(1001, 'Server shutting down');
	}
	uwsWebSocketsClosing = true;
	for (const ws of uwsWebSockets) {
		closed.push(new Promise<void>((resolve) => ws.once('close', () => resolve())));
		ws.close(1001, 'Server shutting down');
	}
	return Promise.all(closed);
}

/**
 *
 * @param {Listener} listener
 * @param {OnWebSocketOptions} options
 * @returns
 */
function onWebSocket(listener: (ws: WebSocket) => void, options: OnWebSocketOptions) {
	const servers = [];
	const subProtocols = registeredProtocolTokens(options?.subProtocol);

	for (const { port, secure } of getPorts(options)) {
		setPortServerMap(port, {
			protocol_name: secure ? 'WSS' : 'WS',
			name: getComponentName(),
		});

		const server = getHTTPServer(port, secure, options);
		const protocols = webSocketProtocols(port);

		const installUwsWsHandler = (cfg: any) => {
			if (!cfg || cfg.wsHandler) return;
			cfg.wsProtocols = protocols;
			// middleware registered before this HARPER_UWS_HTTP port existed is equally unreachable (a mirror
			// of a port with middleware is served by Node instead)
			if (!cfg.fallbackServer) {
				for (const entry of upgradeListeners) {
					if (entry.port == port && !(entry.listener as any).isDefaultWsUpgrade) {
						warnIfUpgradeMiddlewareUnreachable(entry.name, port);
					}
				}
			}
			// Honor a configured WebSocket maxPayload on the uWS transport too (else it defaults to 100 MiB).
			if (options.maxPayload != null) cfg.wsMaxPayload = options.maxPayload;
			cfg.wsHandler = (ws: any, upgrade: any) => {
				// after closeWebSockets(), where a ws server answers an upgrade 503, uWS has already sent 101
				if (uwsWebSocketsClosing) return ws.close(1001, 'Server shutting down');
				uwsWebSockets.add(ws);
				let listener = uwsListenerWebSockets.get(cfg);
				if (!listener) uwsListenerWebSockets.set(cfg, (listener = { open: new Set() }));
				listener.open.add(ws);
				ws.once('close', () => {
					uwsWebSockets.delete(ws);
					listener.open.delete(ws);
					if (listener.open.size > 0) return;
					listener.closed?.resolve();
					listener.closed = undefined;
				});
				try {
					// UwsRequest.signal falls back to a controller nothing can fire. Wire a real one, the
					// same way uwsServer.ts's HTTP path wires res.onAborted.
					const ac = new AbortController();
					// One controller per connection, but one abort listener per in-flight message-handling
					// transaction (resources/transaction.ts) — a busy connection can hold more than
					// EventEmitter's default 10-listener warning threshold on perfectly normal traffic.
					setMaxListeners(0, ac.signal);
					ws.once('close', () => ac.abort());
					const request: any = new UwsRequest({
						method: 'GET',
						url: upgrade.url,
						headers: upgrade.headers,
						secure,
						ip: upgrade.ip,
						signal: ac.signal,
						socket: upgrade.socket,
						mtlsConfig: cfg.mtlsConfig,
					});
					request.isWebSocket = true;
					request.webSocketProtocol = upgrade.protocol;
					if (isolatedApplicationUnavailable(request, options.usageType === 'operations-api')) {
						return ws.close(1013, 'Try again later');
					}
					const chainCompletion = httpChain[port](request);
					websocketChains[port](ws, request, chainCompletion);
				} catch (error) {
					harperLogger.warn('Error in handling WS connection', error);
					try {
						ws.close();
					} catch {}
				}
			};
		};
		// A uWS-served UDS mirror needs the wsHandler regardless of whether the
		// port itself is uWS- or Node-backed.
		installUwsWsHandler((server as any)?.udsMirrorUwsConfig);
		if ((server as any)?.uws) {
			// uWS-backed port (HARPER_UWS_HTTP): uWS owns the socket, so route upgrades through uWS's
			// native app.ws() rather than the Node ws.WebSocketServer + server 'upgrade' event. We wire a
			// wsHandler into the shared uwsServeConfig; createUwsServer registers app.ws() when it listens.
			installUwsWsHandler(uwsServeConfigs[port]);
		} else if (String(port) !== 'all' && !websocketServers[port]) {
			// not for 'all', which never binds: its default upgrade would take over the handshakes of the ports
			// registered after it, and each port's own server already runs the 'all' handlers in its chain
			const WebSocketServerForPort = isBun
				? (bunWebSocketServer ??= loadNativePackage('ws', 'index.js').WebSocketServer)
				: WebSocketServer;
			websocketServers[port] = new WebSocketServerForPort({
				noServer: true,
				// TODO: this should be a global config and not per ws listener
				maxPayload: options.maxPayload ?? 100 * 1024 * 1024, // The ws library has a default of 100MB
				// called only for an offer; without it ws answers the first offered token
				handleProtocols: (offered: Set<string>) => selectProtocol(offered, protocols) ?? false,
			});

			websocketServers[port].on('connection', (ws, incomingMessage) => {
				try {
					const request = new Request(incomingMessage);
					request.isWebSocket = true;
					if (protocols.has(ws.protocol)) request.webSocketProtocol = ws.protocol;
					if (isolatedApplicationUnavailable(request, options.usageType === 'operations-api')) {
						return ws.close(1013, 'Try again later');
					}
					const chainCompletion = httpChain[port](request);
					harperLogger.debug('Received WS connection, calling listeners', websocketListeners);
					websocketChains[port](ws, request, chainCompletion);
				} catch (error) {
					harperLogger.warn('Error in handling WS connection', error);
				}
			});

			// Add the default upgrade handler if it doesn't exist.
			const defaultUpgradeHandler = (request, socket, head, next) => {
				// If the request has already been upgraded, continue without upgrading
				if (request.__harperdbRequestUpgraded || request.__harperRequestUpgraded) {
					return next(request, socket, head);
				}

				// Otherwise, upgrade the socket and then continue
				return websocketServers[port].handleUpgrade(request, socket, head, (ws) => {
					request.__harperdbRequestUpgraded = true;
					request.__harperRequestUpgraded = true;
					next(request, socket, head);
					websocketServers[port].emit('connection', ws, request);
				});
			};
			(defaultUpgradeHandler as any).isDefaultWsUpgrade = true;
			onUpgrade(defaultUpgradeHandler, { port });

			// Call the upgrade middleware chain
			const dispatchUpgrade = (request, socket, head) => {
				if (upgradeChains[port]) {
					upgradeChains[port](request, socket, head);
				}
			};
			server.on('upgrade', dispatchUpgrade);
			// The UDS mirror is a separate http.Server; without its own 'upgrade' listener
			// Node destroys upgrade sockets silently (zero-byte close), so WS worked on the
			// TCP port but died on the mirror.
			(server as any).udsMirror?.on('upgrade', dispatchUpgrade);
		}

		servers.push(server);

		const wsEntry = {
			listener,
			port,
			name: options?.name ?? getComponentName(),
			before: options?.before,
			after: options?.after,
			urlPath: options?.urlPath || undefined,
			host: options?.host || undefined,
		};
		websocketListeners[options?.runFirst ? 'unshift' : 'push'](wsEntry);
		buildChains(websocketChains, websocketListeners, port, 1, 'websocket');
		// once the handler is in the chain, so a registration that failed never answers its tokens
		registerWebSocketProtocols(port, subProtocols);

		// mqtt doesn't invoke the http handler so this needs to be here to load up the http chains.
		buildChains(httpChain, httpResponders, port);
	}

	return servers;
}

export function enableProxyProtocol(httpServer, prehandoffTimeout = 10_000) {
	// In Node.js v24+, the HTTP parser's data path goes through the C++ stream layer
	// and does not call socket.emit('data') via JavaScript method dispatch.
	// Overriding socket.emit or socket.push has no effect on the HTTP parser's data intake.
	//
	// Instead: use process.nextTick inside the 'connection' handler to wrap the HTTP
	// parser's 'data' listener after it has been registered (synchronously, by the HTTP
	// parser's own 'connection' handler which runs right after ours).
	// process.nextTick fires before any I/O callbacks, so it is guaranteed to run before
	// the first network data chunk reaches the socket — making the interception race-free.
	httpServer.prependListener('connection', (socket) => {
		// TLSSocket-shaped defaults so mTLS-aware auth paths see a "no client cert"
		// TLS connection unless the PROXY v2 header forwards a verified identity.
		applyDefaultPeerCertificate(socket);
		process.nextTick(() => {
			// Capture the HTTP parser's 'data' listener(s) registered during this connection event.
			const dataListeners = socket.listeners('data') as ((chunk: Buffer) => void)[];
			if (dataListeners.length === 0) return;
			socket.removeAllListeners('data');
			const forward = (chunk: Buffer) => {
				for (const listener of dataListeners) listener.call(socket, chunk);
			};

			// Accumulates a possibly-split PROXY header. Raw protocols (MQTT/replication) can't
			// recover from a corrupted first packet, so we must not forward a partial header —
			// it can arrive across multiple data events.
			let pending: Buffer | null = null;
			// Bounds how long a stalled peer can hold the pending-header buffer, matching
			// withProxyProtocol's prehandoffTimeout for the same threat on the raw-socket path.
			// Cleared (not just disabled) once the header resolves, so it can't fire on a later,
			// unrelated keep-alive timeout.
			const onPrehandoffTimeout = () => socket.destroy();
			socket.setTimeout(prehandoffTimeout, onPrehandoffTimeout);
			const onData = (chunk: Buffer) => {
				if (pending) chunk = Buffer.concat([pending, chunk]);

				const decision = decodeProxyHeader(chunk);
				if (decision.kind === 'incomplete') {
					pending = chunk;
					return;
				}
				pending = null;
				socket.setTimeout(0);
				socket.removeListener('timeout', onPrehandoffTimeout);
				// Hand the socket back to its original listeners before forwarding. The wrapper
				// must not outlive the header decision: protocol handoffs assume the listener
				// they registered is the one attached (e.g. Node's HTTP upgrade path removes its
				// parser's 'data' listener before ws takes over — with a lingering wrapper, WS
				// frames would keep feeding the freed, re-poolable HTTP parser and corrupt
				// whichever connection it is issued to next).
				socket.removeListener('data', onData);
				for (const listener of dataListeners) socket.on('data', listener);
				if (decision.kind === 'none') {
					// Not a PROXY header — forward everything unchanged.
					return forward(chunk);
				}
				applyProxyHeader(socket, decision);
				// Forward only the bytes after the PROXY header to the protocol parser.
				const rest = chunk.subarray(decision.headerLength);
				if (rest.length > 0) forward(rest);
			};
			socket.on('data', onData);
		});
	});
}

/**
 * Front a cleartext HTTP/2 server with optional PROXY (v1 or v2) handling on a Unix
 * domain socket.
 *
 * enableProxyProtocol() can't be used here: Node's Http2Session consumes the socket's
 * native handle directly, so data never surfaces as JS 'data' events to intercept. The
 * PROXY header must instead be consumed *before* the socket is handed to the HTTP/2
 * server. Bytes beyond the header (typically the coalesced h2 connection preface) are
 * unshifted back onto the socket; the native session picks them up (verified on Node 24
 * — covered by a unit test so a Node upgrade regressing this fails loudly).
 *
 * The returned server's close() also gracefully closes live h2 sessions (GOAWAY,
 * in-flight streams finish) so closeServers()'s generic server.close() drains instead
 * of riding its 5s force-exit backstop — the h1 mirror gets this via http.Server's
 * closeIdleConnections drain, which a net.Server doesn't have.
 */
export function createH2CProxyFront(h2Server, prehandoffTimeout = 10_000) {
	const sessions = new Set<any>();
	const prehandoffSockets = new Set<any>();
	let closing = false;
	h2Server.on('session', (session) => {
		// A connection can be mid-handoff (header read, session not yet created) when
		// close() runs — its session forms after the close sweep, so close it here or
		// it would never receive GOAWAY and would ride the 5s force-exit backstop.
		if (closing) session.close();
		sessions.add(session);
		session.on('close', () => sessions.delete(session));
	});
	// http2's compat req.socket proxies through to the underlying socket, so the
	// overridden remoteAddress and the synthesized peer cert reach request handlers.
	// withProxyProtocol also swallows socket errors and bounds the header wait until
	// handoff, when the h2 session's own handlers take over.
	const front = createNetServer(
		{ noDelay: true },
		withProxyProtocol((socket) => {
			prehandoffSockets.delete(socket);
			h2Server.emit('connection', socket);
		}, prehandoffTimeout)
	);
	front.prependListener('connection', (socket) => {
		prehandoffSockets.add(socket);
		socket.on('close', () => prehandoffSockets.delete(socket));
	});
	const netClose = front.close.bind(front);
	front.close = (callback?: (error?: Error) => void) => {
		closing = true;
		for (const session of sessions) session.close();
		// Header-waiting sockets carry no in-flight work; drop them so they can't hold
		// the close callback open for the rest of the pre-handoff timeout.
		for (const socket of prehandoffSockets) socket.destroy();
		h2Server.close();
		return netClose(callback);
	};
	return front;
}

function defaultNotFound(request, response) {
	if (response.headersSent || response.writableEnded) return;
	response.writeHead(404);
	response.end('Not found\n');
	logRequest(request, 404, 0, request.requestId);
}
let httpLogger: any;

function logHttpRequest(request: any, status: number, requestId: number, executionTime?: number) {
	const logging = httpOptions.logging;
	if (logging) {
		if (!httpLogger) {
			httpLogger = harperLogger.forComponent('http');
		}
		const level = status < 400 ? 'info' : status === 500 ? 'error' : 'warn';
		const method = request?.method || '?';
		const url = request?.url || '?';
		const protocol = request?.protocol === 'https' ? 'HTTPS' : 'HTTP';
		httpLogger[level]?.(
			`${method} ${url} ${protocol}/1.1${
				logging.headers && request?.headers ? ' ' + headersToString(request.headers.asObject || {}) : ''
			} ${status}${logging.timing && executionTime ? ' ' + executionTime.toFixed(2) + 'ms' : ''}${requestId ? ' id: ' + requestId : ''}`
		);
	}
}

function recordOutcome(
	status: number,
	nodeRequest: IncomingMessage,
	requestId: number,
	executionTime: number,
	handlerPath: string,
	method: string
) {
	recordActionBinary(status < 400, 'success', handlerPath, method);
	if (checkAnalyticsEnabled()) recordActionBinary(1, 'response_' + status, handlerPath, method);
	logRequest(nodeRequest, status, requestId, executionTime);
}

export function logRequest(nodeRequest: IncomingMessage, status: number, requestId: number, executionTime?: number) {
	const logging = httpOptions.logging;
	if (logging) {
		if (!httpLogger) {
			httpLogger = harperLogger.forComponent('http');
		}
		const level = status < 400 ? 'info' : status === 500 ? 'error' : 'warn';
		httpLogger[level]?.(
			`${nodeRequest.method} ${nodeRequest.url} ${(nodeRequest.socket as any).encrypted ? 'HTTPS' : 'HTTP'}/${nodeRequest.httpVersion}${
				logging.headers ? ' ' + headersToString(nodeRequest.headers) : ''
			} ${status}${logging.timing && executionTime ? ' ' + executionTime.toFixed(2) + 'ms' : ''}${requestId ? ' id: ' + requestId : ''}`
		);
	}
}
const CREDENTIAL_HEADER = /^(?:authorization|proxy-authorization|cookie)$/i;
export function headersToString(headers: any) {
	const result: string[] = [];
	for (const name in headers) {
		result.push(`${name}: ${CREDENTIAL_HEADER.test(name) ? '[REDACTED]' : headers[name]}`);
	}
	return result.join(', ');
}
let nextRequestId: BigInt64Array;
export function getRequestId() {
	if (!nextRequestId) {
		nextRequestId = new BigInt64Array([1n]);
		nextRequestId = new BigInt64Array(
			databases.system.hdb_analytics.primaryStore.getUserSharedBuffer('next-request-id', nextRequestId.buffer)
		);
	}
	return Number(Atomics.add(nextRequestId, 0, 1n));
}

server.http = httpServer;
server.request = onRequest;
server.ws = onWebSocket;
server.upgrade = onUpgrade;
