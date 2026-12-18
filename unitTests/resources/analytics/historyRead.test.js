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
const { stableNodeId } = require('#src/resources/analytics/hostnames');
const { get, getOp, listMetrics, describeMetric } = require('#src/resources/analytics/read');
const {
	getHistoryStore,
	closeHistoryStore,
	historyStorePath,
	resetHistoryForTests,
	HISTORY_DIR,
} = require('#src/resources/analytics/history');
const { chooseTier } = require('#src/resources/analytics/historyRead');
const { MAX_SERIES_PER_ENTRY } = require('#src/resources/analytics/historyStore');
const { RELATIVE_ERROR } = require('#src/resources/analytics/historyHistogram');
const analytics = require('#src/resources/analytics/write');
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
		SETTINGS.forEach((name, i) => setProperty(name, saved[i]));
	});

	/**
	 * One aggregation cycle at `at`: its rows go to hdb_analytics (tagged `table`) and, unless the store write
	 * "failed", to the store (tagged `store`), with the ids the table rows got. Returns the cycle's last id.
	 */
	async function cycle(at, rows, { previous, table = true, history = true } = {}) {
		const ids = rows.map((_, i) => at + i * 0.01);
		if (table)
			await Promise.all(
				rows.map((row, i) => databases.system.hdb_analytics.put([ids[i], nodeId], { ...row, src: 'table' }))
			);
		if (history)
			await getHistoryStore().writeCycle({
				min: ids[0],
				max: ids[ids.length - 1],
				previous,
				rows: rows.map((row) => ({ row: { ...row, src: 'store' }, distribution: row.distribution })),
			});
		return ids[ids.length - 1];
	}

	function rows(metric, path, count) {
		return [{ metric, path, count, mean: count * 2, period: 1000, time: count }];
	}

	it('answers each cycle once: from the store where its chain vouches for it, from the table elsewhere', async () => {
		const metric = 'history-mix';
		const base = Math.floor(Date.now() / 1000) * 1000 - 20000;
		await cycle(base, rows(metric, 'a', 1), { history: false }); // before the store existed
		let previous = await cycle(base + 1000, rows(metric, 'a', 2));
		previous = await cycle(base + 2000, rows(metric, 'a', 3), { previous });
		previous = await cycle(base + 3000, rows(metric, 'a', 4), { previous, history: false }); // its write failed
		previous = await cycle(base + 4000, rows(metric, 'a', 5), { previous });
		const wide = [];
		for (let i = 0; i <= MAX_SERIES_PER_ENTRY; i++) wide.push({ metric, path: 'w' + i, count: 6 });
		previous = await cycle(base + 5000, wide, { previous }); // overflowed into (other)
		previous = await cycle(base + 6000, rows(metric, 'a', 7), { previous });

		const result = await collect(get(metric, { startTime: base - 1, endTime: base + 7000 }));
		const sources = result
			.filter((row) => row.path === 'a' || row.path === 'w0' || row.path === '(other)')
			.map((row) => [row.count, row.src]);
		assert.deepStrictEqual(sources, [
			[1, 'table'],
			[2, 'store'],
			[3, 'store'],
			[4, 'table'],
			[5, 'store'],
			[6, 'table'],
			[7, 'store'],
		]);
		assert.strictEqual(result.filter((row) => row.count === 6).length, MAX_SERIES_PER_ENTRY + 1);
		assert.ok(!result.some((row) => row.path === '(other)'), 'an incomplete block is never served');
		// a store row has today's shape
		const storeRow = result.find((row) => row.src === 'store');
		assert.deepStrictEqual(Object.keys(storeRow).sort(), Object.keys(result[0]).sort());

		// a window that starts inside a cycle's ids reads that cycle's rows in the window from the table
		const clipped = await collect(get(metric, { startTime: base + 2000.005, endTime: base + 4500 }));
		assert.deepStrictEqual(
			clipped.map((row) => [row.count, row.src]),
			[
				[4, 'table'],
				[5, 'store'],
			]
		);
	});

	it('folds a bucket from both sources into one row per series, as bucket_ms does over the table', async () => {
		const metric = 'history-buckets';
		const base = Math.floor(Date.now() / 4000) * 4000 - 16000;
		await cycle(base + 100, rows(metric, 'a', 1), { history: false });
		let previous = await cycle(base + 1100, rows(metric, 'a', 2));
		previous = await cycle(base + 2100, rows(metric, 'a', 3), { previous, history: false });
		previous = await cycle(base + 3100, rows(metric, 'a', 4), { previous });
		previous = await cycle(base + 4100, rows(metric, 'a', 8), { previous });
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
		let previous;
		for (let i = 0; i < 25; i++) {
			const at = base + 100 + i * 250;
			previous = await cycle(
				at,
				[{ metric, path: 'p', count: 2, mean: i, period: 250, time: at, distribution: [{ value: i + 1, count: 2 }] }],
				{ previous }
			);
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

	it('writes tier 1 from the aggregation cycle with the rows it stores in hdb_analytics', async () => {
		const id = getNextMonotonicTime();
		await databases.system.hdb_raw_analytics?.primaryStore.put(id, {
			id,
			time: id,
			period: 300,
			threadId: 1,
			metrics: [
				{
					metric: 'history-e2e',
					path: 'p',
					count: 4,
					mean: 10,
					distribution: [
						{ value: 5, count: 2 },
						{ value: 15, count: 2 },
					],
				},
			],
		});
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
		const tableRows = [];
		for (const { key, value } of databases.system.hdb_analytics.primaryStore.getRange({
			start: entry.min,
			end: Infinity,
		})) {
			if (key[0] > entry.max) break;
			tableRows.push(value);
		}
		assert.ok(
			tableRows.some((row) => row.metric === 'history-e2e'),
			'the table row was minted inside the entry span'
		);
		const [fromHistory] = await collect(get('history-e2e', { startTime: entry.min, endTime: entry.max + 1 }));
		const { id: _tableId, ...tableRow } = tableRows.find((row) => row.metric === 'history-e2e');
		const { id: _id, node: _node, ...historyRow } = fromHistory;
		assert.deepStrictEqual(historyRow, tableRow);
	});

	it('creates no store and reads the table when the setting is off', async () => {
		await closeHistoryStore();
		const container = path.dirname(historyStorePath());
		fs.rmSync(container, { recursive: true, force: true });
		setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, false);
		try {
			resetHistoryForTests(TIERS);
			assert.strictEqual(getHistoryStore(), undefined);
			await analytics.runAggregationCycle(300, 300);
			await collect(get('history-off', { startTime: 0 }));
			assert.ok(!fs.existsSync(historyStorePath()));
			assert.ok(!fs.existsSync(container));
		} finally {
			setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, true);
		}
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
		let previous;
		for (let i = 0; i < 120; i++) previous = await cycle(base + i * 100, many, { previous, table: false });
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
