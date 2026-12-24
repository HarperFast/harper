require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor');
const { table } = require('#src/resources/databases');
const { transaction } = require('#src/resources/transaction');
const { conditionDrivesIndex, scansInAttributeOrder } = require('#src/resources/search');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { evaluateSQL } = require('#src/sqlTranslator/index');
const { runWithOperationAuthorizationBypass } = require('#src/server/serverHelpers/operationAuthorizationState');
const configUtils = require('#src/config/configUtils');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');

const SHAPES = {
	null: null,
	absent: undefined,
	emptyArray: [],
	nullArray: [null],
	emptyObject: {},
	objectArray: [{}],
	object: { a: 1 },
	nullKeyedObject: { 0: null, 1: 'a' },
	textKeyedObject: { 0: 'x' },
	text: 'x',
	otherText: 'y',
	number: 5,
	flag: true,
	textArray: ['x', 'y'],
	oneTextArray: ['x'],
};
const NULLS = ['absent', 'null'];
const NOT_NULL = Object.keys(SHAPES)
	.filter((id) => !NULLS.includes(id))
	.sort();
const SEARCH_SHAPES = SHAPES;
const SEARCH_NOT_NULL = Object.keys(SEARCH_SHAPES)
	.filter((id) => !NULLS.includes(id) && id !== 'emptyArray' && id !== 'nullArray')
	.sort();
const TAGS = { null: null, absent: undefined, emptyArray: [], one: ['x'], two: ['x', 'y'], other: ['z'] };
const TAGGED = ['emptyArray', 'one', 'other', 'two'];

const IDS = { null: null, absent: undefined, one: 'a', two: ['a', 'b'] };

const without = (ids, ...dropped) => ids.filter((id) => !dropped.includes(id));
// [predicate, the rows it selects, rows legacy selects besides, rows only v2 selects]: to legacy's NOT IN an array is
// never one of the values, and a quoted 'true' is the boolean; v2 reads an IN item as written, as its residual does
const MIXED_CASES = [
	[`val != 'x'`, without(NOT_NULL, 'text', 'oneTextArray'), []],
	[`val <> 'x'`, without(NOT_NULL, 'text', 'oneTextArray'), []],
	[`'x' != val`, without(NOT_NULL, 'text', 'oneTextArray'), []],
	[`val NOT IN ('x', 'y')`, without(NOT_NULL, 'text', 'otherText', 'oneTextArray'), ['oneTextArray']],
	[`val NOT IN ('x')`, without(NOT_NULL, 'text', 'oneTextArray'), ['oneTextArray']],
	[`val != 'true'`, without(NOT_NULL, 'flag'), []],
	[`val NOT IN ('true', 'x')`, without(NOT_NULL, 'text', 'oneTextArray'), ['oneTextArray'], ['flag']],
	[`val != 5`, without(NOT_NULL, 'number'), []],
];
const LIST_CASES = [
	[`val != 'x'`, ['emptyArray', 'other', 'two'], []],
	[`val NOT IN ('x', 'y')`, ['emptyArray', 'other', 'two'], ['one']],
	[`val NOT IN ('x')`, ['emptyArray', 'other', 'two'], ['one']],
];
const SCALAR_CASES = [
	[`val != 'x'`, ['otherText', 'third'], []],
	[`val <> 'x'`, ['otherText', 'third'], []],
	[`val NOT IN ('x', 'y')`, ['third'], []],
	[`val NOT IN ('x')`, ['otherText', 'third'], []],
];

const sorted = (ids) => [...ids].sort();

const SCALAR_DB = 'sqlNonScalarNullScalar';

