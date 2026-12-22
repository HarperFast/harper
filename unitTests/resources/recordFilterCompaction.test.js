require('../testUtils');
const assert = require('node:assert');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { RocksDatabase } = require('@harperfast/rocksdb-js');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const auditStore = require('#src/resources/auditStore');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { recordFilterState, tablesAreSettled } = require('#src/resources/recordFilter');
const { waitFor } = require('../waitFor');

// rocksdb-js throws on an option of `compactionFilter` it does not know once it takes the option at all
function compactionFilterHonoured() {
	const directory = mkdtempSync(join(tmpdir(), 'compaction-filter-probe-'));
	try {
		RocksDatabase.open(directory, { compactionFilter: { notAnOption: true } }).close();
		return false;
	} catch {
		return true;
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

describe('what a RocksDB compaction removes from a table', function () {
	if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') return;
	const DATABASE = 'recordFilterCompaction';
	const MINUTE = 60_000;
	const stored = (Table, id) => Table.primaryStore.getBinarySync(id) !== undefined;
	async function compact(Table) {
		await Table.primaryStore.flush();
		await Table.primaryStore.compact();
	}
	// A minute of eviction, with the rule on and no further cleanup scan to remove rows first.
	async function expiring(name, attributes) {
		const Table = table({ table: name, database: DATABASE, attributes });
		if (!attributes.some((attribute) => attribute.indexed)) {
			Table.setTTLExpiration({ expiration: 3600, eviction: 60, scanInterval: 0.02 });
			await waitFor(() => recordFilterState(Table.primaryStore.recordFilter).expiration?.graceMs === MINUTE);
		}
		Table.setTTLExpiration({ expiration: 3600, eviction: 60, scanInterval: 3600 });
		const now = Date.now();
		await Table.put({ id: 'past-eviction', tag: 'a' }, { expiresAt: now - 2 * MINUTE });
		await Table.put({ id: 'expired', tag: 'a' }, { expiresAt: now - 1000 });
		await Table.put({ id: 'live', tag: 'a' }, { expiresAt: now + 60 * MINUTE });
		return Table;
	}

	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
		tablesAreSettled();
		const Probe = table({ table: 'Probe', database: DATABASE, attributes: [{ name: 'id', isPrimaryKey: true }] });
		// needs harper.node built, and a rocksdb-js that takes the option (2.17.0 ignores it)
		if (!Probe.primaryStore.recordFilter || !compactionFilterHonoured()) this.skip();
	});

	it('removes a record past its expiry and eviction time, and nothing sooner', async () => {
		const Table = await expiring('Expiring', [{ name: 'id', isPrimaryKey: true }, { name: 'tag' }]);
		assert.ok(Table.primaryStore.getEntry('past-eviction'), 'read into the record cache');
		await compact(Table);
		assert.strictEqual(stored(Table, 'past-eviction'), false);
		assert.strictEqual(Table.primaryStore.getEntry('past-eviction'), undefined, 'not served from the record cache');
		assert.strictEqual(stored(Table, 'expired'), true);
		assert.strictEqual(stored(Table, 'live'), true);

		await Table.put({ id: 'past-eviction', tag: 'b' }, { expiresAt: Date.now() + 60 * MINUTE });
		await compact(Table);
		assert.strictEqual(Table.primaryStore.getEntry('past-eviction').value.tag, 'b');
	});

	it('keeps every record of a table with an index', async () => {
		const Table = await expiring('ExpiringIndexed', [
			{ name: 'id', isPrimaryKey: true },
			{ name: 'tag', indexed: true },
		]);
		await compact(Table);
		for (const id of ['past-eviction', 'expired', 'live']) assert.strictEqual(stored(Table, id), true, id);
		assert.strictEqual(Table.indices.tag.getValuesCount('a'), 3);
	});

	it('keeps every record and index entry of a table that got its index before the compaction', async () => {
		let Table = await expiring('ExpiringThenIndexed', [{ name: 'id', isPrimaryKey: true }, { name: 'tag' }]);
		Table = table({
			table: 'ExpiringThenIndexed',
			database: DATABASE,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'tag', indexed: true },
			],
		});
		await Table.indexingOperation;
		await compact(Table);
		for (const id of ['past-eviction', 'expired', 'live']) assert.strictEqual(stored(Table, id), true, id);
		assert.strictEqual(Table.indices.tag.getValuesCount('a'), 3);
	});

	it('keeps a deleted record until audit retention has passed', async () => {
		const Table = table({
			table: 'Deleted',
			database: DATABASE,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'tag' }],
		});
		await Table.put({ id: 'deleted', tag: 'a' });
		await Table.put({ id: 'kept', tag: 'a' });
		await Table.delete('deleted');
		assert.strictEqual(Table.primaryStore.getEntry('deleted').value, null);
		await compact(Table);
		assert.strictEqual(stored(Table, 'deleted'), true);

		const retention = auditStore.auditRetention;
		auditStore.setAuditRetention(1);
		try {
			// any definition change sets the rules again
			Table.setTTLExpiration({ expiration: 3600, scanInterval: 3600 });
			assert.deepStrictEqual(recordFilterState(Table.primaryStore.recordFilter).tombstone, { retentionMs: 1 });
			await new Promise((resolve) => setTimeout(resolve, 20));
			await compact(Table);
			assert.strictEqual(stored(Table, 'deleted'), false);
			assert.strictEqual(stored(Table, 'kept'), true);
		} finally {
			auditStore.setAuditRetention(retention);
			Table.setTTLExpiration({ expiration: 3600, scanInterval: 3600 });
		}
	});
});
