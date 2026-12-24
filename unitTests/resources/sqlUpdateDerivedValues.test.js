const assert = require('node:assert');
const { ExtendedIterable } = require('@harperfast/extended-iterable');
const { setupTestDBPath } = require('../testUtils.js');
const { table } = require('#src/resources/databases');
const { Resource } = require('#src/resources/Resource');
const { RecordObject } = require('#src/resources/RecordEncoder');
const { evaluateSQL, convertSQLToAST } = require('#src/sqlTranslator/index');
const { runStatement } = require('#src/sqlEngine/index');
const { EngineUnsupportedError } = require('#src/sqlEngine/errors');
const configUtils = require('#src/config/configUtils');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { getWorkerIndex, setMainIsWorker } = require('#src/server/threads/manageThreads');
require('#src/server/serverHelpers/serverUtilities');

const DATABASE = 'sql_update_derived';
const ALL = { read: true, insert: true, update: true, delete: false, attribute_permissions: [] };
const READ = { ...ALL, insert: false, update: false };
const REGION = { id: 'r1', name: 'North' };
const OWNER = { id: 'o1', name: 'Olive', regionId: 'r1' };
const ACCOUNT = { id: 'a1', name: 'Acme Corp', tier: 'enterprise', ownerId: 'o1' };
const INVOICE = { id: 'i1', accountId: 'a1', status: 'open', amount: 5, code: 'CODE-1', label: 'keep', note: 'n' };
const brokenShapeError = new Error('features are unavailable');
const LINES = [
	{ id: 'l1', invoiceId: 'i1', sku: 'bolt' },
	{ id: 'l2', invoiceId: 'i1', sku: 'nut' },
];

function nonSuper(name, tables) {
	return {
		username: name,
		role: { id: name, role: name, __updatedtime__: 1, permission: { super_user: false, [DATABASE]: { tables } } },
	};
}
const users = {
	super: () => ({ username: 'sql-upd-super', role: { role: 'super_user', permission: { super_user: true } } }),
	// no permission on Owner, which only a relationship of Account reaches
	editor: () =>
		nonSuper('sql-upd-editor', {
			Invoice: ALL,
			MutableInvoice: ALL,
			StructInvoice: ALL,
			Plain: ALL,
			Account: READ,
			Line: READ,
		}),
};

// A related table whose search answers each step asynchronously for the keys `isSlow` names, as a caching table
// does while it reloads a record. The rows are read before the first step, inside the caller's transaction.
function answeringSlowly(Related, isSlow) {
	return class extends Related {
		static search(query, context) {
			const found = super.search(query, context);
			if (!isSlow(query[0]?.value)) return found;
			const rows = Array.from(found);
			let next = 0;
			const slow = new ExtendedIterable();
			slow.iterate = () => ({
				next: () =>
					new Promise((resolve) =>
						setImmediate(() => resolve(next < rows.length ? { value: rows[next++], done: false } : { done: true }))
					),
			});
			return slow;
		}
	};
}

