require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { evaluateSQL, convertSQLToAST } = require('#src/sqlTranslator/index');
const SelectValidator = require('#src/sqlTranslator/SelectValidator').default;
const SQLSearch = require('#src/dataLayer/SQLSearch').default;
const { EngineUnsupportedError } = require('#src/sqlEngine/errors');
const { ClientError } = require('#src/utility/errors/hdbError');
const { runWithOperationAuthorizationBypass } = require('#src/server/serverHelpers/operationAuthorizationState');
const configUtils = require('#src/config/configUtils');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');

const TABLE = 'test.SqlLegacyDistinctOrderLimit';
const SEED = [
	{ id: 'r1', tag: 'alpha', label: '  zebra  ', score: 10 },
	{ id: 'r2', tag: 'alpha', label: '  mango  ', score: 20 },
	{ id: 'r3', tag: 'alpha', label: '  delta  ', score: 30 },
	{ id: 'r4', tag: 'beta', label: '  beta   ', score: 40 },
	{ id: 'r5', tag: 'beta', label: '  gamma  ', score: 50 },
	{ id: 'r6', tag: 'gamma', label: '  apple  ', score: 60 },
];

const CASES = [
	[`SELECT DISTINCT tag FROM ${TABLE} ORDER BY tag LIMIT 2`, [{ tag: 'alpha' }, { tag: 'beta' }]],
	[`SELECT DISTINCT tag FROM ${TABLE} ORDER BY tag LIMIT 1 OFFSET 1`, [{ tag: 'beta' }]],
	[`SELECT DISTINCT tag FROM ${TABLE} ORDER BY tag LIMIT 2 OFFSET 2`, [{ tag: 'gamma' }]],
	[`SELECT DISTINCT tag FROM ${TABLE} ORDER BY tag LIMIT 2 OFFSET 5`, []],
	[`SELECT DISTINCT tag FROM ${TABLE} WHERE score > 15 ORDER BY tag LIMIT 2`, [{ tag: 'alpha' }, { tag: 'beta' }]],
	[
		`SELECT DISTINCT ON (tag) tag, id FROM ${TABLE} ORDER BY tag, score DESC LIMIT 2`,
		[
			{ tag: 'alpha', id: 'r3' },
			{ tag: 'beta', id: 'r5' },
		],
	],
	[
		`SELECT DISTINCT ON (tag) tag, id FROM ${TABLE} ORDER BY tag, score DESC LIMIT 2 OFFSET 1`,
		[
			{ tag: 'beta', id: 'r5' },
			{ tag: 'gamma', id: 'r6' },
		],
	],
	[
		`SELECT id, score AS s FROM ${TABLE} ORDER BY s DESC LIMIT 2`,
		[
			{ id: 'r6', s: 60 },
			{ id: 'r5', s: 50 },
		],
	],
	[
		`SELECT id, score AS [sort key] FROM ${TABLE} ORDER BY [sort key] DESC LIMIT 2`,
		[
			{ 'id': 'r6', 'sort key': 60 },
			{ 'id': 'r5', 'sort key': 50 },
		],
	],
	[
		`SELECT id, TRIM(label) AS u FROM ${TABLE} ORDER BY u LIMIT 2`,
		[
			{ id: 'r6', u: 'apple' },
			{ id: 'r4', u: 'beta' },
		],
	],
	[
		`SELECT id, score * 2 AS doubled FROM ${TABLE} ORDER BY doubled DESC LIMIT 2`,
		[
			{ id: 'r6', doubled: 120 },
			{ id: 'r5', doubled: 100 },
		],
	],
	[
		`SELECT id, UPPER(TRIM(label)) AS u FROM ${TABLE} ORDER BY u LIMIT 2`,
		[
			{ id: 'r6', u: 'APPLE' },
			{ id: 'r4', u: 'BETA' },
		],
	],
	[
		`SELECT id, UPPER(TRIM(label)) AS u FROM ${TABLE} ORDER BY u`,
		['r6', 'r4', 'r3', 'r5', 'r2', 'r1'].map((id) => ({
			id,
			u: SEED.find((row) => row.id === id)
				.label.trim()
				.toUpperCase(),
		})),
	],
	[`SELECT id FROM ${TABLE} ORDER BY score * 2 DESC LIMIT 2`, [{ id: 'r6' }, { id: 'r5' }]],
	[`SELECT id FROM ${TABLE} ORDER BY score * 2 DESC`, ['r6', 'r5', 'r4', 'r3', 'r2', 'r1'].map((id) => ({ id }))],
	[`SELECT id FROM ${TABLE} ORDER BY TRIM(label) LIMIT 2`, [{ id: 'r6' }, { id: 'r4' }]],
	[`SELECT id FROM ${TABLE} ORDER BY -score LIMIT 2`, [{ id: 'r6' }, { id: 'r5' }]],
	[
		`SELECT id FROM ${TABLE} ORDER BY CASE WHEN tag = 'beta' THEN 1 END DESC, id LIMIT 3`,
		[{ id: 'r4' }, { id: 'r5' }, { id: 'r1' }],
	],
	[
		`SELECT id, score * 2 AS d FROM ${TABLE} ORDER BY TRIM(label) LIMIT 2`,
		[
			{ id: 'r6', d: 120 },
			{ id: 'r4', d: 80 },
		],
	],
	[
		`SELECT id, tag FROM ${TABLE} ORDER BY tag DESC, score * -1 LIMIT 3`,
		[
			{ id: 'r6', tag: 'gamma' },
			{ id: 'r5', tag: 'beta' },
			{ id: 'r4', tag: 'beta' },
		],
	],
	[
		`SELECT id, score AS s FROM ${TABLE} ORDER BY s * -1 LIMIT 2`,
		[
			{ id: 'r6', s: 60 },
			{ id: 'r5', s: 50 },
		],
	],
	[
		`SELECT t.id, t.score AS s FROM ${TABLE} AS t ORDER BY t.s * -1 LIMIT 2`,
		[
			{ id: 'r6', s: 60 },
			{ id: 'r5', s: 50 },
		],
	],
	[
		`SELECT id, TRIM(label) AS u FROM ${TABLE} ORDER BY UPPER(u) LIMIT 2`,
		[
			{ id: 'r6', u: 'apple' },
			{ id: 'r4', u: 'beta' },
		],
	],
	[
		`SELECT tag, COUNT(*) AS c FROM ${TABLE} GROUP BY tag ORDER BY COUNT(*) LIMIT 2`,
		[
			{ tag: 'gamma', c: 1 },
			{ tag: 'beta', c: 2 },
		],
	],
	[
		`SELECT tag, COUNT(*) AS c FROM ${TABLE} GROUP BY tag HAVING COUNT(*) > 0 ORDER BY COUNT(*) LIMIT 2`,
		[
			{ tag: 'gamma', c: 1 },
			{ tag: 'beta', c: 2 },
		],
	],
	[`SELECT ROUND(AVG(score)) AS a FROM ${TABLE} LIMIT 1`, [{ a: 35 }]],
	[`SELECT COUNT(*) * 2 AS d FROM ${TABLE} LIMIT 1`, [{ d: 12 }]],
	[
		`SELECT tag, COUNT(*) AS c FROM ${TABLE} GROUP BY tag ORDER BY c * 1 LIMIT 2`,
		[
			{ tag: 'gamma', c: 1 },
			{ tag: 'beta', c: 2 },
		],
	],
];

