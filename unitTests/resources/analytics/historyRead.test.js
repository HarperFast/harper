'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const YAML = require('yaml');
const { ensureSystemTables, setupTestDBPath } = require('../../testUtils');
const { getConfigFilePath } = require('#src/config/configUtils');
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
	appendHistoryWindow,
	writeHistoryPeriod,
	drainHistoryForExit,
	historyStorePath,
	resetHistoryForTests,
	HISTORY_DIR,
} = require('#src/resources/analytics/history');
const { historyConfigured, historyReadable } = require('#src/resources/analytics/historyConfig');
const { analyticsReplicates } = require('#src/resources/analytics/metadata');
const { __setReadOnlyModeForTest } = require('#src/resources/readOnlyMode');
const { EventLoopBudget } = require('#src/utility/eventLoopBudget');
const { activateFeatures, resetFeatureActivationForTests } = require('#src/upgrade/featureActivation');
const { chooseTier, readHistory } = require('#src/resources/analytics/historyRead');
const { stateFromRow, REPORT_ROW, SUMMED } = require('#src/resources/analytics/historyBlock');
const { HistoryStore, MAX_SERIES_PER_ENTRY, tiersFrom } = require('#src/resources/analytics/historyStore');
const { Histogram, RELATIVE_ERROR, binValues } = require('#src/resources/analytics/historyHistogram');
const analytics = require('#src/resources/analytics/write');
const { samples, exactShape, shapeOf } = require('./histogramSamples.cjs');
const { changeAppends, damageFirstBlock } = require('./historyDamage.cjs');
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

