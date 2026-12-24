/**
 * This module contains common variables/values that will be used across the project.
 * Using these constant values helps with consistency across the project.
 *
 * All variables should use a JSDoc comment to explain what it is, and any objects should be marked as `as const` for better type checking.
 */

/** Old Harper Root Config File */
export const HDB_CONFIG_FILE = 'harperdb-config.yaml';
/** Harper Root Config File */
export const HARPER_CONFIG_FILE = 'harper-config.yaml';
/** Harper Default Config File */
export const HDB_DEFAULT_CONFIG_FILE = 'defaultConfig.yaml';
/** Harper Root Directory Name */
export const HDB_ROOT_DIR_NAME = 'harper';

/**
 * The peer an operation was forwarded from, set by `server.operation` from its context. A symbol, so a
 * JSON request body cannot claim it.
 */
export const REPLICATED_FROM = Symbol('replicatedFrom');
/** Harper Component Config File */
export const HDB_COMPONENT_CONFIG_FILE = 'config.yaml';
/** The config file names a component may use, in the order componentLoader looks for them; the first present wins. */
export const COMPONENT_CONFIG_FILES = [HARPER_CONFIG_FILE, HDB_CONFIG_FILE, HDB_COMPONENT_CONFIG_FILE] as const;

/** Name of the Harper Process Script */
export const HDB_PROC_NAME = 'harper.js';
/** Name of the Harper Restart Script */
export const HDB_RESTART_SCRIPT = 'restartHdb.js';

/** Harper Process Descriptor */
const HDB_PROC_DESCRIPTOR = 'Harper';
/** Custom Function Process Descriptor */
const CUSTOM_FUNCTION_PROC_DESCRIPTOR = 'Custom Functions';

/**
 * Process Descriptor Map
 *
 * Used throughout the project to map process descriptors to their respective process names.
 */
export const PROCESS_DESCRIPTORS = {
	HDB: HDB_PROC_DESCRIPTOR,
	CUSTOM_FUNCTIONS: CUSTOM_FUNCTION_PROC_DESCRIPTOR,
	RESTART_HDB: 'Restart HDB',
	INSTALL: 'Install',
	RUN: 'Run',
	STOP: 'Stop',
	UPGRADE: 'Upgrade',
	REGISTER: 'Register',
	JOB: 'Job',
} as const;

/**
 * Process Services Map
 *
 * These are the services that the Harper process provides.
 * This object is used primarily in the restart workflow to determine which services to restart.
 */
export const HDB_PROCESS_SERVICES = {
	'harperdb': HDB_PROC_DESCRIPTOR,
	'custom functions': CUSTOM_FUNCTION_PROC_DESCRIPTOR,
	'custom_functions': CUSTOM_FUNCTION_PROC_DESCRIPTOR,
	'http_workers': 'http_workers',
	'http': 'http',
} as const;

/** Harper Process Identifier File Name */
export const HDB_PID_FILE = 'hdb.pid';
/** Default database name */
export const DEFAULT_DATABASE_NAME = 'data';

/** Log File Names */
export const LOG_NAMES = {
	HDB: 'hdb.log',
} as const;

/** Log Levels */
export const LOG_LEVELS = {
	NOTIFY: 'notify',
	FATAL: 'fatal',
	ERROR: 'error',
	WARN: 'warn',
	INFO: 'info',
	DEBUG: 'debug',
	TRACE: 'trace',
} as const;

/** Launch Service script paths */
export const LAUNCH_SERVICE_SCRIPTS = {
	MAIN: 'dist/bin/harper.js',
} as const;

/**
 * Special boolean role flags validated as role types (not database permissions).
 * `cluster_user` belongs here alongside `super_user`: role validation checks both
 * are booleans (SU_CU_ROLE_BOOLEAN_ERROR), and without it a non-boolean
 * `cluster_user` falls through to database validation and reports a misleading
 * "database 'cluster_user' does not exist" error (harper#1016).
 */
export const ROLE_TYPES_ENUM = {
	SUPER_USER: 'super_user',
	CLUSTER_USER: 'cluster_user',
} as const;

/**
 * Named permission flags that live in a role's `permission` object alongside
 * per-database permission blocks, which are keyed by database name. A database
 * named after one of these flags collides with it — the role parser cannot tell
 * a `super_user` flag from a `super_user` database's permissions — producing
 * undefined behavior, so these are rejected as database/schema identifiers
 * (harper#1016). Keep in sync with `UserRoleNamedPermissions` in security/user.ts.
 * `access` is deliberately NOT here: roles.ts strips it out of `permission`
 * before persistence (scoped-delegation), so it never collides at runtime.
 */
export const RESERVED_DATABASE_NAMES = [
	'super_user',
	'cluster_user',
	'structure_user',
	'operations',
	'_expandedOperations',
	'component_deploy',
] as const;

/** Keys that address a plain object's prototype rather than an own entry; refused as new database and table names. */
export const PROTOTYPE_POLLUTING_NAMES = ['__proto__', 'constructor', 'prototype'] as const;

/** Email address for support requests */
export const HDB_SUPPORT_ADDRESS = 'support@harperdb.io';

/** Support Help Message */
export const SUPPORT_HELP_MSG = `For support, please submit a request at https://harperdbhelp.zendesk.com/hc/en-us/requests/new or contact ${HDB_SUPPORT_ADDRESS}`;
/** Message when records cannot be found for a DELETE operation */
export const SEARCH_NOT_FOUND_MESSAGE = 'None of the specified records were found.';

// TODO: The following unicode/regex terms seem pointless, and could be removed.
// Singular character codes and basic regex patterns should be included inline where they are used.
// These are not likely to ever change and don't need to be extrapolated into variables

/** Unicode for the `.` character */
export const UNICODE_PERIOD = 'U+002E';
/** Regex for matching the `/` character */
export const FORWARD_SLASH_REGEX = /\//g;
/** Unicode for the `/` character */
export const UNICODE_FORWARD_SLASH = 'U+002F';
/** Regex for matching an escaped `/` character */
export const ESCAPED_FORWARD_SLASH_REGEX = /U\+002F/g;

/** Name of the System schema */
export const SYSTEM_SCHEMA_NAME = 'system';

/** Harper Home directory */
export const HDB_HOME_DIR_NAME = '.harperdb';

/** License Key directory */
export const LICENSE_KEY_DIR_NAME = 'keys';

/** Git deploy key directory under rootPath (keys written by Harper Pro's `add_ssh_key`) */
export const SSH_KEY_DIR_NAME = 'ssh';

/** Harper Boot Properties file name */
export const BOOT_PROPS_FILE_NAME = 'hdb_boot_properties.file';

/** Restart timeout (milliseconds) */
export const RESTART_TIMEOUT_MS = 60000;

/** Largest delay Node's setTimeout accepts (2^31 - 1 ms, ~24.8 days); larger values silently coerce to 1ms */
export const MAX_SET_TIMEOUT_MS = 2147483647;

/** Harper File Permissions Mode */
export const HDB_FILE_PERMISSIONS = 0o700;

export const SECRET_FILE_PERMISSIONS = 0o600;

/** Smallest `threads.maxHeapMemory` (MB) a worker thread is accepted on — see server/threads/threadHeapMemory.ts */
export const MIN_THREAD_HEAP_MEMORY_MB = 64;

/** Database directory */
export const DATABASES_DIR_NAME = 'database';
/** Suffix for in-progress LMDB→RocksDB migration staging directories: excluded from database
 * discovery, atomically renamed into place only after the migration fully verifies (harper#2012) */
export const MIGRATING_DIR_SUFFIX = '.migrating';
/** Legacy Database directory */
export const LEGACY_DATABASES_DIR_NAME = 'schema';
/** Transaction directory */
export const TRANSACTIONS_DIR_NAME = 'transactions';
/** Backup directory (config-file backups and managed RocksDB database backups) */
export const BACKUP_DIR_NAME = 'backup';

/** Key for specifying process specific environment variables */
export const PROCESS_NAME_ENV_PROP = 'PROCESS_NAME';

/** Boot sequence property parameters */
export const BOOT_PROP_PARAMS = {
	SETTINGS_PATH_KEY: 'settings_path',
} as const;

/** Installation prompt map */
export const INSTALL_PROMPTS = {
	HDB_ADMIN_USERNAME: 'HDB_ADMIN_USERNAME',
	HDB_ADMIN_PASSWORD: 'HDB_ADMIN_PASSWORD',
	OPERATIONSAPI_ROOT: 'OPERATIONSAPI_ROOT',
	ROOTPATH: 'ROOTPATH',
	NODE_HOSTNAME: 'NODE_HOSTNAME',
	REPLICATION_HOSTNAME: 'REPLICATION_HOSTNAME',
	HDB_CONFIG: 'HDB_CONFIG',
	DEFAULTS_MODE: 'DEFAULTS_MODE',
	STORAGE_ENGINE: 'STORAGE_ENGINE',
} as const;

/** Insert operation max character size */
export const INSERT_MAX_CHARACTER_SIZE = 250;

/** Upgrade JSON field map */
export const UPGRADE_JSON_FIELD_NAMES_ENUM = {
	DATA_VERSION: 'data_version',
	UPGRADE_VERSION: 'upgrade_version',
} as const;

/**
 * Set by the Fastify injection on Bun and uWS, whose mock socket always reports 127.0.0.1, and stripped
 * from client headers there; read by set_network_access's lockout check.
 */
export const INTERNAL_CLIENT_ADDRESS_HEADER = 'x-harper-internal-client-address';

