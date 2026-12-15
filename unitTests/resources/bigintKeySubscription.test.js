const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { checkpointScope } = require('#src/resources/subscriptionCheckpoint');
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
	});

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
					if (reportProgress && isRocksDB) assert.ok(subscription.checkpoint());
				} finally {
					subscription.end();
				}
			}
		});
	}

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
			const { events, request } = collect({ id: key, startTime });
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
			const { events, request } = collect({ id: key, previousCount: 2 });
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
		for (const request of [{ startTime }, { previousCount: KEYS.length }]) {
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
			let resume;
			await waitFor(() => (resume = subscription.checkpoint()) !== undefined);
			subscription.end();
			await T.put(key, { value: 'missed' });
			const second = collect({ id: key, omitCurrent: true, reportProgress: true, resume });
			const resumed = await T.subscribe(second.request);
			try {
				await waitFor(() => puts(second.events).some((event) => event.value.value === 'missed'));
				for (const event of puts(second.events)) assert.strictEqual(event.id, key);
			} finally {
				resumed.end();
			}
		}
	});
});

describe('checkpointScope with bigint targets', () => {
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

	it('gives a bigint target a scope of its own', () => {
		assert.strictEqual(scope(100n), '["d","t",null,{"$bigint":"100"},false,false,false,false,null]');
		assert.strictEqual(scope([1n, 'a']), '["d","t",null,[{"$bigint":"1"},"a"],false,false,false,false,null]');
		assert.notStrictEqual(scope(100n), scope(100));
		assert.notStrictEqual(scope(100n), scope('100'));
		assert.notStrictEqual(scope(2n ** 70n), scope(2n ** 70n + 1n));
	});
});
