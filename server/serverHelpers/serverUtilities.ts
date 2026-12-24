import { loadRuntimeModule } from '../../utility/packageUtils.js';
import * as search from '../../dataLayer/search.ts';
import * as bulkLoad from '../../dataLayer/bulkLoad.ts';
import * as schema from '../../dataLayer/schema.ts';
import * as schemaDescribe from '../../dataLayer/schemaDescribe.ts';
import * as delete_ from '../../dataLayer/delete.ts';
import readAuditLog from '../../dataLayer/readAuditLog.ts';
import * as user from '../../security/user.ts';
import * as role from '../../security/role.ts';
import * as customFunctionOperations from '../../components/operations.ts';
import { setMcpQuotaHandler } from '../../components/mcp/quota.ts';
import { setMcpInstructions, setMcpServerCard } from '../../components/mcp/applicationInfo.ts';
import harperLogger from '../../utility/logging/harper_logger.ts';
import readLog from '../../utility/logging/readLog.ts';
import * as export_ from '../../dataLayer/export.ts';
import * as rocksdbBackup from '../../dataLayer/rocksdbBackup.ts';
import * as opAuth from '../../utility/operation_authorization.ts';
import * as jobs from '../jobs/jobs.ts';
import * as terms from '../../utility/hdbTerms.ts';
import { ClientError, hdbErrors, handleHDBError, ServerError } from '../../utility/errors/hdbError.ts';
const { HTTP_STATUS_CODES } = hdbErrors;
import * as restart from '../../bin/restart.ts';
import * as util from 'node:util';
import { isMainThread } from 'node:worker_threads';
import * as insert from '../../dataLayer/insert.ts';
import * as globalSchema from '../../utility/globalSchema.ts';
import { systemInformation } from '../../utility/environment/systemInformation.ts';
import * as jobRunner from '../jobs/jobRunner.ts';
import * as tokenAuthentication from '../../security/tokenAuthentication.ts';
import * as auth from '../../security/auth.ts';
import * as configUtils from '../../config/configUtils.ts';
import { getStudioConfiguration } from '../../config/studioConfiguration.ts';
import * as transactionLog from '../../utility/logging/transactionLog.ts';
import * as npmUtilities from '../../utility/npmUtilities.ts';
import { _assignPackageExport } from '../../globals.js';
import { transformReq } from '../../utility/common_utils.ts';
import { server } from '../Server.ts';
const operationLog = harperLogger.loggerWithTag('operation');
import * as analytics from '../../resources/analytics/read.ts';
import type { MetricsFormat } from '../../resources/analytics/metrics.ts';
import { scrapeMetrics } from '../../resources/analytics/write.ts';
import { historyReadable } from '../../resources/analytics/historyConfig.ts';
import * as operationFunctionCaller from '../../utility/OperationFunctionCaller.ts';
import type { OperationRequest, OperationRequestBody } from '../operationsServer.ts';
import type { Context } from '../../resources/ResourceInterface.ts';
import * as status from '../status/index.ts';
import { activateFeatures } from '../../upgrade/featureActivation.ts';
import * as regDeprecated from '../../resources/registrationDeprecated.ts';
import * as deploymentOperations from '../../components/deploymentOperations.ts';
import * as releaseOperations from '../../components/releaseOperations.ts';
import * as secretOperations from '../../components/secretOperations.ts';
import * as trustPolicyOperations from '../../security/authn/oidc/trustPolicyOperations.ts';
import * as identityProviderOperations from '../../security/authn/jwtProviders/providerOperations.ts';
import { isProviderPrincipal } from '../../security/authn/jwtProviders/providerTokens.ts';
import * as networkAccess from '../../security/networkAccess.ts';
import * as tokenExchange from '../../security/authn/oidc/tokenExchange.ts';
import * as previewOperations from '../../components/previewOperations.ts';
import { contextStorage } from '../../resources/transaction.ts';
import {
	announceRegisteredOperation,
	forwardToMainThread,
	mainThreadReachable,
	getRemoteOperationFunction,
	isRemoteOperation,
	setLocalOperationDispatch,
} from './registeredOperations.ts';
import { runWithOperationAuthorizationBypass } from './operationAuthorizationState.ts';
import { stripSuppliedParsedSqlObject } from './requestSanitization.ts';
import { isOperationLogEnabled, operationLogViewOf } from '../../utility/operationLogView.ts';
import * as encryptedOperation from '../../components/encryptedOperation.ts';

const pSearchSearch = util.promisify(search.search);
let sqlModule;
function getSqlModule() {
	return (sqlModule ??= loadRuntimeModule('sqlTranslator/index'));
}
let pEvaluateSql: (sql: string) => Promise<any>;
function evaluateSQL(command) {
	if (!pEvaluateSql) {
		const sql = getSqlModule();
		pEvaluateSql = util.promisify(sql.evaluateSQL);
	}
	return pEvaluateSql(command);
}

const GLOBAL_SCHEMA_UPDATE_OPERATIONS_ENUM = {
	[terms.OPERATIONS_ENUM.CREATE_ATTRIBUTE]: true,
	[terms.OPERATIONS_ENUM.CREATE_TABLE]: true,
	[terms.OPERATIONS_ENUM.CREATE_SCHEMA]: true,
	[terms.OPERATIONS_ENUM.DROP_ATTRIBUTE]: true,
	[terms.OPERATIONS_ENUM.DROP_TABLE]: true,
	[terms.OPERATIONS_ENUM.DROP_SCHEMA]: true,
};

import { OperationFunctionObject } from './OperationFunctionObject.ts';
import { fenceMembershipChange } from '../replicationMembership.ts';

type ValueOf<T> = T[keyof T];
export type OperationFunctionName = ValueOf<typeof terms.OPERATIONS_ENUM>;

/**
 * This will process a command message on this receiving node rather than sending it to a remote node.  NOTE: this function
 * handles the response to the sender.
 */
// TODO: Replace Function type with an actual function type (e.g. (): Thingy)
/**
 * Fields stripped from an operation body before it reaches the operations log.
 *
 * `credentials` carries a transient token on deploy_component (`registryAuth` is its pre-rename
 * name — still stripped, since this runs ahead of the validation that now rejects it). `value` /
 * `values` carry .env secrets from set_env_value; `value` / `envelope` carry secrets from
 * set_secret. `token` is the login-purpose token (login) and the CI identity token
 * (exchange_oidc_token), and is also stripped defensively — no operation declares a top-level
 * `token`, but validation allows unknown keys, so a mistyped `harper deploy setup token=…` must not
 * log a live credential. `refresh_token` is the 30-day credential (refresh_operation_token).
 *
 * Redaction runs *before* the handler, so a rejected request logs a still-spendable credential —
 * which is why a new secret-bearing field belongs here rather than left to the default (harper#1527
 * was this same miss for set_env_value).
 */
