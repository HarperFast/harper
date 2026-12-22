const assert = require('node:assert');
const { pack } = require('msgpackr');
const { mappedIds } = require('#src/resources/nodeIdMapping');

describe('mappedIds', () => {
	it('counts 0 as named when it is the database’s own id', () => {
		assert.deepStrictEqual([...mappedIds(undefined)], [0]);
		assert.deepStrictEqual(
			[...mappedIds(pack({ remoteNameToId: { peer: 3 } }))].sort((a, b) => a - b),
			[0, 3]
		);
	});

	it('does not count 0 as named for a database that stores another own id', () => {
		const ids = mappedIds(pack({ ownNodeId: 5, remoteNameToId: { source: 5, peer: 7 } }));
		assert.strictEqual(ids.has(0), false);
		assert.deepStrictEqual(
			[...ids].sort((a, b) => a - b),
			[5, 7]
		);
	});

	it('counts 0 when the mapping names it, whatever the own id', () => {
		assert.strictEqual(mappedIds(pack({ ownNodeId: 5, remoteNameToId: { leader: 0, source: 5 } })).has(0), true);
	});
});
