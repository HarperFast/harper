'use strict';
/**
 * harper#5438 measurement: a stored finest analytics tier (resources/analytics/fineTier.ts) against today's period fold,
 * in process, on the real paths (addAnalyticsReport, the aggregation runner, HistoryStore.writeCycle and rollup).
 * Reports are built before any clock starts, since binning is a worker's cost. Four threads report once a second, each
 * report carrying every series. Main-thread time is performance.now() around a synchronous call and the event loop's
 * active time (performance.eventLoopUtilization) around an asynchronous one, so a commit waiting on RocksDB's threads is
 * not main-thread time; it is reported as commitWait. process.threadCpuUsage() moves in steps of about a millisecond
 * here, too coarse for one report.
 *
 * - fast: a synthetic arrival clock, one simulated second per iteration, cadences forced on that clock;
 * - paced: real time, reports on timers and the runner on its own interval, monitorEventLoopDelay at 1 ms;
 * - disk: one real 1 s entry written for an hour and a day of keys, then the hourly purge;
 * - heap: what the waiting windows hold.
 *
 *   npm run build && npx mocha benchmarks/analytics-fine-tier.cjs
 *   FINE_BENCH_ONLY=fast FINE_BENCH_SCALES=76 FINE_BENCH_SECONDS=300 npx mocha benchmarks/analytics-fine-tier.cjs
 * Results are printed as JSON lines prefixed with `RESULT `.
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { monitorEventLoopDelay, PerformanceObserver } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { ensureSystemTables } = require('../unitTests/testUtils');
const { setProperty } = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { server } = require('#src/server/Server');
const analytics = require('#src/resources/analytics/write');
const {
	getHistoryStore,
	closeHistoryStore,
	historyStorePath,
	resetHistoryForTests,
} = require('#src/resources/analytics/history');
const { HistoryStore, DEFAULT_TIERS } = require('#src/resources/analytics/historyStore');
const { configureFineTierForBenchmarks, withFineTier } = require('#src/resources/analytics/fineTier');
const { binValues } = require('#src/resources/analytics/historyHistogram');

const ONLY = new Set((process.env.FINE_BENCH_ONLY || 'fast,paced,disk,heap').split(','));
const SCALES = (process.env.FINE_BENCH_SCALES || '76,764').split(',').map(Number);
const SECONDS = Number(process.env.FINE_BENCH_SECONDS || 1200);
const PACED_SECONDS = Number(process.env.FINE_BENCH_PACED_SECONDS || 150);
const DISK_HOURS = (process.env.FINE_BENCH_DISK_HOURS || '1,24').split(',').map(Number);
// the finest period the disk case writes; its window folds that many seconds of the four threads' reports
const DISK_MS = Number(process.env.FINE_BENCH_DISK_MS || 1000);
const THREADS = 4;
const POOL = 8;
const PERIOD = 60000;
// the first periods define series and structures, which syncs the WAL; steady state is what a node repeats
const WARMUP_SECONDS = 120;
const LOG_SPREAD = Math.log(1000) / 6;
const VALUES = Number(process.env.FINE_BENCH_VALUES || 1000);
const ROUNDS = Number(process.env.FINE_BENCH_ROUNDS || 3);
const HEAVY_VALUES = 100000;

let seed = 1;
function random() {
	seed = (seed * 16807) % 2147483647;
	return (seed - 1) / 2147483646;
}

/** One thread's report of one second: about 12% latency series with bucket counts, the rest counters. */
function reportFor(scale, values, threadId, scratch) {
	const latency = Math.max(1, Math.round(scale * 0.12));
	const metrics = [];
	for (let i = 0; i < scale; i++) {
		if (i >= latency) {
			const count = 1 + Math.floor(random() * 500);
			metrics.push({ metric: `bench-count-${i % 6}`, path: 'route' + Math.floor(i / 6), count, total: count });
			continue;
		}
		const center = 1 + (i % 50);
		let total = 0;
		for (let v = 0; v < values; v++) {
			const normal = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
			total += scratch[v] = center * Math.exp(LOG_SPREAD * normal);
		}
		metrics.push({
			metric: 'bench-duration',
			path: 'route' + i,
			method: 'GET',
			type: 'rest',
			count: values,
			mean: total / values,
			histogram: binValues(scratch.subarray(0, values), total),
		});
	}
	return { threadId, period: 1000, metrics };
}

