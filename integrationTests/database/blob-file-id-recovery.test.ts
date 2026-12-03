/**
 * getFilePath() zero-pads a blob id's directory levels once ids pass 0x1000000 (0x1000abc is
 * `<blob root>/1/000/abc`). Reaching that range by writing blobs would take 16.7M writes, so the
 * padded tree is seeded on disk while Harper is stopped.
 *
 * Skipped on Windows and Bun, like the other kill-and-restart blob suites in this directory.
 */
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { resolve, join, dirname } from 'node:path';
import { mkdir, writeFile, readFile, access } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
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

const FIXTURE_PATH = resolve(import.meta.dirname, 'blob-file-id-recovery');
// Above FILE_STORAGE_THRESHOLD, so each payload is stored as a file and takes a file id.
const PAYLOAD_REPEAT = 1000;

const skipSuite = process.platform === 'win32' || process.env.HARPER_RUNTIME === 'bun';

suite('Blob file-id recovery across restart', { skip: skipSuite }, (ctx: ContextWithHarper) => {
	let client: ReturnType<typeof createApiClient>;
	let blobRoot: string;

	async function waitRouteReady(timeoutMs: number) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const response = await fetch(`${client.restURL}/PaddedBlob/`, {
				headers: { Authorization: client.headers.Authorization },
				signal: AbortSignal.timeout(3_000),
			}).catch(() => undefined);
			if (response && response.status !== 404) return;
			await sleep(250);
		}
		throw new Error(`PaddedBlob route was not ready within ${timeoutMs}ms`);
	}

	// `put` can resolve before the commit saves the blob file (resources/DESIGN.md).
	async function waitForFile(filePath: string, timeoutMs: number) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			try {
				await access(filePath);
				return true;
			} catch (error: any) {
				if (error?.code !== 'ENOENT') throw error;
			}
			await sleep(100);
		}
		return false;
	}

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, { config: {}, env: {} });
		client = createApiClient(ctx.harper);
		await waitRouteReady(120_000);

		const configuration = await client.req().send({ operation: 'get_configuration' }).expect(200);
		assert.ok(configuration.body.rootPath, 'get_configuration must return rootPath');
		blobRoot = join(configuration.body.rootPath, 'blobs', 'paddedblob');
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	test('writing a blob after restart does not overwrite an existing file in a zero-padded directory', async () => {
		const preBody = 'pre-restart-blob-payload-'.repeat(PAYLOAD_REPEAT);
		await request(client.restURL).put('/paddedblob/pre').set(client.headers).send({ body: preBody }).expect(204);

		await killHarper(ctx);

		const sentinel1000001 = Buffer.from('existing-blob-at-0x1000001');
		const sentinel1000abc = Buffer.from('existing-blob-at-0x1000abc');
		const file1000001 = join(blobRoot, '1', '000', '001');
		const file1000abc = join(blobRoot, '1', '000', 'abc');
		await mkdir(dirname(file1000001), { recursive: true });
		await writeFile(file1000001, sentinel1000001);
		await writeFile(file1000abc, sentinel1000abc);

		await startHarper(ctx, { config: {}, env: {} });
		client = createApiClient(ctx.harper);
		await waitRouteReady(120_000);

		const postBody = 'post-restart-blob-payload-'.repeat(PAYLOAD_REPEAT);
		await request(client.restURL).put('/paddedblob/post').set(client.headers).send({ body: postBody }).expect(204);

		const stored = await client.reqRest('/paddedblob/post').set('Accept', 'application/octet-stream').expect(200);
		assert.equal(stored.body.toString('utf8'), postBody);
		assert.deepEqual(
			await readFile(file1000001),
			sentinel1000001,
			'existing blob file 1/000/001 must not be overwritten after restart'
		);
		assert.deepEqual(
			await readFile(file1000abc),
			sentinel1000abc,
			'existing blob file 1/000/abc must not be overwritten after restart'
		);
		assert.ok(
			await waitForFile(join(blobRoot, '1', '000', 'abd'), 30_000),
			'new blob after restart must be allocated at 1/000/abd (0x1000abd)'
		);
	});
});
