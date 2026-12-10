'use strict';

const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const {
	recycleWorker,
	canRecycleWorker,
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
		if (!started) assert.strictEqual(worker.wasShutdown, false);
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
