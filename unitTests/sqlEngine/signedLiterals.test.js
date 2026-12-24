'use strict';

require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { parse: parseSql } = require('#src/sqlTranslator/parser/parser');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { evaluateSQL } = require('#src/sqlTranslator/index');
const { runWithOperationAuthorizationBypass } = require('#src/server/serverHelpers/operationAuthorizationState');
const { normalizeStatement } = require('#src/sqlEngine/parser/normalizer');
const { buildLogicalPlan } = require('#src/sqlEngine/logical/build');
const { registerStandardFunctions } = require('#src/sqlEngine/functions/standard');
const { registerAggregateFunctions } = require('#src/sqlEngine/functions/aggregates');
const { EngineUnsupportedError } = require('#src/sqlEngine/errors');
const configUtils = require('#src/config/configUtils');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');

const normalize = (variant, sql) => normalizeStatement(parseSql(sql).statements[0], variant);

describe('sqlEngine normalizer signed numeric literals', () => {
	before(() => {
		registerStandardFunctions();
		registerAggregateFunctions();
	});

	for (const [sql, expected] of [
		['SELECT id FROM dev.t WHERE a = -5', -5],
		['SELECT id FROM dev.t WHERE a = +5', 5],
		['SELECT id FROM dev.t WHERE a = -5.5', -5.5],
		['SELECT id FROM dev.t WHERE a = +5.5', 5.5],
		['SELECT id FROM dev.t WHERE a = -0', 0],
		['SELECT id FROM dev.t WHERE a = +0', 0],
		['SELECT id FROM dev.t WHERE a = -(5)', -5],
		['SELECT id FROM dev.t WHERE a = -(-5)', 5],
		['SELECT id FROM dev.t WHERE a = +-5', -5],
		['SELECT id FROM dev.t WHERE a = -+5', -5],
		['SELECT id FROM dev.t WHERE a = -9007199254740992', -9007199254740992],
		['SELECT id FROM dev.t WHERE a = -1000000000000000100', -1000000000000000128],
	]) {
		it(`folds ${sql.split('= ')[1]} to numeric literal ${expected}`, () => {
			const { where } = normalize('select', sql);
			assert.strictEqual(where.right.kind, 'literal');
			assert.strictEqual(where.right.sqlType, 'number');
			assert.ok(Object.is(where.right.value, expected), `expected ${expected}, got ${where.right.value}`);
		});
	}

	for (const sql of [
		'SELECT -a FROM dev.t',
		'SELECT +a FROM dev.t',
		'SELECT id FROM dev.t WHERE -a = 5',
		'SELECT id FROM dev.t WHERE -(a) = 5',
		"SELECT id FROM dev.t WHERE a = -'5'",
		"SELECT id FROM dev.t WHERE a = +'5'",
		'SELECT id FROM dev.t WHERE a = -true',
		'SELECT id FROM dev.t WHERE a = -NULL',
		'SELECT id FROM dev.t WHERE a = -(b + 1)',
		'SELECT id FROM dev.t WHERE a = -(1 + 2)',
		'SELECT id FROM dev.t WHERE a = -5 * 3',
		'SELECT -COUNT(*) FROM dev.t',
	]) {
		it(`refuses non-numeric-literal unary sign: ${sql}`, () => {
			assert.throws(() => normalize('select', sql), EngineUnsupportedError);
		});
	}
});