/** System table names */
export const SYSTEM_TABLE_NAMES = {
	JOB_TABLE_NAME: 'hdb_job',
	NODE_TABLE_NAME: 'hdb_nodes',
	ATTRIBUTE_TABLE_NAME: 'hdb_attribute',
	LICENSE_TABLE_NAME: 'hdb_license',
	ROLE_TABLE_NAME: 'hdb_role',
	SCHEMA_TABLE_NAME: 'hdb_schema',
	TABLE_TABLE_NAME: 'hdb_table',
	USER_TABLE_NAME: 'hdb_user',
	INFO_TABLE_NAME: 'hdb_info',
	DEPLOYMENT_TABLE_NAME: 'hdb_deployment',
	RESIDENCY_SLOTS_TABLE_NAME: 'hdb_residency_slots',
	AGENT_SESSION_TABLE_NAME: 'hdb_agent_session',
	SECRET_TABLE_NAME: 'hdb_secret',
	OIDC_TRUST_TABLE_NAME: 'hdb_oidc_trust',
	OIDC_TOKEN_USE_TABLE_NAME: 'hdb_oidc_token_use',
	MODEL_DECISIONS_TABLE_NAME: 'hdb_model_decisions',
	MODEL_OUTCOMES_TABLE_NAME: 'hdb_model_outcomes',
	MODEL_CALIBRATIONS_TABLE_NAME: 'hdb_model_calibrations',
	NETWORK_ACCESS_TABLE_NAME: 'hdb_network_access',
	IDENTITY_PROVIDER_TABLE_NAME: 'hdb_identity_provider',
} as const;

/** Hash attribute for the system info table */
export const INFO_TABLE_HASH_ATTRIBUTE = 'info_id';

/** System default attributes */
export const SYSTEM_DEFAULT_ATTRIBUTE_NAMES = {
	ATTR_ATTRIBUTE_KEY: 'attribute',
	ATTR_CREATEDDATE_KEY: 'createddate',
	ATTR_HASH_ATTRIBUTE_KEY: 'hash_attribute',
	ATTR_ID_KEY: 'id',
	ATTR_NAME_KEY: 'name',
	ATTR_PASSWORD_KEY: 'password',
	ATTR_RESIDENCE_KEY: 'residence',
	ATTR_ROLE_KEY: 'role',
	ATTR_SCHEMA_KEY: 'schema',
	ATTR_SCHEMA_TABLE_KEY: 'schema_table',
	ATTR_TABLE_KEY: 'table',
	ATTR_USERNAME_KEY: 'username',
} as const;

/** Describes the available statuses for jobs */
export const JOB_STATUS_ENUM = {
	CREATED: 'CREATED',
	IN_PROGRESS: 'IN_PROGRESS',
	COMPLETE: 'COMPLETE',
	ERROR: 'ERROR',
} as const;

/** Operations */
export const OPERATIONS_ENUM = {
	INSERT: 'insert',
	UPDATE: 'update',
	UPSERT: 'upsert',
	PUT: 'put',
	SEARCH_BY_CONDITIONS: 'search_by_conditions',
	SEARCH_BY_HASH: 'search_by_hash',
	SEARCH_BY_ID: 'search_by_id',
	SEARCH_BY_VALUE: 'search_by_value',
	SEARCH: 'search',
	SQL: 'sql',
	CSV_DATA_LOAD: 'csv_data_load',
	CSV_FILE_LOAD: 'csv_file_load',
	CSV_URL_LOAD: 'csv_url_load',
	CREATE_SCHEMA: 'create_schema',
	CREATE_DATABASE: 'create_database',
	CREATE_TABLE: 'create_table',
	CREATE_ATTRIBUTE: 'create_attribute',
	DROP_SCHEMA: 'drop_schema',
	DROP_DATABASE: 'drop_database',
	DROP_TABLE: 'drop_table',
	DESCRIBE_SCHEMA: 'describe_schema',
	DESCRIBE_DATABASE: 'describe_database',
	DESCRIBE_TABLE: 'describe_table',
	DESCRIBE_ALL: 'describe_all',
	DESCRIBE_METRIC: 'describe_metric',
	DELETE: 'delete',
	ADD_USER: 'add_user',
	ALTER_USER: 'alter_user',
	DROP_USER: 'drop_user',
	LIST_USERS: 'list_users',
	LIST_ROLES: 'list_roles',
	ADD_ROLE: 'add_role',
	ALTER_ROLE: 'alter_role',
	DROP_ROLE: 'drop_role',
	USER_INFO: 'user_info',
	READ_LOG: 'read_log',
	ADD_NODE: 'add_node',
	UPDATE_NODE: 'update_node',
	SET_NODE_REPLICATION: 'set_node_replication',
	EXPORT_TO_S3: 'export_to_s3',
	IMPORT_FROM_S3: 'import_from_s3',
	DELETE_FILES_BEFORE: 'delete_files_before',
	DELETE_RECORDS_BEFORE: 'delete_records_before',
	EXPORT_LOCAL: 'export_local',
	SEARCH_JOBS_BY_START_DATE: 'search_jobs_by_start_date',
	GET_JOB: 'get_job',
	DELETE_JOB: 'delete_job',
	UPDATE_JOB: 'update_job',
	REGISTRATION_INFO: 'registration_info',
	GET_STUDIO_CONFIGURATION: 'get_studio_configuration',
	SET_CONFIGURATION: 'set_configuration',
	DROP_ATTRIBUTE: 'drop_attribute',
	RESTART: 'restart',
	RESTART_SERVICE: 'restart_service',
	CATCHUP: 'catchup',
	SYSTEM_INFORMATION: 'system_information',
	DELETE_AUDIT_LOGS_BEFORE: 'delete_audit_logs_before',
	READ_AUDIT_LOG: 'read_audit_log',
	CREATE_AUTHENTICATION_TOKENS: 'create_authentication_tokens',
	LOGIN: 'login',
	LOGOUT: 'logout',
	REFRESH_OPERATION_TOKEN: 'refresh_operation_token',
	GET_CONFIGURATION: 'get_configuration',
	CUSTOM_FUNCTIONS_STATUS: 'custom_functions_status',
	GET_CUSTOM_FUNCTIONS: 'get_custom_functions',
	GET_CUSTOM_FUNCTION: 'get_custom_function',
	SET_CUSTOM_FUNCTION: 'set_custom_function',
	GET_COMPONENTS: 'get_components',
	GET_COMPONENT_FILE: 'get_component_file',
	SET_COMPONENT_FILE: 'set_component_file',
	GET_ENV_KEYS: 'get_env_keys',
	SET_ENV_VALUE: 'set_env_value',
	DELETE_ENV_VALUE: 'delete_env_value',
	DROP_COMPONENT: 'drop_component',
	DROP_CUSTOM_FUNCTION: 'drop_custom_function',
	ADD_CUSTOM_FUNCTION_PROJECT: 'add_custom_function_project',
	ADD_COMPONENT: 'add_component',
	DROP_CUSTOM_FUNCTION_PROJECT: 'drop_custom_function_project',
	PACKAGE_CUSTOM_FUNCTION_PROJECT: 'package_custom_function_project',
	DEPLOY_CUSTOM_FUNCTION_PROJECT: 'deploy_custom_function_project',
	PACKAGE_COMPONENT: 'package_component',
	DEPLOY_COMPONENT: 'deploy_component',
	READ_TRANSACTION_LOG: 'read_transaction_log',
	DELETE_TRANSACTION_LOGS_BEFORE: 'delete_transaction_logs_before',
	INSTALL_NODE_MODULES: 'install_node_modules',
	AUDIT_NODE_MODULES: 'audit_node_modules',
	PURGE_STREAM: 'purge_stream',
	GET_BACKUP: 'get_backup',
	CREATE_BACKUP: 'create_backup',
	LIST_BACKUPS: 'list_backups',
	VERIFY_BACKUP: 'verify_backup',
	DELETE_BACKUP: 'delete_backup',
	PURGE_BACKUPS: 'purge_backups',
	RESTORE_BACKUP: 'restore_backup',
	// the upload of an archive: a server that predates it refuses it, where restore_backup would ignore the archive
	RESTORE_BACKUP_ARCHIVE: 'restore_backup_archive',
	CLEANUP_ORPHAN_BLOBS: 'cleanup_orphan_blobs',
	GET_ANALYTICS: 'get_analytics',
	LIST_METRICS: 'list_metrics',
	GET_STATUS: 'get_status',
	SET_STATUS: 'set_status',
	CLEAR_STATUS: 'clear_status',
	ACTIVATE_FEATURES: 'activate_features',
	LIST_DEPLOYMENTS: 'list_deployments',
	GET_DEPLOYMENT: 'get_deployment',
	LIST_RELEASES: 'list_releases',
	SET_SECRET: 'set_secret',
	GRANT_SECRET: 'grant_secret',
	REVOKE_SECRET: 'revoke_secret',
	LIST_SECRETS: 'list_secrets',
	DELETE_SECRET: 'delete_secret',
	GET_SECRETS_PUBLIC_KEY: 'get_secrets_public_key',
	ENCRYPTED_OPERATION: 'encrypted_operation',
	ADD_OIDC_TRUST: 'add_oidc_trust',
	LIST_OIDC_TRUST: 'list_oidc_trust',
	DROP_OIDC_TRUST: 'drop_oidc_trust',
	ADD_IDENTITY_PROVIDER: 'add_identity_provider',
	LIST_IDENTITY_PROVIDERS: 'list_identity_providers',
	DROP_IDENTITY_PROVIDER: 'drop_identity_provider',
	EXCHANGE_OIDC_TOKEN: 'exchange_oidc_token',
	ENABLE_PREVIEWS: 'enable_previews',
	DISABLE_PREVIEWS: 'disable_previews',
	FENCE_PREVIEW_RELEASES: 'fence_preview_releases',
	GET_PREVIEW_POLICY: 'get_preview_policy',
	SET_NETWORK_ACCESS: 'set_network_access',
	GET_NETWORK_ACCESS: 'get_network_access',
	GET_DEPLOYMENT_PAYLOAD: 'get_deployment_payload',
	DELETE_DEPLOYMENT_PAYLOAD: 'delete_deployment_payload',
	AGENT_PROMPT: 'agent_prompt',
	GET_AGENT_SESSION: 'get_agent_session',
	LIST_AGENT_SESSIONS: 'list_agent_sessions',
	CANCEL_AGENT_RUN: 'cancel_agent_run',
	APPROVE_AGENT_ACTION: 'approve_agent_action',
	SET_AGENT_CONFIG: 'set_agent_config',
	GET_AGENT_CONFIG: 'get_agent_config',
} as const;

