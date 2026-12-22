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

runStartup()
	.then(async () => {
		analytics.stopScheduledAggregationForTests();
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
		const start = getNextMonotonicTime();
		const cycling = analytics.runAggregationCycle(300, 300);
		await Promise.race([
			inCycle,
			cycling.then(() => {
				throw new Error('the cycle ended without writing the store');
			}),
		]);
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
		await delay(350);
		await analytics.runAggregationCycle(300, 300);
		// a write's commit can land after a range read, so the write path itself is watched
		assert.deepStrictEqual(tablePuts, [], 'no cycle wrote to hdb_analytics');
		resetHistoryForTests();
		const entries = [...getHistoryStore().entries(0, start, 'resource-usage')];
		assert.strictEqual(entries.length, 1, 'the cycle in flight wrote its entry, and none ran after exit');
		console.log(EXIT_TEST_PASSED);
		process.exit(0);
	})
	.catch((error) => {
		console.error(error);
		process.exit(1);
	});
