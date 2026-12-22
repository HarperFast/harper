import * as hdbTerms from '../hdbTerms.ts';
import path from 'node:path';
import { PACKAGE_ROOT, RUNTIME_SRC_ROOT, RUNTIME_FILE_EXT } from '../../utility/packageUtils.js';
import * as hdbUtils from '../common_utils.ts';
import { hasReadOnlyFlag } from '../../resources/readOnlyMode.ts';
const SCRIPTS_DIR = path.join(RUNTIME_SRC_ROOT, 'utility/scripts');
const RESTART_SCRIPT = path.join(SCRIPTS_DIR, `restartHdb${RUNTIME_FILE_EXT}`);

function generateMainServerConfig() {
	const envVars = {
		[hdbTerms.PROCESS_NAME_ENV_PROP]: hdbTerms.PROCESS_DESCRIPTORS.HDB,
		IS_SCRIPTED_SERVICE: true,
		...process.env,
		// the new process does not get this one's arguments
		...(hasReadOnlyFlag() ? { HARPER_READONLY: 'true' } : undefined),
	};
	if (hdbUtils.noBootFile()) envVars[hdbTerms.CONFIG_PARAMS.ROOTPATH.toUpperCase()] = hdbUtils.getEnvCliRootPath();

	return {
		name: hdbTerms.PROCESS_DESCRIPTORS.HDB,
		script:
			RUNTIME_FILE_EXT === '.ts'
				? path.join(RUNTIME_SRC_ROOT, 'bin/harper.ts')
				: path.join(PACKAGE_ROOT, hdbTerms.LAUNCH_SERVICE_SCRIPTS.MAIN),
		exec_mode: 'fork',
		env: envVars,
		execArgv: process.execArgv,
		cwd: PACKAGE_ROOT,
	};
}

function generateRestart() {
	const envVars = { [hdbTerms.PROCESS_NAME_ENV_PROP]: hdbTerms.PROCESS_DESCRIPTORS.RESTART_HDB };
	if (hdbUtils.noBootFile()) envVars[hdbTerms.CONFIG_PARAMS.ROOTPATH.toUpperCase()] = hdbUtils.getEnvCliRootPath();
	const restartConfig = {
		name: hdbTerms.PROCESS_DESCRIPTORS.RESTART_HDB,
		exec_mode: 'fork',
		env: envVars,
		instances: 1,
		autorestart: false,
		cwd: SCRIPTS_DIR,
	};

	return {
		...restartConfig,
		script: RESTART_SCRIPT,
	};
}

function generateAllServiceConfigs() {
	return {
		apps: [generateMainServerConfig()],
	};
}

export { generateAllServiceConfigs, generateMainServerConfig, generateRestart };
