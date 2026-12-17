require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { transaction } = require('#src/resources/transaction');
const { INVALIDATED } = require('#src/resources/Table');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor.js');
const { setTimeout: delay } = require('node:timers/promises');

describe('a query loads each entry from its source at most once', function () {
	this.timeout(20000);
	// past this many loads of one record the source answers fresh, so an unbounded reload ends with a count
	const RUNAWAY = 25;
	const PAST = () => Date.now() - 60_000;
	let tableSeq = 0;

	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
	});

	function makeTable(name) {
		return table({
			table: `SelectSourceLoadOnce${name}${++tableSeq}`,
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'name', indexed: true },
				{ name: 'rank', type: 'Int' },
			],
		});
	}

	async function collect(Table, query, context = {}) {
		const records = [];
		for await (const record of Table.search(query, context)) records.push(record);
		return records;
	}

	const byId = (records) => [...records].sort((a, b) => (a.id < b.id ? -1 : 1));

	describe('a source that answers with an expiration already in the past', () => {
		let Table;
		const loads = new Map();
		let absent = new Set();
		before(function () {
			Table = makeTable('Expired');
			Table.sourcedFrom({
				get(id, context) {
					const count = (loads.get(id) ?? 0) + 1;
					loads.set(id, count);
					if (count <= RUNAWAY) context.expiresAt = PAST();
					if (absent.has(id)) return;
					// each answer differs, and the first one ranks b before a
					const odd = count % 2 === 1;
					return { id, name: `source-${count}`, rank: id === 'a' ? (odd ? 2 : 1) : odd ? 1 : 2 };
				},
			});
		});
		after(() => Table?.closeMaintenance());

		async function seed() {
			for (const id of ['a', 'b']) await Table.put(id, { id, name: 'seed', rank: 1 }, { expiresAt: PAST() });
			loads.clear();
			absent = new Set();
		}

		for (const [shape, query] of [
			['a scan', {}],
			['a select', { select: ['id', 'name'] }],
			['an index condition', { conditions: [{ attribute: 'name', value: 'seed' }] }],
			['a sort', { conditions: [{ attribute: 'name', value: 'seed' }], sort: { attribute: 'rank' } }],
		]) {
			it(`${shape} serves the first answer after one load per record`, async function () {
				await seed();
				const records = byId(await collect(Table, query));
				assert.deepStrictEqual(
					records.map(({ id, name }) => ({ id, name })),
					[
						{ id: 'a', name: 'source-1' },
						{ id: 'b', name: 'source-1' },
					]
				);
				assert.deepStrictEqual(Object.fromEntries(loads), { a: 1, b: 1 });
			});
		}

		it('a sort that reloads an invalidated row orders and serves its one answer', async function () {
			await seed();
			for (const id of ['a', 'b']) await Table.invalidate(id);
			loads.clear();
			const records = await collect(Table, {
				conditions: [{ attribute: 'id', comparator: 'greater_than_equal', value: 'a' }],
				sort: { attribute: 'rank' },
			});
			assert.deepStrictEqual(
				records.map(({ id, name, rank }) => ({ id, name, rank })),
				[
					{ id: 'b', name: 'source-1', rank: 1 },
					{ id: 'a', name: 'source-1', rank: 2 },
				]
			);
			assert.deepStrictEqual(Object.fromEntries(loads), { a: 1, b: 1 });
		});

		it('a sorted relationship loads each related record once, an absent one too', async function () {
			const Parent = table({
				table: `SelectSourceLoadOnceParent${tableSeq}`,
				database: 'test',
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'childIds' },
					{
						name: 'children',
						elements: { type: 'Child', definition: { tableClass: Table } },
						relationship: { from: 'childIds' },
					},
				],
			});
			await Parent.put({ id: 'parent', childIds: ['a', 'b'] });
			await seed();
			for (const id of ['a', 'b']) await Table.invalidate(id);
			absent.add('a');
			loads.clear();
			const select = ['id', { name: 'children', select: ['id', 'name', 'rank'], sort: { attribute: 'rank' } }];
			const [parent] = await collect(Parent, { select });
			assert.deepStrictEqual(parent.children, [undefined, { id: 'b', name: 'source-1', rank: 1 }]);
			assert.deepStrictEqual(Object.fromEntries(loads), { a: 1, b: 1 });
		});

		it('an answer with no record leaves the row out after one load', async function () {
			await seed();
			absent.add('a');
			assert.deepStrictEqual(
				(await collect(Table, {})).map(({ id }) => id),
				['b']
			);
			assert.deepStrictEqual(Object.fromEntries(loads), { a: 1, b: 1 });
		});

		it('the row filter judges the answered record', async function () {
			await seed();
			const records = await collect(Table, { rowFilter: (record) => record.name === 'seed' });
			assert.deepStrictEqual(records, []);
			assert.deepStrictEqual(Object.fromEntries(loads), { a: 1, b: 1 });
		});

		it('the next query loads it again', async function () {
			await seed();
			await collect(Table, {});
			// a query that starts while the first fill still holds its record lock shares that fill's answer
			await waitFor(() => !Table.primaryStore.hasLock('a') && !Table.primaryStore.hasLock('b'));
			const records = byId(await collect(Table, {}));
			assert.deepStrictEqual(
				records.map(({ name }) => name),
				['source-2', 'source-2']
			);
			assert.deepStrictEqual(Object.fromEntries(loads), { a: 2, b: 2 });
		});

		it('get loads it once too', async function () {
			await seed();
			assert.strictEqual((await Table.get('a')).name, 'source-1');
			assert.deepStrictEqual(Object.fromEntries(loads), { a: 1 });
		});
	});

	describe('a resident load that answers with a still-invalidated entry', () => {
		let Table;
		const loads = new Map();
		before(function () {
			Table = makeTable('Invalidated');
			Table.dbisDB.putSync([Symbol.for('residency_by_id'), 123], ['resident-a']);
			Table.sourcedFrom(
				{
					async load(entry) {
						const count = (loads.get(entry.key) ?? 0) + 1;
						loads.set(entry.key, count);
						return {
							key: entry.key,
							value: { id: entry.key, name: `load-${count}`, rank: entry.key === 'a' ? 2 : 1 },
							version: entry.version,
							metadataFlags: count <= RUNAWAY ? INVALIDATED : 0,
							residencyId: 123,
						};
					},
				},
				{ intermediateSource: true }
			);
		});
		after(() => Table?.closeMaintenance());

		async function seed() {
			for (const id of ['a', 'b']) {
				const context = {};
				await transaction(context, async () => {
					const resource = await Table.getResource(id, context, { ensureLoaded: false });
					resource._writeInvalidate(id, { name: 'stub', rank: 1 }, { residencyId: 123 });
				});
			}
			loads.clear();
		}

		it('a scan completes after one load per record', async function () {
			await seed();
			assert.deepStrictEqual(
				byId(await collect(Table, {})).map(({ id, name }) => `${id}:${name}`),
				['a:load-1', 'b:load-1']
			);
			assert.deepStrictEqual(Object.fromEntries(loads), { a: 1, b: 1 });
		});

		it('a sort orders by the answer and completes after one load per record', async function () {
			await seed();
			const records = await collect(Table, {
				conditions: [{ attribute: 'name', value: 'stub' }],
				sort: { attribute: 'rank' },
			});
			assert.deepStrictEqual(
				records.map(({ id, name }) => `${id}:${name}`),
				['b:load-1', 'a:load-1']
			);
			assert.deepStrictEqual(Object.fromEntries(loads), { a: 1, b: 1 });
		});

		// rows found by index arrive as keys, so the local read loads them from the resident node before the
		// transform checks them; get() checks that answer again
		it('an index condition loads once, where get loads twice', async function () {
			await seed();
			const byIndex = { conditions: [{ attribute: 'name', value: 'stub' }] };
			assert.deepStrictEqual(
				byId(await collect(Table, byIndex)).map(({ id, name }) => `${id}:${name}`),
				['a:load-1', 'b:load-1']
			);
			assert.deepStrictEqual(Object.fromEntries(loads), { a: 1, b: 1 });
			await seed();
			assert.strictEqual((await Table.get('a')).name, 'load-2');
			assert.deepStrictEqual(Object.fromEntries(loads), { a: 2 });
		});
	});

	// a sharded caching table: the resident node's copy has expired, so the origin is asked once, as get() does
	describe('a resident copy that is already past its expiry', () => {
		let Table;
		const residentLoads = new Map();
		const sourceGets = new Map();
		const count = (counts, id) => counts.set(id, (counts.get(id) ?? 0) + 1);
		let answering;
		before(function () {
			Table = makeTable('ResidentExpired');
			Table.dbisDB.putSync([Symbol.for('residency_by_id'), 123], ['resident-a']);
			Table.sourcedFrom({
				get(id) {
					count(sourceGets, id);
					return { id, name: 'origin', rank: id === 'a' ? 1 : 2 };
				},
			});
			Table.sourcedFrom(
				{
					async load(entry) {
						count(residentLoads, entry.key);
						await answering;
						return {
							key: entry.key,
							value: { id: entry.key, name: 'resident', rank: entry.key === 'a' ? 2 : 1 },
							version: entry.version,
							expiresAt: PAST(),
							metadataFlags: 0,
							residencyId: 123,
						};
					},
				},
				{ intermediateSource: true }
			);
		});
		after(() => Table?.closeMaintenance());

		async function seed() {
			for (const id of ['a', 'b']) {
				const context = {};
				await transaction(context, async () => {
					const resource = await Table.getResource(id, context, { ensureLoaded: false });
					resource._writeInvalidate(id, { name: 'stub', rank: 1 }, { residencyId: 123 });
				});
			}
			residentLoads.clear();
			sourceGets.clear();
		}

		for (const [shape, query] of [
			['a scan', {}],
			['an index condition', { conditions: [{ attribute: 'name', value: 'stub' }] }],
			['a sort', { conditions: [{ attribute: 'name', value: 'stub' }], sort: { attribute: 'rank' } }],
		]) {
			it(`${shape} serves the origin's answer after one load from each`, async function () {
				await seed();
				assert.deepStrictEqual(
					(await collect(Table, query)).map(({ id, name }) => `${id}:${name}`),
					['a:origin', 'b:origin']
				);
				assert.deepStrictEqual(Object.fromEntries(residentLoads), { a: 1, b: 1 });
				assert.deepStrictEqual(Object.fromEntries(sourceGets), { a: 1, b: 1 });
			});
		}

		it('a query closed while the resident node answers asks the origin nothing', async function () {
			await seed();
			let answer;
			answering = new Promise((resolve) => (answer = resolve));
			try {
				const iterator = Table.search({})[Symbol.asyncIterator]();
				const first = iterator.next();
				await waitFor(() => residentLoads.size > 0);
				await iterator.return();
				answer();
				await first.catch(() => {});
				// asserting a non-event: give a follow-up fetch the time it would need to start
				await delay(50);
				assert.deepStrictEqual(Object.fromEntries(sourceGets), {});
			} finally {
				answering = undefined;
			}
		});

		it('get does the same', async function () {
			await seed();
			assert.strictEqual((await Table.get('a')).name, 'origin');
			assert.deepStrictEqual(Object.fromEntries(residentLoads), { a: 1 });
			assert.deepStrictEqual(Object.fromEntries(sourceGets), { a: 1 });
		});
	});

	describe('a table given its source while a query is open', () => {
		it('the open query serves the rows it began with', async function () {
			const Table = makeTable('SourcedMidQuery');
			for (const id of ['a', 'b']) await Table.put(id, { id, name: 'seed', rank: 1 }, { expiresAt: PAST() });
			const results = Table.search({ conditions: [{ attribute: 'name', value: 'seed' }] }, {});
			Table.sourcedFrom({
				get(id) {
					return { id, name: 'source', rank: 1 };
				},
			});
			const records = [];
			for await (const record of results) records.push(record);
			assert.deepStrictEqual(
				byId(records).map(({ id, name }) => ({ id, name })),
				[
					{ id: 'a', name: 'seed' },
					{ id: 'b', name: 'seed' },
				]
			);
		});
	});

	describe('a resident copy past its expiry on a source that allows stale-while-revalidate', () => {
		let Table;
		const residentLoads = new Map();
		const sourceGets = new Map();
		const count = (counts, id) => counts.set(id, (counts.get(id) ?? 0) + 1);
		before(function () {
			Table = makeTable('ResidentExpiredStale');
			Table.dbisDB.putSync([Symbol.for('residency_by_id'), 123], ['resident-a']);
			Table.sourcedFrom({
				get(id) {
					count(sourceGets, id);
					return { id, name: 'origin', rank: id === 'a' ? 1 : 2 };
				},
				allowStaleWhileRevalidate() {
					return true;
				},
			});
			Table.sourcedFrom(
				{
					async load(entry) {
						count(residentLoads, entry.key);
						return {
							key: entry.key,
							value: { id: entry.key, name: 'resident', rank: entry.key === 'a' ? 2 : 1 },
							version: entry.version,
							expiresAt: PAST(),
							metadataFlags: 0,
							residencyId: 123,
						};
					},
				},
				{ intermediateSource: true }
			);
		});
		after(() => Table?.closeMaintenance());

		async function seed() {
			for (const id of ['a', 'b']) {
				const context = {};
				await transaction(context, async () => {
					const resource = await Table.getResource(id, context, { ensureLoaded: false });
					resource._writeInvalidate(id, { name: 'stub', rank: 1 }, { residencyId: 123 });
				});
			}
			residentLoads.clear();
			sourceGets.clear();
		}

		for (const [shape, query, order] of [
			['a scan', {}, ['a', 'b']],
			['a sort', { conditions: [{ attribute: 'name', value: 'stub' }], sort: { attribute: 'rank' } }, ['b', 'a']],
		]) {
			it(`${shape} serves the resident copy and refreshes it in the background`, async function () {
				await seed();
				const records = await collect(Table, query);
				assert.deepStrictEqual(
					(shape === 'a scan' ? byId(records) : records).map(({ id, name }) => `${id}:${name}`),
					order.map((id) => `${id}:resident`)
				);
				assert.deepStrictEqual(Object.fromEntries(residentLoads), { a: 1, b: 1 });
				await waitFor(() => sourceGets.get('a') === 1 && sourceGets.get('b') === 1);
				await waitFor(() => !Table.primaryStore.hasLock('a') && !Table.primaryStore.hasLock('b'));
			});
		}
	});
});
