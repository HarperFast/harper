'use strict';

import * as env from '../utility/environment/environmentManager.ts';
try {
	env.initSync();
} catch {
	/* tolerate ESM cycle TDZ; bin entry will re-call later */
}
// This unused restart import is here so that main thread loads ITC event listener defined in restart file. Do not remove.
import './restart.ts';
import * as terms from '../utility/hdbTerms.ts';
const { CONFIG_PARAMS } = terms;
import hdbLogger from '../utility/logging/harper_logger.ts';
import fs from 'fs-extra';
import * as path from 'node:path';
import checkJwtTokens from '../utility/install/checkJWTTokensExist.ts';
import { install } from '../utility/install/installer.ts';
import chalk from 'chalk';
import { packageJson, PRODUCT_NAME } from '../utility/packageUtils.js';
import * as hdbUtils from '../utility/common_utils.ts';
import * as installation from '../utility/installation.ts';
import * as configUtils from '../config/configUtils.ts';
import assignCMDENVVariables from '../utility/assignCmdEnvVariables.ts';
import * as upgrade from './upgrade.ts';
import { compactOnStart, migrateOnStart } from './copyDb.ts';
import minimist from 'minimist';
import * as keys from '../security/keys.ts';
import { startHTTPThreads } from '../server/threads/socketRouter.ts';
import { configuredHttpThreadCount } from '../server/threads/workerPools.ts';
import { beginProcessShutdown } from '../server/threads/manageThreads.ts';
import { createTerminationHandler, shutdownProcess } from '../server/threads/processShutdown.ts';
import { getProcessShutdownTimeoutMs } from '../components/shutdownDrain.ts';
import * as hdbInfoController from '../dataLayer/hdbInfoController.ts';
import { isReadOnlyMode } from '../resources/databases.ts';
import { declareTokenUseTable } from '../security/authn/oidc/tokenUseTable.ts';
import { ensureCertificateVerificationTables } from '../security/certificateVerification/verificationTables.ts';
import { getThisNodeName, getThisNodeHostname } from '../server/nodeName.ts';
import * as hdbTerms from '../utility/hdbTerms.ts';
import { getHdbPid, isProcessRunning } from '../utility/processManagement/processManagement.ts';
import { holdServerAdmission } from '../dataLayer/offlineRestoreLock.ts';
import { PACKAGE_ROOT } from '../utility/packageUtils.js';
import { enableCompileCache } from '../server/threads/compileCache.ts';
// Its imports register onStartup callbacks that runStartup() below must find already registered.
import '../server/itc/serverHandlers.ts';
import { logRollbackHold } from '../upgrade/featureActivation.ts';

let pmUtils;
let cmdArgs;
let skipExitListeners = false;

const UPGRADE_COMPLETE_MSG = `Upgrade complete. Starting ${PRODUCT_NAME}.`;
const UPGRADE_ERR = `Got an error while trying to upgrade your ${PRODUCT_NAME} instance. Exiting ${PRODUCT_NAME}.`;
const HDB_NOT_FOUND_MSG = `${PRODUCT_NAME} not found, starting install process.`;
const INSTALL_ERR = 'There was an error during install. Exiting.';
const HDB_STARTED = `${PRODUCT_NAME} successfully started.`;
const SAFE_MODE_MSG = `${PRODUCT_NAME} is running in safe mode (HARPER_SAFE_MODE); user applications and components will not be loaded.`;

function addUnhandleRejectionListener() {
	process.on('unhandledRejection', (reason, promise) => {
		hdbLogger.error('Unhandled promise rejection: Promise', promise, 'reason:', reason);
	});
}

