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
	if (message?.type === 'reportJobWorkDone') {
		require('#src/server/jobs/jobRunner')
			.reportJobWorkDone()
			.then(() => parentPort.postMessage({ type: 'workDoneAcknowledged' }));
	}
});