export const UNLOGGABLE_OPERATION_FIELDS = [
	'hdb_user',
	'hdbAuthHeader',
	'password',
	'payload',
	'credentials',
	'registryAuth',
	'value',
	'values',
	'envelope',
	'token',
	'refresh_token',
];

const UNLOGGABLE_FIELDS_BY_OPERATION = new Map<string, ReadonlySet<string>>([
	['set_configuration', new Set(['models', terms.STUDIO_CONFIG_PARAMS.NAVIGATION, terms.STUDIO_CONFIG_PARAMS.LANDING])],
	['add_ssh_key', new Set(['key'])],
	['update_ssh_key', new Set(['key'])],
	// fields mode: the visible operation text, whose sealed leaves would print as ciphertext
	[terms.OPERATIONS_ENUM.ENCRYPTED_OPERATION, new Set(['op'])],
	// a pull source: a signed URL, a SAS or keys; restore_backup refuses one, but logs before it does
	[terms.OPERATIONS_ENUM.RESTORE_BACKUP_ARCHIVE, new Set(['source'])],
	[terms.OPERATIONS_ENUM.RESTORE_BACKUP, new Set(['source'])],
]);

/** Callers gate this on log level: it allocates, and the operations log is often off. */
export function redactForOperationLog(body: Record<string, any>): Record<string, any> {
	const clean = { ...body };
	for (const field of UNLOGGABLE_OPERATION_FIELDS) delete clean[field];
	const operationFields = UNLOGGABLE_FIELDS_BY_OPERATION.get(body.operation);
	if (operationFields) {
		for (const field of Object.keys(clean)) {
			if (operationFields.has(field.toLowerCase())) delete clean[field];
		}
	}
	return clean;
}

export async function processLocalTransaction(req: OperationRequest, operationFunction: Function) {
	try {
		if (req.body.operation !== 'read_log' && isOperationLogEnabled()) {
			const logView = operationLogViewOf(req.body);
			operationLog.info(redactForOperationLog(logView ? logView() : req.body));
		}
	} catch (e) {
		operationLog.error(e);
	}

	// Bridge the authenticated user into the ambient async context so static Resource API calls
	// (e.g. table.put) inside operation handlers inherit user attribution for audit records
	// (issue #1591). An explicit context passed by a handler still takes precedence (the
	// transactional wrappers only fall back to contextStorage when no context is provided), and
	// an existing ambient context already carrying this user (e.g. server.operation() called
	// from within a request handler) is preserved rather than shadowed. When the ambient user
	// differs (or is absent), the ambient context is merged rather than replaced: other ambient
	// properties (open transaction, signal, caches) are preserved so atomicity is unaffected and
	// only the user is swapped for attribution; the outer context object itself is never mutated.
	const hdbUser = req.body.hdb_user;
	const currentStore = contextStorage.getStore();
	const callOperationFunction = () =>
		operationFunctionCaller.callOperationFunctionAsAwait(operationFunction, req.body, null);
	let data =
		hdbUser && currentStore?.user !== hdbUser
			? await contextStorage.run({ ...currentStore, user: hdbUser }, callOperationFunction)
			: await callOperationFunction();

	if (typeof data !== 'object') {
		data = { message: data };
	}
	if (data instanceof Error) {
		throw data;
	}
	if (GLOBAL_SCHEMA_UPDATE_OPERATIONS_ENUM[req.body.operation]) {
		globalSchema.setSchemaDataToGlobal((err: Error) => {
			if (err) {
				operationLog.error(err);
			}
		});
	}

	return data;
}

export const OPERATION_FUNCTION_MAP = initializeOperationFunctionMap();

export type OperationDefinition = {
	name: string;
	execute: (operation: any) => any | Promise<any>;
	httpMethod?: 'DELETE' | 'GET' | 'HEAD' | 'OPTIONS' | 'PATCH' | 'POST' | 'PUT' | 'TRACE'; // method to use for REST
	isJob?: boolean;
	parametersSchema?: any[];
	// When set, the operation declares its authorization requirement to the central verifyPerms
	// system so it participates in the role `operations` allowlist (grantable to a scoped role)
	// instead of a hand-rolled inline check. Tri-state:
	//   `true`  = super_user by default (grantable to a scoped role via the `operations` allowlist);
	//   `false` = grantable AND open to ANY authenticated user with a valid role — it registers an
	//             empty-perms entry, which verifyPerms treats as "no specific permission required"
	//             and allows; use deliberately, it is NOT a "still locked down" default;
	//   omit    = pre-existing behavior (no central entry; the caller enforces its own auth, if any).
	requiresSuperUser?: boolean;
};

// Operation names this API installed a permission entry for, so a later registration that drops
// `requiresSuperUser` can retract exactly that entry and nothing else.
const declaredPermissionNames = new Set<string>();

/**
 * Register an operation function with the server.
 * @param operationDefinition
 */
function registerOperation(operationDefinition: OperationDefinition) {
	const { name, execute, requiresSuperUser } = operationDefinition;
	let handler = execute;
	if (requiresSuperUser === undefined) {
		// A re-registration that drops the flag must also drop the entry the earlier one installed, or
		// declaration and enforcement disagree: main retracts the grantable mark while this worker keeps
		// honouring an already-persisted role grant. Scoped to names declared through this API, so one it
		// never declared is untouched — a component that declared a built-in's name already overwrote
		// that entry by declaring it, and this only follows.
		if (declaredPermissionNames.delete(name)) opAuth.unregisterOperationPermission(name);
	} else {
		// verifyPerms keys requiredPermissions by the handler's function `.name`, but registered ops
		// are typically anonymous arrows (all named "execute") which collide and can't be keyed. Wrap
		// in a FRESH function named after the op so the lookup resolves the right entry. Wrap rather
		// than rename `execute` in place: renaming would mutate a handler shared across two op names,
		// causing the first op to be checked against the second op's permission entry. Forward all
		// args (transparent pass-through) so the wrapper never changes the handler's call contract.
		handler = (...args: any[]) => (execute as any)(...args);
		Object.defineProperty(handler, 'name', { value: name, configurable: true });
		opAuth.registerOperationPermission(name, { requiresSu: requiresSuperUser });
		declaredPermissionNames.add(name);
	}
	OPERATION_FUNCTION_MAP.set(name as any, new OperationFunctionObject(handler));
	// Each thread has its own OPERATION_FUNCTION_MAP, so a registration made here is invisible to
	// the other side: a worker's to the main-thread ops-API dispatcher (#1736), the main thread's to
	// components on workers (#4134). Announce it so that side can forward calls here, and can mirror
	// the role-allowlist mark that registerOperationPermission above made only in this thread's scope.
	announceRegisteredOperation(name, requiresSuperUser !== undefined);
}

// Register the durable MCP quota policy as a function (see components/mcp/quota.ts). Worker-local,
// like the tool dispatch that consults it, so no cross-thread announcement is needed.
server.setMcpQuotaHandler = (handler) => {
	setMcpQuotaHandler(handler);
};
server.setMcpInstructions = setMcpInstructions;
server.setMcpServerCard = setMcpServerCard;

