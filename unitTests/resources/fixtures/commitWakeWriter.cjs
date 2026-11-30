require('../../testUtils');
const { parentPort, workerData } = require('node:worker_threads');
const { setupTestDBPath } = require('../../testUtils');
const { table } = require('#src/resources/databases');

const { database, tableName, attributes } = workerData;
setupTestDBPath();
const Records = table({ database, table: tableName, audit: true, attributes });

let notifications = 0;
let pending;
function releaseIfDue() {
	if (!pending || notifications < pending.notifications || !pending.done) return;
	const flag = new Int32Array(pending.settled);
	Atomics.store(flag, 0, pending.error ? 2 : 1);
	Atomics.notify(flag, 0);
	pending = undefined;
}

parentPort.on('message', async (message) => {
	if (message.arm) {
		// Registered after the parent's listener, so a notification reaching this one is already queued for the parent's
		Records.auditStore.on('committed', () => {
			notifications++;
			releaseIfDue();
		});
		parentPort.postMessage({ armed: true });
		return;
	}
	const { id, settled, notifications: awaitedNotifications } = message;
	if (settled) pending = { settled, notifications: awaitedNotifications, done: false };
	let error;
	try {
		await Records.put(id, { name: `commit ${id}` });
	} catch (caught) {
		error = caught?.stack ?? String(caught);
	}
	if (settled) {
		// the parent is blocked in Atomics.wait on this; a failure releases it too
		pending.done = true;
		pending.error = error;
		if (error) pending.notifications = 0;
		releaseIfDue();
	}
	parentPort.postMessage(error ? { error } : { committed: id });
});
parentPort.postMessage({ ready: true });
