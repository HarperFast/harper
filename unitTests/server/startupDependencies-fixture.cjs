'use strict';

// Runs in a fresh process so nothing another test loaded is already in the require cache.
const modules = [
	'#src/resources/databases',
	'#src/resources/auditStore',
	'#src/resources/RocksTransactionLogStore',
	'#src/resources/replayLogs',
	'#src/resources/Table',
	'#src/resources/roles',
	'#src/bin/copyDb',
	'#src/config/configUtils',
	'#src/config/harperConfigEnvVars',
	'#src/components/OptionsWatcher',
	'#src/security/keys',
	'#src/security/user',
	'#src/security/certificateVerification/index',
	'#src/utility/common_utils',
	'#src/utility/environment/systemInformation',
	'#src/utility/lmdb/environmentUtility',
	'#src/dataLayer/delete',
	'#src/dataLayer/harperBridge/lmdbBridge/lmdbMethods/lmdbGetBackup',
	'#src/server/jobs/jobs',
	'#src/server/jobs/jobRunner',
	'#src/server/serverHelpers/serverUtilities',
	'#src/validation/readLogValidator',
	'#src/validation/searchValidator',
];
// a positive control names a module the detection below must report
for (const module of [...modules, ...process.argv.slice(2)]) require(module);
const packages = new Set();
for (const path of Object.keys(require.cache)) {
	const match = path.match(/[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)[\\/](.*)$/);
	if (match) packages.add(match[2] === 'lodash.js' ? 'lodash (full build)' : match[1].replace('\\', '/'));
	const own = path.match(
		/[\\/]((?:dataLayer[\\/](?:archive|restoreArchive|restorePull|backupExport)\w*(?:[\\/]\w+)?)|utility[\\/]httpsGet)\.[jt]s$/
	);
	if (own && !match) packages.add(`harper:${own[1].replaceAll('\\', '/')}`);
}
process.stdout.write(JSON.stringify([...packages]));
process.exit(0);
