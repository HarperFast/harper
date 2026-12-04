'use strict';

const assert = require('node:assert');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { AcquisitionScope } = require('#src/dataLayer/archiveSources/scope');

/** A resource that closes when destroyed, or never if `closes` is false. */
function resource({ closes = true } = {}) {
	const emitter = new EventEmitter();
	emitter.destroyed = 0;
	emitter.destroy = () => {
		emitter.destroyed++;
		if (closes) setImmediate(() => emitter.emit('close'));
	};
	return emitter;
}

describe('AcquisitionScope', function () {
	this.timeout(20000);

	it('settles once every tracked resource has closed, including one that closed before settle', async function () {
		const scope = new AcquisitionScope({ deadline: Date.now() + 10000, idleTimeoutMs: 10000 });
		const early = new PassThrough();
		const late = resource();
		scope.track(early);
		scope.track(late);
		early.destroy();
		await once(early, 'close', { signal: AbortSignal.timeout(5000) });
		await scope.settle();
		assert.strictEqual(late.destroyed, 1);
		assert.ok(scope.signal.aborted);
	});

	it('destroys a resource tracked after it was aborted, and absorbs its late error', async function () {
		const scope = new AcquisitionScope({ deadline: Date.now() + 10000, idleTimeoutMs: 10000 });
		await scope.settle();
		const late = resource();
		scope.track(late);
		assert.strictEqual(late.destroyed, 1);
		late.emit('error', new Error('late socket error'));
	});

	it('settles at once over a resource that had already closed when it was tracked', async function () {
		const scope = new AcquisitionScope({ deadline: Date.now() + 10000, idleTimeoutMs: 10000 });
		const closed = new PassThrough();
		closed.destroy();
		await once(closed, 'close', { signal: AbortSignal.timeout(5000) });
		scope.track(closed);
		const started = Date.now();
		await scope.settle();
		assert.ok(Date.now() - started < 1000);
	});

	it('does not wait forever on a resource that never closes', async function () {
		const scope = new AcquisitionScope({ deadline: Date.now() + 10000, idleTimeoutMs: 10000 });
		scope.track(resource({ closes: false }));
		const started = Date.now();
		await scope.settle();
		assert.ok(Date.now() - started < 10000);
	});

	it('aborts at the deadline and when idle, and not once its timers are stopped', async function () {
		const deadline = new AcquisitionScope({ deadline: Date.now() + 50, idleTimeoutMs: 10000 });
		await new Promise((resolve) => deadline.signal.addEventListener('abort', resolve));
		assert.strictEqual(deadline.signal.reason.transportCode, 'DEADLINE');
		const idle = new AcquisitionScope({ deadline: Date.now() + 10000, idleTimeoutMs: 50 });
		await new Promise((resolve) => idle.signal.addEventListener('abort', resolve));
		assert.strictEqual(idle.signal.reason.transportCode, 'IDLE_TIMEOUT');
		await Promise.all([deadline.settle(), idle.settle()]);

		const stopped = new AcquisitionScope({ deadline: Date.now() + 50, idleTimeoutMs: 50 });
		stopped.stopTimers();
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.strictEqual(stopped.signal.aborted, false);
		await stopped.settle();
	});
});
