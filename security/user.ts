'use strict';

import { withoutSystemGrants } from './systemRolePermissions.ts';

const USERNAME_REQUIRED = 'username is required';
const ALTERUSER_NOTHING_TO_UPDATE = 'nothing to update, must supply active, role or password to update';
const EMPTY_PASSWORD = 'password cannot be an empty string';
const EMPTY_ROLE = 'If role is specified, it cannot be empty.';
const ACTIVE_BOOLEAN = 'active must be true or false';

export {
	addUser,
	alterUser,
	assertActiveSuperUserRemains,
	dropUser,
	getSuperUser,
	localPrincipal,
	isLocalPrincipal,
	LOCAL_USERNAME,
	userInfo,
	listUsers,
	listUsersExternal,
	findAndValidateUser,
	getUserImpl,
	getUserWithRole,
	providerPrincipal,
	isCurrentUser,
	hasReadRecordChanged,
	canRetryChangedUser,
	hasRecordProvenance,
	isRecordlessPrincipal,
	holdAccounts,
	readUserRecord,
	isAccountEnded,
	isAnyAccountEnded,
	readLoginRecord,
	withLoginRecord,
	isRecordBacked,
	isInactiveUserRejection,
	certificatePrincipal,
	isCertificatePrincipal,
	certificateAdmission,
	withCertificateAdmission,
	latchRoleRequirement,
	isRoleRequirementLatched,
	userRecordVersions,
	trackUserRecords,
	cloneUserView,
	getTrackedUser,
	onUserChange,
	userChangeNotificationEpoch,
	USERNAME_REQUIRED,
	ALTERUSER_NOTHING_TO_UPDATE,
	EMPTY_PASSWORD,
	EMPTY_ROLE,
	ACTIVE_BOOLEAN,
};

export interface User {
	active?: boolean;
	username: string;
	role?: UserRole;
	authExpiresAt?: number;
	__updatedtime__?: number;
	__createdtime__?: number;
	[other: string]: unknown;
}

export interface UserRole {
	permission: UserRoleNamedPermissions & UserRoleDatabasePermissions;
	role: string;
	id: string;
	__updatedtime__: number;
	__createdtime__: number;
}

export interface UserRoleNamedPermissions extends Partial<CRUDPermissions> {
	super_user?: boolean;
	cluster_user?: boolean;
	structure_user?: boolean | string[];
	operations?: string[];
	/** Pre-expanded Set built from operations at cache-load time. Not persisted. */
	_expandedOperations?: Set<string>;
	/** The components this role may deploy and drop (security/componentGrant.ts). */
	component_deploy?: import('./componentGrant.ts').ComponentGrant;
}

export interface UserRoleDatabasePermissions {
	[databaseName: string]: UserRoleSchemaRecord;
}

export interface UserRoleSchemaRecord extends Partial<CRUDPermissions> {
	tables: Record<string, UserRolePermissionTable | UserLegacyRolePermissionTable>;
}

export interface UserRolePermissionTable extends CRUDPermissions {
	attribute_permissions: UserRoleAttributePermissionTable[];
}

export interface UserRoleAttributePermissionTable extends Omit<CRUDPermissions, 'delete'> {
	attribute_name: string;
}

export interface UserLegacyRolePermissionTable extends CRUDPermissions {
	attribute_restrictions: UserLegacyRoleAttributePermissionTable[];
}

export interface UserLegacyRoleAttributePermissionTable extends CRUDPermissions {
	attribute_name: string;
}

export interface CRUDPermissions {
	read: boolean;
	insert: boolean;
	update: boolean;
	delete: boolean;
}

//requires must be declared after module.exports to avoid cyclical dependency
import * as insert from '../dataLayer/insert.ts';
import * as delete_ from '../dataLayer/delete.ts';
import * as validation from '../validation/user_validation.ts';
import * as search from '../dataLayer/search.ts';
import * as hdbUtility from '../utility/common_utils.ts';
import _validate from 'validate.js';
// validate.js is a CJS module; in ESM (typestrip) the default export IS the library object.
const validate: any = (_validate as any).default ?? _validate;
import * as logger from '../utility/logging/harper_logger.ts';
import { promisify } from 'node:util';
import { systemSchema } from '../utility/systemSchema.js';
import { hdbErrors, ClientError } from '../utility/errors/hdbError.ts';
const { HTTP_STATUS_CODES, AUTHENTICATION_ERROR_MSGS, HDB_ERROR_MSGS } = hdbErrors;
import cloneDeep from 'lodash/cloneDeep.js';
import isEqual from 'lodash/isEqual.js';
import * as harperLogger from '../utility/logging/harper_logger.ts';

// Need to use `.js` even for other TS files since TS compiler won't replace requires.
// Whenever we can fix the cyclical dependency issue in this file (and switch to imports) we can use the correct file extensions.
import * as password from '../utility/password.ts';
import { server } from '../server/Server.ts';
import * as terms from '../utility/hdbTerms.ts';
import { expandOperationsPerms } from '../utility/operationPermissions.ts';
import { activeSuperUserRemains } from './superUserGuard.ts';
import { credentialRejectionError, isCredentialRejection } from './credentialRejection.ts';
import { databases, getDatabases, onUpdatedTable, onRemovedTable } from '../resources/databases.ts';
import { VERSION_REUSED } from '../resources/RecordEncoder.ts';
import { contextStorage } from '../resources/transaction.ts';
import { deliveryCertified } from '../resources/transactionBroadcast.ts';
import { writeKey } from 'ordered-binary';

function getUserImpl(username: string, password?: string | null): Promise<User> {
	return findAndValidateUser(username, password, password != null);
}

function authenticateUserImpl(username: string, password?: string | null): Promise<User> {
	return findAndValidateUser(username, password);
}

const USER_ATTRIBUTE_ALLOWLIST = {
	username: true,
	active: true,
	role: true,
	password: true,
};
const passwordHashCache = new Map();
const promiseDelete = promisify(delete_.delete_);
const { USER_TABLE_NAME, ROLE_TABLE_NAME } = terms.SYSTEM_TABLE_NAMES;

