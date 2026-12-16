type Numeric = number | bigint;

/** The number a string spells: `floor` itself when `whole`, else a number between `floor` and `floor + 1`. */
interface Spelled {
	floor: bigint;
	whole: boolean;
}

/** `digits` × 10^`scale`, for a scale too large to write the number out before a bigint as long is at hand. */
interface Scaled {
	negative: boolean;
	digits: string;
	scale: number;
	magnitude?: bigint;
}

interface TextReading {
	text: string;
	n: number;
	blank: boolean;
	spelled?: Spelled | Scaled | null;
}

const MAX_SAFE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);
// what BigInt() accepts, which is how Table.search reads a string against a BigInt attribute
const BIGINT_SPELLING = /^(?:[+-]?\d+|0[xX][\da-fA-F]+|0[oO][0-7]+|0[bB][01]+)$/;
const DECIMAL_SPELLING = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
const MAX_WRITTEN_SCALE = 400;
const SHORTEST_SCALED = 10n ** BigInt(MAX_WRITTEN_SCALE);
const NATIVE_SCAN_LIMIT = 100_000;

let scansLeft = 0;

export function isBigintSpelling(text: string): boolean {
	return BIGINT_SPELLING.test(text.trim());
}

export function compareNumeric(x: Numeric, y: Numeric): number {
	return x < y ? -1 : x > y ? 1 : x == y ? 0 : Number.NaN;
}

// Number('') and Number(' \n') are 0, but a blank string is no number
export function stringToNumber(s: string): number {
	const n = Number(s);
	return n === 0 && s.trim() === '' ? Number.NaN : n;
}

export function readText(text: string): TextReading {
	const n = Number(text);
	return { text, n, blank: n === 0 && text.trim() === '' };
}

export type TextReader = (text: string) => TextReading;

/** Keeps its last reading: one operand of a statement is the same literal, or often the same value, row after row. */
export function textReader(): TextReader {
	let last: TextReading | undefined;
	return (text) => (last !== undefined && last.text === text ? last : (last = readText(text)));
}

/** NaN when the string is no number; a blank one is the 0 Number() reads it as. */
export function compareBigintToText(big: bigint, reading: TextReading): number {
	if (reading.n !== reading.n) return Number.NaN;
	const spelled = reading.spelled === undefined ? (reading.spelled = spell(reading.text.trim())) : reading.spelled;
	if (spelled === null) return compareNumeric(big, reading.n);
	if ('scale' in spelled) return compareToScaled(big, spelled, reading.n);
	const order = compareNumeric(big, spelled.floor);
	return order === 0 && !spelled.whole ? -1 : order;
}

/**
 * The integer `text` spells, read as exactly as `compareBigintToText` reads it: undefined when it spells no
 * integer, null when the integer has more than `maxDigits` digits.
 */
export function integerOfText(text: string, maxDigits: number): bigint | undefined | null {
	const trimmed = text.trim();
	// room for a sign, a point and an exponent, so no longer string is parsed at all
	if (trimmed.length > maxDigits + 16) return null;
	const spelled = spell(trimmed);
	if (spelled === null) return undefined;
	if (!('scale' in spelled)) return spelled.whole ? spelled.floor : undefined;
	if (spelled.digits.length + spelled.scale > maxDigits) return null;
	const magnitude = BigInt(spelled.digits) * 10n ** BigInt(spelled.scale);
	return spelled.negative ? -magnitude : magnitude;
}

// null for a string with no digits: ±Infinity, or the blank one Number() reads as 0
function spell(text: string): Spelled | Scaled | null {
	if (BIGINT_SPELLING.test(text)) return { floor: BigInt(text), whole: true };
	const match = DECIMAL_SPELLING.exec(text);
	if (!match || (match[2] === '' && !match[3])) return null;
	const negative = match[1] === '-';
	const fraction = match[3] ?? '';
	const digits = (match[2] + fraction).replace(/^0+/, '');
	const scale = Number(match[4] ?? 0) - fraction.length;
	if (digits === '') return { floor: 0n, whole: true };
	if (scale > MAX_WRITTEN_SCALE) return { negative, digits, scale };
	let floor = 0n;
	let whole = true;
	if (scale >= 0) floor = BigInt(digits) * 10n ** BigInt(scale);
	else if (-scale >= digits.length) whole = false;
	else {
		floor = BigInt(digits.slice(0, scale));
		whole = !/[1-9]/.test(digits.slice(scale));
	}
	if (negative) floor = whole ? -floor : -floor - 1n;
	return { floor, whole };
}

