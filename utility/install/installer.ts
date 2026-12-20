'use strict';

import * as os from 'node:os';
import { prompts } from '../interactivePrompts.ts';
import fs from 'fs-extra';
import _PropertiesReader from 'properties-reader';
const PropertiesReader = _PropertiesReader;
import chalk from 'chalk';
import * as path from 'node:path';
let ora; // Will be loaded dynamically as it's an ES module
import * as YAML from 'yaml';

import * as hdbLogger from '../logging/harper_logger.ts';
import * as envManager from '../environment/environmentManager.ts';
import * as hdbUtils from '../common_utils.ts';

import * as hdbInfoController from '../../dataLayer/hdbInfoController.ts';
import { packageJson, PRODUCT_NAME } from '../packageUtils.js';
import * as hdbTerms from '../hdbTerms.ts';
const { CONFIG_PARAMS } = hdbTerms;
import _installValidator from '../../validation/installValidator.ts';
const installValidator = _installValidator;
import _mountHdb from '../mount_hdb.ts';
const mountHdb = _mountHdb;
import * as configUtils from '../../config/configUtils.ts';
import * as userOps from '../../security/user.ts';
import * as roleOps from '../../security/role.ts';
import _checkJwtTokens from './checkJWTTokensExist.ts';
const checkJwtTokens = _checkJwtTokens;
import * as globalSchema from '../globalSchema.ts';
import { promisify } from 'node:util';
const pSchemaToGlobal = promisify(globalSchema.setSchemaDataToGlobal);
import * as keys from '../../security/keys.ts';
import { confirmNewInstall, seedNewInstall } from '../../upgrade/featureActivation.ts';
import { closeDatabase, databases, resolveDatabaseStorageRoot } from '../../resources/databases.ts';
import { resolveConfiguredPath } from '../../config/componentEnvPrepass.ts';
import * as initPaths from '../../dataLayer/harperBridge/lmdbBridge/lmdbUtility/initializePaths.ts';

const HDB_PROMPT_MSG = (msg) => chalk.magenta.bold(msg);
const LINE_BREAK = os.EOL;
const PROMPT_PREFIX = '';
const INSTALL_START_MSG = `Starting ${PRODUCT_NAME} install...`;
const INSTALL_COMPLETE_MSG = `${PRODUCT_NAME} installation was successful.`;
const UPGRADE_MSG = `An out of date version of ${PRODUCT_NAME} is already installed.`;
const HDB_EXISTS_MSG = `It appears that ${PRODUCT_NAME} is already installed. Exiting install...`;
const ABORT_MSG = 'Aborting install';
const PROCESS_HOME = os.homedir();
const DEFAULT_HDB_ROOT = path.join(PROCESS_HOME, hdbTerms.HDB_ROOT_DIR_NAME);
const DEFAULT_ADMIN_USERNAME = 'admin';
// Intentionally null (not 'localhost'). Persisting a concrete node.hostname here cements a
// wrong identity: getThisNodeName() prefers node.hostname over replication.hostname, so a
// planted 'localhost' makes the node fail to find its own hdb_nodes self-row and silently
// disable user-DB replication (harper-pro#351 — exposed by in-place v4->v5 upgrades, where
// the install/migration boot would otherwise default this to 'localhost'). Leaving it unset
// preserves the working fallback chain (replication.hostname -> cert CN -> listening port).
const DEFAULT_NODE_HOSTNAME = null;
const DEFAULT_CONFIG_MODE = 'dev';

const DEV_MODE_CONFIG = {
	[CONFIG_PARAMS.HTTP_CORS]: true,
	[CONFIG_PARAMS.HTTP_CORSACCESSLIST]: ['*'],
	[CONFIG_PARAMS.HTTP_PORT]: 9926,
	[CONFIG_PARAMS.AUTHENTICATION_AUTHORIZELOCAL]: true,
	[CONFIG_PARAMS.THREADS_COUNT]: 1,
	[CONFIG_PARAMS.THREADS_DEBUG]: true,
	[CONFIG_PARAMS.LOGGING_STDSTREAMS]: true,
	[CONFIG_PARAMS.LOGGING_LEVEL]: 'info',
	[CONFIG_PARAMS.OPERATIONSAPI_NETWORK_PORT]: 9925,
	[CONFIG_PARAMS.LOCALSTUDIO_ENABLED]: true,
	[CONFIG_PARAMS.NODE_HOSTNAME]: DEFAULT_NODE_HOSTNAME,
	[CONFIG_PARAMS.APPLICATIONS_ALLOWEDDIRECTORY]: 'any',
};

// Install prompts
const INSTALL_PROMPTS = {
	DESTINATION: `Please enter a destination for ${PRODUCT_NAME}:`,
	HDB_USERNAME: 'Please enter a username for the administrative user:',
	HDB_PASS: 'Please enter a password for the administrative user:',
	NODE_HOSTNAME: `Please enter the hostname for the ${PRODUCT_NAME} instance:`,
	DEFAULTS_MODE: 'Default Config - dev (easy access/debugging) or prod (security/performance): (dev/prod)',
};

import assignCMDENVVariables from '../assignCmdEnvVariables.ts';
const cfgEnv: Record<string, string | undefined> = {};
let hdbRoot = undefined;
let conditionalRollback = false;
let rootExistedBeforeInstall = false;
let preExistingRootEntries: Set<string> | null = null;
let preExistingStorageDirEntries: Map<string, Set<string>> | null = null;
let candidateSystemDbPaths: string[] | null = null;
let preExistingSystemDbPaths: Set<string> | null = null;
let systemStoreExistedBeforeInstall = false;
let ignoreExisting = false;
let bootPropsCreated = true;

/**
 * This module orchestrates the installation of Harper.
 */

export { install, updateConfigEnv, setIgnoreExisting, resolveInstallDestination, installPrompts };
install.createSuperUser = createSuperUser;

/**
 * Expands a `~/...` install destination to an absolute path so every downstream consumer
 * (directory creation, boot props file, harperdb-config.yaml) resolves the same location instead
 * of each independently (and inconsistently) trying to expand it (harper#672). Absolute paths and
 * plain relative paths (no `~`, no leading `/`) are returned unchanged, preserving the existing
 * cwd-relative behavior for relative paths.
 */
function resolveInstallDestination(value: string): string {
	return resolveConfiguredPath(value, undefined) ?? value;
}

function getHdbConfigPath(): string | undefined {
	return (
		assignCMDENVVariables([hdbTerms.INSTALL_PROMPTS.HDB_CONFIG])[hdbTerms.INSTALL_PROMPTS.HDB_CONFIG] ||
		cfgEnv[hdbTerms.INSTALL_PROMPTS.HDB_CONFIG]
	);
}

