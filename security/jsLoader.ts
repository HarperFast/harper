import { Resource } from '../resources/Resource.ts';
import { contextStorage, transaction } from '../resources/transaction.ts';
import { RequestTarget } from '../resources/RequestTarget.ts';
import { tables, databases, scopedTableFactory } from '../resources/databases.ts';
import { _assignPackageExport } from '../globals.js';
import { models as harperModelsSingleton } from '../resources/models/Models.ts';
import { defineTable, defineTableUsing, types } from '../resources/defineTable.ts';
import { defineResource, t, schemaOf, projectTableFragment } from '../resources/defineResource.ts';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import * as _vm from 'node:vm';
import { createContext, runInContext, runInThisContext } from 'node:vm';
// SourceTextModule and SyntheticModule require `--experimental-vm-modules`. Pull
// them off the vm namespace at runtime so the named ESM import doesn't fail when
// the flag isn't passed (e.g. CLI paths that never touch the JS loader).
const { SourceTextModule, SyntheticModule } = _vm as any;
type SourceTextModule = any;
type SyntheticModule = any;
import { ApplicationScope } from '../components/ApplicationScope.ts';
import { getSecretsForComponent, runWithComponentBinding } from '../components/componentSecrets.ts';
import logger from '../utility/logging/harper_logger.ts';
import { createRequire } from 'node:module';
import { PACKAGE_ROOT } from '../utility/packageUtils.js';
const nativeRequire = createRequire(join(PACKAGE_ROOT, 'package.json'));
import * as env from '../utility/environment/environmentManager.ts';
import * as child_process from 'node:child_process';
import { CONFIG_PARAMS, DEFAULT_DATABASE_NAME } from '../utility/hdbTerms.ts';

