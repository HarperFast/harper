'use strict';

/**
 * Index-awareness in whereToConditions: a conjunct on an unindexed attribute
 * must be left as a residual (post-scan Filter), NOT pushed into the Resource
 * API condition tree — otherwise Table.search calls searchByIndex on the
 * unindexed attribute and throws "…is not indexed" at runtime. Regression guard
 * for mixed indexed/unindexed WHERE (e.g. `WHERE status = 'active' AND
 * createdAt < X`), which the bulk-conditional-mutation integration test
 * exercises end-to-end.
 */

const assert = require('assert');
const {
	whereToConditions,
	conditionUsesIndex,
	conditionIsPushable,
} = require('#src/sqlEngine/optimizer/whereToConditions');

const col = (name) => ({ kind: 'column', name });
const lit = (value) => ({ kind: 'literal', value });
const binop = (op, name, v) => ({ kind: 'binop', op, left: col(name), right: lit(v) });
const ATTRS = [
	{ name: 'status', type: 'String', indexed: true },
	{ name: 'createdAt', indexed: false },
];

describe('sqlEngine whereToConditions: index-aware residualization', () => {
	it('residualizes an unindexed conjunct and pushes only the indexed one', () => {
		const pred = { kind: 'logical', op: 'and', args: [binop('=', 'status', 'active'), binop('<', 'createdAt', 123)] };
		const { conditions, residual } = whereToConditions(pred, ATTRS);
		assert.strictEqual(conditions.length, 1);
		assert.strictEqual(conditions[0].attribute, 'status');
		assert.ok(residual, 'unindexed createdAt predicate must be residualized');
		assert.strictEqual(residual.left && residual.left.name, 'createdAt');
	});

	it('pushes nothing when every conjunct is unindexed (→ legacy fallback)', () => {
		const { conditions, residual } = whereToConditions(binop('<', 'createdAt', 123), ATTRS);
		assert.strictEqual(conditions.length, 0);
		assert.ok(residual);
	});

	it('without attributes keeps legacy behavior (push any representable condition)', () => {
		const pred = { kind: 'logical', op: 'and', args: [binop('=', 'status', 'active'), binop('<', 'createdAt', 123)] };
		const { conditions, residual } = whereToConditions(pred);
		assert.strictEqual(conditions.length, 2);
		assert.ok(!residual);
	});

	it('keeps a full-scan comparator on an INDEXED attr pushable (driven by another condition)', () => {
		// `status = 'active' AND status LIKE '%act%'` → contains on the indexed
		// `status` is pushable as a secondary filter; it must NOT be residualized.
		const pred = {
			kind: 'logical',
			op: 'and',
			args: [binop('=', 'status', 'active'), { attribute: 'status', comparator: 'contains', value: 'act' }],
		};
		// Build via a like-shaped node so leafToCondition produces the contains form.
		const likePred = {
			kind: 'logical',
			op: 'and',
			args: [
				binop('=', 'status', 'active'),
				{ kind: 'like', expr: col('status'), pattern: lit('%act%'), negated: false },
			],
		};
		const { conditions, residual } = whereToConditions(likePred, ATTRS);
		assert.strictEqual(conditions.length, 2, 'both conditions on indexed status are pushed');
		assert.ok(!residual, 'nothing residualized for all-indexed conditions');
		assert.ok(pred); // (documents the equivalent condition shape)
	});

	it('pushes IS NULL as a filter-only condition, since no index holds an omitted attribute', () => {
		const attrs = [
			{ name: 'status', indexed: true },
			{ name: 'b', indexed: true, indexNulls: true },
			{ name: 'sparse', indexed: true, indexNulls: false },
		];
		const isNull = (name) => ({ kind: 'isNull', expr: col(name), negated: false });
		const isNullCondition = { attribute: 'b', comparator: 'ne', value: null, negated: true };
		const pushed = whereToConditions(
			{ kind: 'logical', op: 'and', args: [binop('=', 'status', 'x'), isNull('b')] },
			attrs
		);
		assert.deepStrictEqual(pushed.conditions, [
			{ attribute: 'status', comparator: 'equals', value: 'x' },
			isNullCondition,
		]);
		assert.strictEqual(pushed.residual, undefined);
		assert.strictEqual(conditionUsesIndex(isNullCondition, attrs), false, 'IS NULL can never drive the scan');

		const alone = whereToConditions(isNull('b'), attrs);
		assert.strictEqual(
			alone.conditions.some((condition) => conditionUsesIndex(condition, attrs)),
			false
		);

		const notNull = whereToConditions({ kind: 'isNull', expr: col('b'), negated: true }, attrs);
		assert.deepStrictEqual(notNull.conditions, [{ attribute: 'b', comparator: 'ne', value: null }]);
		assert.strictEqual(conditionUsesIndex(notNull.conditions[0], attrs), true);

		const residual = whereToConditions(isNull('sparse'), attrs);
		assert.deepStrictEqual(residual.conditions, []);
		assert.deepStrictEqual(residual.residual, isNull('sparse'));
	});

	it('conditionUsesIndex (driver): indexed+seekable yes; unindexed or full-scan comparator no', () => {
		assert.strictEqual(conditionUsesIndex({ attribute: 'status', comparator: 'equals', value: 'x' }, ATTRS), true);
		assert.strictEqual(conditionUsesIndex({ attribute: 'createdAt', comparator: 'lt', value: 1 }, ATTRS), false);
		assert.strictEqual(conditionUsesIndex({ attribute: 'status', comparator: 'contains', value: 'x' }, ATTRS), false);
	});

	it('conditionIsPushable (search-safe): indexed yes regardless of comparator; unindexed no', () => {
		assert.strictEqual(conditionIsPushable({ attribute: 'status', comparator: 'contains', value: 'x' }, ATTRS), true);
		assert.strictEqual(conditionIsPushable({ attribute: 'createdAt', comparator: 'lt', value: 1 }, ATTRS), false);
	});
});

