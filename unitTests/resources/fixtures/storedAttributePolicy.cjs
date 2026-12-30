// Seeds, then reopens, a database whose catalog holds an attribute-derived sharding policy and whose rows carry stored
// slot headers. No release can declare one, so the seed writes both below the declaration path.
const assert = require('node:assert');
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const [mode, root] = process.argv.slice(2);
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS, HDB_SETTINGS_NAMES } = require('#src/utility/hdbTerms');
mkdirSync(join(root, 'database'), { recursive: true });
env.setProperty(HDB_SETTINGS_NAMES.HDB_ROOT_KEY, root);
env.setProperty(CONFIG_PARAMS.STORAGE_PATH, join(root, 'database'));
env.setProperty(CONFIG_PARAMS.LOGGING_AUDITLOG, true);
env.setProperty(CONFIG_PARAMS.NODE_HOSTNAME, 'stored-policy');
env.setProperty('replication_shards', [0]);
env.setProperty('replication_shard', 0);
env.setProperty('replication_experimentalAttributeSlots', mode === 'switched');
const { server } = require('#src/server/Server');
require('#src/server/threads/manageThreads').setMainIsWorker(true);
const { getDatabases, table, flushDatabases, databaseResidencyBlockReason } = require('#src/resources/databases');
const { initializeResidencySlots } = require('#src/resources/residencyMaps');
const { recordUpdater } = require('#src/resources/RecordEncoder');
const { reserveLocalKey } = require('#src/resources/originClosedFloor');

const policy = { slots: 2, by: 'region', slotFrom: 'region', byAttribute: true };
const refusal =
	'Attribute-derived sharding is not supported yet for attribute_policy.Records; see https://github.com/HarperFast/harper-pro/issues/1178';
const attributes = [{ name: 'id', isPrimaryKey: true }, { name: 'region', indexed: true }, { name: 'body' }];
(async () => {
	getDatabases();
	server.shards = new Map([[0, [{ name: server.hostname }]]]);
	if (mode === 'seed') {
		for (const database of ['attribute_policy', 'healthy']) {
			const Plain = table({ database, table: 'Plain', attributes, audit: true });
			await Plain.put('kept', { id: 'kept', body: 'plain' });
		}
		const Records = table({ database: 'attribute_policy', table: 'Records', attributes, audit: true });
		await initializeResidencySlots({
			database: 'attribute_policy',
			slots: 2,
			ranges: [{ start: 0, end: 2, shard: 0 }],
		});
		const update = recordUpdater(Records.primaryStore, Records.tableId, Records.auditStore);
		await Records.primaryStore.rootStore.transaction((native) => {
			reserveLocalKey(Records.primaryStore.rootStore, native);
			for (const slot of [0, 1]) {
				const id = `slot-${slot}`;
				const options = { residencySlot: slot, transaction: native };
				update(id, { id, region: slot, body: 'stored' }, undefined, native.getTimestamp(), 0, true, options, 'put');
			}
		});
		const key = ['Records/', 'Records/id'].find((name) => Records.dbisDB.getSync(name)?.isPrimaryKey);
		Records.dbisDB.putSync(key, { ...Records.dbisDB.getSync(key), residency: policy });
	} else {
		const { attribute_policy: held, healthy } = getDatabases();
		assert.equal(databaseResidencyBlockReason('attribute_policy'), refusal);
		assert.equal(databaseResidencyBlockReason('healthy'), undefined);
		assert.deepEqual(held.Records.residency, policy);
		await healthy.Plain.put('available', { id: 'available', body: 'healthy' });
		for (const Table of [held.Plain, held.Records]) {
			await assert.rejects(async () => Table.put('refused', { id: 'refused', region: 0 }), /1178/);
			assert.equal(Table.primaryStore.getSync('refused'), undefined);
		}
		for (const slot of [0, 1]) {
			const entry = held.Records.primaryStore.getEntry(`slot-${slot}`);
			assert.equal(entry.residencySlot, slot);
			assert.equal(entry.value.body, 'stored');
			await assert.rejects(async () => held.Records.get(`slot-${slot}`), /1178/);
		}
		assert.deepEqual(
			[...held.Records.auditStore.getRange({ start: 1, log: 0 })]
				.filter((entry) => entry.tableId === held.Records.tableId)
				.map((entry) => entry.residencySlot),
			[0, 1]
		);
	}
	await flushDatabases();
	process.exit(0);
})().catch((error) => {
	console.error(error);
	process.exit(1);
});