import { contentTypes } from '../server/serverHelpers/contentTypes.ts';
import { markCredentialRejection, credentialRejectionError } from './credentialRejection.ts';
import { UrlElicitationRequiredError } from '../components/mcp/elicitation.ts';
import type {} from 'ses';
import { mkdirSync, readFileSync, unlinkSync, realpathSync, statSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import {
	NamedProcessError,
	parsePidFile,
	readProcessIdentity,
	readProcessIdentityAsync,
	withSpawnPidLock,
	tryWithSpawnPidLock,
	isPreviousBoot,
	withFileRetry,
	writePidRecord,
} from './spawnPidFile.ts';
import { thisThreadOwnsApplication, thisThreadsIsolatedApplication } from '../server/threads/isolatedApplications.ts';
import { onStartup } from '../utility/lifecycle.ts';
import { lockDownIntrinsics, markLockdownFinished, type Lockdown } from './intrinsicsLockdown.ts';

let APPLICATIONS_LOCKDOWN: Lockdown = env.get(CONFIG_PARAMS.APPLICATIONS_LOCKDOWN);
const HARPER_MODULE_IDS = new Set([
	'harper',
	'harperdb',
	'harperdb/v1',
	'harperdb/v2',
	'@harperfast/harper',
	'@harperfast/harper-pro',
]);

// `harper.models` (consumed by `getHarperExports`) and the top-level
// `models` package export both point at the same process-wide `Models`
// singleton declared in `resources/models/Models.ts`. The Models class has
// no per-Scope or per-ApplicationScope state (registry + analytics writer
// are process-singletons), so one shared instance is observationally
// identical to the per-Scope instances built in `components/Scope.ts`.

const { promise: componentsLoaded, resolve: markComponentsLoaded } = Promise.withResolvers<void>();
let lockdownStarted = false;
let afterLoadLockdown: Promise<void> | undefined;

function startLockdown(): void {
	if (lockdownStarted || !APPLICATIONS_LOCKDOWN || APPLICATIONS_LOCKDOWN === 'none') return;
	if (APPLICATIONS_LOCKDOWN === 'ses') {
		loadSES();
		lockdown({
			domainTaming: 'unsafe',
			consoleTaming: 'unsafe',
			errorTaming: 'unsafe',
			errorTrapping: 'none',
			stackFiltering: 'verbose',
		});
	} else {
		afterLoadLockdown = lockDownIntrinsics(APPLICATIONS_LOCKDOWN, componentsLoaded)?.catch((error) =>
			logger.error(`applications.lockdown ${APPLICATIONS_LOCKDOWN} failed; intrinsics may be partly locked`, error)
		);
	}
	lockdownStarted = true;
}

/**
 * Every thread that executes requests awaits this after loading its components and before its first request: a thread
 * whose components have no JavaScript never reaches `scopedImport`, so in every mode this is what locks it.
 */
export async function finishLockdown(): Promise<void> {
	startLockdown();
	markComponentsLoaded();
	await afterLoadLockdown;
	markLockdownFinished();
}

/**
 * This is the main entry point for loading plugin and application modules that may be executed in a
 * separate top level scope. The scope indicates if we use a different top level scope or a standard import.
 * @param moduleUrl
 * @param scope
 */
export async function scopedImport(filePath: string | URL, scope?: ApplicationScope) {
	startLockdown();
	const moduleUrl = (filePath instanceof URL ? filePath : pathToFileURL(filePath)).toString();
	// Bind the component-load context for the duration of the load, so the process-wide `secrets`
	// export (reached under the native loader, or by natively-loaded dependencies that import the
	// real `harper` package) resolves to this scope's component while its modules evaluate.
	return runWithComponentBinding(scope?.name, () => importScoped(moduleUrl, scope));
}

async function importScoped(moduleUrl: string, scope?: ApplicationScope) {
	try {
		const loaderMode = scope?.mode;
		if (scope && loaderMode !== 'native') {
			if (loaderMode === 'compartment') {
				// use SES Compartments
				// note that we use a single compartment per scope and we load it on-demand, only
				// loading if necessary (since it is actually very heavy)
				const globals = getGlobalObject(scope);
				if (!scope.compartment) scope.compartment = getCompartment(scope, globals);
				const result = await (await scope.compartment).import(moduleUrl);
				return result.namespace;
			} else if (loaderMode === 'vm-current-context' && SourceTextModule) {
				// Use VM module loader with current context (shares intrinsics, no custom globals)
				return await loadModuleWithVM(moduleUrl, scope, false);
			} else if (SourceTextModule) {
				// Use VM module to do module loading with custom context (sandboxed)
				return await loadModuleWithVM(moduleUrl, scope, true);
			}
		}
		if (scope) scope.markNativeRuntime?.();
		// important! we need to await the import, otherwise the error will not be caught
		return await import(moduleUrl);
	} catch (err) {
		try {
			// the actual parse error (internally known as the "arrow message")
			// is hidden behind a private symbol (arrowMessagePrivateSymbol)
			// on the error object and the only way to access it is to use the
			// internal util.decorateErrorStack() function
			// @ts-ignore
			const util = await import('internal/util');
			util.default.decorateErrorStack(err);
		} catch {
			// maybe --expose-internals was not set?
		}
		throw err;
	}
}

let amaro: typeof import('amaro') | undefined;
/**
 * Strip TypeScript types synchronously using the amaro library (what Node.js uses internally)
 */
function stripTypeScriptTypes(source: string): string {
	// Use amaro - the library that Node.js uses internally for type stripping
	if (!amaro) {
		amaro = nativeRequire('amaro');
	}
	return amaro.transformSync(source, { mode: 'strip-only' }).code;
}

/**
 * Parse a JSON string and return the resulting object. Wraps JSON.parse errors
 * with the module URL for easier debugging.
 */
function parseJsonModule(source: string, url: string): any {
	try {
		return JSON.parse(source);
	} catch (err) {
		throw new Error(`Failed to parse JSON module ${url}: ${err.message}`);
	}
}

class PackageResolutionError extends Error {
	code: string;
	statusCode = 500;
	constructor(code: string, message: string) {
		super(message);
		this.name = 'PackageResolutionError';
		this.code = code;
	}
}

// Node's own import conditions also include module-sync, node-addons and any --conditions; these are not modeled
const NODE_IMPORT_CONDITIONS: ReadonlySet<string> = new Set(['node', 'import']);
const BUN_IMPORT_CONDITIONS: ReadonlySet<string> = new Set(['bun', 'node', 'import']);
// A `.`, `..` or `node_modules` path segment, percent-encoded or not. Node only deprecates empty segments, so they pass.
const INVALID_SEGMENT =
	/(^|\\|\/)((\.|%2e)(\.|%2e)?|(n|%6e|%4e)(o|%6f|%4f)(d|%64|%44)(e|%65|%45)(_|%5f)(m|%6d|%4d)(o|%6f|%4f)(d|%64|%44)(u|%75|%55)(l|%6c|%4c)(e|%65|%45)(s|%73|%53))(\\|\/|$)/i;

function invalidPackageTarget(packageJsonUrl: URL, target: unknown): PackageResolutionError {
	const mustStartWithDotSlash = typeof target === 'string' && !target.startsWith('./');
	return new PackageResolutionError(
		'ERR_INVALID_PACKAGE_TARGET',
		`Invalid "exports" target ${JSON.stringify(target)} in the package config ${fileURLToPath(packageJsonUrl)}` +
			(mustStartWithDotSlash ? '; targets must start with "./"' : '')
	);
}

function isArrayIndex(key: string): boolean {
	const index = Number(key);
	return `${index}` === key && index >= 0 && index < 0xffff_ffff;
}

function isConditionalExportsMainSugar(packageJsonUrl: URL, exports: unknown): boolean {
	if (typeof exports === 'string' || Array.isArray(exports)) return true;
	if (typeof exports !== 'object' || exports === null) return false;
	let isConditionalSugar: boolean | undefined;
	for (const key of Object.keys(exports)) {
		const isCondition = key === '' || key[0] !== '.';
		if (isConditionalSugar === undefined) isConditionalSugar = isCondition;
		else if (isCondition !== isConditionalSugar) {
			throw new PackageResolutionError(
				'ERR_INVALID_PACKAGE_CONFIG',
				`Invalid package config ${fileURLToPath(packageJsonUrl)}: "exports" cannot contain some keys starting with '.' and some not`
			);
		}
	}
	return isConditionalSugar === true;
}

function resolvePackageTargetString(packageJsonUrl: URL, target: string, patternMatch: string | null): URL {
	if (!target.startsWith('./') || INVALID_SEGMENT.test(target.slice(2))) {
		throw invalidPackageTarget(packageJsonUrl, target);
	}
	const resolved = new URL(target, packageJsonUrl);
	if (!resolved.pathname.startsWith(new URL('.', packageJsonUrl).pathname)) {
		throw invalidPackageTarget(packageJsonUrl, target);
	}
	if (patternMatch === null) return resolved;
	if (INVALID_SEGMENT.test(patternMatch)) {
		throw new PackageResolutionError(
			'ERR_INVALID_MODULE_SPECIFIER',
			`Invalid module "${patternMatch}" is not a valid match for an "exports" pattern in ${fileURLToPath(packageJsonUrl)}`
		);
	}
	return new URL(resolved.href.replaceAll('*', () => patternMatch));
}

/**
 * Node's PACKAGE_TARGET_RESOLVE: a URL, `null` when the target blocks the subpath, or `undefined`
 * when no condition matched (so an enclosing conditions object moves on to its next key).
 */
function resolvePackageTarget(
	packageJsonUrl: URL,
	target: unknown,
	patternMatch: string | null,
	conditions: ReadonlySet<string>
): URL | null | undefined {
	if (typeof target === 'string') return resolvePackageTargetString(packageJsonUrl, target, patternMatch);
	if (Array.isArray(target)) {
		if (target.length === 0) return null;
		let lastFailure: PackageResolutionError | null | undefined;
		for (const item of target) {
			let resolved: URL | null | undefined;
			try {
				resolved = resolvePackageTarget(packageJsonUrl, item, patternMatch, conditions);
			} catch (error) {
				if ((error as PackageResolutionError).code !== 'ERR_INVALID_PACKAGE_TARGET') throw error;
				lastFailure = error as PackageResolutionError;
				continue;
			}
			if (resolved) return resolved;
			if (resolved === null) lastFailure = null;
		}
		if (lastFailure) throw lastFailure;
		return lastFailure === null ? null : undefined;
	}
	if (target === null) return null;
	if (typeof target === 'object') {
		const keys = Object.keys(target);
		if (keys.some(isArrayIndex)) {
			throw new PackageResolutionError(
				'ERR_INVALID_PACKAGE_CONFIG',
				`Invalid package config ${fileURLToPath(packageJsonUrl)}: "exports" cannot contain numeric property keys`
			);
		}
		for (const key of keys) {
			if (key !== 'default' && !conditions.has(key)) continue;
			const resolved = resolvePackageTarget(packageJsonUrl, target[key], patternMatch, conditions);
			if (resolved !== undefined) return resolved;
		}
		return undefined;
	}
	throw invalidPackageTarget(packageJsonUrl, target);
}

/**
 * Node's PACKAGE_EXPORTS_RESOLVE; `null` or `undefined` means the subpath is not exported.
 */
function resolvePackageExports(
	packageJsonUrl: URL,
	subpath: string,
	exports: unknown,
	conditions: ReadonlySet<string>
): URL | null | undefined {
	const exportsMap = (isConditionalExportsMainSugar(packageJsonUrl, exports) ? { '.': exports } : exports) as Record<
		string,
		unknown
	>;
	if (Object.hasOwn(exportsMap, subpath) && !subpath.includes('*') && !subpath.endsWith('/')) {
		return resolvePackageTarget(packageJsonUrl, exportsMap[subpath], null, conditions);
	}
	let bestMatch = '';
	let bestPatternIndex = -1;
	for (const key of Object.keys(exportsMap)) {
		const patternIndex = key.indexOf('*');
		if (patternIndex === -1 || patternIndex !== key.lastIndexOf('*') || subpath.length < key.length) continue;
		if (!subpath.startsWith(key.slice(0, patternIndex)) || !subpath.endsWith(key.slice(patternIndex + 1))) continue;
		if (patternIndex > bestPatternIndex || (patternIndex === bestPatternIndex && key.length > bestMatch.length)) {
			bestMatch = key;
			bestPatternIndex = patternIndex;
		}
	}
	if (!bestMatch) return undefined;
	const patternMatch = subpath.slice(bestPatternIndex, subpath.length - (bestMatch.length - bestPatternIndex - 1));
	return resolvePackageTarget(packageJsonUrl, exportsMap[bestMatch], patternMatch, conditions);
}

function finalizePackageResolution(resolved: URL, referrer: string): string {
	if (/%2f|%5c/i.test(resolved.pathname)) {
		throw new PackageResolutionError(
			'ERR_INVALID_MODULE_SPECIFIER',
			`Invalid module "${resolved.pathname}" must not include encoded "/" or "\\" characters imported from ${referrer}`
		);
	}
	const path = fileURLToPath(resolved);
	const stats = statSync(path, { throwIfNoEntry: false });
	if (!stats) {
		throw new PackageResolutionError('ERR_MODULE_NOT_FOUND', `Cannot find module '${path}' imported from ${referrer}`);
	}
	if (stats.isDirectory()) {
		throw new PackageResolutionError(
			'ERR_UNSUPPORTED_DIR_IMPORT',
			`Directory import '${path}' is not supported resolving ES modules imported from ${referrer}`
		);
	}
	// Unlike Node, this drops the target's query and fragment: the loaders pick a module's format from the end of its URL
	return pathToFileURL(realpathSync(path)).href;
}

function resolveESMPackageExports(
	specifier: string,
	referrer: string,
	conditions: ReadonlySet<string>
): { resolvedUrl: string; packageJsonUrl: string; packageJsonSource: Buffer } | null {
	const isScoped = specifier.startsWith('@');
	const parts = specifier.split('/');
	const packageName = isScoped ? `${parts[0]}/${parts[1]}` : parts[0];
	const subpathParts = parts.slice(isScoped ? 2 : 1);
	const subpath = subpathParts.length > 0 ? './' + subpathParts.join('/') : '.';

	let dir = referrer.startsWith('file:') ? dirname(fileURLToPath(referrer)) : dirname(referrer);
	while (true) {
		const pkgRoot = join(dir, 'node_modules', packageName);
		let pkgJson: any;
		let packageJsonSource: Buffer;
		const packageJsonPath = join(pkgRoot, 'package.json');
		try {
			packageJsonSource = readFileSync(packageJsonPath);
			pkgJson = JSON.parse(packageJsonSource.toString());
		} catch {
			const parent = dirname(dir);
			if (parent === dir) return null;
			dir = parent;
			continue;
		}

		if (pkgJson.exports == null) return null;
		const resolved = resolvePackageExports(pathToFileURL(packageJsonPath), subpath, pkgJson.exports, conditions);
		if (!resolved) return null;

		return {
			resolvedUrl: finalizePackageResolution(resolved, referrer),
			packageJsonUrl: pathToFileURL(realpathSync(packageJsonPath)).toString(),
			packageJsonSource,
		};
	}
}

function resolveModule(
	specifier: string,
	referrer: string,
	scope: ApplicationScope,
	kind: 'import' | 'require' = 'import'
): string {
	if (HARPER_MODULE_IDS.has(specifier)) {
		return 'harper'; // resolve any harper package as an alias to a single synthetic module
	}
	const parts = specifier.split('/');
	if (parts[0] === 'harper') {
		// block harper/* for now (reserving for potential future use)
		throw new Error(`Module ${specifier} is not allowed, may only access the 'harper' module`);
	}
	if (parts[0] === 'file:') {
		return specifier;
	}
	let resolveReferrer = referrer;
	if (referrer.startsWith('file:')) {
		try {
			resolveReferrer = pathToFileURL(realpathSync(fileURLToPath(referrer))).toString();
		} catch {}
	}
	try {
		const resolved = createRequire(resolveReferrer).resolve(specifier);
		if (isAbsolute(resolved)) {
			const resolvedUrl = pathToFileURL(resolved).toString();
			scope.recordModuleResolution?.(specifier, resolveReferrer, resolvedUrl);
			return resolvedUrl;
		}
		return resolved;
	} catch (err) {
		const errorCode = (err as { code?: string })?.code;
		const isBarePackage = !specifier.startsWith('.') && !isAbsolute(specifier) && !specifier.includes(':');
		if (
			kind === 'import' &&
			isBarePackage &&
			(errorCode === 'ERR_PACKAGE_PATH_NOT_EXPORTED' || (process.versions.bun && errorCode === 'MODULE_NOT_FOUND'))
		) {
			// The CommonJS resolver applied require conditions. A require keeps its verdict, which is the
			// runtime's own require resolution; an import re-resolves the exports with import conditions.
			const esmResolved = resolveESMPackageExports(
				specifier,
				resolveReferrer,
				process.versions.bun ? BUN_IMPORT_CONDITIONS : NODE_IMPORT_CONDITIONS
			);
			if (esmResolved) {
				scope.recordLoadedModule?.(esmResolved.packageJsonUrl, esmResolved.packageJsonSource);
				scope.recordLoadedModule?.(esmResolved.resolvedUrl, readFileSync(new URL(esmResolved.resolvedUrl)));
				return esmResolved.resolvedUrl;
			}
		}
		throw err;
	}
}

function normalizeImportedModule(importedModule: any): any {
	const cjsModule = importedModule['module.exports'];
	if (cjsModule) {
		importedModule = importedModule.default ? { default: importedModule.default, ...cjsModule } : cjsModule;
	}
	if (!importedModule.default) {
		importedModule = { default: importedModule, ...importedModule };
	}
	return importedModule;
}

function dynamicCjsExports(namespace: any, moduleUrl: string): Record<string, unknown> {
	if (!moduleUrl.startsWith('file:')) return {};
	const path = fileURLToPath(moduleUrl);
	let cjsModule = nativeRequire.cache[path];
	if (!cjsModule) {
		try {
			cjsModule = nativeRequire.cache[realpathSync(path)];
		} catch {}
	}
	const cjsExports = cjsModule?.exports;
	if (!cjsExports || cjsExports !== namespace.default) return {};
	if (typeof cjsExports !== 'object' && typeof cjsExports !== 'function') return {};
	const names: Record<string, unknown> = Object.create(null);
	try {
		if (Array.isArray(cjsExports) || ArrayBuffer.isView(cjsExports)) return names;
		for (const name of Object.keys(cjsExports)) {
			if (name in namespace) continue;
			try {
				const descriptor = Object.getOwnPropertyDescriptor(cjsExports, name);
				if (descriptor && 'value' in descriptor && !(name === 'then' && typeof descriptor.value === 'function')) {
					names[name] = descriptor.value;
				}
			} catch {}
		}
	} catch {}
	return names;
}

/**
 * Load a module using Node's vm.Module API with optional sandboxing
 * @param moduleUrl - The URL of the module to load
 * @param scope - The application scope
 * @param useCustomContext - If true, uses a sandboxed context with custom globals. If false, uses current context.
 */
async function loadModuleWithVM(moduleUrl: string, scope: ApplicationScope, useCustomContext: boolean = true) {
	// we want to retain the same module caches across any loading with the application scope
	let moduleCaches = scope.moduleCache as {
		moduleCache: Map<string, SourceTextModule | SyntheticModule | Promise<SourceTextModule | SyntheticModule>>;
		linkingPromises: Map<string, Promise<void>>;
		cjsCache: Map<string, { exports: any }>;
		nativeModules: Set<string>;
		contextObject: any;
		context: any;
	};
	if (!moduleCaches) {
		// if they haven't been initialized, do so now
		let contextObject: any, context: any;
		if (useCustomContext) {
			// Create a sandboxed context with custom globals
			contextObject = getGlobalObject(scope, true);
			context = createContext(contextObject);
		} else {
			// Use current context (no sandboxing, shares intrinsics with parent)
			contextObject = undefined;
			context = undefined;
		}

		moduleCaches = scope.moduleCache = {
			moduleCache: new Map(),
			linkingPromises: new Map(),
			cjsCache: new Map(),
			nativeModules: new Set<string>(),
			contextObject,
			context,
		};
	}
	const { moduleCache, linkingPromises, cjsCache, nativeModules, contextObject, context } = moduleCaches;

	/**
	 * Load a CommonJS module in our context (private or current)
	 */
	function loadCJS(url: string, source: string): { exports: any } {
		if (url.endsWith('.json')) {
			const jsonModule = { exports: parseJsonModule(source, url) };
			cjsCache.set(url, jsonModule);
			return jsonModule;
		}
		return evaluateCJS(url, compileCJS(url, source));
	}

	/**
	 * A SyntaxError from here is about this module's own source, unlike an error thrown while evaluating it
	 */
	function compileCJS(url: string, source: string): Function {
		const cjsWrapper = `
			(function(module, exports, require, __filename, __dirname) {
				${source}
			})
		`;

		const runOptions = {
			filename: url,
			async importModuleDynamically(specifier: string, script): Promise<any> {
				const resolvedUrl = resolveModule(specifier, script?.sourceURL ?? url, scope);
				const useApplicationLoader = shouldUseApplicationLoader(specifier, resolvedUrl);
				const dynamicModule = await loadModuleWithCache(resolvedUrl, useApplicationLoader);
				// a module that threw stays cached errored; Node rejects with its error when given the vm.Module, Bun does not
				if (dynamicModule.status === 'errored') throw dynamicModule.error;
				// Bun resolves import() to the vm.Module itself when this hook returns a promise of one
				return process.versions.bun ? dynamicModule.namespace : dynamicModule;
			},
		};

		// If contextObject is undefined, use current context with runInThisContext
		return contextObject
			? runInContext(cjsWrapper, contextObject, runOptions)
			: runInThisContext(cjsWrapper, runOptions);
	}

	/**
	 * Evaluate a compiled CommonJS module. It is cached before execution so circular dependencies get a reference
	 * to the incomplete module, and uncached if execution throws so the next require evaluates it again, as Node does.
	 */
	function evaluateCJS(url: string, wrappedFn: Function): { exports: any } {
		const cjsModule = { exports: {} };
		cjsCache.set(url, cjsModule);
		const filename = url.startsWith('file://') ? fileURLToPath(url) : url;
		try {
			wrappedFn(cjsModule, cjsModule.exports, createCJSRequire(url), filename, dirname(filename));
		} catch (error) {
			cjsCache.delete(url);
			throw error;
		}
		return cjsModule;
	}

	function createCJSRequire(url: string) {
		let requireUrl = url;
		if (url.startsWith('file://')) {
			try {
				requireUrl = pathToFileURL(realpathSync(fileURLToPath(url))).toString();
			} catch {}
		}
		const require = createRequire(requireUrl);

		const cjsRequire = (spec: string) => {
			const resolvedUrl = resolveModule(spec, url, scope, 'require');
			if (resolvedUrl === 'harper') {
				return getHarperExports(scope);
			}
			// every module this scope already loaded passed checkAllowedModulePath when it was loaded
			const cachedModule = cjsCache.get(resolvedUrl);
			if (cachedModule) return cachedModule.exports;
			if (nativeModules.has(resolvedUrl)) return require(fileURLToPath(resolvedUrl));
			const replacedModule = checkAllowedModulePath(resolvedUrl, scope.allowedPath);
			if (replacedModule) return replacedModule;
			if (!resolvedUrl.startsWith('file://')) return require(resolvedUrl);
			const modulePath = fileURLToPath(resolvedUrl);
			if (resolvedUrl.endsWith('.node')) {
				const nativeModule = require(modulePath);
				scope.markNativeRuntime?.();
				return nativeModule;
			}
			if (!shouldUseApplicationLoader(spec, resolvedUrl)) {
				if (isApplicationLocalModule(resolvedUrl)) scope.markNativeRuntime?.();
				// reserved before evaluating, so a require() of the file re-entered meanwhile gets this instance
				nativeModules.add(resolvedUrl);
				try {
					return require(modulePath);
				} catch (error) {
					if (!nativeRequire.cache[modulePath]) nativeModules.delete(resolvedUrl);
					throw error;
				}
			}
			return loadCJS(resolvedUrl, readApplicationModule(resolvedUrl)).exports;
		};
		cjsRequire.resolve = (spec: string) => {
			const resolvedUrl = resolveModule(spec, url, scope, 'require');
			if (resolvedUrl.startsWith('file://')) return fileURLToPath(resolvedUrl);
			return resolvedUrl;
		};
		return cjsRequire;
	}

	function createCJSSyntheticModule(url: string, cjsModule: { exports: any }): SyntheticModule {
		let exports = cjsModule.exports;
		if (exports === null || (typeof exports !== 'object' && typeof exports !== 'function')) {
			// as in Node, a primitive module.exports is only the default export
			exports = { default: exports };
		} else if (exports.default === undefined) {
			// provide the default export for compatibility
			exports = { default: exports, ...exports };
		}
		const exportNames = Object.keys(exports);

		const synModule = new SyntheticModule(
			exportNames,
			function () {
				for (const key of exportNames) {
					this.setExport(key, exports[key]);
				}
			},
			{ identifier: url, context }
		);
		// Don't cache here - let getOrCreateModule handle caching
		return synModule;
	}

	/**
	 * Check if a package (or any of its dependencies) depends on harper
	 * Expects a file URL like: file:///path/to/node_modules/package-name/dist/index.js
	 */
	function packageDependsOnHarper(fileUrl: string): boolean {
		try {
			// Find the node_modules directory and package name in the URL, whose separators are `/` on every platform
			// Example: file:///path/to/node_modules/package-name/dist/index.js
			// or: file:///path/to/node_modules/@scope/package-name/dist/index.js
			const nodeModulesMarker = '/node_modules/';
			const nodeModulesIndex = fileUrl.lastIndexOf(nodeModulesMarker);
			if (nodeModulesIndex === -1) return false;

			// Handle scoped packages (@scope/package-name) vs regular packages (package-name)
			const packageStart = nodeModulesIndex + nodeModulesMarker.length;
			const parts = fileUrl.substring(packageStart).split('/');
			const packageName = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];

			// Read package.json from the package root
			const packageJsonUrl = new URL(`${fileUrl.substring(0, packageStart)}${packageName}/package.json`);
			const packageJson = JSON.parse(readFileSync(packageJsonUrl, 'utf-8'));

			const deps = {
				...packageJson.dependencies,
				...packageJson.devDependencies,
				...packageJson.peerDependencies,
			};

			// Check if harper is a direct dependency
			return Object.keys(deps).some((dep) => HARPER_MODULE_IDS.has(dep));
		} catch {
			return false;
		}
	}

	/**
	 * Determine if a module should use application VM module loader based on specifier and resolved URL
	 */
	function shouldUseApplicationLoader(specifier: string, resolvedUrl: string): boolean {
		// Always contain relative imports
		if (specifier.startsWith('.')) {
			return true;
		}
		// Check the dependencyLoader for definitive settings, if it is native we always use native loader
		if (scope.dependencyLoader === 'native') {
			return false;
		}
		if (isApplicationLocalModule(resolvedUrl)) return true;

		// If it is set to always use the app module loader
		if (scope.dependencyLoader === 'app') {
			return true;
		}

		// For npm packages, check if they depend on harper
		if (resolvedUrl.startsWith('file://') && resolvedUrl.includes('/node_modules/')) {
			return packageDependsOnHarper(resolvedUrl);
		}
		return false;
	}

	function isApplicationLocalModule(url: string): boolean {
		if (!scope.runtimeRoot || !url.startsWith('file://') || url.includes('/node_modules/')) return false;
		const modulePath = fileURLToPath(url);
		const relativePath = relative(resolve(scope.runtimeRoot), modulePath);
		return (
			relativePath === '' ||
			(!relativePath.startsWith(`..${sep}`) && relativePath !== '..' && !isAbsolute(relativePath))
		);
	}

	/**
	 * Linker function for module resolution during instantiation.
	 * This is synchronous because Node's module.link() requires the linker
	 * to return modules synchronously.
	 */
	function linker(specifier: string, referencingModule: SourceTextModule | SyntheticModule) {
		const resolvedUrl = resolveModule(specifier, referencingModule.identifier, scope);
		const useApplicationLoader = shouldUseApplicationLoader(specifier, resolvedUrl);
		return getOrCreateModule(resolvedUrl, useApplicationLoader);
	}

	function getOrCreateModule(
		url: string,
		usePrivateGlobal: boolean
	): SourceTextModule | SyntheticModule | Promise<SourceTextModule | SyntheticModule> {
		// Check if module is already created
		if (moduleCache.has(url)) {
			return moduleCache.get(url)!;
		}

		// Create the module and cache it immediately (before linking)
		const module = createModule(url, usePrivateGlobal);
		moduleCache.set(url, module);

		return module;
	}

	async function loadModuleWithCache(
		url: string,
		usePrivateGlobal: boolean
	): Promise<SourceTextModule | SyntheticModule> {
		const module = await getOrCreateModule(url, usePrivateGlobal);

		// Only link/evaluate once per module
		if (!linkingPromises.has(url)) {
			const linkingPromise = (async () => {
				// Check module status - only link if it's 'unlinked'
				// Status can be: 'unlinked', 'linking', 'linked', 'evaluating', 'evaluated'
				if (module.status === 'unlinked') {
					await module.link(linker);
				}
				// Only evaluate if not already evaluated
				if (module.status === 'linked') {
					await module.evaluate();
				}
			})();
			linkingPromises.set(url, linkingPromise);
		}

		// Wait for linking to complete
		await linkingPromises.get(url);

		return module;
	}
	/**
	 * Create a SyntheticModule from exported object
	 */
	function createSyntheticModule(url: string, exportedObject: any): SyntheticModule {
		const exportNames = Object.keys(exportedObject);
		return new SyntheticModule(
			exportNames,
			function () {
				for (const key of exportNames) {
					this.setExport(key, exportedObject[key]);
				}
			},
			{ identifier: url, context }
		);
	}

	/**
	 * Runtime-equivalence checks compare the bytes as read, so they are recorded before TypeScript types are stripped
	 */
	function readApplicationModule(url: string): string {
		const contents = readFileSync(new URL(url));
		scope.recordLoadedModule?.(url, contents);
		const source = contents.toString('utf-8');
		return url.endsWith('.ts') || url.endsWith('.tsx') ? stripTypeScriptTypes(source) : source;
	}

	/**
	 * Create a SourceTextModule or SyntheticModule from source code
	 */
	function createModuleFromSource(url: string, source: string): SourceTextModule | SyntheticModule {
		// Handle JSON modules
		if (url.endsWith('.json')) {
			const jsonData = parseJsonModule(source, url);
			return new SyntheticModule(
				['default'],
				function () {
					this.setExport('default', jsonData);
				},
				{ identifier: url, context }
			);
		}

		// Try CJS first since it will fail fast with clear syntax errors on ESM syntax
		let wrappedFn: Function;
		try {
			wrappedFn = compileCJS(url, source);
		} catch (cjsErr) {
			// Only fallback to ESM if the error was due to ESM syntax (import/export statements)
			// Check if the error message indicates ESM syntax
			const errorMessage = cjsErr?.message || '';
			const isEsmSyntaxError =
				errorMessage.includes('import') ||
				errorMessage.includes('export') ||
				errorMessage.includes('Cannot use import statement') ||
				errorMessage.includes('Unexpected token');

			// A coded error, such as a rejected require() whose message names "exports", is never ESM syntax
			if (!isEsmSyntaxError || typeof cjsErr?.code === 'string') {
				// This was a real error (not ESM syntax), rethrow it
				throw cjsErr;
			}

			// If CJS loading fails due to ESM syntax, try ESM
			return new SourceTextModule(source, {
				identifier: url,
				context,
				initializeImportMeta(meta) {
					meta.url = url;
					if (url.startsWith('file:')) {
						meta.filename = fileURLToPath(url);
						meta.dirname = dirname(meta.filename);
					}
					meta.resolve = (specifier: string) => resolveModule(specifier, url, scope);
				},
				importModuleDynamically(specifier: string) {
					const resolvedUrl = resolveModule(specifier, url, scope);
					const useApplicationLoader = shouldUseApplicationLoader(specifier, resolvedUrl);
					return loadModuleWithCache(resolvedUrl, useApplicationLoader);
				},
			});
		}
		return createCJSSyntheticModule(url, evaluateCJS(url, wrappedFn));
	}

	/**
	 * Create a module from URL without linking or evaluating (async version for initial load)
	 */
	function createModule(
		url: string,
		usePrivateGlobal: boolean
	): SourceTextModule | SyntheticModule | Promise<SourceTextModule | SyntheticModule> {
		// Handle special built-in modules
		if (url === 'harper') {
			return createSyntheticModule(url, getHarperExports(scope));
		}

		// A file keeps the route that require() or import, whichever loaded it first, chose for it. A JSON import
		// stays its own default-only module: the CommonJS wrapper would add the JSON's keys as named exports.
		if (!url.endsWith('.json')) {
			const cachedModule = cjsCache.get(url);
			if (cachedModule) return createCJSSyntheticModule(url, cachedModule);
			if (nativeModules.has(url)) usePrivateGlobal = false;
		}

		if (url.startsWith('file://') && usePrivateGlobal) {
			checkAllowedModulePath(url, scope.allowedPath);
			if (url.endsWith('.node')) {
				const nativeModule = createRequire(url)(fileURLToPath(url));
				scope.markNativeRuntime?.();
				return createSyntheticModule(url, normalizeImportedModule(nativeModule));
			}
			return createModuleFromSource(url, readApplicationModule(url));
		}

		// For Node.js built-in modules (node:) and npm packages without application loader for dependency
		const replacedModule = checkAllowedModulePath(url, scope.allowedPath);
		if (replacedModule) {
			return createSyntheticModule(url, normalizeImportedModule(replacedModule));
		}
		if (isApplicationLocalModule(url)) scope.markNativeRuntime?.();
		// registered before the import settles, so a require() of the file meanwhile takes the same route
		const reservesRoute = url.startsWith('file://') && !url.endsWith('.json') && !nativeModules.has(url);
		if (reservesRoute) nativeModules.add(url);
		return import(url).then(
			(importedModule) => createSyntheticModule(url, normalizeImportedModule(importedModule)),
			(error) => {
				// a require() of the file while the import was pending may have loaded it natively anyway
				if (reservesRoute && !nativeRequire.cache[fileURLToPath(url)]) nativeModules.delete(url);
				throw error;
			}
		);
	}
	// Load the entry module
	const entryModule = await loadModuleWithCache(moduleUrl, true);

	// Return the module namespace (exports)
	return entryModule.namespace;
}

