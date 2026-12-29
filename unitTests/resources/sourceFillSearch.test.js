require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor.js');
const { RequestTarget } = require('#src/resources/RequestTarget');
const { transaction } = require('#src/resources/transaction');

describe('Source fills from search', function () {
	this.timeout(10_000);
	let Node, Owner, calls, ownerCalls;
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
		Owner = table({
			database: 'test',
			table: 'SourceFillSearchOwner',
			attributes: [
				{ name: 'id', type: 'ID', isPrimaryKey: true },
				{ name: 'label', type: 'String' },
			],
		});
		Owner.sourcedFrom({
			get(id) {
				ownerCalls.push(id);
				return { id, label: `owner ${id}` };
			},
		});
		Node = table({
			database: 'test',
			table: 'SourceFillSearchNode',
			attributes: [
				{ name: 'id', type: 'ID', isPrimaryKey: true },
				{ name: 'name', type: 'String', indexed: true },
				{ name: 'parentId', type: 'ID', indexed: true },
				{ name: 'rank', type: 'Int' },
				{ name: 'ownerId', type: 'ID' },
				{
					name: 'owner',
					relationship: { from: 'ownerId' },
					type: 'SourceFillSearchOwner',
					definition: { tableClass: Owner },
				},
				{ name: 'parent', relationship: { from: 'parentId' }, type: 'Node', definition: {} },
				{ name: 'children', relationship: { to: 'parentId' }, elements: { type: 'Node', definition: {} } },
				{ name: 'relatedIds', type: 'Array', elements: { type: 'ID' } },
				{ name: 'related', relationship: { from: 'relatedIds' }, elements: { type: 'Node', definition: {} } },
			],
		});
		Node.attributes.find((attribute) => attribute.name === 'parent').definition.tableClass = Node;
		Node.attributes.find((attribute) => attribute.name === 'children').elements.definition.tableClass = Node;
		Node.attributes.find((attribute) => attribute.name === 'related').elements.definition.tableClass = Node;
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
		ownerCalls = [];
	});

	it('a primary key query reads an uncached key from the source and caches it', async () => {
		assert.deepEqual(await search({ conditions: [{ attribute: 'id', value: 'n1' }] }), [originRecord('n1')]);
		assert.deepEqual(calls, ['n1']);
		// the fill commits after the read resolves (resources/DESIGN.md)
		await waitFor(() => Node.primaryStore.getEntry('n1')?.value?.name === 'node n1');
		assert.deepEqual(await search({ conditions: [{ attribute: 'id', value: 'n1' }] }), [originRecord('n1')]);
		assert.deepEqual(calls, ['n1'], 'a cached key does not go to the source again');
	});

	it('a primary key longer than the index key limit fills and is then read from the cache', async () => {
		const id = 'https://example.com/' + 'a'.repeat(300);
		assert.deepEqual(await search({ conditions: [{ attribute: 'id', value: id }] }), [originRecord(id)]);
		assert.deepEqual(calls, [id]);
		await waitFor(() => Node.primaryStore.getEntry(id)?.value?.id === id);
		assert.deepEqual(await search({ conditions: [{ attribute: 'id', value: id }] }), [originRecord(id)]);
		assert.deepEqual(calls, [id], 'a cached long key does not go to the source again');
		assert.deepEqual(await search({ conditions: [{ attribute: 'id', value: id }] }, { onlyIfCached: true }), [
			originRecord(id),
		]);
	});

	it('a primary key longer than the storage key limit fills and is found on a plain table', async () => {
		// 600 characters is past LMDB's 511-byte key limit, where the exact lookup must still answer
		const id = 'https://example.com/' + 'c'.repeat(600);
		assert.deepEqual(await search({ conditions: [{ attribute: 'id', value: id }] }), [originRecord(id)]);
		assert.deepEqual(calls, [id]);
		const Plain = table({
			database: 'test',
			table: 'SourceFillSearchPlainLong',
			attributes: [
				{ name: 'id', type: 'ID', isPrimaryKey: true },
				{ name: 'name', type: 'String' },
			],
		});
		await Plain.put(id, { id, name: 'plain' });
		const found = [];
		for await (const record of Plain.search({ conditions: [{ attribute: 'id', value: id }] })) found.push(record.name);
		assert.deepEqual(found, ['plain']);
	});

	it('a query with no conditions reads only cached records', async () => {
		await Node.put('nc1', { id: 'nc1', name: 'no conditions' });
		const records = await search({ limit: 2 });
		assert.ok(records.length > 0);
		assert.deepEqual(calls, []);
	});

	it('a primary key longer than the index key limit is found by a query on a plain table', async () => {
		const Plain = table({
			database: 'test',
			table: 'SourceFillSearchPlain',
			attributes: [
				{ name: 'id', type: 'ID', isPrimaryKey: true },
				{ name: 'name', type: 'String' },
			],
		});
		const id = 'https://example.com/' + 'b'.repeat(300);
		await Plain.put(id, { id, name: 'plain' });
		const found = [];
		for await (const record of Plain.search({ conditions: [{ attribute: 'id', value: id }] })) found.push(record.name);
		assert.deepEqual(found, ['plain']);
		const missing = [];
		for await (const record of Plain.search({ conditions: [{ attribute: 'id', value: id + 'c' }] }))
			missing.push(record);
		assert.deepEqual(missing, []);
	});

	it('selects and sorts the record the source returned', async () => {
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

	it('a deleted key is read from the source, as get() reads it', async () => {
		await Node.put('t1', { id: 't1', name: 'local' });
		await Node.delete('t1');
		assert.deepEqual(await search({ conditions: [{ attribute: 'id', value: 't1' }] }), [originRecord('t1')]);
		assert.deepEqual(calls, ['t1']);
		await waitFor(() => Node.primaryStore.getEntry('t1')?.value?.name === 'node t1');
	});

	it('a key get() would refuse does not go to the source', async () => {
		assert.deepEqual(await search({ conditions: [{ attribute: 'id', value: true }] }), []);
		assert.deepEqual(calls, []);
	});

	it('a null primary key does not go to the source', async () => {
		await assert.rejects(search({ conditions: [{ attribute: 'id', value: null }] }), /not indexed for nulls/);
		assert.deepEqual(calls, []);
	});

	it('a query delete does not fetch a key the cache lacks', async () => {
		const target = new RequestTarget('?id=undeleted');
		target.isCollection = true;
		await Node.delete(target);
		assert.deepEqual(calls, []);
	});

	it('a union sorted by an entry attribute loads its uncached keys before ordering', async () => {
		await Node.put('s1', { id: 's1', name: 'cached first' });
		const results = await search({
			operator: 'or',
			conditions: [
				{ attribute: 'id', value: 's1' },
				{ attribute: 'id', value: 's2' },
			],
			select: ['id'],
			sort: { attribute: '$updatedtime', descending: true },
		});
		assert.deepEqual(
			results.map((record) => record.id),
			['s2', 's1']
		);
		assert.deepEqual(calls, ['s2']);
	});

	it('an equality spelled eq fills like equals', async () => {
		assert.deepEqual(await search({ conditions: [{ attribute: 'id', comparator: 'eq', value: 'eq1' }] }), [
			originRecord('eq1'),
		]);
		assert.deepEqual(calls, ['eq1']);
	});

	it('an equality with no attribute is on the primary key and fills', async () => {
		assert.deepEqual(await search({ conditions: [{ value: 'bare1' }] }), [originRecord('bare1')]);
		assert.deepEqual(calls, ['bare1']);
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

	it('a forward relationship to many reads each uncached target from the source', async () => {
		await Node.put('m1', { id: 'm1', name: 'many', relatedIds: ['r1', 'r2'] });
		const query = {
			conditions: [{ attribute: 'id', value: 'm1' }],
			select: ['id', { name: 'related', select: ['id'] }],
		};
		assert.deepEqual(await search(query), [{ id: 'm1', related: [{ id: 'r1' }, { id: 'r2' }] }]);
		assert.deepEqual(calls.sort(), ['r1', 'r2']);
	});

	it("a forward relationship to another caching table reads from that table's source", async () => {
		await Node.put('x1', { id: 'x1', name: 'owned', ownerId: 'w1' });
		const query = {
			conditions: [{ attribute: 'id', value: 'x1' }],
			select: ['id', { name: 'owner', select: ['label'] }],
		};
		assert.deepEqual(await search(query), [{ id: 'x1', owner: { label: 'owner w1' } }]);
		assert.deepEqual(ownerCalls, ['w1']);
		assert.deepEqual(calls, []);
	});

	it('a read that opts out of fills leaves both its key and its forward targets uncached', async () => {
		await Node.put('c7', { id: 'c7', name: 'opted out', parentId: 'p7' });
		const select = ['id', { name: 'parent', select: ['id'] }];
		const cached = { conditions: [{ attribute: 'id', value: 'c7' }], select, fillsUncachedKeys: false };
		const cold = { conditions: [{ attribute: 'id', value: 'cold-opt-out' }], select, fillsUncachedKeys: false };
		assert.deepEqual(await search(cached), [{ id: 'c7', parent: undefined }]);
		assert.deepEqual(await search(cold), []);
		assert.deepEqual(calls, []);
	});

	it('an opted-out read leaves a target two relationships away uncached', async () => {
		await Node.put('g3', { id: 'g3', name: 'grand child', parentId: 'g2' });
		await Node.put('g2', { id: 'g2', name: 'cached parent', parentId: 'g1' });
		const query = {
			conditions: [{ attribute: 'id', value: 'g3' }],
			select: ['id', { name: 'parent', select: ['id', { name: 'parent', select: ['id'] }] }],
			fillsUncachedKeys: false,
		};
		assert.deepEqual(await search(query), [{ id: 'g3', parent: { id: 'g2', parent: undefined } }]);
		assert.deepEqual(calls, []);
	});

	it('an opted-out read keeps a paged relationship selection from filling', async () => {
		await Node.put('h3', { id: 'h3', name: 'paged child', parentId: 'h2' });
		await Node.put('h2', { id: 'h2', name: 'cached parent', parentId: 'h1' });
		const query = {
			conditions: [{ attribute: 'id', value: 'h3' }],
			select: ['id', { name: 'parent', limit: 1, select: ['id', { name: 'parent', select: ['id'] }] }],
			fillsUncachedKeys: false,
		};
		const [record] = await search(query);
		assert.equal(record.id, 'h3');
		assert.equal(record.parent.id, 'h2');
		assert.equal(record.parent.parent, undefined);
		assert.deepEqual(calls, []);
	});

	it('a read with a row filter does not fill an uncached primary key', async () => {
		const rowFilter = () => true;
		// a stand-in is made only on the exact lookup, so a read that cannot fill one scans the range instead
		const getEntry = Node.primaryStore.getEntry;
		const exactLookups = [];
		Node.primaryStore.getEntry = function (id, options) {
			if (typeof id === 'string' && id.startsWith('rf-uncached')) exactLookups.push(id);
			return getEntry.call(this, id, options);
		};
		try {
			assert.deepEqual(await search({ conditions: [{ attribute: 'id', value: 'rf-uncached' }], rowFilter }), []);
			const either = {
				conditions: [
					{ attribute: 'id', value: 'rf-uncached' },
					{ attribute: 'id', value: 'rf-uncached2' },
				],
				operator: 'or',
				sort: { attribute: 'id' },
				rowFilter,
			};
			assert.deepEqual(await search(either), []);
		} finally {
			Node.primaryStore.getEntry = getEntry;
		}
		assert.deepEqual(calls, []);
		assert.deepEqual(exactLookups, []);
	});

	it('a read under a @rowAccess scope does not fill an uncached primary key', async () => {
		const scopedCalls = [];
		const Scoped = table({
			database: 'test',
			table: 'SourceFillSearchScoped',
			attributes: [
				{ name: 'id', type: 'ID', isPrimaryKey: true },
				{ name: 'ownerId', type: 'ID', indexed: true },
			],
		});
		Scoped.sourcedFrom({
			get(id) {
				scopedCalls.push(id);
				return { id, ownerId: 'u1' };
			},
		});
		Scoped.setRowAccess({ read: 'ownerId==$user.id' });
		// the scope's own condition matches many rows, so the primary-key equality leads the query
		for (let i = 0; i < 50; i++) await Scoped.put(`sc-cached-${i}`, { id: `sc-cached-${i}`, ownerId: 'u1' });
		const user = { username: 'acme:u1', id: 'u1', provider: 'acme', claims: {}, _identityProvider: true, role: {} };
		const getEntry = Scoped.primaryStore.getEntry;
		const exactLookups = [];
		Scoped.primaryStore.getEntry = function (id, options) {
			if (id === 'sc1') exactLookups.push(id);
			return getEntry.call(this, id, options);
		};
		const found = [];
		try {
			for await (const record of Scoped.search({ conditions: [{ attribute: 'id', value: 'sc1' }] }, { user }))
				found.push(record);
		} finally {
			Scoped.primaryStore.getEntry = getEntry;
		}
		assert.deepEqual(found, []);
		assert.deepEqual(scopedCalls, []);
		assert.deepEqual(exactLookups, []);
		const unscoped = [];
		for await (const record of Scoped.search({ conditions: [{ attribute: 'id', value: 'sc1' }] }))
			unscoped.push(record);
		assert.deepEqual(unscoped, [{ id: 'sc1', ownerId: 'u1' }]);
		assert.deepEqual(scopedCalls, ['sc1']);
	});

	it('a read with a row filter leaves its forward targets uncached', async () => {
		await Node.put('rf1', { id: 'rf1', name: 'filtered', parentId: 'rf0' });
		const query = {
			conditions: [{ attribute: 'id', value: 'rf1' }],
			select: ['id', { name: 'parent', select: ['id'] }],
			rowFilter: () => true,
		};
		assert.deepEqual(await search(query), [{ id: 'rf1', parent: undefined }]);
		await Node.put('rf3', { id: 'rf3', name: 'filtered grandchild', parentId: 'rf2' });
		await Node.put('rf2', { id: 'rf2', name: 'cached parent', parentId: 'rf0' });
		for (const parent of [
			{ name: 'parent', select: ['id', { name: 'parent', select: ['id'] }] },
			{ name: 'parent', limit: 1, select: ['id', { name: 'parent', select: ['id'] }] },
		]) {
			const twoHops = {
				conditions: [{ attribute: 'id', value: 'rf3' }],
				select: ['id', parent],
				rowFilter: () => true,
			};
			const [record] = await search(twoHops);
			assert.equal(record.id, 'rf3');
			assert.equal(record.parent.id, 'rf2');
			assert.equal(record.parent.parent, undefined);
		}
		assert.deepEqual(calls, []);
	});

	it('a local-only read (X-Replicate-From: none) leaves its key and its forward targets uncached', async () => {
		await Node.put('lo1', { id: 'lo1', name: 'local only', parentId: 'lo0' });
		const select = ['id', { name: 'parent', select: ['id'] }];
		assert.deepEqual(
			await search({ conditions: [{ attribute: 'id', value: 'lo-cold' }] }, { replicateFrom: false }),
			[]
		);
		assert.deepEqual(
			await search({ conditions: [{ attribute: 'id', value: 'lo1' }], select }, { replicateFrom: false }),
			[{ id: 'lo1', parent: undefined }]
		);
		assert.deepEqual(calls, []);
	});

	it('a list query fetches forward targets only for the rows it returns', async () => {
		for (const [id, parentId] of [
			['pg1', 'pgp1'],
			['pg2', 'pgp2'],
			['pg3', 'pgp3'],
		])
			await Node.put(id, { id, name: 'paged list', parentId });
		const select = ['id', { name: 'parent', select: ['id'] }];
		const conditions = [{ attribute: 'name', value: 'paged list' }];
		assert.deepEqual(await search({ conditions, select, offset: 1, limit: 1 }), [
			{ id: 'pg2', parent: { id: 'pgp2' } },
		]);
		assert.deepEqual(calls, ['pgp2'], 'the row skipped by offset and the rows past the limit fetched nothing');
		calls = [];
		const page = await Node.search({ conditions, select, limit: 1, count: 'exact' });
		assert.deepEqual(Array.from(page), [{ id: 'pg1', parent: { id: 'pgp1' } }]);
		assert.equal(page.recordCount, 3);
		assert.deepEqual(calls, ['pgp1'], 'rows read only to count them fetched nothing');
	});

	it('a list query fetches nested forward targets only for the rows it returns', async () => {
		for (const root of ['nr1', 'nr2', 'nr3']) {
			await Node.put(root, { id: root, name: 'nested list' });
			await Node.put(`${root}-child`, {
				id: `${root}-child`,
				name: 'nested child',
				parentId: root,
				ownerId: `w-${root}`,
			});
		}
		const select = ['id', { name: 'children', select: ['id', { name: 'owner', select: ['label'] }] }];
		const conditions = [{ attribute: 'name', value: 'nested list' }];
		assert.deepEqual(await search({ conditions, select, offset: 1, limit: 1 }), [
			{ id: 'nr2', children: [{ id: 'nr2-child', owner: { label: 'owner w-nr2' } }] },
		]);
		assert.deepEqual(ownerCalls, ['w-nr2'], 'rows skipped by offset fetched no nested owner');
		assert.deepEqual(calls, []);
	});

	it('a counted query fills nested forward targets of a paged relationship in its page', async () => {
		for (const root of ['cr1', 'cr2', 'cr3']) {
			await Node.put(root, { id: root, name: 'counted nested' });
			await Node.put(`${root}-child`, {
				id: `${root}-child`,
				name: 'counted child',
				parentId: root,
				ownerId: `w-${root}`,
			});
		}
		const select = ['id', { name: 'children', limit: 5, select: ['id', { name: 'owner', select: ['label'] }] }];
		const page = await Node.search({
			conditions: [{ attribute: 'name', value: 'counted nested' }],
			select,
			limit: 1,
			count: 'exact',
		});
		const [first] = Array.from(page);
		const children = [];
		for await (const child of first.children) children.push(child);
		assert.deepEqual(children, [{ id: 'cr1-child', owner: { label: 'owner w-cr1' } }]);
		assert.deepEqual(ownerCalls, ['w-cr1']);
	});

	it('a counted query with a row filter or an opt-out leaves nested targets of a paged relationship uncached', async () => {
		for (const root of ['co1', 'co2']) {
			await Node.put(root, { id: root, name: 'counted opt-out' });
			await Node.put(`${root}-child`, {
				id: `${root}-child`,
				name: 'counted child',
				parentId: root,
				ownerId: `w-${root}`,
			});
		}
		const select = ['id', { name: 'children', limit: 5, select: ['id', { name: 'owner', select: ['label'] }] }];
		for (const optOut of [{ rowFilter: () => true }, { fillsUncachedKeys: false }]) {
			const page = await Node.search({
				conditions: [{ attribute: 'name', value: 'counted opt-out' }],
				select,
				limit: 1,
				count: 'exact',
				...optOut,
			});
			const [first] = Array.from(page);
			const children = [];
			for await (const child of first.children) children.push(child);
			assert.equal(children.length, 1);
			assert.equal(children[0].owner, undefined);
		}
		assert.deepEqual(ownerCalls, []);
	});

	it('a primary key another node owns loads from that node, as get() does, before the source is asked', async () => {
		const loads = [];
		const originCalls = [];
		const Placed = table({
			database: 'test',
			table: 'SourceFillSearchPlaced',
			attributes: [
				{ name: 'id', type: 'ID', isPrimaryKey: true },
				{ name: 'name', type: 'String' },
			],
		});
		Placed.sourcedFrom({
			get(id) {
				originCalls.push(id);
				return { id, name: 'from origin' };
			},
			load(entry) {
				loads.push(entry.key);
				const held = entry.key === 'owned';
				return Promise.resolve({ key: entry.key, value: held ? { id: entry.key, name: 'from owner' } : null });
			},
		});
		Placed.setResidencyById(() => ['source-fill-search-peer']);
		try {
			const found = [];
			for await (const record of Placed.search({ conditions: [{ attribute: 'id', value: 'owned' }] }))
				found.push(record);
			assert.deepEqual(found, [{ id: 'owned', name: 'from owner' }]);
			assert.deepEqual(loads, ['owned']);
			assert.deepEqual(originCalls, [], 'the owner had it, so the origin was not asked');
			const fallback = [];
			for await (const record of Placed.search({ conditions: [{ attribute: 'id', value: 'nowhere-held' }] }))
				fallback.push(record);
			assert.deepEqual(fallback, [{ id: 'nowhere-held', name: 'from origin' }]);
			assert.deepEqual(originCalls, ['nowhere-held'], 'a key the owner lacks falls back to the source, as get() does');
		} finally {
			Placed.setResidencyById(undefined);
		}
	});

	it('a query stopped while the owning node loads its key does not then ask the source', async () => {
		const originCalls = [];
		let release;
		const Held = table({
			database: 'test',
			table: 'SourceFillSearchHeld',
			attributes: [
				{ name: 'id', type: 'ID', isPrimaryKey: true },
				{ name: 'name', type: 'String' },
			],
		});
		Held.sourcedFrom({
			get(id) {
				originCalls.push(id);
				return { id, name: 'from origin' };
			},
			load(entry) {
				return new Promise((resolve) => (release = () => resolve({ key: entry.key, value: null })));
			},
		});
		Held.setResidencyById(() => ['source-fill-search-peer']);
		try {
			// the request transaction stays open across return(), so only the stopped selection can hold back the fetch
			await transaction({}, async (context) => {
				const iterator = Held.search({ conditions: [{ attribute: 'id', value: 'stopped' }] }, context)[
					Symbol.asyncIterator
				]();
				const pending = iterator.next();
				await waitFor(() => release);
				await iterator.return();
				release();
				await pending.catch(() => {});
				await new Promise((resolve) => setTimeout(resolve, 50));
			});
			assert.deepEqual(originCalls, []);
		} finally {
			Held.setResidencyById(undefined);
		}
	});

	it('a source answer that has already expired is served once, in the order it was sorted', async () => {
		const Expiring = table({
			database: 'test',
			table: 'SourceFillSearchExpiring',
			attributes: [
				{ name: 'id', type: 'ID', isPrimaryKey: true },
				{ name: 'rank', type: 'Int' },
			],
		});
		const expiringCalls = [];
		let answers = 0;
		Expiring.sourcedFrom({
			get(id, context) {
				expiringCalls.push(id);
				context.expiresAt = Date.now() - 1000;
				// every answer ranks differently, so a second fetch would show in the result
				return { id, rank: 100 - ++answers };
			},
		});
		const results = async (query) => {
			const rows = [];
			for await (const row of Expiring.search(query)) rows.push(row);
			return rows;
		};
		const single = await results({ conditions: [{ attribute: 'id', value: 'x1' }] });
		assert.deepEqual(single, [{ id: 'x1', rank: 99 }]);
		assert.deepEqual(expiringCalls, ['x1']);
		expiringCalls.length = 0;
		const sorted = await results({
			operator: 'or',
			conditions: [
				{ attribute: 'id', value: 'x2' },
				{ attribute: 'id', value: 'x3' },
				{ attribute: 'id', value: 'x4' },
			],
			sort: { attribute: 'rank' },
		});
		assert.deepEqual(expiringCalls.sort(), ['x2', 'x3', 'x4']);
		const ranks = sorted.map((row) => row.rank);
		assert.equal(ranks.length, 3);
		assert.deepEqual(
			ranks,
			[...ranks].sort((a, b) => a - b)
		);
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
