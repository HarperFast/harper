/**
 * BigInt arithmetic for both SQL engines: the operators, the math functions and the numeric aggregates call this
 * module when a value is a BigInt, and only then, so number-only evaluation is unchanged.
 *
 * - An operator with a BigInt operand is integer arithmetic: exact, `/` truncating toward zero. The other operand
 *   must be a whole number; a fraction, a string that spells no integer, or a zero divisor is a 400.
 * - An aggregate keeps the BigInt values of a group, and its whole number values, exactly beside its number
 *   accumulator, and rounds once when it finishes: a whole result is a BigInt, any other the nearest double.
 * - No result grows past `MAX_EXACT_BITS`.
 */
import { ClientError } from '../../utility/errors/hdbError.ts';
import { compareNumeric, integerOfText, valueKey } from './values.ts';

export type Numeric = number | bigint;

export const MAX_EXACT_BITS = 1 << 20;
const MAX_EXACT_DIGITS = Math.ceil(MAX_EXACT_BITS * Math.log10(2));
const EXACT_LIMIT = 1n << BigInt(MAX_EXACT_BITS);
// a whole-number product past this is ±Infinity as a double, so PROD stops tracking it exactly
const PRODUCT_SHADOW_LIMIT = 1n << 1100n;

export interface Ratio {
	numerator: bigint;
	denominator: bigint;
}

function notWhole(): ClientError {
	return new ClientError('BigInt arithmetic needs whole-number operands');
}

function tooLarge(): ClientError {
	return new ClientError(`A BigInt result would be larger than ${MAX_EXACT_BITS} bits`);
}

function bounded(value: bigint): bigint {
	if (value >= EXACT_LIMIT || value <= -EXACT_LIMIT) throw tooLarge();
	return value;
}

function bitLength(value: bigint): number {
	const hex = (value < 0n ? -value : value).toString(16);
	return (hex.length - 1) * 4 + 32 - Math.clz32(parseInt(hex[0], 16));
}

/** The whole number `value` stands for beside a BigInt; `toNumber` is the engine's reading of a non-string. */
export function wholeOperand(value: unknown, toNumber: (value: unknown) => number): bigint {
	if (typeof value === 'bigint') return value;
	if (typeof value === 'string') {
		const integer = integerOfText(value, MAX_EXACT_DIGITS);
		if (integer === null) throw tooLarge();
		if (integer === undefined) throw notWhole();
		return integer;
	}
	const number = toNumber(value);
	if (!Number.isInteger(number)) throw notWhole();
	return BigInt(number);
}

/** `a operator b` for an arithmetic or bitwise operator, both operands BigInts. */
export function bigintArithmetic(operator: string, a: bigint, b: bigint): bigint {
	switch (operator) {
		case '+':
			return bounded(a + b);
		case '-':
			return bounded(a - b);
		case '*':
			bounded(a);
			bounded(b);
			return bounded(a * b);
		case '/':
			if (b === 0n) throw new ClientError('Division by zero');
			return a / b;
		case '%':
			if (b === 0n) throw new ClientError('Division by zero');
			return a % b;
		case '^':
			return a ^ b;
		case '&':
			return a & b;
		case '|':
			return a | b;
		case '<<':
			return shiftLeft(a, b);
		case '>>':
			return shiftLeft(a, -b);
	}
	throw new ClientError(`Unsupported BigInt operator: ${operator}`);
}

function shiftLeft(value: bigint, count: bigint): bigint {
	if (count <= 0n || value === 0n) return value >> -count;
	if (count > BigInt(MAX_EXACT_BITS)) throw tooLarge();
	return bounded(value << count);
}

export function absBigint(value: bigint): bigint {
	return value < 0n ? -value : value;
}

/** ROUND to `places` decimal places; a negative `places` rounds ties toward +∞, as `Math.round` does. */
export function roundBigint(value: bigint, places: number): bigint {
	if (places !== places) throw new ClientError('ROUND needs a number of decimal places');
	if (places >= 0) return value;
	if (!Number.isInteger(places)) throw new ClientError('ROUND of a BigInt needs whole-number decimal places');
	if (-places > absBigint(value).toString().length) return 0n;
	const scale = 10n ** BigInt(-places);
	let floor = value / scale;
	if (value % scale < 0n) floor -= 1n;
	const remainder = value - floor * scale;
	return (2n * remainder >= scale ? floor + 1n : floor) * scale;
}

