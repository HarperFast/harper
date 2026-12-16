import assert from 'node:assert/strict';
import { blobSaveBelowResume, discardIncomingTransfer } from '#src/pro/replication/replicationConnection';

function fakeStream({ ended = false, connected = false } = {}) {
	return {
		fileId: 'f1',
		writableEnded: ended,
		connectedToBlob: connected,
		destroyed: 0,
		destroy() {
			this.destroyed++;
		},
	};
}

describe('discardIncomingTransfer', () => {
	it('tombstones a transfer whose chunks have not arrived, so they are dropped on sight', () => {
		const skipped = new Map();
		discardIncomingTransfer('f1/1', new Map(), skipped, () => {});
		assert.ok(skipped.has('f1/1'));
	});

	it('leaves no tombstone for a finished transfer an alias reuses, so a later send of the file key is kept', () => {
		const skipped = new Map();
		discardIncomingTransfer('f1/1', new Map(), skipped, () => {}, true);
		assert.equal(skipped.size, 0);
	});

	it('still tombstones and ends a transfer that is mid-stream when an alias reuses it', () => {
		const skipped = new Map();
		const stream = fakeStream();
		const inFlight = new Map([['f1/1', stream]]);
		discardIncomingTransfer('f1/1', inFlight, skipped, () => {}, true);
		assert.ok(skipped.has('f1/1'));
		assert.equal(stream.destroyed, 1);
	});

	it('releases an ended transfer without a tombstone', () => {
		const skipped = new Map();
		const inFlight = new Map([['f1/1', fakeStream({ ended: true })]]);
		const released = [];
		discardIncomingTransfer('f1/1', inFlight, skipped, (fileId) => released.push(fileId), true);
		assert.equal(inFlight.size, 0);
		assert.equal(skipped.size, 0);
		assert.deepEqual(released, ['f1']);
	});

	it('leaves a transfer a record is consuming alone', () => {
		const skipped = new Map();
		const stream = fakeStream({ connected: true });
		discardIncomingTransfer('f1/1', new Map([['f1/1', stream]]), skipped, () => {});
		assert.equal(skipped.size, 0);
		assert.equal(stream.destroyed, 0);
	});
});

describe('blobSaveBelowResume', () => {
	it('counts a key at or below the resume start as unreplayable', () => {
		assert.equal(
			blobSaveBelowResume(() => 10, 10),
			true
		);
		assert.equal(
			blobSaveBelowResume(() => 10, 9),
			true
		);
	});

	it('leaves a key above the resume start, or any key re-sent in append order, to the reconnect', () => {
		assert.equal(
			blobSaveBelowResume(() => 10, 11),
			false
		);
		assert.equal(
			blobSaveBelowResume(() => undefined, 1),
			false
		);
	});

	it('treats a resume start it cannot read as unreplayable instead of throwing', () => {
		const warnings = [];
		const below = blobSaveBelowResume(
			() => {
				throw new Error('EIO');
			},
			5,
			{ warn: (...args) => warnings.push(args) }
		);
		assert.equal(below, true);
		assert.equal(warnings.length, 1);
	});
});