function isRootNamedHdbConfig(hdbConfigPath: string | undefined, rootDir: string | undefined): boolean {
	if (!hdbConfigPath || !rootDir) return false;
	const resolvedConfig = path.resolve(hdbConfigPath);
	const baseName = path.basename(resolvedConfig);
	return (
		path.dirname(resolvedConfig) === path.resolve(rootDir) &&
		(baseName === hdbTerms.HARPER_CONFIG_FILE || baseName === hdbTerms.HDB_CONFIG_FILE)
	);
}

function getCandidateSystemDbPaths(
	rootDir: string,
	...configSources: Array<Record<string, any> | undefined>
): string[] {
	const systemDbPaths = new Set<string>([
		path.join(rootDir, hdbTerms.DATABASES_DIR_NAME, hdbTerms.SYSTEM_SCHEMA_NAME),
		path.join(rootDir, hdbTerms.DATABASES_DIR_NAME, `${hdbTerms.SYSTEM_SCHEMA_NAME}.mdb`),
		path.join(rootDir, hdbTerms.LEGACY_DATABASES_DIR_NAME, hdbTerms.SYSTEM_SCHEMA_NAME),
		path.join(rootDir, hdbTerms.LEGACY_DATABASES_DIR_NAME, `${hdbTerms.SYSTEM_SCHEMA_NAME}.mdb`),
		path.join(rootDir, hdbTerms.SYSTEM_SCHEMA_NAME, 'hdb_user.mdb'),
	]);
	for (const cfg of configSources) {
		if (!cfg) continue;
		const rawStoragePath = cfg[hdbTerms.CONFIG_PARAMS.STORAGE_PATH.toLowerCase()] ?? cfg.storage?.path;
		const customStorageDir = resolveConfiguredPath(rawStoragePath, rootDir);
		if (customStorageDir) {
			systemDbPaths.add(path.join(customStorageDir, hdbTerms.SYSTEM_SCHEMA_NAME));
			systemDbPaths.add(path.join(customStorageDir, `${hdbTerms.SYSTEM_SCHEMA_NAME}.mdb`));
		}
		const rawSystemDbPath =
			cfg[hdbTerms.CONFIG_PARAMS.DATABASES]?.[hdbTerms.SYSTEM_SCHEMA_NAME]?.path ??
			cfg.databases?.[hdbTerms.SYSTEM_SCHEMA_NAME]?.path;
		const customSystemDbPath = resolveConfiguredPath(rawSystemDbPath, rootDir);
		if (customSystemDbPath) {
			systemDbPaths.add(customSystemDbPath);
			systemDbPaths.add(`${customSystemDbPath}.mdb`);
			systemDbPaths.add(path.join(customSystemDbPath, hdbTerms.SYSTEM_SCHEMA_NAME));
			systemDbPaths.add(path.join(customSystemDbPath, `${hdbTerms.SYSTEM_SCHEMA_NAME}.mdb`));
			systemDbPaths.add(path.join(customSystemDbPath, 'hdb_user.mdb'));
		}
	}
	return Array.from(systemDbPaths);
}

function isOccupiedStore(storePath: string): boolean {
	try {
		const entry = fs.lstatSync(storePath);
		let stat;
		try {
			stat = fs.statSync(storePath);
		} catch (error) {
			if (entry.isSymbolicLink() && error.code === 'ENOENT') return true;
			throw error;
		}
		return !stat.isDirectory() || fs.readdirSync(storePath).length > 0;
	} catch (error) {
		if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
		throw error;
	}
}

/**
 * A resumed clone reaches install() over stores an earlier release wrote, with or without `system`.
 * Only what a store leaves counts: an LMDB file, or a directory holding one or RocksDB's `CURRENT`.
 * A volume's `lost+found`, which a non-root process cannot list, a log directory or an empty
 * `system` directory does not turn a new install into an unknown one. A storage path that cannot be
 * read at all is not evidence of a new install.
 */
function installFoundExistingStore(...configSources: Array<Record<string, any> | undefined>): boolean {
	const isLmdbFile = (name: string) => name.toLowerCase().endsWith('.mdb');
	const isFile = (filePath: string) => fs.statSync(filePath, { throwIfNoEntry: false })?.isFile() === true;
	const holdsStore = (dirPath: string) =>
		fs.readdirSync(dirPath).some((name) => {
			const entryPath = path.join(dirPath, name);
			if (isLmdbFile(name) && isFile(entryPath)) return true;
			try {
				return fs
					.readdirSync(entryPath)
					.some((child) => (child === 'CURRENT' || isLmdbFile(child)) && isFile(path.join(entryPath, child)));
			} catch (error) {
				// neither a directory nor a link to one; anything else could be a store this process cannot list
				return !['ENOTDIR', 'ENOENT'].includes((error as NodeJS.ErrnoException).code!);
			}
		});
	try {
		const systemStoreOccupied = (storePath: string) =>
			!storePath.endsWith('-lock') && preExistingSystemDbPaths?.has(storePath) && isOccupiedStore(storePath);
		if (candidateSystemDbPaths?.some(systemStoreOccupied)) return true;
		for (const fileName of [hdbTerms.HARPER_CONFIG_FILE, hdbTerms.HDB_CONFIG_FILE]) {
			const rootConfigPath = path.join(hdbRoot, fileName);
			if (fs.existsSync(rootConfigPath)) configSources.push(YAML.parse(fs.readFileSync(rootConfigPath, 'utf8')));
		}
		const storeDirs = new Set(preExistingStorageDirEntries?.keys());
		// the installer resolves a configured path against the root, the loader against the working directory
		const addStoreDir = (configuredPath: unknown) => {
			if (typeof configuredPath !== 'string' || !configuredPath) return;
			storeDirs.add(path.resolve(configuredPath));
			const underRoot = resolveConfiguredPath(configuredPath, hdbRoot);
			if (underRoot) storeDirs.add(underRoot);
		};
		storeDirs.add(path.join(hdbRoot, hdbTerms.LEGACY_DATABASES_DIR_NAME));
		addStoreDir(process.env.STORAGE_PATH);
		// the loader takes this one as given, relative to the working directory
		if (process.env.SCHEMAS_DATA_PATH) storeDirs.add(path.resolve(process.env.SCHEMAS_DATA_PATH));
		for (const cfg of configSources) {
			for (const database of Object.values<any>(cfg?.databases ?? {})) {
				addStoreDir(database?.path);
				for (const table of Object.values<any>(database?.tables ?? {})) addStoreDir(table?.path);
			}
		}
		for (const dirPath of storeDirs) {
			if (fs.existsSync(dirPath) && holdsStore(dirPath)) return true;
		}
		return false;
	} catch (error) {
		// a YAML parser's message can quote the line it failed on
		hdbLogger.warn(
			`Could not tell whether this install found an existing store (${(error as Error)?.name}), so it is treated as one`
		);
		return true;
	}
}