// The nested `search_operation` operations dataLayer/export.ts's getRecords can actually run (its
// VALID_SEARCH_OPERATIONS). Validated at dispatch so an unsupported or missing nested operation is a
// request-time 400 rather than an async job failure, and so the nested authorization below always
// resolves a real handler.
const EXPORT_SEARCH_OPERATIONS = new Set<string>([
	terms.OPERATIONS_ENUM.SEARCH_BY_VALUE,
	terms.OPERATIONS_ENUM.SEARCH_BY_HASH,
	terms.OPERATIONS_ENUM.SEARCH_BY_CONDITIONS,
	terms.OPERATIONS_ENUM.SQL,
]);

export function isJobOperation(operation: string): boolean {
	return OPERATION_FUNCTION_MAP.get(operation as any)?.job_operation_function !== undefined;
}

export function getMetrics(
	user: OperationRequestBody['hdb_user'],
	format: MetricsFormat
): Promise<AsyncIterable<string>> {
	const body = { operation: terms.OPERATIONS_ENUM.GET_ANALYTICS, hdb_user: user };
	return processLocalTransaction({ body }, chooseOperation(body, false, false, format));
}

export function chooseOperation(
	json: OperationRequestBody,
	bypassAuth = false,
	forwarded = false,
	metricsFormat?: MetricsFormat
) {
	// An identity-provider principal is an application end user: it reaches data through the Resource API,
	// where @rowAccess binds it, and never through operations, whose search, SQL and admin paths do not.
	if (!bypassAuth && isProviderPrincipal(json.hdb_user)) {
		throw new ClientError(
			`Operation '${json.operation}' is not available to identity-provider principals`,
			hdbErrors.HTTP_STATUS_CODES.FORBIDDEN
		);
	}
	// a pull's job worker gets its credentials from the main thread's spawn, so the job is created there;
	// rollbackVersion is removed where the root config file is written and the process state is owned, the main thread
	if (
		!forwarded &&
		!isMainThread &&
		(isArchivePull(json) || json.operation === terms.OPERATIONS_ENUM.ACTIVATE_FEATURES)
	)
		return forwardToMainThread(json.operation, bypassAuth);
	const scrape = metricsFormat && json.operation === terms.OPERATIONS_ENUM.GET_ANALYTICS;
	if (scrape && !isMainThread && !forwarded) return forwardToMainThread(json.operation, bypassAuth, metricsFormat);
	// analytics history is opened and read only on the main thread; a thread that cannot reach it gets a 503, since the
	// table it could read instead no longer holds the store's time
	if (!forwarded && !isMainThread && ANALYTICS_HISTORY_OPERATIONS.has(json.operation) && historyReadable())
		return forwardToMainThread(json.operation, bypassAuth);
	// only the main thread holds what components declared
	if (!forwarded && !isMainThread && json.operation === terms.OPERATIONS_ENUM.DESCRIBE_METRIC && mainThreadReachable())
		return forwardToMainThread(json.operation, bypassAuth);
	let getOpResult: OperationFunctionObject;
	try {
		getOpResult = getOperationFunction(json);
	} catch (err) {
		// Not in this thread's map — the other side of the bridge may have registered it: a component
		// on a worker (#1736), or the main thread alone (#4134). Forward there for execution; that
		// thread runs the full permission check (with the forwarded hdb_user) where the operation
		// function and its metadata actually exist, so no perm check is skipped by returning early
		// here. A request that was itself forwarded stays local, so an unknown op can't loop.
		if (!forwarded) {
			const remoteOperationFunction = getRemoteOperationFunction(json.operation, bypassAuth);
			if (remoteOperationFunction) return remoteOperationFunction;
		}
		operationLog.error(`Error when selecting operation function - ${err}`);
		throw err;
	}

	const { operation_function, job_operation_function } = getOpResult;

	const isSqlOperation = json.operation === terms.OPERATIONS_ENUM.SQL;
	// `verifyPerms` derives the tables it checks from the object it is handed, so the caller-supplied
	// `search_operation` may only stand in as the permission subject for the operations that actually
	// run it (dataLayer/export.ts is its only consumer). For anything else it would check the nested
	// tables while the handler runs against the top-level ones.
	const nestedSearch =
		json.operation === terms.OPERATIONS_ENUM.EXPORT_LOCAL || json.operation === terms.OPERATIONS_ENUM.EXPORT_TO_S3
			? json.search_operation
			: undefined;
	if (nestedSearch !== undefined) {
		// It becomes the permission subject below, and a primitive would throw on the principal
		// assignment — a 400 rather than a wrapped 500.
		if (nestedSearch === null || typeof nestedSearch !== 'object' || Array.isArray(nestedSearch)) {
			throw handleHDBError(
				new Error(),
				`'search_operation' must be an object`,
				hdbErrors.HTTP_STATUS_CODES.BAD_REQUEST,
				undefined,
				undefined,
				true
			);
		}
		// The object check alone lets `{}` and unsupported operations through — they would then fail
		// asynchronously in the export worker (or dereference `search_operation.operation`). Require a
		// supported operation at request time; the nested authorization below relies on it resolving.
		if (typeof nestedSearch.operation !== 'string' || !EXPORT_SEARCH_OPERATIONS.has(nestedSearch.operation)) {
			throw handleHDBError(
				new Error(),
				`'search_operation.operation' must be one of: ${[...EXPORT_SEARCH_OPERATIONS].join(', ')}`,
				hdbErrors.HTTP_STATUS_CODES.BAD_REQUEST,
				undefined,
				undefined,
				true
			);
		}
		// Dispatch state, never client input: the export worker re-reads `parsed_sql_object` off this
		// same object (evaluateSQL), and it carries `permissions_checked`, so a body-supplied one would
		// execute an AST no check ever saw. Deleting it rather than replacing it with the authorized
		// parse is deliberate — the worker then re-parses and re-runs the check itself.
		delete nestedSearch.parsed_sql_object;
	}
	// The AST check below covers only the statement's tables, never the caller's right to invoke the
	// job operation, so it is additive to verifyPerms rather than an alternative to it.
	const hasNestedSqlSearch = nestedSearch?.operation === terms.OPERATIONS_ENUM.SQL;

	try {
		if (isSqlOperation || hasNestedSqlSearch) {
			const sql = getSqlModule();
			const sqlStatement = isSqlOperation ? json.sql : nestedSearch.sql;
			// Before this dispatch's own parse is assigned, so a body-supplied object cannot survive it.
			stripSuppliedParsedSqlObject(json);
			const parsedSqlObject = sql.convertSQLToAST(sqlStatement);
			if (hasNestedSqlSearch && parsedSqlObject.variant !== terms.VALID_SQL_OPS_ENUM.SELECT) {
				throw handleHDBError(
					new Error(),
					`'search_operation.sql' must be a SELECT statement`,
					hdbErrors.HTTP_STATUS_CODES.BAD_REQUEST,
					undefined,
					undefined,
					true
				);
			}
			// Only the direct-SQL path consumes `json.parsed_sql_object` (evaluateSQL). A nested export
			// re-parses off `search_operation` — whose `parsed_sql_object` was deleted above — so setting
			// it here for a job would be inert.
			if (isSqlOperation) {
				json.parsed_sql_object = parsedSqlObject;
			}
			if (!bypassAuth) {
				if (hasNestedSqlSearch) {
					// A nested-SQL export's outer op (export_local/export_to_s3) is `requires_su`, which the
					// AST table check below does not enforce. Authorize invoking it through verifyPerms
					// exactly as the non-SQL job path does — otherwise SQL is a way around the requires_su
					// gate that path enforces. The nested table reads are then covered additively by the AST
					// check. verifyPerms also runs the allowlist (gate 1) and the export token scope.
					const functionToCheck = job_operation_function === undefined ? operation_function : job_operation_function;
					const outerDenial = opAuth.verifyPerms(json, functionToCheck, { apiOperation: json.operation });
					if (outerDenial) {
						operationLog.error(`${HTTP_STATUS_CODES.FORBIDDEN} from operation ${json.operation}`);
						operationLog.warn(`User '${json.hdb_user?.username}' is not permitted to ${json.operation}`);
						throw handleHDBError(
							new Error(),
							outerDenial,
							hdbErrors.HTTP_STATUS_CODES.FORBIDDEN,
							undefined,
							false,
							true
						);
					}
				} else {
					// Direct SQL: the invoked operation IS `sql`, so the role `operations` allowlist is the
					// operation-invocation check — otherwise an allowlisted role reaches unlisted operations
					// via `sql`. json.operation is already the API name.
					const allowlistDenial = opAuth.verifyOperationsAllowlist(json, json.operation);
					if (allowlistDenial) {
						operationLog.error(`${HTTP_STATUS_CODES.FORBIDDEN} from operation ${json.operation}`);
						operationLog.warn(`User '${json.hdb_user?.username}' is not permitted to ${json.operation}`);
						throw handleHDBError(
							new Error(),
							allowlistDenial,
							hdbErrors.HTTP_STATUS_CODES.FORBIDDEN,
							undefined,
							undefined,
							true
						);
					}
				}
				// `json.operation` explicitly — the operation this dispatch already resolved, not a
				// field read back off the request body.
				const astPermCheck = sql.checkASTPermissions(json, parsedSqlObject, json.operation);
				if (astPermCheck) {
					operationLog.error(`${HTTP_STATUS_CODES.FORBIDDEN} from operation ${json.operation}`);
					operationLog.warn(`User '${json.hdb_user?.username}' is not permitted to ${json.operation}`);
					throw handleHDBError(
						new Error(),
						astPermCheck,
						hdbErrors.HTTP_STATUS_CODES.FORBIDDEN,
						undefined,
						undefined,
						true
					);
				}
			}
			//we need to bypass permission checks to allow the createAuthorizationTokens
		} else if (
			!bypassAuth &&
			json.operation !== terms.OPERATIONS_ENUM.CREATE_AUTHENTICATION_TOKENS &&
			// Authenticates the refresh token itself and preserves its own operations scope claim in tokenAuthentication.ts.
			json.operation !== terms.OPERATIONS_ENUM.REFRESH_OPERATION_TOKEN &&
			json.operation !== terms.OPERATIONS_ENUM.LOGIN &&
			json.operation !== terms.OPERATIONS_ENUM.LOGOUT &&
			// Same rationale: the OIDC exchange authenticates its own caller (#2171), so there is no
			// hdb_user for verifyPerms to check against.
			json.operation !== terms.OPERATIONS_ENUM.EXCHANGE_OIDC_TOKEN
		) {
			const functionToCheck = job_operation_function === undefined ? operation_function : job_operation_function;
			const operation_json = nestedSearch ?? json;
			// Authentication is the only source of the principal; a nested one is overwritten, not honored.
			operation_json.hdb_user = json.hdb_user;

			// Pass the top-level operation for the token-scope check: for an export job, operation_json
			// is the nested search_operation, so json.operation (export_local/export_to_s3) is the op the
			// scope must gate — not the inner search.
			const verifyPermsResult = opAuth.verifyPerms(operation_json, functionToCheck, {
				apiOperation: json.operation,
			});

			if (verifyPermsResult) {
				operationLog.error(`${HTTP_STATUS_CODES.FORBIDDEN} from operation ${json.operation}`);
				operationLog.warn(
					`User '${operation_json.hdb_user?.username}' is not permitted to ${operation_json.operation}`
				);
				throw handleHDBError(
					new Error(),
					verifyPermsResult,
					hdbErrors.HTTP_STATUS_CODES.FORBIDDEN,
					undefined,
					false,
					true
				);
			}

			// The check above authorizes invoking the operation, but for a non-SQL export it returns
			// before any table check — a requires_su export is granted the moment its `operations`
			// allowlist lists it (verifyPerms gate 2) — and the job worker then runs `search_operation`
			// through searchByValue/Hash/Conditions, none of which check permissions. So the nested read
			// is only enforceable here: authorize it additively against its real search handler and the
			// authenticated principal (assigned above via operation_json), so a role that may invoke the
			// export but lacks read on the table is denied. A nested SQL search is covered by the AST
			// branch above instead.
			if (nestedSearch) {
				const nestedFunction = getOperationFunction(nestedSearch).operation_function;
				const nestedPermsResult = opAuth.verifyPerms(nestedSearch, nestedFunction, {
					apiOperation: json.operation,
				});
				if (nestedPermsResult) {
					operationLog.error(`${HTTP_STATUS_CODES.FORBIDDEN} from operation ${json.operation}`);
					operationLog.warn(
						`User '${operation_json.hdb_user?.username}' is not permitted to ${nestedSearch.operation} within ${json.operation}`
					);
					throw handleHDBError(
						new Error(),
						nestedPermsResult,
						hdbErrors.HTTP_STATUS_CODES.FORBIDDEN,
						undefined,
						false,
						true
					);
				}
			}
			// A rolling deploy's per-peer activation rides restart_service, but what it does is deploy: a caller
			// asking for one must be allowed to deploy, not only to restart.
			if (json.operation === terms.OPERATIONS_ENUM.RESTART_SERVICE && json.activate_deployment !== undefined) {
				const deployRequest = {
					...json,
					operation: terms.OPERATIONS_ENUM.DEPLOY_COMPONENT,
					project: (json.activate_deployment as { project?: unknown } | undefined)?.project,
				};
				const deployPermsResult = opAuth.verifyPerms(
					deployRequest,
					getOperationFunction(deployRequest).operation_function,
					{ apiOperation: terms.OPERATIONS_ENUM.DEPLOY_COMPONENT }
				);
				if (deployPermsResult) {
					operationLog.warn(
						`User '${json.hdb_user?.username}' is not permitted to activate a deployment through ${json.operation}`
					);
					throw handleHDBError(
						new Error(),
						deployPermsResult,
						hdbErrors.HTTP_STATUS_CODES.FORBIDDEN,
						undefined,
						false,
						true
					);
				}
			}
		}
	} catch (err) {
		throw handleHDBError(err, `There was an error when trying to choose an operation path`, 500);
	}
	if (scrape) return () => scrapeRegisteredMetrics(metricsFormat);
	return fenceMembershipChange(json, operation_function);
}

