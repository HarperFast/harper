/**
 * The value a pushed SQL condition looks up in an index, read by the residual's rules
 * (`expressions/values.ts`), never by `Table.search`'s URL reading (`coerceType`): the search targets the
 * engine builds carry `SQL_VALUE`, which makes `_prepareQueryConditions` skip that reading. See
 * sqlEngine/DESIGN.md, "Pushed values".
 *
 * Indexes and `filterByType` order values by `compareKeys`: null < false < true < numbers < strings.
 */

import { compareValues, isBigintSpelling, stringToNumber } from '../expressions/values.ts';
import { ISO_DATE } from '../../utility/common_utils.ts';

export type Comparator = 'equals' | 'ne' | 'lt' | 'le' | 'gt' | 'ge';
type RangeComparator = 'lt' | 'le' | 'gt' | 'ge';
type Bound = [value: unknown, comparator: RangeComparator];

export interface Seek {
	comparator: string;
	value: unknown;
}

/** No index condition selects the residual's rows: the conjunct stays a residual. */
export const WITHHELD = Symbol('withheld');
/** The residual has no meaningful reading either (a Date against text, #4151): the statement is refused. */
export const REFUSED = Symbol('refused');

/** The seeks are OR-ed for `equals` and the ranges, AND-ed for `ne`. */
export type BoundReading = Seek[] | typeof WITHHELD | typeof REFUSED;

interface ReadAttribute {
	type?: string;
	elementType?: string;
}

const RANGE = new Set<string>(['lt', 'le', 'gt', 'ge']);
// coerceType's (resources/Table.ts) reading of date text, which an index on a Date attribute keeps
const ENDS_WITH_TIMEZONE = /[+-][0-9]{2}:[0-9]{2}|[a-zA-Z]$/;

// a list's index holds one entry per element, read by the element type
const typeOf = (attribute: ReadAttribute | undefined) => attribute?.elementType ?? attribute?.type;

export function readBound(value: unknown, attribute: ReadAttribute | undefined, comparator: Comparator): BoundReading {
	if (value == null) return [{ comparator, value }];
	if (RANGE.has(comparator)) return readRange([[value, comparator as RangeComparator]], attribute);
	switch (typeOf(attribute)) {
		case 'BigInt': {
			const bigint = bigintOf(value);
			return bigint === undefined ? WITHHELD : [{ comparator, value: bigint }];
		}
		case 'Int':
		case 'Long':
		case 'Float': {
			// a string with no numeric reading equals no stored number
			const n = typeof value === 'string' ? stringToNumber(value) : Number.NaN;
			return [{ comparator, value: n === n ? n : value }];
		}
		case 'Date': {
			// the index keeps its date reading, where the residual equals a Date to no literal (#4151)
			const epoch = typeof value === 'boolean' ? undefined : epochOf(value);
			return [{ comparator, value: epoch ?? value }];
		}
		case undefined:
		case 'Any': {
			// the residual equates a string with itself and with every number its reading equals
			const n = typeof value === 'string' ? stringToNumber(value) : Number.NaN;
			if (n !== n) return [{ comparator, value }];
			const seeks: Seek[] = [
				{ comparator, value },
				{ comparator, value: n },
			];
			// a double cannot hold the integer, which a stored bigint can
			if (Number.isFinite(n) && !Number.isSafeInteger(n) && isBigintSpelling(value as string))
				seeks.push({ comparator, value: BigInt((value as string).trim()) });
			return seeks;
		}
	}
	return [{ comparator, value }];
}

/** The seeks for a range of one or two bounds (BETWEEN is `ge` and `le`). */
export function readRange(bounds: Bound[], attribute: ReadAttribute | undefined): BoundReading {
	const type = typeOf(attribute);
	if (type === 'Boolean') return booleanSeeks(bounds) ?? [{ comparator: 'gt', value: true }];
	if ((type === undefined || type === 'Any') && bounds.some(([value]) => typeof value === 'string'))
		return readMixedRange(bounds);
	const read: Bound[] = [];
	for (const [value, comparator] of bounds) {
		const bound = boundValue(value, type);
		if (bound === WITHHELD || bound === REFUSED) return bound;
		read.push([bound, comparator]);
	}
	return [read.length === 1 ? { comparator: read[0][1], value: read[0][0] } : fused(read[0], read[1])];
}

function boundValue(value: unknown, type: string | undefined): unknown {
	switch (type) {
		case 'Int':
		case 'Long':
		case 'Float': {
			// a string with no numeric reading sorts after every number, as the residual orders it
			const n = numericReading(value);
			return n === n ? n : value;
		}
		case 'BigInt':
			return bigintOf(value) ?? WITHHELD;
		case 'Date':
			// the residual would compare `String(date)` with the text (#4151)
			return epochOf(value) ?? REFUSED;
	}
	// a number or boolean bound on an untyped attribute is sought as written
	return value;
}

function fused([low, lower]: Bound, [high, upper]: Bound): Seek {
	const comparator = lower + upper;
	return { comparator: comparator === 'gele' ? 'between' : comparator, value: [low, high] };
}

function holds(order: number, comparator: RangeComparator): boolean {
	if (order !== order) return false;
	if (comparator === 'lt') return order < 0;
	if (comparator === 'le') return order <= 0;
	return comparator === 'gt' ? order > 0 : order >= 0;
}

