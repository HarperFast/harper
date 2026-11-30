'use strict';

require('../testUtils');
const assert = require('node:assert');
const { table, databases } = require('#src/resources/databases');
const { replayLogs } = require('#src/resources/replayLogs');
const { VERSION_REUSED } = require('#src/resources/RecordEncoder');
const { asBinary } = require('#src/resources/asBinary');
const { transaction } = require('#src/resources/transaction');
const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const { fullTextDerivedIndexReadiness, setFullTextNativeBindingForTests } = require('#src/resources/derivedIndexes');
const { loadFullTextNativeBinding } = require('#src/resources/indexes/fullTextNativeBinding');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
const { supportsPublishedFullTextBinding } = require('./fullTextNativePlatform');

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
const DAY = 86400 * 1000;

// Crash replay starts at the transaction log's recorded flush position, which can trail what the
// store already holds. Replaying a write the committed row already holds must leave the row as it was.
describe('Crash replay over rows that already hold the replayed writes', () => {
	let tables = 0;
	function auditedTable() {
		const name = `ReplayHeld${++tables}`;
		const database = `replayHeld_${name}`;
		const Table = table({
			table: name,
			database,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }, { name: 'count' }],
			audit: true,
		});
		return { Table, replay: () => replayLogs(Table.primaryStore.rootStore, databases[database], true) };
	}
	function stored(Table, id) {
		const entry = Table.primaryStore.getEntry(id);
		return {
			version: entry?.version,
			nodeId: entry?.nodeId,
			metadataFlags: entry?.metadataFlags,
			additionalAuditRefs: entry?.additionalAuditRefs,
			value: entry?.value == null ? entry?.value : { ...entry.value },
		};
	}
	// what a replicated apply does: the origin's record version, logged under the origin's log key
	function fromOrigin(Table, id, write, logKey) {
		const context = { source: {}, sourceApply: true, timestamp: logKey };
		return transaction(context, async () => write(await Table.getResource(id, context, { ensureLoaded: false })));
	}
	const applyUpdate = (Table, id, record, { version, nodeId, fullUpdate = false, logKey = version }) =>
		fromOrigin(
			Table,
			id,
			(resource) => resource._writeUpdate(id, record, fullUpdate, { isNotification: true, nodeId, version }),
			logKey
		);
	const applyPublish = (Table, id, message, { version, nodeId }) =>
		fromOrigin(Table, id, (resource) => resource._writePublish(id, message, { nodeId, version }), version);
	const applyRelocate = (Table, id, { version, nodeId }) =>
		fromOrigin(Table, id, (resource) => resource._writeRelocate(id, { nodeId, version }), version);

	before(function () {
		if (isLMDB) this.skip();
	});

	it('leaves rows that hold every replayed write unchanged', async () => {
		const { Table, replay } = auditedTable();
		const origin = getIdOfRemoteNode('replay-held-origin', Table.auditStore);
		const now = Date.now();
		await Table.put('put', { name: 'put', count: 1 });
		await Table.put('patched', { name: 'before', count: 1 });
		await Table.patch('patched', { name: 'after' });
		await Table.patch('patched', { name: 'last' });
		await Table.put('added', { name: 'added', count: 1 });
		await Table.patch('added', { count: { __op__: 'add', value: 1 } });
		await Table.put('invalidated', { name: 'invalidated', count: 1 });
		await Table.invalidate('invalidated');
		await Table.put('reinstated', { name: 'first', count: 1 });
		await Table.invalidate('reinstated');
		await Table.put('reinstated', { name: 'second', count: 1 });
		await Table.put('published', { name: 'published', count: 1 });
		await Table.publish('published', { name: 'message' });
		await Table.put('deleted', { name: 'deleted', count: 1 });
		await Table.delete('deleted');
		await transaction({}, async () => {
			await Table.delete('recreated');
			await Table.put('recreated', { name: 'recreated', count: 1 });
		});
		await applyUpdate(
			Table,
			'superseded',
			{ id: 'superseded', name: 'newer', count: 1 },
			{
				version: now + DAY,
				nodeId: origin,
				fullUpdate: true,
			}
		);
		await applyUpdate(
			Table,
			'superseded',
			{ count: { __op__: 'add', value: 1 } },
			{ version: now + DAY - 1000, nodeId: origin }
		);
		await applyUpdate(
			Table,
			'late',
			{ id: 'late', name: 'late', count: 1 },
			{ version: now + DAY, nodeId: origin, fullUpdate: true }
		);
		await applyPublish(Table, 'late', { name: 'late message' }, { version: now + DAY - 1000, nodeId: origin });
		await applyUpdate(
			Table,
			'relocated',
			{ id: 'relocated', name: 'relocated', count: 1 },
			{
				version: now + DAY,
				nodeId: origin,
				fullUpdate: true,
			}
		);
		await applyRelocate(Table, 'relocated', { version: now + DAY + 1000, nodeId: origin });
		await applyUpdate(
			Table,
			'filled',
			{ id: 'filled', name: 'filled', count: 1 },
			{
				version: now - 1000,
				logKey: now - 500,
				nodeId: origin,
				fullUpdate: true,
			}
		);
		await applyUpdate(
			Table,
			'resequenced',
			{ count: { __op__: 'add', value: 1 } },
			{ version: now + DAY, nodeId: origin }
		);
		await applyUpdate(Table, 'resequenced', { name: 'older' }, { version: now + DAY - 1000, nodeId: origin });
		const ids = [
			'put',
			'patched',
			'added',
			'invalidated',
			'reinstated',
			'published',
			'deleted',
			'recreated',
			'superseded',
			'late',
			'relocated',
			'filled',
			'resequenced',
		];
		const before = Object.fromEntries(ids.map((id) => [id, stored(Table, id)]));
		assert.equal(before.added.value.count, 2);
		for (const id of ['put', 'patched', 'added', 'published'])
			assert.equal(before[id].metadataFlags & VERSION_REUSED, 0, `premise: ${id} is not resequenced`);
		assert.ok(before.resequenced.metadataFlags & VERSION_REUSED, 'premise: a genuine resequence reuses its version');
		assert.ok(before.late.additionalAuditRefs?.length, 'premise: the late message is a branch ref');

		await replay();

		for (const id of ids) assert.deepStrictEqual(stored(Table, id), before[id], id);
	});

	it('still applies what the row lost', async () => {
		const { Table, replay } = auditedTable();
		await Table.put('lost', { name: 'lost', count: 1 });
		await Table.put('behind', { name: 'first', count: 1 });
		const behindFirst = Table.primaryStore.getBinarySync('behind');
		await Table.patch('behind', { name: 'second', count: { __op__: 'add', value: 1 } });
		await Table.put('frame', { name: 'frame', count: 1 });
		const frameFirst = Table.primaryStore.getBinarySync('frame');
		await transaction({}, async () => {
			await Table.publish('frame', { name: 'message' });
			await Table.patch('frame', { count: { __op__: 'add', value: 1 } });
		});
		const expected = Object.fromEntries(['lost', 'behind', 'frame'].map((id) => [id, stored(Table, id)]));
		assert.equal(expected.frame.value.count, 2);
		// what a crash leaves when the store held one write and not those after it
		Table.primaryStore.removeSync('lost');
		Table.primaryStore.putSync('behind', asBinary(behindFirst));
		Table.primaryStore.putSync('frame', asBinary(frameFirst));
		assert.equal(Table.primaryStore.getEntry('behind').value.count, 1, 'premise: the row is back at its first write');
		assert.equal(Table.primaryStore.getEntry('frame').value.count, 1, 'premise: the row is back at its first write');

		await replay();

		for (const id of ['lost', 'behind', 'frame']) {
			const after = stored(Table, id);
			assert.deepStrictEqual(after.value, expected[id].value, id);
			assert.equal(after.version, expected[id].version, id);
			assert.equal(after.metadataFlags & VERSION_REUSED, expected[id].metadataFlags & VERSION_REUSED, id);
		}
	});
});

