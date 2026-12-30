require('../testUtils');
const assert = require('node:assert');
const { waitFor } = require('../waitFor.js');
const { databases, resetDatabases, table } = require('#src/resources/databases');

const DATABASE = 'index_handoff';
const ROWS = 40;
const DIMENSIONS = 4;
const COSINE = { nativePlane: false };
const EUCLIDEAN = { nativePlane: false, distance: 'euclidean' };
const NATIVE = { nativePlane: true };

const rowId = (i) => `row-${String(i).padStart(3, '0')}`;
function vectorOf(seed) {
	let state = (seed * 7919 + 1) >>> 0;
	return Array.from({ length: DIMENSIONS }, () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 2 ** 31 - 1;
	});
}

function declare(name, options, vector = {}, audit = true) {
	return table({
		table: name,
		database: DATABASE,
		audit,
		attributes: [
			{ name: 'id', isPrimaryKey: true },
			{ name: 'source', type: 'Array' },
			{ name: 'vec', type: 'Array', indexed: { type: 'HNSW', ...options }, ...vector },
		],
	});
}

async function search(Table, target, limit = ROWS * 2) {
	const ids = [];
	const sort = { attribute: 'vec', target, waitForIndexMilliseconds: 10000 };
	for await (const row of Table.search({ sort, select: ['id'], limit })) ids.push(row.id);
	return ids;
}

async function assertFindsEveryRow(Table) {
	const wanted = [];
	for await (const row of Table.search({ select: ['id'] })) wanted.push(row.id);
	let found;
	await waitFor(async () => {
		try {
			found = (await search(Table, vectorOf(0))).sort();
		} catch (error) {
			if (error.statusCode === 503) return false;
			throw error;
		}
		return found.length === wanted.length;
	}, 20000).catch(() => {});
	assert.deepStrictEqual(found, wanted.sort());
}

async function populate(name, options, rows = ROWS, vector, audit) {
	const Table = declare(name, options, vector, audit);
	for (let i = 0; i < rows; i++) await Table.put({ id: rowId(i), vec: vectorOf(i) });
	if (rows > 0) await assertFindsEveryRow(Table);
	return Table;
}

const contentsOf = (index) =>
	[...index.getRange({ start: true })].map(({ key, value }) => JSON.stringify([key, value]));
const lockKeyOf = (index) => `derived-index:hnsw:${index.name}:runner`;

/** What a thread sees when another one has declared `options` and has not cleared the index yet. */
function reloadAsDeclaredElsewhere(
	Table,
	options,
	build = { indexingPID: process.pid, indexingBuildId: '0123456789abcdef' }
) {
	const key = `${Table.tableName}/vec`;
	Table.dbisDB.putSync(key, { ...Table.dbisDB.getSync(key), indexed: { type: 'HNSW', ...options }, ...build });
	resetDatabases();
	return databases[DATABASE][Table.tableName];
}

/** Declares `options` and runs `during` once the threads are fenced, with the clear held off by the runner lock. */
async function changeWhileHeld(Table, options, during, vector) {
	const { rootStore } = Table.primaryStore;
	const lockKey = lockKeyOf(Table.indices.vec);
	await waitFor(() => rootStore.tryLock(lockKey), 20000);
	let Changed;
	try {
		Changed = declare(Table.tableName, options, vector);
		assert.ok(Changed.indexingOperation, 'the change claims a build');
		const { tryLock } = rootStore;
		let refused = false;
		rootStore.tryLock = function (key, ...rest) {
			const locked = tryLock.call(this, key, ...rest);
			if (key === lockKey && !locked) refused = true;
			return locked;
		};
		try {
			await waitFor(() => refused, 20000);
			await during(Changed);
		} finally {
			delete rootStore.tryLock;
		}
	} finally {
		rootStore.unlock(lockKey);
	}
	return Changed;
}

/** Makes the first `times` native commits of a write to `id` conflict for real; `count()` is how many have. */
function conflictCommits(Table, id, times) {
	const { Transaction } = require('../rocksdbBindings.mts').rocksdbBindings();
	const { commit } = Transaction.prototype;
	const { db } = Table.primaryStore.store;
	let conflicts = 0;
	Transaction.prototype.commit = async function (...args) {
		if (this.store?.db !== db || conflicts === times) return commit.apply(this, args);
		Table.primaryStore.removeSync(id);
		await commit.apply(this, args);
		conflicts++;
		// what a handle without coordinated retry reports, which backs off longer after each conflict
		throw Object.assign(new Error('conflict'), { code: 'ERR_BUSY' });
	};
	return { count: () => conflicts, restore: () => (Transaction.prototype.commit = commit) };
}

/** Fails the first `times` catalog reloads that find the build of `Table` finished; returns a function that stops it. */
function failFinishedReloads(Table, times, onFailure) {
	const { dbisDB, tableName } = Table;
	const { getRange } = dbisDB;
	const restore = () => delete dbisDB.getRange;
	dbisDB.getRange = function (...args) {
		if (dbisDB.getSync(`${tableName}/vec`).indexingPID) return getRange.apply(this, args);
		if (--times === 0) restore();
		onFailure();
		throw new Error('reload failed for the test');
	};
	return restore;
}

module.exports = {
	conflictCommits,
	failFinishedReloads,
	DATABASE,
	ROWS,
	COSINE,
	EUCLIDEAN,
	NATIVE,
	rowId,
	vectorOf,
	declare,
	search,
	assertFindsEveryRow,
	populate,
	contentsOf,
	reloadAsDeclaredElsewhere,
	changeWhileHeld,
};
