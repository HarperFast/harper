'use strict';

const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const {
	recycleWorker,
	canRecycleWorker,
	recycleRefusal,
	startReplacementWithRetry,
	workers,
	setTerminateTimeout,
	getTerminateTimeout,
} = require('#src/server/threads/manageThreads');

// Stands in for a started worker whose event loop has stopped: terminate() resolves without an exit unless
// the test fires one, as for a thread blocked in native code.
function stalledWorker(overrides = {}) {
	const worker = new EventEmitter();
	Object.assign(worker, {
		threadId: 9001,
		unexpectedRestarts: 0,
		replacements: 0,
		terminated: 0,
		terminate() {
			this.terminated++;
			return Promise.resolve();
		},
		startUnexpectedReplacement() {
			this.replacements++;
		},
		...overrides,
	});
	return worker;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('recycleWorker', () => {
	let tracked = [];
	function track(worker) {
		workers.push(worker);
		tracked.push(worker);
		return worker;
	}
	afterEach(() => {
		for (const worker of tracked) {
			const index = workers.indexOf(worker);
			if (index !== -1) workers.splice(index, 1);
			worker.emit('exit'); // clears its watchdog and the module's stuck set
		}
		tracked = [];
	});

	it('terminates the worker and leaves its replacement to the crash restart that its exit takes', () => {
		const worker = track(stalledWorker());
		assert.strictEqual(recycleWorker(worker, 'test'), true);
		assert.strictEqual(worker.terminated, 1);
		assert.notStrictEqual(worker.wasShutdown, true, 'its exit must count as unexpected, so the crash path restarts it');
		assert.strictEqual(worker.replacements, 0, 'never a replacement beside a worker that has not exited');
	});

	it('never starts a replacement beside a worker that does not exit', async () => {
		const worker = track(stalledWorker());
		const timeout = getTerminateTimeout();
		setTerminateTimeout(50);
		try {
			recycleWorker(worker, 'test');
			await delay(150);
			assert.strictEqual(worker.replacements, 0);
		} finally {
			setTerminateTimeout(timeout);
		}
	});

	it('recycles a worker once', () => {
		const worker = track(stalledWorker());
		assert.strictEqual(recycleWorker(worker, 'test'), true);
		assert.strictEqual(recycleWorker(worker, 'test'), false);
		assert.strictEqual(worker.terminated, 1);
	});

	it('names why it refuses', () => {
		assert.strictEqual(recycleRefusal(track(stalledWorker())), undefined);
		assert.match(recycleRefusal(stalledWorker()), /not a worker this thread manages/);
		assert.match(recycleRefusal(track(stalledWorker({ wasShutdown: true }))), /already stopping/);
		assert.match(recycleRefusal(track(stalledWorker({ usesUwsBackend: true }))), /uWebSockets/);
		assert.match(recycleRefusal(track(stalledWorker({ unexpectedRestarts: 50 }))), /restart budget/);
		assert.match(recycleRefusal(track(stalledWorker({ autoRestartRefused: () => true }))), /does not restart workers/);
		assert.strictEqual(canRecycleWorker(track(stalledWorker({ usesUwsBackend: true }))), false);
	});

	it('refuses without terminating', () => {
		const worker = track(stalledWorker({ usesUwsBackend: true }));
		assert.strictEqual(recycleWorker(worker, 'test'), false);
		assert.strictEqual(worker.terminated, 0);
	});
});

describe('startReplacementWithRetry', () => {
	let timeout;
	beforeEach(() => {
		timeout = getTerminateTimeout();
		setTerminateTimeout(20);
	});
	afterEach(() => setTerminateTimeout(timeout));

	it('restarts a crashed worker of any type once, unchanged, when its start succeeds', async () => {
		let exhausted = 0;
		const plainHttpWorker = stalledWorker({ name: 'http', threadId: 7 });
		startReplacementWithRetry(plainHttpWorker, () => exhausted++);
		await delay(100);
		assert.strictEqual(plainHttpWorker.replacements, 1);
		assert.strictEqual(exhausted, 0);
	});

	it('retries a start that throws, with backoff, until one succeeds', async () => {
		let attempts = 0;
		let started = 0;
		const worker = stalledWorker({
			startUnexpectedReplacement() {
				if (++attempts < 3) throw new Error('no threads left');
				started++;
			},
		});
		startReplacementWithRetry(worker, () => assert.fail('not exhausted'));
		await delay(200);
		assert.strictEqual(attempts, 3);
		assert.strictEqual(started, 1);
	});

	it('stops retrying once its pool no longer restarts workers', async () => {
		let attempts = 0;
		let refused = false;
		const worker = stalledWorker({
			autoRestartRefused: () => refused,
			startUnexpectedReplacement() {
				attempts++;
				refused = true;
				throw new Error('no threads left');
			},
		});
		startReplacementWithRetry(worker, () => {});
		await delay(200);
		assert.strictEqual(attempts, 1);
	});

	it('charges failed starts to the replacement’s restart count', async () => {
		let attempts = 0;
		const charged = [];
		const worker = stalledWorker({
			startUnexpectedReplacement(failedStarts) {
				charged.push(failedStarts);
				if (++attempts < 3) throw new Error('no threads left');
			},
		});
		startReplacementWithRetry(worker, () => {});
		await delay(200);
		assert.deepStrictEqual(charged, [0, 1, 2]);
	});

	it('does not start once its slot was retired by a stop, even after the worker exited', () => {
		const worker = stalledWorker({ slotRetired: () => true });
		startReplacementWithRetry(worker, () => {});
		assert.strictEqual(worker.replacements, 0);
	});

	it('does not start for a worker stopped for good', () => {
		const worker = stalledWorker({ wasPermanentlyStopped: true });
		startReplacementWithRetry(worker, () => {});
		assert.strictEqual(worker.replacements, 0);
	});

	it('reports exhaustion once the restart budget is spent', () => {
		let exhausted = 0;
		const worker = stalledWorker({
			unexpectedRestarts: 49,
			startUnexpectedReplacement() {
				throw new Error('no threads left');
			},
		});
		startReplacementWithRetry(worker, () => exhausted++);
		assert.strictEqual(exhausted, 1);
	});
});
