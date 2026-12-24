/**
 * The one protocol every restore route publishes through (online and offline): reserve the target,
 * record a durable decision, apply and prove the restored generation in a bounded child process,
 * commit the decision, then — and only then — clear the marker that keeps the target undiscoverable.
 * Clearing the marker is the publication boundary: before it, any failure leaves the target blocked
 * and rerunnable; after it, the generation is live and is only ever finished, never re-applied. The
 * startup hooks at the end finish what a crash left on the committed side of that boundary. See
 * dataLayer/DESIGN.md.
 */
import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { getEnvironmentData, isMainThread, setEnvironmentData } from 'node:worker_threads';
import { loadRuntimeModule } from '../utility/packageUtils.js';
import { ClientError, ServerError } from '../utility/errors/hdbError.ts';
import * as hdbTerms from '../utility/hdbTerms.ts';
import logger from '../utility/logging/harper_logger.ts';
import { databaseRoots, resetDatabases } from '../resources/databases.ts';
import { isReadOnlyMode } from '../resources/readOnlyMode.ts';
import { acquireMembershipFence, assertNoReplicationPeers } from '../server/replicationMembership.ts';
import { JobCompletion } from '../server/jobs/deferredJobCompletion.ts';
import { pinBackup, readBackupPin, unpinBackup, type BackupPin } from './backupRepository.ts';
import {
	assertBlobSnapshotRestorable,
	assertEngineOnlyRestoreAllowed,
	assertRestoreDestinationsUsable,
} from './blobBackup.ts';
import type { BackupManifest } from './backupManifest.ts';
import {
	RESTORE_META_DIR,
	acquireRestoreLock,
	clearRestoringMarker,
	markRestoreDestructive,
	releaseRestoreLock,
	restoreMarkerPresent,
	type RestoreLock,
} from './restoreMarker.ts';
import {
	RESTORE_RECEIPT_SUFFIX,
	describeRestoreSource,
	inheritedStagingDirs,
	interruptedArchiveRestoreReceipt,
	isStagedReceipt,
	newRestoreReceipt,
	readRestoreReceipt,
	readRestoreReceiptFile,
	receiptBlocksDiscovery,
	removeRestoreReceipt,
	restoreReceiptPath,
	writeRestoreReceipt,
	type RestoreReceipt,
	type RestoreReceiptRead,
	type RestoreRoute,
} from './restoreReceipt.ts';
import { runRestoreChild } from './restoreChildRunner.ts';
import type { RestoreEvidence } from './restoreChildCommands.ts';
import {
	acquireRestoreLockFor,
	assertTargetClaimable,
	beginRestoreForDatabase,
	logCompatibilityWaived,
	resolveCompleteBackup,
	restorePinId,
	restoreSourceHint,
	warnImmutableSource,
	withRepository,
} from './rocksdbBackup.ts';

export interface OnlineRestoreHooks {
	/** Fences blob saves and closes the target on every thread, then proves no handle remains. */
	close(): Promise<void>;
	/** Releases the fence after a failure; `generationReplaced` says whether anything was destroyed. */
	release(generationReplaced: boolean): Promise<void>;
	/** Lets every thread's rescan open the published generation. */
	publish(): Promise<void>;
}

export interface PublishRestoreRequest {
	route: RestoreRoute;
	sourceDatabase: string;
	targetDatabase: string;
	inPlace: boolean;
	backupDir: string;
	databaseDir: string;
	blobRoots: string[];
	requestedBackupId?: number;
	allowEngineOnly: boolean;
	acceptIncompatible: boolean;
	acceptUnverifiedBlobs: boolean;
	immutableSource: boolean;
	/** `routes`: configured routes only — a restore of `system` replaces the node list itself. */
	checkPeers: boolean | 'routes';
	/**
	 * Probe RocksDB's own LOCK from the child before purging: being another process, it sees any handle
	 * still open here — a component that reopened the path — or in a server the offline CLI cannot see.
	 */
	probeEngineLock: boolean;
	jobId?: string;
	requestedBy?: string;
	online?: OnlineRestoreHooks;
	/** A proven staged archive in place of a managed backup: no repository lock, no source pin. */
	staged?: StagedRestoreSource;
}

export interface StagedRestoreSource {
	stagingDir: string;
	restoredFrom: string;
	archiveSha256: string;
	/** The database the archive's manifest names, when it has one. */
	sourceDatabase?: string;
	/** Finish the interrupted archive restore the target's receipt records, instead of starting one. */
	resume?: boolean;
	/** Made with `exclude_blobs`: the swap installs the engine part alone, admitted by `allow_engine_only`. */
	engineOnly?: boolean;
	/** Refuse a target that exists: the archive is a database this node joins with, never a replacement. */
	newDatabaseOnly?: boolean;
}

/**
 * Finishes a receipt that reached `committed`: the generation is already whole, so only bookkeeping
 * remains, each step safe to repeat. Called with the target's lock held. The receipt goes last: until
 * it is gone, a crash re-runs exactly this and nothing else.
 */
export async function finishCommittedRestore(lock: RestoreLock, receipt: RestoreReceipt): Promise<void> {
	publishCommittedRestore(lock, receipt);
	await settleCommittedRestore(lock, receipt);
}

function publishCommittedRestore(lock: RestoreLock, receipt: RestoreReceipt): void {
	clearRestoringMarker(lock);
	releaseReceiptPins(receipt);
}

async function settleCommittedRestore(lock: RestoreLock, receipt: RestoreReceipt): Promise<void> {
	const again = readRestoreReceipt(lock.dbPath);
	if (again.kind !== 'valid' || again.receipt.operation_id !== receipt.operation_id) return;
	if (receipt.job_id) await settleRestoreJob(receipt, hdbTerms.JOB_STATUS_ENUM.COMPLETE);
	// before the receipt, which is what owns the area: a crash in between leaves a receipt with nothing to finish
	await removeReceiptStaging(receipt);
	removeRestoreReceipt(lock, receipt.operation_id);
}

