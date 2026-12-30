'use strict';

require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { RequestTarget } = require('#src/resources/RequestTarget');
const { searchByConditions, searchByValue } = require('#src/dataLayer/search');
const { evaluateSQL } = require('#src/sqlTranslator/index');
const { runWithOperationAuthorizationBypass } = require('#src/server/serverHelpers/operationAuthorizationState');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');

async function collectIds(iterable) {
	const ids = [];
	for await (const row of iterable) ids.push(row.id);
	return ids;
}

async function runSqlIds(statement) {
	const rows = await runWithOperationAuthorizationBypass(
		true,
		() =>
			new Promise((resolve, reject) =>
				evaluateSQL({ sql: statement, hdb_user: { username: 'test' } }, (error, result) =>
					error ? reject(error) : resolve(result)
				)
			)
	);
	return rows.map((row) => row.id);
}

describe('reverse primary-key range bounds', function () {
	let StringTable;
	let IntTable;

	const STRING_ROWS = ['a', 'b', 'ba', 'c', 'd'];
	const INT_ROWS = [1, 2, 3, 4, 5];

	before(async function () {
		setupTestDBPath();
		setMainIsWorker(true);
		StringTable = table({
			table: 'ReversePrimaryBoundsString',
			database: 'test',
			schemaDefined: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'String' },
				{ name: 'label', type: 'String' },
			],
		});
		IntTable = table({
			table: 'ReversePrimaryBoundsInt',
			database: 'test',
			schemaDefined: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'Int' },
				{ name: 'label', type: 'String' },
			],
		});
		for (const id of STRING_ROWS) await StringTable.put({ id, label: `v-${id}` });
		for (const id of INT_ROWS) await IntTable.put({ id, label: `v-${id}` });
	});

	after(async function () {
		await StringTable?.dropTable();
		await IntTable?.dropTable();
	});

	describe('String primary key comparators (rows equal to bounds and prefix successor)', function () {
		const cases = [
			['lt', 'c', ['a', 'b', 'ba']],
			['le', 'c', ['a', 'b', 'ba', 'c']],
			['gt', 'b', ['ba', 'c', 'd']],
			['ge', 'b', ['b', 'ba', 'c', 'd']],
			['starts_with', 'b', ['b', 'ba']],
			['gele', ['b', 'c'], ['b', 'ba', 'c']],
			['between', ['b', 'c'], ['b', 'ba', 'c']],
			['gelt', ['b', 'c'], ['b', 'ba']],
			['gtle', ['b', 'c'], ['ba', 'c']],
			['gtlt', ['b', 'c'], ['ba']],
		];

		for (const [comparator, value, expectedAsc] of cases) {
			const expectedDesc = [...expectedAsc].reverse();

			it(`${comparator} descending is the exact reverse of ascending`, async function () {
				const asc = await collectIds(
					StringTable.search({
						conditions: [{ attribute: 'id', comparator, value }],
						select: ['id'],
					})
				);
				assert.deepStrictEqual(asc, expectedAsc, `${comparator} ascending`);

				const descSort = await collectIds(
					StringTable.search({
						conditions: [{ attribute: 'id', comparator, value }],
						sort: { attribute: 'id', descending: true },
						select: ['id'],
					})
				);
				assert.deepStrictEqual(descSort, expectedDesc, `${comparator} sort(-id)`);

				const descReverse = await collectIds(
					StringTable.search({
						conditions: [{ attribute: 'id', comparator, value }],
						reverse: true,
						select: ['id'],
					})
				);
				assert.deepStrictEqual(descReverse, expectedDesc, `${comparator} reverse: true`);

				const descCondition = await collectIds(
					StringTable.search({
						conditions: [{ attribute: 'id', comparator, value, descending: true }],
						select: ['id'],
					})
				);
				assert.deepStrictEqual(descCondition, expectedDesc, `${comparator} condition.descending`);
			});
		}

		it('REST FIQL queries and keyset pagination with sort(-id) honor reverse bounds', async function () {
			assert.deepStrictEqual(await collectIds(StringTable.search(new RequestTarget('?id=lt=c&sort(-id)'))), [
				'ba',
				'b',
				'a',
			]);
			assert.deepStrictEqual(await collectIds(StringTable.search(new RequestTarget('?id=ge=b&sort(-id)'))), [
				'd',
				'c',
				'ba',
				'b',
			]);
			assert.deepStrictEqual(await collectIds(StringTable.search(new RequestTarget('?id=sw=b&sort(-id)'))), [
				'ba',
				'b',
			]);

			// Keyset pagination walking backwards by id=lt=<cursor>&sort(-id) must not repeat cursors
			const page1 = await collectIds(StringTable.search(new RequestTarget('?sort(-id)&limit(2)')));
			assert.deepStrictEqual(page1, ['d', 'c']);
			const page2 = await collectIds(
				StringTable.search(new RequestTarget(`?id=lt=${page1.at(-1)}&sort(-id)&limit(2)`))
			);
			assert.deepStrictEqual(page2, ['ba', 'b']);
			const page3 = await collectIds(
				StringTable.search(new RequestTarget(`?id=lt=${page2.at(-1)}&sort(-id)&limit(2)`))
			);
			assert.deepStrictEqual(page3, ['a']);
		});
	});

	describe('Int primary key comparators', function () {
		const cases = [
			['lt', 4, [1, 2, 3]],
			['le', 4, [1, 2, 3, 4]],
			['gt', 2, [3, 4, 5]],
			['ge', 2, [2, 3, 4, 5]],
			['gele', [2, 4], [2, 3, 4]],
			['between', [2, 4], [2, 3, 4]],
			['gelt', [2, 4], [2, 3]],
			['gtle', [2, 4], [3, 4]],
			['gtlt', [2, 4], [3]],
		];

		for (const [comparator, value, expectedAsc] of cases) {
			const expectedDesc = [...expectedAsc].reverse();

			it(`${comparator} descending is the exact reverse of ascending`, async function () {
				const asc = await collectIds(
					IntTable.search({
						conditions: [{ attribute: 'id', comparator, value }],
						select: ['id'],
					})
				);
				assert.deepStrictEqual(asc, expectedAsc, `${comparator} ascending`);

				const descSort = await collectIds(
					IntTable.search({
						conditions: [{ attribute: 'id', comparator, value }],
						sort: { attribute: 'id', descending: true },
						select: ['id'],
					})
				);
				assert.deepStrictEqual(descSort, expectedDesc, `${comparator} sort(-id)`);

				const descReverse = await collectIds(
					IntTable.search({
						conditions: [{ attribute: 'id', comparator, value }],
						reverse: true,
						select: ['id'],
					})
				);
				assert.deepStrictEqual(descReverse, expectedDesc, `${comparator} reverse: true`);
			});
		}
	});

	describe('operations API reverse option', function () {
		it('search_by_conditions honors reverse: true on String and Int primary keys', async function () {
			const stringCases = [
				['less_than', 'c', ['ba', 'b', 'a']],
				['less_than_equal', 'c', ['c', 'ba', 'b', 'a']],
				['greater_than', 'b', ['d', 'c', 'ba']],
				['greater_than_equal', 'b', ['d', 'c', 'ba', 'b']],
				['starts_with', 'b', ['ba', 'b']],
				['between', ['b', 'c'], ['c', 'ba', 'b']],
			];
			for (const [search_type, search_value, expected] of stringCases) {
				const rows = await collectIds(
					await searchByConditions({
						database: 'test',
						table: 'ReversePrimaryBoundsString',
						conditions: [{ search_attribute: 'id', search_type, search_value }],
						get_attributes: ['id'],
						reverse: true,
					})
				);
				assert.deepStrictEqual(rows, expected, `String search_by_conditions ${search_type}`);
			}

			const intCases = [
				['less_than', 4, [3, 2, 1]],
				['greater_than_equal', 2, [5, 4, 3, 2]],
				['between', [2, 4], [4, 3, 2]],
			];
			for (const [search_type, search_value, expected] of intCases) {
				const rows = await collectIds(
					await searchByConditions({
						database: 'test',
						table: 'ReversePrimaryBoundsInt',
						conditions: [{ search_attribute: 'id', search_type, search_value }],
						get_attributes: ['id'],
						reverse: true,
					})
				);
				assert.deepStrictEqual(rows, expected, `Int search_by_conditions ${search_type}`);
			}
		});

		it('search_by_value honors reverse: true on prefix primary-key searches', async function () {
			const asc = await searchByValue({
				database: 'test',
				table: 'ReversePrimaryBoundsString',
				search_attribute: 'id',
				search_value: 'b*',
				get_attributes: ['id'],
				reverse: false,
			});
			assert.deepStrictEqual(
				asc.map((row) => row.id),
				['b', 'ba']
			);

			const desc = await searchByValue({
				database: 'test',
				table: 'ReversePrimaryBoundsString',
				search_attribute: 'id',
				search_value: 'b*',
				get_attributes: ['id'],
				reverse: true,
			});
			assert.deepStrictEqual(
				desc.map((row) => row.id),
				['ba', 'b']
			);
		});
	});

	describe('SQL ORDER BY id DESC with bounds', function () {
		const sqlStringCases = [
			["id < 'c'", ['ba', 'b', 'a']],
			["id <= 'c'", ['c', 'ba', 'b', 'a']],
			["id > 'b'", ['d', 'c', 'ba']],
			["id >= 'b'", ['d', 'c', 'ba', 'b']],
			["id >= 'b' AND id < 'c'", ['ba', 'b']],
			["id > 'b' AND id <= 'c'", ['c', 'ba']],
			["id >= 'b' AND id <= 'c'", ['c', 'ba', 'b']],
			["id > 'b' AND id < 'c'", ['ba']],
		];

		for (const [where, expected] of sqlStringCases) {
			it(`String WHERE ${where} ORDER BY id DESC`, async function () {
				const actual = await runSqlIds(
					`SELECT id FROM test.ReversePrimaryBoundsString WHERE ${where} ORDER BY id DESC`
				);
				assert.deepStrictEqual(actual, expected);
			});
		}

		const sqlIntCases = [
			['id < 4', [3, 2, 1]],
			['id >= 2', [5, 4, 3, 2]],
			['id >= 2 AND id < 4', [3, 2]],
			['id > 2 AND id <= 4', [4, 3]],
			['id >= 2 AND id <= 4', [4, 3, 2]],
			['id > 2 AND id < 4', [3]],
		];

		for (const [where, expected] of sqlIntCases) {
			it(`Int WHERE ${where} ORDER BY id DESC`, async function () {
				const actual = await runSqlIds(`SELECT id FROM test.ReversePrimaryBoundsInt WHERE ${where} ORDER BY id DESC`);
				assert.deepStrictEqual(actual, expected);
			});
		}
	});

	describe('DELETE by query with sort(-id)', function () {
		let DeleteStringTable;
		let DeleteIntTable;

		before(function () {
			DeleteStringTable = table({
				table: 'ReversePrimaryBoundsDeleteString',
				database: 'test',
				schemaDefined: true,
				attributes: [{ name: 'id', isPrimaryKey: true, type: 'String' }],
			});
			DeleteIntTable = table({
				table: 'ReversePrimaryBoundsDeleteInt',
				database: 'test',
				schemaDefined: true,
				attributes: [{ name: 'id', isPrimaryKey: true, type: 'Int' }],
			});
		});

		after(async function () {
			await DeleteStringTable?.dropTable();
			await DeleteIntTable?.dropTable();
		});

		async function reseed(targetTable, rows) {
			for await (const existing of targetTable.search({ select: ['id'] })) {
				await targetTable.delete(existing.id);
			}
			for (const id of rows) await targetTable.put({ id });
		}

		it('DELETE ?id=lt=c&sort(-id) keeps c and d', async function () {
			await reseed(DeleteStringTable, STRING_ROWS);
			await DeleteStringTable.delete(new RequestTarget('?id=lt=c&sort(-id)'));
			const remaining = await collectIds(DeleteStringTable.search({ select: ['id'] }));
			assert.deepStrictEqual(remaining, ['c', 'd']);
		});

		it('DELETE ?id=ge=b&sort(-id) deletes b and keeps only a', async function () {
			await reseed(DeleteStringTable, STRING_ROWS);
			await DeleteStringTable.delete(new RequestTarget('?id=ge=b&sort(-id)'));
			const remaining = await collectIds(DeleteStringTable.search({ select: ['id'] }));
			assert.deepStrictEqual(remaining, ['a']);
		});

		it('DELETE ?id=sw=b&sort(-id) deletes b and ba and keeps a, c, d', async function () {
			await reseed(DeleteStringTable, STRING_ROWS);
			await DeleteStringTable.delete(new RequestTarget('?id=sw=b&sort(-id)'));
			const remaining = await collectIds(DeleteStringTable.search({ select: ['id'] }));
			assert.deepStrictEqual(remaining, ['a', 'c', 'd']);
		});

		it('DELETE ?id=lt=4&sort(-id) on Int primary keys keeps 4 and 5', async function () {
			await reseed(DeleteIntTable, INT_ROWS);
			await DeleteIntTable.delete(new RequestTarget('?id=lt=4&sort(-id)'));
			const remaining = await collectIds(DeleteIntTable.search({ select: ['id'] }));
			assert.deepStrictEqual(remaining, [4, 5]);
		});
	});

	describe('primaryStore.getRange and getKeys reverse contracts', function () {
		it('keeps reverse reads with no flags unchanged and does not mutate caller options', function () {
			const noFlagsBounded = Object.freeze({ start: 'c', end: 'a', reverse: true });
			const boundedKeys = [...StringTable.primaryStore.getRange(noFlagsBounded)].map((entry) => entry.key);
			assert.deepStrictEqual(boundedKeys, ['c', 'ba', 'b']);

			const noFlagsFull = Object.freeze({ reverse: true, end: true });
			const fullKeys = [...StringTable.primaryStore.getRange(noFlagsFull)].map((entry) => entry.key);
			assert.deepStrictEqual(fullKeys, ['d', 'c', 'ba', 'b', 'a']);

			const noFlagsGetKeys = [...StringTable.primaryStore.getKeys({ ...noFlagsBounded })];
			assert.deepStrictEqual(noFlagsGetKeys, ['c', 'ba', 'b']);
		});

		it('matches lmdb-js reverse flag combinations on primaryStore.getRange and getKeys', function () {
			const flagMatrix = [
				[{}, ['c', 'ba']],
				[{ exclusiveStart: false, inclusiveEnd: false }, ['c', 'ba']],
				[{ exclusiveStart: true, inclusiveEnd: false }, ['ba']],
				[{ exclusiveStart: false, inclusiveEnd: true }, ['c', 'ba', 'b']],
				[{ exclusiveStart: true, inclusiveEnd: true }, ['ba', 'b']],
				[{ exclusiveStart: true }, ['ba']],
				[{ exclusiveStart: false }, ['c', 'ba']],
				[{ inclusiveEnd: true }, ['c', 'ba', 'b']],
				[{ inclusiveEnd: false }, ['c', 'ba']],
			];
			for (const [flags, expected] of flagMatrix) {
				const rangeOpts = Object.freeze({ start: 'c', end: 'b', reverse: true, ...flags });
				const rangeKeys = [...StringTable.primaryStore.getRange(rangeOpts)].map((entry) => entry.key);
				assert.deepStrictEqual(rangeKeys, expected, `getRange ${JSON.stringify(flags)}`);

				const keysOpts = { start: 'c', end: 'b', reverse: true, ...flags };
				const keys = [...StringTable.primaryStore.getKeys(keysOpts)];
				assert.deepStrictEqual(keys, expected, `getKeys ${JSON.stringify(flags)}`);
			}
		});

		it('translates reverse bounds on RocksDB estimateCount and createCountEstimator without mutating options', function () {
			if (typeof StringTable.primaryStore.estimateCount !== 'function') return this.skip();
			const store = StringTable.primaryStore.store;
			const originalEstimateCount = store.estimateCount;
			const seen = [];
			store.estimateCount = function (options) {
				seen.push({
					exclusiveStart: options?.exclusiveStart,
					inclusiveEnd: options?.inclusiveEnd,
					reverse: options?.reverse,
				});
				return originalEstimateCount.call(this, options);
			};
			try {
				// Use asymmetric flags so plain in-place negation (false/true) cannot pass for crossing (true/false).
				const upperExcludedOnly = Object.freeze({
					start: 'c',
					end: 'b',
					reverse: true,
					exclusiveStart: true,
				});
				const estimate = StringTable.primaryStore.estimateCount(upperExcludedOnly);
				assert.strictEqual(typeof estimate.count, 'number');
				assert.deepStrictEqual(seen[0], { exclusiveStart: true, inclusiveEnd: false, reverse: true });

				const lowerIncludedOnly = Object.freeze({
					start: 'c',
					end: 'b',
					reverse: true,
					inclusiveEnd: true,
				});
				const estimator = StringTable.primaryStore.createCountEstimator(lowerIncludedOnly);
				const estimatorResult = estimator.estimate();
				assert.strictEqual(typeof estimatorResult.count, 'number');
				assert.deepStrictEqual(seen[1], { exclusiveStart: false, inclusiveEnd: true, reverse: undefined });
			} finally {
				store.estimateCount = originalEstimateCount;
			}
		});
	});
});
