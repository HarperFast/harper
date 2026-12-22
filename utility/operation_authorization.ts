import { loadRuntimeModule } from './packageUtils.js';
/**
 * This module is used before a SQL or NoSQL operation is performed in order to ensure the user's assigned role
 * has the permissions and lack of restrictions needed to process the operation.  Only verifyPerms and verifyPermsAST
 * should be outward facing functions.
 *
 * verifyPerms() should be used to check permissions for NoSQL calls.  verifyPermsAST() should be used to check permissions
 * for SQL calls.
 *
 * The requiredPermissions member contains the permissions needed for each operation.  Any new operations added to
 * Harper need to have operations specified in here or they will never pass the permissions checks.
 * */
import * as write from '../dataLayer/insert.ts';
import { HDB_ERROR_MSGS, HTTP_STATUS_CODES } from './errors/commonErrors.ts';
import * as search from '../dataLayer/search.ts';
import * as schema from '../dataLayer/schema.ts';
import * as schemaDescribe from '../dataLayer/schemaDescribe.ts';
import * as delete_ from '../dataLayer/delete.ts';
import { invalidateRecords } from '../resources/invalidateOperation.ts';
import readAuditLog from '../dataLayer/readAuditLog.ts';
import getBackup from '../dataLayer/getBackup.ts';
import * as rocksdbBackup from '../dataLayer/rocksdbBackup.ts';
import * as user from '../security/user.ts';
import * as role from '../security/role.ts';
import harperLogger from '../utility/logging/harper_logger.ts';
import readLog from '../utility/logging/readLog.ts';
import * as commonUtils from './common_utils.ts';
import * as restart from '../bin/restart.ts';
import * as terms from './hdbTerms.ts';
import {
	expandOperationsPerms,
	registerGrantableOperation,
	unregisterGrantableOperation,
} from './operationPermissions.ts';
import * as permsTranslator from '../security/permissionsTranslator.ts';
import { systemInformation } from '../utility/environment/systemInformation.ts';
import * as tokenAuthentication from '../security/tokenAuthentication.ts';
import * as auth from '../security/auth.ts';
import * as configUtils from '../config/configUtils.ts';
import { getStudioConfiguration } from '../config/studioConfiguration.ts';
import * as functionsOperations from '../components/operations.ts';
import * as transactionLog from '../utility/logging/transactionLog.ts';
import * as npmUtilities from './npmUtilities.ts';
import * as analytics from '../resources/analytics/read.ts';
import * as status from '../server/status/index.ts';
import { FULL_TEXT_COMPARATORS } from '../resources/indexes/fullTextQueryProtocol.ts';
import PermissionResponseObject from '../security/data_objects/PermissionResponseObject.ts';
import {
	COMPONENT_GRANT_OPERATIONS,
	componentGrantOf,
	grantCoversComponent,
	type ComponentGrant,
} from '../security/componentGrant.ts';
import { canonicalProjectName, projectNameFromPackage } from './componentNames.ts';
import { getDatabases } from '../resources/databases.ts';
import type { ReadDenial } from '../resources/Table.ts';
import { handleHDBError, hdbErrors } from '../utility/errors/hdbError.ts';

import * as regDeprecated from '../resources/registrationDeprecated.ts';
import * as deploymentOperations from '../components/deploymentOperations.ts';
import * as releaseOperations from '../components/releaseOperations.ts';
import * as secretOperations from '../components/secretOperations.ts';
import * as encryptedOperation from '../components/encryptedOperation.ts';
import * as trustPolicyOperations from '../security/authn/oidc/trustPolicyOperations.ts';
import * as identityProviderOperations from '../security/authn/jwtProviders/providerOperations.ts';
import * as networkAccess from '../security/networkAccess.ts';
import * as tokenExchange from '../security/authn/oidc/tokenExchange.ts';
import * as previewOperations from '../components/previewOperations.ts';

const requiredPermissions = new Map();
const DELETE_PERM = 'delete';
const INSERT_PERM = 'insert';
const READ_PERM = 'read';
const UPDATE_PERM = 'update';
const DESCRIBE_PERM = 'describe';

const DESCRIBE_SCHEMA_KEY = schemaDescribe.describeSchema.name;
const DESCRIBE_TABLE_KEY = schemaDescribe.describeTable.name;
const FORBIDDEN_SYSTEM_OPS_ENUM = {
	delete: true,
	deleteRecord: true,
	update: true,
	updateData: true,
	dropAttribute: true,
	dropTable: true,
	dropSchema: true,
	upsert: true,
	upsertData: true,
};

const ALLOWED_SYS_OPS = {
	insert: true,
	delete: true,
	deleteRecord: true,
	update: true,
	updateData: true,
	upsert: true,
	upsertData: true,
};

const CATCHUP = 'catchup';
const HANDLE_GET_JOB = 'handleGetJob';
const HANDLE_GET_JOB_BY_START_DATE = 'handleGetJobsByStartDate';
const BULK_OPS = {
	CSV_DATA_LOAD: 'csvDataLoad',
	CSV_URL_LOAD: 'csvURLLoad',
	CSV_FILE_LOAD: 'csvFileLoad',
	IMPORT_FROM_S3: 'importFromS3',
};
/** The same set, precomputed: `isBulkLoadOperation` runs on every operations authorization. */
const BULK_OP_NAMES = new Set(Object.values(BULK_OPS));
const FULL_TEXT_COMPARATOR_SET = new Set<string>(FULL_TEXT_COMPARATORS);
const SEARCH_OPS = new Set([search.searchByConditions.name, search.searchByHash.name, search.searchByValue.name]);

const STRUCTURE_USER_OPS = [
	schema.createTable.name,
	schema.createAttribute.name,
	schema.dropTable.name,
	schema.dropAttribute.name,
];

const DATA_EXPORT = {
	EXPORT_TO_S3: 'export_to_s3',
	EXPORT_LOCAL: 'export_local',
};

class permission {
	requires_su: boolean;
	perms: string[];
	api_name: string | null;
	/**
	 * `apiName` is the snake_case API operation (from OPERATIONS_ENUM) a role's `operations` allowlist
	 * grants this entry by, or `null` when no allowlist may grant it. Required, so no registration can
	 * leave gate 1 checking a handler name, which no role can list.
	 */
	constructor(requiresSu: boolean, perms: string[], apiName: string | null) {
		this.requires_su = requiresSu;
		this.perms = perms;
		this.api_name = apiName;
	}
}

/**
 * Register an authorization entry for a dynamically-registered operation (via
 * server.registerOperation), so it flows through verifyPerms and the role `operations`
 * allowlist exactly like a built-in op — instead of hand-rolling an inline super_user check.
 * Keyed by the snake_case API operation name (which registerOperation also forces onto the
 * handler's `.name`, the key verifyPerms looks up). SU-only by default.
 */
export function registerOperationPermission(
	apiName: string,
	{ requiresSu = false, perms = [] }: { requiresSu?: boolean; perms?: string[] } = {}
) {
	requiredPermissions.set(apiName, new permission(requiresSu, perms, apiName));
	// Also make the op grantable in a role's `operations` allowlist (validateOperations), so a
	// declared permission can be both enforced AND granted — not just enforced.
	registerGrantableOperation(apiName);
}

/**
 * Remove an authorization entry registered via registerOperationPermission (both the verifyPerms
 * entry and the grantable-op mark). Mirrors registerOperationPermission; primarily for tests that
 * register throwaway ops and must not leak them into the process-global registries.
 */
export function unregisterOperationPermission(apiName: string) {
	requiredPermissions.delete(apiName);
	unregisterGrantableOperation(apiName);
}

