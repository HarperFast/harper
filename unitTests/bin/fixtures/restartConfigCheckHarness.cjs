'use strict';

// Asks for a restart's config check the way a thread that received the operation does: from the main thread.
const { parentPort } = require('node:worker_threads');
require('../../testUtils.js').preTestPrep();
const { assertRestartConfigLoads } = require('#src/bin/restart');

assertRestartConfigLoads().then(
	() => parentPort.postMessage({ outcome: 'accepted' }),
	(error) => parentPort.postMessage({ outcome: 'refused', statusCode: error.statusCode, message: error.message })
);
