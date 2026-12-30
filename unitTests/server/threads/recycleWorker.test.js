'use strict';

const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { ITC_EVENT_TYPES } = require('#src/utility/hdbTerms');
const path = require('node:path');
const {
	recycleWorker,
	canRecycleWorker,
	restartWorkers,
	setRootComponentsReload,
	recycleRefusal,
	startReplacementWithRetry,
	startUnexpectedReplacementFor,
	startWorker,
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
const harperLogger =
	require('#src/utility/logging/harper_logger').default || require('#src/utility/logging/harper_logger');

// Fails the test, rather than hanging the suite, if a retired worker never exits.
function exitOf(worker, ms = 5_000) {
	if (worker.threadId === -1) return Promise.resolve();
	let timer;
	return Promise.race([
		new Promise((resolve) => worker.once('exit', resolve)),
		new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error(`worker ${worker.threadId} did not exit within ${ms}ms`)), ms);
		}),
	]).finally(() => clearTimeout(timer));
}

function recordStatuses() {
	const statuses = [];
	const original = harperLogger.status;
	harperLogger.status = (options) => {
		statuses.push(options);
		return { error() {}, warn() {} };
	};
	return { statuses, restore: () => (harperLogger.status = original) };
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
		assert.match(recycleRefusal(track(stalledWorker({ unexpectedRestarts: 50 }))), /restart budget/);
		assert.match(recycleRefusal(track(stalledWorker({ autoRestartRefused: () => true }))), /does not restart workers/);
		assert.strictEqual(canRecycleWorker(track(stalledWorker({ unexpectedRestarts: 50 }))), false);
	});

	it('refuses without terminating', () => {
		const worker = track(stalledWorker({ unexpectedRestarts: 50 }));
		assert.strictEqual(recycleWorker(worker, 'test'), false);
		assert.strictEqual(worker.terminated, 0);
	});

	it('leaves the worker unrecycled, and pickable again, when its terminate throws', () => {
		const worker = track(
			stalledWorker({
				terminate() {
					throw new Error('terminate failed');
				},
			})
		);
		assert.strictEqual(recycleWorker(worker, 'test'), false);
		assert.notStrictEqual(worker.recycled, true);
		assert.strictEqual(recycleRefusal(worker), undefined);
	});

	it('leaves the worker unrecycled when its terminate rejects while it is still running', async () => {
		const worker = track(stalledWorker({ terminate: () => Promise.reject(new Error('terminate failed')) }));
		assert.strictEqual(recycleWorker(worker, 'test'), true);
		await delay(0);
		assert.notStrictEqual(worker.recycled, true);
		assert.strictEqual(recycleRefusal(worker), undefined);
	});

	it('raises threads.recycle-stuck while a recycled worker has not exited, and resolves it at exit', async () => {
		const timeout = getTerminateTimeout();
		const { statuses, restore } = recordStatuses();
		setTerminateTimeout(20);
		try {
			const worker = track(stalledWorker());
			recycleWorker(worker, 'test');
			await delay(80);
			const stuck = () =>
				statuses.filter((s) => s.problem === 'threads.recycle-stuck' || s.resolves === 'threads.recycle-stuck');
			assert.deepStrictEqual(stuck(), [{ problem: 'threads.recycle-stuck' }]);
			worker.emit('exit');
			assert.deepStrictEqual(stuck().at(-1), { resolves: 'threads.recycle-stuck' });
		} finally {
			restore();
			setTerminateTimeout(timeout);
		}
	});
});

