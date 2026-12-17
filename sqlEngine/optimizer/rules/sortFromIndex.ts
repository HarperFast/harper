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
=======
import { whereToConditions, conditionUsesIndex, holdsSpellings } from '../whereToConditions.ts';
>>>>>>> 08c9bb934 (fix(sql): push no sort onto a scan an ILIKE's spellings drive; keep a primary key's prefix whole)
=======
import { whereToConditions, conditionUsesIndex } from '../whereToConditions.ts';
>>>>>>> fd25f17fa (fix(sql): evaluate ILIKE as a residual on v2 instead of pushing case spellings to the index)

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
				const driving = whereToConditions(child.pushedFilter, attributes).conditions.filter((c) =>
					conditionUsesIndex(c, attributes, true)
				);
				if (!column.isPrimaryKey && driving.length === 0) return { ...plan, input: child };
				if (driving.some(holdsSpellings)) return { ...plan, input: child };
>>>>>>> 08c9bb934 (fix(sql): push no sort onto a scan an ILIKE's spellings drive; keep a primary key's prefix whole)
=======
				if (
					!column.isPrimaryKey &&
					!whereToConditions(child.pushedFilter, attributes).conditions.some((c) =>
						conditionUsesIndex(c, attributes, true)
					)
				)
					return { ...plan, input: child };
>>>>>>> fd25f17fa (fix(sql): evaluate ILIKE as a residual on v2 instead of pushing case spellings to the index)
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