describe('legacy SQL: DISTINCT and computed ORDER BY with LIMIT', function () {
	this.timeout(120000);

	let originalEngine;
	let originalAllowFullScan;

	before(async () => {
		setupTestDBPath();
		setMainIsWorker(true);
		originalEngine = process.env.HARPER_SQL_ENGINE;
		originalAllowFullScan = configUtils.getConfigValue(CONFIG_PARAMS.SQL_ALLOWFULLSCAN);
		configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, false);
		const T = table({
			table: 'SqlLegacyDistinctOrderLimit',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'tag' }, { name: 'label' }, { name: 'score' }],
		});
		await Promise.all(SEED.map((record) => T.put({ ...record })));
	});

	after(() => {
		if (originalEngine === undefined) delete process.env.HARPER_SQL_ENGINE;
		else process.env.HARPER_SQL_ENGINE = originalEngine;
		configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, originalAllowFullScan);
	});

	function sql(engine, text) {
		process.env.HARPER_SQL_ENGINE = engine;
		return runWithOperationAuthorizationBypass(
			true,
			() =>
				new Promise((resolve, reject) =>
					evaluateSQL({ sql: text, hdb_user: { username: 'test' } }, (error, result) =>
						error ? reject(error) : resolve(result)
					)
				)
		);
	}

	for (const engine of ['legacy', 'auto']) {
		for (const [text, expected] of CASES) {
			it(`${engine}: ${text}`, async () => {
				assert.deepStrictEqual(await sql(engine, text), expected);
			});
		}
	}

	it('runs every case on the legacy engine under auto', async () => {
		for (const [text] of CASES) {
			await assert.rejects(sql('new', text), EngineUnsupportedError, text);
		}
	});

	it('refuses an ORDER BY aggregate that the select list does not have', async () => {
		for (const engine of ['legacy', 'auto']) {
			for (const query of [
				`SELECT tag FROM ${TABLE} GROUP BY tag ORDER BY COUNT(*) LIMIT 2`,
				`SELECT tag FROM ${TABLE} GROUP BY tag ORDER BY COUNT(*) * -1 LIMIT 2`,
				`SELECT tag FROM ${TABLE} GROUP BY tag HAVING COUNT(*) > 0 ORDER BY COUNT(*) LIMIT 2`,
				`SELECT id FROM ${TABLE} ORDER BY COUNT(*) OVER (PARTITION BY tag) LIMIT 2`,
			]) {
				await assert.rejects(
					sql(engine, query),
					(error) =>
						error instanceof ClientError &&
						error.message === 'An aggregate in ORDER BY must also be in the select list',
					`${engine}: ${query}`
				);
			}
		}
	});

	it('returns two distinct tags for DISTINCT with LIMIT and no ORDER BY', async () => {
		for (const engine of ['legacy', 'auto']) {
			const tags = (await sql(engine, `SELECT DISTINCT tag FROM ${TABLE} LIMIT 2`)).map((row) => row.tag);
			assert.strictEqual(new Set(tags).size, 2, `${engine}: ${tags}`);
		}
	});

	it('drops a row that is gone when the final pass reads it, instead of failing the query', async () => {
		const Expiring = table({
			table: 'SqlLegacyDistinctOrderLimitExpiring',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'tag' },
				{ name: 'secret' },
				{ name: 'expiresAt', expiresAt: true, indexed: true },
			],
		});
		const future = Date.now() + 600_000;
		await Expiring.put('live1', { id: 'live1', tag: 'a', secret: 's1', expiresAt: future });
		await Expiring.put('live2', { id: 'live2', tag: 'b', secret: 's2', expiresAt: future });
		async function expireOne() {
			await Expiring.put('gone', { id: 'gone', tag: 'c', secret: 's3', expiresAt: Date.now() - 10_000 });
			const scanned = [];
			for await (const row of Expiring.search({ select: ['id'] })) scanned.push(row.id);
			assert.ok(scanned.includes('gone'), 'the expired row is still visible to a scan');
		}
		await expireOne();
		assert.deepStrictEqual(
			await sql(
				'legacy',
				'SELECT DISTINCT tag, secret FROM test.SqlLegacyDistinctOrderLimitExpiring ORDER BY tag LIMIT 2'
			),
			[
				{ tag: 'a', secret: 's1' },
				{ tag: 'b', secret: 's2' },
			]
		);
		await expireOne();
		await assert.rejects(
			sql('legacy', 'SELECT id, secret FROM test.SqlLegacyDistinctOrderLimitExpiring ORDER BY tag DESC LIMIT 1'),
			{ message: 'There was a problem performing this search. Please check the logs and try again.' }
		);
		await expireOne();
		assert.deepStrictEqual(
			await sql('legacy', 'SELECT id, secret FROM test.SqlLegacyDistinctOrderLimitExpiring ORDER BY tag LIMIT 0'),
			[
				{ id: 'live1', secret: 's1' },
				{ id: 'live2', secret: 's2' },
			]
		);
	});

	describe('rows the final pass receives', () => {
		async function search(text) {
			const validated = new SelectValidator(convertSQLToAST(text).ast.statements[0]);
			validated.validate();
			const sqlSearch = new SQLSearch(validated.statement, validated.attributes);
			const rows = await sqlSearch.search();
			const [tableData] = Object.values(sqlSearch.data);
			const finalPassRows = Object.keys(tableData.__mergedData).length;
			return { rows, finalPassRows };
		}

		for (const [text, expected] of [
			[
				`SELECT id, score FROM ${TABLE} ORDER BY score DESC LIMIT 2`,
				[
					{ id: 'r6', score: 60 },
					{ id: 'r5', score: 50 },
				],
			],
			[
				`SELECT id, score AS s FROM ${TABLE} ORDER BY s DESC LIMIT 2`,
				[
					{ id: 'r6', s: 60 },
					{ id: 'r5', s: 50 },
				],
			],
			[
				`SELECT t.id, t.score AS s FROM ${TABLE} AS t ORDER BY s DESC LIMIT 2`,
				[
					{ id: 'r6', s: 60 },
					{ id: 'r5', s: 50 },
				],
			],
			[`SELECT id FROM ${TABLE} ORDER BY tag DESC, id LIMIT 2`, [{ id: 'r6' }, { id: 'r4' }]],
			[
				`SELECT t.id, t.label AS score FROM ${TABLE} AS t ORDER BY score DESC, t.score DESC LIMIT 1`,
				[{ id: 'r1', score: '  zebra  ' }],
			],
			[
				`SELECT id, score AS [SqlLegacyDistinctOrderLimit.id] FROM ${TABLE} ORDER BY [SqlLegacyDistinctOrderLimit.id] DESC LIMIT 2`,
				[
					{ 'id': 'r6', 'SqlLegacyDistinctOrderLimit.id': 60 },
					{ 'id': 'r5', 'SqlLegacyDistinctOrderLimit.id': 50 },
				],
			],
			[
				`SELECT id, score AS [sort key] FROM ${TABLE} ORDER BY [sort key] DESC LIMIT 2`,
				[
					{ 'id': 'r6', 'sort key': 60 },
					{ 'id': 'r5', 'sort key': 50 },
				],
			],
			[
				`SELECT id, score FROM ${TABLE} ORDER BY score LIMIT 2 OFFSET 1`,
				[
					{ id: 'r2', score: 20 },
					{ id: 'r3', score: 30 },
				],
			],
		]) {
			it(`keeps the first-pass limit: ${text}`, async () => {
				const { rows, finalPassRows } = await search(text);
				assert.deepStrictEqual(rows, expected);
				assert.strictEqual(finalPassRows, expected.length);
			});
		}

		it('keeps the first-pass limit with no ORDER BY', async () => {
			const { rows, finalPassRows } = await search(`SELECT id, label FROM ${TABLE} LIMIT 2`);
			assert.strictEqual(rows.length, 2);
			assert.strictEqual(finalPassRows, 2);
		});

		for (const text of [
			`SELECT DISTINCT tag FROM ${TABLE} ORDER BY tag LIMIT 2`,
			`SELECT DISTINCT ON (tag) tag, id FROM ${TABLE} ORDER BY tag LIMIT 2`,
			`SELECT id, TRIM(label) AS u FROM ${TABLE} ORDER BY u LIMIT 2`,
			`SELECT id FROM ${TABLE} ORDER BY score * 2 DESC LIMIT 2`,
		]) {
			it(`hands every row to the final pass: ${text}`, async () => {
				const { rows, finalPassRows } = await search(text);
				assert.strictEqual(rows.length, 2);
				assert.strictEqual(finalPassRows, SEED.length);
			});
		}
	});
});
