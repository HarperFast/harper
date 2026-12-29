'use strict';

const assert = require('node:assert');
const { randomUUID } = require('node:crypto');
const testUtils = require('../testUtils.js');
const { waitFor } = require('../waitFor');
const { databases } = require('#src/resources/databases');
const { Headers } = require('#src/server/serverHelpers/Headers');
const { authentication } = require('#src/security/auth');
const { runStartup } = require('#src/utility/lifecycle');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');

function remoteRequest(headerObject = {}) {
	return {
		method: 'GET',
		url: '/',
		pathname: '/',
		ip: '203.0.113.7',
		headers: { asObject: { host: 'example.com', ...headerObject }, get: (name) => headerObject[name.toLowerCase()] },
		peerCertificate: { subject: null },
	};
}

async function authenticate(request, handler = () => {}) {
	let seen;
	const response = await authentication(request, async (authenticated) => {
		seen = authenticated.user;
		await handler(authenticated);
		return { status: 200, headers: new Headers() };
	});
	return { user: seen, response };
}

function sessionCookie(response) {
	return response.headers.get('Set-Cookie').split(';')[0];
}

const sessionIdOf = (cookie) => cookie.slice(cookie.indexOf('=') + 1);

async function storedSession(cookie) {
	return databases.system.hdb_session.get(sessionIdOf(cookie));
}

