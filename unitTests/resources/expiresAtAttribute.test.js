require('../testUtils');
const assert = require('assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { makeTable: makeTableResource } = require('#src/resources/Table');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { databases, catalogExpiryBackfilledBefore, recordExpiryBackfill } = require('#src/resources/databases');
const { waitFor } = require('../waitFor');
const { VERSION_REUSED } = require('#src/resources/RecordEncoder');
const { setTimeout: sleep } = require('node:timers/promises');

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

	it('hides an expired row from search at once, also from a covered select; includeExpired still finds it', async () => {
		const Table = table({
			table: 'ExpiresAtSearchHidden',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'expiresAt', expiresAt: true },
				{ name: 'kind', indexed: true },
			],
		});
		await Table.put('expired', { id: 'expired', expiresAt: Date.now() - 1_000, kind: 'a' });
		await Table.put('live', { id: 'live', expiresAt: Date.now() + 3_600_000, kind: 'a' });
		await Table.primaryStore.committed;
		assert.deepStrictEqual(await searchIds(Table), ['live']);
		assert.deepStrictEqual(await searchIds(Table, { select: ['id'] }), ['live']);
		assert.deepStrictEqual(await searchIds(Table, { includeExpired: true }), ['expired', 'live']);
		assert.strictEqual(await Table.get('expired'), null);
	});

	describe('a row written before 5.2', () => {
		const infoIds = [];
		async function recordDataVersion(version) {
			const infoId = 1_000_000_000 + infoIds.length;
			infoIds.push(infoId);
			await hdbInfo().put(infoId, {
				info_id: infoId,
				data_version_num: version,
				hdb_version_num: version,
			});
		}
		// a unit run has no install, so no version history unless the test writes one
		const hdbInfo = () =>
			databases.system?.hdb_info ??
			table({
				database: 'system',
				table: 'hdb_info',
				attributes: [
					{ name: 'info_id', isPrimaryKey: true },
					{ name: 'data_version_num' },
					{ name: 'hdb_version_num' },
					{ name: '__createdtime__', assignCreatedTime: true },
				],
			});
		after(async () => {
			for (const infoId of infoIds) await hdbInfo().delete(infoId);
		});
		const attributes = (expiresAt) => [
			{ name: 'id', isPrimaryKey: true },
			{ name: 'expiresAt', expiresAt },
			{ name: 'kind', indexed: true },
		];
		// as 5.1 left it: the catalog declares the field @expiresAt and its rows keep their expiry in the field alone
		function declareInCatalog(Table) {
			const key = `${Table.tableName}/expiresAt`;
			Table.dbisDB.putSync(key, { ...Table.dbisDB.getSync(key), expiresAt: true });
		}

		it('keeps its field expiry, before and after the backfill; a later explicit no-expiry write is left alone', async () => {
			const Legacy = table({ table: 'ExpiresAtLegacy', database: 'test', attributes: attributes(false) });
			const pastField = Date.now() - 60_000;
			const futureField = Date.now() + 3_600_000;
			// written while the field was not copied into the header, as 5.1 wrote every @expiresAt row
			await Legacy.put('past', { id: 'past', expiresAt: pastField, kind: 'a' });
			await Legacy.put('past-searched', { id: 'past-searched', expiresAt: pastField, kind: 'a' });
			await Legacy.put('future', { id: 'future', expiresAt: futureField, kind: 'a' });
			await Legacy.put('none', { id: 'none', kind: 'a' });
			// past a stamp batch and a yield of the pass
			for (let i = 0; i < 300; i++) await Legacy.put(`bulk-${i}`, { id: `bulk-${i}`, expiresAt: futureField });
			await Legacy.primaryStore.committed;
			for (const id of ['past', 'past-searched', 'future', 'none'])
				assert.strictEqual(Legacy.primaryStore.getEntry(id).expiresAt, undefined, 'precondition: no header expiry');
			await sleep(5);
			await recordDataVersion('5.1.22');
			// a 5.2.0 prerelease does not count as copying the field
			await recordDataVersion('5.2.0-beta.1');
			await recordDataVersion('5.2.0');
			await sleep(5);
			// written while the node ran a build that copies the field, then downgraded and upgraded again: it may be an
			// explicit no-expiry write, so it is never converted
			await Legacy.put('after-first-copy', { id: 'after-first-copy', expiresAt: pastField, kind: 'a' });
			await recordDataVersion('5.1.22');
			await recordDataVersion('5.5.0');
			await sleep(5);
			declareInCatalog(Legacy);

			// a thread that does not own the cleanup never backfills: until the owner has, the field alone hides the row
			setMainIsWorker(false);
			try {
				const Declared = table({ table: 'ExpiresAtLegacy', database: 'test', attributes: attributes(true) });
				assert.strictEqual(Declared, Legacy);
				await Legacy.put('explicit', { id: 'explicit', expiresAt: pastField, kind: 'a' }, { expiresAt: -1 });
				await Legacy.primaryStore.committed;
				assert.deepStrictEqual(await searchIds(Legacy), ['after-first-copy', 'explicit', 'future', 'none']);
				assert.strictEqual(Legacy.primaryStore.getEntry('past-searched').expiresAt, undefined, 'not stamped yet');
				assert.strictEqual(await Legacy.get('past'), null);
				assert.ok(await Legacy.get('explicit'));
			} finally {
				setMainIsWorker(true);
			}

			Legacy._armCleanupScan();
			await waitFor(() => catalogExpiryBackfilledBefore(Legacy, 'expiresAt') !== undefined, 10_000);
			for (let i = 0; i < 300; i++)
				assert.strictEqual(Legacy.primaryStore.getEntry(`bulk-${i}`).expiresAt, futureField);
			assert.strictEqual(
				Legacy.primaryStore.getEntry('past-searched'),
				undefined,
				'a row already past its field is removed'
			);
			assert.strictEqual(Legacy.primaryStore.getEntry('future').expiresAt, futureField);
			// the value is unchanged, so its version still identifies it (full-text admission rejects a reused one)
			assert.ok(!(Legacy.primaryStore.getEntry('future').metadataFlags & VERSION_REUSED));
			assert.strictEqual(Legacy.primaryStore.getEntry('none').expiresAt, undefined);
			assert.strictEqual(Legacy.primaryStore.getEntry('explicit').expiresAt, undefined);
			assert.strictEqual(Legacy.primaryStore.getEntry('after-first-copy').expiresAt, undefined);
			assert.ok(await Legacy.get('explicit'));
			assert.deepStrictEqual(await searchIds(Legacy), ['after-first-copy', 'explicit', 'future', 'none']);
		});

		it("dates rows by the marker of the node that converted a restored database, not this node's history", async () => {
			for (const infoId of infoIds.splice(0)) await hdbInfo().delete(infoId);
			const Restored = table({ table: 'ExpiresAtRestored', database: 'test', attributes: attributes(false) });
			const converted = Date.now();
			await sleep(5);
			// explicit no-expiry writes on the node that converted this database, before its copy was restored here
			await Restored.put('explicit-there', { id: 'explicit-there', expiresAt: Date.now() - 60_000, kind: 'a' });
			await Restored.primaryStore.committed;
			await sleep(5);
			await recordDataVersion('5.1.22');
			await recordDataVersion('5.5.0');
			declareInCatalog(Restored);
			assert.ok(recordExpiryBackfill(Restored, converted, 'expiresAt'));
			setMainIsWorker(false);
			try {
				table({ table: 'ExpiresAtRestored', database: 'test', attributes: attributes(true) });
				assert.ok(await Restored.get('explicit-there'));
				assert.deepStrictEqual(await searchIds(Restored), ['explicit-there']);
			} finally {
				setMainIsWorker(true);
			}
			Restored._armCleanupScan();
			await sleep(50);
			assert.ok(Restored.primaryStore.getEntry('explicit-there'), 'no pass runs over a converted database');
			assert.strictEqual(catalogExpiryBackfilledBefore(Restored, 'expiresAt'), converted);
		});

		it('gives no expiry to rows written before the table declared @expiresAt', async () => {
			for (const infoId of infoIds.splice(0)) await hdbInfo().delete(infoId);
			const Gained = table({ table: 'ExpiresAtGained', database: 'test', attributes: attributes(false) });
			await Gained.put('historical', { id: 'historical', expiresAt: Date.now() - 60_000, kind: 'a' });
			await Gained.primaryStore.committed;
			await sleep(5);
			await recordDataVersion('5.1.22');
			await recordDataVersion('5.5.0');
			table({ table: 'ExpiresAtGained', database: 'test', attributes: attributes(true) });
			assert.strictEqual(catalogExpiryBackfilledBefore(Gained, 'expiresAt'), 0);
			await Gained.put('session', { id: 'session', expiresAt: Date.now() - 1_000, kind: 'a' });
			await Gained.primaryStore.committed;
			assert.ok(await Gained.get('historical'));
			assert.deepStrictEqual(await searchIds(Gained), ['historical']);
			Gained._armCleanupScan();
			await sleep(50);
			assert.ok(Gained.primaryStore.getEntry('historical'));
		});

		it('converts nothing on a node installed at a version that copies the field', async () => {
			for (const infoId of infoIds.splice(0)) await hdbInfo().delete(infoId);
			const Copied = table({ table: 'ExpiresAtCopiedOnly', database: 'test', attributes: attributes(false) });
			// field-only rows such a node did not write itself: written elsewhere with explicit no-expiry, or by 5.1
			await Copied.put('elsewhere', { id: 'elsewhere', expiresAt: Date.now() - 60_000, kind: 'a' });
			await Copied.primaryStore.committed;
			declareInCatalog(Copied);
			await sleep(5);
			await recordDataVersion('5.2.0');
			table({ table: 'ExpiresAtCopiedOnly', database: 'test', attributes: attributes(true) });
			await waitFor(() => catalogExpiryBackfilledBefore(Copied, 'expiresAt') !== undefined, 10_000);
			assert.strictEqual(catalogExpiryBackfilledBefore(Copied, 'expiresAt'), 0);
			assert.ok(await Copied.get('elsewhere'));
			assert.deepStrictEqual(await searchIds(Copied), ['elsewhere']);
			assert.ok(Copied.primaryStore.getEntry('elsewhere'));
			// the cleanup owner creates a table under the catalog lock its backfill's catalog writes take
			const started = performance.now();
			const Created = table({ table: 'ExpiresAtCreatedOnOwner', database: 'test', attributes: attributes(true) });
			assert.ok(performance.now() - started < 2_000, 'table creation waited on its own catalog lock');
			await sleep(20);
			assert.strictEqual(catalogExpiryBackfilledBefore(Created, 'expiresAt'), 0);
		});
	});
});
