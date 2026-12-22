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
import { whereToConditions, conditionUsesIndex, holdsRangeUnion, rangeUnionOn } from '../whereToConditions.ts';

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
				// A split range on the sort attribute streams as an ordered union (`orderedUnion`) when it is the scan's
				// only condition: a more selective sibling must not be forced to follow it. Table.search orders no other
				// scan holding one.
				// a @rowAccess scope the search adds would be forced to follow it too
				const scoped = Boolean((child.boundTable?.resource as { rowAccess?: unknown } | undefined)?.rowAccess);
				const ordered = !scoped && conditions.length === 1 && rangeUnionOn(conditions[0]) === attribute;
				if (!ordered && conditions.some(holdsRangeUnion)) return { ...plan, input: child };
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
