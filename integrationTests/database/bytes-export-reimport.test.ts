// HarperFast/harper#1467: a Bytes attribute exported with export_local re-imports byte for byte.
// JSON has no local import operation, so the exported records go back in through `insert`; CSV goes back in
// through `csv_file_load`.
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';

const FIXTURE_PATH = resolve(import.meta.dirname, '..', 'fixtures', 'bytes-export-reimport');

const TEXT_IDS = ['looks-base64', 'utf8-text'];
const allByteValues = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
// id -> the bytes stored in `data` (null: the attribute is absent)
const PAYLOADS: Record<string, Buffer | null> = {
	'all': allByteValues,
	'zero': Buffer.from([0]),
	'ff': Buffer.from([0xff]),
	'empty': Buffer.alloc(0),
	'looks-base64': Buffer.from('YWJj'),
	'utf8-text': Buffer.from('Héllo, wörld ✓'),
	'big': Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 31) & 0xff)),
	'none': null,
};

suite('Bytes survive export_local and re-import (harper#1467)', (ctx: ContextWithHarper) => {
	let admin: string;
	let exportDir: string;

	async function op(body: Record<string, unknown>) {
		const response = await fetch(ctx.harper.operationsAPIURL, {
			method: 'POST',
			headers: { 'Authorization': admin, 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(60_000),
		});
		const text = await response.text();
		let parsed: any = text;
		try {
			parsed = JSON.parse(text);
		} catch {}
		return { status: response.status, text, body: parsed };
	}
	async function expectOk(body: Record<string, unknown>) {
		const result = await op(body);
		assert.strictEqual(result.status, 200, `${body.operation}: ${result.text}`);
		return result;
	}
	async function waitForJob(jobId: string) {
		const deadline = Date.now() + 60_000;
		let job: any;
		while (Date.now() < deadline) {
			const result = await expectOk({ operation: 'get_job', id: jobId });
			job = Array.isArray(result.body) ? result.body[0] : result.body;
			if (job?.status === 'COMPLETE' || job?.status === 'ERROR') return job;
			await delay(200);
		}
		assert.fail(`job ${jobId} did not finish: ${JSON.stringify(job)}`);
	}
	async function exportTable(table: string, format: 'json' | 'csv', filename: string) {
		const start = await expectOk({
			operation: 'export_local',
			format,
			path: exportDir,
			filename,
			search_operation: {
				operation: 'search_by_value',
				database: 'data',
				table,
				search_attribute: 'id',
				search_value: '*',
				get_attributes: ['*'],
			},
		});
		const job = await waitForJob(start.body.job_id);
		assert.strictEqual(job.status, 'COMPLETE', JSON.stringify(job));
		return join(exportDir, `${filename}.${format}`);
	}
	/** The bytes of every record in a table, read from a fresh JSON export of it. */
	async function exportedBytes(table: string, filename: string) {
		const rows = JSON.parse(readFileSync(await exportTable(table, 'json', filename), 'utf8'));
		const bytes: Record<string, Buffer | null> = {};
		for (const row of rows) {
			bytes[row.id] = row.data == null ? null : Buffer.from(row.data.$base64, 'base64');
		}
		return bytes;
	}
	function assertPayloads(actual: Record<string, Buffer | null>) {
		assert.deepStrictEqual(Object.keys(actual).sort(), Object.keys(PAYLOADS).sort());
		for (const [id, expected] of Object.entries(PAYLOADS)) {
			if (expected === null) assert.strictEqual(actual[id], null, id);
			else assert.strictEqual(actual[id]?.toString('hex'), expected.toString('hex'), `bytes of ${id}`);
		}
	}

	before(async () => {
		exportDir = mkdtempSync(join(tmpdir(), 'bytes-export-'));
		await setupHarperWithFixture(ctx, FIXTURE_PATH, {});
		admin = `Basic ${Buffer.from(`${ctx.harper.admin.username}:${ctx.harper.admin.password}`).toString('base64')}`;
		// text is seeded as a plain string and the rest as {"$base64"}, so the expected bytes do not depend on the
		// export path under test
		const records = Object.entries(PAYLOADS).map(([id, bytes]) => ({
			id,
			note: `note ${id}`,
			...(bytes === null
				? {}
				: { data: TEXT_IDS.includes(id) ? bytes.toString() : { $base64: bytes.toString('base64') } }),
		}));
		await expectOk({ operation: 'insert', database: 'data', table: 'BytesSource', records });
	});
	after(async () => {
		await teardownHarper(ctx);
		if (exportDir) rmSync(exportDir, { recursive: true, force: true });
	});

	test('the seeded bytes read back unchanged (control)', async () => {
		assertPayloads(await exportedBytes('BytesSource', 'control'));
	});

	test('export_local json writes Bytes as {"$base64"}', async () => {
		const rows = JSON.parse(readFileSync(await exportTable('BytesSource', 'json', 'shape'), 'utf8'));
		const zero = rows.find((row: any) => row.id === 'zero');
		assert.deepStrictEqual(zero.data, { $base64: 'AA==' });
		assert.deepStrictEqual(rows.find((row: any) => row.id === 'empty').data, { $base64: '' });
		assert.strictEqual(rows.find((row: any) => row.id === 'none').data ?? null, null);
	});

	test('the json export re-imports into an empty table byte for byte', async () => {
		const file = await exportTable('BytesSource', 'json', 'json-roundtrip');
		const records = JSON.parse(readFileSync(file, 'utf8'));
		const before = await op({
			operation: 'search_by_value',
			database: 'data',
			table: 'BytesTarget',
			search_attribute: 'id',
			search_value: '*',
			get_attributes: ['id'],
		});
		assert.deepStrictEqual(before.body, []);
		await expectOk({ operation: 'insert', database: 'data', table: 'BytesTarget', records });
		assertPayloads(await exportedBytes('BytesTarget', 'json-roundtrip-target'));
	});

	test('the csv export re-imports through csv_file_load byte for byte', async () => {
		const file = await exportTable('BytesSource', 'csv', 'csv-roundtrip');
		const load = await expectOk({
			operation: 'csv_file_load',
			database: 'data',
			table: 'BytesCsvTarget',
			file_path: file,
		});
		const job = await waitForJob(load.body.job_id);
		assert.strictEqual(job.status, 'COMPLETE', JSON.stringify(job));
		assertPayloads(await exportedBytes('BytesCsvTarget', 'csv-roundtrip-target'));
	});

	test('the csv export re-imports through csv_data_load byte for byte', async () => {
		const csv = readFileSync(await exportTable('BytesSource', 'csv', 'csv-inline'), 'utf8');
		const load = await expectOk({
			operation: 'csv_data_load',
			database: 'data',
			table: 'BytesInlineTarget',
			data: csv,
		});
		const job = await waitForJob(load.body.job_id);
		assert.strictEqual(job.status, 'COMPLETE', JSON.stringify(job));
		assertPayloads(await exportedBytes('BytesInlineTarget', 'csv-inline-target'));
	});

	test('a malformed Bytes cell fails the csv load before any row is written', async () => {
		const data = 'id,data\ngood,"{""$base64"":""AAEC""}"\nbad,"{""$base64"":""!""}"\n';
		const load = await expectOk({ operation: 'csv_data_load', database: 'data', table: 'BytesBadTarget', data });
		const job = await waitForJob(load.body.job_id);
		assert.strictEqual(job.status, 'ERROR', JSON.stringify(job));
		const rows = await expectOk({
			operation: 'search_by_value',
			database: 'data',
			table: 'BytesBadTarget',
			search_attribute: 'id',
			search_value: '*',
			get_attributes: ['id'],
		});
		assert.deepStrictEqual(rows.body, []);
	});
});
