'use strict';

require('../../testUtils');
const assert = require('node:assert');
const { setTimeout: delay } = require('node:timers/promises');
const { setupTestDBPath } = require('../../testUtils');
const { waitFor } = require('../../waitFor.js');
const { get: envGet, setProperty } = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { databases } = require('#src/resources/databases');
const { getNextMonotonicTime } = require('#src/utility/lmdb/commonUtility');
const { server } = require('#src/server/Server');
const analytics = require('#src/resources/analytics/write');
const { HistogramSum, PERCENTILES, binValues } = require('#src/resources/analytics/historyHistogram');
const { samples, nearestRank, exactShape, shapeOf, SHAPES } = require('./histogramSamples.cjs');
const { storedReportsTable, watchStore } = require('./storedReports.cjs');

const PERIOD = 300;

function runCycle() {
	return analytics.runAggregationCycle(PERIOD, PERIOD);
}

// Until every window open now is over.
function nextPeriod() {
	return delay(PERIOD + 50);
}

// A time in a clock window `periods` periods back, with no report yet: what is seeded from it is in windows already
// over, so the next cycle takes it, and a seed of a few milliseconds stays in one window.
function pastWindow(periods = 8) {
	return (Math.floor(getNextMonotonicTime() / PERIOD) - periods) * PERIOD + 1;
}

function rawReport(id, path) {
	return {
		id,
		time: id,
		period: PERIOD,
		threadId: 1,
		metrics: [{ metric: 'db-write', path, count: 1, mean: 10 }],
	};
}

// A sampled series as a thread reports it: `values` is what the thread recorded in the period.
function sampledEntry(fields, values) {
	const total = values.reduce((sum, value) => sum + value, 0);
	return {
		...fields,
		mean: total / values.length,
		count: values.length,
		histogram: binValues(Float32Array.from(values), total),
	};
}

// Each report arrives at the time in its `id`, as a thread's report arrives at the main thread's clock.
function seedReports(reports) {
	for (const report of reports) analytics.addAnalyticsReport(report, report.id);
}

// Every report the main thread recorded, in arrival order.
const received = [];

function receivedReport(matches) {
	return received.find((report) => (report.metrics ?? []).some(matches));
}

// What a cycle publishes for each clock period that has reports: the period's reports, in arrival order, folded by one
// `PeriodAggregate` directly, each row stamped with the arrival of the period's last report.
function clockPeriodRows(reports, period) {
	const byPeriod = new Map();
	for (const report of reports) {
		const start = Math.floor(report.id / period) * period;
		if (!byPeriod.has(start)) byPeriod.set(start, []);
		byPeriod.get(start).push(report);
	}
	return [...byPeriod.values()].map((inPeriod) => {
		const aggregate = new analytics.PeriodAggregate(period);
		for (const report of inPeriod) aggregate.add(JSON.parse(JSON.stringify(report)));
		aggregate.finish();
		const rows = [...aggregate.actions.values()];
		for (const row of rows) row.time = inPeriod[inPeriod.length - 1].id;
		return rows;
	});
}

function stable(rows) {
	return JSON.parse(JSON.stringify(rows)).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
}

function aggregatedWritePaths() {
	const paths = [];
	for (const { value } of databases.system.hdb_analytics.primaryStore.getRange({ start: false, end: Infinity })) {
		if (value?.metric === 'db-write' && value.path?.startsWith('AggWindow')) paths.push(value.path);
	}
	return paths.sort();
}

// `storeMetric` does not await its `put`, so a rollup is readable some time after the cycle that
// wrote it resolves — immediately under RocksDB, only once the commit lands under LMDB.
function aggregatedWritePath(path, message = `${path} was aggregated`) {
	return waitFor(() => aggregatedWritePaths().includes(path), { timeout: 10000, message });
}

// One raw report per thread sample. The probe's `maxCount` and `maximum` carry `maxDepth`'s values,
// so the probe's two measures show the prefix rule and the mean rule on identical inputs.
function gaugeReport(id, threadId, depth, maxDepth) {
	const gauge = { threadId, byThread: true, depth, maxDepth };
	return {
		id,
		time: id,
		period: PERIOD,
		threadId,
		metrics: [
			{ metric: 'write-transaction-queue-depth', ...gauge },
			{ metric: 'read-transaction-queue-depth', ...gauge },
			{ metric: 'contract-probe', threadId, byThread: true, maxCount: maxDepth, maximum: maxDepth },
		],
	};
}

function aggregatedMetric(metric, time) {
	for (const { value } of databases.system.hdb_analytics.primaryStore.getRange({ start: false, end: Infinity })) {
		if (value?.metric === metric && value.time === time) return value;
	}
}

function waitForAggregatedMetric(metric, time) {
	return waitFor(() => aggregatedMetric(metric, time), {
		timeout: 10000,
		message: `${metric} at ${time} was aggregated`,
	});
}

// Stop new live reports (an in-flight flush stops at its next yield), then take what had arrived.
async function drainLiveReports() {
	analytics.setAnalyticsEnabled(false);
	// a flush already under way can still deliver a report into a window that is not over yet
	for (let tries = 0; tries < 5 && (tries === 0 || analytics.waitingAnalytics().windows > 0); tries++) {
		await nextPeriod();
		await runCycle();
	}
	assert.strictEqual(analytics.waitingAnalytics().windows, 0, 'every window that waited was taken');
}

function sampleReport(id, threadId, entry) {
	return { id, time: id, period: PERIOD, threadId, metrics: [entry] };
}

function sampledReport(id, threadId, ...entries) {
	return { id, time: id, period: PERIOD, threadId, metrics: entries };
}

function assertNoNaN(row) {
	for (const name in row) assert.ok(!Number.isNaN(row[name]), `${row.metric} ${name} is not NaN`);
}

function aggregatedMetrics(metric, time) {
	const rows = [];
	for (const { value } of databases.system.hdb_analytics.primaryStore.getRange({ start: false, end: Infinity })) {
		if (value?.metric === metric && value.time === time) rows.push(value);
	}
	return rows;
}

function pick(row, fields) {
	return Object.fromEntries(fields.map((field) => [field, row[field]]));
}

function delayReport(id, threadId, sample) {
	return {
		id,
		time: id,
		period: PERIOD,
		threadId,
		metrics: [{ metric: 'event-loop-delay', threadId, perThread: true, ...sample }],
	};
}

function durationReport(id, threadId, path, count, mean) {
	return {
		id,
		time: id,
		period: PERIOD,
		threadId,
		metrics: [
			{ metric: 'db-write', path, count, mean: 10 },
			sampledEntry({ metric: 'duration', path, method: 'GET', type: 'cache-hit' }, new Array(count).fill(mean)),
		],
	};
}