function addExitListeners() {
	if (!skipExitListeners) {
		const removeHdbPid = () => {
			try {
				fs.removeSync(path.join(env.get(terms.CONFIG_PARAMS.ROOTPATH), terms.HDB_PID_FILE));
			} catch (error) {
				hdbLogger.error(`Unable to remove the ${PRODUCT_NAME} pid file during shutdown`, error);
			}
		};
		// Forward defence, not load-bearing today: nothing below can reach a worker start.
		process.on('exit', () => {
			beginProcessShutdown();
			removeHdbPid();
		});
		// The pid file stays until 'exit': while draining, the instance is still running and a repeated
		// `harper stop` is the second signal.
		const onSignal = createTerminationHandler({
			getTimeoutMs: getProcessShutdownTimeoutMs,
			shutdown: shutdownProcess,
			exit: () => process.exit(0),
		});
		process.on('SIGINT', onSignal);
		process.on('SIGQUIT', onSignal);
		process.on('SIGTERM', onSignal);
	}
}

/**
 * Do the initial checks and potential upgrades/installation
 * @param calledByInstall
 * @param calledByMain
 * @returns {Promise<void>}
 */
async function initialize(calledByInstall = false, calledByMain = false) {
	// Check to see if HDB is installed, if it isn't we call install.
	console.log(chalk.magenta(`Starting ${PRODUCT_NAME}...`));

	addUnhandleRejectionListener();

	hdbLogger.suppressLogging?.(() => {
		console.log(chalk.magenta('' + fs.readFileSync(path.join(PACKAGE_ROOT, 'static/ascii_logo.txt'))));
	});
	hdbLogger.debug('Checking to make sure hdb is installed');
	let installedDuringInit = false;
	if (installation.isHdbInstalled(env, hdbLogger) === false) {
		console.log(HDB_NOT_FOUND_MSG);
		// caches the mode now: the install applies storage.readOnly, but has to create the system database
		isReadOnlyMode();
		try {
			await install();
			installedDuringInit = true;
		} catch (err) {
			console.error(INSTALL_ERR, err);
			hdbLogger.error(err);
			process.exit(1);
		}
	}

	// The called by install check is here because if cmd/env args are passed to install (which calls run when done)
	// or auto-install just ran above, we do not need to update/backup the config file on run.
	if (!calledByInstall && !installedDuringInit) {
		// If run is called with cmd/env vars we create a backup of config and update config file.
		let parsedArgs = assignCMDENVVariables(Object.keys(terms.CONFIG_PARAM_MAP), true);

		// If HARPER_CONFIG or HARPER_SET_CONFIG is present, filter out any config keys that are set
		// in them to prevent individual env vars from overriding explicit runtime configuration
		const { filterArgsAgainstRuntimeConfig } = await import('../config/harperConfigEnvVars.ts');
		parsedArgs = filterArgsAgainstRuntimeConfig(parsedArgs);

		if (!hdbUtils.isEmpty(parsedArgs) && !hdbUtils.isEmptyOrZeroLength(Object.keys(parsedArgs))) {
			// The update reloads the file, which lacks an env config layer that a full volume refused to save, so
			// cache read-only mode first unless an argument sets it
			if (
				env.get(CONFIG_PARAMS.STORAGE_READONLY) &&
				parsedArgs[CONFIG_PARAMS.STORAGE_READONLY.toLowerCase()] === undefined
			)
				isReadOnlyMode();
			configUtils.updateConfigValue(undefined, undefined, parsedArgs, true, true);
		}
	}

	// The first read caches the mode, so it otherwise follows the config update above, which can set storage.readOnly
	if (isReadOnlyMode()) {
		console.log(chalk.yellow('\n*** RUNNING IN READ-ONLY MODE ***'));
		console.log(chalk.yellow('Database writes are disabled. Analytics collection is disabled.\n'));
	}

	// if this process is Harper restarting, the parent could still be compacting RocksDB on exit,
	// so we need to wait for the parent to exit
	if (process.env.HARPER_PARENT_PROCESS_PID) {
		const prevProcessPid = parseInt(process.env.HARPER_PARENT_PROCESS_PID);
		delete process.env.HARPER_PARENT_PROCESS_PID;
		if (isProcessRunning(prevProcessPid)) {
			hdbLogger.info(`Previous process ${prevProcessPid} is still running, waiting up to 15 seconds...`);
			// check if the previous process is still running, and if so, wait up to 15 seconds before timing out
			const timeout = setTimeout(() => {
				console.error(`Previous process ${prevProcessPid} is still running, exiting.`);
				process.exit(1);
			}, 15000);
			while (isProcessRunning(prevProcessPid)) {
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			hdbLogger.info(`Previous process ${prevProcessPid} has exited`);
			clearTimeout(timeout);
		}
	}

	// Check to see if Harper is already running by checking for a pid file
	// If found confirm it matches a currently running processes
	let hdbPid = getHdbPid();
	if (hdbPid) {
		hdbLogger.debug(`Error: ${PRODUCT_NAME} is already running`);
		console.error(`Error: ${PRODUCT_NAME} is already running (pid: ${hdbPid})`);
		process.exit(4);
	}
	// held to exit: in the launcher too, which reads `system` and finishes committed restores below
	const offlineRestore = holdServerAdmission();
	if (offlineRestore) {
		hdbLogger.error(offlineRestore);
		console.error(`Error: ${offlineRestore}`);
		process.exit(1);
	}

	addExitListeners();

	if (calledByMain) {
		// Write Harper PID to file for tracking purposes
		await fs.writeFile(path.join(env.get(hdbTerms.CONFIG_PARAMS.ROOTPATH), hdbTerms.HDB_PID_FILE), `${process.pid}`);
	}
	hdbLogger.info(`${PRODUCT_NAME} PID`, process.pid);

	// Before anything reads `system`: an offline restore (of `system` itself included) that committed and
	// then stopped short of clearing its marker is finished here, from its receipt file alone.
	try {
		await (await import('../dataLayer/restorePublication.ts')).finishCommittedRestoresBeforeStartup();
	} catch (error) {
		hdbLogger.error('Could not finish a committed restore before startup', error);
	}

	// Check to see if an upgrade is needed based on existing hdbInfo data. If so, we need to force the user to upgrade
	// before the server can be started.
	let upgradeVers;
	try {
		const updateObj = await hdbInfoController.getVersionUpdateInfo();
		if (updateObj !== undefined) {
			upgradeVers = updateObj[terms.UPGRADE_JSON_FIELD_NAMES_ENUM.UPGRADE_VERSION];
			await upgrade.upgrade(updateObj);
			console.log(UPGRADE_COMPLETE_MSG);
		}
	} catch (err) {
		if (upgradeVers) {
			console.error(
				`Got an error while trying to upgrade your ${PRODUCT_NAME} instance to version ${upgradeVers}. Exiting ${PRODUCT_NAME}.`,
				err
			);
			hdbLogger.error(err);
		} else {
			console.error(UPGRADE_ERR, err);
			hdbLogger.error(err);
		}
		process.exit(1);
	}

	// Every boot: data already at a 5.3.0 pre-release never runs the 5.3.0 directive (compareVersions sorts
	// those versions above 5.3.0). Before worker threads start, so they load the table with its expiration.
	if (!isReadOnlyMode()) {
		try {
			declareTokenUseTable();
		} catch (error) {
			hdbLogger.error('Starting without the declared system.hdb_oidc_token_use; the next start retries', error);
		}
		// A node that never verifies a client certificate still holds the rows its peers replicate.
		try {
			await ensureCertificateVerificationTables();
		} catch (error) {
			hdbLogger.error('Starting without the declared certificate verification tables; the next start retries', error);
		}
	}

	// A built-in component only activates when its config key is present. Fresh installs get these
	// keys from defaultConfig.yaml, but an in-place upgrade carries the old config forward without a
	// key added in a newer release (harper-pro#585). Ensure them on every boot — idempotent and
	// scoped to genuinely-new built-ins registered in this runtime — so the fix self-heals even when
	// a version bump ships no upgrade directive or a prior backfill write failed.
	const backfilledKeys = configUtils.ensureBuiltInComponentConfigKeys();
	if (backfilledKeys.length > 0) {
		hdbLogger.info(`Activated built-in component(s) absent from an upgraded config: ${backfilledKeys.join(', ')}`);
	}

	checkJwtTokens();

	await keys.reviewSelfSignedCert();
}
/**
 * Starts Harper DB threads
 * If the hdbBootProps file is not found, it is assumed an install needs to be performed.
 * @param calledByInstall - If run is called by install we want to ignore any
 * cmd/env args as they would have already been written to config on install.
 * @returns {Promise<void>}
 */
async function main(calledByInstall = false) {
	try {
		cmdArgs = minimist(process.argv);
		if (cmdArgs.ROOTPATH) {
			let harperConfigPath = path.join(cmdArgs.ROOTPATH, hdbTerms.HARPER_CONFIG_FILE);
			if (!fs.existsSync(harperConfigPath) && fs.existsSync(path.join(cmdArgs.ROOTPATH, hdbTerms.HARPER_CONFIG_FILE)))
				harperConfigPath = path.join(cmdArgs.ROOTPATH, hdbTerms.HDB_CONFIG_FILE);
			configUtils.updateConfigObject('settings_path', harperConfigPath);
		}
		await initialize(calledByInstall, true);
		// after bin/harper.ts's earlier call: covers a fresh install, entries that call main() directly, and a rootPath
		// that initialize() just moved
		enableCompileCache(env.get(terms.CONFIG_PARAMS.ROOTPATH));

		if (process.env.HARPER_SAFE_MODE) hdbLogger.notify(SAFE_MODE_MSG);

		// Drain onStartup hooks after install/initialize so server.X singletons
		// (server.http, server.getUser, etc.) and auth.ts's onStartup table()
		// call see the populated env / installed hdbBasePath.
		const lifecycle = await import('../utility/lifecycle.ts');
		await lifecycle.runStartup();

		if (env.get(terms.CONFIG_PARAMS.STORAGE_COMPACTONSTART)) await compactOnStart();
		if (env.get(terms.CONFIG_PARAMS.STORAGE_MIGRATEONSTART)) await migrateOnStart();

		const isScripted = process.env.IS_SCRIPTED_SERVICE && !cmdArgs.service;

		await startHTTPThreads(configuredHttpThreadCount());
		logRollbackHold();
		// After every worker has bound its ports, so a metrics port that collides with one of them is the one refused.
		if (env.get(CONFIG_PARAMS.ANALYTICS_METRICSPORT) != null) {
			void import('../server/metricsListener.ts')
				.then(({ startMetricsListener }) => startMetricsListener())
				.catch((error) => hdbLogger.error('Unable to start the metrics listener', error));
		}
		// after main settled interrupted deploys and every pool worker reported what it loaded
		import('../components/operations.ts').then(
			({ retryPendingBranchRemovals }) => retryPendingBranchRemovals(),
			(error) => hdbLogger.error(error)
		);

		if (!isScripted) started();
	} catch (err) {
		console.error(err);
		hdbLogger.error(err);
		process.exit(1);
	}
}
function started() {
	// Console log Harper dog logo
	hdbLogger.suppressLogging(() => {
		console.log(chalk.magenta(`${PRODUCT_NAME} ${packageJson.version} successfully started`));
	});
	hdbLogger.notify(HDB_STARTED);
}
/**
 * Launches a separate process for Harper and then exits. This is an unusual practice and is anathema
 * to the way processes are typically handled, both in terminal and for services (systemd), but this functionality
 * is retained for legacy purposes.
 * @returns {Promise<void>} // ha ha, it doesn't!
 */
async function launch(exit = true) {
	skipExitListeners = !exit;
	try {
		if (pmUtils === undefined) pmUtils = await import('../utility/processManagement/processManagement.ts');
		hdbLogger.debug('initializing processManagement...');
		await initialize();
		hdbLogger.debug('Starting new main process');

		await pmUtils.startService(terms.PROCESS_DESCRIPTORS.HDB, true);
		started();
		if (exit) process.exit(0);
	} catch (err) {
		console.error(err);
		hdbLogger.error(err);
		process.exit(1);
	}
}

export { addExitListeners };
export { launch };
export { main };
export { startupLog };

/**
 * Logs running services and relevant ports/information.
 * Called by worker thread 1 once all servers have started
 * @param portResolutions
 */
function startupLog(portResolutions: any) {
	// Adds padding to a string
	const padding = 20;
	const pad = (param) => param.padEnd(padding);
	let logMsg = '\n';

	if (isReadOnlyMode()) {
		logMsg += `${pad('Mode:')}${chalk.yellow('READ-ONLY')}\n`;
	}

	logMsg += `${pad('Version:')}${packageJson.version}\n`;

	logMsg += `${pad('Hostname:')}${getThisNodeName()}\n`;

	logMsg += `${pad('Worker Threads:')}${env.get(CONFIG_PARAMS.THREADS_COUNT)}\n`;

	logMsg += `${pad('Root Path:')}${env.get(CONFIG_PARAMS.ROOTPATH)}\n`;

	if (env.get(CONFIG_PARAMS.THREADS_DEBUG) !== false) {
		logMsg += `${pad('Debugging:')}enabled: true`;
		logMsg += env.get(CONFIG_PARAMS.THREADS_DEBUG_PORT)
			? `, TCP: ${env.get(CONFIG_PARAMS.THREADS_DEBUG_PORT)}\n`
			: '\n';
	}
	const logFilePath = path.join(configUtils.getConfigPath(CONFIG_PARAMS.LOGGING_ROOT), 'hdb.log');
	logMsg += `${pad('Logging:')}level: ${env.get(CONFIG_PARAMS.LOGGING_LEVEL)}, location: ${
		logFilePath + (env.get(CONFIG_PARAMS.LOGGING_STDSTREAMS) ? ', stdout/err' : '')
	}\n`;

	// Database Log aka Applications API aka http (in config)
	logMsg += pad('Default:');
	logMsg += env.get(CONFIG_PARAMS.HTTP_PORT) ? `HTTP (and WS): ${env.get(CONFIG_PARAMS.HTTP_PORT)}, ` : '';
	logMsg += env.get(CONFIG_PARAMS.HTTP_SECUREPORT) ? `HTTPS (and WS): ${env.get(CONFIG_PARAMS.HTTP_SECUREPORT)}, ` : '';
	logMsg += `CORS: ${
		env.get(CONFIG_PARAMS.HTTP_CORS) ? `enabled for ${env.get(CONFIG_PARAMS.HTTP_CORSACCESSLIST)}` : 'disabled'
	}\n`;

	// Operations API Log
	logMsg += pad('Operations API:');
	logMsg += env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_PORT)
		? `HTTP: ${env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_PORT)}, `
		: '';
	logMsg += env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_SECUREPORT)
		? `HTTPS: ${env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_SECUREPORT)}, `
		: '';
	logMsg += `CORS: ${
		env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORS)
			? `enabled for ${env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORSACCESSLIST)}`
			: 'disabled'
	}`;
	logMsg += `, unix socket: ${configUtils.getConfigPath(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_DOMAINSOCKET)}\n`;
	if (env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_PORT)) {
		logMsg += `${pad('')}http://${getThisNodeHostname()}:${env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_PORT)}/\n`;
	}
	if (env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_SECUREPORT)) {
		logMsg += `\n${pad('')}https://${getThisNodeHostname()}:${env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_SECUREPORT)}/\n`;
	}

	// MQTT Log
	logMsg += pad('MQTT:');
	logMsg += env.get(CONFIG_PARAMS.MQTT_NETWORK_PORT) ? `TCP: ${env.get(CONFIG_PARAMS.MQTT_NETWORK_PORT)}, ` : '';
	logMsg += env.get(CONFIG_PARAMS.MQTT_NETWORK_SECUREPORT)
		? `TLS: ${env.get(CONFIG_PARAMS.MQTT_NETWORK_SECUREPORT)}`
		: '';
	logMsg +=
		env.get(CONFIG_PARAMS.MQTT_WEBSOCKET) && env.get(CONFIG_PARAMS.HTTP_PORT)
			? `, WS: ${env.get(CONFIG_PARAMS.HTTP_PORT)}`
			: '';
	logMsg +=
		env.get(CONFIG_PARAMS.MQTT_WEBSOCKET) && env.get(CONFIG_PARAMS.HTTP_SECUREPORT)
			? `, WSS: ${env.get(CONFIG_PARAMS.HTTP_SECUREPORT)}\n`
			: '\n';

	if (env.get(CONFIG_PARAMS.REPLICATION_URL)) {
		let repLog = `${pad('Replication:')}\n`;

		repLog += `${pad('Replication Url:')}${env.get(CONFIG_PARAMS.REPLICATION_URL)}\n`;
		// Replication log
		const replicationPort =
			env.get(CONFIG_PARAMS.REPLICATION_PORT) ?? env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_PORT);
		const replicationSecurePort =
			env.get(CONFIG_PARAMS.REPLICATION_SECUREPORT) ?? env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_SECUREPORT);

		repLog += replicationPort ? `WS: ${replicationPort}, ` : '';
		repLog += replicationSecurePort ? `WSS: ${replicationSecurePort} ` : '';
		logMsg += `${repLog.slice(0, -2)}\n`;
	}

	// Extract all non-default components from the config file
	let components = [];
	const configObj = configUtils.getConfigObj();
	for (const cfg in configObj) {
		if (configObj[cfg]?.package) components.push(cfg);
	}

	// portResolutions is a Map of port to protocol name and component name built in threadServer.js
	// we iterate through the map to build a log for REST and for any components that are using custom ports
	let comps = {};
	let restHostnames = [];
	let restLog = `${pad('REST:')}`;
	for (const [key, values] of portResolutions) {
		for (const value of values) {
			const name = value.name;
			const pair = `${value.protocol_name}: ${key}, `;
			if (!restLog.includes(pair) && name === 'rest') {
				restLog += pair;
				if (value.protocol_name === 'HTTP' || value.protocol_name === 'HTTPS') {
					restHostnames.push(`${value.protocol_name.toLowerCase()}://${getThisNodeHostname()}:${key}/`);
				}
			}

			if (components.includes(name)) {
				if (comps[name]) {
					comps[name] += pair;
				} else {
					comps[name] = pair;
				}
			}
		}
	}

	// Remove the trailing comma and space
	if (restLog.length > padding + 1) {
		restLog = restLog.slice(0, -2);
		logMsg += `${restLog}\n`;
		for (const restHostname of restHostnames) {
			logMsg += pad('') + restHostname + '\n';
		}
	}

	let appPortsLog = env.get(CONFIG_PARAMS.HTTP_PORT) ? `HTTP: ${env.get(CONFIG_PARAMS.HTTP_PORT)}, ` : '';
	appPortsLog += env.get(CONFIG_PARAMS.HTTP_SECUREPORT) ? `HTTPS: ${env.get(CONFIG_PARAMS.HTTP_SECUREPORT)}, ` : '';
	if (appPortsLog.length > padding + 1) appPortsLog = appPortsLog.slice(0, -2);

	// Build logs for all components
	for (const c of components) {
		if (comps[c]) {
			logMsg += `${pad(c + ': ')}${comps[c].slice(0, -2)}\n`;
		} else {
			logMsg += `${pad(c + ': ')}${appPortsLog}\n`;
		}
	}

	console.log(logMsg);
	if (env.get(CONFIG_PARAMS.LOGGING_STDSTREAMS) && hdbLogger.logsAtLevel('info')) {
		hdbLogger.suppressLogging(() => {
			console.log(
				`Note that log messages are being sent to the console (stdout and stderr) in addition to the log file ${logFilePath}. This can be disabled by setting logging.stdStreams to false, and the log file can be directly monitored/tailed.`
			);
		});
	}
}
