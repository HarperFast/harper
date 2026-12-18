'use strict';

import {
	accessSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileLockRelease, tryFileLock } from '@harperfast/rocksdb-js';
import { ClientError } from '../utility/errors/hdbError.ts';
import logger from '../utility/logging/harper_logger.ts';
import { restoreLockHeldExclusively, restoreMarkerPresent } from './restoreMarker.ts';
import { readRestoreReceipt } from './restoreReceipt.ts';
import { fsyncDirectory, removeFileDurably, writeFileDurably } from '../utility/durableFile.ts';

/**
 * Harper-level coordination for a backup repository: one exclusive management lock, and pins that
 * keep a backup alive while something is depending on it.
 *
 * rocksdb-js has its own `.backup.lock`, but it only covers the engine files. Harper's blob
 * snapshots and completion manifests live beside them and are written and removed by separate
 * Harper code, so a `purge_backups` can still remove a blob snapshot out from under a
 * `create_backup` that is mid-finalization, or out from under a restore that is reading it
 * (harper#2031). Everything that mutates the *Harper-managed* parts of a repository therefore takes
 * this lock, in this order: management lock first, then any engine call that takes `.backup.lock`.
 *
 * A pin is the other half. A restore selects a backup and then acts on it, and a delete or purge in
 * between would leave it with no source. Pins are installed and checked under the same lock, so "is
 * this id pinned?" cannot be answered stale: a delete could otherwise read "unpinned", pause, and
 * resume after a pin landed.
 *
 * A pin holds no owner or expiry. It names the database directory it is protecting, and it counts
 * only while a restore holds that database's lock or the database still carries a restoring marker —
 * exactly the conditions under which a restore is either running (claimed, or past its marker) or
 * waiting to be rerun, and therefore under which its source must survive. A process killed mid-restore leaves both, and the
 * rerun clears both; a process killed between clearing the marker and releasing the pin leaves a pin
 * that is ignored and swept the next time anything looks. Nothing has to be reaped on a timer, and
 * no pin can outlive what it protects.
 */

const MANAGEMENT_LOCK_FILE = '.management.lock';
const PINS_DIR = 'pins';
const PIN_FILE_SUFFIX = '.json';
/** Filesystem-safe, and short enough to stay well inside NAME_MAX once suffixed. */
const PIN_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

const LOCK_POLL_INTERVAL_MS = 50;
const LOCK_WAIT_TIMEOUT_MS = 30_000;

export function managementLockPath(backupDir: string): string {
	return join(backupDir, MANAGEMENT_LOCK_FILE);
}

export function backupPinsDir(backupDir: string): string {
	return join(backupDir, PINS_DIR);
}

export interface BackupPin {
	pin_id: string;
	backup_id: number;
	reason: string;
	created_at: number;
	/** Directory of the database whose restore this pin protects; the pin counts while it is marked. */
	database_path?: string;
}

/** Codes that mean the repository cannot be written at all, not that this attempt lost a race. */
const REPOSITORY_NOT_WRITABLE = new Set(['EROFS', 'EACCES', 'EPERM']);
const REPOSITORY_NOT_READABLE = new Set(['EACCES', 'EPERM']);
const { R_OK, W_OK, X_OK } = constants;

/**
 * A repository Harper cannot write is refused by name rather than by whatever errno surfaced first.
 * Every managed operation records a lock and, for a restore, a claim inside the repository. Only the
 * operator can waive that for a restore (`immutable_source`): inferring "immutable, so no claim
 * needed" from a failed write would be wrong, because a read-only *view* of a repository another
 * writer can still purge looks identical.
 */
function assertRepositoryWritable(databaseName: string, error: any): never {
	if (!REPOSITORY_NOT_WRITABLE.has(error?.code)) throw error;
	throw new ClientError(
		`Backup repository for database '${databaseName}' is not writable (${error.code}). Harper records a ` +
			`management lock and a claim inside the repository for every backup operation, so it cannot be used ` +
			`read-only. Remount it writable, or copy it to writable storage, and retry. To restore from it as it ` +
			`is, pass immutable_source=true to restore_backup — only if nothing can modify the repository until ` +
			`the restore finishes.`,
		409
	);
}

