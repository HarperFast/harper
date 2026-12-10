/**
 * Legacy SQL pages DISTINCT and DISTINCT ON results, and ORDER BY an alias, function or expression with LIMIT, over the
 * whole candidate set. No column is indexed, so `auto` falls back to the legacy engine for every statement here.
 */

import { suite, test, before, after } from 'node:test';
import { strictEqual, deepStrictEqual } from 'node:assert';
import { resolve } from 'node:path';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error no type declarations
import { createApiClient } from '../apiTests/utils/client.mjs';
// @ts-expect-error no type declarations
import { restartHttpWorkers } from '../apiTests/utils/lifecycle.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'sql-legacy-distinct-order-limit');
const TABLE = 'data.Tagged';
const ENGINE = process.env.HARPER_STORAGE_ENGINE ?? 'rocksdb';

const SEED = [
	{ id: 'r1', tag: 'alpha', label: '  zebra  ', score: 10 },
	{ id: 'r2', tag: 'alpha', label: '  mango  ', score: 20 },
	{ id: 'r3', tag: 'alpha', label: '  delta  ', score: 30 },
	{ id: 'r4', tag: 'beta', label: '  beta   ', score: 40 },
	{ id: 'r5', tag: 'beta', label: '  gamma  ', score: 50 },
	{ id: 'r6', tag: 'gamma', label: '  apple  ', score: 60 },
];

const CASES: [string, unknown[]][] = [
	[`SELECT DISTINCT tag FROM ${TABLE} ORDER BY tag LIMIT 2`, [{ tag: 'alpha' }, { tag: 'beta' }]],
	[`SELECT DISTINCT tag FROM ${TABLE} ORDER BY tag LIMIT 1 OFFSET 1`, [{ tag: 'beta' }]],
	[
		`SELECT DISTINCT ON (tag) tag, id FROM ${TABLE} ORDER BY tag, score DESC LIMIT 2`,
		[
			{ tag: 'alpha', id: 'r3' },
			{ tag: 'beta', id: 'r5' },
		],
	],
	[
		`SELECT id, score AS s FROM ${TABLE} ORDER BY s DESC LIMIT 2`,
		[
			{ id: 'r6', s: 60 },
			{ id: 'r5', s: 50 },
		],
	],
	[
		`SELECT id, UPPER(TRIM(label)) AS u FROM ${TABLE} ORDER BY u LIMIT 2`,
		[
			{ id: 'r6', u: 'APPLE' },
			{ id: 'r4', u: 'BETA' },
		],
	],
	[`SELECT id FROM ${TABLE} ORDER BY score * 2 DESC LIMIT 2`, [{ id: 'r6' }, { id: 'r5' }]],
	[
		`SELECT id, TRIM(label) AS u FROM ${TABLE} ORDER BY UPPER(u) LIMIT 2`,
		[
			{ id: 'r6', u: 'apple' },
			{ id: 'r4', u: 'beta' },
		],
	],
];

for (const sqlEngine of ['auto', 'legacy']) {
	suite(
		`Legacy SQL DISTINCT and computed ORDER BY pages [storage=${ENGINE}, sql.engine=${sqlEngine}]`,
		{ skip: process.platform === 'win32' },
		(ctx: ContextWithHarper) => {
			let client: ReturnType<typeof createApiClient>;

			before(async () => {
				await setupHarperWithFixture(ctx, FIXTURE_PATH, {
					config: {
						threads: { count: 1 },
						logging: { console: true, level: 'error' },
						sql: { allowFullScan: false },
					},
					env: { HARPER_SQL_ENGINE: sqlEngine },
				});
				client = createApiClient(ctx.harper);
				await restartHttpWorkers(client, '/Tagged/', 120_000);
				await client
					.req()
					.send({ operation: 'upsert', schema: 'data', table: 'Tagged', records: SEED })
					.timeout(60_000)
					.expect(200);
			});

			after(async () => {
				await teardownHarper(ctx);
			});

			for (const [statement, expected] of CASES) {
				test(statement, async () => {
					const response = await client.req().send({ operation: 'sql', sql: statement }).timeout(60_000);
					strictEqual(response.status, 200, `${statement} -> ${response.status} ${JSON.stringify(response.body)}`);
					deepStrictEqual(response.body, expected);
				});
			}
		}
	);
}
