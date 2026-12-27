'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { RocksDatabase } = require('@harperfast/rocksdb-js');
const { unpack } = require('msgpackr');
const {
	HistoryStore,
	MAX_SERIES_PER_ENTRY,
	MAX_SERIES_PER_METRIC,
	MAX_SERIES,
	MAX_BUCKETS_PER_ROLLUP,
	OVERFLOW_PATH,
	tiersFrom,
	nextDouble,
} = require('#src/resources/analytics/historyStore');
const { forComponent } = require('#src/utility/logging/harper_logger');
const { stateFromRow, stateToRow } = require('#src/resources/analytics/historyBlock');
const { Histogram, HistogramSum, RELATIVE_ERROR, binValues } = require('#src/resources/analytics/historyHistogram');
const { samples, exactShape, shapeOf, SHAPES } = require('./histogramSamples.cjs');
const { changeAppends, damageFirstBlock } = require('./historyDamage.cjs');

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

const META_KEY = ['x', 'meta'];

/** What `work` warns through the analytics logger. */
async function warningsOf(work) {
	const { conditional } = forComponent('analytics');
	const { warn } = conditional;
	const warnings = [];
	conditional.warn = (message) => warnings.push(message);
	try {
		await work();
	} finally {
		conditional.warn = warn;
	}
	return warnings;
}

function entriesOf(store, tier, metric, start = 0) {
	return [...store.entries(tier, start, metric)];
}

function stateOf(entry, metric) {
	const { histogram, ...state } = entry.blocks.get(metric).states[0];
	return { ...state, histogram: histogram && shapeOf(histogram) };
}

