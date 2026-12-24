'use strict';

const assert = require('assert');
const sinon = require('sinon');
const { promisify } = require('node:util');
const sandbox = sinon.createSandbox();

const sqlTranslator = require('#js/sqlTranslator/index');
const opAuth = require('#src/utility/operation_authorization');
const sqlEngineRouter = require('#src/sqlEngine/router');
const operationAuthorizationState = require('#src/server/serverHelpers/operationAuthorizationState');
const PermissionResponseObject = require('#src/security/data_objects/PermissionResponseObject').default;

// verifyPermsAST denies with a PermissionResponseObject. Stubbing an array would also satisfy a
// guard that tests `.length`, so these stubs have to use the real shape to pin the guard at all.
function denial() {
	return new PermissionResponseObject().handleUnauthorizedItem('denied');
}

describe('sqlTranslator processAST authorization bypass state (GHSA-7h8h-wq7f-qx65)', function () {
	afterEach(function () {
		sandbox.restore();
	});

	it('ignores a caller-supplied jsonMessage.bypass_auth and still enforces AST permissions', function (done) {
		sandbox.stub(opAuth, 'verifyPermsAST').returns(denial());
		const routeStub = sandbox.stub(sqlEngineRouter, 'route').callsFake((_options, cb) => cb(null, []));

		sqlTranslator.evaluateSQL(
			{ sql: 'SELECT * FROM dev.dog', hdb_user: { username: 'nobody' }, bypass_auth: true },
			(err) => {
				try {
					assert.strictEqual(err, 403);
					assert.strictEqual(routeStub.called, false);
					done();
				} catch (e) {
					done(e);
				}
			}
		);
	});

	it('honors the trusted dispatch-context bypass regardless of body state', async function () {
		sandbox.stub(opAuth, 'verifyPermsAST').returns(denial());
		const routeStub = sandbox.stub(sqlEngineRouter, 'route').callsFake((_opts, cb) => cb(null, []));

		// Wrap evaluateSQL's callback in a promise and await the run() call (rather than calling
		// done() from inside a bare callback) so the ALS context is exited via the same
		// promise-chain idiom used elsewhere (differential.ts, operationExecuteRequestHandler) —
		// a synchronous callback with no returned promise can leak the bypass context into
		// whatever mocha schedules next.
		const err = await operationAuthorizationState.runWithOperationAuthorizationBypass(
			true,
			() =>
				new Promise((resolve) => {
					sqlTranslator.evaluateSQL({ sql: 'SELECT * FROM dev.dog', hdb_user: { username: 'nobody' } }, (err) =>
						resolve(err)
					);
				})
		);

		assert.strictEqual(err, null);
		assert.strictEqual(routeStub.called, true);
	});
});

describe('sqlTranslator processAST permission denial', function () {
	// Real roles rather than a stubbed verifyPermsAST: a stub asserting the denial was *computed* is
	// how a dead consumer went unnoticed in the first place. A role with no table permissions cannot
	// read dev.dog, so verifyPermsAST returns a real PermissionResponseObject.
	function userWithRole(permission) {
		return { username: 'restricted', role: { role: '_processAST_test', permission } };
	}

	/** Resolved rather than asserted inside: processAST wraps its body in try/catch, so an assertion
	 * thrown in the callback would be swallowed and re-reported as a second invocation. */
	function runProcessAST(jsonMessage, mutateParsed) {
		const parsedSqlObject = sqlTranslator.convertSQLToAST(jsonMessage.sql);
		if (mutateParsed) mutateParsed(parsedSqlObject);
		return new Promise((resolve) => {
			sqlTranslator.processAST(jsonMessage, parsedSqlObject, (error, results) => resolve({ error, results }));
		});
	}

	it('refuses a statement the permission check denied', async function () {
		const { error, results } = await runProcessAST({
			operation: 'sql',
			sql: 'SELECT * FROM dev.dog',
			hdb_user: userWithRole({ super_user: false }),
		});

		assert.strictEqual(error, 403, 'a denied statement must come back unauthorized');
		assert.ok(results?.unauthorized_access, 'expected the permission response, not a result set');
	});

	// The response object is what a caller renders, so processAST has to hand it back rather than
	// collapse it into the status. evaluateSQL is the layer that drops it (see the promisify case).
	it('forwards the response object rather than collapsing it into the status', async function () {
		const { results } = await runProcessAST({
			operation: 'sql',
			sql: 'DELETE FROM dev.dog',
			hdb_user: userWithRole({ super_user: false }),
		});

		assert.ok(results.error, 'expected the response object to carry its error message');
	});

	// The other direction: this must not begin refusing what was always permitted. verifyPermsAST
	// returns null for a super_user, so the branch falls through as before.
	it('does not interfere when the permission check allows the statement', async function () {
		const { error } = await runProcessAST({
			operation: 'sql',
			sql: 'SELECT * FROM dev.dog',
			hdb_user: userWithRole({ super_user: true }),
		});

		assert.notStrictEqual(error, 403, 'an authorized statement must not be refused');
	});

	// promisify turns the denial into a rejection whose reason is the bare number, because evaluateSQL
	// drops its second callback argument on error. A job worker records that as its failure message,
	// so the status is all an operator sees. Preserved rather than changed: evaluateSQL's error
	// contract is shared with every other caller.
	it('rejects with the bare status through promisified evaluateSQL', async function () {
		await assert.rejects(
			promisify(sqlTranslator.evaluateSQL)({
				operation: 'sql',
				sql: 'SELECT * FROM dev.dog',
				hdb_user: userWithRole({ super_user: false }),
			}),
			(reason) => reason === 403
		);
	});

	it('skips the check when an earlier gate already verified the statement', async function () {
		const { error } = await runProcessAST(
			{ operation: 'sql', sql: 'SELECT * FROM dev.dog', hdb_user: userWithRole({ super_user: false }) },
			(parsed) => {
				parsed.permissions_checked = true;
			}
		);

		assert.notStrictEqual(error, 403, 'a pre-checked statement must not be re-denied here');
	});
});