describe('analytics aggregation cycle', () => {
	// Rollups of this path, taken from the cycle itself: no wait on storage can establish that a
	// second one will never arrive, and the listener runs synchronously inside the cycle. Held by
	// identity because `onAnalyticsAggregate` has no unregister — a listener registered twice in one
	// process reports the same rollup twice, a real second cycle reports a second object.
	const concurrentRollups = new Set();
	// Every rollup a cycle published, as the rows it stored.
	const rollups = [];
	let stopReceiving;
	let rejectAggregate = false;

	const savedHistory = envGet(CONFIG_PARAMS.ANALYTICS_HISTORY);

	before(async function () {
		this.timeout(30000);
		setupTestDBPath();
		server.hostname ||= 'aggregation-cycle-test';
		// The first recorded action (here, or in an earlier file) starts the production scheduler, which
		// shares the waiting periods and the single-flight flag with the cycles driven here; it is stopped
		// below, once that action has started it.
		setProperty(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD, 3600);
		// these tests read what a cycle stores from hdb_analytics; historyRead.test.js covers the store
		setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, false);
		analytics.setAnalyticsEnabled(true);
		analytics.onAnalyticsAggregate((actions) => {
			const rows = [...actions];
			rollups.push(rows);
			for (const action of rows) if (action.path === 'AggWindowConcurrent') concurrentRollups.add(action);
		});
		analytics.onAnalyticsAggregate(() => {
			if (!rejectAggregate) return;
			rejectAggregate = false;
			return Promise.reject(new Error('aggregate listener rejection'));
		});
		stopReceiving = analytics.onAnalyticsReport((threadId, metrics, hasThreadExited, report) =>
			received.push({ threadId, metrics, period: report.period })
		);
		analytics.recordAction(1, 'db-write', 'Bootstrap');
		await waitFor(() => receivedReport((entry) => entry.path === 'Bootstrap'), {
			timeout: 10000,
			message: 'the main thread recorded its own report',
		});
		analytics.stopScheduledAggregationForTests();
		// The first cycle sets the period length for the periods that open after it.
		await runCycle();
	});

	after(() => {
		stopReceiving?.();
		analytics.setAnalyticsEnabled(false);
		setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, savedHistory);
	});

	it('keeps the latest exact cumulative sample per worker and logical index without averaging counters', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const first = pastWindow();
		const metric = 'fulltext';
		const entry = (sampledAt, value, extra = {}) => ({
			metric,
			path: 'AggWindowFulltext',
			method: 'reader',
			perThread: true,
			cumulative: true,
			series: 'worker-one-series',
			sampledAt,
			completed: value,
			available: true,
			pending: false,
			error: null,
			...extra,
		});
		seedReports([
			sampleReport(first, 1, entry(10, '9007199254740993')),
			sampleReport(first + 1, 1, entry(20, '9007199254740997', { pending: true, error: 'E_STORAGE' })),
			sampleReport(first + 2, 1, entry(15, '9007199254740995')),
			sampleReport(first + 3, 2, entry(30, '7', { series: 'worker-two-series' })),
		]);
		await nextPeriod();
		await runCycle();
		const fullTextRows = () => aggregatedMetrics(metric, first + 3).filter((row) => row.path === 'AggWindowFulltext');
		await waitFor(async () => {
			await runCycle();
			return fullTextRows().length === 2;
		}, 10000);
		const rows = fullTextRows().sort((a, b) => a.thread - b.thread);
		assert.strictEqual(rows[0].completed, '9007199254740997');
		assert.strictEqual(rows[0].sampledAt, 20);
		assert.strictEqual(rows[0].pending, true);
		assert.strictEqual(rows[0].error, 'E_STORAGE');
		assert.strictEqual(rows[1].completed, '7');
		assert.strictEqual(rows[0].mean, undefined);
		assert.strictEqual(rows[0].ratio, undefined);
		assert.strictEqual(rows[1].error, null);
		const reader = require('#src/resources/analytics/read');
		const description = await reader.describeMetric(metric);
		assert.ok(
			description.attributes.some((attribute) => attribute.name === 'completed' && attribute.type === 'string')
		);
		assert.ok(!description.attributes.some((attribute) => attribute.name === 'error' && attribute.type === 'object'));
		await waitFor(async () => {
			for await (const value of await reader.get(metric, { startTime: first, endTime: Date.now() + 1000 }))
				if (value.completed === '9007199254740997') return true;
			return false;
		}, 10000);
	});

	it('runs a cycle a period after the last one while the wall clock is stepped back', async function () {
		this.timeout(30000);
		await drainLiveReports();
		await runCycle();
		const { now } = Date;
		Date.now = () => now() - 3600000;
		try {
			const published = rollups.length;
			seedReports([rawReport(getNextMonotonicTime(), 'AggWindowStepBack')]);
			await nextPeriod();
			await runCycle();
			assert.ok(
				rollups
					.slice(published)
					.flat()
					.some((row) => row.path === 'AggWindowStepBack'),
				'the cadence guard reads the monotonic clock'
			);
		} finally {
			Date.now = now;
		}
	});

	it('aggregates a report that arrives after a cycle found nothing', async function () {
		this.timeout(30000);
		await runCycle();
		await nextPeriod();
		const published = rollups.length;
		await runCycle();
		assert.strictEqual(rollups.length, published, 'the cycle had no report to roll up');

		seedReports([rawReport(getNextMonotonicTime(), 'AggWindowLate')]);
		await nextPeriod();
		await runCycle();

		await aggregatedWritePath('AggWindowLate', 'the report after the empty cycle is aggregated');
	});

	it('aggregates a backlog of several periods in one cycle, each period in its own rows', async function () {
		this.timeout(30000);
		await drainLiveReports();
		// three windows a period apart, the shape a stalled main thread leaves behind
		const base = pastWindow();
		seedReports([
			rawReport(base, 'AggWindow1'),
			rawReport(base + PERIOD, 'AggWindow2'),
			rawReport(base + 2 * PERIOD, 'AggWindow3'),
		]);
		const from = rollups.length;
		await runCycle();
		for (const path of ['AggWindow1', 'AggWindow2', 'AggWindow3']) await aggregatedWritePath(path);
		const periods = rollups
			.slice(from)
			.map((rows) => rows.map((row) => row.path).filter((path) => path?.startsWith('AggWindow')));
		assert.deepStrictEqual(periods, [['AggWindow1'], ['AggWindow2'], ['AggWindow3']], 'one listener call a period');
	});

	it('refuses a cycle that starts while another is running', async function () {
		this.timeout(30000);
		seedReports([rawReport(getNextMonotonicTime(), 'AggWindowConcurrent')]);
		await nextPeriod();

		concurrentRollups.clear();
		await Promise.all([runCycle(), runCycle()]);

		assert.strictEqual(concurrentRollups.size, 1, 'the window was rolled up once');
		await aggregatedWritePath('AggWindowConcurrent');
		const aggregated = aggregatedWritePaths().filter((path) => path === 'AggWindowConcurrent');
		assert.deepStrictEqual(aggregated, ['AggWindowConcurrent']);
	});

	it('takes the peak of each thread over a period and sums those peaks across threads', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const first = pastWindow();
		const second = first + PERIOD + 1;
		// Thread 0 and sparse thread 7, two samples each, in two periods. Period one's maxDepth is
		// 10 + 8 = 18: the per-thread peaks, not their means (7 + 5.5 = 12.5) or the largest peak (10).
		seedReports([
			gaugeReport(first, 0, 2, 10),
			gaugeReport(first + 1, 0, 4, 4),
			gaugeReport(first + 2, 7, 1, 3),
			gaugeReport(first + 3, 7, 3, 8),
			gaugeReport(second, 0, 0, 0),
			gaugeReport(second + 1, 0, 0, 0),
			gaugeReport(second + 2, 7, 0, 1),
			gaugeReport(second + 3, 7, 1, 1),
		]);
		await nextPeriod();
		await runCycle();
		await runCycle();

		const periods = [
			{ time: first + 3, depth: 5, maxDepth: 18, maximum: 12.5, maxCount: 18 },
			{ time: second + 3, depth: 0.5, maxDepth: 1, maximum: 1, maxCount: 1 },
		];
		for (const period of periods) {
			for (const metric of ['write-transaction-queue-depth', 'read-transaction-queue-depth', 'contract-probe']) {
				await waitForAggregatedMetric(metric, period.time);
			}
			for (const metric of ['write-transaction-queue-depth', 'read-transaction-queue-depth']) {
				const row = aggregatedMetric(metric, period.time);
				assert.strictEqual(row.depth, period.depth, `${metric} depth is the mean of samples per thread, summed`);
				assert.strictEqual(row.maxDepth, period.maxDepth, `${metric} maxDepth is the sum of per-thread peaks`);
				assert.strictEqual(row.period, PERIOD, `${metric} keeps the aggregation window`);
				assert.strictEqual(row.threadId, undefined, `${metric} carries no summed thread id`);
				assert.strictEqual(row.count, 2);
			}
			const probe = aggregatedMetric('contract-probe', period.time);
			assert.strictEqual(probe.maximum, period.maximum);
			assert.strictEqual(probe.maxCount, period.maxCount);
		}
	});

	it('averages a measure over only the samples that carry it, and peaks it from its first sample', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const first = pastWindow();
		const probe = (id, count, measures) => sampleReport(id, 1, { metric: 'sparse-probe', count, ...measures });
		seedReports([
			probe(first, 2, { mean: 0.7, rare: 6 }),
			probe(first + 1, 1, { mean: 0.2, maxLatency: 5, late: 0 }),
			probe(first + 2, 1, { mean: 0.1 }),
			probe(first + 3, 2, { mean: 0.1, maxLatency: 9, late: 9, rare: 12 }),
			probe(first + 4, 1, { mean: 0.1 }),
		]);
		await nextPeriod();
		await runCycle();

		const row = await waitForAggregatedMetric('sparse-probe', first + 4);
		assertNoNaN(row);
		assert.strictEqual(row.count, 7);
		// Summing then dividing would give 0.2857142857142857.
		assert.strictEqual(row.mean, 0.28571428571428575, 'a measure in every sample folds as a running mean, as before');
		assert.strictEqual(row.maxLatency, 9, 'a peak first seen mid-period is the largest of its samples');
		assert.strictEqual(row.late, (9 * 2) / (1 + 2), 'a mean first seen mid-period weighs only its own samples');
		assert.strictEqual(row.rare, (6 * 2 + 12 * 2) / 4, 'samples lacking a measure do not weigh into its mean');
	});

	it('combines a measure absent from the first sample or present on only some threads', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const first = pastWindow();
		const gauge = (id, threadId, measures) =>
			sampleReport(id, threadId, { metric: 'sparse-thread-probe', byThread: true, ...measures });
		seedReports([
			gauge(first, 0, { depth: 2 }),
			gauge(first + 1, 0, { depth: 4, maxDepth: 6, queued: 1 }),
			gauge(first + 2, 7, { depth: 1, maxDepth: 3, queued: 5, stalled: 2, total: 10, ratio: 0.5 }),
			gauge(first + 3, 7, { depth: 3, maxDepth: 8, queued: 7, stalled: 4, total: 10, ratio: 0.5 }),
		]);
		await nextPeriod();
		await runCycle();

		const row = await waitForAggregatedMetric('sparse-thread-probe', first + 3);
		assertNoNaN(row);
		assert.strictEqual(row.count, 2, 'one per thread');
		assert.strictEqual(row.depth, 3 + 2);
		assert.strictEqual(row.maxDepth, 6 + 8, 'per-thread peaks, summed');
		assert.strictEqual(row.queued, 1 + 6, 'per-thread means, summed');
		assert.strictEqual(row.stalled, 3, 'only the thread that carries it contributes');
		assert.strictEqual(row.ratio, 0.5, 'a measure named ratio is summed like any other');
	});

	it('folds a metric that reports its own field named threads', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const first = pastWindow();
		seedReports([
			sampleReport(first, 1, { metric: 'threads-field-probe', count: 1, mean: 2, threads: 4 }),
			sampleReport(first + 1, 1, { metric: 'threads-field-probe', count: 1, mean: 4, threads: 4 }),
		]);
		await nextPeriod();
		await runCycle();

		const row = await waitForAggregatedMetric('threads-field-probe', first + 1);
		assert.strictEqual(row.mean, 3);
		assert.strictEqual(row.count, 2);
	});

	it('stores a per-thread gauge as one row per thread', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const first = pastWindow();
		seedReports([
			delayReport(first, 0, { mean: 1, maxDelay: 4, count: 50 }),
			delayReport(first + 1, 0, { mean: 3, maxDelay: 12, count: 50 }),
			delayReport(first + 2, 7, { mean: 0.5, maxDelay: 2, count: 25 }),
		]);
		await nextPeriod();
		await runCycle();

		const rows = await waitFor(
			() => {
				const found = aggregatedMetrics('event-loop-delay', first + 2);
				return found.length === 2 ? found : undefined;
			},
			{ timeout: 10000, message: 'one event-loop-delay row per thread was aggregated' }
		);
		const byThread = Object.fromEntries(rows.map((row) => [row.thread, row]));
		assert.deepStrictEqual(pick(byThread[0], ['metric', 'thread', 'mean', 'maxDelay', 'count', 'period']), {
			metric: 'event-loop-delay',
			thread: 0,
			mean: 2,
			maxDelay: 12,
			count: 100,
			period: PERIOD,
		});
		assert.deepStrictEqual(pick(byThread[7], ['metric', 'thread', 'mean', 'maxDelay', 'count', 'period']), {
			metric: 'event-loop-delay',
			thread: 7,
			mean: 0.5,
			maxDelay: 2,
			count: 25,
			period: PERIOD,
		});
		assert.strictEqual(byThread[0].threadId, undefined);
		assert.strictEqual(byThread[0].perThread, undefined);
	});

	it('rolls duration up once per thread, across its paths, without changing its aggregate rows', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const first = pastWindow();
		const threadSeven = durationReport(first + 1, 7, 'ThreadPath', 30, 6);
		threadSeven.metrics.push(
			sampledEntry({ metric: 'duration', path: 'OtherPath', method: 'POST' }, new Array(10).fill(2))
		);
		seedReports([
			durationReport(first, 0, 'ThreadPath', 10, 2),
			threadSeven,
			durationReport(first + 2, 0, 'ThreadPath', 10, 4),
		]);
		await nextPeriod();
		await runCycle();

		const aggregate = await waitFor(
			() => aggregatedMetrics('duration', first + 2).find((row) => row.path === 'ThreadPath'),
			{ timeout: 10000, message: 'the duration row was aggregated' }
		);
		assert.strictEqual(aggregate.count, 50);
		assert.strictEqual(aggregate.mean, 4.8);
		assert.strictEqual(typeof aggregate.p95, 'number');
		assert.strictEqual(aggregate.thread, undefined);

		// The cycle writes its rows one by one, so each read waits for the rows it checks.
		const perThread = await waitFor(
			() => {
				const rows = aggregatedMetrics('duration-by-thread', first + 2);
				return rows.length === 2 && rows;
			},
			{ timeout: 10000, message: 'both per-thread rows were aggregated' }
		);
		const byThread = Object.fromEntries(perThread.map((row) => [row.thread, row]));
		const fields = ['metric', 'path', 'method', 'type', 'thread', 'count', 'mean', 'period'];
		assert.deepStrictEqual(pick(byThread[0], fields), {
			metric: 'duration-by-thread',
			path: undefined,
			method: undefined,
			type: undefined,
			thread: 0,
			count: 20,
			mean: 3,
			period: PERIOD,
		});
		assert.deepStrictEqual(pick(byThread[7], fields), {
			metric: 'duration-by-thread',
			path: undefined,
			method: undefined,
			type: undefined,
			thread: 7,
			count: 40,
			mean: 5,
			period: PERIOD,
		});
		assert.strictEqual(byThread[0].p95, undefined);
		const writes = await waitFor(
			() => {
				const rows = aggregatedMetrics('db-write', first + 2).filter((row) => row.path === 'ThreadPath');
				return rows.length > 0 && rows;
			},
			{ timeout: 10000, message: 'the db-write row was aggregated' }
		);
		assert.strictEqual(writes.length, 1, 'a metric outside the per-thread set keeps its single aggregate row');
		assert.strictEqual(writes[0].count, 50);
		assert.strictEqual(writes[0].thread, undefined);
		assert.strictEqual(aggregatedMetrics('db-write-by-thread', first + 2).length, 0);
	});

	it('keeps a per-thread row apart from an ordinary entry whose method spells its old key', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const first = pastWindow();
		seedReports([
			sampledReport(
				first,
				1,
				sampledEntry(
					{ metric: 'duration', path: 'ThreadPath', method: 'GET', type: 'cache-hit' },
					new Array(10).fill(2)
				)
			),
			sampledReport(
				first + 1,
				1,
				sampledEntry(
					{ metric: 'duration', method: 'by-thread-ThreadPath-GET-cache-hit-thread-1' },
					new Array(7).fill(1)
				)
			),
		]);
		await nextPeriod();
		await runCycle();

		const perThread = await waitFor(
			() => aggregatedMetrics('duration-by-thread', first + 1).find((row) => row.thread === 1),
			{ timeout: 10000, message: 'the per-thread row was aggregated' }
		);
		assert.strictEqual(perThread.count, 17);
		assert.strictEqual(perThread.mean, 27 / 17);
		const ordinary = await waitFor(
			() =>
				aggregatedMetrics('duration', first + 1).find(
					(row) => row.method === 'by-thread-ThreadPath-GET-cache-hit-thread-1'
				),
			{ timeout: 10000, message: 'the ordinary duration row was aggregated' }
		);
		assert.strictEqual(ordinary.count, 7);
		assert.strictEqual(ordinary.mean, 1);
	});

	const ROW_FIELDS = ['count', 'id', 'mean', 'metric', 'path', 'period', 'time', ...PERCENTILES.map(([name]) => name)];

	function assertPercentiles(row, values, label) {
		const sorted = values.map(Math.fround).sort((a, b) => a - b);
		for (const [name, fraction] of PERCENTILES) {
			const exact = nearestRank(sorted, fraction);
			assert.ok(Math.abs(row[name] - exact) <= exact * 0.0217, `${label} ${name}: ${row[name]} for ${exact}`);
		}
	}

	for (const shape of SHAPES) {
		it(`reads ${shape} percentiles within 2.17% from one thread's reports and from threads at different rates`, async function () {
			this.timeout(30000);
			await drainLiveReports();
			const metric = `bucket-${shape}`;
			const values = samples(shape, 12000, 3, 25);
			const reports = [];
			let id = pastWindow();
			for (let from = 0; from < values.length; from += 3000)
				reports.push(sampledReport(id++, 1, sampledEntry({ metric, path: 'one' }, values.slice(from, from + 3000))));
			// three threads recording 10, 100 and 1,000 values a report
			for (let from = 0; from < values.length;) {
				for (const [threadId, size] of [
					[2, 10],
					[3, 100],
					[4, 1000],
				]) {
					const part = values.slice(from, from + size);
					if (part.length) reports.push(sampledReport(id++, threadId, sampledEntry({ metric, path: 'several' }, part)));
					from += size;
				}
			}
			seedReports(reports);
			await nextPeriod();
			await runCycle();
			const rows = await waitFor(
				() => {
					const stored = aggregatedMetrics(metric, id - 1);
					return stored.length === 2 && stored;
				},
				{ timeout: 10000, message: 'both series were aggregated' }
			);
			const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
			for (const row of rows) {
				assert.deepStrictEqual(Object.keys(row).sort(), [...ROW_FIELDS].sort(), 'the row has the fields it had');
				assert.strictEqual(row.count, values.length);
				assert.ok(Math.abs(row.mean - mean) <= mean * 1e-9, `mean ${row.mean}`);
				assertPercentiles(row, values, row.path);
			}
		});
	}

	it('reports a recorded series as bucket counts beside the counters, with its exact extremes', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const values = samples('lognormal', 500, 9, 12);
		values.push(0, -3);
		const reported = [];
		const removeListener = analytics.addAnalyticsListener((metrics) => {
			for (const entry of metrics) if (entry.metric === 'bucket-live') reported.push(entry);
		});
		analytics.setAnalyticsEnabled(true);
		for (const value of values) analytics.recordAction(value, 'bucket-live', 'p');
		analytics.recordAction(true, 'bucket-live-counter');
		const raw = await waitFor(() => receivedReport((entry) => entry.metric === 'bucket-live'), {
			timeout: 10000,
			message: 'the report was recorded',
		});
		removeListener();
		analytics.setAnalyticsEnabled(false);
		assert.strictEqual(reported.length, 1);
		assert.ok(raw.metrics.some((entry) => entry.metric === 'bucket-live-counter'));
		const [entry] = raw.metrics.filter((entry) => entry.metric === 'bucket-live');
		assert.deepStrictEqual(Object.keys(entry).sort(), [
			'count',
			'histogram',
			'mean',
			'method',
			'metric',
			'path',
			'type',
		]);
		assert.strictEqual(entry.count, values.length);
		const stored = values.map(Math.fround);
		const total = values.reduce((sum, value) => sum + value, 0);
		assert.strictEqual(entry.histogram.min, -3);
		assert.strictEqual(entry.histogram.max, Math.max(...stored));
		assert.strictEqual(entry.histogram.total, total);
		assert.strictEqual(entry.mean, total / values.length);
		const sum = new HistogramSum();
		assert.ok(sum.add(entry.histogram));
		assert.deepStrictEqual(shapeOf(sum.histogram()), exactShape(values));

		await nextPeriod();
		await runCycle();
		const row = await waitFor(
			() => {
				for (const { value } of databases.system.hdb_analytics.primaryStore.getRange({ start: false, end: Infinity }))
					if (value?.metric === 'bucket-live') return value;
			},
			{ timeout: 10000, message: 'the series was aggregated' }
		);
		assert.deepStrictEqual(Object.keys(row).sort(), [...ROW_FIELDS, 'method', 'type'].sort());
		assertPercentiles(row, values, 'recorded');
	});

	it('answers a series of equal values with that value at every percentile', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const first = pastWindow();
		seedReports([
			sampledReport(first, 1, sampledEntry({ metric: 'bucket-equal' }, new Array(40).fill(1024))),
			sampledReport(first + 1, 2, sampledEntry({ metric: 'bucket-equal' }, [1024])),
		]);
		await nextPeriod();
		await runCycle();
		const row = await waitForAggregatedMetric('bucket-equal', first + 1);
		for (const [name] of PERCENTILES) assert.strictEqual(row[name], 1024, name);
	});

	it('folds the count and mean of a report whose buckets it cannot take, without percentiles, and aggregates what follows', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const first = pastWindow();
		const damaged = { metric: 'bucket-skew', path: 'damaged' };
		seedReports([
			// a damaged histogram: its run passes the last bucket
			sampledReport(first, 1, {
				...sampledEntry(damaged, [7, 7]),
				histogram: { total: 14, min: 7, max: 7, buckets: [[1023, 1, 1]] },
			}),
			sampledReport(first + 0.5, 2, sampledEntry(damaged, [1, 1, 1, 1])),
			sampledReport(first + 1, 2, sampledEntry({ metric: 'bucket-skew', path: 'whole' }, [2, 2])),
		]);
		await nextPeriod();
		await runCycle();
		const rows = await waitFor(
			() => {
				const stored = aggregatedMetrics('bucket-skew', first + 1);
				return stored.length === 2 && Object.fromEntries(stored.map((row) => [row.path, row]));
			},
			{ timeout: 10000, message: 'both series were aggregated' }
		);
		assert.strictEqual(rows.damaged.count, 6);
		assert.strictEqual(rows.damaged.mean, (14 + 4) / 6);
		// buckets for part of the count would rank as if they were all of it
		for (const [name] of PERCENTILES) assert.strictEqual(rows.damaged[name], undefined, name);
		assert.strictEqual(rows.whole.median, 2);
		for (const row of Object.values(rows)) {
			assert.ok(!('histogram' in row), 'the report shape does not reach the row');
			for (const name in row)
				assert.ok(name === 'id' || row[name] === null || typeof row[name] !== 'object', `${name} is flat`);
		}

		seedReports([sampledReport(first + 4, 1, sampledEntry({ metric: 'bucket-skew', path: 'next' }, [3]))]);
		await nextPeriod();
		await runCycle();
		const next = await waitForAggregatedMetric('bucket-skew', first + 4);
		assert.strictEqual(next.median, 3);
	});

	it('runs its cycles without a put, a get or a range read on hdb_raw_analytics', async function () {
		this.timeout(30000);
		await drainLiveReports();
		// The table as a release before 5.5 declared it, holding a report an upgrade left behind.
		const stored = storedReportsTable();
		await stored.primaryStore.put(1, {
			id: 1,
			time: 1,
			period: PERIOD,
			threadId: 1,
			metrics: [rawReport(1, 'AggWindowStoredBefore').metrics[0]],
		});
		const watched = watchStore(stored.primaryStore);
		try {
			const first = pastWindow();
			seedReports([rawReport(first, 'AggWindowInMemory'), rawReport(first + PERIOD + 1, 'AggWindowInMemoryNext')]);
			await nextPeriod();
			await runCycle();
			await runCycle();
			await aggregatedWritePath('AggWindowInMemory');
			await aggregatedWritePath('AggWindowInMemoryNext');
			analytics.setAnalyticsEnabled(true);
			analytics.recordAction(1, 'db-write', 'AggWindowInMemoryLive');
			await waitFor(() => receivedReport((entry) => entry.path === 'AggWindowInMemoryLive'), 10000);
			await drainLiveReports();
			await aggregatedWritePath('AggWindowInMemoryLive');
			assert.deepStrictEqual(watched.calls, [], 'nothing touched the stored-report table');
		} finally {
			watched.restore();
		}
		assert.ok(!aggregatedWritePaths().includes('AggWindowStoredBefore'), 'a stored report is not aggregated');
		assert.deepStrictEqual([...stored.primaryStore.getKeys({ start: false, end: Infinity })], [1]);
		await stored.primaryStore.remove(1);
	});

	it('publishes, for each clock period, the rows its reports fold to directly', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const start = pastWindow() + 4;
		const values = samples('lognormal', 900, 5, 40);
		// What three threads report in one second: counters, a sampled series, gauges and an exact counter.
		const second = (time, part) =>
			[1, 2, 3].map((threadId) => ({
				id: time + threadId,
				time: time + threadId,
				period: 1000,
				threadId,
				metrics: [
					{ metric: 'eq-count', path: 'a', total: 3 * threadId, count: 5 },
					{ metric: 'eq-count', path: threadId === 2 ? 'only-two' : 'a', method: 'GET', total: 1, count: 2 },
					sampledEntry(
						{ metric: 'duration', path: 'a', method: 'GET', type: 'cache-hit' },
						values.slice(part * 90 + threadId * 30, part * 90 + threadId * 30 + 30)
					),
					sampledEntry(
						{ metric: 'eq-sampled', path: `thread-${threadId % 2}` },
						values.slice(part * 90, part * 90 + 10 * threadId)
					),
					{ metric: 'eq-gauge', threadId, byThread: true, depth: threadId + part, maxDepth: 2 * threadId + part },
					{ metric: 'eq-delay', threadId, perThread: true, mean: threadId, maxDelay: 4 + part, count: 50 },
					{
						metric: 'eq-exact',
						path: 'index',
						perThread: true,
						cumulative: true,
						sampledAt: time,
						completed: String(9007199254740993n + BigInt(part)),
					},
				],
			}));
		// four periods with reports, and an empty one between the first two
		const reports = [
			...second(start, 0),
			...second(start + 10, 1),
			...second(start + 2 * PERIOD, 2),
			...second(start + 3 * PERIOD, 3),
			...second(start + 3 * PERIOD + 20, 4),
			...second(start + 4 * PERIOD, 5),
		];
		const expected = clockPeriodRows(reports, PERIOD);
		assert.strictEqual(expected.length, 4);
		for (const report of reports) analytics.addAnalyticsReport(report, report.id);
		const from = rollups.length;
		await runCycle();
		const published = rollups.slice(from);
		assert.strictEqual(published.length, expected.length, 'one listener call for each period with reports');
		for (let cycle = 0; cycle < expected.length; cycle++)
			assert.deepStrictEqual(stable(published[cycle]), stable(expected[cycle]), `period ${cycle + 1}`);
		const sampled = published[0].find((row) => row.metric === 'duration');
		assert.strictEqual(typeof sampled.p95, 'number', 'the rows compared carry percentiles');
		assert.strictEqual(published[0].filter((row) => row.metric === 'duration-by-thread').length, 3);
	});

	it('keeps a bounded number of periods while no cycle runs, and counts the reports it drops', async function () {
		this.timeout(60000);
		await drainLiveReports();
		const before = analytics.waitingAnalytics();
		assert.strictEqual(before.windows, 0);
		const stalled = analytics.MAX_WAITING_PERIODS + 5;
		const start = pastWindow(stalled + 2);
		for (let period = 0; period < stalled; period++) {
			for (let report = 0; report < 3; report++)
				seedReports([rawReport(start + period * PERIOD + report, `AggWindowStalled${period}`)]);
		}
		const waiting = analytics.waitingAnalytics();
		// The newest periods stay: ten sealed ones and the one still open.
		assert.strictEqual(waiting.windows, analytics.MAX_WAITING_PERIODS + 1);
		assert.strictEqual(waiting.rows, analytics.MAX_WAITING_PERIODS + 1, 'one row per series per period');
		assert.strictEqual(waiting.droppedReports - before.droppedReports, 4 * 3);

		await runCycle();
		assert.strictEqual(analytics.waitingAnalytics().windows, 0, 'one cycle takes every window that is over');
		for (let period = 4; period < stalled; period++) await aggregatedWritePath(`AggWindowStalled${period}`);
		const aggregated = aggregatedWritePaths().filter((path) => path.startsWith('AggWindowStalled'));
		assert.strictEqual(aggregated.length, analytics.MAX_WAITING_PERIODS + 1, 'each kept period was rolled up once');
		for (let period = 0; period < 4; period++) assert.ok(!aggregated.includes(`AggWindowStalled${period}`));
	});

	it('counts the period of a cycle that fails while it stores its rows, and aggregates the next', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const { conditional } = require('#src/utility/logging/harper_logger').forComponent('analytics');
		const { trace } = conditional;
		const before = analytics.waitingAnalytics().droppedReports;
		const first = pastWindow();
		const unstorable = rawReport(first, 'AggWindowUnstorable');
		// with trace logging on, each row is serialized for the log, which refuses a BigInt
		unstorable.metrics[0].size = 1n;
		conditional.trace = () => {};
		try {
			seedReports([unstorable, rawReport(first + 1, 'AggWindowUnstorable')]);
			await assert.rejects(runCycle(), (error) => /BigInt/.test(error.message));
		} finally {
			conditional.trace = trace;
		}
		assert.deepStrictEqual(
			{ ...analytics.waitingAnalytics(), droppedReports: analytics.waitingAnalytics().droppedReports - before },
			{ windows: 0, rows: 0, droppedReports: 2 }
		);
		seedReports([rawReport(pastWindow(1), 'AggWindowAfterFailedCycle')]);
		await runCycle();
		await aggregatedWritePath('AggWindowAfterFailedCycle');
		assert.ok(!aggregatedWritePaths().includes('AggWindowUnstorable'));
	});

	it('folds a report and hands it to the other listeners when one arrival listener throws or rejects', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const seen = [];
		const stopThrowing = analytics.onAnalyticsReport(() => {
			throw new Error('arrival listener failure');
		});
		const stopRejecting = analytics.onAnalyticsReport(() => Promise.reject(new Error('arrival listener rejection')));
		const stopItself = analytics.onAnalyticsReport(() => stopItself());
		// the main thread's own reports arrive here too
		const stopSeeing = analytics.onAnalyticsReport((...received) => {
			if (received[1].some((entry) => entry.path === 'AggWindowListenerThrows')) seen.push(received);
		});
		try {
			const report = rawReport(getNextMonotonicTime(), 'AggWindowListenerThrows');
			seedReports([report]);
			// what the scrape fold of harper#5585 takes: the thread, its rows, and a check that a thread has exited
			assert.strictEqual(seen.length, 1);
			const [threadId, metrics, hasThreadExited] = seen[0];
			assert.strictEqual(threadId, report.threadId);
			assert.strictEqual(metrics, report.metrics);
			assert.strictEqual(hasThreadExited, require('#src/server/threads/manageThreads').hasThreadExited);
		} finally {
			stopThrowing();
			stopRejecting();
			stopItself();
			stopSeeing();
		}
		const unhandled = [];
		const onUnhandled = (error) => unhandled.push(error);
		process.on('unhandledRejection', onUnhandled);
		try {
			rejectAggregate = true;
			await nextPeriod();
			await runCycle();
			await aggregatedWritePath('AggWindowListenerThrows');
			assert.strictEqual(rejectAggregate, false, 'the rejecting aggregate listener ran');
			// a rejection nothing handled is reported a macrotask after it settles
			await delay(20);
			assert.deepStrictEqual(unhandled, []);
		} finally {
			rejectAggregate = false;
			process.off('unhandledRejection', onUnhandled);
		}
	});

	it('reports the event loop delay of the reporting thread with every flush', async function () {
		this.timeout(30000);
		const seen = [];
		analytics.addAnalyticsListener((metrics) => {
			for (const entry of metrics) if (entry.metric === 'event-loop-delay') seen.push(entry);
		});
		analytics.setAnalyticsEnabled(true);
		analytics.recordAction(1, 'db-write', 'DelayProbe');
		await waitFor(() => seen.length > 0, { timeout: 10000, message: 'the flush carried an event-loop-delay entry' });
		const [entry] = seen;
		assert.strictEqual(entry.perThread, true);
		assert.strictEqual(typeof entry.threadId, 'number');
		assert.ok(entry.count >= 1, JSON.stringify(entry));
		assert.ok(entry.mean >= 0 && entry.maxDelay >= entry.mean, JSON.stringify(entry));
	});

	it('keeps a stall that comes right after a flush, before the next window opens', async function () {
		this.timeout(30000);
		const flushes = [];
		analytics.addAnalyticsListener((metrics) => {
			if (metrics.some((entry) => entry.metric === 'db-write' && entry.path === 'GapFirst')) {
				// Past the sampler's first firings after the flush's own reset, well inside one interval.
				setTimeout(() => {
					const end = performance.now() + 300;
					while (performance.now() < end);
					analytics.recordAction(1, 'db-write', 'GapProbe');
				}, 60);
			}
			if (metrics.some((entry) => entry.metric === 'db-write' && entry.path === 'GapProbe')) flushes.push(metrics);
		});
		analytics.setAnalyticsEnabled(false);
		analytics.setAnalyticsEnabled(true);
		analytics.recordAction(1, 'db-write', 'GapFirst');
		await waitFor(() => flushes.length > 0, { timeout: 10000, message: 'the probe after the stall was flushed' });
		const delay = flushes[0].find((entry) => entry.metric === 'event-loop-delay');
		assert.ok(delay && delay.maxDelay >= 200, JSON.stringify(delay));
	});

	it('reports a stall that ran past the flush deadline in that flush', async function () {
		this.timeout(30000);
		const flushes = [];
		analytics.addAnalyticsListener((metrics) => {
			if (metrics.some((entry) => entry.metric === 'db-write' && entry.path === 'StallProbe')) flushes.push(metrics);
		});
		analytics.setAnalyticsEnabled(false);
		analytics.setAnalyticsEnabled(true);
		analytics.recordAction(1, 'db-write', 'StallProbe');
		setTimeout(
			() =>
				setImmediate(() => {
					const start = performance.now();
					while (performance.now() - start < 300) {}
				}),
			analytics.analyticsDelay - 5
		);
		await waitFor(() => flushes.length > 0, { timeout: 10000, message: 'the flush carried the probe' });
		const delay = flushes[0].find((entry) => entry.metric === 'event-loop-delay');
		assert.ok(delay?.maxDelay >= 200, `the 300 ms stall is in the flush: ${JSON.stringify(delay)}`);
	});

	it('drops actions recorded before a disable instead of reporting them after re-enable', async function () {
		this.timeout(30000);
		const flushedPaths = [];
		analytics.addAnalyticsListener((metrics) => {
			for (const entry of metrics) if (entry.metric === 'db-write') flushedPaths.push(entry.path);
		});
		analytics.setAnalyticsEnabled(true);
		analytics.recordAction(1, 'db-write', 'ReenableStale');
		await delay(400);
		analytics.setAnalyticsEnabled(false);
		analytics.setAnalyticsEnabled(true);
		const enabledAt = performance.now();
		analytics.recordAction(1, 'db-write', 'ReenableFresh');
		const report = await waitFor(() => receivedReport((entry) => entry.path === 'ReenableFresh'), {
			timeout: 10000,
			message: 'the flush after re-enable was recorded',
		});
		const paths = (report?.metrics ?? []).filter((entry) => entry.metric === 'db-write').map((entry) => entry.path);
		assert.deepStrictEqual(paths, ['ReenableFresh']);
		assert.ok(!flushedPaths.includes('ReenableStale'), 'no flush reported the pre-disable action');
		assert.ok(report.period <= performance.now() - enabledAt, `period ${report.period} covers only the new window`);
	});

	function rawReportPaths(prefix) {
		const reports = [];
		for (const report of received) {
			const paths = (report.metrics ?? []).filter((entry) => entry.path?.startsWith(prefix)).map((entry) => entry.path);
			if (paths.length) reports.push(paths);
		}
		return reports;
	}

	it('does not deliver a flush that was in progress when analytics was re-enabled', async function () {
		this.timeout(30000);
		const flushes = [];
		analytics.addAnalyticsListener((metrics) => {
			const paths = metrics.filter((entry) => entry.path?.startsWith('InFlight')).map((entry) => entry.path);
			if (paths.length) flushes.push(paths);
		});
		let probeRan = false;
		let laterActionRan = false;
		analytics.setAnalyticsEnabled(false);
		analytics.setAnalyticsEnabled(true);
		analytics.recordAction(1, 'db-write', 'InFlightStale');
		analytics.recordAction(
			() => {
				probeRan = true;
				analytics.setAnalyticsEnabled(true);
				analytics.recordAction(1, 'db-write', 'InFlightFresh');
				return {};
			},
			'flush-probe',
			'InFlightProbe'
		);
		analytics.recordAction(
			() => {
				laterActionRan = true;
				return {};
			},
			'flush-probe',
			'InFlightLater'
		);
		await waitFor(() => rawReportPaths('InFlight').length > 0, {
			timeout: 10000,
			message: 'the window after re-enable was recorded',
		});
		assert.ok(probeRan);
		assert.ok(!laterActionRan, 'the abandoned flush stopped before its next action');
		assert.deepStrictEqual(flushes, [['InFlightFresh']]);
		assert.deepStrictEqual(rawReportPaths('InFlight'), [['InFlightFresh']]);
	});

	it('stops delivering a flush to later listeners once a listener re-enables analytics', async function () {
		this.timeout(30000);
		let reenabled = false;
		analytics.addAnalyticsListener((metrics) => {
			if (!reenabled && metrics.some((entry) => entry.path === 'ListenerStale')) {
				reenabled = true;
				analytics.setAnalyticsEnabled(true);
				analytics.recordAction(1, 'db-write', 'ListenerFresh');
			}
		});
		const laterListenerSaw = [];
		analytics.addAnalyticsListener((metrics) => {
			const paths = metrics.filter((entry) => entry.path?.startsWith('Listener')).map((entry) => entry.path);
			if (paths.length) laterListenerSaw.push(paths);
		});
		analytics.setAnalyticsEnabled(false);
		analytics.setAnalyticsEnabled(true);
		analytics.recordAction(1, 'db-write', 'ListenerStale');
		await waitFor(() => rawReportPaths('Listener').length > 0, {
			timeout: 10000,
			message: 'the window after re-enable was recorded',
		});
		assert.ok(reenabled);
		assert.deepStrictEqual(laterListenerSaw, [['ListenerFresh']]);
		assert.deepStrictEqual(rawReportPaths('Listener'), [['ListenerFresh']]);
	});

	it('does not record a flush whose last listener re-enabled analytics', async function () {
		this.timeout(30000);
		let reenabled = false;
		analytics.addAnalyticsListener((metrics) => {
			if (!reenabled && metrics.some((entry) => entry.path === 'TailStale')) {
				reenabled = true;
				analytics.setAnalyticsEnabled(true);
				analytics.recordAction(1, 'db-write', 'TailFresh');
			}
		});
		analytics.setAnalyticsEnabled(false);
		analytics.setAnalyticsEnabled(true);
		analytics.recordAction(1, 'db-write', 'TailStale');
		await waitFor(() => rawReportPaths('Tail').length > 0, {
			timeout: 10000,
			message: 'the window after re-enable was recorded',
		});
		assert.ok(reenabled);
		assert.deepStrictEqual(rawReportPaths('Tail'), [['TailFresh']]);
	});
});

