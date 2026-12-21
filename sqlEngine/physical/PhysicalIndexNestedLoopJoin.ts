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
				const value = probeValue(outerKey, opts.innerAttributeType, opts.innerAttribute);
				let matched = false;
				if (value !== undefined) {
					const target = buildProbeTarget(opts, value, innerSelect);
					// the hash join's equality: an index entry can also be an element of a list or another type's value
					const key = valueKey(outerKey);
					for await (const innerRow of resource.search(target)) {
						if (valueKey(innerRow[opts.innerAttribute]) !== key) continue;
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

// The value to look up in the inner index, or undefined when no inner value can be hash-join-equal (`valueKey`) to
// the key. Table.search skips its URL reading for the probe (`SQL_VALUE`), so the key is read here by the inner
// attribute's type: Dates are indexed as epoch numbers, a BigInt attribute holds bigints.
function probeValue(value: unknown, innerType: string | undefined, innerAttribute: string): unknown {
	if (neverEqual(value)) return undefined;
	if (typeof value === 'object' && !(value instanceof Date))
		throw new EngineRuntimeError(
			`a join key of "${innerAttribute}" is an array or object, which its index cannot look up; join on a scalar value`
		);
	switch (innerType) {
		case 'BigInt':
			if (typeof value === 'number') return Number.isInteger(value) ? BigInt(value) : undefined;
			return typeof value === 'bigint' ? value : undefined;
		case 'Int':
		case 'Long':
		case 'Float':
			if (typeof value === 'number') return value;
			return typeof value === 'bigint' ? numberOf(value, innerType) : undefined;
		case 'Boolean':
			return typeof value === 'boolean' ? value : undefined;
		case 'String':
			if (value instanceof Date) return isoText(value);
			return typeof value === 'string' ? value : undefined;
		case 'Date':
			if (value instanceof Date) return epochOf(value);
			return typeof value === 'string' && isoText(new Date(value)) === value ? new Date(value).getTime() : undefined;
	}
	return value instanceof Date ? epochOf(value) : value;
}

function numberOf(value: bigint, innerType: string): number | undefined {
	const number = equalNumber(value);
	if (innerType === 'Float' || number === undefined) return number;
	// Long holds ±2^53 as well; past its range, Table.search refuses the number's exponent form
	const limit = innerType === 'Long' ? 2 ** 53 : Number.MAX_SAFE_INTEGER;
	return Math.abs(number) <= limit ? number : undefined;
}

function epochOf(date: Date): number | undefined {
	const time = date.getTime();
	return time === time ? time : undefined;
}

// a Date's `valueKey` is its JSON text
function isoText(date: Date): string | undefined {
	return epochOf(date) === undefined ? undefined : date.toISOString();
}

function buildProbeTarget(opts: IndexNLJoinOptions, value: unknown, innerSelect: unknown[]): Record<string, unknown> {
	const probe: ConditionNode = { attribute: opts.innerAttribute, value, comparator: 'equals' };
	let conditions: ConditionNode[];
	if (opts.innerBaseConditions.length === 0) {
		conditions = [probe];
	} else if (opts.innerOperator === 'and') {
		conditions = [...opts.innerBaseConditions, probe];
	} else {
		conditions = [{ conditions: opts.innerBaseConditions, operator: 'or' }, probe];
	}
	const target: Record<string | symbol, unknown> = { conditions, operator: 'and', allowFullScan: false };
	target[SQL_VALUE] = true;
	if (innerSelect) target.select = innerSelect;
	return target;
}