describe('sqlTranslator unsupported INSERT forms (#1965)', function () {
	let originalEngine;
	beforeEach(function () {
		originalEngine = process.env.HARPER_SQL_ENGINE;
	});
	afterEach(function () {
		if (originalEngine === undefined) delete process.env.HARPER_SQL_ENGINE;
		else process.env.HARPER_SQL_ENGINE = originalEngine;
	});

	const CASES = [
		['INSERT INTO dev.dog SELECT id FROM dev.cat', 'INSERT … SELECT is not supported'],
		['INSERT INTO dev.dog (id) SELECT id FROM dev.cat', 'INSERT … SELECT is not supported'],
		[`INSERT INTO dev.dog SET id = 1`, 'INSERT … SET is not supported'],
		['INSERT INTO dev.dog DEFAULT VALUES', 'INSERT … DEFAULT VALUES is not supported'],
		['INSERT INTO dev.dog VALUES (1)', 'INSERT requires an explicit column list'],
		['INSERT INTO dev.dog (id) VALUES {id: 1}', 'INSERT VALUES rows must be parenthesized lists'],
	];

	for (const engine of ['legacy', 'auto']) {
		for (const [sql, message] of CASES) {
			it(`answers a 400 for ${sql} under ${engine}`, async function () {
				process.env.HARPER_SQL_ENGINE = engine;
				let timer;
				const err = await Promise.race([
					operationAuthorizationState.runWithOperationAuthorizationBypass(
						true,
						() =>
							new Promise((resolve) => {
								sqlTranslator.evaluateSQL({ sql, hdb_user: { username: 'nobody' } }, (err) => resolve(err));
							})
					),
					new Promise((_, reject) => {
						timer = setTimeout(() => reject(new Error('evaluateSQL never answered')), 5_000);
					}),
				]).finally(() => clearTimeout(timer));
				assert.ok(err, 'expected an error');
				assert.strictEqual(err.statusCode, 400);
				assert.strictEqual(err.message, message);
			});
		}
	}
});

