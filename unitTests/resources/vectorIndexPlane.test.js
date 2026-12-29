require('../testUtils');
const assert = require('node:assert');
const fs = require('node:fs');
const { Worker } = require('node:worker_threads');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor');
const {
	closeDatabase,
	closeRestoredGeneration,
	openRestoredGeneration,
	table,
	resetDatabases,
} = require('#src/resources/databases');
const { backupDirForDatabase, createBackupOffline, restoreBackupOffline } = require('#src/dataLayer/rocksdbBackup');
const { setAnalyticsEnabled } = require('#src/resources/analytics/write');
const { HierarchicalNavigableSmallWorld } = require('#src/resources/indexes/HierarchicalNavigableSmallWorld');
const { DatabaseTransaction } = require('#src/resources/DatabaseTransaction');
const { getPlaneBinding } = require('#src/resources/indexes/hnswPlaneBinding');
const { CandidateKeySet } = require('#src/resources/search');
const { DERIVED_INDEX_CURSOR_KEY, derivedIndexReadiness } = require('#src/resources/indexes/hnswDerivedIndex');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { pack } = require('../packageBindings.mts').packageBindings('msgpackr');

/** Shared readiness the owning worker publishes for a table's vector index, readable on any worker. */
function indexReady(Table) {
	return derivedIndexReadiness(Table.auditStore, Table.indices.vector.name).state === 'ready';
}

async function fromAsync(iterable) {
	const out = [];
	for await (const value of iterable) out.push(value);
	return out;
}

const DIMS = 24;
const N = 500;
const EF = 200;
const DB = 'vector-plane';
const RETAINED_MARKER = '__native-plane-reopen-marker__';
let seedState = 42;
function rand() {
	seedState = (seedState * 1103515245 + 12345) % 2147483648;
	return seedState / 2147483648;
}
const centers = Array.from({ length: 20 }, () => Array.from({ length: DIMS }, () => rand() * 2 - 1));
function makeVector(i) {
	const center = centers[i % centers.length];
	return center.map((value) => value + (rand() - 0.5) * 0.2);
}
function range(first, last) {
	return Array.from({ length: last - first + 1 }, (_, offset) => first + offset);
}
function nativePlaneTable(tableName, database = DB) {
	return table({
		table: tableName,
		database,
		audit: true,
		attributes: [
			{ name: 'id', isPrimaryKey: true },
			{ name: 'vector', indexed: { type: 'HNSW', nativePlane: true, efConstruction: 200 }, type: 'Array' },
		],
	});
}
async function waitForPublishedMappings(Table, count) {
	await waitFor(
		() => {
			let published = 0;
			for (const { value } of Table.indices.vector.getRange()) {
				if (typeof value?.id === 'number' && !value.pending) published++;
			}
			return published >= count && Table.indices.vector.getSync(DERIVED_INDEX_CURSOR_KEY) !== undefined;
		},
		{ timeout: 15_000, message: `the native plane never published ${count} mappings behind a durable cursor` }
	);
}
async function waitForKeys(Table, keys) {
	let found = [];
	await waitFor(
		async () => {
			if (!indexReady(Table)) return false;
			try {
				const hits = await Table.indices.vector.customIndex.search(
					{ target: centers[0], comparator: 'sort', distance: 'cosine', ef: EF },
					{ transaction: undefined }
				);
				found = [...hits].map((hit) => hit.key);
			} catch (error) {
				if (/rebuilding/.test(error.message) || error.code === 'DERIVED_INDEX_LAGGING') return false;
				throw error;
			}
			return keys.every((key) => found.includes(key));
		},
		{
			timeout: 20_000,
			message: () => `vector search never returned all ${keys.length} keys; last returned ${JSON.stringify(found)}`,
		}
	);
}
// older than the create window, so getPlane treats it as a crashed create rather than one in progress
function writeAbandonedCreate(planePath) {
	fs.writeFileSync(planePath, Buffer.alloc(64, 0x5a));
	const longAgo = new Date(Date.now() - 120_000);
	fs.utimesSync(planePath, longAgo, longAgo);
}
function cosineDistance(a, b) {
	let dot = 0;
	let aa = 0;
	let bb = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i];
		aa += a[i] * a[i];
		bb += b[i] * b[i];
	}
	return 1 - dot / Math.sqrt(aa * bb);
}

