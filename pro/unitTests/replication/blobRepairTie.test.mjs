/**
 * The identity tie a repair-only GET_RECORD answer must pass before its bytes may be streamed into the
 * stored record's fileId (harper#2134). It fails closed on every axis: the version, the origin name, the
 * name's resolution through this node's own mapping, and the requester's own writes.
 */

import assert from 'node:assert';
import { blobRepairTie, storedEntryReferencesBlob } from '#src/pro/replication/replicationConnection';

const naming = {
	thisNodeName: 'C',
	localIdOf: (name) => ({ A: 3, B: 7, C: 0 })[name],
};

describe('blobRepairTie (harper#2134)', () => {
	it('ties the same version from the same origin, resolved by name through the local mapping', () => {
		assert.strictEqual(blobRepairTie({ version: 5, originNode: 'A' }, { version: 5, nodeId: 3 }, naming), true);
		assert.strictEqual(blobRepairTie({ version: 5, originNode: 'B' }, { version: 5, nodeId: 7 }, naming), true);
	});

	it('refuses a version mismatch, a missing version, and a non-numeric version', () => {
		assert.strictEqual(blobRepairTie({ version: 6, originNode: 'A' }, { version: 5, nodeId: 3 }, naming), false);
		assert.strictEqual(blobRepairTie({ originNode: 'A' }, { nodeId: 3 }, naming), false);
		assert.strictEqual(blobRepairTie({ version: '5', originNode: 'A' }, { version: '5', nodeId: 3 }, naming), false);
	});

	it('refuses an origin the donor could not name, or one this node has no mapping for', () => {
		assert.strictEqual(blobRepairTie({ version: 5 }, { version: 5, nodeId: 3 }, naming), false);
		assert.strictEqual(blobRepairTie({ version: 5, originNode: '' }, { version: 5, nodeId: 3 }, naming), false);
		assert.strictEqual(blobRepairTie({ version: 5, originNode: 'Z' }, { version: 5, nodeId: 3 }, naming), false);
	});

	it('refuses a relayed origin whose local id differs, even when the donor numbered it the same', () => {
		assert.strictEqual(
			blobRepairTie({ version: 5, originNode: 'B', nodeId: 3 }, { version: 5, nodeId: 3 }, naming),
			false
		);
	});

	it('a row this node wrote itself ties only with an answer naming this node', () => {
		assert.strictEqual(blobRepairTie({ version: 5, originNode: 'C' }, { version: 5, nodeId: 0 }, naming), true);
		assert.strictEqual(blobRepairTie({ version: 5, originNode: 'C' }, { version: 5 }, naming), true);
		assert.strictEqual(blobRepairTie({ version: 5, originNode: 'A' }, { version: 5, nodeId: 0 }, naming), false);
		assert.strictEqual(
			blobRepairTie({ version: 5, originNode: 'C' }, { version: 5, nodeId: 0 }, { ...naming, thisNodeName: undefined }),
			false
		);
	});

	it('never lets a mapping that answers 0 stand in for a remote origin', () => {
		assert.strictEqual(blobRepairTie({ version: 5, originNode: 'C' }, { version: 5, nodeId: 3 }, naming), false);
	});

	it('refuses with no answer or no stored row', () => {
		assert.strictEqual(blobRepairTie(undefined, { version: 5, nodeId: 3 }, naming), false);
		assert.strictEqual(blobRepairTie({ version: 5, originNode: 'A' }, undefined, naming), false);
	});
});

describe('storedEntryReferencesBlob (harper#2134)', () => {
	it('refuses a missing row, a row still being read, a different version, and an unknown target', () => {
		const value = { x: new Blob(['a']) };
		assert.strictEqual(storedEntryReferencesBlob(undefined, 5, 'f1'), false);
		assert.strictEqual(storedEntryReferencesBlob(Promise.resolve({ version: 5, value }), 5, 'f1'), false);
		assert.strictEqual(storedEntryReferencesBlob({ version: 6, value }, 5, 'f1'), false);
		assert.strictEqual(storedEntryReferencesBlob({ version: 5, value }, 5, undefined), false);
	});

	it('refuses a row whose blobs are not the target file', () => {
		assert.strictEqual(storedEntryReferencesBlob({ version: 5, value: { x: new Blob(['a']) } }, 5, 'f1'), false);
		assert.strictEqual(storedEntryReferencesBlob({ version: 5, value: { x: 'no blob here' } }, 5, 'f1'), false);
	});
});
