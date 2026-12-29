'use strict';

import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, opendirSync, type Dir } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, relative, resolve, sep } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { pack as tarPack, type Pack } from 'tar-stream';
import { RocksDatabase, backups, getRegistryStatus, type BackupInfo } from '@harperfast/rocksdb-js';
import {
	databases,
	getDatabases,
	resolveDatabasePath,
	throwIfUnloadedDatabaseHeldByRestore,
} from '../resources/databases.ts';
import { publishRestore, type StagedRestoreSource } from './restorePublication.ts';
import { runRestoreChild } from './restoreChildRunner.ts';
import { interruptedArchiveRestoreReceipt, readRestoreReceipt, resumableReceipt } from './restoreReceipt.ts';
import {
	type BlobCaptureDisposition,
	classifyBlobFileForCapture,
	createCaptureMarker,
	getBlobPathsForDatabaseName,
	isSystemicIoError,
} from '../resources/blob.ts';
import { getHdbBasePath } from '../utility/environment/environmentManager.ts';
import { getConfigPath } from '../config/configUtils.ts';
import { getBackupDirPath } from '../config/configHelpers.ts';
import { CONFIG_PARAMS, OPERATIONS_ENUM } from '../utility/hdbTerms.ts';
import { currentJobId } from '../server/jobs/jobOwnership.ts';
import { ClientError, ServerError } from '../utility/errors/hdbError.ts';
import { copyReservations } from '../resources/subscriptionCheckpoint.ts';
import * as signalling from '../utility/signalling.ts';
import { SchemaEventMsg } from '../server/threads/itc.ts';
import {
	acquireRestoreLock,
	claimRestore,
	restoreLockHeldExclusively,
	checkRestoreState,
	readRestoringMarkerSource,
	restoreSourceId,
	type RestoreLock,
} from './restoreMarker.ts';
import {
	assertBackupsUnpinned,
	readBackupPins,
	withBackupRepositoryLock,
	withBackupRepositoryReadAccess,
} from './backupRepository.ts';
import {
	ARCHIVE_MANIFEST_ENTRY,
	assertArchiveRestorable,
	buildArchiveManifest,
	serializeArchiveManifest,
} from './backupArchiveManifest.ts';
import { pathPresent } from '../utility/durableFile.ts';
import {
	blobSnapshotDir,
	blobsReadmeContent,
	deleteBlobSnapshot,
	fsyncTree,
	nearestExistingAncestor,
	purgeBlobSnapshots,
	snapshotBlobs,
	walkBlobFiles,
} from './blobBackup.ts';
import {
	deleteBackupManifest,
	purgeBackupManifests,
	readAllManifests,
	readBackupManifest,
	writeBackupManifest,
	type BackupManifest,
} from './backupManifest.ts';
import logger from '../utility/logging/harper_logger.ts';

/**
 * Shared core for the RocksDB managed-backup operations (`create_backup`, `list_backups`,
 * `verify_backup`, `delete_backup`, `purge_backups`, `restore_backup`) and the RocksDB path of
 * `get_backup`. Used by both the operation API (running server) and the CLI (stopped server) so
 * the two behave identically.
 *
 * Directory backups are confined to `<backupsRoot>/<database>/` where the backups root comes
 * from the `storage.backupPath` config (default `<hdb_root>/backups`); operations never accept
 * arbitrary filesystem paths.
 */

export class BackupNotFoundError extends ClientError {
	constructor(message: string) {
		super(message, 404);
		this.name = 'BackupNotFoundError';
	}
}

/** A restore that named no source fell back to the latest backup; when there is none, say what it could name. */
export function restoreSourceHint(
	error: unknown,
	databaseName: string,
	requestedBackupId: number | undefined
): unknown {
	if (requestedBackupId !== undefined || !(error instanceof BackupNotFoundError)) return error;
	return new BackupNotFoundError(
		`Database '${databaseName}' has no backup to restore; take one with create_backup first.`
	);
}

export class BackupInProgressError extends ClientError {
	constructor(message: string) {
		super(message, 409);
		this.name = 'BackupInProgressError';
	}
}

/**
 * Enforce super_user for the managed-backup operations. These are whole-database administrative
 * operations (not table-scoped), so they must never be delegable to a non-super_user role. The
 * registered permission alone can't guarantee that: operation_authorization gate-2 authorizes any
 * `requires_su` op placed in a role's `operations` allowlist without evaluating the declared table
 * CRUD perms, so a non-SU role could otherwise reach these. Enforcing here — mirroring
 * get_deployment_payload's requireSuperUser — closes that path regardless of the allowlist. For the
 * job operations (create/verify/restore) this runs in the request-context validator, before any job
 * record is created.
 */
export function requireSuperUser(request: any, operationName: string): void {
	if (!request?.hdb_user?.role?.permission?.super_user) {
		throw new ClientError(`Operation '${operationName}' is restricted to super_user roles`, 403);
	}
}

export function getBackupsRoot(): string {
	const configured = getConfigPath(CONFIG_PARAMS.STORAGE_BACKUPPATH);
	if (configured && typeof configured === 'string') return configured;
	// same <hdb_root>/backup directory as config-file backups; databases get subdirectories
	return getBackupDirPath(getHdbBasePath());
}

export function getDatabaseName(request: any): string {
	const databaseName = request.database || request.schema || 'data';
	validateDatabaseName(databaseName);
	return databaseName;
}

/**
 * The database name becomes a path segment under the backups root and the databases root —
 * reject anything that could traverse outside them.
 */
export function validateDatabaseName(databaseName: any): void {
	if (typeof databaseName !== 'string' || databaseName.length === 0) {
		throw new ClientError(`'database' must be a non-empty string`);
	}
	if (
		databaseName.includes('/') ||
		databaseName.includes('\\') ||
		databaseName.includes('\0') ||
		databaseName === '.' ||
		databaseName === '..'
	) {
		throw new ClientError(`Invalid database name '${databaseName}'`);
	}
}

export function backupDirForDatabase(databaseName: string): string {
	validateDatabaseName(databaseName);
	return join(getBackupsRoot(), databaseName);
}

/**
 * Resolve the single root store for a database. A database can span multiple root stores when a
 * table has a per-table `path` config; backing up such a database is not supported and errors
 * descriptively. Engine gating (RocksDB vs LMDB) is done inline at each call site.
 */
export function resolveSingleRootStore(databaseName: string): any {
	const database = getDatabases()[databaseName];
	if (!database) {
		throwIfUnloadedDatabaseHeldByRestore(databaseName);
		throw new BackupNotFoundError(`Database '${databaseName}' does not exist`);
	}
	const rootStores = new Set<any>();
	for (const tableName in database) {
		const rootStore = database[tableName]?.primaryStore?.rootStore;
		if (rootStore) rootStores.add(rootStore);
	}
	if (rootStores.size > 1) {
		throw new ClientError(
			`Database '${databaseName}' spans multiple root stores (tables with a per-table 'path' config); backup operations only support single-root databases`
		);
	}
	if (rootStores.size === 0) {
		throw new ClientError(`Database '${databaseName}' has no tables to back up`);
	}
	return rootStores.values().next().value;
}

export function requireRocksRootStore(databaseName: string, operation: string): RocksDatabase {
	const rootStore = resolveSingleRootStore(databaseName);
	if (!(rootStore instanceof RocksDatabase)) {
		throw new ClientError(
			`Operation '${operation}' requires a RocksDB database; '${databaseName}' uses the LMDB storage engine (use 'get_backup' to download an LMDB backup)`
		);
	}
	return rootStore as RocksDatabase;
}

/**
 * Resolve a repository that already exists, applying the engine gate only when there is a loaded
 * database to gate. A repository outlives its database — a failed restore leaves it blocked with the
 * repository intact — and those are the states maintenance is most needed in. A name that is neither
 * a loaded database nor a repository is still a 404, so a typo does not answer with an empty list.
 */
function requireBackupRepositoryAccess(databaseName: string, operation: string): void {
	const loaded = getDatabases()[databaseName];
	if (loaded != null && Object.keys(loaded).length > 0) {
		requireRocksRootStore(databaseName, operation);
		return;
	}
	requireBackupRepositoryDirectory(databaseName);
}

function requireBackupRepositoryDirectory(databaseName: string): string {
	const backupDir = backupDirForDatabase(databaseName);
	if (!existsSync(join(backupDir, 'meta'))) {
		throw new BackupNotFoundError(
			`Database '${databaseName}' is not loaded and has no backup repository at ${backupDir}`
		);
	}
	return backupDir;
}

function requireBackupId(backupId: any): number {
	if (!Number.isSafeInteger(backupId) || backupId <= 0) {
		throw new ClientError(`'backup_id' must be a positive integer`);
	}
	return backupId;
}

export function requireBooleanOption(value: any, name: string): boolean {
	if (value !== undefined && typeof value !== 'boolean') {
		throw new ClientError(`'${name}' must be a boolean`);
	}
	return value === true;
}

/**
 * The binding serializes backup-directory writers with an on-disk `.backup.lock`; a concurrent
 * writer rejects with a "locked" error. Map it to a descriptive 409 — fail fast, no queueing.
 */
function mapLockedError(error: any, databaseName: string): any {
	if (typeof error?.message === 'string' && error.message.includes('is locked')) {
		return new BackupInProgressError(`Backup operation already in progress for database '${databaseName}'`);
	}
	return error;
}

// --- directory helpers (operate on a backup directory only; no open database, usable offline) ---

