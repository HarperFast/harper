'use strict';

// A thread main spawned, asked how it dispatches restore_backup_archive: a pull goes to main, an upload stays here.
const { parentPort } = require('node:worker_threads');
const { Readable } = require('node:stream');
const { chooseOperation } = require('#src/server/serverHelpers/serverUtilities');

const sent = [];
globalThis.threads = {
	sendToThread(threadId, message) {
		sent.push({
			threadId,
			type: message.type,
			operation: message.message?.body?.operation,
			source: message.message?.body?.source,
		});
		return true;
	},
};
const user = { username: 'admin', role: { permission: { super_user: true } } };
const pull = {
	operation: 'restore_backup_archive',
	database: 'x',
	source: { type: 'url', url: 'https://h.example/x' },
	hdb_user: user,
};
const upload = { operation: 'restore_backup_archive', database: 'x', payload: Readable.from([]), hdb_user: user };
const pullFunction = chooseOperation(pull);
const uploadFunction = chooseOperation(upload);
pullFunction(pull).catch(() => {});
const both = { ...pull, payload: Readable.from([]) };
chooseOperation(both)(both).then(
	() => parentPort.postMessage({ sent, sameFunction: pullFunction === uploadFunction, both: 'accepted' }),
	(error) =>
		parentPort.postMessage({
			sent,
			sameFunction: pullFunction === uploadFunction,
			both: { statusCode: error.statusCode, message: error.message },
		})
);
