'use strict';

// Install the worker process guard first so user job code cannot terminate
// the worker via process.exit() or an unhandled rejection.
import { realExit } from '../threads/workerProcessGuard.ts';
import * as hdbTerms from '../../utility/hdbTerms.ts';
import * as hdbUtils from '../../utility/common_utils.ts';
import harperLogger from '../../utility/logging/harper_logger.ts';
import * as globalSchema from '../../utility/globalSchema.ts';
// installs server.getUser/authenticateUser
import '../../security/user.ts';
import * as serverUtils from '../serverHelpers/serverUtilities.ts';
import { runWithDispatchedOperation } from '../serverHelpers/operationAuthorizationState.ts';
import { stripSuppliedParsedSqlObject } from '../serverHelpers/requestSanitization.ts';
import * as jobs from './jobs.ts';
import { releaseStagingOfJobById } from './jobOwnership.ts';
import { recordJobResult } from './deferredJobCompletion.ts';
import cloneDeep from 'lodash/cloneDeep.js';

import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { parentPort } from 'node:worker_threads';
import { notifyJobCleanupComplete } from '../threads/manageThreads.ts';
import { getEnvBuiltInComponents } from './../../components/Application.ts';
import { PACKAGE_ROOT } from '../../utility/packageUtils.js';
import * as env from '../../utility/environment/environmentManager.ts';
import { runStartup } from '../../utility/lifecycle.ts';
import { finishLockdown } from '../../security/jsLoader.ts';
// Its imports register onStartup callbacks that runStartup() below must find already registered.
import '../itc/serverHandlers.ts';
import { flushAnalyticsForExit } from '../../resources/analytics/write.ts';
const JOB_NAME = process.env[(hdbTerms as any).PROCESS_NAME_ENV_PROP] as string;
const JOB_ID = JOB_NAME.substring(4);

/**
 * Finds the appropriate function for the request and runs it.
 * Then updates the job table accordingly.
 * @returns {Promise<void>}
 */
(async function job() {
	// The request value could potentially be quite large so it's set to undefined to clear it out after being processed.
	let jobObj: any = { id: JOB_ID, request: undefined };
	let exitCode = 0;
	let continuation: ReturnType<typeof recordJobResult>;
	try {
		env.initSync();
		harperLogger.notify('Starting job:', JOB_ID);
		globalSchema.setSchemaDataToGlobal();
		await runStartup();

		for (const { packageIdentifier } of getEnvBuiltInComponents()) {
			if (packageIdentifier.startsWith('@/')) {
				// for internal built-in components, we need to load the package in case it needs to register handlers
				await import(pathToFileURL(join(PACKAGE_ROOT, packageIdentifier.slice(1))).toString());
			}
		}

		await finishLockdown();

		// When the job record is first inserted in hdbJob table by HDB, the incoming API request is included, this is
		// how we pass the request to the job process. IPC was initially used but messages were getting lost under heavy load.
		const jobRecord = await jobs.getJobById(JOB_ID);
		if (hdbUtils.isEmptyOrZeroLength(jobRecord)) {
			throw new Error(`Unable to find a record in hdbJob for job: ${JOB_ID}`);
		}

		let { request } = jobRecord[0];
		if (hdbUtils.isEmptyOrZeroLength(request)) {
			throw new Error('Did not find job request in hdb_job table, unable to proceed');
		}
		request = cloneDeep(request);
		// The worker re-enters from the persisted row rather than re-dispatching, so a row queued before
		// the dispatch-time strip existed — or written directly — is sanitized here.
		stripSuppliedParsedSqlObject(request);

		const operation = serverUtils.getOperationFunction(request);
		harperLogger.trace('Running operation:', request.operation, 'for job', JOB_ID);

		const results = await runWithDispatchedOperation(request.operation, () =>
			operation.job_operation_function(request)
		);
		harperLogger.trace('Result from job:', JOB_ID, results);

		continuation = recordJobResult(jobObj, results);
		if (jobObj.status === hdbTerms.JOB_STATUS_ENUM.IN_PROGRESS) {
			harperLogger.notify('Job', JOB_ID, 'continues after this worker:', jobObj.message);
		} else {
			harperLogger.notify('Successfully completed job:', JOB_ID);
		}
	} catch (err) {
		exitCode = 1;
		harperLogger.error(err);
		jobObj.status = hdbTerms.JOB_STATUS_ENUM.ERROR;
		// get_job answers a refused bulk load with its structured permission report as the message.
		const report = err?.http_resp_msg;
		jobObj.message = report !== null && typeof report === 'object' ? report : err?.message ? err.message : err;
		if (err?.result !== undefined) jobObj.result = err.result;
		if (typeof err?.afterRecorded === 'function')
			continuation = { afterRecorded: err.afterRecorded, onNotRecorded: err.afterRecorded };
		jobObj.end_datetime = Date.now();
	} finally {
		// A rejected updateJob must not skip handle cleanup and exit scheduling below (that would
		// leak this worker's process-global RocksDB handles and leave the worker hanging).
		let recorded = false;
		// before the row reads ERROR, so a retry is not admitted while the archive it staged is on disk, and
		// while the row still has the request that names it: this write leaves the row without one
		if (jobObj.status === hdbTerms.JOB_STATUS_ENUM.ERROR) await releaseStagingOfJobById(JOB_ID);
		try {
			await jobs.updateJob(jobObj);
			recorded = true;
		} catch (updateErr) {
			harperLogger.error('Error updating job record on job worker exit:', updateErr);
		}
		// only once the row says what continues it: a restart before that would leave the row to read as abandoned
		const next = recorded ? continuation?.afterRecorded : continuation?.onNotRecorded;
		if (next) {
			try {
				await next();
			} catch (continueError) {
				harperLogger.error('Error continuing job after recording it:', continueError);
			}
		}
		// Release this worker's RocksDB handles before it exits. A job worker opens the whole
		// database graph via getDatabases(); rocksdb-js's registry is process-global and a thread
		// that exits without closing leaks its handles process-wide, which (among other costs)
		// blocks an online restore_backup from confirming the target database is closed. Best
		// effort — never let cleanup mask the job result.
		let databaseHandlesReleased = false;
		try {
			const { closeLoadedDatabases } = await import('../../resources/databases.ts');
			await closeLoadedDatabases({ requireClosed: true });
			databaseHandlesReleased = true;
		} catch (closeErr) {
			harperLogger.warn('Error releasing database handles on job worker exit:', closeErr);
		}
		try {
			await flushAnalyticsForExit();
		} catch (analyticsErr) {
			harperLogger.warn('Error flushing analytics on job worker exit:', analyticsErr);
		}
		if (databaseHandlesReleased) notifyJobCleanupComplete();
		// On Bun 1.3.13, calling process.exit() in a worker thread with lmdb-js loaded
		// while sibling workers are running causes a NAPI fatal error crash. Unref
		// parentPort (which broadcastWithAcknowledgement may have ref'd during schema
		// changes) so the event loop drains naturally without calling process.exit().
		parentPort?.unref();
		setTimeout(() => {
			realExit(exitCode);
		}, 3000).unref();
	}
})();
