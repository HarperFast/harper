const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { checkpointScope } = require('#src/resources/subscriptionCheckpoint');
const { persistOriginClosedFloor } = require('#src/resources/auditStore');
const { certifyOriginFloor, publishOriginFloor, getOriginClosedFloor } = require('#src/resources/originClosedFloor');
const { storedIdForm } = require('#src/resources/Table');
const { sameDeliveryId } = require('#src/server/DurableSubscriptionsSession');
const { toBufferKey, fromBufferKey } = require('ordered-binary');
const { setOriginCaptureIntervalForTests } = require('#src/resources/transactionBroadcast');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
require('#src/server/serverHelpers/serverUtilities');
// installs the throwing BigInt.prototype.toJSON every server thread runs with
require('#src/server/serverHelpers/JSONStream');

const isRocksDB = process.env.HARPER_STORAGE_ENGINE !== 'lmdb';

// 100, 2^53, -2^63 and 2^70 are exact float64 values, which the key encoding stores as a float64;
// 2^53 + 1 is not, and is stored as a bigint
const KEYS = [100n, 2n ** 53n, -(2n ** 63n), 2n ** 70n, 2n ** 53n + 1n];

let sequence = 0;
function bigintTable() {
	const name = `BigKey${++sequence}`;
	return table({
		table: name,
		database: `bigkey_${name}`,
		audit: true,
		attributes: [{ name: 'id', isPrimaryKey: true, type: 'BigInt' }, { name: 'value' }],
	});
}

/** Seeds a certified floor so a checkpoint can be issued; the maintenance tick's WAL sync is not modelled. */
function certify(T) {
	const rootStore = T.primaryStore.rootStore;
	if (typeof rootStore.syncWal !== 'function') rootStore.syncWal = () => Promise.resolve();
	let floor = certifyOriginFloor(rootStore);
	for (let retry = 0; floor === null && retry < 100; retry++) floor = certifyOriginFloor(rootStore);
	if (floor) {
		persistOriginClosedFloor(T.auditStore, floor);
		publishOriginFloor(rootStore, floor);
	}
	return getOriginClosedFloor(rootStore)?.floor ?? 0;
}
async function certifiedCheckpoint(T, subscription) {
	const floor = certify(T);
	let checkpoint;
	await waitFor(() => {
		checkpoint = subscription.checkpoint();
		return checkpoint !== undefined && checkpoint.time >= floor;
	}, 10_000);
	return checkpoint;
}

function collect(request) {
	const events = [];
	return { events, request: { ...request, listener: (event) => events.push(event) } };
}
const puts = (events) => events.filter((event) => event.type === 'put');

