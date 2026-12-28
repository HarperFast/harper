/**
 * A component edits nested objects of a record with spread and `delete`, over REST. Each edit is read back in a
 * request of its own, so what is checked is what was stored. The `vm` loader runs the component in a context with
 * intrinsics of its own, where an object literal does not have Harper's `Object.prototype`.
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, strictEqual } from 'node:assert';
import { resolve } from 'node:path';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient } from '../apiTests/utils/client.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'nested-tracked-objects');
const MOVED_AT = '2026-01-02T03:04:05.000Z';
const seed = () => ({
	name: 'Ada',
	profile: { theme: 'dark', flags: { beta: true }, tags: ['a', { b: 1 }] },
	address: { street: '1 Main', city: 'Bergen', movedAt: MOVED_AT },
	nickname: { full: 'Ada L', origin: { by: 'mother' } },
	pets: [{ name: 'Rex', kind: 'dog' }, { name: 'Tom' }],
});

for (const moduleLoader of ['vm-current-context', 'vm']) {
	suite(`nested objects of a tracked record (moduleLoader: ${moduleLoader})`, (ctx: ContextWithHarper) => {
		let client: ReturnType<typeof createApiClient>;

		before(async () => {
			await setupHarperWithFixture(ctx, FIXTURE_PATH, { config: { applications: { moduleLoader } }, env: {} });
			client = createApiClient(ctx.harper);
		});
		after(() => teardownHarper(ctx));

		async function send(method: string, path: string, body?: unknown) {
			const response = await fetch(`${ctx.harper.httpURL}${path}`, {
				method,
				headers: { 'Authorization': client.headers.Authorization, 'Content-Type': 'application/json' },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
			const text = await response.text();
			strictEqual(response.ok, true, `${method} ${path}: ${response.status} ${text}`);
			return text ? JSON.parse(text) : undefined;
		}

		for (const resource of ['Edit', 'EditInstance']) {
			test(`${resource}: a spread keeps the other fields and a delete removes one`, async () => {
				const id = `${resource}-1`;
				await send('PUT', `/Person/${id}`, seed());

				const read = await send('POST', `/${resource}/${id}`, { edit: 'read' });
				strictEqual(read.ownRealm, moduleLoader === 'vm');
				deepStrictEqual(read.profile, ['theme', 'flags', 'tags']);
				deepStrictEqual(read.address, ['street', 'city', 'movedAt']);
				deepStrictEqual(read.nickname, seed().nickname);
				strictEqual(read.pet, true);
				deepStrictEqual(await send('GET', `/Person/${id}`), { ...seed(), id });

				await send('POST', `/${resource}/${id}`, { edit: 'spread' });
				const { profile, address, nickname, pets } = seed();
				const spread = {
					...seed(),
					id,
					profile: { ...profile, note: 'x' },
					address: { ...address, city: 'Oslo' },
					nickname: { ...nickname, short: 'A' },
					pets: [{ ...pets[0], age: 4 }, pets[1]],
				};
				deepStrictEqual(await send('GET', `/Person/${id}`), spread);

				await send('POST', `/${resource}/${id}`, { edit: 'delete' });
				deepStrictEqual(await send('GET', `/Person/${id}`), {
					...spread,
					profile: { flags: profile.flags, tags: profile.tags, note: 'x' },
					address: { street: address.street, movedAt: address.movedAt },
					nickname: { origin: nickname.origin, short: 'A' },
					pets: [{ kind: 'dog', age: 4 }, pets[1]],
				});
			});
		}
	});
}