describe('sqlEngine signed numeric literals end-to-end', function () {
	this.timeout(60000);

	const TABLE = 'test.SqlSignedLiteral';
	const SEED = [
		{ id: 1, cat: 'a', i: -10, iIdx: -10, f: -10.5, fIdx: -10.5, big: -10n, bigIdx: -10n, label: 'seed' },
		{ id: 2, cat: 'a', i: -5, iIdx: -5, f: -5.5, fIdx: -5.5, big: -5n, bigIdx: -5n, label: 'seed' },
		{ id: 3, cat: 'a', i: 0, iIdx: 0, f: 0, fIdx: 0, big: 0n, bigIdx: 0n, label: 'seed' },
		{ id: 4, cat: 'a', i: 3, iIdx: 3, f: 3.5, fIdx: 3.5, big: 3n, bigIdx: 3n, label: 'seed' },
		{ id: 5, cat: 'a', i: 10, iIdx: 10, f: 10.5, fIdx: 10.5, big: 10n, bigIdx: 10n, label: 'seed' },
		{ id: 6, cat: 'a', i: null, iIdx: null, f: null, fIdx: null, big: null, bigIdx: null, label: 'seed' },
		{
			id: 11,
			cat: 'big',
			i: 1,
			iIdx: 1,
			f: 1,
			fIdx: 1,
			big: -1000000000000000100n,
			bigIdx: -1000000000000000100n,
			label: 'seed',
		},
		{
			id: 12,
			cat: 'big',
			i: 2,
			iIdx: 2,
			f: 2,
			fIdx: 2,
			big: -1000000000000000128n,
			bigIdx: -1000000000000000128n,
			label: 'seed',
		},
	];

	let T, JoinTarget, OpenTable, originalEngine, originalAllowFullScan;

	before(() => {
		originalEngine = process.env.HARPER_SQL_ENGINE;
		originalAllowFullScan = configUtils.getConfigValue(CONFIG_PARAMS.SQL_ALLOWFULLSCAN);
		configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, false);
		setupTestDBPath();
		setMainIsWorker(true);
		T = table({
			table: 'SqlSignedLiteral',
			database: 'test',
			schemaDefined: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'Int' },
				{ name: 'cat', type: 'String', indexed: true },
				{ name: 'i', type: 'Int' },
				{ name: 'iIdx', type: 'Int', indexed: true },
				{ name: 'f', type: 'Float' },
				{ name: 'fIdx', type: 'Float', indexed: true },
				{ name: 'big', type: 'BigInt' },
				{ name: 'bigIdx', type: 'BigInt', indexed: true },
				{ name: 'label', type: 'String' },
			],
		});
		JoinTarget = table({
			table: 'SqlSignedLiteralJoin',
			database: 'test',
			schemaDefined: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'Int' },
				{ name: 'refId', type: 'Int', indexed: true },
				{ name: 'note', type: 'String' },
			],
		});
		OpenTable = table({
			table: 'SqlSignedLiteralOpen',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'Int' },
				{ name: 'grp', type: 'String', indexed: true },
			],
		});
	});

	after(async () => {
		if (originalEngine === undefined) delete process.env.HARPER_SQL_ENGINE;
		else process.env.HARPER_SQL_ENGINE = originalEngine;
		if (originalAllowFullScan !== undefined) {
			configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, originalAllowFullScan);
		}
		await OpenTable?.dropTable();
		await JoinTarget?.dropTable();
		await T?.dropTable();
	});

	async function reseed() {
		for await (const { id } of T.search({ select: ['id'], allowFullScan: true })) await T.delete(id);
		for (const row of SEED) await T.put({ ...row });
		if (T.indexingOperation) await T.indexingOperation;
	}

	function sql(statement, engine) {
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

	async function stored(select = ['id', 'cat', 'i', 'iIdx', 'f', 'fIdx', 'big', 'bigIdx', 'label']) {
		const rows = [];
		for await (const row of T.search({ select, allowFullScan: true })) rows.push({ ...row });
		return rows.sort((a, b) => a.id - b.id);
	}

	const ids = (rows) => rows.map((r) => r.id).sort((a, b) => a - b);

	for (const engine of ['new', 'auto']) {
		describe(`engine=${engine}`, () => {
			describe('SELECT predicates on unindexed and indexed Int, Float, and BigInt columns', () => {
				before(reseed);

				const intAndBigCases = [
					['= -5', [2]],
					['= +3', [4]],
					['= -0', [3]],
					['< -5', [1]],
					['< +3', [1, 2, 3]],
					['IN (-5, 3)', [2, 4]],
					['IN (-10, +10)', [1, 5]],
					['NOT IN (-5, 3)', [1, 3, 5]],
					['BETWEEN -10 AND -5', [1, 2]],
					['BETWEEN -5 AND +3', [2, 3, 4]],
				];

				for (const col of ['i', 'iIdx', 'big', 'bigIdx']) {
					for (const [pred, expected] of intAndBigCases) {
						it(`${col} ${pred} selects ${JSON.stringify(expected)}`, async () => {
							const rows = await sql(`SELECT id FROM ${TABLE} WHERE cat = 'a' AND ${col} ${pred}`, engine);
							assert.deepStrictEqual(ids(rows), expected);
						});
					}
				}

				const floatCases = [
					['= -5.5', [2]],
					['= +3.5', [4]],
					['= -0', [3]],
					['< -5.5', [1]],
					['< +3.5', [1, 2, 3]],
					['IN (-5.5, 3.5)', [2, 4]],
					['IN (-10.5, +10.5)', [1, 5]],
					['NOT IN (-5.5, 3.5)', [1, 3, 5]],
					['BETWEEN -10.5 AND -5.5', [1, 2]],
					['BETWEEN -5.5 AND +3.5', [2, 3, 4]],
				];

				for (const col of ['f', 'fIdx']) {
					for (const [pred, expected] of floatCases) {
						it(`${col} ${pred} selects ${JSON.stringify(expected)}`, async () => {
							const rows = await sql(`SELECT id FROM ${TABLE} WHERE cat = 'a' AND ${col} ${pred}`, engine);
							assert.deepStrictEqual(ids(rows), expected);
						});
					}
				}

				for (const [pred, expected] of [
					['iIdx = -5', [2]],
					['iIdx < -5', [1]],
					['iIdx IN (-5, 3)', [2, 4]],
					['iIdx BETWEEN -10 AND -5', [1, 2]],
					['fIdx = -5.5', [2]],
					['fIdx < -5.5', [1]],
					['fIdx IN (-5.5, 3.5)', [2, 4]],
					['fIdx BETWEEN -10.5 AND -5.5', [1, 2]],
					['bigIdx = -5', [2]],
					['bigIdx < -5 AND id < 10', [1]],
					['bigIdx IN (-5, 3)', [2, 4]],
					['bigIdx BETWEEN -10 AND -5', [1, 2]],
				]) {
					it(`index-driven WHERE ${pred} selects ${JSON.stringify(expected)}`, async () => {
						const rows = await sql(`SELECT id FROM ${TABLE} WHERE ${pred}`, engine);
						assert.deepStrictEqual(ids(rows), expected);
					});
				}

				it('supports signed literals on the left side of comparisons', async () => {
					for (const [pred, expected] of [
						['-5 = big', [2]],
						['-5 = bigIdx', [2]],
						['-5 > big', [1]],
						['-5.5 = fIdx', [2]],
					]) {
						const rows = await sql(`SELECT id FROM ${TABLE} WHERE cat = 'a' AND ${pred}`, engine);
						assert.deepStrictEqual(ids(rows), expected, pred);
					}
				});

				it('signed large numeric literal matches the same double precision as unsigned', async () => {
					for (const col of ['big', 'bigIdx']) {
						const rows = await sql(
							`SELECT id FROM ${TABLE} WHERE cat = 'big' AND ${col} IN (-1000000000000000100)`,
							engine
						);
						assert.deepStrictEqual(ids(rows), [12], col);
					}
				});
			});

			describe('mutations with signed values and predicates', () => {
				beforeEach(reseed);

				it('DELETE ... WHERE cat = a AND big NOT IN (-5, 3) keeps -5, 3, and NULL rows', async () => {
					const res = await sql(`DELETE FROM ${TABLE} WHERE cat = 'a' AND big NOT IN (-5, 3)`, engine);
					assert.deepStrictEqual(
						[...res.deleted_hashes].sort((a, b) => a - b),
						[1, 3, 5]
					);
					const remaining = (await stored(['id', 'big'])).filter((r) => r.id < 10);
					assert.deepStrictEqual(remaining, [
						{ id: 2, big: -5n },
						{ id: 4, big: 3n },
						{ id: 6, big: null },
					]);
				});

				it('DELETE ... WHERE cat = a AND bigIdx NOT IN (-5, 3) keeps -5, 3, and NULL rows', async () => {
					const res = await sql(`DELETE FROM ${TABLE} WHERE cat = 'a' AND bigIdx NOT IN (-5, 3)`, engine);
					assert.deepStrictEqual(
						[...res.deleted_hashes].sort((a, b) => a - b),
						[1, 3, 5]
					);
					const remaining = (await stored(['id', 'bigIdx'])).filter((r) => r.id < 10);
					assert.deepStrictEqual(remaining, [
						{ id: 2, bigIdx: -5n },
						{ id: 4, bigIdx: 3n },
						{ id: 6, bigIdx: null },
					]);
				});

				it('DELETE with a signed bound on another column keeps BigInt NOT IN on v2', async () => {
					const res = await sql(`DELETE FROM ${TABLE} WHERE cat = 'a' AND i > -6 AND big NOT IN (3, 10)`, engine);
					assert.deepStrictEqual(
						[...res.deleted_hashes].sort((a, b) => a - b),
						[2, 3]
					);
					const remaining = (await stored(['id', 'big'])).filter((r) => r.id < 10);
					assert.deepStrictEqual(remaining, [
						{ id: 1, big: -10n },
						{ id: 4, big: 3n },
						{ id: 5, big: 10n },
						{ id: 6, big: null },
					]);
				});

				it('UPDATE SET stores signed Int, Float, and BigInt values (and -0 as plain 0)', async () => {
					const res = await sql(
						`UPDATE ${TABLE} SET i = -42, iIdx = +7, f = -3.25, fIdx = -0, big = -99, bigIdx = +12 WHERE id = 3`,
						engine
					);
					assert.deepStrictEqual(res.update_hashes, [3]);
					const row = (await stored()).find((r) => r.id === 3);
					assert.strictEqual(row.i, -42);
					assert.strictEqual(row.iIdx, 7);
					assert.strictEqual(row.f, -3.25);
					assert.ok(Object.is(row.fIdx, 0), `expected +0, got ${row.fIdx}`);
					assert.strictEqual(row.big, -99n);
					assert.strictEqual(row.bigIdx, 12n);
				});

				it('UPDATE SET applies relative arithmetic with signed literals', async () => {
					const res = await sql(`UPDATE ${TABLE} SET i = i + -2, f = f + -0.5, big = big + -2 WHERE id = 3`, engine);
					assert.deepStrictEqual(res.update_hashes, [3]);
					const row = (await stored()).find((r) => r.id === 3);
					assert.strictEqual(row.i, -2);
					assert.strictEqual(row.f, -0.5);
					assert.strictEqual(row.big, -2n);
				});

				it('INSERT VALUES stores signed Int, Float, and BigInt values (and -0 as plain 0)', async () => {
					const res = await sql(
						`INSERT INTO ${TABLE} (id, cat, i, iIdx, f, fIdx, big, bigIdx, label) VALUES (20, 'ins', -7, +4, -2.5, -0, -12, +8, 'new')`,
						engine
					);
					assert.deepStrictEqual(res.inserted_hashes, [20]);
					const row = (await stored()).find((r) => r.id === 20);
					assert.strictEqual(row.i, -7);
					assert.strictEqual(row.iIdx, 4);
					assert.strictEqual(row.f, -2.5);
					assert.ok(Object.is(row.fIdx, 0), `expected +0, got ${row.fIdx}`);
					assert.strictEqual(row.big, -12n);
					assert.strictEqual(row.bigIdx, 8n);
					const queried = await sql(`SELECT id FROM ${TABLE} WHERE cat = 'ins' AND big = -12 AND f = -2.5`, engine);
					assert.deepStrictEqual(ids(queried), [20]);
				});
			});
		});
	}

	describe('-column still falls back to legacy under auto and is refused under new', () => {
		before(reseed);

		it('refuses -column under new and matches legacy under auto', async () => {
			const query = `SELECT id FROM ${TABLE} WHERE cat = 'a' AND -i = 5`;
			await assert.rejects(() => sql(query, 'new'), /unsupported query/);
			const legacyRows = await sql(query, 'legacy');
			const autoRows = await sql(query, 'auto');
			assert.deepStrictEqual(ids(autoRows), [2]);
			assert.deepStrictEqual(ids(autoRows), ids(legacyRows));
		});
	});

	describe('SELECT aliases in ORDER BY, HAVING, and GROUP BY', () => {
		before(async () => {
			await reseed();
			for await (const { id } of JoinTarget.search({ select: ['id'], allowFullScan: true }))
				await JoinTarget.delete(id);
			await JoinTarget.put({ id: 1, refId: 2, note: 'b' });
			await JoinTarget.put({ id: 2, refId: 4, note: 'a' });
			for await (const { id } of OpenTable.search({ select: ['id'], allowFullScan: true })) await OpenTable.delete(id);
			await OpenTable.put({ id: 1, grp: 'g1', extra: 'alpha', note: 'z', label: 'alpha' });
			await OpenTable.put({ id: 2, grp: 'g2', extra: 'omega', note: 'm', label: 'omega' });
			await OpenTable.put({ id: 3, grp: 'g1', extra: 'zeta', note: 'a', label: 'zeta' });
		});

		for (const [query, expected] of [
			[
				`SELECT id, i AS s FROM ${TABLE} WHERE cat = 'a' AND i IS NOT NULL ORDER BY s * -1 LIMIT 2`,
				[
					{ id: 5, s: 10 },
					{ id: 4, s: 3 },
				],
			],
			[
				`SELECT id, i * -1 AS neg FROM ${TABLE} WHERE cat = 'a' AND i IS NOT NULL ORDER BY neg LIMIT 2`,
				[
					{ id: 5, neg: -10 },
					{ id: 4, neg: -3 },
				],
			],
			[
				`SELECT id, i * -1 AS i FROM ${TABLE} WHERE cat = 'a' AND i IS NOT NULL ORDER BY i LIMIT 2`,
				[
					{ id: 5, i: -10 },
					{ id: 4, i: -3 },
				],
			],
			[`SELECT cat, COUNT(*) AS c FROM ${TABLE} WHERE cat = 'a' GROUP BY cat HAVING c > -1`, [{ cat: 'a', c: 6 }]],
			[`SELECT cat, COUNT(*) AS c FROM ${TABLE} WHERE cat = 'a' GROUP BY cat ORDER BY c DESC`, [{ cat: 'a', c: 6 }]],
			[
				`SELECT grp, MAX(extra) AS latest FROM test.SqlSignedLiteralOpen WHERE grp IN ('g1', 'g2') GROUP BY grp ORDER BY latest DESC`,
				[
					{ grp: 'g1', latest: 'zeta' },
					{ grp: 'g2', latest: 'omega' },
				],
			],
			[
				`SELECT UPPER(cat) AS cat, COUNT(*) AS n FROM ${TABLE} WHERE cat IN ('a', 'big') GROUP BY cat ORDER BY cat DESC`,
				[
					{ cat: 'BIG', n: 2 },
					{ cat: 'A', n: 6 },
				],
			],
			[
				`SELECT cat, MAX(i) AS i FROM ${TABLE} WHERE cat IN ('a', 'big') GROUP BY cat ORDER BY i * 1 LIMIT 1`,
				[{ cat: 'big', i: 2 }],
			],
			[
				`SELECT cat, MAX(i) AS i FROM ${TABLE} WHERE cat IN ('a', 'big') GROUP BY cat ORDER BY i * -1 DESC LIMIT 1`,
				[{ cat: 'big', i: 2 }],
			],
			[
				`SELECT grp, MAX(t.extra) AS extra FROM test.SqlSignedLiteralOpen AS t WHERE grp IN ('g1', 'g2') GROUP BY grp HAVING MAX(t.extra) > 'z'`,
				[{ grp: 'g1', extra: 'zeta' }],
			],
			[
				`SELECT t.id, t.note AS extra FROM test.SqlSignedLiteralOpen AS t WHERE t.grp = 'g1' ORDER BY t.extra ASC`,
				[
					{ id: 1, extra: 'z' },
					{ id: 3, extra: 'a' },
				],
			],
			[
				`SELECT UPPER(t.extra) AS extra, COUNT(*) AS n FROM test.SqlSignedLiteralOpen AS t WHERE t.grp = 'g1' GROUP BY t.extra ORDER BY extra ASC`,
				[
					{ extra: 'ALPHA', n: 1 },
					{ extra: 'ZETA', n: 1 },
				],
			],
			[
				`SELECT UPPER(extra) AS extra, COUNT(*) AS n FROM test.SqlSignedLiteralOpen WHERE grp = 'g1' GROUP BY extra ORDER BY extra ASC`,
				[
					{ extra: 'ALPHA', n: 1 },
					{ extra: 'ZETA', n: 1 },
				],
			],
			[
				`SELECT o.extra AS extra, COUNT(*) AS n FROM ${TABLE} AS a INNER JOIN test.SqlSignedLiteralOpen AS o ON a.id = o.id WHERE a.cat = 'a' GROUP BY o.extra HAVING extra > 'm' ORDER BY extra ASC`,
				[
					{ extra: 'omega', n: 1 },
					{ extra: 'zeta', n: 1 },
				],
			],
			[
				`SELECT o.label AS label, COUNT(*) AS n FROM ${TABLE} AS a INNER JOIN test.SqlSignedLiteralOpen AS o ON a.id = o.id WHERE a.cat = 'a' GROUP BY o.label HAVING label > 'm' ORDER BY label ASC`,
				[
					{ label: 'omega', n: 1 },
					{ label: 'zeta', n: 1 },
				],
			],
		]) {
			it(`resolves on v2 under both new and auto: ${query}`, async () => {
				assert.deepStrictEqual(await sql(query, 'new'), expected);
				assert.deepStrictEqual(await sql(query, 'auto'), expected);
			});
		}

		it('refuses GROUP BY on an undeclared SELECT alias under new and rejects under auto', async () => {
			const query = `SELECT i * -1 AS neg, COUNT(*) AS c FROM ${TABLE} WHERE cat = 'a' GROUP BY neg`;
			await assert.rejects(() => sql(query, 'new'), /unsupported query/);
			await assert.rejects(() => sql(query, 'auto'), /unknown column/i);
		});

		it('refuses HAVING without GROUP BY or projection aggregates in buildLogicalPlan', () => {
			assert.throws(
				() =>
					buildLogicalPlan({
						kind: 'select',
						distinct: false,
						projections: [{ expr: { kind: 'column', name: 'id' } }],
						from: { database: 'test', table: 'SqlSignedLiteral' },
						joins: [],
						having: {
							kind: 'binop',
							op: '>',
							left: { kind: 'aggCall', name: 'min', arg: { kind: 'column', name: 'i' } },
							right: { kind: 'literal', value: -5, sqlType: 'number' },
						},
					}),
				EngineUnsupportedError
			);
		});

		it('keeps identity aliases, aggregate arguments, qualified real columns, and joined identity aliases on v2', async () => {
			const identity = await sql(`SELECT id, i AS i FROM ${TABLE} WHERE cat = 'a' AND i > -6 ORDER BY i ASC`, 'new');
			assert.deepStrictEqual(
				identity.map((r) => r.id),
				[2, 3, 4, 5]
			);
			const qualified = await sql(
				`SELECT t.id, t.label AS i FROM ${TABLE} AS t WHERE t.cat = 'a' AND t.i > -6 ORDER BY t.i ASC`,
				'new'
			);
			assert.deepStrictEqual(
				qualified.map((r) => r.id),
				[2, 3, 4, 5]
			);
			const maxLabel = await sql(
				`SELECT cat, MAX(label) AS label FROM ${TABLE} WHERE cat = 'a' GROUP BY cat HAVING MAX(label) > 'a'`,
				'new'
			);
			assert.deepStrictEqual(maxLabel, [{ cat: 'a', label: 'seed' }]);
			const sumInt = await sql(
				`SELECT cat, SUM(i) AS i FROM ${TABLE} WHERE cat = 'a' GROUP BY cat HAVING SUM(i) > -5 ORDER BY SUM(i)`,
				'new'
			);
			assert.deepStrictEqual(sumInt, [{ cat: 'a', i: -2 }]);
			const joined = await sql(
				`SELECT a.id, a.i AS i, b.note AS note FROM ${TABLE} AS a INNER JOIN test.SqlSignedLiteralJoin AS b ON a.id = b.refId WHERE a.cat = 'a' ORDER BY note ASC`,
				'new'
			);
			assert.deepStrictEqual(joined, [
				{ id: 4, i: 3, note: 'a' },
				{ id: 2, i: -5, note: 'b' },
			]);
		});
	});
});
