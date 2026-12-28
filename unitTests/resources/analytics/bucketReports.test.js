'use strict';

const assert = require('node:assert');
const {
	Buckets,
	Histogram,
	HistogramSum,
	RELATIVE_ERROR,
	binValues,
	bucketIndex,
	coarsenBuckets,
} = require('#src/resources/analytics/historyHistogram');
const { samples, exactIndex, exactShape, shapeOf, pairsOf, SHAPES } = require('./histogramSamples.cjs');

function report(values) {
	return binValues(
		Float32Array.from(values),
		values.reduce((sum, value) => sum + value, 0)
	);
}

function sumOf(...reports) {
	const sum = new HistogramSum();
	for (const reported of reports) sum.add(reported);
	return sum;
}

/** The float32 `steps` representable values away from `value`. */
function neighbour(value, steps) {
	const view = new DataView(new ArrayBuffer(4));
	view.setFloat32(0, value);
	view.setUint32(0, view.getUint32(0) + steps);
	return view.getFloat32(0);
}

describe('analytics bucket reports', () => {
	it('puts a value in the bucket whose bounds hold it, at every bound and beside it', () => {
		assert.strictEqual(exactIndex(1), -1, '1 is the top of the octave below');
		assert.strictEqual(exactIndex(1.5), 9);
		assert.strictEqual(exactIndex(4), 31);
		assert.strictEqual(exactIndex(1024), 159);
		const checked = [1, 1.5, 4, 1024, 0.1, 3.3e-12, 7.7e15];
		for (let index = -1024; index <= 1024; index++) {
			const bound = Math.fround(2 ** (index / 16));
			for (let steps = -2; steps <= 2; steps++) checked.push(neighbour(bound, steps));
		}
		for (const value of checked) {
			const expected = Math.max(-1024, Math.min(1023, exactIndex(value)));
			assert.strictEqual(bucketIndex(value), expected, `bucketIndex(${value})`);
			assert.deepStrictEqual(report([value]).buckets, [[expected, 1]], `binValues([${value}])`);
			assert.deepStrictEqual(report([-value]).negative, [[expected, 1]], `binValues([${-value}])`);
		}
	});

	it('counts zeros apart, shares the edge buckets beyond 2^-64 and 2^64, and leaves out what is not finite', () => {
		const reported = report([0, -0, 1e-30, 1e-45, 3e38, -3e38, NaN, Infinity, -Infinity, 1e40, 2]);
		assert.deepStrictEqual(reported.buckets, [
			[-1024, 2],
			[15, 1],
			[1023, 1],
		]);
		assert.deepStrictEqual(reported.negative, [[1023, 1]]);
		assert.strictEqual(reported.zero, 2);
		assert.strictEqual(reported.min, Math.fround(-3e38));
		assert.strictEqual(reported.max, Math.fround(3e38));
		assert.ok(Number.isNaN(reported.total), 'the total is the recorder sum, of every value');
		assert.strictEqual(report([NaN, Infinity]), undefined);
		assert.strictEqual(report([]), undefined);
		// one series' counts never reach the next series binned
		assert.deepStrictEqual(report([2]), { total: 2, min: 2, max: 2, buckets: [[15, 1]] });
	});

	it('writes runs of consecutive buckets, bridging a gap of at most two', () => {
		// buckets 15, 16, 18, 21 and 25: gaps of none, one, two and three
		const values = [2, neighbour(2, 1), 2 ** (18.5 / 16), 2 ** (21.5 / 16), 2 ** (25.5 / 16), 2];
		assert.deepStrictEqual(
			values.map((value) => exactIndex(Math.fround(value))),
			[15, 16, 18, 21, 25, 15]
		);
		assert.deepStrictEqual(report(values).buckets, [
			[15, 2, 1, 0, 1, 0, 0, 1],
			[25, 1],
		]);
		assert.deepStrictEqual(shapeOf(sumOf(report(values)).histogram()), exactShape(values));
	});

	for (const shape of SHAPES) {
		it(`sums the reports of ${shape} values to the counts of binning them all at once`, () => {
			const values = samples(shape, 30000, 11, 40);
			// both signs, zeros, and a few values past each edge
			for (let i = 0; i < values.length; i += 7) values[i] = -values[i] / 3;
			for (let i = 0; i < values.length; i += 501) values[i] = 0;
			values.push(1e-25, -1e-25, 1e30, -1e30);
			const sum = new HistogramSum();
			const whole = new Histogram();
			// threads at different rates: reports of 1 to 4,000 values
			for (let from = 0, size = 1; from < values.length; from += size, size = (size * 3) % 4001) {
				const part = values.slice(from, from + size);
				assert.ok(sum.add(report(part)));
				for (const value of part) whole.record(Math.fround(value));
			}
			const merged = sum.histogram();
			assert.deepStrictEqual(shapeOf(merged), exactShape(values), 'the sum of the reports is the exact counts');
			assert.deepStrictEqual(shapeOf(merged), shapeOf(report(values) && sumOf(report(values)).histogram()));
			assert.deepStrictEqual(shapeOf(whole), exactShape(values), 'Histogram.record bins as the reports do');
			assert.strictEqual(merged.total, values.length);
			const stored = values.map(Math.fround);
			assert.strictEqual(sum.min, Math.min(...stored));
			assert.strictEqual(sum.max, Math.max(...stored));
		});
	}

	it('keeps a percentile inside the values, so equal values answer exactly', () => {
		const sum = sumOf(report([5, 5, 5]), report([5]));
		const histogram = sum.histogram();
		assert.deepStrictEqual(histogram.quantiles([0.01, 0.5, 0.999], sum.min, sum.max), [5, 5, 5]);
		const [unclamped] = histogram.quantiles([0.5]);
		assert.ok(unclamped !== 5 && Math.abs(unclamped - 5) <= 5 * RELATIVE_ERROR, `the bucket's own value, ${unclamped}`);
		const spread = sumOf(report([1, 100]));
		assert.deepStrictEqual(spread.histogram().quantiles([0.5, 1], spread.min, spread.max), [1, 100]);
	});

	it('leaves out, whole, a report it cannot read, and goes on adding the ones it can', () => {
		const good = report([1, 2, 3]);
		const malformed = [
			undefined,
			null,
			7,
			'histogram',
			[],
			{},
			{ ...good, total: '6' },
			{ ...good, min: NaN },
			{ ...good, max: Infinity },
			{ ...good, min: 4, max: 3 },
			{ ...good, zero: -1 },
			{ ...good, zero: 1.5 },
			{ ...good, buckets: {} },
			{ ...good, buckets: [[]] },
			{ ...good, buckets: [[3]] },
			{ ...good, buckets: [3, 1] },
			{ ...good, buckets: [[1.5, 1]] },
			{ ...good, buckets: [['3', 1]] },
			{ ...good, buckets: [[-1025, 1]] },
			{ ...good, buckets: [[1023, 1, 1]] },
			{ ...good, buckets: [[3, -1]] },
			{ ...good, buckets: [[3, 0.5]] },
			{ ...good, buckets: [[3, 2 ** 53]] },
			{ ...good, buckets: [[3, NaN]] },
			// extremes, and no value they could be the extremes of
			{ total: 1, min: 1, max: 2 },
			{ total: 1, min: 1, max: 1, buckets: [[0, 0]] },
			{ total: 0, min: 0, max: 0, zero: 0 },
			// more values than a count can hold exactly
			{ total: 0, min: 0, max: 1, zero: Number.MAX_SAFE_INTEGER, buckets: [[-1, 1]] },
			// out of order, and overlapping
			{
				...good,
				buckets: [
					[9, 1],
					[3, 1],
				],
			},
			{
				...good,
				buckets: [
					[3, 1, 1],
					[4, 1],
				],
			},
			// a good side does not carry a bad one in
			{ ...good, negative: [[3, -1]] },
		];
		const sum = new HistogramSum();
		assert.strictEqual(sum.histogram(), undefined);
		for (const reported of malformed) {
			assert.strictEqual(sum.add(reported), false, JSON.stringify(reported));
			assert.strictEqual(sum.histogram(), undefined, JSON.stringify(reported));
		}
		assert.strictEqual(sum.add(good), true);
		assert.strictEqual(sum.add(malformed.at(-1)), false);
		assert.strictEqual(sum.add({ total: 0, min: 0, max: 0, zero: 2 }), true);
		assert.strictEqual(sum.add({ total: 9, min: 9, max: 9, buckets: [[50, 0, 1]] }), true, 'zeros are gap filler');
		assert.deepStrictEqual(shapeOf(sum.histogram()), {
			zero: 2,
			positive: [...exactShape([1, 2, 3]).positive, [51, 1]],
			negative: [],
		});
		assert.deepStrictEqual([sum.total, sum.min, sum.max], [15, 0, 9]);
	});

	it('sums reports whose buckets lie far apart, in either order', () => {
		const low = report([1e-15, 2e-15]);
		const middle = report([3, 4, 5]);
		const high = report([1e15]);
		for (const order of [
			[low, middle, high],
			[high, middle, low],
			[middle, high, low, middle],
		]) {
			const values = order.flatMap((reported) =>
				reported === low ? [1e-15, 2e-15] : reported === middle ? [3, 4, 5] : [1e15]
			);
			assert.deepStrictEqual(shapeOf(sumOf(...order).histogram()), exactShape(values));
		}
	});

	it('coarsens to powers of four by summing counts', () => {
		const values = samples('lognormal', 20000, 5, 300).concat([1, 4, 16, 64, 0.25, neighbour(4, 1), neighbour(4, -1)]);
		const fine = sumOf(report(values)).histogram().positive;
		const expected = new Map();
		for (const value of values) {
			const index = exactIndex(Math.fround(value), -1);
			expected.set(index, (expected.get(index) ?? 0) + 1);
		}
		assert.deepStrictEqual(
			pairsOf(coarsenBuckets(fine, -1)),
			[...expected].sort((a, b) => a[0] - b[0])
		);
		assert.strictEqual(exactIndex(4, -1), 0, '4 is the top of (1, 4]');
		assert.strictEqual(exactIndex(neighbour(4, 1), -1), 1);
		assert.deepStrictEqual(pairsOf(coarsenBuckets(fine, 4)), pairsOf(fine));
		const edges = new Buckets();
		edges.append(-1024, 2);
		edges.append(-993, 1);
		edges.append(1023, 5);
		assert.deepStrictEqual(pairsOf(coarsenBuckets(edges, -1)), [
			[-32, 3],
			[31, 5],
		]);
		assert.throws(() => coarsenBuckets(fine, 5), RangeError);
		assert.throws(() => coarsenBuckets(fine, 0.5), RangeError);
	});
});
