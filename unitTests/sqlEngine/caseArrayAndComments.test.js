'use strict';
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { evaluateSQL } = require('#src/sqlTranslator/index');
const { runWithOperationAuthorizationBypass } = require('#src/server/serverHelpers/operationAuthorizationState');
const mutation = require('#src/sqlEngine/executor/runMutation');
const { transaction } = require('#src/resources/transaction');

const TABLE = 'test.SqlCaseArrayText';
const SEED = [
	{ id: 1, n: 1, note: 'seed' },
	{ id: 2, n: 2, note: 'seed' },
	{ id: 3, n: 3, note: 'seed' },
];

describe('SQL CASE, ARRAY and comment-like string text', function () {
	this.timeout(120000);

	let T;
	let originalEngine;

	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		originalEngine = process.env.HARPER_SQL_ENGINE;
		mutation._setTransactionRunner(transaction);
		T = table({
			table: 'SqlCaseArrayText',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'n' },
				{ name: 'note' },
				{ name: 'a"b' },
				{ name: 'pet name' },
			],
		});
	});

	beforeEach(async () => {
		for await (const record of T.search({ select: ['id'] })) await T.delete(record.id);
		await Promise.all(SEED.map((record) => T.put({ ...record })));
	});

	after(() => {
		mutation._setTransactionRunner(null);
		if (originalEngine === undefined) delete process.env.HARPER_SQL_ENGINE;
		else process.env.HARPER_SQL_ENGINE = originalEngine;
	});

	function sql(engine, text) {
		process.env.HARPER_SQL_ENGINE = engine;
		return runWithOperationAuthorizationBypass(
			true,
			() =>
				new Promise((resolve, reject) =>
					evaluateSQL({ sql: text, hdb_user: { username: 'test' } }, (error, result) =>
						error ? reject(error) : resolve(result)
					)
				)
		);
	}

	async function stored(attribute) {
		const values = {};
		for await (const record of T.search({ select: ['id', attribute] })) values[record.id] = record[attribute];
		return values;
	}

	const byId = (rows) => [...rows].sort((a, b) => a.id - b.id);

	for (const engine of ['legacy', 'auto']) {
		describe(engine, () => {
			it('SELECT returns the ELSE branch of a CASE', async () => {
				const rows = await sql(engine, `SELECT id, CASE WHEN n = 1 THEN 'one' ELSE 'other' END AS c FROM ${TABLE}`);
				assert.deepStrictEqual(byId(rows), [
					{ id: 1, c: 'one' },
					{ id: 2, c: 'other' },
					{ id: 3, c: 'other' },
				]);
			});

			it('SELECT evaluates a CASE with several WHEN branches, searched and simple', async () => {
				const searched = `CASE WHEN n = 1 THEN 'one' WHEN n = 2 THEN 'two' ELSE 'many' END`;
				const simple = `CASE n WHEN 1 THEN 'one' WHEN 2 THEN 'two' END`;
				const rows = byId(await sql(engine, `SELECT id, ${searched} AS c, ${simple} AS d FROM ${TABLE}`));
				assert.deepStrictEqual(
					rows.map((row) => [row.id, row.c, row.d ?? null]),
					[
						[1, 'one', 'one'],
						[2, 'two', 'two'],
						[3, 'many', null],
					]
				);
			});

			it('UPDATE writes the ELSE branch of a CASE', async () => {
				await sql(engine, `UPDATE ${TABLE} SET note = CASE WHEN n = 1 THEN 'one' ELSE 'other' END`);
				assert.deepStrictEqual(await stored('note'), { 1: 'one', 2: 'other', 3: 'other' });
			});

			it('UPDATE and DELETE match rows through the ELSE branch of a CASE in WHERE', async () => {
				const where = `CASE WHEN n = 1 THEN 'keep' WHEN n = 2 THEN 'keep' ELSE 'drop' END = 'drop'`;
				const updated = await sql(engine, `UPDATE ${TABLE} SET note = 'hit' WHERE ${where}`);
				assert.deepStrictEqual(updated.update_hashes, [3]);
				assert.deepStrictEqual(await stored('note'), { 1: 'seed', 2: 'seed', 3: 'hit' });
				const deleted = await sql(engine, `DELETE FROM ${TABLE} WHERE ${where}`);
				assert.deepStrictEqual(deleted.deleted_hashes, [3]);
				assert.deepStrictEqual(Object.keys(await stored('note')), ['1', '2']);
			});

			it('SELECT returns an ARRAY of literals and columns', async () => {
				const rows = await sql(engine, `SELECT id, ARRAY[1,2,3] AS a, ARRAY[id, n] AS b FROM ${TABLE} WHERE id = 2`);
				assert.deepStrictEqual(rows, [{ id: 2, a: [1, 2, 3], b: [2, 2] }]);
			});

			it('INSERT and UPDATE store the elements of an ARRAY, not its syntax tree', async () => {
				await sql(engine, `INSERT INTO ${TABLE} (id, note) VALUES (10, ARRAY['a', 2])`);
				await sql(engine, `UPDATE ${TABLE} SET note = ARRAY[n, 'b'] WHERE id = 2`);
				const notes = await stored('note');
				assert.deepStrictEqual(notes[10], ['a', 2]);
				assert.deepStrictEqual(notes[2], [2, 'b']);
			});

			it('UPDATE evaluates a column inside a JSON literal, and stores a JSON literal of data as it is', async () => {
				await sql(engine, `INSERT INTO ${TABLE} (id, note) VALUES (10, {a: @[1, 2], b: 'x'})`);
				await sql(engine, `UPDATE ${TABLE} SET note = {n: n, b: 'x'} WHERE id = 2`);
				await sql(engine, `UPDATE ${TABLE} SET note = {a: @[1, 2], b: 'x'} WHERE id = 3`);
				const notes = await stored('note');
				assert.deepStrictEqual(notes[10], { a: [1, 2], b: 'x' });
				assert.deepStrictEqual(notes[2], { n: 2, b: 'x' });
				assert.deepStrictEqual(notes[3], { a: [1, 2], b: 'x' });
			});

			it('SELECT, UPDATE and DELETE compare a key with an ARRAY without searching for its syntax tree', async () => {
				const rows = await sql(engine, `SELECT id FROM ${TABLE} WHERE id < ARRAY[3]`);
				assert.deepStrictEqual(byId(rows), [{ id: 1 }, { id: 2 }]);
				const updated = await sql(engine, `UPDATE ${TABLE} SET note = 'hit' WHERE id < ARRAY[2]`);
				assert.deepStrictEqual(updated.update_hashes, [1]);
				const deleted = await sql(engine, `DELETE FROM ${TABLE} WHERE id IN (ARRAY[1], 2)`);
				assert.deepStrictEqual(deleted.deleted_hashes, [2]);
			});

			it('DELETE compares a key with a JSON literal holding a column on each row', async () => {
				const deleted = await sql(engine, `DELETE FROM ${TABLE} WHERE id < @[n] AND n = 3`);
				assert.deepStrictEqual(deleted.deleted_hashes, []);
				assert.deepStrictEqual(Object.keys(await stored('note')), ['1', '2', '3']);
			});

			it('SELECT filters on a member of a stored object', async () => {
				await sql(engine, `UPDATE ${TABLE} SET note = {flag: 1} WHERE id = 2`);
				const rows = await sql(engine, `SELECT id FROM ${TABLE} WHERE note->flag AND id > 0`);
				assert.deepStrictEqual(rows, [{ id: 2 }]);
			});

			it('DELETE keeps the key before a line comment that ends the statement', async () => {
				await sql(engine, `INSERT INTO ${TABLE} (id, n) VALUES (12, 12)`);
				const deleted = await sql(engine, `DELETE FROM ${TABLE} WHERE id = 12--x`);
				assert.deepStrictEqual(deleted.deleted_hashes, [12]);
				assert.deepStrictEqual(Object.keys(await stored('note')), ['1', '2', '3']);
			});

			it('refuses a statement whose block comment does not close or is /*/, and writes nothing', async () => {
				await T.put({ id: 123, n: 123, note: 'seed' });
				const before = await stored('note');
				const unterminated = 'Unterminated block comment: a /* has no closing */';
				const ambiguous = 'Ambiguous block comment: write /*/ as /**/ for an empty comment, or /* / to start one';
				for (const [text, message] of [
					[`DELETE FROM ${TABLE} WHERE id = 123/*old`, unterminated],
					[`UPDATE ${TABLE} SET note = 'changed' WHERE id = 123/*old`, unterminated],
					// Two spaces before the /*, so cutting the two characters before it leaves an INSERT that runs.
					[`INSERT INTO ${TABLE} (id, n, note) VALUES (4, 4, 'new')  /*old`, unterminated],
					[`SELECT id, note FROM ${TABLE} WHERE id = 123/*old`, unterminated],
					[`DELETE FROM ${TABLE} WHERE id > 0 /*/ AND id = 123 /* x */`, ambiguous],
					[`DELETE FROM ${TABLE} WHERE id = 123 /*/ OR id = 1 /* x */`, ambiguous],
				]) {
					const outcome = await sql(engine, text).then(
						(result) => result,
						(error) => error
					);
					assert.deepStrictEqual(await stored('note'), before, text);
					assert.strictEqual(outcome.statusCode, 400, text);
					assert.strictEqual(outcome.http_resp_msg, message, text);
				}
				const deleted = await sql(engine, `DELETE FROM ${TABLE} WHERE id = 123/*old*/`);
				assert.deepStrictEqual(deleted.deleted_hashes, [123]);
			});

			it('UPDATE and SELECT read a quote in a backticked name as part of the name', async () => {
				const updated = await sql(
					engine,
					`UPDATE ${TABLE} SET \`a"b\` = 7, note = '"/*' WHERE id = 1 OR note = '*/' -- "`
				);
				assert.deepStrictEqual(updated.update_hashes, [1]);
				assert.deepStrictEqual(await stored('note'), { 1: '"/*', 2: 'seed', 3: 'seed' });
				const rows = await sql(engine, `SELECT id, \`a"b\`, '"--x' AS s FROM ${TABLE} WHERE id = 1 /* " */`);
				assert.deepStrictEqual(rows, [{ 'id': 1, 'a"b': 7, 's': '"--x' }]);
			});

			it('SELECT, UPDATE and DELETE keep a backticked column name inside a string as text', async () => {
				await sql(engine, `UPDATE ${TABLE} SET note = '[1]' WHERE id = 1`);
				await sql(engine, `UPDATE ${TABLE} SET note = '\`n\`' WHERE id = 2`);
				const rows = await sql(engine, `SELECT id, n, '\`n\`' AS s, "\`n\`" AS d FROM ${TABLE} WHERE n > 0`);
				assert.deepStrictEqual(byId(rows)[0], { id: 1, n: 1, s: '`n`', d: '`n`' });
				const matched = await sql(engine, `SELECT id FROM ${TABLE} WHERE n > 0 AND note = '\`n\`'`);
				assert.deepStrictEqual(matched, [{ id: 2 }]);
				const updated = await sql(engine, `UPDATE ${TABLE} SET n = 9 WHERE n > 0 AND note <> '\`n\`'`);
				assert.deepStrictEqual(updated.update_hashes.sort(), [1, 3]);
				assert.deepStrictEqual(await stored('n'), { 1: 9, 2: 2, 3: 9 });
				const deleted = await sql(engine, `DELETE FROM ${TABLE} WHERE n > 0 AND note <> '\`n\`'`);
				assert.deepStrictEqual(deleted.deleted_hashes.sort(), [1, 3]);
				assert.deepStrictEqual(Object.keys(await stored('note')), ['2']);
			});

			it('SELECT reads a column whose name holds a space, and keeps that name inside a string as text', async () => {
				await T.put({ 'id': 2, 'n': 2, 'note': 'seed', 'pet name': 'Rex' });
				const rows = await sql(
					engine,
					`SELECT id, [pet name], '[\`pet name\`]' AS s FROM ${TABLE} WHERE n > 0 AND [pet name] = 'Rex'`
				);
				assert.deepStrictEqual(rows, [{ 'id': 2, 'pet name': 'Rex', 's': '[`pet name`]' }]);
			});

			it('INSERT stores a string holding comment text after an escaped quote', async () => {
				await sql(engine, `INSERT INTO ${TABLE} (id, note) VALUES (10, 'a\\\\\\'/*x*/'), (11, 'b\\\\\\'--x')`);
				await sql(engine, `UPDATE ${TABLE} SET note = 'c\\\\\\'/*x*/ --y' WHERE id = 1`);
				const notes = await stored('note');
				// The parser unescapes `\\'` and leaves `\\\\` as it is.
				assert.strictEqual(notes[10], "a\\\\'/*x*/");
				assert.strictEqual(notes[11], "b\\\\'--x");
				assert.strictEqual(notes[1], "c\\\\'/*x*/ --y");
			});
		});
	}
});
