/**
 * Authentication integration tests.
 *
 * Ported from legacy `apiTests/tests/21_authenticationTests.mjs`. Validates:
 * - `describe_all` with valid / invalid basic-auth credentials
 * - `describe_all` without any auth (branches on `authorizeLocal`)
 * - `create_authentication_tokens` happy path + edge cases (empty fields,
 *   wrong credentials, empty both fields)
 * - `describe_all` with a valid JWT operation token
 * - a `login` session, that each sign-in starts a new one, that no other origin can use it, and that a page without
 *   an origin gets none
 *
 * Self-contained: no schema or table setup required.
 */
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import request from 'supertest';
import { startHarper, teardownHarper } from '@harperfast/integration-testing';
import { createApiClient } from './utils/client.mjs';

const skipOnBun = process.env.HARPER_RUNTIME === 'bun';

suite('Authentication', (ctx) => {
	let client;
	let admin;
	let authorizeLocal;
	let operationToken;

	before(async () => {
		await startHarper(ctx, { config: {}, env: {} });
		client = createApiClient(ctx.harper);
		admin = ctx.harper.admin;

		const config = await client.req().send({ operation: 'get_configuration' }).expect(200);
		authorizeLocal = config.body.authentication?.authorizeLocal === true;
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	test('describe_all with valid credentials returns data', async () => {
		await client.req().send({ operation: 'describe_all' }).expect(200);
	});

	test('describe_all with invalid password returns 401', async () => {
		await request(client.operationsURL)
			.post('')
			.set({
				'Authorization': `Basic ${Buffer.from(`${admin.username}:thisIsNotMyPassword`).toString('base64')}`,
				'Content-Type': 'application/json',
			})
			.send({ operation: 'describe_all' })
			.expect((r) => assert.ok(r.text.includes('Login failed'), r.text))
			.expect(401);
	});

	test('describe_all with invalid username returns 401', async () => {
		await request(client.operationsURL)
			.post('')
			.set({
				'Authorization': `Basic ${Buffer.from(`thisIsNotMyUsername:${admin.password}`).toString('base64')}`,
				'Content-Type': 'application/json',
			})
			.send({ operation: 'describe_all' })
			.expect((r) => assert.ok(r.text.includes('Login failed'), r.text))
			.expect(401);
	});

	test('describe_all with empty credentials returns 401', async () => {
		await request(client.operationsURL)
			.post('')
			.set({
				'Authorization': `Basic ${Buffer.from(':').toString('base64')}`,
				'Content-Type': 'application/json',
			})
			.send({ operation: 'describe_all' })
			.timeout(15_000)
			.expect((r) => {
				assert.ok(r.text.includes('Must login') || r.text.includes('Login failed'), r.text);
			})
			.expect(401);
	});

	test('describe_all with oversized credentials returns 401', async () => {
		const longStr = 'a'.repeat(4000);
		await request(client.operationsURL)
			.post('')
			.set({
				'Authorization': `Basic ${Buffer.from(`${longStr}:${longStr}`).toString('base64')}`,
				'Content-Type': 'application/json',
			})
			.send({ operation: 'describe_all' })
			.expect((r) => assert.ok(r.text.includes('Login failed'), r.text))
			.expect(401);
	});

	test('describe_all without auth reflects authorizeLocal mode', async () => {
		const r = await request(client.operationsURL)
			.post('')
			.set({ 'Content-Type': 'application/json' })
			.send({ operation: 'describe_all' });

		if (authorizeLocal) {
			// Fresh instance has no schemas yet so describe_all returns {}; just check it succeeded.
			assert.equal(r.status, 200, r.text);
		} else {
			assert.ok(r.text.includes('Must login'), r.text);
			assert.equal(r.status, 401, r.text);
		}
	});

	// Skipped on Bun: the operations API on Bun is served by delegating to Fastify via
	// inject() and auth is applied through fastifyAuth's Bun shim, which does not wire up
	// `baseRequest.login` for the session-establishing `login` op — so this op is a known
	// pre-existing gap on Bun (login never worked there), separate from the Node regression
	// this test guards.
	test('login operation establishes a session (Studio bootstrap path)', { skip: skipOnBun }, async () => {
		// Studio calls the `login` operation to set up the admin user on a new cluster. This
		// exercises auth's session middleware on the operations-API port; that middleware runs
		// only on the main thread, so if it is not registered there the operation fails with
		// "No session for login". Guards the regression from removing auth's main-thread
		// registration.
		const response = await request(client.operationsURL)
			.post('')
			.set('Content-Type', 'application/json')
			.send({ operation: 'login', username: admin.username, password: admin.password })
			.expect((r) => assert.ok(r.text.includes('Login successful'), r.text))
			.expect(200);

		// A successful login must establish a session cookie — Studio relies on it.
		const setCookie = response.headers['set-cookie'];
		assert.ok(
			Array.isArray(setCookie) && setCookie.some((c) => c.includes('hdb-session=')),
			`expected an hdb-session cookie, got ${JSON.stringify(setCookie)}`
		);
	});

	const send = (headers, operation) =>
		request(client.operationsURL)
			.post('')
			.set({ 'Content-Type': 'application/json', ...headers })
			.send(operation);

	test('a sign-in starts a new session and ends the one the browser brought', { skip: skipOnBun }, async () => {
		const Origin = 'https://harper.corp.example';
		const { username, password } = admin;
		const signIn = { operation: 'login', username, password };
		const cookieFrom = async (headers, operation) => {
			const response = await send({ Origin, ...headers }, operation).expect(200);
			assert.strictEqual(response.headers['set-cookie']?.length, 1);
			return response.headers['set-cookie'][0].split(';')[0];
		};
		// an anonymous session, which a sign-out starts as well
		const known = await cookieFrom({}, { operation: 'logout' });
		const first = await cookieFrom({ Cookie: known }, signIn);
		const second = await cookieFrom({ Cookie: first }, signIn);
		for (const [which, Cookie, status] of [
			['known', known, 401],
			['first', first, 401],
			['second', second, 200],
		]) {
			const answer = await send({ Origin, Cookie }, { operation: 'user_info' });
			assert.strictEqual(answer.status, status, `${which}: ${answer.text}`);
		}
	});

	test('a session works only for the origin that signed in', { skip: skipOnBun }, async () => {
		const Origin = 'https://harper.corp.example';
		const { username, password } = admin;
		const login = await send({ Origin }, { operation: 'login', username, password }).expect(200);
		const [Cookie] = login.headers['set-cookie'][0].split(';');

		const own = await send({ Origin, Cookie }, { operation: 'user_info' }).expect(200);
		assert.strictEqual(own.body.username, username);
		// a browser sends the cookie with requests from these pages too
		for (const other of ['https://harper-corp.example', 'https://harper_corp.example', `${Origin}:8443`]) {
			const refused = await send({ Origin: other, Cookie }, { operation: 'user_info' });
			assert.strictEqual(refused.status, 401, `${other}: ${refused.text}`);
		}
	});

	test('a form on a page with a no-referrer policy signs in to its own host', { skip: skipOnBun }, async () => {
		const form = { 'Origin': 'null', 'Sec-Fetch-Site': 'same-origin' };
		const { username, password } = admin;
		const login = await send(form, { operation: 'login', username, password }).expect(200);
		const [Cookie] = login.headers['set-cookie'][0].split(';');

		for (const headers of [form, { Origin: new URL(client.operationsURL).origin }]) {
			const own = await send({ ...headers, Cookie }, { operation: 'user_info' }).expect(200);
			assert.strictEqual(own.body.username, username);
		}
		const other = await send({ 'Origin': 'null', 'Sec-Fetch-Site': 'cross-site', Cookie }, { operation: 'user_info' });
		assert.strictEqual(other.status, 401, other.text);
	});

	test('a page without an origin cannot use a session', { skip: skipOnBun }, async () => {
		const page = { 'Origin': 'null', 'Sec-Fetch-Site': 'cross-site' };
		const { username, password } = admin;
		const login = { operation: 'login', username, password };
		const refused = await send(page, login);
		assert.strictEqual(refused.status, 403, refused.text);
		assert.match(refused.body.error, /'Origin: null'/);
		assert.strictEqual(refused.headers['set-cookie'], undefined);

		// the cookie that an earlier release gave such a page
		const signedIn = await send({}, login).expect(200);
		const Cookie = signedIn.headers['set-cookie'][0].replace(/^.*?-hdb-session=([^;]+).*$/, 'null-hdb-session=$1');
		const other = await send({ ...page, Cookie }, { operation: 'user_info' });
		assert.strictEqual(other.status, 401, other.text);

		const Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
		const own = await send({ ...page, Authorization }, { operation: 'user_info' }).expect(200);
		assert.strictEqual(own.body.username, username);
	});

	// Fabric Connect flow (harper#1544): mint a purpose-scoped login token, then trade it for a
	// session cookie via `login` — without ever sending username/password to this instance.
	test('login operation exchanges a login-purpose token for a session cookie', { skip: skipOnBun }, async () => {
		const tokenResponse = await request(client.operationsURL)
			.post('')
			.set('Content-Type', 'application/json')
			.send({
				operation: 'create_authentication_tokens',
				username: admin.username,
				password: admin.password,
				purpose: 'login',
			})
			.expect(200);
		// Same field as a regular operation-token mint — purpose: 'login' doesn't change the response shape.
		assert.ok(tokenResponse.body.operation_token, tokenResponse.text);
		assert.equal(tokenResponse.body.refresh_token, undefined, tokenResponse.text);

		const loginResponse = await request(client.operationsURL)
			.post('')
			.set('Content-Type', 'application/json')
			.send({ operation: 'login', token: tokenResponse.body.operation_token })
			.expect((r) => assert.ok(r.text.includes('Login successful'), r.text))
			.expect(200);

		const setCookie = loginResponse.headers['set-cookie'];
		assert.ok(
			Array.isArray(setCookie) && setCookie.some((c) => c.includes('hdb-session=')),
			`expected an hdb-session cookie, got ${JSON.stringify(setCookie)}`
		);
	});

	test('a login-purpose token is rejected as a Bearer API credential', async () => {
		const tokenResponse = await request(client.operationsURL)
			.post('')
			.set('Content-Type', 'application/json')
			.send({
				operation: 'create_authentication_tokens',
				username: admin.username,
				password: admin.password,
				purpose: 'login',
			})
			.expect(200);

		await request(client.operationsURL)
			.post('')
			.set('Content-Type', 'application/json')
			.set('Authorization', `Bearer ${tokenResponse.body.operation_token}`)
			.send({ operation: 'describe_all' })
			.expect((r) => assert.ok(r.text.includes('"error":"invalid token"'), r.text))
			.expect(401);
	});

	test('create_authentication_tokens with valid credentials returns operation token', async () => {
		const response = await request(client.operationsURL)
			.post('')
			.set('Content-Type', 'application/json')
			.send({
				operation: 'create_authentication_tokens',
				username: admin.username,
				password: admin.password,
			})
			.expect(200);

		assert.ok(response.body.hasOwnProperty('operation_token'), response.text);
		assert.ok(response.body.operation_token, response.text);
		operationToken = response.body.operation_token;
	});

	test('describe_all with valid bearer token returns data', async () => {
		await request(client.operationsURL)
			.post('')
			.set('Content-Type', 'application/json')
			.set('Authorization', `Bearer ${operationToken}`)
			.send({ operation: 'describe_all' })
			// Fresh instance has no schemas; just verify the token was accepted (200).
			.expect(200);
	});

	test('create_authentication_tokens with empty password returns 400', async () => {
		await request(client.operationsURL)
			.post('')
			.set('Content-Type', 'application/json')
			.send({ operation: 'create_authentication_tokens', username: admin.username, password: '' })
			.expect((r) => assert.ok(JSON.stringify(r.body).includes("'password' is not allowed to be empty"), r.text))
			.expect(400);
	});

	test('create_authentication_tokens with empty username returns 400', async () => {
		await request(client.operationsURL)
			.post('')
			.set('Content-Type', 'application/json')
			.send({ operation: 'create_authentication_tokens', username: '', password: admin.password })
			.expect((r) => assert.ok(JSON.stringify(r.body).includes("'username' is not allowed to be empty"), r.text))
			.expect(400);
	});

	test('create_authentication_tokens with wrong credentials returns 401', async () => {
		await request(client.operationsURL)
			.post('')
			.set('Content-Type', 'application/json')
			.send({ operation: 'create_authentication_tokens', username: 'wronguser', password: 'wrongpass' })
			.expect((r) => assert.ok(JSON.stringify(r.body).includes('invalid credentials'), r.text))
			.expect(401);
	});

	test('create_authentication_tokens with both fields empty reflects authorizeLocal mode', async () => {
		const r = await request(client.operationsURL)
			.post('')
			.set('Content-Type', 'application/json')
			.send({ operation: 'create_authentication_tokens', username: '', password: '' });

		if (authorizeLocal) {
			// Loopback auto-auth means the request reaches validation — both fields empty → 400
			assert.ok(JSON.stringify(r.body).includes("'username' is not allowed to be empty"), r.text);
			assert.equal(r.status, 400, r.text);
		} else {
			assert.ok(JSON.stringify(r.body).includes('Must login'), r.text);
			assert.equal(r.status, 401, r.text);
		}
	});
});
