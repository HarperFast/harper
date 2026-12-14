/**
 * Lowers an ExprNode to a row-context closure.
 *
 * The compiler runs once per query at physical-plan time; the resulting
 * closure is invoked per row by Filter/Project operators. SQL three-valued
 * logic for AND/OR/NOT and comparisons is handled here so residual filters match
 * Resource API semantics (NULL → drop). Coercion is loose to match AlaSQL
 * behavior, except that a blank string is no number.
 */

import type { ExprNode } from '../parser/ast.ts';
import type { Row, SqlType } from '../types.ts';
import { EngineUnsupportedError } from '../errors.ts';
import { functionRegistry } from '../functions/registry.ts';
import { compileLike, type LikeMatcher } from './like.ts';
import { compareValues, looseEquals, stringToNumber, textReader, type TextReader } from './values.ts';

export interface CompiledExpr {
	eval(row: Row): unknown;
	type: SqlType;
}

/**
 * Compiles an expression to a per-row closure.
 *
 * When `qualified` is true (join queries), column references are looked up by
 * their canonical `<alias>.<name>` key — the binder has set `column.table` to
 * the owning alias and the scan output is keyed the same way (see
 * physical/PhysicalQualify). Single-table queries pass `qualified = false` and
 * columns resolve by bare name.
 */
export function compileExpr(expr: ExprNode, qualified = false): CompiledExpr {
	switch (expr.kind) {
		case 'literal':
			return { eval: () => expr.value, type: expr.sqlType };
		case 'column': {
			const key = qualified && expr.table ? `${expr.table}.${expr.name}` : expr.name;
			return { eval: (row) => row[key], type: 'unknown' };
		}
		case 'star':
			throw new EngineUnsupportedError('star expression cannot be compiled directly');
		case 'binop': {
			const l = compileExpr(expr.left, qualified);
			const r = compileExpr(expr.right, qualified);
			const readLeft = textReader();
			const readRight = textReader();
			const op = expr.op;
			const byElement = expr.byElement === true && (op === '!=' || op === '<>');
			return {
				eval: (row) => {
					const a = l.eval(row);
					const b = r.eval(row);
					if (byElement && b != null && Array.isArray(a)) return someElementDiffers(a, b, readLeft, readRight);
					if (byElement && a != null && Array.isArray(b)) return someElementDiffers(b, a, readRight, readLeft);
					return applyBinaryOp(op, a, b, readLeft, readRight);
				},
				type: arithmeticType(op),
			};
		}
		case 'logical': {
			if (expr.op === 'not') {
				const inner = compileExpr(expr.args[0], qualified);
				return {
					eval: (row) => {
						const v = inner.eval(row);
						if (v == null) return null;
						return !truthy(v);
					},
					type: 'boolean',
				};
			}
			const args = expr.args.map((a) => compileExpr(a, qualified));
			if (expr.op === 'and') {
				return {
					eval: (row) => {
						let sawNull = false;
						for (const a of args) {
							const v = a.eval(row);
							if (v == null) sawNull = true;
							else if (!truthy(v)) return false;
						}
						return sawNull ? null : true;
					},
					type: 'boolean',
				};
			}
			return {
				eval: (row) => {
					let sawNull = false;
					for (const a of args) {
						const v = a.eval(row);
						if (v == null) sawNull = true;
						else if (truthy(v)) return true;
					}
					return sawNull ? null : false;
				},
				type: 'boolean',
			};
		}
		case 'in': {
			if (!Array.isArray(expr.list)) {
				throw new EngineUnsupportedError('subquery IN list is not supported in phase 1');
			}
			const target = compileExpr(expr.expr, qualified);
			const list = expr.list.map((e) => compileExpr(e, qualified));
			const readTarget = textReader();
			const readItem = expr.list.map(textReader);
			const negated = expr.negated;
			const byElement = expr.byElement === true && negated;
			return {
				eval: (row) => {
					const v = target.eval(row);
					if (v == null) return null;
					const elements = byElement && Array.isArray(v) ? v : undefined;
					let sawNull = false;
					for (let i = 0; i < list.length; i++) {
						const lv = list[i].eval(row);
						if (lv == null) sawNull = true;
						else if (
							elements
								? !someElementDiffers(elements, lv, readTarget, readItem[i])
								: looseEquals(v, lv, readTarget, readItem[i])
						)
							return !negated;
					}
					if (sawNull) return null;
					return negated;
				},
				type: 'boolean',
			};
		}
		case 'between': {
			const e = compileExpr(expr.expr, qualified);
			const lo = compileExpr(expr.low, qualified);
			const hi = compileExpr(expr.high, qualified);
			const readValue = textReader();
			const readLow = textReader();
			const readHigh = textReader();
			const negated = expr.negated;
			return {
				eval: (row) => {
					const v = e.eval(row);
					if (neverEqual(v)) return null;
					const low = lo.eval(row);
					const fromLow = low == null ? Number.NaN : compareValues(v, low, readValue, readLow);
					if (fromLow < 0) return negated;
					const high = hi.eval(row);
					const toHigh = high == null ? Number.NaN : compareValues(v, high, readValue, readHigh);
					if (toHigh > 0) return negated;
					if (Number.isNaN(fromLow) || Number.isNaN(toHigh)) return null;
					return !negated;
				},
				type: 'boolean',
			};
		}
		case 'like': {
			const e = compileExpr(expr.expr, qualified);
			const { escape, negated } = expr;
			if (expr.pattern.kind === 'literal' && typeof expr.pattern.value === 'string') {
				const matches = compileLike(expr.pattern.value, escape);
				return {
					eval: (row) => {
						const v = e.eval(row);
						if (v == null) return null;
						const r = matches(String(v));
						return negated ? !r : r;
					},
					type: 'boolean',
				};
			}
			const p = compileExpr(expr.pattern, qualified);
			let lastPattern: string | undefined;
			let lastMatches: LikeMatcher | undefined;
			return {
				eval: (row) => {
					const v = e.eval(row);
					const pat = p.eval(row);
					if (v == null || pat == null) return null;
					if (typeof pat !== 'string') return null;
					if (pat !== lastPattern) {
						lastMatches = compileLike(pat, escape);
						lastPattern = pat;
					}
					const r = lastMatches!(String(v));
					return negated ? !r : r;
				},
				type: 'boolean',
			};
		}
		case 'isNull': {
			const e = compileExpr(expr.expr, qualified);
			const negated = expr.negated;
			return {
				eval: (row) => {
					const v = e.eval(row);
					const r = v == null;
					return negated ? !r : r;
				},
				type: 'boolean',
			};
		}
		case 'funcCall': {
			const desc = functionRegistry.lookup(expr.name);
			if (!desc) {
				throw new EngineUnsupportedError(`unknown function: ${expr.name}`);
			}
			if (desc.kind !== 'scalar') {
				throw new EngineUnsupportedError(`${expr.name} is an aggregate; not allowed here`);
			}
			const args = expr.args.map((a) => compileExpr(a, qualified));
			const fn = desc.impl as (args: unknown[]) => unknown;
			return {
				eval: (row) => fn(args.map((a) => a.eval(row))),
				type: desc.returnType,
			};
		}
		case 'case': {
			const branches = expr.cases.map((c) => ({
				when: compileExpr(c.when, qualified),
				then: compileExpr(c.then, qualified),
			}));
			const otherwise = expr.else ? compileExpr(expr.else, qualified) : undefined;
			return {
				eval: (row) => {
					for (const b of branches) {
						const cond = b.when.eval(row);
						if (cond != null && truthy(cond)) return b.then.eval(row);
					}
					return otherwise ? otherwise.eval(row) : null;
				},
				type: 'unknown',
			};
		}
		case 'cast':
			throw new EngineUnsupportedError('CAST is not supported in phase 1');
		case 'aggCall':
			throw new EngineUnsupportedError('aggregate call cannot be compiled as a row expression');
		case 'subquery':
			throw new EngineUnsupportedError('subqueries are not supported in phase 1');
	}
}

