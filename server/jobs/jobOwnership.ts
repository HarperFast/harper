'use strict';

import { getDatabases } from '../../resources/databases.ts';
import * as hdbTerms from '../../utility/hdbTerms.ts';
import log from '../../utility/logging/harper_logger.ts';
import { processIncarnation } from '../threads/processIncarnation.ts';
import { ServerError } from '../../utility/errors/hdbError.ts';
import { updateJob } from './jobs.ts';

/**
 * The thread fabric's process incarnation, not a pid: pids are reused, and a reused pid would make a
 * dead job look alive. Every thread of one Harper process carries the same value, and any restart
 * produces a new one. `undefined` on a thread started without one.
 */
export const JOB_OWNER_INSTANCE_ID: string | undefined = processIncarnation;

/** Stripped from `get_job` responses: a staging id begins with the process incarnation. */
export const JOB_OWNER_ATTRIBUTES = ['owner_instance', 'owner_pid', 'staging_id'] as const;

const UNFINISHED_JOB_STATUSES = [hdbTerms.JOB_STATUS_ENUM.CREATED, hdbTerms.JOB_STATUS_ENUM.IN_PROGRESS];

export function stampJobOwner(job: any): void {
	if (job == null || typeof job !== 'object') return;
	job.owner_instance = JOB_OWNER_INSTANCE_ID;
	job.owner_pid = process.pid;
}

function jobTable(): any {
	return (getDatabases() as any).system?.[hdbTerms.SYSTEM_TABLE_NAMES.JOB_TABLE_NAME];
}

// Deliberately not "rerun it": the job may have applied some of its effects before it died, and nothing
// here can tell how far it got. `guidance` replaces that for a job whose restore record says what moves it.
function settle(id: any, interruption: string, deferred = false, guidance?: string) {
	return updateJob({
		id,
		status: hdbTerms.JOB_STATUS_ENUM.ERROR,
		message: `Job was interrupted: ${interruption}. ${guidance ?? 'Its outcome is unknown — check for partial effects before running the operation again.'}`,
		// a settled row waits on nothing
		...(deferred ? { deferred_to: null } : {}),
	});
}

// A deferred row's process exits by design, and only the restore receipt that names it settles it. With
// no such receipt the restore was withdrawn where the row could not be reached: `restore_backup
// cancel=true` with Harper stopped, or another restore of the database replacing it. It may have begun
// before that, so the message claims only that this job did not finish it.
function settleWithdrawn(id: any) {
	return updateJob({
		id,
		status: hdbTerms.JOB_STATUS_ENUM.ERROR,
		message:
			'The restore this job was waiting on was cancelled, or replaced by another restore of the database, so this job did not complete it.',
		deferred_to: null,
	});
}

let reconciliation: Promise<number> | undefined;

/**
 * Reconcile at most once per process. `loadRootComponents` re-runs on every root component reload, and
 * no process can add a row that this one owns, so every pass after a *complete* one could only find
 * nothing. A pass that left any row unsettled clears the memo instead, so the next reload retries the
 * stragglers — the recovery this exists for must not be lost to one transient write failure.
 */
export function reconcileInterruptedJobsOnce(ownedElsewhere?: ReadonlySet<string>): Promise<number> {
	return (reconciliation ??= reconcileInterruptedJobs(ownedElsewhere).catch((error) => {
		reconciliation = undefined;
		throw error;
	}));
}

/**
 * Settle every job row left unfinished by a process that is no longer running, and report how many were
 * settled. Callers need not await it: the rows are chosen before the first write, so a job created while
 * it runs is this process's and out of scope by construction.
 *
 * Settled rows are reported as ERROR rather than a new status, because every consumer of `get_job`
 * already handles ERROR.
 */
