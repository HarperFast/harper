/**
 * `restore_backup_archive` with a `source`: the restore job pulls the archive itself, through the adapter
 * the source names, and stages it as an upload is staged. The source's credentials never reach the job
 * row: it holds `archive_source`, built from an allowlist, and the full source reaches the job's first
 * worker only, in its spawn data. See dataLayer/DESIGN.md.
 */
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isMainThread, workerData } from 'node:worker_threads';
import { ClientError, ServerError } from '../utility/errors/hdbError.ts';
import { OPERATIONS_ENUM } from '../utility/hdbTerms.ts';
import { assertNoReplicationPeers } from '../server/replicationMembership.ts';
import { adapterFor } from './archiveSources/index.ts';
import { openArchiveFeed, pullPolicy } from './archiveSources/feed.ts';
import { ArchiveAcquisition } from './archiveSources/scope.ts';
import type { TransientCredential } from './archiveSources/types.ts';
import { archiveTarget, assertTargetAdmitsArchive, readArchiveRestoreOptions, stageArchive } from './restoreArchive.ts';
import { requireSuperUser } from './rocksdbBackup.ts';
import { recordJobStaging } from '../server/jobs/jobOwnership.ts';

// server/jobs/jobRunner.ts registers it under the same name
const ARCHIVE_CREDENTIAL_WORKER_DATA = 'archiveCredential';

// what a pull job's row may hold besides `archive_source`; anything else the client sent is not copied
const DURABLE_FIELDS = [
	'operation',
	'hdb_user',
	'database',
	'schema',
	'on_restart',
	'retain_previous',
	'sha256',
	'accept_incompatible_backup',
	'allow_engine_only',
	'accept_unverified_blobs',
];

/**
 * Admits the request, then queues the job with the persisted form of its source; the full source goes
 * to `executeJob` only as the transient credential it hands the job's worker.
 */
export async function restoreBackupFromSource(
	request: any,
	executeJob: (json: any, transient: TransientCredential) => Promise<{ message: string; job_id: string }>
): Promise<Record<string, unknown>> {
	const { source, payload, ...rest } = request;
	if (payload !== undefined) {
		if (typeof payload?.destroy === 'function' && !payload.destroyed) payload.destroy();
		throw new ClientError(`Send the archive either as 'payload' (an upload) or as 'source' (a pull), not both`);
	}
	requireSuperUser(request, OPERATIONS_ENUM.RESTORE_BACKUP);
	const options = readArchiveRestoreOptions(rest);
	const adapter = adapterFor(source);
	const { spec, transient } = adapter.parse(source);
	const { databaseDir } = archiveTarget(options.databaseName);
	assertNoReplicationPeers(options.databaseName);
	await assertTargetAdmitsArchive(options.databaseName, databaseDir, 'online', options.onRestart);
	const durable: Record<string, unknown> = { archive_source: adapter.persisted(spec) };
	for (const field of DURABLE_FIELDS) if (rest[field] !== undefined) durable[field] = rest[field];
	const queued = await executeJob(durable, transient);
	return { ...queued, pulling_from: adapter.describe(spec) };
}

function spawnCredential(): TransientCredential | undefined {
	return isMainThread ? undefined : workerData?.[ARCHIVE_CREDENTIAL_WORKER_DATA];
}

export function assertArchiveSourceQueued(archiveSource: unknown): void {
	adapterFor(archiveSource, 'archive_source');
}

/**
 * In the job: admits the target again, since the state may have moved since the request, then pulls and
 * stages the archive under the extraction lock. Returns the staging id. Fails closed when this worker was
 * not handed the source, or was handed one the row does not name.
 */
export async function stagePulledArchive(
	request: any,
	credential: TransientCredential | undefined = spawnCredential()
): Promise<string> {
	const { archive_source: persisted, ...rest } = request;
	const adapter = adapterFor(persisted, 'archive_source');
	if (!credential?.source) {
		throw new ServerError(
			`This restore job's worker holds no credentials for ${adapter.type} source: they reach only the first worker a pull job starts, so the job cannot be run again; send the restore again`
		);
	}
	const { spec } = adapter.parse(credential.source);
	if (!isDeepStrictEqual(adapter.persisted(spec), persisted)) {
		throw new ServerError(`This restore job's worker was handed the credentials of a different source`);
	}
	const options = readArchiveRestoreOptions(rest);
	const { databaseDir, blobRoots } = archiveTarget(options.databaseName);
	assertNoReplicationPeers(options.databaseName);
	await assertTargetAdmitsArchive(options.databaseName, databaseDir, 'online', options.onRestart);
	const policy = pullPolicy();
	const { stagingDir } = await stageArchive(
		new ArchiveAcquisition((scope) => openArchiveFeed(adapter, spec, scope), {
			deadline: Date.now() + policy.timeoutMs,
			idleTimeoutMs: policy.idleTimeoutMs,
		}),
		{
			databaseName: options.databaseName,
			databaseDir,
			blobRoots,
			acceptIncompatible: options.acceptIncompatible,
			allowEngineOnly: options.allowEngineOnly,
			sha256: options.sha256,
			restoredFrom: adapter.describe(spec),
			online: { onRestart: options.onRestart },
			handOff: ({ record }) => recordJobStaging(record.staging_id),
		}
	);
	return basename(stagingDir);
}
