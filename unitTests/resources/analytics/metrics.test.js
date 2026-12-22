'use strict';

const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { parse, samples, value } = require('promtext');
const { Metrics, MAX_METRIC_SERIES, MAX_SCRAPE_SERIES } = require('#src/resources/analytics/metrics');
const { MAX_METRICS } = require('#src/resources/analytics/metadata');
const { binValues } = require('#src/resources/analytics/historyHistogram');
const { metricsContentType } = require('#src/server/serverHelpers/contentTypes');

async function scrape(metrics, format = 'openmetrics') {
	let text = '';
	for await (const chunk of metrics.scrape(format)) text += chunk;
	return text;
}
const live = () => false;
// A worker's sampled row: the recorder's count and mean, and its values binned as it reports them.
function sampled(fields, values) {
	const binned = Float32Array.from(values);
	const total = values.reduce((sum, value) => sum + value, 0);
	return { ...fields, count: values.length, mean: total / values.length, histogram: binValues(binned, total) };
}

describe('native metrics', () => {
	let metrics;
	beforeEach(() => {
		metrics = new Metrics((name) => name === 'describe_all');
	});

	it('arms the accumulator on the first scrape, stays armed across window resets and folds the next report', () => {
		// Arming the process is irreversible, so keep the rest of this suite on the default path.
		execFileSync(
			process.execPath,
			[
				...process.execArgv.filter((arg) => arg.startsWith('--conditions=')),
				'-e',
				[
					"const assert = require('node:assert');",
					"const writer = require('#src/resources/analytics/write');",
					'writer.setAnalyticsEnabled(true);',
					"writer.recordAction(true, 'before');",
					'assert.strictEqual(writer.metricsArmedForTests(), false);',
					"writer.scrapeMetrics('openmetrics', () => true);",
					'assert.ok(writer.metricsArmedForTests());',
					'writer.setAnalyticsEnabled(false);',
					'assert.ok(writer.metricsArmedForTests());',
					"writer.scrapeMetrics('prometheus', () => true);",
					'assert.ok(writer.metricsArmedForTests());',
					// exits 1 unless the header below is read and matches
					'process.exitCode = 1;',
					"const row = { metric: 'served', count: 1, total: Number.MAX_VALUE };",
					'writer.addAnalyticsReport({ threadId: 3, metrics: [row] });',
					'writer.addAnalyticsReport({ threadId: 3, metrics: [row] });',
					// next() runs the render up to its first chunk, the header, before any later turn could fold
					"const header = writer.scrapeMetrics('prometheus', () => true)[Symbol.asyncIterator]().next();",
					'header.then(({ value }) => {',
					'\tassert.match(value, /^harper_metrics_dropped_total 1$/m);',
					'\tprocess.exit(0);',
					'});',
				].join('\n'),
			],
			{ timeout: 20000 }
		);
	});

	it('adds counts and totals once across reports, repeated reads and a replacement worker', async () => {
		const event = {
			metric: 'a.b-c/9',
			count: 5,
			total: 3,
			path: 'a"\\\n,b',
			method: 'GET',
			type: 'http',
			node: 'private',
			cluster: 'private',
			hostname: 'private',
		};
		const labels = { path: event.path, method: 'GET', type: 'http' };
		metrics.report(1, [event], live);
		metrics.report(2, [event], live);
		metrics.removeThread(1);
		const text = await scrape(metrics);
		assert.strictEqual(text, await scrape(metrics));
		assert(text.endsWith('# EOF\n'));
		assert.match(text, /# TYPE harper_a_b_c_9 counter\n/);
		assert.match(text, /# TYPE harper_build info\nharper_build_info\{schema_version="1",harper_version="[^"]+"\} 1/);
		assert.doesNotMatch(text, /(?:node|cluster|hostname|customer|thread)=|private/);
		const families = parse(text);
		assert.strictEqual(families[0].unit, 'seconds');
		assert.strictEqual(value(families, 'harper_a_b_c_9_total', labels), 10);
		assert.strictEqual(value(families, 'harper_a_b_c_9_sum_total', labels), 6);
		metrics.report(3, [event, { ...event, count: -4, total: -10 }], live);
		const legacy = await scrape(metrics, 'prometheus');
		assert.doesNotMatch(legacy, /# EOF|# UNIT/);
		assert.match(legacy, /# TYPE harper_a_b_c_9_total counter/);
		assert.strictEqual(value(parse(legacy), 'harper_a_b_c_9_total', labels), 15);
	});

	it('keeps the latest gauges and replaces live byThread contributions, including a missing zero', async () => {
		const gauge = { metric: 'mqtt-connections', byThread: true, connections: 4 };
		const read = async () => value(parse(await scrape(metrics)), 'harper_mqtt_connections_connections');
		metrics.report(1, [gauge], live);
		metrics.report(2, [gauge], live);
		assert.strictEqual(await read(), 8);
		metrics.report(1, [{ ...gauge, connections: 1 }], live);
		assert.strictEqual(await read(), 5);
		metrics.report(2, [], live);
		assert.strictEqual(await read(), 1);
		metrics.removeThread(1);
		metrics.report(1, [gauge, { metric: 'sent', count: 1 }], () => true);
		assert.strictEqual(await read(), 0);
		assert.strictEqual(value(parse(await scrape(metrics)), 'harper_sent_total'), 1);
	});

	it('reduces live peaks and means, counts process RSS once and removes even a large gauge exactly', async () => {
		const report = (id, delay, heapUsed) =>
			metrics.report(
				id,
				[
					{ metric: 'event-loop-delay', perThread: true, maxDelay: delay, mean: delay },
					{ metric: 'utilization', utilization: delay / 1000 },
					{ metric: 'memory', byThread: true, heapUsed, rss: 500 },
				],
				live
			);
		report(1, 500, 1e16);
		report(2, 2, 1);
		const all = parse(await scrape(metrics));
		assert.strictEqual(value(all, 'harper_event_loop_delay_maxDelay_seconds'), 0.5);
		assert.strictEqual(value(all, 'harper_event_loop_delay_mean_seconds'), 0.251);
		assert.strictEqual(value(all, 'harper_utilization_utilization_ratio'), 0.251);
		assert.strictEqual(value(all, 'harper_memory_rss_bytes'), 500);
		metrics.removeThread(1);
		const survivor = parse(await scrape(metrics));
		assert.strictEqual(value(survivor, 'harper_event_loop_delay_maxDelay_seconds'), 0.002);
		assert.strictEqual(value(survivor, 'harper_memory_heapUsed_bytes'), 1);
	});

	it('keeps accumulated values finite and counts each addition it skips', async () => {
		const row = { metric: 'burst', count: 1, total: Number.MAX_VALUE };
		metrics.report(1, [row], live);
		metrics.report(2, [row], live);
		const histogram = { ...sampled({ metric: 'duration' }, [1]), mean: Number.MAX_VALUE };
		metrics.report(1, [histogram, histogram], live);
		const text = await scrape(metrics);
		assert.doesNotMatch(text, / Infinity/);
		const families = parse(text);
		assert.strictEqual(value(families, 'harper_burst_total'), 2);
		assert.strictEqual(value(families, 'harper_duration_seconds_count'), 1);
		assert.strictEqual(value(families, 'harper_metrics_dropped_total'), 2);
	});

	it('retains sparse full-text readings until an update, exit or telemetry disable', async () => {
		const row = { metric: 'fulltext', perThread: true, cumulative: true, activeHandles: 1, native_apiVersion: 1 };
		const read = async () => value(parse(await scrape(metrics)), 'harper_fulltext_activeHandles');
		metrics.report(1, [row], live);
		metrics.report(1, [], live);
		assert.strictEqual(await read(), 1);
		assert.strictEqual(value(parse(await scrape(metrics)), 'harper_fulltext_native_apiVersion'), 1);
		metrics.report(1, [{ metric: 'fulltext', perThread: true, activeHandles: 0, closingHandles: 1 }], live);
		assert.strictEqual(value(parse(await scrape(metrics)), 'harper_fulltext_native_apiVersion'), 0);
		assert.strictEqual(await read(), 0);
		assert.strictEqual(value(parse(await scrape(metrics)), 'harper_fulltext_closingHandles'), 0);
		metrics.report(2, [row], live);
		assert.strictEqual(await read(), 1);
		metrics.removeThread(2);
		assert.strictEqual(await read(), 0);
		metrics.report(1, [row], live);
		metrics.report(2, [row], live);
		assert.strictEqual(await read(), 1);
		metrics.clearFullText();
		assert.strictEqual(await read(), 0);
	});

	it('keeps a live overflow reading when another full-text index closes', async () => {
		const index = { metric: 'fulltext', perThread: true, activeHandles: 4, path: 'x'.repeat(257) };
		const closed = { ...index, activeHandles: 0, path: 'y'.repeat(257) };
		for (const rows of [[index, closed], [closed, index], [closed]]) {
			metrics.report(1, rows, live);
			assert.strictEqual(value(parse(await scrape(metrics)), 'harper_fulltext_activeHandles', { index: '(other)' }), 4);
		}
	});

	it('retires absent storage gauges after the collection completes and keeps their counters', async () => {
		metrics.beginCollection();
		metrics.collect({ metric: 'disk', database: 'old', size: 2, writes: 4 }, ['writes']);
		metrics.endCollection();
		metrics.beginCollection();
		assert.match(await scrape(metrics), /harper_disk_size\{path="old"\} 2/);
		metrics.endCollection();
		const text = await scrape(metrics);
		assert.doesNotMatch(text, /harper_disk_size/);
		assert.match(text, /harper_disk_writes_total\{path="old"\} 4/);
	});

	it('keeps database paths distinct and adds only the delta fields of main-only rows', async () => {
		const row = { metric: 'rocksdb-stats', database: 'one', bytesRead: 7, blockCacheUsage: 15 };
		metrics.collect(row, ['bytesRead']);
		metrics.collect({ ...row, database: 'two' }, ['bytesRead']);
		metrics.collect({ ...row, blockCacheUsage: 1 }, ['bytesRead']);
		metrics.collect({ ...row, database: 'a.b', table: 'c', blockCacheUsage: 2 });
		metrics.collect({ ...row, database: 'a', table: 'b.c', blockCacheUsage: 3 });
		const families = parse(await scrape(metrics));
		const cache = 'harper_rocksdb_stats_blockCacheUsage_bytes';
		assert.strictEqual(value(families, 'harper_rocksdb_stats_bytesRead_bytes_total', { database: 'one' }), 14);
		assert.strictEqual(value(families, cache, { database: 'one' }), 1);
		assert.strictEqual(value(families, cache, { database: 'two' }), 15);
		assert.strictEqual(value(families, cache, { database: 'a.b', table: 'c' }), 2);
		assert.strictEqual(value(families, cache, { database: 'a', table: 'b.c' }), 3);
	});

	it('projects reported buckets at inclusive powers of four, in exact seconds', async () => {
		const row = sampled({ metric: 'duration' }, [0, 1 / 64, 4, 4, 4, 4.01, 2 ** 20, 2 ** 21]);
		for (const multiple of [1, 2]) {
			metrics.report(
				multiple,
				[row, { ...row, mean: Infinity }, { ...row, histogram: { total: 1, min: 1, max: 0 } }],
				live
			);
			const families = parse(await scrape(metrics));
			const family = families.find((family) => family.name === 'harper_duration_seconds');
			assert.strictEqual(family.type, 'histogram');
			assert.strictEqual(family.unit, 'seconds');
			const buckets = family.samples.filter((sample) => sample.name.endsWith('_bucket'));
			assert.deepStrictEqual(
				buckets.map((sample) => sample.labels.get('le')),
				[
					'0.000015625',
					'0.0000625',
					'0.00025',
					'0.001',
					'0.004',
					'0.016',
					'0.064',
					'0.256',
					'1.024',
					'4.096',
					'16.384',
					'65.536',
					'262.144',
					'1048.576',
					'+Inf',
				]
			);
			assert.deepStrictEqual(
				buckets.map((sample) => sample.value),
				[2, 2, 2, 2, 5, 6, 6, 6, 6, 6, 6, 6, 6, 7, 8].map((count) => count * multiple)
			);
			assert.strictEqual(value(families, 'harper_duration_seconds_count'), buckets.at(-1).value);
			assert.strictEqual(value(families, 'harper_duration_seconds_sum'), (row.mean * row.count * multiple) / 1000);
		}
	});

	it('pins series and never moves old counts or buckets into or out of (other)', async () => {
		const rows = Array.from({ length: MAX_METRIC_SERIES }, (_, i) => ({
			metric: 'count',
			path: String(i),
			count: 1,
		}));
		metrics.report(1, rows, live);
		metrics.report(
			1,
			rows.map(({ path }) => sampled({ metric: 'cost', path }, [1])),
			live
		);
		const late = { metric: 'count', path: 'late', method: 'GET', count: 50 };
		const elapsed = sampled({ metric: 'cost', path: 'late' }, [1]);
		for (const multiple of [1, 2]) {
			metrics.report(1, [late, rows[0], elapsed], live);
			const families = parse(await scrape(metrics));
			assert.strictEqual(value(families, 'harper_count_total', { path: '0' }), 1 + multiple);
			assert.strictEqual(value(families, 'harper_count_total', { path: '(other)' }), 50 * multiple);
			assert.strictEqual(value(families, 'harper_cost_bucket', { path: '(other)', le: '1.0' }), multiple);
			assert.strictEqual(
				samples(families).filter((s) => s.name === 'harper_count_total').length,
				MAX_METRIC_SERIES + 1
			);
		}
	});

	it('charges each measure to the process limit and keeps collecting known and overflow points', async () => {
		const rows = Array.from({ length: MAX_SCRAPE_SERIES / 2 }, (_, i) => ({
			metric: 'hit' + Math.floor(i / MAX_METRIC_SERIES),
			path: String(i),
			count: 1,
			total: 1,
		}));
		metrics.report(1, rows, live);
		const late = { ...rows.at(-1), path: 'late' };
		for (const multiple of [1, 2]) {
			metrics.beginCollection();
			metrics.collect({ metric: 'database-size', database: 'a', size: 20 / multiple });
			metrics.collect({ metric: 'database-size', database: 'b', size: 1 });
			metrics.report(2, [rows[0], late, { metric: 'new', count: 3 }], live);
			const families = parse(await scrape(metrics));
			assert.strictEqual(value(families, 'harper_database_size_size_bytes', { database: '(other)' }), 20 / multiple);
			assert.strictEqual(value(families, 'harper_hit0_total', { path: '0' }), 1 + multiple);
			assert.strictEqual(value(families, 'harper_' + late.metric + '_sum_total', { path: '(other)' }), multiple);
			assert.strictEqual(value(families, 'harper_new_total', { path: '(other)' }), 3 * multiple);
			assert.strictEqual(value(families, 'harper_metrics_dropped_total'), 0);
		}
	});

	it('keeps paired counters together with one point left', async () => {
		const rows = Array.from({ length: MAX_SCRAPE_SERIES - 1 }, (_, i) => ({
			metric: 'metric' + Math.floor(i / MAX_METRIC_SERIES),
			path: String(i),
			count: 1,
		}));
		metrics.report(1, rows, live);
		const event = { metric: 'success', path: 'p', count: 4, total: 3 };
		metrics.collect({ metric: 'disk', database: 'db', size: 100, logSize: 20 });
		metrics.report(2, [event, rows[0], event, { metric: 'success', path: 'p', count: 2 }], live);
		metrics.report(2, [{ ...rows[0], newA: 1, newB: 1 }], live);
		metrics.report(
			2,
			[
				{ metric: 'final', count: 1 },
				{ metric: 'final', count: 1, total: 1 },
			],
			live
		);
		const result = parse(await scrape(metrics));
		assert.strictEqual(value(result, 'harper_disk_size', { path: '(other)' }), 100);
		assert.strictEqual(value(result, 'harper_disk_logSize', { path: '(other)' }), 20);
		assert.strictEqual(value(result, 'harper_final_total'), 2);
		assert.strictEqual(value(result, 'harper_metrics_dropped_total'), 3);
		assert.strictEqual(value(result, 'harper_metric0_total', { path: '0' }), 3);
		assert.strictEqual(value(result, 'harper_success_total', { path: '(other)' }), 10);
		assert.strictEqual(value(result, 'harper_success_sum_total', { path: '(other)' }), 6);
	});

	it('leaves capacity for unrelated metrics after invalid and empty reports', async () => {
		for (const fields of [{ ...sampled({}, [1]), mean: NaN }, { path: 'empty' }]) {
			const fresh = new Metrics(() => true);
			const rows = Array.from({ length: MAX_METRICS }, (_, i) => ({ metric: 'bad' + i, ...fields }));
			fresh.report(1, rows, live);
			fresh.report(
				1,
				[
					{ metric: 'unrelated', count: 1 },
					{ 'metric': 'collisions', 'a.b': 5, 'a-b': 3 },
				],
				live
			);
			const result = parse(await scrape(fresh));
			assert.strictEqual(value(result, 'harper_unrelated_total'), 1);
			assert.strictEqual(value(result, 'harper_collisions_a_b'), 5);
			assert.strictEqual(value(result, 'harper_metrics_dropped_total'), 0);
		}
	});

	it('folds a whole report before the call returns, however large, so the next scrape reflects it', async () => {
		const rows = [{ metric: 'once', count: 1 }];
		assert.strictEqual(metrics.report(1, new Array(200_000).fill({ metric: 'burst', count: 1 }), live), undefined);
		assert.strictEqual(metrics.report(2, rows, live), undefined);
		rows.push({ metric: 'later', count: 1 });
		const families = parse(await scrape(metrics));
		assert.strictEqual(value(families, 'harper_burst_total'), 200_000);
		assert.strictEqual(value(families, 'harper_once_total'), 1);
		assert.strictEqual(value(families, 'harper_later_total'), undefined);
		assert.strictEqual(value(families, 'harper_metrics_dropped_total'), 0);
	});

	it('refuses a new pair together at the last family slot and still updates existing points', async () => {
		const rows = Array.from({ length: MAX_METRICS - 1 }, (_, i) => ({ metric: 'used' + i, count: 1 }));
		metrics.report(1, rows, live);
		const pair = { metric: 'success', path: 'p', count: 4, total: 3 };
		metrics.report(1, [pair, pair, { 'metric': 'single', 'a.b': 5, 'a-b': 3 }, rows[0]], live);
		const text = await scrape(metrics);
		assert.doesNotMatch(text, /harper_success/);
		assert.match(text, /harper_single_a_b 5\n/);
		assert.match(text, /harper_used0_total 2\n/);
		assert.match(text, /harper_metrics_dropped_total 4\n/);
	});

	it('keeps admitted operations named across a registration gap during worker replacement', async () => {
		const registrations = new Set(['serve']);
		const totals = new Metrics((name) => registrations.has(name));
		const row = { metric: 'calls', type: 'operation', path: 'serve', count: 1 };
		totals.report(1, [row], live);
		registrations.clear();
		totals.removeThread(1);
		totals.report(1, [row, { ...row, path: 'unknown', count: 5 }], () => true);
		registrations.add('serve');
		totals.report(2, [row], live);
		const result = parse(await scrape(totals));
		assert.strictEqual(value(result, 'harper_calls_total', { path: 'serve', type: 'operation' }), 3);
		assert.strictEqual(value(result, 'harper_calls_total', { path: '(other)' }), 5);
	});

	it('leaves rejected names and family capacity available to other metrics', async () => {
		const rows = Array.from({ length: MAX_SCRAPE_SERIES }, (_, i) => ({
			metric: 'hit' + Math.floor(i / MAX_METRIC_SERIES),
			path: String(i),
			count: 1,
		}));
		metrics.report(1, rows, live);
		const fields = Array.from({ length: MAX_METRICS }, (_, i) => ({ metric: 'hit0', path: '0', ['late' + i]: 1 }));
		metrics.report(1, fields, live);
		metrics.report(
			2,
			[
				{ metric: 'hit0_late0', count: 4 },
				{ metric: 'other', count: 2 },
			],
			live
		);
		const result = parse(await scrape(metrics));
		assert.strictEqual(value(result, 'harper_hit0_late0_total', { path: '(other)' }), 4);
		assert.strictEqual(value(result, 'harper_other_total', { path: '(other)' }), 2);
		assert.strictEqual(value(result, 'harper_metrics_dropped_total'), MAX_METRICS);
	});

	it('uses the last named slot after a per-metric overflow and a refused field group', async () => {
		const rows = Array.from({ length: MAX_SCRAPE_SERIES - 1 }, (_, i) => ({
			metric: 'filled' + Math.floor(i / MAX_METRIC_SERIES),
			path: String(i),
			count: 1,
		}));
		metrics.report(1, rows, live);
		metrics.report(
			1,
			[
				{ metric: 'filled0', path: 'excess', count: 1, total: 1 },
				{ ...rows[0], extraA: 1, extraB: 1 },
				{ ...rows[0], 'total': -2, 'a.b': 5, 'a-b': 3 },
			],
			live
		);
		const result = parse(await scrape(metrics));
		assert.strictEqual(value(result, 'harper_filled0_sum_total', { path: '(other)' }), 1);
		assert.strictEqual(value(result, 'harper_filled0_a_b', { path: '0' }), 5);
		assert.strictEqual(value(result, 'harper_metrics_dropped_total'), 2);
	});

	it('counts rejected measurements after the family limit without losing existing counters', async () => {
		const rows = Array.from({ length: MAX_METRICS }, (_, i) => ({ metric: 'action' + i, count: 1 }));
		metrics.report(1, rows, live);
		for (const multiple of [1, 2]) {
			metrics.report(2, [rows[0], { metric: 'late', count: 5 }], live);
			const text = await scrape(metrics, multiple === 1 ? 'prometheus' : 'openmetrics');
			assert.doesNotMatch(text, /harper_late/);
			assert.match(text, new RegExp('\nharper_metrics_dropped_total ' + multiple + '\n'));
			assert.match(text, new RegExp('\nharper_action0_total ' + (1 + multiple) + '\n'));
		}
	});

	it('bounds unknown operations and emits unique families even after sanitization and suffix expansion', async () => {
		metrics.report(
			1,
			[
				{ metric: 'one.two', count: 3, path: 'unknown', type: 'operation' },
				{ metric: 'one.two', count: 1, path: 'describe_all', type: 'operation' },
				{ metric: 'one-two', count: 20 },
				{ metric: 'one_two_total', count: 20 },
				{ metric: 'build', count: 20 },
				{ metric: 'success', count: 3, path: 'p', method: 'UNSUPPORTED' },
				{ metric: 'success', count: 4, path: 'p', method: 'GET' },
			],
			live
		);
		const text = await scrape(metrics);
		assert.doesNotMatch(text, /unknown| 20\n/);
		assert.strictEqual(value(parse(text), 'harper_one_two_total', { path: '(other)' }), 3);
		assert.strictEqual(value(parse(text), 'harper_one_two_total', { path: 'describe_all', type: 'operation' }), 1);
		assert.strictEqual(value(parse(text), 'harper_success_total', { path: '(other)' }), 3);
		assert.strictEqual(value(parse(text), 'harper_success_total', { path: 'p', method: 'GET' }), 4);
	});

	it('negotiates the two versioned text formats using quality and specificity', () => {
		assert.strictEqual(metricsContentType().format, 'openmetrics');
		assert.strictEqual(metricsContentType(' ').format, 'openmetrics');
		assert.strictEqual(metricsContentType('text/*').format, 'prometheus');
		assert.strictEqual(
			metricsContentType('text/plain;q=0, text/*;version=0.0.4;q=1, application/openmetrics-text;q=0.1').format,
			'openmetrics'
		);
		assert.strictEqual(metricsContentType('text/plain, */*').format, 'prometheus');
		assert.strictEqual(metricsContentType('application/openmetrics-text;q=0, */*').format, 'prometheus');
		assert.strictEqual(
			metricsContentType('application/openmetrics-text;version=0.0.1, text/plain; version=0.0.4').format,
			'prometheus'
		);
		assert.strictEqual(
			metricsContentType('text/plain;q=0.6,application/openmetrics-text;version=1.0.0;q=0.8,*/*;q=0.1').format,
			'openmetrics'
		);
		assert.throws(() => metricsContentType('application/json,text/plain;q=0'), { statusCode: 406 });
	});

	it('stops a cancelled iterator without ending another scrape', async () => {
		metrics.report(1, [{ metric: 'served', count: 4 }], live);
		const cancelled = metrics.scrape('openmetrics')[Symbol.asyncIterator]();
		const other = scrape(metrics);
		const first = cancelled.next();
		const queued = cancelled.next();
		await cancelled.return();
		assert.strictEqual((await first).done, false);
		assert.strictEqual((await queued).done, true);
		assert.strictEqual((await cancelled.next()).done, true);
		assert.match(await other, /harper_served_total 4\n# EOF\n$/);
	});
});
