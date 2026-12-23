// @ts-nocheck
import cluster from 'node:cluster';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import * as env from '../utility/environment/environmentManager.ts';
try {
	env.initSync();
} catch {
	/* tolerate ESM cycle TDZ; bin entry will re-call later */
}
import * as terms from '../utility/hdbTerms.ts';
import harperLogger from '../utility/logging/harper_logger.ts';
import { realExit } from './threads/workerProcessGuard.ts';
import fastify, {
	type FastifyInstance,
	type FastifyReply,
	type FastifyRequest,
	type FastifyServerOptions,
} from 'fastify';
import fastifyCors, { type FastifyCorsOptions } from '@fastify/cors';
import fastifyCompress from '@fastify/compress';
import fastifyStatic from '@fastify/static';
import requestTimePlugin from './serverHelpers/requestTimePlugin.ts';
import guidePath from 'node:path';
import { PACKAGE_ROOT } from '../utility/packageUtils.js';
import * as globalSchema from '../utility/globalSchema.ts';
import * as commonUtils from '../utility/common_utils.ts';
import * as userSchema from '../security/user.ts';
import { authentication } from '../security/auth.ts';
import { server as serverRegistration, type ServerOptions } from '../server/Server.ts';
import {
	authHandler,
	authAndEnsureUserOnRequest,
	handlePostRequest,
	serverErrorHandler,
	reqBodyValidationHandler,
} from './serverHelpers/serverHandlers.ts';
import { registerFastifyInstance } from './http.ts';
import { metricsContentType, registerContentHandlers } from './serverHelpers/contentTypes.ts';
import { getConfigObj } from '../config/configUtils.ts';
import { operationsOriginGuardMiddleware, registerMcpProfile } from '../components/mcp/index.ts';
import { getMetrics, type OperationFunctionName } from './serverHelpers/serverUtilities.ts';
type ParsedSqlObject = any;
import { generateJsonApi } from '../resources/openApi.ts';
import { Resources } from '../resources/Resources.ts';
import { ServerError } from '../utility/errors/hdbError.ts';
import { sendItcEvent } from './threads/itc.ts';
import { onMessageByType } from './threads/manageThreads.ts';
import { corsAccessListAllows } from '../utility/corsAccessList.ts';

const DEFAULT_HEADERS_TIMEOUT = 60000;
const REQ_MAX_BODY_SIZE = env.get(terms.CONFIG_PARAMS.OPERATIONSAPI_NETWORK_MAXREQUESTBODYSIZE) ?? 1024 * 1024 * 1024; //this defaults to 1GB in bytes
const TRUE_COMPARE_VAL = 'TRUE';

const { CONFIG_PARAMS } = terms;
let server;

export { operationsServer as hdbServer };
export { operationsServer as startOnMainThread };

/**
 * Builds a Harper server.
 */
