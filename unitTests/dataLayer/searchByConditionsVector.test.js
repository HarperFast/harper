'use strict';

const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { searchByConditions } = require('#src/dataLayer/search');

// distances from TARGET, cosine: a 0.005, b 0.025, c 0.9, d 1; euclidean (squared): a 0.01, b 0.05, c 1.81, d 2.01
const VECTORS = { a: [1, 0, 0], b: [0.9, 0.3, 0], c: [0, 1, 0], d: [0, 0, 1] };
const TARGET = [1, 0.1, 0];

async function fromAsync(results) {
	const found = [];
	for await (const row of await results) found.push(row);
	return found;
}

async function ids(results) {
	const found = [];
	for await (const row of await results) found.push(row.id);
	return found.sort();
}

describe('search_by_conditions on a vector index', () => {
	let Vectors;
	const request = (fields) => ({
		operation: 'search_by_conditions',
		database: 'test',
		table: 'SearchByConditionsVector',
		get_attributes: ['id'],
		...fields,
	});
	const threshold = (fields) => ({ attribute: 'vec', comparator: 'lt', value: 0.2, target: TARGET, ...fields });

	before(async () => {
		setupTestDBPath();
		setMainIsWorker(true);
		Vectors = table({
			table: 'SearchByConditionsVector',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'tag', indexed: true },
				{ name: 'count', type: 'Int', indexed: true },
				{ name: 'vec', type: 'Array', indexed: { type: 'HNSW', distance: 'cosine' } },
				{ name: 'quantized', type: 'Array', indexed: { type: 'HNSW', distance: 'cosine', quantization: 'int8' } },
			],
		});
		for (const [id, vec] of Object.entries(VECTORS))
			await Vectors.put(id, { tag: id === 'b' ? 'odd' : 'even', vec, quantized: vec });
	});

	it('filters by a distance threshold under each spelling of lt and le', async () => {
		for (const comparator of ['lt', 'less_than', 'lessThan', 'le', 'less_than_equal']) {
			assert.deepEqual(
				await ids(searchByConditions(request({ conditions: [threshold({ comparator })] }))),
				['a', 'b'],
				comparator
			);
		}
	});

	it('takes the legacy search_attribute, search_type and search_value names', async () => {
		const condition = { search_attribute: 'vec', search_type: 'less_than', search_value: 0.2, target: TARGET };
		assert.deepEqual(await ids(searchByConditions(request({ conditions: [condition] }))), ['a', 'b']);
	});

	it('re-filters a quantized index on exact distances under each spelling of lt and le', async () => {
		for (const comparator of ['lt', 'less_than', 'less_than_equal'])
			assert.deepEqual(
				await ids(
					searchByConditions(request({ conditions: [threshold({ attribute: 'quantized', comparator, value: 0.01 })] }))
				),
				['a'],
				comparator
			);
	});

	it('answers as Table.search does with the same condition', async () => {
		const conditions = [
			threshold({ comparator: 'less_than' }),
			{ attribute: 'tag', comparator: 'equals', value: 'even' },
		];
		const expected = await ids(Vectors.search({ conditions, select: ['id'] }));
		assert.deepEqual(expected, ['a']);
		assert.deepEqual(await ids(searchByConditions(request({ conditions }))), expected);
	});

	it("keeps a condition's distance and ef", async () => {
		assert.deepEqual(await ids(searchByConditions(request({ conditions: [threshold({ value: 0.03 })] }))), ['a', 'b']);
		assert.deepEqual(
			await ids(searchByConditions(request({ conditions: [threshold({ value: 0.03, distance: 'euclidean' })] }))),
			['a']
		);
		assert.deepEqual(await ids(searchByConditions(request({ conditions: [threshold({ value: 0.5, ef: 1 })] }))), ['a']);
	});

	it('passes every vector key of a condition to the table search', async () => {
		const search = Vectors.search;
		let searched;
		Vectors.search = function (target, context) {
			searched = target;
			return search.call(this, target, context);
		};
		try {
			const keys = { target: TARGET, distance: 'euclidean', ef: 20, filterExpansion: 2 };
			await ids(searchByConditions(request({ conditions: [threshold(keys)] })));
			assert.deepEqual(searched.conditions[0], { attribute: 'vec', comparator: 'lt', value: 0.2, ...keys });
		} finally {
			Vectors.search = search;
		}
	});

	it('checks a threshold that another condition leads under each spelling of lt and le', async () => {
		const tag = { attribute: 'tag', comparator: 'equals', value: 'odd' };
		for (const comparator of ['less_than', 'less_than_equal'])
			assert.deepEqual(
				await ids(
					Vectors.search({ conditions: [tag, threshold({ comparator })], enforceExecutionOrder: true, select: ['id'] })
				),
				['b'],
				comparator
			);
	});

	it('keeps the vector keys of a condition in a nested group', async () => {
		const conditions = [
			{
				operator: 'or',
				conditions: [
					threshold({ comparator: 'less_than', value: 0.01 }),
					{ attribute: 'tag', comparator: 'equals', value: 'odd' },
				],
			},
		];
		assert.deepEqual(await ids(searchByConditions(request({ conditions }))), ['a', 'b']);
	});

	for (const [path, attribute, query] of [
		['an index that leads', 'vec', {}],
		['a filter another condition leads', 'vec', { lead: true }],
		['a quantized index', 'quantized', {}],
	])
		it(`keeps a row at exactly the threshold for le but not lt, on ${path}`, async () => {
			const [{ $distance }] = await fromAsync(
				Vectors.search({
					conditions: [{ attribute: 'id', value: 'b' }],
					sort: { attribute, target: TARGET },
					select: ['id', '$distance'],
				})
			);
			const search = (comparator) => {
				const conditions = [threshold({ attribute, comparator, value: $distance })];
				if (query.lead) conditions.unshift({ attribute: 'tag', comparator: 'equals', value: 'odd' });
				return ids(Vectors.search({ conditions, enforceExecutionOrder: query.lead, select: ['id'] }));
			};
			assert.equal((await search('less_than')).includes('b'), false);
			assert.equal((await search('less_than_equal')).includes('b'), true);
		});

	it('refuses text on a table with no @embed attribute, saying so', async () => {
		await assert.rejects(
			ids(searchByConditions(request({ conditions: [threshold({ target: undefined, text: 'apple' })] }))),
			(error) => error.statusCode === 400 && /embedded only on an @embed attribute/.test(error.message)
		);
	});

	it('refuses a malformed vector operand as a client error', async () => {
		for (const keys of [
			{ target: [1, '0.1', 0] },
			{ target: 'apple' },
			{ target: [] },
			{ text: 'apple' },
			{ value: '0.2' },
			{ distance: 'manhattan' },
			{ distance: '' },
			{ distance: { toString: null, valueOf: null } },
			{ text: 'apple', attribute: { toString: null, valueOf: null } },
			{ value: null, search_value: 0.2 },
			{ ef: 1.5 },
			{ filterExpansion: -1 },
		])
			await assert.rejects(
				searchByConditions(request({ conditions: [threshold(keys)] })),
				(error) => error.statusCode === 400,
				JSON.stringify(keys)
			);
	});

	it('coerces the value of a scalar condition that carries a leftover text key', async () => {
		await Vectors.put('f', { tag: 'counted', count: 7, vec: [1, 1, 0] });
		try {
			assert.deepEqual(
				await ids(Vectors.search({ conditions: [{ attribute: 'count', value: '7', text: 'x' }], select: ['id'] })),
				['f']
			);
		} finally {
			await Vectors.delete('f');
		}
	});

	it('deletes by a condition with a leftover text key on a table with no @embed attribute, as it searches', async () => {
		await Vectors.put('e', { tag: 'gone', vec: [0, 1, 1] });
		await Vectors.delete({ conditions: [{ attribute: 'tag', value: 'gone', text: 'unused' }] });
		assert.equal(await Vectors.get('e'), undefined);
	});

	it('refuses a malformed condition as a client error', async () => {
		for (const conditions of [
			[null],
			[5],
			[{ operator: 'and', conditions: [null] }],
			[{ operator: 'and', conditions: [{ operator: 'or', conditions: { attribute: 'tag', value: 'odd' } }] }],
		])
			await assert.rejects(searchByConditions(request({ conditions })), (error) => error.statusCode === 400);
	});

	it('refuses a request with no conditions as a client error', async () => {
		await assert.rejects(searchByConditions(request({ sort: { attribute: 'vec', target: TARGET } })), (error) => {
			assert.equal(error.statusCode, 400);
			assert.match(error.message, /'conditions' is required/);
			return true;
		});
	});

	it('refuses a threshold with any other comparator', async () => {
		await assert.rejects(
			ids(searchByConditions(request({ conditions: [threshold({ comparator: 'greater_than' })] }))),
			(error) => error.statusCode === 400 && /Can not use "greater_than" comparator with HNSW/.test(error.message)
		);
	});
});
