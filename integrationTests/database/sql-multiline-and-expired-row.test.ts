/**
 * End-to-end regressions for two SQL 500s:
 * 1. Multi-line and tab-separated SELECT/INSERT/UPDATE/DELETE across auto, new, and legacy sql.engine modes.
 * 2. Legacy and auto-fallback reads over expired-but-unswept rows returning 200 with those rows, as search returns
 *    them, on RocksDB and LMDB.
 */

import { suite, test, before, after } from 'node:test';
import { strictEqual, deepStrictEqual } from 'node:assert';
import { resolve } from 'node:path';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error no type declarations
import { createApiClient } from '../apiTests/utils/client.mjs';
// @ts-expect-error no type declarations
import { restartHttpWorkers } from '../apiTests/utils/lifecycle.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'sql-multiline-and-expired-row');
const RESPONSE_BOUND_MS = 30_000;

type Client = ReturnType<typeof createApiClient>;

function send(client: Client, body: object) {
	return client.req().send(body).timeout(RESPONSE_BOUND_MS);
}

async function runSql(client: Client, sql: string) {
	const response = await send(client, { operation: 'sql', sql });
	strictEqual(response.status, 200, `${JSON.stringify(sql)} -> ${response.status} ${JSON.stringify(response.body)}`);
	return response.body;
}

async function seedExpiredFixture(client: Client, extraLive = false) {
	const past = Date.now() - 10_000;
	const future = Date.now() + 600_000;
	const records = [
		{ id: 'exp1', tag: 'shared', secret: 'expired-secret', expiresAt: past },
		{ id: 'live1', tag: 'shared', secret: 'live-secret', expiresAt: future },
	];
	if (extraLive) {
		records.push({ id: 'live2', tag: 'shared', secret: 'live-secret-2', expiresAt: future });
	}
	const upsertExpiring = await send(client, {
		operation: 'upsert',
		schema: 'data',
		table: 'Expiring',
		records,
	});
	strictEqual(upsertExpiring.status, 200, JSON.stringify(upsertExpiring.body));
	if (!extraLive) {
		const delExtra = await send(client, {
			operation: 'delete',
			schema: 'data',
			table: 'Expiring',
			hash_values: ['live2'],
		});
		strictEqual(delExtra.status, 200, JSON.stringify(delExtra.body));
	}

	const upsertPartner = await send(client, {
		operation: 'upsert',
		schema: 'data',
		table: 'Partner',
		records: [
			{ id: 'exp1', label: 'partner-exp' },
			{ id: 'live1', label: 'partner-live' },
		],
	});
	strictEqual(upsertPartner.status, 200, JSON.stringify(upsertPartner.body));

	const raw = await send(client, {
		operation: 'search_by_value',
		schema: 'data',
		table: 'Expiring',
		search_attribute: 'tag',
		search_value: 'shared',
		get_attributes: ['id'],
	});
	strictEqual(raw.status, 200, JSON.stringify(raw.body));
	deepStrictEqual(
		raw.body.map((row: { id: string }) => row.id).sort(),
		extraLive ? ['exp1', 'live1', 'live2'] : ['exp1', 'live1']
	);
}

const ARMS: {
	storageEngine: 'rocksdb' | 'lmdb';
	sqlEngine: 'auto' | 'new' | 'legacy';
	runCrud: boolean;
	runExpired: boolean;
}[] = [
	{ storageEngine: 'rocksdb', sqlEngine: 'auto', runCrud: true, runExpired: true },
	{ storageEngine: 'rocksdb', sqlEngine: 'new', runCrud: true, runExpired: false },
	{ storageEngine: 'rocksdb', sqlEngine: 'legacy', runCrud: true, runExpired: true },
	{ storageEngine: 'lmdb', sqlEngine: 'legacy', runCrud: false, runExpired: true },
	{ storageEngine: 'lmdb', sqlEngine: 'auto', runCrud: false, runExpired: true },
];

