/**
 * The restart route of restore_backup, for a database a component holds and so cannot be closed online: the
 * startup hook applies it before any component, worker or plugin exists. See dataLayer/DESIGN.md.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { ClientError } from '../utility/errors/hdbError.ts';
import * as hdbTerms from '../utility/hdbTerms.ts';
import logger from '../utility/logging/harper_logger.ts';
import { loadRuntimeModule } from '../utility/packageUtils.js';
import { getBlobPathsForDatabaseName } from '../resources/blob.ts';
import { resolveDatabasePath } from '../resources/databases.ts';
import { getStorageSpaceStats } from '../server/storageReclamation.ts';
import { DeferredJobCompletion, JobCompletion } from '../server/jobs/deferredJobCompletion.ts';
import { acquireMembershipFence, assertNoReplicationPeers } from '../server/replicationMembership.ts';
import { pinBackup, withBackupRepositoryLock } from './backupRepository.ts';
import { type BackupManifest, readAllManifests, readBackupManifest } from './backupManifest.ts';
import {
	assertBlobSnapshotRestorable,
	assertEngineOnlyRestoreAllowed,
	assertRestoreDestinationsUsable,
	nearestExistingAncestor,
} from './blobBackup.ts';
import {
	acquireRestoreLock,
	databaseDropMarkerPresent,
	incompleteDropRefusal,
	releaseRestoreLock,
	restoreMarkerPresent,
	restoreSourceId,
	type RestoreLock,
} from './restoreMarker.ts';
import {
	DEFAULT_RESTORE_MAX_ATTEMPTS,
	describeRestoreSource,
	inheritedStagingDirs,
	interruptedArchiveRestoreReceipt,
	isStagedReceipt,
	newRestoreReceipt,
	readRestoreReceipt,
	removeRestoreReceipt,
	removeUnreadableRestoreReceipt,
	writeRestoreReceipt,
	type RestoreReceipt,
	type RestoreReceiptRead,
} from './restoreReceipt.ts';
import { runRestoreChild } from './restoreChildRunner.ts';
import {
	applyProveAndCommit,
	type ApplyOptions,
	finishCommittedRestore,
	finishOutstandingRestore,
	inheritedPins,
	interruptedArchiveRestore,
	releaseReceiptPins,
	removeReceiptStaging,
	restoreHeldAtBoot,
	restoreKeepingComponentsOff,
	restoreSafeModeLatched,
	settleRestoreJob,
	type StagedRestoreSource,
} from './restorePublication.ts';
import {
	acquireRestoreLockFor,
	assertRestoreTargetNotLmdb,
	isRocksDbLockError,
	listBackupsInDir,
	resolveCompleteBackup,
	restoreSourceHint,
} from './rocksdbBackup.ts';

const RESTORE_INTENT_OWNER = 'restore-intent';
// room beyond the live size, since a backup also writes its transaction logs and blob snapshot
const PRE_RESTORE_SPACE_MARGIN = 1.1;
const WITHDRAW_CLAIM_TIMEOUT_MS = 10_000;
const WITHDRAW_CLAIM_POLL_MS = 100;
let withdrawClaimTimeout = WITHDRAW_CLAIM_TIMEOUT_MS;

/** Tests only: how long a withdrawal waits for the restore lock; `undefined` restores it. */
export function setWithdrawClaimTimeoutForTests(milliseconds: number | undefined): void {
	withdrawClaimTimeout = milliseconds ?? WITHDRAW_CLAIM_TIMEOUT_MS;
}

export interface RestartRestoreRequest {
	databaseName: string;
	databaseDir: string;
	backupDir: string;
	requestedBackupId?: number;
	allowEngineOnly: boolean;
	acceptIncompatible: boolean;
	acceptUnverifiedBlobs: boolean;
	retainPrevious: boolean;
	jobId?: string;
	requestedBy?: string;
	/** A proven staged archive in place of a managed backup; it pins nothing in the repository. */
	staged?: StagedRestoreSource;
}

function preRestorePinId(operationId: string): string {
	return `pre-restore-${operationId}`;
}

// the database is open and written while it is measured, so an entry can vanish between listing and stat
function ignoringVanished<T>(read: () => T, vanished: T): T {
	try {
		return read();
	} catch (error: any) {
		if (error?.code === 'ENOENT') return vanished;
		throw error;
	}
}

function directorySize(path: string): number {
	let total = 0;
	for (const entry of ignoringVanished(() => readdirSync(path, { withFileTypes: true }), [])) {
		const entryPath = join(path, entry.name);
		if (entry.isDirectory()) total += directorySize(entryPath);
		else if (entry.isFile()) total += ignoringVanished(() => statSync(entryPath).size, 0);
	}
	return total;
}

function existingSelfOrAncestor(path: string): string {
	return existsSync(path) ? path : nearestExistingAncestor(path);
}

function deviceOf(path: string): number {
	return statSync(existingSelfOrAncestor(path)).dev;
}