/**
 * Operations whose handler returns a raw byte stream (`Readable`) for the operations HTTP API, so a
 * caller that cannot relay a stream (MCP, `encrypted_operation`) must refuse them BEFORE dispatch:
 * these producers acquire real resources (an open fd, an LMDB read transaction) before or independent
 * of the stream being consumed, and destroying an unconsumed stream does not reliably run their
 * cleanup. `get_backup`'s LMDB path (`lmdbGetBackup.js`) opens its fd and read transaction, then
 * returns `Readable.from(asyncGenerator)`; `.return()` on a never-iterated async generator resolves to
 * `done` and skips its body, including the `readTxn.done()` cleanup, so both leak on every refused call.
 */
export const STREAMING_RESPONSE_OPERATIONS: ReadonlySet<string> = new Set([
	OPERATIONS_ENUM.GET_BACKUP,
	OPERATIONS_ENUM.GET_DEPLOYMENT_PAYLOAD,
]);

/** Defines valid file types that we are able to handle in 'import_from_s3' ops */
export const VALID_S3_FILE_TYPES = {
	CSV: '.csv',
	JSON: '.json',
} as const;

/** Defines the keys required in a request body for accessing a S3 bucket */
export const S3_BUCKET_AUTH_KEYS = {
	AWS_ACCESS_KEY: 'aws_access_key_id',
	AWS_SECRET: 'aws_secret_access_key',
	AWS_BUCKET: 'bucket',
	AWS_FILE_KEY: 'key',
	REGION: 'region',
} as const;

/**
 * Defines valid SQL operations to be used in the processAST method - this ensure we have appropriate unit test coverage
 * for all SQL operations that are dynamically set after the chooseOperation method which behaves differently for the evaluateSQL operation.
 */
export const VALID_SQL_OPS_ENUM = {
	SELECT: 'select',
	INSERT: 'insert',
	UPDATE: 'update',
	DELETE: 'delete',
} as const;

/** Available service actions */
export const SERVICE_ACTIONS_ENUM = {
	DEV: 'dev',
	RUN: 'run',
	START: 'start',
	INSTALL: 'install',
	STOP: 'stop',
	RESTART: 'restart',
	VERSION: 'version',
	UPGRADE: 'upgrade',
	HELP: 'help',
	STATUS: 'status',
	LOGIN: 'login',
	LOGOUT: 'logout',
	OPERATION: 'operation',
	RENEWCERTS: 'renew-certs',
	COPYDB: 'copy-db',
	MCP: 'mcp',
	AGENT: 'agent',
	CHAT: 'chat',
	PREVIEW: 'preview',
} as const;

/** describes the Geo Conversion types */
export const GEO_CONVERSION_ENUM = {
	point: 'point',
	lineString: 'lineString',
	multiLineString: 'multiLineString',
	multiPoint: 'multiPoint',
	multiPolygon: 'multiPolygon',
	polygon: 'polygon',
} as const;

/**
 * These values are relics of before the config was converted to yaml.
 * The should no longer be used. Instead use CONFIG_PARAMS.
 */
export const HDB_SETTINGS_NAMES = {
	HDB_ROOT_KEY: 'HDB_ROOT',
	SERVER_PORT_KEY: 'SERVER_PORT',
	CERT_KEY: 'CERTIFICATE',
	PRIVATE_KEY_KEY: 'PRIVATE_KEY',
	HTTP_SECURE_ENABLED_KEY: 'HTTPS_ON',
	CORS_ENABLED_KEY: 'CORS_ON',
	CORS_WHITELIST_KEY: 'CORS_WHITELIST',
	LOG_LEVEL_KEY: 'LOG_LEVEL',
	LOGGER_KEY: 'LOGGER',
	LOG_PATH_KEY: 'LOG_PATH',
	LOG_ROTATE: 'LOG_ROTATE',
	LOG_ROTATE_MAX_SIZE: 'LOG_ROTATE_MAX_SIZE',
	LOG_ROTATE_RETAIN: 'LOG_ROTATE_RETAIN',
	LOG_ROTATE_COMPRESS: 'LOG_ROTATE_COMPRESS',
	LOG_ROTATE_DATE_FORMAT: 'LOG_ROTATE_DATE_FORMAT',
	LOG_ROTATE_ROTATE_MODULE: 'LOG_ROTATE_ROTATE_MODULE',
	LOG_ROTATE_WORKER_INTERVAL: 'LOG_ROTATE_WORKER_INTERVAL',
	LOG_ROTATE_ROTATE_INTERVAL: 'LOG_ROTATE_ROTATE_INTERVAL',
	LOG_ROTATE_TIMEZONE: 'LOG_ROTATE_TIMEZONE',
	LOG_DAILY_ROTATE_KEY: 'LOG_DAILY_ROTATE',
	LOG_MAX_DAILY_FILES_KEY: 'LOG_MAX_DAILY_FILES',
	PROPS_ENV_KEY: 'NODE_ENV',
	SETTINGS_PATH_KEY: 'settings_path', // This value is used in the boot prop file not the settings file. It should stay lowercase.
	ALLOW_SELF_SIGNED_SSL_CERTS: 'ALLOW_SELF_SIGNED_SSL_CERTS',
	MAX_HDB_PROCESSES: 'MAX_HDB_PROCESSES',
	INSTALL_USER: 'install_user', // This value is used in the boot prop file not the settings file. It should stay lowercase.
	SERVER_TIMEOUT_KEY: 'SERVER_TIMEOUT_MS',
	SERVER_KEEP_ALIVE_TIMEOUT_KEY: 'SERVER_KEEP_ALIVE_TIMEOUT',
	SERVER_HEADERS_TIMEOUT_KEY: 'SERVER_HEADERS_TIMEOUT',
	DISABLE_TRANSACTION_LOG_KEY: 'DISABLE_TRANSACTION_LOG',
	OPERATION_TOKEN_TIMEOUT_KEY: 'OPERATION_TOKEN_TIMEOUT',
	REFRESH_TOKEN_TIMEOUT_KEY: 'REFRESH_TOKEN_TIMEOUT',
	CUSTOM_FUNCTIONS_ENABLED_KEY: 'CUSTOM_FUNCTIONS',
	CUSTOM_FUNCTIONS_PORT_KEY: 'CUSTOM_FUNCTIONS_PORT',
	CUSTOM_FUNCTIONS_DIRECTORY_KEY: 'CUSTOM_FUNCTIONS_DIRECTORY',
	MAX_CUSTOM_FUNCTION_PROCESSES: 'MAX_CUSTOM_FUNCTION_PROCESSES',
	LOG_TO_FILE: 'LOG_TO_FILE',
	LOG_TO_STDSTREAMS: 'LOG_TO_STDSTREAMS',
	RUN_IN_FOREGROUND: 'RUN_IN_FOREGROUND',
	LOCAL_STUDIO_ON: 'LOCAL_STUDIO_ON',
	STORAGE_WRITE_ASYNC: 'STORAGE_WRITE_ASYNC',
} as const;

/** Legacy configuration parameters */
export const LEGACY_CONFIG_PARAMS = {
	CUSTOMFUNCTIONS_ENABLED: 'customFunctions_enabled',
	CUSTOMFUNCTIONS_NETWORK_PORT: 'customFunctions_network_port',
	CUSTOMFUNCTIONS_TLS_CERTIFICATE: 'customFunctions_tls_certificate',
	CUSTOMFUNCTIONS_NETWORK_CORS: 'customFunctions_network_cors',
	CUSTOMFUNCTIONS_NETWORK_CORSACCESSLIST: 'customFunctions_network_corsAccessList',
	CUSTOMFUNCTIONS_NETWORK_HEADERSTIMEOUT: 'customFunctions_network_headersTimeout',
	CUSTOMFUNCTIONS_NETWORK_HTTPS: 'customFunctions_network_https',
	CUSTOMFUNCTIONS_NETWORK_KEEPALIVETIMEOUT: 'customFunctions_network_keepAliveTimeout',
	CUSTOMFUNCTIONS_TLS_PRIVATEKEY: 'customFunctions_tls_privateKey',
	CUSTOMFUNCTIONS_TLS_CERT_AUTH: 'customFunctions_tls_certificateAuthority',
	CUSTOMFUNCTIONS_NETWORK_TIMEOUT: 'customFunctions_network_timeout',
	CUSTOMFUNCTIONS_NODEENV: 'customFunctions_nodeEnv',
	CUSTOMFUNCTIONS_ROOT: 'customFunctions_root',
} as const;

/**
 * All configuration parameters for Harper
 *
 * If a param is added to config it must also be added here. `env.get`, per-key env vars, CLI flags and
 * set_configuration resolve a name only through this registry: an unregistered param reads as `undefined`
 * even when the config file sets it, and none of the other three can set it by name.
 */
