/**
 * harper#4516: a component uses the three transaction-log position calls a GRIP proxy plugin is built on —
 * `subscribe({ logPositions: true })`, `Table.getLogHeads()` and `Table.readLogEvents()` — on a built server.
 *
 * Run:
 *   npm run test:integration -- "integrationTests/resources/log-positions.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, strictEqual, ok } from 'node:assert';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
import { createApiClient } from '../apiTests/utils/client.mjs';

type Published = { id: string; value: number; logName: string; logPosition: [number, number, number] };

suite(
	'Transaction-log positions from a component (harper#4516)',
	{ skip: process.env.HARPER_STORAGE_ENGINE === 'lmdb' },
	(ctx: ContextWithHarper) => {
		let httpURL: string;
		let authorization: string;

		async function call(method: string, path: string, body?: unknown) {
			const response = await fetch(`${httpURL}${path}`, {
				method,
				signal: AbortSignal.timeout(10_000),
				headers: { 'Content-Type': 'application/json', 'Authorization': authorization },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
			const text = await response.text();
			ok(response.status < 300, `${method} ${path}: ${response.status} ${text}`);
			return text ? JSON.parse(text) : undefined;
		}

		async function published(count: number): Promise<Published[]> {
			for (let attempt = 0; attempt < 100; attempt++) {
				const events = await call('GET', '/Publisher/');
				if (events.length >= count) return events;
				await sleep(100);
			}
			throw new Error(`the publisher did not receive ${count} events`);
		}

		before(async () => {
			await setupHarperWithFixture(ctx, resolve(import.meta.dirname, 'log-positions'), {
				config: { threads: { count: 1 } },
				env: {},
			});
			httpURL = ctx.harper.httpURL;
			authorization = createApiClient(ctx.harper).headers.Authorization;
			await call('POST', '/Publisher/', {});
		});

		after(async () => {
			await teardownHarper(ctx);
		});

		test('the publisher, the heads and a read from positions name every transaction alike', async () => {
			// each write is published before the next, so a later one to the same record can not supersede it first
			let count = 0;
			for (const [id, value] of [
				['a', 1],
				['b', 2],
				['a', 3],
			] as const) {
				await call('PUT', `/Items/${id}`, { id, value });
				await published(++count);
			}
			const events = await published(3);
			deepStrictEqual(
				events.map(({ id, value, logName }) => [id, value, logName]),
				[
					['a', 1, 'local'],
					['b', 2, 'local'],
					['a', 3, 'local'],
				]
			);
			const heads = await call('GET', '/Heads/');
			deepStrictEqual(heads.positions.local, events[2].logPosition, 'the head is the last transaction published');

			const from = { ...heads, positions: { local: events[0].logPosition } };
			const all = await call('POST', '/Replay/', { from });
			deepStrictEqual(
				all.events.map(({ id, value, logPosition }: Published) => [id, value, logPosition]),
				[
					['b', 2, events[1].logPosition],
					['a', 3, events[2].logPosition],
				]
			);
			deepStrictEqual(all.through.positions, { local: events[2].logPosition });

			const one = await call('POST', '/Replay/', { from, id: 'a' });
			deepStrictEqual(
				one.events.map(({ value }: Published) => value),
				[3]
			);
		});

		test('a position that fails its fingerprint check is reported, and nothing is read', async () => {
			const heads = await call('GET', '/Heads/');
			const [sequence, offset, timestamp] = heads.positions.local;
			const refused = await call('POST', '/Replay/', {
				from: { ...heads, positions: { local: [sequence, offset, timestamp + 1] } },
			});
			deepStrictEqual(refused, { refused: 'LogPositionUnusableError', status: 410, logs: { local: 'not-found' } });
			const moved = await call('POST', '/Replay/', { from: { ...heads, generation: 'another-generation' } });
			strictEqual(moved.logs.local, 'generation');
		});

		test('a consumer that stopped part way through a transaction is given all of it again', async () => {
			const earlier = await published(3);
			await call('POST', '/Batch/', [
				{ id: 'x', value: 10 },
				{ id: 'y', value: 11 },
			]);
			const [x, y] = (await published(earlier.length + 2)).slice(earlier.length);
			deepStrictEqual(
				[x, y].map(({ id, value }) => [id, value]),
				[
					['x', 10],
					['y', 11],
				]
			);
			deepStrictEqual(x.logPosition, earlier.at(-1).logPosition, 'the first record carries the position before it');
			const heads = await call('GET', '/Heads/');
			deepStrictEqual(heads.positions.local, y.logPosition, 'the last record carries the position after it');
			// the last position a consumer that stopped after the first record saved
			const resumed = await call('POST', '/Replay/', { from: { ...heads, positions: { local: x.logPosition } } });
			deepStrictEqual(
				resumed.events.map(({ id, logPosition }: Published) => [id, logPosition]),
				[
					['x', x.logPosition],
					['y', y.logPosition],
				]
			);
		});
	}
);
