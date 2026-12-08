const { setupTestDBPath } = require('../testUtils');
const { loadGQLSchema } = require('#src/resources/graphql');
const harperBridge = require('#src/dataLayer/harperBridge/harperBridge').default;
const { transaction } = require('#src/resources/transaction');
const { deleteRecord } = require('#src/dataLayer/delete');
const { ClientError } = require('#src/utility/errors/hdbError');
const { inspect } = require('node:util');
const assert = require('node:assert');

// The Operations API `delete` is guarded up front by deleteValidator, but the SQL `DELETE` path
// (sqlTranslator/deleteTranslator.ts) and other internal callers reach ResourceBridge.deleteRecords
// directly with only `records`/`ids`/`hash_values` set -- never touching the validator. A null
// primary key there would be coerced into a whole-collection target and silently delete every row,
// so the bridge guards each id itself. These exercise that guard directly (studio#1199).
describe('ResourceBridge.deleteRecords rejects a null primary key', () => {
	before(async () => {
		setupTestDBPath();
		await loadGQLSchema(`
		type NullPkDelete @table {
			id: Int @primaryKey
			name: String
		}`);
		await transaction((context) =>
			Promise.all([
				tables.NullPkDelete.put({ id: 1, name: 'a' }, context),
				tables.NullPkDelete.put({ id: 2, name: 'b' }, context),
			])
		);
	});

	function recordCount() {
		let count = 0;
		for (const _entry of tables.NullPkDelete.primaryStore.getRange({ start: true })) count++;
		return count;
	}

	const cases = [
		['hash_values', { schema: 'data', table: 'NullPkDelete', hash_values: [null] }],
		['ids', { schema: 'data', table: 'NullPkDelete', ids: [null] }],
		// The SQL DELETE shape: records whose primary-key attribute is unset map to a null id.
		['records missing the primary key', { schema: 'data', table: 'NullPkDelete', records: [{ name: 'c' }] }],
	];

	for (const [label, deleteObj] of cases) {
		it(`throws for ${label} and deletes nothing`, async () => {
			await assert.rejects(() => harperBridge.deleteRecords(deleteObj), /Invalid primary key of null/);
			assert.strictEqual(recordCount(), 2, 'no records should have been deleted');
		});
	}

	it('still deletes normally by a real primary key (the guard does not block valid ids)', async () => {
		const result = await harperBridge.deleteRecords({ schema: 'data', table: 'NullPkDelete', hash_values: [2] });
		assert.deepStrictEqual(result.deleted_hashes, [2]);
		assert.deepStrictEqual(result.skipped_hashes, []);
	});

	after(async () => {
		await tables.NullPkDelete?.indexingOperation;
	});
});

