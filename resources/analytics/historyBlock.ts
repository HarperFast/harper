import { Packr } from 'msgpackr';
import { type Buckets, Histogram, PERCENTILES, PERCENTILE_FRACTIONS, PERCENTILE_NAMES } from './historyHistogram.ts';
import { MAX, NEWEST, PER_OBSERVATION, PER_ROW, SERIES_ATTRIBUTES, measureKind } from './metadata.ts';

// Besides the fold kinds of read.ts: a row's own `ratio`, kept only while a state is one row, since a fold recomputes it
const RATIO = 4;
const SERIES_ATTRIBUTE_SET = new Set(SERIES_ATTRIBUTES);
const NOT_A_MEASURE = new Set(['id', 'node', 'bucketRows']);

interface Measure {
	kind: number;
	value: number;
	weight: number;
}

// Flags of a finest window's series, which decide how windows add up to a period (`addWindow`).
// a report row: its `period` is its window's length
export const REPORT_ROW = 1;
// a report row whose `count` and `total` are the window's amounts, not a gauge (`byThread`) or a cumulative series
export const SUMMED = 2;
// a report row whose reported buckets were refused, so the period gets no percentiles, as a direct fold gives it none
export const UNBINNED = 4;
const FLAGS = REPORT_ROW | SUMMED | UNBINNED;
// the amounts of a summed row; its other numbers are means
const AMOUNTS = new Set(['count', 'total']);

/** One series in one entry, or an accumulator of several: each per-row and per-observation measure is the weighted mean
 * of the rows that carry it, as `bucketResults` folds stored rows. */
export interface SeriesState {
	rows: number;
	numbers: Map<string, Measure>;
	others: Map<string, unknown>;
	histogram?: Histogram;
	cumulative: boolean;
	// `ratio` is totalSum / totalCount over the rows that carry `total` and a positive `count`, as bucketResults takes it
	totalCount: number;
	totalSum: number;
	// set on a finest window's series only
	flags: number;
}

export function newState(): SeriesState {
	return { rows: 0, numbers: new Map(), others: new Map(), cumulative: false, totalCount: 0, totalSum: 0, flags: 0 };
}

/**
 * A stored row (a cycle's `hdb_analytics` row, or one read back from the table) as one-row state. `histogram` is the
 * cycle's merged bucket counts for the series, which the state takes over. A finest window's row also gives its
 * `flags` and, for a summed row, each mean's `weights`: the samples that carried it, which `PeriodAggregate` weighed it
 * by (default: `count`).
 */
export function stateFromRow(
	row: Record<string, any>,
	histogram?: Histogram,
	flags = 0,
	weights?: Record<string, number>
): SeriesState {
	const state = newState();
	state.rows = 1;
	state.flags = flags & FLAGS;
	const summed = (state.flags & SUMMED) !== 0;
	// a window's only report of a series leaves its row without `count`; the next report would have made it 1
	const count = typeof row.count === 'number' && row.count > 0 ? row.count : summed ? 1 : 0;
	for (const attribute in row) {
		if (SERIES_ATTRIBUTE_SET.has(attribute) || NOT_A_MEASURE.has(attribute)) continue;
		const value = row[attribute];
		if (value === undefined) continue;
		if (typeof value === 'number') {
			const kind = attribute === 'ratio' ? RATIO : measureKind(attribute);
			let weight = kind === PER_OBSERVATION ? count : 1;
			if (summed && (kind === PER_OBSERVATION || kind === PER_ROW) && !AMOUNTS.has(attribute) && attribute !== 'period')
				weight = weights?.[attribute] ?? count;
			state.numbers.set(attribute, { kind, value, weight });
		} else state.others.set(attribute, value);
	}
	state.cumulative = row.cumulative === true;
	// as `PeriodAggregate` takes a report's `count: 0`
	if (summed && !(state.numbers.get('count')?.value > 0))
		state.numbers.set('count', { kind: measureKind('count'), value: 1, weight: 1 });
	if (count > 0 && Number.isFinite(row.total)) {
		state.totalCount = count;
		state.totalSum = row.total;
	}
	if (histogram && histogram.total > 0) state.histogram = histogram;
	return state;
}

export function cloneState(state: SeriesState): SeriesState {
	const numbers = new Map<string, Measure>();
	for (const [name, measure] of state.numbers) numbers.set(name, { ...measure });
	let histogram: Histogram | undefined;
	if (state.histogram) {
		histogram = new Histogram();
		histogram.merge(state.histogram);
	}
	return { ...state, numbers, others: new Map(state.others), histogram };
}

function observations(state: SeriesState): number {
	const count = state.numbers.get('count');
	return count ? count.value * count.weight : 0;
}