export async function listBackupsInDir(backupDir: string): Promise<BackupInfo[]> {
	// the backup dir doesn't exist until the first create_backup. pathPresent, not existsSync: an
	// empty listing is what reconcileHarperManagedBackupFiles reads as "keep nothing", so a
	// permission or I/O fault answering "absent" would license deleting every manifest and blob
	// snapshot in a repository that is merely unreadable.
	if (!pathPresent(backupDir)) return [];
	try {
		return await backups.list(backupDir);
	} catch (error) {
		// Taking the management lock creates the repository directory before anything has written
		// engine metadata into it, so a directory with no metadata is an empty repository, not a
		// failure — otherwise a purge on a database that never had a backup reports the binding's
		// "meta is missing" instead of "no backups found".
		if (!pathPresent(join(backupDir, 'meta'))) return [];
		throw error;
	}
}

async function findBackup(backupDir: string, backupId: number, databaseName: string): Promise<BackupInfo> {
	requireBackupId(backupId); // every id-taking path flows through here, including the offline CLI
	const list = await listBackupsInDir(backupDir);
	const info = list.find((backup) => backup.backupId === backupId);
	if (!info) {
		throw new BackupNotFoundError(`Backup ${backupId} not found for database '${databaseName}'`);
	}
	return info;
}

/**
 * Shape a rocksdb-js BackupInfo into the snake_case response the Operations API exposes — the
 * binding's fields are camelCase, and `appMetadata` is internal, so it is not passed through.
 * `blobs` reflects the completion manifest's recorded blob-inclusion policy.
 */
function toBackupResponse(
	info: BackupInfo,
	blobs: boolean
): {
	backup_id: number;
	timestamp: number;
	size: number;
	file_count: number;
	blobs: boolean;
} {
	return {
		backup_id: info.backupId,
		timestamp: info.timestamp,
		size: info.size,
		file_count: info.numberFiles,
		blobs,
	};
}

/**
 * The engine backups in a directory that have a completion manifest — i.e. whose creation finished
 * successfully. An engine backup without a manifest is incomplete (still being written, or a failed
 * create) and is never listed or restored, so a blob snapshot that is mid-copy or absent-after-
 * failure can't be mistaken for a healthy or intentionally-engine-only backup.
 */
async function listCompleteBackups(
	backupDir: string
): Promise<Array<BackupInfo & { blobs: boolean; manifest: BackupManifest }>> {
	const [engineBackups, manifests] = await Promise.all([listBackupsInDir(backupDir), readAllManifests(backupDir)]);
	const complete: Array<BackupInfo & { blobs: boolean; manifest: BackupManifest }> = [];
	for (const info of engineBackups) {
		const manifest = manifests.get(info.backupId);
		if (manifest) complete.push({ ...info, blobs: manifest.blobs, manifest });
	}
	return complete;
}

/**
 * Load a specific backup's completion manifest, rejecting it as incomplete (409) when the engine
 * backup exists but has no manifest — its creation did not finish, or is still in progress.
 */
async function requireBackupComplete(
	backupDir: string,
	backupId: number,
	databaseName: string
): Promise<BackupManifest> {
	const manifest = await readBackupManifest(backupDir, backupId);
	if (!manifest) {
		throw new BackupInProgressError(
			`Backup ${backupId} of database '${databaseName}' is incomplete (its creation did not finish or is still in progress); it cannot be restored or verified`
		);
	}
	return manifest;
}

/**
 * Resolve which backup id a restore/verify should act on and load its completion manifest. A
 * specific id that exists in the engine but has no manifest is rejected as incomplete; without a
 * requested id, the latest *complete* backup is chosen.
 */
export async function resolveCompleteBackup(
	backupDir: string,
	requestedId: number | undefined,
	databaseName: string,
	acceptIncompatible = false
): Promise<{ backupId: number; manifest: BackupManifest; waived: string[] }> {
	const resolved = await resolveCompleteBackupManifest(backupDir, requestedId, databaseName);
	// Both restore paths come through here, ahead of anything destructive. A manifest with no
	// `producer` KEY predates the field and is this instance's own lineage, so it is accepted; a key
	// that is present but unreadable is the malformed case and refuses, since Harper only ever writes
	// the key alongside a value.
	const waived = Object.hasOwn(resolved.manifest, 'producer')
		? assertArchiveRestorable(resolved.manifest.producer!, { acceptIncompatible })
		: [];
	return { ...resolved, waived };
}

export function logCompatibilityWaived(
	databaseName: string,
	backupId: number,
	manifest: BackupManifest,
	waived: string[]
) {
	if (waived.length === 0) return;
	const producer = manifest.producer;
	logger.warn(
		`Restoring backup ${backupId} of database '${databaseName}' with accept_incompatible_backup; waived: ${waived.join('; ')}. ` +
			`Producer: Harper ${producer?.harper_version ?? 'unknown'}, rocksdb-js ${producer?.rocksdb_js_version ?? 'unknown'}`
	);
}

async function resolveCompleteBackupManifest(
	backupDir: string,
	requestedId: number | undefined,
	databaseName: string
): Promise<{ backupId: number; manifest: BackupManifest }> {
	if (requestedId !== undefined) {
		await findBackup(backupDir, requestedId, databaseName); // validates id + engine presence
		return { backupId: requestedId, manifest: await requireBackupComplete(backupDir, requestedId, databaseName) };
	}
	const complete = await listCompleteBackups(backupDir);
	if (complete.length === 0) {
		throw new BackupNotFoundError(`No complete backups found for database '${databaseName}'`);
	}
	const latest = complete.reduce((a, b) => (b.backupId > a.backupId ? b : a));
	return { backupId: latest.backupId, manifest: latest.manifest };
}

/**
 * Drop the Harper-managed files — blob snapshots and completion manifests — of every backup the
 * engine no longer has. Derived from what survives rather than from what a caller believes it
 * removed, so a delete or purge that failed partway through still leaves no orphans behind.
 */
async function reconcileHarperManagedBackupFiles(backupDir: string): Promise<void> {
	const keepIds = new Set((await listBackupsInDir(backupDir)).map((backup) => backup.backupId));
	await purgeBlobSnapshots(backupDir, keepIds);
	await purgeBackupManifests(backupDir, keepIds);
}

/**
 * Fail if the engine backup is no longer in the repository. Harper's own purge cannot reach here —
 * the whole create is one critical section under the management lock — so this guards writers that
 * do not take that lock: an older binary, or a direct binding call. The manifest is what publishes a
 * backup as usable, so writing one for engine files that are gone is the #2031 false-green shape: a
 * backup that lists and verifies with nothing to restore.
 */
export async function assertBackupStillPresent(
	backupDir: string,
	backupId: number,
	databaseName: string
): Promise<void> {
	if ((await listBackupsInDir(backupDir)).some((backup) => backup.backupId === backupId)) return;
	throw new BackupNotFoundError(
		`Backup ${backupId} of database '${databaseName}' was removed while it was being finalized; rerun create_backup`
	);
}

/**
 * How many blob roots an engine-only backup's records can address, as configuration lists them now.
 * A `storage.blobPaths` no blob can be stored under (`true`, say) records the unknown count.
 */
function engineOnlyRootCount(databaseName: string): number {
	try {
		return getBlobPathsForDatabaseName(databaseName).length;
	} catch {
		return 0;
	}
}

/**
 * Publish a backup's completion manifest after the engine backup and (when included) blob snapshot
 * are durable. On failure, best-effort roll back the just-created engine backup, its partial blob
 * snapshot, and any manifest so an incomplete backup never lingers as usable.
 */
async function finalizeBackup(
	backupDir: string,
	backupId: number,
	databaseName: string,
	blobs: boolean,
	preRestoreFor?: string
): Promise<void> {
	try {
		const blobRoots = blobs ? getBlobPathsForDatabaseName(databaseName) : [];
		// Before the snapshot so gigabytes are not copied for a backup already gone, and after it
		// because that copy is the longest stretch an outside writer could remove it in.
		await assertBackupStillPresent(backupDir, backupId, databaseName);
		const snapshotDir = blobSnapshotDir(backupDir, backupId);
		const existingAbove = nearestExistingAncestor(snapshotDir);
		if (blobs) await snapshotBlobs(backupDir, backupId, blobRoots);
		// the manifest says complete; a restore that trusts it purges the live generation before reading the blobs
		if (blobs) await fsyncTree(snapshotDir, existingAbove);
		await assertBackupStillPresent(backupDir, backupId, databaseName);
		await writeBackupManifest(
			backupDir,
			backupId,
			blobs,
			buildArchiveManifest({
				databaseName,
				blobs,
				blobRootCount: blobs ? blobRoots.length : engineOnlyRootCount(databaseName),
				roles: await collectDatabaseRoleNames(databaseName),
			}),
			preRestoreFor
		);
	} catch (error) {
		await deleteBackupManifest(backupDir, backupId).catch(() => {});
		await deleteBlobSnapshot(backupDir, backupId).catch(() => {});
		await backups.delete(backupDir, backupId).catch(() => {});
		throw error;
	}
}

// --- synchronous operations ---

export async function listBackups(request: any) {
	requireSuperUser(request, OPERATIONS_ENUM.LIST_BACKUPS);
	const databaseName = getDatabaseName(request);
	logger.info(`Listing backups for database '${databaseName}'`);
	requireBackupRepositoryAccess(databaseName, OPERATIONS_ENUM.LIST_BACKUPS);
	return listBackupsOffline(databaseName);
}

export async function deleteBackup(request: any) {
	requireSuperUser(request, OPERATIONS_ENUM.DELETE_BACKUP);
	const databaseName = getDatabaseName(request);
	requireBackupRepositoryAccess(databaseName, OPERATIONS_ENUM.DELETE_BACKUP);
	return deleteBackupOffline(databaseName, requireBackupId(request.backup_id));
}

