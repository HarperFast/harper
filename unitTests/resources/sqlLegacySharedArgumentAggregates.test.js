require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { evaluateSQL, convertSQLToAST } = require('#src/sqlTranslator/index');
const { astStates } = require('#src/utility/common_utils');
const SelectValidator = require('#src/sqlTranslator/SelectValidator').default;
const { runWithOperationAuthorizationBypass } = require('#src/server/serverHelpers/operationAuthorizationState');
const configUtils = require('#src/config/configUtils');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');

const TABLE = 'test.SqlLegacySharedArgumentAggregates';
const SEED = [
	{ id: 'r1', tag: 'alpha', score: 10 },
	{ id: 'r2', tag: 'alpha', score: 20 },
	{ id: 'r3', tag: 'alpha', score: 30 },
	{ id: 'r4', tag: 'beta', score: 40 },
	{ id: 'r5', tag: 'beta', score: 50 },
	{ id: 'r6', tag: 'gamma', score: 60 },
];

// No WHERE clause: with sql.allowFullScan off, the new engine refuses the scan and `auto` runs these on legacy.
const CASES = [
	[`SELECT MEDIAN(score) AS m FROM ${TABLE}`, [{ m: 35 }]],
	[`SELECT MEAN(score) AS m FROM ${TABLE}`, [{ m: 35 }]],
	[`SELECT MAD(score) AS m FROM ${TABLE}`, [{ m: 15 }]],
	[`SELECT PROD(score) AS m FROM ${TABLE}`, [{ m: 720000000 }]],
	[`SELECT MODE(tag) AS m FROM ${TABLE}`, [{ m: ['alpha'] }]],
	[
		`SELECT tag, MEDIAN(score) AS m FROM ${TABLE} GROUP BY tag ORDER BY tag`,
		[
			{ tag: 'alpha', m: 20 },
			{ tag: 'beta', m: 45 },
			{ tag: 'gamma', m: 60 },
		],
	],
];

describe('legacy SQL: aggregates whose argument the parser shares between two fields', function () {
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
			table: 'SqlLegacySharedArgumentAggregates',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'tag' }, { name: 'score' }],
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

	it('the parser shares the argument node, and astStates enters it once', () => {
		const statement = convertSQLToAST(`SELECT MEDIAN(score) FROM ${TABLE}`).ast.statements[0];
		const column = statement.columns[0];
		assert.strictEqual(column.expression, column.args[0]);
		let visits = 0;
		for (const { node } of astStates(statement.columns)) {
			if (node === column.expression) visits++;
		}
		assert.strictEqual(visits, 1);
	});

	it('does not expand a `*` that is the argument of a named aggregate', () => {
		const statement = convertSQLToAST(`SELECT MODE(*) AS m FROM ${TABLE}`).ast.statements[0];
		const validator = new SelectValidator(statement);
		validator.validate();
		assert.strictEqual(validator.statement.columns.length, 1);
	});
});
