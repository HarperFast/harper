'use strict';

import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { tryFileLock, fileLockRelease } from '@harperfast/rocksdb-js';
import {
	RESTORE_RECEIPT_SUFFIX,
	readRestoreReceipt,
	readRestoreReceiptFile,
	receiptBlocksDiscovery,
} from './restoreReceipt.ts';
import { fsyncDirectory, pathPresent, writeFileDurably } from '../utility/durableFile.ts';
import { ClientError } from '../utility/errors/hdbError.ts';
import logger from '../utility/logging/harper_logger.ts';

/**
 * Restore lock + marker protocol for RocksDB database restores (online operation and offline CLI),
 * and the shared per-database exclusion used by `dropDatabase` so a drop and a restore can never
 * mutate the same directory concurrently.
 *
 * Restore metadata lives in an isolated `` `restore` `` directory *beside* the database directory
 * (never inside it, since a restore purges the destination). Each database's two files are keyed by
 * a hash of the database directory name rather than being suffixed onto the name itself. That keeps
 * them out of the database-name namespace — a legal database literally named `orders.restoring`
 * would otherwise be mistaken for the restore marker of `orders`, and a 250-character name plus a
 * `.restore.lock` suffix would exceed the 255-byte `NAME_MAX` on most filesystems. The directory
 * name deliberately contains a backtick: `schemaRegex` (the database-name validator) forbids only
 * `/` and `` ` `` among filesystem-legal characters, so no legal database can ever occupy this path
 * — including a database literally named `.restore` (which *is* a legal name, so a plain `.restore`
 * directory would collide with it and land the markers inside the live database). The directory is
 * not itself a RocksDB/LMDB database (no `CURRENT`/`MANIFEST-`/`.mdb`), so the startup scan ignores
 * it, and no user can create a database that resolves to it.
 *
 * - `<meta-dir>/<key>.lock` — an OS-level exclusive file lock (via rocksdb-js `tryFileLock`),
 *   effective across processes, containers, and worker threads, auto-released on process exit.
 *   Only *held-ness* is meaningful; the file itself persists after release (harmless). Held
 *   exclusively for the duration of a restore, and by `dropDatabase` so the two serialize on the
 *   same primitive; held *shared* by every database open (`withRestoreExclusion`), so a conflict
 *   means one of the three and the lock cannot say which.
 *   Known limitation: the lock is owned by the process, so if the restore job's worker *thread*
 *   dies without the process exiting, the lock stays held (restores 409) until Harper restarts.
 * - `<meta-dir>/<key>.restoring` — the completion marker. Published (temp → fsync → rename → parent
 *   fsync) under the lock, immediately before the destructive restore begins (`markRestoreDestructive`);
 *   deleted only after the restore completes successfully, while still holding the lock. Its
 *   *existence* means "a restore began destroying this directory and has not finished successfully".
 *   Before it, a claimed restore is held off every open by the lock alone, so a crash while claimed
 *   (verifying, closing) leaves nothing that blocks the intact database once the lock is released. Its first line records the database
 *   directory name as a fallback so the startup scan can map a marker whose database directory is
 *   missing without decoding the hashed key. A third line, `source <id>`, records which backup
 *   repository the restore reads (`restoreSourceId`) so a rerun can prove the debris is its own;
 *   markers written before that line existed have none.
 *
 *   The rename is what makes the marker trustworthy: the marker path only ever holds the previous
 *   content or the complete new content, so a torn write can never replace a valid marker with one
 *   the scan reads as empty (and therefore honors as no block). An intact marker is also never
 *   rewritten at all — see `beginRestore`.
 * - `<meta-dir>/<key>.dropping` — durable database-drop intent for one physical root. Every root in
 *   a logical database receives its marker before any root is destroyed. Startup scans block marked
 *   roots, and retrying the same drop removes remaining roots and the blob directories recorded for
 *   their physical store identities before clearing the markers. The recorded identity is covered by
 *   a digest, so damaged marker content fails closed instead of redirecting blob deletion.
 */

