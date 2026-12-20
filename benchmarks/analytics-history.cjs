'use strict';
/**
 * Analytics history (harper#5438): the tier store against hdb_analytics, on their real code paths. For each scale
 * (series per aggregation period), it writes a year of history into the tier store — 48 h of tier 1 through the
 * aggregation cycle's writer, 30 days of tier 2 and a year of tier 3 as folded entries through the rollup's writer —
 * and a day of rows into hdb_analytics through Table.put, then times get_analytics for one latency metric across all
 * its series over 24 h, 30 d and 1 y. Table disk and the table's 30 d / 1 y reads are extrapolated from the day.
 *
 *   npm run build && npx mocha benchmarks/analytics-history.cjs
 *   ANALYTICS_HISTORY_BENCH_SCALES=76 ANALYTICS_HISTORY_BENCH_TABLE_HOURS=6 npx mocha benchmarks/analytics-history.cjs
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance, PerformanceObserver } = require('node:perf_hooks');
const { ensureSystemTables } = require('../unitTests/testUtils');
const { databases } = require('#src/resources/databases');
const { server } = require('#src/server/Server');
const { stableNodeId } = require('#src/resources/analytics/hostnames');
const { get } = require('#src/resources/analytics/read');
const { HistoryStore, DEFAULT_TIERS } = require('#src/resources/analytics/historyStore');
const { readHistory } = require('#src/resources/analytics/historyRead');
const { stateFromRow, foldState, newState } = require('#src/resources/analytics/historyBlock');
const {
	HistogramSum,
	PERCENTILES,
	PERCENTILE_FRACTIONS,
	binValues,
} = require('#src/resources/analytics/historyHistogram');

const SCALES = (process.env.ANALYTICS_HISTORY_BENCH_SCALES || '76,764').split(',').map(Number);
const TABLE_HOURS = Number(process.env.ANALYTICS_HISTORY_BENCH_TABLE_HOURS || 24);
const ROUNDS = Number(process.env.ANALYTICS_HISTORY_BENCH_ROUNDS || 3);
const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LATENCY_METRIC = 'bench-duration';
const OTHER_METRICS = [
	'bench-db-read',
	'bench-db-write',
	'bench-success',
	'bench-bytes-sent',
	'bench-cache',
	'bench-tx',
];
// six standard deviations of the logarithm span three decades
const LOG_SPREAD = Math.log(1000) / 6;

let seed = 1;
function random() {
	seed = (seed * 16807) % 2147483647;
	return (seed - 1) / 2147483646;
}

/** The series of one aggregation period: about 12% of them latency series, the rest counters spread over metrics. */
function seriesFor(scale) {
	const latency = Math.max(1, Math.round(scale * 0.12));
	const series = [];
	for (let i = 0; i < latency; i++)
		series.push({ metric: LATENCY_METRIC, path: 'route' + i, method: 'GET', type: 'rest' });
	for (let i = 0; series.length < scale; i++)
		series.push({
			metric: OTHER_METRICS[i % OTHER_METRICS.length],
			path: 'route' + Math.floor(i / OTHER_METRICS.length),
		});
	return series;
}

/**
 * One stored row as aggregation() writes it. A latency row summarizes lognormal values spread over about three
 * decades, binned as a worker's report bins them, and comes with the merged histogram the cycle hands the store.
 */
function rowFor(labels, time) {
	const count = 1 + Math.floor(random() * 500);
	if (labels.metric !== LATENCY_METRIC) {
		return {
			row: { ...labels, period: MINUTE, count, mean: random() * 100, total: Math.floor(count * random()), time },
		};
	}
	const scale = 1 + random() * 50;
	const values = new Float32Array(count);
	let total = 0;
	for (let i = 0; i < count; i++) {
		const normal = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
		total += values[i] = scale * Math.exp(LOG_SPREAD * normal);
	}
	const sum = new HistogramSum();
	sum.add(binValues(values, total));
	const histogram = sum.histogram();
	const row = { ...labels, period: MINUTE, count, mean: total / count, time };
	const quantiles = histogram.quantiles(PERCENTILE_FRACTIONS, sum.min, sum.max);
	PERCENTILES.forEach(([name], i) => (row[name] = quantiles[i]));
	return { row, histogram };
}

