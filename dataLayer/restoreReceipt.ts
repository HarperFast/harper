import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { ClientError } from '../utility/errors/hdbError.ts';
import { removeFileDurably, writeFileDurably } from '../utility/durableFile.ts';
import { restoreMetaFilePath, type RestoreLock } from './restoreMarker.ts';

export const RESTORE_RECEIPT_SUFFIX = '.intent';
// Not a `.intent` suffix, so a torn temp is never read as a receipt. Keyed per database like the
// receipt: databases under one root share the metadata directory but not a lock.
const RESTORE_RECEIPT_TEMP_SUFFIX = '.intent-tmp';
export const RESTORE_RECEIPT_VERSION = 1;
// A receipt whose source is a staged archive. A Harper that reads only version 1 finds it unreadable, which
// blocks the database, rather than mistaking the staging area for a backup repository.
export const STAGED_RESTORE_RECEIPT_VERSION = 2;
export const DEFAULT_RESTORE_MAX_ATTEMPTS = 3;

export type RestoreRoute = 'online' | 'offline' | 'on_restart';
type RestoreSourceKind = 'staged_tree';
/** `pending` and `terminal` belong to the restart route: scheduled for the next startup, and out of attempts. */
export type RestoreReceiptState = 'pending' | 'applying' | 'committed' | 'terminal';

export interface RestoreReceiptOptions {
	accept_unverified_blobs?: boolean;
	allow_engine_only?: boolean;
	accept_incompatible_backup?: boolean;
}

/**
 * The durable decision record of one restore attempt on one target. Every route writes it before
 * anything destructive and moves it to `committed` before the marker clears, so a crash at any point
 * leaves a record that says whether the target must be re-applied or only finished.
 */
export interface RestoreReceipt {
	version: number;
	operation_id: string;
	route: RestoreRoute;
	state: RestoreReceiptState;
	database: string;
	database_path: string;
	source_database: string;
	/** The target database's backup repository: where a rollback copy and the pins live, whatever the source. */
	backup_dir: string;
	backup_id?: number;
	/** Absent for a managed backup. `staged_tree`: the source is the staged archive in `staging_dir`. */
	source_kind?: RestoreSourceKind;
	staging_dir?: string;
	restored_from?: string;
	archive_sha256?: string;
	/** Staged archives of the receipts this one took over, which nothing can resume any longer; removed when it settles. */
	superseded_staging_dirs?: string[];
	job_id?: string;
	/**
	 * The job a resume with Harper stopped took this from. That job is unsettled until the next startup;
	 * it is not `job_id`, which a commit settles.
	 */
	interrupted_job_id?: string;
	/** The pin protecting `backup_id`; absent when the restore pinned nothing (`immutable_source`). */
	source_pin_id?: string;
	/** Pins of the interrupted attempts this one took over; retired only once this attempt's source has proved. */
	superseded_pin_ids?: string[];
	options: RestoreReceiptOptions;
	requested_by?: string;
	requested_at: number;
	attempts: number;
	/** The restart route's attempt limit; online and offline restores make one attempt. */
	max_attempts?: number;
	/** The restart route keeps a pre-restore backup of the generation it replaces unless told not to. */
	retain_previous?: boolean;
	/** Set before the pre-restore backup starts, so a retry adopts that backup instead of taking another. */
	pre_restore_started_at?: number;
	pre_restore_backup_id?: number;
	pre_restore_pin_id?: string;
	/** The restart restore this one replaced; it inherits that one's pre-restore backup. */
	superseded_from?: string;
	/**
	 * Stands in for a record that could not be read and was cancelled after its target began being replaced:
	 * `terminal`, naming no backup, so it keeps components off until a restore of the target publishes.
	 */
	record_lost?: boolean;
	/** What a `terminal` receipt was before it ran out of attempts, so `resume` returns it there. */
	pre_terminal_state?: 'pending' | 'applying';
	last_error?: string;
	evidence?: Record<string, unknown>;
	updated_at: number;
}

export type RestoreReceiptRead =
	{ kind: 'absent' } | { kind: 'valid'; receipt: RestoreReceipt } | { kind: 'unreadable'; reason: string };

const STATES = new Set<RestoreReceiptState>(['pending', 'applying', 'committed', 'terminal']);
const ROUTES = new Set<RestoreRoute>(['online', 'offline', 'on_restart']);

export function restoreReceiptPath(dbPath: string): string {
	return restoreMetaFilePath(dbPath, RESTORE_RECEIPT_SUFFIX);
}

export function readRestoreReceipt(dbPath: string): RestoreReceiptRead {
	return readRestoreReceiptFile(restoreReceiptPath(dbPath));
}

export function readRestoreReceiptFile(receiptPath: string): RestoreReceiptRead {
	let text: string;
	try {
		text = readFileSync(receiptPath, 'utf8');
	} catch (error: any) {
		if (error.code === 'ENOENT') return { kind: 'absent' };
		// its message names the file, and a reason can reach a client
		return { kind: 'unreadable', reason: error.code ?? 'read error' };
	}
	let parsed: any;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { kind: 'unreadable', reason: 'not valid JSON' };
	}
	if (!parsed || typeof parsed !== 'object') return { kind: 'unreadable', reason: 'not an object' };
	if (parsed.version !== RESTORE_RECEIPT_VERSION && parsed.version !== STAGED_RESTORE_RECEIPT_VERSION) {
		// a newer Harper wrote it; reading it as this version could re-apply or drop a decision
		return {
			kind: 'unreadable',
			reason: `receipt version ${parsed.version} is not ${RESTORE_RECEIPT_VERSION} or ${STAGED_RESTORE_RECEIPT_VERSION}`,
		};
	}
	const staged = parsed.version === STAGED_RESTORE_RECEIPT_VERSION;
	if (
		typeof parsed.operation_id !== 'string' ||
		!STATES.has(parsed.state) ||
		!ROUTES.has(parsed.route) ||
		typeof parsed.database !== 'string' ||
		typeof parsed.database_path !== 'string' ||
		typeof parsed.backup_dir !== 'string' ||
		!Number.isInteger(parsed.attempts) ||
		(parsed.superseded_staging_dirs !== undefined &&
			(!Array.isArray(parsed.superseded_staging_dirs) ||
				parsed.superseded_staging_dirs.some((dir: unknown) => typeof dir !== 'string'))) ||
		(staged
			? parsed.source_kind !== 'staged_tree' || typeof parsed.staging_dir !== 'string'
			: parsed.source_kind !== undefined || !Number.isInteger(parsed.backup_id))
	) {
		return { kind: 'unreadable', reason: 'missing or malformed fields' };
	}
	return { kind: 'valid', receipt: parsed as RestoreReceipt };
}

