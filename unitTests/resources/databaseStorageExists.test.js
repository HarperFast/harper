'use strict';

require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { table, resolveDatabasePath, databaseStorageExists } = require('#src/resources/databases');

describe('databaseStorageExists', () => {
	before(() => {
		setupTestDBPath();
	});

	it('reports storage on disk whether or not this thread loaded it, and nothing for an absent database', async () => {
		const unloaded = 'storageOnDiskDir';
		const lmdbUnloaded = 'storageOnDiskFile';
		const directory = resolveDatabasePath(unloaded);
		const file = resolveDatabasePath(lmdbUnloaded) + '.mdb';
		mkdirSync(directory, { recursive: true });
		writeFileSync(file, '');
		try {
			assert.strictEqual(databaseStorageExists(unloaded), true);
			assert.strictEqual(databaseStorageExists(lmdbUnloaded), true);
			assert.strictEqual(databaseStorageExists('neverCreatedAnywhere'), false);
			await table({
				database: 'storageLoaded',
				table: 'Item',
				attributes: [{ name: 'id', isPrimaryKey: true }],
			});
			assert.strictEqual(databaseStorageExists('storageLoaded'), true);
		} finally {
			rmSync(directory, { recursive: true, force: true });
			rmSync(file, { force: true });
		}
	});
});