describe('authentication session helpers', function () {
	before(async () => {
		testUtils.preTestPrep();
		testUtils.setupTestDBPath();
		await testUtils.ensureSystemTables();
		await runStartup();
		setMainIsWorker(true);
	});

	afterEach(() => testUtils.seedUsers());

	it('gives a request with no cookie an empty session it can start', async () => {
		let session;
		const { user, response } = await authenticate(remoteRequest(), (request) => {
			session = { ...request.session };
			return request.session.update({ cart: ['widget'] });
		});
		assert.strictEqual(user, undefined);
		assert.deepStrictEqual(Object.keys(session), ['update']);
		const cookie = sessionCookie(response);
		assert.match(cookie, /^example\.com-hdb-session=/);
		assert.deepStrictEqual((await storedSession(cookie)).cart, ['widget']);
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});

	it('loads the session and its user from the session cookie', async () => {
		const login = await authenticate(remoteRequest(), (request) => request.login('admin', 'password'));
		const cookie = sessionCookie(login.response);
		await waitFor(async () => (await storedSession(cookie))?.user === 'admin');
		let session;
		const { user, response } = await authenticate(remoteRequest({ cookie: `other=1; ${cookie}` }), (request) => {
			session = request.session;
			return request.session.update({ ...request.session, cart: ['gadget'] });
		});
		assert.strictEqual(user.username, 'admin');
		assert.strictEqual(session.user, 'admin');
		assert.strictEqual(session.id, sessionIdOf(cookie));
		assert.strictEqual(response.headers.get('Set-Cookie'), undefined, 'an existing session is not re-issued');
		await waitFor(async () => (await storedSession(cookie))?.cart?.[0] === 'gadget');
		assert.strictEqual((await storedSession(cookie)).user, 'admin');
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});

	it('finds the session of a page over HTTP/2, and shares it with the domain of its host', async () => {
		const env = require('#src/utility/environment/environmentManager');
		const authority = { 'host': undefined, ':authority': 'app.example:9926' };
		const domains = env.get('authentication_cookie_domains');
		env.setProperty('authentication_cookie_domains', ['.app.example']);
		try {
			const login = await authenticate(remoteRequest({ ...authority, origin: 'https://app.example:9926' }), (request) =>
				request.login('admin', 'password')
			);
			assert.match(login.response.headers.get('Set-Cookie'), /; Domain=\.app\.example(;|$)/);
			const cookie = sessionCookie(login.response);
			const { user } = await authenticate(remoteRequest({ ...authority, cookie }));
			assert.strictEqual(user?.username, 'admin', 'a same-origin GET sends no Origin');
			await databases.system.hdb_session.delete(sessionIdOf(cookie));
			const other = await authenticate(remoteRequest({ ...authority, ':authority': 'other-app.example' }), (request) =>
				request.session.update({ cart: ['widget'] })
			);
			assert.doesNotMatch(other.response.headers.get('Set-Cookie'), /Domain/, 'a host whose name only ends the same');
			await databases.system.hdb_session.delete(sessionIdOf(sessionCookie(other.response)));
		} finally {
			env.setProperty('authentication_cookie_domains', domains);
		}
	});

	it('uses a session only for the origin that started it', async () => {
		const origin = 'https://a.b.example';
		const login = await authenticate(remoteRequest({ origin }), (request) => request.login('admin', 'password'));
		const cookie = sessionCookie(login.response);
		await waitFor(async () => (await storedSession(cookie))?.user === 'admin');
		const userOf = async (headers) => (await authenticate(remoteRequest({ cookie, ...headers }))).user?.username;
		assert.strictEqual(await userOf({ origin }), 'admin');
		assert.strictEqual(await userOf({ host: 'a.b.example' }), 'admin', 'a same-origin GET sends no Origin');
		for (const other of ['a-b.example', 'a_b.example', 'a.b-example', 'a.b.example:8443', 'c.example']) {
			assert.strictEqual(await userOf({ origin: `https://${other}` }), undefined, other);
			assert.strictEqual(await userOf({ host: other }), undefined, other);
		}
		// the name an earlier release gave both a.b.example and a-b.example
		const earlier = `a_b.example-hdb-session=${sessionIdOf(cookie)}`;
		for (const host of ['a.b.example', 'a-b.example', 'a_b.example'])
			assert.strictEqual(await userOf({ origin: `https://${host}`, cookie: earlier }), undefined, host);
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});

	it('gives a form on a page with a no-referrer policy the session of its own host', async () => {
		const host = 'a.b.example';
		const form = { host, 'origin': 'null', 'sec-fetch-site': 'same-origin' };
		const login = await authenticate(remoteRequest(form), (request) => request.login('admin', 'password'));
		const cookie = sessionCookie(login.response);
		await waitFor(async () => (await storedSession(cookie))?.user === 'admin');
		const userOf = async (headers) => (await authenticate(remoteRequest({ host, cookie, ...headers }))).user?.username;
		assert.strictEqual(await userOf(form), 'admin');
		assert.strictEqual(await userOf({}), 'admin', 'the page it leads to');
		assert.strictEqual(await userOf({ origin: `https://${host}` }), 'admin', 'a fetch from that page');
		for (const site of ['cross-site', 'same-site', undefined])
			assert.strictEqual(await userOf({ 'origin': 'null', 'sec-fetch-site': site }), undefined, site);
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});

	it('gives a page without an origin no session', async () => {
		const sessions = databases.system.hdb_session;
		const earlier = { id: randomUUID(), user: 'admin' };
		await sessions.put(earlier);
		const cookie = `null-hdb-session=${earlier.id}`;
		const refused = { statusCode: 403, message: /'Origin: null'/ };
		for (const site of ['cross-site', 'same-site', undefined]) {
			const page = { cookie, 'origin': 'null', 'sec-fetch-site': site };
			const { user, response } = await authenticate(remoteRequest(page), async (request) => {
				assert.deepStrictEqual(Object.keys(request.session), ['update']);
				await assert.rejects(request.login('admin', 'wrong password'), refused);
				await assert.rejects(request.session.update({ cart: ['widget'] }), refused);
				await assert.rejects(request.session.update({ user: null }), refused);
				assert.strictEqual(request.user, undefined);
			});
			assert.strictEqual(user, undefined, site);
			assert.strictEqual(response.headers.get('Set-Cookie'), undefined, site);
		}
		const { user } = await authenticate(remoteRequest({ host: 'null', cookie }));
		assert.strictEqual(user?.username, 'admin');
		await sessions.delete(earlier.id);
	});

	it('keeps update and login working when detached from the request or copied', async () => {
		let copied;
		const { response } = await authenticate(remoteRequest(), async (request) => {
			const { login } = request;
			await login('admin', 'password');
			const { update } = request.session;
			await update({ user: 'admin', step: 1 });
			copied = { ...request.session };
			await copied.update({ user: 'admin', step: 2 });
		});
		const cookie = sessionCookie(response);
		await waitFor(async () => (await storedSession(cookie))?.step === 2);
		assert.strictEqual((await storedSession(cookie)).user, 'admin');
		assert.strictEqual(typeof copied.update, 'function');
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});

	it('keeps a login through a later update that spreads the session', async () => {
		const { response } = await authenticate(remoteRequest(), async (request) => {
			await request.login('admin', 'password');
			assert.strictEqual(request.session.user, 'admin');
			await request.session.update({ ...request.session, theme: 'dark' });
		});
		const cookie = sessionCookie(response);
		await waitFor(async () => (await storedSession(cookie))?.theme === 'dark');
		assert.strictEqual((await storedSession(cookie)).user, 'admin');
		const { user } = await authenticate(remoteRequest({ cookie }));
		assert.strictEqual(user?.username, 'admin');
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});

	it('fails a login whose session cannot be stored', async () => {
		const { __setReadOnlyModeForTest } = require('#src/resources/readOnlyMode');
		let failure;
		await authenticate(remoteRequest(), async (request) => {
			__setReadOnlyModeForTest(true);
			try {
				await request.login('admin', 'password');
			} catch (error) {
				failure = error;
			} finally {
				__setReadOnlyModeForTest(undefined);
			}
		});
		assert.ok(failure, 'a login that stored no session must not report success');
	});

	it('overwrites a stored session field named update with the helper', async () => {
		const first = await authenticate(remoteRequest(), (request) => request.session.update({ update: 'stored' }));
		const cookie = sessionCookie(first.response);
		assert.strictEqual((await storedSession(cookie)).update, 'stored', 'premise: the row has an update field');
		let update;
		await authenticate(remoteRequest({ cookie }), (request) => (update = request.session.update));
		assert.strictEqual(typeof update, 'function');
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});

	it('sets the cookie on the response itself for an update after authentication returned', async () => {
		let request;
		const { response } = await authenticate(remoteRequest(), (authenticated) => (request = authenticated));
		assert.strictEqual(response.headers.get('Set-Cookie'), undefined);
		await request.session.update({ cart: ['late'] });
		const cookie = sessionCookie(response);
		assert.deepStrictEqual((await storedSession(cookie)).cart, ['late']);
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});
});