describe('sqlTranslator statement variant detection', function () {
	const { setupTestDBPath } = require('../testUtils');
	const { table } = require('#src/resources/databases');
	const { setMainIsWorker } = require('#src/server/threads/manageThreads');

	it('derives the variant from the parsed AST across whitespace, comments, and parenthesized SELECTs', function () {
		const cases = [
			['SELECT\n id FROM dev.t', 'select'],
			['SELECT\r\n\tid FROM dev.t', 'select'],
			['SELECT\tid FROM dev.t', 'select'],
			['INSERT\nINTO dev.t (id) VALUES (1)', 'insert'],
			['INSERT\tINTO dev.t (id) VALUES (1)', 'insert'],
			['UPDATE\ndev.t SET a = 1', 'update'],
			['UPDATE\tdev.t SET a = 1', 'update'],
			['DELETE\nFROM dev.t WHERE id = 1', 'delete'],
			['DELETE\tFROM dev.t WHERE id = 1', 'delete'],
			['-- comment\nSELECT id FROM dev.t', 'select'],
			['/* block comment */ UPDATE dev.t SET a = 1', 'update'],
			['(SELECT id FROM dev.t)', 'select'],
			['SELECT VALUE count(*) FROM dev.t', 'select'],
			['VALUE OF SELECT count(*) FROM dev.t', 'value'],
			['-- note\nSELECT VALUE count(*) FROM dev.t', 'select'],
			['(SELECT COLUMN id FROM dev.t)', 'select'],
			['-- note\rSELECT VALUE count(*) FROM dev.t', 'select'],
			['/* note */ VALUE OF SELECT count(*) FROM dev.t', 'value'],
			['EXPLAIN SELECT id FROM dev.t', 'explain'],
			['EXPLAIN\nDELETE FROM dev.t', 'explain'],
		];
		for (const [sql, expected] of cases) {
			const parsed = sqlTranslator.convertSQLToAST(sql);
			assert.strictEqual(parsed.variant, expected, `unexpected variant for ${JSON.stringify(sql)}`);
		}
	});

	describe('multi-line and tab-separated CRUD across sql.engine modes', function () {
		const DB = 'dev_multiline_variant';
		const TABLE = 'item';
		let ItemTable;
		let originalEngine;

		before(function () {
			setupTestDBPath();
			setMainIsWorker(true);
			ItemTable = table({
				table: TABLE,
				database: DB,
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'label', indexed: true },
				],
			});
		});

		beforeEach(function () {
			originalEngine = process.env.HARPER_SQL_ENGINE;
		});

		afterEach(function () {
			if (originalEngine === undefined) delete process.env.HARPER_SQL_ENGINE;
			else process.env.HARPER_SQL_ENGINE = originalEngine;
		});

		function execSql(sql) {
			return operationAuthorizationState.runWithOperationAuthorizationBypass(
				true,
				() =>
					new Promise((resolve, reject) => {
						sqlTranslator.evaluateSQL(
							{ sql, hdb_user: { username: 'admin', role: { permission: { super_user: true } } } },
							(err, res) => (err ? reject(err) : resolve(res))
						);
					})
			);
		}

		it('keeps EXPLAIN statements out of executable variants without mutating rows', async function () {
			await ItemTable.put('keep_explain', { id: 'keep_explain', label: 'untouched' });
			for (const engine of ['auto', 'legacy']) {
				process.env.HARPER_SQL_ENGINE = engine;
				for (const sql of [
					`EXPLAIN SELECT id FROM ${DB}.${TABLE} WHERE id = 'keep_explain'`,
					`EXPLAIN\nDELETE FROM ${DB}.${TABLE} WHERE id = 'keep_explain'`,
				]) {
					await assert.rejects(() => execSql(sql), /unsupported SQL type explain/);
				}
			}
			assert.deepStrictEqual({ ...(await ItemTable.get('keep_explain')) }, { id: 'keep_explain', label: 'untouched' });
		});

		for (const engine of ['auto', 'new', 'legacy']) {
			for (const [sepName, sep] of [
				['newline', '\n'],
				['tab', '\t'],
			]) {
				it(`runs ${sepName}-separated INSERT/SELECT/UPDATE/DELETE under sql.engine=${engine}`, async function () {
					process.env.HARPER_SQL_ENGINE = engine;
					const id = `${engine}_${sepName}`;

					await execSql(`INSERT${sep}INTO ${DB}.${TABLE} (id, label) VALUES ('${id}', 'initial')`);
					const afterInsert = await execSql(`SELECT${sep}id, label FROM ${DB}.${TABLE} WHERE id = '${id}'`);
					assert.deepStrictEqual(afterInsert, [{ id, label: 'initial' }]);

					await execSql(`UPDATE${sep}${DB}.${TABLE} SET label = 'updated' WHERE id = '${id}'`);
					const afterUpdate = await execSql(`SELECT${sep}id, label FROM ${DB}.${TABLE} WHERE id = '${id}'`);
					assert.deepStrictEqual(afterUpdate, [{ id, label: 'updated' }]);

					await execSql(`DELETE${sep}FROM ${DB}.${TABLE} WHERE id = '${id}'`);
					assert.strictEqual(await ItemTable.get(id), null);
				});
			}
		}
	});
});
