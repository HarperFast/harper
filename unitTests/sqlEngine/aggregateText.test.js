'use strict';

require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { evaluateSQL } = require('#src/sqlTranslator/index');
const { query } = require('#src/sqlTranslator/memoryEngine/index');
const { runWithOperationAuthorizationBypass } = require('#src/server/serverHelpers/operationAuthorizationState');

const ROOT_2 = Math.SQRT2;
const ROOT_2_3 = Math.sqrt(2 / 3);
// what each numeric aggregate returns for a group, by the group's values: text is read as the number it spells and
// text that spells none is skipped
const READABLE = {
	SUM: 6,
	TOTAL: 6,
	AVG: 2,
	VAR: 1,
	VARP: 2 / 3,
	STDEV: 1,
	STDEVP: ROOT_2_3,
	MEDIAN: 2,
	MEAN: 2,
	PROD: 6,
	MAD: 1,
};
const UNREADABLE = {
	SUM: 4,
	TOTAL: 4,
	AVG: 2,
	VAR: 2,
	VARP: 1,
	STDEV: ROOT_2,
	STDEVP: 1,
	MEDIAN: 2,
	MEAN: 2,
	PROD: 3,
	MAD: 1,
};
const GROUPS = [
	['num-text-num', [1, '2', 3], READABLE],
	['num-num-text', [1, 3, '2'], READABLE],
	['text-num-num', ['2', 1, 3], READABLE],
	['all-text', ['1', '2', '3'], READABLE],
	['num-word-num', [1, 'x', 3], UNREADABLE],
	['word-num-num', ['x', 1, 3], UNREADABLE],
	[
		'all-words',
		['x', 'y'],
		{
			SUM: null,
			TOTAL: 0,
			AVG: null,
			VAR: 0,
			VARP: 0,
			STDEV: 0,
			STDEVP: 0,
			MEDIAN: null,
			MEAN: null,
			PROD: null,
			MAD: null,
		},
	],
	[
		'bigint',
		[1, '2', 3n],
		{
			SUM: 6n,
			TOTAL: 6n,
			AVG: 2n,
			VAR: 1n,
			VARP: 2 / 3,
			STDEV: 1n,
			STDEVP: ROOT_2_3,
			MEDIAN: 2n,
			MEAN: 2n,
			PROD: 6n,
			MAD: 1n,
		},
	],
	[
		'bigint-word',
		[1, 'x', 3n],
		{
			SUM: 4n,
			TOTAL: 4n,
			AVG: 2n,
			VAR: 2n,
			VARP: 1n,
			STDEV: ROOT_2,
			STDEVP: 1n,
			MEDIAN: 2n,
			MEAN: 2n,
			PROD: 3n,
			MAD: 1n,
		},
	],
	// VARP counts a NULL as 0 and does not count the word
	[
		'null-word',
		[2, 'x', null],
		{ SUM: 2, TOTAL: 2, AVG: 2, VAR: 0, VARP: 1, STDEV: 0, STDEVP: 1, MEDIAN: 2, MEAN: 2, PROD: 2, MAD: 0 },
	],
	['duplicate', [1, '1', 2], {}],
	['lengths', ['2', 'abc'], {}],
	['word-text-num', ['x', '2', 3], {}],
	[
		'arrays',
		[
			[2, 3],
			[4, 5],
		],
		{},
	],
];
// the new engine has no TOTAL or VAR family: under `auto` they run on legacy
const ON_BOTH_ENGINES = ['SUM', 'AVG', 'MEDIAN', 'MEAN', 'PROD', 'MAD'];
const LEGACY_ONLY = ['TOTAL', 'VAR', 'VARP', 'STDEV', 'STDEVP'];