export async function purgeBackups(request: any) {
	requireSuperUser(request, OPERATIONS_ENUM.PURGE_BACKUPS);
	const databaseName = getDatabaseName(request);
	requireBackupRepositoryAccess(databaseName, OPERATIONS_ENUM.PURGE_BACKUPS);
	return purgeBackupsOffline(databaseName, request.keep_count);
}

// --- job operations: create_backup / verify_backup / restore_backup ---
// Each has a synchronous-validation function (run by jobs.addJob before the job record is
// created) and the job function itself (run in the job worker thread).

export async function validateCreateBackup(request: any) {
	requireSuperUser(request, OPERATIONS_ENUM.CREATE_BACKUP);
	const databaseName = getDatabaseName(request);
	requireBooleanOption(request.exclude_blobs, 'exclude_blobs');
	requireRocksRootStore(databaseName, OPERATIONS_ENUM.CREATE_BACKUP);
}

export async function createBackup(request: any) {
	const databaseName = getDatabaseName(request);
	// blobs are captured by default; exclude_blobs=true produces an engine-only backup
	const excludeBlobs = requireBooleanOption(request.exclude_blobs, 'exclude_blobs');
	const rootStore = requireRocksRootStore(databaseName, OPERATIONS_ENUM.CREATE_BACKUP);
	const backupDir = backupDirForDatabase(databaseName);
	// One critical section, management lock before the engine call: a purge can neither remove the
	// engine backup before the manifest publishes it nor shift which ids it would remove.
	const backupId = await withBackupRepositoryLock(
		backupDir,
		databaseName,
		async () => {
			let id;
			try {
				id = await rootStore.backup(backupDir, { transactionLogs: true });
			} catch (error) {
				throw mapLockedError(error, databaseName);
			}
			await finalizeBackup(backupDir, id, databaseName, !excludeBlobs);
			return id;
		},
		true
	);
	await writeBackupReadme(backupDir, databaseName);
	return {
		database: databaseName,
		backup_id: backupId,
		blobs: !excludeBlobs,
		...(await describeBackup(backupDir, backupId)),
	};
}

/**
 * db.backup() returns only the id; size/timestamp come from a list() match. A missing match
 * (e.g. a concurrent delete/purge between the two calls) is logged rather than silently
 * reported as undefined fields.
 */
async function describeBackup(backupDir: string, backupId: number): Promise<{ size?: number; timestamp?: any }> {
	const info = (await listBackupsInDir(backupDir)).find((backup) => backup.backupId === backupId);
	if (!info) {
		logger.warn(`Backup ${backupId} was created but is no longer listed in ${backupDir} (deleted concurrently?)`);
		return {};
	}
	return { size: info.size, timestamp: info.timestamp };
}

/**
 * Write a `README.md` into a database's backup directory with the commands to list, verify, and
 * restore the backup, so the repository is recoverable without reading the source. Best-effort:
 * a failure to write the doc must not fail an otherwise-successful backup. Overwritten on each
 * create so it stays current.
 */
async function writeBackupReadme(backupDir: string, databaseName: string): Promise<void> {
	const content = `# Harper backup — database "${databaseName}"

This directory is a Harper-managed backup repository for the "${databaseName}" database: one or more
RocksDB backups (engine data + transaction logs) and, unless created with \`exclude_blobs\`, a
\`blobs/\` snapshot of the database's file-backed blobs (see blobs/README.md). It lives under
\`storage.backupPath\` (default \`<rootPath>/backup\`), one directory per database. Do not edit these
files by hand.

## List / verify

    harper list_backups database=${databaseName}
    harper verify_backup database=${databaseName} backup_id=<id>

## Restore

Restore is destructive: once the backup passes verification, it purges and rewrites the database
directory — and every blob root — from the backup (blobs are restored automatically). Restore the
latest backup in place:

    harper restore_backup database=${databaseName}

...or a specific id:

    harper restore_backup database=${databaseName} backup_id=<id>

A backup created with \`exclude_blobs\` carries no blobs, so restoring one is refused unless you pass
\`allow_engine_only=true\`. The restored records address whichever blobs are on disk now: if the
database still has blob files a record can resolve to one that no longer belongs to it, and if it has
none (a new database has none) every record's blob is missing, which the restore refuses unless you
also pass \`accept_unverified_blobs=true\`. Restore a backup that includes blobs, or accept the mixed
result explicitly.

The \`system\` database cannot be restored while Harper is running; stop the server and run the same
command offline. Neither can a database a loaded component holds open: stop the server, or have
Harper restore it at its next startup, before components load (this restarts Harper):

    harper restore_backup database=${databaseName} backup_id=<id> on_restart=true

A pending restart restore is withdrawn, with Harper running or stopped, by:

    harper restore_backup database=${databaseName} cancel=true

You can also restore into a *copy*, leaving the original untouched:

    harper restore_backup database=${databaseName} target_database=${databaseName}-restore

## Prune

    harper delete_backup database=${databaseName} backup_id=<id>
    harper purge_backups database=${databaseName} keep_count=<n>

Both remove the RocksDB backup and its blob snapshot.
`;
	try {
		await writeFile(join(backupDir, 'README.md'), content);
	} catch (error) {
		logger.warn(`Failed to write backup README in ${backupDir}: ${(error as Error).message}`);
	}
}

export async function validateVerifyBackup(request: any) {
	requireSuperUser(request, OPERATIONS_ENUM.VERIFY_BACKUP);
	const databaseName = getDatabaseName(request);
	requireBackupRepositoryAccess(databaseName, OPERATIONS_ENUM.VERIFY_BACKUP);
	requireBooleanOption(request.verify_checksum, 'verify_checksum');
	const backupDir = backupDirForDatabase(databaseName);
	const backupId = requireBackupId(request.backup_id);
	await findBackup(backupDir, backupId, databaseName);
	await requireBackupComplete(backupDir, backupId, databaseName);
}

export async function verifyBackup(request: any) {
	const databaseName = getDatabaseName(request);
	requireBackupRepositoryAccess(databaseName, OPERATIONS_ENUM.VERIFY_BACKUP);
	return verifyBackupOffline(databaseName, requireBackupId(request.backup_id), request.verify_checksum, {
		inChild: true,
	});
}

export async function validateRestoreBackup(request: any) {
	requireSuperUser(request, OPERATIONS_ENUM.RESTORE_BACKUP);
	// only the archive routes set `staging_id` or `archive_source`, after refusing any a client sent; neither names a repository
	const { databaseName, targetDatabase, acceptIncompatible, resume, cancel } = readRestoreRequest(request, {
		archive: isArchiveRestore(request),
	});
	if (request.archive_source !== undefined) {
		const { assertArchiveSourceQueued } = await import('./restorePull.ts');
		assertArchiveSourceQueued(request.archive_source);
		return;
	}
	if (request.staging_id !== undefined) {
		const { assertStagedArchiveQueued } = await import('./restoreArchive.ts');
		assertStagedArchiveQueued(databaseName, restoreTargetDir(databaseName, databaseName), request.staging_id);
		return;
	}
	// they act on the restore record the target already has, which needs no backup to resolve
	if (resume || cancel) {
		const { assertRestartRestoreActionable } = await import('./restoreIntent.ts');
		const databaseDir = restoreTargetDir(databaseName, targetDatabase, { cancel, resume });
		if (cancel) assertRestartRestoreActionable(databaseName, databaseDir, 'cancel');
		return;
	}
	const requestedBackupId = request.backup_id === undefined ? undefined : requireBackupId(request.backup_id);
	try {
		await resolveCompleteBackup(
			backupDirForDatabase(databaseName),
			requestedBackupId,
			databaseName,
			acceptIncompatible
		);
	} catch (error) {
		throw restoreSourceHint(error, databaseName, requestedBackupId);
	}
	restoreTargetDir(databaseName, targetDatabase);
}

function isArchiveRestore(request: any): boolean {
	if (request.staging_id !== undefined && request.archive_source !== undefined) {
		throw new ClientError(`A restore names either 'staging_id' or 'archive_source', not both`);
	}
	return request.staging_id !== undefined || request.archive_source !== undefined;
}

/** A pin that checks nothing would read as a verified restore. */
export function assertNoArchivePin(request: any): void {
	if (request.sha256 === undefined) return;
	throw new ClientError(
		`'sha256' is checked against the archive a request uploads, and this request uploads none; omit it`
	);
}

const RESTART_RESTORE_OPTIONS = ['allow_engine_only', 'accept_incompatible_backup', 'accept_unverified_blobs'];