async function addUser(user: User | any): Promise<string> {
	let cleanUser = validate.cleanAttributes(user, USER_ATTRIBUTE_ALLOWLIST);
	let validationResp = validation.addUserValidation(cleanUser);
	if (validationResp) throw new ClientError(validationResp.message);
	if (cleanUser.username === LOCAL_USERNAME) throw new ClientError(HDB_ERROR_MSGS.RESERVED_USERNAME(LOCAL_USERNAME));

	let searchRole = await search.searchByValue({
		schema: 'system',
		table: 'hdb_role',
		attribute: 'role',
		value: cleanUser.role,
		get_attributes: ['id', 'permission', 'role'],
	});

	if (!searchRole || searchRole.length < 1) {
		throw new ClientError(HDB_ERROR_MSGS.ROLE_NAME_NOT_FOUND(cleanUser.role), HTTP_STATUS_CODES.NOT_FOUND);
	}

	if (searchRole.length > 1) {
		throw new ClientError(HDB_ERROR_MSGS.DUP_ROLES_FOUND(cleanUser.role), HTTP_STATUS_CODES.CONFLICT);
	}

	const hashFunction = password.configuredHashFunction();
	cleanUser.password = await password.hash(cleanUser.password, hashFunction);
	cleanUser.hash_function = hashFunction;
	cleanUser.role = searchRole[0].id;

	const insertResponse = await insert.insert({
		operation: 'insert',
		schema: 'system',
		table: 'hdb_user',
		records: [cleanUser],
	});
	logger.debug(insertResponse);

	if (insertResponse.skipped_hashes.length === 1) {
		throw new ClientError(HDB_ERROR_MSGS.USER_ALREADY_EXISTS(cleanUser.username), HTTP_STATUS_CODES.CONFLICT);
	}

	return `${cleanUser.username} successfully added`;
}

async function alterUser(jsonMessage) {
	let cleanUser = validate.cleanAttributes(jsonMessage, USER_ATTRIBUTE_ALLOWLIST);

	if (hdbUtility.isEmptyOrZeroLength(cleanUser.username)) {
		throw new Error(USERNAME_REQUIRED);
	}

	if (
		hdbUtility.isEmptyOrZeroLength(cleanUser.password) &&
		hdbUtility.isEmptyOrZeroLength(cleanUser.role) &&
		hdbUtility.isEmptyOrZeroLength(cleanUser.active)
	) {
		throw new Error(ALTERUSER_NOTHING_TO_UPDATE);
	}

	if (!hdbUtility.isEmpty(cleanUser.password) && hdbUtility.isEmptyOrZeroLength(cleanUser.password.trim())) {
		throw new Error(EMPTY_PASSWORD);
	}

	if (!hdbUtility.isEmpty(cleanUser.active) && !hdbUtility.isBoolean(cleanUser.active)) {
		throw new Error(ACTIVE_BOOLEAN);
	}

	if (!hdbUtility.isEmpty(cleanUser.password) && !hdbUtility.isEmptyOrZeroLength(cleanUser.password.trim())) {
		const hashFunction = password.configuredHashFunction();
		cleanUser.password = await password.hash(cleanUser.password, hashFunction);
		cleanUser.hash_function = hashFunction;
	}

	// the not operator will consider an empty string as undefined, so we need to check for an empty string explicitly
	if (cleanUser.role === '') {
		throw new Error(EMPTY_ROLE);
	}
	// Invalid roles will be found in the role search
	let nextRole;
	if (cleanUser.role) {
		const roleData = await search.searchByValue({
			schema: 'system',
			table: 'hdb_role',
			attribute: 'role',
			value: cleanUser.role,
			get_attributes: ['*'],
		});

		if (!roleData || roleData.length === 0)
			throw new ClientError(HDB_ERROR_MSGS.ALTER_USER_ROLE_NOT_FOUND(cleanUser.role), HTTP_STATUS_CODES.NOT_FOUND);

		if (roleData.length > 1)
			throw new ClientError(HDB_ERROR_MSGS.DUP_ROLES_FOUND(cleanUser.role), HTTP_STATUS_CODES.CONFLICT);

		nextRole = roleData[0];
		cleanUser.role = nextRole.id;
	}

	if (nextRole !== undefined || cleanUser.active !== undefined) {
		await assertActiveSuperUserRemains((user) =>
			user.username === cleanUser.username
				? { ...user, role: nextRole ?? user.role, active: cleanUser.active ?? user.active }
				: user
		);
	}

	const updateResponse = await insert.update({
		operation: 'update',
		schema: 'system',
		table: 'hdb_user',
		records: [cleanUser],
	});

	return updateResponse;
}

async function dropUser(user: User | any): Promise<string> {
	const validationResp = validation.dropUserValidation(user);
	if (validationResp) throw new ClientError(validationResp.message);

	if (!getUserWithRole(user.username))
		throw new ClientError(HDB_ERROR_MSGS.USER_NOT_EXIST(user.username), HTTP_STATUS_CODES.NOT_FOUND);

	await assertActiveSuperUserRemains((existing) => (existing.username === user.username ? undefined : existing));

	const deleteResponse = await promiseDelete({
		table: 'hdb_user',
		schema: 'system',
		hash_values: [user.username],
	});

	logger.debug(deleteResponse);
	return `${user.username} successfully deleted`;
}

async function userInfo(body): Promise<string | User> {
	if (!body || !body.hdb_user) {
		return 'There was no user info in the body';
	}

	if (isLocalPrincipal(body.hdb_user)) return { username: LOCAL_USERNAME, active: true, role: LOCAL_ROLE_RECORD };
	let user = cloneDeep(body.hdb_user);
	let roleData =
		user.role &&
		(await search.searchByHash({
			schema: 'system',
			table: 'hdb_role',
			hash_values: [user.role.id],
			get_attributes: ['*'],
		}));

	user.role = withoutSystemGrants(roleData?.[0]);
	delete user.password;
	delete user.refresh_token;
	delete user.hash;
	delete user.hash_function;

	return user;
}

/**
 * This function should be called by chooseOperation as it scrubs sensitive information before returning
 * the results of list users.
 */
async function listUsersExternal(): Promise<User[]> {
	const userData = await listUsers();
	const externalRoles = new Map<UserRole, UserRole>();
	userData.forEach((user) => {
		delete user.password;
		delete user.hash;
		delete user.refresh_token;
		delete user.hash_function;
		if (user.role) {
			let externalRole = externalRoles.get(user.role);
			if (!externalRole) {
				externalRole = withoutSystemGrants(user.role, false);
				externalRoles.set(user.role, externalRole);
			}
			user.role = externalRole;
		}
	});

	return [...userData.values()];
}

/**
 * Queries system table for user records, adds role-based perms, scrubs list based on licensed role allowance and returns
 * data in a Map with the username as the key for the entry
 */
async function listUsers(): Promise<Map<string, User>> {
	const roles = await search.searchByValue({
		schema: 'system',
		table: 'hdb_role',
		value: '*',
		attribute: 'role',
		get_attributes: ['*'],
	});

	const roleMapObj = {};
	for (let role of roles) {
		roleMapObj[role.id] = withSystemTablePermissions(role);
	}
	if (Object.keys(roleMapObj).length === 0) return null;

	const users = await search.searchByValue({
		schema: 'system',
		table: 'hdb_user',
		value: '*',
		attribute: 'username',
		get_attributes: ['*'],
	});

	const userMap: Map<string, User> = new Map();
	for (let user of users) {
		user = cloneDeep(user);
		user.role = roleMapObj[user.role];
		if (!user.role) logger.error(`invalid user role found.`);
		userMap.set(user.username, user);
	}

	return userMap;
}

