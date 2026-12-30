/**
 * sourcedFrom cache WRITE / write-through semantics.
 *
 * Prior waves covered the READ side of a sourcedFrom cache. This probes the WRITE
 * side: when you PUT / PATCH / DELETE a record on a cache table that is sourcedFrom()
 * an external origin, does the write reach the ORIGIN (write-through), only update
 * the local cache (cache-only / silent divergence from the system of record), or error?
 *
 * The in-test origin (Node http.createServer) is the SYSTEM OF RECORD. It owns a Map
 * store and a write log; every GET/PUT/DELETE it receives is recorded with op+id+value,
 * so the test reads back EXACTLY which writes propagated, independent of Harper's HTTP
 * response.
 *
 * Two cache tables share that origin but differ in the SOURCE resource (fixture resources.js):
 *   CacheWT — source defines get() + put() + delete()  => write-through expected
 *   CacheRO — source defines ONLY get()                => write-through impossible
 *
 * Matrix probed (create / update / delete) x (resident / cold) x {write-through, cache-only, rejected},
 * plus read-after-write consistency on the cache. resident = key was read from origin first (cache
 * populated); cold = key was NEVER read from origin before the write.
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient } from '../apiTests/utils/client.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'sourcedfrom-write-through');
const skipSuite = process.platform === 'win32';

interface WriteLogEntry {
	op: 'PUT' | 'DELETE';
	id: string;
	value?: unknown;
}

interface ResultRow {
	scenario: string;
	table: string;
	op: string;
	state: string;
	httpStatus: number | string;
	originWrites: string; // what the origin actually received for this id
	cacheAfter: string; // what the cache returns after the write
	originAfter: string; // what the origin store holds after the write
	verdict: string;
}

suite('sourcedFrom cache WRITE semantics', { skip: skipSuite }, (ctx: ContextWithHarper) => {
	let client: ReturnType<typeof createApiClient>;
	let restURL: string;
	let headers: Record<string, string>;
	let server: http.Server;
	let originPort: number;

	// ---- ORIGIN = system of record: a store + a write log, all in the test process ----
	const store = new Map<string, { id: string; value: unknown }>();
	const recordStore = new Map<string, Record<string, unknown>>();
	const recordHits = { get: new Map<string, number>(), put: new Map<string, number>() };
	const writeLog: WriteLogEntry[] = [];
	const getHits = new Map<string, number>();

	const results: ResultRow[] = [];

	function startServer(): Promise<void> {
		return new Promise((r) =>
			server.listen(0, '127.0.0.1', () => {
				originPort = (server.address() as AddressInfo).port;
				r();
			})
		);
	}
	function stopServer(): Promise<void> {
		return new Promise((r) => server.close(() => r()));
	}
	function writesFor(id: string): WriteLogEntry[] {
		return writeLog.filter((w) => w.id === id);
	}

	/** Raw REST request so we see exact status without supertest throwing. */
	async function rest(
		method: string,
		path: string,
		body?: unknown,
		timeoutMs = 15_000
	): Promise<{ status: number | string; body: string }> {
		const ac = new AbortController();
		const t = setTimeout(() => ac.abort(), timeoutMs);
		try {
			const res = await fetch(restURL + path, {
				method,
				headers: { ...headers, 'content-type': 'application/json' },
				body: body == null ? undefined : JSON.stringify(body),
				signal: ac.signal,
			});
			const text = await res.text();
			return { status: res.status, body: text };
		} catch (e: any) {
			return { status: e?.name === 'AbortError' ? 'CLIENT-ABORT' : `ERR:${e?.message}`, body: '' };
		} finally {
			clearTimeout(t);
		}
	}

	function originSnapshot(id: string): string {
		const v = store.get(id);
		return v ? `value=${JSON.stringify(v.value)}` : 'ABSENT';
	}

	before(async () => {
		server = http.createServer((req, res) => {
			const recMatch = /^\/record\/(.+)$/.exec(req.url ?? '');
			if (recMatch) {
				const id = decodeURIComponent(recMatch[1]);
				const chunks: Buffer[] = [];
				req.on('data', (c) => chunks.push(c as Buffer));
				req.on('end', () => {
					const raw = Buffer.concat(chunks).toString('utf8');
					if (req.method === 'GET') {
						recordHits.get.set(id, (recordHits.get.get(id) ?? 0) + 1);
						const rec = recordStore.get(id);
						if (!rec) {
							res.writeHead(404).end('not found');
							return;
						}
						res.writeHead(200, { 'content-type': 'application/json' });
						res.end(JSON.stringify(rec));
						return;
					}
					if (req.method === 'PUT') {
						recordHits.put.set(id, (recordHits.put.get(id) ?? 0) + 1);
						let parsed: any;
						try {
							parsed = JSON.parse(raw);
						} catch {
							res.writeHead(400).end('not JSON');
							return;
						}
						recordStore.set(id, { ...parsed });
						res.writeHead(200, { 'content-type': 'application/json' });
						res.end(JSON.stringify(parsed));
						return;
					}
					res.writeHead(405).end('method not allowed');
				});
				return;
			}
			const m = /^\/item\/(.+)$/.exec(req.url ?? '');
			if (!m) {
				res.writeHead(404).end('no');
				return;
			}
			const id = decodeURIComponent(m[1]);
			const chunks: Buffer[] = [];
			req.on('data', (c) => chunks.push(c as Buffer));
			req.on('end', () => {
				const raw = Buffer.concat(chunks).toString('utf8');
				if (req.method === 'GET') {
					getHits.set(id, (getHits.get(id) ?? 0) + 1);
					const rec = store.get(id);
					if (!rec) {
						res.writeHead(404).end('not found');
						return;
					}
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify(rec));
					return;
				}
				if (req.method === 'PUT') {
					let parsed: any = {};
					try {
						parsed = raw ? JSON.parse(raw) : {};
					} catch {
						parsed = { value: raw };
					}
					store.set(id, { id, value: parsed.value });
					writeLog.push({ op: 'PUT', id, value: parsed.value });
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ id, value: parsed.value }));
					return;
				}
				if (req.method === 'DELETE') {
					store.delete(id);
					writeLog.push({ op: 'DELETE', id });
					res.writeHead(204).end();
					return;
				}
				res.writeHead(405).end('method not allowed');
			});
		});
		await startServer();

		await setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: {},
			env: { QA147_ORIGIN_PORT: String(originPort) },
		});
		client = createApiClient(ctx.harper);
		restURL = client.restURL.replace(/\/$/, '');
		headers = client.headers;

		// readiness poll
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			const r = await rest('GET', '/CacheWT/__ready__', undefined, 4_000);
			if (r.status === 200 || r.status === 404) break;
			await sleep(250);
		}
	});

	after(async () => {
		console.log('\n================ sourcedFrom CACHE-WRITE SEMANTICS MATRIX ================');
		console.log(
			'scenario                         | table   | op     | state    | http  | origin-writes-for-id        | cache-after            | origin-after          | verdict'
		);
		console.log(
			'---------------------------------+---------+--------+----------+-------+-----------------------------+------------------------+-----------------------+--------------------'
		);
		for (const r of results) {
			console.log(
				`${r.scenario.padEnd(32)} | ${r.table.padEnd(7)} | ${r.op.padEnd(6)} | ${r.state.padEnd(8)} | ${String(
					r.httpStatus
				).padEnd(
					5
				)} | ${r.originWrites.padEnd(27)} | ${r.cacheAfter.padEnd(22)} | ${r.originAfter.padEnd(21)} | ${r.verdict}`
			);
		}
		console.log('====================================================================\n');
		try {
			await teardownHarper(ctx);
		} finally {
			await stopServer();
		}
	});

	/** Make a key cache-RESIDENT by seeding the origin and doing a cold read so the cache populates. */
	async function makeResident(table: string, id: string, seedValue: string) {
		store.set(id, { id, value: seedValue });
		const r = await rest('GET', `/${table}/${id}`);
		ok(r.status === 200, `expected residency read 200 for ${table}/${id}, got ${r.status}`);
	}

	function verdictFor(opTookEffectAtOrigin: boolean, httpStatus: number | string, expectOriginWrite: boolean): string {
		const http2xx = typeof httpStatus === 'number' && httpStatus >= 200 && httpStatus < 300;
		if (!http2xx) return opTookEffectAtOrigin ? 'REJECTED(but-origin-wrote!)' : 'REJECTED';
		if (opTookEffectAtOrigin) return 'WRITE-THROUGH';
		return expectOriginWrite ? 'SILENT-DIVERGENCE' : 'CACHE-ONLY';
	}

	// ============================================================ CacheWT (write-through source)
	test('WT-1 CREATE cold key (never read): PUT new id -> reaches origin?', async () => {
		const id = 'wt-create-cold';
		writeLog.length = 0;
		const r = await rest('PUT', `/CacheWT/${id}`, { id, value: 'created-cold' });
		await sleep(150);
		const cache = await rest('GET', `/CacheWT/${id}`);
		const w = writesFor(id);
		const row: ResultRow = {
			scenario: 'WT-1 create cold',
			table: 'CacheWT',
			op: 'PUT',
			state: 'cold',
			httpStatus: r.status,
			originWrites: w.map((x) => x.op).join(',') || 'NONE',
			cacheAfter: `${cache.status}:${cache.body.slice(0, 30)}`,
			originAfter: originSnapshot(id),
			verdict: verdictFor(
				w.some((x) => x.op === 'PUT'),
				r.status,
				true
			),
		};
		results.push(row);
		// CacheWT source defines put(): a cold create must reach the origin.
		strictEqual(row.verdict, 'WRITE-THROUGH', `expected write-through, got ${row.verdict}`);
		strictEqual(originSnapshot(id), 'value="created-cold"');
	});

	test('WT-2 CREATE then READ-AFTER-WRITE consistency', async () => {
		const id = 'wt-raw';
		writeLog.length = 0;
		const w0 = await rest('PUT', `/CacheWT/${id}`, { id, value: 'v-raw' });
		const cache = await rest('GET', `/CacheWT/${id}`);
		let consistent = false;
		try {
			consistent = JSON.parse(cache.body)?.value === 'v-raw';
		} catch {
			/* ignore */
		}
		const row: ResultRow = {
			scenario: 'WT-2 read-after-write',
			table: 'CacheWT',
			op: 'PUT',
			state: 'cold',
			httpStatus: w0.status,
			originWrites:
				writesFor(id)
					.map((x) => x.op)
					.join(',') || 'NONE',
			cacheAfter: `${cache.status}:${cache.body.slice(0, 30)}`,
			originAfter: originSnapshot(id),
			verdict: consistent ? 'RAW-CONSISTENT' : 'RAW-STALE/INCONSISTENT',
		};
		results.push(row);
		// A read immediately after the write must see the just-written value, not a stale/absent one.
		strictEqual(row.verdict, 'RAW-CONSISTENT', `expected read-after-write consistency, got ${row.verdict}`);
	});

	test('WT-3 UPDATE resident key: PUT over a populated key -> reaches origin?', async () => {
		const id = 'wt-update-resident';
		await makeResident('CacheWT', id, 'origin-seed');
		writeLog.length = 0;
		const r = await rest('PUT', `/CacheWT/${id}`, { id, value: 'updated-resident' });
		await sleep(150);
		const cache = await rest('GET', `/CacheWT/${id}`);
		const w = writesFor(id);
		const row: ResultRow = {
			scenario: 'WT-3 update resident',
			table: 'CacheWT',
			op: 'PUT',
			state: 'resident',
			httpStatus: r.status,
			originWrites: w.map((x) => `${x.op}(${JSON.stringify(x.value)})`).join(',') || 'NONE',
			cacheAfter: `${cache.status}:${cache.body.slice(0, 30)}`,
			originAfter: originSnapshot(id),
			verdict: verdictFor(
				w.some((x) => x.op === 'PUT'),
				r.status,
				true
			),
		};
		results.push(row);
		strictEqual(row.verdict, 'WRITE-THROUGH', `expected write-through, got ${row.verdict}`);
		strictEqual(originSnapshot(id), 'value="updated-resident"');
	});

	test('WT-4 DELETE resident key -> deletes at origin?', async () => {
		const id = 'wt-delete-resident';
		await makeResident('CacheWT', id, 'to-be-deleted');
		writeLog.length = 0;
		const r = await rest('DELETE', `/CacheWT/${id}`);
		await sleep(150);
		const w = writesFor(id);
		const row: ResultRow = {
			scenario: 'WT-4 delete resident',
			table: 'CacheWT',
			op: 'DELETE',
			state: 'resident',
			httpStatus: r.status,
			originWrites: w.map((x) => x.op).join(',') || 'NONE',
			cacheAfter: 'n/a',
			originAfter: originSnapshot(id),
			verdict: verdictFor(
				w.some((x) => x.op === 'DELETE'),
				r.status,
				true
			),
		};
		results.push(row);
		strictEqual(row.verdict, 'WRITE-THROUGH', `expected write-through delete, got ${row.verdict}`);
		strictEqual(originSnapshot(id), 'ABSENT');
	});

	test('WT-5 DELETE cold key (never read) -> deletes at origin?', async () => {
		const id = 'wt-delete-cold';
		store.set(id, { id, value: 'exists-at-origin-only' }); // present at origin, never cached
		writeLog.length = 0;
		const r = await rest('DELETE', `/CacheWT/${id}`);
		await sleep(150);
		const w = writesFor(id);
		const row: ResultRow = {
			scenario: 'WT-5 delete cold',
			table: 'CacheWT',
			op: 'DELETE',
			state: 'cold',
			httpStatus: r.status,
			originWrites: w.map((x) => x.op).join(',') || 'NONE',
			cacheAfter: 'n/a',
			originAfter: originSnapshot(id),
			verdict: verdictFor(
				w.some((x) => x.op === 'DELETE'),
				r.status,
				true
			),
		};
		results.push(row);
		// Even without a residency read, a delete against CacheWT must still forward to the origin.
		strictEqual(row.verdict, 'WRITE-THROUGH', `expected write-through delete, got ${row.verdict}`);
		strictEqual(originSnapshot(id), 'ABSENT');
	});

	// ============================================================ CacheRO (read-only source: no put/delete)
	test('RO-1 CREATE cold key on read-only source -> cache-only, rejected, or SILENT divergence?', async () => {
		const id = 'ro-create-cold';
		writeLog.length = 0;
		const r = await rest('PUT', `/CacheRO/${id}`, { id, value: 'ro-created' });
		await sleep(150);
		const cache = await rest('GET', `/CacheRO/${id}`);
		const w = writesFor(id);
		const row: ResultRow = {
			scenario: 'RO-1 create cold (no source.put)',
			table: 'CacheRO',
			op: 'PUT',
			state: 'cold',
			httpStatus: r.status,
			originWrites: w.map((x) => x.op).join(',') || 'NONE',
			cacheAfter: `${cache.status}:${cache.body.slice(0, 30)}`,
			originAfter: originSnapshot(id),
			verdict: verdictFor(w.length > 0, r.status, true),
		};
		results.push(row);
		// No source.put(): the write must never silently reach the origin, and Harper rejects it.
		ok(w.length === 0, 'origin must not receive a write for a source with no put()');
		strictEqual(row.verdict, 'REJECTED', `expected rejection with no origin write, got ${row.verdict}`);
	});

	test('RO-2 UPDATE resident key on read-only source -> silent divergence?', async () => {
		const id = 'ro-update-resident';
		await makeResident('CacheRO', id, 'ro-origin-seed');
		writeLog.length = 0;
		const r = await rest('PUT', `/CacheRO/${id}`, { id, value: 'ro-updated' });
		await sleep(150);
		const cache = await rest('GET', `/CacheRO/${id}`);
		let cacheVal: unknown;
		try {
			cacheVal = JSON.parse(cache.body)?.value;
		} catch {
			/* ignore */
		}
		const w = writesFor(id);
		const cacheShowsNew = cacheVal === 'ro-updated';
		const originStillOld = store.get(id)?.value === 'ro-origin-seed';
		const row: ResultRow = {
			scenario: 'RO-2 update resident (no source.put)',
			table: 'CacheRO',
			op: 'PUT',
			state: 'resident',
			httpStatus: r.status,
			originWrites: w.map((x) => x.op).join(',') || 'NONE',
			cacheAfter: `${cache.status}:val=${JSON.stringify(cacheVal)}`,
			originAfter: originSnapshot(id),
			verdict:
				w.length === 0 && cacheShowsNew && originStillOld
					? 'SILENT-DIVERGENCE'
					: verdictFor(w.length > 0, r.status, true),
		};
		results.push(row);
		// No source.put(): update on a resident key must not reach the origin, and Harper rejects it
		// rather than silently diverging the cache from the system of record.
		ok(w.length === 0, 'origin must not receive a write for a source with no put()');
		strictEqual(row.verdict, 'REJECTED', `expected rejection, got ${row.verdict}`);
		strictEqual(originStillOld, true, 'origin value must remain unchanged');
	});

	test('RO-3 DELETE resident key on read-only source -> origin still has it?', async () => {
		const id = 'ro-delete-resident';
		await makeResident('CacheRO', id, 'ro-keep-at-origin');
		writeLog.length = 0;
		const r = await rest('DELETE', `/CacheRO/${id}`);
		await sleep(150);
		const cache = await rest('GET', `/CacheRO/${id}`); // may re-populate from origin
		const w = writesFor(id);
		const row: ResultRow = {
			scenario: 'RO-3 delete resident (no source.delete)',
			table: 'CacheRO',
			op: 'DELETE',
			state: 'resident',
			httpStatus: r.status,
			originWrites: w.map((x) => x.op).join(',') || 'NONE',
			cacheAfter: `${cache.status}:${cache.body.slice(0, 30)}`,
			originAfter: originSnapshot(id),
			verdict:
				w.length === 0 && store.has(id)
					? 'CACHE-ONLY-DELETE(origin-retains)'
					: verdictFor(
							w.some((x) => x.op === 'DELETE'),
							r.status,
							true
						),
		};
		results.push(row);
		// No source.delete(): the origin must never lose the record, and a re-read must still find it.
		ok(w.length === 0, 'origin must not receive a delete for a source with no delete()');
		strictEqual(
			row.verdict,
			'CACHE-ONLY-DELETE(origin-retains)',
			`expected origin to retain the record, got ${row.verdict}`
		);
		strictEqual(store.has(id), true, 'origin must still hold the record');
		strictEqual(cache.status, 200, 're-read after rejected delete must still find the record');
	});

	test('RO-4 PATCH resident key on read-only source -> divergence?', async () => {
		const id = 'ro-patch-resident';
		await makeResident('CacheRO', id, 'ro-patch-seed');
		writeLog.length = 0;
		const r = await rest('PATCH', `/CacheRO/${id}`, { value: 'ro-patched' });
		await sleep(150);
		const cache = await rest('GET', `/CacheRO/${id}`);
		let cacheVal: unknown;
		try {
			cacheVal = JSON.parse(cache.body)?.value;
		} catch {
			/* ignore */
		}
		const w = writesFor(id);
		const originStillSeed = store.get(id)?.value === 'ro-patch-seed';
		const row: ResultRow = {
			scenario: 'RO-4 patch resident (no source.patch)',
			table: 'CacheRO',
			op: 'PATCH',
			state: 'resident',
			httpStatus: r.status,
			originWrites: w.map((x) => x.op).join(',') || 'NONE',
			cacheAfter: `${cache.status}:val=${JSON.stringify(cacheVal)}`,
			originAfter: originSnapshot(id),
			verdict:
				w.length === 0 && cacheVal === 'ro-patched' && originStillSeed
					? 'SILENT-DIVERGENCE'
					: verdictFor(w.length > 0, r.status, true),
		};
		results.push(row);
		// No source.patch(): the origin must never diverge from the cache; PATCH is rejected outright.
		ok(w.length === 0, 'origin must not receive a write for a source with no patch()');
		strictEqual(row.verdict, 'REJECTED', `expected rejection, got ${row.verdict}`);
		strictEqual(originStillSeed, true, 'origin value must remain unchanged');
	});

	// client.headers already carries 'Content-Type': 'application/json'; lowercase would duplicate it in fetch()
	const jsonRest = async (method: string, path: string, body?: unknown, extra?: Record<string, string>) => {
		const res = await fetch(restURL + path, {
			method,
			headers: { ...headers, ...extra },
			body: body == null ? undefined : JSON.stringify(body),
		});
		return { status: res.status, body: await res.text() };
	};

	test('RES-1 two sequential cold PATCHes on residency put-only table preserve untouched origin fields (harper#5709)', async () => {
		const id = 'res-cold-1';
		recordStore.set(id, { id, title: 'orig', price: 1, sku: 'keep-sku' });
		recordHits.get.delete(id);
		recordHits.put.delete(id);

		const r1 = await jsonRest('PATCH', `/CacheResidencyPutOnly/${id}`, { title: 'one' });
		strictEqual(r1.status, 204);
		strictEqual(recordHits.get.get(id), 1);
		strictEqual(recordHits.put.get(id), 1);
		strictEqual(recordStore.get(id)?.title, 'one');
		strictEqual(recordStore.get(id)?.price, 1);
		strictEqual(recordStore.get(id)?.sku, 'keep-sku');

		const r2 = await jsonRest('PATCH', `/CacheResidencyPutOnly/${id}`, { price: 2 });
		strictEqual(r2.status, 204);
		strictEqual(recordHits.get.get(id), 2);
		strictEqual(recordHits.put.get(id), 2);
		strictEqual(recordStore.get(id)?.title, 'one');
		strictEqual(recordStore.get(id)?.price, 2);
		strictEqual(recordStore.get(id)?.sku, 'keep-sku');

		const r3 = await jsonRest(
			'PATCH',
			`/CacheResidencyPutOnly/${id}`,
			{ title: 'blocked' },
			{
				'Cache-Control': 'only-if-cached',
			}
		);
		strictEqual(r3.status, 504);
		strictEqual(recordHits.get.get(id), 2);
		strictEqual(recordHits.put.get(id), 2);
		strictEqual(recordStore.get(id)?.title, 'one');

		const r4 = await jsonRest(
			'PUT',
			`/CacheResidencyPutOnly/${id}`,
			{ id, title: 'replaced', price: 9, sku: 'new-sku' },
			{ 'Cache-Control': 'only-if-cached' }
		);
		strictEqual(r4.status, 204);
		strictEqual(recordHits.get.get(id), 2);
		strictEqual(recordHits.put.get(id), 3);
		strictEqual(recordStore.get(id)?.sku, 'new-sku');
	});

	test('RES-2 concurrent PATCHes of different fields on residency put-only table lose none of them (harper#5709)', async () => {
		const id = 'res-concurrent';
		recordStore.set(id, { id, title: 'orig', price: -1, sku: 'keep-sku' });
		const statuses = await Promise.all(
			Array.from({ length: 16 }, async (_, i) => {
				const { status } = await jsonRest(
					'PATCH',
					`/CacheResidencyPutOnly/${id}`,
					i % 2 ? { title: `t${i}` } : { price: i }
				);
				return status;
			})
		);
		deepStrictEqual([...new Set(statuses)], [204]);
		const stored = recordStore.get(id);
		ok(/^t\d+$/.test(String(stored?.title)), `a title PATCH was lost: ${JSON.stringify(stored)}`);
		ok(Number(stored?.price) >= 0, `a price PATCH was lost: ${JSON.stringify(stored)}`);
		strictEqual(stored?.sku, 'keep-sku');
	});
});