function hasPercentileColumns(state: SeriesState): boolean {
	for (const name of PERCENTILE_NAMES) if (state.numbers.has(name)) return true;
	return false;
}

// a series with both folds its histogram; one row on its own keeps its stored percentiles
function percentileSource(state: SeriesState): 'histogram' | 'columns' | 'none' {
	if (state.histogram) return 'histogram';
	return hasPercentileColumns(state) ? 'columns' : 'none';
}

/**
 * Adds a histogram's percentiles as per-observation columns, as a stored table row carries them. A rolled-up entry is
 * written with both, so a read that does not fold never decodes a histogram.
 */
export function addPercentileColumns(state: SeriesState): void {
	if (!state.histogram || hasPercentileColumns(state)) return;
	const weight = observations(state);
	const values = state.histogram.quantiles(PERCENTILE_FRACTIONS);
	for (let i = 0; i < PERCENTILES.length; i++) {
		// within the bucket error already, so float32 loses nothing that matters and halves the column
		if (Number.isFinite(values[i]))
			state.numbers.set(PERCENTILES[i][0], { kind: PER_OBSERVATION, value: Math.fround(values[i]), weight });
	}
}

/** For a fold with a stored table row, which has percentiles but no histogram. */
function percentilesToColumns(state: SeriesState): void {
	addPercentileColumns(state);
	state.histogram = undefined;
}

/**
 * Merges the histograms, or brings both to percentile columns when only one side has a histogram. Runs before the counts
 * merge, since they weigh the columns; returns `source` with the percentile columns that are left to fold.
 */
function mergePercentiles(target: SeriesState, source: SeriesState): SeriesState {
	const targetPercentiles = target.rows > 0 ? percentileSource(target) : 'none';
	const sourcePercentiles = percentileSource(source);
	if (targetPercentiles === 'histogram' && sourcePercentiles === 'histogram') {
		target.histogram.merge(source.histogram);
		for (const name of PERCENTILE_NAMES) target.numbers.delete(name);
		source = { ...source, numbers: withoutPercentiles(source.numbers) };
	} else if (targetPercentiles === 'none' && sourcePercentiles === 'histogram') {
		target.histogram = new Histogram();
		target.histogram.merge(source.histogram);
	} else if (targetPercentiles !== 'none' && sourcePercentiles !== 'none' && targetPercentiles !== sourcePercentiles) {
		percentilesToColumns(target);
		if (source.histogram) {
			source = cloneState(source);
			percentilesToColumns(source);
		}
	}
	return source;
}

function foldMean(existing: Measure, measure: Measure): void {
	const weight = existing.weight + measure.weight;
	if (measure.weight > 0)
		existing.value =
			existing.weight > 0
				? (existing.value * existing.weight + measure.value * measure.weight) / weight
				: measure.value;
	else if (existing.weight === 0) existing.value = measure.value;
	existing.weight = weight;
}

/** Folds `source`, which is newer, into `target` (mutated); returns the target. */
export function foldState(target: SeriesState, source: SeriesState): SeriesState {
	if (source.cumulative !== target.cumulative && target.rows > 0) {
		// a series that switched between cumulative and summed keeps only its newest form
		return Object.assign(target, cloneState(source));
	}
	if (source.cumulative) {
		const rows = target.rows + source.rows;
		Object.assign(target, cloneState(source));
		target.rows = rows;
		return target;
	}
	source = mergePercentiles(target, source);
	for (const [name, measure] of source.numbers) {
		const existing = target.numbers.get(name);
		if (!existing) {
			target.numbers.set(name, { ...measure });
			target.others.delete(name);
			continue;
		}
		switch (measure.kind) {
			case MAX:
				if (measure.value > existing.value) existing.value = measure.value;
				break;
			case NEWEST:
			case RATIO:
				existing.value = measure.value;
				break;
			default:
				foldMean(existing, measure);
		}
	}
	// a period without a number for a measure leaves the numbers of the others
	for (const [name, value] of source.others) if (!target.numbers.has(name)) target.others.set(name, value);
	target.rows += source.rows;
	target.totalCount += source.totalCount;
	target.totalSum += source.totalSum;
	if (target.rows > 1) target.numbers.delete('ratio');
	return target;
}

function sampledAt(state: SeriesState): number {
	return state.numbers.get('sampledAt')?.value ?? -Infinity;
}

/**
 * Folds a finest window's state, which is newer, into `target`, the state of the aggregation period its windows add up
 * to (finish it with `periodRowState`). A summed series adds its amounts and folds every mean by the samples that
 * carried it, which is what folding the period's reports directly gives; a gauge keeps `foldState`'s mean over windows;
 * a cumulative series keeps its newest sample, as `PeriodAggregate` does.
 */