requiredPermissions.set(write.insert.name, new permission(false, [INSERT_PERM], terms.OPERATIONS_ENUM.INSERT));
requiredPermissions.set(write.update.name, new permission(false, [UPDATE_PERM], terms.OPERATIONS_ENUM.UPDATE));
requiredPermissions.set(
	write.upsert.name,
	new permission(false, [INSERT_PERM, UPDATE_PERM], terms.OPERATIONS_ENUM.UPSERT)
);
// Same grants as `upsert`, and the same as REST `PUT` enforces: creating needs insert, replacing an
// existing record needs update. A full replace can DROP attributes, which is why the
// attribute-scoped denial below applies to it.
requiredPermissions.set(write.put.name, new permission(false, [INSERT_PERM, UPDATE_PERM], terms.OPERATIONS_ENUM.PUT));
requiredPermissions.set(
	search.searchByConditions.name,
	new permission(false, [READ_PERM], terms.OPERATIONS_ENUM.SEARCH_BY_CONDITIONS)
);
requiredPermissions.set(
	search.searchByHash.name,
	new permission(false, [READ_PERM], terms.OPERATIONS_ENUM.SEARCH_BY_HASH)
);
requiredPermissions.set(
	search.searchByValue.name,
	new permission(false, [READ_PERM], terms.OPERATIONS_ENUM.SEARCH_BY_VALUE)
);
requiredPermissions.set(search.search.name, new permission(false, [READ_PERM], terms.OPERATIONS_ENUM.SEARCH));
requiredPermissions.set(schema.createSchema.name, new permission(true, [], terms.OPERATIONS_ENUM.CREATE_DATABASE));
requiredPermissions.set(schema.createTable.name, new permission(true, [], terms.OPERATIONS_ENUM.CREATE_TABLE));
requiredPermissions.set(
	schema.createAttribute.name,
	new permission(false, [INSERT_PERM], terms.OPERATIONS_ENUM.CREATE_ATTRIBUTE)
);
requiredPermissions.set(schema.dropSchema.name, new permission(true, [], terms.OPERATIONS_ENUM.DROP_DATABASE));
requiredPermissions.set(schema.dropTable.name, new permission(true, [], terms.OPERATIONS_ENUM.DROP_TABLE));
requiredPermissions.set(schema.dropAttribute.name, new permission(true, [], terms.OPERATIONS_ENUM.DROP_ATTRIBUTE));
requiredPermissions.set(
	schemaDescribe.describeSchema.name,
	new permission(false, [READ_PERM], terms.OPERATIONS_ENUM.DESCRIBE_SCHEMA)
);
requiredPermissions.set(
	schemaDescribe.describeTable.name,
	new permission(false, [READ_PERM], terms.OPERATIONS_ENUM.DESCRIBE_TABLE)
);
requiredPermissions.set(delete_.deleteRecord.name, new permission(false, [DELETE_PERM], terms.OPERATIONS_ENUM.DELETE));
// update: a refresh writes the reloaded record, and `Resource.invalidate` dispatches as an update; read: the
// result reports which ids the cache holds
requiredPermissions.set(
	invalidateRecords.name,
	new permission(false, [READ_PERM, UPDATE_PERM], terms.OPERATIONS_ENUM.INVALIDATE)
);
requiredPermissions.set(user.addUser.name, new permission(true, [], terms.OPERATIONS_ENUM.ADD_USER));
requiredPermissions.set(user.alterUser.name, new permission(true, [], terms.OPERATIONS_ENUM.ALTER_USER));
requiredPermissions.set(user.dropUser.name, new permission(true, [], terms.OPERATIONS_ENUM.DROP_USER));
requiredPermissions.set(user.listUsersExternal.name, new permission(true, [], terms.OPERATIONS_ENUM.LIST_USERS));
requiredPermissions.set(role.listRoles.name, new permission(true, [], terms.OPERATIONS_ENUM.LIST_ROLES));
requiredPermissions.set(role.addRole.name, new permission(true, [], terms.OPERATIONS_ENUM.ADD_ROLE));
requiredPermissions.set(role.alterRole.name, new permission(true, [], terms.OPERATIONS_ENUM.ALTER_ROLE));
requiredPermissions.set(role.dropRole.name, new permission(true, [], terms.OPERATIONS_ENUM.DROP_ROLE));
requiredPermissions.set(readLog.name, new permission(true, [], terms.OPERATIONS_ENUM.READ_LOG));
requiredPermissions.set(
	configUtils.setConfiguration.name,
	new permission(true, [], terms.OPERATIONS_ENUM.SET_CONFIGURATION)
);
requiredPermissions.set(
	delete_.deleteFilesBefore.name,
	new permission(true, [], terms.OPERATIONS_ENUM.DELETE_FILES_BEFORE)
);
requiredPermissions.set(
	delete_.deleteAuditLogsBefore.name,
	new permission(true, [], terms.OPERATIONS_ENUM.DELETE_AUDIT_LOGS_BEFORE)
);
requiredPermissions.set(restart.restart.name, new permission(true, [], terms.OPERATIONS_ENUM.RESTART));
requiredPermissions.set(restart.restartService.name, new permission(true, [], terms.OPERATIONS_ENUM.RESTART_SERVICE));
requiredPermissions.set(readAuditLog.name, new permission(true, [], terms.OPERATIONS_ENUM.READ_AUDIT_LOG));
// No allowlist may grant it: gate 2 would return before this READ check, and the dispatched handler
// copies a whole database, `system` included.
requiredPermissions.set(getBackup.name, new permission(true, [READ_PERM], null));
requiredPermissions.set(
	rocksdbBackup.createBackup.name,
	new permission(true, [READ_PERM], terms.OPERATIONS_ENUM.CREATE_BACKUP)
);
requiredPermissions.set(
	rocksdbBackup.listBackups.name,
	new permission(true, [READ_PERM], terms.OPERATIONS_ENUM.LIST_BACKUPS)
);
requiredPermissions.set(
	rocksdbBackup.verifyBackup.name,
	new permission(true, [READ_PERM], terms.OPERATIONS_ENUM.VERIFY_BACKUP)
);
requiredPermissions.set(
	rocksdbBackup.deleteBackup.name,
	new permission(true, [READ_PERM], terms.OPERATIONS_ENUM.DELETE_BACKUP)
);
requiredPermissions.set(
	rocksdbBackup.purgeBackups.name,
	new permission(true, [READ_PERM], terms.OPERATIONS_ENUM.PURGE_BACKUPS)
);
requiredPermissions.set(
	rocksdbBackup.restoreBackup.name,
	new permission(true, [READ_PERM], terms.OPERATIONS_ENUM.RESTORE_BACKUP)
);
requiredPermissions.set(
	schema.cleanupOrphanBlobs.name,
	new permission(true, [], terms.OPERATIONS_ENUM.CLEANUP_ORPHAN_BLOBS)
);
requiredPermissions.set(systemInformation.name, new permission(true, [], terms.OPERATIONS_ENUM.SYSTEM_INFORMATION));
requiredPermissions.set(
	configUtils.getConfiguration.name,
	new permission(true, [], terms.OPERATIONS_ENUM.GET_CONFIGURATION)
);
// No allowlist may grant it: it reads the same records as read_audit_log without that operation's
// system.hdb_secret guard, and those records carry secret envelopes.
requiredPermissions.set(transactionLog.readTransactionLog.name, new permission(true, [], null));
requiredPermissions.set(
	transactionLog.deleteTransactionLogsBefore.name,
	new permission(true, [], terms.OPERATIONS_ENUM.DELETE_TRANSACTION_LOGS_BEFORE)
);
requiredPermissions.set(
	npmUtilities.installModules.name,
	new permission(true, [], terms.OPERATIONS_ENUM.INSTALL_NODE_MODULES)
);
requiredPermissions.set(analytics.getOp.name, new permission(false, [READ_PERM], terms.OPERATIONS_ENUM.GET_ANALYTICS));
requiredPermissions.set(
	analytics.listMetricsOp.name,
	new permission(false, [READ_PERM], terms.OPERATIONS_ENUM.LIST_METRICS)
);
requiredPermissions.set(
	analytics.describeMetricOp.name,
	new permission(false, [READ_PERM], terms.OPERATIONS_ENUM.DESCRIBE_METRIC)
);
requiredPermissions.set(status.clear.name, new permission(true, [], terms.OPERATIONS_ENUM.CLEAR_STATUS));
requiredPermissions.set(status.get.name, new permission(true, [], terms.OPERATIONS_ENUM.GET_STATUS));
requiredPermissions.set(status.set.name, new permission(true, [], terms.OPERATIONS_ENUM.SET_STATUS));

//this operation must be available to all users so they can create authentication tokens and login
requiredPermissions.set(
	tokenAuthentication.createTokens.name,
	new permission(false, [], terms.OPERATIONS_ENUM.CREATE_AUTHENTICATION_TOKENS)
);
requiredPermissions.set(
	tokenAuthentication.refreshOperationToken.name,
	new permission(false, [], terms.OPERATIONS_ENUM.REFRESH_OPERATION_TOKEN)
);
requiredPermissions.set(auth.login.name, new permission(false, [], terms.OPERATIONS_ENUM.LOGIN));
requiredPermissions.set(auth.logout.name, new permission(false, [], terms.OPERATIONS_ENUM.LOGOUT));

//Operations specific to HDB Functions
requiredPermissions.set(
	functionsOperations.customFunctionsStatus.name,
	new permission(true, [], terms.OPERATIONS_ENUM.CUSTOM_FUNCTIONS_STATUS)
);
requiredPermissions.set(
	functionsOperations.getCustomFunctions.name,
	new permission(true, [], terms.OPERATIONS_ENUM.GET_CUSTOM_FUNCTIONS)
);
requiredPermissions.set(
	functionsOperations.getComponents.name,
	new permission(true, [], terms.OPERATIONS_ENUM.GET_COMPONENTS)
);
requiredPermissions.set(
	functionsOperations.getComponentFile.name,
	new permission(true, [], terms.OPERATIONS_ENUM.GET_COMPONENT_FILE)
);
requiredPermissions.set(
	functionsOperations.setComponentFile.name,
	new permission(true, [], terms.OPERATIONS_ENUM.SET_COMPONENT_FILE)
);
requiredPermissions.set(
	functionsOperations.getEnvKeys.name,
	new permission(true, [], terms.OPERATIONS_ENUM.GET_ENV_KEYS)
);
requiredPermissions.set(
	functionsOperations.setEnvValue.name,
	new permission(true, [], terms.OPERATIONS_ENUM.SET_ENV_VALUE)
);
requiredPermissions.set(
	functionsOperations.deleteEnvValue.name,
	new permission(true, [], terms.OPERATIONS_ENUM.DELETE_ENV_VALUE)
);
requiredPermissions.set(
	functionsOperations.dropComponent.name,
	new permission(true, [], terms.OPERATIONS_ENUM.DROP_COMPONENT)
);
requiredPermissions.set(
	functionsOperations.getCustomFunction.name,
	new permission(true, [], terms.OPERATIONS_ENUM.GET_CUSTOM_FUNCTION)
);
requiredPermissions.set(
	functionsOperations.setCustomFunction.name,
	new permission(true, [], terms.OPERATIONS_ENUM.SET_CUSTOM_FUNCTION)
);
requiredPermissions.set(
	functionsOperations.dropCustomFunction.name,
	new permission(true, [], terms.OPERATIONS_ENUM.DROP_CUSTOM_FUNCTION)
);
requiredPermissions.set(
	functionsOperations.addComponent.name,
	new permission(true, [], terms.OPERATIONS_ENUM.ADD_COMPONENT)
);
requiredPermissions.set(
	functionsOperations.dropCustomFunctionProject.name,
	new permission(true, [], terms.OPERATIONS_ENUM.DROP_CUSTOM_FUNCTION_PROJECT)
);
requiredPermissions.set(
	functionsOperations.packageComponent.name,
	new permission(true, [], terms.OPERATIONS_ENUM.PACKAGE_COMPONENT)
);
requiredPermissions.set(
	functionsOperations.deployComponent.name,
	new permission(true, [], terms.OPERATIONS_ENUM.DEPLOY_COMPONENT)
);
requiredPermissions.set(
	deploymentOperations.handleListDeployments.name,
	new permission(true, [], terms.OPERATIONS_ENUM.LIST_DEPLOYMENTS)
);
requiredPermissions.set(
	deploymentOperations.handleGetDeployment.name,
	new permission(true, [], terms.OPERATIONS_ENUM.GET_DEPLOYMENT)
);
requiredPermissions.set(
	releaseOperations.handleListReleases.name,
	new permission(true, [], terms.OPERATIONS_ENUM.LIST_RELEASES)
);
// get_deployment_payload streams the full tarball (which can embed secrets), unlike
// get_deployment/list_deployments (metadata only), so it ALSO enforces super_user directly in
// the handler — it cannot be delegated through a role's `operations` allowlist (gate-2 bypass
// below), matching the secrets-store ops.
requiredPermissions.set(
	deploymentOperations.handleGetDeploymentPayload.name,
	new permission(true, [], terms.OPERATIONS_ENUM.GET_DEPLOYMENT_PAYLOAD)
);
requiredPermissions.set(
	deploymentOperations.handleDeleteDeploymentPayload.name,
	new permission(true, [], terms.OPERATIONS_ENUM.DELETE_DEPLOYMENT_PAYLOAD)
);

