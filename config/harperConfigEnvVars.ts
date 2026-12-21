/**
 * HARPER_CONFIG, HARPER_DEFAULT_CONFIG and HARPER_SET_CONFIG environment variable support
 *
 * This module provides utilities for applying configuration from environment variables
 * to Harper's configuration system with source tracking and drift detection.
 *
 * The three variables form a precedence ladder (later wins):
 *   HARPER_DEFAULT_CONFIG  <  config file / user edits / individual env vars  <  HARPER_CONFIG  <  HARPER_SET_CONFIG
 *
 * - HARPER_CONFIG (recommended): merge — sets exactly the keys it names, reasserting
 *   them on every boot (a manual edit or individual env var for a named key is
 *   overwritten on restart), and yields only to HARPER_SET_CONFIG. Filtering named
 *   keys in filterArgsAgainstRuntimeConfig() aligns the main thread (threads.count,
 *   operationsApi.network.port, TLS cert paths, storage.*) with worker threads and
 *   install-time resolution.
 * - HARPER_DEFAULT_CONFIG: defaults — yields to the config file, individual env vars,
 *   and user edits.
 * - HARPER_SET_CONFIG: force — overrides everything and locks against drift.
 *
 * Features:
 * - Install-time and runtime configuration from env vars
 * - Source tracking (which env var set each config value)
 * - Drift detection (detect manual config file edits)
 * - Snapshot-based deletion (remove values when omitted from env var)
 */

import type { Logger } from '../utility/logging/logger.ts';
import fs from 'fs-extra';
import * as path from 'node:path';
import { isMainThread } from 'node:worker_threads';
import * as crypto from 'node:crypto';
import cloneDeep from 'lodash/cloneDeep.js';
import { getBackupDirPath } from './configHelpers.ts';
import { atomicWriteFile, renameWithRetry } from './configUtils.ts';
import * as hdbTerms from '../utility/hdbTerms.ts';
import { loggerWithTag } from '../utility/logging/harper_logger.ts';
import { ServerError } from '../utility/errors/hdbError.ts';

const STATE_FILE_NAME = '.harper-config-state.json';
// Staged beside the confirmed state while a config-file write is in flight, then renamed over it.
// Per-process, because every CLI invocation and worker runs this and one shared name would let one
// clear another's in-flight commit. See DESIGN.md, boot-path config persistence.
const PENDING_STATE_PREFIX = '.harper-config-state.pending.';
const PENDING_STATE_SUFFIX = '.json';
const pendingStateFileName = () => `${PENDING_STATE_PREFIX}${process.pid}${PENDING_STATE_SUFFIX}`;
// Recovery from a recycled pid only has to be eventual, and deleting a slow-but-live writer's
// sidecar is the worse error - it strands that writer's config file against an unpromoted state. So
// the age-out is far longer than a commit (three synchronous steps) could ever legitimately take:
// long enough that a stalled writer or clock skew between containers sharing a volume cannot reach
// it, short enough that leaked wreckage does not suspend drift detection indefinitely.
const PENDING_STATE_STALE_MS = 60 * 60 * 1000;

function getLogger(): Logger {
	return loggerWithTag('env-config');
}

// Type definitions
type ConfigObject = Record<string, any>;
type ConfigSource = 'HARPER_DEFAULT_CONFIG' | 'HARPER_CONFIG' | 'HARPER_SET_CONFIG' | 'user' | 'default';

/**
 * Configuration state tracking structure
 *
 * Stored in {rootPath}/backup/.harper-config-state.json
 *
 * Example:
 * {
 *   "version": "1.0",
 *   "sources": {
 *     "http.port": "HARPER_DEFAULT_CONFIG",
 *     "http.mtls": "HARPER_SET_CONFIG",
 *     "logging.level": "user"
 *   },
 *   "originalValues": {
 *     "http.port": 9925,
 *     "http.mtls": false
 *   },
 *   "snapshots": {
 *     "HARPER_DEFAULT_CONFIG": {
 *       "hash": "a1b2c3d4",
 *       "config": { "http": { "port": 8080 } }
 *     },
 *     "HARPER_SET_CONFIG": {
 *       "hash": "e5f6g7h8",
 *       "config": { "http": { "mtls": true } }
 *     }
 *   }
 * }
 */
interface ConfigState {
	version: string;
	sources: Record<string, ConfigSource>; // Maps config path to the source that set it
	originalValues: Record<string, any>; // Original values before env var override (for restoration)
	// Paths the config file declared as empty objects before an env layer first populated
	// them (#1618/#1726). Kept separate from originalValues so a marker can never mask, or
	// be consumed as, a real leaf original at the same path.
	emptyScopeOriginals: Record<string, true>;
	snapshots: {
		// Snapshots of what each env var currently specifies (for detecting changes)
		HARPER_DEFAULT_CONFIG?: { hash: string; config: ConfigObject };
		HARPER_CONFIG?: { hash: string; config: ConfigObject };
		HARPER_SET_CONFIG?: { hash: string; config: ConfigObject };
	};
}

interface ApplyLayerOptions {
	respectSources?: ConfigSource[];
	storeOriginals?: boolean;
}

/**
 * Custom error for configuration environment variable parsing/validation
 */
export class ConfigEnvVarError extends Error {
	envVarName?: string;
	originalError?: Error;

	constructor(message: string, envVarName?: string, originalError?: Error) {
		super(message);
		this.name = 'ConfigEnvVarError';
		this.envVarName = envVarName;
		this.originalError = originalError;
	}
}

/**
 * Check if value is a plain object (not array, not null, not Date, etc.)
 */
function isPlainObject(value: any): value is Record<string, any> {
	return (
		value !== null &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		Object.prototype.toString.call(value) === '[object Object]'
	);
}

/**
 * Array-composition directive: `{ $union: [...] }`.
 *
 * A "directive" is a plain object that encodes a non-default merge operation for a
 * leaf value instead of the usual overwrite. It is recognized by the presence of a
 * supported directive key (see SUPPORTED_DIRECTIVES), so `flattenObject` treats it as
 * a leaf rather than recursing into `tls.uses.$union`. Other `$`-prefixed keys (e.g. a
 * JSON Schema's `$schema`/`$ref` inside component config) are NOT directives and pass
 * through as ordinary config values.
 *
 * `$union` guarantees the listed items are present in the target array — the
 * order-preserving union of (existing ∪ listed). It is idempotent under repeated
 * application and never removes entries it didn't name, which is what lets a platform
 * layer reapply its required entries on every restart without dropping an app's
 * additions (even on the HARPER_SET_CONFIG force/drift path). We deliberately do not
 * add `$append` (not idempotent) or `$replace` (a bare array already replaces); the
 * vocabulary stays open so further directives can be added non-breaking.
 *
 * Note on HARPER_DEFAULT_CONFIG: a `$union` there composes at install (or against a
 * value DEFAULT previously set), but at runtime DEFAULT yields to an existing
 * un-sourced array and the union no-ops — matching DEFAULT's "only update values we
 * previously set" contract. Use HARPER_SET_CONFIG to compose at runtime.
 */
