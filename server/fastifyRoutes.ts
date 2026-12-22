import { dirname, basename } from 'node:path';
import { existsSync } from 'node:fs';
import { deriveRoutePrefix } from './fastifyRoutes/helpers/deriveRoutePrefix.ts';
import { resolveBaseURLPath } from '../components/resolveBaseURLPath.ts';
import fastify from 'fastify';
import fastifyCors from '@fastify/cors';
import requestTimePlugin from './serverHelpers/requestTimePlugin.ts';
import autoload from '@fastify/autoload';
import * as env from '../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS } from '../utility/hdbTerms.ts';
import * as harperLogger from '../utility/logging/harper_logger.ts';
import { realExit } from './threads/workerProcessGuard.ts';
import * as hdbCore from './fastifyRoutes/plugins/hdbCore.ts';
// installs server.getUser/authenticateUser
import '../security/user.ts';
import getServerOptions from './fastifyRoutes/helpers/getServerOptions.ts';
import getCORSOptions from './fastifyRoutes/helpers/getCORSOptions.ts';
import getHeaderTimeoutConfig from './fastifyRoutes/helpers/getHeaderTimeoutConfig.ts';
import { serverErrorHandler } from '../server/serverHelpers/serverHandlers.ts';
import { authenticationChallengeForError } from '../security/deferredAuthentication.ts';
import { registerContentHandlers } from '../server/serverHelpers/contentTypes.ts';
import { server } from './Server.ts';
import { registerFastifyInstance } from './http.ts';
import { adoptInjectedBaseRequest } from './serverHelpers/fastifyInjectContext.ts';
import { thisThreadOwnsApplication, thisThreadsIsolatedApplication } from './threads/isolatedApplications.ts';

let fastifyServer;
const routeFolders = new Set();

/**
 * Fastify is registered as a global fallback (`server.http(built.server)` on the bare server, not the scoped one),
 * so it never joins a routed middleware chain. A `urlPath` mount still works — it becomes the fastify route prefix,
 * which is matched against the full external path — but a `host` mount cannot constrain it: in a shared worker these
 * routes would stay reachable under every Host header, silently dropping the isolation the operator declared. So
 * loading is refused there, contained to this component by the loader's per-component try/catch. An isolated
 * application's own worker loads nothing else and is reached only through its host's route, so there is no other
 * host for the routes to answer on.
 */
export function hostMountRefusal(
	appName: string,
	mountedHost: string | undefined,
	owner: string | undefined = thisThreadsIsolatedApplication()
): string | undefined {
	if (!mountedHost || thisThreadOwnsApplication(appName, owner)) return undefined;
	return (
		`Application '${appName}' is mounted on host '${mountedHost}', but its fastifyRoutes cannot be constrained by ` +
		`host: legacy fastify routes are registered as a global fallback and would remain reachable on every host. ` +
		`Isolate the application, port them to server.http() to get host routing, or drop the host mount.`
	);
}

/**
 * This is the entry point for the fastify route autoloader plugin. This plugin loads JS modules from provided path
 * (configurable) and gives them access to the fastify server, so they can register route handlers. This builds a
 * fastify server instance on-demand, and registers it with the main http access point. Prior to 4.2 this (and static)
 * were basically the only loaders for Harper applications, and this supports all legacy custom functions that rely
 * on fastify routes. Fastify's performance is not as good as our native HTTP handling, so generally this isn't the
 * first choice for new applications where performance is a priority, but certainly is a good option for anyone who
 * likes and/or is familiar with fastify and wants to use its plugins.
 * @param jsContent
 * @param relativePath
 * @param filePath
 * @param projectName
 */
export function handleApplication(scope: import('../components/Scope.ts').Scope) {
	// if we have a secure port, need to use the secure HTTP server for fastify (it can be used for HTTP as well)
	const isHttps = (scope.options.getAll() as { securePort?: number }).securePort > 0;
	const refusal = hostMountRefusal(
		basename(scope.appName),
		scope.mount?.host ?? (scope.options.getAll() as { host?: string })?.host
	);
	if (refusal) throw new Error(refusal);
	scope.handleEntry(async (entry) => {
		if (entry.eventType !== 'add') {
			scope.requestRestart();
			return;
		}
		if (!fastifyServer) {
			fastifyServer = buildServer(isHttps);
			const built = await fastifyServer;
			server.http(built.server);
			// Register the Fastify app for the http port(s). On plain Node the http.Server above
			// cascades unhandled requests via the 'unhandled' event, but the Bun and uWS backends bind
			// those ports themselves and have no Node http.Server to hand off to — they delegate to
			// these legacy routes via inject() and look the instance up by port (see injectToFastify).
			for (const port of [env.get(CONFIG_PARAMS.HTTP_PORT), env.get(CONFIG_PARAMS.HTTP_SECUREPORT)]) {
				if (port != null) registerFastifyInstance(port, built);
			}
		}
		const resolvedServer = await fastifyServer;
		const routeFolder = dirname(entry.absolutePath);
		// Derive the prefix from the component's own `urlPath`/`path` config rather than
		// `entry.urlPath`: the EntryHandler resolves the entry path against the plugin name and
		// ignores the deprecated `path` alias, so it can't express the app-name namespace.
		// `appName` may be an absolute path (loaded via RUN_HDB_APP), hence basename().
		const config = (scope.options.getAll() as { urlPath?: string; path?: string }) ?? {};
		// Fastify is registered on the bare server, so nothing strips the application's mount before
		// it matches — unlike a routed chain, its prefix must be the full external path.
		const prefix = deriveRoutePrefix(
			basename(scope.appName),
			scope.externalBasePath(resolveBaseURLPath(basename(scope.appName), config.urlPath ?? config.path))
		);
		if (!routeFolders.has(routeFolder)) {
			routeFolders.add(routeFolder);
			try {
				resolvedServer.register(buildRouteFolder(routeFolder, prefix));
			} catch (error) {
				if (error.message === 'Root plugin has already booted')
					harperLogger.warn(
						`Could not load root fastify route for ${entry.absolutePath}, this may require a restart to install properly`
					);
				else throw error;
			}
		}
		await ready();
	});
}
/**
 * Function called to start up server instance on a forked process - this method is called from customFunctionServer after process is
 * forked in the serverParent module
 *
 * @returns {Promise<void>}
 */