export function readRestoreRequest(request: any, { offline = false, archive = false } = {}) {
	const databaseName = getDatabaseName(request);
	const allowEngineOnly = requireBooleanOption(request.allow_engine_only, 'allow_engine_only');
	const acceptIncompatible = requireBooleanOption(request.accept_incompatible_backup, 'accept_incompatible_backup');
	const immutableSource = requireBooleanOption(request.immutable_source, 'immutable_source');
	const acceptUnverifiedBlobs = requireBooleanOption(request.accept_unverified_blobs, 'accept_unverified_blobs');
	if (request.target_database !== undefined) validateDatabaseName(request.target_database);
	const targetDatabase: string = request.target_database ?? databaseName;
	const onRestart = requireBooleanOption(request.on_restart, 'on_restart');
	const resume = requireBooleanOption(request.resume, 'resume');
	const cancel = requireBooleanOption(request.cancel, 'cancel');
	const retainPrevious =
		request.retain_previous === undefined || requireBooleanOption(request.retain_previous, 'retain_previous');
	const refuse = (message: string) => {
		throw new ClientError(message);
	};
	if (resume && cancel) refuse(`'resume' and 'cancel' cannot be combined`);
	if ((resume || cancel) && (request.backup_id !== undefined || onRestart))
		refuse(`'resume' and 'cancel' act on the pending restart restore; omit 'backup_id' and 'on_restart'`);
	const fixedAtRequest = resume || cancel ? RESTART_RESTORE_OPTIONS.filter((name) => request[name] !== undefined) : [];
	if (fixedAtRequest.length > 0) {
		const named = fixedAtRequest.map((name) => `'${name}'`).join(', ');
		refuse(
			cancel
				? `'cancel' takes no ${named}; omit it`
				: `'resume' runs with the options the restart restore was requested with, so it takes no ${named}; to change one, request the restore again with the same backup_id, on_restart=true and the option, which replaces the pending one`
		);
	}
	if (immutableSource && (onRestart || resume || cancel))
		refuse(`'immutable_source' cannot be combined with a restart restore, whose pins protect its source`);
	if (request.retain_previous !== undefined && !onRestart) refuse(`'retain_previous' applies only with 'on_restart'`);
	if (request.target_database !== undefined && (onRestart || resume || cancel))
		refuse(`'target_database' is never held by a component, so it restores online; omit 'on_restart'`);
	if (!archive) assertNoArchivePin(request);
	if (!offline && (databaseName === 'system' || targetDatabase === 'system')) {
		throw new ClientError(
			`The 'system' database cannot be restored while Harper is running; stop the server and run: harper restore_backup database=system${archive ? ' file=<archive>' : ''}`
		);
	}
	return {
		databaseName,
		targetDatabase,
		allowEngineOnly,
		acceptIncompatible,
		immutableSource,
		acceptUnverifiedBlobs,
		onRestart,
		resume,
		cancel,
		retainPrevious,
	};
}

/**
 * A loaded database *with tables* knows its real directory via its root store (which can differ from
 * the computed default, e.g. legacy layouts); fall back to the computed path when the database is
 * unloaded (recovering an interrupted restore) or empty (no table to resolve a root store from —
 * Object.keys skips the DEFINED_TABLES symbol). Resume requires an eligible receipt before target admission.
 */
export function restoreTargetDir(
	databaseName: string,
	targetDatabase: string,
	{ cancel = false, resume = false, archiveJob = false } = {}
): string {
	const loaded = targetDatabase === databaseName ? getDatabases()[databaseName] : undefined;
	const rootStore = loaded != null && Object.keys(loaded).length > 0 ? resolveSingleRootStore(databaseName) : undefined;
	const databaseDir = rootStore instanceof RocksDatabase ? rootStore.path : resolveDatabasePath(targetDatabase);
	if (resume) resumableReceipt(databaseName, readRestoreReceipt(databaseDir), { archive: true });
	// an archive job's sibling check runs later, where its staging can be released
	if (!cancel && !archiveJob) assertRestoreTargetNotLmdb(databaseDir, targetDatabase);
	if (rootStore && !(rootStore instanceof RocksDatabase))
		requireRocksRootStore(databaseName, OPERATIONS_ENUM.RESTORE_BACKUP);
	return databaseDir;
}

/**
 * Online restore of a user database (see the design's restore lock + marker protocol):
 * claim the per-database restore lock, close the database across all worker threads, verify the
 * backup, write the restoring marker, restore, delete the marker, release the lock, and reload
 * everywhere.
 */
export async function restoreBackup(request: any) {
	const {
		databaseName,
		targetDatabase,
		allowEngineOnly,
		acceptIncompatible,
		immutableSource,
		acceptUnverifiedBlobs,
		onRestart,
		resume,
		cancel,
		retainPrevious,
	} = readRestoreRequest(request, { archive: isArchiveRestore(request) });
	const inPlace = targetDatabase === databaseName;
	const requestedBackupId = request.backup_id === undefined ? undefined : requireBackupId(request.backup_id);
	const databaseDir = restoreTargetDir(databaseName, targetDatabase, {
		cancel,
		resume,
		archiveJob: isArchiveRestore(request),
	});
	const onlineOptions = {
		databaseName,
		targetDatabase,
		inPlace,
		databaseDir,
		backupDir: backupDirForDatabase(databaseName),
		requestedBackupId,
		allowEngineOnly,
		acceptIncompatible,
		acceptUnverifiedBlobs,
		immutableSource,
	};
	let stagingId = request.staging_id;
	if (request.archive_source !== undefined) {
		const { stagePulledArchive } = await import('./restorePull.ts');
		stagingId = await stagePulledArchive(request);
	}
	if (stagingId !== undefined) {
		const { restoreStagedArchive } = await import('./restoreArchive.ts');
		return restoreStagedArchive({ databaseName, databaseDir, stagingId, acceptUnverifiedBlobs }, async (staged) => {
			if (!onRestart) return restoreOnline(request, { ...onlineOptions, staged });
			const intent = await import('./restoreIntent.ts');
			return intent.requestRestartRestore({
				databaseName,
				databaseDir,
				backupDir: backupDirForDatabase(databaseName),
				allowEngineOnly: staged.engineOnly === true,
				acceptIncompatible,
				acceptUnverifiedBlobs,
				retainPrevious,
				jobId: currentJobId(),
				requestedBy: request.hdb_user?.username,
				staged,
			});
		});
	}
	if (cancel || resume || onRestart) {
		const intent = await import('./restoreIntent.ts');
		if (cancel) return intent.cancelRestartRestore(databaseName, databaseDir);
		if (resume) {
			const read = readRestoreReceipt(databaseDir);
			if (read.kind === 'valid' && interruptedArchiveRestoreReceipt(read.receipt)) {
				const earlier = read.receipt;
				return restoreOnline(request, {
					...onlineOptions,
					backupDir: earlier.backup_dir,
					acceptIncompatible: earlier.options.accept_incompatible_backup === true,
					acceptUnverifiedBlobs: earlier.options.accept_unverified_blobs === true,
					staged: {
						stagingDir: earlier.staging_dir!,
						restoredFrom: earlier.restored_from ?? 'archive',
						archiveSha256: earlier.archive_sha256 ?? '',
						resume: true,
					},
				});
			}
			return intent.resumeRestartRestore(databaseName, databaseDir, currentJobId());
		}
		return intent.requestRestartRestore({
			databaseName,
			databaseDir,
			backupDir: backupDirForDatabase(databaseName),
			requestedBackupId,
			allowEngineOnly,
			acceptIncompatible,
			acceptUnverifiedBlobs,
			retainPrevious,
			jobId: currentJobId(),
			requestedBy: request.hdb_user?.username,
		});
	}
	return restoreOnline(request, onlineOptions);
}

/** Publishes a proven staged archive as a database with no peers to diverge from: one this node does not have yet. */
export function restoreStagedOnline(databaseName: string, databaseDir: string, staged: StagedRestoreSource) {
	return restoreOnline(
		{},
		{
			databaseName,
			targetDatabase: databaseName,
			inPlace: true,
			databaseDir,
			backupDir: backupDirForDatabase(databaseName),
			allowEngineOnly: false,
			acceptIncompatible: false,
			acceptUnverifiedBlobs: false,
			immutableSource: false,
			staged,
			checkPeers: false,
		}
	);
}

function restoreOnline(
	request: any,
	options: {
		databaseName: string;
		targetDatabase: string;
		inPlace: boolean;
		databaseDir: string;
		backupDir: string;
		requestedBackupId?: number;
		allowEngineOnly: boolean;
		acceptIncompatible: boolean;
		acceptUnverifiedBlobs: boolean;
		immutableSource: boolean;
		staged?: StagedRestoreSource;
		checkPeers?: boolean;
	}
) {
	const { databaseName, targetDatabase, inPlace, databaseDir, backupDir, requestedBackupId } = options;
	const { allowEngineOnly, acceptIncompatible, acceptUnverifiedBlobs, immutableSource } = options;
	const restoreToken = randomUUID();
	return publishRestore({
		route: 'online',
		sourceDatabase: databaseName,
		targetDatabase,
		inPlace,
		backupDir,
		databaseDir,
		blobRoots: getBlobPathsForDatabaseName(targetDatabase),
		requestedBackupId,
		allowEngineOnly,
		acceptIncompatible,
		acceptUnverifiedBlobs,
		immutableSource,
		checkPeers: options.checkPeers ?? true,
		probeEngineLock: true,
		jobId: currentJobId(),
		requestedBy: request.hdb_user?.username,
		staged: options.staged,
		online: {
			async close() {
				// Block new blob saves, drain in-flight saves, and close the target across all worker threads.
				// Each thread also rescans, and the held restore lock (later the marker) keeps it from reloading.
				try {
					await signalling.signalSchemaChange(restoreSchemaEvent(targetDatabase, databaseDir, 'close', restoreToken));
				} catch {
					throw new BackupInProgressError(
						`Cannot restore database '${targetDatabase}': not every worker completed the blob-save barrier before the acknowledgement deadline. Retry the restore after the stalled work has cleared.`
					);
				}
				// A live component can hold its own handle on the database that Harper does not track and
				// cannot close, so verify actual process-wide closure before anything destructive.
				await verifyDatabaseClosed(
					databaseDir,
					targetDatabase,
					options.staged?.resume ? 'resume' : options.staged ? 'archive' : 'backup'
				);
			},
			release: (generationReplaced) =>
				signalling.signalSchemaChange(
					restoreSchemaEvent(targetDatabase, databaseDir, 'reload', restoreToken, generationReplaced)
				),
			publish: () =>
				signalling.signalSchemaChange(restoreSchemaEvent(targetDatabase, databaseDir, 'reload', restoreToken)),
		},
	});
}

/**
 * How a restore holds its repository: the management lock, or — for a repository the operator
 * declared immutable — read access alone, with no lock and no write of any kind.
 */
