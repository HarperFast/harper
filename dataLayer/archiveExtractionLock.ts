/**
 * One archive extraction at a time per instance, so the free space an extraction samples when it starts
 * already excludes every earlier upload's bytes. A file created exclusively, not an flock: an flock
 * taken on an HTTP worker would be stranded by the worker restarts a deploy performs.
 */
import { randomUUID } from 'node:crypto';
import {
	existsSync,
	linkSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { threadId } from 'node:worker_threads';
import { fileLockRelease, tryFileLock } from '@harperfast/rocksdb-js';
import { ClientError } from '../utility/errors/hdbError.ts';
import { getHdbBasePath } from '../utility/environment/environmentManager.ts';
import { processIncarnation } from '../server/threads/processIncarnation.ts';
import logger from '../utility/logging/harper_logger.ts';
import { RESTORE_RECEIPT_SUFFIX, readRestoreReceiptFile } from './restoreReceipt.ts';

const EXTRACTION_LOCK_FILE = '.restore-extraction.lock';
// never removed: removing an OS-locked file lets two contenders lock different files of one name
const TAKEOVER_LOCK_FILE = '.restore-extraction.reclaim.lock';
// what a version before the takeover lock serialized takeovers with; only startup removes one
const LEGACY_RECLAIM_MARKER_INFIX = '.reclaim-';
const TEMP_SUFFIX = '.tmp';
/** The suffix of the directory holding a database's staging areas, beside its receipt; see archiveStaging.ts. */
const STAGED_SUFFIX = '.staged';

interface ExtractionLockOwner {
	incarnation: string | undefined;
	thread_id: number;
	pid: number;
	staging_id: string;
	/** Every directory this extraction may create, the engine's first, so whoever finds it abandoned can remove them. */
	areas: string[];
	/** The areas of abandoned extractions this one took over, each judged and removed like `areas`. */
	abandoned?: string[][];
}

export function extractionLockPath(): string {
	return join(getHdbBasePath(), EXTRACTION_LOCK_FILE);
}

function takeoverLockPath(path: string): string {
	return join(dirname(path), TAKEOVER_LOCK_FILE);
}

function readOwner(path: string): ExtractionLockOwner | undefined {
	try {
		const owner = JSON.parse(readFileSync(path, 'utf8'));
		return owner !== null && typeof owner === 'object' ? owner : undefined;
	} catch {
		return undefined;
	}
}

function processAlive(pid: unknown): boolean {
	if (!Number.isInteger(pid)) return false;
	try {
		process.kill(pid as number, 0);
		return true;
	} catch (error: any) {
		return error?.code === 'EPERM';
	}
}

function staleOwner(owner: ExtractionLockOwner | undefined): boolean {
	return owner !== undefined && owner.incarnation !== processIncarnation && !processAlive(owner.pid);
}

function sameOwner(a: ExtractionLockOwner | undefined, b: ExtractionLockOwner): boolean {
	return a != null && a.staging_id === b.staging_id && a.incarnation === b.incarnation && a.pid === b.pid;
}

/** Written whole beside the lock first, so the lock never exists without its owner in it. */
function placeLock(path: string, owner: ExtractionLockOwner, place: (temp: string, path: string) => void): void {
	const temp = `${path}.${process.pid}-${threadId}-${randomUUID()}${TEMP_SUFFIX}`;
	try {
		writeFileSync(temp, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
		place(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

/**
 * Replaces a stale lock with `owner`'s, which inherits the stale owner's areas, so they stay named by a
 * lock until they are gone. The OS lock makes the check and the replacement one step no other contender
 * interleaves. It is held only across synchronous code, so a process that dies releases it; a worker
 * terminated inside it leaves it held until the process exits. False when the lock no longer names `stale`.
 */
function takeOverStaleLock(path: string, stale: ExtractionLockOwner, owner: ExtractionLockOwner): boolean {
	const token = tryFileLock(takeoverLockPath(path));
	if (token === 0) {
		throw new ClientError(
			'Another restore is taking over an abandoned archive extraction on this instance; retry shortly',
			409
		);
	}
	try {
		if (!sameOwner(readOwner(path), stale)) return false;
		owner.abandoned = areaGroups(stale);
		placeLock(path, owner, renameSync);
		return true;
	} finally {
		fileLockRelease(token);
	}
}

export async function acquireExtractionLock(stagingId: string, areas: string[]): Promise<() => void> {
	const path = extractionLockPath();
	const owner: ExtractionLockOwner = {
		incarnation: processIncarnation,
		thread_id: threadId,
		pid: process.pid,
		staging_id: stagingId,
		areas,
	};
	const release = () => {
		if (readOwner(path)?.staging_id === stagingId) rmSync(path, { force: true });
	};
	for (let attempt = 0; ; attempt++) {
		try {
			placeLock(path, owner, linkSync);
			return release;
		} catch (error: any) {
			if (error?.code !== 'EEXIST' || attempt > 0) throw refusal(error);
			const held = readOwner(path);
			if (!staleOwner(held)) throw refusal(error);
			if (takeOverStaleLock(path, held!, owner)) break;
		}
	}
	try {
		await removeAbandonedAreas({ ...owner, areas: [] });
	} catch (error) {
		release();
		throw error;
	}
	return release;
}

function refusal(error: any): Error {
	if (error?.code !== 'EEXIST') return error;
	return new ClientError(
		'Another archive is being extracted for a restore on this instance; retry once it is extracted',
		409
	);
}

/** Whether a restore receipt names the staging, or cannot be read and so might. */
export function receiptHoldsStaging(engineArea: string): boolean {
	const stagedDir = dirname(engineArea);
	if (!basename(stagedDir).endsWith(STAGED_SUFFIX)) return false;
	const receiptPath = join(
		dirname(stagedDir),
		basename(stagedDir).slice(0, -STAGED_SUFFIX.length) + RESTORE_RECEIPT_SUFFIX
	);
	const read = readRestoreReceiptFile(receiptPath);
	if (read.kind === 'absent') return false;
	if (read.kind === 'unreadable') return true;
	return [read.receipt.staging_dir, ...(read.receipt.superseded_staging_dirs ?? [])].includes(engineArea);
}

function areaGroups(owner: ExtractionLockOwner | undefined): string[][] {
	const groups = [owner?.areas, ...(Array.isArray(owner?.abandoned) ? owner.abandoned : [])];
	return groups
		.filter((group) => Array.isArray(group))
		.map((group) => group!.filter((area) => typeof area === 'string'))
		.filter((group) => group.length > 0);
}

/** Every part of an extraction, or none: only the engine area holds the record, so parts are never judged alone. */
async function removeAbandonedAreas(owner: ExtractionLockOwner | undefined): Promise<void> {
	const { removeStagingArea } = await import('./archiveStaging.ts');
	for (const areas of areaGroups(owner)) {
		if (!receiptHoldsStaging(areas[0])) await removeStagingArea(areas);
	}
}

/**
 * Whether the exited thread handed its extraction to a job before dying: it queues the job while holding
 * the lock. A job no worker was started for is withdrawn, so a start it asked for that arrives later is
 * dropped, and its row is settled and the areas removed. Undecidable, the areas stay for the startup sweep.
 */
async function handedToJob(owner: ExtractionLockOwner): Promise<boolean> {
	try {
		const { jobStagingId, settleUndispatchedJob, unfinishedJobsOwnedHere, withdrawUnstartedJob } =
			await import('../server/jobs/jobOwnership.ts');
		let handed = false;
		for await (const job of unfinishedJobsOwnedHere()) {
			if (jobStagingId(job) !== owner.staging_id) continue;
			// a deferred row ran: its worker armed a restart restore and exited
			if (job.deferred_to != null || !withdrawUnstartedJob(job.id)) handed = true;
			else {
				// the area is removed either way, so the row it leaves unfinished refuses nothing
				await settleUndispatchedJob(job.id).catch((error) =>
					logger.error(`Could not settle job ${job.id}, withdrawn when its queuing thread exited`, error)
				);
			}
		}
		return handed;
	} catch (error) {
		logger.error(
			`Could not tell whether a job holds the archive staged as ${owner.staging_id}; the next startup removes it if none does`,
			error
		);
		return true;
	}
}

/**
 * On the main thread, when a thread exits: the extraction it held, and the areas that extraction left
 * unless a running job holds them. The lock is released only once they are gone, so no new extraction
 * samples space they still hold.
 */
export async function releaseExtractionOfExitedThread(exitedThreadId: number): Promise<void> {
	const path = extractionLockPath();
	if (!existsSync(path)) return;
	const owner = readOwner(path);
	if (owner?.incarnation !== processIncarnation || owner.thread_id !== exitedThreadId) return;
	// its own areas only: those it took over were never a job's
	if (await handedToJob(owner)) await removeAbandonedAreas({ ...owner, areas: [] });
	else await removeAbandonedAreas(owner);
	try {
		unlinkSync(path);
	} catch (error: any) {
		if (error?.code !== 'ENOENT') throw error;
	}
}

/**
 * At startup, where the server owns the instance: a lock an earlier process left, with whatever its
 * extraction left, and any reclaim marker an earlier version's contender died holding. Its process id may
 * since have been reused, so it is not consulted.
 */
export async function releaseStaleExtractionLock(): Promise<void> {
	const path = extractionLockPath();
	for (const name of listBaseDir(dirname(path))) {
		const marker = name.startsWith(EXTRACTION_LOCK_FILE + LEGACY_RECLAIM_MARKER_INFIX);
		// a temp names its creator's pid; this process's threads may be creating one now
		const strayTemp =
			name.startsWith(`${EXTRACTION_LOCK_FILE}.`) &&
			name.endsWith(TEMP_SUFFIX) &&
			!name.startsWith(`${EXTRACTION_LOCK_FILE}.${process.pid}-`);
		if (marker || strayTemp) rmSync(join(dirname(path), name), { force: true });
	}
	if (!existsSync(path)) return;
	const owner = readOwner(path);
	if (owner?.incarnation === processIncarnation) return;
	await removeAbandonedAreas(owner);
	// a contender may have taken it over meanwhile
	const token = tryFileLock(takeoverLockPath(path));
	if (token === 0) return;
	try {
		const current = readOwner(path);
		if (owner === undefined ? current === undefined : sameOwner(current, owner)) rmSync(path, { force: true });
	} finally {
		fileLockRelease(token);
	}
}

function listBaseDir(directory: string): string[] {
	try {
		return readdirSync(directory);
	} catch {
		return [];
	}
}

let watching = false;

/** Main thread only, once per process. */
export function watchExtractionLockOwners(onThreadExit: (listener: (threadId: number) => void) => void): void {
	if (watching) return;
	watching = true;
	onThreadExit((exitedThreadId) => {
		releaseExtractionOfExitedThread(exitedThreadId).catch((error) =>
			logger.error('Could not release the archive extraction of an exited thread', error)
		);
	});
}
