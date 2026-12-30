import { suite, test, before, beforeEach, after } from 'node:test';
import { strictEqual, deepStrictEqual } from 'node:assert';
import { resolve } from 'node:path';
import { decode as cborDecode } from 'cbor-x';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error no type declarations
import { createApiClient } from '../apiTests/utils/client.mjs';
// @ts-expect-error no type declarations
import { restartHttpWorkers } from '../apiTests/utils/lifecycle.mjs';

const FIXTURE = resolve(import.meta.dirname, 'sql-bigint-residual');
const TWO_53 = 9007199254740992n;
const BALANCES = [-100n, 9n, 50n, 100n, TWO_53, TWO_53 + 1n, 10000000000000000n];
const DUPLICATES = [100n, 100n, TWO_53, TWO_53 + 1n, TWO_53 + 1n, TWO_53 + 1n];
const ACCOUNTS = [
	...BALANCES.map((balance, i) => ({ id: i + 1, category: 'a', balance })),
	...DUPLICATES.map((balance, i) => ({ id: i + 11, category: 'd', balance })),
].map(({ balance, ...row }) => ({ ...row, bigBalance: String(balance), bigIndexed: String(balance), flag: 'seed' }));
const AMOUNTS = [100, 9, 7, Number(TWO_53), 1e16, 50.5].map((amount, i) => ({
	id: i + 1,
	category: 'a',
	amount,
	amountIndexed: amount,
}));
const JOINED = [
	[2, 2],
	[4, 1],
	[5, 4],
	[7, 5],
];