// The ESM shims ses/index.js composes, in its order: ses's CommonJS bundle fails its own strict-mode check on Bun,
// which drops function-level 'use strict' in CommonJS
function loadSES(): void {
	nativeRequire('ses/lockdown-shim.js');
	nativeRequire('ses/compartment-shim.js');
	nativeRequire('ses/assert-shim.js');
	nativeRequire('ses/console-shim.js');
}

async function getCompartment(scope: ApplicationScope, globals) {
	const { StaticModuleRecord } = await import('@endo/static-module-record');
	loadSES();
	const compartment: any = new (Compartment as any)(
		globals,
		{
			//harperdb: { Resource, tables, databases }
		},
		{
			name: 'harper-app',
			resolveHook: (moduleSpecifier, moduleReferrer) => resolveModule(moduleSpecifier, moduleReferrer, scope),
			importHook: async (moduleSpecifier) => {
				if (moduleSpecifier === 'harper') {
					const harperExports = getHarperExports(scope);
					return {
						imports: [],
						exports: Object.keys(harperExports),
						execute(exports) {
							Object.assign(exports, harperExports);
						},
					};
				}
				checkAllowedModulePath(moduleSpecifier, scope.allowedPath);
				if (moduleSpecifier.startsWith('file:') && moduleSpecifier.endsWith('.node')) {
					const nativeModule = createRequire(moduleSpecifier)(fileURLToPath(moduleSpecifier));
					scope.markNativeRuntime?.();
					const moduleExports = normalizeImportedModule(nativeModule);
					return {
						imports: [],
						exports: Object.keys(moduleExports),
						execute(exports) {
							Object.assign(exports, moduleExports);
						},
					};
				} else if (moduleSpecifier.startsWith('file:') && !moduleSpecifier.includes('node_modules')) {
					const moduleContents = await readFile(new URL(moduleSpecifier));
					scope.recordLoadedModule?.(moduleSpecifier, moduleContents);
					let moduleText = moduleContents.toString('utf-8');
					// Handle JSON files in compartment mode the same way as in VM mode
					if (moduleSpecifier.endsWith('.json')) {
						const jsonData = parseJsonModule(moduleText, moduleSpecifier);
						return {
							imports: [],
							exports: ['default'],
							execute(exports) {
								exports.default = jsonData;
							},
						};
					}
					// Strip TypeScript types if this is a .ts file
					if (moduleSpecifier.endsWith('.ts') || moduleSpecifier.endsWith('.tsx')) {
						moduleText = stripTypeScriptTypes(moduleText);
					}
					return new StaticModuleRecord(moduleText, moduleSpecifier);
				} else {
					const namespace = await import(moduleSpecifier);
					const extra = dynamicCjsExports(namespace, moduleSpecifier);
					const namespaceKeys = Object.keys(namespace);
					const extraKeys = Object.keys(extra);
					return {
						imports: [],
						exports: [...namespaceKeys, ...extraKeys],
						execute(exports) {
							for (const key of namespaceKeys) exports[key] = namespace[key];
							for (const key of extraKeys) exports[key] = extra[key];
						},
					};
				}
			},
		}
	);
	return compartment;
}

