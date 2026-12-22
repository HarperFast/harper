'use strict';

// A thread main spawned, asked how it dispatches restore_backup_archive: a pull goes to main, an upload stays here.
// An export_backup_archive goes to main as a pull does.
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
			destination: message.message?.body?.destination,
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
const exported = {
	operation: 'export_backup_archive',
	database: 'x',
	destination: { type: 's3', bucket: 'b', key: 'k' },
	hdb_user: user,
};
chooseOperation(exported)(exported).catch(() => {});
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
