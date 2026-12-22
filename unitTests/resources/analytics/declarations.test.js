'use strict';

const assert = require('node:assert');
const { join } = require('node:path');
const { Worker } = require('node:worker_threads');
const { parse, samples, value } = require('promtext');
const { Metrics, MAX_METRIC_SERIES } = require('#src/resources/analytics/metrics');
const { binValues } = require('#src/resources/analytics/historyHistogram');
const {
	MetricDeclarations,
	metricDeclarations,
	normalizeDeclaration,
} = require('#src/resources/analytics/declarations');
const { describeAnalytics } = require('#src/resources/analytics/write');
const { startWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../../waitFor.js');

async function scrape(metrics, format = 'openmetrics') {
	let text = '';
	for await (const chunk of metrics.scrape(format)) text += chunk;
	return text;
}
const live = () => false;
// promtext's value() matches a label subset; a response point is identified by all of its labels
function exactly(families, name, labels) {
	const keys = Object.keys(labels);
	const found = samples(families).filter(
		(sample) =>
			sample.name === name &&
			sample.labels.size === keys.length &&
			keys.every((key) => sample.labels.get(key) === labels[key])
	);
	assert.strictEqual(found.length, 1, JSON.stringify(labels));
	return found[0].value;
}
const histogram = (metric, values, labels) => {
	const total = values.reduce((sum, entry) => sum + entry, 0);
	return {
		metric,
		count: values.length,
		mean: total / values.length,
		histogram: binValues(Float32Array.from(values), total),
		...labels,
	};
};
function declared(entries, warn = () => {}) {
	const declarations = new MetricDeclarations(warn);
	for (const [metric, declaration] of Object.entries(entries))
		assert.strictEqual(declarations.declare(metric, normalizeDeclaration(metric, declaration)), true);
	return declarations;
}

describe('analytics metric declarations', () => {
	it('rejects invalid, reserved and duplicate label names and malformed declarations', () => {
		const invalid = [
			['m', { labels: { path: '1queue' } }, /must match/],
			['m', { labels: { path: 'a-b' } }, /must match/],
			['m', { labels: { path: 'x'.repeat(33) } }, /at most 32/],
			['m', { labels: { path: 'le' } }, /'le' is reserved/],
			['m', { labels: { method: 'quantile' } }, /'quantile' is reserved/],
			['m', { labels: { type: '__name' } }, /'__name' is reserved/],
			['m', { labels: { path: 'queue', method: 'queue' } }, /distinct/],
			['m', { labels: { path: 'method' } }, /distinct/],
			['m', { labels: { status: 'code' } }, /not 'status'/],
			['m', { labels: [] }, /labels must be an object/],
			['m', { unit: 'minutes' }, /unit must be/],
			['m', { unit: 'microseconds' }, /unit must be/],
			['m', { description: '' }, /description/],
			['m', { description: 'two\nlines' }, /description/],
			['m', { description: '\ud800' }, /description/],
			['m', { help: 'x' }, /unknown property 'help'/],
			['m', null, /must be an object/],
			['', {}, /metric must be/],
			['response_200', {}, /built in/],
		];
		for (const [metric, declaration, message] of invalid) {
			assert.throws(
				() => normalizeDeclaration(metric, declaration),
				(error) => {
					assert.ok(error instanceof TypeError, String(error));
					assert.match(error.message, message);
					return true;
				}
			);
		}
		// thrown, not a rejected promise, so a component fails at load
		assert.throws(() => describeAnalytics('m', { labels: { path: 'le' } }), TypeError);

		const normalized = normalizeDeclaration('m', { labels: { path: 'path', method: 'verb' }, unit: 'seconds' });
		assert.deepStrictEqual(normalized.declaration, { labels: { method: 'verb' }, unit: 'seconds' });
		assert.deepStrictEqual(normalized.labelNames, ['path', 'verb', 'type']);
		assert.strictEqual(normalized.key, normalizeDeclaration('m', { labels: { method: 'verb' }, unit: 'seconds' }).key);
	});

	it('keeps the first declaration, warns once on a conflict and refuses a declaration after admission', async () => {
		const warnings = [];
		const job = { labels: { path: 'queue' }, unit: 'milliseconds', description: 'Job time.' };
		const declarations = declared({ job }, (message) => warnings.push(message));
		const metrics = new Metrics(live, declarations);
		await metrics.report(1, [histogram('job', [4], { path: 'q' }), { metric: 'late', path: 'a', count: 1 }], live);

		assert.strictEqual(declarations.declare('job', normalizeDeclaration('job', { ...job }), metrics), true);
		const conflict = normalizeDeclaration('job', { labels: { path: 'lane' } });
		assert.strictEqual(declarations.declare('job', conflict), false);
		assert.strictEqual(declarations.declare('job', conflict), false);
		assert.strictEqual(warnings.length, 1);
		assert.strictEqual(declarations.declare('duration', normalizeDeclaration('duration', { unit: 'seconds' })), false);
		assert.strictEqual(warnings.length, 2);
		const late = normalizeDeclaration('late', { labels: { path: 'lane' } });
		assert.strictEqual(metrics.admitted('late'), true);
		assert.strictEqual(declarations.declare('late', late, metrics), false);
		assert.strictEqual(declarations.declare('late', late, metrics), false);
		assert.strictEqual(warnings.length, 3);
		assert.match(warnings[2], /after a restart/);

		await metrics.report(1, [histogram('job', [4], { path: 'q' }), { metric: 'late', path: 'a', count: 1 }], live);
		const families = parse(await scrape(metrics));
		assert.strictEqual(value(families, 'harper_job_seconds_count', { queue: 'q' }), 2);
		assert.strictEqual(value(families, 'harper_job_seconds_sum', { queue: 'q' }), 0.008);
		assert.strictEqual(value(families, 'harper_late_total', { path: 'a' }), 2);
	});

	it('leaves out a metric whose unit-suffixed name another family writes, warning once', async () => {
		const warnings = [];
		const declarations = declared({}, (message) => warnings.push(message));
		const metrics = new Metrics(live, declarations);
		await metrics.report(1, [histogram('lag_seconds', [1])], live);
		const colliding = [
			['memory_heapUsed', { unit: 'bytes' }, 'harper_memory_heapUsed_bytes'],
			['process-start-time', { unit: 'seconds' }, 'harper_process_start_time_seconds'],
			['lag', { unit: 'milliseconds' }, 'harper_lag_seconds'],
		];
		for (const [metric, declaration] of colliding)
			assert.strictEqual(declarations.declare(metric, normalizeDeclaration(metric, declaration), metrics), true);
		for (let i = 0; i < 2; i++)
			await metrics.report(
				1,
				[...colliding.map(([metric]) => histogram(metric, [2])), histogram('lag_seconds', [1])],
				live
			);
		assert.deepStrictEqual(
			warnings.map((warning) => warning.match(/writes (\S+)/)[1]),
			colliding.map(([, , name]) => name)
		);
		const text = await scrape(metrics);
		assert.strictEqual(value(parse(text), 'harper_lag_seconds_count'), 3);
		assert.doesNotMatch(text, /harper_memory_heapUsed_bytes|harper_process_start_time_seconds_(count|bucket)/);

		// a built-in declared at run time, as Harper Pro's are, reserves its names too
		declarations.declare('cpu-usage', normalizeDeclaration('cpu-usage', { unit: 'seconds' }), metrics, 'histogram');
		await metrics.report(1, [histogram('cpu_usage_seconds', [1]), histogram('cpu-usage', [2])], live);
		const reserved = parse(await scrape(metrics));
		assert.strictEqual(value(reserved, 'harper_cpu_usage_seconds_sum'), 2);
		assert.match(warnings.at(-1), /'cpu_usage_seconds' .* writes harper_cpu_usage_seconds/);
		warnings.pop();
		// a component's identical declaration made first does not keep the built-in from reserving its names
		const gpu = normalizeDeclaration('gpu-usage', { unit: 'seconds' });
		assert.strictEqual(declarations.declare('gpu-usage', gpu, metrics), true);
		assert.strictEqual(declarations.declare('gpu-usage', gpu, metrics, 'histogram'), true);
		await metrics.report(1, [histogram('gpu_usage_seconds', [1])], live);
		assert.doesNotMatch(await scrape(metrics), /harper_gpu_usage_seconds_bucket/);
		assert.match(warnings.pop(), /'gpu_usage_seconds' .* writes harper_gpu_usage_seconds/);
		// a different one made first stays in effect, and the built-in reserves the names it gives
		for (const [metric, first, reserves] of [
			['replication-latency', { unit: 'seconds' }, true],
			['decode-latency', { labels: { path: 'node' } }, false],
		]) {
			assert.strictEqual(declarations.declare(metric, normalizeDeclaration(metric, first), metrics), true);
			const builtIn = normalizeDeclaration(metric, { unit: 'milliseconds' });
			assert.strictEqual(declarations.declare(metric, builtIn, metrics, 'histogram'), false);
			assert.match(warnings.pop(), /keeps its first declaration/);
			const custom = metric.replace('-', '_') + '_seconds';
			await metrics.report(1, [histogram(custom, [1])], live);
			assert.strictEqual(/harper_\w+_latency_seconds_bucket/.test(await scrape(metrics)), !reserves, metric);
			if (reserves) assert.match(warnings.pop(), new RegExp(`'${custom}' .* writes harper_${custom}`));
		}

		// only the family that collides is left out, and the warning names it
		await metrics.report(1, [{ metric: 'process-start-time_seconds', count: 2, total: 1 }], live);
		assert.strictEqual(value(parse(await scrape(metrics)), 'harper_process_start_time_seconds_sum_total'), 1);
		assert.match(warnings.pop(), /'process-start-time_seconds' has no harper_process_start_time_seconds on/);

		// a built-in measure is a counter or a gauge, so it reserves none of a histogram's sample names
		await metrics.report(1, [{ metric: 'memory_heapUsed_bytes_count', path: 'a', count: 1 }], live);
		assert.strictEqual(
			value(parse(await scrape(metrics)), 'harper_memory_heapUsed_bytes_count_total', { path: 'a' }),
			1
		);
		assert.strictEqual(warnings.length, colliding.length);
	});

	it('leaves out rows of a built-in reported in a shape Harper does not record it in', async () => {
		const warnings = [];
		const declarations = declared({}, (message) => warnings.push(message));
		const sampled = normalizeDeclaration('sampled-time', { unit: 'milliseconds' });
		declarations.declare('sampled-time', sampled, undefined, 'sum');
		const metrics = new Metrics(live, declarations);
		await metrics.report(
			1,
			[
				{ metric: 'duration', path: 'a', count: 1, total: 1 },
				{ metric: 'db-read', path: 't', count: 1, total: 1 },
				histogram('sampled-time', [5]),
				{ metric: 'sampled-time', sum: 3 },
				{ metric: 'sampled-time', count: 1, total: -1, sum: 3 },
				{ metric: 'sampled-time', count: 1, total: null, sum: 3 },
				// a unitless built-in histogram reserves its names too
				{ metric: 'db_write', count: 1, total: 1 },
				histogram('sampled_time_seconds', [5]),
				// a sum built-in also reserves its count
				{ metric: 'sampled_time', count: 9, total: 9 },
			],
			live
		);
		await metrics.report(
			1,
			[
				histogram('duration', [2000]),
				histogram('db-read', [7], { path: 't' }),
				histogram('db-write', [3], { path: 't' }),
				{ metric: 'sampled-time', count: 1, total: 1500 },
			],
			live
		);
		const text = await scrape(metrics);
		assert.strictEqual(value(parse(text), 'harper_duration_seconds_sum'), 2);
		assert.strictEqual(value(parse(text), 'harper_db_read_sum', { table: 't' }), 7);
		assert.strictEqual(value(parse(text), 'harper_db_write_sum', { table: 't' }), 3);
		assert.strictEqual(value(parse(text), 'harper_sampled_time_total'), 1);
		assert.strictEqual(value(parse(text), 'harper_sampled_time_sum_seconds_total'), 1.5);
		// a sum built-in reserves no histogram names
		assert.strictEqual(value(parse(text), 'harper_sampled_time_seconds_count'), 1);
		assert.doesNotMatch(
			text,
			/harper_duration_total|harper_sampled_time_seconds_bucket\{le="0.004"|harper_sampled_time_sum \d/
		);
		assert.deepStrictEqual(
			warnings.map((warning) => warning.match(/^Analytics metric '([\w-]+)'/)[1]),
			// both of the db_write row's families collide
			['duration', 'db-read', 'sampled-time', 'db_write', 'db_write', 'sampled_time']
		);

		// a built-in reserves no family another metric already writes any name of
		await metrics.report(1, [{ metric: 'busy_seconds', count: 1, total: 1 }], live);
		declarations.declare('busy', normalizeDeclaration('busy', { unit: 'seconds' }), metrics, 'histogram');
		await metrics.report(1, [{ metric: 'busy_seconds_count', count: 2, total: 2 }], live);
		assert.strictEqual(value(parse(await scrape(metrics)), 'harper_busy_seconds_count_total'), 2);

		// a built-in declared after /metrics reported the metric reserves nothing and fixes no shape
		await metrics.report(1, [{ metric: 'late-time', count: 1, total: 1 }], live);
		const late = normalizeDeclaration('late-time', { unit: 'seconds' });
		assert.strictEqual(declarations.declare('late-time', late, metrics, 'histogram'), false);
		await metrics.report(1, [{ metric: 'late-time', count: 1, total: 1 }, histogram('late_time_seconds', [1])], live);
		const after = parse(await scrape(metrics));
		assert.strictEqual(value(after, 'harper_late_time_total'), 2);
		assert.strictEqual(value(after, 'harper_late_time_seconds_count'), 1);
	});

	it('keeps a built-in without a unit when a component records numbers under its name first', async () => {
		const warnings = [];
		const metrics = new Metrics(
			live,
			declared({}, (message) => warnings.push(message))
		);
		const counts = [
			'cache-hit',
			'connection',
			'connections',
			'decode-missing-structure',
			'mqtt-backpressure',
			'mqtt-disconnect',
			'mqtt-refused',
			'service-unavailable',
			'subscription-overflow',
			'success',
			'tls-reused',
		];
		const gauges = [
			['memory', 'heapUsed', 'harper_memory_heapUsed_bytes'],
			['utilization', 'idle', 'harper_utilization_idle_seconds'],
			['event-loop-delay', 'maxDelay', 'harper_event_loop_delay_maxDelay_seconds'],
			['write-transaction-queue-depth', 'depth', 'harper_write_transaction_queue_depth_depth'],
			['read-transaction-queue-depth', 'depth', 'harper_read_transaction_queue_depth_depth'],
			['ws-connections', 'connections', 'harper_ws_connections_connections'],
			['mqtt-connections', 'connections', 'harper_mqtt_connections_connections'],
			['mqtt-subscriptions', 'subscriptions', 'harper_mqtt_subscriptions_subscriptions'],
			['mqtt-backlog', 'messages', 'harper_mqtt_backlog_messages'],
			['mqtt-backlog-peak', 'messages', 'harper_mqtt_backlog_peak_messages'],
		];
		const names = [...counts, ...gauges.map(([metric]) => metric)];
		metrics.report(
			1,
			names.map((metric) => histogram(metric, [5])),
			live
		);
		metrics.report(
			1,
			[
				...counts.map((metric) => ({ metric, count: 2, total: 1 })),
				...gauges.map(([metric, field]) => ({ metric, byThread: true, [field]: 3000 })),
			],
			live
		);
		const text = await scrape(metrics);
		const families = parse(text);
		for (const metric of counts)
			assert.strictEqual(value(families, `harper_${metric.replaceAll('-', '_')}_total`), 2, metric);
		for (const [metric, , name] of gauges)
			assert.strictEqual(value(families, name), name.endsWith('_seconds') ? 3 : 3000, metric);
		assert.doesNotMatch(text, /_bucket/);
		assert.deepStrictEqual(
			warnings.map((warning) => warning.match(/^Analytics metric '([\w-]+)'/)[1]).sort(),
			names.sort()
		);

		const aliased = new Metrics(live, new MetricDeclarations(() => {}));
		aliased.report(1, [histogram('cache_hit', [5]), histogram('mqtt_backlog_queued', [5])], live);
		aliased.report(
			1,
			[
				{ metric: 'cache-hit', count: 2, total: 1 },
				{ metric: 'mqtt-backlog', byThread: true, queued: 7 },
				{ metric: 'mqtt_backlog', count: 3, total: 1 },
			],
			live
		);
		const after = await scrape(aliased);
		assert.strictEqual(value(parse(after), 'harper_cache_hit_total'), 2);
		assert.strictEqual(value(parse(after), 'harper_mqtt_backlog_queued'), 7);
		assert.strictEqual(value(parse(after), 'harper_mqtt_backlog_total'), 3, 'a name no built-in writes stays free');
		assert.doesNotMatch(after, /_bucket/);
	});

	it('keeps a callback gauge named sum in recorded units, and gives the connections snapshot no sum', async () => {
		const metrics = new Metrics(live, declared({ wait: { unit: 'milliseconds' } }));
		const ws = { path: '/ws', method: 'connect', type: 'ws' };
		await metrics.report(
			1,
			[
				{ metric: 'wait', path: 'p', sum: 1500 },
				{ metric: 'connections', ...ws, count: 2, total: 7 },
			],
			live
		);
		const text = await scrape(metrics);
		assert.strictEqual(value(parse(text), 'harper_wait_sum', { path: 'p' }), 1500);
		assert.strictEqual(value(parse(text), 'harper_connections_total', ws), 2);
		assert.doesNotMatch(text, /harper_wait_sum_seconds|harper_connections_sum/);
	});

	it('renders declared label names, units and descriptions in both text formats', async () => {
		const metrics = new Metrics(
			live,
			declared({
				job: {
					labels: { path: 'queue', method: 'outcome' },
					unit: 'milliseconds',
					description: 'Time a "job" takes \\ end to end.',
				},
				busy: { unit: 'milliseconds' },
				wait: { unit: 'seconds' },
				payload: { unit: 'bytes' },
			})
		);
		await metrics.report(
			1,
			[
				histogram('job', [1000, 2], { path: 'q', method: 'ok', type: 't' }),
				{ metric: 'busy', count: 3, total: 1500, depth: 4 },
				histogram('wait', [1]),
				histogram('payload', [512]),
				histogram('plain', [3]),
			],
			live
		);
		const open = await scrape(metrics);
		const plain = await scrape(metrics, 'prometheus');
		for (const [text, format] of [
			[open, 'openmetrics'],
			[plain, 'prometheus'],
		]) {
			const families = parse(text);
			const job = { queue: 'q', outcome: 'ok', type: 't' };
			assert.strictEqual(value(families, 'harper_job_seconds_bucket', { ...job, le: '0.001' }), 0, format);
			assert.strictEqual(value(families, 'harper_job_seconds_bucket', { ...job, le: '0.004' }), 1, format);
			assert.strictEqual(value(families, 'harper_job_seconds_bucket', { ...job, le: '1.024' }), 2, format);
			assert.strictEqual(value(families, 'harper_job_seconds_sum', job), 1.002, format);
			assert.strictEqual(value(families, 'harper_busy_total'), 3, format);
			assert.strictEqual(value(families, 'harper_busy_sum_seconds_total'), 1.5, format);
			assert.strictEqual(value(families, 'harper_busy_depth'), 4, format);
			const one = format === 'openmetrics' ? '1.0' : '1';
			assert.strictEqual(value(families, 'harper_wait_seconds_bucket', { le: one }), 1, format);
			assert.strictEqual(value(families, 'harper_payload_bytes_sum'), 512, format);
			assert.strictEqual(value(families, 'harper_plain_bucket', { le: format === 'openmetrics' ? '4.0' : '4' }), 1);
			assert.strictEqual(value(families, 'harper_plain_sum'), 3, format);
		}
		assert.match(open, /\n# HELP harper_job_seconds Time a \\"job\\" takes \\\\ end to end\.\n/);
		assert.match(plain, /\n# HELP harper_job_seconds Time a "job" takes \\\\ end to end\.\n/);
		for (const line of [
			'# UNIT harper_job_seconds seconds',
			'# TYPE harper_busy_sum_seconds counter\n# UNIT harper_busy_sum_seconds seconds',
			'# UNIT harper_payload_bytes bytes',
		])
			assert.ok(open.includes('\n' + line + '\n'), line);
		assert.match(plain, /\n# TYPE harper_busy_sum_seconds_total counter\n/);
		assert.doesNotMatch(plain, /# UNIT/);
		assert.doesNotMatch(open, /# UNIT harper_(plain|busy |busy_depth)/);
		assert.match(open, /\n# HELP harper_plain Harper analytics histogram for plain\.\n/);
	});

	it('keeps built-in unit names and a metric kind, and writes non-finite readings as OpenMetrics values', async () => {
		const metrics = new Metrics(live, declared({ job: { unit: 'milliseconds' }, lag: { unit: 'milliseconds' } }));
		await metrics.report(
			1,
			[
				{ metric: 'duration_seconds', count: 2, total: 1 },
				{ metric: 'duration', seconds: 5 },
				histogram('lag_seconds', [1]),
				histogram('job', [3]),
				// the status label does not count toward the label limit
				{ metric: 'response_200', path: 'x'.repeat(245), count: 1, total: 1 },
				{ metric: 'response_200', path: 'x'.repeat(250), count: 1, total: 1 },
			],
			live
		);
		await metrics.report(
			1,
			[
				histogram('lag', [2]),
				histogram('duration', [8]),
				{ metric: 'job', count: 4, total: 4 },
				{ metric: 'response_500', count: 5, total: 0 },
				{ metric: 'memory', byThread: true, heapUsed: Number.MAX_VALUE },
			],
			live
		);
		await metrics.report(2, [{ metric: 'memory', byThread: true, heapUsed: Number.MAX_VALUE }], live);
		const text = await scrape(metrics);
		const families = parse(text);
		assert.strictEqual(value(families, 'harper_duration_seconds_sum'), 0.008);
		assert.strictEqual(value(families, 'harper_duration_seconds_count'), 1);
		assert.strictEqual(value(families, 'harper_job_seconds_count'), 1);
		// a custom declaration reserves nothing: lag_seconds was admitted first
		assert.strictEqual(value(families, 'harper_lag_seconds_sum'), 1);
		assert.strictEqual(value(families, 'harper_response_total', { path: '(other)', status: '200' }), 1);
		assert.strictEqual(value(families, 'harper_response_total', { path: 'x'.repeat(245), status: '200' }), 1);
		assert.doesNotMatch(
			text,
			/harper_job_(sum_seconds|total)|harper_response_total\{status="500"|harper_duration_seconds \d/
		);
		assert.match(text, /\nharper_memory_heapUsed_bytes \+Inf\n/);
	});

	it('folds every response status into one family with a status label and a cap per status', async () => {
		const metrics = new Metrics(live, new MetricDeclarations(() => {}));
		const rows = Array.from({ length: MAX_METRIC_SERIES }, (_, i) => ({
			metric: 'response_200',
			path: String(i),
			method: 'GET',
			count: 1,
			total: 1,
		}));
		await metrics.report(
			1,
			[
				...rows,
				{ metric: 'response_200', path: 'late', method: 'GET', count: 3, total: 3 },
				{ metric: 'response_404', path: 'late', method: 'GET', count: 2, total: 2 },
				{ metric: 'response_404', count: 1, total: 1 },
				{ metric: 'response_500', path: 'a', method: 'BREW', count: 1, total: 1 },
				histogram('response_200', [5], { path: '0', method: 'GET' }),
				{ metric: 'response', count: 7 },
			],
			live
		);
		for (const format of ['openmetrics', 'prometheus']) {
			const text = await scrape(metrics, format);
			const families = parse(text);
			const family = format === 'openmetrics' ? 'harper_response' : 'harper_response_total';
			const response = families.filter((entry) => entry.name === family);
			assert.strictEqual(response.length, 1, format);
			assert.strictEqual(response[0].type, 'counter');
			const count = (labels) => exactly(families, 'harper_response_total', labels);
			assert.strictEqual(count({ path: '0', method: 'GET', status: '200' }), 1);
			assert.strictEqual(count({ path: '(other)', status: '200' }), 3);
			assert.strictEqual(count({ path: 'late', method: 'GET', status: '404' }), 2);
			assert.strictEqual(count({ status: '404' }), 1);
			assert.strictEqual(count({ path: '(other)', status: '500' }), 1);
			assert.strictEqual(response[0].samples.length, MAX_METRIC_SERIES + 4);
			assert.doesNotMatch(text, /harper_response_(200|404|500|sum|bucket)/);
			assert.ok(!response[0].samples.some((sample) => sample.value === 7));
		}
	});

	it('honours a declaration a worker thread makes, and sends none where main is not listening', async () => {
		const fixture = join(__dirname, 'fixtures/declareWorker.cjs');
		const described = (worker) => {
			let timer;
			return new Promise((resolve, reject) => {
				timer = setTimeout(() => reject(new Error('the worker did not report its declaration')), 20_000);
				worker.on('message', (message) => {
					if (message?.described) resolve();
				});
				worker.once('error', reject);
				worker.once('exit', (code) => reject(new Error(`the worker exited (${code}) before reporting`)));
			}).finally(() => {
				clearTimeout(timer);
				return worker.terminate();
			});
		};
		const unlistened = new Worker(fixture, { workerData: {} });
		const unexpected = [];
		unlistened.on('message', (message) => message?.type && unexpected.push(message.type));
		await described(unlistened);
		assert.deepStrictEqual(unexpected, []);
		assert.strictEqual(metricDeclarations.get('worker-declared'), undefined);

		await described(startWorker(fixture, { name: 'http', autoRestart: false }));
		await waitFor(() => metricDeclarations.get('worker-declared') !== undefined);
		assert.deepStrictEqual(metricDeclarations.get('worker-declared').declaration, {
			labels: { path: 'queue' },
			unit: 'milliseconds',
			description: 'Declared on a worker.',
		});
		const metrics = new Metrics(live, metricDeclarations);
		await metrics.report(1, [histogram('worker-declared', [250], { path: 'q' })], live);
		const text = await scrape(metrics);
		assert.strictEqual(value(parse(text), 'harper_worker_declared_seconds_sum', { queue: 'q' }), 0.25);
		assert.match(text, /\n# HELP harper_worker_declared_seconds Declared on a worker\.\n/);
	});
});
