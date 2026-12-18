'use strict';

require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor.js');
const { table } = require('#src/resources/databases');
const { transaction } = require('#src/resources/transaction');
const { Resource } = require('#src/resources/Resource');
const { INVALIDATED } = require('#src/resources/Table');
const { invalidateRecords } = require('#src/resources/invalidateOperation');
const { OPERATION_FUNCTION_MAP } = require('#src/server/serverHelpers/serverUtilities');
const { verifyPerms } = require('#src/utility/operation_authorization');
const { setSchemaDataToGlobal } = require('#src/utility/globalSchema');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { __setReadOnlyModeForTest } = require('#src/resources/readOnlyMode');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { replicationConfirmation, setReplicationConfirmationDefaults } = require('#src/resources/DatabaseTransaction');
const { ServerError } = require('#src/utility/errors/hdbError');

const DATABASE = 'invalidateOperation';
const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';

describe('invalidate operation', function () {
	this.timeout(10_000);
	let Cached;
	let Plain;
	let Intermediate;
	let WriteOnly;
	let origin;
	let sourceCalls;
	let held;
	let failing;
	let failureCode;
	let failureStatus;
	let declining;
	let availableDelay;
	let expiring;
	let slow;

	before(async function () {
		setupTestDBPath();
		setMainIsWorker(true);
		const attributes = [
			{ name: 'id', isPrimaryKey: true },
			{ name: 'name', indexed: true },
			{ name: 'category', indexed: true },
			{ name: 'note' },
			{ name: 'label', computed: true },
		];
		Cached = table({ table: 'InvalidateCached', database: DATABASE, attributes });
		Plain = table({ table: 'InvalidatePlain', database: DATABASE, attributes });
		Intermediate = table({ table: 'InvalidateIntermediate', database: DATABASE, attributes });
		Intermediate.sourcedFrom(
			class Edge extends Resource {
				async get() {
					return { id: this.getId(), name: 'edge' };
				}
			},
			{ intermediateSource: true }
		);
		// as a replicated table is, whose canonical source only takes writes
		WriteOnly = table({ table: 'InvalidateWriteOnly', database: DATABASE, attributes });
		WriteOnly.sourcedFrom(
			class Peer extends Resource {
				async get() {
					return { id: this.getId(), name: 'peer' };
				}
			},
			{ intermediateSource: true }
		);
		WriteOnly.sourcedFrom(
			class Sink extends Resource {
				static put() {}
			}
		);
		Cached.sourcedFrom(
			class Origin extends Resource {
				static available() {
					const until = Date.now() + availableDelay;
					while (Date.now() < until);
					return !declining;
				}
				// a caching table's put writes through to its source
				static put(id, record) {
					origin.set(id, { ...record });
				}
				async get() {
					const id = this.getId();
					sourceCalls.push(id);
					if (slow.has(id)) {
						const until = Date.now() + 10;
						while (Date.now() < until);
					}
					if (expiring.has(id)) this.getContext().expiresAt = Date.now() + expiring.get(id);
					// read before waiting, as a source request in flight has already read the origin
					const record = origin.get(id);
					if (held) await held.promise;
					if (failing.has(id))
						throw Object.assign(new Error('source unavailable'), { code: failureCode, statusCode: failureStatus });
					return record;
				}
			}
		);
		await Plain.put({ id: 1, name: 'plain' });
		await WriteOnly.put({ id: 1, name: 'only copy' });
	});

	beforeEach(async function () {
		origin = new Map([
			[1, { id: 1, name: 'one' }],
			[2, { id: 2, name: 'two' }],
			[3, { id: 3, name: 'three' }],
		]);
		sourceCalls = [];
		held = undefined;
		failing = new Set();
		failureCode = undefined;
		failureStatus = undefined;
		declining = false;
		availableDelay = 0;
		expiring = new Map();
		slow = new Set();
		// Fill the cache for 1 and 2 only.
		await fill([1, 2]);
	});

	// A fill commits, then releases its record lock, after the read returns, and a no-cache read that finds the lock
	// held takes that fill's result instead of calling the source.
	async function fill(ids) {
		for (const id of ids) {
			await Cached.get(id, { noCache: true });
			await waitFor(() => {
				const entry = Cached.primaryStore.getEntry(id);
				return (
					entry?.value?.name === origin.get(id).name &&
					!(entry.metadataFlags & INVALIDATED) &&
					!Cached.primaryStore.hasLock(id)
				);
			});
		}
		sourceCalls = [];
	}

	// replaces a static method of the table for one test; the returned function puts it back
	function replaceStatic(name, replacement) {
		const own = Object.getOwnPropertyDescriptor(Cached, name);
		const original = Cached[name];
		Cached[name] = replacement(original);
		return () => {
			if (own) Object.defineProperty(Cached, name, own);
			else delete Cached[name];
		};
	}

	// a fill still holding its lock would hand its result to the next test's refill
	afterEach(async function () {
		await waitFor(() => ![1, 2, 3].some((id) => Cached.primaryStore.hasLock(id)));
	});

	function hold() {
		let release;
		const promise = new Promise((resolve) => (release = resolve));
		held = { promise, release };
		return () => {
			held = undefined;
			release();
		};
	}

	function cachedName(id) {
		const entry = Cached.primaryStore.getEntry(id);
		return entry && !(entry.metadataFlags & INVALIDATED) ? entry.value?.name : undefined;
	}

	function request(fields) {
		return { operation: 'invalidate', database: DATABASE, table: 'InvalidateCached', ...fields };
	}

	it('gives a client that asked this worker directly no routing code on a table it lacks', async function () {
		const dispatched = OPERATION_FUNCTION_MAP.get('invalidate').operation_function;
		await assert.rejects(dispatched(request({ table: 'NotOnThisWorker', ids: [1] })), (error) => {
			assert.strictEqual(error.statusCode, 404);
			assert.strictEqual(error.code, undefined);
			return true;
		});
	});

	it('is dispatched by the operations API, running here on a main thread that loads applications', async function () {
		const dispatched = OPERATION_FUNCTION_MAP.get('invalidate').operation_function;
		// operation permissions are looked up by the handler's name
		assert.strictEqual(dispatched.name, invalidateRecords.name);
		const result = await dispatched(request({ ids: [1] }));
		assert.deepStrictEqual(result.invalidated_hashes, [1]);
	});

	it('invalidates the cached records, so the next read waits for the source', async function () {
		const result = await invalidateRecords(request({ ids: [1, 2, 3] }));
		assert.deepStrictEqual(result.invalidated_hashes, [1, 2]);
		assert.deepStrictEqual(result.skipped_hashes, [3]);
		assert.strictEqual(result.message, '2 of 3 records successfully invalidated');
		assert.ok(Cached.primaryStore.getEntry(1).metadataFlags & INVALIDATED);
		assert.ok(Cached.primaryStore.getEntry(2).metadataFlags & INVALIDATED);
		assert.deepStrictEqual(sourceCalls, []);

		origin.set(1, { id: 1, name: 'one, updated' });
		assert.strictEqual((await Cached.get(1)).name, 'one, updated');
		assert.deepStrictEqual(sourceCalls, [1]);
	});

	it('skips a record whose cached copy is already invalidated', async function () {
		await invalidateRecords(request({ ids: [1] }));
		const result = await invalidateRecords(request({ ids: [1] }));
		assert.deepStrictEqual(result.invalidated_hashes, []);
		assert.deepStrictEqual(result.skipped_hashes, [1]);
	});

	it('accepts hash_values in place of ids', async function () {
		const result = await invalidateRecords(request({ hash_values: [2] }));
		assert.deepStrictEqual(result.invalidated_hashes, [2]);
	});

	it('reports a repeated composite id once', async function () {
		const result = await invalidateRecords(request({ ids: [['x', 1], ['x', 1], 'x', ['x', '1']] }));
		assert.deepStrictEqual(result.skipped_hashes, [['x', 1], 'x', ['x', '1']]);
	});

	it('reports ids that name one stored key once, and ids that name two stored keys apart', async function () {
		const result = await invalidateRecords(request({ ids: ['x', ['x'], [0, 'p'], [-0, 'p']] }));
		assert.deepStrictEqual(result.skipped_hashes, ['x', [0, 'p'], [-0, 'p']]);
	});

	it('reports a repeated id once', async function () {
		const result = await invalidateRecords(request({ ids: [1, 1, 3, 3] }));
		assert.deepStrictEqual(result.invalidated_hashes, [1]);
		assert.deepStrictEqual(result.skipped_hashes, [3]);
	});

	it('invalidates without calling the source when refresh is the string false', async function () {
		const result = await invalidateRecords(request({ ids: [2], refresh: 'false' }));
		assert.deepStrictEqual(result.invalidated_hashes, [2]);
		assert.deepStrictEqual(sourceCalls, []);
	});

	it('with refresh, keeps serving the cached copies until the source answers', async function () {
		origin.set(1, { id: 1, name: 'one, updated' });
		origin.set(2, { id: 2, name: 'two, updated' });
		const release = hold();
		const refreshing = invalidateRecords(request({ ids: [1, 2, 3], refresh: true }));
		await waitFor(() => sourceCalls.length === 2);
		// the source has not answered: reads get the cached copy without waiting for it
		assert.strictEqual((await Cached.get(1)).name, 'one');
		assert.strictEqual((await Cached.get(2)).name, 'two');
		assert.deepStrictEqual(sourceCalls.sort(), [1, 2]);
		release();
		const result = await refreshing;
		assert.deepStrictEqual(result.refreshed_hashes, [1, 2]);
		assert.deepStrictEqual(result.skipped_hashes, [3]);
		assert.deepStrictEqual(result.failed_hashes, []);
		assert.strictEqual(result.message, '2 of 3 records successfully refreshed');
		assert.strictEqual(cachedName(1), 'one, updated');
		assert.strictEqual(cachedName(2), 'two, updated');
		sourceCalls = [];
		assert.strictEqual((await Cached.get(1)).name, 'one, updated');
		assert.strictEqual((await Cached.get(2)).name, 'two, updated');
		assert.deepStrictEqual(sourceCalls, []);
	});

	it('with refresh, reloads a record whose cached copy was invalidated', async function () {
		await invalidateRecords(request({ ids: [1] }));
		origin.set(1, { id: 1, name: 'one, updated' });
		const result = await invalidateRecords(request({ ids: [1], refresh: 'true' }));
		assert.deepStrictEqual(result.refreshed_hashes, [1]);
		assert.strictEqual(cachedName(1), 'one, updated');
		assert.ok(!(Cached.primaryStore.getEntry(1).metadataFlags & INVALIDATED));
		sourceCalls = [];
		assert.strictEqual((await Cached.get(1)).name, 'one, updated');
		assert.deepStrictEqual(sourceCalls, []);
	});

	it('with refresh, reports a record the source fails to load and keeps its cached copy', async function () {
		failing.add(1);
		origin.set(2, { id: 2, name: 'two, updated' });
		const result = await invalidateRecords(request({ ids: [1, 2], refresh: true }));
		assert.deepStrictEqual(result.refreshed_hashes, [2]);
		assert.deepStrictEqual(result.failed_hashes, [1]);
		assert.strictEqual(result.message, '1 of 2 records successfully refreshed, 1 could not be refreshed');
		failing.clear();
		sourceCalls = [];
		assert.strictEqual((await Cached.get(1)).name, 'one');
		assert.deepStrictEqual(sourceCalls, []);
	});

	it('with refresh, reloads again rather than take the result of a fill that was already in flight', async function () {
		await invalidateRecords(request({ ids: [1] }));
		const release = hold();
		const reading = Cached.get(1);
		await waitFor(() => sourceCalls.length === 1);
		// the source changes after that fill read it
		origin.set(1, { id: 1, name: 'one, updated' });
		const refreshing = invalidateRecords(request({ ids: [1], refresh: true }));
		release();
		assert.strictEqual((await reading).name, 'one');
		const result = await refreshing;
		assert.deepStrictEqual(result.refreshed_hashes, [1]);
		assert.deepStrictEqual(sourceCalls, [1, 1]);
		assert.strictEqual(cachedName(1), 'one, updated');
	});

	it('refuses an id too large to encode as a key as a client error', async function () {
		await assert.rejects(invalidateRecords(request({ ids: [1, 'x'.repeat(70_000)] })), (error) => {
			assert.strictEqual(error.statusCode, 400);
			assert.match(error.message, /too large/);
			return true;
		});
		assert.strictEqual(cachedName(1), 'one');
	});

	it('with refresh, reports a refused source connection instead of serving the cached copy', async function () {
		failing.add(1);
		failureCode = 'ECONNREFUSED';
		const result = await invalidateRecords(request({ ids: [1], refresh: true }));
		assert.deepStrictEqual(result.refreshed_hashes, []);
		assert.deepStrictEqual(result.failed_hashes, [1]);
		assert.strictEqual(cachedName(1), 'one');
	});

	it('with refresh, reports a source that declines to load a record and keeps its cached copy', async function () {
		declining = true;
		const result = await invalidateRecords(request({ ids: [1], refresh: true }));
		assert.deepStrictEqual(result.failed_hashes, [1]);
		assert.strictEqual(cachedName(1), 'one');
	});

	it('with refresh, reports a record invalidated while its reload was in flight', async function () {
		const release = hold();
		const refreshing = invalidateRecords(request({ ids: [1], refresh: true }));
		await waitFor(() => sourceCalls.length === 1);
		await Cached.invalidate(1);
		release();
		const result = await refreshing;
		assert.deepStrictEqual(result.refreshed_hashes, []);
		assert.deepStrictEqual(result.failed_hashes, [1]);
		assert.strictEqual(cachedName(1), undefined);
	});

	it('with refresh, reports a record written while its reload was in flight and keeps that write', async function () {
		const release = hold();
		const refreshing = invalidateRecords(request({ ids: [1], refresh: true }));
		await waitFor(() => sourceCalls.length === 1);
		await Cached.put({ id: 1, name: 'one, written' });
		release();
		const result = await refreshing;
		assert.deepStrictEqual(result.failed_hashes, [1]);
		assert.strictEqual(cachedName(1), 'one, written');
	});

	it('with refresh, stops starting reloads when it runs out of time, and reports the records it did not reach', async function () {
		// ids no other test reads, as these stay cached
		const ids = [101, 102, 103, 104, 105, 106, 107, 108, 109, 110];
		for (const id of ids) {
			origin.set(id, { id, name: `record ${id}` });
			await Cached.get(id, { noCache: true });
		}
		await waitFor(() => ids.every((id) => cachedName(id) && !Cached.primaryStore.hasLock(id)));
		sourceCalls = [];
		const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
		env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 100);
		const release = hold();
		try {
			const refreshing = invalidateRecords(request({ ids, refresh: true }));
			await waitFor(() => sourceCalls.length === 8);
			await new Promise((resolve) => setTimeout(resolve, 150));
			release();
			const result = await refreshing;
			assert.deepStrictEqual(result.refreshed_hashes, ids.slice(0, 8));
			assert.deepStrictEqual(result.failed_hashes, [109, 110]);
			assert.strictEqual(sourceCalls.length, 8);
		} finally {
			release();
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
		}
	});

	it('with refresh, starts no load of its own after waiting past its deadline for another load of the record', async function () {
		const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
		env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 100);
		const release = hold();
		try {
			const filling = Cached.get(1, { noCache: true });
			await waitFor(() => sourceCalls.length === 1);
			const refreshing = invalidateRecords(request({ ids: [1], refresh: true }));
			await new Promise((resolve) => setTimeout(resolve, 150));
			release();
			await filling;
			const result = await refreshing;
			assert.deepStrictEqual(result.failed_hashes, [1]);
			assert.strictEqual(sourceCalls.length, 1);
		} finally {
			release();
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
		}
	});

	it('with refresh, gives up at its deadline on another load of the record that is still running', async function () {
		const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
		env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 100);
		const release = hold();
		try {
			const filling = Cached.get(1, { noCache: true });
			await waitFor(() => sourceCalls.length === 1);
			let waiting;
			const result = await Promise.race([
				invalidateRecords(request({ ids: [1], refresh: true })),
				new Promise((_resolve, reject) => {
					waiting = setTimeout(() => reject(new Error('the refresh waited out the other load')), 2000);
				}),
			]).finally(() => clearTimeout(waiting));
			assert.deepStrictEqual(result.failed_hashes, [1]);
			release();
			await filling;
			assert.strictEqual(sourceCalls.length, 1);
		} finally {
			release();
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
		}
	});

	it('gives up a reload waiting on another load of the record when the timer fires before the clock reaches it', async function () {
		const release = hold();
		const filling = Cached.get(1, { noCache: true });
		await waitFor(() => sourceCalls.length === 1);
		const now = Date.now;
		const frozen = now();
		Date.now = () => frozen;
		let waiting;
		try {
			await Promise.race([
				assert.rejects(Cached.reloadFromSource(1, {}, frozen + 50), (error) => error.statusCode === 503),
				new Promise((_resolve, reject) => {
					waiting = setTimeout(() => reject(new Error('the reload kept waiting once its timer fired')), 2000);
				}),
			]);
		} finally {
			clearTimeout(waiting);
			Date.now = now;
			release();
			await filling;
		}
		assert.strictEqual(sourceCalls.length, 1);
	});

	it('with refresh, calls the source for no reload still queued for it at its deadline', async function () {
		const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
		env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 100);
		// holds the thread past the deadline before the source calls queued behind the first are taken
		setImmediate(() => {
			const until = Date.now() + 150;
			while (Date.now() < until);
		});
		try {
			const result = await invalidateRecords(request({ ids: [1, 2], refresh: true }));
			assert.deepStrictEqual(sourceCalls, [1]);
			assert.deepStrictEqual(result.refreshed_hashes, [1]);
			assert.deepStrictEqual(result.failed_hashes, [2]);
		} finally {
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
		}
	});

	it('with refresh, gives up at its deadline on a reload still queued behind other source calls', async function () {
		// on LMDB these loads have not reached the source queue when the reload joins it, so it is not queued behind them
		if (isLMDB) return this.skip();
		// ids no other test reads; each load holds the thread for one cycle of the source queue
		const backlog = Array.from({ length: 40 }, (_, index) => 301 + index);
		for (const id of backlog) {
			origin.set(id, { id, name: `record ${id}` });
			slow.add(id);
		}
		const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
		env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 100);
		try {
			const loads = backlog.map((id) => Cached.get(id, { noCache: true }));
			await waitFor(() => sourceCalls.length > 0);
			const result = await invalidateRecords(request({ ids: [1], refresh: true }));
			assert.deepStrictEqual(result.failed_hashes, [1]);
			assert.ok(sourceCalls.length < backlog.length, `the refresh waited out ${sourceCalls.length} queued loads`);
			await Promise.all(loads);
			assert.ok(!sourceCalls.includes(1));
		} finally {
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
		}
	});

	it('with refresh, lets other work run during a long run of records it has nothing to refresh', async function () {
		// more than the refresh's concurrent workers take in the turn that starts them
		const ids = Array.from({ length: 10_000 }, (_, index) => 500_000 + index);
		const store = Cached.primaryStore;
		const own = Object.getOwnPropertyDescriptor(store, 'getEntry');
		const getEntry = store.getEntry;
		let otherWorkRan = false;
		let ranDuringRefresh;
		store.getEntry = function (id, ...rest) {
			if (id === ids[0]) setImmediate(() => (otherWorkRan = true));
			if (id === ids.at(-1)) ranDuringRefresh = otherWorkRan;
			return getEntry.call(this, id, ...rest);
		};
		try {
			const result = await invalidateRecords(request({ ids, refresh: true }));
			assert.strictEqual(result.skipped_hashes.length, ids.length);
			assert.strictEqual(ranDuringRefresh, true);
		} finally {
			if (own) Object.defineProperty(store, 'getEntry', own);
			else delete store.getEntry;
		}
	});

	it('calls the source for no reload whose deadline passed while the source said whether it was available', async function () {
		availableDelay = 80;
		await assert.rejects(Cached.reloadFromSource(1, {}, Date.now() + 30), (error) => error.statusCode === 503);
		assert.ok(!sourceCalls.includes(1));
	});

	describe('with a deadline too far off for a timer to hold', function () {
		it('keeps waiting for another load of the record', async function () {
			const release = hold();
			const filling = Cached.get(1, { noCache: true });
			await waitFor(() => sourceCalls.length === 1);
			let settled = false;
			const reloading = Cached.reloadFromSource(1, {}, Date.now() + 2 ** 32).finally(() => (settled = true));
			try {
				// a timer past its limit fires within a millisecond
				await new Promise((resolve) => setTimeout(resolve, 50));
				assert.strictEqual(settled, false);
			} finally {
				release();
				await filling;
			}
			await reloading;
			assert.deepStrictEqual(sourceCalls, [1, 1]);
		});

		it('keeps a reload queued behind other source calls', async function () {
			// ids no other test reads; each load holds the thread for one cycle of the source queue
			const backlog = Array.from({ length: 10 }, (_, index) => 351 + index);
			for (const id of backlog) {
				origin.set(id, { id, name: `record ${id}` });
				slow.add(id);
			}
			const loads = backlog.map((id) => Cached.get(id, { noCache: true }));
			await waitFor(() => sourceCalls.length > 0);
			await Cached.reloadFromSource(1, {}, Date.now() + 2 ** 32);
			await Promise.all(loads);
			assert.ok(sourceCalls.includes(1));
		});
	});

	it('rejects a reload that would serve the cached copy on a source error', async function () {
		failing.add(1);
		failureStatus = 503;
		await assert.rejects(Cached.reloadFromSource(1, { staleIfError: true }), /source unavailable/);
		assert.strictEqual(cachedName(1), 'one');
	});

	it('with refresh, waits for the source even when the table allows serving stale records', async function () {
		Cached.prototype.allowStaleWhileRevalidate = () => true;
		try {
			failing.add(1);
			const result = await invalidateRecords(request({ ids: [1], refresh: true }));
			assert.deepStrictEqual(result.failed_hashes, [1]);
			assert.deepStrictEqual(sourceCalls, [1]);
		} finally {
			delete Cached.prototype.allowStaleWhileRevalidate;
		}
	});

	it('removes a record the source no longer has', async function () {
		origin.delete(2);
		const result = await invalidateRecords(request({ ids: [2], refresh: true }));
		assert.deepStrictEqual(result.refreshed_hashes, [2]);
		assert.strictEqual(Cached.primaryStore.getEntry(2)?.value ?? undefined, undefined);
	});

	it('is refused on a read-only node', async function () {
		__setReadOnlyModeForTest(true);
		try {
			for (const refresh of [false, true]) {
				await assert.rejects(invalidateRecords(request({ ids: [1], refresh })), { statusCode: 405 });
			}
		} finally {
			__setReadOnlyModeForTest(undefined);
		}
		assert.deepStrictEqual(sourceCalls, []);
		assert.strictEqual(cachedName(1), 'one');
	});

	it('refuses a table without a source', async function () {
		await assert.rejects(invalidateRecords(request({ table: 'InvalidatePlain', ids: [1] })), (error) => {
			assert.strictEqual(error.statusCode, 400);
			assert.match(error.message, /is not a caching table/);
			return true;
		});
		assert.strictEqual((await Plain.get(1)).name, 'plain');
	});

	it('refuses a table whose only source is an intermediate one', async function () {
		for (const refresh of [false, true]) {
			await assert.rejects(
				invalidateRecords(request({ table: 'InvalidateIntermediate', ids: [1], refresh })),
				(error) => {
					assert.strictEqual(error.statusCode, 400);
					assert.match(error.message, /has no source to reload records from/);
					return true;
				}
			);
		}
	});

	it('refuses a table whose canonical source can not load a record, though another source makes it caching', async function () {
		assert.ok(WriteOnly.isCaching);
		for (const refresh of [false, true]) {
			await assert.rejects(invalidateRecords(request({ table: 'InvalidateWriteOnly', ids: [1], refresh })), (error) => {
				assert.strictEqual(error.statusCode, 400);
				assert.match(error.message, /has no source to reload records from/);
				return true;
			});
		}
		await assert.rejects(WriteOnly.reloadFromSource(1), /has no source to reload records from/);
		assert.strictEqual(WriteOnly.primaryStore.getEntry(1)?.value?.name, 'only copy');
	});

	it('refuses an id that is not a primary key value, invalidating nothing', async function () {
		await assert.rejects(invalidateRecords(request({ ids: [1, {}] })), (error) => {
			assert.strictEqual(error.statusCode, 400);
			return true;
		});
		assert.ok(!(Cached.primaryStore.getEntry(1).metadataFlags & INVALIDATED));
	});

	it('requires ids or conditions', async function () {
		await assert.rejects(invalidateRecords(request({})), (error) => {
			assert.strictEqual(error.statusCode, 400);
			assert.match(error.message, /Either 'ids' or 'conditions' is required/);
			return true;
		});
	});

	it('reports a missing database or table as not found', async function () {
		await assert.rejects(invalidateRecords(request({ table: 'NoSuchTable', ids: [1] })), { statusCode: 404 });
		await assert.rejects(invalidateRecords(request({ database: 'noSuchDatabase', ids: [1] })), {
			statusCode: 404,
		});
	});

	describe('in batches', function () {
		// ids no other test reads; each test stores them again, as complete copies
		const ids = Array.from({ length: 1001 }, (_, index) => 1001 + index);
		const isInvalidated = (id) => Boolean(Cached.primaryStore.getEntry(id).metadataFlags & INVALIDATED);
		beforeEach(async function () {
			await transaction(async () => {
				for (const id of ids) await Cached.put({ id, name: `record ${id}` });
			});
		});
		function replaceInvalidate(beforeInvalidating) {
			return replaceStatic(
				'invalidate',
				(invalidate) =>
					async function (target, context) {
						await beforeInvalidating(target.id, context);
						return invalidate.call(this, target, context);
					}
			);
		}

		it('invalidates a long list of records in batches, each in its own transaction', async function () {
			const contexts = new Set();
			const restore = replaceInvalidate((_id, context) => contexts.add(context));
			try {
				const result = await invalidateRecords(request({ ids }));
				assert.strictEqual(result.invalidated_hashes.length, 1001);
				assert.deepStrictEqual(result.failed_hashes, []);
				assert.strictEqual(contexts.size, 2);
				assert.ok(ids.every(isInvalidated));
			} finally {
				restore();
			}
		});

		it('reports the batches it committed when a later one fails', async function () {
			const restore = replaceInvalidate((id) => {
				if (id === ids[1000]) throw new Error('invalidation failed');
			});
			try {
				const result = await invalidateRecords(request({ ids }));
				assert.deepStrictEqual(result.invalidated_hashes, ids.slice(0, 1000));
				assert.deepStrictEqual(result.failed_hashes, [ids[1000]]);
				assert.strictEqual(result.message, '1000 of 1001 records successfully invalidated, 1 could not be invalidated');
				assert.ok(!isInvalidated(ids[1000]));
			} finally {
				restore();
			}
		});

		it('fails as a whole when its first batch fails, invalidating nothing', async function () {
			const restore = replaceInvalidate((id) => {
				if (id === ids[1]) throw new Error('invalidation failed');
			});
			try {
				await assert.rejects(invalidateRecords(request({ ids })), /invalidation failed/);
				assert.ok(!isInvalidated(ids[0]));
			} finally {
				restore();
			}
		});

		// as Harper Pro does when a write must be confirmed by a peer, refusing the confirmations the test names
		async function withUnconfirmedCommits(refuse, run) {
			let commits = 0;
			setReplicationConfirmationDefaults({ writes: 1 });
			replicationConfirmation(() =>
				refuse(++commits) ? Promise.reject(new ServerError('Replication confirmation timed out', 504)) : undefined
			);
			try {
				return await run();
			} finally {
				replicationConfirmation(undefined);
				setReplicationConfirmationDefaults({ writes: 0 });
			}
		}

		it('reports a first batch replication did not confirm as invalidated, unconfirmed, and starts no other', async function () {
			const result = await withUnconfirmedCommits(
				(commit) => commit === 1,
				() => invalidateRecords(request({ ids }))
			);
			assert.deepStrictEqual(result.invalidated_hashes, ids.slice(0, 1000));
			assert.deepStrictEqual(result.unconfirmed_hashes, ids.slice(0, 1000));
			assert.deepStrictEqual(result.failed_hashes, [ids[1000]]);
			assert.strictEqual(
				result.message,
				'1000 of 1001 records successfully invalidated, 1 could not be invalidated, 1000 not confirmed by replication'
			);
			assert.ok(isInvalidated(ids[0]));
			assert.ok(!isInvalidated(ids[1000]));
		});

		it('reports a later batch replication did not confirm apart from the confirmed ones', async function () {
			const result = await withUnconfirmedCommits(
				(commit) => commit === 2,
				() => invalidateRecords(request({ ids }))
			);
			assert.deepStrictEqual(result.invalidated_hashes, ids);
			assert.deepStrictEqual(result.unconfirmed_hashes, [ids[1000]]);
			assert.deepStrictEqual(result.failed_hashes, []);
		});

		it('stops invalidating when it runs out of time, inside a batch too, and reports the records it did not reach', async function () {
			const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 100);
			// the first invalidation outlasts the time left
			const restore = replaceInvalidate((id) => id === ids[0] && new Promise((resolve) => setTimeout(resolve, 150)));
			try {
				const result = await invalidateRecords(request({ ids }));
				assert.deepStrictEqual(result.invalidated_hashes, [ids[0]]);
				assert.deepStrictEqual(result.failed_hashes, ids.slice(1));
				assert.ok(isInvalidated(ids[0]));
				assert.ok(!isInvalidated(ids[1]));
			} finally {
				restore();
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
			}
		});
	});

	describe('by conditions', function () {
		// each test uses its own categories, as the records stay cached across tests
		async function cacheRecords(records) {
			for (const record of records) origin.set(record.id, record);
			await fill(records.map((record) => record.id));
		}
		const toys = (category) => [{ attribute: 'category', comparator: 'equals', value: category }];
		const sorted = (ids) => [...ids].sort((a, b) => a - b);

		it('invalidates the cached records that match, without calling the source', async function () {
			await cacheRecords([
				{ id: 201, name: 'record 201', category: 'toys-a' },
				{ id: 202, name: 'record 202', category: 'toys-a' },
				{ id: 203, name: 'record 203', category: 'games-a' },
			]);
			// known to the source, but not cached here
			origin.set(204, { id: 204, name: 'record 204', category: 'toys-a' });
			const result = await invalidateRecords(request({ conditions: toys('toys-a') }));
			assert.deepStrictEqual(sorted(result.invalidated_hashes), [201, 202]);
			assert.deepStrictEqual(result.skipped_hashes, []);
			assert.strictEqual(result.message, '2 of 2 records successfully invalidated');
			assert.deepStrictEqual(sourceCalls, []);
			assert.strictEqual(cachedName(201), undefined);
			assert.strictEqual(cachedName(203), 'record 203');
		});

		it('with refresh, reloads the cached records that match', async function () {
			await cacheRecords([
				{ id: 211, name: 'record 211', category: 'toys-b' },
				{ id: 212, name: 'record 212', category: 'games-b' },
			]);
			origin.set(211, { id: 211, name: 'record 211, updated', category: 'toys-b' });
			const result = await invalidateRecords(request({ conditions: toys('toys-b'), refresh: true }));
			assert.deepStrictEqual(result.refreshed_hashes, [211]);
			assert.deepStrictEqual(sourceCalls, [211]);
			assert.strictEqual(cachedName(211), 'record 211, updated');
		});

		it('combines conditions with an operator and nested groups', async function () {
			await cacheRecords([
				{ id: 221, name: 'record 221', category: 'toys-c', note: 'red' },
				{ id: 222, name: 'record 222', category: 'toys-c', note: 'blue' },
				{ id: 223, name: 'record 223', category: 'games-c' },
				{ id: 224, name: 'record 224', category: 'puzzles-c' },
			]);
			const result = await invalidateRecords(
				request({
					operator: 'OR',
					conditions: [
						{ attribute: 'category', value: 'games-c' },
						{
							operator: 'and',
							conditions: [
								{ attribute: 'category', comparator: 'equals', value: 'toys-c' },
								{ attribute: 'note', comparator: 'equals', value: 'red' },
							],
						},
					],
				})
			);
			assert.deepStrictEqual(sorted(result.invalidated_hashes), [221, 223]);
		});

		it('reports empty lists when nothing matches', async function () {
			const result = await invalidateRecords(request({ conditions: toys('no-such-category') }));
			assert.deepStrictEqual(result.invalidated_hashes, []);
			assert.deepStrictEqual(result.skipped_hashes, []);
			assert.strictEqual(result.message, '0 of 0 records successfully invalidated');
		});

		it('selects an expired cached copy by its stored values', async function () {
			expiring.set(231, 1);
			await cacheRecords([{ id: 231, name: 'record 231', category: 'toys-d' }]);
			await waitFor(() => Cached.primaryStore.getEntry(231).expiresAt < Date.now());
			const result = await invalidateRecords(request({ conditions: toys('toys-d') }));
			assert.deepStrictEqual(result.invalidated_hashes, [231]);
			assert.deepStrictEqual(sourceCalls, []);
		});

		it('does not select an invalidated record, whose stub could not be judged by an unindexed attribute', async function () {
			await cacheRecords([
				{ id: 241, name: 'record 241', category: 'toys-e', note: 'keep' },
				{ id: 242, name: 'record 242', category: 'toys-e', note: 'other' },
			]);
			await invalidateRecords(request({ ids: [241] }));
			// the stub keeps its indexed category, and has no note, so it passes either selection
			const selections = [
				toys('toys-e'),
				[...toys('toys-e'), { attribute: 'note', comparator: 'not_equal', value: 'keep' }],
			];
			for (const conditions of selections) {
				for (const refresh of [false, true]) {
					await fill([242]);
					const result = await invalidateRecords(request({ conditions, refresh }));
					assert.deepStrictEqual(result[refresh ? 'refreshed_hashes' : 'invalidated_hashes'], [242]);
					assert.deepStrictEqual(result.skipped_hashes, []);
					assert.deepStrictEqual(sourceCalls, refresh ? [242] : []);
				}
			}
			assert.strictEqual(cachedName(241), undefined);
		});

		it('refuses a selection that runs out of time, changing nothing', async function () {
			await cacheRecords([{ id: 251, name: 'record 251', category: 'toys-f' }]);
			let closed = false;
			const restore = replaceStatic(
				'search',
				(search) =>
					async function (...args) {
						const results = await search.apply(this, args);
						return {
							[Symbol.asyncIterator]() {
								const iterator = results[Symbol.asyncIterator]();
								return {
									next: () => new Promise((resolve) => setTimeout(resolve, 200)).then(() => iterator.next()),
									return: (value) => {
										closed = true;
										return iterator.return?.(value) ?? { done: true, value };
									},
								};
							},
						};
					}
			);
			const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 50);
			try {
				for (const refresh of [false, true]) {
					await assert.rejects(invalidateRecords(request({ conditions: toys('toys-f'), refresh })), (error) => {
						assert.strictEqual(error.statusCode, 503);
						assert.match(error.message, /ran out of time/);
						return true;
					});
				}
			} finally {
				restore();
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
			}
			assert.ok(closed);
			assert.strictEqual(cachedName(251), 'record 251');
			assert.deepStrictEqual(sourceCalls, []);
		});

		it('answers at the deadline while its search is still opening, rather than once it opens', async function () {
			const restore = replaceStatic(
				'search',
				(search) =>
					async function (...args) {
						await new Promise((resolve) => setTimeout(resolve, 1000));
						return search.apply(this, args);
					}
			);
			const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 50);
			const started = Date.now();
			try {
				await assert.rejects(invalidateRecords(request({ conditions: toys('toys-g') })), (error) => {
					assert.strictEqual(error.statusCode, 503);
					return true;
				});
				assert.ok(Date.now() - started < 500, `answered after ${Date.now() - started}ms`);
			} finally {
				restore();
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
			}
		});

		it('refuses a selection whose last step lands after its time is up', async function () {
			const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 50);
			// the step settles before the deadline's timer can run, as one that holds the thread past it would
			const restore = replaceStatic('search', () => () => ({
				[Symbol.asyncIterator]: () => ({
					next() {
						const until = Date.now() + 80;
						while (Date.now() < until);
						return Promise.resolve({ done: true, value: undefined });
					},
				}),
			}));
			try {
				await assert.rejects(invalidateRecords(request({ conditions: toys('toys-g') })), (error) => {
					assert.strictEqual(error.statusCode, 503);
					return true;
				});
			} finally {
				restore();
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
			}
		});

		it('closes a search that answers after its time is up', async function () {
			let released = false;
			const restore = replaceStatic('search', () => async () => {
				await new Promise((resolve) => setTimeout(resolve, 150));
				return { [Symbol.iterator]: () => [][Symbol.iterator](), onDone: () => (released = true) };
			});
			const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 50);
			try {
				await assert.rejects(invalidateRecords(request({ conditions: toys('toys-g') })), (error) => {
					assert.strictEqual(error.statusCode, 503);
					return true;
				});
				await waitFor(() => released);
			} finally {
				restore();
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
			}
		});

		it('lets no failure of closing a late search escape', async function () {
			const failure = new Error('closing failed');
			const escaped = [];
			const onUnhandled = (reason) => reason === failure && escaped.push(reason);
			process.on('unhandledRejection', onUnhandled);
			let closing = false;
			const restore = replaceStatic('search', () => async () => {
				await new Promise((resolve) => setTimeout(resolve, 150));
				return {
					[Symbol.iterator]: () => [][Symbol.iterator](),
					onDone: () => {
						closing = true;
						return Promise.reject(failure);
					},
				};
			});
			const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 50);
			try {
				await assert.rejects(invalidateRecords(request({ conditions: toys('toys-g') })), { statusCode: 503 });
				await waitFor(() => closing);
				await new Promise((resolve) => setTimeout(resolve, 20));
				assert.deepStrictEqual(escaped, []);
			} finally {
				process.off('unhandledRejection', onUnhandled);
				restore();
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
			}
		});

		it('closes a search that returns after its time is up without reading it', async function () {
			let read = false;
			let released = false;
			const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 50);
			const restore = replaceStatic('search', () => () => {
				const until = Date.now() + 80;
				while (Date.now() < until);
				return {
					[Symbol.iterator]() {
						read = true;
						return [][Symbol.iterator]();
					},
					onDone: () => (released = true),
				};
			});
			try {
				await assert.rejects(invalidateRecords(request({ conditions: toys('toys-g') })), { statusCode: 503 });
				assert.strictEqual(read, false);
				assert.strictEqual(released, true);
			} finally {
				restore();
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
			}
		});

		it('stops at its deadline when the timer fires before the clock reaches it', async function () {
			const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 50);
			const started = performance.now();
			const restore = replaceStatic('search', () => () => ({
				*[Symbol.iterator]() {
					for (let index = 0; performance.now() - started < 2000; index++) yield { id: -1 - index };
				},
			}));
			const now = Date.now;
			const frozen = now();
			Date.now = () => frozen;
			try {
				await assert.rejects(invalidateRecords(request({ conditions: toys('toys-g') })), (error) => {
					assert.strictEqual(error.statusCode, 503);
					return true;
				});
				assert.ok(performance.now() - started < 1000, `answered after ${performance.now() - started}ms`);
			} finally {
				Date.now = now;
				restore();
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
			}
		});

		it('starts no search once its time is up', async function () {
			let searched = false;
			const restore = replaceStatic('search', () => () => {
				searched = true;
				return [];
			});
			const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 50);
			const now = Date.now;
			let clock = now();
			// every reading a second later, so the deadline has passed by the time selection begins
			Date.now = () => (clock += 1000);
			try {
				await assert.rejects(invalidateRecords(request({ conditions: toys('toys-g') })), { statusCode: 503 });
				assert.strictEqual(searched, false);
			} finally {
				Date.now = now;
				restore();
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
			}
		});

		it('answers a plan refused after its time is up as late, whether thrown or rejected', async function () {
			const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 2000);
			const now = Date.now;
			let offset = 0;
			Date.now = () => now() + offset;
			const refusal = () => Object.assign(new Error('a condition the planner refused'), { statusCode: 400 });
			try {
				for (const refuse of [
					() => {
						throw refusal();
					},
					() => Promise.reject(refusal()),
				]) {
					offset = 0;
					const restore = replaceStatic('search', () => () => {
						offset = 10_000;
						return refuse();
					});
					try {
						await assert.rejects(invalidateRecords(request({ conditions: toys('toys-g') })), { statusCode: 503 });
					} finally {
						restore();
					}
				}
			} finally {
				Date.now = now;
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
			}
		});

		it('does not wait on the opening of a search that returned after its time was up', async function () {
			const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 2000);
			const now = Date.now;
			let offset = 0;
			Date.now = () => now() + offset;
			let released = false;
			const restore = replaceStatic('search', () => () => {
				offset = 10_000;
				const opening = Object.assign(new Promise(() => {}), { release: () => (released = true) });
				return { [Symbol.for('harper.searchOpening')]: opening, [Symbol.iterator]: () => [][Symbol.iterator]() };
			});
			const started = performance.now();
			try {
				await assert.rejects(invalidateRecords(request({ conditions: toys('toys-g') })), { statusCode: 503 });
				assert.ok(performance.now() - started < 1000, `answered after ${performance.now() - started}ms`);
				assert.strictEqual(released, true);
			} finally {
				Date.now = now;
				restore();
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
			}
		});

		it('selects a key the search yields twice once', async function () {
			await cacheRecords([{ id: 261, name: 'record 261', category: 'toys-h' }]);
			const restore = replaceStatic('search', () => () => [{ id: 261 }, { id: 261 }]);
			try {
				const result = await invalidateRecords(request({ conditions: toys('toys-h') }));
				assert.deepStrictEqual(result.invalidated_hashes, [261]);
				assert.strictEqual(result.message, '1 of 1 record successfully invalidated');
			} finally {
				restore();
			}
		});

		it('selects under a timeout too long for a timer to hold', async function () {
			await cacheRecords([{ id: 262, name: 'record 262', category: 'toys-i' }]);
			const configured = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT);
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, 2 ** 32);
			const restore = replaceStatic(
				'search',
				() => () => new Promise((resolve) => setTimeout(() => resolve([{ id: 262 }]), 20))
			);
			try {
				const result = await invalidateRecords(request({ conditions: toys('toys-i') }));
				assert.deepStrictEqual(result.invalidated_hashes, [262]);
			} finally {
				restore();
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_TIMEOUT, configured);
			}
		});

		it('lets other work run while it reads a long selection', async function () {
			let otherWorkRan = false;
			let ranDuringSelection;
			const restore = replaceStatic('search', () => () => ({
				*[Symbol.iterator]() {
					for (let index = 0; index < 5000; index++) yield { id: -1 - index };
					ranDuringSelection = otherWorkRan;
				},
			}));
			try {
				setImmediate(() => (otherWorkRan = true));
				const result = await invalidateRecords(request({ conditions: toys('toys-g') }));
				assert.deepStrictEqual(result.invalidated_hashes, []);
				assert.strictEqual(ranDuringSelection, true);
			} finally {
				restore();
			}
		});

		it('refuses a condition on an attribute the table does not store', async function () {
			for (const attribute of ['label', 'nonexistent']) {
				await assert.rejects(
					invalidateRecords(request({ conditions: [{ attribute, comparator: 'equals', value: 'x' }] })),
					(error) => {
						assert.strictEqual(error.statusCode, 400);
						assert.match(error.message, new RegExp(`Attribute '${attribute}' is not a stored attribute`));
						return true;
					}
				);
			}
		});

		it('refuses requests it can not select by', async function () {
			const condition = { attribute: 'category', comparator: 'equals', value: 'toys' };
			const refused = {
				'both ids and conditions': { ids: [1], conditions: [condition] },
				'neither ids nor conditions': {},
				'empty conditions': { conditions: [] },
				'an empty group': { conditions: [{ conditions: [] }] },
				'a group naming a related table': { conditions: [{ attribute: 'brand', conditions: [condition] }] },
				'an attribute path': { conditions: [{ ...condition, attribute: ['brand', 'name'] }] },
				'a full-text comparator': { conditions: [{ ...condition, comparator: 'matches' }] },
				'a search-only key': { conditions: [{ ...condition, search_attribute: 'note' }] },
				'a limit': { conditions: [condition], limit: 5 },
				'a sort': { conditions: [condition], sort: { attribute: 'id' } },
				'an operator with ids': { ids: [1], operator: 'and' },
				'an or of one condition': { operator: 'OR', conditions: [condition] },
				'a nested or of one condition': { conditions: [{ operator: 'or', conditions: [condition] }] },
			};
			for (const [description, fields] of Object.entries(refused)) {
				await assert.rejects(invalidateRecords(request(fields)), (error) => {
					assert.strictEqual(error.statusCode, 400, description);
					return true;
				});
			}
			assert.deepStrictEqual(sourceCalls, []);
			assert.strictEqual(cachedName(1), 'one');
		});
	});

	describe('authorization', function () {
		let roleVersion = 0;
		let priorSchema;
		// role permissions are translated against the server's global schema
		before(() => {
			priorSchema = global.hdb_schema;
			setSchemaDataToGlobal();
		});
		after(() => {
			global.hdb_schema = priorSchema;
		});

		function asRole(tablePermissions, fields = { ids: [1] }) {
			return {
				...request(fields),
				hdb_user: {
					username: 'invalidate_tester',
					active: true,
					role: {
						id: 'invalidate-tester',
						role: 'invalidate_tester',
						__updatedtime__: ++roleVersion,
						permission: {
							super_user: false,
							[DATABASE]: {
								describe: true,
								tables: {
									InvalidateCached: {
										describe: true,
										read: true,
										insert: false,
										update: false,
										delete: false,
										attribute_permissions: [],
										...tablePermissions,
									},
								},
							},
						},
					},
				},
			};
		}

		it('requires read and update permission on the table', function () {
			const denied = verifyPerms(asRole({}), invalidateRecords.name);
			assert.deepStrictEqual(denied?.unauthorized_access?.[0]?.required_table_permissions, ['update']);
			const unreadable = verifyPerms(asRole({ read: false, update: true }), invalidateRecords.name);
			assert.deepStrictEqual(unreadable?.unauthorized_access?.[0]?.required_table_permissions, ['read']);
			assert.strictEqual(verifyPerms(asRole({ update: true }), invalidateRecords.name), null);
		});

		it('passes the check a worker runs again on a forwarded request, before that worker has set its global schema', async function () {
			const { operationExecuteRequestHandler } = require('#src/server/serverHelpers/registeredOperations');
			const sent = [];
			const originalThreads = global.threads;
			global.threads = {
				sendToThread(_threadId, message) {
					sent.push(message);
					return true;
				},
			};
			const schema = global.hdb_schema;
			// a worker that serves no operations API never sets it
			delete global.hdb_schema;
			try {
				await operationExecuteRequestHandler({
					message: { requestId: 1, body: asRole({ update: true }), originator: 1 },
				});
				assert.deepStrictEqual(sent[0].message.error, undefined);
				assert.deepStrictEqual(sent[0].message.result.invalidated_hashes, [1]);
			} finally {
				global.threads = originalThreads;
				global.hdb_schema = schema;
			}
		});

		async function forwardedAnswer(body) {
			const { operationExecuteRequestHandler } = require('#src/server/serverHelpers/registeredOperations');
			const sent = [];
			const originalThreads = global.threads;
			global.threads = {
				sendToThread(_threadId, message) {
					sent.push(message);
					return true;
				},
			};
			try {
				await operationExecuteRequestHandler({ message: { requestId: 3, body, originator: 1 } });
				return sent[0].message;
			} finally {
				global.threads = originalThreads;
			}
		}

		it('sends a forwarding thread on to another worker when this one lacks the table the check needs', async function () {
			const answer = await forwardedAnswer({ ...asRole({ update: true }), table: 'NotOnThisWorker' });
			assert.strictEqual(answer.error.statusCode, 403);
			assert.strictEqual(answer.error.code, 'APPLICATION_STATE_MISSING');
		});

		it('sends a forwarding thread no further when this worker holds the table and the role is refused', async function () {
			const answer = await forwardedAnswer(asRole({}));
			assert.strictEqual(answer.error.statusCode, 403);
			assert.strictEqual(answer.error.code, undefined);
		});

		it('counts its time from when a forwarded request was sent, not from when this worker began it', async function () {
			const { operationExecuteRequestHandler } = require('#src/server/serverHelpers/registeredOperations');
			const sent = [];
			const originalThreads = global.threads;
			global.threads = {
				sendToThread(_threadId, message) {
					sent.push(message);
					return true;
				},
			};
			try {
				await operationExecuteRequestHandler({
					message: { requestId: 2, body: asRole({ update: true }), originator: 1, sentAt: Date.now() - 10_000_000 },
				});
				assert.deepStrictEqual(sent[0].message.result.invalidated_hashes, []);
				assert.deepStrictEqual(sent[0].message.result.failed_hashes, [1]);
				assert.strictEqual(cachedName(1), 'one');
			} finally {
				global.threads = originalThreads;
			}
		});

		describe('selecting by conditions', function () {
			const attribute = (attribute_name, read, update = false) => ({ attribute_name, read, insert: false, update });
			const byCategory = {
				conditions: [{ operator: 'and', conditions: [{ attribute: 'category', comparator: 'equals', value: 'x' }] }],
			};
			function deniedAttributes(attributePermissions) {
				const denied = verifyPerms(
					asRole({ update: true, attribute_permissions: attributePermissions }, byCategory),
					invalidateRecords.name
				);
				return denied && [...denied.unauthorized_access, ...denied.invalid_schema_items];
			}

			it('needs read, not update, on the condition attributes and the primary key', function () {
				assert.strictEqual(deniedAttributes([attribute('id', true), attribute('category', true)]), null);
			});

			it('is refused a condition on an attribute the role can not read', function () {
				const [denied] = deniedAttributes([attribute('id', true), attribute('category', false, true)]);
				assert.deepEqual(denied.required_attribute_permissions, [
					{ attribute_name: 'category', required_permissions: ['read'] },
				]);
				// with no permission on it at all, the attribute is hidden
				assert.deepStrictEqual(deniedAttributes([attribute('id', true), attribute('category', false)]), [
					`Attribute 'category' does not exist on '${DATABASE}.InvalidateCached'`,
				]);
			});

			it('is refused when the role can not read the primary key the response lists', function () {
				const [denied] = deniedAttributes([attribute('id', false, true), attribute('category', true)]);
				assert.deepEqual(denied.required_attribute_permissions, [
					{ attribute_name: 'id', required_permissions: ['read'] },
				]);
			});
		});
	});
});
