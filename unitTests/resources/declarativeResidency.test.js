require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { loadGQLSchema } = require('#src/resources/graphql');
const { databases, table } = require('#src/resources/databases');
const { server } = require('#src/server/Server');
const env = require('#src/utility/environment/environmentManager');
const { INVALIDATED, REPLICA } = require('#src/resources/Table');
const {
	setResidencyPlacementGuard,
	initializeResidencySlots,
	readResidencyMap,
	prepareResidencyDeclaration,
	installResidencyMap,
	getResidencyMapTable,
	residencyDeclarationDatabases,
	residencyIsLocal,
	residencyOwners,
	acquireResidencyMapFence,
} = require('#src/resources/residencyMaps');
const { createResidencyMap } = require('#src/resources/residencyPolicy');
const { compareResidencyPlacement } = require('#src/resources/residencyConversion');
const { replicationConfirmation } = require('#src/resources/DatabaseTransaction');
const { transaction } = require('#src/resources/transaction');

(process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? describe.skip : describe)('Sharding', function () {
	let priorExperimental;
	before(() => {
		// for key-only slotFrom, which picks a slot per key without searching for one that hashes there
		priorExperimental = env.get('replication_experimentalAttributeSlots');
		env.setProperty('replication_experimentalAttributeSlots', true);
	});
	after(() => env.setProperty('replication_experimentalAttributeSlots', priorExperimental));
	this.timeout(20_000);
	let oldShards, oldConfiguredShards, oldShard;
	before(() => {
		setupTestDBPath();
		oldShards = server.shards;
		oldConfiguredShards = env.get('replication_shards');
		oldShard = env.get('replication_shard');
		env.setProperty('replication_shards', [1, 0]);
		env.setProperty('replication_shard', 0);
		server.shards = new Map([
			[0, [{ name: server.hostname }]],
			[1, [{ name: 'slot-owner' }]],
		]);
	});
	afterEach(() => {
		setResidencyPlacementGuard(undefined);
		replicationConfirmation(undefined);
	});
	after(() => {
		server.shards = oldShards;
		env.setProperty('replication_shards', oldConfiguredShards);
		env.setProperty('replication_shard', oldShard);
	});

	async function declare(name, directive, fields = 'tag: String @indexed\nbody: String') {
		await loadGQLSchema(`type ${name} @table(database: "slots_test", replicaExpiration: 0) ${directive} {
			id: ID @primaryKey
			${fields}
		}`);
		return databases.slots_test[name];
	}

	(process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? it.skip : it)(
		'keeps a non-owner write as a local replica without fetching an owner',
		async () => {
			await loadGQLSchema(`type SlotWriterReplica @table(database: "slots_test", replicaExpiration: 60)
				@sharded(slots: 10, slotFrom: "1") { id: ID @primaryKey tag: String @indexed body: String }`);
			const Records = databases.slots_test.SlotWriterReplica;
			Records.sourcedFrom({
				load() {
					throw new Error('owner delivery is held');
				},
			});
			await Records.put('remote', { id: 'remote', tag: 'indexed', body: 'written here' });
			const entry = Records.primaryStore.getEntry('remote');
			assert.ok(entry.metadataFlags & REPLICA);
			assert.ok(!(entry.metadataFlags & INVALIDATED));
			assert.equal((await Records.get('remote')).body, 'written here');
			assert.deepEqual(Records.getRecordResidency(entry), ['slot-owner']);
		}
	);

	it('keeps a declarative local projection primary key in indexed selections', async () => {
		const Records = await declare('SlotProjectionId', '@sharded(slots: 10, slotFrom: "1")');
		await Records.put('projection-id', { id: 'projection-id', tag: 'indexed', body: 'complete' });
		const stored = Records.primaryStore.getEntry('projection-id');
		assert.ok(stored.metadataFlags & INVALIDATED);
		assert.equal(stored.value.id, 'projection-id');
		Records.sourcedFrom(
			{ load: () => assert.fail('indexed selection must not fetch the complete body') },
			{ intermediateSource: true }
		);
		const rows = [];
		for await (const row of Records.search({
			conditions: [{ attribute: 'tag', value: 'indexed' }],
			select: ['id', 'tag'],
		}))
			rows.push({ ...row });
		assert.deepEqual(rows, [{ id: 'projection-id', tag: 'indexed' }]);
	});

	it('keeps an external fill complete through a native retry before projecting it', async () => {
		const Records = await declare('SlotFillRetry', '@sharded(slots: 10, slotFrom: "1")');
		const binding = Object.values(require.cache).find(
			(module) => module.filename?.endsWith('.node') && typeof module.exports.forceTryAgainForTesting === 'function'
		)?.exports;
		assert.ok(binding);
		const { Transaction } = require('../rocksdbBindings.mts').rocksdbBindings();
		const { DatabaseTransaction } = require('#src/resources/DatabaseTransaction');
		const nativeCommit = Transaction.prototype.commit;
		const logicalCommit = DatabaseTransaction.prototype.commit;
		let sourceTransaction, resolveCommit, rejectCommit;
		const committed = new Promise((resolve, reject) => {
			resolveCommit = resolve;
			rejectCommit = reject;
		});
		const outcome = committed.then(
			() => ({ ok: true }),
			(error) => ({ error })
		);
		const attempts = [];
		Transaction.prototype.commit = function (...args) {
			if (this.store?.db === Records.primaryStore.store.db) {
				if (!attempts.length) binding.forceTryAgainForTesting(1);
				attempts.push(this.id);
			}
			return nativeCommit.apply(this, args);
		};
		DatabaseTransaction.prototype.commit = function (...args) {
			const result = logicalCommit.apply(this, args);
			if (this === sourceTransaction) Promise.resolve(result).then(resolveCommit, rejectCommit);
			return result;
		};
		Records.sourcedFrom({
			async get(id, context) {
				sourceTransaction = context.transaction;
				return { id, tag: 'indexed', body: 'source-complete' };
			},
		});
		try {
			assert.equal((await Records.get('source-retry')).body, 'source-complete');
			const result = await Promise.race([
				outcome,
				new Promise((_, reject) => setTimeout(() => reject(new Error('source retry did not settle')), 5000).unref()),
			]);
			assert.ifError(result.error);
			assert.ok(attempts.length >= 2, 'the native fill retried');
			assert.equal(new Set(attempts).size, 1, 'the fill retains its native handle');
			const stored = Records.primaryStore.getEntry('source-retry');
			assert.equal(stored.residencySlot, undefined);
			assert.ok(stored.metadataFlags & INVALIDATED);
			assert.equal(stored.value.id, 'source-retry');
			assert.equal(stored.value.tag, 'indexed');
			assert.equal(stored.value.body, undefined);
		} finally {
			binding.forceTryAgainForTesting(0);
			Transaction.prototype.commit = nativeCommit;
			DatabaseTransaction.prototype.commit = logicalCommit;
		}
	});

	for (const [owned, indexed] of [
		[false, true],
		[true, true],
		[false, false],
	])
		it(`discards a delayed owner response after the read transaction closes (owned=${owned}, indexed=${indexed})`, async () => {
			const Records = await declare(
				'SlotClosedRead' + owned + indexed,
				`@sharded(slots: 10, slotFrom: "${owned ? 0 : 1}")`,
				indexed ? undefined : 'body: String'
			);
			const { DatabaseTransaction } = require('#src/resources/DatabaseTransaction');
			const { setDatabaseBaselineGuard } = require('#src/resources/databaseLiveGuard');
			const root = Records.primaryStore.rootStore;
			setDatabaseBaselineGuard(root, () => (owned ? 'waiting for owner copy' : undefined));
			let notifyEntered,
				release,
				pause = false;
			const entered = new Promise((resolve) => {
				notifyEntered = resolve;
			});
			const response = new Promise((resolve) => {
				release = resolve;
			});
			Records.sourcedFrom(
				{
					load(entry) {
						const result = { key: entry.key, value: { id: entry.key, tag: 'fetched', body: 'complete' }, version: 10 };
						if (!pause) return Promise.resolve(result);
						notifyEntered();
						return response.then(() => result);
					},
				},
				{ intermediateSource: true }
			);
			const logical = new DatabaseTransaction({ scopeOwned: true });
			const context = { transaction: logical };
			logical.setContext(context);
			try {
				assert.equal((await Records.getResource('control', {}, { ensureLoaded: true })).getRecord().body, 'complete');
				pause = true;
				const reading = Records.getResource('closed', context, { ensureLoaded: true });
				await Promise.race([
					entered,
					new Promise((_, reject) => setTimeout(() => reject(new Error('owner read did not start')), 5000).unref()),
				]);
				logical.abort();
				release();
				await assert.rejects(reading, (error) => error.name === 'ReadSnapshotExpiredError' && error.statusCode === 503);
			} finally {
				release();
				logical.abort();
				setDatabaseBaselineGuard(root, () => undefined);
			}
		});

	for (const mode of ['delete', 'invalidate', 'relocate'])
		it(`settles an admitted native ${mode} retry after live placement changes`, async () => {
			const Records = await declare('SlotControlRetry' + mode, '@sharded(slots: 10, slotFrom: "0")');
			await Records.put('row', { id: 'row', tag: 'indexed', body: 'complete' });
			const binding = Object.values(require.cache).find(
				(module) => module.filename?.endsWith('.node') && typeof module.exports.forceTryAgainForTesting === 'function'
			)?.exports;
			assert.ok(binding);
			const { Transaction } = require('../rocksdbBindings.mts').rocksdbBindings();
			const original = Transaction.prototype.commit;
			const attempts = [];
			let laterGuardCalls = 0;
			Transaction.prototype.commit = function (...args) {
				if (this.store?.db === Records.primaryStore.store.db) {
					if (!attempts.length) {
						binding.forceTryAgainForTesting(1);
						setResidencyPlacementGuard(() => {
							laterGuardCalls++;
							throw new Error('placement changed after native submission');
						});
					}
					attempts.push(this.id);
				}
				return original.apply(this, args);
			};
			try {
				const context = {};
				await Promise.race([
					transaction(context, async () => {
						if (mode === 'delete') await Records.delete('row');
						else {
							const row = await Records.getResource('row', context);
							if (mode === 'invalidate') row._writeInvalidate('row', { tag: 'indexed' });
							else row._writeRelocate('row', {});
						}
					}),
					new Promise((_, reject) => setTimeout(() => reject(new Error(mode + ' retry did not settle')), 5000).unref()),
				]);
				assert.ok(attempts.length >= 2, 'the native handle retried');
				assert.equal(new Set(attempts).size, 1);
				assert.equal(laterGuardCalls, 0, 'a retry never re-enters live admission');
				const stored = Records.primaryStore.getEntry('row');
				if (mode === 'delete') assert.ok(!stored?.value);
				else if (mode === 'invalidate') assert.ok(stored.metadataFlags & INVALIDATED);
				else assert.equal(stored.value.body, 'complete');
				await assert.rejects(
					async () => Records.put('new', { id: 'new', tag: 'fresh' }),
					/placement changed after native submission/
				);
			} finally {
				binding.forceTryAgainForTesting(0);
				Transaction.prototype.commit = original;
				setResidencyPlacementGuard(undefined);
			}
		});

	it('persists the policy and places a main-thread write without an application hook', async () => {
		const Records = await declare('SlotKeys', '@sharded(slots: 10, slotFrom: "Number(id.slice(-1))")');
		await Records.put('key1', { id: 'key1', tag: 'indexed', body: 'complete' });
		const entry = Records.primaryStore.getEntry('key1');
		assert.ok(entry.metadataFlags & INVALIDATED);
		assert.equal(entry.value.tag, 'indexed');
		assert.equal(entry.value.body, undefined);
		assert.equal(entry.residencyId, undefined);
		assert.equal(entry.residencySlot, undefined);
		assert.deepEqual(Records.residency, { slots: 10, slotFrom: 'Number(id.slice(-1))', byAttribute: false });
		assert.deepEqual(Records.dbisDB.getSync('SlotKeys/').residency, Records.residency);
	});

	it('refuses both function setters on a declarative table', async () => {
		const Records = await declare('SlotSetters', '@sharded(slots: 10)');
		assert.throws(() => Records.setResidency(() => [server.hostname]), /@sharded/);
		assert.throws(() => Records.setResidencyById(() => 0), /@sharded/);
	});

	it('does not retain a non-owner row without secondary indexes', async () => {
		const Records = await declare('SlotNoIndex', '@sharded(slots: 10, slotFrom: "1")', 'body: String');
		await Records.put('remote', { id: 'remote', body: 'complete' });
		assert.equal(Records.primaryStore.getEntry('remote')?.value, undefined);
	});
	for (const auditMode of ['explicit', 'default', 'disable'])
		it(`refuses declarative placement without an audit log (${auditMode})`, async () => {
			const prior = env.get('logging_auditLog');
			const name = `SlotNoAudit${auditMode}`;
			try {
				if (auditMode === 'disable') await declare(name, '@sharded(slots: 10)');
				if (auditMode === 'default') env.setProperty('logging_auditLog', false);
				await assert.rejects(
					loadGQLSchema(`type ${name} @table(database: "slots_test"${auditMode === 'default' ? '' : ', audit: false'})
						@sharded(slots: 10) { id: ID @primaryKey }`),
					/audit logging/
				);
			} finally {
				env.setProperty('logging_auditLog', prior);
			}
		});

	it('refuses to omit declarative records from a non-replicating table', async () => {
		await assert.rejects(
			loadGQLSchema(`type SlotNoReplication @table(database: "slots_test", replicate: false)
			@sharded(slots: 10) { id: ID @primaryKey }`),
			/replication/
		);
	});

	it('refuses a nonnumeric local shard even with a custom map and no shard list', async () => {
		const list = env.get('replication_shards'),
			shard = env.get('replication_shard');
		try {
			env.setProperty('replication_shards', undefined);
			env.setProperty('replication_shard', '0');
			assert.throws(() => residencyIsLocal('slots_test', 0, 10), /replication.shard/);
		} finally {
			env.setProperty('replication_shards', list);
			env.setProperty('replication_shard', shard);
		}
	});

	it('keeps an unsharded custom-map reader non-owning and refuses inconsistent live membership', async () => {
		const list = env.get('replication_shards'),
			shard = env.get('replication_shard'),
			membership = server.shards;
		await installResidencyMap(createResidencyMap('slot_reader_membership', 2, [{ start: 0, end: 2, shard: 0 }], 1));
		try {
			env.setProperty('replication_shards', undefined);
			env.setProperty('replication_shard', undefined);
			server.shards = new Map([[0, [{ name: 'slot-owner' }]]]);
			assert.deepEqual(residencyOwners('slot_reader_membership', 0, 2), ['slot-owner']);
			assert.equal(residencyIsLocal('slot_reader_membership', 0, 2), false);
			server.shards = new Map([[0, [{ name: server.hostname }]]]);
			assert.throws(() => residencyOwners('slot_reader_membership', 0, 2), /local shard membership/);
		} finally {
			server.shards = membership;
			env.setProperty('replication_shards', list);
			env.setProperty('replication_shard', shard);
		}
	});

	it('invalidates cached owners when the configured local shard changes', async () => {
		const shard = env.get('replication_shard');
		await installResidencyMap(createResidencyMap('slot_cached_membership', 2, [{ start: 0, end: 2, shard: 0 }], 1));
		try {
			assert.ok(residencyOwners('slot_cached_membership', 0, 2).includes(server.hostname));
			env.setProperty('replication_shard', 1);
			assert.throws(() => residencyOwners('slot_cached_membership', 0, 2), /local shard membership/);
		} finally {
			env.setProperty('replication_shard', shard);
		}
	});

	for (const context of [{ onlyIfCached: true }, { replicateFrom: false }])
		it(`patches a non-owner stub without loading its owner ${JSON.stringify(context)}`, async () => {
			const Records = await declare(
				`SlotCachedOnly_${context.onlyIfCached ? 'cached' : 'source_disabled'}`,
				'@sharded(slots: 10, slotFrom: "1")'
			);
			await Records.put('remote', { id: 'remote', tag: 'first', body: 'complete' });
			Records.sourcedFrom(
				{ load: () => assert.fail('disabled source access must not fetch') },
				{ intermediateSource: true }
			);
			await Records.patch('remote', { tag: 'second', body: 'changed' }, context);
			const entry = Records.primaryStore.getEntry('remote');
			assert.ok(entry.metadataFlags & INVALIDATED);
			assert.deepEqual({ ...entry.value }, { id: 'remote', tag: 'second' });
			const patch = [...Records.auditStore.getRange({ start: 1, log: 0 })].find(
				(row) => row.tableId === Records.tableId && row.type === 'patch'
			);
			assert.deepEqual({ ...patch.getValue(Records.primaryStore) }, { tag: 'second', body: 'changed' });
		});

	it('refuses a conversion comparison after its table is dropped during a yield', async () => {
		const database = 'slot_conversion_dropped';
		const map = await initializeResidencySlots({ database, slots: 1, ranges: [{ start: 0, end: 1, shard: 0 }] });
		const Records = table({ database, table: 'Rows', audit: true, attributes: [{ name: 'id', isPrimaryKey: true }] });
		Records.setResidencyById(() => 0);
		await transaction({}, async () => {
			for (let id = 0; id < 300; id++) await Records.put(id, { id });
		});
		const comparison = compareResidencyPlacement(Records, { slots: 1 }, map);
		const dropped = Records.dropTable();
		await assert.rejects(comparison, /dropped|unloaded|changed|closed/);
		await dropped;
	});

	it('does not activate a table while a staged map reassignment can still commit', async function () {
		if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') this.skip();
		const database = 'slot_activation_race';
		await initializeResidencySlots({ database, slots: 2, ranges: [{ start: 0, end: 2, shard: 0 }] });
		const Maps = getResidencyMapTable();
		let release, staged;
		const gate = new Promise((resolve) => {
			release = resolve;
		});
		const ready = new Promise((resolve) => {
			staged = resolve;
		});
		const update = transaction({}, async () => {
			await Maps.put(database, createResidencyMap(database, 2, [{ start: 0, end: 2, shard: 1 }], 2));
			staged();
			await gate;
		});
		try {
			await ready;
			assert.throws(
				() =>
					table({
						database,
						table: 'Rows',
						schemaDefined: true,
						audit: true,
						residency: { slots: 2 },
						attributes: [{ name: 'id', isPrimaryKey: true }],
					}),
				/shard.*(?:busy|progress)|(?:busy|progress).*shard/i
			);
		} finally {
			release();
			await update;
		}
		const Rows = table({
			database,
			table: 'Rows',
			schemaDefined: true,
			audit: true,
			residency: { slots: 2 },
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		assert.equal(Rows.residency.slots, 2);
		await assert.rejects(
			initializeResidencySlots({ database, slots: 2, ranges: [{ start: 0, end: 2, shard: 0 }] }),
			/cannot be reassigned/
		);
	});

	it('releases the activation fence after a failed declaration or aborted map batch', async () => {
		const database = 'slot_activation_abort';
		await initializeResidencySlots({ database, slots: 2, ranges: [{ start: 0, end: 2, shard: 0 }] });
		const definition = {
			database,
			table: 'Rows',
			schemaDefined: true,
			audit: true,
			residency: { slots: 2 },
			attributes: [{ name: 'id', isPrimaryKey: true }],
		};
		assert.throws(() => table({ ...definition, audit: false }), /requires audit logging/);
		const Maps = getResidencyMapTable();
		await assert.rejects(
			transaction({}, async () => {
				await Maps.put(database, createResidencyMap(database, 2, [{ start: 0, end: 2, shard: 1 }], 2));
				throw new Error('abort activation fixture');
			}),
			/abort activation fixture/
		);
		assert.equal(readResidencyMap(database).version, 1);
		await transaction({}, async () => {
			await Maps.put(database, createResidencyMap(database, 2, [{ start: 0, end: 2, shard: 1 }], 2));
			await Maps.put(database, createResidencyMap(database, 2, [{ start: 0, end: 2, shard: 0 }], 3));
		});
		assert.equal(readResidencyMap(database).version, 3);
		assert.equal(table(definition).residency.slots, 2);
	});

	it('releases a map fence after an expired locked write is detached during re-save', async function () {
		if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') this.skip();
		const { MIN_LOCK_LEASE_MS } = require('#src/resources/recordLock');
		const { setTimeout: delay } = require('node:timers/promises');
		const database = 'slot_expired_map_lock';
		await initializeResidencySlots({ database, slots: 2, ranges: [{ start: 0, end: 2, shard: 0 }] });
		const Maps = getResidencyMapTable();
		const next = createResidencyMap(database, 2, [{ start: 0, end: 2, shard: 1 }], 2);
		await assert.rejects(
			transaction({}, async (txn) => {
				const locked = await Maps.lock(database, { lease: MIN_LOCK_LEASE_MS });
				await locked._writeUpdate(database, next, true);
				await locked.save();
				let link = txn;
				while (link && !link.writes) link = link.next;
				const write = link.writes.find((write) => write?.key === database && write.releaseResidencyMapFence);
				assert.ok(write?.lockHandle, 'the native map write holds both fences');
				await delay(MIN_LOCK_LEASE_MS + 50);
				link.save(write, undefined, true);
			}),
			(error) => error.statusCode === 409
		);
		assert.equal(readResidencyMap(database).version, 1);
		await Maps.put(database, next);
		assert.equal(readResidencyMap(database).version, 2);
	});

	it('redeclares an unchanged policy while its database map fence is held', async () => {
		const database = 'slot_unchanged_declaration';
		await initializeResidencySlots({ database, slots: 2, ranges: [{ start: 0, end: 2, shard: 0 }] });
		const definition = {
			database,
			table: 'Rows',
			schemaDefined: true,
			audit: true,
			residency: { slots: 2 },
			attributes: [{ name: 'id', isPrimaryKey: true }],
		};
		table(definition);
		const release = acquireResidencyMapFence(database, {});
		try {
			assert.equal(table(definition).residency.slots, 2);
		} finally {
			release();
		}
	});

	it('accepts an identical installed snapshot while its database map fence is held', async () => {
		const database = 'slot_idempotent_fence';
		const map = await initializeResidencySlots({ database, slots: 2, ranges: [{ start: 0, end: 2, shard: 0 }] });
		const release = acquireResidencyMapFence(database, {});
		try {
			await getResidencyMapTable().put(database, map);
		} finally {
			release();
		}
		assert.equal(readResidencyMap(database).digest, map.digest);
	});
	it('retries schema activation after another application releases its map fence', async () => {
		const database = 'slot_activation_retry';
		await initializeResidencySlots({ database, slots: 2, ranges: [{ start: 0, end: 2, shard: 0 }] });
		const release = acquireResidencyMapFence(database, {});
		const timer = setTimeout(release, 25);
		try {
			await loadGQLSchema(`type Retried @table(database: "${database}") @sharded(slots: 2) { id: ID @primaryKey }`);
			assert.equal(databases[database].Retried.residency.slots, 2);
		} finally {
			clearTimeout(timer);
			release();
		}
	});

	it('checks active slots when another thread created the database after its scan', async () => {
		const { Worker } = require('node:worker_threads');
		const worker = new Worker(
			`
			const { parentPort, workerData } = require('node:worker_threads');
			parentPort.postMessage({ type: 'slot-worker-stage', stage: 'loading inherited configuration' });
			const env = require('#src/utility/environment/environmentManager');
			env.initSync();
			parentPort.postMessage({ type: 'slot-worker-stage', stage: 'loading database modules' });
			const { getDatabases } = require('#src/resources/databases');
			const { activeResidencySlots, validateResidencyMapWrite } = require('#src/resources/residencyMaps');
			parentPort.postMessage({ type: 'slot-worker-stage', stage: 'scanning database catalogs' });
			getDatabases();
			const { onMessageByType } = require('#src/server/threads/manageThreads');
			onMessageByType('slot-catalog-check', () => {});
			parentPort.postMessage({ type: 'slot-catalog-ready' });
			parentPort.on('message', ({ type, previous, next }) => {
				if (type !== 'slot-catalog-check') return;
				let refused = false;
				try { validateResidencyMapWrite(previous.database, next, previous); } catch { refused = true; }
				parentPort.postMessage({ type: 'slot-catalog-result', slots: activeResidencySlots(previous.database), refused });
			});
			parentPort.ref();
		`,
			{
				eval: true,
				workerData: {
					configOverrides: env.getConfigOverrides(),
					noServerStart: true,
					addPorts: [],
					workerIndex: 9,
					workerCount: 10,
				},
			}
		);
		const waitForMessage = (type) =>
			new Promise((resolve, reject) => {
				let stage = 'starting worker';
				const timer = setTimeout(
					() => finish(new Error(`Worker did not send ${type}; last stage: ${stage}`)),
					type.endsWith('-ready') ? 15_000 : 5000
				);
				const exited = (code) => finish(new Error(`Catalog worker exited before ${type}: ${code}`));
				function finish(error, message) {
					clearTimeout(timer);
					worker.off('message', listener);
					worker.off('error', finish);
					worker.off('exit', exited);
					if (error) reject(error);
					else resolve(message);
				}
				const listener = (message) => {
					if (message.type === 'slot-worker-stage') stage = message.stage;
					if (message.type !== type) return;
					finish(null, message);
				};
				worker.on('message', listener);
				worker.once('error', finish);
				worker.once('exit', exited);
			});
		try {
			await waitForMessage('slot-catalog-ready');
			const database = 'slot_late_database';
			const previous = await initializeResidencySlots({ database, slots: 2, ranges: [{ start: 0, end: 2, shard: 0 }] });
			await loadGQLSchema(`type LateTable @table(database: "${database}") @sharded(slots: 2) { id: ID @primaryKey }`);
			const answer = waitForMessage('slot-catalog-result');
			worker.postMessage({
				type: 'slot-catalog-check',
				previous,
				next: createResidencyMap(database, 2, [{ start: 0, end: 2, shard: 1 }], 2),
			});
			const result = await answer;
			assert.equal(result.slots, 2, 'a cold thread must inspect the durable catalog: ' + JSON.stringify(result));
			assert.equal(result.refused, true, 'active assignments cannot be changed from a cold thread');
		} finally {
			await worker.terminate();
		}
	});

	for (const overrides of [{}, { audit: false }, { replicate: false }])
		it(`preserves a cold table policy during programmatic redeclaration ${JSON.stringify(overrides)}`, async () => {
			const { Worker } = require('node:worker_threads');
			const worker = new Worker(
				`
			const { parentPort, workerData } = require('node:worker_threads');
			parentPort.postMessage({ type: 'slot-worker-stage', stage: 'loading inherited configuration' });
			const env = require('#src/utility/environment/environmentManager');
			env.initSync();
			parentPort.postMessage({ type: 'slot-worker-stage', stage: 'loading database modules' });
			const { getDatabases, table } = require('#src/resources/databases');
			parentPort.postMessage({ type: 'slot-worker-stage', stage: 'scanning database catalogs' });
			getDatabases();
			const { onMessageByType } = require('#src/server/threads/manageThreads');
			onMessageByType('slot-redeclare-check', () => {});
			parentPort.postMessage({ type: 'slot-redeclare-ready' });
			parentPort.on('message', ({ type, database, overrides }) => {
				if (type !== 'slot-redeclare-check') return;
				let policy, error;
				try {
					policy = table({ database, table: 'LateTable', ...overrides,
						attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'extra', indexed: true }] }).residency;
				} catch (failure) { error = failure.message; }
				parentPort.postMessage({ type: 'slot-redeclare-result', policy, error });
			});
			parentPort.ref();
		`,
				{
					eval: true,
					workerData: {
						configOverrides: env.getConfigOverrides(),
						noServerStart: true,
						addPorts: [],
						workerIndex: 9,
						workerCount: 10,
					},
				}
			);
			const waitForMessage = (type) =>
				new Promise((resolve, reject) => {
					let stage = 'starting worker';
					const timer = setTimeout(
						() => finish(new Error(`Worker did not send ${type}; last stage: ${stage}`)),
						type.endsWith('-ready') ? 15_000 : 5000
					);
					const exited = (code) => finish(new Error(`Catalog worker exited before ${type}: ${code}`));
					function finish(error, message) {
						clearTimeout(timer);
						worker.off('message', listener);
						worker.off('error', finish);
						worker.off('exit', exited);
						if (error) reject(error);
						else resolve(message);
					}
					const listener = (message) => {
						if (message.type === 'slot-worker-stage') stage = message.stage;
						if (message.type !== type) return;
						finish(null, message);
					};
					worker.on('message', listener);
					worker.once('error', finish);
					worker.once('exit', exited);
				});
			try {
				await waitForMessage('slot-redeclare-ready');
				const database = `slot_cold_redeclare_${overrides.audit === false ? 'audit' : overrides.replicate === false ? 'replicate' : 'inherit'}`;
				await initializeResidencySlots({ database, slots: 2, ranges: [{ start: 0, end: 2, shard: 0 }] });
				await loadGQLSchema(`type LateTable @table(database: "${database}") @sharded(slots: 2) { id: ID @primaryKey }`);
				const answer = waitForMessage('slot-redeclare-result');
				worker.postMessage({ type: 'slot-redeclare-check', database, overrides });
				const result = await answer;
				if (Object.keys(overrides).length)
					assert.match(result.error ?? '', /requires audit logging|requires table replication/);
				else assert.deepEqual(result.policy, { slots: 2, byAttribute: false });
				assert.equal(databases[database].LateTable.dbisDB.getSync('LateTable/').residency?.slots, 2);
			} finally {
				await worker.terminate();
			}
		});

	it('confirms an index-free non-owner write using its audit entry', async () => {
		const Records = await declare('SlotNoIndexConfirmed', '@sharded(slots: 10, slotFrom: "1")', 'body: String');
		const calls = [];
		replicationConfirmation((_database, position, count, owners) => {
			calls.push({ position, count, owners });
			return Promise.resolve();
		});
		await transaction({ replicatedConfirmation: 1 }, () => Records.put('remote', { id: 'remote', body: 'complete' }));
		assert.equal(Records.primaryStore.getEntry('remote')?.value, undefined);
		assert.equal(calls.length, 1, 'omitting the local primary row must not skip explicit confirmation');
		assert.deepEqual(calls[0].owners, [['slot-owner']]);
		assert.equal(calls[0].count, 1);
		const entry = [...Records.auditStore.getRange({ start: 1, log: 0 })].find(
			(entry) => entry.tableId === Records.tableId && entry.recordId === 'remote'
		);
		assert.equal(calls[0].position, entry.txnLogKey ?? entry.key);
	});

	it('returns absent records with a replication source', async () => {
		const Records = await declare('SlotMissing', '@sharded(slots: 10, slotFrom: "0")');
		Records.sourcedFrom(
			{ load: () => assert.fail('An absent local row is not an invalidation') },
			{ intermediateSource: true }
		);
		assert.equal(await Records.get('absent'), undefined);
		await Records.put('present', { id: 'present', tag: 'indexed', body: 'complete' });
		assert.equal((await Records.get('present')).body, 'complete');
	});

	for (const slot of [0, 1])
		it(`publishes an event without changing placement (slot=${slot})`, async () => {
			const Records = await declare(`SlotPublished${slot}`, `@sharded(slots: 10, slotFrom: "${slot}")`);
			await Records.put('published', { id: 'published', tag: 'indexed', body: 'complete' });
			const before = Records.primaryStore.getEntry('published');
			await Records.publish('published', { event: 'notice' });
			const after = Records.primaryStore.getEntry('published');
			assert.equal(Boolean(after.metadataFlags & INVALIDATED), slot === 1);
			assert.equal(after.residencySlot, undefined);
			assert.equal(after.metadataFlags & INVALIDATED, before.metadataFlags & INVALIDATED);
			assert.deepEqual({ ...after.value }, { ...before.value });
		});

	it('waits for an explicitly requested owner confirmation and retains only an index stub', async () => {
		const Records = await declare('SlotConfirmed', '@sharded(slots: 10, slotFrom: "1")');
		let acknowledge, observed, admitted;
		const requested = new Promise((resolve) => {
			observed = resolve;
		});
		setResidencyPlacementGuard((database, owners, localWrite) => {
			if (localWrite === false) {
				assert.deepEqual(owners, ['slot-owner']);
				admitted = true;
			}
		});
		replicationConfirmation((database, version, count, groups, automatic, lockGoverned) => {
			assert.equal(database, 'slots_test');
			assert.equal(count, 1);
			assert.deepEqual(groups, [['slot-owner']]);
			assert.ok(version > 0);
			assert.equal(automatic, false);
			assert.equal(lockGoverned, false);
			observed();
			return new Promise((resolve) => {
				acknowledge = resolve;
			});
		});
		let completed = false;
		const write = transaction({ replicatedConfirmation: 1 }, () =>
			Records.put('remote', { id: 'remote', tag: 'indexed', body: 'complete' })
		).then(() => {
			completed = true;
		});
		try {
			await Promise.race([
				requested,
				write.then(() => {
					throw new Error('Write returned before requesting confirmation');
				}),
			]);
			assert.equal(admitted, true);
			assert.equal(completed, false);
			const entry = Records.primaryStore.getEntry('remote');
			assert.equal(entry.residencySlot, undefined);
			assert.equal(entry.value.tag, 'indexed');
			assert.ok(entry.metadataFlags & INVALIDATED);
			assert.equal(entry.value.body, undefined);
			const rows = Array.from(Records.auditStore.getRange({ start: 1, log: 0 })).filter(
				(row) => row.tableId === Records.tableId && row.recordId === 'remote'
			);
			assert.deepEqual(
				rows.map((row) => [row.type, row.residencySlot, row.getValue(Records.primaryStore).body]),
				[['put', undefined, 'complete']]
			);
		} finally {
			acknowledge?.();
		}
		await write;
	});

	it('confirms a non-owner patch at its durable local audit position', async () => {
		const Records = await declare('SlotAckPosition', '@sharded(slots: 10, slotFrom: "1")');
		await Records.put('moved', { id: 'moved', tag: 'first', body: 'complete' });
		setResidencyPlacementGuard(() => {});
		let confirmed;
		replicationConfirmation((_database, position) => {
			confirmed = position;
			return Promise.resolve();
		});
		await transaction({ replicatedConfirmation: 1 }, () => Records.patch('moved', { tag: 'second' }));
		const entry = Records.primaryStore.getEntry('moved');
		const position = process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? entry.localTime : entry.version;
		assert.equal(confirmed, position, 'confirmation must include the committed audit entry');
	});
	it('confirms a non-owner patch followed by deletion in the same batch', async () => {
		const Records = await declare('SlotAckThenDelete', '@sharded(slots: 10, slotFrom: "1")');
		await Records.put('moved', { id: 'moved', tag: 'first' });
		setResidencyPlacementGuard(() => {});
		const confirmations = [];
		replicationConfirmation((_database, position, count, owners) => {
			confirmations.push({ position, count, owners });
			return Promise.resolve();
		});
		await transaction({ replicatedConfirmation: 1 }, async () => {
			await Records.patch('moved', { tag: 'second' });
			await Records.delete('moved');
		});
		assert.equal(Records.primaryStore.getEntry('moved')?.value, undefined);
		assert.equal(confirmations.length, 1, 'deleting the primary row must not erase the confirmation target');
		assert.deepEqual(confirmations[0].owners, [['slot-owner']]);
		const entries = [...Records.auditStore.getRange({ start: 1, log: 0 })].filter(
			(entry) => entry.tableId === Records.tableId && entry.recordId === 'moved'
		);
		const last = entries.at(-1);
		assert.equal(confirmations[0].position, last.txnLogKey ?? last.key);
	});

	describe('local-only updates', () => {
		let Records;
		before(async () => {
			Records = await declare(
				'SlotLocalOnly',
				`@sharded(slots: 10, slotFrom: "id.startsWith('remote') ? 1 : 0")`,
				'tag: String @indexed\nbody: String'
			);
		});
		it('commits a writer-owned update without confirmation', async () => {
			await Records.put('owned', { id: 'owned', tag: 'first', body: 'original' });
			replicationConfirmation(() => assert.fail('a local-only update cannot wait on replication'));
			const context = { replicatedConfirmation: 1 };
			await transaction(context, async () => {
				const resource = await Records.getResource('owned', context);
				await resource._writeUpdate('owned', { body: 'changed' }, false, { localOnly: true });
				await resource.save();
			});
			assert.equal(Records.primaryStore.getSync('owned').body, 'changed');
		});
		for (const existing of [false, true])
			it(`keeps a non-owner full write unconfirmed (existing=${existing})`, async () => {
				const id = 'remote-' + existing;
				if (existing) await Records.put(id, { id, tag: 'first', body: 'original' });
				replicationConfirmation(() => assert.fail('a local-only write cannot wait on replication'));
				const context = { replicatedConfirmation: 1 };
				await transaction(context, async () => {
					const resource = await Records.getResource(id, context);
					await resource._writeUpdate(id, { id, tag: 'second', body: 'local-only' }, true, { localOnly: true });
				});
				const entry = Records.primaryStore.getEntry(id);
				assert.ok(entry.metadataFlags & INVALIDATED);
				assert.deepEqual({ ...entry.value }, { id, tag: 'second' });
			});
		for (const mode of ['copy', 'replication', 'source'])
			it(`keeps the internal ${mode} apply path unconfirmed`, async () => {
				const id = 'remote-apply-' + mode;
				await Records.put(id, { id, tag: 'first', body: 'original' });
				const { REPLICATION_APPLY } = require('#src/resources/databaseLiveGuard');
				const context = { sourceApply: true, [REPLICATION_APPLY]: mode !== 'source' };
				replicationConfirmation(() => assert.fail('internal apply does not request owner confirmation'));
				await transaction(context, async () => {
					const resource = await Records.getResource(id, context);
					await resource._writeUpdate(id, { id, tag: 'second', body: 'copied' }, true, {
						localOnly: true,
						isCopyApply: mode === 'copy',
						isNotification: true,
					});
				});
				const entry = Records.primaryStore.getEntry(id);
				assert.ok(entry.metadataFlags & INVALIDATED);
				assert.deepEqual({ ...entry.value }, { id, tag: 'second' });
			});
	});

	it('keeps an explicit owner confirmation through a native RocksDB TryAgain retry', async function () {
		if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') return this.skip();
		const Records = await declare('SlotRetryConfirmation', '@sharded(slots: 10, slotFrom: "1")');
		await Records.put('moved', { id: 'moved', tag: 'first' });
		const binding = Object.values(require.cache).find(
			(module) => module.filename?.endsWith('.node') && typeof module.exports.forceTryAgainForTesting === 'function'
		)?.exports;
		assert.ok(binding, 'the native engine exposes its commit-failure seam');
		const { Transaction } = require('../rocksdbBindings.mts').rocksdbBindings();
		const original = Transaction.prototype.commit;
		const attempts = [];
		Transaction.prototype.commit = function (...args) {
			if (this.store?.db === Records.primaryStore.store.db) {
				attempts.push(this.id);
				setResidencyPlacementGuard(() => {
					throw new Error('owner changed after native submission');
				});
			}
			return original.apply(this, args);
		};
		setResidencyPlacementGuard(() => {});
		const confirmations = [];
		replicationConfirmation((_database, version, count, owners) => {
			confirmations.push({ version, count, owners });
			return Promise.resolve();
		});
		try {
			await Promise.race([
				transaction({ replicatedConfirmation: 1 }, async () => {
					await Records.patch('moved', { tag: 'second' });
					binding.forceTryAgainForTesting(1);
				}),
				new Promise((_, reject) => setTimeout(() => reject(new Error('native retry did not settle')), 5000).unref()),
			]);
			assert.ok(attempts.length >= 2, 'native TryAgain forces a retry');
			assert.equal(new Set(attempts).size, 1, 'retry retains the native handle that owns the durable log');
			assert.equal(confirmations.length, 1);
			assert.equal(confirmations[0].count, 1);
			assert.deepEqual(confirmations[0].owners, [['slot-owner']]);
			assert.equal(confirmations[0].version, Records.primaryStore.getEntry('moved').version);
		} finally {
			binding.forceTryAgainForTesting(0);
			Transaction.prototype.commit = original;
		}
	});

	it('keeps the admitted confirmation after a concurrent write replaces its base', async function () {
		if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') return this.skip();
		const Records = await declare('SlotRetryConfirmationBase', '@sharded(slots: 10, slotFrom: "1")');
		await Records.put('moved', { id: 'moved', tag: 'first' });
		const binding = Object.values(require.cache).find(
			(module) => module.filename?.endsWith('.node') && typeof module.exports.forceTryAgainForTesting === 'function'
		)?.exports;
		assert.ok(binding, 'the native engine exposes its commit-failure seam');
		const { Transaction, constants } = require('../rocksdbBindings.mts').rocksdbBindings();
		const original = Transaction.prototype.commit;
		const attempts = [];
		let originalId,
			laterGuardCalls = 0;
		Transaction.prototype.commit = function (...args) {
			if (this.store?.db !== Records.primaryStore.store.db) return original.apply(this, args);
			attempts.push(this.id);
			const first = originalId === undefined;
			if (first) originalId = this.id;
			const result = original.apply(this, args);
			if (!first) return result;
			const changeBase = async () => {
				const { REPLICATION_APPLY } = require('#src/resources/databaseLiveGuard');
				const context = { sourceApply: true, [REPLICATION_APPLY]: true };
				await transaction(context, async () => {
					const resource = await Records.getResource('moved', context);
					await resource._writeUpdate('moved', { id: 'moved', tag: 'concurrent' }, true, {
						localOnly: true,
						isNotification: true,
					});
				});
				assert.equal(Records.primaryStore.getEntry('moved').value.tag, 'concurrent');
				setResidencyPlacementGuard(() => {
					laterGuardCalls++;
					throw new Error('placement changed after native submission');
				});
			};
			return result.then(
				async (outcome) => {
					assert.equal(outcome, constants.RETRY_NOW_VALUE);
					await changeBase();
					return outcome;
				},
				async (error) => {
					assert.equal(error.code, 'ERR_TRY_AGAIN');
					await changeBase();
					throw error;
				}
			);
		};
		setResidencyPlacementGuard(() => {});
		const confirmations = [];
		replicationConfirmation((_database, version, count, owners) => {
			confirmations.push({ version, count, owners });
			return Promise.resolve();
		});
		try {
			await Promise.race([
				transaction({ timestamp: Date.now() + 60_000, replicatedConfirmation: 1 }, async () => {
					await Records.put('moved', { id: 'moved', tag: 'submitted' });
					binding.forceTryAgainForTesting(1);
				}),
				new Promise((_, reject) => setTimeout(() => reject(new Error('native retry did not settle')), 5000).unref()),
			]);
			assert.ok(attempts.length >= 2, 'native TryAgain forces a retry');
			assert.ok(attempts.filter((id) => id === originalId).length >= 2);
			assert.equal(laterGuardCalls, 0);
			assert.equal(confirmations.length, 1);
			assert.equal(confirmations[0].count, 1);
			assert.deepEqual(confirmations[0].owners, [['slot-owner']]);
			const moved = [...Records.auditStore.getRange({ start: 1, log: 0 })].find(
				(entry) =>
					entry.tableId === Records.tableId &&
					entry.recordId === 'moved' &&
					entry.getValue(Records.primaryStore).tag === 'submitted'
			);
			assert.ok(moved);
			assert.equal(confirmations[0].version, moved.txnLogKey, 'confirmation follows the durable audit position');
		} finally {
			binding.forceTryAgainForTesting(0);
			Transaction.prototype.commit = original;
			setResidencyPlacementGuard(undefined);
		}
	});

	it('rolls back every write when an owner becomes unreachable at the final admission check', async () => {
		const Records = await declare('SlotLateRefusal', `@sharded(slots: 10, slotFrom: "id === 'local' ? 0 : 1")`);
		for (const id of ['local', 'moved']) await Records.put(id, { id, tag: 'first', body: 'original' });
		const before = ['local', 'moved'].map((id) => ({
			id,
			version: Records.primaryStore.getEntry(id).version,
			bytes: Buffer.from(Records.primaryStore.getBinary(id)),
		}));
		let admissions = 0;
		setResidencyPlacementGuard((_database, owners, localWrite) => {
			if (localWrite === false && owners[0] === 'slot-owner' && ++admissions === 2)
				throw new Error('owner unreachable before submission');
		});
		replicationConfirmation(() => assert.fail('A refused commit must not request confirmation'));
		await assert.rejects(
			transaction({}, async () => {
				await Records.patch('local', { body: 'changed' });
				await Records.patch('moved', { tag: 'second' });
			}),
			/owner unreachable before submission/
		);
		assert.equal(admissions, 2, 'the refusal occurs at the final check, after staging');
		await Records.primaryStore.committed;
		for (const old of before) {
			assert.equal(Records.primaryStore.getEntry(old.id).version, old.version);
			assert.deepEqual(Buffer.from(Records.primaryStore.getBinary(old.id)), old.bytes);
		}
	});

	for (const first of ['put', 'patch'])
		it(`logs both writes of a same-batch update through a non-owner projection (${first})`, async () => {
			const Records = await declare(`SlotChained_${first}`, '@sharded(slots: 10, slotFrom: "1")');
			await Records.put('row', { id: 'row', tag: 'original', body: 'original' });
			await transaction({}, async () => {
				if (first === 'put') await Records.put('row', { id: 'row', tag: 'first', body: 'first' });
				else await Records.patch('row', { tag: 'first', body: 'first' });
				await Records.patch('row', { body: 'second' });
			});
			const entry = Records.primaryStore.getEntry('row');
			assert.ok(entry.metadataFlags & INVALIDATED);
			assert.deepEqual({ ...entry.value }, { id: 'row', tag: 'first' });
			const rows = Array.from(Records.auditStore.getRange({ start: 1, log: 0 })).filter(
				(row) => row.tableId === Records.tableId && row.recordId === 'row'
			);
			assert.deepEqual(
				rows.map((row) => [row.type, row.getValue(Records.primaryStore).body]),
				[
					['put', 'original'],
					[first, 'first'],
					['patch', 'second'],
				]
			);
		});

	it('keeps explicit confirmation requirements for every record in a mixed transaction', async () => {
		const Records = await declare(
			'SlotExplicitConfirmation',
			`@sharded(slots: 10, slotFrom: "id === 'local' ? 0 : 1")`
		);
		await Records.put('moved', { id: 'moved', tag: 'first', body: 'original' });
		await Records.put('local', { id: 'local', tag: 'first', body: 'original' });
		setResidencyPlacementGuard(() => {});
		await assert.rejects(
			transaction({ replicatedConfirmation: 1 }, async () => {
				await Records.patch('moved', { tag: 'second' });
				await Records.patch('local', { body: 'changed' });
			}),
			/0 other owners/
		);
		assert.equal(Records.primaryStore.getEntry('local').value.body, 'original');
		assert.equal(Records.primaryStore.getEntry('moved').value.tag, 'first');
	});

	it('converts an existing by-id table with its custom map without changing any record', async () => {
		const Records = table({
			database: 'slot_conversion',
			table: 'Converted',
			schemaDefined: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'tag', indexed: true }, { name: 'body' }],
		});
		Records.setResidencyById((id) => (Number(id.slice(-1)) < 5 ? 0 : 1));
		for (let i = 0; i < 10; i++) await Records.put(`key${i}`, { id: `key${i}`, tag: 'kept', body: `body${i}` });
		const before = Array.from(Records.primaryStore.getRange({ start: true }), (entry) => ({
			id: entry.key,
			version: Records.primaryStore.getEntry(entry.key).version,
			bytes: Buffer.from(Records.primaryStore.getBinary(entry.key)),
		}));
		const policy = { slots: 10, slotFrom: 'Number(id.slice(-1))' };
		env.setProperty('replication_shards', undefined);
		try {
			await assert.rejects(
				prepareResidencyDeclaration('slot_conversion', 'Converted', policy),
				/replication.shards|custom map/
			);
			await initializeResidencySlots({
				database: 'slot_conversion',
				slots: 10,
				ranges: [
					{ start: 0, end: 5, shard: 0 },
					{ start: 5, end: 10, shard: 1 },
				],
			});
			const report = await compareResidencyPlacement(Records, policy, readResidencyMap('slot_conversion'));
			assert.equal(report.mismatches, 0);
			assert.equal(report.checked, before.length);
			assert.ok(report.checked > 0);
			const wrong = await compareResidencyPlacement(
				Records,
				{ slots: 10, slotFrom: '9 - Number(id.slice(-1))' },
				readResidencyMap('slot_conversion')
			);
			assert.equal(wrong.mismatches, wrong.checked);
			await loadGQLSchema(`type Converted @table(database: "slot_conversion")
				@sharded(slots: 10, slotFrom: "Number(id.slice(-1))") { id: ID @primaryKey tag: String @indexed body: String }`);
			const converted = databases.slot_conversion.Converted;
			for (const old of before) {
				assert.deepEqual(Buffer.from(converted.primaryStore.getBinary(old.id)), old.bytes);
				assert.equal(converted.primaryStore.getEntry(old.id).version, old.version);
				assert.deepEqual(converted.getRecordResidency({ key: old.id }), [server.hostname]);
			}
			await converted.put('new2', { id: 'new2', tag: 'new', body: 'after conversion' });
			assert.equal(converted.primaryStore.getEntry('new2').residencySlot, undefined);
			converted.setTTLExpiration({ replicaExpiration: 0 });
			await converted.put('new6', { id: 'new6', tag: 'new', body: 'remote body' });
			const stub = converted.primaryStore.getEntry('new6');
			converted.setTTLExpiration({ replicaExpiration: 3600 });
			const cachesReplicas = process.env.HARPER_STORAGE_ENGINE !== 'lmdb';
			assert.equal(
				await converted._storeReplica(stub, {
					...stub,
					fullWriteHead: stub.version,
					originNode: server.hostname,
					value: { id: 'new6', tag: 'new', body: 'remote body' },
				}),
				cachesReplicas
			);
			let ownerLoads = 0;
			converted.sourcedFrom(
				{
					async load() {
						assert.ok(!cachesReplicas, 'The former by-id hook must not bypass an indexed replica');
						ownerLoads++;
						return {
							key: stub.key,
							version: stub.version,
							originNode: server.hostname,
							value: { id: 'new6', tag: 'new', body: 'remote body' },
						};
					},
				},
				{ intermediateSource: true }
			);
			assert.equal((await converted.get('new6')).body, 'remote body');
			assert.equal(ownerLoads, cachesReplicas ? 0 : 1);
			if (!cachesReplicas) {
				const retained = converted.primaryStore.getEntry('new6');
				assert.ok(retained.metadataFlags & INVALIDATED);
				assert.equal(retained.value.body, undefined);
			}
		} finally {
			env.setProperty('replication_shards', [1, 0]);
		}
	});

	it('refuses an attribute policy on an existing table without changing it', async () => {
		const Legacy = table({
			database: 'slot_attribute_adoption',
			table: 'Legacy',
			schemaDefined: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'region', indexed: true }, { name: 'body' }],
		});
		await Legacy.put('existing', { id: 'existing', region: 0, body: 'retained' });
		await initializeResidencySlots({
			database: 'slot_attribute_adoption',
			slots: 2,
			ranges: [{ start: 0, end: 2, shard: 0 }],
		});
		await assert.rejects(
			loadGQLSchema(`type Legacy @table(database: "slot_attribute_adoption")
				@sharded(slots: 2, by: "region", slotFrom: "region") {
				id: ID @primaryKey region: Int @indexed body: String }`),
			/Attribute-derived sharding is not supported yet for slot_attribute_adoption.Legacy;.*1178/
		);
		assert.equal(Legacy.residency, undefined);
		assert.equal(Legacy.dbisDB.getSync('Legacy/').residency, undefined);
		assert.equal(Legacy.primaryStore.getEntry('existing').value.body, 'retained');
	});

	it('refuses invalid slot results before a record is stored', async () => {
		const Records = await declare('SlotInvalidResult', '@sharded(slots: 10, slotFrom: "NaN")');
		await assert.rejects(async () => Records.put('invalid', { id: 'invalid', body: 'discard' }), /slot/);
		assert.equal(Records.primaryStore.getEntry('invalid')?.value, undefined);
	});

	it('refuses attribute placement as unsupported before checking its index', async () => {
		await assert.rejects(
			declare('SlotUnindexedAttributes', '@sharded(slots: 10, by: "region", slotFrom: "region")', 'region: Int'),
			/Attribute-derived sharding is not supported yet.*1178/
		);
	});

	it('keeps the installed map after a shard-list addition and refuses an invalid local shard', async () => {
		const Records = databases.slots_test.SlotKeys;
		const before = readResidencyMap('slots_test');
		env.setProperty('replication_shards', [2, 1, 0]);
		try {
			await declare('SlotAddedShard', '@sharded(slots: 10)');
			assert.equal(readResidencyMap('slots_test').digest, before.digest);
			env.setProperty('replication_shard', 3);
			await assert.rejects(
				async () => Records.put('invalid8', { id: 'invalid8', body: 'discard' }),
				/not in replication.shards/
			);
			assert.equal(Records.primaryStore.getEntry('invalid8')?.value, undefined);
		} finally {
			env.setProperty('replication_shards', [1, 0]);
			env.setProperty('replication_shard', 0);
		}
	});

	it('retains failed first declarations for status without requiring lists on legacy tables', async () => {
		env.setProperty('replication_shards', undefined);
		try {
			await assert.rejects(
				prepareResidencyDeclaration('unconfigured_slots', 'Missing', { slots: 10 }),
				/replication.shards/
			);
			assert.ok(residencyDeclarationDatabases().includes('unconfigured_slots'));
			const Legacy = table({
				database: 'legacy_no_slots',
				table: 'Legacy',
				attributes: [{ name: 'id', isPrimaryKey: true }],
			});
			await Legacy.put('ok', { id: 'ok' });
		} finally {
			env.setProperty('replication_shards', [1, 0]);
		}
	});

	it('refuses policy changes and removal, and reloads the policy from the catalog', async () => {
		await assert.rejects(declare('SlotKeys', ''), /immutable|removed/);
		await assert.rejects(declare('SlotKeys', '@sharded(slots: 9)'), /count 9.*count 10/);
		await declare('SlotKeys', '@sharded(slots: 10, slotFrom: "Number(id.slice(-1))")');
		const { resetDatabases } = require('#src/resources/databases');
		resetDatabases();
		const Records = databases.slots_test.SlotKeys;
		assert.equal(Records.getResidencySlot('key8'), 8);
		assert.throws(() => Records.setResidencyById(() => 0), /@sharded/);
	});

	it('installs identical snapshots once and refuses a competing same-version snapshot before LWW', async () => {
		const snapshot = createResidencyMap('concurrent_slots', 10, [{ start: 0, end: 10, shard: 0 }]);
		await Promise.all([installResidencyMap(snapshot), installResidencyMap(snapshot)]);
		const Maps = getResidencyMapTable();
		const installedVersion = Maps.primaryStore.getEntry('concurrent_slots').version;
		await Maps.put('concurrent_slots', snapshot);
		assert.equal(Maps.primaryStore.getEntry('concurrent_slots').version, installedVersion);
		const conflict = createResidencyMap('concurrent_slots', 10, [{ start: 0, end: 10, shard: 1 }]);
		await assert.rejects(async () => Maps.put('concurrent_slots', conflict), /Conflicting shard map version/);
		assert.equal(readResidencyMap('concurrent_slots').digest, snapshot.digest);
		await assert.rejects(async () => Maps.delete('concurrent_slots'), /cannot be deleted/);
		await assert.rejects(async () => Maps.clear(), /cannot be cleared/);
		await assert.rejects(async () => Maps.dropTable(), /cannot be cleared or dropped/);
	});

	it('refuses active reassignment and changes to the database slot count', async () => {
		const before = readResidencyMap('slots_test');
		await assert.rejects(
			initializeResidencySlots({ database: 'slots_test', slots: 10, ranges: [{ start: 0, end: 10, shard: 0 }] }),
			/cannot be reassigned/
		);
		await assert.rejects(
			initializeResidencySlots({
				database: 'slots_test',
				slots: 12,
				ranges: [...before.ranges, { start: 10, end: 12, shard: 1 }],
			}),
			/count 12.*count 10/
		);
		assert.deepEqual(readResidencyMap('slots_test'), before);
	});

	it('keeps a newer compatible map when a lagging peer repeats the old snapshot', async () => {
		const before = createResidencyMap('slot_extension_retry', 2, [{ start: 0, end: 2, shard: 0 }]);
		await installResidencyMap(before);
		const newer = createResidencyMap(
			'slot_extension_retry',
			4,
			[
				{ start: 0, end: 2, shard: 0 },
				{ start: 2, end: 4, shard: 1 },
			],
			2
		);
		await installResidencyMap(newer);
		const Maps = getResidencyMapTable();
		const version = Maps.primaryStore.getEntry(before.database).version;
		assert.deepEqual(await installResidencyMap(before), newer);
		await Maps.put(before.database, before);
		assert.equal(readResidencyMap(before.database).digest, newer.digest);
		assert.equal(Maps.primaryStore.getEntry(before.database).version, version);
		const conflict = createResidencyMap(before.database, 2, [{ start: 0, end: 2, shard: 1 }]);
		await assert.rejects(installResidencyMap(conflict), /incompatible|reassigned|newer/);
	});

	it('preserves legacy indexed fields during an invalidation without residency', async () => {
		const Legacy = table({
			database: 'legacy_projection',
			table: 'Rows',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'tag', indexed: true }, { name: 'body' }],
		});
		await Legacy.put('row', { id: 'row', tag: 'kept', body: 'old' });
		const context = {};
		await transaction(context, async () => {
			const row = await Legacy.getResource('row', context, { ensureLoaded: false });
			row._writeInvalidate('row', {}, { nodeId: 0 });
		});
		assert.equal(Legacy.primaryStore.getEntry('row').value.tag, 'kept');
	});

	it('selects legacy count placement on a cache fill with no previous residency', async () => {
		const Legacy = table({
			database: 'legacy_count_fill',
			table: 'Rows',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'tag', indexed: true }, { name: 'body' }],
		});
		await Legacy.put('row', { id: 'row', tag: 'kept', body: 'old' });
		const version = Legacy.primaryStore.getEntry('row').version;
		const context = {};
		await transaction(context, async () => {
			const row = await Legacy.getResource('row', context, { ensureLoaded: false });
			row._writeInvalidate('row', null);
		});
		Legacy.sourcedFrom({
			async get(_id, context) {
				context.lastModified = version + 1000;
				return { id: 'row', tag: 'kept', body: 'fresh' };
			},
		});
		const oldNodes = server.nodes;
		server.nodes = [{ name: 'legacy-fill-peer' }];
		try {
			const row = await Legacy.getResource('row', { replicateTo: 1 }, { ensureLoaded: true });
			assert.equal(row.getRecord().body, 'fresh');
			let stored;
			const deadline = Date.now() + 5000;
			do {
				stored = Legacy.primaryStore.getEntry('row');
				if (stored?.value.body === 'fresh' && stored.residencyId) break;
				await new Promise((resolve) => setTimeout(resolve, 10));
			} while (Date.now() < deadline);
			assert.equal(stored?.value.body, 'fresh', 'the source fill commits before placement is inspected');
			assert.ok(stored.residencyId, 'the committed legacy fill has count-based residency');
			assert.deepEqual(
				[...Legacy.getResidencyRecord(stored.residencyId)].sort(),
				[server.hostname, 'legacy-fill-peer'].sort()
			);
		} finally {
			server.nodes = oldNodes;
		}
	});

	for (const slot of [0, 65535])
		it(`carries a stored slot ${slot} header through later invalidations and deletes`, async () => {
			const { recordUpdater } = require('#src/resources/RecordEncoder');
			const { reserveLocalKey } = require('#src/resources/originClosedFloor');
			const Records = table({
				database: 'stored_slot_headers',
				table: `Slot${slot}`,
				audit: true,
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'tag', indexed: true }, { name: 'body' }],
			});
			const root = Records.primaryStore.rootStore;
			await root.transaction((native) => {
				reserveLocalKey(root, native);
				recordUpdater(Records.primaryStore, Records.tableId, Records.auditStore)(
					'row',
					{ id: 'row', tag: 'indexed', body: 'body' },
					undefined,
					native.getTimestamp(),
					0,
					true,
					{ residencySlot: slot, transaction: native },
					'put'
				);
			});
			assert.equal(Records.primaryStore.getEntry('row').residencySlot, slot);
			const context = {};
			await transaction(context, async () => (await Records.getResource('row', context)).invalidate('row'));
			const entry = Records.primaryStore.getEntry('row');
			assert.equal(entry.residencySlot, slot);
			assert.equal(entry.value.tag, 'indexed');
			await Records.delete('row');
			const audit = Array.from(Records.auditStore.getRange({ start: 1, log: 0 })).filter(
				(row) => row.tableId === Records.tableId
			);
			assert.deepEqual(
				audit.map((row) => [row.type, row.residencySlot, row.previousResidencySlot]),
				[
					['put', slot, undefined],
					['invalidate', slot, undefined],
					['delete', slot, slot],
				]
			);
		});

	(process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? it.skip : it)(
		'refuses branching a database with declarative ownership',
		async () => {
			const { getOrCreateBranch, removeBranches } = require('#src/resources/branchDatabase');
			try {
				await assert.rejects(getOrCreateBranch('slots_test', 'slotBranch'), /sharding.*branches/);
			} finally {
				await removeBranches();
			}
		}
	);

	for (const mode of ['runtime-open-rescan', 'runtime-worker-rescan'])
		it(`does not quarantine a runtime-opened root on a later catalog rescan (${mode})`, function () {
			this.timeout(45_000);
			const { mkdtempSync, rmSync } = require('node:fs');
			const { join } = require('node:path');
			const { tmpdir } = require('node:os');
			const { execFileSync } = require('node:child_process');
			const root = mkdtempSync(join(tmpdir(), 'residency-live-root-'));
			try {
				execFileSync(
					process.execPath,
					[join(__dirname, 'declarativeResidency-crash.js'), root, join(root, 'result'), mode],
					{ timeout: 40_000 }
				);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	for (const mode of [
		'write',
		'write-unflushed-map',
		'write-scan-error',
		'write-system-first',
		'write-bad-config',
		'write-bad-count',
		'write-rescan-config',
		'write-rescan-guard',
		'write-initial-guard',
	])
		(process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? it.skip : it)(
			`replays sharded writes before peer discovery after an unclean exit (${mode})`,
			async function () {
				this.timeout(90_000);
				const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
				const { join } = require('node:path');
				const { tmpdir } = require('node:os');
				const { spawn } = require('node:child_process');
				const root = mkdtempSync(join(tmpdir(), 'residency-replay-'));
				const marker = join(root, 'result');
				async function run(mode) {
					const child = spawn(
						process.execPath,
						[join(__dirname, 'declarativeResidency-crash.js'), root, marker, mode],
						{
							stdio: ['ignore', 'ignore', 'pipe'],
						}
					);
					let stderr = '';
					child.stderr.on('data', (chunk) => (stderr += chunk));
					const timer = setTimeout(() => child.kill('SIGTERM'), 40_000);
					try {
						return await new Promise((resolve, reject) => {
							child.once('error', reject);
							child.once('exit', (code, signal) => resolve({ code, signal, stderr }));
						});
					} finally {
						clearTimeout(timer);
					}
				}
				try {
					const written = await run(mode);
					assert.equal(written.signal, 'SIGKILL', written.stderr);
					assert.equal(readFileSync(marker, 'utf8'), 'written');
					if (mode === 'write-bad-count') {
						const refused = await run('replay-bad-count');
						assert.equal(refused.code, 0, refused.stderr);
						assert.equal(JSON.parse(readFileSync(marker, 'utf8')).refused, true);
						return;
					}
					if (mode === 'write-bad-config') {
						const refused = await run('replay-bad-config');
						assert.equal(refused.code, 0, refused.stderr);
						assert.equal(JSON.parse(readFileSync(marker, 'utf8')).refused, true, refused.stderr);
					}
					const replay = await run(
						mode === 'write-scan-error'
							? 'replay-scan-error'
							: mode === 'write-system-first'
								? 'replay-system-first'
								: mode.startsWith('write-rescan-') || mode === 'write-initial-guard'
									? mode.replace('write-', 'replay-')
									: 'replay'
					);
					assert.equal(replay.code, 0, replay.stderr);
					const result = JSON.parse(readFileSync(marker, 'utf8'));
					assert.ok(result.replayed >= 4, JSON.stringify(result));
					assert.deepEqual(result.rows.local, { body: 'complete', region: 0 }, replay.stderr);
					assert.deepEqual(result.rows.remote, { region: 1 });
					assert.equal(result.rows.deleted.body, undefined);
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}
		);

	for (const slots of ['0', '65537', '1.5']) {
		it(`rejects slot count ${slots}`, async () => {
			await assert.rejects(declare('SlotInvalidCount', `@sharded(slots: ${slots})`), /slots/);
		});
	}
});
