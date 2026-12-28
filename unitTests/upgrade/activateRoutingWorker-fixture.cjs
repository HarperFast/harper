'use strict';

// A thread main spawned, asked how it dispatches activate_features: to main, and never onward from a forwarded request.
const { parentPort } = require('node:worker_threads');
const { chooseOperation } = require('#src/server/serverHelpers/serverUtilities');

const sent = [];
globalThis.threads = {
	sendToThread(threadId, message) {
		sent.push({ threadId, operation: message.message?.body?.operation });
		return true;
	},
};
const request = {
	operation: 'activate_features',
	hdb_user: { username: 'admin', role: { permission: { super_user: true } } },
};
const forwarding = chooseOperation(request);
forwarding(request).catch(() => {});
const forwardedOnce = chooseOperation(request, false, true) !== forwarding && sent.length === 1;
parentPort.postMessage({ sent, forwardedOnce });
