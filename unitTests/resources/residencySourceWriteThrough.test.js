'use strict';

require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor.js');
const { table, databases } = require('#src/resources/databases');
const { loadGQLSchema } = require('#src/resources/graphql');
const { transaction } = require('#src/resources/transaction');
const { RELEASED_TRANSACTION } = require('#src/resources/DatabaseTransaction');
const { setSourceFillLockTimeoutForTesting } = require('#src/resources/Table');
const { createBlob } = require('#src/resources/blob');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { server } = require('#src/server/Server');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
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
			database: extra.database ?? 'residency_wt_test',
			table: name,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'title' },
				{ name: 'price' },
				{ name: 'sku' },
				{ name: 'count' },
				{ name: 'payload', type: 'Bytes' },
				{ name: 'banner', type: 'Blob' },
				{ name: 'createdAt', assignCreatedTime: true },
				...(extra.extraAttributes ?? []),
			],
			audit: extra.audit ?? true,
			expiration: extra.expiration,
			eviction: extra.eviction,
			randomAccessFields: extra.randomAccessFields,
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
			responseContentType: 'application/json',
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
							headers: { 'Content-Type': origin.responseContentType },
						});
					}
					if (!rec) return new Response('not found', { status: 404 });
					return new Response(JSON.stringify(rec), {
						status: 200,
						headers: { 'Content-Type': origin.responseContentType },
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

		await Table.put('c', { id: 'c', title: 'v1', price: 5, sku: 'sku-v1' });
		assert.ok(Table.primaryStore.getEntry('c')?.residencyId > 0);
		assert.strictEqual(origin.gets, 0);

		Table.setResidency(undefined);
		origin.records.set('c', { id: 'c', title: 'v1', price: 99, sku: 'sku-v2' });

		await Table.patch('c', { title: 'v2' });
		assert.strictEqual(origin.gets, 1);
		assert.strictEqual(origin.records.get('c').title, 'v2');
		assert.strictEqual(origin.records.get('c').price, 99);
		assert.strictEqual(origin.records.get('c').sku, 'sku-v2');
	});

	it('reads source fresh for warm patches on a database configured with replicateTo', async () => {
		const priorDbRepl = env.get(CONFIG_PARAMS.REPLICATION_DATABASES);
		const dbName = `residency_wt_repl_${++tableSeq}`;
		env.setProperty(CONFIG_PARAMS.REPLICATION_DATABASES, [
			...(Array.isArray(priorDbRepl) ? priorDbRepl : []),
			{ name: dbName, replicateTo: 1 },
		]);
		try {
			const Table = makeTable({ database: dbName });
			const origin = makeOrigin({
				r: { id: 'r', title: 'init', price: 1, sku: 'keep' },
			});
			attachSource(Table, origin);

			await Table.put('r', { id: 'r', title: 'init', price: 1, sku: 'keep' });
			assert.strictEqual(origin.gets, 0);
			await Table.patch('r', { title: 'warm-1' });
			await Table.patch('r', { price: 2 });
			assert.strictEqual(origin.gets, 2);
			assert.strictEqual(origin.records.get('r').title, 'warm-1');
			assert.strictEqual(origin.records.get('r').price, 2);
			assert.strictEqual(origin.records.get('r').sku, 'keep');
		} finally {
			env.setProperty(CONFIG_PARAMS.REPLICATION_DATABASES, priorDbRepl);
		}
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

	it('neutralizes a caught 504 refusal inside the same transaction so a conflict retry cannot commit it locally', async () => {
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

		// Reuse one context so the refused write stays in the outer transaction.
		const ctx = {};
		if (isLMDB) {
			await assert.rejects(
				() =>
					transaction(ctx, async () => {
						ctx.onlyIfCached = true;
						await Table.patch('a', { title: 'must-not-land' }, ctx);
						ctx.onlyIfCached = false;
						await Table.put('b', { id: 'b', title: 'updated-b', price: 2, sku: 'sb' }, ctx);
					}),
				(err) => err.statusCode === 504
			);
			assert.strictEqual(origin.gets, 0);
			assert.strictEqual(origin.puts, putsBefore);
			assert.strictEqual(origin.records.get('a').title, 'orig-a');
			assert.strictEqual(Table.primaryStore.getEntry('a').value.title, 'orig-a');
		} else {
			await transaction(ctx, async () => {
				ctx.onlyIfCached = true;
				await assert.rejects(
					async () => Table.patch('a', { title: 'must-not-land' }, ctx),
					(err) => err.statusCode === 504
				);
				ctx.onlyIfCached = false;
				const bRec = await Table.get('b', ctx);
				assert.strictEqual(bRec.title, 'orig-b');
				await transaction({}, async () => {
					await Table.put('b', { id: 'b', title: 'raced-b', price: 2, sku: 'sb' });
				});
				await Table.put('b', { id: 'b', title: 'updated-b', price: 2, sku: 'sb' }, ctx);
			});

			assert.strictEqual(origin.gets, 0);
			assert.strictEqual(origin.puts, putsBefore + 2);
			assert.strictEqual(origin.records.get('a').title, 'orig-a');
			assert.strictEqual(Table.primaryStore.getEntry('a').value.title, 'orig-a');
			assert.strictEqual(origin.records.get('b').title, 'updated-b');
		}
	});

	it('preserves native source.patch and ordinary PUT without extra source.get calls or onlyIfCached refusal', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			p1: { id: 'p1', title: 't', price: 1, sku: 's' },
		});
		Table.setResidencyById(() => undefined);
		attachSource(Table, origin, { withPatch: true });

		await Table.patch('p1', { title: 'native-cold' });
		assert.strictEqual(origin.gets, 0);
		assert.strictEqual(origin.patches, 1);
		assert.strictEqual(origin.puts, 0);
		assert.strictEqual(origin.records.get('p1').title, 'native-cold');
		assert.strictEqual(origin.records.get('p1').sku, 's');

		await Table.patch('p1', { title: 'native-patched' }, { onlyIfCached: true });
		assert.strictEqual(origin.gets, 0);
		assert.strictEqual(origin.patches, 2);
		assert.strictEqual(origin.puts, 0);
		assert.strictEqual(origin.records.get('p1').title, 'native-patched');
		assert.strictEqual(origin.records.get('p1').sku, 's');

		await Table.put('p1', { id: 'p1', title: 'full-put', price: 9, sku: 's2' }, { onlyIfCached: true });
		assert.strictEqual(origin.gets, 0);
		assert.strictEqual(origin.puts, 1);
		assert.strictEqual(origin.records.get('p1').title, 'full-put');
	});

	it('snapshots caller patch fields and binary Buffers before awaiting source read', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			snap: { id: 'snap', title: 'orig', price: 1, sku: 's' },
		});
		Table.setResidencyById(() => undefined);
		attachSource(Table, origin);

		const releaseGet = gate(origin.getGates);
		const buf = Buffer.from('original-bytes');
		const callerPatch = { title: 'one', payload: buf };
		const patching = Table.patch('snap', callerPatch);
		await new Promise((resolve) => setImmediate(resolve));
		callerPatch.title = 'mutated-after-stage';
		buf.fill(0x58);
		releaseGet();
		await patching;

		assert.strictEqual(origin.records.get('snap').title, 'one');
		assert.deepStrictEqual(Buffer.from(origin.records.get('snap').payload), Buffer.from('original-bytes'));
		assert.strictEqual(origin.records.get('snap').sku, 's');

		const releasePut = gate(origin.putGates);
		const holding = Table.patch('snap', { price: 2 });
		await waitFor(() => origin.puts === 2);
		const nested = { kept: true };
		const replacing = Table.put('snap', { id: 'snap', title: 'two', sku: nested });
		await new Promise((resolve) => setImmediate(resolve));
		nested.kept = false;
		releasePut();
		await Promise.all([holding, replacing]);
		assert.deepStrictEqual(origin.records.get('snap').sku, { kept: true });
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
		assert.strictEqual(originalSourceObj.title, 'orig');
		assert.strictEqual(Object.isFrozen(originalSourceObj), false);
		assert.strictEqual(origin.records.get('shadow').title, 'updated');
		assert.strictEqual(origin.records.get('shadow').displayName, 'origin-kept');
		assert.strictEqual(origin.records.get('shadow').createdAt, 1700000000000);
		assert.strictEqual(origin.records.get('shadow').sku, 's');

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

	it('handles Response sources (including charset parameters), unavailable source, and non-storing failure', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			resp: { id: 'resp', title: 'from-resp', price: 3, sku: 'resp-sku' },
		});
		origin.asResponse = true;
		origin.responseContentType = 'application/json; charset=utf-8';
		Table.setResidencyById(() => undefined);
		attachSource(Table, origin);

		await Table.patch('resp', { title: 'patched-resp' });
		assert.strictEqual(origin.records.get('resp').title, 'patched-resp');
		assert.strictEqual(origin.records.get('resp').sku, 'resp-sku');

		const putsBefore = origin.puts;
		origin.responseStatus = 206;
		await assert.rejects(
			() => Table.patch('resp', { title: 'bad' }),
			(err) => err.statusCode === 502 && !String(err.message).includes('body-secret-text')
		);
		assert.strictEqual(origin.puts, putsBefore);
		origin.responseStatus = 200;

		origin.available = false;
		await assert.rejects(
			() => Table.patch('resp', { title: 'unavail' }),
			(err) => err.statusCode === 503
		);
		assert.strictEqual(origin.puts, putsBefore);
		origin.available = true;

		origin.asResponse = false;
		origin.records.set('cold-fail', { id: 'cold-fail', title: 't', price: 1, sku: 's' });
		origin.errorOnPut = Object.assign(new Error('origin down'), { statusCode: 503 });
		await assert.rejects(() => Table.patch('cold-fail', { title: 'nope' }), /origin down/);
		origin.errorOnPut = null;
		assert.strictEqual(Table.primaryStore.getEntry('cold-fail'), undefined);
	});

	it('never takes a record for a response that says it is missing', async () => {
		const extra = { extraAttributes: [{ name: 'status' }, { name: 'headers', type: 'Any' }] };
		const stored = { id: 'page', title: 't', sku: 's', status: 404, headers: { etag: 'x' } };
		const Origin = makeTable(extra);
		const Cache = makeTable(extra);
		await Origin.put('page', stored);
		Cache.setResidencyById(() => undefined);
		let sourced;
		const received = [];
		Cache.sourcedFrom({
			get: (id) => (sourced ? sourced() : Origin.get(id)),
			put: (id, record) => void received.push({ ...record }),
		});
		await Cache.patch('page', { title: 'new' });
		assert.strictEqual(received.length, 1);
		assert.strictEqual(received[0].title, 'new');
		assert.strictEqual(received[0].sku, 's');
		assert.strictEqual(received[0].status, 404);
		assert.strictEqual(received[0].headers.etag, 'x');

		// a plain object can be either, so nothing is written
		for (const status of [404, 200]) {
			for (const headers of [{ etag: 'x' }, new Headers({ etag: 'x' }), new Map([['etag', 'x']])]) {
				sourced = () => ({ ...stored, status, headers });
				await assert.rejects(
					async () => Cache.patch('page', { title: 'guess' }),
					(err) => err.statusCode === 502
				);
			}
		}
		sourced = () => Response.error();
		await assert.rejects(
			async () => Cache.patch('page', { title: 'network' }),
			(err) => err.statusCode === 502
		);
		sourced = () => new Response('{"sku":"private', { headers: { 'Content-Type': 'application/json' } });
		await assert.rejects(
			async () => Cache.patch('page', { title: 'cut short' }),
			(err) => err.statusCode === 502 && !err.message.includes('private')
		);
		const notRecords = [false, 0, '', 'text', [stored], new Map([['id', 'page']]), new Date()];
		for (const value of [...notRecords, new ArrayBuffer(8), Buffer.from('bytes')]) {
			sourced = () => value;
			await assert.rejects(
				async () => Cache.patch('page', { title: 'not a record' }),
				(err) => err.statusCode === 502
			);
		}
		assert.strictEqual(received.length, 1);

		sourced = () => ({ id: 'other', title: 't', sku: 's' });
		await Cache.patch('page', { title: 'keyed' });
		assert.deepStrictEqual(received[1], { id: 'page', title: 'keyed', sku: 's' });
	});

	it('serializes concurrent PATCH, PUT, and DELETE on residency keys and releases hung holders after tenure', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			k: { id: 'k', title: 't', price: 1, sku: 's' },
		});
		Table.setResidencyById(() => undefined);
		attachSource(Table, origin);

		const releaseFirstGet = gate(origin.getGates);
		const p1 = Table.patch('k', { title: 'one' });
		const p2 = Table.patch('k', { price: 2 });
		releaseFirstGet();
		await Promise.all([p1, p2]);
		assert.strictEqual(origin.records.get('k').title, 'one');
		assert.strictEqual(origin.records.get('k').price, 2);
		assert.strictEqual(origin.records.get('k').sku, 's');

		const releasePatchForPut = gate(origin.putGates);
		const putsBeforePatch = origin.puts;
		const patchBeforePut = Table.patch('k', { title: 'stale-patch' });
		await waitFor(() => origin.puts > putsBeforePatch);
		const putsWhileHeld = origin.puts;
		const putRun = Table.put('k', { id: 'k', title: 'full-replace', price: 99, sku: 'new-sku' });
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.strictEqual(origin.puts, putsWhileHeld, 'PUT must wait for in-flight PATCH lock');
		releasePatchForPut();
		await Promise.all([patchBeforePut, putRun]);
		assert.strictEqual(origin.records.get('k').title, 'full-replace');
		assert.strictEqual(origin.records.get('k').sku, 'new-sku');

		const releasePatchForDelete = gate(origin.putGates);
		const putsBeforeDelete = origin.puts;
		const patchRun = Table.patch('k', { title: 'before-delete' });
		await waitFor(() => origin.puts > putsBeforeDelete);
		const deleteRun = Table.delete('k');
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.strictEqual(origin.deletes, 0, 'DELETE must wait for in-flight PATCH lock');
		releasePatchForDelete();
		await Promise.all([patchRun, deleteRun]);
		assert.strictEqual(origin.deletes, 1);
		assert.strictEqual(origin.records.get('k'), undefined);

		setSourceFillLockTimeoutForTesting(80);
		origin.records.set('hung-get', { id: 'hung-get', title: 't', price: 1, sku: 's' });
		const getsBeforeHung = origin.gets;
		const releaseHungGet = gate(origin.getGates);
		const hungGetRefused = assert.rejects(Table.patch('hung-get', { title: 'lapsed' }), { statusCode: 503 });
		await waitFor(
			() =>
				origin.gets > getsBeforeHung &&
				!Table.primaryStore.hasLock([Symbol.for('source-write'), Table.tableName, 'hung-get'])
		);
		await Table.patch('hung-get', { price: 50 });
		assert.strictEqual(origin.records.get('hung-get').price, 50);
		await hungGetRefused;
		releaseHungGet();
		assert.strictEqual(origin.records.get('hung-get').title, 't');

		origin.records.set('hung-put', { id: 'hung-put', title: 't', price: 1, sku: 's' });
		const releaseHungPut = gate(origin.putGates);
		const putsBeforeHungPut = origin.puts;
		const hungPutPatch = Table.patch('hung-put', { title: 'slow-put' });
		await waitFor(() => origin.puts > putsBeforeHungPut);
		await waitFor(() => !Table.primaryStore.hasLock([Symbol.for('source-write'), Table.tableName, 'hung-put']));
		await Table.patch('hung-put', { price: 60 });
		assert.strictEqual(origin.records.get('hung-put').price, 60);
		releaseHungPut();
		await hungPutPatch;
		assert.strictEqual(origin.records.get('hung-put').title, 'slow-put');
		// the documented limit: a put that outlives its tenure replaces what a later write stored
		assert.strictEqual(origin.records.get('hung-put').price, 1);
	});

	it('succeeds when a deferred tracked update is moved into a new transaction scope at save()', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			moved: { id: 'moved', title: 'orig', price: 1, sku: 'keep-moved' },
		});
		Table.setResidencyById(() => undefined);
		attachSource(Table, origin);

		const ctx = { transaction: RELEASED_TRANSACTION };
		const row = await Table.getResource({ id: 'moved' }, ctx, {});
		row.update({ title: 'moved-patch' }, false);
		await transaction(ctx, () => row.save());

		assert.strictEqual(origin.gets, 1);
		assert.strictEqual(origin.puts, 1);
		assert.strictEqual(origin.records.get('moved').title, 'moved-patch');
		assert.strictEqual(origin.records.get('moved').sku, 'keep-moved');
	});

	it('isolates the source read in its own aborted transaction for table-backed plain-object sources', async () => {
		const Origin = makeTable();
		const Side = makeTable();
		const Cache = makeTable();
		await Origin.put('t1', { id: 't1', title: 'v1', price: 1, sku: 's1' });
		Cache.setResidencyById(() => undefined);
		Cache.sourcedFrom({
			get: async (id) => {
				await Side.put('side-effect', { id: 'side-effect', title: 'must-abort' });
				const rec = await Origin.get(id);
				return rec && { ...rec };
			},
			put: async (id, record) => {
				await transaction({}, async () => {
					await Origin.put(id, record);
				});
			},
		});

		const ctxB = {};
		let bPinned = false;
		let releaseA;
		const aReady = new Promise((resolve) => (releaseA = resolve));
		const patchB = transaction(ctxB, async () => {
			await Origin.get('t1', ctxB);
			bPinned = true;
			await aReady;
			await Cache.patch('t1', { price: 2 }, ctxB);
		});
		await waitFor(() => bPinned);
		await Cache.patch('t1', { title: 'from-a' });
		releaseA();
		await patchB;

		const finalOrigin = await Origin.get('t1');
		assert.strictEqual(finalOrigin.title, 'from-a');
		assert.strictEqual(finalOrigin.price, 2);
		assert.strictEqual(finalOrigin.sku, 's1');
		assert.strictEqual(Side.primaryStore.getEntry('side-effect'), undefined);
	});

	it('preserves randomAccessFields RecordObjects, skips response toJSON, and keeps __proto__ as an own property', async () => {
		const Origin = makeTable({
			extraAttributes: [{ name: 'label', computed: true, enumerable: true }],
		});
		Origin.setComputedAttribute('label', (rec) => `lbl:${rec.title}`);
		const Cache = makeTable();
		const capturedPuts = [];
		await Origin.put('rec1', { id: 'rec1', title: 'v1', price: 10, sku: 's1' });
		Cache.setResidencyById(() => undefined);
		Cache.sourcedFrom({
			get: (id) => Origin.get(id),
			put: (id, record) => {
				capturedPuts.push({ id, record });
				return transaction({}, () => Origin.put(id, record));
			},
		});

		const protoPatch = JSON.parse('{"title":"v2","__proto__":{"id":"other","price":"injected"}}');
		await Cache.patch('rec1', protoPatch);
		const updated = await Origin.get('rec1');
		assert.strictEqual(updated.title, 'v2');
		assert.strictEqual(updated.price, 10);
		assert.strictEqual(updated.sku, 's1');

		await Cache.patch('missing-proto', JSON.parse('{"title":"created","__proto__":{"id":"other","price":"injected"}}'));
		const missingPut = capturedPuts.find((entry) => entry.id === 'missing-proto')?.record;
		assert.ok(missingPut, 'expected source.put for missing-proto');
		assert.strictEqual(Object.getPrototypeOf(missingPut), Object.prototype);
		assert.strictEqual(missingPut.id, 'missing-proto');
		assert.strictEqual(missingPut.title, 'created');
		assert.strictEqual(missingPut.price, undefined);
		assert.ok(Object.keys(missingPut).includes('id'));
		assert.ok(Object.keys(missingPut).includes('__proto__'));

		const RafOrigin = makeTable({ randomAccessFields: true });
		const RafCache = makeTable();
		await RafOrigin.put('raf1', { id: 'raf1', title: 'v1', price: 42, sku: 'raf-sku' });
		RafCache.setResidencyById(() => undefined);
		RafCache.sourcedFrom({
			get: (id) => RafOrigin.get(id),
			put: (id, record) => transaction({}, () => RafOrigin.put(id, record)),
		});
		await RafCache.patch('raf1', { title: 'v2' });
		const rafUpdated = await RafOrigin.get('raf1');
		assert.strictEqual(rafUpdated.title, 'v2');
		assert.strictEqual(rafUpdated.price, 42);
		assert.strictEqual(rafUpdated.sku, 'raf-sku');
	});

	it('hands source.put plain data when the fresh source record or the patch holds nested objects of a tracked record', async () => {
		const withMeta = {
			extraAttributes: [
				{ name: 'meta', type: 'Any' },
				{ name: 'extra', type: 'Any' },
			],
		};
		const Origin = makeTable(withMeta);
		const Cache = makeTable(withMeta);
		await Origin.put('rec', { id: 'rec', title: 'v1', meta: { a: { deep: 1 } }, extra: { b: { deep: 2 } } });
		let sourced, patch;
		await transaction(async (context) => {
			const record = await Origin.update('rec', context);
			sourced = { id: 'rec', title: 'v1', meta: { ...record.meta } };
			patch = { extra: { ...record.extra } };
		});
		assert.strictEqual(typeof sourced.meta.a.getRecord, 'function');
		assert.strictEqual(typeof patch.extra.b.getRecord, 'function');
		const received = [];
		Cache.setResidencyById(() => undefined);
		Cache.sourcedFrom({ get: () => sourced, put: (id, record) => void received.push(record) });

		await Cache.patch('rec', patch);
		assert.strictEqual(received.length, 1);
		assert.strictEqual(received[0].meta.a.getRecord, undefined);
		assert.strictEqual(received[0].extra.b.getRecord, undefined);
		assert.deepStrictEqual(structuredClone(received[0].meta), { a: { deep: 1 } });
		assert.deepStrictEqual(structuredClone(received[0].extra), { b: { deep: 2 } });
	});

	it('isolates async context across same-tick queued throttled source reads', async () => {
		const Origin = makeTable();
		const Cache = makeTable();
		await Origin.put('a', { id: 'a', title: 'orig-a', price: 1, sku: 'sa' });
		await Origin.put('b', { id: 'b', title: 'orig-b', price: 10, sku: 'sb' });

		let aPinned = false;
		let releaseA;
		const aGate = new Promise((resolve) => (releaseA = resolve));
		let releaseB;
		const bGate = new Promise((resolve) => (releaseB = resolve));
		let bEntered = false;
		Cache.setResidencyById(() => undefined);
		Cache.sourcedFrom({
			get: async (id) => {
				if (id === 'a') {
					const rec = await Origin.get(id);
					aPinned = true;
					await aGate;
					return rec;
				}
				bEntered = true;
				await bGate;
				return await Origin.get(id);
			},
			put: (id, record) => transaction({}, () => Origin.put(id, record)),
		});

		const patchA = Cache.patch('a', { title: 'patched-a' });
		const patchB = Cache.patch('b', { title: 'patched-b' });
		await waitFor(() => aPinned && bEntered);
		await Origin.put('b', { id: 'b', title: 'orig-b', price: 99, sku: 'sb-fresh' });
		releaseB();
		releaseA();
		await Promise.all([patchA, patchB]);

		const finalB = await Origin.get('b');
		assert.strictEqual(finalB.title, 'patched-b');
		assert.strictEqual(finalB.price, 99);
		assert.strictEqual(finalB.sku, 'sb-fresh');
	});

	it('does not self-wait when a source hook awaits an instance save to its own record', async () => {
		const Table = makeTable();
		const records = new Map([['self', { id: 'self', title: 'orig', price: 1, sku: 's' }]]);
		let nestedSaved = false;
		Table.setResidencyById(() => undefined);
		Table.sourcedFrom({
			get: async (id) => ({ ...records.get(id) }),
			put: async (id, record, ctx) => {
				records.set(id, { ...record });
				await new Promise((resolve) => setImmediate(resolve));
				if (id === 'self' && !nestedSaved) {
					nestedSaved = true;
					const inst = await Table.getResource({ id }, ctx, {});
					inst.update({ price: 55 }, false);
					await inst.save();
				}
			},
		});

		const started = performance.now();
		const ctx = {};
		// an unfinished read keeps the closed transaction on the context, where a RocksDB save() waits for its commit
		const rows = await transaction(ctx, async () => {
			await Table.put('other', { id: 'other', title: 'o' }, ctx);
			const iterator = (await Table.search({ conditions: [] }, ctx))[Symbol.asyncIterator]();
			await iterator.next();
			return iterator;
		});
		const row = await Table.getResource({ id: 'self' }, ctx, {});
		row.update({ title: 'outer' }, false);
		await row.save();
		assert.ok(performance.now() - started < 2000, 'instance save inside source hook self-waited');
		await rows.return();
		assert.strictEqual(records.get('self').title, 'outer');
		assert.strictEqual(records.get('self').price, 55);
		assert.strictEqual(records.get('self').sku, 's');
	});

	it('does not call source.put when a transaction aborts while source.get is in flight', async () => {
		const Table = makeTable();
		const origin = makeOrigin({
			abort1: { id: 'abort1', title: 'orig', price: 1, sku: 'keep' },
		});
		Table.setResidencyById(() => undefined);
		attachSource(Table, origin);

		const releaseGet = gate(origin.getGates);
		if (!isLMDB) {
			const txnPromise = transaction({}, async (ctx) => {
				await Table.patch('abort1', { title: 'aborted' }, ctx);
				await waitFor(() => origin.gets > 0);
				throw new Error('caller-abort');
			});
			await assert.rejects(() => txnPromise, /caller-abort/);
			releaseGet();
			await waitFor(() => !Table.primaryStore.hasLock([Symbol.for('source-write'), Table.tableName, 'abort1']));
		} else {
			const ctx = {};
			let activeTxn;
			const txnPromise = transaction(ctx, async () => {
				activeTxn = ctx.transaction;
				await Table.patch('abort1', { title: 'aborted' }, ctx);
			});
			await waitFor(() => origin.gets > 0);
			activeTxn.abort();
			releaseGet();
			await assert.rejects(
				() => txnPromise,
				(err) => err.statusCode === 500
			);
			await waitFor(() => !Table.primaryStore.hasLock([Symbol.for('source-write'), Table.tableName, 'abort1']));
		}
		assert.strictEqual(origin.puts, 0, 'aborted transaction must not write to source.put');
		assert.strictEqual(origin.records.get('abort1').title, 'orig');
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
		await waitFor(() => origin.puts > 0);
		releasePut();
		await txn;

		assert.strictEqual(origin.records.get('seq').title, 'final');
		assert.strictEqual(origin.records.get('seq').price, 20);
		assert.strictEqual(origin.records.get('seq').sku, 'new-sku');

		origin.errorOnPut = Object.assign(new Error('origin down'), { statusCode: 503 });
		const { gets, puts } = origin;
		await assert.rejects(
			transaction({}, async () => {
				await Table.put('seq', { id: 'seq', title: 'lost', price: 0, sku: 'lost' });
				await Table.patch('seq', { price: 30 });
			}),
			{ statusCode: 503 }
		);
		assert.strictEqual(origin.puts, puts + 1, 'a write after a failed one must not reach the source');
		assert.strictEqual(origin.gets, gets);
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
			await waitFor(() => origin.gets > 0);

			const started = performance.now();
			const patchPromise = Table.patch('inv', { title: 'fast-patch' });
			await new Promise((resolve) => setImmediate(resolve));
			releaseFillGet();
			await Promise.all([getPromise, patchPromise]);
			const elapsed = performance.now() - started;
			assert.ok(elapsed < 2000, `PATCH waited on fill lock (${elapsed}ms, loadAsInstance=${loadAsInstance})`);
			assert.strictEqual(origin.records.get('inv').title, 'fast-patch');
			assert.strictEqual(origin.records.get('inv').sku, 's');
		}
	});

	it('allows nested re-entrant source writes without deadlocking and re-locks work after release', async () => {
		setSourceFillLockTimeoutForTesting(500);
		const Table = makeTable({ audit: false });
		const records = new Map([['reent', { id: 'reent', title: 't', price: 1, sku: 's' }]]);
		let depth = 0;
		let nestedPutElapsedMs = Infinity;
		let deferredWrite;
		let releaseCompetingGet;
		let holdNextGet = false;
		const started = performance.now();
		Table.setResidencyById(() => undefined);
		Table.sourcedFrom({
			get: async (id) => {
				// Snapshot before awaiting the gate so an unlocked concurrent write would be overwritten.
				const snapshot = { ...records.get(id) };
				if (holdNextGet) {
					holdNextGet = false;
					await new Promise((resolve) => (releaseCompetingGet = resolve));
				}
				return snapshot;
			},
			put: async (id, record) => {
				records.set(id, { ...record });
				await new Promise((resolve) => setImmediate(resolve));
				if (depth === 0) {
					depth = 1;
					const readBack = await Table.get(id);
					assert.ok(readBack);
					await transaction({}, () => Table.patch(id, { price: 77 }));
					deferredWrite = new Promise((resolve) => setTimeout(resolve, 25)).then(() => Table.patch(id, { count: 9 }));
				} else if (depth === 1) {
					depth = 2;
					await transaction({}, () => Table.patch(id, { sku: 'nested-2' }));
					nestedPutElapsedMs = performance.now() - started;
				}
			},
		});

		await Table.patch('reent', { title: 'outer' });
		assert.ok(nestedPutElapsedMs < 400, `nested re-entrant writes stalled (${nestedPutElapsedMs}ms)`);
		assert.strictEqual(records.get('reent').sku, 'nested-2');

		setSourceFillLockTimeoutForTesting(undefined);
		holdNextGet = true;
		const competing = Table.patch('reent', { sku: 'updated-sku' });
		await waitFor(() => Boolean(releaseCompetingGet));
		await new Promise((resolve) => setTimeout(resolve, 40));
		releaseCompetingGet();
		await Promise.all([competing, deferredWrite]);

		assert.strictEqual(records.get('reent').title, 'outer');
		assert.strictEqual(records.get('reent').price, 77);
		assert.strictEqual(records.get('reent').sku, 'updated-sku');
		assert.strictEqual(records.get('reent').count, 9);
	});

	it('runs two concurrent writes made inside one source call one after the other', async () => {
		const Table = makeTable({ audit: false });
		const records = new Map([['pair', { id: 'pair', title: 't', price: 1, sku: 's' }]]);
		let puts = 0;
		let siblings;
		Table.setResidencyById(() => undefined);
		Table.sourcedFrom({
			get: async (id) => {
				const snapshot = { ...records.get(id) };
				// long enough for reads that are not ordered to overlap
				await new Promise((resolve) => setTimeout(resolve, 20));
				return snapshot;
			},
			put: async (id, record) => {
				records.set(id, { ...record });
				if (++puts > 1) return;
				siblings = Promise.all([
					transaction({}, () => Table.patch(id, { price: 2 })),
					transaction({}, () => Table.patch(id, { sku: 'both' })),
				]);
				// not awaited to their commits: on RocksDB those wait for the outer write's
				await waitFor(() => puts === 3);
			},
		});
		await Table.patch('pair', { title: 'outer' });
		await siblings;
		assert.strictEqual(puts, 3);
		const { title, price, sku } = records.get('pair');
		assert.deepStrictEqual({ title, price, sku }, { title: 'outer', price: 2, sku: 'both' });
	});

	it('does not stall a write nested in one that outlasts the source call it was made in', async () => {
		setSourceFillLockTimeoutForTesting(3000);
		const Table = makeTable({ audit: false });
		const records = new Map([['outlast', { id: 'outlast', title: 't', price: 1, sku: 's' }]]);
		let depth = 0;
		let nested, innermost;
		Table.setResidencyById(() => undefined);
		Table.sourcedFrom({
			get: async (id) => ({ ...records.get(id) }),
			put: async (id, record) => {
				records.set(id, { ...record });
				depth++;
				await new Promise((resolve) => setImmediate(resolve));
				if (depth === 1) {
					nested = transaction({}, () => Table.patch(id, { price: 2 }));
					await waitFor(() => depth === 2);
				} else if (depth === 2) {
					await new Promise((resolve) => setTimeout(resolve, 40));
					innermost = transaction({}, () => Table.patch(id, { sku: 'inner' }));
					await waitFor(() => depth === 3, 5000);
				}
			},
		});
		const started = performance.now();
		await Table.patch('outlast', { title: 'outer' });
		await nested;
		await innermost;
		const { title, price, sku } = records.get('outlast');
		assert.deepStrictEqual({ title, price, sku }, { title: 'outer', price: 2, sku: 'inner' });
		const elapsed = performance.now() - started;
		assert.ok(elapsed < 2000, `the inner write waited for the lock its own holder keeps (${elapsed}ms)`);
	});

	it('takes the lock for a nested write made after the lock of the call it runs in lapsed', async () => {
		setSourceFillLockTimeoutForTesting(80);
		const Table = makeTable({ audit: false });
		const records = new Map([['lapse', { id: 'lapse', title: 't', price: 1, sku: 's' }]]);
		let depth = 0;
		let holdNextGet = false;
		let releaseCompetingGet;
		let nested, innermost;
		let writeInnermost;
		const innermostGate = new Promise((resolve) => (writeInnermost = resolve));
		Table.setResidencyById(() => undefined);
		Table.sourcedFrom({
			get: async (id) => {
				const snapshot = { ...records.get(id) };
				if (holdNextGet) {
					holdNextGet = false;
					await new Promise((resolve) => (releaseCompetingGet = resolve));
				}
				return snapshot;
			},
			put: async (id, record) => {
				records.set(id, { ...record });
				depth++;
				if (depth === 1) nested = transaction({}, () => Table.patch(id, { price: 2 }));
				else if (depth === 2) {
					await innermostGate;
					innermost = transaction({}, () => Table.put(id, { id, title: 'innermost', price: 3, sku: 'i' }));
				} else return;
				await waitFor(() => records.get(id).title === 'innermost', 5000);
			},
		});
		const outer = Table.patch('lapse', { title: 'outer' });
		await waitFor(
			() => depth === 2 && !Table.primaryStore.hasLock([Symbol.for('source-write'), Table.tableName, 'lapse'])
		);
		setSourceFillLockTimeoutForTesting(undefined);
		holdNextGet = true;
		const competing = Table.patch('lapse', { sku: 'competing' });
		await waitFor(() => Boolean(releaseCompetingGet));
		writeInnermost();
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.strictEqual(records.get('lapse').title, 'outer', 'the nested PUT must wait for the competing PATCH');
		releaseCompetingGet();
		await Promise.all([outer, competing, nested]);
		await innermost;
		assert.strictEqual(records.get('lapse').title, 'innermost');
	});

	(isLMDB ? describe.skip : describe)('Sharded routing (@sharded)', function () {
		let shardingSetupDone = false;
		let oldShards, oldConfiguredShards, oldShard, Sharded;
		let localKey, remoteKey;

		before(async () => {
			oldShards = server.shards;
			oldConfiguredShards = env.get('replication_shards');
			oldShard = env.get('replication_shard');
			shardingSetupDone = true;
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
			if (!shardingSetupDone) return;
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

			setResidencyBaselineGuard(() => 'waiting for shard baseline');
			await assert.rejects(async () => Sharded.patch(localKey, { title: 'held' }), /waiting for shard baseline/);
			assert.strictEqual(origin.gets, getsBefore);
			assert.strictEqual(origin.puts, putsBefore);
			setResidencyBaselineGuard(undefined);

			await assert.rejects(
				async () => Sharded.patch(localKey, { title: 'cached-only' }, { onlyIfCached: true }),
				(err) => err.statusCode === 504
			);
			assert.strictEqual(origin.gets, getsBefore);
			assert.strictEqual(origin.puts, putsBefore);
		});
	});
});
