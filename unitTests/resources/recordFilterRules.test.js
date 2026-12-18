require('../testUtils');
const assert = require('node:assert');
const { setTimeout: delay } = require('timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { table, openRocksDatabase } = require('#src/resources/databases');
const { Resource } = require('#src/resources/Resource');
const { registerDerivedIndexTables } = require('#src/resources/derivedIndexRegistry');
const { auditRetention } = require('#src/resources/auditStore');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const {
	recordFilterState,
	setRecordFilterRules,
	tablesAreSettled,
	primaryStoreRecordFilter,
} = require('#src/resources/recordFilter');
const { Worker } = require('node:worker_threads');
const { once } = require('node:events');
const { symlinkSync, unlinkSync } = require('node:fs');
const { removableAfter, recordFilterAddress } = require('#src/native/lib/compaction');
const { waitFor } = require('../waitFor');

// What each table tells RocksDB compactions they may remove, read back from the filter its primary store
// was opened with, and asked of that filter for the bytes Harper stored. Whether rocksdb-js then removes
// the value is its side of the contract (native/src/compaction/rocksdb_js_record_filter.h).
describe('record filter rules of a table (RocksDB)', () => {
	if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') return;
	const DATABASE = 'recordFilterRules';
	const attributes = () => [{ name: 'id', isPrimaryKey: true }, { name: 'tag' }];
	const stateOf = (Table) => recordFilterState(Table.primaryStore.recordFilter);
	// seconds: the cleanup scan is what turns the expiration rule on, with the eviction time it evicts by
	const SCAN = 0.02;
	const expirationRule = (Table, graceMs) => waitFor(() => stateOf(Table).expiration?.graceMs === graceMs);
	const deadlineOf = (Table, id) => {
		const store = Table.primaryStore;
		return removableAfter(store.recordFilter, Buffer.from(String(id)), store.getBinarySync(id));
	};

	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
		tablesAreSettled();
		const Probe = table({ table: 'Probe', database: DATABASE, attributes: attributes() });
		// a checkout that has not run `npm run build:native` has no filter, and compactions remove nothing
		if (!Probe.primaryStore.recordFilter) this.skip();
	});

	it('removes expired records after the eviction time and deleted ones after audit retention', async () => {
		const Plain = table({ table: 'Plain', database: DATABASE, attributes: attributes() });
		assert.deepStrictEqual(stateOf(Plain), {
			expirationStopped: false,
			lowestGraceMs: Infinity,
			tombstone: { retentionMs: auditRetention },
		});
		Plain.setTTLExpiration({ expiration: 60, eviction: 30, scanInterval: SCAN });
		await expirationRule(Plain, 30_000);

		await Plain.put({ id: 'expiring', tag: 'a' });
		const expiring = Plain.primaryStore.getEntry('expiring');
		assert.ok(expiring.expiresAt > Date.now());
		assert.strictEqual(deadlineOf(Plain, 'expiring'), expiring.expiresAt + 30_000);

		Plain.setTTLExpiration({ expiration: 60, eviction: 90, scanInterval: SCAN });
		await expirationRule(Plain, 90_000);
		assert.strictEqual(deadlineOf(Plain, 'expiring'), expiring.expiresAt + 90_000);
		// a shorter eviction time applies from the next start
		Plain.setTTLExpiration({ expiration: 60, eviction: 10, scanInterval: SCAN });
		await delay(100);
		assert.strictEqual(deadlineOf(Plain, 'expiring'), expiring.expiresAt + 90_000);
		assert.strictEqual(stateOf(Plain).lowestGraceMs, 30_000);

		await Plain.delete('expiring');
		const deleted = Plain.primaryStore.getEntry('expiring');
		assert.strictEqual(deleted.value, null);
		assert.strictEqual(deadlineOf(Plain, 'expiring'), deleted.version + auditRetention);
	});

	it('uses the same filter for every open of a store, and another for each store', async () => {
		const First = table({ table: 'Identity', database: DATABASE, attributes: attributes() });
		const Again = table({ table: 'Identity', database: DATABASE, attributes: attributes() });
		const Other = table({ table: 'IdentityOther', database: DATABASE, attributes: attributes() });
		assert.strictEqual(Again.primaryStore.recordFilter, First.primaryStore.recordFilter);
		Other.setTTLExpiration({ expiration: 60, eviction: 5, scanInterval: SCAN });
		await expirationRule(Other, 5000);
		assert.strictEqual(stateOf(First).expiration, undefined);
	});

	it('drops the expiration rule when the database is opened again, until the next cleanup scan', async () => {
		const Reopened = table({ table: 'Reopened', database: DATABASE, attributes: attributes() });
		Reopened.setTTLExpiration({ expiration: 60, eviction: 30, scanInterval: SCAN });
		await expirationRule(Reopened, 30_000);
		openRocksDatabase(Reopened.primaryStore.rootStore.path, {}).close();
		assert.strictEqual(stateOf(Reopened).expiration, undefined);
		assert.deepStrictEqual(stateOf(Reopened).tombstone, { retentionMs: auditRetention });
		await expirationRule(Reopened, 30_000);
	});

	it('drops the expiration rule for a thread that opens the database before any primary store', async () => {
		const Opened = table({ table: 'OpenedFirst', database: DATABASE, attributes: attributes() });
		// no table opens this store, so no cleanup scan sets the rule again
		const filter = primaryStoreRecordFilter(Opened.primaryStore.rootStore.path, 'NoTable/');
		setRecordFilterRules(filter, { expiration: { graceMs: 5000 } });
		assert.deepStrictEqual(recordFilterState(filter).expiration, { graceMs: 5000 });
		const worker = new Worker(__dirname + '/fixtures/recordFilterFreshThread.cjs', {
			workerData: { path: Opened.primaryStore.rootStore.path, store: 'NoTable/', noServerStart: true },
		});
		const [exitCode] = await once(worker, 'exit');
		assert.strictEqual(exitCode, 0);
		assert.strictEqual(recordFilterState(filter).expiration, undefined);
	});

	it('leaves expired records of an indexed table to the cleanup scan', async () => {
		const Indexed = table({
			table: 'Indexed',
			database: DATABASE,
			attributes: [...attributes(), { name: 'group', indexed: true }],
		});
		assert.deepStrictEqual(stateOf(Indexed), {
			expirationStopped: true,
			lowestGraceMs: Infinity,
			tombstone: { retentionMs: auditRetention },
		});
		Indexed.setTTLExpiration({ expiration: 60, eviction: 30, scanInterval: SCAN });
		await delay(100);
		assert.strictEqual(stateOf(Indexed).expiration, undefined);
		await Indexed.put({ id: 'expiring', group: 'g' });
		assert.strictEqual(deadlineOf(Indexed, 'expiring'), Infinity);
		await Indexed.delete('expiring');
		assert.ok(Number.isFinite(deadlineOf(Indexed, 'expiring')));
	});

	it('gives a database reached through a symbolic link the filters of its real path', () => {
		const Linked = table({ table: 'Linked', database: DATABASE, attributes: attributes() });
		const real = Linked.primaryStore.rootStore.path;
		const link = `${real}-link`;
		symlinkSync(real, link);
		try {
			const name = Linked.primaryStore.name ?? 'Linked/';
			assert.strictEqual(
				recordFilterAddress(primaryStoreRecordFilter(link, name)),
				recordFilterAddress(primaryStoreRecordFilter(real, name))
			);
		} finally {
			unlinkSync(link);
		}
	});

	it('leaves the expiration rule off until the cleanup scan runs', () => {
		const Fresh = table({ table: 'Fresh', database: DATABASE, attributes: attributes(), expiration: 60, eviction: 30 });
		assert.deepStrictEqual(stateOf(Fresh), {
			expirationStopped: false,
			lowestGraceMs: Infinity,
			tombstone: { retentionMs: auditRetention },
		});
	});

	it('stops removing expired records once the table has a source', async () => {
		const Cache = table({ table: 'Cache', database: DATABASE, attributes: attributes() });
		Cache.setTTLExpiration({ expiration: 60, scanInterval: SCAN });
		await expirationRule(Cache, 0);
		Cache.sourcedFrom(
			class extends Resource {
				get() {
					return { id: this.getId() };
				}
			},
			{ expiration: 60, eviction: 30 }
		);
		const state = stateOf(Cache);
		assert.strictEqual(state.expirationStopped, true);
		assert.strictEqual(state.expiration, undefined);
		assert.deepStrictEqual(state.tombstone, { retentionMs: auditRetention });
	});

	it('stops removing expired records once a derived index registers for the table', async () => {
		const Derived = table({ table: 'Derived', database: DATABASE, attributes: attributes(), audit: true });
		Derived.setTTLExpiration({ expiration: 60, scanInterval: SCAN });
		await expirationRule(Derived, 0);
		const release = registerDerivedIndexTables(Derived.auditStore, [Derived.tableId]);
		try {
			assert.strictEqual(stateOf(Derived).expirationStopped, true);
		} finally {
			release();
		}
		Derived.setTTLExpiration({ expiration: 60, eviction: 30, scanInterval: SCAN });
		await delay(100);
		assert.strictEqual(stateOf(Derived).expiration, undefined);
	});

	describe('adding an index to an open table', () => {
		// rewrites of a row's own bytes, which is what puts it above a delete a running compaction leaves
		function countRewrites(store) {
			const rewritten = [];
			const putSync = store.putSync;
			store.putSync = function (key, value, options) {
				if (value?.['\x10binary-data\x02']) rewritten.push(key);
				return putSync.call(this, key, value, options);
			};
			return {
				rewritten,
				restore: () => delete store.putSync,
			};
		}

		// The cleanup scan keeps expired rows for an hour here, so the rows are still there to index. Whether
		// a compaction may already have been told to remove them depends on the eviction the table had first.
		async function addIndex(name, firstEviction) {
			const eviction = 3600;
			let Table = table({ table: name, database: DATABASE, attributes: attributes() });
			Table.setTTLExpiration({ expiration: 0.02, eviction: firstEviction, scanInterval: SCAN });
			await expirationRule(Table, firstEviction * 1000);
			Table.setTTLExpiration({ expiration: 0.02, eviction, scanInterval: SCAN });
			await expirationRule(Table, eviction * 1000);
			await Table.put({ id: 'expired-1', tag: 'x' });
			await Table.put({ id: 'expired-2', tag: 'y' });
			await delay(40);
			await Table.put({ id: 'live', tag: 'x' }, { expiresAt: Date.now() + 3_600_000 });
			const before = new Map(['expired-1', 'expired-2', 'live'].map((id) => [id, Table.primaryStore.getEntry(id)]));
			assert.ok(before.get('expired-1').expiresAt < Date.now());
			const counter = countRewrites(Table.primaryStore);
			try {
				Table = table({
					table: name,
					database: DATABASE,
					attributes: [
						{ name: 'id', isPrimaryKey: true },
						{ name: 'tag', indexed: true },
					],
					expiration: 0.02,
					eviction,
				});
				assert.strictEqual(stateOf(Table).expirationStopped, true, 'stopped before the backfill reads a row');
				await Table.indexingOperation;
			} finally {
				counter.restore();
			}
			return { Table, before, rewritten: counter.rewritten };
		}

		it('writes again each row a compaction that is already running may remove, and indexes it', async () => {
			const { Table, before, rewritten } = await addIndex('AddIndex', 3600);
			// an hour of eviction from the start, so no compaction was ever told these rows may go
			assert.deepStrictEqual(rewritten, []);
			assert.strictEqual(Table.indices.tag.getValuesCount('x'), 2);

			const { Table: Doomed, before: doomedBefore, rewritten: doomedRewritten } = await addIndex('AddIndexDoomed', 0);
			assert.strictEqual(stateOf(Doomed).lowestGraceMs, 0);
			assert.deepStrictEqual(doomedRewritten.sort(), ['expired-1', 'expired-2']);
			for (const id of ['expired-1', 'expired-2']) {
				const entry = Doomed.primaryStore.getEntry(id);
				assert.strictEqual(entry.version, doomedBefore.get(id).version);
				assert.strictEqual(entry.expiresAt, doomedBefore.get(id).expiresAt);
				assert.strictEqual(entry.value.tag, doomedBefore.get(id).value.tag);
			}
			assert.ok(!doomedRewritten.includes('live'));
			assert.strictEqual(Doomed.indices.tag.getValuesCount('x'), 2);
			assert.strictEqual(Doomed.indices.tag.getValuesCount('y'), 1);
			assert.strictEqual(before.size, 3);
			assert.strictEqual(Table.primaryStore.getEntry('live').version, before.get('live').version);
		});
	});
});
