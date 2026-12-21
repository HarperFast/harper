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
		await inCycle;
		await analytics.flushAnalyticsForExit();
		assert.ok(store.closing, 'the store is closed once exit has flushed');
		await cycling;
		await delay(350);
		await analytics.runAggregationCycle(300, 300);
		const table = getDatabases().system.hdb_analytics;
		const written = [...table.primaryStore.getRange({ start: [start], end: [Infinity] })].map(
			({ value }) => value.metric
		);
		assert.deepStrictEqual(written, [], 'no cycle wrote to hdb_analytics after exit');
		resetHistoryForTests();
		const entries = [...getHistoryStore().entries(0, start, 'resource-usage')];
		assert.strictEqual(entries.length, 1, 'the cycle in flight wrote its entry, and none ran after exit');
		process.exit(0);
	})
	.catch((error) => {
		console.error(error);
		process.exit(1);
	});
