import assert from 'node:assert';
import {
	blobSaveBelowResume,
	discardIncomingTransfer,
	dropDiscardedChunk,
	retireFailedCopyTieTargets,
} from '#src/pro/replication/replicationConnection';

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
		assert.strictEqual(skipped.size, 0);
	});

	it('still tombstones and ends a transfer that is mid-stream when an alias reuses it', () => {
		const skipped = new Map();
		const stream = fakeStream();
		const inFlight = new Map([['f1/1', stream]]);
		discardIncomingTransfer('f1/1', inFlight, skipped, () => {}, true);
		assert.ok(skipped.has('f1/1'));
		assert.strictEqual(stream.destroyed, 1);
	});

	it('releases an ended transfer without a tombstone', () => {
		const skipped = new Map();
		const inFlight = new Map([['f1/1', fakeStream({ ended: true })]]);
		const released = [];
		discardIncomingTransfer('f1/1', inFlight, skipped, (fileId) => released.push(fileId), true);
		assert.strictEqual(inFlight.size, 0);
		assert.strictEqual(skipped.size, 0);
		assert.deepStrictEqual(released, ['f1']);
	});

	it('leaves a transfer a record is consuming alone', () => {
		const skipped = new Map();
		const stream = fakeStream({ connected: true });
		discardIncomingTransfer('f1/1', new Map([['f1/1', stream]]), skipped, () => {});
		assert.strictEqual(skipped.size, 0);
		assert.strictEqual(stream.destroyed, 0);
	});
});

describe('dropDiscardedChunk', () => {
	function drop(finished, inFlight, skipped, released) {
		dropDiscardedChunk(
			'file:f1',
			'f1',
			finished,
			inFlight,
			skipped,
			() => {},
			(fileId) => released?.push(fileId)
		);
	}

	it('leaves a destroyed stream for a transfer that lost a chunk, so a claimant cannot save its remainder', () => {
		const skipped = new Map([['file:f1', 0]]);
		const inFlight = new Map();
		drop(false, inFlight, skipped);
		const stream = inFlight.get('file:f1');
		assert.strictEqual(stream.destroyed, true);
		drop(false, inFlight, skipped);
		assert.strictEqual(inFlight.get('file:f1'), stream);
	});

	it('forgets the transfer at its final chunk', () => {
		const skipped = new Map([['file:f1', 0]]);
		const inFlight = new Map();
		const released = [];
		drop(false, inFlight, skipped);
		drop(true, inFlight, skipped, released);
		assert.strictEqual(inFlight.size, 0);
		assert.strictEqual(skipped.size, 0);
		assert.deepStrictEqual(released, ['f1']);
	});

	it('leaves nothing behind for a transfer dropped whole', () => {
		const skipped = new Map([['file:f1', 0]]);
		const inFlight = new Map();
		const released = [];
		drop(true, inFlight, skipped, released);
		assert.strictEqual(inFlight.size, 0);
		assert.strictEqual(skipped.size, 0);
		assert.deepStrictEqual(released, []);
	});
});

describe('blobSaveBelowResume', () => {
	it('counts a key at or below the resume start as unreplayable', () => {
		assert.strictEqual(
			blobSaveBelowResume(() => 10, 10),
			true
		);
		assert.strictEqual(
			blobSaveBelowResume(() => 10, 9),
			true
		);
	});

	it('leaves a key above the resume start, or any key re-sent in append order, to the reconnect', () => {
		assert.strictEqual(
			blobSaveBelowResume(() => 10, 11),
			false
		);
		assert.strictEqual(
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
		assert.strictEqual(below, true);
		assert.strictEqual(warnings.length, 1);
	});
});

describe('retireFailedCopyTieTargets', () => {
	const fileIdOf = (blob) => blob.fileId;

	it('drops a queued copy row whose save failed before its frame committed, so its re-delivery is not a tie', () => {
		const failed = { fileId: 'f1' };
		const pending = { fileId: 'f2' };
		const queuedRows = new Map([
			[
				't',
				new Map([
					['k1', { version: 1, nodeId: 2, blob: failed }],
					['k2', { version: 1, nodeId: 2, blob: pending }],
					['k3', { version: 1, nodeId: 2, blob: undefined }],
				]),
			],
			['u', new Map([['k1', { version: 1, nodeId: 2, blob: failed }]])],
		]);
		assert.strictEqual(retireFailedCopyTieTargets('f1', new Map(), queuedRows, fileIdOf), false);
		assert.deepStrictEqual([...queuedRows.keys()], ['t']);
		assert.deepStrictEqual([...queuedRows.get('t').keys()], ['k2', 'k3']);
	});

	it('drops the aliases of the failed file and keeps the others', () => {
		const aliases = new Map([
			['s1', { blob: { fileId: 'f1' } }],
			['s2', { blob: { fileId: 'f2' } }],
			['s3', { blob: { fileId: 'f1' } }],
		]);
		assert.strictEqual(retireFailedCopyTieTargets('f1', aliases, new Map(), fileIdOf), true);
		assert.deepStrictEqual([...aliases.keys()], ['s2']);
	});
});