// The backtick makes this an illegal database name (schemaRegex rejects `/` and backtick only), so
// it can never collide with a real database directory — see the module header.
export const RESTORE_META_DIR = '`restore`';
export const RESTORE_LOCK_SUFFIX = '.lock';
export const RESTORING_MARKER_SUFFIX = '.restoring';
export const DROPPING_MARKER_SUFFIX = '.dropping';
// Deliberately not a `.restoring` suffix: `scanBlockedRestores` selects markers by that suffix, and
// a half-written temp must never be mistaken for one.
const MARKER_TEMP_SUFFIX = '.tmp';

/**
 * Directory holding the restore metadata for a database — the reserved `` `restore` `` sibling of
 * the database directory (see the module header for why the name contains a backtick). Shared by
 * every database under the same parent, so a single readdir surfaces all pending restores during
 * the startup scan.
 */
export function restoreMetaDir(dbPath: string): string {
	return join(dirname(dbPath), RESTORE_META_DIR);
}

/**
 * Filesystem-safe, length-bounded key for a database's restore metadata files. Hashing the
 * database directory name (not the full path, so it is stable regardless of where the databases
 * root lives) keeps the metadata filenames short and collision-free while staying independent of
 * the database-name namespace. Database directory names are unique within a databases root, so
 * their hashes are too.
 */
export function restoreMetaKey(dbPath: string): string {
	return createHash('sha256').update(basename(dbPath)).digest('hex').slice(0, 32);
}

/** A restore metadata file of this database, keyed the way its lock and marker are. */
export function restoreMetaFilePath(dbPath: string, suffix: string): string {
	return join(restoreMetaDir(dbPath), restoreMetaKey(dbPath) + suffix);
}

export function restoreLockPath(dbPath: string): string {
	return join(restoreMetaDir(dbPath), restoreMetaKey(dbPath) + RESTORE_LOCK_SUFFIX);
}

export function restoringMarkerPath(dbPath: string): string {
	return join(restoreMetaDir(dbPath), restoreMetaKey(dbPath) + RESTORING_MARKER_SUFFIX);
}

export function droppingMarkerPath(dbPath: string): string {
	return join(restoreMetaDir(dbPath), restoreMetaKey(dbPath) + DROPPING_MARKER_SUFFIX);
}

/** `pending`: no marker yet, but a restore receipt that has not committed reserves the database. */
export type RestoreState = 'in-progress' | 'incomplete' | 'pending' | 'clear';
/** The states that mean "do not load" — what `withRestoreExclusion` reports to its caller. */
export type BlockedRestoreState = Exclude<RestoreState, 'clear'>;

/**
 * Cheaper than `checkRestoreState`, and safe to call while *this* thread holds the restore lock,
 * where `checkRestoreState` would report 'in-progress' rather than "a leftover marker is present".
 */
export function restoreMarkerPresent(dbPath: string): boolean {
	return pathPresent(restoringMarkerPath(dbPath));
}

export function databaseDropMarkerPresent(dbPath: string): boolean {
	return pathPresent(droppingMarkerPath(dbPath));
}

/** The lock and (optional) marker held by a begin/acquire call, threaded back to complete/abandon. */
export type RestoreLock = {
	/** rocksdb-js file-lock token; non-zero. */
	token: number;
	/** The database directory this lock guards. */
	dbPath: string;
	/** `restoreSourceId` of the repository this restore reads; recorded on the marker it publishes. */
	source?: string;
	/**
	 * True when a `.restoring` marker already existed at `beginRestore` time — i.e. this restore is a
	 * recovery attempt over a possibly half-purged directory. A pre-existing marker must never be
	 * cleared by a *failed* recovery attempt, or the directory could be reloaded as healthy while
	 * still partial. Set by `claimRestore` and by a restart attempt (`runRestartAttempt`); false as a bare
	 * `acquireRestoreLock` returns it.
	 */
	preexisting: boolean;
};

/**
 * Determine the restore state of a database directory. Used by startup database detection and
 * the open-database guards:
 * - 'in-progress': marker present and the restore lock is held (a restore is running in some
 *   process) — do not load.
 * - 'incomplete': marker present but the lock is free (crashed mid-restore; the directory may
 *   be partial garbage) — do not load; rerun the restore.
 * - 'clear': no marker — load normally (a stale, unheld lock file alone is fine).
 *
 * The marker is checked FIRST and the lock is only probed when the marker exists, so a rescan does
 * no lock work for the (persistent) lock file of a long-ago-restored database. Marker-first is
 * safe: the marker is published (and fsynced) before any destructive step, so a database without a
 * marker has nothing to protect yet — and a claimed restore that has not reached that step still
 * holds the lock exclusively, which every open (`withRestoreExclusion`) contends with.
 */