for (const { storageEngine, sqlEngine, runCrud, runExpired } of ARMS) {
	suite(
		`SQL multi-line variants and expired-row handling [storage=${storageEngine}, sql.engine=${sqlEngine}]`,
		{ skip: process.platform === 'win32' },
		(ctx: ContextWithHarper) => {
			let client: Client;

			before(async () => {
				await setupHarperWithFixture(ctx, FIXTURE_PATH, {
					config: { threads: { count: 1 }, logging: { console: true, level: 'error' } },
					env: { HARPER_STORAGE_ENGINE: storageEngine, HARPER_SQL_ENGINE: sqlEngine },
				});
				client = createApiClient(ctx.harper);
				await restartHttpWorkers(client, '/Item/', 120_000);
			});

			after(async () => {
				await teardownHarper(ctx);
			});

			if (runCrud) {
				for (const [sepName, sep] of [
					['newline', '\n'],
					['tab', '\t'],
				] as const) {
					test(`${sepName}-separated INSERT, SELECT, UPDATE, DELETE succeed`, async () => {
						const id = `${sqlEngine}_${sepName}`;

						await runSql(client, `INSERT${sep}INTO data.Item (id, label) VALUES ('${id}', 'before')`);
						const inserted = await runSql(client, `SELECT${sep}id, label FROM data.Item WHERE id = '${id}'`);
						deepStrictEqual(inserted, [{ id, label: 'before' }]);

						await runSql(client, `UPDATE${sep}data.Item SET label = 'after' WHERE id = '${id}'`);
						const updated = await runSql(client, `SELECT${sep}id, label FROM data.Item WHERE id = '${id}'`);
						deepStrictEqual(updated, [{ id, label: 'after' }]);

						await runSql(client, `DELETE${sep}FROM data.Item WHERE id = '${id}'`);
						const deleted = await runSql(client, `SELECT${sep}id FROM data.Item WHERE id = '${id}'`);
						deepStrictEqual(deleted, []);
					});
				}

				test('leading SQL comment before SELECT succeeds', async () => {
					const id = `${sqlEngine}_comment`;
					await runSql(client, `INSERT INTO data.Item (id, label) VALUES ('${id}', 'ok')`);
					const rows = await runSql(client, `-- leading comment\nSELECT id, label FROM data.Item WHERE id = '${id}'`);
					deepStrictEqual(rows, [{ id, label: 'ok' }]);
				});
			}

			if (runExpired) {
				if (sqlEngine === 'legacy') {
					test('legacy SELECT returns an expired-but-unswept row whatever the select list', async () => {
						await seedExpiredFixture(client);
						const fetched = await runSql(
							client,
							`SELECT id, tag, secret FROM data.Expiring WHERE tag = 'shared' ORDER BY id ASC`
						);
						deepStrictEqual(fetched, [
							{ id: 'exp1', tag: 'shared', secret: 'expired-secret' },
							{ id: 'live1', tag: 'shared', secret: 'live-secret' },
						]);
						const covered = await runSql(
							client,
							`SELECT id, tag FROM data.Expiring WHERE tag = 'shared' ORDER BY id ASC`
						);
						deepStrictEqual(
							covered.map((row: { id: string }) => row.id),
							['exp1', 'live1']
						);
						const byKey = await runSql(client, `SELECT id, secret FROM data.Expiring WHERE id = 'exp1'`);
						deepStrictEqual(byKey, [{ id: 'exp1', secret: 'expired-secret' }]);
					});

					test('legacy LIMIT and OFFSET page over an expired-but-unswept row like any other row', async () => {
						await seedExpiredFixture(client, true);
						const firstPage = await runSql(
							client,
							`SELECT id, secret FROM data.Expiring WHERE tag = 'shared' ORDER BY id ASC LIMIT 1`
						);
						deepStrictEqual(firstPage, [{ id: 'exp1', secret: 'expired-secret' }]);
						const secondPage = await runSql(
							client,
							`SELECT id, secret FROM data.Expiring WHERE tag = 'shared' ORDER BY id ASC LIMIT 1 OFFSET 1`
						);
						deepStrictEqual(secondPage, [{ id: 'live1', secret: 'live-secret' }]);
					});
				}

				test('RIGHT JOIN matches an expired-but-unswept row on the left', async () => {
					await seedExpiredFixture(client);
					const rows = await runSql(
						client,
						`SELECT a.id AS aid, a.secret, b.id AS bid, b.label FROM data.Expiring AS a RIGHT JOIN data.Partner AS b ON a.id = b.id ORDER BY b.id ASC`
					);
					deepStrictEqual(rows, [
						{ aid: 'exp1', secret: 'expired-secret', bid: 'exp1', label: 'partner-exp' },
						{ aid: 'live1', secret: 'live-secret', bid: 'live1', label: 'partner-live' },
					]);
				});

				test('RIGHT JOIN keeps an expired-but-unswept row on the right', async () => {
					await seedExpiredFixture(client);
					const rows = await runSql(
						client,
						`SELECT b.id AS bid, b.label, a.id AS aid, a.secret FROM data.Partner AS b RIGHT JOIN data.Expiring AS a ON b.id = a.id ORDER BY a.id ASC`
					);
					deepStrictEqual(rows, [
						{ bid: 'exp1', label: 'partner-exp', aid: 'exp1', secret: 'expired-secret' },
						{ bid: 'live1', label: 'partner-live', aid: 'live1', secret: 'live-secret' },
					]);
				});
			}
		}
	);
}