const DIRECTIVE_UNION = '$union';
const SUPPORTED_DIRECTIVES = [DIRECTIVE_UNION];
// Carried whole, whatever a layer puts there: the reader of this path holds on any value it cannot read, so a
// map, an empty object or a malformed directive has to reach it instead of being split, dropped or thrown on.
// A dotted key beneath one (`rollbackVersion.typo`) is folded into that one value, so the path is tracked,
// restored and released whole and a child can never replace a value the file already holds.
const OPAQUE_LEAF_PATHS: readonly string[] = [hdbTerms.ROLLBACK_VERSION_CONFIG_KEY];

function isOpaqueLeafPath(path: string): boolean {
	return OPAQUE_LEAF_PATHS.includes(path);
}

/**
 * True if value is a plain object carrying a supported directive key. Detection is
 * deliberately narrowed to the known sentinels (not any `$`-prefixed key) so ordinary
 * config that happens to contain `$`-keys — e.g. a component config embedding a JSON
 * Schema with `$schema`/`$ref` — keeps flattening and applying as plain values.
 */
function isDirectiveObject(value: any): boolean {
	return isPlainObject(value) && SUPPORTED_DIRECTIVES.some((directive) => directive in value);
}

/**
 * Validate a directive object and return its operands. Throws on a malformed directive
 * so misconfiguration surfaces loudly rather than silently misbehaving.
 */
function parseDirective(value: Record<string, any>, path: string): { items: any[] } {
	const keys = Object.keys(value);
	if (keys.length !== 1) {
		throw new ConfigEnvVarError(
			`Config directive "${DIRECTIVE_UNION}" at "${path}" must be the only key, got: ${keys.join(', ')}`
		);
	}
	const items = value[DIRECTIVE_UNION];
	if (!Array.isArray(items)) {
		throw new ConfigEnvVarError(`Config directive "${DIRECTIVE_UNION}" at "${path}" requires an array value`);
	}
	return { items };
}

/**
 * Deterministic JSON string with object keys sorted at every level, so two
 * structurally-equal values compare equal regardless of property insertion order.
 * Shared by snapshot hashing and by `$union`'s idempotent dedup of object entries.
 */
function stableStringify(value: any): string {
	// Honor toJSON (e.g. Date) so values serialize the way JSON.stringify would.
	if (value && typeof value.toJSON === 'function') {
		value = value.toJSON();
	}
	if (value === null || typeof value !== 'object') {
		// undefined/function/symbol stringify to undefined → normalize to 'null' (matches
		// JSON.stringify of an array slot) and keep the declared string return type honest.
		return JSON.stringify(value) ?? 'null';
	}
	if (Array.isArray(value)) {
		return '[' + value.map((item) => stableStringify(item)).join(',') + ']';
	}
	// Match JSON.stringify, which omits keys whose value is undefined/function/symbol.
	const pairs: string[] = [];
	for (const key of Object.keys(value).sort()) {
		const item = value[key];
		if (item !== undefined && typeof item !== 'function' && typeof item !== 'symbol') {
			pairs.push(JSON.stringify(key) + ':' + stableStringify(item));
		}
	}
	return '{' + pairs.join(',') + '}';
}

/**
 * Order-preserving union: existing entries kept in place, listed items appended only
 * when not already present. Idempotent (re-applying is a no-op, no duplicates) and
 * never removes entries the directive didn't name. Dedup uses key-order-insensitive
 * equality so object entries (e.g. `{ port, host }` vs `{ host, port }`) don't
 * re-append across boots.
 */
function unionArrays(current: any, items: any[]): any[] {
	const result = Array.isArray(current) ? [...current] : [];
	// Pre-stringify existing entries once, then stringify each candidate once (O(N+M)).
	const seen = result.map((existing) => stableStringify(existing));
	for (const item of items) {
		const key = stableStringify(item);
		if (!seen.includes(key)) {
			result.push(item);
			seen.push(key);
		}
	}
	return result;
}

/**
 * Resolve the value to write for a flattened leaf given the value currently at that
 * path. Plain leaves overwrite (default); directive leaves compose against current.
 */
function resolveLeafValue(currentValue: any, leafValue: any, path: string): any {
	if (isDirectiveObject(leafValue) && !isOpaqueLeafPath(path)) {
		return unionArrays(currentValue, parseDirective(leafValue, path).items);
	}
	return leafValue;
}

/**
 * The config env vars that reassert every key they name, at each start and at each runtime config refresh, over
 * the file and over edits to it. HARPER_DEFAULT_CONFIG is not one: at runtime it only fills in what is missing.
 */
export const REASSERTING_CONFIG_ENV_VARS = ['HARPER_CONFIG', 'HARPER_SET_CONFIG'] as const;

/**
 * Filters arguments whose write paths overlap HARPER_CONFIG or HARPER_SET_CONFIG paths.
 * This prevents individual environment variables from overriding reasserting runtime
 * configuration layers on subsequent boots (where bin/run.ts calls updateConfigValue
 * after initConfig()).
 *
 * Note: Only filters against HARPER_CONFIG and HARPER_SET_CONFIG, not HARPER_DEFAULT_CONFIG,
 * since HARPER_DEFAULT_CONFIG sets defaults that can be overridden by individual env vars.
 *
 * @param args - Object containing individual env var arguments (e.g., from assignCMDENVVariables)
 * @returns Filtered args object with HARPER_CONFIG and HARPER_SET_CONFIG keys removed
 *
 * @example
 * // If HARPER_CONFIG or HARPER_SET_CONFIG sets operationsApi.network.port
 * const args = { operationsapi_network_port: '9925', rootpath: '/var/hdb' };
 * const filtered = filterArgsAgainstRuntimeConfig(args);
 * // Returns: { rootpath: '/var/hdb' }
 */
