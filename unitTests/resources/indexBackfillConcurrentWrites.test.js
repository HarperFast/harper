// An index build runs while the table takes writes (harper#2099): the scan reads each row at one moment and
// writes its index entries at a later one, so a row written in between must end up indexed as it is now.
require('../testUtils');
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const { setupTestDBPath } = require('../testUtils');
const { closeDatabase, getDatabases, resetDatabases } = require('#src/resources/databases');
const { loadGQLSchema } = require('#src/resources/graphql');
const manageThreads = require('#src/server/threads/manageThreads');
const { setMainIsWorker } = manageThreads;
const {
	rawIndexEntries,
	expectedIndexEntries,
	rawIndexKeysFor,
	seedMissingNull,
	seedPhantomNull,
} = require('./nullIndexDamage.js');

const DATABASE = 'index_backfill_writes';
const ROWS = 4000;
const WRITES_PER_ROUND = 8;
const WAIT_MS = 30000;

const rowId = (i) => 'row-' + String(i).padStart(5, '0');
const valueOf = (n) => (n % 7 === 0 ? null : 'v' + (n % 11));
const tagsOf = (n) => (n % 5 === 0 ? [] : ['t' + (n % 3), 't' + (3 + (n % 4))]);

// mulberry32, so a failing run can be replayed from its seed
function random(seed) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

async function idsWhere(Table, attribute, value) {
	const ids = [];
	for await (const row of Table.search({ conditions: [{ attribute, value }], select: ['id'] })) ids.push(row.id);
	return ids.sort();
}

function expectedIds(Table, attribute, value) {
	const ids = [];
	for (const { key, value: record } of Table.primaryStore.getRange({ start: true })) {
		const held = record?.[attribute];
		// an omitted attribute is not indexed, so only a stored null matches null
		if (record && (Array.isArray(held) ? held.includes(value) : held === value)) ids.push(key);
	}
	return ids.sort();
}

function assertIndexed(Table, note) {
	for (const attribute of ['a', 'tags'])
		assert.deepStrictEqual(
			rawIndexEntries(Table, attribute),
			expectedIndexEntries(Table, attribute),
			`${note}: raw ${attribute} index`
		);
}

async function assertQueries(Table, note) {
	for (const value of [null, 'v1', 'v5', 'v10'])
		assert.deepStrictEqual(await idsWhere(Table, 'a', value), expectedIds(Table, 'a', value), `${note}: a=${value}`);
	for (const value of ['t0', 't4', 't6'])
		assert.deepStrictEqual(
			await idsWhere(Table, 'tags', value),
			expectedIds(Table, 'tags', value),
			`${note}: tags=${value}`
		);
}

function schema(name, indexed) {
	const directive = indexed ? ' @indexed' : '';
	return `type ${name} @table(database: "${DATABASE}") { id: ID @primaryKey a: String${directive} tags: [String]${directive} n: Int }`;
}
async function declare(name, indexed) {
	await loadGQLSchema(schema(name, indexed));
	return getDatabases()[DATABASE][name];
}
async function populate(Table, rows = ROWS) {
	for (let i = 0; i < rows; i += 100)
		await Promise.all(
			Array.from({ length: Math.min(100, rows - i) }, (_, j) =>
				Table.put({ id: rowId(i + j), a: valueOf(i + j), tags: tagsOf(i + j), n: 0 })
			)
		);
}

