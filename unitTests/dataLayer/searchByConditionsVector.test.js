'use strict';

const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { searchByConditions } = require('#src/dataLayer/search');

// distances from TARGET, cosine: a 0.005, b 0.025, c 0.9, d 1; euclidean (squared): a 0.01, b 0.05, c 1.81, d 2.01
const VECTORS = { a: [1, 0, 0], b: [0.9, 0.3, 0], c: [0, 1, 0], d: [0, 0, 1] };
const TARGET = [1, 0.1, 0];

async function ids(results) {
	const found = [];
	for await (const row of await results) found.push(row.id);
	return found.sort();
}

function holed(array, index) {
	delete array[index];
	return array;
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
				{
					name: 'details',
					properties: [
						{ name: 'count', type: 'Int' },
						// an index declared on an embedded property, which the planner never uses
						{ name: 'score', type: 'Int', indexed: { type: 'HNSW' } },
					],
				},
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
		const tag = { attribute: 'tag', comparator: 'equals', value: 'even' };
		const expected = await ids(Vectors.search({ conditions: [threshold(), tag], select: ['id'] }));
		assert.deepEqual(expected, ['a']);
		const conditions = [threshold({ comparator: 'less_than' }), tag];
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
		const search = Vectors.search;
		Vectors.search = function (target, context) {
			return search.call(this, { ...target, enforceExecutionOrder: true }, context);
		};
		try {
			const tag = { attribute: 'tag', comparator: 'equals', value: 'odd' };
			for (const comparator of ['less_than', 'less_than_equal'])
				assert.deepEqual(
					await ids(searchByConditions(request({ conditions: [tag, threshold({ comparator })] }))),
					['b'],
					comparator
				);
		} finally {
			Vectors.search = search;
		}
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

	it('classifies a condition inside a relationship by the related table, not the searched one', async () => {
		const books = { name: 'books', elements: { type: 'SBCVBook', definition: {} }, relationship: { to: 'shelfId' } };
		// each attribute name means the opposite on the other table: a scalar vec and a vector score on the shelf
		const Shelf = table({
			table: 'SBCVShelf',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'vec', type: 'Array' },
				{ name: 'score', type: 'Array', indexed: { type: 'HNSW', distance: 'cosine' } },
				books,
			],
		});
		const Book = table({
			table: 'SBCVBook',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'shelfId', indexed: true },
				{ name: 'vec', type: 'Array', indexed: { type: 'HNSW', distance: 'cosine' } },
				{ name: 'score', type: 'Int', indexed: true },
			],
		});
		books.elements.definition.tableClass = Book;
		await Shelf.put('near', {});
		await Shelf.put('far', {});
		for (const [id, shelfId, score] of [
			['a', 'near', 7],
			['b', 'near', 9],
			['c', 'far', 10],
			['d', 'far', 12],
		])
			await Book.put(id, { shelfId, vec: VECTORS[id], score });
		const shelves = (conditions) =>
			ids(
				searchByConditions({
					operation: 'search_by_conditions',
					database: 'test',
					table: 'SBCVShelf',
					get_attributes: ['id'],
					conditions,
				})
			);
		for (const conditions of [
			[{ attribute: 'books', conditions: [threshold()] }],
			[threshold({ attribute: ['books', 'vec'] })],
			[{ attribute: 'books', conditions: [{ attribute: 'score', comparator: 'less_than', value: '8', target: [1] }] }],
			[{ attribute: ['books', 'score'], comparator: 'less_than', value: '8', target: [1] }],
		])
			assert.deepEqual(await shelves(conditions), ['near'], JSON.stringify(conditions));
		// a group the planner runs on the searched table (no attribute; search_attribute names no relationship there)
		// classifies its leaves on it too: a stray target on the shelf's scalar vec is dropped, not checked
		const stray = { attribute: 'vec', comparator: 'less_than', value: 0.5, target: 'not a vector' };
		const hidden = Object.defineProperty({}, 'attribute', { value: 'books' }); // the planner's copy drops it
		for (const group of [{ attribute: null }, { search_attribute: 'books' }, hidden]) {
			const conditions = [Object.assign(group, { conditions: [{ attribute: 'id', value: 'near' }, stray] })];
			assert.deepEqual(await shelves(conditions), [], JSON.stringify(conditions));
			// the shelf's score is its HNSW attribute, so a threshold there keeps its target (no shelf has a score)
			const scored = [Object.assign(group, { conditions: [threshold({ attribute: 'score' })] })];
			assert.deepEqual(await shelves(scored), [], JSON.stringify(scored));
		}
		// a group that appears twice is classified where each copy runs, and the caller's group is left as it was
		const shared = { conditions: [threshold()] };
		for (const conditions of [
			[{ attribute: 'books', conditions: [shared] }, shared],
			[shared, { attribute: 'books', conditions: [shared] }],
		]) {
			const request = {
				operation: 'search_by_conditions',
				database: 'test',
				table: 'SBCVShelf',
				get_attributes: ['id'],
				operator: 'or',
				conditions,
			};
			assert.deepEqual(await ids(searchByConditions(request)), ['near']);
			assert.deepEqual(shared.conditions, [threshold()]);
		}
	});

	it('refuses a malformed vector operand as a client error', async () => {
		for (const keys of [
			{ target: [1, '0.1', 0] },
			{ target: 'apple' },
			{ target: [] },
			{ target: holed([1, 0, 0], 1) },
			{ value: '0.2' },
			{ value: NaN },
			{ distance: 'manhattan' },
			{ distance: '' },
			{ distance: { toString: null, valueOf: null } },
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

	it('drops stray vector keys on a scalar condition, as before', async () => {
		for (const condition of [
			{ attribute: 'tag', value: 'odd', text: 'unused' },
			{ attribute: 'tag', comparator: 'equals', value: 'odd', text: 'unused' },
			{ attribute: 'tag', comparator: 'equals', value: 'odd', target: [1], text: 'unused' },
			{ attribute: 'tag', value: 'odd', target: 'apple', distance: 'miles', ef: 0, filterExpansion: -1 },
		])
			assert.deepEqual(
				await ids(searchByConditions(request({ conditions: [condition] }))),
				['b'],
				JSON.stringify(condition)
			);
		await Vectors.put('f', { tag: 'counted', count: 7, details: { count: 7, score: 7 }, vec: [1, 1, 0] });
		try {
			// a stray target does not stop the value's coercion to the attribute's type, under any comparator,
			// on an object's property as on the record's own
			for (const condition of [
				{ attribute: 'count', comparator: 'equals', value: '7', target: [1] },
				{ attribute: ['details', 'count'], comparator: 'less_than', value: '8', target: [1] },
				{ attribute: ['details', 'score'], comparator: 'less_than', value: '8', target: [1] },
				{ attribute: 'count', comparator: 'less_than', value: '8', target: [1] },
				{ search_attribute: 'count', search_type: 'less_than_equal', search_value: '7', target: 'apple', ef: 1.5 },
			])
				assert.deepEqual(
					await ids(searchByConditions(request({ conditions: [condition] }))),
					['f'],
					JSON.stringify(condition)
				);
		} finally {
			await Vectors.delete('f');
		}
	});

	it('refuses a target under any comparator but lt or le, which would drop its distance limit, wherever it sits', async () => {
		for (const vector of [
			threshold({ comparator: 'greater_than' }),
			threshold({ comparator: 'sort', value: 0 }),
			threshold({ comparator: undefined }),
		])
			for (const conditions of [
				[vector],
				[{ attribute: 'tag', value: 'odd' }, vector],
				[
					{ attribute: 'tag', value: 'odd' },
					{ operator: 'and', conditions: [vector] },
				],
			])
				await assert.rejects(
					ids(searchByConditions(request({ conditions }))),
					(error) => error.statusCode === 400 && /needs a less_than or less_than_equal comparator/.test(error.message),
					JSON.stringify(conditions)
				);
	});
});
