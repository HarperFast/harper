import { OPERATIONS_ENUM } from './hdbTerms.ts';

/**
 * Predefined operation permission groups for use with `operations` role permissions.
 * Group names can be included in the `operations` array alongside individual operation names.
 */
export const OPERATION_PERMISSION_GROUPS = {
	/**
	 * Read-only data operations: searches, SQL (DML type further enforced by table CRUD perms),
	 * schema describes, and user/analytics reads. Does NOT include admin reads
	 * (get_configuration, logs, component views) — add those explicitly alongside this group
	 * when elevated admin visibility is needed.
	 */
	read_only: [
		OPERATIONS_ENUM.SEARCH,
		OPERATIONS_ENUM.SEARCH_BY_CONDITIONS,
		OPERATIONS_ENUM.SEARCH_BY_HASH,
		OPERATIONS_ENUM.SEARCH_BY_ID,
		OPERATIONS_ENUM.SEARCH_BY_VALUE,
		OPERATIONS_ENUM.SQL,
		OPERATIONS_ENUM.DESCRIBE_ALL,
		OPERATIONS_ENUM.DESCRIBE_SCHEMA,
		OPERATIONS_ENUM.DESCRIBE_DATABASE,
		OPERATIONS_ENUM.DESCRIBE_TABLE,
		OPERATIONS_ENUM.USER_INFO,
		OPERATIONS_ENUM.GET_STUDIO_CONFIGURATION,
		OPERATIONS_ENUM.GET_JOB,
		OPERATIONS_ENUM.GET_ANALYTICS,
		OPERATIONS_ENUM.LIST_METRICS,
		OPERATIONS_ENUM.DESCRIBE_METRIC,
	],
	/**
	 * Elevated read-only access to server configuration, logs, and component views.
	 * All ops here but get_studio_configuration are SU-only and granted via the operations SU bypass.
	 * Combine with `read_only` for a full studio/dashboard read role:
	 * `operations: ['read_only', 'admin_read']`
	 */
	admin_read: [
		OPERATIONS_ENUM.GET_CONFIGURATION,
		OPERATIONS_ENUM.READ_LOG,
		OPERATIONS_ENUM.READ_AUDIT_LOG,
		OPERATIONS_ENUM.GET_CUSTOM_FUNCTIONS,
		OPERATIONS_ENUM.GET_CUSTOM_FUNCTION,
		OPERATIONS_ENUM.GET_COMPONENTS,
		OPERATIONS_ENUM.GET_COMPONENT_FILE,
		OPERATIONS_ENUM.GET_STUDIO_CONFIGURATION,
	],
	/**
	 * Everything in `read_only` plus full data manipulation (insert, update, upsert, delete)
	 * and bulk load. Does NOT include schema DDL (create_attribute), user/role management,
	 * or admin reads (get_configuration, logs). Add those explicitly when needed.
	 */
	standard_user: [
		// All read_only ops
		OPERATIONS_ENUM.SEARCH,
		OPERATIONS_ENUM.SEARCH_BY_CONDITIONS,
		OPERATIONS_ENUM.SEARCH_BY_HASH,
		OPERATIONS_ENUM.SEARCH_BY_ID,
		OPERATIONS_ENUM.SEARCH_BY_VALUE,
		OPERATIONS_ENUM.SQL,
		OPERATIONS_ENUM.DESCRIBE_ALL,
		OPERATIONS_ENUM.DESCRIBE_SCHEMA,
		OPERATIONS_ENUM.DESCRIBE_DATABASE,
		OPERATIONS_ENUM.DESCRIBE_TABLE,
		OPERATIONS_ENUM.USER_INFO,
		OPERATIONS_ENUM.GET_STUDIO_CONFIGURATION,
		OPERATIONS_ENUM.GET_JOB,
		OPERATIONS_ENUM.GET_ANALYTICS,
		OPERATIONS_ENUM.LIST_METRICS,
		OPERATIONS_ENUM.DESCRIBE_METRIC,
		// Data manipulation
		OPERATIONS_ENUM.INSERT,
		OPERATIONS_ENUM.UPDATE,
		OPERATIONS_ENUM.UPSERT,
		OPERATIONS_ENUM.PUT,
		OPERATIONS_ENUM.DELETE,
		// Bulk load
		OPERATIONS_ENUM.CSV_DATA_LOAD,
		OPERATIONS_ENUM.CSV_FILE_LOAD,
		OPERATIONS_ENUM.CSV_URL_LOAD,
		OPERATIONS_ENUM.IMPORT_FROM_S3,
	],
	/**
	 * Drive the built-in agent (#626): send prompts, read/list sessions, and approve/cancel
	 * runs. Grants a scoped, non-super_user "delegation" role access to the agent without full
	 * super_user (all agent ops are super_user by default). Deliberately EXCLUDES set_agent_config
	 * — changing the agent's model/approval policy stays an operator (super_user) action.
	 */
	agent: [
		OPERATIONS_ENUM.AGENT_PROMPT,
		OPERATIONS_ENUM.GET_AGENT_SESSION,
		OPERATIONS_ENUM.LIST_AGENT_SESSIONS,
		OPERATIONS_ENUM.CANCEL_AGENT_RUN,
		OPERATIONS_ENUM.APPROVE_AGENT_ACTION,
	],
} as const;