describe('SQL null and negation predicates on an indexed column that can hold arrays and objects', function () {
	this.timeout(60000);

	let originalEngine;
	const tables = {};

	before(() => {
		originalEngine = process.env.HARPER_SQL_ENGINE;
		setupTestDBPath();
		setMainIsWorker(true);
		tables.any = table({
			table: 'SqlNonScalarAny',
			database: 'test',
			schemaDefined: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'String' },
				{ name: 'grp', type: 'String', indexed: true },
				{ name: 'val', type: 'Any', indexed: true },
				{ name: 'note', type: 'String' },
			],
		});
		tables.untyped = table({
			table: 'SqlNonScalarUntyped',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'grp', indexed: true },
				{ name: 'val', indexed: true },
				{ name: 'note' },
			],
		});
		tables.list = table({
			table: 'SqlNonScalarList',
			database: 'test',
			schemaDefined: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'String' },
				{ name: 'grp', type: 'String', indexed: true },
				{ name: 'val', type: 'array', elements: { type: 'String' }, indexed: true },
				{ name: 'note', type: 'String' },
			],
		});
		tables.scalar = table({
			table: 'SqlNonScalarControl',
			database: 'test',
			schemaDefined: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'String' },
				{ name: 'grp', type: 'String', indexed: true },
				{ name: 'val', type: 'String', indexed: true },
				{ name: 'note', type: 'String' },
			],
		});
	});

	before(() => {
		tables.id = table({
			table: 'SqlNonScalarId',
			database: 'test',
			schemaDefined: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'String' },
				{ name: 'grp', type: 'String', indexed: true },
				{ name: 'val', type: 'ID', indexed: true },
				{ name: 'note', type: 'String' },
				{ name: 'hits', type: 'Int' },
			],
		});
	});

	after(() => {
		if (originalEngine === undefined) delete process.env.HARPER_SQL_ENGINE;
		else process.env.HARPER_SQL_ENGINE = originalEngine;
	});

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

	async function seed(Table, shapes) {
		for (const id of Object.keys(shapes)) {
			await Table.delete(id);
			const record = { id, grp: 'g', note: 'kept' };
			if (shapes[id] !== undefined) record.val = shapes[id];
			await Table.put(record);
		}
	}

	async function selected(Table, where, engine) {
		const rows = await sql(`SELECT id FROM ${Table.databaseName}.${Table.tableName} WHERE ${where}`, engine);
		return sorted(rows.map((row) => row.id));
	}

	async function stored(Table, shapes) {
		const state = {};
		for (const id of Object.keys(shapes)) state[id] = (await Table.get(id))?.note ?? null;
		return state;
	}

	async function searched(Table, conditions) {
		const ids = [];
		for await (const record of Table.search({ conditions, select: ['id'] })) ids.push(record.id);
		return sorted(ids);
	}

	const COLUMNS = [
		{
			name: 'an Any column',
			key: 'any',
			shapes: SHAPES,
			notNull: NOT_NULL,
			cases: MIXED_CASES,
		},
		{
			name: 'an untyped column',
			key: 'untyped',
			shapes: SHAPES,
			notNull: NOT_NULL,
			cases: MIXED_CASES,
		},
		{
			name: 'a [String] column',
			key: 'list',
			shapes: TAGS,
			notNull: TAGGED,
			cases: LIST_CASES,
		},
		{
			name: 'a String column (control)',
			key: 'scalar',
			shapes: { null: null, absent: undefined, text: 'x', otherText: 'y', third: 'z' },
			notNull: ['otherText', 'text', 'third'],
			cases: SCALAR_CASES,
		},
	];

	for (const column of COLUMNS) {
		describe(column.name, () => {
			let Table;
			beforeEach(async () => {
				Table = tables[column.key];
				await seed(Table, column.shapes);
			});

			for (const engine of ['new', 'auto']) {
				describe(`sql.engine ${engine}`, () => {
					it('IS NULL selects only null and absent values', async () => {
						assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NULL`, engine), NULLS);
						assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NULL`, 'legacy'), NULLS);
					});

					it('IS NOT NULL selects every other value', async () => {
						assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NOT NULL`, engine), column.notNull);
						assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NOT NULL`, 'legacy'), column.notNull);
					});

					for (const [predicate, expected, legacyOnly, newOnly = []] of column.cases) {
						it(`${predicate} selects every non-null row that differs`, async () => {
							const where = `grp = 'g' AND ${predicate}`;
							assert.deepStrictEqual(await selected(Table, where, engine), expected);
							assert.deepStrictEqual(
								await selected(Table, where, 'legacy'),
								sorted([...without(expected, ...newOnly), ...legacyOnly])
							);
						});

						it(`val IS NULL OR ${predicate} adds the null rows`, async () => {
							const where = `grp = 'g' AND (val IS NULL OR ${predicate})`;
							assert.deepStrictEqual(await selected(Table, where, engine), sorted([...NULLS, ...expected]));
						});
					}

					it('runs IS NOT NULL, != and NOT IN with no other condition', async () => {
						assert.deepStrictEqual(await selected(Table, 'val IS NOT NULL', engine), column.notNull);
						for (const [predicate, expected] of column.cases)
							assert.deepStrictEqual(await selected(Table, predicate, engine), expected, predicate);
						await sql(`DELETE FROM test.${Table.tableName} WHERE val NOT IN ('x')`, engine);
						const state = await stored(Table, column.shapes);
						const deleted = column.cases.find(([predicate]) => predicate === `val NOT IN ('x')`)[1];
						for (const id of Object.keys(column.shapes))
							assert.strictEqual(state[id], deleted.includes(id) ? null : 'kept', id);
					});

					it('val IS NULL OR val = x keeps matching an element', async () => {
						const where = `grp = 'g' AND (val IS NULL OR val = 'x')`;
						const equal = Object.keys(column.shapes).filter((id) => {
							const value = column.shapes[id];
							return value === 'x' || (Array.isArray(value) && value.includes('x'));
						});
						assert.deepStrictEqual(await selected(Table, where, engine), sorted([...NULLS, ...equal]));
						assert.deepStrictEqual(
							await selected(Table, `grp = 'g' AND val = 'x'`, engine),
							sorted(equal),
							'the equality alone'
						);
					});

					it('a DELETE by != leaves the rows whose every element is the value', async () => {
						await sql(`DELETE FROM test.${Table.tableName} WHERE grp = 'g' AND val != 'x'`, engine);
						const state = await stored(Table, column.shapes);
						const deleted = column.cases[0][1];
						for (const id of Object.keys(column.shapes))
							assert.strictEqual(state[id], deleted.includes(id) ? null : 'kept', id);
					});

					it('UPDATE ... WHERE val IS NULL writes only null and absent rows', async () => {
						await sql(`UPDATE test.${Table.tableName} SET note = 'hit' WHERE grp = 'g' AND val IS NULL`, engine);
						const state = await stored(Table, column.shapes);
						for (const id of Object.keys(column.shapes))
							assert.strictEqual(state[id], NULLS.includes(id) ? 'hit' : 'kept', id);
					});

					it('DELETE ... WHERE val IS NULL deletes only null and absent rows', async () => {
						await sql(`DELETE FROM test.${Table.tableName} WHERE grp = 'g' AND val IS NULL`, engine);
						const state = await stored(Table, column.shapes);
						for (const id of Object.keys(column.shapes))
							assert.strictEqual(state[id], NULLS.includes(id) ? null : 'kept', id);
					});

					it('DELETE ... WHERE val IS NOT NULL deletes every other row', async () => {
						await sql(`DELETE FROM test.${Table.tableName} WHERE grp = 'g' AND val IS NOT NULL`, engine);
						const state = await stored(Table, column.shapes);
						for (const id of Object.keys(column.shapes))
							assert.strictEqual(state[id], NULLS.includes(id) ? 'kept' : null, id);
					});
				});
			}
		});
	}

	describe('a secondary ID column holding several ids', () => {
		for (const engine of ['new', 'auto']) {
			it(`is updated once by IS NOT NULL on sql.engine ${engine}`, async () => {
				const Table = tables.id;
				await seed(Table, IDS);
				for (const id of Object.keys(IDS)) await Table.patch(id, { hits: 0 });
				assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NOT NULL`, engine), ['one', 'two']);
				await sql(`UPDATE test.${Table.tableName} SET hits = hits + 1 WHERE grp = 'g' AND val IS NOT NULL`, engine);
				const counts = {};
				for (const id of Object.keys(IDS)) counts[id] = (await Table.get(id)).hits;
				assert.deepStrictEqual(counts, { null: 0, absent: 0, one: 1, two: 1 });
				assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NULL`, engine), NULLS);
				assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val != 'a'`, engine), ['two']);
			});
		}
	});

	describe('with sql.allowFullScan on', () => {
		let allowFullScan;
		before(() => {
			allowFullScan = configUtils.getConfigValue(CONFIG_PARAMS.SQL_ALLOWFULLSCAN);
			configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, true);
		});
		after(() => configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, allowFullScan));

		it('runs a lone IS NOT NULL, also under an ORDER BY on an indexed column', async () => {
			const Table = tables.any;
			await seed(Table, SHAPES);
			assert.deepStrictEqual(await selected(Table, 'val IS NOT NULL', 'new'), NOT_NULL);
			const ordered = await sql(`SELECT id FROM test.${Table.tableName} WHERE val IS NOT NULL ORDER BY grp, id`, 'new');
			assert.deepStrictEqual(
				ordered.map((row) => row.id),
				NOT_NULL
			);
			assert.deepStrictEqual(
				sorted(
					(await sql(`SELECT id FROM test.${Table.tableName} WHERE val IS NOT NULL ORDER BY grp`, 'new')).map(
						(row) => row.id
					)
				),
				NOT_NULL
			);
			assert.deepStrictEqual(
				sorted(
					(await sql(`SELECT id FROM test.${Table.tableName} WHERE val IS NOT NULL ORDER BY val`, 'new')).map(
						(row) => row.id
					)
				),
				NOT_NULL
			);
			const driven = await sql(
				`SELECT id FROM test.${Table.tableName} WHERE grp = 'g' AND val IS NOT NULL ORDER BY val`,
				'new'
			);
			assert.deepStrictEqual(sorted(driven.map((row) => row.id)), NOT_NULL);
			await Table.put({ id: 'unprintable', grp: 'g', val: { toString: null }, note: 'kept' });
			const withUnprintable = await sql(
				`SELECT id FROM test.${Table.tableName} WHERE val IS NOT NULL ORDER BY val`,
				'new'
			);
			assert.strictEqual(withUnprintable.length, NOT_NULL.length + 1);
			await Table.delete('unprintable');
			const scalar = tables.scalar;
			await seed(scalar, { null: null, absent: undefined, text: 'x', otherText: 'y' });
			assert.deepStrictEqual(
				(await sql(`SELECT id FROM test.${scalar.tableName} WHERE val IS NOT NULL ORDER BY val`, 'new')).map(
					(row) => row.id
				),
				['text', 'otherText']
			);
		});
	});

	describe('an indexed column redeclared Any -> String over mixed rows', () => {
		const TABLE_NAME = 'SqlRedeclaredScalarString';

		async function seedRedeclared() {
			const asAny = table({
				table: TABLE_NAME,
				database: SCALAR_DB,
				schemaDefined: true,
				attributes: [
					{ name: 'id', isPrimaryKey: true, type: 'String' },
					{ name: 'grp', type: 'String', indexed: true },
					{ name: 'val', type: 'Any', indexed: true },
					{ name: 'note', type: 'String' },
					{ name: 'hits', type: 'Int' },
				],
			});
			await waitFor(() => !asAny.indices.val?.isIndexing, 10000);
			for (const id of Object.keys(SHAPES)) {
				await asAny.delete(id);
				const record = { id, grp: 'g', note: 'kept', hits: 0 };
				if (SHAPES[id] !== undefined) record.val = SHAPES[id];
				await asAny.put(record);
			}
			const asString = table({
				table: TABLE_NAME,
				database: SCALAR_DB,
				schemaDefined: true,
				attributes: [
					{ name: 'id', isPrimaryKey: true, type: 'String' },
					{ name: 'grp', type: 'String', indexed: true },
					{ name: 'val', type: 'String', indexed: true },
					{ name: 'note', type: 'String' },
					{ name: 'hits', type: 'Int' },
				],
			});
			await waitFor(() => !asString.indices.val?.isIndexing, 10000);
			assert.strictEqual(asString.attributes.find((a) => a.name === 'val')?.type, 'String');
			assert.deepStrictEqual((await asString.get('emptyArray'))?.val, []);
			assert.deepStrictEqual((await asString.get('nullArray'))?.val, [null]);
			assert.deepStrictEqual((await asString.get('emptyObject'))?.val, {});
			assert.deepStrictEqual((await asString.get('objectArray'))?.val, [{}]);
			assert.deepStrictEqual((await asString.get('textArray'))?.val, ['x', 'y']);
			return asString;
		}

		for (const engine of ['new', 'auto']) {
			describe(`sql.engine ${engine}`, () => {
				it('SELECT separates null from non-null rows and returns each non-null row once, matching legacy', async () => {
					const Table = await seedRedeclared();
					assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NULL`, engine), NULLS);
					assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NULL`, 'legacy'), NULLS);
					assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NOT NULL`, engine), NOT_NULL);
					assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NOT NULL`, 'legacy'), NOT_NULL);
					assert.deepStrictEqual(await selected(Table, `val IS NOT NULL`, engine), NOT_NULL);
					assert.deepStrictEqual(await selected(Table, `val IS NOT NULL`, 'legacy'), NOT_NULL);
					assert.deepStrictEqual(
						sorted(
							(
								await sql(`SELECT id FROM ${SCALAR_DB}.${Table.tableName} WHERE val IS NOT NULL ORDER BY val`, engine)
							).map((row) => row.id)
						),
						NOT_NULL
					);
					for (const [predicate, expected, legacyOnly, newOnly = []] of MIXED_CASES) {
						const legacyExpected = sorted([...without(expected, ...newOnly), ...legacyOnly]);
						assert.deepStrictEqual(await selected(Table, `grp = 'g' AND ${predicate}`, engine), expected, predicate);
						assert.deepStrictEqual(
							await selected(Table, `grp = 'g' AND ${predicate}`, 'legacy'),
							legacyExpected,
							`legacy filtered ${predicate}`
						);
						assert.deepStrictEqual(await selected(Table, predicate, engine), expected, `lone ${predicate}`);
						assert.deepStrictEqual(
							await selected(Table, predicate, 'legacy'),
							legacyExpected,
							`legacy lone ${predicate}`
						);
					}
				});

				it('UPDATE and DELETE with IS NULL touch only null and absent rows; IS NOT NULL updates each non-null row once', async () => {
					const Table = await seedRedeclared();
					await sql(`UPDATE ${SCALAR_DB}.${Table.tableName} SET note = 'hit' WHERE grp = 'g' AND val IS NULL`, engine);
					const afterUpdateNull = await stored(Table, SHAPES);
					for (const id of Object.keys(SHAPES))
						assert.strictEqual(afterUpdateNull[id], NULLS.includes(id) ? 'hit' : 'kept', `UPDATE IS NULL ${id}`);

					await sql(`UPDATE ${SCALAR_DB}.${Table.tableName} SET hits = hits + 1 WHERE val IS NOT NULL`, engine);
					for (const id of Object.keys(SHAPES))
						assert.strictEqual((await Table.get(id)).hits, NULLS.includes(id) ? 0 : 1, `UPDATE IS NOT NULL ${id}`);

					await sql(`DELETE FROM ${SCALAR_DB}.${Table.tableName} WHERE grp = 'g' AND val IS NULL`, engine);
					const afterDeleteNull = await stored(Table, SHAPES);
					for (const id of Object.keys(SHAPES))
						assert.strictEqual(afterDeleteNull[id], NULLS.includes(id) ? null : 'kept', `DELETE IS NULL ${id}`);
				});

				it('DELETE with != leaves null, absent and exact-value rows alone', async () => {
					const Table = await seedRedeclared();
					await sql(`DELETE FROM ${SCALAR_DB}.${Table.tableName} WHERE grp = 'g' AND val != 'x'`, engine);
					const state = await stored(Table, SHAPES);
					const deleted = MIXED_CASES[0][1];
					for (const id of Object.keys(SHAPES)) assert.strictEqual(state[id], deleted.includes(id) ? null : 'kept', id);
				});
			});
		}
	});

	describe('a sourcedFrom cache table with String @indexed holding mixed rows', () => {
		let Table;

		before(() => {
			Table = table({
				table: 'SqlSourcedScalarCache',
				database: SCALAR_DB,
				schemaDefined: true,
				attributes: [
					{ name: 'id', isPrimaryKey: true, type: 'String' },
					{ name: 'grp', type: 'String', indexed: true },
					{ name: 'val', type: 'String', indexed: true },
					{ name: 'note', type: 'String' },
					{ name: 'hits', type: 'Int' },
				],
			});
			Table.sourcedFrom({
				get(id) {
					const record = { id, grp: 'g', note: 'kept', hits: 0 };
					if (SHAPES[id] !== undefined) record.val = SHAPES[id];
					return record;
				},
			});
		});

		async function fillCache() {
			for (const id of Object.keys(SHAPES)) {
				await Table.delete(id);
				await Table.get(id);
			}
			// sourcedFrom cache writes can commit after get() returns on LMDB
			await waitFor(
				() =>
					Object.keys(SHAPES).every((id) => Table.primaryStore.getSync(id)?.note === 'kept') &&
					Table.indices.grp.getValuesCount('g') === Object.keys(SHAPES).length,
				10000
			);
			assert.strictEqual(Table.attributes.find((a) => a.name === 'val')?.type, 'String');
			assert.deepStrictEqual((await Table.get('emptyArray'))?.val, []);
			assert.deepStrictEqual((await Table.get('nullArray'))?.val, [null]);
			assert.deepStrictEqual((await Table.get('emptyObject'))?.val, {});
			assert.deepStrictEqual((await Table.get('objectArray'))?.val, [{}]);
			assert.deepStrictEqual((await Table.get('textArray'))?.val, ['x', 'y']);
		}

		for (const engine of ['new', 'auto']) {
			describe(`sql.engine ${engine}`, () => {
				it('SELECT separates null from non-null rows and returns each non-null row once, matching legacy', async () => {
					await fillCache();
					assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NULL`, engine), NULLS);
					assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NULL`, 'legacy'), NULLS);
					assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NOT NULL`, engine), NOT_NULL);
					assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NOT NULL`, 'legacy'), NOT_NULL);
					assert.deepStrictEqual(await selected(Table, `val IS NOT NULL`, engine), NOT_NULL);
					assert.deepStrictEqual(await selected(Table, `val IS NOT NULL`, 'legacy'), NOT_NULL);
					assert.deepStrictEqual(
						sorted(
							(
								await sql(`SELECT id FROM ${SCALAR_DB}.${Table.tableName} WHERE val IS NOT NULL ORDER BY val`, engine)
							).map((row) => row.id)
						),
						NOT_NULL
					);
					for (const [predicate, expected, legacyOnly, newOnly = []] of MIXED_CASES) {
						const legacyExpected = sorted([...without(expected, ...newOnly), ...legacyOnly]);
						assert.deepStrictEqual(await selected(Table, `grp = 'g' AND ${predicate}`, engine), expected, predicate);
						assert.deepStrictEqual(
							await selected(Table, `grp = 'g' AND ${predicate}`, 'legacy'),
							legacyExpected,
							`legacy filtered ${predicate}`
						);
						assert.deepStrictEqual(await selected(Table, predicate, engine), expected, `lone ${predicate}`);
						assert.deepStrictEqual(
							await selected(Table, predicate, 'legacy'),
							legacyExpected,
							`legacy lone ${predicate}`
						);
					}
				});

				it('UPDATE and DELETE with IS NULL touch only null and absent rows; IS NOT NULL updates each non-null row once', async () => {
					await fillCache();
					await sql(`UPDATE ${SCALAR_DB}.${Table.tableName} SET note = 'hit' WHERE grp = 'g' AND val IS NULL`, engine);
					for (const id of Object.keys(SHAPES)) {
						const row = Table.primaryStore.getSync(id);
						assert.strictEqual(row?.note ?? null, NULLS.includes(id) ? 'hit' : 'kept', `UPDATE IS NULL ${id}`);
					}

					await sql(`UPDATE ${SCALAR_DB}.${Table.tableName} SET hits = hits + 1 WHERE val IS NOT NULL`, engine);
					for (const id of Object.keys(SHAPES)) {
						const row = Table.primaryStore.getSync(id);
						assert.strictEqual(row?.hits, NULLS.includes(id) ? 0 : 1, `UPDATE IS NOT NULL ${id}`);
					}

					await sql(`DELETE FROM ${SCALAR_DB}.${Table.tableName} WHERE grp = 'g' AND val IS NULL`, engine);
					for (const id of Object.keys(SHAPES)) {
						const row = Table.primaryStore.getSync(id);
						assert.strictEqual(row?.note ?? null, NULLS.includes(id) ? null : 'kept', `DELETE IS NULL ${id}`);
					}
				});

				it('DELETE with != leaves null, absent and exact-value rows alone', async () => {
					await fillCache();
					await sql(`DELETE FROM ${SCALAR_DB}.${Table.tableName} WHERE grp = 'g' AND val != 'x'`, engine);
					const deleted = MIXED_CASES[0][1];
					for (const id of Object.keys(SHAPES)) {
						const row = Table.primaryStore.getSync(id);
						assert.strictEqual(row?.note ?? null, deleted.includes(id) ? null : 'kept', id);
					}
				});
			});
		}
	});

	describe('other scalar-declared columns (Date, Int, Boolean, BigInt)', () => {
		const d1 = new Date('2025-01-01T00:00:00.000Z');
		const d2 = new Date('2025-06-01T00:00:00.000Z');
		let Table;

		before(async () => {
			Table = table({
				table: 'SqlScalarControls',
				database: SCALAR_DB,
				schemaDefined: true,
				attributes: [
					{ name: 'id', isPrimaryKey: true, type: 'String' },
					{ name: 'grp', type: 'String', indexed: true },
					{ name: 'dateVal', type: 'Date', indexed: true },
					{ name: 'intVal', type: 'Int', indexed: true },
					{ name: 'boolVal', type: 'Boolean', indexed: true },
					{ name: 'bigVal', type: 'BigInt', indexed: true },
				],
			});
			const rows = [
				{ id: 'null', grp: 'g', dateVal: null, intVal: null, boolVal: null, bigVal: null },
				{ id: 'absent', grp: 'g' },
				{ id: 'first', grp: 'g', dateVal: d1, intVal: 1, boolVal: true, bigVal: 10n },
				{ id: 'second', grp: 'g', dateVal: d2, intVal: 2, boolVal: false, bigVal: 9007199254740993n },
			];
			for (const row of rows) await Table.put(row);
		});

		const SCALAR_CONTROLS = [
			{ type: 'Date', col: 'dateVal', neSql: `dateVal != '2025-01-01T00:00:00.000Z'`, order: ['first', 'second'] },
			{ type: 'Int', col: 'intVal', neSql: `intVal != 1`, order: ['first', 'second'] },
			{ type: 'Boolean', col: 'boolVal', neSql: `boolVal != true`, order: ['second', 'first'] },
			{ type: 'BigInt', col: 'bigVal', neSql: `bigVal != 10`, order: ['first', 'second'] },
		];

		for (const { type, col, order } of SCALAR_CONTROLS) {
			it(`${type}: ORDER BY follows the column's own order when IS NOT NULL is the only condition`, async () => {
				for (const engine of ['new', 'auto']) {
					for (const [direction, expected] of [
						['ASC', order],
						['DESC', [...order].reverse()],
					]) {
						const rows = await sql(
							`SELECT id FROM ${SCALAR_DB}.${Table.tableName} WHERE ${col} IS NOT NULL ORDER BY ${col} ${direction}`,
							engine
						);
						assert.deepStrictEqual(
							rows.map((r) => r.id),
							expected,
							`${engine} ${direction}`
						);
					}
				}
			});
		}

		for (const { type, col, neSql } of SCALAR_CONTROLS) {
			it(`${type}: IS NULL, IS NOT NULL and != separate null and match values correctly`, async () => {
				for (const engine of ['new', 'auto']) {
					assert.deepStrictEqual(
						await selected(Table, `grp = 'g' AND ${col} IS NULL`, engine),
						NULLS,
						`${type} ${engine}`
					);
					assert.deepStrictEqual(
						await selected(Table, `grp = 'g' AND ${col} IS NOT NULL`, engine),
						['first', 'second'],
						`${type} ${engine}`
					);
					assert.deepStrictEqual(
						await selected(Table, `${col} IS NOT NULL`, engine),
						['first', 'second'],
						`${type} lone ${engine}`
					);
					assert.deepStrictEqual(await selected(Table, `grp = 'g' AND ${neSql}`, engine), ['second'], `${type} ne`);
					assert.deepStrictEqual(await selected(Table, neSql, engine), ['second'], `${type} lone ne`);
				}
			});
		}
	});

	describe('scalar lone IS NOT NULL ORDER BY sorts in memory (sql.maxSortRows)', () => {
		it('enforces sql.maxSortRows on new and falls back to legacy on auto', async () => {
			const Table = table({
				table: 'SqlScalarMaxSortRows',
				database: SCALAR_DB,
				schemaDefined: true,
				attributes: [
					{ name: 'id', isPrimaryKey: true, type: 'String' },
					{ name: 'grp', type: 'String', indexed: true },
					{ name: 'val', type: 'String', indexed: true },
					{ name: 'note', type: 'String' },
				],
			});
			await seed(Table, { null: null, absent: undefined, a: 'a', b: 'b', c: 'c' });
			const originalMaxSortRows = configUtils.getConfigValue(CONFIG_PARAMS.SQL_MAXSORTROWS);
			configUtils.updateConfigObject(CONFIG_PARAMS.SQL_MAXSORTROWS, 2);
			try {
				await assert.rejects(
					sql(`SELECT id FROM ${SCALAR_DB}.${Table.tableName} WHERE val IS NOT NULL ORDER BY val LIMIT 1`, 'new'),
					/exceeded maxSortRows/
				);
				// another condition leads, so Table.search sorts the rows and the cap does not apply
				const combinedRows = await sql(
					`SELECT id FROM ${SCALAR_DB}.${Table.tableName} WHERE grp = 'g' AND val IS NOT NULL ORDER BY val LIMIT 1`,
					'new'
				);
				assert.deepStrictEqual(
					combinedRows.map((r) => r.id),
					['a']
				);
				const fallbackRows = await sql(
					`SELECT id FROM ${SCALAR_DB}.${Table.tableName} WHERE val IS NOT NULL ORDER BY val LIMIT 1`,
					'auto'
				);
				assert.deepStrictEqual(
					fallbackRows.map((r) => r.id),
					['a']
				);
				const Polluted = table({
					table: 'SqlScalarMaxSortRowsPolluted',
					database: SCALAR_DB,
					schemaDefined: true,
					attributes: [
						{ name: 'id', isPrimaryKey: true, type: 'String' },
						{ name: 'val', type: 'Any', indexed: true },
					],
				});
				await waitFor(() => !Polluted.indices.val?.isIndexing, 10000);
				for (const [id, val] of Object.entries({ a: 'y', b: [], c: ['x'], d: 'z' })) await Polluted.put({ id, val });
				const PollutedString = table({
					table: 'SqlScalarMaxSortRowsPolluted',
					database: SCALAR_DB,
					schemaDefined: true,
					attributes: [
						{ name: 'id', isPrimaryKey: true, type: 'String' },
						{ name: 'val', type: 'String', indexed: true },
					],
				});
				await waitFor(() => !PollutedString.indices.val?.isIndexing, 10000);
				await assert.rejects(
					sql(`SELECT id FROM ${SCALAR_DB}.${PollutedString.tableName} WHERE val NOT IN ('x') ORDER BY val`, 'new'),
					/exceeded maxSortRows/
				);
				const fallbackNotIn = await sql(
					`SELECT id FROM ${SCALAR_DB}.${PollutedString.tableName} WHERE val NOT IN ('x') ORDER BY val`,
					'auto'
				);
				assert.deepStrictEqual(sorted(fallbackNotIn.map((r) => r.id)), ['a', 'b', 'c', 'd']);
			} finally {
				configUtils.updateConfigObject(CONFIG_PARAMS.SQL_MAXSORTROWS, originalMaxSortRows);
			}
		});
	});

	describe('an indexed scalar @computed column with an invalidated stub', () => {
		it('answers lone IS NOT NULL from the preserved index without evaluating resolvers over stubs', async () => {
			// a full scan would throw: the stub omits `name`, and this resolver only expects null
			const Strict = table({
				table: 'SqlComputedScalarStrict',
				database: SCALAR_DB,
				schemaDefined: true,
				attributes: [
					{ name: 'id', isPrimaryKey: true, type: 'String' },
					{ name: 'name', type: 'String' },
					{ name: 'upper', type: 'String', indexed: true, computed: true },
				],
				audit: true,
			});
			Strict.setComputedAttribute('upper', (record) => (record.name === null ? null : record.name.toUpperCase()));
			await Strict.put('nullStub', { id: 'nullStub', name: null });
			await Strict.put('live', { id: 'live', name: 'active' });
			const strictCtx = {};
			await transaction(strictCtx, async () => {
				const resource = await Strict.getResource('nullStub', strictCtx, { ensureLoaded: false });
				resource._writeInvalidate('nullStub');
			});

			// a full scan would drop the row: this resolver reads the omitted `name` as null
			const Tolerant = table({
				table: 'SqlComputedScalarTolerant',
				database: SCALAR_DB,
				schemaDefined: true,
				attributes: [
					{ name: 'id', isPrimaryKey: true, type: 'String' },
					{ name: 'name', type: 'String' },
					{ name: 'upper', type: 'String', indexed: true, computed: true },
				],
				audit: true,
			});
			Tolerant.setComputedAttribute('upper', (record) => (record.name != null ? record.name.toUpperCase() : null));
			await Tolerant.put('stubbed', { id: 'stubbed', name: 'original' });
			await Tolerant.put('live', { id: 'live', name: 'active' });
			const tolerantCtx = {};
			await transaction(tolerantCtx, async () => {
				const resource = await Tolerant.getResource('stubbed', tolerantCtx, { ensureLoaded: false });
				resource._writeInvalidate('stubbed');
			});

			for (const engine of ['new', 'auto']) {
				assert.deepStrictEqual(
					sorted(
						(await sql(`SELECT id FROM ${SCALAR_DB}.${Strict.tableName} WHERE upper IS NOT NULL`, engine)).map(
							(r) => r.id
						)
					),
					['live'],
					`strict resolver on ${engine}`
				);
				assert.deepStrictEqual(
					sorted(
						(await sql(`SELECT id FROM ${SCALAR_DB}.${Tolerant.tableName} WHERE upper IS NOT NULL`, engine)).map(
							(r) => r.id
						)
					),
					['live', 'stubbed'],
					`tolerant resolver on ${engine}`
				);
			}
		});
	});

	describe('a Bytes column', () => {
		for (const engine of ['new', 'auto']) {
			it(`separates null from a value on sql.engine ${engine}`, async () => {
				const Table = table({
					table: 'SqlNonScalarBytes',
					database: 'test',
					schemaDefined: true,
					attributes: [
						{ name: 'id', isPrimaryKey: true, type: 'String' },
						{ name: 'grp', type: 'String', indexed: true },
						{ name: 'val', type: 'Bytes', indexed: true },
						{ name: 'note', type: 'String' },
					],
				});
				await seed(Table, { null: null, absent: undefined, bytes: Buffer.from('ab'), empty: Buffer.alloc(0) });
				assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NULL`, engine), NULLS);
				assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NOT NULL`, engine), ['bytes', 'empty']);
				assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NOT NULL`, 'legacy'), ['bytes', 'empty']);
				assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val != 'zz'`, engine), ['bytes', 'empty']);
				assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val != 5`, engine), ['bytes', 'empty']);
			});
		}
	});

	describe('Table.search ne null', () => {
		const NE_NULL = { attribute: 'val', comparator: 'ne', value: null };
		const DRIVER = { attribute: 'grp', value: 'g' };

		for (const key of ['any', 'untyped']) {
			it(`returns the same rows leading and filtered on the ${key} column`, async () => {
				const Table = tables[key];
				await seed(Table, SEARCH_SHAPES);
				assert.deepStrictEqual(await searched(Table, [DRIVER, NE_NULL]), SEARCH_NOT_NULL);
				assert.deepStrictEqual(await searched(Table, [NE_NULL]), SEARCH_NOT_NULL);
				assert.deepStrictEqual(await searched(Table, [NE_NULL, DRIVER]), SEARCH_NOT_NULL);
				assert.strictEqual(conditionDrivesIndex(Table, NE_NULL), false);
				assert.strictEqual(scansInAttributeOrder(Table, NE_NULL), false);
			});
		}

		it('returns the same rows leading and filtered on the [String] column', async () => {
			const Table = tables.list;
			await seed(Table, TAGS);
			const expected = ['one', 'other', 'two'];
			assert.deepStrictEqual(await searched(Table, [DRIVER, NE_NULL]), expected);
			assert.deepStrictEqual(await searched(Table, [NE_NULL]), expected);
		});

		it('returns a row holding several ids once, leading and filtered', async () => {
			const Table = tables.id;
			await seed(Table, IDS);
			assert.deepStrictEqual(await searched(Table, [NE_NULL]), ['one', 'two']);
			assert.deepStrictEqual(await searched(Table, [DRIVER, NE_NULL]), ['one', 'two']);
			assert.strictEqual(conditionDrivesIndex(Table, NE_NULL), false);
		});

		it('leads on an index that holds no null entries', async () => {
			const Table = table({
				table: 'SqlNonScalarSparse',
				database: 'test',
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'grp', indexed: true },
					{ name: 'val', indexed: true, indexNulls: false },
					{ name: 'note' },
				],
			});
			assert.strictEqual(Table.indices.val.indexNulls, false);
			await seed(Table, SEARCH_SHAPES);
			assert.deepStrictEqual(await searched(Table, [NE_NULL]), SEARCH_NOT_NULL);
			assert.deepStrictEqual(await searched(Table, [DRIVER, NE_NULL]), SEARCH_NOT_NULL);
			await seed(Table, SHAPES);
			for (const engine of ['new', 'auto']) {
				assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NULL`, engine), NULLS);
				assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val IS NOT NULL`, engine), NOT_NULL);
				assert.deepStrictEqual(await selected(Table, `grp = 'g' AND val != 'x'`, engine), MIXED_CASES[0][1]);
			}
		});

		it('refuses to lead when full scans are refused', async () => {
			const Table = tables.any;
			for (const id of Object.keys(SHAPES)) await Table.delete(id);
			await seed(Table, SEARCH_SHAPES);
			await assert.rejects(
				async () => {
					for await (const _record of Table.search({ conditions: [NE_NULL], allowFullScan: false }));
				},
				{ statusCode: 403 }
			);
			const ids = [];
			for await (const record of Table.search({ conditions: [NE_NULL, DRIVER], allowFullScan: false }))
				ids.push(record.id);
			assert.deepStrictEqual(sorted(ids), SEARCH_NOT_NULL);
		});

		it('still reads a scalar column from its index', async () => {
			const Table = tables.scalar;
			await seed(Table, { null: null, absent: undefined, text: 'x', otherText: 'y' });
			assert.deepStrictEqual(await searched(Table, [NE_NULL]), ['otherText', 'text']);
			assert.deepStrictEqual(await searched(Table, [DRIVER, NE_NULL]), ['otherText', 'text']);
			assert.strictEqual(conditionDrivesIndex(Table, NE_NULL), true);
			assert.strictEqual(scansInAttributeOrder(Table, NE_NULL), true);
		});
	});
});
