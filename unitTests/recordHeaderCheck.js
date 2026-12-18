'use strict';

/**
 * A database stamped with RECORD_HEADERS_KEY promises that every primary value begins with the record
 * header: a RocksDB compaction decides what it may remove from those bytes. This is the check behind
 * the promise. perFileDatabaseTeardown.js runs it on every database a test file created, so any write
 * path a unit test exercises fails its file if it stores a primary value without the header.
 */
const HEADER_TAG = 0x0e;
const VERSION_LEADING_BYTE = 0x42;

// by database path and store name, not by store object: a fixture may close the database after its write
const exempt = new Set();
const exemptionKey = (store) => `${store.rootStore?.path}\0${store.name}`;

/**
 * For a fixture that stores primary values itself, past the table's writers (`primaryStore.put`, or a
 * raw open of the column family): the check then leaves this table alone, until the file's teardown.
 */
function expectHeaderlessValues(table) {
	exempt.add(exemptionKey(table.primaryStore));
}

function clearHeaderlessExpectations() {
	exempt.clear();
}

function hasRecordHeader(value) {
	return value.length >= 13 && value[0] === VERSION_LEADING_BYTE && value[8] === HEADER_TAG;
}

/** The keys of the primary values in `tables` that lack the header, as `table: key`; empty unless the database is stamped. */
function headerlessPrimaryValues(databasesModule, tables) {
	const { RECORD_HEADERS_KEY } = databasesModule;
	const found = [];
	for (const [tableName, table] of Object.entries(tables ?? {})) {
		const store = table?.primaryStore;
		const rootStore = store?.rootStore;
		if (typeof store?.getBinarySync !== 'function' || !rootStore || rootStore.status === 'closed') continue;
		if (exempt.has(exemptionKey(store))) continue;
		if (rootStore.dbisDb?.getSync(RECORD_HEADERS_KEY) !== true) continue;
		for (const key of store.getKeys()) {
			// Harper's own rows in a table's store, which a compaction never removes
			if (typeof key === 'symbol' || (Array.isArray(key) && typeof key[0] === 'symbol')) continue;
			const value = store.getBinarySync(key);
			if (value && !hasRecordHeader(value)) found.push(`${tableName}: ${JSON.stringify(key)}`);
		}
	}
	return found;
}

module.exports = { headerlessPrimaryValues, expectHeaderlessValues, clearHeaderlessExpectations };
