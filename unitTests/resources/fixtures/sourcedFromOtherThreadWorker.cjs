require('../../testUtils');
const { parentPort, workerData } = require('node:worker_threads');
const { setupTestDBPath } = require('../../testUtils');
const { resetDatabases } = require('#src/resources/databases');
const { transaction } = require('#src/resources/transaction');
const { onMessageByType } = require('#src/server/threads/manageThreads');

const { database } = workerData;
const CONTROL = 'sourced-from-other-thread-control';
const REPLY = 'sourced-from-other-thread-reply';

setupTestDBPath();
onMessageByType(CONTROL, () => {});

// A thread that opens the tables without the application that relates them, unless told to relate a pair itself.
async function handle({ command, table, derived, key, record }) {
	const tables = resetDatabases()[database];
	switch (command) {
		case 'put':
			await tables[table].put(key, record);
			return {};
		case 'put-publish':
			await tables[table].put(key, record);
			await tables[table].publish(key, record);
			return {};
		case 'put-both':
			await transaction(async () => {
				await tables[table].put(key, record);
				await tables[table].put('b', record);
			});
			return {};
		case 'delete':
			await tables[table].delete(key);
			return {};
		case 'publish':
			await tables[table].publish(key, record);
			return {};
		case 'source':
			tables[derived].sourcedFrom(tables[table]);
			return {};
		default:
			throw new Error(`unknown command ${command}`);
	}
}

parentPort.on('message', (message) => {
	if (message.type !== CONTROL) return;
	handle(message).then(
		(result) => parentPort.postMessage({ type: REPLY, id: message.id, result }),
		(error) => parentPort.postMessage({ type: REPLY, id: message.id, error: error.stack || String(error) })
	);
});
// manageThreads unrefs the port, and this thread has nothing else to stay alive for
parentPort.ref();
