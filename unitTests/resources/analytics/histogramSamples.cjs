'use strict';

// Deterministic samples, and the scale-4 buckets worked out with integers only, so a test of the binning does not
// check the binning against itself.

function uniform(seed) {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state + 0.5) / 2 ** 32;
	};
}

const SHAPES = {
	lognormal: (random) => Math.exp(1.1 * Math.sqrt(-2 * Math.log(random())) * Math.cos(2 * Math.PI * random())),
	exponential: (random) => -Math.log(random()),
	// Pareto with shape 1.2: a mean exists, a variance does not
	heavy: (random) => random() ** (-1 / 1.2),
};

function samples(shape, count, seed, scale = 1) {
	const random = uniform(seed);
	return Array.from({ length: count }, () => scale * SHAPES[shape](random));
}

/** The value at the nearest rank, the quantile a histogram answers. */
function nearestRank(sorted, fraction) {
	return sorted[Math.max(1, Math.ceil(fraction * sorted.length)) - 1];
}

const bits = new DataView(new ArrayBuffer(4));
function bitLength(value) {
	return value === 0n ? 0 : value.toString(2).length;
}

/**
 * The bucket of a positive float32 at `scale` 4 or -1: the `i` with 2^i < value^(2^scale) <= 2^(i+1). The value is an
 * integer times a power of two, so the comparison is exact.
 */
function exactIndex(value, scale = 4) {
	bits.setFloat32(0, value);
	const word = bits.getUint32(0);
	const exponent = (word >>> 23) & 0xff;
	const mantissa = BigInt(word & 0x7fffff);
	const integer = exponent ? mantissa | 0x800000n : mantissa;
	const power = (exponent || 1) - 150;
	if (scale === 4) return 16 * power + bitLength(integer ** 16n - 1n) - 1;
	return Math.floor((power + bitLength(integer - 1n) - 1) / 2);
}

function countInto(counts, index) {
	counts.set(index, (counts.get(index) ?? 0) + 1);
}

function sortedPairs(counts) {
	return [...counts].sort((a, b) => a[0] - b[0]);
}

/** The bucket counts of `values` as float32, as `shapeOf` lays a histogram out. */
function exactShape(values) {
	const positive = new Map();
	const negative = new Map();
	let zero = 0;
	for (const value of values) {
		const stored = Math.fround(value);
		if (!Number.isFinite(stored)) continue;
		if (stored === 0) zero++;
		else countInto(stored > 0 ? positive : negative, Math.max(-1024, Math.min(1023, exactIndex(Math.abs(stored)))));
	}
	return { zero, positive: sortedPairs(positive), negative: sortedPairs(negative) };
}

function pairsOf(buckets) {
	return buckets.indexes.map((index, i) => [index, buckets.counts[i]]);
}

/** A Histogram's counts: `{ zero, positive: [[index, count], ...], negative }`. */
function shapeOf(histogram) {
	return { zero: histogram.zero, positive: pairsOf(histogram.positive), negative: pairsOf(histogram.negative) };
}

module.exports = { samples, nearestRank, exactIndex, exactShape, shapeOf, pairsOf, SHAPES: Object.keys(SHAPES) };