function getInstallSystemStorePaths(rootDir: string): string[] {
	const paths = new Set(getCandidateSystemDbPaths(rootDir));
	const addStore = (parent: string, name: string) => {
		paths.add(path.join(parent, name));
		paths.add(path.join(parent, `${name}.mdb`));
	};
	const system = hdbTerms.SYSTEM_SCHEMA_NAME;
	addStore(resolveDatabaseStorageRoot(system), system);
	const tableConfigs = envManager.get(CONFIG_PARAMS.DATABASES)?.[system]?.tables;
	for (const [name, config] of Object.entries(tableConfigs || {})) {
		if ((config as { path?: string })?.path) addStore(resolveDatabaseStorageRoot(system, name), name);
	}
	const args = assignCMDENVVariables(['DATABASES', 'STORAGE_PATH']);
	if (args.STORAGE_PATH) addStore(args.STORAGE_PATH, system);
	if (args.DATABASES) {
		const configs = JSON.parse(args.DATABASES);
		if (Array.isArray(configs)) {
			for (const config of configs) {
				const systemConfig = config?.[system];
				if (systemConfig?.path) addStore(systemConfig.path, system);
				for (const [name, tableConfig] of Object.entries(systemConfig?.tables || {})) {
					if ((tableConfig as { path?: string })?.path) addStore((tableConfig as { path: string }).path, name);
				}
			}
		}
	}
	return [...paths];
}

function isPreseededRootConfig(rootDir: string | undefined): boolean {
	const hdbConfigPath = getHdbConfigPath();
	if (!isRootNamedHdbConfig(hdbConfigPath, rootDir) || !rootDir) return false;
	const resolvedConfig = path.resolve(hdbConfigPath!);
	const otherConfigName =
		path.basename(resolvedConfig) === hdbTerms.HARPER_CONFIG_FILE
			? hdbTerms.HDB_CONFIG_FILE
			: hdbTerms.HARPER_CONFIG_FILE;
	if (fs.existsSync(path.join(rootDir, otherConfigName))) return false;
	if (getCandidateSystemDbPaths(rootDir).some(isOccupiedStore)) {
		return false;
	}
	return true;
}

/**
 * Calls all the functions that are needed to install Harper.
 * @returns {Promise<void>}
 */
async function install() {
	console.error(HDB_PROMPT_MSG(LINE_BREAK + INSTALL_START_MSG + LINE_BREAK));
	hdbLogger.notify(INSTALL_START_MSG);

	const hdbConfigPath = getHdbConfigPath();
	let configFromFile;
	if (hdbConfigPath) {
		configFromFile = getConfigFromFile(hdbConfigPath);
	}

	// Check to see if any cmd/env vars are passed that override install prompts.
	const promptOverride = Object.assign({}, configFromFile, checkForPromptOverride());

	// A cmd/env/config-file-sourced ROOTPATH skips the install prompt (and its `~/...`-expanding
	// filter) entirely, so resolve it here - before it's validated (installValidator, below) or
	// used anywhere else - to keep it consistent with the interactively-entered path (harper#672).
	if (promptOverride[hdbTerms.INSTALL_PROMPTS.ROOTPATH] != null) {
		promptOverride[hdbTerms.INSTALL_PROMPTS.ROOTPATH] = resolveInstallDestination(
			promptOverride[hdbTerms.INSTALL_PROMPTS.ROOTPATH]
		);
	}

	const hasRequiredPromptOverrides =
		promptOverride[hdbTerms.INSTALL_PROMPTS.ROOTPATH] &&
		promptOverride[hdbTerms.INSTALL_PROMPTS.HDB_ADMIN_USERNAME] &&
		promptOverride[hdbTerms.INSTALL_PROMPTS.HDB_ADMIN_PASSWORD];

	if (
		hasRequiredPromptOverrides &&
		!promptOverride[hdbTerms.INSTALL_PROMPTS.REPLICATION_HOSTNAME] &&
		!promptOverride[hdbTerms.INSTALL_PROMPTS.NODE_HOSTNAME]
	) {
		promptOverride[hdbTerms.INSTALL_PROMPTS.NODE_HOSTNAME] = null;
	}

	// REPLICATION_HOSTNAME was renamed to NODE_HOSTNAME in v5, but we still support the replication value if provided
	if (promptOverride[hdbTerms.INSTALL_PROMPTS.REPLICATION_HOSTNAME]) {
		promptOverride[hdbTerms.INSTALL_PROMPTS.NODE_HOSTNAME] =
			promptOverride[hdbTerms.INSTALL_PROMPTS.REPLICATION_HOSTNAME];
	}

	// For backwards compatibility for a time before DEFAULTS_MODE (and host name) assume prod when these args used
	if (hasRequiredPromptOverrides && promptOverride[hdbTerms.INSTALL_PROMPTS.DEFAULTS_MODE] === undefined) {
		promptOverride[hdbTerms.INSTALL_PROMPTS.DEFAULTS_MODE] = 'prod';
	}

	// Validate any cmd/env params passed to install
	const validationError = installValidator(promptOverride);
	if (validationError) {
		throw validationError.message;
	}

	// Check for an existing installation of Harper.
	await checkForExistingInstall(isRootNamedHdbConfig(hdbConfigPath, hdbConfigPath && path.dirname(hdbConfigPath)));

	// Prompt the user with params needed for install.
	const installParams = await installPrompts(promptOverride);

	// HDB root is the one of the first params we need for install.
	hdbRoot = installParams[hdbTerms.INSTALL_PROMPTS.ROOTPATH];

	conditionalRollback = Boolean(
		hdbConfigPath && hdbRoot && path.resolve(path.dirname(hdbConfigPath)) === path.resolve(hdbRoot)
	);

	// We allow HDB to run without a boot file we check for a harperdb-config.yaml
	if (
		!ignoreExisting &&
		!isPreseededRootConfig(hdbRoot) &&
		((await fs.pathExists(path.join(hdbRoot, hdbTerms.HARPER_CONFIG_FILE))) ||
			(await fs.pathExists(path.join(hdbRoot, hdbTerms.HDB_CONFIG_FILE))))
	) {
		console.error(HDB_EXISTS_MSG);
		process.exit();
	}

	if (!ora) {
		ora = (await import('ora')).default;
	}
	const spinner = ora({
		prefixText: HDB_PROMPT_MSG('Installing'),
		color: 'magenta',
		spinner: 'simpleDots',
	});
	spinner.start();

	if (hdbUtils.isEmpty(hdbRoot)) {
		throw new Error('Installer should have the HDB root param at the stage it is in but it does not.');
	}
	envManager.setHdbBasePath(hdbRoot);
	const stagedInstall = stageInstallConfig(installParams);
	const rootTemplate = isRootNamedHdbConfig(hdbConfigPath, hdbRoot);
	const systemStorePaths = rootTemplate ? getInstallSystemStorePaths(hdbRoot) : [];
	if (!ignoreExisting && systemStorePaths.some(isOccupiedStore)) {
		spinner.stop();
		console.error(HDB_EXISTS_MSG);
		process.exit(0);
	}
	bootPropsCreated = false;
	rootExistedBeforeInstall = fs.existsSync(hdbRoot);
	preExistingRootEntries = rootExistedBeforeInstall ? new Set(fs.readdirSync(hdbRoot)) : null;
	const stagedJson = stagedInstall.configDoc.toJSON();
	const baseCandidatePaths = [
		...new Set([...getCandidateSystemDbPaths(hdbRoot, configFromFile, stagedJson), ...systemStorePaths]),
	];
	candidateSystemDbPaths = baseCandidatePaths.flatMap((p) => (p.endsWith('.mdb') ? [p, `${p}-lock`] : [p]));
	preExistingSystemDbPaths = new Set(candidateSystemDbPaths.filter((p) => fs.existsSync(p)));
	systemStoreExistedBeforeInstall = rootTemplate
		? systemStorePaths.some(isOccupiedStore)
		: preExistingSystemDbPaths.size > 0;
	preExistingStorageDirEntries = new Map();
	const storageDirs = new Set<string>([path.join(hdbRoot, hdbTerms.DATABASES_DIR_NAME)]);
	for (const cfg of [configFromFile, stagedJson]) {
		const resolved = resolveConfiguredPath(
			cfg?.[hdbTerms.CONFIG_PARAMS.STORAGE_PATH.toLowerCase()] ?? cfg?.storage?.path,
			hdbRoot
		);
		if (resolved) storageDirs.add(resolved);
	}
	for (const storePath of systemStorePaths) {
		storageDirs.add(path.dirname(storePath));
		if (!isOccupiedStore(storePath)) storageDirs.add(storePath);
	}
	for (const dirPath of storageDirs) {
		try {
			if (fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()) {
				preExistingStorageDirEntries.set(dirPath, new Set(fs.readdirSync(dirPath)));
			}
		} catch {}
	}

	try {
		try {
			await mountHdb(hdbRoot, () => {
				try {
					configUtils.validateStagedInstallConfig(stagedInstall);
				} catch (configErr) {
					if (!rootTemplate) rollbackInstall(configErr);
					throw configErr;
				}
				// Before the first database of the process opens, and only when this install creates every
				// store: one that was already there keeps whatever its own history says.
				if (!installFoundExistingStore(configFromFile, stagedJson)) seedNewInstall(hdbRoot);
			});
			await createBootPropertiesFile();
		} catch (error) {
			if (rootTemplate) {
				await closeCreatedSystemDatabaseForRollback();
				rollbackInstall(error);
			}
			throw error;
		}

		// Create the harperdb-config.yaml file
		await createConfigFile(stagedInstall);
	} finally {
		bootPropsCreated = true;
		rootExistedBeforeInstall = false;
		preExistingRootEntries = null;
		preExistingStorageDirEntries = null;
		candidateSystemDbPaths = null;
		preExistingSystemDbPaths = null;
		systemStoreExistedBeforeInstall = false;
	}

	// Past the last step that rolls the install back, and before the version stamp. Without the record
	// the node is still installed: its gated features stay off until the operation records one.
	try {
		confirmNewInstall(hdbRoot);
	} catch (error) {
		hdbLogger.error(
			`Could not record the activated feature version, so version-gated features stay off after this process until ${hdbTerms.OPERATIONS_ENUM.ACTIVATE_FEATURES} is run`,
			error
		);
	}

	// At this point there should be config and Harper folders so re-init log settings to update
	hdbLogger.initLogSettings(true);

	// Create the super user.
	await createSuperUser(installParams);

	// Create cert and private keys.
	await keys.updateConfigCert();
	await keys.generateCertsKeys();

	// Insert current version of Harper into versions table.
	await insertHdbVersionInfo();

	// Checks that the RSA keys exist for JWT generation, if not we create them.
	checkJwtTokens();

	spinner.stop();

	console.error(HDB_PROMPT_MSG(LINE_BREAK + INSTALL_COMPLETE_MSG + LINE_BREAK));
	hdbLogger.notify(INSTALL_COMPLETE_MSG);
}

