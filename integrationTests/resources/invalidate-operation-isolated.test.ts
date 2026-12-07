import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { join, resolve } from 'node:path';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { startHarper, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';

// an isolated application needs UDS mirrors, which Windows lacks; the Bun listener path is not exercised
const UNSUPPORTED_HERE = process.platform === 'win32' || process.env.HARPER_RUNTIME === 'bun';
// short, and without characters the mirror's socket name percent-encodes, to stay under the socket path limit
const APPLICATION = 'cacheapp';

suite('invalidate operation on an isolated application', { skip: UNSUPPORTED_HERE }, (ctx: ContextWithHarper) => {
	let headers: Record<string, string>;
	let dataRootDir: string | undefined;

	async function operation(body: object) {
		const response = await fetch(ctx.harper.operationsAPIURL, {
			method: 'POST',
			headers,
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(30_000),
		});
		return { status: response.status, body: await response.json() };
	}
	async function storedLoads(id: string) {
		const response = await operation({
			operation: 'search_by_id',
			database: 'data',
			table: 'Product',
			ids: [id],
			get_attributes: ['*'],
		});
		return response.status === 200 ? response.body[0]?.loads : undefined;
	}

	before(async () => {
		dataRootDir = await mkdtemp(
			join(process.env.HARPER_INTEGRATION_TEST_INSTALL_PARENT_DIR || tmpdir(), 'harper-integration-test-')
		);
		ctx.harper = { dataRootDir } as any;
		await cp(resolve(import.meta.dirname, 'invalidate-operation'), join(dataRootDir, 'components', APPLICATION), {
			recursive: true,
			dereference: true,
		});
		await startHarper(ctx, {
			config: {
				threads: { count: 1, maxIsolated: 1 },
				// the harness adds a secure port when tls is configured; a dedicated worker binds only its UDS mirrors
				tls: { unixDomainSockets: true },
				[APPLICATION]: { isolated: true },
			},
			harperBinPath: resolve('dist/bin/harper.js'),
		});
		headers = {
			'Authorization': `Basic ${Buffer.from(`${ctx.harper.admin.username}:${ctx.harper.admin.password}`).toString('base64')}`,
			'Content-Type': 'application/json',
		};
	});

	after(async () => {
		await teardownHarper(ctx);
		// teardown leaves the directory in place when Harper never started
		if (dataRootDir) await rm(dataRootDir, { recursive: true, force: true });
	});

	// only the application's own worker registers the table's source
	test('a refresh runs on the worker of the isolated application that sources the table', async () => {
		const loads = await waitFor(() => storedLoads('preloaded'), {
			timeout: 30_000,
			message: 'the application did not cache its preloaded record',
		});
		const response = await operation({
			operation: 'invalidate',
			database: 'data',
			table: 'Product',
			ids: ['preloaded'],
			refresh: true,
		});
		assert.strictEqual(response.status, 200, JSON.stringify(response.body));
		assert.deepStrictEqual(response.body.refreshed_hashes, ['preloaded']);
		assert.ok((await storedLoads('preloaded')) > loads, 'the record was reloaded from the source');
	});

	test('a selection by conditions runs on the worker of the isolated application', async () => {
		const loads = await waitFor(() => storedLoads('preloaded'), { timeout: 30_000 });
		const response = await operation({
			operation: 'invalidate',
			database: 'data',
			table: 'Product',
			conditions: [{ attribute: 'category', comparator: 'equals', value: 'preloaded' }],
			refresh: true,
		});
		assert.strictEqual(response.status, 200, JSON.stringify(response.body));
		assert.deepStrictEqual(response.body.refreshed_hashes, ['preloaded']);
		assert.ok((await storedLoads('preloaded')) > loads, 'the record was reloaded from the source');
	});
});