export function withRepository(immutableSource: boolean) {
	return immutableSource ? withBackupRepositoryReadAccess : withBackupRepositoryLock;
}

export function warnImmutableSource(databaseName: string, backupDir: string): void {
	logger.warn(
		`Restoring database '${databaseName}' with immutable_source: the backup repository at ${backupDir} is ` +
			`neither locked nor claimed, so nothing stops another writer from changing it during the restore`
	);
}

/**
 * `restoreToken` identifies the restore that owns the blob fence. Two restores of the same database
 * can overlap, so a worker releases the fence only for the token that established it -- see
 * `resumeBlobSavesForRestore`.
 */
function restoreSchemaEvent(
	databaseName: string,
	databaseDir: string,
	restorePhase: 'close' | 'reload',
	restoreToken: string,
	generationReplaced = true
) {
	const message: any = new SchemaEventMsg(process.pid, OPERATIONS_ENUM.RESTORE_BACKUP, databaseName);
	message.restorePhase = restorePhase;
	// a thread that loaded this directory only under a sibling alias still has to close it
	message.databaseDir = databaseDir;
	message.restoreToken = restoreToken;
	// Tells a worker whether the blob roots it fenced were actually replaced. A restore that failed its
	// admission checks destroyed nothing, so that worker's queued reclamations are still valid.
	message.generationReplaced = generationReplaced;
	return message;
}

// After the close broadcast is acknowledged, every worker thread has released its Harper-managed
// handles; a short grace period covers a just-finished job worker still draining its own close.
// Anything still open past that is a handle Harper neither tracks nor controls (a loaded component
// holding its own instance, or the system database), which will never close on its own — so fail
// fast rather than waiting out a long timeout.
const DATABASE_CLOSE_WAIT_MS = 3000;
const DATABASE_CLOSE_POLL_INTERVAL_MS = 250;

/**
 * Verify no thread in this process still has the database open (rocksdb-js's registry is
 * process-global across worker threads), polling briefly to let a just-finished job worker's own
 * close drain. Throws 409 with an actionable message if handles remain — which means a loaded
 * component is holding the database open (Harper can neither detect which component nor force its
 * handle closed), so an online in-place restore is not possible and the offline CLI is the path.
 */
async function verifyDatabaseClosed(
	databaseDir: string,
	databaseName: string,
	source: 'backup' | 'archive' | 'resume'
): Promise<void> {
	const targetPath = resolve(databaseDir);
	const deadline = Date.now() + DATABASE_CLOSE_WAIT_MS;
	for (;;) {
		const stillOpen = getRegistryStatus().some(
			(instance) => resolve(instance.path) === targetPath && instance.refCount > 0
		);
		if (!stillOpen) return;
		if (Date.now() >= deadline) {
			const offline = `stop the server and run: harper restore_backup database=${databaseName}`;
			const from = source === 'archive' ? 'file=<archive>' : 'backup_id=<id>';
			throw new BackupInProgressError(
				`Cannot restore database '${databaseName}' while Harper is running: it is held open by a loaded component (or is the system database). ` +
					(source === 'resume'
						? `Finish it offline instead — ${offline} resume=true`
						: databaseName === 'system'
							? `Restore it offline instead — ${offline}${source === 'archive' ? ` ${from}` : ''}`
							: `Pass on_restart=true to restore it at the next startup, before components load, or ${offline} ${from}`)
			);
		}
		await delay(DATABASE_CLOSE_POLL_INTERVAL_MS);
	}
}

/**
 * One pin per target database, not per attempt: two attempts can never collide on it, and a rerun
 * after a failed restore reuses the claim the failed attempt left protecting its source.
 */
export function restorePinId(databaseDir: string): string {
	return `restore-${createHash('sha256').update(resolve(databaseDir)).digest('hex').slice(0, 32)}`;
}

/**
 * The restore lock's own error message carries the filesystem path, which stays in the log;
 * client-facing operations report by database name instead.
 */
function restoreClaimConflict(databaseName: string, error: Error): BackupInProgressError {
	logger.info(error.message);
	return new BackupInProgressError(
		`Cannot claim database '${databaseName}': a restore, a drop, or a database open holds its lock; retry once that finishes`
	);
}

/** `acquireRestoreLock` for a client-facing operation. */
export function acquireRestoreLockFor(databaseName: string, databaseDir: string): RestoreLock {
	try {
		return acquireRestoreLock(databaseDir);
	} catch (error) {
		if (error.statusCode === 409) throw restoreClaimConflict(databaseName, error);
		throw error;
	}
}

export function beginRestoreForDatabase(
	databaseDir: string,
	databaseName: string,
	backupDir: string,
	beforePublishMarker: (preexisting: boolean, lock: RestoreLock) => void
): RestoreLock {
	try {
		return claimRestore(databaseDir, beforePublishMarker, backupDir, databaseName);
	} catch (error) {
		// the admission callback's refusals are already client-facing
		if (error.statusCode === 409 && !(error instanceof ClientError)) throw restoreClaimConflict(databaseName, error);
		throw error;
	}
}

/**
 * Recognize RocksDB's own on-disk `LOCK`-file contention error. The pinned rocksdb-js 2.5.0 binding
 * surfaces it as a plain `Error` with no `code` and a message like
 * `IO error: While lock file: <db>/LOCK: Resource temporarily unavailable`, so string-matching is
 * the only signal available (there is no typed error to key on — a native primitive is a rocksdb-js
 * follow-on). We match conservatively and fail *closed* on a hit so the offline restore never purges
 * a database another process still has open.
 */
export function isRocksDbLockError(error: any): boolean {
	const message = typeof error?.message === 'string' ? error.message : '';
	return (
		/lock file:/i.test(message) ||
		message.includes('LOCK:') ||
		message.includes('Resource temporarily unavailable') ||
		message.includes('is locked')
	);
}

// --- get_backup (RocksDB path): stream a fresh full-snapshot tar in the HTTP response ---

/**
 * Returns a Readable (with `.headers`) streaming a full-snapshot tar (optionally gzipped) of the
 * database's current state. No scratch disk; a consumer error aborts the native backup cleanly.
 * `noCompression` opts out of serverHandlers' accept-encoding auto-gzip — this response must never
 * be compressed by the server.
 *
 * With blobs included (the default; `excludeBlobs` opts out), the database's file-backed blob roots
 * are appended to the same archive under `blobs/<rootIndex>/<relpath>` so a downloaded backup is a
 * complete Harper database. Each enumerated blob is classified before capture; one that is incomplete
 * or vanishes before it can be opened is represented by a PENDING or ERROR marker at the same path.
 */
export function createBackupStream(
	rootStore: RocksDatabase,
	databaseName: string,
	gzip: boolean,
	excludeBlobs = false,
	forJoin = false
): PassThrough {
	// Read on the tick that starts the snapshot, before it: a pass that is dead now stays dead, its rows all
	// committed, and one that reserves after this read is in the archive unlisted, which the join refuses.
	let deadCopyReservations: [number, string | number][] | undefined;
	if (forJoin) {
		const reservations = copyReservations(rootStore);
		if (reservations.some(({ live }) => live)) {
			throw new ServerError(
				`Database '${databaseName}' is receiving a base copy; a snapshot taken now would miss the rows still to come`,
				503
			);
		}
		deadCopyReservations = reservations.map(({ peerId, pass }) => [peerId, pass]);
		if (reservations.length > 0) {
			let cursors = 0;
			for (const _row of (rootStore as any).dbisDb.getRange({
				start: Symbol.for('copyCursor'),
				end: [Symbol.for('copyCursor'), Buffer.from([0xff])],
			}))
				cursors++;
			logger.info?.(
				`Snapshot of '${databaseName}' for a joining node holds ${reservations.length} base copies that stopped before finishing (${cursors} with a resume cursor)`
			);
		}
	}
	const stream: any = new PassThrough();
	// database names may legally contain `"` and `\` (schemaRegex) — sanitize so the quoted
	// content-disposition filename stays parseable
	const filename = `${databaseName.replace(/["\\]/g, '_')}.tar${gzip ? '.gz' : ''}`;
	stream.headers = new Map([
		['content-type', gzip ? 'application/gzip' : 'application/x-tar'],
		['content-disposition', `attachment; filename="${filename}"`],
	]);
	stream.noCompression = true;
	// One assembly for both variants: only a plain tar can have the manifest entry placed ahead of
	// it, so the binding's own complete-archive (and native gzip) path is unusable here.
	streamBackupArchive(rootStore, databaseName, gzip, excludeBlobs, stream, deadCopyReservations).catch((error) => {
		// the consumer aborting (destroying the response) is the common case, not an error to re-raise
		if (!stream.destroyed) stream.destroy(error);
	});
	return stream;
}

// The native streaming backup finalizes its tar with exactly two zero-filled 512-byte blocks (the
// USTAR end-of-archive marker). To append blob entries into the same archive we drop that trailer
// from the native tar and let tar-stream write the single real end-of-archive marker after the blob
// entries.
const TAR_TRAILER_BYTES = 1024;

/**
 * Stream one archive: the manifest entry, the database's live files, then (unless excluded) its blob
 * roots and the READMEs. See dataLayer/DESIGN.md for why the manifest must be first.
 */
