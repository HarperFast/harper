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
import { equalNumber } from '../expressions/values.ts';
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
			const innerSelect = opts.innerSelect && resource._authorizeSelectedRelationships(opts.innerSelect, ctx.user);
			for await (const outerRow of left.execute(ctx)) {
				const value = probeValue(outerKeyEval(outerRow), opts.innerAttributeType);
				let matched = false;
				if (value !== undefined) {
					const target = buildProbeTarget(opts, value, innerSelect);
					for await (const innerRow of resource.search(target)) {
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

// The value to probe with, or undefined for a key the hash join would match to no inner value. Table.search
// reads a probe by the inner attribute's type (coerceType): it refuses some bigint keys and reads others, and a
// string or boolean against BigInt, as another value.
function probeValue(value: unknown, innerType: string | undefined): unknown {
	if (neverEqual(value)) return undefined;
	if (innerType === 'BigInt') {
		return typeof value === 'bigint' || (typeof value === 'number' && Number.isInteger(value)) ? value : undefined;
	}
	if (typeof value !== 'bigint') return value;
	if (innerType === 'Date') return undefined;
	if (innerType !== 'Int' && innerType !== 'Long' && innerType !== 'Float') return value;
	const number = equalNumber(value);
	if (innerType === 'Float' || number === undefined) return number;
	// Long holds ±2^53 as well; past its range, Table.search refuses the number's exponent form
	const limit = innerType === 'Long' ? 2 ** 53 : Number.MAX_SAFE_INTEGER;
	return Math.abs(number) <= limit ? number : undefined;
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
	// a join reads what the inner table holds; one source fetch per outer row would not be a join
	const target: Record<string, unknown> = {
		conditions,
		operator: 'and',
		allowFullScan: false,
		fillsUncachedKeys: false,
	};
	if (innerSelect) target.select = innerSelect;
	return target;
}