function getConfigFromFile(hdbConfigPath = getHdbConfigPath()) {
	let doc = YAML.parseDocument(fs.readFileSync(hdbConfigPath, 'utf8'), {
		simpleKeys: true,
	} as any);
	const flatCfg: any = configUtils.flattenConfig(doc.toJSON()) ?? {};

	// This ensures that if config file has rootpath, rootpath install prompt uses this value
	if (flatCfg[hdbTerms.CONFIG_PARAMS.ROOTPATH.toLowerCase()])
		flatCfg.ROOTPATH = flatCfg[hdbTerms.CONFIG_PARAMS.ROOTPATH.toLowerCase()];
	if (flatCfg[hdbTerms.CONFIG_PARAMS.NODE_HOSTNAME.toLowerCase()] !== undefined)
		flatCfg.NODE_HOSTNAME = flatCfg[hdbTerms.CONFIG_PARAMS.NODE_HOSTNAME.toLowerCase()];

	return flatCfg;
}

/**
 * Asks the user the questions needed to get Harper installed.
 * If cmd/env vats are passed to install the prompts will not be asked.
 * @param promptOverride - an object that contains all the params needed to install.
 * @returns {Promise<*>}
 */
async function installPrompts(promptOverride) {
	hdbLogger.trace('Getting install prompts and params.');

	const theme = { prefix: PROMPT_PREFIX };

	if (displayCmdEnvVar(promptOverride[hdbTerms.INSTALL_PROMPTS.ROOTPATH], INSTALL_PROMPTS.DESTINATION)) {
		const rootPath = await prompts.input({
			message: HDB_PROMPT_MSG(INSTALL_PROMPTS.DESTINATION),
			default: DEFAULT_HDB_ROOT,
			theme,
			validate: async (value) => {
				if (checkForEmptyValue(value)) return checkForEmptyValue(value);
				const resolved = resolveInstallDestination(value);
				if (await fs.pathExists(path.join(resolved, 'system', 'hdb_user.mdb')))
					return `'${resolved}' is already in use. Please enter a different path.`;
				return true;
			},
		});
		promptOverride[hdbTerms.INSTALL_PROMPTS.ROOTPATH] = resolveInstallDestination(rootPath);
	}

	if (displayCmdEnvVar(promptOverride[hdbTerms.INSTALL_PROMPTS.HDB_ADMIN_USERNAME], INSTALL_PROMPTS.HDB_USERNAME)) {
		promptOverride[hdbTerms.INSTALL_PROMPTS.HDB_ADMIN_USERNAME] = await prompts.input({
			message: HDB_PROMPT_MSG(INSTALL_PROMPTS.HDB_USERNAME),
			default: DEFAULT_ADMIN_USERNAME,
			theme,
			validate: (value) => {
				if (checkForEmptyValue(value)) return checkForEmptyValue(value);
				return true;
			},
		});
	}

	if (displayCmdEnvVar(promptOverride[hdbTerms.INSTALL_PROMPTS.HDB_ADMIN_PASSWORD], INSTALL_PROMPTS.HDB_PASS)) {
		promptOverride[hdbTerms.INSTALL_PROMPTS.HDB_ADMIN_PASSWORD] = await prompts.password({
			message: HDB_PROMPT_MSG(INSTALL_PROMPTS.HDB_PASS),
			theme,
			validate: (value) => {
				if (checkForEmptyValue(value)) return checkForEmptyValue(value);
				return true;
			},
		});
	}

	if (displayCmdEnvVar(promptOverride[hdbTerms.INSTALL_PROMPTS.NODE_HOSTNAME], INSTALL_PROMPTS.NODE_HOSTNAME)) {
		promptOverride[hdbTerms.INSTALL_PROMPTS.NODE_HOSTNAME] = await prompts.input({
			message: HDB_PROMPT_MSG(INSTALL_PROMPTS.NODE_HOSTNAME),
			default: DEFAULT_NODE_HOSTNAME ?? undefined,
			theme,
			// node.hostname is OPTIONAL — an unset value is valid and preferred when the operator
			// hasn't got a stable name to pin (it falls back to replication.hostname / cert CN /
			// listening port). Accept empty/unset rather than forcing a value, which is what used
			// to cement 'localhost' (harper-pro#351).
			validate: () => true,
		});
	}

	if (displayCmdEnvVar(promptOverride[hdbTerms.INSTALL_PROMPTS.DEFAULTS_MODE], INSTALL_PROMPTS.DEFAULTS_MODE)) {
		promptOverride[hdbTerms.INSTALL_PROMPTS.DEFAULTS_MODE] = await prompts.input({
			message: HDB_PROMPT_MSG(INSTALL_PROMPTS.DEFAULTS_MODE),
			default: DEFAULT_CONFIG_MODE,
			theme,
			validate: (value) => {
				if (checkForEmptyValue(value)) return checkForEmptyValue(value);
				if (value !== 'dev' && value !== 'prod') {
					return `Invalid response '${value}', options are 'dev' or 'prod'.`;
				}
				return true;
			},
		});
	}

	return promptOverride;
}