/**
 * The staged archive a receipt owns, with the generation its swap replaced. A published restore removes
 * it before it takes the lock to settle, since deleting a large replaced generation under the lock would
 * hold off every open of the database meanwhile; the settle repeats it, which costs nothing once done.
 */
export async function removeReceiptStaging(receipt: RestoreReceipt): Promise<void> {
	const stagingDirs = [
		...(receipt.superseded_staging_dirs ?? []),
		...(isStagedReceipt(receipt) && receipt.staging_dir ? [receipt.staging_dir] : []),
	];
	if (stagingDirs.length === 0) return;
	try {
		const { keepInstalledCharge, removeStagingArea, stagedAreasOfReceipt } = await import('./archiveStaging.ts');
		for (const stagingDir of stagingDirs) {
			// before the charge takes the record the areas are read from
			const areas = stagedAreasOfReceipt({ ...receipt, staging_dir: stagingDir });
			try {
				await keepInstalledCharge(stagingDir);
			} catch (error) {
				// the record still in the area charges the quota; the startup sweep tries the move again before removing it
				logger.warn(
					`Could not keep the quota charge of the archive restored into '${receipt.database}'; its staging ${stagingDir} is left in place`,
					error
				);
				continue;
			}
			await removeStagingArea(areas);
		}
	} catch (error) {
		logger.warn(`Could not remove the staged archive of the restore of '${receipt.database}'`, error);
	}
}

export function releaseReceiptPins(receipt: RestoreReceipt): void {
	const retire = (pinId: string, heldBy?: number) => {
		try {
			// Only a pin this receipt's backup holds: another restore of the same target pins the same id.
			if (heldBy !== undefined && readBackupPin(receipt.backup_dir, pinId)?.backup_id !== heldBy) return;
			unpinBackup(receipt.backup_dir, pinId);
		} catch (error) {
			logger.error(`Could not release backup pin ${pinId} of the restore of '${receipt.database}'`, error);
		}
	};
	if (typeof receipt.source_pin_id === 'string' && Number.isInteger(receipt.backup_id)) {
		retire(receipt.source_pin_id, receipt.backup_id);
	}
	// immutable_source pins nothing of its own, but still retires what the attempts it took over pinned
	for (const superseded of pinIdsOf(receipt.superseded_pin_ids)) retire(superseded);
	if (typeof receipt.pre_restore_pin_id === 'string') retire(receipt.pre_restore_pin_id);
}

/**
 * The pins an earlier attempt on this target holds on `backupDir`, which a claim taking it over keeps
 * until it commits. Only the earlier receipt's own ids are read, which are unique to its operation, so a
 * repository reached through another path still finds them; the target's deterministic id stands in for a
 * marker that predates receipts.
 */
export function inheritedPins(
	backupDir: string,
	databaseDir: string,
	earlier: RestoreReceipt | undefined
): BackupPin[] {
	const ids = new Set([
		restorePinId(databaseDir),
		...pinIdsOf([earlier?.source_pin_id, earlier?.pre_restore_pin_id, ...pinIdsOf(earlier?.superseded_pin_ids)]),
	]);
	return [...ids].map((id) => readBackupPin(backupDir, id)).filter((pin) => pin !== undefined);
}

function pinIdsOf(ids: unknown): string[] {
	return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
}

export async function settleRestoreJob(receipt: RestoreReceipt, status: string, message?: string): Promise<void> {
	const { updateJob } = await import('../server/jobs/jobs.ts');
	const succeeded = status === hdbTerms.JOB_STATUS_ENUM.COMPLETE;
	await updateJob({
		id: receipt.job_id,
		status,
		message:
			message ??
			(succeeded
				? `Restored database '${receipt.database}' from ${describeRestoreSource(receipt)}`
				: `Restore of database '${receipt.database}' failed: ${receipt.last_error ?? 'unknown error'}`),
		deferred_to: null,
		...(succeeded ? { result: restoreResult(receipt) } : {}),
	});
}

function restoreResult(receipt: RestoreReceipt): Record<string, unknown> {
	const evidence = (receipt.evidence ?? {}) as Partial<RestoreEvidence> & { compatibility_waived?: string[] };
	return {
		database: receipt.database,
		...(receipt.backup_id !== undefined ? { backup_id: receipt.backup_id } : {}),
		...(receipt.restored_from !== undefined ? { restored_from: receipt.restored_from } : {}),
		...(receipt.archive_sha256 !== undefined ? { archive_sha256: receipt.archive_sha256 } : {}),
		...(receipt.database !== receipt.source_database ? { source_database: receipt.source_database } : {}),
		...(receipt.pre_restore_backup_id !== undefined ? { pre_restore_backup_id: receipt.pre_restore_backup_id } : {}),
		...(receipt.route === 'on_restart' && receipt.retain_previous === false ? { retain_previous: false } : {}),
		...(receipt.options.allow_engine_only ? { allow_engine_only: true } : {}),
		...(evidence.compatibility_waived?.length ? { compatibility_waived: evidence.compatibility_waived } : {}),
		...(evidence.tables ? { tables: evidence.tables } : {}),
		...(evidence.blobs ? { blob_integrity: evidence.blobs.blob_integrity } : {}),
		...(receipt.options.accept_unverified_blobs ? { accept_unverified_blobs: true } : {}),
		...(evidence.durability ? { durability: evidence.durability } : {}),
	};
}

/**
 * Before a new claim of a target: a committed receipt an earlier restore left is finished first, so a
 * new restore never starts over a generation whose bookkeeping is still pending. Online, `reload`
 * publishes the generation to every thread before the job row says COMPLETE, as the original restore
 * would have; the claim that follows may refuse the target, so nothing later would reload it.
 */
