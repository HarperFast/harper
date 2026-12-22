'use strict';

const assert = require('node:assert');
const { Histogram, RELATIVE_ERROR, PERCENTILES } = require('#src/resources/analytics/historyHistogram');
const {
	stateFromRow,
	foldState,
	mergeSeries,
	addPercentileColumns,
	newState,
	stateToRow,
	encodeBlock,
	decodeBlock,
	MAX_BLOCK_SERIES,
} = require('#src/resources/analytics/historyBlock');
const { bucketResults } = require('#src/resources/analytics/read');
const { PER_ROW } = require('#src/resources/analytics/metadata');

async function collect(iterable) {
	const rows = [];
	for await (const row of iterable) rows.push(row);
	return rows;
}

function exactQuantile(sorted, fraction) {
	return sorted[Math.max(1, Math.ceil(fraction * sorted.length)) - 1];
}

function assertWithinBucketError(actual, expected, label) {
	const error = Math.abs(actual - expected) / expected;
	assert.ok(error <= RELATIVE_ERROR + 1e-12, `${label}: ${actual} vs ${expected} is ${error} off`);
}

// the bucket counts of a series' values, each a value or a `{ value, count }`
function histogramOf(points) {
	const histogram = new Histogram();
	for (const point of points) {
		if (typeof point === 'number') histogram.record(point);
		else histogram.record(point.value, point.count);
	}
	return histogram;
}

function fold(rows) {
	const state = newState();
	for (const row of rows) foldState(state, stateFromRow(row));
	return state;
}

describe('analytics history histograms', () => {
	it('computes every percentile within the bucket error', () => {
		const values = [];
		for (let i = 1; i <= 5000; i++) values.push(0.05 * Math.exp(i / 400));
		const histogram = new Histogram();
		for (const value of values) histogram.record(value);
		const sorted = [...values].sort((a, b) => a - b);
		const quantiles = histogram.quantiles(PERCENTILES.map(([, fraction]) => fraction));
		PERCENTILES.forEach(([name, fraction], i) =>
			assertWithinBucketError(quantiles[i], exactQuantile(sorted, fraction), name)
		);
	});

	it('merges histograms of several periods and series to the percentiles of their union', () => {
		const parts = [];
		const all = [];
		for (let part = 0; part < 7; part++) {
			const histogram = new Histogram();
			for (let i = 0; i < 400; i++) {
				// each part (a period, or a series) has its own distribution
				const value = (part + 1) * 3 + ((i * 7919) % 1000) / (10 + part);
				histogram.record(value);
				all.push(value);
			}
			parts.push(histogram);
		}
		const merged = new Histogram();
		for (const histogram of parts) merged.merge(histogram);
		assert.strictEqual(merged.total, all.length);
		const sorted = all.sort((a, b) => a - b);
		const quantiles = merged.quantiles(PERCENTILES.map(([, fraction]) => fraction));
		PERCENTILES.forEach(([name, fraction], i) =>
			assertWithinBucketError(quantiles[i], exactQuantile(sorted, fraction), name)
		);
	});

	it('keeps negative values by magnitude, zeros apart, and skips values and counts that cannot be encoded', () => {
		const histogram = new Histogram();
		histogram.record(0);
		histogram.record(-3, 2);
		histogram.record(-40);
		histogram.record(NaN);
		histogram.record(Infinity);
		histogram.record(5, Infinity);
		histogram.record(5, 2 ** 60);
		histogram.record(5);
		assert.strictEqual(histogram.zero, 1);
		assert.strictEqual(histogram.total, 5);
		const [lowest, second, middle, top] = histogram.quantiles([0.2, 0.4, 0.8, 1]);
		assertWithinBucketError(-lowest, 40, 'lowest');
		assertWithinBucketError(-second, 3, 'second');
		assert.strictEqual(middle, 0);
		assertWithinBucketError(top, 5, 'top');
		// a block keeps both sides, and a merge sums them
		const state = stateFromRow({ count: 5, mean: -8 });
		state.histogram = histogram;
		const decoded = decodeBlock(encodeBlock({ ids: [1], states: [state] })).states[0].histogram;
		decoded.merge(histogram);
		assert.strictEqual(decoded.total, 10);
		assert.deepStrictEqual(decoded.quantiles([0.2, 0.8]), histogram.quantiles([0.2, 0.8]));
	});
});

