import assert from 'node:assert';
import { blobRepairTie } from '#src/pro/replication/replicationConnection';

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

	it('treats a stored non-zero own node id as this node (harper#5204)', () => {
		const own = { ...naming, thisNodeName: 'me', ownNodeId: 7 };
		assert.strictEqual(blobRepairTie({ version: 5, originNode: 'me' }, { version: 5, nodeId: 7 }, own), true);
		assert.strictEqual(blobRepairTie({ version: 5, originNode: 'other' }, { version: 5, nodeId: 7 }, own), false);
	});

	it("on a clone, id 0 is the source's: a row copied from it ties with an answer naming the source, not this node", () => {
		const clone = { thisNodeName: 'me', ownNodeId: 7, localIdOf: (name) => ({ leader: 0, me: 7 })[name] };
		assert.strictEqual(blobRepairTie({ version: 5, originNode: 'leader' }, { version: 5, nodeId: 0 }, clone), true);
		assert.strictEqual(blobRepairTie({ version: 5, originNode: 'me' }, { version: 5, nodeId: 0 }, clone), false);
		assert.strictEqual(blobRepairTie({ version: 5, originNode: 'other' }, { version: 5, nodeId: 0 }, clone), false);
	});

	it('refuses with no answer or no stored row', () => {
		assert.strictEqual(blobRepairTie(undefined, { version: 5, nodeId: 3 }, naming), false);
		assert.strictEqual(blobRepairTie({ version: 5, originNode: 'A' }, undefined, naming), false);
	});
});