// Frozen because one instance is shared by every role with the same read permission: an entry
// mutated by any consumer would change what every other user is allowed to do.
function systemTablePermissions(readPerm: boolean): UserRolePermissionTable {
	return Object.freeze({
		read: readPerm,
		insert: false,
		update: false,
		delete: false,
		attribute_permissions: Object.freeze([]) as UserRoleAttributePermissionTable[],
	}) as UserRolePermissionTable;
}

const systemTablesByReadPerm = new Map<boolean, Record<string, UserRolePermissionTable>>();
let watchingSystemTables = false;

// Warmed identities retain this map; forwarding requires it to remain a plain, cloneable object.
function syncSystemTables(tables: Record<string, UserRolePermissionTable>, readPerm: boolean) {
	const live = databases[terms.SYSTEM_SCHEMA_NAME];
	const names = new Set([...Object.keys(systemSchema), ...(live ? Object.keys(live) : [])]);
	for (const name of names) {
		if (!Object.hasOwn(tables, name)) {
			Object.defineProperty(tables, name, {
				value: systemTablePermissions(readPerm),
				writable: true,
				enumerable: true,
				configurable: true,
			});
		}
	}
	for (const name of Object.keys(tables)) {
		if (!names.has(name)) delete tables[name];
	}
}

function systemTablesPermissions(readPerm: boolean): Record<string, UserRolePermissionTable> {
	watchSystemTables();
	let tables = systemTablesByReadPerm.get(readPerm);
	if (!tables) {
		tables = {};
		syncSystemTables(tables, readPerm);
		systemTablesByReadPerm.set(readPerm, tables);
	}
	return tables;
}

// Registry listeners run during schema loading, so refresh failures must not abort startup.
function refreshSystemTables() {
	try {
		for (const [readPerm, tables] of systemTablesByReadPerm) syncSystemTables(tables, readPerm);
	} catch (error) {
		harperLogger.error('Failed to refresh system table permissions; they may be stale', error);
	}
}
// databases imports Resource, which imports this module before the registry is initialized.
function watchSystemTables() {
	if (watchingSystemTables) return;
	onUpdatedTable((table) => {
		if (table?.databaseName === terms.SYSTEM_SCHEMA_NAME) refreshSystemTables();
	});
	onRemovedTable((_tableName, databaseName) => {
		if (databaseName === terms.SYSTEM_SCHEMA_NAME) refreshSystemTables();
	});
	watchingSystemTables = true;
}

/**
 * adds system table permissions to a role.  This is used to protect system tables by leveraging operationAuthorization.
 * @param userRole - Role of the user found during auth.
 */
export function appendSystemTablesToRole(userRole: UserRole) {
	if (!userRole) {
		logger.error(`invalid user role found.`);
		return;
	}
	if (!userRole.permission) {
		logger.error(`role ${userRole.role ?? userRole.id} has no permission; skipping system table permissions.`);
		return;
	}
	userRole.permission.system = {
		tables: systemTablesPermissions(!!userRole.permission.super_user),
	};
}

/**
 * Pre-expands operations into a Set at cache-load time so verifyPerms can do an O(1) lookup
 * instead of allocating and expanding on every request.
 * @param userRole - Role of the user found during auth.
 */
function cacheExpandedOperationsPerms(userRole: UserRole) {
	if (!userRole?.permission?.operations) return;
	userRole.permission._expandedOperations = expandOperationsPerms(userRole.permission.operations);
}

function withSystemTablePermissions(roleRecord: UserRole): UserRole {
	const role = cloneDeep(withoutSystemGrants(roleRecord));
	appendSystemTablesToRole(role);
	cacheExpandedOperationsPerms(role);
	return role;
}

interface RecordEntry {
	value: any;
	version?: number;
	metadataFlags?: number;
}

interface UserEntries {
	user?: RecordEntry;
	role?: RecordEntry;
}

function systemTable(tableName: string) {
	const table = getDatabases().system?.[tableName];
	if (!table) throw new Error(`Table system.${tableName} not found`);
	return table;
}

function systemStore(tableName: string) {
	return systemTable(tableName).primaryStore;
}

// hdb_user and hdb_role ids are only ever strings or numbers; anything else is malformed data.
// MAX_KEY_BYTES is LMDB's limit on the ordered-binary encoded key; escaped characters (U+0000-U+0003)
// can expand a string past its character count, so the size check (mirroring Table.ts's checkValidId)
// measures the encoded length above KEY_FAST_PATH_CHARS rather than trusting the character count.
const KEY_FAST_PATH_CHARS = 659;
const MAX_KEY_BYTES = 1978;
const KEY_SIZE_TEST_BUFFER = Buffer.allocUnsafeSlow(8192);

function keyTooLargeForStore(id: unknown): boolean {
	if (typeof id === 'number') return false;
	if (typeof id !== 'string') return true;
	if (id.length < KEY_FAST_PATH_CHARS) return false;
	if (id.length > MAX_KEY_BYTES) return true;
	return writeKey(id, KEY_SIZE_TEST_BUFFER, 0) > MAX_KEY_BYTES;
}

function readEntry(store, id): RecordEntry | undefined {
	// The store read would otherwise throw on an id this shape or size can't be a key for
	if (keyTooLargeForStore(id)) return undefined;
	const entry = store.getEntry(id);
	return entry?.value == null ? undefined : entry;
}

// On an audited hdb_user a delete leaves a tombstone (a null value), kept for logging.auditRetention
function hasLiveOrDeletedEntry(store, id): boolean {
	return !keyTooLargeForStore(id) && store.getEntry(id) !== undefined;
}

/**
 * What a later read must match to be the same committed record: null for no record, else its version,
 * or its value when a resequenced write reused the version (RecordEncoder.ts VERSION_REUSED) so the
 * version no longer identifies one value. A record stored without metadata (harper#2012) has no
 * version until it is next written.
 */
type RecordStamp = number | object | null;

// held by no entry: a lookup under another name that found only a tombstone for it, after it resolved
const UNREAD_RECORD: RecordStamp = Object.freeze({});

function stampOf(entry: RecordEntry | undefined): RecordStamp {
	if (entry === undefined) return null;
	if (entry.metadataFlags & VERSION_REUSED) return entry.value;
	return entry.version ?? 0;
}

function holdsStamp(entry: RecordEntry | undefined, stamp: RecordStamp): boolean {
	if (stamp === UNREAD_RECORD) return false;
	if (entry === undefined || stamp === null) return entry === undefined && stamp === null;
	if (typeof stamp === 'object') return isEqual(entry.value, stamp);
	return !(entry.metadataFlags & VERSION_REUSED) && (entry.version ?? 0) === stamp;
}

