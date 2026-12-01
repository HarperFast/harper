'use strict';

require('../testUtils');
const assert = require('node:assert');
const { isDeepStrictEqual } = require('node:util');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { LOCAL_ONLY } = require('#src/resources/auditStore');
const { DERIVED_INDEX_ACCEPTED, DerivedIndexRuntime } = require('#src/resources/derivedIndexRuntime');
const { fullTextDerivedIndexReadiness, setFullTextNativeBindingForTests } = require('#src/resources/derivedIndexes');
const { loadFullTextNativeBinding } = require('#src/resources/indexes/fullTextNativeBinding');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { transaction } = require('#src/resources/transaction');
const { waitFor } = require('../waitFor');
const { supportsPublishedFullTextBinding } = require('./fullTextNativePlatform');

// a fill stored already expired is revalidated by the next get
const EXPIRED = -1;
const LIVE = 60_000;

function scriptedSource() {
	const answers = new Map();
	const calls = [];
	return {
		answers,
		calls,
		resource: {
			async get(id, context) {
				calls.push(id);
				const { record, notModified, expiresIn = LIVE, during } = answers.get(id) ?? {};
				context.expiresAt = Date.now() + expiresIn;
				await during?.();
				if (notModified) return { status: 304, headers: {} };
				return record && { id, ...record };
			},
		},
	};
}

// The get resolves before its fill commits; the fill holds the record's lock until it has.
async function fill(Table, id) {
	const before = Table.primaryStore.getEntry(id);
	await Table.get(id);
	await waitFor(() => {
		if (Table.primaryStore.hasLock(id)) return false;
		const entry = Table.primaryStore.getEntry(id);
		return entry && (entry.version !== before?.version || entry.expiresAt !== before?.expiresAt);
	});
	return Table.primaryStore.getEntry(id);
}

function logEntries(Table, id) {
	return [...Table.auditStore.getRange({ start: 1 })].filter(
		(entry) => entry.tableId === Table.tableId && entry.recordId === id
	);
}

async function history(Table, id) {
	const entries = [];
	for await (const entry of Table.getHistory()) if (entry.id === id) entries.push(entry);
	return entries;
}

