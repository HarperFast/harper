/**
 * End-to-end tests for RocksDB and LMDB `getFromSource` fill capping and cross-database
 * transaction timestamp isolation.
 * https://github.com/HarperFast/harper/pull/5161
 */
import { suite, test, before, after } from 'node:test';
import { ok, strictEqual } from 'node:assert';
import { resolve } from 'node:path';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations
import { createApiClient } from '../apiTests/utils/client.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'sourcedfrom-write-after-ensure-loaded');
const ENGINES = ['rocksdb', 'lmdb'] as const;
const skipSuite = process.platform === 'win32';

interface Gate {
	arrived: Promise<void>;
	markArrived: () => void;
	releasePromise: Promise<void>;
	release: () => void;
}

function createGate(): Gate {
	let markArrived!: () => void;
	let release!: () => void;
	const arrived = new Promise<void>((resolve) => {
		markArrived = resolve;
	});
	const releasePromise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { arrived, markArrived, releasePromise, release };
}

async function untilArrived(gate: Gate, req: Promise<unknown>, label: string, timeoutMs = 30_000): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			gate.arrived,
			req.then(() => {
				throw new Error(`Handler finished before reaching ${label}`);
			}),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`)), timeoutMs);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function waitForCondition(condition: () => Promise<boolean>, timeoutMs = 15_000, intervalMs = 15): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await condition()) return;
		await sleep(intervalMs);
	}
	throw new Error(`Condition not met within ${timeoutMs}ms`);
}

for (const engine of ENGINES) {
	suite(`sourcedFrom write-after-ensureLoaded [${engine}]`, { skip: skipSuite }, (ctx: ContextWithHarper) => {
		const originRecords = new Map<string, { id: string; value: string }>();
		const originHits = new Map<string, number>();
		const itemGates = new Map<string, Gate>();
		const checkpoints = new Map<string, Gate>();
		let origin: http.Server;
		let restURL: string;
		let headers: Record<string, string>;

		function armItemGate(id: string): Gate {
			const gate = createGate();
			itemGates.set(id, gate);
			return gate;
		}

		function armCheckpoint(name: string): Gate {
			const gate = createGate();
			checkpoints.set(name, gate);
			return gate;
		}

		async function requestJSON(method: string, path: string, body?: unknown): Promise<any> {
			const response = await fetch(`${restURL}${path}`, {
				method,
				headers: {
					Authorization: headers.Authorization,
					...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
				},
				body: body !== undefined ? JSON.stringify(body) : undefined,
				signal: AbortSignal.timeout(30_000),
			});
			const text = await response.text();
			ok(response.ok, `${method} ${path} failed (${response.status}): ${text}`);
			return text ? JSON.parse(text) : undefined;
		}

		async function inspect(id: string): Promise<{
			engine: string;
			exists: boolean;
			value: string | null;
			invalidated: boolean;
			version: number | null;
			hasLock: boolean;
			parkedWaiters: number;
		}> {
			return requestJSON('GET', `/Inspect/${encodeURIComponent(id)}`);
		}

		async function settledInspect(id: string) {
			await waitForCondition(async () => !(await inspect(id)).hasLock);
			return inspect(id);
		}

		before(async () => {
			origin = http.createServer(async (req, res) => {
				try {
					const itemMatch = /^\/item\/(.+)$/.exec(req.url ?? '');
					if (itemMatch) {
						const id = decodeURIComponent(itemMatch[1]);
						originHits.set(id, (originHits.get(id) ?? 0) + 1);
						const gate = itemGates.get(id);
						if (gate) {
							itemGates.delete(id);
							gate.markArrived();
							await gate.releasePromise;
							if (res.destroyed) return;
						}
						const record = originRecords.get(id);
						if (!record) {
							res.writeHead(404).end();
							return;
						}
						res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(record));
						return;
					}
					const checkpointMatch = /^\/checkpoint\/(.+)$/.exec(req.url ?? '');
					if (checkpointMatch) {
						const name = decodeURIComponent(checkpointMatch[1]);
						const gate = checkpoints.get(name);
						if (gate) {
							checkpoints.delete(name);
							gate.markArrived();
							await gate.releasePromise;
							if (res.destroyed) return;
						}
						res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
						return;
					}
					res.writeHead(404).end();
				} catch (error: any) {
					res.writeHead(500).end(String(error?.message ?? error));
				}
			});
			await new Promise<void>((listening) => origin.listen(0, '127.0.0.1', listening));
			const originPort = (origin.address() as AddressInfo).port;
			await setupHarperWithFixture(ctx, FIXTURE_PATH, {
				config: { threads: { count: 1 } },
				env: { HARPER_STORAGE_ENGINE: engine, ORIGIN_PORT: String(originPort) },
			});
			const client = createApiClient(ctx.harper);
			restURL = client.restURL.replace(/\/$/, '');
			headers = client.headers;

			await waitForCondition(async () => {
				try {
					const info = await requestJSON('GET', '/Inspect/');
					return info?.engine === engine;
				} catch {
					return false;
				}
			}, 60_000);

			originRecords.set('warm', { id: 'warm', value: 'warm-val' });
			await requestJSON('GET', '/CacheB/warm');
			await settledInspect('warm');
		});

		after(async () => {
			for (const gate of itemGates.values()) gate.release();
			for (const gate of checkpoints.values()) gate.release();
			itemGates.clear();
			checkpoints.clear();
			try {
				await teardownHarper(ctx);
			} finally {
				if (origin) await new Promise((closed) => origin.close(closed));
			}
		});

		test('requested storage engine is active', async () => {
			const info = await requestJSON('GET', '/Inspect/');
			strictEqual(info.engine, engine);
		});

		test('(a) stale snapshot with concurrent invalidation before fetch and mid-fill pin clears INVALIDATED', async () => {
			const id = 'arm-a-inv';
			originRecords.set(id, { id, value: 'source-a-inv' });
			originHits.delete(id);
			const afterSnapshot = armCheckpoint(`${id}:after-snapshot`);
			const itemGate = armItemGate(id);
			const pinNow = armCheckpoint(`${id}:pin-now`);
			const pinned = armCheckpoint(`${id}:pinned`);

			const req = requestJSON('POST', '/StaleSnapshotMidFillPin/', {
				id,
				warmId: 'warm',
				pinId: `${id}-pin`,
			});
			try {
				await untilArrived(afterSnapshot, req, `${id}:after-snapshot`);
				await requestJSON('PUT', `/CacheB/${id}`, { id, value: 'concurrent-seed' });
				await requestJSON('POST', `/InvalidateB/${id}`);
				strictEqual((await inspect(id)).invalidated, true, 'precondition: record must be INVALIDATED before fetch');
				afterSnapshot.release();

				await untilArrived(itemGate, req, `${id}:item-gate`);
				const beforeRelease = await inspect(id);
				strictEqual(beforeRelease.invalidated, true, 'precondition: record must still be INVALIDATED at gate');
				pinNow.release();
				await untilArrived(pinned, req, `${id}:pinned`);
				pinned.release();
				itemGate.release();

				const result = await req;
				strictEqual(result.value, 'source-a-inv');
				if (engine === 'rocksdb')
					ok(
						result.pinTimestamp > 0 && result.pinTimestamp < beforeRelease.version!,
						'the pin must precede the invalidation, or the committed-version probe is not exercised'
					);
			} finally {
				afterSnapshot.release();
				pinNow.release();
				pinned.release();
				itemGate.release();
			}

			const settled = await settledInspect(id);
			strictEqual(settled.invalidated, false);
			strictEqual(settled.value, 'source-a-inv');
			const followUp = await requestJSON('GET', `/CacheB/${id}`);
			strictEqual(followUp.value, 'source-a-inv');
			strictEqual(originHits.get(id), 1, 'follow-up read must hit cache instead of re-fetching');
		});

		test('(a) stale snapshot with earlier concurrent put before fetch and mid-fill pin keeps fresher fill', async () => {
			const id = 'arm-a-put';
			originRecords.set(id, { id, value: 'source-a-newer' });
			originHits.delete(id);
			const afterSnapshot = armCheckpoint(`${id}:after-snapshot`);
			const itemGate = armItemGate(id);
			const pinNow = armCheckpoint(`${id}:pin-now`);
			const pinned = armCheckpoint(`${id}:pinned`);

			const req = requestJSON('POST', '/StaleSnapshotMidFillPin/', {
				id,
				warmId: 'warm',
				pinId: `${id}-pin`,
			});
			try {
				await untilArrived(afterSnapshot, req, `${id}:after-snapshot`);
				await requestJSON('PUT', `/CacheB/${id}`, { id, value: 'concurrent-earlier' });
				strictEqual((await inspect(id)).value, 'concurrent-earlier');
				afterSnapshot.release();

				await untilArrived(itemGate, req, `${id}:item-gate`);
				const beforeRelease = await inspect(id);
				strictEqual(beforeRelease.value, 'concurrent-earlier');
				pinNow.release();
				await untilArrived(pinned, req, `${id}:pinned`);
				pinned.release();
				itemGate.release();

				const result = await req;
				strictEqual(result.value, 'source-a-newer');
				if (engine === 'rocksdb')
					ok(
						result.pinTimestamp > 0 && result.pinTimestamp < beforeRelease.version!,
						'the pin must precede the concurrent put, or the committed-version probe is not exercised'
					);
			} finally {
				afterSnapshot.release();
				pinNow.release();
				pinned.release();
				itemGate.release();
			}

			const settled = await settledInspect(id);
			strictEqual(settled.invalidated, false);
			strictEqual(settled.value, 'source-a-newer');
		});

		test('(b) stale snapshot with concurrent newer put during source call keeps the newer write', async () => {
			const id = 'arm-b-newer';
			originRecords.set(id, { id, value: 'source-b-older' });
			originHits.delete(id);
			const afterSnapshot = armCheckpoint(`${id}:after-snapshot`);
			const itemGate = armItemGate(id);
			const pinNow = armCheckpoint(`${id}:pin-now`);
			const pinned = armCheckpoint(`${id}:pinned`);

			const req = requestJSON('POST', '/StaleSnapshotMidFillPin/', {
				id,
				warmId: 'warm',
				pinId: `${id}-pin`,
			});
			try {
				await untilArrived(afterSnapshot, req, `${id}:after-snapshot`);
				strictEqual((await inspect(id)).exists, false);
				afterSnapshot.release();

				await untilArrived(itemGate, req, `${id}:item-gate`);
				await requestJSON('PUT', `/CacheB/${id}`, { id, value: 'concurrent-newer' });
				strictEqual((await inspect(id)).value, 'concurrent-newer');
				pinNow.release();
				await untilArrived(pinned, req, `${id}:pinned`);
				pinned.release();
				itemGate.release();

				await req;
			} finally {
				afterSnapshot.release();
				pinNow.release();
				pinned.release();
				itemGate.release();
			}

			const settled = await settledInspect(id);
			strictEqual(settled.invalidated, false);
			strictEqual(settled.value, 'concurrent-newer');
		});

		test('(c) cross-DB write in database A then ensureLoaded() + put() in database B after concurrent invalidation', async () => {
			const id = 'arm-c-before';
			originRecords.set(id, { id, value: 'source-c-before' });
			const beforeFetch = armCheckpoint(`${id}:before-fetch`);

			const req = requestJSON('POST', '/CrossDbEnsureLoaded/', {
				id,
				otherId: 'other-c1',
				warmId: 'warm',
				writeValue: 'written-c-before',
				invalidateBeforeFetch: true,
			});
			try {
				await untilArrived(beforeFetch, req, `${id}:before-fetch`);
				await requestJSON('PUT', `/CacheB/${id}`, { id, value: 'seed-c1' });
				await requestJSON('POST', `/InvalidateB/${id}`);
				strictEqual((await inspect(id)).invalidated, true);
				beforeFetch.release();
				await req;
			} finally {
				beforeFetch.release();
			}

			const settled = await settledInspect(id);
			strictEqual(settled.invalidated, false);
			strictEqual(settled.value, 'written-c-before');
			const readBack = await requestJSON('GET', `/CacheB/${id}`);
			strictEqual(readBack.value, 'written-c-before');
			const otherRow = await requestJSON('GET', '/OtherA/other-c1');
			strictEqual(otherRow.value, 'from-a');
		});

		test('(c) cross-DB write in database A then ensureLoaded() + put() in database B with invalidation during source call', async () => {
			const id = 'arm-c-during';
			originRecords.set(id, { id, value: 'source-c-during' });
			const itemGate = armItemGate(id);

			const req = requestJSON('POST', '/CrossDbEnsureLoaded/', {
				id,
				otherId: 'other-c2',
				writeValue: 'written-c-during',
			});
			try {
				await untilArrived(itemGate, req, `${id}:item-gate`);
				await requestJSON('PUT', `/CacheB/${id}`, { id, value: 'seed-c2' });
				await requestJSON('POST', `/InvalidateB/${id}`);
				strictEqual((await inspect(id)).invalidated, true);
				itemGate.release();
				await req;
			} finally {
				itemGate.release();
			}

			const settled = await settledInspect(id);
			strictEqual(settled.invalidated, false);
			strictEqual(settled.value, 'written-c-during');
			const otherRow = await requestJSON('GET', '/OtherA/other-c2');
			strictEqual(otherRow.value, 'from-a');
		});

		test('(d) cross-DB write in database A with read-only caching table read in database B leaves row valid', async () => {
			const id = 'arm-d-read';
			originRecords.set(id, { id, value: 'source-d' });
			originHits.delete(id);
			const beforeFetch = armCheckpoint(`${id}:before-fetch`);

			const req = requestJSON('POST', '/CrossDbEnsureLoaded/', {
				id,
				otherId: 'other-d',
				warmId: 'warm',
				invalidateBeforeFetch: true,
			});
			try {
				await untilArrived(beforeFetch, req, `${id}:before-fetch`);
				await requestJSON('PUT', `/CacheB/${id}`, { id, value: 'seed-d' });
				await requestJSON('POST', `/InvalidateB/${id}`);
				strictEqual((await inspect(id)).invalidated, true);
				beforeFetch.release();
				const result = await req;
				strictEqual(result.value, 'source-d');
			} finally {
				beforeFetch.release();
			}

			const settled = await settledInspect(id);
			strictEqual(settled.invalidated, false);
			strictEqual(settled.value, 'source-d');
			const followUp = await requestJSON('GET', `/CacheB/${id}`);
			strictEqual(followUp.value, 'source-d');
			strictEqual(originHits.get(id), 1);
		});

		test('(e) control: true older-clock waiter keeps write after waiting on another request fill', async () => {
			const id = 'arm-e-waiter';
			originRecords.set(id, { id, value: 'source-e-waiter' });
			originHits.delete(id);
			const waitNow = armCheckpoint(`${id}:wait-now`);
			const itemGate = armItemGate(id);

			const waiterReq = requestJSON('POST', '/WaiterEnsureLoaded/', {
				id,
				warmId: 'warm',
				writeValue: 'waiter-write',
			});
			let leaderReq: Promise<any> | undefined;
			try {
				await untilArrived(waitNow, waiterReq, `${id}:wait-now`);
				leaderReq = requestJSON('GET', `/CacheB/${id}`);
				await untilArrived(itemGate, leaderReq, `${id}:item-gate`);
				waitNow.release();
				await waitForCondition(async () => (await inspect(id)).parkedWaiters >= 1);
				itemGate.release();
				await Promise.all([leaderReq, waiterReq]);
			} finally {
				waitNow.release();
				itemGate.release();
				await leaderReq?.catch(() => {});
			}

			const settled = await settledInspect(id);
			strictEqual(settled.invalidated, false);
			strictEqual(settled.value, 'waiter-write');
			strictEqual(originHits.get(id), 1, 'waiter must coalesce onto the in-flight source fill');
		});

		test('(e) control: single-database ensureLoaded() + put() keeps the write', async () => {
			const id = 'arm-e-single';
			originRecords.set(id, { id, value: 'source-e-single' });
			originHits.delete(id);
			await requestJSON('POST', '/SingleDbEnsureLoaded/', {
				id,
				writeValue: 'single-db-write',
			});
			const settled = await settledInspect(id);
			strictEqual(settled.invalidated, false);
			strictEqual(settled.value, 'single-db-write');
			strictEqual(originHits.get(id), 1);
		});

		test('(e) control: pinned transaction reading the same cold key twice keeps its later write', async () => {
			const id = 'arm-e-repeat-cold';
			originRecords.set(id, { id, value: 'source-e-repeat' });
			originHits.delete(id);
			const afterFirstFill = armCheckpoint(`${id}:after-first-fill`);

			const req = requestJSON('POST', '/RepeatColdPinned/', {
				id,
				pinId: `${id}-pin`,
				writeValue: 'repeat-cold-write',
			});
			try {
				await untilArrived(afterFirstFill, req, `${id}:after-first-fill`);
				const first = await settledInspect(id);
				strictEqual(first.value, 'source-e-repeat');
				afterFirstFill.release();
				await req;
			} finally {
				afterFirstFill.release();
			}

			if (engine === 'rocksdb')
				strictEqual(
					originHits.get(id),
					2,
					'the second read must re-fetch, or the committed-version probe is not exercised'
				);
			const settled = await settledInspect(id);
			strictEqual(settled.invalidated, false);
			strictEqual(settled.value, 'repeat-cold-write');
		});
	});
}