describe('an index build under concurrent writes', function () {
	this.timeout(120000);

	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
	});

	// Writes rows across the whole key range until the build finishes; every kind of write the build can meet.
	async function writeUntilBuilt(Table, seed) {
		const next = random(seed);
		const counts = { indexed: 0, unrelated: 0, deleted: 0, inserted: 0 };
		let round = 0;
		while (Table.indices.a.isIndexing || Table.indices.tags.isIndexing) {
			round++;
			const writes = [];
			const chosen = new Set();
			while (chosen.size < WRITES_PER_ROUND) chosen.add(Math.floor(next() * ROWS));
			for (const i of chosen) {
				const id = rowId(i);
				const kind = next();
				if (kind < 0.5) {
					counts.indexed++;
					writes.push(Table.put({ id, a: valueOf(i + round), tags: tagsOf(i + round), n: round }));
				} else if (kind < 0.8) {
					counts.unrelated++;
					writes.push(Table.patch(id, { n: round }));
				} else if (kind < 0.9) {
					counts.deleted++;
					writes.push(Table.delete(id));
				} else {
					counts.inserted++;
					writes.push(Table.put({ id: `new-${seed}-${round}-${i}`, a: valueOf(round), tags: tagsOf(i), n: round }));
				}
			}
			await Promise.all(writes);
		}
		await Table.indexingOperation;
		for (const kind in counts)
			assert.ok(counts[kind] > 0, `the build must overlap ${kind} writes: ${JSON.stringify(counts)}`);
	}

	it('adding @indexed to a populated table indexes every row as last written', async () => {
		let Added = await declare('Added', false);
		await populate(Added);
		Added = await declare('Added', true);
		assert.ok(Added.indexingOperation, 'declaring the index starts a backfill');
		await writeUntilBuilt(Added, 1);
		assertIndexed(Added, 'after the build');
		await assertQueries(Added, 'after the build');
	});

	it('dropping and re-adding @indexed rebuilds every row as last written, and repairs null index damage', async () => {
		let Readded = await declare('Readded', true);
		await Readded.indexingOperation;
		await populate(Readded);
		assertIndexed(Readded, 'before the rebuild');
		// the damage harper#3918 recovers from, on rows the writes below never touch
		await seedMissingNull(Readded, 'missing');
		await seedPhantomNull(Readded, 'phantom', 'x');
		Readded = await declare('Readded', false);
		assert.strictEqual(Readded.indices.a, undefined, 'the attribute is no longer indexed');
		Readded = await declare('Readded', true);
		assert.ok(Readded.indexingOperation, 're-adding the index starts a backfill');
		await writeUntilBuilt(Readded, 2);
		assertIndexed(Readded, 'after the rebuild');
		await assertQueries(Readded, 'after the rebuild');
		assert.deepStrictEqual(rawIndexKeysFor(Readded, 'a', 'missing'), [null], 'the missing null entry is back');
		assert.deepStrictEqual(rawIndexKeysFor(Readded, 'a', 'phantom'), ['x'], 'the phantom null entry is gone');
	});

	it('the built indexes are intact after a restart', async () => {
		assert.ok(await closeDatabase(DATABASE));
		resetDatabases();
		for (const name of ['Added', 'Readded']) {
			const Table = await declare(name, true);
			assert.strictEqual(Table.indexingOperation, undefined, `${name}: a completed index does not rebuild again`);
			assertIndexed(Table, `${name} after a restart`);
			await assertQueries(Table, `${name} after a restart`);
		}
	});
});

