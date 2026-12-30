/**
 * `create_table` without attributes declares `__createdtime__` and `__updatedtime__` untyped and indexed, as is every
 * column an insert adds.
 */

import { suite, test, before, beforeEach, after } from 'node:test';
import { deepStrictEqual, strictEqual } from 'node:assert';
import { startHarper, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error no type declarations
import { createApiClient } from '../apiTests/utils/client.mjs';

const ENGINE = process.env.HARPER_STORAGE_ENGINE ?? 'rocksdb';
const DAY = 24 * 60 * 60 * 1000;
const dateOnly = (time: number) => new Date(time).toISOString().slice(0, 10);
const LONG_AGO = '2020-01-01';
// two days out, so that a run across midnight UTC keeps it later than every row
const SOON = dateOnly(Date.now() + 2 * DAY);
const CUTOFF = Date.parse('2025-01-01T00:00:00Z');

const EVENTS = [
	{ id: 1, at: CUTOFF - DAY },
	{ id: 2, at: CUTOFF - 1 },
	{ id: 3, at: CUTOFF },
	{ id: 4, at: CUTOFF + 1 },
	{ id: 5, at: CUTOFF + DAY },
	{ id: 6, at: '2024-12-31' },
	{ id: 7, at: '2025-01-02' },
	{ id: 8, at: '2024-12-31T00:00:00.000Z' },
	{ id: 9, at: '2025-01-02T00:00:00.000Z' },
];
const ALL = EVENTS.map(({ id }) => id);

suite(`SQL date-only bounds on untyped columns [storage=${ENGINE}]`, (ctx: ContextWithHarper) => {
	let client: ReturnType<typeof createApiClient>;
	const operation = async (body: object) => {
		const response = await client.req().send(body).timeout(60_000);
		strictEqual(response.status, 200, JSON.stringify(response.body));
		return response.body;
	};
	const sql = (statement: string) => operation({ operation: 'sql', sql: statement });
	const sorted = (hashes: number[]) => [...hashes].sort((a, b) => a - b);
	const ids = (rows: { id: number }[]) => sorted(rows.map(({ id }) => id));
	const select = async (where: string) => ids(await sql(`SELECT id FROM data.events WHERE ${where}`));
	const stored = async () =>
		ids(
			await operation({
				operation: 'search_by_value',
				schema: 'data',
				table: 'events',
				search_attribute: 'id',
				search_value: '*',
				get_attributes: ['id'],
			})
		);

	before(async () => {
		await startHarper(ctx, { config: {}, env: {} });
		client = createApiClient(ctx.harper);
		await operation({ operation: 'create_table', schema: 'data', table: 'events', hash_attribute: 'id' });
	});
	beforeEach(async () => {
		await sql('DELETE FROM data.events WHERE id > 0');
		await operation({
			operation: 'upsert',
			schema: 'data',
			table: 'events',
			records: EVENTS.map((event) => ({ ...event, mark: 'seed' })),
		});
	});
	after(async () => {
		await teardownHarper(ctx);
	});

	for (const zoneless of ['', 'T00:00:00', ' 00:00:00']) {
		for (const column of ['__createdtime__', '__updatedtime__']) {
			const past = `'${LONG_AGO}${zoneless}'`;
			const future = `'${SOON}${zoneless}'`;
			for (const [predicate, expected] of [
				[`< ${past}`, []],
				[`<= ${past}`, []],
				[`> ${past}`, ALL],
				[`>= ${past}`, ALL],
				[`< ${future}`, ALL],
				[`<= ${future}`, ALL],
				[`> ${future}`, []],
				[`>= ${future}`, []],
			] as [string, number[]][]) {
				test(`SELECT and DELETE WHERE ${column} ${predicate}`, async () => {
					deepStrictEqual(await select(`${column} ${predicate}`), expected);
					const { deleted_hashes } = await sql(`DELETE FROM data.events WHERE ${column} ${predicate}`);
					deepStrictEqual(sorted(deleted_hashes), expected);
					deepStrictEqual(
						await stored(),
						ALL.filter((id) => !expected.includes(id))
					);
				});
			}
		}

		const cutoff = `'2025-01-01${zoneless}'`;
		for (const [predicate, expected] of [
			[`< ${cutoff}`, [1, 2, 6, 8]],
			[`<= ${cutoff}`, [1, 2, 3, 6, 8]],
			[`> ${cutoff}`, [4, 5, 7, 9]],
			[`>= ${cutoff}`, [3, 4, 5, 7, 9]],
		] as [string, number[]][]) {
			test(`SELECT, UPDATE and DELETE WHERE at ${predicate}`, async () => {
				deepStrictEqual(await select(`at ${predicate}`), expected);
				const { update_hashes } = await sql(`UPDATE data.events SET mark = 'hit' WHERE at ${predicate}`);
				deepStrictEqual(sorted(update_hashes), expected);
				deepStrictEqual(await select(`mark = 'hit'`), expected);
				const { deleted_hashes } = await sql(`DELETE FROM data.events WHERE at ${predicate}`);
				deepStrictEqual(sorted(deleted_hashes), expected);
				deepStrictEqual(
					await stored(),
					ALL.filter((id) => !expected.includes(id))
				);
			});
		}
	}

	test('a condition no index answers reads the date the same way', async () => {
		const { deleted_hashes } = await sql(
			`DELETE FROM data.events WHERE mark = 'seed' AND (at < '2025-01-01' OR LENGTH(mark) > 9)`
		);
		deepStrictEqual(sorted(deleted_hashes), [1, 2, 6, 8]);
	});

	test('a date that does not exist selects no timestamp', async () => {
		deepStrictEqual(await select(`__createdtime__ < '2099-02-31'`), []);
		deepStrictEqual(await select(`at < '2025-02-31'`), [6, 7, 8, 9]);
		const { deleted_hashes } = await sql(`DELETE FROM data.events WHERE at >= '2020-02-31'`);
		deepStrictEqual(sorted(deleted_hashes), [6, 7, 8, 9]);
	});

	test('a column of date strings keeps its text order', async () => {
		await operation({
			operation: 'upsert',
			schema: 'data',
			table: 'events',
			records: ['2025-05-31', '2025-06-01', '2025-06-02'].map((day, index) => ({ id: 101 + index, day })),
		});
		deepStrictEqual(await select(`day <= '2025-06-01'`), [101, 102]);
		deepStrictEqual(await select(`day < '2025-06-01'`), [101]);
		deepStrictEqual(await select(`day > '2025-06-01'`), [103]);
	});

	test('a range from a number to a quoted number leaves out the strings below it', async () => {
		await operation({
			operation: 'upsert',
			schema: 'data',
			table: 'events',
			records: [-5, 5, 25, '-5', '15', '25'].map((score, index) => ({ id: 201 + index, score })),
		});
		deepStrictEqual(await select(`score BETWEEN 0 AND '20'`), [202, 205]);
		deepStrictEqual(await select(`score >= 0 AND score <= '20'`), [202, 205]);
		const { deleted_hashes } = await sql(`DELETE FROM data.events WHERE score BETWEEN 0 AND '20'`);
		deepStrictEqual(sorted(deleted_hashes), [202, 205]);
	});
});