describe('analytics history blocks', () => {
	it('round-trips series, weights, other values and histograms', () => {
		const first = stateFromRow(
			{
				metric: 'duration',
				path: 'a',
				count: 4,
				mean: 12.5,
				p90: 20,
				maxDepth: 3,
				period: 60000,
				time: 1000,
				label: 'x',
				ok: true,
				nothing: null,
				huge: '9007199254740993',
			},
			histogramOf([{ value: 10, count: 3 }, 20])
		);
		const second = foldState(
			stateFromRow({ metric: 'duration', path: 'b', count: 2, mean: 3, period: 60000, time: 2000 }),
			stateFromRow({ metric: 'duration', path: 'b', count: 6, mean: 1, total: 2, period: 60000, time: 3000 })
		);
		const bytes = encodeBlock({ ids: [7, 2 ** 40], states: [first, second] });
		const decoded = decodeBlock(bytes);
		assert.deepStrictEqual(decoded.ids, [7, 2 ** 40]);
		assert.deepStrictEqual(stateToRow(decoded.states[0], {}), stateToRow(first, {}));
		assert.deepStrictEqual(stateToRow(decoded.states[1], {}), stateToRow(second, {}));
		assert.strictEqual(decoded.states[0].histogram.total, 4);
		assert.strictEqual(decoded.states[1].rows, 2);
		assert.strictEqual(decoded.states[1].numbers.get('mean').weight, 8);
		assert.strictEqual(decoded.states[1].numbers.get('total').weight, 1);
	});

	it('builds the same row from the columns as from the decoded state, with and without histograms', () => {
		const states = [];
		for (let i = 0; i < 40; i++) {
			let state = stateFromRow(
				{
					count: i + 1,
					mean: i / 3,
					total: i % 4,
					period: 60000,
					time: 1000 + i,
					maxDepth: i,
					note: i % 2 ? 'odd' : null,
				},
				i % 3 ? histogramOf([{ value: i + 1, count: i + 1 }]) : undefined
			);
			if (i % 5 === 0)
				state = foldState(state, stateFromRow({ count: 2, mean: 9, extra: i, period: 30000 }, histogramOf([9, 10])));
			states.push(state);
		}
		const bytes = encodeBlock({ ids: states.map((_, i) => i + 1), states });
		for (const histograms of [true, false]) {
			const block = decodeBlock(bytes, histograms);
			const fresh = decodeBlock(bytes, histograms);
			states.forEach((_, i) => {
				assert.deepStrictEqual(block.row(i, {}), stateToRow(fresh.states[i], {}), `series ${i}`);
			});
		}
	});

	it('refuses a truncated block instead of allocating from a corrupt count', () => {
		const bytes = encodeBlock({ ids: [1], states: [stateFromRow({ count: 3, mean: 1 })] });
		for (const length of [0, 1, 3, bytes.length - 1]) {
			assert.throws(() => decodeBlock(bytes.subarray(0, length)), RangeError);
		}
		// the series count, right after the version byte
		const corrupt = Buffer.from(bytes);
		corrupt[1] = 0xff;
		corrupt[2] = 0xff;
		corrupt[3] = 0x7f;
		assert.throws(() => decodeBlock(corrupt), RangeError);
	});

	it('refuses a block with more series than the store writes, whose constant columns would cost 8 bytes a series', () => {
		const block = (count) => {
			const states = Array.from({ length: count }, () => stateFromRow({ count: 1 }));
			return encodeBlock({ ids: states.map((_, i) => i + 1), states });
		};
		assert.strictEqual(decodeBlock(block(MAX_BLOCK_SERIES)).ids.length, MAX_BLOCK_SERIES);
		assert.throws(() => decodeBlock(block(MAX_BLOCK_SERIES + 1)), /too many series/);
	});

	it('keeps weight and total-count columns intact wherever the encoder grows its buffer', () => {
		// integer weights and counts take the compact UINT format, which a lost format byte would read as F64; the value
		// column is constant, so for some n the growth lands inside the weight or total-count column
		for (let n = 60; n < 700; n += 9) {
			const states = [];
			for (let i = 0; i < n; i++) {
				const state = newState();
				state.rows = 1;
				state.numbers.set('requests', { kind: PER_ROW, value: 5, weight: 2 + i });
				state.totalCount = 3 + i * 1000;
				states.push(state);
			}
			const decoded = decodeBlock(encodeBlock({ ids: states.map((_, i) => i + 1), states }));
			decoded.states.forEach((state, i) => {
				const requests = state.numbers.get('requests');
				assert.strictEqual(requests.weight, 2 + i, `n ${n}, series ${i} weight`);
				assert.ok(Math.abs(requests.value - 5) < 1e-9, `n ${n}, series ${i} value ${requests.value}`);
				assert.strictEqual(state.totalCount, 3 + i * 1000, `n ${n}, series ${i} total count`);
			});
		}
	});

	it('keeps counts above 2^31 and up to 2^53 exact', () => {
		const histogram = new Histogram();
		histogram.record(5, 2 ** 53 - 1);
		const state = stateFromRow({ count: 2 ** 40 + 3, mean: 1 });
		state.histogram = histogram;
		const decoded = decodeBlock(encodeBlock({ ids: [1], states: [state] }));
		assert.strictEqual(decoded.states[0].histogram.total, 2 ** 53 - 1);
		assert.strictEqual(decoded.states[0].numbers.get('count').value, 2 ** 40 + 3);
	});
});

