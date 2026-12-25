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

import type { ExprNode, RangeOp } from '../parser/ast.ts';
import { tokenizeLike } from '../expressions/like.ts';
<<<<<<< HEAD
<<<<<<< HEAD
=======
import { SCALAR_TYPES, WHOLE_NULL } from '../../resources/search.ts';
=======
import { SCALAR_TYPES, STRING_CHECK, WHOLE_NULL } from '../../resources/search.ts';
>>>>>>> 634b56163 (Check a mixed range's strings on the index seek, and close mixed date ranges)
import { dateTextEpoch, stringToNumber } from '../expressions/values.ts';
import { ISO_DATE } from '../../utility/common_utils.ts';
import {
	isAmbiguousKey,
	readBound,
	readRange,
	REFUSED,
	WITHHELD,
	type Bound,
	type BoundReading,
	type Comparator,
	type Seek,
} from './indexValue.ts';
>>>>>>> 5078fb01a (Compare a date-only SQL bound with stored timestamps by time on untyped columns)

export interface DirectCondition {
	attribute?: string;
	value?: unknown;
	comparator?: string;
	negated?: boolean;
<<<<<<< HEAD
=======
	descending?: boolean;
	[WHOLE_NULL]?: boolean;
	[STRING_CHECK]?: (text: string) => boolean;
>>>>>>> 634b56163 (Check a mixed range's strings on the index seek, and close mixed date ranges)
}

export interface CompoundCondition {
	conditions: ConditionNode[];
	operator: 'and' | 'or';
}

export type ConditionNode = DirectCondition | CompoundCondition;

export interface ConvertResult {
	conditions: ConditionNode[];
	operator: 'and' | 'or';
	residual?: ExprNode;
}

const BINARY_TO_COMPARATOR: Record<string, string> = {
	'=': 'equals',
	'!=': 'ne',
	'<>': 'ne',
	'<': 'lt',
	'<=': 'le',
	'>': 'gt',
	'>=': 'ge',
};

const REVERSED_COMPARATOR: Record<string, string> = {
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
	const joined = flattenAnd(predicate);
	const quoted = attributes !== undefined && holdsQuotedRange(predicate);
	const conjuncts = quoted ? fuseQuotedRanges(joined, attributes) : joined;
	const conditions: ConditionNode[] = [];
<<<<<<< HEAD
<<<<<<< HEAD
	const residuals: ExprNode[] = [];
	const floors = quoted ? floorsAmong(joined) : undefined;
	let reread: Set<ExprNode> | undefined;
	for (const e of conjuncts) {
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
		const cond = leafToCondition(e, attributes);
=======
	const residuals: ExprNode[] = unquotedFloors(conjuncts, attributes);
	for (const e of fuseQuotedRanges(conjuncts, attributes)) {
		const cond = convertLeaf(e, attributes);
=======
	const residuals: ExprNode[] = [];
	for (const e of conjuncts) {
<<<<<<< HEAD
		const cond = convertLeaf(e, attributes, predicate);
>>>>>>> 634b56163 (Check a mixed range's strings on the index seek, and close mixed date ranges)
=======
		const cond = convertLeaf(e, attributes, conjuncts);
>>>>>>> 5356f5b59 (Check strings only for a quoted bound AND-ed with the number)
=======
		const cond = convertLeaf(e, attributes);
>>>>>>> 3dbff2cb9 (Read a number and a quoted bound together only where both must hold)
=======
		const cond = convertLeaf(e, attributes, conjuncts);
>>>>>>> a919fe852 (Leave the number its own condition, and scope the date reading to one AND)
=======
		const cond = convertLeaf(e, attributes, joined);
>>>>>>> 4167bc2ce (Keep a quoted pair one range inside an OR arm, and check string keys directly)
=======
		const cond = convertLeaf(e, attributes, floors);
>>>>>>> a1cc3f15b (Pass each nested AND the lower bounds that hold beside it)
		if (cond && attributes) markWholeNull(cond, attributes);
>>>>>>> 5078fb01a (Compare a date-only SQL bound with stored timestamps by time on untyped columns)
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
		// `v >= 0` selects '-5' through the index, so the row filter that answers `v <= '20.0'` reads both
		if (cond === undefined && floors?.length)
			for (const floor of floorsBeside(quotedCeiling(e), floors, attributes)) (reread ??= new Set()).add(floor);
	}
	if (reread) residuals.push(...reread);
	const result: ConvertResult = { conditions: fuseRangeBounds(conditions, attributes), operator: 'and' };
	if (residuals.length > 0) {
		const read = quoted && joined.some(holdsPartialDate) ? readDateBounds(residuals, joined, attributes) : residuals;
		result.residual = read.length === 1 ? read[0] : { kind: 'logical', op: 'and', args: read };
	}
	return result;
}

/**
 * `exprs` with the date text bounds on untyped columns read by time, as `readMixedRange` reads them for an index.
 * `joined` holds every condition that has to hold together with them, themselves included. A full ISO date keeps the
 * text order, which puts every number below it, unless one of those bounds its column by a partial date: with one side
 * read by time and the other as text, the range would be open.
 */
function readDateBounds(exprs: ExprNode[], joined: ExprNode[], attributes: IndexedAttribute[]): ExprNode[] {
	return mapChanged(exprs, (expr) => {
		if (expr.kind === 'logical') {
			const others = joined.filter((other) => other !== expr);
			const args = mapChanged(expr.args, (arg) => {
				const parts = flattenAnd(arg);
				const read = readDateBounds(parts, [...others, ...parts], attributes);
				return read === parts ? arg : andAll(read);
			});
			return args === expr.args ? expr : { ...expr, args };
		}
		if (expr.kind === 'between') {
			const ends = branchesOf(expr) ?? splitBetween(expr);
			const beside = [...joined, ...ends];
			const read = ends.map((end) => dateBoundOf(end, attributes));
			if (!read.some((bound) => bound && boundsByTime(bound, beside))) return expr;
			return { kind: 'logical', op: expr.negated ? 'or' : 'and', args: ends.map((end, index) => read[index] ?? end) };
		}
		const bound = dateBoundOf(expr, attributes);
		return bound && boundsByTime(bound, joined) ? bound : expr;
	});
}

type DateBound = Extract<ExprNode, { kind: 'dateBound' }>;

function dateBoundOf(expr: ExprNode, attributes: IndexedAttribute[]): DateBound | undefined {
	const range = rangeLeaf(expr);
	const epoch = typeof range?.value === 'string' ? dateTextEpoch(range.value) : undefined;
	if (epoch === undefined || !isUntyped(findAttribute(range!.column, attributes))) return undefined;
	const { column, op, value } = range!;
	return { kind: 'dateBound', expr: { kind: 'column', name: column }, op, text: value as string, epoch };
}

function boundsByTime({ expr, op, text, epoch }: DateBound, joined: ExprNode[]): boolean {
	if (isPartial(text, epoch)) return true;
	const { name } = expr as Extract<ExprNode, { kind: 'column' }>;
	const anyBranch = op === '<' || op === '<=';
	return joined.some((other) => boundsByPartialDate(other, name, anyBranch));
}

/** Whether date text is other than a full ISO date: without a time or a zone, or naming no real time. */
const isPartial = (text: string, epoch: number) => !(epoch === epoch && ISO_DATE.test(text));

function isPartialDate(value: unknown): boolean {
	const epoch = typeof value === 'string' ? dateTextEpoch(value) : undefined;
	return epoch !== undefined && isPartial(value as string, epoch);
}

/** Whether a partial date bounds `column` in `expr`: on either side if it has to hold, and from below in any branch. */
function boundsByPartialDate(expr: ExprNode, column: string, anyBranch: boolean): boolean {
	if (branchesOf(expr)) return anyBranch && holdsPartialFloor(expr, column);
	return rangesOf(expr).some((range) => range.column === column && isPartialDate(range.value));
}

function holdsPartialFloor(expr: ExprNode, column: string): boolean {
	if (expr.kind === 'logical') return expr.args.some((arg) => holdsPartialFloor(arg, column));
	if (expr.kind !== 'between') {
		const range = rangeLeaf(expr);
		return range?.column === column && LOWER_COMPARATORS[range.comparator] !== undefined && isPartialDate(range.value);
	}
	// two date ends are read alike, so a partial one makes the end that bounds from below a floor by time
	const ends = splitBetween(expr).map(rangeLeaf);
	const floor = ends.find(
		(end) => end?.column === column && (LOWER_COMPARATORS[end.comparator] === undefined) === Boolean(expr.negated)
	);
	return isDateText(floor?.value) && ends.some((end) => isPartialDate(end?.value));
}

const isDateText = (value: unknown) => typeof value === 'string' && dateTextEpoch(value) !== undefined;

function holdsPartialDate(expr: ExprNode): boolean {
	if (expr.kind === 'logical') return expr.args.some(holdsPartialDate);
	const ends = expr.kind === 'between' ? splitBetween(expr) : [expr];
	return ends.some((end) => isPartialDate(rangeLeaf(end)?.value));
}

function branchesOf(expr: ExprNode): ExprNode[] | undefined {
	if (expr.kind === 'logical' && expr.op !== 'and') return expr.args;
	if (expr.kind !== 'between' || !expr.negated) return undefined;
	return [
		{ kind: 'binop', op: '<', left: expr.expr, right: expr.low },
		{ kind: 'binop', op: '>', left: expr.expr, right: expr.high },
	];
}

const isText = (expr: ExprNode) => expr.kind === 'literal' && typeof expr.value === 'string';
function holdsQuotedRange(expr: ExprNode): boolean {
	if (expr.kind === 'logical') return expr.args.some(holdsQuotedRange);
	if (expr.kind === 'between') return isText(expr.expr) || isText(expr.low) || isText(expr.high);
	return expr.kind === 'binop' && expr.op in RANGE_COMPARATORS && (isText(expr.left) || isText(expr.right));
}

function mapChanged(items: ExprNode[], change: (item: ExprNode) => ExprNode): ExprNode[] {
	const changed = items.map(change);
	return changed.some((item, index) => item !== items[index]) ? changed : items;
}

const andAll = (args: ExprNode[]): ExprNode => (args.length === 1 ? args[0] : { kind: 'logical', op: 'and', args });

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

<<<<<<< HEAD
=======
interface RangeLeaf {
	column: string;
	value: unknown;
	comparator: 'lt' | 'le' | 'gt' | 'ge';
	op: RangeOp;
}

const RANGE_COMPARATORS = { '<': 'lt', '<=': 'le', '>': 'gt', '>=': 'ge' } as const;
const RANGE_OPS = { lt: '<', le: '<=', gt: '>', ge: '>=' } as const;

function rangeLeaf(e: ExprNode): RangeLeaf | undefined {
	if (e.kind !== 'binop') return undefined;
	const base = RANGE_COMPARATORS[e.op as RangeOp];
	const colLit = base && pickColumnAndLiteral(e.left, e.right);
	if (!colLit || colLit.value == null) return undefined;
	const comparator = (colLit.reversed ? REVERSED_COMPARATOR[base] : base) as RangeLeaf['comparator'];
	return { column: colLit.column, value: colLit.value, comparator, op: RANGE_OPS[comparator] };
}

function splitBetween(expr: Extract<ExprNode, { kind: 'between' }>): ExprNode[] {
	return [
		{ kind: 'binop', op: '>=', left: expr.expr, right: expr.low },
		{ kind: 'binop', op: '<=', left: expr.expr, right: expr.high },
	];
}

function rangesOf(expr: ExprNode): RangeLeaf[] {
	if (expr.kind === 'between') return expr.negated ? [] : splitBetween(expr).flatMap(rangesOf);
	if (expr.kind === 'logical') return expr.op === 'and' ? expr.args.flatMap(rangesOf) : [];
	const range = rangeLeaf(expr);
	return range ? [range] : [];
}

function isUntyped(attribute: IndexedAttribute | undefined): boolean {
	if (attribute?.elementType !== undefined) return false;
	return attribute?.type === undefined || attribute.type === 'Any';
}

function quotedCeiling(expr: ExprNode): string | undefined {
	if (!holdsQuotedRange(expr)) return undefined;
	return rangesOf(expr).find((range) => typeof range.value === 'string' && UPPER_COMPARATORS[range.comparator])?.column;
}

function floorsAmong(joined: ExprNode[]): ExprNode[] {
	return joined.filter((expr) => {
		const range = rangeLeaf(expr);
		return range && typeof range.value !== 'string' && LOWER_COMPARATORS[range.comparator];
	});
}

function floorsBeside(
	column: string | undefined,
	floors: ExprNode[],
	attributes: IndexedAttribute[] | undefined
): ExprNode[] {
	const attribute = column === undefined ? undefined : findAttribute(column, attributes);
	if (!attribute?.indexed || !isUntyped(attribute)) return [];
	return floors.filter((floor) => rangeLeaf(floor)!.column === column);
}

// a quoted range leaf on an indexed untyped attribute, whose two bounds `readRange` reads together
function quotedRange(
	e: ExprNode,
	attributes: IndexedAttribute[] | undefined
): (RangeLeaf & { value: string }) | undefined {
	const range = e.kind === 'binop' && holdsQuotedRange(e) ? rangeLeaf(e) : undefined;
	const attribute = range && findAttribute(range.column, attributes);
	return attribute?.indexed && isUntyped(attribute) ? (range as RangeLeaf & { value: string }) : undefined;
}

// the ends of an AND of one lower and one upper quoted bound on one attribute
function quotedPair(expr: ExprNode, attributes: IndexedAttribute[] | undefined): RangeLeaf[] | undefined {
	if (expr.kind !== 'logical' || expr.op !== 'and' || expr.args.length !== 2) return undefined;
	const low = quotedRange(expr.args[0], attributes);
	const high = low && quotedRange(expr.args[1], attributes);
	if (!high || low.column !== high.column) return undefined;
	const sameSide = Boolean(LOWER_COMPARATORS[low.comparator]) === Boolean(LOWER_COMPARATORS[high.comparator]);
	return sameSide ? undefined : [low, high];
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

<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
>>>>>>> 5078fb01a (Compare a date-only SQL bound with stored timestamps by time on untyped columns)
=======
interface ColumnBounds {
	column: string;
	bounds: [value: unknown, comparator: RangeLeaf['comparator']][];
}
interface MixedBound extends ColumnBounds {
	expr: ExprNode;
}
interface MixedBounds {
	floors: MixedBound[];
	ceilings: MixedBound[];
}
const NO_BOUNDS: MixedBounds = { floors: [], ceilings: [] };

const isQuotedCeiling = ({ bounds }: ColumnBounds) =>
	bounds.some(([value, comparator]) => typeof value === 'string' && UPPER_COMPARATORS[comparator] != null);
const isUnquotedFloor = ({ bounds }: ColumnBounds) =>
	bounds.every(([value, comparator]) => typeof value !== 'string' && LOWER_COMPARATORS[comparator] != null);

const isWithheld = ({ bounds }: ColumnBounds) =>
	bounds.some(([value]) => typeof value === 'string' && isAmbiguousKey(value, stringToNumber(value)));

const isText = (expr: ExprNode) => expr.kind === 'literal' && typeof expr.value === 'string';
const mayBeQuotedRange = (expr: ExprNode) =>
	expr.kind === 'binop' &&
	(isText(expr.right) || isText(expr.left)) &&
	REVERSED_COMPARATOR[BINARY_TO_COMPARATOR[expr.op]] !== undefined;
function mayHoldQuotedCeiling(expr: ExprNode): boolean {
	if (expr.kind === 'logical') return expr.args.some(mayHoldQuotedCeiling);
	return expr.kind === 'between' ? isText(expr.high) : mayBeQuotedRange(expr);
}

function untypedBounds(expr: ExprNode, attributes: IndexedAttribute[] | undefined): ColumnBounds | undefined {
	if (expr.kind === 'binop') {
		const range = untypedIndexedRange(expr, attributes);
		// a number seek cannot read a bigint
		if (!range || typeof range.value === 'bigint') return undefined;
		return { column: range.column, bounds: [[range.value, range.comparator]] };
	}
	let args: ExprNode[];
	if (expr.kind === 'between' && !expr.negated) args = splitBetween(expr);
	else if (expr.kind === 'logical' && expr.op === 'and') args = expr.args;
	else return undefined;
	let all: ColumnBounds | undefined;
	for (const arg of args) {
		const range = untypedBounds(arg, attributes);
		if (!range || (all && all.column !== range.column)) return undefined;
		if (all) all.bounds.push(...range.bounds);
		else all = range;
	}
	return all;
}

/**
 * Reads an unquoted lower bound and a quoted upper one on an untyped column as one range wherever both have to hold,
 * as `v BETWEEN 0 AND '20'` is: the index alone selects '-5' for each of them. A bound inside an OR is paired with
 * those outside it (`outer`), so the other branches of that OR select what they did.
 */
function pairMixedBounds(
	conjuncts: ExprNode[],
	attributes: IndexedAttribute[] | undefined,
	outer: MixedBounds = NO_BOUNDS
): ExprNode[] {
	if (outer === NO_BOUNDS && !conjuncts.some(mayHoldQuotedCeiling)) return conjuncts;
	const own: MixedBounds = { floors: [], ceilings: [] };
	let holdsOr = false;
	for (const expr of conjuncts) {
		if (expr.kind === 'logical' && expr.op === 'or') holdsOr = true;
		const range = untypedBounds(expr, attributes);
		if (!range) continue;
		if (isQuotedCeiling(range)) own.ceilings.push({ ...range, expr });
		else if (isUnquotedFloor(range)) own.floors.push({ ...range, expr });
	}
	const hasOwn = own.floors.length > 0 || own.ceilings.length > 0;
	if (!holdsOr && !hasOwn) return conjuncts;
	const inside = hasOwn
		? { floors: [...outer.floors, ...own.floors], ceilings: [...outer.ceilings, ...own.ceilings] }
		: outer;
	const paired: ExprNode[] = [];
	for (const expr of conjuncts) {
		if (expr.kind === 'logical' && expr.op === 'or') {
			paired.push(pairInArms(expr, attributes, inside));
			continue;
		}
		const ceiling = own.ceilings.find((bound) => bound.expr === expr);
		const floor = ceiling ? undefined : own.floors.find((bound) => bound.expr === expr);
		if (ceiling) paired.push(besides(ceiling, inside.floors));
		else if (!floor) paired.push(expr);
		// a withheld range drives no scan, which the floor alone still can
		else if (!own.ceilings.some((bound) => bound.column === floor.column && !isWithheld(bound)))
			paired.push(besides(floor, outer.ceilings));
	}
	return paired.length === conjuncts.length && paired.every((expr, index) => expr === conjuncts[index])
		? conjuncts
		: paired;
}

function pairInArms(
	expr: Extract<ExprNode, { kind: 'logical' }>,
	attributes: IndexedAttribute[] | undefined,
	outer: MixedBounds
): ExprNode {
	let changed = false;
	const args = expr.args.map((arm): ExprNode => {
		const parts = flattenAnd(arm);
		const paired = pairMixedBounds(parts, attributes, outer);
		if (paired === parts) return arm;
		changed = true;
		return paired.length === 1 ? paired[0] : { kind: 'logical', op: 'and', args: paired };
	});
	return changed ? { ...expr, args } : expr;
}

function besides(bound: MixedBound, others: MixedBound[]): ExprNode {
	const args = others.filter((other) => other.column === bound.column).map((other) => other.expr);
	return args.length > 0 ? { kind: 'logical', op: 'and', args: [bound.expr, ...args] } : bound.expr;
}

>>>>>>> 3dbff2cb9 (Read a number and a quoted bound together only where both must hold)
=======
>>>>>>> a919fe852 (Leave the number its own condition, and scope the date reading to one AND)
function flattenAnd(expr: ExprNode): ExprNode[] {
	if (expr.kind === 'logical' && expr.op === 'and') {
=======
function flattenAnd(expr: ExprNode, keeps?: (and: ExprNode) => boolean): ExprNode[] {
	if (expr.kind === 'logical' && expr.op === 'and' && !keeps?.(expr)) {
>>>>>>> a1cc3f15b (Pass each nested AND the lower bounds that hold beside it)
		const out: ExprNode[] = [];
		for (const a of expr.args) out.push(...flattenAnd(a, keeps));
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
 * Deliberately limited to the primary key. The PK is always typed, so
 * Table.search's prepareConditions coerces the fused bounds to the key type and
 * the single seek's start/end always match stored-key ordering. A non-PK indexed
 * attribute may be UNTYPED (e.g. system `hdb_job.start_datetime`): coercion is
 * skipped, so a string literal against numeric storage would make the fused seek
 * return nothing. The two-condition path tolerates that mismatch via its
 * in-memory filter (JS type-juggling), so we leave non-PK ranges unfused.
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
=======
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
	return seeks.map(({ comparator, value, check }) =>
		check ? { attribute, comparator, value, [STRING_CHECK]: check } : { attribute, comparator, value }
	);
}

<<<<<<< HEAD
<<<<<<< HEAD
// `joined` holds the expressions AND-ed with `expr`, which can be one of them
function convertLeaf(
	expr: ExprNode,
	attributes: IndexedAttribute[] | undefined,
	joined: ExprNode[]
): ConditionNode | undefined {
>>>>>>> 634b56163 (Check a mixed range's strings on the index seek, and close mixed date ranges)
=======
function convertLeaf(expr: ExprNode, attributes: IndexedAttribute[] | undefined): ConditionNode | undefined {
>>>>>>> 3dbff2cb9 (Read a number and a quoted bound together only where both must hold)
=======
function convertRange(
	expr: ExprNode,
	column: string,
	bounds: Bound[],
	attributes: IndexedAttribute[] | undefined,
	floors: ExprNode[] | undefined
): ConditionNode | undefined {
	const beside = floors?.length ? floorsBeside(quotedCeiling(expr), floors, attributes) : undefined;
	const read = beside?.map((floor): Bound => {
		const { value, comparator } = rangeLeaf(floor)!;
		return [value, comparator];
	});
	const seeks = seeksOf(readRange(bounds, findAttribute(column, attributes), read));
	return seeks && splitRange(column, seeks);
}

function convertLeaf(
	expr: ExprNode,
	attributes: IndexedAttribute[] | undefined,
	floors?: ExprNode[]
): ConditionNode | undefined {
>>>>>>> a919fe852 (Leave the number its own condition, and scope the date reading to one AND)
	switch (expr.kind) {
		case 'binop': {
			const baseComparator = BINARY_TO_COMPARATOR[expr.op];
			if (!baseComparator) return undefined;
			const colLit = pickColumnAndLiteral(expr.left, expr.right);
			if (!colLit) return undefined;
			const comparator = colLit.reversed ? (REVERSED_COMPARATOR[baseComparator] ?? baseComparator) : baseComparator;
			// a range against NULL is UNKNOWN for every row, where a pushed null bound would open the range; the
			// residual's three-valued logic answers it (a NULL literal normalizes to `undefined`)
			if (colLit.value == null && comparator !== 'equals' && comparator !== 'ne') return undefined;
			const attribute = colLit.column;
<<<<<<< HEAD
=======
			if (comparator !== 'equals' && comparator !== 'ne')
				return convertRange(expr, attribute, [[colLit.value, comparator]], attributes, floors);
			const seeks = seeksOf(readBound(colLit.value, findAttribute(attribute, attributes), comparator));
			if (!seeks) return undefined;
>>>>>>> a919fe852 (Leave the number its own condition, and scope the date reading to one AND)
			// `=` matches either form (OR); `!=` must NOT match either form, and (SQL
			// three-valued logic / legacy AlaSQL) must also exclude NULLs, so it's an
			// AND that includes an explicit not-null guard.
			if (comparator === 'ne' && colLit.value !== null) {
				const conditions: ConditionNode[] = equalityBranches(attribute, colLit.value, 'ne');
				// `col != X` is UNKNOWN (not true) for a NULL col, so NULL rows are
				// excluded — match legacy by AND-ing an `IS NOT NULL` guard.
				conditions.push({ attribute, comparator: 'ne', value: null });
				return { conditions, operator: 'and' };
			}
<<<<<<< HEAD
			if (comparator === 'equals') {
				const branches = equalityBranches(attribute, colLit.value, 'equals');
				if (branches.length > 1) return { conditions: branches, operator: 'or' };
			}
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
			return { attribute, comparator, value: colLit.value };
=======
			// the index orders every string after the number, so beside a quoted upper bound it would select '-5' for 0
			if (typeof colLit.value !== 'string' && LOWER_COMPARATORS[comparator]) {
				const range = untypedIndexedRange(expr, attributes);
				if (range && hasQuotedCeiling(predicate, attribute)) seeks[0].check = aboveNumber(colLit.value, comparator);
			}
=======
			const lower = LOWER_COMPARATORS[comparator];
			if (
				lower &&
				typeof colLit.value !== 'string' &&
				joined.some((other) => other !== expr && hasQuotedCeiling(other, attribute)) &&
				untypedIndexedRange(expr, attributes)
			)
				return splitRange(attribute, readCheckedFloor(colLit.value, lower));
>>>>>>> 5356f5b59 (Check strings only for a quoted bound AND-ed with the number)
=======
>>>>>>> 3dbff2cb9 (Read a number and a quoted bound together only where both must hold)
			return splitRange(attribute, seeks);
>>>>>>> 634b56163 (Check a mixed range's strings on the index seek, and close mixed date ranges)
=======
			const branches = equalityBranches(attribute, colLit.value, seeks);
			return branches.length > 1 ? { conditions: branches, operator: 'or' } : branches[0];
>>>>>>> a919fe852 (Leave the number its own condition, and scope the date reading to one AND)
		}
		case 'in': {
			if (expr.expr.kind !== 'column') return undefined;
			if (!Array.isArray(expr.list)) return undefined;
			const attribute = expr.expr.name;
			const variants: unknown[] = [];
			const seen = new Set<unknown>();
			for (const item of expr.list) {
				if (item.kind !== 'literal') return undefined;
				// Legacy AlaSQL evaluates IN with loose (`==`) membership, so a quoted
				// numeric (`id IN ('5')`) matches a numeric value (and vice versa).
				// Single `=` is NOT loose in legacy, so this coercion is IN-only.
				// Expanding to both forms keeps each branch an indexed equality lookup.
				for (const variant of looseEqualVariants(item.value)) {
					if (!seen.has(variant)) {
						seen.add(variant);
						variants.push(variant);
					}
				}
			}
			const conditions: ConditionNode[] = variants.map((v) => ({
				attribute,
				comparator: expr.negated ? 'ne' : 'equals',
				value: v,
			}));
			if (expr.negated) {
				// `col NOT IN (a, b)` is `col != a AND col != b AND col IS NOT NULL`:
				// a NULL col yields UNKNOWN (excluded), matching legacy AlaSQL 3VL.
				// Mirror the `!=` path's explicit not-null guard (without it, a NULL
				// row is returned by the new engine but dropped by legacy — a silent
				// divergence when the NOT IN is ANDed with another indexed conjunct).
				conditions.push({ attribute, comparator: 'ne', value: null });
			}
			return { conditions, operator: expr.negated ? 'and' : 'or' };
		}
		case 'between': {
			if (expr.expr.kind !== 'column') return undefined;
			if (expr.low.kind !== 'literal' || expr.high.kind !== 'literal') return undefined;
			if (expr.negated || expr.low.value == null || expr.high.value == null) return undefined;
<<<<<<< HEAD
			return {
				attribute: expr.expr.name,
				comparator: 'between',
				value: [expr.low.value, expr.high.value],
			};
=======
			const bounds: Bound[] = [
				[expr.low.value, 'ge'],
				[expr.high.value, 'le'],
			];
<<<<<<< HEAD
			return convertRange(expr, expr.expr.name, bounds, attributes, joined);
>>>>>>> a919fe852 (Leave the number its own condition, and scope the date reading to one AND)
=======
			return convertRange(expr, expr.expr.name, bounds, attributes, floors);
>>>>>>> a1cc3f15b (Pass each nested AND the lower bounds that hold beside it)
		}
		case 'like': {
			if (expr.expr.kind !== 'column') return undefined;
			const name = expr.expr.name;
			if (attributes?.find((attribute) => attribute.name === name)?.type !== 'String') return undefined;
			if (expr.pattern.kind !== 'literal' || typeof expr.pattern.value !== 'string') return undefined;
			if (expr.negated) return undefined;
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
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
			const sub: ConditionNode[] = [];
			for (const a of expr.args) {
<<<<<<< HEAD
				const c = leafToCondition(a, attributes);
=======
				const c = convertLeaf(a, attributes, predicate);
>>>>>>> 634b56163 (Check a mixed range's strings on the index seek, and close mixed date ranges)
=======
=======
>>>>>>> a919fe852 (Leave the number its own condition, and scope the date reading to one AND)
=======
>>>>>>> 90e0da591 (Join only one lower and one upper quoted bound, as main does)
			if (expr.op === 'and' && expr.args.length === 2) {
				const [low, high] = expr.args.map((arg) => quotedRange(arg, attributes));
				if (
					low &&
					high &&
					low.column === high.column &&
					Boolean(LOWER_COMPARATORS[low.comparator]) !== Boolean(LOWER_COMPARATORS[high.comparator])
				) {
<<<<<<< HEAD
<<<<<<< HEAD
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
=======
			const range = expr.op === 'and' ? untypedBounds(expr, attributes) : undefined;
			if (range?.bounds.some(([value]) => typeof value === 'string')) {
				const seeks = seeksOf(readRange(range.bounds, findAttribute(range.column, attributes)));
				return seeks && splitRange(range.column, seeks);
>>>>>>> 3dbff2cb9 (Read a number and a quoted bound together only where both must hold)
=======
=======
>>>>>>> 90e0da591 (Join only one lower and one upper quoted bound, as main does)
					const bounds: Bound[] = [
						[low.value, low.comparator],
						[high.value, high.comparator],
					];
					return convertRange(expr, low.column, bounds, attributes, joined);
<<<<<<< HEAD
=======
			if (expr.op === 'and') {
				const ranges = expr.args.map((arg) => quotedRange(arg, attributes));
				const column = ranges[0]?.column;
				if (column !== undefined && ranges.every((range) => range?.column === column)) {
					const bounds = ranges.map((range): Bound => [range!.value, range!.comparator]);
					return convertRange(expr, column, bounds, attributes, joined);
>>>>>>> afe5ab6f8 (Read every quoted bound one AND puts on a column as one range)
=======
>>>>>>> 90e0da591 (Join only one lower and one upper quoted bound, as main does)
=======
			const pair = quotedPair(expr, attributes);
			if (pair) {
				const bounds = pair.map(({ value, comparator }): Bound => [value, comparator]);
				return convertRange(expr, pair[0].column, bounds, attributes, floors);
			}
			let args = expr.args;
			let beside: ExprNode[] | undefined;
			if (expr.op === 'and') {
				beside = floors ?? [];
				if (!floors && holdsQuotedRange(expr)) {
					beside = floorsAmong(flattenAnd(expr));
					args = fuseQuotedRanges(
						flattenAnd(expr, (part) => quotedPair(part, attributes) !== undefined),
						attributes
					);
>>>>>>> a1cc3f15b (Pass each nested AND the lower bounds that hold beside it)
				}
>>>>>>> a919fe852 (Leave the number its own condition, and scope the date reading to one AND)
			}
			const sub: ConditionNode[] = [];
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
			for (const a of expr.args) {
<<<<<<< HEAD
=======
			for (const a of fused && fused !== parts ? fused : expr.args) {
>>>>>>> 90e0da591 (Join only one lower and one upper quoted bound, as main does)
=======
			for (const a of args) {
>>>>>>> a1cc3f15b (Pass each nested AND the lower bounds that hold beside it)
				const c = convertLeaf(a, attributes, beside);
>>>>>>> 5356f5b59 (Check strings only for a quoted bound AND-ed with the number)
=======
				const c = convertLeaf(a, attributes);
>>>>>>> 3dbff2cb9 (Read a number and a quoted bound together only where both must hold)
=======
			for (const a of beside ?? expr.args) {
				const c = convertLeaf(a, attributes, beside);
>>>>>>> a919fe852 (Leave the number its own condition, and scope the date reading to one AND)
=======
			for (const a of parts ? fuseQuotedRanges(parts, attributes) : expr.args) {
				const c = convertLeaf(a, attributes, parts);
>>>>>>> 4167bc2ce (Keep a quoted pair one range inside an OR arm, and check string keys directly)
=======
			for (const a of expr.args) {
=======
			for (const a of parts ? fuseQuotedRanges(parts, attributes) : expr.args) {
>>>>>>> 972a46a84 (Read a quoted pair in an OR arm as one range, and both ends of a window alike)
				const c = convertLeaf(a, attributes, beside);
>>>>>>> 80b3e2dd5 (Leave a condition inside an OR arm the tree main builds)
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
	}
	if (typeof value === 'number' && Number.isFinite(value)) {
		return [value, String(value)];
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
 * Equality/inequality branches for `col = X` / `col != X`, expanding a quoted
 * boolean literal to also cover the real boolean (legacy AlaSQL coercion). Each
 * branch stays an indexed equality lookup. The string branch is kept so a genuine
 * string column still matches; the boolean branch is added only when the literal
 * is `'true'`/`'false'`. (Numeric strings are NOT expanded for single `=`/`!=` —
 * legacy keeps those strict — so this is boolean-only, unlike the IN path.)
 */
function equalityBranches(attribute: string, value: unknown, comparator: 'equals' | 'ne'): DirectCondition[] {
	const branches: DirectCondition[] = [{ attribute, comparator, value }];
	const boolValue = booleanVariant(value);
	if (boolValue !== undefined) branches.push({ attribute, comparator, value: boolValue });
	return branches;
}
