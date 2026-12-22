'use strict';

require('../testUtils');
const assert = require('node:assert');
const { table, databases } = require('#src/resources/databases');
const { replayLogs } = require('#src/resources/replayLogs');
const { VERSION_REUSED } = require('#src/resources/RecordEncoder');
const { INVALIDATED } = require('#src/resources/Table');
const { asBinary } = require('#src/resources/asBinary');
const { transaction } = require('#src/resources/transaction');
const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const { fullTextDerivedIndexReadiness, setFullTextNativeBindingForTests } = require('#src/resources/derivedIndexes');
const { loadFullTextNativeBinding } = require('#src/resources/indexes/fullTextNativeBinding');
const { setMainIsWorker, getWorkerIndex } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
const { supportsPublishedFullTextBinding } = require('./fullTextNativePlatform');

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
const DAY = 86400 * 1000;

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
	// what a replicated apply does: the origin's record version, logged under the origin's log key, which an origin
	// mints once per transaction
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
			{ version: now + DAY + 100, nodeId: origin, fullUpdate: true }
		);
		await applyPublish(Table, 'late', { name: 'late message' }, { version: now + DAY - 900, nodeId: origin });
		await applyUpdate(
			Table,
			'relocated',
			{ id: 'relocated', name: 'relocated', count: 1 },
			{
				version: now + DAY + 200,
				nodeId: origin,
				fullUpdate: true,
			}
		);
		await applyRelocate(Table, 'relocated', { version: now + DAY + 1200, nodeId: origin });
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
			{ version: now + DAY + 300, nodeId: origin }
		);
		await applyUpdate(Table, 'resequenced', { name: 'older' }, { version: now + DAY - 700, nodeId: origin });
		const second = getIdOfRemoteNode('replay-held-second', Table.auditStore);
		const folded = now + 2 * DAY;
		await applyUpdate(
			Table,
			'folded',
			{ id: 'folded', name: 'put', count: 1 },
			{
				version: folded,
				nodeId: origin,
				fullUpdate: true,
			}
		);
		await applyUpdate(Table, 'folded', { name: 'patched' }, { version: folded + 3000, nodeId: origin });
		await applyUpdate(
			Table,
			'folded',
			{ count: { __op__: 'add', value: 1 } },
			{ version: folded + 1000, nodeId: origin }
		);
		await applyUpdate(Table, 'folded', { name: 'last' }, { version: folded + 4000, nodeId: origin });
		const tied = now + 3 * DAY;
		await applyUpdate(
			Table,
			'tied',
			{ id: 'tied', name: 'tied', count: 1 },
			{
				version: tied - 5000,
				nodeId: origin,
				fullUpdate: true,
			}
		);
		await applyUpdate(
			Table,
			'tied',
			{ count: { __op__: 'add', value: 1 } },
			{
				version: tied,
				logKey: tied + 100,
				nodeId: origin,
			}
		);
		await applyUpdate(
			Table,
			'tied',
			{ count: { __op__: 'add', value: 1 } },
			{
				version: tied,
				logKey: tied + 200,
				nodeId: second,
			}
		);
		const composite = ['composite', 1];
		await Table.put(composite, { name: 'composite', count: 1 });
		await Table.patch(composite, { count: { __op__: 'add', value: 1 } });
		await Table.patch(composite, { name: 'last' });
		await transaction({}, async () => {
			await Table.put('putInvalidated', { name: 'put', count: 1 });
			await Table.invalidate('putInvalidated');
		});
		await Table.put('twoPatches', { name: 'before', count: 1 });
		await transaction({}, async () => {
			await Table.patch('twoPatches', { name: 'first' });
			await Table.patch('twoPatches', { count: { __op__: 'add', value: 1 } });
		});
		const ids = [
			'putInvalidated',
			'twoPatches',
			composite,
			'folded',
			'tied',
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
		assert.equal(before.folded.value.count, 2);
		assert.equal(before.tied.value.count, 3);
		assert.equal(before[composite].value.count, 2);
		assert.equal(before.twoPatches.value.count, 2);
		assert.ok(before.putInvalidated.metadataFlags & INVALIDATED, 'premise: the frame ends invalidated');
		assert.ok(
			!before.folded.additionalAuditRefs?.some((ref) => ref.version === folded + 1000),
			'premise: a later write moved the folded increment off the row'
		);
		for (const id of ['put', 'patched', 'added', 'published'])
			assert.equal(before[id].metadataFlags & VERSION_REUSED, 0, `premise: ${id} is not resequenced`);
		assert.ok(before.resequenced.metadataFlags & VERSION_REUSED, 'premise: a genuine resequence reuses its version');
		assert.ok(before.late.additionalAuditRefs?.length, 'premise: the late message is a branch ref');

		await replay();

		for (const id of ids) assert.deepStrictEqual(stored(Table, id), before[id], id);

		// a completed replay keeps its lock for the process; a second crash would replay the same log again
		Table.primaryStore.rootStore.unlock('replayLogs');
		await replay();

		for (const id of ids) assert.deepStrictEqual(stored(Table, id), before[id], id);
	});

	it('finds a composite id in the log by its stored bytes', async () => {
		const { Table } = auditedTable();
		const short = ['pair', 1];
		const long = ['pair', 1, null];
		const notANumber = ['pair', NaN];
		await transaction({}, async () => {
			await Table.put(short, { name: 'short', count: 1 });
			await Table.put(long, { name: 'long', count: 1 });
			await Table.put(notANumber, { name: 'nan', count: 1 });
		});
		const key = Table.primaryStore.getEntry(long).localTime;
		// a decoded trailing null reads back as '', so compare element counts
		assert.equal(Table.auditStore.getSync(key, Table.tableId, long, 0, true)?.recordId.length, 3);
		assert.equal(Table.auditStore.getSync(key, Table.tableId, short, 0, true)?.recordId.length, 2);
		assert.ok(Number.isNaN(Table.auditStore.getSync(key, Table.tableId, notANumber, 0, true)?.recordId[1]));
	});

	it('does not take a row version for the log key of a different write', async () => {
		const { Table, replay } = auditedTable();
		const origin = getIdOfRemoteNode('replay-held-origin', Table.auditStore);
		const base = Date.now() + DAY;
		await applyUpdate(
			Table,
			'split',
			{ id: 'split', name: 'put', count: 1 },
			{
				version: base,
				nodeId: origin,
				fullUpdate: true,
			}
		);
		await applyUpdate(Table, 'split', { name: 'head' }, { version: base + 2000, logKey: base + 3000, nodeId: origin });
		assert.ok(
			Table.primaryStore.getEntry('split').additionalAuditRefs?.some((ref) => ref.version === base + 3000),
			'premise: the head names its own log key in a ref'
		);
		const beforeLost = Table.primaryStore.getBinarySync('split');
		await applyUpdate(
			Table,
			'split',
			{ count: { __op__: 'add', value: 1 } },
			{
				version: base + 1000,
				logKey: base + 2000,
				nodeId: origin,
			}
		);
		const expected = stored(Table, 'split').value;
		assert.equal(expected.count, 2);
		Table.primaryStore.putSync('split', asBinary(beforeLost));

		await replay();

		assert.deepStrictEqual(stored(Table, 'split').value, expected);
	});

	it('restores a full put over an owner stub that carries its identity', async () => {
		const { Table, replay } = auditedTable();
		const origin = getIdOfRemoteNode('replay-held-origin', Table.auditStore);
		const version = Date.now() + DAY;
		// a base copy stores the stub with no audit entry
		await fromOrigin(
			Table,
			'owned',
			(resource) => resource._writeInvalidate('owned', { id: 'owned' }, { nodeId: origin, version, isCopyApply: true }),
			version
		);
		const stub = Table.primaryStore.getBinarySync('owned');
		await applyUpdate(
			Table,
			'owned',
			{ id: 'owned', name: 'body', count: 1 },
			{
				version,
				nodeId: origin,
				fullUpdate: true,
			}
		);
		assert.equal(Table.primaryStore.getEntry('owned').value?.name, 'body', 'premise: the put filled the stub');
		Table.primaryStore.putSync('owned', asBinary(stub));
		assert.ok(Table.primaryStore.getEntry('owned').metadataFlags & INVALIDATED, 'premise: the stub is back');

		await replay();

		const after = Table.primaryStore.getEntry('owned');
		assert.equal(after.value?.name, 'body');
		assert.equal(after.metadataFlags & INVALIDATED, 0);
	});

	it('applies a delete, invalidate or recreation the row does not show at its own key and version', async () => {
		const { Table, replay } = auditedTable();
		const origin = getIdOfRemoteNode('replay-held-origin', Table.auditStore);
		const version = Date.now() + DAY;
		const copied = {};
		for (const id of ['deleted', 'invalidated', 'recreated', 'patched']) {
			// a base copy at the version the origin's later write carries, with no audit entry
			await fromOrigin(
				Table,
				id,
				(resource) =>
					resource._writeUpdate(id, { id, name: 'copy', count: 1 }, true, {
						isNotification: true,
						nodeId: origin,
						version,
						isCopyApply: true,
					}),
				version
			);
			copied[id] = Table.primaryStore.getBinarySync(id);
		}
		await fromOrigin(
			Table,
			'deleted',
			(resource) => resource._writeDelete('deleted', { nodeId: origin, version }),
			version
		);
		await fromOrigin(
			Table,
			'invalidated',
			(resource) => resource._writeInvalidate('invalidated', { id: 'invalidated' }, { nodeId: origin, version }),
			version
		);
		await fromOrigin(
			Table,
			'recreated',
			async (resource) => {
				await resource._writeDelete('recreated', { nodeId: origin, version });
				await resource._writeUpdate('recreated', { id: 'recreated', name: 'again', count: 2 }, true, {
					isNotification: true,
					nodeId: origin,
					version,
				});
			},
			version
		);
		// the copy equals the frame's put, and a patch follows it
		await fromOrigin(
			Table,
			'patched',
			async (resource) => {
				await resource._writeDelete('patched', { nodeId: origin, version });
				await resource._writeUpdate('patched', { id: 'patched', name: 'copy', count: 1 }, true, {
					isNotification: true,
					nodeId: origin,
					version,
				});
				await resource._writeUpdate('patched', { count: { __op__: 'add', value: 1 } }, false, {
					isNotification: true,
					nodeId: origin,
					version,
				});
			},
			version
		);
		assert.equal(Table.primaryStore.getEntry('patched').value.count, 2, 'premise: the patch applied');
		assert.equal(Table.primaryStore.getEntry('deleted')?.value, null, 'premise: the delete applied');
		assert.equal(Table.primaryStore.getEntry('recreated').value.name, 'again', 'premise: the put applied');
		assert.ok(
			Table.primaryStore.getEntry('invalidated').metadataFlags & INVALIDATED,
			'premise: the invalidate applied'
		);
		for (const id of ['deleted', 'invalidated', 'recreated', 'patched'])
			Table.primaryStore.putSync(id, asBinary(copied[id]));

		await replay();

		assert.equal(Table.primaryStore.getEntry('deleted')?.value, null);
		assert.ok(Table.primaryStore.getEntry('invalidated').metadataFlags & INVALIDATED);
		assert.equal(Table.primaryStore.getEntry('recreated').value.name, 'again');
		assert.equal(Table.primaryStore.getEntry('patched').value.count, 2);
	});

	it('replays a recreation whose computed attribute cannot be computed', async () => {
		const name = `ReplayHeldComputed${++tables}`;
		const database = `replayHeld_${name}`;
		const Table = table({
			table: name,
			database,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'name' },
				{ name: 'count' },
				{ name: 'upper', computed: { from: (record) => record.name.toUpperCase() }, enumerable: true },
			],
			audit: true,
		});
		const origin = getIdOfRemoteNode('replay-held-origin', Table.auditStore);
		const version = Date.now() + DAY;
		await applyUpdate(
			Table,
			'recreated',
			{ id: 'recreated', name: 'first', count: 1 },
			{ version: version - 1000, nodeId: origin, fullUpdate: true }
		);
		// recreated without the field the computed attribute reads
		await fromOrigin(
			Table,
			'recreated',
			async (resource) => {
				await resource._writeDelete('recreated', { nodeId: origin, version });
				await resource._writeUpdate('recreated', { id: 'recreated', count: 2 }, true, {
					isNotification: true,
					nodeId: origin,
					version,
				});
			},
			version
		);
		const expected = stored(Table, 'recreated');
		assert.equal(expected.additionalAuditRefs, undefined, 'premise: the row has no refs');

		await replayLogs(Table.primaryStore.rootStore, databases[database], true);

		const after = stored(Table, 'recreated');
		assert.deepStrictEqual(after.value, expected.value);
		assert.equal(after.metadataFlags & VERSION_REUSED, expected.metadataFlags & VERSION_REUSED);
	});

	it('applies a write whose predecessor two origins logged at one key and version', async () => {
		const { Table, replay } = auditedTable();
		const first = getIdOfRemoteNode('replay-collide-a', Table.auditStore);
		const second = getIdOfRemoteNode('replay-collide-b', Table.auditStore);
		const third = getIdOfRemoteNode('replay-collide-c', Table.auditStore);
		const base = Date.now() + DAY;
		await applyUpdate(
			Table,
			'collided',
			{ id: 'collided', name: 'put', count: 1 },
			{ version: base, nodeId: third, fullUpdate: true }
		);
		await applyUpdate(Table, 'collided', { name: 'second' }, { version: base + 1000, nodeId: second });
		// replay starts after these
		await Table.primaryStore.rootStore.flush();
		// records the second origin's write as its predecessor, with no origin
		await applyUpdate(Table, 'collided', { name: 'later' }, { version: base + 2000, nodeId: first });
		const beforeLost = Table.primaryStore.getBinarySync('collided');
		// arrives late, at the second origin's log key and version
		await applyUpdate(
			Table,
			'collided',
			{ count: { __op__: 'add', value: 1 } },
			{ version: base + 1000, nodeId: first }
		);
		assert.equal(stored(Table, 'collided').value.count, 2, 'premise: the late add applied');
		Table.primaryStore.putSync('collided', asBinary(beforeLost));

		await replay();

		// either entry could be the predecessor, so proof declines and the add applies
		assert.equal(stored(Table, 'collided').value.count, 2);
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
		await Table.put('invalidatedFrame', { name: 'first', count: 1 });
		const invalidatedFrameFirst = Table.primaryStore.getBinarySync('invalidatedFrame');
		await transaction({}, async () => {
			await Table.put('invalidatedFrame', { name: 'second', count: 2 });
			await Table.invalidate('invalidatedFrame');
		});
		await Table.put('patchFrame', { name: 'first', count: 1 });
		const patchFrameFirst = Table.primaryStore.getBinarySync('patchFrame');
		await transaction({}, async () => {
			await Table.patch('patchFrame', { name: 'second' });
			await Table.patch('patchFrame', { count: { __op__: 'add', value: 1 } });
		});
		const ids = ['lost', 'behind', 'frame', 'invalidatedFrame', 'patchFrame'];
		const expected = Object.fromEntries(ids.map((id) => [id, stored(Table, id)]));
		assert.equal(expected.frame.value.count, 2);
		assert.equal(expected.patchFrame.value.count, 2);
		assert.ok(expected.invalidatedFrame.metadataFlags & INVALIDATED, 'premise: the frame ends invalidated');
		// what a crash leaves when the store held one write and not those after it
		Table.primaryStore.removeSync('lost');
		Table.primaryStore.putSync('behind', asBinary(behindFirst));
		Table.primaryStore.putSync('frame', asBinary(frameFirst));
		Table.primaryStore.putSync('invalidatedFrame', asBinary(invalidatedFrameFirst));
		Table.primaryStore.putSync('patchFrame', asBinary(patchFrameFirst));
		assert.equal(Table.primaryStore.getEntry('behind').value.count, 1, 'premise: the row is back at its first write');
		assert.equal(Table.primaryStore.getEntry('frame').value.count, 1, 'premise: the row is back at its first write');

		await replay();

		for (const id of ids) {
			const after = stored(Table, id);
			assert.deepStrictEqual(after.value, expected[id].value, id);
			assert.equal(after.version, expected[id].version, id);
			assert.equal(
				after.metadataFlags & (VERSION_REUSED | INVALIDATED),
				expected[id].metadataFlags & (VERSION_REUSED | INVALIDATED),
				id
			);
		}
	});
});

describe('Full-text search after crash replay over rows the store already holds', () => {
	let Product;
	let wasMainWorker;

	before(async function () {
		if (isLMDB || !(await supportsPublishedFullTextBinding())) this.skip();
		wasMainWorker = getWorkerIndex() === 0;
		setMainIsWorker(true);
		setFullTextNativeBindingForTests({
			binding: await loadFullTextNativeBinding(),
			closeTimeoutMilliseconds: 5_000,
			shutdownTimeoutMilliseconds: 10_000,
		});
	});

	after(async () => {
		if (wasMainWorker === undefined) return;
		try {
			const runtime = Product?.derivedIndexRuntime;
			if (Product) Product.derivedIndexRuntime = undefined;
			if (runtime) await runtime.close();
		} finally {
			setFullTextNativeBindingForTests(undefined);
			setMainIsWorker(wasMainWorker);
		}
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