async function assertRoomForPreRestoreBackup(databaseName: string, databaseDir: string, backupDir: string) {
	if (!existsSync(databaseDir)) return;
	// the blob snapshot hard-links on the repository's device and copies everywhere else
	const repositoryDevice = deviceOf(backupDir);
	const copiedBlobs = getBlobPathsForDatabaseName(databaseName)
		.filter((root) => existsSync(root) && deviceOf(root) !== repositoryDevice)
		.reduce((total, root) => total + directorySize(root), 0);
	const needed = Math.ceil((directorySize(databaseDir) + copiedBlobs) * PRE_RESTORE_SPACE_MARGIN);
	const { available } = await getStorageSpaceStats(existingSelfOrAncestor(backupDir));
	if (available < needed) {
		throw new ClientError(
			`Not enough space to keep a pre-restore backup of '${databaseName}' (${needed} bytes needed, ${available} available); free space or pass retain_previous=false`,
			507
		);
	}
}

function claimTarget(databaseName: string, databaseDir: string): RestoreLock {
	const lock = acquireRestoreLockFor(databaseName, databaseDir);
	if (databaseDropMarkerPresent(databaseDir)) {
		releaseRestoreLock(lock);
		throw incompleteDropRefusal(databaseName);
	}
	return lock;
}

export function requestDrainedRestart(): void {
	// required lazily: bin/restart pulls in the thread fabric, which a CLI or test caller may not have
	const { restart } = loadRuntimeModule('bin/restart');
	restart({ operation: 'restart', drain: true }).catch((error: unknown) =>
		logger.error('Could not restart Harper for the pending restore', error)
	);
}

/**
 * A receipt write takes effect at its rename, before the directory flush that can still throw, so after a throw
 * the record on disk, read under the lock the caller holds, decides whether it was written.
 */
function writeReceiptReconciled(lock: RestoreLock, receipt: RestoreReceipt): RestoreReceipt {
	try {
		return writeRestoreReceipt(lock, receipt);
	} catch (error) {
		const read = readRestoreReceipt(lock.dbPath);
		// as stored: no undefined fields, and the write's own updated_at
		const intended = { ...JSON.parse(JSON.stringify(receipt)), updated_at: 0 };
		if (read.kind !== 'valid' || !isDeepStrictEqual({ ...read.receipt, updated_at: 0 }, intended)) throw error;
		logger.error(
			`The restore record of '${receipt.database}' was written, but could not be confirmed durable; a power loss before it is flushed can undo it`,
			error
		);
		return read.receipt;
	}
}

const UNCONFIRMED_REMOVAL =
	"The restore record's removal could not be confirmed durable; if a power loss brings the restore back, cancel it again with restore_backup cancel=true";

/**
 * A removal takes effect at its unlink, before the directory flush that can still throw: with the record gone, the
 * caller carries on as after a clean removal. Returns whether the removal was confirmed durable.
 */
function removeReceiptReconciled(lock: RestoreLock, databaseName: string, remove: () => void): boolean {
	try {
		remove();
		return true;
	} catch (error) {
		if (readRestoreReceipt(lock.dbPath).kind !== 'absent') throw error;
		logger.error(`Removed the restore record of '${databaseName}'. ${UNCONFIRMED_REMOVAL}`, error);
		return false;
	}
}

function deferredUntilRestart(receipt: RestoreReceipt, message: string): DeferredJobCompletion {
	return new DeferredJobCompletion(
		RESTORE_INTENT_OWNER,
		message,
		{
			database: receipt.database,
			...(isStagedReceipt(receipt)
				? { restored_from: receipt.restored_from, archive_sha256: receipt.archive_sha256 }
				: { backup_id: receipt.backup_id }),
			operation_id: receipt.operation_id,
		},
		requestDrainedRestart,
		() => withdrawUnrecordedRestore(receipt)
	);
}

/** Opens and pin-liveness probes hold the lock shared for a moment, so a claim that must not be skipped waits. */
async function acquireRestoreLockWaiting(databaseDir: string): Promise<RestoreLock> {
	const deadline = Date.now() + withdrawClaimTimeout;
	for (;;) {
		try {
			return acquireRestoreLock(databaseDir);
		} catch (error: any) {
			if (error.statusCode !== 409 || Date.now() >= deadline) throw error;
		}
		await delay(WITHDRAW_CLAIM_POLL_MS);
	}
}

/**
 * The job row could not record the deferral, so the job will read as failed: a receipt still pending
 * would run the restore at some later, unrelated restart. Withdrawn only while it is still this
 * operation's and this job's (a resume keeps the operation and takes the job), and nothing has started.
 */
