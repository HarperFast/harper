/**
 * Exercises `storage.compactOnStart` across detached Operations API `restart` relaunches (where stdout
 * is discarded) on a mixed-engine instance with one LMDB database and one RocksDB database, verifying
 * per-database outcome lines in `hdb.log` and persistence of post-compaction main-thread writes (#4685).
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, notStrictEqual, ok, strictEqual } from 'node:assert';
import { existsSync } from 'node:fs';
import { cp, readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
	startHarper,
	killHarper,
	teardownHarper,
	sendOperation,
	type ContextWithHarper,
} from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';

const FIXTURE_PATH = resolve(import.meta.dirname, 'compact-on-start');
const LMDB_DB = 'lmdb_db';
const LMDB_TABLE = 'LmdbItem';
const ROCKS_DB = 'rocks_db';
const ROCKS_TABLE = 'RocksItem';
const BOOT_TIMEOUT_MS = 180_000;
const RESTART_TIMEOUT_MS = 120_000;

interface ItemRecord {
	id: string;
	source: string;
	phase: string;
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error: any) {
		return error?.code !== 'ESRCH';
	}
}

async function readPid(ctx: ContextWithHarper): Promise<number | undefined> {
	try {
		return Number((await readFile(join(ctx.harper.dataRootDir, 'hdb.pid'), 'utf8')).trim()) || undefined;
	} catch {
		return undefined;
	}
}

function getLogPath(ctx: ContextWithHarper): string {
	return ctx.harper.logDir ? join(ctx.harper.logDir, 'hdb.log') : join(ctx.harper.dataRootDir, 'log', 'hdb.log');
}

async function getLogOffset(logPath: string): Promise<number> {
	try {
		return (await stat(logPath)).size;
	} catch {
		return 0;
	}
}

async function readLogSince(logPath: string, offset: number): Promise<string> {
	const contents = await readFile(logPath);
	return contents.subarray(offset).toString('utf8');
}

// Detached restart + LMDB file swap are POSIX-only in this suite.
suite(
	'compactOnStart logs per-database outcomes and preserves main-thread writes across restarts',
	{ skip: process.platform === 'win32' },
	(ctx: ContextWithHarper) => {
		function authHeader(): string {
			return 'Basic ' + Buffer.from(`${ctx.harper.admin.username}:${ctx.harper.admin.password}`).toString('base64');
		}

		async function rest(method: string, path: string, body?: unknown) {
			const response = await fetch(`${ctx.harper.httpURL}${path}`, {
				method,
				headers: {
					Authorization: authHeader(),
					...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(30_000),
			});
			const text = await response.text();
			ok(response.status < 300, `${method} ${path} => ${response.status}: ${text.slice(0, 300)}`);
			return text ? JSON.parse(text) : undefined;
		}

		async function waitUntilReady() {
			await waitFor(
				async () => {
					try {
						const [lmdbRes, rocksRes] = await Promise.all([
							fetch(`${ctx.harper.httpURL}/${LMDB_TABLE}/`, {
								headers: { Authorization: authHeader() },
								signal: AbortSignal.timeout(5_000),
							}),
							fetch(`${ctx.harper.httpURL}/${ROCKS_TABLE}/`, {
								headers: { Authorization: authHeader() },
								signal: AbortSignal.timeout(5_000),
							}),
						]);
						if (lmdbRes.status >= 400 || rocksRes.status >= 400) return false;
						await sendOperation(ctx.harper, { operation: 'get_configuration' });
						return true;
					} catch {
						return false;
					}
				},
				RESTART_TIMEOUT_MS,
				250
			);
		}

		async function restartViaOperationsApi(): Promise<number> {
			const previousPid = await readPid(ctx);
			ok(previousPid, 'expected hdb.pid before Operations API restart');
			await sendOperation(ctx.harper, { operation: 'restart' });

			let nextPid: number | undefined;
			await waitFor(
				async () => {
					if (isPidAlive(previousPid)) return false;
					const candidate = await readPid(ctx);
					if (!candidate || candidate === previousPid) return false;
					nextPid = candidate;
					return true;
				},
				RESTART_TIMEOUT_MS,
				250
			);
			await waitUntilReady();
			ok(nextPid && nextPid !== previousPid, `expected a new Harper PID after restart (was ${previousPid})`);
			return nextPid;
		}

		async function assertRecordsVisible(database: string, table: string, expected: ItemRecord[]) {
			const opsRows: ItemRecord[] = await sendOperation(ctx.harper, {
				operation: 'search_by_id',
				database,
				table,
				ids: expected.map((record) => record.id),
				get_attributes: ['id', 'source', 'phase'],
			});
			const opsById = new Map(opsRows.map((row) => [row.id, row]));
			for (const record of expected) {
				deepStrictEqual(
					opsById.get(record.id),
					record,
					`Operations API should return ${database}.${table}/${record.id}`
				);
				const restRecord = await rest('GET', `/${table}/${record.id}`);
				deepStrictEqual(
					{ id: restRecord.id, source: restRecord.source, phase: restRecord.phase },
					record,
					`REST should return ${table}/${record.id}`
				);
			}
		}

		before(
			async () => {
				await startHarper(ctx, {
					config: { threads: { count: 1 } },
					env: { HARPER_STORAGE_ENGINE: 'lmdb' },
					startupTimeoutMs: BOOT_TIMEOUT_MS,
				});
				await sendOperation(ctx.harper, { operation: 'create_database', database: LMDB_DB });
				await sendOperation(ctx.harper, {
					operation: 'create_table',
					database: LMDB_DB,
					table: LMDB_TABLE,
					primary_key: 'id',
				});
				ok(existsSync(join(ctx.harper.dataRootDir, 'database', `${LMDB_DB}.mdb`)), 'lmdb_db.mdb should exist');
				await killHarper(ctx);

				await cp(FIXTURE_PATH, join(ctx.harper.dataRootDir, 'components', 'compact-on-start'), {
					recursive: true,
					dereference: true,
				});

				await startHarper(ctx, {
					config: { threads: { count: 1 } },
					env: {},
					startupTimeoutMs: BOOT_TIMEOUT_MS,
				});
				await waitUntilReady();
				ok(existsSync(join(ctx.harper.dataRootDir, 'database', `${LMDB_DB}.mdb`)), 'lmdb_db should remain LMDB');
				ok(
					existsSync(join(ctx.harper.dataRootDir, 'database', ROCKS_DB, 'CURRENT')),
					'rocks_db should be stored in RocksDB'
				);
			},
			{ timeout: 2 * BOOT_TIMEOUT_MS + 60_000 }
		);

		after(async () => {
			await teardownHarper(ctx);
		});

		test(
			'logs LMDB and RocksDB outcomes to hdb.log and keeps post-compaction Operations API writes across a second restart',
			{ timeout: 2 * RESTART_TIMEOUT_MS + 60_000 },
			async () => {
				const lmdbPath = join(ctx.harper.dataRootDir, 'database', `${LMDB_DB}.mdb`);
				const rocksCurrentPath = join(ctx.harper.dataRootDir, 'database', ROCKS_DB, 'CURRENT');
				const lmdbPreRecords: ItemRecord[] = [
					{ id: 'lmdb-rest-1', source: 'rest', phase: 'before-compact' },
					{ id: 'lmdb-ops-1', source: 'ops', phase: 'before-compact' },
				];
				const rocksPreRecords: ItemRecord[] = [
					{ id: 'rocks-rest-1', source: 'rest', phase: 'before-compact' },
					{ id: 'rocks-ops-1', source: 'ops', phase: 'before-compact' },
				];

				await rest('PUT', `/${LMDB_TABLE}/${lmdbPreRecords[0].id}`, lmdbPreRecords[0]);
				await sendOperation(ctx.harper, {
					operation: 'insert',
					database: LMDB_DB,
					table: LMDB_TABLE,
					records: [lmdbPreRecords[1]],
				});
				await rest('PUT', `/${ROCKS_TABLE}/${rocksPreRecords[0].id}`, rocksPreRecords[0]);
				await sendOperation(ctx.harper, {
					operation: 'insert',
					database: ROCKS_DB,
					table: ROCKS_TABLE,
					records: [rocksPreRecords[1]],
				});
				await assertRecordsVisible(LMDB_DB, LMDB_TABLE, lmdbPreRecords);
				await assertRecordsVisible(ROCKS_DB, ROCKS_TABLE, rocksPreRecords);

				const lmdbInodeBefore = (await stat(lmdbPath)).ino;
				const logPath = getLogPath(ctx);
				const logOffsetBeforeCompact = await getLogOffset(logPath);

				await sendOperation(ctx.harper, { operation: 'set_configuration', storage_compactOnStart: true });
				await restartViaOperationsApi();

				notStrictEqual((await stat(lmdbPath)).ino, lmdbInodeBefore, 'compactOnStart should replace lmdb_db.mdb');
				ok(existsSync(rocksCurrentPath), 'rocks_db should still be a RocksDB database after compaction');

				const compactLog = await readLogSince(logPath, logOffsetBeforeCompact);

				ok(compactLog.includes('Running compact on start'), `expected startup line in hdb.log:\n${compactLog}`);
				ok(
					compactLog.includes(`Database ${LMDB_DB} before compact has a total record count of 2`),
					`expected before-count line for ${LMDB_DB} in hdb.log:\n${compactLog}`
				);
				ok(
					compactLog.includes(`Backing up ${LMDB_DB} to `),
					`expected backup line for ${LMDB_DB} in hdb.log:\n${compactLog}`
				);
				ok(
					compactLog.includes(`Moving copy compacted ${LMDB_DB} to `),
					`expected swap line for ${LMDB_DB} in hdb.log:\n${compactLog}`
				);
				ok(
					compactLog.includes(`Database ${LMDB_DB} after compact has a total record count of 2`),
					`expected after-count line for ${LMDB_DB} in hdb.log:\n${compactLog}`
				);
				ok(
					compactLog.includes(`Removed backup for database ${LMDB_DB} at `),
					`expected backup-removal line for ${LMDB_DB} in hdb.log:\n${compactLog}`
				);
				ok(
					compactLog.includes(`Database ${ROCKS_DB} is RocksDB, which compacts itself, skipping`),
					`expected RocksDB skip line for ${ROCKS_DB} in hdb.log:\n${compactLog}`
				);

				const backupDir = join(ctx.harper.dataRootDir, 'backup');
				ok(existsSync(backupDir), `expected compaction backup directory at ${backupDir}`);
				const leftovers = (await readdir(backupDir)).filter((name) => name.startsWith(`${LMDB_DB}-`));
				deepStrictEqual(leftovers, [], 'verified backup should have been removed');

				const configAfterCompact = await sendOperation(ctx.harper, { operation: 'get_configuration' });
				strictEqual(configAfterCompact.storage?.compactOnStart, false, 'compactOnStart flag should be cleared');

				await assertRecordsVisible(LMDB_DB, LMDB_TABLE, lmdbPreRecords);
				await assertRecordsVisible(ROCKS_DB, ROCKS_TABLE, rocksPreRecords);

				const lmdbPostRecord: ItemRecord = { id: 'lmdb-ops-2', source: 'ops', phase: 'after-compact' };
				const rocksPostRecord: ItemRecord = { id: 'rocks-ops-2', source: 'ops', phase: 'after-compact' };
				await sendOperation(ctx.harper, {
					operation: 'insert',
					database: LMDB_DB,
					table: LMDB_TABLE,
					records: [lmdbPostRecord],
				});
				await sendOperation(ctx.harper, {
					operation: 'insert',
					database: ROCKS_DB,
					table: ROCKS_TABLE,
					records: [rocksPostRecord],
				});

				const allLmdbRecords = [...lmdbPreRecords, lmdbPostRecord];
				const allRocksRecords = [...rocksPreRecords, rocksPostRecord];
				await assertRecordsVisible(LMDB_DB, LMDB_TABLE, allLmdbRecords);
				await assertRecordsVisible(ROCKS_DB, ROCKS_TABLE, allRocksRecords);

				const logOffsetBeforeSecondRestart = await getLogOffset(logPath);
				await restartViaOperationsApi();
				const secondRestartLog = await readLogSince(logPath, logOffsetBeforeSecondRestart);
				ok(
					secondRestartLog.includes('Restarting'),
					`expected notify-level restart line in hdb.log:\n${secondRestartLog}`
				);
				ok(
					!secondRestartLog.includes('Running compact on start'),
					`second restart should not run compaction again:\n${secondRestartLog}`
				);

				await assertRecordsVisible(LMDB_DB, LMDB_TABLE, allLmdbRecords);
				await assertRecordsVisible(ROCKS_DB, ROCKS_TABLE, allRocksRecords);
				ok(existsSync(rocksCurrentPath), 'rocks_db should remain intact after the second restart');
			}
		);
	}
);