async function operationsServer(options: ServerOptions & { resources?: Resources } = {}) {
	try {
		harperLogger.debug('In Fastify server' + process.cwd());
		harperLogger.debug(`Running with NODE_ENV set as: ${process.env.NODE_ENV}`);
		harperLogger.debug(`Harper server process ${process.pid} starting up.`);

		global.clustering_on = false;
		global.isMaster = cluster.isMaster;

		setUp();
		// if we have a secure port, need to use the secure HTTP server for fastify (it can be used for HTTP as well)
		const isHttps = options.securePort > 0;

		//generate a Fastify server instance
		server = buildServer(isHttps, options.resources);

		//make sure the process waits for the server to be fully instantiated before moving forward
		await server.ready();
		if (!options) options = {};
		options.usageType = 'operations-api';
		// fastify can't clean up properly
		try {
			// now that server is fully loaded/ready, start listening on port provided in config settings or just use
			// zero to wait for sockets from the main thread
			serverRegistration.http(server.server, options);
			// The operations API runs only on the main thread, where auth's worker-only
			// handleApplication never registers the authentication middleware. Register it here
			// (after the node server, so its port already exists) so operations requests get
			// `request.login`/`session`/`user` set up — without it the `login` operation that
			// Studio uses to bootstrap a new instance fails with "No session for login".
			// Node only: on Bun the ops API is served by delegating to Fastify via inject(), and
			// auth is applied through fastifyAuth's Bun shim (there is no `_nodeRequest` for the
			// auth middleware to attach the resolved user to).
			// The MCP Origin guard goes first: this middleware answers a refused credential with 401 before Fastify runs.
			if (typeof globalThis.Bun === 'undefined') {
				const mcpOriginGuard = operationsOriginGuardMiddleware(getConfigObj() ?? {});
				const registerAuthentication = (port: { port?: unknown; securePort?: unknown }) => {
					if (mcpOriginGuard)
						serverRegistration.http(mcpOriginGuard, { ...port, name: 'mcp-origin', before: 'authentication' });
					serverRegistration.http(authentication, { ...port, name: 'authentication' });
				};
				if (options.port) registerAuthentication({ port: options.port });
				if (options.securePort) registerAuthentication({ securePort: options.securePort });
				if (!options.port && !options.securePort) registerAuthentication({ port: 'all' });
			}
			// On Bun, register the Fastify instance so requests can be delegated via inject()
			if (typeof globalThis.Bun !== 'undefined') {
				const port = options.port || options.securePort || env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_PORT);
				if (port) registerFastifyInstance(port, server);
			}
			if (!server.server.closeIdleConnections) {
				// before Node v18, closeIdleConnections is not available, and we have to setup a listener for fastify
				// to handle closing by setting up the dynamic port
				await server.listen({ port: 0, host: '::' });
			}
		} catch (err) {
			server.close();
			harperLogger.error(err);
			harperLogger.error(`Error configuring operations server`);
			throw err;
		}
	} catch (err) {
		console.error(`Failed to build server on ${process.pid}`, err);
		harperLogger.fatal(err);
		// Use realExit so this fatal worker bootstrap failure still terminates
		// the worker even with the worker process guard installed.
		realExit(1);
	}
}

/**
 * Makes sure global values are set and that clustering connections are set/ready before server starts.
 */
function setUp() {
	harperLogger.trace('Configuring Harper process.');
	globalSchema.setSchemaDataToGlobal();
}

export interface ImpersonatePayload {
	username?: string;
	role?: {
		permission: Partial<userSchema.UserRoleNamedPermissions & userSchema.UserRoleDatabasePermissions>;
	};
	role_name?: string;
}

interface BaseOperationRequestBody {
	operation: OperationFunctionName;
	hdb_user?: userSchema.User;
	hdbAuthHeader?: unknown;
	impersonate?: ImpersonatePayload;
	password?: string;
	payload?: string;
	sql?: string;
	parsedSqlObject?: ParsedSqlObject;
	[key: string]: unknown;
}

type SearchOperation = BaseOperationRequestBody;

interface SearchOperationRequestBody {
	search_operation: SearchOperation;
}

export type OperationRequestBody = BaseOperationRequestBody & Partial<SearchOperationRequestBody>;

export interface OperationRequest {
	body: OperationRequestBody;
}

export interface OperationResult {
	message?: any;
}

/**
 * This method configures and returns a Fastify server - for either HTTP or HTTPS - based on the provided config settings
 */