export async function finishOutstandingRestore(databaseDir: string, reload?: () => Promise<void>): Promise<void> {
	const read = readRestoreReceipt(databaseDir);
	if (read.kind !== 'valid' || read.receipt.state !== 'committed') return;
	let published: RestoreReceipt | undefined;
	const lock = acquireRestoreLockFor(read.receipt.database, databaseDir);
	try {
		const again = readRestoreReceipt(databaseDir);
		if (again.kind === 'valid' && again.receipt.state === 'committed') {
			publishCommittedRestore(lock, again.receipt);
			published = again.receipt;
		}
	} finally {
		releaseRestoreLock(lock);
	}
	if (!published) return;
	try {
		await reload?.();
	} catch (error) {
		logger.error(`Restore of '${published.database}' is published, but not every thread reloaded it`, error);
	}
	await removeReceiptStaging(published);
	const settling = acquireRestoreLockFor(published.database, databaseDir);
	try {
		await settleCommittedRestore(settling, published);
	} finally {
		releaseRestoreLock(settling);
	}
}

/**
 * Under the claim: what an earlier receipt on this target allows; returns the attempt taken over. An archive
 * upload also asks before it is read, where `replacesRestartRestore` is an on_restart request, which may
 * take over a pending restart restore.
 */
export function admitOverEarlierReceipt(
	databaseDir: string,
	databaseName: string,
	route: RestoreRoute,
	{ replacesRestartRestore = false } = {}
): RestoreReceipt | undefined {
	const read = readRestoreReceipt(databaseDir);
	if (read.kind === 'absent') return undefined;
	if (read.kind === 'unreadable') {
		// the path is for an operator on this host; a client gets the operation that removes it
		const remove = route === 'offline' ? restoreReceiptPath(databaseDir) : 'it with restore_backup cancel=true';
		throw new ClientError(
			`Database '${databaseName}' has a restore record that cannot be read (${read.reason}); remove ${remove} before restoring again`,
			409
		);
	}
	const earlier = read.receipt;
	if (earlier.state === 'committed') {
		throw new ClientError(
			`Database '${databaseName}' is finishing an earlier restore; retry once it has been published`,
			409
		);
	}
	// its staging area may hold the only copy of what it began installing, so only it may finish or withdraw
	if (isStagedReceipt(earlier) && earlier.state !== 'terminal') throw interruptedArchiveRestore(databaseName, earlier);
	// a terminal restart restore is no longer scheduled, so any restore may take its target over
	if (earlier.route === 'on_restart' && earlier.state !== 'terminal' && !replacesRestartRestore) {
		const pending = `Database '${databaseName}' has a pending restart restore (job ${earlier.job_id ?? earlier.operation_id}, ${earlier.state})`;
		throw new ClientError(
			route === 'offline'
				? `${pending}, which runs when Harper starts; to restore now instead, first withdraw it with restore_backup cancel=true`
				: `${pending}; use restore_backup resume=true, cancel=true, or another backup_id with on_restart=true`,
			409
		);
	}
	// A failed online or offline attempt: its marker (kept by the claim) blocks the target, and this
	// claim takes it over exactly as a rerun took over the marker before receipts existed.
	return earlier;
}

export function interruptedArchiveRestore(databaseName: string, earlier: RestoreReceipt): ClientError {
	const job = `job ${earlier.job_id ?? earlier.interrupted_job_id ?? earlier.operation_id}`;
	const what =
		earlier.state === 'pending'
			? `a restore from an archive scheduled for the next startup (${job})`
			: `an interrupted restore from an archive (${job}, ${earlier.state})`;
	return new ClientError(
		`Database '${databaseName}' has ${what}; finish it with restore_backup resume=true or withdraw it with cancel=true`,
		409
	);
}

/** The backup a restore reads: the requested id, or the latest complete one, with its blob snapshot restorable here. */
async function resolveRestoreSource(
	request: PublishRestoreRequest
): Promise<{ backupId: number; manifest: BackupManifest; waived: string[] }> {
	let selected: Awaited<ReturnType<typeof resolveCompleteBackup>>;
	try {
		selected = await resolveCompleteBackup(
			request.backupDir,
			request.requestedBackupId,
			request.sourceDatabase,
			request.acceptIncompatible
		);
	} catch (error) {
		throw restoreSourceHint(error, request.sourceDatabase, request.requestedBackupId);
	}
	await assertBlobSnapshotRestorable(request.backupDir, selected.backupId, request.blobRoots, selected.manifest);
	return selected;
}

export async function publishRestore(request: PublishRestoreRequest): Promise<Record<string, unknown> | JobCompletion> {
	const releaseMembership = request.checkPeers ? await acquireMembershipFence() : undefined;
	let result: Record<string, unknown>;
	try {
		if (request.checkPeers) assertNoReplicationPeers(request.targetDatabase, request.checkPeers === 'routes');
		await finishOutstandingRestore(request.databaseDir, request.online && (() => request.online!.publish()));
		result = await publishUnderFence(request);
	} catch (error) {
		// a takeover that failed before replacing anything has removed the record that kept components off
		if (request.online && restoreSafeModeLifted()) error.afterRecorded = await drainedRestart();
		throw error;
	} finally {
		releaseMembership?.();
	}
	if (!request.online || !restoreSafeModeLifted()) return result;
	return new JobCompletion({ ...result, restarting: true }, await drainedRestart());
}

async function drainedRestart(): Promise<() => void> {
	return (await import('./restoreIntent.ts')).requestDrainedRestart;
}

interface ClaimedRestore {
	lock: RestoreLock;
	receipt: RestoreReceipt;
	apply: Pick<ApplyOptions, 'manifest' | 'waived'>;
	/** A source pin this claim minted, which a failure before destruction removes again. */
	mintedPinId?: string;
}

async function publishUnderFence(request: PublishRestoreRequest): Promise<Record<string, unknown>> {
	const claimed = request.staged ? await claimStagedSource(request) : await claimManagedSource(request);
	return applyAndPublish(request, claimed);
}

/**
 * The claim of a staged archive: the staged proof already ran, so only the receipt is new. The target's
 * repository is still its `backup_dir`, where a rollback copy and an earlier attempt's pins live.
 */
