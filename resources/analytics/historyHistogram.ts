/**
 * Exponential histogram at scale 4, the OpenTelemetry layout harper#2088 proposes: bucket `i` holds values in
 * (base^i, base^(i+1)] with base 2^(1/16). Merging sums counts, so histograms roll up and combine across series exactly.
 */
const SCALE_FACTOR = 16;
const BASE = 2 ** (1 / SCALE_FACTOR);
const MIN_BUCKET_INDEX = -1024;
const MAX_BUCKET_INDEX = 1023;
// (base - 1) / (base + 1): the largest relative distance from a bucket's representative value to a value in it
export const RELATIVE_ERROR = (BASE - 1) / (BASE + 1);
// a bucket's representative value, 2LU/(L+U), as a multiple of its lower bound L
const MIDPOINT = (2 * BASE) / (1 + BASE);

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

function bucketIndex(value: number): number {
	let index = Math.ceil(Math.log2(value) * SCALE_FACTOR) - 1;
	// log2 can land a power of the base one bucket off; the bounds decide
	if (BASE ** index >= value) index--;
	else if (BASE ** (index + 1) < value) index++;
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

	/** Nearest-rank quantiles, each the bucket's 2LU/(L+U), which is within RELATIVE_ERROR of every value in it. */
	quantiles(fractions: ReadonlyArray<number> = PERCENTILE_FRACTIONS): number[] {
		const total = this.total;
		const results: number[] = new Array(fractions.length).fill(NaN);
		if (!(total > 0)) return results;
		let next = 0;
		let seen = 0;
		// sign 0 is the zero bucket; a bucket's value is worked out only when it answers a rank
		const take = (count: number, sign: number, index: number) => {
			seen += count;
			while (next < fractions.length && seen >= Math.max(1, Math.ceil(fractions[next] * total)))
				results[next++] = sign && sign * MIDPOINT * BASE ** index;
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
