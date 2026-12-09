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
}

const MAX_SAFE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);
// what BigInt() accepts, which is how Table.search reads a string against a BigInt attribute
const BIGINT_SPELLING = /^\s*(?:[+-]?\d+|0[xX][\da-fA-F]+|0[oO][0-7]+|0[bB][01]+)\s*$/;
const DECIMAL_SPELLING = /^\s*([+-]?)0*(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?\s*$/;
const MAX_WRITTEN_SCALE = 400;
const SHORTEST_SCALED = 10n ** BigInt(MAX_WRITTEN_SCALE);
const MAX_SPELLINGS = 16;

// a statement compares every row with the same few literals
const spellings = new Map<string, Spelled | Scaled | null>();

export function compareNumeric(x: Numeric, y: Numeric): number {
	return x < y ? -1 : x > y ? 1 : x == y ? 0 : Number.NaN;
}

// Number('') and Number(' \n') are 0, but a blank string is no number
export function stringToNumber(s: string): number {
	const n = Number(s);
	return n === 0 && s.trim() === '' ? Number.NaN : n;
}

/**
 * Order of a bigint against the number `text` spells, `n` being the double the caller reads it as. Beyond
 * 2^53 that double is not the number spelled, so the text is read exactly there.
 */
export function compareBigintToText(big: bigint, text: string, n: number): number {
	if (Math.abs(n) <= Number.MAX_SAFE_INTEGER || n !== n) return compareNumeric(big, n);
	let spelled = spellings.get(text);
	if (spelled === undefined) {
		if (spellings.size >= MAX_SPELLINGS) spellings.clear();
		spellings.set(text, (spelled = spell(text)));
	}
	if (spelled === null) return compareNumeric(big, n);
	if ('scale' in spelled) return compareToScaled(big, spelled, n);
	const order = compareNumeric(big, spelled.floor);
	return order === 0 && !spelled.whole ? -1 : order;
}

function spell(text: string): Spelled | Scaled | null {
	if (BIGINT_SPELLING.test(text)) return { floor: BigInt(text), whole: true };
	const match = DECIMAL_SPELLING.exec(text);
	if (!match) return null;
	const negative = match[1] === '-';
	const fraction = match[3] ?? '';
	const digits = match[2] + fraction;
	const scale = Number(match[4] ?? 0) - fraction.length;
	if (scale > MAX_WRITTEN_SCALE) return { negative, digits: digits.replace(/^0+/, ''), scale };
	let floor = BigInt(digits);
	let whole = true;
	if (scale >= 0) floor *= 10n ** BigInt(scale);
	else {
		const unit = 10n ** BigInt(-scale);
		whole = floor % unit === 0n;
		floor /= unit;
	}
	if (negative) floor = whole ? -floor : -floor - 1n;
	return { floor, whole };
}

function compareToScaled(big: bigint, { negative, digits, scale }: Scaled, n: number): number {
	// the number has more digits than SHORTEST_SCALED, and `n` is the infinity of its sign
	if (big < SHORTEST_SCALED && big > -SHORTEST_SCALED) return compareNumeric(big, n);
	if (big < 0n !== negative) return negative ? 1 : -1;
	const length = (negative ? -big : big).toString().length;
	const spelledLength = digits.length + scale;
	if (length !== spelledLength) return length < spelledLength !== negative ? -1 : 1;
	const magnitude = BigInt(digits) * 10n ** BigInt(scale);
	return compareNumeric(big, negative ? -magnitude : magnitude);
}

/** NULLIF's equality: strict, a bigint being the number of the same value. */
export function strictEquals(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a === 'bigint') return typeof b === 'number' && compareNumeric(a, b) === 0;
	return typeof b === 'bigint' && typeof a === 'number' && compareNumeric(a, b) === 0;
}

/** `=` and IN: strict, except that a number or bigint equals a numeric string of the same value. */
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
	return typeof b === 'string' && compareBigintToText(a, b, stringToNumber(b)) === 0;
}