async function withdrawUnrecordedRestore(receipt: RestoreReceipt): Promise<void> {
	let unblocked = false;
	try {
		const lock = await acquireRestoreLockWaiting(receipt.database_path);
		try {
			const read = readRestoreReceipt(receipt.database_path);
			if (
				read.kind !== 'valid' ||
				read.receipt.operation_id !== receipt.operation_id ||
				read.receipt.job_id !== receipt.job_id ||
				read.receipt.state === 'committed'
			)
				return;
			if (restoreMarkerPresent(receipt.database_path)) {
				// an earlier attempt already began replacing the target: it stays blocked, its pins stay with it, and
				// the terminal receipt keeps components off it until a restore succeeds
				writeReceiptReconciled(lock, {
					...read.receipt,
					state: 'terminal',
					pre_terminal_state: undefined,
					last_error: 'its job could not record the restart restore',
				});
			} else {
				removeReceiptReconciled(lock, receipt.database, () => removeRestoreReceipt(lock, receipt.operation_id));
				releaseReceiptPins(read.receipt);
				await removeReceiptStaging(read.receipt);
				unblocked = true;
			}
			logger.error(`The restart restore of '${receipt.database}' was withdrawn: its job could not record it`);
		} finally {
			releaseRestoreLock(lock);
		}
	} catch (error) {
		logger.error(
			`Could not withdraw the restart restore of '${receipt.database}' (operation ${receipt.operation_id}, job ${receipt.job_id}) after its job failed to record it; unless a later request replaced it, it runs at the next restart. Cancel it with restore_backup cancel=true`,
			error
		);
	}
	if (unblocked && restartAfterWithdrawal(receipt.database_path, false).restarting) requestDrainedRestart();
}

/**
 * Whether withdrawing a restore of this database calls for a restart: this boot loaded components without it (it
 * held the database, or latched restore safe mode, which only a restart lifts), and no other restore would start
 * the next boot without them. A restore requested since this boot started was never held.
 */
function restartAfterWithdrawal(
	databaseDir: string,
	heldUnknown: boolean
): { restarting: boolean; keptOffBy?: ReturnType<typeof restoreKeepingComponentsOff> } {
	if (!heldUnknown && !restoreSafeModeLatched() && !restoreHeldAtBoot(databaseDir)) return { restarting: false };
	let keptOffBy: ReturnType<typeof restoreKeepingComponentsOff>;
	try {
		keptOffBy = restoreKeepingComponentsOff();
	} catch (error) {
		logger.error(
			'Could not tell whether a restore still keeps components off; restarting so the next boot decides',
			error
		);
	}
	return { restarting: keptOffBy === undefined, keptOffBy };
}

/** A rollback copy in another repository is one this request's repository can neither resolve nor release. */
function rollbackCopyToInherit(earlier: RestoreReceipt | undefined, backupDir: string): RestoreReceipt | undefined {
	return earlier?.route === 'on_restart' &&
		earlier.pre_restore_backup_id !== undefined &&
		resolve(earlier.backup_dir) === resolve(backupDir)
		? earlier
		: undefined;
}

/** Read without the lock, so only a hint, which is enough for the advisory space check. */
function inheritsRollbackCopy(databaseDir: string, backupDir: string): boolean {
	const read = readRestoreReceipt(databaseDir);
	return read.kind === 'valid' && rollbackCopyToInherit(read.receipt, backupDir) !== undefined;
}

/**
 * Once its target began being replaced, a terminal placeholder replaces the unreadable record in one write, never
 * after an unlink: a bare marker blocks only its own database, and a component that opens it itself ignores that.
 * Returns whether a removal, if one was made, was confirmed durable.
 */
function cancelUnreadableRestore(lock: RestoreLock, databaseName: string): boolean {
	if (!restoreMarkerPresent(lock.dbPath)) {
		return removeReceiptReconciled(lock, databaseName, () => removeUnreadableRestoreReceipt(lock));
	}
	writeReceiptReconciled(
		lock,
		newRestoreReceipt({
			route: 'on_restart',
			state: 'terminal',
			record_lost: true,
			database: databaseName,
			database_path: lock.dbPath,
			source_database: databaseName,
			backup_dir: '',
			backup_id: 0,
			options: {},
			last_error: 'its record could not be read, and it was cancelled after it began replacing the database',
		})
	);
	return true;
}

