'use strict';

const { parentPort } = require('node:worker_threads');
const {
	registerGatedFeature,
	getFeatureActivationStatus,
	activateFeatures,
} = require('#src/upgrade/featureActivation');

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

function report(extra) {
	parentPort.postMessage({
		type: 'feature-activation-report',
		rollbackVersion: getFeatureActivationStatus().rollbackVersion,
		workerLive: live.enabled(),
		workerRestartBound: restartBound.enabled(),
		workerOverridden: overridden.enabled(),
		...extra,
	});
}

parentPort.on('message', (message) => {
	if (message.type === 'feature-activation-ask') report();
	if (message.type === 'feature-activation-activate') {
		activateFeatures().then(
			() => report({ activateError: 'none' }),
			(error) => report({ activateError: error.message })
		);
	}
});
report();
