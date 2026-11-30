/**
 * The `delete` operation deletes by primary key. An element of `hash_values`/`ids` that is not a
 * key value used to be read as a query target, so a role holding only table-level delete could
 * empty the table (`[{}]`) or delete by a predicate on attributes it cannot read.
 */
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';

import { startHarper, teardownHarper } from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient, createHeaders } from '../apiTests/utils/client.mjs';

const DB = 'data';
const TABLE = 'IdShapeDelete';
const ROLE = 'delete_only_role';
const DELETER = { username: 'delete_only_user', password: 'delete_only_pw_1!' };
const SEED_IDS = ['k1', 'k2', 'k3', 'k4'];

suite('delete operation accepts only primary key values', (ctx: any) => {
	let client: any;
	let deleterHeaders: Record<string, string>;

	before(async () => {
		await startHarper(ctx, { config: {}, env: {} });
		client = createApiClient(ctx.harper);
		deleterHeaders = createHeaders(DELETER.username, DELETER.password);
		await client.req().send({ operation: 'create_database', database: DB }).expect(200);
		await client.req().send({ operation: 'create_table', database: DB, table: TABLE, primary_key: 'id' }).expect(200);
		await client
			.req()
			.send({
				operation: 'add_role',
				role: ROLE,
				permission: {
					super_user: false,
					[DB]: {
						tables: {
							[TABLE]: { read: false, insert: false, update: false, delete: true, attribute_permissions: [] },
						},
					},
				},
			})
			.expect(200);
		await client
			.req()
			.send({ operation: 'add_user', role: ROLE, username: DELETER.username, password: DELETER.password, active: true })
			.expect(200);
		await client
			.req()
			.send({
				operation: 'insert',
				database: DB,
				table: TABLE,
				records: SEED_IDS.map((id) => ({ id, secret: 'a' })),
			})
			.expect(200);
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	async function liveIds(): Promise<string[]> {
		const response = await client
			.req()
			.send({ operation: 'search_by_value', database: DB, table: TABLE, attribute: 'id', value: '*' })
			.expect(200);
		return response.body.map((record: any) => record.id).sort();
	}

	const notKeyValues: [string, unknown][] = [
		['an empty object', {}],
		['a conditions object', { conditions: [{ attribute: 'secret', value: 'a' }] }],
		['a limit object', { limit: 1 }],
		['an object carrying an id', { id: 'k1' }],
		['an empty array', []],
		['an array of one null', [null]],
		['a nested null array', [[null]]],
		['an array with an object part', ['k1', {}]],
		['null', null],
	];
	for (const field of ['hash_values', 'ids']) {
		for (const [label, value] of notKeyValues) {
			test(`${label} in ${field} is a 400 that names the item, and no record is deleted`, async () => {
				const response = await client
					.reqAs(deleterHeaders)
					.send({ operation: 'delete', database: DB, table: TABLE, [field]: ['k2', value] })
					.expect(400);
				assert.match(response.body.error, new RegExp(`'${field}\\[1\\]' must `), JSON.stringify(response.body));
				assert.deepStrictEqual(await liveIds(), SEED_IDS);
			});
		}
	}

	test('a key value still deletes exactly that record', async () => {
		const response = await client
			.reqAs(deleterHeaders)
			.send({ operation: 'delete', database: DB, table: TABLE, ids: ['k2', ['k3']] })
			.expect(200);
		assert.deepStrictEqual(response.body.deleted_hashes, ['k2', ['k3']]);
		assert.deepStrictEqual(await liveIds(), ['k1', 'k4']);
	});
});