function isRegisteredOperation(name: string) {
	return OPERATION_FUNCTION_MAP.has(name as OperationFunctionName) || isRemoteOperation(name);
}

/**
 * The main thread's scrape. It authorizes nothing: the operations route checks `get_analytics` first, and the metrics
 * listener's socket is its own access control. The first caller arms the accumulator with this predicate, so both
 * share it.
 */
export function scrapeRegisteredMetrics(format: MetricsFormat): AsyncIterable<string> {
	return scrapeMetrics(format, isRegisteredOperation);
}

export function getOperationFunction(json: OperationRequestBody): OperationFunctionObject {
	operationLog.trace(`getOperationFunction with operation: ${json.operation}`);

	if (OPERATION_FUNCTION_MAP.has(json.operation)) {
		return OPERATION_FUNCTION_MAP.get(json.operation);
	}

	throw handleHDBError(
		new Error(),
		hdbErrors.HDB_ERROR_MSGS.OP_NOT_FOUND(json.operation),
		hdbErrors.HTTP_STATUS_CODES.BAD_REQUEST,
		undefined,
		undefined,
		true
	);
}

// Give the cross-thread bridge (#1736) the worker-side dispatch path for forwarded operations.
// Injected (rather than imported there) because registeredOperations is imported above — a
// static import back into this module would be a cycle. encrypted_operation dispatches its inner
// operation the same way, for the same reason.
setLocalOperationDispatch({ chooseOperation, processLocalTransaction });
encryptedOperation.setEncryptedOperationDispatch({ chooseOperation, processLocalTransaction, isJobOperation });

