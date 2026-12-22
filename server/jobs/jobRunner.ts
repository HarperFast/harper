'use strict';

import * as hdbUtil from '../../utility/common_utils.ts';
import * as hdbTerms from '../../utility/hdbTerms.ts';
import * as bulkLoad from '../../dataLayer/bulkLoad.ts';
import log from '../../utility/logging/harper_logger.ts';
import * as jobs from './jobs.ts';
import {
	forgetJobWorker,
	markJobWorkerStarted,
	releaseStagingOfJobById,
	settleAbandonedJob,
	takeJobWithdrawal,
} from './jobOwnership.ts';
import * as hdbExport from '../../dataLayer/export.ts';
import * as hdbDelete from '../../dataLayer/delete.ts';
import * as rocksdbBackup from '../../dataLayer/rocksdbBackup.ts';
import * as threadsStart from '../threads/manageThreads.ts';
import * as transactionLog from '../../utility/logging/transactionLog.ts';
import * as restart from '../../bin/restart.ts';
import { parentPort, isMainThread } from 'node:worker_threads';
import { onMessageByType } from '../threads/manageThreads.ts';
import { join } from 'node:path';

// dataLayer/restorePull.ts reads it under the same name; not imported, since that module loads only on a pull
const ARCHIVE_CREDENTIAL_WORKER_DATA = 'archiveCredential';
import { RUNTIME_SRC_ROOT, RUNTIME_FILE_EXT } from '../../utility/packageUtils.js';

class RunnerMessage {
	job: any;
	json: any;
	/** For the job's first worker only; see `startJobWorker`. */
	transient: unknown;
	constructor(jobObject, messageJson, transient?: unknown) {
		this.job = jobObject;
		this.json = messageJson;
		this.transient = transient;
	}
}

/**
 * Parses a RunnerMessage and runs the specified job.
 * @param runnerMessage
 * @throws Error
 */
async function parseMessage(runnerMessage: any) {
	if (!runnerMessage || Object.keys(runnerMessage).length === 0) {
		throw new Error('Empty runner passed to parseMessage');
	}
	if (!runnerMessage.json || Object.keys(runnerMessage.json).length === 0) {
		throw new Error('Empty JSON passed to parseMessage');
	}
	if (!runnerMessage.job || Object.keys(runnerMessage.job).length === 0) {
		throw new Error('Empty job passed to parseMessage');
	}
	if (hdbUtil.isEmptyOrZeroLength(runnerMessage.json.operation)) {
		throw new Error('Invalid operation');
	}
	if (hdbUtil.isEmptyOrZeroLength(runnerMessage.job.id)) {
		throw new Error('Empty job id specified');
	}

	switch (runnerMessage.json.operation) {
		case hdbTerms.JOB_TYPE_ENUM.csv_file_load:
			await runJob(runnerMessage, bulkLoad.csvFileLoad);
			break;
		case hdbTerms.JOB_TYPE_ENUM.csv_url_load:
			await runJob(runnerMessage, bulkLoad.csvURLLoad);
			break;
		case hdbTerms.JOB_TYPE_ENUM.csv_data_load:
			await runJob(runnerMessage, bulkLoad.csvDataLoad);
			break;
		case hdbTerms.JOB_TYPE_ENUM.import_from_s3:
			await runJob(runnerMessage, bulkLoad.importFromS3);
			break;
		case hdbTerms.JOB_TYPE_ENUM.empty_trash:
			break;
		case hdbTerms.JOB_TYPE_ENUM.export_local:
			await runJob(runnerMessage, hdbExport.export_local);
			break;
		case hdbTerms.JOB_TYPE_ENUM.export_to_s3:
			await runJob(runnerMessage, hdbExport.export_to_s3);
			break;
		case hdbTerms.JOB_TYPE_ENUM.delete_files_before:
		case hdbTerms.JOB_TYPE_ENUM.delete_records_before:
			await runJob(runnerMessage, hdbDelete.deleteFilesBefore);
			break;
		case hdbTerms.JOB_TYPE_ENUM.delete_audit_logs_before:
			// deprecated in favor of delete_transaction_logs_before
			await runJob(runnerMessage, hdbDelete.deleteAuditLogsBefore);
			break;
		case hdbTerms.JOB_TYPE_ENUM.delete_transaction_logs_before:
			await runJob(runnerMessage, transactionLog.deleteTransactionLogsBefore);
			break;
		case hdbTerms.JOB_TYPE_ENUM.create_backup:
			await runJob(runnerMessage, rocksdbBackup.createBackup);
			break;
		case hdbTerms.JOB_TYPE_ENUM.verify_backup:
			await runJob(runnerMessage, rocksdbBackup.verifyBackup);
			break;
		case hdbTerms.JOB_TYPE_ENUM.restore_backup:
			await runJob(runnerMessage, rocksdbBackup.restoreBackup);
			break;
		case hdbTerms.JOB_TYPE_ENUM.restart_service:
			await runJob(runnerMessage, restart.restartService);
			return `Restarting ${runnerMessage.json.service}`;
			break;
		default:
			return `Invalid operation ${runnerMessage.json.operation} specified`;
	}
}