// Secrets-store operations. All SU-only by default. A role's `operations` allowlist can grant set_secret,
// delete_secret and get_secrets_public_key (gate-2 bypass below; harper#4613), and their handlers re-check that
// listing. The handlers of the rest enforce super_user directly, so a listing cannot delegate them.
requiredPermissions.set(secretOperations.setSecret.name, new permission(true, [], terms.OPERATIONS_ENUM.SET_SECRET));
requiredPermissions.set(
	secretOperations.grantSecret.name,
	new permission(true, [], terms.OPERATIONS_ENUM.GRANT_SECRET)
);
requiredPermissions.set(
	secretOperations.revokeSecret.name,
	new permission(true, [], terms.OPERATIONS_ENUM.REVOKE_SECRET)
);
requiredPermissions.set(
	secretOperations.listSecrets.name,
	new permission(true, [], terms.OPERATIONS_ENUM.LIST_SECRETS)
);
requiredPermissions.set(
	secretOperations.deleteSecret.name,
	new permission(true, [], terms.OPERATIONS_ENUM.DELETE_SECRET)
);
requiredPermissions.set(
	secretOperations.getSecretsPublicKey.name,
	new permission(true, [], terms.OPERATIONS_ENUM.GET_SECRETS_PUBLIC_KEY)
);
// A transport, not an action: open to any principal, and the sealed inner operation is authorized
// again under its own name. A role allowlist or scoped token must list both.
requiredPermissions.set(
	encryptedOperation.encryptedOperation.name,
	new permission(false, [], terms.OPERATIONS_ENUM.ENCRYPTED_OPERATION)
);

// OIDC trust policies (#2171). A policy lets an external CI run authenticate as a Harper user, so
// these are SU-only; the handlers ALSO enforce super_user directly so they cannot be delegated
// through a role's `operations` allowlist (gate-2 bypass below).
requiredPermissions.set(
	trustPolicyOperations.addOidcTrust.name,
	new permission(true, [], terms.OPERATIONS_ENUM.ADD_OIDC_TRUST)
);
requiredPermissions.set(
	trustPolicyOperations.listOidcTrust.name,
	new permission(true, [], terms.OPERATIONS_ENUM.LIST_OIDC_TRUST)
);
requiredPermissions.set(
	trustPolicyOperations.dropOidcTrust.name,
	new permission(true, [], terms.OPERATIONS_ENUM.DROP_OIDC_TRUST)
);
// Identity providers decide which external tokens become principals and with which role, so they are SU-only
// for the same reason, and their handlers also enforce super_user.
requiredPermissions.set(
	identityProviderOperations.addIdentityProvider.name,
	new permission(true, [], terms.OPERATIONS_ENUM.ADD_IDENTITY_PROVIDER)
);
requiredPermissions.set(
	identityProviderOperations.listIdentityProviders.name,
	new permission(true, [], terms.OPERATIONS_ENUM.LIST_IDENTITY_PROVIDERS)
);
requiredPermissions.set(
	identityProviderOperations.dropIdentityProvider.name,
	new permission(true, [], terms.OPERATIONS_ENUM.DROP_IDENTITY_PROVIDER)
);
// An application's PR-preview identity is a role, a user and trust policies, so enabling or disabling it is SU-only,
// and the handlers ALSO enforce super_user so a role's `operations` allowlist cannot delegate them.
requiredPermissions.set(
	previewOperations.enablePreviews.name,
	new permission(true, [], terms.OPERATIONS_ENUM.ENABLE_PREVIEWS)
);
requiredPermissions.set(
	previewOperations.disablePreviews.name,
	new permission(true, [], terms.OPERATIONS_ENUM.DISABLE_PREVIEWS)
);
requiredPermissions.set(
	previewOperations.fencePreviewReleases.name,
	new permission(true, [], terms.OPERATIONS_ENUM.FENCE_PREVIEW_RELEASES)
);
requiredPermissions.set(
	previewOperations.getPreviewPolicy.name,
	new permission(true, [], terms.OPERATIONS_ENUM.GET_PREVIEW_POLICY)
);
// The exchange is unauthenticated by design — it authenticates its own caller against a trust
// policy, the way create_authentication_tokens does against a password.
requiredPermissions.set(
	tokenExchange.exchangeOidcToken.name,
	new permission(false, [], terms.OPERATIONS_ENUM.EXCHANGE_OIDC_TOKEN)
);
// SU-only, enforced in the handlers too (gate-2 bypass below).
requiredPermissions.set(
	networkAccess.setNetworkAccess.name,
	new permission(true, [], terms.OPERATIONS_ENUM.SET_NETWORK_ACCESS)
);
requiredPermissions.set(
	networkAccess.getNetworkAccess.name,
	new permission(true, [], terms.OPERATIONS_ENUM.GET_NETWORK_ACCESS)
);

//Below are functions that are currently open to all roles
requiredPermissions.set(
	regDeprecated.getRegistrationInfo.name,
	new permission(false, [], terms.OPERATIONS_ENUM.REGISTRATION_INFO)
);
requiredPermissions.set(user.userInfo.name, new permission(false, [], terms.OPERATIONS_ENUM.USER_INFO));
requiredPermissions.set(
	getStudioConfiguration.name,
	new permission(false, [], terms.OPERATIONS_ENUM.GET_STUDIO_CONFIGURATION)
);
//DescribeAll will only return the schema values a user has permissions for
requiredPermissions.set(schemaDescribe.describeAll.name, new permission(false, [], terms.OPERATIONS_ENUM.DESCRIBE_ALL));

//Below function names are hardcoded b/c of circular dependency issues
requiredPermissions.set(HANDLE_GET_JOB, new permission(false, [], terms.OPERATIONS_ENUM.GET_JOB));
requiredPermissions.set(
	HANDLE_GET_JOB_BY_START_DATE,
	new permission(true, [], terms.OPERATIONS_ENUM.SEARCH_JOBS_BY_START_DATE)
);
// No allowlist may grant it: this legacy clustering operation applies writes to any table with no
// table permission check.
requiredPermissions.set(CATCHUP, new permission(true, [], null));
requiredPermissions.set(
	BULK_OPS.CSV_DATA_LOAD,
	new permission(false, [INSERT_PERM, UPDATE_PERM], terms.OPERATIONS_ENUM.CSV_DATA_LOAD)
);
requiredPermissions.set(
	BULK_OPS.CSV_URL_LOAD,
	new permission(false, [INSERT_PERM, UPDATE_PERM], terms.OPERATIONS_ENUM.CSV_URL_LOAD)
);
requiredPermissions.set(
	BULK_OPS.CSV_FILE_LOAD,
	new permission(false, [INSERT_PERM, UPDATE_PERM], terms.OPERATIONS_ENUM.CSV_FILE_LOAD)
);
requiredPermissions.set(
	BULK_OPS.IMPORT_FROM_S3,
	new permission(false, [INSERT_PERM, UPDATE_PERM], terms.OPERATIONS_ENUM.IMPORT_FROM_S3)
);
requiredPermissions.set(DATA_EXPORT.EXPORT_TO_S3, new permission(true, [], terms.OPERATIONS_ENUM.EXPORT_TO_S3));
requiredPermissions.set(DATA_EXPORT.EXPORT_LOCAL, new permission(true, [], terms.OPERATIONS_ENUM.EXPORT_LOCAL));

// SQL operations are distinct from operations above, so we need to store required perms for both.
// These are statement variants inside `sql`, which the allowlist gates by its own name.
requiredPermissions.set(terms.VALID_SQL_OPS_ENUM.DELETE, new permission(false, [DELETE_PERM], null));
requiredPermissions.set(terms.VALID_SQL_OPS_ENUM.SELECT, new permission(false, [READ_PERM], null));
requiredPermissions.set(terms.VALID_SQL_OPS_ENUM.INSERT, new permission(false, [INSERT_PERM], null));
requiredPermissions.set(terms.VALID_SQL_OPS_ENUM.UPDATE, new permission(false, [UPDATE_PERM], null));

/**
 * Verifies permissions and restrictions for a SQL operation based on the user's assigned role.
 * @param ast - The SQL statement in Syntax Tree form.
 * @param userObject - The user and role specification
 * @param operation - The operation specified in the call.
 * @returns {null | PermissionResponseObject} - null if permissions match, errors returned in the PermissionResponseObject
 */
/**
 * Token-scoped narrowing: a minted operation token may carry a subset of what its user's role allows,
 * so one credential can be handed out with less authority than the user has (an OIDC trust policy
 * uses this to scope a single workflow). Returns a denial, or undefined when the scope permits — or
 * when there is no scope, which is every token minted before this existed.
 *
 * Shared by verifyPerms AND verifyPermsAST, and called first in both. Four ways this gets bypassed
 * if it moves or is incomplete:
 *
 * 1. `sql` dispatches to verifyPermsAST, in a branch mutually exclusive with the verifyPerms call
 *    (server/serverHelpers/serverUtilities.ts). A gate in only one of them means a token scoped to
 *    `get_status` can still run arbitrary SQL against whatever its role can reach.
 * 2. Both functions `return null` early for a super_user — the identity that most needs constraining.
 * 3. verifyPerms' `operations` gate 2 also returns null, treating an explicit listing of an SU-only
 *    operation as a deliberate grant.
 * 4. Operations that never reach verifyPerms at all: create_authentication_tokens (NO_AUTH),
 *    refresh_operation_token, and impersonation each PRODUCE a new credential or principal, so the
 *    scope has to be carried forward there too or a scoped token mints an unscoped one. That carry-
 *    forward lives in tokenAuthentication.ts and impersonation.ts, not here.
 *
 * It can only subtract. The scope is deliberately NOT merged into `permission.operations`, because
 * that field is not purely narrowing (see gate 2) — merging into it could widen instead.
 *
 * `apiOperation` MUST be the snake_case API operation the caller actually invoked (`deploy_component`,
 * `sql`, `export_local`, ...) — i.e. `requestJson.operation`, the same namespace the policy's scope is
 * written in. It is emphatically NOT the handler function name: some handlers are shared across
 * operations (`search_by_id`/`search_by_hash`) and their `api_name` names only one of them, so resolving
 * the scope name from the handler conflates aliases. Callers pass the real operation.
 */
