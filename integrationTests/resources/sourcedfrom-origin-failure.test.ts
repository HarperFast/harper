// one worker thread, since requests on different threads share no fill
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient } from '../apiTests/utils/client.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'sourcedfrom-origin-failure');
const CONCURRENCY = 50;
const TIMEOUT_SECONDS = 2;

suite('sourcedFrom origin failures over REST', (ctx: ContextWithHarper) => {
	const originRequests = new Map<string, number>();
	let origin: http.Server;
	let restURL: string;
	let headers: Record<string, string>;

	before(async () => {
		origin = http.createServer((req, res) => {
			const id = decodeURIComponent(/^\/item\/(.+)$/.exec(req.url ?? '')?.[1] ?? '');
			originRequests.set(id, (originRequests.get(id) ?? 0) + 1);
			if (id.includes('hang')) return;
			if (id.startsWith('members-only') && req.headers['x-origin-user'] !== 'member')
				res.writeHead(403, { 'content-type': 'text/plain' }).end('members only');
			else if (id.includes('fail')) res.writeHead(500, { 'content-type': 'text/plain' }).end('origin broke');
			else if (id.includes('not-allowed')) res.writeHead(405, { 'content-type': 'text/plain' }).end('not here');
			else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, name: 'from origin' }));
		});
		await new Promise<void>((listening) => origin.listen(0, '127.0.0.1', listening));
		await setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: { threads: { count: 1 } },
			env: {
				ORIGIN_FAILURE_PORT: String((origin.address() as AddressInfo).port),
				ORIGIN_FAILURE_BURST_WAITERS: String(CONCURRENCY - 1),
				ORIGIN_FAILURE_TIMEOUT: String(TIMEOUT_SECONDS),
			},
		});
		const client = createApiClient(ctx.harper);
		restURL = client.restURL.replace(/\/$/, '');
		headers = client.headers;
	});

	after(async () => {
		try {
			await teardownHarper(ctx);
		} finally {
			if (origin) {
				origin.closeAllConnections();
				await new Promise((closed) => origin.close(closed));
			}
		}
	});

	const get = async (table: string, id: string, extraHeaders?: Record<string, string>) => {
		const started = performance.now();
		const response = await fetch(`${restURL}/${table}/${id}`, {
			headers: { ...headers, ...extraHeaders },
			signal: AbortSignal.timeout(20_000),
		});
		const body = await response.text();
		const finished = performance.now();
		return {
			status: response.status,
			body,
			allow: response.headers.get('allow'),
			elapsed: finished - started,
			finished,
		};
	};
	const concurrentGets = (table: string, id: string) =>
		Promise.all(Array.from({ length: CONCURRENCY }, () => get(table, id)));
	const titleOf = (body: string) => JSON.parse(body).title;

	test('a read whose origin never responds answers 504 once the timeout passes', async () => {
		const { status, body, elapsed } = await get('HangingOriginCache', 'hang-alone');
		strictEqual(status, 504, body);
		ok(elapsed >= TIMEOUT_SECONDS * 1000 - 50, `answered after ${elapsed}ms`);
		ok(elapsed < TIMEOUT_SECONDS * 1000 + 3000, `answered after ${elapsed}ms`);
		strictEqual(originRequests.get('hang-alone'), 1, 'the origin was called');
	});

	test('concurrent cold reads of a failing origin make one origin call and all get its error', async () => {
		const results = await concurrentGets('OriginCache', 'burst-fail');
		strictEqual(originRequests.get('burst-fail'), 1);
		deepStrictEqual(
			results.map(({ status }) => status),
			Array(CONCURRENCY).fill(500)
		);
		for (const { body } of results) ok(titleOf(body).startsWith('The origin answered 500: origin broke'), body);
	});

	test('a read after a failed fill calls the origin again', async () => {
		const { status } = await get('OriginCache', 'burst-fail');
		strictEqual(status, 500);
		strictEqual(originRequests.get('burst-fail'), 2);
	});

	test('concurrent cold reads of a hanging origin make one origin call and time out together', async () => {
		const results = await concurrentGets('HangingOriginCache', 'burst-hang');
		strictEqual(originRequests.get('burst-hang'), 1);
		deepStrictEqual(
			results.map(({ status }) => status),
			Array(CONCURRENCY).fill(504)
		);
		const finished = results.map((result) => result.finished);
		ok(Math.max(...finished) - Math.min(...finished) < 1000, 'the reads time out together');
		ok(
			results.every(({ elapsed }) => elapsed < TIMEOUT_SECONDS * 1000 + 3000),
			'no read waited past the timeout'
		);
	});

	test('concurrent reads that share one 405 each describe it once', async () => {
		const results = await concurrentGets('OriginCache', 'burst-not-allowed');
		strictEqual(originRequests.get('burst-not-allowed'), 1);
		for (const { status, body, allow } of results) {
			strictEqual(status, 405, body);
			ok(titleOf(body).endsWith(' for OriginCache to handle HTTP method GET'), titleOf(body));
			strictEqual(allow, 'GET, PUT, TRACE, HEAD, OPTIONS');
		}
	});

	for (const [id, refusal] of [
		['members-only', 'throws the 403'],
		['members-only-response', "sets the 403 on the request's response"],
	]) {
		test(`a read whose credentials the origin accepts gets the record after waiting on a read whose source ${refusal}`, async () => {
			const visitor = get('OriginCache', id, { 'x-origin-user': 'visitor' });
			const deadline = Date.now() + 5_000;
			while (originRequests.get(id) !== 1) {
				ok(Date.now() < deadline, 'the visitor read reached the origin');
				await delay(5);
			}
			const member = get('OriginCache', id, { 'x-origin-user': 'member' });
			const refused = await visitor;
			strictEqual(refused.status, 403, refused.body); // a 500 here means the second read never waited
			const { status, body } = await member;
			strictEqual(status, 200, body);
			strictEqual(JSON.parse(body).name, 'from origin');
			strictEqual(originRequests.get(id), 2);
		});
	}

	test('concurrent cold reads of a working origin make one origin call', async () => {
		const results = await concurrentGets('OriginCache', 'burst-ok');
		strictEqual(originRequests.get('burst-ok'), 1);
		deepStrictEqual(
			results.map(({ status, body }) => (status === 200 ? JSON.parse(body).name : `${status} ${body}`)),
			Array(CONCURRENCY).fill('from origin')
		);
	});
});
