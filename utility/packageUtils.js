'use strict';
const { join, dirname } = require('node:path');
const { existsSync, readFileSync, realpathSync } = require('node:fs');
const { pathToFileURL } = require('node:url');

/**
 * A naive find-up implementation to find the root package.json, and
 * subsequently the root directory of the package. In theory we could require
 * package.json directly (`require('../../package.json')`), but that would not
 * give us the root directory of the repo, which is needed for other things.
 *
 * The purpose of doing this instead of cobbling together a path directly is
 * that in development mode this file will be resolved from its actual path
 * `/utility/packageUtils.js`, but in production, it will be bundled into the
 * built output and the path will be different. Since builds will not
 * automatically transform a path like that (it will only do so for
 * requires/imports), we need to stick to directory traversal to find the
 * package root.
 *
 * NOTE: This file is intentionally kept as CommonJS (.js) rather than
 * TypeScript. Node v24 type-stripping treats `.ts` files with top-level
 * `import`/`export` as ESM, where `__dirname` is undefined. Keeping this as
 * `.js` lets it stay CJS, retaining `__dirname`, while remaining importable
 * from both CJS and ESM (via Node's CJS interop) consumers.
 */
function findPackageJson() {
	const MAX = 10;
	let dir = __dirname,
		filePath,
		i = 0;
	while (!existsSync((filePath = join(dir, 'package.json')))) {
		if (dir === (dir = dirname(dir)) || i++ > MAX) throw new Error('Could not find package root');
	}
	return filePath;
}

const packageJsonPath = findPackageJson();
const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));

/**
 * The Harper package root directory, canonicalized (symlinks resolved).
 *
 * Works across dev and prod (built). Callers that compare this against a `realpathSync`'d
 * path (e.g. the module sandbox's allowed-path check in security/jsLoader.ts) need it
 * canonical too, or a symlinked checkout (e.g. `--preserve-symlinks`, a symlinked worktree
 * root) makes the string comparison fail even though the path is legitimately inside.
 */
const PACKAGE_ROOT = realpathSync(dirname(packageJsonPath));

const PRODUCT_NAME = packageJson.productName || 'Harper';

/**
 * Canonical directory containing core's runtime modules, independent of the
 * metadata owner: the source root, standalone dist, or an embedded dist/core.
 */
const RUNTIME_SRC_ROOT = realpathSync(join(__dirname, '..'));

/**
 * Source layouts carry hdbTerms.ts beside this helper; compiled layouts carry
 * hdbTerms.js. Use that local marker for core worker and helper filenames.
 */
const RUNTIME_FILE_EXT = existsSync(join(__dirname, 'hdbTerms.ts')) ? '.ts' : '.js';

function loadNativePackage(name, entryPath = '') {
	if (entryPath) return require(join(dirname(require.resolve(`${name}/package.json`)), entryPath));
	return require(name);
}

function resolveNativePackage(name) {
	return require.resolve(name);
}

function loadRuntimeModule(relativePath) {
	return require(join(__dirname, '..', relativePath + RUNTIME_FILE_EXT));
}

function getRuntimeModuleURL(relativePath) {
	return pathToFileURL(join(__dirname, '..', relativePath + RUNTIME_FILE_EXT)).href;
}

/**
 * The default configuration template. A distribution that ships its own (Harper Pro) names it in its
 * package manifest (`harper.defaultConfig`, relative to the package root), which holds from the first
 * module load, or, when run from a checkout, in HARPER_DEFAULT_CONFIG_FILE set by its entry (`@/` meaning
 * the package root).
 */
function defaultConfigFile(manifest = packageJson) {
	const configured = process.env.HARPER_DEFAULT_CONFIG_FILE;
	if (configured) return configured.startsWith('@/') ? join(PACKAGE_ROOT, configured.slice(2)) : configured;
	const declared = manifest.harper?.defaultConfig;
	if (typeof declared === 'string' && declared) return join(PACKAGE_ROOT, declared);
	return join(PACKAGE_ROOT, 'static', 'defaultConfig.yaml');
}

/**
 * The entry module a package manifest names (`harper.entry`, relative to the package root), or
 * undefined. bin/harper.js hands control to it when it runs as the process entry, so an installed
 * dist/bin/harper.js starts that distribution, its built-in components included.
 */
function delegatedEntry(manifest = packageJson) {
	const entry = manifest.harper?.entry;
	return typeof entry === 'string' && entry ? join(PACKAGE_ROOT, entry) : undefined;
}

module.exports = {
	defaultConfigFile,
	delegatedEntry,
	packageJson,
	PACKAGE_ROOT,
	PRODUCT_NAME,
	RUNTIME_SRC_ROOT,
	RUNTIME_FILE_EXT,
	loadNativePackage,
	resolveNativePackage,
	loadRuntimeModule,
	getRuntimeModuleURL,
};
