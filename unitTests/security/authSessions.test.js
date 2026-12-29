'use strict';

const assert = require('node:assert');
const testUtils = require('../testUtils.js');
const { waitFor } = require('../waitFor');
const { databases } = require('#src/resources/databases');
const { server } = require('#src/server/Server');
const { Headers } = require('#src/server/serverHelpers/Headers');
const { authentication } = require('#src/security/auth');
const { getDeferredCredentialRejection } = require('#src/security/deferredAuthentication');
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
		assert.match(cookie, /^example_com-hdb-session=/);
		assert.deepStrictEqual((await storedSession(cookie)).cart, ['widget']);
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});

	it('loads the session and its user from the session cookie', async () => {
		const login = await authenticate(remoteRequest(), (request) => request.login('admin', 'password'));
		const cookie = sessionCookie(login.response);
		assert.strictEqual((await storedSession(cookie))?.user, 'admin', 'login returns after its session is stored');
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

	describe('a session whose stored user is missing', () => {
		const username = 'missing_session_user';
		let cookie;

		beforeEach(async () => {
			const { response } = await authenticate(remoteRequest(), (request) =>
				request.session.update({ user: username, cart: ['widget'] })
			);
			cookie = sessionCookie(response);
			await waitFor(async () => (await storedSession(cookie))?.user === username);
		});

		afterEach(() => databases.system.hdb_session.delete(sessionIdOf(cookie)));

		it('carries no credential on application HTTP, even when an override delegates the lookup', async () => {
			const getUser = server.getUser;
			server.getUser = (...args) => getUser.apply(server, args);
			try {
				const request = remoteRequest({ cookie });
				let session;
				const { user, response } = await authenticate(request, (authenticated) => {
					session = { ...authenticated.session };
				});
				assert.strictEqual(response.status, 200, 'the route decides, as for a request with no cookie');
				assert.strictEqual(user, undefined);
				assert.deepStrictEqual(Object.keys(session), ['update'], 'the refused session exposes none of its fields');
				assert.strictEqual(getDeferredCredentialRejection(request), undefined);
			} finally {
				server.getUser = getUser;
			}
		});

		it('keeps the rejection for a WebSocket upgrade', async () => {
			const request = { ...remoteRequest({ cookie }), isWebSocket: true };
			const { user } = await authenticate(request);
			assert.strictEqual(user, undefined);
			assert.strictEqual(getDeferredCredentialRejection(request)?.status, 401);
		});

		it('answers 401 in place on the Operations API', async () => {
			let reached = false;
			const { response } = await authenticate({ ...remoteRequest({ cookie }), isOperationsServer: true }, () => {
				reached = true;
			});
			assert.strictEqual(response.status, 401);
			assert.strictEqual(reached, false);
		});

		it('retires the refused row when a sign-in replaces it', async () => {
			const { user, response } = await authenticate(remoteRequest({ cookie }), (request) =>
				request.login('admin', 'password')
			);
			assert.strictEqual(user, undefined, 'the handler starts with no principal');
			const replacement = sessionCookie(response);
			assert.notStrictEqual(replacement, cookie);
			try {
				assert.strictEqual(
					(await storedSession(replacement))?.user,
					'admin',
					'login returns after its session is stored'
				);
				assert.ok(!(await storedSession(cookie)), 'the superseded binding must not outlive the sign-in');
			} finally {
				await databases.system.hdb_session.delete(sessionIdOf(replacement));
			}
		});

		it('retires the refused row when the sign-in follows another write in the same request', async () => {
			const { response } = await authenticate(remoteRequest({ cookie }), async (request) => {
				await request.session.update({ cart: ['gadget'] });
				await request.login('admin', 'password');
			});
			const replacement = sessionCookie(response);
			try {
				assert.strictEqual((await storedSession(replacement))?.user, 'admin');
				assert.ok(!(await storedSession(cookie)), 'the earlier write must not make the sign-in forget the refused ID');
			} finally {
				await databases.system.hdb_session.delete(sessionIdOf(replacement));
			}
		});

		it('keeps a row that another request rebound while the sign-in was pending', async () => {
			const { response } = await authenticate(remoteRequest({ cookie }), async (request) => {
				await databases.system.hdb_session.put({ id: sessionIdOf(cookie), user: 'admin' });
				await request.login('admin', 'password');
			});
			const replacement = sessionCookie(response);
			try {
				assert.notStrictEqual(replacement, cookie);
				assert.strictEqual((await storedSession(cookie))?.user, 'admin');
			} finally {
				await databases.system.hdb_session.delete(sessionIdOf(replacement));
			}
		});

		it('leaves the refused row alone when a write sets no user', async () => {
			const { response } = await authenticate(remoteRequest({ cookie }), (request) =>
				request.session.update({ ...request.session, cart: ['gadget'] })
			);
			const replacement = sessionCookie(response);
			assert.notStrictEqual(replacement, cookie);
			try {
				assert.deepStrictEqual((await storedSession(replacement)).cart, ['gadget']);
				assert.strictEqual((await storedSession(replacement)).user, undefined);
				assert.strictEqual(
					(await storedSession(cookie)).user,
					username,
					'a replica that still has the user keeps its session'
				);
			} finally {
				await databases.system.hdb_session.delete(sessionIdOf(replacement));
			}
		});

		it('keeps a response that sets a replacement cookie out of shared caches', async () => {
			const response = await authentication(remoteRequest({ cookie }), async (request) => {
				await request.session.update({ cart: ['gadget'] });
				return { status: 200, headers: new Headers({ 'Cache-Control': 'max-age=60' }) };
			});
			const replacement = sessionCookie(response);
			try {
				assert.notStrictEqual(replacement, cookie);
				assert.strictEqual(response.headers.get('Cache-Control'), 'max-age=60, private');
				assert.match(String(response.headers.get('Vary')), /\bCookie\b/);
			} finally {
				await databases.system.hdb_session.delete(sessionIdOf(replacement));
			}
		});

		it('clears the presented row on sign-out', async () => {
			const { response } = await authenticate(remoteRequest({ cookie }), (request) =>
				request.session.update({ user: null })
			);
			assert.strictEqual(response.headers.get('Set-Cookie'), undefined);
			assert.strictEqual((await storedSession(cookie)).user, null);
		});

		it('retires the refused row when the sign-out follows another write in the same request', async () => {
			const { response } = await authenticate(remoteRequest({ cookie }), async (request) => {
				await request.session.update({ cart: ['gadget'] });
				await request.session.update({ user: null });
			});
			const replacement = sessionCookie(response);
			assert.notStrictEqual(replacement, cookie);
			try {
				assert.strictEqual((await storedSession(replacement)).user, null);
				assert.ok(!(await storedSession(cookie)), 'restoring the user must not revive the signed-out cookie');
			} finally {
				await databases.system.hdb_session.delete(sessionIdOf(replacement));
			}
		});
	});

	it('accepts a session principal supplied by the override without a stored user', async () => {
		const principal = { username: 'custom_session_user' };
		const { response } = await authenticate(remoteRequest(), (request) =>
			request.session.update({ user: principal.username })
		);
		const cookie = sessionCookie(response);
		const getUser = server.getUser;
		server.getUser = function (username) {
			assert.strictEqual(this, server);
			assert.strictEqual(username, principal.username);
			return principal;
		};
		try {
			await waitFor(async () => (await storedSession(cookie))?.user === principal.username);
			const authorization = `Basic ${Buffer.from(`${principal.username}:credential`).toString('base64')}`;
			assert.strictEqual((await authenticate(remoteRequest({ authorization }))).user, principal);
			assert.strictEqual((await authenticate(remoteRequest({ cookie }))).user, principal);
		} finally {
			server.getUser = getUser;
			await databases.system.hdb_session.delete(sessionIdOf(cookie));
		}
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
