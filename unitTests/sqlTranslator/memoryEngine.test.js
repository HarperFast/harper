'use strict';
/**
 * The in-memory SQL engine runs legacy SQL's statements over the rows it fetched, and must return what AlaSQL 4
 * returned for them. memoryEngineGolden.json holds the expected result of each seeded workload (sqlWorkloads.js); it
 * was generated, and checked against AlaSQL itself, while AlaSQL was still a dependency. A workload whose ORDER BY
 * compares values with no consistent order lists more than one result: its row order is whatever V8's sort makes of
 * that comparator, which differs between Node versions, and each listed result is AlaSQL's on one of them.
 */
const assert = require('node:assert');
const crypto = require('node:crypto');
const { query, compile } = require('#src/sqlTranslator/memoryEngine/index');
const golden = require('./fixtures/memoryEngineGolden.json');
const {
	joinWorkloads,
	featureWorkloads,
	commaJoinWorkloads,
	onFunctionWorkloads,
	groupingSetWorkloads,
} = require('./fixtures/sqlWorkloads');

/** A canonical text of a result: key order, undefined, NaN, -0, Dates and bigints all count. */
function canon(value, seen = new Set()) {
	if (value === undefined) return 'u';
	if (typeof value === 'number') return Object.is(value, -0) ? 'n-0' : 'n' + String(value);
	if (typeof value === 'bigint') return 'b' + value;
	if (typeof value === 'string') return 's' + JSON.stringify(value);
	if (typeof value === 'boolean') return String(value);
	if (typeof value === 'function') return 'fn';
	if (value === null) return 'null';
	if (seen.has(value)) return 'cycle';
	seen.add(value);
	try {
		if (value instanceof Date) return 'D' + value.getTime();
		if (Array.isArray(value)) {
			const extra = Object.keys(value).filter((k) => !/^\d+$/.test(k));
			return (
				'[' +
				value.map((x) => canon(x, seen)).join(',') +
				(Object.keys(value).length !== value.length
					? '|' + extra.map((k) => k + ':' + canon(value[k], seen)).join(',')
					: '') +
				']'
			);
		}
		if (value.constructor && value.constructor.name === 'Recordset') return 'RS{' + canon(value.data, seen) + '}';
		return (
			'{' +
			Object.keys(value)
				.map((k) => JSON.stringify(k) + ':' + canon(value[k], seen))
				.join(',') +
			'}'
		);
	} finally {
		seen.delete(value);
	}
}

function digest({ sql, params }) {
	let result;
	try {
		result = query(sql, params);
	} catch {
		return 'error';
	}
	return crypto.createHash('sha1').update(canon(result)).digest('hex').slice(0, 16);
}

function goldenMismatches({ seed, count, digests }, workloads) {
	return workloads(seed, count)
		.filter((workload, i) => ![].concat(digests[i]).includes(digest(workload)))
		.map((workload) => workload.sql);
}

const values = (sql, rows, column = 'v') => query(sql, [rows]).map((row) => row[column]);