function tokenScopeDenial(userObject: any, apiOperation: string) {
	// `!= null`, not `!== undefined`: an unscoped policy stores `operations: null`, and expanding a
	// null would throw rather than fall through to the role.
	const tokenOperations = userObject?.tokenOperations;
	if (tokenOperations == null) return undefined;

	// `instanceof Set`, not just presence: this memo rides on hdb_user, and a job persists that user
	// into hdb_job.request, where msgpackr round-trips a Set back as a plain Array. Trusting the
	// memo's presence would then call .has() on an Array and throw a TypeError out of the auth gate
	// — still fail-closed, but as a 500 rather than a denial, and only inside a job worker.
	let scopedOps = userObject._expandedTokenOperations;
	if (!(scopedOps instanceof Set)) {
		scopedOps = userObject._expandedTokenOperations = expandOperationsPerms(tokenOperations);
	}
	if (scopedOps.has(apiOperation)) return undefined;

	harperLogger.info(`Operation '${apiOperation}' is outside the scope of the presented token`);
	return new PermissionResponseObject().handleUnauthorizedItem(HDB_ERROR_MSGS.OP_NOT_IN_OPERATIONS(apiOperation));
}

/**
 * A scope naming `sql` grants the SQL interface, not unrestricted DML through it.
 *
 * `read_only` expands to include `sql` — the group defers DML enforcement to table CRUD permissions
 * (see its note in operationPermissions.ts) — but verifyPermsAST returns null outright for a
 * super_user before any table check runs. Without this, a token scoped to `read_only` could DELETE,
 * which is the one thing that name promises it cannot do.
 *
 * So a write statement additionally requires its matching data operation in scope. That is exactly
 * what separates `read_only` (no insert/update/delete) from `standard_user` (all three), with no
 * need to track which group admitted `sql`. A bare `['sql']` therefore admits SELECT only; name the
 * write operations alongside it to allow more. Anything that is not a recognized SELECT falls
 * through to the same check and is denied unless named, so an unfamiliar statement type fails closed.
 */
function sqlWriteScopeDenial(userObject: any, sqlVariant: string) {
	if (userObject?.tokenOperations == null) return undefined;
	if (sqlVariant === terms.VALID_SQL_OPS_ENUM.SELECT) return undefined;
	return tokenScopeDenial(userObject, sqlVariant);
}

let StatementBucket;
let sqlAst;
export function verifyPermsAST(ast, userObject, operation, apiOperation = terms.OPERATIONS_ENUM.SQL) {
	//TODO - update these validation checks to use validate.js
	if (commonUtils.isEmptyOrZeroLength(ast)) {
		harperLogger.info('verify_perms_ast has an empty user parameter');
		throw handleHDBError(new Error());
	}
	if (commonUtils.isEmptyOrZeroLength(userObject)) {
		harperLogger.info('verify_perms_ast has an empty user parameter');
		throw handleHDBError(new Error());
	}
	if (commonUtils.isEmptyOrZeroLength(operation)) {
		harperLogger.info('verify_perms_ast has a null operation parameter');
		throw handleHDBError(new Error());
	}

	// `operation` here is the SQL statement variant (select/insert/...), not the API operation. The
	// scope is checked against `apiOperation` — the top-level operation the caller invoked, which is
	// `sql` for a direct SQL call but `export_local`/`export_to_s3` for a job whose inner
	// search_operation is SQL. Checking a hardcoded `sql` would let a token scoped only to `sql` start
	// an export that its scope excludes. Ahead of the super_user bypass, as on the NoSQL path.
	const scopeDenial = tokenScopeDenial(userObject, apiOperation) ?? sqlWriteScopeDenial(userObject, operation);
	if (scopeDenial) return scopeDenial;

	try {
		StatementBucket ??= loadRuntimeModule('sqlTranslator/sql_statement_bucket').default;
		sqlAst ??= loadRuntimeModule('sqlTranslator/parser/ast');

		const permsResponse = new PermissionResponseObject();
		let parsedAst = new StatementBucket(ast);
		let schemas = parsedAst.getSchemas();
		let schemaTableMap = new Map();

		// Should not continue if there are no schemas defined and there are table columns defined.
		// This is defined so we can do calc selects like : SELECT ABS(-12)
		if ((!schemas || schemas.length === 0) && parsedAst.affected_attributes && parsedAst.affected_attributes.size > 0) {
			harperLogger.info(`No schemas defined in verifyPermsAST(), will not continue.`);
			throw handleHDBError(new Error());
		}
		// set to true if this operation affects a system table.  Only su can read from system tables, but can't update/delete.
		const isSuperUser = !!userObject.role.permission.super_user;
		const isSuSystemOperation = schemas.includes('system');

		if (isSuSystemOperation && FORBIDDEN_SYSTEM_OPS_ENUM[operation]) {
			throw handleHDBError(new Error(), HDB_ERROR_MSGS.DROP_SYSTEM, HTTP_STATUS_CODES.FORBIDDEN);
		}

		if (isSuperUser && !isSuSystemOperation) {
			//admins can do (almost) anything through the hole in sheet!
			return null;
		}

		// Fail closed on any table the statement references that did not make it into the
		// affected-attribute map. hasPermissions() only iterates that map, so a reference missing
		// from it is never checked — which is how an unqualified `SELECT ... FROM customers` was
		// authorized against an empty map while the engine resolved the same bare name and read the
		// table (GHSA-5c29-q62v-jrwf). Checked per reference, not on the map being empty overall:
		// a statement mixing a resolvable table with an unresolvable one has a non-empty map and
		// would otherwise slip through on the strength of the table that did resolve.
		const unauthorizedRefs = parsedAst.getUnauthorizedTableRefs();
		if (unauthorizedRefs.length > 0) {
			harperLogger.info(
				`Unauthorizable table reference(s) in verifyPermsAST(): ${unauthorizedRefs.join(', ')}. Denying operation.`
			);
			return permsResponse.handleUnauthorizedItem(HDB_ERROR_MSGS.UNRESOLVED_SQL_TABLE);
		}

		if (!isSuperUser) {
			const unresolvedColumns = parsedAst.getUnresolvedColumnRefs();
			if (unresolvedColumns.length > 0) {
				return permsResponse.handleUnauthorizedItem(HDB_ERROR_MSGS.UNRESOLVED_SQL_COLUMN(unresolvedColumns));
			}
		}

		const fullRolePerms = permsTranslator.getRolePermissions(userObject.role);
		userObject.role.permission = fullRolePerms;

		//If the AST is for a SELECT, we need to check for wildcards and, if they exist, update the AST to include the
		// attributes that the user has READ perms for - we can skip this step for super users
		const nonSuperSelect = !isSuperUser && ast instanceof sqlAst.Select;
		if (nonSuperSelect) {
			ast = parsedAst.updateAttributeWildcardsForRolePerms(fullRolePerms, userObject);
		}
		// After expansion, so a wildcard cannot expand into an attribute named `_`.
		if (!isSuperUser && parsedAst.getRowAccessors().length > 0) {
			return permsResponse.handleUnauthorizedItem(HDB_ERROR_MSGS.SQL_ROW_ACCESSOR);
		}

		for (let s = 0; s < schemas.length; s++) {
			//NOSONAR
			let tables = parsedAst.getTablesBySchemaName(schemas[s]);
			if (tables) {
				schemaTableMap.set(schemas[s], tables);
			}
		}

		let tablePermRestriction = hasPermissions(userObject, operation, schemaTableMap, permsResponse, undefined); //NOSONAR;
		if (tablePermRestriction) {
			return tablePermRestriction;
		}

		let relatedTableDenials: RelationshipReadCheck['denials'];
		schemaTableMap.forEach((tables, schemaKey) => {
			for (let t = 0; t < tables.length; t++) {
				let attributes = parsedAst.getAttributesBySchemaTableName(schemaKey, tables[t]);
				const attribute_permissions = getAttributePermissions(userObject.role.permission, schemaKey, tables[t]);
				checkAttributePerms(
					attributes,
					attribute_permissions,
					operation,
					tables[t],
					schemaKey,
					permsResponse,
					undefined
				);
				if (nonSuperSelect)
					relatedTableDenials = addRelatedTableDenials(
						schemaKey,
						tables[t],
						attributes,
						userObject,
						relatedTableDenials
					);
			}
		});

		const writeReads = isSuperUser ? undefined : parsedAst.getWriteStatementReads();
		if (writeReads?.attributes.length) {
			checkAttributePerms(
				writeReads.attributes,
				getAttributePermissions(userObject.role.permission, writeReads.schema, writeReads.table),
				terms.VALID_SQL_OPS_ENUM.SELECT,
				writeReads.table,
				writeReads.schema,
				permsResponse,
				undefined
			);
			relatedTableDenials = addRelatedTableDenials(
				writeReads.schema,
				writeReads.table,
				writeReads.attributes,
				userObject,
				relatedTableDenials
			);
		}

		// A read sees a related attribute it cannot read as absent (relatedRecordData); a write would pick or compute rows by
		// that absent value, so a write's member access must name a path the role can read.
		if (writeReads && !permsResponse.hasIssues()) {
			const memberAccess = parsedAst.getRelationshipMemberPaths();
			if (memberAccess.unresolved !== undefined)
				return permsResponse.handleUnauthorizedItem(HDB_ERROR_MSGS.SQL_RELATIONSHIP_MEMBER(memberAccess.unresolved));
			for (const { tableClass, path } of memberAccess.paths)
				relatedTableDenials = addMemberPathDenial(tableClass, path, userObject, relatedTableDenials);
		}

		// Only a statement admitted on its own tables and attributes answers for related tables, so a refusal never
		// names the target of a relationship attribute the role cannot see.
		if (relatedTableDenials && !permsResponse.hasIssues())
			reportRelationshipDenials(relatedTableDenials, userObject.role.permission, undefined, undefined, permsResponse);

		return permsResponse.getPermsResponse();
	} catch (e) {
		throw handleHDBError(e);
	}
}

