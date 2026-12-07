'use strict';

const { parentPort } = require('node:worker_threads');

parentPort.postMessage('ready');
parentPort.on('message', (message) => {
	if (message === 'exit') process.exit(1);
	// This harness worker has no listeners to close before its replacement starts.
	if (message?.type === 'shutdown') parentPort.postMessage({ type: 'worker-listeners-closing' });
});
setInterval(() => {}, 10000);
