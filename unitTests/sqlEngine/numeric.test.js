'use strict';

const assert = require('node:assert');
const {
	bigintArithmetic,
	wholeOperand,
	roundBigint,
	sqrtBigint,
	powerOf,
	ratioToNumber,
	ExactSum,
	ExactProduct,
	ExactVariance,
	exactMedian,
	exactMad,
	modeValues,
	multiplyParts,
	newProductParts,
	productOfParts,
	addToParts,
	newSumParts,
	quotientOfParts,
	numberReading,
	textAsNumber,
	textAsNumbers,
	aggregateReading,
	MAX_EXACT_BITS,
} = require('#src/sqlEngine/expressions/numeric');

const B = 2n ** 53n;
const rejects400 = (fn, pattern) =>
	assert.throws(fn, (error) => {
		assert.strictEqual(error.statusCode, 400);
		if (pattern) assert.match(error.message, pattern);
		return true;
	});

describe('BigInt arithmetic kernel', () => {
	describe('operators', () => {
		const operate = (op, a, b) => bigintArithmetic(op, wholeOperand(a, Number), wholeOperand(b, Number));

		it('adds, subtracts, multiplies and takes remainders exactly beyond 2^53', () => {
			assert.strictEqual(operate('+', B, 1), B + 1n);
			assert.strictEqual(operate('-', 1, B + 1n), -B);
			assert.strictEqual(operate('*', B + 1n, 3), 27021597764222979n);
			assert.strictEqual(operate('%', B + 1n, 3), 0n);
			assert.strictEqual(operate('%', -7n, 2), -1n);
		});

		it('divides as integers, truncating toward zero', () => {
			assert.strictEqual(operate('/', 7n, 2), 3n);
			assert.strictEqual(operate('/', -7n, 2), -3n);
			assert.strictEqual(operate('/', 7, -2n), -3n);
			assert.strictEqual(operate('/', 18014398509481987n, 2), 9007199254740993n);
		});

		it('reads a whole number, a boolean, a Date and an integer string in any form as the integer it is', () => {
			assert.strictEqual(operate('+', 10n, 1e20), 100000000000000000010n);
			assert.strictEqual(operate('+', 10n, true), 11n);
			assert.strictEqual(operate('+', 10n, new Date(5)), 15n);
			assert.strictEqual(operate('+', 10n, '9007199254740993'), 9007199254741003n);
			assert.strictEqual(operate('+', 10n, ' 9007199254740993.0 '), 9007199254741003n);
			assert.strictEqual(operate('+', 10n, '9.007199254740993e15'), 9007199254741003n);
			assert.strictEqual(operate('+', 10n, '1e2'), 110n);
			assert.strictEqual(operate('+', 10n, '0x10'), 26n);
		});

		it('refuses a partner that is no whole number, and a zero divisor, with a 400', () => {
			for (const partner of [0.5, Number.NaN, Infinity, '1.5', '', '  ', 'abc', {}, '9007199254740993.5']) {
				rejects400(() => operate('+', 10n, partner), /whole-number operands/);
			}
			rejects400(() => operate('/', 10n, 0), /Division by zero/);
			rejects400(() => operate('%', 10n, '0'), /Division by zero/);
		});

		it('applies the bitwise operators to the integers', () => {
			assert.strictEqual(operate('^', 10n, 1), 11n);
			assert.strictEqual(operate('&', B + 3n, 2), 2n);
			assert.strictEqual(operate('|', B, 1), B + 1n);
			assert.strictEqual(operate('<<', 1n, 60), 2n ** 60n);
			assert.strictEqual(operate('>>', B, 53), 1n);
			assert.strictEqual(operate('<<', 5n, -1), 2n);
			assert.strictEqual(operate('>>', 5n, 2n ** 64n), 0n);
		});

		it(`refuses a result larger than ${MAX_EXACT_BITS} bits before building it`, () => {
			const large = 1n << BigInt(MAX_EXACT_BITS - 1);
			assert.strictEqual(operate('+', large, 1), large + 1n);
			rejects400(() => operate('*', large, large), /larger than/);
			rejects400(() => operate('<<', 1n, 2n ** 40n), /larger than/);
			rejects400(() => operate('>>', 1n, -(2n ** 40n)), /larger than/);
			rejects400(() => operate('+', 1n, '9'.repeat(400000)), /larger than/);
			rejects400(() => operate('+', 1n, '1e400000'), /larger than/);
		});
	});

	describe('functions', () => {
		it('rounds to negative places exactly, ties toward +Infinity as Math.round does', () => {
			assert.strictEqual(roundBigint(B + 1n, 0), B + 1n);
			assert.strictEqual(roundBigint(B + 1n, 2), B + 1n);
			assert.strictEqual(roundBigint(25n, -1), 30n);
			assert.strictEqual(roundBigint(-25n, -1), -20n);
			assert.strictEqual(roundBigint(-26n, -1), -30n);
			assert.strictEqual(roundBigint(9007199254740995n, -1), 9007199254741000n);
			assert.strictEqual(roundBigint(5n, -1), 10n);
			assert.strictEqual(roundBigint(5n, -2), 0n);
			assert.strictEqual(roundBigint(5n, -1000000000), 0n);
			rejects400(() => roundBigint(5n, -1.5), /whole-number/);
			rejects400(() => roundBigint(5n, Number.NaN), /decimal places/);
		});

		it('takes the exact root of a perfect square and the nearest double of any other', () => {
			assert.strictEqual(sqrtBigint(16n), 4n);
			assert.strictEqual(sqrtBigint((B + 1n) ** 2n), B + 1n);
			assert.strictEqual(sqrtBigint(2n), Math.SQRT2);
			// the root lies just above the midpoint 4503599627370497.5, which Math.sqrt(Number(n)) rounds down
			assert.strictEqual(sqrtBigint(20282409603651683934746133397507n), 4503599627370498);
			assert.strictEqual(sqrtBigint(2n ** 1025n), 2 ** 512 * Math.SQRT2);
			assert.ok(Number.isNaN(sqrtBigint(-4n)));
		});

		it('raises a whole base to a whole power exactly, and to a negative one as the nearest double', () => {
			assert.strictEqual(powerOf(2n, 3), 8n);
			assert.strictEqual(powerOf(3, 40n), 12157665459056928801n);
			assert.strictEqual(powerOf(-1n, 2n ** 70n), 1n);
			assert.strictEqual(powerOf(0n, 0), 1n);
			assert.strictEqual(powerOf(2n ** 1024n, -1), 2 ** -1024);
			assert.strictEqual(powerOf(2n, -1075), 0);
			assert.strictEqual(powerOf(-2n, -1), -0.5);
			assert.strictEqual(powerOf(0n, -1), Infinity);
			assert.strictEqual(powerOf(2n, 0.5), Math.SQRT2);
			rejects400(() => powerOf(3n, 10000000), /larger than/);
		});
	});

	describe('ratioToNumber', () => {
		it('rounds a ratio once, ties to even', () => {
			assert.strictEqual(ratioToNumber(7n, 2n), 3.5);
			assert.strictEqual(ratioToNumber(1n, 3n), 1 / 3);
			assert.strictEqual(ratioToNumber(-10n, 4n), -2.5);
			assert.strictEqual(ratioToNumber(10n, -4n), -2.5);
			// 2^52 + 0.5 lies halfway between two doubles
			assert.strictEqual(ratioToNumber(B + 1n, 2n), 4503599627370496);
			assert.strictEqual(ratioToNumber(B + 3n, 2n), 4503599627370498);
			// just above a midpoint, which rounding the numerator first would lose
			assert.strictEqual(ratioToNumber(2n * (B + 1n) + 1n, 4n), 4503599627370497);
			assert.strictEqual(ratioToNumber(0n, 5n), 0);
		});

		it('handles subnormal and overflowing results', () => {
			assert.strictEqual(ratioToNumber(1n, 2n ** 1074n), 5e-324);
			assert.strictEqual(ratioToNumber(1n, 2n ** 1075n), 0);
			assert.strictEqual(ratioToNumber(3n, 2n ** 1075n), 1e-323);
			assert.strictEqual(ratioToNumber(3n, 2n ** 1076n), 5e-324);
			assert.strictEqual(ratioToNumber(1n, 3n * 2n ** 1000n), 2 ** -1000 / 3);
			assert.strictEqual(ratioToNumber(2n ** 1024n, 1n), Infinity);
			assert.strictEqual(ratioToNumber(-(2n ** 1024n), 3n), -((4 / 3) * 2 ** 1022));
		});
	});

	describe('aggregates', () => {
		const sumOf = (values, count = 1) => {
			const sum = new ExactSum();
			for (const value of values) sum.add(value);
			return sum.quotient(count);
		};

		it('sums exactly, including whole numbers that came before the first BigInt', () => {
			assert.strictEqual(sumOf([2 ** 53, 1, -B]), 1n);
			assert.strictEqual(sumOf([B, 0.5, -B]), 0.5);
			assert.strictEqual(sumOf([B + 1n, 0.5, 0.5]), B + 2n);
			assert.strictEqual(sumOf([0n]), 0n);
			assert.strictEqual(sumOf([1n, Infinity]), Infinity);
		});

		it('averages exactly: a BigInt when whole, else the nearest double', () => {
			assert.strictEqual(sumOf([B + 1n, B + 1n], 2), B + 1n);
			assert.strictEqual(sumOf([1n, 2n], 2), 1.5);
			assert.strictEqual(sumOf([B + 1n, B + 2n], 2), 9007199254740994);
			// only the result is bounded: the average of two values at the bound is that value
			const M = (1n << BigInt(MAX_EXACT_BITS)) - 1n;
			assert.strictEqual(sumOf([M, M], 2), M);
			rejects400(() => sumOf([M, M]), /larger than/);
		});

		it('reads every value of a group the same way, wherever its first BigInt comes', () => {
			const partsSum = (values, count) => {
				const parts = newSumParts();
				for (const value of values) addToParts(parts, value);
				return [parts.bigint, quotientOfParts(parts, count ? parts.count : 1)];
			};
			for (const values of [
				['9007199254740993', -(2n ** 53n)],
				[2 ** 53, 1, -B],
				['N/A', 10n, null],
				['2', 10n],
			]) {
				assert.deepStrictEqual(partsSum(values), partsSum(values.slice().reverse()), String(values));
				assert.deepStrictEqual(partsSum(values, true), partsSum(values.slice().reverse(), true), String(values));
			}
			assert.deepStrictEqual(partsSum(['9007199254740993', -(2n ** 53n)]), [true, 1n]);
			assert.deepStrictEqual(partsSum(['N/A', 10n, null], true), [true, 10n]);
			// text that spells a BigInt is read as one, but only a BigInt value makes the group's result exact
			assert.deepStrictEqual(partsSum(['9007199254740993']), [false, 9007199254740993n]);
		});

		it('has one PROD bound in every row order, with a zero winning', () => {
			const partsProduct = (values) => {
				const parts = newProductParts();
				for (const value of values) multiplyParts(parts, value);
				return parts.bigint ? productOfParts(parts) : undefined;
			};
			const both = (values, expected) => {
				assert.strictEqual(partsProduct(values), expected);
				assert.strictEqual(partsProduct(values.slice().reverse()), expected);
			};
			both([2 ** 30, 2 ** 20, 3n], 3n * 2n ** 50n);
			both([0.5, 4n], 2n);
			both([2 ** 30, 2 ** 30, 3n], 3n * 2n ** 60n);
			both([2 ** 600, 2 ** 600, 3n], 3n * 2n ** 1200n);
			both([...Array.from({ length: 35 }, () => 2 ** 30), 3n], 3n * 2n ** 1050n);
			both([2 ** 30, 2 ** 30, 0n], 0n);
			both([1e300, 3, 3n], 9n * BigInt(1e300));
			both([2n ** 2000n, 2 ** -600, 2 ** -600], 2n ** 800n);
			both([-(2 ** 600), 2 ** 600, Infinity, 1n], -Infinity);
			assert.strictEqual(partsProduct([2 ** 30, 2 ** 30]), undefined);
			const large = 1n << BigInt(MAX_EXACT_BITS / 2 + 1);
			rejects400(() => partsProduct([large, large, 1n]), /larger than/);
			rejects400(() => partsProduct([1n, large, large]), /larger than/);
			both([large, large, 0n], 0n);
			both([large, 2 ** 600, large, 0], 0n);
			// the bound is on the whole values' product, before a fraction scales it
			const nearBound = 1n << BigInt(MAX_EXACT_BITS - 52);
			rejects400(() => partsProduct([nearBound, 2 ** 52, 2, 0.25]), /larger than/);
			rejects400(() => partsProduct([2, 2 ** 52, nearBound, 0.25]), /larger than/);
		});

		it('multiplies fractions as numbers, without underflow, and calls a rounded product no exact value', () => {
			const productOf = (values) => {
				const product = new ExactProduct();
				for (const value of values) product.multiply(value);
				return product.product();
			};
			assert.strictEqual(productOf([3n, 1.5, 5e-324]), 2 ** -1072);
			assert.strictEqual(productOf([4n, 0.5, 0.25]), 0.5);
			assert.strictEqual(productOf([4n, 0.5, 0.5]), 1n);
			const rounded = productOf([1n, ...Array.from({ length: 100 }, () => 1.5)]);
			assert.strictEqual(typeof rounded, 'number');
			assert.strictEqual(rounded, 1.5 ** 100);
			assert.strictEqual(productOf([3n, ...Array.from({ length: 1_200_000 }, () => 0.5)]), 0);
			assert.strictEqual(productOf([-3n, ...Array.from({ length: 2_000 }, () => 1.5)]), -Infinity);
		});

		it('multiplies a long product as a tree, not a growing BigInt per row', () => {
			const product = new ExactProduct();
			for (let i = 0; i < 1_000_000; i++) product.multiply(2);
			product.multiply(1n);
			assert.strictEqual(product.product(), 2n ** 1_000_000n);
			const ones = new ExactProduct();
			ones.multiply(1n << 1_048_000n);
			for (let i = 0; i < 1_000_000; i++) ones.multiply(i % 2 ? 1n : -1);
			assert.strictEqual(ones.product(), 1n << 1_048_000n);
		});

		it('takes the variance from n·Σx² − (Σx)² exactly, fractions included', () => {
			const variance = (values, population, root) => {
				const accumulator = new ExactVariance();
				for (const value of values) accumulator.add(value);
				return accumulator.variance(population, root);
			};
			assert.strictEqual(variance([B, B + 1n], false, false), 0.5);
			assert.strictEqual(variance([B, B + 1n], true, false), 0.25);
			assert.strictEqual(variance([B, B + 1n], true, true), 0.5);
			assert.strictEqual(variance([100000001, 100000001n], false, false), 0n);
			assert.strictEqual(variance([B, B + 2n], false, false), 2n);
			assert.strictEqual(variance([B, B + 2n, B + 4n], false, true), 2n);
			assert.strictEqual(variance([B, B + 2n, B + 4n], true, false), 8 / 3);
			assert.strictEqual(variance([B], false, false), 0);
			for (const [values, expected] of [
				[[1n, 1 + 2 ** -52], 2 ** -106],
				[[2n ** 51n, 2 ** 51 + 0.5], 0.0625],
				[[1n, 2.5], 0.5625],
				[[1n, 1e-300, 2.5], variance([1, 1e-300, 2.5], true, false)],
			]) {
				assert.strictEqual(variance(values, true, false), expected);
				assert.strictEqual(variance(values.slice().reverse(), true, false), expected);
			}
		});

		it('takes the median and MAD exactly', () => {
			assert.strictEqual(exactMedian([B + 1n, B + 3n, 100n]), B + 1n);
			assert.strictEqual(exactMedian([1n, 2n]), 1.5);
			assert.strictEqual(exactMedian([1n, 3]), 2n);
			assert.strictEqual(exactMedian([1n, 3, 4]), 3n);
			assert.strictEqual(exactMedian([1n, 2.5, 4]), 2.5);
			assert.strictEqual(exactMedian([10n, B + 1n]), 4503599627370502);
			assert.ok(Number.isNaN(exactMedian([1n, Number.NaN])));
			assert.strictEqual(exactMad([B - 10n, B, B + 1n, B + 1n]), 0.5);
			const C = 2n ** 60n;
			assert.strictEqual(exactMad([C, C + 1n, C + 2n, C + 3n]), 1n);
		});

		it('reads text in a group with no BigInt as the number it spells', () => {
			const READINGS = [
				['2', 2],
				[' 2 ', 2],
				['+2', 2],
				['2.50', 2.5],
				['1e3', 1000],
				['0x10', 16],
				['0b11', 3],
				['', 0],
				['  ', 0],
				['-0', -0],
				['Infinity', Infinity],
				['-Infinity', -Infinity],
				['1e309', Infinity],
				['9007199254740993', 9007199254740992],
				['x', NaN],
				['2x', NaN],
				['1,000', NaN],
				['NaN', NaN],
			];
			for (const [text, expected] of READINGS) {
				assert.ok(Object.is(numberReading(text), expected), `numberReading(${JSON.stringify(text)})`);
				assert.ok(
					Object.is(textAsNumber(text), Number.isNaN(expected) ? null : expected),
					`textAsNumber(${JSON.stringify(text)})`
				);
				// the reading beside a BigInt is the same number, exact where a double is not (and unsigned at zero)
				const exact = aggregateReading(text);
				assert.ok(Object.is(Number(exact) + 0, expected + 0), `aggregateReading(${JSON.stringify(text)})`);
			}
			assert.strictEqual(aggregateReading('9007199254740993'), 9007199254740993n);
		});

		it('reads text beside a BigInt exactly, as a number while a double holds every digit', () => {
			const EXACT = [
				['42', 42],
				['-7', -7],
				['1.5', 1.5],
				['0', 0],
				['-0', 0],
				['-0.0', 0],
				['-1e-400', -0],
				['9007199254740991', 9007199254740991],
				['9007199254740992', 9007199254740992n],
				['-9007199254740993', -9007199254740993n],
				['9007199254740993.0', 9007199254740993n],
				['9007199254740992.5', 9007199254740992],
				['0x20000000000001', 9007199254740993n],
				['1e21', 10n ** 21n],
			];
			for (const [text, expected] of EXACT) {
				assert.ok(Object.is(aggregateReading(text), expected), `aggregateReading(${JSON.stringify(text)})`);
			}
		});

		it('leaves a value that is not text as it is', () => {
			const date = new Date(0);
			const list = [1];
			for (const value of [1, -0, NaN, true, null, undefined, 5n, date, list]) {
				assert.ok(Object.is(textAsNumber(value), value));
			}
			assert.deepStrictEqual(textAsNumbers([1, '2', 'x', true, date, list, '']), [1, 2, true, date, list, 0]);
			assert.deepStrictEqual(textAsNumbers(['x', 'y']), []);
		});

		it("returns MODE's every most frequent value, a BigInt and a number of one value as one", () => {
			assert.deepStrictEqual(modeValues([1n, 1, 2n, 3]), [1]);
			assert.deepStrictEqual(modeValues([1n, 2n]), [1n, 2n]);
			assert.throws(() => modeValues([1n, Number.NaN]), /NaN/);
		});
	});
});