const validOps: Set<string> = new Set(Object.values(OPERATIONS_ENUM));
const validGroups: Set<string> = new Set(Object.keys(OPERATION_PERMISSION_GROUPS));
// Operations registered dynamically at runtime (server.registerOperation with a declared
// permission) whose names may fall outside OPERATIONS_ENUM. Tracked so they're grantable in a
// role's `operations` allowlist (add_role/alter_role/impersonation validate against this set too).
const dynamicallyRegisteredOps: Set<string> = new Set();
// The same, for ops registered on a WORKER and mirrored here by the OPERATION_REGISTERED bridge.
// Deliberately a separate set: the two threads can register the same name independently (a hot
// deploy can add a `startOnMainThread` component while the worker offering that name is retiring),
// so worker-lifecycle cleanup must not be able to revoke a mark this thread made itself.
const workerRegisteredOps: Set<string> = new Set();

/**
 * Mark a dynamically-registered operation name as a valid target for role `operations` grants.
 * Called by registerOperationPermission so a component op declaring a permission can actually be
 * granted (not just enforced). Enum-backed op names are already valid; this covers custom names.
 */
export function registerGrantableOperation(name: string): void {
	dynamicallyRegisteredOps.add(name);
}

/**
 * Remove a dynamically-registered grantable operation name. Mirrors registerGrantableOperation;
 * primarily for tests that register throwaway ops and must not leak them into the global set.
 */
export function unregisterGrantableOperation(name: string): void {
	dynamicallyRegisteredOps.delete(name);
}

export function registerWorkerGrantableOperation(name: string): void {
	workerRegisteredOps.add(name);
}

export function unregisterWorkerGrantableOperation(name: string): void {
	workerRegisteredOps.delete(name);
}

/**
 * Validates that every entry in an operations array is a known operation name or group name.
 * Returns the first invalid entry, or null if all entries are valid.
 */
export function validateOperations(operations: readonly unknown[]): string | null {
	for (const op of operations) {
		if (
			typeof op !== 'string' ||
			(!validOps.has(op) && !validGroups.has(op) && !dynamicallyRegisteredOps.has(op) && !workerRegisteredOps.has(op))
		) {
			return String(op);
		}
	}
	return null;
}

/**
 * Expands an operations array into a Set of individual operation names,
 * resolving group names (e.g. 'read_only') to their member operations.
 */
export function expandOperationsPerms(operations: readonly string[]): Set<string> {
	const allowedOps = new Set<string>();
	for (const item of operations) {
		const group = OPERATION_PERMISSION_GROUPS[item as keyof typeof OPERATION_PERMISSION_GROUPS];
		if (group) {
			for (const op of group) allowedOps.add(op);
		} else {
			allowedOps.add(item);
		}
	}
	return allowedOps;
}

// For a handler that authorizes an operation itself, since a nested call never passes through verifyPerms (a deploy
// storing a registry token through `set_secret`).

/** Whether `user`'s role carries an `operations` allowlist that names `operation`. */
export function operationsAllowlistGrants(user: any, operation: string): boolean {
	const permission = user?.role?.permission;
	if (permission?.operations == null) return false;
	// A user persisted with a job round-trips a Set back as an Array, so a cached expansion is trusted only as a Set.
	const listed =
		permission._expandedOperations instanceof Set
			? permission._expandedOperations
			: expandOperationsPerms(permission.operations);
	return listed.has(operation);
}

/** Whether the token `user` presented, if it carries an operation scope, names `operation`. */
export function tokenScopeAdmits(user: any, operation: string): boolean {
	return user?.tokenOperations == null || expandOperationsPerms(user.tokenOperations).has(operation);
}
