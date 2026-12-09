'use strict';

const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const assert = require('assert');
const { table } = require('#src/resources/databases');
const { coerceType } = require('#src/resources/Table');

describe('Writing Bytes values from their JSON forms', function () {
	const bytes = Buffer.from([0, 1, 2, 250, 255, 65]);
	let BytesWrite;

	before(function () {
		testUtils.setupTestDBPath();
		BytesWrite = table({
			table: 'BytesWriteForms',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'data', type: 'Bytes' },
				{ name: 'chunks', type: 'array', elements: { type: 'Bytes' } },
			],
		});
	});

	async function stored(id, data) {
		await BytesWrite.put(id, { id, data });
		const record = await BytesWrite.get(id);
		return record.data;
	}
	function assertBytes(actual, expected) {
		assert(actual instanceof Uint8Array);
		assert.strictEqual(Buffer.from(actual).toString('hex'), Buffer.from(expected).toString('hex'));
	}

	it('decodes {"$base64"}', async function () {
		assertBytes(await stored('tagged', { $base64: bytes.toString('base64') }), bytes);
		assertBytes(await stored('unpadded', { $base64: 'AAEC' }), [0, 1, 2]);
		assertBytes(await stored('empty', { $base64: '' }), []);
	});

	it('decodes the Buffer envelope and the numeric-key object that export wrote before', async function () {
		assertBytes(await stored('envelope', JSON.parse(JSON.stringify(bytes))), bytes);
		assertBytes(await stored('numeric', { ...new Uint8Array(bytes) }), bytes);
		assertBytes(await stored('numeric-empty', {}), []);
		assertBytes(await stored('envelope-empty', { type: 'Buffer', data: [] }), []);
	});

	it('keeps a string as the UTF-8 text of the bytes, even when it is valid base64', async function () {
		assertBytes(await stored('hello', 'Hello'), Buffer.from('Hello'));
		assertBytes(await stored('b64-looking', 'YWJj'), Buffer.from('YWJj'));
	});

	it('decodes elements of an array of Bytes', async function () {
		await BytesWrite.put('chunks', {
			id: 'chunks',
			chunks: [{ $base64: 'AAEC' }, bytes, { type: 'Buffer', data: [7] }],
		});
		const record = await BytesWrite.get('chunks');
		assertBytes(record.chunks[0], [0, 1, 2]);
		assertBytes(record.chunks[1], bytes);
		assertBytes(record.chunks[2], [7]);
	});

	it('rejects a malformed form with a 400', async function () {
		const malformed = [
			{ $base64: 'not base64!' },
			{ $base64: 'AAE' + '=' + '=' },
			{ $base64: 5 },
			{ $base64: 'AAEC', other: 1 },
			{ type: 'Buffer', data: [1, 256] },
			{ type: 'Buffer', data: [1.5] },
			{ type: 'Buffer', data: 'AAEC' },
			{ type: 'Buffer', data: [1], extra: true },
			{ 0: 1, 2: 3 },
			{ 0: 1, 1: 'x' },
			{ 0: 1, a: 2 },
			{ 0: -1 },
			[1, 2, 3],
			42,
			new Date(0),
			new Uint16Array([1, 2]),
			Object.create({ 0: 1 }),
		];
		for (const value of malformed) {
			await assert.rejects(
				async () => await BytesWrite.put('bad', { id: 'bad', data: value }),
				(error) => error.statusCode === 400,
				JSON.stringify(value)
			);
		}
	});

	it('decodes a multi-megabyte value and rejects a malformed one of the same size', async function () {
		const large = Buffer.alloc(4_000_000, 7);
		assertBytes(await stored('large', { $base64: large.toString('base64') }), large);
		await assert.rejects(
			async () =>
				await BytesWrite.put('bad-large', { id: 'bad-large', data: { $base64: large.toString('base64') + '!' } }),
			(error) => error.statusCode === 400
		);
	});

	describe('a CSV cell', function () {
		const attribute = { name: 'data', type: 'Bytes' };
		it('decodes an exported cell', function () {
			assertBytes(coerceType('{"$base64":"AAEC"}', attribute), [0, 1, 2]);
			assertBytes(coerceType('{"$base64":""}', attribute), []);
		});
		it('leaves text as text, and an empty cell as null', function () {
			assert.strictEqual(coerceType('Hello', attribute), 'Hello');
			assert.strictEqual(coerceType('{not json}', attribute), '{not json}');
			assert.strictEqual(coerceType('', attribute), null);
		});
		it('fails a malformed exported cell', function () {
			assert.throws(
				() => coerceType('{"$base64":"!"}', attribute),
				(error) => error.statusCode === 400
			);
		});
	});
});
