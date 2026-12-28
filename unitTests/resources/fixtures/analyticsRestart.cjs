'use strict';

// `seed` and `restart` are two processes on one root. `seed` leaves what a release before 5.5 leaves when it stops: an aggregate row in
// hdb_analytics and, for `leftover`, reports stored after it in hdb_raw_analytics. `restart` is the next process.
const assert = require('node:assert');
const env = require('#src/utility/environment/environmentManager');
env.initSync();
const { getDatabases } = require('#src/resources/databases');
const analytics = require('#src/resources/analytics/write');
const { get } = require('#src/resources/analytics/read');
const { runStartup } = require('#src/utility/lifecycle');
const { getNextMonotonicTime } = require('#src/utility/lmdb/commonUtility');
const { storedReportsTable, watchStore } = require('../analytics/storedReports.cjs');
const { waitFor } = require('../../waitFor');

const [, , mode, variant] = process.argv;
const report = (path) => ({ threadId: 1, metrics: [{ metric: 'restart-probe', path, count: 1, total: 1 }] });
const keys = (store) => [...store.getKeys({ start: false, end: Infinity })];
const aggregateKeys = () => keys(getDatabases().system.hdb_analytics.primaryStore);

const PERIOD = 300;

// The scheduler the first report starts is stopped, and a first cycle sets the period; a report is then put in a
// clock window already over, so the next cycle takes it.
async function driveCycles() {
	analytics.addAnalyticsReport({ threadId: 1, metrics: [] });
	analytics.stopScheduledAggregationForTests();
	await analytics.runAggregationCycle(1000, PERIOD);
}

function pastWindow() {
	return (Math.floor(getNextMonotonicTime() / PERIOD) - 1) * PERIOD + 1;
}

async function seed() {
	const stored = storedReportsTable();
	await driveCycles();
	analytics.addAnalyticsReport(report('before-restart'), pastWindow());
	await analytics.runAggregationCycle(1000, PERIOD);
	// Awaited, and issued after the cycle's unawaited aggregate writes, so those are committed before the exit too.
	const ids = [getNextMonotonicTime(), getNextMonotonicTime(), getNextMonotonicTime()];
	for (const id of ids) await stored.put(id, { id, ...report('stored-before-restart') });
	if (variant === 'empty') for (const id of ids) await stored.delete(id);
	if (variant === 'history') assert.deepStrictEqual(aggregateKeys(), [], 'with history on a cycle writes no row');
}

async function restart() {
	const stored = getDatabases().system?.hdb_raw_analytics;
	assert.ok(stored, 'the stored-report table is still in the catalog');
	assert.strictEqual(keys(stored.primaryStore).length, variant === 'empty' ? 0 : 3, 'what the earlier process left');
	const rollups = [];
	analytics.onAnalyticsAggregate((rows) => rollups.push(...rows));
	const aggregated = (path) => rollups.some((row) => row.metric === 'restart-probe' && row.path === path);

	const startup = watchStore(stored.primaryStore);
	await driveCycles();
	// one key probe (a range read underneath on LMDB), and nothing else on a table that holds no report
	assert.strictEqual(startup.calls[0], 'getKeys');
	if (variant === 'empty')
		assert.deepStrictEqual(
			startup.calls.filter((name) => name !== 'getRange'),
			['getKeys']
		);
	startup.restore();
	await waitFor(() => keys(stored.primaryStore).length === 0, 10_000);
	if (variant === 'empty') await new Promise(setImmediate);

	const cycles = watchStore(stored.primaryStore);
	analytics.addAnalyticsReport(report('after-restart'), pastWindow());
	await analytics.runAggregationCycle(1000, PERIOD);
	assert.ok(aggregated('after-restart'), 'the cycle aggregates what arrived since the start');
	assert.ok(!aggregated('stored-before-restart'), 'reports an earlier process stored are not aggregated');
	assert.strictEqual(analytics.waitingAnalytics().windows, 0);
	assert.deepStrictEqual(cycles.calls, [], 'no cycle touched the stored-report table');
	cycles.restore();
	assert.deepStrictEqual(keys(stored.primaryStore), []);
	if (variant !== 'history') return;
	const found = [];
	// the store's minute may still be running, so its windows are read
	for await (const row of await get('restart-probe', { startTime: 0, bucketMs: 5000 })) found.push(row.path);
	assert.deepStrictEqual(found, ['before-restart', 'after-restart'], 'both processes’ reports are read from the store');
	// awaited, and issued after the cycle's writes, so a row a cycle wrote would be committed and listed too
	const marker = [getNextMonotonicTime(), 0];
	await getDatabases().system.hdb_analytics.put(marker, { metric: 'restart-marker' });
	assert.deepStrictEqual(aggregateKeys(), [marker], 'no cycle of either process wrote a row');
}

// analytics.aggregatePeriod is 0 in this root: no cycle will run, so a report is passed on and not kept.
function aggregationOff() {
	const received = [];
	analytics.onAnalyticsReport((threadId, metrics) => received.push(metrics));
	for (let i = 0; i < 3; i++) analytics.addAnalyticsReport(report('aggregation-off'));
	assert.strictEqual(received.length, 3);
	assert.deepStrictEqual(analytics.waitingAnalytics(), { windows: 0, rows: 0, droppedReports: 0 });
}

runStartup()
	.then({ seed, restart, off: aggregationOff }[mode])
	.then(() => process.exit(0))
	.catch((error) => {
		console.error(error);
		process.exit(1);
	});