export function filterArgsAgainstRuntimeConfig(args: Record<string, any>): Record<string, any> {
	const flattenConfigKeys = (obj: ConfigObject, prefix = ''): Set<string> => {
		const keys = new Set<string>();
		for (const key in obj) {
			const newKey = prefix ? `${prefix}_${key}` : key;
			if (
				obj[key] !== null &&
				typeof obj[key] === 'object' &&
				!Array.isArray(obj[key]) &&
				!isDirectiveObject(obj[key])
			) {
				flattenConfigKeys(obj[key], newKey).forEach((k) => keys.add(k));
			} else {
				keys.add(newKey.toLowerCase());
			}
		}
		return keys;
	};

	const runtimeConfigKeys = new Set<string>();
	for (const envVarName of REASSERTING_CONFIG_ENV_VARS) {
		const raw = process.env[envVarName];
		if (!raw) continue;
		let parsed: ConfigObject;
		try {
			parsed = JSON.parse(raw);
		} catch (err) {
			const logger = getLogger();
			logger.warn(`Failed to parse ${envVarName} for arg filtering`, err);
			continue;
		}
		if (isPlainObject(parsed)) {
			flattenConfigKeys(parsed).forEach((k) => runtimeConfigKeys.add(k));
		}
	}

	if (runtimeConfigKeys.size === 0) {
		return args;
	}

	const runtimeConfigAncestors = new Set<string>();
	for (const key of runtimeConfigKeys) {
		for (let end = key.indexOf('_'); end !== -1; end = key.indexOf('_', end + 1)) {
			runtimeConfigAncestors.add(key.slice(0, end));
		}
	}

	const filteredArgs: Record<string, any> = {};
	for (const key in args) {
		const lowerKey = key.toLowerCase();
		const canonicalKey = (
			Object.hasOwn(hdbTerms.CONFIG_PARAM_MAP, lowerKey) ? hdbTerms.CONFIG_PARAM_MAP[lowerKey] : lowerKey
		).toLowerCase();
		let overlaps = runtimeConfigKeys.has(lowerKey) || runtimeConfigAncestors.has(canonicalKey);
		for (let end = canonicalKey.length; !overlaps && end > 0; end = canonicalKey.lastIndexOf('_', end - 1)) {
			overlaps = runtimeConfigKeys.has(canonicalKey.slice(0, end));
		}
		if (!overlaps) {
			filteredArgs[key] = args[key];
		}
	}

	return filteredArgs;
}

/**
 * Flatten nested object to dot-notation paths
 */
// One warning per distinct path per process — flattenObject runs on every env apply.
const warnedEmptyObjectPaths = new Set<string>();
function warnEmptyObjectDropped(path: string): void {
	if (warnedEmptyObjectPaths.has(path)) return;
	warnedEmptyObjectPaths.add(path);
	getLogger().warn?.(
		`[env-config] '${path}' is an empty object in env-var config and carries no settings; ` +
			`it will not appear in the resolved config. Set an explicit value (e.g. '${path}.enabled: true').`
	);
}

export function flattenObject(obj: ConfigObject, prefix = '', warnOnEmptyDrop = true): Record<string, any> {
	const result: Record<string, any> = {};
	const foldedChildren: Record<string, ConfigObject> = {};

	for (const key in obj) {
		if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;

		const value = obj[key];
		const newKey = prefix ? `${prefix}.${key}` : key;

		const opaqueParent = OPAQUE_LEAF_PATHS.find((opaque) => newKey.startsWith(`${opaque}.`));
		if (opaqueParent) {
			setNestedValue((foldedChildren[opaqueParent] ??= {}), newKey.slice(opaqueParent.length + 1), value);
		} else if (isPlainObject(value) && !isDirectiveObject(value) && !isOpaqueLeafPath(newKey)) {
			// Recurse for nested objects. An EMPTY object contributes no leaves — that is
			// load-bearing for removal semantics (`http: {}` in SET_CONFIG means "no
			// overrides under http", restoring originals) — but it also means a bare
			// `componentName: {}` carries no signal at all, which has silently confused
			// users (#1618). Warn once per path so the drop is visible; use an explicit
			// value (e.g. `enabled: true`) to convey presence. The base config file is
			// exempt (warnOnEmptyDrop=false): its empty objects are user content and are
			// restored after composition rather than dropped (#1726 review).
			if (Object.keys(value).length === 0 && warnOnEmptyDrop) warnEmptyObjectDropped(newKey);
			Object.assign(result, flattenObject(value, newKey, warnOnEmptyDrop));
		} else {
			// Store primitive, array, or directive ({ $union: [...] }) as a leaf
			result[newKey] = value;
		}
	}
	for (const [opaque, children] of Object.entries(foldedChildren)) {
		result[opaque] = isPlainObject(result[opaque]) ? { ...result[opaque], ...children } : children;
	}

	return result;
}

/**
 * Re-add empty-object paths from the base config file that `flattenObject` dropped
 * during composition. The base file is user content, not an override layer: a bare
 * `componentName: {}` there is a real (empty) scope declaration, unlike an env-layer
 * `{}` which means "no overrides here". Only paths the composition did not otherwise
 * populate are restored — an env layer that set or replaced the path wins.
 */
function restoreBaseEmptyObjects(source: ConfigObject, target: ConfigObject): void {
	for (const key in source) {
		if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
		const value = source[key];
		if (!isPlainObject(value) || isDirectiveObject(value)) continue;
		if (Object.keys(value).length === 0) {
			if (!(key in target)) target[key] = {};
		} else if (key in target) {
			// Recurse only while the composed side is still an object; a non-object env
			// replacement wins over the base subtree.
			if (isPlainObject(target[key])) restoreBaseEmptyObjects(value, target[key] as ConfigObject);
		} else {
			// The subtree produced no leaves at all (its only content was empty objects,
			// possibly nested) — rebuild just the empty-object skeleton.
			const skeleton: ConfigObject = {};
			restoreBaseEmptyObjects(value, skeleton);
			if (Object.keys(skeleton).length > 0) target[key] = skeleton;
		}
	}
}

/**
 * Get nested value by dot-notation path
 */
function getNestedValue(obj: ConfigObject, path: string): any {
	const keys = path.split('.');
	let current = obj;

	for (const key of keys) {
		if (current === null || current === undefined) {
			return undefined;
		}
		current = current[key];
	}

	return current;
}

/**
 * Set nested value by dot-notation path
 */
function setNestedValue(obj: ConfigObject, path: string, value: any): void {
	const keys = path.split('.');
	let current = obj;

	for (let i = 0; i < keys.length - 1; i++) {
		const key = keys[i];
		if (!isPlainObject(current[key])) {
			current[key] = {};
		}
		current = current[key];
	}

	current[keys[keys.length - 1]] = value;
}

