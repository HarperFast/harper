/**
 * Rule R7: sort-from-index detection.
 *
 * If a Sort's keys all reference indexed attributes on a leaf Scan and the
 * Sort sits directly above the Scan (with no Filter that would change row
 * order), push the sort into Scan.pushedSort so Table.search returns rows in
 * the requested order. The Resource API only supports a single primary sort
 * with an optional `next` chain; phase 1 only handles the single-key case.
 *
 * If pushdown is not possible the Sort stays in place and the executor sorts
 * in memory (capped by config.maxSortRows).
 */

import type { LogicalPlan } from '../../logical/op.ts';
<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
=======
import { whereToConditions, conditionUsesIndex, holdsSpellings } from '../whereToConditions.ts';
>>>>>>> f101ddcbe (fix(sql): push no sort onto a scan an ILIKE's spellings drive; keep a primary key's prefix whole)
=======
import { whereToConditions, conditionUsesIndex } from '../whereToConditions.ts';
>>>>>>> 38e0ee9c7 (fix(sql): evaluate ILIKE as a residual on v2 instead of pushing case spellings to the index)
=======
import { whereToConditions, conditionUsesIndex, holdsRangeUnion, rangeUnionOn } from '../whereToConditions.ts';
>>>>>>> 6e9b30a52 (fix(sql): keep main's index-value reading and docs under the residual-only ILIKE guard)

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
<<<<<<< HEAD
				const indexed = child.boundTable?.attributes.some((a) => a.name === attribute && a.indexed);
				if (!indexed) return { ...plan, input: child };
=======
				const attributes = child.boundTable?.attributes;
				const column = attributes?.find((a) => a.name === attribute);
				if (!column?.indexed) return { ...plan, input: child };
<<<<<<< HEAD
<<<<<<< HEAD
				const driving = whereToConditions(child.pushedFilter, attributes).conditions.filter((c) =>
					conditionUsesIndex(c, attributes, true)
				);
				if (!column.isPrimaryKey && driving.length === 0) return { ...plan, input: child };
				if (driving.some(holdsSpellings)) return { ...plan, input: child };
>>>>>>> f101ddcbe (fix(sql): push no sort onto a scan an ILIKE's spellings drive; keep a primary key's prefix whole)
=======
				if (
					!column.isPrimaryKey &&
					!whereToConditions(child.pushedFilter, attributes).conditions.some((c) =>
						conditionUsesIndex(c, attributes, true)
					)
				)
					return { ...plan, input: child };
>>>>>>> 38e0ee9c7 (fix(sql): evaluate ILIKE as a residual on v2 instead of pushing case spellings to the index)
=======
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
>>>>>>> 6e9b30a52 (fix(sql): keep main's index-value reading and docs under the residual-only ILIKE guard)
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
