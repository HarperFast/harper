'use strict';

// Worker for featureActivation.test.js: registers the test's features as a module that loads at
// startup would, and reports what this thread answers, once at load and again whenever asked.
const { parentPort } = require('node:worker_threads');
const { registerGatedFeature, getFeatureActivationStatus } = require('#src/upgrade/featureActivation');

const description = 'worker fixture feature';
const live = registerGatedFeature({ name: 'workerLive', version: '5.5', description, restartRequired: false });
const restartBound = registerGatedFeature({
	name: 'workerRestartBound',
	version: '5.5',
	description,
	restartRequired: true,
});
const overridden = registerGatedFeature({
	name: 'workerOverridden',
	version: '5.5',
	description,
	restartRequired: true,
	// a worker resolving this itself would turn the feature on
	configured: () => true,
});

function report() {
	parentPort.postMessage({
		type: 'feature-activation-report',
		activatedVersion: getFeatureActivationStatus().activatedVersion,
		workerLive: live.enabled(),
		workerRestartBound: restartBound.enabled(),
		workerOverridden: overridden.enabled(),
	});
}

parentPort.on('message', (message) => {
	if (message.type === 'feature-activation-ask') report();
});
report();