function compareToScaled(big: bigint, scaled: Scaled, n: number): number {
	const { negative, digits, scale } = scaled;
	// the number has more digits than SHORTEST_SCALED, and `n` is the infinity of its sign
	if (big < SHORTEST_SCALED && big > -SHORTEST_SCALED) return compareNumeric(big, n);
	if (big < 0n !== negative) return negative ? 1 : -1;
	const length = (negative ? -big : big).toString().length;
	const spelledLength = digits.length + scale;
	if (length !== spelledLength) return length < spelledLength !== negative ? -1 : 1;
	const magnitude = (scaled.magnitude ??= BigInt(digits) * 10n ** BigInt(scale));
	return compareNumeric(big, negative ? -magnitude : magnitude);
}

export function strictEquals(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a === 'bigint') return typeof b === 'number' && compareNumeric(a, b) === 0;
	return typeof b === 'bigint' && typeof a === 'number' && compareNumeric(a, b) === 0;
}

export function looseEquals(a: unknown, b: unknown, readA = readText, readB = readText): boolean {
	if (a === b) return true;
	if (typeof a === 'number' && typeof b === 'string') return a === stringToNumber(b);
	if (typeof a === 'string' && typeof b === 'number') return stringToNumber(a) === b;
	if (typeof a === 'bigint') return equalsBigint(a, b, readB);
	if (typeof b === 'bigint') return equalsBigint(b, a, readA);
	return false;
}

function equalsBigint(a: bigint, b: unknown, read: TextReader): boolean {
	if (typeof b === 'number') return compareNumeric(a, b) === 0;
	if (typeof b !== 'string') return false;
	const reading = read(b);
	return !reading.blank && compareBigintToText(a, reading) === 0;
}

/** NaN when the two values have no order. */
export function compareValues(a: unknown, b: unknown, readA = readText, readB = readText): number {
	if (typeof a === 'number' && typeof b === 'number') {
		const difference = a - b;
		// Infinity - Infinity is NaN, but equal infinities are ordered
		return difference === difference ? difference : compareNumeric(a, b);
	}
	if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
	if (typeof a === 'bigint' && typeof b === 'string') return orderBigintAndText(a, readB(b));
	if (typeof b === 'bigint' && typeof a === 'string') return -orderBigintAndText(b, readA(a));
	const ax = ordinal(a);
	const bx = ordinal(b);
	if (ax === ax && bx === bx) return compareNumeric(ax, bx);
	if (Number.isNaN(a) || Number.isNaN(b)) return Number.NaN;
	// a string with no numeric reading sorts after a number or boolean, as Harper's indexes order them
	if (typeof a === 'string' && (typeof b === 'number' || typeof b === 'boolean')) return 1;
	if (typeof b === 'string' && (typeof a === 'number' || typeof a === 'boolean')) return -1;
	const as = textOf(a);
	const bs = textOf(b);
	return as < bs ? -1 : as > bs ? 1 : 0;
}

export function textOf(value: unknown): string {
	if (typeof value === 'bigint') return numberText(value) ?? value.toString();
	try {
		return String(value);
	} catch {
		// a stored object whose own `toString` is not a function
		return '[object Object]';
	}
}

function orderBigintAndText(big: bigint, reading: TextReading): number {
	const order = reading.blank ? Number.NaN : compareBigintToText(big, reading);
	return order === order ? order : -1;
}

function ordinal(v: unknown): Numeric {
	switch (typeof v) {
		case 'number':
		case 'bigint':
			return v;
		case 'string':
			return stringToNumber(v);
		case 'boolean':
			return v ? 1 : 0;
	}
	return v instanceof Date ? v.getTime() : Number.NaN;
}

/** `JSON.stringify(value)` for whatever that serializes; a bigint takes the key of the number equal to it. */
export function valueKey(value: unknown): string {
	scansLeft = NATIVE_SCAN_LIMIT;
	return keyOf(value, '', undefined) ?? 'undefined';
}

function keyOf(value: unknown, property: string | number, ancestors: object[] | undefined): string | undefined {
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
			if (value === null) return 'null';
			return serializesNatively(value) ? JSON.stringify(value) : objectKey(value, property, ancestors);
		case 'function':
			return typeof (value as { toJSON?: unknown }).toJSON === 'function'
				? objectKey(value, property, ancestors)
				: undefined;
	}
	return undefined;
}

// JSON.stringify reaches no bigint in such a value, and no toJSON but a Date's or Buffer's own, so its text is
// the walker's. One key scans NATIVE_SCAN_LIMIT members at most: a cycle spends them, and the walker reports it.
function serializesNatively(root: object): boolean {
	if (root instanceof Date || ArrayBuffer.isView(root)) return isNativeLeaf(root);
	let pending: object[] | undefined;
	for (let container: object | undefined = root; container !== undefined; container = pending?.pop()) {
		if ((container as { toJSON?: unknown }).toJSON !== undefined) return false;
		if (Array.isArray(container)) {
			for (let i = 0; i < container.length; i++) {
				const element: unknown = container[i];
				if (--scansLeft < 0) return false;
				if (isNativeLeaf(element)) continue;
				if (typeof element !== 'object') return false;
				(pending ??= []).push(element as object);
			}
			continue;
		}
		const prototype = Object.getPrototypeOf(container);
		if (prototype !== Object.prototype && prototype !== null) return false;
		for (const name in container) {
			const member = (container as Record<string, unknown>)[name];
			if (--scansLeft < 0) return false;
			if (isNativeLeaf(member)) continue;
			if (typeof member !== 'object') return false;
			(pending ??= []).push(member as object);
		}
	}
	return true;
}

