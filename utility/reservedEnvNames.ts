/**
 * Environment variable names a role that is not `super_user` may not put into `process.env` through a global
 * (`processEnv: true`) secret (harper#4613).
 *
 * The global tier writes the real process environment. Harper reads it (the config keys at startup, its own switches),
 * and so does every child process it starts: npm and git during a deploy, node-gyp's compiler and Python, a shell. A
 * value under one of these names can reconfigure Harper or run code, which is more than a role that may only write
 * secrets should be able to do. A `super_user` can do both already and is not checked.
 *
 * This is a guard against the well-known names, not a sandbox: a program a component spawns can read any variable.
 * A delegated role writes global secrets only under names its applications own.
 */
import { CONFIG_PARAM_MAP } from './hdbTerms.ts';

/**
 * Compared against the name upper-cased, with `.` and `-` read as `_`: Windows and npm match names without regard to
 * case, and make reads a dotted name such as gyp's `CC.target` as its own variable.
 */
const RESERVED_PREFIXES: ReadonlyArray<readonly [prefix: string, reader: string]> = [
	['HARPER_', 'Harper'],
	['HDB_', 'Harper'],
	['CLONE_', 'Harper'],
	['CLI_', 'Harper'],
	['ROCKSDB_', 'Harper'],
	['HNSW_', 'Harper'],
	['GITHUB_', "Harper's deploy command"],
	['ACTIONS_', "Harper's deploy command"],
	['AWS_', 'the AWS SDK'],
	['NODE_', 'Node.js'],
	['UV_', 'Node.js'],
	['OPENSSL_', 'OpenSSL'],
	['SSL_', 'OpenSSL'],
	['NPM_', 'npm'],
	['YARN_', 'Yarn'],
	['PNPM_', 'pnpm'],
	['COREPACK_', 'Corepack'],
	['BUN_', 'Bun'],
	['GIT_', 'git'],
	['SSH_', 'ssh'],
	['LD_', 'the dynamic linker'],
	['DYLD_', 'the dynamic linker'],
	['BASH_FUNC_', 'bash'],
	['PYTHON', 'Python'],
	['PERL5', 'Perl'],
	['LC_', 'the C library'],
	// gyp's per-toolset variants: CC_target, CFLAGS_host, LINK_target and the like.
	...['CC_', 'CXX_', 'AR_', 'LINK_', 'CFLAGS_', 'CXXFLAGS_', 'CPPFLAGS_', 'LDFLAGS_'].map(
		(prefix) => [prefix, 'native-module builds'] as const
	),
];

const RESERVED_NAMES = new Map<string, string>([
	...[
		'ALLOW_SELF_SIGNED',
		'COMPONENT_STATUS_TIMEOUT',
		'DEV_MODE',
		'FORCE_CLONE',
		'IS_SCRIPTED_SERVICE',
		'ROOTPATH',
		'RUN_HDB_APP',
		'SCHEMAS_DATA_PATH',
		'STORAGE_PATH',
		'TC_AGREEMENT',
		'WATCH_DIR',
		'CONFIRM_DOWNGRADE',
		'GENERATE_CERTS',
		'PROCESS_NAME',
		'UWS_HTTP_MAX_HEADERS_SIZE',
	].map((name) => [name, 'Harper'] as const),
	...['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'PWD', 'USER', 'USERNAME', 'LOGNAME', 'LNAME', 'SUDO_USER'].map(
		(name) => [name, 'the operating system'] as const
	),
	...['TZ', 'LANG', 'LANGUAGE'].map((name) => [name, 'Node.js'] as const),
	['DEBUG', 'logging libraries'],
	...['SHELL', 'ENV', 'BASH_ENV', 'SHELLOPTS', 'BASHOPTS', 'PS4', 'IFS'].map((name) => [name, 'the shell'] as const),
	...['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].map((name) => [name, 'HTTP clients'] as const),
	...[
		'CC',
		'CXX',
		'AR',
		'LD',
		'MAKE',
		'MAKEFLAGS',
		'PERLLIB',
		'CFLAGS',
		'CXXFLAGS',
		'CPPFLAGS',
		'LDFLAGS',
		'GYP_DEFINES',
		'LINK',
		'MAKEFILES',
		'GNUMAKEFLAGS',
		'MFLAGS',
	].map((name) => [name, 'native-module builds'] as const),
]);

/** Each config key Harper takes from an environment variable of the same name when it starts. */
const CONFIG_ENV_NAMES = new Set(Object.keys(CONFIG_PARAM_MAP).map((key) => key.toUpperCase()));

/** Who reads `name` from the environment, when a role that is not `super_user` may not set it globally. */
export function reservedEnvNameReader(name: string): string | undefined {
	const upper = name.toUpperCase().replace(/[.-]/g, '_');
	const exact = RESERVED_NAMES.get(upper);
	if (exact) return exact;
	if (CONFIG_ENV_NAMES.has(upper)) return 'Harper, as a configuration key';
	for (const [prefix, reader] of RESERVED_PREFIXES) if (upper.startsWith(prefix)) return reader;
	return undefined;
}
