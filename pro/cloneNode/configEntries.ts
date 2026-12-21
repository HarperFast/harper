import { isHarperConfigRoot } from '../../config/configUtils.ts';
import { ROLLBACK_VERSION_CONFIG_KEY } from '../../utility/hdbTerms.ts';
import { CONFIG_TO_EXCLUDE_FROM_CLONE } from './configExclusions.ts';

// A root holding excluded params (a v4 leader's `clustering` or `clustering_tls`, too) must reach the clone as flat
// params, where the exclusions apply, never whole.
const EXCLUDED_ROOTS: ReadonlySet<string> = new Set(
	Object.keys(CONFIG_TO_EXCLUDE_FROM_CLONE).flatMap((param) => {
		const segments = param.toLowerCase().split('_');
		return segments.map((_segment, index) => segments.slice(0, index + 1).join('_'));
	})
);
// `set_configuration` replaces it whole and each backend's schema refuses unknown keys, so two nodes' blocks
// merged can be invalid, and a node's `models: {}` must be able to clear the leader's.
const WHOLE_ROOT_ENTRIES: ReadonlySet<string> = new Set(['models']);
const LEADER_LOCAL_PACKAGE_PATH = 'hdb/components';

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFlatCopiedRoot(name: string): boolean {
	return isHarperConfigRoot(name) || EXCLUDED_ROOTS.has(name.toLowerCase());
}

export function flatCopiedRoots(config: Record<string, unknown> | null | undefined): Record<string, unknown> {
	const roots: Record<string, unknown> = {};
	for (const [name, value] of Object.entries(config ?? {})) {
		if (isFlatCopiedRoot(name)) roots[name] = value;
	}
	return roots;
}

function overlay(base: unknown, override: unknown): unknown {
	if (!isPlainObject(base) || !isPlainObject(override)) return override;
	const merged: Record<string, unknown> = Object.create(null);
	for (const [key, value] of Object.entries(base)) merged[key] = value;
	for (const [key, value] of Object.entries(override)) {
		merged[key] = Object.hasOwn(base, key) ? overlay(base[key], value) : value;
	}
	return merged;
}

// The leader installed it from its own components directory, a path this node cannot install from.
function withoutLeaderLocalPackage(entry: unknown): unknown {
	if (
		!isPlainObject(entry) ||
		typeof entry.package !== 'string' ||
		!entry.package.includes(LEADER_LOCAL_PACKAGE_PATH)
	) {
		return entry;
	}
	const kept: Record<string, unknown> = Object.create(null);
	for (const [key, value] of Object.entries(entry)) if (key !== 'package') kept[key] = value;
	return Object.keys(kept).length > 0 ? kept : undefined;
}

/**
 * This node's own config for the clone's write, carrying the `rollbackVersion` its install wrote from a config
 * template: `localConfig` is read before that install, and the clone's write replaces the file.
 */
export function withInstalledRollbackVersion(
	localConfig: Record<string, unknown> | null | undefined,
	installedConfig: Record<string, unknown> | null | undefined
): Record<string, unknown> {
	const local = localConfig ?? {};
	if (!installedConfig || !Object.hasOwn(installedConfig, ROLLBACK_VERSION_CONFIG_KEY)) return local;
	if (Object.hasOwn(local, ROLLBACK_VERSION_CONFIG_KEY)) return local;
	return { ...local, [ROLLBACK_VERSION_CONFIG_KEY]: installedConfig[ROLLBACK_VERSION_CONFIG_KEY] };
}

/**
 * The root entries a clone writes verbatim: each root of the leader's config that is not copied as flat params,
 * with this node's own entry laid over it key by key, as its flat params are (`models` is replaced whole).
 */
export function cloneRootEntries(
	leaderConfig: Record<string, unknown> | null | undefined,
	localConfig: Record<string, unknown> | null | undefined
): Record<string, unknown> {
	const entries: Record<string, unknown> = Object.create(null);
	for (const [name, value] of Object.entries(leaderConfig ?? {})) {
		// The leader's rollback hold is its own; this node keeps only one it was given itself.
		if (isFlatCopiedRoot(name) || name === ROLLBACK_VERSION_CONFIG_KEY) continue;
		const entry = withoutLeaderLocalPackage(value);
		if (entry !== undefined) entries[name] = entry;
	}
	for (const [name, value] of Object.entries(localConfig ?? {})) {
		if (isFlatCopiedRoot(name)) continue;
		entries[name] =
			Object.hasOwn(entries, name) && !WHOLE_ROOT_ENTRIES.has(name) ? overlay(entries[name], value) : value;
	}
	return entries;
}
