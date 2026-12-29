/**
 * PhysicalIndexNestedLoopJoin: streams the outer (left) input and, for each
 * outer row, probes the inner table via Table.search on its indexed join key.
 *
 * This is the default join strategy when the inner join key is indexed: no full
 * inner scan, bounded memory (one inner result set at a time), and it composes
 * with the inner table's own pushed-down WHERE conditions.
 *
 * The probe equality is ANDed with the inner scan's base conditions. Inner
 * records are filtered by the inner residual (bare names), then qualified with
 * the inner alias and merged with the outer row; an optional join residual (the
 * non-equi remainder of ON) is checked on the merged row. LEFT joins null-fill
 * the inner columns when no inner row matches.
 */

import type { ExprNode } from '../parser/ast.ts';
import type { PhysicalOp } from './op.ts';
import type { Row, SqlEngineContext } from '../types.ts';
import type { ConditionNode } from '../optimizer/whereToConditions.ts';
import { compileExpr, compilePredicate, neverEqual } from '../expressions/compile.ts';
import { equalNumber, valueKey } from '../expressions/values.ts';
import { EngineRuntimeError } from '../errors.ts';
import { SQL_VALUE } from '../../resources/search.ts';
import type { SearchableTable } from './PhysicalIndexScan.ts';

export interface IndexNLJoinOptions {
	innerResource: unknown;
	innerAlias: string;
	/** Indexed inner attribute the probe equates against the outer key value. */
	innerAttribute: string;
	innerAttributeType?: string;
	/** the primary store looks up an array or binary key as one value, where a secondary index cannot */
	innerIsPrimaryKey?: boolean;
	/** Outer-side join-key expression (compiled in qualified mode). */
	outerKey: ExprNode;
	/** Inner scan's own pushed-down conditions, ANDed with the probe equality. */
	innerBaseConditions: ConditionNode[];
	innerOperator: 'and' | 'or';
	innerSelect?: string[];
	/** Inner single-table residual (bare names), applied to probe records. */
	innerResidual?: ExprNode;
	/** Non-equi remainder of the ON clause (qualified), applied to merged rows. */
	residualOn?: ExprNode;
	type: 'inner' | 'left';
	rightNullKeys: string[];
}

export function physicalIndexNestedLoopJoin(left: PhysicalOp, opts: IndexNLJoinOptions): PhysicalOp {
	const resource = opts.innerResource as SearchableTable;
	const outerKeyEval = compileExpr(opts.outerKey, true).eval;
	const innerResidual = opts.innerResidual ? compilePredicate(opts.innerResidual, false) : undefined;
	const residualOn = opts.residualOn ? compilePredicate(opts.residualOn, true) : undefined;
	const prefix = `${opts.innerAlias}.`;

	return {
		schema: [],
		async *execute(ctx: SqlEngineContext): AsyncIterable<Row> {
			let innerSelect = opts.innerSelect && resource._authorizeSelectedRelationships(opts.innerSelect, ctx.user);
			if (innerSelect && !innerSelect.includes(opts.innerAttribute))
				innerSelect = [...innerSelect, opts.innerAttribute];
			for await (const outerRow of left.execute(ctx)) {
				const outerKey = outerKeyEval(outerRow);
				const values = probeValues(outerKey, opts);
				let matched = false;
				if (values !== undefined) {
					const target = buildProbeTarget(opts, values, innerSelect);
					let key: string | undefined;
					for await (const innerRow of resource.search(target)) {
						// the hash join's equality: an index entry can also be a list's element or another type's value
						const innerKey = innerRow[opts.innerAttribute];
						if (
							innerKey !== outerKey &&
							!(innerKey instanceof Date && outerKey instanceof Date && innerKey.getTime() === outerKey.getTime()) &&
							valueKey(innerKey) !== (key ??= valueKey(outerKey))
						)
							continue;
						if (innerResidual && !innerResidual(innerRow)) continue;
						const merged: Row = { ...outerRow };
						for (const k of Object.keys(innerRow)) merged[prefix + k] = innerRow[k];
						if (residualOn && !residualOn(merged)) continue;
						matched = true;
						yield merged;
					}
				}
				if (!matched && opts.type === 'left') {
					const out: Row = { ...outerRow };
					for (const k of opts.rightNullKeys) out[k] = null;
					yield out;
				}
			}
		},
	};
}

