import { loadNativePackage } from '../utility/packageUtils.js';
import { EventEmitter } from 'node:events';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setDatabasesGetter } from '../utility/databasesRef.ts';
import { initSync, getHdbBasePath, get as envGet } from '../utility/environment/environmentManager.ts';
import { INTERNAL_DBIS_NAME } from '../utility/lmdb/terms.ts';
import type { Database, RootDatabase } from 'lmdb';
import { compareKeys } from 'ordered-binary';
import {
	unsupportedResidencyPolicy,
	normalizeResidencyPolicy,
	compileResidencyPolicy,
	sameResidencyPolicy,
	type ResidencyPolicy,
} from './residencyPolicy.ts';
import {
	acquireResidencyMapFence,
	registerResidencyRoot,
	assertResidencyEngine,
	recordResidencyDeclaration,
	getResidencyMap,
	readResidencyMap,
	getResidencyMapTable,
	ResidencyConfigurationError,
} from './residencyMaps.ts';
import { join, extname, basename, dirname, resolve } from 'node:path';
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	realpathSync,
	statSync,
	unlinkSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { latchAbortMarkers, latchWriteIntents } from './transactionLogAbortMarkers.ts';
import {
	getBaseSchemaPath,
	getTransactionAuditStoreBasePath,
} from '../dataLayer/harperBridge/lmdbBridge/lmdbUtility/initializePaths.ts';
import {
	makeTable,
	replicaExpirationMsOf,
	replicaRefreshFractionOf,
	describeTtlValue,
	savedTtlSeconds,
	ttlSecondsOf,
	ignoreAlreadyDropped,
	acquireUpdateAttributesLock,
	releaseUpdateAttributesLock,
	tryUpdateAttributesLock,
	withUpdateAttributesLock,
	withUpdateAttributesLockNonBlocking,
} from './Table.ts';
import OpenEnvironmentObject from '../utility/lmdb/OpenEnvironmentObject.ts';
import {
	CONFIG_PARAMS,
	LEGACY_DATABASES_DIR_NAME,
	DATABASES_DIR_NAME,
	MIGRATING_DIR_SUFFIX,
	PROTOTYPE_POLLUTING_NAMES,
	RESERVED_DATABASE_NAMES,
} from '../utility/hdbTerms.ts';
import { getConfigPath } from '../config/configUtils.ts';
import { ClientError, DatabaseClosingError, TableGenerationDroppedError } from '../utility/errors/hdbError.ts';
import { isReadOnlyMode, __setReadOnlyModeForTest } from './readOnlyMode.ts';
export { isReadOnlyMode, __setReadOnlyModeForTest };
import { _assignPackageExport } from '../globals.js';
import { getIndexedValues, getNextMonotonicTime } from '../utility/lmdb/commonUtility.ts';
import * as signalling from '../utility/signalling.ts';
import { SchemaEventMsg } from '../server/threads/itc.ts';
import { workerData, isMainThread } from 'node:worker_threads';
import harperLogger from '../utility/logging/harper_logger.ts';
const { forComponent } = harperLogger;
import * as manageThreads from '../server/threads/manageThreads.ts';
import {
	establishAuditFloor,
	openAuditStore,
	readAuditEntry,
	createAuditEntry,
	HAS_BLOBS,
	type AuditRecord,
} from './auditStore.ts';
import { assertStoredOwnNodeId } from './nodeIdMapping.ts';
import { handleLocalTimeForGets } from './RecordEncoder.ts';
import {
	databasePaths,
	deleteBlobPaths,
	deleteBlobAndWait,
	deleteBlobsInObject,
	findBlobsInObject,
	getBlobPathsForDatabaseName,
	getRootBlobPathsForDB,
} from './blob.ts';
import { removeStorageReclamation } from '../server/storageReclamation.ts';
import { commonValidators, schemaRegex } from '../validation/common_validators.ts';
import { CUSTOM_INDEXES } from './indexes/customIndexes.ts';
import { planeFilePathFor, planeStalePathFor } from './indexes/hnswPlaneBinding.ts';
import { OpenDBIObject } from '../utility/lmdb/OpenDBIObject.ts';
import {
	getRegistryStatus,
	RocksDatabase,
	supportedCompression,
	Transaction as RocksTransaction,
	type RocksDatabaseOptions,
} from '@harperfast/rocksdb-js';
import { PrimaryRocksDatabase } from './PrimaryRocksDatabase.ts';
import { markShardingConversion } from './shardingCompleteness.ts';
import {
	databaseCommitsSuspended,
	getDatabaseCommitDrainTimeoutMilliseconds,
	permanentlySuspendDatabaseCommits,
	settleCommitsStagedBefore,
	suspendDatabaseCommits,
} from './DatabaseTransaction.ts';
import { adoptIndexDescriptor, indexHandleSuperseded, publishClearedBuild } from './indexHandoff.ts';
import { derivedIndexRunnerLockKey, requireDerivedIndexRebuild } from './derivedIndexRuntime.ts';
import { DERIVED_INDEX_CURSOR_KEY } from './indexes/hnswDerivedIndex.ts';
import { replayLogs } from './replayLogs.ts';
import {
	assertFullTextActivationSupported,
	permanentlySuspendDerivedIndexActivation,
	refreshDerivedIndexes,
	retireFullTextIndexes,
	suspendDerivedIndexActivation,
} from './derivedIndexes.ts';
import {
	acquireFullTextRetirementFence,
	fullTextClearInProgress,
	fullTextRetirementInProgress,
	waitForFullTextClear,
} from './derivedIndexRegistry.ts';
import { RocksIndexStore } from './RocksIndexStore.ts';
import {
	availableMemory,
	resolveRecordCacheSize,
	resolveRocksArenaBlockSize,
	resolveRocksMemoryConfig,
	resolveVerificationTableEntries,
} from '../utility/rocksMemoryConfig.ts';
import { plannedTableThreadCount } from '../server/threads/workerPools.ts';
import { isProcessRunning } from '../utility/processManagement/processManagement.ts';
import {
	compileFullTextDefinitions,
	compileFullTextFields,
	persistedFullTextIndexNames,
	reconcileFullTextIndexGenerations,
	type FullTextDefinition,
	type FullTextIndexGenerations,
} from './fullTextSchema.ts';
import { type AttributeDeprecation, projectAttributesToProperties } from './jsonSchemaTypes.ts';
import {
	definitionsEqual,
	mergePeerFullTextDefinitions,
	mergePeerFullTextFields,
	readPersistedFullTextDefinitions,
	readPersistedFullTextFields,
	retainFullTextDefinitions,
	serializeFullTextState,
} from './fullTextSchemaLifecycle.ts';
import { assertDerivedFieldOwnership } from './models/embedHook.ts';
import {
	abandonDatabaseDrop,
	beginDatabaseDrop,
	cancelDatabaseDrop,
	checkRestoreState,
	completeDatabaseDrop,
	databaseDropMarkerPresent,
	scanBlockedDatabaseDrops,
	scanBlockedRestores,
	withRestoreExclusion,
	RESTORE_META_DIR,
	type BlockedRestoreState,
	type DatabaseDropLock,
} from '../dataLayer/restoreMarker.ts';
import { readRestoreReceipt } from '../dataLayer/restoreReceipt.ts';
import {
	claimDatabaseDropPreparations,
	databaseDropPrepared,
	databaseDropPreparedWithin,
	releaseDatabaseDropPreparations,
	trackDatabaseDropPreparationTask,
} from './databaseDropPreparation.ts';
import { analyticsReplicates } from './analytics/metadata.ts';

function createOpenDBIObject(dupSort = false, isPrimary = false) {
	return new OpenDBIObject(dupSort, isPrimary);
}
// lmdb allocates a 16 MB native buffer per thread on load, so it is loaded only when an LMDB store is opened
function openLmdb(options: Parameters<typeof import('lmdb').open>[0]): RootDatabase {
	const environment = (loadNativePackage('lmdb') as typeof import('lmdb')).open(options);
	// lmdb resolves a root's close() before the native close while reads are in flight on an environment that has
	// not written; its close callback runs only once the environment is closed
	const close = environment.close as (callback: () => void) => Promise<void> | undefined;
	let closed: Promise<void> | undefined;
	environment.close = function () {
		if (closed) return closed;
		const attempt = (closed = new Promise<void>((resolve, reject) => {
			try {
				close.call(this, resolve)?.catch(reject);
			} catch (error) {
				reject(error);
			}
		}));
		attempt.catch(() => {
			if (closed === attempt) closed = undefined;
		});
		return attempt;
	};
	return environment;
}
// The __dbis__ metadata DBI is non-versioned (OpenDBIObject useVersions=false); only versioned
// primary stores carry the per-record metadata prefix. lmdb/rocksdb don't forward `useVersions` to
// the encoder, so mark the live encoder explicitly — its encode hook uses this to write __dbis__
// records plainly and never consume in-flight metadata staged for a primary write (harper#1307).
function markInternalDbiNonVersioned(dbisDb: any): any {
	if (dbisDb?.encoder) dbisDb.encoder.useVersions = false;
	return dbisDb;
}
const logger = forComponent('storage');

const DEFAULT_DATABASE_NAME = 'data';
const DEFINED_TABLES = Symbol('defined-tables');
const CATALOG_RELATIONSHIP = Symbol('catalog-relationship');
const DEFAULT_COMPRESSION_THRESHOLD = (envGet(CONFIG_PARAMS.STORAGE_PAGESIZE) || 4096) - 60; // larger than this requires multiple pages
try {
	initSync();
} catch {
	/* tolerate ESM cycle TDZ; bin entry will re-call later */
}

type RelationshipTarget = { database: string; table: string };
type PersistedRelationship = {
	name: string;
	type: string;
	elements?: { type: string };
	relationship: { from?: string; to?: string; filterMissing?: boolean };
	target: RelationshipTarget;
	deprecated?: AttributeDeprecation;
};

type RelationshipHydration = {
	table: any;
	databaseName: string;
	tableName: string;
	definitions: unknown[];
};

let relationshipsToHydrate: RelationshipHydration[] = [];
const reportedRelationshipErrors = new Set<string>();
// an interrupted create is reported once per table and thread, not on every rescan
const reportedIncompleteCatalogs = new Set<string>();

function normalizeRelationships(attributes: any[]): PersistedRelationship[] {
	const relationships: PersistedRelationship[] = [];
	for (const attribute of attributes) {
		const target = attribute.relationshipReference;
		if (!attribute.relationship || !target) continue;
		const relationship: PersistedRelationship['relationship'] = {};
		if (typeof attribute.relationship.from === 'string') relationship.from = attribute.relationship.from;
		if (typeof attribute.relationship.to === 'string') relationship.to = attribute.relationship.to;
		// the GraphQL parser hands every directive argument over as a string, and the resolver reads
		// filterMissing for truthiness, so persist what the resolver would see rather than the literal
		if (attribute.relationship.filterMissing !== undefined)
			relationship.filterMissing = Boolean(attribute.relationship.filterMissing);
		if (!relationship.from && !relationship.to) continue;
		const definition: PersistedRelationship = {
			name: attribute.name,
			type: attribute.type,
			relationship,
			target: { database: target.database, table: target.table },
		};
		if (attribute.type === 'array') definition.elements = { type: attribute.elements?.type };
		if (attribute.deprecated) definition.deprecated = attribute.deprecated;
		relationships.push(definition);
	}
	return relationships;
}

function relationshipEquals(left: any, right: any): boolean {
	return (
		left?.name === right?.name &&
		left?.type === right?.type &&
		left?.elements?.type === right?.elements?.type &&
		left?.relationship?.from === right?.relationship?.from &&
		left?.relationship?.to === right?.relationship?.to &&
		left?.relationship?.filterMissing === right?.relationship?.filterMissing &&
		left?.target?.database === right?.target?.database &&
		left?.target?.table === right?.target?.table &&
		JSON.stringify(left?.deprecated) === JSON.stringify(right?.deprecated)
	);
}

function relationshipListsEqual(left: any, right: PersistedRelationship[]): boolean {
	if (!Array.isArray(left) || left.length !== right.length) return false;
	for (let index = 0; index < right.length; index++) if (!relationshipEquals(left[index], right[index])) return false;
	return true;
}
/**
 * The RocksDB block/blob codec for every column family this process opens (`storage.rocks.compression`),
 * or `undefined` to leave rocksdb-js on its own default (lz4 wherever the native build has it).
 *
 * Resolved on the first open and then frozen, deliberately. RocksDB fixes a column family's codec
 * for as long as it is open and rejects a reopen that disagrees, and Harper's worker threads share
 * one process-wide column-family registry — so every open, in every thread, has to resolve the same
 * value. Re-reading config per open does not guarantee that: on a fresh install the system families
 * are created by `mountHdb()` before the config file exists, so the main thread would resolve
 * nothing and the workers would resolve the configured codec, after which `__dbis__` cannot be
 * reopened and Harper fails with "The system database failed to load". The installer stages this
 * value before `mountHdb()` (see utility/install/installer.ts) so that first open already sees it.
 *
 * Unset is NOT "use the build default" for a family that already exists — see toRocksCompression.
 */
let resolvedRocksCompression: string | undefined;
let rocksCompressionResolved = false;

export function getRocksCompression(): string | undefined {
	if (!rocksCompressionResolved) {
		resolvedRocksCompression = readDatabaseCodec();
		rocksCompressionResolved = true;
	}
	return resolvedRocksCompression;
}

/**
 * Test-only: un-freezes the resolved codec. Production code never calls this — the freeze is the
 * invariant (see getRocksCompression above) — but a test process runs many unrelated test files in
 * one process, so whichever file happens to open a RocksDatabase first freezes this for everyone
 * after it. Tests that need to exercise config changes call this to get back to the unresolved state.
 */
export function resetRocksCompression(): void {
	resolvedRocksCompression = undefined;
	rocksCompressionResolved = false;
}

/**
 * The codec every column family in this process opens under.
 *
 * Compression is a deployment setting, not a per-table one. RocksDB opens all of a database's
 * column families in one call, so the codec has to be decided before the first open — which is
 * before Harper has read any table's metadata (that catalog is itself one of the families being
 * opened). Resolving one codec from configuration and applying it to every family is what makes
 * that possible; it is passed with `compressionForAllColumnFamilies` so families this process
 * never names individually adopt it too, which is what lets a database created before the codec
 * existed start compressing.
 *
 * `storage.rocks.compression` names a codec outright. Otherwise `storage.compression` (default
 * true) decides enabled-or-not and the build default fills in the algorithm. Per-table metadata
 * still records the LMDB-era boolean, but no longer selects: a table persisted as disabled inside
 * a deployment that enables compression would need its own codec, and it cannot have one.
 */
function readDatabaseCodec(): string | undefined {
	const explicit = readRocksCompressionConfig();
	if (explicit) return explicit;
	return toRocksCompression(getDefaultCompression()) as string | undefined;
}

function readRocksCompressionConfig(): string | undefined {
	const configured = envGet(CONFIG_PARAMS.STORAGE_ROCKS_COMPRESSION);
	if (configured === undefined || configured === null || configured === '') return undefined;
	const requested = String(configured).trim().toLowerCase();
	if (!requested) return undefined;
	// Rejected here rather than at the open: an unsupported name throws inside RocksDatabase.open,
	// which surfaces as the system database failing to load partway through startup.
	if (!supportedCompression.includes(requested)) {
		throw new Error(
			`storage.rocks.compression="${requested}" is not available in this build of @harperfast/rocksdb-js. Supported: ${supportedCompression.join(', ')}`
		);
	}
	return requested;
}

// I don't know if this is the best place for this, but somewhere we need to specify which tables
// replicate by default:
export const NON_REPLICATING_SYSTEM_TABLES = [
	'hdb_temp',
	'hdb_certificate',
	'hdb_raw_analytics',
	'hdb_model_calls',
	'hdb_session_will',
	'hdb_job',
	'hdb_info',
	'mcp_session',
];

export type Table = ReturnType<typeof makeTable> & {
	indexingOperation?: any;
	origin?: string;
	schemaVersion?: number;
};
export interface Tables {
	[tableName: string]: Table;
	[DEFINED_TABLES]?: Set<string>;
}
export interface Databases {
	[databaseName: string]: Tables;
}

// note: technically `Database` is either a `LMDBStore` or a `CachingStore`
interface LMDBDatabase extends Database {
	customIndex?: any;
	isIndexing?: boolean;
	indexNulls?: boolean;
}
interface LMDBRootDatabase extends RootDatabase {
	auditStore?: LMDBRootDatabase;
	databaseName?: string;
	dbisDb?: LMDBDatabase;
	isLegacy?: boolean;
	path?: string;
	status?: 'open' | 'closed';
	store: any;
	retryRisk?: number;
	flushed: Promise<boolean>;
	rootStore?: LMDBRootDatabase;
}

interface RocksDatabaseEx extends RocksDatabase {
	customIndex?: any;
	env: Record<string, any>;
	isLegacy?: boolean;
	isIndexing?: boolean;
	indexNulls?: boolean;
	getEntry?: (id: string | number | (string | number)[] | Buffer, options?: any) => { value: any };
}

interface RocksRootDatabase extends RocksDatabaseEx {
	auditStore?: RocksDatabaseEx;
	databaseName?: string;
	dbisDb?: RocksDatabaseEx;
	store: any;
	retryRisk?: number;
	flushed: Promise<boolean>;
	rootStore?: RocksRootDatabase;
}

export type RootDatabaseKind = LMDBRootDatabase | RocksRootDatabase;

export type DatabaseWatcherEventMap = {
	updateTable: [table: Table, originIsNotCluster?: boolean];
	dropTable: [tableName: string, databaseName: string];
	dropDatabase: [databaseName: string];
};

export const databaseEventsEmitter = new EventEmitter<DatabaseWatcherEventMap>();

export const tables: Tables = Object.create(null);
export const databases: Databases = Object.create(null);

/**
 * Codec used to honor an "enabled, unspecified" compression setting, or `undefined` where the
 * native build cannot provide it (in which case the request degrades to the build default rather
 * than throwing).
 */
const DEFAULT_ENABLED_CODEC = supportedCompression.includes('lz4') ? 'lz4' : undefined;

/**
 * Map a persisted (LMDB-era) compression value to what rocksdb-js accepts. Table metadata carries
 * values where a defined falsy value (false, '') means compression was explicitly disabled, and
 * `true` / `{ threshold, ... }` mean enabled with defaults — `storage.compression` defaults to
 * `true` (defaultConfig.yaml), so essentially every pre-existing table asked for compression.
 *
 * "Enabled" resolves to an explicit codec rather than to unset. Unset is not equivalent: RocksDB
 * persists the codec per column family and a reopen that requests nothing inherits what the family
 * already has, applying the build default only when the family does not yet exist. Leaving these
 * unset therefore silently ignores the operator's request on every database created before the
 * native build carried codecs — it keeps writing uncompressed forever, while a brand-new database
 * gets lz4. Naming the codec makes the setting mean the same thing in both cases.
 *
 * This governs newly written files; existing SSTs keep their codec until write traffic rewrites
 * them (`db.compact()` will not — see getRocksCompression above).
 */
export function toRocksCompression(compression: unknown): unknown {
	if (compression === undefined) return undefined;
	if (!compression) return 'none';
	// An object carrying an explicit `algorithm` is already a rocksdb-js request; anything else
	// (`true`, or an LMDB descriptor like { startingOffset, threshold }) is "enabled, unspecified".
	if (compression === true || (typeof compression === 'object' && !(compression as { algorithm?: unknown }).algorithm))
		return DEFAULT_ENABLED_CODEC;
	return compression;
}

let verificationTableSized = false;

/**
 * rocksdb-js's verification table is one per process, and once it has been used it refuses any size,
 * even the one it has. Main uses its databases before it starts a worker, so main sizes the table on its
 * first open and no worker does. It is a call of its own because a rejected call can skip the other
 * settings it carries.
 */
function sizeVerificationTable(): void {
	if (verificationTableSized || !isMainThread) return;
	if (envGet(CONFIG_PARAMS.STORAGE_CACHING) === false) {
		verificationTableSized = true;
		return;
	}
	const verificationTableEntries = resolveVerificationTableEntries({
		recordCacheSize: resolveRecordCacheSize(envGet(CONFIG_PARAMS.STORAGE_RECORDCACHESIZE)),
		threadCount: plannedTableThreadCount(),
		availableMemory: availableMemory(),
	});
	try {
		RocksDatabase.config({ verificationTableEntries });
		logger.trace(`Verification table sized to ${verificationTableEntries} entries`);
	} catch (error) {
		// something else in this process used the table before Harper's first open
		if (!/Verification table size cannot be changed/.test((error as Error)?.message)) throw error;
		logger.warn(`Verification table keeps its size instead of ${verificationTableEntries} entries:`, error);
	}
	verificationTableSized = true;
}

export function openRocksDatabase(path: string, options: RocksDatabaseOptions & { dupSort?: boolean }) {
	options.disableWAL ??= true;
	sizeVerificationTable();
	const legacyOptions = options as { compression?: unknown };
	// A configured codec applies to every column family, overriding whatever per-table metadata
	// carries — that metadata records the LMDB-era boolean, so without this there is no way to
	// select a RocksDB codec for a deployment.
	// One codec for every column family, and applied to every family this open touches — not just
	// the one being named. RocksDB opens them all at once and a family's codec cannot change while
	// it is open, so a family this process never names individually would otherwise stay on
	// whatever it was created with, forever.
	const databaseCodec = getRocksCompression();
	legacyOptions.compression = databaseCodec;
	if (databaseCodec) (options as { compressionForAllColumnFamilies?: boolean }).compressionForAllColumnFamilies = true;
	// Apply read-only mode if enabled
	if (isReadOnlyMode()) {
		options.readOnly = true;
	}
	// Read RocksDB memory config lazily so env/CLI overrides applied after module load are
	// respected. The block cache falls back to 25% of constrained (cgroup) memory when not
	// configured; the WriteBufferManager defaults to 1/3 of the block cache size (set its size
	// to 0 to disable). See resolveRocksMemoryConfig for the defaulting rules.
	//
	// Note: writeBufferManagerCostToCache and writeBufferManagerAllowStall are fixed at WBM
	// creation time inside rocksdb-js (the underlying RocksDB API doesn't support changing
	// costToCache on a live manager, and allowStall is only re-applied when explicitly changed).
	// In practice that's fine — these come from process-level config that doesn't change.
	// An explicit writeBufferManagerFlushPolicy takes effect on the live manager, but rocksdb-js keeps
	// it for the life of the process: removing the key restores the automatic policy only on restart.
	RocksDatabase.config({
		...resolveRocksMemoryConfig({
			configuredBlockCacheSize: envGet(CONFIG_PARAMS.STORAGE_ROCKS_BLOCKCACHESIZE),
			configuredWriteBufferManagerSize: envGet(CONFIG_PARAMS.STORAGE_ROCKS_WRITEBUFFERMANAGERSIZE),
			configuredCostToCache: envGet(CONFIG_PARAMS.STORAGE_ROCKS_WRITEBUFFERMANAGERCOSTTOCACHE),
			configuredAllowStall: envGet(CONFIG_PARAMS.STORAGE_ROCKS_WRITEBUFFERMANAGERALLOWSTALL),
			configuredFlushPolicy: envGet(CONFIG_PARAMS.STORAGE_ROCKS_WRITEBUFFERMANAGERFLUSHPOLICY),
			availableMemory: availableMemory(),
		}),
		transactionLogAbortMarkers: latchAbortMarkers(envGet(CONFIG_PARAMS.STORAGE_ROCKS_TRANSACTIONLOGABORTMARKERS)),
		transactionLogWriteIntents: latchWriteIntents(envGet(CONFIG_PARAMS.STORAGE_ROCKS_TRANSACTIONLOGWRITEINTENTS)),
	});
	const arenaBlockSize = resolveRocksArenaBlockSize(envGet(CONFIG_PARAMS.STORAGE_ROCKS_ARENABLOCKSIZE));
	if (arenaBlockSize !== undefined) (options as { arenaBlockSize?: number }).arenaBlockSize = arenaBlockSize;
	if (!existsSync(path)) {
		// Don't create directories in read-only mode
		if (isReadOnlyMode()) {
			throw new Error(`Database cannot be created in read-only mode: ${path}`);
		}
		mkdirSync(path, { recursive: true });
	}
	let db: RocksRootDatabase;
	if (options.dupSort) {
		db = new RocksIndexStore(path, options).open() as any;
	} else {
		db = new PrimaryRocksDatabase(path, options).open() as unknown as RocksRootDatabase;
		// the RocksDB put and remove return promises, which masks thrown errors in non-awaiting calls to put/remove,
		// making them unsafe to replace LMDB methods, which will synchronously throw errors if there is a problem.
		// The versioned remove is necessarily async and its callers must await or otherwise track its promise.
		db.put = db.putSync as any;
		db.remove = ((id: any, removeOptions?: any) =>
			typeof removeOptions === 'number'
				? (db as unknown as PrimaryRocksDatabase).removeIfVersion(id, removeOptions)
				: db.removeSync(id, removeOptions)) as any;
		(db.encoder as any).name = options.name;
	}
	db.env = {};
	return db;
}

const lmdbDatabaseEnvs = new Map<string, LMDBRootDatabase>();
const rocksdbDatabaseEnvs = new Map<string, RocksRootDatabase>();
export type StorageEngine = 'rocksdb' | 'lmdb';
/** Drops an LMDB root whose file has been moved away, so nothing reports or reuses it; its env stays open until exit. */
export function forgetMovedLmdbRoot(path: string): void {
	lmdbDatabaseEnvs.delete(path);
}
/**
 * The engines of the roots this thread has open for a database. Read from the opened roots, not
 * `storage.engine`: that setting picks the engine of a root created from now on, and an existing
 * `.mdb` root opens as LMDB whatever it says. A root with no tables yet still counts, since a later
 * `create_table` in it lands on its engine. `databaseName` on a root names only the first database
 * that loaded it, so an alias of a shared root is found through `databaseUsesRootStore`.
 */
export function databaseStorageEngines(databaseName: string): Set<StorageEngine> {
	const engines = new Set<StorageEngine>();
	const owns = (root: RootDatabaseKind) =>
		root.status !== 'closed' && (root.databaseName === databaseName || databaseUsesRootStore(databaseName, root));
	for (const root of lmdbDatabaseEnvs.values()) if (owns(root)) engines.add('lmdb');
	for (const root of rocksdbDatabaseEnvs.values()) if (owns(root)) engines.add('rocksdb');
	return engines;
}
/**
 * The column-family wrappers this thread opened for each RocksDB root, by path, so a close reaches one
 * the table graph no longer points at. Held weakly, so an unreachable wrapper is still released when it
 * is collected. By path, not root object, so a wrapper whose close failed is still found after the root
 * is discarded.
 */
type OwnedStores = { deref(): any }[] & { compactAt?: number };
const ownedRocksStores = new Map<string, OwnedStores>();

/** Records the wrappers opened for a root; `retain` marks one whose close failed, which a weak record would lose. */
type StoreOwner = { push(store: any): unknown; retain?(store: any): void };

function ownedStoresFor(rootStore: any): StoreOwner | undefined {
	if (!(rootStore instanceof RocksDatabase)) return undefined;
	return {
		push: (store) => adoptOwnedStore(rootStore.path, store),
		retain: (store) => retainUnclosedStore(rootStore.path, store),
	};
}

function adoptOwnedStore(path: string, store: any): void {
	let owned = ownedRocksStores.get(path);
	if (!owned) ownedRocksStores.set(path, (owned = []));
	owned.push(new WeakRef(store));
	// collected and closed wrappers leave dead entries; compacting only once the list has doubled since
	// the last compaction keeps the scans amortized
	if (owned.length >= (owned.compactAt ?? 64)) {
		let kept = 0;
		for (const ref of owned) {
			const store = ref.deref();
			if (store && store.status !== 'closed') owned[kept++] = ref;
		}
		owned.length = kept;
		owned.compactAt = Math.max(64, kept * 2);
	}
}

/** Held strongly: a wrapper whose close failed may not release its handle when it is collected. */
function retainUnclosedStore(path: string, store: any): void {
	let owned: OwnedStores | undefined = ownedRocksStores.get(path);
	if (!owned) ownedRocksStores.set(path, (owned = []));
	owned.push({ deref: () => store });
}

// a draining wrapper is in neither `ownedRocksStores` nor closed, so a check of that map alone would miss it
const drainingOwnedStores = new Map<string, number>();

async function closeOwnedStores(path: string, close: (store: any) => Promise<boolean>): Promise<void> {
	const failed: any[] = [];
	let owned: OwnedStores | undefined;
	countClosing(drainingOwnedStores, [path]);
	try {
		// a declaration during an await below starts a fresh list, which the next pass drains
		while ((owned = ownedRocksStores.get(path))) {
			ownedRocksStores.delete(path);
			for (const ref of owned) {
				const store = ref.deref();
				if (store && !(await close(store))) failed.push(store);
			}
		}
	} finally {
		for (const store of failed) retainUnclosedStore(path, store);
		uncountClosing(drainingOwnedStores, [path]);
	}
}
type IncompleteDatabaseClose = {
	databaseNames: Set<string>;
	rootPaths: string[];
	rootStores: Set<any>;
	retry: () => Promise<void>;
	task?: Promise<void>;
};
const incompleteDatabaseCloses = new Map<string, IncompleteDatabaseClose>();
// counted per `closeDatabaseGraph` call, so the first of two overlapping closes to finish does not lift the other's
const closingDatabaseRoots = new Map<string, number>();
const closingDatabaseNames = new Map<string, number>();

function databaseRootClosing(rootPath: string): boolean {
	return closingDatabaseRoots.size > 0 && closingDatabaseRoots.has(resolve(rootPath));
}
// an alias's computed path is not its root's, so a name awaiting incomplete-close recovery is refused by name
function incompleteCloseNamed(databaseName: string): boolean {
	return incompleteDatabaseCloses.size > 0 && incompleteDatabaseClosePaths(databaseName).length > 0;
}

function countClosing(counts: Map<string, number>, keys: Iterable<string>): void {
	for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
}
function uncountClosing(counts: Map<string, number>, keys: Iterable<string>): void {
	for (const key of keys) {
		const remaining = counts.get(key) - 1;
		if (remaining > 0) counts.set(key, remaining);
		else counts.delete(key);
	}
}

const residencyBlockedRoots = new Map<string, string>();
const residencyBlockedDatabases = new Map<string, string>();

export function databaseResidencyBlockReason(databaseName: string): string | undefined {
	return residencyBlockedDatabases.get(databaseName);
}

export function assertDatabaseResidencyAvailable(databaseName: string): void {
	const reason = databaseResidencyBlockReason(databaseName);
	if (reason) throw new DatabaseClosingError(databaseName, false, reason);
}

function residencyQuarantineState(databaseName: string): Uint8Array {
	return new Uint8Array(
		getResidencyMapTable().auditStore.getUserSharedBuffer(['residency-quarantine', databaseName], new ArrayBuffer(4100))
	);
}

function quarantineResidencyDatabase(databaseName: string, dbTables: Tables, reason: string): void {
	residencyBlockedDatabases.set(databaseName, reason);
	const roots = new Set<any>();
	for (const Table of Object.values(dbTables)) {
		const root = Table.primaryStore?.rootStore;
		if (root) {
			roots.add(root);
			residencyBlockedRoots.set(resolve(root.path), reason);
		}
	}
	permanentlySuspendDatabaseCommits(roots);
	for (const root of roots) {
		permanentlySuspendDerivedIndexActivation(root);
		void root.auditStore
			?.stopAuditCleanup?.()
			.catch((error) => logger.error('Error stopping quarantined audit cleanup', error));
	}
	for (const Table of Object.values(dbTables))
		void Table.closeMaintenance?.().catch((error) =>
			logger.error('Error stopping quarantined table maintenance', error)
		);
}

const residencyRootsToValidate = new Set<string>();

function validateResidencyRecovery(): void {
	for (const [databaseName, dbTables] of Object.entries(databases)) {
		const declarations = Object.values(dbTables).filter((Table) => Table.residency);
		for (const Table of Object.values(dbTables))
			if (Table.primaryStore?.rootStore)
				registerResidencyRoot(databaseName, Table.primaryStore.rootStore, declarations.length > 0);
		if (!declarations.length) continue;
		const state = residencyQuarantineState(databaseName);
		const length = new Int32Array(state.buffer, state.byteOffset, 1);
		const size = Atomics.load(length, 0);
		let reason =
			databaseResidencyBlockReason(databaseName) ??
			(size > 0 ? Buffer.from(state.subarray(4, 4 + size)).toString() : undefined);
		if (!reason && isMainThread && residencyRootsToValidate.has(databaseName)) {
			try {
				for (const Table of declarations) {
					const unsupported = unsupportedResidencyPolicy(Table.residency, `${databaseName}.${Table.tableName}`);
					if (unsupported) throw new ResidencyConfigurationError(unsupported, 503);
					assertResidencyEngine(databaseName, Table.primaryStore.rootStore);
				}
				for (const Table of declarations) getResidencyMap(databaseName, Table.residency.slots, true);
			} catch (error) {
				if (!(error instanceof ResidencyConfigurationError) || databaseName === 'system') throw error;
				reason = error.message;
				const bytes = Buffer.from(reason);
				const size = Math.min(bytes.length, state.length - 4);
				state.set(bytes.subarray(0, size), 4);
				Atomics.store(length, 0, size);
			}
		}
		if (reason) quarantineResidencyDatabase(databaseName, dbTables, reason);
	}
	residencyRootsToValidate.clear();
}

function databaseRootUnavailable(rootPath: string): boolean {
	return (
		databaseDropPrepared(rootPath) ||
		(residencyBlockedRoots.size > 0 && residencyBlockedRoots.has(resolve(rootPath))) ||
		(incompleteDatabaseCloses.size > 0 && incompleteDatabaseCloses.has(resolve(rootPath))) ||
		databaseRootClosing(rootPath)
	);
}

// set the following in both global and exports
_assignPackageExport('databases', databases);
_assignPackageExport('tables', tables);

const NEXT_TABLE_ID = Symbol.for('next-table-id');
const warnedFullTextStates = new Map<string, string>();
// Restore every field used by `commonChanged`, plus `indexed` and `indexNulls`,
// from the durable descriptor. In particular, preserve `indexNulls: false` so
// an index that excludes nulls is not reopened as though it contains them.
const PEER_REDEFINABLE_FIELDS = [
	'type',
	'indexed',
	'indexNulls',
	'nullable',
	'enumerable',
	'version',
	'elements',
	'properties',
	'computed',
	'computedFromExpression',
	'computedFromHash',
	'embed',
	'decide',
];
// `indexNulls` is derived from the durable descriptor, never sent by a peer, so naming it in the
// discard warn would blame the peer for a field it did not write.
const PEER_DECLARABLE_FIELDS = PEER_REDEFINABLE_FIELDS.filter((field) => field !== 'indexNulls');
// Declared fields that change no index structure, so a difference rewrites the row without a rebuild.
const DECLARED_METADATA_FIELDS = [
	'assignCreatedTime',
	'assignUpdatedTime',
	'expiresAt',
	'hidden',
	'description',
	'enum',
	'authorizedRoles',
	'deprecated',
];
// A declared primary key keeps its own fields on the table's settings row.
const PRIMARY_KEY_DECLARED_FIELDS = ['nullable', ...DECLARED_METADATA_FIELDS];
// What an index build owns on a catalog row; the rest of the row is the declaration's.
const INDEX_BUILD_FIELDS = [
	'indexingPID',
	'restartNumber',
	'indexingIncarnation',
	'indexingBuildId',
	'indexingFailed',
	'lastIndexedKey',
	'checkpointCertified',
	'checkpointAlgorithm',
];

function fieldsDiffer(descriptor: any, attribute: any, fields: readonly string[]): boolean {
	return fields.some(
		(field) =>
			descriptor?.[field] !== attribute[field] &&
			JSON.stringify(descriptor?.[field]) !== JSON.stringify(attribute[field])
	);
}

function copyFields(target: any, source: any, fields: readonly string[]) {
	for (const field of fields) {
		if (source[field] === undefined) delete target[field];
		else target[field] = source[field];
	}
}

// A cluster-origin caller's list can predate a declaration another thread has already committed, so on
// that path the descriptor — not the caller — decides what the attribute is, in both directions.
function applyDurableDeclaration(attribute: any, descriptor: any) {
	for (const field of PEER_REDEFINABLE_FIELDS) {
		if (field in descriptor) attribute[field] = descriptor[field];
		else delete attribute[field];
	}
	copyFields(attribute, descriptor, DECLARED_METADATA_FIELDS);
}

function persistedFullTextIndexGenerations(
	value: unknown,
	definitions: readonly FullTextDefinition[]
): FullTextIndexGenerations {
	const persisted =
		value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
	const generations: FullTextIndexGenerations = Object.create(null);
	for (const { name } of definitions) {
		const generation = persisted[name];
		if (typeof generation === 'string' && generation.length > 0) generations[name] = generation;
	}
	return generations;
}

function createFullTextIndexGeneration(): string {
	return randomBytes(16).toString('hex');
}

/**
 * True when a descriptor claims an index build no live operation in this process can own. The PID and
 * worker generation cannot answer that alone: a container reuses PID 1 and starts the in-memory
 * generation back at 1 while the persisted one is higher. A descriptor with no incarnation was written
 * before the field existed, so it belongs to an earlier process; a thread started without one of its
 * own cannot judge, and falls back rather than declaring a live build dead.
 */
function isAbandonedIndexBuild(descriptor: any, currentRestartGeneration: number): boolean {
	if (!descriptor) return false;
	if (descriptor.indexingPID && descriptor.indexingPID !== process.pid) return true;
	if (descriptor.restartNumber < currentRestartGeneration) return true;
	const incarnation = manageThreads.processIncarnation;
	return !!descriptor.indexingPID && incarnation != null && descriptor.indexingIncarnation !== incarnation;
}
// How many times the schema load will try to finish a tombstoned drop before
// giving up for the rest of this process's lifetime. A drop that fails once
// almost always fails identically forever - the usual cause is a RocksDB
// environment that latched a background error and now rejects every write it
// receives - and the schema load re-runs on every resetDatabases(), so an
// unbounded retry turns one broken table into a per-reload log flood in every
// worker thread.
const MAX_INTERRUPTED_DROP_ATTEMPTS = 3;
const GENERATION_ROW_PREFIX = '/generation/';
const GENERATION_ROW_END = '/generation0';
type GenerationRow = {
	table: string;
	generation: string;
	phase: 'creating' | 'retired';
	stores?: string[];
	creatingStores?: string[];
	primaryStore?: string;
	blobSweepFailures?: number;
};
export function storeNameFor(catalogKey: string, generation: string | undefined): string {
	return generation ? `${catalogKey}@${generation}` : catalogKey;
}
function generationRowKey(generation: string): string {
	return GENERATION_ROW_PREFIX + generation;
}
const dropsInProgress = new Map<string, number>();
/**
 * A rescan that meets the tombstone of a drop in flight only unloads the table; completing it is the
 * dropper's job. Keyed by dropGeneration (carried by the drop broadcast): database names alias one
 * directory and a table name recurs across generations, so neither identifies the drop.
 */
export function markDropInProgress(dropGeneration: string): () => void {
	dropsInProgress.set(dropGeneration, (dropsInProgress.get(dropGeneration) ?? 0) + 1);
	return () => {
		const remaining = (dropsInProgress.get(dropGeneration) ?? 1) - 1;
		if (remaining > 0) dropsInProgress.set(dropGeneration, remaining);
		else dropsInProgress.delete(dropGeneration);
	};
}
/**
 * Written before any family is retired. A row already present keeps every name it has: a redundant
 * concurrent drop reaches here after the first removed the catalog rows and must not narrow the list.
 */
export function recordRetiredGeneration(
	attributesDbi,
	tableName: string,
	generation: string,
	stores: string[],
	primaryStore?: string
): string[] {
	const key = generationRowKey(generation);
	const existing: GenerationRow | undefined = attributesDbi.getSync(key);
	const merged = [...new Set([...(existing?.stores ?? []), ...stores])];
	primaryStore ??= existing?.primaryStore;
	if (
		existing?.phase === 'retired' &&
		merged.length === existing.stores?.length &&
		primaryStore === existing.primaryStore
	)
		return merged;
	attributesDbi.putSync(key, {
		...existing,
		table: tableName,
		generation,
		phase: 'retired',
		stores: merged,
		primaryStore,
	});
	return merged;
}
const DROPPED_ROW_PREFIX = '/dropped/';
const DROPPED_ROW_END = '/dropped0';
const LIFECYCLE_STEP = 0.001;
export interface TableDropMarker {
	table: string;
	droppedTime: number;
	tableId?: number;
}
/**
 * The record-version clock, floored strictly above `after`: a stamp synthesized here for a fact that
 * follows another (a recreate after a known drop, a drop of a generation stamped by a faster peer clock)
 * must order after it even when this node's clock has not caught up.
 */
export function tableLifecycleTime(after?: number): number {
	const now = getNextMonotonicTime();
	return Number.isFinite(after) && now <= after ? after + LIFECYCLE_STEP : now;
}
/** Test-only: the node simulates a build that predates the stamps, which stored no `createdTime` or `droppedTime`. */
export const OMIT_LIFECYCLE_STAMPS_FOR_TEST = process.env.HARPER_TEST_OMIT_TABLE_LIFECYCLE === '1';
export function isDeadGeneration(createdTime: number | undefined, droppedTime: number): boolean {
	return (Number.isFinite(createdTime) ? createdTime : 0) < droppedTime;
}
function droppedRowKey(tableName: string): string {
	return DROPPED_ROW_PREFIX + tableName;
}
/**
 * A table with no stamp was created by a build that stored none, so before the first load on a build that stamps.
 * That load records the bound as `createdBefore`; a table a rolled-back build creates later gets its own at the next.
 */
function boundPreStampCreations(rootStore: RootDatabaseKind, attributesDbi: any, primaryRows: Iterable<any>) {
	if (OMIT_LIFECYCLE_STAMPS_FOR_TEST || isReadOnlyMode()) return;
	const unbounded = (row: any) =>
		row && !row.dropping && !Number.isFinite(row.createdTime) && !Number.isFinite(row.createdBefore);
	const loaded = [];
	for (const row of primaryRows) if (unbounded(row)) loaded.push(row);
	if (loaded.length === 0) return;
	const write = () => {
		const createdBefore = getNextMonotonicTime();
		for (const snapshot of loaded) {
			const row = attributesDbi.getSync(snapshot.key);
			if (!unbounded(row)) {
				// another thread's load bounded it first; keep this snapshot from writing the row back without that bound
				if (Number.isFinite(row?.createdBefore)) snapshot.createdBefore = row.createdBefore;
				continue;
			}
			attributesDbi.putSync(snapshot.key, { ...row, createdBefore });
			// the load may write this snapshot back (a tableId repair)
			snapshot.createdBefore = createdBefore;
		}
	};
	// another thread's load writes the same bound, and the next load retries a skipped or failed one: the bound
	// is never worth failing a load over
	try {
		if (!(rootStore instanceof RocksDatabase)) (rootStore as any).transactionSync(write);
		else if (tryUpdateAttributesLock(rootStore)) {
			try {
				write();
			} finally {
				releaseUpdateAttributesLock(rootStore);
			}
		}
	} catch (error) {
		logger.warn(`Could not record when unstamped tables were created in ${rootStore.path}`, error);
	}
}
export function catalogCreatedBefore(table: {
	dbisDB: any;
	tableName: string;
	primaryKey?: string;
}): number | undefined {
	const createdBefore = primaryCatalogRowFor(table)?.value?.createdBefore;
	return Number.isFinite(createdBefore) ? createdBefore : undefined;
}
function withCatalogWrite<Callback extends () => unknown>(
	rootStore: RootDatabaseKind,
	scopeDescription: string,
	write: Callback & (ReturnType<Callback> extends PromiseLike<unknown> ? never : unknown)
): ReturnType<Callback> {
	return rootStore instanceof RocksDatabase
		? withUpdateAttributesLock(rootStore, scopeDescription, write)
		: (rootStore as any).transactionSync(write);
}
/**
 * Whether a peer's generation of this table, stamped `createdTime` (none from a peer that predates the stamps),
 * is one a drop recorded here retired. An unstamped one is taken to describe a live local generation newer than
 * that drop, so a not-yet-upgraded peer's writes to a recreated table keep flowing through a rolling upgrade.
 */
export function isDroppedPeerGeneration(databaseName: string, tableName: string, createdTime: unknown): boolean {
	const attributesDbi = databases[databaseName] && (definedDatabases.get(databaseName) as any)?.rootStore?.dbisDb;
	if (!attributesDbi) return false;
	const markerTime = attributesDbi.getSync(droppedRowKey(tableName))?.droppedTime;
	// a drop still completing has its time only on the tombstone
	const tombstone = attributesDbi.getSync(tableName + '/');
	const pendingTime = tombstone?.dropping ? tombstone.droppedTime : undefined;
	const droppedTime = Number.isFinite(pendingTime) && !(markerTime >= pendingTime) ? pendingTime : markerTime;
	if (!Number.isFinite(droppedTime)) return false;
	if (typeof createdTime === 'number') return isDeadGeneration(createdTime, droppedTime);
	const local = databases[databaseName][tableName];
	return !local || isDeadGeneration(catalogCreatedTime(local), droppedTime);
}
export function isNodeLocalTable(table: { replicate?: boolean; dbisDB: any; tableName: string; primaryKey?: string }) {
	return replicateIsFalse(primaryCatalogRowFor(table)?.value, table);
}
/**
 * Whether every node of the cluster holds this table's whole history, conservatively: a table not declared
 * node-local whose records reside on every node, in a database `replication.databases` names without a shard
 * restriction (every database when it is unset or `*`). An explicit `replicate: true` in a database left out does not
 * count, since a node receives only the databases it replicates.
 */
export function isClusterReplicatedTable(table: {
	replicate?: boolean;
	dbisDB: any;
	databaseName: string;
	tableName: string;
	primaryKey?: string;
	residesOnSubset?: () => boolean;
}): boolean {
	if (isNodeLocalTable(table) || table.residesOnSubset?.() !== false) return false;
	const configured: any = envGet(CONFIG_PARAMS.REPLICATION_DATABASES);
	if (configured == null || configured === '*') return true;
	return (
		Array.isArray(configured) &&
		configured.some((entry) => entry === table.databaseName || (entry?.name === table.databaseName && !entry.sharded))
	);
}
/**
 * A declared `replicate` is persisted on the primary catalog row, which another thread may have redeclared since this
 * class loaded; only a runtime exclusion (a non-replicating system table) lives on the class alone.
 */
export function replicateIsFalse(
	primaryRow: any,
	table: { replicate?: boolean; databaseName?: string; tableName?: string }
): boolean {
	if (table.databaseName === 'system' && NON_REPLICATING_SYSTEM_TABLES.includes(table.tableName)) return true;
	return typeof primaryRow?.replicate === 'boolean' ? primaryRow.replicate === false : table.replicate === false;
}
function dropMarkerStoreFor(databaseName: string): { rootStore: RootDatabaseKind; attributesDbi: any } | undefined {
	if (!databases[databaseName]) return;
	const rootStore = database({ database: databaseName, table: null });
	const attributesDbi = (rootStore as any)?.dbisDb;
	return attributesDbi ? { rootStore, attributesDbi } : undefined;
}
/**
 * Read-compare-write of the newest drop time, serialized against every other writer: the catalog lock
 * on RocksDB (held by the caller when `exclusive` is false), a write transaction on LMDB. A live
 * tombstone is read again inside that section, so a drop that joined and raised its time cannot be
 * promoted from a copy read earlier. An untimed RocksDB marker records name history only; readers of
 * replicated drop times skip it, and a timed drop overwrites it. Inventing a completion time could
 * postdate a peer's live recreate.
 */
function writeTableDropMarker(
	rootStore: RootDatabaseKind,
	attributesDbi,
	databaseName: string,
	tableName: string,
	droppedTime: number | undefined,
	tableId: number | undefined,
	exclusive: boolean,
	tombstoneKey?: string
): boolean {
	const key = droppedRowKey(tableName);
	const write = () => {
		if (tombstoneKey) {
			const live = attributesDbi.getSync(tombstoneKey);
			if (live?.dropping && Number.isFinite(live.droppedTime) && !(droppedTime >= live.droppedTime)) {
				droppedTime = live.droppedTime;
				tableId = live.tableId ?? tableId;
			}
		}
		if (!Number.isFinite(droppedTime)) {
			if (rootStore instanceof RocksDatabase && tombstoneKey && !attributesDbi.getSync(key))
				attributesDbi.putSync(key, { table: tableName, tableId });
			return false;
		}
		const existing: TableDropMarker | undefined = attributesDbi.getSync(key);
		if (existing && existing.droppedTime >= droppedTime) return false;
		const marker: TableDropMarker = { table: tableName, droppedTime };
		if (tableId != null) marker.tableId = tableId;
		attributesDbi.putSync(key, marker);
		return true;
	};
	const written: boolean =
		exclusive || !(rootStore instanceof RocksDatabase)
			? withCatalogWrite(rootStore, `drop marker for '${databaseName}.${tableName}'`, write)
			: write();
	// Committed by here on both engines; announced outside the caller's lock because listeners re-send
	// schemas, which read this catalog, and to every thread, since each owns its own replication connections.
	if (written) {
		dropEpoch++;
		queueMicrotask(() => {
			emitTableDropRecorded(databaseName, tableName);
			void manageThreads.broadcast({ type: TABLE_DROP_RECORDED, databaseName, tableName });
		});
	}
	return written;
}
const TABLE_DROP_RECORDED = 'table-drop-recorded';
let dropEpoch = 0;
function emitTableDropRecorded(databaseName: string, tableName: string) {
	try {
		databaseEventsEmitter.emit('tableDropRecorded', databaseName, tableName);
	} catch (error) {
		logger.warn(`A tableDropRecorded listener failed for ${databaseName}.${tableName}`, error);
	}
}
// a message queued before this registration is replayed outside manageThreads' own catch, so the emit catches
manageThreads.onMessageByType(TABLE_DROP_RECORDED, ({ databaseName, tableName }) => {
	dropEpoch++;
	emitTableDropRecorded(databaseName, tableName);
});
/** Advances on this thread whenever a drop marker is recorded on any thread. */
export function tableDropEpoch(): number {
	return dropEpoch;
}
export function getTableDrops(databaseName: string): TableDropMarker[] {
	const store = dropMarkerStoreFor(databaseName);
	if (!store) return [];
	const markers: TableDropMarker[] = [];
	for (const { value } of store.attributesDbi.getRange({ start: DROPPED_ROW_PREFIX, end: DROPPED_ROW_END })) {
		if (value && typeof value.table === 'string' && Number.isFinite(value.droppedTime)) markers.push(value);
	}
	return markers;
}
/** A peer's drop of a table this node does not hold; false when the database is unknown here or the marker is not newer. */
export function recordTableDrop(databaseName: string, tableName: string, droppedTime: number): boolean {
	if (!Number.isFinite(droppedTime)) return false;
	const store = dropMarkerStoreFor(databaseName);
	if (!store) return false;
	// markers only move forward, so one at least this new needs no lock
	if (store.attributesDbi.getSync(droppedRowKey(tableName))?.droppedTime >= droppedTime) return false;
	return writeTableDropMarker(
		store.rootStore,
		store.attributesDbi,
		databaseName,
		tableName,
		droppedTime,
		undefined,
		true
	);
}
export function onTableDropRecorded(listener: (databaseName: string, tableName: string) => void) {
	databaseEventsEmitter.on('tableDropRecorded', listener);
	return {
		remove() {
			databaseEventsEmitter.off('tableDropRecorded', listener);
		},
	};
}
/**
 * Whether a catalog row names its table's primary store: one flagged `isPrimaryKey`, or the nameless bare
 * `<table>/` row of a keyless table, which can lose the flag while its store still holds primary records.
 */
export function isPrimaryCatalogRow(key: unknown, value: any): boolean {
	if (value?.isPrimaryKey) return true;
	// exactly one slash, at the end: initStores reads `<table>/<attribute>` by splitting on the first slash
	return (
		value != null &&
		value.name == null &&
		typeof key === 'string' &&
		key.length > 1 &&
		key.indexOf('/') === key.length - 1
	);
}
/** The primary catalog row of a live table, under either key layout. */
function primaryCatalogRowFor(table: {
	dbisDB: any;
	tableName: string;
	primaryKey?: string;
}): { key: string; value: any } | undefined {
	const bareKey = table.tableName + '/';
	const bare = table.dbisDB?.getSync(bareKey);
	if (bare) return { key: bareKey, value: bare };
	if (!table.primaryKey) return;
	const legacyKey = `${table.tableName}/${table.primaryKey}`;
	const legacy = table.dbisDB?.getSync(legacyKey);
	return legacy?.isPrimaryKey ? { key: legacyKey, value: legacy } : undefined;
}
/** The stamp on disk, which a class loaded on another thread may not carry yet. */
export function catalogCreatedTime(table: { dbisDB: any; tableName: string; primaryKey?: string }): number | undefined {
	const createdTime = primaryCatalogRowFor(table)?.value?.createdTime;
	return Number.isFinite(createdTime) ? createdTime : undefined;
}
function savedTtlOf(row: any): { expiration?: number; eviction?: number } {
	return { expiration: savedTtlSeconds(row.expiration), eviction: savedTtlSeconds(row.eviction) };
}
/** Whether a declared TTL field (undefined = not declared, 0 = cleared) differs from the catalog's. */
function ttlChanged(declared: number | undefined, saved: unknown): boolean {
	if (declared === undefined) return false;
	return declared ? Number(saved) !== declared : saved !== undefined;
}
const warnedInvalidSavedTtl = new Set<string>();
/**
 * A saved TTL field as a load applies it: a value no declaration could save now (a negative eviction or a
 * non-numeric expiration an older create persisted) loads as absent, and the next declaration rewrites it.
 */
function loadedTtlSeconds(databaseName: string, tableName: string, field: string, saved: unknown) {
	const seconds = savedTtlSeconds(saved);
	const key = `${databaseName}.${tableName}.${field}`;
	if (seconds === undefined && saved !== undefined && saved !== 0 && !warnedInvalidSavedTtl.has(key)) {
		logger.warn(
			`Ignoring the saved ${field} ${describeTtlValue(saved)} of ${databaseName}.${tableName}: not a valid TTL`
		);
		warnedInvalidSavedTtl.add(key);
	}
	return seconds;
}
/**
 * The table-level expiration and eviction (seconds) on disk, each present only when set. A class on a thread
 * that application code configured can hold a TTL the catalog does not.
 */
export function catalogExpiration(table: { dbisDB: any; tableName: string; primaryKey?: string }): {
	expiration?: number;
	eviction?: number;
} {
	// the row declareTable writes the settings to and initStores loads them from: a named primary row wins
	const named = table.primaryKey ? table.dbisDB?.getSync(`${table.tableName}/${table.primaryKey}`) : undefined;
	const row = named?.isPrimaryKey ? named : table.dbisDB?.getSync(`${table.tableName}/`);
	// a create persisted the declared value as given, which can be a numeric string
	const expiration = savedTtlSeconds(row?.expiration);
	const eviction = savedTtlSeconds(row?.eviction);
	const settings: { expiration?: number; eviction?: number } = {};
	if (expiration) settings.expiration = expiration;
	if (eviction) settings.eviction = eviction;
	return settings;
}
/**
 * Arms the cleanup scan of every loaded table that has a TTL. Under `threads: 0` the main thread loads every
 * table before it becomes worker 0, when no thread can own a scan yet.
 */
export function armTableCleanupScans(): void {
	const loaded = getDatabases();
	// system is not enumerable
	for (const database of new Set([loaded.system, ...Object.values(loaded)])) {
		for (const Table of Object.values(database ?? {})) (Table as any)?._armCleanupScan?.();
	}
}
/**
 * Backfills the stamp of a generation created on a build that stored none, once a peer's stamped definition
 * proves which generation it is. Only an absent stamp is written; false when one exists or the table is gone.
 */
export function stampTableCreatedTime(
	table: { dbisDB: any; tableName: string; primaryKey?: string; primaryStore: any; createdTime?: number },
	createdTime: number
): boolean {
	if (!Number.isFinite(createdTime)) return false;
	const rootStore = table.primaryStore?.rootStore;
	const attributesDbi = table.dbisDB;
	if (!rootStore || !attributesDbi) return false;
	const write = () => {
		const row = primaryCatalogRowFor(table);
		if (!row || row.value.dropping || Number.isFinite(row.value.createdTime)) return false;
		row.value.createdTime = createdTime;
		attributesDbi.putSync(row.key, row.value);
		return true;
	};
	const written: boolean = withCatalogWrite(rootStore, `stamp '${table.tableName}'`, write);
	if (written) table.createdTime = createdTime;
	return written;
}
/** The time a drop of this name carries for peers: its marker, or the live tombstone of a drop still completing. */
export function pendingOrRecordedDropTime(databaseName: string, tableName: string): number | undefined {
	const store = dropMarkerStoreFor(databaseName);
	if (!store) return;
	const marker: TableDropMarker | undefined = store.attributesDbi.getSync(droppedRowKey(tableName));
	const tombstone = store.attributesDbi.getSync(tableName + '/');
	const pending = tombstone?.dropping ? tombstone.droppedTime : undefined;
	const candidates = [marker?.droppedTime, pending].filter((time) => Number.isFinite(time)) as number[];
	return candidates.length ? Math.max(...candidates) : undefined;
}
/**
 * Which incarnation of its name a live replicated table is: the newest drop of the name this node knows. A replicated
 * drop carries the dropping node's time to every peer, and a recreate is stamped after the newest drop it knows, so
 * nodes that have applied the same drops agree and a node lagging one does not. Undefined when this table is not
 * shown to postdate that drop (no stamp, a drop still applying, or a class the catalog has since replaced).
 */
export function tableIncarnation(table: {
	tableName: string;
	dbisDB: any;
	primaryKey?: string;
	createdTime?: number;
}): string | undefined {
	try {
		const row = primaryCatalogRowFor(table)?.value;
		// a class loaded before another thread stamped the row has no stamp of its own
		if (!row || row.dropping || (Number.isFinite(table.createdTime) && table.createdTime !== row.createdTime)) return;
		const droppedTime = table.dbisDB.getSync(droppedRowKey(table.tableName))?.droppedTime;
		if (!Number.isFinite(droppedTime)) return '0';
		if (!(row.createdTime >= droppedTime)) return;
		return String(droppedTime);
	} catch (error) {
		logger.warn(`Could not read which incarnation of ${table.tableName} this node holds`, error);
	}
}
/** Right before a completion path removes the live tombstone at `tombstoneKey`; RocksDB callers hold the catalog lock. */
export function promoteTombstoneToDropMarker(
	rootStore: RootDatabaseKind,
	attributesDbi,
	databaseName: string,
	tableName: string,
	tombstoneKey: string,
	tombstone: { droppedTime?: number; tableId?: number } | undefined
): void {
	writeTableDropMarker(
		rootStore,
		attributesDbi,
		databaseName,
		tableName,
		tombstone?.droppedTime,
		tombstone?.tableId,
		false,
		tombstoneKey
	);
}
export function storeNamesFor(attributesDbi, tableName: string, generation: string | undefined): string[] {
	const names: string[] = [];
	for (const key of attributesDbi.getKeys({ start: tableName + '/', end: tableName + '0' })) {
		names.push(storeNameFor(key, generation));
	}
	return names;
}
// physical store path + table -> drop generation -> consecutive failed
// completion attempts in this thread. Keyed by the physical store path
// rather than the database alias name: multiple database names can point at
// the same directory (config-level aliasing), and readMetaDb/readRocksMetaDb
// reconcile each alias's schema independently, so a table shared by N
// aliases would otherwise be attempted (and give up) N times over - once per
// alias - on top of the once-per-worker duplication. Keying by path
// collapses all of that back down to one budget, and one give-up log via the
// worker-0 gate below, per physical table.
//
// Nested by generation (Table.ts stamps a fresh id on every dropping
// tombstone) rather than a single flat count per path+table: a worker can
// exhaust one drop's budget, then observe the table recreated and dropped
// again without ever seeing an intermediate non-tombstoned row to reset on.
// A fresh generation always gets a fresh inner-map key, independent of what
// any worker last observed. Tombstones written before this field existed
// fall back to a shared 'legacy' bucket. Nesting (rather than a flat map
// keyed by a combined string) also makes "clear every generation for this
// path+table" an O(1) delete of the outer entry instead of a scan - a live
// (non-tombstoned) row never carries the dropGeneration of whatever drop it
// resolved, so a resolution can only ever identify the outer path+table key,
// never the specific spent generation to target.
const interruptedDropAttempts = new Map<string, Map<string, number>>();
const interruptedDropTableKey = (storePath: string, tableName: string) => `${storePath}\0${tableName}`;
function getInterruptedDropAttempts(storePath: string, tableName: string, generation?: string): number {
	return interruptedDropAttempts.get(interruptedDropTableKey(storePath, tableName))?.get(generation ?? 'legacy') ?? 0;
}
function setInterruptedDropAttempts(
	storePath: string,
	tableName: string,
	generation: string | undefined,
	attempts: number
) {
	const tableKey = interruptedDropTableKey(storePath, tableName);
	let generations = interruptedDropAttempts.get(tableKey);
	if (!generations) interruptedDropAttempts.set(tableKey, (generations = new Map()));
	generations.set(generation ?? 'legacy', attempts);
}
function clearInterruptedDropEntries(storePath: string, tableName: string) {
	interruptedDropAttempts.delete(interruptedDropTableKey(storePath, tableName));
}
let loadedDatabases; // indicates if we have loaded databases from the file system yet
let deferredResidencyReplays: Array<{ database: string; replay: () => void }> | undefined;

// This is used to track all the databases that are found when iterating through the file system so that anything that is missing
// can be removed:
let definedDatabases: Map<string, Set<string>>;

/**
 * This gets the set of tables from the default database ("data").
 */
export function getTables(): Tables {
	if (!loadedDatabases) {
		getDatabases();
	}
	return tables || {};
}

// Register getter in the shared registry so common_utils.ts can access databases
// without importing this module directly (which would create a circular dep).
setDatabasesGetter(() => getDatabases());

/**
 * Every directory database directories live in: the storage root and each configured database path.
 * Resolved from config alone, so startup recovery can find restore records before anything opens.
 */
export function databaseRoots(): string[] {
	const roots = new Set<string>();
	const hdbBasePath = getHdbBasePath();
	const defaultPath = hdbBasePath && join(hdbBasePath, DATABASES_DIR_NAME);
	const storagePath =
		process.env.STORAGE_PATH ||
		getConfigPath(CONFIG_PARAMS.STORAGE_PATH) ||
		(defaultPath && (existsSync(defaultPath) ? defaultPath : join(hdbBasePath, LEGACY_DATABASES_DIR_NAME)));
	if (storagePath) roots.add(resolve(storagePath));
	const schemaConfigs = { ...envGet(CONFIG_PARAMS.DATABASES) };
	if (process.env.SCHEMAS_DATA_PATH) schemaConfigs.data = { path: process.env.SCHEMAS_DATA_PATH };
	for (const name in schemaConfigs) {
		if (schemaConfigs[name]?.path) roots.add(resolve(schemaConfigs[name].path));
	}
	return [...roots];
}

/** Whether this thread has scanned and loaded its databases; the offline CLI has not. */
export function databasesLoaded(): boolean {
	return loadedDatabases;
}

/**
 * This provides the main entry point for getting the set of all Harper tables (organized by schemas/databases).
 * This proactively scans the known
 * databases/schemas directories and finds any databases and opens them. This done proactively so that there is a fast
 * object available to all consumers that doesn't require runtime checks for database open states.
 * This also attaches the audit store associated with table. Note that legacy tables had a single audit table per db table
 * but in newer multi-table databases, there is one consistent, integrated audit table for the database since transactions
 * can span any tables in the database.
 */
export function getDatabases(): Databases {
	if (loadedDatabases) {
		return databases;
	}
	loadedDatabases = true;
	deferredResidencyReplays ??= [];
	try {
		return loadDatabaseCatalogs();
	} catch (error) {
		// Keep deferred replay tails available to the next catalog scan.
		loadedDatabases = false;
		throw error;
	}
}

function loadDatabaseCatalogs(): Databases {
	const previousDefinedDatabases = definedDatabases;
	definedDatabases = new Map();
	// set first, so a scan that throws partway still keeps them; the scan skips closing roots and names
	for (const dbName of closingDatabaseNames.keys()) {
		const defined = previousDefinedDatabases?.get(dbName);
		if (defined) definedDatabases.set(dbName, defined);
	}
	relationshipsToHydrate = [];
	const hdbBasePath = getHdbBasePath();
	let databasePath = hdbBasePath && join(hdbBasePath, DATABASES_DIR_NAME);
	const schemaConfigs = envGet(CONFIG_PARAMS.DATABASES) || {};

	// not sure why this doesn't work with the environmemt manager
	if (process.env.SCHEMAS_DATA_PATH) schemaConfigs.data = { path: process.env.SCHEMAS_DATA_PATH };
	databasePath =
		process.env.STORAGE_PATH ||
		getConfigPath(CONFIG_PARAMS.STORAGE_PATH) ||
		(databasePath && (existsSync(databasePath) ? databasePath : join(getHdbBasePath(), LEGACY_DATABASES_DIR_NAME)));
	if (databasePath && existsSync(databasePath)) {
		// First load all the databases from our main database folder
		// TODO: Load any databases defined with explicit storage paths from the config
		const entries = readdirSync(databasePath, { withFileTypes: true });
		const blockedByRestore = databasesBlockedByRestore(databasePath);
		const blockedByDrop = databaseRootsBlockedByDrop(databasePath);
		const configuredDropCoversDirectory = Object.entries(schemaConfigs).some(
			([name, config]: [string, any]) =>
				config?.path && resolve(config.path) === resolve(databasePath) && blockedByDrop.databaseNames.has(name)
		);
		for (const databaseEntry of entries) {
			// in-progress migration staging dirs are not databases until atomically renamed into place
			if (databaseEntry.name.endsWith(MIGRATING_DIR_SUFFIX)) continue;
			// the restore-metadata directory is reserved: never load it as a database, even if a
			// (out-of-band) RocksDB directory happens to occupy that reserved name — the API can't
			// create it (schemaRegex forbids the backtick), but the scan opens any CURRENT+MANIFEST dir
			if (databaseEntry.name === RESTORE_META_DIR) {
				warnIfReservedDirLooksLikeDatabase(join(databasePath, databaseEntry.name));
				continue;
			}
			// branch directories are process-local derivatives, never databases in their own right
			if (databaseEntry.name === BRANCH_ROOT_DIR) continue;
			const dbName = basename(databaseEntry.name, '.mdb');
			const dbPath = join(databasePath, databaseEntry.name);
			if (databaseRootUnavailable(dbPath)) continue;
			if (
				configuredDropCoversDirectory ||
				blockedByDrop.rootPaths.has(dbPath) ||
				blockedByDrop.databaseNames.has(dbName)
			)
				continue;
			if (blockedByRestore.has(dbName)) continue;
			if (isOpenBranchPath(dbPath)) continue;

			if (
				databaseEntry.isFile() &&
				extname(databaseEntry.name).toLowerCase() === '.mdb' &&
				!schemaConfigs[dbName]?.path
			) {
				logger.trace(`loading lmdb database: ${dbPath}`);
				openUnlessBlocked(dbPath, dbName, () => readMetaDb(dbPath, null, dbName));
				continue;
			}
			try {
				const files = readdirSync(dbPath, { withFileTypes: true });
				if (
					files.find((file) => file.name === 'CURRENT')?.isFile() &&
					files.some((file) => file.name.startsWith('MANIFEST-')) &&
					!schemaConfigs[dbName]?.path
				) {
					// blockedByRestore was read once for the whole scan; re-check under the lock so a restore
					// that started mid-scan cannot have this directory opened out from under it
					openUnlessBlocked(dbPath, dbName, () => readRocksMetaDb(dbPath, null, dbName));
					continue;
				}
			} catch (err) {
				if (!('code' in err && (err.code === 'ENOENT' || err.code === 'ENOTDIR'))) {
					throw err;
				}
			}
		}
	}

	// now we load databases from the legacy "schema" directory folder structure
	const baseSchemaPath = getBaseSchemaPath();
	if (existsSync(baseSchemaPath)) {
		for (const schemaEntry of readdirSync(baseSchemaPath, { withFileTypes: true })) {
			if (!schemaEntry.isFile()) {
				const schemaPath = join(baseSchemaPath, schemaEntry.name);
				const schemaAuditPath = join(getTransactionAuditStoreBasePath(), schemaEntry.name);
				const blockedByDrop = databaseRootsBlockedByDrop(schemaPath);
				for (const tableEntry of readdirSync(schemaPath, { withFileTypes: true })) {
					if (tableEntry.isFile() && extname(tableEntry.name).toLowerCase() === '.mdb') {
						const tablePath = join(schemaPath, tableEntry.name);
						if (databaseRootUnavailable(tablePath)) continue;
						if (blockedByDrop.rootPaths.has(tablePath) || blockedByDrop.databaseNames.has(schemaEntry.name)) continue;
						const auditPath = join(schemaAuditPath, tableEntry.name);
						openUnlessBlocked(tablePath, schemaEntry.name, () =>
							readMetaDb(tablePath, basename(tableEntry.name, '.mdb'), schemaEntry.name, auditPath, true)
						);
					}
				}
			}
		}
	}

	if (schemaConfigs) {
		for (const dbName in schemaConfigs) {
			const schemaConfig = schemaConfigs[dbName];
			if (databaseDropRecoveryPending(dbName)) continue;
			const databasePath = schemaConfig.path;
			if (existsSync(databasePath)) {
				const entries = readdirSync(databasePath, { withFileTypes: true });
				const blockedByRestore = databasesBlockedByRestore(databasePath);
				const blockedByDrop = databaseRootsBlockedByDrop(databasePath);
				for (const databaseEntry of entries) {
					if (databaseEntry.name.endsWith(MIGRATING_DIR_SUFFIX)) continue; // migration staging dir
					if (databaseEntry.name === RESTORE_META_DIR) {
						warnIfReservedDirLooksLikeDatabase(join(databasePath, databaseEntry.name));
						continue;
					}
					if (databaseEntry.name === BRANCH_ROOT_DIR) continue; // reserved branch root
					if (blockedByRestore.has(basename(databaseEntry.name, '.mdb'))) continue;
					const dbPath = join(databasePath, databaseEntry.name);
					if (databaseRootUnavailable(dbPath)) continue;
					if (blockedByDrop.rootPaths.has(dbPath) || blockedByDrop.databaseNames.has(dbName)) continue;
					if (isOpenBranchPath(dbPath)) continue;
					if (databaseEntry.isFile() && extname(databaseEntry.name).toLowerCase() === '.mdb') {
						openUnlessBlocked(dbPath, dbName, () => readMetaDb(dbPath, basename(databaseEntry.name, '.mdb'), dbName));
					} else {
						try {
							const files = readdirSync(dbPath, { withFileTypes: true });
							if (
								files.find((file) => file.name === 'CURRENT')?.isFile() &&
								files.some((file) => file.name.startsWith('MANIFEST-'))
							) {
								openUnlessBlocked(dbPath, dbName, () => readRocksMetaDb(dbPath, null, dbName));
								continue;
							}
						} catch (err) {
							if (!('code' in err && (err.code === 'ENOENT' || err.code === 'ENOTDIR'))) {
								throw err;
							}
						}
					}
				}
			}
			const tableConfigs = schemaConfig.tables;
			if (tableConfigs) {
				for (const tableName in tableConfigs) {
					const tableConfig = tableConfigs[tableName];
					const tablePath = join(tableConfig.path, basename(tableName + '.mdb'));
					if (!databaseRootUnavailable(tablePath) && existsSync(tablePath)) {
						openUnlessBlocked(tablePath, dbName, () => readMetaDb(tablePath, tableName, dbName, null, true));
					}
				}
			}
			//TODO: Iterate configured table paths
		}
	}
	// System recovery must precede placement validation for every root of a database.
	validateResidencyRecovery();
	const blockedReplays = [];
	for (const entry of deferredResidencyReplays) {
		if (databaseResidencyBlockReason(entry.database)) blockedReplays.push(entry);
		else entry.replay();
	}
	deferredResidencyReplays = blockedReplays.length ? blockedReplays : undefined;
	// now remove any databases or tables that have been removed
	for (const dbName in databases) {
		if (closingDatabaseNames.has(dbName) || databaseUsesPreparedRoot(dbName)) continue;
		const definedTables = definedDatabases.get(dbName);
		if (definedTables) {
			const tables = databases[dbName];
			if (dbName.includes('delete')) logger.trace(`defined tables ${Array.from(definedTables.keys())}`);

			for (const tableName in tables) {
				if (!definedTables.has(tableName)) {
					logger.trace(`delete table class ${tableName}`);
					tables[tableName]?.cleanup?.();
					delete tables[tableName];
				}
			}
		} else {
			const removedTables = databases[dbName];
			for (const tableName in removedTables) removedTables[tableName]?.cleanup?.();
			delete databases[dbName];
			if (dbName === 'data') {
				for (const tableName in tables) {
					delete tables[tableName];
				}
				delete tables[DEFINED_TABLES];
			}
		}
	}
	hydrateCatalogRelationships();
	if (!analyticsReplicates()) {
		if (!NON_REPLICATING_SYSTEM_TABLES.includes('hdb_analytics')) NON_REPLICATING_SYSTEM_TABLES.push('hdb_analytics');
	} else {
		// auditing must be enabled for replication
		databases.system?.hdb_analytics?.enableAuditing();
		databases.system?.hdb_analytics_hostname?.enableAuditing();
	}
	if (databases.system) {
		for (const tableName of NON_REPLICATING_SYSTEM_TABLES) {
			if (databases.system[tableName]) {
				databases.system[tableName].replicate = false;
			}
		}
	}
	return databases;
}

/**
 * Hydrate one branch's relationships, resolving each target against the application's own branches
 * first and only then against the real databases: a target the application also branched must be its
 * branch's table, and a target it did not branch is legitimately the shared one.
 */
export function hydrateBranchRelationships(branch: BranchDatabase, branches: Map<string, BranchDatabase>): void {
	const resolveTarget: ResolveRelationshipTarget = (target) => {
		const targetBranch = branches.get(target.database);
		// A branched target resolves ONLY within that branch. A durable branch is a checkpoint frozen
		// at creation while the base keeps evolving, so falling through to the base for a table the
		// branch's own copy lacks would point a branched application's relationship reads at live base
		// data -- the fallback belongs to a database the application did not branch, never to one it did.
		return targetBranch ? targetBranch.tables?.[target.table] : databases[target.database]?.[target.table];
	};
	// Kept, not drained, like the global list: a target declared later (on this or another thread) is
	// picked up by the next pass, and `hydrateTableRelationships` is a no-op once everything resolves.
	for (const hydration of branch.pendingRelationships) {
		try {
			hydrateTableRelationships(hydration, resolveTarget, false);
		} catch (error) {
			logger.error(
				`Unable to hydrate persisted relationships for branch table ${hydration.databaseName}.${hydration.tableName}`,
				error
			);
		}
	}
}

function hydrateCatalogRelationships(): void {
	for (const hydration of relationshipsToHydrate) {
		try {
			hydrateTableRelationships(hydration);
		} catch (error) {
			const key = `${hydration.databaseName}.${hydration.tableName}:hydrate`;
			if (!reportedRelationshipErrors.has(key)) {
				reportedRelationshipErrors.add(key);
				logger.error(
					`Unable to hydrate persisted relationships for ${hydration.databaseName}.${hydration.tableName}`,
					error
				);
			}
		}
	}
}

type ResolveRelationshipTarget = (target: RelationshipTarget) => any;

const resolveTargetGlobally: ResolveRelationshipTarget = (target) => databases[target.database]?.[target.table];

function hydrateTableRelationships(
	{ table, databaseName, tableName, definitions }: RelationshipHydration,
	resolveTarget: ResolveRelationshipTarget = resolveTargetGlobally,
	announce = true
): void {
	const hydratable: { definition: PersistedRelationship; targetTable: any }[] = [];
	for (let index = 0; index < definitions.length; index++) {
		const definition = definitions[index] as PersistedRelationship;
		// Keyed by name rather than list position, so a reordered list cannot inherit the previous
		// occupant's reported state and swallow a different relationship's failure — and by reason, so
		// hydrating one entry does not clear the report of a same-named invalid duplicate.
		const errorKey = `${databaseName}.${tableName}:${(definition as any)?.name || `#${index}`}`;
		if (!validRelationshipDefinition(definition, definitions, index)) {
			reportRelationshipError(
				`${errorKey}:invalid`,
				`Ignoring invalid persisted relationship ${databaseName}.${tableName}[${index}]`
			);
			continue;
		}
		// a live schema attribute of the same name owns the name; the catalog copy is only a stand-in
		// for threads that never loaded the schema
		if (table.attributes.some((attribute) => attribute.name === definition.name && !attribute[CATALOG_RELATIONSHIP]))
			continue;
		const targetTable = resolveTarget(definition.target);
		if (!targetTable || !relationshipFieldsExist(table, targetTable, definition)) {
			reportRelationshipError(
				`${errorKey}:unavailable`,
				`Unable to hydrate persisted relationship ${databaseName}.${tableName}.${definition.name}: target or foreign key is unavailable`
			);
			continue;
		}
		reportedRelationshipErrors.delete(`${errorKey}:unavailable`);
		hydratable.push({ definition, targetTable });
	}

	const installed = table.attributes.filter((attribute) => attribute[CATALOG_RELATIONSHIP]);
	if (
		installed.length === hydratable.length &&
		hydratable.every(
			({ definition, targetTable }, index) =>
				relationshipEquals(installed[index], definition) &&
				(installed[index].definition || installed[index].elements?.definition)?.tableClass === targetTable
		)
	)
		return;

	const attributes = table.attributes.filter((attribute) => !attribute[CATALOG_RELATIONSHIP]);
	for (const { definition, targetTable } of hydratable)
		attributes.push(createCatalogRelationship(definition, targetTable));
	table.attributes.splice(0, table.attributes.length, ...attributes);
	table.schemaVersion++;
	table.updatedAttributes();
	if (announce) databaseEventsEmitter.emit('updateTable', table);
}

function validRelationshipDefinition(definition: any, definitions: unknown[], index: number): boolean {
	if (!definition || typeof definition !== 'object') return false;
	const validName = (value: any) => typeof value === 'string' && value.length > 0 && !/[`/]/.test(value);
	if (!validName(definition.name) || !validName(definition.type)) return false;
	if (!validName(definition.target?.database) || !validName(definition.target?.table)) return false;
	if (!definition.relationship || typeof definition.relationship !== 'object') return false;
	const { from, to, filterMissing } = definition.relationship;
	if (from !== undefined && !validName(from)) return false;
	if (to !== undefined && !validName(to)) return false;
	if (!from && !to) return false;
	if (filterMissing !== undefined && typeof filterMissing !== 'boolean') return false;
	if (definition.type === 'array' ? !validName(definition.elements?.type) : definition.elements !== undefined)
		return false;
	for (let earlier = 0; earlier < index; earlier++)
		if ((definitions[earlier] as any)?.name === definition.name) return false;
	return true;
}

function relationshipFieldsExist(sourceTable: any, targetTable: any, definition: PersistedRelationship): boolean {
	if (
		definition.relationship.from &&
		!sourceTable.attributes.some((attribute) => attribute.name === definition.relationship.from)
	)
		return false;
	if (
		definition.relationship.to &&
		!targetTable.attributes.some((attribute) => attribute.name === definition.relationship.to)
	)
		return false;
	return true;
}

function createCatalogRelationship(definition: PersistedRelationship, targetTable: any): any {
	const attribute: any = {
		name: definition.name,
		attribute: definition.name,
		type: definition.type,
		relationship: { ...definition.relationship },
		target: { ...definition.target },
	};
	if (definition.deprecated) attribute.deprecated = { ...definition.deprecated };
	const targetDefinition = {
		tableClass: targetTable,
		type: targetTable.tableName,
		attributes: targetTable.attributes,
	};
	if (definition.elements) {
		attribute.elements = { type: definition.elements.type };
		Object.defineProperty(attribute.elements, 'definition', { value: targetDefinition, configurable: true });
	} else {
		Object.defineProperty(attribute, 'definition', { value: targetDefinition, configurable: true });
	}
	Object.defineProperty(attribute, CATALOG_RELATIONSHIP, { value: true });
	return attribute;
}

function reportRelationshipError(key: string, message: string): void {
	if (reportedRelationshipErrors.has(key)) return;
	reportedRelationshipErrors.add(key);
	logger.error(message);
}

/**
 * Scan a databases directory's entries for restore lock/marker files and return the names of
 * databases that must not be loaded: a held restore lock means a restore is in progress in some
 * process; an unheld lock with a surviving `.restoring` marker means a restore was interrupted
 * mid-purge (the directory may be partial garbage) and must be rerun. The files live *next to*
 * the database directory, so this also covers a database whose directory is missing or empty.
 */
function databasesBlockedByRestore(databasePath: string): Set<string> {
	const blocked = new Set<string>();
	for (const [dbName, state] of scanBlockedRestores(databasePath)) {
		if (state === 'in-progress') {
			logger.warn(`A restore of database '${dbName}' is in progress; not loading it`);
			blocked.add(dbName);
		} else if (state === 'incomplete') {
			logger.error(
				`Incomplete restore of database '${dbName}' detected (a restore started but did not finish); not loading it — rerun the restore to recover`
			);
			blocked.add(dbName);
		} else if (state === 'pending') {
			// A reservation stops new opens, not a handle this thread holds: on_restart reserves a database every
			// thread still serves. The re-read also tolerates a receipt cancelled or committed since the scan.
			const rootPath = join(databasePath, dbName);
			if (
				(rocksdbDatabaseEnvs.has(rootPath) || lmdbDatabaseEnvs.has(rootPath)) &&
				readRestoreReceipt(rootPath).kind !== 'unreadable'
			)
				continue;
			logger.warn(`Database '${dbName}' is reserved by a restore that has not finished; not loading it`);
			blocked.add(dbName);
		}
	}
	return blocked;
}

const loggedDropMarkersByDirectory = new Map<string, Set<string>>();

function databaseRootsBlockedByDrop(databasePath: string): {
	rootPaths: Set<string>;
	databaseNames: Set<string>;
} {
	const rootPaths = new Set<string>();
	const databaseNames = new Set<string>();
	const directoryKey = resolve(databasePath);
	const previouslyLogged = loggedDropMarkersByDirectory.get(directoryKey) ?? new Set<string>();
	const currentMarkers = new Set<string>();
	for (const drop of scanBlockedDatabaseDrops(databasePath)) {
		currentMarkers.add(drop.markerPath);
		const message = drop.databaseName
			? `Incomplete drop of database '${drop.databaseName}' detected; not loading ${drop.rootPath} — retry drop_database to recover (${drop.markerPath})`
			: `Incomplete database drop with invalid marker metadata detected; not loading ${drop.rootPath} — inspect the root and marker before manual recovery (${drop.markerPath})`;
		if (previouslyLogged.has(drop.markerPath)) logger.trace(message);
		else logger.error(message);
		rootPaths.add(drop.rootPath);
		if (drop.databaseName) databaseNames.add(drop.databaseName);
	}
	if (currentMarkers.size > 0) loggedDropMarkersByDirectory.set(directoryKey, currentMarkers);
	else loggedDropMarkersByDirectory.delete(directoryKey);
	return { rootPaths, databaseNames };
}

function configuredDropPendingWithin(databasePath: string, schemaConfigs: Record<string, any>): boolean {
	const normalizedPath = resolve(databasePath);
	return Object.entries(schemaConfigs).some(
		([name, config]: [string, any]) =>
			config?.path &&
			resolve(config.path) === normalizedPath &&
			scanBlockedDatabaseDrops(config.path).some((drop) => drop.databaseName === name)
	);
}

/**
 * This is responsible for reading the internal dbi of a single database file to get a list of all the tables and
 * their indexed or registered attributes
 * @param path
 * @param defaultTable
 * @param databaseName
 */
export function readMetaDb(
	path: string,
	defaultTable?: string,
	databaseName: string = DEFAULT_DATABASE_NAME,
	auditPath?: string,
	isLegacy?: boolean
) {
	const envInit = new OpenEnvironmentObject(path, isReadOnlyMode());
	try {
		let rootStore = lmdbDatabaseEnvs.get(path);
		if (!rootStore) {
			rootStore = openLmdb(envInit) as any;
			lmdbDatabaseEnvs.set(path, rootStore);
			residencyRootsToValidate.add(databaseName);
		}

		rootStore.dbisDb?.resetReadTxn();
		return initStores(path, rootStore, databaseName, { defaultTable, auditPath, isLegacy });
	} catch (error) {
		error.message += ` opening database ${path}`;
		throw error;
	}
}

function openRocksRoot(path: string) {
	const rootStore = openRocksDatabase(path, { disableWAL: false, enableStats: true });
	try {
		assertStoredOwnNodeId(rootStore);
	} catch (error) {
		rootStore.close();
		throw error;
	}
	return rootStore;
}

function readRocksMetaDb(
	path: string,
	defaultTable?: string,
	databaseName: string = DEFAULT_DATABASE_NAME,
	{ destination, storeName, openedStores }: Pick<InitStoresOptions, 'destination' | 'storeName' | 'openedStores'> = {}
) {
	try {
		logger.trace(`loading rocksdb database: ${path}`);

		if (process.env.HARPER_PARENT_PROCESS_PID) {
			const parentProcessPid = parseInt(process.env.HARPER_PARENT_PROCESS_PID);
			if (isProcessRunning(parentProcessPid)) {
				logger.info(`Parent process ${parentProcessPid} is still running!`);
			}
		}

		let rootStore: RocksRootDatabase | undefined = rocksdbDatabaseEnvs.get(path);
		if (rootStore) {
			initStores(path, rootStore, databaseName, { defaultTable, destination, storeName, openedStores });
		} else {
			rootStore = openRocksRoot(path) as any;
			rocksdbDatabaseEnvs.set(path, rootStore);
			if (!destination) residencyRootsToValidate.add(databaseName);
			initStores(path, rootStore, databaseName, { defaultTable, destination, storeName, openedStores });
			// A branch (`destination`) recovers its transaction-log tail in `openOrCreate`
			// (branchDatabase.ts), not here: the branch claim elects exactly one replaying thread —
			// applications load on workers, where this call would be a no-op — and awaits the replay
			// before the branch is published to any reader. See the contract note on
			// `openBranchDatabase` (harper#643).
			if (!isReadOnlyMode() && !destination) {
				const tables = databases[databaseName];
				const replay = () => {
					void replayLogs(rootStore, tables);
				};
				if (deferredResidencyReplays && databaseName !== 'system')
					deferredResidencyReplays.push({ database: databaseName, replay });
				else replay();
			}
		}
		return rootStore;
	} catch (error) {
		error.message += ` opening database ${path}`;
		throw error;
	}
}

interface CatalogTable {
	attributes: any[];
	primary?: any;
	tombstone?: any;
}

/** The catalogue rows of a database, grouped per table the way `initStores` loads them. */
function collectCatalogTables(attributesDbi: any, defaultTable?: string): Map<string, CatalogTable> {
	const catalogTables = new Map<string, CatalogTable>();
	for (const result of attributesDbi.getRange({ start: false })) {
		const { key, value } = result as { key: string; value: any };
		if (value == null) continue;
		if (typeof key === 'string' && (key.startsWith(GENERATION_ROW_PREFIX) || key.startsWith(DROPPED_ROW_PREFIX)))
			continue;
		let [tableName, attribute_name] = key.toString().split('/');
		if (attribute_name === '') {
			// primary key
			attribute_name = value.name;
		} else if (!attribute_name) {
			attribute_name = tableName;
			tableName = defaultTable;
			if (!value.name) {
				// legacy attribute
				value.name = attribute_name;
				value.indexed = !value.isPrimaryKey;
			}
		}
		let tableDef = catalogTables.get(tableName);
		if (!tableDef) catalogTables.set(tableName, (tableDef = { attributes: [] }));
		if (isPrimaryCatalogRow(key, value)) tableDef.primary = value;
		if (value.dropping) tableDef.tombstone = value;
		if (value.auxiliary) continue;
		if (attribute_name != null) tableDef.attributes.push(value);
		Object.defineProperty(value, 'key', { value: key, configurable: true });
	}
	return catalogTables;
}

function opensIndexStore(attribute: any): boolean {
	return !attribute.isPrimaryKey && !!attribute.indexed;
}

function catalogPrimary({ primary, attributes }: CatalogTable): any {
	return primary ?? attributes.find((attribute) => attribute.isPrimaryKey);
}

export function nonReplicatingCatalogTables(attributesDbi: any): string[] {
	const names: string[] = [];
	for (const [tableName, tableDef] of collectCatalogTables(attributesDbi)) {
		if ((tableDef.tombstone ?? tableDef.primary)?.dropping) continue;
		if (catalogPrimary(tableDef)?.replicate === false) names.push(tableName);
	}
	return names;
}

/**
 * Every column family `initStores` opens for this catalogue, by the same rules it opens them with:
 * a table mid-drop or without a primary-key row is never loaded, and only indexed attributes have a
 * store. A restore checks these against the families the engine already has, because `initStores`
 * would otherwise create a missing one empty and report the table as loaded.
 */
export function requiredStoreNames(attributesDbi: any, defaultTable?: string): Map<string, string[]> {
	const required = new Map<string, string[]>();
	for (const [tableName, tableDef] of collectCatalogTables(attributesDbi, defaultTable)) {
		if ((tableDef.tombstone ?? tableDef.primary)?.dropping) continue;
		const primary = catalogPrimary(tableDef);
		if (!primary) continue;
		const names = [storeNameFor(primary.key, primary.generation)];
		for (const attribute of tableDef.attributes) {
			if (opensIndexStore(attribute)) names.push(storeNameFor(attribute.key, primary.generation));
		}
		required.set(tableName, names);
	}
	return required;
}

interface InitStoresOptions {
	defaultTable?: string;
	auditPath?: string;
	isLegacy?: boolean;
	/** Build the Table classes here instead of the global `databases` map, and emit no global event. */
	destination?: Tables;
	/**
	 * Identity stamped on the root store, when it must differ from the logical `databaseName` the
	 * Table classes carry. `getRootBlobPathsForDB` resolves blob directories from it.
	 */
	storeName?: string;
	/**
	 * Every column family opened here is appended, so a caller can release the ones a failure left
	 * unreachable — a table's stores are opened well before `setTable` publishes it into the graph.
	 */
	openedStores?: StoreOwner;
}

export function openCatalogStore(rootStore: RootDatabaseKind, openedStores?: StoreOwner) {
	let attributesDbi = rootStore.dbisDb;
	if (!attributesDbi) {
		const internalDbiInit = createOpenDBIObject(false);
		if (rootStore instanceof RocksDatabase) {
			attributesDbi = openRocksDatabase(rootStore.path, {
				...internalDbiInit,
				disableWAL: false,
				name: INTERNAL_DBIS_NAME,
			} as any);
		} else {
			attributesDbi = rootStore.openDB(INTERNAL_DBIS_NAME, internalDbiInit as any);
		}
		openedStores?.push(attributesDbi);
		rootStore.dbisDb = markInternalDbiNonVersioned(attributesDbi);
	}
	return attributesDbi;
}

export interface RestoredGeneration {
	rootStore: RocksRootDatabase;
	tables: Tables;
	openedStores: any[];
	requiredStores: Map<string, string[]>;
}

/**
 * Opens a just-restored RocksDB directory privately — never registered, never published — after
 * proving every column family its catalogue requires already exists. The family set is read at a
 * root-only open, before anything that can create a family: `initStores` recreates a missing one
 * empty, which would make a truncated restore look loaded.
 */
export function openRestoredGeneration(path: string, databaseName: string): RestoredGeneration {
	if (!existsSync(join(path, 'CURRENT'))) {
		throw new Error(`No restored ${databaseName} database was found at ${path}`);
	}
	const rootStore = openRocksDatabase(path, { disableWAL: false, enableStats: true }) as RocksRootDatabase;
	// A proof has no use for derived indexes, and a runtime started here would rebuild or apply into the
	// generation being proven and still be running when `closeRestoredGeneration` closes its stores.
	permanentlySuspendDerivedIndexActivation(rootStore);
	const openedStores: any[] = [];
	const tables: Tables = {};
	try {
		const resolvedPath = resolve(path);
		const families = new Set(
			getRegistryStatus()
				.filter((instance) => resolve(instance.path) === resolvedPath)
				.flatMap((instance) => Object.keys(instance.columnFamilies ?? {}))
		);
		if (!families.has(INTERNAL_DBIS_NAME)) {
			throw new Error(
				`The restored ${databaseName} database at ${path} has no table catalogue (${INTERNAL_DBIS_NAME})`
			);
		}
		const requiredStores = requiredStoreNames(openCatalogStore(rootStore, openedStores));
		const missing = [...requiredStores.values()].flat().filter((name) => !families.has(name));
		if (missing.length > 0) {
			throw new Error(
				`The restored ${databaseName} database at ${path} is missing column families its catalogue requires: ${missing.join(', ')}`
			);
		}
		initStores(path, rootStore, databaseName, { destination: tables, openedStores });
		return { rootStore, tables, openedStores, requiredStores };
	} catch (error) {
		closeBranchHandles(path, rootStore, openedStores, tables);
		throw error;
	}
}

/** Closes a {@link openRestoredGeneration} result; the returned failures are close errors to surface. */
export function closeRestoredGeneration(path: string, generation: RestoredGeneration): unknown[] {
	return closeBranchHandles(path, generation.rootStore, generation.openedStores, generation.tables);
}

function initStores(
	path: string,
	rootStore: RootDatabaseKind,
	databaseName: string,
	{ defaultTable, auditPath, isLegacy, destination, storeName, openedStores }: InitStoresOptions = {}
) {
	openedStores ??= ownedStoresFor(rootStore);
	// a store with no tables never reaches the per-table loop below, and blob roots resolve from this
	rootStore.databaseName ??= storeName ?? databaseName;
	const envInit = new OpenEnvironmentObject(path, isReadOnlyMode());
	const attributesDbi = openCatalogStore(rootStore, openedStores);
	const residencyIds = Symbol.for('residency_by_id');
	// Explicit-residency stubs can be fetched only in a database with a resident-node mapping.
	const hasExplicitResidency =
		rootStore instanceof RocksDatabase &&
		Array.from(
			attributesDbi.getKeys({
				start: [residencyIds, 0],
				end: [residencyIds, Infinity],
				limit: 1,
			})
		).length > 0;

	let auditStore = rootStore.auditStore;
	if (!auditStore) {
		if (auditPath) {
			if (existsSync(auditPath)) {
				envInit.path = auditPath;
				if (rootStore instanceof RocksDatabase) {
					auditStore = openAuditStore(rootStore);
				} else {
					auditStore = openLmdb({
						...envInit,
						encoder: {
							encode: (auditRecord: AuditRecord) => createAuditEntry(auditRecord),
							decode: (encoding: Buffer) => readAuditEntry(encoding),
						},
					}) as any;
				}
				auditStore.isLegacy = true;
				// A legacy standalone audit root skips openAuditStore, so give it a floor here or it
				// reports its retention horizon as permanently unknown.
				establishAuditFloor(auditStore);
			}
		} else {
			auditStore = openAuditStore(rootStore);
		}
	}

	const tables = destination ?? ensureDB(databaseName);
	if (destination && !destination[DEFINED_TABLES]) destination[DEFINED_TABLES] = new Set<string>();
	const definedTables = tables[DEFINED_TABLES];
	(definedTables as any).rootStore = rootStore;
	const tablesToLoad = collectCatalogTables(attributesDbi, defaultTable);
	for (const tableName of tablesToLoad.keys()) definedTables?.add(tableName);

	// Complete any drops that were interrupted mid-flight. dropTable persists a
	// `dropping` tombstone on the table's primary catalog entry before removing
	// column families; if the process died or a column family drop failed
	// partway, the tombstone survives alongside the catalog rows. Without this
	// reconcile, those rows would silently resurrect the table below
	// (recreating any missing column families as empty stores).
	// The attempt budget is deliberately scoped to this reconcile: the create path
	// calls completeInterruptedDrop under the exclusive lock and must never skip
	// it, because creating over a half-dropped table would resurrect its catalog
	// rows. There a failure propagates to the caller as its own single error.
	for (const [tableName, tableDef] of tablesToLoad) {
		const tombstone = tableDef.tombstone ?? tableDef.primary;
		if (!tombstone?.dropping) {
			// No tombstone, so any budget this table spent belongs to a drop that
			// has since been resolved - by the create path, which completes
			// interrupted drops itself and never passes through here. Leaving the
			// budget spent would permanently skip cleanup for the table's NEXT
			// interrupted drop. Checked (and, on the common all-live path, skipped)
			// before touching the generation or the map at all, since this runs for
			// every table on every reconcile pass.
			clearInterruptedDropEntries(path, tableName);
			continue;
		}
		const generation = tombstone.dropGeneration;
		if (generation && dropsInProgress.has(generation)) {
			definedTables?.delete(tableName);
			tablesToLoad.delete(tableName);
			continue;
		}
		const failedAttempts = getInterruptedDropAttempts(path, tableName, generation);
		const locked = !(rootStore instanceof RocksDatabase) || tryUpdateAttributesLock(rootStore);
		if (!locked) {
			definedTables?.delete(tableName);
			tablesToLoad.delete(tableName);
			continue;
		}
		if (failedAttempts < MAX_INTERRUPTED_DROP_ATTEMPTS) {
			try {
				const completed = completeInterruptedDrop(rootStore, attributesDbi, databaseName, tableName);
				// Sweep every generation this worker has ever tracked for this table, not
				// just the one just resolved: if a prior generation was exhausted here,
				// then resolved+recreated+re-dropped by another worker as this generation
				// without this worker ever observing a live row in between (the only other
				// place that sweeps), the prior generation's entry would otherwise never
				// be cleared.
				if (completed) clearInterruptedDropEntries(path, tableName);
				definedTables?.delete(tableName);
			} catch (error) {
				const attempt = failedAttempts + 1;
				setInterruptedDropAttempts(path, tableName, generation, attempt);
				const dropLabel = `${databaseName}.${tableName}`;
				if (attempt < MAX_INTERRUPTED_DROP_ATTEMPTS) {
					logger.debug(`Failed to complete interrupted drop of table ${dropLabel}, attempt ${attempt}`, error);
				} else if (manageThreads.getWorkerIndex() === 0) {
					// The attempt budget (and this failure) is independently tracked per worker
					// thread, and the failure isn't transient, so every worker converges on the
					// same give-up outcome. Only worker 0 - which exists in every threading mode,
					// including threads:0 where the main thread acts as worker 0 - logs it, so one
					// stuck table produces one actionable error instead of one per worker.
					logger.error(
						`Unable to complete the interrupted drop of table ${dropLabel} after ${attempt} attempts; giving up until this worker restarts (a full node restart also resets this). ${tableName} stays unloaded, with its catalog rows and column families left in place. An "Invalid column family specified in write batch" cause means the storage environment for ${databaseName} has latched a background error and will reject every write to every table in it until this node restarts.`,
						error
					);
				}
			}
		}
		if (rootStore instanceof RocksDatabase) releaseUpdateAttributesLock(rootStore);
		// whether or not cleanup succeeded, never load a table that was being dropped
		tablesToLoad.delete(tableName);
	}
	if (rootStore instanceof RocksDatabase) reclaimGenerations(rootStore, attributesDbi, databaseName);
	if (!isLegacy && !destination)
		boundPreStampCreations(
			rootStore,
			attributesDbi,
			Array.from(tablesToLoad.values(), (tableDef) => tableDef.primary)
		);

	for (const [tableName, tableDef] of tablesToLoad) {
		let { attributes } = tableDef;
		const primaryAttribute = catalogPrimary(tableDef);
		if (!primaryAttribute) {
			const tableKey = `${databaseName}/${tableName}`;
			if (reportedIncompleteCatalogs.has(tableKey))
				logger.debug(`Skipping table ${databaseName}.${tableName}: still no primary key row`);
			else {
				reportedIncompleteCatalogs.add(tableKey);
				logger.warn(
					`Skipping table ${databaseName}.${tableName}: its catalog has attribute rows (${attributes.map((attribute) => attribute.name).join(', ')}) but no primary key row - a create in progress on another thread, or an interrupted one that re-running create_table repairs`
				);
			}
			// not defined until it loads, so the cleanup pass evicts a class left from a dropped same-name table
			definedTables?.delete(tableName);
			continue;
		}
		if (reportedIncompleteCatalogs.size) reportedIncompleteCatalogs.delete(`${databaseName}/${tableName}`);
		// if the table has already been defined, use that class, don't create a new one
		let table = tables[tableName];
		// unless its store was migrated to a different engine (e.g. LMDB to RocksDB on startup)
		const recreateForEngineChange =
			!!table && (table as any).primaryStore?.rootStore instanceof RocksDatabase !== rootStore instanceof RocksDatabase;
		const recreateForTableIdChange =
			!!table && primaryAttribute.tableId != null && table.tableId !== primaryAttribute.tableId;
		const recreateTable = recreateForEngineChange || recreateForTableIdChange;
		let indices = {},
			existingAttributes = [];
		let tableId;
		let primaryStore;
		const audit =
			typeof primaryAttribute.audit === 'boolean' ? primaryAttribute.audit : envGet(CONFIG_PARAMS.LOGGING_AUDITLOG);
		const trackDeletes = primaryAttribute.trackDeletes;
		const expiration = loadedTtlSeconds(databaseName, tableName, 'expiration', primaryAttribute.expiration);
		const eviction = loadedTtlSeconds(databaseName, tableName, 'eviction', primaryAttribute.eviction);
		const replicaExpiration = primaryAttribute.replicaExpiration;
		const replicaRefreshFraction = primaryAttribute.replicaRefreshFraction;
		const sealed = primaryAttribute.sealed;
		const cacheControl = primaryAttribute.cacheControl;
		const splitSegments = primaryAttribute.splitSegments;
		const replicate = primaryAttribute.replicate;
		let fullTextIndexes: FullTextDefinition[] = [];
		if (primaryAttribute.fullTextIndexes !== undefined) {
			const warnings: string[] = [];
			const persisted = readPersistedFullTextDefinitions(primaryAttribute.fullTextIndexes, attributes, (message) =>
				warnings.push(`${databaseName}.${tableName}: ${message}`)
			);
			if (rootStore instanceof RocksDatabase && primaryAttribute.audit === true) fullTextIndexes = persisted;
			else if (persisted.length > 0)
				warnings.push(
					`Ignoring persisted @fullText declarations for ${databaseName}.${tableName}; full-text indexes require RocksDB and audit logging`
				);
			const warningKey = `${rootStore.path}\0${tableName}`;
			const warningState = serializeFullTextState([primaryAttribute.fullTextIndexes, warnings]);
			if (warnings.length > 0 && warnedFullTextStates.get(warningKey) !== warningState) {
				warnedFullTextStates.set(warningKey, warningState);
				for (const warning of warnings) logger.warn(warning);
			} else if (warnings.length === 0) warnedFullTextStates.delete(warningKey);
		}
		const fullTextFields = readPersistedFullTextFields(
			primaryAttribute.fullTextFields,
			primaryAttribute.fullTextIndexes,
			attributes,
			(message) => logger.warn(`${databaseName}.${tableName}: ${message}`)
		);
		const fullTextIndexGenerations = persistedFullTextIndexGenerations(
			primaryAttribute.fullTextIndexGenerations,
			fullTextIndexes
		);
		const fullTextIndexRetirements = persistedFullTextIndexNames(primaryAttribute.fullTextIndexRetirements);
		if (table && !recreateTable) {
			if (primaryAttribute.residency) table._setResidencyPolicy(primaryAttribute.residency);
			if (primaryAttribute.audit === true && table.audit !== true) table.enableAuditing();
			// Absent means unchanged, not `replicates`: NON_REPLICATING_SYSTEM_TABLES sets `replicate = false`
			// on the live class and stores nothing, so an unconditional refresh would clear that override.
			if (typeof primaryAttribute.replicate === 'boolean') table.replicate = primaryAttribute.replicate;
			table.fullTextIndexes = fullTextIndexes;
			table.fullTextFields = fullTextFields;
			table.fullTextIndexGenerations = fullTextIndexGenerations;
			table.fullTextIndexRetirements = fullTextIndexRetirements;
			indices = table.indices;
			existingAttributes = table.attributes;
			table.schemaVersion++;
		} else {
			tableId = primaryAttribute.tableId;
			if (tableId) {
				if (tableId >= ((attributesDbi as any).getSync(NEXT_TABLE_ID) || 0)) {
					(attributesDbi as any).putSync(NEXT_TABLE_ID, tableId + 1);
					logger.info(`Updating next table id (it was out of sync) to ${tableId + 1} for ${tableName}`);
				}
			} else {
				primaryAttribute.tableId = tableId = (attributesDbi as any).getSync(NEXT_TABLE_ID);
				if (!tableId) tableId = 1;
				logger.debug(`Table {tableName} missing an id, assigning {tableId}`);
				(attributesDbi as any).putSync(NEXT_TABLE_ID, tableId + 1);
				(attributesDbi as any).putSync(primaryAttribute.key, primaryAttribute);
			}
			// primary by selection, not by its flag (isPrimaryCatalogRow)
			const dbiInit = createOpenDBIObject(false, true);
			dbiInit.compression = primaryAttribute.compression;
			if (dbiInit.compression) {
				const compressionThreshold =
					envGet(CONFIG_PARAMS.STORAGE_COMPRESSION_THRESHOLD) || DEFAULT_COMPRESSION_THRESHOLD; // this is the only thing that can change;
				dbiInit.compression.threshold = compressionThreshold;
			}
			// per-table override of the storage.randomAccessFields default (see OpenDBIObject)
			if (typeof primaryAttribute.randomAccessFields === 'boolean')
				dbiInit.randomAccessStructure = primaryAttribute.randomAccessFields;
			// recorded before the wrapper below, which is the only thing between the native open and
			// the only list a failed open can release it from
			const opened =
				rootStore instanceof RocksDatabase
					? openRocksDatabase(rootStore.path, {
							...dbiInit,
							name: storeNameFor(primaryAttribute.key, primaryAttribute.generation),
							cache: true,
						} as any)
					: (rootStore as any).openDB(primaryAttribute.key, dbiInit as any);
			openedStores?.push(opened);
			primaryStore = handleLocalTimeForGets(opened, rootStore);
			primaryStore.tableId = tableId;
		}
		let attributesUpdated: boolean;
		for (const attribute of attributes) {
			attribute.attribute = attribute.name;
			try {
				// now load the non-primary keys, opening the dbs as necessary for indices
				if (opensIndexStore(attribute)) {
					const current = indices[attribute.name];
					let index = current;
					// The superseded store stays open for any operation still using it, as indexFor leaves it.
					if (
						!current ||
						(rootStore instanceof RocksDatabase &&
							indexHandleSuperseded(current, indexDefinitionOf(attribute.indexed), attribute.indexFormat))
					) {
						index = openIndex(attribute.key, rootStore, attribute, primaryAttribute.generation, openedStores);
						indices[attribute.name] = index;
					} else current.customIndex?.applySearchOptions?.(attribute.indexed);
					index.indexNulls = attribute.indexNulls;
					adoptIndexDescriptor(index, attribute, current);
					const existingAttribute = existingAttributes.find(
						(existingAttribute) => existingAttribute.name === attribute.name
					);
					if (existingAttribute) existingAttributes.splice(existingAttributes.indexOf(existingAttribute), 1, attribute);
					else existingAttributes.push(attribute);
					attributesUpdated = true;
				} else if (!attribute.isPrimaryKey) {
					// Non-indexed, non-primary-key attributes (e.g. plain schema fields like `name: String`)
					// must also be kept in sync so that describe_database reflects schema changes after a
					// hot-reload / worker restart. Without this, resetDatabases() re-reads these attributes
					// from attributesDbi but never merges them back into table.attributes — causing stale
					// schema metadata until a full kill+restart. (RE-7)
					const existingIdx = existingAttributes.findIndex((ea) => ea.name === attribute.attribute);
					if (existingIdx >= 0) {
						existingAttributes.splice(existingIdx, 1, attribute);
						attributesUpdated = true;
					} else {
						existingAttributes.push(attribute);
						attributesUpdated = true;
					}
				} else {
					// the class keeps its primary key object across reloads
					const primaryKey = existingAttributes.find(
						(existing) => existing.isPrimaryKey && existing.name === attribute.name
					);
					if (primaryKey && fieldsDiffer(primaryKey, attribute, PRIMARY_KEY_DECLARED_FIELDS)) {
						copyFields(primaryKey, attribute, PRIMARY_KEY_DECLARED_FIELDS);
						attributesUpdated = true;
					}
					if (primaryKey && attribute.type !== undefined && primaryKey.type !== attribute.type) {
						primaryKey.type = attribute.type;
						attributesUpdated = true;
					}
				}
			} catch (error) {
				logger
					.status({ problem: 'database.attribute-update' })
					.error(`Error trying to update attribute`, attribute, existingAttributes, indices, error);
			}
		}
		// Collect removals first; splicing while iterating `existingAttributes` skips adjacent
		// elements, which would silently leave stale fields behind when two or more were dropped
		// in the same reload.
		const toRemove = [];
		for (const existingAttribute of existingAttributes) {
			const attribute = attributes.find((attribute) => attribute.name === existingAttribute.name);
			if (!attribute) {
				if (existingAttribute.isPrimaryKey) {
					logger
						.status({ problem: 'database.primary-key' })
						.error(
							new Error('Unable to remove existing primary key attribute'),
							existingAttribute,
							'from attributes',
							existingAttributes,
							'in',
							tableName,
							'requesting new attribute list',
							attributes,
							'full metadata list',
							Array.from(attributesDbi.getRange({ start: false }))
						);
					continue;
				}
				if (existingAttribute.indexed) {
					// we only remove attributes if they were indexed, in order to support dropAttribute that removes dynamic indexed attributes
					toRemove.push(existingAttribute);
				} else if (!existingAttribute.isPrimaryKey) {
					// Skip runtime-only attributes (e.g. relationship attrs — table()'s persistence loop
					// `continue`s past them at line 1138). They are present in `existingAttributes` but
					// never in the `attributes` list rebuilt from attributesDbi; removing them would drop
					// the resolver/search support added by updatedAttributes(). Computed attrs ARE
					// persisted, so only `relationship` is excluded here.
					if (existingAttribute.relationship) continue;
					toRemove.push(existingAttribute);
				}
			}
		}
		for (const existingAttribute of toRemove) {
			existingAttributes.splice(existingAttributes.indexOf(existingAttribute), 1);
			attributesUpdated = true;
		}
		// writes maintain every registered index, so one that no catalog row opens is unregistered; its store stays
		for (const name in indices) {
			if (attributes.some((attribute) => attribute.name === name && opensIndexStore(attribute))) continue;
			delete indices[name];
			attributesUpdated = true;
		}
		if (table && !recreateTable) {
			if (attributesUpdated) {
				table.schemaVersion++;
				table.updatedAttributes();
			}
			// the build that just finished may have run on a thread without this one's resolver
			if (!destination) requestComputedIndexRepair(table);
			if (replicaExpiration !== undefined || replicaRefreshFraction !== undefined)
				table.setTTLExpiration({ replicaExpiration, replicaRefreshFraction, fromSchema: true });
			table._adoptCatalogExpiration(expiration, eviction, primaryAttribute.expiryScan === true);
		} else {
			if (recreateForTableIdChange) table.cleanup();
			table = setTable(
				tables,
				tableName,
				makeTable({
					// A branch builds into a caller-owned destination; its tables must refuse DDL.
					isBranch: Boolean(destination),
					primaryStore,
					auditStore,
					audit,
					sealed,
					splitSegments,
					replicate,
					expirationMS: expiration && expiration * 1000,
					evictionMS: eviction && eviction * 1000,
					replicaExpirationMS: replicaExpirationMsOf(replicaExpiration),
					replicaRefreshFraction: replicaRefreshFractionOf(replicaRefreshFraction),
					catalogMayHaveReplicas: Boolean(primaryAttribute.residency || hasExplicitResidency),
					expiryScan: primaryAttribute.expiryScan === true,
					cacheControl,
					trackDeletes,
					tableName,
					tableId,
					primaryKey: primaryAttribute.name,
					residency: primaryAttribute.residency,
					databasePath: isLegacy ? `${databaseName}/${tableName}` : databaseName,
					databaseName,
					storageGeneration: primaryAttribute.generation,
					createdTime: primaryAttribute.createdTime,
					indices,
					attributes,
					fullTextIndexes,
					fullTextFields,
					fullTextIndexGenerations,
					fullTextIndexRetirements,
					schemaDefined: primaryAttribute.schemaDefined,
					dbisDB: attributesDbi,
				})
			);
			table.schemaVersion = 1;
			if (!destination) databaseEventsEmitter.emit('updateTable', table);
		}
		refreshDerivedIndexes(table);
		if (Array.isArray(primaryAttribute.relationships)) {
			relationshipsToHydrate.push({ table, databaseName, tableName, definitions: primaryAttribute.relationships });
		} else if (primaryAttribute.relationships !== undefined) {
			reportRelationshipError(
				`${databaseName}.${tableName}:list`,
				`Ignoring invalid persisted relationship list for ${databaseName}.${tableName}`
			);
			relationshipsToHydrate.push({ table, databaseName, tableName, definitions: [] });
		}
	}
	return rootStore;
}

/**
 * Branch directories live beside the base database's own storage root, never under the HDB root: a
 * database can be placed on its own volume, and `createCheckpoint` only hardlinks when source and
 * target share a filesystem — off-volume it degrades to a full byte copy, which is the property the
 * whole feature rests on.
 *
 * The backticks are what make the name reserved rather than merely conventional: `schemaRegex`
 * (validation/common_validators.ts) excludes 0x60, so no database can ever be created under this
 * name and shadow the branch root -- the same protection RESTORE_META_DIR uses.
 */
export const BRANCH_ROOT_DIR = '`branches`';

/**
 * Where the branch of `baseName` belonging to `appName` lives. Derived only from those two names, so
 * every node in a cluster resolves the same application's branch to the same place — the identity an
 * application's data needs if it is to be addressed, and eventually replicated, cluster-wide.
 *
 * App and database are separate path segments: joining them (`<app>__<db>`) is not injective —
 * `(a__b, c)` and `(a, b__c)` collide — so two declarations could otherwise open one directory.
 */
export function resolveBranchPath(baseName: string, appName: string): string {
	for (const [label, segment] of [
		['application', appName],
		['database', baseName],
	]) {
		if (!segment || segment.includes('/') || segment.includes('\\') || segment === '.' || segment === '..') {
			throw new Error(`Invalid ${label} name for a branch path: ${JSON.stringify(segment)}`);
		}
	}
	return join(resolveDatabaseStorageRoot(baseName), BRANCH_ROOT_DIR, appName, baseName);
}

/** A branch's private table graph plus the handle needed to tear it down. */
export interface BranchDatabase {
	tables: Tables;
	rootStore: RootDatabaseKind;
	/** The realpath of the branch directory; what a schema-change signal names to address this branch. */
	path: string;
	/** The logical name the application uses (`data`); every Table class in `tables` carries it. */
	databaseName: string;
	/** The branch's own store identity, which its blob roots resolve from. */
	storeName: string;
	/**
	 * Every column-family wrapper opened on this store -- by the open, by a reload, or by a table
	 * declaration -- so `close()` can release them all. Recorded at acquisition rather than
	 * reconstructed from `tables` at close: a re-declaration displaces the index and catalog wrappers it
	 * replaces, and a failed declaration can leave one that no class ever held.
	 */
	openedStores: any[];
	/**
	 * Relationships this branch's tables declared, still un-hydrated. They cannot be resolved at open
	 * time: a branch's definitions name the BASE database (its tables carry the base's logical names),
	 * so resolving them through the global map would point the application's relationship reads at the
	 * base. `hydrateBranchRelationships` finishes the job once the whole branch set is known.
	 */
	pendingRelationships: RelationshipHydration[];
	/**
	 * The application's whole branch set, once `prepareBranches` has opened it, so a reload can hydrate
	 * a relationship whose target the application also branched against that branch.
	 */
	relatedBranches?: Map<string, BranchDatabase>;
	close(): Promise<void>;
}

/** `undefined` marks a path reserved by an open still in flight, which owns it just as firmly. */
const openBranches = new Map<string, BranchDatabase | undefined>();
/** Store identities in use, so two branches cannot resolve one set of blob roots. */
const openBranchIdentities = new Set<string>();

/**
 * Materialization renames its clone in from `<blobRoot>.staging`, so a branch owns two database
 * names rather than one: a database legally called `<storeName>.staging` resolves its own blob root
 * to exactly the path the clone removes and renames over. Every check, reservation and release
 * covers the pair, so the name cannot be claimed at any point where a branch operation may still
 * delete what it resolves to.
 */
const BRANCH_STAGING_SUFFIX = '.staging';
/**
 * Suffix of the sibling a branch is renamed to while being removed. A backtick, not a dot:
 * `schemaRegex` excludes 0x60, so no database can be named such that `<db>` + this suffix is another
 * branch's directory (with `.removing`, an application branching both `data` and `data.removing`, both
 * legal names, would destroy one by opening the other).
 */
export const BRANCH_REMOVING_SUFFIX = '`removing`';
function branchIdentityPair(storeName: string): string[] {
	return [storeName, storeName + BRANCH_STAGING_SUFFIX];
}

/**
 * Identities whose blob roots outlived the branch that owned them, because a removal or an abandoned
 * materialization could not delete them. A database created under such a name would resolve its own
 * fresh file ids onto files it never wrote, so the name stays refused -- but only against DATABASES.
 * The branch itself may take it back: materializing it replaces those roots wholesale, which is the
 * only route that clears the condition without an operator.
 */
const quarantinedBranchIdentities = new Set<string>();

export function quarantineBranchIdentity(storeName: string): void {
	for (const name of branchIdentityPair(storeName)) {
		quarantinedBranchIdentities.add(name);
		openBranchIdentities.delete(name);
	}
}

/**
 * True when `dbPath` is a directory an open branch owns. The database scan opens any directory that
 * holds CURRENT + MANIFEST-*, and harper#643 places a branch inside the directory it walks, so
 * without this a rescan would rebuild the branch's tables into the global map, overwrite the store
 * identity its blob roots resolve from, and hand its store to `closeLoadedDatabases`.
 */
function isOpenBranchPath(dbPath: string): boolean {
	if (openBranches.size === 0) return false;
	// the literal path first: `rocksdbDatabaseEnvs` is keyed by it too, so a directory unlinked under
	// a live branch handle (realpathSync then throws) must not read as unowned
	if (openBranches.has(dbPath)) return true;
	try {
		return openBranches.has(realpathSync(dbPath));
	} catch {
		return false;
	}
}

/**
 * A branch identity resolves its blob roots through `join(…, 'blobs', storeName)`, so it must be a
 * single path segment: `schemaRegex`, which every other database name is validated against, plus the
 * dot segments and backslash that regex permits but a path component must not be.
 */
function assertLegalBranchName(name: string, description: string): void {
	if (
		!name ||
		name.length > commonValidators.schema_length.maximum ||
		!schemaRegex.test(name) ||
		name.includes('\\') ||
		name === '.' ||
		name === '..'
	) {
		throw new Error(`Cannot use '${name}' as a branch ${description}: it is not a legal database name`);
	}
}

/**
 * Refuse a branch store identity that something else already answers to.
 *
 * `storeName` picks the branch's blob roots, and blob file ids restart from each store's own counter,
 * so two holders of one identity write the same file paths and truncate each other. It must be
 * checked BEFORE anything destructive runs: materialization removes and replaces the blob root that
 * this name resolves to, and a real database may legally be called `5_myapp__data` -- `schemaRegex`
 * permits digits, `_` and `.`. The `.staging` sibling materialization writes is covered too, since a
 * database may legally carry that name as well.
 */
export function assertBranchIdentityAvailable(storeName: string): void {
	// The on-disk scan, not just the in-memory maps: a database that exists on disk but has not been
	// loaded is absent from both, and it owns the blob root this identity would destroy.
	getDatabases();
	for (const name of branchIdentityPair(storeName)) {
		// The directory as well as the maps. `getDatabases` skips a database blocked by restore, so an
		// in-memory check alone reports its name as free while its blob root is very much real -- and
		// materialization would then remove and replace it.
		if (
			databases[name] ||
			definedDatabases?.has(name) ||
			openBranchIdentities.has(name) ||
			existsSync(resolveDatabasePath(name)) ||
			anotherBranchOwns(name, storeName)
		) {
			throw new Error(`Cannot use '${storeName}' as a branch store identity: '${name}' is already in use`);
		}
	}
}

/**
 * Does a branch OTHER than the one being opened already answer to this name on disk? `.staging` is
 * what makes the question two-sided: `<identity>.staging` is both the path a clone renames over and
 * a legal identity for a branch of a database literally named `<base>.staging`, so each of the pair
 * can belong to somebody else. Only the primary name read as itself is excluded -- that directory is
 * the very branch this call is opening.
 */
function anotherBranchOwns(name: string, storeName: string): boolean {
	if (name !== storeName) return branchDirectoryExistsFor(name);
	return name.endsWith(BRANCH_STAGING_SUFFIX)
		? branchDirectoryExistsFor(name.slice(0, -BRANCH_STAGING_SUFFIX.length))
		: false;
}

/**
 * Claim the identity as well as checking it, so the window between the check and the branch actually
 * opening cannot be filled by a concurrent create or a second branch. `releaseBranchIdentity` hands
 * it back if materialization never gets as far as opening.
 */
export function reserveBranchIdentity(storeName: string): void {
	assertBranchIdentityAvailable(storeName);
	retakeBranchIdentity(storeName);
}

/**
 * Take the pair back for an operation that owned it a statement ago -- cleanup, which has to keep
 * holding the names through the deletions its `close()` just released them for. Deliberately without
 * the availability check: nothing can have taken a name the caller held until now, and the check runs
 * the database scan, which at that exact moment would find the branch directory unowned.
 */
export function retakeBranchIdentity(storeName: string): void {
	for (const name of branchIdentityPair(storeName)) {
		openBranchIdentities.add(name);
		quarantinedBranchIdentities.delete(name);
	}
}

export function releaseBranchIdentity(storeName: string): void {
	for (const name of branchIdentityPair(storeName)) openBranchIdentities.delete(name);
}

/** Is this name spoken for by a branch? Database creation has to refuse it -- they share a blob root. */
export function isBranchIdentity(name: string): boolean {
	if (openBranchIdentities.has(name) || quarantinedBranchIdentities.has(name)) return true;
	// The in-memory set covers only branches open in THIS process, so after a restart -- or for an
	// application that is simply not loaded -- a database could take the name of an on-disk branch and
	// share its blob root. The staging sibling goes through the same route, because it names the path
	// materialization renames over -- but BOTH readings of a name ending in `.staging` have to be
	// tried: `schemaRegex` permits `.`, so `4_myapp__data.staging` is either the sibling of a branch of
	// `data` or a branch of a database actually called `data.staging`.
	if (branchDirectoryExistsFor(name)) return true;
	return name.endsWith(BRANCH_STAGING_SUFFIX)
		? branchDirectoryExistsFor(name.slice(0, -BRANCH_STAGING_SUFFIX.length))
		: false;
}

/**
 * Is there a branch directory answering to this store identity? The identity carries the application
 * name's length precisely so it can be taken apart again without guessing where the name ends.
 */
function branchDirectoryExistsFor(storeName: string): boolean {
	const prefix = /^(\d+)_/.exec(storeName);
	if (!prefix) return false;
	const appLength = Number(prefix[1]);
	const appName = storeName.slice(prefix[0].length, prefix[0].length + appLength);
	if (
		appName.length !== appLength ||
		storeName.slice(prefix[0].length + appLength, prefix[0].length + appLength + 2) !== '__'
	)
		return false;
	const baseName = storeName.slice(prefix[0].length + appLength + 2);
	if (!baseName) return false;
	try {
		const branchPath = resolveBranchPath(baseName, appName);
		return existsSync(branchPath) || existsSync(branchPath + BRANCH_REMOVING_SUFFIX);
	} catch {
		// Not a name a branch path could hold, so no branch owns it.
		return false;
	}
}

/**
 * Open a RocksDB directory as a **scope-private** database: its Table classes are built into an
 * object the caller owns and nothing is registered in the global `databases` map, so no enumerator
 * of that map — analytics, `describe_all`, worker teardown, replication — can observe it.
 *
 * `databaseName` is the *logical* name the application knows (`data`), so its schema and code need
 * no changes. `storeName` is the branch's own identity and is what `getRootBlobPathsForDB` resolves
 * blob directories from, which is how a branch gets its own blob roots rather than writing into the
 * base's.
 *
 * The caller owns the returned handle; the only thing that closes it on the caller's behalf is
 * `closeBranchDatabases`, run by an exiting job worker (via `closeLoadedDatabases`) and by an HTTP
 * worker's shutdown path, so a branch left open on an exiting worker does not linger in the
 * process-global RocksDB registry.
 *
 * Schema changes reach a branch only through its own bound factory (`scopedTableFactory`): a
 * declaration re-asserted against the branch's store. A branch's Table classes carry the base's
 * logical name, so the Table statics (`dropTable()`, `addAttributes()`) — which resolve the global
 * schema by that name and would act on the live base table — stay refused (`assertSchemaMutable`).
 *
 * A branch's blob roots are a hard-link clone of the base's, taken with the checkpoint, so a row
 * whose blob predates the branch reads back normally and the branch allocates new file ids in its own
 * directory (harper#644).
 *
 * A branch is the checkpoint's SST content plus its own transaction-log tail. This function opens
 * only the stores; replaying the tail is `openOrCreate`'s job (branchDatabase.ts), where the
 * cross-thread claim elects exactly one replayer and awaits it before any thread may open the
 * branch — the same recovery contract a base database gets at boot, without which a process that
 * died unflushed silently rewinds the branch to its last memtable flush (harper#643).
 *
 * Pass `blobRoots` to pin the handle to the roots the branch was published with; without it the
 * store resolves them from current configuration, which is only right for a branch being created.
 */
export function openBranchDatabase(
	path: string,
	databaseName: string,
	storeName: string,
	blobRoots?: string[]
): BranchDatabase {
	assertLegalBranchName(databaseName, 'logical database name');
	assertLegalBranchName(storeName, 'store identity');
	if (!existsSync(path)) throw new Error(`Cannot open branch database: no directory at ${path}`);
	// the guards compare against env-map keys, so two spellings of one directory must not read as two
	path = realpathSync(path);
	// FIRST: the guards below read the registry, and loading is itself what populates
	// `rocksdbDatabaseEnvs`. Claiming the path ahead of this scan would make the scan skip it, which
	// also means a directory that IS a real database no longer reads as one — so the pre-open window
	// where the scan can adopt a branch directory stays open, by choice (harper#643).
	getDatabases();
	// a rival graph over one shared root store; the two callers would disagree about who may close it
	if (openBranches.has(path)) throw new Error(`Branch database at ${path} is already open`);
	// a loaded database's store is closed by `closeLoadedDatabases`, so adopting it would mean this
	// handle's `close()` tears down a live database
	if (rocksdbDatabaseEnvs.has(path)) throw new Error(`Cannot branch ${path}: it is already open as a database`);
	assertBranchIdentityAvailable(storeName);

	const tables: Tables = Object.create(null);
	// initStores opens a table's column families well before `setTable` publishes it into `tables`,
	// so the graph is not a complete record of what a failed open must release
	const openedStores: any[] = [];
	// The boot-time hydration pass has already run by the time a branch opens, so anything this open
	// queues would never be drained. It is handed to the caller instead, which is the only place that
	// knows the application's other branches and can therefore resolve targets without leaking to base.
	const queuedRelationshipsAt = relationshipsToHydrate.length;
	let rootStore: RootDatabaseKind;
	// claim the path before the open, not after: readRocksMetaDb registers the store in
	// `rocksdbDatabaseEnvs` partway through, so anything re-entering `database()` during initStores
	// would otherwise find the branch's store on an unowned path
	openBranches.set(path, undefined);
	retakeBranchIdentity(storeName);
	try {
		// before the open: table load schedules TTL, eviction and audit cleanup, which ask who owns this store
		manageThreads.markBranchStorePath(path);
		rootStore = readRocksMetaDb(path, null, databaseName, { destination: tables, storeName, openedStores });
		if (Object.values(tables).some((Table) => Table.residency))
			throw new ClientError('Cannot use sharding in application database branches', 400);
		// Pin the handle to the roots the caller proved this branch was published with, before it is
		// handed out. A row's `storageIndex` is a position in that list, so resolving through current
		// configuration instead would let an appended volume take writes at an index the branch's own
		// completion marker never recorded -- and a later change at that index would then silently
		// re-address them. `closeBranchHandles` clears the entry with the rest of the handle.
		if (blobRoots) databasePaths.set(rootStore as unknown as RootDatabase, blobRoots);
	} catch (error) {
		openBranches.delete(path);
		manageThreads.markBranchStorePath(path, false);
		releaseBranchIdentity(storeName);
		const stranded = rocksdbDatabaseEnvs.get(path);
		rocksdbDatabaseEnvs.delete(path);
		const auditCleanup = (stranded as any)?.auditStore?.stopAuditCleanup?.();
		auditCleanup?.catch((cleanupError) =>
			logger.warn(`Error retiring audit cleanup for branch database at ${path}`, cleanupError)
		);
		closeBranchHandles(path, stranded, openedStores, tables);
		throw error;
	}
	let closing: Promise<void> | undefined;
	let handleTeardownStarted = false;
	let closeFailed = false;
	const unregisterBranch = () => {
		if (openBranches.get(path) === branch) openBranches.delete(path);
		releaseBranchIdentity(storeName);
		rocksdbDatabaseEnvs.delete(path);
		manageThreads.markBranchStorePath(path, false);
	};
	const closeRemainingHandles = () => {
		const closeFailures = closeBranchHandles(path, rootStore, openedStores, tables);
		if (closeFailures.length) closeFailed = true;
		// rocksdb-js reports RocksDB's own final close failing only after releasing the database, leaving nothing to
		// retry; a database whose close-time flush failed it keeps quarantined until `shutdown()`.
		if (closeFailed) {
			const failed = `Could not close branch database '${databaseName}'`;
			const quarantined = registryEntriesAt(path).find((entry) => entry.closeError)?.closeError;
			if (quarantined)
				throw new AggregateError(closeFailures.length ? closeFailures : [new Error(quarantined)], failed);
			if ([rootStore, (rootStore as any).dbisDb, ...openedStores].some((store) => store?.status === 'open'))
				throw new AggregateError(closeFailures, failed);
			logger.warn(
				`Released branch database '${databaseName}' at ${path}: rocksdb-js finished closing it, though its close reported a failure`
			);
		}
		unregisterBranch();
	};
	const branch: BranchDatabase = {
		tables,
		rootStore,
		path,
		databaseName,
		storeName,
		openedStores,
		pendingRelationships: relationshipsToHydrate.splice(queuedRelationshipsAt),
		close() {
			// guard on the handle, not on the registrations: those are keyed by path, and a closed
			// branch frees its path, so a stale handle would otherwise tear down its successor
			if (closing) return closing;
			if (handleTeardownStarted) {
				const operation = Promise.resolve().then(closeRemainingHandles);
				const retryable = operation.catch((error) => {
					if (closing === retryable) closing = undefined;
					throw error;
				});
				closing = retryable;
				closing.catch(() => {});
				return closing;
			}
			const releaseActivation = suspendDerivedIndexActivation(rootStore);
			const commitSuspension = suspendDatabaseCommits([rootStore]);
			const deadline = Date.now() + getDatabaseCommitDrainTimeoutMilliseconds();
			let closed = false;
			const operation = commitSuspension
				.waitForDrain({ deadline, databaseName })
				.then(() => settleTableMaintenance(tables, deadline))
				.then(() => settleBranchDerivedIndexes(tables))
				.then(() => (rootStore as any).auditStore?.stopAuditCleanup?.())
				.then(() => {
					handleTeardownStarted = true;
					closeRemainingHandles();
					commitSuspension.release();
					releaseActivation();
					closed = true;
				})
				.finally(() => {
					if (!closed && !handleTeardownStarted) {
						commitSuspension.release();
						releaseActivation();
						resumeTableMaintenance(tables);
						for (const table of Object.values(tables)) refreshDerivedIndexes(table);
					} else if (!closed) {
						// Native handle teardown started, so this wrapper graph cannot safely return to service.
						permanentlySuspendDatabaseCommits([rootStore]);
						permanentlySuspendDerivedIndexActivation(rootStore);
						commitSuspension.release();
						releaseActivation();
					}
				});
			const retryable = operation.catch((error) => {
				if (closing === retryable) closing = undefined;
				throw error;
			});
			closing = retryable;
			closing.catch(() => {});
			return closing;
		},
	};
	openBranches.set(path, branch);
	return branch;
}

/**
 * Release everything a branch open created. Each table's primary store and each index is its own
 * column family, on top of the internal-dbis and audit families, so closing the root alone leaves
 * all of them behind — which is why `closeDatabase` walks them individually for a real database.
 * Two process-global registrations outlive the stores as well, neither with a lifetime of its own:
 * a storage-reclamation handler per store path, whose closure pins the now-closed store, and the
 * memoized blob roots in `databasePaths`. A real database is opened once per thread; harper#643
 * makes branch open/close routine, so both would grow with branch churn.
 */
function closeBranchHandles(
	path: string,
	rootStore?: RootDatabaseKind,
	openedStores: any[] = [],
	tables: Tables = {}
): unknown[] {
	const reclamationPaths = new Set<string>([path]);
	const closeFailures: unknown[] = [];
	const closeStore = (store: any, description: string) => {
		if (!store || store.status === 'closed') return;
		if (store.path) reclamationPaths.add(store.path);
		try {
			store.close?.();
		} catch (error) {
			logger.warn(`Error closing ${description} for branch database at ${path}`, error);
			closeFailures.push(error);
		}
	};
	// the class, before its stores: an expiration timer or a reclamation handler on a closed store
	// would otherwise keep firing against it for the life of the process
	for (const tableName in tables) {
		try {
			tables[tableName]?.cleanup?.();
		} catch (error) {
			logger.warn(`Error releasing table ${tableName} of branch database at ${path}`, error);
		}
	}
	for (const store of openedStores) closeStore(store, 'column family');
	closeStore((rootStore as any)?.dbisDb, 'attributes store');
	closeStore((rootStore as any)?.auditStore, 'audit store');
	closeStore(rootStore, 'root store');
	if (rootStore) databasePaths.delete(rootStore as RootDatabase);
	for (const reclamationPath of reclamationPaths) removeStorageReclamation(reclamationPath);
	return closeFailures;
}

/**
 * rocksdb-js's registry entries, which span every thread of the process, for the database at a canonical directory:
 * one for each way it is open (read-write, read-only, secondary).
 */
export function registryEntriesAt(canonicalPath: string): ReturnType<typeof getRegistryStatus> {
	return getRegistryStatus().filter(
		(entry) => entry.path === canonicalPath || canonicalOrSelf(entry.path) === canonicalPath
	);
}

function canonicalOrSelf(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

async function settleBranchDerivedIndexes(tables: Tables): Promise<void> {
	const attachments = new Set<any>();
	for (const tableName in tables) {
		const attachment = tables[tableName]?.derivedIndexRuntime;
		if (attachment) attachments.add(attachment);
	}
	await Promise.all([...attachments].map((attachment) => attachment.close()));
}

/** Branches are process-local, so this is shutdown, not a data operation. */
export function branchDatabasesHaveWork(): boolean {
	return openBranches.size > 0;
}

export async function closeBranchDatabases(requireClosed = false): Promise<void> {
	const results = await Promise.allSettled([...openBranches.values()].map((branch) => branch?.close()));
	const failures: unknown[] = [];
	for (const result of results) {
		if (result.status === 'rejected') {
			logger.warn('Error closing branch database during worker teardown', result.reason);
			failures.push(result.reason);
		}
	}
	if (requireClosed && failures.length > 0)
		throw new AggregateError(failures, 'Could not close every branch database during worker teardown');
}

export function resetDatabases() {
	loadedDatabases = false;
	return getDatabases();
}

interface TableDefinition {
	table: string;
	residency?: ResidencyPolicy | null;
	database?: string;
	path?: string;
	/** Kept when a peer's definition creates the table here, so every copy of a generation shares one stamp. */
	createdTime?: number;
	/** Seconds; 0 or null clears a saved value, undefined (a caller not authoring the schema) keeps it. */
	expiration?: number | null;
	eviction?: number | null;
	scanInterval?: number | null;
	/** RocksDB-only replica lifetime in seconds; 0 disables admission. LMDB always proxies. */
	replicaExpiration?: number;
	/** RocksDB-only renewal fraction in (0, 1]; 1 never renews. */
	replicaRefreshFraction?: number;
	audit?: boolean;
	sealed?: boolean;
	splitSegments?: boolean;
	replicate?: boolean;
	randomAccessFields?: boolean;
	trackDeletes?: boolean;
	attributes: any[];
	schemaDefined?: boolean;
	schemaRelationshipsDefined?: boolean;
	origin?: string;
	description?: string;
	properties?: Record<string, any>;
	hidden?: boolean;
	// default Cache-Control for anonymous REST reads; null = schema explicitly has none (clears a
	// prior value on reload), undefined = caller is not schema-defining (leave the current value)
	cacheControl?: string | null;
	/** Internal: this declaration came from the application owned by the current dedicated worker. */
	isolatedApplicationOwner?: boolean;
	fullTextIndexes?: FullTextDefinition[];
	fullTextFields?: string[];
}
/**
 * Ensure that we have this database object (that holds a set of tables) set up
 * @param databaseName
 * @returns
 */
function ensureDB(databaseName) {
	let dbTables = databases[databaseName];
	if (!dbTables) {
		warnPrototypeName('database', databaseName);
		if (databaseName === 'data')
			// preserve the data tables objet
			dbTables = databases[databaseName] = tables;
		else if (databaseName === 'system')
			// make system non-enumerable
			Object.defineProperty(databases, 'system', {
				value: (dbTables = Object.create(null)),
				configurable: true, // no enum
			});
		else {
			dbTables = databases[databaseName] = Object.create(null);
		}
	}
	if (definedDatabases && !definedDatabases.has(databaseName)) {
		const definedTables = new Set<string>(); // we create this so we can determine what was found in a reset and remove any removed dbs/tables
		dbTables[DEFINED_TABLES] = definedTables;
		definedDatabases.set(databaseName, definedTables);
	}
	return dbTables;
}
/**
 * Set the table class into the database's tables object
 * @param tables
 * @param tableName
 * @param Table
 * @returns
 */
function setTable(tables, tableName, Table) {
	warnPrototypeName('table', tableName);
	tables[tableName] = Table;
	return Table;
}
const warnedPrototypeNames = new Set<string>();
/** A database or table with such a name predates the refusal of new ones; it loads, and the operator should drop it. */
function warnPrototypeName(kind: 'database' | 'table', name: string) {
	if (!(PROTOTYPE_POLLUTING_NAMES as readonly string[]).includes(name)) return;
	const key = `${kind}:${name}`;
	if (warnedPrototypeNames.has(key)) return;
	warnedPrototypeNames.add(key);
	logger.warn(`A ${kind} is named '${name}', an object prototype key; drop it and recreate it under another name`);
}
/**
 * Resolve the directory that holds (or would hold) a database's storage, from the databases
 * config, storage path config/env, or the hdb root — without opening anything. This is the
 * parent directory selection used by `database()`; a RocksDB database lives at
 * `join(resolveDatabaseStorageRoot(...), databaseName)`.
 */
export function resolveDatabaseStorageRoot(databaseName: string, tableName?: string): string {
	const databaseConfig = envGet(CONFIG_PARAMS.DATABASES) || {};
	if (process.env.SCHEMAS_DATA_PATH) {
		databaseConfig.data = { path: process.env.SCHEMAS_DATA_PATH };
	}

	const tablePath = tableName && databaseConfig[databaseName]?.tables?.[tableName]?.path;

	const hdbBasePath = getHdbBasePath();
	const databasePath =
		tablePath ||
		databaseConfig[databaseName]?.path ||
		process.env.STORAGE_PATH ||
		getConfigPath(CONFIG_PARAMS.STORAGE_PATH) ||
		(hdbBasePath && existsSync(join(hdbBasePath, DATABASES_DIR_NAME))
			? join(hdbBasePath, DATABASES_DIR_NAME)
			: hdbBasePath
				? join(hdbBasePath, LEGACY_DATABASES_DIR_NAME)
				: undefined);

	if (!databasePath) {
		throw new Error(
			`Unable to determine database storage path. Ensure STORAGE_PATH, HDB_ROOT, or a valid config path is set.`
		);
	}
	return databasePath;
}

/**
 * Resolve the directory path of a RocksDB database (whether or not it exists or is loaded).
 */
export function resolveDatabasePath(databaseName: string): string {
	return join(resolveDatabaseStorageRoot(databaseName), databaseName);
}

/** Whether a database has storage on disk, loaded on this thread or not (RocksDB directory or LMDB file). */
export function databaseStorageExists(databaseName: string): boolean {
	const databasePath = resolveDatabasePath(databaseName);
	return existsSync(databasePath) || existsSync(databasePath + '.mdb');
}

/**
 * Get root store for a database
 * @param options
 * @returns
 */
export function database({ database: databaseName, table: tableName }) {
	return openDatabaseRoot({ database: databaseName, table: tableName });
}

/**
 * Open a database root. Destructive DDL uses the internal bypass only after it owns the database's
 * drop-preparation fence; public callers must continue to fail while that fence is held.
 */
function openDatabaseRoot(
	{ database: databaseName, table: tableName }: { database: string; table?: string },
	{ allowPreparedDrop = false }: { allowPreparedDrop?: boolean } = {}
) {
	if (!databaseName) databaseName = DEFAULT_DATABASE_NAME;
	// by name too, so the drop bypass below cannot reach a closing graph either
	if (closingDatabaseNames.has(databaseName) || (!allowPreparedDrop && incompleteCloseNamed(databaseName)))
		throw new DatabaseClosingError(databaseName);
	getDatabases();
	if (!allowPreparedDrop) assertDatabaseResidencyAvailable(databaseName);
	let definedDatabase = definedDatabases.get(databaseName);
	if ((definedDatabase as any)?.rootStore) {
		const rootStore = (definedDatabase as any).rootStore;
		if (!allowPreparedDrop && databaseRootUnavailable(rootStore.path))
			throw new DatabaseClosingError(databaseName, true, databaseResidencyBlockReason(databaseName));
		return rootStore;
	}
	const databaseConfig = envGet(CONFIG_PARAMS.DATABASES) || {};
	if (process.env.SCHEMAS_DATA_PATH) {
		databaseConfig.data = { path: process.env.SCHEMAS_DATA_PATH };
	}
	const tablePath = tableName && databaseConfig[databaseName]?.tables?.[tableName]?.path;
	const databasePath = resolveDatabaseStorageRoot(databaseName, tableName);
	if (!allowPreparedDrop && configuredDropPendingWithin(databasePath, databaseConfig))
		throw new DatabaseClosingError(databaseName, true);
	// A configured path is a scan root, not an exact database path, so an unresolved alias can
	// target any child store. Keep first-open fenced until the destructive operation completes.
	if (!allowPreparedDrop && databaseConfig[databaseName]?.path) {
		const blockedRestores = scanBlockedRestores(databasePath);
		if (blockedRestores.length > 0) {
			const error: any = new Error(
				`Database '${databaseName}' shares a configured path with an ${blockedRestores[0][1]} restore of '${blockedRestores[0][0]}'; complete that restore before reopening it`
			);
			error.statusCode = 409;
			throw error;
		}
		if (databaseDropPreparedWithin(databasePath)) throw new DatabaseClosingError(databaseName, true);
		if (scanBlockedDatabaseDrops(databasePath).length > 0) {
			const error: any = new Error(
				`Database '${databaseName}' shares a configured path with an incomplete drop; retry drop_database to recover it`
			);
			error.statusCode = 409;
			throw error;
		}
	}

	let rootStore: RootDatabaseKind;
	const useRocksdb = (process.env.HARPER_STORAGE_ENGINE || envGet(CONFIG_PARAMS.STORAGE_ENGINE)) !== 'lmdb';
	const path = useRocksdb
		? join(databasePath, tablePath ? tableName : databaseName)
		: join(databasePath, `${tablePath ? tableName : databaseName}.mdb`);
	if (!allowPreparedDrop && databaseRootUnavailable(path))
		throw new DatabaseClosingError(databaseName, true, databaseResidencyBlockReason(databaseName));
	throwIfBlockedByRestore(path, databaseName);
	ensureDB(databaseName);
	definedDatabase = definedDatabases.get(databaseName);
	if (useRocksdb) {
		// the scan is not the only way to reach a branch's directory: a branch leaves its store in
		// `rocksdbDatabaseEnvs`, so without this an on-demand open would staple it onto
		// `definedDatabases` and the next `closeDatabase` would close it under the live handle
		if (isOpenBranchPath(path)) {
			const error: any = new Error(`Database '${databaseName}' is open as a scope-private branch`);
			error.statusCode = 409;
			throw error;
		}
		rootStore = rocksdbDatabaseEnvs.get(path);
		if (!rootStore || rootStore.status === 'closed') {
			// A create_table/create_database must not resurrect a database a restore is rewriting or left
			// half-purged, and the scan-time checks do not cover this path. The lock spans the check and
			// the open, so a restore cannot claim the directory between them.
			rootStore = withRestoreExclusion(
				path,
				() => {
					// re-read under the lock: the pre-check above may no longer hold
					if (databaseDropMarkerPresent(path)) throwBlockedByDrop(databaseName);
					return openRocksRoot(path) as any;
				},
				(state) => {
					throwBlockedByRestore(databaseName, state);
				}
			);
			rocksdbDatabaseEnvs.set(path, rootStore as any);
		}
	} else {
		rootStore = lmdbDatabaseEnvs.get(path);
		if (!rootStore || rootStore.status === 'closed') {
			// TODO: validate database name
			// A restore never targets LMDB, but a drop takes this same lock and publishes its marker.
			rootStore = withRestoreExclusion(
				path,
				() => {
					if (databaseDropMarkerPresent(path)) throwBlockedByDrop(databaseName);
					const envInit = new OpenEnvironmentObject(path, isReadOnlyMode());
					return openLmdb(envInit) as any;
				},
				(state) => {
					throwBlockedByRestore(databaseName, state);
				}
			);
			lmdbDatabaseEnvs.set(path, rootStore as any);
		}
	}
	if (!rootStore.auditStore) {
		// the audit store's open consults the cluster's new-root fence, which never fences `system`
		(rootStore as any).databaseName ??= databaseName;
		rootStore.auditStore = openAuditStore(rootStore as any);
	}
	if (definedDatabase) (definedDatabase as any).rootStore = rootStore;
	return rootStore;
}
/**
 * Load a scanned database root unless a restore or a drop has claimed it. Both markers are read
 * inside the exclusion: the scan samples the blocked sets once, so one published mid-scan is only
 * visible to a re-read under the lock, and the drop protocol takes the same lock a restore does.
 *
 * Both engines go through this. Restores never target LMDB, but `dropDatabase` locks and marks LMDB
 * roots exactly as it does RocksDB ones, so the scan's drop pre-check is the same check-then-act
 * there and is closed the same way.
 */
function openUnlessBlocked(rootPath: string, dbName: string, load: () => void): void {
	// a sibling root the closing graph never loaded is skipped by name
	if (databaseRootClosing(rootPath) || closingDatabaseNames.has(dbName) || incompleteCloseNamed(dbName)) return;
	// A root already in the engine map needs no exclusion: `load` then only re-runs `initStores` and
	// never opens the directory, and a restore has to close the live handle first anyway (its close
	// broadcast and `verifyDatabaseClosed` own that). Taking the lock here would make every rescan on
	// every thread contend with drop and restore, which claim it once and do not wait.
	if (rocksdbDatabaseEnvs.has(rootPath) || lmdbDatabaseEnvs.has(rootPath)) return void load();
	withRestoreExclusion(
		rootPath,
		() => {
			if (databaseDropMarkerPresent(rootPath)) {
				logger.warn(`Not loading database '${dbName}': an incomplete drop must be rerun`);
				return undefined;
			}
			return load();
		},
		(state) => {
			// a drop holds this lock exclusively too, so 'in-progress' cannot be attributed to a restore
			logger.warn(
				`Not loading database '${dbName}': ${state === 'in-progress' ? 'a restore or drop is in progress' : state === 'pending' ? 'a restore has reserved it' : 'an incomplete restore must be rerun'}`
			);
			return undefined;
		}
	);
}

function throwBlockedByDrop(databaseName: string): never {
	const error: any = new Error(`Database '${databaseName}' has an incomplete drop; retry drop_database to recover it`);
	error.statusCode = 409;
	throw error;
}

function throwBlockedByRestore(databaseName: string, restoreState: BlockedRestoreState): never {
	const error: any = new Error(
		restoreState === 'in-progress'
			? `Database '${databaseName}' is being restored or dropped; retry when that completes`
			: restoreState === 'pending'
				? `Database '${databaseName}' is reserved by a restore that has not finished; it loads once that restore completes or is cancelled`
				: `Database '${databaseName}' has an incomplete restore; rerun restore_backup to recover it`
	);
	error.statusCode = 409;
	throw error;
}

/**
 * The fast pre-check both engines still run before taking the exclusion. It is check-then-act by
 * construction, which is why every open — scan and on-demand, both engines — also runs under
 * {@link withRestoreExclusion}. It survives because it answers a plainly blocked caller with a clear
 * 409 without paying for a lock.
 */
function throwIfBlockedByRestore(dbPath: string, databaseName: string): void {
	if (databaseDropMarkerPresent(dbPath)) throwBlockedByDrop(databaseName);
	const restoreState = checkRestoreState(dbPath);
	if (restoreState !== 'clear') throwBlockedByRestore(databaseName, restoreState);
}

/** Where an operation would answer 404 for a database a restore or an unfinished drop keeps unloaded, it names the hold. */
export function throwIfUnloadedDatabaseHeldByRestore(databaseName: string): void {
	if (!databaseName || databaseName === '.' || databaseName === '..' || /[/\\\0]/.test(databaseName)) return;
	throwIfBlockedByRestore(resolveDatabasePath(databaseName), databaseName);
}

function lockDatabaseForDrop(
	dbPath: string,
	databaseName: string,
	held: DatabaseDropLock[],
	blobDatabaseName = databaseName,
	blobPaths = getBlobPathsForDatabaseName(blobDatabaseName)
): void {
	if (held.some((lock) => lock.dbPath === dbPath)) return;
	try {
		held.push(beginDatabaseDrop(dbPath, databaseName, blobDatabaseName, blobPaths));
	} catch (error) {
		const cleanupFailures = [];
		for (const lock of held.splice(0)) {
			try {
				cancelDatabaseDrop(lock);
			} catch (cleanupError) {
				cleanupFailures.push(cleanupError);
			}
		}
		if (cleanupFailures.length > 0)
			throw new AggregateError([error, ...cleanupFailures], `Could not cancel database drop '${databaseName}'`);
		throw error;
	}
}

function releaseDatabaseDropLocks(locks: DatabaseDropLock[], retainMarkers: boolean): void {
	const failures = [];
	while (locks.length > 0) {
		try {
			const lock = locks.shift()!;
			if (retainMarkers) abandonDatabaseDrop(lock);
			else cancelDatabaseDrop(lock);
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length > 0) throw new AggregateError(failures, 'Could not release database drop locks');
}

function inferDropBlobDatabaseName(databaseName: string, rootPath: string): string {
	const schemaConfigs = envGet(CONFIG_PARAMS.DATABASES) || {};
	const databaseConfig = schemaConfigs[databaseName];
	const normalizedRootPath = resolve(rootPath);
	for (const [tableName, tableConfig] of Object.entries(databaseConfig?.tables || {}) as [string, any][]) {
		if (!tableConfig?.path) continue;
		if (
			[resolve(tableConfig.path, tableName), resolve(tableConfig.path, `${tableName}.mdb`)].includes(normalizedRootPath)
		)
			return databaseName;
	}
	if (resolve(dirname(rootPath)) === resolve(getBaseSchemaPath(), databaseName)) return databaseName;

	const physicalName = basename(rootPath).replace(/\.mdb$/, '');
	const rootDirectory = resolve(dirname(rootPath));
	if (databaseConfig?.path && resolve(databaseConfig.path) === rootDirectory) {
		if (!schemaConfigs[physicalName]?.path) return physicalName;
		for (const [configuredName, configured] of Object.entries(schemaConfigs) as [string, any][]) {
			if (configured?.path && resolve(configured.path) === rootDirectory) return configuredName;
		}
	}
	try {
		const storageRoot = resolveDatabaseStorageRoot(databaseName);
		if ([resolve(storageRoot, databaseName), resolve(storageRoot, `${databaseName}.mdb`)].includes(normalizedRootPath))
			return databaseName;
	} catch {}
	return physicalName;
}

const incompleteDatabaseDropStores = new Map<string, RootDatabaseKind>();

function rememberIncompleteDatabaseClose(
	databaseNames: Iterable<string>,
	rootStores: Set<any>,
	retry: () => Promise<void>
): void {
	const names = new Set(databaseNames);
	const normalizedPaths = [...new Set([...rootStores].map((rootStore) => resolve(rootStore.path)))];
	const incompleteClose: IncompleteDatabaseClose = {
		databaseNames: names,
		rootPaths: normalizedPaths,
		rootStores,
		retry,
	};
	for (const rootPath of normalizedPaths) incompleteDatabaseCloses.set(rootPath, incompleteClose);
	logger.warn(
		`Database '${[...names].join("', '")}' handles remain partially closed on this worker; the affected roots stay unavailable until drop_database is retried or the worker restarts`,
		normalizedPaths
	);
}

function incompleteDatabaseClosePaths(databaseName: string): string[] {
	const rootPaths = new Set<string>();
	for (const incompleteClose of new Set(incompleteDatabaseCloses.values())) {
		if (!incompleteClose.databaseNames.has(databaseName)) continue;
		for (const rootPath of incompleteClose.rootPaths) rootPaths.add(rootPath);
	}
	return [...rootPaths];
}

function recordedWrappersSettled(incompleteClose: IncompleteDatabaseClose): boolean {
	for (const rootStore of incompleteClose.rootStores) {
		if (ownedRocksStores.has(rootStore.path) || drainingOwnedStores.has(rootStore.path)) return false;
	}
	return true;
}

async function retryIncompleteDatabaseClose(rootPath: string): Promise<void> {
	const incompleteClose = incompleteDatabaseCloses.get(resolve(rootPath));
	if (!incompleteClose) return;
	if (!incompleteClose.task) {
		const operation = incompleteClose.retry().then(() => {
			if (!recordedWrappersSettled(incompleteClose))
				throw new DatabaseClosingError([...incompleteClose.databaseNames][0] ?? incompleteClose.rootPaths[0]);
			for (const path of incompleteClose.rootPaths) {
				if (incompleteDatabaseCloses.get(path) === incompleteClose) incompleteDatabaseCloses.delete(path);
			}
		});
		let retryable: Promise<void>;
		retryable = operation.catch((error) => {
			if (incompleteClose.task === retryable) incompleteClose.task = undefined;
			throw error;
		});
		incompleteClose.task = retryable;
	}
	await incompleteClose.task;
}

async function destroyIncompleteDatabaseRoot(rootPath: string): Promise<void> {
	const rootStore = incompleteDatabaseDropStores.get(rootPath);
	if (!rootStore || !existsSync(rootPath)) {
		incompleteDatabaseDropStores.delete(rootPath);
		await rm(rootPath, { recursive: true, force: true });
		return;
	}
	if (rootStore instanceof RocksDatabase) {
		if (rootStore.status === 'open') {
			await (rootStore as any).dbisDb?.close?.();
			await rootStore.close();
		}
		await rootStore.destroy();
		ownedRocksStores.delete(rootPath);
	} else {
		await rootStore.close();
		await rm(rootPath, { force: true });
	}
	incompleteDatabaseDropStores.delete(rootPath);
}

async function resumeIncompleteDatabaseDrop(databaseName: string, rootPaths: Iterable<string>): Promise<void> {
	const dropLocks: DatabaseDropLock[] = [];
	let destructiveWorkStarted = false;
	try {
		const paths = new Set(rootPaths);
		for (const rootPath of paths) await retryIncompleteDatabaseClose(rootPath);
		if (
			getRegistryStatus().some(
				(entry) => paths.has(entry.path) && entry.refCount > 0 && !incompleteDatabaseDropStores.has(entry.path)
			)
		)
			throw new DatabaseClosingError(databaseName, true);
		for (const rootPath of paths)
			lockDatabaseForDrop(rootPath, databaseName, dropLocks, inferDropBlobDatabaseName(databaseName, rootPath));
		destructiveWorkStarted = true;
		for (const lock of dropLocks) await destroyIncompleteDatabaseRoot(lock.dbPath);
		await deleteBlobPaths(dropLocks.flatMap((lock) => lock.blobPaths));
		while (dropLocks.length > 0) completeDatabaseDrop(dropLocks.shift()!);
	} finally {
		releaseDatabaseDropLocks(dropLocks, destructiveWorkStarted);
	}
}

/**
 * Delete the database
 * @param databaseName
 */
export async function dropDatabase(databaseName, requestedRootPaths: Iterable<string> = []) {
	if (!databases[databaseName]) {
		const rootPaths = new Set(requestedRootPaths);
		if (rootPaths.size === 0) throw new Error('Database does not exist');
		return resumeIncompleteDatabaseDrop(databaseName, rootPaths);
	}
	const { databaseNames, dbTables, rootStores } = collectDatabaseGraph(databaseName);

	const dropLocks: DatabaseDropLock[] = [];
	let releaseDerivedIndexActivation: (() => void) | undefined;
	let destructiveWorkStarted = false;
	let dropCompleted = false;
	try {
		if (rootStores.size === 0) {
			rootStores.add(openDatabaseRoot({ database: databaseName }, { allowPreparedDrop: true }));
		}
		const blobStorageByRootPath = new Map(
			[...rootStores].map((rootStore) => [
				rootStore.path,
				{
					databaseName: rootStore.databaseName ?? databaseName,
					paths: getRootBlobPathsForDB(rootStore as RootDatabase),
				},
			])
		);
		for (const rootPath of new Set([...requestedRootPaths, ...blobStorageByRootPath.keys()])) {
			const blobStorage = blobStorageByRootPath.get(rootPath);
			const blobDatabaseName = blobStorage?.databaseName ?? inferDropBlobDatabaseName(databaseName, rootPath);
			lockDatabaseForDrop(
				rootPath,
				databaseName,
				dropLocks,
				blobDatabaseName,
				blobStorage?.paths ?? getBlobPathsForDatabaseName(blobDatabaseName)
			);
		}
		const openedRootPaths = new Set([...rootStores].map((rootStore) => rootStore.path));
		const detachedRootPaths = dropLocks.map((lock) => lock.dbPath).filter((rootPath) => !openedRootPaths.has(rootPath));
		const detachedRootPathSet = new Set(detachedRootPaths);
		const detachedRootHasForeignHandle = () =>
			getRegistryStatus().some(
				(entry) =>
					detachedRootPathSet.has(entry.path) && entry.refCount > 0 && !incompleteDatabaseDropStores.has(entry.path)
			);
		if (detachedRootHasForeignHandle()) throw new DatabaseClosingError(databaseName, true);
		releaseDerivedIndexActivation = await settleDatabaseDerivedIndexes(dbTables, true, rootStores);
		destructiveWorkStarted = true;
		for (const rootStore of rootStores) {
			lmdbDatabaseEnvs.delete(rootStore.path);
			rocksdbDatabaseEnvs.delete(rootStore.path);
		}

		for (const [tableName, table] of Object.entries(dbTables)) {
			databaseEventsEmitter.emit('dropTable', (table as any).tableName ?? tableName, (table as any).databaseName);
		}

		for (const name of databaseNames) {
			if (name === 'data') {
				for (const tableName in tables) {
					delete tables[tableName];
				}
				delete tables[DEFINED_TABLES];
			}
			delete databases[name];
			definedDatabases?.delete(name);
			databaseEventsEmitter.emit('dropDatabase', name);
		}

		const closedStores = new Set<any>();
		for (const table of Object.values(dbTables) as any[]) {
			if (!(table?.primaryStore?.rootStore instanceof RocksDatabase)) continue;
			for (const store of [...Object.values(table.indices || {}), table.primaryStore] as any[]) {
				if (!store || closedStores.has(store)) continue;
				closedStores.add(store);
				await store.close?.();
			}
		}

		for (const rootStore of rootStores) {
			await rootStore.auditStore?.stopAuditCleanup?.();
			removeStorageReclamation(rootStore.path);
			if (!(rootStore instanceof RocksDatabase)) {
				await rootStore.close();
				await rm(rootStore.path, { force: true });
			} else if (rootStore.status === 'open') {
				await (rootStore as any).dbisDb?.close?.();
				await rootStore.close();
				// destroy() closes every wrapper still open on the root, so the owned list needs no drain
				await rootStore.destroy();
				ownedRocksStores.delete(rootStore.path);
			}
		}
		if (detachedRootHasForeignHandle()) throw new DatabaseClosingError(databaseName, true);
		for (const rootPath of detachedRootPaths) await rm(rootPath, { recursive: true, force: true });

		await deleteBlobPaths(dropLocks.flatMap((lock) => lock.blobPaths));
		while (dropLocks.length > 0) completeDatabaseDrop(dropLocks.shift()!);
		dropCompleted = true;
	} finally {
		if (destructiveWorkStarted) {
			for (const rootStore of rootStores) databasePaths.delete(rootStore as RootDatabase);
			for (const rootStore of rootStores) {
				if (databaseDropMarkerPresent(rootStore.path)) incompleteDatabaseDropStores.set(rootStore.path, rootStore);
			}
			if (!dropCompleted) {
				permanentlySuspendDatabaseCommits(rootStores);
				for (const rootStore of rootStores) permanentlySuspendDerivedIndexActivation(rootStore);
			}
		}
		releaseDerivedIndexActivation?.();
		releaseDatabaseDropLocks(dropLocks, destructiveWorkStarted);
	}
}

const warnedReservedDirs = new Set<string>();

/** The scan skips the reserved restore directory silently; say so when it looks like a database someone expects to load. */
function warnIfReservedDirLooksLikeDatabase(reservedDir: string): void {
	if (!isMainThread || warnedReservedDirs.has(reservedDir)) return;
	let names: string[];
	try {
		names = readdirSync(reservedDir);
	} catch {
		return;
	}
	if (!names.includes('CURRENT') || !names.some((name) => name.startsWith('MANIFEST-'))) return;
	warnedReservedDirs.add(reservedDir);
	logger.warn(
		`'${reservedDir}' is a reserved directory and is never loaded as a database, but it contains a RocksDB database; rename it to load that data`
	);
}

const databaseDropPreparationTasks = new Map<string, { id: string; task: Promise<void>; rootPaths: string[] }>();

function addPhysicalDatabaseRoots(directory: string, rootPaths: Set<string>): void {
	if (!existsSync(directory)) return;
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.name === RESTORE_META_DIR) {
			warnIfReservedDirLooksLikeDatabase(join(directory, entry.name));
			continue;
		}
		if (entry.name === BRANCH_ROOT_DIR || entry.name.endsWith(MIGRATING_DIR_SUFFIX)) continue;
		const rootPath = join(directory, entry.name);
		if (entry.isFile()) {
			if (extname(entry.name).toLowerCase() === '.mdb') rootPaths.add(rootPath);
			continue;
		}
		if (!entry.isDirectory()) continue;
		try {
			const files = readdirSync(rootPath, { withFileTypes: true });
			if (
				files.find((file) => file.name === 'CURRENT')?.isFile() &&
				files.some((file) => file.name.startsWith('MANIFEST-'))
			)
				rootPaths.add(rootPath);
		} catch (error) {
			if (!('code' in error && error.code === 'ENOENT')) throw error;
		}
	}
}

function databaseDropRecoveryGraphPaths(databaseName: string, incompleteRootPaths: string[]): string[] {
	const rootPaths = new Set(incompleteRootPaths);
	if (incompleteRootPaths.length === 0) return [];
	const databaseConfig = (envGet(CONFIG_PARAMS.DATABASES) || {})[databaseName];
	if (databaseConfig?.path) addPhysicalDatabaseRoots(databaseConfig.path, rootPaths);
	addPhysicalDatabaseRoots(join(getBaseSchemaPath(), databaseName), rootPaths);
	for (const [tableName, tableConfig] of Object.entries(databaseConfig?.tables || {}) as [string, any][]) {
		if (!tableConfig?.path) continue;
		for (const rootPath of [join(tableConfig.path, tableName), join(tableConfig.path, `${tableName}.mdb`)]) {
			if (existsSync(rootPath)) rootPaths.add(rootPath);
		}
	}
	try {
		const storageRoot = resolveDatabaseStorageRoot(databaseName);
		for (const rootPath of [join(storageRoot, databaseName), join(storageRoot, `${databaseName}.mdb`)]) {
			if (existsSync(rootPath)) rootPaths.add(rootPath);
		}
	} catch {}
	return [...rootPaths];
}

function incompleteDatabaseDropPaths(databaseName: string): string[] {
	const directories = new Set<string>();
	try {
		directories.add(resolveDatabaseStorageRoot(databaseName));
	} catch {}
	directories.add(join(getBaseSchemaPath(), databaseName));
	const databaseConfig = (envGet(CONFIG_PARAMS.DATABASES) || {})[databaseName];
	if (databaseConfig?.path) directories.add(databaseConfig.path);
	for (const tableConfig of Object.values(databaseConfig?.tables || {}) as any[]) {
		if (tableConfig?.path) directories.add(tableConfig.path);
	}
	const rootPaths = new Set<string>();
	for (const directory of directories) {
		for (const drop of scanBlockedDatabaseDrops(directory)) {
			if (drop.databaseName === databaseName) rootPaths.add(drop.rootPath);
		}
	}
	return [...rootPaths];
}

export function databaseDropRecoveryPending(databaseName: string): boolean {
	return incompleteDatabaseDropPaths(databaseName).length > 0 || incompleteDatabaseClosePaths(databaseName).length > 0;
}

export function databaseDropPreparationTargets(databaseName: string): {
	rootPaths: string[];
} {
	getDatabases();
	const incompleteRootPaths = [
		...new Set([...incompleteDatabaseDropPaths(databaseName), ...incompleteDatabaseClosePaths(databaseName)]),
	];
	const recoveryRootPaths = databaseDropRecoveryGraphPaths(databaseName, incompleteRootPaths);
	if (!databases[databaseName]) {
		if (recoveryRootPaths.length > 0) return { rootPaths: recoveryRootPaths };
		throw new Error(`Database '${databaseName}' does not exist`);
	}
	const graph = collectDatabaseGraph(databaseName);
	if (graph.rootStores.size === 0) graph.rootStores.add(openDatabaseRoot({ database: databaseName }));
	return {
		rootPaths: [...new Set([...recoveryRootPaths, ...[...graph.rootStores].map((rootStore) => rootStore.path)])],
	};
}

/** Every name this thread has loaded over one of `rootPaths`, whichever alias it was loaded under. */
function loadedDatabaseNamesAt(rootPaths: Iterable<string>): string[] {
	const resolvedPaths = new Set([...rootPaths].map((path) => resolve(path)));
	const atPath = (rootStore: any) => rootStore?.path !== undefined && resolvedPaths.has(resolve(rootStore.path));
	return Object.keys(databases).filter(
		(name) =>
			atPath((definedDatabases?.get(name) as any)?.rootStore) ||
			Object.values(databases[name]).some((table: any) => atPath(table?.primaryStore?.rootStore))
	);
}

/**
 * What a restore of the directory at `rootPath` must fence and close on this thread. A thread may have
 * loaded that directory only under a sibling alias, so the names are found by path, not by the name the
 * restore was requested under; and blob saves and reclamation are keyed by each root's own
 * `databaseName`, so every name and root identity that closes, detached roots included, is fenced.
 */
export function restoreCloseTargets(
	databaseName: string,
	rootPath?: string
): { databaseNames: string[]; blobDatabaseNames: string[] } {
	const databaseNames = new Set(rootPath === undefined ? [] : loadedDatabaseNamesAt([rootPath]));
	if (databases[databaseName]) databaseNames.add(databaseName);
	const blobDatabaseNames = new Set([databaseName]);
	if (rootPath !== undefined)
		for (const rootStore of registeredRootsAt(rootPath))
			if (rootStore.databaseName) blobDatabaseNames.add(rootStore.databaseName);
	for (const name of databaseNames) {
		const graph = collectDatabaseGraph(name);
		for (const graphName of graph.databaseNames) blobDatabaseNames.add(graphName);
		for (const rootStore of graph.rootStores) if (rootStore.databaseName) blobDatabaseNames.add(rootStore.databaseName);
	}
	return { databaseNames: [...databaseNames], blobDatabaseNames: [...blobDatabaseNames] };
}

export function prepareDatabaseDrop(
	databaseName: string,
	preparationId: string,
	ownerThreadId: number,
	requestedRootPaths: Iterable<string> = []
): Promise<void> {
	const existing = databaseDropPreparationTasks.get(databaseName);
	if (existing?.id === preparationId) return existing.task;
	const rootPaths = new Set(requestedRootPaths);
	if (databases[databaseName]) {
		const graph = collectDatabaseGraph(databaseName);
		for (const rootStore of graph.rootStores) rootPaths.add(rootStore.path);
	}
	const names = loadedDatabaseNamesAt(rootPaths);
	const paths = [...rootPaths];
	claimDatabaseDropPreparations(paths, preparationId, ownerThreadId, databaseName);
	const task = (async () => {
		const failures: unknown[] = [];
		for (const rootPath of paths) {
			try {
				await retryIncompleteDatabaseClose(rootPath);
			} catch (error) {
				failures.push(error);
			}
		}
		for (const name of names) {
			try {
				await closeDatabase(name, { requireClosed: true });
			} catch (error) {
				failures.push(error);
			}
		}
		for (const rootPath of paths) {
			if (!incompleteDatabaseDropStores.has(rootPath)) continue;
			try {
				await destroyIncompleteDatabaseRoot(rootPath);
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length > 0)
			throw new AggregateError(failures, `Could not prepare database '${databaseName}' for drop`);
	})();
	databaseDropPreparationTasks.set(databaseName, { id: preparationId, task, rootPaths: paths });
	for (const rootPath of paths) trackDatabaseDropPreparationTask(rootPath, preparationId, task);
	return task;
}

export async function completeDatabaseDropPreparation(
	databaseName: string,
	preparationId: string,
	requestedRootPaths: Iterable<string> = []
): Promise<void> {
	const existing = databaseDropPreparationTasks.get(databaseName);
	if (existing?.id === preparationId) {
		try {
			await existing.task;
		} catch {
			// Preparation already reported this failure to the strict broadcaster.
		}
		databaseDropPreparationTasks.delete(databaseName);
	}
	releaseDatabaseDropPreparations(existing?.rootPaths ?? requestedRootPaths, preparationId);
}

async function closeDatabaseStores(
	databaseName: string,
	dbTables: Record<string, any>,
	rootStores: Set<any>,
	requireClosed: boolean
): Promise<unknown[]> {
	const rootStorePaths: string[] = [];
	const closeFailures: unknown[] = [];
	const closeStore = async (store: any, description: string) => {
		if (!store || store.status === 'closed') return true;
		try {
			await store.close?.();
			return true;
		} catch (error) {
			logger.warn(`Error closing ${description} while closing database ${databaseName}:`, error);
			closeFailures.push(error);
			return false;
		}
	};
	const lmdbRootStores = new Set([...rootStores].filter((rootStore) => !(rootStore instanceof RocksDatabase)));
	for (const tableName in dbTables) {
		const table: any = dbTables[tableName];
		if (!table?.primaryStore || lmdbRootStores.has(table.primaryStore.rootStore)) continue;
		const tableIdentity = `${table.databaseName ?? databaseName}.${table.tableName ?? tableName}`;
		for (const indexName in table.indices || {}) {
			await closeStore(table.indices[indexName], `index ${tableIdentity}.${indexName}`);
		}
		await closeStore(table.primaryStore, `table ${tableIdentity}`);
	}
	for (const rootStore of rootStores) {
		removeStorageReclamation(rootStore.path);
		databasePaths.delete(rootStore as RootDatabase);
		let rootClosed = rootStore.status === 'closed';
		if (!lmdbRootStores.has(rootStore)) {
			const closeOwned = () => closeOwnedStores(rootStore.path, (store) => closeStore(store, 'replaced store'));
			await closeOwned();
			await closeStore(rootStore.dbisDb, 'attributes store');
			rootClosed = await closeStore(rootStore, 'root store');
			// a backstop for any wrapper registered on this root after the first pass
			await closeOwned();
		} else if (!rootClosed) rootClosed = await closeStore(rootStore, 'root store');
		if (rootClosed || !requireClosed) rootStorePaths.push(rootStore.path);
	}
	for (const path of rootStorePaths) {
		lmdbDatabaseEnvs.delete(path);
		rocksdbDatabaseEnvs.delete(path);
	}
	return closeFailures;
}

/**
 * Close a database's store handles on this thread and unregister every alias sharing those roots,
 * without touching files. Other threads keep their handles, and a later catalog rescan on any thread can
 * reopen the directory. A caller that copies or rewrites it, as restore does, holds its restore lock
 * (`acquireRestoreLock`) from before this call until done, and on RocksDB first sees the process-wide
 * registry hold no handle on it (`verifyDatabaseClosed`). With
 * `requireClosed`, any handle failure rejects and leaves the affected wrappers permanently fenced
 * for an explicit retry. Closing an LMDB environment closes every DBI and alias that shares it.
 */
export async function closeDatabase(
	databaseName: string,
	{ requireClosed = false }: { requireClosed?: boolean } = {}
): Promise<boolean> {
	if (!databases[databaseName]) return false;
	return closeDatabaseGraph(databaseName, collectDatabaseGraph(databaseName), requireClosed);
}

export function prepareLmdbCompaction(
	databaseName: string,
	rootStore: LMDBRootDatabase
): (() => Promise<boolean>) | undefined {
	const graph = collectDatabaseGraph(databaseName);
	if (graph.rootStores.size !== 1 || !graph.rootStores.has(rootStore) || databaseUsesRootStore('system', rootStore))
		return;
	const { dev, ino } = statSync(rootStore.path, { bigint: true });
	for (const otherRoot of lmdbDatabaseEnvs.values()) {
		if (otherRoot === rootStore) continue;
		const other = statSync(otherRoot.path, { bigint: true, throwIfNoEntry: false });
		if (other?.dev === dev && other.ino === ino) return;
	}
	return () => closeDatabaseGraph(databaseName, graph, true);
}

/**
 * Close every root this thread still has registered at `rootPath` that no loaded name reaches. A rescan
 * that finds the directory held by a restore drops its tables from the catalog, but cannot close their
 * handles (it is synchronous), so a close by name would miss them.
 */
export async function closeDetachedDatabaseRoots(rootPath: string): Promise<void> {
	const detached = new Set(
		registeredRootsAt(rootPath).filter(
			(rootStore) => !Object.keys(databases).some((name) => databaseUsesRootStore(name, rootStore))
		)
	);
	if (detached.size === 0) return;
	const label = [...detached][0].databaseName ?? basename(rootPath);
	await closeDatabaseGraph(label, { databaseNames: new Set(), dbTables: {}, rootStores: detached }, false);
}

function registeredRootsAt(rootPath: string): any[] {
	const target = resolve(rootPath);
	const roots: any[] = [];
	for (const envs of [rocksdbDatabaseEnvs, lmdbDatabaseEnvs] as Map<string, any>[]) {
		for (const [path, rootStore] of envs) if (resolve(path) === target) roots.push(rootStore);
	}
	return roots;
}

async function closeDatabaseGraph(
	databaseName: string,
	{ databaseNames, dbTables, rootStores }: ReturnType<typeof collectDatabaseGraph>,
	requireClosed: boolean
): Promise<boolean> {
	// the close cleans up only the graph it captured, so nothing may resolve these roots or names until it ends
	const closingRootPaths = [...rootStores].map((rootStore) => resolve(rootStore.path));
	countClosing(closingDatabaseRoots, closingRootPaths);
	countClosing(closingDatabaseNames, databaseNames);
	const releaseClosing = () => {
		uncountClosing(closingDatabaseRoots, closingRootPaths);
		uncountClosing(closingDatabaseNames, databaseNames);
	};
	let releaseDerivedIndexActivation: () => void;
	try {
		releaseDerivedIndexActivation = await settleDatabaseDerivedIndexes(dbTables, false, rootStores);
	} catch (error) {
		releaseClosing();
		throw error;
	}
	let databaseClosed = false;
	let handleCloseStarted = false;
	let closeHandedOff = false;
	const handOffIncompleteClose = () => {
		for (const rootStore of rootStores) {
			lmdbDatabaseEnvs.delete(rootStore.path);
			rocksdbDatabaseEnvs.delete(rootStore.path);
		}
		for (const name of databaseNames) unregisterDatabase(name);
		rememberIncompleteDatabaseClose(databaseNames, rootStores, async () => {
			const retryFailures = await closeDatabaseStores(databaseName, dbTables, rootStores, true);
			if (retryFailures.length > 0)
				throw new AggregateError(retryFailures, `Could not finish closing database graph '${databaseName}'`);
		});
		closeHandedOff = true;
	};
	try {
		await Promise.all([...rootStores].map((rootStore) => rootStore.auditStore?.stopAuditCleanup?.()));
		handleCloseStarted = true;
		// past the last point that resumes maintenance, so a disposed table is never handed back
		for (const table of Object.values(dbTables)) table?.cleanup?.({ closing: true });
		const closeFailures = await closeDatabaseStores(databaseName, dbTables, rootStores, requireClosed);
		if (requireClosed && closeFailures.length > 0) {
			handOffIncompleteClose();
			throw new AggregateError(
				closeFailures,
				`Could not close database graph '${[...databaseNames].join("', '")}' for destructive DDL`
			);
		}
		// an overlapping close of these same handles may have thrown and recorded them; they are closed now
		if (closeFailures.length === 0) {
			for (const rootPath of closingRootPaths) {
				const record = incompleteDatabaseCloses.get(rootPath);
				if (
					record &&
					[...record.rootStores].every((rootStore) => rootStores.has(rootStore)) &&
					recordedWrappersSettled(record)
				)
					incompleteDatabaseCloses.delete(rootPath);
			}
		}
		for (const name of databaseNames) unregisterDatabase(name);
		databaseClosed = true;
		return true;
	} finally {
		try {
			if (handleCloseStarted && !databaseClosed && !closeHandedOff) handOffIncompleteClose();
		} finally {
			releaseClosing();
			try {
				if (handleCloseStarted && !databaseClosed) {
					permanentlySuspendDatabaseCommits(rootStores);
					for (const rootStore of rootStores) permanentlySuspendDerivedIndexActivation(rootStore);
				} else if (!databaseClosed && !handleCloseStarted) {
					resumeTableMaintenance(dbTables);
					for (const table of Object.values(dbTables)) refreshDerivedIndexes(table);
				}
			} finally {
				releaseDerivedIndexActivation();
			}
		}
	}
}

function collectDatabaseGraph(databaseName: string): {
	databaseNames: Set<string>;
	dbTables: Record<string, any>;
	rootStores: Set<any>;
} {
	const databaseNames = new Set([databaseName]);
	const processedNames = new Set<string>();
	const rootStores = new Set<any>();
	const tableSet = new Set<any>();
	for (;;) {
		for (const name of databaseNames) {
			if (processedNames.has(name)) continue;
			processedNames.add(name);
			const tables = databases[name];
			for (const tableName in tables) {
				const table = tables[tableName];
				tableSet.add(table);
				if (table?.primaryStore?.rootStore) rootStores.add(table.primaryStore.rootStore);
			}
			const definedRoot = (definedDatabases?.get(name) as any)?.rootStore;
			if (definedRoot) rootStores.add(definedRoot);
		}
		let foundAlias = false;
		for (const aliasName of Object.keys(databases)) {
			if (databaseNames.has(aliasName)) continue;
			for (const rootStore of rootStores) {
				if (!databaseUsesRootStore(aliasName, rootStore)) continue;
				databaseNames.add(aliasName);
				foundAlias = true;
				break;
			}
		}
		if (!foundAlias) break;
	}
	return {
		databaseNames,
		dbTables: Object.fromEntries([...tableSet].map((table, index) => [index, table])),
		rootStores,
	};
}

function databaseUsesRootStore(databaseName: string, rootStore: any): boolean {
	if ((definedDatabases?.get(databaseName) as any)?.rootStore === rootStore) return true;
	const dbTables = databases[databaseName];
	if (!dbTables) return false;
	for (const tableName in dbTables) {
		if ((dbTables[tableName] as any)?.primaryStore?.rootStore === rootStore) return true;
	}
	return false;
}

function databaseUsesPreparedRoot(databaseName: string): boolean {
	const definedRoot = (definedDatabases?.get(databaseName) as any)?.rootStore;
	if (definedRoot && (databaseDropPrepared(definedRoot.path) || residencyBlockedRoots.has(resolve(definedRoot.path))))
		return true;
	const dbTables = databases[databaseName];
	for (const tableName in dbTables) {
		const rootStore = (dbTables[tableName] as any)?.primaryStore?.rootStore;
		if (rootStore && (databaseDropPrepared(rootStore.path) || residencyBlockedRoots.has(resolve(rootStore.path))))
			return true;
	}
	return false;
}

function unregisterDatabase(databaseName: string): void {
	const definedDatabase = definedDatabases?.get(databaseName);
	if (definedDatabase) (definedDatabase as any).rootStore = undefined;
	if (databaseName === 'data') {
		for (const tableName in tables) {
			delete tables[tableName];
		}
		delete tables[DEFINED_TABLES];
	}
	delete databases[databaseName];
}

/**
 * Close every user database this thread has open, releasing its native handles.
 *
 * A job worker opens the database graph and must prove every handle is closed before its exit can
 * satisfy destructive-DDL preparation. RocksDB handles otherwise leak in the process-global
 * registry; an open LMDB handle can likewise prevent deletion on Windows. The `system` database is
 * intentionally left open: it is non-enumerable here
 * (skipped by the loop), is never restored online, and the exiting worker may still touch the job
 * table during teardown. Best-effort: closing failures are swallowed inside `closeDatabase`.
 *
 * Branches are invisible to the loop below but hold handles from the same registry, so this — the
 * thread's one teardown entry point — closes them too.
 */
export async function closeLoadedDatabases({ requireClosed = false }: { requireClosed?: boolean } = {}): Promise<void> {
	deferredResidencyReplays = undefined;
	const closeFailures: unknown[] = [];
	try {
		await closeBranchDatabases(requireClosed);
	} catch (error) {
		closeFailures.push(error);
	}
	// snapshot the names first: closeDatabase() deletes from `databases` as it goes
	for (const databaseName of Object.keys(databases)) {
		const dbTables = databases[databaseName];
		if (!dbTables) continue;
		try {
			await closeDatabase(databaseName, { requireClosed });
		} catch (error) {
			logger.warn(`Error closing database ${databaseName} during worker teardown`, error);
			closeFailures.push(error);
		}
	}
	if (requireClosed && closeFailures.length > 0)
		throw new AggregateError(closeFailures, 'Could not close every database during worker teardown');
}

async function settleTableMaintenance(dbTables: Record<string, any>, deadline: number): Promise<void> {
	await Promise.all(Object.values(dbTables).map((table: any) => table?.closeMaintenance?.(deadline)));
}

function resumeTableMaintenance(dbTables: Record<string, any>): void {
	for (const table of Object.values(dbTables)) table?.resumeMaintenance?.();
}

async function settleDatabaseDerivedIndexes(
	dbTables: Record<string, any>,
	dropping: boolean,
	additionalRootStores: Iterable<object> = []
): Promise<() => void> {
	const rootStores = new Set<object>(additionalRootStores);
	for (const tableName in dbTables) {
		const rootStore = dbTables[tableName]?.primaryStore?.rootStore;
		if (rootStore) rootStores.add(rootStore);
	}
	const activationReleases = [...rootStores].map(suspendDerivedIndexActivation);
	const commitSuspension = suspendDatabaseCommits(rootStores);
	const deadline = Date.now() + getDatabaseCommitDrainTimeoutMilliseconds();
	const databaseName = ([...rootStores][0] as any)?.databaseName ?? 'unknown';
	let lifecycleReleased = false;
	const releaseLifecycle = () => {
		if (lifecycleReleased) return;
		lifecycleReleased = true;
		commitSuspension.release();
		for (const release of activationReleases) release();
	};
	const attachments = new Map<any, any[]>();
	for (const tableName in dbTables) {
		const table = dbTables[tableName];
		const attachment = table?.derivedIndexRuntime;
		if (!attachment) continue;
		let tables = attachments.get(attachment);
		if (!tables) attachments.set(attachment, (tables = []));
		tables.push(table);
	}
	const entries = [...attachments];
	try {
		await commitSuspension.waitForDrain({ deadline, databaseName });
		await settleInterruptedDropRetirements(rootStores);
		await settleTableMaintenance(dbTables, deadline);
		if (attachments.size === 0) return releaseLifecycle;
		const results = await Promise.allSettled(entries.map(async ([attachment]) => attachment.close(dropping)));
		const failures = results
			.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
			.map((result) => result.reason);
		if (failures.length === 1) throw failures[0];
		if (failures.length)
			throw new AggregateError(failures, 'Could not settle derived indexes before closing the database');
	} catch (error) {
		resumeTableMaintenance(dbTables);
		releaseLifecycle();
		for (const [attachment, tables] of entries) {
			if (dropping) attachment.completeDrop?.(false);
			for (const table of tables) refreshDerivedIndexes(table);
		}
		throw error;
	}
	for (const [attachment, tables] of entries) {
		if (dropping) attachment.completeDrop?.();
		for (const table of tables) if (table.derivedIndexRuntime === attachment) table.derivedIndexRuntime = undefined;
	}
	return releaseLifecycle;
}
// HNSW_NO_AUTOVERSION kill-switch: when set, a NEW index initializes as legacy rather than
// versioned. process.env values are strings, so a bare truthiness check would treat "0"/"false"
// as enabling the switch — the opposite of intent. Treat "" / "0" / "false" (and unset) as NOT set.
function hnswAutoVersionDisabled(): boolean {
	const value = process.env.HNSW_NO_AUTOVERSION;
	return value != null && value !== '' && value !== '0' && value.toLowerCase() !== 'false';
}

/**
 * Resolve the storage format of a custom-index object store (e.g. HNSW): `'versioned'` (each node
 * value is prefixed with a monotonic version the RocksDB Verification Table can extract → cached,
 * decode-free graph traversal) or `'legacy'` (un-versioned, un-cached).
 *
 * The format is decided ONCE — when the index is created — and persisted on the attribute
 * descriptor (`indexFormat`), so every worker and every reload reads the same authoritative value
 * rather than re-deriving it from the store's current contents. Re-deriving per-open is racy: a
 * store that is non-empty mid-backfill would be mis-read as legacy, and opening a versioned store
 * with the legacy decoder corrupts reads. table() persists the resolved value (and always persists
 * it BEFORE the first node is written, so by the time a store is non-empty its format is on disk).
 *
 * The empty-guard below is only the INITIALIZER for the first open under this feature (no format
 * persisted yet): an empty store will be written versioned; a pre-existing non-empty store holds
 * legacy un-prefixed values (incl. small-int id mappings the versioned decoder would misread) and
 * stays legacy until an explicit reindex rebuilds it. The HNSW_NO_AUTOVERSION kill-switch only
 * blocks a NEW index from initializing as versioned — an already-versioned store is still resolved
 * versioned so its reads stay correct. The resolved value is stamped back onto `attribute` so the
 * caller's attributesDbi.put persists it.
 */
function resolveIndexFormat(
	dbiKey: string,
	rootStore: RootDatabaseKind,
	dbi: any,
	attribute: any
): 'versioned' | 'legacy' {
	const persisted = (rootStore as any).dbisDb?.getSync(dbiKey)?.indexFormat;
	let format: 'versioned' | 'legacy' = persisted ?? attribute.indexFormat;
	if (format == null) {
		format = 'legacy';
		let isEmpty = true;
		// Probe with no start/end so any key type is counted — numeric, string-pk
		// safeKeys, and Symbol/array keys (e.g. entryPoint, KEY_PREFIX) are all
		// included. The old { start: 0, end: Infinity } range missed symbol-array and
		// string keys, misclassifying non-empty stores as empty after a delete-all.
		for (const _key of dbi.getKeys({ limit: 1 })) {
			isEmpty = false;
			break;
		}
		if (isEmpty && !hnswAutoVersionDisabled()) format = 'versioned';
	}
	attribute.indexFormat = format;
	return format;
}

// Arm a custom-index object store for versioned (VT-cacheable) reads and writes: enable the
// metadata-prefix encode/decode (isRocksDB) and self-versioning (autoVersion) on its encoder.
// Idempotent — safe to call again on a re-opened or reindexed store.
function armVersionedIndexEncoder(dbi: any, rootStore: any) {
	if (dbi.encoder?.autoVersion) return;
	handleLocalTimeForGets(dbi, rootStore);
	if (dbi.encoder) dbi.encoder.autoVersion = true;
}

// opens an index, consulting with custom indexes that may use alternate store configuration
function openIndex(
	dbiKey: string,
	rootStore: RootDatabaseKind,
	attribute: any,
	generation: string | undefined,
	owner: StoreOwner | undefined
) {
	const objectStorage =
		attribute.isPrimaryKey || (attribute.indexed.type && CUSTOM_INDEXES[attribute.indexed.type]?.useObjectStore);
	const dbiInit = createOpenDBIObject(!objectStorage, objectStorage);
	// Custom-index object stores (e.g. HNSW vector graphs) hold fixed-shape internal nodes —
	// numeric-keyed per-level connection arrays and quantized bins — that rely on random-access
	// struct encoding. Keep them in struct mode regardless of the table's storage.randomAccessFields
	// setting: their node shapes are controlled, so the wide/variably-typed OOM + divergence risks
	// that motivate the table-level default-off don't apply, and disabling structs corrupts the graph.
	if (attribute.indexed?.type && CUSTOM_INDEXES[attribute.indexed.type]?.useObjectStore) {
		dbiInit.randomAccessStructure = true;
	}
	let dbi:
		| LMDBDatabase
		| (RocksDatabase & {
				customIndex?: any;
				isIndexing?: boolean;
				indexNulls?: boolean;
				rootStore?: RocksRootDatabase;
		  });
	const isCustomObjectIndex = !!(attribute.indexed?.type && CUSTOM_INDEXES[attribute.indexed.type]?.useObjectStore);
	if (rootStore instanceof RocksDatabase) {
		// Enable cache (WeakLRUCache + VT) for every custom-object index store that may opt in to the
		// VT, so the VT is available before resolveIndexFormat decides the format. Versioned stores
		// need the VT for cached traversal; legacy stores pay a small per-write cache.delete() overhead only.
		const storeOptions = { ...dbiInit, name: storeNameFor(dbiKey, generation), cache: isCustomObjectIndex };
		try {
			dbi = openRocksDatabase(rootStore.path, { ...storeOptions } as any) as any;
		} catch (error) {
			// A plain index's handle on this column family, open since the attribute was a plain index,
			// makes rocksdb-js refuse the opt-in until every such handle in the process has closed, and
			// for a while after, until the transactions that predate the close finish.
			if (!isCustomObjectIndex || (error as { code?: string })?.code !== 'ERR_VERIFICATION_TABLE_CONFLICT') throw error;
			dbi = openRocksDatabase(rootStore.path, { ...storeOptions, cache: false } as any) as any;
			logger.warn(
				`Index ${dbiKey} reads without its record cache until Harper restarts: rocksdb-js refused its column family the verification table`
			);
		}
		// before the setup below, whose failure cleanup can itself fail to close it
		owner?.push(dbi);
		(dbi as any).rootStore = rootStore;
		try {
			// Custom-index object stores (e.g. HNSW) write graph nodes via plain put() with no staged
			// transaction timestamp, so their values carry no version and the PrimaryRocksDatabase
			// Verification-Table cache can't track them. A versioned index initialises its encoder as a
			// versioned RocksDB store (isRocksDB → metadata-prefix encode/decode) and marks it
			// self-versioning, so each node gets a monotonic version the VT can extract — enabling cached,
			// decode-free graph traversal. The format is resolved from the persisted attribute descriptor
			// (decided once at create — see resolveIndexFormat) so every worker and reload agree on it.
			if (isCustomObjectIndex && resolveIndexFormat(dbiKey, rootStore, dbi, attribute) === 'versioned') {
				armVersionedIndexEncoder(dbi, rootStore);
			}
			installCustomIndex(dbi);
		} catch (error) {
			// the handle is not yet owned by any table, so nobody else can close it
			try {
				dbi.close();
			} catch {
				owner?.retain?.(dbi);
			}
			throw error;
		}
	} else {
		dbi = (rootStore as any).openDB(dbiKey, dbiInit as any);
		owner?.push(dbi);
		installCustomIndex(dbi);
	}
	function installCustomIndex(indexStore: any) {
		indexStore.definition = indexDefinitionOf(attribute.indexed);
		indexStore.indexFormat = attribute.indexFormat;
		indexStore.awaitingClear = false;
		indexStore.changedAt = 0;
		if (!attribute.indexed.type) return;
		const CustomIndex = CUSTOM_INDEXES[attribute.indexed.type];
		if (CustomIndex) {
			indexStore.customIndex = new CustomIndex(indexStore, attribute.indexed);
		} else {
			logger.error(`The indexing type '${attribute.indexed.type}' is unknown`);
		}
	}
	return dbi;
}

/**
 * This can be called to ensure that the specified table exists and if it does not exist, it should be created.
 * @param tableName
 * @param databaseName
 * @param customPath
 * @param expiration
 * @param eviction
 * @param scanInterval
 * @param attributes
 * @param audit
 * @param sealed
 * @param splitSegments
 * @param replicate
 */
export function table<TableResourceType>(tableDefinition: TableDefinition): TableResourceType {
	return declareTable(GLOBAL_TARGET, tableDefinition);
}

/**
 * Where a declaration lands. `table()` is bound to the global catalog; a branched application's
 * declarations are bound to its branch (`scopedTableFactory`). Everything in `declareTable` that is
 * global by construction -- the root store, the `tables` graph a class is published into, the reload
 * after a lost create race, who owns the handles it opens -- goes through this, and nothing else does,
 * so the unbranched path is the same code with the same objects behind it.
 */
interface TableTarget {
	rootStore(databaseName: string, tableName: string): RootDatabaseKind;
	tables(databaseName: string): Tables;
	/** Another thread created the table this declaration was about to; make `tables` reflect it. */
	reload(databaseName: string): void;
	/** Who records the column-family wrappers a declaration opens, for whoever closes the store. */
	owner(rootStore: RootDatabaseKind): StoreOwner | undefined;
	/** Set for a branch: its Table classes refuse DDL, and its schema signals address it by path. */
	branch?: BranchDatabase;
}

const GLOBAL_TARGET: TableTarget = {
	rootStore: (databaseName, tableName) => database({ database: databaseName, table: tableName }),
	tables: (databaseName) => getDatabases()[databaseName],
	reload: () => resetDatabases(),
	owner: (rootStore) => ownedStoresFor(rootStore),
};

/** One `__dbis__` wrapper per root store: opening another would replace the one teardown closes. */
function internalDbisFor(rootStore: any, target: TableTarget): any {
	const existing = rootStore.dbisDb;
	if (existing && existing.status !== 'closed') return existing;
	const internalDbiInit = createOpenDBIObject(false);
	const dbisDb =
		rootStore instanceof RocksDatabase
			? openRocksDatabase(rootStore.path, { ...internalDbiInit, disableWAL: false, name: INTERNAL_DBIS_NAME } as any)
			: rootStore.openDB(INTERNAL_DBIS_NAME, internalDbiInit as any);
	target.owner(rootStore)?.push(dbisDb);
	rootStore.dbisDb = markInternalDbiNonVersioned(dbisDb);
	return dbisDb;
}

export function getDatabaseCatalog(databaseName: string): any {
	return internalDbisFor(database({ database: databaseName, table: undefined }), GLOBAL_TARGET);
}

/**
 * The factory a branched application declares tables through: each declaration goes to the branch
 * of the database it names, or to `table()` itself for a database the application did not branch.
 * An unbranched, shared application gets `table` by identity. An isolated application still gets a
 * wrapper so its own declarations can claim their single-threaded maintenance work.
 */
export function scopedTableFactory(
	branches?: Map<string, BranchDatabase>,
	isolatedApplicationOwner = false
): typeof table {
	if (!branches?.size && !isolatedApplicationOwner) return table;
	return function scopedTable<TableResourceType>(tableDefinition: TableDefinition): TableResourceType {
		if (isolatedApplicationOwner) tableDefinition = { ...tableDefinition, isolatedApplicationOwner: true };
		// `||`, not `??`: `table()` resolves every falsy name to the default database
		const branch = branches?.get(tableDefinition.database || DEFAULT_DATABASE_NAME);
		return branch ? declareTable(branchTarget(branch), tableDefinition) : table(tableDefinition);
	};
}

function branchTarget(branch: BranchDatabase): TableTarget {
	return {
		rootStore: () => branch.rootStore,
		tables: () => branch.tables,
		reload: () => reloadBranch(branch),
		// held strongly, so a branch needs no `retain`
		owner: () => branch.openedStores,
		branch,
	};
}

/**
 * Re-read a branch's catalog into its `tables`: tables and indexes another thread declared since the
 * open (or since the last reload) are opened here, the same way a schema-change rescan does for a
 * real database. Existing classes are kept and their attribute lists refreshed.
 */
function reloadBranch(branch: BranchDatabase): void {
	const { rootStore, tables, databaseName, storeName, openedStores } = branch;
	const queuedRelationshipsAt = relationshipsToHydrate.length;
	try {
		initStores(rootStore.path, rootStore, databaseName, { destination: tables, storeName, openedStores });
	} finally {
		for (const hydration of relationshipsToHydrate.splice(queuedRelationshipsAt))
			queueBranchHydration(branch, hydration);
	}
	// Until `prepareBranches` has the whole set, a cross-database target cannot be resolved without
	// falling through to the base; it hydrates the complete set once. After that, every sibling is
	// re-hydrated: the table this reload brought in may be the target a sibling's relationship waited for.
	if (!branch.relatedBranches) return;
	for (const sibling of branch.relatedBranches.values()) hydrateBranchRelationships(sibling, branch.relatedBranches);
}

/** One pending hydration per table: a re-declaration replaces the entry the earlier declaration queued. */
function queueBranchHydration(branch: BranchDatabase, hydration: RelationshipHydration): void {
	const existing = branch.pendingRelationships.findIndex(
		(pending) => pending.databaseName === hydration.databaseName && pending.tableName === hydration.tableName
	);
	if (existing >= 0) branch.pendingRelationships[existing] = hydration;
	else branch.pendingRelationships.push(hydration);
}

/**
 * The receiving side of a branch's schema-change signal: a thread that holds this branch open reloads
 * it, any other thread has nothing to do. Returns the branch's tables so the caller can address the
 * table the signal named.
 */
export function reloadBranchAt(path: string): Tables | undefined {
	const branch = openBranches.get(path);
	if (!branch) return undefined;
	reloadBranch(branch);
	return branch.tables;
}

function declareTable<TableResourceType>(target: TableTarget, tableDefinition: TableDefinition): TableResourceType {
	if (tableDefinition.residency) {
		const unsupported = unsupportedResidencyPolicy(
			tableDefinition.residency,
			`${tableDefinition.database || 'data'}.${tableDefinition.table}`
		);
		if (unsupported) throw new ClientError(unsupported, 400);
	}
	let {
		table: tableName,
		residency,
		database: databaseName,
		expiration,
		eviction,
		scanInterval,
		replicaExpiration,
		replicaRefreshFraction,
		attributes,
		audit,
		sealed,
		splitSegments,
		replicate,
		randomAccessFields,
		trackDeletes,
		schemaDefined,
		schemaRelationshipsDefined,
		origin,
		description,
		properties,
		hidden,
		cacheControl,
		isolatedApplicationOwner,
		fullTextIndexes,
		fullTextFields,
		createdTime,
	} = tableDefinition;
	if (target.branch && residency) throw new ClientError('Cannot use sharding in application database branches', 400);
	const auditExplicitlyEnabled = audit === true;
	const auditExplicitlyDisabled = audit === false;
	const fullTextIndexesExplicit = tableDefinition.fullTextIndexes !== undefined;
	if (origin !== 'cluster' && fullTextIndexesExplicit && !Array.isArray(fullTextIndexes))
		throw new ClientError('@fullText declarations must be a list', 400);
	if (!databaseName) databaseName = DEFAULT_DATABASE_NAME;
	// Reject reserved names here too, not only at the operations API: a database
	// is also created by schema authoring — a `schema.graphql` `@table(database:)`
	// or a programmatic `table()` call — which bypasses the create_schema
	// validation. A reserved name collides with a role permission flag (harper#1016).
	// Deliberately on this authoring path only, NOT in `database()`/`makeTable`: those
	// are also the load and drop paths, so a reserved-name database created before this
	// fix still loads (data stays accessible) and can be dropped to remediate.
	if ((RESERVED_DATABASE_NAMES as readonly string[]).includes(databaseName)) {
		throw new ClientError(`'${databaseName}' is a reserved name and cannot be used as a database name`);
	}
	// Only a database or table that does not exist yet is refused: one loaded from disk comes back
	// through here for every attribute, audit and replicated-schema change, and must keep working
	// until it is dropped.
	const existingTables = target.tables(databaseName);
	if (existingTables == null && (PROTOTYPE_POLLUTING_NAMES as readonly string[]).includes(databaseName)) {
		throw new ClientError(`'${databaseName}' is a reserved name and cannot be used as a database name`);
	}
	if (
		tableName != null &&
		!(existingTables != null && Object.hasOwn(existingTables, tableName)) &&
		(PROTOTYPE_POLLUTING_NAMES as readonly string[]).includes(tableName)
	) {
		throw new ClientError(`'${tableName}' is a reserved name and cannot be used as a table name`);
	}
	// A branch resolves its blob root from its store identity, so a database created under that same
	// name would share the root: two allocators minting the same file paths and truncating each other,
	// and the branch's teardown removing the database's blobs.
	if (isBranchIdentity(databaseName)) {
		throw new ClientError(`'${databaseName}' is in use as a branch store identity and cannot be a database name`);
	}
	// Before anything is opened, created or persisted. A peer's values reach only a table this call creates, as
	// a catalog load does (see the end of this function).
	if (origin !== 'cluster') {
		const qualifiedName = `${databaseName}.${tableName}`;
		expiration = ttlSecondsOf(qualifiedName, 'expiration', expiration);
		eviction = ttlSecondsOf(qualifiedName, 'eviction', eviction);
		scanInterval = ttlSecondsOf(qualifiedName, 'scanInterval', scanInterval);
	}
	const rootStore = target.rootStore(databaseName, tableName);
	const tables = target.tables(databaseName);
	logger.trace(`Defining ${tableName} in ${databaseName}`);
	let Table = tables?.[tableName];
	const namesOneTtlField = origin !== 'cluster' && (expiration === undefined) !== (eviction === undefined);
	// the saved value of the field such a declaration omits, from the row persistTableSettings writes
	let inheritedTtl: { expiration?: number; eviction?: number } | undefined;
	if (rootStore.status === 'closed') {
		throw new Error(`Can not use a closed data store for ${tableName}`);
	}
	// A re-declaration persists these to the catalog, and nothing it changes before then (index builds included)
	// is rolled back.
	if (Table && origin !== 'cluster') {
		if (replicaExpiration != null) replicaExpirationMsOf(replicaExpiration);
		if (replicaRefreshFraction != null) replicaRefreshFractionOf(replicaRefreshFraction);
	}
	let primaryKey;
	let primaryKeyAttribute;
	let attributesDbi;
	// Track whether the caller explicitly supplied schemaDefined; callers that omit it (cluster
	// schema-replication in Table.ts, dataLoader.ts) are operating on already-live tables whose
	// flag must be left as-is. Only an explicit value can re-assert on the existing-Table branch.
	const schemaDefinedExplicit = tableDefinition.schemaDefined !== undefined;
	if (schemaDefined == undefined) schemaDefined = true;
	const relationshipDefinitions = schemaRelationshipsDefined ? normalizeRelationships(attributes) : undefined;
	let releaseExclusiveLock: (() => void) | undefined;

	const hasHnswAtEntry = attributes.some((attribute) => attribute.indexed?.type === 'HNSW');
	const declaresExpiresAt = attributes.some((attribute) => attribute.expiresAt);
	const storedExpiresAt = () => {
		if (Table?.attributes.some((attribute: any) => attribute.expiresAt)) return true;
		for (const { value } of attributesDbi?.getRange({ start: tableName + '/', end: tableName + '0' }) ?? [])
			if (value?.expiresAt === true) return true;
		return false;
	};
	const persistedPrimaryDescriptor = (catalog: any) => {
		const declaredPrimaryKey = attributes.find((attribute) => attribute.isPrimaryKey)?.name ?? Table?.primaryKey;
		if (declaredPrimaryKey) {
			const key = `${tableName}/${declaredPrimaryKey}`;
			const descriptor = catalog?.getSync(key);
			if (descriptor?.isPrimaryKey) return { key, descriptor };
		}
		const key = `${tableName}/`;
		return { key, descriptor: catalog?.getSync(key) };
	};
	const catalogAttributes = (catalog: any, liveAttributes?: readonly any[]) => {
		const liveByName = liveAttributes && new Map(liveAttributes.map((attribute) => [attribute.name, attribute]));
		const durableAttributes: any[] = [];
		for (const { key, value } of catalog.getRange({ start: tableName + '/', end: tableName + '0' })) {
			if (!value || value.dropping || value?.auxiliary) continue;
			const name = value.name || key.toString().slice(tableName.length + 1);
			if (!name) continue;
			const live = liveByName?.get(name);
			if (!live) {
				durableAttributes.push({ ...value, name });
				continue;
			}
			const restored = Object.create(Object.getPrototypeOf(live));
			for (const property of Reflect.ownKeys(live)) {
				const descriptor = Object.getOwnPropertyDescriptor(live, property);
				if (!descriptor) continue;
				Object.defineProperty(restored, property, {
					...descriptor,
					configurable: true,
					...('value' in descriptor ? { writable: true } : {}),
				});
			}
			const preserveProperties =
				Object.hasOwn(live, 'properties') &&
				(!Object.hasOwn(value, 'properties') ||
					serializeFullTextState(live.properties) === serializeFullTextState(value.properties));
			const liveProperties = live.properties;
			applyDurableDeclaration(restored, value);
			if (preserveProperties) restored.properties = liveProperties;
			restored.name = name;
			durableAttributes.push(restored);
		}
		return durableAttributes;
	};
	const fullTextWarning = (message: string) => logger.warn(`${databaseName}.${tableName}: ${message}`);
	const hasLegacyHnswStateAtEntry =
		Table &&
		origin !== 'cluster' &&
		attributes.some((attribute) => {
			if (attribute.indexed?.type !== 'HNSW') return false;
			const persisted = Table.dbisDB?.getSync(`${tableName}/${attribute.name || attribute.attribute || ''}`)?.indexed;
			if (persisted?.type !== 'HNSW') return false;
			if (Object.hasOwn(persisted, 'nativePlane') && typeof persisted.nativePlane !== 'boolean') return true;
			for (const name of CUSTOM_INDEXES.HNSW.numericOptions)
				if (Object.hasOwn(persisted, name) && typeof persisted[name] !== 'number') return true;
			return false;
		});
	try {
		if (
			Table &&
			hasHnswAtEntry &&
			origin !== 'cluster' &&
			(rootStore instanceof RocksDatabase || hasLegacyHnswStateAtEntry)
		)
			exclusiveLock();
		const persistedAuditAtEntry =
			hasHnswAtEntry || (Table && Table.audit !== true)
				? persistedPrimaryDescriptor(Table?.dbisDB).descriptor?.audit
				: undefined;
		if (!auditExplicitlyDisabled && persistedAuditAtEntry === true && Table?.audit !== true) Table.enableAuditing();
		for (const attribute of attributes) {
			if (attribute.attribute && !attribute.name) {
				// there is some legacy code that calls the attribute's name the attribute's attribute
				attribute.name = attribute.attribute;
				attribute.indexed = true;
			} else attribute.attribute = attribute.name;
			if (attribute.indexed?.type === 'HNSW' && origin !== 'cluster') {
				const existingAttribute = Table?.attributes.find((existing: any) => existing.name === attribute.name);
				const persistedIndexed =
					Table?.dbisDB?.getSync(`${tableName}/${attribute.name || ''}`)?.indexed ?? existingAttribute?.indexed;
				CUSTOM_INDEXES.HNSW.normalizeDeclarationOptions(attribute.indexed, persistedIndexed);
				if (attribute.indexed.nativePlane != null) {
					const persistedNativePlane = persistedIndexed?.nativePlane;
					const matchesPersistedLegacySpelling =
						persistedIndexed?.type === 'HNSW' &&
						Object.hasOwn(persistedIndexed, 'nativePlane') &&
						typeof persistedNativePlane !== 'boolean' &&
						(Object.is(persistedNativePlane, attribute.indexed.nativePlane) ||
							(typeof persistedNativePlane === 'string' &&
								typeof attribute.indexed.nativePlane === 'number' &&
								persistedNativePlane.trim() !== '' &&
								Number(persistedNativePlane) === attribute.indexed.nativePlane));
					if (matchesPersistedLegacySpelling) {
						attribute.indexed.nativePlane = persistedNativePlane;
					} else {
						attribute.indexed.nativePlane = CUSTOM_INDEXES.HNSW.normalizeNativePlaneDeclaration(
							attribute.indexed.nativePlane
						);
					}
				}
			}
		}
		const auditEnabledAtEntry =
			auditExplicitlyEnabled ||
			(!auditExplicitlyDisabled &&
				(persistedAuditAtEntry === true || (persistedAuditAtEntry == null && Table?.audit === true)));
		if (
			origin !== 'cluster' &&
			attributes.some((attribute) => {
				if (attribute.indexed?.type !== 'HNSW') return false;
				if (attribute.indexed.nativePlane != null) return Boolean(attribute.indexed.nativePlane);
				const existingAttribute = Table?.attributes.find(
					(existing: any) => existing.name === attribute.name && existing.indexed?.type === 'HNSW'
				);
				return Boolean(existingAttribute?.indexed.nativePlane);
			}) &&
			!auditEnabledAtEntry
		) {
			throw new ClientError(
				`Table '${databaseName}.${tableName}' must enable audit logging before using nativePlane because its transaction log is the derived-index recovery source; set nativePlane: false to use the JS index`
			);
		}
	} catch (error) {
		releaseLock();
		throw error;
	}
	const validateHnswOptions = (catalog: any, auditQualifiesDefault: boolean) => {
		for (const attribute of attributes) {
			const indexed = attribute.indexed;
			if (indexed?.type !== 'HNSW') continue;
			const persistedIndexed = catalog?.getSync(`${tableName}/${attribute.name || ''}`)?.indexed;
			if (indexed.nativePlane) {
				CUSTOM_INDEXES.HNSW.validateNativePlaneOptions(rootStore, indexed);
				continue;
			}
			if (indexed.nativePlane != null) continue;
			if (persistedIndexed?.type === 'HNSW' && Object.hasOwn(persistedIndexed, 'nativePlane')) {
				if (persistedIndexed.nativePlane)
					CUSTOM_INDEXES.HNSW.validateNativePlaneOptions(rootStore, {
						...indexed,
						nativePlane: persistedIndexed.nativePlane,
					});
				continue;
			}
			if (!auditQualifiesDefault) continue;
			if (persistedIndexed?.type !== 'HNSW') CUSTOM_INDEXES.HNSW.canDefaultToNativePlane(rootStore, indexed);
		}
	};
	if (!Table && origin !== 'cluster') validateHnswOptions(undefined, auditExplicitlyEnabled);
	let hasChanges;
	let refreshRelationshipAttributes = false;
	let refreshedLiveAttributes = false;
	let deferredPrimaryRow: any;
	let generation: string | undefined;
	let createJournal: GenerationRow | undefined;
	let unpublishedPrimaryStore: any;
	let published = false;
	let fullTextValuesForPersistence: unknown;
	let fullTextPersistencePending = false;
	let fullTextFieldsForPersistence: string[] | undefined;
	let activeFullTextIndexes: FullTextDefinition[] | undefined;
	let fullTextIndexGenerationMap: FullTextIndexGenerations = Object.create(null);
	let fullTextIndexRetirementNames: string[] | undefined;
	let restoreFullTextLiveState: (() => void) | undefined;
	let armFullTextLiveStateRestore: (() => void) | undefined;
	const attributesToIndex = [];
	const indicesToUnregister: string[] = [];
	let releaseResidencyFence: (() => void) | undefined;
	try {
		if (
			residency ||
			Table?.residency ||
			(residency === null &&
				persistedPrimaryDescriptor(Table?.dbisDB ?? internalDbisFor(rootStore, target)).descriptor?.residency)
		) {
			exclusiveLock();
			const catalog = Table?.dbisDB ?? internalDbisFor(rootStore, target);
			const persisted = persistedPrimaryDescriptor(catalog);
			const previous = persisted.descriptor?.residency;
			if (!previous) releaseResidencyFence = acquireResidencyMapFence(databaseName, {});
			residency = residency === undefined ? previous : residency;
			if (residency) {
				recordResidencyDeclaration(databaseName);
				registerResidencyRoot(databaseName, rootStore, true);
				assertResidencyEngine(databaseName, rootStore);
				if (schemaDefined === false) throw new ClientError('@sharded requires a schema-defined table', 400);
				const effectiveAudit =
					audit ?? persisted.descriptor?.audit ?? Table?.audit ?? envGet(CONFIG_PARAMS.LOGGING_AUDITLOG);
				if (!effectiveAudit) throw new ClientError('@sharded requires audit logging for durable replication', 400);
				if ((replicate ?? persisted.descriptor?.replicate ?? Table?.replicate) === false)
					throw new ClientError('@sharded requires table replication', 400);
				residency = normalizeResidencyPolicy(residency);
				compileResidencyPolicy(residency);
				if (residency.byAttribute && persisted.descriptor && !previous)
					throw new ClientError(
						'Cannot activate attribute sharding on an existing table; its records have no stored slots',
						409
					);
				if (
					residency.byAttribute &&
					!attributes.some((attribute) => attribute.indexed && !attribute.isPrimaryKey) &&
					!(origin === 'cluster' && Object.keys(Table?.indices ?? {}).length)
				)
					throw new ClientError('@sharded by requires a secondary index', 400);
				const map = readResidencyMap(databaseName);
				if (!map)
					throw new ClientError(
						`Install a shard map with ${residency.slots} slots before declaring ${databaseName}.${tableName}`,
						503
					);
				if (map.slots !== residency.slots)
					throw new ClientError(
						`@sharded slot count ${residency.slots} differs from database ${databaseName} map count ${map.slots}`,
						400
					);
			}
			if (previous && !sameResidencyPolicy(previous, residency ?? undefined))
				throw new ClientError(`The @sharded policy of ${databaseName}.${tableName} cannot be changed or removed`, 409);
		}
		if (Table) {
			refreshedLiveAttributes = true;
			primaryKey = Table.primaryKey;
			if (Table.primaryStore.rootStore.status === 'closed') {
				throw new Error(`Can not use a closed data store from ${tableName} class`);
			}
			if (Table.primaryKey == null) {
				// a keyless table cannot adopt a key without re-keying its records
				for (const attribute of attributes) {
					if (!attribute.isPrimaryKey) continue;
					if (origin === 'cluster')
						logger.warn(
							`Ignoring peer redefinition of ${databaseName}.${tableName}.${attribute.name} ` +
								`(isPrimaryKey: local table has no primary key, peer true)`
						);
					else if (schemaDefinedExplicit)
						logger.error(
							`Table '${databaseName}.${tableName}' has no primary key, so its declared primary key ` +
								`'${attribute.name}' is ignored and the table stays keyless. Recreate the table with that ` +
								`primary key, or migrate its records, to use it.`
						);
					delete attribute.isPrimaryKey;
					if (properties?.[attribute.name]) delete properties[attribute.name].primaryKey;
				}
			}
			// Reject moving the primary key to a different attribute on a table that already has records.
			// The storage key (Table.primaryKey) is never re-pointed here, so honoring the change would
			// leave describe reporting the new attribute while every record — old and newly inserted — stays
			// keyed by the original one; search_by_id/update/delete by the declared key then all miss. Only
			// schema-authored callers (@table / defineTable / create_table) reassert the declaration, so
			// gate on schemaDefinedExplicit to leave cluster schema-replication / data-loader callers alone.
			// See HarperFast/studio#1199.
			const declaredPrimaryKey = attributes.find((attribute) => attribute.isPrimaryKey)?.name;
			if (schemaDefinedExplicit && declaredPrimaryKey && declaredPrimaryKey !== Table.primaryKey) {
				let hasRecords = false;
				for (const _entry of Table.primaryStore.getRange({ start: true })) {
					hasRecords = true;
					break;
				}
				if (hasRecords) {
					throw new ClientError(
						`Cannot change the primary key of table '${databaseName}.${tableName}' from '${Table.primaryKey}' to ` +
							`'${declaredPrimaryKey}' because it already contains records. Recreate the table with the new primary ` +
							`key, or migrate the existing records.`,
						400
					);
				}
			}
			// RocksDB serializes every schema update here. LMDB stays lazy until this declaration
			// has full-text state to reconcile or carries a peer's stamp.
			if (rootStore instanceof RocksDatabase) exclusiveLock();
			// A stamped peer generation a drop retired must not merge into the live one, checked under the lock every
			// marker is written under; an unstamped one is taken to describe this live generation (a rolling upgrade).
			if (Number.isFinite(createdTime)) {
				exclusiveLock();
				const knownDropTime = Table.dbisDB?.getSync(droppedRowKey(tableName))?.droppedTime;
				if (Number.isFinite(knownDropTime) && isDeadGeneration(createdTime, knownDropTime))
					throw new TableGenerationDroppedError(databaseName, tableName, createdTime, knownDropTime);
			}
			if (origin !== 'cluster') {
				const lockedAttributesDbi = Table.dbisDB;
				const persistedAuditUnderLock = persistedPrimaryDescriptor(lockedAttributesDbi).descriptor?.audit;
				validateHnswOptions(
					lockedAttributesDbi,
					auditExplicitlyEnabled || (!auditExplicitlyDisabled && persistedAuditUnderLock === true)
				);
			}
			let persistedPrimary = persistedPrimaryDescriptor(Table.dbisDB);
			const persistedFullTextState = (name: string, liveValue: unknown) =>
				persistedPrimary.descriptor === undefined ? liveValue : persistedPrimary.descriptor[name];
			let persistedFullTextValues = persistedFullTextState('fullTextIndexes', Table.fullTextIndexes);
			if (origin === 'cluster') {
				const declaredFields = new Set(
					readPersistedFullTextFields(
						persistedFullTextState('fullTextFields', Table.fullTextFields),
						persistedFullTextValues,
						catalogAttributes(Table.dbisDB),
						fullTextWarning
					)
				);
				attributes = attributes.filter((attribute) => {
					if (!declaredFields.has(attribute.name)) return true;
					fullTextWarning(`Ignoring peer attribute '${attribute.name}'; the local full-text field is authoritative`);
					return false;
				});
			}
			const incomingFullTextValues = fullTextIndexesExplicit ? fullTextIndexes : [];
			let fullTextValidationAttributes: any[] | undefined;
			if (
				(persistedFullTextValues !== undefined && (rootStore instanceof RocksDatabase || fullTextIndexesExplicit)) ||
				persistedFullTextState('fullTextIndexRetirements', Table.fullTextIndexRetirements) !== undefined ||
				(persistedFullTextState('fullTextFields', Table.fullTextFields) !== undefined &&
					(rootStore instanceof RocksDatabase || fullTextIndexesExplicit || fullTextFields !== undefined)) ||
				(fullTextFields !== undefined && (!Array.isArray(fullTextFields) || fullTextFields.length > 0)) ||
				Table.fullTextIndexes?.length > 0 ||
				(fullTextIndexesExplicit && (!Array.isArray(incomingFullTextValues) || incomingFullTextValues.length > 0))
			) {
				if (!(rootStore instanceof RocksDatabase)) {
					exclusiveLock();
					persistedPrimary = persistedPrimaryDescriptor(Table.dbisDB);
					persistedFullTextValues = persistedFullTextState('fullTextIndexes', Table.fullTextIndexes);
				}
				const originalAttributes = Table.attributes.slice();
				fullTextIndexRetirementNames = persistedFullTextIndexNames(
					persistedFullTextState('fullTextIndexRetirements', Table.fullTextIndexRetirements)
				);
				const relationshipAttributes = originalAttributes.filter((attribute: any) => attribute.relationship);
				const originalMetadata = {
					description: Table.description,
					hidden: Table.hidden,
					cacheControl: Table.cacheControl,
					schemaDefined: Table.schemaDefined,
				};
				const originalFullTextState = {
					indexes: Table.fullTextIndexes.slice(),
					fields: [...Table.fullTextFields],
					generations: Object.assign(Object.create(null), Table.fullTextIndexGenerations),
					retirements: [...Table.fullTextIndexRetirements],
				};
				armFullTextLiveStateRestore = () => {
					if (restoreFullTextLiveState) return;
					restoreFullTextLiveState = () => {
						const restored = catalogAttributes(Table.dbisDB, originalAttributes);
						const names = new Set(restored.map((attribute) => attribute.name));
						for (const relationship of relationshipAttributes)
							if (!names.has(relationship.name)) restored.push(relationship);
						Table.attributes.splice(0, Table.attributes.length, ...restored);
						Object.assign(Table, originalMetadata);
						Table.properties = projectAttributesToProperties(restored);
						const restoredPrimary = persistedPrimaryDescriptor(Table.dbisDB).descriptor;
						if (restoredPrimary === undefined) {
							Table.fullTextIndexes = originalFullTextState.indexes;
							Table.fullTextFields = originalFullTextState.fields;
							Table.fullTextIndexGenerations = originalFullTextState.generations;
							Table.fullTextIndexRetirements = originalFullTextState.retirements;
							Table.schemaVersion++;
							Table.updatedAttributes();
							refreshDerivedIndexes(Table);
							return;
						}
						const restoredFullTextIndexes =
							rootStore instanceof RocksDatabase && restoredPrimary.audit === true
								? readPersistedFullTextDefinitions(restoredPrimary.fullTextIndexes, restored, fullTextWarning)
								: [];
						Table.fullTextIndexes = restoredFullTextIndexes;
						Table.fullTextFields = readPersistedFullTextFields(
							restoredPrimary.fullTextFields,
							restoredPrimary.fullTextIndexes,
							restored,
							fullTextWarning
						);
						Table.fullTextIndexGenerations = persistedFullTextIndexGenerations(
							restoredPrimary.fullTextIndexGenerations,
							restoredFullTextIndexes
						);
						Table.fullTextIndexRetirements = persistedFullTextIndexNames(restoredPrimary.fullTextIndexRetirements);
						Table.schemaVersion++;
						Table.updatedAttributes();
						refreshDerivedIndexes(Table);
					};
				};
				const durableAttributes = catalogAttributes(Table.dbisDB);
				let validationAttributes: any[];
				if (origin === 'cluster') {
					const byName = new Map(durableAttributes.map((attribute) => [attribute.name, attribute]));
					for (const attribute of attributes) if (!byName.has(attribute.name)) byName.set(attribute.name, attribute);
					validationAttributes = [...byName.values()];
				} else {
					validationAttributes = attributes.slice();
					if (!validationAttributes.some((attribute) => attribute.name === Table.primaryKey)) {
						const durablePrimary = durableAttributes.find((attribute) => attribute.name === Table.primaryKey);
						if (durablePrimary) validationAttributes.unshift(durablePrimary);
					}
				}
				fullTextValidationAttributes = validationAttributes;
				// Before the full-text branches can write an interim descriptor; the check on the merged list
				// below stays authoritative.
				assertDerivedFieldOwnership(validationAttributes as any[]);
				const validateFullTextFields = (definitions: unknown) => {
					const names = persistedFullTextIndexNames(definitions).map((name) => ({ name }));
					if (origin === 'cluster')
						return mergePeerFullTextFields(
							persistedFullTextState('fullTextFields', Table.fullTextFields),
							fullTextFields,
							persistedFullTextValues,
							definitions,
							validationAttributes,
							fullTextWarning
						);
					const requestedNames = new Set(names.map(({ name }) => name));
					return compileFullTextFields(
						fullTextFields === undefined ? [...requestedNames] : fullTextFields,
						names,
						validationAttributes,
						true
					);
				};

				const persistedAudit =
					persistedPrimary.descriptor === undefined ? Table.audit : persistedPrimary.descriptor.audit;
				const durableAudit = persistedAudit === true;
				const finalAudit =
					origin === 'cluster'
						? durableAudit
						: typeof audit === 'boolean'
							? audit
							: durableAudit ||
								(persistedAudit == null && fullTextIndexesExplicit && envGet(CONFIG_PARAMS.LOGGING_AUDITLOG) === true);
				if (origin === 'cluster' && fullTextIndexesExplicit) {
					const merged = mergePeerFullTextDefinitions(
						persistedFullTextValues,
						incomingFullTextValues,
						validationAttributes,
						fullTextWarning
					);
					fullTextValuesForPersistence = merged.values;
					fullTextPersistencePending = merged.changed;
					activeFullTextIndexes = rootStore instanceof RocksDatabase && finalAudit ? merged.definitions : [];
				} else if (origin === 'cluster') {
					fullTextValuesForPersistence = persistedFullTextValues;
					activeFullTextIndexes =
						rootStore instanceof RocksDatabase && finalAudit
							? readPersistedFullTextDefinitions(persistedFullTextValues, validationAttributes, fullTextWarning)
							: [];
				} else if (fullTextIndexesExplicit) {
					const compiled = compileFullTextDefinitions(incomingFullTextValues, validationAttributes);
					fullTextFieldsForPersistence = validateFullTextFields(compiled);
					if (compiled.length > 0 && !(rootStore instanceof RocksDatabase))
						throw new ClientError(
							`Table '${databaseName}.${tableName}' cannot use @fullText with the LMDB storage engine`,
							400
						);
					if (compiled.length > 0 && !finalAudit)
						throw new ClientError(
							`Table '${databaseName}.${tableName}' must enable audit logging before using @fullText because its transaction log is the derived-index recovery source`,
							400
						);
					const pinAudit = compiled.length > 0 && persistedAudit !== true;
					const requestedNames = new Set(compiled.map(({ name }) => name));
					const durableDefinitions = readPersistedFullTextDefinitions(
						persistedFullTextValues,
						durableAttributes,
						fullTextWarning
					);
					const removedNames = durableDefinitions.map(({ name }) => name).filter((name) => !requestedNames.has(name));
					const invalidatedNames = durableDefinitions
						.filter(({ name }) => requestedNames.has(name))
						.filter((definition) => {
							try {
								compileFullTextDefinitions([definition], validationAttributes);
								return false;
							} catch (error) {
								if (error instanceof ClientError) return true;
								throw error;
							}
						})
						.map(({ name }) => name);
					const transitionRetirements = new Set([...removedNames, ...invalidatedNames]);
					if (pinAudit || transitionRetirements.size > 0) {
						const interimPrimary = { ...persistedPrimary.descriptor };
						if (pinAudit) interimPrimary.audit = true;
						if (transitionRetirements.size > 0) {
							const interimDefinitions = durableDefinitions.filter(({ name }) => requestedNames.has(name));
							if (interimDefinitions.length > 0) {
								interimPrimary.fullTextIndexes = interimDefinitions;
								interimPrimary.fullTextIndexGenerations = persistedFullTextIndexGenerations(
									persistedFullTextState('fullTextIndexGenerations', Table.fullTextIndexGenerations),
									interimDefinitions
								);
							} else {
								delete interimPrimary.fullTextIndexes;
								delete interimPrimary.fullTextIndexGenerations;
							}
							const interimFullTextFields = readPersistedFullTextFields(
								persistedFullTextState('fullTextFields', Table.fullTextFields),
								persistedFullTextValues,
								durableAttributes,
								fullTextWarning
							).filter((name) => requestedNames.has(name));
							if (interimFullTextFields.length > 0) interimPrimary.fullTextFields = interimFullTextFields;
							else delete interimPrimary.fullTextFields;
							const retirements = new Set(
								persistedFullTextIndexNames(
									persistedFullTextState('fullTextIndexRetirements', Table.fullTextIndexRetirements)
								)
							);
							for (const name of transitionRetirements) retirements.add(name);
							for (const name of requestedNames) if (!transitionRetirements.has(name)) retirements.delete(name);
							fullTextIndexRetirementNames = [...retirements].sort();
							if (fullTextIndexRetirementNames.length > 0)
								interimPrimary.fullTextIndexRetirements = fullTextIndexRetirementNames.map((name) => ({ name }));
							else delete interimPrimary.fullTextIndexRetirements;
						}
						armFullTextLiveStateRestore?.();
						Table.dbisDB.put(persistedPrimary.key, interimPrimary);
						if (pinAudit && Table.audit !== true) Table.enableAuditing();
						hasChanges = true;
					}
					fullTextValuesForPersistence = compiled;
					fullTextPersistencePending = !definitionsEqual(compiled, persistedFullTextValues);
					activeFullTextIndexes = compiled;
				} else {
					const retained = retainFullTextDefinitions(
						persistedFullTextValues,
						durableAttributes,
						validationAttributes,
						fullTextWarning
					);
					if (retained.length > 0 && audit === false)
						throw new ClientError(
							`Table '${databaseName}.${tableName}' must keep audit logging enabled while @fullText is declared`,
							400
						);
					fullTextValuesForPersistence = persistedFullTextValues;
					activeFullTextIndexes = rootStore instanceof RocksDatabase && finalAudit ? retained : [];
				}
				fullTextFieldsForPersistence ??= validateFullTextFields(fullTextValuesForPersistence);
			}
			if (activeFullTextIndexes !== undefined) {
				const durableGenerationDefinitions = readPersistedFullTextDefinitions(
					persistedFullTextValues,
					fullTextValidationAttributes ?? Table.attributes,
					fullTextWarning
				);
				const finalGenerationDefinitions = readPersistedFullTextDefinitions(
					fullTextValuesForPersistence ?? persistedFullTextValues,
					fullTextValidationAttributes ?? Table.attributes,
					fullTextWarning
				);
				fullTextIndexGenerationMap = reconcileFullTextIndexGenerations(
					durableGenerationDefinitions,
					persistedFullTextState('fullTextIndexGenerations', Table.fullTextIndexGenerations),
					finalGenerationDefinitions,
					createFullTextIndexGeneration
				);
				assertFullTextActivationSupported(rootStore, databaseName, tableName, activeFullTextIndexes);
				if (
					activeFullTextIndexes.length > 0 &&
					rootStore instanceof RocksDatabase &&
					fullTextClearInProgress(rootStore, Table.tableId)
				)
					throw new ClientError(
						`Cannot activate @fullText on '${databaseName}.${tableName}' while Table.clear() is in progress`,
						409
					);
			}
			// it table already exists, get the split segments setting
			if (splitSegments == undefined) splitSegments = Table.splitSegments;
			if (origin === 'cluster') {
				const merged = Table.attributes.slice();
				for (const attribute of attributes) {
					const existing = merged.find((existingAttribute) => existingAttribute.name === attribute.name);
					if (!existing) {
						merged.push(attribute);
						continue;
					}
					// Nodes that apply the same peer definitions in a different order keep different index sets, and
					// this warn is the only signal of it. An absent field and an explicit falsy one declare the same
					// thing, so neither direction of that pair is a difference.
					const discarded = PEER_DECLARABLE_FIELDS.filter(
						(field) =>
							(attribute[field] || existing[field]) &&
							JSON.stringify(attribute[field]) !== JSON.stringify(existing[field])
					);
					if (discarded.length > 0)
						logger.warn(
							`Ignoring peer redefinition of ${databaseName}.${tableName}.${attribute.name} (${discarded
								.map(
									(field) =>
										`${field}: local ${JSON.stringify(existing[field])}, peer ${JSON.stringify(attribute[field])}`
								)
								.join('; ')}); the local schema is authoritative`
						);
				}
				attributes = merged;
			} else if (!attributes.some((attribute) => attribute.isPrimaryKey)) {
				const existingPrimary = Table.attributes.find((attribute: any) => attribute.isPrimaryKey);
				if (existingPrimary && attributes.some((attribute) => attribute.name === existingPrimary.name))
					throw new ClientError(
						`Cannot remove the primary key designation from '${databaseName}.${tableName}.${existingPrimary.name}'`
					);
				if (existingPrimary) attributes = [existingPrimary, ...attributes];
			}
			// On the complete list (a peer's fields merged, an omitted primary key inherited) and before
			// it replaces the live one or reaches the catalog, so a refused declaration changes nothing.
			assertDerivedFieldOwnership(attributes as any[]);
			armFullTextLiveStateRestore?.();
			Table.attributes.splice(0, Table.attributes.length, ...attributes);
			// Re-assert from the live declaration so a stale value on disk (replicated event,
			// v4-era backfill) is corrected on every reload. Gated on `schemaDefinedExplicit` so
			// callers that omit the flag (cluster schema-replication, data loader) don't flip a
			// dynamic table to true via the default at the top of table(), and on origin so a
			// peer-derived definition never overrides the local declaration.
			if (schemaDefinedExplicit && origin !== 'cluster') Table.schemaDefined = schemaDefined;
			// Refresh class-level schema metadata to track docstring/directive changes across reloads.
			Table.description = description;
			Table.properties = properties;
			Table.hidden = hidden;
			// undefined means a non-schema caller (add_attribute, cluster schema events) — don't clobber
			if (cacheControl !== undefined) Table.cacheControl = cacheControl;
		} else {
			if (Array.isArray(attributes)) assertDerivedFieldOwnership(attributes as any[]);
			if (fullTextIndexesExplicit) {
				if (origin === 'cluster') {
					const merged = mergePeerFullTextDefinitions([], fullTextIndexes, attributes, fullTextWarning);
					fullTextValuesForPersistence = merged.values;
					activeFullTextIndexes =
						rootStore instanceof RocksDatabase &&
						(typeof audit === 'boolean' ? audit : envGet(CONFIG_PARAMS.LOGGING_AUDITLOG) === true)
							? merged.definitions
							: [];
				} else {
					const compiled = compileFullTextDefinitions(fullTextIndexes ?? [], attributes);
					if (compiled.length > 0 && !(rootStore instanceof RocksDatabase))
						throw new ClientError(
							`Table '${databaseName}.${tableName}' cannot use @fullText with the LMDB storage engine`,
							400
						);
					if (compiled.length > 0 && audit !== true)
						throw new ClientError(
							`Table '${databaseName}.${tableName}' must explicitly enable audit logging before using @fullText because its transaction log is the derived-index recovery source`,
							400
						);
					fullTextValuesForPersistence = compiled;
					activeFullTextIndexes = compiled;
				}
			}
			fullTextFieldsForPersistence =
				origin === 'cluster'
					? mergePeerFullTextFields(
							undefined,
							fullTextFields,
							[],
							fullTextValuesForPersistence,
							attributes,
							fullTextWarning
						)
					: compileFullTextFields(
							fullTextFields === undefined ? persistedFullTextIndexNames(fullTextValuesForPersistence) : fullTextFields,
							persistedFullTextIndexNames(fullTextValuesForPersistence).map((name) => ({ name })),
							attributes,
							true
						);
			const auditStore = rootStore.auditStore;
			primaryKeyAttribute = attributes.find((attribute) => attribute.isPrimaryKey) || {};
			primaryKey = primaryKeyAttribute.name;
			primaryKeyAttribute.isPrimaryKey = true;
			primaryKeyAttribute.is_hash_attribute = true; // backward-compat: harperdb@4.x reads this field to open the DBI with correct flags
			primaryKeyAttribute.schemaDefined = schemaDefined;
			if (residency) primaryKeyAttribute.residency = residency;
			if (fullTextFieldsForPersistence.length > 0) primaryKeyAttribute.fullTextFields = fullTextFieldsForPersistence;
			else delete primaryKeyAttribute.fullTextFields;
			// Old readers treat every attribute row as live schema, so relationships stay on the ignored primary descriptor.
			if (relationshipDefinitions) primaryKeyAttribute.relationships = relationshipDefinitions;
			if (Array.isArray(fullTextValuesForPersistence) && fullTextValuesForPersistence.length > 0) {
				const durableFullTextIndexes = readPersistedFullTextDefinitions(
					fullTextValuesForPersistence,
					attributes,
					fullTextWarning
				);
				fullTextIndexGenerationMap = reconcileFullTextIndexGenerations(
					[],
					undefined,
					durableFullTextIndexes,
					createFullTextIndexGeneration
				);
				primaryKeyAttribute.fullTextIndexes = fullTextValuesForPersistence;
				primaryKeyAttribute.fullTextIndexGenerations = fullTextIndexGenerationMap;
			}
			// can't change compression after the fact (except threshold), so save only when we create the table
			primaryKeyAttribute.compression = getDefaultCompression();
			if (trackDeletes) primaryKeyAttribute.trackDeletes = true;
			audit = primaryKeyAttribute.audit = typeof audit === 'boolean' ? audit : envGet(CONFIG_PARAMS.LOGGING_AUDITLOG);
			if (expiration) primaryKeyAttribute.expiration = expiration;
			if (eviction) primaryKeyAttribute.eviction = eviction;
			if (replicaExpiration != null) {
				replicaExpirationMsOf(replicaExpiration);
				primaryKeyAttribute.replicaExpiration = replicaExpiration;
			}
			if (replicaRefreshFraction != null) {
				replicaRefreshFractionOf(replicaRefreshFraction);
				primaryKeyAttribute.replicaRefreshFraction = replicaRefreshFraction;
			}
			// persist cacheControl so all threads (and future boots) see it; undefined callers inherit
			// a descriptor value carried by cluster schema events; null (schema has no directive)
			// clears a stale value the carried descriptor may hold
			if (cacheControl === undefined) cacheControl = primaryKeyAttribute.cacheControl;
			else if (cacheControl === null) delete primaryKeyAttribute.cacheControl;
			else primaryKeyAttribute.cacheControl = cacheControl;
			splitSegments ??= false;
			primaryKeyAttribute.splitSegments = splitSegments; // always default to not splitting segments going forward
			if (typeof sealed === 'boolean') primaryKeyAttribute.sealed = sealed;
			if (typeof replicate === 'boolean') primaryKeyAttribute.replicate = replicate;
			// An explicit directive PINS this table's encoding: we persist the boolean, so later changes
			// to the global storage.randomAccessFields default never affect this table. Tables WITHOUT the
			// directive are intentionally not persisted here — they follow the current global default on
			// each open (a runtime lever to flip encoding fleet-wide). Switching either way is safe: the
			// struct READ hook always stays on and struct (0x20-0x3f) vs classic-record (0x40-0x7f) bytes
			// are disjoint, so already-written records still decode; only the encoding of NEW writes changes.
			if (typeof randomAccessFields === 'boolean') primaryKeyAttribute.randomAccessFields = randomAccessFields;
			if (origin) {
				if (!primaryKeyAttribute.origins) primaryKeyAttribute.origins = [origin];
				else if (!primaryKeyAttribute.origins.includes(origin)) primaryKeyAttribute.origins.push(origin);
			}
			logger.trace(`${tableName} table loading, opening primary store`);
			const dbiInit = createOpenDBIObject(false, true);
			dbiInit.compression = primaryKeyAttribute.compression;
			// per-table override of the storage.randomAccessFields default (see OpenDBIObject)
			if (typeof primaryKeyAttribute.randomAccessFields === 'boolean')
				dbiInit.randomAccessStructure = primaryKeyAttribute.randomAccessFields;
			const dbiName = tableName + '/';

			attributesDbi = internalDbisFor(rootStore, target);

			exclusiveLock(); // get an exclusive lock on the database so we can verify that we are the only thread creating the table (and assigning the table id)
			if (rootStore instanceof RocksDatabase && fullTextRetirementInProgress(rootStore, tableName))
				throw new ClientError(
					`Cannot create '${databaseName}.${tableName}' while its previous full-text storage is being retired`,
					409
				);
			const existingTableMeta = (attributesDbi as any).getSync(dbiName);
			if (existingTableMeta && !existingTableMeta.dropping) {
				// table was created while we were setting up; the lock is not reentrant, so release
				// before the recursive reload
				releaseLock();
				releaseResidencyFence?.();
				target.reload(databaseName);
				return declareTable(target, tableDefinition);
			}

			let primaryStore;
			if (existingTableMeta?.dropping) {
				// A previous drop of this table was interrupted after its tombstone
				// was written. Complete it now (under the exclusive lock) so the
				// create below starts from a clean slate; treating the tombstoned
				// entry as an existing table would recurse forever on the stale
				// catalog row.
				if (!completeInterruptedDrop(rootStore, attributesDbi, databaseName, tableName))
					throw new ClientError(
						`Cannot create '${databaseName}.${tableName}' while its interrupted full-text drop is being retired`,
						409
					);
				// This resolves the drop without ever going through the schema-load
				// reconcile below, which is the only other place that returns a spent
				// budget. Without clearing it here too, a table that gets dropped again
				// before any reconcile observes it live in between would have its NEXT
				// interrupted drop inherit this one's spent attempts. Generation-scoped
				// keying (see interruptedDropAttempts) already makes that impossible, but
				// clearing it here too avoids leaving a dead entry behind - for every
				// generation this table has ever spent, not just the one on this row.
				clearInterruptedDropEntries(rootStore.path, tableName);
			}
			// After any interrupted drop completed, and under the lock every drop marker is written under.
			const knownDropTime = (attributesDbi as any).getSync(droppedRowKey(tableName))?.droppedTime;
			if (origin === 'cluster' || createdTime !== undefined) {
				// A peer's generation keeps its stamp, or 0 when its node kept none, so any drop retires it and it is
				// never taken for a table created on a build that stored no stamp.
				const peerCreatedTime = Number.isFinite(createdTime) ? createdTime : 0;
				if (Number.isFinite(knownDropTime) && isDeadGeneration(peerCreatedTime, knownDropTime))
					throw new TableGenerationDroppedError(databaseName, tableName, createdTime, knownDropTime);
				primaryKeyAttribute.createdTime = peerCreatedTime;
			} else {
				// never below the newest drop of this name: a local recreate must read as newer everywhere
				primaryKeyAttribute.createdTime = tableLifecycleTime(knownDropTime);
			}
			if (OMIT_LIFECYCLE_STAMPS_FOR_TEST) delete primaryKeyAttribute.createdTime;
			if (rootStore instanceof RocksDatabase) {
				const journalId = randomUUID();
				let hasPriorStores = Boolean(
					attributesDbi.getSync(droppedRowKey(tableName)) || rootStore.columns.some((name) => name.startsWith(dbiName))
				);
				if (!hasPriorStores) {
					for (const { value } of attributesDbi.getRange({ start: GENERATION_ROW_PREFIX, end: GENERATION_ROW_END })) {
						if (value?.table === tableName) {
							hasPriorStores = true;
							break;
						}
					}
				}
				if (hasPriorStores) generation = journalId;
				createJournal = {
					table: tableName,
					generation: journalId,
					phase: 'creating',
					primaryStore: storeNameFor(dbiName, generation),
					// Shipped 5.3 readers reclaim `stores` even when a bare primary row was published.
					creatingStores: [
						storeNameFor(dbiName, generation),
						...attributes
							.filter((attribute) => attribute.indexed && !attribute.isPrimaryKey && !attribute.relationship)
							.map((attribute) => storeNameFor(`${dbiName}${attribute.name}`, generation)),
					],
				};
				attributesDbi.putSync(generationRowKey(journalId), createJournal);
				primaryStore = openRocksDatabase(rootStore.path, {
					...dbiInit,
					name: storeNameFor(dbiName, generation),
					cache: true,
				} as any);
			} else {
				primaryStore = (rootStore as any).openDB(dbiName, dbiInit as any);
			}
			target.owner(rootStore)?.push(primaryStore);
			unpublishedPrimaryStore = primaryStore;
			primaryStore = handleLocalTimeForGets(primaryStore, rootStore);
			// only a store no table has loaded yet is unnamed; a branch's store carries its own store
			// identity here, which its blob roots resolve from, and must not take the logical name
			rootStore.databaseName ??= databaseName;
			primaryStore.tableId = attributesDbi.getSync(NEXT_TABLE_ID);
			logger.trace(`Assigning new table id ${primaryStore.tableId} for ${tableName}`);
			if (!primaryStore.tableId) primaryStore.tableId = 1;
			attributesDbi.put(NEXT_TABLE_ID, primaryStore.tableId + 1);

			primaryKeyAttribute.tableId = primaryStore.tableId;
			if (generation) primaryKeyAttribute.generation = generation;
			else delete primaryKeyAttribute.generation;
			if (declaresExpiresAt) primaryKeyAttribute.expiryScan = true;
			Table = makeTable({
				isBranch: Boolean(target.branch),
				primaryStore,
				auditStore,
				audit,
				sealed,
				splitSegments,
				replicate,
				trackDeletes,
				expirationMS: expiration && expiration * 1000,
				evictionMS: eviction && eviction * 1000,
				replicaExpirationMS: replicaExpirationMsOf(replicaExpiration),
				replicaRefreshFraction: replicaRefreshFractionOf(replicaRefreshFraction),
				primaryKey,
				tableName,
				tableId: primaryStore.tableId,
				databasePath: databaseName,
				databaseName,
				storageGeneration: generation,
				createdTime: primaryKeyAttribute.createdTime,
				indices: {},
				attributes,
				fullTextIndexes: activeFullTextIndexes ?? [],
				fullTextFields: fullTextFieldsForPersistence,
				fullTextIndexGenerations: fullTextIndexGenerationMap,
				fullTextIndexRetirements: fullTextIndexRetirementNames ?? [],
				schemaDefined,
				dbisDB: attributesDbi,
				residency,
				description,
				properties,
				hidden,
				cacheControl,
			});
			Table.schemaVersion = 1;
			hasChanges = true;
			deferredPrimaryRow = primaryKeyAttribute;
		}
		const indices = Table.indices;
		attributesDbi ??= internalDbisFor(rootStore, target);
		// Any custom index is reopened: openIndex builds its state from the options.
		const indexFor = (dbiKey: string, attribute: any) => {
			const current = indices[attribute.name];
			if (
				rootStore instanceof RocksDatabase &&
				!attribute.indexed?.type &&
				!current?.customIndex &&
				current?.status === 'open' &&
				current.name === storeNameFor(dbiKey, generation)
			)
				return current;
			return openIndex(dbiKey, rootStore, attribute, generation, target.owner(rootStore));
		};
		Table.dbisDB = attributesDbi;
		generation ??= attributesDbi.getSync(tableName + '/')?.generation;
		// A cluster-origin list can miss a descriptor another thread committed moments ago, so removal
		// reconciliation is reserved for local schema authoring; on a create the rows can only be aborted state.
		const reconcileRemovals = origin !== 'cluster' || Boolean(deferredPrimaryRow);
		for (const { key, value } of reconcileRemovals
			? attributesDbi.getRange({ start: tableName + '/', end: tableName + '0' })
			: []) {
			if (value == null || value?.auxiliary) continue;
			let [attributeTableName, attribute_name] = key.toString().split('/');
			if (attribute_name === '') attribute_name = value.name; // primary key
			if (attribute_name) {
				if (attributeTableName !== tableName) continue;
			} else {
				// table attribute for a table with no primary key, we don't want to remove this, so continue on
				continue;
			}
			// a relationship is never stored, so a row under its name is stale
			const storedAttribute = attributes.find(
				(attribute) => attribute.name === attribute_name && !attribute.relationship
			);
			const removeIndex = !storedAttribute?.indexed && value.indexed && !value.isPrimaryKey;
			// rows already present under a create are aborted state
			const staleRow = (!storedAttribute && !value.isPrimaryKey) || Boolean(deferredPrimaryRow);
			if (staleRow || removeIndex) {
				exclusiveLock();
				hasChanges = true;
				if (staleRow) attributesDbi.remove(key);
				if (removeIndex) indicesToUnregister.push(attribute_name);
			}
		}
		const hasHnswDeclaration = attributes.some((attribute) => attribute.indexed?.type === 'HNSW');
		const persistedAudit = hasHnswDeclaration ? persistedPrimaryDescriptor(attributesDbi).descriptor?.audit : undefined;
		// A cluster declaration can apply audit on a create, but deliberately cannot rewrite an existing
		// table's primary row. Do not let an incoming audit value qualify a replicated native descriptor
		// that this node would then persist beside its durable audit:false row.
		const explicitAuditCanBeApplied = origin !== 'cluster' || Boolean(deferredPrimaryRow);
		const auditEnabledForNativeDefault =
			(auditExplicitlyEnabled && explicitAuditCanBeApplied) || (!auditExplicitlyDisabled && persistedAudit === true);
		const auditEnabledForNativePlane =
			!auditExplicitlyDisabled && (auditEnabledForNativeDefault || (persistedAudit == null && Table.audit === true));
		for (const attribute of attributes) {
			const indexed = attribute.indexed;
			if (!indexed || typeof indexed !== 'object' || indexed.type !== 'HNSW') continue;
			const descriptor = attributesDbi.getSync(tableName + '/' + (attribute.name || ''));
			const existingHnsw = descriptor?.indexed?.type === 'HNSW';
			if (indexed.nativePlane == null) {
				if (existingHnsw) {
					if (Object.hasOwn(descriptor.indexed, 'nativePlane')) {
						indexed.nativePlane = descriptor.indexed.nativePlane;
					}
				} else if (
					origin !== 'cluster' &&
					auditEnabledForNativeDefault &&
					CUSTOM_INDEXES.HNSW.canDefaultToNativePlane(rootStore, indexed)
				) {
					indexed.nativePlane = true;
				}
			} else if (origin === 'cluster' && !existingHnsw && indexed.nativePlane) {
				let canRunNative = false;
				try {
					canRunNative = auditEnabledForNativeDefault && CUSTOM_INDEXES.HNSW.canRunNativePlane(rootStore, indexed);
				} catch {}
				if (!canRunNative) {
					logger.warn(
						`Using the JS HNSW index for replicated attribute ${databaseName}.${tableName}.${attribute.name} because this node does not satisfy the nativePlane requirements`
					);
					indexed.nativePlane = false;
				}
			}
		}
		const nativePlaneEnabled =
			origin !== 'cluster' &&
			attributes.some((attribute) => attribute.indexed?.type === 'HNSW' && attribute.indexed.nativePlane);
		if (nativePlaneEnabled && !auditEnabledForNativePlane) {
			throw new ClientError(
				`Table '${databaseName}.${tableName}' must enable audit logging before using nativePlane because its transaction log is the derived-index recovery source; set nativePlane: false to use the JS index`
			);
		}
		if (nativePlaneEnabled && persistedAudit !== true) audit = true;
		if (nativePlaneEnabled && persistedAudit !== true && !attributes.some((attribute) => attribute.isPrimaryKey)) {
			exclusiveLock();
			const primaryKey = primaryDescriptorKey();
			const primaryDescriptor = attributesDbi.getSync(primaryKey);
			if (primaryDescriptor && !tableIsDropping(primaryDescriptor, primaryKey)) {
				Table.enableAuditing();
				attributesDbi.put(primaryKey, { ...primaryDescriptor, audit: true });
				hasChanges = true;
			}
		}
		// TODO: If we have attributes and the schemaDefined flag is not set, turn it on
		// iterate through the attributes to ensure that we have all the dbis created and indexed
		const attributesInPersistenceOrder = nativePlaneEnabled
			? [
					...attributes.filter((attribute) => attribute.isPrimaryKey),
					...attributes.filter((attribute) => !attribute.isPrimaryKey),
				]
			: auditExplicitlyDisabled
				? [
						...attributes.filter((attribute) => !attribute.isPrimaryKey),
						...attributes.filter((attribute) => attribute.isPrimaryKey),
					]
				: attributes;
		for (const attribute of attributesInPersistenceOrder) {
			if (attribute.relationship) {
				refreshRelationshipAttributes = true;
				continue;
			}
			stampComputedFromHash(attribute);
			let dbiKey = tableName + '/' + (attribute.name || '');
			Object.defineProperty(attribute, 'key', { value: dbiKey, configurable: true });
			let attributeDescriptor = attributesDbi.getSync(dbiKey);
			if (attribute.isPrimaryKey) {
				if (!deferredPrimaryRow) persistTableSettings(attribute, attributeDescriptor ? dbiKey : tableName + '/');
				continue;
			}

			if (attributeDescriptor?.attribute && !attributeDescriptor.name) attributeDescriptor.indexed = true; // legacy descriptor

			if (origin === 'cluster' && attributeDescriptor) {
				// An existing descriptor is a local declaration this caller may not have seen yet, so it wins
				// over the incoming definition and is never written back from it.
				applyDurableDeclaration(attribute, attributeDescriptor);
				const abandonedIndexBuild =
					attribute.indexed &&
					(attributeDescriptor.indexingFailed ||
						isAbandonedIndexBuild(attributeDescriptor, workerData?.restartNumber ?? manageThreads.restartNumber));
				if (abandonedIndexBuild) {
					// Recovery is the exception to skipping the handling below, because without it `isIndexing`
					// stays pinned on with nothing left to clear it and every query on the attribute fails with
					// IndexRebuildingError for the life of the worker. It persists the attribute (here and again
					// from runIndexing), so restate the declaration from a descriptor read under the lock.
					exclusiveLock();
					applyDurableDeclaration(attribute, attributesDbi.getSync(dbiKey) ?? attributeDescriptor);
				} else {
					if (attribute.indexed) {
						const dbi = indexFor(dbiKey, attribute);
						// Persisting the indexFormat openIndex just resolved adds a field the descriptor lacks
						// rather than rewriting one it has. Without it an empty index resolves 'versioned', writes
						// versioned nodes, then re-derives 'legacy' on the next load — see indexFormatNeedsPersist.
						if (attribute.indexFormat != null && attributeDescriptor.indexFormat == null) {
							exclusiveLock();
							const durableDescriptor = attributesDbi.getSync(dbiKey);
							if (durableDescriptor && durableDescriptor.indexFormat == null) {
								hasChanges = true;
								attributesDbi.put(dbiKey, { ...durableDescriptor, indexFormat: attribute.indexFormat });
							}
						}
						adoptIndexDescriptor(dbi, attributeDescriptor, indices[attribute.name]);
						dbi.indexNulls = attribute.indexNulls;
						indices[attribute.name] = dbi;
					}
					continue;
				}
			}

			// note that non-indexed attributes do not need a dbi
			const indexType = attribute.indexed && typeof attribute.indexed === 'object' ? attribute.indexed.type : undefined;
			// A checkpoint certifies rows indexed under the old computation (`version` is how application code signals one)
			// `true` and `{}` both mean a bare @computed
			const computedShape = (computed: any) =>
				computed ? JSON.stringify(computed === true ? {} : computed) : undefined;
			const computationChanged =
				computedShape(attributeDescriptor?.computed) !== computedShape(attribute.computed) ||
				attributeDescriptor?.computedFromExpression !== attribute.computedFromExpression ||
				attributeDescriptor?.computedFromHash !== attribute.computedFromHash ||
				attributeDescriptor?.version !== attribute.version;
			const commonChanged =
				!attributeDescriptor ||
				attributeDescriptor.type !== attribute.type ||
				attributeDescriptor.nullable !== attribute.nullable ||
				attributeDescriptor.enumerable !== attribute.enumerable ||
				JSON.stringify(attributeDescriptor.properties) !== JSON.stringify(attribute.properties) ||
				JSON.stringify(attributeDescriptor.elements) !== JSON.stringify(attribute.elements) ||
				computationChanged ||
				// Include `embed` so a source/model change refreshes the embed registry.
				JSON.stringify(attributeDescriptor.embed) !== JSON.stringify(attribute.embed);
			// any metadata difference (drives persistence). `decide` is compared here and not in
			// `commonChanged`: a changed directive refreshes the decide registry, and a stored decision
			// does not depend on the model, so an indexed decision attribute must not rebuild its index.
			const changed =
				commonChanged ||
				JSON.stringify(attributeDescriptor?.indexed) !== JSON.stringify(attribute.indexed) ||
				JSON.stringify(attributeDescriptor?.decide) !== JSON.stringify(attribute.decide) ||
				fieldsDiffer(attributeDescriptor, attribute, DECLARED_METADATA_FIELDS);
			// structure-affecting difference (drives reindex) — ignores search-only option changes and
			// representation-only differences (key order, string-vs-number) via structuralIndexKey
			const indexOptionsStructurallyChanged =
				structuralIndexKey(attributeDescriptor?.indexed) !== structuralIndexKey(attribute.indexed);
			const structurallyChanged = commonChanged || indexOptionsStructurallyChanged;
			if (attribute.indexed) {
				// The restart generation that owns any in-progress build of this index. Use the
				// worker's stable startup generation (workerData.restartNumber), NOT the mutable
				// manageThreads counter: during a worker's shutdown/drain the global counter has
				// already advanced to the replacement generation, so stamping that would make the
				// replacement worker see an equal generation (and a possibly-reused PID) and skip
				// crash-recovery, leaving the index stuck. Falls back to manageThreads.restartNumber
				// on the main thread, where workerData is undefined (and it is initialized to 1).
				const currentRestartGeneration = workerData?.restartNumber ?? manageThreads.restartNumber;
				const dbi = indexFor(dbiKey, attribute);
				if (deferredPrimaryRow) indices[attribute.name] = dbi; // private until published; lets the rollback close it
				// openIndex resolves and stamps attribute.indexFormat for a versioned-capable (RocksDB
				// custom-object) index. An index created before this field existed has no indexFormat on
				// disk; persist the resolved value now — even when nothing else changed — so the format is
				// durable BEFORE any node is written. Otherwise an empty pre-existing index would resolve
				// 'versioned', write versioned nodes, and on the next load re-derive 'legacy' from the
				// now-non-empty store, opening versioned data with the legacy decoder (silent corruption).
				// (Scoped by attribute.indexFormat != null: only RocksDB custom-object indexes set it.)
				let storedRow = attributeDescriptor ?? attribute;
				const indexFormatNeedsPersist =
					attribute.indexFormat != null && attributeDescriptor?.indexFormat !== attribute.indexFormat;
				if (
					changed ||
					indexFormatNeedsPersist ||
					attributeDescriptor?.indexingFailed ||
					isAbandonedIndexBuild(attributeDescriptor, currentRestartGeneration)
				) {
					hasChanges = true;
					exclusiveLock();
					attributeDescriptor = attributesDbi.getSync(dbiKey);
					if (
						structurallyChanged ||
						attributeDescriptor?.indexingFailed ||
						isAbandonedIndexBuild(attributeDescriptor, currentRestartGeneration)
					) {
						hasChanges = true;
						if (attribute.indexNulls === undefined) attribute.indexNulls = true;
						let hasExistingData = false;
						for (let _entry of Table.primaryStore.getRange({ start: true })) {
							hasExistingData = true;
							break;
						}
						// an index left unregistered while records changed still holds their old entries, and only a
						// build clears them
						if (!hasExistingData) for (const _key of dbi.getKeys({ limit: 1 })) hasExistingData = true;
						const indexOptionsChanged =
							structuralIndexKey(attributeDescriptor?.indexed) !== structuralIndexKey(attribute.indexed);
						// until its reload, another thread writes the first records under the previous options
						const previousType = attributeDescriptor?.indexed?.type;
						const definitionChanged =
							rootStore instanceof RocksDatabase &&
							Boolean(attributeDescriptor?.indexed) &&
							Boolean(indexType || previousType) &&
							indexOptionsChanged;
						if (hasExistingData || definitionChanged) {
							// When the index definition itself has structurally changed (different distance
							// metric, M, quantization, etc.), any
							// previous lastIndexedKey checkpoint is for a graph built under the old options —
							// resuming from it would mix two incompatible graphs. Reset to undefined so
							// runIndexing clears the dbi and starts from scratch.
							// For pure crash-recovery (same options, different PID/restartNumber) — including a
							// representation-only option difference — preserve the checkpoint so the backfill
							// resumes rather than restarts. Canonicalized to match structurallyChanged above.
							// Only a checkpoint runIndexing stamped with its own key resumes: earlier releases advanced
							// lastIndexedKey past failed and unflushed index writes, so any other is a full rebuild.
							const uncertifiedCheckpoint =
								attributeDescriptor?.lastIndexedKey !== undefined &&
								(attributeDescriptor.checkpointCertified === undefined ||
									!isCertifiedCheckpointAlgorithm(attributeDescriptor.checkpointAlgorithm) ||
									compareKeys(attributeDescriptor.checkpointCertified, attributeDescriptor.lastIndexedKey) !== 0);
							attribute.lastIndexedKey =
								indexOptionsChanged || computationChanged || uncertifiedCheckpoint
									? undefined
									: (attributeDescriptor?.lastIndexedKey ?? undefined);
							if (attribute.lastIndexedKey !== undefined) {
								attribute.checkpointCertified = attribute.lastIndexedKey;
								attribute.checkpointAlgorithm = attributeDescriptor.checkpointAlgorithm;
							} else if (isApplicationComputed(attribute)) {
								// certifies nothing until this build stamps it; the previous build's stamp must not carry over
								attribute.checkpointAlgorithm = CHECKPOINT_ALGORITHM;
							}
							// Explicit reindex is the upgrade path from a legacy (un-versioned) custom-index
							// object store to the versioned, VT-cacheable format. A full rebuild from scratch
							// (lastIndexedKey === undefined) clears the store and rewrites every node, so the
							// new nodes can carry versions: flip the persisted format and re-arm the dbi encoder
							// (openIndex armed it from the pre-rebuild format, which for a legacy index was
							// un-versioned). A crash-recovery resume (lastIndexedKey preserved) keeps the
							// existing format — its partial graph was already written under it.
							if (
								rootStore instanceof RocksDatabase &&
								indexType &&
								CUSTOM_INDEXES[indexType]?.useObjectStore &&
								!hnswAutoVersionDisabled() &&
								attribute.lastIndexedKey === undefined
							) {
								attribute.indexFormat = dbi.indexFormat = 'versioned';
								armVersionedIndexEncoder(dbi, rootStore);
							}
							claimIndexBuild(attribute, dbi, currentRestartGeneration);
							// Explainability: log which trigger fired so an unexpected rebuild is diagnosable. harper#1357
							const reindexReasons: string[] = [];
							if (commonChanged)
								reindexReasons.push(attributeDescriptor ? 'attribute-definition-changed' : 'new-index');
							if (attributeDescriptor && indexOptionsStructurallyChanged)
								reindexReasons.push('structural-options-changed');
							if (attributeDescriptor?.indexingFailed) reindexReasons.push('indexing-failed-retry');
							if (attributeDescriptor?.indexingPID && attributeDescriptor.indexingPID !== process.pid)
								reindexReasons.push(`crash-recovery(pid=${attributeDescriptor.indexingPID})`);
							if (attributeDescriptor?.restartNumber < currentRestartGeneration) reindexReasons.push('restart-number');
							if (uncertifiedCheckpoint) reindexReasons.push('uncertified-checkpoint');
							if (
								attributeDescriptor?.indexingPID === process.pid &&
								manageThreads.processIncarnation != null &&
								attributeDescriptor.indexingIncarnation !== manageThreads.processIncarnation
							)
								reindexReasons.push('abandoned-build(previous process incarnation)');
							logger.info(
								`reindex ${databaseName}.${tableName}.${attribute.name}: reason=${reindexReasons.join(',') || 'unknown'}`
							);
							// we only set indexing nulls to true if new or reindexing, we can't have partial indexing of null
							attributesToIndex.push(attribute);
						} else if (isApplicationComputed(attribute)) {
							// nothing to cover; stamped here so the previous computation's stamp is not carried over below
							attribute.checkpointAlgorithm =
								typeof attribute.computed.from === 'function' ? RESOLVED_CHECKPOINT_ALGORITHM : CHECKPOINT_ALGORITHM;
						}
					} else if (attributeDescriptor.indexingPID) {
						// Metadata-only change (e.g. a search-only option like efConstructionSearch) while a
						// backfill is in progress: we did NOT re-trigger indexing, so carry over the in-progress
						// indexing state instead of persisting a descriptor that looks complete — otherwise other
						// workers / a reload would treat the still-partial index as ready and return incomplete results.
						copyFields(attribute, attributeDescriptor, INDEX_BUILD_FIELDS);
					}
					// The declared attribute never carries the stamp or the null handling its build chose, so a
					// rewrite that drops them makes a completed index look like a pre-stamp build, and reopens it
					// without the null entries it holds.
					if (attribute.checkpointAlgorithm === undefined && attributeDescriptor?.checkpointAlgorithm !== undefined)
						attribute.checkpointAlgorithm = attributeDescriptor.checkpointAlgorithm;
					if (attribute.indexNulls === undefined && attributeDescriptor?.indexNulls !== undefined)
						attribute.indexNulls = attributeDescriptor.indexNulls;
					attributesDbi.put(dbiKey, attribute);
					storedRow = attribute;
				}
				if (attribute.checkpointAlgorithm === undefined && attributeDescriptor?.checkpointAlgorithm !== undefined)
					attribute.checkpointAlgorithm = attributeDescriptor.checkpointAlgorithm;
				// A build in progress, claimed here or by another thread, holds queries off a newly opened handle too.
				adoptIndexDescriptor(dbi, storedRow, indices[attribute.name]);
				if (attributeDescriptor?.indexNulls && attribute.indexNulls === undefined) attribute.indexNulls = true;
				dbi.indexNulls = attribute.indexNulls;
				indices[attribute.name] = dbi;
			} else if (changed) {
				hasChanges = true;
				exclusiveLock();
				attributesDbi.put(dbiKey, attribute);
			}
		}
		if (!deferredPrimaryRow && !attributes.some((attribute) => attribute.isPrimaryKey))
			persistTableSettings({}, primaryDescriptorKey());
		if (
			!deferredPrimaryRow &&
			(fullTextPersistencePending ||
				fullTextFieldsForPersistence !== undefined ||
				(rootStore instanceof RocksDatabase &&
					activeFullTextIndexes !== undefined &&
					Array.isArray(fullTextValuesForPersistence)))
		) {
			const { key, descriptor } = persistedPrimaryDescriptor(attributesDbi);
			if (descriptor && !tableIsDropping(descriptor, key)) {
				const updatedPrimary = { ...descriptor };
				if (fullTextFieldsForPersistence?.length) updatedPrimary.fullTextFields = fullTextFieldsForPersistence;
				else if (fullTextFieldsForPersistence) delete updatedPrimary.fullTextFields;
				if (Array.isArray(fullTextValuesForPersistence) && fullTextValuesForPersistence.length > 0) {
					updatedPrimary.fullTextIndexes = fullTextValuesForPersistence;
					updatedPrimary.fullTextIndexGenerations = fullTextIndexGenerationMap;
				} else if (Array.isArray(fullTextValuesForPersistence)) {
					delete updatedPrimary.fullTextIndexes;
					delete updatedPrimary.fullTextIndexGenerations;
				}
				const activeNames = new Set(persistedFullTextIndexNames(updatedPrimary.fullTextIndexes));
				const retirements = new Set(persistedFullTextIndexNames(descriptor.fullTextIndexRetirements));
				for (const name of persistedFullTextIndexNames(descriptor.fullTextIndexes))
					if (!activeNames.has(name)) retirements.add(name);
				for (const name of activeNames) retirements.delete(name);
				fullTextIndexRetirementNames = [...retirements].sort();
				if (fullTextIndexRetirementNames.length > 0)
					updatedPrimary.fullTextIndexRetirements = fullTextIndexRetirementNames.map((name) => ({ name }));
				else delete updatedPrimary.fullTextIndexRetirements;
				if (
					!definitionsEqual(descriptor.fullTextIndexes, updatedPrimary.fullTextIndexes) ||
					!definitionsEqual(descriptor.fullTextFields, updatedPrimary.fullTextFields) ||
					JSON.stringify(descriptor.fullTextIndexGenerations ?? {}) !==
						JSON.stringify(updatedPrimary.fullTextIndexGenerations ?? {}) ||
					JSON.stringify(descriptor.fullTextIndexRetirements ?? []) !==
						JSON.stringify(updatedPrimary.fullTextIndexRetirements ?? [])
				) {
					exclusiveLock();
					attributesDbi.put(key, updatedPrimary);
					hasChanges = true;
				}
			}
		}
		if (residency && !deferredPrimaryRow) {
			const { key, descriptor } = persistedPrimaryDescriptor(attributesDbi);
			if (descriptor && !descriptor.residency) {
				markShardingConversion(attributesDbi, tableName, descriptor, rootStore, databaseName);
				attributesDbi.putSync(key, { ...descriptor, residency });
				hasChanges = true;
			}
			Table._setResidencyPolicy(residency);
		}
		// The primary row is what makes a table loadable, so it lands last: a scan on another thread that
		// runs mid-create skips the table instead of building (and announcing) a partial one. It already
		// carries this table's relationships (set on primaryKeyAttribute above), so the persistence block
		// below is a no-op for a create — a table is never published with an incomplete relationship list.
		if (deferredPrimaryRow) {
			attributesDbi.put(tableName + '/', deferredPrimaryRow);
			// That write, not the registration below, is the publish point: it is durable from here
			// (on LMDB releaseLock()'s finally commits this create's write transaction even while an
			// error unwinds), so any later throw must leave the catalog alone. Rolling back past it
			// would delete the attribute rows out from under a live primary row and leave every
			// thread loading the primary-only schema this change exists to prevent.
			published = true;
			if (createJournal) attributesDbi.remove(generationRowKey(createJournal.generation));
			setTable(tables, tableName, Table);
		}
		// a table with no declared primary key has no attribute row to carry relationships, and the
		// loop above never visits its descriptor
		if (relationshipDefinitions) {
			const relationshipsKey = primaryDescriptorKey();
			if (!relationshipListsEqual(attributesDbi.getSync(relationshipsKey)?.relationships, relationshipDefinitions)) {
				exclusiveLock();
				const currentPrimaryAttribute = attributesDbi.getSync(relationshipsKey);
				// a missing row means a concurrent drop completed; writing one back would resurrect the table
				if (
					currentPrimaryAttribute &&
					!tableIsDropping(currentPrimaryAttribute, relationshipsKey) &&
					!relationshipListsEqual(currentPrimaryAttribute.relationships, relationshipDefinitions)
				) {
					attributesDbi.put(relationshipsKey, { ...currentPrimaryAttribute, relationships: relationshipDefinitions });
					hasChanges = true;
				}
			}
		}
	} catch (error) {
		let restored = false;
		if (restoreFullTextLiveState) {
			try {
				restoreFullTextLiveState();
				restored = true;
			} catch (restoreError) {
				logger.error(`Could not restore the live schema for ${databaseName}.${tableName}`, restoreError);
			}
		}
		if (unpublishedPrimaryStore && !published) discardUnpublishedTable();
		else if (published && tables[tableName] !== Table) discardUnregisteredClass();
		if (restored && !target.branch) {
			try {
				const operation = signalling.signalSchemaChange(
					new SchemaEventMsg(process.pid, 'schema-change', Table.databaseName, Table.tableName)
				);
				void operation?.catch((signalError: unknown) =>
					logger.error(`Could not signal restored schema progress for ${databaseName}.${tableName}`, signalError)
				);
			} catch (signalError) {
				logger.error(`Could not signal restored schema progress for ${databaseName}.${tableName}`, signalError);
			}
		}
		throw error;
	} finally {
		try {
			releaseLock();
		} finally {
			releaseResidencyFence?.();
		}
	}
	if (fullTextFieldsForPersistence !== undefined) Table.fullTextFields = fullTextFieldsForPersistence;
	if (activeFullTextIndexes !== undefined) {
		Table.fullTextIndexes = activeFullTextIndexes;
		Table.fullTextIndexGenerations = fullTextIndexGenerationMap;
		Table.fullTextIndexRetirements = fullTextIndexRetirementNames ?? [];
	}
	// Only once the declaration has succeeded, since a declaration that fails leaves the row indexed. Unregistered,
	// never dropped: other threads write to the store until their reload unregisters it.
	for (const name of indicesToUnregister) {
		if (!attributes.some((attribute) => attribute.name === name && attribute.indexed && !attribute.relationship))
			delete Table.indices[name];
	}
	if (hasChanges || refreshRelationshipAttributes) Table.schemaVersion++;
	const operationBeforeRefresh = Table.indexingOperation;
	if (hasChanges || refreshRelationshipAttributes || refreshedLiveAttributes) Table.updatedAttributes();
	logger.trace(`${tableName} table loading, running index`);
	const branchPath = target.branch?.path;
	if (attributesToIndex.length > 0) {
		const build = launchIndexing(Table, attributesToIndex, branchPath);
		// a function `from` registered by updatedAttributes can have started a repair
		const repair = Table.indexingOperation !== operationBeforeRefresh ? Table.indexingOperation : undefined;
		Table.indexingOperation = repair ? Promise.all([repair, build]).then(() => undefined) : build;
	} else if (hasChanges)
		signalling.signalSchemaChange(
			new SchemaEventMsg(process.pid, 'schema-change', Table.databaseName, Table.tableName, undefined, branchPath)
		);
	refreshDerivedIndexes(Table);
	// after updatedAttributes, so a resolver it removed does not count
	if (!target.branch) requestComputedIndexRepair(Table);

	if (typeof replicate === 'boolean' && origin !== 'cluster') Table.replicate = replicate;
	Table.origin = origin;
	// scope-private: replication and other global subscribers must not learn of a branch class
	if ((hasChanges || refreshRelationshipAttributes) && !target.branch) {
		databaseEventsEmitter.emit('updateTable', Table, origin !== 'cluster');
	}
	// A peer's expiration reaches a table this call created through makeTable, as a catalog load. It never
	// configures an existing table, and applying it here would mark the TTL as this thread's own declaration.
	if (origin === 'cluster') expiration = eviction = scanInterval = undefined;
	if (inheritedTtl) {
		expiration ??= inheritedTtl.expiration ?? 0;
		eviction ??= inheritedTtl.eviction ?? 0;
	}
	if (
		expiration ||
		eviction ||
		scanInterval ||
		((expiration === 0 || eviction === 0) && (Table.expirationMS || Table.evictionMS)) ||
		replicaExpiration !== undefined ||
		replicaRefreshFraction !== undefined ||
		declaresExpiresAt
	)
		Table.setTTLExpiration({
			expiration,
			eviction,
			scanInterval,
			replicaExpiration,
			replicaRefreshFraction,
			fromSchema: true,
			isolatedApplicationOwner,
		});
	logger.trace(`${tableName} table loaded`);

	return Table as TableResourceType;
	// A migrated catalog can retain a named primary descriptor beside a bare table tombstone, so a
	// drop in flight has to be checked on both representations.
	function tableIsDropping(descriptor: any, descriptorKey: string) {
		if (descriptor?.dropping) return true;
		return descriptorKey !== tableName + '/' && attributesDbi.getSync(tableName + '/')?.dropping;
	}
	// The catalog row initStores() reads a table's settings from: the primary key's own row when it
	// has one, and the bare table row otherwise.
	function primaryDescriptorKey() {
		return persistedPrimaryDescriptor(attributesDbi).key;
	}
	function persistTableSettings(attribute: any, dbiKey: string) {
		const attributeDescriptor = attributesDbi.getSync(dbiKey) || {};
		if (namesOneTtlField) inheritedTtl = savedTtlOf(attributeDescriptor);
		// Persist schemaDefined when the explicit live value disagrees with disk. Without this,
		// a stale `false` (from a v4-era write or replicated event) survives every reload: the
		// in-memory re-assert in the existing-Table branch only fixes the worker that ran @table,
		// but other workers' next disk-load re-reads the stale value. The whole settings update is
		// gated off for cluster-origin callers: their values come from this worker's (possibly
		// stale) snapshot, so a rewrite could revert a newer local declaration already on disk.
		const schemaDefinedMismatch = schemaDefinedExplicit && attributeDescriptor.schemaDefined !== schemaDefined;
		const primaryKeyChanged =
			attribute.isPrimaryKey && fieldsDiffer(attributeDescriptor, attribute, PRIMARY_KEY_DECLARED_FIELDS);
		// primary key can't change indexing, but settings can change
		if (
			origin !== 'cluster' &&
			(schemaDefinedMismatch ||
				primaryKeyChanged ||
				(typeof audit === 'boolean' && audit !== attributeDescriptor.audit) ||
				(sealed !== undefined && sealed !== attributeDescriptor.sealed) ||
				(replicate !== undefined && replicate !== attributeDescriptor.replicate) ||
				ttlChanged(expiration, attributeDescriptor.expiration) ||
				ttlChanged(eviction, attributeDescriptor.eviction) ||
				(replicaExpiration != null && replicaExpiration !== attributeDescriptor.replicaExpiration) ||
				(replicaRefreshFraction != null && replicaRefreshFraction !== attributeDescriptor.replicaRefreshFraction) ||
				(!attributeDescriptor.expiryScan && (declaresExpiresAt || storedExpiresAt())) ||
				attribute.type !== attributeDescriptor.type)
		) {
			exclusiveLock();
			const currentPrimaryAttribute = attributesDbi.getSync(dbiKey);
			if (!currentPrimaryAttribute || tableIsDropping(currentPrimaryAttribute, dbiKey)) return;
			if (namesOneTtlField) inheritedTtl = savedTtlOf(currentPrimaryAttribute);
			const updatedPrimaryAttribute = { ...currentPrimaryAttribute };
			if (typeof audit === 'boolean') {
				if (audit) Table.enableAuditing();
				updatedPrimaryAttribute.audit = audit;
			}
			// Rows already stamped under a TTL being cleared, or by an @expiresAt field, keep their expiry, and only a
			// cleanup scan removes them: a load of a table marked this way keeps the daily scan a table without a TTL
			// would not arm, also after the directive is removed.
			if (
				(expiration === 0 && savedTtlSeconds(currentPrimaryAttribute.expiration)) ||
				(eviction === 0 && savedTtlSeconds(currentPrimaryAttribute.eviction)) ||
				declaresExpiresAt ||
				storedExpiresAt()
			)
				updatedPrimaryAttribute.expiryScan = true;
			if (expiration) updatedPrimaryAttribute.expiration = expiration;
			else if (expiration === 0) delete updatedPrimaryAttribute.expiration;
			if (eviction) updatedPrimaryAttribute.eviction = eviction;
			else if (eviction === 0) delete updatedPrimaryAttribute.eviction;
			if (replicaExpiration != null) {
				replicaExpirationMsOf(replicaExpiration);
				updatedPrimaryAttribute.replicaExpiration = replicaExpiration;
			}
			if (replicaRefreshFraction != null) {
				replicaRefreshFractionOf(replicaRefreshFraction);
				updatedPrimaryAttribute.replicaRefreshFraction = replicaRefreshFraction;
			}
			if (sealed !== undefined) updatedPrimaryAttribute.sealed = sealed;
			if (replicate !== undefined) updatedPrimaryAttribute.replicate = replicate;
			if (attribute.type) updatedPrimaryAttribute.type = attribute.type;
			if (attribute.isPrimaryKey) copyFields(updatedPrimaryAttribute, attribute, PRIMARY_KEY_DECLARED_FIELDS);
			if (schemaDefinedMismatch) updatedPrimaryAttribute.schemaDefined = schemaDefined;
			hasChanges = true; // send out notification of the change
			attributesDbi.put(dbiKey, updatedPrimaryAttribute);
		}
	}
	// The catalog of a published table stays, but a class the registration never accepted is
	// unreachable, so release what makeTable() registered process-wide instead of leaving its timers
	// and reclamation handler live for the process. The stores stay open: the table is durable, and
	// whichever scan reloads it opens its own handles.
	function discardUnregisteredClass() {
		try {
			Table.cleanup();
		} catch (discardError) {
			logger.warn(`Error releasing the unregistered class of ${databaseName}.${tableName}`, discardError);
		}
	}
	function discardUnpublishedTable() {
		let storeDropFailed = false;
		const discard = (description: string, action: () => unknown) => {
			try {
				action();
				return true;
			} catch (discardError) {
				logger.warn(
					`Error discarding ${description} of the failed create of ${databaseName}.${tableName}`,
					discardError
				);
				return false;
			}
		};
		discard('catalog rows', () => {
			for (const attribute of attributes) {
				if (!attribute.isPrimaryKey && !attribute.relationship) attributesDbi.remove(tableName + '/' + attribute.name);
			}
		});
		if (Table) discard('callbacks', () => Table.cleanup());
		// an LMDB store is a per-environment handle slot shared with every thread and still inside this
		// create's write transaction; only RocksDB column-family handles hold native state to release
		if (rootStore instanceof RocksDatabase) {
			if (createJournal) {
				const suffix = '@' + createJournal.generation;
				const stores = new Set(createJournal.creatingStores);
				for (const columnName of [...((rootStore as any).columns as string[])]) {
					if (stores.has(columnName) || columnName.endsWith(suffix))
						if (!discard(`store ${columnName}`, () => dropColumnFamily(rootStore, columnName))) storeDropFailed = true;
				}
				if (!storeDropFailed)
					discard('generation journal row', () => attributesDbi.remove(generationRowKey(createJournal.generation)));
			}
			const closeOrRetain = (description: string, store: any) => {
				if (!discard(description, () => store.close())) target.owner(rootStore)?.retain?.(store);
			};
			for (const indexName in Table?.indices ?? {}) closeOrRetain(`index ${indexName}`, Table.indices[indexName]);
			closeOrRetain('primary store', unpublishedPrimaryStore);
		}
	}
	// Acquire an exclusive lock for attribute updates
	function exclusiveLock() {
		if (releaseExclusiveLock) return;
		if (rootStore instanceof RocksDatabase) {
			acquireUpdateAttributesLock(rootStore, `table '${databaseName}.${tableName}'`);
			releaseExclusiveLock = () => releaseUpdateAttributesLock(rootStore);
		} else {
			// we only need an exclusive transaction lock in lmdb
			rootStore.transactionSync(() => {
				return {
					then(callback) {
						releaseExclusiveLock = callback;
					},
				};
			});
		}
	}
	// idempotent: the early release before the recursive reload and the finally both run, and a
	// second unlock could release another thread's lock
	function releaseLock() {
		const release = releaseExclusiveLock;
		releaseExclusiveLock = undefined;
		if (release) release();
	}
}
/**
 * Canonical key of the options that shape what an index stores. It leaves out search-only options (a custom
 * index's static `searchOnlyOptions`), sorts keys and coerces numeric-looking string scalars, so neither a
 * search setting nor a representation-only difference forces a rebuild. harper#1357
 */
function structuralIndexKey(indexed: any): string {
	const searchOnlyOptions: string[] | undefined = CUSTOM_INDEXES[indexed?.type]?.searchOnlyOptions;
	if (searchOnlyOptions) {
		indexed = { ...indexed };
		for (const key of searchOnlyOptions) delete indexed[key];
	}
	return JSON.stringify(canonicalizeIndexOptions(indexed));
}
/** What an open handle of the index is for; every plain index stores the same thing. */
function indexDefinitionOf(indexed: any): string {
	return indexed?.type ? structuralIndexKey(indexed) : '';
}
/**
 * Stable structural form for deciding whether an index must be rebuilt. `coerceZero` extends numeric
 * coercion to zero; a truthiness-sensitive numeric option must normalize its value before using it.
 */
export function canonicalizeIndexOptions(value: any, coerceZero = false): any {
	if (Array.isArray(value)) return value.map((item) => canonicalizeIndexOptions(item, coerceZero));
	if (value && typeof value === 'object') {
		const canonical: Record<string, any> = {};
		const customIndex = value.type && (CUSTOM_INDEXES as Record<string, any>)[value.type];
		for (const key of Object.keys(value).sort()) {
			if (customIndex?.truthyStructuralOptions?.has(key)) {
				if (value[key]) canonical[key] = true;
				continue;
			}
			const optionValue = customIndex?.normalizeOptionValue
				? customIndex.normalizeOptionValue(key, value[key])
				: value[key];
			canonical[key] = canonicalizeIndexOptions(
				optionValue,
				coerceZero || Boolean(customIndex?.numericOptions?.has(key))
			);
		}
		return canonical;
	}
	if (typeof value === 'string' && value.trim() !== '') {
		const numeric = Number(value);
		if ((numeric !== 0 || coerceZero) && Number.isFinite(numeric)) return numeric;
	}
	return value;
}
// Bumped when a change alters which keys a checkpoint may certify. A descriptor stamped by any other
// version resumes as uncertified (full rebuild) rather than being trusted, and a completed index keeps
// the stamp of the build that wrote it.
export const CHECKPOINT_ALGORITHM = 6;
// CHECKPOINT_ALGORITHM's certification, plus: every row it covers of an application-computed attribute was
// computed by a registered resolver. An unresolved stamp on such an attribute is rebuilt once a resolver registers.
export const RESOLVED_CHECKPOINT_ALGORITHM = 7;
// The resolved stamps of builds that could write an entry from a row a writer had since replaced (3, harper#2099),
// and that could lose a custom index's row to a concurrent write (5, harper#5724). Their rows were still computed
// by a resolver, so a completed index is not rebuilt for one; their checkpoints are not resumed.
const EARLIER_RESOLVED_CHECKPOINT_ALGORITHMS: readonly unknown[] = [3, 5];
function isCertifiedCheckpointAlgorithm(algorithm: unknown): boolean {
	return algorithm === CHECKPOINT_ALGORITHM || algorithm === RESOLVED_CHECKPOINT_ALGORITHM;
}
function isResolvedCheckpointAlgorithm(algorithm: unknown): boolean {
	return algorithm === RESOLVED_CHECKPOINT_ALGORITHM || EARLIER_RESOLVED_CHECKPOINT_ALGORITHMS.includes(algorithm);
}
// Computed by code the catalog does not hold (a function `from` or a setComputedAttribute resolver), so a
// thread without that code builds its index with undefined values.
function isApplicationComputed(attribute: any): boolean {
	return Boolean(attribute?.computed) && !attribute.computedFromExpression && !attribute.relationship;
}
function isRealResolver(resolver: any): boolean {
	return typeof resolver === 'function' && !resolver.unresolved;
}
// The catalog cannot hold a function, so a function `from` is compared by its source. The catalog stores one as
// `{from: undefined}`, so an attribute of that shape was read from the catalog and keeps the hash it carries.
function stampComputedFromHash(attribute: any) {
	const computed = attribute.computed;
	if (!attribute.computedFromExpression && typeof computed?.from === 'function')
		attribute.computedFromHash = createHash('sha256').update(computed.from.toString()).digest('base64url').slice(0, 22);
	else if (
		attribute.computedFromExpression ||
		!computed ||
		typeof computed !== 'object' ||
		!Object.hasOwn(computed, 'from') ||
		computed.from !== undefined
	)
		delete attribute.computedFromHash;
}
function claimIndexBuild(attribute: any, dbi: any, restartGeneration: number) {
	stampIndexBuildClaim(attribute, restartGeneration);
	armIndexBuild(attribute, dbi);
}
function armIndexBuild(attribute: any, dbi: any) {
	dbi.isIndexing = true;
	Object.defineProperty(attribute, 'dbi', { value: dbi, configurable: true, enumerable: false });
}
function stampIndexBuildClaim(attribute: any, restartGeneration: number) {
	attribute.indexingPID = process.pid;
	// Persist the owning restart generation so the trigger can re-detect an incomplete index after a worker
	// restart even when the new process reuses the old PID. Cleared on clean completion; left in place on
	// failure/crash so the next, higher-numbered restart re-triggers the backfill.
	attribute.restartNumber = restartGeneration;
	if (manageThreads.processIncarnation != null) attribute.indexingIncarnation = manageThreads.processIncarnation;
	attribute.indexingBuildId = randomBytes(8).toString('hex');
	delete attribute.indexingFailed;
}
function buildSuperseded(Table: any, attributes: any[]): boolean {
	return (
		generationSuperseded(Table) ||
		attributes.some((attribute) => Table.dbisDB.getSync(attribute.key)?.indexingBuildId !== attribute.indexingBuildId)
	);
}
function generationSuperseded(Table: any): boolean {
	return (
		(workerData && workerData.restartNumber !== manageThreads.restartNumber) ||
		Table.primaryStore.rootStore.status === 'closed'
	);
}
// A build owns its row only while the row carries its id: a declaration that starts no rebuild keeps the id, and
// one that rebuilds, de-indexes or removes the attribute does not. An owner writes only its own fields, under the
// lock declarations take, so the declaration the row holds stays.
function putIndexBuildRow(Table: any, attribute: any, buildId: string | undefined, state = attribute): boolean {
	let written = false;
	const writeIfOwned = () => {
		const current = Table.dbisDB.getSync(attribute.key);
		if (buildId === undefined || current?.indexingBuildId !== buildId) return;
		const row = { ...current };
		copyFields(row, state, INDEX_BUILD_FIELDS);
		Table.dbisDB.putSync(attribute.key, row);
		written = true;
	};
	const rootStore = Table.primaryStore.rootStore;
	if (rootStore instanceof RocksDatabase) {
		acquireUpdateAttributesLock(rootStore, `index build '${Table.tableName}.${attribute.name}'`);
		try {
			writeIfOwned();
		} finally {
			releaseUpdateAttributesLock(rootStore);
		}
	} else {
		rootStore.transactionSync(writeIfOwned);
	}
	return written;
}
function launchIndexing(Table: any, attributes: any[], branchPath?: string) {
	// captured before the backfill can rewrite the attributes
	const buildIds = new Map(attributes.map((attribute) => [attribute, attribute.indexingBuildId]));
	const markSettled = () => markAbandonedIndexBuild(Table, Table.primaryStore.rootStore, buildIds);
	return runIndexing(Table, attributes, buildIds, branchPath).then(markSettled, markSettled);
}
const DECLARATION_FIELDS = new Set([
	'type',
	'nullable',
	'indexed',
	'computed',
	'computedFromExpression',
	'computedFromHash',
	'version',
	'elements',
	'properties',
]);
function declarationOf(attribute: any): string {
	return JSON.stringify(
		[...DECLARATION_FIELDS].map((field) =>
			field === 'computed' && attribute.computed === true ? {} : attribute[field]
		)
	);
}
function needsResolvedRebuild(Table: any, attribute: any): boolean {
	return (
		isApplicationComputed(attribute) &&
		Boolean(attribute.indexed) &&
		!attribute.indexed.type &&
		!isResolvedCheckpointAlgorithm(attribute.checkpointAlgorithm) &&
		Boolean(Table.indices[attribute.name]) &&
		!Table.indices[attribute.name].isIndexing &&
		isRealResolver(Table.userResolvers?.[attribute.name])
	);
}
/**
 * Rebuilds each index of an application-computed attribute that now has a resolver but whose catalog
 * descriptor does not certify one covered its rows. Runs on every resolver registration (including the
 * function `from` resolvers `updatedAttributes` installs) and catalog refresh. The claim is made under
 * catalog serialization against the current descriptor, so of several threads registering the same
 * resolver only the first builds; the caller is never failed by it (a registration must not fail
 * application loading).
 */
export function requestComputedIndexRepair(Table: any): void {
	if (isReadOnlyMode() || !Table.attributes?.some((attribute) => needsResolvedRebuild(Table, attribute))) return;
	const rootStore = Table.primaryStore.rootStore;
	// written to the catalog by `claim`, and applied to the live attributes only once those writes are durable
	const claims: { attribute: any; descriptor: any; key: string }[] = [];
	const claim = () => {
		if (isReadOnlyMode() || generationSuperseded(Table) || Table.dbisDB.getSync(Table.tableName + '/')?.dropping)
			return;
		const restartGeneration = workerData?.restartNumber ?? manageThreads.restartNumber;
		let hasRecords = false;
		for (const _entry of Table.primaryStore.getRange({ start: true, limit: 1 })) hasRecords = true;
		for (const attribute of Table.attributes) {
			if (!needsResolvedRebuild(Table, attribute)) continue;
			const key = Table.tableName + '/' + attribute.name;
			const descriptor = Table.dbisDB.getSync(key);
			if (
				!descriptor ||
				descriptor.indexingPID ||
				isResolvedCheckpointAlgorithm(descriptor.checkpointAlgorithm) ||
				!isApplicationComputed(descriptor) ||
				!descriptor.indexed ||
				descriptor.indexed.type ||
				declarationOf(descriptor) !== declarationOf(attribute)
			)
				continue;
			// an empty table: nothing was indexed without the resolver, and a build would only hold queries off
			const claimed = hasRecords
				? { ...descriptor }
				: { ...descriptor, checkpointAlgorithm: RESOLVED_CHECKPOINT_ALGORITHM };
			if (hasRecords) {
				delete claimed.lastIndexedKey;
				delete claimed.checkpointCertified;
				stampIndexBuildClaim(claimed, restartGeneration);
			}
			Table.dbisDB.putSync(key, claimed);
			claims.push({ attribute, descriptor: claimed, key });
		}
	};
	const launch = () => {
		const building = [];
		for (const { attribute, descriptor, key } of claims) {
			if (!descriptor.indexingPID) {
				attribute.checkpointAlgorithm = descriptor.checkpointAlgorithm;
				continue;
			}
			// runIndexing persists this attribute, so it takes the catalog's fields; the declaration's own are the
			// same (declarationOf) and keep their runtime objects, such as a GraphQL `elements.definition`
			for (const field in descriptor) if (!DECLARATION_FIELDS.has(field)) attribute[field] = descriptor[field];
			for (const field of ['lastIndexedKey', 'checkpointCertified', 'indexingFailed']) delete attribute[field];
			Object.defineProperty(attribute, 'key', { value: key, configurable: true });
			armIndexBuild(attribute, Table.indices[attribute.name]);
			adoptIndexDescriptor(Table.indices[attribute.name], attribute);
			logger.info(`reindex ${Table.databaseName}.${Table.tableName}.${attribute.name}: reason=resolver-registered`);
			building.push(attribute);
		}
		return building.length > 0 ? launchIndexing(Table, building) : undefined;
	};
	const publish = (operation: Promise<unknown> | undefined) => {
		if (!operation) return;
		const previous = Table.indexingOperation;
		Table.indexingOperation = previous ? Promise.all([previous, operation]).then(() => undefined) : operation;
	};
	const reportFailure = (error: unknown) =>
		logger.error(`Could not start rebuilding the computed indexes of ${Table.databaseName}.${Table.tableName}`, error);
	if (rootStore instanceof RocksDatabase) {
		// each putSync is durable on its own, so whatever was claimed before a failure is built
		let admitted;
		try {
			admitted = withUpdateAttributesLockNonBlocking(
				rootStore,
				`computed index repair '${Table.databaseName}.${Table.tableName}'`,
				claim
			);
		} catch (error) {
			reportFailure(error);
		}
		if (admitted instanceof Promise)
			publish(
				admitted.then(launch, (error) => {
					reportFailure(error);
					return launch();
				})
			);
		else publish(launch());
	} else {
		try {
			rootStore.transactionSync(claim);
		} catch (error) {
			// the transaction rolled back every claim it wrote
			claims.length = 0;
			reportFailure(error);
		}
		publish(launch());
	}
}
const MAX_OUTSTANDING_INDEXING = 1000;
const MIN_OUTSTANDING_INDEXING = 10;
const INDEXING_YIELD_INTERVAL = 100;
// how long one chunk may hold LMDB's write lock, which every writer of the environment waits for
const LMDB_INDEXING_CHUNK_MS = 20;
const INDEXING_REFUSALS_WARNING = 100;
// A resumable checkpoint is written only after a flush (see flushIndexStores), at most once per period
// and never before this many more records: the flush seals every column family in the database, so a
// slow backfill must not impose the period's flush rate on unrelated tables.
let indexingCheckpointPeriodMs = 5000;
let indexingCheckpointMinRecords = 10000;
export function setIndexingCheckpointPeriod(ms: number, minRecords = indexingCheckpointMinRecords) {
	const previous = { ms: indexingCheckpointPeriodMs, minRecords: indexingCheckpointMinRecords };
	indexingCheckpointPeriodMs = ms;
	indexingCheckpointMinRecords = minRecords;
	return previous;
}
const yieldEventTurn = () => new Promise((resolve) => setImmediate(resolve));
// RocksDB index stores have no WAL (openRocksDatabase defaults disableWAL), so a flush is what makes the
// entries a checkpoint certifies durable. A flush only covers writes issued before it started, so a caller
// never joins one in flight: it joins the next one, which every backfill on that database asking meanwhile
// shares — at most one in flight and one queued.
const indexingFlushes = new WeakMap<object, { inFlight?: Promise<void>; queued?: Promise<void> }>();
function flushIndexStores(rootStore: any): Promise<void> | undefined {
	if (!(rootStore instanceof RocksDatabase)) return;
	let flushes = indexingFlushes.get(rootStore);
	if (!flushes) indexingFlushes.set(rootStore, (flushes = {}));
	if (flushes.queued) return flushes.queued;
	const start = () => {
		flushes.queued = undefined;
		const flush = rootStore.flush().finally(() => {
			if (flushes.inFlight === flush) flushes.inFlight = undefined;
		});
		flushes.inFlight = flush;
		return flush;
	};
	if (!flushes.inFlight) return start();
	return (flushes.queued = flushes.inFlight.then(start, start));
}
export function resumeStartKey(attributes: { lastIndexedKey?: any }[]): any {
	let start: any;
	for (const attribute of attributes) {
		if (attribute.lastIndexedKey == undefined) return undefined;
		if (start === undefined || compareKeys(attribute.lastIndexedKey, start) < 0) start = attribute.lastIndexedKey;
	}
	return start;
}

/**
 * Persists the failure marker for a build that ended without running one of runIndexing's own exit
 * paths, so something re-triggers it. Fenced on `indexingBuildId` inside the storage engine's catalog
 * serialization boundary, because a replacement generation (or another thread declaring different index
 * options) can claim the attribute before an outgoing build's promise settles, and marking that would fail
 * a live build. The fence read and write stay synchronous, and nothing here may throw because
 * `Table.indexingOperation` reaches operations-API callers.
 */
async function markAbandonedIndexBuild(Table, rootStore, buildIds: Map<any, string>) {
	for (const [attribute, buildId] of buildIds) {
		try {
			let marked;
			if (buildId == null || Table.dbisDB.getSync(attribute.key)?.indexingBuildId !== buildId) continue;
			const markIfOwned = () => {
				const descriptor = Table.dbisDB.getSync(attribute.key);
				if (descriptor?.indexingBuildId === buildId && !descriptor.indexingFailed) {
					Table.dbisDB.putSync(attribute.key, { ...descriptor, indexingFailed: true });
					marked = true;
				}
			};
			if (rootStore instanceof RocksDatabase) {
				acquireUpdateAttributesLock(rootStore, `abandoned index build '${Table.tableName}.${attribute.name}'`);
				try {
					markIfOwned();
				} finally {
					releaseUpdateAttributesLock(rootStore);
				}
			} else {
				rootStore.transactionSync(markIfOwned);
			}
			if (marked)
				logger.warn(
					`Indexing of ${Table.databaseName}.${Table.tableName}.${attribute.name} ended without completing. ` +
						`The index stays incomplete and every query on the attribute reports it as not indexed yet; ` +
						`the next load of the table retries the backfill from the last checkpoint (indexingFailed=true).`
				);
		} catch (error) {
			// A store closed by shutdown is the common case, and it cannot be written to at all.
			try {
				logger.debug(`Could not mark the abandoned index build of ${Table.tableName}.${attribute.name}`, error);
			} catch {}
		}
	}
}
// The whole handoff's budget: past it the build fails and stays incomplete, rather than clear a store that
// some thread may still write under the previous options.
let indexHandoffTimeoutMs = 10 * 60_000;
export function setIndexHandoffTimeout(ms: number): number {
	const previous = indexHandoffTimeoutMs;
	indexHandoffTimeoutMs = ms;
	return previous;
}
const INDEX_HANDOFF_RETRY_MS = 5000;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One thread's part in an index build that clears the store: reload the catalog, prove the named builds'
 * handles are the ones in use, and wait out every commit staged through the handles they replaced.
 * It throws instead of acknowledging a reload that did not take.
 */
export async function adoptIndexBuilds(message: {
	schema: string;
	table: string;
	branchPath?: string;
	indexBuilds: Record<string, string>;
}): Promise<void> {
	const { schema, table: tableName, branchPath, indexBuilds } = message;
	let Table: any;
	try {
		Table = (branchPath ? reloadBranchAt(branchPath) : resetDatabases()[schema])?.[tableName];
	} catch (error) {
		// a finished build has no further round
		if (Object.keys(indexBuilds).length === 0) void reloadUntilLoaded(schema, tableName, branchPath);
		throw error;
	}
	if (!Table) return;
	let changedAt = 0;
	for (const name in indexBuilds) {
		const descriptor = Table.dbisDB.getSync(`${tableName}/${name}`);
		// a later claim has its own round
		if (descriptor?.indexingBuildId !== indexBuilds[name]) continue;
		const index = Table.indices[name];
		if (
			index?.buildId !== indexBuilds[name] ||
			indexHandleSuperseded(index, indexDefinitionOf(descriptor.indexed), descriptor.indexFormat)
		)
			throw new Error(`Index ${schema}.${tableName}.${name} could not be reopened for its rebuild`);
		changedAt = Math.max(changedAt, index.changedAt);
	}
	if (changedAt > 0) await settleCommitsStagedBefore(Table.primaryStore.rootStore, changedAt);
}

async function reloadUntilLoaded(schema: string, tableName: string, branchPath?: string): Promise<void> {
	const held: any = databases[schema]?.[tableName];
	for (let retryDelay = 100; ; retryDelay = Math.min(retryDelay * 2, 30_000)) {
		await new Promise((resolve) => setTimeout(resolve, retryDelay).unref());
		if (held?.primaryStore.rootStore.status === 'closed') return;
		try {
			if (branchPath) reloadBranchAt(branchPath);
			else getDatabases();
			return;
		} catch (error) {
			logger.warn(`Could not reload ${schema}.${tableName} since an index build of it finished`, error);
		}
	}
}

/**
 * Empties the stores of builds that start from nothing, so that no thread writes them through a handle opened
 * under other options or for the previous contents (index-build-handoff.md). Returns the attributes left for
 * this build to scan.
 */
async function handOffIndexStores(Table, attributes, buildIds: Map<any, string>, branchPath?: string): Promise<any[]> {
	const { rootStore } = Table.primaryStore;
	const deadline = Date.now() + indexHandoffTimeoutMs;
	const label = `${Table.databaseName}.${Table.tableName}`;
	const isOwned = (attribute) =>
		!generationSuperseded(Table) && Table.dbisDB.getSync(attribute.key)?.indexingBuildId === buildIds.get(attribute);
	const adoptOnEveryThread = async (building: any[]): Promise<any[]> => {
		let retryDelay = 50;
		for (;;) {
			building = building.filter(isOwned);
			if (building.length === 0) return building;
			const message = new SchemaEventMsg(
				process.pid,
				'schema-change',
				Table.databaseName,
				Table.tableName,
				undefined,
				branchPath
			);
			message.indexBuilds = Object.fromEntries(building.map((attribute) => [attribute.name, buildIds.get(attribute)]));
			try {
				await signalling.signalIndexBuilds(message, Math.max(1, Math.min(30_000, deadline - Date.now())));
				return building.filter(isOwned);
			} catch (error) {
				if (Date.now() + retryDelay >= deadline)
					throw new Error(`Not every thread released the indexes of ${label} for their rebuild`, { cause: error });
				if (building.some(isOwned))
					logger.warn(`Waiting for every thread to release the indexes of ${label} before rebuilding them`, error);
				await delay(retryDelay);
				retryDelay = Math.min(retryDelay * 2, INDEX_HANDOFF_RETRY_MS);
			}
		}
	};
	// The runner lock also excludes a superseded build whose clear is still running. It is polled because
	// rocksdb-js aborts the process on an unlock callback left by a terminated worker.
	const lockStore = async (attribute, lockKey: string): Promise<boolean> => {
		let retryDelay = 5;
		while (isOwned(attribute)) {
			if (rootStore.tryLock(lockKey)) return true;
			if (Date.now() + retryDelay >= deadline)
				throw new Error(`The previous owner of index ${label}.${attribute.name} did not release it for its rebuild`);
			await delay(retryDelay);
			retryDelay = Math.min(retryDelay * 2, 250);
		}
		return false;
	};

	for (const attribute of attributes) {
		if (attribute.lastIndexedKey == null) continue;
		// with a checkpoint on its row the store would look filled, to other threads and to a build after a crash
		delete attribute.lastIndexedKey;
		delete attribute.checkpointCertified;
		putIndexBuildRow(Table, attribute, buildIds.get(attribute));
	}
	const cleared = [];
	const rebuiltByRunner = [];
	for (const attribute of await adoptOnEveryThread(attributes)) {
		const index = attribute.dbi;
		const backendId = `hnsw:${index.name}`;
		const lockKey = derivedIndexRunnerLockKey(backendId);
		if (!(await lockStore(attribute, lockKey))) continue;
		try {
			await waitForFullTextClear(rootStore, Table.tableId, {
				timeoutMilliseconds: Math.max(1, deadline - Date.now()),
			});
			if (!isOwned(attribute)) continue;
			if (index.customIndex?.postCommit) {
				// Its runner resets the native file and mappings itself. Without a cursor it cannot adopt them, and
				// the removal must be durable before the row stops saying that the index is being built.
				index.removeSync(DERIVED_INDEX_CURSOR_KEY);
				requireDerivedIndexRebuild(Table.auditStore, backendId);
				await flushIndexStores(rootStore);
				rebuiltByRunner.push(attribute);
			} else {
				index.customIndex?.cleanupDisabledPlane?.();
				await (index.clearAsync ? index.clearAsync() : index.clear());
				publishClearedBuild(index, buildIds.get(attribute));
				cleared.push(attribute);
			}
		} finally {
			rootStore.unlock(lockKey);
		}
	}
	if (rebuiltByRunner.length > 0)
		await completeIndexBuilds(Table, rebuiltByRunner, buildIds, () => CHECKPOINT_ALGORITHM, branchPath);
	return adoptOnEveryThread(cleared);
}

async function completeIndexBuilds(
	Table,
	attributes,
	buildIds: Map<any, string>,
	checkpointAlgorithmOf: (i: number) => number,
	branchPath?: string
): Promise<boolean> {
	let completedAny = false;
	for (let i = 0; i < attributes.length; i++) {
		const attribute = attributes[i];
		// `checkpointAlgorithm` survives completion, unlike the other build fields: without it an index built here is
		// indistinguishable from one a release that could skip a failed record declared complete.
		// The attribute keeps its claim until the row is written, so a failed write still marks it failed.
		const completed = { checkpointAlgorithm: checkpointAlgorithmOf(i) };
		if (!putIndexBuildRow(Table, attribute, buildIds.get(attribute), completed)) continue;
		completedAny = true;
		copyFields(attribute, completed, INDEX_BUILD_FIELDS);
		attribute.dbi.isIndexing = false;
		// Also clear isIndexing on the currently-active dbi in Table.indices, which may
		// differ from attribute.dbi if a resetDatabases() call during this migration
		// opened a new dbi and registered it there.
		const activeDbi = Table.indices[attribute.name];
		if (activeDbi) activeDbi.isIndexing = false;
	}
	if (!completedAny) return false;
	const message = new SchemaEventMsg(
		process.pid,
		'indexing-finished',
		Table.databaseName,
		Table.tableName,
		undefined,
		branchPath
	);
	if (Table.primaryStore.rootStore instanceof RocksDatabase) {
		message.indexBuilds = {};
		try {
			await signalling.signalIndexBuilds(message);
		} catch (error) {
			logger.warn(`Not every thread has reloaded since indexing ${Table.tableName} finished`, error);
		}
	} else await signalling.signalSchemaChange(message);
	logger.info(`Finished indexing ${Table.tableName} attributes`, attributes);
	return true;
}

async function runIndexing(Table, attributes, buildIds: Map<any, string>, branchPath?: string) {
	const writeBuildRow = (attribute, state = attribute) =>
		putIndexBuildRow(Table, attribute, buildIds.get(attribute), state);
	let checkpointing;
	let hadIndexingErrors = false;
	const attributeErrorReported = {};
	const onIndexPutRejected = (property, error) => {
		hadIndexingErrors = true;
		if (attributeErrorReported[property]) return;
		attributeErrorReported[property] = true;
		logger.error(`Error indexing attribute ${property}`, error);
	};
	const isRocks = Table.primaryStore.rootStore instanceof RocksDatabase;
	try {
		logger.info(`Indexing ${Table.tableName} attributes`, attributes);
		const rebuiltByRunner = isRocks ? attributes.filter((attribute) => attribute.dbi.customIndex?.postCommit) : [];
		const scanned = attributes.filter((attribute) => !rebuiltByRunner.includes(attribute));
		const startsFromNothing = isRocks && scanned.length > 0 && resumeStartKey(scanned) === undefined;
		if (startsFromNothing) attributes = await handOffIndexStores(Table, attributes, buildIds, branchPath);
		else {
			if (rebuiltByRunner.length > 0) await handOffIndexStores(Table, rebuiltByRunner, buildIds, branchPath);
			attributes = scanned;
		}
		if (attributes.length === 0 && isRocks) return;
		if (!startsFromNothing)
			await signalling.signalSchemaChange(
				new SchemaEventMsg(process.pid, 'schema-change', Table.databaseName, Table.tableName, undefined, branchPath)
			);
		const putRejectionHandlers = attributes.map((attribute) => (error) => onIndexPutRejected(attribute.name, error));
		// The checkpoint and completion barriers have to cover every mutation still in flight: any of them
		// may reject after those barriers read hadIndexingErrors.
		const pendingMutations = new Set();
		let settleWaiter;
		const track = (result, onRejected) => {
			if (!result?.then) return result;
			const tracked = result.then(
				() => {
					pendingMutations.delete(tracked);
					settleWaiter?.();
					return false;
				},
				(error) => {
					pendingMutations.delete(tracked);
					settleWaiter?.();
					onRejected(error);
					return true;
				}
			);
			pendingMutations.add(tracked);
			return result;
		};
		// The tracked promises absorb their own rejections, so one failure never abandons its siblings.
		const drainMutations = async () => {
			if (!pendingMutations.size) return false;
			return (await Promise.all([...pendingMutations])).some(Boolean);
		};
		// Waiting on a chosen entry would stall behind a slow one the others have already overtaken.
		const nextSettlement = () =>
			new Promise((resolve) => {
				settleWaiter = () => {
					settleWaiter = undefined;
					resolve(undefined);
				};
			});
		let interrupted;
		let indexed = 0;
		const attributesLength = attributes.length;
		const applicationComputed = attributes.map(isApplicationComputed);
		// per attribute: every row covered so far was computed by a registered resolver
		const resolvedThroughout: boolean[] = [];
		// a scan that visited no rows proves nothing, so the resolver must be registered at stamp time too
		const checkpointAlgorithmOf = (i: number) =>
			applicationComputed[i] && resolvedThroughout[i] && isRealResolver(Table.userResolvers?.[attributes[i].name])
				? RESOLVED_CHECKPOINT_ALGORITHM
				: CHECKPOINT_ALGORITHM;
		const tracksResolvers = applicationComputed.some(Boolean);
		const resolverArrived = () =>
			tracksResolvers &&
			attributes.some(
				(attribute, i) =>
					applicationComputed[i] && !resolvedThroughout[i] && isRealResolver(Table.userResolvers?.[attribute.name])
			);
		await new Promise((resolve) => setImmediate(resolve)); // yield event turn, indexing should consistently take at least one event turn
		if (attributesLength > 0) {
			let start = resumeStartKey(attributes);
			for (let i = 0; i < attributesLength; i++)
				resolvedThroughout[i] =
					(start === undefined || attributes[i].checkpointAlgorithm === RESOLVED_CHECKPOINT_ALGORITHM) &&
					(!applicationComputed[i] || isRealResolver(Table.userResolvers?.[attributes[i].name]));
			// A resumed scan starts at the checkpoint, so it must only name a key whose every predecessor is
			// durably indexed: persisted once the writes it covers have settled and flushed, frozen after any
			// record fails so the retry re-covers it, and stamped with its own key (see the trigger in table()).
			// Rows later declarations took. The build stops once it owns none: an attribute it still owns must
			// still complete, since the settle handler marks one left unfinished as failed.
			const lostRows = new Set();
			const ownsNoRow = () =>
				attributes.every(
					(attribute) => Table.dbisDB.getSync(attribute.key)?.indexingBuildId !== buildIds.get(attribute)
				);
			const persistCheckpoint = async (key) => {
				if (hadIndexingErrors) return;
				try {
					// Everything still in flight was issued for a key at or before this one: the scan has not
					// moved past it yet. So a failure among them is a failure this checkpoint would cover.
					const failed = await drainMutations();
					if (failed) return;
					await flushIndexStores(Table.primaryStore.rootStore);
					for (let i = 0; i < attributesLength; i++) {
						const attribute = attributes[i];
						attribute.lastIndexedKey = key;
						attribute.checkpointCertified = key;
						attribute.checkpointAlgorithm = checkpointAlgorithmOf(i);
						if (!writeBuildRow(attribute)) lostRows.add(attribute);
					}
				} catch (error) {
					logger.warn(`Could not persist the indexing checkpoint for ${Table.tableName}`, error);
				}
			};
			let attributesToClear = start === undefined && !isRocks ? attributes : [];
			let restarted = false;
			const primaryStore = Table.primaryStore;
			const isSuperseded = (i: number) =>
				isRocks && Table.indices[attributes[i].name]?.buildId !== buildIds.get(attributes[i]);
			const plainIndexes: number[] = [];
			const customIndexes: number[] = [];
			for (let i = 0; i < attributesLength; i++) (attributes[i].dbi.customIndex ? customIndexes : plainIndexes).push(i);
			const transactional = plainIndexes.length > 0;
			const onIndexingThrew = (property, error) => {
				hadIndexingErrors = true;
				if (attributeErrorReported[property]) return;
				// A store closed by worker shutdown surfaces here as "Database not open"; that is
				// a benign interruption (the next generation re-runs the backfill), so don't log
				// it as an error — the outer catch returns quietly once the iterator also throws.
				attributeErrorReported[property] = true;
				if (primaryStore?.rootStore?.status === 'closed')
					logger.debug(`Indexing attribute ${property} interrupted by store shutdown`, error);
				else logger.error(`Error indexing attribute ${property}`, error);
			};
			const indexedValueOf = (i: number, record) => {
				const resolver = attributes[i].resolve;
				return resolver ? resolver(record) : record[attributes[i].name];
			};
			const isRefusal = (error) => error?.code === 'ERR_BUSY' || error?.code === 'ERR_TRY_AGAIN';
			const feedCustomIndex = (i: number, key, record, transaction?: RocksTransaction) => {
				if (!record || isSuperseded(i)) return;
				attributes[i].dbi.customIndex.index(key, indexedValueOf(i, record), undefined, transaction && { transaction });
			};
			const feedCustomIndexes = (key, record) => {
				for (const i of customIndexes) {
					try {
						feedCustomIndex(i, key, record);
					} catch (error) {
						onIndexingThrew(attributes[i].name, error);
					}
				}
			};
			// Stages again on a fresh transaction when a writer's commit refuses it; false once this build has to stop.
			const commitStaged = async (i: number, stage: (transaction: RocksTransaction) => void) => {
				for (let refusals = 0; ;) {
					const transaction = new RocksTransaction(primaryStore.store);
					try {
						stage(transaction);
						transaction.commitSync();
						return true;
					} catch (error) {
						try {
							transaction.abort();
						} catch {}
						if (!isRefusal(error)) {
							onIndexingThrew(attributes[i].name, error);
							return true;
						}
					}
					if (++refusals === INDEXING_REFUSALS_WARNING) warnOfRefusals();
					await yieldEventTurn();
					if (ownsNoRow() || restartSignalled()) return false;
				}
			};
			const readForCommit = (key, transaction: RocksTransaction) =>
				primaryStore.getEntry(key, { transaction, uncachedRead: true })?.value;
			// Writers can replace the row once the chunk that read it has committed, and a graph insert rewrites nodes
			// that they rewrite too. So on RocksDB one optimistic transaction reads and inserts the row.
			const commitCustomIndexes = async (key, writtenKey) => {
				for (const i of customIndexes) {
					const stage = (transaction) => feedCustomIndex(i, key, readForCommit(writtenKey, transaction), transaction);
					if (!(await commitStaged(i, stage))) return;
				}
			};
			// Threads are admitted one after another, so one that was still fenced can have changed or deleted a row whose
			// entry an admitted one had written. The scan adds what is true, and cannot find what no longer is.
			const dropEarlierEntries = async () => {
				for (let i = 0; i < attributesLength; i++) {
					const { dbi } = attributes[i];
					const { customIndex } = dbi;
					const earlier = customIndex ? customIndex.indexedPrimaryKeys() : dbi.getRange({});
					let visited = 0;
					for (const entry of earlier) {
						const committed = await commitStaged(i, (transaction) => {
							if (isSuperseded(i)) return;
							if (!customIndex) dbi.remove(entry.key, entry.value, { transaction });
							else if (!readForCommit(entry, transaction))
								customIndex.index(entry, undefined, undefined, { transaction });
						});
						if (!committed) return false;
						if (++visited % INDEXING_YIELD_INTERVAL === 0) await yieldEventTurn();
					}
				}
				return true;
			};
			const warnOfRefusals = () =>
				logger.warn(
					`Indexing ${Table.tableName} is waiting on one record that concurrent writes keep changing; its index stays incomplete until a read of the record commits`
				);
			// A decoded key does not always encode back to the bytes it was read from: a one-element array decodes
			// to its element. Such a key neither finds its row nor marks its place for the next chunk's seek. The
			// id a record carries is its key as written, and a lookup shows whether either form finds the row.
			const primaryKeyName = Table.primaryKey;
			const writtenKeyOf = (key, record) => record?.[primaryKeyName] ?? key;
			const findsRow = (key, record, version, transaction) => {
				const entry = isRocks
					? primaryStore.getEntry(key, { transaction, uncachedRead: true })
					: primaryStore.getEntry(key);
				// a deleted row's decoded key can be the key of a live row written at the same version
				return entry !== undefined && entry.version === version && (entry.value == null) === (record == null);
			};
			const seekKeyOf = (key, record, version, transaction) => {
				const written = writtenKeyOf(key, record);
				if (findsRow(written, record, version, transaction)) return written;
				if (written !== key && findsRow(key, record, version, transaction)) return key;
			};
			const RESOLVER_ARRIVED = { resolverArrived: true };
			const indexRows = (from, exclusiveStart: boolean, limit: number, transaction?: RocksTransaction) => {
				// a resolver registers only between event turns, and the rows below are computed within one
				if (tracksResolvers) {
					if (resolverArrived()) return RESOLVER_ARRIVED as any;
					for (let i = 0; i < attributesLength; i++)
						if (applicationComputed[i] && !isRealResolver(Table.userResolvers?.[attributes[i].name]))
							resolvedThroughout[i] = false;
				}
				const putOptions = transaction && { transaction };
				const lockDeadline = transactional && !isRocks ? performance.now() + LMDB_INDEXING_CHUNK_MS : Infinity;
				const chunk = {
					resolverArrived: false,
					rows: 0,
					entries: 0,
					// where the next chunk seeks from; undefined when the last row read has no key that finds it
					seekKey: undefined as any,
					// set when that is also the key the row decodes to, the only form a checkpoint holds
					checkpointKey: undefined as any,
					exhausted: true,
					// reported only if the chunk commits
					errors: [] as any[],
					// each row's decoded key, then the key that finds it
					customKeys: [] as any[],
					fedCustomIndexes: false,
				};
				let lastKey;
				let lastRecord;
				let lastVersion;
				for (const { key, value: record, version } of primaryStore.getRange({
					start: from,
					exclusiveStart,
					lazy: attributesLength < 4,
					versions: true,
					// outside a transaction, don't hold a read transaction this whole time
					snapshot: transactional ? undefined : false,
					transaction,
				})) {
					chunk.rows++;
					lastKey = key;
					lastRecord = record;
					lastVersion = version;
					if (record) {
						for (const i of plainIndexes) {
							if (isSuperseded(i)) continue;
							const index = attributes[i].dbi;
							let values;
							try {
								values = getIndexedValues(indexedValueOf(i, record), index.indexNulls);
							} catch (error) {
								chunk.errors.push(attributes[i].name, error);
								continue;
							}
							if (!values) continue;
							try {
								for (let j = 0, l = values.length; j < l; j++)
									track(index.put(values[j], key, putOptions), putRejectionHandlers[i]);
								chunk.entries += values.length;
							} catch (error) {
								if (isRefusal(error)) throw error;
								chunk.errors.push(attributes[i].name, error);
							}
						}
						if (customIndexes.length > 0) {
							if (transactional || isRocks) chunk.customKeys.push(key, writtenKeyOf(key, record));
							else {
								feedCustomIndexes(key, record);
								chunk.fedCustomIndexes = true;
							}
						}
					}
					// A custom index indexes synchronously, so the event loop is yielded after each row fed to
					// one. A row's own fan-out can overshoot the entry bound.
					if (
						chunk.rows >= limit ||
						chunk.entries >= MAX_OUTSTANDING_INDEXING ||
						pendingMutations.size >= MAX_OUTSTANDING_INDEXING ||
						chunk.fedCustomIndexes ||
						(lockDeadline !== Infinity && performance.now() > lockDeadline)
					) {
						chunk.seekKey = seekKeyOf(key, record, version, transaction);
						if (chunk.seekKey !== undefined) {
							if (chunk.seekKey === key || compareKeys(chunk.seekKey, key) === 0) chunk.checkpointKey = key;
							chunk.exhausted = false;
							break;
						}
					}
				}
				if (chunk.exhausted && chunk.rows > 0 && findsRow(lastKey, lastRecord, lastVersion, transaction))
					chunk.seekKey = chunk.checkpointKey = lastKey;
				return chunk;
			};
			// A chunk's rows are read and their plain-index entries written in one transaction, so that no entry
			// is written from a row a writer has since replaced. LMDB's is exclusive. RocksDB's is optimistic: its
			// commit is refused when another commit wrote one of its keys after it read, and a writer removes the
			// entry of every value it replaces. A refused chunk resolves to undefined and is read again.
			const indexChunk = (from, exclusiveStart: boolean, limit: number) => {
				if (!transactional) return indexRows(from, exclusiveStart, limit);
				if (!isRocks) return primaryStore.transaction(() => indexRows(from, exclusiveStart, limit));
				const transaction = new RocksTransaction(primaryStore.store);
				try {
					const chunk = indexRows(from, exclusiveStart, limit, transaction);
					if (chunk.entries > 0) transaction.commitSync();
					else transaction.abort();
					return chunk;
				} catch (error) {
					try {
						transaction.abort();
					} catch {}
					if (isRefusal(error)) return;
					throw error;
				}
			};
			const restartSignalled = () => workerData && workerData.restartNumber !== manageThreads.restartNumber;
			// A resolver that registers mid-scan restarts the scan from the first record, so the rows scanned
			// before it are recomputed rather than sealed into the index.
			for (;;) {
				if (restarted && isRocks) {
					// each clear has a build id of its own, since other threads admit writes by it
					for (const attribute of attributes) {
						const clearedBuildId = buildIds.get(attribute);
						attribute.indexingBuildId = randomBytes(8).toString('hex');
						if (!putIndexBuildRow(Table, attribute, clearedBuildId)) return;
						buildIds.set(attribute, attribute.indexingBuildId);
					}
					if ((await handOffIndexStores(Table, attributes, buildIds, branchPath)).length < attributesLength) return;
				}
				for (const attribute of attributesToClear) {
					if (restarted ? buildSuperseded(Table, attributes) : ownsNoRow()) return;
					// if we are starting from the beginning, clear out any previous index entries since we are rewriting
					attribute.dbi.customIndex?.resetDerivedStorage?.();
					// awaited so that the clear cannot remove an entry a writer adds once rows are being read
					await (attribute.dbi.clearAsync ? attribute.dbi.clearAsync() : attribute.dbi.clear());
				}
				if (restarted ? buildSuperseded(Table, attributes) : attributesToClear.length > 0 && ownsNoRow()) return;
				if (isRocks && start === undefined && !(await dropEarlierEntries())) return;
				let nextCheckpointAt = performance.now() + indexingCheckpointPeriodMs;
				let nextCheckpointRecord = indexed + indexingCheckpointMinRecords;
				let restart = false;
				let from = start;
				let exclusiveStart = false;
				let chunkLimit = INDEXING_YIELD_INTERVAL;
				let refusalsOfOneRow = 0;
				// the last key a checkpoint may name: every row up to it is indexed
				let covered;
				const stopInterrupted = async () => {
					await drainMutations();
					await checkpointing;
					if (covered !== undefined) await persistCheckpoint(covered);
				};
				for (;;) {
					const chunk = await indexChunk(
						from,
						exclusiveStart,
						Math.min(chunkLimit, INDEXING_YIELD_INTERVAL - (indexed % INDEXING_YIELD_INTERVAL))
					);
					if (!chunk) {
						// skipping it would leave its rows unindexed
						if (chunkLimit === 1 && ++refusalsOfOneRow === INDEXING_REFUSALS_WARNING) warnOfRefusals();
						chunkLimit = Math.max(chunkLimit >> 1, 1);
						await yieldEventTurn();
						if (ownsNoRow()) return;
						if (restartSignalled()) return stopInterrupted();
						continue;
					}
					if (chunk.resolverArrived) {
						restart = true;
						break;
					}
					if (chunk.rows === 0) break;
					refusalsOfOneRow = 0;
					chunkLimit = Math.min(chunkLimit << 1, INDEXING_YIELD_INTERVAL);
					for (let i = 0; i < chunk.errors.length; i += 2) onIndexingThrew(chunk.errors[i], chunk.errors[i + 1]);
					let fedEveryKey = true;
					for (let i = 0; i < chunk.customKeys.length; i += 2) {
						if (isRocks) await commitCustomIndexes(chunk.customKeys[i], chunk.customKeys[i + 1]);
						else feedCustomIndexes(chunk.customKeys[i], primaryStore.getEntry(chunk.customKeys[i + 1])?.value);
						await yieldEventTurn();
						if (restartSignalled()) {
							fedEveryKey = false;
							break;
						}
					}
					// a chunk whose custom indexes were not all fed is covered again by the build that resumes
					if (fedEveryKey && chunk.checkpointKey !== undefined) covered = chunk.checkpointKey;
					// a chunk that could not end on its last key runs past the interval
					const atInterval =
						Math.floor((indexed + chunk.rows) / INDEXING_YIELD_INTERVAL) >
						Math.floor(indexed / INDEXING_YIELD_INTERVAL);
					indexed += chunk.rows;
					if (chunk.seekKey !== undefined) {
						from = chunk.seekKey;
						exclusiveStart = true;
					}
					if (restartSignalled()) {
						interrupted = true;
					}
					if (interrupted) return stopInterrupted();
					if (chunk.exhausted) break;
					if (atInterval && indexed >= nextCheckpointRecord && performance.now() >= nextCheckpointAt) {
						nextCheckpointAt = performance.now() + indexingCheckpointPeriodMs;
						nextCheckpointRecord = indexed + indexingCheckpointMinRecords;
						await checkpointing;
						if (lostRows.size === attributesLength) return;
						if (covered !== undefined) checkpointing = persistCheckpoint(covered);
					}
					while (pendingMutations.size >= MAX_OUTSTANDING_INDEXING) await nextSettlement();
					if (
						atInterval ||
						chunk.fedCustomIndexes ||
						chunk.entries >= MAX_OUTSTANDING_INDEXING ||
						pendingMutations.size > MIN_OUTSTANDING_INDEXING
					)
						await yieldEventTurn();
				}
				await checkpointing;
				// A mutation that rejects after completion is declared has no build left to park.
				await drainMutations();
				// the tail since the last checkpoint is not durable until flushed; announcing the index complete
				// before that would outlive a crash that loses it
				if (!restart && !hadIndexingErrors) {
					try {
						await flushIndexStores(Table.primaryStore.rootStore);
					} catch (error) {
						hadIndexingErrors = true;
						logger.error(`Could not flush the indexes of ${Table.tableName} before marking them complete`, error);
					}
				}
				if (restarted && buildSuperseded(Table, attributes)) return;
				if (!restart && !resolverArrived()) break;
				if (buildSuperseded(Table, attributes)) return;
				// The checkpoint goes before the clear, so a crash in between cannot resume past cleared entries.
				for (let i = 0; i < attributesLength; i++) {
					const attribute = attributes[i];
					delete attribute.lastIndexedKey;
					delete attribute.checkpointCertified;
					resolvedThroughout[i] = !applicationComputed[i] || isRealResolver(Table.userResolvers?.[attribute.name]);
					writeBuildRow(attribute);
				}
				if (buildSuperseded(Table, attributes)) return;
				// every index restarts, since a custom index is not known to accept a key indexed twice
				if (!isRocks) attributesToClear = attributes;
				start = undefined;
				restarted = true;
			}
		}
		if (hadIndexingErrors) {
			// Some records failed to index. Persist the failure marker in the descriptor so
			// the next call to table() (including after a restart with a fresh PID) re-triggers
			// the backfill from the last checkpoint. Do NOT clear indexingPID or isIndexing —
			// leave the index in its incomplete state so queries return 503 "not indexed yet"
			// rather than silently returning partial results. This is the key fix for the
			// serent-canopy issue #135 fingerprint: a completed migration with transient errors
			// (e.g. ERR_BUSY from RocksDB under load) leaving gaps while appearing successful.
			for (const attribute of attributes) {
				// Preserve lastIndexedKey so the retry resumes from the last checkpoint.
				if (!writeBuildRow(attribute, { ...attribute, indexingFailed: true })) continue;
				attribute.indexingFailed = true;
				// Keep isIndexing = true on both the attribute.dbi and the currently-active dbi
				// in Table.indices (which may differ if resetDatabases() ran during this pass).
				attribute.dbi.isIndexing = true;
				const activeDbi = Table.indices[attribute.name];
				if (activeDbi) activeDbi.isIndexing = true;
			}
			logger.warn(
				`Indexing of ${Table.tableName} encountered errors on some records - index will remain incomplete. ` +
					`On next restart the migration will be retried from the last checkpoint (indexingFailed=true). ` +
					`Affected attributes: ${attributes.map((a) => a.name).join(', ')}`
			);
		} else {
			// update the attributes to indicate that we are finished
			if (!(await completeIndexBuilds(Table, attributes, buildIds, checkpointAlgorithmOf, branchPath))) return;
			// a resolver registered while this build was finishing found it still claimed
			if (tracksResolvers && !branchPath && !generationSuperseded(Table)) requestComputedIndexRepair(Table);
		}
	} catch (error) {
		await checkpointing;
		// A worker shutting down closes its stores mid-backfill, so the range iterator or a
		// put throws (e.g. "Database not open" / "Iterator not initialized"). This is an
		// interruption, not a data error: the next worker generation re-runs the backfill via
		// the crash-recovery trigger (indexingPID / restartNumber mismatch), and persisting
		// indexingFailed here would fail anyway against the closed store. Treat it as a benign
		// interruption instead of logging a misleading error and a "failed to persist" warning.
		if (Table.primaryStore?.rootStore?.status === 'closed') {
			logger.debug(
				`Indexing of ${Table.tableName} interrupted by store shutdown; recovery resumes on the next worker generation`,
				error
			);
			return;
		}
		logger.error('Error in indexing', error);
		// Persist indexingFailed so the next restart re-triggers the rebuild from an
		// explicitly failed state rather than silently looping. Without this,
		// indexingPID (written before runIndexing was called) stays in the descriptor
		// but indexingFailed is never set, leaving isIndexing stuck with no recovery
		// signal. Mirrors the hadIndexingErrors path. harper#843
		try {
			for (const attribute of attributes) {
				if (!writeBuildRow(attribute, { ...attribute, indexingFailed: true })) continue;
				attribute.indexingFailed = true;
				attribute.dbi.isIndexing = true;
				const activeDbi = Table.indices[attribute.name];
				if (activeDbi) activeDbi.isIndexing = true;
			}
		} catch (persistError) {
			logger.warn('Failed to persist indexing failure state', persistError);
		}
	}
}

/** Drops one column family by name and removes its HNSW plane file; tolerates an already-dropped family. */
export function dropColumnFamily(rootStore: RocksDatabase, columnName: string) {
	const columnStore = openRocksDatabase(rootStore.path, { name: columnName });
	try {
		columnStore.dropSync();
	} catch (error) {
		ignoreAlreadyDropped(error);
	} finally {
		columnStore.close();
	}
	// derived HNSW plane files live next to the store; the normal drop path removes
	// them through the custom index, but this recovery path drops raw column stores,
	// and a same-name recreate must never open a stale plane over a fresh CF
	try {
		unlinkSync(planeFilePathFor(rootStore.path, columnName));
	} catch (error: any) {
		// a stale plane left behind (e.g. Windows EBUSY while still mapped) would be
		// opened over a fresh same-name CF, resolving another graph's node ids
		// against it — tombstone it so no attach ever adopts it
		if (error?.code !== 'ENOENT') {
			logger.warn(`could not delete the HNSW plane file for ${columnName}; tombstoning it as stale`, error);
			try {
				closeSync(openSync(planeStalePathFor(planeFilePathFor(rootStore.path, columnName)), 'w'));
			} catch (tombstoneError) {
				logger.warn(`could not tombstone the stale HNSW plane file for ${columnName}`, tombstoneError);
			}
		}
	}
}

const BLOB_SWEEP_BATCH_MS = 5;
const BLOB_SWEEP_PENDING_LIMIT = 4096;
const MAX_BLOB_SWEEP_FAILURES = 3;
let blobSweepBatchMsOverride: number | undefined;

export function setDroppedBlobSweepBatchMsForTesting(value: number | undefined): void {
	blobSweepBatchMsOverride = value;
}

export async function sweepDroppedTableBlobs(
	primaryStore,
	label: string,
	options?: { awaitUnlink?: boolean; cancelled?: () => boolean }
): Promise<{ failures: number; cancelled: boolean; batches: number }> {
	let resumeKey: any;
	let hasResumeKey = false;
	let failures = 0;
	let batches = 0;
	const pending = new Set<Promise<void>>();
	let resolveProgress: () => void;
	let progress = new Promise<void>((resolve) => (resolveProgress = resolve));
	const notifyProgress = () => {
		resolveProgress();
		progress = new Promise<void>((resolve) => (resolveProgress = resolve));
	};
	const cancelled = () => options?.cancelled?.();
	const track = (blob: Blob) => {
		const completion = deleteBlobAndWait(blob)
			.catch((error) => {
				failures++;
				logger.warn(`Could not reclaim a blob file from dropped table ${label}`, error);
			})
			.finally(() => {
				pending.delete(completion);
				notifyProgress();
			});
		pending.add(completion);
	};
	const waitForProgress = async () => {
		let timer: NodeJS.Timeout;
		const poll = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, 100);
			timer.unref?.();
		});
		await Promise.race([progress, poll]);
		clearTimeout(timer!);
	};
	try {
		while (!cancelled()) {
			const iterator = primaryStore
				.getRange({
					versions: true,
					snapshot: false,
					lazy: true,
					start: hasResumeKey ? resumeKey : true,
					exclusiveStart: hasResumeKey,
				})
				[Symbol.iterator]();
			const deadline = Date.now() + (blobSweepBatchMsOverride ?? BLOB_SWEEP_BATCH_MS);
			let exhausted = false;
			let advanced = false;
			let pendingLimitReached = false;
			try {
				while (!cancelled()) {
					const next = iterator.next();
					if (next.done) {
						exhausted = true;
						break;
					}
					advanced = true;
					resumeKey = next.value.key;
					hasResumeKey = true;
					try {
						const entry = next.value;
						if (entry.metadataFlags & HAS_BLOBS && entry.value) {
							if (options?.awaitUnlink) findBlobsInObject(entry.value, track);
							else deleteBlobsInObject(entry.value);
						}
					} catch (error) {
						failures++;
						logger.warn(`Could not sweep blob files from record ${String(resumeKey)} of dropped table ${label}`, error);
					}
					if (pending.size >= BLOB_SWEEP_PENDING_LIMIT) {
						pendingLimitReached = true;
						break;
					}
					if (Date.now() >= deadline) break;
				}
			} finally {
				iterator.return?.();
			}
			batches++;
			while (pendingLimitReached && pending.size >= BLOB_SWEEP_PENDING_LIMIT && !cancelled()) await waitForProgress();
			if (exhausted || !advanced || cancelled()) break;
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
	} catch (error) {
		if (!cancelled()) {
			failures++;
			logger.warn(`Could not sweep the blob files of dropped table ${label}`, error);
		}
	}
	while (pending.size > 0 && !cancelled()) await waitForProgress();
	return { failures, cancelled: Boolean(cancelled()), batches };
}

/** Older writers can reuse bare names without updating their retired journals. */
export function liveStoreNamesFor(attributesDbi, tableName: string): Set<string> {
	let primary = attributesDbi.getSync(tableName + '/');
	if (!primary) {
		for (const { value } of attributesDbi.getRange({ start: tableName + '/', end: tableName + '0' })) {
			if (value?.isPrimaryKey || value?.is_hash_attribute) {
				primary = value;
				break;
			}
		}
	}
	return new Set(primary && !primary.dropping ? storeNamesFor(attributesDbi, tableName, primary.generation) : []);
}

function reclaimGenerations(rootStore: RocksDatabase, attributesDbi, databaseName: string) {
	const rows = Array.from(attributesDbi.getRange({ start: GENERATION_ROW_PREFIX, end: GENERATION_ROW_END }));
	const state = scheduledGenerationReclaims.get(rootStore);
	const journalKeys = rows.map(({ key }) => String(key)).join('\0');
	if (state) {
		if (state.journalKeys !== undefined && state.journalKeys !== journalKeys) state.delay = 2000;
		state.journalKeys = journalKeys;
	}
	if (rows.length === 0) {
		resetGenerationReclaimDelay(rootStore);
		return;
	}
	if (!tryUpdateAttributesLock(rootStore)) {
		scheduleGenerationReclaim(rootStore, attributesDbi, databaseName);
		return;
	}
	try {
		const currentRows = Array.from(
			attributesDbi.getRange({ start: GENERATION_ROW_PREFIX, end: GENERATION_ROW_END })
		) as Array<{ key: string; value: GenerationRow }>;
		const retiredPrimaries = new Set(
			currentRows
				.filter(
					({ value }) =>
						value?.phase === 'retired' && value.generation && value.table && typeof value.primaryStore === 'string'
				)
				.map(({ value }) => value.primaryStore)
		);
		for (const { key, value } of currentRows) {
			try {
				if (!value?.generation || !value.table) {
					logger.warn(`Removing a malformed generation journal row ${String(key)} in ${databaseName}`);
					attributesDbi.remove(key);
					resetGenerationReclaimDelay(rootStore);
					continue;
				}
				const live = attributesDbi.getSync(value.table + '/');
				const publishedCreate =
					live &&
					(typeof value.primaryStore === 'string'
						? storeNameFor(value.table + '/', live.generation) === value.primaryStore
						: live.generation === value.generation);
				if (value.phase === 'creating' && publishedCreate) {
					attributesDbi.remove(key);
					resetGenerationReclaimDelay(rootStore);
					continue;
				}
				const suffix = '@' + value.generation;
				const retired = new Set(
					value.phase === 'creating' ? (value.creatingStores ?? value.stores ?? []) : (value.stores ?? [])
				);
				const columns = [...((rootStore as any).columns as string[])];
				const owned = liveStoreNamesFor(attributesDbi, value.table);
				if (
					value.phase === 'retired' &&
					value.primaryStore &&
					columns.includes(value.primaryStore) &&
					!owned.has(value.primaryStore)
				) {
					if (manageThreads.ownsStoreMaintenance(rootStore.path))
						scheduleGenerationBlobSweep(rootStore, attributesDbi, databaseName, key, value);
					continue;
				}
				for (const columnName of columns) {
					if (value.phase === 'creating' && retiredPrimaries.has(columnName)) continue;
					if (!owned.has(columnName) && (retired.has(columnName) || columnName.endsWith(suffix)))
						dropColumnFamily(rootStore, columnName);
				}
				if ((rootStore.getStats?.()?.['columnFamily.pendingReclaims'] ?? 0) > 0) {
					scheduleGenerationReclaim(rootStore, attributesDbi, databaseName);
					continue;
				}
				attributesDbi.remove(key);
				resetGenerationReclaimDelay(rootStore);
			} catch (error) {
				logger.warn(
					`Could not reclaim the stores of generation ${value?.generation} of table ${databaseName}.${value?.table}; will retry on the next load`,
					error
				);
			}
		}
	} finally {
		releaseUpdateAttributesLock(rootStore);
	}
}

const generationBlobSweeps = new WeakMap<RocksDatabase, Map<string, Promise<void>>>();
async function finishGenerationBlobSweep(
	rootStore: RocksDatabase,
	attributesDbi,
	databaseName: string,
	key: string,
	row: GenerationRow,
	failures: number
): Promise<void> {
	let delay = 10;
	while (!tryUpdateAttributesLock(rootStore)) {
		if (rootStore.status === 'closed') return;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, delay);
			timer.unref?.();
		});
		delay = Math.min(delay * 2, 1000);
	}
	try {
		const latest: GenerationRow | undefined = attributesDbi.getSync(key);
		if (latest?.phase !== 'retired' || latest.generation !== row.generation || latest.primaryStore !== row.primaryStore)
			return;
		if (failures > 0) {
			const attempts = (latest.blobSweepFailures ?? 0) + 1;
			if (attempts < MAX_BLOB_SWEEP_FAILURES) {
				attributesDbi.putSync(key, { ...latest, blobSweepFailures: attempts });
				scheduleGenerationReclaim(rootStore, attributesDbi, databaseName);
				return;
			}
			logger.error(
				`Dropping retired generation ${row.generation} of ${databaseName}.${row.table} after ${attempts} blob sweep attempts left ${failures} error(s); any remaining files require operator cleanup`
			);
		}
		const suffix = '@' + latest.generation;
		const retired = new Set(latest.stores ?? []);
		const owned = liveStoreNamesFor(attributesDbi, latest.table);
		for (const columnName of [...((rootStore as any).columns as string[])]) {
			if (!owned.has(columnName) && (retired.has(columnName) || columnName.endsWith(suffix)))
				dropColumnFamily(rootStore, columnName);
		}
		if ((rootStore.getStats?.()?.['columnFamily.pendingReclaims'] ?? 0) === 0) {
			attributesDbi.remove(key);
			resetGenerationReclaimDelay(rootStore);
		}
	} finally {
		releaseUpdateAttributesLock(rootStore);
	}
}

function scheduleGenerationBlobSweep(
	rootStore: RocksDatabase,
	attributesDbi,
	databaseName: string,
	key: string,
	row: GenerationRow
): void {
	let tasks = generationBlobSweeps.get(rootStore);
	if (!tasks) generationBlobSweeps.set(rootStore, (tasks = new Map()));
	if (tasks.has(key)) return;
	const task = new Promise<void>((resolve) => setImmediate(resolve))
		.then(async () => {
			if (rootStore.status === 'closed') return;
			const current: GenerationRow | undefined = attributesDbi.getSync(key);
			if (
				current?.phase !== 'retired' ||
				current.generation !== row.generation ||
				current.primaryStore !== row.primaryStore ||
				!((rootStore as any).columns as string[]).includes(row.primaryStore) ||
				liveStoreNamesFor(attributesDbi, row.table).has(row.primaryStore)
			)
				return;
			let result: Awaited<ReturnType<typeof sweepDroppedTableBlobs>>;
			try {
				const primaryStore = handleLocalTimeForGets(
					openRocksDatabase(rootStore.path, {
						...createOpenDBIObject(false, true),
						name: row.primaryStore,
					} as any),
					rootStore
				);
				try {
					result = await sweepDroppedTableBlobs(primaryStore, `${databaseName}.${row.table}`, {
						awaitUnlink: true,
						cancelled: () => rootStore.status === 'closed',
					});
				} finally {
					primaryStore.close();
				}
			} catch (error) {
				logger.warn(
					`Could not sweep blob files from retired generation ${row.generation} of ${databaseName}.${row.table}`,
					error
				);
				if (String(rootStore.status) !== 'closed')
					await finishGenerationBlobSweep(rootStore, attributesDbi, databaseName, key, row, 1);
				return;
			}
			if (result.cancelled || String(rootStore.status) === 'closed') return;
			await finishGenerationBlobSweep(rootStore, attributesDbi, databaseName, key, row, result.failures);
		})
		.catch((error) => {
			logger.warn(
				`Could not sweep blob files from retired generation ${row.generation} of ${databaseName}.${row.table}`,
				error
			);
		})
		.finally(() => {
			tasks.delete(key);
			if (rootStore.status !== 'closed') scheduleGenerationReclaim(rootStore, attributesDbi, databaseName);
		});
	tasks.set(key, task);
}

const scheduledGenerationReclaims = new WeakMap<
	RocksDatabase,
	{ timer?: NodeJS.Timeout; delay: number; attributesDbi: any; databaseName: string; journalKeys?: string }
>();
function resetGenerationReclaimDelay(rootStore: RocksDatabase): void {
	const state = scheduledGenerationReclaims.get(rootStore);
	if (state) state.delay = 2000;
}
function scheduleGenerationReclaim(rootStore: RocksDatabase, attributesDbi, databaseName: string): void {
	const journalKeys = Array.from(
		attributesDbi.getKeys({ start: GENERATION_ROW_PREFIX, end: GENERATION_ROW_END }),
		(key) => String(key)
	).join('\0');
	let state = scheduledGenerationReclaims.get(rootStore);
	if (!state) {
		state = { delay: 2000, attributesDbi, databaseName, journalKeys };
		scheduledGenerationReclaims.set(rootStore, state);
	} else {
		state.attributesDbi = attributesDbi;
		state.databaseName = databaseName;
		if (state.journalKeys !== undefined && state.journalKeys !== journalKeys) {
			state.delay = 2000;
			if (state.timer) {
				clearTimeout(state.timer);
				state.timer = undefined;
			}
		}
		state.journalKeys = journalKeys;
	}
	if (state.timer) return;
	state.timer = setTimeout(() => {
		state.timer = undefined;
		if (rootStore.status === 'closed') {
			scheduledGenerationReclaims.delete(rootStore);
			return;
		}
		reclaimGenerations(rootStore, state.attributesDbi, state.databaseName);
	}, state.delay);
	state.timer.unref?.();
	state.delay = Math.min(state.delay * 2, 60_000);
}

const interruptedDropRetirements = new WeakMap<object, Set<Promise<void>>>();

function trackInterruptedDropRetirement(rootStore: object, task: Promise<void>): void {
	let tasks = interruptedDropRetirements.get(rootStore);
	if (!tasks) interruptedDropRetirements.set(rootStore, (tasks = new Set()));
	tasks.add(task);
	const remove = () => {
		tasks.delete(task);
	};
	task.then(remove, remove);
}

async function settleInterruptedDropRetirements(rootStores: Iterable<object>): Promise<void> {
	for (;;) {
		const tasks = [...rootStores].flatMap((rootStore) => [...(interruptedDropRetirements.get(rootStore) ?? [])]);
		if (tasks.length === 0) return;
		await Promise.allSettled(tasks);
	}
}

/** Finishes the durable logical state of a drop that stopped after writing its tombstone. */
function completeInterruptedDrop(
	rootStore,
	attributesDbi,
	databaseName: string,
	tableName: string,
	fullTextRetired = false
): boolean {
	logger.debug(`Completing interrupted drop of table ${databaseName}.${tableName}`);
	const catalogRows = [...attributesDbi.getRange({ start: tableName + '/', end: tableName + '0' })] as Array<{
		key: string;
		value: any;
	}>;
	const bareEntry = catalogRows.find(({ key }) => key === tableName + '/');
	const primaryEntry =
		catalogRows.find(({ value }) => value?.isPrimaryKey) ??
		(bareEntry && isPrimaryCatalogRow(bareEntry.key, bareEntry.value) ? bareEntry : undefined);
	const tombstoneEntry = bareEntry ?? primaryEntry;
	if (rootStore instanceof RocksDatabase && !fullTextRetired) {
		const names = [
			...new Set([
				...persistedFullTextIndexNames(primaryEntry?.value?.fullTextIndexes),
				...persistedFullTextIndexNames(primaryEntry?.value?.fullTextIndexRetirements),
			]),
		];
		if (names.length > 0) {
			const releaseRetirement = acquireFullTextRetirementFence(rootStore, tableName);
			if (releaseRetirement) {
				const retirement = (async () => {
					try {
						const retired = await retireFullTextIndexes(
							{ databaseName, tableName, primaryStore: { rootStore } },
							names.map((name) => ({ name })),
							() => rootStore.status === 'open' && !databaseCommitsSuspended(rootStore, true)
						);
						if (!retired || rootStore.status === 'closed' || databaseCommitsSuspended(rootStore, true)) return;
						await withUpdateAttributesLockNonBlocking(
							rootStore,
							`complete interrupted drop of '${databaseName}.${tableName}'`,
							() => completeInterruptedDrop(rootStore, attributesDbi, databaseName, tableName, true)
						);
					} catch (error) {
						logger.warn(`Could not retire full-text storage for interrupted drop ${databaseName}.${tableName}`, error);
					} finally {
						releaseRetirement();
					}
				})();
				trackInterruptedDropRetirement(rootStore, retirement);
			}
			return false;
		}
	}
	if (rootStore instanceof RocksDatabase) {
		const tombstone = tombstoneEntry?.value;
		const generation = tombstone?.generation ?? primaryEntry?.value?.generation;
		const stores = catalogRows.map(({ key }) => storeNameFor(key, generation));
		if (tombstone && !tombstone.dropGeneration) {
			tombstone.dropGeneration = randomUUID();
			attributesDbi.putSync(tombstoneEntry.key, tombstone);
		}
		if (tombstone) {
			recordRetiredGeneration(
				attributesDbi,
				tableName,
				tombstone.dropGeneration,
				stores,
				primaryEntry ? storeNameFor(primaryEntry.key, generation) : undefined
			);
		}
	} else {
		// LMDB reuses an existing named sub-database on open, so the stores must
		// be dropped too; removing only the catalog rows would let a same-name
		// recreate silently inherit the previous table's records.
		for (const { key, value } of catalogRows) {
			const objectStorage =
				isPrimaryCatalogRow(key, value) || (value?.indexed?.type && CUSTOM_INDEXES[value.indexed.type]?.useObjectStore);
			const store = (rootStore as any).openDB(
				key,
				(value?.auxiliary ? createOpenDBIObject(false) : createOpenDBIObject(!objectStorage, objectStorage)) as any
			);
			try {
				// dropSync (not drop): this function is synchronous, and its callers rely on
				// a thrown error to count against the retry budget below - the async drop()
				// resolves/rejects after this try/catch has already returned, so a failure
				// there would silently bypass the retry accounting entirely.
				store.dropSync?.();
			} catch (error) {
				ignoreAlreadyDropped(error);
			}
		}
	}
	// Remove the row carrying the `dropping` tombstone last, so a
	// removeSync failure partway through leaves the tombstone in place alongside
	// whatever attribute rows didn't get removed yet, so a later retry still
	// recognizes the table as mid-drop - instead of the tombstone vanishing
	// first and stranding orphaned attribute rows that the next load would
	// misread as a live (non-dropping) table.
	for (const { key } of catalogRows) {
		if (key === tombstoneEntry?.key) continue;
		// removeSync (not remove): same reasoning as dropSync above - the async
		// remove() rejects after this function has already returned, so a
		// catalog-removal failure would bypass the retry accounting entirely.
		(attributesDbi as any).removeSync(key);
	}
	if (tombstoneEntry) {
		promoteTombstoneToDropMarker(
			rootStore,
			attributesDbi,
			databaseName,
			tableName,
			tombstoneEntry.key,
			tombstoneEntry.value
		);
		(attributesDbi as any).removeSync(tombstoneEntry.key);
	}
	return true;
}

/**
 * Removes the catalog rows of a name that no generation owns. A primary row means a newer generation is live, or
 * a drop has kept its tombstone to finish later (full-text retirement pending); either removes its own rows.
 */
export function dropTableMeta({ table: tableName, database: databaseName }) {
	let outcome: string | undefined;
	try {
		const rootStore = database({ database: databaseName, table: tableName });
		const dbisDb = rootStore.dbisDb;
		outcome = withCatalogWrite(rootStore, `drop metadata of '${databaseName}.${tableName}'`, () => {
			const orphans = [];
			for (const { key, value } of dbisDb.getRange({ start: tableName + '/', end: tableName + '0' })) {
				if (key === tableName + '/' || value?.isPrimaryKey) return value?.dropping ? 'dropping' : 'live';
				orphans.push(key);
			}
			for (const key of orphans) dbisDb.removeSync(key);
			return 'removed';
		});
	} finally {
		// the table is gone even when the cleanup could not take the lock
		if (outcome !== 'live') databaseEventsEmitter.emit('dropTable', tableName, databaseName);
	}
}

export function onUpdatedTable(listener: (table: Table) => void) {
	databaseEventsEmitter.on('updateTable', listener);
	return {
		remove() {
			databaseEventsEmitter.off('updateTable', listener);
		},
	};
}
export function onRemovedTable(listener: (tableName: string, databaseName: string) => void) {
	databaseEventsEmitter.on('dropTable', listener);
	return {
		remove() {
			databaseEventsEmitter.off('dropTable', listener);
		},
	};
}
export function onRemovedDB(listener: (databaseName: string) => void) {
	databaseEventsEmitter.on('dropDatabase', listener);
	return {
		remove() {
			databaseEventsEmitter.off('dropDatabase', listener);
		},
	};
}

export function getDefaultCompression() {
	const LMDB_COMPRESSION = envGet(CONFIG_PARAMS.STORAGE_COMPRESSION);
	const STORAGE_COMPRESSION_DICTIONARY = envGet(CONFIG_PARAMS.STORAGE_COMPRESSION_DICTIONARY);
	const STORAGE_COMPRESSION_THRESHOLD =
		envGet(CONFIG_PARAMS.STORAGE_COMPRESSION_THRESHOLD) || DEFAULT_COMPRESSION_THRESHOLD;
	const LMDB_COMPRESSION_OPTS = { startingOffset: 32 };
	if (STORAGE_COMPRESSION_DICTIONARY)
		LMDB_COMPRESSION_OPTS['dictionary'] = readFileSync(STORAGE_COMPRESSION_DICTIONARY);
	if (STORAGE_COMPRESSION_THRESHOLD) LMDB_COMPRESSION_OPTS['threshold'] = STORAGE_COMPRESSION_THRESHOLD;
	// normalize disabled to false so a falsy config value ('' or null) is never persisted
	// into table metadata as-is (openRocksDatabase maps defined-falsy to 'none')
	return LMDB_COMPRESSION ? LMDB_COMPRESSION_OPTS : false;
}

/**
 * Force all RocksDB databases to flush to disk.
 */
export async function flushDatabases() {
	// flush all RocksDB databases
	return Promise.all(
		Array.from(rocksdbDatabaseEnvs.values())
			.filter((db) => !residencyBlockedRoots.has(resolve(db.path)))
			.map((db) => db.flush())
	);
}