/**
 * This a constrained fetch. It certainly is not guaranteed to be safe, but requiring https may
 * be a good heuristic for preventing access to unsecured resources within a private network.
 * @param resource
 * @param options
 */
function secureOnlyFetch(resource, options) {
	// TODO: or maybe we should constrain by doing a DNS lookup and having disallow list of IP addresses that includes
	// this server
	const url = typeof resource === 'string' || resource.url;
	if (new URL(url).protocol != 'https') throw new Error('Only https is allowed in fetch');
	return fetch(resource, options);
}

// These globals need to match the literals produced in the VM context
const contextualizedJSGlobals = ['Object', 'Array', 'Function', 'globalThis'];

let defaultJSGlobalNames: string[];
// get the global variable names that are intrinsically present in a VM context (so we don't override them)
function getDefaultJSGlobalNames() {
	if (!defaultJSGlobalNames) {
		defaultJSGlobalNames = runInContext(
			'Object.getOwnPropertyNames((function() { return this })())',
			createContext({})
		);
	}
	return defaultJSGlobalNames;
}

/**
 * Get the set of global variables that should be available to modules that run in scoped compartments/contexts.
 *
 * The compartment global is SEEDED from the process `global` — every Harper process-global
 * (`tables`, `databases`, `Resource`, …; see ../globals.js) is copied across as a live reference,
 * not a per-compartment copy. A compartment is therefore not given an alternate set of these
 * objects; it shares the same ones as the rest of the process (with only `server`/`logger`/
 * `resources`/`config` optionally overridden per scope).
 */
