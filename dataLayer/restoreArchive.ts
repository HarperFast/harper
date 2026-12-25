/**
 * `restore_backup` from a `get_backup` archive. The upload is extracted as it arrives, beside each
 * destination, proven where it sits while the target still serves, and installed by rename through the
 * restore publication protocol. See dataLayer/DESIGN.md.
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Readable } from 'node:stream';
import { ClientError } from '../utility/errors/hdbError.ts';
import { JobCompletion } from '../server/jobs/deferredJobCompletion.ts';
import logger from '../utility/logging/harper_logger.ts';
import { OPERATIONS_ENUM } from '../utility/hdbTerms.ts';
import { getDatabases, resolveDatabasePath } from '../resources/databases.ts';
import { readSnapshotJoin, type SnapshotJoinIdentity } from '../resources/auditStore.ts';
import { getBlobPathsForDatabaseName } from '../resources/blob.ts';
import { assertNoReplicationPeers } from '../server/replicationMembership.ts';
import { extractArchiveStream } from './archiveExtraction.ts';
import { acquireExtractionLock, receiptHoldsStaging } from './archiveExtractionLock.ts';
import { holdOfflineArchiveRestore } from './offlineRestoreLock.ts';
import {
	archiveRouter,
	assertRocksDestination,
	assertUploadFits,
	createStagingAreas,
	isEngineOnly,
	mintStagingId,
	planStaging,
	readStagedRecord,
	removeStagingArea,
	stagedAreas,
	sampleQuotaWrites,
	stagedAreasOfReceipt,
	stagingBudgets,
	QUOTA_BUDGET,
	stagingDirFor,
	withIdentities,
	writeStagedRecord,
	type StagedRecord,
} from './archiveStaging.ts';
import type { BackupArchiveManifest } from './backupArchiveManifest.ts';
import { AcquisitionScope, ArchiveAcquisition } from './archiveSources/scope.ts';
import { interruptedArchiveRestoreReceipt, readRestoreReceipt } from './restoreReceipt.ts';
import { runRestoreChild } from './restoreChildRunner.ts';
import { acquireRestoreLock, releaseRestoreLock, type RestoreLock } from './restoreMarker.ts';
import {
	admitOverEarlierReceipt,
	finishOutstandingRestore,
	publishRestore,
	type StagedRestoreSource,
	scanRestoreReceipts,
} from './restorePublication.ts';
import {
	backupDirForDatabase,
	getDatabaseName,
	readRestoreRequest,
	requireRocksRootStore,
	requireSuperUser,
	restoreTargetDir,
	validateDatabaseName,
} from './rocksdbBackup.ts';
import { currentJobId, jobStagingId, unfinishedJobsOwnedHere } from '../server/jobs/jobOwnership.ts';

const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
// an archive names no source database, and resume/cancel act on a record, not an upload
const NOT_WITH_AN_ARCHIVE: Record<string, string> = {
	backup_id: `'backup_id' names a managed backup; omit it when restoring an archive`,
	immutable_source: `'immutable_source' applies to a backup repository, not an archive`,
	target_database: `an archive restores into 'database', which may be a new database; omit 'target_database'`,
	resume: `'resume' finishes an interrupted restore from its record; send it without an archive`,
	cancel: `'cancel' withdraws a restore by its record; send it without an archive`,
	staging_id: `'staging_id' is set by the server`,
	archive_source: `'archive_source' is set by the server; name where to pull the archive from as 'source'`,
};

export interface ArchiveRestoreOptions {
	databaseName: string;
	onRestart: boolean;
	retainPrevious: boolean;
	acceptIncompatible: boolean;
	acceptUnverifiedBlobs: boolean;
	/** Admit an archive made with `exclude_blobs`, restoring its records over the blob files already here. */
	allowEngineOnly: boolean;
	sha256?: string;
}

export function readArchiveRestoreOptions(request: any, { offline = false } = {}): ArchiveRestoreOptions {
	for (const [field, message] of Object.entries(NOT_WITH_AN_ARCHIVE)) {
		if (request[field] !== undefined) throw new ClientError(message);
	}
	const { databaseName, onRestart, retainPrevious, acceptIncompatible, acceptUnverifiedBlobs, allowEngineOnly } =
		readRestoreRequest(request, { offline, archive: true });
	if (request.sha256 !== undefined && (typeof request.sha256 !== 'string' || !SHA256_PATTERN.test(request.sha256))) {
		throw new ClientError(`'sha256' must be 64 hexadecimal characters`);
	}
	return {
		databaseName,
		onRestart,
		retainPrevious,
		acceptIncompatible,
		acceptUnverifiedBlobs,
		allowEngineOnly,
		sha256: request.sha256?.toLowerCase(),
	};
}

