'use strict';

/**
 * The machine-readable identification carried by a `get_backup` archive. Compatibility is a
 * capability list rather than a version comparison; see dataLayer/DESIGN.md for why, and for the
 * formats that do not already fail closed on their own.
 */

import { packageJson } from '../utility/packageUtils.js';
import { ClientError } from '../utility/errors/hdbError.ts';
import { get as getConfigValue } from '../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS } from '../utility/hdbTerms.ts';

/** Tar entry name of the manifest. First entry in the archive. */
export const ARCHIVE_MANIFEST_ENTRY = 'harper-backup.json';

/** The schema's major: bumped only when the document shape changes incompatibly; a reader refuses a major above its own. */
export const ARCHIVE_SCHEMA_VERSION = 1;

/** Bumped for additive fields. Written for operators; no reader gates on it. */
const ARCHIVE_SCHEMA_MINOR = 0;

/** Capability tokens this build can satisfy when reading an archive. */
export const SUPPORTED_ARCHIVE_CAPABILITIES: readonly string[] = [
	// The database directory layout a rocksdb-js stream backup produces: engine files at the archive
	// root plus `transaction_logs/<store>/`.
	'rocksdb-stream-backup',
	// `blobs/<rootIndex>/…` trees addressed by the root index a record persists.
	'blob-root-index',
	// Blob bodies that may be deflate-compressed (harper#2443).
	'blob-deflate',
];

export interface BackupArchiveManifest {
	/** The schema major. */
	archive_schema_version: number;
	archive_schema_minor?: number;
	/** Harper release that produced the archive. Recorded for operators and logs, never gated on. */
	harper_version: string;
	/** Binding version, which is what actually fixes the engine and transaction-log formats. */
	rocksdb_js_version: string;
	database: string;
	blobs: boolean;
	blob_root_count: number;
	/** Capability tokens a reader must support; see the module note. */
	requires: string[];
	/**
	 * Names of the roles that named this database in their permissions, plus any `super_user` role, or
	 * null when the producer could not enumerate them (the offline CLI has no loaded `system`
	 * database). A name hint for an operator, not an access calculation: a role that names the
	 * database while granting nothing effective is still listed. The archive carries no role
	 * definitions — a restore reports which of these names are absent locally, and never creates one.
	 */
	roles: string[] | null;
	created_at: number;
	/** Provenance, never gated on — `requires` is the gate. Kept separate so it stays that way. */
	source: BackupArchiveSource;
	/**
	 * Only in an archive made for a node joining the cluster: the base copy pass reservations, as `[peerId, pass]`,
	 * whose pass was dead when the snapshot was taken, so every row it applied is in the archive.
	 */
	dead_copy_reservations?: [number, string | number][];
}

export interface BackupArchiveSource {
	/**
	 * Names of the built-in components the producing distribution registered — `replication`,
	 * `secretCustody`, `waf` on Harper Pro, empty on OSS core. This is the only honest
	 * pro-vs-OSS signal that exists: core has no edition flag, and its `package.json` is core's own
	 * even when Pro bundles it, so `harper_version` cannot distinguish them.
	 */
	built_in_components: string[];
	node_version: string;
	platform: string;
	arch: string;
	/** Allowlisted storage settings only — see {@link PROVENANCE_SETTINGS}. */
	settings: Record<string, unknown>;
}

/**
 * The settings recorded in `source.settings`, as an explicit allowlist rather than a config dump.
 * An archive leaves the host, so the rule is: describe how the data was written, and never carry a
 * path, a hostname, a credential, or anything under auth/network/TLS — `storage.path` and
 * `storage.blobPaths` are excluded for exactly that reason, and `blob_root_count` already records
 * the only part of the blob layout a reader can act on.
 */
const PROVENANCE_SETTINGS: readonly string[] = [
	CONFIG_PARAMS.STORAGE_COMPRESSION,
	CONFIG_PARAMS.STORAGE_COMPRESSION_THRESHOLD,
	CONFIG_PARAMS.STORAGE_BLOBS_COMPRESSION,
	CONFIG_PARAMS.STORAGE_CACHING,
	CONFIG_PARAMS.STORAGE_WRITEASYNC,
	CONFIG_PARAMS.STORAGE_OVERLAPPINGSYNC,
	CONFIG_PARAMS.STORAGE_PAGESIZE,
];

/**
 * Best-effort: a manifest is worth writing without provenance, and the offline CLI may hold no
 * config at all. Never let describing the source fail the backup that produced it.
 */
function collectSource(): BackupArchiveSource {
	// Read directly rather than importing Application.ts's getEnvBuiltInComponents(): nothing in
	// dataLayer depends on that module. Format is `name=packageIdentifier`, comma-separated.
	const builtInComponents = (process.env.HARPER_BUILTIN_COMPONENTS ?? '')
		.split(',')
		.map((definition) => definition.trim().split('=')[0])
		.filter(Boolean);
	const settings: Record<string, unknown> = {};
	for (const param of PROVENANCE_SETTINGS) {
		try {
			const value = getConfigValue(param);
			if (value !== undefined) settings[param] = value;
		} catch {
			/* config not loaded */
		}
	}
	// a dictionary is an external file the data depends on: record that one was configured, not where
	try {
		if (getConfigValue(CONFIG_PARAMS.STORAGE_COMPRESSION_DICTIONARY)) settings.storage_compression_dictionary = true;
	} catch {
		/* config not loaded */
	}
	return {
		built_in_components: builtInComponents,
		node_version: process.version,
		platform: process.platform,
		arch: process.arch,
		settings,
	};
}