describe('legacy SQL UPDATE SET reads @computed and @relationship values', function () {
	this.timeout(15000);
	let Invoice, MutableInvoice, StructInvoice, Plain, Account, Owner, Region, Line, Shape, BrokenShape;
	let priorSchema, priorMainIsWorker, priorEngine, priorAllowFullScan;
	const slowKeys = new Set();
	let heldInvoice, editedInvoice, savedInvoice, holder, heldStruct;

	function invoiceAttributes(typed) {
		const type = (name) => (typed ? { type: name } : {});
		return [
			{ name: 'id', isPrimaryKey: true },
			{ name: 'accountId', indexed: true, ...type('String') },
			{ name: 'account', relationship: { from: 'accountId' }, definition: { tableClass: Account } },
			{ name: 'status', indexed: true, ...type('String') },
			{ name: 'amount', type: 'Int' },
			{ name: 'code', ...type('String') },
			{ name: 'label', ...type('String') },
			{ name: 'note' },
			{ name: 'computedTag', computed: {}, computedFromExpression: 'status ? status.toUpperCase() : null' },
			{ name: 'chainedTag', computed: {}, computedFromExpression: "computedTag ? 'TAG:' + computedTag : null" },
		];
	}

	before(async () => {
		priorSchema = global.hdb_schema;
		priorMainIsWorker = getWorkerIndex() === 0;
		priorEngine = process.env.HARPER_SQL_ENGINE;
		priorAllowFullScan = configUtils.getConfigValue(CONFIG_PARAMS.SQL_ALLOWFULLSCAN);
		configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, false);
		setupTestDBPath();
		setMainIsWorker(true);
		Region = table({
			database: DATABASE,
			table: 'Region',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
		});
		Owner = table({
			database: DATABASE,
			table: 'Owner',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'name' },
				{ name: 'regionId' },
				{ name: 'region', relationship: { from: 'regionId' }, enumerable: true, definition: { tableClass: Region } },
				{ name: 'orphanTag', computed: true },
			],
		});
		let SlowInvoice;
		Account = table({
			database: DATABASE,
			table: 'Account',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'name', indexed: true },
				{ name: 'tier' },
				{ name: 'ownerId' },
				{ name: 'owner', relationship: { from: 'ownerId' }, definition: { tableClass: Owner } },
				{
					name: 'slowInvoices',
					relationship: { to: 'accountId' },
					elements: {
						definition: {
							get tableClass() {
								return SlowInvoice;
							},
						},
					},
				},
			],
		});
		Line = table({
			database: DATABASE,
			table: 'Line',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'invoiceId', indexed: true }, { name: 'sku' }],
		});
		const SlowLine = answeringSlowly(Line, (invoiceId) => slowKeys.has(invoiceId));
		// GeoJSON whose features are a relationship, keyed like the account so an invoice reaches it
		Shape = table({
			database: DATABASE,
			table: 'Shape',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'type' },
				{
					name: 'features',
					relationship: { to: 'invoiceId' },
					enumerable: true,
					elements: { definition: { tableClass: SlowLine } },
				},
			],
		});
		BrokenShape = table({
			database: DATABASE,
			table: 'BrokenShape',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'type' }, { name: 'features', computed: true }],
		});
		BrokenShape.setComputedAttribute('features', () => {
			throw brokenShapeError;
		});
		Invoice = table({
			database: DATABASE,
			table: 'Invoice',
			attributes: [
				...invoiceAttributes(),
				{ name: 'lines', relationship: { to: 'invoiceId' }, elements: { definition: { tableClass: Line } } },
				{ name: 'slowLines', relationship: { to: 'invoiceId' }, elements: { definition: { tableClass: SlowLine } } },
				{ name: 'shape', relationship: { from: 'accountId' }, definition: { tableClass: Shape } },
				{ name: 'brokenShape', relationship: { from: 'accountId' }, definition: { tableClass: BrokenShape } },
				{ name: 'resolvedTag', computed: true },
				{ name: 'liveAccount', computed: true },
				{ name: 'asyncTag', computed: true },
				{ name: 'heldInvoice', computed: true },
				{ name: 'editedInvoice', computed: true },
				{ name: 'savedInvoice', computed: true },
				{ name: 'holder', computed: true },
				{ name: 'heldStruct', computed: true },
				{ name: 'liveOwner', computed: true },
				{ name: 'bundle', computed: true },
				{ name: 'orphanTag', computed: true },
				{ name: 'dependentTag', computed: {}, computedFromExpression: 'orphanTag ?? null' },
				{ name: 'firstSlowSku', computed: {}, computedFromExpression: 'slowLines?.[0]?.sku ?? null' },
				{ name: 'nullTag', computed: true },
				{ name: 'guardedTag', computed: true },
				{ name: 'wrapped', computed: true },
				{ name: 'bigTag', computed: true },
			],
		});
		Invoice.setComputedAttribute('bigTag', () => 10n);
		Invoice.setComputedAttribute('nullTag', () => null);
		Invoice.setComputedAttribute('wrapped', (record) =>
			Object.freeze({ kind: 'pair', account: record.account, list: Object.freeze([record.account]) })
		);
		Invoice.setComputedAttribute('guardedTag', (record) => {
			try {
				return record.orphanTag ?? 'none';
			} catch {
				return 'caught';
			}
		});
		Invoice.setComputedAttribute('resolvedTag', (record) => `${record.status}/${record.amount}`);
		Invoice.setComputedAttribute('liveAccount', (record) => record.account);
		Invoice.setComputedAttribute('asyncTag', (record) => Promise.resolve(record.status));
		Invoice.setComputedAttribute('heldInvoice', () => heldInvoice);
		Invoice.setComputedAttribute('editedInvoice', () => editedInvoice);
		Invoice.setComputedAttribute('savedInvoice', () => savedInvoice);
		Invoice.setComputedAttribute('holder', () => holder);
		Invoice.setComputedAttribute('heldStruct', () => heldStruct);
		Invoice.setComputedAttribute('liveOwner', (record) => record.account.owner);
		Invoice.setComputedAttribute('bundle', (record) => ({ ready: record.status, later: [Promise.resolve(1)] }));
		SlowInvoice = answeringSlowly(Invoice, (accountId) => slowKeys.has(accountId));
		MutableInvoice = table({ database: DATABASE, table: 'MutableInvoice', attributes: invoiceAttributes() });
		MutableInvoice.getReturnMutable = true;
		StructInvoice = table({
			database: DATABASE,
			table: 'StructInvoice',
			randomAccessFields: true,
			attributes: invoiceAttributes(true),
		});
		Plain = table({
			database: DATABASE,
			table: 'Plain',
			attributes: invoiceAttributes().filter((attribute) => !attribute.relationship),
		});
		global.hdb_schema = {
			[DATABASE]: Object.fromEntries(
				[Invoice, MutableInvoice, StructInvoice, Plain, Account, Owner, Region, Line, Shape, BrokenShape].map(
					(Table) => [
						Table.tableName,
						{
							name: Table.tableName,
							schema: DATABASE,
							hash_attribute: 'id',
							attributes: Table.attributes.map((attribute) => ({ attribute: attribute.name })),
						},
					]
				)
			),
		};
		await Region.put(REGION);
		await Shape.put({ id: ACCOUNT.id, type: 'FeatureCollection' });
		await BrokenShape.put({ id: ACCOUNT.id, type: 'FeatureCollection' });
		await Owner.put(OWNER);
		await Account.put(ACCOUNT);
		for (const line of LINES) await Line.put(line);
		await MutableInvoice.put(INVOICE);
		heldInvoice = await MutableInvoice.get(INVOICE.id);
		editedInvoice = await MutableInvoice.get(INVOICE.id);
		editedInvoice.label = 'edited';
		await MutableInvoice.put({ ...INVOICE, id: 'i-saved' });
		savedInvoice = await MutableInvoice.update('i-saved', { label: 'saved' });
		const account = await Account.get(ACCOUNT.id);
		class Holder extends Resource {
			get account() {
				return account;
			}
		}
		holder = new Holder('h1');
		await StructInvoice.put(INVOICE);
		heldStruct = await StructInvoice.get(INVOICE.id);
	});

	after(async () => {
		global.hdb_schema = priorSchema;
		if (priorMainIsWorker !== undefined) setMainIsWorker(priorMainIsWorker);
		if (priorEngine === undefined) delete process.env.HARPER_SQL_ENGINE;
		else process.env.HARPER_SQL_ENGINE = priorEngine;
		configUtils.updateConfigObject(CONFIG_PARAMS.SQL_ALLOWFULLSCAN, priorAllowFullScan);
		if (MutableInvoice) MutableInvoice.getReturnMutable = false;
		for (const Table of [
			Invoice,
			MutableInvoice,
			StructInvoice,
			Plain,
			Account,
			Owner,
			Region,
			Line,
			Shape,
			BrokenShape,
		])
			await Table?.dropTable();
	});

	beforeEach(async () => {
		slowKeys.clear();
		for (const Table of [Invoice, MutableInvoice, StructInvoice, Plain]) await Table.put(INVOICE);
		await Invoice.put({ ...INVOICE, id: 'i2', code: 'CODE-2' });
	});

	function sql(statement, user) {
		return new Promise((resolve, reject) =>
			evaluateSQL({ operation: 'sql', sql: statement, hdb_user: user }, (error, data) =>
				error ? reject(typeof error === 'string' ? new Error(error) : error) : resolve(data)
			)
		);
	}
	// an unset attribute reads back as undefined here and as null over the operations API
	async function stored(Table = Invoice, id = INVOICE.id) {
		MutableInvoice.getReturnMutable = false;
		try {
			const { label, note } = await Table.get(id);
			return { label: label ?? null, note: JSON.parse(JSON.stringify(note ?? null)) };
		} finally {
			MutableInvoice.getReturnMutable = true;
		}
	}
	const UNCHANGED = { label: INVOICE.label, note: INVOICE.note };
	const update = (set, where, Table = Invoice) => `UPDATE ${DATABASE}.${Table.tableName} SET ${set} WHERE ${where}`;
	const BY_ID = `id = '${INVOICE.id}'`;
	const BY_CODE = `code = '${INVOICE.code}'`;

	// [SET clause, expected label, WHERE clauses under which `auto` runs the statement on legacy]
	const COMPUTED_CASES = [
		['label = computedTag', 'OPEN', [BY_CODE]],
		["label = CONCAT(label, '-', computedTag)", 'keep-OPEN', [BY_ID, BY_CODE]],
		['label = chainedTag', 'TAG:OPEN', [BY_CODE]],
		['label = resolvedTag', 'open/5', [BY_CODE]],
		["label = CASE WHEN amount >= 0 THEN computedTag ELSE 'NONE' END", 'OPEN', [BY_ID, BY_CODE]],
	];

	async function assertFallsBack(statement) {
		const { ast } = convertSQLToAST(statement);
		await assert.rejects(
			runStatement({
				variant: 'update',
				jsonMessage: { hdb_user: users.super() },
				statement: { statement: ast.statements[0] },
			}),
			(error) => error instanceof EngineUnsupportedError,
			statement
		);
	}

	for (const engine of ['legacy', 'auto']) {
		describe(`sql.engine ${engine}`, () => {
			beforeEach(() => {
				process.env.HARPER_SQL_ENGINE = engine;
			});

			for (const as of ['super', 'editor']) {
				for (const [set, expected, fallbackWheres] of COMPUTED_CASES) {
					for (const where of engine === 'legacy' ? [BY_ID, BY_CODE] : fallbackWheres) {
						it(`${as}: SET ${set} WHERE ${where}`, async () => {
							const statement = update(set, where);
							if (engine === 'auto') await assertFallsBack(statement);
							const result = await sql(statement, users[as]());
							assert.deepStrictEqual(result.update_hashes, [INVOICE.id]);
							assert.deepStrictEqual(await stored(), { label: expected, note: INVOICE.note });
						});
					}
				}
			}

			for (const where of [BY_ID, BY_CODE]) {
				it(`super: SET label = account->name WHERE ${where}`, async () => {
					const statement = update('label = account->name', where);
					if (engine === 'auto') await assertFallsBack(statement);
					await sql(statement, users.super());
					assert.deepStrictEqual(await stored(), { label: ACCOUNT.name, note: INVOICE.note });
				});
			}

			it('super: SET note = account stores the related record as data', async () => {
				await sql(update('note = account', BY_CODE), users.super());
				assert.deepStrictEqual(await stored(), { label: INVOICE.label, note: ACCOUNT });
			});

			it('editor: a relationship stays unset in SET, beside a @computed that resolves', async () => {
				await sql(update('note = account, label = computedTag', BY_CODE), users.editor());
				assert.deepStrictEqual(await stored(), { label: 'OPEN', note: null });
			});

			// a control: the related record never reaches a SET from any other caller
			it('editor: member access through a relationship reads nothing in SET', async () => {
				await sql(update("label = CONCAT('x', account->name)", BY_CODE), users.editor());
				assert.deepStrictEqual(await stored(), { label: 'x', note: INVOICE.note });
			});
		});
	}

	describe('what a super_user reads through a relationship', () => {
		beforeEach(() => {
			process.env.HARPER_SQL_ENGINE = 'legacy';
		});

		it('follows a second relationship from the related record, as legacy SELECT does', async () => {
			const [selected] = await sql(
				`SELECT account->owner->name AS owner FROM ${DATABASE}.Invoice WHERE ${BY_ID}`,
				users.super()
			);
			assert.strictEqual(selected.owner, OWNER.name);
			await sql(update('label = account->owner->name', BY_ID), users.super());
			assert.deepStrictEqual(await stored(), { label: OWNER.name, note: INVOICE.note });
		});

		it('stores a record reached through relationships as what it serializes to', async () => {
			await sql(update('note = account->owner, label = account->owner->region->name', BY_ID), users.super());
			assert.deepStrictEqual(await stored(), { label: REGION.name, note: { ...OWNER, region: REGION } });
		});

		it('reads a to-many relationship whole and by member', async () => {
			await sql(update('note = lines, label = lines->1->sku', BY_ID), users.super());
			assert.deepStrictEqual(await stored(), { label: LINES[1].sku, note: LINES });
		});

		it('evaluates each row of a statement against its own record', async () => {
			const result = await sql(
				update("label = CONCAT(code, '/', chainedTag, '/', account->name)", "status = 'open'"),
				users.super()
			);
			assert.deepStrictEqual([...result.update_hashes].sort(), [INVOICE.id, 'i2']);
			assert.strictEqual((await stored()).label, `CODE-1/TAG:OPEN/${ACCOUNT.name}`);
			assert.strictEqual((await stored(Invoice, 'i2')).label, `CODE-2/TAG:OPEN/${ACCOUNT.name}`);
		});

		it('evaluates every assignment against the row as it was stored', async () => {
			await sql(update('label = note, note = label', BY_ID), users.super());
			assert.deepStrictEqual(await stored(), { label: INVOICE.note, note: INVOICE.label });
		});
	});

	describe('a value that is not available synchronously', () => {
		beforeEach(() => {
			process.env.HARPER_SQL_ENGINE = 'legacy';
		});
		const refused =
			(source, statusCode, reason = 'is not available synchronously') =>
			(error) => {
				assert.strictEqual(error.statusCode, statusCode, error.message);
				assert.strictEqual(error.retryable, statusCode === LOADING ? true : undefined);
				assert.ok(error.message.includes(`cannot use ${source}: `), error.message);
				assert.ok(error.message.includes(reason), error.message);
				assert.ok(error.message.endsWith('No row was written.'), error.message);
				return true;
			};
		// a relationship that is still loading can be had by running the statement again; nothing else can
		const LOADING = 503;
		const UNAVAILABLE = 500;

		it('is what the relationship getter answers with while its search is loading', async () => {
			slowKeys.add(INVOICE.id);
			const record = await Invoice.get(INVOICE.id);
			assert.strictEqual(typeof record.slowLines.then, 'function');
			assert.deepStrictEqual(JSON.parse(JSON.stringify(await record.slowLines)), LINES);
		});

		for (const set of ['note = slowLines', 'label = slowLines->0->sku', "label = CONCAT('x', slowLines)"]) {
			it(`refuses SET ${set} while the related search is loading, and serves it once loaded`, async () => {
				slowKeys.add(INVOICE.id);
				await assert.rejects(sql(update(set, BY_ID), users.super()), refused('"slowLines"', LOADING));
				assert.deepStrictEqual(await stored(), UNCHANGED);
				slowKeys.clear();
				await sql(update(set, BY_ID), users.super());
				assert.notDeepStrictEqual(await stored(), UNCHANGED);
			});
		}

		for (const as of ['super', 'editor']) {
			it(`${as}: refuses a loading relationship that a @computed expression reads and would turn into null`, async () => {
				slowKeys.add(INVOICE.id);
				const statement = update('label = firstSlowSku', BY_ID);
				await assert.rejects(sql(statement, users[as]()), refused('"firstSlowSku"', LOADING));
				assert.deepStrictEqual(await stored(), UNCHANGED);
				slowKeys.clear();
				await sql(statement, users[as]());
				assert.strictEqual((await stored()).label, LINES[0].sku);
			});
		}

		it('refuses a loading value read through a related record', async () => {
			slowKeys.add(ACCOUNT.id);
			const statement = update('label = account->slowInvoices->0->code', BY_ID);
			await assert.rejects(sql(statement, users.super()), refused('"account"', LOADING));
			assert.deepStrictEqual(await stored(), UNCHANGED);
			slowKeys.clear();
			await sql(statement, users.super());
			assert.strictEqual((await stored()).label, INVOICE.code);
		});

		// geoArea catches whatever reading its argument throws and answers NaN
		it('refuses a loading value that a SQL function reads inside its own try/catch', async () => {
			const statement = update('label = geoArea(shape)', BY_ID);
			await sql(statement, users.super());
			assert.deepStrictEqual(await stored(), { label: 0, note: INVOICE.note });
			await Invoice.put(INVOICE);
			slowKeys.add(ACCOUNT.id);
			await assert.rejects(sql(statement, users.super()), refused('"shape"', LOADING));
			assert.deepStrictEqual(await stored(), UNCHANGED);
		});

		it('refuses a loading value read through an element of a to-many relationship', async () => {
			slowKeys.add(INVOICE.id);
			const statement = update('label = account->slowInvoices->0->slowLines->0->sku', BY_ID);
			await assert.rejects(sql(statement, users.super()), refused('"account"', LOADING));
			assert.deepStrictEqual(await stored(), UNCHANGED);
			slowKeys.clear();
			await sql(statement, users.super());
			assert.strictEqual((await stored()).label, LINES[0].sku);
		});

		it('refuses a record whose serialized form holds a loading value', async () => {
			const statement = update('note = shape', BY_ID);
			await sql(statement, users.super());
			assert.deepStrictEqual((await stored()).note, { id: ACCOUNT.id, type: 'FeatureCollection', features: [] });
			await Invoice.put(INVOICE);
			slowKeys.add(ACCOUNT.id);
			await assert.rejects(sql(statement, users.super()), refused('the value of "note"', LOADING));
			assert.deepStrictEqual(await stored(), UNCHANGED);
		});

		it('refuses a @computed attribute with no resolver read through relationships', async () => {
			await assert.rejects(
				sql(update('label = account->owner->orphanTag', BY_ID), users.super()),
				refused('"account"', UNAVAILABLE, 'the @computed attribute "orphanTag" has no resolver')
			);
			assert.deepStrictEqual(await stored(), UNCHANGED);
		});

		it('refuses a @computed attribute with no resolver on a record another @computed returned', async () => {
			await assert.rejects(
				sql(update('label = liveOwner->orphanTag', BY_ID), users.super()),
				refused('"liveOwner"', UNAVAILABLE, 'the @computed attribute "orphanTag" has no resolver')
			);
			assert.deepStrictEqual(await stored(), UNCHANGED);
		});

		for (const [held, path] of [
			['liveAccount', 'liveAccount->slowInvoices->0->code'],
			['heldStruct', 'heldStruct->account->slowInvoices->0->code'],
		]) {
			it(`refuses a loading relationship of the record ${held} returns as it does one of the updated record`, async () => {
				slowKeys.add(ACCOUNT.id);
				const statement = update(`label = ${path}`, BY_ID);
				await assert.rejects(sql(statement, users.super()), refused(`"${held}"`, LOADING));
				assert.deepStrictEqual(await stored(), UNCHANGED);
				slowKeys.clear();
				await sql(statement, users.super());
				assert.strictEqual((await stored()).label, INVOICE.code);
			});
		}

		it('fails with what a resolver threw, as thrown, inside a SQL function that catches', async () => {
			await assert.rejects(sql(update('label = geoArea(brokenShape)', BY_ID), users.super()), (error) => {
				assert.strictEqual(error, brokenShapeError);
				assert.strictEqual(error.message, 'features are unavailable');
				return true;
			});
			assert.deepStrictEqual(await stored(), UNCHANGED);
		});

		it('reports the failure itself when an earlier assignment holds a value JSON cannot write', async () => {
			await assert.rejects(
				sql(update('note = bigTag, label = asyncTag', BY_ID), users.super()),
				refused('"asyncTag"', UNAVAILABLE)
			);
			await assert.rejects(
				sql(update('note = bigTag, label = geoArea(brokenShape)', BY_ID), users.super()),
				/features are unavailable/
			);
			assert.deepStrictEqual(await stored(), UNCHANGED);
		});

		it('does not take the ELSE branch of a CASE whose condition is loading', async () => {
			slowKeys.add(INVOICE.id);
			const statement = update("label = CASE WHEN slowLines->0->sku = 'bolt' THEN 'first' ELSE 'other' END", BY_ID);
			await assert.rejects(sql(statement, users.super()), refused('"slowLines"', LOADING));
			assert.deepStrictEqual(await stored(), UNCHANGED);
		});

		// one of the two rows is served before the other is refused, whichever order the statement takes them in
		for (const loading of [INVOICE.id, 'i2']) {
			it(`writes no row of a statement in which ${loading} is refused`, async () => {
				slowKeys.add(loading);
				await assert.rejects(
					sql(update('label = slowLines->0->sku', "status = 'open'"), users.super()),
					refused('"slowLines"', LOADING)
				);
				assert.deepStrictEqual(await stored(), UNCHANGED);
				assert.deepStrictEqual(await stored(Invoice, 'i2'), UNCHANGED);
			});
		}

		for (const as of ['super', 'editor']) {
			it(`${as}: refuses a @computed whose resolver answers with a promise`, async () => {
				await assert.rejects(sql(update('label = asyncTag', BY_ID), users[as]()), refused('"asyncTag"', UNAVAILABLE));
				assert.deepStrictEqual(await stored(), UNCHANGED);
			});

			it(`${as}: refuses a @computed value that holds a promise, whichever part is read`, async () => {
				await assert.rejects(
					sql(update('label = bundle->ready', BY_ID), users[as]()),
					refused('"bundle"', UNAVAILABLE)
				);
				assert.deepStrictEqual(await stored(), UNCHANGED);
			});

			it(`${as}: refuses a @computed whose expression reads one that has no resolver`, async () => {
				for (let attempt = 0; attempt < 2; attempt++) {
					await assert.rejects(
						sql(update('label = dependentTag', BY_ID), users[as]()),
						refused('"dependentTag"', UNAVAILABLE, 'the @computed attribute "orphanTag" has no resolver')
					);
					assert.deepStrictEqual(await stored(), UNCHANGED);
				}
			});

			it(`${as}: refuses a @computed whose resolver catches what reading one with no resolver throws`, async () => {
				await assert.rejects(
					sql(update('label = guardedTag', BY_ID), users[as]()),
					refused('"guardedTag"', UNAVAILABLE, 'the @computed attribute "orphanTag" has no resolver')
				);
				assert.deepStrictEqual(await stored(), UNCHANGED);
			});

			it(`${as}: stores the null a resolver answers with`, async () => {
				await sql(update('label = nullTag', BY_ID), users[as]());
				assert.deepStrictEqual(await stored(), { label: null, note: INVOICE.note });
			});

			it(`${as}: refuses a @computed attribute that has no resolver`, async () => {
				await assert.rejects(
					sql(update("label = CONCAT('x', orphanTag)", BY_ID), users[as]()),
					refused('"orphanTag"', UNAVAILABLE, 'the @computed attribute "orphanTag" has no resolver')
				);
				assert.deepStrictEqual(await stored(), UNCHANGED);
			});
		}
	});

	describe('what any other caller reads', () => {
		beforeEach(() => {
			process.env.HARPER_SQL_ENGINE = 'legacy';
		});

		it('holds a record a @computed resolver returns as data, with no relationship left to follow', async () => {
			await sql(update('note = liveAccount, label = liveAccount->name', BY_ID), users.editor());
			assert.deepStrictEqual(await stored(), { label: ACCOUNT.name, note: ACCOUNT });
			await Invoice.put(INVOICE);
			await sql(update("label = CONCAT('x', liveAccount->owner->name)", BY_ID), users.editor());
			assert.deepStrictEqual(await stored(), { label: 'x', note: INVOICE.note });
		});

		for (const as of ['editor', 'super']) {
			it(`${as}: holds a table instance a @computed resolver returns as data too`, async () => {
				assert.ok(heldInvoice instanceof MutableInvoice);
				assert.ok(heldInvoice.getRecord() instanceof RecordObject);
				assert.strictEqual(heldInvoice.account.name, ACCOUNT.name);
				await sql(update("note = heldInvoice, label = CONCAT('x', heldInvoice->account->name)", BY_ID), users[as]());
				assert.deepStrictEqual(await stored(), { label: 'x', note: INVOICE });
			});

			it(`${as}: holds a table instance that was saved, whose record is plain, as the same data`, async () => {
				assert.ok(!(savedInvoice.getRecord() instanceof RecordObject));
				assert.strictEqual(savedInvoice.account.name, ACCOUNT.name);
				await sql(update("note = savedInvoice, label = CONCAT('x', savedInvoice->account->name)", BY_ID), users[as]());
				const { note, label } = await stored();
				assert.strictEqual(label, 'x');
				assert.deepStrictEqual(Object.fromEntries(Object.keys(INVOICE).map((name) => [name, note[name]])), {
					...INVOICE,
					id: 'i-saved',
					label: 'saved',
				});
				assert.strictEqual(note.computedTag, undefined);
			});

			it(`${as}: holds a table instance with a pending change as its changed data`, async () => {
				assert.strictEqual(editedInvoice.account.name, ACCOUNT.name);
				const set = "note = editedInvoice, label = CONCAT('x', editedInvoice->account->name)";
				await sql(update(set, BY_ID), users[as]());
				assert.deepStrictEqual(await stored(), { label: 'x', note: { ...INVOICE, label: 'edited' } });
			});

			it(`${as}: holds a resource instance that has no record as its own fields`, async () => {
				assert.strictEqual(holder.account.name, ACCOUNT.name);
				const set = "note = holder, label = CONCAT('x', holder->account->name)";
				await sql(update(set, BY_ID), users[as]());
				assert.deepStrictEqual(await stored(), { label: 'x', note: {} });
				holder.name = 'held';
				try {
					await sql(update(set, BY_ID), users[as]());
					assert.deepStrictEqual(await stored(), { label: 'x', note: { name: 'held' } });
				} finally {
					delete holder.name;
				}
			});
		}

		it('holds a record inside an object or array a @computed resolver returns as data too', async () => {
			for (const path of ['wrapped->account', 'wrapped->list->0']) {
				await sql(update(`note = wrapped, label = CONCAT('x', ${path}->owner->name)`, BY_ID), users.editor());
				assert.deepStrictEqual(await stored(), {
					label: 'x',
					note: { kind: 'pair', account: ACCOUNT, list: [ACCOUNT] },
				});
				await Invoice.put(INVOICE);
				await sql(update(`label = CONCAT('x', ${path}->owner->name)`, BY_ID), users.super());
				assert.strictEqual((await stored()).label, `x${OWNER.name}`);
				await Invoice.put(INVOICE);
			}
		});

		it('holds only the stored fields of such a record, where a super_user holds what it serializes to', async () => {
			const set = "note = liveOwner, label = CONCAT('x', liveOwner->region->name)";
			await sql(update(set, BY_ID), users.editor());
			assert.deepStrictEqual(await stored(), { label: 'x', note: OWNER });
			await Invoice.put(INVOICE);
			await sql(update(set, BY_ID), users.super());
			assert.deepStrictEqual(await stored(), { label: `x${REGION.name}`, note: { ...OWNER, region: REGION } });
		});

		it('resolves @computed on a table with no relationships', async () => {
			await sql(update('label = chainedTag', BY_CODE, Plain), users.editor());
			assert.deepStrictEqual(await stored(Plain), { label: 'TAG:OPEN', note: INVOICE.note });
		});
	});

	describe('the record shapes a table hands the write', () => {
		beforeEach(() => {
			process.env.HARPER_SQL_ENGINE = 'legacy';
		});

		it('a table that resolves no attribute', async () => {
			assert.strictEqual(Line.primaryStore.encoder.resolvedAttributeNames, undefined);
			try {
				await sql(
					`UPDATE ${DATABASE}.Line SET sku = CONCAT(UPPER(sku), '/', invoiceId) WHERE id = 'l1'`,
					users.super()
				);
				assert.strictEqual((await Line.get('l1')).sku, 'BOLT/i1');
			} finally {
				await Line.put(LINES[0]);
			}
		});

		// a control: an instance's record keeps its prototype, and the role mask applies to it as to any record
		for (const [as, expected] of [
			['super', { label: 'OPEN/Acme Corp', note: ACCOUNT }],
			['editor', { label: 'OPEN/', note: null }],
		]) {
			it(`${as}: a getReturnMutable table`, async () => {
				const set = "label = CONCAT(computedTag, '/', account->name), note = account";
				await sql(update(set, BY_ID, MutableInvoice), users[as]());
				assert.deepStrictEqual(await stored(MutableInvoice), expected);
			});
		}

		for (const as of ['super', 'editor']) {
			it(`${as}: a randomAccessFields table`, async () => {
				assert.strictEqual(StructInvoice.primaryStore.encoder.randomAccessStructure, true);
				await sql(update("label = CONCAT(code, '/', chainedTag)", BY_CODE, StructInvoice), users[as]());
				assert.deepStrictEqual(await stored(StructInvoice), { label: 'CODE-1/TAG:OPEN', note: INVOICE.note });
			});
		}
	});

	it('the v2 engine writes the same @computed values', async () => {
		process.env.HARPER_SQL_ENGINE = 'new';
		// v2 has no CONCAT or CASE, which is why `auto` runs those statements on legacy
		for (const [set, expected] of COMPUTED_CASES.filter(([set]) => !/CONCAT|CASE/.test(set))) {
			await Invoice.put(INVOICE);
			await sql(update(set, BY_ID), users.super());
			assert.deepStrictEqual(await stored(), { label: expected, note: INVOICE.note }, set);
		}
	});
});
