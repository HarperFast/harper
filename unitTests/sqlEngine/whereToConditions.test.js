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
const { WHOLE_NULL } = require('#src/resources/search');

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
			{ name: 'status', type: 'String', indexed: true },
			{ name: 'b', type: 'Int', indexed: true, indexNulls: true },
			{ name: 'sparse', type: 'Int', indexed: true, indexNulls: false },
		];
		const isNull = (name) => ({ kind: 'isNull', expr: col(name), negated: false });
		const isNullCondition = { attribute: 'b', comparator: 'ne', value: null, negated: true, [WHOLE_NULL]: true };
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
		assert.deepStrictEqual(notNull.conditions, [{ attribute: 'b', comparator: 'ne', value: null, [WHOLE_NULL]: true }]);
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
		{ name: 'id', type: 'ID', indexed: true, isPrimaryKey: true },
		{ name: 'val', indexed: true, indexNulls: true },
		{ name: 'tags', type: 'array', indexed: true, indexNulls: true },
		{ name: 'sparse', type: 'Any', indexed: true, indexNulls: false },
		{ name: 'name', type: 'String', indexed: true, indexNulls: true },
		{ name: 'upper', type: 'String', indexed: true, indexNulls: true, computed: true },
		{ name: 'computedAny', type: 'Any', indexed: true, indexNulls: true, computed: true },
	];
	const driver = binop('=', 'grp', 'g');
	const and = (...args) => ({ kind: 'logical', op: 'and', args });
	const or = (...args) => ({ kind: 'logical', op: 'or', args });
	const isNull = (name, negated = false) => ({ kind: 'isNull', expr: col(name), negated });
	const notIn = (name, ...values) => ({ kind: 'in', expr: col(name), list: values.map(lit), negated: true });
	const ne = (attribute, value) => ({ attribute, comparator: 'ne', value, [WHOLE_NULL]: true });
	const pushedDriver = { attribute: 'grp', comparator: 'equals', value: 'g' };

	it('marks every ne condition it pushes on the column', () => {
		const { conditions, residual } = whereToConditions(
			and(driver, isNull('val'), isNull('val', true), binop('!=', 'val', 'true'), notIn('val', 'x', 5)),
			attrs
		);
		assert.strictEqual(residual, undefined);
		assert.deepStrictEqual(conditions, [
			pushedDriver,
			{ ...ne('val', null), negated: true },
			ne('val', null),
			{ conditions: [ne('val', 'true'), ne('val', true), ne('val', null)], operator: 'and' },
			{ conditions: [ne('val', 'x'), ne('val', 5), ne('val', '5'), ne('val', null)], operator: 'and' },
		]);
	});

	it('marks the ne leaves of an OR and leaves its other leaves as they were', () => {
		const { conditions, residual } = whereToConditions(
			and(driver, or(isNull('val'), binop('=', 'val', 'x'), binop('=', 'name', 'n'))),
			attrs
		);
		assert.strictEqual(residual, undefined);
		assert.deepStrictEqual(conditions[1], {
			conditions: [
				{ ...ne('val', null), negated: true },
				{ attribute: 'val', comparator: 'equals', value: 'x' },
				{ attribute: 'name', comparator: 'equals', value: 'n' },
			],
			operator: 'or',
		});
	});

	it('drives a statement with IS NOT NULL on the column, but not from an index range', () => {
		const { conditions } = whereToConditions(isNull('val', true), attrs);
		assert.deepStrictEqual(conditions, [ne('val', null)]);
		assert.strictEqual(conditionUsesIndex(conditions[0], attrs), true);
		assert.strictEqual(conditionUsesIndex(conditions[0], attrs, true), false);
		assert.strictEqual(conditionIsPushable(conditions[0], attrs), true);
		const pkNotNull = whereToConditions(isNull('id', true), attrs);
		assert.deepStrictEqual(pkNotNull.conditions, []);
		assert.deepStrictEqual(pkNotNull.residual, isNull('id', true));
		const scalar = whereToConditions(isNull('name', true), attrs).conditions[0];
		assert.strictEqual(conditionUsesIndex(scalar, attrs), true);
		assert.strictEqual(conditionUsesIndex(scalar, attrs, true), false);
		const excluded = whereToConditions(notIn('val', 'x'), attrs).conditions[0];
		assert.strictEqual(conditionUsesIndex(excluded, attrs), true);
		assert.strictEqual(conditionUsesIndex(excluded, attrs, true), false);
		const isNullCondition = whereToConditions(isNull('val'), attrs).conditions[0];
		assert.strictEqual(conditionUsesIndex(isNullCondition, attrs), false);
	});

	it('keeps the null guard of an index without null entries in the row filter', () => {
		const { conditions, residual } = whereToConditions(and(driver, binop('!=', 'sparse', 'x')), attrs);
		assert.deepStrictEqual(conditions, [pushedDriver, ne('sparse', 'x')]);
		assert.deepStrictEqual(residual, isNull('sparse', true));
	});

	it('marks a list and leaves the primary key unmarked', () => {
		const { conditions } = whereToConditions(and(isNull('tags', true), binop('!=', 'id', 'x')), attrs);
		assert.deepStrictEqual(conditions[0], ne('tags', null));
		assert.deepStrictEqual(conditions[1], { attribute: 'id', comparator: 'ne', value: 'x' });
	});

	it('marks with a symbol, which no request body can carry', () => {
		const [condition] = whereToConditions(isNull('val', true), attrs).conditions;
		assert.strictEqual(condition[WHOLE_NULL], true);
		assert.strictEqual(JSON.stringify(condition), '{"attribute":"val","comparator":"ne","value":null}');
	});

	it('marks scalar columns too, leaving only the primary key and scalar computed columns unmarked', () => {
		const { conditions } = whereToConditions(
			and(
				driver,
				isNull('name'),
				isNull('name', true),
				binop('!=', 'name', 'x'),
				binop('!=', 'id', 'x'),
				isNull('upper', true),
				isNull('computedAny', true)
			),
			attrs
		);
		assert.deepStrictEqual(conditions.slice(1), [
			{ ...ne('name', null), negated: true },
			ne('name', null),
			{
				conditions: [ne('name', 'x'), ne('name', null)],
				operator: 'and',
			},
			{ attribute: 'id', comparator: 'ne', value: 'x' },
			{ attribute: 'upper', comparator: 'ne', value: null },
			ne('computedAny', null),
		]);
		assert.strictEqual(conditionUsesIndex(conditions[5], attrs, true), true);
		assert.strictEqual(conditionUsesIndex(conditions[6], attrs, true), false);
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
