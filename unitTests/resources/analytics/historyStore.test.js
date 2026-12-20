'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { RocksDatabase } = require('@harperfast/rocksdb-js');
const {
	HistoryStore,
	MAX_SERIES_PER_ENTRY,
	MAX_BUCKETS_PER_ROLLUP,
	OVERFLOW_PATH,
	tiersFrom,
	nextDouble,
} = require('#src/resources/analytics/historyStore');
const { stateToRow } = require('#src/resources/analytics/historyBlock');
const { Histogram, HistogramSum, RELATIVE_ERROR, binValues } = require('#src/resources/analytics/historyHistogram');
const { samples, exactShape, shapeOf, SHAPES } = require('./histogramSamples.cjs');

const TIERS = [
	{ name: 'tier-1', period: 0, retention: 3600000 },
	{ name: 'tier-1000', period: 1000, retention: 3600000 },
	{ name: 'tier-4000', period: 4000, retention: 3600000 },
];

let directory;
const open = [];
function openStore(tiers = TIERS) {
	const store = new HistoryStore(directory, tiers);
	open.push(store);
	return store;
}
async function closeStore(store) {
	open.splice(open.indexOf(store), 1);
	await store.close();
}

// the bucket counts of a series' values, each a value or a `{ value, count }`
function histogramOf(points) {
	const histogram = new Histogram();
	for (const point of points) {
		if (typeof point === 'number') histogram.record(point);
		else histogram.record(point.value, point.count);
	}
	return histogram;
}

/** A cycle whose first hdb_analytics id is `at`; a row is a row, or `[row, the values it summarizes]`. */
function cycle(at, rows) {
	return {
		min: at,
		rows: rows.map((row) => (Array.isArray(row) ? { row: row[0], histogram: histogramOf(row[1]) } : { row })),
	};
}

function entriesOf(store, tier, metric, start = 0) {
	return [...store.entries(tier, start, metric)];
}

function rowsOf(store, entry, metric) {
	const block = entry.blocks.get(metric);
	return block.ids.map((id, index) => stateToRow(block.states[index], { ...store.labels(id) }));
}

