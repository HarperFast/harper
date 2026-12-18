import { Packr } from 'msgpackr';
import { Histogram, PERCENTILES, PERCENTILE_NAMES } from './historyHistogram.ts';
import { MAX, NEWEST, PER_OBSERVATION, PER_ROW, SERIES_ATTRIBUTES, measureKind } from './metadata.ts';

// The fold kinds of read.ts plus two the store keeps for itself: a row's own `ratio` (kept only while a state is one
// row, since a fold recomputes it) and nothing else.
export const RATIO = 4;
const SERIES_ATTRIBUTE_SET = new Set(SERIES_ATTRIBUTES);
const NOT_A_MEASURE = new Set(['id', 'node', 'bucketRows', 'distribution']);

export interface Measure {
	kind: number;
	value: number;
	weight: number;
}

/** One series in one entry, or an accumulator of several: each per-row and per-observation measure is the weighted mean
 * of the rows that carry it, as `bucketResults` folds stored rows. */
export interface SeriesState {
	rows: number;
	numbers: Map<string, Measure>;
	others: Map<string, unknown>;
	histogram?: Histogram;
	cumulative: boolean;
	// Σcount over the rows that carry `total`, the denominator of `ratio`
	totalCount: number;
}

export function newState(): SeriesState {
	return { rows: 0, numbers: new Map(), others: new Map(), cumulative: false, totalCount: 0 };
}

export function isLabel(attribute: string): boolean {
	return SERIES_ATTRIBUTE_SET.has(attribute);
}

/** A stored row (a cycle's `hdb_analytics` row, or one read back from the table) as one-row state. */
export function stateFromRow(row: Record<string, any>, distribution?: ArrayLike<any>): SeriesState {
	const state = newState();
	state.rows = 1;
	const count = typeof row.count === 'number' && row.count > 0 ? row.count : 0;
	for (const attribute in row) {
		if (SERIES_ATTRIBUTE_SET.has(attribute) || NOT_A_MEASURE.has(attribute)) continue;
		const value = row[attribute];
		if (value === undefined) continue;
		if (typeof value === 'number') {
			const kind = attribute === 'ratio' ? RATIO : measureKind(attribute);
			state.numbers.set(attribute, { kind, value, weight: kind === PER_OBSERVATION ? count : 1 });
		} else state.others.set(attribute, value);
	}
	state.cumulative = row.cumulative === true;
	if (count > 0 && Number.isFinite(row.total)) state.totalCount = count;
	if (distribution?.length) {
		const histogram = new Histogram();
		for (let i = 0; i < distribution.length; i++) {
			const point = distribution[i];
			if (typeof point === 'number') histogram.record(point, 1);
			else if (point) histogram.record(point.value, point.count);
		}
		if (histogram.total > 0) state.histogram = histogram;
	}
	return state;
}