const pools = new Map();
function reportPool(scale, values) {
	const key = scale + ':' + values;
	if (!pools.has(key)) {
		const scratch = new Float32Array(values);
		const pool = [];
		for (let p = 0; p < POOL; p++) {
			const reports = [];
			for (let t = 1; t <= THREADS; t++) reports.push(reportFor(scale, values, t, scratch));
			pool.push(reports);
		}
		pools.set(key, pool);
	}
	return pools.get(key);
}

function directoryStats(directory) {
	let bytes = 0;
	let files = 0;
	if (!fs.existsSync(directory)) return { bytes, files };
	for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
		const file = path.join(directory, entry.name);
		if (entry.isDirectory()) {
			const inner = directoryStats(file);
			bytes += inner.bytes;
			files += inner.files;
		} else {
			bytes += fs.statSync(file).size;
			files++;
		}
	}
	return { bytes, files };
}

const cpuMs = (since) => {
	const used = process.threadCpuUsage(since);
	return (used.user + used.system) / 1000;
};
const activeMs = (since) => performance.eventLoopUtilization(since).active;
function quantile(sorted, q) {
	if (!sorted.length) return undefined;
	return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}
function summary(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const round = (value) => (value === undefined ? undefined : Math.round(value * 1000) / 1000);
	const mean = sorted.reduce((sum, value) => sum + value, 0) / (sorted.length || 1);
	return {
		n: sorted.length,
		mean: round(mean),
		median: round(quantile(sorted, 0.5)),
		p99: round(quantile(sorted, 0.99)),
		max: round(sorted[sorted.length - 1]),
	};
}
function result(name, value) {
	console.log('RESULT ' + JSON.stringify({ name, ...value }));
}

// what each design writes; names are the PR's
function designs(values) {
	const cases = [
		{ name: 'current', fine: undefined },
		{ name: 'A-1s', fine: { mode: 'base', ms: 1000 } },
		{ name: 'B-1s', fine: { mode: 'side', ms: 1000 } },
	];
	if (values === VALUES) {
		cases.push(
			{ name: 'A-5s', fine: { mode: 'base', ms: 5000 } },
			{ name: 'A-10s', fine: { mode: 'base', ms: 10000 } },
			{ name: 'A-1s-thread', fine: { mode: 'base', ms: 1000, threadLabel: true, maxSeriesPerEntry: 1e6 } },
			{ name: 'A-1s-flush', fine: { mode: 'base', ms: 1000, flushEach: true } }
		);
	}
	const only = process.env.FINE_BENCH_DESIGNS?.split(',');
	return only ? cases.filter((c) => only.includes(c.name)) : cases;
}

// each case its own directory: a store deleted and reopened at one path in one process is not what a node does
let storeCount = 0;
let storeRoot;
async function freshStore(fine) {
	await closeHistoryStore();
	if (storeRoot) fs.rmSync(storeRoot, { recursive: true, force: true });
	resetHistoryForTests();
	storeRoot = path.join(path.dirname(historyStorePath()), 'bench-' + process.pid + '-' + ++storeCount);
	configureFineTierForBenchmarks(fine);
	resetHistoryForTests(undefined, path.join(storeRoot, 'history'));
	analytics.resetFineTierForBenchmarks(PERIOD);
}