describe('HNSW native plane file-primary delivery', function () {
	if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') return;
	if (!getPlaneBinding()) {
		it.skip('skipped: @harperfast/hnsw native module is unavailable', () => {});
		return;
	}
	if (!('keyCap' in getPlaneBinding().prototype)) {
		it.skip('skipped: the installed @harperfast/hnsw predates 0.3.0 (no key support)', () => {});
		return;
	}
	this.timeout(30_000);
	let PlaneTest;
	const vectors = new Map();
	const nativeDefaultSwitch = process.env.HNSW_NO_NATIVE_DEFAULT;

	function defineTable() {
		return table({
			table: 'PlaneTest',
			database: DB,
			audit: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'name', indexed: true },
				{
					name: 'vector',
					indexed: { type: 'HNSW', efConstruction: 200 },
					type: 'Array',
				},
			],
		});
	}
	function customIndex() {
		return PlaneTest.indices.vector.customIndex;
	}
	async function nativeSearch(target, filter) {
		return await customIndex().search(
			{ target, comparator: 'sort', distance: 'cosine', ef: EF },
			{ transaction: undefined },
			{ filter }
		);
	}
	async function readySearch(target, filter) {
		return waitFor(
			async () => {
				if (!indexReady(PlaneTest)) return false;
				try {
					return await nativeSearch(target, filter);
				} catch (error) {
					if (/rebuilding/.test(error.message) || error.code === 'DERIVED_INDEX_LAGGING') return false;
					throw error;
				}
			},
			{ timeout: 15_000, message: 'native plane did not become searchable' }
		);
	}
	async function waitForKey(id, target) {
		return waitFor(
			async () => {
				const results = await readySearch(target);
				return results.some((entry) => entry.key === id);
			},
			{ timeout: 15_000, message: `native plane did not index record ${id}` }
		);
	}
	async function waitForCursors() {
		return waitFor(
			() => {
				const cursor = PlaneTest.indices.vector.getSync(DERIVED_INDEX_CURSOR_KEY);
				for (const logName of PlaneTest.auditStore.rootStore.listLogs()) {
					let latest;
					for (const entry of PlaneTest.auditStore.getRange({ start: 0, log: logName })) {
						if (entry.endTxn) latest = entry.txnLogKey;
					}
					if (latest !== undefined && cursor?.logs?.[logName] !== latest) return false;
				}
				return true;
			},
			{ timeout: 15_000, message: 'the durable cursor did not reach the committed tail of every log' }
		);
	}

	function nativeMutations(apply) {
		const plane = customIndex().getPlane();
		const calls = [];
		for (const method of ['insert', 'remove']) {
			const native = plane[method];
			plane[method] = function (...args) {
				calls.push(method === 'remove' ? `remove ${args[0]}` : method);
				return native.apply(this, args);
			};
		}
		try {
			apply();
		} finally {
			delete plane.insert;
			delete plane.remove;
		}
		return calls;
	}

	before(async () => {
		delete process.env.HNSW_NO_NATIVE_DEFAULT;
		setupTestDBPath();
		setMainIsWorker(true);
		PlaneTest = defineTable();
		assert.equal(
			PlaneTest.attributes.find((attribute) => attribute.name === 'vector').indexed.nativePlane,
			true,
			'the eligible audited index must persist the native-plane default'
		);
		await PlaneTest.indexingOperation;
		const firstVector = makeVector(0);
		vectors.set(0, firstVector);
		await PlaneTest.put(0, { name: 'rec0', vector: firstVector });
		await waitForKey(0, firstVector);
		await waitForCursors();
		for (let i = 1; i < N; i++) {
			const vector = makeVector(i);
			vectors.set(i, vector);
			await PlaneTest.put(i, { name: `rec${i}`, vector });
		}
		await waitForKey(3, vectors.get(3));
		await waitFor(
			() => {
				let mappings = 0;
				for (const { value } of PlaneTest.indices.vector.getRange()) if (typeof value?.id === 'number') mappings++;
				return mappings >= N;
			},
			{ timeout: 15_000, message: 'post-commit native delivery did not drain' }
		);
		await waitForCursors();
	});

	after(() => {
		if (nativeDefaultSwitch === undefined) delete process.env.HNSW_NO_NATIVE_DEFAULT;
		else process.env.HNSW_NO_NATIVE_DEFAULT = nativeDefaultSwitch;
	});

	it('stores only primary-key mappings and cursors in RocksDB', () => {
		assert.ok(fs.existsSync(customIndex().planeFilePath()));
		let mappings = 0;
		for (const { key, value } of PlaneTest.indices.vector.getRange()) {
			assert.notEqual(typeof key, 'number', 'node ids map back to primary keys inside the plane, not in the CF');
			if (!value || typeof value.id !== 'number') continue;
			mappings++;
			assert.equal(value.level, undefined, 'the CF must not retain HNSW graph nodes');
			assert.equal(value.vector, undefined, 'the CF must not retain graph vectors');
			assert.equal(value.pending, undefined, 'published mappings must follow the native durability barrier');
		}
		assert.ok(mappings >= N);
	});

	it('builds searchable native state with deterministic recall', async () => {
		for (const probe of [3, 77, 300]) {
			const entries = await nativeSearch(vectors.get(probe));
			assert.equal(entries[0].key, probe);
			const expected = [...vectors]
				.sort((a, b) => cosineDistance(vectors.get(probe), a[1]) - cosineDistance(vectors.get(probe), b[1]))
				.slice(0, 10)
				.map(([id]) => id);
			const returned = new Set(entries.slice(0, 20).map((entry) => entry.key));
			assert.ok(
				expected.filter((id) => returned.has(id)).length >= 9,
				'recall@10 in the first 20 must be at least 0.9'
			);
		}
	});

	it('does not publish an aborted transaction to the plane', async () => {
		const vector = makeVector(50_000);
		const plane = customIndex().getPlane();
		const highWater = plane.idHighWater();
		const context = { transaction: new DatabaseTransaction() };
		await PlaneTest.put(50_000, { name: 'aborted', vector }, context);
		context.transaction.abort();
		assert.equal(await PlaneTest.get(50_000), undefined);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(plane.idHighWater(), highWater, 'an aborted write must allocate no native node');
	});

	it('keeps naming the last published node across chained applies until the flush', async () => {
		const id = 50_002;
		const index = customIndex();
		const mapping = () => PlaneTest.indices.vector.getSync([Symbol.for('key'), id]);
		index.applyDerivedValue(id, makeVector(id), 1);
		await index.flushDerived();
		const published = mapping().id;
		index.applyDerivedValue(id, makeVector(id + 1), 2);
		index.applyDerivedValue(id, makeVector(id + 2), 3);
		assert.equal(mapping().previousId, published, 'the second pending replacement still names the published node');
		index.applyDerivedValue(id, undefined, 4);
		assert.equal(mapping().previousId, published, 'a pending clear still names the published node');
		assert.equal(mapping().cleared, true);
		index.applyDerivedValue(id, makeVector(id + 3), 5);
		assert.ok((await nativeSearch(makeVector(id + 3))).some((entry) => entry.key === id));
		index.applyDerivedValue(id, undefined, 6);
		await index.flushDerived();
		assert.equal(mapping(), undefined);
		assert.ok(!(await nativeSearch(makeVector(id))).some((entry) => entry.key === id));
	});

	it('replays a pending clear from the store after a restart', async () => {
		const id = 50_003;
		const vector = makeVector(id);
		const index = customIndex();
		const mapping = () => PlaneTest.indices.vector.getSync([Symbol.for('key'), id]);
		index.applyDerivedValue(id, vector, 1);
		await index.flushDerived();
		index.applyDerivedValue(id, undefined, 2);
		assert.equal(mapping().cleared, true);
		index.pendingDerivedMappings.clear();
		index.applyDerivedValue(id, undefined, 2);
		assert.ok(!(await nativeSearch(vector)).some((entry) => entry.key === id));
		index.applyDerivedValue(id, vector, 3);
		assert.equal((await nativeSearch(vector)).filter((entry) => entry.key === id).length, 1);
		index.applyDerivedValue(id, undefined, 4);
		await index.flushDerived();
		assert.equal(mapping(), undefined);
	});

	it('searches a replayed node at once and publishes its mapping only at the native flush', async () => {
		const id = 50_001;
		const vector = makeVector(id);
		const index = customIndex();
		const mapping = () => PlaneTest.indices.vector.getSync([Symbol.for('key'), id]);
		index.applyDerivedValue(id, vector, 1);
		index.applyDerivedValue(id, vector, 2);
		const hits = (await nativeSearch(vector)).filter((entry) => entry.key === id);
		assert.equal(hits.length, 1, 'the node is searchable before the flush, once');
		assert.equal(mapping().pending, true, 'the mapping is pending until the flush');
		await index.flushDerived();
		assert.equal(mapping().pending, undefined, 'the flush publishes the mapping');
		assert.ok((await nativeSearch(vector)).some((entry) => entry.key === id));
		index.applyDerivedValue(id, undefined, 3);
		assert.ok(!(await nativeSearch(vector)).some((entry) => entry.key === id), 'a removal is visible at once');
		await index.flushDerived();
		assert.equal(mapping(), undefined);
	});

	it('keeps the node of a replayed value still pending in this process', async () => {
		const id = 50_004;
		const index = customIndex();
		const mapping = () => PlaneTest.indices.vector.getSync([Symbol.for('key'), id]);
		index.applyDerivedValue(id, makeVector(id), 1);
		await index.flushDerived();
		const published = mapping().id;
		const vector = makeVector(id + 1);
		index.applyDerivedValue(id, vector, 2);
		const staged = mapping().id;
		const mutations = nativeMutations(() => {
			index.applyDerivedValue(id, vector, 2);
			index.applyDerivedValue(id, vector, 3);
			index.applyDerivedValue(id, vector, 1);
		});
		assert.deepStrictEqual(mutations, [], 'an unchanged value must not replace its node');
		assert.equal(mapping().id, staged);
		assert.equal(mapping().previousId, published, 'replay still needs the published node to remove');
		assert.equal(mapping().version, 3, 'the newer replay advances the version, the older one is ignored');
		assert.equal(mapping().pending, true, 'the mapping waits for the native flush');
		await index.flushDerived();
		assert.equal(mapping().pending, undefined);
		assert.equal(mapping().id, staged);
		assert.equal((await nativeSearch(vector)).filter((entry) => entry.key === id).length, 1);
		index.applyDerivedValue(id, undefined, 4);
		await index.flushDerived();
		assert.equal(mapping(), undefined);
	});

	it('re-inserts an unchanged value whose pending mapping only storage holds', async () => {
		const id = 50_005;
		const index = customIndex();
		const mapping = () => PlaneTest.indices.vector.getSync([Symbol.for('key'), id]);
		index.applyDerivedValue(id, makeVector(id), 1);
		await index.flushDerived();
		const published = mapping().id;
		const vector = makeVector(id + 1);
		index.applyDerivedValue(id, vector, 2);
		const staged = mapping().id;
		index.pendingDerivedMappings.clear();
		assert.equal(mapping().pending, true);
		const mutations = nativeMutations(() => index.applyDerivedValue(id, vector, 2));
		assert.deepStrictEqual(
			mutations,
			[...new Set([published, staged])].map((nodeId) => `remove ${nodeId}`).concat('insert'),
			'a stored pending mapping does not prove its node survived: both nodes go, then a fresh insert'
		);
		assert.equal(mapping().previousId, published);
		await index.flushDerived();
		assert.equal((await nativeSearch(vector)).filter((entry) => entry.key === id).length, 1);
		index.applyDerivedValue(id, undefined, 3);
		await index.flushDerived();
		assert.equal(mapping(), undefined);
	});

	it('ignores unrelated field changes and applies committed update/delete', async () => {
		const plane = customIndex().getPlane();
		const highWater = plane.idHighWater();
		await PlaneTest.put(3, { name: 'renamed', vector: vectors.get(3) });
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(plane.idHighWater(), highWater, 'an unchanged vector must schedule no native insert');

		const updated = makeVector(60_003);
		vectors.set(3, updated);
		await PlaneTest.put(3, { name: 'renamed', vector: updated });
		await waitForKey(3, updated);
		await PlaneTest.delete(77);
		vectors.delete(77);
		await waitFor(async () => !(await readySearch(updated)).some((entry) => entry.key === 77), {
			timeout: 10_000,
			message: 'deleted native id remained searchable',
		});
	});

	it('returns a rerank window sized by offset + limit, not by ef', async () => {
		const target = vectors.get(42);
		await readySearch(target);
		const search = (minResults) =>
			customIndex().search(
				{ target, comparator: 'sort', distance: 'cosine', ef: 200 },
				{ transaction: undefined },
				{ minResults }
			);
		const bounded = await search(10);
		assert.equal(bounded.length, 40, `limit 10 at ef 200 should hand back 4x10 candidates, got ${bounded.length}`);
		assert.equal(bounded[0].key, 42);
		const small = await search(2);
		assert.equal(small.length, 32, `the window has a floor of 32, got ${small.length}`);
		const unbounded = await search(undefined);
		assert.ok(unbounded.length > 40, `an unbounded query keeps the full ef candidate set, got ${unbounded.length}`);
	});

	it('applies predicates and full-stack exact rescoring', async () => {
		const filtered = await readySearch(vectors.get(21), (id) => id % 3 === 0);
		assert.ok(filtered.length > 0);
		for (const entry of filtered) assert.equal(entry.key % 3, 0);
		const target = vectors.get(42);
		const results = await fromAsync(
			PlaneTest.search({
				sort: { attribute: 'vector', target, distance: 'cosine' },
				select: ['id', '$distance'],
				limit: 10,
			})
		);
		assert.equal(results[0].id, 42);
		for (let i = 1; i < results.length; i++) assert.ok(results[i].$distance >= results[i - 1].$distance);
		const withCondition = await fromAsync(
			PlaneTest.search({
				sort: { attribute: 'vector', target, distance: 'cosine' },
				conditions: [{ attribute: 'name', comparator: 'gt', value: 'rec9' }],
				select: ['id', 'name'],
				limit: 20,
			})
		);
		assert.ok(withCondition.length > 0);
		for (const record of withCondition) assert.ok(record.name > 'rec9');
		const within = await fromAsync(
			PlaneTest.search({
				conditions: [{ attribute: 'vector', comparator: 'le', value: 0.05, target }],
				select: ['id', '$distance'],
			})
		);
		assert.ok(within.length > 0, 'le threshold query should return nearby records');
		for (const record of within) assert.ok(record.$distance <= 0.05, `distance ${record.$distance} exceeds threshold`);
	});

	it('holds a per-query ef and filterExpansion to their ceilings on the native plane', async () => {
		await readySearch(vectors.get(42));
		const plane = customIndex().getPlane();
		const budgets = [];
		plane.searchWithPredicate = function (query, k, ef, predicate, options, maxVisits) {
			budgets.push([ef, maxVisits]);
			return Object.getPrototypeOf(plane).searchWithPredicate.apply(this, arguments);
		};
		try {
			for (const [ef, filterExpansion] of [
				[1_000_000, 1_000_000],
				[100, 1_000_000],
				[100, 40],
			])
				await customIndex().search(
					{ target: vectors.get(42), comparator: 'sort', distance: 'cosine', ef, filterExpansion },
					{ transaction: undefined },
					{ filter: () => true }
				);
		} finally {
			delete plane.searchWithPredicate;
		}
		const ceiling = 2 * 2048 * 24;
		assert.deepStrictEqual(budgets, [
			[2 * 2048, ceiling],
			[100, ceiling],
			[100, 4000],
		]);
	});

	it('retains the native-plane distance-override restriction under the default', () => {
		assert.throws(
			() =>
				customIndex().search(
					{ target: vectors.get(42), comparator: 'sort', distance: 'euclidean', ef: EF },
					{ transaction: undefined }
				),
			/only supports its configured cosine distance/
		);
	});

	it('surfaces a throwing app filter without disabling the native plane', async () => {
		const target = vectors.get(3);
		await assert.rejects(
			nativeSearch(target, () => {
				throw new Error('filter boom');
			}),
			/filter boom/
		);
		assert.ok((await readySearch(target)).length > 0);
	});

	it('rejects a wrong-dimension write and query as client errors, not index failures', async () => {
		const wrong = makeVector(0).concat(1);
		await assert.rejects(
			async () => PlaneTest.put(90_001, { name: 'wrong-dims', vector: wrong }),
			(error) => {
				assert.match(error.message, /components, but this index stores/);
				assert.equal(error.statusCode, 400, 'a wrong-length vector is the caller mistake, not a 503');
				return true;
			}
		);
		// The native insert would throw an unclassifiable error instead, which reconstruction
		// rethrows — one such record would abort every rebuild and strand the index at 503.
		assert.equal(await PlaneTest.get(90_001), undefined, 'the rejected write must not commit');
		await assert.rejects(
			async () => nativeSearch(wrong),
			(error) => {
				assert.match(error.message, /Search target has/);
				assert.equal(error.statusCode, 400);
				return true;
			}
		);
		// A BigInt component would throw out of Float32Array.from, which the caller reads as plane
		// corruption and answers by unlinking a healthy file.
		const bigintTarget = vectors.get(3).slice();
		bigintTarget[0] = 1n;
		await assert.rejects(async () => nativeSearch(bigintTarget), /not a finite 32-bit float/);
		assert.ok(fs.existsSync(customIndex().planeFilePath()), 'a malformed query must not unlink the plane');
		assert.ok((await readySearch(vectors.get(3))).length > 0, 'the index stays healthy');
	});

	it('rejects a component outside the f32 range instead of stranding reconstruction', async () => {
		const overflowing = makeVector(0).slice();
		overflowing[0] = 1e39; // finite as a double, Infinity as the f32 the plane stores
		await assert.rejects(
			async () => PlaneTest.put(90_002, { name: 'f32-overflow', vector: overflowing }),
			(error) => {
				assert.match(error.message, /not a finite 32-bit float/);
				assert.equal(error.statusCode, 400);
				return true;
			}
		);
		assert.equal(await PlaneTest.get(90_002), undefined, 'the rejected write must not commit');

		// f32-finite components whose squares are not: invMag would store 0 and every distance
		// involving the node would be NaN.
		const huge = makeVector(0).map(() => 1e20);
		await assert.rejects(
			async () => PlaneTest.put(90_003, { name: 'f32-magnitude', vector: huge }),
			/magnitude too large/
		);

		// Math.fround throws a TypeError on a BigInt, which is not a ClientError and would strand
		// reconstruction exactly as the native throw did.
		const bigint = makeVector(0).slice();
		bigint[0] = 1n;
		await assert.rejects(
			async () => PlaneTest.put(90_004, { name: 'f32-bigint', vector: bigint }),
			/not a finite 32-bit float/
		);

		assert.ok((await readySearch(vectors.get(3))).length > 0, 'the index stays healthy');
	});

	it('rejects synchronous iteration of asynchronous plane-backed results', () => {
		const results = PlaneTest.search({
			sort: { attribute: 'vector', target: vectors.get(42), distance: 'cosine' },
			select: ['id'],
			limit: 5,
		});
		assert.throws(() => [...results], /async/i, 'sync iteration must throw instead of spinning');
	});

	it('serializes overlapping next calls on one plane-backed result cursor', async () => {
		const query = () => ({
			sort: { attribute: 'vector', target: vectors.get(42), distance: 'cosine' },
			select: ['id'],
			limit: 5,
		});
		const sequential = (await fromAsync(PlaneTest.search(query()))).map((record) => record.id);
		assert.ok(sequential.length > 2, 'need several results to detect a duplicate or skip');
		const iterator = PlaneTest.search(query()).iterate({ async: true });
		const [first, second] = await Promise.all([iterator.next(), iterator.next()]);
		const seen = [first.value.id, second.value.id];
		for (let next = await iterator.next(); !next.done; next = await iterator.next()) seen.push(next.value.id);
		assert.deepEqual(seen, sequential, 'overlapping next calls must yield the sequential order exactly once');
	});

	it('does not raise an unhandled rejection when a plane-backed iterable is abandoned', async () => {
		const index = customIndex();
		const unhandled = [];
		const onUnhandled = (reason) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);
		try {
			index.rescoreResults = () => {
				throw new Error('rescore boom');
			};
			const results = PlaneTest.search({
				sort: { attribute: 'vector', target: vectors.get(42), distance: 'cosine' },
				select: ['id'],
				limit: 5,
			});
			await results.iterate({ async: true }).return();
			await new Promise((resolve) => setTimeout(resolve, 100));
		} finally {
			delete index.rescoreResults;
			process.off('unhandledRejection', onUnhandled);
		}
		assert.deepEqual(
			unhandled.map((reason) => String(reason?.message ?? reason)),
			[],
			'an unobserved rejection here exits the process under Node default policy'
		);
	});

	it('serializes post-commit delivery from two workers into one native file', async () => {
		PlaneTest.indices.vector.putSync(RETAINED_MARKER, true);
		const worker = new Worker(require.resolve('./vectorIndexPlane-thread.js'), {
			workerData: { workerIndex: 1, workerCount: 2 },
		});
		const nextMessage = () =>
			new Promise((resolve, reject) => {
				worker.once('message', resolve);
				worker.once('error', reject);
			});
		try {
			const ready = await nextMessage();
			assert.equal(ready.type, 'ready');
			assert.equal(ready.retainedMarker, true, 'a peer worker should reopen a current plane without rebuilding it');
			const workerRecords = [];
			for (let i = 0; i < 20; i++) {
				const id = 2_000 + i;
				const vector = makeVector(id);
				vectors.set(id, vector);
				workerRecords.push({ id, name: `worker${i}`, vector });
			}
			const workerDone = nextMessage();
			worker.postMessage({ type: 'put', records: workerRecords });
			for (let i = 0; i < 20; i++) {
				const id = 3_000 + i;
				const vector = makeVector(id);
				vectors.set(id, vector);
				await PlaneTest.put(id, { name: `main${i}`, vector });
			}
			const result = await workerDone;
			assert.equal(result.type, 'done', result.stack ?? result.message);
			await waitForKey(2_003, vectors.get(2_003));
			await waitForKey(3_003, vectors.get(3_003));
		} finally {
			await worker.terminate();
		}
		const replacement = new Worker(require.resolve('./vectorIndexPlane-thread.js'), {
			workerData: { workerIndex: 1, workerCount: 2 },
		});
		try {
			const ready = await new Promise((resolve, reject) => {
				replacement.once('message', resolve);
				replacement.once('error', reject);
			});
			assert.equal(ready.type, 'ready');
			assert.equal(ready.retainedMarker, true, 'a replacement worker should reopen rather than rebuild the plane');
			await waitForCursors();
		} finally {
			await replacement.terminate();
		}
	});

	it('replays a committed write after its worker terminates before delivery', async () => {
		const id = 4_000;
		const vector = makeVector(id);
		vectors.set(id, vector);
		const worker = new Worker(require.resolve('./vectorIndexPlane-thread.js'), {
			workerData: { workerIndex: 1, workerCount: 2 },
		});
		try {
			const ready = await new Promise((resolve, reject) => {
				worker.once('message', resolve);
				worker.once('error', reject);
			});
			assert.equal(ready.type, 'ready');
			const committed = new Promise((resolve, reject) => {
				worker.once('message', resolve);
				worker.once('error', reject);
			});
			worker.postMessage({ type: 'commitAndBlock', record: { id, name: 'crash-window', vector } });
			assert.equal((await committed).type, 'committed');
		} finally {
			await worker.terminate();
		}

		const replacement = new Worker(require.resolve('./vectorIndexPlane-thread.js'), {
			workerData: { workerIndex: 1, workerCount: 2 },
		});
		try {
			const ready = await new Promise((resolve, reject) => {
				replacement.once('message', resolve);
				replacement.once('error', reject);
			});
			assert.equal(ready.type, 'ready');
			await waitForKey(id, vector);
		} finally {
			await replacement.terminate();
		}
	});

	it('rebuilds after a whole-table snapshot reload marker', async () => {
		PlaneTest.indices.vector.putSync(999_998, { primaryKey: 'stale-snapshot-mapping' });
		await PlaneTest.writeReloadMarker();
		await waitFor(() => indexReady(PlaneTest) && PlaneTest.indices.vector.getSync(999_998) === undefined, {
			timeout: 15_000,
			message: 'whole-table reload marker did not replace derived mappings',
		});
		await waitForKey(42, vectors.get(42));
	});

	it('rebuilds when a replacement worker replays a snapshot reload marker', async () => {
		PlaneTest.indices.vector.putSync(999_997, { primaryKey: 'stale-offline-snapshot-mapping' });
		await PlaneTest.derivedIndexRuntime.close();
		await PlaneTest.writeReloadMarker();
		resetDatabases();
		PlaneTest = defineTable();
		await waitFor(() => indexReady(PlaneTest) && PlaneTest.indices.vector.getSync(999_997) === undefined, {
			timeout: 15_000,
			message: 'replayed reload marker did not replace derived mappings',
		});
		await waitForKey(42, vectors.get(42));
	});

	it('recovers searchable native state across a database reset', async () => {
		const planePath = customIndex().planeFilePath();
		resetDatabases();
		PlaneTest = defineTable();
		await waitForKey(42, vectors.get(42));
		assert.ok(fs.existsSync(planePath));
	});

	it('rebuilds from primary records when its durable cursor is outside audit retention', async () => {
		const index = customIndex();
		const planePath = index.planeFilePath();
		// A live owner's shutdown barrier republishes the cursor it applied, so the stale cursor has to
		// be installed after the runtime has released — the shape of a restart onto a purged log.
		await PlaneTest.derivedIndexRuntime.close();
		PlaneTest.indices.vector.putSync(999_999, { primaryKey: 'stale-derived-mapping' });
		PlaneTest.indices.vector.putSync(DERIVED_INDEX_CURSOR_KEY, { format: 1, logs: { local: 1 } });

		resetDatabases();
		PlaneTest = defineTable();
		// The successor publishes ready on acquisition and meets the unresolvable cursor on its first
		// drain turn, so the rebuild is proven by the stale mapping's disappearance, not by a search.
		await waitFor(() => indexReady(PlaneTest) && PlaneTest.indices.vector.getSync(999_999) === undefined, {
			timeout: 15_000,
			message: 'the retention gap must replace stale derived mappings from primary records',
		});
		await waitForKey(42, vectors.get(42));
		assert.ok(fs.existsSync(planePath));
	});

	it('carries string, UUID and overflow-length primary keys through a plane sized by nativePlaneKeyCap', async () => {
		const Keyed = table({
			table: 'PlaneKeyed',
			database: DB,
			audit: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{
					name: 'vector',
					indexed: { type: 'HNSW', nativePlane: true, efConstruction: 200, nativePlaneKeyCap: '16' },
					type: 'Array',
				},
			],
		});
		await Keyed.indexingOperation;
		const index = Keyed.indices.vector.customIndex;
		const keys = ['a', '3f2504e0-4f89-11d3-9a0c-0305e82c3301', 'k'.repeat(80)];
		assert.deepEqual(
			keys.map((key) => pack(key).length),
			[2, 38, 82],
			'inline, inline, overflow'
		);
		const probe = makeVector(7);
		for (const key of keys) await Keyed.put(key, { vector: probe });
		const hits = await waitFor(
			async () => {
				if (!indexReady(Keyed)) return false;
				const found = await index.search(
					{ target: probe, comparator: 'sort', distance: 'cosine', ef: EF },
					{ transaction: undefined }
				);
				return found.length === keys.length ? found : false;
			},
			{ timeout: 15_000, message: 'keyed records did not become searchable' }
		);
		assert.deepEqual(new Set(hits.map((hit) => hit.key)), new Set(keys));
		const rows = await fromAsync(
			Keyed.search({ sort: { attribute: 'vector', target: probe, distance: 'cosine' }, select: ['id'], limit: 5 })
		);
		assert.deepEqual(new Set(rows.map((row) => row.id)), new Set(keys));
		assert.equal(index.getPlane().keyCap, 16, 'the directive value, a string, sets the plane keyCap');
		await Keyed.dropTable();
	});

	it('sizes the plane layer-0 slot from nativePlaneLayer0Cap', async () => {
		for (const [tableName, declared, expected] of [
			['PlaneLayer0Default', undefined, 64],
			['PlaneLayer0Declared', '128', 128],
		]) {
			const indexed = { type: 'HNSW', nativePlane: true, efConstruction: 200 };
			if (declared !== undefined) indexed.nativePlaneLayer0Cap = declared;
			const Sized = table({
				table: tableName,
				database: DB,
				audit: true,
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'vector', indexed, type: 'Array' },
				],
			});
			await Sized.indexingOperation;
			const index = Sized.indices.vector.customIndex;
			const probe = makeVector(13);
			await Sized.put('sized', { vector: probe });
			await waitFor(() => indexReady(Sized) && index.getPlane() != null, {
				timeout: 15_000,
				message: `${tableName} never attached a plane`,
			});
			assert.equal(index.getPlane().layer0Cap, expected);
			await Sized.dropTable();
		}
	});

	it('rebuilds rather than reusing a plane whose header cap differs from the index', async () => {
		const tableName = 'PlaneLayer0Mismatch';
		const declare = (layer0Cap) => {
			const indexed = { type: 'HNSW', nativePlane: true, efConstruction: 200 };
			if (layer0Cap !== undefined) indexed.nativePlaneLayer0Cap = layer0Cap;
			return table({
				table: tableName,
				database: DB,
				audit: true,
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'vector', indexed, type: 'Array' },
				],
			});
		};
		let Mismatch = declare(128);
		await Mismatch.indexingOperation;
		const probe = makeVector(17);
		await Mismatch.put('mismatch', { vector: probe });
		await waitFor(() => indexReady(Mismatch) && Mismatch.indices.vector.customIndex.getPlane() != null, {
			timeout: 15_000,
			message: 'the cap-128 plane never attached',
		});
		const planePath = Mismatch.indices.vector.customIndex.planeFilePath();
		assert.equal(Mismatch.indices.vector.customIndex.getPlane().layer0Cap, 128);

		// Drop the option from the PERSISTED declaration so redeclaring without it is not itself a
		// structural change. Otherwise databases.ts reindexes before any plane is opened and the
		// header comparison in getPlane never runs.
		const descriptor = Mismatch.dbisDB.getSync(`${tableName}/vector`);
		delete descriptor.indexed.nativePlaneLayer0Cap;
		Mismatch.dbisDB.putSync(`${tableName}/vector`, descriptor);

		resetDatabases();
		Mismatch = declare(undefined);
		const hit = await waitFor(
			async () => {
				const index = Mismatch.indices.vector.customIndex;
				if (!indexReady(Mismatch)) return false;
				const plane = index.getPlane();
				if (plane?.layer0Cap !== 64) return false;
				const found = await index.search(
					{ target: probe, comparator: 'sort', distance: 'cosine', ef: EF },
					{ transaction: undefined }
				);
				return [...found].some((entry) => entry.key === 'mismatch') && found;
			},
			{ timeout: 20_000, message: 'the mismatched plane never rebuilt at the configured cap' }
		);
		assert.ok(hit);
		assert.ok(fs.existsSync(planePath));
		await Mismatch.dropTable();
	});

	it('answers an empty index with no results instead of a rebuilding 503', async () => {
		const EmptyTable = table({
			table: 'PlaneEmpty',
			database: DB,
			audit: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'vector', indexed: { type: 'HNSW', nativePlane: true, efConstruction: 200 }, type: 'Array' },
			],
		});
		const index = EmptyTable.indices.vector.customIndex;
		await waitFor(() => indexReady(EmptyTable), {
			timeout: 15_000,
			message: 'the empty derived runtime never became ready',
		});
		const results = await index.search(
			{ target: makeVector(0), comparator: 'sort', distance: 'cosine', ef: EF },
			{ transaction: undefined }
		);
		assert.deepEqual([...results], []);
		// The search target must not publish a placeholder file: a concurrent first insert would
		// read it as another worker's in-progress create and reject the write for a full minute.
		assert.ok(!fs.existsSync(index.planeFilePath()));
		await EmptyTable.dropTable();
	});

	it('reports 503 rather than no results when a populated index has lost its file', async () => {
		const LostFile = table({
			table: 'PlaneLostFile',
			database: DB,
			audit: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'vector', indexed: { type: 'HNSW', nativePlane: true, efConstruction: 200 }, type: 'Array' },
			],
		});
		await LostFile.indexingOperation;
		const index = LostFile.indices.vector.customIndex;
		const probe = makeVector(5);
		await LostFile.put(1, { vector: probe });
		await waitFor(
			async () => {
				if (!indexReady(LostFile)) return false;
				const hits = await index.search(
					{ target: probe, comparator: 'sort', distance: 'cosine', ef: EF },
					{
						transaction: undefined,
					}
				);
				return [...hits].some((entry) => entry.key === 1);
			},
			{ timeout: 15_000, message: 'the populated index never became searchable' }
		);
		index.plane = undefined;
		fs.rmSync(index.planeFilePath(), { force: true });
		// The node mappings survive the file, so emptiness is not proven: answering [] here would
		// hide every indexed vector behind a query that looks successful.
		assert.throws(
			() => index.search({ target: probe, comparator: 'sort', distance: 'cosine', ef: EF }, { transaction: undefined }),
			/rebuilding/
		);
		await LostFile.dropTable();
	});

	describe('a vector write that reaches a lost plane file', function () {
		const COUNT = 10;

		async function populated(tableName) {
			const Table = nativePlaneTable(tableName);
			await Table.indexingOperation;
			for (let id = 1; id <= COUNT; id++) await Table.put(id, { vector: makeVector(id) });
			await waitForPublishedMappings(Table, COUNT);
			return Table;
		}

		// Called on the index directly, so it runs before any runtime turn could notice the loss
		// another way: the assertion is about the create guard alone.
		function assertCreateRefused(index) {
			assert.throws(() => index.applyDerivedValue(COUNT + 1, makeVector(COUNT + 1), 1), /unavailable/);
			assert.ok(!fs.existsSync(index.planeFilePath()), 'no empty plane may be created under surviving mappings');
		}

		it('refuses to create an empty plane when the file is gone, and rebuilds', async () => {
			const Lost = await populated('PlaneLostWrite');
			const index = Lost.indices.vector.customIndex;
			index.plane = undefined;
			fs.rmSync(index.planeFilePath(), { force: true });
			assertCreateRefused(index);
			await Lost.put(COUNT + 1, { vector: makeVector(COUNT + 1) });
			await waitForKeys(Lost, range(1, COUNT + 1));
			await Lost.dropTable();
		});

		it('refuses to create an empty plane after removing an unopenable file, and rebuilds', async () => {
			const Unopenable = await populated('PlaneUnopenableWrite');
			const index = Unopenable.indices.vector.customIndex;
			const planePath = index.planeFilePath();
			index.plane = undefined;
			writeAbandonedCreate(planePath);
			assert.equal(index.getPlane(), null);
			assert.ok(!fs.existsSync(planePath), 'an unopenable file past the create window is removed');
			index.planeRetryAt = 0;
			assertCreateRefused(index);
			await Unopenable.put(COUNT + 1, { vector: makeVector(COUNT + 1) });
			await waitForKeys(Unopenable, range(1, COUNT + 1));
			await Unopenable.dropTable();
		});

		it('recreates an unopenable leftover at once when no mapping survives it', async () => {
			const Leftover = nativePlaneTable('PlaneLeftoverCreate');
			await Leftover.indexingOperation;
			const index = Leftover.indices.vector.customIndex;
			await waitFor(() => indexReady(Leftover), { timeout: 15_000, message: 'the empty index never became ready' });
			let resets = 0;
			index.resetDerivedStorage = function () {
				resets++;
				return Object.getPrototypeOf(this).resetDerivedStorage.call(this);
			};
			writeAbandonedCreate(index.planeFilePath());
			await Leftover.put(1, { vector: makeVector(1) });
			await waitForKeys(Leftover, [1]);
			assert.equal(resets, 0, 'an empty index replaces an interrupted create without a rebuild');
			await Leftover.dropTable();
		});
	});

	it('requires audit logging and native construction geometry', () => {
		assert.throws(
			() =>
				table({
					table: 'PlaneNoAudit',
					database: DB,
					audit: false,
					attributes: [
						{ name: 'id', isPrimaryKey: true },
						{ name: 'vector', indexed: { type: 'HNSW', nativePlane: true }, type: 'Array' },
					],
				}),
			/audit logging/
		);
		assert.throws(
			() =>
				table({
					table: 'PlaneBadGeometry',
					database: DB,
					audit: true,
					attributes: [
						{ name: 'id', isPrimaryKey: true },
						{ name: 'vector', indexed: { type: 'HNSW', nativePlane: true, M: 8 }, type: 'Array' },
					],
				}),
			/requires M=16/
		);
		for (const bad of [[], { length: -1 }, { length: 1.5 }, {}]) {
			assert.throws(
				() => customIndex().prepareCommitted('bad-vector', bad, undefined, { transaction: {} }),
				/must be an array of at least one number/,
				`${JSON.stringify(bad)} must not reach the plane`
			);
		}
		// An already-audited table must not be able to turn auditing off underneath a nativePlane
		// index: nothing clears Table.audit, so the descriptor would persist audit: false and the
		// next process start would fail catalog load on the derived-index attach.
		assert.throws(
			() =>
				table({
					table: 'PlaneTest',
					database: DB,
					audit: false,
					attributes: [
						{ name: 'id', isPrimaryKey: true },
						{ name: 'name', indexed: true },
						{
							name: 'vector',
							indexed: { type: 'HNSW', nativePlane: true, efConstruction: 200 },
							type: 'Array',
						},
					],
				}),
			/audit logging/
		);
	});

	(process.env.HNSW_NATIVE_REBUILD_BENCHMARK ? it : it.skip)(
		'sustains the native rebuild insertion floor for 100k records',
		async function () {
			this.timeout(180_000);
			const total = 100_000;
			const index = customIndex();
			const startedAt = Date.now();
			for (let id = 100_000; id < 100_000 + total; id++) {
				index.applyDerivedValue(id, makeVector(id), id);
				if (id % 10_000 === 9_999) {
					await index.flushDerived(id);
					const indexed = id - 100_000 + 1;
					const rate = Math.round(indexed / Math.max((Date.now() - startedAt) / 1_000, 0.001));
					const eta = Math.ceil((total - indexed) / Math.max(rate, 1));
					console.log(`Native rebuild benchmark: ${indexed}/${total} records, ${rate}/s, ETA ${eta}s`);
				}
			}
			const rate = total / Math.max((Date.now() - startedAt) / 1_000, 0.001);
			assert.ok(rate >= 1_000, `native rebuild rate ${Math.round(rate)}/s is below the 1,000/s floor`);
		}
	);

	it('removes the native file when the table is dropped', async () => {
		const planePath = customIndex().planeFilePath();
		await PlaneTest.dropTable();
		assert.ok(!fs.existsSync(planePath));
	});
});