export function addWindow(target: SeriesState, source: SeriesState): SeriesState {
	if (target.rows === 0) return Object.assign(target, cloneState(source));
	if (source.cumulative && target.cumulative) {
		if (sampledAt(source) < sampledAt(target)) {
			target.rows += source.rows;
			return target;
		}
		return foldState(target, source);
	}
	if (!(source.flags & target.flags & SUMMED)) {
		const flags = source.flags & target.flags;
		foldState(target, source);
		target.flags = flags;
		return target;
	}
	return addSummed(target, source, false);
}

/**
 * Adds `source` into `target`, both summed: amounts add, and so do the other per-row measures when `perRowAdds` (the
 * `(other)` series of one window, which carries the amounts of the series in it), else those fold by their weights.
 */
function addSummed(target: SeriesState, source: SeriesState, perRowAdds: boolean): SeriesState {
	if ((source.flags | target.flags) & UNBINNED) {
		withoutPercentileSource(target);
		source = withoutPercentileSource(cloneState(source));
		target.flags |= UNBINNED;
	} else source = mergePercentiles(target, source);
	for (const [name, measure] of source.numbers) {
		const existing = target.numbers.get(name);
		if (!existing) {
			target.numbers.set(name, { ...measure });
			target.others.delete(name);
		} else if (measure.kind === MAX) {
			if (measure.value > existing.value) existing.value = measure.value;
		} else if (measure.kind === NEWEST || measure.kind === RATIO) existing.value = measure.value;
		else if (AMOUNTS.has(name)) existing.value += measure.value;
		else if (perRowAdds && measure.kind === PER_ROW && name !== 'period') {
			existing.value += measure.value;
			existing.weight += measure.weight;
		} else foldMean(existing, measure);
	}
	for (const [name, value] of source.others) if (!target.numbers.has(name)) target.others.set(name, value);
	target.rows += source.rows;
	target.totalCount += source.totalCount;
	target.totalSum += source.totalSum;
	target.flags &= source.flags | UNBINNED;
	return target;
}

function asGauge(state: SeriesState): SeriesState {
	for (const measure of state.numbers.values()) if (measure.kind === PER_ROW) measure.weight = state.rows;
	state.flags &= ~SUMMED;
	return state;
}

function withoutPercentileSource(state: SeriesState): SeriesState {
	state.histogram = undefined;
	for (const name of PERCENTILE_NAMES) state.numbers.delete(name);
	return state;
}

/**
 * The state of the aggregation-period row that windows folded by `addWindow` add up to: what `stateFromRow` builds from
 * that row. One row; per-row weights 1 and per-observation weights its count; `ratio` from the totals; a report row's
 * `period` the period's length, as a period row's is whatever part of it the series reported in.
 */
export function periodRowState(state: SeriesState, period: number): SeriesState {
	const periodMeasure = state.numbers.get('period');
	if (periodMeasure && state.flags & REPORT_ROW) periodMeasure.value = period;
	if (state.rows > 1) {
		state.numbers.delete('ratio');
		if (state.totalCount > 0 && Number.isFinite(state.totalSum))
			state.numbers.set('ratio', { kind: RATIO, value: state.totalSum / state.totalCount, weight: 1 });
	}
	state.rows = 1;
	return storedRowState(state);
}

/** A finest window's state as one stored row (mutated): each mean weighs as a row's, by `count` or by the row. */
export function storedRowState(state: SeriesState): SeriesState {
	const countMeasure = state.numbers.get('count');
	const count = countMeasure && countMeasure.value > 0 ? countMeasure.value : 0;
	for (const measure of state.numbers.values()) measure.weight = measure.kind === PER_OBSERVATION ? count : 1;
	state.flags = 0;
	return state;
}

/**
 * Adds `source`, another series of the same entry, into `target` (mutated): the `(other)` series of a capped metric.
 * Per-row measures are summed and taken per period over the entry's `periods`, so `(other)` reads as one series
 * carrying the others' amounts; the rest fold as `foldState` folds them. A cumulative series holds counters since its
 * start, not an amount per period, so its counters are never divided.
 */
export function mergeSeries(target: SeriesState, source: SeriesState, periods?: number): SeriesState {
	const rows = periods ?? Math.max(target.rows, source.rows);
	if (target.rows === 0 && (periods === undefined || source.cumulative || source.flags & SUMMED))
		return Object.assign(target, cloneState(source), { rows });
	// a finest window's summed series: amounts by value, each mean's samples as its weight, so `addWindow` folds the
	// overflow series across windows as it folds any other
	if (source.flags & target.flags & SUMMED) addSummed(target, source, true);
	else {
		// a gauge among them: the overflow series is a gauge, whose per-row measures weigh by rows
		if (target.flags & SUMMED) asGauge(target);
		if (source.flags & SUMMED) source = asGauge(cloneState(source));
		if (target.cumulative && source.cumulative) mergeCumulative(target, source);
		else mergeSummed(target, source, periods);
		target.flags &= source.flags;
	}
	target.rows = rows;
	target.numbers.delete('ratio');
	if (rows === 1 && target.totalCount > 0)
		target.numbers.set('ratio', { kind: RATIO, value: target.totalSum / target.totalCount, weight: 1 });
	return target;
}