for (const engine of ['auto', 'new'] as const) {
	suite(
		`BigInt residual SQL [sql=${engine}, storage=${process.env.HARPER_STORAGE_ENGINE ?? 'rocksdb'}]`,
		(ctx: ContextWithHarper) => {
			let client: ReturnType<typeof createApiClient>;
			const operation = async (body: object) => {
				const response = await client.req().send(body).timeout(60_000);
				strictEqual(response.status, 200, JSON.stringify(response.body));
				return response;
			};
			// CBOR keeps a BigInt exact, where a JSON client would read 2^53 + 1 as 2^53
			const exact = async (body: object) => {
				const response = await client
					.req()
					.set('Accept', 'application/cbor')
					.send(body)
					.buffer(true)
					.parse((res: NodeJS.ReadableStream, callback: (error: Error | null, body: Buffer) => void) => {
						const chunks: Buffer[] = [];
						res.on('data', (chunk: Buffer) => chunks.push(chunk));
						res.on('end', () => callback(null, Buffer.concat(chunks)));
					})
					.timeout(60_000);
				strictEqual(response.status, 200, response.body?.toString());
				return cborDecode(response.body);
			};
			const sql = (statement: string) => exact({ operation: 'sql', sql: statement });
			const accounts = async () =>
				(
					(await exact({
						operation: 'search_by_value',
						schema: 'data',
						table: 'Account',
						search_attribute: 'id',
						search_value: '*',
						get_attributes: ['id', 'bigBalance', 'flag'],
					})) as { id: number; bigBalance: bigint; flag: string }[]
				).sort((a, b) => a.id - b.id);
			const ids = (rows: { id: number }[]) => rows.map((row) => row.id).sort((a, b) => a - b);

			before(async () => {
				await setupHarperWithFixture(ctx, FIXTURE, {
					config: { threads: { count: 1 }, logging: { console: true, level: 'error' } },
					env: { HARPER_SQL_ENGINE: engine },
				});
				client = createApiClient(ctx.harper);
				await restartHttpWorkers(client, '/Account/', 120_000);
				await operation({ operation: 'upsert', schema: 'data', table: 'Amount', records: AMOUNTS });
			});
			beforeEach(async () => {
				await operation({ operation: 'upsert', schema: 'data', table: 'Account', records: ACCOUNTS });
			});
			after(async () => {
				await teardownHarper(ctx);
			});

			test('the seed stores each balance exactly', async () => {
				deepStrictEqual(
					(await accounts()).map((row) => row.bigBalance),
					[...BALANCES, ...DUPLICATES]
				);
			});

			test('DELETE ... bigBalance < 50 removes only the rows below 50', async () => {
				const result = await sql("DELETE FROM data.Account WHERE category = 'a' AND bigBalance < 50");
				deepStrictEqual([...result.deleted_hashes].sort(), [1, 2]);
				deepStrictEqual(
					(await accounts()).filter((row) => row.id < 10).map((row) => [row.id, row.bigBalance]),
					[3, 4, 5, 6, 7].map((id) => [id, BALANCES[id - 1]])
				);
			});

			// the legacy engine matches no row for `bigBalance = 100`, so these rows show the new engine ran
			test('DELETE ... bigBalance = 100 removes that row', async () => {
				const result = await sql("DELETE FROM data.Account WHERE category = 'a' AND bigBalance = 100");
				deepStrictEqual(result.deleted_hashes, [4]);
				deepStrictEqual(ids((await accounts()).filter((row) => row.id < 10)), [1, 2, 3, 5, 6, 7]);
			});

			test('DELETE ... bigBalance NOT IN (-100, 9) keeps the -100 and 9 rows', async () => {
				const result = await sql("DELETE FROM data.Account WHERE category = 'a' AND bigBalance NOT IN (-100, 9)");
				deepStrictEqual(
					[...result.deleted_hashes].sort((a: number, b: number) => a - b),
					[3, 4, 5, 6, 7]
				);
				deepStrictEqual(
					(await accounts()).filter((row) => row.id < 10).map((row) => [row.id, row.bigBalance]),
					[
						[1, -100n],
						[2, 9n],
					]
				);
			});

			test('UPDATE with a quoted integer beyond 2^53 changes that row and not its neighbour', async () => {
				const result = await sql(
					"UPDATE data.Account SET flag = 'hit' WHERE category = 'a' AND bigBalance = '9007199254740993'"
				);
				deepStrictEqual(result.update_hashes, [6]);
				deepStrictEqual(ids((await accounts()).filter((row) => row.flag === 'hit')), [6]);
			});

			test('SELECT with =, !=, IN and BETWEEN', async () => {
				const select = async (predicate: string) =>
					ids(await sql(`SELECT id FROM data.Account WHERE category = 'a' AND ${predicate}`));
				deepStrictEqual(await select('bigBalance = 100'), [4]);
				deepStrictEqual(await select('bigBalance != 100'), [1, 2, 3, 5, 6, 7]);
				deepStrictEqual(await select('bigBalance IN (9, 100)'), [2, 4]);
				deepStrictEqual(await select('bigBalance BETWEEN 9 AND 100'), [2, 3, 4]);
				deepStrictEqual(await select("bigBalance <= '9007199254740992'"), [1, 2, 3, 4, 5]);
			});

			test('ORDER BY is numeric', async () => {
				const rows = await sql("SELECT id FROM data.Account WHERE category = 'a' ORDER BY bigBalance DESC");
				deepStrictEqual(
					rows.map((row: { id: number }) => row.id),
					[7, 6, 5, 4, 3, 2, 1]
				);
			});

			test('DISTINCT, GROUP BY, MODE, MIN and MAX return exact values', async () => {
				deepStrictEqual(
					(await sql("SELECT DISTINCT bigBalance FROM data.Account WHERE category = 'd'")).map(
						(row: { bigBalance: bigint }) => row.bigBalance
					),
					[100n, TWO_53, TWO_53 + 1n]
				);
				deepStrictEqual(
					(
						await sql("SELECT bigBalance, COUNT(*) AS n FROM data.Account WHERE category = 'd' GROUP BY bigBalance")
					).map((row: { bigBalance: bigint; n: number }) => [row.bigBalance, row.n]),
					[
						[100n, 2],
						[TWO_53, 1],
						[TWO_53 + 1n, 3],
					]
				);
				deepStrictEqual(
					await sql(
						"SELECT MODE(bigBalance) AS mode, MIN(bigBalance) AS low, MAX(bigBalance) AS high FROM data.Account WHERE category = 'd'"
					),
					[{ mode: TWO_53 + 1n, low: 100n, high: TWO_53 + 1n }]
				);
			});

			test('a join matches a BigInt with the number of the same value, through a hash or an index', async () => {
				for (const on of [
					'b.bigBalance = n.amount',
					'b.bigBalance = n.amountIndexed',
					'n.amount = b.bigIndexed',
					'n.amountIndexed = b.bigIndexed',
				]) {
					const rows = await sql(
						`SELECT b.id AS account, n.id AS amount FROM data.Account b INNER JOIN data.Amount n ON ${on} WHERE b.category = 'a' AND n.category = 'a'`
					);
					deepStrictEqual(
						rows
							.map((row: { account: number; amount: number }) => [row.account, row.amount])
							.sort((x: number[], y: number[]) => x[0] - y[0]),
						JOINED,
						on
					);
				}
			});

			test('an indexed BigInt column selects the rows the unindexed one does', async () => {
				for (const predicate of ['< 9.5', "= '1e2'", "= ''", "IN ('  ', 9)", "= '9007199254740993'", 'IN (9, 100)']) {
					const select = async (column: string) =>
						ids(await sql(`SELECT id FROM data.Account WHERE category = 'a' AND ${column} ${predicate}`));
					deepStrictEqual(await select('bigIndexed'), await select('bigBalance'), predicate);
				}
				deepStrictEqual(
					ids(await sql("SELECT id FROM data.Account WHERE bigIndexed = '9007199254740993'")),
					[6, 14, 15, 16]
				);
			});

			test('a statement only a bound the BigInt index does not answer would drive is a 400, and changes nothing', async () => {
				for (const statement of [
					'SELECT id FROM data.Account WHERE bigIndexed < 9.5',
					"DELETE FROM data.Account WHERE bigIndexed = '1e2'",
					"UPDATE data.Account SET flag = 'hit' WHERE bigIndexed = '' OR bigIndexed = 9",
				]) {
					const response = await client.req().send({ operation: 'sql', sql: statement }).timeout(60_000);
					strictEqual(response.status, 400, `${statement}: ${JSON.stringify(response.body)}`);
				}
				const rows = await accounts();
				strictEqual(rows.length, ACCOUNTS.length);
				deepStrictEqual(
					rows.filter((row) => row.flag !== 'seed'),
					[]
				);
			});

			test('a JSON response carries the digits of a BigInt beyond 2^53', async () => {
				const response = await operation({
					operation: 'sql',
					sql: "SELECT DISTINCT bigBalance FROM data.Account WHERE category = 'd' ORDER BY bigBalance DESC",
				});
				strictEqual(
					response.text,
					'[{"bigBalance":9007199254740993},{"bigBalance":9007199254740992},{"bigBalance":100}]'
				);
			});
		}
	);
}