function buildServer(isHttps: boolean, resources: Resources): FastifyInstance {
	harperLogger.debug(`Harper process starting to build ${isHttps ? 'HTTPS' : 'HTTP'} server.`);
	const serverOpts = getServerOptions(isHttps);

	const app = fastify(serverOpts);

	// Fastify does not set this property in the initial app construction
	app.server.headersTimeout = getHeaderTimeoutConfig();

	// Set a top-level error handler for the server - all errors caught/thrown within the API will bubble up to this
	// handler so that they can be handled in a coordinated way
	app.setErrorHandler(serverErrorHandler);

	const corsOptions = getCORSOpts();
	if (corsOptions) {
		app.register(fastifyCors, corsOptions);
	}

	app.register(function (instance, options, done) {
		instance.setNotFoundHandler(function (request, reply) {
			if (reply.sent || reply.raw.headersSent || reply.raw.writableEnded) return;
			app.server.emit('unhandled', request.raw, reply.raw);
		});
		done();
	});

	app.register(requestTimePlugin);

	// This handles all get requests for the studio
	app.register(fastifyCompress, {
		brotliOptions: {
			params: {
				[zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT, // useful for APIs that primarily return text
				[zlib.constants.BROTLI_PARAM_QUALITY]: 2, // default is 4, max is 11, min is 0
			},
		},
	});
	registerContentHandlers(app);

	// Presence-based enablement (matches Harper's `replication` convention):
	// register iff `mcp.operations` is present and not `enabled: false`. The
	// nested config tree from `getConfigObj()` is used directly here because
	// Joi defaults under `mcp` are not propagated to env.get's flat map —
	// only six hardcoded defaults are re-applied in configUtils.validateConfig.
	const fullConfig = getConfigObj() ?? {};
	if (fullConfig.mcp?.operations) {
		registerMcpProfile({
			profile: 'operations',
			host: app,
			config: fullConfig,
			// Use authAndEnsureUserOnRequest (sets `req.hdb_user`) instead of
			// authHandler (which mutates `req.body.hdb_user` — that would
			// contaminate the JSON-RPC envelope the MCP handler reads).
			routeOptions: { preValidation: [authAndEnsureUserOnRequest] },
		});
	}

	// Add a simple health check
	app.get('/health', () => 'Harper is running.');

	// Add a top-level GET handler for browsers.
	app.register(fastifyStatic, { root: guidePath.join(PACKAGE_ROOT, 'studio/web') });
	const studioOn = env.get(terms.HDB_SETTINGS_NAMES.LOCAL_STUDIO_ON);
	if (!commonUtils.isEmpty(studioOn) && studioOn.toString().toLowerCase() === 'true') {
		app.get('/', (req, res) => res.sendFile('index.html'));
	} else {
		app.get('/', (req, res) => res.sendFile('running.html'));
	}

	// Register after the compression plugin so its onRoute hook sees the scrape route.
	app.register(async function metricsRoute(instance) {
		instance.get(
			'/metrics',
			{
				compress: { customTypes: /^(?:application\/openmetrics-text|text\/plain)\b/ },
				onRequest: (request, _reply, done) => {
					// Otherwise a metrics-only Accept header masks a 401 with a 406.
					request.raw.requestedContentType = 'application/json';
					done();
				},
				preValidation: [authAndEnsureUserOnRequest],
			},
			async (request, reply) => {
				const { format, contentType } = metricsContentType(request.headers.accept);
				const source = await getMetrics(request.hdb_user, format);
				if (reply.raw.destroyed) {
					await source[Symbol.asyncIterator]().return?.();
					return;
				}
				const stream = Readable.from(source, { objectMode: false });
				reply.raw.once('close', () => stream.destroy());
				reply.header('Vary', 'Accept').header('Cache-Control', 'no-store').type(contentType);
				return stream;
			}
		);
	});

	// Describe the APIs.
	app.get('/api/openapi/rest', { preValidation: [authAndEnsureUserOnRequest] }, restOpenAPIHandler(resources));

	// Add the top-level POST handler.
	app.post<{ Body: OperationRequestBody }, { isOperation?: boolean }>(
		'/',
		{
			preValidation: [reqBodyValidationHandler, authHandler],
			config: { isOperation: true },
		},
		handler
	);

	harperLogger.debug(`Harper process starting up ${isHttps ? 'HTTPS' : 'HTTP'} server listener.`);

	return app;
}

let nextOpenApiRequestId = 1;
let openApiResponseListenerAttached = false;
const pendingOpenApiRequests = new Map<number, (openapi: unknown) => void>();

function attachOpenApiResponseListener() {
	if (openApiResponseListenerAttached) return;
	onMessageByType(terms.ITC_EVENT_TYPES.RESOURCE_OPENAPI_RESPONSE, ({ message }: any) => {
		const resolve = pendingOpenApiRequests.get(message.requestId);
		if (resolve) {
			pendingOpenApiRequests.delete(message.requestId);
			resolve(message.openapi);
		}
	});
	openApiResponseListenerAttached = true;
}

function queryWorkerForOpenApi(serverHttpURL: string): Promise<unknown> {
	attachOpenApiResponseListener();
	const requestId = nextOpenApiRequestId++;
	return new Promise<unknown>((resolve, reject) => {
		const timeoutHandle = setTimeout(() => {
			pendingOpenApiRequests.delete(requestId);
			reject(new ServerError('Timeout fetching OpenAPI spec from worker thread', 503));
		}, 5000);
		pendingOpenApiRequests.set(requestId, (openapi) => {
			clearTimeout(timeoutHandle);
			resolve(openapi);
		});
		sendItcEvent({
			type: terms.ITC_EVENT_TYPES.RESOURCE_OPENAPI_REQUEST,
			message: { requestId, serverHttpURL },
		}).catch((err: unknown) => {
			clearTimeout(timeoutHandle);
			pendingOpenApiRequests.delete(requestId);
			reject(err);
		});
	});
}

function restOpenAPIHandler(resources: Resources) {
	const httpPort = env.get(terms.CONFIG_PARAMS.HTTP_PORT);
	const httpSecurePort = env.get(terms.CONFIG_PARAMS.HTTP_SECUREPORT);
	return async (req: FastifyRequest & { hdb_user?: { role?: { permission?: { super_user: boolean } } } }) => {
		if (req.hdb_user?.role?.permission?.super_user) {
			const serverHttpURL = calculateRestHttpURL(httpPort, httpSecurePort, req);
			if (resources.size > 0) {
				return generateJsonApi(resources, serverHttpURL);
			}
			return queryWorkerForOpenApi(serverHttpURL);
		} else {
			harperLogger.warn(
				`{"ip":"${req.socket.remoteAddress}", "error":"attempt to access /api/openapi/rest without being super_user"`
			);
			return new ServerError(`Forbidden`, 403);
		}
	};
}

export function calculateRestHttpURL(
	httpPort: string | undefined,
	httpSecurePort: string | undefined,
	req: { hostname: string; protocol: string }
): string {
	const httpURL = new URL(`${req.protocol}://${req.hostname}`);
	// note that the request is from fastify, which doesn't seem to have a correct hostname property (includes port), so the URL needs to be used for hostname
	if (httpURL.hostname.toLowerCase() === 'localhost' || httpURL.hostname.match(/^[\d.:]+$/)) {
		// Only use ports when running against localhost, or an ip address.
		if (httpSecurePort) {
			httpURL.port = httpSecurePort;
			httpURL.protocol = 'https:';
		} else if (httpPort) {
			httpURL.port = httpPort;
			httpURL.protocol = 'http:';
		}
	} else {
		// Otherwise, assume that port forwarding is happening, and possibly SSL termination.
		httpURL.port = '443';
		httpURL.protocol = 'https:';
	}
	return httpURL.toString();
}

function handler(req: FastifyRequest<{ Body?: OperationRequestBody }>, reply: FastifyReply) {
	// if the operation is a restart, we have to tell the client not to use keep alive on this connection
	// anymore; it needs to be closed because this thread is going to be terminated
	if (req.body?.operation?.startsWith('restart')) {
		reply.header('Connection', 'close');
	}
	//if no error is thrown below, the response 'data' returned from the handler will be returned with 200/OK code
	return handlePostRequest(req, reply);
}

interface HttpServerOptions extends FastifyServerOptions {
	https?: boolean;
	http2?: boolean;
}

/**
 * Builds server options object to pass to Fastify when using server factory.
 */
function getServerOptions(isHttps: boolean): HttpServerOptions {
	const server_timeout = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
	const keep_alive_timeout = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_KEEPALIVETIMEOUT);
	return {
		bodyLimit: REQ_MAX_BODY_SIZE,
		connectionTimeout: server_timeout,
		keepAliveTimeout: keep_alive_timeout,
		forceCloseConnections: true,
		return503OnClosing: false,
		http2: env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_HTTP2),
		https: isHttps /* && {
			allowHTTP1: true,
		},*/,
	};
}

/**
 * Builds CORS options object to pass to cors plugin when/if it needs to be registered with Fastify
 */
function getCORSOpts(): FastifyCorsOptions {
	const propsCors = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORS);
	const propsCorsAccesslist = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORSACCESSLIST);
	let corsOptions: FastifyCorsOptions;

	if (propsCors && (propsCors === true || propsCors.toUpperCase() === TRUE_COMPARE_VAL)) {
		corsOptions = {
			origin: true,
			allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
			credentials: false,
		};
		if (
			propsCorsAccesslist &&
			propsCorsAccesslist.length > 0 &&
			propsCorsAccesslist[0] !== null &&
			propsCorsAccesslist[0] !== '*'
		) {
			corsOptions.origin = (origin, callback) => {
				return callback(null, corsAccessListAllows(propsCorsAccesslist, origin));
			};
		}
	}
	return corsOptions;
}

/**
 * Returns header timeout value from config file or, if not entered, the default value
 */
function getHeaderTimeoutConfig(): number {
	return env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_HEADERSTIMEOUT) ?? DEFAULT_HEADERS_TIMEOUT;
}