_assignPackageExport('operation', operation);
/**
 * Standalone function to execute an operation
 */
export function operation(
	operation: OperationRequestBody,
	context: Context & { replicatedFrom?: string },
	authorize: boolean
) {
	operation.hdb_user = context?.user;
	if (context?.replicatedFrom) (operation as any)[terms.REPLICATED_FROM] = context.replicatedFrom;
	const bypassAuth = !authorize;
	return runWithOperationAuthorizationBypass(bypassAuth, () => {
		const operation_function = chooseOperation(operation, bypassAuth);
		return processLocalTransaction({ body: operation }, operation_function);
	});
}

interface Transaction {
	schema: string;
	table: string;
	operation: OperationFunctionName;
}

interface TransactionWrapper {
	channel: string;
	transactions: Transaction[];
}

interface CatchupOperationRequest extends OperationRequestBody {
	transaction: TransactionWrapper;
}

async function catchup(req: CatchupOperationRequest) {
	operationLog.trace('In serverUtils.catchup');
	const catchupObject = req.transaction;
	const splitChannel = catchupObject.channel.split(':');

	const _schema = splitChannel[0];
	const table = splitChannel[1];
	for (const transaction of catchupObject.transactions) {
		try {
			transaction.schema = _schema;
			transaction.table = table;
			switch (transaction.operation) {
				case terms.OPERATIONS_ENUM.INSERT:
					await insert.insert(transaction);
					break;
				case terms.OPERATIONS_ENUM.UPDATE:
					await insert.update(transaction);
					break;
				case terms.OPERATIONS_ENUM.UPSERT:
					await insert.upsert(transaction);
					break;
				case terms.OPERATIONS_ENUM.PUT:
					await insert.put(transaction);
					break;
				case terms.OPERATIONS_ENUM.DELETE:
					await delete_.deleteRecord(transaction);
					break;
				default:
					operationLog.warn('invalid operation in catchup');
					break;
			}
		} catch (e) {
			operationLog.info('Invalid operation in transaction');
			operationLog.error(e);
		}
	}
}

interface JobResult {
	message: string;
	job_id: string;
}

/**
 * `transient` goes to the job's first worker in its spawn data and nowhere else: never into the row, and
 * never to a replacement worker. Only the main thread spawns job workers, so only it may pass one.
 */
export async function executeJob(json: OperationRequestBody, transient?: unknown): Promise<JobResult> {
	if (transient !== undefined && !isMainThread) {
		throw new ServerError(`A job with transient credentials can only be started on the main thread`);
	}
	transformReq(json);

	try {
		const result = await jobs.addJob(json);
		const newJobObject = result.createdJob;
		if (!newJobObject) throw new Error(result.error || result.message || `Unable to create a ${json.operation} job`);
		operationLog.info('addJob result', result);
		const jobRunnerMessage = new jobRunner.RunnerMessage(newJobObject, json, transient);
		const returnMessage = await jobRunner.parseMessage(jobRunnerMessage);

		return {
			message: returnMessage ?? `Starting job with id ${newJobObject.id}`,
			job_id: newJobObject.id,
		};
	} catch (err) {
		// errors that already carry a statusCode (e.g. ClientError from job validation) are
		// client-facing as-is; wrapping them here would turn a 400/404/409 into a 500
		if (err instanceof Error && typeof (err as any).statusCode === 'number') throw err;
		const error = err instanceof Error ? err : null;
		const message = `There was an error executing job: ${error && 'http_resp_msg' in error ? error.http_resp_msg : err}`;
		operationLog.error(message);
		throw handleHDBError(err, message, 500);
	}
}

// these two are the only routes to a restore job, so a staging area named in a job is always one this server minted
async function restoreBackupRequest(json: OperationRequestBody): Promise<JobResult> {
	if ((json as any).staging_id !== undefined) throw new ClientError(`'staging_id' is set by the server`);
	if ((json as any).archive_source !== undefined) throw new ClientError(`'archive_source' is set by the server`);
	// a server that predates pulls reads restore_backup's source as nothing, and restores its latest managed backup
	if ((json as any).source !== undefined) {
		throw new ClientError(
			`pull an archive with operation '${terms.OPERATIONS_ENUM.RESTORE_BACKUP_ARCHIVE}': restore_backup takes no 'source'`
		);
	}
	if ((json as any).payload !== undefined) {
		throw new ClientError(
			`send an archive as operation '${terms.OPERATIONS_ENUM.RESTORE_BACKUP_ARCHIVE}': a server that predates archive restore ignores restore_backup's payload and restores its latest managed backup`
		);
	}
	// a CLI before v5.5 sends file= as a field, which would otherwise be ignored and the latest managed backup restored
	if ((json as any).file !== undefined) {
		throw new ClientError(
			`'file' is a CLI option that uploads the archive as operation '${terms.OPERATIONS_ENUM.RESTORE_BACKUP_ARCHIVE}'; restore_backup takes no archive. Use a v5.5 or later CLI, or send the archive as the payload of ${terms.OPERATIONS_ENUM.RESTORE_BACKUP_ARCHIVE}`
		);
	}
	return executeJob(json);
}

