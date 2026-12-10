import assert from 'node:assert';
import { shouldFireStallKick } from '#src/pro/replication/subscriptionManager';

const ARMED_AT = 1_000;
const WORKER = {};

function makeEntry(overrides = {}) {
	return { receiveStallReconnectAt: ARMED_AT, connectGeneration: 3, worker: WORKER, ...overrides };
}

function verdict(entry, overrides = {}) {
	return shouldFireStallKick({
		current: entry,
		armed: entry,
		armedWorker: entry.worker,
		armedAt: ARMED_AT,
		armedGeneration: 3,
		stalledAtWatermark: 500,
		currentWatermark: 500,
		...overrides,
	});
}

describe('shouldFireStallKick', () => {
	it('fires when the entry is unchanged and no data has arrived', () => {
		assert.deepEqual(verdict(makeEntry()), { fire: true, releaseThrottle: false });
	});

	it('does not fire for a superseded entry, and does not release a stamp it does not own', () => {
		const entry = makeEntry();
		assert.deepEqual(verdict(entry, { current: makeEntry() }), { fire: false, releaseThrottle: false });
	});

	it('does not fire once a newer reconcile re-stamped the throttle', () => {
		assert.deepEqual(verdict(makeEntry({ receiveStallReconnectAt: 2000 })), { fire: false, releaseThrottle: false });
	});

	it('does not fire for an entry that has since unsubscribed', () => {
		assert.deepEqual(verdict(makeEntry({ unsubscribed: true })), { fire: false, releaseThrottle: false });
	});

	it('releases the throttle when the leg reconnected inside the stagger window', () => {
		assert.deepEqual(verdict(makeEntry({ connectGeneration: 4 })), { fire: false, releaseThrottle: true });
	});

	it('releases the throttle when the entry moved to another worker inside the stagger window', () => {
		const armedWorker = {};
		const entry = makeEntry({ worker: {} });
		assert.deepEqual(verdict(entry, { armedWorker }), { fire: false, releaseThrottle: true });
	});

	it('treats a missing connectGeneration as generation 0', () => {
		const entry = { receiveStallReconnectAt: ARMED_AT };
		assert.deepEqual(verdict(entry, { armedGeneration: 0 }), { fire: true, releaseThrottle: false });
		assert.deepEqual(verdict(entry, { armedGeneration: 1 }), { fire: false, releaseThrottle: true });
	});

	// Progress means the stall resolved on its own: no kick is owed and the stamp correctly records the
	// epoch, so it must NOT be released.
	it('does not fire, or release, when the watermark advanced', () => {
		assert.deepEqual(verdict(makeEntry(), { currentWatermark: 900 }), { fire: false, releaseThrottle: false });
	});

	it('fires when either watermark is unavailable', () => {
		assert.deepEqual(verdict(makeEntry(), { currentWatermark: undefined }), { fire: true, releaseThrottle: false });
		assert.deepEqual(verdict(makeEntry(), { stalledAtWatermark: undefined }), { fire: true, releaseThrottle: false });
	});
});
