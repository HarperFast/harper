'use strict';

const assert = require('assert');
const statistics = require('#js/utility/functions/sql/statistics');

const { mad, mean, median, mode, prod } = statistics;

describe('legacy SQL statistics', function () {
	it('computes each aggregate over numbers', function () {
		assert.strictEqual(mean([2, 4, 4, 7]), 4.25);
		assert.strictEqual(mean([0.1, 0.2, 0.3]), 0.20000000000000004);
		assert.strictEqual(median([7, 2, 4]), 4);
		assert.strictEqual(median([7, 2, 4, 4]), 4);
		assert.strictEqual(median([3, 1, 3, 1, 2, 10]), 2.5);
		assert.strictEqual(mad([0, 3, 6, 9, 12]), 3);
		assert.strictEqual(mad([3, 1, 3, 1, 2]), 1);
		assert.strictEqual(prod([2, 4, 4, 7]), 224);
		assert.deepStrictEqual(mode([1, 2, 2, 3, 3, 3]), [3]);
	});

	it('leaves the values in the order they were given', function () {
		for (const name of ['mad', 'mean', 'median', 'mode', 'prod']) {
			const values = [9, 1, 5, 3];
			statistics[name](values);
			assert.deepStrictEqual(values, [9, 1, 5, 3], name);
		}
	});

	it('returns every value that ties for the mode, in the order each reached the count', function () {
		assert.deepStrictEqual(mode([3, 1, 3, 1, 2]), [3, 1]);
		assert.deepStrictEqual(mode([4, -5, 0, 1, -4, 0, 4, -3, -3]), [0, 4, -3]);
		assert.deepStrictEqual(mode([0.6, 1.3]), [0.6, 1.3]);
	});

	it('counts a number and its text as one value in the mode', function () {
		assert.deepStrictEqual(mode([1, '1', 2]), ['1']);
		assert.deepStrictEqual(mode([true, 2, 5]), [true, 2, 5]);
	});

	it('counts a string that names an Object.prototype member in the mode', function () {
		assert.deepStrictEqual(mode(['toString', 'toString', 'a']), ['toString']);
		assert.deepStrictEqual(mode(['__proto__', 'a', '__proto__']), ['__proto__']);
	});

	it('gives the same MEDIAN and MAD for values within 1e-12 of each other on every call', function () {
		const values = [1.5, 2.3, 0.4, 2.1, 1.1, 1.3, 1.5, 2.2, 0.8, 1.4, 1.9, 0.4];
		for (let i = 0; i < 200; i++) {
			assert.strictEqual(mad(values), 0.5499999999999999);
			assert.strictEqual(median([1, 1 + 2e-13, 1 + 4e-13]), 1 + 2e-13);
		}
	});

	it('reads a boolean as 0 or 1 and a string as a number', function () {
		assert.strictEqual(mean(['1', '2', '4']), 2.3333333333333335);
		assert.strictEqual(mean(['', ' 3 ']), 1.5);
		assert.strictEqual(mean(['0x10', '2']), 9);
		assert.strictEqual(mean([true, false, true]), 0.6666666666666666);
		assert.strictEqual(mean([true]), 1);
		assert.strictEqual(median(['1e3', '2']), 501);
		assert.strictEqual(median([true, 2, 5]), 2);
		assert.strictEqual(median(['5']), 5);
		assert.strictEqual(mad([1, '2', 3]), 1);
		assert.strictEqual(prod([1, '2', 3]), 6);
		assert.strictEqual(prod([true, 2, 5]), 10);
	});

	it('returns a single PROD value as it is, reading a string as a number', function () {
		assert.strictEqual(prod([true]), true);
		assert.strictEqual(prod([5n]), 5n);
		assert.strictEqual(prod(['5']), 5);
		assert.throws(() => prod(['abc']), { name: 'SyntaxError', message: 'String "abc" is no valid number' });
	});

	it('flattens nested arrays', function () {
		assert.strictEqual(mean([1, [2, [3, 10]]]), 4);
		assert.strictEqual(
			median([
				[1, 2],
				[3, 9],
			]),
			2.5
		);
		assert.strictEqual(
			mad([
				[1, 2],
				[3, 9],
			]),
			1
		);
		assert.strictEqual(
			prod([
				[1, 2],
				[3, 9],
			]),
			54
		);
		assert.deepStrictEqual(
			mode([
				[1, 2],
				[3, 9],
			]),
			[1, 2, 3, 9]
		);
	});

	it('follows IEEE arithmetic for NaN, infinities and negative zero', function () {
		for (const name of ['mean', 'median', 'mad', 'prod']) {
			assert.ok(Number.isNaN(statistics[name]([1, NaN, 3])), name);
			assert.ok(Number.isNaN(statistics[name]([NaN, 1, 2, 3])), name);
		}
		assert.strictEqual(mean([1, Infinity, 3]), Infinity);
		assert.strictEqual(median([1, Infinity, 3]), 3);
		assert.strictEqual(mad([1, Infinity, 3]), 2);
		assert.ok(Number.isNaN(median([-Infinity, Infinity])));
		assert.ok(Object.is(prod([-0, 0]), -0));
		assert.throws(() => mode([1, NaN, 3]), /containing NaN values/);
	});

	it('refuses a string that is not a number', function () {
		for (const name of ['mean', 'median', 'mad', 'prod']) {
			assert.throws(() => statistics[name](['a', 'b']), { name: 'Error', message: 'Cannot convert "a" to a number' });
		}
		assert.deepStrictEqual(mode(['a', 'b']), ['a', 'b']);
	});

	it('refuses a value that is not a number, boolean or string', function () {
		for (const values of [[1, 2n], [new Date(0), new Date(5)], [{ a: 1 }, { a: 1 }], [[1, null]], [1, undefined]]) {
			for (const name of ['mean', 'median', 'mad', 'prod']) {
				assert.throws(() => statistics[name](values), TypeError, name);
			}
		}
		for (const values of [[1, 2n], [new Date(0)], [{ a: 1 }]]) assert.throws(() => mode(values), TypeError);
		assert.deepStrictEqual(mode([[1, null]]), [1, null]);
	});

	it('refuses values that flatten to nothing', function () {
		for (const name of ['mad', 'mean', 'median', 'mode', 'prod']) {
			assert.throws(() => statistics[name]([[]]), /empty array/, name);
		}
	});
});
