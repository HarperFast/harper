'use strict';

require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor.js');
const { table } = require('#src/resources/databases');
const { Resource } = require('#src/resources/Resource');
const { INVALIDATED, setSourceFillLockTimeoutForTesting } = require('#src/resources/Table');
const { createBlob } = require('#src/resources/blob');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { transaction } = require('#src/resources/transaction');
const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const {
	replicationConfirmation,
	setReplicationConfirmationDefaults,
	suspendDatabaseCommits,
} = require('#src/resources/DatabaseTransaction');
const { RequestTarget } = require('#src/resources/RequestTarget');
const { Response: UndiciResponse } = require('undici');
const { logger } = require('#src/utility/logging/logger');
const { REPLICATION_APPLY, setDatabaseLiveGuard } = require('#src/resources/databaseLiveGuard');

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';

describe('Incremental writes through a caching table to its source', function () {
	const BANNER = Buffer.alloc(24 * 1024, 'banner-bytes');
	const ATTRIBUTES = [
		{ name: 'id', isPrimaryKey: true },
		{ name: 'sku', indexed: true },
		{ name: 'price' },
		{ name: 'title' },
		{ name: 'revision' },
		{ name: 'banner', type: 'Blob' },
	];
	let tableCount = 0;

	function makeOrigin() {
		return {
			records: new Map(),
			gets: 0,
			puts: [],
			patches: [],
			ttl: undefined,
			stale: false,
			failure: undefined,
			unavailable: false,
			gates: [],
			putGates: [],
			putHolds: new Map(),
			putsStarted: 0,
			conditional: false,
		};
	}
	function seed(origin, id, revision = 'v1') {
		origin.records.set(id, { id, sku: 'sku-' + id, price: 10, title: 'original', revision, banner: BANNER });
	}
	async function read(origin, id, context) {
		origin.gets++;
		if (origin.ttl !== undefined) context.expiresAt = Date.now() + origin.ttl;
		const record = origin.records.get(id);
		// a gated read answers with what the origin held when it was asked
		await origin.gates.shift();
		if (origin.failure) throw origin.failure;
		if (origin.answer) return origin.answer;
		if (origin.answersStatus) return { status: origin.answersStatus, headers: {}, body: 'part' };
		if (origin.answersType)
			return new Response(JSON.stringify(record), { headers: { 'Content-Type': origin.answersType } });
		if (origin.notModified) return { status: 304, headers: {} };
		// the documented conditional read: a source that finds nothing newer answers with the cached record
		if (origin.conditional && context.replacingVersion) return context.replacingRecord;
		if (origin.unconvertible)
			return {
				...record,
				toJSON() {
					throw Object.assign(new Error('no related record'), { statusCode: 404 });
				},
			};
		return record && (record.banner ? { ...record, banner: createBlob(record.banner) } : { ...record });
	}
	function gate(origin, gates = origin.gates) {
		let open;
		gates.push(new Promise((resolve) => (open = resolve)));
		return open;
	}
	async function stored(record) {
		const plain = {};
		for (const name of Object.keys(record)) plain[name] = record[name];
		if (plain.banner) plain.banner = Buffer.from(await plain.banner.bytes());
		return plain;
	}
	async function replace(origin, id, record) {
		const plain = await stored(record);
		origin.putsStarted++;
		// a hold is for one record's next put, whichever put reaches the origin first
		const hold = origin.putHolds.get(id);
		origin.putHolds.delete(id);
		await (hold ?? origin.putGates.shift());
		origin.puts.push(plain);
		origin.records.set(id, plain);
	}
	async function merge(origin, id, update) {
		const plain = await stored(update);
		origin.patches.push(plain);
		origin.records.set(id, { ...origin.records.get(id), ...plain });
	}
	function plainSource(origin, withPatch) {
		const source = {
			get: (id, context) => read(origin, id, context),
			put: (id, record) => replace(origin, id, record),
			delete: (id) => origin.records.delete(id),
			allowStaleWhileRevalidate: () => origin.stale,
			available: () => {
				if (origin.availabilityFailure) throw origin.availabilityFailure;
				return !origin.unavailable;
			},
		};
		if (withPatch) source.patch = (id, update) => merge(origin, id, update);
		return source;
	}
	function classSource(origin, methods) {
		const Source = class extends Resource {
			static available() {
				return !origin.unavailable;
			}
			get() {
				return read(origin, this.getId(), this.getContext());
			}
		};
		if (methods.includes('put'))
			Source.prototype.put = function (record) {
				return replace(origin, this.getId(), record);
			};
		if (methods.includes('patch'))
			Source.prototype.patch = function (update) {
				return merge(origin, this.getId(), update);
			};
		if (methods.includes('delete'))
			Source.prototype.delete = function () {
				origin.records.delete(this.getId());
			};
		return Source;
	}
	function cachingTable(source, attributes = ATTRIBUTES, audit = true) {
		const Table = table({
			database: 'source_write_through_patch',
			table: 'Cache' + ++tableCount,
			attributes,
			audit,
		});
		Table.sourcedFrom(source);
		return Table;
	}

	// the fill holds the record lock until its background commit settles
	function filled(Table, id) {
		return waitFor(() => {
			const entry = Table.primaryStore.getEntry(id);
			return !Table.primaryStore.hasLock(id) && entry?.value && !(entry.metadataFlags & INVALIDATED);
		});
	}
	async function expired(Table, origin, id) {
		origin.ttl = 20;
		await Table.get(id);
		origin.ttl = undefined;
		await filled(Table, id);
		// models elapsed time: the entry has to pass its own deadline
		await waitFor(() => Table.primaryStore.getEntry(id).expiresAt < Date.now());
	}
	async function assertOrigin(origin, id, expected) {
		const record = origin.records.get(id);
		assert.ok(record, 'the origin lost the record');
		const { banner, ...fields } = record;
		assert.deepStrictEqual(fields, { id, sku: 'sku-' + id, price: 10, title: 'original', revision: 'v1', ...expected });
		assert.ok(banner && BANNER.equals(banner), 'the origin lost the blob');
	}
	async function assertCached(Table, id, expected) {
		const record = await Table.get(id);
		for (const name of Object.keys(expected)) assert.strictEqual(record[name], expected[name], name);
		assert.strictEqual(record.sku, 'sku-' + id);
		assert.ok(BANNER.equals(Buffer.from(await record.banner.bytes())), 'the cache lost the blob');
	}
	function isStub(Table, id) {
		return Boolean(Table.primaryStore.getEntry(id).metadataFlags & INVALIDATED);
	}
	async function lastLogged(Table, id) {
		const history = await Table.getHistoryOfRecord(id);
		return history[history.length - 1].type;
	}
	function applyFromPeer(Table, id, delta) {
		const version = Date.now();
		const nodeId = getIdOfRemoteNode('source-write-through-peer', Table.auditStore);
		const context = { source: {}, sourceApply: true, timestamp: version, [REPLICATION_APPLY]: true };
		return transaction(context, async () => {
			const resource = await Table.getResource(id, context);
			return resource._writeUpdate(id, delta, false, { isNotification: true, nodeId, version });
		});
	}

	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
	});

	for (const shape of ['plain object', 'Resource subclass']) {
		describe(`a ${shape} source with put and no patch`, function () {
			let Table, origin;
			before(function () {
				origin = makeOrigin();
				Table = cachingTable(
					shape === 'plain object' ? plainSource(origin, false) : classSource(origin, ['put', 'delete'])
				);
			});
			beforeEach(function () {
				origin.gets = 0;
				origin.puts.length = 0;
				origin.stale = false;
				origin.failure = undefined;
				origin.unavailable = false;
				origin.answer = undefined;
				origin.answersStatus = undefined;
				origin.answersType = undefined;
				origin.unconvertible = false;
				origin.availabilityFailure = undefined;
				origin.gates.length = 0;
				origin.putGates.length = 0;
				origin.putHolds.clear();
				origin.putsStarted = 0;
				origin.conditional = false;
			});

			it('patches a record it has cached without asking the source for it again', async function () {
				seed(origin, 'warm');
				await Table.get('warm');
				await filled(Table, 'warm');
				await Table.patch('warm', { title: 'patched' });
				assert.strictEqual(origin.gets, 1);
				await assertOrigin(origin, 'warm', { title: 'patched' });
				await assertCached(Table, 'warm', { title: 'patched', revision: 'v1' });
			});

			it('patches a record it has never read', async function () {
				seed(origin, 'cold');
				await Table.patch('cold', { title: 'patched' });
				assert.strictEqual(origin.gets, 1);
				assert.strictEqual(origin.puts.length, 1);
				await assertOrigin(origin, 'cold', { title: 'patched' });
				assert.ok(isStub(Table, 'cold'), 'the write left a live cache entry');
				assert.strictEqual(await lastLogged(Table, 'cold'), 'invalidate');
				await assertCached(Table, 'cold', { title: 'patched', revision: 'v1' });
				assert.strictEqual(origin.gets, 2);
			});

			it('logs a patch of a record it has cached as a patch', async function () {
				seed(origin, 'warm-log');
				await Table.get('warm-log');
				await filled(Table, 'warm-log');
				await Table.patch('warm-log', { title: 'patched' });
				assert.ok(!isStub(Table, 'warm-log'));
				assert.strictEqual(await lastLogged(Table, 'warm-log'), 'patch');
			});

			it('does not write a record the source failed to supply', async function () {
				seed(origin, 'unreadable');
				await expired(Table, origin, 'unreadable');
				seed(origin, 'unreadable', 'v3');
				// a read is served the expired record on this failure
				origin.failure = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
				await assert.rejects(async () => Table.patch('unreadable', { title: 'patched' }), /socket hang up/);
				origin.failure = Object.assign(new Error('forbidden'), { statusCode: 403 });
				await assert.rejects(async () => Table.patch('unreadable', { title: 'patched' }), /forbidden/);
				assert.strictEqual(origin.puts.length, 0);
				await assertOrigin(origin, 'unreadable', { revision: 'v3' });
			});

			it('does not write when its read of the source outlived the fill lock', async function () {
				setSourceFillLockTimeoutForTesting(20);
				try {
					seed(origin, 'slow');
					const answer = gate(origin);
					const patching = Table.patch('slow', { title: 'patched' });
					patching.catch(() => {});
					await waitFor(() => origin.gets === 1 && !Table.primaryStore.hasLock('slow'));
					answer();
					await assert.rejects(patching, (error) => error.statusCode === 503);
					assert.strictEqual(origin.puts.length, 0);
				} finally {
					setSourceFillLockTimeoutForTesting(undefined);
				}
			});

			it('does not take a miss reported after the fill lock lapsed as a missing record', async function () {
				setSourceFillLockTimeoutForTesting(20);
				try {
					seed(origin, 'late-miss');
					origin.failure = Object.assign(new Error('no such record'), { statusCode: 404 });
					const answer = gate(origin);
					const patching = Table.patch('late-miss', { title: 'patched' });
					patching.catch(() => {});
					await waitFor(() => origin.gets === 1 && !Table.primaryStore.hasLock('late-miss'));
					answer();
					await assert.rejects(patching, (error) => error.statusCode === 503);
					assert.strictEqual(origin.puts.length, 0);
				} finally {
					setSourceFillLockTimeoutForTesting(undefined);
				}
			});

			it('does not write a record the source supplies part of, or only accepted the request for', async function () {
				seed(origin, 'partial');
				for (const status of [206, 202]) {
					origin.answersStatus = status;
					await assert.rejects(
						async () => Table.patch('partial', { title: 'patched' }),
						(error) => error.statusCode === 502
					);
				}
				assert.strictEqual(origin.puts.length, 0);
			});

			it('does not write an answer about the record that is not the record', async function () {
				seed(origin, 'not-implemented');
				origin.answersStatus = 501;
				await assert.rejects(
					async () => Table.patch('not-implemented', { title: 'patched' }),
					(error) => error.statusCode === 502
				);
				assert.strictEqual(origin.puts.length, 0);
			});

			it('merges into the record in a Response of the source, cached or not', async function () {
				const record = { id: 'response', price: 10, title: 'original' };
				origin.records.set('response', record);
				origin.answersType = 'application/json';
				await Table.patch('response', { title: 'patched' });
				assert.deepStrictEqual(origin.puts, [{ ...record, title: 'patched' }]);
				assert.ok(isStub(Table, 'response'));
				await Table.get('response');
				await filled(Table, 'response');
				await Table.patch('response', { price: 20 });
				assert.deepStrictEqual(origin.puts[1], { ...record, title: 'patched', price: 20 });
				assert.ok(isStub(Table, 'response'));
			});

			it('does not write a Response whose body is not parsed as a record', async function () {
				origin.records.set('unparsed', { id: 'unparsed', title: 'original' });
				origin.answersType = 'application/octet-stream';
				await assert.rejects(
					async () => Table.patch('unparsed', { title: 'patched' }),
					(error) => error.statusCode === 502
				);
				origin.records.set('listed', [{ title: 'original' }]);
				origin.answersType = 'application/json';
				await assert.rejects(
					async () => Table.patch('listed', { title: 'patched' }),
					(error) => error.statusCode === 502
				);
				assert.strictEqual(origin.puts.length, 0);
			});

			const FIELDLESS = {
				'Buffer': Buffer.from('original'),
				'Uint8Array': new Uint8Array(4),
				'list': [{ title: 'original' }],
				'ArrayBuffer': new ArrayBuffer(4),
				'Map': new Map([['title', 'original']]),
				'Set': new Set(['original']),
				'Blob': new Blob(['original']),
				'file-backed Blob': createBlob(Buffer.from('original')),
				'Response.error()': Response.error(),
				'Response.error() of undici': UndiciResponse.error(),
				'Headers': new Headers({ title: 'original' }),
				'list that toJSON makes an object': Object.assign(['original'], { toJSON: () => ({ title: 'original' }) }),
				'object that toJSON makes a Map': { toJSON: () => new Map([['title', 'original']]) },
			};
			for (const name in FIELDLESS)
				it(`does not write a source's ${name}, also after a read of it`, async function () {
					origin.answer = FIELDLESS[name];
					const refused = () =>
						assert.rejects(
							async () => Table.patch(name, { title: 'patched' }),
							(error) => error.statusCode === 502
						);
					await refused();
					assert.ok(await Table.get(name, {}));
					await waitFor(() => !Table.primaryStore.hasLock(name));
					const cached = Boolean(Table.primaryStore.getEntry(name)?.value);
					assert.strictEqual(cached, ['Buffer', 'Uint8Array', 'list'].includes(name));
					await refused();
					assert.strictEqual(origin.puts.length, 0);
				});

			it('does not merge into a Buffer that a read cached', async function () {
				origin.answer = Buffer.from('original');
				await Table.get('buffer');
				await filled(Table, 'buffer');
				assert.strictEqual(Table.primaryStore.getEntry('buffer').value.type, 'Buffer');
				origin.answer = undefined;
				seed(origin, 'buffer');
				await Table.patch('buffer', { title: 'patched' });
				assert.strictEqual(origin.gets, 2);
				await assertOrigin(origin, 'buffer', { title: 'patched' });
			});

			it('does not tell the writer what the source answered with an error', async function () {
				origin.answer = { status: 500, headers: {}, body: 'upstream detail' };
				await assert.rejects(
					async () => Table.patch('failing', { title: 'patched' }),
					(error) => error.statusCode === 500 && !/upstream detail/.test(error.message)
				);
				assert.strictEqual(origin.puts.length, 0);
			});

			it('does not write a part of the record that a read cached', async function () {
				seed(origin, 'cached-part');
				origin.answersStatus = 206;
				await Table.get('cached-part');
				await filled(Table, 'cached-part');
				await assert.rejects(
					async () => Table.patch('cached-part', { title: 'patched' }),
					(error) => error.statusCode === 502
				);
				assert.strictEqual(origin.puts.length, 0);
			});

			it('creates the record when the source answers that it is missing', async function () {
				origin.answersStatus = 404;
				await Table.patch('answered-missing', { title: 'created' });
				assert.deepStrictEqual(origin.puts, [{ id: 'answered-missing', title: 'created' }]);
			});

			it('does not take a 404 thrown while converting the record as a missing record', async function () {
				origin.records.set('unconvertible', { id: 'unconvertible', title: 'original' });
				origin.unconvertible = true;
				await assert.rejects(async () => Table.patch('unconvertible', { title: 'patched' }), /no related record/);
				assert.strictEqual(origin.puts.length, 0);
			});

			it('does not take a 404 thrown by a getter of the record as a missing record', async function () {
				origin.answer = {
					price: 10,
					get status() {
						throw Object.assign(new Error('no related record'), { statusCode: 404 });
					},
				};
				await assert.rejects(async () => Table.patch('unreadable-status', { title: 'patched' }), /no related record/);
				assert.strictEqual(origin.puts.length, 0);
			});

			it('merges into a record that has a status of 0 and headers', async function () {
				const record = { id: 'zero-status', status: 0, headers: {}, price: 10 };
				origin.records.set('zero-status', record);
				await Table.patch('zero-status', { title: 'patched' });
				assert.deepStrictEqual(origin.puts, [{ ...record, title: 'patched' }]);
			});

			it('releases the record lock when looking at the cached record throws', async function () {
				seed(origin, 'unreadable');
				await Table.get('unreadable');
				await filled(Table, 'unreadable');
				const { primaryStore } = Table;
				const getEntry = primaryStore.getEntry;
				let thrown = 0;
				primaryStore.getEntry = function (...args) {
					const entry = getEntry.apply(this, args);
					if (!primaryStore.hasLock('unreadable')) return entry;
					const value = Object.create(entry.value, {
						headers: {
							get() {
								thrown++;
								throw new Error('resolver failed');
							},
						},
					});
					return { ...entry, value };
				};
				try {
					await assert.rejects(async () => Table.patch('unreadable', { title: 'patched' }), /resolver failed/);
				} finally {
					primaryStore.getEntry = getEntry;
				}
				assert.strictEqual(thrown, 1);
				assert.ok(!primaryStore.hasLock('unreadable'));
				await Table.patch('unreadable', { title: 'patched' });
				await assertOrigin(origin, 'unreadable', { title: 'patched' });
			});

			it('does not take a failed availability check as a missing record', async function () {
				if (shape !== 'plain object') this.skip();
				seed(origin, 'unchecked');
				origin.availabilityFailure = Object.assign(new Error('no such route'), { statusCode: 404 });
				await assert.rejects(async () => Table.patch('unchecked', { title: 'patched' }), /no such route/);
				assert.strictEqual(origin.gets, 0);
				assert.strictEqual(origin.puts.length, 0);
			});

			it('does not send the writer a Response the source threw to the read', async function () {
				seed(origin, 'thrown-response');
				origin.failure = new Response('upstream detail', { status: 403, headers: { 'Set-Cookie': 'a=b' } });
				await assert.rejects(
					async () => Table.patch('thrown-response', { title: 'patched' }),
					(error) => error instanceof Error && error.statusCode === 502 && !/upstream detail/.test(error.message)
				);
				assert.strictEqual(origin.puts.length, 0);
			});

			it('does not write a record the source declined to supply', async function () {
				seed(origin, 'declined');
				origin.unavailable = true;
				await assert.rejects(
					async () => Table.patch('declined', { title: 'patched' }),
					(error) => error.statusCode === 503
				);
				assert.strictEqual(origin.gets, 0);
				assert.strictEqual(origin.puts.length, 0);
				await assertOrigin(origin, 'declined', {});
			});

			it('creates the record from an update that names no field', async function () {
				await Table.patch('empty', {});
				assert.deepStrictEqual(origin.records.get('empty'), { id: 'empty' });
			});

			it('creates the record when the source reports it missing', async function () {
				origin.failure = Object.assign(new Error('no such record'), { statusCode: 404 });
				const land = gate(origin, origin.putGates);
				const patching = Table.patch('reported-missing', { title: 'created' });
				await waitFor(() => origin.putsStarted === 1);
				assert.ok(Table.primaryStore.hasLock('reported-missing'), 'the put runs without the fill lock');
				land();
				await patching;
				assert.deepStrictEqual(origin.puts, [{ id: 'reported-missing', title: 'created' }]);
			});

			it('does not write a record the source answers 304 for without having been given one', async function () {
				seed(origin, 'not-modified');
				origin.notModified = true;
				await assert.rejects(
					async () => Table.patch('not-modified', { title: 'patched' }),
					(error) => error.statusCode === 502
				);
				origin.notModified = false;
				assert.strictEqual(origin.puts.length, 0);
			});

			it('does not write a record it must not ask the source for', async function () {
				seed(origin, 'only-if-cached');
				await assert.rejects(
					async () => Table.patch('only-if-cached', { title: 'patched' }, { onlyIfCached: true }),
					(error) => error.statusCode === 504
				);
				assert.strictEqual(origin.gets, 0);
				assert.strictEqual(origin.puts.length, 0);
			});

			it('refuses a later write of a transaction that must not ask the source', async function () {
				seed(origin, 'cached-then-chained');
				await Table.get('cached-then-chained');
				await filled(Table, 'cached-then-chained');
				const context = { onlyIfCached: true };
				await assert.rejects(
					async () =>
						transaction(context, () =>
							Promise.all([
								Table.patch('cached-then-chained', { title: 'patched' }, context),
								Table.patch('cached-then-chained', { price: 20 }, context),
							])
						),
					(error) => error.statusCode === 504
				);
				assert.strictEqual(origin.gets, 1);
				assert.strictEqual(origin.puts.length, 1);
				assert.strictEqual(origin.records.get('cached-then-chained').price, 10);
			});

			it('asks the source for a cached record when the request refuses the cache', async function () {
				seed(origin, 'no-cache');
				await Table.get('no-cache');
				await filled(Table, 'no-cache');
				seed(origin, 'no-cache', 'v2');
				await Table.patch('no-cache', { title: 'patched' }, { noCache: true });
				await assertOrigin(origin, 'no-cache', { title: 'patched', revision: 'v2' });
				assert.ok(isStub(Table, 'no-cache'), 'the record the request refused stayed in the cache');
				await assertCached(Table, 'no-cache', { title: 'patched', revision: 'v2' });
			});

			it("asks the source itself after waiting on another request's fill", async function () {
				seed(origin, 'contended');
				const answer = gate(origin);
				const reading = Table.get('contended', {});
				await waitFor(() => origin.gets === 1);
				const patching = Table.patch('contended', { title: 'patched' }, { noCache: true });
				seed(origin, 'contended', 'v2');
				answer();
				await Promise.all([reading, patching]);
				await assertOrigin(origin, 'contended', { title: 'patched', revision: 'v2' });
			});

			it('writes a patch and a later put of one record to the source in that order', async function () {
				seed(origin, 'ordered');
				const answer = gate(origin);
				const context = {};
				const committing = transaction(context, () =>
					Promise.all([
						Table.patch('ordered', { title: 'patched' }, context),
						Table.put('ordered', { title: 'replacement' }, context),
					])
				);
				await waitFor(() => origin.gets === 1);
				answer();
				await committing;
				assert.deepStrictEqual(origin.records.get('ordered'), { id: 'ordered', title: 'replacement' });
			});

			it('writes a patch and a later delete of one record to the source in that order', async function () {
				seed(origin, 'removed');
				const answer = gate(origin);
				const context = {};
				const committing = transaction(context, () =>
					Promise.all([Table.patch('removed', { title: 'patched' }, context), Table.delete('removed', context)])
				);
				await waitFor(() => origin.gets === 1);
				answer();
				await committing;
				assert.ok(!origin.records.has('removed'), 'the patch was put after the delete');
			});

			it('merges a later write of a transaction onto its earlier write to a cached record', async function () {
				for (const id of ['twice-warm', 'replaced-then-patched']) {
					seed(origin, id);
					await Table.get(id);
					await filled(Table, id);
				}
				const context = {};
				await transaction(context, () =>
					Promise.all([
						Table.patch('twice-warm', { title: 'patched' }, context),
						Table.patch('twice-warm', { price: 20 }, context),
						Table.put('replaced-then-patched', { title: 'replacement' }, context),
						Table.patch('replaced-then-patched', { price: 20 }, context),
					])
				);
				await assertOrigin(origin, 'twice-warm', { title: 'patched', price: 20 });
				// the second merged onto what the source held, which the cache cannot vouch for
				assert.ok(isStub(Table, 'twice-warm'));
				assert.strictEqual(await lastLogged(Table, 'twice-warm'), 'invalidate');
				assert.deepStrictEqual(origin.records.get('replaced-then-patched'), {
					id: 'replaced-then-patched',
					title: 'replacement',
					price: 20,
				});
			});

			it('merges a later write onto what an instance held across a refresh sent to the source', async function () {
				seed(origin, 'retained-twice');
				await Table.get('retained-twice');
				await filled(Table, 'retained-twice');
				const context = {};
				await transaction(context, async () => {
					const record = await Table.update('retained-twice', context);
					seed(origin, 'retained-twice', 'v2');
					await Table.invalidate('retained-twice', {});
					await Table.get('retained-twice', {});
					await filled(Table, 'retained-twice');
					record.title = 'patched';
					await Table.patch('retained-twice', { price: 20 }, context);
				});
				await assertOrigin(origin, 'retained-twice', { title: 'patched', price: 20, revision: 'v2' });
			});

			it('merges a write that follows a publish onto the cached record', async function () {
				// a Resource subclass source without publish refuses the message
				if (shape !== 'plain object') this.skip();
				seed(origin, 'published');
				await Table.get('published');
				await filled(Table, 'published');
				const context = {};
				await transaction(context, async () => {
					await Table.publish('published', { note: 'noted' }, context);
					await Table.patch('published', { title: 'patched' }, context);
				});
				assert.strictEqual(origin.gets, 1);
				await assertOrigin(origin, 'published', { title: 'patched' });
				assert.ok(!isStub(Table, 'published'));
				assert.strictEqual(Table.primaryStore.getEntry('published').value.title, 'patched');
			});

			it('reads the source for a write that follows an invalidation in its transaction', async function () {
				for (const id of ['invalidated-then-patched', 'put-invalidated-patched']) {
					seed(origin, id);
					await Table.get(id);
					await filled(Table, id);
				}
				seed(origin, 'invalidated-then-patched', 'v2');
				const context = {};
				await transaction(context, async () => {
					await Table.invalidate('invalidated-then-patched', context);
					await Table.patch('invalidated-then-patched', { title: 'patched' }, context);
					await Table.put('put-invalidated-patched', { title: 'replacement' }, context);
					await Table.invalidate('put-invalidated-patched', context);
					await Table.patch('put-invalidated-patched', { price: 20 }, context);
				});
				await assertOrigin(origin, 'invalidated-then-patched', { title: 'patched', revision: 'v2' });
				assert.deepStrictEqual(origin.records.get('put-invalidated-patched'), {
					id: 'put-invalidated-patched',
					title: 'replacement',
					price: 20,
				});
				assert.strictEqual(origin.gets, 4);
			});

			it('sends nothing more to the source once another write failed its transaction', async function () {
				const Refusing = cachingTable(classSource(makeOrigin(), []));
				seed(origin, 'kept');
				const answer = gate(origin);
				const context = {};
				const committing = transaction(context, async () => {
					const patching = Table.patch('kept', { title: 'patched' }, context);
					const deleting = Table.delete('kept', context);
					patching.catch?.(() => {});
					deleting.catch?.(() => {});
					// LMDB stages a write once its record has loaded, and one staged after the refusal is not part of this
					await waitFor(() => {
						let staged = 0;
						for (let link = context.transaction; link; link = link.next) staged += link.writes.length;
						return staged === 2;
					});
					await Refusing.put('refused', { title: 'replacement' }, context);
				});
				await assert.rejects(committing, (error) => error.statusCode === 405);
				assert.strictEqual(origin.gets, 1);
				answer();
				// asserts a non-event: the put and the queued delete would follow the read within a few turns
				for (let turn = 0; turn < 5; turn++) await new Promise(setImmediate);
				assert.strictEqual(origin.puts.length, 0);
				await assertOrigin(origin, 'kept', {});
			});

			it('sends nothing to the source once the database stopped taking commits', async function () {
				seed(origin, 'closing');
				const answer = gate(origin);
				const patching = Promise.resolve(Table.patch('closing', { title: 'patched' }));
				patching.catch(() => {});
				await waitFor(() => origin.gets === 1);
				const suspension = suspendDatabaseCommits([Table.primaryStore.rootStore]);
				try {
					answer();
					await assert.rejects(patching, (error) => error.statusCode === 503);
				} finally {
					suspension.release();
				}
				assert.strictEqual(origin.puts.length, 0);
				await Table.patch('closing', { title: 'patched' });
				await assertOrigin(origin, 'closing', { title: 'patched' });
			});

			it('sends nothing to the source while its database is held', async function () {
				seed(origin, 'held');
				const answer = gate(origin);
				const patching = Promise.resolve(Table.patch('held', { title: 'patched' }));
				patching.catch(() => {});
				await waitFor(() => origin.gets === 1);
				let reason = 'not agreed yet';
				setDatabaseLiveGuard(Table.primaryStore.rootStore, () => reason);
				try {
					answer();
					await assert.rejects(patching, /not agreed yet/);
				} finally {
					reason = undefined;
				}
				assert.strictEqual(origin.puts.length, 0);
				await Table.patch('held', { title: 'patched' });
				await assertOrigin(origin, 'held', { title: 'patched' });
			});

			it('makes a read wait for the put, so it does not cache what the source held before', async function () {
				seed(origin, 'raced');
				const land = gate(origin, origin.putGates);
				const patching = Table.patch('raced', { title: 'patched' });
				await waitFor(() => origin.putsStarted === 1);
				const reading = Table.get('raced', {});
				land();
				await patching;
				assert.strictEqual((await reading).title, 'patched');
				await assertCached(Table, 'raced', { title: 'patched', revision: 'v1' });
			});

			it('does not send a queued write to the source once its request is aborted', async function () {
				seed(origin, 'aborted');
				const land = gate(origin, origin.putGates);
				const controller = new AbortController();
				const context = { signal: controller.signal };
				const committing = transaction(context, () =>
					Promise.all([
						Table.patch('aborted', { title: 'patched' }, context),
						Table.put('aborted', { title: 'replacement' }, context),
					])
				);
				committing.catch(() => {});
				await waitFor(() => origin.putsStarted === 1);
				controller.abort();
				land();
				await assert.rejects(committing);
				assert.strictEqual(origin.putsStarted, 1);
			});

			it('does not read the source for a write whose request is aborted while it waits for the lock', async function () {
				seed(origin, 'cancelled');
				const answer = gate(origin);
				const reading = Table.get('cancelled');
				await waitFor(() => origin.gets === 1);
				const store = Table.primaryStore;
				const { tryLock } = store;
				let waiting = false;
				store.tryLock = function (key, wake) {
					const locked = tryLock.call(this, key, wake);
					if (!locked && wake) waiting = true;
					return locked;
				};
				const controller = new AbortController();
				try {
					const patching = Table.patch('cancelled', { title: 'patched' }, { signal: controller.signal });
					const refused = assert.rejects(patching);
					await waitFor(() => waiting);
					controller.abort();
					answer();
					await refused;
				} finally {
					store.tryLock = tryLock;
				}
				await reading;
				assert.strictEqual(origin.gets, 1);
				assert.strictEqual(origin.putsStarted, 0);
			});

			it('loads the whole record after its write where the source answers a conditional read', async function () {
				seed(origin, 'conditional');
				origin.conditional = true;
				await Table.patch('conditional', { title: 'patched' });
				assert.ok(isStub(Table, 'conditional'));
				await assertCached(Table, 'conditional', { title: 'patched', revision: 'v1' });
			});

			it('keeps both of two patches to one record in a transaction', async function () {
				seed(origin, 'twice');
				const context = {};
				await transaction(context, async () => {
					await Promise.all([
						Table.patch('twice', { title: 'patched' }, context),
						Table.patch('twice', { price: 20 }, context),
					]);
				});
				await assertOrigin(origin, 'twice', { title: 'patched', price: 20 });
			});

			it('stores a patch the source applied to a record it does not hold as a stub', async function () {
				seed(origin, 'from-source');
				await Table.patch('from-source', { title: 'patched by source' }, { source: Table.source });
				assert.strictEqual(origin.puts.length, 0);
				assert.ok(isStub(Table, 'from-source'));
				assert.strictEqual(await lastLogged(Table, 'from-source'), 'invalidate');
			});

			it('reports a failed read of the source when another write of the transaction is refused', async function () {
				const Refusing = cachingTable(classSource(makeOrigin(), []));
				seed(origin, 'abandoned');
				const answer = gate(origin);
				origin.failure = new Error('origin unreachable');
				const unhandled = [];
				const record = (reason) => unhandled.push(reason);
				process.on('unhandledRejection', record);
				try {
					const context = {};
					await assert.rejects(async () =>
						transaction(context, async () => {
							const patching = Table.patch('abandoned', { title: 'patched' }, context);
							patching.catch?.(() => {});
							await Refusing.put('refused', { title: 'replacement' }, context);
							await patching;
						})
					);
					answer();
					// asserts a non-event: an unobserved rejection surfaces within a few turns
					for (let turn = 0; turn < 5; turn++) await new Promise(setImmediate);
					assert.deepStrictEqual(unhandled, []);
				} finally {
					process.off('unhandledRejection', record);
				}
				assert.strictEqual(origin.puts.length, 0);
			});

			it('merges onto the record the cache holds now, not the one an instance loaded', async function () {
				seed(origin, 'retained');
				await Table.get('retained');
				await filled(Table, 'retained');
				const context = {};
				await transaction(context, async () => {
					const record = await Table.update('retained', context);
					seed(origin, 'retained', 'v2');
					await Table.invalidate('retained', {});
					await Table.get('retained', {});
					await filled(Table, 'retained');
					record.title = 'patched';
				});
				await assertOrigin(origin, 'retained', { title: 'patched', revision: 'v2' });
			});

			it('stores a patch replicated from a peer onto a record it does not hold as a stub', async function () {
				seed(origin, 'from-peer');
				await applyFromPeer(Table, 'from-peer', { title: 'patched by peer' });
				assert.ok(isStub(Table, 'from-peer'), 'the replicated patch became a live cache entry');
				assert.strictEqual(await lastLogged(Table, 'from-peer'), 'invalidate');
				seed(origin, 'from-peer-warm');
				await Table.get('from-peer-warm');
				await filled(Table, 'from-peer-warm');
				await applyFromPeer(Table, 'from-peer-warm', { title: 'patched by peer' });
				assert.ok(!isStub(Table, 'from-peer-warm'));
				assert.strictEqual(Table.primaryStore.getEntry('from-peer-warm').value.title, 'patched by peer');
			});

			it('patches a record whose cache fill has not committed yet', async function () {
				seed(origin, 'just-read');
				await Table.get('just-read');
				await Table.patch('just-read', { title: 'patched' });
				await assertOrigin(origin, 'just-read', { title: 'patched' });
				await assertCached(Table, 'just-read', { title: 'patched', revision: 'v1' });
			});

			it('patches the current origin version of an invalidated record', async function () {
				seed(origin, 'invalidated');
				await Table.get('invalidated');
				await filled(Table, 'invalidated');
				seed(origin, 'invalidated', 'v2');
				await Table.invalidate('invalidated');
				await Table.patch('invalidated', { title: 'patched' });
				await assertOrigin(origin, 'invalidated', { title: 'patched', revision: 'v2' });
				await assertCached(Table, 'invalidated', { title: 'patched', revision: 'v2' });
			});

			it('patches the current origin version of an expired record', async function () {
				seed(origin, 'expired');
				await expired(Table, origin, 'expired');
				seed(origin, 'expired', 'v3');
				await Table.patch('expired', { title: 'patched' });
				await assertOrigin(origin, 'expired', { title: 'patched', revision: 'v3' });
				await assertCached(Table, 'expired', { title: 'patched', revision: 'v3' });
			});

			it('waits for the source even where a read would be served the expired record', async function () {
				seed(origin, 'stale');
				await expired(Table, origin, 'stale');
				seed(origin, 'stale', 'v3');
				origin.stale = true;
				await Table.patch('stale', { title: 'patched' });
				origin.stale = false;
				await assertOrigin(origin, 'stale', { title: 'patched', revision: 'v3' });
				await assertCached(Table, 'stale', { title: 'patched', revision: 'v3' });
			});

			it('writes a record the origin does not have, asking for it once', async function () {
				await Table.patch('absent', { title: 'created' });
				assert.strictEqual(origin.gets, 1);
				assert.strictEqual(origin.puts.length, 1);
				assert.strictEqual(origin.records.get('absent').title, 'created');
				assert.strictEqual((await Table.get('absent')).title, 'created');
			});

			it('saves changes made to an update() instance of a record it has never read', async function () {
				seed(origin, 'instance');
				const context = {};
				await transaction(context, async () => {
					const record = await Table.update('instance', context);
					record.title = 'patched';
				});
				await assertOrigin(origin, 'instance', { title: 'patched' });
				await assertCached(Table, 'instance', { title: 'patched', revision: 'v1' });
			});

			it('saves update() data for a record it has never read', async function () {
				seed(origin, 'instance-data');
				await Table.update('instance-data', { title: 'patched' });
				await assertOrigin(origin, 'instance-data', { title: 'patched' });
			});

			it('applies an operation to the current origin value', async function () {
				seed(origin, 'counter');
				await Table.patch('counter', { price: { __op__: 'add', value: 5 } });
				await assertOrigin(origin, 'counter', { price: 15 });
			});

			it('patches through a subclass that does not load instances', async function () {
				const Endpoint = class extends Table {
					static loadAsInstance = false;
				};
				seed(origin, 'static-cold');
				await Endpoint.patch('static-cold', { title: 'patched' });
				await assertOrigin(origin, 'static-cold', { title: 'patched' });
				seed(origin, 'static-stale');
				await expired(Table, origin, 'static-stale');
				seed(origin, 'static-stale', 'v3');
				origin.stale = true;
				await Endpoint.patch('static-stale', { title: 'patched' });
				origin.stale = false;
				await assertOrigin(origin, 'static-stale', { title: 'patched', revision: 'v3' });
			});

			it('still replaces the record on a put', async function () {
				seed(origin, 'replaced');
				await Table.put('replaced', { title: 'replacement' });
				assert.strictEqual(origin.gets, 0);
				assert.deepStrictEqual(origin.records.get('replaced'), { id: 'replaced', title: 'replacement' });
				assert.strictEqual(await lastLogged(Table, 'replaced'), 'put');
			});

			describe('writers of one cached record', function () {
				async function warm(id) {
					seed(origin, id);
					await Table.get(id);
					await filled(Table, id);
					origin.gets = 0;
				}
				// a transaction whose put for `id` has settled while its commit waits on the put for `held`
				function holdPut(id) {
					let proceed;
					origin.putHolds.set(id, new Promise((resolve) => (proceed = resolve)));
					return proceed;
				}
				function refusePut(id) {
					const refusal = Promise.reject(new Error('origin refused'));
					refusal.catch(() => {});
					origin.putHolds.set(id, refusal);
				}
				function pendingCommit(id, held, change) {
					const proceed = holdPut(held);
					const context = {};
					const committing = transaction(context, () =>
						Promise.all([Table.patch(id, change, context), Table.patch(held, { title: 'held' }, context)])
					);
					committing.catch(() => {});
					return { committing, proceed, started: waitFor(() => origin.puts.length === 1 && origin.putsStarted === 2) };
				}

				it('keep every field when they patch it at once', async function () {
					await warm('crowd');
					const fields = {};
					const writes = [];
					for (let i = 0; i < 6; i++) {
						fields['field' + i] = i;
						writes.push(Table.patch('crowd', { ['field' + i]: i }));
					}
					await Promise.all(writes);
					assert.ok(!Table.primaryStore.hasLock('crowd'));
					assert.strictEqual(origin.puts.length, 6);
					await assertOrigin(origin, 'crowd', fields);
					await assertCached(Table, 'crowd', fields);
				});

				it('keep every field when one starts before the other has committed', async function () {
					await warm('window');
					await warm('window-held');
					const first = pendingCommit('window', 'window-held', { title: 'first' });
					await first.started;
					// the lock is given back as the put settles, not held for the commit
					await waitFor(() => !Table.primaryStore.hasLock('window'));
					await Table.patch('window', { price: 20 });
					// the cache did not hold the first change yet, so the second writer asked the source
					assert.strictEqual(origin.gets, 1);
					await assertOrigin(origin, 'window', { title: 'first', price: 20 });
					first.proceed();
					await first.committing;
					await assertOrigin(origin, 'window', { title: 'first', price: 20 });
					await assertCached(Table, 'window', { title: 'first', price: 20 });
				});

				it('patch from the cache again once an earlier write has committed', async function () {
					await warm('settled');
					await Table.patch('settled', { title: 'first' });
					await Table.patch('settled', { price: 20 });
					assert.strictEqual(origin.gets, 0);
					assert.ok(!isStub(Table, 'settled'));
					await assertOrigin(origin, 'settled', { title: 'first', price: 20 });
					await assertCached(Table, 'settled', { title: 'first', price: 20 });
				});

				it('do not make a read of the record wait for a put', async function () {
					await warm('read');
					const proceed = holdPut('read');
					const patching = Table.patch('read', { title: 'patched' });
					await waitFor(() => origin.putsStarted === 1);
					assert.strictEqual((await Table.get('read')).title, 'original');
					proceed();
					await patching;
					await assertCached(Table, 'read', { title: 'patched' });
				});

				it('make a read that refuses the cache ask the source once their put ends', async function () {
					await warm('reread');
					const proceed = holdPut('reread');
					const patching = Table.patch('reread', { title: 'patched' });
					await waitFor(() => origin.putsStarted === 1);
					const reading = Table.get('reread', { noCache: true });
					proceed();
					assert.strictEqual((await reading).title, 'patched');
					assert.strictEqual(origin.gets, 1);
					await patching;
				});

				it('make a read that refuses the cache ask the source once their put fails', async function () {
					await warm('reread-refused');
					let refuse;
					origin.putHolds.set('reread-refused', new Promise((resolve, reject) => (refuse = reject)));
					const patching = Table.patch('reread-refused', { title: 'patched' });
					patching.catch(() => {});
					await waitFor(() => origin.putsStarted === 1);
					const reading = Table.get('reread-refused', { noCache: true });
					seed(origin, 'reread-refused', 'v2');
					refuse(new Error('origin refused'));
					assert.strictEqual((await reading).revision, 'v2');
					await assert.rejects(patching, /origin refused/);
				});

				it('refuse an only-if-cached write while an earlier write has not committed', async function () {
					await warm('cached-only');
					await warm('cached-only-held');
					const first = pendingCommit('cached-only', 'cached-only-held', { title: 'first' });
					await first.started;
					await assert.rejects(
						async () => Table.patch('cached-only', { price: 20 }, { onlyIfCached: true }),
						(error) => error.statusCode === 504
					);
					assert.ok(!Table.primaryStore.hasLock('cached-only'));
					first.proceed();
					await first.committing;
					await Table.patch('cached-only', { price: 30 }, { onlyIfCached: true });
					await assertOrigin(origin, 'cached-only', { title: 'first', price: 30 });
				});

				it('find the record invalidated after a write that reached the source was not committed', async function () {
					await warm('aborted');
					await warm('aborted-refused');
					refusePut('aborted-refused');
					const context = {};
					await assert.rejects(
						async () =>
							transaction(context, () =>
								Promise.all([
									Table.patch('aborted', { title: 'kept by the source' }, context),
									Table.patch('aborted-refused', { title: 'refused' }, context),
								])
							),
						/origin refused/
					);
					// the refusal ends the transaction while the other put can still be on its way
					await waitFor(() => origin.puts.length === 1);
					await assertOrigin(origin, 'aborted', { title: 'kept by the source' });
					// the source holds the change, so the entry is no longer a base or an answer
					await waitFor(() => isStub(Table, 'aborted'));
					assert.strictEqual(await lastLogged(Table, 'aborted'), 'invalidate');
					// the put the source refused changed nothing there
					assert.ok(!isStub(Table, 'aborted-refused'));
					await Table.patch('aborted', { price: 20 });
					await assertOrigin(origin, 'aborted', { title: 'kept by the source', price: 20 });
					await assertCached(Table, 'aborted', { title: 'kept by the source', price: 20 });
					// counted out by the invalidation: the next write merges onto the cache again
					await filled(Table, 'aborted');
					origin.gets = 0;
					await Table.patch('aborted', { revision: 'v2' });
					assert.strictEqual(origin.gets, 0);
					await assertOrigin(origin, 'aborted', { title: 'kept by the source', price: 20, revision: 'v2' });
				});

				(isLMDB ? it.skip : it)('find the record invalidated when the store rejects the commit', async function () {
					await warm('unstored');
					const { Transaction } = require('../rocksdbBindings.mts').rocksdbBindings();
					const targetDb = Table.primaryStore.store.db;
					const originalCommit = Transaction.prototype.commit;
					let rejected = 0;
					Transaction.prototype.commit = async function (...args) {
						if (this.store?.db !== targetDb) return originalCommit.apply(this, args);
						Transaction.prototype.commit = originalCommit;
						rejected++;
						throw Object.assign(new Error('terminal storage error'), { code: 'ERR_IO' });
					};
					try {
						await assert.rejects(Table.patch('unstored', { title: 'kept by the source' }), /terminal storage error/);
					} finally {
						Transaction.prototype.commit = originalCommit;
					}
					assert.strictEqual(rejected, 1);
					await assertOrigin(origin, 'unstored', { title: 'kept by the source' });
					await waitFor(() => isStub(Table, 'unstored'));
					await Table.patch('unstored', { price: 20 });
					await assertOrigin(origin, 'unstored', { title: 'kept by the source', price: 20 });
				});

				it('find the record invalidated when a later write of the transaction fails while committing', async function () {
					await warm('rolled-back');
					await warm('uncommittable');
					const context = {};
					await assert.rejects(
						async () =>
							transaction(context, () =>
								Promise.all([
									Table.patch('rolled-back', { title: 'kept by the source' }, context),
									// a record cannot hold a record, which the commit finds after the puts
									Table.patch('uncommittable', { getRecord: true }, context),
								])
							),
						/Can not assign a record to a record/
					);
					await waitFor(() => origin.records.get('rolled-back').title === 'kept by the source');
					await waitFor(() => isStub(Table, 'rolled-back'));
					await Table.patch('rolled-back', { price: 20 });
					await assertOrigin(origin, 'rolled-back', { title: 'kept by the source', price: 20 });
				});

				it('keep asking the source where residency keeps the entry of a write that was not committed', async function () {
					const origin = makeOrigin();
					const Table = cachingTable(plainSource(origin, false));
					Table.setResidencyById(() => undefined);
					for (const id of ['resident', 'resident-refused']) {
						seed(origin, id);
						await Table.get(id);
						await filled(Table, id);
					}
					const refusal = Promise.reject(new Error('origin refused'));
					refusal.catch(() => {});
					origin.putHolds.set('resident-refused', refusal);
					const context = {};
					await assert.rejects(
						async () =>
							transaction(context, () =>
								Promise.all([
									Table.patch('resident', { title: 'kept by the source' }, context),
									Table.patch('resident-refused', { title: 'refused' }, context),
								])
							),
						/origin refused/
					);
					await waitFor(() => origin.puts.length === 1);
					origin.gets = 0;
					await Table.patch('resident', { price: 20 });
					assert.strictEqual(origin.gets, 1);
					await assertOrigin(origin, 'resident', { title: 'kept by the source', price: 20 });
				});

				it('release the record and keep the cached one when the put fails', async function () {
					await warm('refused');
					refusePut('refused');
					await assert.rejects(async () => Table.patch('refused', { title: 'patched' }), /origin refused/);
					assert.ok(!Table.primaryStore.hasLock('refused'));
					await assertOrigin(origin, 'refused', {});
					// the source refused it, so the cached record still stands and is merged onto again
					await Table.patch('refused', { title: 'patched' });
					assert.strictEqual(origin.gets, 0);
					assert.ok(!isStub(Table, 'refused'));
					await assertOrigin(origin, 'refused', { title: 'patched' });
				});
			});
		});
	}

	for (const audited of [true, false])
		for (const put of ['a synchronous', 'an asynchronous']) {
			describe(`a commit that keeps a newer cached record than ${put} put it made, ${audited ? '' : 'not '}audited`, function () {
				let Table, records, refused, gets, stale, invalidate, held, warnings, warn;
				before(function () {
					records = new Map();
					Table = cachingTable(
						{
							get(id) {
								gets++;
								return { ...records.get(id) };
							},
							put(id, record) {
								if (refused === id) throw new Error('origin refused');
								const store = () => void records.set(id, { ...record });
								return put === 'a synchronous' ? store() : new Promise(setImmediate).then(store);
							},
							allowStaleWhileRevalidate: () => stale,
						},
						[{ name: 'id', isPrimaryKey: true }, { name: 'title' }, { name: 'price' }],
						audited
					);
					invalidate = Table.invalidate;
				});
				beforeEach(function () {
					refused = undefined;
					stale = false;
					gets = 0;
					held = new Map();
					warnings = [];
					warn = logger.warn;
					logger.warn = (...args) => warnings.push(args);
				});
				afterEach(function () {
					logger.warn = warn;
					Table.invalidate = invalidate;
					for (const release of held.values()) release();
				});
				function holdInvalidations() {
					Table.invalidate = (target, context) =>
						new Promise((resolve) =>
							held.set(target.id, () => {
								if (held.delete(target.id)) resolve(invalidate.call(Table, target, context));
							})
						);
				}
				// the context of a write that is older than the cached records, which its commit then keeps
				async function outrun(...ids) {
					for (const id of ids) await Table.put(id, { id, title: 'original', price: 10 });
					return { timestamp: Math.min(...ids.map((id) => Table.primaryStore.getEntry(id).version)) - 1 };
				}

				it('answers the writer once every such record is invalidated', async function () {
					const context = await outrun('first', 'second');
					holdInvalidations();
					let answered = false;
					const writing = transaction(context, () =>
						Promise.all(['first', 'second'].map((id) => Table.patch(id, { title: 'patched' }, context)))
					).then(() => (answered = true));
					await waitFor(() => held.size === 2);
					held.get('first')();
					await waitFor(() => isStub(Table, 'first'));
					await Table.put('unrelated', { id: 'unrelated', title: 'later' });
					assert.strictEqual(answered, false);
					assert.strictEqual(isStub(Table, 'second'), false);
					held.get('second')();
					await writing;
					for (const id of ['first', 'second']) {
						assert.strictEqual(isStub(Table, id), true);
						const { title, price } = await Table.get(id);
						assert.deepStrictEqual({ title, price }, { title: 'patched', price: 10 });
					}
				});

				it('invalidates a record that took only some fields of the write', async function () {
					await Table.put('partial', { id: 'partial', title: 'original' });
					const { version } = Table.primaryStore.getEntry('partial');
					await Table.patch('partial', { title: 'newer' });
					const newer = Table.primaryStore.getEntry('partial').version;
					await Table.patch('partial', { title: 'patched', price: 20 }, { timestamp: (version + newer) / 2 });
					assert.deepStrictEqual(records.get('partial'), { id: 'partial', title: 'patched', price: 20 });
					assert.strictEqual(isStub(Table, 'partial'), true);
					assert.strictEqual((await Table.get('partial')).title, 'patched');
				});

				it('invalidates a record in which a newer add changed what the write set', async function () {
					await Table.put('added', { id: 'added', title: 'original', price: 10 });
					const { version } = Table.primaryStore.getEntry('added');
					await Table.patch('added', { price: { __op__: 'add', value: 5 } });
					const newer = Table.primaryStore.getEntry('added').version;
					await Table.patch('added', { price: 20 }, { timestamp: (version + newer) / 2 });
					assert.strictEqual(records.get('added').price, 20);
					assert.strictEqual((await Table.get('added')).price, 20);
				});

				it('keeps a record that took every field of the write it was resequenced behind', async function () {
					await Table.put('disjoint', { id: 'disjoint', title: 'original' });
					const { version } = Table.primaryStore.getEntry('disjoint');
					await Table.patch('disjoint', { title: 'newer' });
					const newer = Table.primaryStore.getEntry('disjoint').version;
					await Table.patch('disjoint', { price: 20 }, { timestamp: (version + newer) / 2 });
					assert.strictEqual(isStub(Table, 'disjoint'), false);
					await Table.patch('disjoint', { title: 'last' });
					assert.strictEqual(gets, 0);
					assert.deepStrictEqual(records.get('disjoint'), { id: 'disjoint', title: 'last', price: 20 });
				});

				it('keeps a record that took a NaN of the write it was resequenced behind', async function () {
					await Table.put('not-a-number', { id: 'not-a-number', title: 'original' });
					const { version } = Table.primaryStore.getEntry('not-a-number');
					await Table.patch('not-a-number', { title: 'newer' });
					const newer = Table.primaryStore.getEntry('not-a-number').version;
					await Table.patch('not-a-number', { price: NaN }, { timestamp: (version + newer) / 2 });
					assert.strictEqual(isStub(Table, 'not-a-number'), false);
				});

				it('invalidates a record whose key has a part that is an object', async function () {
					const id = ['part', Buffer.from('key')];
					const target = Object.assign(new RequestTarget(), { id });
					await Table.put(target, { id, title: 'original', price: 10 });
					const { version } = Table.primaryStore.getEntry(id);
					await Table.patch(target, { title: 'patched' }, { timestamp: version - 1 });
					assert.strictEqual(isStub(Table, id), true);
				});

				it('answers the writer when the record cannot be invalidated, and asks the source for the next write', async function () {
					const context = await outrun('kept');
					Table.invalidate = async () => {
						throw new Error('invalidation refused');
					};
					await Table.patch('kept', { title: 'patched' }, context);
					const logged = warnings.filter(
						([message]) => message.includes('Could not invalidate record') && message.includes('kept')
					);
					assert.strictEqual(logged.length, 1);
					assert.strictEqual(logged[0][1].message, 'invalidation refused');
					assert.ok(!isStub(Table, 'kept'));
					await Table.patch('kept', { price: 20 });
					assert.strictEqual(gets, 1);
					assert.deepStrictEqual(records.get('kept'), { id: 'kept', title: 'patched', price: 20 });
				});

				it('invalidates an expired record, which stale-while-revalidate would still serve', async function () {
					stale = true;
					await Table.put('expired', { id: 'expired', title: 'original', price: 10 }, { expiresAt: Date.now() + 20 });
					const { version, expiresAt } = Table.primaryStore.getEntry('expired');
					await waitFor(() => expiresAt < Date.now());
					await Table.patch('expired', { title: 'patched' }, { timestamp: version - 1 });
					assert.strictEqual(isStub(Table, 'expired'), true);
					assert.strictEqual((await Table.get('expired')).title, 'patched');
				});

				it('does not wait for peers to confirm the invalidation', async function () {
					const context = await outrun('unconfirmed');
					const confirmed = [];
					replicationConfirmation((database) => void confirmed.push(database));
					setReplicationConfirmationDefaults({ writes: 1 });
					try {
						await Table.patch('unconfirmed', { title: 'patched' }, { ...context, replicatedConfirmation: 0 });
					} finally {
						setReplicationConfirmationDefaults({});
						replicationConfirmation(undefined);
					}
					assert.strictEqual(isStub(Table, 'unconfirmed'), true);
					assert.deepStrictEqual(confirmed, []);
				});

				it('fails an aborted transaction without waiting for the invalidation', async function () {
					await outrun('aborted', 'refused');
					holdInvalidations();
					refused = 'refused';
					const context = {};
					let failure;
					(async () =>
						transaction(context, async () => {
							await Table.patch('aborted', { title: 'patched' }, context);
							await Table.patch('refused', { title: 'refused' }, context);
						}))().catch((error) => (failure = error));
					await waitFor(() => failure && held.has('aborted'));
					assert.match(failure.message, /origin refused/);
					assert.ok(!isStub(Table, 'aborted'));
					held.get('aborted')();
					await waitFor(() => isStub(Table, 'aborted'));
				});

				it('keeps asking the source while a record from a faster clock outranks the invalidation', async function () {
					await outrun('ahead');
					const version = Date.now() + 60_000;
					const nodeId = getIdOfRemoteNode('source-write-through-peer', Table.auditStore);
					const context = { source: {}, sourceApply: true, timestamp: version, [REPLICATION_APPLY]: true };
					await transaction(context, async () => {
						const resource = await Table.getResource('ahead', context);
						const record = { id: 'ahead', title: 'original', price: 10 };
						return resource._writeUpdate('ahead', record, true, { isNotification: true, nodeId, version });
					});
					let finished = false;
					Table.invalidate = (...args) => invalidate.apply(Table, args).finally(() => (finished = true));
					await Table.patch('ahead', { title: 'patched' }, { timestamp: Date.now() });
					await waitFor(() => finished);
					assert.strictEqual(Table.primaryStore.getEntry('ahead').version, version);
					await Table.patch('ahead', { price: 20 });
					assert.strictEqual(gets, 1);
					assert.deepStrictEqual(records.get('ahead'), { id: 'ahead', title: 'patched', price: 20 });
				});
			});
		}

	describe('a record that holds nested objects', function () {
		const DETAILS = { size: 1, box: { width: 2 }, draft: true };
		const NESTED = [{ name: 'id', isPrimaryKey: true }, { name: 'title' }, { name: 'details' }];
		let Table, records, puts, supply;
		before(function () {
			records = new Map();
			Table = cachingTable(
				{
					get: (id) => (supply ? supply(id) : structuredClone(records.get(id))),
					// throws for a nested object of a tracked record
					put: (id, record) => {
						const plain = structuredClone({ ...record });
						puts.push(plain);
						records.set(id, plain);
					},
				},
				NESTED
			);
		});
		beforeEach(function () {
			puts = [];
			supply = undefined;
		});

		for (const cached of [true, false]) {
			it(`is put whole after an update() spreads one and deletes from it, ${cached ? '' : 'not '}cached`, async function () {
				const id = `nested-${cached}`;
				records.set(id, { id, title: 'original', details: DETAILS });
				if (cached) {
					await Table.get(id);
					await filled(Table, id);
				}
				await transaction({ noCache: !cached }, async (context) => {
					const record = await Table.update(id, context);
					await record.ensureLoaded();
					record.details = { ...record.details, note: 'checked' };
					delete record.details.draft;
				});
				const expected = { id, title: 'original', details: { size: 1, box: { width: 2 }, note: 'checked' } };
				assert.deepStrictEqual(puts, [expected]);
				assert.strictEqual(isStub(Table, id), !cached);
				assert.deepStrictEqual(JSON.parse(JSON.stringify(await Table.get(id))), expected);
			});
		}

		it('is put as plain data where the source answers with nested objects of a tracked record', async function () {
			const Origin = table({ database: 'source_write_through_patch', table: 'NestedOrigin', attributes: NESTED });
			await Origin.put({ id: 'tracked', title: 'original', details: DETAILS });
			supply = (id) =>
				transaction(async (context) => {
					const record = await Origin.update(id, context);
					return { id, title: record.title, details: record.details };
				});
			await Table.patch('tracked', { title: 'patched' });
			assert.deepStrictEqual(puts, [{ id: 'tracked', title: 'patched', details: DETAILS }]);
		});
	});

	describe('many cached records patched in one transaction', function () {
		it('are merged from the cache, whatever they share with each other', async function () {
			const records = new Map();
			let gets = 0;
			const Table = cachingTable(
				{
					get: (id) => {
						gets++;
						return { ...records.get(id) };
					},
					put: (id, record) => void records.set(id, { ...record }),
				},
				[{ name: 'id', isPrimaryKey: true }, { name: 'title' }, { name: 'price' }]
			);
			// more records than the table has stripes for its pending writes
			const ids = Array.from({ length: 1100 }, (_, i) => 'row-' + i);
			for (const id of ids) records.set(id, { id, title: 'original', price: 10 });
			// in batches: the queue of reads waiting on a source is bounded
			for (let i = 0; i < ids.length; i += 50) await Promise.all(ids.slice(i, i + 50).map((id) => Table.get(id)));
			await waitFor(() => ids.every((id) => !Table.primaryStore.hasLock(id) && Table.primaryStore.getEntry(id)?.value));
			gets = 0;
			const context = {};
			await transaction(context, () => Promise.all(ids.map((id) => Table.patch(id, { price: 20 }, context))));
			assert.strictEqual(gets, 0);
			for (const id of ids) assert.deepStrictEqual(records.get(id), { id, title: 'original', price: 20 });
			assert.ok(ids.every((id) => !(Table.primaryStore.getEntry(id).metadataFlags & INVALIDATED)));
		});
	});

	for (const shape of ['plain object', 'Resource subclass']) {
		describe(`a ${shape} source with patch`, function () {
			let Table, origin;
			before(function () {
				origin = makeOrigin();
				Table = cachingTable(
					shape === 'plain object' ? plainSource(origin, true) : classSource(origin, ['put', 'patch', 'delete'])
				);
			});
			beforeEach(function () {
				origin.gets = 0;
				origin.puts.length = 0;
				origin.patches.length = 0;
			});

			async function assertReloads(id, expected, logged = 'invalidate') {
				assert.deepStrictEqual(origin.patches, [{ title: 'patched' }]);
				assert.strictEqual(origin.puts.length, 0);
				assert.ok(isStub(Table, id), 'the patch became a live cache entry');
				assert.strictEqual(await lastLogged(Table, id), logged);
				const gets = origin.gets;
				await assertCached(Table, id, expected);
				assert.strictEqual(origin.gets, gets + 1);
			}

			it('merges a patch into a record it has cached', async function () {
				seed(origin, 'warm');
				await Table.get('warm');
				await filled(Table, 'warm');
				await Table.patch('warm', { title: 'patched' });
				assert.deepStrictEqual(origin.patches, [{ title: 'patched' }]);
				assert.ok(!isStub(Table, 'warm'));
				await assertCached(Table, 'warm', { title: 'patched', revision: 'v1' });
				assert.strictEqual(origin.gets, 1);
			});

			it('leaves a record it has never read to be loaded from the source', async function () {
				seed(origin, 'cold');
				await Table.patch('cold', { title: 'patched' });
				assert.strictEqual(origin.gets, 0);
				await assertReloads('cold', { title: 'patched', revision: 'v1' });
			});

			it('leaves an expired record to be loaded from the source', async function () {
				seed(origin, 'expired');
				await expired(Table, origin, 'expired');
				seed(origin, 'expired', 'v3');
				origin.gets = 0;
				await Table.patch('expired', { title: 'patched' });
				assert.strictEqual(origin.gets, 0);
				await assertReloads('expired', { title: 'patched', revision: 'v3' });
			});

			it('leaves an invalidated record to be loaded from the source', async function () {
				seed(origin, 'invalidated');
				await Table.get('invalidated');
				await filled(Table, 'invalidated');
				seed(origin, 'invalidated', 'v2');
				await Table.invalidate('invalidated');
				await Table.patch('invalidated', { title: 'patched' });
				// its base carries the flag, which replay and peers hold too
				await assertReloads('invalidated', { title: 'patched', revision: 'v2' }, 'patch');
			});
		});
	}

	describe('a table whose primary key has a name that a Buffer has when stored', function () {
		for (const key of ['type', 'data'])
			it(`does not merge into a cached Buffer whose ${key} is the key`, async function () {
				const puts = [];
				let answer = Buffer.from('original');
				const Table = cachingTable({ get: () => answer, put: (id, record) => void puts.push({ ...record }) }, [
					{ name: key, isPrimaryKey: true },
					{ name: 'title' },
					{ name: 'price' },
				]);
				await Table.get('stamped');
				await filled(Table, 'stamped');
				answer = { [key]: 'stamped', title: 'original', price: 10 };
				await Table.patch('stamped', { title: 'patched' });
				assert.deepStrictEqual(puts, [{ [key]: 'stamped', title: 'patched', price: 10 }]);
			});
	});

	describe('a table whose updated time has a name that a stored answer has', function () {
		for (const [name, answerOf] of [
			['type', () => Buffer.from('original')],
			['data', () => Buffer.from('original')],
			['body', () => new Response('original', { headers: { 'content-type': 'application/octet-stream' } })],
		])
			it(`does not merge into a cached answer whose ${name} it replaced`, async function () {
				const puts = [];
				let answer = answerOf();
				const Table = cachingTable({ get: () => answer, put: (id, record) => void puts.push({ ...record }) }, [
					{ name: 'id', isPrimaryKey: true },
					{ name, assignUpdatedTime: true },
					{ name: 'title' },
					{ name: 'price' },
				]);
				await Table.get('stamped');
				await filled(Table, 'stamped');
				assert.strictEqual(typeof Table.primaryStore.getEntry('stamped').value[name], 'number');
				answer = { id: 'stamped', title: 'original', price: 10 };
				await Table.patch('stamped', { title: 'patched' });
				assert.deepStrictEqual(
					puts.map(({ id, title, price, headers }) => ({ id, title, price, headers })),
					[{ id: 'stamped', title: 'patched', price: 10, headers: undefined }]
				);
			});
	});

	describe('a Resource subclass source whose patch is a class field', function () {
		for (const ownFactory of [false, true])
			it(`is given the change${ownFactory ? ' when it has its own getResource' : ''}`, async function () {
				const origin = makeOrigin();
				const Source = class extends classSource(origin, ['put']) {
					patch = (update) => merge(origin, this.getId(), update);
				};
				if (ownFactory)
					Source.getResource = async function (target, context) {
						return new this(target.id, context);
					};
				const Table = cachingTable(Source);
				seed(origin, 'field');
				await Table.patch('field', { title: 'patched' });
				assert.ok(isStub(Table, 'field'));
				await assertCached(Table, 'field', { title: 'patched', price: 10 });
				await filled(Table, 'field');
				await Table.patch('field', { price: 20 });
				assert.ok(!isStub(Table, 'field'));
				assert.deepStrictEqual(
					origin.patches.map(({ title, price }) => ({ title, price })),
					[
						{ title: 'patched', price: undefined },
						{ title: undefined, price: 20 },
					]
				);
				assert.strictEqual(origin.puts.length, 0);
				await assertOrigin(origin, 'field', { title: 'patched', price: 20 });
			});

		it('is not constructed without an id by a read, and an answer without fields is not cached', async function () {
			const origin = makeOrigin();
			const ids = [];
			const Table = cachingTable(
				class extends classSource(origin, ['put']) {
					constructor(id, context) {
						super(id, context);
						ids.push(id);
					}
					patch = (update) => merge(origin, this.getId(), update);
				}
			);
			ids.length = 0; // sourcedFrom() looks for a subscription with an instance of its own
			origin.answer = new Map([['title', 'original']]);
			assert.ok(await Table.get('mapped', {}));
			await waitFor(() => !Table.primaryStore.hasLock('mapped'));
			// a replacement by a user with attribute permissions is put, merged into what the cache holds
			assert.strictEqual(Table.primaryStore.getEntry('mapped')?.value, undefined);
			assert.deepStrictEqual(ids, ['mapped']);
		});

		it('is given the change when its constructor needs a request', async function () {
			const origin = makeOrigin();
			const context = { user: { username: 'ann' } };
			class NeedsUser extends classSource(origin, ['put']) {
				constructor(id, context) {
					super(id, context);
					this.caller = context.user.username;
				}
			}
			const Table = cachingTable(
				class extends NeedsUser {
					patch = (update) => merge(origin, this.getId(), { ...update, revision: this.caller });
				}
			);
			seed(origin, 'called');
			await Table.patch('called', { title: 'patched' }, context);
			await assertOrigin(origin, 'called', { title: 'patched', revision: 'ann' });
			// without a patch, it is refused as any class whose patch cannot be found
			await assert.rejects(
				async () => cachingTable(NeedsUser).patch('called', { title: 'again' }, context),
				(error) => error.statusCode === 405
			);
			assert.strictEqual(origin.puts.length, 0);
		});
	});

	describe('a Resource subclass source whose put is a class field', function () {
		it('stores a change replicated from a peer onto a record it does not hold as a stub', async function () {
			const origin = makeOrigin();
			const Table = cachingTable(
				class extends classSource(origin, []) {
					put = (record) => replace(origin, this.getId(), record);
				}
			);
			seed(origin, 'from-peer');
			await applyFromPeer(Table, 'from-peer', { title: 'patched by peer' });
			assert.ok(isStub(Table, 'from-peer'), 'the replicated change became a live cache entry');
		});
	});

	describe('a Resource subclass source with only get', function () {
		let Table, origin;
		before(function () {
			origin = makeOrigin();
			Table = cachingTable(classSource(origin, []));
		});

		for (const [method, write] of [
			['put', () => Table.put('read-only', { title: 'replacement' })],
			['patch', () => Table.patch('read-only', { title: 'patched' })],
			['delete', () => Table.delete('read-only')],
		]) {
			it(`refuses a ${method}`, async function () {
				seed(origin, 'read-only');
				await assert.rejects(
					async () => write(),
					(error) => error.statusCode === 405
				);
				await assertOrigin(origin, 'read-only', {});
			});
		}
	});

	describe('a plain object source with only get', function () {
		let Table, origin;
		before(function () {
			origin = makeOrigin();
			Table = cachingTable({ get: (id, context) => read(origin, id, context) });
		});

		it('keeps a patch that creates a local record', async function () {
			await Table.patch('local', { title: 'local only' });
			assert.ok(!isStub(Table, 'local'));
			assert.strictEqual(await lastLogged(Table, 'local'), 'patch');
			assert.strictEqual((await Table.get('local')).title, 'local only');
		});

		it('keeps a local record a peer created with a patch', async function () {
			await applyFromPeer(Table, 'local-on-peer', { title: 'local only' });
			assert.ok(!isStub(Table, 'local-on-peer'));
			assert.strictEqual((await Table.get('local-on-peer')).title, 'local only');
		});
	});

	describe('a source that cannot be read', function () {
		it("is put the table's own record with the patch, when it is a plain object", async function () {
			const origin = makeOrigin();
			const Table = cachingTable({ put: (id, record) => replace(origin, id, record) });
			await Table.put('own', { title: 'first', price: 1 });
			await Table.patch('own', { price: 2 });
			assert.deepStrictEqual(origin.records.get('own'), { id: 'own', title: 'first', price: 2 });
		});

		it("is put the table's own record with the patch, when it is a class with a static put that is not a Resource", async function () {
			const origin = makeOrigin();
			const Table = cachingTable(
				class {
					static put(id, record) {
						return replace(origin, id, record);
					}
				}
			);
			await Table.put('own', { title: 'first', price: 1 });
			await Table.patch('own', { price: 2 });
			assert.deepStrictEqual(origin.records.get('own'), { id: 'own', title: 'first', price: 2 });
		});

		it('applies an operation that follows a put of its transaction once', async function () {
			// LMDB runs the hook at commit, where the instance does not hold the put yet
			if (isLMDB) this.skip();
			const origin = makeOrigin();
			const Table = cachingTable({ put: (id, record) => replace(origin, id, record) });
			const context = {};
			await transaction(context, () =>
				Promise.all([
					Table.put('own', { title: 'first', price: 10 }, context),
					Table.patch('own', { price: { __op__: 'add', value: 5 } }, context),
				])
			);
			assert.deepStrictEqual(origin.records.get('own'), { id: 'own', title: 'first', price: 15 });
		});

		it('refuses a patch when it is a Resource subclass with only a static put', async function () {
			const origin = makeOrigin();
			const Source = class extends Resource {
				static put(id, record) {
					return replace(origin, id, record);
				}
			};
			const Table = cachingTable(Source);
			await Table.put('own', { title: 'first', price: 1 });
			await assert.rejects(
				async () => Table.patch('own', { price: 2 }),
				(error) => error.statusCode === 405
			);
			assert.deepStrictEqual(origin.records.get('own'), { id: 'own', title: 'first', price: 1 });
		});

		it('refuses a patch when it is a Resource subclass with only put', async function () {
			const origin = makeOrigin();
			const Source = class extends Resource {
				put(record) {
					return replace(origin, this.getId(), record);
				}
			};
			const Table = cachingTable(Source);
			await Table.put('own', { title: 'first', price: 1 });
			await assert.rejects(
				async () => Table.patch('own', { price: 2 }),
				(error) => error.statusCode === 405
			);
			assert.deepStrictEqual(origin.records.get('own'), { id: 'own', title: 'first', price: 1 });
		});
	});

	describe('a table that assigns a created time', function () {
		it('keeps the created time of the record the source holds', async function () {
			const origin = makeOrigin();
			const Table = cachingTable(plainSource(origin, false), [
				...ATTRIBUTES,
				{ name: 'created', type: 'Float', assignCreatedTime: true },
			]);
			seed(origin, 'aged');
			origin.records.get('aged').created = 1000;
			await Table.patch('aged', { title: 'patched' });
			assert.strictEqual(origin.records.get('aged').created, 1000);
			await Table.patch('new', { title: 'created' });
			assert.ok(origin.records.get('new').created > 1000);
		});

		it('gives one to a record the source lost, whose cached entry is invalidated', async function () {
			const origin = makeOrigin();
			const Table = cachingTable(plainSource(origin, false), [
				...ATTRIBUTES,
				{ name: 'created', type: 'Float', assignCreatedTime: true },
			]);
			seed(origin, 'lost');
			await Table.patch('lost', { title: 'patched' });
			assert.ok(isStub(Table, 'lost'));
			origin.records.delete('lost');
			await Table.patch('lost', { title: 'created' });
			const { created, ...fields } = origin.records.get('lost');
			assert.deepStrictEqual(fields, { id: 'lost', title: 'created' });
			assert.ok(created > 1000);
		});
	});

	describe('a table that computes an attribute a stored Response has', function () {
		function computingTable(origin, name) {
			const Table = cachingTable(plainSource(origin, false), [...ATTRIBUTES, { name, computed: true }]);
			Table.setComputedAttribute(name, () => {
				throw new Error('resolver failed');
			});
			return Table;
		}

		for (const name of ['headers', 'body'])
			it(`does not compute ${name} for a write of another attribute`, async function () {
				const origin = makeOrigin();
				const Table = computingTable(origin, name);
				seed(origin, 'computed');
				const stored = name === 'headers' ? {} : { headers: { kept: true } };
				Object.assign(origin.records.get('computed'), stored);
				await Table.get('computed');
				await filled(Table, 'computed');
				await Table.patch('computed', { title: 'patched' });
				// one with stored headers and a computed body cannot be told from a stored Response
				assert.strictEqual(origin.gets, name === 'headers' ? 1 : 2);
				await assertOrigin(origin, 'computed', { title: 'patched', ...stored });
			});

		it('does not merge into a stored Response whose headers it hides', async function () {
			const origin = makeOrigin();
			const Table = computingTable(origin, 'headers');
			const record = { id: 'hidden', price: 10, title: 'original' };
			origin.records.set('hidden', record);
			origin.answersType = 'application/json';
			await Table.get('hidden');
			await filled(Table, 'hidden');
			await Table.patch('hidden', { title: 'patched' });
			assert.deepStrictEqual(origin.puts, [{ ...record, title: 'patched' }]);
		});
	});

	describe('a table without a primary key attribute', function () {
		it('puts a record for an update that names no field and creates it', async function () {
			const puts = [];
			const Table = cachingTable(
				{ get: () => undefined, put: (id, record) => void puts.push([id, record && { ...record }]) },
				[{ name: 'title' }]
			);
			await Table.patch('keyless', {});
			assert.deepStrictEqual(puts, [['keyless', {}]]);
		});
	});
});
