/**
 * Converts a (normalized) WHERE predicate into a Resource API condition tree
 * plus an optional residual expression that the engine must apply as a
 * post-scan Filter.
 *
 * The Resource API condition shape (see core/resources/search.ts:581):
 *   { attribute, value, comparator? }
 *   { conditions: Condition[], operator: 'and'|'or' }
 *
 * Comparator names use the canonical forms in
 * core/resources/search.ts:204 (equals, ne, lt, le, gt, ge, between, gele,
 * gelt, gtlt, gtle, starts_with, ends_with, contains).
 *
 * Anything that can't be represented as a condition (e.g., comparing two
 * columns, function calls in WHERE, OR mixed with non-attribute predicates)
 * is left in the residual.
 */

import type { ExprNode } from '../parser/ast.ts';
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
import { tokenizeLike } from '../expressions/like.ts';
=======
import { caseFoldClass, tokenizeLike } from '../expressions/like.ts';
import { isBigintSpelling } from '../expressions/values.ts';
import { autoCast } from '../../utility/common_utils.ts';
import { SCALAR_TYPES, WHOLE_NULL } from '../../resources/search.ts';
<<<<<<< HEAD
>>>>>>> c668a2393 (fix(sql): match ILIKE, NOT ILIKE, ~~* and !~~* case-insensitively on the v2 engine)
=======
=======
import { caseFoldClass, compileLike, tokenizeLike, type LikeMatcher } from '../expressions/like.ts';
import { isBigintSpelling } from '../expressions/values.ts';
import { autoCast } from '../../utility/common_utils.ts';
import { ROW_MATCH, SCALAR_TYPES, WHOLE_NULL } from '../../resources/search.ts';
>>>>>>> 4b0adc280 (fix(sql): carry the ILIKE matcher on its index conditions instead of re-checking a residual)
import { MAX_SEARCH_KEY_LENGTH } from '../../utility/lmdb/terms.ts';
>>>>>>> 74ce0f1ba (fix(sql): spell an ILIKE only within the index key's first 256 units; share ASCII fold classes)
=======
import { tokenizeLike } from '../expressions/like.ts';
import { SCALAR_TYPES, WHOLE_NULL } from '../../resources/search.ts';
<<<<<<< HEAD
>>>>>>> 38e0ee9c7 (fix(sql): evaluate ILIKE as a residual on v2 instead of pushing case spellings to the index)
=======
import { stringToNumber } from '../expressions/values.ts';
import {
	isAmbiguousKey,
	readBound,
	readRange,
	REFUSED,
	WITHHELD,
	type BoundReading,
	type Comparator,
	type Seek,
} from './indexValue.ts';
>>>>>>> 6e9b30a52 (fix(sql): keep main's index-value reading and docs under the residual-only ILIKE guard)

export interface DirectCondition {
	attribute?: string;
	value?: unknown;
	comparator?: string;
	negated?: boolean;
<<<<<<< HEAD
<<<<<<< HEAD
=======
=======
	descending?: boolean;
>>>>>>> 6e9b30a52 (fix(sql): keep main's index-value reading and docs under the residual-only ILIKE guard)
	[WHOLE_NULL]?: boolean;
<<<<<<< HEAD
<<<<<<< HEAD
>>>>>>> c668a2393 (fix(sql): match ILIKE, NOT ILIKE, ~~* and !~~* case-insensitively on the v2 engine)
=======
	[ROW_MATCH]?: LikeMatcher;
>>>>>>> 4b0adc280 (fix(sql): carry the ILIKE matcher on its index conditions instead of re-checking a residual)
=======
>>>>>>> 38e0ee9c7 (fix(sql): evaluate ILIKE as a residual on v2 instead of pushing case spellings to the index)
}

export interface CompoundCondition {
	conditions: ConditionNode[];
	operator: 'and' | 'or';
	[SPLIT_RANGE]?: boolean;
}

/** Marks the `or` of seeks `readRange` reads one range on an untyped attribute as. */
const SPLIT_RANGE = Symbol('splitRange');

export type ConditionNode = DirectCondition | CompoundCondition;

export interface ConvertResult {
	conditions: ConditionNode[];
	operator: 'and' | 'or';
	residual?: ExprNode;
}

const BINARY_TO_COMPARATOR: Record<string, Comparator> = {
	'=': 'equals',
	'!=': 'ne',
	'<>': 'ne',
	'<': 'lt',
	'<=': 'le',
	'>': 'gt',
	'>=': 'ge',
};

<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
=======
// Each spelling of an ILIKE literal is one more index seek.
=======
// Each spelling of an ILIKE literal is one more index seek, and planning builds every spelling.
>>>>>>> 55676e17b (fix(sql): bound the text an ILIKE's spellings may total)
const MAX_CASE_VARIANTS = 64;
const MAX_SPELLED_UNITS = MAX_CASE_VARIANTS * 256;

>>>>>>> c668a2393 (fix(sql): match ILIKE, NOT ILIKE, ~~* and !~~* case-insensitively on the v2 engine)
=======
>>>>>>> 38e0ee9c7 (fix(sql): evaluate ILIKE as a residual on v2 instead of pushing case spellings to the index)
const REVERSED_COMPARATOR: Record<string, string> = {
=======
const REVERSED_COMPARATOR: Record<string, Comparator> = {
>>>>>>> 6e9b30a52 (fix(sql): keep main's index-value reading and docs under the residual-only ILIKE guard)
	lt: 'gt',
	le: 'ge',
	gt: 'lt',
	ge: 'le',
};

export type IndexedAttribute = {
	name: string;
	type?: string;
	indexed: boolean;
	isPrimaryKey?: boolean;
	indexNulls?: boolean;
	/** a list attribute's element type: its index holds one entry per element */
	elementType?: string;
};

// Single-sided range comparators, split by which bound they set, and the fused
// comparator name that combines a lower + upper bound (matching the set
// core/resources/search.ts issues a single bounded getRange for).
const LOWER_COMPARATORS: Record<string, 'ge' | 'gt'> = { ge: 'ge', gt: 'gt' };
const UPPER_COMPARATORS: Record<string, 'le' | 'lt'> = { le: 'le', lt: 'lt' };

export function whereToConditions(predicate: ExprNode | undefined, attributes?: IndexedAttribute[]): ConvertResult {
	if (!predicate) {
		return { conditions: [], operator: 'and' };
	}
	const conjuncts = fuseQuotedRanges(flattenAnd(predicate), attributes);
	const conditions: ConditionNode[] = [];
	const residuals: ExprNode[] = [];
	for (const e of conjuncts) {
<<<<<<< HEAD
		const cond = leafToCondition(e, attributes);
<<<<<<< HEAD
=======
=======
		const cond = convertLeaf(e, attributes);
>>>>>>> 6e9b30a52 (fix(sql): keep main's index-value reading and docs under the residual-only ILIKE guard)
		if (cond && attributes) markWholeNull(cond, attributes);
>>>>>>> c668a2393 (fix(sql): match ILIKE, NOT ILIKE, ~~* and !~~* case-insensitively on the v2 engine)
		// Only push a conjunct into the Resource API condition tree when every
		// attribute it references is indexed: Table.search runs searchByIndex on
		// each condition and throws "…is not indexed" for an unindexed attribute.
		// A full-scan comparator (e.g. LIKE→contains) on an *indexed* attribute is
		// still pushable — search applies it as a filter once another condition
		// drives the index (validateScannable enforces that a driver exists). When
		// `attributes` is unknown, keep the legacy behavior of pushing any
		// representable condition.
		if (cond && (attributes === undefined || conditionIsPushable(cond, attributes))) {
			conditions.push(cond);
			continue;
		}
		// A `!=`/NOT IN conjunct whose only unpushable leg is its not-null guard
		// (search rejects null-valued conditions on an index without indexNulls,
		// F-145): keep the value legs pushed — they carry the quoted-boolean/
		// numeric coercion branches the expression evaluator doesn't replicate —
		// and re-express just the guard as a residual IS NOT NULL filter.
		const split = cond && splitUnpushableNullGuards(cond, attributes);
		if (split) {
			if (split.pushable) conditions.push(split.pushable);
			residuals.push(...split.guards);
			continue;
		}
		residuals.push(e);
	}
	const result: ConvertResult = { conditions: fuseRangeBounds(conditions, attributes), operator: 'and' };
	if (residuals.length > 0) {
		result.residual = residuals.length === 1 ? residuals[0] : { kind: 'logical', op: 'and', args: residuals };
	}
	return result;
}

/**
 * If a condition is unpushable ONLY because it contains null-valued legs on
 * attributes whose index can't serve nulls (the `!=`/NOT IN not-null guard, or
 * an IS [NOT] NULL leg), split it: return the remaining pushable legs plus the
 * null legs re-expressed as residual isNull ExprNodes (evaluated post-scan with
 * correct three-valued logic). Returns undefined when the condition is
 * unpushable for any other reason (caller residualizes the whole conjunct) or
 * when nothing needed splitting.
 */
function splitUnpushableNullGuards(
	cond: ConditionNode,
	attributes: IndexedAttribute[] | undefined
): { pushable?: ConditionNode; guards: ExprNode[] } | undefined {
	if ('attribute' in cond && cond.attribute) {
		if (cond.value !== null) return undefined; // unpushable for a non-null-guard reason
		const a = attributes?.find((x) => x.name === cond.attribute);
		if (a?.indexed !== true || a.indexNulls) return undefined; // not the indexNulls case
		if (cond.comparator !== 'ne' && cond.comparator !== 'equals') return undefined;
		const guard: ExprNode = {
			kind: 'isNull',
			negated: cond.comparator === 'ne' && !cond.negated,
			expr: { kind: 'column', name: cond.attribute },
		};
		return { guards: [guard] };
	}
	if ('conditions' in cond && cond.operator === 'and') {
		// Salvage AND legs only: an OR containing an unservable null leg can't be
		// split into pushed-conditions + residual (the residual would over-filter).
		const pushable: ConditionNode[] = [];
		const guards: ExprNode[] = [];
		for (const c of cond.conditions) {
			if (conditionIsPushable(c, attributes)) {
				pushable.push(c);
				continue;
			}
			const sub = splitUnpushableNullGuards(c, attributes);
			if (!sub) return undefined;
			if (sub.pushable) pushable.push(sub.pushable);
			guards.push(...sub.guards);
		}
		if (guards.length === 0) return undefined;
		if (pushable.length === 0) return { guards };
		return {
			pushable: pushable.length === 1 ? pushable[0] : { conditions: pushable, operator: 'and' },
			guards,
		};
	}
	return undefined;
}

/**
 * Comparators that force a full scan even on an indexed attribute, because they
 * can't seek/range a B-tree index (suffix/substring match). These mirror
 * `core/resources/search.ts`'s `needFullScan` set. `ne` against a non-null value
 * is the same (an inequality can't seek); `ne null` (IS NOT NULL) is a range and
 * stays index-servable.
 */
const FULL_SCAN_COMPARATORS = new Set(['ends_with', 'contains']);

/**
 * Whether a condition can be pushed into Table.search at all: every attribute it
 * references must be indexed, because search runs searchByIndex per condition and
 * throws on an unindexed attribute. Comparator-agnostic — a full-scan comparator
 * on an indexed attribute is still pushable (it becomes a filter once another
 * condition drives the index). Null-valued conditions (IS [NOT] NULL and the
 * `!=`/NOT IN not-null guards) are pushable only when the index actually indexes
 * nulls — search throws "not indexed for nulls" otherwise (F-145), even when a
 * different condition drives the scan. Unpushable conditions become a residual
 * Filter (the expression evaluator's three-valued logic keeps NULL exclusion
 * correct on the residual path).
 */
export function conditionIsPushable(cond: ConditionNode, attributes: IndexedAttribute[] | undefined): boolean {
	if ('attribute' in cond && cond.attribute) {
		const a = attributes?.find((x) => x.name === cond.attribute);
		if (a?.indexed !== true) return false;
		if (cond.value === null && !a.indexNulls) return false;
		return true;
	}
	if ('conditions' in cond) {
		// Every leaf attribute must be indexed; a single unindexed leaf (in either
		// an AND or an OR) would make search throw when it evaluates that condition.
		return cond.conditions.every((c) => conditionIsPushable(c, attributes));
	}
	return false;
}

/**
 * Whether a condition can *drive* an index scan (seek/range), and therefore make
 * the scan valid without a full-table traversal. Stricter than pushability:
 * excludes full-scan comparators and unseekable inequalities. Shared with the R8
 * validateScannable rule so scannability and pushdown decisions can't drift.
 */
export function conditionUsesIndex(cond: ConditionNode, attributes: IndexedAttribute[] | undefined): boolean {
	if ('attribute' in cond && cond.attribute) {
		const a = attributes?.find((x) => x.name === cond.attribute);
		if (!a?.indexed) return false;
		// searchByIndex answers a negated condition with a full scan
		if (cond.negated) return false;
		if (FULL_SCAN_COMPARATORS.has(cond.comparator ?? '')) return false;
		if (cond.comparator === 'ne' && cond.value !== null) return false;
		// A null-valued condition can only seek an index that indexes nulls.
		if (cond.value === null && !a.indexNulls) return false;
		return true;
	}
	if ('conditions' in cond) {
		// AND: at least one indexable child suffices.
		// OR: every child must be indexable; otherwise the union requires a full scan.
		if (cond.operator === 'and') return cond.conditions.some((c) => conditionUsesIndex(c, attributes));
		if (cond.operator === 'or') return cond.conditions.every((c) => conditionUsesIndex(c, attributes));
	}
	return false;
}

/** The column a scan's pushed sort orders it by. */
export function sortedBy(scan: { pushedSort?: { expr: ExprNode }[] }): string | undefined {
	const key = scan.pushedSort?.[0]?.expr;
	return key?.kind === 'column' ? key.name : undefined;
}

/**
 * The attribute of the `or` `readRange` splits a quoted range on an untyped attribute into (`SPLIT_RANGE`): its seeks
 * are disjoint and in key order, which `Table.search` cannot align a sort with, but streams in the order given.
 */
export function rangeUnionOn(condition: ConditionNode): string | undefined {
	if (!('conditions' in condition) || !condition[SPLIT_RANGE]) return undefined;
	const [first] = condition.conditions;
	return 'attribute' in first ? first.attribute : undefined;
}

/** Whether a condition holds such a union anywhere. */
export function holdsRangeUnion(condition: ConditionNode): boolean {
	return (
		rangeUnionOn(condition) !== undefined || ('conditions' in condition && condition.conditions.some(holdsRangeUnion))
	);
}

/** The union's seeks as one condition that streams in the order of `sortedBy`'s attribute, ascending or not. */
export function orderedUnion(condition: CompoundCondition, descending: boolean): CompoundCondition {
	if (!descending) return condition;
	const leaves = condition.conditions as DirectCondition[];
	return {
		operator: 'or',
		conditions: leaves.map((leaf) => ({ ...leaf, descending: true })).reverse(),
		[SPLIT_RANGE]: true,
	};
}

/**
 * Whether a pushed sort can itself drive an index-ordered scan: its primary key
 * is a single column on the table's PRIMARY KEY. Table.search aligns such a sort
 * to the index's natural order (resources/Table.ts — it adds a `comparator:
 * 'sort'` condition), so the rows stream from the index already ordered and a
 * pushed LIMIT early-terminates (O(window)) — no separate in-memory sort. Shared
 * by the R8 validateScannable rule and the physical scan builder so scannability
 * and the `allowFullScan` flag can't drift. NOTE: because Table.search flags the
 * sort scan as `needFullScan`, the physical scan must pass `allowFullScan: true`
 * for it — see physicalIndexScan.
 *
 * Restricted to the PRIMARY KEY, because only there does index order provably
 * equal legacy's full-scan-then-stable-sort order. A non-PK secondary index
 * diverges from legacy in two ways (D-219): (1) a DESC sort reverses the whole
 * composite `[value, primaryKey]` entry, so rows tying on `value` come back in
 * primary-key-DESC order, whereas legacy's stable sort preserves primary-key-ASC
 * order for ties; and (2) the secondary index omits rows whose sort attribute is
 * null (they were never indexed), whereas a legacy full scan includes them. The
 * PK is unique (no ties) and always present (no null keys), so its ordered scan
 * matches legacy in both directions. Secondary-index sort streaming can be a
 * follow-up once those two divergences are handled.
 */
export function sortDrivesIndex(
	pushedSort: { expr: ExprNode }[] | undefined,
	attributes: IndexedAttribute[] | undefined
): boolean {
	const key = pushedSort?.[0];
	if (!key || key.expr.kind !== 'column') return false;
	const attr = attributes?.find((x) => x.name === (key.expr as { name: string }).name);
	return attr?.indexed === true && attr.isPrimaryKey === true;
}

// a quoted range leaf on an indexed untyped attribute, whose two bounds `readRange` reads together
function quotedRange(
	e: ExprNode,
	attributes: IndexedAttribute[] | undefined
): { column: string; value: string; comparator: 'lt' | 'le' | 'gt' | 'ge' } | undefined {
	if (e.kind !== 'binop') return undefined;
	const base = BINARY_TO_COMPARATOR[e.op];
	const colLit = base && pickColumnAndLiteral(e.left, e.right);
	if (!colLit || typeof colLit.value !== 'string') return undefined;
	const attribute = findAttribute(colLit.column, attributes);
	if (!attribute?.indexed || attribute.elementType !== undefined) return undefined;
	if (attribute.type !== undefined && attribute.type !== 'Any') return undefined;
	const comparator = colLit.reversed ? (REVERSED_COMPARATOR[base] ?? base) : base;
	if (comparator === 'equals' || comparator === 'ne') return undefined;
	return { column: colLit.column, value: colLit.value, comparator };
}

// `v >= 'a' AND v <= 'b'` on an untyped attribute is one split range, as `v BETWEEN 'a' AND 'b'` is
function fuseQuotedRanges(conjuncts: ExprNode[], attributes: IndexedAttribute[] | undefined): ExprNode[] {
	if (conjuncts.length < 2) return conjuncts;
	let sides: Map<string, { lower: ExprNode[]; upper: ExprNode[] }> | undefined;
	for (const e of conjuncts) {
		const range = quotedRange(e, attributes);
		if (!range) continue;
		sides ??= new Map();
		const entry = sides.get(range.column) ?? { lower: [], upper: [] };
		entry[LOWER_COMPARATORS[range.comparator] ? 'lower' : 'upper'].push(e);
		sides.set(range.column, entry);
	}
	if (!sides) return conjuncts;
	const fused = new Map<ExprNode, ExprNode | undefined>();
	for (const { lower, upper } of sides.values()) {
		if (lower.length !== 1 || upper.length !== 1) continue;
		fused.set(lower[0], { kind: 'logical', op: 'and', args: [lower[0], upper[0]] });
		fused.set(upper[0], undefined);
	}
	if (fused.size === 0) return conjuncts;
	const out: ExprNode[] = [];
	for (const e of conjuncts) {
		if (!fused.has(e)) out.push(e);
		else if (fused.get(e)) out.push(fused.get(e)!);
	}
	return out;
}

function flattenAnd(expr: ExprNode): ExprNode[] {
	if (expr.kind === 'logical' && expr.op === 'and') {
		const out: ExprNode[] = [];
		for (const a of expr.args) out.push(...flattenAnd(a));
		return out;
	}
	return [expr];
}

/** True for a single-sided range leaf (`col >= a`, `col < b`, …) on the given attribute. */
function isRangeLeafOn(cond: ConditionNode, attribute: string): cond is DirectCondition & { comparator: string } {
	if ('conditions' in cond) return false;
	const comparator = cond.comparator;
	return (
		cond.attribute === attribute &&
		comparator != null &&
		(LOWER_COMPARATORS[comparator] != null || UPPER_COMPARATORS[comparator] != null)
	);
}

/**
 * Fuse a two-sided PRIMARY-KEY range written as separate conjuncts
 * (`id >= a AND id < b`) into a single bounded comparator (gele/gelt/gtlt/gtle)
 * so the storage layer issues one range-seek instead of an unbounded scan from
 * one bound filtered by the other (#1822). Without this, a leading `ge` streams
 * from `a` to the end of the table and filters `< b` in memory — O(table), not
 * O(window). (A SQL `BETWEEN` already maps directly to a single `between`
 * condition upstream, so it never needed fusing.)
 *
 * Deliberately limited to the primary key, the attribute #1822 measured; other
 * ranges keep their two seeks.
 *
 * Only the unambiguous case is fused: exactly one lower bound (ge/gt) and one
 * upper bound (le/lt) on the PK within this AND group. Extra bounds (rare, e.g.
 * `id > 1 AND id > 5`) are left untouched — still correct, just not fused.
 */
function fuseRangeBounds(conditions: ConditionNode[], attributes?: IndexedAttribute[]): ConditionNode[] {
	const pk = attributes?.find((a) => a.isPrimaryKey)?.name;
	if (pk == null) return conditions;

	let lower: (DirectCondition & { comparator: string }) | undefined;
	let upper: (DirectCondition & { comparator: string }) | undefined;
	let lowerCount = 0;
	let upperCount = 0;
	for (const cond of conditions) {
		if (!isRangeLeafOn(cond, pk)) continue;
		if (LOWER_COMPARATORS[cond.comparator]) {
			lower = cond;
			lowerCount++;
		} else {
			upper = cond;
			upperCount++;
		}
	}
	if (lowerCount !== 1 || upperCount !== 1) return conditions;

	const fusedComparator = LOWER_COMPARATORS[lower!.comparator] + UPPER_COMPARATORS[upper!.comparator];
	const fused: ConditionNode[] = [];
	for (const cond of conditions) {
		if (cond === upper) continue; // merged into the lower bound's slot
		if (cond === lower) {
			fused.push({ attribute: pk, comparator: fusedComparator, value: [lower.value, upper!.value] });
			continue;
		}
		fused.push(cond);
	}
	return fused;
}

<<<<<<< HEAD
function leafToCondition(expr: ExprNode, attributes: IndexedAttribute[] | undefined): ConditionNode | undefined {
<<<<<<< HEAD
=======
	return withheldBigintBound(expr, attributes) === undefined ? convertLeaf(expr, attributes) : undefined;
}

=======
>>>>>>> 6e9b30a52 (fix(sql): keep main's index-value reading and docs under the residual-only ILIKE guard)
function markWholeNull(condition: ConditionNode, attributes: IndexedAttribute[]): void {
	if ('conditions' in condition) {
		for (const child of condition.conditions) markWholeNull(child, attributes);
	} else if (condition.comparator === 'ne') {
		const attribute = attributes.find((x) => x.name === condition.attribute);
		// a list is typed 'array'; search compares a primary key as one value
		if (attribute && !attribute.isPrimaryKey && !SCALAR_TYPES.has(attribute.type as string))
			condition[WHOLE_NULL] = true;
	}
}

// the indexed attribute whose withheld bound (sqlEngine/DESIGN.md) would have let an index drive a scan
export function findWithheldBound(
	predicate: ExprNode | undefined,
	attributes: IndexedAttribute[] | undefined
): string | undefined {
	return findBound(predicate, attributes, WITHHELD, false);
}

// an indexed attribute compared with a bound neither its index nor the residual reads (a Date against text)
export function findRefusedBound(
	predicate: ExprNode | undefined,
	attributes: IndexedAttribute[] | undefined
): string | undefined {
	return findBound(predicate, attributes, REFUSED, true);
}

function findBound(
	predicate: ExprNode | undefined,
	attributes: IndexedAttribute[] | undefined,
	outcome: typeof WITHHELD | typeof REFUSED,
	underNot: boolean
): string | undefined {
	if (!predicate) return undefined;
	if (predicate.kind === 'logical') {
		if (predicate.op === 'not' && !underNot) return undefined;
		for (const arg of predicate.args) {
			const found = findBound(arg, attributes, outcome, underNot);
			if (found !== undefined) return found;
		}
		return undefined;
	}
	const bound = boundOutcome(predicate, attributes);
	return bound?.outcome === outcome && findAttribute(bound.name, attributes)?.indexed ? bound.name : undefined;
}

// a leaf with a literal bound `readBound` withholds or refuses
function boundOutcome(
	expr: ExprNode,
	attributes: IndexedAttribute[] | undefined
): { name: string; outcome: typeof WITHHELD | typeof REFUSED } | undefined {
	let name: string;
	let bounds: [unknown, Comparator][];
	if (expr.kind === 'binop') {
		const comparator = BINARY_TO_COMPARATOR[expr.op];
		const colLit = comparator && pickColumnAndLiteral(expr.left, expr.right);
		if (!colLit) return undefined;
		name = colLit.column;
		bounds = [[colLit.value, colLit.reversed ? (REVERSED_COMPARATOR[comparator] ?? comparator) : comparator]];
	} else if (expr.kind === 'in') {
		if (expr.expr.kind !== 'column' || !Array.isArray(expr.list)) return undefined;
		name = expr.expr.name;
		bounds = [];
		const comparator = expr.negated ? 'ne' : 'equals';
		const attribute = findAttribute(name, attributes);
		for (const item of expr.list) {
			if (item.kind !== 'literal') return undefined;
			if (item.value == null && typeOfAttribute(name, attributes) === 'BigInt') return { name, outcome: WITHHELD };
			const variants = item.value == null ? [item.value] : inVariants(item.value, attribute);
			if (variants === WITHHELD) return { name, outcome: WITHHELD };
			for (const variant of variants) bounds.push([variant, comparator]);
		}
	} else if (expr.kind === 'between') {
		if (expr.expr.kind !== 'column' || expr.low.kind !== 'literal' || expr.high.kind !== 'literal') return undefined;
		if (expr.low.value == null || expr.high.value == null) return undefined;
		const reading = readRange(
			[
				[expr.low.value, 'ge'],
				[expr.high.value, 'le'],
			],
			findAttribute(expr.expr.name, attributes)
		);
		return reading === WITHHELD || reading === REFUSED ? { name: expr.expr.name, outcome: reading } : undefined;
	} else return undefined;
	const attribute = findAttribute(name, attributes);
	for (const [value, comparator] of bounds) {
		const reading = readBound(value, attribute, comparator);
		if (reading === WITHHELD || reading === REFUSED) return { name, outcome: reading };
	}
	return undefined;
}

function findAttribute(name: string, attributes: IndexedAttribute[] | undefined): IndexedAttribute | undefined {
	return attributes?.find((attribute) => attribute.name === name);
}

function seeksOf(reading: BoundReading): Seek[] | undefined {
	return reading === WITHHELD || reading === REFUSED ? undefined : reading;
}

function splitRange(attribute: string, seeks: Seek[]): ConditionNode {
	const leaves = seekLeaves(attribute, seeks);
	return leaves.length === 1 ? leaves[0] : { conditions: leaves, operator: 'or', [SPLIT_RANGE]: true };
}

function seekLeaves(attribute: string, seeks: Seek[]): DirectCondition[] {
	return seeks.map(({ comparator, value }) => ({ attribute, comparator, value }));
}

function convertLeaf(expr: ExprNode, attributes: IndexedAttribute[] | undefined): ConditionNode | undefined {
>>>>>>> c668a2393 (fix(sql): match ILIKE, NOT ILIKE, ~~* and !~~* case-insensitively on the v2 engine)
	switch (expr.kind) {
		case 'binop': {
			const baseComparator = BINARY_TO_COMPARATOR[expr.op];
			if (!baseComparator) return undefined;
			const colLit = pickColumnAndLiteral(expr.left, expr.right);
			if (!colLit) return undefined;
			const comparator = colLit.reversed ? (REVERSED_COMPARATOR[baseComparator] ?? baseComparator) : baseComparator;
			// a comparison with NULL is UNKNOWN for every row, where a pushed null bound would open a range or match
			// every other value; the residual's three-valued logic answers it (a NULL literal normalizes to `undefined`)
			if (colLit.value == null) return undefined;
			const attribute = colLit.column;
			const seeks = seeksOf(readBound(colLit.value, findAttribute(attribute, attributes), comparator));
			if (!seeks) return undefined;
			// `=` matches either form (OR); `!=` must NOT match either form, and (SQL
			// three-valued logic / legacy AlaSQL) must also exclude NULLs, so it's an
			// AND that includes an explicit not-null guard.
			if (comparator === 'ne') {
				const conditions: ConditionNode[] = equalityBranches(attribute, colLit.value, seeks);
				// `col != X` is UNKNOWN (not true) for a NULL col, so NULL rows are
				// excluded — match legacy by AND-ing an `IS NOT NULL` guard.
				conditions.push({ attribute, comparator: 'ne', value: null });
				return { conditions, operator: 'and' };
			}
			if (comparator === 'equals') {
				const branches = equalityBranches(attribute, colLit.value, seeks);
				return branches.length > 1 ? { conditions: branches, operator: 'or' } : branches[0];
			}
			return splitRange(attribute, seeks);
		}
		case 'in': {
			if (expr.expr.kind !== 'column') return undefined;
			if (!Array.isArray(expr.list)) return undefined;
			if (expr.list.length === 0) return undefined;
			const attribute = expr.expr.name;
			const info = findAttribute(attribute, attributes);
			const comparator = expr.negated ? 'ne' : 'equals';
			const values: unknown[] = [];
			const seen = new Set<unknown>();
			for (const item of expr.list) {
<<<<<<< HEAD
				if (item.kind !== 'literal') return undefined;
				// Legacy AlaSQL evaluates IN with loose (`==`) membership, so a quoted
				// numeric (`id IN ('5')`) matches a numeric value (and vice versa).
				// Single `=` is NOT loose in legacy, so this coercion is IN-only.
				// Expanding to both forms keeps each branch an indexed equality lookup.
<<<<<<< HEAD
				for (const variant of looseEqualVariants(item.value)) {
=======
				for (const variant of asWritten ? [item.value] : looseEqualVariants(item.value)) {
>>>>>>> c668a2393 (fix(sql): match ILIKE, NOT ILIKE, ~~* and !~~* case-insensitively on the v2 engine)
					if (!seen.has(variant)) {
						seen.add(variant);
						variants.push(variant);
=======
				// an item that is NULL makes the membership UNKNOWN, which the residual's three-valued logic answers
				if (item.kind !== 'literal' || item.value == null) return undefined;
				const variants = inVariants(item.value, info);
				if (variants === WITHHELD) return undefined;
				for (const variant of variants) {
					const seeks = seeksOf(readBound(variant, info, comparator));
					if (!seeks) return undefined;
					for (const seek of seeks) {
						if (!seen.has(seek.value)) {
							seen.add(seek.value);
							values.push(seek.value);
						}
>>>>>>> 6e9b30a52 (fix(sql): keep main's index-value reading and docs under the residual-only ILIKE guard)
					}
				}
			}
			const conditions: ConditionNode[] = values.map((value) => ({ attribute, comparator, value }));
			if (expr.negated) {
				// `col NOT IN (a, b)` is `col != a AND col != b AND col IS NOT NULL`:
				// a NULL col yields UNKNOWN (excluded), matching legacy AlaSQL 3VL.
				// Mirror the `!=` path's explicit not-null guard (without it, a NULL
				// row is returned by the new engine but dropped by legacy — a silent
				// divergence when the NOT IN is ANDed with another indexed conjunct).
				conditions.push({ attribute, comparator: 'ne', value: null });
			}
<<<<<<< HEAD
=======
			// Table.search refuses an `or` of one condition
<<<<<<< HEAD
			if (conditions.length === 1) return isReadAsWritten(variants[0], type) ? conditions[0] : undefined;
>>>>>>> c668a2393 (fix(sql): match ILIKE, NOT ILIKE, ~~* and !~~* case-insensitively on the v2 engine)
=======
			if (conditions.length === 1) return conditions[0];
>>>>>>> 6e9b30a52 (fix(sql): keep main's index-value reading and docs under the residual-only ILIKE guard)
			return { conditions, operator: expr.negated ? 'and' : 'or' };
		}
		case 'between': {
			if (expr.expr.kind !== 'column') return undefined;
			if (expr.low.kind !== 'literal' || expr.high.kind !== 'literal') return undefined;
			if (expr.negated || expr.low.value == null || expr.high.value == null) return undefined;
			const attribute = expr.expr.name;
			const seeks = seeksOf(
				readRange(
					[
						[expr.low.value, 'ge'],
						[expr.high.value, 'le'],
					],
					findAttribute(attribute, attributes)
				)
			);
			if (!seeks) return undefined;
			return splitRange(attribute, seeks);
		}
		case 'like': {
<<<<<<< HEAD
<<<<<<< HEAD
			if (expr.expr.kind !== 'column') return undefined;
			const name = expr.expr.name;
			if (attributes?.find((attribute) => attribute.name === name)?.type !== 'String') return undefined;
			if (expr.pattern.kind !== 'literal' || typeof expr.pattern.value !== 'string') return undefined;
			if (expr.negated) return undefined;
=======
			if (expr.expr.kind !== 'column') return undefined;
			const name = expr.expr.name;
			if (typeOf(name, attributes) !== 'String') return undefined;
			if (expr.pattern.kind !== 'literal' || typeof expr.pattern.value !== 'string') return undefined;
			// an index condition compares case-sensitively and replaces the row filter
			if (expr.negated || expr.caseInsensitive) return undefined;
>>>>>>> 38e0ee9c7 (fix(sql): evaluate ILIKE as a residual on v2 instead of pushing case spellings to the index)
			const tokens = tokenizeLike(expr.pattern.value, expr.escape);
			const startsPct = tokens[0]?.kind === 'any';
			const endsPct = tokens.at(-1)?.kind === 'any';
			let middle = '';
			for (const token of tokens.slice(startsPct ? 1 : 0, endsPct ? -1 : undefined)) {
				if (token.kind !== 'literal') return undefined;
				middle += token.char;
			}
			if (startsPct && endsPct) {
				return { attribute: expr.expr.name, comparator: 'contains', value: middle };
			}
			if (startsPct) {
				return { attribute: expr.expr.name, comparator: 'ends_with', value: middle };
			}
			if (endsPct) {
				return { attribute: expr.expr.name, comparator: 'starts_with', value: middle };
			}
			return { attribute: expr.expr.name, comparator: 'equals', value: middle };
<<<<<<< HEAD
=======
			const shape = likeShape(expr, attributes);
			if (!shape) return undefined;
			const { attribute, comparator, literal } = shape;
			if (!expr.caseInsensitive) return { attribute, comparator, value: literal };
<<<<<<< HEAD
			if (!isIndexed(attribute, attributes) || spelledLength(literal) < literal.length) return undefined;
			if (comparator === 'starts_with' && unstableKeyUnitAt(literal) >= 0) return undefined;
<<<<<<< HEAD
<<<<<<< HEAD
			const { variants, length } = caseVariants(literal);
			return length === literal.length ? eitherOf(attribute, comparator, variants) : undefined;
>>>>>>> c668a2393 (fix(sql): match ILIKE, NOT ILIKE, ~~* and !~~* case-insensitively on the v2 engine)
=======
			const variants = caseVariants(literal);
			// a filter per spelling, each a pass over the value, and a full scan per spelling where nothing drives
			if (variants.length > 1 && FULL_SCAN_COMPARATORS.has(comparator)) return undefined;
			return eitherOf(attribute, comparator, variants);
>>>>>>> 09cc39e61 (fix(sql): never push a multi-spelling suffix or substring ILIKE; count spellings before building them)
=======
			// a filter per spelling, each a pass over the value, and a full scan per spelling where nothing drives
			if (FULL_SCAN_COMPARATORS.has(comparator) && spelledLength(literal, 1) < literal.length) return undefined;
			return eitherOf(attribute, comparator, caseVariants(literal));
>>>>>>> 90b3568b3 (fix(sql): decide a suffix or substring ILIKE before spelling it; scope the docs' index exceptions)
=======
			if (!isIndexed(attribute, attributes)) return undefined;
			const plan = spellingPlan(expr, comparator, literal, isPrimaryKey(attribute, attributes));
			const legs = plan.values.map((value): DirectCondition =>
				plan.matches
					? { attribute, comparator: plan.comparator, value, [ROW_MATCH]: plan.matches }
					: { attribute, comparator: plan.comparator, value }
			);
<<<<<<< HEAD
			return legs.length === 1 ? legs[0] : { conditions: legs, operator: 'or' };
>>>>>>> 4b0adc280 (fix(sql): carry the ILIKE matcher on its index conditions instead of re-checking a residual)
=======
			return legs.length === 1 ? legs[0] : { conditions: legs, operator: 'or', [SPELLINGS]: true };
>>>>>>> f101ddcbe (fix(sql): push no sort onto a scan an ILIKE's spellings drive; keep a primary key's prefix whole)
=======
>>>>>>> 38e0ee9c7 (fix(sql): evaluate ILIKE as a residual on v2 instead of pushing case spellings to the index)
		}
		case 'isNull': {
			if (expr.expr.kind !== 'column') return undefined;
			// `IS NOT NULL` is the `ne null` index range, which excludes null and omitted values. An omitted value is
			// NULL too, but no index holds an entry for it, so `IS NULL` goes as the filter-only `NOT (IS NOT NULL)`.
			const condition: DirectCondition = { attribute: expr.expr.name, comparator: 'ne', value: null };
			if (!expr.negated) condition.negated = true;
			return condition;
		}
		case 'logical': {
			if (expr.op !== 'or' && expr.op !== 'and') return undefined;
			if (expr.op === 'and' && expr.args.length === 2) {
				const [low, high] = expr.args.map((arg) => quotedRange(arg, attributes));
				if (
					low &&
					high &&
					low.column === high.column &&
					Boolean(LOWER_COMPARATORS[low.comparator]) !== Boolean(LOWER_COMPARATORS[high.comparator])
				) {
					const seeks = seeksOf(
						readRange(
							[
								[low.value, low.comparator],
								[high.value, high.comparator],
							],
							findAttribute(low.column, attributes)
						)
					);
					return seeks && splitRange(low.column, seeks);
				}
			}
			const sub: ConditionNode[] = [];
			for (const a of expr.args) {
				const c = convertLeaf(a, attributes);
				if (!c) return undefined;
				sub.push(c);
			}
			return { conditions: sub, operator: expr.op };
		}
		default:
			return undefined;
	}
}

function pickColumnAndLiteral(
	a: ExprNode,
	b: ExprNode
): { column: string; value: unknown; reversed: boolean } | undefined {
	if (a.kind === 'column' && b.kind === 'literal') return { column: a.name, value: b.value, reversed: false };
	if (b.kind === 'column' && a.kind === 'literal') return { column: b.name, value: a.value, reversed: true };
	return undefined;
}

<<<<<<< HEAD
<<<<<<< HEAD
=======
// whether Table.search reads a lone IN item as the residual does: it casts a literal of another kind than the
// attribute's (`coerceType`), and on an untyped attribute a string such as 'null' or 'true' (`autoCast`)
function isReadAsWritten(value: unknown, type: string | undefined): boolean {
	const untyped = type === undefined || type === 'Any';
	switch (typeof value) {
		case 'number':
			return untyped || type === 'Int' || type === 'Long' || type === 'Float' || type === 'BigInt' || type === 'ID';
		case 'string':
			if (untyped) return autoCast(value) === value;
			return type === 'String' || type === 'BigInt' || (type === 'ID' && value !== '');
		case 'boolean':
			return untyped || type === 'Boolean';
	}
	return false;
}

=======
>>>>>>> 6e9b30a52 (fix(sql): keep main's index-value reading and docs under the residual-only ILIKE guard)
function typeOf(name: string, attributes: IndexedAttribute[] | undefined): string | undefined {
	return attributes?.find((attribute) => attribute.name === name)?.type;
}

<<<<<<< HEAD
>>>>>>> c668a2393 (fix(sql): match ILIKE, NOT ILIKE, ~~* and !~~* case-insensitively on the v2 engine)
/**
 * Values an IN literal should match under legacy AlaSQL's loose (`==`) IN
 * semantics: a numeric string also matches the equivalent number and vice versa
 * (so `id IN ('5')` finds a numeric 5). Returns the original value plus any
 * cross-type form; each becomes its own indexed equality branch. The exact
 * round-trip guard (`String(Number(v)) === v`) avoids spurious variants for
 * non-canonical strings like '05' or '5px'.
 */
function looseEqualVariants(value: unknown): unknown[] {
	if (typeof value === 'string') {
		if (value.trim() !== '' && String(Number(value)) === value) return [value, Number(value)];
		return [value];
=======
function typeOfAttribute(name: string, attributes: IndexedAttribute[] | undefined): string | undefined {
	const attribute = findAttribute(name, attributes);
	return attribute?.elementType ?? attribute?.type;
}

// An IN item also matches the other form of a number (legacy AlaSQL's loose `==` membership): `id IN (5)` finds '5',
// and on an untyped attribute, an ID or a list with no element type `v IN ('5')` finds 5. A BigInt item is read by
// BigInt(). An item whose other form keys several values (`isAmbiguousKey`) leaves the IN to the residual.
const NUMERIC_TYPES = new Set(['Int', 'Long', 'Float']);
function inVariants(value: unknown, attribute: IndexedAttribute | undefined): unknown[] | typeof WITHHELD {
	const type = attribute?.elementType ?? attribute?.type;
	if (type === 'BigInt') return [value];
	if (typeof value === 'number') {
		if (Number.isSafeInteger(value) || !Number.isInteger(value)) return [value, String(value)];
		return NUMERIC_TYPES.has(type as string) ? [value] : WITHHELD;
>>>>>>> 6e9b30a52 (fix(sql): keep main's index-value reading and docs under the residual-only ILIKE guard)
	}
	if (typeof value === 'string' && (type === undefined || type === 'Any' || type === 'ID' || type === 'array')) {
		const n = stringToNumber(value);
		if (n === n) return isAmbiguousKey(value, n) ? WITHHELD : [value, n];
	}
	return [value];
}

/**
 * The boolean a quoted boolean literal should also match under legacy coercion:
 * `'true'`/`'false'` (case-insensitive, trimmed) → the corresponding boolean.
 * Returns `undefined` for anything else (including actual booleans, which need no
 * expansion). Used for single `=`/`!=` only.
 */
function booleanVariant(value: unknown): boolean | undefined {
	if (typeof value !== 'string') return undefined;
	const v = value.trim().toLowerCase();
	if (v === 'true') return true;
	if (v === 'false') return false;
	return undefined;
}

/**
 * Equality/inequality branches for `col = X` / `col != X`: the value(s) `readBound` read, plus the real
 * boolean a quoted boolean literal also covers (legacy AlaSQL coercion). Each branch stays an indexed
 * equality lookup.
 */
function equalityBranches(attribute: string, literal: unknown, seeks: Seek[]): DirectCondition[] {
	const branches = seekLeaves(attribute, seeks);
	const boolValue = booleanVariant(literal);
	if (boolValue !== undefined && !seeks.some((seek) => seek.value === boolValue))
		branches.push({ attribute, comparator: seeks[0].comparator, value: boolValue });
	return branches;
}