describe('a rolling restart that reaches a worker being recycled (harper#5189)', () => {
	// An overlapping type, as the race needs.
	const TYPE = 'replication';
	let tracked = [];
	function recyclingWorker(threadId) {
		const worker = stalledWorker({ threadId, name: TYPE, posted: [], copies: 0 });
		worker.postMessage = (message) => {
			worker.posted.push(message.type);
			if (message.type === 'shutdown') setImmediate(() => exitWorker(worker));
		};
		// A copy that dies before it starts, so a regression fails at once rather than at the start backstop.
		worker.startCopy = () => {
			worker.copies++;
			const copy = stalledWorker({ name: TYPE });
			setImmediate(() => copy.emit('exit'));
			return copy;
		};
		workers.push(worker);
		tracked.push(worker);
		return worker;
	}
	// Its exit, then the replacement start the crash restart makes (startUnexpectedReplacementFor).
	function crashRestart(worker, replacementStarts) {
		exitWorker(worker);
		const replacement = new EventEmitter();
		startUnexpectedReplacementFor(
			worker,
			{},
			0,
			() => replacement,
			() => false
		);
		setImmediate(() =>
			replacementStarts
				? replacement.emit('message', { type: ITC_EVENT_TYPES.CHILD_STARTED })
				: replacement.emit('exit')
		);
	}
	// Fails, rather than waiting forever, when the restart never waits on the worker.
	async function untilMoreExitListeners(worker, count) {
		const deadline = Date.now() + 10_000;
		while (worker.listenerCount('exit') <= count) {
			if (Date.now() > deadline) assert.fail('the restart never waited on the recycling worker');
			await delay(5);
		}
	}
	function exitWorker(worker) {
		const index = workers.indexOf(worker);
		if (index !== -1) workers.splice(index, 1);
		worker.emit('exit');
	}
	before(() => setRootComponentsReload(async () => {}));
	after(() => setRootComponentsReload(undefined));
	afterEach(() => {
		for (const worker of tracked) exitWorker(worker);
		tracked = [];
	});

	it('leaves it to the crash restart its exit takes, instead of marking that exit intentional', async () => {
		const worker = recyclingWorker(9101);
		assert.strictEqual(recycleWorker(worker, 'test'), true);
		const listening = worker.listenerCount('exit');
		const restarting = restartWorkers(TYPE, 1, true);
		// Exits only once the restart waits on it, so the case covers that wait.
		await untilMoreExitListeners(worker, listening);
		crashRestart(worker, true);
		const result = await restarting;
		assert.notStrictEqual(worker.wasShutdown, true, 'its exit must still count as unexpected');
		assert.deepStrictEqual(worker.posted, []);
		assert.strictEqual(worker.copies, 0, 'no replacement of the rollout’s own beside the crash restart');
		assert.deepStrictEqual(result, { workersKeptOnOldCode: 0, replacementsNotStarted: 0 });
	});

	it('reports its slot as not replaced when the crash restart’s replacement exits before it starts', async () => {
		const worker = recyclingWorker(9105);
		assert.strictEqual(recycleWorker(worker, 'test'), true);
		const listening = worker.listenerCount('exit');
		const restarting = restartWorkers(TYPE, 1, true);
		await untilMoreExitListeners(worker, listening);
		crashRestart(worker, false);
		assert.deepStrictEqual(await restarting, { workersKeptOnOldCode: 0, replacementsNotStarted: 1 });
	});

	it('reports its slot as not replaced when it has not exited by the restart’s bound', async () => {
		const worker = recyclingWorker(9103);
		assert.strictEqual(recycleWorker(worker, 'test'), true);
		const timeout = getTerminateTimeout();
		setTerminateTimeout(50);
		try {
			const listening = worker.listenerCount('exit');
			const result = await restartWorkers(TYPE, 1, true);
			assert.deepStrictEqual(result, { workersKeptOnOldCode: 0, replacementsNotStarted: 1 });
			assert.notStrictEqual(worker.wasShutdown, true);
			assert.strictEqual(worker.listenerCount('exit'), listening, 'no listener left on a worker that stays stuck');
		} finally {
			setTerminateTimeout(timeout);
		}
	});

	it('reports a worker whose terminate rejected as kept on old code', async () => {
		const worker = recyclingWorker(9104);
		let rejectTerminate;
		worker.terminate = () => new Promise((_, reject) => (rejectTerminate = reject));
		assert.strictEqual(recycleWorker(worker, 'test'), true);
		const timeout = getTerminateTimeout();
		setTerminateTimeout(50);
		try {
			const restarting = restartWorkers(TYPE, 1, true);
			const listening = worker.listenerCount('exit');
			await untilMoreExitListeners(worker, listening);
			rejectTerminate(new Error('terminate failed'));
			assert.deepStrictEqual(await restarting, { workersKeptOnOldCode: 1, replacementsNotStarted: 0 });
		} finally {
			setTerminateTimeout(timeout);
		}
	});

	it('still stops it when the restart only stops workers', async () => {
		const worker = recyclingWorker(9102);
		assert.strictEqual(recycleWorker(worker, 'test'), true);
		await restartWorkers(TYPE, 1, false);
		assert.strictEqual(worker.wasShutdown, true, 'a stopped slot is not restarted when the recycle exits');
		assert.ok(worker.posted.includes('shutdown'));
	});
});