describe('sqlEngine whereToConditions: a column that can hold an array or object', () => {
	const attrs = [
		{ name: 'grp', type: 'String', indexed: true },
		{ name: 'val', indexed: true, indexNulls: true, nonScalar: true },
		{ name: 'name', type: 'String', indexed: true, indexNulls: true },
		{ name: 'plain', nonScalar: true, indexed: false },
	];
	const driver = binop('=', 'grp', 'g');
	const and = (...args) => ({ kind: 'logical', op: 'and', args });
	const or = (...args) => ({ kind: 'logical', op: 'or', args });
	const isNull = (name, negated = false) => ({ kind: 'isNull', expr: col(name), negated });
	const notIn = (name, ...values) => ({ kind: 'in', expr: col(name), list: values.map(lit), negated: true });
	const pushedDriver = [{ attribute: 'grp', comparator: 'equals', value: 'g' }];

	it('leaves IS NULL and IS NOT NULL to the row filter', () => {
		for (const leaf of [isNull('val'), isNull('val', true)]) {
			const { conditions, residual } = whereToConditions(and(driver, leaf), attrs);
			assert.deepStrictEqual(conditions, pushedDriver);
			assert.deepStrictEqual(residual, leaf);
		}
	});

	it('leaves != and NOT IN to the row filter, comparing an array by its elements', () => {
		const ne = whereToConditions(and(driver, binop('!=', 'val', 'x')), attrs);
		assert.deepStrictEqual(ne.conditions, pushedDriver);
		assert.deepStrictEqual(ne.residual, { ...binop('!=', 'val', 'x'), byElement: true });

		const list = whereToConditions(and(driver, notIn('val', 'x', 5)), attrs);
		assert.deepStrictEqual(list.conditions, pushedDriver);
		assert.deepStrictEqual(list.residual, { ...notIn('val', 'x', 5), byElement: true });
	});

	it('keeps a quoted boolean matching the stored boolean', () => {
		const ne = whereToConditions(and(driver, binop('!=', 'val', 'true')), attrs);
		assert.deepStrictEqual(
			ne.residual,
			and(
				{ ...binop('!=', 'val', 'true'), byElement: true },
				{ kind: 'binop', op: '!=', left: col('val'), right: { ...lit(true), sqlType: 'boolean' }, byElement: true }
			)
		);
		const reversed = whereToConditions(
			and(driver, { kind: 'binop', op: '<>', left: lit('FALSE'), right: col('val') }),
			attrs
		);
		assert.deepStrictEqual(reversed.residual.args[1], {
			kind: 'binop',
			op: '<>',
			left: { ...lit(false), sqlType: 'boolean' },
			right: col('val'),
			byElement: true,
		});
		const list = whereToConditions(and(driver, notIn('val', 'true', 'x')), attrs);
		assert.deepStrictEqual(list.residual.list, [lit('true'), lit('x'), { ...lit(true), sqlType: 'boolean' }]);
	});

	it('keeps an OR holding such a leaf whole in the row filter', () => {
		const predicate = or(isNull('val'), binop('!=', 'val', 'x'), binop('=', 'name', 'n'));
		const { conditions, residual } = whereToConditions(and(driver, predicate), attrs);
		assert.deepStrictEqual(conditions, pushedDriver);
		assert.deepStrictEqual(
			residual,
			or(isNull('val'), { ...binop('!=', 'val', 'x'), byElement: true }, binop('=', 'name', 'n'))
		);
	});

	it('still pushes = and IN, which match an element as the index does', () => {
		const { conditions, residual } = whereToConditions(and(driver, binop('=', 'val', 'x')), attrs);
		assert.deepStrictEqual(conditions, [...pushedDriver, { attribute: 'val', comparator: 'equals', value: 'x' }]);
		assert.strictEqual(residual, undefined);
	});

	it('does not change a conjunct an unindexed column already kept in the row filter', () => {
		const predicate = or(binop('!=', 'val', 'x'), binop('=', 'plain', 1));
		assert.deepStrictEqual(whereToConditions(and(driver, predicate), attrs).residual, predicate);
		assert.deepStrictEqual(
			whereToConditions(and(driver, binop('!=', 'plain', 'x')), attrs).residual,
			binop('!=', 'plain', 'x')
		);
	});

	it('pushes the same predicates on a scalar column', () => {
		const { conditions, residual } = whereToConditions(
			and(driver, isNull('name'), isNull('name', true), binop('!=', 'name', 'x'), notIn('name', 'x', 'y')),
			attrs
		);
		assert.strictEqual(residual, undefined);
		assert.deepStrictEqual(conditions.slice(1, 3), [
			{ attribute: 'name', comparator: 'ne', value: null, negated: true },
			{ attribute: 'name', comparator: 'ne', value: null },
		]);
		assert.strictEqual(conditions.length, 5);
	});
});