describe('analytics history store', function () {
	beforeEach(() => {
		directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harper-history-'));
	});
	afterEach(async () => {
		for (const store of open.splice(0)) await store.close();
		if (directory) fs.rmSync(directory, { recursive: true, force: true });
	});

	it('writes one wide record per cycle and reads back a single metric field', async () => {
		const store = openStore();
		await store.writeCycle(
			cycle(1000, [
				[
					{ metric: 'duration', path: 'a', type: 'GET', count: 3, mean: 4, p90: 6, period: 60000, time: 999 },
					[4, 5, 6],
				],
				{ metric: 'duration', path: 'b', count: 1, mean: 2, period: 60000, time: 999 },
				{ metric: 'memory', heapUsed: 10, count: 2, period: 60000, time: 1000 },
			])
		);
		const [entry] = entriesOf(store, 0, 'memory');
		assert.strictEqual(entry.key, 1000);
		// only the asked-for metric is decoded, and the others are not even listed
		assert.deepStrictEqual([...entry.blocks.keys()], ['memory']);
		assert.deepStrictEqual(entry.metrics, []);
		assert.deepStrictEqual(rowsOf(store, entry, 'memory'), [
			{ metric: 'memory', heapUsed: 10, count: 2, period: 60000, time: 1000 },
		]);
		const [withDuration] = entriesOf(store, 0, 'duration');
		assert.deepStrictEqual(rowsOf(store, withDuration, 'duration'), [
			{ metric: 'duration', path: 'a', type: 'GET', count: 3, mean: 4, p90: 6, period: 60000, time: 999 },
			{ metric: 'duration', path: 'b', count: 1, mean: 2, period: 60000, time: 999 },
		]);
		assert.strictEqual(withDuration.key, 1000);
		// the first entry's key is the cutover reads splice the table at, kept across restarts
		assert.strictEqual(store.firstKey, 1000);
		await store.writeCycle(cycle(2000, [{ metric: 'memory', heapUsed: 12, count: 1 }]));
		assert.strictEqual(store.firstKey, 1000);
		// the record is a structon struct keyed by metric: one structure for one metric set
		const raw = [...store.db.useLog('tier-1').query({ start: 0 })][0].data;
		assert.ok(raw[0] >= 0x20 && raw[0] < 0x3b, `struct header, got 0x${raw[0].toString(16)}`);
	});

	it('records each tier retention with its transaction log', async () => {
		const tiers = tiersFrom([{ retention: '12h' }, { period: 300, retention: '7d' }, { period: 1800 }]);
		assert.deepStrictEqual(
			tiers.map(({ name, period, retention }) => [name, period, retention]),
			[
				['tier-1', 0, 12 * 3600000],
				['tier-300000', 300000, 7 * 86400000],
				['tier-1800000', 1800000, 365 * 86400000],
			]
		);
		const store = openStore(tiers);
		await store.writeCycle(cycle(1000, [{ metric: 'm', count: 1 }]));
		for (const tier of tiers) {
			const { config } = store.db.useLog(tier.name).getStats();
			assert.strictEqual(config.retentionMs, tier.retention, tier.name);
			assert.strictEqual(config.policyRecorded, true, tier.name);
		}
	});

	it('purges a tier past its retention by age, whatever its rollup did, although its commits write nothing to the store', async function () {
		this.timeout(30000);
		const tiers = [{ name: 'tier-1', period: 0, retention: 1000, maxSize: 512 }, ...TIERS.slice(1)];
		const store = openStore(tiers);
		const start = Date.now();
		for (let i = 0; i < 20; i++)
			await store.writeCycle(cycle(start + i * 10, [{ metric: 'm', path: 'p' + i, count: 1 }]));
		await store.maintain(0);
		assert.ok(store.db.useLog('tier-1').getStats().fileCount > 1, 'small files rotated');
		await delay(1500);
		await store.writeCycle(cycle(Date.now(), [{ metric: 'm', count: 1 }]));
		await store.maintain(start + 3600000 * 2);
		const remaining = entriesOf(store, 0, 'm');
		assert.ok(remaining.length < 21, `purged, ${remaining.length} entries left`);
		assert.ok(
			remaining.every((entry) => entry.key >= start + 190),
			'only the newest files are left'
		);
	});

	it('rolls tier 1 up into epoch buckets with summed counts and merged histograms', async () => {
		const store = openStore();
		for (let i = 0; i < 6; i++) {
			const at = 10000 + i * 400;
			await store.writeCycle(
				cycle(at, [
					[
						{ metric: 'duration', path: 'a', count: 2, mean: i, period: 400, time: at },
						[{ value: 10 * (i + 1), count: 2 }],
					],
				])
			);
		}
		// cycles at 10000 … 12000: the 10000 and 11000 buckets are closed, 12000's is not
		assert.strictEqual(await store.rollup(0), 2);
		const [bucket] = entriesOf(store, 1, 'duration');
		assert.strictEqual(bucket.key, 10000);
		const [row] = rowsOf(store, bucket, 'duration');
		const state = bucket.blocks.get('duration').states[0];
		assert.strictEqual(state.rows, 3);
		assert.strictEqual(state.numbers.get('count').value * state.numbers.get('count').weight, 6);
		assert.strictEqual(row.mean, 1);
		assert.strictEqual(row.count, 2);
		assert.ok(Math.abs(row.p90 - 30) <= 30 * RELATIVE_ERROR, `p90 ${row.p90}`);
		assert.ok(Math.abs(row.median - 20) <= 20 * RELATIVE_ERROR, `median ${row.median}`);
	});

	it('holds the exact bucket counts of the values behind every tier, through both rollups', async () => {
		const store = openStore();
		const cycles = [];
		// cycles every 500 from 8000 to 14000: six closed tier-2 buckets, and the tier-3 bucket 8000 to 12000
		for (let i = 0; i <= 12; i++) {
			const at = 8000 + i * 500;
			const values = samples(SHAPES[i % SHAPES.length], 200 + i * 40, i + 1, 10);
			if (i % 4 === 0) values.push(0, -2.5, -700);
			// two threads' reports, summed as the aggregation sums them
			const sum = new HistogramSum();
			for (const part of [values.slice(0, 30), values.slice(30)])
				sum.add(
					binValues(
						Float32Array.from(part),
						part.reduce((total, value) => total + value, 0)
					)
				);
			await store.writeCycle({
				min: at,
				rows: [
					{
						row: { metric: 'duration', path: 'a', count: values.length, mean: 1, period: 500, time: at },
						histogram: sum.histogram(),
					},
				],
			});
			cycles.push(values);
		}
		const stored = (tier) =>
			entriesOf(store, tier, 'duration').map((entry) => shapeOf(entry.blocks.get('duration').states[0].histogram));
		assert.deepStrictEqual(stored(0), cycles.map(exactShape));
		assert.strictEqual(await store.rollup(0), 6);
		assert.deepStrictEqual(
			stored(1),
			[0, 2, 4, 6, 8, 10].map((first) => exactShape([...cycles[first], ...cycles[first + 1]]))
		);
		assert.strictEqual(await store.rollup(1), 1);
		assert.deepStrictEqual(stored(2), [exactShape(cycles.slice(0, 8).flat())]);
	});

	it('resumes rollups from the newest coarser entry after a restart, without skipping or repeating a bucket', async () => {
		let store = openStore();
		const write = (at) => store.writeCycle(cycle(at, [{ metric: 'm', count: 1, period: 500 }]));
		for (let at = 20000; at < 23500; at += 500) await write(at);
		assert.strictEqual(await store.rollup(0), 3);
		await closeStore(store);
		store = openStore();
		for (let at = 23500; at < 26500; at += 500) await write(at);
		// three more closed buckets: 23000 (with the cycles from both runs), 24000, 25000
		assert.strictEqual(await store.rollup(0), 3);
		assert.strictEqual(await store.rollup(0), 0);
		const buckets = entriesOf(store, 1, 'm');
		assert.deepStrictEqual(
			buckets.map((entry) => [entry.key, entry.blocks.get('m').states[0].rows]),
			[
				[20000, 2],
				[21000, 2],
				[22000, 2],
				[23000, 2],
				[24000, 2],
				[25000, 2],
			]
		);
		// tier 2 into tier 3 follows the same cursor
		assert.strictEqual(await store.rollup(1), 1);
		const [coarse] = entriesOf(store, 2, 'm');
		assert.strictEqual(coarse.key, 20000);
		assert.strictEqual(coarse.blocks.get('m').states[0].rows, 8);
	});

	it('drains a backlog longer than one call can fold over later calls, skipping empty buckets', async () => {
		const store = openStore();
		const buckets = MAX_BUCKETS_PER_ROLLUP + 5;
		for (let i = 0; i <= buckets; i++) {
			// every other bucket is empty: the node was down
			await store.writeCycle(cycle(100000 + i * 2000, [{ metric: 'm', count: 1 }]));
		}
		assert.strictEqual(await store.rollup(0), MAX_BUCKETS_PER_ROLLUP);
		assert.strictEqual(await store.rollup(0), buckets - MAX_BUCKETS_PER_ROLLUP);
		assert.strictEqual(await store.rollup(0), 0);
		const keys = entriesOf(store, 1, 'm').map((entry) => entry.key);
		assert.strictEqual(keys.length, buckets);
		assert.ok(keys.every((key, i) => key === 100000 + i * 2000));
	});

	it('folds series past the per-entry cap into the overflow series', async () => {
		const store = openStore();
		const rows = [];
		for (let i = 0; i < MAX_SERIES_PER_ENTRY + 10; i++) rows.push({ metric: 'wide', path: 'p' + i, count: i + 1 });
		await store.writeCycle(cycle(5000, rows));
		const [entry] = entriesOf(store, 0, 'wide');
		const block = entry.blocks.get('wide');
		assert.strictEqual(block.ids.length, MAX_SERIES_PER_ENTRY);
		const overflow = rowsOf(store, entry, 'wide').find((row) => row.path === OVERFLOW_PATH);
		// the eleven lightest series, counts 1 through 11, summed into one series of the cycle
		assert.strictEqual(overflow.count, 66);
		assert.strictEqual(block.states[block.ids.length - 1].rows, 1);
		assert.ok(!rowsOf(store, entry, 'wide').some((row) => row.path === 'p0'));
	});

	it('keeps keys increasing within a tier when a cycle id is not past the newest key', async () => {
		const store = openStore();
		await store.writeCycle(cycle(7000, [{ metric: 'm', count: 1 }]));
		await store.writeCycle(cycle(6000, [{ metric: 'm', count: 1 }]));
		const keys = entriesOf(store, 0, 'm').map((entry) => entry.key);
		assert.deepStrictEqual(keys, [7000, nextDouble(7000)]);
	});

	it('makes series definitions durable before the entry that uses them, and reloads them after a failed append', async () => {
		const store = openStore();
		const calls = [];
		const { syncWal, transaction } = store.db;
		store.db.syncWal = function () {
			calls.push('syncWal');
			return syncWal.call(this);
		};
		store.db.transaction = function (...args) {
			calls.push('append');
			if (calls.filter((call) => call === 'append').length === 1) return Promise.reject(new Error('disk is full'));
			return transaction.apply(this, args);
		};
		await assert.rejects(store.writeCycle(cycle(8000, [{ metric: 'm', path: 'x', count: 1 }])), /disk is full/);
		assert.deepStrictEqual(calls, ['syncWal', 'append']);
		// the cutover names a committed entry, so the failed first cycle is still the table's
		assert.strictEqual(store.firstKey, undefined);
		await store.writeCycle(
			cycle(9000, [
				{ metric: 'm', path: 'x', count: 1 },
				{ metric: 'm', path: 'y', count: 1 },
			])
		);
		// the second write defines only the new series, so it syncs again
		assert.deepStrictEqual(calls, ['syncWal', 'append', 'syncWal', 'append']);
		assert.strictEqual(store.firstKey, 9000);
		// a crash between the entry and its cutover record is repaired from tier 1
		store.db.removeSync(['x', 'meta']);
		await closeStore(store);
		const reopened = openStore();
		assert.strictEqual(reopened.firstKey, 9000);
		const [entry] = entriesOf(reopened, 0, 'm');
		assert.strictEqual(entry.key, 9000);
		assert.deepStrictEqual(
			rowsOf(reopened, entry, 'm').map((row) => row.path),
			['x', 'y']
		);
	});

	it('ends a read suspended between entries when the store closes, without stepping the closed log', async () => {
		const store = openStore();
		for (let at = 1000; at < 4000; at += 1000) await store.writeCycle(cycle(at, [{ metric: 'm', count: 1 }]));
		const reading = store.entries(0, 0, 'm');
		assert.strictEqual(reading.next().value.key, 1000);
		await closeStore(store);
		assert.throws(() => reading.next(), /closing/);
		assert.throws(() => store.entries(0, 0, 'm').next(), /closing/);
	});

	it('answers the catalog from the dictionary, including after a restart', async () => {
		let store = openStore();
		const now = Date.now();
		await store.writeCycle(cycle(now, [{ metric: 'custom', path: 'p', count: 1, mean: 2, flag: true, none: null }]));
		assert.deepStrictEqual(store.attributes('custom'), [
			['id', 'object'],
			['metric', 'string'],
			['path', 'string'],
			['count', 'number'],
			['mean', 'number'],
			['flag', 'boolean'],
		]);
		assert.strictEqual(store.lastSeen('custom'), now);
		await closeStore(store);
		store = openStore();
		assert.strictEqual(store.lastSeen('custom'), now);
		assert.deepStrictEqual([...store.metricNames()], ['custom']);
	});

	it('is not opened as a database by the database scan', async () => {
		// the store sits one directory below the storage root, as `analytics`/history does
		const nested = path.join(directory, '`analytics`', 'history');
		const store = new HistoryStore(nested, TIERS);
		open.push(store);
		await store.writeCycle(cycle(1000, [{ metric: 'm', count: 1 }]));
		const entry = fs.readdirSync(path.join(directory, '`analytics`'));
		assert.deepStrictEqual(entry, ['history']);
		assert.ok(!fs.existsSync(path.join(directory, '`analytics`', 'CURRENT')));
		assert.ok(fs.existsSync(path.join(nested, 'CURRENT')));
		assert.ok(RocksDatabase);
	});
});