const ANALYTICS_HISTORY_OPERATIONS = new Set<string>([
	terms.OPERATIONS_ENUM.GET_ANALYTICS,
	terms.OPERATIONS_ENUM.LIST_METRICS,
	terms.OPERATIONS_ENUM.DESCRIBE_METRIC,
]);

// with a payload too it is refused where it is, since an upload stream cannot be forwarded
function isArchivePull(json: OperationRequestBody): boolean {
	return (
		json.operation === terms.OPERATIONS_ENUM.RESTORE_BACKUP_ARCHIVE &&
		(json as any).source !== undefined &&
		(json as any).payload === undefined
	);
}

/**
 * An upload is extracted into staging on the thread that received it, before the restore job is queued; a
 * pull is admitted here, on the main thread, and extracted by the job.
 */
async function restoreBackupArchiveRequest(json: OperationRequestBody): Promise<Record<string, unknown>> {
	const request = json as any;
	const refuse = (message: string) => {
		discardPayload(request.payload);
		return new ClientError(message);
	};
	if (request.staging_id !== undefined) throw refuse(`'staging_id' is set by the server`);
	if (request.archive_source !== undefined) {
		throw refuse(`'archive_source' is set by the server; name where to pull the archive from as 'source'`);
	}
	if (request.source !== undefined && request.payload !== undefined) {
		throw refuse(`Send the archive either as 'payload' (an upload) or as 'source' (a pull), not both`);
	}
	if (isArchivePull(json)) {
		if (!isMainThread)
			throw new ServerError(`A pull restore is started on the main thread, and this request did not reach it`, 503);
		const { restoreBackupFromSource } = await import('../../dataLayer/restorePull.ts');
		return restoreBackupFromSource({ ...json, operation: terms.OPERATIONS_ENUM.RESTORE_BACKUP }, executeJob);
	}
	const { restoreBackupFromUpload } = await import('../../dataLayer/restoreArchive.ts');
	return restoreBackupFromUpload({ ...json, operation: terms.OPERATIONS_ENUM.RESTORE_BACKUP }, executeJob);
}

// a programmatic caller's open stream is otherwise left holding its descriptor or connection
function discardPayload(payload: any): void {
	if (typeof payload?.destroy === 'function' && !payload.destroyed) payload.destroy();
}