export function checkRestoreState(dbPath: string): RestoreState {
	if (!pathPresent(restoringMarkerPath(dbPath))) return receiptReservesDatabase(dbPath) ? 'pending' : 'clear';
	return restoreLockHeldExclusively(dbPath) ? 'in-progress' : 'incomplete';
}

/** A receipt that is not committed — or cannot be read — reserves its database just as a marker does. */
function receiptReservesDatabase(dbPath: string): boolean {
	return receiptBlocksDiscovery(readRestoreReceipt(dbPath));
}

/** Whether a restore or a drop holds this database's lock, which a marker-less claim is held by alone. */
export function restoreLockHeldExclusively(dbPath: string): boolean {
	const lockPath = restoreLockPath(dbPath);
	if (!pathPresent(lockPath)) return false;
	// Shared, so it coexists with every other reader. An exclusive probe answers "is a restore
	// holding this?" by conflicting with all of them, reading a healthy database as held.
	const token = tryFileLock(lockPath, true);
	if (token === 0) return true;
	fileLockRelease(token);
	return false;
}

/** Codes a databases root Harper cannot write to produces; anything else is not a root to degrade for. */
const UNWRITABLE_ROOT_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);
/** The strerror text behind those codes, for the binding's untyped throw (see `isUnwritableRootError`). */
const UNWRITABLE_ROOT_MESSAGE = /open failed: (Permission denied|Operation not permitted|Read-only file system)/;
const unwritableRootsWarned = new Set<string>();

/**
 * Whether taking the lock failed because the root cannot be written, as opposed to a transient or
 * unrelated failure. `mkdirSync` reports an errno; `tryFileLock` throws a plain `Error` with none
 * (the same untyped-native-error gap `isRocksDbLockError` works around in `rocksdbBackup.ts`), so
 * its message is the only signal available. Matched conservatively and deliberately *not* widened to
 * every throw: degrading on a transient EMFILE would open a database with no exclusion at all.
 */
export function isUnwritableRootError(error: any): boolean {
	if (UNWRITABLE_ROOT_CODES.has(error?.code)) return true;
	return UNWRITABLE_ROOT_MESSAGE.test(typeof error?.message === 'string' ? error.message : '');
}

/** One line per root, not per database: a read-only root would otherwise log on every rescan. */
function warnOnceUnwritableRoot(dbPath: string, error: any): void {
	const metaDir = restoreMetaDir(dbPath);
	if (unwritableRootsWarned.has(metaDir)) return;
	unwritableRootsWarned.add(metaDir);
	logger.warn(
		`Cannot take restore locks under ${metaDir} (${error?.code}); databases there load on the restoring marker alone`
	);
}

/**
 * Open a database under the restore lock, held in shared mode across the marker check and the open
 * itself.
 *
 * The marker on its own is a check, not an exclusion: a caller could read "not blocked", be
 * descheduled, and open the directory after a restore had claimed and begun purging it. Holding the
 * lock shared closes that window from the reader's side — a restore's exclusive acquire cannot
 * succeed while any opener holds it, and no opener can start while a restore holds it — and readers
 * never exclude each other.
 *
 * `blocked` is called when a marker is present ('incomplete') and when the lock is held exclusively
 * ('in-progress'), so each caller can decide between throwing (an on-demand open) and skipping (the
 * startup scan).
 */
export function withRestoreExclusion<T>(dbPath: string, open: () => T, blocked: (state: BlockedRestoreState) => T): T {
	let token = 0;
	try {
		const metaDir = restoreMetaDir(dbPath);
		if (!existsSync(metaDir)) mkdirSync(metaDir, { recursive: true });
		token = tryFileLock(restoreLockPath(dbPath), true);
	} catch (error: any) {
		// A databases root Harper cannot write to is not a reason to refuse to load anything from it, so
		// the exclusion degrades to the marker check alone, which needs only a read. Anything else
		// propagates: silently opening with no exclusion is the window this guard exists to close.
		if (!isUnwritableRootError(error)) throw error;
		warnOnceUnwritableRoot(dbPath, error);
		if (pathPresent(restoringMarkerPath(dbPath))) return blocked('incomplete');
		return receiptReservesDatabase(dbPath) ? blocked('pending') : open();
	}
	// tryFileLock throws on an open failure and returns 0 only on contention, so a zero token means
	// an exclusive holder — a restore or a drop — and nothing else.
	if (token === 0) return blocked('in-progress');
	try {
		if (pathPresent(restoringMarkerPath(dbPath))) return blocked('incomplete');
		if (receiptReservesDatabase(dbPath)) return blocked('pending');
		return open();
	} finally {
		fileLockRelease(token);
	}
}

