/**
 * The value a pushed SQL condition looks up in an index, read by the residual's rules
 * (`expressions/values.ts`), never by `Table.search`'s URL reading (`coerceType`): the leaves this
 * builds carry `SQL_VALUE`, which makes `_prepareQueryConditions` skip that reading. See
 * sqlEngine/DESIGN.md, "Pushed values".
 *
 * Indexes and `filterByType` order values by `compareKeys`: null < false < true < numbers < strings.
 */

import { compareValues, isBigintSpelling, stringToNumber } from '../expressions/values.ts';

export type Comparator = 'equals' | 'ne' | 'lt' | 'le' | 'gt' | 'ge';

export interface Seek {
	comparator: Comparator;
	value: unknown;
}

export interface Reading {
	/** OR-ed for `equals` and the ranges, AND-ed for `ne` */
	seeks: Seek[];
	/** the seeks select a superset of the residual's rows, so the conjunct is also kept as a residual */
	recheck: boolean;
	/** the seeks keep a reading the residual does not share (a Date equality, #4151), so no recheck may follow */
	indexOnly?: boolean;
}

/** No index condition selects a superset of the rows: the conjunct stays a residual. */
export const WITHHELD = 'withheld';
/** The residual has no meaningful reading either (a Date against text, #4151): the statement is refused. */
export const REFUSED = 'refused';

export type BoundReading = Reading | typeof WITHHELD | typeof REFUSED;

export interface ReadAttribute {
	type?: string;
	elementType?: string;
}

const RANGE = new Set<Comparator>(['lt', 'le', 'gt', 'ge']);
// coerceType's (resources/Table.ts) reading of date text, which an index on a Date attribute keeps
const ENDS_WITH_TIMEZONE = /[+-][0-9]{2}:[0-9]{2}|[a-zA-Z]$/;

export function readBound(value: unknown, attribute: ReadAttribute | undefined, comparator: Comparator): BoundReading {
	if (value == null) return as(value, comparator);
	if (attribute?.elementType !== undefined) {
		const reading = readScalar(value, attribute.elementType, comparator);
		// The index holds one entry per element, which the residual's whole-value comparison never matches, so a
		// superset cannot be rechecked: an element is compared with a quoted number by its number, as before.
		return typeof reading !== 'string' && reading.recheck ? as(stringToNumber(value as string), comparator) : reading;
	}
	return readScalar(value, attribute?.type, comparator);
}

function readScalar(value: unknown, type: string | undefined, comparator: Comparator): BoundReading {
	switch (type) {
		case 'Int':
		case 'Long':
		case 'Float':
			return readNumber(value, comparator);
		case 'BigInt':
			return readBigint(value, comparator);
		case 'Boolean':
			return readBoolean(value, comparator);
		case 'Date':
			return readDate(value, comparator);
		case undefined:
		case 'Any':
			return readUntyped(value, comparator);
		default:
			return as(value, comparator);
	}
}

function as(value: unknown, comparator: Comparator, recheck = false): Reading {
	return { seeks: [{ comparator, value }], recheck };
}

function numericReading(value: unknown): number {
	if (typeof value === 'number') return value;
	if (typeof value === 'string') return stringToNumber(value);
	if (typeof value === 'boolean') return +value;
	return Number.NaN;
}

function readNumber(value: unknown, comparator: Comparator): Reading {
	if (typeof value === 'boolean' && !RANGE.has(comparator)) return as(value, comparator);
	const n = numericReading(value);
	// a string with no numeric reading sorts after every number, as the residual orders it
	return as(n === n ? n : value, comparator);
}

function readBigint(value: unknown, comparator: Comparator): BoundReading {
	if (typeof value === 'bigint') return as(value, comparator);
	if (typeof value === 'number' && Number.isInteger(value)) return as(BigInt(value), comparator);
	if (typeof value === 'string' && isBigintSpelling(value)) return as(BigInt(value.trim()), comparator);
	return WITHHELD;
}

// a Boolean attribute stores only false and true, so the residual is evaluated on each
function readBoolean(value: unknown, comparator: Comparator): Reading {
	if (!RANGE.has(comparator)) return as(value, comparator);
	const matches = [false, true].filter((stored) => {
		const order = compareValues(stored, value);
		if (order !== order) return false;
		return comparator === 'lt'
			? order < 0
			: comparator === 'le'
				? order <= 0
				: comparator === 'gt'
					? order > 0
					: order >= 0;
	});
	if (matches.length === 2) return as(false, 'ge');
	if (matches.length === 1) return as(matches[0], 'equals');
	return as(true, 'gt');
}

function epochReading(value: unknown): number | undefined {
	if (typeof value === 'number') return value;
	if (typeof value === 'boolean') return +value;
	if (typeof value !== 'string') return undefined;
	const n = stringToNumber(value);
	if (n === n) return n;
	if (value.trim() === '' || value === 'null') return undefined;
	const time = new Date(ENDS_WITH_TIMEZONE.test(value) ? value : value + 'Z').getTime();
	return time === time ? time : undefined;
}

// Dates are indexed as epoch numbers. The residual's Date comparisons are #4151's: a Date there equals
// no literal and orders against text by `String(date)`, so the index keeps its own date reading.
function readDate(value: unknown, comparator: Comparator): BoundReading {
	if (RANGE.has(comparator)) {
		const epoch = epochReading(value);
		return epoch === undefined ? REFUSED : as(epoch, comparator);
	}
	const epoch = typeof value === 'boolean' ? undefined : epochReading(value);
	return epoch === undefined
		? as(value, comparator)
		: { seeks: [{ comparator, value: epoch }], recheck: false, indexOnly: true };
}

function readUntyped(value: unknown, comparator: Comparator): Reading {
	if (typeof value !== 'string') return as(value, comparator);
	const n = stringToNumber(value);
	if (!RANGE.has(comparator))
		// the residual equates the string with itself and with every number its reading equals
		return n === n
			? {
					seeks: [
						{ comparator, value },
						{ comparator, value: n },
					],
					recheck: false,
				}
			: as(value, comparator);
	// a string with no numeric reading orders after every number and boolean in both
	if (n !== n) return as(value, comparator);
	// The residual compares a quoted number with stored numbers by number and with stored strings as text. As
	// written it keeps every number and boolean below it; read as `n` it keeps every string above it.
	if (comparator === 'lt' || comparator === 'le') return as(value, comparator, true);
	// a boolean, which sorts below every number, satisfies it when the residual's 0 or 1 does
	const satisfies = (ordinal: number) => (comparator === 'gt' ? ordinal > n : ordinal >= n);
	if (satisfies(0)) return as(false, 'ge', true);
	if (satisfies(1)) return as(true, 'ge', true);
	return as(n, comparator, true);
}