function initializeOperationFunctionMap(): Map<OperationFunctionName, OperationFunctionObject> {
	const opFuncMap = new Map<OperationFunctionName, OperationFunctionObject>();

	opFuncMap.set(terms.OPERATIONS_ENUM.INSERT, new OperationFunctionObject(insert.insert));
	opFuncMap.set(terms.OPERATIONS_ENUM.UPDATE, new OperationFunctionObject(insert.update));
	opFuncMap.set(terms.OPERATIONS_ENUM.UPSERT, new OperationFunctionObject(insert.upsert));
	opFuncMap.set(terms.OPERATIONS_ENUM.PUT, new OperationFunctionObject(insert.put));
	opFuncMap.set(terms.OPERATIONS_ENUM.SEARCH_BY_CONDITIONS, new OperationFunctionObject(search.searchByConditions));
	opFuncMap.set(terms.OPERATIONS_ENUM.SEARCH_BY_HASH, new OperationFunctionObject(search.searchByHash));
	opFuncMap.set(terms.OPERATIONS_ENUM.SEARCH_BY_ID, new OperationFunctionObject(search.searchByHash));
	opFuncMap.set(terms.OPERATIONS_ENUM.SEARCH_BY_VALUE, new OperationFunctionObject(search.searchByValue));
	opFuncMap.set(terms.OPERATIONS_ENUM.SEARCH, new OperationFunctionObject(pSearchSearch));
	opFuncMap.set(terms.OPERATIONS_ENUM.SQL, new OperationFunctionObject(evaluateSQL));
	opFuncMap.set(terms.OPERATIONS_ENUM.CSV_DATA_LOAD, new OperationFunctionObject(executeJob, bulkLoad.csvDataLoad));
	opFuncMap.set(terms.OPERATIONS_ENUM.CSV_FILE_LOAD, new OperationFunctionObject(executeJob, bulkLoad.csvFileLoad));
	opFuncMap.set(terms.OPERATIONS_ENUM.CSV_URL_LOAD, new OperationFunctionObject(executeJob, bulkLoad.csvURLLoad));
	opFuncMap.set(terms.OPERATIONS_ENUM.IMPORT_FROM_S3, new OperationFunctionObject(executeJob, bulkLoad.importFromS3));
	opFuncMap.set(terms.OPERATIONS_ENUM.CREATE_SCHEMA, new OperationFunctionObject(schema.createSchema));
	opFuncMap.set(terms.OPERATIONS_ENUM.CREATE_DATABASE, new OperationFunctionObject(schema.createSchema));
	opFuncMap.set(terms.OPERATIONS_ENUM.CREATE_TABLE, new OperationFunctionObject(schema.createTable));
	opFuncMap.set(terms.OPERATIONS_ENUM.CREATE_ATTRIBUTE, new OperationFunctionObject(schema.createAttribute));
	opFuncMap.set(terms.OPERATIONS_ENUM.DROP_SCHEMA, new OperationFunctionObject(schema.dropSchema));
	opFuncMap.set(terms.OPERATIONS_ENUM.DROP_DATABASE, new OperationFunctionObject(schema.dropSchema));
	opFuncMap.set(terms.OPERATIONS_ENUM.DROP_TABLE, new OperationFunctionObject(schema.dropTable));
	opFuncMap.set(terms.OPERATIONS_ENUM.DROP_ATTRIBUTE, new OperationFunctionObject(schema.dropAttribute));
	opFuncMap.set(terms.OPERATIONS_ENUM.DESCRIBE_SCHEMA, new OperationFunctionObject(schemaDescribe.describeSchema));
	opFuncMap.set(terms.OPERATIONS_ENUM.DESCRIBE_DATABASE, new OperationFunctionObject(schemaDescribe.describeSchema));
	opFuncMap.set(terms.OPERATIONS_ENUM.DESCRIBE_TABLE, new OperationFunctionObject(schemaDescribe.describeTable));
	opFuncMap.set(terms.OPERATIONS_ENUM.DESCRIBE_ALL, new OperationFunctionObject(schemaDescribe.describeAll));
	opFuncMap.set(terms.OPERATIONS_ENUM.DELETE, new OperationFunctionObject(delete_.deleteRecord));
	opFuncMap.set(terms.OPERATIONS_ENUM.ADD_USER, new OperationFunctionObject(user.addUser));
	opFuncMap.set(terms.OPERATIONS_ENUM.ALTER_USER, new OperationFunctionObject(user.alterUser));
	opFuncMap.set(terms.OPERATIONS_ENUM.DROP_USER, new OperationFunctionObject(user.dropUser));
	opFuncMap.set(terms.OPERATIONS_ENUM.LIST_USERS, new OperationFunctionObject(user.listUsersExternal));
	opFuncMap.set(terms.OPERATIONS_ENUM.LIST_ROLES, new OperationFunctionObject(role.listRoles));
	opFuncMap.set(terms.OPERATIONS_ENUM.ADD_ROLE, new OperationFunctionObject(role.addRole));
	opFuncMap.set(terms.OPERATIONS_ENUM.ALTER_ROLE, new OperationFunctionObject(role.alterRole));
	opFuncMap.set(terms.OPERATIONS_ENUM.DROP_ROLE, new OperationFunctionObject(role.dropRole));
	opFuncMap.set(terms.OPERATIONS_ENUM.USER_INFO, new OperationFunctionObject(user.userInfo));
	opFuncMap.set(terms.OPERATIONS_ENUM.READ_LOG, new OperationFunctionObject(readLog));
	opFuncMap.set(terms.OPERATIONS_ENUM.SET_CONFIGURATION, new OperationFunctionObject(configUtils.setConfiguration));
	opFuncMap.set(terms.OPERATIONS_ENUM.EXPORT_TO_S3, new OperationFunctionObject(executeJob, export_.export_to_s3));

	opFuncMap.set(
		terms.OPERATIONS_ENUM.DELETE_FILES_BEFORE,
		new OperationFunctionObject(executeJob, delete_.deleteFilesBefore)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.DELETE_RECORDS_BEFORE,
		new OperationFunctionObject(executeJob, delete_.deleteFilesBefore)
	);
	opFuncMap.set(terms.OPERATIONS_ENUM.EXPORT_LOCAL, new OperationFunctionObject(executeJob, export_.export_local));
	opFuncMap.set(
		terms.OPERATIONS_ENUM.SEARCH_JOBS_BY_START_DATE,
		new OperationFunctionObject(jobs.handleGetJobsByStartDate)
	);
	opFuncMap.set(terms.OPERATIONS_ENUM.GET_JOB, new OperationFunctionObject(jobs.handleGetJob));
	opFuncMap.set(
		terms.OPERATIONS_ENUM.REGISTRATION_INFO,
		new OperationFunctionObject(regDeprecated.getRegistrationInfo)
	);
	opFuncMap.set(terms.OPERATIONS_ENUM.RESTART, new OperationFunctionObject(restart.restart));
	opFuncMap.set(terms.OPERATIONS_ENUM.RESTART_SERVICE, new OperationFunctionObject(executeJob, restart.restartService));
	opFuncMap.set(terms.OPERATIONS_ENUM.CATCHUP, new OperationFunctionObject(catchup));
	opFuncMap.set(terms.OPERATIONS_ENUM.SYSTEM_INFORMATION, new OperationFunctionObject(systemInformation));
	opFuncMap.set(
		terms.OPERATIONS_ENUM.DELETE_AUDIT_LOGS_BEFORE,
		new OperationFunctionObject(executeJob, delete_.deleteAuditLogsBefore)
	);
	opFuncMap.set(terms.OPERATIONS_ENUM.READ_AUDIT_LOG, new OperationFunctionObject(readAuditLog));
	opFuncMap.set(
		terms.OPERATIONS_ENUM.CREATE_AUTHENTICATION_TOKENS,
		new OperationFunctionObject(tokenAuthentication.createTokens)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.REFRESH_OPERATION_TOKEN,
		new OperationFunctionObject(tokenAuthentication.refreshOperationToken)
	);
	opFuncMap.set(terms.OPERATIONS_ENUM.LOGIN, new OperationFunctionObject(auth.login));
	opFuncMap.set(terms.OPERATIONS_ENUM.LOGOUT, new OperationFunctionObject(auth.logout));

	opFuncMap.set(terms.OPERATIONS_ENUM.GET_CONFIGURATION, new OperationFunctionObject(configUtils.getConfiguration));
	opFuncMap.set(terms.OPERATIONS_ENUM.GET_STUDIO_CONFIGURATION, new OperationFunctionObject(getStudioConfiguration));
	opFuncMap.set(
		terms.OPERATIONS_ENUM.CUSTOM_FUNCTIONS_STATUS,
		new OperationFunctionObject(customFunctionOperations.customFunctionsStatus)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.GET_CUSTOM_FUNCTIONS,
		new OperationFunctionObject(customFunctionOperations.getCustomFunctions)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.GET_COMPONENT_FILE,
		new OperationFunctionObject(customFunctionOperations.getComponentFile)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.GET_COMPONENTS,
		new OperationFunctionObject(customFunctionOperations.getComponents)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.SET_COMPONENT_FILE,
		new OperationFunctionObject(customFunctionOperations.setComponentFile)
	);
	opFuncMap.set(terms.OPERATIONS_ENUM.GET_ENV_KEYS, new OperationFunctionObject(customFunctionOperations.getEnvKeys));
	opFuncMap.set(terms.OPERATIONS_ENUM.SET_ENV_VALUE, new OperationFunctionObject(customFunctionOperations.setEnvValue));
	opFuncMap.set(
		terms.OPERATIONS_ENUM.DELETE_ENV_VALUE,
		new OperationFunctionObject(customFunctionOperations.deleteEnvValue)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.DROP_COMPONENT,
		new OperationFunctionObject(customFunctionOperations.dropComponent)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.GET_CUSTOM_FUNCTION,
		new OperationFunctionObject(customFunctionOperations.getCustomFunction)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.SET_CUSTOM_FUNCTION,
		new OperationFunctionObject(customFunctionOperations.setCustomFunction)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.DROP_CUSTOM_FUNCTION,
		new OperationFunctionObject(customFunctionOperations.dropCustomFunction)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.ADD_CUSTOM_FUNCTION_PROJECT,
		new OperationFunctionObject(customFunctionOperations.addComponent)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.ADD_COMPONENT,
		new OperationFunctionObject(customFunctionOperations.addComponent)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.DROP_CUSTOM_FUNCTION_PROJECT,
		new OperationFunctionObject(customFunctionOperations.dropCustomFunctionProject)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.PACKAGE_CUSTOM_FUNCTION_PROJECT,
		new OperationFunctionObject(customFunctionOperations.packageComponent)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.PACKAGE_COMPONENT,
		new OperationFunctionObject(customFunctionOperations.packageComponent)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.DEPLOY_CUSTOM_FUNCTION_PROJECT,
		new OperationFunctionObject(customFunctionOperations.deployComponent)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.DEPLOY_COMPONENT,
		new OperationFunctionObject(customFunctionOperations.deployComponent)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.LIST_DEPLOYMENTS,
		new OperationFunctionObject(deploymentOperations.handleListDeployments)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.GET_DEPLOYMENT,
		new OperationFunctionObject(deploymentOperations.handleGetDeployment)
	);
	opFuncMap.set(terms.OPERATIONS_ENUM.LIST_RELEASES, new OperationFunctionObject(releaseOperations.handleListReleases));
	opFuncMap.set(
		terms.OPERATIONS_ENUM.GET_DEPLOYMENT_PAYLOAD,
		new OperationFunctionObject(deploymentOperations.handleGetDeploymentPayload)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.DELETE_DEPLOYMENT_PAYLOAD,
		new OperationFunctionObject(deploymentOperations.handleDeleteDeploymentPayload)
	);
	opFuncMap.set(terms.OPERATIONS_ENUM.SET_SECRET, new OperationFunctionObject(secretOperations.setSecret));
	opFuncMap.set(terms.OPERATIONS_ENUM.GRANT_SECRET, new OperationFunctionObject(secretOperations.grantSecret));
	opFuncMap.set(terms.OPERATIONS_ENUM.REVOKE_SECRET, new OperationFunctionObject(secretOperations.revokeSecret));
	opFuncMap.set(terms.OPERATIONS_ENUM.LIST_SECRETS, new OperationFunctionObject(secretOperations.listSecrets));
	opFuncMap.set(terms.OPERATIONS_ENUM.DELETE_SECRET, new OperationFunctionObject(secretOperations.deleteSecret));
	opFuncMap.set(
		terms.OPERATIONS_ENUM.GET_SECRETS_PUBLIC_KEY,
		new OperationFunctionObject(secretOperations.getSecretsPublicKey)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.ENCRYPTED_OPERATION,
		new OperationFunctionObject(encryptedOperation.encryptedOperation)
	);
	opFuncMap.set(terms.OPERATIONS_ENUM.ADD_OIDC_TRUST, new OperationFunctionObject(trustPolicyOperations.addOidcTrust));
	opFuncMap.set(
		terms.OPERATIONS_ENUM.LIST_OIDC_TRUST,
		new OperationFunctionObject(trustPolicyOperations.listOidcTrust)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.DROP_OIDC_TRUST,
		new OperationFunctionObject(trustPolicyOperations.dropOidcTrust)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.ADD_IDENTITY_PROVIDER,
		new OperationFunctionObject(identityProviderOperations.addIdentityProvider)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.LIST_IDENTITY_PROVIDERS,
		new OperationFunctionObject(identityProviderOperations.listIdentityProviders)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.DROP_IDENTITY_PROVIDER,
		new OperationFunctionObject(identityProviderOperations.dropIdentityProvider)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.EXCHANGE_OIDC_TOKEN,
		new OperationFunctionObject(tokenExchange.exchangeOidcToken)
	);
	opFuncMap.set(terms.OPERATIONS_ENUM.ENABLE_PREVIEWS, new OperationFunctionObject(previewOperations.enablePreviews));
	opFuncMap.set(terms.OPERATIONS_ENUM.DISABLE_PREVIEWS, new OperationFunctionObject(previewOperations.disablePreviews));
	opFuncMap.set(
		terms.OPERATIONS_ENUM.FENCE_PREVIEW_RELEASES,
		new OperationFunctionObject(previewOperations.fencePreviewReleases)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.GET_PREVIEW_POLICY,
		new OperationFunctionObject(previewOperations.getPreviewPolicy)
	);
	opFuncMap.set(terms.OPERATIONS_ENUM.SET_NETWORK_ACCESS, new OperationFunctionObject(networkAccess.setNetworkAccess));
	opFuncMap.set(terms.OPERATIONS_ENUM.GET_NETWORK_ACCESS, new OperationFunctionObject(networkAccess.getNetworkAccess));
	opFuncMap.set(
		terms.OPERATIONS_ENUM.READ_TRANSACTION_LOG,
		new OperationFunctionObject(transactionLog.readTransactionLog)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.DELETE_TRANSACTION_LOGS_BEFORE,
		new OperationFunctionObject(executeJob, transactionLog.deleteTransactionLogsBefore)
	);
	opFuncMap.set(terms.OPERATIONS_ENUM.INSTALL_NODE_MODULES, new OperationFunctionObject(npmUtilities.installModules));
	opFuncMap.set(terms.OPERATIONS_ENUM.GET_BACKUP, new OperationFunctionObject(schema.getBackup));
	opFuncMap.set(
		terms.OPERATIONS_ENUM.CREATE_BACKUP,
		new OperationFunctionObject(executeJob, rocksdbBackup.createBackup)
	);
	opFuncMap.set(terms.OPERATIONS_ENUM.LIST_BACKUPS, new OperationFunctionObject(rocksdbBackup.listBackups));
	opFuncMap.set(
		terms.OPERATIONS_ENUM.VERIFY_BACKUP,
		new OperationFunctionObject(executeJob, rocksdbBackup.verifyBackup)
	);
	opFuncMap.set(terms.OPERATIONS_ENUM.DELETE_BACKUP, new OperationFunctionObject(rocksdbBackup.deleteBackup));
	opFuncMap.set(terms.OPERATIONS_ENUM.PURGE_BACKUPS, new OperationFunctionObject(rocksdbBackup.purgeBackups));
	opFuncMap.set(
		terms.OPERATIONS_ENUM.RESTORE_BACKUP,
		new OperationFunctionObject(restoreBackupRequest, rocksdbBackup.restoreBackup)
	);
	opFuncMap.set(
		terms.OPERATIONS_ENUM.RESTORE_BACKUP_ARCHIVE,
		new OperationFunctionObject(restoreBackupArchiveRequest, rocksdbBackup.restoreBackup)
	);
	opFuncMap.set(terms.OPERATIONS_ENUM.CLEANUP_ORPHAN_BLOBS, new OperationFunctionObject(schema.cleanupOrphanBlobs));

	opFuncMap.set(terms.OPERATIONS_ENUM.GET_ANALYTICS, new OperationFunctionObject(analytics.getOp));
	opFuncMap.set(terms.OPERATIONS_ENUM.LIST_METRICS, new OperationFunctionObject(analytics.listMetricsOp));
	opFuncMap.set(terms.OPERATIONS_ENUM.DESCRIBE_METRIC, new OperationFunctionObject(analytics.describeMetricOp));

	// set status operations
	opFuncMap.set(terms.OPERATIONS_ENUM.GET_STATUS, new OperationFunctionObject(status.get));
	opFuncMap.set(terms.OPERATIONS_ENUM.SET_STATUS, new OperationFunctionObject(status.set));
	opFuncMap.set(terms.OPERATIONS_ENUM.CLEAR_STATUS, new OperationFunctionObject(status.clear));
	opFuncMap.set(terms.OPERATIONS_ENUM.ACTIVATE_FEATURES, new OperationFunctionObject(activateFeatures));

	return opFuncMap;
}

server.operation = operation;
server.registerOperation = registerOperation;