describe('analytics windows waiting for a cycle', () => {
	const { WaitingWindows, MAX_WAITING_PERIODS, MAX_WAITING_ROWS } = analytics;
	const report = (threadId, paths) => ({
		threadId,
		metrics: paths.map((path) => ({ metric: 'db-write', path, count: 1, mean: 10 })),
	});
	const paths = (count, prefix = 'p') => Array.from({ length: count }, (_, index) => `${prefix}${index}`);
	const shape = (window) => [window.start, window.end, window.first, window.last, window.reports];

	it('holds a row per series however many reports arrive in the window', () => {
		const waiting = new WaitingWindows();
		for (let second = 0; second < 600; second++)
			for (let threadId = 1; threadId <= 8; threadId++)
				waiting.add(report(threadId, paths(50)), 60000 + second, 60000, 60000);
		assert.strictEqual(waiting.windows, 1);
		assert.strictEqual(waiting.rows, 50);
		const [taken] = waiting.takeDue(120000);
		assert.strictEqual(taken.reports, 4800);
		assert.strictEqual(taken.aggregate.actions.get('db-write-p0').count, 4800);
		assert.deepStrictEqual(waiting.takeDue(Infinity), []);
	});

	it('puts a report in the window of the clock its arrival falls in, and takes a window once the clock is past it', () => {
		const waiting = new WaitingWindows();
		for (const time of [100, 299, 300, 301, 599, 601, 640]) waiting.add(report(1, ['p']), time, 300, 600);
		// a window starts on a multiple of its length, and a report at its end is the next one's
		assert.deepStrictEqual(waiting.takeDue(700).map(shape), [
			[0, 300, 100, 299, 2],
			[300, 600, 300, 599, 3],
		]);
		assert.deepStrictEqual(waiting.takeDue(899), [], 'the open window is not over');
		const [open] = waiting.takeDue(900);
		assert.deepStrictEqual(shape(open), [600, 900, 601, 640, 2]);
		assert.deepStrictEqual([open.periodStart, open.periodMs, open.sealed], [600, 600, false]);
	});

	it('closes the open window after its length, when the clock it is on holds still', () => {
		const waiting = new WaitingWindows();
		waiting.add(report(1, ['p']), 1000, 300, 600);
		const opened = performance.now();
		assert.deepStrictEqual(waiting.takeDue(1000, 600, opened + 299), []);
		assert.strictEqual(waiting.takeDue(1000, 600, opened + 301).length, 1);
	});

	it('closes a window opened under another period length', () => {
		const waiting = new WaitingWindows();
		waiting.add(report(1, ['hour']), 1000, 3600000, 3600000);
		assert.strictEqual(waiting.takeDue(2000, 300).length, 1, 'a cycle of another period takes it');
		waiting.add(report(1, ['hour']), 3000, 3600000, 3600000);
		waiting.add(report(1, ['short']), 3001, 300, 300);
		const [hour, short] = waiting.takeDue(3600);
		assert.ok(hour.aggregate.actions.has('db-write-hour') && hour.sealed);
		assert.ok(short.aggregate.actions.has('db-write-short'));
	});

	it('drops the oldest waiting window past ten periods, with one warning and a count for each', () => {
		const warnings = [];
		const waiting = new WaitingWindows((message) => warnings.push(message));
		const periods = MAX_WAITING_PERIODS + 4;
		for (let period = 0; period < periods; period++)
			for (let second = 0; second < 5; second++)
				waiting.add(report(1, [`period-${period}`]), period * 1000 + second, 500, 500);
		assert.strictEqual(waiting.windows, MAX_WAITING_PERIODS + 1);
		assert.strictEqual(waiting.droppedReports, 3 * 5, 'the three oldest periods');
		assert.strictEqual(warnings.length, 3, 'one warning for each dropped period');
		assert.match(
			warnings[0],
			/dropped the 5 reports received from 1970-01-01T00:00:00.000Z to 1970-01-01T00:00:00.004Z/
		);
		assert.match(warnings[2], /\(15 dropped since start\)/);
		assert.ok(waiting.takeDue(0)[0].aggregate.actions.has('db-write-period-3'), 'the oldest kept is the fourth');
	});

	it('keeps ten periods worth of windows shorter than the period', () => {
		const waiting = new WaitingWindows(() => {});
		const windows = MAX_WAITING_PERIODS * 5 + 3;
		for (let window = 0; window < windows; window++) waiting.add(report(1, ['p']), window * 100, 100, 500);
		// sealed: ten periods of five windows each; and the open one
		assert.strictEqual(waiting.windows, MAX_WAITING_PERIODS * 5 + 1);
		assert.strictEqual(waiting.droppedReports, 2);
	});

	it('counts what waits by the time it covers, whatever the length of the newest window', () => {
		const waiting = new WaitingWindows(() => {});
		for (let window = 0; window < 12; window++) waiting.add(report(1, ['p']), 1000 + window * 100, 100, 1000);
		// as after history is turned off: windows of a whole period from here on
		for (const time of [3000, 4000]) waiting.add(report(1, ['p']), time, 1000, 1000);
		assert.strictEqual(waiting.windows, 14);
		assert.strictEqual(waiting.droppedReports, 0);
	});

	it('counts a window whose cycle failed, with a warning of its own', () => {
		const warnings = [];
		const waiting = new WaitingWindows((message) => warnings.push(message));
		for (const time of [5, 6, 7]) waiting.add(report(1, ['p']), time, 500, 500);
		waiting.drop(waiting.takeAll()[0], 'An analytics aggregation cycle failed');
		assert.strictEqual(waiting.droppedReports, 3);
		assert.deepStrictEqual(warnings, [
			'An analytics aggregation cycle failed: dropped the 3 reports received from 1970-01-01T00:00:00.005Z to 1970-01-01T00:00:00.007Z (3 dropped since start)',
		]);
	});

	it('covers the rows of a report that fails partway through its fold', () => {
		const waiting = new WaitingWindows();
		waiting.add(report(1, ['whole']), 10, 500, 500);
		const broken = { threadId: 1, metrics: [...report(1, ['partial']).metrics, null] };
		assert.throws(() => waiting.add(broken, 20, 500, 500), TypeError);
		const [taken] = waiting.takeAll();
		assert.deepStrictEqual([taken.first, taken.last, taken.reports], [10, 20, 2]);
		assert.ok(taken.aggregate.actions.has('db-write-partial'));
	});

	it('gives no percentiles to a series one report sent a null histogram for', () => {
		const aggregate = new analytics.PeriodAggregate(500);
		const binned = (path, values) => {
			const total = values.reduce((sum, value) => sum + value, 0);
			return {
				metric: 'bucket-skew',
				path,
				count: values.length,
				mean: total / values.length,
				histogram: binValues(Float32Array.from(values), total),
			};
		};
		aggregate.add({ threadId: 1, metrics: [binned('nulled', [4, 4]), binned('whole', [4, 4])] });
		aggregate.add({ threadId: 2, metrics: [{ ...binned('nulled', [8]), histogram: null }] });
		const histograms = aggregate.finish();
		assert.deepStrictEqual([...histograms.keys()], ['bucket-skew-whole']);
		const nulled = aggregate.actions.get('bucket-skew-nulled');
		assert.strictEqual(nulled.count, 3);
		assert.strictEqual(nulled.median, undefined);
		assert.strictEqual(aggregate.actions.get('bucket-skew-whole').median, 4);
	});

	it('keeps the percentile points of a pre-5.5 report shape out of a row', () => {
		const aggregate = new analytics.PeriodAggregate(500);
		const distribution = [1, 2, 3];
		aggregate.add({
			threadId: 1,
			metrics: [
				{ metric: 'db-write', path: 'p', count: 3, mean: 2, distribution },
				{ metric: 'index-size', path: 'p', cumulative: true, sampledAt: 1, value: 9, distribution },
			],
		});
		aggregate.finish();
		for (const row of aggregate.actions.values()) assert.ok(!('distribution' in row), row.metric);
	});

	it('drops waiting windows past the row budget, down to the newest', () => {
		const warnings = [];
		const waiting = new WaitingWindows((message) => warnings.push(message));
		const series = paths(MAX_WAITING_ROWS / 2.5);
		for (let period = 0; period < 6; period++) waiting.add(report(1, series), period * 1000, 500, 500);
		// five sealed windows would hold 100,000 rows: two fit the budget, and the open one is not counted against it
		assert.strictEqual(waiting.windows, 3);
		assert.ok(waiting.rows - series.length <= MAX_WAITING_ROWS, `${waiting.rows} rows`);
		assert.strictEqual(waiting.droppedReports, 3);
		assert.strictEqual(warnings.length, 3);

		// one window wider than the whole budget still waits for its cycle
		const wide = new WaitingWindows((message) => warnings.push(message));
		wide.add(report(1, paths(MAX_WAITING_ROWS + 10, 'w')), 0, 500, 500);
		wide.add(report(1, ['next']), 1000, 500, 500);
		assert.strictEqual(wide.droppedReports, 0);
		assert.strictEqual(wide.takeAll()[0].aggregate.actions.size, MAX_WAITING_ROWS + 10);
	});
});
