'use strict';

/**
 * End-to-end pipeline tests for the new SQL engine, phase 1.
 *
 * These tests bypass the real Resource API by overriding the binder's
 * databases loader with a mock table that records the search target it
 * receives and yields a fixed set of rows. This exercises the full
 * normalize -> bind -> build -> optimize -> physical -> execute pipeline
 * without depending on LMDB/RocksDB.
 */

const assert = require('assert');
const { parse: parseSql } = require('#src/sqlTranslator/parser/parser');

const router = require('#src/sqlEngine/router');
const binder = require('#src/sqlEngine/binder/bind');
const { normalizeStatement } = require('#src/sqlEngine/parser/normalizer');
const { EngineUnsupportedError } = require('#src/sqlEngine/errors');
const { ClientError, IndexRebuildingError } = require('#src/utility/errors/hdbError');
const { WHOLE_NULL } = require('#src/resources/search');

function makeMockTable({ primaryKey = 'id', attributes = [], rows = [] } = {}) {
	const indexed = new Set(attributes.filter((a) => a.indexed).map((a) => a.name));
	indexed.add(primaryKey);
	const table = {
		primaryKey,
		attributes: attributes.map((a) => ({
			name: a.name,
			type: a.type,
			indexed: !!a.indexed,
			indexNulls: !!a.indexNulls,
		})),
		indices: Object.fromEntries(
			attributes.filter((a) => a.indexed).map((a) => [a.name, { indexNulls: !!a.indexNulls }])
		),
		_lastTarget: null,
		_authorizeSelectedRelationships: (select) => select,
		async *search(target) {
			table._lastTarget = target;
			let result = [...rows];
			if (Array.isArray(target.conditions) && target.conditions.length > 0) {
				result = result.filter((row) => evalConditions(row, target.conditions, target.operator || 'and'));
			}
			if (target.sort) {
				const { attribute, descending } = target.sort;
				result.sort((a, b) => {
					const av = a[attribute];
					const bv = b[attribute];
					const cmp = av < bv ? -1 : av > bv ? 1 : 0;
					return descending ? -cmp : cmp;
				});
			}
			if (target.offset) result = result.slice(target.offset);
			if (target.limit != null) result = result.slice(0, target.limit);
			for (const row of result) {
				if (target.select) {
					const out = {};
					for (const k of target.select) out[k] = row[k];
					yield out;
				} else {
					yield row;
				}
			}
		},
	};
	return table;
}

function evalConditions(row, conditions, operator) {
	const fn = operator === 'or' ? 'some' : 'every';
	return conditions[fn]((c) => evalCondition(row, c));
}

function evalCondition(row, c) {
	if (c.conditions) return evalConditions(row, c.conditions, c.operator || 'and');
	const v = row[c.attribute];
	switch (c.comparator) {
		case 'equals':
			return v === c.value;
		case 'ne':
			return v !== c.value;
		case 'lt':
			return v < c.value;
		case 'le':
			return v <= c.value;
		case 'gt':
			return v > c.value;
		case 'ge':
			return v >= c.value;
		case 'between':
			return v >= c.value[0] && v <= c.value[1];
		case 'gele':
			return v >= c.value[0] && v <= c.value[1];
		case 'gelt':
			return v >= c.value[0] && v < c.value[1];
		case 'gtlt':
			return v > c.value[0] && v < c.value[1];
		case 'gtle':
			return v > c.value[0] && v <= c.value[1];
		case 'starts_with':
			return typeof v === 'string' && v.startsWith(c.value);
		case 'ends_with':
			return typeof v === 'string' && v.endsWith(c.value);
		case 'contains':
			return typeof v === 'string' && v.includes(c.value);
		default:
			return false;
	}
}

function runSql(sql) {
	return new Promise((resolve, reject) => {
		const parsed = parseSql(sql);
		const variant = sql.trim().split(/\s+/)[0].toLowerCase();
		router.route(
			{
				variant,
				jsonMessage: { hdb_user: { username: 'test' }, bypass_auth: true },
				statement: parsed.statements[0],
				legacy: () => reject(new Error('legacy fallback should not be invoked')),
			},
			(err, data) => (err ? reject(err) : resolve(data))
		);
	});
}

