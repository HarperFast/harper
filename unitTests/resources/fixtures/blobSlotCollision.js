const assert = require('node:assert');
const { getBlobHoldStateForTesting } = require('#src/resources/blob');

// The next file saved to `store` gets the returned id, which shares `fileId`'s slot of the hold table.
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
