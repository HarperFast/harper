require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { loadGQLSchema } = require('#src/resources/graphql');
const { databases, table } = require('#src/resources/databases');
const insert = require('#src/dataLayer/insert');
const { evaluateSQL } = require('#src/sqlTranslator/index');
const { runWithOperationAuthorizationBypass } = require('#src/server/serverHelpers/operationAuthorizationState');

describe('insert and upsert answer with the keys Harper generates', () => {
	const DATABASE = 'insertGeneratedKeys';

	before(async () => {
		setupTestDBPath();
		await loadGQLSchema(`
		type GeneratedUuidKey @table(database: "${DATABASE}") {
			id: ID @primaryKey
			name: String
		}
		type GeneratedNumericKey @table(database: "${DATABASE}") {
			id: Long @primaryKey
			name: String
		}
		type GeneratedKeyRecordResource @table(database: "${DATABASE}") {
			id: ID @primaryKey
			name: String
		}`);
		// The resource shape whose `create` resolves to the record rather than to a resource instance.
		databases[DATABASE].GeneratedKeyRecordResource.loadAsInstance = false;
		table({
			table: 'GeneratedKeyNoPrimaryKey',
			database: DATABASE,
			schemaDefined: true,
			attributes: [{ name: 'name', type: 'String' }],
		});
	});

	function write(operation, tableName, records) {
		return insert[operation]({ operation, database: DATABASE, table: tableName, records });
	}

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

	const tableNames = [
		'GeneratedUuidKey',
		'GeneratedNumericKey',
		'GeneratedKeyRecordResource',
		'GeneratedKeyNoPrimaryKey',
	];
	for (const tableName of tableNames) {
		describe(tableName, () => {
			for (const [operation, answer] of [
				['insert', 'inserted_hashes'],
				['upsert', 'upserted_hashes'],
				['put', 'put_hashes'],
			]) {
				it(`${operation} reports each generated key`, async () => {
					const names = [`${tableName} ${operation} a`, `${tableName} ${operation} b`];
					const result = await write(
						operation,
						tableName,
						names.map((name) => ({ name }))
					);
					await assertKeysReadBack(databases[DATABASE][tableName], result[answer], names);
				});
			}
		});
	}

	it('stores no stray attribute on a table without a primary key', async () => {
		const Table = databases[DATABASE].GeneratedKeyNoPrimaryKey;
		const result = await write('insert', 'GeneratedKeyNoPrimaryKey', [{ name: 'no stray attribute' }]);
		const stored = await Table.get(result.inserted_hashes[0]);
		assert.deepStrictEqual(Object.keys(stored.toJSON?.() ?? stored), ['name']);
	});

	it('writes one record per entry when the same keyless object is sent twice', async () => {
		const record = { name: 'sent twice' };
		const result = await write('insert', 'GeneratedUuidKey', [record, record]);
		assert.deepStrictEqual(result.skipped_hashes, []);
		await assertKeysReadBack(databases[DATABASE].GeneratedUuidKey, result.inserted_hashes, [
			'sent twice',
			'sent twice',
		]);
	});

	it('inserts a frozen keyless record', async () => {
		const result = await write('insert', 'GeneratedUuidKey', [Object.freeze({ name: 'frozen' })]);
		await assertKeysReadBack(databases[DATABASE].GeneratedUuidKey, result.inserted_hashes, ['frozen']);
	});

	it('insert keeps a supplied key, skips an existing one, and reports a generated one in record order', async () => {
		const Table = databases[DATABASE].GeneratedUuidKey;
		const first = await write('insert', 'GeneratedUuidKey', [
			{ id: 'supplied-key', name: 'supplied' },
			{ name: 'generated 1' },
		]);
		assert.strictEqual(first.inserted_hashes[0], 'supplied-key');
		await assertKeysReadBack(Table, first.inserted_hashes, ['supplied', 'generated 1']);

		const second = await write('insert', 'GeneratedUuidKey', [
			{ name: 'generated 2' },
			{ id: 'supplied-key', name: 'replacement' },
		]);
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
				const result = await sql(engine, `INSERT INTO ${DATABASE}.GeneratedUuidKey (name) VALUES ('sql ${engine}')`);
				await assertKeysReadBack(databases[DATABASE].GeneratedUuidKey, result.inserted_hashes, [`sql ${engine}`]);
			});
		}
	});
});
