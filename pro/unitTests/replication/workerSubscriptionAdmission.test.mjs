import assert from 'node:assert';
import { setImmediate as waitForTurn } from 'node:timers/promises';
import { createWorkerSubscriptionAdmission } from '#src/pro/replication/subscriptionManager';
import { getSubscriptionConnectionKey } from '#src/pro/replication/replicator';

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

describe('worker subscription admission', () => {
	it('derives one connection key for setup and teardown when the nested URL is missing', () => {
		const connectingUrl = 'wss://peer:9933';
		assert.equal(
			getSubscriptionConnectionKey(connectingUrl, undefined),
			getSubscriptionConnectionKey(connectingUrl, connectingUrl)
		);
	});

	it('retains one latest pre-readiness action per target', async () => {
		const readiness = deferred();
		const actions = [];
		const admission = createWorkerSubscriptionAdmission({
			whenReady: () => readiness.promise,
			key: (message) => message.key,
			dispatch: (message) => actions.push(message),
			onError: assert.fail,
		});
		const first = { key: 'peer\0data', type: 'subscribe-to-node', generation: 1 };
		const latest = { key: 'peer\0data', type: 'subscribe-to-node', generation: 60_000 };
		admission.submit(first);
		for (let generation = 2; generation < latest.generation; generation++) admission.submit({ ...first, generation });
		admission.submit(latest);

		assert.equal(admission.pendingCount(), 1);
		assert.deepEqual(actions, []);
		readiness.resolve();
		await waitForTurn();
		assert.deepEqual(actions, [latest]);
		assert.equal(admission.pendingCount(), 0);
	});

	it('uses the final pre-readiness subscribe or unsubscribe state', async () => {
		const readiness = deferred();
		const actions = [];
		const admission = createWorkerSubscriptionAdmission({
			whenReady: () => readiness.promise,
			key: (message) => message.key,
			dispatch: (message) => actions.push(message.type),
			onError: assert.fail,
		});
		admission.submit({ key: 'peer\0data', type: 'subscribe-to-node' });
		admission.submit({ key: 'peer\0data', type: 'unsubscribe-from-node' });
		readiness.resolve();
		await waitForTurn();
		assert.deepEqual(actions, ['unsubscribe-from-node']);
	});

	it('runs post-readiness actions inline without deriving a key', async () => {
		const readiness = deferred();
		const actions = [];
		let keyCalls = 0;
		const admission = createWorkerSubscriptionAdmission({
			whenReady: () => readiness.promise,
			key: (message) => {
				keyCalls++;
				return message.key;
			},
			dispatch: (message) => actions.push(message.generation),
			onError: assert.fail,
		});
		admission.submit({ key: 'peer\0data', generation: 1 });
		readiness.resolve();
		await waitForTurn();
		admission.submit({ key: 'peer\0data', generation: 2 });

		assert.deepEqual(actions, [1, 2]);
		assert.equal(keyCalls, 1);
	});

	it('re-attempts a rejected readiness on an escalating schedule without a new message', async () => {
		let attempts = 0;
		const actions = [];
		const errors = [];
		const retries = [];
		const admission = createWorkerSubscriptionAdmission({
			whenReady: () => (++attempts < 3 ? Promise.reject(new Error(`load failed ${attempts}`)) : Promise.resolve()),
			key: (message) => message.key,
			dispatch: (message) => actions.push(message.generation),
			onError: (_message, error) => errors.push(error.message),
			retry: (delayMs, attempt) => {
				retries.push(delayMs);
				attempt();
			},
			random: () => 0.999999,
		});
		admission.submit({ key: 'peer\0data', generation: 1 });
		await waitForTurn();
		await waitForTurn();

		assert.deepEqual(errors, ['load failed 1', 'load failed 2']);
		assert.deepEqual(retries, [399, 799], 'the re-attempt delay escalates under the shared schedule');
		assert.deepEqual(actions, [1], 'the retained action is applied once readiness succeeds');
		assert.equal(admission.pendingCount(), 0);
	});

	it('does not add a second attempt or timer while a retry is armed', async () => {
		let readinessCalls = 0;
		const retries = [];
		let fire;
		const admission = createWorkerSubscriptionAdmission({
			whenReady: () => {
				readinessCalls++;
				return Promise.reject(new Error('load failed'));
			},
			key: (message) => message.key,
			dispatch: () => assert.fail('nothing should dispatch'),
			onError: () => {},
			retry: (delayMs, attempt) => {
				retries.push(delayMs);
				fire = attempt;
			},
		});
		admission.submit({ key: 'peer\0data' });
		await waitForTurn();
		assert.equal(retries.length, 1);

		for (let i = 0; i < 50; i++) admission.submit({ key: `peer\0db-${i}` });
		await waitForTurn();
		assert.equal(readinessCalls, 1, 'no second readiness attempt while one is armed');
		assert.equal(retries.length, 1, 'no second timer');

		fire();
		await waitForTurn();
		assert.equal(readinessCalls, 2, 'the armed retry is the one that re-attempts');
	});

	// Full jitter with no floor would draw near 0 and re-attempt on the next macrotask, turning a boot-time
	// component-load failure into a spin of imports and warn lines — the shape this gate exists to bound.
	it('never re-attempts below the floor, even on a zero draw', async () => {
		const retries = [];
		const admission = createWorkerSubscriptionAdmission({
			whenReady: () => Promise.reject(new Error('load failed')),
			key: (message) => message.key,
			dispatch: () => assert.fail('nothing should dispatch'),
			onError: () => {},
			retry: (delayMs) => retries.push(delayMs),
			random: () => 0,
		});
		admission.submit({ key: 'peer\0data' });
		await waitForTurn();
		assert.deepEqual(retries, [200]);
	});

	it('stops re-attempting once nothing is pending', async () => {
		const retries = [];
		const admission = createWorkerSubscriptionAdmission({
			whenReady: () => Promise.reject(new Error('load failed')),
			key: (message) => message.key,
			dispatch: () => assert.fail('nothing should dispatch'),
			onError: () => {},
			retry: (delayMs) => retries.push(delayMs),
		});
		admission.submit({ key: 'peer\0data' });
		await waitForTurn();
		assert.equal(retries.length, 1);
	});

	it('retains bounded state after a readiness rejection and applies the newest action on the retry', async () => {
		const firstReadiness = deferred();
		let attempts = 0;
		const actions = [];
		const errors = [];
		let fire;
		const admission = createWorkerSubscriptionAdmission({
			whenReady: () => (++attempts === 1 ? firstReadiness.promise : Promise.resolve()),
			key: (message) => message.key,
			dispatch: (message) => actions.push(message.generation),
			onError: (_message, error) => errors.push(error.message),
			retry: (_delayMs, attempt) => (fire = attempt),
		});
		admission.submit({ key: 'peer\0data', generation: 1 });
		firstReadiness.reject(new Error('component load failed'));
		await waitForTurn();
		assert.equal(admission.pendingCount(), 1);
		// A message arriving before the retry fires replaces the retained one rather than adding work.
		admission.submit({ key: 'peer\0data', generation: 2 });
		assert.equal(admission.pendingCount(), 1);
		fire();
		await waitForTurn();

		assert.deepEqual(errors, ['component load failed']);
		assert.deepEqual(actions, [2]);
		assert.equal(admission.pendingCount(), 0);
	});
});