export async function customFunctionsServer() {
	try {
		// Instantiate new instance of HDB IPC client and assign it to global.

		harperLogger.info('In Custom Functions Fastify server' + process.cwd());
		harperLogger.info(`Custom Functions Running with NODE_ENV set as: ${process.env.NODE_ENV}`);
		harperLogger.debug(`Custom Functions server process ${process.pid} starting up.`);

		const isHttps = env.get(CONFIG_PARAMS.HTTP_SECUREPORT) > 0;
		let server;
		try {
			//generate a Fastify server instance
			server = fastifyServer = await buildServer(isHttps);
		} catch (err) {
			harperLogger.error(`Custom Functions buildServer error: ${err}`);
			throw err;
		}

		try {
			//make sure the process waits for the server to be fully instantiated before moving forward
			await server.ready();
		} catch (err) {
			harperLogger.error(`Custom Functions server.ready() error: ${err}`);
			throw err;
		}
		// fastify can't clean up properly
		server.server.cantCleanupProperly = true;
	} catch (err) {
		harperLogger.error(`Custom Functions ${process.pid} Error: ${err}`);
		harperLogger.error(err);
		// Use realExit so this fatal worker bootstrap failure still terminates
		// the worker even with the worker process guard installed.
		realExit(1);
	}
}

//
function buildRouteFolder(routesFolder, projectName) {
	return async function (cfServer) {
		try {
			harperLogger.info('Custom Functions starting buildRoutes');

			harperLogger.trace('Loading fastify routes folder ' + routesFolder);
			const setUpRoutes = existsSync(routesFolder);

			// check for a routes folder and, if present, ingest each of the route files in the project's routes folder
			if (setUpRoutes) {
				cfServer
					.register(autoload, (parent) => ({
						dir: routesFolder,
						dirNameRoutePrefix: false,
						options: {
							hdbCore: parent.hdbCore,
							logger: harperLogger.loggerWithTag('custom-function'),
							prefix: `/${projectName}`,
						},
					}))
					.after((err, instance, next) => {
						if (err?.message) {
							harperLogger.status({ problem: 'custom-functions.routes' }).error(err.message);
						} else if (err) {
							harperLogger.status({ problem: 'custom-functions.routes' }).error(err);
						}
						next();
					});
			}
		} catch (e) {
			harperLogger.error(`Custom Functions errored buildRoutes: ${e}`);
		}
	};
}

/**
 * This method configures and returns a Fastify server - for either HTTP or HTTPS  - based on the provided config settings
 *
 * @param isHttps - <boolean> - type of communication protocol to build server for
 * @returns {FastifyInstance}
 */
async function buildServer(isHttps) {
	harperLogger.info(`Custom Functions starting buildServer.`);
	const serverOpts = getServerOptions(isHttps);

	const app = fastify(serverOpts);
	//Fastify does not set this property in the initial app construction
	app.server.headersTimeout = getHeaderTimeoutConfig();
	app.addHook('onRequest', (request, _reply, done) => {
		adoptInjectedBaseRequest(request.raw);
		done();
	});

	//set top-level error handler for server - all errors caught/thrown within the API will bubble up to this handler so they
	// can be handled in a coordinated way
	app.setErrorHandler((error: any, request, reply) => {
		if (error?.statusCode === 401 && !reply.hasHeader('WWW-Authenticate')) {
			const presentedScheme = request.headers.authorization?.split(' ', 1)[0];
			reply.header('WWW-Authenticate', authenticationChallengeForError(error, presentedScheme));
		}
		return serverErrorHandler(error, request, reply);
	});

	const corsOptions = getCORSOptions();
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
	await app.register(hdbCore as any);
	await app.after();
	registerContentHandlers(app);

	harperLogger.info(`Custom Functions completed buildServer.`);
	return app;
}

export function ready() {
	if (fastifyServer) {
		if (fastifyServer.then)
			return fastifyServer.then((server) => {
				return server.ready();
			});
		return fastifyServer.ready();
	}
}