/**
 * Delete nested value by dot-notation path, pruning ancestor objects the deletion
 * emptied. Removal operates leaf-by-leaf on flattened paths, so deleting the last
 * leaf under an entry would otherwise leave an `entry: {}` husk in the config file —
 * invalid wherever validation requires fields, and sticky once persisted (#2067).
 * Prunes only what this deletion emptied: an absent leaf deletes nothing and prunes
 * nothing, so a deliberate empty scope (#1618/#1726) is never eaten by a no-op
 * removal. Returns the pruned ancestor paths, deepest first.
 */
function deleteNestedValue(obj: ConfigObject, path: string): string[] {
	const keys = path.split('.');
	const ancestors: ConfigObject[] = [];
	let current = obj;

	for (let i = 0; i < keys.length - 1; i++) {
		const key = keys[i];
		if (!isPlainObject(current[key])) {
			return []; // Path doesn't exist
		}
		ancestors.push(current);
		current = current[key];
	}

	const leafKey = keys[keys.length - 1];
	// Own-property check: `in` walks the prototype chain, so a leaf named like an
	// Object.prototype member (`constructor`, `toString`) would pass, no-op the
	// delete, and let the prune loop eat a deliberate empty scope.
	if (!Object.prototype.hasOwnProperty.call(current, leafKey)) {
		return [];
	}
	delete current[leafKey];

	const prunedPaths: string[] = [];
	for (let i = ancestors.length - 1; i >= 0 && Object.keys(current).length === 0; i--) {
		delete ancestors[i][keys[i]];
		prunedPaths.push(keys.slice(0, i + 1).join('.'));
		current = ancestors[i];
	}
	return prunedPaths;
}

/**
 * If the deepest existing ancestor of `path` is an empty plain object, record it in
 * emptyScopeOriginals before a layer populates it: a bare `name: {}` in the config
 * file is user content (#1618/#1726) even while an env var temporarily fills it. At
 * most one ancestor can be both existing and empty, so one marker suffices.
 */
function recordEmptyAncestorOriginal(fileConfig: ConfigObject, state: ConfigState, path: string): void {
	const keys = path.split('.');
	let current = fileConfig;
	for (let i = 0; i < keys.length - 1; i++) {
		current = Object.prototype.hasOwnProperty.call(current, keys[i]) ? current[keys[i]] : undefined;
		if (current === undefined) {
			// An absent prefix cannot be a live file-declared empty scope, so markers at
			// or under it are stale (the user deleted the scope while the env var held
			// it) and must not resurrect it later. Only true absence qualifies: a scalar
			// here is a higher layer occluding the scope, not the user deleting it, and
			// emptiness is what an apply's first leaf creates right after recording.
			const prefix = keys.slice(0, i + 1).join('.');
			for (const markerPath of Object.keys(state.emptyScopeOriginals)) {
				if (markerPath === prefix || markerPath.startsWith(prefix + '.')) {
					delete state.emptyScopeOriginals[markerPath];
				}
			}
			return;
		}
		if (!isPlainObject(current)) return;
		if (Object.keys(current).length === 0) {
			state.emptyScopeOriginals[keys.slice(0, i + 1).join('.')] = true;
			return;
		}
	}
}

/**
 * Counterpart to recordEmptyAncestorOriginal: when a prune removed an ancestor the
 * file originally declared as `{}`, put the empty scope back. Only paths the deletion
 * actually pruned are candidates, so a scalar overwrite or an absent-leaf no-op can
 * never resurrect a scope over live env-layer content.
 */
function restorePrunedEmptyAncestor(fileConfig: ConfigObject, state: ConfigState, prunedPaths: string[]): void {
	for (const prunedPath of prunedPaths) {
		if (Object.prototype.hasOwnProperty.call(state.emptyScopeOriginals, prunedPath)) {
			setNestedValue(fileConfig, prunedPath, {});
			delete state.emptyScopeOriginals[prunedPath];
			return;
		}
	}
}

/**
 * Hash config object for snapshot comparison
 */
function hashConfig(config: ConfigObject): string {
	return crypto.createHash('sha256').update(stableStringify(config)).digest('hex');
}

/**
 * Parse configuration environment variable value
 */
function parseConfigEnvVar(envVarValue: string | undefined, envVarName: string): ConfigObject | null {
	if (!envVarValue || envVarValue.trim() === '') {
		return null;
	}

	try {
		const parsed = JSON.parse(envVarValue.trim());

		if (!isPlainObject(parsed)) {
			throw new ConfigEnvVarError(`${envVarName} must be a JSON object, got: ${typeof parsed}`, envVarName);
		}

		return parsed;
	} catch (error) {
		if (error instanceof ConfigEnvVarError) {
			throw error;
		}

		throw new ConfigEnvVarError(
			`Invalid JSON syntax in ${envVarName}: ${(error as Error).message}`,
			envVarName,
			error as Error
		);
	}
}

/**
 * Load configuration state from file
 */
function loadConfigState(rootPath: string): ConfigState {
	const statePath = path.join(getBackupDirPath(rootPath), STATE_FILE_NAME);

	if (!fs.existsSync(statePath)) return freshConfigState();

	try {
		const state = fs.readJsonSync(statePath) as ConfigState;
		// Ensure newer fields exist (for backwards compatibility with old state files)
		if (!state.originalValues) {
			state.originalValues = {};
		}
		if (!state.emptyScopeOriginals) {
			// Only the field is recoverable, not the information: a scope an env layer
			// populated before this field existed has no marker and will not be restored
			// on vacate (see DESIGN.md, env-config empty objects)
			state.emptyScopeOriginals = {};
		}
		return state;
	} catch (error) {
		// If state file is corrupted, start fresh
		const logger = getLogger();
		logger.warn(`Failed to load config state file, starting fresh: ${(error as Error).message}`);
		return freshConfigState();
	}
}

/**
 * Detect an interrupted commit, clearing its sidecar only when requested. The caller skips drift
 * detection because the interrupted write is not evidence of a manual user edit.
 */
function takeInterruptedCommit(rootPath: string, consume = true): boolean {
	const backupDir = getBackupDirPath(rootPath);
	let entries: string[];
	try {
		entries = fs.readdirSync(backupDir);
	} catch {
		return false;
	}
	let interrupted = false;
	for (const entry of entries) {
		if (!entry.startsWith(PENDING_STATE_PREFIX) || !entry.endsWith(PENDING_STATE_SUFFIX)) continue;
		const pid = Number(entry.slice(PENDING_STATE_PREFIX.length, -PENDING_STATE_SUFFIX.length));
		const entryPath = path.join(backupDir, entry);
		if (pid !== process.pid && isProcessAlive(pid) && !isStale(entryPath)) {
			// A live owner is mid-commit, so its sidecar is not wreckage to clear - but the pair it is
			// halfway through is no more comparable than an interrupted one, so drift detection is off
			// for this boot either way.
			interrupted = true;
			continue;
		}
		if (!consume) {
			interrupted = true;
			continue;
		}
		try {
			fs.removeSync(entryPath);
		} catch (error) {
			// Keep drift detection on rather than disabling it every boot over a sidecar we cannot clear
			getLogger().warn(`Could not remove an interrupted env config commit (${entry}): ${(error as Error).message}`);
			continue;
		}
		interrupted = true;
	}
	if (interrupted && consume)
		getLogger().warn('An env config commit was interrupted; skipping drift detection for this boot');
	return interrupted;
}

