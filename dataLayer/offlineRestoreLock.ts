/**
 * Harper and an offline archive restore never run on one instance at once: startup's cleanup would take
 * the restore's staging, which no receipt names until the restore claims its database, for an earlier
 * process's leftovers. Harper's process holds this lock exclusively from its first step to its exit, and an
 * offline archive restore holds it shared for its whole run, so offline restores still overlap each other.
 * The kernel releases it when its holder dies, so a reused process id never reads as a running restore.
 */
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileLockRelease, tryFileLock } from '@harperfast/rocksdb-js';
import { ClientError } from '../utility/errors/hdbError.ts';
import { getHdbBasePath } from '../utility/environment/environmentManager.ts';
import logger from '../utility/logging/harper_logger.ts';

// never removed: removing an OS-locked file lets two contenders lock different files of one name
const LOCK_FILE = '.restore-offline.lock';
// who holds it shared, for the refusal; beside the lock, whose bytes a Windows lock can make unreadable
const OWNER_PREFIX = '.restore-offline.';
const OWNER_SUFFIX = '.json';

let serverToken = 0;

function isOwnerRecord(name: string): boolean {
	return name.startsWith(OWNER_PREFIX) && name.endsWith(OWNER_SUFFIX);
}

function listDir(directory: string): string[] {
	try {
		return readdirSync(directory);
	} catch {
		return [];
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

/** Only for the message: a record whose restore died and whose pid was reused may be named too. */
function runningRestores(base: string): string[] {
	const running: string[] = [];
	for (const name of listDir(base)) {
		if (!isOwnerRecord(name)) continue;
		try {
			const { pid, database } = JSON.parse(readFileSync(join(base, name), 'utf8'));
			if (typeof database === 'string' && processAlive(pid)) running.push(`database '${database}' (pid ${pid})`);
		} catch {
			// removed or half-written: the refusal stands without it
		}
	}
	return running.sort();
}

/**
 * Called by Harper's process before it touches the instance; holds the lock until the process exits.
 * Returns why Harper must not start when an offline archive restore holds it.
 */
export function holdServerAdmission(): string | undefined {
	if (serverToken !== 0) return;
	const base = getHdbBasePath();
	if (!base) return;
	const path = join(base, LOCK_FILE);
	const token = tryFileLock(path);
	if (token === 0) {
		const running = runningRestores(base);
		return running.length > 0
			? `An offline restore_backup of ${running.join(', ')} is running on this instance; start Harper once it has finished`
			: `An offline restore_backup, or another Harper process, holds ${path}; start Harper once it has finished`;
	}
	serverToken = token;
	// no offline restore can hold it now, so every record is one a dead restore left
	for (const name of listDir(base)) {
		if (!name.startsWith(OWNER_PREFIX) || name === LOCK_FILE) continue;
		try {
			rmSync(join(base, name), { force: true });
		} catch (error) {
			logger.warn(`Could not remove ${name}, which an offline restore that has ended left`, error);
		}
	}
}

/** For an offline archive restore's whole run, from before it reads any restore state to its last cleanup. */
export function holdOfflineArchiveRestore(databaseName: string): () => void {
	const base = getHdbBasePath();
	const token = tryFileLock(join(base, LOCK_FILE), true);
	if (token === 0) {
		throw new ClientError(
			'Harper is running or starting on this instance; run restore_backup again once it has started, which restores through it, or stop Harper first',
			409
		);
	}
	const record = join(base, `${OWNER_PREFIX}${process.pid}-${randomUUID()}${OWNER_SUFFIX}`);
	const temp = `${record}.tmp`;
	try {
		writeFileSync(temp, JSON.stringify({ pid: process.pid, database: databaseName }), { mode: 0o600 });
		renameSync(temp, record);
	} catch (error) {
		rmSync(temp, { force: true });
		logger.warn('Could not record this offline restore for the refusal a starting Harper prints', error);
	}
	return () => {
		try {
			rmSync(record, { force: true });
		} catch (error) {
			logger.warn(`Could not remove ${record}; the next Harper start removes it`, error);
		} finally {
			fileLockRelease(token);
		}
	};
}