describe('startReplacementWithRetry', () => {
	let timeout;
	beforeEach(() => {
		timeout = getTerminateTimeout();
		setTerminateTimeout(20);
	});
	// Unset if beforeEach threw; restoring undefined would hide that failure behind another.
	afterEach(() => {
		if (timeout !== undefined) setTerminateTimeout(timeout);
	});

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
		const deadline = Date.now() + 5_000;
		while (started === 0 && Date.now() < deadline) await delay(10);
		assert.strictEqual(attempts, 3);
		assert.strictEqual(started, 1);
	});

	it('does not retry, or report exhaustion, once the slot is no longer wanted', () => {
		let exhausted = 0;
		const worker = stalledWorker({
			unexpectedRestarts: 49,
			startUnexpectedReplacement() {
				this.wasPermanentlyStopped = true;
				throw new Error('no threads left');
			},
		});
		startReplacementWithRetry(worker, () => exhausted++);
		assert.strictEqual(exhausted, 0);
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

	it('starts nothing from a pending retry once the pool stops restarting the slot', async () => {
		let attempts = 0;
		let refused = false;
		const worker = stalledWorker({
			autoRestartRefused: () => refused,
			startUnexpectedReplacement() {
				attempts++;
				throw new Error('no threads left');
			},
		});
		startReplacementWithRetry(worker, () => {});
		refused = true; // the slot's shutdown began while the retry timer was pending
		await delay(150);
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
		const deadline = Date.now() + 5_000;
		while (charged.length < 3 && Date.now() < deadline) await delay(10);
		assert.deepStrictEqual(charged, [0, 1, 2]);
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

describe('startUnexpectedReplacementFor (the real replacement start)', () => {
	let timeout;
	beforeEach(() => {
		timeout = getTerminateTimeout();
		setTerminateTimeout(20);
	});
	// Unset if beforeEach threw; restoring undefined would hide that failure behind another.
	afterEach(() => {
		if (timeout !== undefined) setTerminateTimeout(timeout);
	});

	// A worker whose startUnexpectedReplacement is the production one, with startWorker and the release hold injected.
	function realWorker({ unexpectedRestarts = 0, start, defer = () => false }) {
		const options = {};
		const worker = stalledWorker({ unexpectedRestarts });
		worker.startUnexpectedReplacement = (failedStarts = 0) =>
			startUnexpectedReplacementFor(worker, options, failedStarts, start, defer);
		return { worker, options };
	}

	it('charges exactly one restart for a start that succeeds', () => {
		let starts = 0;
		const { worker, options } = realWorker({ unexpectedRestarts: 3, start: () => starts++ });
		startReplacementWithRetry(worker, () => assert.fail('not exhausted'));
		assert.strictEqual(starts, 1);
		assert.strictEqual(options.unexpectedRestarts, 4);
	});

	it('charges each failed immediate start and retries with backoff', async () => {
		const charged = [];
		let attempts = 0;
		const holder = {};
		const { worker, options } = realWorker({
			unexpectedRestarts: 2,
			start: () => {
				charged.push(holder.options.unexpectedRestarts);
				if (++attempts < 3) throw new Error('no threads left');
			},
		});
		holder.options = options;
		startReplacementWithRetry(worker, () => assert.fail('not exhausted'));
		const deadline = Date.now() + 5_000;
		while (attempts < 3 && Date.now() < deadline) await delay(10);
		assert.deepStrictEqual(charged, [3, 4, 5], 'restarts + 1 + failed starts');
	});

	it('sends a held start that throws through the same retry, keeping its failed-start count', async () => {
		let held;
		const charged = [];
		const holder = {};
		let attempts = 0;
		const { worker, options } = realWorker({
			start: () => {
				charged.push(holder.options.unexpectedRestarts);
				if (++attempts < 2) throw new Error('no threads left');
			},
			defer: (_options, start) => {
				if (held) return false; // the release has been decided by the retry
				held = start;
				return true;
			},
		});
		holder.options = options;
		startReplacementWithRetry(worker, () => assert.fail('not exhausted'));
		assert.strictEqual(attempts, 0, 'held behind the release');
		held();
		const deadline = Date.now() + 5_000;
		while (attempts < 2 && Date.now() < deadline) await delay(10);
		assert.deepStrictEqual(charged, [1, 2]);
	});

	it('waits for a half-started worker to exit before the next attempt', async () => {
		const partial = new EventEmitter();
		partial.threadId = 77;
		let attempts = 0;
		const { worker } = realWorker({
			start: () => {
				if (++attempts === 1) throw Object.assign(new Error('onStarted failed'), { partialWorker: partial });
			},
		});
		startReplacementWithRetry(worker, () => assert.fail('not exhausted'));
		await delay(150);
		assert.strictEqual(attempts, 1, 'no second start while the first constructed worker is alive');
		partial.emit('exit');
		const deadline = Date.now() + 5_000;
		while (attempts < 2 && Date.now() < deadline) await delay(10);
		assert.strictEqual(attempts, 2);
	});

	it('reports exhaustion when a held start throws with the budget spent', () => {
		let held;
		let exhausted = 0;
		const { worker } = realWorker({
			unexpectedRestarts: 49,
			start: () => {
				throw new Error('no threads left');
			},
			defer: (_options, start) => {
				held = start;
				return true;
			},
		});
		startReplacementWithRetry(worker, () => exhausted++);
		held();
		assert.strictEqual(exhausted, 1);
	});
});

describe('startWorker when wiring a constructed worker throws', () => {
	it('retires and terminates that worker before rethrowing, so a retry cannot leave two', async () => {
		let constructed;
		assert.throws(
			() =>
				startWorker(path.join(__dirname, 'stuckWorker-fixture.cjs'), {
					name: 'http-test',
					workerIndex: 0,
					threadCount: 1,
					autoRestart: false,
					argv: ['--acknowledge'],
					onStarted(worker) {
						constructed = worker;
						throw new Error('onStarted failed');
					},
				}),
			/onStarted failed/
		);
		assert.strictEqual(constructed.wasShutdown, true);
		assert.strictEqual(workers.includes(constructed), false, 'out of placement before it exits');
		await exitOf(constructed);
	});

	it('carries the worker on a wrapper when the thrown error cannot take it', async () => {
		let constructed;
		const frozen = Object.freeze(new Error('frozen failure'));
		let caught;
		try {
			startWorker(path.join(__dirname, 'stuckWorker-fixture.cjs'), {
				name: 'http-test',
				workerIndex: 0,
				threadCount: 1,
				autoRestart: false,
				argv: ['--acknowledge'],
				onStarted(worker) {
					constructed = worker;
					throw frozen;
				},
			});
		} catch (error) {
			caught = error;
		}
		assert.strictEqual(caught.partialWorker, constructed);
		assert.strictEqual(caught.cause, frozen);
		assert.strictEqual(Object.keys(caught).includes('partialWorker'), false, 'logging the error skips the Worker');
		await exitOf(constructed);
	});
});