function mergeSummed(target: SeriesState, source: SeriesState, periods?: number): void {
	const sums = new Map<string, { total: number; weight: number }>();
	for (const state of [target, source]) {
		for (const [name, measure] of state.numbers) {
			// a row's period is a length, not an amount
			if (measure.kind !== PER_ROW || name === 'period') continue;
			const sum = sums.get(name) ?? { total: 0, weight: periods ?? 0 };
			sum.total += measure.value * measure.weight;
			if (periods === undefined) sum.weight = Math.max(sum.weight, measure.weight);
			sums.set(name, sum);
		}
	}
	foldState(target, source);
	for (const [name, { total, weight }] of sums) {
		const measure = target.numbers.get(name);
		if (measure?.kind === PER_ROW && weight > 0) Object.assign(measure, { value: total / weight, weight });
	}
}

const DECIMAL_COUNTER = /^-?\d+$/;
// full-text telemetry values that do not add up across series: times, ages, histogram bounds, a worker's dropped rows
const TAKES_MAX = /^(sampledAt|droppedRows)$|Age(Milli|Nano)seconds$|_upperBounds/;

function isDecimal(value: unknown): value is string {
	return typeof value === 'string' && DECIMAL_COUNTER.test(value);
}

/**
 * Two cumulative series of one entry: `(other)` carries the sum of their counters, exact ones (decimal strings)
 * included. A period, a mean or a percentile is not a counter and folds as in `foldState`. A null on one side leaves the
 * other's value.
 */
function mergeCumulative(target: SeriesState, source: SeriesState): void {
	source = mergePercentiles(target, source);
	for (const [name, measure] of source.numbers) {
		const existing = target.numbers.get(name);
		if (!existing) {
			target.numbers.set(name, { ...measure });
			target.others.delete(name);
		} else if (measure.kind === MAX || TAKES_MAX.test(name)) existing.value = Math.max(existing.value, measure.value);
		else if (measure.kind === NEWEST || measure.kind === RATIO) existing.value = measure.value;
		else if (measure.kind === PER_OBSERVATION || name === 'period') foldMean(existing, measure);
		else existing.value += measure.value;
	}
	for (const [name, value] of source.others) {
		const existing = target.others.get(name);
		if (target.numbers.has(name) || (value === null && existing !== undefined)) continue;
		if (isDecimal(value) && isDecimal(existing)) {
			const [a, b] = [BigInt(existing), BigInt(value)];
			target.others.set(name, String(TAKES_MAX.test(name) ? (a > b ? a : b) : a + b));
		} else target.others.set(name, value);
	}
	target.totalCount += source.totalCount;
	target.totalSum += source.totalSum;
}

function withoutPercentiles(numbers: Map<string, Measure>): Map<string, Measure> {
	const copy = new Map(numbers);
	for (const name of PERCENTILE_NAMES) copy.delete(name);
	return copy;
}

/**
 * A state as a flat row, the shape hdb_analytics rows have. A one-row state is the row it was made from; a fold is the mean row of
 * what it folded, with `ratio` recomputed and percentiles from the merged histogram. A `bucket` row computes its ratio
 * even from one row, as `finishBucket` does.
 */
export function stateToRow(
	state: SeriesState,
	row: Record<string, any>,
	percentiles = true,
	bucket = false
): Record<string, any> {
	for (const [name, measure] of state.numbers) {
		if (measure.kind !== RATIO) row[name] = measure.value;
	}
	for (const [name, value] of state.others) row[name] = value;
	const ratio = state.numbers.get('ratio');
	const computed =
		state.totalCount > 0 && Number.isFinite(state.totalSum) ? state.totalSum / state.totalCount : undefined;
	// one row keeps whether it was stored with a ratio; a fold recomputes it, as bucketResults does
	if (state.rows === 1 && (!bucket || computed === undefined)) {
		if (ratio) row.ratio = ratio.value;
	} else if (computed !== undefined) row.ratio = computed;
	if (percentiles && state.histogram && !hasPercentileColumns(state)) {
		const values = state.histogram.quantiles(PERCENTILE_FRACTIONS);
		for (let i = 0; i < PERCENTILES.length; i++) if (Number.isFinite(values[i])) row[PERCENTILES[i][0]] = values[i];
	}
	return row;
}