async function claimStagedSource(request: PublishRestoreRequest): Promise<ClaimedRestore> {
	const { databaseDir, targetDatabase, backupDir } = request;
	const staged = request.staged!;
	const { isEngineOnly, readStagedRecord } = await import('./archiveStaging.ts');
	const record = readStagedRecord(staged.stagingDir, targetDatabase);
	if (record.state !== 'proven') throw new Error('The staged archive has not been proven');
	let receipt!: RestoreReceipt;
	const lock = beginRestoreForDatabase(databaseDir, targetDatabase, staged.stagingDir, (_preexisting, claimLock) => {
		if (staged.resume) {
			const read = readRestoreReceipt(databaseDir);
			const earlier = read.kind === 'valid' ? read.receipt : undefined;
			if (!earlier || !interruptedArchiveRestoreReceipt(earlier) || earlier.staging_dir !== staged.stagingDir) {
				throw new ClientError(`Database '${targetDatabase}' has no interrupted archive restore to resume`, 404);
			}
			receipt = writeRestoreReceipt(claimLock, {
				...earlier,
				route: request.route,
				job_id: request.jobId,
				...(request.jobId === undefined && earlier.job_id ? { interrupted_job_id: earlier.job_id } : {}),
				attempts: earlier.attempts + 1,
				last_error: undefined,
			});
			return;
		}
		if (staged.newDatabaseOnly && existsSync(databaseDir))
			throw new ClientError(`Database '${targetDatabase}' was created while its snapshot was restored`, 409);
		const earlier = admitOverEarlierReceipt(databaseDir, targetDatabase, request.route);
		// retired once this attempt commits, marker or not: a terminal receipt left none and still holds pins
		const supersededPinIds = inheritedPins(backupDir, databaseDir, earlier).map((pin) => pin.pin_id);
		receipt = writeRestoreReceipt(claimLock, {
			...newRestoreReceipt({
				route: request.route,
				state: 'applying',
				database: targetDatabase,
				database_path: databaseDir,
				source_database: record.manifest?.database ?? targetDatabase,
				backup_dir: backupDir,
				source_kind: 'staged_tree',
				staging_dir: staged.stagingDir,
				restored_from: staged.restoredFrom,
				archive_sha256: staged.archiveSha256,
				job_id: request.jobId,
				requested_by: request.requestedBy,
				options: {
					accept_unverified_blobs: request.acceptUnverifiedBlobs,
					...(isEngineOnly(record) ? { allow_engine_only: true } : {}),
					accept_incompatible_backup: request.acceptIncompatible,
				},
			}),
			...(earlier?.route === 'on_restart' || earlier?.superseded_from ? { superseded_from: earlier.operation_id } : {}),
			...(supersededPinIds.length > 0 ? { superseded_pin_ids: supersededPinIds } : {}),
			...inheritedStagingDirs(earlier),
			attempts: 1,
		});
	});
	if (record.waived.length > 0) {
		logger.warn(
			`Restoring database '${targetDatabase}' from ${describeRestoreSource(receipt)} with accept_incompatible_backup; waived: ${record.waived.join('; ')}`
		);
	}
	return { lock, receipt, apply: { waived: record.waived } };
}

async function claimManagedSource(request: PublishRestoreRequest): Promise<ClaimedRestore> {
	const { backupDir, databaseDir, targetDatabase, sourceDatabase } = request;
	let pinId = request.immutableSource ? undefined : restorePinId(databaseDir);
	let minted = false;
	if (request.immutableSource) warnImmutableSource(targetDatabase, backupDir);
	let receipt!: RestoreReceipt;
	const { lock, backupId, manifest, waived } = await withRepository(request.immutableSource)(
		backupDir,
		sourceDatabase,
		async () => {
			const selected = await resolveRestoreSource(request);
			assertEngineOnlyRestoreAllowed(targetDatabase, {
				backupHasBlobs: selected.manifest.blobs,
				allowEngineOnly: request.allowEngineOnly,
			});
			await assertRestoreDestinationsUsable(
				targetDatabase,
				databaseDir,
				selected.manifest.blobs ? request.blobRoots : []
			);
			const claimed = beginRestoreForDatabase(databaseDir, targetDatabase, backupDir, (preexisting, claimLock) => {
				const earlier = admitOverEarlierReceipt(databaseDir, targetDatabase, request.route);
				assertTargetClaimable(
					{
						databaseDir,
						databaseName: targetDatabase,
						inPlace: request.inPlace,
						blobRoots: selected.manifest.blobs ? request.blobRoots : [],
					},
					backupDir,
					preexisting
				);
				const fresh = newRestoreReceipt({
					route: request.route,
					state: 'applying',
					database: targetDatabase,
					database_path: databaseDir,
					source_database: sourceDatabase,
					backup_dir: backupDir,
					backup_id: selected.backupId,
					job_id: request.jobId,
					requested_by: request.requestedBy,
					options: {
						accept_unverified_blobs: request.acceptUnverifiedBlobs,
						allow_engine_only: request.allowEngineOnly,
						accept_incompatible_backup: request.acceptIncompatible,
					},
				});
				// An interrupted attempt's source stays pinned until this one proves its own: until then the
				// earlier backup may be the blocked database's only usable recovery source. A pin on this
				// attempt's own backup is reused; the rest are retired once this attempt commits.
				const held = preexisting || earlier ? inheritedPins(backupDir, databaseDir, earlier) : [];
				const same = pinId ? held.find((pin) => pin.backup_id === selected.backupId) : undefined;
				const supersededPinIds = held.filter((pin) => pin !== same).map((pin) => pin.pin_id);
				if (pinId) {
					if (same) pinId = same.pin_id;
					else if (held.length > 0) pinId = `${pinId}-${fresh.operation_id}`;
					minted = !same;
					pinBackup(backupDir, pinId, selected.backupId, `restore of database '${targetDatabase}'`, databaseDir);
				}
				receipt = writeRestoreReceipt(claimLock, {
					...fresh,
					// taking over a restart restore keeps its trail, so safe mode still covers the target if this fails
					...(earlier?.route === 'on_restart' || earlier?.superseded_from
						? { superseded_from: earlier.operation_id }
						: {}),
					...(pinId !== undefined ? { source_pin_id: pinId } : {}),
					...(supersededPinIds.length > 0 ? { superseded_pin_ids: supersededPinIds } : {}),
					...inheritedStagingDirs(earlier),
					attempts: 1,
				});
			});
			return { lock: claimed, ...selected };
		}
	);
	logCompatibilityWaived(targetDatabase, backupId, manifest, waived);
	return { lock, receipt, apply: { manifest, waived }, mintedPinId: minted ? pinId : undefined };
}

