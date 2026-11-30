const assert = require('node:assert');
const { fork } = require('node:child_process');
const { rmSync } = require('node:fs');
const path = require('node:path');
const { ENV_DIR_PATH } = require('../perPidRoot.js');

// A live subscription holds its listener's small state, not Table.subscribe()'s scope: a long-lived closure
// created inside subscribe() would retain that whole scope, the resource instance and every function declared
// there, about 700 bytes more per subscription. The ceiling sits between what a subscription retains and that,
// so a V8 or engine change does not trip it.
const COUNT = 2000;
const CEILING_BYTES = 1000;
const CHILD_TIMEOUT_MS = 60_000;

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

async function measureInThisProcess() {
	require('../mocha.init.js');
	const { setupTestDBPath } = require('../testUtils.js');
	const { table } = require('#src/resources/databases');
	const { setMainIsWorker } = require('#src/server/threads/manageThreads');
	const { RequestTarget } = require('#src/resources/RequestTarget');
	require('#src/resources/analytics/write').setAnalyticsEnabled(false);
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
	process.send({ collection, record }, () => process.exit(0));
}

// heapUsed() covers the whole process, and a mocha process is never idle: once a minute the analytics
// aggregation leaves an unawaited metric write per table in flight, megabytes at a shard's table count. A
// process doing nothing but this measurement keeps that, and every other suite's work, out of the delta.
function measureInChildProcess() {
	const child = fork(__filename, { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
	let stderr = '';
	let measured;
	child.stderr.on('data', (chunk) => (stderr += chunk));
	child.on('message', (message) => (measured = message));
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => child.kill('SIGKILL'), CHILD_TIMEOUT_MS);
		const settle = (error) => {
			clearTimeout(timer);
			// after the child's own exit, which flushes its storage into this root, and after a kill, which skips that
			if (child.pid) rmSync(path.join(ENV_DIR_PATH, String(child.pid)), { recursive: true, force: true });
			if (error) reject(error);
			else resolve(measured);
		};
		child.once('error', settle);
		child.once('exit', (code, signal) => {
			const reported = Number.isFinite(measured?.collection) && Number.isFinite(measured?.record);
			settle(
				code === 0 && reported
					? undefined
					: new Error(`retention measurement exited with ${signal ?? code}:\n${stderr}`)
			);
		});
	});
}

if (require.main === module) {
	measureInThisProcess().catch((error) => {
		process.stderr.write(`${error.stack ?? error}\n`);
		process.exit(1);
	});
} else {
	describe('Table.subscribe retention', function () {
		this.timeout(CHILD_TIMEOUT_MS + 10_000);
		let measured;
		before(async () => {
			measured = await measureInChildProcess();
		});

		it('keeps a live collection subscription under 1,000 bytes', () => {
			assert.ok(measured.collection < CEILING_BYTES, `${Math.round(measured.collection)} B retained per subscription`);
		});

		it('keeps a live record subscription under 1,000 bytes, once its current value is sent', () => {
			assert.ok(measured.record < CEILING_BYTES, `${Math.round(measured.record)} B retained per subscription`);
		});
	});
}
