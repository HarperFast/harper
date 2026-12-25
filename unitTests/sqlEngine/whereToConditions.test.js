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
const { compilePredicate } = require('#src/sqlEngine/expressions/compile');
const { STRING_CHECK, WHOLE_NULL } = require('#src/resources/search');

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
		{ name: 'id', type: 'ID', indexed: true, isPrimaryKey: true },
		{ name: 'val', indexed: true, indexNulls: true },
		{ name: 'tags', type: 'array', indexed: true, indexNulls: true },
		{ name: 'sparse', type: 'Any', indexed: true, indexNulls: false },
		{ name: 'name', type: 'String', indexed: true, indexNulls: true },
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
		const scalar = { attribute: 'name', comparator: 'ne', value: null };
		assert.strictEqual(conditionUsesIndex(scalar, attrs, true), true);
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

	it('leaves a scalar column unmarked', () => {
		const { conditions } = whereToConditions(
			and(driver, isNull('name'), isNull('name', true), binop('!=', 'name', 'x')),
			attrs
		);
		assert.deepStrictEqual(conditions.slice(1), [
			{ attribute: 'name', comparator: 'ne', value: null, negated: true },
			{ attribute: 'name', comparator: 'ne', value: null },
			{
				conditions: [
					{ attribute: 'name', comparator: 'ne', value: 'x' },
					{ attribute: 'name', comparator: 'ne', value: null },
				],
				operator: 'and',
			},
		]);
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

describe('sqlEngine whereToConditions: date text in the row filter', () => {
	const MIDNIGHT = Date.UTC(2025, 0, 1);
	const COLUMNS = [
		{ name: 'at', indexed: false },
		{ name: 'any', type: 'Any', indexed: false },
		{ name: 'count', type: 'Int', indexed: false },
		{ name: 'day', type: 'String', indexed: false },
		{ name: 'made', type: 'Date', indexed: false },
		{ name: 'tags', type: 'array', elementType: 'Any', indexed: false },
	];
	const residual = (predicate, attributes = COLUMNS) => whereToConditions(predicate, attributes).residual;

	it('reads a stored number, bigint or Date by time and a string as text on an untyped column', () => {
		for (const name of ['at', 'any', 'undeclared']) {
			const passes = compilePredicate(residual(binop('<', name, '2025-01-01')));
			for (const value of [MIDNIGHT - 1, BigInt(MIDNIGHT - 1), new Date(MIDNIGHT - 1), '2024-12-31', true])
				assert.strictEqual(passes({ [name]: value }), true, `${name} ${value}`);
			for (const value of [MIDNIGHT, BigInt(MIDNIGHT), new Date(MIDNIGHT), '2025-01-01', NaN, null, undefined])
				assert.strictEqual(passes({ [name]: value }), false, `${name} ${value}`);
		}
	});

	it('reaches a bound under NOT, OR and BETWEEN, and one with the literal on the left', () => {
		const later = { at: MIDNIGHT + 1 };
		const flipped = { kind: 'binop', op: '>', left: lit('2025-01-01'), right: col('at') };
		const range = (negated) => ({ kind: 'between', expr: col('at'), low: lit(5), high: lit('2025-01-01'), negated });
		const not = (arg) => ({ kind: 'logical', op: 'not', args: [arg] });
		const either = { kind: 'logical', op: 'or', args: [flipped, binop('=', 'count', 1)] };
		for (const [predicate, expected] of [
			[flipped, false],
			[not(flipped), true],
			[either, false],
			[range(false), false],
			[range(true), true],
		])
			assert.strictEqual(compilePredicate(residual(predicate))(later), expected, JSON.stringify(predicate));
	});

	it('reads a full ISO date by time beside such a bound, wherever the index takes one of them', () => {
		const zoned = '2025-01-01T00:00:00Z';
		const and = (...args) => ({ kind: 'logical', op: 'and', args });
		const range = { kind: 'between', expr: col('at'), low: lit('2024-06-01'), high: lit(zoned) };
		const unpushable = { kind: 'logical', op: 'or', args: [binop('<', 'at', zoned), binop('=', 'count', 1)] };
		const indexed = COLUMNS.map((column) => (column.name === 'at' ? { ...column, indexed: true } : column));
		for (const predicate of [range, and(binop('>=', 'at', '2024-06-01'), binop('<', 'at', zoned))]) {
			assert.strictEqual(compilePredicate(residual(predicate))({ at: MIDNIGHT + 1 }), false);
			assert.strictEqual(compilePredicate(residual(predicate))({ at: MIDNIGHT - 1 }), true);
		}
		const split = residual(and(binop('>=', 'at', '2024-06-01'), unpushable), indexed);
		assert.strictEqual(compilePredicate(split)({ at: MIDNIGHT + 1 }), false);
	});

	it('reads a full ISO date by time only where such a bound has to hold with it', () => {
		const and = (...args) => ({ kind: 'logical', op: 'and', args });
		const or = (...args) => ({ kind: 'logical', op: 'or', args });
		const ISO = '2025-01-01T00:00:00Z';
		const later = { at: MIDNIGHT + 1, count: 1 };
		const count = binop('=', 'count', 1);
		for (const [predicate, selected] of [
			// another branch leaves it the text order, which puts every number below it
			[or(and(binop('>=', 'at', ISO), count), binop('<', 'at', '2020-01-01')), false],
			[or(and(binop('<', 'at', ISO), count), binop('<', 'at', '2020-01-01')), true],
			[and(binop('>=', 'at', ISO), or(binop('<', 'at', '2020-01-01'), count)), false],
			// both have to hold, so neither side is open
			[
				and(
					{ kind: 'between', expr: col('at'), low: lit('2023-01-01'), high: lit('2024-06-01'), negated: true },
					binop('<', 'at', ISO)
				),
				false,
			],
			[
				and(
					{
						kind: 'between',
						expr: col('at'),
						low: lit('2024-06-01'),
						high: lit('2024-12-01T00:00:00Z'),
						negated: true,
					},
					binop('<=', 'at', ISO)
				),
				false,
			],
			[and(binop('<', 'at', ISO), or(binop('>=', 'at', '2024-06-01'), binop('=', 'count', 2))), false],
			[
				and(
					or(binop('<', 'at', ISO), binop('=', 'count', 2)),
					or(binop('>=', 'at', '2024-06-01'), binop('=', 'count', 2))
				),
				false,
			],
			[and(binop('>=', 'at', '2024-06-01'), or(and(binop('<', 'at', ISO), count), binop('=', 'count', 2))), false],
		])
			assert.strictEqual(compilePredicate(residual(predicate))(later), selected, JSON.stringify(predicate));
	});

	it('reads both ends of a full ISO window the same way beside a lower date in another branch', () => {
		const window = {
			kind: 'between',
			expr: col('at'),
			low: lit('2024-06-01T00:00:00Z'),
			high: lit('2025-01-01T00:00:00Z'),
		};
		const floor = {
			kind: 'logical',
			op: 'or',
			args: [binop('>=', 'at', '2024-01-01'), binop('=', 'count', 2)],
		};
		for (const negated of [false, true]) {
			const predicate = { kind: 'logical', op: 'and', args: [{ ...window, negated }, floor] };
			assert.strictEqual(compilePredicate(residual(predicate))({ at: MIDNIGHT - 1 }), !negated, `inside, ${negated}`);
			assert.strictEqual(compilePredicate(residual(predicate))({ at: MIDNIGHT + 1 }), negated, `after, ${negated}`);
		}
	});

	it('reads a date BETWEEN tests against a column', () => {
		const predicate = { kind: 'between', expr: lit('2025-01-01'), low: col('at'), high: lit('2025-12-31') };
		assert.strictEqual(compilePredicate(residual(predicate))({ at: MIDNIGHT }), true);
		assert.strictEqual(compilePredicate(residual(predicate))({ at: MIDNIGHT + 1 }), false);
	});

	it('selects no invalid Date', () => {
		for (const op of ['<', '>='])
			assert.strictEqual(compilePredicate(residual(binop(op, 'at', '2025-01-01')))({ at: new Date(NaN) }), false, op);
	});

	it('selects no number by a date that does not exist, with a zone or without', () => {
		for (const text of ['2025-02-31', '2025-02-31T00:00:00Z'])
			for (const op of ['<', '>='])
				assert.strictEqual(compilePredicate(residual(binop(op, 'at', text)))({ at: MIDNIGHT }), false, `${op} ${text}`);
	});

	it('leaves a typed or list column, a full ISO date alone, other text and an unknown schema as they were', () => {
		for (const name of ['count', 'day', 'made', 'tags']) {
			const predicate = binop('<', name, '2025-01-01');
			assert.strictEqual(residual(predicate), predicate, name);
		}
		for (const text of ['2025-01-01T00:00:00Z', '2025-01', 'abc', '20']) {
			const predicate = binop('<', 'at', text);
			assert.strictEqual(residual(predicate), predicate, text);
		}
		const predicate = binop('=', 'at', '2025-01-01');
		assert.strictEqual(residual(predicate), predicate);
		assert.strictEqual(whereToConditions(binop('<', 'at', '2025-01-01')).residual, undefined);
	});
});

describe('sqlEngine whereToConditions: an unquoted number below a quoted bound', () => {
	const UNTYPED = [
		{ name: 'v', indexed: true },
		{ name: 'w', indexed: true },
		{ name: 'n', type: 'Int', indexed: true },
	];
	const between = (name, low, high) => ({ kind: 'between', expr: col(name), low: lit(low), high: lit(high) });
	const logical = (op, ...args) => ({ kind: 'logical', op, args });
	const convert = (predicate) => whereToConditions(predicate, UNTYPED);
	const checks = ({ conditions }) =>
		conditions.flatMap((condition) =>
			condition.conditions ? checks(condition) : condition[STRING_CHECK] ? [condition] : []
		);

	const paired = logical('and', binop('>=', 'v', 0), binop('<=', 'v', '20'));

	it('has the quoted bound check each string by the number AND-ed with it', () => {
		for (const predicate of [
			between('v', 0, '20'),
			paired,
			logical('and', binop('>=', 'v', '1'), binop('<=', 'v', '20'), binop('>', 'v', 0)),
			logical('or', paired, binop('=', 'w', '123')),
			logical(
				'or',
				binop('=', 'w', 1),
				logical('and', logical('and', binop('>=', 'v', 0), binop('=', 'w', 2)), binop('<=', 'v', '20'))
			),
		]) {
			const converted = convert(predicate);
			assert.strictEqual(converted.residual, undefined, 'LIMIT still pushes');
			const [condition, ...others] = checks(converted);
			assert.strictEqual(others.length, 0);
			assert.strictEqual(typeof condition.value[0], 'string', 'only strings reach the check');
			for (const text of ['1', '15', '', 'abc']) assert.strictEqual(condition[STRING_CHECK](text), true, text);
			for (const text of ['-5', ' -5']) assert.strictEqual(condition[STRING_CHECK](text), false, text);
		}
	});

	it('checks a string by every such number', () => {
		const [condition] = checks(convert(logical('and', between('v', 1, '20'), binop('>', 'v', 5), binop('>=', 'v', 3))));
		for (const [text, passes] of [
			['3', false],
			['5', false],
			['15', true],
		])
			assert.strictEqual(condition[STRING_CHECK](text), passes, text);
	});

	it('reads two upper bounds as the lower one in key order', () => {
		// U+E000 sorts before U+1F600 as UTF-8 and after it as UTF-16
		for (const texts of [
			['\u{1F600}', '\u{E000}'],
			['\u{E000}', '\u{1F600}'],
		]) {
			const { conditions } = convert(logical('and', binop('<=', 'v', texts[0]), binop('<=', 'v', texts[1])));
			assert.strictEqual(conditions.length, 1);
			assert.deepStrictEqual(conditions[0].conditions.at(-1).value, ['', '\u{E000}']);
		}
	});

	it('leaves the number a condition of its own, which drives the scan when the row filter answers the quoted bound', () => {
		assert.deepStrictEqual(convert(paired).conditions[0], { attribute: 'v', comparator: 'ge', value: 0 });
		const { conditions, residual } = convert(logical('and', binop('>=', 'v', 0), binop('<=', 'v', '20.0')));
		assert.deepStrictEqual(conditions, [{ attribute: 'v', comparator: 'ge', value: 0 }]);
		assert.strictEqual(compilePredicate(residual)({ v: '-5' }), false);
		assert.strictEqual(compilePredicate(residual)({ v: 15 }), true);
	});

	it('adds no check where key order selects no string too many', () => {
		for (const predicate of [
			between('v', '0', '20'),
			between('v', 0, 20),
			between('v', '0', 20),
			between('n', 0, '20'),
			binop('>=', 'v', 0),
			logical('and', binop('>=', 'v', 0), binop('<=', 'w', '20')),
			logical('or', binop('>=', 'v', 0), binop('<', 'v', '20')),
			logical('and', binop('>=', 'v', 0), logical('or', binop('<=', 'v', '20'), binop('=', 'w', 1))),
			logical('and', logical('or', binop('>=', 'v', 0), binop('=', 'w', 1)), binop('<=', 'v', '20')),
			logical('and', logical('or', binop('>=', 'v', 0), binop('<', 'v', '20')), binop('=', 'w', 1)),
			logical(
				'or',
				binop('=', 'w', 1),
				logical(
					'and',
					logical('and', binop('=', 'w', 2), logical('or', binop('>=', 'v', 0), binop('<', 'v', '20'))),
					binop('=', 'n', 3)
				)
			),
			logical('and', binop('>=', 'v', 0), { ...between('v', 'a', 'z'), negated: true }),
		])
			assert.deepStrictEqual(checks(convert(predicate)), [], JSON.stringify(predicate));
	});
});