/** The target, refused if it is LMDB: `get_backup` of an LMDB database is a database file, not this archive. */
export function archiveTarget(
	databaseName: string,
	{ offline = false } = {}
): { databaseDir: string; blobRoots: string[] } {
	validateDatabaseName(databaseName);
	const loaded = offline ? undefined : getDatabases()[databaseName];
	const databaseDir =
		loaded != null && Object.keys(loaded).length > 0
			? requireRocksRootStore(databaseName, OPERATIONS_ENUM.RESTORE_BACKUP).path
			: resolveDatabasePath(databaseName);
	assertRocksDestination(databaseName, databaseDir);
	return { databaseDir, blobRoots: getBlobPathsForDatabaseName(databaseName) };
}

/**
 * Before an upload is read, what the claim would refuse. With Harper stopped nothing else finishes a
 * committed restore, and the claim would finish it first, so this does too.
 */
export async function assertTargetAdmitsArchive(
	databaseName: string,
	databaseDir: string,
	route: 'online' | 'offline',
	onRestart = false
): Promise<void> {
	if (route === 'offline') await finishOutstandingRestore(databaseDir);
	admitOverEarlierReceipt(databaseDir, databaseName, route, { replacesRestartRestore: onRestart });
}

interface StagedArchive {
	stagingDir: string;
	record: StagedRecord;
}

/**
 * Under the extraction lock, which an earlier extraction holds until its job row names its area: an archive
 * of the database already staged for a restore still queued or running, whose claim would refuse this one
 * or be refused by it. A deferred row is a restart restore that has its receipt, which
 * `admitOverEarlierReceipt` judges, after this scan, since a row is deferred only once its receipt exists.
 * A row whose area is gone stages nothing, as when settling it failed after the area was removed.
 */
async function assertNoRestoreQueued(databaseName: string, databaseDir: string): Promise<void> {
	const ownJob = currentJobId();
	for await (const job of unfinishedJobsOwnedHere()) {
		if (job.type !== OPERATIONS_ENUM.RESTORE_BACKUP || job.deferred_to != null || job.request == null) continue;
		const stagingId = jobStagingId(job);
		if (stagingId === undefined || String(job.id) === ownJob) continue;
		// by directory, not name: another name of the same database stages beside it
		if (!existsSync(stagingDirFor(databaseDir, stagingId))) continue;
		throw new ClientError(
			`An archive restore of database '${databaseName}' is already queued or running as job ${job.id}; send this archive once that job has finished`,
			409
		);
	}
}

/**
 * Extracts `input` into a fresh staging area beside each destination, one extraction at a time per
 * instance, and writes its `staged.json` last. On any failure the area is removed before the extraction
 * lock is released, and before the error propagates unless `removeInBackground`, which a client waiting
 * on the refusal needs; the stream is consumed or destroyed either way. A function is called to open the
 * stream only once the upload is admitted. An acquisition is opened in a scope created here, so whatever
 * it opened is torn down before the area is removed and the lock released, on every outcome. `online`
 * refuses the archive, under the lock, while another restore of the database is queued or running or its
 * receipt does not admit it; `handOff` runs before the lock is released, so the job row it writes names the
 * area before anything else can run.
 */
