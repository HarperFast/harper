'use strict';

// A query on a caching table returns only records the table has cached; only a get by primary key
// fetches a record from the source (docs/reference/resources/resource-api.md, sourcedFrom).

const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const { waitFor } = require('../waitFor.js');

async function collect(iterable) {
	const out = [];
	for await (const record of iterable) out.push(record);
	return out;
}

describe('a query on a caching table', () => {
	let Cache;
	const sourceGets = [];

	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		Cache = table({
			table: 'CacheQueryCachedOnly',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
		});
		Cache.sourcedFrom({
			get(id) {
				sourceGets.push(id);
				return { id, name: `from source ${id}` };
			},
		});
	});

	it('does not fetch a record the table has not cached, even by primary key', async () => {
		assert.deepEqual(await collect(Cache.search({ conditions: [{ attribute: 'id', value: 'q1' }] })), []);
		assert.deepEqual(sourceGets, []);
	});

	it('returns a record once a get by primary key has cached it', async () => {
		assert.equal((await Cache.get('q2')).name, 'from source q2');
		assert.deepEqual(sourceGets, ['q2']);
		// the fill commits after the get resolves
		const found = await waitFor(async () => {
			const records = await collect(Cache.search({ conditions: [{ attribute: 'id', value: 'q2' }] }));
			return records.length > 0 && records;
		});
		assert.deepEqual(
			found.map((record) => record.name),
			['from source q2']
		);
		assert.deepEqual(sourceGets, ['q2']);
	});
});