const BLOCK_VERSION = 1;
// a numeric column's encoding, chosen per column from its values, and whether a weight column follows
const F64 = 0;
const F32 = 1;
const UINT = 2;
const CONSTANT = 3;
const FORMAT = 3;
const HAS_WEIGHTS = 4;
// a series' `totalCount` when it differs from Σcount
// a NUL keeps it apart from any measure a row can carry
const TOTAL_COUNT_COLUMN = '\u0000totalCount';
// a series' `totalSum` when it differs from the sum its `total` column holds
const TOTAL_SUM_COLUMN = '\u0000totalSum';
const othersPackr = new Packr({ useRecords: false, moreTypes: false });

class Writer {
	buffer = Buffer.allocUnsafe(1024);
	position = 0;
	ensure(size: number) {
		if (this.position + size <= this.buffer.length) return;
		const grown = Buffer.allocUnsafe(Math.max(this.buffer.length * 2, this.position + size));
		this.buffer.copy(grown, 0, 0, this.position);
		this.buffer = grown;
	}
	u8(value: number) {
		this.ensure(1);
		this.buffer[this.position++] = value;
	}
	// arithmetic, so a count above 2^31 survives
	varuint(value: number) {
		this.ensure(8);
		while (value >= 0x80) {
			this.buffer[this.position++] = (value % 0x80) | 0x80;
			value = Math.floor(value / 0x80);
		}
		this.buffer[this.position++] = value;
	}
	varint(value: number) {
		this.varuint(value < 0 ? -2 * value - 1 : 2 * value);
	}
	f64(value: number) {
		this.ensure(8);
		this.buffer.writeDoubleLE(value, this.position);
		this.position += 8;
	}
	f32(value: number) {
		this.ensure(4);
		this.buffer.writeFloatLE(value, this.position);
		this.position += 4;
	}
	numbers(values: number[]) {
		const format = numberFormat(values);
		if (format === CONSTANT) this.f64(values[0]);
		else
			for (const value of values) {
				if (format === UINT) this.varuint(Number.isNaN(value) ? 0 : value + 1);
				else if (format === F32) this.f32(value);
				else this.f64(value);
			}
		return format;
	}
	bytes(bytes: Uint8Array) {
		this.varuint(bytes.length);
		this.ensure(bytes.length);
		this.buffer.set(bytes, this.position);
		this.position += bytes.length;
	}
	string(value: string) {
		this.bytes(Buffer.from(value, 'utf8'));
	}
	result(): Buffer {
		return Buffer.from(this.buffer.subarray(0, this.position));
	}
}

const decodedNames = new Map<string, string>();

class Reader {
	position = 0;
	buffer: Uint8Array;
	view: DataView;
	constructor(buffer: Uint8Array) {
		this.buffer = buffer;
		this.view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
	}
	need(size: number) {
		if (size < 0 || this.position + size > this.buffer.length)
			throw new RangeError('Analytics history block is truncated');
	}
	u8(): number {
		this.need(1);
		return this.buffer[this.position++];
	}
	varuint(): number {
		let value = 0;
		let scale = 1;
		for (let i = 0; i < 8; i++) {
			const byte = this.u8();
			value += (byte & 0x7f) * scale;
			if (byte < 0x80) return value;
			scale *= 0x80;
		}
		throw new RangeError('Analytics history block has an oversized integer');
	}
	varint(): number {
		const value = this.varuint();
		return value % 2 ? -(value + 1) / 2 : value / 2;
	}
	f64(): number {
		this.need(8);
		const value = this.view.getFloat64(this.position, true);
		this.position += 8;
		return value;
	}
	f32(): number {
		this.need(4);
		const value = this.view.getFloat32(this.position, true);
		this.position += 4;
		return value;
	}
	numbers(format: number, count: number): Float64Array {
		const values = new Float64Array(count);
		if (format === CONSTANT) values.fill(this.f64());
		else
			for (let i = 0; i < count; i++) {
				if (format === UINT) {
					const value = this.varuint();
					values[i] = value === 0 ? NaN : value - 1;
				} else values[i] = format === F32 ? this.f32() : this.f64();
			}
		return values;
	}
	bytes(): Uint8Array {
		const length = this.varuint();
		this.need(length);
		const bytes = this.buffer.subarray(this.position, this.position + length);
		this.position += length;
		return bytes;
	}
	string(): string {
		const bytes = this.bytes();
		// measure names repeat in every block, so short ones are decoded once
		if (bytes.length > 48) return Buffer.from(bytes).toString('utf8');
		let key = '';
		for (let i = 0; i < bytes.length; i++) key += String.fromCharCode(bytes[i]);
		let name = decodedNames.get(key);
		if (name === undefined) {
			name = Buffer.from(bytes).toString('utf8');
			if (decodedNames.size < 4096) decodedNames.set(key, name);
		}
		return name;
	}
	count(perItem: number): number {
		const count = this.varuint();
		// every item takes at least `perItem` bytes, so a count past what is left is corrupt, not a huge allocation
		this.need(count * perItem);
		return count;
	}
}

