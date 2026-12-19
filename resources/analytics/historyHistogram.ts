/**
 * Exponential histogram at scale 4, the OpenTelemetry layout harper#2088 proposes: bucket `i` holds values in
 * (2^(i/16), 2^((i+1)/16)]. Merging sums counts, so histograms roll up and combine across threads and series exactly:
 * binning the union of two sets of values gives the sum of their bucket counts.
 */
const SCALE = 4;
const SCALE_FACTOR = 1 << SCALE;
const BASE = 2 ** (1 / SCALE_FACTOR);
const MIN_BUCKET_INDEX = -1024;
const MAX_BUCKET_INDEX = 1023;
const BUCKET_COUNT = MAX_BUCKET_INDEX - MIN_BUCKET_INDEX + 1;
// (base - 1) / (base + 1): the largest relative distance from a bucket's representative value to a value in it
export const RELATIVE_ERROR = (BASE - 1) / (BASE + 1);
// a bucket's representative value, 2LU/(L+U), as a multiple of its lower bound L
const MIDPOINT = (2 * BASE) / (1 + BASE);
// 2^(k/16). A bound is one of these times a whole power of two, so the bound of a whole octave is exact and a coarser
// scale's buckets are unions of these.
const FRACTIONS = Array.from({ length: SCALE_FACTOR }, (_, k) => 2 ** (k / SCALE_FACTOR));

function lowerBound(index: number): number {
	return FRACTIONS[index & (SCALE_FACTOR - 1)] * 2 ** (index >> SCALE);
}

export const PERCENTILES: ReadonlyArray<readonly [string, number]> = [
	['p1', 0.01],
	['p10', 0.1],
	['p25', 0.25],
	['median', 0.5],
	['p75', 0.75],
	['p90', 0.9],
	['p95', 0.95],
	['p99', 0.99],
	['p999', 0.999],
];
export const PERCENTILE_NAMES = new Set(PERCENTILES.map(([name]) => name));

/**
 * The bucket of a positive magnitude. Magnitudes outside (2^-64, 2^64] share the first and last buckets. Scale -1 groups
 * 32 adjacent scale-4 buckets; its base is 4, used directly so powers of four are exact.
 */
export function bucketIndex(value: number, scale: 4 | -1 = 4): number {
	let index: number;
	if (scale === 4) {
		index = Math.ceil(Math.log2(value) * SCALE_FACTOR) - 1;
		// log2 can land a bound one bucket off; the bounds decide
		if (lowerBound(index) >= value) index--;
		else if (lowerBound(index + 1) < value) index++;
	} else {
		index = Math.ceil(Math.log2(value) * 0.5) - 1;
		if (4 ** index >= value) index--;
		else if (4 ** (index + 1) < value) index++;
	}
	return index < MIN_BUCKET_INDEX ? MIN_BUCKET_INDEX : index > MAX_BUCKET_INDEX ? MAX_BUCKET_INDEX : index;
}

export const PERCENTILE_FRACTIONS = PERCENTILES.map(([, fraction]) => fraction);

// sums stop at the largest count the encoder keeps exact
function add(a: number, b: number): number {
	return Math.min(a + b, Number.MAX_SAFE_INTEGER);
}

/** One side of a histogram: ascending, unique bucket indexes of magnitudes, and their counts. */
export class Buckets {
	indexes: number[] = [];
	counts: number[] = [];

	/** Adds the next bucket of an ascending sequence, as a decoder reads them. */
	append(index: number, count: number): void {
		this.indexes.push(index);
		this.counts.push(count);
	}

