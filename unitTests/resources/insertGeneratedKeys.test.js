require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { loadGQLSchema } = require('#src/resources/graphql');
const insert = require('#src/dataLayer/insert');
const { evaluateSQL } = require('#src/sqlTranslator/index');
const { runWithOperationAuthorizationBypass } = require('#src/server/serverHelpers/operationAuthorizationState');

describe('insert and upsert answer with the keys Harper generates', () => {
	const DATABASE = 'data';

	before(async () => {
		setupTestDBPath();
		await loadGQLSchema(`
		type GeneratedUuidKey @table {
			id: ID @primaryKey
			name: String
		}
		type GeneratedNumericKey @table {
			id: Long @primaryKey
			name: String
		}
		type GeneratedKeyRecordResource @table {
			id: ID @primaryKey
			name: String
		}`);
		// The resource shape whose `create` resolves to the record rather than to a resource instance.
		tables.GeneratedKeyRecordResource.loadAsInstance = false;
	});

	async function assertKeysReadBack(Table, keys, names) {
		assert.strictEqual(keys.length, names.length, `expected ${names.length} keys, got ${JSON.stringify(keys)}`);
		for (let i = 0; i < keys.length; i++) {
			assert(keys[i] != null, `key ${i} of ${JSON.stringify(keys)} is ${keys[i]}`);
		}
		assert.strictEqual(new Set(keys).size, keys.length, `keys repeat: ${JSON.stringify(keys)}`);
		for (let i = 0; i < keys.length; i++) {
			const record = await Table.get(keys[i]);
			assert.strictEqual(record?.name, names[i], `key ${keys[i]} does not read back record ${i}`);
		}
	}

	for (const tableName of ['GeneratedUuidKey', 'GeneratedNumericKey', 'GeneratedKeyRecordResource']) {
		describe(tableName, () => {
			it('insert reports each generated key', async () => {
				const result = await insert.insert({
					operation: 'insert',
					database: DATABASE,
					table: tableName,
					records: [{ name: `${tableName} insert a` }, { name: `${tableName} insert b` }],
				});
				assert.deepStrictEqual(result.skipped_hashes, []);
				await assertKeysReadBack(tables[tableName], result.inserted_hashes, [
					`${tableName} insert a`,
					`${tableName} insert b`,
				]);
			});

			it('upsert reports each generated key', async () => {
				const result = await insert.upsert({
					operation: 'upsert',
					database: DATABASE,
					table: tableName,
					records: [{ name: `${tableName} upsert` }],
				});
				await assertKeysReadBack(tables[tableName], result.upserted_hashes, [`${tableName} upsert`]);
			});
		});
	}

	it('insert keeps a supplied key, skips an existing one, and reports a generated one in record order', async () => {
		const Table = tables.GeneratedUuidKey;
		const first = await insert.insert({
			operation: 'insert',
			database: DATABASE,
			table: 'GeneratedUuidKey',
			records: [{ id: 'supplied-key', name: 'supplied' }, { name: 'generated 1' }],
		});
		assert.strictEqual(first.inserted_hashes[0], 'supplied-key');
		await assertKeysReadBack(Table, first.inserted_hashes, ['supplied', 'generated 1']);

		const second = await insert.insert({
			operation: 'insert',
			database: DATABASE,
			table: 'GeneratedUuidKey',
			records: [{ name: 'generated 2' }, { id: 'supplied-key', name: 'replacement' }],
		});
		assert.deepStrictEqual(second.skipped_hashes, ['supplied-key']);
		await assertKeysReadBack(Table, second.inserted_hashes, ['generated 2']);
		assert.strictEqual((await Table.get('supplied-key')).name, 'supplied', 'a skipped record was overwritten');
	});

	describe('SQL INSERT without the primary key', () => {
		let originalEngine;
		before(() => {
			originalEngine = process.env.HARPER_SQL_ENGINE;
		});
		after(() => {
			if (originalEngine === undefined) delete process.env.HARPER_SQL_ENGINE;
			else process.env.HARPER_SQL_ENGINE = originalEngine;
		});

		function sql(engine, statement) {
			process.env.HARPER_SQL_ENGINE = engine;
			return runWithOperationAuthorizationBypass(
				true,
				() =>
					new Promise((resolve, reject) =>
						evaluateSQL({ sql: statement, hdb_user: { username: 'test' } }, (error, result) =>
							error ? reject(error) : resolve(result)
						)
					)
			);
		}

		for (const engine of ['legacy', 'new']) {
			it(`reports the generated key (${engine} engine)`, async () => {
				const result = await sql(engine, `INSERT INTO data.GeneratedUuidKey (name) VALUES ('sql ${engine}')`);
				await assertKeysReadBack(tables.GeneratedUuidKey, result.inserted_hashes, [`sql ${engine}`]);
			});
		}
	});
});