/**
 * Helper function to run the specified operation using the job update 'workflow'.
 * @param runnerMessage - The RunnerMessage created by the signal flow
 * @param operation - The operation to run.
 */
async function runJob(runnerMessage: any, operation: any) {
	try {
		runnerMessage.job.status = hdbTerms.JOB_STATUS_ENUM.IN_PROGRESS;
		runnerMessage.job.start_datetime = Date.now();
		// Update with "IN PROGRESS"
		await jobs.updateJob(runnerMessage.job);
		// Run the operation.
		await launchJobThread(runnerMessage.job.id, runnerMessage.transient);
	} catch (e) {
		let errMessage = e.message !== undefined ? e.message : e;
		if (typeof errMessage === 'string') {
			errMessage = `There was an error running ${operation.name} job with id ${runnerMessage.job.id} - ${errMessage}`;
			e.message = errMessage;
		} else {
			//This ensures that the op/job id error is logged if the error message is passed as a non-string which will
			// be logged right after this below.  If the message is a string, everything will be logged below as the errMessage
			log.error(`There was an error running ${operation.name} job with id ${runnerMessage.job.id}`);
		}
		log.error(errMessage);
		runnerMessage.job.message = errMessage;
		runnerMessage.job.status = hdbTerms.JOB_STATUS_ENUM.ERROR;
		try {
			// Update with "Error"
			await jobs.updateJob(runnerMessage.job);
		} catch (ex) {
			log.error(`Unable to update job with id ${runnerMessage.job.id}`);
			throw ex;
		}
		throw e;
	}
}

/**
 * Launches job in a separate process using processManagement
 * @param job_id
 * @returns {Promise<void>}
 */
async function launchJobThread(job_id: any, transient?: unknown) {
	log.trace('launching job thread:', job_id);
	if (isMainThread) {
		startJobWorker(job_id, transient);
	} else {
		// it would have to cross a port, and a worker spawning the job could not scope it to that one spawn
		if (transient !== undefined)
			throw new Error('A job with transient credentials can only be started on the main thread');
		parentPort.postMessage({
			type: hdbTerms.ITC_EVENT_TYPES.START_JOB,
			jobId: job_id,
		});
	}
}

function jobWorkerOptions(jobId: any) {
	const settleOnUnownedExit = () =>
		settleAbandonedJob(jobId).then(
			() => forgetJobWorker(jobId),
			(error) => log.error(`Could not settle abandoned job ${jobId}:`, error)
		);
	return {
		autoRestart: false,
		name: hdbTerms.THREAD_TYPES.JOB,
		env: { ...process.env, [hdbTerms.PROCESS_NAME_ENV_PROP]: `JOB-${jobId}` },
		onUnexpectedExit: settleOnUnownedExit,
		onPermanentStop: settleOnUnownedExit,
	};
}

function startJobWorker(jobId: any, transient?: unknown) {
	const worker = spawnJobWorker(jobId, transient);
	markJobWorkerStarted(jobId);
	return worker;
}

/**
 * With `transient`, the worker is one-shot (`replaceable: false`: a managed restart leaves it to finish
 * rather than re-running the job without it), and `transient` reaches it as `workerData.archiveCredential`
 * through a provider registered for this one synchronous spawn and matched to its options object, so it
 * never enters the options a restart or `startCopy()` would reuse.
 */
function spawnJobWorker(jobId: any, transient?: unknown) {
	const path = join(RUNTIME_SRC_ROOT, `server/jobs/jobProcess${RUNTIME_FILE_EXT}`);
	if (transient === undefined) return threadsStart.startWorker(path, jobWorkerOptions(jobId));
	const options = { ...jobWorkerOptions(jobId), replaceable: false };
	const unregister = threadsStart.registerWorkerDataProvider(ARCHIVE_CREDENTIAL_WORKER_DATA, (spawnOptions) =>
		spawnOptions === options ? transient : undefined
	);
	try {
		return threadsStart.startWorker(path, options);
	} finally {
		unregister();
	}
}

if (isMainThread) {
	onMessageByType(hdbTerms.ITC_EVENT_TYPES.START_JOB, (message) =>
		startRequestedJob(message.jobId).catch((error) => log.error(`Could not start job ${message.jobId}:`, error))
	);
}

async function startRequestedJob(jobId: any): Promise<void> {
	if (takeJobWithdrawal(jobId)) {
		log.warn(`Not starting job ${jobId}: the thread that queued it exited first, and it was settled`);
		return;
	}
	try {
		startJobWorker(jobId);
	} catch (e) {
		log.error(`Failed to start worker for job ${jobId}:`, e);
		await releaseStagingOfJobById(jobId);
		try {
			await jobs.updateJob({
				id: jobId,
				status: hdbTerms.JOB_STATUS_ENUM.ERROR,
				message: e.message ?? String(e),
				end_datetime: Date.now(),
			});
		} catch (updateErr) {
			log.error(`Unable to mark job ${jobId} as failed:`, updateErr);
		}
	}
}

export { parseMessage, RunnerMessage, jobWorkerOptions, startJobWorker, startRequestedJob };