	record(index: number, count: number): void {
		const { indexes } = this;
		let low = 0;
		let high = indexes.length;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (indexes[middle] < index) low = middle + 1;
			else high = middle;
		}
		if (indexes[low] === index) this.counts[low] = add(this.counts[low], count);
		else {
			indexes.splice(low, 0, index);
			this.counts.splice(low, 0, count);
		}
	}

	merge(other: Buckets): void {
		if (!other.indexes.length) return;
		if (!this.indexes.length) {
			this.indexes = other.indexes.slice();
			this.counts = other.counts.slice();
			return;
		}
		const indexes: number[] = [];
		const counts: number[] = [];
		const a = this.indexes;
		const b = other.indexes;
		let i = 0;
		let j = 0;
		while (i < a.length || j < b.length) {
			if (j >= b.length || (i < a.length && a[i] < b[j])) {
				indexes.push(a[i]);
				counts.push(this.counts[i++]);
			} else if (i >= a.length || b[j] < a[i]) {
				indexes.push(b[j]);
				counts.push(other.counts[j++]);
			} else {
				indexes.push(a[i]);
				counts.push(add(this.counts[i++], other.counts[j++]));
			}
		}
		this.indexes = indexes;
		this.counts = counts;
	}

	get total(): number {
		let total = 0;
		for (const count of this.counts) total += count;
		return total;
	}
}

/** Positive values by bucket, exact zeros, and negative values by the bucket of their magnitude, as OpenTelemetry has. */
export class Histogram {
	zero = 0;
	positive = new Buckets();
	negative = new Buckets();

	record(value: number, count = 1): void {
		// the encoder writes counts as integers of at most 53 bits
		if (!Number.isFinite(value) || !(count > 0) || !Number.isSafeInteger(count)) return;
		if (value === 0) this.zero = add(this.zero, count);
		else if (value > 0) this.positive.record(bucketIndex(value), count);
		else this.negative.record(bucketIndex(-value), count);
	}

	merge(other: Histogram): void {
		this.zero = add(this.zero, other.zero);
		this.positive.merge(other.positive);
		this.negative.merge(other.negative);
	}

	get total(): number {
		return this.zero + this.positive.total + this.negative.total;
	}

	/**
	 * Nearest-rank quantiles, each the bucket's 2LU/(L+U), which is within RELATIVE_ERROR of every value in it. With the
	 * exact extremes of the values, an answer never leaves their range, so equal values answer with that value.
	 */
	quantiles(fractions: ReadonlyArray<number> = PERCENTILE_FRACTIONS, min = -Infinity, max = Infinity): number[] {
		const total = this.total;
		const results: number[] = new Array(fractions.length).fill(NaN);
		if (!(total > 0)) return results;
		const rank = (fraction: number) => Math.max(1, Math.ceil(fraction * total));
		let next = 0;
		let target = rank(fractions[0]);
		let seen = 0;
		// sign 0 is the zero bucket; a bucket's value is worked out once, and only when it answers a rank
		const take = (count: number, sign: number, index: number) => {
			seen += count;
			let value: number | undefined;
			while (next < fractions.length && seen >= target) {
				value ??= Math.min(max, Math.max(min, sign && sign * MIDPOINT * lowerBound(index)));
				results[next++] = value;
				target = rank(fractions[next]);
			}
		};
		// ascending values: the largest negative magnitudes first
		const { negative, positive } = this;
		for (let i = negative.indexes.length - 1; i >= 0 && next < fractions.length; i--)
			take(negative.counts[i], -1, negative.indexes[i]);
		take(this.zero, 0, 0);
		for (let i = 0; i < positive.indexes.length && next < fractions.length; i++)
			take(positive.counts[i], 1, positive.indexes[i]);
		return results;
	}
}

/** `buckets` at a coarser scale: scale -1 is the powers-of-four layout, bucket `j` holding (4^j, 4^(j+1)]. */
export function coarsenBuckets(buckets: Buckets, scale: number): Buckets {
	const shift = SCALE - scale;
	if (!Number.isInteger(shift) || shift < 0 || shift > 11) throw new RangeError(`Unsupported histogram scale ${scale}`);
	const coarse = new Buckets();
	const { indexes, counts } = buckets;
	for (let i = 0; i < indexes.length; i++) {
		const index = indexes[i] >> shift;
		const last = coarse.indexes.length - 1;
		if (coarse.indexes[last] === index) coarse.counts[last] = add(coarse.counts[last], counts[i]);
		else coarse.append(index, counts[i]);
	}
	return coarse;
}

/**
 * What a thread reports for the values a series recorded in one period. `buckets` and `negative` are ascending runs of
 * consecutive buckets, `[first index, count, count, ...]`, positive values and the magnitudes of negative ones.
 */