describe('Full-text search after crash replay over rows the store already holds', () => {
	let Product;

	before(async function () {
		if (isLMDB || !(await supportsPublishedFullTextBinding())) this.skip();
		setMainIsWorker(true);
		setFullTextNativeBindingForTests({
			binding: await loadFullTextNativeBinding(),
			closeTimeoutMilliseconds: 5_000,
			shutdownTimeoutMilliseconds: 10_000,
		});
	});

	after(async () => {
		const runtime = Product?.derivedIndexRuntime;
		if (Product) Product.derivedIndexRuntime = undefined;
		if (runtime) await runtime.close();
		setFullTextNativeBindingForTests(undefined);
	});

	it('keeps returning the replayed records', async () => {
		const database = 'replayHeldFullText';
		Product = table({
			database,
			table: 'Product',
			audit: true,
			attributes: [
				{ name: 'id', type: 'ID', isPrimaryKey: true },
				{ name: 'title', type: 'String' },
			],
			fullTextIndexes: [
				{
					name: 'catalogSearch',
					fields: [{ name: 'title' }],
					analyzer: 'english@2',
					stopWords: true,
					positions: true,
					surfaceTerms: true,
					synonyms: [],
				},
			],
		});
		await Product.put({ id: 'one', title: 'Waterproof trail shoes' });
		await Product.put({ id: 'two', title: 'Waterproof road shoes' });
		await waitFor(() => fullTextDerivedIndexReadiness(Product, 'catalogSearch').state === 'ready', 30000);
		const search = async () => {
			const found = [];
			for await (const record of Product.search({
				conditions: [
					{
						attribute: 'catalogSearch',
						comparator: 'matches',
						value: 'waterproof',
						maxIndexLagMilliseconds: 0,
						waitForIndexMilliseconds: 30000,
					},
				],
				select: ['id'],
			}))
				found.push(record.id);
			return found.sort();
		};
		assert.deepStrictEqual(await search(), ['one', 'two']);

		await replayLogs(Product.primaryStore.rootStore, databases[database], true);

		assert.deepStrictEqual(await search(), ['one', 'two']);
	});
});