async function applyAndPublish(
	request: PublishRestoreRequest,
	claimed: ClaimedRestore
): Promise<Record<string, unknown>> {
	const { databaseDir, targetDatabase } = request;
	const { lock } = claimed;
	let { receipt } = claimed;
	let destructionStarted = false;
	try {
		await request.online?.close();
		receipt = await applyProveAndCommit(lock, receipt, {
			...claimed.apply,
			blobRoots: request.blobRoots,
			probe: request.probeEngineLock,
			acceptUnverifiedBlobs: request.acceptUnverifiedBlobs,
			checkPeers: request.checkPeers,
			onDestruction: () => {
				destructionStarted = true;
			},
		});
	} catch (error: any) {
		// a resumed receipt was there before this attempt, so the attempt's failure leaves it to be resumed again
		const kept = destructionStarted || lock.preexisting || request.staged?.resume === true;
		await abandonOrRelease(lock, receipt, request, claimed.mintedPinId, { destructionStarted, kept }, error);
		if (kept) {
			// with no marker the kept claim lasts only until startup drops it (`dropAbandonedClaim`)
			const recover = !isStagedReceipt(receipt)
				? 'rerun restore_backup to recover'
				: restoreMarkerPresent(databaseDir)
					? 'restore_backup resume=true to recover'
					: 'nothing was replaced; restore_backup resume=true tries again, and the next writable Harper startup withdraws it';
			throw withRecoveryGuidance(
				error,
				`Restore of database '${targetDatabase}' from ${describeRestoreSource(receipt)} failed (${recover}): ${error.message}`
			);
		}
		throw error;
	}
	try {
		clearRestoringMarker(lock);
	} catch (error) {
		// The committed receipt survives either way, so the next claim or startup finishes the rest. Only a
		// cleared marker means the restore is published; if it is still there, this restore has not been.
		if (restoreMarkerPresent(databaseDir)) {
			// the marker still blocks the database, so lifting the fence admits no saves; keeping it would
			// carry the replaced generation's queued unlinks into whatever restore runs next
			await releaseFence(request, true);
			throw new Error(
				`Restore of database '${targetDatabase}' was applied and proven but could not be published; it is published by the next restore_backup of it or the next restart`,
				{ cause: error }
			);
		}
		logger.error(`Restore of '${targetDatabase}' is published, but flushing the cleared marker failed`, error);
	} finally {
		releaseReceiptPins(receipt);
		releaseRestoreLock(lock);
	}
	// the job row says COMPLETE only once the reload broadcast has returned, so a client that polls the
	// job finds the restored generation; the receipt stays until then, and a crash here settles the job
	// at the next claim or startup
	try {
		await request.online?.publish();
	} catch (error) {
		logger.error(`Restore of '${targetDatabase}' is published, but not every thread reloaded it`, error);
	}
	await removeReceiptStaging(receipt);
	try {
		const settling = acquireRestoreLock(databaseDir);
		try {
			await settleCommittedRestore(settling, receipt);
		} finally {
			releaseRestoreLock(settling);
		}
	} catch (error) {
		logger.error(`Restore of '${targetDatabase}' is published, but finishing its record failed`, error);
	}
	return {
		...restoreResult(receipt),
		...(request.route === 'offline' ? { restored_to: databaseDir } : {}),
		...(request.immutableSource ? { immutable_source: true } : {}),
	};
}

/**
 * Adds recovery guidance without losing what a caller branches on: the client status and the phase. It
 * has a status either way, since the CLI prints an error without one as a stack trace of this wrapper.
 */
function withRecoveryGuidance(error: any, message: string): Error {
	const wrapped: any =
		error?.statusCode >= 400 && error.statusCode < 500
			? new ClientError(message, error.statusCode)
			: new ServerError(message, error?.statusCode);
	wrapped.cause = error;
	if (error?.phase !== undefined) wrapped.phase = error.phase;
	return wrapped;
}

export interface ApplyOptions {
	/** Absent for a staged archive, whose staged proof recorded what it holds. */
	manifest?: BackupManifest;
	blobRoots: string[];
	probe: boolean;
	acceptUnverifiedBlobs: boolean;
	waived: string[];
	checkPeers: boolean | 'routes';
	/** Runs once the child has announced the purge and the marker is published. */
	onDestruction?: () => void;
}

/**
 * The part of the protocol every route shares, over a receipt the caller already wrote and a lock it
 * holds: the child applies and proves the backup, the marker is published when the child announces the
 * purge, peers are re-checked, and the receipt moves to `committed`. Publication is the caller's.
 */
