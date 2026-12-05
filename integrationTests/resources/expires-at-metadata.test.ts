/**
 * A record's expiry lives in its entry header, which the write path copies an `@expiresAt` field into. On a table
 * with no source that declares `@expiresAt`, a record past its expiry is hidden from get and search at once, and the
 * cleanup scan removes it, before and after a restart. A table with only a table-level TTL keeps returning an
 * expired record from search until the scan removes it. Runs each suite on RocksDB and LMDB.
 *
 *   npm run test:integration -- "integrationTests/resources/expires-at-metadata.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import request from 'supertest';
import {
	setupHarperWithFixture,
	killHarper,
	startHarper,
	teardownHarper,
	type ContextWithHarper,
} from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient } from '../apiTests/utils/client.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'expires-at-metadata');
// Session's eviction (3 s) plus a scanInterval (1 s) and room for a slow runner
const EVICTION_WAIT_MS = 20_000;

for (const engine of ['rocksdb', 'lmdb'] as const) {
	suite(`@expiresAt expiry lives in the record header (${engine})`, (ctx: ContextWithHarper) => {
		const config = engine === 'lmdb' ? { storage: { engine } } : {};
		let client: ReturnType<typeof createApiClient>;

		before(async () => {
			await setupHarperWithFixture(ctx, FIXTURE_PATH, { config });
			client = createApiClient(ctx.harper);
		});

		after(async () => {
			await teardownHarper(ctx);
		});

		async function put(table: string, id: string, body: Record<string, unknown>) {
			await request(ctx.harper.httpURL)
				.put(`/${table}/${id}`)
				.set(client.headers)
				.send({ id, kind: 'a', ...body })
				.expect((response: any) => ok(response.status < 300, `${response.status} ${response.text}`));
		}
		async function rawEntry(table: string, id: string) {
			return (await client.reqRest(`/RawEntry/?table=${table}&id=${id}`).expect(200)).body;
		}
		async function searchIds(table: string, select = 'id,kind') {
			const response = await client.reqRest(`/${table}/?kind=a&select(${select})`).expect(200);
			return response.body.map((row: any) => (typeof row === 'string' ? row : row.id)).sort();
		}

		test('a record past its @expiresAt is hidden from search and get at once, then removed', async () => {
			const expiresAt = Date.now() + 1_500;
			await put('Session', 'expiring', { expiresAt });
			await put('Session', 'searched', { expiresAt });
			await put('Session', 'live', { expiresAt: Date.now() + 3_600_000 });
			strictEqual((await rawEntry('Session', 'searched')).expiresAt, expiresAt, 'the write copies the field');
			await delay(Math.max(0, expiresAt + 100 - Date.now()));

			deepStrictEqual(await searchIds('Session'), ['live']);
			deepStrictEqual(await searchIds('Session', 'id'), ['live'], 'a select an index could answer');
			ok((await rawEntry('Session', 'searched')).present, 'hidden, not yet removed');
			await client.reqRest('/Session/expiring').expect(404);
			await waitFor(async () => !(await rawEntry('Session', 'searched')).present, {
				timeout: EVICTION_WAIT_MS,
				message: 'the cleanup scan never removed the expired record',
			});
			ok((await rawEntry('Session', 'live')).present);
		});

		test('a TTL-only table returns an expired record from search until the scan removes it', async () => {
			await put('Cached', 'old', {});
			const { expiresAt } = await rawEntry('Cached', 'old');
			await delay(Math.max(0, expiresAt + 100 - Date.now()));
			ok(Date.now() < expiresAt + 4_000, 'the query ran after the eviction window opened');
			deepStrictEqual(await searchIds('Cached'), ['old']);
			await waitFor(async () => !(await rawEntry('Cached', 'old')).present, {
				timeout: EVICTION_WAIT_MS,
				message: 'the cleanup scan never removed the expired record',
			});
		});

		test('after a restart, an expired record is still hidden and removed', async () => {
			const expiresAt = Date.now() + 500;
			await put('Session', 'restart-searched', { expiresAt });
			await put('Session', 'restart-got', { expiresAt });
			await put('Session', 'restart-live', { expiresAt: Date.now() + 3_600_000 });
			await killHarper(ctx);
			await startHarper(ctx, { config, env: {} });
			client = createApiClient(ctx.harper);
			await delay(Math.max(0, expiresAt + 100 - Date.now()));

			deepStrictEqual(await searchIds('Session'), ['live', 'restart-live']);
			await client.reqRest('/Session/restart-got').expect(404);
			await waitFor(async () => !(await rawEntry('Session', 'restart-searched')).present, {
				timeout: EVICTION_WAIT_MS,
				message: 'the cleanup scan never removed the expired record after the restart',
			});
			ok((await rawEntry('Session', 'restart-live')).present);
		});
	});
}