describe('Subscriptions to a table with a BigInt primary key', function () {
	this.timeout(60_000);
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		setOriginCaptureIntervalForTests(100);
	});
	after(() => setOriginCaptureIntervalForTests());

	for (const reportProgress of [false, true]) {
		it(`delivers live events to a single-record subscription${reportProgress ? ' that reports progress' : ''}`, async () => {
			const T = bigintTable();
			for (const key of KEYS) {
				const { events, request } = collect({ id: key, omitCurrent: true, reportProgress });
				const subscription = await T.subscribe(request);
				try {
					await T.put(key, { value: 'live' });
					await waitFor(() => puts(events).length === 1);
					assert.strictEqual(puts(events)[0].id, key);
					assert.strictEqual(puts(events)[0].value.value, 'live');
					await T.delete(key);
					await waitFor(() => events.some((event) => event.type === 'delete'));
					assert.strictEqual(events.find((event) => event.type === 'delete').id, key);
					if (reportProgress && isRocksDB) assert.ok(await certifiedCheckpoint(T, subscription));
				} finally {
					subscription.end();
				}
			}
		});
	}

	// On RocksDB a commit hands a same-thread subscriber its own entries, which carry the id the writer passed
	// rather than the id the log decodes.
	for (const reportProgress of [false, true]) {
		it(`delivers this thread's writes to a single-record subscription on its own thread${reportProgress ? ' before its progress passes them' : ''}`, async () => {
			const T = bigintTable();
			for (const key of KEYS) {
				const { events, request } = collect({ id: key, omitCurrent: true, crossThreads: false, reportProgress });
				const subscription = await T.subscribe(request);
				try {
					await T.put(key, { value: 'live' });
					if (reportProgress && isRocksDB) {
						const version = T.primaryStore.getEntry(key).version;
						await waitFor(() => subscription.progress() >= version);
						assert.strictEqual(puts(events).length, 1, 'progress passed a write that was not delivered');
					} else await waitFor(() => puts(events).length === 1);
					assert.strictEqual(puts(events)[0].id, key);
					await T.delete(key);
					await waitFor(() => events.some((event) => event.type === 'delete'));
					assert.strictEqual(events.find((event) => event.type === 'delete').id, key);
				} finally {
					subscription.end();
				}
			}
		});
	}

	it('hands a replay over to live events on a subscription to its own thread', async () => {
		const T = bigintTable();
		const startTime = Date.now() - 1;
		for (const key of KEYS) await T.put(key, { value: 'first' });
		for (const key of KEYS) {
			const { events, request } = collect({ id: key, startTime, crossThreads: false });
			const subscription = await T.subscribe(request);
			try {
				await waitFor(() => puts(events).length === 1);
				await T.put(key, { value: 'live' });
				await waitFor(() => puts(events).length === 2);
				assert.deepStrictEqual(
					puts(events).map((event) => [event.id, event.value.value]),
					[
						[key, 'first'],
						[key, 'live'],
					]
				);
			} finally {
				subscription.end();
			}
		}
	});

	it('matches a subscriber and a writer on one thread that spell the id differently', async () => {
		const T = bigintTable();
		const untyped = table({
			table: 'UntypedSameThread',
			database: 'bigkey_UntypedSameThread',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
		});
		// an untyped key has no declared type to deliver, so the id stays as the path that carried it has it
		for (const [Table, subscribed, written, delivered] of [
			[T, 100, 100n, 100n],
			[T, 100n, 100, 100n],
			[untyped, 100, 100n, isRocksDB ? 100n : 100],
		]) {
			const { events, request } = collect({ id: subscribed, omitCurrent: true, crossThreads: false });
			const subscription = await Table.subscribe(request);
			try {
				await Table.put(written, { value: 'live' });
				await waitFor(() => puts(events).length === 1);
				assert.strictEqual(puts(events)[0].id, delivered);
			} finally {
				subscription.end();
			}
		}
	});

	it('gives a subscriber that names the record by a number the same events, with bigint ids', async () => {
		const T = bigintTable();
		await T.put(100n, { value: 'current' });
		const { events, request } = collect({ id: 100 });
		const subscription = await T.subscribe(request);
		try {
			await waitFor(() => puts(events).length === 1);
			await T.put(100n, { value: 'live' });
			await waitFor(() => puts(events).length === 2);
			assert.deepStrictEqual(
				puts(events).map((event) => [event.id, event.value.value]),
				[
					[100n, 'current'],
					[100n, 'live'],
				]
			);
		} finally {
			subscription.end();
		}
	});

	it('routes a bigint id on a table with an untyped primary key, leaving ids as they were', async () => {
		const T = table({
			table: 'Untyped',
			database: 'bigkey_Untyped',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
		});
		await T.put(100n, { value: 'current' });
		const { events, request } = collect({ id: 100n });
		const subscription = await T.subscribe(request);
		try {
			await waitFor(() => puts(events).length === 1);
			await T.put(100n, { value: 'live' });
			await waitFor(() => puts(events).length === 2);
			assert.deepStrictEqual(
				puts(events).map((event) => event.id),
				[100n, 100]
			);
		} finally {
			subscription.end();
		}
	});

	it('sends the current record and then live events to a single-record subscription', async () => {
		const T = bigintTable();
		for (const key of KEYS) {
			await T.put(key, { value: 'current' });
			const { events, request } = collect({ id: key });
			const subscription = await T.subscribe(request);
			try {
				await waitFor(() => puts(events).length === 1);
				await T.put(key, { value: 'live' });
				await waitFor(() => puts(events).some((event) => event.value.value === 'live'));
				for (const event of puts(events)) assert.strictEqual(event.id, key);
			} finally {
				subscription.end();
			}
		}
	});

	it('replays the history of a single record from a start time', async () => {
		const T = bigintTable();
		const startTime = Date.now() - 1;
		for (const key of KEYS) {
			await T.put(key, { value: 'first' });
			await T.put(key, { value: 'second' });
		}
		for (const key of KEYS) {
			const { events, request } = collect({ id: key, startTime, includeSuperseded: true });
			const subscription = await T.subscribe(request);
			try {
				await waitFor(() => puts(events).length === 2);
				assert.deepStrictEqual(
					puts(events).map((event) => [event.id, event.value.value]),
					[
						[key, 'first'],
						[key, 'second'],
					]
				);
			} finally {
				subscription.end();
			}
		}
	});

	it('replays the last events of a single record by count', async () => {
		const T = bigintTable();
		for (const key of KEYS) {
			await T.put(key, { value: 'first' });
			await T.put(key, { value: 'second' });
		}
		for (const key of KEYS) {
			const { events, request } = collect({ id: key, previousCount: 2, includeSuperseded: true });
			const subscription = await T.subscribe(request);
			try {
				await waitFor(() => puts(events).length === 2);
				for (const event of puts(events)) assert.strictEqual(event.id, key);
			} finally {
				subscription.end();
			}
		}
	});

	it('reads the history of a single record', async () => {
		const T = bigintTable();
		for (const key of KEYS) {
			await T.put(key, { value: 'first' });
			await T.put(key, { value: 'second' });
		}
		for (const key of KEYS) {
			const history = await T.getHistoryOfRecord(key);
			assert.deepStrictEqual(
				history.map((entry) => [entry.id, entry.value?.value]),
				[
					[key, 'first'],
					[key, 'second'],
				]
			);
		}
	});

	it('gives a collection subscription exact bigint ids, for current records and live events', async () => {
		const T = bigintTable();
		for (const key of KEYS) await T.put(key, { value: 'current' });
		const { events, request } = collect({});
		const subscription = await T.subscribe(request);
		try {
			await waitFor(() => puts(events).length === KEYS.length);
			for (const key of KEYS) await T.put(key, { value: 'live' });
			await waitFor(() => puts(events).length === KEYS.length * 2);
			const sorted = (ids) => [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
			const current = puts(events).slice(0, KEYS.length);
			const live = puts(events).slice(KEYS.length);
			assert.deepStrictEqual(sorted(current.map((event) => event.id)), sorted(KEYS));
			assert.deepStrictEqual(
				live.map((event) => event.id),
				KEYS
			);
		} finally {
			subscription.end();
		}
	});

	it('gives a collection history replay exact bigint ids', async () => {
		const T = bigintTable();
		const startTime = Date.now() - 1;
		for (const key of KEYS) await T.put(key, { value: 'first' });
		// RocksDB has no collection previousCount replay
		for (const request of isRocksDB ? [{ startTime }] : [{ startTime }, { previousCount: KEYS.length }]) {
			const { events, request: listening } = collect(request);
			const subscription = await T.subscribe(listening);
			try {
				await waitFor(() => puts(events).length === KEYS.length);
				assert.deepStrictEqual(
					puts(events).map((event) => event.id),
					KEYS
				);
			} finally {
				subscription.end();
			}
		}
	});

	it('resumes a single-record subscription from its checkpoint', async function () {
		if (!isRocksDB) return this.skip();
		const T = bigintTable();
		for (const key of KEYS) {
			const first = collect({ id: key, omitCurrent: true, reportProgress: true });
			const subscription = await T.subscribe(first.request);
			await T.put(key, { value: 'seen' });
			await waitFor(() => puts(first.events).length === 1);
			const resume = await certifiedCheckpoint(T, subscription);
			subscription.end();
			await T.put(key, { value: 'missed' });
			const second = collect({ id: key, omitCurrent: true, resume });
			const resumed = await T.subscribe(second.request);
			try {
				assert.strictEqual(await resumed.resumeVerified, true);
				await T.put(key, { value: 'live' });
				await waitFor(() => puts(second.events).length === 2);
				assert.deepStrictEqual(
					puts(second.events).map((event) => [event.id, event.value.value]),
					[
						[key, 'missed'],
						[key, 'live'],
					]
				);
			} finally {
				resumed.end();
			}
		}
	});
});