function getGlobalObject(scope: ApplicationScope, copyIntrinsics = false) {
	const appGlobal = {};
	// create the new global object, assigning all the global variables from this global
	// except those that will be natural intrinsics of the new VM
	const globalsToExclude = copyIntrinsics ? contextualizedJSGlobals : getDefaultJSGlobalNames();
	for (let name of Object.getOwnPropertyNames(global)) {
		if (globalsToExclude.includes(name)) continue;
		appGlobal[name] = global[name];
	}
	// now assign Harper scope-specific variables
	Object.assign(appGlobal, {
		...scopedDatabaseBindings(scope),
		server: scope.server ?? server,
		logger: scope.logger ?? logger,
		resources: scope.resources,
		config: scope.config ?? {},
		secrets: getSecretsForComponent(scope.name),
		fetch: APPLICATIONS_LOCKDOWN === 'ses' ? secureOnlyFetch : fetch,
		console,
		global: appGlobal,
		harper: getHarperExports(scope),
	});
	return appGlobal;
}
// The object exposed as the `harper` module inside compartments (`import { tables } from 'harper'`).
// `Resource`/`tables`/`databases`/`createBlob`/… below are the live, process-wide singletons (the
// same values surfaced as the top-level package exports and bare globals), not per-compartment
// copies — only `server`/`logger`/`resources`/`config` are scope-overridable.
/**
 * The `databases`/`tables` a scope sees. An application that declared `branchedDatabases` gets a view
 * in which those names resolve to its private graph and everything else falls through to the real
 * map, live: `databases` gains entries at runtime (`ensureDB`), so a copy taken at load would
 * silently stop showing databases created afterwards.
 *
 * An unbranched scope gets the process-wide singletons **by identity**, not a view: that is the
 * overwhelmingly common case and it must stay indistinguishable from before, and it means only
 * branched applications pay for the indirection. Proxying rather than copying also keeps
 * `databases.system` — deliberately non-enumerable (`resources/databases.ts`) — reachable for free.
 */