export const CONFIG_PARAMS = {
	ANALYTICS_AGGREGATEPERIOD: 'analytics_aggregatePeriod',
	ANALYTICS_FULL_TEXT: 'analytics_fullText',
	ANALYTICS_FULL_TEXT_ENABLED: 'analytics_fullText_enabled',
	ANALYTICS_FULL_TEXT_INTERVAL_MILLISECONDS: 'analytics_fullText_intervalMilliseconds',
	ANALYTICS_FULL_TEXT_HISTOGRAMS: 'analytics_fullText_histograms',
	ANALYTICS_FULL_TEXT_SNAPSHOT_BYTES: 'analytics_fullText_snapshotBytes',
	ANALYTICS_AGGREGATERETENTIONMS: 'analytics_aggregateRetentionMs',
	ANALYTICS_HISTORY: 'analytics_history',
	ANALYTICS_HISTORYFINESTPERIOD: 'analytics_historyFinestPeriod',
	ANALYTICS_HISTORYFINESTRETENTION: 'analytics_historyFinestRetention',
	ANALYTICS_HISTORYTIERS: 'analytics_historyTiers',
	ANALYTICS_METRICSHOST: 'analytics_metricsHost',
	ANALYTICS_METRICSPORT: 'analytics_metricsPort',
	ANALYTICS_RAWRETENTIONMS: 'analytics_rawRetentionMs',
	ANALYTICS_REPLICATE: 'analytics_replicate',
	ANALYTICS_STORAGEINTERVAL: 'analytics_storageInterval',
	ANALYTICS_LOGGING_LEVEL: 'analytics_logging_level',
	ANALYTICS_LOGGING_PATH: 'analytics_logging_path',
	ANALYTICS_LOGGING_ROOT: 'analytics_logging_root',
	ANALYTICS_LOGGING_STDSTREAMS: 'analytics_logging_stdStreams',
	ANALYTICS_LOGGING_TAG: 'analytics_logging_tag',
	AUTHENTICATION_AUTHORIZELOCAL: 'authentication_authorizeLocal',
	AUTHENTICATION_CACHETTL: 'authentication_cacheTTL',
	AUTHENTICATION_COOKIE_DOMAINS: 'authentication_cookie_domains',
	AUTHENTICATION_COOKIE_EXPIRES: 'authentication_cookie_expires',
	AUTHENTICATION_ENABLESESSIONS: 'authentication_enableSessions',
	AUTHENTICATION_OPERATIONTOKENTIMEOUT: 'authentication_operationTokenTimeout',
	AUTHENTICATION_REFRESHTOKENTIMEOUT: 'authentication_refreshTokenTimeout',
	AUTHENTICATION_HASHFUNCTION: 'authentication_hashFunction',
	AUTHENTICATION_LOGGING_LEVEL: 'authentication_logging_level',
	AUTHENTICATION_LOGGING_PATH: 'authentication_logging_path',
	AUTHENTICATION_LOGGING_ROOT: 'authentication_logging_root',
	AUTHENTICATION_LOGGING_STDSTREAMS: 'authentication_logging_stdStreams',
	AUTHENTICATION_LOGGING_TAG: 'authentication_logging_tag',
	CUSTOMFUNCTIONS_NETWORK_HTTPS: 'customFunctions_network_https',
	APPLICATIONS_MODULELOADER: 'applications_moduleLoader',
	APPLICATIONS_LOCKDOWN: 'applications_lockdown',
	APPLICATIONS_DEPENDENCYLOADER: 'applications_dependencyLoader',
	APPLICATIONS_PACKAGEMANAGERPREFIX: 'applications_packageManagerPrefix',
	APPLICATIONS_ALLOWEDBUILTINMODULES: 'applications_allowedBuiltInModules',
	APPLICATIONS_ALLOWEDSPAWNCOMMANDS: 'applications_allowedSpawnCommands',
	APPLICATIONS_ALLOWEDDIRECTORY: 'applications_allowedDirectory',
	STATUS_DRAINONLOADFAILURE: 'status_drainOnLoadFailure',
	STATUS_HEALTHCHECKS_ENABLED: 'status_healthChecks_enabled',
	STATUS_HEALTHCHECKS_INTERVALSECONDS: 'status_healthChecks_intervalSeconds',
	STATUS_HEALTHCHECKS_THRESHOLDS_DISK_WARNING: 'status_healthChecks_thresholds_disk_warning',
	STATUS_HEALTHCHECKS_THRESHOLDS_DISK_ERROR: 'status_healthChecks_thresholds_disk_error',
	STATUS_HEALTHCHECKS_THRESHOLDS_MEMORY_WARNING: 'status_healthChecks_thresholds_memory_warning',
	STATUS_HEALTHCHECKS_THRESHOLDS_MEMORY_ERROR: 'status_healthChecks_thresholds_memory_error',
	STATUS_HEALTHCHECKS_THRESHOLDS_CPU_WARNING: 'status_healthChecks_thresholds_cpu_warning',
	STATUS_HEALTHCHECKS_THRESHOLDS_CPU_ERROR: 'status_healthChecks_thresholds_cpu_error',
	THREADS: 'threads',
	THREADS_COUNT: 'threads_count',
	THREADS_DEBUG: 'threads_debug',
	THREADS_DEBUG_STARTINGPORT: 'threads_debug_startingPort',
	THREADS_DEBUG_PORT: 'threads_debug_port',
	THREADS_DEBUG_HOST: 'threads_debug_host',
	THREADS_DEBUG_WAITFORDEBUGGER: 'threads_debug_waitForDebugger',
	THREADS_MAXHEAPMEMORY: 'threads_maxHeapMemory',
	THREADS_MAXISOLATED: 'threads_maxIsolated',
	THREADS_HEAPSNAPSHOTNEARLIMIT: 'threads_heapSnapshotNearLimit',
	THREADS_PRELOAD: 'threads_preload',
	THREADS_PRELOADREQUIRE: 'threads_preloadRequire',
	THREADS_SHUTDOWNTIMEOUT: 'threads_shutdownTimeout',
	THREADS_V8FLAGS: 'threads_v8Flags',
	HTTP_SESSIONAFFINITY: 'http_sessionAffinity',
	HTTP_COMPRESSIONTHRESHOLD: 'http_compressionThreshold',
	HTTP_CORS: 'http_cors',
	HTTP_CORSACCESSLIST: 'http_corsAccessList',
	HTTP_CORSACCESSCONTROLALLOWHEADERS: 'http_corsAccessControlAllowHeaders',
	HTTP_HEADERSTIMEOUT: 'http_headersTimeout',
	HTTP_KEEPALIVETIMEOUT: 'http_keepAliveTimeout',
	HTTP_MAXPARAMLENGTH: 'http_maxParamLength',
	HTTP_TIMEOUT: 'http_timeout',
	HTTP_PORT: 'http_port',
	HTTP_SECUREPORT: 'http_securePort',
	HTTP_MTLS: 'http_mtls',
	HTTP_MTLS_REQUIRED: 'http_mtls_required',
	HTTP_MTLS_USER: 'http_mtls_user',
	HTTP_MTLS_CERTIFICATEVERIFICATION: 'http_mtls_certificateVerification',
	HTTP_MTLS_CERTIFICATEVERIFICATION_FAILUREMODE: 'http_mtls_certificateVerification_failureMode',
	HTTP_MTLS_CERTIFICATEVERIFICATION_CRL: 'http_mtls_certificateVerification_crl',
	HTTP_MTLS_CERTIFICATEVERIFICATION_CRL_TIMEOUT: 'http_mtls_certificateVerification_crl_timeout',
	HTTP_MTLS_CERTIFICATEVERIFICATION_CRL_CACHETTL: 'http_mtls_certificateVerification_crl_cacheTtl',
	HTTP_MTLS_CERTIFICATEVERIFICATION_CRL_FAILUREMODE: 'http_mtls_certificateVerification_crl_failureMode',
	HTTP_MTLS_CERTIFICATEVERIFICATION_CRL_GRACEPERIOD: 'http_mtls_certificateVerification_crl_gracePeriod',
	HTTP_MTLS_CERTIFICATEVERIFICATION_OCSP: 'http_mtls_certificateVerification_ocsp',
	HTTP_MTLS_CERTIFICATEVERIFICATION_OCSP_TIMEOUT: 'http_mtls_certificateVerification_ocsp_timeout',
	HTTP_MTLS_CERTIFICATEVERIFICATION_OCSP_CACHETTL: 'http_mtls_certificateVerification_ocsp_cacheTtl',
	HTTP_MTLS_CERTIFICATEVERIFICATION_OCSP_ERRORCACHETTL: 'http_mtls_certificateVerification_ocsp_errorCacheTtl',
	HTTP_MTLS_CERTIFICATEVERIFICATION_OCSP_FAILUREMODE: 'http_mtls_certificateVerification_ocsp_failureMode',
	HTTP_MAXHEADERSIZE: 'http_maxHeaderSize',
	HTTP_THREADRANGE: 'http_threadRange',
	HTTP_REQUESTQUEUELIMIT: 'http_requestQueueLimit',
	HTTP_READREQUESTQUEUELIMIT: 'http_readRequestQueueLimit',
	HTTP_MAXREQUESTBODYSIZE: 'http_maxRequestBodySize',
	HTTP_HTTP2: 'http_http2',
	HTTP_DOMAINSOCKETSERVER: 'http_domainSocketServer',
	HTTP_LOGGING_LEVEL: 'http_logging_level',
	HTTP_LOGGING_PATH: 'http_logging_path',
	HTTP_LOGGING_ROOT: 'http_logging_root',
	HTTP_LOGGING_STDSTREAMS: 'http_logging_stdStreams',
	HTTP_LOGGING_TAG: 'http_logging_tag',
	HTTP_LOGGING_TIMING: 'http_logging_timing',
	HTTP_LOGGING_HEADERS: 'http_logging_headers',
	HTTP_LOGGING_ID: 'http_logging_id',
	LICENSE_MODE: 'license_mode',
	LICENSE_REGION: 'license_region',
	LOCALSTUDIO_ENABLED: 'localStudio_enabled',
	MODELSGATEWAY_ENABLED: 'modelsGateway_enabled',
	LOGGING_COLORS: 'logging_colors',
	LOGGING_CONSOLE: 'logging_console',
	LOGGING_FILE: 'logging_file',
	LOGGING_LEVEL: 'logging_level',
	LOGGING_ROOT: 'logging_root',
	LOGGING_EXTERNAL_LEVEL: 'logging_external_level',
	LOGGING_EXTERNAL_TAG: 'logging_external_tag',
	LOGGING_EXTERNAL_PATH: 'logging_external_path',
	LOGGING_ROTATION_ENABLED: 'logging_rotation_enabled',
	LOGGING_ROTATION_COMPRESS: 'logging_rotation_compress',
	LOGGING_ROTATION_INTERVAL: 'logging_rotation_interval',
	LOGGING_ROTATION_MAXSIZE: 'logging_rotation_maxSize',
	LOGGING_ROTATION_PATH: 'logging_rotation_path',
	LOGGING_ROTATION_RETENTION: 'logging_rotation_retention',
	LOGGING_STDSTREAMS: 'logging_stdStreams',
	LOGGING_AUDITLOG: 'logging_auditLog',
	LOGGING_AUDITRETENTION: 'logging_auditRetention',
	LOGGING_AUDITAUTHEVENTS_LOGFAILED: 'logging_auditAuthEvents_logFailed',
	LOGGING_AUDITAUTHEVENTS_LOGSUCCESSFUL: 'logging_auditAuthEvents_logSuccessful',
	OPERATIONSAPI_NETWORK_CORS: 'operationsApi_network_cors',
	OPERATIONSAPI_NETWORK_CORSACCESSLIST: 'operationsApi_network_corsAccessList',
	OPERATIONSAPI_NETWORK_HEADERSTIMEOUT: 'operationsApi_network_headersTimeout',
	OPERATIONSAPI_NETWORK_HTTPS: 'operationsApi_network_https',
	OPERATIONSAPI_NETWORK_KEEPALIVETIMEOUT: 'operationsApi_network_keepAliveTimeout',
	OPERATIONSAPI_NETWORK_PORT: 'operationsApi_network_port',
	OPERATIONSAPI_NETWORK_DOMAINSOCKET: 'operationsApi_network_domainSocket',
	OPERATIONSAPI_NETWORK_SECUREPORT: 'operationsApi_network_securePort',
	OPERATIONSAPI_NETWORK_HTTP2: 'operationsApi_network_http2',
	OPERATIONSAPI_NETWORK_MAXREQUESTBODYSIZE: 'operationsApi_network_maxRequestBodySize',
	OPERATIONSAPI_COMPONENTFILE_MAXSIZE: 'operationsApi_componentFile_maxSize',
	OPERATIONSAPI_ENCRYPTEDOPERATION_MAXAGE: 'operationsApi_encryptedOperation_maxAge',
	OPERATIONSAPI_ENCRYPTEDOPERATION_MAXSIZE: 'operationsApi_encryptedOperation_maxSize',
	DEPLOYMENT_PAYLOADRETENTION_MAXSIZE: 'deployment_payloadRetention_maxSize',
	DEPLOYMENT_PAYLOADRETENTION_FAILEDMAXAGE: 'deployment_payloadRetention_failedMaxAge',
	DEPLOYMENT_PAYLOADRETENTION_FAILEDMAXCOUNT: 'deployment_payloadRetention_failedMaxCount',
	DEPLOYMENT_STAGINGRETENTION_MAXCOUNT: 'deployment_stagingRetention_maxCount',
	DEPLOYMENT_PREVIEWS_MAXPERAPPLICATION: 'deployment_previews_maxPerApplication',
	DEPLOYMENT_PREVIEWS_SWEEPINTERVAL: 'deployment_previews_sweepInterval',
	DEPLOYMENT_PREVIEWS_STAGINGRETENTION_MAXCOUNT: 'deployment_previews_stagingRetention_maxCount',
	DEPLOYMENT_STARTUPINSTALLTIMEOUT: 'deployment_startupInstallTimeout',
	OPERATIONSAPI_TLS: 'operationsApi_tls',
	OPERATIONSAPI_TLS_CERTIFICATE: 'operationsApi_tls_certificate',
	OPERATIONSAPI_TLS_PRIVATEKEY: 'operationsApi_tls_privateKey',
	OPERATIONSAPI_TLS_CERTIFICATEAUTHORITY: 'operationsApi_tls_certificateAuthority',
	OPERATIONSAPI_NETWORK_TIMEOUT: 'operationsApi_network_timeout',
	OPERATIONSAPI_SYSINFO_NETWORK: 'operationsApi_sysInfo_network',
	OPERATIONSAPI_SYSINFO_DISK: 'operationsApi_sysInfo_disk',
	MCP_OPERATIONS_ENABLED: 'mcp_operations_enabled',
	MCP_OPERATIONS_MOUNTPATH: 'mcp_operations_mountPath',
	MCP_OPERATIONS_ALLOW: 'mcp_operations_allow',
	MCP_OPERATIONS_DENY: 'mcp_operations_deny',
	MCP_OPERATIONS_MAXTOOLS: 'mcp_operations_maxTools',
	MCP_OPERATIONS_RATELIMIT_PERTOOLPERSECOND: 'mcp_operations_rateLimit_perToolPerSecond',
	MCP_OPERATIONS_RATELIMIT_PERTOOLBURST: 'mcp_operations_rateLimit_perToolBurst',
	MCP_OPERATIONS_RATELIMIT_SESSIONCONCURRENCY: 'mcp_operations_rateLimit_sessionConcurrency',
	MCP_OPERATIONS_RATELIMIT_SESSIONPERSECOND: 'mcp_operations_rateLimit_sessionPerSecond',
	MCP_OPERATIONS_RATELIMIT_PERCLIENTPERSECOND: 'mcp_operations_rateLimit_perClientPerSecond',
	MCP_OPERATIONS_RATELIMIT_PERCLIENTBURST: 'mcp_operations_rateLimit_perClientBurst',
	MCP_OPERATIONS_RATELIMIT_IDENTITYHEADER: 'mcp_operations_rateLimit_identityHeader',
	MCP_OPERATIONS_RATELIMIT_INITIALIZEPERSECOND: 'mcp_operations_rateLimit_initializePerSecond',
	MCP_OPERATIONS_RATELIMIT_INITIALIZEBURST: 'mcp_operations_rateLimit_initializeBurst',
	MCP_APPLICATION_ENABLED: 'mcp_application_enabled',
	MCP_APPLICATION_MOUNTPATH: 'mcp_application_mountPath',
	MCP_APPLICATION_ALLOW: 'mcp_application_allow',
	MCP_APPLICATION_DENY: 'mcp_application_deny',
	MCP_APPLICATION_GENERATEDTOOLS: 'mcp_application_generatedTools',
	MCP_APPLICATION_STATELESS: 'mcp_application_stateless',
	MCP_APPLICATION_URLELICITATION: 'mcp_application_urlElicitation',
	MCP_APPLICATION_INSTRUCTIONS: 'mcp_application_instructions',
	MCP_APPLICATION_SERVERCARD_NAME: 'mcp_application_serverCard_name',
	MCP_APPLICATION_SERVERCARD_TITLE: 'mcp_application_serverCard_title',
	MCP_APPLICATION_SERVERCARD_DESCRIPTION: 'mcp_application_serverCard_description',
	MCP_APPLICATION_SERVERCARD_VERSION: 'mcp_application_serverCard_version',
	MCP_APPLICATION_SERVERCARD_WEBSITEURL: 'mcp_application_serverCard_websiteUrl',
	MCP_APPLICATION_SERVERCARD_ICONS: 'mcp_application_serverCard_icons',
	MCP_APPLICATION_SERVERCARD_URL: 'mcp_application_serverCard_url',
	MCP_APPLICATION_MAXTOOLS: 'mcp_application_maxTools',
	MCP_APPLICATION_SEARCHMAXRESULTS: 'mcp_application_searchMaxResults',
	MCP_APPLICATION_RATELIMIT_PERTOOLPERSECOND: 'mcp_application_rateLimit_perToolPerSecond',
	MCP_APPLICATION_RATELIMIT_PERTOOLBURST: 'mcp_application_rateLimit_perToolBurst',
	MCP_APPLICATION_RATELIMIT_SESSIONCONCURRENCY: 'mcp_application_rateLimit_sessionConcurrency',
	MCP_APPLICATION_RATELIMIT_SESSIONPERSECOND: 'mcp_application_rateLimit_sessionPerSecond',
	MCP_APPLICATION_RATELIMIT_PERCLIENTPERSECOND: 'mcp_application_rateLimit_perClientPerSecond',
	MCP_APPLICATION_RATELIMIT_PERCLIENTBURST: 'mcp_application_rateLimit_perClientBurst',
	MCP_APPLICATION_RATELIMIT_IDENTITYHEADER: 'mcp_application_rateLimit_identityHeader',
	MCP_APPLICATION_RATELIMIT_INITIALIZEPERSECOND: 'mcp_application_rateLimit_initializePerSecond',
	MCP_APPLICATION_RATELIMIT_INITIALIZEBURST: 'mcp_application_rateLimit_initializeBurst',
	MCP_APPLICATION_AUTHENTICATION_REQUIRED: 'mcp_application_authentication_required',
	MCP_APPLICATION_AUTHENTICATION_RESOURCEMETADATA: 'mcp_application_authentication_resourceMetadata',
	MCP_SESSION_IDLETIMEOUTSECONDS: 'mcp_session_idleTimeoutSeconds',
	MCP_SESSION_ALLOWCLIENTDELETE: 'mcp_session_allowClientDelete',
	AGENT_ENABLED: 'agent_enabled',
	AGENT_PROVIDER: 'agent_provider',
	AGENT_MODEL: 'agent_model',
	AGENT_MAXTURNS: 'agent_maxTurns',
	AGENT_MAXTOKENS: 'agent_maxTokens',
	AGENT_MAXSESSIONTOKENS: 'agent_maxSessionTokens',
	AGENT_MAXTOOLRESULTBYTES: 'agent_maxToolResultBytes',
	AGENT_MAXCOSTUSD: 'agent_maxCostUsd',
	AGENT_AUTOAPPROVE: 'agent_autoApprove',
	AGENT_ALLOWDESTRUCTIVE: 'agent_allowDestructive',
	AGENT_USER: 'agent_user',
	AGENT_SYSTEMPROMPTAPPEND: 'agent_systemPromptAppend',
	AGENT_COMPONENTSSCOPE: 'agent_componentsScope',
	AGENT_CONFIGSCOPE: 'agent_configScope',
	AGENT_HTTPFETCH: 'agent_httpFetch',
	AGENT_HTTPFETCH_ALLOW: 'agent_httpFetch_allow',
	AGENT_TOOLS_FILESYSTEM: 'agent_tools_filesystem',
	AGENT_TOOLS_SCHEDULE: 'agent_tools_schedule',
	AGENT_TOOLS_INSPECTOR: 'agent_tools_inspector',
	AGENT_TOOLS_BESTPRACTICES: 'agent_tools_bestPractices',
	REPLICATION: 'replication',
	REPLICATION_HOSTNAME: 'replication_hostname',
	REPLICATION_URL: 'replication_url',
	REPLICATION_PORT: 'replication_port',
	REPLICATION_SECUREPORT: 'replication_securePort',
	REPLICATION_THREADS: 'replication_threads',
	REPLICATION_ROUTES: 'replication_routes',
	REPLICATION_NETWORK: 'replication_network',
	REPLICATION_PRIVATEURLS: 'replication_privateUrls',
	REPLICATION_DATABASES: 'replication_databases',
	REPLICATION_ENABLEROOTCAS: 'replication_enableRootCAs',
	REPLICATION_MTLS_CERTIFICATEVERIFICATION: 'replication_mtls_certificateVerification',
	REPLICATION_MTLS_CERTIFICATEVERIFICATION_FAILUREMODE: 'replication_mtls_certificateVerification_failureMode',
	REPLICATION_MTLS_CERTIFICATEVERIFICATION_CRL: 'replication_mtls_certificateVerification_crl',
	REPLICATION_MTLS_CERTIFICATEVERIFICATION_CRL_TIMEOUT: 'replication_mtls_certificateVerification_crl_timeout',
	REPLICATION_MTLS_CERTIFICATEVERIFICATION_CRL_CACHETTL: 'replication_mtls_certificateVerification_crl_cacheTtl',
	REPLICATION_MTLS_CERTIFICATEVERIFICATION_CRL_FAILUREMODE: 'replication_mtls_certificateVerification_crl_failureMode',
	REPLICATION_MTLS_CERTIFICATEVERIFICATION_CRL_GRACEPERIOD: 'replication_mtls_certificateVerification_crl_gracePeriod',
	REPLICATION_MTLS_CERTIFICATEVERIFICATION_OCSP: 'replication_mtls_certificateVerification_ocsp',
	REPLICATION_MTLS_CERTIFICATEVERIFICATION_OCSP_TIMEOUT: 'replication_mtls_certificateVerification_ocsp_timeout',
	REPLICATION_MTLS_CERTIFICATEVERIFICATION_OCSP_CACHETTL: 'replication_mtls_certificateVerification_ocsp_cacheTtl',
	REPLICATION_MTLS_CERTIFICATEVERIFICATION_OCSP_ERRORCACHETTL:
		'replication_mtls_certificateVerification_ocsp_errorCacheTtl',
	REPLICATION_MTLS_CERTIFICATEVERIFICATION_OCSP_FAILUREMODE:
		'replication_mtls_certificateVerification_ocsp_failureMode',
	REPLICATION_SHARD: 'replication_shard',
	REPLICATION_SHARDS: 'replication_shards',
	REPLICATION_SPARESHARDS: 'replication_spareShards',
	REPLICATION_EXPERIMENTALATTRIBUTESLOTS: 'replication_experimentalAttributeSlots',
	REPLICATION_BLOBTIMEOUT: 'replication_blobTimeout',
	REPLICATION_CONFIRMATION: 'replication_confirmation',
	REPLICATION_RECORDLOCKCONFIRMATION: 'replication_recordLockConfirmation',
	REPLICATION_CONFIRMATIONTIMEOUT: 'replication_confirmationTimeout',
	REPLICATION_SHARDINGCONFIRMATIONTIMEOUT: 'replication_shardingConfirmationTimeout',
	REPLICATION_BLOBGAPRECONNECTMS: 'replication_blobGapReconnectMs',
	REPLICATION_BLOBGAPESCALATIONCYCLES: 'replication_blobGapEscalationCycles',
	REPLICATION_BLOBGAPESCALATIONMS: 'replication_blobGapEscalationMs',
	REPLICATION_COPYCURSORFLUSHBYTES: 'replication_copyCursorFlushBytes',
	REPLICATION_COPYCURSORFLUSHINTERVALMS: 'replication_copyCursorFlushIntervalMs',
	REPLICATION_BLOBSENDDRAINTIMEOUT: 'replication_blobSendDrainTimeout',
	REPLICATION_FAILOVER: 'replication_failover',
	REPLICATION_BLOBCONCURRENCY: 'replication_blobConcurrency',
	REPLICATION_MAXPAYLOAD: 'replication_maxPayload',
	REPLICATION_RECORDCONCURRENCY: 'replication_recordConcurrency',
	// Byte ceiling on inbound replication frames accepted but not yet processed. Without it the
	// receive path's frame queue is unbounded and a receiver slower than its peer grows it at the full
	// inbound line rate until the worker is OOM-killed (harper#2226, harper-pro#659).
	REPLICATION_RECEIVEQUEUEHIGHWATERMARK: 'replication_receiveQueueHighWaterMark',
	// Times a replicated frame whose transaction failed is replayed before the receiver moves past it (harper#1162).
	REPLICATION_FAILEDFRAMEREPLAYS: 'replication_failedFrameReplays',
	REPLICATION_PINGINTERVAL: 'replication_pingInterval',
	REPLICATION_PINGTIMEOUT: 'replication_pingTimeout',
	REPLICATION_COPYTIMEOUT: 'replication_copyTimeout',
	REPLICATION_LEADINGDUPLICATESKIP: 'replication_leadingDuplicateSkip',
	REPLICATION_REPLAYTIMEOUT: 'replication_replayTimeout',
	REPLICATION_RECEIVEEVENTHIGHWATERMARK: 'replication_receiveEventHighWaterMark',
	REPLICATION_RECEIVEYIELDINTERVAL: 'replication_receiveYieldInterval',
	REPLICATION_COPYCHECKPOINTRECORDS: 'replication_copyCheckpointRecords',
	REPLICATION_COPYCHECKPOINTMAXINTERVALMS: 'replication_copyCheckpointMaxIntervalMs',
	REPLICATION_SUBSCRIPTIONRESOLVETIMEOUT: 'replication_subscriptionResolveTimeout',
	REPLICATION_PAUSESTALLTIMEOUT: 'replication_pauseStallTimeout',
	REPLICATION_RECORDLOCKS: 'replication_recordLocks',
	REPLICATION_LOGGING_LEVEL: 'replication_logging_level',
	REPLICATION_LOGGING_PATH: 'replication_logging_path',
	REPLICATION_LOGGING_ROOT: 'replication_logging_root',
	REPLICATION_LOGGING_STDSTREAMS: 'replication_logging_stdStreams',
	REPLICATION_LOGGING_TAG: 'replication_logging_tag',
	ROOTPATH: 'rootPath',
	SERIALIZATION_BIGINT: 'serialization_bigInt',
	STORAGE_FULL_TEXT_REQUEST_BUDGET_MILLISECONDS: 'storage_fullText_requestBudgetMilliseconds',
	STORAGE_FULL_TEXT_MAX_RAW_HITS_PER_REQUEST: 'storage_fullText_maxRawHitsPerRequest',
	STORAGE_FULL_TEXT_MAX_RESULTS_PER_REQUEST: 'storage_fullText_maxResultsPerRequest',
	STORAGE_FULL_TEXT_QUERY: 'storage_fullText_query',
	STORAGE_FULL_TEXT_QUERY_MAX_QUERY_TERMS: 'storage_fullText_query_maxQueryTerms',
	STORAGE_FULL_TEXT_QUERY_MAX_QUERY_CLAUSES: 'storage_fullText_query_maxQueryClauses',
	STORAGE_FULL_TEXT_QUERY_MAX_FUZZY_DISTANCE: 'storage_fullText_query_maxFuzzyDistance',
	STORAGE_FULL_TEXT_RUNTIME: 'storage_fullText_runtime',
	STORAGE_FULL_TEXT_RUNTIME_MAX_RESIDENT_INDEXES: 'storage_fullText_runtime_maxResidentIndexes',
	STORAGE_FULL_TEXT_RUNTIME_MAX_INDEXING_THREADS: 'storage_fullText_runtime_maxIndexingThreads',
	STORAGE_FULL_TEXT_RUNTIME_MAX_SEARCH_THREADS: 'storage_fullText_runtime_maxSearchThreads',
	STORAGE_FULL_TEXT_RUNTIME_MAX_WRITER_MEMORY_BYTES: 'storage_fullText_runtime_maxWriterMemoryBytes',
	STORAGE_FULL_TEXT_RUNTIME_MAX_QUEUED_BYTES: 'storage_fullText_runtime_maxQueuedBytes',
	STORAGE_FULL_TEXT_RUNTIME_MAX_EXPENSIVE_SEARCHES: 'storage_fullText_runtime_maxExpensiveSearches',
	STORAGE_WRITEASYNC: 'storage_writeAsync',
	STORAGE_OVERLAPPINGSYNC: 'storage_overlappingSync',
	STORAGE_CACHING: 'storage_caching',
	STORAGE_RECORDCACHESIZE: 'storage_recordCacheSize',
	STORAGE_COMPRESSION: 'storage_compression',
	STORAGE_NOREADAHEAD: 'storage_noReadAhead',
	STORAGE_RANDOMACCESSFIELDS: 'storage_randomAccessFields',
	STORAGE_PREFETCHWRITES: 'storage_prefetchWrites',
	STORAGE_ENCRYPTION: 'storage_encryption',
	STORAGE_MAXTRANSACTIONQUEUETIME: 'storage_maxTransactionQueueTime',
	STORAGE_MAXLOCKCLOCKSKEW: 'storage_maxLockClockSkew',
	STORAGE_MAXTRANSACTIONOPENTIME: 'storage_maxTransactionOpenTime',
	STORAGE_MAX_READ_TRANSACTION_OPEN_TIME: 'storage_maxReadTransactionOpenTime',
	STORAGE_DEBUGLONGTRANSACTIONS: 'storage_debugLongTransactions',
	STORAGE_LONGTRANSACTIONREPORTTHRESHOLD: 'storage_longTransactionReportThreshold',
	STORAGE_PATH: 'storage_path',
	STORAGE_BACKUPPATH: 'storage_backupPath',
	STORAGE_RESTOREPULL_ALLOWPRIVATENETWORKS: 'storage_restorePull_allowPrivateNetworks',
	STORAGE_RESTOREPULL_TIMEOUT: 'storage_restorePull_timeout',
	STORAGE_RESTOREPULL_IDLETIMEOUT: 'storage_restorePull_idleTimeout',
	STORAGE_BLOBPATHS: 'storage_blobPaths',
	STORAGE_BLOBS_COMPRESSION: 'storage_blobs_compression',
	STORAGE_BLOBCLEANUPSPEED: 'storage_blobCleanupSpeed',
	STORAGE_BLOBREADTIMEOUT: 'storage_blobReadTimeout',
	STORAGE_BLOBRETENTION: 'storage_blobRetention',
	STORAGE_AUDIT_PATH: 'storage_audit_path',
	STORAGE_MAXFREESPACETOLOAD: 'storage_maxFreeSpaceToLoad',
	STORAGE_MAXFREESPACETORETAIN: 'storage_maxFreeSpaceToRetain',
	STORAGE_PAGESIZE: 'storage_pageSize',
	STORAGE_COMPRESSION_DICTIONARY: 'storage_compression_dictionary',
	STORAGE_COMPRESSION_THRESHOLD: 'storage_compression_threshold',
	STORAGE_COMPACTONSTART: 'storage_compactOnStart',
	STORAGE_COMPACTONSTARTKEEPBACKUP: 'storage_compactOnStartKeepBackup',
	STORAGE_MIGRATEONSTART: 'storage_migrateOnStart',
	STORAGE_RECLAMATION_THRESHOLD: 'storage_reclamation_threshold',
	STORAGE_RECLAMATION_INTERVAL: 'storage_reclamation_interval',
	STORAGE_RECLAMATION_EVICTIONFACTOR: 'storage_reclamation_evictionFactor',
	STORAGE_TRANSACTIONLOG_COOLINGINTERVAL: 'storage_transactionLog_coolingInterval',
	STORAGE_ENGINE: 'storage_engine',
	STORAGE_READONLY: 'storage_readOnly',
	STORAGE_ROCKS_TRANSACTIONLOGABORTMARKERS: 'storage_rocks_transactionLogAbortMarkers',
	STORAGE_ROCKS_TRANSACTIONLOGWRITEINTENTS: 'storage_rocks_transactionLogWriteIntents',
	STORAGE_ROCKS_COMPRESSION: 'storage_rocks_compression',
	STORAGE_ROCKS_BLOCKCACHESIZE: 'storage_rocks_blockCacheSize',
	STORAGE_ROCKS_WRITEBUFFERMANAGERSIZE: 'storage_rocks_writeBufferManagerSize',
	STORAGE_ROCKS_WRITEBUFFERMANAGERCOSTTOCACHE: 'storage_rocks_writeBufferManagerCostToCache',
	STORAGE_ROCKS_WRITEBUFFERMANAGERALLOWSTALL: 'storage_rocks_writeBufferManagerAllowStall',
	STORAGE_ROCKS_WRITEBUFFERMANAGERFLUSHPOLICY: 'storage_rocks_writeBufferManagerFlushPolicy',
	STORAGE_ROCKS_ARENABLOCKSIZE: 'storage_rocks_arenaBlockSize',
	STORAGE_LOGGING_LEVEL: 'storage_logging_level',
	STORAGE_LOGGING_PATH: 'storage_logging_path',
	STORAGE_LOGGING_ROOT: 'storage_logging_root',
	STORAGE_LOGGING_STDSTREAMS: 'storage_logging_stdStreams',
	STORAGE_LOGGING_TAG: 'storage_logging_tag',
	DATABASES: 'databases',
	IGNORE_SCRIPTS: 'ignoreScripts',
	MQTT_NETWORK_PORT: 'mqtt_network_port',
	MQTT_WEBSOCKET: 'mqtt_webSocket',
	MQTT_NETWORK_SECUREPORT: 'mqtt_network_securePort',
	MQTT_NETWORK_MTLS: 'mqtt_network_mtls',
	MQTT_NETWORK_MTLS_REQUIRED: 'mqtt_network_mtls_required',
	MQTT_NETWORK_MTLS_CERTIFICATEAUTHORITY: 'mqtt_network_mtls_certificateAuthority',
	MQTT_NETWORK_MTLS_USER: 'mqtt_network_mtls_user',
	MQTT_REQUIREAUTHENTICATION: 'mqtt_requireAuthentication',
	MQTT_LOGGING_LEVEL: 'mqtt_logging_level',
	MQTT_LOGGING_PATH: 'mqtt_logging_path',
	MQTT_LOGGING_ROOT: 'mqtt_logging_root',
	MQTT_LOGGING_STDSTREAMS: 'mqtt_logging_stdStreams',
	MQTT_LOGGING_TAG: 'mqtt_logging_tag',
	SUBSCRIPTIONS_MAXQUEUEDEVENTS: 'subscriptions_maxQueuedEvents',
	COMPONENTSROOT: 'componentsRoot',
	TLS_CERTIFICATE: 'tls_certificate',
	TLS_PRIVATEKEY: 'tls_privateKey',
	TLS_CERTIFICATEAUTHORITY: 'tls_certificateAuthority',
	TLS_CIPHERS: 'tls_ciphers',
	TLS_UNIXDOMAINSOCKETS: 'tls_unixDomainSockets',
	TLS_CERTIFICATEWATCHINTERVAL: 'tls_certificateWatchInterval',
	TLS: 'tls',
	CLONED: 'cloned',
	NODE_HOSTNAME: 'node_hostname',
	NODE_URL: 'node_url',
	SQL_ENGINE: 'sql_engine',
	SQL_ALLOWFULLSCAN: 'sql_allowFullScan',
	SQL_MAXSORTROWS: 'sql_maxSortRows',
	SQL_MAXHASHROWS: 'sql_maxHashRows',
} as const;

