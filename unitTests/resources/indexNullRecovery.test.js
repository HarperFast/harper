// Recovery for null index damage left by builds before harper#3921 (harper#3918): dropping `@indexed` from the
// attribute and declaring it again rebuilds the index from the primary records.
require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { closeDatabase, getDatabases, resetDatabases } = require('#src/resources/databases');
const { loadGQLSchema } = require('#src/resources/graphql');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { seedMissingNull, seedPhantomNull, rawIndexEntries, expectedIndexEntries } = require('./nullIndexDamage.js');

const DATABASE = 'null_index_recovery';
// enough rows that the backfill yields to the event loop while it runs
const ROWS = 1000;

const schema = (indexed) =>
	`type Damaged @table(database: "${DATABASE}") { id: ID @primaryKey a: String${indexed ? ' @indexed' : ''} }`;

async function declare(indexed) {
	await loadGQLSchema(schema(indexed));
	return getDatabases()[DATABASE].Damaged;
}

async function idsWhere(Table, value) {
	const ids = [];
	for await (const row of Table.search({ conditions: [{ attribute: 'a', value }], select: ['id'] })) ids.push(row.id);
	return ids.sort();
}

const rowId = (i) => 'row-' + String(i).padStart(5, '0');
const rowValue = (i) => (i % 3 ? 'v' + (i % 5) : null);

function expectedIds(value) {
	const ids = [];
	for (let i = 0; i < ROWS; i++) if (rowValue(i) === value) ids.push(rowId(i));
	return ids;
}

async function assertRecovered(Table, note) {
	assert.deepStrictEqual(rawIndexEntries(Table, 'a'), expectedIndexEntries(Table, 'a'), `${note}: raw index`);
	assert.deepStrictEqual(await idsWhere(Table, null), [...expectedIds(null), 'missing'].sort(), `${note}: null query`);
	assert.deepStrictEqual(await idsWhere(Table, 'x'), ['phantom'], `${note}: non-null query`);
	assert.deepStrictEqual(await idsWhere(Table, 'v1'), expectedIds('v1'), `${note}: non-null query`);
	assert.deepStrictEqual({ ...(await Table.get('missing')) }, { id: 'missing', a: null }, `${note}: primary record`);
	assert.deepStrictEqual({ ...(await Table.get('phantom')) }, { id: 'phantom', a: 'x' }, `${note}: primary record`);
}

describe('recovering pre-fix null index damage by dropping and re-adding the index', function () {
	this.timeout(60000);
	let Damaged;

	before(async () => {
		setupTestDBPath();
		setMainIsWorker(true);
		Damaged = await declare(true);
		await Damaged.indexingOperation;
		for (let i = 0; i < ROWS; i++) await Damaged.put({ id: rowId(i), a: rowValue(i) });
		await seedMissingNull(Damaged, 'missing');
		await seedPhantomNull(Damaged, 'phantom', 'x');
	});

	it('the seeded damage is visible to queries and survives an identical rewrite', async () => {
		const nulls = await idsWhere(Damaged, null);
		assert.ok(!nulls.includes('missing'), 'a live null row is missing from null queries');
		assert.ok(nulls.includes('phantom'), "a null query returns a row whose value is 'x'");
		await Damaged.put({ id: 'missing', a: null });
		await Damaged.put({ id: 'phantom', a: 'x' });
		assert.notDeepStrictEqual(rawIndexEntries(Damaged, 'a'), expectedIndexEntries(Damaged, 'a'));
	});

	it('dropping and re-adding @indexed rebuilds a correct index, refusing searches until it is ready', async () => {
		Damaged = await declare(false);
		assert.strictEqual(Damaged.indices.a, undefined, 'the attribute is no longer indexed');
		Damaged = await declare(true);
		assert.ok(Damaged.indexingOperation, 're-adding the index starts a backfill');
		let refused = 0;
		while (Damaged.indices.a.isIndexing) {
			await assert.rejects(idsWhere(Damaged, null), /not indexed yet/);
			refused++;
			await new Promise((resolve) => setImmediate(resolve));
		}
		await Damaged.indexingOperation;
		assert.ok(refused > 0, 'the backfill must still be running when the first search is made');
		await assertRecovered(Damaged, 'after the backfill');
	});

	it('the rebuilt index is intact after a restart', async () => {
		assert.ok(await closeDatabase(DATABASE));
		resetDatabases();
		Damaged = await declare(true);
		assert.strictEqual(Damaged.indexingOperation, undefined, 'a completed index does not rebuild again');
		await assertRecovered(Damaged, 'after a restart');
	});
});
