/**
 * `export_backup_archive`: a job streams the `get_backup` archive of one database to a destination, in
 * parts, with no scratch disk. The destination's credentials never reach the job row: it holds
 * `archive_destination`, built from an allowlist, and the full destination reaches the job's one worker
 * only, in its spawn data. See dataLayer/DESIGN.md.
 */
import { isDeepStrictEqual } from 'node:util';
import { ClientError, ServerError } from '../utility/errors/hdbError.ts';
import { OPERATIONS_ENUM, SYSTEM_SCHEMA_NAME } from '../utility/hdbTerms.ts';
import logger from '../utility/logging/harper_logger.ts';
import { spawnedArchiveCredential } from './archiveCredential.ts';
import { destinationAdapterFor } from './archiveDestinations/index.ts';
import type { TransientDestination } from './archiveDestinations/types.ts';
import { exportPolicy, uploadArchive, type UploadProgress } from './archiveDestinations/upload.ts';
import harperBridge from './harperBridge/harperBridge.ts';
import {
	currentJobId,
	requireBooleanOption,
	requireRocksRootStore,
	requireSuperUser,
	validateDatabaseName,
} from './rocksdbBackup.ts';

const OPERATION = OPERATIONS_ENUM.EXPORT_BACKUP_ARCHIVE;
// what an export job's row may hold besides `archive_destination`; anything else the client sent is not copied
const DURABLE_FIELDS = ['operation', 'hdb_user', 'database', 'schema', 'gzip', 'exclude_blobs'];
const PROGRESS_INTERVAL_MS = 5000;

interface ExportOptions {
	databaseName: string;
	gzip: boolean;
	excludeBlobs: boolean;
}

function readExportOptions(request: any): ExportOptions {
	if (request.table !== undefined || request.tables !== undefined) {
		throw new ClientError(`'table'/'tables' are not options of ${OPERATION}: it sends the whole database`);
	}
	const databaseName = request.database || request.schema || 'data';
	validateDatabaseName(databaseName);
	if (databaseName === SYSTEM_SCHEMA_NAME) {
		throw new ClientError(`${OPERATION} does not send the '${SYSTEM_SCHEMA_NAME}' database`);
	}
	const gzip = request.gzip === undefined || requireBooleanOption(request.gzip, 'gzip');
	const excludeBlobs = requireBooleanOption(request.exclude_blobs, 'exclude_blobs');
	requireRocksRootStore(databaseName, OPERATION);
	return { databaseName, gzip, excludeBlobs };
}

// Held on the main thread from admission until the job's worker reports its work done or exits: an
// export holds a snapshot of the database and a part of the archive in memory for as long as the upload takes.
let exporting: object | undefined;

/**
 * Admits the request, then queues the job with the persisted form of its destination; the full
 * destination goes to `executeJob` only as the transient credential it hands the job's worker.
 */
export async function exportBackupToDestination(
	request: any,
	executeJob: (
		json: any,
		transient: TransientDestination,
		onWorkDone: () => void
	) => Promise<{ message: string; job_id: string }>
): Promise<Record<string, unknown>> {
	const { destination, ...rest } = request;
	requireSuperUser(request, OPERATION);
	readExportOptions(rest);
	const adapter = destinationAdapterFor(destination);
	const { spec, transient } = adapter.parse(destination);
	if (exporting) {
		throw new ClientError(`An ${OPERATION} job is already running on this instance; wait for it to finish`, 409);
	}
	const reservation = (exporting = {});
	const release = () => {
		if (exporting === reservation) exporting = undefined;
	};
	const durable: Record<string, unknown> = { archive_destination: adapter.persisted(spec) };
	for (const field of DURABLE_FIELDS) if (rest[field] !== undefined) durable[field] = rest[field];
	let queued: { message: string; job_id: string };
	try {
		queued = await executeJob(durable, transient, release);
	} catch (error) {
		release();
		throw error;
	}
	return { ...queued, exporting_to: adapter.describe(spec) };
}

/** Writes are serialized and at most one per interval; a failed one costs a progress reading, never the export. */
function progressReporter(jobId: string | undefined) {
	let written = Promise.resolve();
	let lastWrite = 0;
	const write = (progress: UploadProgress) => {
		written = written
			.then(async () => {
				const { updateJob } = await import('../server/jobs/jobs.ts');
				await updateJob({ id: jobId, progress });
			})
			.catch((error) => logger.warn(`Could not record the progress of job ${jobId}:`, error));
	};
	return {
		report(progress: UploadProgress, now = Date.now()) {
			if (jobId === undefined || now - lastWrite < PROGRESS_INTERVAL_MS) return;
			lastWrite = now;
			write(progress);
		},
		async finish(progress: UploadProgress) {
			if (jobId !== undefined) write(progress);
			await written;
		},
		settled: () => written,
	};
}

/**
 * In the job: sends the archive and resolves with what `restore_backup_archive` needs to check it. Fails
 * closed when this worker was not handed the destination, or was handed one the row does not name.
 */
export async function sendBackupArchive(
	request: any,
	credential: TransientDestination | undefined = spawnedArchiveCredential() as TransientDestination | undefined,
	jobId: string | undefined = currentJobId()
): Promise<Record<string, unknown>> {
	try {
		return await sendArchive(request, credential, jobId);
	} finally {
		// before the job's terminal write, however it ended: a caller that sees the job settled is admitted for the next
		const { reportJobWorkDone } = await import('../server/jobs/jobRunner.ts');
		await reportJobWorkDone();
	}
}

async function sendArchive(
	request: any,
	credential: TransientDestination | undefined,
	jobId: string | undefined
): Promise<Record<string, unknown>> {
	const { archive_destination: persisted, ...rest } = request;
	const adapter = destinationAdapterFor(persisted, 'archive_destination');
	if (!credential?.destination) {
		throw new ServerError(
			`This export job's worker holds no credentials for its ${adapter.type} destination: they reach only the one worker an export job starts, so the job cannot be run again; send the export again`
		);
	}
	const { spec } = adapter.parse(credential.destination);
	if (!isDeepStrictEqual(adapter.persisted(spec), persisted)) {
		throw new ServerError(`This export job's worker was handed the credentials of a different destination`);
	}
	const { databaseName, gzip, excludeBlobs } = readExportOptions(rest);
	const policy = exportPolicy();
	const progress = progressReporter(jobId);
	const archive = await harperBridge.getBackup({ database: databaseName, gzip, exclude_blobs: excludeBlobs });
	try {
		const sent = await uploadArchive(adapter, spec, archive, {
			timeoutMs: policy.timeoutMs,
			idleTimeoutMs: policy.idleTimeoutMs,
			onProgress: (uploaded) => progress.report(uploaded),
		});
		await progress.finish({ bytes_written: sent.bytes, parts: sent.parts });
		return {
			database: databaseName,
			destination: adapter.describe(spec),
			bytes: sent.bytes,
			sha256: sent.sha256,
			gzip,
			blobs: !excludeBlobs,
		};
	} finally {
		// a progress write must not land after the job's terminal one
		await progress.settled();
	}
}
