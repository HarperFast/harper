'use strict';

require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor.js');
const { table } = require('#src/resources/databases');
const { Resource } = require('#src/resources/Resource');
const { INVALIDATED } = require('#src/resources/Table');
const { invalidateRecords } = require('#src/resources/invalidateOperation');
const { OPERATION_FUNCTION_MAP } = require('#src/server/serverHelpers/serverUtilities');
const { verifyPerms } = require('#src/utility/operation_authorization');
const { setSchemaDataToGlobal } = require('#src/utility/globalSchema');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const { __setReadOnlyModeForTest } = require('#src/resources/readOnlyMode');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');

const DATABASE = 'invalidateOperation';

describe('invalidate operation', function () {
	this.timeout(10_000);
	let Cached;
	let Plain;
	let Intermediate;
	let origin;
	let sourceCalls;
	let held;
	let failing;
	let failureCode;
	let failureStatus;
	let declining;

	before(async function () {
		setupTestDBPath();
		setMainIsWorker(true);
		const attributes = [
			{ name: 'id', isPrimaryKey: true },
			{ name: 'name', indexed: true },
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
		Cached.sourcedFrom(
			class Origin extends Resource {
				static available() {
					return !declining;
				}
				// a caching table's put writes through to its source
				static put(id, record) {
					origin.set(id, { ...record });
				}
				async get() {
					const id = this.getId();
					sourceCalls.push(id);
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
		// Fill the cache for 1 and 2 only. A fill commits, then releases its record lock, after the read
		// returns, and a no-cache read that finds the lock held takes that fill's result instead of calling the source.
		for (const id of [1, 2]) {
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
	});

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
		assert.strictEqual(result.message, '1 of 2 records successfully refreshed, 1 failed to load from the source');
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

	it('refuses an id that is not a primary key value, invalidating nothing', async function () {
		await assert.rejects(invalidateRecords(request({ ids: [1, {}] })), (error) => {
			assert.strictEqual(error.statusCode, 400);
			return true;
		});
		assert.ok(!(Cached.primaryStore.getEntry(1).metadataFlags & INVALIDATED));
	});

	it('requires ids', async function () {
		await assert.rejects(invalidateRecords(request({})), (error) => {
			assert.strictEqual(error.statusCode, 400);
			assert.match(error.message, /ids/);
			return true;
		});
	});

	it('reports a missing database or table as not found', async function () {
		await assert.rejects(invalidateRecords(request({ table: 'NoSuchTable', ids: [1] })), { statusCode: 404 });
		await assert.rejects(invalidateRecords(request({ database: 'noSuchDatabase', ids: [1] })), {
			statusCode: 404,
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

		function asRole(tablePermissions) {
			return {
				...request({ ids: [1] }),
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
	});
});
