'use strict';

require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { evaluateSQL } = require('#src/sqlTranslator/index');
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
});
