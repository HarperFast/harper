'use strict';

require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { evaluateSQL } = require('#src/sqlTranslator/index');
const { query } = require('#src/sqlTranslator/memoryEngine/index');
const { runWithOperationAuthorizationBypass } = require('#src/server/serverHelpers/operationAuthorizationState');
const configUtils = require('#src/config/configUtils');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');

const TWO_53 = 9007199254740992n;
const BALANCES = [-100n, 9n, 50n, 100n, TWO_53, TWO_53 + 1n, 10000000000000000n, null];
const DUPLICATES = [100n, 100n, TWO_53, TWO_53 + 1n, TWO_53 + 1n, TWO_53 + 1n, null];
// the SQL literal 1000000000000000100 is the double 1000000000000000128, which prints as the literal
const ROUNDED = [
	[31, 1000000000000000100n],
	[32, 1000000000000000128n],
];
// ids 41 to 43 hold 0n, 1n and NULL: what an index reads a blank or boolean bound as
const UNREAD = [
	["= ''", []],
	["= '  '", []],
	["> ''", []],
	["< ''", [41, 42]],
	["IN ('')", []],
	["IN ('  ')", []],
	["IN ('', 5)", []],
	["IN ('  ', 1)", [42]],
	["NOT IN ('')", [41, 42]],
	['IN (NULL, 1)', [42]],
	['NOT IN (NULL, 1)', []],
	['= false', []],
	['= true', []],
	['IN (false)', []],
	['IN (true, 5)', []],
	["= '0.0'", [41]],
	["IN ('0')", [41]],
	['< 0.5', [41]],
	['IN (0.5, 1)', [42]],
	["BETWEEN '0.5' AND 1.5", [42]],
	["NOT BETWEEN '0.5' AND 1.5", [41]],
	["= '1e0'", [42]],
];

const PREDICATES = [
	['big < 50', [1, 2]],
	['big <= 50', [1, 2, 3]],
	['big > 50', [4, 5, 6, 7]],
	['big >= 50', [3, 4, 5, 6, 7]],
	['50 > big', [1, 2]],
	['big = 100', [4]],
	['100 = big', [4]],
	['big != 100', [1, 2, 3, 5, 6, 7]],
	['big <> 100', [1, 2, 3, 5, 6, 7]],
	['big IN (9, 100)', [2, 4]],
	['big NOT IN (9, 100)', [1, 3, 5, 6, 7]],
	['big BETWEEN 9 AND 100', [2, 3, 4]],
	['big NOT BETWEEN 9 AND 100', [1, 5, 6, 7]],
	['big >= 9007199254740992', [5, 6, 7]],
	['big = 10000000000000000', [7]],
	["big < '50'", [1, 2]],
	["big <= '50'", [1, 2, 3]],
	["big = '100'", [4]],
	["big != '100'", [1, 2, 3, 5, 6, 7]],
	["big IN ('9', '100')", [2, 4]],
	["big BETWEEN '9' AND '100'", [2, 3, 4]],
	["big <= '9007199254740992'", [1, 2, 3, 4, 5]],
	["big > '9007199254740992'", [6, 7]],
	["big = '9007199254740993'", [6]],
	["big != '9007199254740993'", [1, 2, 3, 4, 5, 7]],
	["big IN ('9007199254740993')", [6]],
	["big NOT IN ('9007199254740993')", [1, 2, 3, 4, 5, 7]],
	['big IN (100)', [4]],
	["big = '9007199254740993.0'", [6]],
	["big != '9007199254740993.0'", [1, 2, 3, 4, 5, 7]],
	["big = '9.007199254740993e15'", [6]],
	["big < '9007199254740993.5'", [1, 2, 3, 4, 5, 6]],
	["big > '9007199254740992.5'", [6, 7]],
	["big = '100.5'", []],
	["big = '99.9999999999999999999'", []],
	["big <= '99.9999999999999999999'", [1, 2, 3]],
	["big BETWEEN '8.5' AND '100.0'", [2, 3, 4]],
	["big BETWEEN '9007199254740993' AND '9007199254740993'", [6]],
	["big = '0x20000000000001'", [6]],
	['big < 9.5', [1, 2]],
	['big > 99.5', [4, 5, 6, 7]],
	['big = 9.5', []],
	["big = '1e2'", [4]],
	["big > 'x'", []],
	["big < 'x'", [1, 2, 3, 4, 5, 6, 7]],
];

