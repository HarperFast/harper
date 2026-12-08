require('../testUtils');
const assert = require('assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { makeTable: makeTableResource } = require('#src/resources/Table');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');

// A schema @expiresAt attribute must be authoritative over the table-level expiration default, in both
// directions. Previously the field only armed a separate index-pruning sweep (which can only remove
// already-past records) and was never fed into the stored expiry metadata that governs read-hiding and
// the cleanup sweep, so a far-future field value could not extend past the table default. These tests
// assert the field value is stamped into the stored expiry metadata.
describe('@expiresAt attribute is authoritative over the table default', () => {
	if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') return;

	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
	});

	const makeTable = (name, expirationSeconds) =>
		table({
			table: name,
			database: 'test',
			...(expirationSeconds == null ? {} : { expiration: expirationSeconds }),
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'expiresAt', expiresAt: true, indexed: true },
			],
		});

	const storedExpiresAt = async (Table, id) => {
		await Table.primaryStore.committed;
		return Table.primaryStore.getEntry(id)?.expiresAt;
	};

	it('extends: a far-future field overrides a short table default', async function () {
		const Table = makeTable('ExpiresAtExtend', 3);
		const fieldExpiresAt = Date.now() + 3_600_000; // 1h, far past the 3s table default
		await Table.put(1, { id: 1, expiresAt: fieldExpiresAt });
		assert.strictEqual(await storedExpiresAt(Table, 1), fieldExpiresAt);
	});

	it('shortens: a near-future field overrides a long table default', async function () {
		const Table = makeTable('ExpiresAtShorten', 3600);
		const fieldExpiresAt = Date.now() + 1_000; // 1s, well before the 1h table default
		await Table.put(1, { id: 1, expiresAt: fieldExpiresAt });
		assert.strictEqual(await storedExpiresAt(Table, 1), fieldExpiresAt);
	});

	it('falls back to the table default when the record has no field value', async function () {
		const Table = makeTable('ExpiresAtFallback', 100);
		const before = Date.now();
		await Table.put(1, { id: 1 });
		const stored = await storedExpiresAt(Table, 1);
		// table default is 100s; stored expiry should be ~now + 100s, not the field (absent)
		assert(stored >= before + 100_000 && stored <= Date.now() + 100_000, `unexpected stored expiresAt ${stored}`);
	});

	it('lets an explicit options.expiresAt override the field', async function () {
		const Table = makeTable('ExpiresAtOptionsOverride', 3);
		const optionExpiresAt = Date.now() + 60_000;
		await Table.put(1, { id: 1, expiresAt: Date.now() + 3_600_000 }, { expiresAt: optionExpiresAt });
		assert.strictEqual(await storedExpiresAt(Table, 1), optionExpiresAt);
	});

	it('keeps the field value across a patch that does not touch it', async function () {
		const Table = makeTable('ExpiresAtPatch', 3);
		const fieldExpiresAt = Date.now() + 3_600_000;
		await Table.put(1, { id: 1, expiresAt: fieldExpiresAt, name: 'first' });
		await Table.patch(1, { name: 'second' });
		assert.strictEqual(await storedExpiresAt(Table, 1), fieldExpiresAt);
	});

	it('ignores a negative field value and uses the table default (avoids the -1 sentinel collision)', async function () {
		const Table = makeTable('ExpiresAtNegative', 100);
		const before = Date.now();
		await Table.put(1, { id: 1, expiresAt: -1 });
		const stored = await storedExpiresAt(Table, 1);
		assert(stored >= before + 100_000 && stored <= Date.now() + 100_000, `unexpected stored expiresAt ${stored}`);
	});

	it('accepts a Date field value', async function () {
		const Table = makeTable('ExpiresAtDate', 3);
		const fieldExpiresAt = Date.now() + 3_600_000;
		await Table.put(1, { id: 1, expiresAt: new Date(fieldExpiresAt) });
		assert.strictEqual(await storedExpiresAt(Table, 1), fieldExpiresAt);
	});

	it('accepts an ISO-string field value', async function () {
		const Table = makeTable('ExpiresAtIso', 3);
		const fieldExpiresAt = Date.now() + 3_600_000;
		await Table.put(1, { id: 1, expiresAt: new Date(fieldExpiresAt).toISOString() });
		assert.strictEqual(await storedExpiresAt(Table, 1), fieldExpiresAt);
	});

	it('ignores non-timestamp field values (boolean / empty string) and uses the table default', async function () {
		const Bool = makeTable('ExpiresAtBool', 100);
		const Empty = makeTable('ExpiresAtEmpty', 100);
		const before = Date.now();
		await Bool.put(1, { id: 1, expiresAt: true });
		await Empty.put(1, { id: 1, expiresAt: '' });
		for (const T of [Bool, Empty]) {
			const stored = await storedExpiresAt(T, 1);
			assert(stored >= before + 100_000 && stored <= Date.now() + 100_000, `unexpected stored expiresAt ${stored}`);
		}
	});

	// End-to-end: stamping the field into the expiry metadata makes read-hiding enforce it on a
	// field-only table with no table default — the record is no longer served past its field time.
	// This also covers the RocksDB correctness half of #1481 (the field sweep is LMDB-only, so
	// pre-fix such records stayed live + readable indefinitely on the default engine).
	it('read-hides a field-only record whose @expiresAt has already passed', async function () {
		const Table = makeTable('ExpiresAtReadHide'); // no table-level expiration
		await Table.put(1, { id: 1, expiresAt: Date.now() - 1_000 });
		await Table.primaryStore.committed;
		assert.strictEqual(await Table.get(1), null);
	});

	it('refreshes @expiresAt behavior when a live table is redeclared', async function () {
		const Table = table({
			table: 'ExpiresAtRedeclared',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const Redeclared = table({
			table: 'ExpiresAtRedeclared',
			database: 'test',
			isolatedApplicationOwner: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'expiresAt', expiresAt: true, indexed: true },
			],
		});
		assert.strictEqual(Redeclared, Table);
		const expiresAt = Date.now() - 1_000;
		await Redeclared.put(1, { id: 1, expiresAt });
		assert.strictEqual(await storedExpiresAt(Redeclared, 1), expiresAt);
		assert.strictEqual(await Redeclared.get(1), null);
	});

	// When an isolated application redeclares a table it only hydrated from the catalog, with just an
	// @expiresAt attribute, the declaration preserves the loaded configuration -- so the loaded eviction
	// has to keep the scan armed, and without it those records are never physically evicted.
	it('arms a preserved eviction cleanup on an ownership-only redeclaration', () => {
		const Declared = table({
			table: 'EvictionOnlyDeclared',
			database: 'test',
			eviction: 40,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		assert.strictEqual(Declared.evictionMS, 40_000);
		// the same table as a worker that only hydrated it sees it: eviction from the persisted
		// metadata, and no setTTLExpiration call of its own
		const hydrated = (evictionMS) =>
			makeTableResource({
				primaryStore: Declared.primaryStore,
				auditStore: Declared.auditStore,
				audit: false,
				evictionMS,
				tableName: `EvictionOnlyHydrated-${evictionMS}`,
				tableId: Declared.primaryStore.tableId,
				primaryKey: 'id',
				databasePath: 'test',
				databaseName: 'test',
				indices: {},
				attributes: [{ name: 'id', isPrimaryKey: true }],
				dbisDB: Declared.dbisDB,
			});
		const cleanupTimersArmedBy = (Table) => {
			const originalSetTimeout = global.setTimeout;
			let timers = 0;
			global.setTimeout = (callback, delay, ...args) => {
				timers++;
				return originalSetTimeout(callback, delay, ...args);
			};
			try {
				Table.setTTLExpiration({ fromSchema: true, isolatedApplicationOwner: true });
			} finally {
				global.setTimeout = originalSetTimeout;
			}
			return timers;
		};
		assert.strictEqual(cleanupTimersArmedBy(hydrated(40_000)), 1, 'the preserved eviction arms the cleanup scan');
		assert.strictEqual(cleanupTimersArmedBy(hydrated(0)), 0, 'with nothing loaded to clean up, none is armed');
	});

	it('keeps a loaded TTL when an ownership-only redeclaration adds the attribute', async () => {
		table({
			table: 'ExpiresAtAddedAfterTtl',
			database: 'test',
			expiration: 60,
			isolatedApplicationOwner: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const AddedAfterTtl = table({
			table: 'ExpiresAtAddedAfterTtl',
			database: 'test',
			isolatedApplicationOwner: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'expiresAt', expiresAt: true },
			],
		});
		assert.strictEqual(AddedAfterTtl.expirationMS, 60_000);
		const beforeDefaultExpiry = Date.now();
		await AddedAfterTtl.put(1, { id: 1 });
		const storedDefaultExpiry = await storedExpiresAt(AddedAfterTtl, 1);
		assert(
			storedDefaultExpiry >= beforeDefaultExpiry + 60_000 && storedDefaultExpiry <= Date.now() + 60_000,
			`unexpected retained default expiry ${storedDefaultExpiry}`
		);
	});
});

