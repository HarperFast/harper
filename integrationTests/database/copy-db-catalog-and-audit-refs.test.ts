import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import {
	setupHarperWithFixture,
	sendOperation,
	startHarper,
	killHarper,
	teardownHarper,
	type ContextWithHarper,
} from '@harperfast/integration-testing';

const FIXTURE_PATH = resolve(import.meta.dirname, 'copy-db-catalog-and-audit-refs');
const RECORD_COUNT = 12;
const RESIDENCY_OWNERS = ['node-a', 'node-b'];
const RESIDENCY_ID = 70000;
const NEXT_TABLE_ID = 50;
const BOOT_TIMEOUT_MS = 300_000;
const READY_TIMEOUT_MS = 60_000;
const LMDB_ENV = { HARPER_STORAGE_ENGINE: 'lmdb', HARPER_EXIT_ON_RESTART: 'true' };
const REFUSE_CONFIG_STATE = resolve(import.meta.dirname, 'refuse-config-state-writes-preload.cjs');
let keepAliveTimeout = 30_000;
const READ_ONLY_STARTS = [
	{ name: 'HARPER_READONLY=1', options: () => ({ env: { HARPER_READONLY: '1' } }) },
	{
		// a full volume refuses to save the env config, then an unrelated changed option rewrites and reloads the file
		name: 'an unsaved storage.readOnly and a changed option',
		options: () => ({
			config: { storage: { readOnly: true } },
			env: {
				NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require=${JSON.stringify(REFUSE_CONFIG_STATE)}`.trim(),
				HTTP_KEEPALIVETIMEOUT: String(++keepAliveTimeout),
			},
		}),
	},
];

interface Verification {
	engine: string;
	records: Record<string, { n: number; label: string; group: string }>;
	undecodable: unknown[];
	auditRefFlagged: number;
	indexHits: number;
	residency: string[] | null;
	residencyBySet: number | null;
	nextTableId: number | null;
}

const expectedRecords = () =>
	Object.fromEntries(
		Array.from({ length: RECORD_COUNT }, (_, index) => [
			`c${index}`,
			// labels of varied length, so a body misread as a ref count lands on different bytes
			{ n: index + 1, label: 'x'.repeat(index * 5 + 1), group: 'g' },
		])
	);

// migrateOnStart renames the open LMDB file, which fails on Windows.
suite(
	'compaction and migration keep audit refs and catalog rows',
	{ skip: process.platform === 'win32' },
	(ctx: ContextWithHarper) => {
		let auth = '';

		const call = async (method: string, path: string, body?: unknown) => {
			const response = await fetch(`${ctx.harper.httpURL}${path}`, {
				method,
				headers: { Authorization: auth, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(30_000),
			});
			const text = await response.text();
			ok(response.status < 300, `${method} ${path} => ${response.status}: ${text.slice(0, 300)}`);
			return text ? JSON.parse(text) : undefined;
		};

		async function verify(label: string): Promise<Verification> {
			auth = 'Basic ' + Buffer.from(`${ctx.harper.admin.username}:${ctx.harper.admin.password}`).toString('base64');
			const deadline = Date.now() + READY_TIMEOUT_MS;
			let lastError: unknown;
			while (Date.now() < deadline) {
				try {
					return await call('GET', '/Verify/');
				} catch (error) {
					lastError = error;
					await new Promise((resolveWait) => setTimeout(resolveWait, 250));
				}
			}
			throw new Error(`/Verify/ did not answer ${label}: ${lastError}`);
		}

		function assertComplete(result: Verification, label: string) {
			deepStrictEqual(result.undecodable, [], `records that no longer decode ${label}`);
			strictEqual(result.auditRefFlagged, RECORD_COUNT, `records with header audit refs ${label}`);
			deepStrictEqual(result.records, expectedRecords(), `record bodies ${label}`);
			strictEqual(result.indexHits, RECORD_COUNT, `secondary index hits ${label}`);
			deepStrictEqual(result.residency, RESIDENCY_OWNERS, `residency_by_id ${label}`);
			strictEqual(result.residencyBySet, RESIDENCY_ID, `residency_by_set ${label}`);
			strictEqual(result.nextTableId, NEXT_TABLE_ID, `next-table-id ${label}`);
		}

		async function exitLmdb() {
			const databasePath = join(ctx.harper.dataRootDir, 'database', 'data.mdb');
			const { ino } = await stat(databasePath);
			const exited = once(ctx.harper.process, 'exit', { signal: AbortSignal.timeout(READY_TIMEOUT_MS) });
			const [, exit] = await Promise.all([sendOperation(ctx.harper, { operation: 'restart' }), exited]);
			deepStrictEqual(exit, [0, null], 'the previous process should exit cleanly');
			strictEqual((await stat(databasePath)).ino, ino, 'the outgoing process must leave the database file in place');
		}

		const startLmdb = ({ config = {}, env = {} } = {}) =>
			startHarper(ctx, {
				config: { threads: { count: 1 }, ...config },
				env: { ...LMDB_ENV, ...env },
				startupTimeoutMs: BOOT_TIMEOUT_MS,
			});

		async function restartLmdb() {
			await exitLmdb();
			await startLmdb();
		}

		async function storageFiles() {
			const files: Record<string, string> = {};
			for (const directory of ['database', 'backup']) {
				const root = join(ctx.harper.dataRootDir, directory);
				for (const entry of await readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])) {
					// LMDB rewrites its reader table on every open, and backup/ also holds config state
					if (
						!entry.isFile() ||
						entry.name.endsWith('-lock') ||
						(directory === 'backup' && !entry.name.endsWith('.mdb'))
					)
						continue;
					const path = join(entry.parentPath, entry.name);
					files[path] = createHash('sha256')
						.update(await readFile(path))
						.digest('hex');
				}
			}
			return files;
		}

		/** Leaves Harper stopped. */
		async function assertReadOnlyStartSkips(setting: 'compactOnStart' | 'migrateOnStart') {
			await sendOperation(ctx.harper, { operation: 'set_configuration', [`storage_${setting}`]: true });
			await exitLmdb();
			const before = await storageFiles();
			ok(
				before[join(ctx.harper.dataRootDir, 'database', 'data.mdb')],
				'precondition: the data database is one LMDB file'
			);

			for (const { name, options } of READ_ONLY_STARTS) {
				const label = `on a read-only start with ${setting} (${name})`;
				// a start logs to the saved directory, the previous start's, until it applies its own
				const logDirs = new Set([ctx.harper.logDir, join(ctx.harper.dataRootDir, 'log')]);
				const count = async (text: string) => {
					let total = 0;
					for (const directory of logDirs)
						if (directory)
							total += (await readFile(join(directory, 'hdb.log'), 'utf8').catch(() => '')).split(text).length - 1;
					return total;
				};
				const skipLine = `Read-only mode: skipping storage.${setting}`;
				const skipsBefore = await count(skipLine);
				const refusalsBefore = await count('Storage exhausted');

				await startLmdb(options());
				const result = await verify(label);
				ok(!/Rocks/.test(result.engine), `expected an LMDB store ${label}, got ${result.engine}`);
				assertComplete(result, label);
				logDirs.add(ctx.harper.logDir);
				await killHarper(ctx);

				deepStrictEqual(await storageFiles(), before, `database files must not change ${label}`);
				const config = parse(await readFile(join(ctx.harper.dataRootDir, 'harper-config.yaml'), 'utf8'));
				strictEqual(config.storage[setting], true, `${setting} must stay requested ${label}`);
				strictEqual((await count(skipLine)) - skipsBefore, 1, `one line for the skipped job ${label}`);
				// Bun ignores NODE_OPTIONS, so nothing is refused there
				if (options().env.NODE_OPTIONS && process.env.HARPER_RUNTIME !== 'bun')
					ok(
						(await count('Storage exhausted')) > refusalsBefore,
						`precondition: the env config was not saved ${label}`
					);
			}
		}

		before(
			async () => {
				await setupHarperWithFixture(ctx, FIXTURE_PATH, {
					config: { threads: { count: 1 } },
					env: LMDB_ENV,
				});
				await verify('on first boot');
				for (let index = 0; index < RECORD_COUNT; index++) {
					const id = `c${index}`;
					await call('PUT', `/Counter/${id}`, { id, group: 'g', label: 'x'.repeat(index * 5 + 1), n: 0 });
					for (let patch = 0; patch <= index; patch++)
						await call('PATCH', `/Counter/${id}`, { n: { __op__: 'add', value: 1 } });
				}
				await call('POST', '/SeedCatalog/', {});
			},
			{ timeout: BOOT_TIMEOUT_MS + 120_000 }
		);

		after(async () => {
			await teardownHarper(ctx);
		});

		test('the LMDB source holds header audit refs and the catalog rows', async () => {
			const result = await verify('before compaction');
			ok(!/Rocks/.test(result.engine), `expected an LMDB store, got ${result.engine}`);
			assertComplete(result, 'before compaction');
		});

		test(
			'compactOnStart skips a read-only start, keeps them on the next, and Operations API writes survive another restart',
			{ timeout: 4 * (BOOT_TIMEOUT_MS + READY_TIMEOUT_MS) },
			async () => {
				await assertReadOnlyStartSkips('compactOnStart');
				await startLmdb();
				ok(
					/Moving copy compacted data to/.test(ctx.harper.startupOutput?.stdout ?? ''),
					'compactOnStart did not compact the data database on the next boot'
				);
				const result = await verify('after compaction');
				ok(!/Rocks/.test(result.engine), `expected an LMDB store, got ${result.engine}`);
				assertComplete(result, 'after compaction');

				const record = { id: 'after-compact', n: 1 };
				await sendOperation(ctx.harper, {
					operation: 'insert',
					database: 'data',
					table: 'WriteProbe',
					records: [record],
				});
				async function assertWriteVisible() {
					const found = await sendOperation(ctx.harper, {
						operation: 'search_by_hash',
						database: 'data',
						table: 'WriteProbe',
						hash_values: [record.id],
						get_attributes: ['id', 'n'],
					});
					deepStrictEqual(found, [record], 'the Operations API reads the new row from the compacted database');
					deepStrictEqual(await call('GET', `/WriteProbe/${record.id}`), record, 'the HTTP worker reads the same row');
				}
				await assertWriteVisible();
				await restartLmdb();
				ok(!/Running compact on start/.test(ctx.harper.startupOutput?.stdout ?? ''), 'the flag was consumed');
				await verify('after the second restart');
				await assertWriteVisible();
			}
		);

		test(
			'migrateOnStart skips a read-only start and keeps them on the next',
			{ timeout: 3 * (BOOT_TIMEOUT_MS + READY_TIMEOUT_MS) },
			async () => {
				await assertReadOnlyStartSkips('migrateOnStart');
				await startHarper(ctx, {
					config: { threads: { count: 1 } },
					env: {},
					startupTimeoutMs: BOOT_TIMEOUT_MS,
				});
				ok(
					/migrated database data to RocksDB/.test(ctx.harper.startupOutput?.stdout ?? ''),
					'migrateOnStart did not migrate the data database'
				);
				const result = await verify('after migration');
				ok(/Rocks/.test(result.engine), `expected a RocksDB store, got ${result.engine}`);
				assertComplete(result, 'after migration');
			}
		);
	}
);