// what `totalCount` is when every row that carries `count` also carries `total`
function defaultTotalCount(state: SeriesState): number {
	const total = state.numbers.get('total');
	return total && !Number.isNaN(storedValue(total)) ? observations(state) : 0;
}

// what `totalSum` is when every row that carries `total` has a positive `count`: the sum the `total` column holds
function defaultTotalSum(state: SeriesState): number {
	const total = state.numbers.get('total');
	return total ? storedValue(total) : 0;
}

function differs(value: number, from: number): boolean {
	if (Object.is(value, from)) return false;
	if (!Number.isFinite(value) || !Number.isFinite(from)) return true;
	return Math.abs(value - from) > Math.abs(value) * 1e-12;
}

/** The smallest encoding that keeps every value exactly: one constant, small integers, float32, or float64. */
function numberFormat(values: number[]): number {
	let constant = values.length > 0;
	let integer = true;
	let float32 = true;
	for (const value of values) {
		if (Number.isNaN(value)) {
			constant = false;
			continue;
		}
		if (value !== values[0]) constant = false;
		if (!(Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER)) integer = false;
		if (Math.fround(value) !== value) float32 = false;
	}
	return constant ? CONSTANT : integer ? UINT : float32 ? F32 : F64;
}

// A per-row measure is stored as its sum over the rows that carry it, which keeps counts and totals whole numbers at
// every tier (a mean times its weight differs from the sum only by rounding).
function storedValue(measure: Measure | undefined): number {
	if (!measure) return NaN;
	if (measure.kind !== PER_ROW) return measure.value;
	const sum = measure.value * measure.weight;
	const rounded = Math.round(sum);
	return Math.abs(sum - rounded) <= Math.abs(sum) * 1e-12 ? rounded : sum;
}

function defaultWeight(state: SeriesState, kind: number): number {
	return kind === PER_OBSERVATION ? observations(state) : kind === PER_ROW ? state.rows : 1;
}

export interface Block {
	ids: number[];
	states: SeriesState[];
}

export function encodeBlock(block: Block): Buffer {
	const { ids, states } = block;
	const writer = new Writer();
	writer.u8(BLOCK_VERSION);
	writer.varuint(ids.length);
	for (const id of ids) writer.varuint(id);
	for (const state of states) writer.varuint(state.rows);
	const numericNames = new Map<string, number>();
	const otherNames = new Set<string>();
	for (const state of states) {
		for (const [name, measure] of state.numbers) if (!numericNames.has(name)) numericNames.set(name, measure.kind);
		for (const name of state.others.keys()) otherNames.add(name);
	}
	const needsTotalCount = states.some((state) => state.totalCount !== defaultTotalCount(state));
	const needsTotalSum = states.some((state) => differs(state.totalSum, defaultTotalSum(state)));
	writer.varuint(numericNames.size + (needsTotalCount ? 1 : 0) + (needsTotalSum ? 1 : 0));
	for (const [name, kind] of numericNames) {
		writer.string(name);
		writer.u8(kind);
		const weighted = states.some((state) => {
			const measure = state.numbers.get(name);
			return measure !== undefined && measure.weight !== defaultWeight(state, kind);
		});
		const values = states.map((state) => storedValue(state.numbers.get(name)));
		const flagsAt = writer.position;
		writer.u8(0);
		const format = writer.numbers(values);
		writer.buffer[flagsAt] = format | (weighted ? HAS_WEIGHTS : 0);
		if (weighted) {
			const weightsAt = writer.position;
			writer.u8(0);
			// numbers() may replace the buffer, so it runs before the buffer is read
			const weightsFormat = writer.numbers(states.map((state) => state.numbers.get(name)?.weight ?? 0));
			writer.buffer[weightsAt] = weightsFormat;
		}
	}
	if (needsTotalCount) {
		writer.string(TOTAL_COUNT_COLUMN);
		writer.u8(NEWEST);
		const flagsAt = writer.position;
		writer.u8(0);
		const totalCountFormat = writer.numbers(states.map((state) => state.totalCount));
		writer.buffer[flagsAt] = totalCountFormat;
	}
	if (needsTotalSum) {
		writer.string(TOTAL_SUM_COLUMN);
		writer.u8(NEWEST);
		const flagsAt = writer.position;
		writer.u8(0);
		const totalSumFormat = writer.numbers(states.map((state) => state.totalSum));
		writer.buffer[flagsAt] = totalSumFormat;
	}
	writer.varuint(otherNames.size);
	for (const name of otherNames) {
		writer.string(name);
		writer.bytes(othersPackr.pack(states.map((state) => state.others.get(name))));
	}
	const withHistograms = [];
	states.forEach((state, index) => state.histogram && withHistograms.push(index));
	writer.varuint(withHistograms.length);
	for (const index of withHistograms) {
		const histogram = states[index].histogram;
		writer.varuint(index);
		writer.varuint(histogram.zero);
		writeBuckets(writer, histogram.positive);
		writeBuckets(writer, histogram.negative);
	}
	// optional, last, so a block written without it decodes unchanged
	const flagged = [];
	states.forEach((state, index) => state.flags && flagged.push(index));
	if (flagged.length) {
		writer.varuint(flagged.length);
		for (const index of flagged) {
			writer.varuint(index);
			writer.u8(states[index].flags);
		}
	}
	return writer.result();
}

