'use strict';

const { join } = require('node:path');

const CONTROL_TYPE = 'index-handoff-control';
const MESSAGE_TYPE = 'index-handoff-test';

/** A thread wired into ITC as a Harper worker is; `call(command, details)` resolves with the command's result. */
async function startHandoffWorker(name = 'index-handoff-test') {
	const { startWorker } = require('#src/server/threads/manageThreads');
	const pending = new Map();
	const events = [];
	let nextRequest = 1;
	let started;
	let exited;
	const whenStarted = new Promise((resolve, reject) => (started = { resolve, reject }));
	const whenExited = new Promise((resolve) => (exited = resolve));
	const worker = startWorker(join(__dirname, 'indexHandoffWorkers-worker.js'), {
		name,
		workerIndex: 1,
		autoRestart: false,
		onStarted(spawned) {
			spawned.on('message', (message) => {
				if (message?.type !== MESSAGE_TYPE) return;
				if (message.event === 'started') started.resolve();
				else if (message.event) events.push(message);
				else {
					const { resolve, reject } = pending.get(message.request);
					if (message.error) reject(new Error(message.error));
					else resolve(message.result);
				}
			});
			spawned.on('exit', () => {
				const error = new Error('the worker exited');
				started.reject(error);
				for (const { reject } of pending.values()) reject(error);
				exited();
			});
		},
	});
	await whenStarted;
	return {
		worker,
		events,
		whenExited,
		call(command, details) {
			const request = nextRequest++;
			return new Promise((resolve, reject) => {
				pending.set(request, { resolve, reject });
				worker.postMessage({ type: CONTROL_TYPE, command, request, ...details });
			});
		},
		stop: () => worker.terminate(),
	};
}

module.exports = { CONTROL_TYPE, MESSAGE_TYPE, startHandoffWorker };
