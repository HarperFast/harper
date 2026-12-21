'use strict';

// harper#5537 and the WHERE pushdown it shares a root with: SQL v2 pushes a predicate on an indexed attribute into
// Table.search, which used to read its value as REST URL text ('' and 'null' as NULL, '$a' as 10, autoCast)
require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table, databases } = require('#src/resources/databases');
const { loadGQLSchema } = require('#src/resources/graphql');
const { SQL_VALUE } = require('#src/resources/search');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { evaluateSQL } = require('#src/sqlTranslator/index');
const { runWithOperationAuthorizationBypass } = require('#src/server/serverHelpers/operationAuthorizationState');
const configUtils = require('#src/config/configUtils');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');

const ROWS = {
	Int: [null, 0, 10, 15, 20, 25, 30, 123],
	Float: [null, 0, 10, 15.5, 20, 25, 30, 123],
	Date: [null, new Date(0), new Date(10), new Date(20), new Date(30), new Date('2020-01-01T00:00:00Z')],
	Any: [null, 0, 10, 20, 30, 123, '123', '10', 'null', '', '$a', true, 'abc', '05', 5],
};
const LITERALS = ["'null'", "''", "'$a'", "'123'", "'10'", "'20'", "'30'", "'05'", "'abc'", '10', '20'];
const EQUALITY = (literal) => [
	`= ${literal}`,
	`!= ${literal}`,
	`IN (${literal}, 'zz')`,
	`NOT IN (${literal}, 'zz')`,
	`IN (${literal})`,
	`NOT IN (${literal})`,
];
const RANGES = (literal) => [
	`< ${literal}`,
	`<= ${literal}`,
	`> ${literal}`,
	`>= ${literal}`,
	`BETWEEN ${literal} AND '30'`,
];
const isNumberLiteral = (literal) => !literal.startsWith("'");
// what the index reads a Date by: a number, or text a Date parses (#4151 owns the residual's reading of these)
const hasDateReading = (literal) => !["'null'", "''", "'$a'", "'abc'"].includes(literal);