function writeBuckets(writer: Writer, { indexes, counts }: Buckets) {
	writer.varuint(indexes.length);
	for (let b = 0; b < indexes.length; b++) {
		if (b === 0) writer.varint(indexes[0]);
		else writer.varuint(indexes[b] - indexes[b - 1] - 1);
		writer.varuint(counts[b]);
	}
}

function readBuckets(reader: Reader, into: Buckets) {
	const buckets = reader.count(2);
	let bucket: number;
	for (let b = 0; b < buckets; b++) {
		bucket = b === 0 ? reader.varint() : bucket + reader.varuint() + 1;
		into.append(bucket, reader.varuint());
	}
}

interface Column {
	name: string;
	kind: number;
	values: Float64Array;
	weights?: Float64Array;
}

/**
 * A decoded block, columnar and copied out of the entry's bytes. A read builds rows straight from the columns; a fold
 * takes `states`, built on first use.
 */
export class DecodedBlock {
	ids: number[];
	rows: Float64Array;
	columns: Column[] = [];
	others: { name: string; values: unknown[] }[] = [];
	totalCounts?: Float64Array;
	totalSums?: Float64Array;
	histograms?: Map<number, Histogram>;
	// a finest window's series flags (REPORT_ROW, SUMMED, UNBINNED), read with the histograms
	flags?: Map<number, number>;
	#states?: SeriesState[];
	#count?: Column;
	#total?: Column;
	#ratio?: Column;
	#percentileColumns = false;

	constructor(ids: number[], rows: Float64Array) {
		this.ids = ids;
		this.rows = rows;
	}

	addColumn(column: Column) {
		if (column.name === TOTAL_COUNT_COLUMN) {
			this.totalCounts = column.values;
			return;
		}
		if (column.name === TOTAL_SUM_COLUMN) {
			this.totalSums = column.values;
			return;
		}
		this.columns.push(column);
		if (column.name === 'count') this.#count = column;
		else if (column.name === 'total') this.#total = column;
		else if (column.name === 'ratio') this.#ratio = column;
		else if (PERCENTILE_NAMES.has(column.name)) this.#percentileColumns = true;
	}

