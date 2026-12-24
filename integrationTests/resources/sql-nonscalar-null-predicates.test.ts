import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';

const FIXTURE_PATH = resolve(import.meta.dirname, 'sql-nonscalar-null-predicates');

const ANY_VALUES: Record<string, unknown> = {
	'scalar': 'hello',
	'number': 42,
	'object': { tier: 'gold' },
	'empty-object': {},
	'empty-array': [],
	'object-array': [{ a: 1 }],
	'null-array': [null],
	'mixed-array': [null, 'x'],
	'hello-array': ['hello'],
	'is-null': null,
	'is-omitted': undefined,
};
const ANY_NULL = ['is-null', 'is-omitted'];
const ANY_NOT_NULL = Object.keys(ANY_VALUES)
	.filter((id) => !ANY_NULL.includes(id))
	.sort();
const ANY_REST_NOT_NULL = ANY_NOT_NULL.filter((id) => id !== 'empty-array' && id !== 'null-array');
const ANY_NOT_HELLO = ANY_NOT_NULL.filter((id) => id !== 'scalar' && id !== 'hello-array');

const TAG_VALUES: Record<string, unknown> = {
	'two': ['sale', 'new'],
	'one': ['sale'],
	'empty': [],
	'null-element': [null],
	'is-null': null,
	'is-omitted': undefined,
};
const TAG_NOT_NULL = ['empty', 'null-element', 'one', 'two'];

