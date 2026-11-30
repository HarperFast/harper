require('../../testUtils');
const { parentPort } = require('node:worker_threads');
const { setupTestDBPath } = require('../../testUtils');
const { table } = require('#src/resources/databases');

setupTestDBPath();
const tables = new Map();
const notifications = new Map();
let pending;

function releaseIfDue() {
	if (!pending || !pending.done || (!pending.error && notifications.get(pending.database) < pending.notifications))
		return;
	const flag = new Int32Array(pending.settled);
	Atomics.store(flag, 0, pending.error ? 2 : 1);
	Atomics.notify(flag, 0);
	pending = undefined;
}

async function handle(message) {
	const { database } = message;
	if (message.open) {
		const Records = table({ database, table: message.table, audit: true, attributes: message.attributes });
		tables.set(database, Records);
		// no setup commit may land after arming, or it would count toward a notification threshold
		await Records.primaryStore.committed;
		return { opened: database };
	}
	const Records = tables.get(database);
	if (message.arm) {
		// Registered after the parent's listener, so a notification reaching this one is already queued for the parent's
		notifications.set(database, 0);
		Records.auditStore.on('committed', () => {
			notifications.set(database, notifications.get(database) + 1);
			releaseIfDue();
		});
		return { armed: database };
	}
	const { id, settled } = message;
	if (settled) {
		// every earlier commit's notification is counted first, so a late one cannot stand in for this commit's own
		const deadline = Date.now() + 5000;
		while (notifications.get(database) < message.notifications - 1 && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 1));
		pending = { database, settled, notifications: notifications.get(database) + 1, done: false };
	}
	try {
		await Records.put(id, { name: `commit ${id}` });
	} catch (error) {
		if (settled) pending.error = true;
		throw error;
	} finally {
		if (settled) {
			pending.done = true;
			releaseIfDue();
		}
	}
	return { committed: id };
}

parentPort.on('message', (message) =>
	handle(message).then(
		(reply) => parentPort.postMessage(reply),
		(error) => parentPort.postMessage({ error: error?.stack ?? String(error) })
	)
);
parentPort.postMessage({ ready: true });