export function describeRestoreSource(
	receipt: Pick<RestoreReceipt, 'backup_id' | 'source_kind' | 'restored_from'>
): string {
	if (receipt.source_kind === 'staged_tree')
		return receipt.restored_from ? `archive ${receipt.restored_from}` : 'archive';
	return `backup ${receipt.backup_id}`;
}

export function inheritedStagingDirs(earlier: RestoreReceipt | undefined): { superseded_staging_dirs?: string[] } {
	const dirs = [...(earlier?.superseded_staging_dirs ?? []), ...(earlier?.staging_dir ? [earlier.staging_dir] : [])];
	return dirs.length > 0 ? { superseded_staging_dirs: dirs } : {};
}

export function isStagedReceipt(receipt: Pick<RestoreReceipt, 'source_kind'> | undefined): boolean {
	return receipt?.source_kind === 'staged_tree';
}

/** An online or offline archive restore that stopped after its claim: only `resume` or `cancel` moves it. */
export function interruptedArchiveRestoreReceipt(receipt: RestoreReceipt): boolean {
	return isStagedReceipt(receipt) && receipt.route !== 'on_restart' && receipt.state === 'applying';
}

/**
 * `archive` admits an interrupted online or offline archive restore too, which the request routes to its
 * own resume; the restart resume, under the lock, never takes one, since startup does not retry that route.
 */
export function resumableReceipt(
	databaseName: string,
	read: RestoreReceiptRead,
	{ archive = false } = {}
): RestoreReceipt {
	if (archive && read.kind === 'valid' && interruptedArchiveRestoreReceipt(read.receipt)) return read.receipt;
	if (
		read.kind !== 'valid' ||
		read.receipt.route !== 'on_restart' ||
		read.receipt.state === 'committed' ||
		read.receipt.record_lost
	) {
		throw new ClientError(
			`Database '${databaseName}' has no restore to resume: no restart restore is pending and no archive restore was interrupted`,
			404
		);
	}
	return read.receipt;
}

/** A receipt that is not `committed` — or that cannot be read — keeps the target undiscoverable. */
export function receiptBlocksDiscovery(read: RestoreReceiptRead): boolean {
	if (read.kind === 'absent') return false;
	if (read.kind === 'unreadable') return true;
	return read.receipt.state !== 'committed';
}

export function newRestoreReceipt(
	fields: Omit<RestoreReceipt, 'version' | 'operation_id' | 'attempts' | 'requested_at' | 'updated_at'>
): RestoreReceipt {
	const now = Date.now();
	return {
		version: fields.source_kind === 'staged_tree' ? STAGED_RESTORE_RECEIPT_VERSION : RESTORE_RECEIPT_VERSION,
		operation_id: randomUUID(),
		attempts: 0,
		requested_at: now,
		updated_at: now,
		...fields,
	};
}

function assertLockMatches(lock: RestoreLock, receipt: { database_path: string }): void {
	if (lock.dbPath !== receipt.database_path) {
		throw new Error(`A restore receipt for ${receipt.database_path} was written under the lock of ${lock.dbPath}`);
	}
}

/** Written only under the target's exclusive restore lock, which is what serializes transitions. */
export function writeRestoreReceipt(lock: RestoreLock, receipt: RestoreReceipt): RestoreReceipt {
	assertLockMatches(lock, receipt);
	const written = { ...receipt, updated_at: Date.now() };
	writeFileDurably(
		restoreReceiptPath(receipt.database_path),
		JSON.stringify(written),
		basename(restoreMetaFilePath(receipt.database_path, RESTORE_RECEIPT_TEMP_SUFFIX))
	);
	return written;
}

/**
 * Removes the receipt only if it is still this operation's. A delayed finalizer whose target has since
 * been claimed by another restore must never delete that restore's record.
 */
export function removeRestoreReceipt(lock: RestoreLock, operationId: string): void {
	const read = readRestoreReceipt(lock.dbPath);
	if (read.kind === 'absent') return;
	if (read.kind === 'valid' && read.receipt.operation_id === operationId) {
		removeFileDurably(restoreReceiptPath(lock.dbPath));
		return;
	}
	throw new ClientError(
		`The restore record for ${lock.dbPath} now belongs to another operation; operation ${operationId} left it in place`,
		409
	);
}

/** Removes an unreadable receipt, the one case where no operation id can prove ownership. */
export function removeUnreadableRestoreReceipt(lock: RestoreLock): void {
	if (readRestoreReceipt(lock.dbPath).kind !== 'unreadable') {
		throw new Error(`The restore record for ${lock.dbPath} is readable; remove it by its operation id`);
	}
	removeFileDurably(restoreReceiptPath(lock.dbPath));
}