export async function applyProveAndCommit(
	lock: RestoreLock,
	receipt: RestoreReceipt,
	options: ApplyOptions
): Promise<RestoreReceipt> {
	const evidence = await runRestoreChild<RestoreEvidence>(
		'apply-and-prove',
		{
			operationId: receipt.operation_id,
			databaseName: receipt.database,
			sourceDatabase: receipt.source_database,
			databasePath: receipt.database_path,
			backupDir: receipt.backup_dir,
			backupId: receipt.backup_id,
			manifest: options.manifest,
			sourceKind: receipt.source_kind,
			stagingDir: receipt.staging_dir,
			blobRoots: options.blobRoots,
			probe: options.probe,
			interrupted: lock.preexisting,
			acceptUnverifiedBlobs: options.acceptUnverifiedBlobs,
		},
		{
			databasePath: receipt.database_path,
			receipt: { databasePath: receipt.database_path, operationId: receipt.operation_id, attempt: receipt.attempts },
			beforeDestruction: () => {
				markRestoreDestructive(lock);
				options.onDestruction?.();
			},
		}
	);
	if (options.checkPeers) assertNoReplicationPeers(receipt.database, options.checkPeers === 'routes');
	return writeRestoreReceipt(lock, {
		...receipt,
		state: 'committed',
		evidence: { ...evidence, ...(options.waived.length > 0 ? { compatibility_waived: options.waived } : {}) },
	});
}

/**
 * A failure before the publication boundary. After destruction began, or over a target an earlier
 * attempt had already marked, the marker, pin and receipt all stay: the target is blocked and the
 * rerun has its source. A resumed receipt stays too, still reserving a target nothing has touched, as
 * it did before the resume. Otherwise the claim is this attempt's own, and it is released whole.
 */
async function abandonOrRelease(
	lock: RestoreLock,
	receipt: RestoreReceipt,
	request: PublishRestoreRequest,
	pinId: string | undefined,
	{ destructionStarted, kept }: { destructionStarted: boolean; kept: boolean },
	error: any
): Promise<void> {
	if (kept) {
		try {
			// published by this attempt, whose child was never told to proceed: it marks nothing
			if (!destructionStarted && !lock.preexisting) clearRestoringMarker(lock);
		} catch (markerError) {
			logger.error(`Could not clear the marker of the failed restore of '${request.targetDatabase}'`, markerError);
		}
		try {
			// a pin minted for a backup that never touched the target protects nothing the rerun needs
			if (!destructionStarted && pinId && receipt.source_pin_id === pinId) {
				unpinBackup(request.backupDir, pinId);
				receipt = { ...receipt, source_pin_id: undefined };
			}
			writeRestoreReceipt(lock, { ...receipt, last_error: error?.message ?? String(error) });
		} catch (recordError) {
			logger.error(`Could not record the failed restore of '${request.targetDatabase}'`, recordError);
		}
		releaseRestoreLock(lock);
		await releaseFence(request, destructionStarted || lock.preexisting);
		return;
	}
	try {
		clearRestoringMarker(lock);
		// nothing marked or replaced the target, so neither this claim's pin nor those it took over protect
		// anything. Pins before the receipt: only the receipt names the minted and inherited ids, and an
		// applying, marker-less receipt left behind is dropped at startup (`dropAbandonedClaim`).
		releaseReceiptPins(receipt);
		removeRestoreReceipt(lock, receipt.operation_id);
	} catch (cleanupError) {
		logger.error(`Could not release the claim of the failed restore of '${request.targetDatabase}'`, cleanupError);
	} finally {
		releaseRestoreLock(lock);
	}
	await releaseFence(request, false);
	// what the removed receipt inherited has no other owner; its own staging is its creator's to remove
	if (receipt.superseded_staging_dirs?.length) await removeReceiptStaging({ ...receipt, staging_dir: undefined });
}

async function releaseFence(request: PublishRestoreRequest, generationReplaced: boolean): Promise<void> {
	try {
		await request.online?.release(generationReplaced);
	} catch (error) {
		logger.error(`Could not release the blob fence after a failed restore of '${request.targetDatabase}'`, error);
	}
}

// --- startup: finishing what a crash left on the committed side of the boundary ---

interface ScannedReceipt {
	file: string;
	read: RestoreReceiptRead;
}

export function scanRestoreReceipts(roots: string[] = databaseRoots()): ScannedReceipt[] {
	const scanned: ScannedReceipt[] = [];
	for (const root of roots) {
		const metaDir = join(root, RESTORE_META_DIR);
		if (!existsSync(metaDir)) continue;
		for (const name of readdirSync(metaDir)) {
			if (!name.endsWith(RESTORE_RECEIPT_SUFFIX)) continue;
			const file = join(metaDir, name);
			scanned.push({ file, read: readRestoreReceiptFile(file) });
		}
	}
	return scanned;
}

/** A copied root's receipt still names the original database path. */
function scannedDatabasePath(file: string, receipt: RestoreReceipt): string {
	return join(dirname(dirname(file)), basename(receipt.database_path));
}

/** An online or offline attempt that did not commit leaves its job to the process that ran it, or to the sweep. */
function receiptSettlesJob(receipt: RestoreReceipt): boolean {
	return Boolean(receipt.job_id) && (receipt.route === 'on_restart' || receipt.state === 'committed');
}

export function jobsOwnedByRestoreReceipts(scanned: ScannedReceipt[] = scanRestoreReceipts()): Set<string> {
	const owned = new Set<string>();
	for (const { read } of scanned) {
		if (read.kind === 'valid' && receiptSettlesJob(read.receipt)) owned.add(read.receipt.job_id!);
	}
	return owned;
}

export function restoreReceiptOwnsJob(jobId: string): boolean {
	return jobsOwnedByRestoreReceipts().has(jobId);
}

/**
 * What to tell the job of an archive restore that stopped after its claim, by job id. Its receipt does
 * not settle the job, but it outlives it and refuses the operation run again, so the job says what does
 * move it.
 */
export function interruptedArchiveRestoreJobs(scanned: ScannedReceipt[] = scanRestoreReceipts()): Map<string, string> {
	const guidance = new Map<string, string>();
	for (const { read } of scanned) {
		if (read.kind !== 'valid' || !interruptedArchiveRestoreReceipt(read.receipt)) continue;
		const { database, database_path, job_id, interrupted_job_id } = read.receipt;
		const actions = `finish it with restore_backup database=${database} resume=true, or withdraw it with cancel=true`;
		// with no marker the claim lasts only until startup drops it (`dropAbandonedClaim`)
		const message = restoreMarkerPresent(database_path)
			? `Its restore of database '${database}' from an archive is unfinished: ${actions}.`
			: `Its restore of database '${database}' from an archive stopped before replacing anything: ${actions}, as the next writable Harper startup also does.`;
		for (const jobId of [job_id, interrupted_job_id]) if (jobId) guidance.set(jobId, message);
	}
	return guidance;
}

