const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor');
const { table, databases, database } = require('#src/resources/databases');
const { replayLogs } = require('#src/resources/replayLogs');

const DATABASE = 'explicit-no-expiry';
const NOW = Date.now();
const ENGINE = process.env.HARPER_STORAGE_ENGINE ?? 'rocksdb';
let serial = 0;

describe(`a write asked to never expire is logged as such (${ENGINE})`, function () {
	this.timeout(10000);
	const subscriptions = [];

	before(() => setupTestDBPath());
	afterEach(async () => {
		for (const { release, done } of subscriptions.splice(0)) {
			release();
			await done;
		}
	});

	function newTable(tableOptions = {}) {
		return table({
			database: DATABASE,
			table: `NoExpiry${++serial}`,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'v' }],
			audit: true,
			...tableOptions,
		});
	}

	function subscribe(Table, events) {
		let release;
		const held = new Promise((resolve) => (release = resolve));
		let finish;
		const done = new Promise((resolve) => (finish = resolve));
		subscriptions.push({ release, done });
		Table.sourcedFrom(
			{
				subscribeOnThisThread: () => true,
				async *subscribe() {
					try {
						yield* events;
						await held;
					} finally {
						finish();
					}
				},
			},
			{ intermediateSource: true }
		);
		return Table;
	}

	const entry = (Table, id) => Table.primaryStore.getEntry(id);

	function auditEntries(Table, id) {
		const entries = [];
		for (const auditEntry of Table.auditStore.getRange({ start: 0 }))
			if (auditEntry.tableId === Table.tableId && auditEntry.recordId === id) entries.push(auditEntry);
		return entries;
	}

	// the log write is not read-your-writes on LMDB
	async function loggedExpiries(Table, id, count = 1) {
		await waitFor(() => auditEntries(Table, id).length >= count);
		return auditEntries(Table, id).map((auditEntry) => auditEntry.expiresAt);
	}

	it('logs -1 for a put with expiresAt -1 on a table with an expiration, and stores no expiry', async () => {
		const Table = newTable({ expiration: 3600 });
		await Table.put('kept', { id: 'kept', v: 1 }, { expiresAt: -1 });
		assert.strictEqual(entry(Table, 'kept').expiresAt, undefined);
		assert.deepStrictEqual(await loggedExpiries(Table, 'kept'), [-1]);
	});

	it('logs -1 on a table with no expiration too, since a peer’s table may have one', async () => {
		const Table = newTable();
		await Table.put('kept', { id: 'kept', v: 1 }, { expiresAt: -1 });
		assert.strictEqual(entry(Table, 'kept').expiresAt, undefined);
		assert.deepStrictEqual(await loggedExpiries(Table, 'kept'), [-1]);
	});

	it('logs -1 for a patch too', async () => {
		const Table = newTable({ expiration: 3600 });
		await Table.put('kept', { id: 'kept', v: 1 }, { expiresAt: -1 });
		await Table.patch('kept', { v: 2 }, { expiresAt: -1 });
		assert.strictEqual(entry(Table, 'kept').expiresAt, undefined);
		assert.deepStrictEqual(await loggedExpiries(Table, 'kept', 2), [-1, -1]);
	});

	it('leaves an ordinary write’s log entry as it was: the table default, or nothing', async () => {
		const Expiring = newTable({ expiration: 3600 });
		const before = Date.now();
		await Expiring.put('default', { id: 'default', v: 1 });
		const [logged] = await loggedExpiries(Expiring, 'default');
		assert.strictEqual(logged, entry(Expiring, 'default').expiresAt);
		assert(logged >= before + 3_600_000, `the table default, got ${logged}`);

		const Plain = newTable();
		await Plain.put('plain', { id: 'plain', v: 1 });
		assert.deepStrictEqual(await loggedExpiries(Plain, 'plain'), [undefined]);
		const explicit = Date.now() + 60_000;
		await Plain.put('explicit', { id: 'explicit', v: 1 }, { expiresAt: explicit });
		assert.deepStrictEqual(await loggedExpiries(Plain, 'explicit'), [explicit]);
		await Plain.put('zero', { id: 'zero', v: 1 }, { expiresAt: 0 });
		assert.deepStrictEqual(await loggedExpiries(Plain, 'zero'), [0]);
	});

	it('a source-applied -1 stores no expiry on a table with an expiration and is logged again for the next node', async () => {
		const Table = subscribe(newTable({ expiration: 3600 }), [
			{ type: 'put', id: 'kept', value: { id: 'kept', v: 1 }, timestamp: NOW + 1, version: NOW + 1, expiresAt: -1 },
			{ type: 'put', id: 'default', value: { id: 'default', v: 1 }, timestamp: NOW + 2, version: NOW + 2 },
		]);
		await waitFor(() => entry(Table, 'kept') && entry(Table, 'default'));
		assert.strictEqual(entry(Table, 'kept').expiresAt, undefined);
		assert.deepStrictEqual(await loggedExpiries(Table, 'kept'), [-1]);
		// a write that states nothing still takes this node's table default
		assert(entry(Table, 'default').expiresAt > Date.now());
	});

	it('logs -1 for a record its source asked never to expire', async () => {
		const Cache = newTable({ expiration: 3600 });
		Cache.sourcedFrom({
			get(id, context) {
				context.expiresAt = -1;
				return { id, v: 1 };
			},
		});
		assert.strictEqual((await Cache.get('filled')).v, 1);
		await waitFor(() => entry(Cache, 'filled')?.value);
		assert.strictEqual(entry(Cache, 'filled').expiresAt, undefined);
		assert.deepStrictEqual(await loggedExpiries(Cache, 'filled'), [-1]);
	});

	it('an older -1 write arriving after a newer expiring one logs -1 and leaves the newer expiry stored', async () => {
		const Table = newTable();
		await Table.put('row', { id: 'row', v: 0 });
		const base = entry(Table, 'row').version;
		const headExpiresAt = Date.now() + 60_000;
		await Table.patch('row', { v: 2 }, { timestamp: base + 100, expiresAt: headExpiresAt });
		await Table.patch('row', { v: 1 }, { timestamp: base + 10, expiresAt: -1 });
		assert.strictEqual(entry(Table, 'row').expiresAt, headExpiresAt);
		const expiries = await loggedExpiries(Table, 'row', 3);
		assert(expiries.includes(-1), `the late write's own -1 is logged, got ${expiries}`);
		assert(expiries.includes(headExpiresAt));
	});

	(ENGINE === 'lmdb' ? it.skip : it)(
		'replays a -1 write with no expiry, and a default write with its logged one',
		async () => {
			const Rows = table({
				database: 'noexpiryreplay',
				table: 'Rows',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'v' }],
				audit: true,
				expiration: 3600,
			});
			await Rows.put('kept', { id: 'kept', v: 1 }, { expiresAt: -1 });
			await Rows.put('default', { id: 'default', v: 1 });
			const defaultExpiresAt = entry(Rows, 'default').expiresAt;
			// as after a crash that lost the rows but kept the log
			await Rows.primaryStore.remove('kept');
			await Rows.primaryStore.remove('default');
			assert.strictEqual(entry(Rows, 'kept'), undefined);

			await replayLogs(database({ database: 'noexpiryreplay', table: undefined }), databases.noexpiryreplay, true);
			assert.strictEqual(entry(Rows, 'kept').value.v, 1);
			assert.strictEqual(entry(Rows, 'kept').expiresAt, undefined);
			assert.strictEqual(entry(Rows, 'default').expiresAt, defaultExpiresAt);
		}
	);
});
