require('../testUtils');
const assert = require('node:assert');
const { parse: parseSql } = require('#src/sqlTranslator/parser/parser');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { evaluateSQL } = require('#src/sqlTranslator/index');
const { runWithOperationAuthorizationBypass } = require('#src/server/serverHelpers/operationAuthorizationState');
const mutation = require('#src/sqlEngine/executor/runMutation');
const { normalizeStatement, bind, buildLogicalPlan } = require('#src/sqlEngine/index');
const { optimize } = require('#src/sqlEngine/optimizer/optimize');
const { EngineUnsupportedError } = require('#src/sqlEngine/errors');
const { transaction } = require('#src/resources/transaction');
const configUtils = require('#src/config/configUtils');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');

const TABLE = 'test.SqlIlike';
const VALUES = {
	k1: 'Keep-1',
	k2: 'KEEP-2',
	k3: 'keep-3',
	d4: 'drop-4',
	d5: 'Drop-5',
	c6: 'Customer-A',
	c7: 'CUSTOMER-b',
	c8: 'customerX',
	s9: 'ΣΟΦΙΑ',
	// longer than the 256 units an index key keeps
	x1: '0'.repeat(256) + 'Abc',
	x2: '0'.repeat(256) + 'xyz',
	nul: null,
	omitted: undefined,
};
const SEED = Object.entries(VALUES).map(([id, value]) => {
	const record = { id, grp: 'g', tag: 'seed' };
	if (value !== undefined) record.name = record.plain = value;
	return record;
});
const ALL_IDS = SEED.map((record) => record.id).sort();
const sorted = (ids) => [...ids].sort();

const CASES = [
	{ where: "$ ILIKE 'keep%'", expected: ['k1', 'k2', 'k3'] },
	{ where: "$ ~~* 'KEEP%'", expected: ['k1', 'k2', 'k3'] },
	{ where: "$ NOT ILIKE 'keep%'", expected: ['c6', 'c7', 'c8', 'd4', 'd5', 's9', 'x1', 'x2'] },
	{ where: "$ !~~* 'keep%'", expected: ['c6', 'c7', 'c8', 'd4', 'd5', 's9', 'x1', 'x2'] },
	{ where: "$ not\n  ilike 'KEEP%'", expected: ['c6', 'c7', 'c8', 'd4', 'd5', 's9', 'x1', 'x2'] },
	// legacy's NOT of a LIKE is two-valued, for LIKE as for ILIKE, so it admits NULL and omitted values
	{
		where: "NOT ($ ILIKE 'keep%')",
		expected: ['c6', 'c7', 'c8', 'd4', 'd5', 's9', 'x1', 'x2'],
		legacy: ['c6', 'c7', 'c8', 'd4', 'd5', 'nul', 'omitted', 's9', 'x1', 'x2'],
	},
	{ where: "$ ILIKE 'keep-1'", expected: ['k1'] },
	{ where: "$ ILIKE '%P-5'", expected: ['d5'] },
	{ where: "$ ILIKE '%EP-%'", expected: ['k1', 'k2', 'k3'] },
	{ where: "$ ILIKE 'k_ep-%'", expected: ['k1', 'k2', 'k3'] },
	{ where: "$ ILIKE 'k!%ep%' ESCAPE '!'", expected: [] },
	{ where: "$ ILIKE 'σοφ%'", expected: ['s9'] },
	{ where: "$ ILIKE 'customer-%'", expected: ['c6', 'c7'] },
	{ where: "$ NOT ILIKE 'customer-%'", expected: ['c8', 'd4', 'd5', 'k1', 'k2', 'k3', 's9', 'x1', 'x2'] },
	{ where: "($ ILIKE 'keep%' OR $ = 'drop-4')", expected: ['d4', 'k1', 'k2', 'k3'] },
	{ where: "($ ILIKE 'customer-%' OR $ = 'drop-4')", expected: ['c6', 'c7', 'd4'] },
	{ where: "($ ILIKE '%EP-%' OR $ = 'drop-4')", expected: ['d4', 'k1', 'k2', 'k3'] },
	{ where: `$ ILIKE '${'0'.repeat(256)}a%'`, expected: ['x1'] },
	{ where: `$ ILIKE '${'0'.repeat(256)}ABC'`, expected: ['x1'] },
];

