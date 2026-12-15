const assert = require('node:assert');
const { existsSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { transaction } = require('#src/resources/transaction');
const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const { createBlob, getFilePathForBlob } = require('#src/resources/blob');

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
// A base copy writes no audit entry on RocksDB only; LMDB audits it, so its history is complete.
const itOnRocksDB = isLMDB ? it.skip : it;
const itOnLmdb = isLMDB ? it : it.skip;

let nextTimestamp = Date.now() + 5_000_000;

for (const loadAsInstance of [true, false]) {
	describe(`out-of-order write behind incomplete audit history (loadAsInstance=${loadAsInstance})`, () => {
		let Rows;
		let nextId = 1;

		before(async () => {
			setupTestDBPath();
			setMainIsWorker(true);
			Rows = table({
				table: `IncompleteHistory${loadAsInstance}`,
				database: 'outOfOrderIncompleteHistory',
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'tag', indexed: true },
					{ name: 'data' },
					{ name: 'extra' },
					{ name: 'count' },
				],
				audit: true,
			});
			Rows.loadAsInstance = loadAsInstance;
			if (Rows.indexingOperation) await Rows.indexingOperation;
		});

		function applyFrom(nodeName, id, update, version, { fullUpdate = false, isCopyApply = false } = {}) {
			const context = { source: {}, sourceApply: true, timestamp: version };
			return transaction(context, async () => {
				const resource = await Rows.getResource(id, context);
				await resource._writeUpdate(id, update, fullUpdate, {
					isNotification: true,
					nodeId: getIdOfRemoteNode(nodeName, Rows.auditStore),
					version,
					isCopyApply,
				});
			});
		}

		async function idsTagged(tag) {
			const ids = [];
			for await (const record of Rows.search({ conditions: [{ attribute: 'tag', value: tag }] })) ids.push(record.id);
			return ids;
		}

		function loggedAt(id, version) {
			return [...Rows.auditStore.getRange({ start: version, end: version + 1 })]
				.filter((entry) => entry.tableId === Rows.tableId && entry.recordId === id && entry.version === version)
				.map((entry) => entry.type);
		}

		async function seedCopiedRow() {
			const id = `copied-${nextId++}`;
			const version = (nextTimestamp += 10_000);
			const newerBytes = randomBytes(25000);
			const newerBlob = await createBlob(newerBytes);
			await applyFrom('incomplete-history-origin', id, { id, tag: 'newer', data: newerBlob, count: 10 }, version, {
				fullUpdate: true,
				isCopyApply: true,
			});
			assert.strictEqual((await Rows.getHistoryOfRecord(id)).length, 0, 'the copied row must have no audit entry');
			return { id, version, newerBytes, newerBlob };
		}

		async function assertNewerFieldsKept(id, { newerBytes, newerBlob }) {
			const record = await Rows.get(id);
			assert.strictEqual(record.tag, 'newer', 'the late write overwrote a newer scalar');
			assert.ok(Buffer.from(await record.data.bytes()).equals(newerBytes), 'the late write replaced the newer blob');
			assert.ok(existsSync(getFilePathForBlob(newerBlob)), 'the newer blob file was unlinked');
			assert.ok((await idsTagged('newer')).includes(id), 'the newer index entry was removed');
			assert.ok(!(await idsTagged('stale')).includes(id), 'the late write was indexed');
			return record;
		}

		itOnRocksDB('a late patch keeps the newer fields of a base-copied row', async () => {
			const seeded = await seedCopiedRow();
			const { id, version } = seeded;
			const staleBlob = await createBlob(randomBytes(25000));
			await applyFrom(
				'incomplete-history-late',
				id,
				{ tag: 'stale', data: staleBlob, extra: 'added', count: { __op__: 'add', value: 1 } },
				version - 50
			);
			const record = await assertNewerFieldsKept(id, seeded);
			assert.strictEqual(record.extra, 'added', 'a key the copied row lacked must still merge');
			assert.strictEqual(record.count, 11, 'an increment commutes with the copied row');
			assert.strictEqual(Rows.primaryStore.getEntry(id).version, version);
		});

		itOnRocksDB('a late patch whose keys the base-copied row all holds leaves the row unchanged', async () => {
			const seeded = await seedCopiedRow();
			const { id, version } = seeded;
			const before = { ...Rows.primaryStore.getEntry(id).value };
			await applyFrom(
				'incomplete-history-late',
				id,
				{ tag: 'stale', data: await createBlob(randomBytes(25000)), count: 1 },
				version - 50
			);
			await assertNewerFieldsKept(id, seeded);
			const entry = Rows.primaryStore.getEntry(id);
			assert.strictEqual(entry.value.count, 10);
			assert.deepStrictEqual(Object.keys(entry.value), Object.keys(before));
			assert.strictEqual(entry.version, version);
			assert.deepStrictEqual(
				loggedAt(id, version - 50),
				['patch'],
				'the late patch must stay in the audit log for relay'
			);
		});

		itOnRocksDB('a late patch does not replace a null the base-copied row holds', async () => {
			const id = `copied-${nextId++}`;
			const version = (nextTimestamp += 10_000);
			await applyFrom('incomplete-history-origin', id, { id, tag: 'newer', extra: null }, version, {
				fullUpdate: true,
				isCopyApply: true,
			});
			await applyFrom('incomplete-history-late', id, { extra: 'stale' }, version - 50);
			assert.strictEqual(Rows.primaryStore.getEntry(id).value.extra, null);
		});

		itOnRocksDB('a re-delivered late patch is logged once and its increment applied once', async () => {
			const seeded = await seedCopiedRow();
			const { id, version } = seeded;
			const latePatch = () => ({ tag: 'stale', extra: 'added', count: { __op__: 'add', value: 1 } });
			for (let i = 0; i < 3; i++) await applyFrom('incomplete-history-late', id, latePatch(), version - 50);
			const record = await assertNewerFieldsKept(id, seeded);
			assert.strictEqual(record.count, 11);
			assert.deepStrictEqual(loggedAt(id, version - 50), ['patch']);
		});

		itOnRocksDB('a late assignment under a collected newer increment keeps the stored sum', async () => {
			const seeded = await seedCopiedRow();
			const { id, version } = seeded;
			await applyFrom('incomplete-history-origin', id, { count: { __op__: 'add', value: 5 } }, version + 100);
			await applyFrom('incomplete-history-late', id, { count: 7, extra: 'added' }, version - 50);
			const record = await assertNewerFieldsKept(id, seeded);
			assert.strictEqual(record.count, 15);
			assert.strictEqual(record.extra, 'added');
		});

		itOnRocksDB('a late full put that adds nothing leaves the row unchanged and stays in the audit log', async () => {
			const seeded = await seedCopiedRow();
			const { id, version } = seeded;
			await applyFrom('incomplete-history-origin', id, { extra: 'patched' }, version + 100);
			const before = { ...Rows.primaryStore.getEntry(id).value };
			await applyFrom('incomplete-history-late', id, { id, tag: 'stale', extra: 'stale', count: 1 }, version - 50, {
				fullUpdate: true,
			});
			const record = await assertNewerFieldsKept(id, seeded);
			assert.strictEqual(record.extra, 'patched');
			assert.strictEqual(record.count, 10);
			const entry = Rows.primaryStore.getEntry(id);
			assert.deepStrictEqual(Object.keys(entry.value), Object.keys(before));
			assert.strictEqual(entry.version, version + 100);
			assert.deepStrictEqual(loggedAt(id, version - 50), ['put'], 'the late put must stay in the audit log for relay');
		});

		itOnRocksDB('a late full put behind a newer patch keeps the newer fields of a base-copied row', async () => {
			const seeded = await seedCopiedRow();
			const { id, version } = seeded;
			await applyFrom('incomplete-history-origin', id, { extra: 'patched' }, version + 100);
			await applyFrom(
				'incomplete-history-late',
				id,
				{ id, tag: 'stale', data: await createBlob(randomBytes(25000)), extra: 'stale', other: 'from-put' },
				version - 50,
				{ fullUpdate: true }
			);
			const record = await assertNewerFieldsKept(id, seeded);
			assert.strictEqual(record.extra, 'patched');
			assert.strictEqual(record.count, 10);
			assert.strictEqual(record.other, 'from-put', 'a key the newer row lacked must still merge');
			assert.strictEqual(Rows.primaryStore.getEntry(id).version, version + 100);
		});

		itOnRocksDB('a late patch staged after a newer write of its frame keeps a base-copied row', async () => {
			const seeded = await seedCopiedRow();
			const { id, version } = seeded;
			const nodeId = getIdOfRemoteNode('incomplete-history-late', Rows.auditStore);
			const context = { source: {}, sourceApply: true, timestamp: version + 200 };
			await transaction(context, async () => {
				for (const [update, writeVersion] of [
					[{ extra: 'from-frame' }, version + 100],
					[{ tag: 'stale', extra: 'stale', other: 'added' }, version - 50],
				])
					await (
						await Rows.getResource(id, context)
					)._writeUpdate(id, update, false, { isNotification: true, nodeId, version: writeVersion });
			});
			const record = await assertNewerFieldsKept(id, seeded);
			assert.strictEqual(record.extra, 'from-frame');
			assert.strictEqual(record.other, 'added');
		});

		itOnRocksDB('an older write staged after a newer write of its frame keeps the fields that write set', async () => {
			const id = `frame-${nextId++}`;
			const version = (nextTimestamp += 10_000);
			await Rows.put(id, { tag: 'base', extra: 'base', count: 10 }, { timestamp: version });
			const nodeId = getIdOfRemoteNode('incomplete-history-late', Rows.auditStore);
			const context = { source: {}, sourceApply: true, timestamp: version + 200 };
			await transaction(context, async () => {
				for (const [update, writeVersion] of [
					[{ extra: 'newer', count: 20 }, version + 100],
					[{ tag: 'older', extra: 'older', count: { __op__: 'add', value: 1 }, other: 'added' }, version + 50],
				])
					await (
						await Rows.getResource(id, context)
					)._writeUpdate(id, update, false, { isNotification: true, nodeId, version: writeVersion });
			});
			const { id: _id, ...fields } = { ...Rows.primaryStore.getEntry(id).value };
			assert.deepStrictEqual(fields, { tag: 'older', extra: 'newer', count: 20, other: 'added' });
			assert.ok(!(await idsTagged('base')).includes(id));
		});

		async function applyFrame(id, frameVersion, writes) {
			const nodeId = getIdOfRemoteNode('incomplete-history-late', Rows.auditStore);
			const context = { source: {}, sourceApply: true, timestamp: frameVersion };
			await transaction(context, async () => {
				for (const [type, version, update] of writes) {
					const resource = await Rows.getResource(id, context);
					if (type === 'delete') await resource._writeDelete(id, { nodeId, version });
					else if (type === 'invalidate')
						await resource._writeInvalidate(id, update, { isNotification: true, nodeId, version });
					else await resource._writeUpdate(id, update, type === 'put', { isNotification: true, nodeId, version });
				}
			});
		}

		itOnRocksDB('an older full put staged after a newer patch of its frame merges under that patch', async () => {
			const id = `frame-${nextId++}`;
			const version = (nextTimestamp += 10_000);
			await Rows.put(id, { tag: 'base', extra: 'base' }, { timestamp: version });
			await applyFrame(id, version + 200, [
				['patch', version + 100, { extra: 'newer' }],
				['put', version + 50, { id, tag: 'put', extra: 'put', other: 'added' }],
			]);
			const { id: _id, ...fields } = { ...Rows.primaryStore.getEntry(id).value };
			assert.deepStrictEqual(fields, { tag: 'put', extra: 'newer', other: 'added' });
			assert.ok(!(await idsTagged('base')).includes(id));
		});

		itOnRocksDB('an older full put staged after a newer invalidate and patch of its frame adds nothing', async () => {
			const id = `frame-${nextId++}`;
			const version = (nextTimestamp += 10_000);
			await Rows.put(id, { tag: 'base', extra: 'base' }, { timestamp: version });
			await applyFrame(id, version + 200, [
				['invalidate', version + 100, { id, tag: 'stub' }],
				['patch', version + 150, { extra: 'newer' }],
				['put', version + 50, { id, tag: 'put', extra: 'put', other: 'added' }],
			]);
			const entry = Rows.primaryStore.getEntry(id);
			assert.deepStrictEqual({ ...entry.value }, { id, tag: 'stub' });
			assert.ok(!(await idsTagged('put')).includes(id));
		});

		itOnRocksDB('an older patch staged after a newer delete and recreation of its frame adds nothing', async () => {
			const id = `frame-${nextId++}`;
			const version = (nextTimestamp += 10_000);
			await Rows.put(id, { tag: 'base', extra: 'base' }, { timestamp: version });
			await applyFrame(id, version + 200, [
				['delete', version + 100],
				['patch', version + 150, { extra: 'recreated' }],
				['patch', version + 50, { tag: 'older', other: 'older' }],
			]);
			const { id: _id, ...fields } = { ...Rows.primaryStore.getEntry(id).value };
			assert.deepStrictEqual(fields, { extra: 'recreated' });
			assert.ok(!(await idsTagged('older')).includes(id));
		});

		itOnRocksDB('a late patch keeps newer fields beyond the audit walk depth cap', async () => {
			const id = `capped-${nextId++}`;
			const timestamp = (nextTimestamp += 100_000);
			const newerBytes = randomBytes(25000);
			const newerBlob = await createBlob(newerBytes);
			await Rows.put(id, { tag: 'base', count: 10 }, { timestamp });
			await Rows.patch(id, { tag: 'newer', data: newerBlob }, { timestamp: timestamp + 10 });
			for (let i = 1; i <= 1010; i++) await Rows.patch(id, { seq: i }, { timestamp: timestamp + 10 + i });
			await Rows.patch(
				id,
				{
					tag: 'stale',
					data: await createBlob(randomBytes(25000)),
					extra: 'added',
					count: { __op__: 'add', value: 1 },
				},
				{ timestamp: timestamp + 5 }
			);
			const record = await assertNewerFieldsKept(id, { newerBytes, newerBlob });
			assert.strictEqual(record.extra, 'added');
			assert.strictEqual(record.count, 11);
			assert.strictEqual(record.seq, 1010);
			assert.strictEqual(Rows.primaryStore.getEntry(id).version, timestamp + 1020);
		});

		itOnLmdb('a late patch keeps newer fields behind a missing audit entry', async () => {
			const id = `missing-${nextId++}`;
			const timestamp = (nextTimestamp += 10_000);
			await Rows.put(id, { tag: 'base' }, { timestamp });
			await Rows.patch(id, { tag: 'newer' }, { timestamp: timestamp + 10 });
			const middle = [...Rows.auditStore.getRange({ start: 0, end: Infinity })].find(
				(entry) => entry.recordId === id && entry.version === timestamp + 10
			);
			assert.ok(middle);
			await Rows.patch(id, { latest: 'newest' }, { timestamp: timestamp + 20 });
			await Rows.auditStore.remove(middle.key);
			await Rows.patch(id, { tag: 'stale', extra: 'added' }, { timestamp: timestamp + 5 });
			const record = await Rows.get(id);
			assert.strictEqual(record.tag, 'newer', 'the late patch overwrote a newer scalar');
			assert.strictEqual(record.latest, 'newest');
			assert.strictEqual(record.extra, 'added');
			assert.ok(!(await idsTagged('stale')).includes(id), 'the late patch was indexed');
		});

		itOnLmdb('a re-delivered late patch that changes nothing is logged once', async () => {
			const id = `missing-${nextId++}`;
			const timestamp = (nextTimestamp += 10_000);
			await Rows.put(id, { tag: 'base' }, { timestamp });
			await Rows.patch(id, { tag: 'newer' }, { timestamp: timestamp + 10 });
			const middle = [...Rows.auditStore.getRange({ start: 0, end: Infinity })].find(
				(entry) => entry.recordId === id && entry.version === timestamp + 10
			);
			await Rows.patch(id, { latest: 'newest' }, { timestamp: timestamp + 20 });
			await Rows.auditStore.remove(middle.key);
			for (let i = 0; i < 3; i++) await Rows.patch(id, { tag: 'stale' }, { timestamp: timestamp + 5 });
			assert.strictEqual((await Rows.get(id)).tag, 'newer');
			const logged = [...Rows.auditStore.getRange({ start: 0, end: Infinity })].filter(
				(entry) => entry.recordId === id && entry.version === timestamp + 5
			);
			assert.strictEqual(logged.length, 1);
		});

		it('a late patch with complete history still sets a field no newer write set', async () => {
			const id = `complete-${nextId++}`;
			const timestamp = (nextTimestamp += 10_000);
			await Rows.put(id, { tag: 'base', extra: 'base' }, { timestamp });
			await Rows.patch(id, { extra: 'newer' }, { timestamp: timestamp + 20 });
			await Rows.patch(id, { tag: 'middle', extra: 'stale' }, { timestamp: timestamp + 10 });
			const record = await Rows.get(id);
			assert.strictEqual(record.tag, 'middle');
			assert.strictEqual(record.extra, 'newer');
			assert.ok(!(await idsTagged('base')).includes(id));
			assert.ok((await idsTagged('middle')).includes(id));
		});
	});
}