async function streamBackupArchive(
	rootStore: RocksDatabase,
	databaseName: string,
	gzip: boolean,
	excludeBlobs: boolean,
	out: PassThrough,
	deadCopyReservations?: [number, string | number][]
): Promise<void> {
	const blobRoots = excludeBlobs ? [] : getBlobPathsForDatabaseName(databaseName);
	const plain = new PassThrough(); // the combined, uncompressed tar
	const nativeTar = new PassThrough(); // native (plain) tar, before its trailer is stripped
	// consumer side: gzip the combined archive (or pass it through) into the response stream
	const consumed = gzip ? pipeline(plain, createGzip(), out) : pipeline(plain, out);
	// Started before anything is awaited, so the snapshot is taken on the caller's tick: a caller that
	// hands us a database and then closes it must not race the manifest lookup.
	const nativeDone = rootStore.backup(Writable.toWeb(nativeTar) as any, { gzip: false, transactionLogs: true });
	// `consumed` can reject while this function is awaiting something that never touches `plain`, so
	// the teardown has to hang off the rejection rather than the catch below: nothing else would drain
	// `nativeTar`, and the binding would hold the snapshot open forever waiting on it.
	consumed.catch(() => {
		if (!nativeTar.destroyed) nativeTar.destroy(new Error('backup stream consumer aborted'));
	});
	nativeDone.catch((error) => {
		if (!nativeTar.destroyed) nativeTar.destroy(error);
		if (!plain.destroyed) plain.destroy(error);
	});
	try {
		const manifest = buildArchiveManifest({
			databaseName,
			blobs: !excludeBlobs,
			blobRootCount: excludeBlobs ? engineOnlyRootCount(databaseName) : blobRoots.length,
			roles: await collectDatabaseRoleNames(databaseName),
			deadCopyReservations,
		});
		await writeWithBackpressure(
			plain,
			await tarEntryPrefix(ARCHIVE_MANIFEST_ENTRY, serializeArchiveManifest(manifest))
		);

		await copyDroppingTarTrailer(nativeTar, plain);
		await nativeDone; // surface any native backup error before we append anything else

		const pack = tarPack();
		const packed = pipeline(pack, plain); // ends `plain` once the trailing entries + trailer are written
		if (!excludeBlobs) {
			await appendBlobEntries(pack, blobRoots);
			await addTextEntry(pack, 'blobs/README.md', blobsReadmeContent(blobRoots, { variant: 'archive' }));
		}
		await addTextEntry(pack, 'README.md', streamedBackupReadme(databaseName, !excludeBlobs));
		pack.finalize();
		await packed;
		await consumed;
	} catch (error) {
		// Tear down both pipelines and observe every side promise so a consumer abort (or any mid-
		// stream failure) can never leave an unhandled rejection from `consumed`/`nativeDone`.
		if (!nativeTar.destroyed) nativeTar.destroy();
		if (!plain.destroyed) plain.destroy(error as Error);
		await Promise.allSettled([consumed, nativeDone]);
		throw error;
	}
}

/**
 * Reads the already-loaded `system` database rather than calling `getDatabases()`: the offline CLI
 * runs with nothing loaded, and a scan there would open — and lock — every database on the instance.
 * Null means "not recorded", which is not "no roles".
 */
async function collectDatabaseRoleNames(databaseName: string): Promise<string[] | null> {
	const roleTable = (databases as any).system?.hdb_role;
	if (!roleTable) return null;
	try {
		const names: string[] = [];
		for await (const role of roleTable.search([])) {
			// a super_user role reaches every database without a per-database key
			if (role?.permission && (role.permission.super_user || Object.hasOwn(role.permission, databaseName))) {
				names.push(role.role ?? role.id);
			}
		}
		return names.sort();
	} catch (error) {
		logger.warn(`Could not enumerate roles for the backup manifest of database '${databaseName}'`, error);
		return null;
	}
}

/** A one-entry tar with its end-of-archive trailer removed, for concatenating ahead of another tar. */
async function tarEntryPrefix(name: string, content: string): Promise<Buffer> {
	const pack = tarPack();
	const chunks: Buffer[] = [];
	const collected = new Promise<void>((resolvePromise, reject) => {
		pack.on('data', (chunk: Buffer) => chunks.push(chunk));
		pack.on('end', () => resolvePromise());
		pack.on('error', reject);
	});
	collected.catch(() => {}); // closes the unhandled-rejection window without swallowing the throw
	await addTextEntry(pack, name, content);
	pack.finalize();
	await collected;
	const packed = Buffer.concat(chunks);
	const trailer = packed.subarray(packed.length - TAR_TRAILER_BYTES);
	if (packed.length <= TAR_TRAILER_BYTES || trailer.some((byte) => byte !== 0)) {
		throw new Error(`Unexpected tar framing while building the ${name} entry`);
	}
	return packed.subarray(0, packed.length - TAR_TRAILER_BYTES);
}

/**
 * Copy `src` into `dest` (without ending `dest`) while withholding the final {@link TAR_TRAILER_BYTES}
 * bytes — the native tar's end-of-archive marker — so more entries can be appended. Verifies the
 * withheld bytes are the expected all-zero trailer so a format change in the binding fails loudly
 * rather than producing a silently-corrupt archive.
 */
async function copyDroppingTarTrailer(src: PassThrough, dest: PassThrough): Promise<void> {
	let tail: Buffer = Buffer.alloc(0);
	for await (const chunk of src) {
		tail = tail.length === 0 ? (chunk as Buffer) : Buffer.concat([tail, chunk as Buffer]);
		if (tail.length > TAR_TRAILER_BYTES) {
			const emit = tail.subarray(0, tail.length - TAR_TRAILER_BYTES);
			tail = Buffer.from(tail.subarray(tail.length - TAR_TRAILER_BYTES));
			await writeWithBackpressure(dest, emit as Buffer);
		}
	}
	if (tail.length !== TAR_TRAILER_BYTES || tail.some((byte) => byte !== 0)) {
		throw new Error(
			`Unexpected trailer from native backup stream (expected ${TAR_TRAILER_BYTES} zero bytes, got ${tail.length}); cannot append blobs`
		);
	}
}

/**
 * Write to a stream, awaiting `drain` on backpressure. A destroyed stream emits neither `drain` nor a
 * second `error`, so waiting on those alone never settles — which is the shape a consumer abort
 * takes: the pipeline destroys `plain` before the producer's next write.
 */
export function writeWithBackpressure(dest: PassThrough, chunk: Buffer): Promise<void> {
	return new Promise((resolvePromise, reject) => {
		if (dest.destroyed || dest.writableEnded) {
			reject(dest.errored ?? new Error('backup archive stream closed before the write completed'));
			return;
		}
		if (dest.write(chunk, (error) => error && reject(error))) return resolvePromise();
		const cleanup = () => {
			dest.off('drain', onDrain);
			dest.off('error', onError);
			dest.off('close', onClose);
		};
		const onDrain = () => {
			cleanup();
			resolvePromise();
		};
		const onError = (error: Error) => {
			cleanup();
			reject(error);
		};
		const onClose = () => {
			cleanup();
			reject(dest.errored ?? new Error('backup archive stream closed before the write drained'));
		};
		dest.once('drain', onDrain);
		dest.once('error', onError);
		dest.once('close', onClose);
	});
}

/**
 * Append every blob file under the given blob roots to `pack` as `blobs/<rootIndex>/<relpath>`
 * entries. Complete files are streamed at the size captured on open; files that cannot be captured
 * whole are represented by markers, and repair temporaries are omitted.
 */
async function appendBlobEntries(pack: Pack, blobRoots: string[]): Promise<void> {
	for (let index = 0; index < blobRoots.length; index++) {
		const root = blobRoots[index];
		for await (const filePath of walkBlobFiles(root)) {
			// tar entry names are always POSIX-separated; relative() yields `\` on Windows, which
			// would otherwise become literal filename characters when extracted on POSIX
			const relativePath = relative(root, filePath).split(sep).join('/');
			await appendBlobEntry(pack, filePath, `blobs/${index}/${relativePath}`);
		}
	}
}

/**
 * Add one blob to the pack, applying the same capture rule as the managed snapshot
 * (`classifyBlobFileForCapture`): a blob still being written would otherwise be archived truncated,
 * so it is packed as a PENDING marker, which also keeps its file id reserved on extraction.
 */
async function appendBlobEntry(pack: Pack, filePath: string, name: string): Promise<void> {
	let disposition: BlobCaptureDisposition;
	try {
		disposition = await classifyBlobFileForCapture(filePath);
	} catch (error) {
		if (isSystemicIoError(error)) throw error; // unverified, as on the snapshot path
		// As on the snapshot path: a read failure is not evidence the bytes are bad, so fall back to the
		// pre-classification behavior rather than downgrading a valid blob to a stub.
		logger.warn(`Could not verify blob ${filePath} for the backup archive; packing it unverified`, error);
		disposition = 'capture';
	}
	if (disposition === 'skip') return;
	if (disposition === 'capture') {
		if (await appendBlobFile(pack, filePath, name)) return;
		disposition = 'gone';
	}
	const marker = createCaptureMarker(
		disposition,
		disposition === 'gone'
			? 'blob was deleted while this archive was being built'
			: 'blob was not yet complete when this archive was built'
	);
	await new Promise<void>((resolvePromise, reject) => {
		const entry = pack.entry({ name, size: marker.length }, (error) => (error ? reject(error) : resolvePromise()));
		entry.end(marker);
	});
}

/**
 * Add a single file to the pack, streaming exactly the byte count captured at open time. Returns false
 * if it vanished first, so the caller can still reserve its id.
 */
async function appendBlobFile(pack: Pack, filePath: string, name: string): Promise<boolean> {
	let handle;
	try {
		handle = await open(filePath, 'r');
	} catch (error: any) {
		if (error.code === 'ENOENT') return false;
		throw error;
	}
	try {
		const { size } = await handle.stat();
		await new Promise<void>((resolvePromise, reject) => {
			const entry = pack.entry({ name, size }, (error) => (error ? reject(error) : resolvePromise()));
			if (size === 0) {
				entry.end();
				return;
			}
			// stream exactly the bytes present at open time (end is inclusive); pin the fd open
			// (autoClose:false) since the finally below closes the handle
			const source = createReadStream('', { fd: handle!.fd, autoClose: false, start: 0, end: size - 1 });
			source.on('error', (error) => entry.destroy(error));
			source.pipe(entry);
		});
	} finally {
		await handle.close();
	}
	return true;
}

