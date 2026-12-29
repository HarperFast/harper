/**
 * Thread CPU cost of a bulk legacy SQL UPDATE whose SET expression is evaluated for every row.
 *
 *   npm run build && npx mocha unitTests/resources/sqlUpdateSet.bench.js
 *
 * Elapsed time on a shared host moves with its load, so each round reports rows per second of this thread's CPU
 * time. To compare two builds, run them as alternating processes and pool the rounds: SQL_UPDATE_SET_OUT names a
 * file that gets one JSON line per round, SQL_UPDATE_SET_LABEL the build it came from. SQL_UPDATE_SET_ENGINE=new
 * runs the statements the new engine accepts on it (select them with --grep), as a reference for the same work.
 */
const fs = require('node:fs');
const { setupTestDBPath } = require('../testUtils.js');
const { table } = require('#src/resources/databases');
const { evaluateSQL } = require('#src/sqlTranslator/index');
const { getWorkerIndex, setMainIsWorker } = require('#src/server/threads/manageThreads');
require('#src/server/serverHelpers/serverUtilities');

const DATABASE = 'sql_update_set_bench';
const ROWS = Number(process.env.SQL_UPDATE_SET_ROWS ?? 2000);
const ROUNDS = Number(process.env.SQL_UPDATE_SET_ROUNDS ?? 12);
const ACCOUNT_FIELDS = Array.from({ length: 20 }, (_, index) => `field${index}`);
const LINES_PER_ROW = 3;
const ALL = { read: true, insert: true, update: true, delete: false, attribute_permissions: [] };