/**
 * Root config params that only `set_configuration` writes: Studio's cluster UI settings. Kept out of CONFIG_PARAMS so
 * a bare env var or CLI arg of the same name is never applied at boot.
 */
export const STUDIO_CONFIG_PARAMS = {
	NAVIGATION: 'studio_navigation',
	LANDING: 'studio_landing',
} as const;

/**
 * The root config key naming the `major.minor` a node must stay able to roll back to
 * (upgrade/featureActivation.ts). Kept out of CONFIG_PARAMS: a bare env var or CLI arg is applied after stores can
 * open, and the argument parser reads `5.10` as the number 5.1.
 */
export const ROLLBACK_VERSION_CONFIG_KEY = 'rollbackVersion';

// storage.restorePull's durations, in ms; the config validator holds a configured value to these bounds
export const RESTORE_PULL_TIMEOUTS = {
	timeout: { default: '6h', min: 1000, max: 7 * 24 * 3600_000 },
	idleTimeout: { default: '60s', min: 1000, max: 3600_000 },
} as const;

/**
 * This constant maps user-provided configuration parameters (from CLI, environment variables, etc.) to the
 * case-sensitive configuration parameters. New parameters added to the CONFIG_PARAMS constant above are
 * dynamically included in this mapping via the subsequent for loop, eliminating the need for manual updates.
 * Additionally, this constant serves to map old configuration parameters to their updated counterparts.
 */