export async function stageArchive(
	input: Readable | (() => Readable) | ArchiveAcquisition,
	target: {
		databaseName: string;
		databaseDir: string;
		blobRoots: string[];
		acceptIncompatible: boolean;
		allowEngineOnly?: boolean;
		sha256?: string;
		restoredFrom: string;
		contentLength?: number;
		removeInBackground?: boolean;
		progress?: { archiveBytes: number };
		online?: { onRestart: boolean };
		handOff?: (staged: StagedArchive) => Promise<void>;
	}
): Promise<StagedArchive> {
	const plan = planStaging(target.databaseDir, target.blobRoots, mintStagingId());
	const acquisition = input instanceof ArchiveAcquisition ? input : undefined;
	let stream = typeof input === 'function' || acquisition ? undefined : (input as Readable);
	let scope: AcquisitionScope | undefined;
	let release: () => void;
	try {
		release = await acquireExtractionLock(plan.stagingId, plan.areas);
	} catch (error) {
		stream?.destroy();
		throw error;
	}
	let releaseAfterRemoval = false;
	try {
		let manifest: BackupArchiveManifest | null = null;
		let waived: string[] = [];
		try {
			if (target.online) {
				await assertNoRestoreQueued(target.databaseName, target.databaseDir);
				await assertTargetAdmitsArchive(target.databaseName, target.databaseDir, 'online', target.online.onRestart);
			}
			createStagingAreas(plan);
			const budgets = await stagingBudgets(plan);
			let contentLength = target.contentLength;
			if (acquisition) {
				scope = new AcquisitionScope(acquisition);
				({ stream, contentLength } = await acquisition.open(scope));
			}
			assertUploadFits(plan, budgets, contentLength);
			stream ??= (input as () => Readable)();
			const router = archiveRouter(plan, {
				acceptIncompatible: target.acceptIncompatible,
				allowEngineOnly: target.allowEngineOnly === true,
				onManifest(found, foundWaived) {
					manifest = found;
					waived = foundWaived;
				},
				budgetKeys: budgets.keys,
			});
			let completed: ((budget: string) => number) | undefined;
			const quotaWrites = budgets.remaining.has(QUOTA_BUDGET)
				? sampleQuotaWrites(() => completed?.(QUOTA_BUDGET) ?? 0)
				: undefined;
			const extracted = await extractArchiveStream(stream, {
				router,
				budgets: budgets.remaining,
				allowMissingManifest: target.acceptIncompatible,
				progress: target.progress,
				onCompleted: quotaWrites && ((read) => (completed = read)),
			}).finally(() => quotaWrites?.stop());
			await scope?.settle();
			if (target.sha256 && extracted.sha256 !== target.sha256) {
				throw new ClientError(
					`The archive's sha256 is ${extracted.sha256}, not the ${target.sha256} the request pinned`
				);
			}
			if (!existsSync(join(plan.parts[0].staged, 'CURRENT'))) {
				throw new ClientError('The archive holds no Harper database (it has no RocksDB CURRENT file)');
			}
			const engineOnly = router.engineOnly;
			const parts = engineOnly ? plan.parts.filter((part) => part.kind === 'engine') : plan.parts;
			if (engineOnly) await removeStagingArea(plan.areas.filter((area) => area !== plan.stagingDir));
			const record: StagedRecord = {
				version: 1,
				staging_id: plan.stagingId,
				database: target.databaseName,
				state: 'extracted',
				restored_from: target.restoredFrom,
				archive: {
					sha256: extracted.sha256,
					bytes: extracted.archiveBytes,
					inflated_bytes: extracted.inflatedBytes,
					entries: extracted.entries,
					files: extracted.files,
					payload_bytes: extracted.bytes,
					quota_bytes: extracted.charged.get(QUOTA_BUDGET) ?? 0,
				},
				manifest,
				engine_only: engineOnly,
				waived,
				parts: withIdentities(parts),
				quota_written: quotaWrites?.samples,
				created_at: Date.now(),
			};
			writeStagedRecord(plan.stagingDir, record);
			const staged = { stagingDir: plan.stagingDir, record };
			await target.handOff?.(staged);
			return staged;
		} catch (error) {
			if (stream && !stream.destroyed) stream.destroy();
			await scope?.settle();
			const removal = removeStagingArea(plan.areas);
			if (!target.removeInBackground) await removal;
			else {
				releaseAfterRemoval = true;
				removal
					.then(release)
					.catch((releaseError) => logger.warn('Could not release the archive extraction lock', releaseError));
			}
			throw error;
		}
	} finally {
		if (!releaseAfterRemoval) release();
	}
}

function isReadable(value: unknown): value is Readable {
	return typeof (value as Readable)?.pipe === 'function' && typeof (value as Readable)?.on === 'function';
}