/** SQRT: the BigInt root of a perfect square, else the nearest double. */
export function sqrtBigint(value: bigint): Numeric {
	if (value < 0n) return Number.NaN;
	const root = integerSquareRoot(value);
	return root * root === value ? root : sqrtOfRatio(value, 1n);
}

function integerSquareRoot(value: bigint): bigint {
	if (value < 2n) return value;
	let root = 1n << BigInt(Math.ceil(bitLength(value) / 2));
	for (;;) {
		const next = (root + value / root) >> 1n;
		if (next >= root) return root;
		root = next;
	}
}

// The root of numerator/denominator as a double: an integer root of at least 55 bits whose low bit marks an
// inexact root, so Number() rounds it as it would the exact root.
function sqrtOfRatio(numerator: bigint, denominator: bigint): number {
	const half = Math.max(0, Math.ceil((112 - bitLength(numerator) + bitLength(denominator)) / 2));
	const scaled = numerator << BigInt(2 * half);
	const integer = scaled / denominator;
	let root = integerSquareRoot(integer);
	if (root * root !== integer || integer * denominator !== scaled) root |= 1n;
	return scaleByPowerOfTwo(Number(root), -half);
}

/**
 * POWER with a BigInt operand: a whole base to a whole power is exact (a BigInt, or for a negative power the
 * nearest double of its reciprocal); any other is `Math.pow` of the numbers.
 */
export function powerOf(base: Numeric, exponent: Numeric): Numeric {
	if (!isWhole(base) || !isWhole(exponent)) return Math.pow(Number(base), Number(exponent));
	const b = BigInt(base);
	const e = BigInt(exponent);
	const magnitude = absBigint(b);
	if (magnitude <= 1n) {
		if (e >= 0n) return b === -1n && e % 2n === 0n ? 1n : e === 0n ? 1n : b;
		return b === 0n ? Number.POSITIVE_INFINITY : b === -1n && e % 2n === 0n ? 1 : Number(b);
	}
	const absExponent = e < 0n ? -e : e;
	const bits = BigInt(bitLength(magnitude) - 1) * absExponent;
	if (e >= 0n) {
		if (bits >= BigInt(MAX_EXACT_BITS)) throw tooLarge();
		return b ** e;
	}
	// past 2^1075 the reciprocal rounds to zero
	if (bits > 1075n) return b < 0n && absExponent % 2n === 1n ? -0 : 0;
	return ratioToNumber(1n, b ** absExponent);
}

function isWhole(value: Numeric): boolean {
	return typeof value === 'bigint' || Number.isInteger(value);
}

/** numerator/denominator as the nearest double (ties to even). */
export function ratioToNumber(numerator: bigint, denominator: bigint): number {
	if (denominator < 0n) {
		numerator = -numerator;
		denominator = -denominator;
	}
	const negative = numerator < 0n;
	const magnitude = negative ? -numerator : numerator;
	if (magnitude === 0n) return 0;
	// a quotient of at least 65 bits, its low bit set when inexact, rounds as the exact ratio does
	const shift = Math.max(0, 66 - bitLength(magnitude) + bitLength(denominator));
	const scaled = magnitude << BigInt(shift);
	let quotient = scaled / denominator;
	if (quotient * denominator !== scaled) quotient |= 1n;
	let result: number;
	if (bitLength(quotient) - 1 - shift >= -1022) {
		result = scaleByPowerOfTwo(Number(quotient), -shift);
	} else {
		// subnormal: round to a multiple of 2^-1074 here, since scaling a rounded double would round twice
		const drop = BigInt(shift - 1074);
		let units = quotient >> drop;
		const rest = quotient - (units << drop);
		const halfUnit = 1n << (drop - 1n);
		if (rest > halfUnit || (rest === halfUnit && (units & 1n) === 1n)) units += 1n;
		result = Number(units) * 2 ** -1074;
	}
	return negative ? -result : result;
}

function scaleByPowerOfTwo(value: number, exponent: number): number {
	while (exponent < -1000) {
		value *= 2 ** -1000;
		exponent += 1000;
	}
	return value * 2 ** exponent;
}

