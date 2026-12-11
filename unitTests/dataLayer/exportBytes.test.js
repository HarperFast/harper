'use strict';

const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const assert = require('assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { saveToLocal } = require('#src/dataLayer/export');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');

describe('Exporting Bytes values', function () {
	const bytes = Buffer.from([0, 1, 2, 250, 255, 65]);
	const tagged = (buffer) => ({ $base64: buffer.toString('base64') });
	let dir;
	let BytesExport;

	before(async function () {
		testUtils.setupTestDBPath();
		setMainIsWorker(true);
		BytesExport = table({
			table: 'BytesExport',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'data', type: 'Bytes' },
				{ name: 'chunks', type: 'array', elements: { type: 'Bytes' } },
				{ name: 'name', type: 'String' },
			],
		});
		await BytesExport.put({ id: 1, data: bytes, chunks: [bytes, new Uint8Array([7])], name: 'one' });
		await BytesExport.put({ id: 2, data: new Uint8Array([9, 8, 7]), name: 'two' });
		await BytesExport.put({ id: 3, name: 'none' });
	});
	beforeEach(function () {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-bytes-'));
	});
	afterEach(function () {
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	});

	it('writes Bytes as {$base64} in a JSON export of table search results', async function () {
		const filePath = path.join(dir, 'bytes.json');
		await saveToLocal(filePath, 'json', BytesExport.search({ sort: { attribute: 'id' } }));
		const records = JSON.parse(fs.readFileSync(filePath, 'utf8'));
		assert.deepStrictEqual(records, [
			{ id: 1, data: tagged(bytes), chunks: [tagged(bytes), { $base64: 'Bw==' }], name: 'one' },
			{ id: 2, data: { $base64: 'CQgH' }, name: 'two' },
			{ id: 3, name: 'none' },
		]);
	});

	it('writes Bytes as {$base64} in a JSON export of an array of records', async function () {
		const filePath = path.join(dir, 'array.json');
		const view = new Uint8Array(Buffer.from([1, 2, 3, 4, 5]).buffer, 1, 3);
		await saveToLocal(filePath, 'json', [{ id: 'a', data: view, other: { nested: true } }]);
		const records = JSON.parse(fs.readFileSync(filePath, 'utf8'));
		assert.deepStrictEqual(records, [{ id: 'a', data: tagged(Buffer.from(view)), other: { nested: true } }]);
	});

	it('writes Bytes as {$base64} in a CSV export', async function () {
		const filePath = path.join(dir, 'bytes.csv');
		const results = BytesExport.search({ select: ['id', 'data'], sort: { attribute: 'id' } });
		await saveToLocal(filePath, 'csv', results);
		const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n');
		assert.deepStrictEqual(lines, [
			'"id","data"',
			`1,"{""$base64"":""${bytes.toString('base64')}""}"`,
			'2,"{""$base64"":""CQgH""}"',
			'3,',
		]);
	});

	it('keeps the fields a record serializes through its own toJSON', async function () {
		const filePath = path.join(dir, 'tojson.json');
		const record = { id: 'a', data: bytes, toJSON: () => ({ id: 'a', data: bytes, label: 'computed' }) };
		await saveToLocal(filePath, 'json', [record, { id: 'b' }]);
		assert.deepStrictEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), [
			{ id: 'a', data: tagged(bytes), label: 'computed' },
			{ id: 'b' },
		]);
	});

	it('writes a row whose Bytes field is only in its serialized projection', async function () {
		const filePath = path.join(dir, 'accessor.json');
		const row = {
			get data() {
				return bytes;
			},
			toJSON() {
				return { id: 'a', data: this.data };
			},
		};
		await saveToLocal(filePath, 'json', [row]);
		assert.deepStrictEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), [{ id: 'a', data: tagged(bytes) }]);
	});

	it('does not modify a record whose toJSON returns the record itself', async function () {
		const filePath = path.join(dir, 'self.json');
		const row = {
			id: 'a',
			data: bytes,
			toJSON() {
				return this;
			},
		};
		await saveToLocal(filePath, 'json', [row]);
		assert.deepStrictEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), [{ id: 'a', data: tagged(bytes) }]);
		assert.strictEqual(row.data, bytes);
	});

	it('picks the columns of a CSV export from the record, not its toJSON projection', async function () {
		const filePath = path.join(dir, 'columns.csv');
		const row = { id: 'a', data: bytes };
		Object.defineProperty(row, 'toJSON', { value: () => ({ id: 'a', data: bytes, computed: 'x' }) });
		await saveToLocal(filePath, 'csv', [row]);
		assert.strictEqual(fs.readFileSync(filePath, 'utf8').split('\n')[0], '"id","data"');
	});
});
