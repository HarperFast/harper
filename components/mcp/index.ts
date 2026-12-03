/**
 * Native MCP (Model Context Protocol) server component for Harper.
 *
 * #614 replaces the foundation stub from #613 with a real Streamable HTTP
 * transport. Two entry points:
 *
 *   - `registerMcpProfile({profile:'operations', host, config, routeOptions})`
 *     called from `server/operationsServer.ts` (Fastify-side gate).
 *
 *   - `handleApplication(scope)` invoked by the component loader when the
 *     root config contains a top-level `mcp:` block. Registers the
 *     application-profile handler on the HTTP port iff `mcp.application` is
 *     present.
 *
 * Profile presence drives enablement, matching Harper's `replication`
 * convention; `enabled: false` turns a present profile off. See #465 for the
 * umbrella design.
 */
import harperLogger from '../../utility/logging/harper_logger.ts';
import { getConfigObj as realGetConfigObj } from '../../config/configUtils.ts';
import { createFastifyHandler, createFastifyOriginGuard } from './adapters/fastify.ts';
import { createHarperHttpHandler, createOriginGuardMiddleware, type McpAuthentication } from './adapters/harperHttp.ts';
import { isValidChallengeUrl } from '../../security/challengeUrl.ts';
import { ensureSessionTable } from './session.ts';
import { configureApplicationInstructions, configureApplicationServerCard } from './applicationInfo.ts';
import { createServerCardHandler, serverCardUrlPath } from './serverCard.ts';
import { initListChanged } from './listChanged.ts';
import { registerApplicationTools } from './tools/application.ts';
import { registerOperationsTools } from './tools/operations.ts';
import type { McpProfile } from './transport.ts';

// Indirection so tests can swap the config source.
let getConfigObj: () => unknown = realGetConfigObj as () => unknown;
export function _setGetConfigObjForTest(fn: () => unknown): void {
	getConfigObj = fn;
}
export function _restoreGetConfigObj(): void {
	getConfigObj = realGetConfigObj as () => unknown;
}

interface McpProfileConfig {
	enabled?: boolean;
	mountPath?: string;
	stateless?: unknown;
	instructions?: unknown;
	serverCard?: unknown;
	authentication?: { required?: unknown; resourceMetadata?: unknown };
}

interface FullConfig {
	mcp?: {
		operations?: McpProfileConfig;
		application?: McpProfileConfig;
		session?: unknown;
	};
}

interface FastifyLikeHost {
	post: (path: string, ...rest: unknown[]) => unknown;
	get: (path: string, ...rest: unknown[]) => unknown;
	delete: (path: string, ...rest: unknown[]) => unknown;
}

export interface RegisterMcpProfileArgs {
	profile: McpProfile;
	host: FastifyLikeHost;
	config: FullConfig;
	routeOptions?: Record<string, unknown>;
}

const DEFAULT_MOUNT_PATH = '/mcp';

/**
 * Fastify-side registration. Used by `server/operationsServer.ts` for the
 * operations profile. Idempotent through the host's own route table.
 *
 * Routes are registered directly on the shared operations instance so they
 * inherit Harper's response serializers (JSON via the content-negotiation
 * `preSerialization` hook, and the SSE `text/event-stream` writer). Fastify
 * parses the JSON body, so a malformed operations-profile body is rejected with
 * Fastify's HTTP 400 before the handler runs — spec-permitted for the
 * Streamable HTTP transport (#1317 S1). The application profile, which reads
 * the raw body itself, surfaces the same case as a JSON-RPC `-32700` frame.
 */
export function registerMcpProfile({ profile, host, config, routeOptions }: RegisterMcpProfileArgs): void {
	const profileConfig = config?.mcp?.[profile];
	if (!profileConfig || profileConfig.enabled === false) {
		harperLogger.trace(`MCP ${profile} profile not configured or disabled, skipping registration`);
		return;
	}
	const mountPath = profileConfig.mountPath ?? DEFAULT_MOUNT_PATH;
	const routePath = literalRoutePath(profile, mountPath);
	if (routePath === undefined) return;
	ensureSessionTable();
	initListChanged();
	if (profile === 'operations') {
		registerOperationsTools();
	}
	const handler = createFastifyHandler(profile);
	// Register POST, GET, and DELETE on the same mount path. The transport
	// core decides whether to handle (POST initialize / JSON-RPC dispatch),
	// return 405 with an accurate `Allow` header (GET always in v1, DELETE
	// when `mcp.session.allowClientDelete` is false), or process (DELETE
	// when enabled). Without explicit GET/DELETE routes Fastify would
	// short-circuit to its built-in 404 before the transport runs.
	// The Origin guard runs first: authentication is a `preValidation` hook, after every `onRequest` hook.
	const options = {
		...routeOptions,
		onRequest: ([createFastifyOriginGuard(profile)] as unknown[]).concat(routeOptions?.onRequest ?? []),
	};
	for (const method of ['post', 'get', 'delete'] as const) host[method](routePath, options, handler);
	harperLogger.info(`MCP ${profile} profile registered at ${mountPath}`);
}

