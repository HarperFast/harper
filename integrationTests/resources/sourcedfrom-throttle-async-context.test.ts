/**
 * Verifies that queued sourcedFrom cache misses run in their own caller's async context
 * (getContext().requestContext.user and uncontexted source writes). https://github.com/HarperFast/harper/issues/5729
 */
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { resolve } from 'node:path';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';

const FIXTURE_PATH = resolve(import.meta.dirname, 'sourcedfrom-throttle-async-context');
const ALICE = { username: 'throttle_alice', password: 'Alice-pw-5729!' };
const BOB = { username: 'throttle_bob', password: 'Bob-pw-5729!' };
const ROLE = 'throttle_reader';

function basicAuth(username: string, password: string): Record<string, string> {
	return {
		'Authorization': `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
		'Content-Type': 'application/json',
	};
}

suite('sourcedFrom queued source calls keep caller async context (#5729)', (ctx: ContextWithHarper) => {
	let adminHeaders: Record<string, string>;
	let aliceHeaders: Record<string, string>;
	let bobHeaders: Record<string, string>;

	async function operation(body: Record<string, unknown>) {
		const response = await fetch(ctx.harper.operationsAPIURL, {
			method: 'POST',
			headers: adminHeaders,
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(30_000),
		});
		const text = await response.text();
		assert.strictEqual(response.status, 200, `${body.operation} failed: ${response.status} ${text}`);
		return text ? JSON.parse(text) : undefined;
	}

	async function getJSON(path: string, headers: Record<string, string>) {
		const response = await fetch(`${ctx.harper.httpURL}${path}`, {
			headers,
			signal: AbortSignal.timeout(30_000),
		});
		const text = await response.text();
		return {
			status: response.status,
			body: text ? JSON.parse(text) : null,
		};
	}

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: { threads: { count: 1 } },
			env: { AUTHENTICATION_AUTHORIZELOCAL: 'false' },
			harperBinPath: resolve('dist/bin/harper.js'),
		});
		adminHeaders = basicAuth(ctx.harper.admin.username, ctx.harper.admin.password);
		aliceHeaders = basicAuth(ALICE.username, ALICE.password);
		bobHeaders = basicAuth(BOB.username, BOB.password);

		await operation({
			operation: 'add_role',
			role: ROLE,
			permission: {
				super_user: false,
				data: {
					tables: {
						CachedItem: { read: true, insert: false, update: false, delete: false, attribute_permissions: [] },
						SideWrite: { read: true, insert: false, update: false, delete: false, attribute_permissions: [] },
					},
				},
			},
		});
		for (const user of [ALICE, BOB]) {
			await operation({
				operation: 'add_user',
				role: ROLE,
				username: user.username,
				password: user.password,
				active: true,
			});
		}
		await Promise.all([getJSON('/SideWrite/', aliceHeaders), getJSON('/SideWrite/', bobHeaders)]);
	});

	after(async () => teardownHarper(ctx));

	test('same-turn queued misses keep each caller user and persist uncontexted writes past a failing leader', async () => {
		const res = await getJSON('/DeterministicOverlap/', adminHeaders);
		assert.strictEqual(res.status, 200, `GET /DeterministicOverlap/ failed: ${res.status}`);
		assert.ok(Array.isArray(res.body), `expected array response, got ${JSON.stringify(res.body)}`);

		const expectedOk = res.body.filter((entry: any) => !entry.shouldFail);
		for (const entry of res.body) {
			if (entry.shouldFail) {
				assert.strictEqual(entry.status, 'rejected', `expected ${entry.id} to reject`);
			} else {
				assert.strictEqual(entry.status, 'fulfilled', `expected ${entry.id} to fulfill: ${JSON.stringify(entry)}`);
				assert.strictEqual(entry.paramUser, entry.username);
				assert.strictEqual(entry.contextUser, entry.username, `wrong getContext() user for queued miss ${entry.id}`);
			}
		}

		let stored: Array<{ id: string; caller: string; ambientUser: string }> = [];
		await waitFor(
			async () => {
				const sideRes = await getJSON('/SideWrite/', adminHeaders);
				if (sideRes.status !== 200 || !Array.isArray(sideRes.body)) return false;
				stored = sideRes.body.filter((row: any) => String(row.id).startsWith('s-'));
				return stored.length === expectedOk.length;
			},
			{
				timeout: 10_000,
				message: () => {
					const present = new Set(stored.map((r) => r.id));
					const missing = expectedOk.map((c: any) => c.id).filter((id: string) => !present.has(id));
					return `expected ${expectedOk.length} SideWrite rows, found ${stored.length}; missing: ${missing.join(', ')}`;
				},
			}
		);
		const byId = new Map(stored.map((row) => [row.id, row]));
		for (const entry of expectedOk) {
			const row = byId.get(entry.id);
			assert.ok(row, `missing SideWrite row for ${entry.id}`);
			assert.strictEqual(row.caller, entry.username);
			assert.strictEqual(row.ambientUser, entry.username);
		}
	});

	test('overlapping HTTP cache misses from two users see their own getContext() user and store uncontexted writes', async () => {
		const requests: Array<{ id: string; expectedUser: string; headers: Record<string, string> }> = [];
		for (let i = 0; i < 16; i++) {
			requests.push(
				{ id: `u-alice-${i}`, expectedUser: ALICE.username, headers: aliceHeaders },
				{ id: `u-bob-${i}`, expectedUser: BOB.username, headers: bobHeaders }
			);
		}

		const responses = await Promise.all(
			requests.map(async (req) => ({
				...req,
				...(await getJSON(`/CachedItem/${req.id}`, req.headers)),
			}))
		);

		const contextMismatches: Array<{ id: string; expected: string; actual: unknown }> = [];
		for (const res of responses) {
			assert.strictEqual(res.status, 200, `GET /CachedItem/${res.id} failed: ${res.status}`);
			assert.strictEqual(res.body?.paramUser, res.expectedUser, `paramUser mismatch for ${res.id}`);
			if (res.body?.contextUser !== res.expectedUser) {
				contextMismatches.push({ id: res.id, expected: res.expectedUser, actual: res.body?.contextUser });
			}
		}
		assert.deepStrictEqual(
			contextMismatches,
			[],
			`getContext() returned another caller's user for ${contextMismatches.length}/${responses.length} misses`
		);

		let stored: Array<{ id: string; caller: string; ambientUser: string }> = [];
		await waitFor(
			async () => {
				const res = await getJSON('/SideWrite/', adminHeaders);
				if (res.status !== 200 || !Array.isArray(res.body)) return false;
				stored = res.body.filter((row: any) => String(row.id).startsWith('u-'));
				return stored.length === requests.length;
			},
			{
				timeout: 10_000,
				message: () => `expected ${requests.length} SideWrite rows, found ${stored.length}`,
			}
		);

		const byId = new Map(stored.map((row) => [row.id, row]));
		for (const req of requests) {
			const row = byId.get(req.id);
			assert.ok(row, `missing SideWrite row for ${req.id}`);
			assert.strictEqual(row.caller, req.expectedUser);
			assert.strictEqual(row.ambientUser, req.expectedUser);
		}
	});

	test('uncontexted source writes are stored even when overlapping HTTP queued misses throw', async () => {
		const calls: Array<{ id: string; expectedUser: string; headers: Record<string, string>; shouldFail: boolean }> = [];
		for (let i = 0; i < 16; i++) {
			calls.push(
				{
					id: `fail-mix-${i}`,
					expectedUser: i % 2 === 0 ? ALICE.username : BOB.username,
					headers: i % 2 === 0 ? aliceHeaders : bobHeaders,
					shouldFail: true,
				},
				{
					id: `m-${i % 2 === 0 ? 'bob' : 'alice'}-${i}`,
					expectedUser: i % 2 === 0 ? BOB.username : ALICE.username,
					headers: i % 2 === 0 ? bobHeaders : aliceHeaders,
					shouldFail: false,
				}
			);
		}

		const responses = await Promise.all(
			calls.map(async (call) => ({
				...call,
				...(await getJSON(`/CachedItem/${call.id}`, call.headers)),
			}))
		);

		const expectedOk = calls.filter((c) => !c.shouldFail);
		for (const res of responses) {
			if (res.shouldFail) {
				assert.strictEqual(res.status, 500, `expected 500 for failing source ${res.id}, got ${res.status}`);
			} else {
				assert.strictEqual(res.status, 200, `GET /CachedItem/${res.id} failed: ${res.status}`);
				assert.strictEqual(res.body?.paramUser, res.expectedUser);
			}
		}

		let stored: Array<{ id: string; caller: string; ambientUser: string }> = [];
		await waitFor(
			async () => {
				const res = await getJSON('/SideWrite/', adminHeaders);
				if (res.status !== 200 || !Array.isArray(res.body)) return false;
				stored = res.body.filter((row: any) => String(row.id).startsWith('m-'));
				return stored.length === expectedOk.length;
			},
			{
				timeout: 10_000,
				message: () => {
					const present = new Set(stored.map((r) => r.id));
					const missing = expectedOk.map((c) => c.id).filter((id) => !present.has(id));
					return `expected ${expectedOk.length} SideWrite rows, found ${stored.length}; missing: ${missing.join(', ')}`;
				},
			}
		);

		const contextMismatches = responses
			.filter((res) => !res.shouldFail && res.body?.contextUser !== res.expectedUser)
			.map((res) => ({ id: res.id, expected: res.expectedUser, actual: res.body?.contextUser }));
		assert.deepStrictEqual(
			contextMismatches,
			[],
			`getContext() returned another caller's user for ${contextMismatches.length}/${expectedOk.length} misses`
		);
	});
});