	#weight(column: Column, index: number): number {
		if (column.weights) return column.weights[index];
		return column.kind === PER_OBSERVATION ? this.#observations(index) : column.kind === PER_ROW ? this.rows[index] : 1;
	}

	#observations(index: number): number {
		const count = this.#count;
		if (!count) return 0;
		const value = count.values[index];
		return Number.isNaN(value) ? 0 : value * this.#weight(count, index);
	}

	#totalCount(index: number): number {
		if (this.totalCounts) return this.totalCounts[index];
		return this.#total && !Number.isNaN(this.#total.values[index]) ? this.#observations(index) : 0;
	}

	#totalSum(index: number): number {
		if (this.totalSums) return this.totalSums[index];
		const total = this.#total?.values[index];
		return total === undefined || Number.isNaN(total) ? 0 : total * this.#weight(this.#total, index);
	}

	/** The series at `index` as a row written into `row`: the row `stateToRow` gives, without building a state. */
	row(index: number, row: Record<string, any>, percentiles = true): Record<string, any> {
		for (const column of this.columns) {
			const value = column.values[index];
			if (!Number.isNaN(value) && column.kind !== RATIO) row[column.name] = value;
		}
		for (const { name, values } of this.others) {
			if (values[index] !== undefined) row[name] = values[index];
		}
		if (this.rows[index] === 1) {
			const ratio = this.#ratio?.values[index];
			if (ratio !== undefined && !Number.isNaN(ratio)) row.ratio = ratio;
		} else {
			const totalCount = this.#totalCount(index);
			if (totalCount > 0) row.ratio = this.#totalSum(index) / totalCount;
		}
		const histogram = this.histograms?.get(index);
		if (percentiles && histogram && !this.#hasPercentiles(index)) {
			const values = histogram.quantiles(PERCENTILE_FRACTIONS);
			for (let i = 0; i < PERCENTILES.length; i++) if (Number.isFinite(values[i])) row[PERCENTILES[i][0]] = values[i];
		}
		return row;
	}

	#hasPercentiles(index: number): boolean {
		if (!this.#percentileColumns) return false;
		for (const column of this.columns) {
			if (PERCENTILE_NAMES.has(column.name) && !Number.isNaN(column.values[index])) return true;
		}
		return false;
	}

	/** One series as a state, without building the others: a filtered read folds only some. */
	state(index: number): SeriesState {
		return this.#states?.[index] ?? this.#buildState(index);
	}

	get states(): SeriesState[] {
		if (this.#states) return this.#states;
		const states: SeriesState[] = new Array(this.ids.length);
		for (let index = 0; index < this.ids.length; index++) states[index] = this.#buildState(index);
		return (this.#states = states);
	}

	#buildState(index: number): SeriesState {
		const state = newState();
		state.rows = this.rows[index];
		for (const column of this.columns) {
			const value = column.values[index];
			if (!Number.isNaN(value))
				state.numbers.set(column.name, { kind: column.kind, value, weight: this.#weight(column, index) });
		}
		for (const { name, values } of this.others) if (values[index] !== undefined) state.others.set(name, values[index]);
		state.totalCount = this.#totalCount(index);
		state.totalSum = this.#totalSum(index);
		state.cumulative = state.others.get('cumulative') === true;
		state.histogram = this.histograms?.get(index);
		state.flags = this.flags?.get(index) ?? 0;
		return state;
	}
}

/** Decodes a block; without `histograms` the histogram section is not read (stored percentile columns stand in). */
// The store writes at most this many series in a block; a larger count is damage, whose columns could decode to far
// more memory than the block's bytes
export const MAX_BLOCK_SERIES = 1000;

export function decodeBlock(bytes: Uint8Array, histograms = true): DecodedBlock {
	const reader = new Reader(bytes);
	const version = reader.u8();
	if (version !== BLOCK_VERSION) throw new RangeError(`Unsupported analytics history block version ${version}`);
	const seriesCount = reader.count(2);
	if (seriesCount > MAX_BLOCK_SERIES) throw new RangeError('Analytics history block has too many series');
	const ids: number[] = new Array(seriesCount);
	for (let i = 0; i < seriesCount; i++) ids[i] = reader.varuint();
	const rows = new Float64Array(seriesCount);
	for (let i = 0; i < seriesCount; i++) rows[i] = reader.varuint();
	const block = new DecodedBlock(ids, rows);
	const numericCount = reader.count(4);
	for (let column = 0; column < numericCount; column++) {
		const name = reader.string();
		const kind = reader.u8();
		const columnFlags = reader.u8();
		const values = reader.numbers(columnFlags & FORMAT, seriesCount);
		const weights = columnFlags & HAS_WEIGHTS ? reader.numbers(reader.u8() & FORMAT, seriesCount) : undefined;
		if (kind === PER_ROW) {
			// stored as sums; a state holds the mean
			for (let i = 0; i < seriesCount; i++) values[i] /= weights ? weights[i] : rows[i];
		}
		block.addColumn({ name, kind, values, weights });
	}
	const otherCount = reader.count(2);
	for (let column = 0; column < otherCount; column++) {
		const name = reader.string();
		const values = othersPackr.unpack(reader.bytes());
		if (!Array.isArray(values) || values.length !== seriesCount)
			throw new RangeError('Analytics history block has a malformed column');
		block.others.push({ name, values });
	}
	if (!histograms) return block;
	const histogramCount = reader.count(3);
	block.histograms = new Map();
	for (let h = 0; h < histogramCount; h++) {
		const index = reader.varuint();
		if (index >= seriesCount) throw new RangeError('Analytics history block has a histogram for no series');
		const histogram = new Histogram();
		histogram.zero = reader.varuint();
		readBuckets(reader, histogram.positive);
		readBuckets(reader, histogram.negative);
		block.histograms.set(index, histogram);
	}
	if (reader.position < bytes.length) {
		const flaggedCount = reader.count(2);
		block.flags = new Map();
		for (let f = 0; f < flaggedCount; f++) {
			const index = reader.varuint();
			if (index >= seriesCount) throw new RangeError('Analytics history block has flags for no series');
			block.flags.set(index, reader.u8());
		}
	}
	return block;
}