describe('SQL ILIKE, NOT ILIKE, ~~* and !~~* match case-insensitively on both engines', function () {
	this.timeout(120000);

	let T;
	let originalEngine;
	let originalAllowFullScan;

	before(async () => {
		setupTestDBPath();
		setMainIsWorker(true);
		originalEngine = process.env.HARPER_SQL_ENGINE;
		originalAllowFullScan = configUtils.getConfigValue(CONFIG_PARAMS.SQL_ALLOWFULLSCAN);
		mutation._setTransactionRunner(transaction);
		T = table({
			table: 'SqlIlike',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'grp', indexed: true },
				{ name: 'name', indexed: true, type: 'String' },
				{ name: 'plain', type: 'String' },
				{ name: 'tag' },
			],
		});
	});

	beforeEach(() => reseed());

	afterEach(() => {
		configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, originalAllowFullScan);
	});

	after(() => {
		mutation._setTransactionRunner(null);
		if (originalEngine === undefined) delete process.env.HARPER_SQL_ENGINE;
		else process.env.HARPER_SQL_ENGINE = originalEngine;
	});

	async function reseed() {
		await Promise.all(SEED.map((record) => T.put({ ...record })));
		if (T.indexingOperation) await T.indexingOperation;
	}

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

	function plansOnV2(where) {
		try {
			optimize(
				buildLogicalPlan(
					bind(normalizeStatement(parseSql(`SELECT id FROM ${TABLE} WHERE ${where}`).statements[0], 'select'), {})
				)
			);
			return true;
		} catch (error) {
			if (error instanceof EngineUnsupportedError) return false;
			throw error;
		}
	}

	async function storedTags() {
		const rows = {};
		for await (const record of T.search({ select: ['id', 'tag'] })) rows[record.id] = record.tag;
		return rows;
	}

	async function assertMatches(engine, where, expected) {
		await reseed();
		const selected = await sql(engine, `SELECT id FROM ${TABLE} WHERE ${where}`);
		assert.deepStrictEqual(sorted(selected.map((row) => row.id)), expected, `SELECT ${where}`);

		await reseed();
		const update = await sql(engine, `UPDATE ${TABLE} SET tag = 'hit' WHERE ${where}`);
		const tags = await storedTags();
		assert.deepStrictEqual(sorted(update.update_hashes), expected, `UPDATE ${where} reported`);
		assert.deepStrictEqual(sorted(Object.keys(tags).filter((id) => tags[id] === 'hit')), expected, `UPDATE ${where}`);

		await reseed();
		const removal = await sql(engine, `DELETE FROM ${TABLE} WHERE ${where}`);
		const survivors = Object.keys(await storedTags());
		assert.deepStrictEqual(sorted(removal.deleted_hashes), expected, `DELETE ${where} reported`);
		assert.deepStrictEqual(
			ALL_IDS.filter((id) => !survivors.includes(id)),
			expected,
			`DELETE ${where} stored`
		);
	}

	for (const { where, expected, legacy = expected } of CASES) {
		describe(where.replaceAll('$', 'name').replace(/\s+/g, ' '), () => {
			for (const engine of ['legacy', 'auto', 'new']) {
				it(`${engine}: beside an indexed driver, on an indexed and an unindexed column`, async () => {
					const rows = engine === 'legacy' ? legacy : expected;
					await assertMatches(engine, `grp = 'g' AND ${where.replaceAll('$', 'name')}`, rows);
					await assertMatches(engine, `grp = 'g' AND ${where.replaceAll('$', 'plain')}`, rows);
				});
			}

			it('auto: alone, on an indexed and an unindexed column', async () => {
				const rows = (column) => (plansOnV2(where.replaceAll('$', column)) ? expected : legacy);
				await assertMatches('auto', where.replaceAll('$', 'name'), rows('name'));
				await assertMatches('auto', where.replaceAll('$', 'plain'), rows('plain'));
			});

			it('new: alone, with full scans allowed', async () => {
				configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, true);
				await assertMatches('new', where.replaceAll('$', 'name'), expected);
				await assertMatches('new', where.replaceAll('$', 'plain'), expected);
			});
		});
	}

	describe('an ILIKE never drives the index; the rest of the statement must', () => {
		it('plans a lone ILIKE only when the same LIKE has no index driver either', () => {
			for (const where of ["name ILIKE 'keep%'", "name ~~* 'keep-1'", "(name ILIKE 'keep%' OR name = 'drop-4')"]) {
				assert.strictEqual(plansOnV2(where), false, where);
				assert.strictEqual(plansOnV2(where.replace(/ILIKE|~~\*/, 'LIKE')), true, where);
			}
			for (const where of ["name ILIKE '%ep%'", "name NOT ILIKE 'keep%'"]) {
				assert.strictEqual(plansOnV2(where), false, where);
				assert.strictEqual(plansOnV2(where.replace('ILIKE', 'LIKE')), false, where);
			}
		});

		it('runs on v2 under sql.engine new beside an index driver or a primary-key sort', async () => {
			for (const where of [
				"grp = 'g' AND name ILIKE 'keep%'",
				"(name ILIKE 'keep%' OR name = 'drop-4') AND grp = 'g'",
				"name ILIKE 'keep%' ORDER BY id",
			]) {
				assert.strictEqual(plansOnV2(where), true, where);
			}
			await assertMatches('new', "(name ~~* 'keep-1' OR name = 'drop-4') AND grp = 'g'", ['d4', 'k1']);
			// an OR holding an ILIKE is residual, so this one has no index driver
			const or = "((name ILIKE '%ep-%' AND grp = 'g') OR name = 'drop-4')";
			assert.strictEqual(plansOnV2(or), false);
			await assertMatches('auto', or, ['d4', 'k1', 'k2', 'k3']);
			await reseed();
			for (const [where, expected] of [
				["name ILIKE 'customer-%' ORDER BY id", ['c6', 'c7']],
				["name ILIKE 'keep%' ORDER BY id DESC LIMIT 2", ['k3', 'k2']],
			]) {
				const rows = await sql('new', `SELECT id FROM ${TABLE} WHERE ${where}`);
				assert.deepStrictEqual(
					rows.map((row) => row.id),
					expected,
					where
				);
			}
		});

		it('fails a lone ILIKE under sql.engine new with full scans off, and runs it on legacy under auto', async () => {
			await assert.rejects(sql('new', `SELECT id FROM ${TABLE} WHERE name ILIKE 'keep%'`), /no usable index/);
			const rows = await sql('auto', `SELECT id FROM ${TABLE} WHERE name ILIKE 'keep%'`);
			assert.deepStrictEqual(sorted(rows.map((row) => row.id)), ['k1', 'k2', 'k3']);
		});

		it('runs a lone ILIKE on v2 under auto with full scans allowed, where LIKE stays case-sensitive', async () => {
			const where = "name ILIKE 'KEEP%' OR name LIKE 'DROP%'";
			await assertMatches('legacy', where, ['d4', 'd5', 'k1', 'k2', 'k3']);
			configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, true);
			await assertMatches('auto', where, ['k1', 'k2', 'k3']);
			await assertMatches('new', where, ['k1', 'k2', 'k3']);
		});
	});

	describe('LIKE keeps its semantics', () => {
		it('v2 matches LIKE case-sensitively, legacy case-insensitively', async () => {
			for (const column of ['name', 'plain']) {
				const where = `grp = 'g' AND ${column} LIKE 'keep%'`;
				await assertMatches('new', where, ['k3']);
				await assertMatches('legacy', where, ['k1', 'k2', 'k3']);
				await assertMatches('new', `grp = 'g' AND ${column} ~~ 'keep%'`, ['k3']);
				await assertMatches('new', `grp = 'g' AND ${column} !~~ 'keep%'`, [
					'c6',
					'c7',
					'c8',
					'd4',
					'd5',
					'k1',
					'k2',
					's9',
					'x1',
					'x2',
				]);
			}
		});
	});

	it('matches characters outside the Basic Multilingual Plane, control characters and long values', async () => {
		const rows = [
			{ id: 'e1', grp: 'e', name: '\ud83d\ude00Keep' },
			{ id: 'e2', grp: 'e', name: '\ud83d\ude00drop' },
			{ id: 'e3', grp: 'e', name: 'ab\ud83d\ude00' },
			{ id: 'e4', grp: 'e', name: 'Nul\u0000' + 'x'.repeat(80) },
		];
		try {
			for (const row of rows) await T.put(row);
			for (const engine of ['new', 'legacy']) {
				const ids = async (where) =>
					sorted((await sql(engine, `SELECT id FROM ${TABLE} WHERE grp = 'e' AND ${where}`)).map((row) => row.id));
				assert.deepStrictEqual(await ids("name ILIKE '\ud83d\ude00KEEP%'"), ['e1'], engine);
				assert.deepStrictEqual(await ids("name ILIKE 'AB\ud83d%'"), ['e3'], engine);
				assert.deepStrictEqual(await ids("name NOT ILIKE '\ud83d\ude00k%'"), ['e2', 'e3', 'e4'], engine);
			}
			const v2 = await sql('new', `SELECT id FROM ${TABLE} WHERE grp = 'e' AND name ILIKE 'nul\u0000x%'`);
			assert.deepStrictEqual(
				v2.map((row) => row.id),
				['e4']
			);
		} finally {
			for (const row of rows) await T.delete(row.id);
		}
	});

	it('matches a column-valued ILIKE pattern case-insensitively on v2', async () => {
		await sql('new', `UPDATE ${TABLE} SET tag = 'KEEP%' WHERE grp = 'g'`);
		const rows = await sql('new', `SELECT id FROM ${TABLE} WHERE grp = 'g' AND name ILIKE tag`);
		assert.deepStrictEqual(sorted(rows.map((row) => row.id)), ['k1', 'k2', 'k3']);
		const negated = await sql('new', `SELECT id FROM ${TABLE} WHERE grp = 'g' AND name NOT ILIKE tag`);
		assert.deepStrictEqual(sorted(negated.map((row) => row.id)), ['c6', 'c7', 'c8', 'd4', 'd5', 's9', 'x1', 'x2']);
	});
});