/**
 * Used to log prompt override values. A boolean is returned because this will
 * determine if the prompt is called or not.
 * @param value
 * @param msg
 * @returns {boolean}
 */
function displayCmdEnvVar(value, msg) {
	if (value !== undefined) {
		if (msg.includes('password')) {
			console.error(`${HDB_PROMPT_MSG(msg)} ${chalk.gray('[hidden]')}`);
			hdbLogger.trace(`${HDB_PROMPT_MSG(msg)} [hidden]`);
		} else {
			console.error(`${HDB_PROMPT_MSG(msg)} ${value}`);
			hdbLogger.trace(`${HDB_PROMPT_MSG(msg)} ${value}`);
		}
		return false;
	}

	return true;
}

/**
 * Checks for an empty value.
 * @param value
 * @returns {string|undefined}
 */
function checkForEmptyValue(value) {
	const val = value.replace(/ /g, '');
	if (val === '' || val === "''" || val === '""') {
		return 'Value cannot be empty.';
	}

	return undefined;
}

/**
 * Check the cmd/env vars for any values that should override the install prompts.
 */
function checkForPromptOverride() {
	const installPromptsArray = Object.keys(hdbTerms.INSTALL_PROMPTS);
	// The config refactor meant that some config values have multiple key names (old and new). Also some of the
	// prompts are not config file values. For this reason we search twice for any matching cmd/env vars.
	const promptCmdenvArgs = assignCMDENVVariables(installPromptsArray);
	const configCmdenvArgs = assignCMDENVVariables(Object.keys(hdbTerms.CONFIG_PARAM_MAP), true);
	const overrideValues = {};

	for (const install_prompt of installPromptsArray) {
		// Get the config param for a prompt. There will be only one config param for a config value, this is the value
		// that corresponds to a position in the config yaml file. This can be undefined because some of the prompts are
		// not config file values.
		const configParam = hdbTerms.CONFIG_PARAM_MAP[install_prompt.toLowerCase()];

		// If cmd/env var is passed that matches one of the install wizard prompts add it to override values object.
		if (promptCmdenvArgs[install_prompt]) {
			if (configParam === undefined) {
				overrideValues[install_prompt] = promptCmdenvArgs[install_prompt];
			} else {
				overrideValues[configParam.toUpperCase()] = promptCmdenvArgs[install_prompt];
			}

			// If the prompt has a corresponding config param and that config param is present in the cmd/env vars, set that value
			// to its corresponding prompt value.
		} else if (configParam !== undefined && configCmdenvArgs[configParam.toLowerCase()]) {
			overrideValues[install_prompt] = configCmdenvArgs[configParam.toLowerCase()];
		}
	}

	return overrideValues;
}

/**
 * Checks for an existing install of Harper and prompts user accordingly.
 * @returns {Promise<void>}
 */
async function checkForExistingInstall(rootNamedConfig = false) {
	hdbLogger.trace('Checking for existing install.');
	const bootPropPath = hdbUtils.getPropsFilePath();
	const bootFileExists = await fs.pathExists(bootPropPath);

	let hdbExists;
	if (bootFileExists) {
		hdbLogger.trace(`Install found an existing boot prop file at:${bootPropPath}`);
		const hdbProperties = PropertiesReader(bootPropPath);
		const configFilePath =
			configUtils.getConfigValue(hdbTerms.BOOT_PROP_PARAMS.SETTINGS_PATH_KEY) ||
			hdbProperties.get(hdbTerms.BOOT_PROP_PARAMS.SETTINGS_PATH_KEY);
		hdbExists = await fs.pathExists(configFilePath);
	}

	// If the boot file doesn't exist check to see if cli/env root path has been passed and
	// is pointing to an installed HDB
	if (!bootFileExists && hdbUtils.noBootFile() && !isPreseededRootConfig(hdbUtils.getEnvCliRootPath())) {
		hdbExists = true;
	}

	if (hdbExists && !ignoreExisting) {
		if (rootNamedConfig) {
			console.error(HDB_EXISTS_MSG);
			process.exit(0);
		}
		hdbLogger.trace(`Install found existing HDB config at:${bootPropPath}`);
		// getVersionUpdateInfo will only return an obj if there is an upgrade directive for the new version.
		const upgradeObj = await hdbInfoController.getVersionUpdateInfo();
		if (upgradeObj) {
			const upgradeToVerMsg = `Please use \`harperdb upgrade\` to update to ${packageJson.version}. Exiting install...`;
			console.error(LINE_BREAK + chalk.magenta.bold(UPGRADE_MSG));
			console.error(chalk.magenta.bold(upgradeToVerMsg));
			hdbLogger.error(upgradeToVerMsg);
		} else {
			console.error(LINE_BREAK + chalk.magenta.bold(HDB_EXISTS_MSG));
			hdbLogger.error(HDB_EXISTS_MSG);
		}
		process.exit(0);
	}
}