// The interleaving the randomized writers above cannot force: another thread commits a write to a row after
// the build read it and before the build's own index entries for it are committed. LMDB reads and writes a
// chunk inside one exclusive transaction, so no write can land there and only RocksDB has this interleaving.
describe('an index build whose row another thread rewrites between its read and its commit', function () {
	this.timeout(120000);
	const HELD_ROWS = 250;
	const CHUNKS = 3;
	let worker;

	before(function () {
		if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') return this.skip();
		setupTestDBPath();
		setMainIsWorker(true);
	});
	afterEach(async () => {
		await worker?.terminate();
		worker = undefined;
	});

	// Starts the build of `name` and, each time its scan reads `heldId` while `holding()`, blocks this thread
	// until the writer thread has committed its next write. Returns how often the scan opened a range.
	async function buildWhileWriting(name, heldId, writes, holding = (visits) => visits === 1) {
		const turn = new Int32Array(new SharedArrayBuffer(4));
		const done = new Int32Array(new SharedArrayBuffer(4));
		const failed = new Int32Array(new SharedArrayBuffer(4));
		worker = new Worker(__dirname + '/indexBackfillConcurrentWrites-thread.js', {
			workerData: {
				turn,
				done,
				failed,
				database: DATABASE,
				tableName: name,
				writes,
				addPorts: [],
				// the writer must adopt this process's incarnation, as a worker startWorker spawns does
				processIncarnation: manageThreads.processIncarnation,
			},
		});
		const writeFromOtherThread = () => {
			const step = Atomics.add(turn, 0, 1) + 1;
			Atomics.notify(turn, 0);
			const deadline = Date.now() + WAIT_MS;
			while (Atomics.load(done, 0) < step) {
				const remaining = deadline - Date.now();
				if (remaining <= 0) throw new Error('the writer thread did not commit its write');
				Atomics.wait(done, 0, step - 1, remaining);
			}
		};
		const Table = await declare(name, true);
		assert.ok(Table.indexingOperation, 'declaring the index starts a backfill');
		const store = Table.primaryStore;
		const original = store.getRange;
		const observed = { opens: 0, visits: 0, writes: 0, Table };
		store.getRange = function (options) {
			observed.opens++;
			const inner = original.call(this, options);
			return {
				[Symbol.iterator]() {
					const iterator = inner[Symbol.iterator]();
					return {
						next: () => {
							const result = iterator.next();
							if (!result.done && result.value.key === heldId && holding(++observed.visits)) {
								observed.writes++;
								writeFromOtherThread();
							}
							return result;
						},
						return: () => iterator.return?.(),
					};
				},
			};
		};
		try {
			await Table.indexingOperation;
		} finally {
			store.getRange = original;
		}
		assert.strictEqual(Atomics.load(failed, 0), 0, 'the writer thread failed a write');
		return observed;
	}

	async function populated(name) {
		const Table = await declare(name, false);
		await populate(Table, HELD_ROWS);
		return Table;
	}

	it('reads the chunk again when the write changed an indexed value', async () => {
		await populated('HeldReplace');
		const id = rowId(120);
		const { opens, visits, Table } = await buildWhileWriting('HeldReplace', id, [
			{ put: { id, a: 'changed', tags: ['changed-tag'], n: 1 } },
		]);
		assert.strictEqual(visits, 2, 'the row is read once before the write and once after it');
		assert.ok(opens > CHUNKS, 'the refused chunk is read again');
		assertIndexed(Table, 'after the build');
		assert.deepStrictEqual(rawIndexKeysFor(Table, 'a', id), ['changed']);
		assert.deepStrictEqual(await idsWhere(Table, 'tags', 'changed-tag'), [id]);
	});

	it('reads the chunk again when the write deleted the row', async () => {
		await populated('HeldDelete');
		const id = rowId(120);
		const { opens, Table } = await buildWhileWriting('HeldDelete', id, [{ delete: id }]);
		assert.ok(opens > CHUNKS, 'the refused chunk is read again');
		assertIndexed(Table, 'after the build');
		assert.deepStrictEqual(rawIndexKeysFor(Table, 'a', id), []);
		assert.deepStrictEqual(rawIndexKeysFor(Table, 'tags', id), []);
	});

	it('keeps the chunk when the write changed no indexed value', async () => {
		await populated('HeldUnrelated');
		const id = rowId(120);
		const { opens, visits, Table } = await buildWhileWriting('HeldUnrelated', id, [
			{ put: { id, a: valueOf(120), tags: tagsOf(120), n: 9 } },
		]);
		assert.strictEqual(visits, 1, 'the row is read once');
		assert.strictEqual(opens, CHUNKS, 'no chunk is read again');
		assertIndexed(Table, 'after the build');
		assert.strictEqual((await Table.get(id)).n, 9);
	});

	it('leaves the index incomplete when one row is rewritten on every attempt, and completes on the next load', async () => {
		await populated('HeldAlways');
		const id = rowId(0);
		let holding = true;
		const { writes, Table } = await buildWhileWriting(
			'HeldAlways',
			id,
			[{ put: { id, a: 'x1', tags: ['x1'], n: 1 } }, { put: { id, a: 'x2', tags: ['x2'], n: 2 } }],
			() => holding
		);
		assert.ok(writes > 100, `the build gives up only after many attempts at the row alone, not after ${writes}`);
		assert.strictEqual(Table.indices.a.isIndexing, true, 'the index is not certified complete');
		await assert.rejects(idsWhere(Table, 'a', 'v1'), /not indexed yet/);
		assert.strictEqual(Table.dbisDB.getSync('HeldAlways/a').indexingFailed, true, 'the build is parked for a retry');

		holding = false;
		resetDatabases();
		const Retried = await declare('HeldAlways', true);
		assert.ok(Retried.indexingOperation, 'the parked build retriggers');
		await Retried.indexingOperation;
		assert.strictEqual(Retried.indices.a.isIndexing, false);
		assertIndexed(Retried, 'after the retried build');
	});
});