/**
 * Take the per-database restore lock without writing a marker. Restore and drop build their durable
 * protocols on this shared exclusion primitive. Throws (statusCode 409) if the lock is already held.
 */
export function acquireRestoreLock(dbPath: string): RestoreLock {
	const metaDir = restoreMetaDir(dbPath);
	const createMetaDir = !existsSync(metaDir);
	mkdirSync(metaDir, { recursive: true });
	if (createMetaDir) fsyncDirectory(dirname(metaDir));
	const token = tryFileLock(restoreLockPath(dbPath));
	if (token !== 0) assertNoRestoreChild(dbPath, token);
	if (token === 0) {
		// flock reports contention, not who holds it, and every open holds this shared for its duration
		// — so naming a restore here would send the operator hunting one that need not exist.
		const error: any = new Error(
			`Cannot claim the database at ${dbPath}: a restore, a drop, or a database open holds its lock; retry once that finishes`
		);
		error.statusCode = 409;
		throw error;
	}
	return { token, dbPath, preexisting: false };
}

const RESTORE_CHILD_LOCK_SUFFIX = '.child.lock';

/**
 * A restore child takes this lock for its whole life, and the OS drops it only when the child is gone.
 * Its parent's exclusive restore lock does not outlive the parent, so a claim checks this too: a
 * child that outlived a dead parent must never find its target purged or claimed under its handles.
 */
export function restoreChildLockPath(dbPath: string): string {
	return restoreMetaFilePath(dbPath, RESTORE_CHILD_LOCK_SUFFIX);
}

function assertNoRestoreChild(dbPath: string, heldToken: number): void {
	const childLockPath = restoreChildLockPath(dbPath);
	let childToken: number;
	try {
		// only a child creates this file, so its absence means none has ever run for this database
		if (!pathPresent(childLockPath)) return;
		childToken = tryFileLock(childLockPath);
	} catch (error) {
		fileLockRelease(heldToken);
		throw error;
	}
	if (childToken !== 0) {
		fileLockRelease(childToken);
		return;
	}
	fileLockRelease(heldToken);
	const error: any = new Error(
		`Cannot claim the database at ${dbPath}: a restore process for it is still running; retry once it exits`
	);
	error.statusCode = 409;
	throw error;
}

/**
 * Release a lock taken by `acquireRestoreLock` (no marker to remove).
 */
export function releaseRestoreLock(lock: RestoreLock): void {
	fileLockRelease(lock.token);
}

/**
 * Whether a marker on disk still blocks the database it belongs to. `scanBlockedRestores` maps a
 * marker to a database by its first line, so the line has to be the whole name: a torn write that
 * left a prefix of it ("ord" for "orders") is non-empty and reads as valid, but blocks a database
 * that does not exist while the real one loads.
 */
function markerIsIntact(markerPath: string, dbPath: string): boolean {
	try {
		return readFileSync(markerPath, 'utf8').split('\n', 1)[0] === basename(dbPath);
	} catch {
		return false;
	}
}

/**
 * Publish a restore or drop marker atomically. The caller must already hold the restore lock, which is
 * what makes the fixed temp name safe: only one writer per database can exist at a time, so a temp
 * left by an earlier crash is this database's own debris and is simply overwritten.
 */
function publishMarker(dbPath: string, markerPath: string, content: string): void {
	writeFileDurably(markerPath, content, restoreMetaKey(dbPath) + MARKER_TEMP_SUFFIX);
}

const MARKER_SOURCE_PREFIX = 'source ';