async function createBootPropertiesFile() {
	const hdbConfigPath = getHdbConfigPath();
	const configFilePath = isRootNamedHdbConfig(hdbConfigPath, hdbRoot)
		? path.resolve(hdbConfigPath!)
		: path.join(hdbRoot, hdbTerms.HARPER_CONFIG_FILE);

	let install_user;
	try {
		install_user = os.userInfo().username;
	} catch {
		// this could fail on android, try env variables
		install_user =
			process.env.USERNAME || process.env.USER || process.env.LOGNAME || process.env.LNAME || process.env.SUDO_USER;
	}

	if (install_user) {
		const bootPropsValue = `settings_path = ${configFilePath}
    install_user = ${install_user}`;

		const homeDir = hdbUtils.getHomeDir();
		const homeDirPath = path.join(homeDir, hdbTerms.HDB_HOME_DIR_NAME);
		const homeDirKeysDirPath = path.join(homeDirPath, hdbTerms.LICENSE_KEY_DIR_NAME);
		const propsFilePath = path.join(homeDirPath, hdbTerms.BOOT_PROPS_FILE_NAME);
		// Write boot props when: file doesn't exist, OR no explicit ROOTPATH was given (caller
		// accepts whatever path this install produces), OR the existing file points to a
		// settings_path that no longer exists (stale from a deleted previous install dir).
		let shouldWriteBootProps = !fs.existsSync(propsFilePath) || !hdbUtils.getEnvCliRootPath();
		if (!shouldWriteBootProps) {
			try {
				const content = fs.readFileSync(propsFilePath, 'utf8');
				// Anchor to line start (with /m) to avoid matching commented-out lines.
				const match = content.match(/^[ \t]*settings_path\s*=\s*(.+)/m);
				if (match) {
					const settingsPath = match[1].trim().replace(/^["']|["']$/g, '');
					if (!fs.existsSync(settingsPath)) {
						shouldWriteBootProps = true;
					}
				} else {
					shouldWriteBootProps = true;
				}
			} catch {
				shouldWriteBootProps = true;
			}
		}
		if (shouldWriteBootProps) {
			try {
				fs.mkdirpSync(homeDirPath, { mode: hdbTerms.HDB_FILE_PERMISSIONS });
				fs.mkdirpSync(homeDirKeysDirPath, { mode: hdbTerms.HDB_FILE_PERMISSIONS });
			} catch {
				console.error(
					`Could not make settings directory ${hdbTerms.HDB_HOME_DIR_NAME} in home directory.  Please check your permissions and try again.`
				);
			}

			try {
				await fs.writeFile(propsFilePath, bootPropsValue);
				bootPropsCreated = true;
			} catch (err) {
				hdbLogger.error(`There was an error creating the boot file at path: ${propsFilePath}`);
				throw err;
			}
		}

		envManager.setProperty(hdbTerms.HDB_SETTINGS_NAMES.INSTALL_USER, `${install_user}`);
		envManager.setProperty(hdbTerms.HDB_SETTINGS_NAMES.SETTINGS_PATH_KEY, configFilePath);
		envManager.setProperty(envManager.BOOT_PROPS_FILE_PATH, propsFilePath);
	}
}

/**
 * Applies the install-mode ('dev' | anything else => prod) config defaults to the given config args and
 * returns them.
 *
 * Pure: it does not read or mutate process.env, touch the filesystem, or log — the returned args are simply
 * what gets persisted to the config file. In particular a 'dev' install must NOT set process.env.DEV_MODE:
 * that flag is owned solely by the `harper dev` command (bin/harper.ts) and is the source of truth for
 * dev-only runtime behavior such as the component auto-reload watcher. Because install can run in-process
 * from `harper run .` (first-run install), setting it here would leak dev runtime behavior into a plain
 * `run` until the next restart. The dev defaults are still persisted to the config file regardless.
 *
 * @param args - config args (cmd/env values already merged with install params)
 * @param defaultsMode - the resolved DEFAULTS_MODE install param ('dev' or 'prod')
 * @param baseDoc - optional parsed HDB_CONFIG YAML document checked before applying mode defaults
 * @param defaultedKeys - optional set populated with keys that were filled from install-mode defaults
 * @returns the same args object, mutated in place, for convenience
 */
export function applyInstallModeDefaults(args, defaultsMode, baseDoc?: YAML.Document, defaultedKeys?: Set<string>) {
	const getConfigured = (cfg: string) => {
		const argVal = args[cfg.toLowerCase()] ?? args[cfg];
		if (argVal !== undefined) return argVal;
		if (!baseDoc) return undefined;
		const pathParts = cfg.split('_');
		const docVal = baseDoc.getIn(pathParts);
		if (docVal !== undefined) return docVal;
		if (pathParts.length > 1) {
			const parentVal = baseDoc.getIn(pathParts.slice(0, -1));
			if (typeof parentVal === 'boolean' || typeof parentVal === 'number') {
				return parentVal;
			}
		}
		return undefined;
	};
	if (defaultsMode === 'dev') {
		for (const cfg in DEV_MODE_CONFIG) {
			// Before setting http.port check that secure port is not being passed
			if (cfg === CONFIG_PARAMS.HTTP_PORT && getConfigured(CONFIG_PARAMS.HTTP_SECUREPORT) === undefined) {
				const hadArg = args[cfg.toLowerCase()] !== undefined || args[cfg] !== undefined;
				if (hadArg || getConfigured(cfg) === undefined) {
					args[cfg] = args[cfg.toLowerCase()] ?? args[cfg] ?? DEV_MODE_CONFIG[cfg];
					if (!hadArg) defaultedKeys?.add(cfg);
				}
				// set secure port to null to override default
				args[CONFIG_PARAMS.HTTP_SECUREPORT] = null;
				defaultedKeys?.add(CONFIG_PARAMS.HTTP_SECUREPORT);
				continue;
			} else if (cfg === CONFIG_PARAMS.HTTP_PORT) {
				continue;
			}

			// Before setting ops API port check that secure port is not being passed
			if (
				cfg === CONFIG_PARAMS.OPERATIONSAPI_NETWORK_PORT &&
				getConfigured(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_SECUREPORT) === undefined
			) {
				const hadArg = args[cfg.toLowerCase()] !== undefined || args[cfg] !== undefined;
				if (hadArg || getConfigured(cfg) === undefined) {
					args[cfg] = args[cfg.toLowerCase()] ?? args[cfg] ?? DEV_MODE_CONFIG[cfg];
					if (!hadArg) defaultedKeys?.add(cfg);
				}
				// set secure port to null to override default
				args[CONFIG_PARAMS.OPERATIONSAPI_NETWORK_SECUREPORT] = null;
				defaultedKeys?.add(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_SECUREPORT);
				continue;
			} else if (cfg === CONFIG_PARAMS.OPERATIONSAPI_NETWORK_PORT) {
				continue;
			}

			// Adding it would bring the stock `applications` section (spawn list included) into a template that
			// omits it; an unset allowedDirectory already allows any directory.
			if (cfg === CONFIG_PARAMS.APPLICATIONS_ALLOWEDDIRECTORY && baseDoc && !baseDoc.has('applications')) {
				continue;
			}
			if (getConfigured(cfg) === undefined) {
				args[cfg] = DEV_MODE_CONFIG[cfg];
				defaultedKeys?.add(cfg);
			}
		}
	} else {
		if (
			getConfigured(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_PORT) &&
			getConfigured(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_SECUREPORT) === undefined
		) {
			args[CONFIG_PARAMS.OPERATIONSAPI_NETWORK_SECUREPORT] = null;
			defaultedKeys?.add(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_SECUREPORT);
		}
		if (getConfigured(CONFIG_PARAMS.HTTP_PORT) && getConfigured(CONFIG_PARAMS.HTTP_SECUREPORT) === undefined) {
			args[CONFIG_PARAMS.HTTP_SECUREPORT] = null;
			defaultedKeys?.add(CONFIG_PARAMS.HTTP_SECUREPORT);
		}
	}
	return args;
}

function buildInstallConfigArgs(installParams: Record<string, any> = {}): {
	args: Record<string, any>;
	hdbConfigPath: string | undefined;
	defaultedArgKeys: Set<string>;
} {
	const hdbConfigPath = getHdbConfigPath();
	let baseDoc: YAML.Document | undefined;
	if (hdbConfigPath) {
		try {
			const parsed = configUtils.parseYamlDoc(hdbConfigPath);
			if (!parsed.errors?.length) {
				baseDoc = parsed;
			}
		} catch {}
	}
	const cliEnvArgs = assignCMDENVVariables(Object.keys(hdbTerms.CONFIG_PARAM_MAP), true);
	delete cliEnvArgs.rootpath;
	delete cliEnvArgs.hdb_root;
	const args: Record<string, any> = baseDoc
		? Object.assign({}, cliEnvArgs)
		: Object.assign({}, cliEnvArgs, installParams, cliEnvArgs);
	if (baseDoc) {
		if (installParams[hdbTerms.INSTALL_PROMPTS.ROOTPATH] !== undefined) {
			args[hdbTerms.INSTALL_PROMPTS.ROOTPATH] = installParams[hdbTerms.INSTALL_PROMPTS.ROOTPATH];
		}
		const baseNodeHostname = baseDoc.getIn(CONFIG_PARAMS.NODE_HOSTNAME.split('_'));
		if (
			installParams[hdbTerms.INSTALL_PROMPTS.NODE_HOSTNAME] !== undefined &&
			(cliEnvArgs[CONFIG_PARAMS.NODE_HOSTNAME.toLowerCase()] !== undefined ||
				cliEnvArgs[CONFIG_PARAMS.REPLICATION_HOSTNAME.toLowerCase()] !== undefined ||
				baseNodeHostname === undefined)
		) {
			args[hdbTerms.INSTALL_PROMPTS.NODE_HOSTNAME] = installParams[hdbTerms.INSTALL_PROMPTS.NODE_HOSTNAME];
		}
	}
	if (installParams[hdbTerms.INSTALL_PROMPTS.ROOTPATH] !== undefined) {
		delete args.rootpath;
		delete args.hdb_root;
	}
	const defaultsMode = installParams[hdbTerms.INSTALL_PROMPTS.DEFAULTS_MODE];
	if (defaultsMode !== undefined && defaultsMode !== 'dev' && defaultsMode !== 'prod') {
		const warn = `DEFAULTS_MODE value "${defaultsMode}" is not recognized (expected "dev" or "prod"). Using prod defaults.`;
		console.error(chalk.yellow.bold(`Warning: ${warn}`));
		hdbLogger.warn(warn);
	}
	const defaultedArgKeys = new Set<string>();
	applyInstallModeDefaults(args, defaultsMode, baseDoc, defaultedArgKeys);
	return { args, hdbConfigPath, defaultedArgKeys };
}

function stageInstallConfig(installParams: Record<string, any> = {}): configUtils.StagedInstallConfig {
	initPaths.resetPaths();
	const { args, hdbConfigPath, defaultedArgKeys } = buildInstallConfigArgs(installParams);
	return configUtils.stageInstallConfig(args, hdbConfigPath, defaultedArgKeys);
}

/**
 * Calls the util function that creates the Harper config file.
 * If an error occurs during the create install is rolled backed.
 * @returns {Promise<void>}
 */
async function createConfigFile(staged: configUtils.StagedInstallConfig) {
	hdbLogger.trace(`Creating ${PRODUCT_NAME} config file`);
	const hdbConfigPath = getHdbConfigPath();

	const overwriteRootNamedHdbConfig = isRootNamedHdbConfig(hdbConfigPath, hdbRoot);
	const resolvedConfigPath = overwriteRootNamedHdbConfig && hdbConfigPath ? path.resolve(hdbConfigPath) : undefined;
	const originalHdbConfigContent = resolvedConfigPath ? fs.readFileSync(resolvedConfigPath, 'utf8') : undefined;
	const backupConfigPath = resolvedConfigPath ? `${resolvedConfigPath}.install-backup-${process.pid}` : undefined;
	if (resolvedConfigPath && backupConfigPath) {
		try {
			// Not a copy: rollback renames this over the config, and a copy would carry the source's mode back.
			configUtils.atomicWriteFile(backupConfigPath, fs.readFileSync(resolvedConfigPath), {
				ownerOnly: true,
				replaces: resolvedConfigPath,
			});
		} catch (copyErr) {
			hdbLogger.warn(`Could not create backup copy of ${hdbConfigPath} at ${backupConfigPath}: ${copyErr}`);
		}
	}
	try {
		configUtils.writeStagedInstallConfig(
			staged,
			overwriteRootNamedHdbConfig && hdbConfigPath ? hdbConfigPath : undefined
		);
		envManager.initSync();
	} catch (configErr) {
		if (resolvedConfigPath) {
			let restored = false;
			if (backupConfigPath && fs.existsSync(backupConfigPath)) {
				try {
					fs.renameSync(backupConfigPath, resolvedConfigPath);
					restored = true;
				} catch {}
			}
			if (!restored && originalHdbConfigContent !== undefined) {
				try {
					configUtils.atomicWriteFile(resolvedConfigPath, originalHdbConfigContent, { ownerOnly: true });
					restored = true;
				} catch {
					try {
						let intact = false;
						try {
							intact = fs.readFileSync(resolvedConfigPath, 'utf8') === originalHdbConfigContent;
						} catch {}
						// writeFileSync truncates first, so never use it on a file that is still intact
						if (!intact) {
							fs.writeFileSync(resolvedConfigPath, originalHdbConfigContent, {
								encoding: 'utf8',
								mode: hdbTerms.SECRET_FILE_PERMISSIONS,
							});
						}
						restored = true;
					} catch (restoreErr) {
						const backupNote =
							backupConfigPath && fs.existsSync(backupConfigPath) ? ` (backup preserved at ${backupConfigPath})` : '';
						hdbLogger.error(`Failed to restore ${hdbConfigPath} during install rollback${backupNote}: ${restoreErr}`);
					}
				}
			}
			if (restored && backupConfigPath) {
				try {
					fs.rmSync(backupConfigPath, { force: true });
				} catch {}
			}
		}
		await closeCreatedSystemDatabaseForRollback();
		rollbackInstall(configErr);
		return;
	}
	if (backupConfigPath) {
		try {
			fs.rmSync(backupConfigPath, { force: true });
		} catch (rmErr) {
			hdbLogger.warn(`Could not remove backup copy at ${backupConfigPath}: ${rmErr}`);
		}
	}
}

async function closeCreatedSystemDatabaseForRollback() {
	if (systemStoreExistedBeforeInstall) return;
	try {
		const systemTables = databases[hdbTerms.SYSTEM_SCHEMA_NAME];
		if (!systemTables) return;
		for (const table of Object.values(systemTables) as any[]) {
			if (table?.dbisDB && table.dbisDB.status !== 'closed') {
				await table.dbisDB.close?.();
			}
		}
		await closeDatabase(hdbTerms.SYSTEM_SCHEMA_NAME);
	} catch (closeErr) {
		hdbLogger.warn(`Could not close system database during install rollback: ${closeErr}`);
	}
}

/**
 * Used to remove the .harperdb and hdb folder if there is an error with creating the config file.
 * @param errMsg
 */
function rollbackInstall(errMsg) {
	hdbLogger.error(`Error creating ${PRODUCT_NAME} config file. Rolling back install - ${errMsg}`);
	console.error(errMsg);
	console.error(ABORT_MSG);

	// Remove boot file folder.
	if (bootPropsCreated) {
		const harperdbBootFolder = path.resolve(envManager.get(envManager.BOOT_PROPS_FILE_PATH), '../');
		if (harperdbBootFolder) {
			fs.removeSync(harperdbBootFolder);
		}
	}

	// Remove HDB.
	if (hdbRoot) {
		const resolvedHdbRoot = path.resolve(hdbRoot);
		const hdbConfigPath = getHdbConfigPath();
		const resolvedConfigPath = hdbConfigPath ? path.resolve(hdbConfigPath) : undefined;
		const resolvedBackupPath = resolvedConfigPath ? `${resolvedConfigPath}.install-backup-${process.pid}` : undefined;
		// When hdbRoot already existed before install (or contains a root-placed HDB_CONFIG),
		// remove only entries created by this install and preserve pre-existing operator files.
		if (conditionalRollback || rootExistedBeforeInstall) {
			if (fs.existsSync(hdbRoot)) {
				const dir = fs.readdirSync(hdbRoot, { withFileTypes: true });
				dir.forEach((d) => {
					const fullPath = path.join((d as any).parentPath ?? (d as any).path, d.name);
					const resolvedFullPath = path.resolve(fullPath);
					if (
						!preExistingRootEntries?.has(d.name) &&
						resolvedFullPath !== resolvedConfigPath &&
						resolvedFullPath !== resolvedBackupPath
					) {
						fs.removeSync(fullPath);
					}
				});
			}
		} else {
			fs.removeSync(hdbRoot);
		}
		for (const [dirPath, existingEntries] of preExistingStorageDirEntries ?? []) {
			if (path.resolve(dirPath) !== resolvedHdbRoot && fs.existsSync(dirPath)) {
				for (const entryName of fs.readdirSync(dirPath)) {
					const fullPath = path.join(dirPath, entryName);
					const resolvedFullPath = path.resolve(fullPath);
					if (
						!existingEntries.has(entryName) &&
						resolvedFullPath !== resolvedConfigPath &&
						resolvedFullPath !== resolvedBackupPath
					) {
						fs.removeSync(fullPath);
					}
				}
			}
		}
		for (const sysDbPath of candidateSystemDbPaths ?? []) {
			if (!preExistingSystemDbPaths?.has(sysDbPath) && fs.existsSync(sysDbPath)) {
				fs.removeSync(sysDbPath);
			}
		}
	}

	process.exit(1);
}

/**
 * Creates a Harper role and then adds a use to that role.
 * @param role
 * @param adminUser
 * @returns {Promise<void>}
 */
async function createAdminUser(role, adminUser) {
	hdbLogger.trace('Creating admin user');

	await pSchemaToGlobal();
	let roleResponse;
	try {
		roleResponse = await roleOps.addRole(role);
	} catch (err) {
		// This is here to allow installs overtop of existing user/roles tables
		if (err.message.includes('already exists')) {
			adminUser = undefined;
		} else {
			err.message += 'Error creating role';
			throw err;
		}
	}

	if (adminUser) {
		try {
			adminUser.role = roleResponse.role;
			await userOps.addUser(adminUser);
		} catch (err) {
			err.message = `Error creating user - ${err}`;
			throw err;
		}
	}
}

/**
 * Create HDB admin user with input from user.
 * @param installParams
 * @returns {Promise<void>}
 */
async function createSuperUser(installParams) {
	hdbLogger.trace('Creating Super user.');
	const role = {
		role: 'super_user',
		permission: {
			super_user: true,
		},
	};

	const user = {
		username: installParams[hdbTerms.INSTALL_PROMPTS.HDB_ADMIN_USERNAME].toString(),
		password: installParams[hdbTerms.INSTALL_PROMPTS.HDB_ADMIN_PASSWORD].toString(),
		active: true,
	};

	await createAdminUser(role, user);
	delete installParams[hdbTerms.INSTALL_PROMPTS.HDB_ADMIN_USERNAME];
	delete installParams[hdbTerms.INSTALL_PROMPTS.HDB_ADMIN_PASSWORD];
}

/**
 * Makes a call to insert the hdbInfo table with the newly installed version,
 * @returns {Promise<void>}
 */
async function insertHdbVersionInfo() {
	const vers = packageJson.version;
	if (vers) {
		await hdbInfoController.insertHdbInstallInfo(vers);
	} else {
		throw new Error(`The version is missing/removed from ${PRODUCT_NAME} package.json`);
	}
}

function updateConfigEnv(value) {
	cfgEnv[hdbTerms.INSTALL_PROMPTS.HDB_CONFIG] = value;
}

function setIgnoreExisting(value) {
	ignoreExisting = value;
}