function cloneState(state: SeriesState): SeriesState {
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

// a series that also has stored percentiles keeps those while it is one row
function percentileSource(state: SeriesState): 'histogram' | 'columns' | 'none' {
	if (state.histogram) return 'histogram';
	return hasPercentileColumns(state) ? 'columns' : 'none';
}

/** Turns a histogram into the per-observation percentile columns a stored table row has, for a fold with such a row. */
function percentilesToColumns(state: SeriesState): void {
	if (!state.histogram) return;
	if (!hasPercentileColumns(state)) {
		const weight = observations(state);
		const values = state.histogram.quantiles(PERCENTILES.map(([, fraction]) => fraction));
		PERCENTILES.forEach(([name], i) => {
			if (Number.isFinite(values[i])) state.numbers.set(name, { kind: PER_OBSERVATION, value: values[i], weight });
		});
	}
	state.histogram = undefined;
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
	const targetPercentiles = target.rows > 0 ? percentileSource(target) : 'none';
	const sourcePercentiles = percentileSource(source);
	let histogram: Histogram | undefined = target.histogram;
	if (targetPercentiles === 'histogram' && sourcePercentiles === 'histogram') {
		histogram.merge(source.histogram);
		for (const name of PERCENTILE_NAMES) target.numbers.delete(name);
		source = { ...source, numbers: withoutPercentiles(source.numbers) };
	} else if (targetPercentiles === 'none' && sourcePercentiles === 'histogram') {
		histogram = new Histogram();
		histogram.merge(source.histogram);
	} else if (targetPercentiles !== 'none' && sourcePercentiles !== 'none' && targetPercentiles !== sourcePercentiles) {
		percentilesToColumns(target);
		if (source.histogram) {
			source = cloneState(source);
			percentilesToColumns(source);
		}
		histogram = undefined;
	}
	for (const [name, measure] of source.numbers) {
		const existing = target.numbers.get(name);
		if (!existing) {
			target.numbers.set(name, { ...measure });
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
			default: {
				const weight = existing.weight + measure.weight;
				if (measure.weight > 0)
					existing.value =
						existing.weight > 0
							? (existing.value * existing.weight + measure.value * measure.weight) / weight
							: measure.value;
				else if (existing.weight === 0) existing.value = measure.value;
				existing.weight = weight;
			}
		}
	}
	for (const [name, value] of source.others) target.others.set(name, value);
	target.rows += source.rows;
	target.totalCount += source.totalCount;
	target.histogram = histogram;
	if (target.rows > 1) target.numbers.delete('ratio');
	return target;
}

function withoutPercentiles(numbers: Map<string, Measure>): Map<string, Measure> {
	const copy = new Map(numbers);
	for (const name of PERCENTILE_NAMES) copy.delete(name);
	return copy;
}

/**
 * A state as a flat row of today's shape. A one-row state is the row it was made from; a fold is the mean row of
 * what it folded, with `ratio` recomputed and percentiles from the merged histogram.
 */
export function stateToRow(state: SeriesState, row: Record<string, any>, percentiles = true): Record<string, any> {
	for (const [name, measure] of state.numbers) {
		if (measure.kind !== RATIO) row[name] = measure.value;
	}
	for (const [name, value] of state.others) row[name] = value;
	const ratio = state.numbers.get('ratio');
	if (ratio && state.rows === 1) row.ratio = ratio.value;
	else {
		const total = state.numbers.get('total');
		if (total && state.totalCount > 0 && Number.isFinite(total.value))
			row.ratio = (total.value * total.weight) / state.totalCount;
	}
	if (percentiles && state.histogram && !hasPercentileColumns(state)) {
		const values = state.histogram.quantiles(PERCENTILES.map(([, fraction]) => fraction));
		PERCENTILES.forEach(([name], i) => {
			if (Number.isFinite(values[i])) row[name] = values[i];
		});
	}
	return row;
}

// ---- the binary block: one metric's series in one entry ----

const BLOCK_VERSION = 1;
const INCOMPLETE = 1;
const HAS_WEIGHTS = 1;
// a series' `totalCount` when it differs from Σcount
const TOTAL_COUNT_COLUMN = '#tc';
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

class Reader {
	position = 0;
	buffer: Uint8Array;
	constructor(buffer: Uint8Array) {
		this.buffer = buffer;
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
		const value = Buffer.from(this.buffer.buffer, this.buffer.byteOffset, this.buffer.byteLength).readDoubleLE(
			this.position
		);
		this.position += 8;
		return value;
	}
	bytes(): Uint8Array {
		const length = this.varuint();
		this.need(length);
		const bytes = this.buffer.subarray(this.position, this.position + length);
		this.position += length;
		return bytes;
	}
	string(): string {
		return Buffer.from(this.bytes()).toString('utf8');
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
	return state.numbers.has('total') ? observations(state) : 0;
}

function defaultWeight(state: SeriesState, kind: number): number {
	return kind === PER_OBSERVATION ? observations(state) : kind === PER_ROW ? state.rows : 1;
}

export interface Block {
	incomplete: boolean;
	ids: number[];
	states: SeriesState[];
}

export function encodeBlock(block: Block): Buffer {
	const { ids, states } = block;
	const writer = new Writer();
	writer.u8(BLOCK_VERSION);
	writer.u8(block.incomplete ? INCOMPLETE : 0);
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
	writer.varuint(numericNames.size + (needsTotalCount ? 1 : 0));
	for (const [name, kind] of numericNames) {
		writer.string(name);
		writer.u8(kind);
		const weighted = states.some((state) => {
			const measure = state.numbers.get(name);
			return measure !== undefined && measure.weight !== defaultWeight(state, kind);
		});
		writer.u8(weighted ? HAS_WEIGHTS : 0);
		for (const state of states) writer.f64(state.numbers.get(name)?.value ?? NaN);
		if (weighted) for (const state of states) writer.f64(state.numbers.get(name)?.weight ?? 0);
	}
	if (needsTotalCount) {
		writer.string(TOTAL_COUNT_COLUMN);
		writer.u8(NEWEST);
		writer.u8(0);
		for (const state of states) writer.f64(state.totalCount);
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
		const indexes = histogram.sortedIndexes();
		writer.varuint(indexes.length);
		let previous: number;
		for (const bucket of indexes) {
			if (previous === undefined) writer.varint(bucket);
			else writer.varuint(bucket - previous - 1);
			writer.varuint(histogram.counts.get(bucket));
			previous = bucket;
		}
	}
	return writer.result();
}

export function decodeBlock(bytes: Uint8Array): Block {
	const reader = new Reader(bytes);
	const version = reader.u8();
	if (version !== BLOCK_VERSION) throw new RangeError(`Unsupported analytics history block version ${version}`);
	const flags = reader.u8();
	const seriesCount = reader.count(2);
	const ids: number[] = new Array(seriesCount);
	const states: SeriesState[] = new Array(seriesCount);
	for (let i = 0; i < seriesCount; i++) ids[i] = reader.varuint();
	for (let i = 0; i < seriesCount; i++) {
		states[i] = newState();
		states[i].rows = reader.varuint();
	}
	const numericCount = reader.count(3 + seriesCount * 8);
	const weightsByColumn: { name: string; kind: number; weights?: number[] }[] = [];
	let totalCounts: number[] | undefined;
	for (let column = 0; column < numericCount; column++) {
		const name = reader.string();
		const kind = reader.u8();
		const columnFlags = reader.u8();
		const values = new Array(seriesCount);
		for (let i = 0; i < seriesCount; i++) values[i] = reader.f64();
		let weights: number[] | undefined;
		if (columnFlags & HAS_WEIGHTS) {
			weights = new Array(seriesCount);
			for (let i = 0; i < seriesCount; i++) weights[i] = reader.f64();
		}
		if (name === TOTAL_COUNT_COLUMN) {
			totalCounts = values;
			continue;
		}
		for (let i = 0; i < seriesCount; i++) {
			if (!Number.isNaN(values[i])) states[i].numbers.set(name, { kind, value: values[i], weight: NaN });
		}
		weightsByColumn.push({ name, kind, weights });
	}
	// default weights depend on `count`, so they are filled once every column is read
	for (let i = 0; i < seriesCount; i++) {
		const state = states[i];
		for (const { name, kind, weights } of weightsByColumn) {
			const measure = state.numbers.get(name);
			if (measure) measure.weight = weights ? weights[i] : defaultWeight(state, kind);
		}
		state.totalCount = totalCounts ? totalCounts[i] : defaultTotalCount(state);
	}
	const otherCount = reader.count(2);
	for (let column = 0; column < otherCount; column++) {
		const name = reader.string();
		const values = othersPackr.unpack(reader.bytes());
		if (!Array.isArray(values) || values.length !== seriesCount)
			throw new RangeError('Analytics history block has a malformed column');
		for (let i = 0; i < seriesCount; i++) {
			if (values[i] !== undefined) states[i].others.set(name, values[i]);
		}
	}
	const histogramCount = reader.count(3);
	for (let h = 0; h < histogramCount; h++) {
		const index = reader.varuint();
		if (index >= seriesCount) throw new RangeError('Analytics history block has a histogram for no series');
		const histogram = new Histogram();
		histogram.zero = reader.varuint();
		const buckets = reader.count(2);
		let bucket: number;
		for (let b = 0; b < buckets; b++) {
			bucket = b === 0 ? reader.varint() : bucket + reader.varuint() + 1;
			histogram.counts.set(bucket, reader.varuint());
		}
		states[index].histogram = histogram;
	}
	for (const state of states) state.cumulative = state.others.get('cumulative') === true;
	return { incomplete: (flags & INCOMPLETE) !== 0, ids, states };
}