describe('HNSW native plane across a backup restore', function () {
	if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') return; // restore_backup is RocksDB-only
	if (!getPlaneBinding() || !('keyCap' in getPlaneBinding().prototype)) {
		it.skip('skipped: the @harperfast/hnsw native module (0.3.0 or later) is unavailable', () => {});
		return;
	}
	this.timeout(60_000);
	const COUNT = 30;
	let sequence = 0;
	const databases = [];

	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		// an analytics flush rescans the storage path and would hold the database a restore closes
		setAnalyticsEnabled(false);
	});
	after(() => {
		setAnalyticsEnabled(true);
		for (const database of databases) fs.rmSync(backupDirForDatabase(database), { recursive: true, force: true });
	});

	async function restoredTables() {
		const database = `vector_plane_restore_${++sequence}`;
		databases.push(database);
		const Populated = nativePlaneTable('Populated', database);
		const Empty = nativePlaneTable('Empty', database);
		await Promise.all([Populated.indexingOperation, Empty.indexingOperation]);
		for (let id = 1; id <= COUNT; id++) await Populated.put(id, { vector: makeVector(id) });
		await waitForPublishedMappings(Populated, COUNT);
		await waitFor(() => Empty.indices.vector.getSync(DERIVED_INDEX_CURSOR_KEY) !== undefined, {
			timeout: 15_000,
			message: 'the empty index never wrote a durable cursor',
		});
		const planePath = Populated.indices.vector.customIndex.planeFilePath();
		const databasePath = Populated.primaryStore.rootStore.path;
		assert.ok(fs.existsSync(planePath));
		await Populated.auditStore.rootStore.flush({ allowWriteStall: true });
		const { backup_id: backupId } = await createBackupOffline(database);
		assert.ok(await closeDatabase(database));
		await restoreBackupOffline(database, backupId);
		assert.ok(!fs.existsSync(planePath), 'precondition: the restore leaves no plane file');
		return { database, databasePath, planePath };
	}

	function reopen(database) {
		return { Populated: nativePlaneTable('Populated', database), Empty: nativePlaneTable('Empty', database) };
	}

	it('proves the restored generation without starting its derived indexes', async () => {
		const { database, databasePath } = await restoredTables();
		const generation = openRestoredGeneration(databasePath, database);
		try {
			assert.equal(generation.tables.Populated.derivedIndexRuntime, undefined);
			assert.notEqual(
				generation.tables.Populated.indices.vector.getSync(DERIVED_INDEX_CURSOR_KEY),
				undefined,
				"the restore child's proof left the restored cursor as the backup had it"
			);
		} finally {
			assert.deepEqual(closeRestoredGeneration(databasePath, generation), []);
		}
	});

	it('rebuilds the restored index from records before any search or write reaches it', async () => {
		const { database, planePath } = await restoredTables();
		const resetStores = [];
		const prototype = HierarchicalNavigableSmallWorld.prototype;
		const resetDerivedStorage = prototype.resetDerivedStorage;
		prototype.resetDerivedStorage = function () {
			resetStores.push(this.indexStore.name);
			return resetDerivedStorage.call(this);
		};
		try {
			const { Populated, Empty } = reopen(database);
			await waitFor(() => fs.existsSync(planePath) && indexReady(Populated), {
				timeout: 20_000,
				message: 'the restored index stayed on its restored cursor instead of rebuilding its plane',
			});
			await waitForKeys(Populated, range(1, COUNT));
			await waitFor(() => indexReady(Empty), {
				timeout: 15_000,
				message: 'the restored empty index never became ready',
			});
			assert.ok(
				!resetStores.includes(Empty.indices.vector.name),
				'an index with no node mappings resumes its restored cursor without a file'
			);
		} finally {
			prototype.resetDerivedStorage = resetDerivedStorage;
		}
	});

	it('keeps every restored vector when a write comes before the first search', async () => {
		const { database } = await restoredTables();
		const { Populated } = reopen(database);
		await Populated.put(COUNT + 1, { vector: makeVector(COUNT + 1) });
		// No search until the write has reached the index: a search that sees the missing file first
		// asks for a rebuild by itself, which is the other ordering.
		await waitFor(() => typeof Populated.indices.vector.getSync([Symbol.for('key'), COUNT + 1])?.id === 'number', {
			timeout: 15_000,
			message: 'the write after the restore never reached the index',
		});
		await waitForKeys(Populated, range(1, COUNT + 1));
	});

	it('keeps every restored vector when a search comes first', async () => {
		const { database } = await restoredTables();
		const { Populated } = reopen(database);
		await waitForKeys(Populated, range(1, COUNT));
		await Populated.put(COUNT + 1, { vector: makeVector(COUNT + 1) });
		await waitForKeys(Populated, range(1, COUNT + 1));
	});
});

