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
const OWNER_RECORD = /^\.restore-offline\.\d+-[0-9a-f-]{36}\.json(\.tmp)?$/;

let serverToken = 0;

function isOwnerRecord(name: string): boolean {
	return OWNER_RECORD.test(name) && !name.endsWith('.tmp');
}

function lockFile(path: string, shared: boolean): number {
	try {
		return tryFileLock(path, shared);
	} catch (error: any) {
		throw new Error(
			`Cannot open ${path}, which keeps Harper and offline archive restores from running at once (${error?.code ?? error?.message}); make it readable and writable by the account that runs Harper`,
			{ cause: error }
		);
	}
}

function listDir(directory: string): string[] {
	try {
		return readdirSync(directory);
	} catch {
		return [];
	}
}

function processAlive(pid: unknown): boolean {
	if (!Number.isInteger(pid) || (pid as number) <= 0) return false;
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
			if (typeof database === 'string' && processAlive(pid))
				running.push(`database '${database}' (recorded pid ${pid})`);
		} catch {
			// removed or half-written: the refusal stands without it
		}
	}
	return running.sort();
}

/** Held until the process exits; returns why Harper must not start when it cannot be taken. */
export function holdServerAdmission(): string | undefined {
	// a restart relaunches from the process that already holds it
	if (serverToken !== 0) return;
	const base = getHdbBasePath();
	if (!base) return;
	const path = join(base, LOCK_FILE);
	const token = lockFile(path, false);
	if (token === 0) {
		const running = runningRestores(base);
		return running.length > 0
			? `An offline restore_backup of ${running.join(', ')} is running on this instance; start Harper once it has finished`
			: `An offline restore_backup, or another Harper process, holds ${path}; start Harper once it has finished`;
	}
	serverToken = token;
	// no offline restore can hold it now, so every record is one a dead restore left
	for (const name of listDir(base)) {
		if (!OWNER_RECORD.test(name)) continue;
		try {
			rmSync(join(base, name), { force: true });
		} catch (error) {
			logger.warn(`Could not remove ${name}, which an offline restore that has ended left`, error);
		}
	}
}

export function holdOfflineArchiveRestore(databaseName: string): () => void {
	const base = getHdbBasePath();
	const token = lockFile(join(base, LOCK_FILE), true);
	if (token === 0) {
		throw new ClientError(
			'Harper is running or starting on this instance; stop it and run restore_backup again, or, except for the system database, run it again once Harper has started, which restores through it',
			409
		);
	}
	const record = join(base, `${OWNER_PREFIX}${process.pid}-${randomUUID()}.json`);
	const temp = `${record}.tmp`;
	try {
		writeFileSync(temp, JSON.stringify({ pid: process.pid, database: databaseName }), { mode: 0o600 });
		renameSync(temp, record);
	} catch (error) {
		logger.warn('Could not record this offline restore for the refusal a starting Harper prints', error);
		try {
			rmSync(temp, { force: true });
		} catch {
			// the next Harper start removes it
		}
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
