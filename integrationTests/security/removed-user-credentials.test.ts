/**
 * https://github.com/HarperFast/harper/issues/4124 and https://github.com/HarperFast/harper/issues/4040
 */
import { ok, strictEqual } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { after, before, suite, test } from 'node:test';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';

const initialize = {
	jsonrpc: '2.0',
	id: 1,
	method: 'initialize',
	params: {
		protocolVersion: '2025-06-18',
		capabilities: {},
		clientInfo: { name: 'removed-user-credentials', version: '1' },
	},
};
const FIXTURE_PATH = resolve(import.meta.dirname, 'fixtures', 'removed-user-credentials');
const password = 'Credential-revocation-test!';
const skipOperationsLogin =
	process.env.HARPER_RUNTIME === 'bun' && 'Bun Operations API does not provide the login session helper';

suite('Stored user credential revocation', (ctx: ContextWithHarper) => {
	let admin: Record<string, string>;
	let origin: string;

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: {
				// the cacheTTL timer resets the failed-session dedupe, so a tick mid-test would log a second audit event
				authentication: { authorizeLocal: false, cacheTTL: 3_600_000 },
				logging: { auditAuthEvents: { logFailed: true } },
				mcp: { application: { mountPath: '/mcp', authentication: { required: true } } },
				threads: { count: 1 },
			},
			env: { AUTHENTICATION_AUTHORIZELOCAL: 'false' },
		});
		const { username, password } = ctx.harper.admin;
		admin = { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
		origin = new URL(ctx.harper.httpURL).origin;
		await expectStatus(
			await operation({ operation: 'add_role', role: 'credential_test', permission: { super_user: false } }, admin),
			200
		);
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	function operation(body: Record<string, unknown>, headers: Record<string, string> = {}) {
		return fetch(ctx.harper.operationsAPIURL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...headers },
			body: JSON.stringify(body),
		});
	}

	async function rest(pathname: string, headers: Record<string, string>, body?: Record<string, unknown>) {
		const response = await fetch(new URL(pathname, ctx.harper.httpURL), {
			method: body ? 'POST' : 'GET',
			headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
			body: body && JSON.stringify(body),
		});
		const text = await response.text();
		const username: string | null | undefined =
			response.status === 200 && text.startsWith('{') ? JSON.parse(text).username : undefined;
		return { status: response.status, username, text, cookies: response.headers.getSetCookie() };
	}

	async function failedAuthenticationEvents(marker: string): Promise<string[]> {
		const log = await readFile(join(ctx.harper.logDir ?? join(ctx.harper.dataRootDir, 'log'), 'hdb.log'), 'utf8');
		return log
			.split(/(?=^\d{4}-\d{2}-\d{2}T)/m)
			.filter((entry) => entry.includes('[auth-event]') && entry.includes(marker));
	}

	function mcp(headers: Record<string, string>) {
		return fetch(`${ctx.harper.httpURL}/mcp`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', ...headers },
			body: JSON.stringify(initialize),
		});
	}

	async function expectStatus(response: Response, status: number) {
		const body = await response.text();
		strictEqual(response.status, status, body);
		return body;
	}

	async function addUser(username: string) {
		await expectStatus(
			await operation({ operation: 'add_user', username, password, role: 'credential_test', active: true }, admin),
			200
		);
	}

	async function issueToken(fields: Record<string, unknown>) {
		const body = await expectStatus(
			await operation({ operation: 'create_authentication_tokens', expires_in: '10m', ...fields }, admin),
			200
		);
		const token = JSON.parse(body).operation_token;
		ok(token, 'expected an operation token');
		return token;
	}

	async function issueCookie(username: string) {
		const response = await operation({ operation: 'login', username, password }, { Origin: origin });
		await expectStatus(response, 200);
		const cookie = response.headers
			.getSetCookie()
			.map((value) => value.split(';')[0])
			.find((value) => value.includes('-hdb-session='));
		ok(cookie, 'expected a session cookie');
		return { Cookie: cookie, Origin: origin };
	}

	async function waitForSession(request: () => Promise<Response>): Promise<Response> {
		const response = await waitFor(
			async () => {
				const response = await request();
				if (response.status !== 401) return response;
				await response.text();
				return false;
			},
			{ timeout: 5000, message: 'expected the live session to authenticate' }
		);
		ok(response instanceof Response);
		return response;
	}

	for (const [change, mutation] of [
		['dropping', { operation: 'drop_user' }],
		['deactivating', { operation: 'alter_user', active: false }],
	] as const) {
		for (const credential of ['token', 'cookie'] as const) {
			for (const surface of ['Operations API', 'MCP initialize'] as const) {
				test(
					`${surface} rejects the ${credential} after ${change} its user`,
					{ skip: credential === 'cookie' && skipOperationsLogin },
					async () => {
						const isOperations = surface === 'Operations API';
						const username = `${change}_${credential}_${isOperations ? 'ops' : 'mcp'}`;
						await addUser(username);
						const headers: Record<string, string> =
							credential === 'token'
								? { Authorization: `Bearer ${await issueToken({ username, password })}` }
								: await issueCookie(username);
						const request = () => (isOperations ? operation({ operation: 'user_info' }, headers) : mcp(headers));

						const admitted = credential === 'cookie' ? await waitForSession(request) : await request();
						const body = await expectStatus(admitted, 200);
						if (isOperations) strictEqual(JSON.parse(body).username, username);
						else ok(admitted.headers.get('mcp-session-id'), 'expected an MCP session');
						await expectStatus(await operation({ ...mutation, username }, admin), 200);
						const response = await request();
						await expectStatus(response, 401);
						if (!isOperations) strictEqual(response.headers.get('mcp-session-id'), null);
						if (headers.Cookie) strictEqual(response.headers.get('set-cookie'), null);
					}
				);
			}
		}
	}

	test('MCP initialize accepts a scoped token without a user record', async () => {
		const token = await issueToken({ username: 'scoped_credential_test', role: { permission: {} } });
		const response = await mcp({ Authorization: `Bearer ${token}` });
		await expectStatus(response, 200);
		ok(response.headers.get('mcp-session-id'), 'expected an MCP session');
	});

	test('a login-purpose token for a dropped user cannot create a session', { skip: skipOperationsLogin }, async () => {
		const username = 'dropped_login_token';
		await addUser(username);
		const token = await issueToken({ username, password, purpose: 'login' });
		await expectStatus(await operation({ operation: 'drop_user', username }, admin), 200);
		const response = await operation({ operation: 'login', token }, { Origin: origin });
		await expectStatus(response, 401);
		strictEqual(response.headers.get('set-cookie'), null);
	});

	test(
		'a rejected session can load public Operations API routes, log in again, and log out',
		{ skip: skipOperationsLogin },
		async () => {
			await addUser('retired_session_user');
			await addUser('replacement_session_user');
			const session = await issueCookie('retired_session_user');
			await expectStatus(await waitForSession(() => operation({ operation: 'user_info' }, session)), 200);
			await expectStatus(await operation({ operation: 'drop_user', username: 'retired_session_user' }, admin), 200);
			const getOperationRoute = (pathname: string) =>
				fetch(new URL(pathname, ctx.harper.operationsAPIURL), { headers: session });
			await expectStatus(await getOperationRoute('/health'), 200);
			await expectStatus(await getOperationRoute('/api/openapi/rest'), 401);

			const credentials = { username: 'replacement_session_user', password };
			await expectStatus(await operation({ operation: 'create_authentication_tokens', ...credentials }, session), 200);
			const loggedIn = await operation({ operation: 'login', ...credentials }, session);
			await expectStatus(loggedIn, 200);
			const cookieName = session.Cookie.split('=')[0];
			const replacementCookie = loggedIn.headers
				.getSetCookie()
				.map((value) => value.split(';')[0])
				.find((value) => value.startsWith(`${cookieName}=`));
			ok(replacementCookie && replacementCookie !== session.Cookie, 'expected a fresh session ID');
			const admitted = await waitForSession(() =>
				operation({ operation: 'user_info' }, { ...session, Cookie: replacementCookie })
			);
			strictEqual(JSON.parse(await expectStatus(admitted, 200)).username, credentials.username);
			await expectStatus(await operation({ operation: 'user_info' }, session), 401);
			await addUser('retired_session_user');
			await expectStatus(await operation({ operation: 'user_info' }, session), 401);
			const loggedOut = await operation({ operation: 'logout' }, session);
			await expectStatus(loggedOut, 200);
			strictEqual(loggedOut.headers.get('set-cookie'), null);
			await expectStatus(await operation({ operation: 'user_info' }, session), 401);
		}
	);

	test('Operations API logout clears a session that is still refused', { skip: skipOperationsLogin }, async () => {
		await addUser('logout_refused_session');
		const session = await issueCookie('logout_refused_session');
		await expectStatus(await operation({ operation: 'drop_user', username: 'logout_refused_session' }, admin), 200);
		const loggedOut = await operation({ operation: 'logout' }, session);
		await expectStatus(loggedOut, 200);
		strictEqual(loggedOut.headers.get('set-cookie'), null);
		await addUser('logout_refused_session');
		await expectStatus(await operation({ operation: 'user_info' }, session), 401);
	});

	test(
		'a rejected token request leaves the accompanying cookie out of the audit event',
		{ skip: skipOperationsLogin },
		async () => {
			await addUser('audit_cookie_user');
			await addUser('audit_dropped_bearer');
			const session = await issueCookie('audit_cookie_user');
			const token = await issueToken({ username: 'audit_dropped_bearer', password });
			await expectStatus(await operation({ operation: 'drop_user', username: 'audit_dropped_bearer' }, admin), 200);

			const referer = `${origin}/credential-revocation-audit`;
			const denied = await operation(
				{ operation: 'user_info' },
				{ ...session, Authorization: `Bearer ${token}`, Referer: referer }
			);
			await expectStatus(denied, 401);
			strictEqual(denied.headers.get('set-cookie'), null, 'the unrelated cookie should be left alone');
			const [auditEvent] = (await waitFor(
				async () => {
					const events = await failedAuthenticationEvents(referer);
					return events.length > 0 && events;
				},
				{ timeout: 5000, message: 'expected a failed authentication audit event' }
			)) as string[];
			const sessionId = session.Cookie.slice(session.Cookie.indexOf('=') + 1);
			ok(!auditEvent.includes(sessionId), 'authentication audit events must not contain a raw session ID');
		}
	);

	for (const [change, mutation, restore] of [
		['dropped', { operation: 'drop_user' }, { operation: 'add_user', password, role: 'credential_test', active: true }],
		['deactivated', { operation: 'alter_user', active: false }, { operation: 'alter_user', active: true }],
	] as const) {
		for (const [surface, signInPath] of [
			['the built-in login resource', '/login'],
			['a custom sign-in Resource', '/SignIn/'],
		] as const) {
			test(
				`${surface} replaces the session of a ${change} user on the application port`,
				{ skip: skipOperationsLogin },
				async () => {
					const retired = `retired_${change}_${signInPath.replace(/\W/g, '').toLowerCase()}`;
					const replacement = `replacement_${change}_${signInPath.replace(/\W/g, '').toLowerCase()}`;
					await addUser(retired);
					await addUser(replacement);
					const stale = await issueCookie(retired);
					strictEqual((await rest('/Private/', stale)).username, retired, 'login returns after its session is stored');
					await expectStatus(await operation({ ...mutation, username: retired }, admin), 200);

					const denied = await rest('/Private/', stale);
					strictEqual(denied.status, 401, denied.text);
					const anonymous = await rest('/WhoAmI/', stale);
					strictEqual(anonymous.status, 200);
					strictEqual(anonymous.username, null, 'the stale cookie is no credential');

					const signedIn = await rest(signInPath, stale, { username: replacement, password });
					strictEqual(signedIn.status, 200, signedIn.text);
					const cookieName = stale.Cookie.split('=')[0];
					const fresh = signedIn.cookies
						.map((value) => value.split(';')[0])
						.find((value) => value.startsWith(`${cookieName}=`));
					ok(fresh && fresh !== stale.Cookie, 'expected a fresh session ID');
					strictEqual((await rest('/Private/', { ...stale, Cookie: fresh })).username, replacement);

					await expectStatus(await operation({ ...restore, username: retired }, admin), 200);
					strictEqual((await rest('/WhoAmI/', stale)).username, null, 'the superseded session must stay retired');
					strictEqual((await rest('/Private/', stale)).status, 401);
				}
			);
		}
	}

	test(
		'a retained rejected cookie writes one failed authentication audit event',
		{ skip: skipOperationsLogin },
		async () => {
			await addUser('audit_retained_cookie');
			const referer = `${origin}/retained-cookie-audit`;
			const stale = { ...(await issueCookie('audit_retained_cookie')), Referer: referer };
			strictEqual((await rest('/Private/', stale)).username, 'audit_retained_cookie');
			await expectStatus(await operation({ operation: 'drop_user', username: 'audit_retained_cookie' }, admin), 200);
			for (let request = 0; request < 5; request++) strictEqual((await rest('/WhoAmI/', stale)).username, null);

			// one worker writes its log in order, so this later failure proves the earlier ones are on disk
			const flushed = `${origin}/retained-cookie-audit-flushed`;
			const unknown = `Basic ${Buffer.from('audit_flush_marker:x').toString('base64')}`;
			strictEqual((await rest('/WhoAmI/', { Authorization: unknown, Referer: flushed })).status, 401);
			await waitFor(async () => (await failedAuthenticationEvents(flushed)).length > 0, {
				timeout: 5000,
				message: 'expected the flush marker audit event',
			});
			const events = await failedAuthenticationEvents(`${referer}'`);
			strictEqual(events.length, 1, events.join('\n'));
			ok(events[0].includes("auth_strategy: 'Session'"), events[0]);
		}
	);
});