export const CONFIG_PARAM_MAP = {
	settings_path: BOOT_PROP_PARAMS.SETTINGS_PATH_KEY,
	hdb_root_key: CONFIG_PARAMS.ROOTPATH,
	hdb_root: CONFIG_PARAMS.ROOTPATH,
	rootpath: CONFIG_PARAMS.ROOTPATH,
	server_port_key: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_PORT,
	server_port: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_PORT,
	cert_key: CONFIG_PARAMS.TLS_CERTIFICATE,
	certificate: CONFIG_PARAMS.TLS_CERTIFICATE,
	private_key_key: CONFIG_PARAMS.TLS_PRIVATEKEY,
	private_key: CONFIG_PARAMS.TLS_PRIVATEKEY,
	http_secure_enabled_key: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_HTTPS,
	https_on: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_HTTPS,
	cors_enabled_key: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORS,
	cors_on: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORS,
	cors_whitelist_key: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORSACCESSLIST,
	cors_whitelist: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORSACCESSLIST,
	cors_accesslist_key: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORSACCESSLIST,
	cors_accesslist: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORSACCESSLIST,
	log_level_key: CONFIG_PARAMS.LOGGING_LEVEL,
	log_level: CONFIG_PARAMS.LOGGING_LEVEL,
	log_path_key: CONFIG_PARAMS.LOGGING_ROOT,
	log_path: CONFIG_PARAMS.LOGGING_ROOT,
	max_http_threads: CONFIG_PARAMS.THREADS_COUNT,
	max_hdb_processes: CONFIG_PARAMS.THREADS_COUNT,
	server_timeout_key: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT,
	server_timeout_ms: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT,
	server_keep_alive_timeout_key: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_KEEPALIVETIMEOUT,
	server_keep_alive_timeout: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_KEEPALIVETIMEOUT,
	server_headers_timeout_key: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_HEADERSTIMEOUT,
	server_headers_timeout: CONFIG_PARAMS.OPERATIONSAPI_NETWORK_HEADERSTIMEOUT,
	disable_transaction_log_key: CONFIG_PARAMS.LOGGING_AUDITLOG,
	disable_transaction_log: CONFIG_PARAMS.LOGGING_AUDITLOG,
	operation_token_timeout_key: CONFIG_PARAMS.AUTHENTICATION_OPERATIONTOKENTIMEOUT,
	operation_token_timeout: CONFIG_PARAMS.AUTHENTICATION_OPERATIONTOKENTIMEOUT,
	refresh_token_timeout_key: CONFIG_PARAMS.AUTHENTICATION_REFRESHTOKENTIMEOUT,
	refresh_token_timeout: CONFIG_PARAMS.AUTHENTICATION_REFRESHTOKENTIMEOUT,
	custom_functions_port_key: CONFIG_PARAMS.HTTP_PORT,
	custom_functions_port: CONFIG_PARAMS.HTTP_PORT,
	custom_functions_directory_key: CONFIG_PARAMS.COMPONENTSROOT,
	custom_functions_directory: CONFIG_PARAMS.COMPONENTSROOT,
	max_custom_function_processes: CONFIG_PARAMS.THREADS_COUNT,
	logging_console: CONFIG_PARAMS.LOGGING_CONSOLE,
	log_to_file: CONFIG_PARAMS.LOGGING_FILE,
	log_to_stdstreams: CONFIG_PARAMS.LOGGING_STDSTREAMS,
	local_studio_on: CONFIG_PARAMS.LOCALSTUDIO_ENABLED,
	customfunctions_network_port: CONFIG_PARAMS.HTTP_PORT,
	customfunctions_tls_certificate: CONFIG_PARAMS.TLS_CERTIFICATE,
	customfunctions_network_cors: CONFIG_PARAMS.HTTP_CORS,
	customfunctions_network_corsaccesslist: CONFIG_PARAMS.HTTP_CORSACCESSLIST,
	customfunctions_network_headerstimeout: CONFIG_PARAMS.HTTP_HEADERSTIMEOUT,
	customfunctions_network_https: CONFIG_PARAMS.CUSTOMFUNCTIONS_NETWORK_HTTPS,
	customfunctions_network_keepalivetimeout: CONFIG_PARAMS.HTTP_KEEPALIVETIMEOUT,
	customfunctions_tls_privatekey: CONFIG_PARAMS.TLS_PRIVATEKEY,
	customfunctions_tls_certificateauthority: CONFIG_PARAMS.TLS_CERTIFICATEAUTHORITY,
	customfunctions_network_timeout: CONFIG_PARAMS.HTTP_TIMEOUT,
	customfunctions_tls: CONFIG_PARAMS.TLS,
	http_threads: CONFIG_PARAMS.THREADS_COUNT,
	threads: CONFIG_PARAMS.THREADS_COUNT,
	threads_count: CONFIG_PARAMS.THREADS_COUNT,
	customfunctions_processes: CONFIG_PARAMS.THREADS_COUNT,
	customfunctions_root: CONFIG_PARAMS.COMPONENTSROOT,
	operationsapi_root: CONFIG_PARAMS.ROOTPATH,
	node_hostname: CONFIG_PARAMS.NODE_HOSTNAME,
	node_url: CONFIG_PARAMS.NODE_URL,
}; // This object is dynamically populated below so don't mark as const until we can fix this up.