// The verification table (RocksDB) confirms a version without a read; a miss there only means "read it"
function isUnchanged(store, id, stamp: RecordStamp): boolean {
	if (typeof stamp === 'number' && stamp !== 0 && store.verifyVersion?.(id, stamp)) return true;
	return holdsStamp(readEntry(store, id), stamp);
}

// Bounds readUserEntries' consistency retry against a continuously-rewritten user record
const MAX_USER_ENTRY_ATTEMPTS = 50;

/** The user and its role as of one committed state. */
function readUserEntries(username: string): UserEntries {
	if ((typeof username !== 'string' && typeof username !== 'number') || username === '') return {};
	const userStore = systemStore(USER_TABLE_NAME);
	const roleStore = systemStore(ROLE_TABLE_NAME);
	let user = readEntry(userStore, username);
	for (let attempt = 0; attempt < MAX_USER_ENTRY_ATTEMPTS; attempt++) {
		if (user?.value.role == null) return { user };
		const role = readEntry(roleStore, user.value.role);
		// RocksDB reads share no snapshot: a user unchanged since before its role was read held at that moment
		if (isUnchanged(userStore, username, stampOf(user))) return { user, role };
		user = readEntry(userStore, username);
	}
	return {};
}

// a memo, so clearing it only costs recomputation; bounds it under role churn
const MAX_DERIVED_ROLES = 1024;
const derivedRoles = new Map<unknown, { stamp: RecordStamp; role: UserRole }>();

function derivedRole(roleId: unknown, entry: RecordEntry | undefined): UserRole | undefined {
	if (!entry) {
		derivedRoles.delete(roleId);
		return undefined;
	}
	const derived = derivedRoles.get(roleId);
	if (derived && holdsStamp(entry, derived.stamp)) return derived.role;
	const role = withSystemTablePermissions(entry.value);
	if (derivedRoles.size >= MAX_DERIVED_ROLES) derivedRoles.clear();
	derivedRoles.set(roleId, { stamp: stampOf(entry), role });
	return role;
}

export interface UserProvenance {
	username: string;
	userStamp: RecordStamp;
	roleId?: unknown;
	roleStamp: RecordStamp;
	/** The user record's `__createdtime__`, which tells a dropped account from one created again under its name. */
	createdTime?: number;
	/** No hdb_user record had the user's name before or after a component's server.getUser resolved it. */
	recordless?: boolean;
	/** An identity-provider principal: its `provider:id` name is not an hdb_user's, so only its role is checked. */
	identityProvider?: true;
}

// An own property of a user this module built, so a spread copy carries it without a WeakMap write
const PROVENANCE = Symbol('record provenance');
// A user resolved outside this module (a component's server.getUser), which may not take a property: the
// first lookup that checked it against each name, its own or a login name whose record admitted it
const trackedProvenance = new WeakMap<User, Map<unknown, UserProvenance>>();
// bounds the login names one memoized user keeps a first lookup for; its own name's is never dropped
const MAX_TRACKED_NAMES = 64;
const MAX_WARNED_ROLE_MISMATCHES = 1024;
let warnedRoleMismatches = new Set<string>();

function provenanceOf(username: string, entries: UserEntries): UserProvenance {
	return {
		username,
		userStamp: stampOf(entries.user),
		roleId: entries.user?.value.role,
		roleStamp: stampOf(entries.role),
		createdTime: entries.user?.value.__createdtime__,
	};
}

function userView(username: string, entries: UserEntries): User {
	const record = entries.user?.value;
	const user: User = record ? { active: record.active, username: record.username } : { username };
	if (record?.refresh_token) user.refresh_token = record.refresh_token;
	const role = record && derivedRole(record.role, entries.role);
	// verifyPerms replaces role.permission on the request's user; the derived role is shared
	if (role) user.role = { ...role, permission: { ...role.permission } };
	(user as any)[PROVENANCE] = provenanceOf(username, entries);
	return user;
}

const LOCAL_USERNAME = 'local';
// a default install's super_user role, which applications authorize on by `role.id`
const LOCAL_ROLE_RECORD = deepFreeze({
	role: 'super_user',
	id: 'super_user',
	permission: { super_user: true },
	__createdtime__: 0,
	__updatedtime__: 0,
} as UserRole);
let localRole: UserRole | undefined;

/** The principal of a request trusted by its transport; security/DESIGN.md has its rules. */
function localPrincipal(): User {
	if (!localRole) {
		localRole = withSystemTablePermissions(LOCAL_ROLE_RECORD);
		Object.freeze(localRole.permission.system);
	}
	return {
		username: LOCAL_USERNAME,
		active: true,
		_localPrincipal: true,
		role: { ...localRole, permission: { ...localRole.permission } },
	};
}

// a string marker, not a symbol: the Bun/uWS fallback and the MQTT will row carry the principal as data
function isLocalPrincipal(user: any): boolean {
	return user?._localPrincipal === true && user.username === LOCAL_USERNAME;
}

function deepFreeze<T>(value: T): T {
	if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
	Object.freeze(value);
	for (const key of Object.keys(value)) deepFreeze(value[key]);
	return value;
}

/** Why `providerPrincipal` could not build a principal, for the caller's log; never shown to the client. */
type ProviderPrincipalFailure = 'missing-role' | 'privileged-role';

/**
 * A principal for an identity-provider token: no hdb_user record behind it, and the stored role `roleId`.
 * Its provenance records no user record and the role's version, so a change to the role re-resolves a cached
 * principal. An hdb_user that happens to share its `provider:id` name is never read for it. A provider can never
 * grant `super_user` or `cluster_user`: those roles are refused rather than mapped.
 */
function providerPrincipal(
	username: string,
	roleId: string,
	fields: Record<string, unknown>
): User | ProviderPrincipalFailure {
	const roleEntry = readEntry(systemStore(ROLE_TABLE_NAME), roleId);
	const role = derivedRole(roleId, roleEntry);
	if (!role) return 'missing-role';
	if (role.permission?.super_user || (role.permission as any)?.cluster_user) return 'privileged-role';
	const user: User = {
		...fields,
		username,
		active: true,
		role: { ...role, permission: { ...role.permission } },
	};
	(user as any)[PROVENANCE] = {
		username,
		userStamp: null,
		roleId,
		roleStamp: stampOf(roleEntry),
		recordless: true,
		identityProvider: true,
	} satisfies UserProvenance;
	return user;
}

function getUserWithRole(username: string): User | undefined {
	const entries = readUserEntries(username);
	return entries.user && userView(username, entries);
}

function userRecordVersions(username: string): UserProvenance {
	return provenanceOf(username, readUserEntries(username));
}