describe('BigInt values on the v2 SQL engine', function () {
	this.timeout(60000);

	let Account, Amount, Mixed, originalEngine;

	before(() => {
		originalEngine = process.env.HARPER_SQL_ENGINE;
		setupTestDBPath();
		setMainIsWorker(true);
		Account = table({
			table: 'SqlBigintAccount',
			database: 'test',
			schemaDefined: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'Int' },
				{ name: 'category', type: 'String', indexed: true },
				{ name: 'big', type: 'BigInt' },
				{ name: 'bigIndexed', type: 'BigInt', indexed: true },
				{ name: 'label', type: 'String' },
			],
		});
		Amount = table({
			table: 'SqlBigintAmount',
			database: 'test',
			schemaDefined: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'Int' },
				{ name: 'category', type: 'String', indexed: true },
				{ name: 'amount', type: 'Float' },
				{ name: 'code', type: 'String' },
				{ name: 'amountIndexed', type: 'Float', indexed: true },
				{ name: 'countIndexed', type: 'Int', indexed: true },
				{ name: 'longIndexed', type: 'Long', indexed: true },
			],
		});
		Mixed = table({
			table: 'SqlBigintMixed',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'category', indexed: true }, { name: 'v' }],
		});
	});

	after(() => {
		if (originalEngine === undefined) delete process.env.HARPER_SQL_ENGINE;
		else process.env.HARPER_SQL_ENGINE = originalEngine;
	});

	function sql(statement, engine = 'new') {
		process.env.HARPER_SQL_ENGINE = engine;
		return runWithOperationAuthorizationBypass(
			true,
			() =>
				new Promise((resolve, reject) =>
					evaluateSQL({ sql: statement, hdb_user: { username: 'test' } }, (error, result) =>
						error ? reject(error) : resolve(result)
					)
				)
		);
	}

	async function clear(Table) {
		for await (const { id } of Table.search({ select: ['id'], allowFullScan: true })) await Table.delete(id);
	}

	async function seedAccounts() {
		await clear(Account);
		for (let i = 0; i < BALANCES.length; i++) {
			await Account.put({ id: i + 1, category: 'a', big: BALANCES[i], bigIndexed: BALANCES[i], label: 'seed' });
		}
		for (let i = 0; i < DUPLICATES.length; i++) {
			await Account.put({ id: i + 11, category: 'd', big: DUPLICATES[i], bigIndexed: DUPLICATES[i], label: 'seed' });
		}
		await Account.put({ id: 21, category: 'e', big: TWO_53 + 1n, label: 'seed' });
		await Account.put({ id: 22, category: 'e', big: TWO_53, label: 'seed' });
		for (const [id, balance] of ROUNDED) {
			await Account.put({ id, category: 'r', big: balance, bigIndexed: balance, label: 'seed' });
		}
		for (const [id, balance] of [0n, 1n, null].entries()) {
			await Account.put({ id: id + 41, category: 'z', big: balance, bigIndexed: balance, label: 'seed' });
		}
	}

	async function stored(Table, select) {
		const rows = [];
		for await (const row of Table.search({ select, allowFullScan: true })) rows.push({ ...row });
		return rows.sort((a, b) => a.id - b.id);
	}

	const ids = (rows) => rows.map((row) => row.id).sort((a, b) => a - b);

	describe('a residual predicate', () => {
		before(seedAccounts);

		for (const [predicate, expected] of PREDICATES) {
			it(`${predicate} selects ${JSON.stringify(expected)}`, async () => {
				const rows = await sql(`SELECT id FROM test.SqlBigintAccount WHERE category = 'a' AND ${predicate}`);
				assert.deepStrictEqual(ids(rows), expected);
			});
			it(`${predicate} selects the same rows when an index answers it`, async () => {
				const indexed = predicate.replace(/\bbig\b/g, 'bigIndexed');
				const rows = await sql(`SELECT id FROM test.SqlBigintAccount WHERE ${indexed} AND id < 10`);
				assert.deepStrictEqual(ids(rows), expected);
			});
		}

		for (const [list, expected] of [
			['(1000000000000000100)', [32]],
			["('1000000000000000100')", [31]],
			["(1000000000000000100, '1000000000000000100')", [31, 32]],
		]) {
			for (const column of ['big', 'bigIndexed']) {
				it(`${column} IN ${list} selects ${JSON.stringify(expected)}, and NOT IN the rest`, async () => {
					const from = `FROM test.SqlBigintAccount WHERE category = 'r' AND ${column}`;
					assert.deepStrictEqual(ids(await sql(`SELECT id ${from} IN ${list}`)), expected);
					assert.deepStrictEqual(
						ids(await sql(`SELECT id ${from} NOT IN ${list}`)),
						[31, 32].filter((id) => !expected.includes(id))
					);
				});
			}
		}

		it('a one-item IN list on an indexed column selects its rows', async () => {
			assert.deepStrictEqual(ids(await sql(`SELECT id FROM test.SqlBigintAccount WHERE category IN ('e')`)), [21, 22]);
			assert.deepStrictEqual(
				ids(await sql(`SELECT id FROM test.SqlBigintAccount WHERE bigIndexed IN (100) AND id < 10`)),
				[4]
			);
		});

		for (const [predicate, expected] of UNREAD) {
			for (const column of ['big', 'bigIndexed']) {
				it(`${column} ${predicate} selects ${JSON.stringify(expected)}`, async () => {
					const rows = await sql(
						`SELECT id FROM test.SqlBigintAccount WHERE category = 'z' AND ${column} ${predicate}`
					);
					assert.deepStrictEqual(ids(rows), expected);
				});
			}
		}

		it('IN (NULL) selects no row', async () => {
			for (const column of ['big', 'bigIndexed', 'category']) {
				const rows = await sql(`SELECT id FROM test.SqlBigintAccount WHERE id > 40 AND ${column} IN (NULL)`);
				assert.deepStrictEqual(rows, [], column);
			}
		});

		it('a one-item IN list of a blank string on an indexed String column selects the rows that hold it', async () => {
			await Account.put({ id: 51, category: '', big: 5n, label: 'seed' });
			try {
				assert.deepStrictEqual(ids(await sql(`SELECT id FROM test.SqlBigintAccount WHERE category IN ('')`)), [51]);
			} finally {
				await Account.delete(51);
			}
		});

		it('a statement only a bound the BigInt index does not answer would drive is refused, not run on legacy', async () => {
			const before = (await stored(Account, ['id'])).length;
			for (const engine of ['new', 'auto']) {
				for (const predicate of [
					"bigIndexed = '1e2'",
					'bigIndexed < 9.5',
					"bigIndexed IN ('')",
					'bigIndexed IN (NULL)',
					'bigIndexed = true',
					"bigIndexed IN (5, '  ')",
					"bigIndexed NOT BETWEEN '9.5' AND '20.5'",
				]) {
					for (const statement of [
						`SELECT id FROM test.SqlBigintAccount WHERE ${predicate}`,
						`DELETE FROM test.SqlBigintAccount WHERE ${predicate} OR bigIndexed = 9`,
					]) {
						await assert.rejects(sql(statement, engine), { name: 'EngineRuntimeError', statusCode: 400 }, statement);
					}
				}
			}
			assert.strictEqual((await stored(Account, ['id'])).length, before);
			for (const predicate of [
				'big < 9.5',
				"bigIndexed IN ('  ', label)",
				"bigIndexed IN (label, '  ')",
				'bigIndexed BETWEEN 9.5 AND id',
			]) {
				await assert.rejects(sql(`SELECT id FROM test.SqlBigintAccount WHERE ${predicate}`), {
					name: 'EngineUnsupportedError',
				});
			}
		});

		it('compares two BigInt columns, and a BigInt column with a number column', async () => {
			const same = await sql(
				`SELECT id FROM test.SqlBigintAccount WHERE category = 'a' AND big = bigIndexed AND big >= bigIndexed`
			);
			assert.deepStrictEqual(ids(same), [1, 2, 3, 4, 5, 6, 7]);
			const below = await sql(`SELECT id FROM test.SqlBigintAccount WHERE category = 'a' AND big < id`);
			assert.deepStrictEqual(ids(below), [1]);
		});

		it('NULLIF reads a BigInt as the number of the same value', async () => {
			const rows = await sql(`SELECT id, NULLIF(big, 100) AS n FROM test.SqlBigintAccount WHERE category = 'a'`);
			const byId = Object.fromEntries(rows.map((row) => [row.id, row.n]));
			assert.strictEqual(byId[4], null);
			assert.strictEqual(byId[3], 50n);
			assert.strictEqual(byId[6], TWO_53 + 1n);
		});
	});

	describe('a mutation with a residual predicate', () => {
		beforeEach(seedAccounts);

		for (const engine of ['new', 'auto']) {
			it(`DELETE ... big < 50 removes only the two rows below 50 [sql=${engine}]`, async () => {
				const result = await sql(`DELETE FROM test.SqlBigintAccount WHERE category = 'a' AND big < 50`, engine);
				assert.deepStrictEqual([...result.deleted_hashes].sort(), [1, 2]);
				const left = await stored(Account, ['id', 'big']);
				assert.deepStrictEqual(
					left.filter((row) => row.id < 10),
					[3, 4, 5, 6, 7, 8].map((id) => ({ id, big: BALANCES[id - 1] }))
				);
				assert.strictEqual(left.length, 20);
			});

			it(`UPDATE ... big BETWEEN 9 AND 100 changes only those three rows [sql=${engine}]`, async () => {
				const result = await sql(
					`UPDATE test.SqlBigintAccount SET label = 'hit' WHERE category = 'a' AND big BETWEEN 9 AND 100`,
					engine
				);
				assert.deepStrictEqual([...result.update_hashes].sort(), [2, 3, 4]);
				const rows = await stored(Account, ['id', 'label', 'big']);
				assert.deepStrictEqual(ids(rows.filter((row) => row.label === 'hit')), [2, 3, 4]);
				assert.deepStrictEqual(
					rows.filter((row) => row.id < 10).map((row) => row.big),
					BALANCES
				);
			});
		}

		it("DELETE ... big = '9007199254740993.0' removes that row and not its neighbour", async () => {
			const result = await sql(`DELETE FROM test.SqlBigintAccount WHERE category = 'a' AND big = '9007199254740993.0'`);
			assert.deepStrictEqual(result.deleted_hashes, [6]);
			assert.deepStrictEqual(ids((await stored(Account, ['id'])).filter((row) => row.id < 10)), [1, 2, 3, 4, 5, 7, 8]);
		});

		for (const column of ['big', 'bigIndexed']) {
			it(`DELETE ... ${column} IN (1000000000000000100) removes the row holding that double`, async () => {
				const result = await sql(
					`DELETE FROM test.SqlBigintAccount WHERE category = 'r' AND ${column} IN (1000000000000000100)`
				);
				assert.deepStrictEqual(result.deleted_hashes, [32]);
				assert.deepStrictEqual(ids((await stored(Account, ['id'])).filter((row) => row.id > 30 && row.id < 40)), [31]);
			});
		}

		it("DELETE ... big = '9007199254740993' removes that row and not its neighbour", async () => {
			const result = await sql(`DELETE FROM test.SqlBigintAccount WHERE category = 'a' AND big = '9007199254740993'`);
			assert.deepStrictEqual(result.deleted_hashes, [6]);
			assert.deepStrictEqual(ids((await stored(Account, ['id'])).filter((row) => row.id < 10)), [1, 2, 3, 4, 5, 7, 8]);
		});
	});

	describe('grouping, sorting and joining', () => {
		before(async () => {
			await seedAccounts();
			await clear(Amount);
			const amounts = [100, 9, 7, Number(TWO_53), 1e16, 50.5];
			for (let i = 0; i < amounts.length; i++) {
				await Amount.put({
					id: i + 1,
					category: 'a',
					amount: amounts[i],
					code: String(amounts[i]),
					amountIndexed: amounts[i],
					countIndexed: i < 3 ? amounts[i] : null,
					longIndexed: i < 4 ? amounts[i] : null,
				});
			}
			await clear(Mixed);
			const mixed = [7n, 5, 6.5, TWO_53 + 1n, Number(TWO_53), -3n, 7, 10n, 9, 100];
			for (let i = 0; i < mixed.length; i++) await Mixed.put({ id: i + 1, category: 'm', v: mixed[i] });
		});

		it('DISTINCT returns each value once', async () => {
			const rows = await sql(`SELECT DISTINCT big FROM test.SqlBigintAccount WHERE category = 'd'`);
			assert.deepStrictEqual(
				rows.map((row) => row.big),
				[100n, TWO_53, TWO_53 + 1n, null]
			);
		});

		it('GROUP BY keeps values a double would merge apart', async () => {
			const rows = await sql(`SELECT big, COUNT(*) AS n FROM test.SqlBigintAccount WHERE category = 'd' GROUP BY big`);
			assert.deepStrictEqual(
				rows.map((row) => [row.big, row.n]),
				[
					[100n, 2],
					[TWO_53, 1],
					[TWO_53 + 1n, 3],
					[null, 1],
				]
			);
		});

		it('GROUP BY and DISTINCT put a BigInt with the number of the same value', async () => {
			const grouped = await sql(`SELECT v, COUNT(*) AS n FROM test.SqlBigintMixed WHERE category = 'm' GROUP BY v`);
			assert.deepStrictEqual(
				grouped.map((row) => [row.v, row.n]),
				[
					[7n, 2],
					[5, 1],
					[6.5, 1],
					[TWO_53 + 1n, 1],
					[Number(TWO_53), 1],
					[-3n, 1],
					[10n, 1],
					[9, 1],
					[100, 1],
				]
			);
			const distinct = await sql(`SELECT DISTINCT v FROM test.SqlBigintMixed WHERE category = 'm'`);
			assert.strictEqual(distinct.length, 9);
		});

		it('MODE, MIN and MAX are exact beyond 2^53', async () => {
			const [d] = await sql(
				`SELECT MODE(big) AS mode, MIN(big) AS low, MAX(big) AS high FROM test.SqlBigintAccount WHERE category = 'd'`
			);
			assert.deepStrictEqual(d, { mode: TWO_53 + 1n, low: 100n, high: TWO_53 + 1n });
			const [e] = await sql(`SELECT MIN(big) AS low, MAX(big) AS high FROM test.SqlBigintAccount WHERE category = 'e'`);
			assert.deepStrictEqual(e, { low: TWO_53, high: TWO_53 + 1n });
			const [a] = await sql(`SELECT MIN(big) AS low, MAX(big) AS high FROM test.SqlBigintAccount WHERE category = 'a'`);
			assert.deepStrictEqual(a, { low: -100n, high: 10000000000000000n });
			const [m] = await sql(`SELECT MIN(v) AS low, MAX(v) AS high FROM test.SqlBigintMixed WHERE category = 'm'`);
			assert.deepStrictEqual(m, { low: -3n, high: TWO_53 + 1n });
		});

		it('ORDER BY on an unindexed BigInt column is numeric', async () => {
			const ascending = await sql(`SELECT id FROM test.SqlBigintAccount WHERE category = 'a' ORDER BY big`);
			assert.deepStrictEqual(
				ascending.map((row) => row.id),
				[8, 1, 2, 3, 4, 5, 6, 7]
			);
			const descending = await sql(`SELECT id FROM test.SqlBigintAccount WHERE category = 'a' ORDER BY big DESC`);
			assert.deepStrictEqual(
				descending.map((row) => row.id),
				[7, 6, 5, 4, 3, 2, 1, 8]
			);
			const tied = await sql(`SELECT id FROM test.SqlBigintAccount WHERE category = 'd' ORDER BY big DESC, id DESC`);
			assert.deepStrictEqual(
				tied.map((row) => row.id),
				[16, 15, 14, 13, 12, 11, 17]
			);
		});

		it('ORDER BY on an indexed BigInt column agrees with the unindexed order', async () => {
			for (const direction of ['ASC', 'DESC']) {
				const indexed = await sql(
					`SELECT id FROM test.SqlBigintAccount WHERE bigIndexed >= '-100' AND id < 10 ORDER BY bigIndexed ${direction}`
				);
				const unindexed = await sql(
					`SELECT id FROM test.SqlBigintAccount WHERE category = 'a' AND big >= '-100' ORDER BY big ${direction}`
				);
				const expected = direction === 'ASC' ? [1, 2, 3, 4, 5, 6, 7] : [7, 6, 5, 4, 3, 2, 1];
				assert.deepStrictEqual(
					indexed.map((row) => row.id),
					expected
				);
				assert.deepStrictEqual(
					unindexed.map((row) => row.id),
					expected
				);
			}
		});

		it('ORDER BY orders BigInt and number values of one column together', async () => {
			const rows = await sql(`SELECT id, v FROM test.SqlBigintMixed WHERE category = 'm' ORDER BY v, id`);
			assert.deepStrictEqual(
				rows.map((row) => row.v),
				[-3n, 5, 6.5, 7n, 7, 9, 10n, 100, Number(TWO_53), TWO_53 + 1n]
			);
		});

		it('a hash join matches a BigInt with the number of the same value, and not with its text', async () => {
			const byNumber = await sql(
				`SELECT b.id AS account, n.id AS amount FROM test.SqlBigintAccount b INNER JOIN test.SqlBigintAmount n ON b.big = n.amount WHERE b.category = 'a' AND n.category = 'a'`
			);
			assert.deepStrictEqual(
				byNumber.map((row) => [row.account, row.amount]).sort((x, y) => x[0] - y[0]),
				[
					[2, 2],
					[4, 1],
					[5, 4],
					[7, 5],
				]
			);
			const byText = await sql(
				`SELECT b.id AS account, n.id AS amount FROM test.SqlBigintAccount b INNER JOIN test.SqlBigintAmount n ON b.big = n.code WHERE b.category = 'a' AND n.category = 'a'`
			);
			assert.deepStrictEqual(byText, []);
		});

		it('an index join matches the rows the hash join does', async () => {
			const pairs = async (on, where = "b.category = 'a' AND n.category = 'a'") =>
				(
					await sql(
						`SELECT b.id AS account, n.id AS amount FROM test.SqlBigintAccount b INNER JOIN test.SqlBigintAmount n ON ${on} WHERE ${where}`
					)
				)
					.map((row) => [row.account, row.amount])
					.sort((x, y) => x[0] - y[0]);
			const byValue = [
				[2, 2],
				[4, 1],
				[5, 4],
				[7, 5],
			];
			assert.deepStrictEqual(await pairs('b.big = n.amount'), byValue);
			assert.deepStrictEqual(await pairs('b.big = n.amountIndexed'), byValue);
			assert.deepStrictEqual(await pairs('b.big = n.countIndexed'), byValue.slice(0, 2));
			assert.deepStrictEqual(await pairs('b.big = n.longIndexed'), byValue.slice(0, 3));
			const probing = async (on) =>
				(
					await sql(
						`SELECT b.id AS account, n.id AS amount FROM test.SqlBigintAmount n INNER JOIN test.SqlBigintAccount b ON ${on} WHERE n.category = 'a' AND b.category = 'a'`
					)
				)
					.map((row) => [row.account, row.amount])
					.sort((x, y) => x[0] - y[0]);
			assert.deepStrictEqual(await probing('n.amount = b.big'), byValue);
			assert.deepStrictEqual(await probing('n.amount = b.bigIndexed'), byValue);
			assert.deepStrictEqual(await probing('n.code = b.big'), []);
			assert.deepStrictEqual(await probing('n.code = b.bigIndexed'), []);
		});

		it('an index join answers a BigInt key no value of the indexed column can equal with no match', async () => {
			await Account.put({ id: 61, category: 'p', big: 10n ** 21n, label: 'seed' });
			await Account.put({ id: 62, category: 'p', big: TWO_53 + 1n, label: 'seed' });
			try {
				for (const column of ['countIndexed', 'longIndexed', 'amountIndexed', 'amount']) {
					const rows = await sql(
						`SELECT b.id AS account FROM test.SqlBigintAccount b INNER JOIN test.SqlBigintAmount n ON b.big = n.${column} WHERE b.category = 'p' AND n.category = 'a'`
					);
					assert.deepStrictEqual(rows, [], column);
				}
			} finally {
				await Account.delete(61);
				await Account.delete(62);
			}
		});

		it('a one-item IN list on an untyped indexed column is not read as another value', async () => {
			await Mixed.put({ id: 91, category: null, v: 1 });
			await Mixed.put({ id: 92, category: true, v: 1 });
			await Mixed.put({ id: 93, category: 'true', v: 1 });
			try {
				const select = async (item) =>
					ids(await sql(`SELECT id FROM test.SqlBigintMixed WHERE id > 90 AND category IN (${item})`));
				assert.deepStrictEqual(await select("'null'"), []);
				assert.deepStrictEqual(await select("'true'"), [93]);
				assert.deepStrictEqual(await select('NULL'), []);
				assert.deepStrictEqual(
					ids(await sql(`SELECT id FROM test.SqlBigintMixed WHERE category IN ('m') AND id < 3`)),
					[1, 2]
				);
			} finally {
				for (const id of [91, 92, 93]) await Mixed.delete(id);
			}
		});

		it("a one-item IN list of a blank string or 'null' on an indexed number column selects no row", async () => {
			for (const predicate of [
				"countIndexed IN ('')",
				"countIndexed IN ('  ')",
				"amountIndexed IN ('')",
				"amountIndexed IN ('  ')",
				"countIndexed IN ('null')",
				"amountIndexed IN ('null')",
			]) {
				const rows = await sql(`SELECT id FROM test.SqlBigintAmount WHERE category = 'a' AND ${predicate}`);
				assert.deepStrictEqual(rows, [], predicate);
			}
			assert.deepStrictEqual(ids(await sql(`SELECT id FROM test.SqlBigintAmount WHERE amountIndexed IN (9)`)), [2]);
		});

		it('a hash join of two BigInt columns keeps adjacent values beyond 2^53 apart', async () => {
			const rows = await sql(
				`SELECT x.id AS x, y.id AS y FROM test.SqlBigintAccount x INNER JOIN test.SqlBigintAccount y ON x.big = y.big WHERE x.category = 'e' AND y.category = 'd'`
			);
			assert.deepStrictEqual(
				rows.map((row) => [row.x, row.y]).sort((p, q) => p[0] - q[0] || p[1] - q[1]),
				[
					[21, 14],
					[21, 15],
					[21, 16],
					[22, 13],
				]
			);
		});

		it('a LEFT hash join null-fills a BigInt with no match', async () => {
			const allowFullScan = configUtils.getConfigValue(CONFIG_PARAMS.SQL_ALLOWFULLSCAN);
			configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, true);
			try {
				const rows = await sql(
					`SELECT b.id AS account, n.id AS amount FROM test.SqlBigintAccount b LEFT JOIN test.SqlBigintAmount n ON b.big = n.amount WHERE b.category = 'a' AND b.id IN (1, 4, 6)`
				);
				assert.deepStrictEqual(
					rows.map((row) => [row.account, row.amount]).sort((x, y) => x[0] - y[0]),
					[
						[1, null],
						[4, 1],
						[6, null],
					]
				);
			} finally {
				configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, allowFullScan);
			}
		});
	});
	describe('arithmetic, math functions and aggregates', () => {
		const BIG_A = TWO_53 + 1n;
		const BIG_B = TWO_53 + 3n;
		const HUGE = 2n ** 1024n;
		let Ledger;

		before(async () => {
			Ledger = table({
				table: 'SqlBigintLedger',
				database: 'test',
				schemaDefined: true,
				attributes: [
					{ name: 'id', isPrimaryKey: true, type: 'Int' },
					{ name: 'grp', type: 'String', indexed: true },
					{ name: 'big', type: 'BigInt' },
					{ name: 'anyv', type: 'Any' },
					{ name: 'n', type: 'Int' },
				],
			});
			await clear(Ledger);
			const rows = [
				[1, 'pure', BIG_A, BIG_A, 10],
				[2, 'pure', BIG_B, null, 20],
				[3, 'pure', 100n, null, 30],
				[4, 'nulls', BIG_A, null, 5],
				[5, 'nulls', null, null, 15],
				[6, 'zeros', 0n, null, 1],
				[7, 'zeros', 10n, null, 2],
				[8, 'one-zero', 0n, null, 7],
				[9, 'huge', HUGE, null, 3],
				[10, 'neg', -BIG_A, null, 4],
				[11, 'mixed', null, 2 ** 53, 40],
				[12, 'mixed', null, 1, 41],
				[13, 'mixed', null, -TWO_53, 42],
				[14, 'halves', 1n, null, 50],
				[15, 'halves', 2n, null, 51],
				[16, 'zero-last', null, 2 ** 53, 60],
				[17, 'zero-last', null, 1, 61],
				[18, 'zero-last', null, 0n, 62],
				[19, 'text', null, 10n, 63],
				[21, 'text', null, '2', 64],
				// each pair of groups holds the same values, the BigInt first in one and last in the other
				[30, 'text-first', null, -TWO_53, 70],
				[31, 'text-first', null, '9007199254740993', 71],
				[32, 'text-last', null, '9007199254740993', 72],
				[33, 'text-last', null, -TWO_53, 73],
				[34, 'na-first', null, 10n, 74],
				[35, 'na-first', null, 'N/A', 75],
				[36, 'na-last', null, 'N/A', 76],
				[37, 'na-last', null, 10n, 77],
				[38, 'prod-first', null, 3n, 78],
				[39, 'prod-first', null, 2 ** 600, 79],
				[40, 'prod-first', null, 2 ** 600, 80],
				[41, 'prod-last', null, 2 ** 600, 81],
				[42, 'prod-last', null, 2 ** 600, 82],
				[43, 'prod-last', null, 3n, 83],
				[44, 'coalesce-first', 10n, null, 84],
				[45, 'coalesce-first', 7n, 1, 85],
				[46, 'coalesce-last', 7n, 1, 86],
				[47, 'coalesce-last', 10n, null, 87],
				[48, 'var-first', null, 2n ** 51n, 88],
				[49, 'var-first', null, 2 ** 51 + 0.5, 89],
				[50, 'var-last', null, 2 ** 51 + 0.5, 90],
				[51, 'var-last', null, 2n ** 51n, 91],
			];
			for (const [id, grp, big, anyv, n] of rows) await Ledger.put({ id, grp, big, anyv, n });
		});

		// the same statement on the v2 engine (an indexed condition drives it) and on legacy (`auto` falls back
		// when only an unindexed condition does, which `new` refuses)
		async function onEveryRoute(select, indexedWhere, unindexedWhere, check) {
			const indexed = `${select} WHERE ${indexedWhere}`;
			const unindexed = `${select} WHERE ${unindexedWhere}`;
			await assert.rejects(sql(unindexed, 'new'), (error) => error.statusCode === 400);
			for (const [statement, engine] of [
				[indexed, 'new'],
				[indexed, 'auto'],
				[unindexed, 'auto'],
				[indexed, 'legacy'],
				[unindexed, 'legacy'],
			]) {
				await check(await sql(statement, engine), `${engine}: ${statement}`);
			}
		}

		const byId = (rows) => Object.fromEntries(rows.map((row) => [row.id, row]));

		it('computes + - * / % ABS and ROUND on a BigInt exactly, / truncating', async () => {
			await onEveryRoute(
				"SELECT id, big + 1 AS p, big - 1 AS m, big * 3 AS t, big / 2 AS d, big % 3 AS r, ABS(big) AS a, ROUND(big) AS r0, ROUND(big, 0 - 1) AS rn, big + '9007199254740993' AS s FROM test.SqlBigintLedger",
				"grp IN ('pure', 'neg') AND id IN (1, 10)",
				'n IN (10, 4)',
				(rows, route) => {
					const { 1: positive, 10: negative } = byId(rows);
					assert.deepStrictEqual(
						{ ...positive },
						{
							id: 1,
							p: BIG_A + 1n,
							m: TWO_53,
							t: 27021597764222979n,
							d: 4503599627370496n,
							r: 0n,
							a: BIG_A,
							r0: BIG_A,
							rn: 9007199254740990n,
							s: 2n * BIG_A,
						},
						route
					);
					assert.deepStrictEqual(
						[negative.d, negative.a, negative.rn, negative.s],
						[-4503599627370496n, BIG_A, -9007199254740990n, 0n],
						route
					);
				}
			);
		});

		it('refuses a fraction, a non-numeric string or a zero divisor beside a BigInt with a 400', async () => {
			for (const expression of ['big + 0.5', "big * 'x'", 'big / 0', "big % '0'"]) {
				for (const [where, engine] of [
					['id = 1', 'new'],
					['id = 1', 'auto'],
					['n = 10', 'auto'],
					['id = 1', 'legacy'],
				]) {
					await assert.rejects(
						sql(`SELECT ${expression} AS v FROM test.SqlBigintLedger WHERE ${where}`, engine),
						(error) => error.statusCode === 400,
						`${engine}: ${expression}`
					);
				}
			}
		});

		it('answers the math functions only legacy runs (CEIL, FLOOR, SQRT, POWER, EXP, RANDOM, unary +) exactly', async () => {
			for (const engine of ['auto', 'legacy']) {
				const [row] = await sql(
					'SELECT CEIL(big) AS c, CEILING(big) AS cg, FLOOR(big) AS f, SQRT(big * big) AS sq, SQRT(big) AS root, POWER(big, 2) AS p, POWER(2, big - big + 3) AS p3, EXP(big - big) AS e, RANDOM(big - big + 10) AS rnd, +big AS u, -big AS neg FROM test.SqlBigintLedger WHERE id = 1',
					engine
				);
				assert.deepStrictEqual(
					[row.c, row.cg, row.f, row.sq, row.root, row.p, row.p3, row.e, row.u, row.neg],
					[BIG_A, BIG_A, BIG_A, BIG_A, Math.sqrt(9007199254740993), BIG_A * BIG_A, 8n, 1, BIG_A, -BIG_A],
					engine
				);
				assert.ok(Number.isInteger(row.rnd) && row.rnd >= 0 && row.rnd < 10, engine);
				const [huge] = await sql(
					'SELECT ROUND(big) AS r, ABS(-big) AS a FROM test.SqlBigintLedger WHERE id = 9',
					engine
				);
				assert.deepStrictEqual([huge.r, huge.a], [HUGE, HUGE], engine);
			}
		});

		it('computes SUM, AVG, MEDIAN and PROD exactly, alike on both engines', async () => {
			const expected = {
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
				'halves': { s: 3n, a: 1.5, med: 1.5, p: 2n, c: 3n },
				'mixed': { x: 1n },
				'zero-last': { x: TWO_53 + 1n },
				'text': { x: 12n },
			};
			await onEveryRoute(
				'SELECT grp, SUM(big) AS s, AVG(big) AS a, MEDIAN(big) AS med, PROD(big) AS p, SUM(COALESCE(big, 0)) AS c, SUM(anyv) AS x FROM test.SqlBigintLedger',
				`grp IN (${Object.keys(expected)
					.map((grp) => `'${grp}'`)
					.join(', ')}) GROUP BY grp`,
				'n > 0 AND n < 99 GROUP BY grp',
				(rows, route) => {
					const groups = Object.fromEntries(rows.map((row) => [row.grp, row]));
					for (const [grp, fields] of Object.entries(expected)) {
						for (const [field, value] of Object.entries(fields)) {
							assert.strictEqual(groups[grp][field], value, `${route} ${grp}.${field}`);
						}
					}
				}
			);
		});

		it('gives a group the same result whichever of its rows holds the first BigInt', async () => {
			const text = { s: 1n, a: 0.5, p: -TWO_53 * (TWO_53 + 1n), c: 1n };
			const na = { s: 10n, a: 10n, p: 10n, c: 10n };
			const prod = { s: 3n + 2n ** 601n, p: 3n * 2n ** 1200n, c: 3n + 2n ** 601n };
			// AlaSQL's SUM over a function skips a row whose first argument is NULL; the exact sum takes every row
			const coalesce = { s: 1, a: 1, p: 1, c: 11n };
			const expected = {
				'text-first': text,
				'text-last': text,
				'na-first': na,
				'na-last': na,
				'prod-first': prod,
				'prod-last': prod,
				'coalesce-first': coalesce,
				'coalesce-last': coalesce,
			};
			await onEveryRoute(
				'SELECT grp, SUM(anyv) AS s, AVG(anyv) AS a, PROD(anyv) AS p, SUM(COALESCE(anyv, big)) AS c FROM test.SqlBigintLedger',
				`grp IN (${Object.keys(expected)
					.map((grp) => `'${grp}'`)
					.join(', ')}) GROUP BY grp`,
				'n > 69 AND n < 88 GROUP BY grp',
				(rows, route) => {
					const groups = Object.fromEntries(rows.map((row) => [row.grp, row]));
					for (const [grp, fields] of Object.entries(expected)) {
						for (const [field, value] of Object.entries(fields)) {
							assert.strictEqual(groups[grp][field], value, `${route} ${grp}.${field}`);
						}
					}
				}
			);
			for (const engine of ['auto', 'legacy']) {
				const rows = await sql(
					"SELECT grp, VARP(anyv) AS vp, STDEVP(anyv) AS sp, TOTAL(anyv) AS t FROM test.SqlBigintLedger WHERE grp IN ('var-first', 'var-last', 'na-first', 'na-last') GROUP BY grp",
					engine
				);
				const groups = Object.fromEntries(rows.map((row) => [row.grp, row]));
				for (const grp of ['var-first', 'var-last']) {
					assert.deepStrictEqual([groups[grp].vp, groups[grp].sp], [0.0625, 0.25], `${engine} ${grp}`);
				}
				for (const grp of ['na-first', 'na-last']) assert.strictEqual(groups[grp].t, 10n, `${engine} ${grp}`);
			}
		});

		it('reruns a legacy query exact with the same RANDOM() draws, and skips text in exact aggregates', () => {
			const random = Math.random;
			const draws = [0.25, 0.75, 0.75, 0.75];
			Math.random = () => draws.shift();
			try {
				// the first run meets 10n on a row RANDOM() selected; the rerun must select it again
				const [row] = query('SELECT SUM(x) AS s FROM ? WHERE RANDOM() < 0.5', [[{ x: 10n }]]);
				assert.strictEqual(row.s, 10n);
			} finally {
				Math.random = random;
			}
			const values = [
				{ g: 'p', v: 10n },
				{ g: 'p', v: 14n },
				{ g: 'p', v: 'N/A' },
			];
			for (const rows of [values, values.slice().reverse()]) {
				const [row] = query('SELECT VARP(v) AS vp, AVG(v) AS a FROM ?', [rows]);
				assert.deepStrictEqual([row.vp, row.a], [4n, 12n]);
				const windowed = query(
					'SELECT g, v, SUM(v) OVER (PARTITION BY g) AS w, AVG(v) OVER (PARTITION BY g) AS wa FROM ?',
					[rows]
				);
				assert.deepStrictEqual([windowed[0].w, windowed[0].wa], [24n, 12n]);
			}
		});

		it('lets a 400 from SUM over a function stand in either row order', () => {
			const rows = [
				{ n: 1, b: 1n },
				{ n: null, b: 0n },
			];
			for (const ordered of [rows, rows.slice().reverse()]) {
				assert.throws(
					() => query('SELECT SUM(COALESCE(n, 10 / b)) AS s FROM ?', [ordered]),
					(error) => error.statusCode === 400
				);
			}
		});

		it('takes VAR, VARP, STDEV and TOTAL of BigInt values exactly on legacy', async () => {
			for (const engine of ['auto', 'legacy']) {
				const [row] = await sql(
					"SELECT VAR(big) AS v, VARP(big) AS vp, STDEV(big) AS sd, TOTAL(big) AS t FROM test.SqlBigintLedger WHERE grp = 'halves'",
					engine
				);
				assert.deepStrictEqual([row.v, row.vp, row.sd, row.t], [0.5, 0.25, Math.SQRT1_2, 3n], engine);
			}
		});

		it('takes a window SUM, AVG and MAX of BigInt values exactly on legacy', () => {
			const rows = [
				{ id: 1, grp: 'p', big: BIG_A },
				{ id: 2, grp: 'p', big: BIG_B },
				{ id: 3, grp: 'p', big: 100n },
			];
			const windowed = query(
				'SELECT id, grp, big, SUM(big) OVER (PARTITION BY grp) AS w, AVG(big) OVER (PARTITION BY grp) AS wa, MAX(big) OVER (PARTITION BY grp) AS wm FROM ?',
				[rows]
			);
			for (const each of windowed) {
				assert.deepStrictEqual([each.w, each.wa, each.wm], [BIG_A + BIG_B + 100n, 6004799503160696n, BIG_B]);
			}
		});

		it('UPDATE SET adds to a BigInt and an Any column exactly on every route', async () => {
			const routes = [
				['id = 20', 'new'],
				['id = 20', 'auto'],
				['n = 99', 'auto'],
				['id = 20', 'legacy'],
				['n = 99', 'legacy'],
			];
			for (const [where, engine] of routes) {
				await Ledger.put({ id: 20, grp: 'update', big: TWO_53, anyv: -TWO_53, n: 99 });
				await sql(`UPDATE test.SqlBigintLedger SET big = big + 1, anyv = anyv - 1 WHERE ${where}`, engine);
				const { big, anyv } = await Ledger.get(20);
				assert.deepStrictEqual([big, anyv], [TWO_53 + 1n, -TWO_53 - 1n], `${engine}: ${where}`);
				await sql(`UPDATE test.SqlBigintLedger SET big = big / 2 WHERE ${where}`, engine);
				assert.strictEqual((await Ledger.get(20)).big, (TWO_53 + 1n) / 2n, `${engine}: ${where}`);
				await assert.rejects(
					sql(`UPDATE test.SqlBigintLedger SET big = big + 0.5 WHERE ${where}`, engine),
					(error) => error.statusCode === 400,
					`${engine}: ${where}`
				);
				assert.strictEqual((await Ledger.get(20)).big, (TWO_53 + 1n) / 2n, `${engine}: ${where}`);
			}
			await Ledger.delete(20);
		});
	});
});