/** Queues the job with a staging id the server minted, never one a client sent. */
export async function restoreBackupFromUpload(
	request: any,
	executeJob: (json: any) => Promise<{ message: string; job_id: string }>
): Promise<Record<string, unknown>> {
	requireSuperUser(request, OPERATIONS_ENUM.RESTORE_BACKUP);
	const { payload, ...rest } = request;
	if (!isReadable(payload)) {
		throw new ClientError(`'payload' must be the archive as a multipart upload; from the CLI, pass file=<path>`);
	}
	const options = readArchiveRestoreOptions(rest);
	const { databaseDir, blobRoots } = archiveTarget(options.databaseName);
	// the authoritative check runs under the membership fence; this one saves reading an upload that would be refused
	assertNoReplicationPeers(options.databaseName);
	await assertTargetAdmitsArchive(options.databaseName, databaseDir, 'online', options.onRestart);
	const contentLength = Number((payload as any).requestContentLength);
	let queued: { message: string; job_id: string };
	const { record } = await stageArchive(payload, {
		databaseName: options.databaseName,
		databaseDir,
		blobRoots,
		acceptIncompatible: options.acceptIncompatible,
		allowEngineOnly: options.allowEngineOnly,
		sha256: options.sha256,
		restoredFrom: 'upload',
		contentLength: Number.isFinite(contentLength) && contentLength > 0 ? contentLength : undefined,
		removeInBackground: true,
		online: { onRestart: options.onRestart },
		handOff: async ({ stagingDir }) => {
			queued = await executeJob({ ...rest, staging_id: basename(stagingDir) });
		},
	});
	return { ...queued!, archive_sha256: record.archive.sha256 };
}

/**
 * For a restore job that will not run again: the archive it staged, unless a receipt took it over, since
 * then only settle, cancel or the startup sweep removes it.
 */
export async function releaseUnclaimedStaging(request: any, stagingId: string): Promise<void> {
	// an archive restore takes no target_database
	const databaseName = getDatabaseName(request);
	const databaseDir = restoreTargetDir(databaseName, databaseName);
	const stagingDir = stagingDirFor(databaseDir, stagingId);
	if (receiptHoldsStaging(stagingDir)) return;
	await removeStagingArea(
		stagedAreasOfReceipt({ staging_dir: stagingDir, database: databaseName, database_path: databaseDir })
	);
}

export function assertStagedArchiveQueued(databaseName: string, databaseDir: string, stagingId: unknown): void {
	readStagedRecord(stagingDirFor(databaseDir, stagingId as string), databaseName);
}

function receiptOwnsStaging(databaseDir: string, stagingDir: string): boolean {
	const read = readRestoreReceipt(databaseDir);
	// an unreadable record may name it, and recovery keeps such a database blocked rather than guess
	return read.kind === 'unreadable' || (read.kind === 'valid' && read.receipt.staging_dir === stagingDir);
}

/**
 * Runs the staged proof if it has not run, then hands the proven archive to `publish`. A failure
 * before a receipt names the area removes it; once one does, the receipt owns it.
 */
export async function restoreStagedArchive<T>(
	target: {
		databaseName: string;
		databaseDir: string;
		stagingId: string;
		acceptUnverifiedBlobs: boolean;
		join?: SnapshotJoinIdentity;
		onStep?: (step: string, done?: number) => void;
	},
	publish: (staged: StagedRestoreSource) => Promise<T>
): Promise<T> {
	const stagingDir = stagingDirFor(target.databaseDir, target.stagingId);
	let record: StagedRecord | undefined;
	try {
		record = readStagedRecord(stagingDir, target.databaseName);
		if (record.state !== 'proven') {
			await runRestoreChild(
				'prove-staged',
				{
					stagingDir,
					databaseName: target.databaseName,
					acceptUnverifiedBlobs: target.acceptUnverifiedBlobs,
					join: target.join,
				},
				{ onStep: target.onStep }
			);
		}
		return await publish({
			stagingDir,
			restoredFrom: record.restored_from,
			archiveSha256: record.archive.sha256,
			sourceDatabase: record.manifest?.database,
			engineOnly: isEngineOnly(record),
		});
	} catch (error) {
		if (!receiptOwnsStaging(target.databaseDir, stagingDir)) {
			await removeStagingArea(
				record
					? stagedAreas(record)
					: planStaging(target.databaseDir, getBlobPathsForDatabaseName(target.databaseName), target.stagingId).areas
			);
		}
		throw error;
	}
}

export async function restoreArchiveOffline(request: any, file: string) {
	const options = readArchiveRestoreOptions(request, { offline: true });
	if (options.onRestart || request.retain_previous !== undefined) {
		throw new ClientError(`'on_restart' needs the server running; with Harper stopped the archive is restored now`);
	}
	const target = archiveTarget(options.databaseName, { offline: true });
	const release = holdOfflineArchiveRestore(options.databaseName);
	try {
		return await restoreArchiveFileOffline(options, target, file);
	} finally {
		release();
	}
}