export async function requestRestartRestore(request: RestartRestoreRequest): Promise<DeferredJobCompletion> {
	const { databaseName, databaseDir, backupDir } = request;
	assertRestoreTargetNotLmdb(databaseDir, databaseName);
	await finishOutstandingRestore(databaseDir);
	const releaseMembership = await acquireMembershipFence();
	let receipt!: RestoreReceipt;
	let displaced: RestoreReceipt | undefined;
	try {
		assertNoReplicationPeers(databaseName);
		if (
			request.retainPrevious &&
			!restoreMarkerPresent(databaseDir) &&
			existsSync(join(databaseDir, 'CURRENT')) &&
			!inheritsRollbackCopy(databaseDir, backupDir)
		)
			await assertRoomForPreRestoreBackup(databaseName, databaseDir, backupDir);
		const { staged } = request;
		// a staged archive was proven before this request, and takes no lock on a repository it does not read
		const underRepository = staged
			? (_dir: string, _name: string, operation: () => Promise<void>) => operation()
			: withBackupRepositoryLock;
		await underRepository(backupDir, databaseName, async () => {
			let selected: { backupId: number } | undefined;
			if (!staged) {
				let resolved: Awaited<ReturnType<typeof resolveCompleteBackup>>;
				try {
					resolved = await resolveCompleteBackup(
						backupDir,
						request.requestedBackupId,
						databaseName,
						request.acceptIncompatible
					);
				} catch (error) {
					throw restoreSourceHint(error, databaseName, request.requestedBackupId);
				}
				const blobRoots = getBlobPathsForDatabaseName(databaseName);
				await assertBlobSnapshotRestorable(backupDir, resolved.backupId, blobRoots, resolved.manifest);
				assertEngineOnlyRestoreAllowed(databaseName, {
					backupHasBlobs: resolved.manifest.blobs,
					allowEngineOnly: request.allowEngineOnly,
				});
				await assertRestoreDestinationsUsable(databaseName, databaseDir, resolved.manifest.blobs ? blobRoots : []);
				selected = resolved;
			}
			const lock = claimTarget(databaseName, databaseDir);
			try {
				assertRestoreTargetNotLmdb(databaseDir, databaseName);
				const existing = readRestoreReceipt(databaseDir);
				if (existing.kind === 'unreadable') {
					throw new ClientError(
						`Database '${databaseName}' has a restore record that cannot be read (${existing.reason}); remove it with cancel=true first`,
						409
					);
				}
				if (existing.kind === 'valid' && existing.receipt.state === 'committed') {
					throw new ClientError(`Database '${databaseName}' is finishing an earlier restore; retry shortly`, 409);
				}
				displaced = existing.kind === 'valid' ? existing.receipt : undefined;
				if (displaced && isStagedReceipt(displaced) && displaced.state !== 'terminal') {
					throw interruptedArchiveRestore(databaseName, displaced);
				}
				const rollbackCopy = rollbackCopyToInherit(displaced, backupDir);
				const nothingToRetain = restoreMarkerPresent(databaseDir) || !existsSync(join(databaseDir, 'CURRENT'));
				const planned = newRestoreReceipt({
					route: 'on_restart',
					state: 'pending',
					database: databaseName,
					database_path: databaseDir,
					source_database: staged?.sourceDatabase ?? databaseName,
					backup_dir: backupDir,
					...(staged
						? {
								source_kind: 'staged_tree' as const,
								staging_dir: staged.stagingDir,
								restored_from: staged.restoredFrom,
								archive_sha256: staged.archiveSha256,
							}
						: { backup_id: selected!.backupId }),
					job_id: request.jobId,
					requested_by: request.requestedBy,
					max_attempts: DEFAULT_RESTORE_MAX_ATTEMPTS,
					superseded_from: displaced?.operation_id,
					// a supersede is how an operator rolls back, so it keeps the rollback copy it inherits instead of
					// taking a second; with none to inherit it takes its own, so the live generation is never replaced
					// without one by accident
					retain_previous: nothingToRetain || rollbackCopy ? false : request.retainPrevious,
					pre_restore_backup_id: rollbackCopy?.pre_restore_backup_id,
					pre_restore_pin_id: rollbackCopy?.pre_restore_pin_id,
					options: {
						accept_unverified_blobs: request.acceptUnverifiedBlobs,
						allow_engine_only: request.allowEngineOnly,
						accept_incompatible_backup: request.acceptIncompatible,
					},
				});
				const sourcePinId = staged ? undefined : `restore-intent-${planned.operation_id}`;
				// the displaced restore's source stays pinned until this one commits: until then it may be the
				// blocked database's only usable recovery source
				const superseded = inheritedPins(backupDir, databaseDir, displaced)
					.map((pin) => pin.pin_id)
					.filter((pinId) => pinId !== rollbackCopy?.pre_restore_pin_id);
				if (sourcePinId) {
					pinBackup(
						backupDir,
						sourcePinId,
						selected!.backupId,
						`restart restore of database '${databaseName}'`,
						databaseDir
					);
				}
				receipt = writeReceiptReconciled(lock, {
					...planned,
					...(sourcePinId ? { source_pin_id: sourcePinId } : {}),
					...(superseded.length > 0 ? { superseded_pin_ids: superseded } : {}),
					...inheritedStagingDirs(displaced),
				});
			} finally {
				releaseRestoreLock(lock);
			}
		});
	} finally {
		releaseMembership();
	}
	if (displaced?.job_id && displaced.job_id !== request.jobId && displaced.state !== 'terminal') {
		await settleRestoreJob(
			displaced,
			hdbTerms.JOB_STATUS_ENUM.ERROR,
			`Superseded by job ${request.jobId ?? receipt.operation_id}`
		).catch((error) => logger.error(`Could not settle superseded restore job ${displaced!.job_id}`, error));
	}
	return deferredUntilRestart(
		receipt,
		`Restore of database '${databaseName}' from ${describeRestoreSource(receipt)} runs at the next startup; restarting now`
	);
}

