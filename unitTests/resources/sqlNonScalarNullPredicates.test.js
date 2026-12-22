require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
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
		const rows = await sql(`SELECT id FROM test.${Table.tableName} WHERE ${where}`, engine);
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
