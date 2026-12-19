'use strict';

import * as hdbUtil from '../../utility/common_utils.ts';
import * as hdbTerms from '../../utility/hdbTerms.ts';
import * as bulkLoad from '../../dataLayer/bulkLoad.ts';
import log from '../../utility/logging/harper_logger.ts';
import * as jobs from './jobs.ts';
import { settleAbandonedJob } from './jobOwnership.ts';
import * as hdbExport from '../../dataLayer/export.ts';
import * as hdbDelete from '../../dataLayer/delete.ts';
import * as rocksdbBackup from '../../dataLayer/rocksdbBackup.ts';
import * as threadsStart from '../threads/manageThreads.ts';
import * as transactionLog from '../../utility/logging/transactionLog.ts';
import * as restart from '../../bin/restart.ts';
import { parentPort, isMainThread } from 'node:worker_threads';
import { onMessageByType } from '../threads/manageThreads.ts';
import { join } from 'node:path';

import { ARCHIVE_CREDENTIAL_WORKER_DATA } from '../../dataLayer/archiveCredential.ts';
import { RUNTIME_SRC_ROOT, RUNTIME_FILE_EXT } from '../../utility/packageUtils.js';

class RunnerMessage {
	job: any;
	json: any;
	/** For the job's first worker only; see `startJobWorker`. */
	transient: unknown;
	onWorkDone: (() => void) | undefined;
	constructor(jobObject, messageJson, transient?: unknown, onWorkDone?: () => void) {
		this.job = jobObject;
		this.json = messageJson;
		this.transient = transient;
		this.onWorkDone = onWorkDone;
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
		case hdbTerms.JOB_TYPE_ENUM.export_backup_archive:
			await runJob(runnerMessage, rocksdbBackup.exportBackupArchive);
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
		await launchJobThread(runnerMessage.job.id, runnerMessage.transient, runnerMessage.onWorkDone);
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
async function launchJobThread(job_id: any, transient?: unknown, onWorkDone?: () => void) {
	log.trace('launching job thread:', job_id);
	if (isMainThread) {
		startJobWorker(job_id, transient, onWorkDone);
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
		settleAbandonedJob(jobId).catch((error) => log.error(`Could not settle abandoned job ${jobId}:`, error));
	return {
		autoRestart: false,
		name: hdbTerms.THREAD_TYPES.JOB,
		env: { ...process.env, [hdbTerms.PROCESS_NAME_ENV_PROP]: `JOB-${jobId}` },
		onUnexpectedExit: settleOnUnownedExit,
		onPermanentStop: settleOnUnownedExit,
	};
}

/**
 * With `transient`, the worker is one-shot (`replaceable: false`: a managed restart leaves it to finish
 * rather than re-running the job without it), and `transient` reaches it as `workerData.archiveCredential`
 * through a provider registered for this one synchronous spawn and matched to its options object, so it
 * never enters the options a restart or `startCopy()` would reuse. Being one-shot, the worker is the
 * whole of the job's work: `onWorkDone` runs when it says so (`reportJobWorkDone`) and when it exits,
 * so it is called at least once however the worker ends, and possibly twice.
 */
function startJobWorker(jobId: any, transient?: unknown, onWorkDone?: () => void) {
	const path = join(RUNTIME_SRC_ROOT, `server/jobs/jobProcess${RUNTIME_FILE_EXT}`);
	if (transient === undefined) return threadsStart.startWorker(path, jobWorkerOptions(jobId));
	const options = { ...jobWorkerOptions(jobId), replaceable: false };
	const unregister = threadsStart.registerWorkerDataProvider(ARCHIVE_CREDENTIAL_WORKER_DATA, (spawnOptions) =>
		spawnOptions === options ? transient : undefined
	);
	try {
		const worker = threadsStart.startWorker(path, options);
		if (onWorkDone) {
			workDoneListeners.set(worker, onWorkDone);
			worker.once('exit', onWorkDone);
		}
		return worker;
	} finally {
		unregister();
	}
}

const workDoneListeners = new WeakMap<object, () => void>();

const WORK_DONE_ACK_TIMEOUT_MS = 5000;

/**
 * In a job worker: tells the main thread the operation is over, and resolves once main has acted on it,
 * so the job row's terminal write cannot be seen first. A main thread that does not answer in time is
 * not waited for: the worker's exit releases the same thing.
 */
function reportJobWorkDone(): Promise<void> {
	if (!parentPort) return Promise.resolve();
	const port = parentPort;
	const type = hdbTerms.ITC_EVENT_TYPES.JOB_WORK_DONE;
	return new Promise((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			port.off('message', onMessage);
			resolve();
		};
		const onMessage = (message: any) => {
			if (message?.type === type) finish();
		};
		// referenced: it is what keeps the worker alive until main answers
		const timer = setTimeout(finish, WORK_DONE_ACK_TIMEOUT_MS);
		port.on('message', onMessage);
		try {
			port.postMessage({ type });
		} catch {
			// a port already closing: the worker's exit releases the same thing
			finish();
		}
	});
}

// main's answer is read off the port by `reportJobWorkDone`; this keeps the typed dispatch from queuing it
if (!isMainThread) onMessageByType(hdbTerms.ITC_EVENT_TYPES.JOB_WORK_DONE, () => {});

if (isMainThread) {
	// keyed by the worker the message arrived from, so one job cannot report another's work done
	onMessageByType(hdbTerms.ITC_EVENT_TYPES.JOB_WORK_DONE, (message, worker) => {
		workDoneListeners.get(worker)?.();
		worker?.postMessage({ type: hdbTerms.ITC_EVENT_TYPES.JOB_WORK_DONE });
	});
	onMessageByType(hdbTerms.ITC_EVENT_TYPES.START_JOB, async (message) => {
		try {
			startJobWorker(message.jobId);
		} catch (e) {
			log.error(`Failed to start worker for job ${message.jobId}:`, e);
			try {
				await jobs.updateJob({
					id: message.jobId,
					status: hdbTerms.JOB_STATUS_ENUM.ERROR,
					message: e.message ?? String(e),
					end_datetime: Date.now(),
				});
			} catch (updateErr) {
				log.error(`Unable to mark job ${message.jobId} as failed:`, updateErr);
			}
		}
	});
}

export { parseMessage, RunnerMessage, jobWorkerOptions, startJobWorker, reportJobWorkDone };