function scopedDatabaseBindings(scope: ApplicationScope): { databases: any; tables: any } {
	const branches = scope.branches;
	if (!branches?.size) return { databases, tables };
	// Every branched name already exists on the target as a writable, configurable property (a branch
	// is only ever taken of a database that exists), so overriding it here breaks no Proxy invariant.
	const scoped = new Proxy(databases, {
		get: (target, key, receiver) =>
			typeof key === 'string' && branches.has(key) ? branches.get(key)!.tables : Reflect.get(target, key, receiver),
		getOwnPropertyDescriptor(target, key) {
			if (typeof key !== 'string' || !branches.has(key)) return Reflect.getOwnPropertyDescriptor(target, key);
			return { value: branches.get(key)!.tables, writable: true, enumerable: true, configurable: true };
		},
	});
	// `tables` is the flat alias for the default database, so it follows that database's branch.
	return { databases: scoped, tables: branches.get(DEFAULT_DATABASE_NAME)?.tables ?? tables };
}

/**
 * `defineTable` for a branched or isolated application registers through that application's table
 * factory, so a branched name lands in its branch and an isolated schema is tagged with its owner.
 */
function scopedDefineTable(scope: ApplicationScope): typeof defineTable {
	const branches = scope.branches;
	const isolatedApplicationOwner = thisThreadOwnsApplication(scope.name);
	if (!branches?.size && !isolatedApplicationOwner) return defineTable;
	const declareTable = scopedTableFactory(branches, isolatedApplicationOwner);
	return function (name: string, shape: any, options?: any) {
		return defineTableUsing(declareTable, name, shape, options);
	} as typeof defineTable;
}