/** Add an in-memory string to the pack as a single tar entry (used for the generated READMEs). */
async function addTextEntry(pack: Pack, name: string, content: string): Promise<void> {
	const buffer = Buffer.from(content, 'utf8');
	await new Promise<void>((resolvePromise, reject) => {
		const entry = pack.entry({ name, size: buffer.length }, (error) => (error ? reject(error) : resolvePromise()));
		entry.end(buffer);
	});
}

/**
 * The top-level `README.md` embedded in a downloaded `get_backup` archive. Unlike a managed backup
 * repository (which is restored in place via `restore_backup`), this is a raw snapshot tar restored
 * by extracting its files back into the database directory and blob roots.
 */
function streamedBackupReadme(databaseName: string, blobs: boolean): string {
	return `# Harper backup archive — database "${databaseName}"

A full point-in-time snapshot of the "${databaseName}" database, produced by \`get_backup\`:
  - ${ARCHIVE_MANIFEST_ENTRY} — machine-readable identification of what produced this archive and
    what a reader needs to open it (always the first entry in the tar)
  - the RocksDB data and manifest at the archive root (CURRENT, MANIFEST-*, *.sst, OPTIONS-*)
  - transaction_logs/ — the transaction log snapshot
${
	blobs
		? `  - blobs/ — the database's file-backed blobs (see blobs/README.md for the layout and the
    root-index mapping)`
		: `  - no blobs/ — this archive was created with exclude_blobs, so it carries engine data only`
}

## Restoring

Restore it with Harper running or stopped:

    harper restore_backup database=${databaseName} file=<this archive>${blobs ? '' : ' allow_engine_only=true'}
${
	blobs
		? ''
		: `
With allow_engine_only, the database's blob files on the instance are kept, and each restored record
reads the blob file that is there now; add accept_unverified_blobs=true if some are missing.
`
}
By hand instead, stop Harper and lay the files back down in two places:
  1. The RocksDB files — everything except blobs/ and ${ARCHIVE_MANIFEST_ENTRY} — go into the
     database's directory (typically <rootPath>/database/${databaseName}).
  2. Each blobs/<rootIndex>/ tree goes into the matching blob root — the index maps to
     storage.blobPaths[n], or <rootPath>/blobs/${databaseName} when blobPaths is not configured
     (see blobs/README.md). Then start Harper.

For a server-managed, in-place restore instead, use the managed backup workflow (create_backup /
restore_backup): https://docs.harper.fast/reference/v5/operations-api/operations
`;
}

// --- offline CLI paths (server stopped) ---

/**
 * Offline create: open the RocksDatabase directly, run an ordinary incremental directory backup
 * into the configured backup root, and close. RocksDB is single-writer, so this collides on the
 * database lock if the server is running — callers guard on the server being stopped.
 */
export async function createBackupOffline(databaseName: string, excludeBlobs = false) {
	validateDatabaseName(databaseName);
	const databaseDir = resolveDatabasePath(databaseName);
	if (!existsSync(join(databaseDir, 'CURRENT'))) {
		throw new BackupNotFoundError(`No RocksDB database found at ${databaseDir}`);
	}
	// A claimed restore publishes no marker until it purges, so its held lock counts as active too.
	const marked = checkRestoreState(databaseDir);
	const restoreState = marked === 'clear' && restoreLockHeldExclusively(databaseDir) ? 'in-progress' : marked;
	if (restoreState !== 'clear') {
		throw new BackupInProgressError(
			`Database '${databaseName}' has an ${restoreState === 'in-progress' || restoreState === 'pending' ? 'active' : 'incomplete'} restore; ${restoreState === 'pending' ? 'finish or cancel it' : 'rerun restore_backup'} before backing up`
		);
	}
	const backupDir = backupDirForDatabase(databaseName);
	const backupId = await backupDatabaseDirectory(databaseName, databaseDir, backupDir, !excludeBlobs);
	await writeBackupReadme(backupDir, databaseName);
	return {
		database: databaseName,
		backup_id: backupId,
		blobs: !excludeBlobs,
		...(await describeBackup(backupDir, backupId)),
	};
}

/** Open a closed database directory, back it up into `backupDir` under the management lock, and close it. */
async function backupDatabaseDirectory(
	databaseName: string,
	databaseDir: string,
	backupDir: string,
	blobs: boolean,
	preRestoreFor?: string
): Promise<number> {
	const database = RocksDatabase.open(databaseDir);
	try {
		return await withBackupRepositoryLock(
			backupDir,
			databaseName,
			async () => {
				let id;
				try {
					id = await database.backup(backupDir, { transactionLogs: true });
				} catch (error) {
					throw mapLockedError(error, databaseName);
				}
				await finalizeBackup(backupDir, id, databaseName, blobs, preRestoreFor);
				return id;
			},
			true
		);
	} finally {
		database.close();
	}
}

/**
 * The rollback copy a restart restore takes of the generation it is about to replace. Every other
 * backup of a database a restore reserves is refused (createBackupOffline); this is the one taken
 * through the reservation, and only for the operation whose `pending` receipt holds it.
 */
export async function createPreRestoreBackup(
	databaseName: string,
	databaseDir: string,
	backupDir: string,
	operationId: string
): Promise<number> {
	const read = readRestoreReceipt(databaseDir);
	if (read.kind !== 'valid' || read.receipt.operation_id !== operationId || read.receipt.state !== 'pending') {
		throw new BackupInProgressError(
			`Database '${databaseName}' is not reserved by restore ${operationId}; its pre-restore backup was not taken`
		);
	}
	if (!existsSync(join(databaseDir, 'CURRENT'))) {
		throw new BackupNotFoundError(`No RocksDB database found at ${databaseDir}`);
	}
	return backupDatabaseDirectory(databaseName, databaseDir, backupDir, true, operationId);
}

/**
 * Offline restore (required for the `system` database; works for any database). Runs the same
 * lock + marker protocol as the online operation so a crashed CLI restore is detected at next
 * server start. `targetDatabase` restores into a different database directory (non-destructive
 * for the source database); the server picks it up on next start via normal engine detection.
 */
export async function restoreBackupOffline(
	databaseName: string,
	requestedBackupId?: number,
	targetDatabase?: string,
	allowEngineOnlyOption?: boolean,
	acceptIncompatibleOption?: boolean,
	immutableSourceOption?: boolean,
	acceptUnverifiedBlobsOption?: boolean
) {
	// Validated the same way the online path validates them, so a malformed opt-in is refused rather
	// than silently read as "no". The CLI JSON-parses `key=value`, so a typo arrives here as a string.
	const allowEngineOnly = requireBooleanOption(allowEngineOnlyOption, 'allow_engine_only');
	const acceptIncompatible = requireBooleanOption(acceptIncompatibleOption, 'accept_incompatible_backup');
	const immutableSource = requireBooleanOption(immutableSourceOption, 'immutable_source');
	const acceptUnverifiedBlobs = requireBooleanOption(acceptUnverifiedBlobsOption, 'accept_unverified_blobs');
	validateDatabaseName(databaseName);
	if (targetDatabase !== undefined) validateDatabaseName(targetDatabase);
	const target = targetDatabase ?? databaseName;
	return publishRestore({
		route: 'offline',
		sourceDatabase: databaseName,
		targetDatabase: target,
		inPlace: target === databaseName,
		backupDir: backupDirForDatabase(databaseName),
		databaseDir: resolveDatabasePath(target),
		blobRoots: getBlobPathsForDatabaseName(target),
		requestedBackupId,
		allowEngineOnly,
		acceptIncompatible,
		acceptUnverifiedBlobs,
		immutableSource,
		// a restore of system replaces the node list itself, so only configured routes can refuse it
		checkPeers: target === 'system' ? 'routes' : true,
		probeEngineLock: true,
	});
}

/**
 * `cancel=true` with Harper stopped, the one part of the restart route that needs no server: starting
 * Harper would run the restore before an online cancel could reach it.
 */
export async function cancelRestartRestoreOffline(request: any) {
	const { databaseName, cancel } = readRestoreRequest(request, { offline: true });
	if (!cancel) throw new ClientError(`'cancel' must be true`);
	const databaseDir = resolveDatabasePath(databaseName);
	const { assertRestartRestoreActionable, cancelRestartRestore } = await import('./restoreIntent.ts');
	assertRestartRestoreActionable(databaseName, databaseDir, 'cancel');
	return cancelRestartRestore(databaseName, databaseDir, { offline: true });
}

/** Where each restore path calls this, and why, is in dataLayer/DESIGN.md (harper#2965). */
export async function assertBackupReadable(
	backupDir: string,
	backupId: number,
	manifest: BackupManifest,
	sourceDatabaseName: string,
	databaseName: string,
	resumesInterruptedRestore: () => boolean
): Promise<void> {
	try {
		await verifyBackupFiles(backupDir, backupId, manifest, sourceDatabaseName, true, true);
	} catch (error: any) {
		let interrupted = false;
		try {
			interrupted = resumesInterruptedRestore();
		} catch {
			// the verification failure is the diagnosis; an unreadable marker must not replace it
		}
		const destination = interrupted
			? `database '${databaseName}' still holds an earlier restore that did not finish and stays unloadable until a restore succeeds; restore a backup that verifies`
			: `this restore did not modify database '${databaseName}'`;
		const message = `Backup ${backupId} failed verification, so ${destination}: ${error instanceof Error ? error.message : String(error)}`;
		const refusal = error instanceof ClientError ? new ClientError(message, error.statusCode) : new Error(message);
		throw Object.assign(refusal, { cause: error });
	}
}