describe('text in a numeric SQL aggregate', function () {
	this.timeout(60000);

	let originalEngine;
	const codes = new Map();

	before(async () => {
		originalEngine = process.env.HARPER_SQL_ENGINE;
		setupTestDBPath();
		setMainIsWorker(true);
		const Readings = table({
			table: 'SqlTextAggregate',
			database: 'test',
			schemaDefined: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'Int' },
				{ name: 'grp', type: 'String', indexed: true },
				{ name: 'v', type: 'Any' },
				{ name: 'code', type: 'Int' },
			],
		});
		let id = 0;
		for (const [grp, values] of GROUPS) {
			codes.set(grp, codes.size + 1);
			for (const v of values) await Readings.put({ id: ++id, grp, v, code: codes.get(grp) });
		}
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

	// `grp` is indexed, so the new engine runs the statement under `new` and `auto`; `code` is not, so `auto` falls
	// back to legacy and `new` refuses
	async function onRoutes(select, grp, bothEngines, check) {
		const indexed = `${select} FROM test.SqlTextAggregate WHERE grp = '${grp}'`;
		const unindexed = `${select} FROM test.SqlTextAggregate WHERE code = ${codes.get(grp)}`;
		const routes = [
			[indexed, 'auto'],
			[unindexed, 'auto'],
			[indexed, 'legacy'],
			[unindexed, 'legacy'],
		];
		if (bothEngines) routes.push([indexed, 'new']);
		else await assert.rejects(sql(indexed, 'new'), (error) => error.statusCode === 400);
		for (const [statement, engine] of routes) check(await sql(statement, engine), `${engine}: ${statement}`);
	}

	function assertReading(actual, expected, message) {
		if (expected === null) return assert.ok(actual == null, `${message}: ${String(actual)}`);
		assert.strictEqual(typeof actual, typeof expected, `${message}: ${String(actual)}`);
		if (typeof expected === 'bigint') return assert.strictEqual(actual, expected, message);
		assert.ok(Math.abs(actual - expected) < 1e-12, `${message}: ${actual}, expected ${expected}`);
	}

	for (const [grp, values, expected] of GROUPS) {
		if (Object.keys(expected).length === 0) continue;
		const label = values.map((v) => (typeof v === 'bigint' ? `${v}n` : JSON.stringify(v))).join(', ');
		for (const [names, bothEngines] of [
			[ON_BOTH_ENGINES, true],
			[LEGACY_ONLY, false],
		]) {
			it(`${names.join(', ')} over ${label} on every route`, async () => {
				for (const name of names) {
					await onRoutes(`SELECT ${name}(v) AS r`, grp, bothEngines, (rows, route) =>
						assertReading(rows[0].r, expected[name], `${name} ${route}`)
					);
				}
			});
		}
	}

	it('STDDEV and STD read text as STDEVP does', async () => {
		for (const name of ['STDDEV', 'STD']) {
			await onRoutes(`SELECT ${name}(v) AS r`, 'num-text-num', false, (rows, route) =>
				assertReading(rows[0].r, ROOT_2_3, `${name} ${route}`)
			);
		}
	});

	it('a number-only group keeps its number result beside a group that reruns the legacy query exact', async () => {
		for (const engine of ['auto', 'legacy']) {
			const rows = await sql(
				'SELECT grp, SUM(v) AS s, AVG(v) AS a, TOTAL(v) AS t, VAR(v) AS var, MEDIAN(v) AS med FROM test.SqlTextAggregate GROUP BY grp',
				engine
			);
			const byGroup = Object.fromEntries(rows.map((row) => [row.grp, row]));
			for (const grp of ['num-text-num', 'num-num-text', 'text-num-num', 'all-text']) {
				assert.deepStrictEqual(
					[byGroup[grp].s, byGroup[grp].a, byGroup[grp].t, byGroup[grp].var, byGroup[grp].med],
					[6, 2, 6, 1, 2],
					`${engine} ${grp}`
				);
			}
			assert.deepStrictEqual(
				[byGroup.bigint.s, byGroup.bigint.a, byGroup.bigint.t, byGroup.bigint.var, byGroup.bigint.med],
				[6n, 2n, 6n, 1n, 2n],
				engine
			);
		}
	});

	it('SUM over a function reads the text the function returns, and its first-argument rule is unchanged', async () => {
		await onRoutes('SELECT SUM(COALESCE(v, 0)) AS r', 'num-text-num', true, (rows, route) =>
			assert.strictEqual(rows[0].r, 6, route)
		);
		// the first row's result spells no number, so the sum starts on a later row, whose first argument is text
		await onRoutes('SELECT SUM(UPPER(v)) AS r', 'word-text-num', true, (rows, route) =>
			assert.strictEqual(rows[0].r, 5, route)
		);
		// a first argument that spells no number is not a NULL one: the function's result still counts
		await onRoutes('SELECT SUM(LENGTH(v)) AS r', 'lengths', true, (rows, route) =>
			assert.strictEqual(rows[0].r, 4, route)
		);
	});

	it('legacy DISTINCT still keys 1 and the text 1 as one value', async () => {
		for (const engine of ['auto', 'legacy']) {
			const [row] = await sql(
				`SELECT SUM(DISTINCT v) AS s, AVG(DISTINCT v) AS a FROM test.SqlTextAggregate WHERE code = ${codes.get('duplicate')}`,
				engine
			);
			assert.deepStrictEqual([row.s, row.a], [3, 1.5], engine);
		}
	});

	it('window SUM and AVG read text, and the projected column keeps it', () => {
		const windowed = (values) =>
			query('SELECT v, SUM(v) OVER (PARTITION BY g) AS s, AVG(v) OVER (PARTITION BY g) AS a FROM ?', [
				values.map((v) => ({ g: 'p', v })),
			]).map((row) => [row.v, row.s, row.a]);
		assert.deepStrictEqual(windowed([1, '2', 3]), [
			[1, 6, 2],
			['2', 6, 2],
			[3, 6, 2],
		]);
		assert.deepStrictEqual(windowed([1, 'x', 3])[1], ['x', 4, 2]);
		assert.deepStrictEqual(windowed(['x', 'y'])[0], ['x', 0, null]);
		assert.deepStrictEqual(windowed([1, '2', 3n])[1], ['2', 6n, 2n]);
		assert.deepStrictEqual(windowed([1, 2.5])[0], [1, 3.5, 1.75]);
	});

	it('legacy still hands a value that is not text to statistics.ts', async () => {
		const [row] = await sql(
			`SELECT PROD(v) AS p FROM test.SqlTextAggregate WHERE code = ${codes.get('arrays')}`,
			'legacy'
		);
		assert.strictEqual(row.p, 120);
	});
});