/** A path-free identity for a backup repository: markers are readable by anyone with the data dir. */
export function restoreSourceId(backupDir: string): string {
	return createHash('sha256').update(resolve(backupDir)).digest('hex');
}

function publishRestoringMarker(dbPath: string, source: string | undefined): void {
	publishMarker(
		dbPath,
		restoringMarkerPath(dbPath),
		`${basename(dbPath)}\nrestore started ${new Date().toISOString()}\n` +
			(source ? `${MARKER_SOURCE_PREFIX}${source}\n` : '')
	);
}

/**
 * The source recorded on an intact restoring marker, or undefined when there is no marker, it is not
 * intact, or it predates source recording. A third line that is not a source line is returned as-is,
 * so it matches no repository instead of reading as a legacy marker.
 */
export function readRestoringMarkerSource(dbPath: string): string | undefined {
	let lines: string[];
	try {
		lines = readFileSync(restoringMarkerPath(dbPath), 'utf8').split('\n', 3);
	} catch {
		return undefined;
	}
	if (lines[0] !== basename(dbPath) || !lines[2]) return undefined;
	return lines[2].startsWith(MARKER_SOURCE_PREFIX) ? lines[2].slice(MARKER_SOURCE_PREFIX.length) : lines[2];
}

/** A drop that has begun owns the directory until it finishes. */
export function incompleteDropRefusal(databaseName: string): ClientError {
	return new ClientError(`Database '${databaseName}' has an incomplete drop; retry drop_database first`, 409);
}

/**
 * Acquire the per-database restore lock without publishing a marker for a fresh claim; publish it
 * with `markRestoreDestructive` immediately before the first destructive step. Returns the lock
 * (with `preexisting` set when a marker was already present, so a failed recovery attempt knows not
 * to clear it). Throws (statusCode 409) if another restore already holds the lock.
 * `beforePublishMarker` runs synchronously under the lock, after admission, so a caller can durably
 * claim its source before a crash can leave a restoring marker behind. It receives `preexisting` —
 * the marker reading taken under this lock — so a caller can tell an interrupted restore of this
 * same target from a directory that was never ours. `sourceDir` is the backup repository being
 * restored from; the marker this claim publishes records its `restoreSourceId`.
 *
 * An intact marker is left exactly as it is. A recovery attempt runs over a directory an earlier
 * restore may have half-purged, so the marker it finds is the only thing keeping that directory
 * from loading as healthy; rewriting it buys nothing (the content it would write is the content
 * already there) and risks everything.
 */
export function claimRestore(
	dbPath: string,
	beforePublishMarker?: (preexisting: boolean, lock: RestoreLock) => void,
	sourceDir?: string,
	databaseName: string = dbPath
): RestoreLock {
	const markerPath = restoringMarkerPath(dbPath);
	const lock = acquireRestoreLock(dbPath);
	if (sourceDir !== undefined) lock.source = restoreSourceId(sourceDir);
	// Sampled while holding the lock, not before it: a restore that waited out an earlier one would
	// otherwise carry the earlier run's "no marker" reading, and on its own pre-destruction failure
	// clear the marker protecting a directory that run had already half-purged.
	try {
		lock.preexisting = pathPresent(markerPath);
		if (databaseDropMarkerPresent(dbPath)) throw incompleteDropRefusal(databaseName);
		beforePublishMarker?.(lock.preexisting, lock);
		if (lock.preexisting) {
			// A claim the callback admitted owns the target from here on, so a marker naming another
			// repository is re-published with this one: an interruption must leave a marker this restore's
			// rerun can prove is its own.
			if (
				!markerIsIntact(markerPath, dbPath) ||
				(lock.source !== undefined && pathPresent(markerPath) && readRestoringMarkerSource(dbPath) !== lock.source)
			)
				publishRestoringMarker(dbPath, lock.source);
			// An intact marker is kept, but its durability is not assumed: the publisher that wrote it may
			// have been interrupted between the rename and this flush, which would leave the directory
			// entry — the thing the startup scan reads — still only in the page cache.
			else fsyncDirectory(restoreMetaDir(dbPath));
		}
	} catch (error) {
		fileLockRelease(lock.token);
		throw error;
	}
	return lock;
}