suite('SQL null and negation predicates on indexed columns holding arrays and objects', (ctx: ContextWithHarper) => {
	const originRecords = new Map<string, Record<string, unknown>>();
	let origin: http.Server;
	let rest: (path: string, init?: RequestInit) => Promise<Response>;
	let operation: (body: Record<string, unknown>) => Promise<any>;

	before(async () => {
		origin = http.createServer((req, res) => {
			const id = decodeURIComponent(/^\/item\/(.+)$/.exec(req.url ?? '')?.[1] ?? '');
			const record = originRecords.get(id);
			if (!record) {
				res.writeHead(404).end();
				return;
			}
			res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(record));
		});
		await new Promise<void>((listening) => origin.listen(0, '127.0.0.1', listening));
		await setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: { threads: { count: 1 } },
			env: {
				SCALAR_CACHE_ORIGIN_PORT: String((origin.address() as AddressInfo).port),
				HARPER_SQL_ENGINE: 'auto',
			},
		});
		const { admin, httpURL, operationsAPIURL } = ctx.harper;
		const headers = {
			'authorization': 'Basic ' + Buffer.from(`${admin.username}:${admin.password}`).toString('base64'),
			'content-type': 'application/json',
		};
		rest = (path, init = {}) => fetch(`${httpURL}${path}`, { ...init, headers });
		operation = async (body) => {
			const response = await fetch(operationsAPIURL, { method: 'POST', headers, body: JSON.stringify(body) });
			const text = await response.text();
			strictEqual(response.status, 200, `${JSON.stringify(body)}: ${text}`);
			return JSON.parse(text);
		};
		await operation({ operation: 'create_table', database: 'data', table: 'DynIndexed', primary_key: 'id' });
		for (const attribute of ['grp', 'payload'])
			await operation({
				operation: 'create_attribute',
				database: 'data',
				table: 'DynIndexed',
				attribute,
				indexed: true,
			});
	});

	after(async () => {
		try {
			await teardownHarper(ctx);
		} finally {
			if (origin) await new Promise((closed) => origin.close(closed));
		}
	});

	async function seed() {
		for (const [id, attrValue] of Object.entries(ANY_VALUES)) {
			const response = await rest(`/EntityAttribute/${id}`, {
				method: 'PUT',
				body: JSON.stringify({ id, entityId: 'e1', attrValue, label: 'kept' }),
			});
			ok(response.status < 300, `seeding ${id}: ${response.status} ${await response.text()}`);
		}
		for (const [id, tags] of Object.entries(TAG_VALUES)) {
			const response = await rest(`/TaggedProduct/${id}`, {
				method: 'PUT',
				body: JSON.stringify({ id, category: 'books', tags, label: 'kept' }),
			});
			ok(response.status < 300, `seeding ${id}: ${response.status} ${await response.text()}`);
		}
		await operation({
			operation: 'upsert',
			database: 'data',
			table: 'DynIndexed',
			records: Object.entries(ANY_VALUES).map(([id, payload]) => ({ id, grp: 'g1', payload, label: 'kept' })),
		});
	}

	async function selected(statement: string) {
		const rows = (await operation({ operation: 'sql', sql: statement })) as { id: string }[];
		return rows.map((row) => row.id).sort();
	}

	async function queried(path: string) {
		const response = await rest(path);
		const text = await response.text();
		strictEqual(response.status, 200, `${path}: ${text}`);
		return (JSON.parse(text) as { id: string }[]).map((row) => row.id).sort();
	}

	async function labels(table: string, ids: string[]) {
		const rows = (await operation({
			operation: 'search_by_id',
			database: 'data',
			table,
			ids,
			get_attributes: ['id', 'label'],
		})) as { id: string; label: string }[];
		return Object.fromEntries(rows.map((row) => [row.id, row.label]));
	}

	const kept = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, 'kept']));

	const TABLES = [
		{ name: 'EntityAttribute', column: 'attrValue', driver: `entityId = 'e1'` },
		{ name: 'DynIndexed', column: 'payload', driver: `grp = 'g1'` },
	];

	for (const { name, column, driver } of TABLES) {
		test(`${name}.${column}: SELECT separates null from empty and object values`, async () => {
			await seed();
			deepStrictEqual(await selected(`SELECT id FROM data.${name} WHERE ${driver} AND ${column} IS NULL`), ANY_NULL);
			deepStrictEqual(
				await selected(`SELECT id FROM data.${name} WHERE ${driver} AND ${column} IS NOT NULL`),
				ANY_NOT_NULL
			);
			deepStrictEqual(await selected(`SELECT id FROM data.${name} WHERE ${column} IS NOT NULL`), ANY_NOT_NULL);
			deepStrictEqual(
				await selected(`SELECT id FROM data.${name} WHERE ${driver} AND ${column} != 'hello'`),
				ANY_NOT_HELLO
			);
			deepStrictEqual(
				await selected(`SELECT id FROM data.${name} WHERE ${driver} AND ${column} NOT IN ('hello', 'foo')`),
				ANY_NOT_HELLO
			);
		});

		test(`${name}.${column}: UPDATE ... IS NULL writes only null rows`, async () => {
			await seed();
			const result = await operation({
				operation: 'sql',
				sql: `UPDATE data.${name} SET label = 'hit' WHERE ${driver} AND ${column} IS NULL`,
			});
			deepStrictEqual([...result.update_hashes].sort(), ANY_NULL);
			deepStrictEqual(await labels(name, ANY_NOT_NULL), kept(ANY_NOT_NULL));
		});

		test(`${name}.${column}: DELETE ... IS NULL deletes only null rows`, async () => {
			await seed();
			const result = await operation({
				operation: 'sql',
				sql: `DELETE FROM data.${name} WHERE ${driver} AND ${column} IS NULL`,
			});
			deepStrictEqual([...result.deleted_hashes].sort(), ANY_NULL);
			deepStrictEqual(await labels(name, Object.keys(ANY_VALUES)), kept(ANY_NOT_NULL));
		});

		test(`${name}.${column}: DELETE ... != keeps null rows and the rows holding only that value`, async () => {
			await seed();
			const result = await operation({
				operation: 'sql',
				sql: `DELETE FROM data.${name} WHERE ${driver} AND ${column} != 'hello'`,
			});
			deepStrictEqual([...result.deleted_hashes].sort(), ANY_NOT_HELLO);
			const remaining = [...ANY_NULL, 'hello-array', 'scalar'].sort();
			deepStrictEqual(await labels(name, Object.keys(ANY_VALUES)), kept(remaining));
		});
	}

	test('TaggedProduct.tags: a [String] column separates null from an empty list', async () => {
		await seed();
		const driver = `category = 'books'`;
		deepStrictEqual(
			await selected(`SELECT id FROM data.TaggedProduct WHERE ${driver} AND tags IS NOT NULL`),
			TAG_NOT_NULL
		);
		deepStrictEqual(await selected(`SELECT id FROM data.TaggedProduct WHERE tags IS NOT NULL`), TAG_NOT_NULL);
		deepStrictEqual(await selected(`SELECT id FROM data.TaggedProduct WHERE ${driver} AND tags != 'sale'`), [
			'empty',
			'null-element',
			'two',
		]);
		const updated = await operation({
			operation: 'sql',
			sql: `UPDATE data.TaggedProduct SET label = 'hit' WHERE ${driver} AND tags IS NULL`,
		});
		deepStrictEqual([...updated.update_hashes].sort(), ['is-null', 'is-omitted']);
		const deleted = await operation({
			operation: 'sql',
			sql: `DELETE FROM data.TaggedProduct WHERE ${driver} AND tags IS NULL`,
		});
		deepStrictEqual([...deleted.deleted_hashes].sort(), ['is-null', 'is-omitted']);
		deepStrictEqual(await labels('TaggedProduct', Object.keys(TAG_VALUES)), kept(TAG_NOT_NULL));
		deepStrictEqual(await selected(`SELECT id FROM data.TaggedProduct WHERE category IS NOT NULL`), TAG_NOT_NULL);
	});

	test('CachedScalar.val: sourcedFrom String @indexed cache holding arrays and objects', async () => {
		const cacheValues: Record<string, unknown> = {
			...ANY_VALUES,
			'two-strings': ['hello', 'world'],
		};
		const cacheNotNull = Object.keys(cacheValues)
			.filter((id) => !ANY_NULL.includes(id))
			.sort();
		const cacheNotHello = cacheNotNull.filter((id) => id !== 'scalar' && id !== 'hello-array');

		async function fillCache() {
			for (const [id, val] of Object.entries(cacheValues)) {
				const record: Record<string, unknown> = { id, grp: 'c1', label: 'kept' };
				if (val !== undefined) record.val = val;
				originRecords.set(id, record);
				await rest(`/CachedScalar/${id}`, { method: 'DELETE' });
				const filled = await rest(`/CachedScalar/${id}`);
				strictEqual(filled.status, 200, `filling ${id}: ${await filled.text()}`);
			}
			// a GET answers from the source before its fill commits
			const ids = Object.keys(cacheValues).sort();
			const deadline = Date.now() + 10000;
			let visible: string[];
			do {
				visible = await selected(`SELECT id FROM data.CachedScalar WHERE grp = 'c1'`);
			} while (visible.length < ids.length && Date.now() < deadline && (await delay(20, true)));
			deepStrictEqual(visible, ids);
			const emptyArrRow = await (await rest('/CachedScalar/empty-array')).json();
			deepStrictEqual(emptyArrRow.val, []);
			const twoRow = await (await rest('/CachedScalar/two-strings')).json();
			deepStrictEqual(twoRow.val, ['hello', 'world']);
		}

		await fillCache();
		deepStrictEqual(await selected(`SELECT id FROM data.CachedScalar WHERE grp = 'c1' AND val IS NULL`), ANY_NULL);
		deepStrictEqual(
			await selected(`SELECT id FROM data.CachedScalar WHERE grp = 'c1' AND val IS NOT NULL`),
			cacheNotNull
		);
		deepStrictEqual(await selected(`SELECT id FROM data.CachedScalar WHERE val IS NOT NULL`), cacheNotNull);
		deepStrictEqual(
			await selected(`SELECT id FROM data.CachedScalar WHERE grp = 'c1' AND val != 'hello'`),
			cacheNotHello
		);
		deepStrictEqual(await selected(`SELECT id FROM data.CachedScalar WHERE val != 'hello'`), cacheNotHello);
		deepStrictEqual(
			await selected(`SELECT id FROM data.CachedScalar WHERE grp = 'c1' AND val NOT IN ('hello', 'foo')`),
			cacheNotHello
		);

		const updated = await operation({
			operation: 'sql',
			sql: `UPDATE data.CachedScalar SET label = 'hit' WHERE grp = 'c1' AND val IS NULL`,
		});
		deepStrictEqual([...updated.update_hashes].sort(), ANY_NULL);
		deepStrictEqual(await labels('CachedScalar', cacheNotNull), kept(cacheNotNull));

		const deletedNull = await operation({
			operation: 'sql',
			sql: `DELETE FROM data.CachedScalar WHERE grp = 'c1' AND val IS NULL`,
		});
		deepStrictEqual([...deletedNull.deleted_hashes].sort(), ANY_NULL);
		deepStrictEqual(await labels('CachedScalar', cacheNotNull), kept(cacheNotNull));

		await fillCache();
		const deletedNe = await operation({
			operation: 'sql',
			sql: `DELETE FROM data.CachedScalar WHERE grp = 'c1' AND val != 'hello'`,
		});
		deepStrictEqual([...deletedNe.deleted_hashes].sort(), cacheNotHello);
		const remaining = [...ANY_NULL, 'hello-array', 'scalar'].sort();
		deepStrictEqual(await labels('CachedScalar', remaining), kept(remaining));
	});

	test('REST ne=null returns the same rows leading and filtered', async () => {
		await seed();
		deepStrictEqual(await queried('/EntityAttribute/?attrValue=ne=null'), ANY_REST_NOT_NULL);
		deepStrictEqual(await queried('/EntityAttribute/?entityId=e1&attrValue=ne=null'), ANY_REST_NOT_NULL);
		deepStrictEqual(await queried('/TaggedProduct/?tags=ne=null'), ['one', 'two']);
		deepStrictEqual(await queried('/TaggedProduct/?category=books&tags=ne=null'), ['one', 'two']);
		deepStrictEqual(await queried('/TaggedProduct/?category=ne=null'), Object.keys(TAG_VALUES).sort());
	});
});