/** The one place a WHERE, ON or HAVING value becomes a row decision; operators must not test the value themselves. */
export function compilePredicate(expr: ExprNode, qualified = false): (row: Row) => boolean {
	const evaluate = compileExpr(expr, qualified).eval;
	return (row) => truthy(evaluate(row));
}

// NaN matches NaN in Table.search and in a JSON hash key, so a join skips such a key
export function neverEqual(v: unknown): boolean {
	return v == null || Number.isNaN(v);
}

function someElementDiffers(elements: unknown[], other: unknown, readElement: TextReader, readOther: TextReader) {
	if (elements.length === 0) return true;
	for (const element of elements)
		if (element == null || !looseEquals(element, other, readElement, readOther)) return true;
	return false;
}

function applyBinaryOp(op: string, a: unknown, b: unknown, readA: TextReader, readB: TextReader): unknown {
	if (a == null || b == null) return null;
	switch (op) {
		case '=':
			return looseEquals(a, b, readA, readB);
		case '!=':
		case '<>':
			return !looseEquals(a, b, readA, readB);
		case '<': {
			const order = compareValues(a, b, readA, readB);
			return Number.isNaN(order) ? null : order < 0;
		}
		case '<=': {
			const order = compareValues(a, b, readA, readB);
			return Number.isNaN(order) ? null : order <= 0;
		}
		case '>': {
			const order = compareValues(a, b, readA, readB);
			return Number.isNaN(order) ? null : order > 0;
		}
		case '>=': {
			const order = compareValues(a, b, readA, readB);
			return Number.isNaN(order) ? null : order >= 0;
		}
		case '+':
			return numeric(a) + numeric(b);
		case '-':
			return numeric(a) - numeric(b);
		case '*':
			return numeric(a) * numeric(b);
		case '/':
			return numeric(a) / numeric(b);
		case '%':
			return numeric(a) % numeric(b);
		case '||':
			return String(a) + String(b);
		default:
			throw new EngineUnsupportedError(`unsupported binary op: ${op}`);
	}
}

function arithmeticType(op: string): SqlType {
	if (op === '||') return 'string';
	switch (op) {
		case '+':
		case '-':
		case '*':
		case '/':
		case '%':
			return 'number';
		default:
			return 'boolean';
	}
}

// legacy AlaSQL's rule for a predicate
function truthy(v: unknown): boolean {
	return Boolean(v);
}

function numeric(v: unknown): number {
	if (typeof v === 'number') return v;
	if (typeof v === 'string') return stringToNumber(v);
	if (typeof v === 'boolean') return v ? 1 : 0;
	if (v instanceof Date) return v.getTime();
	return Number.NaN;
}