/** Publish the marker before the first destructive step of a claimed restore; a no-op over an intact one. */
export function markRestoreDestructive(lock: RestoreLock): void {
	if (!markerIsIntact(restoringMarkerPath(lock.dbPath), lock.dbPath)) publishRestoringMarker(lock.dbPath, lock.source);
}

/** `claimRestore` and `markRestoreDestructive` together, for a caller with nothing to do between them. */
export function beginRestore(
	dbPath: string,
	beforePublishMarker?: (preexisting: boolean) => void,
	sourceDir?: string
): RestoreLock {
	const lock = claimRestore(dbPath, beforePublishMarker, sourceDir);
	try {
		markRestoreDestructive(lock);
	} catch (error) {
		fileLockRelease(lock.token);
		throw error;
	}
	return lock;
}

/**
 * Mark the restore successful: delete the marker (while still holding the lock), then release
 * the lock. A claim that never reached its destructive step has no marker to delete.
 */
export function clearRestoringMarker(lock: RestoreLock): void {
	const markerPath = restoringMarkerPath(lock.dbPath);
	if (!pathPresent(markerPath)) return;
	unlinkSync(markerPath);
	// fsync the metadata directory so the marker's *removal* is durable — symmetric with the
	// creation fsync in beginRestore. Without it, a power loss could resurrect the marker's
	// directory entry and misclassify a fully-restored database as incomplete.
	fsyncDirectory(restoreMetaDir(lock.dbPath));
}

export function completeRestore(lock: RestoreLock): void {
	try {
		clearRestoringMarker(lock);
	} finally {
		fileLockRelease(lock.token);
	}
}

/**
 * Release the lock after a failed restore, leaving the marker in place so the database is
 * detected as an incomplete restore (and not loaded) until a rerun succeeds.
 */
export function abandonRestore(lock: RestoreLock): void {
	fileLockRelease(lock.token);
}

/**
 * Remove a database's restore marker if one is present, then release the lock. Used by
 * `dropDatabase`: a dropped database that carried an incomplete-restore marker should not leave the
 * marker behind to block a future database of the same name. No-op on the marker if none exists.
 */
export function clearRestoreMarker(lock: RestoreLock): void {
	try {
		const markerPath = restoringMarkerPath(lock.dbPath);
		if (existsSync(markerPath)) {
			unlinkSync(markerPath);
			fsyncDirectory(restoreMetaDir(lock.dbPath));
		}
	} finally {
		fileLockRelease(lock.token);
	}
}

export type DatabaseDropLock = RestoreLock & {
	databaseName: string;
	blobDatabaseName: string;
	blobPaths: string[];
};

function validDatabaseDropMarkerField(value: string | undefined): value is string {
	if (!value) return false;
	for (const character of value) {
		const code = character.charCodeAt(0);
		if (code <= 0x1f || code === 0x7f) return false;
	}
	return true;
}

function validBlobDatabaseName(databaseName: string | undefined): databaseName is string {
	return (
		validDatabaseDropMarkerField(databaseName) &&
		databaseName.length <= 250 &&
		databaseName !== '.' &&
		databaseName !== '..' &&
		!databaseName.includes('/') &&
		!databaseName.includes('\\') &&
		!databaseName.includes('`')
	);
}

function encodeBlobPaths(blobPaths: string[]): string {
	return Buffer.from(JSON.stringify(blobPaths)).toString('base64url');
}

function decodeBlobPaths(encoded: string | undefined): string[] | undefined {
	try {
		const blobPaths = JSON.parse(Buffer.from(encoded ?? '', 'base64url').toString());
		if (
			!Array.isArray(blobPaths) ||
			!blobPaths.every((blobPath) => typeof blobPath === 'string' && isAbsolute(blobPath))
		)
			return undefined;
		return blobPaths;
	} catch {
		return undefined;
	}
}

function databaseDropMarkerDigest(
	rootName: string,
	databaseName: string,
	blobDatabaseName: string,
	encodedBlobPaths: string
): string {
	return createHash('sha256')
		.update('database-drop\0')
		.update(rootName)
		.update('\0')
		.update(databaseName)
		.update('\0')
		.update(blobDatabaseName)
		.update('\0')
		.update(encodedBlobPaths)
		.digest('hex');
}

