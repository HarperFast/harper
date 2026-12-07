import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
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

	async function cacheAt(price: number, ids: string[]) {
		await setOrigin({ price, hold: false });
		for (const id of ids) {
			assert.strictEqual(await cachedPrice(id), price);
			await waitFor(async () => (await storedPrice(id)) === price, { timeout: 10_000 });
		}
		return (await setOrigin({})).calls;
	}
	const inCategory = (category: string) => [{ attribute: 'category', comparator: 'equals', value: category }];

	test('the cached records matching conditions are invalidated, without calling the source to select them', async () => {
		const calls = await cacheAt(30, ['toy-1', 'toy-2', 'game-1']);
		const response = await operation({ conditions: inCategory('toy') });
		assert.strictEqual(response.status, 200, JSON.stringify(response.body));
		assert.deepStrictEqual(response.body.invalidated_hashes.sort(), ['toy-1', 'toy-2']);
		assert.deepStrictEqual(response.body.failed_hashes, []);
		assert.strictEqual((await setOrigin({ price: 31 })).calls, calls);
		assert.strictEqual(await cachedPrice('toy-1'), 31);
		assert.strictEqual(await cachedPrice('game-1'), 30, 'not invalidated');
	});

	test('a refresh by conditions reloads only the matching records', async () => {
		const calls = await cacheAt(40, ['gift-1', 'gift-2', 'card-1']);
		await setOrigin({ price: 41 });
		const response = await operation({ conditions: inCategory('gift'), refresh: true });
		assert.strictEqual(response.status, 200, JSON.stringify(response.body));
		assert.deepStrictEqual(response.body.refreshed_hashes.sort(), ['gift-1', 'gift-2']);
		assert.strictEqual((await setOrigin({})).calls, calls + 2);
		assert.strictEqual(await storedPrice('gift-1'), 41);
		assert.strictEqual(await storedPrice('card-1'), 40, 'not refreshed');
	});

	test('a selection by conditions needs read on each condition attribute and the primary key', async () => {
		await cacheAt(50, ['book-1']);
		const asAdmin = (body: object) => send(ctx.harper.operationsAPIURL, 'POST', body);
		const role = `invalidate_scoped_${randomUUID().slice(0, 8)}`;
		const attribute = (attribute_name: string, read: boolean) => ({
			attribute_name,
			read,
			insert: false,
			update: true,
		});
		const added = await asAdmin({
			operation: 'add_role',
			role,
			permission: {
				super_user: false,
				data: {
					tables: {
						Product: {
							read: true,
							insert: false,
							update: true,
							delete: false,
							attribute_permissions: [attribute('id', true), attribute('category', true), attribute('price', false)],
						},
					},
				},
			},
		});
		assert.strictEqual(added.status, 200, JSON.stringify(added.body));
		const username = `${role}_user`;
		const password = randomUUID();
		const user = await asAdmin({ operation: 'add_user', role, username, password, active: true });
		assert.strictEqual(user.status, 200, JSON.stringify(user.body));
		const asScoped = async (conditions: object[]) => {
			const response = await fetch(ctx.harper.operationsAPIURL, {
				method: 'POST',
				headers: {
					'Authorization': `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({ operation: 'invalidate', database: 'data', table: 'Product', conditions }),
				signal: AbortSignal.timeout(30_000),
			});
			return { status: response.status, body: await response.json() };
		};
		try {
			const refused = await asScoped([{ attribute: 'price', comparator: 'equals', value: 50 }]);
			assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
			assert.deepStrictEqual(refused.body.unauthorized_access[0]?.required_attribute_permissions, [
				{ attribute_name: 'price', required_permissions: ['read'] },
			]);
			assert.strictEqual(await cachedPrice('book-1'), 50, 'not invalidated');
			const allowed = await asScoped(inCategory('book'));
			assert.strictEqual(allowed.status, 200, JSON.stringify(allowed.body));
			assert.deepStrictEqual(allowed.body.invalidated_hashes, ['book-1']);
		} finally {
			await asAdmin({ operation: 'drop_user', username });
			await asAdmin({ operation: 'drop_role', id: added.body.id ?? role });
		}
	});

	test('conditions on an attribute the table does not store are refused', async () => {
		const response = await operation({ conditions: [{ attribute: 'missing', comparator: 'equals', value: 1 }] });
		assert.strictEqual(response.status, 400, JSON.stringify(response.body));
		assert.match(response.body.error, /is not a stored attribute/);
	});

	test('a table without a source is refused', async () => {
		const response = await operation({ table: 'Plain', ids: ['x'] });
		assert.strictEqual(response.status, 400, JSON.stringify(response.body));
		assert.match(response.body.error, /not a caching table/);
	});
});
