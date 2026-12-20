'use strict';
const { parentPort, workerData } = require('node:worker_threads');
workerData.noServerStart = true;
require('#src/server/threads/manageThreads');
require('#src/utility/environment/environmentManager').initSync();
const { describeAnalytics } = require('#src/resources/analytics/write');

describeAnalytics('worker-declared', {
	labels: { path: 'queue' },
	unit: 'milliseconds',
	description: 'Declared on a worker.',
}).then((accepted) => parentPort.postMessage({ accepted }));