function readDatabaseDropMarker(
	dbPath: string
): { databaseName: string; blobDatabaseName: string; blobPaths: string[] } | undefined {
	try {
		const [rootName, databaseName, blobDatabaseName, encodedBlobPaths, digest] = readFileSync(
			droppingMarkerPath(dbPath),
			'utf8'
		).split('\n', 5);
		const blobPaths = decodeBlobPaths(encodedBlobPaths);
		if (
			rootName !== basename(dbPath) ||
			!validDatabaseDropMarkerField(databaseName) ||
			!validBlobDatabaseName(blobDatabaseName) ||
			!blobPaths ||
			digest !== databaseDropMarkerDigest(rootName, databaseName, blobDatabaseName, encodedBlobPaths)
		)
			return undefined;
		return { databaseName, blobDatabaseName, blobPaths };
	} catch {
		return undefined;
	}
}

export function beginDatabaseDrop(
	dbPath: string,
	databaseName: string,
	blobDatabaseName = databaseName,
	blobPaths: string[] = []
): DatabaseDropLock {
	const rootName = basename(dbPath);
	blobPaths = [...new Set(blobPaths.map((blobPath) => resolve(blobPath)))];
	if (!validDatabaseDropMarkerField(rootName) || !validDatabaseDropMarkerField(databaseName)) {
		const error: any = new Error(`Database drop marker identity for '${databaseName}' is invalid`);
		error.statusCode = 409;
		throw error;
	}
	if (!validBlobDatabaseName(blobDatabaseName)) {
		const error: any = new Error(`Database drop blob identity for '${databaseName}' is invalid`);
		error.statusCode = 409;
		throw error;
	}
	const markerPath = droppingMarkerPath(dbPath);
	const lock = acquireRestoreLock(dbPath);
	const preexisting = existsSync(markerPath);
	try {
		if (restoreMarkerPresent(dbPath)) {
			const error: any = new Error(
				`Database '${databaseName}' has an incomplete restore; rerun restore_backup before dropping it`
			);
			error.statusCode = 409;
			throw error;
		}
		if (receiptReservesDatabase(dbPath)) {
			const error: any = new Error(
				`Database '${databaseName}' is reserved by a restore that has not finished; finish it (rerun restore_backup) or cancel it (restore_backup cancel=true) before dropping it`
			);
			error.statusCode = 409;
			throw error;
		}
		if (preexisting) {
			const marker = readDatabaseDropMarker(dbPath);
			if (marker?.databaseName !== databaseName) {
				const error: any = new Error(`Database drop marker for '${databaseName}' is invalid at ${markerPath}`);
				error.statusCode = 409;
				throw error;
			}
			blobDatabaseName = marker.blobDatabaseName;
			blobPaths = marker.blobPaths;
			fsyncDirectory(restoreMetaDir(dbPath));
		} else {
			const encodedBlobPaths = encodeBlobPaths(blobPaths);
			publishMarker(
				dbPath,
				markerPath,
				`${rootName}\n${databaseName}\n${blobDatabaseName}\n${encodedBlobPaths}\n${databaseDropMarkerDigest(rootName, databaseName, blobDatabaseName, encodedBlobPaths)}\ndrop started ${new Date().toISOString()}\n`
			);
		}
	} catch (error) {
		fileLockRelease(lock.token);
		throw error;
	}
	return { ...lock, preexisting, databaseName, blobDatabaseName, blobPaths };
}

function removeDatabaseDropMarker(lock: DatabaseDropLock): void {
	const markerPath = droppingMarkerPath(lock.dbPath);
	if (existsSync(markerPath)) {
		unlinkSync(markerPath);
		fsyncDirectory(restoreMetaDir(lock.dbPath));
	}
}

export function completeDatabaseDrop(lock: DatabaseDropLock): void {
	try {
		fsyncDirectory(dirname(lock.dbPath));
		for (const blobPath of lock.blobPaths) {
			const parent = dirname(blobPath);
			if (existsSync(parent)) fsyncDirectory(parent);
		}
		removeDatabaseDropMarker(lock);
	} finally {
		fileLockRelease(lock.token);
	}
}

export function cancelDatabaseDrop(lock: DatabaseDropLock): void {
	try {
		if (!lock.preexisting) removeDatabaseDropMarker(lock);
	} finally {
		fileLockRelease(lock.token);
	}
}