/**
 * Makes `isCurrentUser` check a user resolved outside this module against the record versions read
 * before it was resolved, so a write in between shows as a change. A user under another name, when no
 * record has the login name, can only have its own name's records read after it resolved, so only a drop
 * in between shows, by its tombstone; an unaudited hdb_user keeps none, so there such a user with no record
 * is re-read by name, as one whose name lost its record is. Returns this lookup's provenance, or undefined
 * for a user this module built. A user is recordless only if no hdb_user entry, live or deleted, has its
 * name: a tombstone outlives any lookup shorter than logging.auditRetention, at the cost of re-reading by
 * name a user whose name lost its record within it. A memoizing server.getUser hands one user to logins
 * backed differently, so the first lookup that checked the user against each name is kept (`firstLookup`): a
 * name first found recordless stays so, and a record that first lookup read and that is since dropped stays
 * a change. An HTTP view carries its own lookup; an MQTT connection holds the user, so `getTrackedUser` gives
 * it the first lookup.
 */
function trackUserRecords(user: User, versions: UserProvenance): UserProvenance | undefined {
	if (!user || typeof user !== 'object') return undefined;
	const built: UserProvenance | undefined = (user as any)[PROVENANCE];
	if (built) {
		// an override may hand back the built-in lookup's view with its role swapped
		if (!warnedRoleMismatches.has(user.username))
			warnOnStoredRoleMismatch(user, built.username === user.username ? built : undefined);
		return undefined;
	}
	const table = systemTable(USER_TABLE_NAME);
	const store = table.primaryStore;
	const sameName = user.username === versions.username;
	let firsts = trackedProvenance.get(user);
	let provenance: UserProvenance;
	if (
		!sameName &&
		(versions.userStamp !== null || hasLiveOrDeletedEntry(store, versions.username) || firsts?.has(versions.username))
	) {
		// a record for the login name may be what admitted a user under another name
		provenance = { ...versions, recordless: false };
	} else if (sameName) {
		provenance = { ...versions };
		provenance.recordless = provenance.userStamp === null && !hasLiveOrDeletedEntry(store, user.username);
	} else {
		provenance = userRecordVersions(user.username);
		provenance.recordless = false;
		// its own name is read only after it resolved, so a record there this did not read may have been dropped
		// meanwhile; a login name's read, and the same name's, came before
		if (provenance.userStamp === null && table.audit) {
			if (hasLiveOrDeletedEntry(store, user.username)) provenance.userStamp = UNREAD_RECORD;
			else provenance.recordless = true;
		}
	}
	const read = provenance;
	if (!firsts) trackedProvenance.set(user, (firsts = new Map()));
	const first = firsts.get(provenance.username);
	if (!first) {
		if (firsts.size >= MAX_TRACKED_NAMES) {
			for (const name of firsts.keys()) {
				if (name === user.username) continue;
				firsts.delete(name);
				break;
			}
		}
		firsts.set(provenance.username, provenance);
	}
	// a record created under its name since is another principal's
	else if (first.recordless) provenance.recordless = true;
	else if (first.userStamp === null && provenance.userStamp !== null && provenance.userStamp !== UNREAD_RECORD) {
		provenance.recordless = false;
		firsts.set(provenance.username, provenance);
	} else if (first.userStamp !== null && (provenance.userStamp === null || provenance.userStamp === UNREAD_RECORD))
		provenance = first;
	else provenance.recordless = false;
	if (!provenance.recordless && !warnedRoleMismatches.has(user.username))
		warnOnStoredRoleMismatch(user, read.username === user.username ? read : undefined);
	return provenance;
}

function warnOnStoredRoleMismatch(user: User, seen?: UserProvenance): void {
	const admittedRoleId = user.role?.id;
	if (seen && admittedRoleId === seen.roleId) return;
	// `seen` may have been read before server.getUser resolved, so a mismatch is confirmed against a fresh read
	const own = userRecordVersions(user.username);
	// no live user or role record to re-read: re-authorization revokes it instead
	if (own.userStamp === null || own.userStamp === UNREAD_RECORD || own.roleStamp === null) return;
	if (admittedRoleId === own.roleId) return;
	harperLogger.warn(
		`server.getUser returned user '${printable(user.username)}' with role '${printable(admittedRoleId)}', but its hdb_user record has role '${printable(own.roleId)}': live subscriptions and MCP sessions re-authorize it by name and use role '${printable(own.roleId)}'`
	);
	if (warnedRoleMismatches.size >= MAX_WARNED_ROLE_MISMATCHES) warnedRoleMismatches = new Set();
	warnedRoleMismatches.add(user.username);
}

function printable(value: unknown): unknown {
	return typeof value === 'string' || typeof value === 'number' ? value : typeof value;
}

/**
 * The first lookup that checked `user` against `name`, or with no name, against its own name, else its
 * first: what a holder of the user itself (an MQTT connection) is checked against, since a later lookup's
 * read would certify a memoized user's stale role as current.
 */
function firstLookup(user: User, name: unknown = user?.username): UserProvenance | undefined {
	const firsts = trackedProvenance.get(user);
	return firsts && (firsts.get(name) ?? firsts.values().next().value);
}

/**
 * A copy whose `role` and `permission` the caller may replace (verifyPerms does) without touching `user`;
 * `isCurrentUser` checks it against `provenance`, what `trackUserRecords` returned for this lookup, or else
 * against the records `user` was built from.
 */
function cloneUserView(user: User, provenance?: UserProvenance, admission?: object): User {
	const clone: User = { ...user };
	if (user.role) clone.role = { ...user.role, permission: { ...user.role.permission } };
	provenance ??= (clone as any)[PROVENANCE] ?? firstLookup(user);
	if (provenance) (clone as any)[PROVENANCE] = provenance;
	if (admission) (clone as any)[CERTIFICATE_PRINCIPAL] = admission;
	return clone;
}

/**
 * `server.getUser` for a connection that holds its user (MQTT CONNECT), with a component's principal tracked
 * against the records read for its name before it resolved (`trackUserRecords`). It returns the component's
 * user itself, since a copy would lose its class's private fields, and puts on `admission` what the
 * connection is checked against, with the login's record. `resolver` is the server whose getUser resolves the login.
 */
function getTrackedUser(
	username: string,
	password: string | null,
	request?: unknown,
	admission?: ConnectionAdmission,
	resolver: { getUser: typeof server.getUser } = server
): Promise<User> {
	// not async, so a CONNECT the core lookup serves gets its promise with nothing added
	if (resolver.getUser === getUserImpl) return getUserImpl(username, password);
	return getComponentUser(username, password, request, admission, resolver);
}

async function getComponentUser(
	username: string,
	password: string | null,
	request: unknown,
	admission: ConnectionAdmission | undefined,
	resolver: { getUser: typeof server.getUser }
): Promise<User> {
	const versions = userRecordVersions(username);
	const user = await resolver.getUser(username, password, request as any);
	const provenance = trackUserRecords(user, versions);
	if (admission) admission.login = versions;
	if (admission && provenance) {
		const first = firstLookup(user, provenance.username);
		// lookups complete in any order, so one that read other records than the first may hold a role changed since
		admission.provenance =
			first.recordless || sameRecords(first, provenance)
				? first
				: { ...first, userStamp: UNREAD_RECORD, createdTime: provenance.createdTime };
	}
	return user;
}