/** A tier-n series state: the fold of `rows` aggregation periods of that series. */
function foldedState(labels, rows) {
	const state = newState();
	for (let i = 0; i < rows; i++) {
		const { row, histogram } = rowFor(labels, 0);
		foldState(state, stateFromRow(row, histogram));
	}
	return state;
}

function directorySize(directory) {
	let size = 0;
	for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
		const file = path.join(directory, entry.name);
		size += entry.isDirectory() ? directorySize(file) : fs.statSync(file).size;
	}
	return size;
}

async function measure(read) {
	const slices = [];
	let last = performance.now();
	let running = true;
	const tick = () => {
		const now = performance.now();
		slices.push([last, now]);
		last = now;
		if (running) setImmediate(tick);
	};
	const collections = [];
	const observer = new PerformanceObserver((list) => collections.push(...list.getEntries()));
	observer.observe({ entryTypes: ['gc'] });
	setImmediate(tick);
	const start = performance.now();
	let rows = 0;
	let elapsed;
	try {
		for await (const _row of await read()) rows++;
		elapsed = performance.now() - start;
		await new Promise((resolve) => setImmediate(resolve));
		collections.push(...observer.takeRecords());
	} finally {
		running = false;
		observer.disconnect();
	}
	let longest = 0;
	let longestWithoutGc = 0;
	for (const [from, to] of slices) {
		let collecting = 0;
		for (const { startTime, duration } of collections)
			collecting += Math.max(0, Math.min(to, startTime + duration) - Math.max(from, startTime));
		longest = Math.max(longest, to - from);
		longestWithoutGc = Math.max(longestWithoutGc, to - from - collecting);
	}
	return { elapsed, rows, longest, longestWithoutGc };
}

async function best(read) {
	let result;
	for (let round = 0; round < ROUNDS; round++) {
		const run = await measure(read);
		if (!result || run.elapsed < result.elapsed) result = run;
	}
	return result;
}

const mb = (bytes) => Math.round((bytes / 1048576) * 10) / 10;
const ms = (value) => Math.round(value * 10) / 10;