for (const key in CONFIG_PARAMS) {
	const name = CONFIG_PARAMS[key];
	CONFIG_PARAM_MAP[name.toLowerCase()] = name;
}

/** Database parameter config */
export const DATABASES_PARAM_CONFIG = {
	TABLES: 'tables',
	PATH: 'path',
	AUDIT_PATH: 'auditPath',
} as const;

/** Describes all available job types */
export const JOB_TYPE_ENUM = {
	csv_file_load: 'csv_file_load',
	csv_data_load: OPERATIONS_ENUM.CSV_DATA_LOAD,
	csv_url_load: OPERATIONS_ENUM.CSV_URL_LOAD,
	delete_files_before: 'delete_files_before',
	delete_records_before: 'delete_records_before',
	delete_audit_logs_before: 'delete_audit_logs_before',
	delete_transaction_logs_before: 'delete_transaction_logs_before',
	empty_trash: 'empty_trash',
	export_local: 'export_local',
	export_to_s3: 'export_to_s3',
	import_from_s3: 'import_from_s3',
	restart_service: 'restart_service',
	create_backup: OPERATIONS_ENUM.CREATE_BACKUP,
	verify_backup: OPERATIONS_ENUM.VERIFY_BACKUP,
	restore_backup: OPERATIONS_ENUM.RESTORE_BACKUP,
} as const;

