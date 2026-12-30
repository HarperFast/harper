/**
 * Incremental writes through a sourcedFrom() caching table to an HTTP origin that is the system of record.
 * The origin counts the requests it receives, so each case reads back what reached it.
 */
import { suite, test, before, after } from 'node:test';
import { strictEqual, ok } from 'node:assert';
import { createServer, type Server } from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations
import { createApiClient } from '../apiTests/utils/client.mjs';
// @ts-expect-error utils/lifecycle.mjs has no type declarations
import { waitForRouteReady } from '../apiTests/utils/lifecycle.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'sourcedfrom-writethrough-patch-contract');
const BLOB_SIZE = 24 * 1024;
// the fixture's tables expire records after 2 seconds
const PAST_EXPIRATION_MS = 2400;
const SKIP_SUITE = process.platform === 'win32';

const BIG_A = 9007199254740992n; // 2^53
const BIG_B = 9007199254740993n; // 2^53 + 1

function patternBuffer(seed: string, size = BLOB_SIZE): Buffer {
	const out = Buffer.allocUnsafe(size);
	let offset = 0;
	let counter = 0;
	while (offset < size) {
		const block = createHmac('sha256', seed).update(String(counter++)).digest();
		const length = Math.min(block.length, size - offset);
		block.copy(out, offset, 0, length);
		offset += length;
	}
	return out;
}

function sha256hex(buffer: Buffer): string {
	return createHash('sha256').update(buffer).digest('hex');
}

interface OriginRecord {
	id: string;
	sku: string;
	tier: string;
	price: number;
	title: string;
	versionTag: string;
	bannerSha256: string;
	bannerBase64: string;
}

function originRecord(id: string, versionTag: string, price: number, title: string): OriginRecord {
	const banner = patternBuffer(`origin-${id}-${versionTag}`);
	return {
		id,
		sku: `SKU-${id}`,
		tier: 'gold',
		price,
		title,
		versionTag,
		bannerSha256: sha256hex(banner),
		bannerBase64: banner.toString('base64'),
	};
}

function startOrigin() {
	const buckets = ['objPutOnly', 'classFull', 'classPutOnly', 'readOnly', 'staticPutOnly'] as const;
	const stores: Record<string, Map<string, any>> = Object.fromEntries(buckets.map((bucket) => [bucket, new Map()]));
	const calls: Record<string, number> = {};

	const server: Server = createServer((request, response) => {
		const match = /^\/([^/]+)\/([^/]+)$/.exec(new URL(request.url || '/', 'http://127.0.0.1').pathname);
		const store = match && stores[decodeURIComponent(match[1])];
		if (!match || !store) {
			response.writeHead(404).end('bad path');
			return;
		}
		const bucket = decodeURIComponent(match[1]);
		const id = decodeURIComponent(match[2]);
		const chunks: Buffer[] = [];
		request.on('data', (chunk) => chunks.push(chunk));
		request.on('end', () => {
			const raw = Buffer.concat(chunks).toString('utf8');
			const body = raw ? JSON.parse(raw) : undefined;
			const key = `${request.method}:${bucket}:${id}`;
			calls[key] = (calls[key] ?? 0) + 1;
			const existing = store.get(id);
			if (request.method === 'GET' || request.method === 'PATCH') {
				if (!existing) {
					response.writeHead(404).end('not found');
					return;
				}
				if (request.method === 'PATCH') store.set(id, { ...existing, ...body, id });
			} else if (request.method === 'PUT') {
				store.set(id, { ...body, id });
			} else if (request.method === 'DELETE') {
				store.delete(id);
				response.writeHead(204).end();
				return;
			} else {
				response.writeHead(405).end();
				return;
			}
			response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(store.get(id)));
		});
	});

	return {
		stores,
		count(method: string, bucket: string, id: string): number {
			return calls[`${method}:${bucket}:${id}`] ?? 0;
		},
		reset() {
			for (const bucket of buckets) stores[bucket].clear();
			for (const key of Object.keys(calls)) delete calls[key];
		},
		held(bucket: string, id: string) {
			const record = stores[bucket].get(id);
			if (!record) return null;
			const banner = record.bannerBase64 ? Buffer.from(record.bannerBase64, 'base64') : null;
			return {
				id: record.id,
				sku: record.sku ?? null,
				tier: record.tier ?? null,
				price: record.price ?? null,
				title: record.title ?? null,
				versionTag: record.versionTag ?? null,
				bannerSha256: record.bannerSha256 ?? null,
				blobSha: banner && sha256hex(banner),
				blobLen: banner && banner.length,
			};
		},
		async listen(): Promise<string> {
			await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
			const address = server.address();
			if (!address || typeof address === 'string') throw new Error('Origin bind failed');
			return `http://127.0.0.1:${address.port}`;
		},
		close(): Promise<void> {
			return new Promise<void>((closed) => server.close(() => closed()));
		},
	};
}