describe('sqlEngine phase 1: SELECT pipeline', () => {
	let originalEngine;
	let mockTable;

	beforeEach(() => {
		originalEngine = process.env.HARPER_SQL_ENGINE;
		process.env.HARPER_SQL_ENGINE = 'new';
		mockTable = makeMockTable({
			primaryKey: 'id',
			attributes: [
				{ name: 'id', indexed: true },
				{ name: 'name', type: 'String', indexed: true },
				{ name: 'age', indexed: true },
				{ name: 'city', indexed: false },
			],
			rows: [
				{ id: 1, name: 'alice', age: 30, city: 'denver' },
				{ id: 2, name: 'bob', age: 25, city: 'austin' },
				{ id: 3, name: 'carol', age: 40, city: 'denver' },
				{ id: 4, name: 'dave', age: 35, city: 'austin' },
			],
		});
		binder._setDatabasesLoader(() => ({ dev: { user: mockTable } }));
	});

	afterEach(() => {
		if (originalEngine === undefined) delete process.env.HARPER_SQL_ENGINE;
		else process.env.HARPER_SQL_ENGINE = originalEngine;
		binder._setDatabasesLoader(null);
	});

	it('SELECT * with WHERE id = literal returns matching row', async () => {
		const data = await runSql('SELECT * FROM dev.user WHERE id = 2');
		assert.deepStrictEqual(data, [{ id: 2, name: 'bob', age: 25, city: 'austin' }]);
		assert.strictEqual(mockTable._lastTarget.allowFullScan, false);
		assert.deepStrictEqual(mockTable._lastTarget.conditions, [{ attribute: 'id', comparator: 'equals', value: 2 }]);
	});

	it('SELECT projection only fetches requested columns', async () => {
		const data = await runSql('SELECT name FROM dev.user WHERE id = 1');
		assert.deepStrictEqual(data, [{ name: 'alice' }]);
		assert.deepStrictEqual(mockTable._lastTarget.select.sort(), ['id', 'name']);
	});

	it('fuses a two-sided PK range (>= AND <=) into a single gele range-seek (#1822)', async () => {
		const data = await runSql('SELECT name FROM dev.user WHERE id >= 1 AND id <= 3');
		const names = data.map((r) => r.name).sort();
		assert.deepStrictEqual(names, ['alice', 'bob', 'carol']);
		// `>= AND <=` on the PK fuses to a single gele range-seek rather than a
		// leading `ge` full-scan filtered by `le` in memory.
		assert.deepStrictEqual(mockTable._lastTarget.conditions, [{ attribute: 'id', comparator: 'gele', value: [1, 3] }]);
	});

	it('fuses an exclusive two-sided PK range (>= AND <) into a gelt range-seek (#1822)', async () => {
		const data = await runSql('SELECT name FROM dev.user WHERE id >= 2 AND id < 4');
		const names = data.map((r) => r.name).sort();
		assert.deepStrictEqual(names, ['bob', 'carol']);
		assert.deepStrictEqual(mockTable._lastTarget.conditions, [{ attribute: 'id', comparator: 'gelt', value: [2, 4] }]);
	});

	// Fusion is PK-only: a non-PK attribute may be untyped (no coercion), where a
	// fused single seek could mis-order a type-mismatched literal and drop rows.
	// The two-condition path tolerates that via its in-memory filter (#1822).
	it('leaves a two-sided range on a NON-PK attribute unfused', async () => {
		const data = await runSql('SELECT name FROM dev.user WHERE age >= 30 AND age <= 35');
		const names = data.map((r) => r.name).sort();
		assert.deepStrictEqual(names, ['alice', 'dave']);
		const conds = mockTable._lastTarget.conditions.map((c) => c.comparator).sort();
		assert.deepStrictEqual(conds, ['ge', 'le']);
	});

	it('leaves conjuncts on different attributes unfused', async () => {
		await runSql('SELECT name FROM dev.user WHERE id >= 0 AND age < 40');
		const conds = mockTable._lastTarget.conditions.map((c) => c.comparator).sort();
		assert.deepStrictEqual(conds, ['ge', 'lt']);
	});

	it('IN list becomes an OR group of equals conditions', async () => {
		const data = await runSql('SELECT name FROM dev.user WHERE id IN (1, 3)');
		const names = data.map((r) => r.name).sort();
		assert.deepStrictEqual(names, ['alice', 'carol']);
	});

	it('IN coerces quoted-numeric literals to match numeric values (legacy loose IN)', async () => {
		// Mock table matches strictly (===), so the row only matches because the
		// engine expands '1'/'3' to include their numeric forms.
		const data = await runSql("SELECT name FROM dev.user WHERE id IN ('1', '3')");
		const names = data.map((r) => r.name).sort();
		assert.deepStrictEqual(names, ['alice', 'carol']);
		// Each quoted numeric pushes both the string and number form.
		const idEquals = mockTable._lastTarget.conditions[0].conditions
			.filter((c) => c.attribute === 'id' && c.comparator === 'equals')
			.map((c) => c.value);
		assert.deepStrictEqual(idEquals, ['1', 1, '3', 3]);
	});

	it('= coerces a quoted boolean literal to match a boolean column (legacy coercion)', async () => {
		// Mock matches strictly (===), so a `false` row only matches because the
		// engine expands 'false' to include the real boolean.
		const boolTable = makeMockTable({
			primaryKey: 'id',
			attributes: [
				{ name: 'id', indexed: true },
				{ name: 'active', indexed: true },
			],
			rows: [
				{ id: 1, active: true },
				{ id: 2, active: false },
				{ id: 3, active: true },
				{ id: 4, active: null },
			],
		});
		binder._setDatabasesLoader(() => ({ dev: { user: boolTable } }));
		const data = await runSql("SELECT id FROM dev.user WHERE active = 'false'");
		assert.deepStrictEqual(
			data.map((r) => r.id),
			[2]
		);
		// Expanded into an OR over the string and boolean forms.
		assert.deepStrictEqual(boolTable._lastTarget.conditions[0], {
			conditions: [
				{ attribute: 'active', comparator: 'equals', value: 'false' },
				{ attribute: 'active', comparator: 'equals', value: false },
			],
			operator: 'or',
		});
	});

	it('!= coerces a quoted boolean AND excludes NULLs (SQL three-valued logic)', async () => {
		const boolTable = makeMockTable({
			primaryKey: 'id',
			attributes: [
				{ name: 'id', indexed: true },
				{ name: 'active', type: 'Boolean', indexed: true },
			],
			rows: [
				{ id: 1, active: true },
				{ id: 2, active: false },
				{ id: 3, active: true },
				{ id: 4, active: null },
			],
		});
		binder._setDatabasesLoader(() => ({ dev: { user: boolTable } }));
		// id > 0 drives the scan; `active != 'false'` rides as a filter. The NULL
		// row (id 4) must be excluded, like legacy — only the `true` rows remain.
		const data = await runSql("SELECT id FROM dev.user WHERE id > 0 AND active != 'false'");
		assert.deepStrictEqual(data.map((r) => r.id).sort(), [1, 3]);
		// The coercion legs (ne 'false', ne false) stay pushed; the not-null guard
		// is NOT pushed — this index lacks indexNulls, so search would throw
		// "not indexed for nulls" (F-145). It rides as a residual filter instead
		// (which is what excluded id 4 above).
		const activeCond = boolTable._lastTarget.conditions.find((c) => c.conditions);
		assert.deepStrictEqual(activeCond, {
			conditions: [
				{ attribute: 'active', comparator: 'ne', value: 'false', [WHOLE_NULL]: true },
				{ attribute: 'active', comparator: 'ne', value: false, [WHOLE_NULL]: true },
			],
			operator: 'and',
		});
	});

	it('!= pushes its not-null guard when the index CAN serve nulls (indexNulls)', async () => {
		const boolTable = makeMockTable({
			primaryKey: 'id',
			attributes: [
				{ name: 'id', indexed: true },
				{ name: 'active', type: 'Boolean', indexed: true, indexNulls: true },
			],
			rows: [
				{ id: 1, active: true },
				{ id: 2, active: false },
				{ id: 3, active: true },
				{ id: 4, active: null },
			],
		});
		binder._setDatabasesLoader(() => ({ dev: { user: boolTable } }));
		const data = await runSql("SELECT id FROM dev.user WHERE id > 0 AND active != 'false'");
		assert.deepStrictEqual(data.map((r) => r.id).sort(), [1, 3]);
		const activeCond = boolTable._lastTarget.conditions.find((c) => c.conditions);
		assert.deepStrictEqual(activeCond, {
			conditions: [
				{ attribute: 'active', comparator: 'ne', value: 'false', [WHOLE_NULL]: true },
				{ attribute: 'active', comparator: 'ne', value: false, [WHOLE_NULL]: true },
				{ attribute: 'active', comparator: 'ne', value: null, [WHOLE_NULL]: true },
			],
			operator: 'and',
		});
	});

	it('answers IS NOT NULL itself, the same as NOT (… IS NULL), instead of falling back', async () => {
		const nullableTable = makeMockTable({
			primaryKey: 'id',
			attributes: [
				{ name: 'id', indexed: true },
				{ name: 'b', type: 'Int', indexed: true, indexNulls: true },
			],
			rows: [
				{ id: 1, b: 1 },
				{ id: 2, b: null },
			],
		});
		binder._setDatabasesLoader(() => ({ dev: { user: nullableTable } }));
		for (const where of ['b IS NOT NULL', 'NOT (b IS NULL)']) {
			const data = await runSql(`SELECT id FROM dev.user WHERE id > 0 AND ${where}`);
			assert.deepStrictEqual(
				data.map((r) => r.id),
				[1]
			);
			assert.deepStrictEqual(
				nullableTable._lastTarget.conditions.find((c) => c.attribute === 'b'),
				{ attribute: 'b', comparator: 'ne', value: null, [WHOLE_NULL]: true },
				where
			);
		}
	});

	it('= with a quoted number stays strict (no numeric coercion, unlike IN)', async () => {
		// Legacy returns nothing for `age = '30'` (numeric column, quoted literal);
		// the new engine must too — the boolean expansion must not loosen numeric `=`.
		const data = await runSql("SELECT name FROM dev.user WHERE age = '30'");
		assert.deepStrictEqual(data, []);
		assert.deepStrictEqual(mockTable._lastTarget.conditions, [{ attribute: 'age', comparator: 'equals', value: '30' }]);
	});

	it('BETWEEN maps to between comparator', async () => {
		const data = await runSql('SELECT name FROM dev.user WHERE age BETWEEN 30 AND 40');
		const names = data.map((r) => r.name).sort();
		assert.deepStrictEqual(names, ['alice', 'carol', 'dave']);
		assert.deepStrictEqual(mockTable._lastTarget.conditions[0], {
			attribute: 'age',
			comparator: 'between',
			value: [30, 40],
		});
	});

	it('LIKE prefix maps to starts_with', async () => {
		const data = await runSql("SELECT name FROM dev.user WHERE name LIKE 'a%'");
		const names = data.map((r) => r.name).sort();
		assert.deepStrictEqual(names, ['alice']);
		assert.deepStrictEqual(mockTable._lastTarget.conditions[0], {
			attribute: 'name',
			comparator: 'starts_with',
			value: 'a',
		});
	});

	// ends_with / contains can't be served by an index (suffix/substring → full
	// scan), so they must be combined with an index-driving condition; standalone
	// they are rejected (see below). Here `id > 0` drives the scan and the LIKE
	// rides along as a pushed filter.
	it('LIKE suffix maps to ends_with (combined with an index driver)', async () => {
		const data = await runSql("SELECT name FROM dev.user WHERE id > 0 AND name LIKE '%e'");
		const names = data.map((r) => r.name).sort();
		assert.deepStrictEqual(names, ['alice', 'dave']);
		const comparators = mockTable._lastTarget.conditions.map((c) => c.comparator);
		assert.ok(comparators.includes('ends_with'));
	});

	it('LIKE both ends maps to contains (combined with an index driver)', async () => {
		const data = await runSql("SELECT name FROM dev.user WHERE id > 0 AND name LIKE '%a%'");
		const names = data.map((r) => r.name).sort();
		assert.deepStrictEqual(names, ['alice', 'carol', 'dave']);
		const comparators = mockTable._lastTarget.conditions.map((c) => c.comparator);
		assert.ok(comparators.includes('contains'));
	});

	it('rejects a standalone ends_with/contains even on an indexed attribute (full scan)', async () => {
		// `name` is indexed, but suffix/substring match can't seek the index, so
		// Table.search would 403; the engine must reject (→ legacy fallback) instead.
		await assert.rejects(() => runSql("SELECT name FROM dev.user WHERE name LIKE '%e'"), EngineUnsupportedError);
		await assert.rejects(() => runSql("SELECT name FROM dev.user WHERE name LIKE '%a%'"), EngineUnsupportedError);
	});

	it('ORDER BY indexed column pushes sort to Table.search', async () => {
		const data = await runSql('SELECT name FROM dev.user WHERE age > 0 ORDER BY age DESC');
		assert.deepStrictEqual(
			data.map((r) => r.name),
			['carol', 'dave', 'alice', 'bob']
		);
		assert.deepStrictEqual(mockTable._lastTarget.sort, { attribute: 'age', descending: true });
	});

	it('LIMIT and OFFSET get pushed to Table.search', async () => {
		const data = await runSql('SELECT name FROM dev.user WHERE age > 0 ORDER BY age LIMIT 2 OFFSET 1');
		assert.deepStrictEqual(
			data.map((r) => r.name),
			['alice', 'dave']
		);
		assert.strictEqual(mockTable._lastTarget.limit, 2);
		assert.strictEqual(mockTable._lastTarget.offset, 1);
	});

	it('TOP n behaves like LIMIT n and pushes to Table.search', async () => {
		// `SELECT TOP n` is AlaSQL's SQL-Server spelling of LIMIT; previously it was
		// silently dropped, returning every row instead of n (and never falling back).
		const data = await runSql('SELECT TOP 2 name FROM dev.user WHERE age > 0 ORDER BY age');
		assert.deepStrictEqual(
			data.map((r) => r.name),
			['bob', 'alice']
		);
		assert.strictEqual(mockTable._lastTarget.limit, 2);
	});

	it('rejects TOP combined with LIMIT as ambiguous (→ legacy fallback)', async () => {
		await assert.rejects(
			() => runSql('SELECT TOP 2 name FROM dev.user WHERE age > 0 ORDER BY age LIMIT 3'),
			EngineUnsupportedError
		);
	});

	it('floors a fractional LIMIT/OFFSET to match legacy truncation', async () => {
		// AlaSQL parses `LIMIT 2.9`/`OFFSET 1.9` verbatim; legacy truncates them (2 rows,
		// skip 1). PhysicalLimit's `yielded >= cap` check would instead over-yield (3 rows)
		// on a fractional cap, so the normalizer floors both.
		const data = await runSql('SELECT name FROM dev.user WHERE age > 0 ORDER BY age LIMIT 2.9 OFFSET 1.9');
		assert.deepStrictEqual(
			data.map((r) => r.name),
			['alice', 'dave']
		);
		assert.strictEqual(mockTable._lastTarget.limit, 2);
		assert.strictEqual(mockTable._lastTarget.offset, 1);
	});

	it('rejects TOP … PERCENT (fraction, not a count → legacy fallback)', async () => {
		// AlaSQL sets top.value=50 and percent=true; mapping it to limit=50 would return
		// all rows instead of 50% of them. Defer to legacy until percentage limiting exists.
		await assert.rejects(
			() => runSql('SELECT TOP 50 PERCENT name FROM dev.user WHERE age > 0 ORDER BY age'),
			EngineUnsupportedError
		);
	});

	it('rejects a LIMIT/TOP of 0 (legacy treats 0 as "no limit" → all rows)', async () => {
		// Legacy AlaSQL returns ALL rows for `LIMIT 0`/`TOP 0`; the new engine would return
		// none. Defer to legacy so `auto` mode stays identical.
		await assert.rejects(() => runSql('SELECT name FROM dev.user WHERE age > 0 LIMIT 0'), EngineUnsupportedError);
		await assert.rejects(() => runSql('SELECT TOP 0 name FROM dev.user WHERE age > 0'), EngineUnsupportedError);
	});

	it('rejects a row count past legacy 32-bit coercion (→ legacy fallback)', async () => {
		// Legacy coerces counts >= 2^31 to 32 bits (`LIMIT 2^32` returns none, huge OFFSET
		// wraps to 0); the new engine would apply them literally. Defer to legacy.
		await assert.rejects(
			() => runSql('SELECT name FROM dev.user WHERE age > 0 LIMIT 4294967296'),
			EngineUnsupportedError
		);
	});

	it('defers a present-but-unreadable LIMIT rather than silently dropping it', () => {
		// Unreachable via SQL today (AlaSQL only accepts a numeric literal here), so this
		// exercises the invariant at the AST level: a LIMIT clause that is present but not a
		// static number must fall back, never return all rows unbounded.
		const ast = {
			from: [{ databaseid: 'dev', tableid: 'user' }],
			columns: [{ columnid: '*' }],
			limit: { value: null },
		};
		assert.throws(() => normalizeStatement(ast, 'select'), EngineUnsupportedError);
	});

	it('does NOT push LIMIT into the scan when a residual filter remains', async () => {
		// `id > 0` is index-served, but `UPPER(city) = 'AUSTIN'` is a residual applied
		// after the scan. Pushing the limit into Table.search would cap rows *before*
		// the residual runs — silent under-fetch (here 0 rows instead of 1). The limit
		// must stay above the residual filter.
		const data = await runSql("SELECT name FROM dev.user WHERE id > 0 AND UPPER(city) = 'AUSTIN' LIMIT 1");
		assert.strictEqual(data.length, 1);
		assert.strictEqual(data[0].name, 'bob');
		assert.strictEqual(mockTable._lastTarget.limit, undefined);
	});

	it('serves a no-WHERE ORDER BY on the PRIMARY KEY via index order (D-219)', async () => {
		// A sort on the primary key drives the scan through the index's natural order —
		// Table.search flags it needFullScan, so the scan must run with allowFullScan:true
		// and push the sort (no separate in-memory sort).
		await runSql('SELECT name FROM dev.user ORDER BY id LIMIT 2');
		assert.strictEqual(mockTable._lastTarget.allowFullScan, true);
		assert.deepStrictEqual(mockTable._lastTarget.sort, { attribute: 'id', descending: false });
		assert.strictEqual(mockTable._lastTarget.limit, 2);
		assert.strictEqual(mockTable._lastTarget.conditions, undefined);
	});

	it('rejects a no-WHERE ORDER BY on a NON-PK indexed attribute (index order != legacy sort)', async () => {
		// `name` is indexed but not the PK: a secondary index diverges from legacy's
		// stable full-scan sort — a DESC sort reverses within-value ties (primary-key
		// DESC vs legacy's primary-key ASC) and the index omits null-valued rows. Only
		// the PK's ordered scan matches legacy, so a non-PK sort must fall back (D-219).
		await assert.rejects(() => runSql('SELECT name FROM dev.user ORDER BY name'), EngineUnsupportedError);
		await assert.rejects(() => runSql('SELECT name FROM dev.user ORDER BY name DESC LIMIT 2'), EngineUnsupportedError);
	});

	it('rejects a no-WHERE ORDER BY on an UNINDEXED attribute (no index to order by)', async () => {
		// `city` is not indexed, so there is no index order to stream — must fall back.
		await assert.rejects(() => runSql('SELECT name FROM dev.user ORDER BY city'), EngineUnsupportedError);
	});

	it('rejects unindexed-only WHERE without allowFullScan', async () => {
		await assert.rejects(() => runSql("SELECT * FROM dev.user WHERE city = 'denver'"), EngineUnsupportedError);
	});

	it('rejects GROUP BY aggregate with no usable index condition (allowFullScan=false)', async () => {
		await assert.rejects(() => runSql('SELECT city, COUNT(*) FROM dev.user GROUP BY city'), EngineUnsupportedError);
	});

	it('residual filter applies in-memory when condition cannot be pushed', async () => {
		const data = await runSql("SELECT name FROM dev.user WHERE id > 0 AND UPPER(name) = 'BOB'");
		assert.deepStrictEqual(
			data.map((r) => r.name),
			['bob']
		);
	});

	it('NOT IN excludes NULL rows (IS NOT NULL guard, legacy 3VL parity)', async () => {
		const table = makeMockTable({
			primaryKey: 'id',
			attributes: [
				{ name: 'id', indexed: true },
				{ name: 'age', indexed: true },
			],
			rows: [
				{ id: 1, age: 30 },
				{ id: 2, age: 25 },
				{ id: 3, age: null }, // NULL: excluded by NOT IN under SQL 3VL
			],
		});
		binder._setDatabasesLoader(() => ({ dev: { user: table } }));
		// `age NOT IN (25)` ANDed with an indexed conjunct runs on the new engine (no
		// fallback). A NULL age yields UNKNOWN → excluded, matching legacy AlaSQL —
		// without the guard the new engine would return id 3 (silent divergence).
		const data = await runSql('SELECT id FROM dev.user WHERE id > 0 AND age NOT IN (25)');
		assert.deepStrictEqual(data.map((r) => r.id).sort(), [1]);
	});

	// PhysicalIndexScan's safety net: validateScannable predicts what Table.search
	// accepts, but if the prediction is ever wrong, search throws a capability-shaped
	// ClientError/IndexRebuildingError at runtime — past the router's fallback catch.
	// The scan converts those to EngineUnsupportedError so 'auto' still falls back to
	// legacy instead of leaking the raw error. (Results are materialized before
	// delivery, so no partial rows have been sent when the conversion fires.)
	function makeThrowingTable(error) {
		const table = makeMockTable({ primaryKey: 'id', attributes: [{ name: 'id', indexed: true }], rows: [] });
		table.search = async function* () {
			yield Promise.reject(error);
		};
		binder._setDatabasesLoader(() => ({ dev: { user: table } }));
	}

	it('converts a search() ClientError to EngineUnsupportedError (→ fallback)', async () => {
		makeThrowingTable(new ClientError('search rejected', 403));
		await assert.rejects(() => runSql('SELECT id FROM dev.user WHERE id = 1'), EngineUnsupportedError);
	});

	it('converts a search() IndexRebuildingError to EngineUnsupportedError (→ fallback)', async () => {
		makeThrowingTable(new IndexRebuildingError('index rebuilding'));
		await assert.rejects(() => runSql('SELECT id FROM dev.user WHERE id = 1'), EngineUnsupportedError);
	});

	it('does NOT convert an unexpected (non-capability) search() error — it propagates', async () => {
		// Only the capability-shaped errors are converted; a generic failure must
		// surface as itself so a real bug is not silently masked as a fallback.
		makeThrowingTable(new TypeError('unexpected boom'));
		await assert.rejects(() => runSql('SELECT id FROM dev.user WHERE id = 1'), TypeError);
	});

	it("'auto' falls back to legacy when search() throws a ClientError", async () => {
		makeThrowingTable(new ClientError('search rejected', 403));
		process.env.HARPER_SQL_ENGINE = 'auto';
		const parsed = parseSql('SELECT id FROM dev.user WHERE id = 1');
		const data = await new Promise((resolve, reject) => {
			router.route(
				{
					variant: 'select',
					jsonMessage: { hdb_user: { username: 'test' }, bypass_auth: true },
					statement: parsed.statements[0],
					legacy: (_stmt, cb) => cb(null, [{ id: 'from-legacy' }]),
				},
				(err, result) => (err ? reject(err) : resolve(result))
			);
		});
		assert.deepStrictEqual(data, [{ id: 'from-legacy' }]);
	});

	it('normalizes parenthesized NOT predicates to match unparenthesized forms and exclude NULLs (#1397)', async () => {
		const table = makeMockTable({
			primaryKey: 'id',
			attributes: [
				{ name: 'id', indexed: true },
				{ name: 'name', type: 'String', indexed: true, indexNulls: true },
				{ name: 'age', type: 'Int', indexed: true, indexNulls: true },
			],
			rows: [
				{ id: 1, name: 'alice', age: 30 },
				{ id: 2, name: 'bob', age: 25 },
				{ id: 3, name: 'alice', age: 25 },
				{ id: 4, name: null, age: null },
				{ id: 5, name: 'alice', age: null },
				{ id: 6, name: 'bob', age: null },
				{ id: 7, name: 'bob', age: 30 },
			],
		});
		binder._setDatabasesLoader(() => ({ dev: { user: table } }));

		const pairs = [
			[
				"SELECT id FROM dev.user WHERE NOT (name = 'alice')",
				"SELECT id FROM dev.user WHERE NOT name = 'alice'",
				[2, 6, 7],
			],
			[
				"SELECT id FROM dev.user WHERE name = 'alice' AND NOT (age = 25)",
				"SELECT id FROM dev.user WHERE name = 'alice' AND NOT age = 25",
				[1],
			],
			[
				"SELECT id FROM dev.user WHERE NOT (name = 'alice' OR age = 25)",
				"SELECT id FROM dev.user WHERE NOT name = 'alice' AND NOT age = 25",
				[7],
			],
			[
				"SELECT id FROM dev.user WHERE NOT (name = 'alice' AND age = 30)",
				"SELECT id FROM dev.user WHERE NOT name = 'alice' OR NOT age = 30",
				[2, 3, 6, 7],
			],
			[
				"SELECT id FROM dev.user WHERE NOT (NOT (name = 'alice'))",
				"SELECT id FROM dev.user WHERE name = 'alice'",
				[1, 3, 5],
			],
			[
				"SELECT id FROM dev.user WHERE NOT (name = 'alice' AND (age = 25 OR age > 28))",
				"SELECT id FROM dev.user WHERE NOT name = 'alice' OR NOT age = 25 AND NOT age > 28",
				[2, 6, 7],
			],
		];

		for (const [parenSql, unparenSql, expectedIds] of pairs) {
			const unparenRows = await runSql(unparenSql);
			const unparenTarget = table._lastTarget;
			const parenRows = await runSql(parenSql);
			const parenTarget = table._lastTarget;
			assert.deepStrictEqual(unparenRows.map((r) => r.id).sort(), expectedIds, unparenSql);
			assert.deepStrictEqual(parenRows.map((r) => r.id).sort(), expectedIds, parenSql);
			assert.deepStrictEqual(parenTarget.conditions, unparenTarget.conditions, parenSql);
		}

		const orders = makeMockTable({
			primaryKey: 'id',
			attributes: [
				{ name: 'id', indexed: true },
				{ name: 'userId', indexed: true },
				{ name: 'amount', indexed: true, indexNulls: true },
			],
			rows: [
				{ id: 101, userId: 1, amount: 20 },
				{ id: 102, userId: 2, amount: 10 },
				{ id: 103, userId: 2, amount: 30 },
				{ id: 104, userId: 6, amount: null },
			],
		});
		binder._setDatabasesLoader(() => ({ dev: { user: table, orders } }));
		const joinParen = await runSql(
			"SELECT o.id FROM dev.user u INNER JOIN dev.orders o ON u.id = o.userId WHERE NOT (u.name = 'alice' OR o.amount = 10)"
		);
		const joinUnparen = await runSql(
			"SELECT o.id FROM dev.user u INNER JOIN dev.orders o ON u.id = o.userId WHERE NOT u.name = 'alice' AND NOT o.amount = 10"
		);
		assert.deepStrictEqual(joinParen, [{ id: 103 }]);
		assert.deepStrictEqual(joinParen, joinUnparen);
	});

	it('preserves truthy coercion on double negation of non-boolean operands (NOT (NOT col), NOT NOT col)', async () => {
		const table = makeMockTable({
			primaryKey: 'id',
			attributes: [
				{ name: 'id', indexed: true },
				{ name: 'name', indexed: true },
				{ name: 'age', indexed: true },
			],
			rows: [
				{ id: 1, name: 'alice', age: 30 },
				{ id: 2, name: 'bob', age: 0 },
				{ id: 3, name: '', age: null },
			],
		});
		binder._setDatabasesLoader(() => ({ dev: { user: table } }));

		const parenAge = await runSql('SELECT id FROM dev.user WHERE id > 0 AND NOT (NOT age)');
		const unparenAge = await runSql('SELECT id FROM dev.user WHERE id > 0 AND NOT NOT age');
		assert.deepStrictEqual(parenAge, [{ id: 1 }]);
		assert.deepStrictEqual(unparenAge, [{ id: 1 }]);

		const parenName = await runSql('SELECT id FROM dev.user WHERE id > 0 AND NOT (NOT name)');
		assert.deepStrictEqual(parenName.map((r) => r.id).sort(), [1, 2]);
	});

	it('handles parenthesized expressions in projections, JOIN ON, HAVING, ORDER BY, and AND-in-OR WHERE', async () => {
		const table = makeMockTable({
			primaryKey: 'id',
			attributes: [
				{ name: 'id', indexed: true },
				{ name: 'name', indexed: true },
				{ name: 'age', indexed: true },
			],
			rows: [
				{ id: 1, name: 'alice', age: 30 },
				{ id: 2, name: 'bob', age: 25 },
				{ id: 3, name: 'alice', age: 25 },
			],
		});
		const orders = makeMockTable({
			primaryKey: 'id',
			attributes: [
				{ name: 'id', indexed: true },
				{ name: 'userId', indexed: true },
				{ name: 'amount', indexed: true },
			],
			rows: [
				{ id: 101, userId: 1, amount: 20 },
				{ id: 102, userId: 2, amount: 50 },
			],
		});
		binder._setDatabasesLoader(() => ({ dev: { user: table, orders } }));

		const projected = await runSql('SELECT id, (age + 5) * 2 AS computed FROM dev.user WHERE id = 1');
		assert.deepStrictEqual(projected, [{ id: 1, computed: 70 }]);

		const groupedAnd = await runSql("SELECT id FROM dev.user WHERE (name = 'alice' OR name = 'bob') AND age = 25");
		assert.deepStrictEqual(groupedAnd.map((r) => r.id).sort(), [2, 3]);

		const andInsideOr = await runSql("SELECT id FROM dev.user WHERE name = 'bob' OR name = 'alice' AND age = 25");
		assert.deepStrictEqual(andInsideOr.map((r) => r.id).sort(), [2, 3]);
		assert.strictEqual(table._lastTarget.conditions[0].operator, 'or');
		assert.strictEqual(table._lastTarget.conditions[0].conditions[1].operator, 'and');

		const joined = await runSql(
			'SELECT o.id FROM dev.user u INNER JOIN dev.orders o ON (u.id = o.userId) WHERE (u.id > 0) ORDER BY (o.amount - u.id) DESC'
		);
		assert.deepStrictEqual(joined, [{ id: 102 }, { id: 101 }]);

		const having = await runSql(
			'SELECT name, COUNT(*) AS cnt FROM dev.user WHERE id > 0 GROUP BY name HAVING (COUNT(*) > 1)'
		);
		assert.deepStrictEqual(having, [{ name: 'alice', cnt: 2 }]);
	});

	it('rejects lone unindexed NOT predicate (both unparenthesized and parenthesized) with no usable index condition', async () => {
		await assert.rejects(
			() => runSql("SELECT id FROM dev.user WHERE NOT city = 'denver'"),
			(err) => err instanceof EngineUnsupportedError && /no usable index condition/.test(err.message)
		);
		await assert.rejects(
			() => runSql("SELECT id FROM dev.user WHERE NOT (city = 'denver')"),
			(err) => err instanceof EngineUnsupportedError && /no usable index condition/.test(err.message)
		);
	});
});

