'use strict';

// Exit is one-way for the process (the final flush stops the full-text telemetry listener), so it runs here.
const assert = require('node:assert');
const { setTimeout: delay } = require('node:timers/promises');
const env = require('#src/utility/environment/environmentManager');
env.initSync();
const { getDatabases } = require('#src/resources/databases');
const analytics = require('#src/resources/analytics/write');
const { getHistoryStore, resetHistoryForTests } = require('#src/resources/analytics/history');
const { getNextMonotonicTime } = require('#src/utility/lmdb/commonUtility');
const { runStartup } = require('#src/utility/lifecycle');

// the event loop can drain before an assertion runs, and that exits 0 too
const EXIT_TEST_PASSED = 'analytics history exit test passed';
const PERIOD = 300;

function report(metric, count) {
	return { threadId: 1, metrics: [{ metric, path: 'p', count, total: count }] };
}

/** Each stored row of `metric` in the finest tier, by its count. */
function storedCounts(store, metric) {
	const counts = [];
	for (const entry of store.entries(0, 0, metric)) {
		const block = entry.blocks.get(metric);
		if (block) for (let index = 0; index < block.ids.length; index++) counts.push(block.row(index, {}).count);
	}
	return counts;
}

runStartup()
	.then(async () => {
		// the first report starts the scheduler, which a test drives itself; the first cycle sets the period
		analytics.addAnalyticsReport({ threadId: 1, metrics: [] });
		analytics.stopScheduledAggregationForTests();
		await analytics.runAggregationCycle(PERIOD, PERIOD);
		const store = getHistoryStore();
		assert.ok(store, 'the store opens');
		const { writeCycle } = store;
		let entered;
		const inCycle = new Promise((resolve) => (entered = resolve));
		store.writeCycle = async function (...args) {
			entered();
			await delay(100);
			return writeCycle.apply(this, args);
		};
		// a window already over, which the cycle below appends, slowly
		const past = (Math.floor(getNextMonotonicTime() / PERIOD) - 2) * PERIOD + 1;
		analytics.addAnalyticsReport(report('exit-cycled', 1), past);
		const cycling = analytics.runAggregationCycle(PERIOD, PERIOD);
		await Promise.race([
			inCycle,
			cycling.then(() => {
				throw new Error('the cycle ended without writing the store');
			}),
		]);
		// received while that cycle runs, in a window that is not over yet: only the exit drain can store it
		analytics.addAnalyticsReport(report('exit-drained', 3), getNextMonotonicTime());
		analytics.addAnalyticsReport(report('exit-drained', 4), getNextMonotonicTime());
		// the cycle declares the table
		const table = getDatabases().system.hdb_analytics;
		const tablePuts = [];
		const { put } = table;
		table.put = function (...args) {
			tablePuts.push(args[1]?.metric);
			return put.apply(this, args);
		};
		await analytics.flushAnalyticsForExit();
		assert.ok(store.closing, 'the store is closed once exit has flushed');
		await cycling;
		await delay(PERIOD + 50);
		assert.strictEqual(await analytics.runAggregationCycle(PERIOD, PERIOD), false, 'no cycle runs after exit began');
		// a write's commit can land after a range read, so the write path itself is watched
		assert.deepStrictEqual(tablePuts, [], 'no cycle wrote to hdb_analytics');
		resetHistoryForTests();
		const reopened = getHistoryStore();
		assert.deepStrictEqual(storedCounts(reopened, 'exit-cycled'), [1], 'the cycle in flight wrote its window');
		assert.deepStrictEqual(storedCounts(reopened, 'exit-drained'), [7], 'the window open at exit was stored');
		console.log(EXIT_TEST_PASSED);
		process.exit(0);
	})
	.catch((error) => {
		console.error(error);
		process.exit(1);
	});
