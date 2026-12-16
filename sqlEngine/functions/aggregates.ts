/**
 * Aggregate function registrations for the new SQL engine.
 *
 * Standard aggregates: COUNT, SUM, AVG, MIN, MAX.
 * Custom aggregates (ported from alaSQLExtension.js): MEAN, PROD, MEDIAN, MODE, MAD.
 *   MEAN is an alias for AVG.
 *   PROD, MEDIAN, MODE, MAD buffer all values (same as mathjs-backed originals).
 *
 * DISTINCT_ARRAY scalar is also registered here since it shares the extensions file.
 * SEARCH_JSON is intentionally omitted in phase 2 (depends on AlaSQL context).
 */

import { functionRegistry } from './registry.ts';
import { compareBigintToText, compareNumeric, readText, textOf, valueKey } from '../expressions/values.ts';
import { ExactProduct, ExactSum, exactMad, exactMedian, staysExact, type Numeric } from '../expressions/numeric.ts';

let registered = false;

export function registerAggregateFunctions(): void {
	if (registered) return;
	registered = true;

	// -------------------------------------------------------------------------
	// COUNT
	// -------------------------------------------------------------------------
	functionRegistry.register({
		name: 'count',
		aliases: ['COUNT'],
		kind: 'aggregate',
		returnType: 'int',
		impl: {
			factory: () => {
				let n = 0;
				return {
					step: (v: unknown) => {
						if (v != null) n++;
					},
					finalize: () => n,
				};
			},
		},
	});

	// -------------------------------------------------------------------------
	// SUM
	// -------------------------------------------------------------------------
	functionRegistry.register({
		name: 'sum',
		aliases: ['SUM'],
		kind: 'aggregate',
		returnType: 'unknown',
		impl: {
			factory: () => {
				let total: number | null = null;
				let exact: ExactSum | undefined;
				return {
					step: (v: unknown) => {
						if (v == null) return;
						if (typeof v === 'bigint') {
							(exact ??= ExactSum.startingAt(total ?? 0)).add(v);
							return;
						}
						const n = Number(v);
						if (Number.isNaN(n)) return;
						if (exact === undefined && !staysExact(total ?? 0, n)) exact = ExactSum.startingAt(total ?? 0);
						exact?.add(n);
						total = (total ?? 0) + n;
					},
					finalize: () => (exact?.sawBigint ? exact.quotient() : total),
				};
			},
		},
	});

	// -------------------------------------------------------------------------
	// AVG / MEAN
	// -------------------------------------------------------------------------
	const avgFactory = () => {
		let sum = 0;
		let count = 0;
		let exact: ExactSum | undefined;
		return {
			step: (v: unknown) => {
				if (v == null) return;
				count++;
				if (typeof v === 'bigint') {
					(exact ??= ExactSum.startingAt(sum)).add(v);
					return;
				}
				const n = Number(v);
				if (Number.isNaN(n)) {
					count--;
					return;
				}
				if (exact === undefined && !staysExact(sum, n)) exact = ExactSum.startingAt(sum);
				exact?.add(n);
				sum += n;
			},
			finalize: () => (count === 0 ? null : exact?.sawBigint ? exact.quotient(count) : sum / count),
		};
	};
	functionRegistry.register({
		name: 'avg',
		aliases: ['AVG', 'mean', 'MEAN'],
		kind: 'aggregate',
		returnType: 'unknown',
		impl: { factory: avgFactory },
	});

	// -------------------------------------------------------------------------
	// MIN
	// -------------------------------------------------------------------------
	functionRegistry.register({
		name: 'min',
		aliases: ['MIN'],
		kind: 'aggregate',
		returnType: 'unknown',
		impl: {
			factory: () => {
				let minVal: unknown = null;
				return {
					step: (v: unknown) => {
						if (v == null) return;
						if (minVal === null || compareValues(v, minVal) < 0) minVal = v;
					},
					finalize: () => minVal,
				};
			},
		},
	});

	// -------------------------------------------------------------------------
	// MAX
	// -------------------------------------------------------------------------
	functionRegistry.register({
		name: 'max',
		aliases: ['MAX'],
		kind: 'aggregate',
		returnType: 'unknown',
		impl: {
			factory: () => {
				let maxVal: unknown = null;
				return {
					step: (v: unknown) => {
						if (v == null) return;
						if (maxVal === null || compareValues(v, maxVal) > 0) maxVal = v;
					},
					finalize: () => maxVal,
				};
			},
		},
	});

	// -------------------------------------------------------------------------
	// PROD
	// -------------------------------------------------------------------------
	functionRegistry.register({
		name: 'prod',
		aliases: ['PROD'],
		kind: 'aggregate',
		returnType: 'unknown',
		impl: {
			factory: () => {
				let product: number | null = null;
				let exact: ExactProduct | undefined;
				return {
					step: (v: unknown) => {
						if (v == null) return;
						if (typeof v === 'bigint') {
							(exact ??= ExactProduct.startingAt(product ?? 1)).multiply(v);
							return;
						}
						const n = Number(v);
						if (Number.isNaN(n)) return;
						const next = (product ?? 1) * n;
						if (exact === undefined && !(Number.isInteger(n) && Number.isSafeInteger(next))) {
							exact = ExactProduct.startingAt(product ?? 1);
						}
						exact?.multiply(n);
						product = next;
					},
					finalize: () => (exact?.sawBigint ? exact.product() : product),
				};
			},
		},
	});

	// -------------------------------------------------------------------------
	// MEDIAN — buffers all values, O(n log n) finalize
	// -------------------------------------------------------------------------
	functionRegistry.register({
		name: 'median',
		aliases: ['MEDIAN'],
		kind: 'aggregate',
		returnType: 'unknown',
		impl: {
			factory: () => {
				const vals: Numeric[] = [];
				let sawBigint = false;
				return {
					step: (v: unknown) => {
						if (v == null) return;
						if (typeof v === 'bigint') {
							sawBigint = true;
							vals.push(v);
							return;
						}
						const n = Number(v);
						if (!Number.isNaN(n)) vals.push(n);
					},
					finalize: () => {
						if (vals.length === 0) return null;
						if (sawBigint) return exactMedian(vals);
						const s = ([...vals] as number[]).sort((a, b) => a - b);
						const m = Math.floor(s.length / 2);
						return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
					},
				};
			},
		},
	});

	// -------------------------------------------------------------------------
	// MODE — returns the most frequent value (first occurrence wins on tie)
	// -------------------------------------------------------------------------
	functionRegistry.register({
		name: 'mode',
		aliases: ['MODE'],
		kind: 'aggregate',
		returnType: 'unknown',
		impl: {
			factory: () => {
				const counts = new Map<string, { val: unknown; count: number }>();
				return {
					step: (v: unknown) => {
						if (v == null) return;
						const key = valueKey(v);
						const entry = counts.get(key);
						if (entry) entry.count++;
						else counts.set(key, { val: v, count: 1 });
					},
					finalize: () => {
						if (counts.size === 0) return null;
						let best: { val: unknown; count: number } | null = null;
						for (const entry of counts.values()) {
							if (!best || entry.count > best.count) best = entry;
						}
						return best!.val;
					},
				};
			},
		},
	});

	// -------------------------------------------------------------------------
	// MAD (median absolute deviation)
	// -------------------------------------------------------------------------
	functionRegistry.register({
		name: 'mad',
		aliases: ['MAD'],
		kind: 'aggregate',
		returnType: 'unknown',
		impl: {
			factory: () => {
				const vals: Numeric[] = [];
				let sawBigint = false;
				return {
					step: (v: unknown) => {
						if (v == null) return;
						if (typeof v === 'bigint') {
							sawBigint = true;
							vals.push(v);
							return;
						}
						const n = Number(v);
						if (!Number.isNaN(n)) vals.push(n);
					},
					finalize: () => {
						if (vals.length === 0) return null;
						if (sawBigint) return exactMad(vals);
						const sorted = ([...vals] as number[]).sort((a, b) => a - b);
						const m = Math.floor(sorted.length / 2);
						const med = sorted.length % 2 === 0 ? (sorted[m - 1] + sorted[m]) / 2 : sorted[m];
						const devs = sorted.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
						const m2 = Math.floor(devs.length / 2);
						return devs.length % 2 === 0 ? (devs[m2 - 1] + devs[m2]) / 2 : devs[m2];
					},
				};
			},
		},
	});

	// -------------------------------------------------------------------------
	// DISTINCT_ARRAY scalar (deduplicates an array-valued column)
	// -------------------------------------------------------------------------
	functionRegistry.register({
		name: 'distinct_array',
		aliases: ['DISTINCT_ARRAY'],
		kind: 'scalar',
		returnType: 'unknown',
		impl: (args: unknown[]) => {
			const arr = args[0];
			if (!Array.isArray(arr)) return arr;
			const seen = new Set<string>();
			return arr.filter((item) => {
				const key = valueKey(item);
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			});
		},
	});
}

function compareValues(a: unknown, b: unknown): number {
	if (typeof a === 'number' && typeof b === 'number') return a - b;
	if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
	if (typeof a === 'bigint' || typeof b === 'bigint') {
		// as for two numbers, NaN leaves the incumbent in place
		if (typeof a === 'number' || typeof b === 'number') return compareNumeric(a as number, b as number);
		const order = compareWithBigint(a, b);
		if (order === order) return order;
	} else {
		const an = Number(a);
		const bn = Number(b);
		if (!Number.isNaN(an) && !Number.isNaN(bn)) return an - bn;
	}
	const as = textOf(a);
	const bs = textOf(b);
	return as < bs ? -1 : as > bs ? 1 : 0;
}

function compareWithBigint(a: unknown, b: unknown): number {
	if (typeof a === 'string') return -compareBigintToText(b as bigint, readText(a));
	if (typeof b === 'string') return compareBigintToText(a as bigint, readText(b));
	return compareNumeric(typeof a === 'bigint' ? a : Number(a), typeof b === 'bigint' ? b : Number(b));
}
