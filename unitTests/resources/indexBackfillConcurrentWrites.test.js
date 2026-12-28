require('../testUtils');
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const { setupTestDBPath } = require('../testUtils');
const {
	closeDatabase,
	getDatabases,
	resetDatabases,
	setIndexingCheckpointPeriod,
	table,
} = require('#src/resources/databases');
const { loadGQLSchema } = require('#src/resources/graphql');
const { transaction } = require('#src/resources/transaction');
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

	it('a build resumed from its checkpoint indexes every row as last written', async () => {
		let Resumed = await declare('Resumed', false);
		await populate(Resumed);
		const policy = setIndexingCheckpointPeriod(0, 0);
		try {
			Resumed = await declare('Resumed', true);
			const store = Resumed.primaryStore;
			const original = store.getRange;
			let visited = 0;
			store.getRange = function (options) {
				const inner = original.call(this, options);
				return {
					[Symbol.iterator]() {
						const iterator = inner[Symbol.iterator]();
						return {
							next: () => {
								if (++visited > ROWS / 2) throw new Error('simulated primary-store iterator failure');
								return iterator.next();
							},
							return: () => iterator.return?.(),
						};
					},
				};
			};
			try {
				await Resumed.indexingOperation;
			} finally {
				store.getRange = original;
			}
		} finally {
			setIndexingCheckpointPeriod(policy.ms, policy.minRecords);
		}
		const checkpoint = Resumed.dbisDB.getSync('Resumed/a').lastIndexedKey;
		assert.ok(checkpoint, 'the interrupted build left a checkpoint');
		// rows below the checkpoint change before the build resumes above it
		for (let i = 0; i < 200; i += 3) await Resumed.put({ id: rowId(i), a: valueOf(i + 1), tags: tagsOf(i + 1), n: -1 });

		resetDatabases();
		Resumed = await declare('Resumed', true);
		assert.ok(Resumed.indexingOperation, 'the parked build retriggers');
		const store = Resumed.primaryStore;
		const original = store.getRange;
		let firstStart;
		store.getRange = function (options) {
			store.getRange = original;
			firstStart = options?.start;
			return original.call(this, options);
		};
		await writeUntilBuilt(Resumed, 3);
		assert.strictEqual(firstStart, checkpoint, 'the build resumed at its checkpoint');
		assertIndexed(Resumed, 'after the resumed build');
		await assertQueries(Resumed, 'after the resumed build');
	});

	// A key written through the raw store can decode to a value that encodes to other bytes. Ending a chunk on
	// such a row would seek the next chunk from the wrong place: past a row that sorts between the two
	// encodings, here the string row whose key the binary one decodes to.
	it('indexes the row after a key that does not encode back to itself', async () => {
		let Lossy = await declare('LossyKey', false);
		await Lossy.put({ id: '\u0080', a: 'string-key', tags: [], n: 0 });
		await Lossy.put({ id: '\u0081', a: 'after', tags: [], n: 0 });
		const binaryKey = Uint8Array.of(0x80, 0);
		const record = { id: 'binary', a: 'binary-key', tags: [], n: 0 };
		const version = Date.now();
		if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') await Lossy.primaryStore.put(binaryKey, record, version);
		else Lossy.primaryStore.putSync(binaryKey, record, { version });
		// the entries a build scans, which on LMDB start with one that is not a record
		const scanned = () => Array.from(Lossy.primaryStore.getRange({}), ({ key }) => key);
		for (let i = 0; scanned().indexOf('\u0080') < 99; i++)
			await Lossy.put({ id: rowId(i), a: valueOf(i), tags: tagsOf(i), n: 0 });
		assert.deepStrictEqual(
			scanned().slice(99),
			['\u0080', '\u0080', '\u0081'],
			'premise: the last row of the first chunk decodes to the key of the row after it'
		);

		Lossy = await declare('LossyKey', true);
		await Lossy.indexingOperation;
		assert.deepStrictEqual(rawIndexEntries(Lossy, 'a'), expectedIndexEntries(Lossy, 'a'));
		assert.deepStrictEqual(rawIndexKeysFor(Lossy, 'a', '\u0080').sort(), ['binary-key', 'string-key']);
		assert.deepStrictEqual(await idsWhere(Lossy, 'a', 'string-key'), ['\u0080']);
	});

	// an id attribute with no type takes a one-element numeric array, and a binary element
	const declareUntyped = (name, indexed) =>
		table({
			table: name,
			database: DATABASE,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'a', indexed }, { name: 'tags' }, { name: 'n' }],
		});

	// A one-element numeric array id is stored as an array and decodes to its element, so the decoded key of
	// every row here finds no row. The id each record carries is what the next chunk seeks from.
	it('indexes a table of one-element array ids in bounded chunks', async () => {
		const COUNT = 250;
		let Wrapped = declareUntyped('WrappedKey', false);
		for (let i = 0; i < COUNT; i++) await Wrapped.put({ id: [i], a: valueOf(i), tags: tagsOf(i), n: 0 });
		const [first] = Wrapped.primaryStore.getRange({ start: true, versions: true });
		assert.strictEqual(Wrapped.primaryStore.getEntry(first.key), undefined, 'premise: the decoded key finds no row');

		resetDatabases();
		Wrapped = declareUntyped('WrappedKey', true);
		assert.ok(Wrapped.indexingOperation, 'declaring the index starts a backfill');
		const store = Wrapped.primaryStore;
		const original = store.getRange;
		const chunkSizes = [];
		store.getRange = function (options) {
			const inner = original.call(this, options);
			let rows = 0;
			chunkSizes.push(() => rows);
			return {
				[Symbol.iterator]() {
					const iterator = inner[Symbol.iterator]();
					return {
						next: () => {
							const result = iterator.next();
							if (!result.done) rows++;
							return result;
						},
						return: () => iterator.return?.(),
					};
				},
			};
		};
		try {
			await Wrapped.indexingOperation;
		} finally {
			store.getRange = original;
		}
		const sizes = chunkSizes.map((size) => size());
		assert.ok(Math.max(...sizes) <= 100, `no chunk reads past its bound: ${sizes}`);
		assert.ok(
			sizes.reduce((a, b) => a + b) >= COUNT && sizes.reduce((a, b) => a + b) <= COUNT + 2,
			`every row is read once: ${sizes}`
		);
		assert.deepStrictEqual(rawIndexEntries(Wrapped, 'a'), expectedIndexEntries(Wrapped, 'a'));
	});

	// Two ids that decode alike and share a version, written in one transaction: the binary element decodes to
	// the string. Seeking from the decoded key of the first would pass over the second.
	it('indexes both of two rows whose ids decode to the same key', async () => {
		let Alias = declareUntyped('AliasKey', false);
		await transaction(async () => {
			await Alias.put({ id: ['t', Buffer.from([0x80, 0])], a: 'binary-element', tags: [], n: 0 });
			await Alias.put({ id: ['t', '\u0080'], a: 'string-element', tags: [], n: 0 });
		});
		await Alias.put({ id: ['u', 'last'], a: 'after', tags: [], n: 0 });
		const scanned = () => Array.from(Alias.primaryStore.getRange({}), ({ key }) => key);
		const firstAlias = () => scanned().findIndex((key) => Array.isArray(key) && key[0] === 't');
		for (let i = 0; firstAlias() < 99; i++)
			await Alias.put({ id: ['a', rowId(i)], a: valueOf(i), tags: tagsOf(i), n: 0 });
		assert.deepStrictEqual(
			scanned().slice(99, 101),
			[
				['t', '\u0080'],
				['t', '\u0080'],
			],
			'premise: the last row of the first chunk and the row after it decode alike'
		);
		const versions = Array.from(Alias.primaryStore.getRange({ versions: true }), ({ version }) => version);
		assert.strictEqual(versions.at(-3), versions.at(-2), 'premise: they share a version');

		resetDatabases();
		Alias = declareUntyped('AliasKey', true);
		assert.ok(Alias.indexingOperation, 'declaring the index starts a backfill');
		await Alias.indexingOperation;
		assert.deepStrictEqual(rawIndexEntries(Alias, 'a'), expectedIndexEntries(Alias, 'a'));
		const values = rawIndexEntries(Alias, 'a').map(([value]) => value);
		assert.ok(values.includes('binary-element') && values.includes('string-element'), 'both rows are indexed');
	});

	it('the built indexes are intact after a restart', async () => {
		assert.ok(await closeDatabase(DATABASE));
		resetDatabases();
		for (const name of ['Added', 'Readded', 'Resumed']) {
			const Table = await declare(name, true);
			assert.strictEqual(Table.indexingOperation, undefined, `${name}: a completed index does not rebuild again`);
			assertIndexed(Table, `${name} after a restart`);
			await assertQueries(Table, `${name} after a restart`);
		}
	});
});

