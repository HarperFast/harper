/**
 * Before 5.2 an `@expiresAt` field was a record's only expiry; later builds read expiry from the record's header
 * alone. After an upgrade from harper@5.1.22, the table's next cleanup scan copies each record's field into its
 * header, or removes the record if the field has passed. Until that scan a 5.1 record is judged by its header,
 * which has no expiry. A record written later with `expiresAt: -1` and a field is treated the same way. Runs on
 * RocksDB and LMDB.
 *
 * Needs HARPER_LEGACY_51_PATH (dist/bin/harper.js of harper@5.1.22), as CI provides; skipped without it.
 *
 *   npm run test:integration -- "integrationTests/upgrade/expires-at-field-backfill.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { existsSync } from 'node:fs';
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

const FIXTURE_PATH = resolve(import.meta.dirname, 'expires-at-field-backfill');
const LEGACY_51_BIN_PATH = process.env.HARPER_LEGACY_51_PATH;
const skipSuite =
	process.platform === 'win32' ||
	process.env.HARPER_RUNTIME === 'bun' ||
	!LEGACY_51_BIN_PATH ||
	!existsSync(LEGACY_51_BIN_PATH);

for (const engine of ['rocksdb', 'lmdb'] as const) {
	suite(
		`@expiresAt fields 5.1.22 wrote keep their expiry after an upgrade (${engine})`,
		{ skip: skipSuite },
		(ctx: ContextWithHarper) => {
			const config = { logging: { level: 'warn' }, ...(engine === 'lmdb' ? { storage: { engine } } : {}) };
			let client: ReturnType<typeof createApiClient>;
			let pastExpiresAt: number;
			let futureExpiresAt: number;

			before(async () => {
				await setupHarperWithFixture(ctx, FIXTURE_PATH, {
					config,
					env: { TC_AGREEMENT: 'yes' },
					harperBinPath: LEGACY_51_BIN_PATH,
				});
				client = createApiClient(ctx.harper);
				// due shortly after the upgrade; under 5.1 on LMDB the per-minute sweep would remove an already-past one
				pastExpiresAt = Date.now() + 2_000;
				futureExpiresAt = Date.now() + 3_600_000;
				await put('legacy-past', { expiresAt: pastExpiresAt });
				await put('legacy-future', { expiresAt: futureExpiresAt });
				await put('legacy-none', {});
				for (const id of ['legacy-past', 'legacy-future', 'legacy-none'])
					strictEqual((await rawEntry(id)).expiresAt, null, `5.1 kept ${id}'s expiry only in its field`);
				await killHarper(ctx);
				await startHarper(ctx, { config, env: {} });
				client = createApiClient(ctx.harper);
			});

			after(async () => {
				await teardownHarper(ctx);
			});

			async function put(id: string, body: Record<string, unknown>) {
				await request(ctx.harper.httpURL)
					.put(`/Session/${id}`)
					.set(client.headers)
					.send({ id, kind: 'a', ...body })
					.expect((response: any) => ok(response.status < 300, `${response.status} ${response.text}`));
			}
			async function rawEntry(id: string) {
				return (await client.reqRest(`/RawEntry/?id=${id}`).expect(200)).body;
			}
			async function maintenance(body: Record<string, unknown>) {
				await request(ctx.harper.httpURL)
					.post('/Maintenance/')
					.set(client.headers)
					.send(body)
					.expect((response: any) => ok(response.status < 300, `${response.status} ${response.text}`));
			}
			async function searchIds() {
				const response = await client.reqRest('/Session/?kind=a&select(id)').expect(200);
				return [...response.body].sort();
			}

			test('the first scan after the upgrade copies each field into its record header, or removes the record', async () => {
				await delay(Math.max(0, pastExpiresAt + 100 - Date.now()));
				await maintenance({ action: 'scanEvery', seconds: 1 });
				await waitFor(async () => (await rawEntry('legacy-future')).expiresAt === futureExpiresAt, {
					timeout: 30_000,
					message: 'legacy-future never got its field as its expiry',
				});
				await waitFor(async () => !(await rawEntry('legacy-past')).present, {
					timeout: 20_000,
					message: 'the expired 5.1 record was never removed',
				});
				strictEqual((await rawEntry('legacy-none')).expiresAt, null, 'a record with no field gets no expiry');
				deepStrictEqual(await searchIds(), ['legacy-future', 'legacy-none']);
				await client.reqRest('/Session/legacy-past').expect(404);
				ok((await client.reqRest('/Session/legacy-future').expect(200)).body);
			});

			test('a record written with expiresAt -1 and a field takes the field at the next scan', async () => {
				await maintenance({
					action: 'putWithNoExpiry',
					record: { id: 'explicit', kind: 'a', expiresAt: Date.now() - 60_000 },
				});
				await maintenance({ action: 'putWithNoExpiry', record: { id: 'no-field', kind: 'a' } });
				await waitFor(async () => !(await rawEntry('explicit')).present, {
					timeout: 20_000,
					message: 'the scan never removed a record past its field',
				});
				await killHarper(ctx);
				await startHarper(ctx, { config, env: {} });
				client = createApiClient(ctx.harper);
				strictEqual((await rawEntry('no-field')).expiresAt, null);
				deepStrictEqual(await searchIds(), ['legacy-future', 'legacy-none', 'no-field']);
			});
		}
	);
}
