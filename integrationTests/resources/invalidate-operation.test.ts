import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { resolve } from 'node:path';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';

suite('invalidate operation', (ctx: ContextWithHarper) => {
	let headers: Record<string, string>;

	async function send(url: string, method: string, body?: unknown, timeout = 30_000) {
		const response = await fetch(url, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(timeout),
		});
		const text = await response.text();
		return { status: response.status, body: text ? JSON.parse(text) : undefined };
	}
	async function rest(path: string, method = 'GET', body?: unknown, timeout?: number) {
		const response = await send(`${ctx.harper.httpURL}${path}`, method, body, timeout);
		assert.strictEqual(response.status, 200, `${method} ${path}: ${JSON.stringify(response.body)}`);
		return response.body;
	}
	const operation = (body: object) =>
		send(ctx.harper.operationsAPIURL, 'POST', { operation: 'invalidate', database: 'data', table: 'Product', ...body });
	const setOrigin = (state: { price?: number; hold?: boolean }) => rest('/Origin/', 'POST', state);
	const cachedPrice = async (id: string) => (await rest(`/Product/${id}`, 'GET', undefined, 3_000)).price;
	// a REST read answers before its fill is stored, and a refresh skips a record it does not hold yet
	async function storedPrice(id: string) {
		const response = await send(ctx.harper.operationsAPIURL, 'POST', {
			operation: 'search_by_id',
			database: 'data',
			table: 'Product',
			ids: [id],
			get_attributes: ['*'],
		});
		return response.status === 200 ? response.body[0]?.price : undefined;
	}

	before(async () => {
		await setupHarperWithFixture(ctx, resolve(import.meta.dirname, 'invalidate-operation'), {
			config: { threads: { count: 1 } },
			harperBinPath: resolve('dist/bin/harper.js'),
		});
		headers = {
			'Authorization': `Basic ${Buffer.from(`${ctx.harper.admin.username}:${ctx.harper.admin.password}`).toString('base64')}`,
			'Content-Type': 'application/json',
		};
	});

	after(async () => {
		await setOrigin({ hold: false }).catch(() => undefined);
		await teardownHarper(ctx);
	});

	test('invalidated records are reloaded from the source on the next read', async () => {
		await setOrigin({ price: 10, hold: false });
		for (const id of ['a', 'b', 'c', 'd']) assert.strictEqual(await cachedPrice(id), 10);
		await setOrigin({ price: 11 });
		assert.strictEqual(await cachedPrice('a'), 10, 'served from the cache');

		const response = await operation({ ids: ['a', 'b', 'never-cached'] });
		assert.strictEqual(response.status, 200, JSON.stringify(response.body));
		assert.deepStrictEqual(response.body.invalidated_hashes, ['a', 'b']);
		assert.deepStrictEqual(response.body.skipped_hashes, ['never-cached']);
		assert.strictEqual(await cachedPrice('a'), 11);
		assert.strictEqual(await cachedPrice('b'), 11);
		assert.strictEqual(await cachedPrice('c'), 10, 'not invalidated');
	});

	test('a refresh keeps serving the cached copies until the source answers', async () => {
		await setOrigin({ price: 20, hold: false });
		for (const id of ['e', 'f']) {
			assert.strictEqual(await cachedPrice(id), 20);
			await waitFor(async () => (await storedPrice(id)) === 20, { timeout: 10_000 });
		}
		const { calls } = await setOrigin({ price: 21, hold: true });
		const refreshing = operation({ ids: ['e', 'f'], refresh: true });
		await waitFor(async () => (await setOrigin({})).calls >= calls + 2, {
			timeout: 10_000,
			message: 'the refresh did not reach the source',
		});
		// the source is held: reads answer from the cached copies without waiting for it
		assert.strictEqual(await cachedPrice('e'), 20);
		assert.strictEqual(await cachedPrice('f'), 20);

		await setOrigin({ hold: false });
		const response = await refreshing;
		assert.strictEqual(response.status, 200, JSON.stringify(response.body));
		assert.deepStrictEqual(response.body.refreshed_hashes, ['e', 'f']);
		assert.deepStrictEqual(response.body.failed_hashes, []);
		assert.strictEqual(await cachedPrice('e'), 21);
		assert.strictEqual(await cachedPrice('f'), 21);
	});

	test('a table without a source is refused', async () => {
		const response = await operation({ table: 'Plain', ids: ['x'] });
		assert.strictEqual(response.status, 400, JSON.stringify(response.body));
		assert.match(response.body.error, /not a caching table/);
	});
});
