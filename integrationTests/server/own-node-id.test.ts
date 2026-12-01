/**
 * A database whose own node id is not 0 (harper#4698) opens in a running instance, keeps that id for its
 * writes, and keeps it across a restart. RocksDB only.
 *
 *   npm run test:integration -- "integrationTests/server/own-node-id.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, strictEqual } from 'node:assert';
import { resolve } from 'node:path';

import request from 'supertest';

import {
	setupHarperWithFixture,
	startHarper,
	killHarper,
	teardownHarper,
	type ContextWithHarper,
} from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient } from '../apiTests/utils/client.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'own-node-id');
const OWN_NODE_ID = 5;

suite(
	'a database with a non-zero own node id',
	{ skip: process.env.HARPER_STORAGE_ENGINE === 'lmdb' },
	(ctx: ContextWithHarper) => {
		const env = {
			OWN_NODE_ID_FIXTURE_CORE: resolve(import.meta.dirname, '../../dist'),
			OWN_NODE_ID: String(OWN_NODE_ID),
		};
		before(async () => {
			await setupHarperWithFixture(ctx, FIXTURE_PATH, { env });
		});
		after(async () => {
			await teardownHarper(ctx);
		});

		async function put(id: string, value: string) {
			const client = createApiClient(ctx.harper);
			await request(ctx.harper.httpURL)
				.put(`/OwnNodeIdRecord/${id}`)
				.set(client.headers)
				.send({ id, value })
				.expect((response: any) => strictEqual(response.status < 300, true, response.text));
		}
		async function probe(id: string) {
			const client = createApiClient(ctx.harper);
			return (await client.reqRest(`/OwnNodeIdProbe/${id}`).expect(200)).body;
		}

		test('writes under the stored own id', async () => {
			await put('before', 'one');
			const seen = await probe('before');
			strictEqual(seen.thisNodeId, OWN_NODE_ID);
			deepStrictEqual(seen.mapping, { 'fixture-source': 0, [seen.hostname]: OWN_NODE_ID });
			strictEqual(seen.rowNodeId, OWN_NODE_ID);
			deepStrictEqual(seen.localEntries, [{ type: 'put', nodeId: OWN_NODE_ID }]);
		});

		test('keeps it across a restart', async () => {
			await killHarper(ctx);
			await startHarper(ctx, { env });
			await put('after', 'two');
			const seen = await probe('after');
			strictEqual(seen.thisNodeId, OWN_NODE_ID);
			deepStrictEqual(seen.mapping, { 'fixture-source': 0, [seen.hostname]: OWN_NODE_ID });
			deepStrictEqual(seen.localEntries, [{ type: 'put', nodeId: OWN_NODE_ID }]);
			strictEqual((await probe('before')).rowNodeId, OWN_NODE_ID);
		});
	}
);