describe('analytics history fold rules', () => {
	it('folds as bucketResults does: means per row, observations weight mean, max takes the max', async () => {
		const rows = [
			{ id: [1000, 1], metric: 'm', path: 'p', count: 10, mean: 2, total: 5, period: 60000, maxDepth: 3, size: 4 },
			{ id: [2000, 1], metric: 'm', path: 'p', count: 30, mean: 6, total: 9, period: 60000, maxDepth: 7, size: 8 },
			// a measure only some rows carry, and a row without `total`
			{ id: [3000, 1], metric: 'm', path: 'p', count: 20, mean: 4, period: 30000, maxDepth: 1, extra: 3 },
		];
		const [bucketed] = await collect(bucketResults(rows, 10000, true));
		const row = stateToRow(fold(rows), {});
		for (const name of ['count', 'mean', 'total', 'period', 'maxDepth', 'size', 'extra', 'ratio']) {
			assert.ok(Math.abs(row[name] - bucketed[name]) < 1e-9, `${name}: ${row[name]} vs ${bucketed[name]}`);
		}
		assert.strictEqual(fold(rows).rows, bucketed.bucketRows);
		// sums are value × weight
		const state = fold(rows);
		assert.strictEqual(state.numbers.get('count').value * state.numbers.get('count').weight, 60);
		assert.strictEqual(state.numbers.get('total').value * state.numbers.get('total').weight, 14);
		assert.strictEqual(row.ratio, 14 / 40);
	});

	it('keeps the number of a measure another period has as null, whichever comes first', () => {
		for (const sizes of [
			[null, 8],
			[8, null],
		])
			assert.strictEqual(stateToRow(fold(sizes.map((size) => ({ count: 1, size }))), {}).size, 8);
		assert.strictEqual(stateToRow(fold([{ count: 1, size: null }]), {}).size, null);
	});

	for (const count of [5, 0])
		it(`keeps the ratio of a fold in which a row of count ${count} has a total that is not a number`, () => {
			const state = foldState(stateFromRow({ count: 5, total: 10 }), stateFromRow({ count, total: NaN }));
			const folded = stateToRow(state, {});
			const decoded = decodeBlock(encodeBlock({ ids: [1], states: [state] }));
			assert.strictEqual(folded.ratio, 2);
			assert.strictEqual(stateToRow(decoded.states[0], {}).ratio, 2);
			assert.strictEqual(decoded.row(0, {}).ratio, 2);
		});

	it('keeps a single row as it was stored, ratio and stored percentiles included', () => {
		const stored = { count: 3, mean: 2, total: 1, ratio: 1 / 3, p90: 7, median: 2, period: 60000, time: 5 };
		const state = stateFromRow({ metric: 'm', ...stored }, histogramOf([{ value: 1, count: 2 }, 9]));
		assert.deepStrictEqual(stateToRow(state, {}), stored);
	});

	it('recomputes percentiles from the summed histograms once two periods fold', () => {
		const first = stateFromRow({ count: 3, mean: 1, p90: 100 }, histogramOf([{ value: 1, count: 3 }]));
		const second = stateFromRow({ count: 1, mean: 50, p90: 100 }, histogramOf([50]));
		const row = stateToRow(foldState(first, second), {});
		assertWithinBucketError(row.p90, 50, 'p90');
		assertWithinBucketError(row.median, 1, 'median');
		assert.strictEqual(row.count, 2);
	});

	it('weighs a histogram fold against a stored row by observations', () => {
		const histogramState = foldState(
			stateFromRow({ count: 2, mean: 1 }, histogramOf([{ value: 10, count: 2 }])),
			stateFromRow({ count: 2, mean: 1 }, histogramOf([{ value: 10, count: 2 }]))
		);
		const tableRow = stateFromRow({ count: 4, mean: 1, p90: 40 });
		const row = stateToRow(foldState(histogramState, tableRow), {});
		// four observations near 10 and four at 40
		assert.ok(Math.abs(row.p90 - 25) < 25 * RELATIVE_ERROR, `p90 ${row.p90}`);
		// `count` is a mean per row, as bucketResults reports it
		assert.strictEqual(row.count, 8 / 3);
	});

	it('merges other series of one period into one series: counts sum, means weigh by count, max takes the max', () => {
		const other = newState();
		mergeSeries(
			other,
			stateFromRow({ count: 3, mean: 2, maxBytes: 5, total: 3, ratio: 1 }, histogramOf([{ value: 2, count: 3 }]))
		);
		mergeSeries(
			other,
			stateFromRow({ count: 1, mean: 6, maxBytes: 9, total: 0, ratio: 0 }, histogramOf([{ value: 6, count: 1 }]))
		);
		const row = stateToRow(other, {});
		assert.strictEqual(other.rows, 1);
		assert.strictEqual(row.count, 4);
		assert.strictEqual(row.mean, 3);
		assert.strictEqual(row.maxBytes, 9);
		assert.strictEqual(row.total, 3);
		assert.strictEqual(row.ratio, 3 / 4);
		// three observations at 2 and one at 6
		assertWithinBucketError(row.median, 2, 'median');
		assertWithinBucketError(row.p90, 6, 'p90');
	});

	it('takes the ratio over the rows that carry a count, as bucketResults does, and keeps it through the codec', async () => {
		const rows = [
			{ metric: 'm', count: 0, total: 100 },
			{ metric: 'm', count: 1, total: 10 },
		];
		const state = fold(rows);
		const [expected] = await collect(
			bucketResults(
				rows.map((row, i) => ({ ...row, id: i + 1 })),
				1000,
				true
			)
		);
		assert.strictEqual(expected.ratio, 10);
		assert.strictEqual(stateToRow(state, {}, true, true).ratio, 10);
		const decoded = decodeBlock(encodeBlock({ ids: [1], states: [state] }));
		assert.strictEqual(decoded.row(0, {}).ratio, 10);
		assert.strictEqual(stateToRow(decoded.state(0), {}, true, true).ratio, 10);
	});

	it('sums cumulative series into (other), exact counters included', () => {
		const other = newState();
		mergeSeries(other, stateFromRow({ cumulative: true, count: 10, requests: '9007199254740993', maxDepth: 3 }), 1);
		mergeSeries(other, stateFromRow({ cumulative: true, count: 30, requests: '7', maxDepth: 5 }), 1);
		const row = stateToRow(other, {});
		assert.strictEqual(row.count, 40);
		assert.strictEqual(row.requests, '9007199254741000');
		assert.strictEqual(row.maxDepth, 5);
		assert.strictEqual(other.rows, 1);
	});

	it('takes cumulative series into (other) undivided, whatever number of periods the entry covers', () => {
		const other = newState();
		const cumulative = (count) => stateFromRow({ cumulative: true, count, exactDocs: String(count) });
		mergeSeries(other, cumulative(400), 4);
		const single = decodeBlock(encodeBlock({ ids: [1], states: [other] })).row(0, {});
		assert.strictEqual(single.count, 400);
		assert.strictEqual(single.exactDocs, '400');
		mergeSeries(other, foldState(cumulative(100), cumulative(200)), 4);
		assert.strictEqual(other.rows, 4);
		const row = decodeBlock(encodeBlock({ ids: [1], states: [other] })).row(0, {});
		assert.strictEqual(row.count, 600);
		assert.strictEqual(row.exactDocs, '600');
	});

	for (const periods of [1, 4])
		it(`sums only the amounts of cumulative series over ${periods} period(s)`, () => {
			const other = newState();
			const rows = [
				{ count: 30, total: 60, ratio: 2, mean: 2, median: 1, p90: 10, period: 60000, sampledAt: 2000 },
				{ count: 10, total: 60, ratio: 6, mean: 6, median: 5, p90: 50, period: 60000, sampledAt: 1000 },
			];
			rows[0].observationAgeMilliseconds = 5;
			rows[1].observationAgeMilliseconds = 9;
			for (const row of rows) mergeSeries(other, stateFromRow({ cumulative: true, ...row }), periods);
			assert.deepStrictEqual(decodeBlock(encodeBlock({ ids: [1], states: [other] })).row(0, {}), {
				cumulative: true,
				count: 40,
				total: 120,
				ratio: 3,
				mean: 3,
				median: 2,
				p90: 20,
				period: 60000,
				sampledAt: 2000,
				observationAgeMilliseconds: 9,
			});
		});

	it('takes the largest of full-text ages, bounds and dropped rows, and keeps a value the other series has as null', () => {
		const first = {
			native_queues_ordinarySearch_oldestAgeNanoseconds: '9007199254740993',
			native_phases_search_upperBoundsNanoseconds_0: '1000',
			droppedRows: '3',
			native_operations_search_completed: '5',
			observationAgeMilliseconds: 5,
			native_queues_ordinarySearch_commands: null,
		};
		const second = {
			native_queues_ordinarySearch_oldestAgeNanoseconds: '7',
			native_phases_search_upperBoundsNanoseconds_0: '1000',
			droppedRows: '3',
			native_operations_search_completed: null,
			observationAgeMilliseconds: null,
			native_queues_ordinarySearch_commands: '2',
		};
		for (const rows of [
			[first, second],
			[second, first],
		]) {
			const other = newState();
			for (const row of rows) mergeSeries(other, stateFromRow({ cumulative: true, ...row }), 4);
			assert.deepStrictEqual(decodeBlock(encodeBlock({ ids: [1], states: [other] })).row(0, {}), {
				cumulative: true,
				...first,
				native_queues_ordinarySearch_commands: '2',
			});
		}
	});

	it('takes the percentiles of cumulative series from their merged histograms', () => {
		const other = newState();
		for (const [value, count] of [
			[2, 3],
			[600, 1],
		]) {
			const state = stateFromRow({ cumulative: true, count }, histogramOf([{ value, count }]));
			addPercentileColumns(state);
			mergeSeries(other, state, 4);
		}
		const row = stateToRow(other, {});
		assertWithinBucketError(row.median, 2, 'median');
		assertWithinBucketError(row.p90, 600, 'p90');
	});

	it('takes the newest cumulative row whole', () => {
		const older = stateFromRow({ cumulative: true, sampledAt: 1, requests: '100', count: 1 });
		const newer = stateFromRow({ cumulative: true, sampledAt: 2, requests: '150', count: 1 });
		const state = foldState(foldState(newState(), older), newer);
		const row = stateToRow(state, {});
		assert.strictEqual(row.requests, '150');
		assert.strictEqual(row.sampledAt, 2);
		assert.strictEqual(state.rows, 2);
	});
});