/**
 * Run `operation` holding the repository's management lock.
 *
 * Waits rather than failing immediately: the operations it serializes are short (a manifest write,
 * a snapshot removal) except for a blob snapshot of a large database, and a `delete_backup` that
 * 409s because an unrelated `create_backup` was finalizing is a worse answer than a brief wait. A
 * holder that dies releases the lock with its process, so the wait cannot outlive a crash.
 */
export async function withBackupRepositoryLock<T>(
	backupDir: string,
	databaseName: string,
	operation: () => Promise<T>,
	createRepository = false
): Promise<T> {
	const lockPath = managementLockPath(backupDir);
	const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
	if (!existsSync(backupDir)) {
		// Only a create may bring a repository into existence. Creating it here for a delete or purge
		// would leave an empty directory behind after the 404, and a later list_backups for that name
		// would answer [] instead of the 404 a typo is owed. With nothing on disk there is also
		// nothing to exclude, so the operation runs unlocked and refuses on its own.
		if (!createRepository) return operation();
		try {
			mkdirSync(backupDir, { recursive: true });
		} catch (error: any) {
			assertRepositoryWritable(databaseName, error);
		}
	}
	// The binding's lock error carries a message but no errno, so writability is checked here.
	try {
		accessSync(backupDir, W_OK);
	} catch (error: any) {
		assertRepositoryWritable(databaseName, error);
	}
	let token = tryFileLock(lockPath);
	while (token === 0) {
		if (Date.now() >= deadline) {
			throw new ClientError(
				`Another backup management operation is in progress for database '${databaseName}'; retry once it finishes`,
				409
			);
		}
		await delay(LOCK_POLL_INTERVAL_MS);
		token = tryFileLock(lockPath);
	}
	try {
		return await operation();
	} finally {
		fileLockRelease(token);
	}
}

/**
 * The read-only counterpart of `withBackupRepositoryLock`, for a restore whose operator declared the
 * repository immutable (`immutable_source`): it takes no lock and writes nothing, so the repository
 * may be read-only media. That declaration is what stands in for the lock and the claim; only a
 * repository this process cannot read is refused.
 */
export async function withBackupRepositoryReadAccess<T>(
	backupDir: string,
	databaseName: string,
	operation: () => Promise<T>
): Promise<T> {
	if (existsSync(backupDir)) {
		try {
			accessSync(backupDir, R_OK | X_OK);
		} catch (error: any) {
			if (error?.code === 'ENOENT') return operation(); // removed meanwhile: the operation reports it absent
			if (!REPOSITORY_NOT_READABLE.has(error?.code)) throw error;
			throw new ClientError(
				`Backup repository for database '${databaseName}' is not readable (${error.code}); a restore needs to read it`,
				409
			);
		}
	}
	return operation();
}

function pinPath(backupDir: string, pinId: string): string {
	if (!PIN_ID_PATTERN.test(pinId)) throw new ClientError(`Invalid backup pin id '${pinId}'`);
	return join(backupPinsDir(backupDir), pinId + PIN_FILE_SUFFIX);
}

/** Every pin currently held on a repository. A malformed pin file is reported, never silently ignored. */
export function readBackupPins(backupDir: string): BackupPin[] {
	const pinsDir = backupPinsDir(backupDir);
	if (!existsSync(pinsDir)) return [];
	const pins: BackupPin[] = [];
	for (const entry of readdirSync(pinsDir, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(PIN_FILE_SUFFIX)) continue;
		const pin = readPinFile(join(pinsDir, entry.name), entry.name.slice(0, -PIN_FILE_SUFFIX.length));
		if (pin) pins.push(pin);
	}
	return pins;
}

export function readBackupPin(backupDir: string, pinId: unknown): BackupPin | undefined {
	if (typeof pinId !== 'string' || !PIN_ID_PATTERN.test(pinId)) return undefined;
	const path = pinPath(backupDir, pinId);
	let fd: number;
	try {
		// as the listing skips anything but a regular file: no-follow, and nonblocking since reading a FIFO would block
		fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
	} catch {
		return regularFileAt(path) ? unreadablePin(pinId) : undefined;
	}
	try {
		return fstatSync(fd).isFile() ? readPinFile(fd, pinId) : undefined;
	} catch {
		return unreadablePin(pinId);
	} finally {
		closeSync(fd);
	}
}

/** Whether anything but a missing entry, a link or a special file is there; unknown counts as a file. */
function regularFileAt(path: string): boolean {
	try {
		return lstatSync(path).isFile();
	} catch (error: any) {
		return error?.code !== 'ENOENT';
	}
}

