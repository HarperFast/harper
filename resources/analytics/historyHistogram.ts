/**
 * Exponential histogram at scale 4, the OpenTelemetry layout harper#2088 proposes: bucket `i` holds values in
 * (base^i, base^(i+1)] with base 2^(1/16). Merging sums counts, so histograms roll up and combine across series exactly.
 */
const SCALE_FACTOR = 16;
const BASE = 2 ** (1 / SCALE_FACTOR);
export const MIN_BUCKET_INDEX = -1024;
export const MAX_BUCKET_INDEX = 1023;
// (base - 1) / (base + 1): the largest relative distance from a bucket's representative value to a value in it
export const RELATIVE_ERROR = (BASE - 1) / (BASE + 1);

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

export function bucketIndex(value: number): number {
	let index = Math.ceil(Math.log2(value) * SCALE_FACTOR) - 1;
	// log2 can land a power of the base one bucket off; the bounds decide
	if (BASE ** index >= value) index--;
	else if (BASE ** (index + 1) < value) index++;
	return index < MIN_BUCKET_INDEX ? MIN_BUCKET_INDEX : index > MAX_BUCKET_INDEX ? MAX_BUCKET_INDEX : index;
}

export class Histogram {
	zero = 0;
	counts = new Map<number, number>();

	record(value: number, count = 1): void {
		if (!Number.isFinite(value) || !(count > 0)) return;
		if (value <= 0) {
			this.zero += count;
			return;
		}
		const index = bucketIndex(value);
		this.counts.set(index, (this.counts.get(index) ?? 0) + count);
	}

	merge(other: Histogram): void {
		this.zero += other.zero;
		for (const [index, count] of other.counts) this.counts.set(index, (this.counts.get(index) ?? 0) + count);
	}

	get total(): number {
		let total = this.zero;
		for (const count of this.counts.values()) total += count;
		return total;
	}

	sortedIndexes(): number[] {
		return [...this.counts.keys()].sort((a, b) => a - b);
	}

	/** Nearest-rank quantiles, each the bucket's 2LU/(L+U), which is within RELATIVE_ERROR of every value in it. */
	quantiles(fractions: ReadonlyArray<number>): number[] {
		const total = this.total;
		const results: number[] = new Array(fractions.length).fill(NaN);
		if (!(total > 0)) return results;
		const indexes = this.sortedIndexes();
		let next = 0;
		let seen = this.zero;
		const fill = (value: number) => {
			while (next < fractions.length && seen >= Math.max(1, Math.ceil(fractions[next] * total))) {
				results[next++] = value;
			}
		};
		fill(0);
		for (const index of indexes) {
			if (next >= fractions.length) break;
			seen += this.counts.get(index);
			const lower = BASE ** index;
			const upper = lower * BASE;
			fill((2 * lower * upper) / (lower + upper));
		}
		return results;
	}
}