/**
 * Read from Harper's own dependency pin: the binding exports no version, and a `require` here would
 * work under the CommonJS build and throw under ESM, so the value would differ by runtime.
 */
function rocksdbJsVersion(): string {
	return packageJson.dependencies?.['@harperfast/rocksdb-js'] ?? '';
}

export function buildArchiveManifest({
	databaseName,
	blobs,
	blobRootCount,
	roles,
	deadCopyReservations,
}: {
	databaseName: string;
	blobs: boolean;
	blobRootCount: number;
	roles: string[] | null;
	deadCopyReservations?: [number, string | number][];
}): BackupArchiveManifest {
	const requires = ['rocksdb-stream-backup'];
	if (blobs) requires.push('blob-root-index', 'blob-deflate');
	return {
		archive_schema_version: ARCHIVE_SCHEMA_VERSION,
		archive_schema_minor: ARCHIVE_SCHEMA_MINOR,
		harper_version: packageJson.version,
		rocksdb_js_version: rocksdbJsVersion(),
		database: databaseName,
		blobs,
		blob_root_count: blobRootCount,
		requires,
		roles,
		created_at: Date.now(),
		source: collectSource(),
		...(deadCopyReservations ? { dead_copy_reservations: deadCopyReservations } : undefined),
	};
}

export function serializeArchiveManifest(manifest: BackupArchiveManifest): string {
	return JSON.stringify(manifest, null, '\t') + '\n';
}

/**
 * A malformed manifest is an error, not a silent "unidentified" — only an archive that predates
 * manifests is eligible for the operator's provenance override.
 */
export function parseArchiveManifest(contents: string): BackupArchiveManifest {
	let parsed: any;
	try {
		parsed = JSON.parse(contents);
	} catch {
		// deliberately not quoting the parse error: reading a property off an arbitrary thrown value is
		// its own failure mode, and the entry name is what identifies the problem
		throw new ClientError(`Archive manifest ${ARCHIVE_MANIFEST_ENTRY} is not valid JSON`);
	}
	return assertArchiveManifestShape(parsed);
}

/**
 * The fields {@link assertArchiveRestorable} reads. Checked wherever a manifest enters, including
 * one already deserialized from a completion manifest: a hand-edited or truncated `producer` would
 * otherwise reach the gate and fail with a TypeError instead of the manifest error.
 */
export function assertArchiveManifestShape(parsed: any): BackupArchiveManifest {
	if (!parsed || typeof parsed !== 'object' || !Number.isInteger(parsed.archive_schema_version)) {
		throw new ClientError(`Archive manifest ${ARCHIVE_MANIFEST_ENTRY} is missing 'archive_schema_version'`);
	}
	if (!Array.isArray(parsed.requires) || parsed.requires.some((entry: any) => typeof entry !== 'string')) {
		throw new ClientError(`Archive manifest ${ARCHIVE_MANIFEST_ENTRY} is missing a valid 'requires' list`);
	}
	return parsed as BackupArchiveManifest;
}

/**
 * Refuse an archive this build cannot read. Both checks fail closed on the unknown.
 * `acceptIncompatible` waives only the newer-major refusal, never a missing capability: a token this
 * build lacks names a format it cannot read, whatever the operator accepts. Returns what was waived.
 */
export function assertArchiveRestorable(
	manifest: BackupArchiveManifest,
	{ acceptIncompatible = false }: { acceptIncompatible?: boolean } = {}
): string[] {
	assertArchiveManifestShape(manifest);
	const waived: string[] = [];
	if (manifest.archive_schema_version > ARCHIVE_SCHEMA_VERSION) {
		if (!acceptIncompatible) {
			throw new ClientError(
				`This archive uses manifest schema version ${manifest.archive_schema_version}, but this Harper understands up to ${ARCHIVE_SCHEMA_VERSION}. ` +
					`It was produced by Harper ${manifest.harper_version ?? 'unknown'}; restore it with that version or newer, or set accept_incompatible_backup to restore it anyway.`
			);
		}
		waived.push(
			`archive_schema_version ${manifest.archive_schema_version} is newer than the supported ${ARCHIVE_SCHEMA_VERSION}`
		);
	}
	const unsupported = manifest.requires.filter((capability) => !SUPPORTED_ARCHIVE_CAPABILITIES.includes(capability));
	if (unsupported.length > 0) {
		throw new ClientError(
			`This archive requires archive capabilities this Harper does not have: ${unsupported.join(', ')}. ` +
				`It was produced by Harper ${manifest.harper_version ?? 'unknown'} with rocksdb-js ${manifest.rocksdb_js_version ?? 'unknown'}.`
		);
	}
	return waived;
}

/** How an archive's provenance should be reported back to the operator. */
export function describeArchiveProvenance(manifest: BackupArchiveManifest | null): Record<string, unknown> {
	if (!manifest) return { identified: false };
	return {
		identified: true,
		harper_version: manifest.harper_version,
		rocksdb_js_version: manifest.rocksdb_js_version,
		source_database: manifest.database,
		blobs: manifest.blobs,
		blob_root_count: manifest.blob_root_count,
		...(manifest.roles ? { roles: manifest.roles } : {}),
	};
}