describe('sqlEngine whereToConditions: literal-on-the-left comparisons', () => {
	const PK_ATTRS = [{ name: 'id', indexed: true, isPrimaryKey: true }];
	const litBinop = (op, v, name) => ({ kind: 'binop', op, left: lit(v), right: col(name) });
	it('flips asymmetric comparators (lt<->gt, le<->ge) when the literal is on the left', () => {
		for (const [litOp, colOp, value, expectedComparator] of [
			['<', '>', 5, 'gt'],
			['>', '<', 7, 'lt'],
			['<=', '>=', 5, 'ge'],
			['>=', '<=', 7, 'le'],
			['=', '=', 5, 'equals'],
		]) {
			const litLeft = whereToConditions(litBinop(litOp, value, 'id'), PK_ATTRS);
			const colLeft = whereToConditions(binop(colOp, 'id', value), PK_ATTRS);
			assert.deepStrictEqual(litLeft, colLeft, `${value} ${litOp} id`);
			assert.deepStrictEqual(litLeft.conditions, [{ attribute: 'id', comparator: expectedComparator, value }]);
			assert.strictEqual(litLeft.residual, undefined);
		}
	});
	it('fuses a two-sided PK range when a bound has the literal on the left', () => {
		const pred = { kind: 'logical', op: 'and', args: [litBinop('<=', 5, 'id'), binop('<=', 'id', 7)] };
		const { conditions, residual } = whereToConditions(pred, PK_ATTRS);
		assert.deepStrictEqual(conditions, [{ attribute: 'id', comparator: 'gele', value: [5, 7] }]);
		assert.strictEqual(residual, undefined);
	});
	it('leaves NULL-literal range comparisons residualized regardless of operand order', () => {
		for (const op of ['<', '<=', '>', '>=']) {
			const litLeft = whereToConditions(litBinop(op, null, 'id'), PK_ATTRS);
			assert.deepStrictEqual(litLeft.conditions, []);
			assert.ok(litLeft.residual);
		}
	});
});
