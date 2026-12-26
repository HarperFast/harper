'use strict';

// harper#5537 and the WHERE pushdown it shares a root with: SQL v2 pushes a predicate on an indexed attribute into
// Table.search, which used to read its value as REST URL text ('' and 'null' as NULL, '$a' as 10, autoCast)
require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table, databases } = require('#src/resources/databases');
const { loadGQLSchema } = require('#src/resources/graphql');
const { SQL_VALUE, STRING_CHECK } = require('#src/resources/search');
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
const isNumericText = (literal) =>
	literal.startsWith("'") && literal.length > 2 && !Number.isNaN(Number(literal.slice(1, -1)));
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
					// unchanged differences (sqlEngine/DESIGN.md, Pushed values)
					if (type === 'Any' && isNumberLiteral(literal) && !predicate.includes('IN')) continue;
					// `=` stays strict on an untyped attribute, as legacy's is
					if (type === 'Any' && isNumericText(literal) && predicate.startsWith('= ')) continue;
					if (type === 'Date' && equality && hasDateReading(literal)) continue;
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
		assert.deepStrictEqual(await select('Any', `vi = '123'`), [7]);
		assert.deepStrictEqual(await select('Any', `vi IN ('123')`), [6, 7]);
		assert.deepStrictEqual(await select('Any', `vi = 'null'`), [9]);
		assert.deepStrictEqual(await select('Any', `vi IN ('05')`), [14, 15]);
		assert.deepStrictEqual(await select('Any', `vi > '20'`), [5, 6, 9, 13]);
	});

	it('answers a comparison with NULL as UNKNOWN beside another driver', async () => {
		for (const type of Object.keys(ROWS))
			for (const predicate of ['vi = NULL', 'vi != NULL', 'NULL = vi', 'vi < NULL'])
				assert.deepStrictEqual(await select(type, `grp = 'g' AND ${predicate}`), [], `${type} ${predicate}`);
	});

	it('reads a range with a quoted bound exactly, so an OR branch never loses the rows it selects alone', async () => {
		const alone = await select('Any', `vi = 'true'`);
		assert.deepStrictEqual(alone, [12]);
		for (const range of [`vi > '20'`, `vi < '20'`, `vi BETWEEN '05' AND '30'`]) {
			const both = await select('Any', `(vi = 'true' OR ${range})`);
			const ranged = await select('Any', range);
			assert.deepStrictEqual(
				both,
				[...new Set([...alone, ...ranged])].sort((a, b) => a - b),
				range
			);
		}
	});

	it('orders and limits a range with a quoted bound', async () => {
		for (const engine of ['new', 'auto']) {
			const rows = await sql(`SELECT id FROM test.SqlPushdownLiteralAny WHERE vi > '20' ORDER BY vi LIMIT 2`, engine);
			assert.deepStrictEqual(
				rows.map((row) => row.id),
				[5, 6],
				engine
			);
			for (const range of [`> '20'`, `< '20'`, `>= '0'`, `BETWEEN '05' AND '30'`]) {
				const ordered = await sql(`SELECT id FROM test.SqlPushdownLiteralAny WHERE vi ${range} ORDER BY vi`, engine);
				assert.deepStrictEqual(ids(ordered), await mirror('Any', range), range);
				// the index's order: booleans, numbers, then strings as text
				const kind = (value) => (typeof value === 'boolean' ? 0 : typeof value === 'number' ? 1 : 2);
				const expected = ROWS.Any.map((value, index) => ({ id: index + 1, value }))
					.filter(({ id }) => ids(ordered).includes(id))
					.sort((a, b) => kind(a.value) - kind(b.value) || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
				assert.deepStrictEqual(
					ordered.map((row) => row.id),
					expected.map(({ id }) => id),
					`${range} order`
				);
			}
			// as on main, Table.search cannot order a written OR, which 'auto' runs on legacy
			if (engine === 'auto') {
				const written = await sql(
					`SELECT id FROM test.SqlPushdownLiteralInt WHERE vi > 30 OR vi < 10 ORDER BY vi LIMIT 2`,
					engine
				);
				assert.deepStrictEqual(
					written.map((row) => row.id),
					[2, 8],
					`${engine}, a written OR`
				);
			}
			const descending = await sql(
				`SELECT id FROM test.SqlPushdownLiteralAny WHERE vi < '20' ORDER BY vi DESC LIMIT 3`,
				engine
			);
			assert.deepStrictEqual(
				descending.map((row) => row.id),
				[7, 8, 14],
				`${engine}, descending`
			);
			const byId = await sql(`SELECT id FROM test.SqlPushdownLiteralAny WHERE vi > '20' ORDER BY id LIMIT 2`, engine);
			assert.deepStrictEqual(
				byId.map((row) => row.id),
				[5, 6],
				`${engine}, by another key`
			);
			const keyed = await sql(`SELECT id FROM test.SqlPushdownLiteralAny WHERE id > '3' ORDER BY id LIMIT 2`, engine);
			assert.deepStrictEqual(
				keyed.map((row) => row.id),
				[4, 5],
				engine
			);
		}
	});

	it('leaves a quoted integer beyond 2^53 on an untyped column to the residual', async () => {
		const Big = table({
			table: 'SqlPushdownLiteralBig',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'grp', indexed: true },
				{ name: 'v', indexed: true },
			],
		});
		await Big.put({ id: 1, grp: 'g', v: 9007199254740992n });
		await Big.put({ id: 2, grp: 'g', v: 9007199254740993n });
		await Big.put({ id: 3, grp: 'g', v: '9007199254740993' });
		const big = async (where) =>
			ids(await sql(`SELECT id FROM test.SqlPushdownLiteralBig WHERE grp = 'g' AND ${where}`));
		assert.deepStrictEqual(await big(`v = '9007199254740993'`), [3]);
		assert.deepStrictEqual(await big(`v > '9007199254740992'`), [2, 3]);
		await Big.put({ id: 4, grp: 'g', v: 1n });
		assert.deepStrictEqual(await big(`v = '1.00000000000000001'`), []);
		assert.deepStrictEqual(await big(`v BETWEEN '2024-01-01T00:00:00Z' AND '2024-13-01'`), []);
		// an IN item whose number keys several values leaves the IN to the residual
		assert.deepStrictEqual(await big(`v IN ('9007199254740993')`), [2, 3]);
		assert.deepStrictEqual(await big(`v IN ('1.00000000000000001')`), []);
		assert.deepStrictEqual(await big(`v NOT IN ('9007199254740993')`), [1, 4]);
		assert.deepStrictEqual(await big(`v IN (9007199254740993)`), [1, 3]);
		for (const where of [`v > '9007199254740992'`, `v IN ('9007199254740993')`, `v NOT IN ('9007199254740993')`])
			await assert.rejects(sql(`SELECT id FROM test.SqlPushdownLiteralBig WHERE ${where}`, 'new'), {
				name: 'EngineRuntimeError',
				statusCode: 400,
			});
	});

	it('reads the text of the status a reading returns as text', async () => {
		for (const literal of ["'withheld'", "'refused'"])
			for (const type of ['Int', 'Any'])
				assert.deepStrictEqual(await select(type, `vi < ${literal}`), await mirror(type, `< ${literal}`), literal);
	});

	it('bounds numbers on an untyped column by the epoch of an ISO date, as before', async () => {
		const Stamped = table({
			table: 'SqlPushdownLiteralStamped',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'at', indexed: true },
			],
		});
		const cutoff = Date.parse('2024-01-01T00:00:00Z');
		for (const [id, at] of [
			[1, cutoff - 1000],
			[2, cutoff + 1000],
			[3, '2023-06-01'],
			[4, '2025-06-01'],
		])
			await Stamped.put({ id, at });
		const stamped = async (where) => ids(await sql(`SELECT id FROM test.SqlPushdownLiteralStamped WHERE ${where}`));
		assert.deepStrictEqual(await stamped(`at < '2024-01-01T00:00:00Z'`), [1, 3]);
		assert.deepStrictEqual(await stamped(`at > '2024-01-01T00:00:00Z'`), [2, 4]);
		assert.deepStrictEqual(await stamped(`at BETWEEN '2023-01-01T00:00:00Z' AND '2024-01-01T00:00:00Z'`), [1, 3]);
		assert.deepStrictEqual(await stamped(`at BETWEEN '2023-01-01T00:00:00Z' AND '2024-01-01'`), [1, 3]);
		assert.deepStrictEqual(await stamped(`at >= '2023-01-01T00:00:00Z' AND at <= '2024-01-01'`), [1, 3]);
		const page = await sql(
			`SELECT id FROM test.SqlPushdownLiteralStamped WHERE at >= '2023-01-01T00:00:00Z' AND at <= '2026-01-01T00:00:00Z' ORDER BY at LIMIT 3`
		);
		assert.deepStrictEqual(
			page.map((row) => row.id),
			[1, 2, 3]
		);
		for (const [predicate, expected] of [
			[`at < '2024-01-01T00:00:00Z'`, [1, 3]],
			[`at > '2024-01-01T00:00:00Z'`, [2, 4]],
		])
			for (const direction of ['ASC', 'DESC']) {
				const rows = await sql(
					`SELECT id FROM test.SqlPushdownLiteralStamped WHERE ${predicate} ORDER BY at ${direction}`
				);
				assert.deepStrictEqual(
					rows.map((row) => row.id),
					direction === 'ASC' ? expected : [...expected].reverse(),
					`${predicate} ${direction}`
				);
			}
		await sql(`DELETE FROM test.SqlPushdownLiteralStamped WHERE at < '2024-01-01T00:00:00Z'`);
		assert.deepStrictEqual(await stamped(`id > 0`), [2, 4]);
	});

	describe('a quoted date or zoneless datetime on an untyped column', () => {
		const CUTOFF = Date.parse('2025-01-01T00:00:00Z');
		const VALUES = [
			CUTOFF - 1000,
			CUTOFF,
			CUTOFF + 1000,
			5,
			new Date(CUTOFF - 1000),
			new Date(CUTOFF),
			new Date(CUTOFF + 1000),
			'2024-12-31T23:59:59.000Z',
			'2025-01-01T00:00:00.000Z',
			'2025-01-01T00:00:01.000Z',
			'2024-12-31',
			'2025-01-01',
			'2025-01-02',
			'abc',
			'',
			true,
			null,
		];
		const orderTo = (value, text) => {
			if (typeof value === 'string') return value < text ? -1 : value > text ? 1 : 0;
			if (typeof value === 'boolean') return -1;
			const zoned = text.length === 10 ? text : `${text.replace(' ', 'T')}Z`;
			return Number(value) - Date.parse(zoned);
		};
		const HOLDS = { '<': (o) => o < 0, '<=': (o) => o <= 0, '>': (o) => o > 0, '>=': (o) => o >= 0 };
		const expect = (...bounds) =>
			VALUES.flatMap((value, index) =>
				value !== null && bounds.every(([op, text]) => HOLDS[op](orderTo(value, text))) ? [index + 1] : []
			);
		const all = VALUES.map((_value, index) => index + 1);
		const dated = async (where, engine) =>
			ids(await sql(`SELECT id FROM test.SqlPushdownLiteralDates WHERE ${where}`, engine));
		const everyWay = async (predicate, expected) => {
			for (const engine of ['new', 'auto'])
				for (const where of [
					`vi ${predicate('vi')}`,
					`grp = 'g' AND vi ${predicate('vi')}`,
					`(vi ${predicate('vi')} OR id = 99)`,
					`grp = 'g' AND v ${predicate('v')}`,
					`grp = 'g' AND (vi ${predicate('vi')} OR LENGTH(grp) > 5)`,
				])
					assert.deepStrictEqual(await dated(where, engine), expected, `${engine}: ${where}`);
		};

		async function seedDates() {
			for (const [index, value] of VALUES.entries())
				await tables.Dates.put({ id: index + 1, grp: 'g', v: value, vi: value, mark: null });
		}

		before(async () => {
			tables.Dates = table({
				table: 'SqlPushdownLiteralDates',
				database: 'test',
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'grp', indexed: true },
					{ name: 'v' },
					{ name: 'vi', indexed: true },
					{ name: 'mark' },
				],
			});
			await seedDates();
		});
		afterEach(seedDates);

		for (const text of ['2025-01-01', '2025-01-01T00:00:00', '2025-01-01 00:00:00', '2025-01-01T00:00']) {
			for (const op of Object.keys(HOLDS)) {
				it(`${op} '${text}' selects each stored kind on its side`, () =>
					everyWay(() => `${op} '${text}'`, expect([op, text])));
				it(`UPDATE and DELETE WHERE vi ${op} '${text}' leave the other rows`, async () => {
					const expected = expect([op, text]);
					await sql(`UPDATE test.SqlPushdownLiteralDates SET mark = 'hit' WHERE vi ${op} '${text}'`, 'auto');
					const marked = [];
					for await (const row of tables.Dates.search({ select: ['id', 'mark'], allowFullScan: true }))
						if (row.mark === 'hit') marked.push(row);
					assert.deepStrictEqual(ids(marked), expected, 'UPDATE');
					await sql(`DELETE FROM test.SqlPushdownLiteralDates WHERE vi ${op} '${text}'`, 'auto');
					assert.deepStrictEqual(
						await dated('id > 0'),
						all.filter((id) => !expected.includes(id)),
						'DELETE'
					);
				});
			}
		}

		it('bounds a range on both sides, alone and beside another spelling', async () => {
			const from = '2024-06-01';
			for (const to of ['2025-01-01', '2025-01-01T00:00:00', '2025-01-01 00:00:01']) {
				await everyWay(() => `BETWEEN '${from}' AND '${to}'`, expect(['>=', from], ['<=', to]));
				await everyWay((column) => `> '${from}' AND ${column} < '${to}'`, expect(['>', from], ['<', to]));
			}
			const iso = '2025-01-01T00:00:00Z';
			assert.deepStrictEqual(await dated(`vi >= '${from}' AND vi < '${iso}'`), [1, 5, 8, 9, 11, 12]);
		});

		it('excludes the rows between, in NOT BETWEEN', async () => {
			const inside = expect(['>=', '2024-06-01'], ['<=', '2025-01-01']);
			assert.deepStrictEqual(
				await dated(`grp = 'g' AND vi NOT BETWEEN '2024-06-01' AND '2025-01-01'`),
				all.filter((id) => VALUES[id - 1] !== null && !inside.includes(id))
			);
		});

		it('selects no number or Date by a day or time that does not exist, and strings as text', async () => {
			const strings = (holds) =>
				VALUES.flatMap((value, index) => (typeof value === 'string' && holds(value) ? [index + 1] : []));
			for (const text of ['2025-02-31', '2025-13-01', '2025-01-01T25:00:00', '2025-02-30 00:00:00']) {
				await everyWay(
					() => `>= '${text}'`,
					strings((value) => value >= text)
				);
				await everyWay(() => `<= '${text}'`, [...strings((value) => value <= text), 16]);
			}
			assert.deepStrictEqual(
				await dated(`vi >= '2025-13-01T00:00:00Z'`),
				strings((value) => value >= '2025-13-01T00:00:00Z')
			);
		});

		it('splits system timestamps no type declares by the day they were written', async () => {
			const Stamped = table({
				table: 'SqlPushdownLiteralCreated',
				database: 'test',
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: '__createdtime__', indexed: true },
					{ name: '__updatedtime__', indexed: true },
				],
			});
			for (const [id, time] of [
				[1, CUTOFF - 1],
				[2, CUTOFF],
				[3, CUTOFF + 1],
			])
				await Stamped.put({ id }, { timestamp: time });
			const created = async (where) => ids(await sql(`SELECT id FROM test.SqlPushdownLiteralCreated WHERE ${where}`));
			assert.deepStrictEqual(await created(`__createdtime__ < '2025-01-01'`), [1]);
			assert.deepStrictEqual(await created(`__updatedtime__ >= '2025-01-01'`), [2, 3]);
			await sql(`DELETE FROM test.SqlPushdownLiteralCreated WHERE __createdtime__ < '2025-01-01'`);
			assert.deepStrictEqual(await created(`id > 0`), [2, 3]);
		});

		it('keeps the text order of a typed column, and of a full ISO date the row filter reads', async () => {
			for (const type of ['Int', 'Float'])
				assert.deepStrictEqual(await mirror(type, `< '2025-01-01'`), await select(type, `vi < '2025-01-01'`), type);
			const numbers = VALUES.flatMap((value, index) => (typeof value === 'number' ? [index + 1] : []));
			const found = await dated(`grp = 'g' AND v < '2025-01-01T00:00:00Z'`);
			assert.deepStrictEqual(
				found.filter((id) => numbers.includes(id)),
				numbers
			);
			const window = `v >= '2024-12-01T00:00:00Z' AND v < '2025-01-01T00:00:01Z'`;
			assert.deepStrictEqual(
				await dated(`${window.replaceAll('v ', 'vi ')} AND (vi >= 0 OR LENGTH(grp) = 9)`),
				await dated(window.replaceAll('v ', 'vi '))
			);
		});
	});

	describe('a range from an unquoted number to a quoted bound on an untyped column', () => {
		const VALUES = [-5, 0, 5, 20, 25, '-5', ' -5', '15', '5', '100', 'abc', '', null, true, false];
		const mixed = async (where, engine) =>
			ids(await sql(`SELECT id FROM test.SqlPushdownLiteralMixed WHERE ${where}`, engine));
		const seed = async () => {
			for (const [index, value] of VALUES.entries())
				await tables.Mixed.put({ id: index + 1, grp: 'g', v: value, vi: value });
		};

		before(async () => {
			tables.Mixed = table({
				table: 'SqlPushdownLiteralMixed',
				database: 'test',
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'grp', indexed: true },
					{ name: 'v' },
					{ name: 'vi', indexed: true },
					{ name: 'w', indexed: true },
				],
			});
			await seed();
		});
		afterEach(async () => {
			await sql(`DELETE FROM test.SqlPushdownLiteralMixed WHERE id > ${VALUES.length}`);
			await seed();
		});

		for (const range of [
			(v) => `${v} BETWEEN 0 AND '20'`,
			(v) => `${v} >= 0 AND ${v} <= '20'`,
			(v) => `0 < ${v} AND '20' > ${v}`,
			(v) => `${v} >= 0 AND ${v} >= '1' AND ${v} <= '20'`,
			(v) => `${v} BETWEEN 10 AND '20'`,
			(v) => `${v} BETWEEN 5 AND 'zzz'`,
			(v) => `${v} > 1 AND ${v} < '2025-01-01'`,
			(v) => `${v} BETWEEN true AND '20'`,
		]) {
			it(`${range('v')} selects the rows of its unindexed mirror`, async () => {
				let expected = await mixed(`grp = 'g' AND ${range('v')}`, 'new');
				// a separate `v >= 0` seeks no boolean, which sorts below every number
				if (!range('v').includes('BETWEEN')) expected = expected.filter((id) => id !== 14 && id !== 15);
				assert.ok(expected.length > 0);
				for (const engine of ['new', 'auto']) {
					assert.deepStrictEqual(await mixed(range('vi'), engine), expected, engine);
					assert.deepStrictEqual(await mixed(`grp = 'g' AND ${range('vi')}`, engine), expected, engine);
					assert.deepStrictEqual(
						await mixed(`((${range('vi')}) OR id = 6)`, engine),
						[...new Set([...expected, 6])].sort((a, b) => a - b),
						`${engine}, in an OR`
					);
				}
			});
		}

		it('leaves out the string below the number, also behind ORDER BY and LIMIT and in a DELETE', async () => {
			for (const [range, all, sort, expected] of [
				[`vi BETWEEN 0 AND '20'`, [2, 3, 4, 8, 10, 12, 14, 15], 'vi DESC', [8, 10, 12, 4]],
				[`vi BETWEEN 0 AND '20'`, [2, 3, 4, 8, 10, 12, 14, 15], 'vi', [15, 14, 2, 3]],
				[`vi >= 0 AND vi <= '20'`, [2, 3, 4, 8, 10, 12], 'id DESC', [12, 10, 8, 4]],
			]) {
				assert.deepStrictEqual(await mixed(range), all, range);
				const page = await sql(`SELECT id FROM test.SqlPushdownLiteralMixed WHERE ${range} ORDER BY ${sort} LIMIT 4`);
				assert.deepStrictEqual(
					page.map((row) => row.id),
					expected,
					`${range} ${sort}`
				);
			}
			await sql(`DELETE FROM test.SqlPushdownLiteralMixed WHERE vi BETWEEN 0 AND '20'`);
			assert.deepStrictEqual(await mixed(`grp = 'g'`), [1, 5, 6, 7, 9, 11, 13]);
		});

		it('checks a list element by element', async () => {
			for (const [id, vi] of [
				[20, [10]],
				[21, ['-5']],
				[22, ['-5', 10]],
				[23, ['-5', '15']],
			])
				await tables.Mixed.put({ id, grp: 'list', vi });
			for (const where of [`grp = 'list' AND vi BETWEEN 2 AND '20'`, `vi BETWEEN 2 AND '20' AND grp = 'list'`])
				assert.deepStrictEqual([...new Set(await mixed(where))], [20, 22, 23], where);
			await tables.Mixed.put({ id: 24, grp: 'spread', vi: ['10', '30'], w: 1 });
			await tables.Mixed.put({ id: 25, grp: 'spread', vi: [Date.UTC(2025, 0, 1), Date.UTC(2025, 11, 1)], w: 1 });
			for (const [low, high] of [
				['15', '25'],
				['2025-03-01', '2025-06-01'],
			])
				for (const where of [
					`vi >= '${low}' AND vi <= '${high}' AND w = 1`,
					`vi >= '${low}' AND w = 1 AND vi <= '${high}'`,
					`w = 1 AND vi >= '${low}' AND vi <= '${high}'`,
				])
					for (const whole of [where, `(${where} OR id = 999)`])
						assert.deepStrictEqual(
							await mixed(`${whole} AND id = ${low === '15' ? 24 : 25}`),
							[],
							`${whole}: no element is in the range`
						);
			for (const more of [`vi >= '0'`, `vi >= '0' AND (w >= '1' AND w <= '9')`])
				assert.deepStrictEqual(
					await mixed(`(vi >= '15' AND vi <= '25' AND ${more} OR id = 999) AND grp = 'spread'`),
					[],
					`${more} takes no pair apart`
				);
		});

		it('is exact in each branch of an OR whose other branch the index reads its own way', async () => {
			const created = Date.parse('2026-01-01T00:00:00Z');
			for (const [id, w] of [
				[30, 123],
				[31, '123'],
				[32, true],
				[33, created],
				[34, 5],
			])
				await tables.Mixed.put({ id, grp: 'or', vi: '-5', w });
			for (const [branch, expected] of [
				[`w = '123'`, [31]],
				[`w = 'true'`, [32]],
				[`w > '2025-01-01T00:00:00Z'`, [33]],
				[`w < '2025-01-01T00:00:00Z'`, [30, 31, 32, 34]],
			])
				for (const where of [
					`(vi BETWEEN 0 AND '20' OR ${branch})`,
					`((vi >= 0 AND vi <= '20') OR ${branch})`,
					`(${branch} OR vi BETWEEN 0 AND '20')`,
				])
					for (const engine of ['new', 'auto'])
						assert.deepStrictEqual(await mixed(`${where} AND grp = 'or'`, engine), expected, `${engine} ${where}`);
			await sql(`DELETE FROM test.SqlPushdownLiteralMixed WHERE (vi BETWEEN 0 AND '20' OR w = '123') AND grp = 'or'`);
			assert.deepStrictEqual(await mixed(`grp = 'or'`), [30, 32, 33, 34]);
		});

		it('pairs the bounds one AND holds, and no others', async () => {
			for (const [id, w] of [
				[50, 123],
				[51, 'abcd'],
				[52, true],
			])
				await tables.Mixed.put({ id, grp: 'joined', vi: id === 52 ? true : '-5', w });
			await tables.Mixed.put({ id: 53, grp: 'joined', vi: 5, w: 1 });
			await tables.Mixed.put({ id: 54, grp: 'joined', vi: '-5', w: 1 });
			for (const [where, expected] of [
				[`vi >= 0 AND vi <= '20.0'`, [53]],
				[`vi >= '0' AND vi <= '20.0'`, [52, 53]],
				[`vi >= '0' AND vi <= '20' AND vi <= '20.0'`, [52, 53]],
				[`vi >= 0 AND vi <= '20' AND vi <= '9'`, [53]],
				[`vi >= 0 AND vi <= '9007199254740993'`, [53]],
				[`(vi >= 0 AND vi <= '20' AND w = 1 OR id = 999)`, [53]],
				[`(w = 1 AND (vi >= 0 AND vi <= '20') OR id = 999)`, [53]],
				// alone, `vi >= 0` selects every string
				[`vi >= 0`, [50, 51, 53, 54]],
				[`vi >= 0 AND (vi <= '20' OR id = 999)`, [50, 51, 53, 54]],
				[`vi >= 0 AND (vi <= '20' OR LENGTH(w) = 99)`, [50, 51, 53, 54]],
				[`(vi >= 0 OR id = 999) AND vi <= '9007199254740993'`, [50, 51, 53, 54]],
				[`vi >= 0 AND (vi < '!' OR id = 50)`, [50, 53]],
				[`vi >= 0 AND vi NOT BETWEEN 'a' AND 'z'`, [50, 51, 53, 54]],
				[`((vi >= 0 AND vi >= '0') OR id = 999)`, [53]],
			])
				for (const engine of ['new', 'auto'])
					assert.deepStrictEqual(await mixed(`${where} AND grp = 'joined'`, engine), expected, `${engine} ${where}`);
			assert.deepStrictEqual(
				await mixed(`(vi >= 0 OR id = 999) AND vi <= '9007199254740993' AND id > 49 AND id < 55`),
				[50, 51, 53, 54]
			);
		});

		it('tests the element behind a key too long for the index, not another one', async () => {
			await tables.Mixed.put({ id: 70, grp: 'long', vi: [' '.repeat(300) + '-5', '15'] });
			await tables.Mixed.put({ id: 71, grp: 'long', vi: ' '.repeat(300) + '-5' });
			const found = [];
			for await (const { id } of tables.Mixed.search({
				conditions: [
					{ attribute: 'vi', comparator: 'between', value: ['', '20'], [STRING_CHECK]: (text) => Number(text) >= 0 },
				],
				select: ['id', 'v'],
				[SQL_VALUE]: true,
			}))
				found.push(id);
			assert.ok(!found.includes(71));
			assert.strictEqual(found.filter((id) => id === 70).length, 1, 'only for its other element');
		});

		it('reads a string longer than an index key in the snapshot of its scan', async function () {
			// LMDB keeps no read snapshot across a commit in the same thread
			if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') this.skip();
			const long = (number) => ' '.repeat(300) + number;
			for (const [id, number] of [
				[40, 10],
				[41, 11],
				[42, -5],
			])
				await tables.Mixed.put({ id, vi: long(number) });
			const scan = tables.Mixed.search({
				conditions: [
					{ attribute: 'vi', comparator: 'between', value: ['', '!'], [STRING_CHECK]: (text) => Number(text) >= 0 },
				],
				select: ['id', 'v'],
				[SQL_VALUE]: true,
			})[Symbol.asyncIterator]();
			const found = [(await scan.next()).value.id];
			await tables.Mixed.put({ id: 41, vi: -5 });
			for (let step = await scan.next(); !step.done; step = await scan.next()) found.push(step.value.id);
			assert.deepStrictEqual(
				found.filter((id) => id >= 40),
				[40, 41]
			);
		});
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
					await seed(type);
					// the residual's `=` is loose; an untyped attribute's indexed `=` stays strict, as legacy's is
					const strict = type === 'Any' && predicate.startsWith('= ');
					const expected = strict ? await select(type, `vi ${predicate}`, 'legacy') : await mirror(type, predicate);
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
		const ISO = '2020-01-01T00:00:00.000Z';
		const KEYS = ['', 'null', '$a', '10', 10, -5.5, true, ISO, new Date(ISO), 15.5, '123', 123, 5, '05'];
		let Keys, originalAllowFullScan;

		before(async () => {
			Keys = table({
				table: 'SqlPushdownLiteralKeys',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'k' }],
			});
			for (const [index, k] of KEYS.entries()) await Keys.put({ id: index + 1, k });
			tables.Dated = table({
				table: 'SqlPushdownLiteralDated',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'v' }, { name: 'vi', indexed: true }],
			});
			for (const [index, value] of [new Date(ISO), ISO, 10, '10'].entries())
				await tables.Dated.put({ id: index + 1, v: value, vi: value });
			// the hash join reads its unindexed inner side whole
			originalAllowFullScan = configUtils.getConfigValue(CONFIG_PARAMS.SQL_ALLOWFULLSCAN);
			configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, true);
		});

		after(() => configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, originalAllowFullScan));

		for (const type of [...Object.keys(ROWS), 'Dated']) {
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

		it('joins a composite key to a primary key, which looks it up as one value', async () => {
			const Regions = table({
				table: 'SqlPushdownLiteralRegions',
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'copy' }],
			});
			await Regions.put({ id: ['acme', 'eu'], copy: ['acme', 'eu'] });
			await Regions.put({ id: ['acme', 'us'], copy: ['acme', 'us'] });
			await Keys.put({ id: 91, k: ['acme', 'eu'] });
			try {
				const pairs = async (column) =>
					(
						await sql(
							`SELECT o.id AS oid, r.copy FROM test.SqlPushdownLiteralKeys o INNER JOIN test.SqlPushdownLiteralRegions r ON o.k = r.${column} WHERE o.id = 91`
						)
					).map((row) => [row.oid, row.copy]);
				assert.deepStrictEqual(await pairs('id'), [[91, ['acme', 'eu']]]);
			} finally {
				await Keys.delete(91);
			}
		});

		it('refuses an object key on a primary key, which no store looks up', async () => {
			await Keys.put({ id: 92, k: { region: 'eu' } });
			try {
				await assert.rejects(
					sql(
						`SELECT o.id FROM test.SqlPushdownLiteralKeys o INNER JOIN test.SqlPushdownLiteralInt i ON o.k = i.id WHERE o.id = 92`
					),
					{ name: 'EngineRuntimeError', statusCode: 400 }
				);
			} finally {
				await Keys.delete(92);
			}
		});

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

	describe('an indexed list column', () => {
		before(async () => {
			tables.Lists = table({
				table: 'SqlPushdownLiteralLists',
				database: 'test',
				schemaDefined: true,
				attributes: [
					{ name: 'id', isPrimaryKey: true, type: 'Int' },
					{ name: 'nums', type: 'array', elements: { type: 'BigInt' }, indexed: true },
					{ name: 'dates', type: 'array', elements: { type: 'Date' }, indexed: true },
					{ name: 'tags', type: 'array', elements: { type: 'Any' }, indexed: true },
				],
			});
			await tables.Lists.put({ id: 1, nums: [100n], dates: [new Date(10)], tags: [5, 'x'] });
			await tables.Lists.put({ id: 2, nums: [500n], dates: [new Date(500)], tags: [500] });
		});
		const lists = (where, engine) => select('Lists', where, engine);

		it('refuses a bound its element index cannot answer instead of seeking it as text', async () => {
			for (const engine of ['new', 'auto']) {
				await assert.rejects(lists(`nums < '1e2'`, engine), { name: 'EngineRuntimeError', statusCode: 400 });
				await assert.rejects(lists(`dates < 'abc'`, engine), { name: 'EngineRuntimeError', statusCode: 400 });
			}
		});

		it('compares an element with a quoted number by its number', async () => {
			assert.deepStrictEqual(await lists(`tags < '20'`), [1]);
			assert.deepStrictEqual(await lists(`nums = '100'`), [1]);
			assert.deepStrictEqual(await lists(`dates > '100'`), [2]);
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
