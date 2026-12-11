/**
 * A record's expiry lives in its entry header, which the write path copies an `@expiresAt` field into. On a table
 * with no source that declares `@expiresAt`, get hides a record past its expiry at once; search, like on any table,
 * keeps returning it until the cleanup scan removes it, before and after a restart. Runs each suite on RocksDB and
 * LMDB. *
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

		test('get hides a record past its @expiresAt at once; search returns it until the scan removes it', async () => {
			const expiresAt = Date.now() + 1_500;
			await put('Session', 'expiring', { expiresAt });
			await put('Session', 'searched', { expiresAt });
			await put('Session', 'live', { expiresAt: Date.now() + 3_600_000 });
			strictEqual((await rawEntry('Session', 'searched')).expiresAt, expiresAt, 'the write copies the field');
			await delay(Math.max(0, expiresAt + 100 - Date.now()));

			deepStrictEqual(await searchIds('Session'), ['expiring', 'live', 'searched']);
			deepStrictEqual(
				await searchIds('Session', 'id'),
				['expiring', 'live', 'searched'],
				'a select an index could answer'
			);
			ok(Date.now() < expiresAt + 3_000, 'the searches ran before the eviction window opened');
			await client.reqRest('/Session/expiring').expect(404);
			await waitFor(async () => !(await rawEntry('Session', 'searched')).present, {
				timeout: EVICTION_WAIT_MS,
				message: 'the cleanup scan never removed the expired record',
			});
			// an LMDB read snapshot can trail the eviction commit briefly
			await waitFor(async () => (await searchIds('Session')).join() === 'live', { timeout: EVICTION_WAIT_MS });
			deepStrictEqual(await searchIds('Session', 'id'), ['live']);
			ok(!(await rawEntry('Session', 'expiring')).present);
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

		test('after a restart, get still hides an expired record and the scan removes it', async () => {
			const expiresAt = Date.now() + 500;
			await put('Session', 'restart-searched', { expiresAt });
			await put('Session', 'restart-got', { expiresAt });
			await put('Session', 'restart-live', { expiresAt: Date.now() + 3_600_000 });
			await killHarper(ctx);
			await startHarper(ctx, { config, env: {} });
			client = createApiClient(ctx.harper);
			await delay(Math.max(0, expiresAt + 100 - Date.now()));

			await client.reqRest('/Session/restart-got').expect(404);
			await waitFor(async () => !(await rawEntry('Session', 'restart-searched')).present, {
				timeout: EVICTION_WAIT_MS,
				message: 'the cleanup scan never removed the expired record after the restart',
			});
			await waitFor(async () => (await searchIds('Session')).join() === 'live,restart-live', {
				timeout: EVICTION_WAIT_MS,
			});
			ok(!(await rawEntry('Session', 'restart-got')).present);
		});
	});
}