// the residual reads a boolean by 0 or 1, so each one is tested; undefined when neither holds
function booleanSeeks(bounds: Bound[]): Seek[] | undefined {
	const matching = [false, true].filter((stored) =>
		bounds.every(([value, comparator]) => holds(compareValues(stored, value), comparator))
	);
	if (matching.length === 2) return [{ comparator: 'between', value: [false, true] }];
	return matching.length === 1 ? [{ comparator: 'equals', value: matching[0] }] : undefined;
}

interface End {
	value: unknown;
	inclusive: boolean;
}

/**
 * A range with a quoted bound on an untyped attribute. The residual reads each stored kind its own way: a boolean
 * by 0 or 1, a number by number, a string as text against a quoted bound; so each kind gets its own seek. A string
 * against an unquoted bound is read as the index orders it (after every number), not by its number. ISO date text
 * bounds numbers (and Dates) by its epoch, as `autoCast` read it, where the residual orders every number below it.
 */
function readMixedRange(bounds: Bound[]): BoundReading {
	const seeks = booleanSeeks(bounds) ?? [];
	let numberLow: End = { value: -Infinity, inclusive: true };
	let numberHigh: End = { value: Infinity, inclusive: true };
	let numbers = true;
	let textLow: End = { value: '', inclusive: true };
	let textHigh: End | undefined;
	let texts = true;
	for (const [value, comparator] of bounds) {
		const lower = comparator === 'gt' || comparator === 'ge';
		const inclusive = comparator === 'ge' || comparator === 'le';
		const n = typeof value === 'string' && ISO_DATE.test(value) ? new Date(value).getTime() : numericReading(value);
		if (n === n) {
			if (lower) numberLow = tighter(numberLow, { value: n, inclusive }, 1);
			else numberHigh = tighter(numberHigh, { value: n, inclusive }, -1);
		} else if (lower) numbers = false; // no number sorts after text with no numeric reading
		if (typeof value === 'string') {
			if (lower) textLow = tighter(textLow, { value, inclusive }, 1);
			else textHigh = textHigh ? tighter(textHigh, { value, inclusive }, -1) : { value, inclusive };
		} else if (!lower) texts = false; // every string sorts after a number
	}
	if (numbers && isInterval(numberLow, numberHigh)) seeks.push(interval(numberLow, numberHigh));
	if (texts && !textHigh) seeks.push({ comparator: textLow.inclusive ? 'ge' : 'gt', value: textLow.value });
	else if (texts && isInterval(textLow, textHigh)) seeks.push(interval(textLow, textHigh));
	// no key sorts between false and true
	return seeks.length > 0 ? seeks : [{ comparator: 'gtlt', value: [false, true] }];
}

// the end that admits fewer values: for a lower end (`direction` 1) the greater one
function tighter(current: End, next: End, direction: 1 | -1): End {
	const order = compareValues(next.value, current.value) * direction;
	if (order > 0) return next;
	if (order < 0) return current;
	return current.inclusive ? next : current;
}

function isInterval(low: End, high: End): boolean {
	const order = compareValues(low.value, high.value);
	return order < 0 || (order === 0 && low.inclusive && high.inclusive);
}

function interval(low: End, high: End): Seek {
	return fused([low.value, low.inclusive ? 'ge' : 'gt'], [high.value, high.inclusive ? 'le' : 'lt']);
}

function numericReading(value: unknown): number {
	if (typeof value === 'number') return value;
	if (typeof value === 'string') return stringToNumber(value);
	if (typeof value === 'boolean') return +value;
	return Number.NaN;
}

function bigintOf(value: unknown): bigint | undefined {
	if (typeof value === 'bigint') return value;
	if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
	if (typeof value === 'string' && isBigintSpelling(value)) return BigInt(value.trim());
	return undefined;
}

// Dates are indexed as epoch numbers
function epochOf(value: unknown): number | undefined {
	if (typeof value === 'number') return value;
	if (typeof value === 'boolean') return +value;
	if (typeof value !== 'string') return undefined;
	const n = stringToNumber(value);
	if (n === n) return n;
	if (value.trim() === '' || value === 'null') return undefined;
	const time = new Date(ENDS_WITH_TIMEZONE.test(value) ? value : value + 'Z').getTime();
	return time === time ? time : undefined;
}

/**
 * One ordered seek over a quoted range on an untyped attribute that selects every row the residual does and some it
 * does not, for a scan ordered by the attribute: the kind-by-kind seeks of `readMixedRange` would lose the index
 * order. The caller keeps the conjunct as a residual filter.
 */
export function readSupersetRange(bounds: Bound[]): Seek {
	const read = bounds.map(([value, comparator]): Bound => {
		if (typeof value !== 'string') return [value, comparator];
		const n = ISO_DATE.test(value) ? new Date(value).getTime() : stringToNumber(value);
		// as written, an upper bound keeps every boolean and number below it, and a lower one with no numeric reading
		// keeps the strings above it, which are all the residual admits
		if (comparator === 'lt' || comparator === 'le' || n !== n) return [value, comparator];
		// read as its number, a lower bound keeps every string; a boolean sorts below every number
		const holds = (ordinal: number) => (comparator === 'gt' ? ordinal > n : ordinal >= n);
		if (holds(0)) return [false, 'ge'];
		return holds(1) ? [true, 'ge'] : [n, comparator];
	});
	return read.length === 1 ? { comparator: read[0][1], value: read[0][0] } : fused(read[0], read[1]);
}
