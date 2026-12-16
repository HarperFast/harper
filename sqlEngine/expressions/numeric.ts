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
// computed once: `-EXACT_LIMIT` in a comparison would build a 2^20-bit BigInt on every call
const NEGATIVE_EXACT_LIMIT = -EXACT_LIMIT;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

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
	if (value >= EXACT_LIMIT || value <= NEGATIVE_EXACT_LIMIT) throw tooLarge();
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
		return bounded(integer);
	}
	let number: number;
	try {
		number = toNumber(value);
	} catch {
		throw notWhole();
	}
	if (!Number.isInteger(number)) throw notWhole();
	return BigInt(number);
}

/** The integer a string spells, read as `wholeOperand` reads it; undefined for any other string. */
export function integerOfString(text: string): bigint | undefined {
	return integerOfText(text, MAX_EXACT_DIGITS) ?? undefined;
}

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
			return bounded(a ^ b);
		case '&':
			return bounded(a & b);
		case '|':
			return bounded(a | b);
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
	return bounded((2n * remainder >= scale ? floor + 1n : floor) * scale);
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
		return bounded(b ** e);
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

const FLOAT = new Float64Array(1);
const FLOAT_BITS = new BigUint64Array(FLOAT.buffer);

function ratioOf(value: Numeric): Ratio {
	if (typeof value === 'bigint') return { numerator: value, denominator: 1n };
	if (Number.isInteger(value)) return { numerator: BigInt(value), denominator: 1n };
	// a finite double is its 53-bit significand × 2^(exponent - 1075), read from its bits
	FLOAT[0] = value;
	const bits = FLOAT_BITS[0];
	const exponent = Number((bits >> 52n) & 0x7ffn);
	const significand = exponent === 0 ? bits & 0xfffffffffffffn : (bits & 0xfffffffffffffn) | 0x10000000000000n;
	const denominator = 1n << BigInt(1075 - Math.max(exponent, 1));
	return { numerator: value < 0 ? -significand : significand, denominator };
}

// both denominators are powers of two, so the larger is a common one and the sum's never grows past it
function addDyadic(a: Ratio, b: Ratio): Ratio {
	if (a.denominator === b.denominator) return { numerator: a.numerator + b.numerator, denominator: a.denominator };
	if (a.denominator > b.denominator) {
		return { numerator: a.numerator + b.numerator * (a.denominator / b.denominator), denominator: a.denominator };
	}
	return { numerator: a.numerator * (b.denominator / a.denominator) + b.numerator, denominator: b.denominator };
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
	return numerator % denominator === 0n ? bounded(numerator / denominator) : ratioToNumber(numerator, denominator);
}

/**
 * The running parts of a number aggregate, kept beside its number result so that a BigInt arriving later combines
 * exactly with the values before it: whole values in `whole` while it is a safe integer, fractions in `fraction`.
 * `exact` takes over, as an `ExactSum`, from the first BigInt or the first whole value the safe range cannot hold.
 */
export interface SumParts {
	whole: number;
	fraction: number;
	exact: ExactSum | undefined;
}

// The parts start as doubles (-0, and 0.5 before a product's 1), so a field never changes representation when a
// value outside the small-integer range arrives: V8 then migrates every object built so far, row after row.
export function newSumParts(): SumParts {
	return { whole: -0, fraction: -0, exact: undefined };
}

/** Adds `value` to `parts`; true once the sum holds a BigInt. */
export function addToParts(parts: SumParts, value: Numeric): boolean {
	if (parts.exact === undefined) {
		if (typeof value === 'number') {
			if (!Number.isInteger(value)) {
				parts.fraction += value;
				return false;
			}
			if (Number.isSafeInteger(parts.whole + value)) {
				parts.whole += value;
				return false;
			}
		}
		parts.exact = ExactSum.startingAt(parts.whole, parts.fraction);
	}
	parts.exact.add(value);
	return parts.exact.sawBigint;
}

/**
 * The sum of a group, exact for its BigInt and whole number values (whole numbers add as doubles while the total
 * is a safe integer and carry into a BigInt beyond); a fraction adds as a double.
 */
export class ExactSum {
	sawBigint = false;
	#bigints = 0n;
	#whole = 0;
	#wholeCarry = 0n;
	#fraction = 0;

