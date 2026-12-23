'use strict';

require('../../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../../testUtils');
const { waitFor } = require('../../waitFor.js');
const { parse, value } = require('promtext');
const analytics = require('#src/resources/analytics/write');
const { Metrics } = require('#src/resources/analytics/metrics');
const { isActionIndexedForTests: isIndexed } = analytics;

const METRIC_PREFIX = 'record-action-';

// A report carries each action's first spelling, which these tests keep a string: aggregationCycle.test.js
// leaves listeners registered that call startsWith on a reported path.
function summary({ path, method, type, count, mean }) {
	return { path, method, type, count, mean };
}

describe('recordAction', () => {
	const reports = [];
	let removeListener;
	let wasEnabled;

	before(() => {
		setupTestDBPath();
		wasEnabled = analytics.checkAnalyticsEnabled(false);
		removeListener = analytics.addAnalyticsListener((metrics) => {
			if (metrics.some((entry) => entry.metric.startsWith(METRIC_PREFIX))) reports.push(metrics);
		});
	});

	after(() => {
		removeListener();
		analytics.setAnalyticsEnabled(wasEnabled);
	});

	function nextReport(metric, shape = summary) {
		return waitFor(
			() => {
				const index = reports.findIndex((metrics) => metrics.some((entry) => entry.metric === metric));
				if (index < 0) return;
				const [metrics] = reports.splice(index, 1);
				return metrics.filter((entry) => entry.metric === metric).map(shape);
			},
			{ timeout: 10000, message: `a report carried ${metric}` }
		);
	}

	it('aggregates calls that spell the same action differently into one action', async function () {
		this.timeout(30000);
		const metric = METRIC_PREFIX + 'spelling';
		analytics.setAnalyticsEnabled(true);
		for (let round = 0; round < 3; round++) {
			analytics.recordAction(1, metric, '', 'GET');
			analytics.recordAction(2, metric, undefined, 'GET');
			analytics.recordAction(3, metric, null, 'GET');
			analytics.recordAction(4, metric, '9926');
			analytics.recordAction(6, metric, 9926);
		}
		for (const [path, method] of [['', 'GET'], [undefined, 'GET'], [null, 'GET'], ['9926'], [9926]])
			assert.ok(isIndexed(metric, path, method), `${typeof path} ${String(path)} is indexed`);
		assert.deepStrictEqual(await nextReport(metric), [
			{ path: '', method: 'GET', type: undefined, count: 9, mean: 2 },
			{ path: '9926', method: undefined, type: undefined, count: 6, mean: 5 },
		]);
	});

	it('keeps arguments whose keys collide across fields in one action', async function () {
		this.timeout(30000);
		const metric = METRIC_PREFIX + 'collide-x';
		const other = METRIC_PREFIX + 'collide';
		analytics.setAnalyticsEnabled(true);
		// (metric, 'y') and (other, 'x-y') build the same key, so actionKey has always merged them
		for (let round = 0; round < 3; round++) {
			analytics.recordAction(1, metric, 'y');
			analytics.recordAction(3, other, 'x-y');
		}
		assert.ok(isIndexed(metric, 'y') && isIndexed(other, 'x-y'), 'both spellings are indexed');
		assert.deepStrictEqual(await nextReport(metric), [
			{ path: 'y', method: undefined, type: undefined, count: 6, mean: 2 },
		]);
	});

	it('indexes a tuple from its second call in a window and keeps recording into its action', async function () {
		this.timeout(30000);
		const metric = METRIC_PREFIX + 'second-call';
		analytics.setAnalyticsEnabled(true);
		analytics.recordAction(5, metric, 'Once', 'GET', 'mqtt');
		analytics.recordAction(1, metric, 'Repeated', 'GET', 'mqtt');
		assert.ok(!isIndexed(metric, 'Once', 'GET', 'mqtt'), 'a tuple recorded once is not indexed');
		assert.ok(!isIndexed(metric, 'Repeated', 'GET', 'mqtt'), 'a tuple recorded once is not indexed');
		analytics.recordAction(2, metric, 'Repeated', 'GET', 'mqtt');
		assert.ok(isIndexed(metric, 'Repeated', 'GET', 'mqtt'), 'the second call indexed the tuple');
		analytics.recordAction(3, metric, 'Repeated', 'GET', 'mqtt');
		analytics.recordAction(6, metric, 'Repeated', 'GET', 'mqtt');
		assert.ok(!isIndexed(metric, 'Once', 'GET', 'mqtt'), 'a tuple recorded once is not indexed');
		assert.deepStrictEqual(await nextReport(metric), [
			{ path: 'Once', method: 'GET', type: 'mqtt', count: 1, mean: 5 },
			{ path: 'Repeated', method: 'GET', type: 'mqtt', count: 4, mean: 3 },
		]);
	});

	it('records an object argument into the action its key names without indexing it', async function () {
		this.timeout(30000);
		const metric = METRIC_PREFIX + 'object';
		const operations = [{ operation: 'a' }, { operation: 'b' }];
		analytics.setAnalyticsEnabled(true);
		analytics.recordAction(1, metric, String(operations[0]), undefined, 'operation');
		for (let round = 0; round < 2; round++)
			for (const operation of operations) analytics.recordAction(3, metric, operation, undefined, 'operation');
		for (const operation of operations)
			assert.ok(!isIndexed(metric, operation, undefined, 'operation'), 'an object is never indexed');
		assert.deepStrictEqual(await nextReport(metric), [
			{ path: '[object Object]', method: undefined, type: 'operation', count: 5, mean: 2.6 },
		]);
	});

	it('starts fresh actions in the window after a report and after a reset', async function () {
		this.timeout(30000);
		const metric = METRIC_PREFIX + 'window';
		analytics.setAnalyticsEnabled(true);
		for (const value of [1, 2, 3]) analytics.recordAction(value, metric, 'Window');
		assert.ok(isIndexed(metric, 'Window'), 'the second call indexed the tuple');
		assert.deepStrictEqual(await nextReport(metric), [
			{ path: 'Window', method: undefined, type: undefined, count: 3, mean: 2 },
		]);
		assert.ok(!isIndexed(metric, 'Window'), 'the report replaced the index');
		for (const value of [10, 20]) analytics.recordAction(value, metric, 'Window');
		assert.deepStrictEqual(await nextReport(metric), [
			{ path: 'Window', method: undefined, type: undefined, count: 2, mean: 15 },
		]);
		for (const value of [1, 2, 3]) analytics.recordAction(value, metric, 'Window');
		analytics.setAnalyticsEnabled(true);
		assert.ok(!isIndexed(metric, 'Window'), 'the reset replaced the index');
		analytics.recordAction(100, metric, 'Window');
		assert.deepStrictEqual(await nextReport(metric), [
			{ path: 'Window', method: undefined, type: undefined, count: 1, mean: 100 },
		]);
	});

	it('ignores a number a histogram cannot hold, so the valid ones that follow decide the kind on /metrics', async function () {
		this.timeout(30000);
		const metric = METRIC_PREFIX + 'invalid';
		const marker = METRIC_PREFIX + 'marker';
		const metrics = new Metrics(() => true);
		const captured = [];
		const stop = analytics.addAnalyticsListener((rows) => captured.push(rows.map((row) => ({ ...row }))));
		const reportWith = (name) =>
			waitFor(() => captured.find((rows) => rows.some((row) => row.metric === name)), { timeout: 10000 });
		try {
			analytics.setAnalyticsEnabled(true);
			const recorder = analytics.actionRecorder(metric, 'keyed');
			for (const invalid of [NaN, Infinity, -Infinity, 1e39, -1e39]) {
				analytics.recordAction(invalid, metric, 'p');
				recorder(invalid);
			}
			analytics.recordAction(true, marker);
			const first = await reportWith(marker);
			captured.length = 0;
			metrics.report(1, first, () => false);
			for (const valid of [3, NaN, 5]) {
				analytics.recordAction(valid, metric, 'p');
				recorder(valid);
			}
			const second = await reportWith(metric);
			metrics.report(1, second, () => false);
			let text = '';
			for await (const chunk of metrics.scrape('openmetrics')) text += chunk;
			const families = parse(text);
			for (const path of ['p', 'keyed']) {
				assert.strictEqual(value(families, 'harper_record_action_invalid_count', { path }), 2);
				assert.strictEqual(value(families, 'harper_record_action_invalid_sum', { path }), 8);
			}
			assert.ok(!first.some((row) => row.metric === metric), 'a window of invalid values alone reports no row');
			assert.deepStrictEqual(
				second.filter((row) => row.metric === metric).map(({ count, mean }) => [count, mean]),
				[
					[2, 4],
					[2, 4],
				]
			);
		} finally {
			stop();
		}
	});

	it('reports numbers and counts recorded under one key as two rows, whichever comes first', async function () {
		this.timeout(30000);
		const metric = METRIC_PREFIX + 'mixed';
		analytics.setAnalyticsEnabled(true);
		for (const [path, values] of [
			['number-first', [4, true, 6, false, true]],
			['count-first', [true, 4, false, 6, true]],
		])
			for (const value of values) {
				analytics.recordAction(value, metric, path);
				analytics.recordAction(true, metric, path + '\0');
			}
		const rows = await nextReport(metric, (row) => row);
		for (const path of ['number-first', 'count-first'])
			assert.deepStrictEqual(
				rows
					.filter((row) => row.path === path)
					.map(({ count, mean, total }) => [count, mean, total])
					.sort((a, b) => a[0] - b[0]),
				[
					[2, 5, undefined],
					[3, undefined, 2],
				],
				path
			);
		assert.deepStrictEqual(
			rows.filter((row) => row.path.endsWith('\0')).map(({ count, total }) => [count, total]),
			[
				[5, 5],
				[5, 5],
			]
		);
	});

	it('keeps the labels of a number whose key is also the key of a count under another metric', async function () {
		this.timeout(30000);
		const metric = METRIC_PREFIX + 'alias';
		analytics.setAnalyticsEnabled(true);
		for (let round = 0; round < 2; round++) {
			analytics.recordAction(true, metric, 'orders');
			analytics.recordAction(7, metric + '-orders');
		}
		const reported = [];
		const stop = analytics.addAnalyticsListener((rows) => reported.push(...rows.map((row) => ({ ...row }))));
		try {
			await nextReport(metric);
			assert.deepStrictEqual(
				reported
					.filter((row) => row.metric.startsWith(metric))
					.map((row) => [row.metric, row.path, row.count, row.mean]),
				[
					[metric, 'orders', 2, undefined],
					[metric + '-orders', undefined, 2, 7],
				]
			);
		} finally {
			stop();
		}
	});
});
