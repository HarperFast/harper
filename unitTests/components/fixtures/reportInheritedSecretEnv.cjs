'use strict';

// Reports the secret names a worker was handed and the values it inherited for them (componentSecrets.test.js).
const { parentPort, workerData } = require('node:worker_threads');

const names = workerData.materializedSecretEnvKeys ?? [];
parentPort.postMessage({
	type: 'inherited-secret-env',
	names,
	values: Object.fromEntries(names.map((name) => [name, process.env[name]])),
});