interface ReportedHistogram {
	/** the sum of every recorded value, binned or not */
	total: number;
	/** of the binned values, as the float32 the recorder holds */
	min: number;
	max: number;
	zero?: number;
	buckets?: number[][];
	negative?: number[][];
}

// A float32 mantissa above THRESHOLDS[k] is past 2^(k/16) of its octave. (FRACTIONS[k] - 1) * 2^23 is computed exactly,
// so this is the same comparison `bucketIndex` makes.
const MANTISSA_BITS = 23;
const THRESHOLDS = Int32Array.from(FRACTIONS, (fraction) => Math.floor((fraction - 1) * 2 ** MANTISSA_BITS));
// By a mantissa's top bits, the sub-bucket of the smallest such mantissa; bounds are further apart than one entry spans,
// so the mantissa's own sub-bucket is that or the next.
const GUESS_BITS = 7;
const GUESSES = new Uint8Array(1 << GUESS_BITS);
for (let top = 0; top < GUESSES.length; top++) {
	const mantissa = top << (MANTISSA_BITS - GUESS_BITS);
	let guess = 0;
	while (guess < SCALE_FACTOR - 1 && mantissa > THRESHOLDS[guess + 1]) guess++;
	GUESSES[top] = guess;
}
// an empty run of more than this many buckets starts a new run, which costs about three bytes, a zero costing one
const MAX_RUN_GAP = 2;
const positiveSlots = new Uint32Array(BUCKET_COUNT);
const negativeSlots = new Uint32Array(BUCKET_COUNT);

/**
 * Bins a period's recorded values, reading each value's bits: no sort, logarithm or power per value. `total` is the
 * recorder's sum. Returns nothing when no value is finite.
 */
export function binValues(values: Float32Array, total: number): ReportedHistogram | undefined {
	const words = new Uint32Array(values.buffer, values.byteOffset, values.length);
	let zero = 0;
	let min = Infinity;
	let max = -Infinity;
	let positiveLow = BUCKET_COUNT;
	let positiveHigh = -1;
	let negativeLow = BUCKET_COUNT;
	let negativeHigh = -1;
	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		const exponent = (word >>> MANTISSA_BITS) & 0xff;
		if (exponent === 0xff) continue; // NaN and the infinities, as Histogram.record skips them
		const value = values[i];
		if (value < min) min = value;
		if (value > max) max = value;
		const mantissa = word & 0x7fffff;
		if (exponent === 0 && mantissa === 0) {
			zero++;
			continue;
		}
		let index: number;
		// a power of two is the top of the octave below
		if (mantissa === 0) index = (exponent - 127) * SCALE_FACTOR - 1;
		else {
			let part = GUESSES[mantissa >>> (MANTISSA_BITS - GUESS_BITS)];
			if (part < SCALE_FACTOR - 1 && mantissa > THRESHOLDS[part + 1]) part++;
			index = (exponent - 127) * SCALE_FACTOR + part;
		}
		const slot = index < MIN_BUCKET_INDEX ? 0 : index > MAX_BUCKET_INDEX ? BUCKET_COUNT - 1 : index - MIN_BUCKET_INDEX;
		if (word >>> 31) {
			negativeSlots[slot]++;
			if (slot < negativeLow) negativeLow = slot;
			if (slot > negativeHigh) negativeHigh = slot;
		} else {
			positiveSlots[slot]++;
			if (slot < positiveLow) positiveLow = slot;
			if (slot > positiveHigh) positiveHigh = slot;
		}
	}
	if (!(min <= max)) return;
	const reported: ReportedHistogram = { total, min, max };
	if (zero) reported.zero = zero;
	if (positiveHigh >= 0) reported.buckets = takeRuns(positiveSlots, positiveLow, positiveHigh);
	if (negativeHigh >= 0) reported.negative = takeRuns(negativeSlots, negativeLow, negativeHigh);
	return reported;
}