/**
 * `archive` admits an interrupted online or offline archive restore too, which the request routes to its
 * own resume; the restart resume, under the lock, never takes one, since startup does not retry that route.
 */
function resumableReceipt(databaseName: string, read: RestoreReceiptRead, { archive = false } = {}): RestoreReceipt {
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

/** A record that cannot be read is cancellable: removing it is what cancel is for. */
function assertCancellable(databaseName: string, read: RestoreReceiptRead): void {
	if (read.kind === 'absent') throw new ClientError(`Database '${databaseName}' has no restore to cancel`, 404);
	if (read.kind === 'valid' && read.receipt.state === 'committed') {
		throw new ClientError(
			`The restore of '${databaseName}' has already been applied and is being finished; it cannot be cancelled`,
			409
		);
	}
}

/**
 * At submission, the refusal the job would give, read without the lock so that a name with no database
 * gets an answer and no lock file; the job checks again under the lock, since the record can change in
 * between.
 */
export function assertRestartRestoreActionable(
	databaseName: string,
	databaseDir: string,
	action: 'resume' | 'cancel'
): void {
	const read = readRestoreReceipt(databaseDir);
	if (action === 'resume') {
		resumableReceipt(databaseName, read, { archive: true });
		assertRestoreTargetNotLmdb(databaseDir, databaseName);
	} else assertCancellable(databaseName, read);
}

export async function resumeRestartRestore(
	databaseName: string,
	databaseDir: string,
	jobId?: string
): Promise<DeferredJobCompletion> {
	const lock = claimTarget(databaseName, databaseDir);
	let receipt: RestoreReceipt;
	let previous: RestoreReceipt;
	try {
		previous = resumableReceipt(databaseName, readRestoreReceipt(databaseDir));
		assertRestoreTargetNotLmdb(databaseDir, databaseName);
		receipt = writeReceiptReconciled(lock, {
			...previous,
			state: previous.state === 'terminal' ? (previous.pre_terminal_state ?? 'pending') : previous.state,
			pre_terminal_state: undefined,
			attempts: 0,
			last_error: undefined,
			job_id: jobId ?? previous.job_id,
		});
	} finally {
		releaseRestoreLock(lock);
	}
	if (previous.job_id && previous.job_id !== jobId && previous.state !== 'terminal') {
		await settleRestoreJob(previous, hdbTerms.JOB_STATUS_ENUM.ERROR, `Continued as job ${jobId}`).catch((error) =>
			logger.error(`Could not settle resumed restore job ${previous.job_id}`, error)
		);
	}
	return deferredUntilRestart(receipt, `Restore of database '${databaseName}' resumes at the next startup`);
}

export async function cancelRestartRestore(
	databaseName: string,
	databaseDir: string,
	{ offline = false }: { offline?: boolean } = {}
) {
	const lock = claimTarget(databaseName, databaseDir);
	let cancelled: RestoreReceipt | undefined;
	let stillBlocked: boolean;
	let removalDurable = true;
	try {
		const read = readRestoreReceipt(databaseDir);
		assertCancellable(databaseName, read);
		if (read.kind === 'valid') {
			cancelled = read.receipt;
			if (restoreMarkerPresent(databaseDir)) {
				// terminal, not removed, so this boot and the next keep components off the unproved generation
				writeReceiptReconciled(lock, {
					...cancelled,
					state: 'terminal',
					pre_terminal_state: undefined,
					last_error: 'cancelled after it began replacing the database',
				});
			} else {
				// the receipt first: an unpinned source under a receipt that still schedules a restore can be purged
				removalDurable = removeReceiptReconciled(lock, databaseName, () =>
					removeRestoreReceipt(lock, cancelled!.operation_id)
				);
				releaseReceiptPins(cancelled);
				await removeReceiptStaging(cancelled);
			}
		} else {
			removalDurable = cancelUnreadableRestore(lock, databaseName);
		}
		stillBlocked = restoreMarkerPresent(databaseDir);
	} finally {
		releaseRestoreLock(lock);
	}
	if (offline) return cancelledOffline(databaseName, cancelled, stillBlocked, removalDurable);
	if (cancelled?.job_id && cancelled.state !== 'terminal') {
		await settleRestoreJob(cancelled, hdbTerms.JOB_STATUS_ENUM.ERROR, 'Cancelled').catch((error) =>
			logger.error(`Could not settle cancelled restore job ${cancelled!.job_id}`, error)
		);
	}
	// an unreadable receipt cannot say whether this boot held it
	const { restarting, keptOffBy } = stillBlocked
		? { restarting: false, keptOffBy: undefined }
		: restartAfterWithdrawal(databaseDir, cancelled === undefined);
	let message: string;
	if (stillBlocked) {
		message = `The restore was cancelled, but it had already begun replacing '${databaseName}', which stays unloadable until a restore succeeds`;
	} else if (keptOffBy) {
		const other =
			'database' in keptOffBy ? `the restore of '${keptOffBy.database}'` : 'a restore record that cannot be read';
		message = `The restore was cancelled before anything was replaced; '${databaseName}' and the components that use it load at the next restart, which this cancel does not request because ${other} would start Harper without components`;
		if (restoreSafeModeLatched()) message += '; Harper restarts by itself once no restore keeps components off';
	} else if (restarting) {
		message = `The restore was cancelled before anything was replaced; restarting so '${databaseName}' and the components that use it load`;
	} else {
		message = `The restore was cancelled before anything was replaced; '${databaseName}' loads normally`;
	}
	return new JobCompletion(
		{
			database: databaseName,
			cancelled: cancelled?.operation_id ?? 'unreadable restore record',
			still_blocked: stillBlocked,
			restarting,
			message: withRemovalCaveat(message, removalDurable),
		},
		restarting ? requestDrainedRestart : undefined
	);
}

function withRemovalCaveat(message: string, removalDurable: boolean): string {
	return removalDurable ? message : `${message}. ${UNCONFIRMED_REMOVAL}`;
}

function cancelledOffline(
	databaseName: string,
	cancelled: RestoreReceipt | undefined,
	stillBlocked: boolean,
	removalDurable: boolean
) {
	const outcome = stillBlocked
		? `The restore was cancelled, but it had already begun replacing '${databaseName}', which stays unloadable until a restore succeeds`
		: `The restore was cancelled before anything was replaced; '${databaseName}' loads when Harper starts`;
	const job =
		cancelled?.job_id && cancelled.state !== 'terminal'
			? `; its job ${cancelled.job_id} is marked failed when Harper starts`
			: '';
	return {
		database: databaseName,
		cancelled: cancelled?.operation_id ?? 'unreadable restore record',
		still_blocked: stillBlocked,
		restarting: false,
		message: withRemovalCaveat(outcome + job, removalDurable),
	};
}

/**
 * A rollback copy a child took for this operation. Its manifest is written only once the copy is durable, and
 * removed again if finishing it fails, so one the engine still lists is whole whatever the child did next.
 */
async function finishedPreRestoreBackup(receipt: RestoreReceipt): Promise<number | undefined> {
	const engineBackups = new Set((await listBackupsInDir(receipt.backup_dir)).map((backup) => backup.backupId));
	let backupId: number | undefined;
	for (const [id, manifest] of await readAllManifests(receipt.backup_dir)) {
		if (manifest.pre_restore_for === receipt.operation_id && engineBackups.has(id)) backupId = id;
	}
	return backupId;
}

async function adoptOrTakePreRestoreBackup(lock: RestoreLock, receipt: RestoreReceipt): Promise<RestoreReceipt> {
	let backupId: number | undefined;
	if (receipt.pre_restore_started_at !== undefined) {
		backupId = await finishedPreRestoreBackup(receipt);
	} else {
		receipt = writeRestoreReceipt(lock, { ...receipt, pre_restore_started_at: Date.now() });
	}
	if (backupId === undefined) {
		try {
			({ backupId } = await runRestoreChild<{ backupId: number }>(
				'pre-restore-backup',
				{
					databaseName: receipt.database,
					databasePath: receipt.database_path,
					backupDir: receipt.backup_dir,
					operationId: receipt.operation_id,
				},
				{
					databasePath: receipt.database_path,
					receipt: {
						databasePath: receipt.database_path,
						operationId: receipt.operation_id,
						attempt: receipt.attempts,
						state: 'pending',
					},
				}
			));
		} catch (error) {
			// the runner settles only once the child has exited, so nothing still writes to a copy found here
			backupId = await finishedPreRestoreBackup(receipt).catch(() => undefined);
			if (backupId === undefined) {
				throw Object.assign(new Error(error?.message ?? String(error), { cause: error }), {
					preRestoreBackupFailed: true,
				});
			}
			logger.warn(
				`The pre-restore backup of '${receipt.database}' failed after it completed backup ${backupId}; it is kept as the rollback copy (${error?.message ?? error})`
			);
		}
	}
	const pinId = preRestorePinId(receipt.operation_id);
	await withBackupRepositoryLock(receipt.backup_dir, receipt.database, async () => {
		// deletable until it is pinned, so the pin and the check that it still exists are one step
		const listed = (await listBackupsInDir(receipt.backup_dir)).some((backup) => backup.backupId === backupId);
		if (!listed || !(await readBackupManifest(receipt.backup_dir, backupId!))) {
			throw new Error(
				`The pre-restore backup ${backupId} of '${receipt.database}' was removed before it could be pinned`
			);
		}
		pinBackup(
			receipt.backup_dir,
			pinId,
			backupId!,
			`rollback copy for the restore of '${receipt.database}'`,
			receipt.database_path
		);
	});
	return writeRestoreReceipt(lock, { ...receipt, pre_restore_backup_id: backupId, pre_restore_pin_id: pinId });
}

/**
 * A source this start's blob paths cannot address, or whose recorded count is malformed, or a staged
 * archive's destination that is a link, or a destination a managed restore would mishandle
 * (`assertRestoreDestinationsUsable`), is refused the way a moved database path is: terminally, since
 * another boot would refuse it again.
 */
async function refusedForBlobRoots(lock: RestoreLock, receipt: RestoreReceipt, check: () => unknown): Promise<boolean> {
	try {
		await check();
		return false;
	} catch (error) {
		if (!(error instanceof ClientError)) throw error;
		const refusal = /[.!?]$/.test(error.message) ? error.message : `${error.message}.`;
		await failAttempt(
			lock,
			receipt,
			`${refusal} This attempt replaced nothing; once that is fixed, finish it with restore_backup resume=true, or withdraw it with restore_backup cancel=true`,
			true
		);
		return true;
	}
}

async function failAttempt(lock: RestoreLock, receipt: RestoreReceipt, reason: string, terminal: boolean) {
	// the caller's copy can predate this attempt's pre-restore checkpoint
	const current = readRestoreReceipt(lock.dbPath);
	if (current.kind === 'valid' && current.receipt.operation_id === receipt.operation_id) receipt = current.receipt;
	// a committed restore is only ever finished, and one its finish removed is not brought back
	if (receipt.state === 'committed' || current.kind === 'absent') {
		throw new Error(
			`The restore of '${receipt.database}' is past its commit, so a failure (${reason}) is not recorded over it`
		);
	}
	// reconciled, or a write that landed before its flush failed would re-enter here from runRestartAttempt's catch
	const failed = writeReceiptReconciled(lock, {
		...receipt,
		last_error: reason,
		...(terminal
			? {
					state: 'terminal' as const,
					pre_terminal_state: receipt.state === 'terminal' ? receipt.pre_terminal_state : receipt.state,
				}
			: {}),
	});
	if (terminal) {
		logger.error(
			`The restart restore of '${receipt.database}' cannot finish (${reason}); starting in safe mode. Use restore_backup resume=true, a different backup_id with on_restart=true, or cancel=true.`
		);
		if (failed.job_id) {
			await settleRestoreJob(failed, hdbTerms.JOB_STATUS_ENUM.ERROR).catch((error) =>
				logger.error(`Could not settle terminal restore job ${failed.job_id}`, error)
			);
		}
	} else {
		logger.error(
			`Attempt ${receipt.attempts} of ${receipt.max_attempts ?? DEFAULT_RESTORE_MAX_ATTEMPTS} to restore '${receipt.database}' failed (${reason}); it stays unloaded and retries at the next restart`
		);
	}
}

/** Resolves whether it published; a failed attempt is recorded on the receipt, not thrown. */
export async function runRestartAttempt(found: RestoreReceipt): Promise<boolean> {
	const lock = acquireRestoreLock(found.database_path);
	// the scan read the receipt before this lock, and a cancel in between (an offline one racing this
	// boot) must not be undone by writing the scanned copy back
	const current = readRestoreReceipt(found.database_path);
	if (
		current.kind !== 'valid' ||
		current.receipt.operation_id !== found.operation_id ||
		current.receipt.state === 'committed' ||
		current.receipt.state === 'terminal'
	) {
		releaseRestoreLock(lock);
		return false;
	}
	found = current.receipt;
	lock.source = restoreSourceId(isStagedReceipt(found) ? found.staging_dir! : found.backup_dir);
	// an attempt that killed the process never recorded its failure, so the limit is checked before
	// starting another, not only after one fails
	if (found.attempts >= (found.max_attempts ?? DEFAULT_RESTORE_MAX_ATTEMPTS)) {
		try {
			await failAttempt(lock, found, found.last_error ?? 'the previous attempt did not finish', true);
		} finally {
			releaseRestoreLock(lock);
		}
		return false;
	}
	let receipt: RestoreReceipt;
	try {
		// sampled under the lock, as claimRestore does, so a retry over a target an earlier attempt began
		// replacing is reported as such if its backup then fails verification
		lock.preexisting = restoreMarkerPresent(found.database_path);
		// counted before any native work, so an attempt that kills the process still moves toward terminal
		receipt = writeRestoreReceipt(lock, { ...found, attempts: found.attempts + 1 });
	} catch (error) {
		releaseRestoreLock(lock);
		throw error;
	}
	let releaseMembership: (() => void) | undefined;
	try {
		releaseMembership = await acquireMembershipFence();
		try {
			assertRestoreTargetNotLmdb(receipt.database_path, receipt.database);
			assertNoReplicationPeers(receipt.database);
		} catch (error: any) {
			await failAttempt(lock, receipt, error.message, true);
			return false;
		}
		// recovery scans every database root, so it finds a record where configuration no longer looks for the
		// database; installed there, the restore would report success and the database would not load it
		const configured = resolveDatabasePath(receipt.database);
		if (resolve(configured) !== resolve(receipt.database_path)) {
			await failAttempt(
				lock,
				receipt,
				`it was scheduled for ${receipt.database_path}, but this instance now places database '${receipt.database}' at ${configured} (storage.path or databases.${receipt.database}.path changed). This attempt replaced nothing; put the setting back, then finish it with restore_backup resume=true or withdraw it with restore_backup cancel=true`,
				true
			);
			return false;
		}
		const blobRoots = getBlobPathsForDatabaseName(receipt.database);
		const restorableHere = (manifest: BackupManifest) => async () => {
			await assertBlobSnapshotRestorable(receipt.backup_dir, receipt.backup_id!, blobRoots, manifest);
			await assertRestoreDestinationsUsable(receipt.database, receipt.database_path, manifest.blobs ? blobRoots : []);
		};
		let staged: { waived?: string[] } | undefined;
		// A source this instance cannot address is refused ahead of the rollback copy it would waste. A
		// managed manifest that cannot be read yet is left to the full resolution after the copy.
		if (isStagedReceipt(receipt)) {
			const { assertStagedPartsUnlinked, assertStagedRootCount, readStagedRecord } =
				await import('./archiveStaging.ts');
			const record = readStagedRecord(receipt.staging_dir!, receipt.database);
			const check = () => {
				assertStagedRootCount(record, blobRoots);
				assertStagedPartsUnlinked(record);
			};
			if (await refusedForBlobRoots(lock, receipt, check)) return false;
			staged = record;
		} else {
			const early = await readBackupManifest(receipt.backup_dir, receipt.backup_id!).catch(() => null);
			// best effort: only a refusal decides here, anything else is the full check's to report
			const earlyCheck = () =>
				restorableHere(early!)().catch((error) => {
					if (error instanceof ClientError) throw error;
				});
			if (early && (await refusedForBlobRoots(lock, receipt, earlyCheck))) return false;
		}
		if (receipt.state === 'pending' && receipt.retain_previous && receipt.pre_restore_backup_id === undefined) {
			try {
				receipt = await adoptOrTakePreRestoreBackup(lock, receipt);
			} catch (error: any) {
				// a conflict (a busy restore child slot, a held repository or engine lock) means something else holds
				// what the copy needs, which a later attempt may not find
				const cause = error?.cause ?? error;
				if (!error?.preRestoreBackupFailed || cause?.statusCode === 409 || isRocksDbLockError(cause)) throw error;
				// retrying reopens the same directory, so a database the backup cannot read stays unrestorable
				// until the operator chooses to replace it without a copy
				await failAttempt(
					lock,
					receipt,
					`could not take the pre-restore backup (${error?.message ?? error}); to replace '${receipt.database}' without a rollback copy, request it again with retain_previous=false`,
					true
				);
				return false;
			}
		}
		let source: Pick<ApplyOptions, 'manifest' | 'waived'>;
		if (staged) {
			source = { waived: staged.waived ?? [] };
			if (source.waived.length > 0) {
				logger.warn(
					`Restoring database '${receipt.database}' from ${describeRestoreSource(receipt)} with accept_incompatible_backup; waived: ${source.waived.join('; ')}`
				);
			}
		} else {
			source = await resolveCompleteBackup(
				receipt.backup_dir,
				receipt.backup_id,
				receipt.source_database,
				receipt.options.accept_incompatible_backup === true
			);
			if (await refusedForBlobRoots(lock, receipt, restorableHere(source.manifest))) return false;
		}
		receipt = writeRestoreReceipt(lock, { ...receipt, state: 'applying' });
		receipt = await applyProveAndCommit(lock, receipt, {
			manifest: source.manifest,
			blobRoots,
			probe: true,
			acceptUnverifiedBlobs: receipt.options.accept_unverified_blobs === true,
			waived: source.waived,
			checkPeers: false,
		});
		await finishCommittedRestore(lock, receipt);
		logger.notify?.(`Restored database '${receipt.database}' from ${describeRestoreSource(receipt)} at startup`);
		return true;
	} catch (error: any) {
		// past the commit only bookkeeping failed, which the next startup finishes: counted as an attempt, it
		// could turn a published restore terminal and fail its job. The record decides, since the commit can take
		// effect and then throw, and under the lock only the finish removes it.
		const onDisk = readRestoreReceipt(lock.dbPath);
		if (
			onDisk.kind === 'absent' ||
			(onDisk.kind === 'valid' &&
				onDisk.receipt.operation_id === receipt.operation_id &&
				onDisk.receipt.state === 'committed')
		) {
			throw new Error(
				`Restored database '${receipt.database}' from ${describeRestoreSource(receipt)}, but could not finish its record; the next startup finishes it`,
				{ cause: error }
			);
		}
		await failAttempt(
			lock,
			receipt,
			error?.message ?? String(error),
			receipt.attempts >= (receipt.max_attempts ?? DEFAULT_RESTORE_MAX_ATTEMPTS)
		);
		return false;
	} finally {
		releaseMembership?.();
		releaseRestoreLock(lock);
	}
}
