'use strict';

const assert = require('node:assert');
const testUtils = require('../testUtils.js');
const { waitFor } = require('../waitFor');
const { databases } = require('#src/resources/databases');
const { Headers } = require('#src/server/serverHelpers/Headers');
const { authentication } = require('#src/security/auth');
const { server } = require('#src/server/Server');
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
		const stored = await storedSession(cookie);
		assert.strictEqual(stored.user, 'admin');
		assert.strictEqual(
			stored.credentialsSince,
			databases.system.hdb_user.primaryStore.getEntry('admin').value.credentials_since ?? 0,
			'the spread keeps the record the login signed in against'
		);
		const { user } = await authenticate(remoteRequest({ cookie }));
		assert.strictEqual(user?.username, 'admin');
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});

	describe('a session of an earlier user of its user name (harper#1564)', () => {
		const USERNAME = 'recreated_session_user';
		const recreatedUser = () =>
			testUtils.seedUsers([
				{
					username: USERNAME,
					active: true,
					credentials_since: Date.now(),
					role: { role: 'recreated_session_role', permission: { super_user: false } },
				},
			]);
		const cookieFor = (id) => `example_com-hdb-session=${id}`;
		let id;
		beforeEach(() => (id = `recreated-${Math.random().toString(36).slice(2)}`));
		afterEach(() => id && databases.system.hdb_session.delete(id));

		it('refuses a session signed in before its user record was created', async () => {
			await recreatedUser();
			const createdTime = databases.system.hdb_user.primaryStore.getEntry(USERNAME).value.credentials_since;
			await databases.system.hdb_session.put({ id, user: USERNAME, credentialsSince: createdTime - 1 });
			const { user } = await authenticate(remoteRequest({ cookie: cookieFor(id) }));
			assert.strictEqual(user, undefined);
		});

		it('refuses a session signed in against another record even when its value is later', async () => {
			await recreatedUser();
			const since = databases.system.hdb_user.primaryStore.getEntry(USERNAME).value.credentials_since;
			// as a node whose clock runs ahead would have stamped it under a time ordering
			await databases.system.hdb_session.put({ id, user: USERNAME, credentialsSince: since + 1000 });
			const { user } = await authenticate(remoteRequest({ cookie: cookieFor(id) }));
			assert.strictEqual(user, undefined);
		});

		it('accepts a session signed in when or after its user record was created', async () => {
			await recreatedUser();
			const createdTime = databases.system.hdb_user.primaryStore.getEntry(USERNAME).value.credentials_since;
			await databases.system.hdb_session.put({ id, user: USERNAME, credentialsSince: createdTime });
			const { user } = await authenticate(remoteRequest({ cookie: cookieFor(id) }));
			assert.strictEqual(user?.username, USERNAME);
		});

		it('refuses a session stored without credentialsSince before its user record was created', async () => {
			await databases.system.hdb_session.put({ id, user: USERNAME });
			await new Promise((resolve) => setTimeout(resolve, 5));
			await recreatedUser();
			const { user } = await authenticate(remoteRequest({ cookie: cookieFor(id) }));
			assert.strictEqual(user, undefined);
		});

		it('keeps refusing a session that a write in its refused request spreads', async () => {
			await databases.system.hdb_session.put({ id, user: USERNAME });
			await new Promise((resolve) => setTimeout(resolve, 5));
			await recreatedUser();
			const refused = await authenticate(remoteRequest({ cookie: cookieFor(id) }), (request) =>
				request.session.update({ ...request.session, cart: ['widget'] })
			);
			const fresh = sessionIdOf(sessionCookie(refused.response));
			assert.notStrictEqual(fresh, id, 'the write started a fresh session');
			assert.strictEqual((await databases.system.hdb_session.get(fresh))?.user, undefined);
			await databases.system.hdb_session.delete(fresh);
			const { user } = await authenticate(remoteRequest({ cookie: cookieFor(id) }));
			assert.strictEqual(user, undefined);
		});

		it('signs a login on a refused session into a fresh session, leaving the old cookie refused', async () => {
			await databases.system.hdb_session.put({ id, user: 'admin', credentialsSince: 1 });
			await databases.system.hdb_user.patch('admin', { credentials_since: 2 });
			try {
				const login = await authenticate(remoteRequest({ cookie: cookieFor(id) }), (request) =>
					request.login('admin', 'password')
				);
				const fresh = sessionIdOf(sessionCookie(login.response));
				assert.notStrictEqual(fresh, id);
				assert.strictEqual((await authenticate(remoteRequest({ cookie: cookieFor(fresh) }))).user?.username, 'admin');
				assert.strictEqual((await authenticate(remoteRequest({ cookie: cookieFor(id) }))).user, undefined);
				await databases.system.hdb_session.delete(fresh);
			} finally {
				await databases.system.hdb_user.patch('admin', { credentials_since: null });
			}
		});

		it('does not re-date a session that a request authenticated another way rewrites', async () => {
			await databases.system.hdb_session.put({ id, user: USERNAME });
			await new Promise((resolve) => setTimeout(resolve, 5));
			await recreatedUser();
			const basicAdmin = `Basic ${Buffer.from('admin:password').toString('base64')}`;
			const other = await authenticate(remoteRequest({ cookie: cookieFor(id), authorization: basicAdmin }), (request) =>
				request.session.update({ ...request.session, cart: ['widget'] })
			);
			assert.strictEqual(other.user?.username, 'admin');
			const rewritten = await databases.system.hdb_session.get(id);
			assert.strictEqual(rewritten.user, USERNAME);
			assert.strictEqual(rewritten.credentialsSince, -1, "still an earlier user's row");
			const { user } = await authenticate(remoteRequest({ cookie: cookieFor(id) }));
			assert.strictEqual(user, undefined);
		});

		it('keeps what a login signed in against through a later write that does not spread it', async () => {
			await databases.system.hdb_session.put({ id, user: 'admin' });
			const basicAdmin = `Basic ${Buffer.from('admin:password').toString('base64')}`;
			await authenticate(remoteRequest({ cookie: cookieFor(id), authorization: basicAdmin }), async (request) => {
				await request.login('admin', 'password');
				await request.session.update({ user: 'admin', step: 1 });
			});
			const stored = await databases.system.hdb_session.get(id);
			assert.strictEqual(stored.step, 1);
			assert.strictEqual(
				stored.credentialsSince,
				databases.system.hdb_user.primaryStore.getEntry('admin').value.credentials_since ?? 0,
				'the write kept what the login signed in against'
			);
			const { user } = await authenticate(remoteRequest({ cookie: cookieFor(id) }));
			assert.strictEqual(user?.username, 'admin');
		});

		it('starts a fresh session for a login on a request authenticated another way over an earlier sign-in', async () => {
			await databases.system.hdb_session.put({ id, user: 'admin', credentialsSince: 1, cart: ['earlier'] });
			await databases.system.hdb_user.patch('admin', { credentials_since: 2 });
			try {
				const basicAdmin = `Basic ${Buffer.from('admin:password').toString('base64')}`;
				const login = await authenticate(
					remoteRequest({ cookie: cookieFor(id), authorization: basicAdmin }),
					async (request) => {
						await request.login('admin', 'password');
						await request.session.update({ ...request.session, theme: 'dark' });
					}
				);
				const fresh = sessionIdOf(sessionCookie(login.response));
				assert.notStrictEqual(fresh, id);
				assert.strictEqual(await databases.system.hdb_session.get(id), null, 'the old row is ended');
				assert.strictEqual(
					(await databases.system.hdb_session.get(fresh)).cart,
					undefined,
					'nothing of the earlier row'
				);
				assert.strictEqual((await authenticate(remoteRequest({ cookie: cookieFor(id) }))).user, undefined);
				await databases.system.hdb_session.delete(fresh);
			} finally {
				await databases.system.hdb_user.patch('admin', { credentials_since: null });
			}
		});

		it('keeps the session id on a WebSocket, where no fresh cookie could reach the client', async () => {
			await databases.system.hdb_session.put({ id, cart: ['widget'] });
			const request = remoteRequest({ cookie: cookieFor(id) });
			request.isWebSocket = true;
			await authenticate(request, (authenticated) => authenticated.session.update({ user: 'admin' }));
			assert.strictEqual((await databases.system.hdb_session.get(id))?.user, 'admin');
		});

		it('ends an earlier same-name row on a login over a WebSocket, which no fresh cookie reaches', async () => {
			await databases.system.hdb_session.put({ id, user: 'admin', credentialsSince: 1 });
			await databases.system.hdb_user.patch('admin', { credentials_since: 2 });
			try {
				const request = remoteRequest({
					cookie: cookieFor(id),
					authorization: `Basic ${Buffer.from('admin:password').toString('base64')}`,
				});
				request.isWebSocket = true;
				let fresh;
				await authenticate(request, async (authenticated) => {
					await authenticated.login('admin', 'password');
					fresh = authenticated.session.id;
				});
				assert.strictEqual(await databases.system.hdb_session.get(id), null);
				if (fresh) await databases.system.hdb_session.delete(fresh);
			} finally {
				await databases.system.hdb_user.patch('admin', { credentials_since: null });
			}
		});

		it('gives back the id a failed sign-in on a refused cookie minted, so a later write sends its own cookie', async () => {
			const { __setReadOnlyModeForTest } = require('#src/resources/readOnlyMode');
			await databases.system.hdb_session.put({ id, user: 'admin', credentialsSince: 1 });
			await databases.system.hdb_user.patch('admin', { credentials_since: 2 });
			try {
				let failure;
				const { response } = await authenticate(remoteRequest({ cookie: cookieFor(id) }), async (request) => {
					__setReadOnlyModeForTest(true);
					try {
						await request.session.update({ user: 'admin' });
					} catch (error) {
						failure = error;
					} finally {
						__setReadOnlyModeForTest(undefined);
					}
					await request.session.update({ cart: ['after'] });
				});
				assert.ok(failure);
				const fresh = sessionIdOf(sessionCookie(response));
				assert.notStrictEqual(fresh, id);
				assert.deepStrictEqual((await databases.system.hdb_session.get(fresh)).cart, ['after']);
				await databases.system.hdb_session.delete(fresh);
			} finally {
				await databases.system.hdb_user.patch('admin', { credentials_since: null });
			}
		});

		it("keeps an anonymous session's values through a login that starts a fresh session", async () => {
			await databases.system.hdb_session.put({ id, cart: ['mine'] });
			const login = await authenticate(remoteRequest({ cookie: cookieFor(id) }), async (request) => {
				await request.login('admin', 'password');
				await request.session.update({ ...request.session, theme: 'dark' });
			});
			const fresh = sessionIdOf(sessionCookie(login.response));
			assert.notStrictEqual(fresh, id);
			assert.deepStrictEqual((await databases.system.hdb_session.get(fresh)).cart, ['mine']);
			await databases.system.hdb_session.delete(fresh);
		});

		it("clears another user's row fields from the session when a login leaves that row", async () => {
			await databases.system.hdb_session.put({ id, user: 'someone_else', cart: ['theirs'] });
			const login = await authenticate(
				remoteRequest({
					cookie: cookieFor(id),
					authorization: `Basic ${Buffer.from('admin:password').toString('base64')}`,
				}),
				async (request) => {
					await request.login('admin', 'password');
					await request.session.update({ ...request.session, theme: 'dark' });
				}
			);
			const fresh = sessionIdOf(sessionCookie(login.response));
			assert.notStrictEqual(fresh, id);
			const row = await databases.system.hdb_session.get(fresh);
			assert.strictEqual(row.user, 'admin');
			assert.strictEqual(row.cart, undefined);
			await databases.system.hdb_session.delete(fresh);
		});

		it('starts a fresh session when a write signs a user into a row that held no one, even after clearing it', async () => {
			await databases.system.hdb_session.put({ id, user: 'admin', credentialsSince: 1 });
			await databases.system.hdb_user.patch('admin', { credentials_since: 2 });
			try {
				const basicAdmin = `Basic ${Buffer.from('admin:password').toString('base64')}`;
				const writes = await authenticate(
					remoteRequest({ cookie: cookieFor(id), authorization: basicAdmin }),
					async (request) => {
						await request.session.update({ user: null });
						await request.session.update({ user: 'admin' });
					}
				);
				const fresh = sessionIdOf(sessionCookie(writes.response));
				assert.notStrictEqual(fresh, id);
				assert.strictEqual(await databases.system.hdb_session.get(id), null);
				assert.strictEqual((await authenticate(remoteRequest({ cookie: cookieFor(id) }))).user, undefined);
				await databases.system.hdb_session.delete(fresh);
			} finally {
				await databases.system.hdb_user.patch('admin', { credentials_since: null });
			}
		});

		it("binds a login through a component's authenticateUser to the record its name holds", async () => {
			await databases.system.hdb_user.patch('admin', { credentials_since: 2 });
			const original = server.authenticateUser;
			server.authenticateUser = async (username) => ({ username, role: { permission: { super_user: true } } });
			try {
				const login = await authenticate(remoteRequest(), (request) => request.login('admin', 'password'));
				const cookie = sessionCookie(login.response);
				assert.strictEqual((await storedSession(cookie)).credentialsSince, 2);
				assert.strictEqual((await authenticate(remoteRequest({ cookie }))).user?.username, 'admin');
				await databases.system.hdb_session.delete(sessionIdOf(cookie));
			} finally {
				server.authenticateUser = original;
				await databases.system.hdb_user.patch('admin', { credentials_since: null });
			}
		});

		it("ends an earlier same-name row on a login through a component's authenticateUser", async () => {
			await databases.system.hdb_session.put({ id, user: 'admin', credentialsSince: 1 });
			await databases.system.hdb_user.patch('admin', { credentials_since: 2 });
			const original = server.authenticateUser;
			server.authenticateUser = async (username) => ({ username, role: { permission: { super_user: true } } });
			try {
				const login = await authenticate(
					remoteRequest({
						cookie: cookieFor(id),
						authorization: `Basic ${Buffer.from('admin:password').toString('base64')}`,
					}),
					(request) => request.login('admin', 'password')
				);
				const fresh = sessionIdOf(sessionCookie(login.response));
				assert.notStrictEqual(fresh, id);
				assert.strictEqual(await databases.system.hdb_session.get(id), null);
				await databases.system.hdb_session.delete(fresh);
			} finally {
				server.authenticateUser = original;
				await databases.system.hdb_user.patch('admin', { credentials_since: null });
			}
		});

		it('accepts a session stored without credentialsSince after its user record was created', async () => {
			await recreatedUser();
			await databases.system.hdb_session.put({ id, user: USERNAME });
			const { user } = await authenticate(remoteRequest({ cookie: cookieFor(id) }));
			assert.strictEqual(user?.username, USERNAME);
		});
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

	it('keeps the session and sends no cookie when a write that signs a user in cannot be stored', async () => {
		const { __setReadOnlyModeForTest } = require('#src/resources/readOnlyMode');
		const id = `anonymous-${Math.random().toString(36).slice(2)}`;
		await databases.system.hdb_session.put({ id, cart: ['widget'] });
		let failure;
		const { response } = await authenticate(
			remoteRequest({ cookie: `example_com-hdb-session=${id}` }),
			async (request) => {
				__setReadOnlyModeForTest(true);
				try {
					await request.session.update({ ...request.session, user: 'admin' });
				} catch (error) {
					failure = error;
				} finally {
					__setReadOnlyModeForTest(undefined);
				}
				// the request still holds its session: a later anonymous write lands on the same row
				await request.session.update({ ...request.session, cart: ['gadget'] });
			}
		);
		assert.ok(failure, 'the write failed');
		assert.strictEqual(response.headers.get('Set-Cookie'), undefined, 'no cookie names a row that was not stored');
		const kept = await databases.system.hdb_session.get(id);
		assert.deepStrictEqual(kept.cart, ['gadget'], 'the later write landed on the old row');
		assert.strictEqual(kept.user, undefined);
		await databases.system.hdb_session.delete(id);
	});

	it('gives back a minted session id when its write throws synchronously', async () => {
		const id = `refused-${Math.random().toString(36).slice(2)}`;
		const table = databases.system.hdb_session;
		await table.put({ id, user: 'admin', credentialsSince: 1 });
		await databases.system.hdb_user.patch('admin', { credentials_since: 2 });
		let failure;
		try {
			const { response } = await authenticate(
				remoteRequest({ cookie: `example_com-hdb-session=${id}` }),
				async (request) => {
					const put = table.put;
					table.put = () => {
						throw new Error('synchronous failure');
					};
					try {
						await request.session.update({ user: 'admin' });
					} catch (error) {
						failure = error;
					} finally {
						table.put = put;
					}
					await request.session.update({ cart: ['after'] });
				}
			);
			assert.strictEqual(failure?.message, 'synchronous failure');
			const fresh = sessionIdOf(sessionCookie(response));
			assert.notStrictEqual(fresh, id);
			assert.deepStrictEqual((await table.get(fresh)).cart, ['after'], 'the later write sent the cookie for its row');
			await table.delete(fresh);
		} finally {
			await databases.system.hdb_user.patch('admin', { credentials_since: null });
			await table.delete(id);
		}
	});

	it('starts a fresh session when a write signs a user into a planted provider-prefixed id', async () => {
		const planted = `idp_${Math.random().toString(36).slice(2)}`;
		const { response } = await authenticate(
			remoteRequest({ cookie: `example_com-hdb-session=${planted}` }),
			(request) => request.session.update({ user: 'admin' })
		);
		const fresh = sessionIdOf(sessionCookie(response));
		assert.notStrictEqual(fresh, planted);
		assert.ok(!fresh.startsWith('idp_'));
		assert.strictEqual(await databases.system.hdb_session.get(planted), null);
		await databases.system.hdb_session.delete(fresh);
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