function sameRecords(a: UserProvenance, b: UserProvenance): boolean {
	return a.roleId === b.roleId && isEqual(a.userStamp, b.userStamp) && isEqual(a.roleStamp, b.roleStamp);
}

function recordedProvenance(user: User, admitted?: UserProvenance): UserProvenance | undefined {
	return admitted ?? (user as any)?.[PROVENANCE] ?? firstLookup(user);
}

/**
 * Whether `isCurrentUser` answers for `user`'s own name, so a change to its records notifies its holders:
 * false for one resolved outside this module and not tracked, one checked against the login name that
 * admitted it under another, or one whose name has no record now but had one, which is re-read by name.
 * `admitted` is what its holder's own lookup recorded (`getTrackedUser`).
 */
function hasRecordProvenance(user: User, admitted?: UserProvenance): boolean {
	const provenance = recordedProvenance(user, admitted);
	return provenance?.username === user.username && (provenance.userStamp !== null || provenance.recordless === true);
}

/**
 * Whether a component's server.getUser built `user` with no hdb_user record for its name when it was
 * resolved (`trackUserRecords`). No record change can revoke it, and a record created later is another
 * principal's, so a holder never re-reads it by name.
 */
function isRecordlessPrincipal(user: User, admitted?: UserProvenance): boolean {
	return recordedProvenance(user, admitted)?.recordless === true;
}

/**
 * Whether an hdb_user record backed `user` when it was resolved, its own or the login name's that admitted it
 * (`admitted`, as for `hasRecordProvenance`); undefined when it has no record provenance (a scoped token, or a user
 * resolved outside this module and not tracked).
 */
function isRecordBacked(user: User, admitted?: UserProvenance): boolean | undefined {
	const provenance = recordedProvenance(user, admitted);
	return provenance && provenance.userStamp !== null;
}

/** The record of the name a login used, read before a component's `server.getUser` answered, maybe with another user. */
export type LoginRecord = Pick<UserProvenance, 'username' | 'roleId' | 'createdTime'>;

export interface ConnectionAdmission {
	provenance?: UserProvenance;
	login?: LoginRecord;
}

// on a principal a cache may hand to later requests, which its login's record must reach too
const LOGIN_RECORD = Symbol('login record');

function readLoginRecord(username: string): LoginRecord {
	const record = readUserRecord(username);
	return { username, roleId: record?.role, createdTime: record?.__createdtime__ };
}

function withLoginRecord(user: User, login: LoginRecord): User {
	(user as any)[LOGIN_RECORD] = login;
	return user;
}

export interface HeldAccount {
	username: string;
	createdTime: number | undefined;
}

/**
 * The records whose user, once disabled or dropped, may no longer use a connection that holds `user`: its own name's
 * and its login's. Names no record backed are left out, and so is what a shared user was resolved for under any other
 * name. The creation time never comes from a first lookup: a memoized user may since stand for a recreated account.
 */
function holdAccounts(
	user: User | undefined,
	{ provenance: admitted, login }: ConnectionAdmission = {}
): HeldAccount[] {
	if (!user?.username || isLocalPrincipal(user) || (user as any)._scopedToken) return [];
	login ??= (user as any)[LOGIN_RECORD];
	const names = new Set([user.username, login?.username]);
	const named = (read: UserProvenance | undefined) => (names.has(read?.username) ? read : undefined);
	const lookup = named(admitted ?? (user as any)[PROVENANCE]);
	const provenance = lookup ?? named(firstLookup(user)) ?? (login && named(firstLookup(user, login.username)));
	const accounts: HeldAccount[] = [];
	for (const username of names) {
		if (!username || (provenance?.recordless && username === user.username)) continue;
		const read = provenance?.username === username ? provenance : undefined;
		const loginRead = login?.username === username ? login : undefined;
		const record = readUserRecord(username);
		// a record that was read left its role id, even where a later lookup marked it UNREAD_RECORD
		if (!record && read?.roleId == null && loginRead?.roleId == null) continue;
		const createdTime = loginRead?.createdTime ?? (lookup && read?.createdTime) ?? record?.__createdtime__;
		accounts.push({ username, createdTime });
	}
	return accounts;
}

function readUserRecord(username: string): any {
	return readEntry(systemStore(USER_TABLE_NAME), username)?.value;
}

/** `record` is what `readUserRecord` returns now; another creation time is a new account of the same name. */
function isAccountEnded(held: HeldAccount, record: any): boolean {
	return !record?.active || (held.createdTime !== undefined && record.__createdtime__ !== held.createdTime);
}

function isAnyAccountEnded(accounts: HeldAccount[] = []): boolean {
	return accounts.some((held) => isAccountEnded(held, readUserRecord(held.username)));
}

/** Whether `error` is `findAndValidateUser` refusing an inactive user, which proves a record had the name. */
function isInactiveUserRejection(error: unknown): boolean {
	return isCredentialRejection(error) && (error as Error).message === AUTHENTICATION_ERROR_MSGS.USER_INACTIVE;
}

// holds the admission: the principal a certificate named, shared by every view of it
const CERTIFICATE_PRINCIPAL = Symbol('certificate principal');

/**
 * `user` marked as named by a verified client certificate, which live-subscription rechecks exempt from the role
 * requirement (#4062). The mark holds the admission, the principal it was set on, so every view of it shares one
 * identity; a by-name re-resolve that replaces such a principal must carry the admission to the fresh view
 * (`cloneUserView`, `withCertificateAdmission`), or it fails closed. Only the built-in resolver's view, new per call,
 * is marked in place: an override may hand the same object to a session or password lookup, so its result is copied,
 * and only when a copy loses nothing (`isPlainObject`).
 */
function certificatePrincipal<T>(user: T, getUser?: unknown): T {
	if (!user || typeof user !== 'object') return user;
	if (getUser === getUserImpl && (user as any)[PROVENANCE]) {
		(user as any)[CERTIFICATE_PRINCIPAL] = user;
		return user;
	}
	if (!isPlainObject(user) || hasHiddenProperty(user)) return user;
	const view: any = { ...user };
	view[CERTIFICATE_PRINCIPAL] = view;
	if (!view[PROVENANCE]) {
		const tracked = firstLookup(user as unknown as User, view.username);
		if (tracked) view[PROVENANCE] = { ...tracked, createdTime: undefined };
	}
	return view;
}

const nativeObjectSource = Function.prototype.toString.call(Object);

/**
 * An object literal, or an object with a null prototype. A literal's prototype is its realm's Object.prototype, and a
 * vm module loader's context has its own, recognized by its native Object constructor; a class's prototype, even one
 * that extends null, has its own constructor.
 */
