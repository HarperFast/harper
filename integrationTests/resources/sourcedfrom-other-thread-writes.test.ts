import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { resolve } from 'node:path';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';

const FIXTURE_PATH = resolve(import.meta.dirname, 'sourcedfrom-other-thread-writes');
// above the size a blob is stored inline at, so the row holds a reference to a file
const FILE_BYTES = 150 * 1024;

interface Frame {
	event?: string;
	data?: any;
}

for (const engine of ['rocksdb', 'lmdb'] as const) {
	suite(
		`sourcedFrom applies writes from every thread (${engine})`,
		{ skip: process.platform === 'win32' },
		(ctx: ContextWithHarper) => {
			let headers: Record<string, string>;
			const frames: Frame[] = [];
			const stream = new AbortController();
			let streamFailure: string | undefined;

			async function rest(path: string, method = 'GET', body?: unknown, contentType = 'application/json') {
				const response = await fetch(`${ctx.harper.httpURL}${path}`, {
					method,
					// a connection per request, so the writes are not all bound to the worker that took the first one
					headers: { ...headers, 'Content-Type': contentType, 'Connection': 'close' },
					body:
						body === undefined ? undefined : contentType === 'application/json' ? JSON.stringify(body) : (body as any),
					signal: AbortSignal.timeout(30_000),
				});
				return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
			}
			async function operation(body: Record<string, unknown>) {
				const response = await fetch(ctx.harper.operationsAPIURL, {
					method: 'POST',
					headers: { ...headers, 'Content-Type': 'application/json' },
					body: JSON.stringify(body),
					signal: AbortSignal.timeout(30_000),
				});
				const text = await response.text();
				assert.strictEqual(response.status, 200, `${JSON.stringify(body).slice(0, 200)}: ${text}`);
				return JSON.parse(text);
			}
			async function job(body: Record<string, unknown>) {
				const { job_id: id } = await operation(body);
				let last: any;
				await waitFor(
					async () => {
						[last] = await operation({ operation: 'get_job', id });
						return last?.status === 'COMPLETE' || last?.status === 'ERROR';
					},
					{ timeout: 30_000, message: () => `job ${id}: ${JSON.stringify(last)}` }
				);
				assert.strictEqual(last.status, 'COMPLETE', JSON.stringify(last));
			}
			const stored = async () => JSON.parse((await rest('/StoredRows/')).bytes.toString());
			/** Waits on what Mirror has stored: a GET of a missing row would fill it from Origin. */
			async function mirrored(id: string, name: string | null) {
				let rows: any;
				await waitFor(
					async () => {
						rows = await stored();
						if (name === null) return rows.mirror[id] === null;
						return rows.mirror[id]?.name === name && rows.origin[id]?.name === name;
					},
					{ timeout: 20_000, message: () => `Mirror/${id} never became ${name}: ${JSON.stringify(rows)}` }
				);
				if (name !== null) assert.strictEqual(rows.mirror[id].version, rows.origin[id].version);
			}
			const eventsFor = (id: string) =>
				frames
					.filter((frame) => frame.data?.id === id)
					.map((frame) => `${frame.data.type}:${frame.data.value?.name ?? ''}`);
			/** A later write is the sentinel: once its event arrives, nothing for the earlier ones is still in flight. */
			async function assertEvents(id: string, expected: string[]) {
				const sentinel = `sentinel-${id}`;
				await rest(`/Origin/${sentinel}`, 'PUT', { name: sentinel });
				await waitFor(() => streamFailure !== undefined || eventsFor(sentinel).length > 0, {
					timeout: 20_000,
					message: `no event for ${sentinel}`,
				});
				assert.strictEqual(streamFailure, undefined);
				assert.deepStrictEqual(eventsFor(id), expected);
			}

			before(async () => {
				await setupHarperWithFixture(ctx, FIXTURE_PATH, {
					config: { threads: { count: 2 } },
					env: { HARPER_STORAGE_ENGINE: engine },
				});
				headers = {
					Authorization: `Basic ${Buffer.from(`${ctx.harper.admin.username}:${ctx.harper.admin.password}`).toString('base64')}`,
				};
				await waitFor(async () => (await rest('/StoredRows/').catch(() => undefined))?.status === 200, 30_000);
				// read without waiting for the response: the primer below waits for the first frame instead
				fetch(`${ctx.harper.httpURL}/Mirror/`, {
					headers: { ...headers, Accept: 'text/event-stream' },
					signal: stream.signal,
				})
					.then(async (response) => {
						if (!response.ok) throw new Error(`status ${response.status}: ${await response.text()}`);
						const decoder = new TextDecoder();
						let buffer = '';
						for await (const chunk of response.body as any) {
							buffer += decoder.decode(chunk, { stream: true });
							for (let end; (end = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(end + 2)) {
								const frame: Frame = {};
								for (const line of buffer.slice(0, end).split('\n')) {
									const colon = line.indexOf(':');
									if (colon <= 0) continue;
									const value = line.slice(colon + 1).replace(/^ /, '');
									if (line.slice(0, colon) === 'data') frame.data = JSON.parse(value);
									else if (line.slice(0, colon) === 'event') frame.event = value;
								}
								if (frame.event === 'harper-error') throw new Error(JSON.stringify(frame.data));
								frames.push(frame);
							}
						}
						throw new Error('the stream ended');
					})
					.catch((error) => {
						if (!stream.signal.aborted) streamFailure = `the Mirror event stream failed: ${error.message}`;
					});
				// writes until the stream reports one, so every later event is live
				let primer = 0;
				await waitFor(
					async () => {
						assert.strictEqual(streamFailure, undefined);
						await rest(`/Origin/primer-${++primer}`, 'PUT', { name: 'primer' });
						return frames.some((frame) => String(frame.data?.id).startsWith('primer-'));
					},
					{ timeout: 30_000, interval: 250, message: 'the Mirror event stream never delivered' }
				);
				assert.strictEqual(streamFailure, undefined);
			});

			after(async () => {
				stream.abort();
				await teardownHarper(ctx);
			});

			test('Operations API insert, update and delete', async () => {
				await operation({
					operation: 'insert',
					database: 'data',
					table: 'Origin',
					records: [{ id: 'ops', name: 'one' }],
				});
				await mirrored('ops', 'one');
				await operation({
					operation: 'update',
					database: 'data',
					table: 'Origin',
					records: [{ id: 'ops', name: 'two' }],
				});
				await mirrored('ops', 'two');
				assert.strictEqual(JSON.parse((await rest('/Mirror/ops')).bytes.toString()).name, 'two');
				await operation({ operation: 'delete', database: 'data', table: 'Origin', ids: ['ops'] });
				await mirrored('ops', null);
				await assertEvents('ops', ['put:one', 'put:two', 'delete:']);
				// after the events are counted: a GET that misses records the source's answer as a delete of its own
				assert.strictEqual((await rest('/Mirror/ops')).status, 404);
			});

			test('SQL INSERT, UPDATE and DELETE', async () => {
				await operation({ operation: 'sql', sql: `INSERT INTO data.Origin (id, name) VALUES ('sql', 'one')` });
				await mirrored('sql', 'one');
				await operation({ operation: 'sql', sql: `UPDATE data.Origin SET name = 'two' WHERE id = 'sql'` });
				await mirrored('sql', 'two');
				assert.strictEqual(JSON.parse((await rest('/Mirror/sql')).bytes.toString()).name, 'two');
				await operation({ operation: 'sql', sql: `DELETE FROM data.Origin WHERE id = 'sql'` });
				await mirrored('sql', null);
				await assertEvents('sql', ['put:one', 'put:two', 'delete:']);
				assert.strictEqual((await rest('/Mirror/sql')).status, 404);
			});

			test('csv_data_load insert and update', async () => {
				const load = { operation: 'csv_data_load', database: 'data', table: 'Origin' };
				await job({ ...load, action: 'insert', data: 'id,name\ncsv1,one\ncsv2,one' });
				await mirrored('csv1', 'one');
				await mirrored('csv2', 'one');
				await job({ ...load, action: 'update', data: 'id,name\ncsv1,two' });
				await mirrored('csv1', 'two');
				await assertEvents('csv1', ['put:one', 'put:two']);
				assert.deepStrictEqual(eventsFor('csv2'), ['put:one']);
			});

			test('REST writes on the HTTP workers are delivered once', async () => {
				const ids = Array.from({ length: 12 }, (_, index) => `rest-${index}`);
				for (const id of ids) {
					assert.ok((await rest(`/Origin/${id}`, 'PUT', { name: 'one' })).status < 300);
					await mirrored(id, 'one');
					assert.ok((await rest(`/Origin/${id}`, 'PUT', { name: 'two' })).status < 300);
					await mirrored(id, 'two');
				}
				assert.ok((await rest('/Origin/rest-0', 'DELETE')).status < 300);
				await mirrored('rest-0', null);
				await assertEvents('rest-0', ['put:one', 'put:two', 'delete:']);
				for (const id of ids.slice(1)) assert.deepStrictEqual(eventsFor(id), ['put:one', 'put:two'], id);
			});

			test('a file the source replaced stays readable', async () => {
				const file = async (table: string) => rest(`/${table}/blob.file`);
				const created = await rest('/OriginFile/', 'POST', { id: 'blob', name: 'one', fill: 'a', bytes: FILE_BYTES });
				assert.ok(created.status < 300, created.bytes.toString());
				await mirrored('blob', 'one');
				assert.ok((await file('Mirror')).bytes.equals(Buffer.alloc(FILE_BYTES, 'a')));
				// replaced on the main thread
				const replacement = 'b'.repeat(FILE_BYTES);
				await operation({
					operation: 'upsert',
					database: 'data',
					table: 'Origin',
					records: [{ id: 'blob', name: 'two', file: replacement }],
				});
				await mirrored('blob', 'two');
				for (const table of ['Origin', 'Mirror']) {
					const read = await file(table);
					assert.strictEqual(read.status, 200, `${table}: ${read.bytes.toString().slice(0, 300)}`);
					assert.ok(read.bytes.equals(Buffer.from(replacement)), `${table} serves other bytes`);
				}
			});
		}
	);
}
