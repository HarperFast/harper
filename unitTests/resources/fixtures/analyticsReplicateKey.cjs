'use strict';

// The replicate flag is set on the table class at start and never cleared in a process, so each config gets a child.
const { setTimeout: delay } = require('node:timers/promises');
const env = require('#src/utility/environment/environmentManager');
env.initSync();
const { getDatabases, resetDatabases } = require('#src/resources/databases');
const analytics = require('#src/resources/analytics/write');
const { getHistoryStore } = require('#src/resources/analytics/history');
const { historyConfigured } = require('#src/resources/analytics/historyConfig');
const { runStartup } = require('#src/utility/lifecycle');

runStartup()
	.then(async () => {
		analytics.stopScheduledAggregationForTests();
		// the first period worked declares the table; an upgraded node has it when its databases load
		await analytics.runAggregationCycle(300, 300);
		await delay(350);
		await analytics.runAggregationCycle(300, 300);
		resetDatabases();
		const table = getDatabases().system.hdb_analytics;
		let tablePuts = 0;
		const { put } = table;
		table.put = function (...args) {
			tablePuts++;
			return put.apply(this, args);
		};
		// the next clock period, which stores the main thread's own rows
		await delay(350);
		await analytics.runAggregationCycle(300, 300);
		const history = historyConfigured();
		const entries = history ? [...getHistoryStore().entries(0, 0, 'resource-usage')].length : 0;
		console.log(
			'RESULT ' +
				JSON.stringify({ replicates: table.replicate !== false, history, entries, writesTable: tablePuts > 0 })
		);
		process.exit(0);
	})
	.catch((error) => {
		console.error(error);
		process.exit(1);
	});