function isPlainObject(value: object): boolean {
	const prototype = Object.getPrototypeOf(value);
	if (prototype === null || prototype === Object.prototype) return true;
	if (Object.getPrototypeOf(prototype) !== null || !Object.hasOwn(prototype, 'constructor')) return false;
	const constructor = prototype.constructor;
	return (
		typeof constructor === 'function' &&
		constructor.prototype === prototype &&
		Function.prototype.toString.call(constructor) === nativeObjectSource
	);
}

// a spread copies only own enumerable properties, so it would drop a non-enumerable authExpiresAt or role
function hasHiddenProperty(value: object): boolean {
	for (const key of Reflect.ownKeys(value)) if (!Object.prototype.propertyIsEnumerable.call(value, key)) return true;
	return false;
}

function isCertificatePrincipal(user: unknown): boolean {
	return certificateAdmission(user) !== undefined;
}

function certificateAdmission(user: unknown): object | undefined {
	const admission = (user as any)?.[CERTIFICATE_PRINCIPAL];
	return typeof admission === 'object' && admission !== null ? admission : undefined;
}

function withCertificateAdmission<T>(view: T, from: unknown): T {
	const admission = certificateAdmission(from);
	if (!admission || !view || typeof view !== 'object') return view;
	if (isRecordBacked(view as unknown as User) === true) roleRequirements.add(admission);
	return { ...view, [CERTIFICATE_PRINCIPAL]: admission };
}

// Certificate admissions a record was seen behind, and the subscription contexts that used them: every later
// subscription of such an admission, by any view of it (an MQTT session reuses its principal for every SUBSCRIBE; a
// recheck or an MCP refresh installs a new view), or on such a context needs a role, even once the record is dropped.
const roleRequirements = new WeakSet<object>();

function latchRoleRequirement(key: object): void {
	roleRequirements.add(key);
}

function isRoleRequirementLatched(key: unknown): boolean {
	return typeof key === 'object' && key !== null && roleRequirements.has(key);
}

/**
 * Whether the user and role records a user was built from are still the committed ones. A user with
 * no recorded versions (a scoped token, whose role it carries itself) is current.
 */
function isCurrentUser(user: User, admitted?: UserProvenance): boolean {
	const provenance = recordedProvenance(user, admitted);
	if (!provenance) return true;
	if (
		!provenance.identityProvider &&
		!isUnchanged(systemStore(USER_TABLE_NAME), provenance.username, provenance.userStamp)
	)
		return false;
	return (
		provenance.roleId == null || isUnchanged(systemStore(ROLE_TABLE_NAME), provenance.roleId, provenance.roleStamp)
	);
}

/**
 * Whether a record that `user`'s lookup (or first lookup) actually read has changed or been dropped since.
 * A tombstone found only after resolving under another name (`UNREAD_RECORD`) keeps `isCurrentUser` false so
 * the cache re-resolves and subscriptions recheck by name, without refusing logins during `logging.auditRetention`.
 */
function hasReadRecordChanged(user: User, admitted?: UserProvenance): boolean {
	const provenance = recordedProvenance(user, admitted);
	if (!provenance || provenance.userStamp === UNREAD_RECORD) return false;
	return !isCurrentUser(user, provenance);
}

// A dropped hdb_user record cannot become current on retry, so skip re-running server.getUser for it.
function canRetryChangedUser(user: User, admitted?: UserProvenance): boolean {
	const provenance = recordedProvenance(user, admitted);
	if (!provenance) return false;
	return provenance.userStamp === null || readEntry(systemStore(USER_TABLE_NAME), provenance.username) !== undefined;
}

/**
 * `simulate` maps each user to what the pending change would make it; undefined means removed.
 * Local view only — `system` is replicated, so a lagging node can approve what another rejects.
 */
async function assertActiveSuperUserRemains(simulate: (user: User) => User | undefined): Promise<void> {
	const users = await listUsers();
	if (!users) return;
	if (activeSuperUserRemains(users.values(), simulate)) return;
	throw new ClientError(HDB_ERROR_MSGS.LAST_SUPER_USER, HTTP_STATUS_CODES.CONFLICT);
}

/**
 * Finds the user and optionally validates the password; an inactive user is rejected.
 * @param {string} username
 * @param {string} pw
 * @param {boolean} validatePassword
 */
async function findAndValidateUser(username: string, pw?: string | null, validatePassword = true): Promise<User> {
	const entries = readUserEntries(username);
	const record = entries.user?.value;
	if (!record) {
		if (!validatePassword) return userView(username, entries);
		throw credentialRejectionError(AUTHENTICATION_ERROR_MSGS.GENERIC_AUTH_FAIL, HTTP_STATUS_CODES.UNAUTHORIZED);
	}

	if (!record.active)
		throw credentialRejectionError(AUTHENTICATION_ERROR_MSGS.USER_INACTIVE, HTTP_STATUS_CODES.UNAUTHORIZED);

	const user = userView(username, entries);

	if (validatePassword === true) {
		// if matches the cached hash immediately return (the fast path)
		if (passwordHashCache.get(pw) === record.password) return user;
		// if validates, cache the password
		else {
			let validated: boolean | Promise<boolean> = password.validate(
				record.password,
				pw,
				record.hash_function || password.HASH_FUNCTION.MD5
			); // if no hashFunction default to legacy MD5
			// argon2id hash validation is async so await it if it is a promise
			if (typeof validated === 'object' && (validated as Promise<boolean>)?.then) validated = await validated;
			if (validated === true) passwordHashCache.set(pw, record.password);
			else throw credentialRejectionError(AUTHENTICATION_ERROR_MSGS.GENERIC_AUTH_FAIL, HTTP_STATUS_CODES.UNAUTHORIZED);
		}
	}
	return user;
}

async function getSuperUser(): Promise<User | undefined> {
	for (const [username, user] of (await listUsers()) ?? []) {
		if (user.active === true && user.role?.permission?.super_user === true) return getUserWithRole(username);
	}
}

/** Primary keys of the hdb_user and hdb_role records changed since the previous notification. */
export interface UserChange {
	usernames: ReadonlySet<unknown>;
	roleIds: ReadonlySet<unknown>;
}

type UserChangeListener = (change?: UserChange) => void | Promise<void>;

const userChangeListeners: UserChangeListener[] = [];
const userChangeSubscriptions = new Map<string, { table: any; subscription: Promise<any>; opened?: any }>();
// tables whose subscription has been open before, so a new one follows a gap in notifications
const subscribedBefore = new Set<string>();
// null while nothing is pending; undefined once the pending batch lost its identities
let pendingUserChange: { usernames: Set<unknown>; roleIds: Set<unknown> } | null | undefined = null;
const MAX_CHANGE_IDS = 1000;
let notificationEpoch = 0;
let epochsIssued = 0;
let unauditedUserTableLogged = false;
const SUBSCRIBE_RETRY_MIN_MS = 1000;
const SUBSCRIBE_RETRY_MAX_MS = 60_000;
let subscribeRetryDelay = SUBSCRIBE_RETRY_MIN_MS;

