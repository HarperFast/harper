'use strict';

// A process that has loaded the gate but composed no configuration: what a check made too early answers.
const { getComposedRollbackVersion } = require('#src/config/configUtils');
const { registerGatedFeature } = require('#src/upgrade/featureActivation');
const { packageJson } = require('#src/utility/packageUtils');

const version = packageJson.version.split('.').slice(0, 2).join('.');
const description = 'uncomposed fixture feature';
const restartBound = registerGatedFeature({ name: 'restartBound', version, description, restartRequired: true });
const live = registerGatedFeature({ name: 'live', version, description, restartRequired: false });

process.stdout.write(
	JSON.stringify({
		composed: getComposedRollbackVersion() !== undefined,
		restartBound: restartBound.enabled(),
		live: live.enabled(),
	})
);