function ratioOf(value: Numeric): Ratio {
	if (typeof value === 'bigint') return { numerator: value, denominator: 1n };
	let exponent = 0;
	// doubling a double is exact, and a finite one is a whole number after at most 1074 doublings
	while (!Number.isInteger(value)) {
		value *= 2;
		exponent++;
	}
	return { numerator: BigInt(value), denominator: 1n << BigInt(exponent) };
}

function addRatios(a: Ratio, b: Ratio): Ratio {
	if (a.denominator === b.denominator) return { numerator: a.numerator + b.numerator, denominator: a.denominator };
	return {
		numerator: a.numerator * b.denominator + b.numerator * a.denominator,
		denominator: a.denominator * b.denominator,
	};
}

function compareRatios(a: Ratio, b: Ratio): number {
	return compareNumeric(a.numerator * b.denominator, b.numerator * a.denominator);
}

/** A whole ratio as a BigInt, any other as the nearest double. */
function finish({ numerator, denominator }: Ratio): Numeric {
	return numerator % denominator === 0n ? numerator / denominator : ratioToNumber(numerator, denominator);
}

/**
 * The sum of a group, exact for its BigInt and whole number values: whole numbers add as doubles while the total
 * is a safe integer and carry into a BigInt beyond, and the other numbers add as doubles.
 */
export class ExactSum {
	sawBigint = false;
	#bigints = 0n;
	#whole = 0;
	#wholeCarry = 0n;
	#fraction = 0;

	add(value: Numeric): void {
		if (typeof value === 'bigint') {
			this.#bigints += value;
			this.sawBigint = true;
		} else if (Number.isInteger(value)) {
			const next = this.#whole + value;
			if (Number.isSafeInteger(next)) this.#whole = next;
			else {
				this.#wholeCarry += BigInt(this.#whole) + BigInt(value);
				this.#whole = 0;
			}
		} else this.#fraction += value;
	}