describe('Identities derived from a bigint id', () => {
	const scope = (target, collection = false) => checkpointScope({ database: 'd', table: 't', target, collection });

	it('keeps the scope of every other target byte-identical', () => {
		assert.strictEqual(scope('a'), '["d","t",null,"a",false,false,false,false,null]');
		assert.strictEqual(scope(100), '["d","t",null,100,false,false,false,false,null]');
		assert.strictEqual(scope(null, true), '["d","t",null,null,true,false,false,false,null]');
		assert.strictEqual(scope(['a', 1, null], true), '["d","t",null,["a",1,null],true,false,false,false,null]');
		assert.strictEqual(
			checkpointScope({
				database: 'd',
				table: 't',
				tableGeneration: 3,
				target: undefined,
				collection: true,
				rawEvents: true,
				includeSuperseded: true,
				onlyChildren: true,
				filterKey: 'f',
			}),
			'["d","t",3,null,true,true,true,true,"f"]'
		);
	});

	it('spells an id as the key codec decodes it', () => {
		const keys = [...KEYS, 0n, -1n, 2n ** 64n, 2n ** 1023n, -(2n ** 53n) - 1n, 3n ** 200n, 'a', 7, 1.5, null];
		for (const key of keys) assert.strictEqual(storedIdForm(key), fromBufferKey(toBufferKey(key)));
		const composite = [2n ** 70n, 'a'];
		assert.strictEqual(storedIdForm(composite), composite, 'a composite id is not converted');
	});

	it('matches the QoS 2 delivery identity a session saved before events carried a bigint id', () => {
		assert.ok(sameDeliveryId(100, 100n));
		assert.ok(sameDeliveryId(Number(2n ** 70n), 2n ** 70n));
		assert.ok(sameDeliveryId(100n, 100n), 'a resource that emitted a bigint itself saved the bigint');
		assert.ok(sameDeliveryId('a', 'a'));
		assert.ok(!sameDeliveryId(100, 101n));
		assert.ok(!sameDeliveryId(Number(2n ** 53n), 2n ** 53n + 1n));
		assert.ok(!sameDeliveryId('100', 100n));
		assert.ok(!sameDeliveryId(100n, 100), 'a number id never matched a saved bigint');
	});

	it('gives a bigint target a scope of its own', () => {
		assert.strictEqual(scope(100n), '["d","t",null,{"$bigint":"100"},false,false,false,false,null]');
		assert.notStrictEqual(scope(100n), scope(100));
		assert.notStrictEqual(scope(100n), scope('100'));
		assert.notStrictEqual(scope(2n ** 70n), scope(2n ** 70n + 1n));
	});

	it('issues no scope for a composite target with a bigint part, which is not routed in stored form', () => {
		const refusal = { message: 'Cannot serialize BigInt to JSON' };
		assert.throws(() => scope(['a', 2n ** 70n]), refusal);
		assert.throws(() => scope([['a', 1n]]), refusal);
	});
});
