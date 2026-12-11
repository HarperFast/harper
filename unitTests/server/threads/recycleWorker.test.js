'use strict';

const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const {
	recycleWorker,
	canRecycleWorker,
	recycleRefusal,
	restartWorkers,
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
		}
		tracked = [];
	});

	it('marks the worker shut down, terminates it without waiting, and starts one replacement', () => {
		const worker = track(stalledWorker());
		assert.strictEqual(recycleWorker(worker, 'test'), true);
		assert.strictEqual(worker.wasShutdown, true, 'its eventual exit must not auto-restart it');
		assert.strictEqual(worker.terminated, 1);
		worker.emit('exit');
		assert.strictEqual(worker.replacements, 1);
	});

	it('starts the replacement even if the stalled worker never exits', async () => {
		const worker = track(stalledWorker());
		const preStarts = process.platform !== 'darwin' && process.platform !== 'win32' && !globalThis.Bun;
		const timeout = getTerminateTimeout();
		setTerminateTimeout(50);
		try {
			recycleWorker(worker, 'test');
			if (!preStarts) assert.strictEqual(worker.replacements, 0, 'waits for the exit to free its ports first');
			await new Promise((resolve) => setTimeout(resolve, 200));
			assert.strictEqual(worker.replacements, 1);
			worker.emit('exit');
			assert.strictEqual(worker.replacements, 1, 'a late exit does not start a second one');
		} finally {
			setTerminateTimeout(timeout);
		}
	});

	it('contains a replacement that fails to start', () => {
		const worker = track(
			stalledWorker({
				startUnexpectedReplacement() {
					throw new Error('no threads left');
				},
			})
		);
		const started = recycleWorker(worker, 'test');
		assert.doesNotThrow(() => worker.emit('exit'));
		// Where the replacement starts at once, its failure leaves the worker eligible for a later attempt.
		if (!started) {
			assert.strictEqual(worker.wasShutdown, false);
			assert.strictEqual(worker.recycled, false, 'a failed recycle must not hold a slot of the never-exited cap');
		}
	});

	describe('when the replacement waits for the exit (an isolated application worker, on every platform)', () => {
		let timeout;
		beforeEach(() => {
			timeout = getTerminateTimeout();
			setTerminateTimeout(50);
		});
		afterEach(() => setTerminateTimeout(timeout));
		const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

		it('starts it on the exit, once', async () => {
			const worker = track(stalledWorker({ application: 'app' }));
			recycleWorker(worker, 'test');
			assert.strictEqual(worker.replacements, 0);
			worker.emit('exit');
			assert.strictEqual(worker.replacements, 1);
			await delay(100);
			assert.strictEqual(worker.replacements, 1, 'the fallback timer was cleared');
		});

		it('starts it after the termination timeout when no exit comes', async () => {
			const worker = track(stalledWorker({ application: 'app' }));
			recycleWorker(worker, 'test');
			await delay(150);
			assert.strictEqual(worker.replacements, 1);
		});

		it('leaves a still-running worker to restart on its own exit when the start throws', async () => {
			const worker = track(
				stalledWorker({
					application: 'app',
					startUnexpectedReplacement() {
						throw new Error('no threads left');
					},
				})
			);
			recycleWorker(worker, 'test');
			await delay(150);
			assert.strictEqual(worker.wasShutdown, false);
			assert.strictEqual(worker.recycled, false);
		});

		it('does not start one for a worker stopped for good while it waited', () => {
			const worker = track(stalledWorker({ application: 'app' }));
			recycleWorker(worker, 'test');
			worker.wasPermanentlyStopped = true;
			worker.emit('exit');
			assert.strictEqual(worker.replacements, 0);
		});

		it('keeps retrying with backoff once the worker has exited, until a start succeeds', async () => {
			let attempts = 0;
			let started = 0;
			const worker = track(
				stalledWorker({
					application: 'app',
					startUnexpectedReplacement() {
						if (++attempts < 3) throw new Error('no threads left');
						started++;
					},
				})
			);
			recycleWorker(worker, 'test');
			workers.splice(workers.indexOf(worker), 1);
			worker.emit('exit');
			await delay(500);
			assert.strictEqual(attempts, 3);
			assert.strictEqual(started, 1);
		});

		it('starts nothing for a pool stopped before the recycled worker exits', async () => {
			const worker = track(stalledWorker({ application: undefined, name: 'replication-test-pool' }));
			worker.application = 'app'; // takes the wait-for-exit path on every platform
			recycleWorker(worker, 'test');
			worker.application = undefined; // a pool member again, so the stop below matches it
			await restartWorkers('replication-test-pool', Infinity, false, null, undefined);
			assert.strictEqual(worker.recycleCancelled, true, 'the stop cancels the pending replacement');
			worker.emit('exit');
			await delay(150);
			assert.strictEqual(worker.replacements, 0);
		});
	});

	it('names why it refuses', () => {
		assert.strictEqual(recycleRefusal(track(stalledWorker())), undefined);
		assert.match(recycleRefusal(track(stalledWorker({ usesUwsBackend: true }))), /uWebSockets/);
		assert.match(recycleRefusal(track(stalledWorker({ unexpectedRestarts: 50 }))), /restart budget/);
		assert.match(recycleRefusal(track(stalledWorker({ autoRestartRefused: () => true }))), /does not restart workers/);
	});

	it('reports what it would refuse', () => {
		assert.strictEqual(canRecycleWorker(track(stalledWorker())), true);
		assert.strictEqual(canRecycleWorker(stalledWorker()), false);
		assert.strictEqual(canRecycleWorker(track(stalledWorker({ wasShutdown: true }))), false);
		assert.strictEqual(canRecycleWorker(track(stalledWorker({ usesUwsBackend: true }))), false);
		assert.strictEqual(canRecycleWorker(track(stalledWorker({ unexpectedRestarts: 50 }))), false);
	});

	it('refuses a worker it does not manage, or one already shut down', () => {
		const untracked = stalledWorker();
		assert.strictEqual(recycleWorker(untracked, 'test'), false);
		const stopping = track(stalledWorker({ wasShutdown: true }));
		assert.strictEqual(recycleWorker(stopping, 'test'), false);
		assert.strictEqual(stopping.terminated, 0);
	});

	it('refuses a uWebSockets.js worker, which terminating would abort the process', () => {
		const worker = track(stalledWorker({ usesUwsBackend: true }));
		assert.strictEqual(recycleWorker(worker, 'test'), false);
		assert.strictEqual(worker.terminated, 0);
		assert.notStrictEqual(worker.wasShutdown, true);
	});

	it('refuses a worker past the unexpected-restart limit', () => {
		const worker = track(stalledWorker({ unexpectedRestarts: 50 }));
		assert.strictEqual(recycleWorker(worker, 'test'), false);
		assert.strictEqual(worker.terminated, 0);
	});

	it('recycles a worker once: a second call is refused', () => {
		const worker = track(stalledWorker());
		assert.strictEqual(recycleWorker(worker, 'test'), true);
		assert.strictEqual(recycleWorker(worker, 'test'), false);
		worker.emit('exit');
		assert.strictEqual(worker.replacements, 1);
	});
});