/**
 * Calls `listener` on this thread after `system.hdb_user` or `system.hdb_role` changes, from any thread
 * or a replicated write, at most once per event-loop turn, with the changed records' primary keys. With
 * no `change`, which records changed is unknown: a whole-table event, an oversized batch, or a gap in
 * the table subscriptions. For consumers already holding a user (live subscriptions, MCP sessions);
 * lookups need no notification because they read the records.
 */
function onUserChange(listener: UserChangeListener): void {
	userChangeListeners.push(listener);
	if (userChangeListeners.length > 1) return;
	onUpdatedTable((table) => {
		if (table.databaseName === terms.SYSTEM_SCHEMA_NAME) subscribeToUserChanges(table);
	});
	for (const tableName of [USER_TABLE_NAME, ROLE_TABLE_NAME]) {
		const table = databases.system?.[tableName];
		if (table) subscribeToUserChanges(table);
	}
}

/**
 * 0 unless the hdb_user and hdb_role subscriptions are both open and have been delivered every record
 * committed since they opened; otherwise an id that changes each time they become so. A consumer that
 * saw the same non-zero epoch before and after a period was notified of every change in it. Always 0
 * where the storage engine cannot certify delivery (LMDB).
 */
function userChangeNotificationEpoch(): number {
	for (const tableName of [USER_TABLE_NAME, ROLE_TABLE_NAME]) {
		const opened = userChangeSubscriptions.get(tableName)?.opened;
		if (!opened || !deliveryCertified(opened)) return 0;
	}
	return notificationEpoch;
}

function updateNotificationEpoch(): void {
	const open =
		userChangeSubscriptions.get(USER_TABLE_NAME)?.opened && userChangeSubscriptions.get(ROLE_TABLE_NAME)?.opened;
	if (!open) notificationEpoch = 0;
	else if (notificationEpoch === 0) notificationEpoch = ++epochsIssued;
}

function subscribeToUserChanges(table): void {
	const { tableName } = table;
	if (tableName !== USER_TABLE_NAME && tableName !== ROLE_TABLE_NAME) return;
	const previous = userChangeSubscriptions.get(tableName);
	if (previous?.table === table) return;
	userChangeSubscriptions.delete(tableName);
	updateNotificationEpoch();
	previous?.subscription.then(
		(subscription) => subscription?.end?.(),
		() => {}
	);
	// Subscribing to an unaudited table would enable and persist auditing on it
	if (!table.audit) {
		if (!unauditedUserTableLogged) {
			unauditedUserTableLogged = true;
			logger.info(
				`system.${tableName} is not audited, so live subscriptions and MCP sessions are not notified of user or role changes`
			);
		}
		return;
	}
	const noteChange = tableName === USER_TABLE_NAME ? 'usernames' : 'roleIds';
	// outside any request context, which the subscription would otherwise adopt for its lifetime
	const subscription = contextStorage.exit(() =>
		table.subscribe({
			listener: (event) => scheduleUserChangeNotification(noteChange, event?.id),
			omitCurrent: true,
			// certifies to userChangeNotificationEpoch that no committed change was skipped
			reportProgress: true,
		})
	);
	const state: { table: any; subscription: Promise<any>; opened?: any } = { table, subscription };
	userChangeSubscriptions.set(tableName, state);
	const isCurrent = () => userChangeSubscriptions.get(tableName) === state;
	const resubscribeLater = () => {
		setTimeout(() => {
			if (databases.system?.[tableName] === table) subscribeToUserChanges(table);
		}, subscribeRetryDelay).unref();
		subscribeRetryDelay = Math.min(subscribeRetryDelay * 2, SUBSCRIBE_RETRY_MAX_MS);
	};
	subscription.then(
		(opened) => {
			if (!isCurrent()) return;
			const openedAt = Date.now();
			const onClosed = () => {
				if (!isCurrent()) return;
				userChangeSubscriptions.delete(tableName);
				updateNotificationEpoch();
				// one that closes on every event keeps backing off, since each reopen rechecks everything
				if (Date.now() - openedAt >= SUBSCRIBE_RETRY_MAX_MS) subscribeRetryDelay = SUBSCRIBE_RETRY_MIN_MS;
				resubscribeLater();
			};
			if (opened.closed) return onClosed();
			// the broadcaster closes subscribers when their database closes or changes generation, and a
			// progress-reporting one when an event fails to deliver
			opened.on('close', onClosed);
			state.opened = opened;
			updateNotificationEpoch();
			if (subscribedBefore.has(tableName)) scheduleUserChangeNotification();
			else subscribedBefore.add(tableName);
		},
		(error) => {
			if (!isCurrent()) return;
			userChangeSubscriptions.delete(tableName);
			logger.error(`Failed to subscribe to system.${tableName} for user changes; retrying`, error);
			resubscribeLater();
		}
	);
}

/** With no `kind`, or an event with no record id, which records changed is unknown. */
function scheduleUserChangeNotification(kind?: 'usernames' | 'roleIds', id?: unknown): void {
	if (pendingUserChange === null) {
		pendingUserChange = { usernames: new Set(), roleIds: new Set() };
		setImmediate(notifyUserChangeListeners);
	}
	if (pendingUserChange === undefined) return;
	if (kind === undefined || id == null) pendingUserChange = undefined;
	else {
		pendingUserChange[kind].add(id);
		if (pendingUserChange.usernames.size + pendingUserChange.roleIds.size > MAX_CHANGE_IDS)
			pendingUserChange = undefined;
	}
}

function notifyUserChangeListeners(): void {
	const change = pendingUserChange ?? undefined;
	pendingUserChange = null;
	for (const listener of userChangeListeners) {
		try {
			const result: any = listener(change);
			if (typeof result?.catch === 'function')
				result.catch((error) => logger.error('User change listener failed', error));
		} catch (error) {
			logger.error('User change listener failed', error);
		}
	}
}

/** Test-only: the open hdb_user or hdb_role subscription behind `onUserChange`. */
export function _userChangeSubscription(tableName: string): any {
	return userChangeSubscriptions.get(tableName)?.opened;
}

let invalidateCallbacks = [];
function invalidateUserImpl(user: User | any) {
	for (let callback of invalidateCallbacks) {
		try {
			callback(user);
		} catch (error) {
			harperLogger.error('Error invalidating user', error);
		}
	}
}

function onInvalidatedUserImpl(callback) {
	invalidateCallbacks.push(callback);
}

server.getUser = getUserImpl;
server.authenticateUser = authenticateUserImpl;
server.onInvalidatedUser = onInvalidatedUserImpl;
(server as any).invalidateUser = invalidateUserImpl;