// A record's expiry is its entry header's; only a row from before 5.2 with none there is judged by its field.
describe(`@expiresAt rows expire by their entry header (${process.env.HARPER_STORAGE_ENGINE ?? 'rocksdb'})`, () => {
	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
	});

	const searchIds = async (Table, query = {}) => {
		const ids = [];
		for await (const row of Table.search({ conditions: [{ attribute: 'kind', value: 'a' }], ...query }))
			ids.push(row.id);
		return ids.sort();
	};

	it('indexes the field only when it is declared @indexed', () => {
		const Plain = table({
			table: 'ExpiresAtUnindexed',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'expiresAt', expiresAt: true },
			],
		});
		const Indexed = table({
			table: 'ExpiresAtIndexed',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'expiresAt', expiresAt: true, indexed: true },
			],
		});
		assert.strictEqual(Plain.indices.expiresAt, undefined);
		assert.ok(Indexed.indices.expiresAt);
	});

	it('keeps an expired row in search, also in a covered select, until the cleanup scan removes it; get hides it', async () => {
		const attributes = [
			{ name: 'id', isPrimaryKey: true },
			{ name: 'expiresAt', expiresAt: true },
			{ name: 'kind', indexed: true },
		];
		const Table = table({ table: 'ExpiresAtSearchGrace', database: 'test', attributes });
		await Table.put('expired', { id: 'expired', expiresAt: Date.now() - 1_000, kind: 'a' });
		await Table.put('got', { id: 'got', expiresAt: Date.now() - 1_000 });
		await Table.put('live', { id: 'live', expiresAt: Date.now() + 3_600_000, kind: 'a' });
		await Table.primaryStore.committed;
		assert.deepStrictEqual(await searchIds(Table), ['expired', 'live']);
		assert.deepStrictEqual(await searchIds(Table, { select: ['id'] }), ['expired', 'live']);
		assert.ok(Table.primaryStore.getEntry('got').value, 'precondition: the expired row is still stored');
		assert.strictEqual(await Table.get('got'), null);

		table({ table: 'ExpiresAtSearchGrace', database: 'test', attributes, scanInterval: 0.02 });
		await waitFor(() => Table.primaryStore.getEntry('expired') === undefined, {
			timeout: 10_000,
			message: 'the scan never removed the expired row',
		});
		assert.deepStrictEqual(await searchIds(Table), ['live']);
		assert.deepStrictEqual(await searchIds(Table, { select: ['id'] }), ['live']);
	});

	it('gives a row with no header expiry its field expiry at the next cleanup scan, or removes it if past', async () => {
		const attributes = [
			{ name: 'id', isPrimaryKey: true },
			{ name: 'expiresAt', expiresAt: true },
			{ name: 'kind', indexed: true },
		];
		const Legacy = table({ table: 'ExpiresAtHeaderless', database: 'test', attributes });
		const pastField = Date.now() - 60_000;
		const futureField = Date.now() + 3_600_000;
		// a header with no expiry and a field that holds one, as 5.1 wrote every @expiresAt row
		const headerless = { expiresAt: -1 };
		await Legacy.put('past', { id: 'past', expiresAt: pastField, kind: 'a' }, headerless);
		await Legacy.put('future', { id: 'future', expiresAt: futureField, kind: 'a' }, headerless);
		await Legacy.put('none', { id: 'none', kind: 'a' }, headerless);
		// more than one stamp batch
		for (let i = 0; i < 300; i++)
			await Legacy.put(`bulk-${i}`, { id: `bulk-${i}`, expiresAt: futureField }, headerless);
		await Legacy.primaryStore.committed;
		for (const id of ['past', 'future', 'none'])
			assert.strictEqual(Legacy.primaryStore.getEntry(id).expiresAt, undefined, 'precondition: no header expiry');
		// until the scan reaches it, a row is judged by its header alone
		assert.deepStrictEqual(await searchIds(Legacy), ['future', 'none', 'past']);

		table({ table: 'ExpiresAtHeaderless', database: 'test', attributes, scanInterval: 0.02 });
		await waitFor(() => Legacy.primaryStore.getEntry('past') === undefined, {
			timeout: 10_000,
			message: 'the scan never removed the row past its field',
		});
		await waitFor(() => Legacy.primaryStore.getEntry('bulk-299').expiresAt === futureField, {
			timeout: 10_000,
			message: 'the scan never stamped every row',
		});
		for (let i = 0; i < 300; i++) assert.strictEqual(Legacy.primaryStore.getEntry(`bulk-${i}`).expiresAt, futureField);
		assert.strictEqual(Legacy.primaryStore.getEntry('future').expiresAt, futureField);
		assert.deepStrictEqual(Legacy.primaryStore.getEntry('future').value.kind, 'a');
		assert.strictEqual(Legacy.primaryStore.getEntry('none').expiresAt, undefined);
		assert.deepStrictEqual(await searchIds(Legacy), ['future', 'none']);
	});
});
