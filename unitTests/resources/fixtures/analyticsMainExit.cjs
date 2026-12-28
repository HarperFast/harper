'use strict';

const assert = require('node:assert');
const env = require('#src/utility/environment/environmentManager');
env.initSync();
const { getDatabases } = require('#src/resources/databases');
const analytics = require('#src/resources/analytics/write');
const { runStartup } = require('#src/utility/lifecycle');

runStartup()
	.then(async () => {
		const recorded = [];
		analytics.onAnalyticsReport((threadId, metrics) => recorded.push(...metrics));
		const recordedOnce = (metric) => recorded.filter((entry) => entry.metric === metric && entry.count === 1).length;
		if (process.argv[2] === 'worker-write') {
			const { startWorker } = require('#src/server/threads/manageThreads');
			analytics.setAnalyticsEnabled(false);
			const worker = startWorker(require.resolve('./analyticsWorkerReport.cjs'), { name: 'http', autoRestart: false });
			await new Promise((resolve, reject) => {
				worker.on('error', reject);
				worker.on('message', (message) => {
					if (message.type === 'analytics-report') resolve();
				});
			});
			await analytics.flushAnalyticsForExit();
			assert.strictEqual(recordedOnce('worker-commit-probe'), 1, 'the main thread took the worker report before exit');
		} else if (process.argv[2] === 'write') {
			analytics.setAnalyticsEnabled(true);
			analytics.recordAction(true, 'final-commit-probe');
			await analytics.flushAnalyticsForExit();
			assert.strictEqual(recordedOnce('final-commit-probe'), 1, 'the final window reached its listeners before exit');
			assert.deepStrictEqual(
				analytics.waitingAnalytics(),
				{ windows: 0, rows: 0, droppedReports: 0 },
				'a report first received at exit goes to the exit drain, not to a cycle'
			);
		} else {
			// A report is kept in memory until its cycle, so one the process took before it exited is in no table.
			const stored = getDatabases().system?.hdb_raw_analytics;
			if (stored) assert.deepStrictEqual([...stored.primaryStore.getKeys({ start: false, end: Infinity })], []);
		}
		process.exit(0);
	})
	.catch((error) => {
		console.error(error);
		process.exit(1);
	});