export async function reconcileInterruptedJobs(ownedElsewhere?: ReadonlySet<string>): Promise<number> {
	// A thread with no incarnation cannot tell a dead owner from a live one, so it settles nothing rather
	// than declaring a running job dead. The main thread always has one.
	if (JOB_OWNER_INSTANCE_ID == null) return 0;

	const table = jobTable();
	if (!table) return 0;

	// Collect before writing: the search walks the `status` attribute these updates change.
	const interrupted: Array<{ id: any; owner_pid: any; deferred: boolean }> = [];
	const receiptsDecide: typeof interrupted = [];
	for (const status of UNFINISHED_JOB_STATUSES) {
		for await (const job of table.search([{ attribute: 'status', value: status }])) {
			if (job.owner_instance === JOB_OWNER_INSTANCE_ID) continue;
			const deferred = job.deferred_to != null;
			// a deferred row is called withdrawn only once no receipt names it, whatever the snapshot held
			(deferred || ownedElsewhere?.has(String(job.id)) ? receiptsDecide : interrupted).push({
				id: job.id,
				owner_pid: job.owner_pid,
				deferred,
			});
		}
	}
	// necessary, not sufficient: a receipt withdrawn since `ownedElsewhere` was taken no longer owns its job
	const receipts = interrupted.length + receiptsDecide.length > 0 ? await restoreReceiptsForJobs() : undefined;
	if (receipts) interrupted.push(...receiptsDecide.filter(({ id }) => !receipts.owned.has(String(id))));
	const everyReceiptRead = receipts?.everyReceiptRead === true;

	let settled = 0;
	let unsettled = 0;
	for (const { id, owner_pid, deferred } of interrupted) {
		const owner = owner_pid == null ? 'an earlier Harper process' : `Harper process ${owner_pid}`;
		try {
			// a receipt that cannot be read names no job, and may be the one this row was waiting on
			await (deferred && everyReceiptRead
				? settleWithdrawn(id)
				: settle(id, `${owner} exited before it finished`, deferred, receipts?.interrupted.get(String(id))));
			settled++;
		} catch (error) {
			// Keep going: one unwritable row must not strand the rest.
			unsettled++;
			log.error(`Could not settle interrupted job ${id}`, error);
		}
	}
	if (settled > 0) log.warn(`Settled ${settled} job(s) left unfinished by a Harper process that is no longer running`);
	// Reported as a failure so the pass is not memoized as complete while rows are still stuck.
	if (unsettled > 0) throw new Error(`Could not settle ${unsettled} of ${interrupted.length} interrupted job(s)`);
	return settled;
}

/** Settle a job abandoned by a worker thread that died inside a live process. See server/jobs/DESIGN.md. */
export async function settleAbandonedJob(jobId: any): Promise<boolean> {
	const job = await jobTable()?.get(jobId);
	if (!UNFINISHED_JOB_STATUSES.includes(job?.status)) {
		// a restore that failed before claiming its archive left it to no one
		if (job?.status === hdbTerms.JOB_STATUS_ENUM.ERROR) await releaseStagingOfJob(job);
		return false;
	}
	// a deferred job's worker exits by design, and the restore receipt that names it settles the row
	if (job.deferred_to && (await deferredJobStillOwned(jobId))) return false;
	const guidance = (await restoreReceiptsForJobs())?.interrupted.get(String(jobId));
	// before the row is settled, so a retry is not admitted while these bytes are still on disk
	await releaseStagingOfJob(job);
	await settle(jobId, 'its worker thread exited before it finished', job.deferred_to != null, guidance);
	log.warn(`Settled job ${jobId}, whose worker thread exited before it finished`);
	return true;
}

// main thread only, so a start and a withdrawal of one job are decided in one order
const startedJobWorkers = new Set<string>();
const withdrawnJobs = new Set<string>();

export function markJobWorkerStarted(jobId: any): void {
	startedJobWorkers.add(String(jobId));
}

/** Once its exit is settled: until then an extraction its worker held is still the job's. */
export function forgetJobWorker(jobId: any): void {
	startedJobWorkers.delete(String(jobId));
}

/**
 * Decides that a job no worker was started for never gets one, as when the thread that queued it exited
 * first; false when one was started. A start requested after this is dropped (`takeJobWithdrawal`).
 */
export function withdrawUnstartedJob(jobId: any): boolean {
	if (startedJobWorkers.has(String(jobId))) return false;
	withdrawnJobs.add(String(jobId));
	return true;
}

export function takeJobWithdrawal(jobId: any): boolean {
	return withdrawnJobs.delete(String(jobId));
}