// Interleavings the randomized writers above cannot force: another thread commits a write to a row at a
// chosen point of the build.
describe('an index build whose row another thread rewrites at a chosen point', function () {
	this.timeout(120000);
	const HELD_ROWS = 250;
	let worker;

	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
	});
	afterEach(async () => {
		await worker?.terminate();
		worker = undefined;
	});

	// Returns a function that blocks this thread until the writer thread has committed its next write.
	function startWriter(name, writes) {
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
		let workerError;
		worker.once('error', (error) => (workerError = error));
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
		writeFromOtherThread.assertSucceeded = () => {
			if (workerError) throw workerError;
			assert.strictEqual(Atomics.load(failed, 0), 0, 'the writer thread failed a write');
		};
		return writeFromOtherThread;
	}

	// Builds the indexes of `name` and, each time the scan reads `heldId` while `holding()`, has the writer
	// thread commit its next write before the scan goes on: after the build read the row, and before the
	// build's own index entries for it are committed. Returns how often the scan opened a range.
	async function buildWhileWriting(name, heldId, writes, holding = (visits) => visits === 1) {
		// a thread terminated while it opens the database keeps the lock that dropping the database needs, so a
		// build with nothing to write starts no writer
		const writeFromOtherThread = writes.length > 0 ? startWriter(name, writes) : undefined;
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
		writeFromOtherThread?.assertSucceeded();
		return observed;
	}

	// LMDB reads and writes a chunk inside one exclusive transaction, so no write can land inside it. It inserts
	// into a graph outside any transaction, so the graph tests below do not hold there.
	const rocksOnly = process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? it.skip : it;

	// how often a build of these rows opens a range when no chunk is read again
	let quietOpens;
	async function chunksOfQuietBuild() {
		if (quietOpens === undefined) {
			await populated('HeldQuiet');
			quietOpens = (await buildWhileWriting('HeldQuiet', rowId(120), [], () => false)).opens;
		}
		return quietOpens;
	}

	async function populated(name) {
		const Table = await declare(name, false);
		await populate(Table, HELD_ROWS);
		return Table;
	}

	rocksOnly('reads the chunk again when the write changed an indexed value', async () => {
		await populated('HeldReplace');
		const id = rowId(120);
		const { opens, visits, Table } = await buildWhileWriting('HeldReplace', id, [
			{ put: { id, a: 'changed', tags: ['changed-tag'], n: 1 } },
		]);
		assert.strictEqual(visits, 2, 'the row is read once before the write and once after it');
		assert.ok(opens > (await chunksOfQuietBuild()), 'the refused chunk is read again');
		assertIndexed(Table, 'after the build');
		assert.deepStrictEqual(rawIndexKeysFor(Table, 'a', id), ['changed']);
		assert.deepStrictEqual(await idsWhere(Table, 'tags', 'changed-tag'), [id]);
	});

	rocksOnly('reads the chunk again when the write deleted the row', async () => {
		await populated('HeldDelete');
		const id = rowId(120);
		const { opens, Table } = await buildWhileWriting('HeldDelete', id, [{ delete: id }]);
		assert.ok(opens > (await chunksOfQuietBuild()), 'the refused chunk is read again');
		assertIndexed(Table, 'after the build');
		assert.deepStrictEqual(rawIndexKeysFor(Table, 'a', id), []);
		assert.deepStrictEqual(rawIndexKeysFor(Table, 'tags', id), []);
	});

	rocksOnly('keeps the chunk when the write changed no indexed value', async () => {
		await populated('HeldUnrelated');
		const id = rowId(120);
		const { opens, visits, Table } = await buildWhileWriting('HeldUnrelated', id, [
			{ put: { id, a: valueOf(120), tags: tagsOf(120), n: 9 } },
		]);
		assert.strictEqual(visits, 1, 'the row is read once');
		assert.strictEqual(opens, await chunksOfQuietBuild(), 'no chunk is read again');
		assertIndexed(Table, 'after the build');
		assert.strictEqual((await Table.get(id)).n, 9);
	});

	rocksOnly('reads a row again for as long as it is rewritten on every attempt, then completes', async () => {
		await populated('HeldAlways');
		const id = rowId(0);
		const REWRITES = 150;
		const { writes, visits, Table } = await buildWhileWriting(
			'HeldAlways',
			id,
			[{ put: { id, a: 'x1', tags: ['x1'], n: 1 } }, { put: { id, a: 'x2', tags: ['x2'], n: 2 } }],
			(visit) => visit <= REWRITES
		);
		assert.strictEqual(writes, REWRITES);
		assert.strictEqual(visits, REWRITES + 1, 'every refused attempt read the row again, and the last one committed');
		assert.strictEqual(Table.indices.a.isIndexing, false);
		assertIndexed(Table, 'after the build');
		assert.deepStrictEqual(rawIndexKeysFor(Table, 'a', id), ['x2']);
	});

	// A custom index is fed after the chunk that read its row has committed. A writer that replaces the row
	// in between has already fed the index its new value, which the build must not replace with the old one.
	it('feeds a custom index the row as it is when fed, not as the chunk read it', async () => {
		const schemaOf = (indexed) =>
			`type HeldMixed @table(database: "${DATABASE}") { id: ID @primaryKey a: String${indexed ? ' @indexed' : ''} v: [Float]${indexed ? ' @indexed(type: "HNSW", nativePlane: false)' : ''} }`;
		await loadGQLSchema(schemaOf(false));
		let Mixed = getDatabases()[DATABASE].HeldMixed;
		for (let i = 0; i < HELD_ROWS; i++)
			await Mixed.put({ id: rowId(i), a: valueOf(i), v: [1 + (i % 7), 1 + (i % 5), 1 + (i % 3), 1] });
		const id = rowId(120);
		const rewritten = [-1, -1, -1, -1];
		const writeFromOtherThread = startWriter('HeldMixed', [{ put: { id, a: 'changed', v: rewritten } }]);

		await loadGQLSchema(schemaOf(true));
		Mixed = getDatabases()[DATABASE].HeldMixed;
		assert.ok(Mixed.indexingOperation, 'declaring the indexes starts a backfill');
		const vectors = Mixed.indices.v.customIndex;
		const original = vectors.index;
		const fed = [];
		let written = false;
		vectors.index = function (key, ...rest) {
			// the chunk holding `id` has committed, and its custom indexes are being fed in key order; this row is
			// fed again when the write changed graph nodes that its insert read
			if (key === rowId(119) && !written) {
				written = true;
				writeFromOtherThread();
			}
			if (key === id) fed.push(rest[0]);
			return original.call(this, key, ...rest);
		};
		try {
			await Mixed.indexingOperation;
		} finally {
			vectors.index = original;
		}
		writeFromOtherThread.assertSucceeded();
		assert.deepStrictEqual(fed, [rewritten], 'the build fed the row once, as rewritten');
		assert.deepStrictEqual(rawIndexEntries(Mixed, 'a'), expectedIndexEntries(Mixed, 'a'));
	});

	// Starts building a JS graph over 20 rows and has the writer thread commit `write` during the first insert,
	// once that has read the graph as empty: an insert draws its level after it finds no entry point.
	async function buildGraphWhileWriting(name, write) {
		const schemaOf = (indexed) =>
			`type ${name} @table(database: "${DATABASE}") { id: ID @primaryKey v: [Float]${indexed ? ' @indexed(type: "HNSW", nativePlane: false)' : ''} }`;
		await loadGQLSchema(schemaOf(false));
		let Graph = getDatabases()[DATABASE][name];
		for (let i = 0; i < 20; i++) await Graph.put({ id: rowId(i), v: [1 + (i % 7), 1 + (i % 5), 1 + (i % 3), 1] });
		const writeFromOtherThread = startWriter(name, [write]);
		await loadGQLSchema(schemaOf(true));
		Graph = getDatabases()[DATABASE][name];
		assert.ok(Graph.indexingOperation, 'declaring the index starts a backfill');
		const vectors = Graph.indices.v.customIndex;
		const { random } = vectors;
		let written = false;
		vectors.random = () => {
			if (!written) {
				written = true;
				writeFromOtherThread();
			}
			return random.call(vectors);
		};
		await Graph.indexingOperation;
		assert.ok(written, 'the write landed during an insert');
		writeFromOtherThread.assertSucceeded();
		return Graph;
	}

	// A build that overwrites the writer's entry point cuts the written row off, and the scan is already past it.
	rocksOnly('links its rows to the graph that a writer started while the build read it as empty', async () => {
		const Graph = await buildGraphWhileWriting('HeldGraph', { put: { id: 'before-row-0', v: [-1, -1, -1, -1] } });
		const found = [];
		for await (const { id } of Graph.search({ sort: { attribute: 'v', target: [1, 1, 1, 1] }, limit: 50 }))
			found.push(id);
		assert.deepStrictEqual(found.sort(), ['before-row-0', ...Array.from({ length: 20 }, (_, i) => rowId(i))]);
	});

	rocksOnly('leaves out a row that a writer deletes while the build inserts it', async () => {
		const Graph = await buildGraphWhileWriting('HeldGraphDelete', { delete: rowId(0) });
		assert.strictEqual(Graph.indices.v.getSync(rowId(0)), undefined);
		assert.notStrictEqual(Graph.indices.v.getSync(rowId(1)), undefined);
	});
});
