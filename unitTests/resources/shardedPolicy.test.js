require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { loadGQLSchema } = require('#src/resources/graphql');
const { databases } = require('#src/resources/databases');
const {
	initializeResidencySlots,
	readResidencyMap,
	prepareResidencyDeclaration,
	getResidencyMapTable,
	acquireResidencyMapFence,
	ResidencyPlacementError,
} = require('#src/resources/residencyMaps');
const { transaction } = require('#src/resources/transaction');
const { ClientError } = require('#src/utility/errors/hdbError');
const { hashResidencyKey, createResidencyMap } = require('#src/resources/residencyPolicy');
const { server } = require('#src/server/Server');
const env = require('#src/utility/environment/environmentManager');

(process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? describe.skip : describe)('Sharding policy validation', function () {
	this.timeout(15000);
	let priorShards, priorList, priorShard, priorExperimental;
	let sequence = 0;
	before(() => {
		setupTestDBPath();
		priorExperimental = env.get('replication_experimentalAttributeSlots');
		env.setProperty('replication_experimentalAttributeSlots', true);
		priorShards = server.shards;
		priorList = env.get('replication_shards');
		priorShard = env.get('replication_shard');
		env.setProperty('replication_shards', [0, 1]);
		env.setProperty('replication_shard', 0);
		server.shards = new Map([
			[0, [{ name: server.hostname }]],
			[1, [{ name: 'sharded-owner' }]],
		]);
	});
	after(() => {
		server.shards = priorShards;
		env.setProperty('replication_experimentalAttributeSlots', priorExperimental);
		env.setProperty('replication_shards', priorList);
		env.setProperty('replication_shard', priorShard);
	});
	async function declare(directive, database = `sharded_policy_${sequence++}`, name = 'Rows') {
		await loadGQLSchema(`type ${name} @table(database: "${database}", replicaExpiration: 0) ${directive} {
			id: ID @primaryKey tenantId: Any @indexed otherTenant: Any @indexed region: String @indexed body: String
		}`);
		return databases[database][name];
	}
	for (const healthyFirst of [false, true])
		it(`keeps database-local live refusal out of schema loading (healthy first=${healthyFirst})`, async () => {
			const { setResidencyPlacementGuard } = require('#src/resources/residencyMaps');
			const { databaseResidencyBlockReason, resetDatabases } = require('#src/resources/databases');
			const database = `sharded_live_${sequence++}`;
			const healthy = database + '_healthy';
			const declarations = [
				`type Held @table(database: "${database}") @sharded { id: ID @primaryKey body: String }`,
				`type Healthy @table(database: "${healthy}") { id: ID @primaryKey body: String }`,
			];
			if (healthyFirst) declarations.reverse();
			declarations.push(`type PlainSibling @table(database: "${database}") { id: ID @primaryKey body: String }`);
			const schema = declarations.join('\n');
			await initializeResidencySlots({ database, slots: 2, ranges: [{ start: 0, end: 2, shard: 0 }] });
			await loadGQLSchema(schema);
			await databases[healthy].Healthy.put('good', { body: 'healthy' });
			try {
				setResidencyPlacementGuard((name) => {
					if (name === database) throw new ResidencyPlacementError('temporary peer disagreement', 503);
				});
				await loadGQLSchema(schema);
				resetDatabases();
				assert.equal((await databases[healthy].Healthy.get('good')).body, 'healthy');
				await assert.rejects(
					async () => databases[database].Held.put('blocked', { body: 'no' }),
					(error) => error.code === 'DATABASE_SHARDING_HELD' && error.retryable === true
				);
				assert.equal(databases[database].Held.primaryStore.getEntry('blocked'), undefined);
				await assert.rejects(
					async () => databases[database].PlainSibling.put('blocked', { body: 'no' }),
					(error) => error.code === 'DATABASE_SHARDING_HELD'
				);
				assert.equal(databases[database].PlainSibling.primaryStore.getEntry('blocked'), undefined);
				assert.equal(databaseResidencyBlockReason(database), undefined);
			} finally {
				setResidencyPlacementGuard(undefined);
			}
			await databases[database].Held.put('fixed', { body: 'repaired' });
			assert.equal((await databases[database].Held.get('fixed')).body, 'repaired');
		});
	it('refuses a staged transaction at commit when a live hold begins after staging', async () => {
		const { setResidencyPlacementGuard } = require('#src/resources/residencyMaps');
		const database = `sharded_commit_hold_${sequence++}`;
		await initializeResidencySlots({ database, slots: 2, ranges: [{ start: 0, end: 2, shard: 0 }] });
		await declare('@sharded', database);
		await loadGQLSchema(`type Plain @table(database: "${database}") { id: ID @primaryKey body: String }`);
		const Rows = databases[database].Plain;
		let held = false;
		try {
			setResidencyPlacementGuard((name) => {
				if (name === database && held) throw new ResidencyPlacementError('held after staging', 503);
			});
			await assert.rejects(
				transaction({}, async () => {
					await Rows.put('staged', { id: 'staged', body: 'must not commit' });
					held = true;
				}),
				(error) => error.code === 'DATABASE_SHARDING_HELD'
			);
			assert.equal(Rows.primaryStore.getEntry('staged'), undefined);
		} finally {
			setResidencyPlacementGuard(undefined);
		}
		await Rows.put('staged', { id: 'staged', body: 'repair succeeds' });
		assert.equal((await Rows.get('staged')).body, 'repair succeeds');
	});
	it('defers a newly refused declaration and registers it on the next valid reload', async () => {
		const { setResidencyPlacementGuard } = require('#src/resources/residencyMaps');
		const database = `sharded_deferred_${sequence++}`;
		const schema = `type Deferred @table(database: "${database}") @sharded { id: ID @primaryKey }`;
		try {
			setResidencyPlacementGuard((name) => {
				if (name === database) throw new ResidencyPlacementError('temporary disagreement', 503);
			});
			await loadGQLSchema(schema);
			assert.equal(databases[database]?.Deferred, undefined);
		} finally {
			setResidencyPlacementGuard(undefined);
		}
		await loadGQLSchema(schema);
		assert.ok(databases[database].Deferred.residency);
	});
	it('creates a 1024-slot database map for the first declaration with no count', async () => {
		const Rows = await declare('@sharded');
		assert.equal(Rows.residency.slots, 1024);
		assert.equal(readResidencyMap(Rows.databaseName).slots, 1024);
		assert.equal(Rows.getResidencySlot('key1'), hashResidencyKey('key1') % 1024);
	});
	it('adopts the installed database count when slots is omitted', async () => {
		const database = `sharded_policy_${sequence++}`;
		await initializeResidencySlots({ database, slots: 24, ranges: [{ start: 0, end: 24, shard: 0 }] });
		const Rows = await declare('@sharded', database);
		assert.equal(Rows.residency.slots, 24);
		assert.equal(Rows.getResidencySlot('key1'), hashResidencyKey('key1') % 24);
	});
	for (const slots of [12, 48])
		it(`refuses a table count ${slots} different from the database count`, async () => {
			const database = `sharded_policy_${sequence++}`;
			await initializeResidencySlots({ database, slots: 24, ranges: [{ start: 0, end: 24, shard: 0 }] });
			await assert.rejects(declare(`@sharded(slots: ${slots})`, database), (error) => {
				assert.match(error.message, /24/);
				assert.match(error.message, new RegExp(String(slots)));
				return true;
			});
			assert.equal(databases[database]?.Rows, undefined);
			assert.equal(readResidencyMap(database).slots, 24);
		});
	it('adopts the winning first-install count after starting with no map', async () => {
		const database = `sharded_policy_${sequence++}`;
		const installing = initializeResidencySlots({ database, slots: 64, ranges: [{ start: 0, end: 64, shard: 0 }] });
		const preparing = prepareResidencyDeclaration(database, 'Rows', {});
		assert.equal(readResidencyMap(database), undefined, 'both operations started before the map committed');
		const [, policy] = await Promise.all([installing, preparing]);
		assert.equal(policy.slots, 64);
		assert.equal((await declare('@sharded', database)).residency.slots, 64);
	});
	for (const [directive, attribute] of [
		['by: "id"', ''],
		['by: "missing"', ''],
		['by: "tenantId"', 'tenantId: String @indexed'],
		['by: "tenantId"', 'tenantId: String'],
		['by: "tenantId"', 'tenantId: Date @indexed'],
		['by: "tenantId", slotFrom: "0"', 'tenantId: String @indexed'],
	])
		it(`refuses an attribute policy before installing a map, even with the test switch on (${directive}; ${attribute || 'no attribute'})`, async () => {
			const database = `sharded_attribute_${sequence++}`;
			await assert.rejects(
				loadGQLSchema(
					`type Earlier @table(database: "${database}") { id: ID @primaryKey }
					type Rows @table(database: "${database}") @sharded(${directive}) { id: ID @primaryKey ${attribute} }`
				),
				{
					statusCode: 400,
					message: `Attribute-derived sharding is not supported yet for ${database}.Rows; see https://github.com/HarperFast/harper-pro/issues/1178`,
				}
			);
			assert.equal(readResidencyMap(database), undefined);
			assert.equal(databases[database], undefined, 'a refused schema creates none of its tables');
		});
	it('classifies source-applied map conflicts and busy fences without changing local validation errors', async () => {
		const database = `sharded_policy_${sequence++}`;
		const before = await initializeResidencySlots({ database, slots: 2, ranges: [{ start: 0, end: 2, shard: 0 }] });
		const Maps = getResidencyMapTable();
		const fork = createResidencyMap(database, 2, [{ start: 0, end: 2, shard: 1 }], 1);
		await assert.rejects(
			async () => Maps.put(database, fork),
			(error) => error instanceof ClientError && !(error instanceof ResidencyPlacementError)
		);
		const apply = (snapshot) =>
			transaction({ sourceApply: true, timestamp: Date.now() + 100 }, async () => {
				await Maps.put(database, snapshot);
			});
		await assert.rejects(
			async () => apply(fork),
			(error) =>
				error instanceof ResidencyPlacementError && error.cause instanceof ClientError && error.statusCode === 409
		);
		assert.deepEqual(readResidencyMap(database), before);
		const next = createResidencyMap(database, 2, [{ start: 0, end: 2, shard: 1 }], 2);
		const release = acquireResidencyMapFence(database, {});
		try {
			await assert.rejects(
				async () => apply(next),
				(error) =>
					error instanceof ResidencyPlacementError && error.cause.residencyMapBusy === true && error.statusCode === 503
			);
			assert.deepEqual(readResidencyMap(database), before);
		} finally {
			release();
		}
		await apply(next);
		assert.deepEqual(readResidencyMap(database), next);
	});
	it('requires a table for the sharded directive', async () => {
		await assert.rejects(
			loadGQLSchema('type ShardedNonTable @sharded { id: ID @primaryKey }'),
			/only supported on a @table/
		);
	});

	it('rejects the old directive without registering an alias', async () => {
		await assert.rejects(declare('@residency(slots: 1024)'), /Unknown.*@residency/);
	});
	it('uses key expression results as logical slots resolved by the map', async () => {
		const database = `sharded_policy_${sequence++}`;
		await initializeResidencySlots({
			database,
			slots: 3,
			ranges: [
				{ start: 0, end: 2, shard: 0 },
				{ start: 2, end: 3, shard: 1 },
			],
		});
		const Rows = await declare('@sharded(slotFrom: "id == \'asia\' ? 1 : 2")', database);
		for (const [id, slot, owner] of [
			['asia', 1, server.hostname],
			['europe', 2, 'sharded-owner'],
		]) {
			await Rows.put(id, { id, region: id, body: id });
			const entry = Rows.primaryStore.getEntry(id);
			assert.equal(Rows.getResidencySlot(id), slot);
			assert.equal(entry.residencySlot, undefined);
			assert.deepEqual(Rows.getRecordResidency(entry), [owner]);
		}
	});
	for (const expression of ['-1', '3', '1.5', '"2"', 'NaN', 'Infinity', 'undefined'])
		it(`refuses expression result ${expression} with the result and slot count before commit`, async () => {
			const Rows = await declare(`@sharded(slots: 3, slotFrom: ${JSON.stringify(expression)})`);
			await assert.rejects(
				async () => Rows.put('bad', { id: 'bad', region: 'asia' }),
				(error) => {
					assert.match(error.message, /3/);
					assert.ok(error.message.includes(expression.replaceAll('"', '')), error.message);
					return true;
				}
			);
			assert.equal(Rows.primaryStore.getEntry('bad'), undefined);
			assert.equal(
				Array.from(Rows.auditStore.getRange({ start: 1 })).filter(
					(entry) => entry.tableId === Rows.tableId && entry.recordId === 'bad'
				).length,
				0
			);
		});
	for (const expression of ['Object.create(null)', 'Symbol("bad")', '(() => { throw undefined; })()'])
		it(`refuses unusual expression results safely: ${expression}`, async () => {
			const Rows = await declare(`@sharded(slots: 3, slotFrom: ${JSON.stringify(expression)})`);
			await assert.rejects(
				async () => Rows.put('bad', { id: 'bad', region: 'asia' }),
				(error) => {
					assert.equal(error.statusCode, 400);
					assert.match(error.message, /3.*slots|slots.*3/);
					return true;
				}
			);
			assert.equal(Rows.primaryStore.getEntry('bad'), undefined);
		});
	it('refuses a throwing expression before committing a primary or audit row', async () => {
		const expression = '(() => { throw new Error("key expression failed"); })()';
		const Rows = await declare(`@sharded(slots: 3, slotFrom: ${JSON.stringify(expression)})`);
		await assert.rejects(async () => Rows.put('bad', { id: 'bad', region: 'asia' }), /key expression failed/);
		assert.equal(Rows.primaryStore.getEntry('bad'), undefined);
		assert.equal(
			Array.from(Rows.auditStore.getRange({ start: 1 })).filter(
				(entry) => entry.tableId === Rows.tableId && entry.recordId === 'bad'
			).length,
			0
		);
	});
	for (const [before, after] of [
		['', '(slotFrom: "0")'],
		['(slotFrom: "0")', ''],
		['(slotFrom: "0")', '(slotFrom: "1")'],
	])
		it(`refuses changing populated placement from @sharded${before} to @sharded${after}`, async () => {
			const Rows = await declare(`@sharded${before}`);
			await Rows.put('row', { id: 'row', tenantId: 'tenant-a', body: 'complete' });
			const original = Rows.residency;
			await assert.rejects(declare(`@sharded${after}`, Rows.databaseName), /changed|immutable/);
			assert.deepEqual(Rows.residency, original);
		});
});