describe('SQL v2 reads a pushed literal as SQL, not as URL text', function () {
	this.timeout(120000);

	let originalEngine;
	const tables = {};

	before(async () => {
		originalEngine = process.env.HARPER_SQL_ENGINE;
		setupTestDBPath();
		setMainIsWorker(true);
		for (const type of Object.keys(ROWS)) {
			const declared = type === 'Any' ? undefined : type;
			tables[type] = table({
				table: `SqlPushdownLiteral${type}`,
				database: 'test',
				schemaDefined: true,
				attributes: [
					{ name: 'id', isPrimaryKey: true, type: 'Int' },
					{ name: 'grp', type: 'String', indexed: true },
					{ name: 'v', type: declared },
					{ name: 'vi', type: declared, indexed: true },
					{ name: 'mark', type: 'String' },
				],
			});
			await seed(type);
		}
	});

	after(() => {
		if (originalEngine === undefined) delete process.env.HARPER_SQL_ENGINE;
		else process.env.HARPER_SQL_ENGINE = originalEngine;
	});

	async function seed(type) {
		const Table = tables[type];
		for await (const { id } of Table.search({ select: ['id'], allowFullScan: true })) await Table.delete(id);
		for (const [index, value] of ROWS[type].entries())
			await Table.put({ id: index + 1, grp: 'g', v: value, vi: value, mark: null });
	}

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

	const ids = (rows) => rows.map((row) => row.id ?? row.oid).sort((a, b) => a - b);
	const select = async (type, where, engine) =>
		ids(await sql(`SELECT id FROM test.SqlPushdownLiteral${type} WHERE ${where}`, engine));
	const mirror = (type, predicate) => select(type, `grp = 'g' AND v ${predicate}`, 'new');

	for (const type of Object.keys(ROWS)) {
		describe(`an indexed ${type} column`, () => {
			for (const literal of LITERALS) {
				for (const predicate of [...EQUALITY(literal), ...RANGES(literal)]) {
					const equality = !RANGES(literal).includes(predicate);
					if (type === 'Any' && isNumberLiteral(literal) && !predicate.includes('IN')) continue; // D4
					if (type === 'Date' && equality && hasDateReading(literal)) continue; // D1, #4151
					if (type === 'Date' && !equality && !hasDateReading(literal)) {
						it(`refuses v ${predicate}, which compares a Date with text that is no date`, async () => {
							for (const engine of ['new', 'auto'])
								for (const where of [`vi ${predicate}`, `grp = 'g' AND vi ${predicate}`])
									await assert.rejects(select(type, where, engine), { name: 'EngineRuntimeError', statusCode: 400 });
						});
						continue;
					}
					it(`v ${predicate} selects the rows of its unindexed mirror`, async () => {
						const expected = await mirror(type, predicate);
						for (const engine of ['new', 'auto']) {
							assert.deepStrictEqual(await select(type, `grp = 'g' AND vi ${predicate}`, engine), expected, engine);
							// a one-item IN of text on a Date is left to the residual, which needs a driver ('auto' runs legacy)
							if (type === 'Date' && predicate.startsWith('IN (') && !predicate.includes(',')) continue;
							assert.deepStrictEqual(await select(type, `vi ${predicate}`, engine), expected, `${engine}, no driver`);
						}
					});
				}
			}
		});
	}

	it('reads the literals the URL reading changed as SQL does', async () => {
		assert.deepStrictEqual(await select('Int', `vi = 'null'`), []);
		assert.deepStrictEqual(await select('Int', `vi = ''`), []);
		assert.deepStrictEqual(await select('Int', `vi = '$a'`), []);
		assert.deepStrictEqual(await select('Int', `vi < ''`), [2, 3, 4, 5, 6, 7, 8]);
		assert.deepStrictEqual(await select('Int', `vi = '10'`), [3]);
		assert.deepStrictEqual(await select('Float', `vi >= 'zz'`), []);
		assert.deepStrictEqual(await select('Any', `vi = '123'`), [6, 7]);
		assert.deepStrictEqual(await select('Any', `vi = 'null'`), [9]);
		assert.deepStrictEqual(await select('Any', `vi IN ('05')`), [14, 15]);
		assert.deepStrictEqual(await select('Any', `vi > '20'`), [5, 6, 9, 13]);
	});

	const WRITES = [
		['Int', `= 'null'`],
		['Int', `= '$a'`],
		['Int', `< ''`],
		['Int', `> '20'`],
		['Float', `= ''`],
		['Float', `<= 'abc'`],
		['Date', `< '20'`],
		['Date', `!= ''`],
		['Any', `= '123'`],
		['Any', `!= '10'`],
		['Any', `< '20'`],
		['Any', `>= '0'`],
		['Any', `NOT IN ('null', '')`],
	];

	for (const engine of ['new', 'auto']) {
		describe(`writes through the index on ${engine}`, () => {
			for (const [type, predicate] of WRITES) {
				it(`UPDATE and DELETE WHERE vi ${predicate} change the rows the mirror selects`, async () => {
					const Table = tables[type];
					const expected = await mirror(type, predicate);
					await sql(`UPDATE test.SqlPushdownLiteral${type} SET mark = 'hit' WHERE vi ${predicate}`, engine);
					const marked = [];
					for await (const row of Table.search({ select: ['id', 'mark'], allowFullScan: true }))
						if (row.mark === 'hit') marked.push(row.id);
					assert.deepStrictEqual(
						marked.sort((a, b) => a - b),
						expected,
						'UPDATE'
					);
					await sql(`DELETE FROM test.SqlPushdownLiteral${type} WHERE vi ${predicate}`, engine);
					const kept = [];
					for await (const row of Table.search({ select: ['id'], allowFullScan: true })) kept.push(row.id);
					const all = ROWS[type].map((_value, index) => index + 1);
					assert.deepStrictEqual(
						kept.sort((a, b) => a - b),
						all.filter((id) => !expected.includes(id)),
						'DELETE'
					);
					await seed(type);
				});
			}
		});
	}

	it('leaves the URL reading of a condition that is not SQL unchanged', async () => {
		const read = async (type, condition) => {
			const found = [];
			for await (const row of tables[type].search({ select: ['id'], conditions: [condition] })) found.push(row.id);
			return found.sort((a, b) => a - b);
		};
		assert.deepStrictEqual(await read('Int', { attribute: 'vi', comparator: 'equals', value: '$a' }), [3]);
		assert.deepStrictEqual(await read('Int', { attribute: 'vi', comparator: 'equals', value: '10' }), [3]);
		// autoCast reads '123' as 123, above which every string sorts
		assert.deepStrictEqual(
			await read('Any', { attribute: 'vi', comparator: 'ge', value: '123' }),
			[6, 7, 8, 9, 10, 11, 13, 14]
		);
	});

	describe('an index nested-loop join', () => {
		const KEYS = ['', 'null', '$a', '10', 10, -5.5, true, '2020-01-01T00:00:00.000Z', 15.5, '123', 123, 5, '05'];
		let Keys, originalAllowFullScan;

		before(async () => {
			Keys = table({
				table: 'SqlPushdownLiteralKeys',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'k' }],
			});
			for (const [index, k] of KEYS.entries()) await Keys.put({ id: index + 1, k });
			// the hash join reads its unindexed inner side whole
			originalAllowFullScan = configUtils.getConfigValue(CONFIG_PARAMS.SQL_ALLOWFULLSCAN);
			configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, true);
		});

		after(() => configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, originalAllowFullScan));

		for (const type of Object.keys(ROWS)) {
			for (const join of ['INNER', 'LEFT']) {
				it(`${join} JOIN on an indexed ${type} key pairs the rows a hash join pairs`, async () => {
					const pairs = async (column, engine = 'new') =>
						(
							await sql(
								`SELECT o.id AS oid, i.id AS iid FROM test.SqlPushdownLiteralKeys o ${join} JOIN test.SqlPushdownLiteral${type} i ON o.k = i.${column} WHERE o.id > 0`,
								engine
							)
						)
							.map((row) => `${row.oid}:${row.iid}`)
							.sort();
					const hashed = await pairs('v');
					assert.ok(hashed.length > 0);
					for (const engine of ['new', 'auto']) assert.deepStrictEqual(await pairs('vi', engine), hashed, engine);
				});
			}
		}

		it('refuses an array or object key, which an index cannot look up', async () => {
			await Keys.put({ id: 90, k: [] });
			try {
				await assert.rejects(
					sql(
						`SELECT o.id FROM test.SqlPushdownLiteralKeys o INNER JOIN test.SqlPushdownLiteralAny i ON o.k = i.vi WHERE o.id > 0`
					),
					{ name: 'EngineRuntimeError', statusCode: 400 }
				);
			} finally {
				await Keys.delete(90);
			}
		});
	});

	it('keeps the URL reading of the scope a search adds for @rowAccess', async () => {
		await loadGQLSchema(`
			type SqlPushdownScoped @table(database: "sql_pushdown_test") @rowAccess(read: "level==$user.claims.level") {
				id: ID @primaryKey
				grp: String @indexed
				level: Int @indexed
			}
		`);
		const Scoped = databases.sql_pushdown_test.SqlPushdownScoped;
		await Scoped.put('a', { grp: 'g', level: 3 });
		await Scoped.put('b', { grp: 'g', level: 4 });
		const user = {
			username: 'acme:u',
			id: 'u',
			provider: 'acme',
			claims: { level: '3' },
			_identityProvider: true,
			role: {},
		};
		const target = { conditions: [{ attribute: 'grp', comparator: 'equals', value: 'g' }], [SQL_VALUE]: true };
		const found = [];
		for await (const row of Scoped.search(target, { user })) found.push(row.id);
		assert.deepStrictEqual(found, ['a']);
	});
});
