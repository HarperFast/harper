/**
 * A collection query over a caching table whose origin answers `Cache-Control: max-age=0`: each record the
 * query finds expired is fetched at most once and served as fetched, as a get serves it.
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok } from 'node:assert';
import { resolve } from 'node:path';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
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
			const count = (originRequests.get(id) ?? 0) + 1;
			originRequests.set(id, count);
			res.writeHead(200, {
				'content-type': 'application/json',
				'cache-control': `max-age=${count > RUNAWAY ? 3600 : 0}`,
			});
			res.flushHeaders();
			// the source stamps its expiry when the headers arrive, so it is already past when the body does
			setTimeout(() => res.end(JSON.stringify({ id, name: 'from origin' })), 5);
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

	async function getJSON(path: string) {
		const response = await fetch(`${restURL}/${path}`, { headers, signal: AbortSignal.timeout(30_000) });
		const body = await response.text();
		if (response.status !== 200) throw new Error(`${path} answered ${response.status} ${body}`);
		return JSON.parse(body);
	}

	test('each expired record is fetched at most once per query', async () => {
		for (const id of ['a', 'b']) deepStrictEqual(await getJSON(`ExpiringCache/${id}`), { id, name: 'from origin' });
		deepStrictEqual(Object.fromEntries(originRequests), { a: 1, b: 1 });
		for (const query of ['ExpiringCache/?name=from%20origin', 'ExpiringCache/?select(id,name)']) {
			const before = Object.fromEntries(originRequests);
			const records = await getJSON(query);
			deepStrictEqual(
				records.sort((x: any, y: any) => (x.id < y.id ? -1 : 1)),
				[
					{ id: 'a', name: 'from origin' },
					{ id: 'b', name: 'from origin' },
				],
				query
			);
			// none when the query shared a fill still holding the record lock
			for (const id of ['a', 'b']) {
				const fetches = originRequests.get(id)! - before[id];
				ok(fetches <= 1, `${query} fetched ${id} ${fetches} times`);
			}
		}
	});
});
