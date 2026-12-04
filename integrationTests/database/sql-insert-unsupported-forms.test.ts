/**
 * INSERT forms no SQL engine implements (`INSERT … SELECT`, `INSERT … SET`, `DEFAULT VALUES`, no column list) answer
 * a prompt 400 naming the construct, as super user, under every `sql.engine` (#1965). `INSERT … SELECT` used to
 * leave the request with no response under `auto`: v2 rejected it, and the legacy fallback threw inside the router's
 * rejection handler, where nothing delivered the error.
 */

import { suite, test, before, after } from 'node:test';
import { strictEqual, match, deepStrictEqual } from 'node:assert';
import { resolve } from 'node:path';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error no type declarations
import { createApiClient } from '../apiTests/utils/client.mjs';
// @ts-expect-error no type declarations
import { restartHttpWorkers } from '../apiTests/utils/lifecycle.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'sql-insert-unsupported-forms');
const ENGINE = process.env.HARPER_STORAGE_ENGINE ?? 'rocksdb';
// A hung request is the failure under test, so each one gets a short bound instead of the suite's.
const RESPONSE_BOUND_MS = 10_000;

// `legacy` is the refusal convertInsert gives (and `auto` too, after v2 hands the statement to it); `v2` is the
// normalizer's own EngineUnsupportedError under `new`.
const CASES: { sql: string; legacy: RegExp; v2: RegExp }[] = [
	{
		sql: 'INSERT INTO data.ItemCopy SELECT id, label FROM data.Item',
		legacy: /^INSERT … SELECT is not supported$/,
		v2: /unsupported query — INSERT select is not supported/,
	},
	{
		sql: 'INSERT INTO data.ItemCopy (id, label) SELECT id, label FROM data.Item',
		legacy: /^INSERT … SELECT is not supported$/,
		v2: /unsupported query — INSERT select is not supported/,
	},
	{
		sql: `INSERT INTO data.ItemCopy SET id = 't1', label = 'x'`,
		legacy: /^INSERT … SET is not supported$/,
		v2: /unsupported query — INSERT setcolumns is not supported/,
	},
	{
		sql: 'INSERT INTO data.ItemCopy DEFAULT VALUES',
		legacy: /^INSERT … DEFAULT VALUES is not supported$/,
		v2: /unsupported query — INSERT default is not supported/,
	},
	{
		sql: `INSERT INTO data.ItemCopy VALUES ('t1', 'x')`,
		legacy: /^INSERT requires an explicit column list$/,
		v2: /unsupported query — INSERT requires an explicit column list/,
	},
];

type Client = ReturnType<typeof createApiClient>;

function send(client: Client, body: object) {
	return client.req().send(body).timeout(RESPONSE_BOUND_MS);
}

async function targetIds(client: Client): Promise<string[]> {
	// Not SQL: under `new`, an unconditioned SELECT is refused as a full scan.
	const response = await send(client, {
		operation: 'search_by_value',
		schema: 'data',
		table: 'ItemCopy',
		search_attribute: 'id',
		search_value: '*',
		get_attributes: ['id'],
	});
	strictEqual(response.status, 200, JSON.stringify(response.body));
	return response.body.map((row: { id: string }) => row.id).sort();
}

for (const sqlEngine of ['auto', 'legacy', 'new']) {
	suite(
		`SQL unsupported INSERT forms [storage=${ENGINE}, sql.engine=${sqlEngine}]`,
		{ skip: process.platform === 'win32' },
		(ctx: ContextWithHarper) => {
			let client: Client;

			before(async () => {
				await setupHarperWithFixture(ctx, FIXTURE_PATH, {
					config: { threads: { count: 1 }, logging: { console: true, level: 'error' } },
					env: { HARPER_SQL_ENGINE: sqlEngine },
				});
				client = createApiClient(ctx.harper);
				await restartHttpWorkers(client, '/Item/', 120_000);
				const seeded = await send(client, {
					operation: 'upsert',
					schema: 'data',
					table: 'Item',
					records: [
						{ id: 's1', label: 'one' },
						{ id: 's2', label: 'two' },
					],
				});
				strictEqual(seeded.status, 200, JSON.stringify(seeded.body));
			});

			after(async () => {
				await teardownHarper(ctx);
			});

			for (const { sql, legacy, v2 } of CASES) {
				test(`${sql} answers 400`, async () => {
					const response = await send(client, { operation: 'sql', sql });
					strictEqual(response.status, 400, JSON.stringify(response.body));
					match(response.body.error, sqlEngine === 'new' ? v2 : legacy);
					deepStrictEqual(await targetIds(client), []);
				});
			}

			test('a VALUES insert still writes after the refusals', async () => {
				const response = await send(client, {
					operation: 'sql',
					sql: `INSERT INTO data.ItemCopy (id, label) VALUES ('t1', 'x')`,
				});
				strictEqual(response.status, 200, JSON.stringify(response.body));
				deepStrictEqual(await targetIds(client), ['t1']);
			});
		}
	);
}
