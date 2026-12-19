import { isMainThread, workerData } from 'node:worker_threads';

/** The workerData key a job's first worker is handed its request's credentials under; see server/jobs/jobRunner.ts. */
export const ARCHIVE_CREDENTIAL_WORKER_DATA = 'archiveCredential';

/** What this job worker was spawned with: the source of a pull, or the destination of an export. Undefined on any other thread. */
export function spawnedArchiveCredential(): Record<string, any> | undefined {
	return isMainThread ? undefined : workerData?.[ARCHIVE_CREDENTIAL_WORKER_DATA];
}
