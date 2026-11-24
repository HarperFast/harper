require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor.js');

// harper#1293: a query that names one primary key, or a forward relationship's target, reads a key the cache lacks
// from the source the way get() does; a query that only describes a set reads what is cached.
describe('Source fills from search', function () {
	this.timeout(10_000);
	let Node, calls;
	// every key the source has is its own record; each test reads keys no other test has cached
	const absent = new Set(['missing', 'nowhere']);
	const originRecord = (id) => ({ id, name: `node ${id}`, rank: 1 });

	async function search(query, context) {
		const results = [];
		for await (const record of Node.search(query, context)) results.push(record);
		return results;
	}

	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		Node = table({
			database: 'test',
			table: 'SourceFillSearchNode',
			attributes: [
				{ name: 'id', type: 'ID', isPrimaryKey: true },
				{ name: 'name', type: 'String', indexed: true },
				{ name: 'parentId', type: 'ID', indexed: true },
				{ name: 'rank', type: 'Int' },
				{ name: 'parent', relationship: { from: 'parentId' }, type: 'Node', definition: {} },
				{ name: 'children', relationship: { to: 'parentId' }, elements: { type: 'Node', definition: {} } },
			],
		});
		Node.attributes.find((attribute) => attribute.name === 'parent').definition.tableClass = Node;
		Node.attributes.find((attribute) => attribute.name === 'children').elements.definition.tableClass = Node;
		Node.updatedAttributes();
		Node.sourcedFrom({
			get(id) {
				calls.push(id);
				if (id === 'gone') throw Object.assign(new Error('Not found at origin'), { statusCode: 404 });
				return absent.has(id) ? undefined : originRecord(id);
			},
		});
	});

	beforeEach(() => {
		calls = [];
	});

	it('a primary key query reads an uncached key from the source and caches it', async () => {
		assert.deepEqual(await search({ conditions: [{ attribute: 'id', value: 'n1' }] }), [originRecord('n1')]);
		assert.deepEqual(calls, ['n1']);
		// the fill commits after the read resolves (resources/DESIGN.md)
		await waitFor(() => Node.primaryStore.getEntry('n1')?.value?.name === 'node n1');
		assert.deepEqual(await search({ conditions: [{ attribute: 'id', value: 'n1' }] }), [originRecord('n1')]);
		assert.deepEqual(calls, ['n1'], 'a cached key does not go to the source again');
	});

	it('selects and sorts the record the source returned', async () => {
		// a sort on an attribute with no index orders after the read, so the key is loaded before its sort key is taken
		const query = { conditions: [{ attribute: 'id', value: 'n5' }], select: ['name'], sort: { attribute: 'rank' } };
		assert.deepEqual(await search(query), [{ name: 'node n5' }]);
		assert.deepEqual(calls, ['n5']);
	});

	it('each primary key of a union is read from the source', async () => {
		const results = await search({
			operator: 'or',
			conditions: [
				{ attribute: 'id', value: 'u1' },
				{ attribute: 'id', value: 'u2' },
			],
		});
		assert.deepEqual(results.map((record) => record.id).sort(), ['u1', 'u2']);
		assert.deepEqual(calls.sort(), ['u1', 'u2']);
	});

	it('a key the source does not have is no row', async () => {
		assert.deepEqual(await search({ conditions: [{ attribute: 'id', value: 'missing' }] }), []);
		assert.deepEqual(calls, ['missing']);
		assert.deepEqual(await search({ conditions: [{ attribute: 'id', value: 'gone' }] }), []);
		assert.deepEqual(calls, ['missing', 'gone'], 'a not-found the source throws is no row, not a failed query');
	});

	it('a read that may not load from the source returns only what is cached', async () => {
		assert.deepEqual(await search({ conditions: [{ attribute: 'id', value: 'cold' }], ensureLoaded: false }), []);
		assert.deepEqual(await search({ conditions: [{ attribute: 'id', value: 'cold' }] }, { onlyIfCached: true }), []);
		assert.deepEqual(calls, []);
	});

	it('another condition on an uncached key is judged against the local record, so it does not load it', async () => {
		const query = {
			conditions: [
				{ attribute: 'id', value: 'filtered' },
				{ attribute: 'name', value: 'node filtered' },
			],
		};
		assert.deepEqual(await search(query), []);
		assert.deepEqual(calls, []);
	});

	it('a query that names no primary key reads only cached records', async () => {
		assert.deepEqual(await search({ conditions: [{ attribute: 'name', value: 'node listed' }] }), []);
		assert.deepEqual(await search({ conditions: [{ attribute: 'parentId', value: 'listed' }] }), []);
		assert.deepEqual(calls, []);
	});

	it('a forward relationship reads an uncached target from the source', async () => {
		await Node.put('c1', { id: 'c1', name: 'child', parentId: 'p1' });
		const query = {
			conditions: [{ attribute: 'id', value: 'c1' }],
			select: ['id', { name: 'parent', select: ['id', 'name'] }],
		};
		assert.deepEqual(await search(query), [{ id: 'c1', parent: { id: 'p1', name: 'node p1' } }]);
		assert.deepEqual(calls, ['p1']);
		await waitFor(() => Node.primaryStore.getEntry('p1')?.value);
		assert.deepEqual(await search(query), [{ id: 'c1', parent: { id: 'p1', name: 'node p1' } }]);
		assert.deepEqual(calls, ['p1'], 'the target was cached by the first read');
	});

	it('a forward relationship selected by name reads the whole uncached target', async () => {
		await Node.put('c3', { id: 'c3', name: 'named', parentId: 'p3' });
		const query = { conditions: [{ attribute: 'id', value: 'c3' }], select: ['id', 'parent'] };
		assert.deepEqual(await search(query), [{ id: 'c3', parent: originRecord('p3') }]);
		assert.deepEqual(calls, ['p3']);
	});

	it('rows that share an uncached target read it from the source once', async () => {
		await Node.put('c4', { id: 'c4', name: 'sibling', parentId: 'p4' });
		await Node.put('c5', { id: 'c5', name: 'sibling', parentId: 'p4' });
		const query = {
			operator: 'or',
			conditions: [
				{ attribute: 'id', value: 'c4' },
				{ attribute: 'id', value: 'c5' },
			],
			select: ['id', { name: 'parent', select: ['id'] }],
		};
		const results = await search(query);
		assert.deepEqual(
			results.map((record) => record.parent),
			[{ id: 'p4' }, { id: 'p4' }]
		);
		assert.deepEqual(calls, ['p4']);
	});

	it('a forward relationship read that may not load from the source leaves an uncached target out', async () => {
		await Node.put('c6', { id: 'c6', name: 'cached only', parentId: 'p6' });
		const query = {
			conditions: [{ attribute: 'id', value: 'c6' }],
			select: ['id', { name: 'parent', select: ['id'] }],
		};
		assert.deepEqual(await search(query, { onlyIfCached: true }), [{ id: 'c6', parent: undefined }]);
		assert.deepEqual(await search({ ...query, ensureLoaded: false }), [{ id: 'c6', parent: undefined }]);
		assert.deepEqual(calls, []);
	});

	it('a forward relationship to a key the source lacks is empty', async () => {
		await Node.put('c2', { id: 'c2', name: 'orphan', parentId: 'nowhere' });
		const query = {
			conditions: [{ attribute: 'id', value: 'c2' }],
			select: ['id', { name: 'parent', select: ['id'] }],
		};
		assert.deepEqual(await search(query), [{ id: 'c2', parent: undefined }]);
		assert.deepEqual(calls, ['nowhere']);
	});
});
