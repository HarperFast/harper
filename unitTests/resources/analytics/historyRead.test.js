'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ensureSystemTables } = require('../../testUtils');
const { waitFor } = require('../../waitFor.js');
const { setProperty, get: envGet } = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { databases, getDatabases, resetDatabases } = require('#src/resources/databases');
const { server } = require('#src/server/Server');
const { forComponent } = require('#src/utility/logging/harper_logger');
const { stableNodeId } = require('#src/resources/analytics/hostnames');
const { get, getOp, listMetrics, describeMetric } = require('#src/resources/analytics/read');
const {
	getHistoryStore,
	closeHistoryStore,
	writeHistoryCycle,
	historyStorePath,
	resetHistoryForTests,
	HISTORY_DIR,
} = require('#src/resources/analytics/history');
const { chooseTier, readHistory } = require('#src/resources/analytics/historyRead');
const { stateFromRow } = require('#src/resources/analytics/historyBlock');
const { MAX_SERIES_PER_ENTRY } = require('#src/resources/analytics/historyStore');
const { Histogram, RELATIVE_ERROR, binValues } = require('#src/resources/analytics/historyHistogram');
const analytics = require('#src/resources/analytics/write');
const { samples, exactShape, shapeOf } = require('./histogramSamples.cjs');
const { storedReportsTable, watchStore } = require('./storedReports.cjs');
const { getNextMonotonicTime } = require('#src/utility/lmdb/commonUtility');

const TIERS = [
	{ name: 'tier-1', period: 0, retention: 60000 },
	{ name: 'tier-1000', period: 1000, retention: 3600000 },
	{ name: 'tier-4000', period: 4000, retention: 3600000 },
];
const SETTINGS = [
	CONFIG_PARAMS.ANALYTICS_HISTORY,
	CONFIG_PARAMS.ANALYTICS_REPLICATE,
	CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD,
];

async function collect(result) {
	const rows = [];
	for await (const row of await result) rows.push(row);
	return rows;
}

function withoutSource({ src: _src, ...row }) {
	return row;
}