/**
 * Checked ahead of gate 2, so an `operations` listing of one of the grant's operations, which would otherwise admit
 * it for every component, still answers to the grant's names. A deploy or drop is checked here against the component it names, resolved as the handler resolves it. The reads
 * name no component up front, so their handlers answer only for the components the grant covers.
 */
function componentGrantDenial(
	grant: ComponentGrant,
	apiName: string,
	requestJson: any,
	permsResponse: PermissionResponseObject
) {
	let component: unknown;
	if (apiName === terms.OPERATIONS_ENUM.DEPLOY_COMPONENT && requestJson._deploymentId !== undefined) {
		return permsResponse.handleUnauthorizedItem(
			`'_deploymentId' is set by replication; a deploy under a component grant cannot carry it`
		);
	}
	if (
		apiName === terms.OPERATIONS_ENUM.DEPLOY_COMPONENT &&
		Array.isArray(requestJson.credentials) &&
		requestJson.credentials.some((entry: any) => entry?.token !== undefined)
	) {
		return permsResponse.handleUnauthorizedItem(
			'A deploy under a component grant can only reference stored credentials; sealing a literal token needs super_user'
		);
	}
	if (apiName === terms.OPERATIONS_ENUM.DEPLOY_COMPONENT) {
		component =
			typeof requestJson.project === 'string' && requestJson.project
				? canonicalProjectName(requestJson.project)
				: typeof requestJson.package === 'string'
					? projectNameFromPackage(requestJson.package)
					: undefined;
	} else if (apiName === terms.OPERATIONS_ENUM.DROP_COMPONENT) {
		component = requestJson.project;
	} else {
		return null;
	}
	if (grantCoversComponent(grant, component)) return null;
	return permsResponse.handleUnauthorizedItem(
		`Component '${String(component)}' is not covered by this role's component grant`
	);
}

/**
 * Gate 1 of the role `operations` allowlist, callable from every authorization path. The SQL path
 * (chooseOperation → checkASTPermissions) never reaches verifyPerms, so it must call this
 * directly — otherwise an allowlisted role could reach unlisted operations through `sql`.
 * Returns null when allowed (or no allowlist present), a PermissionResponseObject denial otherwise.
 */
export function verifyOperationsAllowlist(requestJson: any, operationFunctionName: string) {
	const rolePermission = requestJson.hdb_user?.role?.permission;
	const allowedOperationsList = rolePermission?.operations;
	if (allowedOperationsList == null) return null;
	// _expandedOperations is pre-built at cache-load time (O(1) lookup).
	// Fall back to on-demand expansion for inline-asserted roles (e.g. impersonation via hdb_user in body).
	const allowedOps = rolePermission._expandedOperations ?? expandOperationsPerms(allowedOperationsList);
	// operationFunctionName is the internal handler name and allowedOps holds API names, so a registered
	// handler is checked under its entry's api_name — never under its own name, which would grant it
	// whenever the two happened to match. Only a name with no entry (`sql`) is checked as given.
	const permissionEntry = requiredPermissions.get(operationFunctionName);
	const opApiName = permissionEntry ? permissionEntry.api_name : operationFunctionName;
	if (opApiName == null || !allowedOps.has(opApiName)) {
		const refused = opApiName ?? requestJson.operation ?? operationFunctionName;
		return new PermissionResponseObject().handleUnauthorizedItem(HDB_ERROR_MSGS.OP_NOT_IN_OPERATIONS(refused));
	}
	return null;
}

/**
 * Verifies permissions and restrictions for the NoSQL operation based on the user's assigned role.
 *
 * @param requestJson - The request body as json
 * @param operation - The name of the operation specified in the request.
 * @returns { null | PermissionResponseObject } - null if permissions match, errors are consolidated into PermissionResponseObj.
 */
