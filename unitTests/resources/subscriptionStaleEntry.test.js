// The static subscribe wrapper loads the record, authorizes, and only then registers the listener. A
// write that commits and is broadcast inside that window reaches a single-record subscriber only through
// the entry subscribe() reads after registering: an async allowRead stands in for the window here.
require('../testUtils');
const assert = require('assert');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor.js');
const { table } = require('#src/resources/databases');
const { transaction } = require('#src/resources/transaction');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { Resource } = require('#src/resources/Resource');
const { INVALIDATED } = require('#src/resources/Table');

const lmdb = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
const summary = (events) => events.map((event) => [event.type, event.value?.name]);

describe('Single-record subscription entry read', () => {
	let StaleTable, GatedTable, sibling, duringAuthorization;
	const siblingEvents = [];
	before(async () => {
		setupTestDBPath();
		setMainIsWorker(true);
		StaleTable = table({
			table: 'SubStaleEntry',
			database: 'subStaleEntry',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
			audit: true,
		});
		GatedTable = class extends StaleTable {
			async allowRead() {
				const write = duringAuthorization;
				duringAuthorization = undefined;
				await write?.();
				return true;
			}
		};
		// its delivery of a write proves the broadcast has passed that write before the subscriber registers
		sibling = await StaleTable.subscribe({ isCollection: true, omitCurrent: true });
		sibling.on('data', (event) => siblingEvents.push(event));
	});
	after(() => sibling?.end());

	async function broadcast(id, type, write) {
		const seen = siblingEvents.length;
		// a context of its own, so the write commits rather than joining the subscribe's transaction
		await write({});
		await waitFor(() => siblingEvents.slice(seen).some((event) => event.id === id && event.type === type));
	}

	async function subscribeDuring(id, request, write) {
		const events = [];
		duringAuthorization = write;
		const subscription = await GatedTable.subscribe({
			id,
			checkPermission: true,
			listener: (event) => events.push(event),
			...request,
		});
		assert.strictEqual(duringAuthorization, undefined, 'the write must run inside the subscribe');
		return { subscription, events };
	}

	async function lastEventTime(id) {
		const events = [];
		const subscription = await StaleTable.subscribe({ id, listener: (event) => events.push(event) });
		try {
			await waitFor(() => events.length > 0);
			return events[0].localTime ?? events[0].version;
		} finally {
			subscription.end();
		}
	}

	it('sends a fresh subscriber the update committed before it registered', async () => {
		await StaleTable.put('fresh-update', { name: 'v1' });
		const { subscription, events } = await subscribeDuring('fresh-update', {}, () =>
			broadcast('fresh-update', 'put', (context) => StaleTable.put('fresh-update', { name: 'v2' }, context))
		);
		try {
			await waitFor(() => events.length > 0);
			await broadcast('fresh-update-marker', 'put', (context) => StaleTable.put('fresh-update-marker', {}, context));
			assert.deepEqual(summary(events), [['put', 'v2']]);
			assert.ok(Object.isFrozen(events[0].value), 'the value is shared with the record cache');
		} finally {
			subscription.end();
		}
	});

	it('does not send a fresh subscriber a record deleted before it registered', async () => {
		await StaleTable.put('fresh-delete', { name: 'v1' });
		const { subscription, events } = await subscribeDuring('fresh-delete', {}, () =>
			broadcast('fresh-delete', 'delete', (context) => StaleTable.delete('fresh-delete', context))
		);
		try {
			await StaleTable.put('fresh-delete', { name: 'v2' });
			await waitFor(() => events.some((event) => event.value?.name === 'v2'));
			assert.deepEqual(summary(events), [['put', 'v2']]);
		} finally {
			subscription.end();
		}
	});

	it('replays to a resuming subscriber the update committed before it registered', async () => {
		await StaleTable.put('resume-update', { name: 'v1' });
		const startTime = await lastEventTime('resume-update');
		const { subscription, events } = await subscribeDuring('resume-update', { startTime }, () =>
			broadcast('resume-update', 'put', (context) => StaleTable.put('resume-update', { name: 'v2' }, context))
		);
		try {
			await waitFor(() => events.length > 0);
			await broadcast('resume-update-marker', 'put', (context) => StaleTable.put('resume-update-marker', {}, context));
			assert.deepEqual(summary(events), [['put', 'v2']]);
		} finally {
			subscription.end();
		}
	});

	it('replays to a resuming subscriber the delete committed before it registered', async () => {
		await StaleTable.put('resume-delete', { name: 'v1' });
		const startTime = await lastEventTime('resume-delete');
		const { subscription, events } = await subscribeDuring('resume-delete', { startTime }, () =>
			broadcast('resume-delete', 'delete', (context) => StaleTable.delete('resume-delete', context))
		);
		try {
			await waitFor(() => events.length > 0);
			await broadcast('resume-delete-marker', 'put', (context) => StaleTable.put('resume-delete-marker', {}, context));
			assert.deepEqual(summary(events), [['delete', undefined]]);
		} finally {
			subscription.end();
		}
	});

	it('does not send a fresh subscriber a row removed from the store before it registered', async () => {
		await StaleTable.put('fresh-removed', { name: 'v1' });
		// no tombstone and no broadcast: only the entry stored now says the loaded row is gone
		const { subscription, events } = await subscribeDuring('fresh-removed', {}, () =>
			StaleTable.primaryStore.remove('fresh-removed')
		);
		try {
			assert.strictEqual(StaleTable.primaryStore.getEntry('fresh-removed'), undefined);
			await StaleTable.put('fresh-removed', { name: 'v2' });
			await waitFor(() => events.some((event) => event.value?.name === 'v2'));
			assert.deepEqual(summary(events), [['put', 'v2']]);
		} finally {
			subscription.end();
		}
	});

	it('delivers a write staged earlier in the transaction that subscribes', async () => {
		await StaleTable.put('same-transaction', { name: 'v1' });
		const events = [];
		let subscription;
		try {
			const context = {};
			await transaction(context, async () => {
				await StaleTable.put('same-transaction', { name: 'v2' }, context);
				subscription = await StaleTable.subscribe(
					{ id: 'same-transaction', listener: (event) => events.push(event) },
					context
				);
			});
			await waitFor(() => events.some((event) => event.value?.name === 'v2'));
			await broadcast('same-transaction-marker', 'put', (context) =>
				StaleTable.put('same-transaction-marker', {}, context)
			);
			assert.deepEqual(summary(events), [
				['put', 'v1'],
				['put', 'v2'],
			]);
		} finally {
			subscription?.end();
		}
	});

	it('never sends a write staged by a transaction that aborts', async () => {
		await StaleTable.put('aborted', { name: 'v1' });
		const events = [];
		let subscription;
		try {
			const context = {};
			await assert.rejects(
				transaction(context, async () => {
					await StaleTable.put('aborted', { name: 'staged' }, context);
					subscription = await StaleTable.subscribe(
						{ id: 'aborted', listener: (event) => events.push(event) },
						context
					);
					throw new Error('abort');
				}),
				/abort/
			);
			await StaleTable.put('aborted', { name: 'v2' });
			await waitFor(() => events.some((event) => event.value?.name === 'v2'));
			assert.deepEqual(summary(events), [
				['put', 'v1'],
				['put', 'v2'],
			]);
		} finally {
			subscription?.end();
		}
	});

	it('leaves the snapshot of the transaction that subscribes in place', async () => {
		await StaleTable.put('snapshot-read', { name: 'v1' });
		await StaleTable.put('snapshot-subscribed', { name: 'v1' });
		let subscription;
		try {
			const context = {};
			await transaction(context, async () => {
				assert.strictEqual((await StaleTable.get('snapshot-read', context)).name, 'v1');
				await broadcast('snapshot-read', 'put', (other) => StaleTable.put('snapshot-read', { name: 'v2' }, other));
				subscription = await StaleTable.subscribe({ id: 'snapshot-subscribed', listener: () => {} }, context);
				assert.strictEqual((await StaleTable.get('snapshot-read', context)).name, 'v1');
			});
		} finally {
			subscription?.end();
		}
	});

	// A subscription registered from inside a listener joins the pass being dispatched, so a write later in that
	// pass is both in the entry the subscriber starts from and dispatched to it: the same overlap a commit on
	// another thread produces when it lands as the subscriber registers.
	async function subscribeInsidePass(prefix, request) {
		const trigger = `${prefix}-trigger`;
		const id = `${prefix}-record`;
		await broadcast(trigger, 'put', (context) => StaleTable.put(trigger, { name: 'v1' }, context));
		await broadcast(id, 'put', (context) => StaleTable.put(id, { name: 'v1' }, context));
		const startTime = request.startTime ? await lastEventTime(id) : undefined;
		const resource = await StaleTable.getResource(id, {}, {});
		const events = [];
		let subscribing;
		let joinedThePass;
		const subscriptions = [
			await StaleTable.subscribe({
				id: trigger,
				omitCurrent: true,
				listener: () =>
					(subscribing ??= resource.subscribe({
						...request,
						id,
						startTime,
						listener: (event) => events.push(event),
					})),
			}),
			await StaleTable.subscribe({
				id,
				omitCurrent: true,
				listener: () => (joinedThePass ??= subscribing !== undefined),
			}),
		];
		try {
			const context = {};
			await transaction(context, async () => {
				await StaleTable.put(trigger, { name: 'v2' }, context);
				await StaleTable.put(id, { name: 'v2' }, context);
			});
			await waitFor(() => subscribing !== undefined);
			subscriptions.push(await subscribing);
			await broadcast(id, 'put', (other) => StaleTable.put(id, { name: 'v3' }, other));
			await waitFor(() => events.some((event) => event.value?.name === 'v3'));
			assert.strictEqual(joinedThePass, true, 'the subscriber must register before the write is dispatched');
			return summary(events);
		} finally {
			for (const subscription of subscriptions) subscription.end();
		}
	}

	it('sends a fresh subscriber the write it started from once', async () => {
		assert.deepEqual(await subscribeInsidePass('once-fresh', {}), [
			['put', 'v2'],
			['put', 'v3'],
		]);
	});

	it('still sends a subscriber of every version the live write after its starting value', async () => {
		assert.deepEqual(await subscribeInsidePass('twice-superseded', { includeSuperseded: true }), [
			['put', 'v2'],
			['put', 'v2'],
			['put', 'v3'],
		]);
	});

	it('still sends a subscriber of raw events the live write after its starting value', async () => {
		const request = { rawEvents: true, includeSuperseded: false };
		assert.deepEqual(await subscribeInsidePass('twice-raw', request), [
			['put', 'v2'],
			['put', 'v2'],
			['put', 'v3'],
		]);
	});

	it('sends a resuming subscriber the write it replayed once, after it goes live', async () => {
		const request = { startTime: true, omitCurrent: true, reportProgress: true };
		assert.deepEqual(await subscribeInsidePass('once-resume', request), [
			['put', 'v2'],
			['put', 'v3'],
		]);
	});

	it('sends the live write when a filter rejected the starting value', async () => {
		const request = { eventFilter: (event) => !event.fromScan };
		assert.deepEqual(await subscribeInsidePass('once-filtered', request), [
			['put', 'v2'],
			['put', 'v3'],
		]);
	});

	async function dispatchWritesAheadOfBroadcast(id, request) {
		const before = Date.now() - 1;
		await broadcast(id, 'put', (context) => StaleTable.put(id, { name: 'v1' }, context));
		await broadcast(id, 'put', (context) => StaleTable.put(id, { name: 'v2' }, context));
		const events = [];
		const subscription = await StaleTable.subscribe({
			...request,
			id,
			listener: (event) => events.push(event),
		});
		try {
			await waitFor(() => events.some((event) => event.value?.name === 'v2'));
			const writes = [];
			for (const auditRecord of StaleTable.auditStore.getRange({ start: before, exclusiveStart: true })) {
				if (auditRecord.tableId === StaleTable.tableId && auditRecord.recordId === id) writes.push(auditRecord);
			}
			assert.strictEqual(writes.length, 2);
			for (const auditRecord of writes) subscription.listener(id, auditRecord, auditRecord.txnLogKey, false);
			await broadcast(id, 'put', (context) => StaleTable.put(id, { name: 'v3' }, context));
			await waitFor(() => events.some((event) => event.value?.name === 'v3'));
			return summary(events);
		} finally {
			subscription.end();
		}
	}

	it('sends nothing for the writes a subscriber of the current value started past', async () => {
		assert.deepEqual(await dispatchWritesAheadOfBroadcast('once-older', {}), [
			['put', 'v2'],
			['put', 'v3'],
		]);
	});

	it('reads no entry for a live-only subscription, and none again while the loaded one is vouched for', async () => {
		// broadcast first, so no live delivery of this write reads the entry while reads are counted
		await broadcast('live-only', 'put', (context) => StaleTable.put('live-only', { name: 'v1' }, context));
		const store = StaleTable.primaryStore;
		// RocksDB vouches for a version once a read outside a transaction has stored it in its verification table
		store.getEntry('live-only');
		const getEntry = store.getEntry;
		let reads = 0;
		store.getEntry = function (id, options) {
			if (id === 'live-only') reads++;
			return getEntry.call(this, id, options);
		};
		const subscriptions = [];
		try {
			subscriptions.push(await StaleTable.subscribe({ id: 'live-only', listener: () => {} }));
			// RocksDB then knows without a read that nothing was written since the load; LMDB has to read again
			assert.strictEqual(reads, lmdb ? 2 : 1, "the wrapper's load, and on LMDB the subscription's own read");
			reads = 0;
			const events = [];
			subscriptions.push(
				await StaleTable.subscribe({ id: 'live-only', omitCurrent: true, listener: (event) => events.push(event) })
			);
			assert.strictEqual(reads, 1, "the wrapper's load");
			store.getEntry = getEntry;
			await StaleTable.put('live-only', { name: 'v2' });
			await waitFor(() => events.length > 0);
			assert.deepEqual(summary(events), [['put', 'v2']]);
		} finally {
			store.getEntry = getEntry;
			for (const subscription of subscriptions) subscription.end();
		}
	});
});