suite('Incremental writes through a sourcedFrom caching table', { skip: SKIP_SUITE }, () => {
	const origin = startOrigin();
	let originUrl = '';

	before(async () => {
		originUrl = await origin.listen();
	});

	after(async () => {
		await origin.close();
	});

	for (const storageEngine of ['rocksdb', 'lmdb'] as const) {
		suite(`on ${storageEngine}`, (ctx: ContextWithHarper) => {
			let httpURL = '';
			let authorization = '';

			async function request(method: string, path: string, body?: unknown) {
				const response = await fetch(`${httpURL}${path}`, {
					method,
					headers: {
						Authorization: authorization,
						...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
					},
					body: body !== undefined ? JSON.stringify(body) : undefined,
				});
				const text = await response.text();
				try {
					return { status: response.status, data: JSON.parse(text) };
				} catch {
					return { status: response.status, data: text };
				}
			}

			async function cached(table: string, id: string) {
				const response = await request('GET', `/ContractAdmin/?table=${table}&id=${id}`);
				strictEqual(response.status, 200, JSON.stringify(response));
				return response.data;
			}

			async function invalidate(table: string, id: string) {
				const response = await request('POST', '/ContractAdmin/', { action: 'invalidate', table, id });
				strictEqual(response.status, 200, JSON.stringify(response));
			}

			async function patch(table: string, id: string, title: string) {
				const response = await request('PATCH', `/${table}/${id}`, { title });
				strictEqual(response.status, 204, JSON.stringify(response));
			}

			async function sqlUpdate(table: string, id: string, title: string) {
				const response = await request('POST', '/ContractAdmin/', {
					action: 'workerSql',
					sql: `UPDATE data.${table} SET title = '${title}' WHERE id = ${id}`,
				});
				strictEqual(response.status, 200, JSON.stringify(response));
			}

			function assertRecord(actual: any, expected: OriginRecord, title: string, label: string) {
				ok(actual, `${label}: record missing`);
				strictEqual(actual.id, expected.id, `${label}: id`);
				strictEqual(actual.sku, expected.sku, `${label}: sku`);
				strictEqual(actual.tier, expected.tier, `${label}: tier`);
				strictEqual(actual.price, expected.price, `${label}: price`);
				strictEqual(actual.title, title, `${label}: title`);
				strictEqual(actual.versionTag, expected.versionTag, `${label}: versionTag`);
				strictEqual(actual.bannerSha256, expected.bannerSha256, `${label}: bannerSha256`);
				strictEqual(actual.blobSha, expected.bannerSha256, `${label}: Blob digest`);
				strictEqual(actual.blobLen, BLOB_SIZE, `${label}: Blob length`);
			}

			async function assertWritten(bucket: string, table: string, expected: OriginRecord, title: string) {
				assertRecord(origin.held(bucket, expected.id), expected, title, `${table}/${expected.id} origin`);
				assertRecord(await cached(table, expected.id), expected, title, `${table}/${expected.id} cache`);
			}

			function seed(bucket: string, id: string, versionTag: string, price: number): OriginRecord {
				const record = originRecord(id, versionTag, price, `${bucket} ${id} ${versionTag}`);
				origin.stores[bucket].set(id, record);
				return record;
			}

			async function read(table: string, id: string) {
				strictEqual((await request('GET', `/${table}/${id}`)).status, 200);
			}

			before(async () => {
				origin.reset();
				await setupHarperWithFixture(ctx, FIXTURE_PATH, {
					config: { threads: { count: 4 } },
					env: {
						SOURCEDFROM_WT_PATCH_ORIGIN_URL: originUrl,
						...(storageEngine === 'lmdb' ? { HARPER_STORAGE_ENGINE: 'lmdb' } : {}),
					},
				});
				const client = createApiClient(ctx.harper);
				httpURL = ctx.harper.httpURL;
				authorization = client.headers.Authorization;
				await waitForRouteReady(client, '/OfferObjPutOnly/', 120_000);
			});

			after(async () => {
				await teardownHarper(ctx);
			});

			test('runs on the selected engine, writes puts and deletes through, and a get-only source refuses writes', async () => {
				const dataRoot = (ctx.harper as any).dataRootDir as string;
				if (storageEngine === 'lmdb') {
					ok(existsSync(join(dataRoot, 'database', 'data.mdb')), 'expected an LMDB data.mdb');
				} else {
					const directory = join(dataRoot, 'database', 'data');
					ok(existsSync(directory) && statSync(directory).isDirectory(), 'expected a RocksDB data directory');
				}

				// adjacent keys above 2^53 stay distinct on the way to the origin and back
				const recordA = seed('classFull', BIG_A.toString(), 'v1', 111);
				const recordB = seed('classFull', BIG_B.toString(), 'v1', 222);
				assertRecord(await cached('OfferClassFull', recordA.id), recordA, recordA.title, 'big key A');
				assertRecord(await cached('OfferClassFull', recordB.id), recordB, recordB.title, 'big key B');
				strictEqual((await request('DELETE', `/OfferClassFull/${recordB.id}`)).status, 200);
				strictEqual(origin.held('classFull', recordB.id), null);
				ok(origin.held('classFull', recordA.id));

				const readOnly = seed('readOnly', '901', 'v1', 50);
				await read('OfferReadOnly', '901');
				strictEqual((await request('PUT', '/OfferReadOnly/901', { id: 901, title: 'refused' })).status, 405);
				strictEqual((await request('PATCH', '/OfferReadOnly/901', { title: 'refused' })).status, 405);
				strictEqual((await request('DELETE', '/OfferReadOnly/901')).status, 405);
				for (const method of ['PUT', 'PATCH', 'DELETE']) strictEqual(origin.count(method, 'readOnly', '901'), 0);
				assertRecord(origin.held('readOnly', '901'), readOnly, readOnly.title, 'read-only origin');
			});

			test('a plain object source with put and no patch keeps the fields and Blob a PATCH did not name', async () => {
				const table = 'OfferObjPutOnly';
				const bucket = 'objPutOnly';
				seed(bucket, '13', 'v1', 100);
				await read(table, '13');

				// read a moment ago: its cache fill may not have committed yet
				const justRead = seed(bucket, '10', 'v1', 100);
				await read(table, '10');
				await patch(table, '10', 'patched just after a read');
				await assertWritten(bucket, table, justRead, 'patched just after a read');

				const cold = seed(bucket, '11', 'v1', 100);
				await patch(table, '11', 'patched cold');
				strictEqual(origin.count('PUT', bucket, '11'), 1);
				await assertWritten(bucket, table, cold, 'patched cold');

				seed(bucket, '12', 'v1', 100);
				await read(table, '12');
				const invalidated = seed(bucket, '12', 'v2', 200);
				await invalidate(table, '12');
				await patch(table, '12', 'patched invalidated');
				await assertWritten(bucket, table, invalidated, 'patched invalidated');

				await sleep(PAST_EXPIRATION_MS);
				const expired = seed(bucket, '13', 'v3', 300);
				await patch(table, '13', 'patched expired');
				await assertWritten(bucket, table, expired, 'patched expired');

				// a key the origin does not have is created, with a bounded number of reads of the origin
				await patch(table, '99999', 'created');
				ok(origin.count('GET', bucket, '99999') <= 2, 'the origin was asked repeatedly for a missing record');
				strictEqual(origin.held(bucket, '99999')?.title, 'created');
			});

			test('a source with patch receives the PATCH and the cache does not keep a partial or stale record', async () => {
				const table = 'OfferClassFull';
				const bucket = 'classFull';
				seed(bucket, '23', 'v1', 100);
				seed(bucket, '24', 'v1', 100);
				await read(table, '23');
				await read(table, '24');

				const cold = seed(bucket, '21', 'v1', 100);
				await patch(table, '21', 'patched cold');
				strictEqual(origin.count('PATCH', bucket, '21'), 1);
				strictEqual(origin.count('PUT', bucket, '21'), 0);
				strictEqual(origin.count('GET', bucket, '21'), 0, 'a source with patch needs no read of the origin');
				await assertWritten(bucket, table, cold, 'patched cold');

				seed(bucket, '22', 'v1', 100);
				await read(table, '22');
				const invalidated = seed(bucket, '22', 'v2', 200);
				await invalidate(table, '22');
				await patch(table, '22', 'patched invalidated');
				await assertWritten(bucket, table, invalidated, 'patched invalidated');

				await sleep(PAST_EXPIRATION_MS);
				const expired = seed(bucket, '23', 'v3', 300);
				await patch(table, '23', 'patched expired');
				await assertWritten(bucket, table, expired, 'patched expired');

				const expiredForSql = seed(bucket, '24', 'v3', 350);
				await sqlUpdate(table, '24', 'updated expired');
				strictEqual(origin.count('PATCH', bucket, '24'), 1);
				await assertWritten(bucket, table, expiredForSql, 'updated expired');
			});

			test('a Resource subclass source with put and no patch takes a PATCH and an UPDATE through put', async () => {
				const table = 'OfferClassPutOnly';
				const bucket = 'classPutOnly';
				seed(bucket, '33', 'v1', 100);
				await read(table, '33');

				const justRead = seed(bucket, '30', 'v1', 100);
				await read(table, '30');
				await patch(table, '30', 'patched just after a read');
				await assertWritten(bucket, table, justRead, 'patched just after a read');

				const cold = seed(bucket, '31', 'v1', 120);
				await patch(table, '31', 'patched cold');
				await assertWritten(bucket, table, cold, 'patched cold');

				seed(bucket, '32', 'v1', 100);
				await read(table, '32');
				const invalidated = seed(bucket, '32', 'v2', 240);
				await invalidate(table, '32');
				await patch(table, '32', 'patched invalidated');
				await assertWritten(bucket, table, invalidated, 'patched invalidated');

				await sleep(PAST_EXPIRATION_MS);
				const expired = seed(bucket, '33', 'v3', 330);
				await sqlUpdate(table, '33', 'updated expired');
				strictEqual(origin.count('PATCH', bucket, '33'), 0);
				await assertWritten(bucket, table, expired, 'updated expired');
			});

			test('a subclass that does not load instances patches a record the cache has never read', async () => {
				const cold = seed('staticPutOnly', '41', 'v1', 180);
				const response = await request('PATCH', '/StaticOfferEndpoint/41', { title: 'patched cold' });
				strictEqual(response.status, 204, JSON.stringify(response));
				await assertWritten('staticPutOnly', 'OfferStaticPutOnly', cold, 'patched cold');
			});

			test('PATCHes of one cached record from several connections each keep their field at the origin', async () => {
				const table = 'OfferObjPutOnly';
				const bucket = 'objPutOnly';
				const changes = { sku: 'SKU-changed', tier: 'silver', price: 555, title: 'changed', versionTag: 'v9' };

				async function assertChanged(record: OriginRecord, label: string) {
					for (const [where, held] of [
						['origin', origin.held(bucket, record.id)],
						['cache', await cached(table, record.id)],
					] as const) {
						for (const [name, value] of Object.entries(changes))
							strictEqual(held?.[name], value, `${label} ${record.id} ${where}: ${name}`);
						strictEqual(held?.blobSha, record.bannerSha256, `${label} ${record.id} ${where}: Blob digest`);
					}
				}

				// each request opens its own connection, and the four workers share them out
				for (let round = 0; round < 12; round++) {
					const record = seed(bucket, String(300 + round), 'v1', 100);
					await read(table, record.id);
					const responses = await Promise.all(
						Object.entries(changes).map(([name, value]) =>
							request('PATCH', `/${table}/${record.id}`, { [name]: value })
						)
					);
					for (const response of responses) strictEqual(response.status, 204, JSON.stringify(response));
					strictEqual(origin.count('PUT', bucket, record.id), 5);
					await assertChanged(record, 'at once');
				}

				// one after the other: each next writer can run on a worker that did not make the write before it
				for (let round = 0; round < 4; round++) {
					const record = seed(bucket, String(400 + round), 'v1', 100);
					await read(table, record.id);
					for (const [name, value] of Object.entries(changes))
						strictEqual((await request('PATCH', `/${table}/${record.id}`, { [name]: value })).status, 204);
					await assertChanged(record, 'in turn');
				}
			});
		});
	}
});