function isNativeLeaf(value: unknown): boolean {
	const type = typeof value;
	if (type === 'string' || type === 'number' || type === 'boolean' || value == null) return true;
	if (value instanceof Date) return value.toJSON === Date.prototype.toJSON;
	if (!ArrayBuffer.isView(value) || value instanceof BigInt64Array || value instanceof BigUint64Array) return false;
	const { toJSON } = value as { toJSON?: unknown };
	return toJSON === undefined || toJSON === Buffer.prototype.toJSON;
}

function objectKey(value: object, property: string | number, ancestors: object[] | undefined): string | undefined {
	const toJSON = (value as { toJSON?: unknown }).toJSON;
	if (typeof toJSON === 'function') {
		// JSONStream.ts makes BigInt.prototype.toJSON throw
		if (value instanceof BigInt) return bigintKey(value.valueOf());
		const replaced: unknown = toJSON.call(value, String(property));
		if (typeof replaced === 'function') return undefined;
		if (typeof replaced !== 'object' || replaced === null) return keyOf(replaced, property, ancestors);
		value = replaced;
	}
	if (Array.isArray(value)) return arrayKey(value, ancestors);
	const prototype = Object.getPrototypeOf(value);
	if (prototype === null) {
		const { isRawJSON } = JSON as { isRawJSON?: (candidate: unknown) => boolean };
		if (isRawJSON?.(value)) return (value as { rawJSON: string }).rawJSON;
	} else if (prototype !== Object.prototype) {
		if (value instanceof Number) return keyOf(Number(value), property, ancestors);
		if (value instanceof String) return JSON.stringify(String(value));
		if (value instanceof Boolean || value instanceof BigInt) return keyOf(value.valueOf(), property, ancestors);
	}
	let key = '{';
	let entered = false;
	for (const name of Object.keys(value)) {
		const member = (value as Record<string, unknown>)[name];
		let memberKey: string | undefined;
		if (!isNested(member)) memberKey = keyOf(member, name, ancestors);
		else if (typeof member === 'object' && serializesNatively(member)) memberKey = JSON.stringify(member);
		else {
			if (!entered) {
				ancestors = enter(value, ancestors);
				entered = true;
			}
			memberKey = typeof member === 'object' ? objectKey(member, name, ancestors) : keyOf(member, name, ancestors);
		}
		if (memberKey === undefined) continue;
		if (key.length > 1) key += ',';
		key += `${JSON.stringify(name)}:${memberKey}`;
	}
	if (entered) ancestors!.pop();
	return `${key}}`;
}

// a function too: JSON.stringify calls its toJSON, which can return what holds it
function isNested(value: unknown): value is object {
	return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function arrayKey(value: unknown[], ancestors: object[] | undefined): string {
	let key = '[';
	let entered = false;
	for (let i = 0; i < value.length; i++) {
		const element = value[i];
		let elementKey: string | undefined;
		if (!isNested(element)) elementKey = keyOf(element, i, ancestors);
		else if (typeof element === 'object' && serializesNatively(element)) elementKey = JSON.stringify(element);
		else {
			if (!entered) {
				ancestors = enter(value, ancestors);
				entered = true;
			}
			elementKey = typeof element === 'object' ? objectKey(element, i, ancestors) : keyOf(element, i, ancestors);
		}
		if (i > 0) key += ',';
		key += elementKey ?? 'null';
	}
	if (entered) ancestors!.pop();
	return `${key}]`;
}

function enter(container: object, ancestors: object[] | undefined): object[] {
	if (!ancestors) return [container];
	if (ancestors.includes(container)) throw new TypeError('Cannot build a SQL key from a circular structure');
	ancestors.push(container);
	return ancestors;
}

function bigintKey(value: bigint): string {
	// a number's key never ends in `n`, and the digits String() prints for a double can spell another integer
	return numberText(value) ?? `${value}n`;
}

function numberText(value: bigint): string | undefined {
	const number = equalNumber(value);
	return number === undefined ? undefined : String(number);
}

export function equalNumber(value: bigint): number | undefined {
	const double = Number(value);
	if (value <= MAX_SAFE_INTEGER && value >= -MAX_SAFE_INTEGER) return double;
	return Number.isFinite(double) && BigInt(double) === value ? double : undefined;
}
