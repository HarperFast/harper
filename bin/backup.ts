import dotenv from 'dotenv';
('use strict');

import { createWriteStream } from 'node:fs';
import { rename, unlink } from 'node:fs/promises';
import { basename } from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as YAML from 'yaml';
import * as envMgr from '../utility/environment/environmentManager.ts';
envMgr.initSync();
import * as terms from '../utility/hdbTerms.ts';
import { buildRequest, cliOperations, resolveRequestOptions } from './cliOperations.ts';
import { loadCredentials, normalizeTarget } from './cliCredentials.ts';
import { ClientError } from '../utility/errors/hdbError.ts';
import type { RestoreReceipt } from '../dataLayer/restoreReceipt.ts';
import { httpRequest } from '../utility/common_utils.ts';
import { initConfig } from '../config/configUtils.ts';
import { getHdbPid } from '../utility/processManagement/processManagement.ts';
import {
	cancelRestartRestoreOffline,
	createBackupOffline,
	deleteBackupOffline,
	listBackupsOffline,
	purgeBackupsOffline,
	assertNoArchivePin,
	readRestoreRequest,
	requireBooleanOption,
	restoreBackupOffline,
	verifyBackupOffline,
} from '../dataLayer/rocksdbBackup.ts';

const { OPERATIONS_ENUM } = terms;
const NON_DESTRUCTIVE_COMMANDS = new Set<string>([
	OPERATIONS_ENUM.CREATE_BACKUP,
	OPERATIONS_ENUM.LIST_BACKUPS,
	OPERATIONS_ENUM.VERIFY_BACKUP,
]);

/**
 * Runs a backup operation from the CLI. `command` is the operation name (e.g. `create_backup`);
 * there is no hyphenated alias. Each works whether or not Harper is running: RocksDB is
 * single-writer, so when a server is reachable the running process must own the database handle
 * and the operation is forwarded to it (also handling remote `target=` and auth); only when the
 * *local* server is stopped do we open the database/backup files directly. `get_backup` is the
 * exception — it streams a live snapshot from a running server and has no offline form.
 */
export async function runBackupCommand(command: string): Promise<void> {
	// Load .env before anything reads process.env — useOperationApi and resolveRequestOptions key
	// the local-vs-remote routing off HARPER_CLI_TARGET/CLI_TARGET, and without this a `.env`-
	// configured remote target would be invisible, silently running a destructive op locally
	// (cliOperations does the same on its first line).
	dotenv.config();
	const request = buildRequest();
	if (command === OPERATIONS_ENUM.RESTORE_BACKUP) {
		assertNoStrayWords();
		assertSourceAlone(request);
	}
	const databaseName = request.database || 'data';

	// We print results here (not by returning a string) so the CLI's top-level handler doesn't
	// re-emit them through logger.notify — this keeps output identical to forwarding the operation
	// to a running server, which the online branch below simply delegates to.
	if (command === OPERATIONS_ENUM.GET_BACKUP) {
		console.log(await downloadBackup(request, databaseName));
		return;
	}

	// Fall back to direct file access only when there is no server to talk to (no target and the
	// local instance is stopped). We never fall back on a *reachable* server's error response —
	// e.g. restore_backup rejecting the system/component-held database (whose offline path is to
	// stop the server and rerun this same command, which then takes the branch below).
	if (useOperationApi(request, command)) {
		request.operation = command;
		await cliOperations(request); // prints its own result, exactly like any forwarded operation
		return;
	}

	let result: any;
	switch (command) {
		case OPERATIONS_ENUM.CREATE_BACKUP:
			result = await createBackupOffline(databaseName, request.exclude_blobs === true);
			break;
		case OPERATIONS_ENUM.LIST_BACKUPS:
			result = await listBackupsOffline(databaseName);
			break;
		case OPERATIONS_ENUM.VERIFY_BACKUP:
			result = await verifyBackupOffline(databaseName, request.backup_id, request.verify_checksum);
			break;
		case OPERATIONS_ENUM.DELETE_BACKUP:
			result = await deleteBackupOffline(databaseName, request.backup_id);
			break;
		case OPERATIONS_ENUM.PURGE_BACKUPS:
			result = await purgeBackupsOffline(databaseName, request.keep_count);
			break;
		case OPERATIONS_ENUM.RESTORE_BACKUP: {
			// falling through would restore the latest managed backup instead
			if (request.source !== undefined) {
				throw new ClientError(
					`restore_backup source= needs the server running; start Harper and rerun, or download the archive and restore it with file=<path>`
				);
			}
			// before cancel: an archive restore refuses `cancel`, which would otherwise withdraw a pending one
			if (request.file !== undefined) {
				const { file, ...rest } = request;
				const { restoreArchiveOffline } = await import('../dataLayer/restoreArchive.ts');
				result = await restoreArchiveOffline(rest, file);
				break;
			}
			if (requireBooleanOption(request.cancel, 'cancel')) {
				result = await cancelRestartRestoreOffline(request);
				break;
			}
			const archiveRestore = requireBooleanOption(request.resume, 'resume')
				? await archiveRestoreToResume(databaseName)
				: undefined;
			if (archiveRestore?.route === 'on_restart') {
				const scheduled = `Database '${databaseName}' has a restore from an archive scheduled for startup`;
				throw new ClientError(
					archiveRestore.state === 'terminal'
						? `${scheduled} that has stopped retrying; start Harper and rerun restore_backup resume=true, or withdraw it with restore_backup cancel=true`
						: archiveRestore.state === 'applying'
							? // a cancel now would leave the half-replaced database blocked
								`${scheduled}, which had begun replacing it; start Harper, which retries it, and if it has stopped retrying, rerun restore_backup resume=true with Harper running`
							: `${scheduled}, which runs it when Harper starts; start Harper, or withdraw it with restore_backup cancel=true`,
					409
				);
			}
			if (archiveRestore) {
				readRestoreRequest(request, { offline: true });
				const { resumeArchiveRestoreOffline } = await import('../dataLayer/restoreArchive.ts');
				result = await resumeArchiveRestoreOffline(databaseName);
				break;
			}
			// ignoring one would restore now what was asked for at the next start, or without its rollback copy
			const needsServer = OFFLINE_RESTORE_UNSUPPORTED.filter((field) => requireBooleanOption(request[field], field));
			if (needsServer.length > 0) {
				const fields = needsServer.join(', ');
				throw new ClientError(
					`restore_backup ${fields} needs the server running; start Harper and rerun. With Harper stopped, restore now by omitting ${fields} (backup_id=<id> picks the backup, the latest by default), or withdraw a pending restart restore with cancel=true`
				);
			}
			assertNoArchivePin(request);
			result = await restoreBackupOffline(
				databaseName,
				request.backup_id,
				request.target_database,
				request.allow_engine_only,
				request.accept_incompatible_backup,
				request.immutable_source,
				request.accept_unverified_blobs
			);
			break;
		}
		default:
			throw new Error(`Unknown backup command '${command}'`);
	}
	console.log(YAML.stringify(result).trim());
}