/** Unfinished rows this process owns; another process's are settled at its next boot. */
export async function* unfinishedJobsOwnedHere(): AsyncGenerator<any> {
	const table = jobTable();
	if (!table || JOB_OWNER_INSTANCE_ID == null) return;
	for (const status of UNFINISHED_JOB_STATUSES) {
		for await (const job of table.search([{ attribute: 'status', value: status }])) {
			if (job.owner_instance === JOB_OWNER_INSTANCE_ID) yield job;
		}
	}
}

/** The staged archive a restore job's row names: an upload's in its request, a pull's recorded by its job. */
export function jobStagingId(job: any): string | undefined {
	return job?.staging_id ?? job?.request?.staging_id;
}

/** Run in the job that staged the archive, so its row names the area once the extraction lock is released. */
export async function recordJobStaging(stagingId: string): Promise<void> {
	const id = currentJobId();
	const written = id === undefined ? undefined : await updateJob({ id, staging_id: stagingId });
	if (!written?.update_hashes?.length) {
		throw new ServerError(`Could not record the archive staged as ${stagingId} on job ${id ?? '(none)'}`);
	}
}

/** The id of the job this thread is running, or undefined outside a job worker. */
export function currentJobId(): string | undefined {
	const processName = process.env[hdbTerms.PROCESS_NAME_ENV_PROP];
	return processName?.startsWith('JOB-') ? processName.slice(4) : undefined;
}

/** A row whose queuing thread exited before any worker was started for it, so nothing will run it. */
export async function settleUndispatchedJob(jobId: any): Promise<boolean> {
	const job = await jobTable()?.get(jobId);
	if (!UNFINISHED_JOB_STATUSES.includes(job?.status)) return false;
	await settle(
		jobId,
		'the thread that queued it exited before starting it',
		false,
		'It never started; send the operation again.'
	);
	log.warn(`Settled job ${jobId}, whose queuing thread exited before starting it`);
	return true;
}

/** For a job that will not run its restore: one that failed to start, or failed before claiming the archive. */
export async function releaseStagingOfJobById(jobId: any): Promise<void> {
	let job: any;
	try {
		job = await jobTable()?.get(jobId);
	} catch (error) {
		log.error(`Could not read job ${jobId} to remove any archive it staged; the next startup removes it`, error);
		return;
	}
	await releaseStagingOfJob(job);
}

/** A restore job that will not run again leaves the archive it staged to no one, unless a receipt took it. */
async function releaseStagingOfJob(job: any): Promise<void> {
	const stagingId = jobStagingId(job);
	if (job?.type !== hdbTerms.OPERATIONS_ENUM.RESTORE_BACKUP || stagingId === undefined || job.request == null) return;
	try {
		const { releaseUnclaimedStaging } = await import('../../dataLayer/restoreArchive.ts');
		await releaseUnclaimedStaging(job.request, stagingId);
	} catch (error) {
		log.error(`Could not remove the archive staged for job ${job.id}; the next startup removes it`, error);
	}
}

interface RestoreReceiptsForJobs {
	/** Jobs a receipt settles itself. */
	owned: Set<string>;
	/** Jobs of archive restores a receipt records as unfinished, with what to tell each. */
	interrupted: Map<string, string>;
	everyReceiptRead: boolean;
}

/** Undefined when the receipts cannot be scanned, so the caller keeps every job the snapshot named. */
async function restoreReceiptsForJobs(): Promise<RestoreReceiptsForJobs | undefined> {
	try {
		const { interruptedArchiveRestoreJobs, jobsOwnedByRestoreReceipts, scanRestoreReceipts } =
			await import('../../dataLayer/restorePublication.ts');
		const scanned = scanRestoreReceipts();
		return {
			owned: jobsOwnedByRestoreReceipts(scanned),
			interrupted: interruptedArchiveRestoreJobs(scanned),
			everyReceiptRead: scanned.every(({ read }) => read.kind !== 'unreadable'),
		};
	} catch (error) {
		log.error('Could not re-read which jobs restore records own; leaving the ones recovery named', error);
	}
}

async function deferredJobStillOwned(jobId: any): Promise<boolean> {
	const { restoreReceiptOwnsJob } = await import('../../dataLayer/restorePublication.ts');
	return restoreReceiptOwnsJob(String(jobId));
}