	/** The exact total; undefined when a number value was NaN or infinite. */
	ratio(): Ratio | undefined {
		if (!Number.isFinite(this.#fraction)) return undefined;
		const whole = this.#bigints + this.#wholeCarry + BigInt(this.#whole);
		return addRatios({ numerator: whole, denominator: 1n }, ratioOf(this.#fraction));
	}

	/** The total divided by `count`, rounded once. */
	quotient(count = 1): Numeric {
		const total = this.ratio();
		if (total === undefined) return this.#fraction;
		return finish({ numerator: total.numerator, denominator: total.denominator * BigInt(count) });
	}
}

/** The product of a group, exact for its BigInt and whole number values (PROD). */
export class ExactProduct {
	sawBigint = false;
	#bigints = 1n;
	#whole = 1;
	#wholeCarry: bigint | undefined;
	#wholeTooLarge = false;
	#fraction = 1;

	multiply(value: Numeric): void {
		if (typeof value === 'bigint') {
			bounded(value);
			this.#bigints = bounded(this.#bigints * value);
			this.sawBigint = true;
		} else if (Number.isInteger(value)) {
			if (this.#wholeCarry === undefined) {
				const next = this.#whole * value;
				if (Number.isSafeInteger(next)) {
					this.#whole = next;
					return;
				}
				this.#wholeCarry = BigInt(this.#whole);
			}
			if (this.#wholeTooLarge) return;
			this.#wholeCarry *= BigInt(value);
			if (this.#wholeCarry >= PRODUCT_SHADOW_LIMIT || this.#wholeCarry <= -PRODUCT_SHADOW_LIMIT) {
				this.#wholeTooLarge = true;
			}
		} else this.#fraction *= value;
	}

	product(): Numeric {
		if (this.#wholeTooLarge) throw tooLarge();
		const whole = bounded(this.#bigints * (this.#wholeCarry ?? BigInt(this.#whole)));
		if (!Number.isFinite(this.#fraction)) return whole === 0n ? Number.NaN : this.#fraction * (whole < 0n ? -1 : 1);
		const fraction = ratioOf(this.#fraction);
		return finish({ numerator: bounded(whole * fraction.numerator), denominator: fraction.denominator });
	}
}

/**
 * VAR, STDEV, VARP and STDEVP of a group, exact for its BigInt and whole number values: n·Σx² − (Σx)² is taken
 * exactly and divided once.
 */
export class ExactVariance {
	sawBigint = false;
	#count = 0;
	#sum = new ExactSum();
	#squares = new ExactSum();

	add(value: Numeric): void {
		this.#count++;
		if (typeof value === 'bigint') {
			this.sawBigint = true;
			this.#sum.add(value);
			this.#squares.add(bounded(value * value));
		} else if (Number.isInteger(value)) {
			this.#sum.add(value);
			const square = value * value;
			this.#squares.add(Number.isSafeInteger(square) ? square : BigInt(value) * BigInt(value));
		} else {
			this.#sum.add(value);
			this.#squares.add(value * value);
		}
	}

	/** The sample variance (`population` false) or the population variance; `root` takes its square root. */
	variance(population: boolean, root: boolean): Numeric {
		const count = BigInt(this.#count);
		const divisor = population ? count * count : count * (count - 1n);
		if (divisor === 0n) return 0;
		const sum = this.#sum.ratio();
		const squares = this.#squares.ratio();
		if (sum === undefined || squares === undefined) return Number.NaN;
		const spread = {
			numerator:
				count * squares.numerator * sum.denominator * sum.denominator -
				sum.numerator * sum.numerator * squares.denominator,
			denominator: squares.denominator * sum.denominator * sum.denominator * divisor,
		};
		if (!root) return finish(spread);
		if (spread.numerator < 0n) return Number.NaN;
		if (spread.numerator % spread.denominator === 0n) return sqrtBigint(spread.numerator / spread.denominator);
		return sqrtOfRatio(spread.numerator, spread.denominator);
	}
}

/** A value beside a BigInt in an aggregate: a number as it is, anything else read as `+value` reads it. */
export function numericValue(value: unknown): Numeric {
	return typeof value === 'bigint' || typeof value === 'number' ? value : Number(value);
}

/** MEDIAN of values holding a BigInt: exact order, and the mean of the middle two exact. */
export function exactMedian(values: Numeric[]): Numeric {
	if (values.some((value) => value !== value)) return Number.NaN;
	const sorted = values.slice().sort(compareNumeric);
	const middle = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return sorted[middle];
	return meanOfTwo(sorted[middle - 1], sorted[middle]);
}

function meanOfTwo(a: Numeric, b: Numeric): Numeric {
	if (!isFiniteNumeric(a) || !isFiniteNumeric(b)) return (Number(a) + Number(b)) / 2;
	const sum = addRatios(ratioOf(a), ratioOf(b));
	return finish({ numerator: sum.numerator, denominator: sum.denominator * 2n });
}

function isFiniteNumeric(value: Numeric): boolean {
	return typeof value === 'bigint' || Number.isFinite(value);
}

/** MAD (median absolute deviation) of values holding a BigInt, exact until the result. */
export function exactMad(values: Numeric[]): Numeric {
	if (values.some((value) => value !== value)) return Number.NaN;
	if (!values.every(isFiniteNumeric)) return numberMad(values.map(Number));
	const ratios = values.map(ratioOf).sort(compareRatios);
	const median = medianRatio(ratios);
	const deviations = ratios
		.map((ratio) => {
			const difference = addRatios(ratio, { numerator: -median.numerator, denominator: median.denominator });
			return { numerator: absBigint(difference.numerator), denominator: difference.denominator };
		})
		.sort(compareRatios);
	return finish(medianRatio(deviations));
}

function numberMad(values: number[]): number {
	const sorted = values.sort((a, b) => a - b);
	const median = numberMedian(sorted);
	return numberMedian(sorted.map((value) => Math.abs(value - median)).sort((a, b) => a - b));
}

function numberMedian(sorted: number[]): number {
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function medianRatio(sorted: Ratio[]): Ratio {
	const middle = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return sorted[middle];
	const sum = addRatios(sorted[middle - 1], sorted[middle]);
	return { numerator: sum.numerator, denominator: sum.denominator * 2n };
}

/** MODE as legacy SQL's mathjs returns it, for values holding a BigInt: each value with the top count, in order. */
export function modeValues(values: unknown[]): unknown[] {
	const counts = new Map<string, number>();
	let modes: unknown[] = [];
	let top = 0;
	for (const value of values) {
		if (typeof value === 'number' && Number.isNaN(value)) {
			throw new Error('Cannot calculate mode of an array containing NaN values');
		}
		const key = valueKey(value);
		const count = (counts.get(key) ?? 0) + 1;
		counts.set(key, count);
		if (count === top) modes.push(value);
		else if (count > top) {
			top = count;
			modes = [value];
		}
	}
	return modes;
}
