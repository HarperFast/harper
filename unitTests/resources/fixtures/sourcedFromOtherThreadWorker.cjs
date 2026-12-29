require('../../testUtils');
const { parentPort, workerData } = require('node:worker_threads');
const { setupTestDBPath } = require('../../testUtils');
const { resetDatabases } = require('#src/resources/databases');
const { transaction } = require('#src/resources/transaction');
const { onMessageByType } = require('#src/server/threads/manageThreads');

const { database, latch } = workerData;
const CONTROL = 'sourced-from-other-thread-control';
const REPLY = 'sourced-from-other-thread-reply';

setupTestDBPath();
onMessageByType(CONTROL, () => {});

let tables;
// opening the databases reads every one in the test root, so only a table declared since the last open does it
function tableNamed(name) {
	if (name && !tables?.[name]) tables = resetDatabases()[database];
	return tables?.[name];
}

async function handle({ id, command, table, derived, key, record, names }) {
	try {
		return await run({ command, Table: tableNamed(table), Derived: tableNamed(derived), key, record, names });
	} finally {
		// a caller holding its thread until the commits have landed is released on a failure too
		Atomics.store(latch, 0, id);
		Atomics.notify(latch, 0);
	}
}

async function run({ command, Table, Derived, key, record, names }) {
	switch (command) {
		case 'open':
			return {};
		case 'put':
			await Table.put(key, record);
			return {};
		case 'delete':
			await Table.delete(key);
			return {};
		case 'publish':
			await Table.publish(key, record);
			return {};
		case 'both-then-put':
			await Table.put('c', record);
			await transaction(async () => {
				await Table.put(key, record);
				await Table.put('b', record);
			});
			await Table.put(key, { name: 'later' });
			return {};
		case 'put-then-both':
			await Table.put(key, { name: 'alone' });
			await transaction(async () => {
				await Table.put(key, record);
				await Table.put('b', record);
			});
			return {};
		case 'burst':
			for (const name of names) await Table.put(key, { name });
			await Table.delete(key);
			return {};
		case 'put-both':
			await transaction(async () => {
				await Table.put(key, record);
				await Table.put('b', record);
			});
			return {};
		case 'source':
			Derived.sourcedFrom(Table);
			return {};
		default:
			throw new Error(`unknown command ${command}`);
	}
}

// one command at a time: the latch holds only the last finished id
let last = Promise.resolve();
parentPort.on('message', (message) => {
	if (message.type !== CONTROL) return;
	const settled = last.then(() => handle(message));
	last = settled.catch(() => {});
	settled.then(
		(result) => parentPort.postMessage({ type: REPLY, id: message.id, result }),
		(error) => parentPort.postMessage({ type: REPLY, id: message.id, error: error.stack || String(error) })
	);
});
// manageThreads unrefs the port, and this thread has nothing else to stay alive for
parentPort.ref();