export function verifyPerms(requestJson: any, operation: any, options?: { apiOperation?: string }) {
	if (
		requestJson === null ||
		operation === null ||
		requestJson.hdb_user === undefined ||
		requestJson.hdb_user === null
	) {
		harperLogger.info(`null required parameter in verifyPerms`);
		throw handleHDBError(new Error(), HDB_ERROR_MSGS.DEFAULT_INVALID_REQUEST, HTTP_STATUS_CODES.BAD_REQUEST);
	}

	//passing in the function rather than the function name is an easy mistake to make, so taking care of that case here.
	let op = undefined;
	if (operation instanceof Function) {
		op = operation.name;
	} else {
		op = operation;
	}
	//we need to use the action value, if present, to ensure the correct permission is checked below
	// `action` narrows the required permissions to just that one — `hasPermissions` does it for table
	// permissions and `checkAttributePerms` for attribute permissions — because a bulk load carries
	// `action: insert|update|upsert` and only needs the permission for what it will actually do.
	//
	// Honoured ONLY for a real bulk-load operation. `action` is an unknown-but-accepted key on the
	// shared write validator, so taking it from any request let a caller pick which half of an
	// operation's permissions to be checked against: `{operation:'put', action:'insert'}` from a role
	// with `insert: true, update: false` replaced an existing record, and `action:'update'` created a
	// missing one with no insert permission. `upsert` had the same shape before `put` existed.
	//
	// Both narrowing sites read this one variable, so gating it here covers both. The bulk path is
	// unaffected: `verifyBulkLoadAttributePerms` receives the real action from
	// `bulkLoad.validateChunk`, not from here.
	let action = isBulkLoadOperation(op) ? requestJson.action : undefined;

	if (SEARCH_OPS.has(op)) normalizeSearchRequest(requestJson);

	// Resolved through the same helper the handlers use (`transformReq` delegates to it), because
	// authorization runs BEFORE `transformReq` and any disagreement about the target means the
	// permissions checked are not the permissions for the write that happens. This used to be a
	// local `schema ?? database`, which diverged from the handlers in two separately exploitable
	// ways: it kept a falsy-but-present `database: 0` instead of defaulting, and it preferred
	// `schema` where the handlers prefer `database` — so a request could be authorized against one
	// database and written to another. With no target resolved at all, `schemaTableMap` stayed empty
	// and `hasPermissions` iterated nothing, authorizing by vacuous truth.
	let operationSchema = commonUtils.resolveTargetDatabase(requestJson);
	let table = requestJson.table;

	let schemaTableMap = new Map();
	// `table != undefined`, not truthy: `hdbTable` is `Joi.alternatives(Joi.string(), Joi.number())`
	// (validation/common_validators.ts), so a table named `0` validates and a truthy test drops it
	// from the map — leaving `hasPermissions` nothing to iterate, which authorizes by vacuous truth.
	// The same falsy-vs-nullish distinction the database resolution above turns on.
	if (operationSchema != undefined && table != undefined) {
		schemaTableMap.set(operationSchema, [table]);
	}

	const permsResponse = new PermissionResponseObject();

	// The top-level API operation the caller invoked — the namespace the policy scope is written in.
	// For a job (export_local/export_to_s3), the dispatcher passes the nested search_operation as
	// requestJson, so requestJson.operation is the *inner* op (e.g. search_by_conditions); the caller
	// threads the real top-level op through `options.apiOperation` so a read-scoped token cannot ride
	// an export. Never `op` (the handler name), which would conflate aliases.
	const scopeDenial = tokenScopeDenial(requestJson.hdb_user, options?.apiOperation ?? requestJson.operation);
	if (scopeDenial) return scopeDenial;

	if (
		commonUtils.isEmptyOrZeroLength(requestJson.hdb_user?.role) ||
		commonUtils.isEmptyOrZeroLength(requestJson.hdb_user?.role?.permission)
	) {
		harperLogger.info(
			`User ${requestJson.hdb_user?.username} has no role or permissions.  Please assign the user a valid role.`
		);
		return permsResponse.handleUnauthorizedItem(HDB_ERROR_MSGS.USER_HAS_NO_PERMS(requestJson.hdb_user?.username));
	}

	// Gate 1 of the optional `operations` allowlist: when present, only ops explicitly listed (or
	// expanded from a group) are reachable. This must run before EVERY privilege early-return below
	// (super_user, structure_user, system-table allowances) — otherwise a role combining one of
	// those flags with a restrictive allowlist could reach ops outside its list. Gate 2 (the
	// SU-only-op bypass for explicitly listed ops) stays below, after the ambient privilege checks.
	const allowlistDenial = verifyOperationsAllowlist(requestJson, op);
	if (allowlistDenial) return allowlistDenial;
	const allowedOperationsList = requestJson.hdb_user?.role?.permission?.operations;

	const isSuperUser = !!requestJson.hdb_user?.role?.permission?.super_user;
	const structureUser = requestJson.hdb_user?.role?.permission?.structure_user;
	// set to true if this operation affects a system table.  Only su can read from system tables, but can't update/delete.
	let isSuSystemOperation =
		schemaTableMap.has(terms.SYSTEM_SCHEMA_NAME) || operationSchema === terms.SYSTEM_SCHEMA_NAME;

	// Allow the hdbNodes, hdbRole & hdb_user tables to be modified by superusers
	if (
		isSuperUser &&
		isSuSystemOperation &&
		ALLOWED_SYS_OPS[requestJson.operation] &&
		(table === terms.SYSTEM_TABLE_NAMES.NODE_TABLE_NAME ||
			table === terms.SYSTEM_TABLE_NAMES.ROLE_TABLE_NAME ||
			table === terms.SYSTEM_TABLE_NAMES.USER_TABLE_NAME)
	) {
		return null;
	}

	if (isSuSystemOperation && FORBIDDEN_SYSTEM_OPS_ENUM[op]) {
		throw handleHDBError(new Error(), HDB_ERROR_MSGS.DROP_SYSTEM, HTTP_STATUS_CODES.FORBIDDEN);
	}

	if (isSuperUser && !isSuSystemOperation) {
		//admins can do (almost) anything
		return null;
	}

	// Ahead of the structure-user and allowlist grants below, which would otherwise admit them.
	if (!isSuperUser && (requestJson.replicateTo != undefined || requestJson.replicatedConfirmation != undefined)) {
		return permsResponse.handleUnauthorizedItem(
			'Can not specify replicateTo or replicatedConfirmation without super user permissions'
		);
	}

	//structureUsers can create/drop schemas if they are not locked down to specific schemas.
	if (structureUser === true && (op === schema.createSchema.name || op === schema.dropSchema.name)) {
		return null;
	}

	//check if this is a structureUser & trying to perform a structure user op
	if (STRUCTURE_USER_OPS.indexOf(op) >= 0 && (structureUser === true || Array.isArray(structureUser))) {
		//if true can perform op all schemas
		if (structureUser === true) {
			return null;
		}

		//if the structureUser value is an array and contains the operation schema, all good
		if (structureUser.indexOf(operationSchema) >= 0) {
			return null;
		}

		//if we get here then error out
		return permsResponse.handleUnauthorizedItem(
			`User does not have access to perform '${requestJson.operation}' against schema '${operationSchema}'`
		);
	}

	// Gate 2 of the `operations` allowlist (gate 1 ran above, before the privilege early-returns):
	// the op passed the allowlist, so if it is normally restricted to super_user, the explicit
	// listing is treated as a deliberate admin grant and allowed immediately (return null).
	// Non-SU ops that passed gate 1 fall through to the normal table CRUD checks below.
	// TODO: ops registered with both requires_su AND non-empty CRUD perms have their table-level
	// CRUD check bypassed here. Should fall through for those instead of returning null
	// unconditionally. The managed-backup ops share this shape but self-enforce super_user in their
	// handlers/validators (dataLayer/rocksdbBackup.ts requireSuperUser), so they are not delegable
	// regardless; get_backup is kept out of reach by registering it without an api_name, which gate 1
	// can never match.
	const apiName = requiredPermissions.get(op)?.api_name;
	if (COMPONENT_GRANT_OPERATIONS.has(apiName)) {
		const componentGrant = componentGrantOf(requestJson.hdb_user);
		if (componentGrant) return componentGrantDenial(componentGrant, apiName, requestJson, permsResponse);
	}

	if (allowedOperationsList !== undefined && requiredPermissions.get(op)?.requires_su) {
		return null;
	}

	const fullRolePerms = permsTranslator.getRolePermissions(requestJson.hdb_user?.role);
	if (requestJson.hdb_user?.role) requestJson.hdb_user.role.permission = fullRolePerms;

	if (op === DESCRIBE_SCHEMA_KEY || op === DESCRIBE_TABLE_KEY) {
		if (!(fullRolePerms as any).super_user) {
			if (operationSchema === terms.SYSTEM_SCHEMA_NAME) {
				return permsResponse.handleUnauthorizedItem(HDB_ERROR_MSGS.SCHEMA_PERM_ERROR(operationSchema));
			}

			if (op === DESCRIBE_SCHEMA_KEY) {
				if (!(fullRolePerms as any)[operationSchema] || !(fullRolePerms as any)[operationSchema][DESCRIBE_PERM]) {
					return permsResponse.handleInvalidItem(HDB_ERROR_MSGS.SCHEMA_NOT_FOUND(operationSchema));
				}
			}

			if (
				op === DESCRIBE_TABLE_KEY &&
				(!(fullRolePerms as any)[operationSchema] ||
					!(fullRolePerms as any)[operationSchema].tables[table] ||
					!(fullRolePerms as any)[operationSchema].tables[table][DESCRIBE_PERM])
			) {
				return permsResponse.handleInvalidItem(HDB_ERROR_MSGS.TABLE_NOT_FOUND(operationSchema, table));
			}
		}
	}

	// Fail closed on an unresolved target. `hasPermissions` iterates `schemaTableMap`, so an empty map
	// authorizes by vacuous truth — the shape of this whole bug class, and of the SQL path's
	// GHSA-5c29-q62v-jrwf, whose fix carries the same backstop. `resolveTargetDatabase` always
	// returns a database, so a named table always populates the map and this is unreachable today; it
	// is here so that a future change to target resolution fails safe instead of silently authorizing
	// everything. That also means no test can cover it, which is the point rather than an omission.
	if (table != undefined && schemaTableMap.size === 0) {
		return permsResponse.handleUnauthorizedItem(HDB_ERROR_MSGS.UNKNOWN_OP_AUTH_ERROR(op, operationSchema, table));
	}

	let failedPermissions = hasPermissions(requestJson.hdb_user, op, schemaTableMap, permsResponse, action);
	//check if failedTablePerms are back and return them B/C it will be an op-level permission issue
	if (failedPermissions) {
		return failedPermissions;
	}

	if (requiredPermissions.get(op) && requiredPermissions.get(op).perms.length === 0) {
		return null;
	}

	//For a NoSQL search op with `get_attributes: '*'` - as long as the role has READ permissions on the table,
	//we will convert the * to the specific attributes the user has READ permissions for via their role.
	if (!isSuperUser && requestJson.get_attributes && terms.SEARCH_WILDCARDS.includes(requestJson.get_attributes[0])) {
		let finalGetAttrs = [];
		const requestedMetadata =
			requestJson.operation === terms.OPERATIONS_ENUM.SEARCH_BY_CONDITIONS
				? requestJson.get_attributes.filter((attribute) => attribute === '$score' || attribute === '$highlights')
				: [];
		const table_perms = (fullRolePerms as any)[operationSchema].tables[table];

		if (table_perms[terms.PERMS_CRUD_ENUM.READ]) {
			if (table_perms.attribute_permissions.length > 0) {
				const tableAttrPerms = table_perms.attribute_permissions.filter((perm) => perm[terms.PERMS_CRUD_ENUM.READ]);
				tableAttrPerms.forEach((perm) => {
					finalGetAttrs.push(perm.attribute_name);
				});
			} else {
				finalGetAttrs = global.hdb_schema[operationSchema][table].attributes.map((obj) => obj.attribute);
			}
			const tableClass = getDatabases()[operationSchema]?.[table];
			if (tableClass?.hasRelationships)
				finalGetAttrs = finalGetAttrs.filter(
					(name) =>
						!tableClass.propertyResolvers[name]?.definition?.tableClass ||
						!tableClass._readDenial([name], requestJson.hdb_user)
				);

			requestJson.get_attributes = [...new Set([...finalGetAttrs, ...requestedMetadata])];
		}
	}

	const rootAttributesDenied =
		!isSuperUser && table != undefined && SEARCH_OPS.has(op)
			? checkRelationshipReads(requestJson, operationSchema, table, op === search.searchByValue.name, permsResponse)
			: undefined;

	const tableClass =
		(requestJson.conditions || Array.isArray(requestJson.search_attribute ?? requestJson.attribute)) &&
		SEARCH_OPS.has(op) &&
		table != undefined
			? getDatabases()[operationSchema]?.[table]
			: undefined;
	const recordAttrs = getRecordAttributes(requestJson, op, tableClass?.hasRelationships ? tableClass : undefined);
	if (rootAttributesDenied) for (const attribute of rootAttributesDenied) recordAttrs.add(attribute);
	const attrPermissions = getAttributePermissions(requestJson.hdb_user?.role?.permission, operationSchema, table);
	// A `put` replaces the whole record, so it REMOVES every attribute the request omits — and
	// `checkAttributePerms` below only sees the attributes a request SUPPLIES, so it cannot police
	// those removals. An attribute-scoped role could otherwise erase an attribute it has no `update`
	// permission for by leaving it out. REST closes the same gap in `Table.allowUpdate` by restoring
	// such attributes from the stored record, which needs the stored record; this runs before anything
	// is read, so it denies instead. Roles that scope no attribute are unaffected.
	if (attrPermissions.size > 0 && op === write.put.name) {
		return permsResponse.handleUnauthorizedItem(HDB_ERROR_MSGS.PUT_WITH_ATTRIBUTE_PERMS(operationSchema, table));
	}
	checkAttributePerms(recordAttrs, attrPermissions, op, table, operationSchema, permsResponse, action);
	// the keys it acts on reveal which records match, so a selection needs what a search returning those keys needs
	if (op === invalidateRecords.name && requestJson.conditions !== undefined && attrPermissions.size > 0) {
		const primaryKey = getDatabases()[operationSchema]?.[table]?.primaryKey;
		if (primaryKey === undefined) {
			return permsResponse.handleUnauthorizedItem(HDB_ERROR_MSGS.UNKNOWN_OP_AUTH_ERROR(op, operationSchema, table));
		}
		const selectionAttributes = conditionAttributesOf(requestJson.conditions);
		selectionAttributes.add(primaryKey);
		const searchName = search.searchByConditions.name;
		checkAttributePerms(
			selectionAttributes,
			attrPermissions,
			searchName,
			table,
			operationSchema,
			permsResponse,
			undefined
		);
	}

	//This result value will be null if no perms issues were found in checkAttributePerms
	return permsResponse.getPermsResponse();
}

function normalizeSearchRequest(requestJson: any) {
	if (requestJson.select !== undefined) {
		requestJson.get_attributes = requestJson.select;
		delete requestJson.select;
	}
	normalizeConditionAttributes(requestJson.conditions);
	stripPermissionControls(requestJson.get_attributes);
}

/** Runs before validation: a leaf whose `attribute` is not a string is refused by the validator, not checked here. */
function conditionAttributesOf(conditions: any): Set<string> {
	const attributes = new Set<string>();
	const pending = Array.isArray(conditions) ? [...conditions] : [];
	while (pending.length > 0) {
		const condition = pending.pop();
		if (!condition || typeof condition !== 'object') continue;
		if (Array.isArray(condition.conditions)) for (const child of condition.conditions) pending.push(child);
		else if (typeof condition.attribute === 'string') attributes.add(condition.attribute);
	}
	return attributes;
}

function normalizeConditionAttributes(conditions: any) {
	if (!Array.isArray(conditions)) return;
	for (const condition of conditions) {
		if (!condition || typeof condition !== 'object') continue;
		if (condition.conditions) normalizeConditionAttributes(condition.conditions);
		else if (condition.search_attribute !== undefined) {
			condition.attribute ??= condition.search_attribute;
			delete condition.search_attribute;
		}
	}
}

function stripPermissionControls(select: any) {
	if (select == null || typeof select !== 'object') return;
	for (const property of Array.isArray(select) ? select : [select]) {
		if (!property || typeof property !== 'object') continue;
		delete property.checkPermission;
		normalizeConditionAttributes(property.conditions);
		stripPermissionControls(property.select);
	}
}

const NO_PATH: readonly string[] = [];

