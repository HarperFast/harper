/**
 * An origin answering `Cache-Control: max-age=0`, read through the documented per-record TTL pattern, makes
 * every cached record expired by the time a collection query checks it.
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual } from 'node:assert';
import { resolve } from 'node:path';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient } from '../apiTests/utils/client.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'sourcedfrom-expired-query');
// past this many fetches of one record the origin stops expiring it, so a runaway reload ends with a count
const RUNAWAY = 25;

suite('sourcedFrom collection query over records the origin expires at once', (ctx: ContextWithHarper) => {
	const originRequests = new Map<string, number>();
	let origin: http.Server;
	let restURL: string;
	let headers: Record<string, string>;

	before(async () => {
		origin = http.createServer((req, res) => {
			const id = decodeURIComponent(/^\/item\/(.+)$/.exec(req.url ?? '')?.[1] ?? '');
			const fetch = (originRequests.get(id) ?? 0) + 1;
			originRequests.set(id, fetch);
			res.writeHead(200, {
				'content-type': 'application/json',
				'cache-control': `max-age=${fetch > RUNAWAY ? 3600 : 0}`,
			});
			res.flushHeaders();
			// the source stamps its expiry when the headers arrive, so it is already past when the body does
			setTimeout(() => res.end(JSON.stringify({ id, name: 'from origin', fetch })), 5);
		});
		await new Promise<void>((listening) => origin.listen(0, '127.0.0.1', listening));
		await setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: { threads: { count: 1 } },
			env: { EXPIRING_ORIGIN_PORT: String((origin.address() as AddressInfo).port) },
		});
		const client = createApiClient(ctx.harper);
		restURL = client.restURL.replace(/\/$/, '');
		headers = client.headers;
	});

	after(async () => {
		try {
			await teardownHarper(ctx);
		} finally {
			await new Promise((closed) => origin.close(closed));
		}
	});

	async function getJSON(path: string, extraHeaders: Record<string, string> = {}) {
		const response = await fetch(`${restURL}/${path}`, {
			headers: { ...headers, ...extraHeaders },
			signal: AbortSignal.timeout(30_000),
		});
		const body = await response.text();
		if (response.status === 504 && extraHeaders['Cache-Control'] === 'only-if-cached') return undefined;
		if (response.status !== 200) throw new Error(`${path} answered ${response.status} ${body}`);
		return JSON.parse(body);
	}

	// a read that starts while a fill still holds the record lock shares that fill instead of fetching
	async function untilStored(fetch: number) {
		const deadline = Date.now() + 10_000;
		for (const id of ['a', 'b']) {
			while ((await getJSON(`ExpiringCache/${id}`, { 'Cache-Control': 'only-if-cached' }))?.fetch !== fetch) {
				if (Date.now() > deadline) throw new Error(`fetch ${fetch} of ${id} was never stored`);
				await delay(10);
			}
		}
	}

	test('each expired record is fetched once per query and served as fetched', async () => {
		for (const id of ['a', 'b'])
			deepStrictEqual(await getJSON(`ExpiringCache/${id}`), { id, name: 'from origin', fetch: 1 });
		let fetch = 1;
		for (const query of ['ExpiringCache/?name=from%20origin', 'ExpiringCache/?select(id,name,fetch)']) {
			await untilStored(fetch++);
			const records = await getJSON(query);
			deepStrictEqual(
				records.sort((x: any, y: any) => (x.id < y.id ? -1 : 1)),
				[
					{ id: 'a', name: 'from origin', fetch },
					{ id: 'b', name: 'from origin', fetch },
				],
				query
			);
			deepStrictEqual(Object.fromEntries(originRequests), { a: fetch, b: fetch }, query);
		}
	});
});