const OFFLINE_RESTORE_UNSUPPORTED = ['on_restart', 'retain_previous', 'resume'];

/** `source=` names a new archive to pull; with `file`, `cancel` or `resume` the request means two things. */
function assertSourceAlone(request: any): void {
	if (request.source === undefined) return;
	const conflicting = ['file', 'cancel', 'resume'].filter((field) => request[field] !== undefined);
	if (conflicting.length > 0) {
		throw new ClientError(`restore_backup takes source= or ${conflicting.join(', ')}, not both`);
	}
}

async function archiveRestoreToResume(databaseName: string): Promise<RestoreReceipt | undefined> {
	const { resolveDatabasePath } = await import('../resources/databases.ts');
	const { interruptedArchiveRestoreReceipt, isStagedReceipt, readRestoreReceipt } =
		await import('../dataLayer/restoreReceipt.ts');
	const read = readRestoreReceipt(resolveDatabasePath(databaseName));
	if (read.kind !== 'valid' || !isStagedReceipt(read.receipt) || read.receipt.state === 'committed') return undefined;
	const { receipt } = read;
	return receipt.route === 'on_restart' || interruptedArchiveRestoreReceipt(receipt) ? receipt : undefined;
}

/**
 * The request parser drops a bare word after the command, which would turn `restore_backup x.tar.gz`
 * into a restore of the latest managed backup.
 */
function assertNoStrayWords(): void {
	const words: string[] = [];
	// buildRequest reads no `--flag value` pairs: a flag is ignored, and the word after it is a bare word too,
	// except the install path `--ROOTPATH <path>` names (getEnvCliRootPath)
	const args = process.argv.slice(2);
	for (let i = 0; i < args.length; i++) {
		if (args[i] === `--${terms.CONFIG_PARAMS.ROOTPATH.toUpperCase()}`) i++;
		else if (!args[i].startsWith('-') && !args[i].includes('=')) words.push(args[i]);
	}
	const stray = words[1];
	if (stray === undefined) return;
	throw new ClientError(
		`harper restore_backup takes key=value arguments, and '${stray}' is not one; to restore an archive, pass file=${stray}`
	);
}

