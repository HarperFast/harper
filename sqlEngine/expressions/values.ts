/**
 * How SQL engine v2 reads a runtime value to compare it with another or to build a hash key from it.
 * A bigint reads as the number of the same value would, at full precision; operators call these
 * instead of reading a value themselves (sqlEngine/DESIGN.md → Predicates and mixed values).
 */

export type Numeric = number | bigint;

const MAX_SAFE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);
// the spellings BigInt() accepts, which is how Table.search reads a string against a BigInt attribute
const BIGINT_SPELLING = /^\s*(?:[+-]?\d+|0[xX][\da-fA-F]+|0[oO][0-7]+|0[bB][01]+)\s*$/;

/** Exact order of two numbers or bigints: negative, zero or positive, and NaN when a NaN leaves them unordered. */
export function compareNumeric(x: Numeric, y: Numeric): number {
	return x < y ? -1 : x > y ? 1 : x == y ? 0 : Number.NaN;
}

// Number('') and Number(' \n') are 0, but a blank string is no number
export function stringToNumber(s: string): number {
	const n = Number(s);
	return n === 0 && s.trim() === '' ? Number.NaN : n;
}

/** `n`, the double `s` reads as, unless `s` spells an integer no double holds: then that integer. */
export function exactInteger(s: string, n: number): Numeric {
	if (Number.isSafeInteger(n) || !Number.isInteger(n) || !BIGINT_SPELLING.test(s)) return n;
	return BigInt(s);
}

/** NULLIF: strict, except that a bigint is the number of the same value. */
export function strictEquals(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a === 'bigint') return typeof b === 'number' && compareNumeric(a, b) === 0;
	return typeof b === 'bigint' && typeof a === 'number' && compareNumeric(a, b) === 0;
}

/** `=` and `IN`: strict, except that a number or bigint equals a number, bigint or numeric string of the same value. */
export function looseEquals(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a === 'number' && typeof b === 'string') return a === stringToNumber(b);
	if (typeof a === 'string' && typeof b === 'number') return stringToNumber(a) === b;
	if (typeof a === 'bigint') return equalsBigint(a, b);
	if (typeof b === 'bigint') return equalsBigint(b, a);
	return false;
}

function equalsBigint(a: bigint, b: unknown): boolean {
	if (typeof b === 'number') return compareNumeric(a, b) === 0;
	if (typeof b === 'string') return compareNumeric(a, exactInteger(b, stringToNumber(b))) === 0;
	return false;
}

/** The order `<`, `<=`, `>`, `>=` and BETWEEN read: negative, zero or positive, and NaN when the two have no order. */
export function compareValues(a: unknown, b: unknown): number {
	if (typeof a === 'number' && typeof b === 'number') {
		const difference = a - b;
		// Infinity - Infinity is NaN, but equal infinities are ordered
		return difference === difference ? difference : compareNumeric(a, b);
	}
	if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
	const exact = typeof a === 'bigint' || typeof b === 'bigint';
	const ax = ordinal(a, exact);
	const bx = ordinal(b, exact);
	if (ax === ax && bx === bx) return compareNumeric(ax, bx);
	if (Number.isNaN(a) || Number.isNaN(b)) return Number.NaN;
	// a string with no numeric reading sorts after a number or boolean, as Harper's indexes order them
	if (typeof a === 'string' && sortsBeforeText(b)) return 1;
	if (typeof b === 'string' && sortsBeforeText(a)) return -1;
	const as = String(a);
	const bs = String(b);
	return as < bs ? -1 : as > bs ? 1 : 0;
}

function sortsBeforeText(v: unknown): boolean {
	return typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean';
}

function ordinal(v: unknown, exact: boolean): Numeric {
	switch (typeof v) {
		case 'number':
		case 'bigint':
			return v;
		case 'string': {
			const n = stringToNumber(v);
			return exact ? exactInteger(v, n) : n;
		}
		case 'boolean':
			return v ? 1 : 0;
	}
	return v instanceof Date ? v.getTime() : Number.NaN;
}

/**
 * The hash key DISTINCT, GROUP BY, a hash join and MODE give a value: equal keys are one value.
 * It is `JSON.stringify(value)` for whatever that serializes. A bigint, which it does not, takes the
 * key of the number equal to it, so `100n` keys as `100` does and never as `'100'` does.
 */
export function valueKey(value: unknown): string {
	return keyOf(value, '') ?? 'undefined';
}

function keyOf(value: unknown, property: string | number, ancestors?: object[]): string | undefined {
	if (typeof value === 'object' && value !== null && !(value instanceof BigInt)) {
		const toJSON = (value as { toJSON?: unknown }).toJSON;
		if (typeof toJSON === 'function') value = toJSON.call(value, String(property));
	}
	switch (typeof value) {
		case 'string':
			return JSON.stringify(value);
		case 'number':
			return value - value === 0 ? String(value) : 'null';
		case 'boolean':
			return value ? 'true' : 'false';
		case 'bigint':
			return bigintKey(value);
		case 'object':
			break;
		default:
			return undefined;
	}
	if (value === null) return 'null';
	if (value instanceof BigInt || value instanceof Number || value instanceof String || value instanceof Boolean) {
		return keyOf(value.valueOf(), property, ancestors);
	}
	if (ancestors?.includes(value)) throw new TypeError('Cannot build a SQL key from a circular structure');
	(ancestors ??= []).push(value);
	let key: string;
	if (Array.isArray(value)) {
		key = '[';
		for (let i = 0; i < value.length; i++) {
			if (i > 0) key += ',';
			key += keyOf(value[i], i, ancestors) ?? 'null';
		}
		key += ']';
	} else {
		key = '{';
		for (const name of Object.keys(value)) {
			const member = keyOf((value as Record<string, unknown>)[name], name, ancestors);
			if (member === undefined) continue;
			if (key.length > 1) key += ',';
			key += `${JSON.stringify(name)}:${member}`;
		}
		key += '}';
	}
	ancestors.pop();
	return key;
}

function bigintKey(value: bigint): string {
	if (value <= MAX_SAFE_INTEGER && value >= -MAX_SAFE_INTEGER) return value.toString();
	const double = Number(value);
	// a number's key never ends in `n`, and the digits String() prints for a double can spell another integer
	return Number.isFinite(double) && BigInt(double) === value ? String(double) : `${value}n`;
}
