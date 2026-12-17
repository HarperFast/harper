import { suite, test, before, after } from 'node:test';
import { strictEqual, deepStrictEqual, match } from 'node:assert';
import { resolve } from 'node:path';
import { decode as cborDecode, encode as cborEncode } from 'cbor-x';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error no type declarations
import { createApiClient } from '../apiTests/utils/client.mjs';
// @ts-expect-error no type declarations
import { restartHttpWorkers } from '../apiTests/utils/lifecycle.mjs';

const FIXTURE = resolve(import.meta.dirname, 'sql-bigint-arithmetic');
const TWO_53 = 9007199254740992n;
const BIG_A = TWO_53 + 1n;
const BIG_B = TWO_53 + 3n;
const HUGE = 2n ** 1024n;
const LEDGER = [
	{ id: 1, grp: 'pure', amount: BIG_A, anyAmount: BIG_A, qty: 10 },
	{ id: 2, grp: 'pure', amount: BIG_B, qty: 20 },
	{ id: 3, grp: 'pure', amount: 100n, qty: 30 },
	{ id: 4, grp: 'nulls', amount: BIG_A, qty: 5 },
	{ id: 5, grp: 'nulls', amount: null, qty: 15 },
	{ id: 6, grp: 'zeros', amount: 0n, qty: 1 },
	{ id: 7, grp: 'zeros', amount: 10n, qty: 2 },
	{ id: 8, grp: 'one-zero', amount: 0n, qty: 7 },
	{ id: 9, grp: 'huge', amount: HUGE, qty: 3 },
	{ id: 10, grp: 'neg', amount: -BIG_A, anyAmount: -BIG_A, qty: 4 },
	{ id: 30, grp: 'text', anyAmount: 1, qty: 70 },
	{ id: 31, grp: 'text', anyAmount: '2', qty: 70 },
	{ id: 32, grp: 'text', anyAmount: 'x', qty: 70 },
	{ id: 33, grp: 'text', anyAmount: 3, qty: 70 },
	{ id: 34, grp: 'words', anyAmount: 'x', qty: 71 },
	{ id: 35, grp: 'words', anyAmount: 'y', qty: 71 },
];
const GROUPS = {
	'pure': {
		s: BIG_A + BIG_B + 100n,
		a: 6004799503160696n,
		med: BIG_A,
		p: BIG_A * BIG_B * 100n,
		c: BIG_A + BIG_B + 100n,
	},
	'nulls': { s: BIG_A, a: BIG_A, med: BIG_A, p: BIG_A, c: BIG_A },
	'zeros': { s: 10n, a: 5n, med: 5n, p: 0n, c: 10n },
	'one-zero': { s: 0n, a: 0n, med: 0n, p: 0n, c: 0n },
	'huge': { s: HUGE, a: HUGE, med: HUGE, p: HUGE, c: HUGE },
};