async function restoreArchiveFileOffline(
	options: ArchiveRestoreOptions,
	{ databaseDir, blobRoots }: { databaseDir: string; blobRoots: string[] },
	file: string
) {
	const { databaseName } = options;
	await assertTargetAdmitsArchive(databaseName, databaseDir, 'offline');
	const unreadable = (error: any) =>
		Object.assign(new ClientError(`Cannot read the archive '${file}': ${error?.code ?? error?.message}`), {
			cause: error,
		});
	try {
		if (!statSync(file).isFile()) throw new ClientError(`'${file}' is not a file`);
	} catch (error: any) {
		if (error instanceof ClientError) throw error;
		throw unreadable(error);
	}
	let stagingDir: string;
	try {
		({ stagingDir } = await stageArchive(() => createReadStream(file), {
			databaseName,
			databaseDir,
			blobRoots,
			acceptIncompatible: options.acceptIncompatible,
			allowEngineOnly: options.allowEngineOnly,
			sha256: options.sha256,
			restoredFrom: file,
		}));
	} catch (error: any) {
		throw error?.path === file && typeof error.code === 'string' ? unreadable(error) : error;
	}
	return restoreStagedArchive(
		{
			databaseName,
			databaseDir,
			stagingId: basename(stagingDir),
			acceptUnverifiedBlobs: options.acceptUnverifiedBlobs,
		},
		(staged) =>
			publishRestore({
				route: 'offline',
				sourceDatabase: databaseName,
				targetDatabase: databaseName,
				inPlace: true,
				backupDir: backupDirForDatabase(databaseName),
				databaseDir,
				blobRoots,
				allowEngineOnly: staged.engineOnly === true,
				acceptIncompatible: options.acceptIncompatible,
				acceptUnverifiedBlobs: options.acceptUnverifiedBlobs,
				immutableSource: false,
				checkPeers: databaseName === 'system' ? 'routes' : true,
				probeEngineLock: true,
				staged,
			})
	);
}

/** `resume=true` on an interrupted online or offline archive restore, with Harper stopped. */
export async function resumeArchiveRestoreOffline(databaseName: string) {
	validateDatabaseName(databaseName);
	const databaseDir = resolveDatabasePath(databaseName);
	// a Harper starting before the claim is retaken would withdraw it, staging and all, when no marker backs it
	const release = holdOfflineArchiveRestore(
		databaseName,
		'Harper is running or starting on this instance; run restore_backup resume=true again with it running, or stop it and run it again, the only way for the system database or one a component holds open. That start withdraws a restore that had not begun replacing the database, whose archive must then be sent again'
	);
	try {
		const read = readRestoreReceipt(databaseDir);
		const receipt = read.kind === 'valid' ? read.receipt : undefined;
		if (!receipt || !interruptedArchiveRestoreReceipt(receipt)) {
			throw new ClientError(`Database '${databaseName}' has no interrupted archive restore to resume`, 404);
		}
		return await publishRestore({
			route: 'offline',
			sourceDatabase: receipt.source_database,
			targetDatabase: databaseName,
			inPlace: true,
			backupDir: receipt.backup_dir,
			databaseDir,
			blobRoots: getBlobPathsForDatabaseName(databaseName),
			allowEngineOnly: false,
			acceptIncompatible: receipt.options.accept_incompatible_backup === true,
			acceptUnverifiedBlobs: receipt.options.accept_unverified_blobs === true,
			immutableSource: false,
			checkPeers: databaseName === 'system' ? 'routes' : true,
			probeEngineLock: true,
			staged: {
				stagingDir: receipt.staging_dir!,
				restoredFrom: receipt.restored_from ?? 'archive',
				archiveSha256: receipt.archive_sha256 ?? '',
				resume: true,
			},
		});
	} finally {
		release();
	}
}

/** The destination is reserved by a restore that did not finish, so nothing else can create the database. */
export class SnapshotJoinBlocked extends Error {}

const joinArchiveLabel = (identity: SnapshotJoinIdentity) =>
	`snapshot of ${identity.sourceName} for ${identity.nodeName}`;

