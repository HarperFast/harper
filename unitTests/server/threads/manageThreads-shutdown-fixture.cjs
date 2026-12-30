'use strict';

// Fixture executed inside a Worker thread by manageThreads-shutdown.test.js.
// Loads the real SHUTDOWN handler from manageThreads.ts and reports back the
// exported `restartNumber` binding, to guard against the handler updating a
// globalThis shadow instead of the module binding that databases.ts and
// threadServer.ts read via live ESM imports.

const { parentPort } = require('node:worker_threads');
const manageThreads = require('#src/server/threads/manageThreads');

// SHUTDOWN unrefs parentPort; keep this fixture alive to answer the subsequent query.
setInterval(() => {}, 1000);

parentPort.on('message', (message) => {
	if (message?.type === 'query-restart-number') {
		parentPort.postMessage({ type: 'restart-number', value: manageThreads.restartNumber });
	}
	if (message?.type === 'process-drain') {
		const { drainMqttInThread } = require('#src/server/threads/mqttProcessShutdown');
		drainMqttInThread(message.wills, false);
		drainMqttInThread(message.closes, true);
		parentPort.postMessage({ type: 'deadlines-requested' });
	}
	if (message?.type === 'drain-deadlines') {
		manageThreads.restoreShutdownDeadline();
		for (const deadline of message.deadlines) manageThreads.extendShutdownDeadline(deadline);
		manageThreads.restoreShutdownDeadline();
		parentPort.postMessage({ type: 'deadlines-requested' });
	}
});

parentPort.postMessage({ type: 'ready' });