/** Specifies values for licenses */
export const LICENSE_VALUES = {
	VERSION_DEFAULT: '2.2.0',
} as const;

/** The maximum ram allocation in MB per HDB child process */
export const RAM_ALLOCATION_ENUM = {
	DEVELOPMENT: 8192, //8GB
	DEFAULT: 512, //.5GB
} as const;

/** Common Node.js Error Codes */
export const NODE_ERROR_CODES = {
	ENOENT: 'ENOENT', // No such file or directory.
	EACCES: 'EACCES', // Permission denied.
	EEXIST: 'EEXIST', // File already exists.
	ERR_INVALID_ARG_TYPE: 'ERR_INVALID_ARG_TYPE',
} as const;

// TODO: Wherever this is used, replace this with a private property
/** Symbol for metadata */
export const METADATA_PROPERTY = Symbol('metadata');

const CREATED_TIME = '__createdtime__';
const UPDATED_TIME = '__updatedtime__';

/** Timestamp keys */
export const TIME_STAMP_NAMES_ENUM = {
	CREATED_TIME,
	UPDATED_TIME,
} as const;

/** Timestamp values */
export const TIME_STAMP_NAMES = [CREATED_TIME, UPDATED_TIME] as const;

/**
 * This value is used to help evaluate whether or not a permissions translation error is related to old permissions values or if it could be another code-related bug/error.
 */
export const PERMS_UPDATE_RELEASE_TIMESTAMP = 1598486400000;

/** Search comparator value strings */
export const VALUE_SEARCH_COMPARATORS = {
	LESS: '<',
	LESS_OR_EQ: '<=',
	GREATER: '>',
	GREATER_OR_EQ: '>=',
	BETWEEN: '...',
} as const;

/** Inverted form of VALUE_SEARCH_COMPARATORS */
export const VALUE_SEARCH_COMPARATORS_REVERSE_LOOKUP = {
	'<': 'LESS',
	'<=': 'LESS_OR_EQ',
	'>': 'GREATER',
	'>=': 'GREATER_OR_EQ',
	'...': 'BETWEEN',
} as const;

/** Standard CRUD operation map */
export const PERMS_CRUD_ENUM = {
	READ: 'read',
	INSERT: 'insert',
	UPDATE: 'update',
	DELETE: 'delete',
} as const;

/** Search wildcards */
export const SEARCH_WILDCARDS = ['*', '%'] as const;

/** Function value used in data layer and SQL transactions */
export const FUNC_VAL = 'func_val';

/** Audit log search types for read operation */
export const READ_AUDIT_LOG_SEARCH_TYPES_ENUM = {
	HASH_VALUE: 'hash_value',
	TIMESTAMP: 'timestamp',
	USERNAME: 'username',
} as const;

/** JWT key and pass file names */
export const JWT_ENUM = {
	JWT_PRIVATE_KEY_NAME: '.jwtPrivate.key',
	JWT_PUBLIC_KEY_NAME: '.jwtPublic.key',
	JWT_PASSPHRASE_NAME: '.jwtPass',
} as const;

/** ITC Channel Event types */
export const ITC_EVENT_TYPES = {
	DRAIN_MQTT_WILLS: 'drain-mqtt-wills',
	SHUTDOWN: 'shutdown',
	CHILD_STARTED: 'child_started',
	CHILD_STARTUP_PHASE: 'child_startup_phase',
	// A worker held for certification reports its load before binding a listener, and binds only once admitted.
	CHILD_COMPONENT_VERDICT: 'child_component_verdict',
	CHILD_ADMITTED: 'child_admitted',
	CERTIFICATION_REQUEST: 'certification_request',
	CERTIFICATION_RESPONSE: 'certification_response',
	CHILD_STOPPED: 'child_stopped',
	SCHEMA: 'schema',
	METRICS: 'metrics',
	GET_METRICS: 'get_metrics',
	RESTART: 'restart',
	START_JOB: 'start_job',
	JOB_CLEANUP_COMPLETE: 'job_cleanup_complete',
	COMPONENT_STATUS_REQUEST: 'component_status_request',
	COMPONENT_STATUS_RESPONSE: 'component_status_response',
	RESOURCE_OPENAPI_REQUEST: 'resource_openapi_request',
	RESOURCE_OPENAPI_RESPONSE: 'resource_openapi_response',
	// Main thread asks an HTTP worker for its resolved middleware chains (#1573); app HTTP
	// middleware is only registered on worker threads, so get_status must fetch it from one.
	MIDDLEWARE_CHAINS_REQUEST: 'middleware_chains_request',
	MIDDLEWARE_CHAINS_RESPONSE: 'middleware_chains_response',
	// MCP §3.7: route a client's response to a server→client request back to the
	// worker awaiting it (the response POST can land on any worker).
	MCP_CLIENT_RESPONSE: 'mcp_client_response',
	// #1736: components load per-worker, so a `server.registerOperation()` made there lands in
	// a worker-local OPERATION_FUNCTION_MAP the main-thread ops-API dispatcher can't see. A
	// worker announces each registration (OPERATION_REGISTERED) so the main thread can forward
	// an unrecognized operation to one registering worker for execution (REQUEST/RESPONSE).
	OPERATION_REGISTERED: 'operation_registered',
	OPERATION_EXECUTE_REQUEST: 'operation_execute_request',
	OPERATION_EXECUTE_RESPONSE: 'operation_execute_response',
	DROP_COMPONENT_REQUEST: 'drop_component_request',
	MAIN_THREAD_RESPONSE: 'main_thread_response',
} as const;

/** Supported thread types */
export const THREAD_TYPES = {
	HTTP: 'http',
	JOB: 'job',
	REPLICATION: 'replication',
} as const;

/** A version string for pre 4.0.0 comparison */
export const PRE_4_0_0_VERSION = '3.x.x';

/** Authentication audit statusses */
export const AUTH_AUDIT_STATUS = {
	SUCCESS: 'success',
	FAILURE: 'failure',
} as const;

/** Restore request fields that may carry pull-source credentials (signed URL, SAS, or store keys) and must be redacted before logging. */
export const RESTORE_SOURCE_FIELDS: ReadonlySet<string> = new Set(['source', 'archive_source']);

/** Authentication audit types */
export const AUTH_AUDIT_TYPES = {
	AUTHENTICATION: 'authentication',
	AUTHORIZATION: 'authorization',
} as const;
