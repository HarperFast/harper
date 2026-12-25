'use strict';

const assert = require('node:assert');
// installs the BigInt.prototype.toJSON that throws, as a running server has
require('#src/server/serverHelpers/JSONStream');
const {
	compareBigintToText,
	compareNumeric,
	compareValues,
	dateTextEpoch,
	looseEquals,
	readText,
	strictEquals,
	textOf,
	textReader,
	valueKey,
} = require('#src/sqlEngine/expressions/values');

const TWO_53 = 9007199254740992n;
const sign = (order) => (Number.isNaN(order) ? NaN : order < 0 ? -1 : order > 0 ? 1 : 0);
const show = (value) =>
	typeof value === 'bigint' ? `${value}n` : typeof value === 'string' ? JSON.stringify(value) : String(value);

describe('sqlEngine value comparison and keys', () => {
	describe('a bigint reads as the number of the same value', () => {
		const BIGINTS = [0n, 1n, -1n, 9n, 50n, 100n, -100n, 9007199254740991n];
		const OTHERS = [
			0,
			-0,
			1,
			9,
			9.5,
			50,
			100,
			-100.5,
			1e21,
			Infinity,
			-Infinity,
			NaN,
			'',
			'   ',
			'0',
			'9',
			' 50 ',
			'100',
			'1e2',
			'100.0',
			'-100',
			'x',
			'9x',
			true,
			false,
			new Date(50),
			{},
			[],
			[9],
		];

		it('in every order comparison', () => {
			for (const big of BIGINTS) {
				for (const other of [...OTHERS, ...BIGINTS]) {
					const asNumber = typeof other === 'bigint' ? Number(other) : other;
					const label = `${show(big)} against ${show(other)}`;
					assert.deepStrictEqual(sign(compareValues(big, other)), sign(compareValues(Number(big), asNumber)), label);
					assert.deepStrictEqual(sign(compareValues(other, big)), sign(compareValues(asNumber, Number(big))), label);
				}
			}
		});

		it('in every equality', () => {
			for (const big of BIGINTS) {
				for (const other of [...OTHERS, ...BIGINTS]) {
					const asNumber = typeof other === 'bigint' ? Number(other) : other;
					const label = `${show(big)} = ${show(other)}`;
					assert.strictEqual(looseEquals(big, other), looseEquals(Number(big), asNumber), label);
					assert.strictEqual(looseEquals(other, big), looseEquals(asNumber, Number(big)), label);
				}
			}
		});

		it('leaves a comparison without a bigint as it was', () => {
			assert.strictEqual(compareValues(5, 3), 2);
			assert.strictEqual(compareValues(Infinity, Infinity), 0);
			assert.ok(Number.isNaN(compareValues(NaN, 1)));
			assert.strictEqual(compareValues('10', 9), 1);
			assert.strictEqual(compareValues('', 0), 1);
			assert.strictEqual(compareValues(true, ''), -1);
			assert.strictEqual(compareValues(new Date(5), 10), -1);
			assert.strictEqual(looseEquals(9007199254740992, '9007199254740993'), true);
			assert.strictEqual(looseEquals(1, true), false);
		});
	});

	describe('beyond 2^53', () => {
		const ORDER = [
			[TWO_53 + 1n, TWO_53, 1],
			[TWO_53 + 1n, Number(TWO_53), 1],
			[TWO_53, Number(TWO_53), 0],
			[TWO_53 - 1n, Number(TWO_53), -1],
			[-TWO_53 - 1n, -Number(TWO_53), -1],
			[10000000000000000n, 1e16, 0],
			[10n ** 21n, 1e21, 0],
			[10n ** 21n + 1n, 1e21, 1],
			[5n, 5.5, -1],
			[6n, 5.5, 1],
			[10n ** 400n, Infinity, -1],
			[-(10n ** 400n), -Infinity, 1],
			[10n ** 400n, Number.MAX_VALUE, 1],
			[1n, NaN, NaN],
			[TWO_53, '9007199254740993', -1],
			[TWO_53 + 1n, '9007199254740993', 0],
			[TWO_53 + 1n, '+9007199254740993', 0],
			[TWO_53 + 1n, ' 9007199254740993\n', 0],
			[-TWO_53 - 1n, '-9007199254740993', 0],
			[TWO_53 + 1n, '0x20000000000001', 0],
			[TWO_53 + 1n, '0b100000000000000000000000000000000000000000000000000001', 0],
			[TWO_53 + 2n, '9007199254740993', 1],
			[10n ** 30n, '1e30', 0],
			[10n ** 30n + 1n, '1e30', 1],
			[10n ** 30n, '1.0e+30', 0],
			[TWO_53 + 1n, '9007199254740993.0', 0],
			[TWO_53 + 1n, '9007199254740993.', 0],
			[TWO_53 + 1n, ' 9.007199254740993e15 ', 0],
			[TWO_53 + 1n, '90071992547409930E-1', 0],
			[TWO_53, '9007199254740993.0', -1],
			[TWO_53 + 1n, '9007199254740993.5', -1],
			[TWO_53 + 2n, '9007199254740993.5', 1],
			[TWO_53 + 1n, '9007199254740992.5', 1],
			[-TWO_53 - 1n, '-9007199254740993.0', 0],
			[-TWO_53 - 1n, '-9007199254740993.5', 1],
			[-TWO_53 - 2n, '-9007199254740993.5', -1],
			[-TWO_53 - 1n, '-9007199254740992.5', -1],
			[10n ** 400n, `1${'0'.repeat(400)}`, 0],
			[10n ** 400n, '1e400', 0],
			[10n ** 400n - 1n, '1e400', -1],
			[10n ** 500n, `1${'0'.repeat(400)}`, 1],
			[10n ** 300n, 'Infinity', -1],
			[-(10n ** 300n), '-Infinity', 1],
			[10n ** 300n, '1e999999999', -1],
			[10n ** 401n, '1e401', 0],
			[10n ** 401n + 1n, '1e401', 1],
			[10n ** 401n - 1n, '1e401', -1],
			[10n ** 500n, '1e401', 1],
			[12n * 10n ** 450n, '1.2e451', 0],
			[12n * 10n ** 450n, '0.0012E+454', 0],
			[12n * 10n ** 450n + 1n, '1.2e451', 1],
			[13n * 10n ** 450n, '1.2e451', 1],
			[99n * 10n ** 449n, '1.2e451', -1],
			[-(10n ** 401n), '-1e401', 0],
			[-(10n ** 401n) - 1n, '-1e401', -1],
			[-(10n ** 500n), '-1e401', -1],
			[-(10n ** 400n), '-1e401', 1],
			[10n ** 500n, '-1e401', 1],
			[-(10n ** 500n), '1e401', -1],
			[0n, '-1e401', 1],
			[10n ** 600n, '1e999999999', -1],
			[5n, '1.5', 1],
			[5n, 'x', -1],
			[5n, '', -1],
			[5n, '-0x10', -1],
		];
		for (const [left, right, expected] of ORDER) {
			it(`${show(left)} against ${show(right)} orders ${expected}`, () => {
				assert.deepStrictEqual(sign(compareValues(left, right)), expected);
				assert.deepStrictEqual(sign(compareValues(right, left)), sign(-expected));
				if (typeof right !== 'string') {
					assert.deepStrictEqual(sign(compareNumeric(left, right)), expected);
					assert.strictEqual(strictEquals(left, right), expected === 0);
					assert.strictEqual(strictEquals(right, left), expected === 0);
				}
				if (right !== 'x' && right !== '' && right !== '-0x10') {
					assert.strictEqual(looseEquals(left, right), expected === 0);
					assert.strictEqual(looseEquals(right, left), expected === 0);
				}
			});
		}

		it('a string that is no number equals no bigint', () => {
			for (const text of ['x', '', '   ', '-0x10', '1_000', '5n']) {
				assert.strictEqual(looseEquals(0n, text), false, show(text));
				assert.strictEqual(looseEquals(text, 5n), false, show(text));
			}
		});

		it('a bigint equals no boolean, Date or NULL, as a number does not', () => {
			for (const [big, other] of [
				[0n, false],
				[1n, true],
				[0n, new Date(0)],
				[0n, null],
				[0n, undefined],
			]) {
				assert.strictEqual(looseEquals(big, other), false, show(other));
				assert.strictEqual(looseEquals(other, big), false, show(other));
				assert.strictEqual(strictEquals(big, other), false, show(other));
			}
		});

		it('NULLIF equality stays strict between a bigint and a string', () => {
			assert.strictEqual(strictEquals(100n, 100), true);
			assert.strictEqual(strictEquals(100, 100n), true);
			assert.strictEqual(strictEquals(100n, '100'), false);
			assert.strictEqual(strictEquals(100, '100'), false);
			assert.strictEqual(strictEquals(NaN, NaN), false);
		});

		it('reads a string exactly below 2^53 too, where its double can be another number', () => {
			const EXACT = [
				[4n, '4.0000000000000000001', -1],
				[5n, '4.0000000000000000001', 1],
				[4n, '4.0', 0],
				[4n, '4.5', -1],
				// the double this string reads as is 1700000000000001
				[1700000000000001n, '1700000000000000.9', 1],
				[1700000000000000n, '1700000000000000.9', -1],
				[9007199254740991n, '9007199254740991', 0],
				[0n, '1e-999999999', -1],
				[0n, '-1e-999999999', 1],
				[0n, '0e-999999999', 0],
				[0n, '0.000', 0],
				[0n, '-0', 0],
				[1n, '0.99999', 1],
				[0n, '-0.5', 1],
				[-1n, '-0.5', -1],
				[5n, '.5e1', 0],
				[5n, '5.', 0],
			];
			for (const [big, text, expected] of EXACT) {
				assert.deepStrictEqual(sign(compareValues(big, text)), expected, `${big}n against ${text}`);
				assert.deepStrictEqual(sign(compareValues(text, big)), sign(-expected), `${text} against ${big}n`);
				assert.strictEqual(looseEquals(big, text), expected === 0, `${big}n = ${text}`);
				assert.strictEqual(looseEquals(text, big), expected === 0, `${text} = ${big}n`);
			}
			assert.ok(Number.isNaN(compareBigintToText(4n, readText('x'))));
			assert.strictEqual(compareBigintToText(4n, readText('')), 1);
		});

		it('gives a reader that keeps its last reading the result of reading the string each time', () => {
			const TEXTS = [
				'9007199254740993',
				'9007199254740993.5',
				'1e30',
				'1e401',
				' 100 ',
				'',
				'  ',
				'x',
				'Infinity',
				'0x10',
			];
			const BIGS = [0n, 16n, 100n, TWO_53 + 1n, 10n ** 30n, 10n ** 401n];
			const read = textReader();
			for (const text of [...TEXTS, ...TEXTS.reverse(), TEXTS[0], TEXTS[0]]) {
				for (const big of BIGS) {
					assert.deepStrictEqual(compareValues(big, text, read, read), compareValues(big, text));
					assert.deepStrictEqual(compareValues(text, big, read, read), compareValues(text, big));
					assert.strictEqual(looseEquals(big, text, read, read), looseEquals(big, text));
					assert.strictEqual(looseEquals(text, big, read, read), looseEquals(text, big));
				}
			}
			assert.strictEqual(read('12'), read('12'));
			assert.notStrictEqual(read('12'), readText('12'));
			assert.strictEqual(read('13').text, '13');
		});

		it('reads a padded or very long bound in time linear in its length', () => {
			const started = process.hrtime.bigint();
			const padding = ' '.repeat(200000);
			assert.strictEqual(compareValues(5n, `${padding}Infinity`), -1);
			assert.strictEqual(compareValues(5n, `${padding}-Infinity${padding}`), 1);
			assert.strictEqual(compareValues(5n, `${padding}6${padding}`), -1);
			assert.strictEqual(compareValues(5n, `${'0'.repeat(200000)}6`), -1);
			assert.strictEqual(compareValues(5n, `6.${'0'.repeat(200000)}`), -1);
			assert.strictEqual(compareValues(5n, `${padding}x`), -1);
			assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 5000);
		});

		it('reads each of many distinct strings', () => {
			for (let pass = 0; pass < 3; pass++) {
				for (let i = 0n; i < 40n; i++) {
					const value = TWO_53 + 1n + 2n * i;
					assert.strictEqual(compareValues(value, String(value)), 0);
					assert.strictEqual(compareValues(value, `${value + 1n}.0`), -1);
					assert.strictEqual(compareValues(value, `${value - 1n}`), 1);
				}
			}
		});

		it('reads each string it is given, whichever it read last', () => {
			const texts = ['9007199254740993', '9007199254740994.0', '9007199254740993', '1e30', '9007199254740993'];
			const expected = [0, -1, 0, -1, 0];
			for (let pass = 0; pass < 2; pass++) {
				texts.forEach((text, i) => {
					assert.strictEqual(compareValues(TWO_53 + 1n, text), expected[i], text);
					assert.strictEqual(looseEquals(TWO_53 + 1n, text), expected[i] === 0, text);
				});
			}
		});
	});

	describe('operators keep their own rule for a number', () => {
		const { functionRegistry } = require('#src/sqlEngine/functions/registry');
		const { registerAggregateFunctions } = require('#src/sqlEngine/functions/aggregates');
		const { physicalSort } = require('#src/sqlEngine/physical/PhysicalSort');
		const MIXED = [
			9n,
			50n,
			'100',
			7,
			null,
			'x',
			true,
			100n,
			'',
			6.5,
			new Date(8),
			'9',
			-1n,
			10n ** 21n,
			'15',
			2n ** 70n,
			NaN,
		];
		const asNumbers = (values) => values.map((value) => (typeof value === 'bigint' ? Number(value) : value));
		const fold = (name, values) => {
			const accumulator = functionRegistry.lookup(name).impl.factory();
			for (const value of values) accumulator.step(value);
			return accumulator.finalize();
		};
		const sorted = async (values, descending = false) => {
			const child = {
				schema: [],
				async *execute() {
					for (let i = 0; i < values.length; i++) yield { i, v: values[i] };
				},
			};
			const order = [];
			const sort = physicalSort(child, [{ expr: { kind: 'column', name: 'v' }, descending }]);
			for await (const row of sort.execute({})) order.push(row.i);
			return order;
		};

		before(registerAggregateFunctions);

		it('MIN and MAX pick the value they would pick among the same numbers', () => {
			for (const left of MIXED) {
				for (const right of MIXED) {
					if (left == null || right == null) continue;
					for (const name of ['min', 'max']) {
						const picked = fold(name, [left, right]);
						const [numberLeft, numberRight] = asNumbers([left, right]);
						const expected = Object.is(fold(name, [numberLeft, numberRight]), numberLeft) ? left : right;
						assert.ok(Object.is(picked, expected), `${name}(${show(left)}, ${show(right)}) picked ${show(picked)}`);
					}
				}
			}
		});

		it('MIN and MAX are exact beyond 2^53, whichever value comes first', () => {
			const ASCENDING = [
				[TWO_53, TWO_53 + 1n],
				[Number(TWO_53), TWO_53 + 1n],
				[TWO_53 + 1n, TWO_53 + 2n],
				[TWO_53 + 1n, Number(TWO_53) + 2],
				['9007199254740992', TWO_53 + 1n],
				[TWO_53 + 1n, '9007199254740994'],
				[-TWO_53 - 1n, -Number(TWO_53)],
				[10n ** 400n, 10n ** 400n + 1n],
			];
			for (const [low, high] of ASCENDING) {
				for (const values of [
					[low, high],
					[high, low],
				]) {
					assert.strictEqual(fold('min', values), low, `MIN of ${values.map(show)}`);
					assert.strictEqual(fold('max', values), high, `MAX of ${values.map(show)}`);
				}
			}
		});

		it('ORDER BY places a bigint where it would place the same number', async () => {
			for (const descending of [false, true]) {
				assert.deepStrictEqual(await sorted(MIXED, descending), await sorted(asNumbers(MIXED), descending));
			}
			const rotated = [...MIXED.slice(5), ...MIXED.slice(0, 5)];
			assert.deepStrictEqual(await sorted(rotated), await sorted(asNumbers(rotated)));
		});

		it('ORDER BY is exact beyond 2^53', async () => {
			const values = [TWO_53 + 2n, Number(TWO_53), TWO_53 + 1n, 5, 10n ** 30n, -(10n ** 30n), 1e30, null];
			assert.deepStrictEqual(await sorted(values), [7, 5, 3, 1, 2, 0, 4, 6]);
			assert.deepStrictEqual(await sorted(values, true), [6, 4, 0, 2, 1, 3, 5, 7]);
		});

		it('a bigint prints as the number equal to it where an operator falls back to text', () => {
			for (const big of [0n, -5n, TWO_53, 10n ** 21n, 2n ** 70n, 2n ** 1023n]) {
				assert.strictEqual(textOf(big), String(Number(big)));
			}
			assert.strictEqual(textOf(TWO_53 + 1n), '9007199254740993');
			assert.strictEqual(textOf(10n ** 21n + 1n), '1000000000000000000001');
			assert.strictEqual(textOf('x'), 'x');
			assert.strictEqual(textOf({ a: 1 }), '[object Object]');
			assert.strictEqual(textOf({ toString: null }), '[object Object]');
			assert.strictEqual(textOf(['a', 'b']), 'a,b');
			assert.strictEqual(textOf(1e21), '1e+21');
			assert.strictEqual(sign(compareValues(10n ** 21n, {})), sign(compareValues(1e21, {})));
		});

		it('MODE and DISTINCT_ARRAY count a bigint with the number of the same value', () => {
			assert.strictEqual(fold('mode', [1, '1', 2n, 2, '1', 2n]), 2n);
			assert.strictEqual(fold('mode', [TWO_53, TWO_53 + 1n, TWO_53 + 1n, Number(TWO_53), TWO_53]), TWO_53);
			const distinctArray = functionRegistry.lookup('distinct_array').impl;
			assert.deepStrictEqual(
				distinctArray([[1n, 1, 2n, '1', [1n], [1], { a: 2n }, { a: 2 }, undefined, null, TWO_53 + 1n, TWO_53]]),
				[1n, 2n, '1', [1n], { a: 2n }, undefined, null, TWO_53 + 1n, TWO_53]
			);
		});
	});

	describe('valueKey', () => {
		function Shape() {
			this.own = 1;
		}
		Shape.prototype.inherited = 2;
		const shared = { a: 1 };
		const sparse = [1, 2, 3];
		delete sparse[1];
		const CORPUS = [
			0,
			-0,
			1,
			-1.5,
			1e21,
			1e-7,
			123456789012345680000,
			Number.MAX_SAFE_INTEGER,
			NaN,
			Infinity,
			-Infinity,
			'',
			'100',
			'a"b\\c\n \ud800',
			true,
			false,
			null,
			[],
			{},
			[1, 'a', null, undefined, () => 1, Symbol('s'), [2, [3]]],
			{ 'a': 1, 'b': undefined, 'c': () => 1, 'd': { e: [null, NaN] }, 'key "quoted"': 2 },
			sparse,
			[shared, shared],
			{ x: shared, y: { z: shared } },
			new Date(0),
			new Date(NaN),
			[new Date(86400000)],
			{ toJSON: () => 5 },
			{ toJSON: (property) => `at ${property}` },
			[{ toJSON: (property) => `at ${property}` }],
			{ nested: { toJSON: (property) => `at ${property}` } },
			{
				toJSON() {
					return { toJSON: () => 'never called', kept: true };
				},
			},
			Buffer.from('ab'),
			new Uint8Array([1, 2]),
			new Float32Array([1.5, 2]),
			new Map([[1, 2]]),
			new Set([1]),
			new Shape(),
			Object.create({ inherited: 1 }),
			Object.create(null),
			new Number(4),
			new String('boxed'),
			new Boolean(false),
			[new Number(NaN)],
			/pattern/g,
			new Error('message'),
			{ id: 1, when: new Date(5), name: 'flat' },
			[new Date(5), new Date(NaN), 1],
			{ when: Object.assign(new Date(5), { toJSON: () => 'renamed' }) },
			{ id: 1, bytes: Buffer.from('ab'), view: new Uint8Array([1, 2]), floats: new Float64Array([1.5]) },
			[Buffer.alloc(0), new DataView(new ArrayBuffer(2))],
			{ bytes: Object.assign(Buffer.from('ab'), { toJSON: () => 'renamed' }) },
			{ toJSON: 5, kept: 1 },
			{ fn: Object.assign(() => 1, { toJSON: () => 'a function' }), plain: () => 2 },
			[Object.assign(() => 1, { toJSON: () => ({ nested: [1] }) })],
			{ fn: Object.assign(() => 1, { toJSON: () => () => 3 }) },
			[{ toJSON: null }],
			Object.assign(new String('boxed'), { toString: () => 'renamed' }),
			Object.assign(new Number(4), { valueOf: () => 5 }),
			Object.assign([1, 2], { toJSON: () => 'an array' }),
			Object.assign([1, { nested: [2] }], { extra: true }),
			{ list: [1, 'a', null], map: { a: true, b: undefined }, when: new Date(1) },
			[[], {}, [[]], [{}], { a: [] }],
			...(JSON.rawJSON
				? [
						JSON.rawJSON('42'),
						{ toJSON: () => JSON.rawJSON('"raw"') },
						[JSON.rawJSON('1e3')],
						{ raw: JSON.rawJSON('null') },
					]
				: []),
		];

		it('is JSON.stringify for every value that serializes', () => {
			for (const value of CORPUS) {
				assert.strictEqual(valueKey(value), JSON.stringify(value), require('node:util').inspect(value));
			}
		});

		it('keeps a top-level value JSON.stringify drops apart from every key', () => {
			for (const value of [undefined, () => 1, Symbol('s')]) assert.strictEqual(valueKey(value), 'undefined');
			assert.notStrictEqual(valueKey(undefined), valueKey(null));
			assert.notStrictEqual(valueKey(undefined), valueKey('undefined'));
		});

		const SAME = [
			[100n, 100],
			[0n, 0],
			[0n, -0],
			[-5n, -5],
			[9007199254740991n, 9007199254740991],
			[TWO_53, Number(TWO_53)],
			[10000000000000000n, 1e16],
			[10n ** 21n, 1e21],
			[2n ** 70n, 2 ** 70],
			[2n ** 1023n, 2 ** 1023],
			[
				[100n, 'a'],
				[100, 'a'],
			],
			[
				{ id: 1, big: 100n },
				{ id: 1, big: 100 },
			],
			[{ list: [1n, { deep: 2n }] }, { list: [1, { deep: 2 }] }],
			[
				{ flat: [1, 2], big: 1n, when: new Date(5) },
				{ flat: [1, 2], big: 1, when: new Date(5) },
			],
			[
				{ id: 1n, when: new Date(5), gone: new Date(NaN) },
				{ id: 1, when: new Date(5), gone: new Date(NaN) },
			],
			[
				[new Date(5), 2n, 'x'],
				[new Date(5), 2, 'x'],
			],
			[
				[[1, 'a'], [2n]],
				[[1, 'a'], [2]],
			],
			[Object(100n), 100],
			[
				{ id: 1n, bytes: Buffer.from('ab'), view: new Uint8Array([1, 2]) },
				{ id: 1, bytes: Buffer.from('ab'), view: new Uint8Array([1, 2]) },
			],
			[new BigInt64Array([1n, 2n]), { 0: 1, 1: 2 }],
		];
		for (const [left, right] of SAME) {
			it(`${require('node:util').inspect(left)} keys as ${require('node:util').inspect(right)}`, () => {
				assert.strictEqual(valueKey(left), valueKey(right));
				assert.strictEqual(valueKey(right), JSON.stringify(right));
			});
		}

		const DISTINCT = [
			[100n, '100'],
			[100n, 101n],
			[100n, 100.5],
			[TWO_53 + 1n, TWO_53],
			[TWO_53 + 1n, Number(TWO_53)],
			[TWO_53 + 1n, '9007199254740993'],
			[TWO_53 + 1n, '9007199254740993n'],
			// String() prints these digits for a double that holds 123456789012345683968
			[123456789012345680000n, 123456789012345680000],
			[123456789012345683968n + 1n, 123456789012345680000],
			[10n ** 21n + 1n, 1e21],
			[10n ** 400n, Infinity],
			[10n ** 400n, null],
			[10n ** 400n, 10n ** 400n + 1n],
			[-(10n ** 400n), -Infinity],
			[[1n, 2n], [12n]],
			[[1n, 2n], ['1,2']],
			[0n, null],
			[0n, false],
			[1n, true],
		];
		for (const [left, right] of DISTINCT) {
			it(`${require('node:util').inspect(left)} and ${require('node:util').inspect(right)} have different keys`, () => {
				assert.notStrictEqual(valueKey(left), valueKey(right));
			});
		}

		it('keys the double that holds a bigint exactly, and no other', () => {
			assert.strictEqual(valueKey(123456789012345683968n), valueKey(123456789012345680000));
			assert.strictEqual(valueKey(123456789012345683968n), '123456789012345680000');
			assert.strictEqual(valueKey(123456789012345680000n), '123456789012345680000n');
		});

		it('throws a TypeError on a circular value and on nothing else it revisits', () => {
			const holder = { name: 'holder', big: 1n };
			holder.fn = Object.assign(() => 1, { toJSON: () => holder });
			assert.throws(() => valueKey(holder), TypeError);
			assert.throws(() => valueKey([1n, holder.fn]), TypeError);
			const cycle = { name: 'loop', big: 1n };
			cycle.self = cycle;
			const deep = { list: [{ big: 1n }] };
			deep.list[0].back = deep;
			assert.throws(() => valueKey(cycle), TypeError);
			assert.throws(() => valueKey([cycle]), TypeError);
			assert.throws(() => valueKey(deep), TypeError);
			assert.strictEqual(valueKey([shared, 1n, shared]), '[{"a":1},1,{"a":1}]');
			assert.strictEqual(valueKey({ big: 2n, list: [{ deep: 1n }] }), '{"big":2,"list":[{"deep":1}]}');
		});

		it('keys a deeply nested value that holds no bigint as JSON.stringify does', () => {
			let nested = ['leaf'];
			for (let depth = 0; depth < 3000; depth++) nested = depth % 2 ? [nested] : { nested };
			assert.strictEqual(valueKey(nested), JSON.stringify(nested));
			assert.strictEqual(valueKey({ row: 1, payload: nested }), JSON.stringify({ row: 1, payload: nested }));
			assert.strictEqual(valueKey({ row: 1n, payload: nested }), JSON.stringify({ row: 1, payload: nested }));
		});

		it('fails on a value nested past the stack, as JSON.stringify does', () => {
			let nested = [1n];
			for (let depth = 0; depth < 200000; depth++) nested = [nested];
			assert.throws(() => valueKey(nested), RangeError);
			assert.strictEqual(valueKey([1n]), '[1]');
		});
	});

	describe('dateTextEpoch reads ISO date text', () => {
		const midnight = Date.UTC(2025, 0, 1);

		it('in UTC when the text names no zone, whatever the process time zone is', () => {
			const { TZ } = process.env;
			try {
				for (const zone of ['UTC', 'America/New_York', 'Asia/Kolkata']) {
					process.env.TZ = zone;
					for (const text of ['2025-01-01', '2025-01-01T00:00', '2025-01-01T00:00:00', '2025-01-01 00:00:00.000'])
						assert.strictEqual(dateTextEpoch(text), midnight, `${zone} ${text}`);
				}
			} finally {
				if (TZ === undefined) delete process.env.TZ;
				else process.env.TZ = TZ;
			}
		});

		it('by its own zone when it names one', () => {
			assert.strictEqual(dateTextEpoch('2025-01-01T00:00:00Z'), midnight);
			assert.strictEqual(dateTextEpoch('2025-01-01 05:30:00+05:30'), midnight);
			// a leap day whose UTC day is the next one
			assert.strictEqual(dateTextEpoch('2024-02-29T23:00:00-05:00'), Date.UTC(2024, 2, 1, 4));
		});

		it('at and before 1970, and in a year below 100', () => {
			assert.strictEqual(dateTextEpoch('1970-01-01'), 0);
			assert.strictEqual(dateTextEpoch('1969-12-31'), -86400000);
			assert.strictEqual(new Date(dateTextEpoch('0050-01-01')).toISOString(), '0050-01-01T00:00:00.000Z');
		});

		it('as NaN when the day or time does not exist', () => {
			for (const text of ['2025-02-29', '2025-02-31', '2025-04-31T00:00:00Z', '2025-13-01', '2025-00-10', '2025-01-32'])
				assert.ok(Number.isNaN(dateTextEpoch(text)), text);
			for (const text of ['2025-01-01T25:00', '2025-01-01 00:60:00', '2025-01-01T00:00:00+25:00'])
				assert.ok(Number.isNaN(dateTextEpoch(text)), text);
		});

		it('and leaves other text alone', () => {
			for (const text of ['', '2025', '2025-01', '2025-1-1', '2025/01/01', ' 2025-01-01', '2025-01-01x', 'abc'])
				assert.strictEqual(dateTextEpoch(text), undefined, text);
		});
	});
});
