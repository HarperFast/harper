/**
 * The legacy SQL aggregates MAD, MEAN, MODE, PROD and MEDIAN.
 *
 * These took their results from mathjs until 5.5, and they keep its rules: nested arrays are flattened, a boolean
 * counts as 0 or 1, a string is read as a number and refused when it is not one, and any other value is refused.
 *
 * Two results differ from mathjs, both where mathjs was wrong:
 * - MEDIAN and MAD compare values exactly. mathjs selected the middle value around a random pivot, as this does,
 *   but it compared two values as equal when they were within 1e-12 of each other in proportion, or within
 *   2.2e-16. MAD of the same values could differ in its last digits from one call to the next, and MEDIAN of values
 *   closer together than 2.2e-16 could be a value that was not the middle one.
 * - MODE counts a string that is also the name of an Object.prototype member, such as "toString".
 */

type Aggregate = 'mad' | 'mean' | 'median' | 'mode' | 'prod';

const EMPTY = {
	mad: 'Cannot calculate median absolute deviation (mad) of an empty array',
	mean: 'Cannot calculate the mean of an empty array',
	median: 'Cannot calculate median of an empty array',
	mode: 'Cannot calculate mode of an empty array',
	prod: 'Cannot calculate prod of an empty array',
};

function flatten(values: unknown[], name: Aggregate): unknown[] {
	const flat = values.flat(Infinity);
	if (flat.length === 0) throw new Error(EMPTY[name]);
	return flat;
}

function typeName(value: unknown): string {
	if (value === null) return 'null';
	if (value instanceof Date) return 'Date';
	return typeof value === 'object' ? 'Object' : typeof value;
}

function unexpectedType(value: unknown, name: Aggregate): TypeError {
	return new TypeError(`Cannot calculate ${name}, unexpected type of argument (type: ${typeName(value)})`);
}

function toNumber(value: unknown, name: Aggregate): number {
	if (typeof value === 'number') return value;
	if (typeof value === 'boolean') return value ? 1 : 0;
	if (typeof value === 'string') {
		const number = Number(value);
		if (Number.isNaN(number)) throw new Error(`Cannot convert "${value}" to a number`);
		return number;
	}
	throw unexpectedType(value, name);
}

/** The values as numbers, in an array this module owns and may reorder. */
function toNumbers(values: unknown[], name: Aggregate): Float64Array {
	const flat = flatten(values, name);
	const numbers = new Float64Array(flat.length);
	for (let i = 0; i < flat.length; i++) numbers[i] = toNumber(flat[i], name);
	return numbers;
}

/**
 * Whether a comes before b in ascending order, with -0 before +0, as Float64Array sorts them. Without that order the
 * median of numbers holding both zeros could be either zero, depending on the pivots.
 */
function before(a: number, b: number): boolean {
	return a < b || (a === 0 && b === 0 && 1 / a < 1 / b);
}

/**
 * Reorders the numbers so that the one of rank k, counted from 0 in ascending order, is at index k, with nothing
 * greater before it and nothing smaller after it. The numbers must not include NaN.
 *
 * Each pass splits the range in three around a pivot taken at random: smaller, equal and greater. The time is linear
 * in expectation whatever the order of the values, and repeated values end a pass early. The result does not depend
 * on the pivots, because the comparisons are exact and order -0 before +0.
 */
function selectRank(numbers: Float64Array, k: number): void {
	let low = 0;
	let high = numbers.length - 1;
	while (low < high) {
		const pivot = numbers[low + Math.floor(Math.random() * (high - low + 1))];
		let smaller = low;
		let greater = high;
		let i = low;
		while (i <= greater) {
			const number = numbers[i];
			if (before(number, pivot)) {
				numbers[i++] = numbers[smaller];
				numbers[smaller++] = number;
			} else if (before(pivot, number)) {
				numbers[i] = numbers[greater];
				numbers[greater--] = number;
			} else i++;
		}
		if (k < smaller) high = smaller - 1;
		else if (k > greater) low = greater + 1;
		else return;
	}
}

/** The median. Reorders the numbers. */
function medianOf(numbers: Float64Array): number {
	const length = numbers.length;
	for (let i = 0; i < length; i++) if (Number.isNaN(numbers[i])) return NaN;
	const middle = length >> 1;
	selectRank(numbers, middle);
	if (length % 2 === 1) return numbers[middle];
	// the rank below the middle is the greatest of the numbers selectRank left before it
	let below = numbers[0];
	for (let i = 1; i < middle; i++) if (before(below, numbers[i])) below = numbers[i];
	return (below + numbers[middle]) / 2;
}

export function mean(values: unknown[]): number {
	const numbers = toNumbers(values, 'mean');
	let sum = numbers[0];
	for (let i = 1; i < numbers.length; i++) sum += numbers[i];
	return sum / numbers.length;
}

export function median(values: unknown[]): number {
	return medianOf(toNumbers(values, 'median'));
}

/** The median absolute deviation: the median of each value's distance from the median. */
export function mad(values: unknown[]): number {
	const numbers = toNumbers(values, 'mad');
	const middle = medianOf(numbers);
	for (let i = 0; i < numbers.length; i++) numbers[i] = Math.abs(numbers[i] - middle);
	return medianOf(numbers);
}

/** The product. A single value is returned as it is, except that a string is read as a number. */
export function prod(values: unknown[]): unknown {
	const flat = flatten(values, 'prod');
	const first = flat[0];
	if (flat.length === 1) {
		if (first === undefined) throw new Error(EMPTY.prod);
		if (typeof first !== 'string') return first;
		const number = Number(first);
		if (Number.isNaN(number) && first !== 'NaN') throw new SyntaxError(`String "${first}" is no valid number`);
		return number;
	}
	let product = toNumber(first, 'prod');
	for (let i = 1; i < flat.length; i++) product *= toNumber(flat[i], 'prod');
	return product;
}

/**
 * Every value that occurs most often, in the order each reached that count. Values are counted by their text, so 1
 * and "1" are one value.
 */
export function mode(values: unknown[]): unknown[] {
	const counts = new Map<string, number>();
	let modes: unknown[] = [];
	let max = 0;
	for (const value of flatten(values, 'mode')) {
		if (typeof value === 'bigint' || (typeof value === 'object' && value !== null)) throw unexpectedType(value, 'mode');
		if (typeof value === 'number' && Number.isNaN(value)) {
			throw new Error('Cannot calculate mode of an array containing NaN values');
		}
		const key = String(value);
		const count = (counts.get(key) ?? 0) + 1;
		counts.set(key, count);
		if (count === max) modes.push(value);
		else if (count > max) {
			max = count;
			modes = [value];
		}
	}
	return modes;
}