describe('Source revalidation of a table with a derived index', function () {
	if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') return;
	this.timeout(30_000);

	describe('what the derived-index runtime is told', () => {
		let Article, Embedded, Unregistered, runtime, backend, unregister, source, embedding;

		const mutations = (Table, id) =>
			backend.deliveries.flatMap((batch) =>
				batch.transactions.flatMap((transaction) =>
					transaction.mutations.filter((mutation) => mutation.tableId === Table.tableId && mutation.recordId === id)
				)
			);
		const delivered = (Table, id, state) => {
			const last = () => mutations(Table, id).at(-1)?.state;
			return waitFor(() => isDeepStrictEqual(last(), state), {
				timeout: 10_000,
				message: () => `the last delivery for ${id} was ${JSON.stringify(last())}, not ${JSON.stringify(state)}`,
			});
		};
		async function expiredAndIndexed(Table, id, record, project) {
			source.answers.set(id, { record, expiresIn: EXPIRED });
			const entry = await fill(Table, id);
			await delivered(Table, id, { kind: 'record', version: entry.version, projection: project(entry.value) });
			return { entry, logged: logEntries(Table, id).length, recorded: (await history(Table, id)).length };
		}
		async function assertOnlyAMarker(Table, id, before) {
			const added = logEntries(Table, id).slice(before.logged);
			assert.deepStrictEqual(
				added.map((entry) => entry.type),
				['evict']
			);
			assert.strictEqual(added[0].extendedType & LOCAL_ONLY, LOCAL_ONLY);
			assert.strictEqual((await history(Table, id)).length, before.recorded);
		}
		const title = (record) => ({ title: record.title });

		before(async () => {
			setupTestDBPath();
			setMainIsWorker(true);
			source = scriptedSource();
			const database = 'source-fill-derived-index';
			const attributes = [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'title' },
				{ name: 'tags', type: 'Array' },
				{ name: 'createdAt', type: 'Date', assignCreatedTime: true },
				{ name: 'updatedAt', type: 'Date', assignUpdatedTime: true },
			];
			Article = table({ database, table: 'Article', audit: true, attributes });
			Unregistered = table({ database, table: 'Unregistered', audit: true, attributes });
			Embedded = table({
				database,
				table: 'Embedded',
				audit: true,
				attributes: [...attributes, { name: 'embedding', type: 'Array', embed: { source: 'title', model: 'unused' } }],
			});
			Embedded.setEmbedAttribute('embedding', async () => embedding);
			for (const Table of [Article, Unregistered, Embedded]) {
				// the scan must leave an expired record in place for the next get to revalidate
				Table.setTTLExpiration({ expiration: 3600, eviction: 3600 });
				Table.sourcedFrom(source.resource);
			}

			await Article.put('anchor', { title: 'anchor' });
			backend = {
				id: 'source-fill-derived-index',
				cursor: { format: 1, logs: { local: logEntries(Article, 'anchor').at(-1).txnLogKey } },
				deliveries: [],
				attach() {},
				flush() {},
				shutdown() {},
				getDurableCursor() {
					return this.cursor;
				},
				deliver(batch) {
					this.deliveries.push(batch);
					this.cursor = batch.through;
					return DERIVED_INDEX_ACCEPTED;
				},
				onStateChange() {
					return () => {};
				},
			};
			const tables = new Map([Article, Embedded].map((Table) => [Table.tableId, Table]));
			runtime = new DerivedIndexRuntime(Article.auditStore, (tableId, recordId) => {
				const entry = tables.get(tableId).primaryStore.getEntry(recordId);
				return entry?.value ? { version: entry.version, value: entry.value } : undefined;
			});
			unregister = runtime.register({
				backend,
				projections: new Map([
					[Article.tableId, title],
					[Embedded.tableId, (record) => ({ embedding: record.embedding })],
				]),
			});
		});

		after(async () => {
			await unregister?.();
			await runtime?.stop();
		});

		it('redelivers a record whose value the revalidation changed', async () => {
			const before = await expiredAndIndexed(Article, 'changed', { title: 'alpha' }, title);
			source.answers.set('changed', { record: { title: 'beta' } });
			const entry = await fill(Article, 'changed');
			assert.strictEqual(entry.value.title, 'beta');
			assert.ok(entry.version > before.entry.version);
			await delivered(Article, 'changed', { kind: 'record', version: entry.version, projection: { title: 'beta' } });
			await assertOnlyAMarker(Article, 'changed', before);
		});

		it('redelivers an unchanged record at its new version', async () => {
			const before = await expiredAndIndexed(Article, 'same', { title: 'gamma' }, title);
			source.answers.set('same', { record: { title: 'gamma' } });
			const entry = await fill(Article, 'same');
			assert.ok(entry.version > before.entry.version);
			await delivered(Article, 'same', { kind: 'record', version: entry.version, projection: { title: 'gamma' } });
			await assertOnlyAMarker(Article, 'same', before);
		});

		it('delivers the removal of a record the source no longer has', async () => {
			const before = await expiredAndIndexed(Article, 'removed', { title: 'delta' }, title);
			source.answers.set('removed', {});
			const entry = await fill(Article, 'removed');
			assert.strictEqual(entry.value, null);
			await delivered(Article, 'removed', { kind: 'absent' });
			await assertOnlyAMarker(Article, 'removed', before);
		});

		it('logs nothing for a 304 that stores the record as it was', async () => {
			const before = await expiredAndIndexed(Article, 'reused', { title: 'epsilon', tags: ['a', 'b'] }, title);
			source.answers.set('reused', { notModified: true });
			const entry = await fill(Article, 'reused');
			assert.strictEqual(entry.version, before.entry.version);
			assert.strictEqual(entry.value.title, 'epsilon');
			assert.ok(entry.expiresAt > Date.now());
			assert.strictEqual(logEntries(Article, 'reused').length, before.logged);
		});

		it('redelivers a 304 whose embedding the write hook replaced', async () => {
			embedding = [1, 0];
			const before = await expiredAndIndexed(Embedded, 'embedded', { title: 'zeta' }, (record) => ({
				embedding: [...record.embedding],
			}));
			embedding = [0, 1];
			source.answers.set('embedded', { notModified: true });
			const entry = await fill(Embedded, 'embedded');
			assert.strictEqual(entry.version, before.entry.version);
			await waitFor(() => String(mutations(Embedded, 'embedded').at(-1)?.state.projection?.embedding) === '0,1', {
				timeout: 10_000,
				message: 'the replaced embedding should reach the runtime',
			});
			await assertOnlyAMarker(Embedded, 'embedded', before);
		});

		it('stages nothing for a revalidation that lost its race to a local write', async () => {
			const before = await expiredAndIndexed(Article, 'raced', { title: 'lambda' }, title);
			const context = {};
			source.answers.set('raced', {
				record: { title: 'mu' },
				during: () => transaction(context, () => Article.put('raced', { title: 'nu' }, context)),
			});
			await Article.get('raced');
			await waitFor(() => !Article.primaryStore.hasLock('raced'));
			const entry = Article.primaryStore.getEntry('raced');
			assert.strictEqual(entry.value.title, 'nu');
			await delivered(Article, 'raced', { kind: 'record', version: entry.version, projection: { title: 'nu' } });
			assert.deepStrictEqual(
				logEntries(Article, 'raced')
					.slice(before.logged)
					.map(({ type }) => type),
				['put']
			);
		});

		it('keeps the marker out of a subscription to the record', async () => {
			await expiredAndIndexed(Article, 'watched', { title: 'xi' }, title);
			const events = [];
			const subscription = await Article.subscribe({ id: 'watched', omitCurrent: true });
			subscription.on('data', (event) => events.push(event));
			try {
				source.answers.set('watched', { record: { title: 'omicron' } });
				const revalidated = await fill(Article, 'watched');
				await delivered(Article, 'watched', {
					kind: 'record',
					version: revalidated.version,
					projection: { title: 'omicron' },
				});
				await Article.put('watched', { title: 'pi' });
				await waitFor(() => events.length > 0, { message: 'the put after the revalidation was not delivered' });
				assert.deepStrictEqual(
					events.map(({ type, value }) => [type, value?.title]),
					[['put', 'pi']]
				);
			} finally {
				subscription.end?.();
			}
		});

		it('logs nothing for a table with no derived index', async () => {
			source.answers.set('plain', { record: { title: 'eta' }, expiresIn: EXPIRED });
			const first = await fill(Unregistered, 'plain');
			const logged = logEntries(Unregistered, 'plain').length;
			source.answers.set('plain', { record: { title: 'theta' } });
			const entry = await fill(Unregistered, 'plain');
			assert.ok(entry.version > first.version);
			assert.strictEqual(logEntries(Unregistered, 'plain').length, logged);
		});

		it('serves the next get from the cache once the revalidation has committed', async () => {
			source.answers.set('counted', { record: { title: 'iota' }, expiresIn: EXPIRED });
			await fill(Article, 'counted');
			source.answers.set('counted', { record: { title: 'kappa' } });
			const calls = source.calls.length;
			await fill(Article, 'counted');
			await Article.get('counted');
			assert.strictEqual(source.calls.length, calls + 1);
		});
	});

	describe('native full-text search', () => {
		let Article, source;

		const matching = async (term) =>
			(
				await Array.fromAsync(
					Article.search({
						conditions: [
							{
								attribute: 'articleSearch',
								comparator: 'matches',
								value: term,
								maxIndexLagMilliseconds: 0,
								waitForIndexMilliseconds: 30_000,
							},
						],
						select: ['id'],
					})
				)
			).map(({ id }) => id);
		const found = (term, ids) =>
			waitFor(async () => String(await matching(term)) === String(ids), {
				timeout: 15_000,
				message: `'${term}' should match [${ids}]`,
			});
		// An expired record cannot be searched for, so a later live write shows the index has passed its fill.
		async function expiredAndIndexed(id, record) {
			source.answers.set(id, { record, expiresIn: EXPIRED });
			const entry = await fill(Article, id);
			await Article.put(`${id}-sentinel`, { title: `sentinel${id}` });
			await found(`sentinel${id}`, [`${id}-sentinel`]);
			return entry;
		}

		before(async function () {
			if (!(await supportsPublishedFullTextBinding())) this.skip();
			setupTestDBPath();
			setMainIsWorker(true);
			setFullTextNativeBindingForTests({
				binding: await loadFullTextNativeBinding(),
				closeTimeoutMilliseconds: 5_000,
				shutdownTimeoutMilliseconds: 10_000,
			});
			source = scriptedSource();
			Article = table({
				database: `source-fill-full-text-${Date.now()}`,
				table: 'Article',
				audit: true,
				attributes: [
					{ name: 'id', type: 'ID', isPrimaryKey: true },
					{ name: 'title', type: 'String' },
				],
				fullTextIndexes: [
					{
						name: 'articleSearch',
						fields: [{ name: 'title' }],
						analyzer: 'english@2',
						stopWords: true,
						positions: true,
						surfaceTerms: true,
						synonyms: [],
					},
				],
			});
			Article.setTTLExpiration({ expiration: 3600, eviction: 3600 });
			Article.sourcedFrom(source.resource);
			await Article.put('first', { title: 'first' });
			await waitFor(() => fullTextDerivedIndexReadiness(Article, 'articleSearch').state === 'ready', 30_000);
		});

		after(async () => {
			const runtime = Article?.derivedIndexRuntime;
			if (Article) Article.derivedIndexRuntime = undefined;
			if (runtime) await runtime.close();
			setFullTextNativeBindingForTests(undefined);
		});

		it('finds a revalidated record by its new text and not by its old', async () => {
			await expiredAndIndexed('changed', { title: 'alphaword' });
			source.answers.set('changed', { record: { title: 'betaword' } });
			await fill(Article, 'changed');
			await found('betaword', ['changed']);
			assert.deepStrictEqual(await matching('alphaword'), []);
		});

		it('still finds a record revalidated to the same text', async () => {
			const before = await expiredAndIndexed('same', { title: 'gammaword' });
			source.answers.set('same', { record: { title: 'gammaword' } });
			const entry = await fill(Article, 'same');
			assert.ok(entry.version > before.version);
			await found('gammaword', ['same']);
		});

		it('finds nothing for a record the source no longer has', async () => {
			source.answers.set('removed', { record: { title: 'deltaword' } });
			await fill(Article, 'removed');
			await found('deltaword', ['removed']);
			await Article.put('removed', { id: 'removed', title: 'deltaword' }, { expiresAt: Date.now() + EXPIRED });
			await Article.put('removed-sentinel', { title: 'sentinelremoved' });
			await found('sentinelremoved', ['removed-sentinel']);
			source.answers.set('removed', {});
			const entry = await fill(Article, 'removed');
			assert.strictEqual(entry.value, null);
			await found('deltaword', []);
		});
	});
});