/**
 * An isolated application's own worker loads nothing else, so its global object belongs to that application, and the
 * bare `databases` and `tables` globals can take its branch view — the only way to reach them under
 * `vm-current-context`, whose modules share the thread's global. So do the `harper` package's exports, which code
 * outside Harper's component loader, such as a Next.js server bundle, imports natively through `node_modules/harper`.
 * Harper's own modules import `databases` rather than read the global or the package, and a name the application did
 * not branch, `system` included, still resolves to the base. Replication places nothing on a dedicated worker
 * (harper-pro#974), so no peer's writes land in the branch. Returns whether it bound them.
 */
export function bindIsolatedApplicationGlobals(
	scope: ApplicationScope,
	owner: string | undefined = thisThreadsIsolatedApplication()
): boolean {
	if (!scope.branches?.size || !thisThreadOwnsApplication(scope.name, owner)) return false;
	const bindings = scopedDatabaseBindings(scope);
	_assignPackageExport('databases', bindings.databases);
	_assignPackageExport('tables', bindings.tables);
	return true;
}

/** Everything an application sees differently because of what it declared. Built once, at load. */
export function scopedBindings(scope: ApplicationScope): { databases: any; tables: any; defineTable: any } {
	return { ...scopedDatabaseBindings(scope), defineTable: scopedDefineTable(scope) };
}

function getHarperExports(scope: ApplicationScope) {
	return {
		server: scope.server ?? server,
		logger: scope.logger ?? logger,
		resources: scope.resources,
		config: scope.config ?? {},
		// The scoped-secrets view (#1550), bound exactly to this scope's component — per-scope, unlike
		// the process-wide singletons below.
		secrets: getSecretsForComponent(scope.name),
		Resource,
		...scopedBindings(scope),
		types,
		defineResource,
		t,
		schemaOf,
		projectTableFragment,
		// `harper.models` — same singleton that's surfaced as the top-level
		// `models` package export (see `resources/models/Models.ts`).  The
		// registry it reads from is populated at boot by
		// `resources/models/bootstrap.ts`. The backend-registration API
		// (`registerBackend` / `defineBackend`) and custom routing
		// (`registerRouter`) are methods on this singleton (#1534, #1326) —
		// components reach them via `models.registerBackend(...)`, not as
		// separate top-level exports.
		models: harperModelsSingleton,
		createBlob,
		RequestTarget,
		getContext,
		transaction,
		getResponse,
		getUser,
		authenticateUser: server.authenticateUser,
		operation: server.operation,
		contentTypes,
		markCredentialRejection,
		credentialRejectionError,
		UrlElicitationRequiredError,
		Attribute: undefined,
		Config: undefined,
		ConfigValue: undefined,
		Context: undefined,
		FileAndURLPathConfig: undefined,
		FilesOption: undefined,
		FilesOptionObject: undefined,
		IterableEventQueue: undefined,
		Logger: undefined,
		Query: undefined,
		RecordObject: undefined,
		RequestTargetOrId: undefined,
		ResourceInterface: undefined,
		Scope: undefined,
		Session: undefined,
		SourceContext: undefined,
		SubscriptionRequest: undefined,
		Table: undefined,
		UrlElicitation: undefined,
		User: undefined,
	};
}
function getAllowedNodeBuiltinModules() {
	return env.get(CONFIG_PARAMS.APPLICATIONS_ALLOWEDBUILTINMODULES)
		? new Set(env.get(CONFIG_PARAMS.APPLICATIONS_ALLOWEDBUILTINMODULES))
		: {
				// if we don't have a list of allowed modules, allow everything
				has() {
					return true;
				},
			};
}
let ALLOWED_NODE_BUILTIN_MODULES = getAllowedNodeBuiltinModules();
onStartup(() => {
	APPLICATIONS_LOCKDOWN = env.get(CONFIG_PARAMS.APPLICATIONS_LOCKDOWN);
	ALLOWED_NODE_BUILTIN_MODULES = getAllowedNodeBuiltinModules();
});
const child_processConstrained: any = {
	exec: createSpawn(child_process.exec),
	execFile: createSpawn(child_process.execFile),
	fork: createSpawn(child_process.fork, true), // this is launching node, so deemed safe
	spawn: createSpawn(child_process.spawn),
	execSync: function () {
		throw new Error('execSync is not allowed');
	},
};
const spawnWait = new Int32Array(new SharedArrayBuffer(4));
child_processConstrained.default = child_processConstrained;
const REPLACED_BUILTIN_MODULES = {
	child_process: child_processConstrained,
};
class ExistingProcessWrapper extends EventEmitter {
	pid: number;
	private identity: string;
	private checkInterval: NodeJS.Timeout;
	private checking = false;

