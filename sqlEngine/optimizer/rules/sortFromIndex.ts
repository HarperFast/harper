/**
 * Rule R7: sort-from-index detection.
 *
 * If a Sort's keys all reference indexed attributes on a leaf Scan and the
 * Sort sits directly above the Scan (with no Filter that would change row
 * order), push the sort into Scan.pushedSort so Table.search returns rows in
 * the requested order. A sort on a secondary index cannot drive a scan alone:
 * Table.search refuses it when full scans are off. The Resource API only supports a single primary sort
 * with an optional `next` chain; phase 1 only handles the single-key case.
 *
 * If pushdown is not possible the Sort stays in place and the executor sorts
 * in memory (capped by config.maxSortRows).
 */

import type { LogicalPlan } from '../../logical/op.ts';
import { whereToConditions, conditionUsesIndex, type ConditionNode } from '../whereToConditions.ts';

const EQUALITY = new Set(['equals', 'ne']);

// an `or` of seeks on the attribute that are not all equalities, as a quoted range on an untyped one reads
function isRangeUnion(condition: ConditionNode, attribute: string): boolean {
	if (!('conditions' in condition) || condition.operator !== 'or') return false;
	return condition.conditions.some(
		(leaf) => 'attribute' in leaf && leaf.attribute === attribute && !EQUALITY.has(leaf.comparator ?? 'equals')
	);
}

export function sortFromIndex(plan: LogicalPlan): LogicalPlan | null {
	return rewrite(plan);
}

function rewrite(plan: LogicalPlan): LogicalPlan {
	switch (plan.kind) {
		case 'Sort': {
			const child = rewrite(plan.input);
			if (child.kind === 'Scan' && !child.pushedSort) {
				if (plan.keys.length !== 1) return { ...plan, input: child };
				const key = plan.keys[0];
				if (key.expr.kind !== 'column') return { ...plan, input: child };
				const attribute = key.expr.name;
				const attributes = child.boundTable?.attributes;
				const column = attributes?.find((a) => a.name === attribute);
				if (!column?.indexed) return { ...plan, input: child };
				const { conditions } = whereToConditions(child.pushedFilter, attributes);
				if (!column.isPrimaryKey && !conditions.some((c) => conditionUsesIndex(c, attributes, true)))
					return { ...plan, input: child };
				// Table.search orders a scan by a range on the sort attribute only when the range is one condition
				if (conditions.some((c) => isRangeUnion(c, attribute))) return { ...plan, input: child };
				return { ...child, pushedSort: [key] };
			}
			return { ...plan, input: child };
		}
		case 'Project':
			return { ...plan, input: rewrite(plan.input) };
		case 'Filter':
			return { ...plan, input: rewrite(plan.input) };
		case 'Limit':
			return { ...plan, input: rewrite(plan.input) };
		case 'Distinct':
			return { ...plan, input: rewrite(plan.input) };
		default:
			return plan;
	}
}