/** Databases an unfinished restore reserves. Throws when a receipt cannot be read: it reserves a database it cannot name. */
export function databasesReservedByRestore(): string[] {
	const reserved: string[] = [];
	for (const { file, read } of scanRestoreReceipts()) {
		if (read.kind === 'unreadable') throw new SnapshotJoinBlocked(`The restore receipt ${file} cannot be read`);
		if (read.kind === 'valid' && read.receipt.state !== 'committed') reserved.push(read.receipt.database);
	}
	return reserved;
}

function restoreReserves(databaseDir: string): boolean {
	const read = readRestoreReceipt(databaseDir);
	return !(read.kind === 'absent' || (read.kind === 'valid' && read.receipt.state === 'committed'));
}

/**
 * Only a joining node's bootstrap calls this: no operation reaches it. It keeps a database an earlier attempt
 * joined from the same node and finishes one interrupted mid-install. A failure that leaves the destination
 * reserved throws `SnapshotJoinBlocked`; any other leaves nothing there.
 */
export async function restoreJoinSnapshot(
	databaseName: string,
	archive: () => Readable | Promise<Readable>,
	identity: SnapshotJoinIdentity,
	progress?: { archiveBytes: number; step?: string; stepDone?: number }
): Promise<{ adopted: boolean; restart?: () => void }> {
	const { databaseDir, blobRoots } = archiveTarget(databaseName);
	const { restoreStagedOnline } = await import('./rocksdbBackup.ts');
	// Held from the existence check until the publish, which takes the same lock itself and refuses a database
	// created in the hand-off: a node its cluster already named replicates while the snapshot downloads.
	let fence: RestoreLock | undefined;
	const lowerFence = () => {
		if (fence) releaseRestoreLock(fence);
		fence = undefined;
	};
	const publish = async (staged: StagedRestoreSource) => {
		try {
			lowerFence();
			const published = await restoreStagedOnline(databaseName, databaseDir, staged);
			return published instanceof JobCompletion ? published.afterRecorded : undefined;
		} catch (error) {
			if (!restoreReserves(databaseDir)) throw error;
			throw new SnapshotJoinBlocked(`The restore of '${databaseName}' did not finish: ${(error as Error).message}`, {
				cause: error,
			});
		}
	};
	if (restoreReserves(databaseDir)) {
		const interrupted = readRestoreReceipt(databaseDir);
		const earlier = interrupted.kind === 'valid' ? interrupted.receipt : undefined;
		if (!earlier || !interruptedArchiveRestoreReceipt(earlier) || earlier.restored_from !== joinArchiveLabel(identity))
			throw new SnapshotJoinBlocked(`Database '${databaseName}' is reserved by a restore this clone did not start`);
		const restart = await publish({
			stagingDir: earlier.staging_dir!,
			restoredFrom: earlier.restored_from,
			archiveSha256: earlier.archive_sha256 ?? '',
			resume: true,
		});
		return { adopted: true, restart };
	}
	const loaded = getDatabases()[databaseName];
	const table: any = loaded && Object.values(loaded)[0];
	const joined = table?.auditStore && readSnapshotJoin(table.auditStore);
	if (joined?.source === identity.sourceName && joined.node === identity.nodeName) return { adopted: true };
	const exists = () => new ClientError(`Database '${databaseName}' already exists here`, 409);
	if (table) throw exists();
	try {
		fence = acquireRestoreLock(databaseDir);
	} catch (error: any) {
		if (error.statusCode === 409)
			throw new ClientError(`Database '${databaseName}' is being created, restored or dropped here`, 409);
		throw error;
	}
	try {
		if (existsSync(databaseDir)) throw exists();
		const stream = await archive();
		// staging waits for its lock and budgets before it reads; a reset in that wait must not go unhandled
		stream.on('error', () => {});
		const { stagingDir } = await stageArchive(stream, {
			databaseName,
			databaseDir,
			blobRoots,
			acceptIncompatible: false,
			restoredFrom: joinArchiveLabel(identity),
			progress,
		});
		const restart = await restoreStagedArchive(
			{
				databaseName,
				databaseDir,
				stagingId: basename(stagingDir),
				acceptUnverifiedBlobs: false,
				join: identity,
				onStep: progress && ((step, done) => Object.assign(progress, { step, stepDone: done })),
			},
			(staged) => publish({ ...staged, newDatabaseOnly: true })
		);
		return { adopted: false, restart };
	} finally {
		lowerFence();
	}
}
