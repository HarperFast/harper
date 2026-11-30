// Child process half of subscriptionRetention.test.js: the heap is measured in a process that does nothing else.
require('../../mocha.init.js');
const { setupTestDBPath } = require('../../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { RequestTarget } = require('#src/resources/RequestTarget');
const { setAnalyticsEnabled } = require('#src/resources/analytics/write');

const COUNT = 2000;
const deadline = Number(process.argv[2]);

const heapUsed = () => {
	global.gc();
	global.gc();
	return process.memoryUsage().heapUsed;
};

async function retainedPerSubscription(T, makeTarget) {
	const targets = Array.from({ length: COUNT }, (_, i) => makeTarget(i));
	const listener = () => {};
	const before = heapUsed();
	const subscriptions = [];
	for (const target of targets) {
		const subscription = await T.subscribe(target);
		subscription.on('data', listener);
		subscriptions.push(subscription);
	}
	// LMDB releases a read-transaction renewal timer per subscription on the next turn
	await new Promise((resolve) => setTimeout(resolve, 20));
	const retained = (heapUsed() - before) / COUNT;
	for (const subscription of subscriptions) subscription.end();
	return retained;
}

async function measure() {
	setAnalyticsEnabled(false);
	setupTestDBPath();
	setMainIsWorker(true);
	const T = table({
		database: 'subscriptionretention',
		table: 'SubscriptionRetention',
		audit: true,
		attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
	});
	for (let i = 0; i < 10; i++) await T.put(`r${i}`, { value: i });
	const collection = await retainedPerSubscription(T, () => {
		const target = new RequestTarget('/');
		target.isCollection = true;
		target.omitCurrent = true;
		return target;
	});
	const record = await retainedPerSubscription(T, (i) => new RequestTarget(`/r${i % 10}`));
	return { collection, record };
}

function report(message) {
	process.send(message, (error) => process.exit(error || message.error ? 1 : 0));
}

setTimeout(() => {
	report({
		error: `no measurement after ${deadline} ms; still active: ${process.getActiveResourcesInfo().join(', ')}`,
	});
}, deadline);
measure().then(report, (error) => report({ error: error.stack ?? String(error) }));
