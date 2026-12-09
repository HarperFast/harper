const assert = require('node:assert');
const { getBlobHoldStateForTesting } = require('#src/resources/blob');

/** Make the next file saved to `store` share `fileId`'s slot of the shared hold table, and return its file id. */
function collideNextFile(store, fileId) {
	const { slot } = getBlobHoldStateForTesting(store, fileId);
	const allocator = new BigInt64Array(store.getUserSharedBuffer('blob-file-id', new ArrayBuffer(8)));
	const next = Atomics.load(allocator, 0);
	let collision = next;
	while (getBlobHoldStateForTesting(store, collision.toString(16)).slot !== slot) {
		collision++;
		assert.ok(collision - next < 1000000n, 'find a collision without allocating files');
	}
	assert.equal(Atomics.compareExchange(allocator, 0, next, collision), next);
	return collision.toString(16);
}

module.exports = { collideNextFile };
