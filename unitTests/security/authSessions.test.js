'use strict';

const assert = require('node:assert');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const testUtils = require('../testUtils.js');
const { waitFor } = require('../waitFor');
const { raiseTimestampFloor } = require('@harperfast/rocksdb-js');
const { databases } = require('#src/resources/databases');
const { Headers, SessionHeaders } = require('#src/server/serverHelpers/Headers');
const { Request } = require('#src/server/serverHelpers/Request');
const auth = require('#src/security/auth');
const { authentication } = require('../authenticationAsSent.js');
const { server } = require('#src/server/Server');
const { runStartup } = require('#src/utility/lifecycle');
const { getMonotonicClockBuffer } = require('#src/utility/lmdb/commonUtility');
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

async function authenticate(request, handler = () => {}, headers = undefined) {
	let seen;
	const response = await authentication(request, async (authenticated) => {
		seen = authenticated.user;
		await handler(authenticated);
		return { status: 200, headers: new Headers(headers) };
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

async function failsToStore(signIn) {
	const { __setReadOnlyModeForTest } = require('#src/resources/readOnlyMode');
	__setReadOnlyModeForTest(true);
	try {
		await assert.rejects(async () => signIn());
	} finally {
		__setReadOnlyModeForTest(undefined);
	}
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

	const SESSION_HEADERS = ['Set-Cookie', 'X-Hdb-Session', 'Access-Control-Expose-Headers'];
	const SIGN_INS = {
		'login()': (request) => request.login('admin', 'password'),
		'an update that sets another user': (request) => request.session.update({ ...request.session, user: 'admin' }),
		'an update with nothing but another user': (request) => request.session.update({ user: 'admin' }),
	};
	for (const [how, signIn] of Object.entries(SIGN_INS)) {
		for (const [what, earlier] of Object.entries({
			'an anonymous session': { cart: ['widget'] },
			"another user's session": { user: 'other_user' },
			'a cookie with no stored session': undefined,
		})) {
			it(`starts a new session for ${how}, and ends ${what}`, async () => {
				const sessions = databases.system.hdb_session;
				await testUtils.seedUsers([{ username: 'other_user', active: true, role: { role: 'other', permission: {} } }]);
				const known = randomUUID();
				if (earlier) await sessions.put({ id: known, ...earlier });
				const cookie = `example.com-hdb-session=${known}`;
				let sessionId;
				const { response } = await authenticate(remoteRequest({ cookie }), async (request) => {
					assert.strictEqual(request.user?.username, earlier?.user);
					await signIn(request);
					sessionId = request.session.id;
					// a later update can spread it
					const stored = await sessions.get(sessionId);
					assert.deepStrictEqual({ ...request.session, update: undefined }, { ...stored, update: undefined });
				});
				const current = sessionCookie(response);
				assert.notStrictEqual(sessionIdOf(current), known);
				assert.strictEqual(sessionId, sessionIdOf(current));
				assert.strictEqual((await authenticate(remoteRequest({ cookie: current }))).user?.username, 'admin');
				assert.ok(!(await sessions.get(known)), 'the earlier session has ended');
				assert.strictEqual((await authenticate(remoteRequest({ cookie }))).user, undefined);
				await sessions.delete(sessionId);
			});
		}

		it(`leaves the browser its session when the one of ${how} cannot be stored`, async () => {
			const sessions = databases.system.hdb_session;
			const earlier = { id: randomUUID(), cart: ['widget'] };
			await sessions.put(earlier);
			const cookie = `example.com-hdb-session=${earlier.id}`;
			let sessionId;
			const { response } = await authenticate(remoteRequest({ cookie }), async (request) => {
				await failsToStore(() => signIn(request));
				await request.session.update({ ...request.session, step: 2 });
				sessionId = request.session.id;
			});
			assert.strictEqual(response.headers.get('Set-Cookie'), undefined);
			assert.strictEqual(sessionId, earlier.id);
			await waitFor(async () => (await sessions.get(earlier.id))?.step === 2);
			const { id, cart, user } = await sessions.get(earlier.id);
			assert.deepStrictEqual({ id, cart, user }, { ...earlier, user: undefined });

			const again = await authenticate(remoteRequest({ cookie }), async (request) => {
				await failsToStore(() => signIn(request));
				await signIn(request);
			});
			const current = sessionCookie(again.response);
			assert.strictEqual((await authenticate(remoteRequest({ cookie }))).user, undefined);
			assert.strictEqual((await authenticate(remoteRequest({ cookie: current }))).user?.username, 'admin');
			await sessions.delete(sessionIdOf(current));
		});

		it(`sends no header of a session when the one of ${how} cannot be stored`, async () => {
			const { response } = await authenticate(remoteRequest({ host: 'localhost:9926' }), (request) =>
				failsToStore(() => signIn(request))
			);
			for (const name of [...SESSION_HEADERS, 'Cache-Control']) assert.ok(!response.headers.has(name), name);
		});
	}

	it('sends the headers of a session whose update the application does not await', async () => {
		const { response } = await authenticate(remoteRequest({ host: 'localhost:9926' }), (request) => {
			void request.session.update({ cart: ['widget'] });
		});
		for (const name of SESSION_HEADERS) assert.ok(response.headers.has(name), name);
		const cookie = sessionCookie(response);
		assert.ok(await storedSession(cookie));
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});

	it('keeps the response to a sign-in out of shared caches, whatever the application says', async () => {
		const shared = 'public, max-age=60';
		async function cacheControlAfter(update) {
			const { response } = await authenticate(remoteRequest(), update, { 'Cache-Control': shared });
			await databases.system.hdb_session.delete(sessionIdOf(sessionCookie(response)));
			return response.headers.get('Cache-Control');
		}
		for (const signIn of Object.values(SIGN_INS))
			assert.deepStrictEqual(await cacheControlAfter(signIn), [shared, 'private']);
		assert.strictEqual(await cacheControlAfter((request) => request.session.update({ cart: ['widget'] })), shared);
	});

	const unstorable = new Proxy(
		{},
		{
			ownKeys() {
				throw new Error('cannot be encoded');
			},
		}
	);
	it('keeps the earlier session stored when only the new one cannot be', async () => {
		const sessions = databases.system.hdb_session;
		const earlier = { id: randomUUID(), cart: ['widget'] };
		await sessions.put(earlier);
		const request = remoteRequest({ cookie: `example.com-hdb-session=${earlier.id}` });
		const { response } = await authenticate(request, async ({ session }) => {
			await assert.rejects(session.update(Object.freeze({ user: 'admin' })), TypeError);
			Object.assign(session, { user: 'admin', unstorable });
			await assert.rejects(session.update(session), /cannot be encoded/);
			assert.strictEqual(session.id, earlier.id);
		});
		assert.strictEqual(response.headers.get('Set-Cookie'), undefined);
		assert.deepStrictEqual((await sessions.get(earlier.id))?.cart, ['widget']);
		await sessions.delete(earlier.id);
	});

	for (const [which, failing] of Object.entries({ 'the first': [0], 'the second': [1], 'both': [0, 1] })) {
		it(`leaves the session that is stored after two sign-ins at once when storing ${which} fails`, async () => {
			const cookie = `example.com-hdb-session=${randomUUID()}`;
			await databases.system.hdb_session.put({ id: sessionIdOf(cookie), user: 'admin' });
			let session;
			const { response } = await authenticate(remoteRequest({ cookie }), async (request) => {
				const signIns = ['other_user', 'third_user'].map((user, step) =>
					request.session.update({ user, step, ...(failing.includes(step) && { unstorable }) })
				);
				const results = await Promise.allSettled(signIns);
				assert.deepStrictEqual(
					results.map(({ status }) => status === 'rejected'),
					[failing.includes(0), failing.includes(1)]
				);
				session = { ...request.session, update: undefined };
			});
			const current = response.headers.has('Set-Cookie') ? sessionCookie(response) : cookie;
			assert.deepStrictEqual(session, { ...(await storedSession(current)), update: undefined });
			if (failing.length === 1) assert.ok(!(await storedSession(cookie)), 'the earlier session has ended');
			await databases.system.hdb_session.delete(sessionIdOf(current));
		});
	}

	it('applies an update to the session that is stored when the one called before it cannot be', async () => {
		for (const [earlier, first, update, startsSession] of [
			['admin', { user: 'other_user' }, { user: null }],
			['admin', { user: 'other_user' }, { step: 2 }],
			['admin', { user: 'other_user' }, { user: 'other_user', step: 2 }, true],
			[undefined, { step: 1 }, { step: 2 }, true],
		]) {
			const known = `example.com-hdb-session=${randomUUID()}`;
			if (earlier) await databases.system.hdb_session.put({ id: sessionIdOf(known), user: earlier });
			const request = remoteRequest(earlier && { cookie: known });
			const { response } = await authenticate(request, async ({ session }) => {
				const failing = session.update({ ...first, unstorable });
				await Promise.all([assert.rejects(failing), session.update({ ...update })]);
				await session.update({ ...session, ...update, step: 3 });
			});
			assert.strictEqual(response.headers.has('Set-Cookie'), Boolean(startsSession));
			const current = startsSession ? sessionCookie(response) : known;
			const { user, step } = await storedSession(current);
			assert.deepStrictEqual({ user, step }, { user: earlier && null, ...update, step: 3 });
			if (startsSession) assert.ok(!(await storedSession(known)), 'the earlier session has ended');
			await databases.system.hdb_session.delete(sessionIdOf(current));
		}
	});

	it('starts a new session for a sign-in after a sign-out in the same request', async () => {
		const first = sessionCookie((await authenticate(remoteRequest(), SIGN_INS['login()'])).response);
		const { response } = await authenticate(remoteRequest({ cookie: first }), async (request) => {
			// as for several people who share a user
			await request.session.update({ user: null });
			await request.session.update({ user: 'admin', member: 'Ann' });
		});
		const second = sessionCookie(response);
		assert.notStrictEqual(second, first);
		assert.ok(!(await storedSession(first)));
		assert.strictEqual((await storedSession(second)).member, 'Ann');
		await databases.system.hdb_session.delete(sessionIdOf(second));
	});

	it('starts a new session when the same user logs in again', async () => {
		const first = sessionCookie((await authenticate(remoteRequest(), SIGN_INS['login()'])).response);
		const again = await authenticate(remoteRequest({ cookie: first }), SIGN_INS['login()']);
		const second = sessionCookie(again.response);
		assert.notStrictEqual(second, first);
		assert.strictEqual((await authenticate(remoteRequest({ cookie: first }))).user, undefined);
		assert.strictEqual((await authenticate(remoteRequest({ cookie: second }))).user?.username, 'admin');
		await databases.system.hdb_session.delete(sessionIdOf(second));
	});

	// a browser keeps both, and sends the older one first, when `authentication.cookie.domains` has changed
	it('goes by the first of two session cookies that has signed someone in, or else by the first whose session is stored', async () => {
		const sessions = databases.system.hdb_session;
		const current = sessionCookie((await authenticate(remoteRequest(), SIGN_INS['login()'])).response);
		const ended = `example.com-hdb-session=${randomUUID()}`;
		const both = await authenticate(remoteRequest({ cookie: `${ended}; ${current}` }));
		assert.strictEqual(both.user?.username, 'admin');
		await sessions.put({ id: 'idp:x' });
		const principalRow = await authenticate(remoteRequest({ cookie: `example.com-hdb-session=idp:x; ${current}` }));
		assert.strictEqual(principalRow.user?.username, 'admin', 'a principal row is no session');
		await sessions.delete('idp:x');
		const anonymous = { id: randomUUID(), cart: ['widget'] };
		await sessions.put(anonymous);
		const stored = `example.com-hdb-session=${anonymous.id}`;
		for (const [cookies, id, user] of [
			[[stored, current], sessionIdOf(current), 'admin'],
			[[current, stored], sessionIdOf(current), 'admin'],
			[[stored, ended], anonymous.id],
			[[ended, stored], anonymous.id],
			[[ended, `${ended}2`], sessionIdOf(ended)],
		]) {
			const request = remoteRequest({ cookie: cookies.join('; ') });
			assert.strictEqual((await authenticate(request)).user?.username, user);
			await request.session.update({ ...request.session });
			assert.strictEqual(request.session.id, id);
		}
		await sessions.delete(anonymous.id);
		await sessions.delete(sessionIdOf(ended));
		// each of them is a read, so only the first eight count
		for (const [before, user] of [
			[7, 'admin'],
			[8, undefined],
		]) {
			const many = await authenticate(remoteRequest({ cookie: `${`${ended}; `.repeat(before)}${current}` }));
			assert.strictEqual(many.user?.username, user);
		}
		await sessions.delete(sessionIdOf(current));
	});

	it('keeps a sign-out from the first of two signed-in sessions through later updates', async () => {
		const signIn = async () => sessionCookie((await authenticate(remoteRequest(), SIGN_INS['login()'])).response);
		for (const signOut of [{ user: null }, { user: undefined }, { theme: 'dark' }]) {
			const cookies = [await signIn(), await signIn()];
			const both = () => remoteRequest({ cookie: cookies.join('; ') });
			const running = both();
			await authenticate(running);
			const updates = [
				() => authenticate(both(), ({ session }) => session.update({ ...signOut })),
				() => running.session.update({ ...running.session, step: 1 }), // a copy from before the sign-out
				() => authenticate(both(), ({ session }) => session.update({ step: 2 })),
			];
			for (const [i, update] of updates.entries()) {
				await update();
				assert.strictEqual((await authenticate(both())).user, undefined, `${Object.keys(signOut)}, update ${i}`);
			}
			assert.strictEqual((await authenticate(remoteRequest({ cookie: cookies[1] }))).user?.username, 'admin');
			for (const cookie of cookies) await databases.system.hdb_session.delete(sessionIdOf(cookie));
		}
	});

	it('issues no cookie for an update under one whose session has ended', async () => {
		const cookie = `example.com-hdb-session=${randomUUID()}`;
		// sent before a sign-in and answered after it, so a cookie here would replace the one of the sign-in
		const { response } = await authenticate(remoteRequest({ cookie }), (request) =>
			request.session.update({ cart: ['widget'] })
		);
		assert.strictEqual(response.headers.get('Set-Cookie'), undefined);
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});

	const COOKIE_CANNOT_GO_OUT = Object.entries({
		'over a WebSocket, whose upgrade sends no cookie back': (request) => (request.isWebSocket = true),
		'once the browser has left': (request) => (request.isAborted = true),
		'once the browser has cancelled an HTTP/2 request': (request) =>
			(request._nodeResponse = { stream: { aborted: true } }),
		'once the server has sent the head': (request) => request._sessionHeaders.take(),
		'once the application has sent the head itself': (request) => (request._nodeResponse = { headersSent: true }),
	});
	for (const [where, happens, copied] of [
		...COOKIE_CANNOT_GO_OUT,
		...COOKIE_CANNOT_GO_OUT.map(([where, happens]) => [`${where}, also with a copy of the request`, happens, true]),
	]) {
		it(`signs in only the connection ${where}`, async () => {
			const sessions = databases.system.hdb_session;
			const earlier = { id: randomUUID(), cart: ['widget'] };
			await sessions.put(earlier);
			const own = remoteRequest({ cookie: `example.com-hdb-session=${earlier.id}` });
			own._sessionHeaders = new SessionHeaders(own);
			await auth.authentication(copied ? { ...own } : own, async (request) => {
				happens(own);
				await assert.rejects(request.session.update({ user: 'admin' }), { statusCode: 400, message: /WebSocket/ });
				await request.login('admin', 'password');
				assert.strictEqual(request.user.username, 'admin');
				await request.session.update({ ...request.session, step: 2 });
				return { status: 200, headers: new Headers() };
			});
			assert.strictEqual(own._sessionHeaders.headers?.get('Set-Cookie'), undefined);
			await waitFor(async () => (await sessions.get(earlier.id))?.step === 2);
			const { cart, user } = await sessions.get(earlier.id);
			assert.deepStrictEqual({ cart, user }, { cart: ['widget'], user: undefined });
			await sessions.delete(earlier.id);
		});
	}

	it('signs in only the connection when the browser leaves while an earlier update is being stored', async () => {
		const sessions = databases.system.hdb_session;
		const { authenticateUser } = server;
		const earlier = { id: randomUUID(), cart: ['widget'] };
		await sessions.put(earlier);
		const cookie = `example.com-hdb-session=${earlier.id}`;
		const { user, response } = await authenticate(remoteRequest({ cookie }), async (request) => {
			let store;
			sessions.put = (...args) =>
				new Promise((resolve) => (store = resolve)).then(() =>
					Object.getPrototypeOf(sessions).put.apply(sessions, args)
				);
			server.authenticateUser = async (...args) => {
				const checked = await authenticateUser.apply(server, args);
				setImmediate(() => store((request.isAborted = true)));
				return checked;
			};
			try {
				await Promise.all([
					request.session.update({ ...request.session, step: 1 }),
					request.login('admin', 'password'),
				]);
			} finally {
				store?.(); // the response waits for it, also when the credential check fails
				delete sessions.put;
				server.authenticateUser = authenticateUser;
			}
			assert.strictEqual(request.user.username, 'admin');
		});
		assert.strictEqual(user, undefined);
		assert.strictEqual(response.headers.get('Set-Cookie'), undefined);
		assert.strictEqual((await sessions.get(earlier.id)).step, 1);
		await sessions.delete(earlier.id);
	});

	it("sends one session cookie, beside the application's own", async () => {
		const sessions = databases.system.hdb_session;
		let replaced;
		let current;
		const response = await authentication(remoteRequest(), async (request) => {
			await request.session.update({ cart: ['widget'] });
			replaced = request.session.id;
			await request.login('admin', 'password');
			current = request.session.id;
			return { status: 200, headers: { 'Set-Cookie': 'theme=dark' } };
		});
		assert.deepStrictEqual(
			response.headers.get('Set-Cookie').map((cookie) => cookie.split(';')[0]),
			['theme=dark', `example.com-hdb-session=${current}`]
		);
		assert.ok(!(await sessions.get(replaced)));
		await sessions.delete(current);
	});

	describe('before the server sends the head', () => {
		function sessionRequest() {
			const request = remoteRequest();
			request._sessionHeaders = new SessionHeaders(request);
			return request;
		}
		/** The session cookie that the head would have if the server sent it now. */
		function cookieOf({ _sessionHeaders }) {
			const { sent } = _sessionHeaders;
			const cookie = _sessionHeaders.take()?.get('Set-Cookie')?.split(';')[0];
			_sessionHeaders.sent = sent;
			return cookie;
		}
		const signIns = {
			...SIGN_INS,
			'a login() that nobody awaits': (request) => void request.login('admin', 'password'),
		};
		const own = ['theme=dark', 'lang=en'];

		// an application can answer every request with one object, or keep its answers in a cache
		for (const [what, create] of Object.entries({
			'a plain object': () => ({ status: 200, headers: { 'Set-Cookie': own } }),
			'an object with Headers': () => ({ status: 200, headers: new Headers({ 'Set-Cookie': own }) }),
			'a Response': () => new Response('ok', { headers: own.map((cookie) => ['Set-Cookie', cookie]) }),
			'a thrown error': () => Object.assign(new Error('not now'), { statusCode: 409, headers: { 'Set-Cookie': own } }),
		})) {
			for (const [how, signIn] of Object.entries(signIns)) {
				it(`keeps the cookie of ${how} off ${what} that answers every request`, async () => {
					const answer = create();
					const cookiesOfAnswer = () =>
						answer.headers.getSetCookie?.() ?? answer.headers.get?.('Set-Cookie') ?? answer.headers['Set-Cookie'];
					const answerTo = (request, handler) =>
						auth
							.authentication(request, async () => {
								await handler?.(request);
								if (answer instanceof Error) throw answer;
								return answer;
							})
							.catch((error) => error);
					for (let i = 0; i < 2; i++) {
						const request = sessionRequest();
						assert.strictEqual(await answerTo(request, signIn), answer);
						assert.strictEqual(cookieOf(request), `example.com-hdb-session=${request.session.id}`);
						const visitor = sessionRequest();
						assert.strictEqual(await answerTo(visitor), answer);
						assert.strictEqual(cookieOf(visitor), undefined);
						assert.deepStrictEqual(cookiesOfAnswer(), own);
						await databases.system.hdb_session.delete(request.session.id);
					}
				});
			}
		}

		it('waits for every update that nobody awaits, and has the cookie of the last one stored', async () => {
			for (const [updates, user] of [
				[[{ user: 'admin' }, { user: 'other_user' }], 'other_user'],
				[[{ user: 'admin' }, { user: 'other_user', unstorable }], 'admin'],
				[[{ user: 'admin', unstorable }]],
			]) {
				for (const failure of [undefined, new Error('not now')]) {
					const request = sessionRequest();
					const answer = auth.authentication(request, async ({ session }) => {
						for (const update of updates) session.update(update).catch(() => {});
						if (failure) throw failure;
						return { status: 200, headers: new Headers() };
					});
					await (failure ? assert.rejects(answer, failure) : answer);
					const cookie = cookieOf(request);
					assert.strictEqual(Boolean(cookie), Boolean(user));
					if (!user) continue;
					assert.strictEqual((await storedSession(cookie)).user, user);
					await databases.system.hdb_session.delete(sessionIdOf(cookie));
				}
			}
		});

		it('leaves the failure of an update or a login() that nobody awaits unhandled, so that it is logged', async () => {
			const mochas = process.listeners('unhandledRejection'); // which fail the test
			process.removeAllListeners('unhandledRejection');
			const reasons = [];
			process.on('unhandledRejection', (reason) => reasons.push(reason.message));
			try {
				await auth.authentication(sessionRequest(), async (request) => {
					request.session.update({ user: 'admin', unstorable });
					request.login('admin', 'not the password');
					return { status: 200, headers: new Headers() };
				});
				await waitFor(() => reasons.length === 2);
			} finally {
				process.removeAllListeners('unhandledRejection');
				for (const listener of mochas) process.on('unhandledRejection', listener);
			}
			assert.match(reasons.sort().join(), /^Login failed,cannot be encoded/);
		});

		it('waits for every login() that nobody awaits, also when they fail', async () => {
			const { authenticateUser } = server;
			server.authenticateUser = async (username, delay) => {
				await new Promise((resolve) => setTimeout(resolve, delay));
				throw new Error('Login failed');
			};
			try {
				for (const answer of [{ status: 200, headers: new Headers() }, undefined]) {
					const failed = [];
					const request = sessionRequest();
					await auth.authentication(request, async () => {
						const login = (delay) => request.login('admin', delay).catch(() => failed.push(delay));
						login(20).then(() => login(5));
						login(1);
						return answer;
					});
					assert.deepStrictEqual(failed, [1, 20, 5]);
					assert.strictEqual(cookieOf(request), undefined);
				}
			} finally {
				server.authenticateUser = authenticateUser;
			}
		});

		for (const [what, wrap, encrypted = true] of [
			['a Proxy of the request, as Harper does for a `urlPath`', (request) => new Proxy(request, {})],
			['an object that inherits from the request', (request) => Object.create(request)],
			['a copy of the request', (request) => ({ ...request })],
			['a copy with the protocol of the proxy in front', (request) => ({ ...request, protocol: 'https' }), false],
			[
				'a Proxy with the protocol of the proxy in front',
				(request) => new Proxy(request, { get: (target, key) => (key === 'protocol' ? 'https' : target[key]) }),
				false,
			],
			[
				'a wrapper that cannot read the protocol',
				(request) =>
					Object.create(request, {
						protocol: {
							get() {
								throw new TypeError('Cannot read private member #isSecure');
							},
						},
					}),
			],
		]) {
			it(`keeps the cookie of a sign-in when middleware passed on ${what}`, async () => {
				async function signIn(browserLeaves) {
					const socket = { remoteAddress: '203.0.113.7', server: {}, encrypted };
					const request = new Request(
						{ method: 'GET', url: '/', headers: { host: 'example.com' }, socket },
						new EventEmitter()
					);
					await auth.authentication(wrap(request), async (passedOn) => {
						if (browserLeaves) request._nodeResponse.emit('close');
						await passedOn.login('admin', 'password');
						assert.strictEqual(passedOn.user.username, 'admin');
						return { status: 200, headers: new Headers() };
					});
					if (!browserLeaves)
						assert.match(request._sessionHeaders.headers.get('Set-Cookie'), /; SameSite=None; Secure$/);
					return cookieOf(request);
				}
				const cookie = await signIn(false);
				assert.strictEqual((await storedSession(cookie)).user, 'admin');
				await databases.system.hdb_session.delete(sessionIdOf(cookie));
				assert.strictEqual(await signIn(true), undefined);
			});
		}

		it('signs in only the connection of a request that no server answers', async () => {
			const request = remoteRequest();
			await auth.authentication(request, async () => {
				await assert.rejects(request.session.update({ user: 'admin' }), { statusCode: 400 });
				await request.login('admin', 'password');
				return { status: 200, headers: new Headers() };
			});
			assert.strictEqual(request.user.username, 'admin');
			assert.strictEqual(request.session.id, undefined);
		});

		it('keeps the cookie of an update after authentication returned', async () => {
			const request = sessionRequest();
			await auth.authentication(request, async () => ({ status: 200, headers: new Headers() }));
			assert.strictEqual(cookieOf(request), undefined);
			await request.session.update({ cart: ['late'] });
			const cookie = cookieOf(request);
			assert.deepStrictEqual((await storedSession(cookie)).cart, ['late']);
			await failsToStore(() => request.login('admin', 'password'));
			assert.strictEqual(cookieOf(request), cookie, 'the session that is stored');
			const update = request.session.update({ user: 'admin' });
			const current = cookieOf(request);
			assert.notStrictEqual(
				current,
				cookie,
				'there before the write, as the response of code that does not wait for it can leave first'
			);
			await update;
			assert.strictEqual((await storedSession(current)).user, 'admin');
			await databases.system.hdb_session.delete(sessionIdOf(current));
		});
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
		assert.strictEqual(await userOf({ origin: `${origin}, ${origin}` }), undefined, 'a repeated header');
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
			await update({ user: 'other_user', step: 1, update: 'a value of that name' });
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

	for (const [name, endSession, storedUser] of [
		['a sign-out', (other) => other.session.update({ user: null }), null],
		['a new sign-in', (other) => other.login('admin', 'password'), undefined],
	])
		it(`keeps a session ended by ${name} without its user when a request that loaded it before updates it`, async () => {
			const login = await authenticate(remoteRequest(), (request) => request.login('admin', 'password'));
			const cookie = sessionCookie(login.response);
			await authenticate(remoteRequest({ cookie }), async (request) => {
				const copy = { ...request.session };
				await authenticate(remoteRequest({ cookie }), endSession);
				for (const [step, source] of [{}, copy, copy, request.session, copy].entries()) {
					await request.session.update({ ...source, step });
					const stored = await storedSession(cookie);
					assert.deepStrictEqual([stored.user, stored.step], [storedUser, step]);
					assert.ok(
						!('user' in request.session),
						'a spread that names a user, even undefined, ends a provider session'
					);
				}
			});
			await databases.system.hdb_session.delete(sessionIdOf(cookie));
		});

	/** Starts an update and returns once it has read its row. The function returned lets it write. */
	async function holdBeforeWrite(update) {
		const sessions = databases.system.hdb_session;
		const { get } = sessions;
		let hasRead = false;
		const read = Promise.withResolvers();
		const released = Promise.withResolvers();
		sessions.get = async (...args) => {
			const row = await get.apply(sessions, args);
			hasRead = true;
			read.resolve();
			await released.promise;
			return row;
		};
		let stored;
		try {
			stored = update();
		} finally {
			delete sessions.get;
		}
		await Promise.race([read.promise, stored]);
		assert.ok(hasRead);
		return () => (released.resolve(), stored);
	}

	const nextMoment = () => new Promise((resolve) => setTimeout(resolve, 5)); // two in one millisecond have no order
	const save = (step) => (session) => session.update({ ...session, step });
	const signOut = (session) => session.update({ user: null });
	const leaveOutUser = (session) => session.update({ theme: 'dark' });
	for (const [what, updates, writeOrder, expected] of [
		['a sign-out stored since the read of a save', [save(1), signOut], [1, 0], [null, undefined]],
		['an update without a user stored since the read of a save', [save(1), leaveOutUser], [1, 0], [null, undefined]],
		['an update without a user that read before a save', [leaveOutUser, save(1)], [0, 1], [null, undefined]],
		['the save that began last', [save(1), save(2)], [0, 1], ['admin', 2]],
		['the save that began last, though it is stored first', [save(1), save(2)], [1, 0], ['admin', 2]],
	])
		it(`keeps ${what}, when both are under way at once`, async () => {
			const login = await authenticate(remoteRequest(), (request) => request.login('admin', 'password'));
			const cookie = sessionCookie(login.response);
			// a field of the application can have the name of a method of the stored row
			await authenticate(remoteRequest({ cookie }), ({ session }) =>
				session.update({ ...session, getUpdatedTime: 'x' })
			);
			const requests = updates.map(() => remoteRequest({ cookie }));
			for (const request of requests) assert.strictEqual((await authenticate(request)).user.username, 'admin');
			const writes = [];
			for (const [i, update] of updates.entries()) {
				writes.push(await holdBeforeWrite(() => update(requests[i].session)));
				await nextMoment();
			}
			for (const i of writeOrder) {
				await writes[i]();
				await nextMoment();
			}
			const { user, step } = await storedSession(cookie);
			assert.deepStrictEqual([user ?? null, step], expected);
			await databases.system.hdb_session.delete(sessionIdOf(cookie));
		});

	it('keeps the end of a session by a new sign-in stored since the read of a save', async () => {
		const cookie = sessionCookie((await authenticate(remoteRequest(), SIGN_INS['login()'])).response);
		const request = remoteRequest({ cookie });
		await authenticate(request);
		const write = await holdBeforeWrite(() => save(1)(request.session));
		const { response } = await authenticate(remoteRequest({ cookie }), SIGN_INS['login()']);
		await write();
		assert.strictEqual((await storedSession(cookie))?.user, undefined);
		// storage knows of that end by what it keeps of a deleted row, without an audit log as well
		assert.strictEqual(databases.system.hdb_session.dbisDB.getSync('hdb_session/').trackDeletes, true);
		await databases.system.hdb_session.delete(sessionIdOf(sessionCookie(response)));
	});

	for (const kind of ['', "provider's "])
		it(`goes by a new sign-in, not by updates of the signed-out ${kind}session that it ended`, async () => {
			const sessions = databases.system.hdb_session;
			const signIn = async (cookie) =>
				sessionCookie((await authenticate(remoteRequest(cookie && { cookie }), SIGN_INS['login()'])).response);
			const first = kind ? `example.com-hdb-session=idp_${randomUUID()}` : await signIn();
			if (kind) await sessions.put({ id: sessionIdOf(first) });
			const [early, leaving, ...late] = [0, 1, 2, 3, 4].map(() => remoteRequest({ cookie: first }));
			for (const request of [early, leaving]) await authenticate(request);
			await authenticate(remoteRequest({ cookie: first }), ({ session }) => signOut(session));
			for (const request of late) await authenticate(request);
			const copy = { ...late[0].session };
			const writes = []; // of updates that have read the row
			for (const { session } of [early, late[0]]) writes.push(await holdBeforeWrite(() => save(1)(session)));
			const second = await signIn(first);
			for (const update of [
				...writes,
				() => signOut(leaving.session),
				() => late[1].session.update(copy),
				() => leaveOutUser(late[2].session),
			]) {
				await update();
				const { user } = await authenticate(remoteRequest({ cookie: `${first}; ${second}` }));
				assert.strictEqual(user?.username, 'admin');
			}
			for (const cookie of [first, second]) await sessions.delete(sessionIdOf(cookie));
		});

	it('keeps a sign-out that another node stored before a save began, but that arrives after its read', async () => {
		const cookie = sessionCookie((await authenticate(remoteRequest(), SIGN_INS['login()'])).response);
		const request = remoteRequest({ cookie });
		await authenticate(request);
		await nextMoment();
		const timestamp = Date.now();
		await nextMoment();
		const write = await holdBeforeWrite(() => save(1)(request.session));
		await databases.system.hdb_session.put({ id: sessionIdOf(cookie), user: null }, { timestamp });
		await write();
		assert.strictEqual((await storedSession(cookie)).user, null);
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});

	it('keeps a sign-out stored since the read of a save that then paused for an hour', async () => {
		const cookie = sessionCookie((await authenticate(remoteRequest(), SIGN_INS['login()'])).response);
		const request = remoteRequest({ cookie });
		await authenticate(request);
		const write = await holdBeforeWrite(() => save(1)(request.session));
		await authenticate(remoteRequest({ cookie }), (other) => signOut(other.session));
		const { now } = Date;
		Date.now = () => now() + 3_600_000;
		try {
			await write();
		} finally {
			Date.now = now;
		}
		assert.strictEqual((await storedSession(cookie)).user, null);
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});

	it('keeps the later of two saves that began in neighboring milliseconds', async () => {
		const { now } = Date;
		const at = now();
		const cookie = `example.com-hdb-session=${randomUUID()}`;
		await databases.system.hdb_session.put({ id: sessionIdOf(cookie), user: 'admin' }, { timestamp: at - 9.5 });
		const writes = [];
		for (const step of [0, 1]) {
			const request = remoteRequest({ cookie });
			await authenticate(request);
			Date.now = () => at + step;
			try {
				writes.push(await holdBeforeWrite(() => save(step)(request.session)));
			} finally {
				Date.now = now;
			}
		}
		for (const write of writes) await write();
		assert.strictEqual((await storedSession(cookie)).step, 1);
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});

	it('keeps a sign-out after many saves, while versions are ahead of a system clock that was set back', async () => {
		const ahead = Date.now() + 1000;
		raiseTimestampFloor(ahead); // the clock of RocksDB, and the one of LMDB
		new Float64Array(getMonotonicClockBuffer())[0] = ahead;
		const cookie = sessionCookie((await authenticate(remoteRequest(), SIGN_INS['login()'])).response);
		await authenticate(remoteRequest({ cookie }), async ({ session }) => {
			for (let step = 1; step <= 20; step++) await save(step)(session);
		});
		assert.strictEqual((await storedSession(cookie)).step, 20);
		await authenticate(remoteRequest({ cookie }), (other) => signOut(other.session));
		assert.ok(Date.now() < ahead, 'the system clock was still behind');
		assert.strictEqual((await storedSession(cookie)).user, null);
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
		await waitFor(() => Date.now() > ahead);
	});

	it('keeps a session signed out by its own request until that request sets a user', async () => {
		const sessions = databases.system.hdb_session;
		for (const signOut of [
			(session) => session.update({ user: null }),
			(session) => session.update({ theme: 'dark' }),
			(session) => delete session.user && session.update(session),
			(session) => void session.update({ user: null }),
			(session) => void session.update({ theme: 'dark' }),
			...[{ user: 'admin' }, { user: 'other_user' }].map((earlier) => async (session) => {
				const stored = session.update(earlier);
				void session.update({ user: null });
				await stored;
			}),
		]) {
			const login = await authenticate(remoteRequest(), (request) => request.login('admin', 'password'));
			await authenticate(remoteRequest({ cookie: sessionCookie(login.response) }), async (request) => {
				await signOut(request.session);
				await request.session.update({ ...request.session, cart: ['widget'] });
				const stored = await sessions.get(request.session.id);
				assert.deepStrictEqual([stored.user ?? null, stored.cart], [null, ['widget']]);
				await request.session.update({ user: 'admin' });
				assert.strictEqual((await sessions.get(request.session.id)).user, 'admin');
				await sessions.delete(request.session.id);
			});
		}
	});

	it('signs in a user again after an update without one, also when nobody awaited the first sign-in', async () => {
		const { response } = await authenticate(remoteRequest(), async ({ session }) => {
			void session.update({ user: 'admin' });
			await session.update({ ...session, step: 1 });
			await session.update({ user: 'admin' });
		});
		const cookie = sessionCookie(response);
		assert.strictEqual((await storedSession(cookie)).user, 'admin');
		await databases.system.hdb_session.delete(sessionIdOf(cookie));
	});

	it('signs in a user whom another request has signed out since', async () => {
		for (const signIn of [
			(request) => request.login('admin', 'password'),
			async ({ session }) => {
				await session.update({ user: null });
				await session.update({ theme: 'dark' });
				await session.update({ user: 'admin' });
			},
		]) {
			const login = await authenticate(remoteRequest(), (request) => request.login('admin', 'password'));
			const cookie = sessionCookie(login.response);
			await authenticate(remoteRequest({ cookie }), async (request) => {
				await authenticate(remoteRequest({ cookie }), (other) => other.session.update({ user: null }));
				await request.session.update({ ...request.session, cart: ['widget'] });
				await signIn(request);
				assert.strictEqual((await databases.system.hdb_session.get(request.session.id)).user, 'admin');
				await databases.system.hdb_session.delete(request.session.id);
			});
		}
	});

	it('stores the updates of a request in the order of its calls, each as it was called', async () => {
		const sessions = databases.system.hdb_session;
		const { get } = sessions;
		for (const last of [{ user: null }, { user: 'admin', step: 2 }]) {
			const login = await authenticate(remoteRequest(), (request) => request.login('admin', 'password'));
			const cookie = sessionCookie(login.response);
			await authenticate(remoteRequest({ cookie }), async (request) => {
				let readTime = 20;
				sessions.get = async (...args) => {
					const time = readTime;
					readTime = 0;
					await new Promise((resolve) => setTimeout(resolve, time));
					return get.apply(sessions, args);
				};
				try {
					const values = { ...last };
					const updates = [request.session.update({ ...request.session, step: 1 }), request.session.update(values)];
					Object.assign(values, { user: 'admin', step: 3 });
					await Promise.all(updates);
				} finally {
					delete sessions.get;
				}
			});
			const { user, step } = await storedSession(cookie);
			assert.deepStrictEqual({ user, ...(step && { step }) }, last);
			await sessions.delete(sessionIdOf(cookie));
		}
	});

	it('notices a sign-out by another request after its own sign-in and an update that failed', async () => {
		const { __setReadOnlyModeForTest } = require('#src/resources/readOnlyMode');
		await authenticate(remoteRequest(), async (request) => {
			await request.login('admin', 'password');
			const cookie = `example.com-hdb-session=${request.session.id}`;
			__setReadOnlyModeForTest(true);
			try {
				await assert.rejects(request.session.update({ ...request.session, theme: 'dark' }));
			} finally {
				__setReadOnlyModeForTest(undefined);
			}
			await authenticate(remoteRequest({ cookie }), (other) => other.session.update({ user: null }));
			await request.session.update({ ...request.session, cart: ['widget'] });
			const stored = await storedSession(cookie);
			assert.deepStrictEqual([stored.user, stored.cart], [null, ['widget']]);
			await databases.system.hdb_session.delete(sessionIdOf(cookie));
		});
	});

	it('keeps a user whose own update is still being stored', async () => {
		const { response } = await authenticate(remoteRequest(), (request) =>
			Promise.all([
				request.session.update({ user: 'admin' }),
				request.session.update({ user: 'admin', cart: ['widget'] }),
			])
		);
		const cookie = sessionCookie(response);
		const stored = await storedSession(cookie);
		assert.deepStrictEqual([stored.user, stored.cart], ['admin', ['widget']]);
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
});