function isStale(entryPath: string): boolean {
	try {
		return Date.now() - fs.statSync(entryPath).mtimeMs > PENDING_STATE_STALE_MS;
	} catch {
		return false;
	}
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

function freshConfigState(): ConfigState {
	return {
		version: '1.0',
		sources: {},
		originalValues: {},
		emptyScopeOriginals: {},
		snapshots: {},
	};
}

/**
 * Save configuration state to file
 */
function serializeConfigState(state: ConfigState): string {
	return JSON.stringify(state, null, 2) + '\n';
}

// Returns true when the file was rewritten, false when it already held this state.
function saveConfigState(rootPath: string, state: ConfigState): boolean {
	const backupDir = getBackupDirPath(rootPath);
	const statePath = path.join(backupDir, STATE_FILE_NAME);

	// Ensure backup directory exists
	fs.ensureDirSync(backupDir);

	// Atomic write: a torn state file resets to fresh on the next load, losing every
	// restoration record — the blast radius is user config-file content
	return atomicWriteFile(statePath, serializeConfigState(state), { skipIfUnchanged: true, ownerOnly: true });
}

function configStateMatchesDisk(rootPath: string, state: ConfigState): boolean {
	try {
		const statePath = path.join(getBackupDirPath(rootPath), STATE_FILE_NAME);
		return fs.readFileSync(statePath, 'utf8') === serializeConfigState(state);
	} catch {
		return false;
	}
}

function stageConfigState(rootPath: string, state: ConfigState): boolean {
	const backupDir = getBackupDirPath(rootPath);
	fs.ensureDirSync(backupDir);
	return atomicWriteFile(path.join(backupDir, pendingStateFileName()), serializeConfigState(state), {
		ownerOnly: true,
		replaces: path.join(backupDir, STATE_FILE_NAME),
	});
}

// A rename, so an exhausted volume cannot refuse it and leave the config file described by nothing.

export function commitStagedConfigState(rootPath: string): boolean {
	const backupDir = getBackupDirPath(rootPath);
	const pendingPath = path.join(backupDir, pendingStateFileName());
	try {
		renameWithRetry(pendingPath, path.join(backupDir, STATE_FILE_NAME));
		return true;
	} catch (error) {
		// Loud: the config file is already on disk, so the confirmed state now describes values it no
		// longer has, and the next boot reads that difference as a manual user edit.
		getLogger().error(`Could not promote the staged env config state at ${pendingPath}: ${(error as Error).message}`);
		return false;
	}
}

// Drops the staged state for a config-file write that did not happen; the confirmed record stays.

export function discardConfigState(rootPath: string): void {
	const pendingPath = path.join(getBackupDirPath(rootPath), pendingStateFileName());
	try {
		fs.removeSync(pendingPath);
	} catch (error) {
		getLogger().warn(`Could not remove the staged env config state at ${pendingPath}: ${(error as Error).message}`);
	}
}

/**
 * Detect config drift (user manual edits)
 * Compares current file values with expected values from state
 */
function detectConfigDrift(fileConfig: ConfigObject, state: ConfigState): string[] {
	const driftedPaths: string[] = [];

	for (const [path, source] of Object.entries(state.sources)) {
		// Only check paths from env vars (not user or default)
		if (source !== 'HARPER_DEFAULT_CONFIG' && source !== 'HARPER_SET_CONFIG') {
			continue;
		}

		const snapshot = state.snapshots[source];
		if (!snapshot) continue;

		const currentValue = getNestedValue(fileConfig, path);
		const expectedValue = getNestedValue(snapshot.config, path);

		// If values differ, user has edited the file
		if (JSON.stringify(currentValue) !== JSON.stringify(expectedValue)) {
			driftedPaths.push(path);
		}
	}

	return driftedPaths;
}

function hasRespectedSource(state: ConfigState, path: string, respectSources: ConfigSource[]): boolean {
	if (respectSources.length === 0) return false;
	const parts = path.split('.');
	for (let i = 1; i <= parts.length; i++) {
		const ancestorOrSelf = parts.slice(0, i).join('.');
		const src = Object.prototype.hasOwnProperty.call(state.sources, ancestorOrSelf)
			? state.sources[ancestorOrSelf]
			: undefined;
		if (src && respectSources.includes(src)) {
			return true;
		}
	}
	const prefix = `${path}.`;
	for (const [trackedPath, src] of Object.entries(state.sources)) {
		if (trackedPath.startsWith(prefix) && respectSources.includes(src)) {
			return true;
		}
	}
	return false;
}

/**
 * Apply a configuration layer (DEFAULT or SET)
 */
function applyConfigLayer(
	fileConfig: ConfigObject,
	state: ConfigState,
	envConfig: ConfigObject,
	sourceName: ConfigSource,
	options: ApplyLayerOptions = {}
): void {
	const { respectSources = [], storeOriginals = false } = options;
	const flatEnvConfig = flattenObject(envConfig);

	for (const [path, value] of Object.entries(flatEnvConfig)) {
		const currentSource = Object.prototype.hasOwnProperty.call(state.sources, path) ? state.sources[path] : undefined;
		const currentValue = getNestedValue(fileConfig, path);

		if (hasRespectedSource(state, path, respectSources)) {
			continue;
		}

		// Store original value if requested and this is first time overriding
		if (storeOriginals) {
			if ((!currentSource || currentSource === 'user') && currentValue != null) {
				if (!Object.prototype.hasOwnProperty.call(state.originalValues, path)) {
					state.originalValues[path] = currentValue;
				}
			} else if (currentValue == null) {
				// runs on re-assert too, so a hand-deleted scope clears its stale marker
				recordEmptyAncestorOriginal(fileConfig, state, path);
			}
		}

		// Set the value and track the source (directive leaves compose against current,
		// so a $union keeps existing/app entries instead of overwriting them)
		setNestedValue(fileConfig, path, resolveLeafValue(currentValue, value, path));
		state.sources[path] = sourceName;
	}
}

const CONFIG_ENV_VARS = ['HARPER_DEFAULT_CONFIG', 'HARPER_CONFIG', 'HARPER_SET_CONFIG'] as const;

/**
 * Release the paths `sourceName` owns that its env var no longer names. Ownership is read from `state.sources`,
 * not from the last snapshot: a snapshot nests a dotted key, and flattening it again can name another path
 * than the one recorded (an opaque leaf's child), which would then never be released.
 */
function handleDeletions(
	fileConfig: ConfigObject,
	state: ConfigState,
	currentConfig: ConfigObject,
	sourceName: ConfigSource
): void {
	const currentPaths = new Set(Object.keys(flattenObject(currentConfig)));
	const droppedPaths = Object.keys(state.sources).filter(
		(path) => state.sources[path] === sourceName && !currentPaths.has(path)
	);
	for (const path of droppedPaths) {
		if (Object.prototype.hasOwnProperty.call(state.originalValues, path)) {
			setNestedValue(fileConfig, path, state.originalValues[path]);
			delete state.originalValues[path];
		} else {
			restorePrunedEmptyAncestor(fileConfig, state, deleteNestedValue(fileConfig, path));
		}
		delete state.sources[path];
	}
}

/**
 * Remove all values set by a specific source
 */
function removeValuesWithSource(fileConfig: ConfigObject, state: ConfigState, sourceName: ConfigSource): void {
	const pathsToRemove = Object.keys(state.sources).filter((path) => state.sources[path] === sourceName);

	for (const path of pathsToRemove) {
		restorePrunedEmptyAncestor(fileConfig, state, deleteNestedValue(fileConfig, path));
		delete state.sources[path];
	}
}

/**
 * Build snapshot of values actually set by a source
 */
function buildSnapshot(fileConfig: ConfigObject, state: ConfigState, sourceName: ConfigSource): ConfigObject {
	const actuallySetConfig: ConfigObject = {};
	for (const path in state.sources) {
		if (state.sources[path] === sourceName) {
			const value = getNestedValue(fileConfig, path);
			if (value !== undefined) {
				setNestedValue(actuallySetConfig, path, value);
			}
		}
	}
	return actuallySetConfig;
}

/**
 * Release the paths a still-set env var named at the last start and no longer names. Runs for every var before
 * any var applies, for the reason a removed var is cleaned up first: a path one var hands to a lower-precedence
 * one would otherwise be skipped by the lower var as still owned, then deleted by the owner, and so be absent
 * for one start.
 */
function releaseDroppedPaths(fileConfig: ConfigObject, state: ConfigState, layer: EnvLayer): void {
	const previousSnapshot = state.snapshots[layer.sourceName];
	if (!previousSnapshot || !layer.parsedConfig || layer.hash === previousSnapshot.hash) return;
	handleDeletions(fileConfig, state, layer.parsedConfig, layer.sourceName);
}

interface EnvLayer {
	sourceName: (typeof CONFIG_ENV_VARS)[number];
	parsedConfig: ConfigObject | null;
	hash?: string;
}

function readEnvLayer(sourceName: EnvLayer['sourceName']): EnvLayer {
	const parsedConfig = parseConfigEnvVar(process.env[sourceName], sourceName);
	return { sourceName, parsedConfig, hash: parsedConfig ? hashConfig(parsedConfig) : undefined };
}

/**
 * Process a config environment variable (parse, apply, track)
 */
function processEnvVar(
	fileConfig: ConfigObject,
	state: ConfigState,
	{ sourceName, parsedConfig, hash: currentHash }: EnvLayer,
	options: {
		isInstall?: boolean;
		respectSources?: ConfigSource[];
	} = {}
): void {
	if (!parsedConfig) return;

	const logger = getLogger();

	// Apply the configuration
	if (sourceName === 'HARPER_SET_CONFIG') {
		// SET_CONFIG always overrides everything, but store originals for restoration
		applyConfigLayer(fileConfig, state, parsedConfig, sourceName, {
			respectSources: [],
			storeOriginals: true,
		});
	} else if (sourceName === 'HARPER_CONFIG') {
		// HARPER_CONFIG merges: it sets exactly the keys it names and reasserts them on
		// every boot (winning over the config file, user edits, and DEFAULT), yielding
		// only to HARPER_SET_CONFIG.
		applyConfigLayer(fileConfig, state, parsedConfig, sourceName, {
			respectSources: ['HARPER_SET_CONFIG'],
			storeOriginals: true,
		});
	} else if (sourceName === 'HARPER_DEFAULT_CONFIG') {
		// DEFAULT_CONFIG behavior depends on install vs runtime
		if (options.isInstall) {
			// Install: Override template defaults, but respect other sources
			applyConfigLayer(fileConfig, state, parsedConfig, sourceName, {
				respectSources: ['HARPER_SET_CONFIG', 'user'],
				storeOriginals: true,
			});
		} else {
			// Runtime: Only update values we previously set
			const flatEnvConfig = flattenObject(parsedConfig);
			for (const [path, value] of Object.entries(flatEnvConfig)) {
				const currentSource = Object.prototype.hasOwnProperty.call(state.sources, path)
					? state.sources[path]
					: undefined;
				const currentValue = getNestedValue(fileConfig, path);

				// Skip if the path, an ancestor or a descendant has a tracked source that's not HARPER_DEFAULT_CONFIG
				if (hasRespectedSource(state, path, ['user', 'default', 'HARPER_CONFIG', 'HARPER_SET_CONFIG'])) {
					continue;
				}

				// At runtime, only set if we previously set this value OR if value doesn't exist
				if (!currentSource) {
					if (currentValue !== undefined && currentValue !== null) {
						// Value exists but we never set it - store as original but don't override
						if (!Object.prototype.hasOwnProperty.call(state.originalValues, path)) {
							state.originalValues[path] = currentValue;
						}
						continue;
					}
				}
				if (currentValue == null) {
					recordEmptyAncestorOriginal(fileConfig, state, path);
				}

				// Set the value and track the source (directive leaves compose against current)
				setNestedValue(fileConfig, path, resolveLeafValue(currentValue, value, path));
				state.sources[path] = sourceName;
			}
		}
	}

	// Build and store snapshot
	const actuallySetConfig = buildSnapshot(fileConfig, state, sourceName);
	state.snapshots[sourceName] = {
		hash: currentHash,
		config: actuallySetConfig,
	};

	const mode = options.isInstall ? 'installation' : 'runtime';
	logger.debug?.(`Applied ${sourceName} at ${mode}`);
}

/**
 * Remove all config values set by an environment variable that has been removed
 */
function cleanupRemovedEnvVar(
	fileConfig: ConfigObject,
	state: ConfigState,
	envVarName: string,
	sourceName: ConfigSource
): void {
	if (!state.snapshots[sourceName]) return;

	const logger = getLogger();

	// For all config env vars, restore original values
	if (sourceName === 'HARPER_DEFAULT_CONFIG' || sourceName === 'HARPER_CONFIG' || sourceName === 'HARPER_SET_CONFIG') {
		const pathsToCleanup = Object.keys(state.sources).filter((path) => state.sources[path] === sourceName);
		for (const path of pathsToCleanup) {
			if (Object.prototype.hasOwnProperty.call(state.originalValues, path)) {
				// Restore original value
				setNestedValue(fileConfig, path, state.originalValues[path]);
				delete state.originalValues[path];
			} else {
				// No original, just delete
				restorePrunedEmptyAncestor(fileConfig, state, deleteNestedValue(fileConfig, path));
			}
			delete state.sources[path];
		}
	} else {
		// For other sources, just remove
		removeValuesWithSource(fileConfig, state, sourceName);
	}

	delete state.snapshots[sourceName];
	logger.debug?.(`${envVarName} removed, cleaned up values`);
}

/**
 * Compose a merged config from HARPER_DEFAULT_CONFIG, HARPER_CONFIG and
 * HARPER_SET_CONFIG layered with an optional base. Later layers win:
 *   HARPER_DEFAULT_CONFIG  <  base  <  HARPER_CONFIG  <  HARPER_SET_CONFIG
 *
 * HARPER_DEFAULT_CONFIG provides scaffolding defaults, the base (e.g., the
 * user's existing config file) is layered on top, HARPER_CONFIG merges its
 * keys over that, and HARPER_SET_CONFIG force-overrides everything. This matches
 * the precedence applied by prepareRuntimeEnvConfig.
 *
 * Unlike applyRuntimeEnvConfig, this does NOT read or write the config state
 * file and does NOT track sources — it returns a fresh object. Use when you
 * need the effective value of a config key before the state/file wiring is in
 * place (e.g., during clone / pre-install).
 */
export function composeConfigFromEnv(base: ConfigObject = {}): ConfigObject {
	return composeEnvLayers(['HARPER_DEFAULT_CONFIG'], base, ['HARPER_CONFIG', 'HARPER_SET_CONFIG']);
}

/**
 * `base` as the reasserting env vars leave it, or only the named ones: what the next start, or the next config
 * refresh, makes of a document about to be written. Throws on malformed env-var JSON, as composeConfigFromEnv does.
 */
export function composeReassertedEnvConfig(
	base: ConfigObject,
	envVarNames: readonly (typeof REASSERTING_CONFIG_ENV_VARS)[number][] = REASSERTING_CONFIG_ENV_VARS
): ConfigObject {
	return composeEnvLayers([], base, envVarNames);
}

function composeEnvLayers(below: readonly string[], base: ConfigObject, above: readonly string[]): ConfigObject {
	const result: ConfigObject = {};
	const baseLayer = cloneDeep(base);
	const layers: (ConfigObject | null)[] = [
		...below.map((name) => parseConfigEnvVar(process.env[name], name)),
		baseLayer,
		...above.map((name) => parseConfigEnvVar(process.env[name], name)),
	];

	for (const layer of layers) {
		if (!layer) continue;
		for (const [p, value] of Object.entries(flattenObject(layer, '', layer !== baseLayer))) {
			// directive leaves compose against the value accumulated by prior layers
			setNestedValue(result, p, resolveLeafValue(getNestedValue(result, p), value, p));
		}
	}

	// The base file's empty objects are user content (e.g. a bare `componentName: {}`
	// scope) — restore the ones composition didn't otherwise populate (#1726 review).
	restoreBaseEmptyObjects(baseLayer, result);

	return result;
}

/**
 * The first config env var, in precedence order, that sets `path`, a key under it, or a value above it that replaces
 * it. Dotted top-level keys ("models.embedding.default") compose into the nested block, so they count exactly like a
 * nested key.
 */
export function envLayerNaming(path: string): string | undefined {
	for (const name of ['HARPER_SET_CONFIG', 'HARPER_CONFIG', 'HARPER_DEFAULT_CONFIG']) {
		const raw = process.env[name];
		if (!raw) continue;
		try {
			const parsed = JSON.parse(raw);
			if (
				parsed &&
				typeof parsed === 'object' &&
				Object.keys(flattenObject(parsed, '', false)).some(
					(key) => key === path || key.startsWith(`${path}.`) || path.startsWith(`${key}.`)
				)
			)
				return name;
		} catch {
			// Malformed env config is reported by config loading itself.
		}
	}
	return undefined;
}

/**
 * The sources the next start will act on. A state file that is missing or does not parse is one a start begins
 * afresh from, so it restores nothing; one that cannot be read may hold anything, so this throws.
 */
function readTrackedSources(rootPath: string): Record<string, ConfigSource> {
	const statePath = path.join(getBackupDirPath(rootPath), STATE_FILE_NAME);
	let text: string;
	try {
		text = fs.readFileSync(statePath, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
		getLogger().error(`Could not read the env config state file ${statePath}`, error);
		throw new ServerError(
			'The record of which environment variable set each configuration value could not be read, so nothing was changed; see the log'
		);
	}
	try {
		return JSON.parse(text)?.sources ?? {};
	} catch {
		return {};
	}
}

/**
 * The config env var that would put `path` back after it is removed from the config file: one this process was
 * started with, or (`pending`) one whose removal an earlier start could not persist, so the state file still
 * attributes the path to it and the next start restores what the file held before.
 */
export function envLayerOwning(path: string, rootPath: string): { envVar: string; pending: boolean } | undefined {
	const named = envLayerNaming(path);
	if (named) return { envVar: named, pending: false };
	const sources = readTrackedSources(rootPath);
	for (const tracked of Object.keys(sources)) {
		const source = sources[tracked];
		if (source === 'user' || source === 'default') continue;
		if (tracked === path || tracked.startsWith(`${path}.`)) return { envVar: source, pending: true };
	}
	return undefined;
}

/** True when any config-shaping env var (HARPER_DEFAULT_CONFIG / HARPER_CONFIG / HARPER_SET_CONFIG) is set. */
export function hasConfigEnvVars(): boolean {
	return Boolean(process.env.HARPER_DEFAULT_CONFIG || process.env.HARPER_CONFIG || process.env.HARPER_SET_CONFIG);
}

/**
 * Overlay runtime env config onto a base root-config object, hiding the env-var names and
 * the composition rules from callers. Returns `base` unchanged when no config env vars are
 * set (a true no-op — callers can invoke it on every root-config read without branching).
 * A missing/non-object `base` (e.g. the install window before the config file is written)
 * is treated as an empty base. Throws (via composeConfigFromEnv) on malformed env-var JSON.
 */
export function overlayRootEnvConfig(base: ConfigObject | undefined): ConfigObject | undefined {
	if (!hasConfigEnvVars()) return base;
	return composeConfigFromEnv(isPlainObject(base) ? base : {});
}

/**
 * True when `filePath` names THE root Harper config file (current or legacy name), as
 * opposed to a component/application `config.yaml`. Filename-only by design: an exact
 * path comparison against the resolved root-config path misclassifies watchers in any
 * environment where a real config instance is resolved (including the unit harness).
 * FALLBACK ONLY: real component loads thread the loader's authoritative `isRoot` through
 * `Scope` → `OptionsWatcher(…, isRootConfig)`, so this heuristic applies just to direct
 * constructions (tests, ad-hoc callers), where a root-named app config file is a known,
 * accepted false positive.
 */
export function isRootConfigFilename(filePath: string): boolean {
	const name = path.basename(filePath);
	return name === hdbTerms.HARPER_CONFIG_FILE || name === hdbTerms.HDB_CONFIG_FILE;
}

/**
 * True if a config-state file exists with tracked env-var snapshots. Callers use this to
 * decide whether applyRuntimeEnvConfig must run even when no config env vars are currently
 * set — e.g. to restore originals and clear the snapshot after a var was applied on a prior
 * boot and then removed. Cheap: returns false without reading when no state file exists.
 */
export function hasPersistedEnvConfigState(rootPath: string): boolean {
	return Object.keys(loadConfigState(rootPath).snapshots).length > 0;
}

/**
 * Apply HARPER_DEFAULT_CONFIG, HARPER_CONFIG and HARPER_SET_CONFIG (in that order —
 * later wins). Can be used for both install-time and runtime.
 */
export function applyRuntimeEnvConfig(
	fileConfig: ConfigObject,
	rootPath: string,
	options: { isInstall?: boolean } = {}
): ConfigObject {
	const { config, commitState } = prepareRuntimeEnvConfig(fileConfig, rootPath, options);
	commitState();
	return config;
}

/**
 * Apply the env layers and hand the state writes back to the caller, so a caller that also persists
 * the merged config file can commit the pair as a unit (#847): saveState() stages the new state
 * beside the confirmed one, confirmConfigWritten() renames it over the confirmed one after the
 * config file lands, and discardConfigState() drops the staged copy if that write never happens.
 */
export function prepareRuntimeEnvConfig(
	fileConfig: ConfigObject,
	rootPath: string,
	options: { isInstall?: boolean; userPaths?: Iterable<string>; deferStateCommit?: boolean } = {}
): {
	config: ConfigObject;
	saveState: () => boolean;
	confirmConfigWritten: () => boolean;
	commitState: () => boolean;
} {
	const defaultEnvValue = process.env.HARPER_DEFAULT_CONFIG;
	const configEnvValue = process.env.HARPER_CONFIG;
	const setEnvValue = process.env.HARPER_SET_CONFIG;

	// Load existing state. Only the main thread persists, so only the main thread has wreckage to
	// clear - and a worker shares its pid, so letting one scan would delete the main thread's
	// in-flight sidecar as if it were last boot's.
	const interruptedCommit = isMainThread && takeInterruptedCommit(rootPath, !options.deferStateCommit);
	const state = loadConfigState(rootPath);

	// No env vars set and no previous state, nothing to do
	if (!defaultEnvValue && !configEnvValue && !setEnvValue && Object.keys(state.snapshots).length === 0) {
		return { config: fileConfig, saveState: () => false, confirmConfigWritten: () => false, commitState: () => false };
	}

	// Detect drift (user manual edits) - only at runtime, not install, not on a boot that found an
	// interrupted commit (where a difference could equally be the write that was in flight), and only
	// on the main thread: a worker never owns the state, and one re-deriving inside the main thread's
	// commit window would call its half-written config file a user edit and drop the env-supplied
	// value for itself alone - serving different config than its siblings, with nothing on disk to
	// show why.
	if (!options.isInstall) {
		if (!interruptedCommit && isMainThread) {
			const driftedPaths = detectConfigDrift(fileConfig, state);
			for (const path of driftedPaths) {
				state.sources[path] = 'user';
			}
		}
	} else if (options.userPaths) {
		for (const userPath of options.userPaths) {
			state.sources[userPath] = 'user';
		}
	}

	// Clean up any env var that was removed BEFORE applying the remaining ones. A removed
	// var restores its paths to their stored originals and clears ownership; doing this
	// first means a path a higher-precedence var is releasing is already un-sourced when a
	// lower-precedence var (e.g. HARPER_CONFIG) runs, so that var reclaims it the same boot
	// instead of leaving it at the file value for one boot.
	if (!defaultEnvValue) {
		cleanupRemovedEnvVar(fileConfig, state, 'HARPER_DEFAULT_CONFIG', 'HARPER_DEFAULT_CONFIG');
	}
	if (!configEnvValue) {
		cleanupRemovedEnvVar(fileConfig, state, 'HARPER_CONFIG', 'HARPER_CONFIG');
	}
	if (!setEnvValue) {
		cleanupRemovedEnvVar(fileConfig, state, 'HARPER_SET_CONFIG', 'HARPER_SET_CONFIG');
	}

	const layers = CONFIG_ENV_VARS.map(readEnvLayer);
	for (const layer of layers) releaseDroppedPaths(fileConfig, state, layer);

	// Apply present vars in precedence order (later wins):
	//   HARPER_DEFAULT_CONFIG < config file / user edits < HARPER_CONFIG < HARPER_SET_CONFIG
	for (const layer of layers) processEnvVar(fileConfig, state, layer, options);

	const retireInterruptedCommit = () => {
		if (options.deferStateCommit && isMainThread) takeInterruptedCommit(rootPath);
	};
	return {
		config: fileConfig,
		saveState: () => (configStateMatchesDisk(rootPath, state) ? false : stageConfigState(rootPath, state)),
		confirmConfigWritten: () => {
			const committed = commitStagedConfigState(rootPath);
			if (committed) retireInterruptedCommit();
			return committed;
		},
		commitState: () => {
			const changed = saveConfigState(rootPath, state);
			retireInterruptedCommit();
			return changed;
		},
	};
}