/**
 * The operations profile's Origin guard for Harper's HTTP chain, to register `before: 'authentication'` on each
 * port the operations `authentication` middleware is registered on. Undefined when the profile is off.
 */
export function operationsOriginGuardMiddleware(config: FullConfig) {
	const profileConfig = config?.mcp?.operations;
	if (!profileConfig || profileConfig.enabled === false) return undefined;
	const mountPath = profileConfig.mountPath ?? DEFAULT_MOUNT_PATH;
	if (literalRoutePath('operations', mountPath, false) === undefined) return undefined;
	return createOriginGuardMiddleware('operations', mountPath);
}

/**
 * `mountPath` as a Fastify route for exactly that path, so the Origin guard, which runs before Fastify routes,
 * matches what Fastify matches. A `:` would declare a parameter, so it is doubled; a `*` would be a wildcard and has
 * no literal form, so such a path is refused.
 */
function literalRoutePath(profile: string, mountPath: string, report = true): string | undefined {
	if (mountPath.includes('*')) {
		if (report) harperLogger.error(`MCP ${profile} profile not registered: mountPath ${mountPath} contains '*'`);
		return undefined;
	}
	return mountPath.replaceAll(':', '::');
}

let applicationStarted = false;

interface ScopeLike {
	server: {
		http: (handler: unknown, options: Record<string, unknown>) => unknown;
	};
}

/**
 * Trusted-Resource-Plugin entry point for the application profile. The
 * component loader invokes this with the runtime `Scope` when the root
 * config contains a top-level `mcp:` block. We register the handler iff the
 * `application` sub-block is also present.
 *
 * Idempotent — repeated invocations no-op via `applicationStarted`. This
 * matches REST's pattern at `server/REST.ts:283-303`.
 */
export function handleApplication(scope: ScopeLike): void {
	if (applicationStarted) return;
	const config = getConfigObj() as FullConfig | undefined;
	if (!config?.mcp?.application || config.mcp.application.enabled === false) {
		harperLogger.trace('MCP application profile not configured or disabled, skipping registration');
		return;
	}
	applicationStarted = true;
	ensureSessionTable();
	initListChanged();
	registerApplicationTools();
	configureApplicationInstructions(config.mcp.application.instructions);
	configureApplicationServerCard(config.mcp.application.serverCard);
	const mountPath = config.mcp.application.mountPath ?? DEFAULT_MOUNT_PATH;
	const authentication = applicationAuthentication(config.mcp.application.authentication);
	const stateless = config.mcp.application.stateless === true;
	const handler = createHarperHttpHandler('application', authentication, { stateless });
	scope.server.http(handler, { urlPath: mountPath, after: 'authentication' });
	// no `after: 'authentication'`: components/mcp/DESIGN.md
	scope.server.http(createServerCardHandler(mountPath), { urlPath: serverCardUrlPath(mountPath) });
	scope.server.http(createOriginGuardMiddleware('application'), {
		urlPath: mountPath,
		name: 'mcp-origin',
		before: 'authentication',
	});
	harperLogger.info(
		`MCP application profile registered at ${mountPath}${authentication.required ? ' (authentication required)' : ''}${stateless ? ' (stateless)' : ''}`
	);
}

function applicationAuthentication(config: McpProfileConfig['authentication']): McpAuthentication {
	// `true` only: config validation does not write a coerced value back, so a quoted "false" arrives as a string
	const required = config?.required === true;
	const configured = config?.resourceMetadata;
	if (configured === undefined || configured === null) return { required };
	if (isValidChallengeUrl(configured)) return { required, resourceMetadata: configured };
	harperLogger.error(
		'mcp.application.authentication.resourceMetadata must be an https URL (http only for a loopback host) with no fragment; ignoring it'
	);
	return { required };
}

/** Test seam: reset the module-level guard so tests can re-invoke handleApplication. */
export function _resetApplicationStartedForTest(): void {
	applicationStarted = false;
}