/**
 * Finishes committed receipts that need nothing but files — no job row to settle — before anything
 * opens a database. An offline restore of `system` that committed and then crashed would otherwise
 * leave startup refusing a `system` it cannot load.
 */
export async function finishCommittedRestoresBeforeStartup(roots?: string[]): Promise<void> {
	if (isReadOnlyMode()) {
		for (const { file, read } of scanRestoreReceipts(roots)) {
			if (read.kind !== 'valid') continue;
			const receipt = { ...read.receipt, database_path: scannedDatabasePath(file, read.receipt) };
			const { database, database_path, route, state } = receipt;
			if (
				(database === 'system' && state === 'committed' && restoreMarkerPresent(database_path)) ||
				claimAbandonedBeforeDestruction(receipt)
			) {
				logger.error(
					`Read-only mode: skipping pre-startup restore settlement for '${database}' (${route}, ${state}); a writable boot is required before '${database}' can load`
				);
			}
		}
		return;
	}
	for (const { read } of scanRestoreReceipts(roots)) {
		if (read.kind !== 'valid') continue;
		try {
			if (read.receipt.state === 'committed' && !read.receipt.job_id) await finishWithLock(read.receipt);
			else if (claimAbandonedBeforeDestruction(read.receipt)) dropAbandonedClaim(read.receipt);
		} catch (error) {
			logger.error(`Could not settle the restore record of '${read.receipt.database}' before startup`, error);
		}
	}
}

/**
 * A restore whose process died before its child announced the purge: the marker is published before
 * anything is destroyed, so with none present the database was never touched, and its receipt must
 * not keep it reserved.
 */
function claimAbandonedBeforeDestruction(receipt: RestoreReceipt): boolean {
	// a restart restore's receipt is its request, kept until it publishes, fails for good, or is cancelled
	return receipt.route !== 'on_restart' && receipt.state === 'applying' && !restoreMarkerPresent(receipt.database_path);
}

function dropAbandonedClaim(receipt: RestoreReceipt): boolean {
	let lock: RestoreLock;
	try {
		lock = acquireRestoreLock(receipt.database_path);
	} catch {
		return false; // held: a restore is running, so this is not an abandoned claim
	}
	try {
		const again = readRestoreReceipt(receipt.database_path);
		if (
			again.kind !== 'valid' ||
			again.receipt.operation_id !== receipt.operation_id ||
			!claimAbandonedBeforeDestruction(again.receipt)
		)
			return false;
		releaseReceiptPins(receipt);
		removeRestoreReceipt(lock, receipt.operation_id);
		logger.warn(
			`Dropped the claim of a restore of '${receipt.database}' that stopped before replacing anything; the database loads as it was`
		);
		return true;
	} finally {
		releaseRestoreLock(lock);
	}
}

async function finishWithLock(receipt: RestoreReceipt): Promise<void> {
	const lock = acquireRestoreLock(receipt.database_path);
	try {
		const again = readRestoreReceipt(receipt.database_path);
		if (
			again.kind === 'valid' &&
			again.receipt.operation_id === receipt.operation_id &&
			again.receipt.state === 'committed'
		) {
			await finishCommittedRestore(lock, again.receipt);
		}
	} finally {
		releaseRestoreLock(lock);
	}
}

let startupRecovery: Promise<Set<string>> | undefined;
// Threads started after recovery inherit it, job workers included; a relaunched process starts without it.
const HELD_AT_BOOT_KEY = 'harper.restoresHeldAtBoot';

export function resetStartupRecoveryForTesting(): void {
	startupRecovery = undefined;
	setEnvironmentData(HELD_AT_BOOT_KEY, undefined);
}

export function restoreSafeModeLatched(): boolean {
	return process.env.HARPER_SAFE_MODE === 'restore-unpublished';
}

/**
 * Whether this boot started without the database because a restore record reserved it, so the components that
 * use it loaded without it and only a restart loads them.
 */
export function restoreHeldAtBoot(databaseDir: string): boolean {
	const held = getEnvironmentData(HELD_AT_BOOT_KEY);
	// recovery did not finish, so what it held is unknown; startup latched restore safe mode for the same reason
	if (!Array.isArray(held)) return restoreSafeModeLatched();
	return held.includes(resolve(restoreReceiptPath(databaseDir)));
}

/**
 * Startup only, once per process: `loadRootComponents` also runs on every worker-replacing reload,
 * while the old workers still hold the databases. Resolves to the job ids a restore receipt still owns,
 * for the interrupted-job sweep to leave alone. Later calls get the same outcome — the same set, or the
 * same failure, so a retried sweep never sees an empty set in place of one that could not be read.
 */
export function recoverRestoresAtStartup(): Promise<Set<string>> {
	return (startupRecovery ??= recoverRestoresOnce());
}

function describePendingRestores(scanned: ScannedReceipt[]): string[] {
	const pending: string[] = [];
	for (const { file, read } of scanned) {
		if (read.kind === 'absent') continue;
		if (read.kind === 'unreadable')
			pending.push(`${file} (unreadable, so it needs cancel=true, then a restore if still blocked: ${read.reason})`);
		else if (read.receipt.state === 'terminal') {
			const databasePath = scannedDatabasePath(file, read.receipt);
			pending.push(
				`'${read.receipt.database}' (${read.receipt.route}, terminal, so it needs another restore${restoreMarkerPresent(databasePath) ? '' : ' or cancel=true'})`
			);
		} else pending.push(`'${read.receipt.database}' (${read.receipt.route}, ${read.receipt.state})`);
	}
	return pending;
}

