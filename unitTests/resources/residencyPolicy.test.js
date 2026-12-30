require('../testUtils');
const assert = require('node:assert');
const { writeKey } = require('ordered-binary');
const {
	hashResidencyKey,
	compileResidencyPolicy,
	normalizeResidencyPolicy,
	canonicalShards,
	canonicalSpareShards,
	canonicalSpareList,
	shardListDigest,
	defaultResidencyMap,
	createResidencyMap,
	validateResidencyMap,
	expandResidencyMap,
	assertResidencyMapChange,
} = require('#src/resources/residencyPolicy');

describe('Residency policy and map identity', () => {
	for (const database of ['.', '..', '../outside', 'nested/database', 'nested\\database', '`reserved', '\u0000']) {
		it(`rejects a map database that is not a safe database name ${JSON.stringify(database)}`, () => {
			assert.throws(() => createResidencyMap(database, 2, [{ start: 0, end: 2, shard: 0 }]), /database name/);
		});
	}
	for (const [id, hex, hash] of [
		['', '1b', 504136826],
		['key1', '6b657931', 927623783],
		[0, '10000000', 1314514469],
		// Stored numeric attributes normalize -0 to 0, so their placement hashes must agree.
		[-0, '18000000', 1314514469],
		[1, '13ff0000', 922627199],
		[-12.5, '0bfd6ffffffffffff0', 3001718541],
		[1n, '13ff0000', 922627199],
		[['tenant', 42], '74656e616e7400140450000000000000', 1488516549],
		[Buffer.from([0, 255, 17]), '00ff11', 59726755],
	]) {
		it(`pins ordered-binary bytes ${hex} and the canonical FNV-1a hash`, () => {
			const buffer = Buffer.alloc(8192);
			const end = writeKey(id, buffer, 0);
			assert.equal(buffer.subarray(0, end).toString('hex'), hex);
			assert.equal(hashResidencyKey(id), hash);
			assert.equal(compileResidencyPolicy({ slots: 100, byAttribute: false })(id), hash % 100);
		});
	}

	it('compiles a stored attribute policy so its table loads, and refuses to place a record with it', () => {
		for (const policy of [
			{ slots: 100, byAttribute: true, slotFrom: 'id +' },
			{ slots: 100, by: 'region', byAttribute: true },
		])
			assert.throws(() => compileResidencyPolicy(policy)('id'), {
				statusCode: 503,
				message: /not supported yet.*1178/,
			});
	});

	it('refuses a key too large to hash', () => {
		for (const size of [2100, 100000]) assert.throws(() => hashResidencyKey('x'.repeat(size)), /sharding/);
	});

	for (const expression of ['NaN', 'Infinity', '-1', '10', '1.5', '"1"', 'Promise.resolve(1)']) {
		it(`refuses invalid slot expression result ${expression}`, () => {
			const slot = compileResidencyPolicy({ slots: 10, byAttribute: false, slotFrom: expression });
			assert.throws(() => slot('id'), /integer slot/);
		});
	}

	it('observes a rejected asynchronous expression while refusing it synchronously', () => {
		const { spawnSync } = require('node:child_process');
		const script = `const { compileResidencyPolicy } = require('#src/resources/residencyPolicy');
		const slot = compileResidencyPolicy({ slots: 10, byAttribute: false, slotFrom: 'Promise.reject(new Error("async slot"))' });
		try { slot('key'); process.exitCode = 2; } catch (error) { if (!/integer slot/.test(error.message)) throw error; }
		setImmediate(() => {});`;
		const result = spawnSync(process.execPath, ['--unhandled-rejections=strict', '-e', script], {
			encoding: 'utf8',
			timeout: 10000,
		});
		assert.equal(result.status, 0, result.stderr);
	});

	it('rejects syntax errors at declaration', () => {
		assert.throws(
			() => compileResidencyPolicy({ slots: 10, byAttribute: false, slotFrom: 'id.' }),
			/Invalid.*expression/
		);
		assert.throws(() => normalizeResidencyPolicy({ slots: 10, shards: [0, 1] }), /Unknown/);
	});

	it('makes list ordering irrelevant to the initial snapshot and configuration digest', () => {
		const first = defaultResidencyMap('data', 10, [2, 0, 1]);
		const second = defaultResidencyMap('data', 10, [1, 2, 0]);
		assert.deepEqual(first, second);
		assert.deepEqual([...expandResidencyMap(first)], [0, 1, 2, 0, 1, 2, 0, 1, 2, 0]);
		assert.equal(shardListDigest(canonicalShards([2, 1, 0])), shardListDigest(canonicalShards([0, 1, 2])));
		assert.notEqual(shardListDigest([0, 1]), shardListDigest([0, 2]));
		assert.equal(shardListDigest(undefined), null);
	});

	it('gives spare shards no slots in a default map', () => {
		const map = defaultResidencyMap('data', 10, [0, 1, 2, 3], [3, 1]);
		assert.deepEqual([...expandResidencyMap(map)], [0, 2, 0, 2, 0, 2, 0, 2, 0, 2]);
		assert.deepEqual(defaultResidencyMap('data', 10, [0, 1], []), defaultResidencyMap('data', 10, [0, 1]));
		assert.deepEqual(
			[...expandResidencyMap(defaultResidencyMap('data', 4, [0, 1, 2, 3, 4, 5, 6, 7], [1, 2, 3, 4, 5, 6, 7]))],
			[0, 0, 0, 0]
		);
	});

	it('digests the spare list with the shard list, and only the shard list when there are no spares', () => {
		assert.equal(shardListDigest([0, 1]), shardListDigest([0, 1], undefined));
		assert.equal(shardListDigest([0, 1]), shardListDigest([0, 1], []));
		assert.notEqual(shardListDigest([0, 1]), shardListDigest([0, 1], [1]));
		assert.notEqual(shardListDigest([0, 1, 2], [1]), shardListDigest([0, 1, 2], [2]));
		assert.equal(shardListDigest(undefined, [1]), null);
	});

	it('checks only the spare list shape outside default-map creation, so a stale spare cannot block an installed map', () => {
		assert.deepEqual(canonicalSpareList([2, 1]), [1, 2]);
		assert.throws(() => canonicalSpareShards([2], [0, 1]), /lists 2, which is not in replication.shards/);
		assert.throws(() => canonicalSpareList([1, 1]), /unique integer/);
		assert.equal(canonicalSpareList([]), undefined);
	});

	it('canonicalizes a spare list and treats an empty one as none', () => {
		assert.deepEqual(canonicalSpareShards([3, 1], [0, 1, 2, 3]), [1, 3]);
		assert.equal(canonicalSpareShards([], [0, 1]), undefined);
		assert.equal(canonicalSpareShards(undefined, [0, 1]), undefined);
		assert.equal(canonicalSpareShards(undefined, undefined), undefined);
	});

	for (const [spares, shards, message] of [
		[[1, 1], [0, 1, 2], /unique integer/],
		[['1'], [0, 1], /unique integer/],
		[1, [0, 1], /must be an array/],
		[[2], [0, 1], /lists 2, which is not in replication.shards/],
		[[0, 1], [0, 1], /at least one shard/],
		[[1], undefined, /requires replication.shards/],
	]) {
		it(`rejects spare shards ${JSON.stringify(spares)} with shards ${JSON.stringify(shards)}`, () => {
			assert.throws(() => canonicalSpareShards(spares, shards), message);
			if (shards) assert.throws(() => defaultResidencyMap('data', 4, shards, spares), message);
		});
	}

	for (const shards of [[], [0, 0], [-1], [65536], [0.5], ['0']]) {
		it(`rejects malformed topology ${JSON.stringify(shards)}`, () => {
			assert.throws(() => canonicalShards(shards), /replication.shards/);
		});
	}

	it('canonicalizes equivalent custom range partitions', () => {
		const one = createResidencyMap('data', 4, [{ start: 0, end: 4, shard: 0 }]);
		const two = createResidencyMap('data', 4, [
			{ start: 2, end: 4, shard: 0 },
			{ start: 0, end: 2, shard: 0 },
		]);
		assert.deepEqual(one, two);
		assert.deepEqual(validateResidencyMap(one, 'data'), one);
		assert.throws(() => validateResidencyMap(one, 'another'), /authorized database/);
		assert.throws(() => validateResidencyMap({ ...one, digest: 'bad' }), /digest mismatch/);
	});

	it('allows resizing before activation but refuses active count changes, reassignment and forks', () => {
		const first = createResidencyMap('data', 2, [{ start: 0, end: 2, shard: 0 }]);
		const extension = createResidencyMap(
			'data',
			4,
			[
				{ start: 0, end: 2, shard: 0 },
				{ start: 2, end: 4, shard: 1 },
			],
			2
		);
		assert.doesNotThrow(() => assertResidencyMapChange(first, first, 2));
		assert.doesNotThrow(() => assertResidencyMapChange(first, extension, 0));
		assert.throws(() => assertResidencyMapChange(first, extension, 2), /count 4.*count 2/);
		const changed = createResidencyMap('data', 2, [{ start: 0, end: 2, shard: 1 }], 2);
		assert.throws(() => assertResidencyMapChange(first, changed, 2), /cannot be reassigned/);
		assert.doesNotThrow(() => assertResidencyMapChange(first, changed, 0));
		assert.throws(() => assertResidencyMapChange(first, { ...changed, version: 1 }, 0), /Conflicting/);
	});

	for (const ranges of [
		[{ start: 1, end: 4, shard: 0 }],
		[{ start: 0, end: 3, shard: 0 }],
		[
			{ start: 0, end: 3, shard: 0 },
			{ start: 2, end: 4, shard: 1 },
		],
		[{ start: 0, end: 5, shard: 0 }],
	]) {
		it(`refuses incomplete or overlapping coverage ${JSON.stringify(ranges)}`, () => {
			assert.throws(() => createResidencyMap('data', 4, ranges), /[Ss]hard/);
		});
	}
});
