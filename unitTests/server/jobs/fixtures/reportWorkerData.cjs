'use strict';

// Stands in for jobProcess: reports what its spawn handed it, then waits to be told to exit.
const { parentPort, workerData } = require('node:worker_threads');

parentPort.postMessage({
	type: 'reportWorkerData',
	archiveCredential: workerData.archiveCredential,
	processIncarnation: workerData.processIncarnation,
	hasConfigOverrides: workerData.configOverrides !== undefined,
	ports: workerData.addPorts?.length,
	name: workerData.name,
});
parentPort.on('message', (message) => {
	if (message === 'exit') process.exit(0);
	// what jobRunner's reportJobWorkDone posts
	if (message?.type === 'reportJobWorkDone') {
		parentPort.postMessage({ type: require('#src/utility/hdbTerms').ITC_EVENT_TYPES.JOB_WORK_DONE });
	}
});