/** Runs a fixture in a child with its own root, whose config file has these settings and only these under `analytics`. */
async function runFixture(name, settings) {
	const root = fs.mkdtempSync(path.join(setupTestDBPath(), 'analytics-history-child-'));
	for (const directory of ['database', 'log', 'components', 'keys']) fs.mkdirSync(path.join(root, directory));
	const config = YAML.parse(fs.readFileSync(getConfigFilePath(), 'utf8'));
	config.rootPath = root;
	config.storage.path = path.join(root, 'database');
	Object.assign(config, settings);
	fs.writeFileSync(path.join(root, 'harper-config.yaml'), YAML.stringify(config));
	const childEnv = { ...process.env, ROOTPATH: root };
	for (const key of ['HARPER_CONFIG', 'HARPER_DEFAULT_CONFIG', 'HARPER_SET_CONFIG']) delete childEnv[key];
	try {
		return await promisify(execFile)(process.execPath, [require.resolve(`../fixtures/${name}`)], {
			env: childEnv,
			timeout: 25_000,
		});
	} finally {
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	}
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
		// a scheduler an earlier file started would take the periods a test builds; one this file starts ticks hourly
		analytics.stopScheduledAggregationForTests();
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
		await store.maintain(0);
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
		await store.maintain(0);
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

	it('reads a coarse bucket whose block for the metric cannot be decoded from the finer tier', async () => {
		const store = getHistoryStore();
		const metric = 'history-damaged-block';
		const base = Math.floor((Date.now() - 30000) / 4000) * 4000;
		for (let at = base; at <= base + 3000; at += 250) await cycle(at, [{ metric, path: 'p', count: 1, time: at }]);
		await store.maintain(0);
		let appended = 0;
		const restore = changeAppends(store, 'tier-1000', (bytes) => (++appended === 2 ? damageFirstBlock(bytes) : bytes));
		assert.strictEqual(await store.rollup(0), 3);
		restore();
		const rows = await collect(get(metric, { startTime: base, endTime: base + 3000, bucketMs: 1000 }));
		assert.deepStrictEqual(
			rows.map((row) => [row.id - base, row.bucketRows]),
			[
				[0, 4],
				[1000, 4],
				[2000, 4],
			]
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
		const read = ({ endTime = base + 3500 } = {}) =>
			collect(
				readHistory(store, metric, {
					startTime: base + 500,
					endTime,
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
		// tier 1 holding only the part after end_time leaves it standing in
		await store.writeCycle({ min: base + 3700, rows: [{ row: { metric, path: 'p', count: 1, period: 250 } }] });
		assert.deepStrictEqual(
			(await read()).map((row) => row.id),
			[base + 1000, base + 2000, base + 3000]
		);
		// a window that ends after that cycle has tier 1 answer its part
		assert.deepStrictEqual(
			(await read({ endTime: base + 3900 })).map((row) => row.id),
			[base + 1000, base + 2000, base + 3700]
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
		// the first report a process receives clears that table, which is not a cycle's doing; a cycle then sets the
		// period the windows below open with
		analytics.addAnalyticsReport({ threadId: 1, metrics: [] });
		await analytics.runAggregationCycle(300, 300);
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
		// a period of one window: its entry is keyed by the window's start, on the clock its reports arrived by
		assert.ok(entry.key >= Math.floor(before / 300) * 300 && entry.key < marker, 'the entry is keyed by its window');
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

	/** Leaves a store that cannot be opened, with `file` in tier 1's log directory if given. */
	async function brokenStore(file, tier = 'tier-1') {
		await closeHistoryStore();
		const container = path.dirname(historyStorePath());
		fs.rmSync(container, { recursive: true, force: true });
		fs.mkdirSync(historyStorePath(), { recursive: true });
		fs.writeFileSync(path.join(historyStorePath(), 'CURRENT'), 'not a manifest name');
		if (file) {
			const log = path.join(historyStorePath(), 'transaction_logs', tier);
			fs.mkdirSync(log, { recursive: true });
			fs.writeFileSync(path.join(log, file), '');
		}
		return container;
	}

	async function cycleReporting(metric, reportPath) {
		const heard = [];
		let listening = true;
		analytics.onAnalyticsAggregate((rows) => listening && heard.push(...[...rows].map((row) => row.path)));
		analytics.addAnalyticsReport({ threadId: 1, metrics: [{ metric, path: reportPath, count: 1, total: 1 }] });
		// [whether it worked a period, ms] per cycle, for a failure to show
		const cycles = [];
		await waitFor(
			async () => {
				const started = performance.now();
				cycles.push([await analytics.runAggregationCycle(300, 300), Math.round(performance.now() - started)]);
				return heard.includes(reportPath) || (await delay(350), false);
			},
			{
				timeout: 30000,
				message: () =>
					`the cycle with ${reportPath} ran: cycles ${JSON.stringify(cycles.slice(0, 5))}, waiting ` +
					`${JSON.stringify(analytics.waitingAnalytics())}, heard ${JSON.stringify(heard)}`,
			}
		);
		listening = false;
	}

	async function tableMetricsSince(before) {
		const marker = getNextMonotonicTime();
		await databases.system.hdb_analytics.put([marker, nodeId], { metric: 'history-marker' });
		const written = [];
		for (const { value } of databases.system.hdb_analytics.primaryStore.getRange({ start: [before], end: [Infinity] }))
			written.push(value.metric);
		await databases.system.hdb_analytics.delete([marker, nodeId]);
		assert.strictEqual(written.pop(), 'history-marker');
		return written;
	}

	async function openWarnings(work) {
		const analyticsLogger = forComponent('analytics');
		const { warn, error } = analyticsLogger;
		const messages = [];
		analyticsLogger.warn = analyticsLogger.error = (message) => messages.push(message);
		try {
			await work();
		} finally {
			Object.assign(analyticsLogger, { warn, error });
		}
		return messages.filter((message) => /could not be opened/.test(message));
	}

	for (const [what, file, tier] of [
		['holds a log segment', '1.txnlog'],
		['has only the record retention leaves of its log', 'txn.state'],
		['holds a coarser tier alone', '1.txnlog', 'tier-3-3600000'],
	]) {
		it(`answers 503, and writes no table row, while a store that ${what} cannot be opened`, async () => {
			const container = await brokenStore(file, tier);
			const metric = 'history-unavailable';
			try {
				resetHistoryForTests(TIERS);
				await assert.rejects(collect(get(metric, { startTime: 0 })), (error) => error.statusCode === 503);
				await assert.rejects(listMetrics(['custom']), (error) => error.statusCode === 503);
				await assert.rejects(describeMetric(metric), (error) => error.statusCode === 503);
				assert.ok((await listMetrics(['builtin'])).length > 0, 'built-in names need no store');

				// a cycle in that state reaches its listeners and is stored nowhere, the table included
				const before = getNextMonotonicTime();
				await cycleReporting(metric, 'lost');
				assert.deepStrictEqual(await tableMetricsSince(before), [], 'no fallback row in hdb_analytics');

				// the store can open again: a read still waits out its retry delay, the next cycle does not
				fs.rmSync(container, { recursive: true, force: true });
				await assert.rejects(collect(get(metric, { startTime: 0 })), (error) => error.statusCode === 503);
				await cycleReporting(metric, 'kept');
				const kept = await collect(get(metric, { startTime: before }));
				assert.deepStrictEqual(
					kept.map((row) => row.path),
					['kept'],
					'the period that found no store is a gap; the next one is stored'
				);
			} finally {
				await closeHistoryStore();
				fs.rmSync(container, { recursive: true, force: true });
				resetHistoryForTests(TIERS);
			}
		});
	}

	for (const first of ['a read', 'a cycle']) {
		it(`stays with the table, warning once, when ${first} finds a store that cannot be opened and never held a cycle`, async () => {
			const container = await brokenStore();
			const metric = 'history-fallback';
			try {
				resetHistoryForTests(TIERS);
				const before = getNextMonotonicTime();
				const read = async () => (await collect(get(metric, { startTime: before }))).map((row) => row.path);
				// a table row is readable once its commit lands
				const readsAs = async (expected) => {
					await waitFor(async () => (await read()).length >= expected.length);
					assert.deepStrictEqual(await read(), expected);
				};
				const messages = await openWarnings(async () => {
					if (first === 'a read') assert.deepStrictEqual(await read(), []);
					await cycleReporting(metric, 'one');
					await readsAs(['one']);
					assert.ok((await tableMetricsSince(before)).includes(metric));
					assert.ok((await listMetrics(['custom'])).includes(metric));
					assert.ok((await describeMetric(metric)).attributes.length > 0);

					// one sink for the life of the process, although the store could open now
					fs.rmSync(container, { recursive: true, force: true });
					await cycleReporting(metric, 'two');
					await readsAs(['one', 'two']);
				});
				assert.strictEqual(messages.length, 1, messages.join('\n'));
				assert.ok(messages[0].includes(historyStorePath()), messages[0]);
				assert.match(messages[0], /while this process runs; the next start with history on tries again$/);
				assert.ok(!fs.existsSync(container), 'and nothing created it');
				await closeHistoryStore();
				await assert.rejects(collect(get(metric, { startTime: before })), (error) => error.statusCode === 503);

				// the next process opens it
				resetHistoryForTests(TIERS);
				await cycleReporting(metric, 'three');
				const { firstKey } = getHistoryStore();
				assert.strictEqual(firstKey > before, true);
				// every row the table took stays below the cutover, the main thread's late ones too
				let newestRow = -Infinity;
				for (const key of databases.system.hdb_analytics.primaryStore.getKeys({ start: [before], end: [Infinity] }))
					newestRow = Math.max(newestRow, key[0]);
				assert.ok(newestRow < firstKey, `table row ${newestRow} is not below the cutover ${firstKey}`);
				await readsAs(['one', 'two', 'three']);
			} finally {
				await closeHistoryStore();
				fs.rmSync(container, { recursive: true, force: true });
				resetHistoryForTests(TIERS);
			}
		});
	}

	it('does not take a store that was opened and never written for one that held a cycle', async () => {
		assert.ok(getHistoryStore());
		await getHistoryStore().db.flush();
		await closeHistoryStore();
		fs.writeFileSync(path.join(historyStorePath(), 'CURRENT'), 'not a manifest name');
		resetHistoryForTests(TIERS);
		assert.deepStrictEqual(await collect(get('history-never-written', { startTime: 0 })), []);
	});

	describe('with a finest tier under tier 1', () => {
		const WINDOW = 100;
		const PERIOD = 300;
		// finest windows keep a second; tier 1 an hour
		const FINE = [
			{ name: 'finest', period: WINDOW, retention: 1000, finest: true },
			{ name: 'tier-1', period: PERIOD, retention: 3600000 },
			{ name: 'tier-1200', period: 1200, retention: 3600000 },
		];
		const metric = 'history-fine';
		beforeEach(async () => {
			resetHistoryForTests(FINE);
			// no live report from now on, and a cycle takes the ones waiting: reports seeded into windows already over
			// then open those windows, and the cycle after takes them
			analytics.setAnalyticsEnabled(false);
			// a process's first report sets the configured period; the cycle below then sets this one
			analytics.addAnalyticsReport({ threadId: 1, metrics: [] });
			await delay(PERIOD + 50);
			await analytics.runAggregationCycle(PERIOD, PERIOD);
			await closeHistoryStore();
			fs.rmSync(historyStorePath(), { recursive: true, force: true });
			resetHistoryForTests(FINE);
			// the windows seeded below are older than the table rows earlier tests wrote, and may be in a period a live
			// report planned with the earlier tiers
			analytics.forgetAggregationForTests();
		});
		afterEach(() => analytics.setAnalyticsEnabled(true));

		/** Two threads' reports in each of three periods, each window of them `count` and `total` a report. */
		function seedPeriods(base) {
			for (let window = 0; window < 9; window++)
				for (const threadId of [1, 2])
					analytics.addAnalyticsReport(
						{ threadId, metrics: [{ metric, path: 'p', count: window + 1, total: 2 * (window + 1) }] },
						base + window * WINDOW + threadId
					);
		}

		async function readAt(now, options) {
			const realNow = Date.now;
			Date.now = () => now;
			try {
				return await collect(get(metric, options));
			} finally {
				Date.now = realNow;
			}
		}

		it('stores an entry a window, calls the aggregate listeners once a period, and rolls each period up as it ends', async () => {
			const calls = [];
			let listening = true;
			analytics.onAnalyticsAggregate((rows) => {
				const mine = [...rows].filter((row) => row.metric === metric);
				if (listening && mine.length) calls.push(mine);
			});
			// three periods already over, so one cycle takes all their windows
			const base = (Math.floor(getNextMonotonicTime() / PERIOD) - 6) * PERIOD;
			seedPeriods(base);
			await analytics.runAggregationCycle(PERIOD, PERIOD);
			listening = false;

			const periodCount = (first) => 2 * (3 * first + 6);
			assert.deepStrictEqual(
				calls.map((rows) => rows.map(({ count, total, period }) => ({ count, total, period }))),
				[0, 3, 6].map((first) => [{ count: periodCount(first), total: 2 * periodCount(first), period: PERIOD }]),
				'one call a period, with the period row its windows add up to'
			);
			const store = getHistoryStore();
			assert.deepStrictEqual(
				[...store.entries(0, base, metric)]
					.filter((entry) => entry.blocks.get(metric))
					.map((entry) => [entry.key, entry.blocks.get(metric).row(0, {}).count]),
				Array.from({ length: 9 }, (_, window) => [base + window * WINDOW, 2 * (window + 1)]),
				'a finest entry a window, keyed by its start'
			);
			assert.deepStrictEqual(
				[...store.entries(1, base, metric)]
					.filter((entry) => entry.blocks.get(metric))
					.map((entry) => [entry.key, entry.blocks.get(metric).row(0, {}).count]),
				[0, 3, 6].map((first) => [base + first * WINDOW, periodCount(first)]),
				'each period in tier 1 as it ended'
			);
		});

		it('reads a row a period without bucket_ms, however recent, and the windows only for a shorter bucket_ms', async () => {
			const base = (Math.floor(getNextMonotonicTime() / PERIOD) - 6) * PERIOD;
			seedPeriods(base);
			await analytics.runAggregationCycle(PERIOD, PERIOD);
			// as of a moment when the finest tier's second reaches back to the third period, not to the first
			const endTime = base + 3 * PERIOD;
			const now = endTime + 700;
			const periods = [0, 3, 6].map((first) => [base + first * WINDOW, 2 * (3 * first + 6), PERIOD, undefined]);
			const shape = (rows) => rows.map((row) => [row.id, row.count, row.period, row.bucketRows]);
			assert.deepStrictEqual(shape(await readAt(now, { startTime: base, endTime })), periods);
			// inside the finest tier's reach too
			assert.deepStrictEqual(shape(await readAt(now, { startTime: base + 2 * PERIOD, endTime })), periods.slice(2));

			const windows = [6, 7, 8].map((window) => [base + window * WINDOW, 2 * (window + 1), WINDOW, 1]);
			assert.deepStrictEqual(
				shape(await readAt(now, { startTime: base + 2 * PERIOD, endTime, bucketMs: WINDOW })),
				windows
			);

			// a condition on a measure is checked on the rows the read returns or folds: periods, or windows
			const busy = { additionalConditions: [{ attribute: 'count', comparator: 'greater_than_equal', value: 16 }] };
			assert.deepStrictEqual(shape(await readAt(now, { startTime: base, endTime, ...busy })), periods.slice(1));
			assert.deepStrictEqual(
				shape(await readAt(now, { startTime: base + 2 * PERIOD, endTime, bucketMs: WINDOW, ...busy })),
				windows.slice(1)
			);

			// from before the finest tier's reach, or from the start, it is still read for what it holds
			const all = Array.from({ length: 9 }, (_, window) => [base + window * WINDOW, 2 * (window + 1), WINDOW, 1]);
			for (const startTime of [base, undefined])
				assert.deepStrictEqual(
					shape(await readAt(now, { startTime, endTime, bucketMs: WINDOW })),
					all,
					`from ${startTime}`
				);
			// a bucket of whole periods takes them from tier 1 alone, inside the finest tier's reach too
			assert.deepStrictEqual(shape(await readAt(now, { startTime: base + 2 * PERIOD, endTime, bucketMs: PERIOD })), [
				[base + 2 * PERIOD, 2 * (3 * 6 + 6), PERIOD, 1],
			]);
		});

		it('leaves the period still running out of a read, but for its windows with a shorter bucket_ms', async () => {
			await analytics.runAggregationCycle(PERIOD, PERIOD);
			const running = Math.floor(getNextMonotonicTime() / PERIOD) * PERIOD;
			await getHistoryStore().writeCycle({
				min: running,
				rows: [{ row: { metric, path: 'p', count: 5, total: 10, period: WINDOW } }],
			});
			const read = async (options) =>
				(await collect(get(metric, { startTime: running, ...options }))).map((row) => [row.id, row.count]);
			assert.deepStrictEqual(await read({}), []);
			assert.deepStrictEqual(await read({ bucketMs: PERIOD }), []);
			assert.deepStrictEqual(await read({ bucketMs: WINDOW }), [[running, 5]]);
		});

		it('rolls up the first period a new store holds as that period ends', async () => {
			const base = (Math.floor(getNextMonotonicTime() / PERIOD) - 1) * PERIOD;
			analytics.addAnalyticsReport({ threadId: 1, metrics: [{ metric, path: 'p', count: 4, total: 8 }] }, base + 1);
			await analytics.runAggregationCycle(PERIOD, PERIOD);
			assert.deepStrictEqual(
				[...getHistoryStore().entries(1, base, metric)]
					.filter((entry) => entry.blocks.get(metric))
					.map((entry) => [entry.key, entry.blocks.get(metric).row(0, {}).count]),
				[[base, 4]]
			);
		});

		it('counts the reports of each window the store did not take as dropped', async () => {
			const store = getHistoryStore();
			const { writeCycle } = store;
			store.writeCycle = function (cycle) {
				if (cycle.rows.some(({ row }) => row.metric === metric)) return Promise.reject(new Error('no space to append'));
				return writeCycle.call(this, cycle);
			};
			const base = (Math.floor(getNextMonotonicTime() / PERIOD) - 6) * PERIOD;
			const dropped = analytics.waitingAnalytics().droppedReports;
			seedPeriods(base);
			await analytics.runAggregationCycle(PERIOD, PERIOD);
			// two reports in each of nine windows, every third the last of its period
			assert.strictEqual(analytics.waitingAnalytics().droppedReports - dropped, 18);
		});

		it('hands the listeners rows of their own, when a window is a period too', async () => {
			resetHistoryForTests(FINE.slice(1));
			analytics.forgetAggregationForTests();
			let changed = 0;
			analytics.onAnalyticsAggregate((rows) => {
				for (const row of rows) {
					if (row.metric !== metric || row.path !== 'changed') continue;
					row.count = 99;
					changed++;
				}
			});
			const base = (Math.floor(getNextMonotonicTime() / PERIOD) - 1) * PERIOD;
			analytics.addAnalyticsReport(
				{ threadId: 1, metrics: [{ metric, path: 'changed', count: 1, total: 1 }] },
				base + 1
			);
			await analytics.runAggregationCycle(PERIOD, PERIOD);
			assert.strictEqual(changed, 1);
			const [entry] = [...getHistoryStore().entries(0, base, metric)].filter((found) => found.blocks.get(metric));
			assert.strictEqual(entry.blocks.get(metric).row(0, {}).count, 1);
		});
	});

	describe('the default', () => {
		// a start of a 5.5 process whose configuration has this rollbackVersion
		const startAs = (rollbackVersion) => resetFeatureActivationForTests('5.5.0', rollbackVersion);
		async function withSetting(name, value, work) {
			const saved = envGet(name);
			setProperty(name, value);
			try {
				await work();
			} finally {
				setProperty(name, saved);
			}
		}
		async function restartOnEmptyStore(rollbackVersion) {
			await closeHistoryStore();
			fs.rmSync(path.dirname(historyStorePath()), { recursive: true, force: true });
			resetHistoryForTests(TIERS);
			startAs(rollbackVersion);
		}
		// from the start of the window `startTime` is in: an entry is in a read by its key, its window's start
		const pathsSince = async (metric, startTime) =>
			(await collect(get(metric, { startTime: Math.floor(startTime / 300) * 300 }))).map((row) => row.path);

		before(() => setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, undefined));
		after(() => {
			resetFeatureActivationForTests();
			setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, true);
		});

		it('is on, unless rollbackVersion names a version before 5.5 or none at all', () => {
			for (const [rollbackVersion, on] of [
				[undefined, true],
				['5.5', true],
				['5.4', false],
				['5.3', false],
				[5.4, false],
			]) {
				startAs(rollbackVersion);
				assert.strictEqual(historyConfigured(), on, `rollbackVersion ${JSON.stringify(rollbackVersion)}`);
			}
		});

		it('gives way to analytics.history in both directions, with and without rollbackVersion', async () => {
			for (const rollbackVersion of [undefined, '5.4']) {
				startAs(rollbackVersion);
				for (const history of [true, false]) {
					await withSetting(CONFIG_PARAMS.ANALYTICS_HISTORY, history, () =>
						assert.strictEqual(historyConfigured(), history, `${history} under ${rollbackVersion}`)
					);
				}
			}
		});

		it('is off while hdb_analytics replicates, or with nothing aggregated', async () => {
			startAs(undefined);
			for (const [name, value] of [
				[CONFIG_PARAMS.ANALYTICS_REPLICATE, true],
				[CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD, 0],
			]) {
				await withSetting(name, value, () => assert.strictEqual(historyConfigured(), false, name));
			}
		});

		it('is off only for analytics.replicate: true, the one value that replicates hdb_analytics', async () => {
			startAs(undefined);
			for (const [value, replicates] of [
				[undefined, false],
				[false, false],
				[true, true],
			]) {
				await withSetting(CONFIG_PARAMS.ANALYTICS_REPLICATE, value, () =>
					assert.deepStrictEqual(
						[analyticsReplicates(), historyReadable(), historyConfigured()],
						[replicates, !replicates, !replicates],
						String(value)
					)
				);
			}
		});

		it('held by rollbackVersion, leaves analytics on the table until activate_features, then takes over from the next cycle without a restart', async () => {
			await restartOnEmptyStore('5.4');
			const metric = 'history-activation';
			const start = getNextMonotonicTime();
			await cycleReporting(metric, 'held');
			assert.ok((await tableMetricsSince(start)).includes(metric));
			assert.ok(!fs.existsSync(path.dirname(historyStorePath())), 'no store before activation');

			const { activated, restartRequired } = await activateFeatures();
			assert.ok(activated.some(({ name, enabled }) => name === 'analyticsHistory' && enabled));
			assert.deepStrictEqual(restartRequired, []);
			const activatedAt = getNextMonotonicTime();
			await cycleReporting(metric, 'activated');
			assert.deepStrictEqual(await tableMetricsSince(activatedAt), [], 'the table gets no more rows');
			// a period that ended while the features were being activated is worked after it, so it is the store's
			assert.ok(
				getHistoryStore().firstKey >= Math.floor(activatedAt / 300) * 300 - 300,
				'the cutover is in the period of the activation, or the one before'
			);
			// without the deleted markers of the helper above
			let newestRow = -Infinity;
			for (const { key, value } of databases.system.hdb_analytics.primaryStore.getRange({
				start: [start],
				end: [Infinity],
			}))
				if (value?.metric) newestRow = Math.max(newestRow, key[0]);
			assert.ok(newestRow > start && newestRow < getHistoryStore().firstKey, 'the table keeps every row it took');
			assert.deepStrictEqual(await pathsSince(metric, start), ['held', 'activated']);
		});

		it('held after the store has cut over, reads and writes the table as analytics.history: false does, and never answers 503', async () => {
			await restartOnEmptyStore(undefined);
			const metric = 'history-held-later';
			const start = getNextMonotonicTime();
			await cycleReporting(metric, 'stored');
			assert.deepStrictEqual(await pathsSince(metric, start), ['stored']);
			await closeHistoryStore();
			const current = path.join(historyStorePath(), 'CURRENT');
			const manifestName = fs.readFileSync(current);

			// a store that holds records and cannot be opened is a 503 with history on, and is not consulted with it off
			fs.writeFileSync(current, 'not a manifest name');
			resetHistoryForTests(TIERS);
			startAs(undefined);
			await assert.rejects(pathsSince(metric, start), (error) => error.statusCode === 503);

			resetHistoryForTests(TIERS);
			startAs('5.4');
			assert.deepStrictEqual(await pathsSince(metric, start), [], 'the stored time reads as empty');
			await cycleReporting(metric, 'held');
			assert.ok((await tableMetricsSince(start)).includes(metric));
			await waitFor(async () => (await pathsSince(metric, start)).length > 0);
			const whileHeld = await pathsSince(metric, start);
			await withSetting(CONFIG_PARAMS.ANALYTICS_HISTORY, false, async () =>
				assert.deepStrictEqual(await pathsSince(metric, start), whileHeld)
			);
			assert.deepStrictEqual(whileHeld, ['held']);
			assert.ok((await listMetrics(['custom'])).includes(metric));
			assert.ok((await describeMetric(metric)).attributes.length > 0);

			// released, the store answers again, and what the table took meanwhile is a gap
			fs.writeFileSync(current, manifestName);
			await activateFeatures();
			await cycleReporting(metric, 'released');
			assert.deepStrictEqual(await pathsSince(metric, start), ['stored', 'released']);
		});
	});

	it('writes the entry of a cycle that was running when shutdown began', async () => {
		const at = Date.now();
		assert.ok(getHistoryStore());
		const running = (async () => {
			await delay(50);
			await writeHistoryPeriod({ min: at, rows: [{ row: { metric: 'history-shutdown', path: 'p', count: 1 } }] });
		})();
		await closeHistoryStore(running);
		resetHistoryForTests(TIERS);
		const [entry] = [...getHistoryStore().entries(0, at, 'history-shutdown')];
		assert.strictEqual(entry?.key, at);
	});

	it('closes the store at exit after the cycle in flight has written its entry, and runs no cycle after', async () => {
		// exit is one-way for a process
		const { stdout } = await runFixture('analyticsHistoryExit.cjs', {
			analytics: { history: true, replicate: false, aggregatePeriod: 3600 },
		});
		assert.match(stdout, /analytics history exit test passed/);
	});

	describe('analytics.replicate, as a started node applies it', () => {
		const started = async (settings) => {
			const { stdout } = await runFixture('analyticsReplicateKey.cjs', settings);
			const { entries, ...result } = JSON.parse(/^RESULT (.*)$/m.exec(stdout)[1]);
			assert.strictEqual(entries, result.history ? 2 : 0, 'both cycles are in the store, or none');
			return result;
		};
		const analyticsWith = (replicate) => ({ aggregatePeriod: 3600, ...replicate });

		it('without the key, hdb_analytics does not replicate and history is in use, as with false', async () => {
			for (const replicate of [{}, { replicate: false }]) {
				assert.deepStrictEqual(
					await started({ analytics: analyticsWith(replicate) }),
					{ replicates: false, history: true, writesTable: false },
					JSON.stringify(replicate)
				);
			}
		});

		it('with true, hdb_analytics replicates and is written, and history stays off', async () => {
			assert.deepStrictEqual(await started({ analytics: analyticsWith({ replicate: true }) }), {
				replicates: true,
				history: false,
				writesTable: true,
			});
		});

		it('without the key and held by rollbackVersion, hdb_analytics is written and does not replicate', async () => {
			assert.deepStrictEqual(await started({ analytics: analyticsWith({}), rollbackVersion: '5.4' }), {
				replicates: false,
				history: false,
				writesTable: true,
			});
		});
	});

	for (const [what, isDenied, mode] of [
		['the store cannot be written', () => true, 0o500],
		['one tier’s directory cannot be searched', (name) => path.basename(name) === TIERS[0].name, 0o600],
	])
		it(`records again, with no restart and no reopen, after a time when ${what}`, async function () {
			if (process.platform === 'win32' || process.getuid() === 0) this.skip();
			const metric = 'history-unwritable';
			// small segments, so a cycle in the outage would also have to create the log's next one
			resetHistoryForTests([{ ...TIERS[0], retention: 3600000, maxSize: 400 }, ...TIERS.slice(1)]);
			const store = getHistoryStore();
			let at = Date.now();
			const write = async (path) => {
				at = Math.max(Date.now(), at + 1);
				// a series the store does not know, so the flush after it has something to write
				await writeHistoryPeriod({ min: at, rows: [{ row: { metric, path, count: 1 } }] });
			};
			const since = at;
			const paths = () =>
				[...store.entries(0, since, metric)].flatMap((entry) =>
					[...entry.blocks.get(metric).ids].map((id) => store.labels(id).path)
				);
			await write('before');
			const logs = path.join(historyStorePath(), 'transaction_logs');
			const directories = [
				historyStorePath(),
				logs,
				...fs.readdirSync(logs).map((name) => path.join(logs, name)),
			].filter((name) => fs.statSync(name).isDirectory() && isDenied(name));
			assert.ok(directories.length);
			const analyticsLogger = forComponent('analytics');
			const { warn } = analyticsLogger;
			const warnings = [];
			analyticsLogger.warn = (message) => warnings.push(message);
			try {
				for (const directory of directories) fs.chmodSync(directory, mode);
				for (let i = 0; i < 4; i++) await write('during' + i);
				assert.deepStrictEqual(paths(), ['before'], 'reads go on in the outage');
			} finally {
				for (const directory of directories) fs.chmodSync(directory, 0o755);
				analyticsLogger.warn = warn;
			}
			assert.strictEqual(warnings.filter((message) => /cannot be written now/.test(message)).length, 4);
			await write('after0');
			await write('after1');
			assert.deepStrictEqual(paths(), ['before', 'after0', 'after1']);
			assert.strictEqual(getHistoryStore(), store);
			assert.strictEqual(store.db.getLastError(), null);
			assert.ok(!fs.existsSync(path.join(historyStorePath(), 'write-probe')));
		});

	it('appends nothing on a full disk, where a log would lose a segment number, and still flushes and purges', async () => {
		const store = getHistoryStore();
		const { assertWritable } = store;
		const calls = [];
		for (const name of ['writeCycle', 'rollup', 'maintain']) {
			const original = store[name];
			store[name] = function (...args) {
				calls.push(name);
				return original.apply(this, args);
			};
		}
		const cycle = () => ({ min: Date.now(), rows: [{ row: { metric: 'history-full', path: 'p', count: 1 } }] });
		store.assertWritable = async () => {
			throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
		};
		await writeHistoryPeriod(cycle());
		assert.deepStrictEqual(calls, ['maintain']);
		store.assertWritable = assertWritable;
		await writeHistoryPeriod(cycle());
		assert.strictEqual(calls[1], 'writeCycle');
		assert.strictEqual([...store.entries(0, 0, 'history-full')].length, 1);
	});

	it('appends no window, in a period or at exit, while the store cannot be written, and says which it did not take', async () => {
		const store = getHistoryStore();
		store.assertWritable = async () => {
			throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
		};
		let writes = 0;
		store.writeCycle = store.flushForExit = async () => writes++;
		const window = (path) => ({ min: Date.now(), rows: [{ row: { metric: 'history-blocked', path, count: 1 } }] });
		assert.strictEqual(await appendHistoryWindow(window('a')), false);
		assert.strictEqual(await writeHistoryPeriod(window('b')), false);
		const waiting = [window('c'), window('d')];
		assert.deepStrictEqual([...(await drainHistoryForExit(waiting))], waiting);
		assert.strictEqual(writes, 0);
		assert.ok(store.closing);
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
				await writeHistoryPeriod(cycleAt(fresh[i], 20 + i));
			}
		} finally {
			analyticsLogger.warn = originalWarn;
		}

		assert.deepStrictEqual(
			warnings.map(([message, error]) => [message, error]),
			Array(6).fill(['Rolling up analytics history failed', failure]),
			'one tier’s failed rollup does not stop the next, each is reported, and nothing else is'
		);
		assert.strictEqual(calls.flush, 4, 'a flush on every cycle, and one that seals the new store');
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
			await writeHistoryPeriod({
				min: Date.now(),
				rows: [{ row: { metric: 'history-both-fail', path: 'p', count: 1 } }],
			});
		} finally {
			analyticsLogger.warn = originalWarn;
		}
		assert.deepStrictEqual(
			warnings.map(([, error]) => error),
			[rollupFailure, rollupFailure, flushFailure]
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

	it('yields to the event loop while folding one bucket and while reading', async () => {
		const metric = 'history-slices';
		const bucket = Math.floor(Date.now() / 1000) * 1000 - 40000;
		const many = [];
		for (let s = 0; s < 300; s++) many.push({ metric, path: 's' + s, count: s + 1, mean: 1, period: 10 });
		// one tier-2 bucket of 100 cycles, closed by the cycle after it: its fold commits once, at its end
		for (let i = 0; i <= 100; i++) await cycle(bucket + i * 10, many, { table: false });
		const store = getHistoryStore();
		await store.maintain(0);
		const { pause } = EventLoopBudget.prototype;
		let pauses = 0;
		EventLoopBudget.prototype.pause = function () {
			const paused = pause.call(this);
			if (paused) pauses++;
			return paused;
		};
		try {
			assert.strictEqual(await store.rollup(0), 1);
		} finally {
			EventLoopBudget.prototype.pause = pause;
		}
		assert.ok(pauses >= 1, `the fold of one bucket paused ${pauses} times`);
		let ticks = 0;
		let running = true;
		const tick = () => {
			ticks++;
			if (running) setImmediate(tick);
		};
		setImmediate(tick);
		await collect(get(metric, { startTime: bucket, endTime: bucket + 1000 }));
		running = false;
		assert.ok(ticks >= 2, `read let the loop turn ${ticks} times`);
	});

	it('checks a measure condition with bucket_ms on the rows the table path checks, however far back the window reaches', async () => {
		const metric = 'history-bucket-condition';
		const base = Math.floor(Date.now() / 4000) * 4000 - 16000;
		await cycle(base + 100, rows(metric, 'a', 1), { history: false });
		for (const [at, count] of [
			[1100, 2],
			[1600, 6],
			[2100, 3],
			[2600, 5],
			[3100, 4],
			[4100, 8],
		])
			await cycle(base + at, rows(metric, 'a', count));
		const store = getHistoryStore();
		await store.maintain(0);
		assert.strictEqual(await store.rollup(0), 3);
		const busy = [{ attribute: 'count', comparator: 'greater_than', value: 3 }];
		const request = { metric, start_time: base, end_time: base + 8000, bucket_ms: 4000, conditions: busy };
		const fromHistory = await collect(getOp(request));
		setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, false);
		let fromTable;
		try {
			fromTable = await collect(getOp(request));
		} finally {
			setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, true);
		}
		// tier 1 holds the window, so the condition sees each period's row, not tier 2's means of 4
		assert.deepStrictEqual(
			fromHistory.map((row) => [row.id, row.count, row.bucketRows]),
			[
				[base, 5, 3],
				[base + 4000, 8, 1],
			]
		);
		assert.deepStrictEqual(fromHistory.map(withoutSource), fromTable.map(withoutSource));
		// a window reaching back past tier 1's retention checks the time tier 1 holds on the same rows
		assert.deepStrictEqual(await collect(getOp({ ...request, start_time: base - 120000 })), fromHistory);
	});

	it('checks a measure condition on each part of the window in the finest tier that holds it, and on bucketRows', async () => {
		fs.mkdirSync(path.dirname(historyStorePath()), { recursive: true });
		const directory = fs.mkdtempSync(path.join(path.dirname(historyStorePath()), 'finest-'));
		const store = new HistoryStore(directory, TIERS);
		try {
			const metric = 'history-finest';
			const base = Math.floor((Date.now() - 200000) / 8000) * 8000;
			const folded = (count) =>
				new Map([[metric, [{ labels: { metric, path: 'p' }, state: stateFromRow({ metric, path: 'p', count }) }]]]);
			store.firstKey = base - 60000;
			// tier 3 from base, tier 2 from base + 2000, tier 1 from base + 5100: each part goes to the finest tier holding
			// it, split at the next coarser period, so [base, +4000) is tier 3's, [+4000, +6000) tier 2's, the rest tier 1's
			for (const key of [base, base + 4000]) await store.writeFolded(2, key, folded(2));
			for (let key = base + 2000; key < base + 8000; key += 1000) await store.writeFolded(1, key, folded(2));
			for (const [at, count] of [
				[5100, 1],
				[5600, 4],
				[6100, 1],
				[6600, 4],
				[7100, 1],
				[7600, 4],
			])
				await store.writeCycle({ min: base + at, rows: [{ row: { metric, path: 'p', count } }] });
			const read = (comparator, bucketMs) =>
				collect(
					readHistory(store, metric, {
						startTime: base,
						endTime: base + 8000,
						bucketMs,
						conditions: [{ attribute: 'count', comparator, value: 3 }],
						hostname: async () => server.hostname,
						tableRead: async () => [],
					})
				).then((rows) => rows.map((row) => [row.id - base, row.count, row.bucketRows]));
			assert.deepStrictEqual(await read('greater_than'), [
				[6600, 4, undefined],
				[7600, 4, undefined],
			]);
			assert.deepStrictEqual(await read('less_than'), [
				[0, 2, 1],
				[4000, 2, 1],
				[5000, 2, 1],
				[6100, 1, undefined],
				[7100, 1, undefined],
			]);
			assert.deepStrictEqual(await read('greater_than', 4000), [[4000, 4, 2]]);
			// a rolled-up row carries the periods it holds, which a condition can name, bucketed or not
			const rolledUp = (bucketMs) =>
				collect(
					readHistory(store, metric, {
						startTime: base,
						endTime: base + 8000,
						bucketMs,
						conditions: [{ attribute: 'bucketRows', comparator: 'equals', value: 1 }],
						hostname: async () => server.hostname,
						tableRead: async () => [],
					})
				).then((rows) => rows.map((row) => [row.id - base, row.bucketRows]));
			assert.deepStrictEqual(await rolledUp(), [
				[0, 1],
				[4000, 1],
				[5000, 1],
			]);
			assert.deepStrictEqual(await rolledUp(4000), [
				[0, 1],
				[4000, 2],
			]);
		} finally {
			await store.close();
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	it('applies a node condition to the table rows before the cutover too', async () => {
		const metric = 'history-node-condition';
		const base = Math.floor(Date.now() / 4000) * 4000 - 20000;
		await cycle(base, rows(metric, 'a', 1), { history: false });
		await cycle(base + 1000, rows(metric, 'a', 9), { history: false });
		await cycle(base + 2000, rows(metric, 'a', 2));
		await cycle(base + 3000, rows(metric, 'a', 3));
		const read = async (additionalConditions, more = {}) =>
			(await collect(get(metric, { startTime: base - 1, endTime: base + 4000, additionalConditions, ...more }))).map(
				(row) => [row.count, row.src]
			);
		const all = [
			[1, 'table'],
			[9, 'table'],
			[2, 'store'],
			[3, 'store'],
		];
		const here = { attribute: 'node', comparator: 'equals', value: server.hostname };
		assert.deepStrictEqual(await read([here]), all);
		assert.deepStrictEqual(await read([{ ...here, value: 'elsewhere' }]), []);
		const elsewhereOrBusy = {
			operator: 'or',
			conditions: [
				{ ...here, value: 'elsewhere' },
				{ attribute: 'count', comparator: 'greater_than_equal', value: 3 },
			],
		};
		assert.deepStrictEqual(await read([elsewhereOrBusy]), [
			[9, 'table'],
			[3, 'store'],
		]);
		// selected attributes are kept to what was asked
		const projected = await collect(
			get(metric, { startTime: base - 1, endTime: base + 4000, additionalConditions: [here], getAttributes: ['count'] })
		);
		assert.deepStrictEqual(
			projected.map((row) => Object.keys(row).sort()),
			[
				['count', 'id'],
				['count', 'id'],
				['count', 'id'],
				['count', 'id'],
			]
		);
		const bucketed = await collect(
			get(metric, { startTime: base - 1, endTime: base + 4000, additionalConditions: [here], bucketMs: 4000 })
		);
		assert.deepStrictEqual(
			bucketed.map((row) => row.bucketRows),
			[4]
		);
	});

	it('coalesces the rows a node condition keeps, not into one it leaves out', async () => {
		const metric = 'history-node-coalesce';
		const base = Math.floor(Date.now() / 1000) * 1000 - 20000;
		await databases.system.hdb_analytics.put([base, nodeId + 1], { metric, path: 'a', count: 7, src: 'table' });
		await cycle(base + 100, rows(metric, 'a', 1), { history: false });
		await cycle(base + 200, rows(metric, 'a', 2), { history: false });
		await cycle(base + 1000, rows(metric, 'a', 3));
		const additionalConditions = [{ attribute: 'node', comparator: 'equals', value: server.hostname }];
		const read = await collect(
			get(metric, { startTime: base - 1, endTime: base + 2000, coalesceTime: true, additionalConditions })
		);
		// the aggregate period of this file is an hour, so each takes the first kept row's time
		assert.deepStrictEqual(
			read.map((row) => [row.id, row.count]),
			[1, 2, 3].map((count) => [base + 100, count])
		);
	});

	it('counts a period once in buckets shorter than it, when tier 2 is shorter too', async () => {
		fs.mkdirSync(path.dirname(historyStorePath()), { recursive: true });
		const directory = fs.mkdtempSync(path.join(path.dirname(historyStorePath()), 'long-period-'));
		// as a one-hour period over the default 10-minute tier 2
		const store = new HistoryStore(directory, [
			{ name: 'finest', period: 100, retention: 3600000, finest: true },
			{ name: 'tier-1', period: 1200, retention: 3600000 },
			{ name: 'tier-2', period: 300, retention: 3600000 },
		]);
		try {
			const metric = 'history-long-period';
			const base = Math.floor((Date.now() - 60000) / 1200) * 1200;
			for (let window = 0; window < 12; window++)
				await store.writeCycle({
					min: base + window * 100,
					rows: [{ row: { metric, path: 'p', count: 1, total: 1, period: 100 }, flags: REPORT_ROW | SUMMED }],
				});
			await store.seal();
			for (const tier of [0, 1]) assert.strictEqual(await store.rollup(tier, base + 1200), 1);
			for (const conditions of [[], [{ attribute: 'count', comparator: 'greater_than', value: 0 }]]) {
				const read = await collect(
					readHistory(store, metric, {
						startTime: base,
						endTime: base + 1200,
						bucketMs: 300,
						conditions,
						hostname: async () => server.hostname,
						tableRead: async () => [],
					})
				);
				assert.strictEqual(
					read.reduce((sum, row) => sum + row.count * row.bucketRows, 0),
					12,
					JSON.stringify(conditions)
				);
			}
		} finally {
			await store.close();
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	it('reads the finest tier for all it holds when a short bucket_ms starts just before its reach', async () => {
		fs.mkdirSync(path.dirname(historyStorePath()), { recursive: true });
		const directory = fs.mkdtempSync(path.join(path.dirname(historyStorePath()), 'last-hour-'));
		const HOUR = 3600000;
		const store = new HistoryStore(directory, tiersFrom(undefined));
		try {
			const metric = 'history-last-hour';
			const now = Date.now();
			const minute = Math.floor((now - HOUR) / 60000) * 60000;
			// the hour's purge took the windows before the second minute
			store.firstKey = minute - HOUR;
			for (let window = 12; window < 36; window++)
				await store.writeCycle({
					min: minute + window * 5000,
					rows: [{ row: { metric, path: 'p', count: 1, total: 1, period: 5000 }, flags: REPORT_ROW | SUMMED }],
				});
			for (let period = 0; period < 3; period++) {
				const row = { metric, path: 'p', count: 12, total: 12, period: 60000 };
				await store.writeFolded(
					1,
					minute + period * 60000,
					new Map([[metric, [{ labels: { metric, path: 'p' }, state: stateFromRow(row) }]]])
				);
			}
			// as a client asks for the last hour: its start is an hour before a moment the server is already past
			const read = await collect(
				readHistory(store, metric, {
					startTime: Math.min(minute, now - HOUR - 1),
					endTime: minute + 3 * 60000,
					bucketMs: 5000,
					conditions: [],
					hostname: async () => server.hostname,
					tableRead: async () => [],
				})
			);
			assert.deepStrictEqual(
				read.map((row) => [row.id - minute, row.count, row.period]),
				[[0, 12, 60000], ...Array.from({ length: 24 }, (_, window) => [60000 + window * 5000, 1, 5000])]
			);
		} finally {
			await store.close();
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	describe('tiers that hold less than their retention', () => {
		const MINUTE = 60000;
		const HOUR = 60 * MINUTE;
		const DAY = 24 * HOUR;
		const metric = 'history-partial-tier';
		let directory;
		let store;
		let top;
		beforeEach(() => {
			fs.mkdirSync(path.dirname(historyStorePath()), { recursive: true });
			directory = fs.mkdtempSync(path.join(path.dirname(historyStorePath()), 'partial-tier-'));
			top = Math.floor(Date.now() / HOUR) * HOUR;
		});
		afterEach(async () => {
			await store?.close();
			store = undefined;
			fs.rmSync(directory, { recursive: true, force: true });
		});

		async function fill(tier, from, to, periods) {
			const { period } = store.tiers[tier];
			for (let key = from; key < to; key += period) {
				const state = stateFromRow({ metric, path: 'p', count: 1, period: MINUTE });
				state.rows = periods;
				await store.writeFolded(tier, key, new Map([[metric, [{ labels: { metric, path: 'p' }, state }]]]));
			}
		}

		async function read(startTime, options) {
			const found = await collect(
				readHistory(store, metric, {
					startTime,
					endTime: top,
					conditions: [],
					hostname: async () => server.hostname,
					tableRead: async () => [],
					...options,
				})
			);
			return found.map((row) => [row.id, row.bucketRows]);
		}

		function every(period, from, to, periods) {
			return Array.from({ length: (to - from) / period }, (_, i) => [from + i * period, periods]);
		}

		it('reads the time before a raised retention has filled tier 1 from tier 2, and before that from tier 3', async () => {
			store = new HistoryStore(directory, tiersFrom([{ retention: '7d' }, { period: 600, retention: '30d' }]));
			store.firstKey = top - 40 * DAY;
			// tier 1 was kept back to a moment inside a tier-2 bucket
			const kept = top - 3 * HOUR + 5 * MINUTE;
			await fill(1, kept, top, 1);
			await fill(2, top - 6 * HOUR, top, 10);
			await fill(3, top - 9 * HOUR, top, 60);
			const minutesFrom = kept + 5 * MINUTE;
			const expected = [
				...every(HOUR, top - 8 * HOUR, top - 6 * HOUR, 60),
				...every(10 * MINUTE, top - 6 * HOUR, minutesFrom, 10),
				...every(MINUTE, minutesFrom, top, undefined),
			];
			assert.deepStrictEqual(await read(top - 8 * HOUR), expected);
			assert.deepStrictEqual(await read(top - 2 * HOUR), expected.slice(-120));
		});

		it('reads the time before a changed aggregatePeriod from tier 2, while tier 1 is empty and as it fills', async () => {
			const cycleAt = (key, period) =>
				store.writeCycle({ min: key, rows: [{ row: { metric, path: 'p', count: 1, total: 1, period } }] });
			const begin = top - 2 * HOUR;
			store = new HistoryStore(directory, tiersFrom(undefined, { periodMs: MINUTE, finestMs: MINUTE }));
			for (let key = begin; key <= begin + HOUR; key += MINUTE) await cycleAt(key, MINUTE);
			await store.maintain(0);
			assert.strictEqual(await store.rollup(0), 6);
			await store.close();

			store = new HistoryStore(directory, tiersFrom(undefined, { periodMs: MINUTE / 2, finestMs: MINUTE / 2 }));
			const before = every(10 * MINUTE, begin, begin + HOUR, 10);
			assert.deepStrictEqual(await read(begin), before);
			const changed = begin + HOUR + 10 * MINUTE;
			for (let key = changed; key < changed + 10 * MINUTE; key += MINUTE / 2) await cycleAt(key, MINUTE / 2);
			assert.deepStrictEqual(await read(begin), [
				...before,
				...every(MINUTE / 2, changed, changed + 10 * MINUTE, undefined),
			]);
		});

		it('fills buckets from a coarser tier for the time the tier whose length divides bucket_ms does not hold', async () => {
			store = new HistoryStore(
				directory,
				tiersFrom([{ retention: '48h' }, { period: 600, retention: '400d' }, { period: 3600, retention: '365d' }])
			);
			store.firstKey = top - 390 * DAY;
			const counted = (found) => found.reduce((sum, [, periods]) => sum + periods, 0);
			await fill(2, top - 3 * HOUR, top, 10);
			await fill(3, top - 9 * HOUR, top, 60);
			// 90 minutes: tier 2 divides it and tier 3 does not
			const uneven = 90 * MINUTE;
			assert.strictEqual(counted(await read(top - 6 * HOUR, { bucketMs: uneven })), 360);
			// an hour: both do, and only tier 2's retention reaches back to the start
			assert.deepStrictEqual(await read(top - 380 * DAY, { bucketMs: HOUR }), every(HOUR, top - 9 * HOUR, top, 60));
		});

		it('hands over at an edge of the buckets that answer the older time, so none is counted twice or left out', async () => {
			store = new HistoryStore(directory, tiersFrom([{ retention: '7d' }, { period: 600, retention: '30d' }]));
			store.firstKey = top - 40 * DAY;
			const kept = top - 2 * HOUR + 25 * MINUTE;
			await fill(1, kept, top, 1);
			await fill(2, kept - 5 * MINUTE, top, 10);
			await fill(3, top - 5 * HOUR, top, 60);
			const expected = [...every(HOUR, top - 4 * HOUR, top - HOUR, 60), ...every(MINUTE, top - HOUR, top, undefined)];
			assert.deepStrictEqual(await read(top - 4 * HOUR), expected);
			assert.deepStrictEqual(await read(top - 4 * HOUR, { endTime: top - HOUR }), expected.slice(0, 3));
			// tier 3 has no bucket that starts between here and tier 2's first, so tier 1 answers from where it is whole
			const inside = top - 2 * HOUR + 15 * MINUTE;
			assert.deepStrictEqual(await read(inside), [
				[inside + 5 * MINUTE, 10],
				...every(MINUTE, inside + 15 * MINUTE, top, undefined),
			]);
		});

		for (const [periodSeconds, bucketSeconds] of [
			[60, 45],
			[700, 600],
			[1200, 600],
		])
			it(`reads each ${periodSeconds}-second period once across the handover to a ${bucketSeconds}-second tier 2`, async () => {
				const [period, bucket] = [periodSeconds * 1000, bucketSeconds * 1000];
				const tiers = tiersFrom([{ retention: '7d' }, { period: bucketSeconds, retention: '30d' }], {
					periodMs: period,
					finestMs: period,
				});
				const keys = Array.from({ length: 12 }, (_, i) => (Math.floor(top / period) - 12 + i) * period);
				const startTime = Math.floor(keys[0] / bucket) * bucket;
				// no bucket is as long as a period, so each holds one
				const buckets = keys.map((key) => Math.floor(key / bucket) * bucket);
				for (let dropped = 1; dropped <= 6; dropped++) {
					store = new HistoryStore(path.join(directory, String(dropped)), tiers);
					store.firstKey = top - 40 * DAY;
					const state = stateFromRow({ metric, path: 'p', count: 1, period });
					const entry = new Map([[metric, [{ labels: { metric, path: 'p' }, state }]]]);
					for (const key of buckets) await store.writeFolded(1, key, entry);
					for (const key of keys.slice(dropped)) await store.writeFolded(0, key, entry);
					for (const conditions of [[], [{ attribute: 'count', comparator: 'greater_than', value: 0 }]]) {
						const ids = (await read(startTime, { conditions })).map(([id]) => id);
						assert.strictEqual(ids.length, 12, `${dropped} dropped: ${ids.map((id) => (id - startTime) / 1000)}`);
					}
					await store.close();
				}
			});

		it('reads tier 1 alone when it lacks no period of the window, though a tier-2 bucket starts before its first', async () => {
			const period = 90000;
			store = new HistoryStore(directory, tiersFrom([{ retention: '7d' }], { periodMs: period, finestMs: period }));
			store.firstKey = top - 40 * DAY;
			const startTime = top - 2 * HOUR + 10 * MINUTE;
			const first = Math.ceil(startTime / period) * period;
			assert.ok(first > startTime);
			const entry = (rows) => {
				const state = stateFromRow({ metric, path: 'p', count: 1, period });
				state.rows = rows;
				return new Map([[metric, [{ labels: { metric, path: 'p' }, state }]]]);
			};
			for (let key = first; key < top; key += period) await store.writeFolded(0, key, entry(1));
			for (let key = startTime; key < top; key += 10 * MINUTE) await store.writeFolded(1, key, entry(7));
			const found = await read(startTime);
			assert.strictEqual(found.length, Math.ceil((top - first) / period));
			assert.ok(found.every(([, bucketRows]) => bucketRows === undefined));
		});

		it('asks no coarser tier whose entries all lie outside the missing time', async () => {
			store = new HistoryStore(directory, tiersFrom([{ retention: '7d' }, { period: 600, retention: '30d' }]));
			store.firstKey = top - 40 * DAY;
			const kept = top - 2 * HOUR + 35 * MINUTE;
			await fill(1, kept, top, 1);
			await fill(2, kept - 5 * MINUTE, top, 10);
			await fill(3, top - 5 * HOUR, top - 3 * HOUR, 60);
			assert.deepStrictEqual(await read(top - 2 * HOUR), [
				[kept - 5 * MINUTE, 10],
				...every(MINUTE, kept + 5 * MINUTE, top, undefined),
			]);
		});

		it('keeps what finer tiers hold of the time a tier whose period changed does not', async () => {
			store = new HistoryStore(directory, tiersFrom([{ retention: '48h' }, { period: 300, retention: '30d' }]));
			store.firstKey = top - 40 * DAY;
			await fill(1, top - 3 * HOUR, top, 1);
			await fill(2, top - HOUR, top, 5);
			await fill(3, top - 72 * HOUR, top, 60);
			assert.deepStrictEqual(await read(top - 72 * HOUR), [
				...every(HOUR, top - 72 * HOUR, top - 3 * HOUR, 60),
				...every(MINUTE, top - 3 * HOUR, top - HOUR, undefined),
				...every(5 * MINUTE, top - HOUR, top, 5),
			]);
		});

		it('reads a store whose tiers hold their retention from the one tier each start_time names', async () => {
			store = new HistoryStore(directory, [
				{ name: 'finest', period: 500, retention: 30000, finest: true },
				{ name: 'tier-1', period: 1000, retention: 130000 },
				{ name: 'tier-2', period: 10000, retention: 600000 },
				{ name: 'tier-3', period: MINUTE, retention: HOUR },
			]);
			top = Math.floor(Date.now() / MINUTE) * MINUTE;
			store.firstKey = top - 2 * HOUR;
			await fill(1, top - 150000, top, 1);
			await fill(2, top - 700000, top, 10);
			await fill(3, top - 70 * MINUTE, top, 60);
			const [short, middle] = [top - 40000, top - 300000];
			const tens = every(10000, middle, top, 10);
			assert.deepStrictEqual(await read(short), every(1000, short, top, undefined));
			assert.deepStrictEqual(await read(middle), tens);
			assert.deepStrictEqual(await read(top - 30 * MINUTE), every(MINUTE, top - 30 * MINUTE, top, 60));
			assert.deepStrictEqual(await read(undefined), every(MINUTE, top - 70 * MINUTE, top, 60));
			assert.deepStrictEqual(await read(middle, { bucketMs: 20000 }), every(20000, middle, top, 20));
			assert.deepStrictEqual(
				await read(top - 30 * MINUTE, { bucketMs: MINUTE }),
				every(MINUTE, top - 30 * MINUTE, top, 60)
			);
		});
	});

	it('opens nothing for writing at shutdown on a node that only reads its history', async () => {
		const store = getHistoryStore();
		await store.writeCycle({ min: Date.now(), rows: [{ row: { metric: 'history-reader', path: 'p', count: 1 } }] });
		let touched = 0;
		store.assertWritable = store.flushForExit = async () => touched++;
		__setReadOnlyModeForTest(true);
		try {
			await drainHistoryForExit([]);
		} finally {
			__setReadOnlyModeForTest(undefined);
		}
		assert.strictEqual(touched, 0);
		assert.ok(store.closing);
	});

	it('answers get_attributes, label conditions, the log filter and coalesce_time from the store as the table does', async () => {
		const metric = 'history-options';
		const base = Math.floor(Date.now() / 1000) * 1000 - 20000;
		// one row a cycle: a cycle's table rows have ids of their own, where its store rows share the entry's key
		for (let i = 0; i < 4; i++) {
			await cycle(base + i * 1000, [
				{ metric, path: 'a', method: 'GET', log: 'x', count: i + 1, mean: 2, period: 1000, time: i },
			]);
			await cycle(base + i * 1000 + 500, [
				{ metric, path: 'b', method: 'PUT', log: 'y', count: i + 10, mean: 3, period: 1000, time: i },
			]);
		}
		assert.strictEqual(getHistoryStore().firstKey, base);
		const requests = [
			{ getAttributes: ['count', 'path'] },
			{ additionalConditions: [{ attribute: 'path', comparator: 'equals', value: 'b' }] },
			{ additionalConditions: [{ attribute: 'method', comparator: 'equals', value: 'GET' }] },
			{ log: 'y' },
			{ coalesceTime: true },
		];
		for (const request of requests) {
			const read = async () =>
				(await collect(get(metric, { startTime: base - 1, endTime: base + 4000, ...request }))).map(withoutSource);
			const fromHistory = await read();
			setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, false);
			let fromTable;
			try {
				fromTable = await read();
			} finally {
				setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, true);
			}
			assert.ok(fromHistory.length > 0, JSON.stringify(request));
			assert.deepStrictEqual(fromHistory, fromTable, JSON.stringify(request));
		}
		const selected = await collect(
			get(metric, { startTime: base - 1, endTime: base + 4000, getAttributes: ['count'] })
		);
		assert.deepStrictEqual(Object.keys(selected[0]).sort(), ['count', 'id']);
		const coalesced = await collect(get(metric, { startTime: base - 1, endTime: base + 4000, coalesceTime: true }));
		// the aggregate period of this file is an hour, so every row takes the first row's time
		assert.deepStrictEqual(new Set(coalesced.map((row) => row.id)), new Set([base]));
	});

	it('lists custom metrics from the store alone when the window starts after the cutover', async () => {
		const now = Date.now();
		await cycle(now - 30000, [{ metric: 'history-window-custom', path: 'p', count: 1 }]);
		// a row the table holds after the cutover is not the store's, so a window after the cutover does not list it
		await databases.system.hdb_analytics.put([now - 5000, nodeId], { metric: 'history-table-after', count: 1 });
		await cycle(now - 4000, [{ metric: 'history-window-custom', path: 'p', count: 1 }]);
		const recent = await listMetrics(['custom'], 10000);
		assert.ok(recent.includes('history-window-custom'));
		assert.ok(!recent.includes('history-table-after'));
		const wide = await listMetrics(['custom'], 60000);
		assert.ok(!wide.includes('history-table-after'), 'the table answers only before the cutover');
	});

	for (const [what, set, unset, unwritable] of [
		[
			'analytics.aggregatePeriod is 0',
			() => setProperty(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD, 0),
			() => setProperty(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD, 3600),
		],
		// on storage it cannot write to, as a read-only mount is
		[
			'the node is in read-only mode',
			() => __setReadOnlyModeForTest(true),
			() => __setReadOnlyModeForTest(undefined),
			true,
		],
	]) {
		it(`reads a store that holds history while ${what}, and creates none`, async () => {
			const metric = 'history-reads-only';
			const base = Math.floor(Date.now() / 1000) * 1000 - 20000;
			await cycle(base, rows(metric, 'a', 1), { history: false });
			await cycle(base + 1000, rows(metric, 'a', 2), { table: false });
			await closeHistoryStore();
			resetHistoryForTests(TIERS);
			set();
			if (unwritable) fs.chmodSync(historyStorePath(), 0o555);
			try {
				assert.strictEqual(historyConfigured(), false);
				const read = async () =>
					(await collect(get(metric, { startTime: base - 1, endTime: base + 2000 }))).map((row) => [
						row.count,
						row.src,
					]);
				assert.deepStrictEqual(await read(), [
					[1, 'table'],
					[2, 'store'],
				]);
				await closeHistoryStore();
				if (unwritable) fs.chmodSync(historyStorePath(), 0o755);
				fs.rmSync(historyStorePath(), { recursive: true, force: true });
				resetHistoryForTests(TIERS);
				assert.deepStrictEqual(await read(), [[1, 'table']]);
				assert.ok(!fs.existsSync(historyStorePath()), 'a node that writes no history creates no store');
			} finally {
				if (unwritable && fs.existsSync(historyStorePath())) fs.chmodSync(historyStorePath(), 0o755);
				unset();
			}
		});
	}
});