export function abandonDatabaseDrop(lock: DatabaseDropLock): void {
	fileLockRelease(lock.token);
}

export type BlockedDatabaseDrop = {
	rootPath: string;
	databaseName?: string;
	markerPath: string;
};

export function scanBlockedDatabaseDrops(databasesRoot: string): BlockedDatabaseDrop[] {
	const metaDir = join(databasesRoot, RESTORE_META_DIR);
	if (!existsSync(metaDir)) return [];
	const rootsByMarker = new Map(
		readdirSync(databasesRoot, { withFileTypes: true })
			.filter((entry) => entry.name !== RESTORE_META_DIR)
			.map((entry) => [restoreMetaKey(join(databasesRoot, entry.name)) + DROPPING_MARKER_SUFFIX, entry.name])
	);
	const blocked: BlockedDatabaseDrop[] = [];
	for (const entry of readdirSync(metaDir, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(DROPPING_MARKER_SUFFIX)) continue;
		const markerPath = join(metaDir, entry.name);
		let rootName = rootsByMarker.get(entry.name);
		if (!rootName) {
			try {
				const [recordedRootName] = readFileSync(markerPath, 'utf8').split('\n', 1);
				if (validDatabaseDropMarkerField(recordedRootName)) rootName = recordedRootName;
			} catch {
				continue;
			}
		}
		if (!rootName) continue;
		const rootPath = join(databasesRoot, rootName);
		if (droppingMarkerPath(rootPath) !== markerPath) continue;
		blocked.push({ rootPath, databaseName: readDatabaseDropMarker(rootPath)?.databaseName, markerPath });
	}
	return blocked;
}

/**
 * Scan a databases root's reserved `` `restore` `` metadata directory and report every database
 * currently blocked from loading. Existing database entries are mapped to markers by their hashed
 * keys, so corrupt marker contents cannot unblock them; the first line remains the fallback for a
 * marker whose database directory is missing.
 * Returns `[dbName, state]` pairs for markers whose state is `in-progress` or `incomplete`
 * (a `clear` result means the marker was removed concurrently and the database is loadable).
 */
export function scanBlockedRestores(databasesRoot: string): Array<[string, RestoreState]> {
	const metaDir = join(databasesRoot, RESTORE_META_DIR);
	if (!existsSync(metaDir)) return [];
	const databaseNamesByMarker = new Map(
		readdirSync(databasesRoot, { withFileTypes: true })
			.filter((entry) => entry.name !== RESTORE_META_DIR)
			.map((entry) => [restoreMetaKey(join(databasesRoot, entry.name)), entry.name])
	);
	const blocked: Array<[string, RestoreState]> = [];
	const seen = new Set<string>();
	for (const entry of readdirSync(metaDir, { withFileTypes: true })) {
		if (!entry.isFile()) continue;
		if (entry.name.endsWith(RESTORE_RECEIPT_SUFFIX)) {
			// A receipt names its database by path, and may precede the database directory itself.
			const read = readRestoreReceiptFile(join(metaDir, entry.name));
			const dbName =
				read.kind === 'valid'
					? basename(read.receipt.database_path)
					: databaseNamesByMarker.get(entry.name.slice(0, -RESTORE_RECEIPT_SUFFIX.length));
			if (!dbName || seen.has(dbName)) continue;
			const state = checkRestoreState(join(databasesRoot, dbName));
			if (state !== 'clear') {
				seen.add(dbName);
				blocked.push([dbName, state]);
			}
			continue;
		}
		if (!entry.name.endsWith(RESTORING_MARKER_SUFFIX)) continue;
		const markerPath = join(metaDir, entry.name);
		let dbName = databaseNamesByMarker.get(entry.name.slice(0, -RESTORING_MARKER_SUFFIX.length));
		if (!dbName) {
			try {
				dbName = readFileSync(markerPath, 'utf8').split('\n', 1)[0];
			} catch {
				continue; // marker removed concurrently
			}
			if (!dbName || restoringMarkerPath(join(databasesRoot, dbName)) !== markerPath) continue;
		}
		if (seen.has(dbName)) continue;
		const state = checkRestoreState(join(databasesRoot, dbName));
		if (state !== 'clear') {
			seen.add(dbName);
			blocked.push([dbName, state]);
		}
	}
	return blocked;
}