// A node that does not own a record holds a stub of it: its indexed fields, marked invalidated. A request that
// asks for the record loaded gets the complete row from its owner, and that row is what the subscriber starts from.
describe('Single-record subscription starting from a row its request loaded', () => {
	let Stubs, GatedStubs, Cache, GatedCache, owned, sourced, duringAuthorization;
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		Stubs = table({
			table: 'SubLoadedRow',
			database: 'subStaleEntry',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name', indexed: true }, { name: 'body' }],
			audit: true,
		});
		Stubs.sourcedFrom(
			class extends Resource {
				static async load(entry) {
					return owned(entry);
				}
			},
			{ intermediateSource: true }
		);
		GatedStubs = class extends Stubs {
			async allowRead() {
				const write = duringAuthorization;
				duringAuthorization = undefined;
				await write?.();
				return true;
			}
		};
		Cache = table({
			table: 'SubUnstoredRow',
			database: 'subStaleEntry',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
			audit: true,
		});
		Cache.sourcedFrom({ get: (id) => sourced(id) });
		GatedCache = class extends Cache {
			async allowRead() {
				const write = duringAuthorization;
				duringAuthorization = undefined;
				await write?.();
				return true;
			}
		};
	});
	beforeEach(() => {
		sourced = (id) => ({ id, name: 'from the source' });
	});

	async function storeStub(id) {
		const context = {};
		await transaction(context, async () => {
			const resource = await Stubs.getResource(id, context, { ensureLoaded: false });
			resource._writeInvalidate(id, Object.freeze({ name: 'indexed' }), { residencyId: 123 });
		});
		const stub = Stubs.primaryStore.getEntry(id);
		assert.ok(stub.metadataFlags & INVALIDATED);
		assert.strictEqual(stub.value.body, undefined);
		return stub;
	}

	const bodies = (events) => events.map((event) => [event.type, event.value?.body]);

	it('starts from the complete row rather than the stub stored for it', async () => {
		const stub = await storeStub('complete');
		owned = (entry) => ({
			key: entry.key,
			value: { id: entry.key, name: 'indexed', body: 'complete' },
			version: stub.version,
			metadataFlags: 0,
		});
		const events = [];
		const subscription = await Stubs.subscribe({
			id: 'complete',
			ensureLoaded: true,
			listener: (event) => events.push(event),
		});
		try {
			await waitFor(() => events.length > 0);
			assert.deepEqual(bodies(events), [['put', 'complete']]);
		} finally {
			subscription.end();
		}
	});

	it('still delivers the stored write behind a complete row its request fetched', async () => {
		const before = Date.now() - 1;
		const stub = await storeStub('fetched-then-live');
		owned = (entry) => ({
			key: entry.key,
			value: { id: entry.key, name: 'indexed', body: 'complete' },
			version: stub.version,
			metadataFlags: 0,
		});
		const events = [];
		const subscription = await Stubs.subscribe({
			id: 'fetched-then-live',
			ensureLoaded: true,
			listener: (event) => events.push(event),
		});
		try {
			await waitFor(() => events.length > 0);
			// the stub's write reaches the subscriber after its start, as a commit on another thread can
			const writes = [];
			for (const auditRecord of Stubs.auditStore.getRange({ start: before, exclusiveStart: true })) {
				if (auditRecord.tableId === Stubs.tableId && auditRecord.recordId === 'fetched-then-live')
					writes.push(auditRecord);
			}
			assert.strictEqual(writes.length, 1);
			subscription.listener('fetched-then-live', writes[0], writes[0].txnLogKey, false);
			await waitFor(() => events.length > 1);
			assert.deepEqual(bodies(events), [
				['put', 'complete'],
				['invalidate', undefined],
			]);
		} finally {
			subscription.end();
		}
	});

	it('replays the stored history to a resuming subscriber whose request fetched the row', async () => {
		await Stubs.put('fetched-resume', { name: 'indexed', body: 'first' });
		const startTime = Stubs.primaryStore.getEntry('fetched-resume').version;
		const stub = await storeStub('fetched-resume');
		owned = (entry) => ({
			key: entry.key,
			value: { id: entry.key, name: 'indexed', body: 'complete' },
			version: stub.version,
			metadataFlags: 0,
		});
		const events = [];
		const subscription = await Stubs.subscribe({
			id: 'fetched-resume',
			startTime,
			ensureLoaded: true,
			listener: (event) => events.push(event),
		});
		try {
			await waitFor(() => events.length > 0);
			assert.deepEqual(bodies(events), [['invalidate', undefined]]);
		} finally {
			subscription.end();
		}
	});

	it('starts from what is stored once that is newer than the row its request loaded', async () => {
		const stub = await storeStub('superseded');
		owned = (entry) => ({
			key: entry.key,
			value: { id: entry.key, name: 'indexed', body: 'loaded' },
			version: stub.version,
			metadataFlags: 0,
		});
		const events = [];
		duringAuthorization = () => Stubs.put('superseded', { name: 'indexed', body: 'stored' }, {});
		const subscription = await GatedStubs.subscribe({
			id: 'superseded',
			ensureLoaded: true,
			checkPermission: true,
			listener: (event) => events.push(event),
		});
		try {
			assert.strictEqual(duringAuthorization, undefined, 'the write must run inside the subscribe');
			await waitFor(() => events.length > 0);
			assert.strictEqual(events[0].value.body, 'stored');
			assert.ok(!events.some((event) => event.value?.body === 'loaded'));
		} finally {
			subscription.end();
		}
	});

	it('starts from the value a source returned for the request when it was not stored', async () => {
		await Cache.put('unstored', { name: 'stored' });
		const events = [];
		const subscription = await Cache.subscribe(
			{ id: 'unstored', ensureLoaded: true, listener: (event) => events.push(event) },
			undefined,
			{ noCache: true, noCacheStore: true }
		);
		try {
			await waitFor(() => events.length > 0);
			assert.deepEqual(summary(events), [['put', 'from the source']]);
			assert.strictEqual(Cache.primaryStore.getEntry('unstored').value.name, 'stored');
		} finally {
			subscription.end();
		}
	});

	it('does not restore a removed row that its source only confirmed as unchanged', async () => {
		await Cache.put('confirmed', { name: 'stored' });
		// a 304 hands the request the body already stored here, which is not a fetched one
		sourced = () => ({ status: 304, headers: {} });
		const events = [];
		duringAuthorization = () => Cache.primaryStore.remove('confirmed');
		const subscription = await GatedCache.subscribe(
			{ id: 'confirmed', ensureLoaded: true, checkPermission: true, listener: (event) => events.push(event) },
			undefined,
			{ noCache: true, noCacheStore: true }
		);
		try {
			assert.strictEqual(duringAuthorization, undefined, 'the removal must run inside the subscribe');
			assert.strictEqual(Cache.primaryStore.getEntry('confirmed'), undefined);
			sourced = (id) => ({ id, name: 'from the source' });
			await Cache.put('confirmed', { name: 'v2' });
			await waitFor(() => events.some((event) => event.value?.name === 'v2'));
			assert.deepEqual(summary(events), [['put', 'v2']]);
		} finally {
			subscription.end();
		}
	});
});
