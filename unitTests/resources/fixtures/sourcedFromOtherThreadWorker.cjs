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

async function handle({ command, table, derived, key, record, names }) {
	const tables = resetDatabases()[database];
	const Table = tables[table];
	switch (command) {
		case 'put':
			await Table.put(key, record);
			return {};
		case 'delete':
			await Table.delete(key);
			return {};
		case 'publish':
			await Table.publish(key, record);
			return {};
		case 'put-publish':
			await Table.put(key, record);
			for (const name of names) await Table.publish(key, { name });
			break;
		case 'put-then-both':
			await Table.put(key, { name: 'alone' });
			await transaction(async () => {
				await Table.put(key, record);
				await Table.put('b', record);
			});
			break;
		case 'burst':
			for (const name of names) await Table.put(key, { name });
			await Table.delete(key);
			break;
		case 'put-both':
			await transaction(async () => {
				await Table.put(key, record);
				await Table.put('b', record);
			});
			return {};
		case 'source':
			tables[derived].sourcedFrom(Table);
			return {};
		default:
			throw new Error(`unknown command ${command}`);
	}
	// the caller holds its thread until every commit above has landed
	Atomics.store(latch, 0, 1);
	Atomics.notify(latch, 0);
	return {};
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
