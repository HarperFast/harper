require('../../testUtils');
const { parentPort } = require('node:worker_threads');
const { setupTestDBPath } = require('../../testUtils');
const { table } = require('#src/resources/databases');

setupTestDBPath();
const tables = new Map();
const notifications = new Map();
const baselines = new Map();
let pending;

function releaseIfDue() {
	if (!pending || !pending.done || (!pending.error && notifications.get(pending.database) < pending.notifications))
		return;
	const due = pending;
	pending = undefined;
	// Notifications carry no commit identity, so a late setup notification can leave the baseline one too low; waiting
	// for quiet covers that unless notifications run more than 20 ms late, and then only the waiter test can fail.
	whenQuiet(due.database).then(() => {
		const flag = new Int32Array(due.settled);
		Atomics.store(flag, 0, due.error ? 2 : 1);
		Atomics.notify(flag, 0);
	});
}

async function whenQuiet(database) {
	let seen = notifications.get(database);
	let quietSince = Date.now();
	while (Date.now() - quietSince < 20) {
		await new Promise((resolve) => setTimeout(resolve, 1));
		if (notifications.get(database) !== seen) {
			seen = notifications.get(database);
			quietSince = Date.now();
		}
	}
	return seen;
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
		// a setup commit's notification can arrive after arming; sampling once quiet makes counting one unlikely
		await Records.put('arm-marker', { name: 'arm marker' });
		const deadline = Date.now() + 5000;
		while (notifications.get(database) === 0) {
			if (Date.now() > deadline) throw new Error('the marker write was never announced');
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		baselines.set(database, await whenQuiet(database));
		return { armed: database };
	}
	const { id, settled } = message;
	if (settled)
		pending = { database, settled, notifications: baselines.get(database) + message.notifications, done: false };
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
