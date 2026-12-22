import {
	createServer,
	type IncomingMessage,
	type OutgoingHttpHeaders,
	type Server,
	type ServerResponse,
} from 'node:http';
import type { Socket } from 'node:net';
import { Readable, pipeline } from 'node:stream';
import { createGzip, type Gzip } from 'node:zlib';
import * as env from '../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS } from '../utility/hdbTerms.ts';
import { bareHostViolation } from '../utility/nodeIdentity.ts';
import { loggerWithTag } from '../utility/logging/harper_logger.ts';
import { registerShutdownDrain } from '../components/shutdownDrain.ts';
import { isProcessShuttingDown } from './threads/manageThreads.ts';
import { metricsContentType } from './serverHelpers/contentTypes.ts';
import type { MetricsFormat } from '../resources/analytics/metrics.ts';

const log = loggerWithTag('metrics');

const DEFAULT_METRICS_HOST = '127.0.0.1';
export const MAX_CONCURRENT_SCRAPES = 2;
const RETRY_AFTER_SECONDS = '1';

export interface MetricsListenerOptions {
	scrape: (format: MetricsFormat) => AsyncIterable<string>;
	/** Node only closes a connection whose headers are late when this is below `requestTimeout`. */
	headersTimeout?: number;
	requestTimeout?: number;
	/**
	 * Socket inactivity. Node re-arms an expiry while a pending write is still draining, so a reader that stops reading
	 * is closed after one or more of these; `responseTimeout` bounds it.
	 */
	idleTimeout?: number;
	responseTimeout?: number;
	connectionsCheckingInterval?: number;
}

/**
 * A plain HTTP server that answers only `GET` and `HEAD /metrics`. It never reads credentials, a body or the peer
 * address, and attaches no user: which socket a request arrived on is its only access control (harper#1879).
 */