describe('stored finest analytics tier (harper#5438)', function () {
	this.timeout(0);

	before(async () => {
		await ensureSystemTables();
		server.hostname ||= 'analytics-fine-tier-bench';
		setProperty(CONFIG_PARAMS.ANALYTICS_REPLICATE, false);
		setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, true);
		// the first report starts the real scheduler; with aggregation off then, it never sets an interval
		setProperty(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD, 0);
		analytics.addAnalyticsReport({ threadId: 99, metrics: [] });
		setProperty(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD, PERIOD / 1000);
	});

	after(async () => {
		analytics.onFineTierTiming(undefined);
		configureFineTierForBenchmarks(undefined);
		await closeHistoryStore();
	});

	// round 0 warms the JIT on every path and is reported but not counted; each later round rotates the order
	if (ONLY.has('fast'))
		for (let round = 0; round <= ROUNDS; round++)
			for (const [scale, values, design] of rotate(fastCases(), round))
				it(`fast round ${round}: ${design.name}, ${scale} series, ${values} values/s`, async () => {
					const pool = reportPool(scale, values);
					await freshStore(design.fine);
					const fineMs = design.fine?.ms;
					const writes = [];
					analytics.onFineTierTiming((timing) => writes.push({ ...timing, second }));
					const seconds = [];
					let second = 0;
					const start = Date.now() - (SECONDS + 10) * 1000;
					let maxReportFold = 0;
					for (second = 0; second < SECONDS; second++) {
						const at = start + second * 1000;
						const reports = pool[second % POOL];
						let fold = 0;
						for (let t = 0; t < THREADS; t++) {
							const began = performance.now();
							analytics.addAnalyticsReport(reports[t], at + 50 + t * 230);
							const used = performance.now() - began;
							fold += used;
							if (second >= WARMUP_SECONDS && used > maxReportFold) maxReportFold = used;
						}
						const periodEnd = (second + 1) % (PERIOD / 1000) === 0;
						const fineTick = fineMs && (second + 1) % (fineMs / 1000) === 0;
						let tick = 0;
						if (periodEnd || fineTick) {
							const busy = performance.eventLoopUtilization();
							await analytics.runAggregationCycle(1000, PERIOD, {
								fine: Boolean(fineTick),
								period: periodEnd,
								key: at + 999,
							});
							tick = activeMs(busy);
						}
						seconds.push({ fold, tick, total: fold + tick, periodEnd });
					}
					analytics.onFineTierTiming(undefined);
					const store = getHistoryStore();
					const steady = seconds.slice(WARMUP_SECONDS);
					const steadyWrites = writes.filter((write) => write.second >= WARMUP_SECONDS);
					const fineWrites = steadyWrites.filter(
						(write) => (write.kind === 'fine' || write.kind === 'side') && !write.gauges
					);
					const periodWrites = steadyWrites.filter((write) => write.gauges);
					const tierCounts = store.tiers.map((tier, index) => {
						let entries = 0;
						for (const _entry of store.entries(index, 0, 'bench-duration', false)) entries++;
						return { tier: tier.name, entries };
					});
					const periods = steady.length / (PERIOD / 1000);
					const perPeriod = (list, field) => list.reduce((sum, item) => sum + (item[field] ?? 0), 0) / periods;
					result('fast', {
						round,
						design: design.name,
						scale,
						values,
						seconds: SECONDS,
						steadySeconds: steady.length,
						mainMsPerSecond: summary(steady.map((s) => s.total)),
						foldMsPerSecond: summary(steady.map((s) => s.fold)),
						periodEndSecondMs: summary(steady.filter((s) => s.periodEnd).map((s) => s.total)),
						otherSecondMs: summary(steady.filter((s) => !s.periodEnd).map((s) => s.total)),
						maxReportFoldMs: Math.round(maxReportFold * 1000) / 1000,
						fineEntry: fineWrites.length
							? {
									count: fineWrites.length,
									bytes: summary(fineWrites.map((w) => w.bytes)),
									encodeMs: summary(fineWrites.map((w) => w.encode)),
									appendMs: summary(fineWrites.map((w) => w.append)),
									commitWaitMs: summary(fineWrites.map((w) => w.commitWait)),
									maintainMs: summary(fineWrites.filter((w) => w.maintain !== undefined).map((w) => w.maintain)),
								}
							: undefined,
						periodTick: {
							count: periodWrites.length,
							bytes: summary(periodWrites.map((w) => w.bytes)),
							encodeMs: summary(periodWrites.map((w) => w.encode)),
							rollupCpuMsByTier: [0, 1, 2].map((tier) => summary(periodWrites.map((w) => w.rollup?.[tier] ?? 0))),
							maintainMs: summary(periodWrites.map((w) => w.maintain ?? 0)),
						},
						perPeriodMs: {
							main: steady.reduce((sum, s) => sum + s.total, 0) / periods,
							fold: steady.reduce((sum, s) => sum + s.fold, 0) / periods,
							encode: perPeriod(steadyWrites, 'encode'),
							append: perPeriod(steadyWrites, 'append'),
							rollupFine:
								design.fine?.mode === 'base'
									? periodWrites.reduce((sum, w) => sum + (w.rollup?.[0] ?? 0), 0) / periods
									: 0,
						},
						tiers: tierCounts,
						storeBytes: directoryStats(historyStorePath()).bytes,
					});
				});

	if (ONLY.has('paced'))
		for (const [scale, values, design] of pacedCases())
			it(`paced: ${design.name}, ${scale} series, ${values} values/s`, async () => {
				const pool = reportPool(scale, values);
				await freshStore(design.fine);
				try {
					if (design.control) {
						setProperty(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD, 1);
						setProperty(CONFIG_PARAMS.ANALYTICS_HISTORYTIERS, [
							{ retention: '1h' },
							{ period: 60, retention: '48h' },
							{ period: 600, retention: '30d' },
						]);
						analytics.resetFineTierForBenchmarks(1000);
					}
					const period = design.control ? 1000 : PERIOD;
					const tickEvery = Math.min(period, design.fine?.ms ?? Infinity) / 2;
					const gcPauses = [];
					const observer = new PerformanceObserver((list) => {
						for (const entry of list.getEntries()) gcPauses.push([entry.startTime, entry.startTime + entry.duration]);
					});
					observer.observe({ entryTypes: ['gc'] });
					const histogram = monitorEventLoopDelay({ resolution: 1 });
					const timers = [];
					let reportIndex = 0;
					for (let t = 0; t < THREADS; t++) {
						const timer = setTimeout(() => {
							const repeat = setInterval(() => {
								analytics.addAnalyticsReport(pool[Math.floor(reportIndex++ / THREADS) % POOL][t]);
							}, 1000);
							timers.push(repeat);
						}, t * 250);
						timers.push(timer);
					}
					const runner = setInterval(() => {
						analytics.runAggregationCycle(1000, period).catch((error) => console.error(error));
					}, tickEvery);
					timers.push(runner);
					// one round of reports and a cycle open the store and define every series; each design pays that first
					for (let t = 0; t < THREADS; t++) analytics.addAnalyticsReport(pool[0][t]);
					await analytics.runAggregationCycle(1000, period, { fine: true, period: true });
					const perSecond = [];
					let cpu = process.threadCpuUsage();
					let elu = performance.eventLoopUtilization();
					let gcBefore = 0;
					for (let s = 0; s < PACED_SECONDS; s++) {
						await delay(1000);
						const used = cpuMs(cpu);
						cpu = process.threadCpuUsage();
						const now = performance.eventLoopUtilization();
						const busy = performance.eventLoopUtilization(now, elu);
						elu = now;
						const gcTotal = gcPauses.reduce((sum, [a, b]) => sum + (b - a), 0);
						perSecond.push({ cpu: used, active: busy.active, gc: gcTotal - gcBefore });
						gcBefore = gcTotal;
						if (s === 9) histogram.enable();
					}
					for (const timer of timers) clearInterval(timer);
					histogram.disable();
					observer.disconnect();
					await analytics.aggregationSettled();
					const steady = perSecond.slice(10);
					const steadyGc = gcPauses.filter(([a]) => a > performance.now() - (PACED_SECONDS - 10) * 1000 - 400);
					result('paced', {
						design: design.name,
						scale,
						values,
						seconds: PACED_SECONDS,
						mainCpuMsPerSecond: summary(steady.map((s) => s.cpu)),
						eluActiveMsPerSecond: summary(steady.map((s) => s.active)),
						gcMsPerSecond: summary(steady.map((s) => s.gc)),
						maxGcPauseMs: Math.round(Math.max(0, ...steadyGc.map(([a, b]) => b - a)) * 100) / 100,
						eventLoopDelayMs: {
							p50: histogram.percentile(50) / 1e6,
							p99: histogram.percentile(99) / 1e6,
							max: histogram.max / 1e6,
						},
						storeBytes: directoryStats(historyStorePath()).bytes,
					});
				} finally {
					if (design.control) {
						setProperty(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD, PERIOD / 1000);
						setProperty(CONFIG_PARAMS.ANALYTICS_HISTORYTIERS, undefined);
					}
				}
			});

	if (ONLY.has('disk'))
		for (const scale of SCALES)
			for (const threadLabel of DISK_MS === 1000 ? [false, true] : [false])
				it(`disk: ${DISK_MS / 1000} s entries for ${DISK_HOURS.join(', ')} h, ${scale} series${threadLabel ? ', thread label' : ''}`, async () => {
					configureFineTierForBenchmarks({ mode: 'base', ms: DISK_MS, threadLabel, maxSeriesPerEntry: 1e6 });
					const pool = reportPool(scale, VALUES);
					const aggregate = new analytics.PeriodAggregate(DISK_MS, threadLabel);
					for (let second = 0; second < DISK_MS / 1000; second++)
						for (const report of pool[second % POOL]) aggregate.add(report);
					const histograms = aggregate.finish();
					const rows = [];
					for (const [key, row] of aggregate.actions) rows.push({ row: { ...row }, histogram: histograms.get(key) });
					const directory = path.join(path.dirname(historyStorePath()), 'disk-bench');
					fs.rmSync(directory, { recursive: true, force: true });
					const { tiers } = withFineTier(DEFAULT_TIERS, PERIOD);
					const store = new HistoryStore(directory, tiers, 0);
					const logDirectory = path.join(directory, 'transaction_logs', tiers[0].name);
					// a thread-labelled entry is several times the work; an hour is enough for its size
					const hours = threadLabel ? [DISK_HOURS[0]] : DISK_HOURS;
					const entriesPerHour = 3600000 / DISK_MS;
					const seconds = Math.max(...hours) * entriesPerHour;
					const start = Date.now() - seconds * DISK_MS - 60000;
					const marks = [];
					let bytes = 0;
					let encode = 0;
					let cpuTotal = 0;
					for (let s = 0; s < seconds; s++) {
						const timing = { encode: 0, append: 0, commitWait: 0, bytes: 0 };
						const busy = performance.eventLoopUtilization();
						await store.writeCycle({ rows, min: start + s * DISK_MS, timing }, 0);
						cpuTotal += activeMs(busy);
						bytes += timing.bytes;
						encode += timing.encode;
						if (hours.includes((s + 1) / entriesPerHour)) {
							await store.db.flush();
							marks.push({ hours: (s + 1) / entriesPerHour, at: Date.now(), ...directoryStats(logDirectory) });
						}
					}
					// the hourly purge deletes what is older than the retention: here, the first hour's files
					const firstHour = marks[0];
					await delay(1100);
					let purgeStarted = performance.now();
					const purgedHour = store.db.purgeLogs({ name: tiers[0].name, before: firstHour.at + 1 });
					const purgeHourMs = performance.now() - purgeStarted;
					const afterHour = directoryStats(logDirectory);
					purgeStarted = performance.now();
					const purgedRest = store.db.purgeLogs({ name: tiers[0].name, before: Date.now() + 1 });
					const purgeRestMs = performance.now() - purgeStarted;
					store.close();
					fs.rmSync(directory, { recursive: true, force: true });
					result('disk', {
						scale,
						finestMs: DISK_MS,
						threadLabel,
						seriesPerEntry: rows.length,
						bytesPerEntryEncoded: Math.round(bytes / seconds),
						encodeMsPerEntry: Math.round((encode / seconds) * 1000) / 1000,
						mainCpuMsPerEntry: Math.round((cpuTotal / seconds) * 1000) / 1000,
						marks: marks.map(({ hours, bytes: onDisk, files }) => ({
							hours,
							megabytes: Math.round((onDisk / 1048576) * 10) / 10,
							files,
							bytesPerEntryOnDisk: Math.round(onDisk / (hours * entriesPerHour)),
						})),
						purgeFirstHour: {
							ms: Math.round(purgeHourMs * 100) / 100,
							files: purgedHour.length,
							filesLeft: afterHour.files,
						},
						purgeRest: { ms: Math.round(purgeRestMs * 100) / 100, files: purgedRest.length },
					});
				});

	if (ONLY.has('heap'))
		for (const scale of SCALES)
			for (const [name, fine, seconds] of [
				['current, one period', undefined, 59],
				['A-1s, one window', { mode: 'base', ms: 1000 }, 1],
				['A-10s, one window', { mode: 'base', ms: 10000 }, 10],
				['current, aggregation stalled 15 periods', undefined, 15 * 60],
			])
				it(`heap: ${name}, ${scale} series`, async () => {
					const pool = reportPool(scale, VALUES);
					await freshStore(fine);
					global.gc();
					global.gc();
					const before = process.memoryUsage().heapUsed;
					const start = Date.now() - seconds * 1000 - 10000;
					for (let s = 0; s < seconds; s++)
						for (let t = 0; t < THREADS; t++)
							analytics.addAnalyticsReport(pool[s % POOL][t], start + s * 1000 + 50 + t * 230);
					global.gc();
					global.gc();
					const held = process.memoryUsage().heapUsed - before;
					const waiting = analytics.waitingAnalytics();
					result('heap', { scale, case: name, seconds, kilobytes: Math.round(held / 1024), ...waiting });
					// empty what waits, so the next case starts from nothing
					await analytics.runAggregationCycle(1000, PERIOD, { fine: true, period: true });
					analytics.resetFineTierForBenchmarks(PERIOD);
					assert.ok(true);
				});
});

function fastCases() {
	const cases = [];
	for (const scale of SCALES)
		for (const values of [VALUES, HEAVY_VALUES])
			for (const design of designs(values)) cases.push([scale, values, design]);
	return cases;
}

function rotate(list, by) {
	const shift = by % list.length;
	return [...list.slice(shift), ...list.slice(0, shift)];
}

function pacedCases() {
	const cases = [];
	const list = process.env.FINE_BENCH_PACED || '76:1000,764:1000,764:100000';
	for (const spec of list.split(',')) {
		const [scale, values] = spec.split(':').map(Number);
		cases.push([scale, values, { name: 'current' }]);
		cases.push([scale, values, { name: 'A-1s', fine: { mode: 'base', ms: 1000 } }]);
		if (scale === 764 && values === VALUES) {
			cases.push([scale, values, { name: 'B-1s', fine: { mode: 'side', ms: 1000 } }]);
			cases.push([scale, values, { name: 'control-aggregatePeriod-1', control: true }]);
		}
	}
	return cases;
}