	/** A sum whose whole values so far total `whole`, a safe integer, and whose fractions total `fraction`. */
	static startingAt(whole: number, fraction = 0): ExactSum {
		const sum = new ExactSum();
		sum.#whole = whole;
		sum.#fraction = fraction;
		return sum;
	}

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
		const whole = bounded(this.#bigints + this.#wholeCarry + BigInt(this.#whole));
		return addRatios({ numerator: whole, denominator: 1n }, ratioOf(this.#fraction));
	}

	quotient(count = 1): Numeric {
		const total = this.ratio();
		if (total === undefined) return this.#fraction;
		return finish({ numerator: total.numerator, denominator: total.denominator * BigInt(count) });
	}
}

/** The product of a group, exact for its BigInt and whole number values; a fraction multiplies as a double. */
export class ExactProduct {
	sawBigint = false;
	#zero = false;
	#bigints = 1n;
	#whole = 1;
	#wholeCarry: bigint | undefined;
	#wholeTooLarge = false;
	#wholeUncarried = false;
	#bigintsTooLarge = false;
	#fraction = 1;

	/** A product whose whole values so far multiply to `whole`, or passed the carry (`uncarried`), and fractions to `fraction`. */
	static startingAt(whole: number | bigint, fraction: number, uncarried: boolean): ExactProduct {
		const exact = new ExactProduct();
		if (typeof whole === 'bigint') exact.#wholeCarry = whole;
		else exact.multiply(whole);
		exact.#wholeTooLarge = exact.#wholeUncarried = uncarried;
		exact.#fraction = fraction;
		return exact;
	}

	multiply(value: Numeric): void {
		if (typeof value === 'bigint') {
			this.sawBigint = true;
			if (value === 0n) this.#zero = true;
			if (this.#zero || this.#bigintsTooLarge) return;
			this.#bigints *= value;
			if (this.#bigints >= EXACT_LIMIT || this.#bigints <= NEGATIVE_EXACT_LIMIT) this.#bigintsTooLarge = true;
		} else if (Number.isInteger(value)) {
			if (value === 0) this.#zero = true;
			if (this.#zero || this.#wholeTooLarge) return;
			if (this.#wholeCarry === undefined) {
				const next = this.#whole * value;
				if (Number.isSafeInteger(next)) {
					this.#whole = next;
					return;
				}
				this.#wholeCarry = BigInt(this.#whole);
			}
			this.#wholeCarry *= BigInt(value);
			if (this.#wholeCarry >= EXACT_LIMIT || this.#wholeCarry <= NEGATIVE_EXACT_LIMIT) this.#wholeTooLarge = true;
		} else this.#fraction *= value;
	}

	product(): Numeric {
		if (!Number.isFinite(this.#fraction)) return this.#zero ? Number.NaN : this.#fraction * this.#sign();
		if (this.#zero) return 0n;
		if (this.#wholeUncarried) {
			throw new ClientError('PROD cannot keep exact a product of numbers past 2^1024 that comes before a BigInt');
		}
		if (this.#wholeTooLarge || this.#bigintsTooLarge) throw tooLarge();
		const whole = bounded(this.#bigints * (this.#wholeCarry ?? BigInt(this.#whole)));
		const fraction = ratioOf(this.#fraction);
		return finish({ numerator: whole * fraction.numerator, denominator: fraction.denominator });
	}

	#sign(): number {
		return this.#bigints < 0n !== (this.#wholeCarry ?? BigInt(this.#whole)) < 0n ? -1 : 1;
	}
}

/**
 * `SumParts` for a product: whole values in `whole` while it is a safe integer, then in `carry` up to the double
 * range, past which a number-only product is ±Infinity and is not carried (`beyondCarry`); fractions in `fraction`.
 */
export interface ProductParts {
	whole: number;
	carry: bigint | undefined;
	beyondCarry: boolean;
	fraction: number;
	exact: ExactProduct | undefined;
}

// a whole product this large has no finite double, so carrying it further would only feed a later BigInt
const CARRY_LIMIT = 1n << 1024n;
const NEGATIVE_CARRY_LIMIT = -CARRY_LIMIT;

export function newProductParts(): ProductParts {
	const parts: ProductParts = { whole: 0.5, carry: undefined, beyondCarry: false, fraction: 0.5, exact: undefined };
	parts.whole = 1;
	parts.fraction = 1;
	return parts;
}

/** Multiplies `value` into `parts`. A BigInt after whole values past the double range is a 400, unless one is zero. */
export function multiplyParts(parts: ProductParts, value: Numeric): void {
	if (parts.exact === undefined) {
		if (typeof value === 'number') {
			if (!Number.isInteger(value)) parts.fraction *= value;
			else if (value === 0) {
				parts.whole = 0;
				parts.carry = undefined;
				parts.beyondCarry = false;
			} else if (!parts.beyondCarry) {
				if (parts.carry === undefined) {
					const next = parts.whole * value;
					if (Number.isSafeInteger(next)) {
						parts.whole = next;
						return;
					}
					parts.carry = BigInt(parts.whole);
				}
				parts.carry *= BigInt(value);
				if (parts.carry >= CARRY_LIMIT || parts.carry <= NEGATIVE_CARRY_LIMIT) {
					parts.carry = undefined;
					parts.beyondCarry = true;
				}
			}
			return;
		}
		parts.exact = ExactProduct.startingAt(
			parts.beyondCarry ? 1 : (parts.carry ?? parts.whole),
			parts.fraction,
			parts.beyondCarry
		);
	}
	parts.exact.multiply(value);
}

/**
 * VAR, STDEV, VARP and STDEVP of a group holding a BigInt: n·Σx² − (Σx)² is taken exactly and divided once. Only
 * the fractions summed before the shadow started are doubles, and a rounding of theirs below zero reads as 0.
 */
export class ExactVariance {
	sawBigint = false;
	#count = 0;
	#sum = new ExactSum();
	#squares = new ExactSum();
	#fractions: Ratio = { numerator: 0n, denominator: 1n };
	#fractionSquares: Ratio = { numerator: 0n, denominator: 1n };

	/** The variance of `count` values whose whole values sum to safe integers, and whose fractions to doubles. */
	static startingAt(count: number, sum: number, squares: number, fractionSum = 0, fractionSquares = 0): ExactVariance {
		const variance = new ExactVariance();
		variance.#count = count;
		variance.#sum = ExactSum.startingAt(sum, fractionSum);
		variance.#squares = ExactSum.startingAt(squares, fractionSquares);
		return variance;
	}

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
		} else if (Number.isFinite(value)) {
			// exact from here on; only fractions before the shadow started were summed as doubles
			const ratio = ratioOf(value);
			this.#fractions = addDyadic(this.#fractions, ratio);
			this.#fractionSquares = addDyadic(this.#fractionSquares, {
				numerator: ratio.numerator * ratio.numerator,
				denominator: ratio.denominator * ratio.denominator,
			});
		} else {
			this.#sum.add(value);
			this.#squares.add(value);
		}
	}

	/** The sample variance (`population` false) or the population variance; `root` takes its square root. */
	variance(population: boolean, root: boolean): Numeric {
		const count = BigInt(this.#count);
		const divisor = population ? count * count : count * (count - 1n);
		if (divisor === 0n) return 0;
		const sums = this.#sum.ratio();
		const squareSums = this.#squares.ratio();
		if (sums === undefined || squareSums === undefined) return Number.NaN;
		const sum = addRatios(sums, this.#fractions);
		const squares = addRatios(squareSums, this.#fractionSquares);
		const numerator =
			count * squares.numerator * sum.denominator * sum.denominator -
			sum.numerator * sum.numerator * squares.denominator;
		if (numerator <= 0n) return 0n;
		const denominator = squares.denominator * sum.denominator * sum.denominator * divisor;
		if (!root) return finish({ numerator, denominator });
		if (numerator % denominator === 0n) return sqrtBigint(numerator / denominator);
		return sqrtOfRatio(numerator, denominator);
	}
}

/** `SumParts` for a variance: the count, Σx and Σx² of whole values and of fractions, until `exact` takes over. */
export interface VarianceParts {
	count: number;
	whole: number;
	wholeSquares: number;
	fraction: number;
	fractionSquares: number;
	exact: ExactVariance | undefined;
}

export function newVarianceParts(): VarianceParts {
	return { count: 0, whole: -0, wholeSquares: -0, fraction: -0, fractionSquares: -0, exact: undefined };
}

export function addToVarianceParts(parts: VarianceParts, value: Numeric): void {
	if (parts.exact === undefined) {
		if (typeof value === 'number') {
			if (!Number.isInteger(value)) {
				parts.count++;
				parts.fraction += value;
				parts.fractionSquares += value * value;
				return;
			}
			const squares = parts.wholeSquares + value * value;
			if (Number.isSafeInteger(parts.whole + value) && Number.isSafeInteger(squares)) {
				parts.count++;
				parts.whole += value;
				parts.wholeSquares = squares;
				return;
			}
		}
		parts.exact = ExactVariance.startingAt(
			parts.count,
			parts.whole,
			parts.wholeSquares,
			parts.fraction,
			parts.fractionSquares
		);
	}
	parts.exact.add(value);
}

/**
 * A value beside a BigInt in an aggregate: a number as it is, a string that spells an integer beyond 2^53 as that
 * BigInt, anything else as `+value` reads it.
 */
export function numericValue(value: unknown): Numeric {
	if (typeof value === 'bigint' || typeof value === 'number') return value;
	if (typeof value === 'string') {
		const integer = integerOfText(value, MAX_EXACT_DIGITS);
		if (typeof integer === 'bigint') return integer > MAX_SAFE || integer < -MAX_SAFE ? integer : Number(integer);
	}
	return Number(value);
}

/** MEDIAN of values holding a BigInt: exact order, and the mean of the middle two exact. */
export function exactMedian(values: Numeric[]): Numeric {
	if (values.some((value) => value !== value)) return Number.NaN;
	const sorted = values.slice().sort(compareNumeric);
	const middle = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return wholeAsBigint(sorted[middle]);
	return meanOfTwo(sorted[middle - 1], sorted[middle]);
}

function wholeAsBigint(value: Numeric): Numeric {
	return typeof value === 'number' && Number.isInteger(value) ? BigInt(value) : value;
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