describe('analytics history store against hdb_analytics', function () {
	this.timeout(0);
	const results = [];

	before(async () => {
		await ensureSystemTables();
		server.hostname ||= 'analytics-history-bench';
	});

	after(() => {
		console.log(JSON.stringify(results, null, '\t'));
		for (const result of results) {
			console.log(
				`${result.scale} series/min | disk/year: table ${result.table.diskPerYearMB} MB, store ${result.store.diskMB} MB | ` +
					`24 h: table ${result.table.query24h} ms, store ${result.store.query24h.elapsed} ms | ` +
					`30 d: table ~${result.table.query30d} ms, store ${result.store.query30d.elapsed} ms | ` +
					`1 y: table ~${result.table.query1y} ms, store ${result.store.query1y.elapsed} ms | ` +
					`longest store read slice ${result.store.longestReadSlice} ms (${result.store.longestReadSliceWithoutGc} ms without GC)`
			);
		}
	});

	for (const scale of SCALES) {
		it(`at ${scale} series per aggregation period`, async () => {
			const series = seriesFor(scale);
			const now = Math.floor(Date.now() / HOUR) * HOUR;
			const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harper-history-bench-'));
			let store;
			try {
				store = new HistoryStore(directory, DEFAULT_TIERS);
				const emptyStoreBytes = directorySize(directory);
				// tier 1: one entry per aggregation cycle, through the cycle writer; timed is the entry write alone, not the
				// rows' generation, nor the rollup and flush a running node does after it
				let tier1Writing = 0;
				for (let at = now - 2 * DAY; at < now; at += MINUTE) {
					const rows = series.map((labels) => rowFor(labels, at));
					const writeStart = performance.now();
					await store.writeCycle({ min: at, rows });
					tier1Writing += performance.now() - writeStart;
				}
				const tier1PerCycle = tier1Writing / (2 * 24 * 60);
				await store.db.flush();
				const tier1EntryBytes = (directorySize(directory) - emptyStoreBytes) / (2 * 24 * 60);
				// tiers 2 and 3: folded entries through the rollup's writer
				for (const [tierIndex, span, rowsPerEntry] of [
					[1, 30 * DAY, 10],
					[2, 365 * DAY, 60],
				]) {
					const period = DEFAULT_TIERS[tierIndex].period;
					const templates = series.map((labels) => ({ labels, state: foldedState(labels, rowsPerEntry) }));
					const byMetric = new Map();
					for (const item of templates) {
						if (!byMetric.has(item.labels.metric)) byMetric.set(item.labels.metric, []);
						byMetric.get(item.labels.metric).push(item);
					}
					for (let bucket = now - span; bucket < now; bucket += period)
						await store.writeFolded(tierIndex, bucket, byMetric);
				}
				// a store that has been running for the year, so no part of a window is the table's
				store.firstKey = now - 365 * DAY;
				await store.db.flush();
				const diskBytes = directorySize(directory);
				const options = (startTime) => ({
					startTime,
					endTime: now,
					conditions: [],
					hostname: async () => server.hostname,
					tableRead: async () => [],
				});
				const query24h = await best(() => readHistory(store, LATENCY_METRIC, options(now - DAY)));
				// tier 2 keeps exactly 30 days, so a window reaching back the full 30 would be answered from tier 3
				const query30d = await best(() => readHistory(store, LATENCY_METRIC, options(now - 29 * DAY)));
				const query1y = await best(() => readHistory(store, LATENCY_METRIC, options(now - 364 * DAY)));
				const latency = series.filter((labels) => labels.metric === LATENCY_METRIC).length;
				assert.ok(query24h.rows >= 23 * 60 * latency, `24 h rows ${query24h.rows}`);

				// hdb_analytics: the same rows through Table.put, as storeMetric writes them
				const table = databases.system.hdb_analytics;
				const nodeId = stableNodeId(server.hostname);
				// inside hdb_analytics' one-year retention, or its cleanup deletes the rows mid-run; a day apart per scale
				const tableStart = now - (200 + SCALES.indexOf(scale)) * DAY;
				const sizeBefore = directorySize(path.dirname(table.primaryStore.path));
				let pending = [];
				for (let at = tableStart; at < tableStart + TABLE_HOURS * HOUR; at += MINUTE) {
					series.forEach((labels, i) => {
						const { row } = rowFor(labels, at);
						pending.push(table.put([at + i * 0.001, nodeId], row));
					});
					if (pending.length > 20000) {
						await Promise.all(pending);
						pending = [];
					}
				}
				await Promise.all(pending);
				await table.primaryStore.flush?.();
				const tableBytes = directorySize(path.dirname(table.primaryStore.path)) - sizeBefore;
				const tableRead = await best(() =>
					get(LATENCY_METRIC, { startTime: tableStart, endTime: tableStart + TABLE_HOURS * HOUR })
				);
				const per24h = (tableRead.elapsed * 24) / TABLE_HOURS;
				results.push({
					scale,
					store: {
						diskMB: mb(diskBytes),
						tier1EntryWriteMs: ms(tier1PerCycle),
						tier1EntryBytes: Math.round(tier1EntryBytes),
						query24h: { elapsed: ms(query24h.elapsed), rows: query24h.rows },
						query30d: { elapsed: ms(query30d.elapsed), rows: query30d.rows },
						query1y: { elapsed: ms(query1y.elapsed), rows: query1y.rows },
						longestReadSlice: ms(Math.max(query24h.longest, query30d.longest, query1y.longest)),
						longestReadSliceWithoutGc: ms(
							Math.max(query24h.longestWithoutGc, query30d.longestWithoutGc, query1y.longestWithoutGc)
						),
					},
					table: {
						hoursWritten: TABLE_HOURS,
						diskPerYearMB: mb((tableBytes * 365 * 24) / TABLE_HOURS),
						query24h: ms(per24h),
						query30d: ms(per24h * 30),
						query1y: ms(per24h * 365),
						rowsPer24h: Math.round((tableRead.rows * 24) / TABLE_HOURS),
					},
				});
			} finally {
				await store?.close();
				fs.rmSync(directory, { recursive: true, force: true });
			}
		});
	}
});