function readPinFile(file: string | number, pinId: string): BackupPin | undefined {
	let parsed: any;
	try {
		parsed = JSON.parse(readFileSync(file, 'utf8'));
		if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
			throw new Error('pin file is not an object');
		}
		// A parseable record is not a usable one: `{"backup_id":"7"}` matches no requested id, so
		// without this the claim permits exactly the delete it exists to refuse.
		if (!Number.isInteger(parsed.backup_id) || parsed.backup_id < 1) {
			throw new Error('pin file has no usable backup id');
		}
	} catch (error: any) {
		// A released claim, unlinked between the readdir and the read. Anything else still means
		// something claimed a backup: fail closed against every id, because a torn pin file must not
		// become permission to delete whatever it was protecting.
		if (error?.code === 'ENOENT') return undefined;
		return unreadablePin(pinId);
	}
	return {
		pin_id: pinId,
		backup_id: parsed.backup_id,
		reason: typeof parsed.reason === 'string' ? parsed.reason : 'unspecified',
		created_at: parsed.created_at ?? 0,
		database_path: typeof parsed.database_path === 'string' ? parsed.database_path : undefined,
	};
}

function unreadablePin(pinId: string): BackupPin {
	return { pin_id: pinId, backup_id: Number.NaN, reason: 'unreadable pin', created_at: 0 };
}

/**
 * Claim a backup so it cannot be deleted or purged. The caller must hold the management lock, which
 * is what makes the claim atomic with the delete/purge admission check.
 */
export function pinBackup(
	backupDir: string,
	pinId: string,
	backupId: number,
	reason: string,
	databasePath?: string
): void {
	const path = pinPath(backupDir, pinId);
	const pinsDir = backupPinsDir(backupDir);
	const created = mkdirSync(pinsDir, { recursive: true });
	// writeFileDurably flushes the pins directory, but on the first pin that directory's own entry is
	// new too — without this the whole directory, and so the pin, can be lost to a power cut.
	if (created !== undefined) fsyncDirectory(backupDir);
	const pin: BackupPin = {
		pin_id: pinId,
		backup_id: backupId,
		reason,
		created_at: Date.now(),
		...(databasePath ? { database_path: databasePath } : {}),
	};
	writeFileDurably(path, JSON.stringify(pin), `${pinId}.tmp`);
}

/** Whether a pin still protects anything: a restore pin counts while its restore is claimed, marked or recorded. */
function pinIsLive(pin: BackupPin): boolean {
	if (!pin.database_path) return true;
	return (
		restoreMarkerPresent(pin.database_path) ||
		restoreLockHeldExclusively(pin.database_path) ||
		readRestoreReceipt(pin.database_path).kind !== 'absent'
	);
}

/** Release a claim. Missing is success — the goal is that nothing holds this backup any more. */
export function unpinBackup(backupDir: string, pinId: string): void {
	removeFileDurably(pinPath(backupDir, pinId));
}

/**
 * Refuse to remove any of `backupIds` while something holds a pin on it. An unreadable pin blocks
 * every id: what it was protecting is exactly what cannot be determined.
 */
export function assertBackupsUnpinned(backupDir: string, backupIds: number[], databaseName: string): void {
	const pins = readBackupPins(backupDir);
	if (pins.length === 0) return;
	const requested = new Set(backupIds);
	const live: BackupPin[] = [];
	for (const pin of pins) {
		if (pinIsLive(pin)) live.push(pin);
		else {
			// Opportunistic: a lapsed claim we cannot unlink is debris, not a reason to refuse the
			// removal it no longer protects.
			try {
				unpinBackup(backupDir, pin.pin_id);
			} catch (error) {
				logger.warn(`Could not sweep a lapsed backup claim in ${backupDir}`, error);
			}
		}
	}
	const blocking = live.filter((pin) => Number.isNaN(pin.backup_id) || requested.has(pin.backup_id));
	if (blocking.length === 0) return;
	const described = blocking
		.map((pin) => `${Number.isNaN(pin.backup_id) ? 'unknown backup' : `backup ${pin.backup_id}`} (${pin.reason})`)
		.join(', ');
	throw new ClientError(
		`Cannot remove backups of database '${databaseName}' that are in use: ${described}. ` +
			`Finish or cancel the operation holding them first.`,
		409
	);
}
