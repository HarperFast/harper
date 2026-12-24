/**
 * PhysicalSort: in-memory sort with a configurable row cap.
 *
 * Used only when the optimizer's sort-from-index rule could not push the
 * sort into Table.search. Buffers up to maxSortRows rows; throws
 * EngineUnsupportedError if the input exceeds that cap so the router falls
 * back to legacy in 'auto' mode (runSelect fully materializes before
 * returning, so nothing has been emitted to the client when the cap trips).
 */

import type { SortNode } from '../parser/ast.ts';
import type { PhysicalOp } from './op.ts';
import type { Row, SqlEngineContext } from '../types.ts';
import { compileExpr } from '../expressions/compile.ts';
import { EventLoopBudget } from '../../utility/eventLoopBudget.ts';
import { EngineUnsupportedError } from '../errors.ts';
import { getSqlEngineConfig } from '../config.ts';
import { compareNumeric, textOf } from '../expressions/values.ts';

export function physicalSort(child: PhysicalOp, keys: SortNode[], qualified = false): PhysicalOp {
	const compiled = keys.map((k) => ({ get: compileExpr(k.expr, qualified).eval, descending: k.descending }));
	return {
		schema: child.schema,
		async *execute(ctx: SqlEngineContext): AsyncIterable<Row> {
			const cap = getSqlEngineConfig().maxSortRows;
			const buf: Row[] = [];
			const budget = new EventLoopBudget();
			for await (const row of child.execute(ctx)) {
				if (buf.length >= cap) {
					throw new EngineUnsupportedError(`in-memory sort exceeded maxSortRows (${cap})`);
				}
				buf.push(row);
			}
			// started here, so the read after the sort measures the sort and not the child's I/O
			budget.pause();
			buf.sort((a, b) => {
				for (const k of compiled) {
					const av = k.get(a);
					const bv = k.get(b);
					const cmp = compareValues(av, bv);
					if (cmp !== 0) return k.descending ? -cmp : cmp;
				}
				return 0;
			});
			const sorted = budget.pauseNow();
			if (sorted) await sorted;
			for (const row of buf) {
				const pause = budget.pause();
				if (pause) await pause;
				yield row;
			}
		},
	};
}

function compareValues(a: unknown, b: unknown): number {
	if (a == null && b == null) return 0;
	if (a == null) return -1;
	if (b == null) return 1;
	if (typeof a === 'number' && typeof b === 'number') return a - b;
	if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
	// an index holds a Date as its epoch number, which sorts before every string
	if (a instanceof Date) {
		if (typeof b === 'string') return -1;
		a = a.getTime();
	}
	if (b instanceof Date) {
		if (typeof a === 'string') return 1;
		b = b.getTime();
	}
	if (isNumeric(a) && isNumeric(b)) return compareNumeric(a, b);
	const as = textOf(a);
	const bs = textOf(b);
	return as < bs ? -1 : as > bs ? 1 : 0;
}

function isNumeric(v: unknown): v is number | bigint {
	return typeof v === 'number' || typeof v === 'bigint';
}