// A relationship column reads its related table, which the statement never names. That table is checked on its own,
// so a root the role may write but not read (or a self-relationship) still answers for it.
function addRelatedTableDenials(
	schemaName: string,
	table: string,
	attributes: string[] | undefined,
	user: any,
	denials: RelationshipReadCheck['denials']
): RelationshipReadCheck['denials'] {
	const tableClass = getDatabases()[schemaName]?.[table];
	if (!tableClass?.hasRelationships || !attributes) return denials;
	for (const attribute of attributes) {
		const denial = relatedTableOf(tableClass, attribute)?._readDenial(NO_PATH, user);
		if (denial) denials = recordDenial(denials, denial);
	}
	return denials;
}

function addMemberPathDenial(
	tableClass: any,
	path: string[],
	user: any,
	denials: RelationshipReadCheck['denials']
): RelationshipReadCheck['denials'] {
	const denial = relatedTableOf(tableClass, path[0])._readDenial(path, user, undefined, 1);
	return denial ? recordDenial(denials, denial) : denials;
}

function recordDenial(denials: RelationshipReadCheck['denials'], denial: ReadDenial): RelationshipReadCheck['denials'] {
	denials ??= new Map();
	const key = `${denial.database}_${denial.table}`;
	let entry = denials.get(key);
	if (!entry) denials.set(key, (entry = { denial, attributes: new Set() }));
	if (denial.attribute === undefined) entry.denial = denial;
	else entry.attributes.add(denial.attribute);
	return denials;
}

interface RelationshipReadCheck {
	tableClass: any;
	user: any;
	denials?: Map<string, { denial: ReadDenial; attributes: Set<string> }>;
}

function checkRelationshipReads(
	requestJson: any,
	operationSchema: string,
	table: string,
	valueSearch: boolean,
	permsResponse
): Set<string> | undefined {
	const tableClass = getDatabases()[operationSchema]?.[table];
	if (!tableClass?.hasRelationships) return;
	let valueAttribute = valueSearch ? (requestJson.search_attribute ?? requestJson.attribute) : undefined;
	if ((requestJson.search_value !== undefined ? requestJson.search_value : requestJson.value) === '*')
		valueAttribute = undefined;
	if (
		requestJson.get_attributes == null &&
		requestJson.conditions == null &&
		requestJson.sort == null &&
		valueAttribute === undefined
	)
		return;
	const state: RelationshipReadCheck = { tableClass, user: requestJson.hdb_user };
	checkSelectPaths(state, requestJson.get_attributes, undefined, tableClass);
	checkConditionPaths(state, requestJson.conditions);
	checkSortPaths(state, requestJson.sort, undefined);
	if (valueAttribute !== undefined) checkRelationshipPath(state, valueAttribute);
	if (state.denials)
		return reportRelationshipDenials(
			state.denials,
			requestJson.hdb_user?.role?.permission,
			operationSchema,
			table,
			permsResponse
		);
}

// Reported like a root reference: what the role cannot describe does not exist for it. The root table's own denied
// attributes are returned for the root attribute check to report.
function reportRelationshipDenials(
	denials: RelationshipReadCheck['denials'],
	permission: any,
	operationSchema: string | undefined,
	table: string | undefined,
	permsResponse
): Set<string> | undefined {
	let rootAttributes: Set<string> | undefined;
	for (const { denial, attributes } of denials.values()) {
		const { database, table: deniedTable } = denial;
		if (database === operationSchema && deniedTable === table) {
			rootAttributes = attributes;
			continue;
		}
		const databasePermission = permission?.[database];
		if (!databasePermission || databasePermission[DESCRIBE_PERM] === false) {
			permsResponse.addInvalidItem(HDB_ERROR_MSGS.SCHEMA_NOT_FOUND(database));
			continue;
		}
		const tablePermission = databasePermission.tables?.[deniedTable];
		if (!tablePermission || tablePermission[DESCRIBE_PERM] === false) {
			permsResponse.addInvalidItem(HDB_ERROR_MSGS.TABLE_NOT_FOUND(database, deniedTable));
			continue;
		}
		if (denial.attribute === undefined) {
			permsResponse.addUnauthorizedTable(database, deniedTable, [READ_PERM]);
			continue;
		}
		const required = Object.create(null);
		for (const attribute of attributes) {
			const attributePermission = tablePermission.attribute_permissions?.find(
				(entry) => entry.attribute_name === attribute
			);
			if (!attributePermission || attributePermission[DESCRIBE_PERM] === false)
				permsResponse.addInvalidItem(
					HDB_ERROR_MSGS.ATTR_NOT_FOUND(database, deniedTable, attribute),
					database,
					deniedTable
				);
			else required[attribute] = [READ_PERM];
		}
		const unauthorized = Object.keys(required);
		if (unauthorized.length > 0) permsResponse.addUnauthorizedAttributes(unauthorized, database, deniedTable, required);
	}
	return rootAttributes;
}

function relatedTableOf(currentTable: any, name: any) {
	return currentTable?.propertyResolvers?.[name]?.definition?.tableClass;
}

function checkRelationshipPath(state: RelationshipReadCheck, attribute: any) {
	const path = Array.isArray(attribute);
	if (!relatedTableOf(state.tableClass, path ? attribute[0] : attribute)) return;
	const denial = state.tableClass._readDenial(path ? attribute : [attribute], state.user);
	if (denial) state.denials = recordDenial(state.denials, denial);
}

function checkSortPaths(state: RelationshipReadCheck, sort: any, prefix: any[] | undefined) {
	for (; sort && typeof sort === 'object'; sort = sort.next) {
		if (sort.attribute !== undefined)
			checkRelationshipPath(state, prefix ? prefix.concat(sort.attribute) : sort.attribute);
	}
}

function checkSelectPaths(state: RelationshipReadCheck, select: any, prefix: any[] | undefined, currentTable: any) {
	if (select == null) return;
	for (const property of Array.isArray(select) ? select : [select]) {
		const name = property?.name ?? property;
		const relatedTable = relatedTableOf(currentTable, name);
		if (relatedTable) {
			const path = prefix ? [...prefix, name] : [name];
			checkRelationshipPath(state, path);
			checkSelectPaths(state, property?.select, path, relatedTable);
			checkConditionPaths(state, property?.conditions, path, true);
			checkSortPaths(state, property?.sort, path);
			continue;
		}
		// a related '*' is narrowed to the readable attributes after admission, like a root '*'
		if (prefix && name !== '*') checkRelationshipPath(state, [...prefix, name]);
	}
}

// a same-record group (`{ attribute: relationship, conditions }`) holds conditions relative to its relationship path
function checkConditionPaths(state: RelationshipReadCheck, conditions: any, prefix?: any[], inSelect = false) {
	if (!Array.isArray(conditions)) return;
	for (const condition of conditions) {
		const attribute = condition?.attribute;
		if (condition?.conditions) {
			const path = attribute == null ? prefix : (prefix ?? []).concat(attribute);
			if (attribute != null) checkRelationshipPath(state, path);
			checkConditionPaths(state, condition.conditions, path, inSelect);
		} else {
			const leaf = (inSelect ? condition?.[0] : undefined) ?? attribute;
			if (prefix) checkRelationshipPath(state, prefix.concat(leaf ?? relatedKeyOf(state.tableClass, prefix)));
			else if (leaf !== undefined) checkRelationshipPath(state, leaf);
		}
	}
}
function relatedKeyOf(tableClass: any, path: any[]) {
	let related = tableClass;
	for (const name of path) related = relatedTableOf(related, name);
	return related?.primaryKey;
}

/**
 * Checks if the user's role has the required permissions for the operation specified.
 * @param userObject - the hdb_user specified in the request body
 * @param op - the name of the operation
 * @param schemaTableMap - A map in the format [schemaKey, [tables]].
 * @returns {PermissionResponseObject | null} - null value if permissions match, PermissionResponseObject if not.
 */
export function hasPermissions(userObject, op, schemaTableMap, permsResponse, action) {
	if (commonUtils.arrayHasEmptyValues([userObject, op, schemaTableMap])) {
		harperLogger.info(`hasPermissions has an invalid parameter`);
		throw handleHDBError(new Error());
	}
	// set to true if this operation affects a system table.  Only su can read from system tables, but can't update/delete.
	let isSuSystemOperation = schemaTableMap.has('system');
	const userPerms = userObject.role.permission;
	if (userPerms.super_user && (!isSuSystemOperation || requiredPermissions.get(op).requires_su)) {
		//admins can do (almost) anything through the hole in sheet!
		return null;
	}

	// still here after the su check above but this operation require su, so fail.
	if (!requiredPermissions.get(op)) {
		harperLogger.info(`operation ${op} not found.`);
		//This is here to catch if an operation has not been added to the permissions map above
		throw handleHDBError(new Error(), HDB_ERROR_MSGS.OP_NOT_FOUND(op), HTTP_STATUS_CODES.BAD_REQUEST);
	}

	if (requiredPermissions.get(op) && requiredPermissions.get(op).requires_su) {
		harperLogger.info(`operation ${op} requires SU permissions.`);
		return permsResponse.handleUnauthorizedItem(HDB_ERROR_MSGS.OP_IS_SU_ONLY(op));
	}

	const schemaTableKeys = schemaTableMap.keys();
	for (let schemaTable of schemaTableKeys) {
		//check if schema exists and, if so, if user has DESCRIBE perms
		try {
			if ((schemaTable && !userPerms[schemaTable]) || userPerms[schemaTable][DESCRIBE_PERM] === false) {
				//add schema does not exist error message
				permsResponse.addInvalidItem(HDB_ERROR_MSGS.SCHEMA_NOT_FOUND(schemaTable));
				continue;
			}
		} catch {
			//we should never get here b/c if statement above should catch any possible errors and log the issue to
			// permsResponse but keeping this here just to be safe
			permsResponse.addInvalidItem(HDB_ERROR_MSGS.SCHEMA_NOT_FOUND(schemaTable));
			continue;
		}

		const schemaTableData = schemaTableMap.get(schemaTable);
		for (let table of schemaTableData) {
			const tablePermissions = userPerms[schemaTable].tables[table];

			//if table perms don't exist or DESCRIBE perm set to false, we add an invalid item error to response
			if (!tablePermissions || tablePermissions[DESCRIBE_PERM] === false) {
				permsResponse.addInvalidItem(HDB_ERROR_MSGS.TABLE_NOT_FOUND(schemaTable, table));
			} else {
				try {
					//Here we check all required permissions for the operation defined in the map with the values of the permissions in the role.
					const requiredTablePerms = [];
					let requiredPerms = requiredPermissions.get(op).perms;

					//If an 'action' is included in the operation json, we want to only check permissions for that action
					if (!commonUtils.isEmpty(action) && requiredPerms.includes(action)) {
						requiredPerms = [action];
					}

					for (let i = 0; i < requiredPerms.length; i++) {
						let perm = requiredPerms[i];
						let userPermission = tablePermissions[perm];
						if (userPermission === undefined || userPermission === null || userPermission === false) {
							//need to check if any perm on table OR should return table not found
							harperLogger.info(
								`Required ${perm} permission not found for ${op} ${action ? `${action} ` : ''}operation in role ${
									userObject.role.id
								}`
							);
							requiredTablePerms.push(perm);
						}
					}

					if (requiredTablePerms.length > 0) {
						permsResponse.addUnauthorizedTable(schemaTable, table, requiredTablePerms);
					}
				} catch (e) {
					//if we hit an error here, we need to block operation and return error
					const errMsg = HDB_ERROR_MSGS.UNKNOWN_OP_AUTH_ERROR(op, schemaTable, table);
					harperLogger.error(errMsg);
					harperLogger.error(e);
					throw handleHDBError(hdbErrors.CHECK_LOGS_WRAPPER(errMsg));
				}
			}
		}
	}

	//We need to check if there are multiple schemas in this operation (i.e. SQL cross schema select) and, if so,
	// we continue to check specific attribute perms b/c there may be a mix of perms issues across schema
	if (schemaTableMap.size < 2) {
		return permsResponse.getPermsResponse();
	}
	return null;
}