describe('sqlEngine LIKE … ESCAPE through the pipeline (#3878)', () => {
	const IPS = ['t_0', 'tx0', 't!x0', 't!_0', 't0%', 't0!z', 't0a'];
	let originalEngine;
	let table;

	beforeEach(() => {
		originalEngine = process.env.HARPER_SQL_ENGINE;
		process.env.HARPER_SQL_ENGINE = 'new';
		table = makeMockTable({
			primaryKey: 'id',
			attributes: [
				{ name: 'id', indexed: true },
				{ name: 'ip', type: 'String', indexed: true },
				{ name: 'note', indexed: false },
			],
			rows: IPS.map((ip, i) => ({ id: i + 1, ip, note: ip })),
		});
		binder._setDatabasesLoader(() => ({ dev: { addr: table } }));
	});

	afterEach(() => {
		if (originalEngine === undefined) delete process.env.HARPER_SQL_ENGINE;
		else process.env.HARPER_SQL_ENGINE = originalEngine;
		binder._setDatabasesLoader(null);
	});

	const ips = (rows) => rows.map((r) => r.ip).sort();

	it('pushes the unescaped literal as the index condition', async () => {
		assert.deepStrictEqual(ips(await runSql("SELECT ip FROM dev.addr WHERE ip LIKE 't0!%' ESCAPE '!'")), ['t0%']);
		assert.deepStrictEqual(table._lastTarget.conditions[0], { attribute: 'ip', comparator: 'equals', value: 't0%' });
		assert.deepStrictEqual(ips(await runSql("SELECT ip FROM dev.addr WHERE ip LIKE 't!_%' ESCAPE '!'")), ['t_0']);
		assert.deepStrictEqual(table._lastTarget.conditions[0], {
			attribute: 'ip',
			comparator: 'starts_with',
			value: 't_',
		});
		assert.deepStrictEqual(ips(await runSql("SELECT ip FROM dev.addr WHERE ip LIKE 't0%'")), ['t0!z', 't0%', 't0a']);
	});

	it('evaluates an escaped pattern that has no index shape as a residual filter', async () => {
		const rows = await runSql("SELECT ip FROM dev.addr WHERE id > 0 AND note LIKE 't!!_0' ESCAPE '!'");
		assert.deepStrictEqual(ips(rows), ['t!_0', 't!x0']);
		const notLike = await runSql("SELECT ip FROM dev.addr WHERE id > 0 AND note NOT LIKE '%!%' ESCAPE '!'");
		assert.deepStrictEqual(ips(notLike), ['t!_0', 't!x0', 't0!z', 't0a', 't_0', 'tx0']);
	});

	it('rejects a malformed pattern with a client error instead of falling back to legacy', async () => {
		process.env.HARPER_SQL_ENGINE = 'auto';
		for (const sql of [
			"SELECT ip FROM dev.addr WHERE note LIKE 't0!' ESCAPE '!'",
			"SELECT ip FROM dev.addr WHERE note LIKE 't0!%' ESCAPE '!!'",
		]) {
			await assert.rejects(
				() => runSql(sql),
				(err) => err instanceof ClientError && !(err instanceof EngineUnsupportedError),
				sql
			);
		}
	});
});