export async function verifyBackupFiles(
	backupDir: string,
	backupId: number,
	manifest: BackupManifest,
	databaseName: string,
	verifyWithChecksum: boolean,
	verifyTables = false
): Promise<void> {
	if (manifest.blobs && !existsSync(blobSnapshotDir(backupDir, backupId))) {
		throw new ClientError(
			`Backup ${backupId} of database '${databaseName}' declares captured blobs but its blob snapshot is missing (corrupt backup)`
		);
	}
	await backups.verify(backupDir, backupId, { verifyWithChecksum, verifyTables });
}

function lmdbSiblingPresent(databaseDir: string): boolean {
	const path = `${resolve(databaseDir)}.mdb`;
	try {
		return pathPresent(path);
	} catch (error: any) {
		if (error?.code !== 'ENAMETOOLONG') throw error;
		// the directory's name can fit the filesystem's limit when no entry can have it with .mdb appended;
		// an entry that does exist is a link whose target's name is too long
		try {
			lstatSync(path);
		} catch {
			return false;
		}
		throw error;
	}
}

export function assertRestoreTargetNotLmdb(databaseDir: string, databaseName: string): void {
	if (lmdbSiblingPresent(databaseDir)) {
		const earlier = readRestoreReceipt(databaseDir);
		// the blob directories now hold the applied restore's blobs, so moving them would strand its records
		if (earlier.kind === 'valid' && earlier.receipt.state === 'committed') {
			throw new ClientError(
				`Cannot claim database '${databaseName}': an LMDB database exists beside a restore of it that was applied but not published. Stop Harper if it is running and move only the LMDB .mdb file to a safe location, leaving the blob directories, which the applied restore uses; the next start publishes that restore`,
				409
			);
		}
		// an unreadable record may be an applied restore's, so nothing here may tell the operator to move the blobs
		if (earlier.kind === 'unreadable') {
			throw new ClientError(
				`Cannot claim database '${databaseName}': an LMDB database exists beside it, and its restore record cannot be read (${earlier.reason}), so an earlier restore may already own the blob directories. Stop Harper if it is running and move only the LMDB .mdb file to a safe location, leaving the blob directories in place. If a restore already replaced them, the LMDB store's blobs can only come from a backup of that store`,
				409
			);
		}
		throw new ClientError(
			`Cannot claim database '${databaseName}': an LMDB database already exists; choose a different target, or stop Harper if it is running and move the conflicting LMDB store, with this database's blob directories, to a safe location before retrying. cancel=true withdraws a restart restore if one exists; after replacement has begun, the database stays blocked`,
			409
		);
	}
}

/**
 * Refuse to claim an existing, non-empty restore target unless it is debris of this repository's own
 * interrupted restore: that exemption is what keeps a rerun from wedging for good, since a drop
 * refuses a marked directory too and the marker keeps the pin live. A marker that records its source
 * proves ownership only by matching this repository; one written before sources were recorded falls
 * back to this repository's pin on the target. A restore record naming this repository proves it too:
 * only an admitted claim writes one. Restoring a database in place is not a claim on someone else's
 * directory. The target is empty only if everything the restore would replace is: its directory, and
 * `blobRoots` when the backup restores blobs.
 */
export function assertTargetClaimable(
	target: { databaseDir: string; databaseName: string; inPlace: boolean; blobRoots: string[] },
	backupDir: string,
	preexisting: boolean
): void {
	assertRestoreTargetNotLmdb(target.databaseDir, target.databaseName);
	if (target.inPlace) return;
	if (preexisting) {
		const markerSource = readRestoringMarkerSource(target.databaseDir);
		const recorded = readRestoreReceipt(target.databaseDir);
		const ours =
			markerSource === undefined
				? readBackupPins(backupDir).some(
						(pin) => pin.database_path && resolve(pin.database_path) === resolve(target.databaseDir)
					)
				: markerSource === restoreSourceId(backupDir) ||
					(recorded.kind === 'valid' && resolve(recorded.receipt.backup_dir) === resolve(backupDir));
		if (ours) return;
	}
	const occupied = [target.databaseDir, ...target.blobRoots].find((path) => !isMissingOrEmptyDir(path));
	if (occupied === undefined) return;
	throw new ClientError(
		`target_database '${target.databaseName}' already exists at ${occupied}; restoring into it would destroy it — choose a new name, or restore in place by omitting target_database`
	);
}

function isMissingOrEmptyDir(path: string): boolean {
	let dir: Dir;
	try {
		dir = opendirSync(path);
	} catch (error) {
		if (error.code === 'ENOENT') return true;
		if (error.code === 'ENOTDIR') return false;
		throw error;
	}
	try {
		return dir.readSync() === null;
	} finally {
		dir.closeSync();
	}
}

// --- directory-only management implementations ---
// What the CLI runs when the local server is stopped, and what the online operations delegate to
// once their engine gate has passed. One implementation, so the two paths cannot drift, and so a
// repository whose database is absent or blocked by a restore stays manageable.

export async function listBackupsOffline(databaseName: string) {
	validateDatabaseName(databaseName);
	// map to the same snake_case response shape as the online list_backups operation
	return (await listCompleteBackups(backupDirForDatabase(databaseName))).map((backup) =>
		toBackupResponse(backup, backup.blobs)
	);
}

export async function verifyBackupOffline(
	databaseName: string,
	backupId: number,
	verifyChecksum?: boolean,
	{ inChild = false }: { inChild?: boolean } = {}
) {
	validateDatabaseName(databaseName);
	const verifyWithChecksum = requireBooleanOption(verifyChecksum, 'verify_checksum');
	const backupDir = backupDirForDatabase(databaseName);
	await findBackup(backupDir, backupId, databaseName);
	const manifest = await requireBackupComplete(backupDir, backupId, databaseName);
	if (inChild) {
		// inside a running server the native verifier reads untrusted files, so an abort costs the child
		await runRestoreChild('verify', {
			backupDir,
			backupId,
			manifest,
			databaseName,
			verifyWithChecksum,
			verifyTables: true,
		});
	} else {
		await verifyBackupFiles(backupDir, backupId, manifest, databaseName, verifyWithChecksum, true);
	}
	return { database: databaseName, backup_id: backupId, ok: true, blobs: manifest.blobs };
}

export async function deleteBackupOffline(databaseName: string, backupId: number) {
	validateDatabaseName(databaseName);
	requireBackupId(backupId);
	const backupDir = requireBackupRepositoryDirectory(databaseName);
	return withBackupRepositoryLock(backupDir, databaseName, async () => {
		await findBackup(backupDir, backupId, databaseName);
		assertBackupsUnpinned(backupDir, [backupId], databaseName);
		let engineSucceeded = false;
		try {
			await backups.delete(backupDir, backupId);
			engineSucceeded = true;
		} catch (error) {
			throw mapLockedError(error, databaseName);
		} finally {
			// The engine's delete leaves the Harper-managed blob snapshot + manifest behind, and it can
			// fail after removing engine files — so reconcile against what survives rather than assuming
			// this id was the only thing that changed.
			// Preserve a primary engine error, but never report success when cleanup failed.
			await reconcileHarperManagedBackupFiles(backupDir).catch((error) => {
				if (engineSucceeded) throw error;
				logger.warn(`Could not reconcile Harper-managed backup files in ${backupDir}`, error);
			});
		}
		return { ok: true };
	});
}

export async function purgeBackupsOffline(databaseName: string, keepCount: number) {
	validateDatabaseName(databaseName);
	if (!Number.isSafeInteger(keepCount) || keepCount < 0) {
		throw new ClientError(`'keep_count' must be a non-negative integer`);
	}
	const backupDir = requireBackupRepositoryDirectory(databaseName);
	return withBackupRepositoryLock(backupDir, databaseName, async () => {
		const before = await listBackupsInDir(backupDir);
		if (before.length === 0) {
			throw new BackupNotFoundError(`No backups found for database '${databaseName}'`);
		}
		// Every Harper writer is excluded by this lock, so `before` is exactly what the binding will
		// see, and `purge` keeps the newest `keepCount` by id — so the ids it will remove can be named
		// here and checked against the claims before it runs. One bulk call then does the removal.
		// Sorted rather than sliced off the listing as returned: this set gates claim protection, so it
		// does not rest on the documented list order holding, matching resolveCompleteBackup below.
		const removing = [...before]
			.sort((first, second) => first.backupId - second.backupId)
			.slice(0, Math.max(0, before.length - keepCount))
			.map((backup) => backup.backupId);
		assertBackupsUnpinned(backupDir, removing, databaseName);
		let engineSucceeded = false;
		try {
			await backups.purge(backupDir, keepCount);
			engineSucceeded = true;
		} catch (error) {
			throw mapLockedError(error, databaseName);
		} finally {
			// Reconciled from what actually survives, in a finally: a purge that failed partway through
			// still removed engine backups, and their blob snapshots would otherwise be orphaned on disk
			// — invisible to list_backups and still charged to the tenant's quota.
			// Preserve a primary engine error, but never report success when cleanup failed.
			await reconcileHarperManagedBackupFiles(backupDir).catch((error) => {
				if (engineSucceeded) throw error;
				logger.warn(`Could not reconcile Harper-managed backup files in ${backupDir}`, error);
			});
		}
		// Counted from what actually survives rather than from `removing`: no create can land inside
		// this lock, so the difference is exactly what the purge removed.
		const remaining = (await listBackupsInDir(backupDir)).length;
		return { deleted: before.length - remaining, remaining };
	});
}