/** The tier-2 entries whose block for `metric` decodes. */
function decodable(store, metric) {
	return entriesOf(store, 1, metric).filter((entry) => entry.blocks.get(metric));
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
		// the record is a plain map of metric name to block bytes, readable with no dictionary
		const raw = [...store.db.useLog('tier-1').query({ start: 0 })][0].data;
		const record = unpack(raw);
		assert.deepStrictEqual(Object.keys(record), ['duration', 'memory']);
		assert.ok(record.duration instanceof Uint8Array);
	});

	it('records each tier retention with its transaction log', async () => {
		const tiers = tiersFrom([{ retention: '12h' }, { period: 300, retention: '7d' }, { period: 1800 }]);
		assert.deepStrictEqual(
			tiers.map(({ name, period, retention }) => [name, period, retention]),
			[
				['finest-5000', 5000, 3600000],
				['tier-1-60000', 60000, 12 * 3600000],
				['tier-2-300000', 300000, 7 * 86400000],
				['tier-3-1800000', 1800000, 365 * 86400000],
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

	for (const [what, row, named] of [
		['a value', { metric: 'bad', path: 'new', count: 1, big: 2n ** 70n }, /'bad'/],
		['a label', { metric: 'bad', path: 2n ** 70n, count: 1 }, /'bad'/],
		['a metric name', { metric: 'm'.repeat(5000), path: 'new', count: 1 }, /'m{80}…'/],
	]) {
		it(`leaves out only the metric when ${what} cannot be encoded, and names it`, async () => {
			const store = openStore();
			const good = (path) => ({ metric: 'good', path, count: 1 });
			const warnings = await warningsOf(() => store.writeCycle(cycle(1000, [good('a'), row, good('b')])));
			assert.strictEqual(warnings.length, 1);
			assert.match(warnings[0], named);
			assert.ok(warnings[0].length < 250, 'a long name is shortened');
			assert.deepStrictEqual([...store.metricNames()], ['good'], 'the metric is not listed');
			// the ids the metric had been given go to later series, which still read as themselves
			await store.writeCycle(cycle(2000, [good('c'), { metric: 'later', path: 'd', count: 1 }]));
			await closeStore(store);
			const reopened = openStore();
			const paths = (metric) =>
				entriesOf(reopened, 0, metric).flatMap((entry) =>
					entry.blocks.get(metric) ? rowsOf(reopened, entry, metric).map((read) => read.path) : []
				);
			assert.deepStrictEqual(paths('good'), ['a', 'b', 'c']);
			assert.deepStrictEqual(paths('later'), ['d']);
		});
	}

	it('starts a tier empty when it takes the period another tier had, and keeps the records of that tier', async () => {
		const HOUR = 3600000;
		const hundredDaysAgo = Date.now() - 100 * 24 * HOUR;
		const bucket = Math.floor(hundredDaysAgo / HOUR) * HOUR;
		let store = openStore(tiersFrom(undefined));
		await store.writeCycle(cycle(Date.now(), [{ metric: 'm', count: 1 }]));
		const series = [{ labels: { metric: 'm' }, state: stateFromRow({ metric: 'm', count: 1 }) }];
		for (const key of [bucket, bucket + HOUR]) await store.writeFolded(3, key, new Map([['m', series]]));
		const keys = () => [2, 3].map((tier) => entriesOf(store, tier, 'm').map((entry) => entry.key));
		assert.deepStrictEqual(keys(), [[], [bucket, bucket + HOUR]]);
		const segment = path.join(directory, 'transaction_logs', store.tiers[3].name, '1.txnlog');
		await closeStore(store);
		// retention goes by the age of the file: past tier 2's 30 days, inside tier 3's 365
		fs.utimesSync(segment, hundredDaysAgo / 1000, hundredDaysAgo / 1000);

		store = openStore(tiersFrom([{}, { period: 3600 }, { period: 86400 }]));
		store.db.purgeLogs();
		assert.deepStrictEqual(keys(), [[], []]);
		await closeStore(store);

		store = openStore(tiersFrom(undefined));
		assert.deepStrictEqual(keys(), [[], [bucket, bucket + HOUR]]);
	});

	it('puts a finest tier under tier 1 when its window divides the aggregation period, and none when it does not', () => {
		const layout = (options) =>
			tiersFrom(undefined, options).map(({ name, period, retention }) => [name, period, retention]);
		assert.deepStrictEqual(layout({ periodMs: 60000, finestMs: 5000 }).slice(0, 2), [
			['finest-5000', 5000, 3600000],
			['tier-1-60000', 60000, 48 * 3600000],
		]);
		assert.strictEqual(tiersFrom(undefined).find((tier) => tier.finest).period, 5000, 'the default');
		// no finer window: tier 1 is tier 0
		assert.deepStrictEqual(layout({ periodMs: 7000, finestMs: 7000 })[0], ['tier-1-7000', 7000, 48 * 3600000]);
		// a finest tier keeps at least two aggregation periods
		assert.deepStrictEqual(layout({ periodMs: 3600000, finestMs: 5000 })[0], ['finest-5000', 5000, 2 * 3600000]);
		assert.deepStrictEqual(layout({ periodMs: 60000, finestMs: 1000, finestRetention: '30m' })[0], [
			'finest-1000',
			1000,
			30 * 60000,
		]);
		// named by place and period: another aggregation period or window starts its tier empty, and a period that moves
		// to another place gets a log of its own, never one another tier kept by its own retention
		assert.deepStrictEqual(
			layout({ periodMs: 30000, finestMs: 10000 }).map(([name]) => name),
			['finest-10000', 'tier-1-30000', 'tier-2-600000', 'tier-3-3600000']
		);
		assert.deepStrictEqual(
			tiersFrom([{}, { period: 3600 }, { period: 86400 }]).map(({ name }) => name),
			['finest-5000', 'tier-1-60000', 'tier-2-3600000', 'tier-3-86400000']
		);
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
		await store.maintain(0);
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
		await store.maintain(0);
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
		await store.maintain(0);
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
		await store.maintain(0);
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

	it('sums cumulative series past the per-entry cap undivided in a rollup', async () => {
		const store = openStore();
		const half = 700;
		// every other cycle holds the other half of the series, so only the rollup is over the cap
		for (let i = 0; i < 4; i++) {
			const rows = [{ metric: 'every-cycle', count: 1 }];
			for (let n = (i % 2) * half; n < ((i % 2) + 1) * half; n++) {
				const count = n < MAX_SERIES_PER_ENTRY - 1 ? 1000 : 400;
				const counters = { cumulative: true, count, exactDocs: String(count) };
				rows.push({ metric: 'wide', path: 'p' + n, ...counters, mean: 7, p90: 9, period: 250, sampledAt: i });
			}
			await store.writeCycle(cycle(10000 + i * 250, rows));
		}
		await store.writeCycle(cycle(11000, [{ metric: 'every-cycle', count: 1 }]));
		await store.maintain(0);
		assert.strictEqual(await store.rollup(0), 1);
		const [entry] = entriesOf(store, 1, 'wide');
		const overflow = rowsOf(store, entry, 'wide').find((row) => row.path === OVERFLOW_PATH);
		const sum = (2 * half - (MAX_SERIES_PER_ENTRY - 1)) * 400;
		assert.deepStrictEqual(overflow, {
			metric: 'wide',
			path: OVERFLOW_PATH,
			cumulative: true,
			count: sum,
			exactDocs: String(sum),
			mean: 7,
			p90: 9,
			period: 250,
			sampledAt: 3,
		});
		assert.strictEqual(entry.blocks.get('wide').states.at(-1).rows, 4);
	});

	it('rolls up entries that already hold an overflow series without losing its counts', async () => {
		const store = openStore();
		const observations = (entry) => {
			const { states } = entry.blocks.get('wide');
			return states.reduce((sum, state) => {
				const count = state.numbers.get('count');
				return sum + count.value * count.weight;
			}, 0);
		};
		// each cycle is over the per-entry cap on its own, with paths of its own, so the rollup is too; its overflow series
		// is the busiest series of the bucket, so the rollup keeps it and adds its own overflow to it
		for (const [at, prefix] of [
			[10000, 'a'],
			[10500, 'b'],
		]) {
			const rows = [];
			for (let n = 0; n < 2 * MAX_SERIES_PER_ENTRY; n++) rows.push({ metric: 'wide', path: prefix + n, count: 1 });
			await store.writeCycle(cycle(at, rows));
		}
		await store.writeCycle(cycle(11000, [{ metric: 'wide', path: 'a0', count: 1 }]));
		await store.maintain(0);
		const cycles = entriesOf(store, 0, 'wide').slice(0, 2);
		assert.ok(cycles.every((entry) => rowsOf(store, entry, 'wide').some((row) => row.path === OVERFLOW_PATH)));
		assert.strictEqual(await store.rollup(0), 1);
		const [rolled] = entriesOf(store, 1, 'wide');
		const { ids } = rolled.blocks.get('wide');
		// the 999 busiest, the overflow series among them, which takes in the rest
		assert.deepStrictEqual([ids.length, new Set(ids).size], [MAX_SERIES_PER_ENTRY - 1, MAX_SERIES_PER_ENTRY - 1]);
		assert.strictEqual(observations(rolled), observations(cycles[0]) + observations(cycles[1]));
	});

	it('counts new series in their overflow series once the store holds MAX_SERIES', async function () {
		this.timeout(120000);
		const store = openStore();
		const perMetric = MAX_SERIES_PER_ENTRY - 1;
		const metrics = Math.ceil(MAX_SERIES / perMetric);
		let at = 10000;
		for (let first = 0; first < metrics; first += 10) {
			const rows = [];
			for (let m = first; m < Math.min(first + 10, metrics); m++)
				for (let n = 0; n < perMetric; n++) rows.push({ metric: 'many' + m, path: 'p' + n, count: 1 });
			await store.writeCycle(cycle((at += 1000), rows));
		}
		await store.writeCycle(cycle((at += 1000), [{ metric: 'late', path: 'q', count: 2 }]));
		const entry = entriesOf(store, 0, 'late').at(-1);
		assert.deepStrictEqual(
			rowsOf(store, entry, 'late').map((row) => [row.path, row.count]),
			[[OVERFLOW_PATH, 2]]
		);
	});

	it('keeps the one cumulative series past the lifetime cap undivided', async () => {
		const store = openStore();
		const perCycle = MAX_SERIES_PER_ENTRY - 1;
		for (let first = 0; first < MAX_SERIES_PER_METRIC; first += perCycle) {
			const rows = [];
			for (let n = first; n < Math.min(first + perCycle, MAX_SERIES_PER_METRIC); n++)
				rows.push({ metric: 'wide', path: 'p' + n, cumulative: true, count: 1 });
			await store.writeCycle(cycle(10000 + first, rows));
		}
		// four rows of one series make the entry cover four periods
		const rows = Array.from({ length: 4 }, () => ({ metric: 'busy', count: 1 }));
		rows.push({ metric: 'wide', path: 'late', cumulative: true, count: 400, exactDocs: '400', period: 250 });
		await store.writeCycle(cycle(30000, rows));
		const entry = entriesOf(store, 0, 'wide').at(-1);
		assert.deepStrictEqual(rowsOf(store, entry, 'wide'), [
			{ metric: 'wide', path: OVERFLOW_PATH, cumulative: true, count: 400, exactDocs: '400', period: 250 },
		]);
	});

	it('keeps keys increasing within a tier when a cycle id is not past the newest key', async () => {
		const store = openStore();
		await store.writeCycle(cycle(7000, [{ metric: 'm', count: 1 }]));
		await store.writeCycle(cycle(6000, [{ metric: 'm', count: 1 }]));
		const keys = entriesOf(store, 0, 'm').map((entry) => entry.key);
		assert.deepStrictEqual(keys, [7000, nextDouble(7000)]);
	});

	it('makes series definitions durable before the entry that uses them, and keeps them after a failed append', async () => {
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

	it('records the cutover only once the entry it names would survive a power loss, and rolls nothing up before', async () => {
		const store = openStore();
		const survivor = directory + '-survivor';
		const { putSync, syncWal } = store.db;
		const order = [];
		store.db.putSync = function (key, value) {
			const result = putSync.call(this, key, value);
			if (key[0] === META_KEY[0] && key[1] === META_KEY[1]) {
				order.push('record');
				// the worst power loss at this moment: the record's write survives, and of the log only what was synced does
				const flushed = store.db.useLog('tier-1').getStats().lastFlushedPosition;
				fs.cpSync(directory, survivor, { recursive: true });
				const segment = path.join(survivor, 'transaction_logs', 'tier-1', '1.txnlog');
				if (flushed.sequence === 1) fs.truncateSync(segment, flushed.offset);
				else fs.rmSync(segment);
			}
			return result;
		};
		store.db.syncWal = function () {
			if (order.length) order.push('syncWal');
			return syncWal.call(this);
		};
		try {
			for (const at of [10000, 10500, 11000]) await store.writeCycle(cycle(at, [{ metric: 'm', count: 1 }]));
			assert.strictEqual(store.firstKey, 10000);
			assert.deepStrictEqual(order, []);
			assert.strictEqual(await store.rollup(0), 0, 'a coarser tier waits for the record');
			await store.maintain(0);
			assert.deepStrictEqual(order, ['record', 'syncWal']);
			assert.strictEqual(await store.rollup(0), 1);
			const after = new HistoryStore(survivor, TIERS);
			open.push(after);
			assert.strictEqual(after.firstKey, 10000);
			assert.deepStrictEqual(
				entriesOf(after, 0, 'm').map((entry) => entry.key),
				[10000, 10500, 11000],
				'the record names an entry that is there'
			);
		} finally {
			for (const each of open.splice(0)) each.close();
			fs.rmSync(survivor, { recursive: true, force: true });
		}
	});

	it('leaves the cutover unrecorded, and retries, while the log is not synced', async () => {
		let store = openStore();
		store.db.flush = async () => {};
		for (const at of [10000, 11000]) await store.writeCycle(cycle(at, [{ metric: 'm', count: 1 }]));
		await store.maintain(0);
		assert.strictEqual(store.db.getSync(META_KEY), undefined);
		assert.strictEqual(await store.rollup(0), 0);
		await closeStore(store);
		store = openStore();
		assert.strictEqual(store.firstKey, 10000, 'read back from tier 1');
		assert.strictEqual(store.db.getSync(META_KEY), undefined);
		await store.writeCycle(cycle(12000, [{ metric: 'm', count: 1 }]));
		await store.maintain(0);
		assert.deepStrictEqual(store.db.getSync(META_KEY), { firstKey: 10000 });
		assert.strictEqual(await store.rollup(0), 2);
	});

	it('does not take a cutover record it could not sync for a durable one, whatever fails next', async () => {
		const store = openStore();
		for (const at of [10000, 11000]) await store.writeCycle(cycle(at, [{ metric: 'm', count: 1 }]));
		const { flush, syncWal, transaction, purgeLogs } = store.db;
		let purges = 0;
		store.db.purgeLogs = function () {
			purges++;
			return purgeLogs.call(this);
		};
		store.db.flush = () => Promise.reject(new Error('no space to flush'));
		await assert.rejects(store.maintain(), /no space to flush/);
		assert.strictEqual(purges, 1, 'tiers still expire by age');
		store.db.flush = flush;
		store.db.syncWal = () => Promise.reject(new Error('no space to sync'));
		await assert.rejects(store.maintain(), /no space to sync/);
		store.db.syncWal = syncWal;
		// a failed append leaves the unsynced record unsealed
		store.db.transaction = () => Promise.reject(new Error('no space to append'));
		await assert.rejects(store.writeCycle(cycle(11500, [{ metric: 'm', count: 1 }])), /no space to append/);
		store.db.transaction = transaction;
		assert.deepStrictEqual(store.db.getSync(META_KEY), { firstKey: 10000 });
		assert.strictEqual(store.firstKey, 10000);
		assert.strictEqual(await store.rollup(0), 0, 'the record may still be lost');
		await store.maintain();
		assert.strictEqual(await store.rollup(0), 1);
	});

	it('writes no bucket whose fold a shutdown interrupts', async () => {
		const store = openStore();
		await writeCycles(store, 9000);
		const rolling = store.rollup(0);
		store.stopping = true;
		assert.strictEqual(await rolling, 0);
		assert.strictEqual(store.newestKey(1), undefined);
		store.stopping = false;
		assert.strictEqual(await store.rollup(0), 1);
		assert.deepStrictEqual(foldedRows(store, 1, 'm'), [[8000, 2]]);
	});

	it('appends no bucket once a shutdown has begun, though its fold was complete', async () => {
		const store = openStore();
		await writeCycles(store, 9000);
		const { newestKey } = store;
		let asked = 0;
		// the second look at the newest bucket is the append's
		store.newestKey = function (tier) {
			if (tier === 1 && ++asked === 2) this.stopping = true;
			return newestKey.call(this, tier);
		};
		assert.strictEqual(await store.rollup(0), 0);
		delete store.newestKey;
		assert.strictEqual(asked, 2);
		assert.strictEqual(store.newestKey(1), undefined);
		store.stopping = false;
		await store.rollup(0);
		assert.deepStrictEqual(foldedRows(store, 1, 'm'), [[8000, 2]]);
	});

	it('leaves a row its histogram when another row of the cycle has the same labels', async () => {
		const store = openStore();
		const row = { metric: 'm', path: 'p', count: 2 };
		const histogram = histogramOf([1, 2]);
		const before = shapeOf(histogram);
		await store.writeCycle({
			min: 10000,
			rows: [
				{ row, histogram },
				{ row: { ...row, count: 1 }, histogram: histogramOf([3]) },
			],
		});
		assert.deepStrictEqual(shapeOf(histogram), before);
		const [entry] = entriesOf(store, 0, 'm');
		assert.deepStrictEqual(shapeOf(entry.blocks.get('m').states[0].histogram), shapeOf(histogramOf([1, 2, 3])));
	});

	it('keeps the coarser tiers readable when it opens with nothing left in tier 1', async () => {
		const coarse = (metric) => [
			metric,
			[{ labels: { metric, path: 'p' }, state: stateFromRow({ metric, path: 'p', count: 3, period: 250 }) }],
		];
		let store = openStore();
		await store.writeFolded(1, 10000, new Map([coarse('a'), coarse('b')]));
		await closeStore(store);
		// tier 1 expired while the node was down, so nothing is decoded before the next cycle is encoded
		store = openStore();
		await store.writeCycle(cycle(20000, [{ metric: 'c', count: 1 }]));
		await closeStore(store);
		store = openStore();
		for (const metric of ['a', 'b']) {
			const [entry] = entriesOf(store, 1, metric);
			assert.strictEqual(entry?.key, 10000, `tier 2 still holds '${metric}'`);
			assert.strictEqual(rowsOf(store, entry, metric)[0].count, 3);
		}
		assert.strictEqual(entriesOf(store, 0, 'c').length, 1);
	});

	/** Cycles every 500 from 8000 to `until`, of two metrics with one value each per cycle. */
	async function writeCycles(store, until, from = 8000) {
		for (let at = from; at <= until; at += 500)
			await store.writeCycle(
				cycle(at, [
					[{ metric: 'm', path: 'p', count: 1, mean: at, period: 500 }, [at]],
					{ metric: 'n', path: 'p', count: 2, period: 500 },
				])
			);
		await store.maintain(0);
	}
	const foldedRows = (store, tier, metric) =>
		entriesOf(store, tier, metric).map((entry) => [entry.key, entry.blocks.get(metric).states[0].rows]);

	for (const [what, damage, lostBlocks] of [
		['entry', () => Buffer.from([0xc1, 0xc1, 0xc1]), 2],
		['block of an entry', damageFirstBlock, 1],
	]) {
		it(`folds a tier-2 ${what} it cannot decode from tier 1 instead, once`, async () => {
			const intact = openStore();
			await writeCycles(intact, 13000);
			await intact.rollup(0);
			await intact.rollup(1);
			const expected = ['m', 'n'].map((metric) => stateOf(entriesOf(intact, 2, metric)[0], metric));
			await closeStore(intact);
			fs.rmSync(directory, { recursive: true });

			const store = openStore();
			await writeCycles(store, 13000);
			let appended = 0;
			const restore = changeAppends(store, 'tier-1000', (bytes) => (++appended === 2 ? damage(bytes) : bytes));
			assert.strictEqual(await store.rollup(0), 5);
			restore();
			const damaged = ['m', 'n'].filter((metric) => decodable(store, metric).length < 5);
			assert.strictEqual(damaged.length, lostBlocks);
			const warnings = await warningsOf(() => store.rollup(1));
			assert.strictEqual(warnings.length, 1, warnings.join('\n'));
			assert.match(warnings[0], /could not decode 1 entries .* 1 were folded from a finer tier/);
			assert.deepStrictEqual(foldedRows(store, 2, 'm'), [[8000, 8]]);
			assert.deepStrictEqual(foldedRows(store, 2, 'n'), [[8000, 8]]);
			assert.deepStrictEqual(
				['m', 'n'].map((metric) => stateOf(entriesOf(store, 2, metric)[0], metric)),
				expected
			);
		});
	}

	it('leaves out a tier-1 entry it cannot decode, says so once, and goes on', async () => {
		const store = openStore();
		let appended = 0;
		changeAppends(store, 'tier-1', (bytes) => (++appended === 2 ? Buffer.from([0xc1, 0xc1]) : bytes));
		await writeCycles(store, 10000);
		let folded;
		const warnings = await warningsOf(async () => (folded = await store.rollup(0)));
		assert.strictEqual(folded, 2);
		assert.strictEqual(warnings.length, 1, warnings.join('\n'));
		assert.match(
			warnings[0],
			/could not decode 1 entries .* 0 were folded from a finer tier instead, the rest are left out/
		);
		assert.deepStrictEqual(foldedRows(store, 1, 'm'), [
			[8000, 1],
			[9000, 2],
		]);
	});

	it('writes nothing beside the entry when a cycle reports a different set of metrics', async () => {
		const store = openStore();
		const row = (metric) => ({ metric, path: 'p', count: 1 });
		await store.writeCycle(cycle(1000, ['a', 'b', 'c'].map(row)));
		const writes = [];
		const { putSync, syncWal } = store.db;
		store.db.putSync = function (key, value) {
			writes.push(key);
			return putSync.call(this, key, value);
		};
		store.db.syncWal = function () {
			writes.push('syncWal');
			return syncWal.call(this);
		};
		for (const [at, metrics] of [
			[2000, ['a']],
			[3000, ['b', 'c']],
			[4000, ['c', 'a']],
		])
			await store.writeCycle(cycle(at, metrics.map(row)));
		assert.deepStrictEqual(writes, []);
		assert.deepStrictEqual(
			entriesOf(store, 0, 'c')
				.filter((entry) => entry.blocks.has('c'))
				.map((entry) => entry.key),
			[1000, 3000, 4000]
		);
	});

	it('reads the newest key back after an append that failed once its entry was logged', async () => {
		const store = openStore();
		await writeCycles(store, 10000);
		const { transaction } = store.db;
		store.db.transaction = async function (...args) {
			await transaction.apply(this, args);
			throw new Error('commit reported failure after logging');
		};
		await assert.rejects(store.rollup(0), /after logging/);
		store.db.transaction = transaction;
		assert.strictEqual(await store.rollup(0), 1);
		// the bucket the failed commit logged is not folded a second time
		assert.deepStrictEqual(foldedRows(store, 1, 'm'), [
			[8000, 2],
			[9000, 2],
		]);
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