/** The occupied slots as runs, leaving the slots zeroed for the next series. */
function takeRuns(slots: Uint32Array, low: number, high: number): number[][] {
	const runs: number[][] = [];
	let run: number[] = [];
	let last = -Infinity;
	for (let slot = low; slot <= high; slot++) {
		const count = slots[slot];
		if (!count) continue;
		slots[slot] = 0;
		if (slot - last > MAX_RUN_GAP + 1) runs.push((run = [slot + MIN_BUCKET_INDEX]));
		else for (let gap = slot - last - 1; gap > 0; gap--) run.push(0);
		run.push(count);
		last = slot;
	}
	return runs;
}

class Window {
	first = 0;
	counts: number[] = [];

	add(runs: number[][]): void {
		for (const run of runs) {
			const start = run[0];
			const end = start + run.length - 2;
			if (!this.counts.length) this.first = start;
			else if (start < this.first) {
				// at least doubling, so a window that keeps reaching lower is not copied each time
				const first = Math.max(MIN_BUCKET_INDEX, Math.min(start, this.first - this.counts.length));
				this.counts = new Array(this.first - first).fill(0).concat(this.counts);
				this.first = first;
			}
			while (this.first + this.counts.length <= end) this.counts.push(0);
			for (let i = 1, slot = start - this.first; i < run.length; i++, slot++) this.counts[slot] += run[i];
		}
	}

	buckets(): Buckets {
		const buckets = new Buckets();
		for (let slot = 0; slot < this.counts.length; slot++) {
			const count = this.counts[slot];
			if (count) buckets.append(this.first + slot, Math.min(count, Number.MAX_SAFE_INTEGER));
		}
		return buckets;
	}
}

/**
 * The number of values in `runs`, or -1 unless they are what `binValues` writes: ascending, apart, inside the index
 * range, with whole counts.
 */
function countRuns(runs: unknown): number {
	if (runs === undefined) return 0;
	if (!Array.isArray(runs)) return -1;
	let next = MIN_BUCKET_INDEX;
	let population = 0;
	for (const run of runs) {
		if (!Array.isArray(run) || run.length < 2) return -1;
		const start = run[0];
		if (!Number.isInteger(start) || start < next || start + run.length - 2 > MAX_BUCKET_INDEX) return -1;
		for (let i = 1; i < run.length; i++) {
			if (!Number.isSafeInteger(run[i]) || run[i] < 0) return -1;
			population += run[i];
		}
		next = start + run.length - 1;
	}
	return population;
}

export class HistogramSum {
	total = 0;
	min = Infinity;
	max = -Infinity;
	#zero = 0;
	#positive?: Window;
	#negative?: Window;

	/**
	 * Adds a report, or nothing of it: a report this does not recognize (another version's, a damaged row) is left out
	 * whole, and the caller's aggregation carries on.
	 */
	add(reported: ReportedHistogram): boolean {
		if (!reported || typeof reported !== 'object') return false;
		const { total, min, max, zero = 0, buckets, negative } = reported;
		if (typeof total !== 'number' || !Number.isFinite(min) || !Number.isFinite(max) || !(min <= max)) return false;
		if (!Number.isSafeInteger(zero) || zero < 0) return false;
		const positives = countRuns(buckets);
		const negatives = countRuns(negative);
		const population = zero + positives + negatives;
		// extremes with no value behind them would be ranked as an empty population, and ranks stay exact only for whole counts
		if (positives < 0 || negatives < 0 || !(population > 0) || population > Number.MAX_SAFE_INTEGER) return false;
		this.total += total;
		if (min < this.min) this.min = min;
		if (max > this.max) this.max = max;
		this.#zero += zero;
		if (buckets) (this.#positive ??= new Window()).add(buckets);
		if (negative) (this.#negative ??= new Window()).add(negative);
		return true;
	}

	/** The summed counts, or nothing when no report was added. */
	histogram(): Histogram | undefined {
		if (!(this.min <= this.max)) return;
		const histogram = new Histogram();
		histogram.zero = Math.min(this.#zero, Number.MAX_SAFE_INTEGER);
		if (this.#positive) histogram.positive = this.#positive.buckets();
		if (this.#negative) histogram.negative = this.#negative.buckets();
		return histogram;
	}
}