describe('analytics history reads', function () {
	this.timeout(60000);
	let nodeId;
	let saved;

	before(async () => {
		await ensureSystemTables();
		server.hostname ||= 'history-read-test';
		nodeId = stableNodeId(server.hostname);
		saved = SETTINGS.map((name) => envGet(name));
		setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, true);
		setProperty(CONFIG_PARAMS.ANALYTICS_REPLICATE, false);
		// an hour, so the scheduler the recording path starts never ticks during the file
		setProperty(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD, 3600);
	});

	beforeEach(async () => {
		await closeHistoryStore();
		fs.rmSync(historyStorePath(), { recursive: true, force: true });
		resetHistoryForTests(TIERS);
	});

	after(async () => {
		await closeHistoryStore();
		fs.rmSync(historyStorePath(), { recursive: true, force: true });
		resetHistoryForTests();
		if (saved) SETTINGS.forEach((name, i) => setProperty(name, saved[i]));
	});

	/**
	 * One aggregation cycle at `at`: its rows go to hdb_analytics (tagged `table`) and, unless the store write
	 * "failed", to the store (tagged `store`), keyed by the first id the table rows got.
	 */
	// A row's `values` are the values it summarizes: the store gets their bucket counts, the table no such field.
	async function cycle(at, cycleRows, { table = true, history = true } = {}) {
		const ids = cycleRows.map((_, i) => at + i * 0.01);
		const stored = cycleRows.map(({ values: _values, ...row }) => row);
		if (table)
			await Promise.all(
				stored.map((row, i) => databases.system.hdb_analytics.put([ids[i], nodeId], { ...row, src: 'table' }))
			);
		if (history)
			await getHistoryStore().writeCycle({
				min: ids[0],
				rows: stored.map((row, i) => {
					const { values } = cycleRows[i];
					if (!values) return { row: { ...row, src: 'store' } };
					const histogram = new Histogram();
					for (const value of values) histogram.record(value);
					return { row: { ...row, src: 'store' }, histogram };
				}),
			});
	}

	function rows(metric, path, count) {
		return [{ metric, path, count, mean: count * 2, period: 1000, time: count }];
	}

	it('reads the table before the store’s first entry and the store alone from it on', async () => {
		const metric = 'history-mix';
		const base = Math.floor(Date.now() / 1000) * 1000 - 20000;
		await cycle(base, rows(metric, 'a', 1), { history: false }); // before the store existed
		await cycle(base + 500, rows(metric, 'a', 9), { history: false });
		await cycle(base + 1000, rows(metric, 'a', 2)); // the cutover
		await cycle(base + 2000, rows(metric, 'a', 3));
		await cycle(base + 3000, rows(metric, 'a', 4), { history: false }); // its write failed: a gap
		await cycle(base + 4000, rows(metric, 'a', 5));
		const wide = [];
		for (let i = 0; i <= MAX_SERIES_PER_ENTRY; i++) wide.push({ metric, path: 'w' + i, count: 6 });
		await cycle(base + 5000, wide); // two series fold into (other)
		await cycle(base + 6000, rows(metric, 'a', 7));
		await cycle(base + 6500, rows(metric, 'a', 8), { table: false });
		assert.strictEqual(getHistoryStore().firstKey, base + 1000);

		const result = await collect(get(metric, { startTime: base - 1, endTime: base + 7000 }));
		assert.deepStrictEqual(
			result.filter((row) => row.path === 'a').map((row) => [row.count, row.src]),
			[
				[1, 'table'],
				[9, 'table'],
				[2, 'store'],
				[3, 'store'],
				[5, 'store'],
				[7, 'store'],
				[8, 'store'],
			]
		);
		assert.strictEqual(result.filter((row) => row.count === 6).length, MAX_SERIES_PER_ENTRY - 1);
		const other = result.filter((row) => row.path === '(other)');
		assert.deepStrictEqual(
			other.map((row) => [row.count, row.src, row.id]),
			[[12, 'store', base + 5000]]
		);
		// a store row has the table row's shape
		const storeRow = result.find((row) => row.src === 'store' && row.path === 'a');
		assert.deepStrictEqual(Object.keys(storeRow).sort(), Object.keys(result[0]).sort());

		// an entry is in a window by its timestamp, and the gap is not filled from the table
		const clipped = await collect(get(metric, { startTime: base + 2000.005, endTime: base + 4500 }));
		assert.deepStrictEqual(
			clipped.map((row) => [row.count, row.src]),
			[[5, 'store']]
		);

		// a condition on a measure is checked on the store's rows, not sent to the table
		const busy = await collect(
			get(metric, {
				startTime: base - 1,
				endTime: base + 7000,
				additionalConditions: [{ attribute: 'count', comparator: 'greater_than', value: 4 }],
			})
		);
		assert.deepStrictEqual(
			busy.filter((row) => row.path === 'a').map((row) => [row.count, row.src]),
			[
				[9, 'table'],
				[5, 'store'],
				[7, 'store'],
				[8, 'store'],
			]
		);
		assert.ok(busy.some((row) => row.path === '(other)'));
	});

	it('folds a bucket from both sources into one row per series, as bucket_ms does over the table', async () => {
		const metric = 'history-buckets';
		const base = Math.floor(Date.now() / 4000) * 4000 - 16000;
		await cycle(base + 100, rows(metric, 'a', 1), { history: false });
		await cycle(base + 1100, rows(metric, 'a', 2));
		await cycle(base + 2100, rows(metric, 'a', 3));
		await cycle(base + 3100, rows(metric, 'a', 4));
		await cycle(base + 4100, rows(metric, 'a', 8));
		// tier 2's first bucket starts before the cutover at base + 1100 and holds only the cycle after it
		const store = getHistoryStore();
		assert.strictEqual(await store.rollup(0), 3);
		assert.strictEqual([...store.entries(1, 0, metric)][0].key, base + 1000);
		const request = { metric, start_time: base, end_time: base + 8000, bucket_ms: 4000 };
		const fromHistory = await collect(getOp(request));
		setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, false);
		let fromTable;
		try {
			fromTable = await collect(getOp(request));
		} finally {
			setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, true);
		}
		assert.strictEqual(fromHistory.length, 2);
		assert.deepStrictEqual(fromHistory.map(withoutSource), fromTable.map(withoutSource));
		assert.deepStrictEqual(
			fromHistory.map((row) => [row.id, row.count, row.bucketRows]),
			[
				[base, 2.5, 4],
				[base + 4000, 8, 1],
			]
		);
		// a window that ends before the cutover is the table's alone
		const before = await collect(get(metric, { startTime: base, endTime: base + 1000 }));
		assert.deepStrictEqual(
			before.map((row) => [row.count, row.src]),
			[[1, 'table']]
		);
	});

	it('picks a tier from the range or bucket_ms and presents rolled-up rows as mean rows', async () => {
		const store = getHistoryStore();
		const now = Date.now();
		assert.deepStrictEqual(
			[
				chooseTier(store, [0, 1, 2], now - 30000, undefined, now),
				chooseTier(store, [0, 1, 2], now - 600000, undefined, now),
				chooseTier(store, [0, 1, 2], undefined, undefined, now),
				chooseTier(store, [0, 1, 2], now - 600000, 8000, now),
				chooseTier(store, [0, 1], now - 600000, 2000, now),
				chooseTier(store, [0], now - 600000, 1500, now),
			],
			[0, 1, 2, 2, 1, 0]
		);
		const metric = 'history-tiers';
		// older than tier 1's retention, so a read of this range starts from tier 2
		const base = Math.floor((now - 300000) / 4000) * 4000;
		for (let i = 0; i < 25; i++) {
			const at = base + 100 + i * 250;
			await cycle(at, [{ metric, path: 'p', count: 2, mean: i, period: 250, time: at, values: [i + 1, i + 1] }]);
		}
		assert.ok((await store.rollup(0)) >= 6);
		const result = await collect(get(metric, { startTime: base, endTime: base + 7000 }));
		const rolled = result.filter((row) => row.bucketRows > 1);
		assert.ok(rolled.length >= 4, `${rolled.length} rolled-up rows`);
		for (const row of rolled) {
			assert.strictEqual(row.src, 'store');
			assert.strictEqual(row.id % 1000, 0, 'a tier-2 row is at its bucket start');
			assert.strictEqual(row.count, 2, 'count is the mean per aggregation period');
			assert.strictEqual(row.period, 250);
			assert.strictEqual(row.bucketRows, 4);
			// the median of the bucket's four cycles' values, from their merged histograms
			const first = Math.ceil((row.id - base - 100) / 250);
			// rolled-up percentiles are kept as float32
			assert.ok(Math.abs(row.median - (first + 2)) <= (first + 2) * (RELATIVE_ERROR + 1e-6), `median ${row.median}`);
		}
		// the newest cycles, not rolled up yet, still come from tier 1
		assert.ok(result.some((row) => !row.bucketRows && row.src === 'store'));
		const counted = result.reduce((sum, row) => sum + (row.bucketRows ?? 1), 0);
		assert.strictEqual(counted, 25, 'every cycle in the window once');

		// a window off the tier's bucket edges takes its edges and any bucket the tier lacks from the finer tiers
		const cycleKeys = Array.from({ length: 25 }, (_, i) => base + 100 + i * 250);
		const inWindow = (from, to) => cycleKeys.filter((key) => key >= from && key < to).length;
		const unaligned = await collect(get(metric, { startTime: base + 1300, endTime: base + 5600 }));
		assert.strictEqual(
			unaligned.reduce((sum, row) => sum + (row.bucketRows ?? 1), 0),
			inWindow(base + 1300, base + 5600)
		);
		assert.ok(unaligned.some((row) => row.bucketRows === 4));
		assert.ok(unaligned.every((row) => row.id >= base + 1300 && row.id < base + 5600));
		const ids = unaligned.map((row) => row.id);
		assert.deepStrictEqual(
			ids,
			[...ids].sort((a, b) => a - b)
		);

		// a bucket_ms no tier reaching start_time divides: tier 2's entries, each in the bucket its key falls in
		const uneven = await collect(getOp({ metric, start_time: base, end_time: base + 6000, bucket_ms: 1500 }));
		assert.ok(uneven.length >= 3, `${uneven.length} buckets`);
		assert.ok(uneven.every((row) => row.id % 1500 === 0));
		assert.strictEqual(
			uneven.reduce((sum, row) => sum + row.bucketRows, 0),
			inWindow(base, base + 6000)
		);
	});

	it('lets a coarse bucket that runs past end_time stand in when the finer tiers no longer hold its part', async () => {
		const store = getHistoryStore();
		const metric = 'history-edge';
		// older than tier 1's retention, so the read starts from tier 2, and tier 1 holds none of it
		const base = Math.floor((Date.now() - 200000) / 1000) * 1000;
		const series = [
			{ labels: { metric, path: 'p' }, state: stateFromRow({ metric, path: 'p', count: 3, period: 250 }) },
		];
		for (let key = base; key < base + 5000; key += 1000) await store.writeFolded(1, key, new Map([[metric, series]]));
		store.firstKey = base - 60000;
		const read = () =>
			collect(
				readHistory(store, metric, {
					startTime: base + 500,
					endTime: base + 3500,
					conditions: [],
					hostname: async () => server.hostname,
					tableRead: async () => [],
				})
			);
		// the bucket that starts before start_time is out by its key; the one that ends after end_time stands in
		assert.deepStrictEqual(
			(await read()).map((row) => row.id),
			[base + 1000, base + 2000, base + 3000]
		);
		// once tier 1 holds some of that bucket, tier 1 answers its part of the window, here none of it
		await store.writeCycle({ min: base + 3700, rows: [{ row: { metric, path: 'p', count: 1, period: 250 } }] });
		assert.deepStrictEqual(
			(await read()).map((row) => row.id),
			[base + 1000, base + 2000]
		);
	});

	it('lists and describes metrics from the catalog, and asks the table only about the time before the store', async () => {
		const now = Date.now();
		await databases.system.hdb_analytics.put([now - 86400000, nodeId], { metric: 'history-old-custom', count: 1 });
		await cycle(now, [{ metric: 'history-new-custom', path: 'p', count: 3, mean: 1, label: 'x' }]);
		const custom = await listMetrics(['custom']);
		assert.ok(custom.includes('history-new-custom'));
		assert.ok(custom.includes('history-old-custom'), 'the part of the window before the store comes from the table');
		const described = await describeMetric('history-new-custom');
		assert.deepStrictEqual(
			described.attributes.map(({ name, type }) => `${name}:${type}`),
			[
				'node:string',
				'id:object',
				'metric:string',
				'path:string',
				'count:number',
				'mean:number',
				'label:string',
				'src:string',
			]
		);
		const fromTable = await describeMetric('history-old-custom');
		assert.ok(fromTable.attributes.some(({ name }) => name === 'count'));
	});

	it('stores an aggregation cycle in tier 1 alone, with the rows its listeners get', async () => {
		// two threads' reports of one period, as each thread bins what it recorded
		const values = samples('lognormal', 900, 21, 8);
		const reportOf = (threadId, part) => {
			const id = getNextMonotonicTime();
			const total = part.reduce((sum, value) => sum + value, 0);
			analytics.addAnalyticsReport(
				{
					time: id,
					period: 300,
					threadId,
					metrics: [
						{
							metric: 'history-e2e',
							path: 'p',
							count: part.length,
							mean: total / part.length,
							histogram: binValues(Float32Array.from(part), total),
						},
					],
				},
				id
			);
		};
		// the first report a process receives clears that table, which is not a cycle's doing
		analytics.addAnalyticsReport({ threadId: 1, metrics: [] });
		// a report an upgrade left in the table releases before 5.5 stored reports in
		const leftover = storedReportsTable();
		await leftover.primaryStore.put(1, {
			id: 1,
			metrics: [{ metric: 'history-e2e', path: 'stored', count: 1, mean: 1 }],
		});
		const watched = watchStore(leftover.primaryStore);
		const before = getNextMonotonicTime();
		const heard = [];
		let listening = true;
		analytics.onAnalyticsAggregate((rows) => listening && heard.push([...rows].map((row) => ({ ...row }))));
		reportOf(1, values.slice(0, 100));
		reportOf(2, values.slice(100));
		const stored = () => {
			for (const entry of getHistoryStore().entries(0, 0, 'history-e2e')) {
				if (entry.blocks.get('history-e2e')) return entry;
			}
		};
		const entry = await waitFor(
			async () => {
				await analytics.runAggregationCycle(300, 300);
				return stored() ?? (await delay(350), undefined);
			},
			{ timeout: 30000, message: 'the cycle wrote its tier-1 entry' }
		);
		// one more cycle, with none of these reports: it stores its gauges
		await delay(350);
		await analytics.runAggregationCycle(300, 300);
		listening = false;
		watched.restore();
		assert.deepStrictEqual(
			watched.calls,
			[],
			'with history on, a cycle neither writes nor reads the stored-report table'
		);
		assert.strictEqual(entry.blocks.get('history-e2e').states.length, 1, 'the stored report is in no series');
		await leftover.primaryStore.remove(1);
		// A cycle does not await its table writes; this one is issued after them, so they would have committed by now.
		const marker = getNextMonotonicTime();
		await databases.system.hdb_analytics.put([marker, nodeId], { metric: 'history-e2e-marker' });
		const written = [];
		for (const { value } of databases.system.hdb_analytics.primaryStore.getRange({ start: [before], end: [Infinity] }))
			written.push(value.metric);
		assert.deepStrictEqual(written, ['history-e2e-marker'], 'no cycle wrote a row to hdb_analytics');
		await databases.system.hdb_analytics.delete([marker, nodeId]);
		assert.ok(entry.key > before && entry.key < marker, 'the entry is keyed by a time its cycle minted');
		assert.ok([...getHistoryStore().entries(0, 0, 'resource-usage')].length >= 2, 'the later cycle is stored too');

		const heardRows = heard.flat().filter((row) => row.metric === 'history-e2e');
		assert.strictEqual(heardRows.length, 1, 'aggregate listeners get the period once');
		const [heardRow] = heardRows;
		const [fromHistory] = await collect(get('history-e2e', { startTime: entry.key, endTime: entry.key + 1 }));
		const { id: _id, node: _node, ...historyRow } = fromHistory;
		assert.deepStrictEqual(historyRow, heardRow);
		assert.strictEqual(heardRow.count, values.length);
		assert.ok((await listMetrics(['custom'])).includes('history-e2e'));
		assert.ok((await describeMetric('history-e2e')).attributes.some(({ name }) => name === 'p99'));
		// tier 1 holds the bucket counts of the period's values, not a summary of them
		assert.deepStrictEqual(shapeOf(entry.blocks.get('history-e2e').states[0].histogram), exactShape(values));
	});

	it('answers 503, and writes no table row, while a configured store cannot be opened', async () => {
		await closeHistoryStore();
		const container = path.dirname(historyStorePath());
		fs.rmSync(container, { recursive: true, force: true });
		// a file where the store's directory goes makes the open fail
		fs.writeFileSync(container, '');
		try {
			resetHistoryForTests(TIERS);
			await assert.rejects(collect(get('history-unavailable', { startTime: 0 })), (error) => error.statusCode === 503);
			await assert.rejects(listMetrics(['custom']), (error) => error.statusCode === 503);
			await assert.rejects(describeMetric('history-unavailable'), (error) => error.statusCode === 503);
			assert.ok((await listMetrics(['builtin'])).length > 0, 'built-in names need no store');

			// a cycle in that state reaches its listeners and is stored nowhere, the table included
			const before = getNextMonotonicTime();
			const heard = [];
			let listening = true;
			analytics.onAnalyticsAggregate((rows) => listening && heard.push(...[...rows].map((row) => row.path)));
			const cycleOf = async (reportPath) => {
				analytics.addAnalyticsReport({
					threadId: 1,
					metrics: [{ metric: 'history-unavailable', path: reportPath, count: 1, total: 1 }],
				});
				await waitFor(
					async () => {
						await analytics.runAggregationCycle(300, 300);
						return heard.includes(reportPath) || (await delay(350), false);
					},
					{ timeout: 30000, message: `the cycle with ${reportPath} ran` }
				);
			};
			await cycleOf('lost');
			const marker = getNextMonotonicTime();
			await databases.system.hdb_analytics.put([marker, nodeId], { metric: 'history-unavailable-marker' });
			const written = [];
			for (const { value } of databases.system.hdb_analytics.primaryStore.getRange({
				start: [before],
				end: [Infinity],
			}))
				written.push(value.metric);
			await databases.system.hdb_analytics.delete([marker, nodeId]);
			assert.deepStrictEqual(written, ['history-unavailable-marker'], 'no fallback row in hdb_analytics');

			// the store can open again: a read still waits out its retry delay, the next cycle does not
			fs.rmSync(container, { force: true });
			await assert.rejects(collect(get('history-unavailable', { startTime: 0 })), (error) => error.statusCode === 503);
			await cycleOf('kept');
			listening = false;
			const kept = await collect(get('history-unavailable', { startTime: before }));
			assert.deepStrictEqual(
				kept.map((row) => row.path),
				['kept'],
				'the period that found no store is a gap; the next one is stored'
			);
		} finally {
			await closeHistoryStore();
			if (fs.statSync(container, { throwIfNoEntry: false })?.isFile()) fs.rmSync(container);
			resetHistoryForTests(TIERS);
		}
	});

	it('writes the entry of a cycle that was running when shutdown began', async () => {
		const at = Date.now();
		assert.ok(getHistoryStore());
		const running = (async () => {
			await delay(50);
			await writeHistoryCycle({ min: at, rows: [{ row: { metric: 'history-shutdown', path: 'p', count: 1 } }] });
		})();
		await closeHistoryStore(running);
		resetHistoryForTests(TIERS);
		const [entry] = [...getHistoryStore().entries(0, at, 'history-shutdown')];
		assert.strictEqual(entry?.key, at);
	});

	it('flushes every cycle and purges hourly although every rollup throws', async function () {
		this.timeout(30000);
		const metric = 'history-rollup-fails';
		const cycleAt = (at, i) => ({ min: at, rows: [{ row: { metric, path: 'p' + i, count: 1 } }] });
		resetHistoryForTests([{ name: 'tier-1', period: 0, retention: 1000, maxSize: 512 }, ...TIERS.slice(1)]);
		const store = getHistoryStore();
		const start = Date.now();
		// written to the store directly, so nothing is flushed or purged before the failing cycles
		for (let i = 0; i < 20; i++) await store.writeCycle(cycleAt(start + i * 10, i));
		await delay(1500);

		const failure = new Error('rollup failed');
		store.rollup = async () => {
			throw failure;
		};
		const { db } = store;
		const calls = { flush: 0, purgeLogs: 0 };
		for (const name of Object.keys(calls)) {
			const original = db[name];
			db[name] = function (...args) {
				calls[name]++;
				return original.apply(this, args);
			};
		}
		const analyticsLogger = forComponent('analytics');
		const originalWarn = analyticsLogger.warn;
		const warnings = [];
		analyticsLogger.warn = (...args) => warnings.push(args);
		const fresh = [];
		try {
			for (let i = 0; i < 3; i++) {
				fresh.push(Math.max(Date.now(), (fresh.at(-1) ?? 0) + 1));
				await writeHistoryCycle(cycleAt(fresh[i], 20 + i));
			}
		} finally {
			analyticsLogger.warn = originalWarn;
		}

		assert.deepStrictEqual(
			warnings.map(([message, error]) => [message, error]),
			Array(3).fill(['Rolling up analytics history failed', failure]),
			'each rollup failure is reported, and nothing else is'
		);
		assert.strictEqual(calls.flush, 3, 'a flush on every cycle');
		assert.strictEqual(calls.purgeLogs, 1, 'one purge within the hour');
		const remaining = [...store.entries(0, 0, metric)].map((entry) => entry.key);
		assert.ok(remaining.length < 23, `purged, ${remaining.length} entries left`);
		assert.ok(
			remaining.every((key) => key >= start + 190),
			'only the newest files are left'
		);
		// the first of the three is written before the one purge, so only a stalled run could tell whether it stays
		assert.deepStrictEqual(remaining.slice(-2), fresh.slice(1), 'the cycles written after the purge are kept');
	});

	it('reports a failed flush beside the rollup failure it follows', async () => {
		const store = getHistoryStore();
		const rollupFailure = new Error('rollup failed');
		const flushFailure = new Error('flush failed');
		store.rollup = async () => {
			throw rollupFailure;
		};
		store.maintain = async () => {
			throw flushFailure;
		};
		const analyticsLogger = forComponent('analytics');
		const originalWarn = analyticsLogger.warn;
		const warnings = [];
		analyticsLogger.warn = (...args) => warnings.push(args);
		try {
			await writeHistoryCycle({
				min: Date.now(),
				rows: [{ row: { metric: 'history-both-fail', path: 'p', count: 1 } }],
			});
		} finally {
			analyticsLogger.warn = originalWarn;
		}
		assert.deepStrictEqual(
			warnings.map(([, error]) => error),
			[rollupFailure, flushFailure]
		);
	});

	it('creates no store and writes and reads the table when the setting is off', async () => {
		await closeHistoryStore();
		const container = path.dirname(historyStorePath());
		fs.rmSync(container, { recursive: true, force: true });
		setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, false);
		try {
			resetHistoryForTests(TIERS);
			assert.strictEqual(getHistoryStore(), undefined);
			const before = getNextMonotonicTime();
			analytics.addAnalyticsReport({
				threadId: 1,
				metrics: [{ metric: 'history-off', path: 'p', count: 2, total: 2 }],
			});
			const fromTable = await waitFor(
				async () => {
					await analytics.runAggregationCycle(300, 300);
					const found = await collect(get('history-off', { startTime: before }));
					return found.length ? found : (await delay(350), undefined);
				},
				{ timeout: 30000, message: 'the cycle wrote its rows to hdb_analytics' }
			);
			assert.strictEqual(fromTable[0].count, 2);
			assert.ok(!fs.existsSync(historyStorePath()));
			assert.ok(!fs.existsSync(container));
		} finally {
			setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, true);
		}
	});

	it('keeps the request id counter in the table’s shared buffer, which needs no row', async () => {
		const { getRequestId } = require('#src/server/http');
		const first = getRequestId();
		// what any other thread of the process gets: the same buffer, whatever the table holds
		const shared = new BigInt64Array(
			databases.system.hdb_analytics.primaryStore.getUserSharedBuffer('next-request-id', new BigInt64Array([1n]).buffer)
		);
		assert.strictEqual(Number(shared[0]), first + 1);
		assert.strictEqual(getRequestId(), first + 1);
		assert.strictEqual(Number(shared[0]), first + 2);
	});

	it('is never loaded as a database', async () => {
		await cycle(Date.now(), [{ metric: 'history-scan', count: 1 }]);
		resetDatabases();
		const names = Object.keys(getDatabases());
		assert.ok(!names.includes(HISTORY_DIR) && !names.includes('history'), names.join());
	});

	it('yields to the event loop while rolling up and while reading', async () => {
		const metric = 'history-slices';
		const base = Math.floor(Date.now() / 1000) * 1000 - 40000;
		const many = [];
		for (let s = 0; s < 300; s++) many.push({ metric, path: 's' + s, count: s + 1, mean: 1, period: 100 });
		for (let i = 0; i < 120; i++) await cycle(base + i * 100, many, { table: false });
		const measure = async (work) => {
			let ticks = 0;
			let longest = 0;
			let last = performance.now();
			let running = true;
			const tick = () => {
				const now = performance.now();
				longest = Math.max(longest, now - last);
				last = now;
				ticks++;
				if (running) setImmediate(tick);
			};
			setImmediate(tick);
			await work();
			running = false;
			return { ticks, longest };
		};
		const rollup = await measure(() => getHistoryStore().rollup(0));
		assert.ok(rollup.ticks >= 2, `rollup let the loop turn ${rollup.ticks} times`);
		const read = await measure(() => collect(get(metric, { startTime: base, endTime: base + 12000 })));
		assert.ok(read.ticks >= 2, `read let the loop turn ${read.ticks} times`);
	});
});