/**
 * Whether the target of a saved `last_target` is the local instance (localhost / loopback). A
 * `harper login` against a local server saves `http://localhost:9925/`, which must NOT be treated as
 * a remote target — otherwise the offline backup commands would try to reach a stopped local server
 * instead of falling back to direct file access.
 */
function isLocalTarget(target: string): boolean {
	try {
		const url = new URL(target.includes('://') ? target : `http://${target}`);
		const host = url.hostname.replace(/^\[|\]$/g, ''); // strip IPv6 brackets
		return host === 'localhost' || host === '::1' || host.startsWith('127.');
	} catch {
		return false;
	}
}

/**
 * Whether to route a backup command through the operation API rather than direct file access. An
 * explicit `target=`/env target, or a saved `last_target` pointing at a *remote* server, always
 * implies talking to a server. A saved *local* `last_target` does not: the offline backup commands
 * exist to work on local files while the local server is stopped, so a local/absent target falls
 * through to the liveness check — the API only when the local instance is actually running
 * (`getHdbPid` verifies process liveness, so a stale pid file reads as stopped). A loopback URL can
 * still be a tunnel, container or another install, so for a destructive command this throws rather
 * than guess which one was meant.
 */
function useOperationApi(request: any, command: string): boolean {
	// normalized once so routing and the message read the same URL
	const lastTarget = normalizeTarget(loadCredentials()?.last_target);
	if (
		request.target ||
		process.env.HARPER_CLI_TARGET ||
		process.env.CLI_TARGET ||
		(lastTarget && !isLocalTarget(lastTarget))
	) {
		return true;
	}
	initConfig();
	if (getHdbPid()) return true;
	if (lastTarget && !NON_DESTRUCTIVE_COMMANDS.has(command)) {
		throw new ClientError(
			`Harper is not running here, and the saved CLI target ${lastTarget} may be a different Harper instance. ` +
				`To run ${command} on that server, pass target="${lastTarget}". ` +
				`To run it on this installation's files, first run: harper logout "${lastTarget}" (this removes its saved login).`
		);
	}
	return false;
}

/**
 * `get_backup` streams a full-snapshot tar of the database's current state from a running server
 * into a local file. It works against a remote server (`target=…`) or the local instance, resolving
 * the target and auth the same way as any other CLI operation; a local connection requires Harper to
 * be running (there is no offline form). For RocksDB the stream is gzipped by default (pass
 * `gzip=false` for a plain tar) and includes the database's file-backed blobs by default (pass
 * `exclude_blobs=true` for an engine-only archive). While stopped, use `create_backup` — a local
 * incremental directory backup — instead.
 */
async function downloadBackup(request: any, databaseName: string): Promise<string> {
	// only forward gzip/exclude_blobs when the user passed them — they are RocksDB-only options
	// (sending them unconditionally would fail LMDB downloads), and when unset the server applies its
	// own defaults (RocksDB gzips and includes blobs)
	const body: any = { operation: terms.OPERATIONS_ENUM.GET_BACKUP, database: databaseName };
	if (request.gzip !== undefined) body.gzip = request.gzip;
	if (request.exclude_blobs !== undefined) body.exclude_blobs = request.exclude_blobs;
	// resolveRequestOptions connects to a remote target (target=/env/saved) or the local domain
	// socket with auth; for a local connection it enforces that Harper is running.
	const { options } = await resolveRequestOptions(request);
	options.streamResponse = true;
	const response = await httpRequest(options, body);
	if (response.statusCode !== 200) {
		const chunks: Buffer[] = [];
		for await (const chunk of response) chunks.push(Buffer.from(chunk));
		throw new Error(`get_backup failed (${response.statusCode}): ${Buffer.concat(chunks).toString('utf8')}`);
	}
	// name the file after what the server is sending (RocksDB: <db>.tar[.gz]; LMDB: the database file).
	// basename() strips any path from the server-supplied filename — a malicious/compromised target
	// could otherwise return `../../…` and steer the write outside the cwd.
	const serverFilename = response.headers['content-disposition']?.match(/filename="([^"]+)"/)?.[1];
	const outputPath = request.out || (serverFilename && basename(serverFilename)) || `${databaseName}.backup`;
	// Stream to a temporary sibling and rename on success, so a network/server failure mid-download
	// neither truncates an existing known-good backup at `outputPath` nor leaves a partial file that
	// looks complete. The temp name is unique per process+time so concurrent downloads never collide.
	const tempPath = `${outputPath}.${process.pid}-${Date.now()}.part`;
	try {
		await pipeline(response, createWriteStream(tempPath, { flags: 'wx' }));
		await rename(tempPath, outputPath);
	} catch (error) {
		await unlink(tempPath).catch(() => {});
		throw error;
	}
	return `Backup of database '${databaseName}' written to ${outputPath}`;
}