// The values to look up in the inner index, or undefined when no inner value can be hash-join-equal (`valueKey`)
// to the key. Table.search skips its URL reading for the probe (`SQL_VALUE`), so the key is read here by the inner
// attribute's type: Dates are indexed as epoch numbers, and a Date's `valueKey` is its ISO text.
function probeValues(value: unknown, opts: IndexNLJoinOptions): unknown[] | undefined {
	if (neverEqual(value)) return undefined;
	if (typeof value === 'object' && !(value instanceof Date)) {
		if (
			opts.innerIsPrimaryKey &&
			(value instanceof Uint8Array || (Array.isArray(value) && value.length > 0 && value.every(isKeyPart)))
		)
			return [value];
		throw new EngineRuntimeError(
			`a join key of "${opts.innerAttribute}" is an array, object or binary value, which its index cannot look up; join on a scalar value`
		);
	}
	switch (opts.innerAttributeType) {
		case 'BigInt':
			if (typeof value === 'number') return Number.isInteger(value) ? [BigInt(value)] : undefined;
			return typeof value === 'bigint' ? [value] : undefined;
		case 'Int':
		case 'Long':
		case 'Float': {
			const number = typeof value === 'bigint' ? equalNumber(value) : value;
			return typeof number === 'number' ? [number] : undefined;
		}
		case 'Boolean':
			return typeof value === 'boolean' ? [value] : undefined;
		case 'String': {
			const text = value instanceof Date ? isoText(value) : value;
			return typeof text === 'string' ? [text] : undefined;
		}
		case 'Date': {
			const epoch = value instanceof Date ? epochOf(value) : typeof value === 'string' ? isoEpoch(value) : undefined;
			return epoch === undefined ? undefined : [epoch];
		}
	}
	// an untyped or ID attribute can hold a Date (indexed by its epoch) or the ISO text it serializes to
	if (value instanceof Date) {
		const epoch = epochOf(value);
		return epoch === undefined ? undefined : [epoch, value.toISOString()];
	}
	const epoch = typeof value === 'string' ? isoEpoch(value) : undefined;
	return epoch === undefined ? [value] : [value, epoch];
}

// what a composite primary key holds: scalars, binary values and nested keys
function isKeyPart(part: unknown): boolean {
	if (part === null) return true;
	if (Array.isArray(part)) return part.every(isKeyPart);
	return typeof part === 'object' ? part instanceof Uint8Array : part !== undefined;
}

function epochOf(date: Date): number | undefined {
	const time = date.getTime();
	return time === time ? time : undefined;
}

function isoText(date: Date): string | undefined {
	return epochOf(date) === undefined ? undefined : date.toISOString();
}

// the epoch of a Date whose `valueKey` is this text (`toISOString`: 24 or 27 characters, ending in Z)
function isoEpoch(text: string): number | undefined {
	if ((text.length !== 24 && text.length !== 27) || text.charCodeAt(text.length - 1) !== 90) return undefined;
	const date = new Date(text);
	return isoText(date) === text ? date.getTime() : undefined;
}

function buildProbeTarget(
	opts: IndexNLJoinOptions,
	values: unknown[],
	innerSelect: unknown[]
): Record<string, unknown> {
	const probe: ConditionNode =
		values.length === 1
			? { attribute: opts.innerAttribute, value: values[0], comparator: 'equals' }
			: {
					conditions: values.map((value) => ({ attribute: opts.innerAttribute, value, comparator: 'equals' })),
					operator: 'or',
				};
	let conditions: ConditionNode[];
	if (opts.innerBaseConditions.length === 0) {
		conditions = [probe];
	} else if (opts.innerOperator === 'and') {
		conditions = [...opts.innerBaseConditions, probe];
	} else {
		conditions = [{ conditions: opts.innerBaseConditions, operator: 'or' }, probe];
	}
	// a join reads what the inner table holds; one source fetch per outer row would not be a join
	const target: Record<string | symbol, unknown> = {
		conditions,
		operator: 'and',
		allowFullScan: false,
		fillsUncachedKeys: false,
	};
	target[SQL_VALUE] = true;
	if (innerSelect) target.select = innerSelect;
	return target;
}
