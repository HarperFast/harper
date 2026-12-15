import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort } from 'node:worker_threads';
import { get } from '../../utility/environment/environmentManager.js';
import { CONFIG_PARAMS } from '../../utility/hdbTerms.ts';
import harperLogger from '../../utility/logging/harper_logger.js';

const logger = harperLogger.forComponent('replication').conditional;

export const CLONE_ATTEMPT_FILE = '.cloneAttempt.json';
export const CLONE_COMPLETION_GRACE_MS = 60_000;
export const CLONE_COMPLETED_AT_ENV = 'HARPER_CLONE_COMPLETED_AT';
/** Worker to main thread, per failed replication session during a clone attempt: `{ database, message }`. */
export const CLONE_COPY_FAILURE_MESSAGE = 'clone-copy-failure';

/**
 * Set while a clone has yet to decide which databases it restores from its leader's snapshot, and inherited by the
 * workers started meanwhile, so replication creates no database the snapshot would then have to replace. The
 * clone clears it and restarts its workers once it has decided.
 */
export const CLONE_SNAPSHOT_HOLD_ENV = 'HARPER_CLONE_SNAPSHOT_HOLD';
export function cloneHoldsNewDatabases(): boolean {
	return Boolean(process.env[CLONE_SNAPSHOT_HOLD_ENV]);
}

/** Set before workers start by a resumed setup that proves its joined databases' own logs after they have. */
export const CLONE_PROOF_PENDING_ENV = 'HARPER_CLONE_PROOF_PENDING';

/** Whether clone setup in this process may still prove or revoke a joined database's own log. */
export function cloneMayProveJoinedDatabases(): boolean {
	return cloneHoldsNewDatabases() || Boolean(process.env[CLONE_PROOF_PENDING_ENV]);
}

type CopyFailure = { database: string; message: string };
let copyFailureListener: ((failure: CopyFailure) => void) | undefined;

export function onCloneCopyFailure(listener: (failure: CopyFailure) => void): void {
	copyFailureListener = listener;
}

/** A single-threaded instance runs its subscriptions on the main thread, with no port to post to. */
export function reportCloneCopyFailure(failure: CopyFailure): void {
	if (parentPort) parentPort.postMessage({ type: CLONE_COPY_FAILURE_MESSAGE, ...failure });
	else copyFailureListener?.(failure);
}

type CloneAttemptMarker = {
	attemptId?: unknown;
	leaderHost?: unknown;
	completedAt?: unknown;
};

export function cloneAttemptPath(rootPath: string): string {
	return join(rootPath, CLONE_ATTEMPT_FILE);
}

export function reusableCloneAttemptId(marker: CloneAttemptMarker | undefined, leaderHost: string | undefined) {
	return marker?.completedAt === undefined && marker?.leaderHost === leaderHost && typeof marker?.attemptId === 'string'
		? marker.attemptId
		: undefined;
}

export function completeCloneAttempt(rootPath: string, completedAt = Date.now()): string | undefined {
	const path = cloneAttemptPath(rootPath);
	let marker: CloneAttemptMarker;
	try {
		marker = JSON.parse(readFileSync(path, 'utf8'));
	} catch (error) {
		logger.warn?.('Could not read the clone attempt while marking it complete', error);
		return undefined;
	}
	if (typeof marker?.attemptId !== 'string') return undefined;
	try {
		const temporaryPath = `${path}.${process.pid}.tmp`;
		writeFileSync(temporaryPath, JSON.stringify({ ...marker, completedAt }), { encoding: 'utf8', mode: 0o600 });
		renameSync(temporaryPath, path);
	} catch (error) {
		logger.warn?.('Could not mark the clone attempt complete', error);
	}
	return marker.attemptId;
}

/**
 * The host this node is currently being cloned from, or undefined when no clone is in flight. Both halves
 * are required because each covers the other's failure mode: the environment variable proves this
 * *process* is a clone run (a plain `harper run` restart never sets it, so a marker left by a killed
 * clone authorizes nothing), and the marker proves the attempt has not been retired (clearing the variable
 * on the main thread leaves every already-running worker's inherited copy set). A completed marker remains
 * eligible only for the bounded reverse-connect grace; an inherited completion time provides the same bound
 * across an internal restart if stamping the marker failed. A marker that names no source reads as no attempt.
 *
 * The inherited completion time carries no attempt id, so it is sound only while `cloneNode()` runs at most
 * once per process (`bin/harper.js`): a second attempt could leave a worker forked under the first carrying
 * that attempt's stamp, which would then bound the new in-flight marker.
 */
export function cloneAttemptSource(rootPath: string = get(CONFIG_PARAMS.ROOTPATH)): string | undefined {
	try {
		if (!process.env.HARPER_CLONE_ATTEMPT || !rootPath) return undefined;
		const path = cloneAttemptPath(rootPath);
		if (!existsSync(path)) return undefined;
		const marker: CloneAttemptMarker = JSON.parse(readFileSync(path, 'utf8'));
		if (retired(marker)) return undefined;
		const source = marker?.leaderHost;
		return typeof source === 'string' && source ? source : undefined;
	} catch (error) {
		// A marker that cannot be read disables the base-copy filter for the rest of the clone, and nothing
		// else reports that, so it is worth a line even though the answer is still "copy in full".
		logger.warn?.('Could not read the clone attempt marker', error);
		return undefined;
	}
}

/**
 * The id of the clone attempt this process is running, while it is in flight (the window
 * `cloneAttemptSource` uses). A marker that is present but unreadable, or names no attempt, throws: read
 * as "no attempt", it would skip the record-lock reclone check for the copy asking.
 */
export function liveCloneAttempt(rootPath: string = get(CONFIG_PARAMS.ROOTPATH)): string | undefined {
	const attemptId = process.env.HARPER_CLONE_ATTEMPT;
	if (!attemptId || !rootPath) return undefined;
	const markerPath = cloneAttemptPath(rootPath);
	let text: string;
	try {
		text = readFileSync(markerPath, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
		throw error;
	}
	const marker: CloneAttemptMarker = JSON.parse(text);
	if (typeof marker?.attemptId !== 'string' || !marker.attemptId.trim())
		throw new Error(`The clone attempt marker ${markerPath} names no attempt`);
	if (Number.isNaN(completionTime(marker)))
		throw new Error(`The clone attempt marker ${markerPath} has an unreadable completion time`);
	return marker.attemptId === attemptId && !retired(marker) ? attemptId : undefined;
}

function completionTime(marker: CloneAttemptMarker | undefined): number | undefined {
	const completedAt = marker?.completedAt ?? process.env[CLONE_COMPLETED_AT_ENV];
	if (completedAt === undefined) return undefined;
	const parsed = typeof completedAt === 'string' ? (completedAt.trim() ? Number(completedAt) : NaN) : completedAt;
	return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : NaN;
}

function retired(marker: CloneAttemptMarker | undefined): boolean {
	const completedAt = completionTime(marker);
	if (completedAt === undefined) return false;
	const now = Date.now();
	return (
		Number.isNaN(completedAt) ||
		completedAt - now > CLONE_COMPLETION_GRACE_MS ||
		completedAt + CLONE_COMPLETION_GRACE_MS <= now
	);
}