/**
 * Compare the attributes specified in the call with the user's role.  If there are permissions in the role,
 * ensure that the permission required for the operation matches the permission in the role.
 * @param recordAttributes - An array of the attributes specified in the operation
 * @param roleAttributePermissions - A Map of each permission in the user role, specified as [tableName, [attribute_permissions]].
 * @param operation
 * @param tableName - name of the table being checked
 * @param schemaName - name of schema being checked
 * @param permsResponse - PermissionResponseObject instance being used to track permissions issues to return in response, if necessary
 * @returns {} - this function does not return a value - it updates the permsResponse which is checked later
 */
export function checkAttributePerms(
	recordAttributes,
	roleAttributePermissions,
	operation,
	tableName,
	schemaName,
	permsResponse,
	action
) {
	if (!recordAttributes || !roleAttributePermissions) {
		harperLogger.info(`no attributes specified in checkAttributePerms.`);
		throw handleHDBError(new Error());
	}

	// check each attribute with role permissions.  Required perm should match the per in the operation
	let neededPerms = requiredPermissions.get(operation).perms;

	if (!neededPerms || neededPerms === '') {
		// We should never get in here since all of our operations should have a perm, but just in case we should fail
		// any operation that doesn't have perms.
		harperLogger.info(`no permissions found for ${operation} in checkAttributePerms().`);
		throw handleHDBError(new Error());
	}

	//Leave early if the role has no attribute permissions set
	if (commonUtils.isEmptyOrZeroLength(roleAttributePermissions)) {
		harperLogger.info(`No role permissions set (this is OK).`);
		return null;
	}

	//If an 'action' is included in the operation json, we want to only check permissions for that action
	if (action && neededPerms.includes(action)) {
		neededPerms = [action];
	}

	let requiredAttrPerms = {};
	// Check if each specified attribute in the call (recordAttributes) has a permission specified in the role.  If there is
	// a permission, check if the operation permission is false.
	for (let element of recordAttributes) {
		const permission = roleAttributePermissions.get(element);
		if (permission) {
			if (permission[DESCRIBE_PERM] === false) {
				permsResponse.addInvalidItem(
					HDB_ERROR_MSGS.ATTR_NOT_FOUND(schemaName, tableName, element),
					schemaName,
					tableName
				);
				continue;
			}
			if (neededPerms) {
				for (let perm of neededPerms) {
					if (terms.TIME_STAMP_NAMES.includes(permission.attribute_name) && perm !== READ_PERM) {
						throw handleHDBError(new Error(), HDB_ERROR_MSGS.SYSTEM_TIMESTAMP_PERMS_ERR, HTTP_STATUS_CODES.FORBIDDEN);
					}
					if (permission[perm] === false) {
						if (!requiredAttrPerms[permission.attribute_name]) {
							requiredAttrPerms[permission.attribute_name] = [perm];
						} else {
							requiredAttrPerms[permission.attribute_name].push(perm);
						}
					}
				}
			}
		} else {
			//if we get here, it means that this is a new attribute and, because there are attr-level perms set, the role
			// does not have permission to do anything with it b/c all perms will be set to FALSE by default
			permsResponse.addInvalidItem(
				HDB_ERROR_MSGS.ATTR_NOT_FOUND(schemaName, tableName, element),
				schemaName,
				tableName
			);
		}
	}

	const unauthorizedTableAttributes = Object.keys(requiredAttrPerms);

	if (unauthorizedTableAttributes.length > 0) {
		permsResponse.addUnauthorizedAttributes(unauthorizedTableAttributes, schemaName, tableName, requiredAttrPerms);
	}
}

/**
 * Pull the table attributes specified in the statement.  Will always return a Set, even if empty or on error.
 * @param json - json containing the request
 * @returns {Set} - all attributes affected by the request statement.
 */
/** Whether the operation checks attribute permissions per chunk rather than from this request. */
function isBulkLoadOperation(operationName): boolean {
	return BULK_OP_NAMES.has(operationName);
}

function getRecordAttributes(json, operationName?, relationshipTable?: any) {
	let affectedAttributes = new Set();
	try {
		// Bulk load operations have their attribute permissions checked per chunk instead, in
		// `bulkLoad.validateChunk` — the records aren't in this request. That opt-out is keyed on the
		// OPERATION, never on the caller-supplied `action` field: `action` is an unknown-but-accepted
		// key on the insert/update/upsert validator, so inferring the opt-out from its presence let any
		// direct request skip every attribute check by adding `action: "update"` to the body.
		if (isBulkLoadOperation(operationName)) {
			return affectedAttributes;
		}
		if (json.operation === terms.OPERATIONS_ENUM.SEARCH_BY_CONDITIONS) {
			const addConditionAttributes = (conditions) => {
				for (const condition of conditions) {
					if (condition.conditions) {
						// a same-record group's conditions are on the related table, which the relationship read check covers
						if (condition.attribute != null) {
							const first = Array.isArray(condition.attribute) ? condition.attribute[0] : condition.attribute;
							if (!relatedTableOf(relationshipTable, first)) affectedAttributes.add(first);
						} else addConditionAttributes(condition.conditions);
						continue;
					}
					const comparator = condition.comparator ?? condition.search_type;
					if (FULL_TEXT_COMPARATOR_SET.has(comparator)) continue;
					let attribute = condition.attribute;
					if (condition.search_attribute !== undefined) {
						attribute = condition.search_attribute;
					}
					if (Array.isArray(attribute)) {
						if (!relatedTableOf(relationshipTable, attribute[0])) affectedAttributes.add(attribute[0]);
					} else affectedAttributes.add(attribute);
				}
			};
			addConditionAttributes(json.conditions);
		}

		if (json && (json.attribute || json.search_attribute)) {
			let attribute = json.attribute;
			if (json.search_attribute !== undefined) {
				attribute = json.search_attribute;
			}
			if (Array.isArray(attribute)) {
				if (!relatedTableOf(relationshipTable, attribute[0])) affectedAttributes.add(attribute[0]);
			} else affectedAttributes.add(attribute);
		}

		if (!json.records || json.records.length === 0) {
			if (!json.get_attributes || json.get_attributes.length === 0) {
				return affectedAttributes;
			}

			for (const attr of json.get_attributes) {
				if (
					json.operation === terms.OPERATIONS_ENUM.SEARCH_BY_CONDITIONS &&
					(attr === '$score' || attr === '$highlights')
				)
					continue;
				affectedAttributes.add(attr?.name ?? attr);
			}
		} else {
			// get unique affectedAttributes
			for (const record of json.records) {
				let keys = Object.keys(record);
				for (const key of keys) {
					affectedAttributes.add(key);
				}
			}
		}
	} catch (err) {
		harperLogger.info(err);
	}
	return affectedAttributes;
}

/**
 * Pull the attribute permissions for the schema/table.  Will always return a map, even empty or on error.
 * @param jsonHdbUser - The hdb_user from the json request body
 * @param operationSchema - The schema specified in the request
 * @param table - The table specified.
 * @returns {Map} A Map of attribute permissions of the form [attribute_name, attributePermission];
 */
export function getAttributePermissions(rolePerms, operationSchema, table) {
	let roleAttributePermissions = new Map();
	if (commonUtils.isEmpty(rolePerms)) {
		harperLogger.info(`no hdb_user specified in getAttributePermissions`);
		return roleAttributePermissions;
	}
	if (rolePerms.super_user) {
		return roleAttributePermissions;
	}
	//Some commands do not require a table to be specified.  If there is no table, there is likely not
	// anything attribute permissions needs to check.
	// Nullish rather than falsy for the same reason as the map guard in verifyPerms: a table named `0`
	// validates (`hdbTable` accepts a number), and skipping it here means its attribute permissions
	// go unchecked.
	if (operationSchema == undefined || table == undefined) {
		return roleAttributePermissions;
	}
	try {
		rolePerms[operationSchema].tables[table].attribute_permissions.forEach((perm) => {
			if (!roleAttributePermissions.has(perm.attribute_name)) {
				roleAttributePermissions.set(perm.attribute_name, perm);
			}
		});
	} catch {
		harperLogger.info(`No attribute permissions found for schema ${operationSchema} and table ${table}.`);
	}
	return roleAttributePermissions;
}

export function verifyBulkLoadAttributePerms(
	rolePerms,
	op,
	action,
	operationSchema,
	operationTable,
	attributes,
	permsResponse
) {
	const recordAttrs = new Set(attributes);
	const attrPermissions = getAttributePermissions(rolePerms, operationSchema, operationTable);
	checkAttributePerms(recordAttrs, attrPermissions, op, operationTable, operationSchema, permsResponse, action);
}
