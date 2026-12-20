'use strict';

require('../../testUtils');
const assert = require('node:assert');
const { setTimeout: delay } = require('node:timers/promises');
const { setupTestDBPath } = require('../../testUtils');
const { waitFor } = require('../../waitFor.js');
const { setProperty } = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { databases } = require('#src/resources/databases');
const { server } = require('#src/server/Server');
const analytics = require('#src/resources/analytics/write');
const { HistogramSum, PERCENTILES, binValues } = require('#src/resources/analytics/historyHistogram');
const { samples, nearestRank, exactShape, shapeOf, SHAPES } = require('./histogramSamples.cjs');

const PERIOD = 300;

function runCycle() {
	return analytics.runAggregationCycle(PERIOD, PERIOD);
}

// A cycle that consumed its whole backlog leaves the cadence guard closed for a period.
function nextPeriod() {
	return delay(PERIOD + 50);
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

function seedRawReports(reports) {
	const rawAnalytics = databases.system.hdb_raw_analytics;
	return Promise.all(reports.map((report) => rawAnalytics.primaryStore.put(report.id, report)));
}

function lastRawKey() {
	let last;
	for (const key of databases.system.hdb_raw_analytics.primaryStore.getKeys({ start: false, end: Infinity }))
		last = key;
	return last;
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

// Stop new live reports (an in-flight flush stops at its next yield), then consume what was left above the cursor.
async function drainLiveReports() {
	analytics.setAnalyticsEnabled(false);
	await nextPeriod();
	await runCycle();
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
	let bootstrapKey;

	before(async function () {
		this.timeout(30000);
		setupTestDBPath();
		server.hostname ||= 'aggregation-cycle-test';
		// The first recorded action also starts the production scheduler, which shares the cursor and
		// the single-flight flag with the cycles driven here; an hour-long period keeps it from ticking.
		setProperty(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD, 3600);
		// Create hdb_raw_analytics through the recording path rather than a cycle, which would put the
		// cursor ahead of the backlog these tests seed.
		analytics.setAnalyticsEnabled(true);
		analytics.onAnalyticsAggregate((actions) => {
			for (const action of actions) if (action.path === 'AggWindowConcurrent') concurrentRollups.add(action);
		});
		analytics.recordAction(1, 'db-write', 'Bootstrap');
		// The table object appears when the recording path creates it, which is before its own
		// unawaited `put` is readable; these tests seed relative to that record's key.
		bootstrapKey = await waitFor(
			() => {
				const raw = databases.system?.hdb_raw_analytics;
				if (!raw) return;
				for (const { key, value } of raw.primaryStore.getRange({ start: false, end: Infinity })) {
					if ((value?.metrics ?? []).some((metric) => metric.path === 'Bootstrap')) return key;
				}
			},
			{
				timeout: 10000,
				message: 'the bootstrap raw report is readable',
			}
		);
	});

	after(() => {
		analytics.setAnalyticsEnabled(false);
	});

	it('stores the production timer report with table-write version metadata', () => {
		const entry = databases.system.hdb_raw_analytics.primaryStore.getEntry(bootstrapKey, { uncachedRead: true });
		assert.ok(entry?.version > 0, 'raw analytics reports must go through the table write path');
		assert.ok(entry.value.metrics.some((metric) => metric.path === 'Bootstrap'));
	});

	it('keeps the latest exact cumulative sample per worker and logical index without averaging counters', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const first = lastRawKey() + 1;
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
		await seedRawReports([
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

	it('keeps its place when a cycle finds nothing to aggregate', async function () {
		this.timeout(30000);
		const lastReportKey = lastRawKey();
		await runCycle();
		await nextPeriod();
		// Nothing is left, so this cycle reads no record at all — and a raw report can be invisible to
		// it for reasons other than being late, since `recordAnalytics` does not await its `put`.
		await runCycle();

		await seedRawReports([rawReport(lastReportKey + 1, 'AggWindowLate')]);
		await nextPeriod();
		await runCycle();

		await aggregatedWritePath('AggWindowLate', 'a report older than the empty cycle is aggregated');
	});

	it('aggregates a backlog longer than one period across cycles', async function () {
		this.timeout(30000);
		// Three reports a period apart, the shape a late tick leaves behind. A cycle rolls up one
		// window, and the two that follow it run back to back only because the first stopped with
		// records still behind it.
		const base = lastRawKey() + 1;
		await seedRawReports([
			rawReport(base, 'AggWindow1'),
			rawReport(base + PERIOD + 1, 'AggWindow2'),
			rawReport(base + 2 * PERIOD + 2, 'AggWindow3'),
		]);

		await nextPeriod();
		for (let cycle = 0; cycle < 3; cycle++) await runCycle();

		for (const path of ['AggWindow1', 'AggWindow2', 'AggWindow3']) await aggregatedWritePath(path);
	});

	it('refuses a cycle that starts while another is running', async function () {
		this.timeout(30000);
		await seedRawReports([rawReport(lastRawKey() + 1, 'AggWindowConcurrent')]);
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
		const first = lastRawKey() + 1;
		const second = first + PERIOD + 1;
		// Thread 0 and sparse thread 7, two samples each, in two periods. Period one's maxDepth is
		// 10 + 8 = 18: the per-thread peaks, not their means (7 + 5.5 = 12.5) or the largest peak (10).
		await seedRawReports([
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
		const first = lastRawKey() + 1;
		const probe = (id, count, measures) => sampleReport(id, 1, { metric: 'sparse-probe', count, ...measures });
		await seedRawReports([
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
		const first = lastRawKey() + 1;
		const gauge = (id, threadId, measures) =>
			sampleReport(id, threadId, { metric: 'sparse-thread-probe', byThread: true, ...measures });
		await seedRawReports([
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
		const first = lastRawKey() + 1;
		await seedRawReports([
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
		await nextPeriod();
		await runCycle();
		const first = lastRawKey() + 1;
		await seedRawReports([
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
		await nextPeriod();
		await runCycle();
		const first = lastRawKey() + 1;
		const threadSeven = durationReport(first + 1, 7, 'ThreadPath', 30, 6);
		threadSeven.metrics.push(
			sampledEntry({ metric: 'duration', path: 'OtherPath', method: 'POST' }, new Array(10).fill(2))
		);
		await seedRawReports([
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
		const first = lastRawKey() + 1;
		await seedRawReports([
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
			let id = lastRawKey() + 1;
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
			await seedRawReports(reports);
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
		const raw = await waitFor(
			() => {
				for (const { value } of databases.system.hdb_raw_analytics.primaryStore.getRange({
					start: false,
					end: Infinity,
				}))
					if ((value?.metrics ?? []).some((entry) => entry.metric === 'bucket-live')) return value;
			},
			{ timeout: 10000, message: 'the report was stored' }
		);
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
		const first = lastRawKey() + 1;
		await seedRawReports([
			sampledReport(first, 1, sampledEntry({ metric: 'bucket-equal' }, new Array(40).fill(1024))),
			sampledReport(first + 1, 2, sampledEntry({ metric: 'bucket-equal' }, [1024])),
		]);
		await nextPeriod();
		await runCycle();
		const row = await waitForAggregatedMetric('bucket-equal', first + 1);
		for (const [name] of PERCENTILES) assert.strictEqual(row[name], 1024, name);
	});

	it('folds the count and mean of a report whose buckets it cannot take, and aggregates what follows', async function () {
		this.timeout(30000);
		await drainLiveReports();
		const first = lastRawKey() + 1;
		const mixed = { metric: 'bucket-skew', path: 'mixed' };
		const damaged = { metric: 'bucket-skew', path: 'damaged' };
		const points = [
			{ value: 5, count: 2 },
			{ value: 15, count: 2 },
		];
		await seedRawReports([
			// a sampled series as a release before 5.5 reported it, left in the raw table by an upgrade
			sampleReport(first, 1, { ...mixed, count: 4, mean: 10, distribution: points }),
			sampleReport(first + 1, 1, { metric: 'bucket-skew', path: 'old', count: 4, mean: 10, distribution: points }),
			sampledReport(first + 2, 2, sampledEntry(mixed, [1, 1, 1, 1])),
			// a damaged histogram: its run passes the last bucket
			sampledReport(first + 3, 1, {
				...sampledEntry(damaged, [7, 7]),
				histogram: { total: 14, min: 7, max: 7, buckets: [[1023, 1, 1]] },
			}),
			sampledReport(first + 3.5, 2, sampledEntry(damaged, [1, 1, 1, 1])),
		]);
		await nextPeriod();
		await runCycle();
		const rows = await waitFor(
			() => {
				const stored = aggregatedMetrics('bucket-skew', first + 3.5);
				return stored.length === 3 && Object.fromEntries(stored.map((row) => [row.path, row]));
			},
			{ timeout: 10000, message: 'the three series were aggregated' }
		);
		assert.strictEqual(rows.mixed.count, 8);
		assert.strictEqual(rows.mixed.mean, (40 + 4) / 8);
		// buckets for half the count would rank as if they were all of it
		for (const [name] of PERCENTILES) assert.strictEqual(rows.mixed[name], undefined, name);
		assert.strictEqual(rows.damaged.count, 6);
		assert.strictEqual(rows.damaged.mean, (14 + 4) / 6);
		// the percentiles are those of the one report whose buckets could be taken
		for (const [name] of PERCENTILES) assert.strictEqual(rows.damaged[name], 1, name);
		assert.strictEqual(rows.old.count, 4);
		assert.strictEqual(rows.old.mean, 10);
		for (const row of Object.values(rows)) {
			assert.ok(!('distribution' in row) && !('histogram' in row), 'neither report shape reaches the row');
			for (const name in row)
				assert.ok(name === 'id' || row[name] === null || typeof row[name] !== 'object', `${name} is flat`);
		}
		assert.strictEqual(rows.old.median, undefined);

		await seedRawReports([sampledReport(first + 4, 1, sampledEntry({ metric: 'bucket-skew', path: 'next' }, [3]))]);
		await nextPeriod();
		await runCycle();
		const next = await waitForAggregatedMetric('bucket-skew', first + 4);
		assert.strictEqual(next.median, 3);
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
		const report = await waitFor(
			() => {
				for (const { value } of databases.system.hdb_raw_analytics.primaryStore.getRange({
					start: false,
					end: Infinity,
				})) {
					if ((value?.metrics ?? []).some((entry) => entry.path === 'ReenableFresh')) return value;
				}
			},
			{ timeout: 10000, message: 'the flush after re-enable was recorded' }
		);
		const paths = (report?.metrics ?? []).filter((entry) => entry.metric === 'db-write').map((entry) => entry.path);
		assert.deepStrictEqual(paths, ['ReenableFresh']);
		assert.ok(!flushedPaths.includes('ReenableStale'), 'no flush reported the pre-disable action');
		assert.ok(report.period <= performance.now() - enabledAt, `period ${report.period} covers only the new window`);
	});

	function rawReportPaths(prefix) {
		const reports = [];
		for (const { value } of databases.system.hdb_raw_analytics.primaryStore.getRange({ start: false, end: Infinity })) {
			const paths = (value?.metrics ?? []).filter((entry) => entry.path?.startsWith(prefix)).map((entry) => entry.path);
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