/** NaN when the two values have no order. */
export function compareValues(a: unknown, b: unknown): number {
	if (typeof a === 'number' && typeof b === 'number') {
		const difference = a - b;
		// Infinity - Infinity is NaN, but equal infinities are ordered
		return difference === difference ? difference : compareNumeric(a, b);
	}
	if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
	if (typeof a === 'bigint' && typeof b === 'string') return orderBigintAndText(a, b);
	if (typeof b === 'bigint' && typeof a === 'string') return -orderBigintAndText(b, a);
	const ax = ordinal(a);
	const bx = ordinal(b);
	if (ax === ax && bx === bx) return compareNumeric(ax, bx);
	if (Number.isNaN(a) || Number.isNaN(b)) return Number.NaN;
	// a string with no numeric reading sorts after a number or boolean, as Harper's indexes order them
	if (typeof a === 'string' && (typeof b === 'number' || typeof b === 'boolean')) return 1;
	if (typeof b === 'string' && (typeof a === 'number' || typeof a === 'boolean')) return -1;
	const as = String(a);
	const bs = String(b);
	return as < bs ? -1 : as > bs ? 1 : 0;
}

function orderBigintAndText(big: bigint, text: string): number {
	const n = stringToNumber(text);
	return n === n ? compareBigintToText(big, text, n) : -1;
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

/**
 * `JSON.stringify(value)` for whatever that serializes. A bigint, which it does not, takes the key of
 * the number equal to it, so `100n` keys as `100` does and not as `'100'` does.
 */
export function valueKey(value: unknown): string {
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
			return isFlat(value) ? JSON.stringify(value) : objectKey(value, property, ancestors);
	}
	return undefined;
}

// JSON.stringify reaches no bigint in such a container, and no toJSON but a Date's own, so its text is the walker's
function isFlat(value: object): boolean {
	if ((value as { toJSON?: unknown }).toJSON !== undefined) return false;
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) if (!isJsonScalar(value[i])) return false;
		return true;
	}
	if (Object.getPrototypeOf(value) !== Object.prototype) return false;
	for (const name in value) if (!isJsonScalar((value as Record<string, unknown>)[name])) return false;
	return true;
}

function isJsonScalar(value: unknown): boolean {
	const type = typeof value;
	if (type === 'string' || type === 'number' || type === 'boolean' || value == null) return true;
	return value instanceof Date && value.toJSON === Date.prototype.toJSON;
}

function objectKey(value: object, property: string | number, ancestors: object[] | undefined): string | undefined {
	const toJSON = (value as { toJSON?: unknown }).toJSON;
	if (typeof toJSON === 'function') {
		// JSONStream.ts makes BigInt.prototype.toJSON throw
		if (value instanceof BigInt) return bigintKey(value.valueOf());
		const replaced: unknown = toJSON.call(value, String(property));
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
		if (typeof member !== 'object' || member === null) memberKey = keyOf(member, name, ancestors);
		else if (isFlat(member)) memberKey = JSON.stringify(member);
		else {
			if (!entered) {
				ancestors = enter(value, ancestors);
				entered = true;
			}
			memberKey = objectKey(member, name, ancestors);
		}
		if (memberKey === undefined) continue;
		if (key.length > 1) key += ',';
		key += `${JSON.stringify(name)}:${memberKey}`;
	}
	if (entered) ancestors!.pop();
	return `${key}}`;
}

function arrayKey(value: unknown[], ancestors: object[] | undefined): string {
	let key = '[';
	let entered = false;
	for (let i = 0; i < value.length; i++) {
		const element = value[i];
		let elementKey: string | undefined;
		if (typeof element !== 'object' || element === null) elementKey = keyOf(element, i, ancestors);
		else if (isFlat(element)) elementKey = JSON.stringify(element);
		else {
			if (!entered) {
				ancestors = enter(value, ancestors);
				entered = true;
			}
			elementKey = objectKey(element, i, ancestors);
		}
		if (i > 0) key += ',';
		key += elementKey ?? 'null';
	}
	if (entered) ancestors!.pop();
	return `${key}]`;
}

// only a container that holds another can be part of a cycle
function enter(container: object, ancestors: object[] | undefined): object[] {
	if (!ancestors) return [container];
	if (ancestors.includes(container)) throw new TypeError('Cannot build a SQL key from a circular structure');
	ancestors.push(container);
	return ancestors;
}

function bigintKey(value: bigint): string {
	if (value <= MAX_SAFE_INTEGER && value >= -MAX_SAFE_INTEGER) return value.toString();
	const double = Number(value);
	// a number's key never ends in `n`, and the digits String() prints for a double can spell another integer
	return Number.isFinite(double) && BigInt(double) === value ? String(double) : `${value}n`;
}
