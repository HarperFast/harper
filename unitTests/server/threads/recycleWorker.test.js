'use strict';

const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { recycleWorker, workers } = require('#src/server/threads/manageThreads');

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
		// Where the platform cannot share ports the replacement waits for the exit; fire it either way.
		worker.emit('exit');
		assert.strictEqual(worker.replacements, 1);
	});

	it('starts the replacement even if the stalled worker never exits', async function () {
		if (process.platform !== 'darwin' && process.platform !== 'win32' && !globalThis.Bun) {
			const worker = track(stalledWorker());
			recycleWorker(worker, 'test');
			assert.strictEqual(worker.replacements, 1, 'pre-start platforms do not wait on the exit');
			return;
		}
		this.timeout(40_000);
		const worker = track(stalledWorker());
		recycleWorker(worker, 'test');
		assert.strictEqual(worker.replacements, 0, 'waits for the exit to free its ports first');
		const deadline = Date.now() + 35_000;
		while (worker.replacements === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
		assert.strictEqual(worker.replacements, 1, 'starts anyway once the termination timeout passes');
		worker.emit('exit');
		assert.strictEqual(worker.replacements, 1, 'a late exit does not start a second one');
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