export function createMetricsListener(options: MetricsListenerOptions): Server {
	let scrapes = 0;
	// Connections with a scrape whose response has not settled: a pipelined GET would otherwise take a second slot.
	const scraping = new WeakSet<Socket>();
	const responseTimeout = options.responseTimeout ?? 60_000;
	const server = createServer(
		{
			headersTimeout: options.headersTimeout ?? 10_000,
			requestTimeout: options.requestTimeout ?? 15_000,
			keepAliveTimeout: 5_000,
			connectionsCheckingInterval: options.connectionsCheckingInterval ?? 1_000,
		},
		handle
	);
	// With a listener here Node sends no interim 100 Continue, so a client waiting on one sends no body.
	server.on('checkContinue', handle);
	server.timeout = options.idleTimeout ?? 30_000;
	return server;

	function handle(request: IncomingMessage, response: ServerResponse) {
		// Closing, rather than letting Node drain a body nothing here reads.
		const close: OutgoingHttpHeaders = carriesBody(request) ? { Connection: 'close' } : {};
		const target = request.url ?? '';
		const queryStart = target.indexOf('?');
		if ((queryStart < 0 ? target : target.slice(0, queryStart)) !== '/metrics') return refuse(response, 404, close);
		if (request.method !== 'GET' && request.method !== 'HEAD')
			return refuse(response, 405, { ...close, Allow: 'GET, HEAD' });
		if (close.Connection) return refuse(response, 413, close);
		let negotiated: ReturnType<typeof metricsContentType>;
		try {
			negotiated = metricsContentType(request.headers.accept);
		} catch {
			return refuse(response, 406, { Vary: 'Accept' });
		}
		const gzip = acceptsGzip(request.headers['accept-encoding']);
		// The same headers the operations route sends, where @fastify/compress adds accept-encoding only when it compresses.
		const headers: OutgoingHttpHeaders = {
			'Content-Type': negotiated.contentType,
			'Vary': gzip ? 'Accept, accept-encoding' : 'Accept',
			'Cache-Control': 'no-store',
		};
		if (gzip) headers['Content-Encoding'] = 'gzip';
		if (request.method === 'HEAD') {
			response.writeHead(200, headers);
			return response.end();
		}
		const socket = request.socket;
		if (scrapes >= MAX_CONCURRENT_SCRAPES || scraping.has(socket))
			return refuse(response, 503, { 'Retry-After': RETRY_AFTER_SECONDS });
		let encoder: Gzip | undefined;
		let source: Readable;
		try {
			if (gzip) encoder = createGzip();
			source = Readable.from(options.scrape(negotiated.format), { objectMode: false });
		} catch (error) {
			encoder?.destroy();
			log.error?.('Unable to start a metrics scrape', error);
			return refuse(response, 500);
		}
		scrapes++;
		scraping.add(socket);
		// A response pipelined behind another has no socket yet, so neither its closing nor destroy() can be relied on
		// to stop the render or the queued send: the source and the connection are destroyed directly.
		const abandon = () => source.destroy();
		const abort = () => {
			abandon();
			response.destroy();
			socket?.destroy();
		};
		const deadline = setTimeout(abort, responseTimeout);
		socket?.once('close', abandon);
		let released = false;
		// The source closes only after the iterator's return() settles, so a slot frees once its render has stopped. The
		// deadline stays until the response itself settles, since a rendered tail can still be waiting on a slow reader.
		const release = () => {
			if (released) return;
			released = true;
			socket?.off('close', abandon);
			scrapes--;
		};
		source.once('close', release);
		const settled = (error: NodeJS.ErrnoException | null) => {
			clearTimeout(deadline);
			scraping.delete(socket);
			release();
			if (error && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') log.warn?.('Metrics scrape failed', error);
		};
		try {
			response.writeHead(200, headers);
			if (encoder) pipeline(source, encoder, response, settled);
			else pipeline(source, response, settled);
		} catch (error) {
			settled(error);
			// no pipeline may be listening, and an error the source raises as it is destroyed would end the process
			source.on('error', () => {});
			encoder?.destroy();
			abort();
		}
	}
}

function carriesBody(request: IncomingMessage) {
	const length = request.headers['content-length'];
	return request.headers['transfer-encoding'] !== undefined || (length !== undefined && Number(length) !== 0);
}

function refuse(response: ServerResponse, status: number, headers: OutgoingHttpHeaders = {}) {
	response.writeHead(status, { ...headers, 'Content-Length': '0' });
	response.end();
}

export function acceptsGzip(acceptEncoding: string | undefined) {
	if (!acceptEncoding) return false;
	let gzipWeight: number | undefined;
	let wildcardWeight = 0;
	for (const range of acceptEncoding.toLowerCase().split(',')) {
		const [coding, ...params] = range.trim().split(/\s*;\s*/);
		let weight = 1;
		for (const param of params) {
			const [name, value] = param.split(/\s*=\s*/);
			if (name === 'q') weight = Number(value);
		}
		if (!(weight >= 0 && weight <= 1)) weight = 0;
		if (coding === 'gzip' || coding === 'x-gzip') gzipWeight = Math.max(gzipWeight ?? 0, weight);
		else if (coding === '*') wildcardWeight = Math.max(wildcardWeight, weight);
	}
	return (gzipWeight ?? wildcardWeight) > 0;
}

/** A failure is logged, never thrown: metrics must not stop a node from serving. */
export async function startMetricsListener(): Promise<Server | undefined> {
	// Config validation sees only the documented spelling; a key differing in case reaches these settings unchecked.
	const configuredPort = env.get(CONFIG_PARAMS.ANALYTICS_METRICSPORT);
	if (configuredPort == null || (typeof configuredPort === 'string' && configuredPort.trim() === '')) return;
	const port =
		typeof configuredPort === 'string' && /^\d+$/.test(configuredPort.trim()) ? Number(configuredPort) : configuredPort;
	if (!(Number.isInteger(port) && port >= 1 && port <= 65535)) {
		log.error?.('Not serving metrics: analytics.metricsPort must be a TCP port from 1 to 65535');
		return;
	}
	const configuredHost = env.get(CONFIG_PARAMS.ANALYTICS_METRICSHOST) ?? '';
	const trimmedHost = typeof configuredHost === 'string' ? configuredHost.trim() : configuredHost;
	// A blank host would make listen() bind every interface.
	const host = trimmedHost === '' ? DEFAULT_METRICS_HOST : trimmedHost;
	const violation = bareHostViolation(host);
	if (violation) {
		log.error?.(`Not serving metrics: analytics.metricsHost ${violation}`);
		return;
	}
	const { scrapeRegisteredMetrics } = await import('./serverHelpers/serverUtilities.ts');
	if (isProcessShuttingDown()) return;
	const server = createMetricsListener({ scrape: scrapeRegisteredMetrics });
	// Main's shutdown runs drains before it closes its servers; this listener is not in SERVERS.
	const unregister = registerShutdownDrain({ hasWork: () => false, drain: () => closeListener(server) });
	server.once('close', unregister);
	let binding: ((listening: boolean) => void) | undefined;
	server.on('error', (error) => {
		if (!binding) return log.error?.('Metrics listener error', error);
		unregister();
		log.error?.(`Unable to serve metrics on ${host}:${port}`, error);
		binding(false);
	});
	const listening = await new Promise<boolean>((resolve) => {
		binding = resolve;
		// A drain during the host lookup closes the server before it listens, so the listen callback never runs.
		server.once('close', () => resolve(false));
		server.listen(port, host, () => resolve(true));
	});
	binding = undefined;
	if (!listening) return;
	if (isProcessShuttingDown()) {
		await closeListener(server);
		return;
	}
	log.info?.(`Serving GET /metrics without authentication on ${host}:${port}`);
	return server;
}

function closeListener(server: Server) {
	return new Promise<void>((resolve) => {
		server.close(() => resolve());
		server.closeAllConnections?.();
	});
}