	constructor(pid: number, identity: string) {
		super();
		this.pid = pid;
		this.identity = identity;
		this.checkInterval = setInterval(
			async () => {
				if (this.checking) return;
				this.checking = true;
				let current;
				try {
					current = await readProcessIdentityAsync(this.pid);
				} catch {
					// An unreadable identity does not establish exit.
					return;
				} finally {
					this.checking = false;
				}
				if (current?.identity !== this.identity) {
					clearInterval(this.checkInterval);
					this.emit('exit', null, null);
				}
			},
			process.platform === 'win32' ? 5000 : 1000
		);
	}

	kill(signal?: NodeJS.Signals | number) {
		try {
			if (readProcessIdentity(this.pid)?.identity !== this.identity) return false;
			process.kill(this.pid, signal);
			return true;
		} catch {
			return false;
		}
	}

	unref() {
		clearInterval(this.checkInterval);
		return this;
	}
}

function removePidRecord(pidFilePath: string, expected: string) {
	try {
		if (withFileRetry(() => readFileSync(pidFilePath, 'utf8')) === expected)
			withFileRetry(() => unlinkSync(pidFilePath));
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
	}
}

function createSpawn(spawnFunction: (...args: any) => child_process.ChildProcess, alwaysAllow?: boolean) {
	return function (command: string, args?: any, options?: any, callback?: (...args: any[]) => void) {
		// componentLoader imports this module, so it can load before the config is resolved; a value
		// captured out here would pin an empty allowlist, and an undefined base path, for the life of
		// the process. Anything but a configured list denies.
		if (!alwaysAllow) {
			const allowedCommands = env.get(CONFIG_PARAMS.APPLICATIONS_ALLOWEDSPAWNCOMMANDS);
			if (!Array.isArray(allowedCommands) || !allowedCommands.includes(command.split(' ')[0])) {
				throw new Error(`Command ${command} is not allowed`);
			}
		}
		const processName = options?.name;
		if (!processName)
			throw new Error(
				`Calling ${spawnFunction.name} in Harper must have a process "name" in the options to ensure that a single process is started and reused`
			);
		const requestedVersion = options?.version;

		// Ensure PID directory exists
		const pidDir = join(env.getHdbBasePath(), 'pids');
		mkdirSync(pidDir, { recursive: true });

		const pidFilePath = join(pidDir, `${processName}.pid`);
		let spawnError;
		const reportReleaseError = (error: unknown) =>
			logger.warn(`Could not release PID lock for named process ${processName}`, error);

		try {
			return withSpawnPidLock(
				pidFilePath,
				() => {
					let content: string;
					try {
						content = withFileRetry(() => readFileSync(pidFilePath, 'utf8'));
					} catch (error) {
						if (error.code !== 'ENOENT') throw error;
					}
					if (content !== undefined) {
						const existing = parsePidFile(content);
						const current =
							existing.pid && existing.identity && !isPreviousBoot(existing.identity)
								? readProcessIdentity(existing.pid)
								: null;
						if (current && current.identity === existing.identity) {
							if (requestedVersion == null || requestedVersion === existing.version) {
								return new ExistingProcessWrapper(existing.pid, existing.identity);
							}
							try {
								process.kill(existing.pid);
							} catch (error) {
								if (error.code !== 'ESRCH') throw error;
							}
							Atomics.wait(spawnWait, 0, 0, 5);
						} else if (existing.pid && !existing.identity) {
							logger.warn(
								`Named process ${processName} has a legacy PID record for ${existing.pid}; replacing it without signaling the unverified process`
							);
						}
						removePidRecord(pidFilePath, content);
					}

					let childProcess;
					try {
						childProcess = spawnFunction(command, args, options, callback);
					} catch (error) {
						spawnError = error;
						throw error;
					}
					if (!childProcess.pid) return childProcess;
					try {
						const current = readProcessIdentity(childProcess.pid);
						if (!current) return childProcess;
						const record = `${childProcess.pid}\n${requestedVersion ?? 0}\n${current.identity}`;
						writePidRecord(pidFilePath, record);
						childProcess.once('exit', () => {
							try {
								tryWithSpawnPidLock(pidFilePath, () => removePidRecord(pidFilePath, record), reportReleaseError);
							} catch (error) {
								logger.warn(`Could not remove PID record for named process ${processName}`, error);
							}
						});
						return childProcess;
					} catch (error) {
						childProcess.kill('SIGKILL');
						throw error;
					}
				},
				undefined,
				reportReleaseError
			);
		} catch (error) {
			if (error === spawnError) throw error;
			throw new NamedProcessError(`Could not spawn named process ${processName}`, { cause: error });
		}
	};
}

/**
 * Validates whether a module can be loaded based on security restrictions and returns the module path or replacement.
 * For file URLs, ensures the module is within the allowed path.
 * For node built-in modules, checks against an allowlist and returns any replacements.
 *
 * @param {string} moduleUrl - The URL or identifier of the module to be loaded, which may be a file: URL, node: URL, or bare module specifier.
 * @param {string} allowedPath - The absolute path that the module is allowed to load from.
 * @return {any} Returns undefined for allowed file paths, or a replacement module identifier for allowed node built-in modules.
 * @throws {Error} Throws an error if the module is outside the allowed path or if the module is not in the allowed list.
 */
function checkAllowedModulePath(moduleUrl: string, allowedPath?: string): boolean {
	if (moduleUrl.startsWith('file:')) {
		let path = fileURLToPath(moduleUrl);
		try {
			path = realpathSync(path);
		} catch {}
		if (!allowedPath || path.startsWith(allowedPath)) {
			return;
		}
		throw new Error(`Can not load module at ${path} outside of allowed path ${allowedPath}`);
	}
	let simpleName = moduleUrl.startsWith('node:') ? moduleUrl.slice(5) : moduleUrl;
	simpleName = simpleName.split('/')[0];
	if (ALLOWED_NODE_BUILTIN_MODULES.has(simpleName)) return REPLACED_BUILTIN_MODULES[simpleName];
	throw new Error(`Module ${moduleUrl} is not allowed to be imported`);
}

export function getContext() {
	return contextStorage.getStore() ?? {};
}
export function getUser() {
	return contextStorage.getStore()?.user;
}
export function getResponse() {
	return (contextStorage.getStore() as any)?.response;
}
