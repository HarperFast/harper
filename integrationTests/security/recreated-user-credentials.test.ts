/**
 * A credential issued to a dropped user does not authenticate a later user created under the same name (harper#1564).
 *
 * `drop_user` then `add_user` with the same name leaves the earlier user's operation token, login token and session
 * cookie unexpired. Each names its user only by username, so before this they authenticated as the new user, with the
 * new user's role. Each is now refused, and the same kind of credential issued to the new user is accepted.
 */
import { suite, test, before, after } from 'node:test';
import { ok, strictEqual } from 'node:assert';

import { startHarper, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';

const ROLE = 'recreated_user_role';
const USERNAME = 'recreated_user';
const skipSuite = process.env.HARPER_RUNTIME === 'bun' || process.platform === 'win32';

const basic = (username: string, password: string) =>
	`Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;

suite(
	'harper#1564 credentials of a dropped user do not pass to a user recreated under its name',
	{ skip: skipSuite },
	(ctx: ContextWithHarper) => {
		let password = '';

		async function operation(body: Record<string, unknown>, headers: Record<string, string> = {}) {
			const response = await fetch(ctx.harper.operationsAPIURL, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...headers },
				body: JSON.stringify(body),
			});
			const text = await response.text();
			let json: any;
			try {
				json = JSON.parse(text);
			} catch {}
			return { status: response.status, json, text, headers: response.headers };
		}
		const admin = (body: Record<string, unknown>) =>
			operation(body, { Authorization: basic(ctx.harper.admin.username, ctx.harper.admin.password) });

		async function createUser() {
			password = `Recreated-${Date.now()}-${Math.random()}`;
			const added = await admin({ operation: 'add_user', role: ROLE, username: USERNAME, password, active: true });
			strictEqual(added.status, 200, added.text);
		}
		async function recreateUser() {
			const dropped = await admin({ operation: 'drop_user', username: USERNAME });
			strictEqual(dropped.status, 200, dropped.text);
			await createUser();
		}
		async function tokens() {
			const minted = await operation(
				{ operation: 'create_authentication_tokens' },
				{ Authorization: basic(USERNAME, password) }
			);
			strictEqual(minted.status, 200, minted.text);
			return minted.json as { operation_token: string; refresh_token: string };
		}
		async function loginToken() {
			const minted = await operation(
				{ operation: 'create_authentication_tokens', purpose: 'login' },
				{ Authorization: basic(USERNAME, password) }
			);
			strictEqual(minted.status, 200, minted.text);
			return minted.json.operation_token as string;
		}
		/** The `name=value` of the session cookie a login response set. */
		async function sessionCookie(credentials: Record<string, unknown>) {
			const login = await operation({ operation: 'login', ...credentials });
			strictEqual(login.status, 200, login.text);
			const cookie = login.headers.getSetCookie().find((value) => value.includes('-hdb-session='));
			ok(cookie, 'login set no session cookie');
			return cookie.split(';')[0];
		}
		const userInfoWithToken = (token: string) =>
			operation({ operation: 'user_info' }, { Authorization: `Bearer ${token}` });
		const userInfoWithCookie = (cookie: string) => operation({ operation: 'user_info' }, { Cookie: cookie });

		before(async () => {
			await startHarper(ctx, {
				config: { threads: { count: 1 }, authentication: { authorizeLocal: false } },
				env: { AUTHENTICATION_AUTHORIZELOCAL: 'false' },
			});
			const role = await admin({ operation: 'add_role', role: ROLE, permission: { super_user: false } });
			strictEqual(role.status, 200, role.text);
			await createUser();
		});

		after(async () => {
			await teardownHarper(ctx);
		});

		test('an operation token, a login token and a session cookie of the earlier user are refused', async () => {
			const { operation_token, refresh_token } = await tokens();
			const login = await loginToken();
			const cookie = await sessionCookie({ username: USERNAME, password });
			strictEqual((await userInfoWithToken(operation_token)).status, 200, 'the token works before the drop');
			strictEqual((await userInfoWithCookie(cookie)).status, 200, 'the cookie works before the drop');

			await recreateUser();

			const byToken = await userInfoWithToken(operation_token);
			strictEqual(byToken.status, 401, `the earlier user's operation token: ${byToken.text}`);
			const byCookie = await userInfoWithCookie(cookie);
			strictEqual(byCookie.status, 401, `the earlier user's session cookie: ${byCookie.text}`);
			const replaced = await operation({ operation: 'login', username: USERNAME, password }, { Cookie: cookie });
			strictEqual(replaced.status, 200, `a login carrying the earlier user's cookie: ${replaced.text}`);
			const replacement = replaced.headers.getSetCookie().find((value) => value.includes('-hdb-session='));
			ok(replacement && replacement.split(';')[0] !== cookie, 'the login started a fresh session');
			strictEqual((await userInfoWithCookie(cookie)).status, 401, 'the earlier cookie stays refused after the login');
			const byLoginToken = await operation({ operation: 'login', token: login });
			strictEqual(byLoginToken.status, 401, `the earlier user's login token: ${byLoginToken.text}`);
			const refreshed = await operation({ operation: 'refresh_operation_token', refresh_token });
			strictEqual(refreshed.status, 401, `the earlier user's refresh token: ${refreshed.text}`);
		});

		test('the same credentials issued to the recreated user are accepted', async () => {
			const { operation_token } = await tokens();
			const login = await loginToken();
			const cookie = await sessionCookie({ username: USERNAME, password });
			const byToken = await userInfoWithToken(operation_token);
			strictEqual(byToken.status, 200, byToken.text);
			strictEqual(byToken.json.username, USERNAME);
			const byCookie = await userInfoWithCookie(cookie);
			strictEqual(byCookie.status, 200, byCookie.text);
			strictEqual(byCookie.json.username, USERNAME);
			const tokenCookie = await sessionCookie({ token: login });
			strictEqual((await userInfoWithCookie(tokenCookie)).status, 200, 'a cookie from the login token');
		});

		test('a token minted just before the recreation is refused and carries credentials_since', async () => {
			// bound to the record's value, not ordered by time, so even a same-second recreation is refused
			const { operation_token } = await tokens();
			const claims = JSON.parse(Buffer.from(operation_token.split('.')[1], 'base64url').toString());
			strictEqual(typeof claims.credentials_since, 'number', 'the token carries the record it was issued against');
			await recreateUser();
			const byToken = await userInfoWithToken(operation_token);
			strictEqual(byToken.status, 401, byToken.text);
			strictEqual((await userInfoWithToken((await tokens()).operation_token)).status, 200);
		});

		test('a credential of a user that was not recreated keeps working across unrelated user changes', async () => {
			const { operation_token } = await tokens();
			const cookie = await sessionCookie({ username: USERNAME, password });
			password = `${password}-changed`;
			const altered = await admin({ operation: 'alter_user', username: USERNAME, password });
			strictEqual(altered.status, 200, altered.text);
			strictEqual((await userInfoWithToken(operation_token)).status, 200, 'alter_user keeps the record');
			strictEqual((await userInfoWithCookie(cookie)).status, 200, 'alter_user keeps the record');
		});
	}
);
