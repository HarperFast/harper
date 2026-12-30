require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { loadGQLSchema } = require('#src/resources/graphql');
const { databases } = require('#src/resources/databases');
const { server } = require('#src/server/Server');
const env = require('#src/utility/environment/environmentManager');
const { INVALIDATED, REPLICA } = require('#src/resources/Table');
const { setResidencyPlacementGuard } = require('#src/resources/residencyMaps');
const { hashResidencyKey } = require('#src/resources/residencyPolicy');
const { transaction, contextStorage } = require('#src/resources/transaction');

// The key alone places a record, so a retried commit keeps the placement it was admitted with, whatever the
// retried base, the abort-marker signal or the live membership says by then.
(process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? describe.skip : describe)(
	'Key-hashed sharding commit retry',
	function () {
		this.timeout(20_000);
		const LOCAL = 0;
		const REMOTE = 1;
		const { Transaction, constants } = require('../rocksdbBindings.mts').rocksdbBindings();
		const nativeCommit = Transaction.prototype.commit;
		const markerDescriptor = Object.getOwnPropertyDescriptor(Transaction.prototype, 'usesAbortMarkers');
		let restoreSettings = () => {};
		let binding;
		const membership = (localShard) =>
			new Map([
				[localShard, [{ name: server.hostname }]],
				[1 - localShard, [{ name: 'other-owner' }]],
			]);

		before(() => {
			setupTestDBPath();
			const priorShards = server.shards;
			const settings = ['replication_shards', 'replication_shard', 'replication_experimentalAttributeSlots'];
			const priorSettings = settings.map((name) => [name, env.get(name)]);
			restoreSettings = () => {
				server.shards = priorShards;
				for (const [name, value] of priorSettings) env.setProperty(name, value);
			};
			env.setProperty('replication_shards', [LOCAL, REMOTE]);
			env.setProperty('replication_shard', LOCAL);
			env.setProperty('replication_experimentalAttributeSlots', false);
			server.shards = membership(LOCAL);
			binding = Object.values(require.cache).find(
				(module) => module.filename?.endsWith('.node') && typeof module.exports.forceTryAgainForTesting === 'function'
			)?.exports;
		});
		afterEach(() => {
			binding?.forceTryAgainForTesting(0);
			Transaction.prototype.commit = nativeCommit;
			if (markerDescriptor) Object.defineProperty(Transaction.prototype, 'usesAbortMarkers', markerDescriptor);
			else delete Transaction.prototype.usesAbortMarkers;
			setResidencyPlacementGuard(undefined);
			server.shards = membership(LOCAL);
		});
		after(() => restoreSettings());

		async function declareTable(name, replicaExpiration = 0, policy = 'slots: 2') {
			await loadGQLSchema(`type ${name} @table(database: "key_hash_retry", replicaExpiration: ${replicaExpiration}) @sharded(${policy}) {
			id: ID @primaryKey
			tag: String @indexed
			body: String
		}`);
			return databases.key_hash_retry[name];
		}
		function idInSlot(slot) {
			for (let i = 0; ; i++) if (hashResidencyKey(`row-${i}`) % 2 === slot) return `row-${i}`;
		}
		const indexedTags = (Records, id) =>
			[...Records.indices.tag.getRange({})].filter((entry) => entry.value === id).map((entry) => entry.key);
		const auditOf = (Records, id) =>
			[...Records.auditStore.getRange({ start: 1, log: 0 })].filter(
				(entry) => entry.tableId === Records.tableId && entry.recordId === id
			);

		/** Runs `write`, whose first native commit fails with TryAgain after another transaction moved the base. */
		async function commitThroughRetry(Records, id, write, baseMoved) {
			assert.ok(binding, 'the rocksdb-js test hook is available');
			const attempts = [];
			let guardCallsAfterSubmission = 0;
			Transaction.prototype.commit = function (...args) {
				if (this.store?.db !== Records.primaryStore.store.db) return nativeCommit.apply(this, args);
				attempts.push(this.id);
				const result = nativeCommit.apply(this, args);
				if (attempts.length > 1) return result;
				const moveBase = async () => {
					await transaction({}, () => Records.put(id, { id, tag: 'concurrent', body: 'concurrent' }));
					// from here a recomputed placement would differ from the admitted one, and a second admission would throw
					server.shards = membership(REMOTE);
					baseMoved?.();
					setResidencyPlacementGuard(() => {
						guardCallsAfterSubmission++;
						throw new Error('a retry must not be admitted again');
					});
				};
				return result.then(
					async (outcome) => {
						assert.equal(outcome, constants.RETRY_NOW_VALUE);
						await moveBase();
						return outcome;
					},
					async (error) => {
						assert.equal(error.code, 'ERR_TRY_AGAIN');
						await moveBase();
						throw error;
					}
				);
			};
			const context = { timestamp: Date.now() + 60_000 };
			await transaction(context, async () => {
				await write(context);
				binding.forceTryAgainForTesting(1);
			});
			assert.ok(attempts.filter((attempt) => attempt === attempts[0]).length >= 2, 'the native handle retried');
			assert.equal(guardCallsAfterSubmission, 0);
			setResidencyPlacementGuard(undefined);
			server.shards = membership(LOCAL);
			return context.timestamp;
		}

		const verbs = {
			put: (Records, id) => Records.put(id, { id, tag: 'written', body: 'written' }),
			patch: (Records, id) => Records.patch(id, { tag: 'written' }),
			delete: (Records, id) => Records.delete(id),
			async invalidate(Records, id, context) {
				(await Records.getResource(id, context))._writeInvalidate(id, { tag: 'written' });
			},
			async relocate(Records, id, context) {
				(await Records.getResource(id, context))._writeRelocate(id, {});
			},
		};
		const expected = {
			put: { [LOCAL]: { tag: 'written', body: 'written' }, [REMOTE]: { tag: 'written' }, auditType: 'put' },
			patch: { [LOCAL]: { tag: 'written', body: 'concurrent' }, [REMOTE]: { tag: 'written' }, auditType: 'patch' },
			delete: { [LOCAL]: null, [REMOTE]: null, auditType: 'delete' },
			invalidate: { [LOCAL]: { tag: 'written' }, [REMOTE]: { tag: 'written' }, auditType: 'invalidate' },
			relocate: {
				[LOCAL]: { tag: 'concurrent', body: 'concurrent' },
				[REMOTE]: { tag: 'concurrent' },
				auditType: 'relocate',
			},
		};

		for (const [verb, write] of Object.entries(verbs))
			for (const slot of [LOCAL, REMOTE])
				for (const markers of [undefined, false, true])
					it(`${verb} keeps its placement (${slot === LOCAL ? 'owned' : 'not owned'}, markers=${markers})`, async () => {
						const Records = await declareTable(`${verb}Slot${slot}Markers${markers}`);
						const id = idInSlot(slot);
						await Records.put(id, { id, tag: 'original', body: 'original' });
						Object.defineProperty(Transaction.prototype, 'usesAbortMarkers', {
							configurable: true,
							value: markers === undefined ? undefined : () => markers,
						});
						const version = await commitThroughRetry(Records, id, (context) => write(Records, id, context));

						const row = Records.primaryStore.getEntry(id);
						const value = expected[verb][slot];
						if (value === null) assert.ok(row?.value == null);
						else {
							assert.deepEqual({ ...row.value }, { id, ...value });
							const complete = slot === LOCAL && verb !== 'invalidate';
							assert.equal(Boolean(row.metadataFlags & INVALIDATED), !complete);
						}
						assert.deepEqual(indexedTags(Records, id), value === null ? [] : [value.tag]);
						assert.equal(row?.residencySlot, undefined, 'a key-derived slot is never stored');
						const audit = auditOf(Records, id);
						const own = audit.filter((entry) => entry.version >= version);
						assert.deepEqual(
							own.map((entry) => entry.type),
							[expected[verb].auditType]
						);
						for (const entry of audit) {
							assert.equal(entry.residencySlot, undefined);
							assert.equal(entry.previousResidencySlot, undefined);
						}
					});

		it('does not place a record again on a retry', async () => {
			env.setProperty('replication_experimentalAttributeSlots', true);
			let placements = 0;
			globalThis.placeForRetryTest = () => {
				placements++;
				return LOCAL;
			};
			try {
				const Records = await declareTable('PlacedOnce', 0, 'slots: 2, slotFrom: "globalThis.placeForRetryTest()"');
				await Records.put('row', { id: 'row', tag: 'original', body: 'original' });
				await commitThroughRetry(
					Records,
					'row',
					() => Records.patch('row', { tag: 'written' }),
					() => {
						assert.ok(placements > 0);
						globalThis.placeForRetryTest = () => {
							throw new Error('a retry must not place the record again');
						};
					}
				);
				globalThis.placeForRetryTest = () => LOCAL;
				assert.deepEqual(
					{ ...Records.primaryStore.getEntry('row').value },
					{ id: 'row', tag: 'written', body: 'concurrent' }
				);
			} finally {
				delete globalThis.placeForRetryTest;
				env.setProperty('replication_experimentalAttributeSlots', false);
			}
		});

		it('a patch that loaded a deleted record is complete over the empty stub a relocate left meanwhile', async () => {
			const Records = await declareTable('PatchOverRelocatedDelete', 60);
			const id = idInSlot(REMOTE);
			await Records.put(id, { id, tag: 'original', body: 'original' });
			await Records.delete(id);
			await transaction({ timestamp: Date.now() + 60_000 }, async () => {
				await Records.patch(id, { tag: 'written', body: 'written' });
				const other = {};
				await contextStorage.exit(() =>
					transaction(other, async () => {
						(await Records.getResource(id, other))._writeRelocate(id, {});
					})
				);
				const stub = Records.primaryStore.getEntry(id);
				assert.equal(stub.value, null);
				assert.ok(stub.metadataFlags & INVALIDATED);
			});
			const row = Records.primaryStore.getEntry(id);
			assert.deepEqual({ ...row.value }, { id, tag: 'written', body: 'written' });
			assert.ok(row.metadataFlags & REPLICA);
			assert.equal(row.metadataFlags & INVALIDATED, 0);
		});
	}
);