describe('legacy SQL UPDATE SET throughput', function () {
	this.timeout(0);
	let priorSchema, priorMainIsWorker, priorEngine;
	const tables = [];
	const superUser = { username: 'bench-super', role: { role: 'super_user', permission: { super_user: true } } };
	const otherRole = {
		username: 'bench-editor',
		role: {
			id: 'bench-editor',
			role: 'bench-editor',
			__updatedtime__: 1,
			permission: { super_user: false, [DATABASE]: { tables: { Related: ALL, Account: ALL } } },
		},
	};

	before(async () => {
		priorSchema = global.hdb_schema;
		priorMainIsWorker = getWorkerIndex() === 0;
		priorEngine = process.env.HARPER_SQL_ENGINE;
		process.env.HARPER_SQL_ENGINE = process.env.SQL_UPDATE_SET_ENGINE ?? 'legacy';
		setupTestDBPath();
		setMainIsWorker(true);
		const stored = [
			{ name: 'id', isPrimaryKey: true },
			{ name: 'status', indexed: true },
			{ name: 'accountId' },
			{ name: 'amount', type: 'Int' },
			{ name: 'meta' },
			{ name: 'label' },
		];
		const computed = { name: 'tag', computed: {}, computedFromExpression: 'status ? status.toUpperCase() : null' };
		const Region = table({
			database: DATABASE,
			table: 'Region',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
		});
		const Account = table({
			database: DATABASE,
			table: 'Account',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				...ACCOUNT_FIELDS.map((name) => ({ name })),
				{ name: 'regionId' },
				{ name: 'region', relationship: { from: 'regionId' }, definition: { tableClass: Region }, enumerable: true },
			],
		});
		const Line = table({
			database: DATABASE,
			table: 'Line',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'parentId', indexed: true }, { name: 'sku' }],
		});
		const updated = [
			table({ database: DATABASE, table: 'Plain', attributes: stored }),
			table({ database: DATABASE, table: 'Computed', attributes: [...stored, computed] }),
			table({
				database: DATABASE,
				table: 'Related',
				attributes: [
					...stored,
					computed,
					{ name: 'account', relationship: { from: 'accountId' }, definition: { tableClass: Account } },
					{ name: 'lines', relationship: { to: 'parentId' }, elements: { definition: { tableClass: Line } } },
				],
			}),
		];
		tables.push(Region, Account, Line, ...updated);
		global.hdb_schema = {
			[DATABASE]: Object.fromEntries(
				tables.map((Table) => [
					Table.tableName,
					{
						name: Table.tableName,
						schema: DATABASE,
						hash_attribute: 'id',
						attributes: Table.attributes.map((attribute) => ({ attribute: attribute.name })),
					},
				])
			),
		};
		await Region.put({ id: 'r1', name: 'North' });
		await Account.put({
			id: 'a1',
			regionId: 'r1',
			...Object.fromEntries(ACCOUNT_FIELDS.map((name, index) => [name, `value ${index}`])),
		});
		for (let id = 0; id < ROWS; id++)
			for (let line = 0; line < LINES_PER_ROW; line++)
				await Line.put({ id: `${id}-${line}`, parentId: id, sku: `sku ${line}` });
		for (const Table of updated)
			for (let id = 0; id < ROWS; id++)
				await Table.put({
					id,
					status: 'open',
					accountId: 'a1',
					amount: 0,
					meta: { tags: ['a', 'b'], size: { w: 1, h: 2 } },
				});
	});

	after(async () => {
		global.hdb_schema = priorSchema;
		if (priorMainIsWorker !== undefined) setMainIsWorker(priorMainIsWorker);
		if (priorEngine === undefined) delete process.env.HARPER_SQL_ENGINE;
		else process.env.HARPER_SQL_ENGINE = priorEngine;
		for (const Table of tables) await Table.dropTable();
	});

	function update(tableName, set, user) {
		return new Promise((resolve, reject) =>
			evaluateSQL(
				{
					operation: 'sql',
					sql: `UPDATE ${DATABASE}.${tableName} SET ${set} WHERE status = 'open'`,
					hdb_user: user,
				},
				(error, data) => (error ? reject(typeof error === 'string' ? new Error(error) : error) : resolve(data))
			)
		);
	}

	const NUMBER = 'amount = amount + 1';
	const OBJECT = 'meta = meta';
	const COMPUTED = 'label = tag';
	const RELATED = 'label = account->id';
	const WHOLE = 'meta = account';
	const TO_MANY = 'meta = lines';
	const ELEMENT = 'label = lines->0->sku';
	const BESIDE = "meta = CASE WHEN account->id = 'a1' THEN meta ELSE null END";
	for (const [scenario, tableName, set, user] of [
		['a table that resolves nothing', 'Plain', NUMBER, superUser],
		['a table with a @computed attribute, super_user', 'Computed', NUMBER, superUser],
		['a table with a @computed attribute and a relationship, another role', 'Related', NUMBER, otherRole],
		['an object value, a table with a @computed attribute, super_user', 'Computed', OBJECT, superUser],
		[
			'an object value, a table with a @computed attribute and a relationship, another role',
			'Related',
			OBJECT,
			otherRole,
		],
		['reading a @computed attribute, super_user', 'Computed', COMPUTED, superUser],
		['reading a @computed attribute, a table with a relationship, another role', 'Related', COMPUTED, otherRole],
		['reading through a relationship, super_user', 'Related', RELATED, superUser],
		[
			'assigning a related record of 20 fields and an enumerable relationship whole, super_user',
			'Related',
			WHOLE,
			superUser,
		],
		['assigning a to-many relationship of 3 records whole, super_user', 'Related', TO_MANY, superUser],
		['reading one element of a to-many relationship of 3 records, super_user', 'Related', ELEMENT, superUser],
		['an object value chosen by a relationship read, super_user', 'Related', BESIDE, superUser],
	]) {
		it(scenario, async () => {
			const rates = [];
			for (let round = 0; round <= ROUNDS; round++) {
				const before = process.threadCpuUsage();
				const result = await update(tableName, set, user);
				const used = process.threadCpuUsage(before);
				if (result.update_hashes.length !== ROWS)
					throw new Error(`updated ${result.update_hashes.length} of ${ROWS} rows`);
				// the first round also compiles the statement and warms the caches
				if (round === 0) continue;
				const rowsPerCpuSecond = Math.round(ROWS / ((used.user + used.system) / 1e6));
				rates.push(rowsPerCpuSecond);
				if (process.env.SQL_UPDATE_SET_OUT)
					fs.appendFileSync(
						process.env.SQL_UPDATE_SET_OUT,
						JSON.stringify({ label: process.env.SQL_UPDATE_SET_LABEL, scenario, round, rowsPerCpuSecond }) + '\n'
					);
			}
			rates.sort((a, b) => a - b);
			console.log(`      median ${rates[rates.length >> 1]} rows per CPU second over ${ROUNDS} rounds of ${ROWS} rows`);
		});
	}
});
