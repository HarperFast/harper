const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');

async function collect(iterable) {
	const out = [];
	for await (const record of iterable) out.push(record);
	return out;
}

describe('a query on a primary key longer than the index key limit', () => {
	let Long;
	// too large to be a primary key, with the same first 256 characters as two stored keys
	const tooLarge = 'https://example.com/' + 'a'.repeat(10000);
	const ids = [
		'https://example.com/' + 'a'.repeat(300),
		'https://example.com/' + 'b'.repeat(600),
		tooLarge.slice(0, 256) + 'b'.repeat(70),
		// an astral character straddles the 256th character of the bounds below
		'https://example.com/' + 'a'.repeat(235) + '😀a',
		// long enough that its size is measured by encoding it
		'https://example.com/' + 'c'.repeat(980),
	];
	// fewer characters than the key size, but more bytes
	const tooManyBytes = 'é'.repeat(990);
	const astralBound = 'https://example.com/' + 'a'.repeat(235) + '😀b' + 'b'.repeat(2000);

	before(async () => {
		setupTestDBPath();
		setMainIsWorker(true);
		Long = table({
			table: 'SearchLongPrimaryKey',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
		});
		for (const id of ids) await Long.put(id, { id, name: `name ${id.length}` });
	});

	it('finds the record get() finds', async () => {
		for (const id of ids) {
			assert.equal((await Long.get(id)).name, `name ${id.length}`);
			const found = await collect(Long.search({ conditions: [{ attribute: 'id', value: id }] }));
			assert.deepEqual(
				found.map((record) => record.name),
				[`name ${id.length}`]
			);
		}
	});

	it('finds nothing for a long key that shares the stored key prefix', async () => {
		for (const id of ids) {
			assert.deepEqual(await collect(Long.search({ conditions: [{ attribute: 'id', value: id + 'c' }] })), []);
			assert.deepEqual(await collect(Long.search({ conditions: [{ attribute: 'id', value: id.slice(0, -1) }] })), []);
		}
	});

	it('finds each long key of a union', async () => {
		const found = await collect(
			Long.search({
				conditions: ids.map((value) => ({ attribute: 'id', value })),
				operator: 'or',
			})
		);
		assert.deepEqual(found.map((record) => record.name).sort(), ids.map((id) => `name ${id.length}`).sort());
	});

	it('finds long keys from range and prefix bounds past the limit', async () => {
		const names = async (condition) =>
			(await collect(Long.search({ conditions: [{ attribute: 'id', ...condition }] })))
				.map((record) => record.name)
				.sort();
		const namesOf = (keys) => keys.map((id) => `name ${id.length}`).sort();
		for (const id of ids) {
			assert.deepEqual(await names({ comparator: 'ge', value: id }), namesOf(ids.filter((other) => other >= id)));
			assert.deepEqual(await names({ comparator: 'gt', value: id }), namesOf(ids.filter((other) => other > id)));
			assert.deepEqual(await names({ comparator: 'le', value: id }), namesOf(ids.filter((other) => other <= id)));
			assert.deepEqual(await names({ comparator: 'between', value: [id, id] }), namesOf([id]));
			assert.deepEqual(await names({ comparator: 'starts_with', value: id.slice(0, -1) }), namesOf([id]));
		}
	});

	it('compares a bound too large to be a primary key against the whole stored keys', async () => {
		const names = async (condition) =>
			(await collect(Long.search({ conditions: [{ attribute: 'id', ...condition }] })))
				.map((record) => record.name)
				.sort();
		const namesOf = (keys) => keys.map((id) => `name ${id.length}`).sort();
		assert.deepEqual(await names({ value: tooLarge }), []);
		assert.deepEqual(await names({ comparator: 'starts_with', value: tooLarge }), []);
		assert.deepEqual(await names({ comparator: 'ge', value: tooLarge }), namesOf(ids.filter((id) => id >= tooLarge)));
		assert.deepEqual(await names({ comparator: 'gt', value: tooLarge }), namesOf(ids.filter((id) => id > tooLarge)));
		assert.deepEqual(await names({ comparator: 'le', value: tooLarge }), namesOf(ids.filter((id) => id <= tooLarge)));
		assert.deepEqual(await names({ comparator: 'lt', value: tooLarge }), namesOf(ids.filter((id) => id < tooLarge)));
		// a filter leg, not the scan, tests the too-large prefix here
		assert.deepEqual(
			await collect(
				Long.search({
					conditions: [
						{ attribute: 'id', value: ids[0] },
						{ attribute: 'id', comparator: 'starts_with', value: tooLarge },
					],
				})
			),
			[]
		);
		assert.deepEqual(await names({ value: tooManyBytes }), []);
		assert.deepEqual(await names({ comparator: 'starts_with', value: tooManyBytes }), []);
		assert.deepEqual(await names({ comparator: 'lt', value: tooManyBytes }), namesOf(ids));
		assert.deepEqual(await names({ comparator: 'ge', value: tooManyBytes }), []);
		assert.deepEqual(
			await names({ comparator: 'le', value: astralBound }),
			namesOf(ids.filter((id) => id <= astralBound))
		);
		assert.deepEqual(
			await names({ comparator: 'ge', value: astralBound }),
			namesOf(ids.filter((id) => id >= astralBound))
		);
		assert.deepEqual(
			await names({ comparator: 'between', value: [ids[0], tooLarge] }),
			namesOf(ids.filter((id) => id >= ids[0] && id <= tooLarge))
		);
	});
});