async function recoverRestoresOnce(): Promise<Set<string>> {
	if (isReadOnlyMode()) {
		const scanned = scanRestoreReceipts();
		const pending = describePendingRestores(scanned);
		if (pending.length > 0) {
			logger.warn(
				`Read-only mode: skipping startup restore recovery for ${pending.join(', ')}; restore recovery is deferred to the next writable boot`
			);
		}
		setEnvironmentData(
			HELD_AT_BOOT_KEY,
			scanned.filter(({ read }) => receiptBlocksDiscovery(read)).map(({ file }) => resolve(file))
		);
		return jobsOwnedByRestoreReceipts(scanned);
	}
	const owned = new Set<string>();
	let published = false;
	for (const { file, read } of scanRestoreReceipts()) {
		if (read.kind === 'absent') continue;
		if (read.kind === 'unreadable') {
			logger.error(`Restore record ${file} cannot be read (${read.reason}); its database stays unloaded`);
			continue;
		}
		const receipt = read.receipt;
		try {
			if (receipt.state === 'committed') {
				await finishWithLock(receipt);
				published = true;
			} else if (receipt.route === 'on_restart' && receipt.state !== 'terminal') {
				const { runRestartAttempt } = await import('./restoreIntent.ts');
				if (await runRestartAttempt(receipt)) published = true;
				// still scheduled, so its job is the receipt's; a terminal one already settled its job as failed
				else if (receipt.job_id && restartRestoreStillScheduled(receipt)) owned.add(receipt.job_id);
			} else if (receipt.route === 'on_restart' && receipt.job_id) {
				// terminal: the job failed when the receipt did, but that settle may not have landed
				await settleRestoreJob(receipt, hdbTerms.JOB_STATUS_ENUM.ERROR);
			} else if (claimAbandonedBeforeDestruction(receipt) && dropAbandonedClaim(receipt)) {
				// the pre-startup pass can find the lock still held by an exiting predecessor or orphaned child
				published = true;
			}
		} catch (error) {
			logger.error(`Could not recover the restore of '${receipt.database}'`, error);
			if (receiptSettlesJob(receipt)) owned.add(receipt.job_id!);
			// a failure after its commit may already have published; rescanning a still-blocked name is harmless
			published = true;
		}
	}
	if (published) resetDatabases();
	const scanned = scanRestoreReceipts();
	setEnvironmentData(
		HELD_AT_BOOT_KEY,
		scanned.filter(({ read }) => receiptBlocksDiscovery(read)).map(({ file }) => resolve(file))
	);
	await sweepArchiveStaging();
	// a receipt withdrawn while a later one recovered no longer owns its job
	const stillOwned = jobsOwnedByRestoreReceipts(scanned);
	return new Set([...owned].filter((jobId) => stillOwned.has(jobId)));
}

/** After recovery has settled every receipt it can: what archive restores of an earlier process left. */
async function sweepArchiveStaging(): Promise<void> {
	try {
		const { releaseStaleExtractionLock, watchExtractionLockOwners } = await import('./archiveExtractionLock.ts');
		await releaseStaleExtractionLock();
		if (isMainThread) watchExtractionLockOwners(loadRuntimeModule('server/threads/manageThreads').onThreadExit);
		const { sweepStagingAtStartup } = await import('./archiveStaging.ts');
		const removed = sweepStagingAtStartup();
		if (removed.length > 0) logger.info(`Removed ${removed.length} restore staging area(s) an earlier process left`);
	} catch (error) {
		logger.error('Could not sweep restore staging at startup', error);
	}
}

function restartRestoreStillScheduled(receipt: RestoreReceipt): boolean {
	const read = readRestoreReceipt(receipt.database_path);
	return (
		read.kind === 'valid' && read.receipt.operation_id === receipt.operation_id && read.receipt.state !== 'terminal'
	);
}

/**
 * Whether this boot latched restore safe mode and no restore keeps components off any longer: the latch holds
 * on every thread until a restart. Unknown counts as lifted, since the next boot decides again.
 */
function restoreSafeModeLifted(): boolean {
	if (!restoreSafeModeLatched()) return false;
	try {
		return unpublishedRestoreBlocksComponents() === undefined;
	} catch (error) {
		logger.error(
			'Could not tell whether a restore still keeps components off; restarting so the next boot decides',
			error
		);
		return true;
	}
}

/**
 * Whether this boot must start without components: a restart restore that ran out of attempts, one
 * that began replacing its target and has not published, or one holding a rollback copy it has not yet
 * applied over. The restart route exists because a component opens the database itself, and such a
 * component ignores the restoring marker, so it could serve or write the unproved generation, or write
 * to the live one after its rollback copy was taken, which the next attempt would replace uncaptured.
 */
export function unpublishedRestoreBlocksComponents(): string | undefined {
	const blocker = restoreKeepingComponentsOff();
	return blocker && ('database' in blocker ? blocker.database : blocker.file);
}

/** As `unpublishedRestoreBlocksComponents`, telling a database a client may be told from a file it may not. */
export function restoreKeepingComponentsOff(): { database: string } | { file: string } | undefined {
	// a marker alone, as older versions leave one, blocks only its own database
	for (const { file, read } of scanRestoreReceipts()) {
		// what an unreadable record would have restored, or how far, is unknown
		if (read.kind === 'unreadable') return { file };
		if (read.kind !== 'valid') continue;
		const { receipt } = read;
		if (receipt.route !== 'on_restart' && !receipt.superseded_from) continue;
		if (receipt.state === 'terminal') return { database: receipt.database };
		if (
			receipt.state !== 'committed' &&
			(restoreMarkerPresent(receipt.database_path) ||
				receipt.pre_restore_backup_id !== undefined ||
				// a copy taken but not yet recorded is adopted by the next attempt all the same
				receipt.pre_restore_started_at !== undefined)
		)
			return { database: receipt.database };
	}
	return undefined;
}