for (const engine of ['auto', 'legacy', 'new'] as const) {
	suite(
		`BigInt SQL arithmetic and aggregates [sql=${engine}, storage=${process.env.HARPER_STORAGE_ENGINE ?? 'rocksdb'}]`,
		(ctx: ContextWithHarper) => {
			let client: ReturnType<typeof createApiClient>;
			const raw = async (body: object, accept: string) =>
				client
					.req()
					.set('Accept', accept)
					.set('Content-Type', 'application/cbor')
					.send(cborEncode(body))
					.buffer(true)
					.parse((res: NodeJS.ReadableStream, callback: (error: Error | null, body: Buffer) => void) => {
						const chunks: Buffer[] = [];
						res.on('data', (chunk: Buffer) => chunks.push(chunk));
						res.on('end', () => callback(null, Buffer.concat(chunks)));
					})
					.timeout(60_000);
			// CBOR keeps a BigInt exact both ways, where JSON would read 2^53 + 1 as 2^53
			const exact = async (body: object) => {
				const response = await raw(body, 'application/cbor');
				strictEqual(response.status, 200, response.body?.toString());
				return cborDecode(response.body);
			};
			const sql = (statement: string) => exact({ operation: 'sql', sql: statement });
			const ledger = async (id: number) =>
				(
					(await exact({
						operation: 'search_by_value',
						schema: 'data',
						table: 'Ledger',
						search_attribute: 'id',
						search_value: id,
						get_attributes: ['id', 'amount', 'anyAmount'],
					})) as { id: number; amount: bigint; anyAmount: unknown }[]
				)[0];

			before(async () => {
				await setupHarperWithFixture(ctx, FIXTURE, {
					config: { threads: { count: 1 }, logging: { console: true, level: 'error' } },
					env: { HARPER_SQL_ENGINE: engine },
				});
				client = createApiClient(ctx.harper);
				await restartHttpWorkers(client, '/Ledger/', 120_000);
				await exact({ operation: 'upsert', schema: 'data', table: 'Ledger', records: LEDGER });
			});
			after(async () => {
				await teardownHarper(ctx);
			});

			// `grp` is indexed (the new engine under auto) and `qty` is not (legacy under auto)
			for (const [route, where] of [
				['indexed', "grp IN ('pure', 'neg') AND id IN (1, 10)"],
				['unindexed', 'qty IN (10, 4)'],
			]) {
				// `new` refuses a statement no index drives
				const onlyIndexed = { skip: engine === 'new' && route === 'unindexed' };
				test(`arithmetic, ABS and ROUND on a BigInt are exact (${route})`, onlyIndexed, async () => {
					const rows = await sql(
						`SELECT id, amount + 1 AS p, amount * 3 AS t, amount / 2 AS d, amount % 3 AS r, ABS(amount) AS a, ROUND(amount, 0 - 1) AS rn, anyAmount - 1 AS m FROM data.Ledger WHERE ${where}`
					);
					const byId = Object.fromEntries(rows.map((row: { id: number }) => [row.id, row]));
					deepStrictEqual(
						[byId[1].p, byId[1].t, byId[1].d, byId[1].r, byId[1].a, byId[1].rn, byId[1].m],
						[BIG_A + 1n, 27021597764222979n, 4503599627370496n, 0n, BIG_A, 9007199254740990n, TWO_53]
					);
					deepStrictEqual([byId[10].d, byId[10].a, byId[10].m], [-4503599627370496n, BIG_A, -BIG_A - 1n]);
				});

				test(`a fraction beside a BigInt is a 400, not a 500 (${route})`, onlyIndexed, async () => {
					const response = await raw(
						{ operation: 'sql', sql: `SELECT amount + 0.5 AS v FROM data.Ledger WHERE ${where}` },
						'application/json'
					);
					strictEqual(response.status, 400, response.body?.toString());
					match(response.body.toString(), /whole-number operands/);
				});
			}

			test(
				'the math functions legacy runs are exact (CEIL, FLOOR, SQRT, POWER, ROUND of 2^1024)',
				{ skip: engine === 'new' },
				async () => {
					const [row] = await sql(
						'SELECT CEIL(amount) AS c, FLOOR(amount) AS f, SQRT(amount * amount) AS s, POWER(amount, 2) AS p, +amount AS u FROM data.Ledger WHERE id = 1'
					);
					deepStrictEqual([row.c, row.f, row.s, row.p, row.u], [BIG_A, BIG_A, BIG_A, BIG_A * BIG_A, BIG_A]);
					const [huge] = await sql('SELECT ROUND(amount) AS r FROM data.Ledger WHERE id = 9');
					strictEqual(huge.r, HUGE);
				}
			);

			for (const [route, where] of [
				[
					'indexed',
					`grp IN (${Object.keys(GROUPS)
						.map((grp) => `'${grp}'`)
						.join(', ')})`,
				],
				['unindexed', 'qty < 99'],
			]) {
				test(
					`SUM, AVG, MEDIAN and PROD over BigInt values are exact (${route})`,
					{ skip: engine === 'new' && route === 'unindexed' },
					async () => {
						const rows = await sql(
							`SELECT grp, SUM(amount) AS s, AVG(amount) AS a, MEDIAN(amount) AS med, PROD(amount) AS p, SUM(COALESCE(amount, 0)) AS c FROM data.Ledger WHERE ${where} GROUP BY grp`
						);
						const groups = Object.fromEntries(rows.map((row: { grp: string }) => [row.grp, row]));
						for (const [grp, fields] of Object.entries(GROUPS)) {
							for (const [field, value] of Object.entries(fields)) {
								strictEqual(groups[grp][field], value, `${grp}.${field}`);
							}
						}
					}
				);
			}

			for (const [route, column, text, words] of [
				['indexed', 'grp', "'text'", "'words'"],
				['unindexed', 'qty', '70', '71'],
			]) {
				const onlyIndexed = { skip: engine === 'new' && route === 'unindexed' };
				test(`an aggregate with no BigInt reads text as the number it spells (${route})`, onlyIndexed, async () => {
					const [row] = await sql(
						`SELECT SUM(anyAmount) AS s, AVG(anyAmount) AS a, MEDIAN(anyAmount) AS med, PROD(anyAmount) AS p FROM data.Ledger WHERE ${column} = ${text}`
					);
					deepStrictEqual([row.s, row.a, row.med, row.p], [6, 2, 2, 6]);
					const response = await raw(
						{
							operation: 'sql',
							sql: `SELECT SUM(anyAmount) AS s, MEDIAN(anyAmount) AS med FROM data.Ledger WHERE ${column} = ${words}`,
						},
						'application/json'
					);
					strictEqual(response.status, 200, response.body?.toString());
					const [none] = JSON.parse(response.body.toString());
					deepStrictEqual([none.s ?? null, none.med ?? null], [null, null]);
				});

				test(
					`TOTAL and the VAR family, which legacy runs, read text the same way (${route})`,
					{ skip: engine === 'new' },
					async () => {
						const [row] = await sql(
							`SELECT TOTAL(anyAmount) AS t, VAR(anyAmount) AS v, STDEV(anyAmount) AS sd, VARP(anyAmount) AS vp FROM data.Ledger WHERE ${column} = ${text}`
						);
						deepStrictEqual([row.t, row.v, row.sd, Math.round(row.vp * 1e9)], [6, 1, 1, 666666667]);
					}
				);
			}

			test('SUM over 2^1024 reaches a JSON client as its digits', async () => {
				const response = await raw(
					{ operation: 'sql', sql: "SELECT SUM(amount) AS s FROM data.Ledger WHERE grp = 'huge'" },
					'application/json'
				);
				strictEqual(response.status, 200, response.body?.toString());
				match(response.body.toString(), new RegExp(`"s":${HUGE}\\b`));
			});

			for (const [route, where] of [
				['indexed', 'id = 20'],
				['unindexed', 'qty = 99'],
			]) {
				test(
					`UPDATE SET adds to a BigInt and an Any column exactly (${route})`,
					{ skip: engine === 'new' && route === 'unindexed' },
					async () => {
						await exact({
							operation: 'upsert',
							schema: 'data',
							table: 'Ledger',
							records: [{ id: 20, grp: 'update', amount: TWO_53, anyAmount: -TWO_53, qty: 99 }],
						});
						await sql(`UPDATE data.Ledger SET amount = amount + 1, anyAmount = anyAmount - 1 WHERE ${where}`);
						const updated = await ledger(20);
						deepStrictEqual([updated.amount, updated.anyAmount], [TWO_53 + 1n, -TWO_53 - 1n]);
						const response = await raw(
							{ operation: 'sql', sql: `UPDATE data.Ledger SET amount = amount + 0.5 WHERE ${where}` },
							'application/json'
						);
						strictEqual(response.status, 400, response.body?.toString());
						strictEqual((await ledger(20)).amount, TWO_53 + 1n);
					}
				);
			}
		}
	);
}