describe('in-memory SQL engine', function () {
	describe('matches the golden results', function () {
		// Some workloads turn Dates into text, which depends on the time zone; the fixture was generated in UTC.
		let timeZone;
		before(function () {
			timeZone = process.env.TZ;
			process.env.TZ = 'UTC';
		});
		after(function () {
			if (timeZone === undefined) delete process.env.TZ;
			else process.env.TZ = timeZone;
		});

		it('for joined, filtered, grouped and sorted statements', function () {
			assert.deepStrictEqual(goldenMismatches(golden.joins, joinWorkloads), []);
		});

		it('for modifiers, set operations, window aggregates and subqueries', function () {
			assert.deepStrictEqual(goldenMismatches(golden.features, featureWorkloads), []);
		});

		it('for joins linked through WHERE', function () {
			assert.deepStrictEqual(goldenMismatches(golden.commaJoins, commaJoinWorkloads), []);
		});

		it('for GROUP BY ROLLUP, CUBE and GROUPING SETS', function () {
			assert.deepStrictEqual(goldenMismatches(golden.groupingSets, groupingSetWorkloads), []);
		});

		it('for equality joins whose ON calls a function', function () {
			assert.deepStrictEqual(goldenMismatches(golden.onFunctionJoins, onFunctionWorkloads), []);
		});
	});

	describe('legacy semantics', function () {
		it('compares = strictly and <> loosely', function () {
			const rows = [[1], ['1'], [2]];
			assert.deepStrictEqual(values('SELECT [0] AS [v] FROM ? AS t WHERE [0] = 1', rows), [1]);
			assert.deepStrictEqual(values('SELECT [0] AS [v] FROM ? AS t WHERE [0] <> 1', rows), [2]);
		});

		it('makes a comparison with a NULL, missing or NaN operand undefined', function () {
			const rows = [[null], [undefined], [NaN], [5]];
			assert.deepStrictEqual(values('SELECT [0] AS [v] FROM ? AS t WHERE [0] > 1', rows), [5]);
			assert.deepStrictEqual(values('SELECT [0] AS [v] FROM ? AS t WHERE [0] IS NULL', rows), [null, undefined]);
		});

		it('applies LIMIT only when it is not zero', function () {
			const rows = [[1], [2], [3]];
			assert.deepStrictEqual(values('SELECT [0] AS [v] FROM ? AS t LIMIT 0', rows), [1, 2, 3]);
			assert.deepStrictEqual(values('SELECT [0] AS [v] FROM ? AS t LIMIT 1 OFFSET 1', rows), [2]);
		});

		it('joins an equality ON by the text of its keys and fills an unmatched LEFT JOIN row', function () {
			const left = [[1], [2]];
			const right = [['1', 'one']];
			const rows = query('SELECT a.[0] AS [k], b.[1] AS [name] FROM ? AS a LEFT JOIN ? AS b ON a.[0] = b.[0]', [
				left,
				right,
			]);
			assert.deepStrictEqual(rows, [
				{ k: 1, name: 'one' },
				{ k: 2, name: undefined },
			]);
		});

		it('returns 0 for COUNT and SUM over no rows, and nothing for MIN', function () {
			assert.deepStrictEqual(query('SELECT COUNT(*) AS [c], SUM([0]) AS [s], MIN([0]) AS [m] FROM ? AS t', [[]]), [
				{ c: 0, s: 0, m: undefined },
			]);
		});

		it('evaluates the operand IFNULL and NULLIF repeat as often as AlaSQL did', function () {
			const reads = (fn) => {
				let n = 0;
				const row = {};
				Object.defineProperty(row, 0, { get: () => (n++, 5), enumerable: true });
				query(`SELECT ${fn}(t.[0], 3) AS v FROM ? AS t`, [[row]]);
				return n;
			};
			assert.strictEqual(reads('IFNULL'), 3);
			assert.strictEqual(reads('NULLIF'), 2);
		});

		it('reads JSON literal and subquery sources in FROM and JOIN', function () {
			const rows = [
				{ a: 1, b: 'x' },
				{ a: 2, b: 'y' },
			];
			assert.deepStrictEqual(query('SELECT 1 IN (SELECT 1 FROM @[1,2]) AS [func_val] FROM ?', [rows]), [
				{ func_val: true },
				{ func_val: true },
			]);
			assert.deepStrictEqual(query('SELECT * FROM @[{a: 5, b: 1}] AS x', [rows]), [{ a: 5, b: 1 }]);
			assert.deepStrictEqual(query('SELECT * FROM (SELECT t.a AS n, t.b AS m FROM ? AS t) AS z', [rows]), [
				{ n: 1, m: 'x' },
				{ n: 2, m: 'y' },
			]);
			assert.deepStrictEqual(
				query(
					'SELECT t.a AS v, s.c AS c FROM ? AS t LEFT JOIN (SELECT u.b AS b, COUNT(*) AS c FROM ? AS u GROUP BY u.b) AS s ON t.b = s.b',
					[rows, rows]
				),
				[
					{ v: 1, c: 1 },
					{ v: 2, c: 1 },
				]
			);
			assert.deepStrictEqual(query('SELECT COUNT(*) AS c FROM (SELECT t.a FROM ? AS t WHERE t.a > 1) AS z', [rows]), [
				{ c: 1 },
			]);
		});

		it('refuses a GROUP BY that expands to more than 4,096 grouping sets', function () {
			const columns = (n) => Array.from({ length: n }, (_, i) => `t.[${i}]`).join(', ');
			assert.strictEqual(query(`SELECT COUNT(*) AS c FROM ? AS t GROUP BY CUBE(${columns(12)})`, [[[1]]]).length, 4096);
			assert.throws(
				() => query(`SELECT COUNT(*) AS c FROM ? AS t GROUP BY CUBE(${columns(13)})`, [[[1]]]),
				/more than 4096 grouping sets/
			);
			assert.throws(
				() => query(`SELECT COUNT(*) AS c FROM ? AS t GROUP BY CUBE(${columns(7)}), CUBE(${columns(6)})`, [[[1]]]),
				/more than 4096 grouping sets/
			);
			const wide = Array.from({ length: 5000 }, () => 't.[0]').join(', ');
			assert.throws(() => query(`SELECT COUNT(*) AS c FROM ? AS t GROUP BY ROLLUP(${wide})`, [[[1]]]), /grouping sets/);
			assert.throws(
				() => query(`SELECT COUNT(*) AS c FROM ? AS t GROUP BY GROUPING SETS(${wide})`, [[[1]]]),
				/grouping sets/
			);
		});

		it('keeps an INDEX key that reads as __proto__ as an own key', function () {
			const index = query('SELECT INDEX [0], [1] FROM ? AS t', [
				[
					[['__proto__'], 1],
					['a', 2],
				],
			]);
			assert.ok(Object.hasOwn(index, '__proto__'));
			assert.strictEqual(index.a, 2);
			assert.strictEqual(Object.getPrototypeOf(index), Object.prototype);
		});

		it('counts a function call that takes no arguments', function () {
			assert.deepStrictEqual(query('SELECT COUNT(CURRENT_TIMESTAMP) AS n FROM ? AS t', [[[1], [2]]]), [{ n: 2 }]);
		});

		it('looks up the rows a WHERE equality links instead of trying every pair', function () {
			const left = Array.from({ length: 400 }, (_, i) => [i]);
			const right = Array.from({ length: 400 }, (_, i) => [i, 'r' + i]);
			let reads = 0;
			const counted = right.map(
				(row) => new Proxy(row, { get: (target, key) => (key === '0' && reads++, target[key]) })
			);
			const rows = query('SELECT a.[0] AS k, b.[1] AS v FROM ? AS a, ? AS b WHERE a.[0] = b.[0]', [left, counted]);
			assert.strictEqual(rows.length, 400);
			assert.deepStrictEqual(rows[7], { k: 7, v: 'r7' });
			assert.ok(reads < 5000, `read b.[0] ${reads} times`);
		});

		it('joins tables linked out of FROM order through a later table, and returns rows in FROM order', function () {
			const size = 300;
			const table = (offset) => Array.from({ length: size }, (_, i) => [(i * 7 + offset) % size, offset + i]);
			const [a, b, c] = [table(1), table(2), table(3)];
			let reads = 0;
			const counted = c.map((row) => new Proxy(row, { get: (target, key) => (key === '0' && reads++, target[key]) }));
			const rows = query(
				'SELECT a.[1] AS x, b.[1] AS y, c.[1] AS z FROM ? AS a, ? AS b, ? AS c WHERE a.[0] = c.[0] AND b.[0] = c.[0]',
				[a, b, counted]
			);
			assert.strictEqual(rows.length, size);
			const expected = [];
			for (const ra of a) {
				for (const rb of b) {
					for (const rc of c) if (ra[0] === rc[0] && rb[0] === rc[0]) expected.push({ x: ra[1], y: rb[1], z: rc[1] });
				}
			}
			assert.deepStrictEqual(rows, expected);
			assert.ok(reads < 10 * size, `read c.[0] ${reads} times`);
		});

		it('sorts falsy values as empty text', function () {
			const rows = [[0], [-1], [null], ['a']];
			assert.deepStrictEqual(values('SELECT [0] AS [v] FROM ? AS t ORDER BY [0]', rows), [-1, 0, null, 'a']);
		});

		it('compiles an expression to a function of its parameters', function () {
			const statement = compile('SELECT a + 1 AS [func_val] FROM ?');
			assert.deepStrictEqual(statement([[{ a: 41 }]]), [{ func_val: 42 }]);
		});

		it('groups, joins and deduplicates inherited names as ordinary values', function () {
			const rows = () => [
				['__proto__', 1],
				['constructor', 2],
				['__proto__', 3],
				['toString', 4],
			];
			assert.deepStrictEqual(query('SELECT [0] AS k, SUM([1]) AS s FROM ? AS t GROUP BY [0]', [rows()]), [
				{ k: '__proto__', s: 4 },
				{ k: 'constructor', s: 2 },
				{ k: 'toString', s: 4 },
			]);
			assert.deepStrictEqual(values('SELECT DISTINCT [0] AS v FROM ? AS t', rows()), [
				'__proto__',
				'constructor',
				'toString',
			]);
			assert.deepStrictEqual(query('SELECT COUNT(DISTINCT [0]) AS c FROM ? AS t', [rows()]), [{ c: 3 }]);
			assert.strictEqual(
				query('SELECT a.[1] AS v FROM ? AS a JOIN ? AS b ON a.[0] = b.[0]', [rows(), rows()]).length,
				6
			);
			assert.deepStrictEqual(Object.keys(Object.prototype), []);
			assert.strictEqual(typeof Object.prototype['SUM([1])'], 'undefined');
		});

		it('reads text in SUM, TOTAL and AVG as the number it spells, and any other value as AlaSQL did', function () {
			const one = (sql, column) => query(sql, [column.map((v) => [v])])[0];
			const all = 'SELECT SUM([0]) AS s, TOTAL([0]) AS t, AVG([0]) AS a FROM ? AS t';
			for (const column of [
				[1, '2', 3],
				[1, 3, '2'],
				['2', 1, 3],
				['1', '2', '3'],
			]) {
				assert.deepStrictEqual(one(all, column), { s: 6, t: 6, a: 2 });
			}
			assert.deepStrictEqual(one(all, [1, 'x', 3]), { s: 4, t: 4, a: 2 });
			assert.deepStrictEqual(one(all, ['x', 1, 3]), { s: 4, t: 4, a: 2 });
			// text that spells no number is skipped as a NULL is
			assert.deepStrictEqual(one(all, ['x', 'y']), one(all, [null, null]));
			assert.deepStrictEqual(one(all, ['7']), { s: 7, t: 7, a: 7 });
			// blank text is 0, as Number reads it
			assert.deepStrictEqual(one(all, [1, '', 3]), { s: 4, t: 4, a: 4 / 3 });
			// a literal operand is read the same way
			assert.deepStrictEqual(one("SELECT TOTAL('5') AS t, SUM('5') AS s FROM ? AS t", [1, 2, 3, 4]), { t: 20, s: 20 });
			// DISTINCT keys a number and the text that spells it as one value
			assert.deepStrictEqual(one('SELECT SUM(DISTINCT [0]) AS s, AVG(DISTINCT [0]) AS a FROM ? AS t', [1, '1', 2]), {
				s: 3,
				a: 1.5,
			});
			// what is not text is untouched: a Date restarts SUM and TOTAL and undoes AVG, a boolean adds as 0 or 1,
			// and TOTAL of nothing is 0
			assert.deepStrictEqual(one(all, [1, new Date(0), 3]), { s: 3, t: 3, a: undefined });
			assert.deepStrictEqual(one(all, [1, true, 3]), { s: 5, t: 5, a: 5 / 3 });
			assert.deepStrictEqual(one(all, [null, null]), { s: undefined, t: 0, a: undefined });
		});

		it('refuses to evaluate JavaScript', function () {
			assert.throws(() => query('SELECT ``1 + 1`` AS v'), /JavaScript expressions are not supported/);
		});
	});
});