describe('HNSW native plane allow-set filtering (#2688)', function () {
	if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') return;
	if (!getPlaneBinding() || !('keyCap' in getPlaneBinding().prototype)) {
		it.skip('skipped: the installed @harperfast/hnsw cannot store host keys', () => {});
		return;
	}
	this.timeout(60_000);
	const COUNT = 300;
	const nativeDefaultSwitch = process.env.HNSW_NO_NATIVE_DEFAULT;
	let AllowPlane;
	const allowVectors = new Map();

	function customIndex() {
		return AllowPlane.indices.vector.customIndex;
	}
	/** ids 0…COUNT-1 laid along one axis, so the nearest neighbours of vector(i) are its id neighbours. */
	function allowVector(i) {
		const vector = new Array(DIMS).fill(0.01);
		vector[0] = 1;
		vector[1] = i / COUNT;
		return vector;
	}
	function tenantOf(i) {
		return i % 3 === 0 ? 'a' : 'b';
	}
	/** A CandidateKeyPlan over a known id set, so the plane's admission path is exercised on its own. */
	function planFor(ids, complete = true) {
		const keys = new CandidateKeySet();
		for (const id of ids) keys.add(id);
		return { estimatedCount: ids.length, collect: () => ({ keys, complete }) };
	}

	before(async () => {
		delete process.env.HNSW_NO_NATIVE_DEFAULT;
		setupTestDBPath();
		setMainIsWorker(true);
		AllowPlane = table({
			table: 'PlaneAllow',
			database: 'vector-plane-allow',
			audit: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'tenant', indexed: true },
				{ name: 'note' },
				{ name: 'vector', indexed: { type: 'HNSW' }, type: 'Array' },
			],
		});
		assert.equal(
			AllowPlane.attributes.find((attribute) => attribute.name === 'vector').indexed.nativePlane,
			true,
			'this suite must exercise the native plane'
		);
		await AllowPlane.indexingOperation;
		for (let i = 0; i < COUNT; i++) {
			const vector = allowVector(i);
			allowVectors.set(i, vector);
			await AllowPlane.put(i, { tenant: tenantOf(i), note: i % 2 === 0 ? 'keep' : 'drop', vector });
		}
		await waitFor(
			() => {
				if (!indexReady(AllowPlane)) return false;
				let mappings = 0;
				for (const { value } of AllowPlane.indices.vector.getRange()) if (typeof value?.id === 'number') mappings++;
				return mappings >= COUNT;
			},
			{ timeout: 30_000, message: 'post-commit native delivery did not drain' }
		);
	});

	after(async () => {
		await AllowPlane?.dropTable();
		if (nativeDefaultSwitch === undefined) delete process.env.HNSW_NO_NATIVE_DEFAULT;
		else process.env.HNSW_NO_NATIVE_DEFAULT = nativeDefaultSwitch;
	});

	it('serves a complete plan without loading a record to admit', async () => {
		const allowed = [];
		for (let i = 0; i < COUNT; i += 3) allowed.push(i);
		let predicateCalls = 0;
		const entries = await customIndex().search(
			{ target: allowVectors.get(0), comparator: 'sort', distance: 'cosine', ef: 100 },
			{ transaction: undefined },
			{
				filter: () => {
					predicateCalls++;
					return true;
				},
				candidateKeys: planFor(allowed),
			}
		);
		assert.strictEqual(predicateCalls, 0, "a fully covered filter never reaches the caller's predicate");
		assert.strictEqual(entries.filterEvaluations, 0, 'no record is loaded to admit');
		assert.strictEqual(entries.candidateKeys, allowed.length);
		assert.ok(entries.length > 0);
		const admitted = new Set(allowed);
		assert.ok(
			entries.every((entry) => admitted.has(entry.key)),
			'the allow-set alone decided admission'
		);
		assert.deepStrictEqual(
			entries.slice(0, 4).map((entry) => entry.key),
			[0, 3, 6, 9]
		);
	});

	it('gates the residual predicate behind the allow-set on an incomplete plan', async () => {
		const allowed = [];
		for (let i = 0; i < COUNT; i += 3) allowed.push(i);
		const seen = [];
		const entries = await customIndex().search(
			{ target: allowVectors.get(0), comparator: 'sort', distance: 'cosine', ef: 100 },
			{ transaction: undefined },
			{
				filter: (primaryKey) => {
					seen.push(primaryKey);
					return Number(primaryKey) % 2 === 0;
				},
				candidateKeys: planFor(allowed, false),
			}
		);
		const admitted = new Set(allowed);
		assert.ok(seen.length > 0, 'the residual predicate ran');
		assert.ok(
			seen.every((primaryKey) => admitted.has(primaryKey)),
			'no key the allow-set excludes reaches a record load'
		);
		assert.ok(
			entries.every((entry) => admitted.has(entry.key) && entry.key % 2 === 0),
			'both terms hold on every result'
		);
	});

	it('an empty allow-set returns nothing', async () => {
		const entries = await customIndex().search(
			{ target: allowVectors.get(0), comparator: 'sort', distance: 'cosine', ef: 100 },
			{ transaction: undefined },
			{ filter: () => true, candidateKeys: planFor([]) }
		);
		assert.strictEqual(entries.length, 0);
		assert.strictEqual(entries.filterEvaluations, 0);
	});

	it('runs the whole Table.search route over the allow-set', async () => {
		const sort = { attribute: 'vector', target: allowVectors.get(0), distance: 'cosine' };
		const customIndexInstance = customIndex();
		const original = customIndexInstance.search;
		let captured;
		customIndexInstance.search = function (condition, context, options) {
			const searched = original.call(this, condition, context, options);
			captured = { options, searched };
			return searched;
		};
		try {
			const results = await fromAsync(
				AllowPlane.search(
					{
						conditions: [
							{ attribute: 'vector', comparator: 'sort', ...sort },
							{ attribute: 'tenant', comparator: 'equals', value: 'a' },
						],
						sort,
						enforceExecutionOrder: true,
						select: ['id', 'tenant'],
						limit: 5,
					},
					{}
				)
			);
			const entries = await captured.searched;
			assert.strictEqual(entries.filterEvaluations, 0, 'the traversal loaded no record to admit');
			assert.strictEqual(entries.candidateKeys, 100);
			assert.deepStrictEqual(
				results.map((record) => record.id),
				[0, 3, 6, 9, 12]
			);
			assert.ok(results.every((record) => record.tenant === 'a'));
		} finally {
			customIndexInstance.search = original;
		}
	});

	it('a record guard keeps the predicate and still returns only authorized rows', async () => {
		const sort = { attribute: 'vector', target: allowVectors.get(0), distance: 'cosine' };
		const results = await fromAsync(
			AllowPlane.search(
				{
					conditions: [
						{ attribute: 'vector', comparator: 'sort', ...sort },
						{ attribute: 'tenant', comparator: 'equals', value: 'a' },
					],
					sort,
					enforceExecutionOrder: true,
					rowFilter: (record) => record.note === 'keep',
					select: ['id', 'tenant', 'note'],
					limit: 4,
				},
				{}
			)
		);
		// tenant 'a' is a multiple of 3, note 'keep' is even — the multiples of 6.
		assert.deepStrictEqual(
			results.map((record) => record.id),
			[0, 6, 12, 18]
		);
	});

	it('keeps every node reachable when a replay re-delivers a value still pending', async () => {
		const Replayed = table({
			table: 'PlaneAllowReplay',
			database: 'vector-plane-allow',
			audit: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'vector', indexed: { type: 'HNSW' }, type: 'Array' },
			],
		});
		try {
			await Replayed.indexingOperation;
			// activates the derived index, so its first rebuild cannot reset the plane under the applies below
			const anchor = new Array(DIMS).fill(0.01);
			anchor[0] = -1;
			await Replayed.put(COUNT, { vector: anchor });
			await waitFor(() => indexReady(Replayed), { timeout: 30_000, message: 'the derived index did not activate' });
			const index = Replayed.indices.vector.customIndex;
			for (let i = 0; i < COUNT; i++) {
				index.applyDerivedValue(i, allowVector(i), 1);
				if (i === 16) index.applyDerivedValue(i, allowVector(i), 1);
			}
			await index.flushDerived();
			const allowed = [];
			for (let i = 0; i < COUNT; i += 3) allowed.push(i);
			const entries = await index.search(
				{ target: allowVectors.get(0), comparator: 'sort', distance: 'cosine', ef: 100 },
				{ transaction: undefined },
				{ filter: () => true, candidateKeys: planFor(allowed) }
			);
			assert.deepStrictEqual(
				entries.map((entry) => entry.key),
				allowed,
				'every allowed node is reached, nearest first'
			);
		} finally {
			await Replayed.dropTable();
		}
	});
});
