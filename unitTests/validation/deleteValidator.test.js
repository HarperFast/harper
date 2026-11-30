'use strict';

const assert = require('node:assert');
const deleteValidator = require('#src/validation/deleteValidator').default;

describe('Test deleteValidator module', () => {
	it('Test table required returned', () => {
		const test_del_obj = {
			schema: 'unit',
			hash_values: ['1a', 1, '3vs'],
		};
		const result = deleteValidator(test_del_obj);
		assert.strictEqual(result.message, "'table' is required");
	});

	it('Test hash_values required returned', () => {
		const test_del_obj = {
			schema: 'unit',
			table: 'test',
		};
		const result = deleteValidator(test_del_obj);
		assert.strictEqual(result.message, "'hash_values' is required");
	});

	it('Test hash_values invalid returned', () => {
		const test_del_obj = {
			schema: 'unit',
			table: 'test',
			hash_values: '1abc',
		};
		const result = deleteValidator(test_del_obj);
		assert.strictEqual(result.message, "'hash_values' must be an array");
	});

	it('Test null in hash_values rejected (would wipe the table -- studio#1199)', () => {
		const test_del_obj = {
			schema: 'unit',
			table: 'test',
			hash_values: [1, null, '3vs'],
		};
		const result = deleteValidator(test_del_obj);
		assert.strictEqual(result.message, "'hash_values[1]' must not contain null");
	});

	it('Test null in ids rejected (names the ids field, not hash_values)', () => {
		const test_del_obj = {
			schema: 'unit',
			table: 'test',
			ids: [null],
			hash_values: [1],
		};
		const result = deleteValidator(test_del_obj);
		assert.strictEqual(result.message, "'ids[0]' must not contain null");
	});

	const notKeyValues = [
		['an empty object', {}],
		['a conditions object', { conditions: [{ attribute: 'name', value: 'a' }] }],
		['a limit object', { limit: 1 }],
		['an object carrying an id', { id: 'k1' }],
		['an empty array', []],
		['an array of one null', [null]],
		['a nested null array', [[null]]],
		['an array with an object part', ['k1', {}]],
		['an array with an array part', ['k1', ['x']]],
		['a boolean', true],
		['an array of one boolean', [false]],
		['NaN', NaN],
		['a composite key with a NaN part', ['k1', NaN]],
		['a composite key with an undefined part', ['k1', undefined]],
		['a composite key with a hole', new Array(2)],
		['a Buffer', Buffer.from([1, 2])],
		['a Uint8Array', new Uint8Array([1, 2])],
		['a Date', new Date(5)],
		['a null-prototype object', Object.create(null)],
	];
	for (const field of ['hash_values', 'ids']) {
		for (const [label, value] of notKeyValues) {
			it(`Test ${label} in ${field} rejected`, () => {
				const result = deleteValidator({ schema: 'unit', table: 'test', [field]: ['k0', value] });
				assert.strictEqual(
					result.message,
					`'${field}[1]' must be a primary key value: a string, a number, or an array of key parts`
				);
			});
		}
	}

	it('Test only ids is checked when both fields are given, as ids replaces hash_values', () => {
		assert.strictEqual(deleteValidator({ schema: 'unit', table: 'test', ids: [1], hash_values: [{}] }), undefined);
		const result = deleteValidator({ schema: 'unit', table: 'test', ids: [{}], hash_values: [1] });
		assert.strictEqual(result.message.startsWith("'ids[0]' must be a primary key value"), true);
	});

	it('Test key values pass: scalars, composite keys, and a null part beside another part', () => {
		const result = deleteValidator({
			schema: 'unit',
			table: 'test',
			hash_values: ['', 0, -1.5, 12345678901234567890n, ['k1'], [5], ['tenantA', 1], ['tenantA', null], ['t', true]],
		});
		assert.strictEqual(result, undefined);
	});

	it('Test valid string and number hash_values pass', () => {
		const test_del_obj = {
			schema: 'unit',
			table: 'test',
			hash_values: ['1a', 1, '3vs'],
		};
		const result = deleteValidator(test_del_obj);
		assert.strictEqual(result, undefined);
	});
});