describe('ResourceBridge.deleteRecords accepts only primary key values as ids', () => {
	const SEED = ['k1', 'k2', 5, [1, 2], ['tenantA', 1], ['tenantA', null], 12345678901234567890n];
	const target = { schema: 'data', table: 'IdShapeDelete' };
	let Table;

	before(async () => {
		setupTestDBPath();
		await loadGQLSchema(`
		type IdShapeDelete @table {
			id: Any @primaryKey
			name: String @indexed
		}`);
		Table = tables.IdShapeDelete;
	});

	beforeEach(async () => {
		await transaction((context) => Table.delete({}, context));
		await transaction(async (context) => {
			for (const id of SEED) await Table.put({ id, name: 'a' }, context);
		});
		assert.strictEqual((await liveIds()).length, SEED.length);
	});

	async function liveIds() {
		const ids = [];
		for await (const record of Table.search({})) ids.push(record.id);
		return ids;
	}

	async function assertOnlyDeleted(deletedIds) {
		const expected = SEED.filter((id) => !deletedIds.some((deleted) => inspect(deleted) === inspect(id)));
		assert.deepStrictEqual((await liveIds()).map(inspect).sort(), expected.map(inspect).sort());
	}

	const notKeyValues = [
		['an empty object', {}],
		['a conditions object', { conditions: [{ attribute: 'name', value: 'a' }] }],
		['a limit object', { limit: 1 }],
		['an object carrying an id', { id: 'k1' }],
		['an empty array', []],
		['an array of one null', [null]],
		['a nested null array', [[null]]],
		['an array with an object part', ['k1', {}]],
		['a Buffer, which names the composite key of its bytes', Buffer.from([1, 2])],
		['a Date', new Date(5)],
		['a boolean', true],
		['NaN', NaN],
	];
	for (const field of ['hash_values', 'ids']) {
		for (const [label, id] of notKeyValues) {
			it(`rejects ${label} in ${field}, after a valid id, and deletes nothing`, async () => {
				await assert.rejects(
					() => harperBridge.deleteRecords({ ...target, [field]: ['k2', id] }),
					(error) => {
						assert.ok(error instanceof ClientError, `expected a ClientError, got ${error}`);
						assert.strictEqual(error.statusCode, 400);
						assert.strictEqual(error.message, 'Invalid primary key at index 1');
						return true;
					}
				);
				await assertOnlyDeleted([]);
			});
		}
	}

	it('rejects ids in an iterable that is not an array', async () => {
		await assert.rejects(
			() => harperBridge.deleteRecords({ ...target, ids: new Set(['k2', {}]) }),
			/Invalid primary key at index 1/
		);
		for (const ids of [{ length: 1, 0: 'k2' }, 'k2']) {
			await assert.rejects(
				() => harperBridge.deleteRecords({ ...target, ids }),
				(error) => error instanceof ClientError && error.statusCode === 400
			);
		}
		await assertOnlyDeleted([]);
	});

	it('a composite key too large to encode is a 400, and the valid id before it is not deleted', async () => {
		await assert.rejects(
			() => harperBridge.deleteRecords({ ...target, ids: ['k2', ['a', 'x'.repeat(100000)]] }),
			(error) => error instanceof ClientError && error.statusCode === 400
		);
		await assertOnlyDeleted([]);
	});

	it('deletes exactly the records named by scalar and composite keys', async () => {
		const ids = ['k1', 5, ['tenantA', null], 12345678901234567890n];
		const result = await harperBridge.deleteRecords({ ...target, hash_values: ids });
		assert.deepStrictEqual(result.deleted_hashes, ids);
		assert.deepStrictEqual(result.skipped_hashes, []);
		await assertOnlyDeleted(ids);
	});

	it('a caller-supplied one-element array addresses its element', async () => {
		await harperBridge.deleteRecords({ ...target, ids: [['k2']] });
		await assertOnlyDeleted(['k2']);
	});

	// `[5]` and `5` are different stored keys (`['k1']` and `'k1'` encode to the same one).
	describe('stored keys', () => {
		beforeEach(() => transaction((context) => Table.put({ id: [5], name: 'a' }, context)));
		afterEach(() => transaction((context) => Table.delete({ id: [5] }, context)));

		it('`records` hold stored keys: a one-element array key is deleted as itself, not as its element', async () => {
			const result = await harperBridge.deleteRecords({ ...target, records: [{ id: [5] }] });
			assert.deepStrictEqual(result.deleted_hashes, [[5]]);
			assert.ok((await Table.get({ id: [5] })) == null);
			await assertOnlyDeleted([]);
		});

		it('ids flagged as stored keys are deleted as themselves', async () => {
			await harperBridge.deleteRecords({ ...target, ids: [[5], [1, 2]] }, true);
			assert.ok((await Table.get({ id: [5] })) == null);
			await assertOnlyDeleted([[1, 2]]);
		});

		it('a caller-supplied one-element array names that key, not its element', async () => {
			await harperBridge.deleteRecords({ ...target, ids: [[5]] });
			assert.ok((await Table.get({ id: [5] })) == null);
			await assertOnlyDeleted([]);
		});

		it('`records` hold stored keys: a key with a binary part is deleted', async () => {
			const id = ['t', Buffer.from([1])];
			await transaction((context) => Table.put({ id, name: 'a' }, context));
			await harperBridge.deleteRecords({ ...target, records: [{ id }] });
			assert.ok((await Table.get({ id })) == null);
			assert.strictEqual((await liveIds()).length, SEED.length + 1);
		});
	});

	it('the `delete` operation rejects a query-shaped id with a 400 and deletes nothing', async () => {
		for (const field of ['hash_values', 'ids']) {
			await assert.rejects(
				() => deleteRecord({ operation: 'delete', ...target, [field]: ['k2', {}] }),
				(error) => {
					assert.strictEqual(error.statusCode, 400);
					assert.strictEqual(
						error.message,
						`'${field}[1]' must be a primary key value: a string, a number, or an array of key parts`
					);
					return true;
				}
			);
		}
		await assertOnlyDeleted([]);
		const result = await deleteRecord({ operation: 'delete', ...target, ids: ['k2'] });
		assert.strictEqual(result.message, '1 of 1 record successfully deleted');
		await assertOnlyDeleted(['k2']);
	});

	it('Table.delete(query) from JavaScript still deletes by query', async () => {
		await transaction((context) => Table.delete({}, context));
		assert.deepStrictEqual(await liveIds(), []);
		await transaction(async (context) => {
			await Table.put({ id: 'k1', name: 'a' }, context);
			await Table.put({ id: 'other', name: 'b' }, context);
		});
		await transaction((context) => Table.delete({ conditions: [{ attribute: 'name', value: 'a' }] }, context));
		assert.deepStrictEqual(await liveIds(), ['other']);
	});

	describe('an array argument to Table.delete and Table.get', () => {
		it('a one-part string array addresses the string key', async () => {
			assert.strictEqual((await Table.get(['k1'])).id, 'k1');
			await transaction((context) => Table.delete(['k1'], context));
			await assertOnlyDeleted(['k1']);
		});

		it('a one-part number array addresses that array key, not the number', async () => {
			await transaction((context) => Table.put({ id: [5], name: 'a' }, context));
			assert.deepStrictEqual((await Table.get([5])).id, [5]);
			await transaction((context) => Table.delete([5], context));
			assert.ok((await Table.get({ id: [5] })) == null);
			await assertOnlyDeleted([]);
		});

		it('an array of one null does not throw a TypeError and deletes nothing', async () => {
			await transaction((context) => Table.delete([null], context));
			await assertOnlyDeleted([]);
		});

		it('an id part followed by a query part does not delete the id', async () => {
			await assert.rejects(
				transaction((context) => Table.delete(['k1', {}], context)),
				(error) => error instanceof ClientError && error.statusCode === 400
			);
			await assertOnlyDeleted([]);
		});
	});

	after(async () => {
		await Table?.indexingOperation;
	});
});
