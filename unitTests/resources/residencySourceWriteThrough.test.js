'use strict';

require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table, databases } = require('#src/resources/databases');
const { loadGQLSchema } = require('#src/resources/graphql');
const { transaction } = require('#src/resources/transaction');
const { setSourceFillLockTimeoutForTesting } = require('#src/resources/Table');
const { createBlob } = require('#src/resources/blob');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { server } = require('#src/server/Server');
const env = require('#src/utility/environment/environmentManager');
const { setResidencyPlacementGuard, setResidencyBaselineGuard } = require('#src/resources/residencyMaps');

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
const SELF = server.hostname;

describe('Residency-backed partial writes in put-only source fallback (harper#5709)', function () {
	this.timeout(20_000);
	let tableSeq = 0;

	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
	});

	afterEach(() => {
		setSourceFillLockTimeoutForTesting(undefined);
		setResidencyPlacementGuard(undefined);
		setResidencyBaselineGuard(undefined);
	});

	function makeTable(extra = {}) {
		const name = `ResidencyWriteThrough_${++tableSeq}`;
		return table({
			database: 'residency_wt_test',
			table: name,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'title' },
				{ name: 'price' },
				{ name: 'sku' },
				{ name: 'count' },
				{ name: 'banner', type: 'Blob' },
				{ name: 'createdAt', assignCreatedTime: true },
				...(extra.extraAttributes ?? []),
			],
			audit: extra.audit ?? true,
			expiration: extra.expiration,
			eviction: extra.eviction,
		});
	}

	function makeOrigin(initial = {}) {
		const records = new Map(Object.entries(initial));
		return {
			records,
			gets: 0,
			puts: 0,
			patches: 0,
			deletes: 0,
			putPayloads: [],
			getGates: [],
			putGates: [],
			available: true,
			returnSameRef: false,
			asResponse: false,
			responseStatus: 200,
			errorOnGet: null,
			errorOnPut: null,
		};
	}

	function gate(queue) {
		let release;
		queue.push(new Promise((resolve) => (release = resolve)));
		return release;
	}

	function attachSource(Table, origin, options = {}) {
		const source = {
			available: () => origin.available,
			get: async (id) => {
				origin.gets++;
				const wait = origin.getGates.shift();
				if (wait) await wait;
				if (origin.errorOnGet) throw origin.errorOnGet;
				const rec = origin.records.get(id);
				if (origin.asResponse) {
					if (origin.responseStatus !== 200) {
						return new Response('body-secret-text', {
							status: origin.responseStatus,
							headers: { 'Content-Type': 'application/json' },
						});
					}
					if (!rec) return new Response('not found', { status: 404 });
					return new Response(JSON.stringify(rec), {
						status: 200,
						headers: { 'Content-Type': 'application/json' },
					});
				}
				if (!rec) return undefined;
				if (origin.returnSameRef) return rec;
				return rec.banner ? { ...rec, banner: createBlob(rec.banner) } : { ...rec };
			},
			put: async (id, record) => {
				origin.puts++;
				const wait = origin.putGates.shift();
				if (wait) await wait;
				if (origin.errorOnPut) throw origin.errorOnPut;
				const saved = {};
				for (const key of Object.keys(record)) saved[key] = record[key];
				if (saved.banner && typeof saved.banner.bytes === 'function') {
					saved.banner = Buffer.from(await saved.banner.bytes());
				}
				origin.putPayloads.push(saved);
				origin.records.set(id, saved);
			},
			delete: async (id) => {
				origin.deletes++;
				origin.records.delete(id);
			},
		};
		if (options.withPatch) {
			source.patch = async (id, changes) => {
				origin.patches++;
				const existing = origin.records.get(id) ?? { id };
				origin.records.set(id, { ...existing, ...changes });
			};
		}
		Table.sourcedFrom(source);
		return source;
	}

	it('preserves untouched source fields and Blobs across two sequential cold partial updates with setResidencyById', async () => {
		const Table = makeTable();
		const bannerBytes = Buffer.from('unchanged-banner-payload');
		const origin = makeOrigin({
			a: { id: 'a', title: 't', price: 1, sku: 's', banner: bannerBytes },
		});
		Table.setResidencyById(() => undefined);
		attachSource(Table, origin);

		await Table.patch('a', { title: 'one' });
		assert.strictEqual(origin.gets, 1);
		assert.strictEqual(origin.puts, 1);
		assert.strictEqual(origin.records.get('a').sku, 's');
		assert.strictEqual(origin.records.get('a').price, 1);
		assert.strictEqual(origin.records.get('a').title, 'one');
		assert.deepStrictEqual(origin.records.get('a').banner, bannerBytes);

		await Table.patch('a', { price: 2 });
		assert.strictEqual(origin.gets, 2);
		assert.strictEqual(origin.puts, 2);
		assert.strictEqual(origin.records.get('a').title, 'one');
		assert.strictEqual(origin.records.get('a').price, 2);
		assert.strictEqual(origin.records.get('a').sku, 's');
		assert.deepStrictEqual(origin.records.get('a').banner, bannerBytes);
	});

	it('preserves untouched source fields with setResidency and tracked update()/save()', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			b: { id: 'b', title: 'orig', price: 10, sku: 'keep-me' },
		});
		Table.setResidency(() => [SELF]);
		attachSource(Table, origin);

		await transaction({}, async () => {
			const rec = await Table.update('b');
			rec.title = 'first';
		});
		await transaction({}, async () => {
			const rec = await Table.update('b');
			rec.price = 25;
		});
		assert.strictEqual(origin.gets, 2);
		assert.strictEqual(origin.puts, 2);
		assert.strictEqual(origin.records.get('b').title, 'first');
		assert.strictEqual(origin.records.get('b').price, 25);
		assert.strictEqual(origin.records.get('b').sku, 'keep-me');
	});

	it('reads source fresh when only the local entry carries a residencyId (even after setResidency is cleared)', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			c: { id: 'c', title: 'v1', price: 5, sku: 'sku-v1' },
		});
		Table.setResidency(() => [SELF, 'other-peer']);
		attachSource(Table, origin);

		// Seed a local entry with a residencyId
		await Table.put('c', { id: 'c', title: 'v1', price: 5, sku: 'sku-v1' });
		assert.ok(Table.primaryStore.getEntry('c')?.residencyId > 0);
		assert.strictEqual(origin.gets, 0);

		// Clear table-level residency hook; only the stored entry still has residencyId
		Table.setResidency(undefined);
		// Source advances behind local cache
		origin.records.set('c', { id: 'c', title: 'v1', price: 99, sku: 'sku-v2' });

		await Table.patch('c', { title: 'v2' });
		assert.strictEqual(origin.gets, 1);
		assert.strictEqual(origin.records.get('c').title, 'v2');
		assert.strictEqual(origin.records.get('c').price, 99);
		assert.strictEqual(origin.records.get('c').sku, 'sku-v2');
	});

	it('reads source fresh over expired local state for both table residency and entry-only residencyId', async () => {
		for (const mode of ['table-residency', 'entry-residency']) {
			const Table = makeTable({ expiration: 0.05, eviction: 60 });
			const origin = makeOrigin({
				exp: { id: 'exp', title: 'stale', price: 1, sku: 'old-sku' },
			});
			Table.setResidency(() => [SELF, 'peer-a']);
			attachSource(Table, origin);

			await Table.put('exp', { id: 'exp', title: 'stale', price: 1, sku: 'old-sku' });
			assert.ok(Table.primaryStore.getEntry('exp')?.residencyId > 0);
			if (mode === 'entry-residency') Table.setResidency(undefined);

			// Wait for the 50ms TTL to expire while the row remains on disk
			await new Promise((resolve) => setTimeout(resolve, 90));
			const localEntry = Table.primaryStore.getEntry('exp');
			assert.ok(localEntry, `expired entry should still exist for ${mode}`);
			assert.ok(localEntry.expiresAt < Date.now(), `entry should be expired for ${mode}`);

			origin.records.set('exp', { id: 'exp', title: 'origin-v2', price: 42, sku: 'origin-sku' });
			await Table.patch('exp', { title: 'patched-v3' });

			assert.strictEqual(origin.gets, 1, `expected 1 source.get for ${mode}`);
			assert.strictEqual(origin.records.get('exp').title, 'patched-v3');
			assert.strictEqual(origin.records.get('exp').price, 42);
			assert.strictEqual(origin.records.get('exp').sku, 'origin-sku');
		}
	});

	it('preserves no-residency control: warm partial update makes 0 source.get calls and allows onlyIfCached', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			ctrl: { id: 'ctrl', title: 'init', price: 10, sku: 'ctrl-sku' },
		});
		attachSource(Table, origin);

		await Table.put('ctrl', { id: 'ctrl', title: 'init', price: 10, sku: 'ctrl-sku' });
		assert.strictEqual(origin.gets, 0);
		assert.strictEqual(origin.puts, 1);

		await Table.patch('ctrl', { title: 'warm-1' });
		await Table.patch('ctrl', { price: 20 }, { onlyIfCached: true });
		assert.strictEqual(origin.gets, 0);
		assert.strictEqual(origin.puts, 3);
		assert.strictEqual(origin.records.get('ctrl').title, 'warm-1');
		assert.strictEqual(origin.records.get('ctrl').price, 20);
		assert.strictEqual(origin.records.get('ctrl').sku, 'ctrl-sku');
	});

	it('refuses onlyIfCached with 504 before any source read or write reaches the source on residency tables and entries', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			r1: { id: 'r1', title: 'orig', price: 1, sku: 'keep' },
		});
		Table.setResidencyById(() => undefined);
		attachSource(Table, origin);

		await Table.put('r1', { id: 'r1', title: 'orig', price: 1, sku: 'keep' });
		const putsBefore = origin.puts;

		await assert.rejects(
			async () => Table.patch('r1', { title: 'blocked' }, { onlyIfCached: true }),
			(err) => err.statusCode === 504
		);
		assert.strictEqual(origin.gets, 0);
		assert.strictEqual(origin.puts, putsBefore);
		assert.strictEqual(origin.records.get('r1').title, 'orig');
		assert.strictEqual(Table.primaryStore.getEntry('r1').value.title, 'orig');
	});

	it('neutralizes a caught 504 refusal inside transaction() so a conflict retry cannot commit it locally', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			a: { id: 'a', title: 'orig-a', price: 1, sku: 'sa' },
			b: { id: 'b', title: 'orig-b', price: 2, sku: 'sb' },
		});
		Table.setResidencyById(() => undefined);
		attachSource(Table, origin);

		await Table.put('a', { id: 'a', title: 'orig-a', price: 1, sku: 'sa' });
		await Table.put('b', { id: 'b', title: 'orig-b', price: 2, sku: 'sb' });
		const putsBefore = origin.puts;

		await transaction({}, async () => {
			await assert.rejects(
				async () => Table.patch('a', { title: 'must-not-land' }, { onlyIfCached: true }),
				(err) => err.statusCode === 504
			);
			const bRec = await Table.get('b');
			assert.strictEqual(bRec.title, 'orig-b');
			// Competing write on 'b' forces a conflict retry when this transaction commits on RocksDB
			await transaction({}, async () => {
				await Table.put('b', { id: 'b', title: 'raced-b', price: 2, sku: 'sb' });
			});
			await Table.put('b', { id: 'b', title: 'updated-b', price: 2, sku: 'sb' });
		});

		assert.strictEqual(origin.gets, 0);
		assert.strictEqual(origin.puts, putsBefore + 2);
		assert.strictEqual(origin.records.get('a').title, 'orig-a');
		assert.strictEqual(Table.primaryStore.getEntry('a').value.title, 'orig-a');
		assert.strictEqual(origin.records.get('b').title, 'updated-b');
	});

	it('preserves native source.patch and ordinary PUT without extra source.get calls or onlyIfCached refusal', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			p1: { id: 'p1', title: 't', price: 1, sku: 's' },
		});
		Table.setResidencyById(() => undefined);
		attachSource(Table, origin, { withPatch: true });

		// Cold native source.patch makes 0 source.get calls
		await Table.patch('p1', { title: 'native-cold' });
		assert.strictEqual(origin.gets, 0);
		assert.strictEqual(origin.patches, 1);
		assert.strictEqual(origin.puts, 0);
		assert.strictEqual(origin.records.get('p1').title, 'native-cold');
		assert.strictEqual(origin.records.get('p1').sku, 's');

		// Warm native source.patch succeeds with onlyIfCached and makes 0 source.get calls
		await Table.patch('p1', { title: 'native-patched' }, { onlyIfCached: true });
		assert.strictEqual(origin.gets, 0);
		assert.strictEqual(origin.patches, 2);
		assert.strictEqual(origin.puts, 0);
		assert.strictEqual(origin.records.get('p1').title, 'native-patched');
		assert.strictEqual(origin.records.get('p1').sku, 's');

		// Ordinary PUT makes 0 source.get calls and succeeds with onlyIfCached
		await Table.put('p1', { id: 'p1', title: 'full-put', price: 9, sku: 's2' }, { onlyIfCached: true });
		assert.strictEqual(origin.gets, 0);
		assert.strictEqual(origin.puts, 1);
		assert.strictEqual(origin.records.get('p1').title, 'full-put');
	});

	it('snapshots caller patch before awaiting source read so caller mutation cannot leak', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			snap: { id: 'snap', title: 'orig', price: 1, sku: 's' },
		});
		Table.setResidencyById(() => undefined);
		attachSource(Table, origin);

		const releaseGet = gate(origin.getGates);
		const callerPatch = { title: 'one' };
		const patching = Table.patch('snap', callerPatch);
		// Mutate caller's object while source.get is in flight
		await new Promise((resolve) => setImmediate(resolve));
		callerPatch.title = 'mutated-after-stage';
		releaseGet();
		await patching;

		assert.strictEqual(origin.records.get('snap').title, 'one');
		assert.strictEqual(origin.records.get('snap').sku, 's');
	});

	it('preserves CRDT add on a missing source record, createdTime, source-owned object immutability, and computed-shadowed fields', async () => {
		const Table = makeTable({
			extraAttributes: [{ name: 'displayName', computed: true }],
		});
		Table.setComputedAttribute('displayName', (rec) => `computed:${rec.title}`);
		const originalSourceObj = {
			id: 'shadow',
			title: 'orig',
			price: 5,
			sku: 's',
			displayName: 'origin-kept',
			createdAt: 1700000000000,
		};
		const origin = makeOrigin({ shadow: originalSourceObj });
		origin.returnSameRef = true;
		Table.setResidencyById(() => undefined);
		attachSource(Table, origin);

		await Table.patch('shadow', { title: 'updated' });
		// Source-owned object was not mutated in place
		assert.strictEqual(originalSourceObj.title, 'orig');
		assert.strictEqual(Object.isFrozen(originalSourceObj), false);
		// Source record preserved computed-shadowed field and original createdAt
		assert.strictEqual(origin.records.get('shadow').title, 'updated');
		assert.strictEqual(origin.records.get('shadow').displayName, 'origin-kept');
		assert.strictEqual(origin.records.get('shadow').createdAt, 1700000000000);
		assert.strictEqual(origin.records.get('shadow').sku, 's');

		// CRDT add on a record absent at the source (404 error)
		const notFound = Object.assign(new Error('missing'), { statusCode: 404 });
		origin.errorOnGet = notFound;
		await transaction({}, async () => {
			const rec = await Table.update('missing-crdt');
			rec.addTo('count', 7);
		});
		origin.errorOnGet = null;
		assert.strictEqual(origin.records.get('missing-crdt').id, 'missing-crdt');
		assert.strictEqual(origin.records.get('missing-crdt').count, 7);
	});

	it('handles Response sources, unavailable source, and non-storing failure without caching or writing to source', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			resp: { id: 'resp', title: 'from-resp', price: 3, sku: 'resp-sku' },
		});
		origin.asResponse = true;
		Table.setResidencyById(() => undefined);
		attachSource(Table, origin);

		await Table.patch('resp', { title: 'patched-resp' });
		assert.strictEqual(origin.records.get('resp').title, 'patched-resp');
		assert.strictEqual(origin.records.get('resp').sku, 'resp-sku');

		// Non-200 Response fails with 502 and never leaks body text or calls source.put
		const putsBefore = origin.puts;
		origin.responseStatus = 206;
		await assert.rejects(
			() => Table.patch('resp', { title: 'bad' }),
			(err) => err.statusCode === 502 && !String(err.message).includes('body-secret-text')
		);
		assert.strictEqual(origin.puts, putsBefore);
		origin.responseStatus = 200;

		// source.available() === false fails with 503 before source.put
		origin.available = false;
		await assert.rejects(
			() => Table.patch('resp', { title: 'unavail' }),
			(err) => err.statusCode === 503
		);
		assert.strictEqual(origin.puts, putsBefore);
		origin.available = true;

		// Non-storing: if source.put fails on a cold key, local cache remains empty
		origin.asResponse = false;
		origin.records.set('cold-fail', { id: 'cold-fail', title: 't', price: 1, sku: 's' });
		origin.errorOnPut = Object.assign(new Error('origin down'), { statusCode: 503 });
		await assert.rejects(() => Table.patch('cold-fail', { title: 'nope' }), /origin down/);
		origin.errorOnPut = null;
		assert.strictEqual(Table.primaryStore.getEntry('cold-fail'), undefined);
	});

	it('serializes concurrent PATCH, PUT, and DELETE on residency keys and bounds lock waits', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			k: { id: 'k', title: 't', price: 1, sku: 's' },
		});
		Table.setResidencyById(() => undefined);
		attachSource(Table, origin);

		// Concurrent PATCH + PATCH preserve both fields
		const releaseFirstGet = gate(origin.getGates);
		const p1 = Table.patch('k', { title: 'one' });
		const p2 = Table.patch('k', { price: 2 });
		releaseFirstGet();
		await Promise.all([p1, p2]);
		assert.strictEqual(origin.records.get('k').title, 'one');
		assert.strictEqual(origin.records.get('k').price, 2);
		assert.strictEqual(origin.records.get('k').sku, 's');

		// Concurrent DELETE during PATCH's read does not run between PATCH's get and put
		const releasePatchPut = gate(origin.putGates);
		const patchRun = Table.patch('k', { title: 'before-delete' });
		await new Promise((resolve) => setTimeout(resolve, 20));
		const deleteRun = Table.delete('k');
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.strictEqual(origin.deletes, 0, 'DELETE must wait for in-flight PATCH lock');
		releasePatchPut();
		await Promise.all([patchRun, deleteRun]);
		assert.strictEqual(origin.deletes, 1);
		assert.strictEqual(origin.records.get('k'), undefined, 'PATCH must not resurrect record deleted after it');

		// Bounded lock wait times out with 503 before touching source
		setSourceFillLockTimeoutForTesting(80);
		origin.records.set('busy', { id: 'busy', title: 't', price: 1, sku: 's' });
		const releaseBusyGet = gate(origin.getGates);
		const holder = Table.patch('busy', { title: 'holder' });
		await new Promise((resolve) => setTimeout(resolve, 15));
		const getsBeforeWaiter = origin.gets;
		const putsBeforeWaiter = origin.puts;
		await assert.rejects(
			() => Table.patch('busy', { price: 99 }),
			(err) => err.statusCode === 503
		);
		assert.strictEqual(origin.gets, getsBeforeWaiter);
		assert.strictEqual(origin.puts, putsBeforeWaiter);
		releaseBusyGet();
		await holder;
	});

	it('orders same-transaction PUT then PATCH and PATCH then PATCH sequentially', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			seq: { id: 'seq', title: 'old', price: 1, sku: 'old-sku' },
		});
		Table.setResidencyById(() => undefined);
		attachSource(Table, origin);

		const releasePut = gate(origin.putGates);
		const txn = transaction({}, async () => {
			await Table.put('seq', { id: 'seq', title: 'replaced', price: 10, sku: 'new-sku' });
			await Table.patch('seq', { price: 20 });
			await Table.patch('seq', { title: 'final' });
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		releasePut();
		await txn;

		assert.strictEqual(origin.records.get('seq').title, 'final');
		assert.strictEqual(origin.records.get('seq').price, 20);
		assert.strictEqual(origin.records.get('seq').sku, 'new-sku');
	});

	it('does not invert with an in-flight GET fill lock on either loadAsInstance mode', async () => {
		for (const loadAsInstance of [true, false]) {
			const Table = makeTable();
			Table.loadAsInstance = loadAsInstance;
			const origin = makeOrigin({
				inv: { id: 'inv', title: 't', price: 1, sku: 's' },
			});
			Table.setResidencyById(() => undefined);
			attachSource(Table, origin);

			const releaseFillGet = gate(origin.getGates);
			const getPromise = Table.get('inv');
			await new Promise((resolve) => setTimeout(resolve, 15));

			const started = performance.now();
			const patchPromise = Table.patch('inv', { title: 'fast-patch' });
			await new Promise((resolve) => setTimeout(resolve, 15));
			releaseFillGet();
			await Promise.all([getPromise, patchPromise]);
			const elapsed = performance.now() - started;
			assert.ok(elapsed < 2000, `PATCH waited on fill lock (${elapsed}ms, loadAsInstance=${loadAsInstance})`);
			assert.strictEqual(origin.records.get('inv').title, 'fast-patch');
			assert.strictEqual(origin.records.get('inv').sku, 's');
		}
	});

	it('allows a source put to read and patch its own record after an await without deadlocking', async () => {
		const Table = makeTable();
		const records = new Map([['reent', { id: 'reent', title: 't', price: 1, sku: 's' }]]);
		let reentered = false;
		Table.setResidencyById(() => undefined);
		Table.sourcedFrom({
			get: async (id) => ({ ...records.get(id) }),
			put: async (id, record) => {
				records.set(id, { ...record });
				await new Promise((resolve) => setImmediate(resolve));
				if (!reentered) {
					reentered = true;
					const readBack = await Table.get(id);
					assert.ok(readBack);
					await Table.patch(id, { price: 77 });
				}
			},
		});

		const started = performance.now();
		await Table.patch('reent', { title: 'outer' });
		assert.ok(performance.now() - started < 2000, 're-entrant source put deadlocked');
		assert.strictEqual(records.get('reent').title, 'outer');
		assert.strictEqual(records.get('reent').price, 77);
		assert.strictEqual(records.get('reent').sku, 's');
	});

	(isLMDB ? describe.skip : describe)('Sharded routing (@sharded)', function () {
		let oldShards, oldConfiguredShards, oldShard, Sharded;
		let localKey, remoteKey;

		before(async () => {
			oldShards = server.shards;
			oldConfiguredShards = env.get('replication_shards');
			oldShard = env.get('replication_shard');
			env.setProperty('replication_shards', [0, 1]);
			env.setProperty('replication_shard', 0);
			server.shards = new Map([
				[0, [{ name: SELF }]],
				[1, [{ name: 'remote-shard-owner' }]],
			]);
			await loadGQLSchema(`type ShardedPutFallback @table(database: "residency_wt_sharded", replicaExpiration: 0) @sharded(slots: 2) {
				id: ID @primaryKey
				title: String
				price: Int
				sku: String
			}`);
			Sharded = databases.residency_wt_sharded.ShardedPutFallback;
			for (let i = 0; i < 100 && (!localKey || !remoteKey); i++) {
				const candidate = `shard-key-${i}`;
				const slot = Sharded.getResidencySlot(candidate);
				if (slot === 0 && !localKey) localKey = candidate;
				if (slot === 1 && !remoteKey) remoteKey = candidate;
			}
			assert.ok(localKey && remoteKey, 'expected keys in both local and remote slots');
		});

		after(() => {
			server.shards = oldShards;
			env.setProperty('replication_shards', oldConfiguredShards);
			env.setProperty('replication_shard', oldShard);
		});

		it('preserves untouched source fields on local and remote shard keys and refuses blocked routes before calling source', async () => {
			const origin = makeOrigin({
				[localKey]: { id: localKey, title: 't', price: 1, sku: 'local-sku' },
				[remoteKey]: { id: remoteKey, title: 't', price: 1, sku: 'remote-sku' },
			});
			attachSource(Sharded, origin);

			// Local owner: two sequential cold partial updates
			await Sharded.patch(localKey, { title: 'local-1' });
			await Sharded.patch(localKey, { price: 11 });
			assert.strictEqual(origin.gets, 2);
			assert.strictEqual(origin.puts, 2);
			assert.deepStrictEqual(origin.records.get(localKey), {
				id: localKey,
				title: 'local-1',
				price: 11,
				sku: 'local-sku',
			});

			// Remote non-owner (no blocking guard): preserves untouched fields and keeps non-owner unstored
			await Sharded.patch(remoteKey, { title: 'remote-1' });
			await Sharded.patch(remoteKey, { price: 22 });
			assert.strictEqual(origin.gets, 4);
			assert.strictEqual(origin.puts, 4);
			assert.deepStrictEqual(origin.records.get(remoteKey), {
				id: remoteKey,
				title: 'remote-1',
				price: 22,
				sku: 'remote-sku',
			});
			assert.strictEqual(Sharded.primaryStore.getEntry(remoteKey), undefined);

			// Remote non-owner with refusing placement guard: fails before any source.get or source.put
			const getsBefore = origin.gets;
			const putsBefore = origin.puts;
			setResidencyPlacementGuard((_db, owners) => {
				if (owners && !owners.includes(SELF)) {
					throw Object.assign(new Error('remote shard owner unreachable'), { statusCode: 503 });
				}
			});
			await assert.rejects(
				async () => Sharded.patch(remoteKey, { title: 'blocked' }),
				/remote shard owner unreachable/
			);
			assert.strictEqual(origin.gets, getsBefore);
			assert.strictEqual(origin.puts, putsBefore);
			setResidencyPlacementGuard(undefined);

			// Local owner under baseline hold: fails with DatabaseShardingHeldError before any source.get or source.put
			setResidencyBaselineGuard(() => 'waiting for shard baseline');
			await assert.rejects(async () => Sharded.patch(localKey, { title: 'held' }), /waiting for shard baseline/);
			assert.strictEqual(origin.gets, getsBefore);
			assert.strictEqual(origin.puts, putsBefore);
			setResidencyBaselineGuard(undefined);

			// Cache-only refusal on @sharded table before any source call
			await assert.rejects(
				async () => Sharded.patch(localKey, { title: 'cached-only' }, { onlyIfCached: true }),
				(err) => err.statusCode === 504
			);
			assert.strictEqual(origin.gets, getsBefore);
			assert.strictEqual(origin.puts, putsBefore);
		});
	});
});
