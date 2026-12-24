'use strict';

const assert = require('node:assert');
const { generateKeyPairSync } = require('node:crypto');
const jwt = require('jsonwebtoken');
const testUtils = require('../../../testUtils.js');
const { waitFor } = require('../../../waitFor');
const { databases, table } = require('#src/resources/databases');
const { Headers } = require('#src/server/serverHelpers/Headers');
const { runStartup } = require('#src/utility/lifecycle');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { clearJwksCache, getSigningKey, prefetchSigningKeys } = require('#src/security/authn/oidc/jwks');
const { normalizeProvider, roleMapRecord } = require('#src/security/authn/jwtProviders/providerConfig');
const {
	applyProviderRows,
	getIdentityProvider,
	hasIdentityProviders,
	resetProviderRegistry,
	rowDefinition,
	startProviderRegistry,
} = require('#src/security/authn/jwtProviders/providerRegistry');
const {
	authenticateProviderToken,
	isProviderPrincipal,
	mappedRole,
	storedProviderPrincipal,
} = require('#src/security/authn/jwtProviders/providerTokens');
const {
	addIdentityProvider,
	dropIdentityProvider,
	listIdentityProviders,
} = require('#src/security/authn/jwtProviders/providerOperations');
const { isRecordlessPrincipal } = require('#src/security/user');
const { isCredentialRejection } = require('#src/security/credentialRejection');
const { getDeferredCredentialRejection } = require('#src/security/deferredAuthentication');
const { _sweepNow } = require('#src/server/liveSubscriptionAuth');

const ISSUER = 'https://auth.example.com';
const JWKS_URI = 'https://auth.example.com/.well-known/jwks.json';
const AUDIENCE = 'harper-app';
const APP_ROLE = 'idp_app_user';
const SUPPORT_ROLE = 'idp_support';

function rsaKey(kid) {
	const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
	return { privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' } };
}

function providerDefinition(overrides = {}) {
	return {
		issuer: ISSUER,
		audience: AUDIENCE,
		algorithms: ['RS256'],
		jwksUri: JWKS_URI,
		principal: { claims: { tenant: 'org_id', email: 'email' } },
		roles: { claim: 'groups', map: { support: SUPPORT_ROLE, member: APP_ROLE }, default: APP_ROLE },
		...overrides,
	};
}

describe('identity providers (#5166)', function () {
	describe('normalizeProvider', () => {
		it('accepts a minimal definition and fills the defaults', () => {
			const provider = normalizeProvider('acme', {
				issuer: ISSUER + '/',
				audience: AUDIENCE,
				algorithms: ['ES256', 'ES256'],
				roles: { default: APP_ROLE },
			});
			assert.strictEqual(provider.issuer, ISSUER);
			assert.deepStrictEqual(provider.audience, [AUDIENCE]);
			assert.deepStrictEqual(provider.algorithms, ['ES256']);
			assert.strictEqual(provider.idClaim, 'sub');
			assert.deepStrictEqual(provider.claims, {});
			assert.strictEqual(provider.clockTolerance, 60);
			assert.strictEqual(provider.enabled, true);
		});

		for (const [label, name, definition, pattern] of [
			['a symmetric algorithm', 'acme', { algorithms: ['HS256'] }, /HS256' is not supported/],
			['the none algorithm', 'acme', { algorithms: ['none'] }, /'none' is not supported/],
			['no algorithms', 'acme', { algorithms: [] }, /'algorithms' is required/],
			['no audience', 'acme', { audience: [] }, /'audience' is required/],
			['an http jwksUri', 'acme', { jwksUri: 'http://auth.example.com/jwks' }, /https/],
			['an http issuer', 'acme', { issuer: 'http://auth.example.com' }, /https/],
			['no role at all', 'acme', { roles: {} }, /roles.default' or 'roles.map/],
			['a role map with no claim', 'acme', { roles: { map: { a: APP_ROLE } } }, /needs 'roles.claim'/],
			['a string enabled', 'acme', { enabled: 'false' }, /'enabled' must be a boolean/],
			['a claim name that is not an identifier', 'acme', { principal: { claims: { 'a.b': 'x' } } }, /identifier/],
			['a name with a colon', 'acme:evil', {}, /must be 1-64 letters/],
			['a fractional clock tolerance', 'acme', { clockTolerance: 1.5 }, /clockTolerance/],
			[
				'an integer-like role map key, whose place an object loses',
				'acme',
				{ roles: { claim: 'groups', map: { support: SUPPORT_ROLE, 42: APP_ROLE } } },
				/key '42' would lose its place/,
			],
			['a role map pair that is not a pair', 'acme', { roles: { claim: 'groups', map: [['42']] } }, /pair/],
			[
				'a role map value listed twice',
				'acme',
				{
					roles: {
						claim: 'groups',
						map: [
							['admins', APP_ROLE],
							['admins', SUPPORT_ROLE],
						],
					},
				},
				/more than once/,
			],
		]) {
			it(`refuses ${label}`, () => {
				assert.throws(
					() => normalizeProvider(name, providerDefinition(definition)),
					(error) => {
						assert.strictEqual(error.statusCode, 400);
						assert.match(error.message, pattern);
						return true;
					}
				);
			});
		}
	});

	describe('mappedRole', () => {
		const provider = normalizeProvider('acme', providerDefinition());

		it('takes the first map entry, in definition order, whose value the token carries', () => {
			assert.strictEqual(mappedRole(provider, { groups: ['member', 'support'] }), SUPPORT_ROLE);
			assert.strictEqual(mappedRole(provider, { groups: 'member' }), APP_ROLE);
		});

		it('keeps the listed order of a role map given as pairs', () => {
			const numeric = normalizeProvider(
				'acme',
				providerDefinition({
					roles: {
						claim: 'groups',
						map: [
							['support', SUPPORT_ROLE],
							['42', APP_ROLE],
						],
					},
				})
			);
			assert.strictEqual(mappedRole(numeric, { groups: ['42', 'support'] }), SUPPORT_ROLE);
			assert.strictEqual(mappedRole(numeric, { groups: ['42'] }), APP_ROLE);
			// stored as pairs, so the row reloads with the same order
			const stored = roleMapRecord(numeric.roleMap);
			const reloaded = normalizeProvider('acme', providerDefinition({ roles: { claim: 'groups', map: stored } }));
			assert.deepStrictEqual(reloaded.roleMap, numeric.roleMap);
			assert.deepStrictEqual(roleMapRecord(provider.roleMap), { support: SUPPORT_ROLE, member: APP_ROLE });
		});

		it('falls back to the default, and ignores values that are not strings', () => {
			assert.strictEqual(mappedRole(provider, { groups: [{ support: true }] }), APP_ROLE);
			assert.strictEqual(mappedRole(provider, {}), APP_ROLE);
			const noDefault = normalizeProvider(
				'acme',
				providerDefinition({ roles: { claim: 'groups', map: { x: APP_ROLE } } })
			);
			assert.strictEqual(mappedRole(noDefault, { groups: ['y'] }), undefined);
		});
	});

	describe('token verification', () => {
		let signing;
		let otherKey;
		let realFetch;
		let fetched;

		before(async () => {
			testUtils.preTestPrep();
			testUtils.setupTestDBPath();
			await testUtils.ensureSystemTables();
			await runStartup();
			setMainIsWorker(true);
			// these tests set the providers themselves; the table watch would replace them with the table's rows
			resetProviderRegistry();
			const permission = { super_user: false };
			await databases.system.hdb_role.put({ id: APP_ROLE, role: APP_ROLE, permission });
			await databases.system.hdb_role.put({ id: SUPPORT_ROLE, role: SUPPORT_ROLE, permission });
			await databases.system.hdb_role.put({ id: 'idp_root', role: 'idp_root', permission: { super_user: true } });
			signing = rsaKey('key-1');
			otherKey = rsaKey('key-2');
		});

		after(async () => {
			for (const id of [APP_ROLE, SUPPORT_ROLE, 'idp_root']) await databases.system.hdb_role.delete(id);
		});

		beforeEach(() => {
			clearJwksCache();
			fetched = [];
			realFetch = globalThis.fetch;
			globalThis.fetch = async (url) => {
				fetched.push(String(url));
				return new Response(JSON.stringify({ keys: [signing.jwk] }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				});
			};
			applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
		});

		afterEach(() => {
			globalThis.fetch = realFetch;
			applyProviderRows([], { prefetch: false });
			clearJwksCache();
		});

		function sign(payload = {}, options = {}) {
			const key = options.key ?? signing;
			const claims = {
				sub: 'user-1',
				groups: ['member'],
				org_id: 'org-9',
				email: 'a@example.com',
				secret: 'nope',
				...payload,
			};
			for (const name of Object.keys(claims)) if (claims[name] === undefined) delete claims[name];
			return jwt.sign(claims, key.privateKey, {
				algorithm: options.algorithm ?? 'RS256',
				keyid: options.kid ?? key.jwk.kid,
				issuer: options.issuer ?? ISSUER,
				audience: options.audience ?? AUDIENCE,
				...(options.noExpiry ? {} : { expiresIn: options.expiresIn ?? 600 }),
			});
		}

		async function verify(token) {
			return authenticateProviderToken(token, jwt.decode(token));
		}

		async function rejection(token) {
			const error = await verify(token).then(
				() => assert.fail('expected the token to be refused'),
				(e) => e
			);
			assert.strictEqual(error.statusCode, 401);
			assert.ok(isCredentialRejection(error), 'a refused token is a credential rejection');
			return error;
		}

		it('builds a recordless principal with only the allowlisted claims', async () => {
			const token = sign();
			const user = await verify(token);
			assert.ok(isProviderPrincipal(user));
			assert.ok(isRecordlessPrincipal(user));
			assert.strictEqual(user.username, 'acme:user-1');
			assert.strictEqual(user.id, 'user-1');
			assert.strictEqual(user.provider, 'acme');
			assert.deepStrictEqual({ ...user.claims }, { tenant: 'org-9', email: 'a@example.com' });
			assert.ok(Object.isFrozen(user.claims));
			assert.strictEqual(user.role.id ?? user.role.role, APP_ROLE);
			assert.strictEqual(user.role.permission.super_user, false);
			assert.strictEqual(user.authExpiresAt, jwt.decode(token).exp + 60, 'usable until the clock tolerance passes');
			assert.doesNotThrow(() => structuredClone(user), 'a principal must survive operation forwarding');
		});

		it('maps a role from the role claim', async () => {
			const user = await verify(sign({ groups: ['support'] }));
			assert.strictEqual(user.role.id ?? user.role.role, SUPPORT_ROLE);
		});

		it('leaves a token from another issuer to other Bearer handling', async () => {
			assert.strictEqual(await verify(sign({}, { issuer: 'https://elsewhere.example.com' })), undefined);
			assert.deepStrictEqual(fetched, []);
		});

		it('accepts the issuer spelled with a trailing slash', async () => {
			assert.ok(isProviderPrincipal(await verify(sign({}, { issuer: ISSUER + '/' }))));
		});

		it('refuses a token for another audience', async () => {
			await rejection(sign({}, { audience: 'some-other-app' }));
		});

		it('refuses an algorithm the provider does not pin, before fetching any key', async () => {
			const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
			await rejection(sign({}, { key: { privateKey, jwk: { kid: 'ec-1' } }, algorithm: 'ES256' }));
			assert.deepStrictEqual(fetched, []);
		});

		it('refuses a signature from a key the provider does not publish', async () => {
			await rejection(sign({}, { key: otherKey, kid: 'key-1' }));
		});

		it('refuses an unknown key id', async () => {
			await rejection(sign({}, { key: otherKey }));
		});

		it('refuses an expired token', async () => {
			const error = await rejection(sign({ exp: Math.floor(Date.now() / 1000) - 3600 }, { noExpiry: true }));
			assert.match(error.message, /expired/);
		});

		it('refuses a token with no exp', async () => {
			await rejection(sign({}, { noExpiry: true }));
		});

		it('refuses a token whose id claim is missing', async () => {
			await rejection(sign({ sub: undefined }));
		});

		it('refuses a role that does not exist, and one that grants super_user', async () => {
			applyProviderRows([{ id: 'acme', ...providerDefinition({ roles: { default: 'idp_missing' } }) }], {
				prefetch: false,
			});
			await rejection(sign());
			applyProviderRows([{ id: 'acme', ...providerDefinition({ roles: { default: 'idp_root' } }) }], {
				prefetch: false,
			});
			await rejection(sign());
		});

		it('ignores a disabled provider', async () => {
			applyProviderRows([{ id: 'acme', ...providerDefinition({ enabled: false }) }], { prefetch: false });
			assert.strictEqual(hasIdentityProviders(), false);
			assert.strictEqual(await verify(sign()), undefined);
		});

		it('picks the provider of an issuer by audience', async () => {
			applyProviderRows(
				[
					{ id: 'acme', ...providerDefinition() },
					{ id: 'acme_admin', ...providerDefinition({ audience: 'harper-admin', roles: { default: SUPPORT_ROLE } }) },
				],
				{ prefetch: false }
			);
			const user = await verify(sign({}, { audience: 'harper-admin' }));
			assert.strictEqual(user.provider, 'acme_admin');
			assert.strictEqual(user.username, 'acme_admin:user-1');
		});

		it('refuses a token that two enabled providers both accept', async () => {
			applyProviderRows(
				[
					{ id: 'acme', ...providerDefinition() },
					{ id: 'acme_too', ...providerDefinition({ roles: { default: SUPPORT_ROLE } }) },
				],
				{ prefetch: false }
			);
			await rejection(sign());
		});

		it('keeps a token admitted inside the clock tolerance usable to the end of that tolerance', async () => {
			const exp = Math.floor(Date.now() / 1000) - 10;
			const user = await verify(sign({ exp }, { noExpiry: true }));
			assert.strictEqual(user.authExpiresAt, exp + 60);
		});

		it("keeps an issuer's discovered keys apart from a provider's explicit key set", async () => {
			const discovered = rsaKey('key-discovered');
			const discoveredJwks = `${ISSUER}/discovered/jwks.json`;
			globalThis.fetch = async (url) => {
				fetched.push(String(url));
				const body = String(url).endsWith('/.well-known/openid-configuration')
					? { issuer: ISSUER, jwks_uri: discoveredJwks }
					: { keys: [String(url) === discoveredJwks ? discovered.jwk : signing.jwk] };
				return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
			};
			assert.ok(await verify(sign()));
			assert.ok(await getSigningKey(ISSUER, 'key-discovered'), 'discovery is not redirected by the provider');
			await assert.rejects(getSigningKey(ISSUER, 'key-1'), (error) => error.statusCode === 401);
			fetched.length = 0;
			await prefetchSigningKeys({ issuer: ISSUER, jwksUri: JWKS_URI });
			assert.deepStrictEqual(fetched, [], 'a fresh key set is not prefetched again');
		});

		it('replays an orphaned will as the provider principal, never by name, and drops it once the provider changes', async () => {
			const {
				replayLastWill,
				replayOrphanedWills,
				recoverOrphanedWills,
				getSession,
			} = require('#src/server/DurableSubscriptionsSession');
			const { server } = require('#src/server/Server');
			const Resources = require('#src/resources/Resources');
			const { table } = require('#src/resources/databases');
			if (!Resources.resources) Resources.resetResources();
			const Topic = table({
				table: 'IdpWillTopic',
				database: 'idp_will_test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
			});
			Resources.resources.set('IdpWillTopic', Topic, { mqtt: true });
			const publisherRole = 'idp_will_publisher';
			await databases.system.hdb_role.put({
				id: publisherRole,
				role: publisherRole,
				permission: {
					super_user: false,
					idp_will_test: {
						tables: {
							IdpWillTopic: { read: true, insert: true, update: true, delete: false, attribute_permissions: [] },
						},
					},
				},
			});
			applyProviderRows([{ id: 'acme', ...providerDefinition({ roles: { default: publisherRole } }) }], {
				prefetch: false,
			});
			const getUser = server.getUser;
			server.getUser = () => {
				throw new Error('a provider principal must not be resolved by name');
			};
			try {
				const willRow = async (clientId, value) => {
					const user = await verify(sign());
					const will = { topic: `IdpWillTopic/${clientId}`, data: { value }, qos: 0, retain: true };
					await getSession({ clientId, user, clean: true, will });
					for await (const row of databases.system.hdb_session_will.search({})) if (row.id[0] === clientId) return row;
				};
				const live = await willRow('idp-will-live', 3);
				assert.deepStrictEqual(live.user, storedProviderPrincipal(await verify(sign())));
				await replayLastWill(live);
				assert.strictEqual((await Topic.get('idp-will-live'))?.value, 3);

				// a thread that has not read the providers yet waits for them rather than dropping the will
				const pending = await willRow('idp-will-pending', 5);
				resetProviderRegistry();
				const replaying = replayLastWill(pending);
				await new Promise((resolve) => setTimeout(resolve, 50));
				assert.strictEqual((await Topic.get('idp-will-pending'))?.value, undefined);
				applyProviderRows([{ id: 'acme', ...providerDefinition({ roles: { default: publisherRole } }) }], {
					prefetch: false,
				});
				assert.strictEqual(await replaying, true);
				assert.strictEqual((await Topic.get('idp-will-pending'))?.value, 5);

				// one whose providers never load is kept, and recovery is not reported complete
				const kept = await willRow('idp-will-kept', 6);
				await databases.system.hdb_session_will.put({ ...kept, processIncarnation: 'previous-process' });
				resetProviderRegistry();
				assert.strictEqual(await replayOrphanedWills(() => false, 20), false);
				assert.ok(await databases.system.hdb_session_will.get(kept.id), 'the will is kept for a later recovery');
				assert.strictEqual((await Topic.get('idp-will-kept'))?.value, undefined);
				applyProviderRows([{ id: 'acme', ...providerDefinition({ roles: { default: publisherRole } }) }], {
					prefetch: false,
				});
				assert.strictEqual(await replayOrphanedWills(() => false, 20), true);
				assert.strictEqual((await Topic.get('idp-will-kept'))?.value, 6);

				// startup recovery replays a kept will once the providers load, within the same process
				const retried = await willRow('idp-will-retried', 7);
				await databases.system.hdb_session_will.put({ ...retried, processIncarnation: 'previous-process' });
				resetProviderRegistry();
				const recovering = recoverOrphanedWills(() => false, 20, 10_000);
				await new Promise((resolve) => setTimeout(resolve, 100));
				assert.strictEqual((await Topic.get('idp-will-retried'))?.value, undefined);
				applyProviderRows([{ id: 'acme', ...providerDefinition({ roles: { default: publisherRole } }) }], {
					prefetch: false,
				});
				assert.strictEqual(await recovering, true);
				assert.strictEqual((await Topic.get('idp-will-retried'))?.value, 7);

				const stale = await willRow('idp-will-stale', 4);
				applyProviderRows(
					[{ id: 'acme', ...providerDefinition({ roles: { default: publisherRole }, clockTolerance: 30 }) }],
					{ prefetch: false }
				);
				await replayLastWill(stale);
				assert.strictEqual((await Topic.get('idp-will-stale'))?.value, undefined);
			} finally {
				server.getUser = getUser;
				await databases.system.hdb_role.delete(publisherRole);
			}
		});

		it('verifies from the cached key set without another fetch', async () => {
			await verify(sign());
			await verify(sign({ sub: 'user-2' }));
			assert.deepStrictEqual(fetched, [JWKS_URI], 'the explicit jwksUri skips discovery and is fetched once');
		});

		it('fetches its keys again once it is disabled and enabled, not the ones cached before', async () => {
			assert.ok(isProviderPrincipal(await verify(sign())));
			const rotatedOut = signing;
			try {
				applyProviderRows([{ id: 'acme', ...providerDefinition({ enabled: false }) }], { prefetch: false });
				// the provider rotates its key while disabled, then is enabled again unchanged
				signing = otherKey;
				applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
				await rejection(sign({}, { key: rotatedOut }));
				assert.ok(isProviderPrincipal(await verify(sign())));
			} finally {
				signing = rotatedOut;
			}
		});

		it('fetches its keys again when it is enabled, not the ones a provider of the same key set cached meanwhile', async () => {
			const sibling = { id: 'acme_ops', ...providerDefinition({ audience: 'ops-api' }) };
			const rotatedOut = signing;
			try {
				applyProviderRows([{ id: 'acme', ...providerDefinition({ enabled: false }) }, sibling], { prefetch: false });
				// the sibling refills the shared key set while the provider is disabled
				assert.ok(isProviderPrincipal(await verify(sign({}, { audience: 'ops-api' }))));
				// the issuer rotates that key out, then the provider is enabled again
				signing = otherKey;
				applyProviderRows([{ id: 'acme', ...providerDefinition() }, sibling], { prefetch: false });
				await rejection(sign({}, { key: rotatedOut }));
				assert.ok(isProviderPrincipal(await verify(sign())));
			} finally {
				signing = rotatedOut;
			}
		});

		describe('through the authentication middleware', () => {
			const { authentication } = require('#src/security/auth');

			function request(headers) {
				return {
					method: 'GET',
					url: '/',
					pathname: '/',
					ip: '203.0.113.7',
					headers: { asObject: { host: 'example.com', ...headers }, get: (name) => headers[name.toLowerCase()] },
					peerCertificate: { subject: null },
				};
			}

			async function authenticate(req) {
				let seen;
				const response = await authentication(req, async (authenticated) => {
					seen = authenticated.user;
					return { status: 200, headers: new Headers() };
				});
				return { user: seen, response };
			}

			it('authenticates a Bearer provider token as its principal', async () => {
				const { user } = await authenticate(request({ authorization: `Bearer ${sign()}` }));
				assert.ok(isProviderPrincipal(user));
				assert.strictEqual(user.username, 'acme:user-1');
			});

			it('defers a 401 for a provider token that fails verification', async () => {
				const req = request({ authorization: `Bearer ${sign({}, { audience: 'some-other-app' })}` });
				const { user } = await authenticate(req);
				assert.strictEqual(user, undefined);
				assert.strictEqual(getDeferredCredentialRejection(req)?.status, 401);
			});

			function sessionCookie(response) {
				return response.headers.get('Set-Cookie')?.split(';')[0];
			}

			// a provider session's principal is a row of its own, keyed by the session id
			const principalRow = async (sessionId) =>
				(await databases.system.hdb_session.get('idp:' + sessionId)) ?? undefined;
			async function dropSession(sessionId) {
				await databases.system.hdb_session.delete('idp:' + sessionId);
				await databases.system.hdb_session.delete(sessionId);
			}

			it('exchanges a provider token for a session that holds its principal', async () => {
				const token = sign({}, { expiresIn: 300 });
				const { response } = await authenticate(
					request({ 'authorization': `Bearer ${token}`, 'x-hdb-session': 'create' })
				);
				const cookie = sessionCookie(response);
				assert.ok(cookie, 'the exchange sets a session cookie');
				const sessionId = cookie.slice(cookie.indexOf('=') + 1);
				assert.ok(sessionId.startsWith('idp_'), sessionId);
				assert.strictEqual((await principalRow(sessionId)).identityPrincipal.provider, 'acme');
				const stored = await databases.system.hdb_session.get(sessionId);
				assert.strictEqual(stored.identityPrincipal, undefined, 'the session row the application updates holds none');
				assert.strictEqual(stored.user, undefined, 'never resolved by name');
				const { user } = await authenticate(request({ cookie }));
				assert.ok(isProviderPrincipal(user));
				assert.strictEqual(user.username, 'acme:user-1');
				assert.deepStrictEqual({ ...user.claims }, { tenant: 'org-9', email: 'a@example.com' });
				// rebuilt on every request, around one frozen copy of the stored claims, so @rowAccess reuses its binding
				const again = (await authenticate(request({ cookie }))).user;
				assert.ok(again !== user && Object.isFrozen(user.claims));
				assert.strictEqual(again.claims, user.claims);
				// a cookie cannot name the principal row itself
				const named = await authentication(
					request({ cookie: `example_com-hdb-session=idp:${sessionId}` }),
					async (req) => {
						assert.strictEqual(req.user, undefined);
						assert.deepStrictEqual(
							Object.keys(req.session).filter((key) => typeof req.session[key] !== 'function'),
							[]
						);
						return { status: 200, headers: new Headers() };
					}
				);
				assert.strictEqual(named.status, 200);
				await dropSession(sessionId);
			});

			it('treats a session past its token expiry as anonymous', async () => {
				const sessionId = 'idp_expired-session';
				const stored = (authExpiresAt) => ({
					_identityProvider: true,
					username: 'acme:user-1',
					provider: 'acme',
					id: 'user-1',
					roleId: APP_ROLE,
					claims: {},
					authExpiresAt,
					providerRevision: getIdentityProvider('acme').revision,
				});
				const cookie = `example_com-hdb-session=${sessionId}`;
				const now = Math.floor(Date.now() / 1000);
				await databases.system.hdb_session.put({ id: sessionId });
				await databases.system.hdb_session.put({ id: 'idp:' + sessionId, identityPrincipal: stored(now + 600) });
				assert.ok(isProviderPrincipal((await authenticate(request({ cookie }))).user), 'the session is read');
				await databases.system.hdb_session.put({ id: 'idp:' + sessionId, identityPrincipal: stored(now - 1) });
				assert.strictEqual((await authenticate(request({ cookie }))).user, undefined);
				await dropSession(sessionId);
			});

			it('never lets a session update write a principal', async () => {
				const first = await authentication(request({}), async (req) => {
					await req.session.update({
						identityPrincipal: {
							_identityProvider: true,
							username: 'acme:forged',
							provider: 'acme',
							id: 'forged',
							roleId: APP_ROLE,
							claims: {},
							authExpiresAt: Math.floor(Date.now() / 1000) + 600,
						},
					});
					return { status: 200, headers: new Headers() };
				});
				const cookie = sessionCookie(first);
				const sessionId = cookie.slice(cookie.indexOf('=') + 1);
				assert.ok(!sessionId.startsWith('idp_'), sessionId);
				assert.strictEqual(await principalRow(sessionId), undefined);
				const { user } = await authenticate(request({ cookie }));
				assert.strictEqual(user, undefined);
				await dropSession(sessionId);
			});

			it('stops reusing a cached principal once its provider changes or is disabled', async () => {
				const authorization = `Bearer ${sign()}`;
				const first = (await authenticate(request({ authorization }))).user;
				assert.strictEqual(first.role.role, APP_ROLE);
				applyProviderRows(
					[{ id: 'acme', ...providerDefinition({ roles: { claim: 'groups', map: { member: SUPPORT_ROLE } } }) }],
					{ prefetch: false }
				);
				assert.strictEqual((await authenticate(request({ authorization }))).user.role.role, SUPPORT_ROLE);
				applyProviderRows([{ id: 'acme', ...providerDefinition({ enabled: false }) }], { prefetch: false });
				assert.strictEqual((await authenticate(request({ authorization }))).user, undefined);
			});

			it('ends a provider session once the provider changes', async () => {
				const { response } = await authenticate(
					request({ 'authorization': `Bearer ${sign()}`, 'x-hdb-session': 'create' })
				);
				const cookie = sessionCookie(response);
				assert.ok(isProviderPrincipal((await authenticate(request({ cookie }))).user));
				applyProviderRows([{ id: 'acme', ...providerDefinition({ clockTolerance: 30 }) }], { prefetch: false });
				assert.strictEqual((await authenticate(request({ cookie }))).user, undefined);
				await dropSession(cookie.slice(cookie.indexOf('=') + 1));
			});

			it('does not revive a provider session when its provider is disabled and enabled again', async () => {
				applyProviderRows([{ id: 'acme', ...providerDefinition(), trustEpoch: 'epoch-1' }], { prefetch: false });
				const { response } = await authenticate(
					request({ 'authorization': `Bearer ${sign()}`, 'x-hdb-session': 'create' })
				);
				const cookie = sessionCookie(response);
				try {
					assert.ok(isProviderPrincipal((await authenticate(request({ cookie }))).user));
					applyProviderRows([{ id: 'acme', ...providerDefinition({ enabled: false }), trustEpoch: 'epoch-2' }], {
						prefetch: false,
					});
					// add_identity_provider renews the epoch when it enables a disabled provider
					applyProviderRows([{ id: 'acme', ...providerDefinition(), trustEpoch: 'epoch-3' }], { prefetch: false });
					assert.strictEqual((await authenticate(request({ cookie }))).user, undefined);
				} finally {
					await dropSession(cookie.slice(cookie.indexOf('=') + 1));
				}
			});

			it('ends a provider session with an update that sets user, one that spreads the session included', async () => {
				const { response } = await authenticate(
					request({ 'authorization': `Bearer ${sign()}`, 'x-hdb-session': 'create' })
				);
				const cookie = sessionCookie(response);
				const sessionId = cookie.slice(cookie.indexOf('=') + 1);
				try {
					assert.ok(isProviderPrincipal((await authenticate(request({ cookie }))).user));
					await authentication(request({ cookie }), async (authenticated) => {
						await authenticated.session.update({ ...authenticated.session, user: null, theme: 'dark' });
						return { status: 200, headers: new Headers() };
					});
					const stored = await databases.system.hdb_session.get(sessionId);
					assert.strictEqual(stored.theme, 'dark');
					assert.strictEqual(await principalRow(sessionId), undefined);
					assert.strictEqual((await authenticate(request({ cookie }))).user, undefined);
				} finally {
					await dropSession(sessionId);
				}
			});

			it('exchanges into a fresh session id, never the one the request arrived with', async () => {
				const planted = 'idp-planted-session';
				await databases.system.hdb_session.put({ id: planted });
				const { response } = await authenticate(
					request({
						'authorization': `Bearer ${sign()}`,
						'x-hdb-session': 'create',
						'cookie': `example_com-hdb-session=${planted}`,
					})
				);
				const cookie = sessionCookie(response);
				assert.ok(cookie, 'the exchange sets a new session cookie');
				const sessionId = cookie.slice(cookie.indexOf('=') + 1);
				assert.notStrictEqual(sessionId, planted);
				assert.strictEqual(await principalRow(planted), undefined);
				assert.strictEqual((await principalRow(sessionId)).identityPrincipal.provider, 'acme');
				await dropSession(planted);
				await dropSession(sessionId);
			});

			it('ends a provider session at its cookie expiry when that comes first, whatever is written to its session row', async () => {
				const env = require('#src/utility/environment/environmentManager');
				const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
				const configured = env.get(CONFIG_PARAMS.AUTHENTICATION_COOKIE_EXPIRES);
				env.setProperty(CONFIG_PARAMS.AUTHENTICATION_COOKIE_EXPIRES, '60s');
				let sessionId;
				try {
					const exchanged = Math.floor(Date.now() / 1000);
					const { response } = await authenticate(
						request({ 'authorization': `Bearer ${sign({}, { expiresIn: 3600 })}`, 'x-hdb-session': 'create' })
					);
					const cookie = sessionCookie(response);
					sessionId = cookie.slice(cookie.indexOf('=') + 1);
					const endsAt = (await principalRow(sessionId)).identityPrincipal.authExpiresAt;
					assert.ok(endsAt >= exchanged + 59 && endsAt <= exchanged + 61, `${endsAt - exchanged}s`);
					// the session row deleted, then written again: the principal row alone decides, and nothing renews it
					await databases.system.hdb_session.delete(sessionId);
					await authentication(request({ cookie }), async (authenticated) => {
						assert.ok(isProviderPrincipal(authenticated.user));
						assert.strictEqual(authenticated.user.authExpiresAt, endsAt);
						await authenticated.session.update({ theme: 'dark' });
						return { status: 200, headers: new Headers() };
					});
					assert.strictEqual((await databases.system.hdb_session.get(sessionId)).theme, 'dark');
					assert.strictEqual((await principalRow(sessionId)).identityPrincipal.authExpiresAt, endsAt);
				} finally {
					env.setProperty(CONFIG_PARAMS.AUTHENTICATION_COOKIE_EXPIRES, configured);
					if (sessionId) await dropSession(sessionId);
				}
			});

			it('ends the provider session a provider login replaces', async () => {
				const { response } = await authenticate(
					request({ 'authorization': `Bearer ${sign()}`, 'x-hdb-session': 'create' })
				);
				const cookie = sessionCookie(response);
				const sessionId = cookie.slice(cookie.indexOf('=') + 1);
				let replacedBy;
				await authentication(request({ cookie }), async (authenticated) => {
					await authenticated.login(undefined, '', sign({ sub: 'user-2' }));
					replacedBy = authenticated.session.id;
					assert.strictEqual(authenticated.user.username, 'acme:user-2');
					return { status: 200, headers: new Headers() };
				});
				try {
					assert.ok(replacedBy.startsWith('idp_') && replacedBy !== sessionId, replacedBy);
					assert.strictEqual(await principalRow(sessionId), undefined);
					assert.strictEqual((await databases.system.hdb_session.get(sessionId)) ?? undefined, undefined);
					assert.strictEqual((await authenticate(request({ cookie }))).user, undefined);
				} finally {
					await dropSession(sessionId);
					await dropSession(replacedBy);
				}
			});

			it('leaves the session and user a login replaces as they were when its session cannot be stored', async () => {
				const { __setReadOnlyModeForTest } = require('#src/resources/readOnlyMode');
				const { response } = await authenticate(
					request({ 'authorization': `Bearer ${sign()}`, 'x-hdb-session': 'create' })
				);
				const cookie = sessionCookie(response);
				const sessionId = cookie.slice(cookie.indexOf('=') + 1);
				let failure;
				try {
					const failed = await authentication(request({ cookie }), async (authenticated) => {
						const before = authenticated.user;
						assert.ok(isProviderPrincipal(before));
						__setReadOnlyModeForTest(true);
						try {
							await authenticated.login('admin', 'password');
						} catch (error) {
							failure = error;
						} finally {
							__setReadOnlyModeForTest(undefined);
						}
						assert.strictEqual(authenticated.user, before, 'not signed in as the login it failed to store');
						assert.strictEqual(authenticated.session.id, sessionId);
						return { status: 200, headers: new Headers() };
					});
					assert.ok(failure, 'the session write fails');
					assert.equal(failed.headers.get('Set-Cookie'), undefined, 'no cookie for a session not stored');
					assert.ok(await principalRow(sessionId), 'the provider session is as it was');
					assert.ok(isProviderPrincipal((await authenticate(request({ cookie }))).user));
				} finally {
					await dropSession(sessionId);
				}
			});

			it('keeps the principal through a later session update in the same request', async () => {
				let sessionId;
				await authentication(
					request({ 'authorization': `Bearer ${sign()}`, 'x-hdb-session': 'create' }),
					async (authenticated) => {
						await authenticated.session.update({ ...authenticated.session, theme: 'dark' });
						sessionId = authenticated.session.id;
						return { status: 200, headers: new Headers() };
					}
				);
				const stored = await databases.system.hdb_session.get(sessionId);
				assert.strictEqual(stored.theme, 'dark');
				assert.strictEqual((await principalRow(sessionId)).identityPrincipal.provider, 'acme');
				await dropSession(sessionId);
			});

			it('carries no earlier login into the session a token starts', async () => {
				let sessionId;
				await authentication(request({}), async (authenticated) => {
					authenticated.session.user = 'admin';
					authenticated.session.csrfToken = 'set before authentication';
					await authenticated.login(undefined, '', sign());
					await authenticated.session.update({ ...authenticated.session });
					sessionId = authenticated.session.id;
					return { status: 200, headers: new Headers() };
				});
				const stored = await databases.system.hdb_session.get(sessionId);
				assert.strictEqual((await principalRow(sessionId)).identityPrincipal.provider, 'acme');
				assert.strictEqual(stored.user, undefined);
				assert.strictEqual(stored.csrfToken, undefined);
				await dropSession(sessionId);
			});

			it('ends the provider session a password login replaces, continuing under a fresh id', async () => {
				let providerSessionId, sessionId;
				await authentication(
					request({ 'authorization': `Bearer ${sign()}`, 'x-hdb-session': 'create' }),
					async (authenticated) => {
						providerSessionId = authenticated.session.id;
						assert.ok(await principalRow(providerSessionId), 'the exchange stored the principal');
						await authenticated.login('admin', 'password');
						await authenticated.session.update({ ...authenticated.session });
						sessionId = authenticated.session.id;
						return { status: 200, headers: new Headers() };
					}
				);
				assert.ok(providerSessionId.startsWith('idp_') && !sessionId.startsWith('idp_'), sessionId);
				assert.strictEqual(await principalRow(providerSessionId), undefined);
				assert.strictEqual((await databases.system.hdb_session.get(providerSessionId)) ?? undefined, undefined);
				assert.strictEqual((await databases.system.hdb_session.get(sessionId)).user, 'admin');
				await dropSession(sessionId);
			});

			it('lets no earlier copy of a provider session undo a sign-out, account switch or login made since', async () => {
				for (const replace of [
					(other) => other.session.update({ user: null }),
					(other) => other.login('admin', 'password'),
				]) {
					const { response } = await authenticate(
						request({ 'authorization': `Bearer ${sign()}`, 'x-hdb-session': 'create' })
					);
					const cookie = sessionCookie(response);
					const sessionId = cookie.slice(cookie.indexOf('=') + 1);
					await authentication(request({ cookie }), async (stale) => {
						assert.ok(isProviderPrincipal(stale.user));
						// another request on the same cookie replaces the provider identity while this one runs
						await authentication(request({ cookie }), async (other) => {
							await replace(other);
							return { status: 200, headers: new Headers() };
						});
						assert.strictEqual(await principalRow(sessionId), undefined, 'the replacement ended it');
						// the stale request still holds its copy of the session, and replaces the row with it
						await stale.session.update({ ...stale.session, theme: 'dark' });
						return { status: 200, headers: new Headers() };
					});
					assert.strictEqual(await principalRow(sessionId), undefined, String(replace));
					const { user } = await authenticate(request({ cookie }));
					assert.ok(!isProviderPrincipal(user), String(replace));
					await dropSession(sessionId);
				}
			});

			it('keeps a loaded provider session through an update no other request overtook', async () => {
				const { response } = await authenticate(
					request({ 'authorization': `Bearer ${sign()}`, 'x-hdb-session': 'create' })
				);
				const cookie = sessionCookie(response);
				const sessionId = cookie.slice(cookie.indexOf('=') + 1);
				await authentication(request({ cookie }), async (authenticated) => {
					await authenticated.session.update({ ...authenticated.session, theme: 'dark' });
					await authenticated.session.update({ ...authenticated.session, theme: 'light' });
					return { status: 200, headers: new Headers() };
				});
				const stored = await databases.system.hdb_session.get(sessionId);
				assert.strictEqual(stored.theme, 'light');
				assert.strictEqual((await principalRow(sessionId)).identityPrincipal.provider, 'acme');
				const { user } = await authenticate(request({ cookie }));
				assert.ok(isProviderPrincipal(user));
				await dropSession(sessionId);
			});

			it('sends no session cookie when the session cannot be stored', async () => {
				const { __setReadOnlyModeForTest } = require('#src/resources/readOnlyMode');
				let failure, signedIn;
				const response = await authentication(request({}), async (authenticated) => {
					__setReadOnlyModeForTest(true);
					try {
						await authenticated.login(undefined, '', sign());
					} catch (error) {
						failure = error;
					} finally {
						__setReadOnlyModeForTest(undefined);
					}
					signedIn = authenticated.user;
					return { status: 200, headers: new Headers() };
				});
				assert.ok(failure, 'the session write fails');
				assert.strictEqual(signedIn, undefined, 'not signed in as the principal it failed to store');
				assert.equal(response.headers.get('Set-Cookie'), undefined);
				assert.equal(response.headers.get('X-Hdb-Session'), undefined);
			});

			it('issues a cookie for a later update in a request whose password login could not be stored', async () => {
				const { __setReadOnlyModeForTest } = require('#src/resources/readOnlyMode');
				let failure;
				const response = await authentication(request({}), async (authenticated) => {
					__setReadOnlyModeForTest(true);
					try {
						await authenticated.login('admin', 'password');
					} catch (error) {
						failure = error;
					} finally {
						__setReadOnlyModeForTest(undefined);
					}
					await authenticated.session.update({ theme: 'dark' });
					return { status: 200, headers: new Headers() };
				});
				assert.ok(failure, 'the session write fails');
				const cookie = sessionCookie(response);
				assert.ok(cookie, 'the update names its session in a cookie');
				const sessionId = cookie.slice(cookie.indexOf('=') + 1);
				assert.strictEqual((await databases.system.hdb_session.get(sessionId)).theme, 'dark');
				await dropSession(sessionId);
			});

			it('fails an exchange whose session cannot be stored with the generic message, and stores none of it', async () => {
				const { __setReadOnlyModeForTest } = require('#src/resources/readOnlyMode');
				__setReadOnlyModeForTest(true);
				let response;
				try {
					response = await authentication(
						request({ 'authorization': `Bearer ${sign()}`, 'x-hdb-session': 'create' }),
						async () => ({ status: 200, headers: new Headers() })
					);
				} finally {
					__setReadOnlyModeForTest(undefined);
				}
				assert.strictEqual(response.status, 401);
				assert.equal(response.headers.get('Set-Cookie'), undefined);
				assert.ok(JSON.stringify(response.body).includes('Login failed'), JSON.stringify(response.body));
				// a healthy exchange afterwards
				const { response: healthy } = await authenticate(
					request({ 'authorization': `Bearer ${sign()}`, 'x-hdb-session': 'create' })
				);
				const cookie = sessionCookie(healthy);
				assert.ok(cookie);
				await dropSession(cookie.slice(cookie.indexOf('=') + 1));
			});

			it('signs a provider login in as the principal its cookie rebuilds, with the session cookie expiry', async () => {
				const env = require('#src/utility/environment/environmentManager');
				const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
				const configured = env.get(CONFIG_PARAMS.AUTHENTICATION_COOKIE_EXPIRES);
				env.setProperty(CONFIG_PARAMS.AUTHENTICATION_COOKIE_EXPIRES, '60s');
				let signedIn, sessionId;
				try {
					const started = Math.floor(Date.now() / 1000);
					await authentication(request({}), async (authenticated) => {
						await authenticated.login(undefined, '', sign({}, { expiresIn: 3600 }));
						signedIn = authenticated.user;
						sessionId = authenticated.session.id;
						return { status: 200, headers: new Headers() };
					});
					assert.ok(isProviderPrincipal(signedIn));
					assert.ok(signedIn.authExpiresAt <= started + 61, `${signedIn.authExpiresAt - started}s`);
					assert.strictEqual(signedIn.authExpiresAt, (await principalRow(sessionId)).identityPrincipal.authExpiresAt);
				} finally {
					env.setProperty(CONFIG_PARAMS.AUTHENTICATION_COOKIE_EXPIRES, configured);
					if (sessionId) await dropSession(sessionId);
				}
			});

			it('carries nothing from a provider session a password login ends into the session that replaces it', async () => {
				const { response } = await authenticate(
					request({ 'authorization': `Bearer ${sign()}`, 'x-hdb-session': 'create' })
				);
				const cookie = sessionCookie(response);
				const sessionId = cookie.slice(cookie.indexOf('=') + 1);
				await authentication(request({ cookie }), async (authenticated) => {
					await authenticated.session.update({ ...authenticated.session, theme: 'dark' });
					return { status: 200, headers: new Headers() };
				});
				let replacedBy;
				try {
					await authentication(request({ cookie }), async (authenticated) => {
						assert.strictEqual(authenticated.session.theme, 'dark');
						await authenticated.login('admin', 'password');
						await authenticated.session.update({ ...authenticated.session, seen: true });
						replacedBy = authenticated.session.id;
						return { status: 200, headers: new Headers() };
					});
					const row = await databases.system.hdb_session.get(replacedBy);
					assert.strictEqual(row.seen, true);
					assert.strictEqual(row.user, 'admin');
					assert.strictEqual(row.theme, undefined, 'no value from the provider session');
				} finally {
					await dropSession(sessionId);
					if (replacedBy) await dropSession(replacedBy);
				}
			});

			it('exchanges no session on a WebSocket, whose upgrade sends no cookie back', async () => {
				const req = request({ 'authorization': `Bearer ${sign()}`, 'x-hdb-session': 'create' });
				req.isWebSocket = true;
				const { user, response } = await authenticate(req);
				assert.ok(isProviderPrincipal(user), 'the Bearer token still authenticates it');
				assert.equal(response.headers.get('Set-Cookie'), undefined);
			});

			it('refuses a provider token login on the operations server', async () => {
				const req = request({});
				req.isOperationsServer = true;
				let refusal;
				const response = await authentication(req, async (authenticated) => {
					refusal = await authenticated.login(undefined, '', sign()).then(
						() => undefined,
						(error) => error
					);
					return { status: 200, headers: new Headers() };
				});
				assert.strictEqual(refusal?.statusCode, 401);
				assert.strictEqual(req.user, undefined);
				assert.strictEqual(sessionCookie(response), undefined);
			});

			it('never admits a provider token on the operations server', async () => {
				const req = request({ authorization: `Bearer ${sign()}` });
				req.isOperationsServer = true;
				const { user, response } = await authenticate(req);
				assert.strictEqual(user, undefined);
				assert.strictEqual(response.status, 401);
			});
		});

		describe('on a live subscription', () => {
			let Notes;

			before(async () => {
				Notes = table({
					database: 'idp_live',
					table: 'IdpLiveNotes',
					attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'notes' }],
				});
				const read = { read: true, insert: false, update: false, delete: false, attribute_permissions: [] };
				await databases.system.hdb_role.put({
					id: APP_ROLE,
					role: APP_ROLE,
					permission: { super_user: false, idp_live: { tables: { IdpLiveNotes: read } } },
				});
			});

			after(async () => {
				await databases.system.hdb_role.put({ id: APP_ROLE, role: APP_ROLE, permission: { super_user: false } });
			});

			it('ends it once its provider changes', async () => {
				const user = await verify(sign());
				const subscription = await Notes.subscribe({ omitCurrent: true }, undefined, { user, authorize: true });
				assert.strictEqual(subscription.closed, false);
				// an unrelated provider changing leaves it open
				applyProviderRows(
					[
						{ id: 'acme', ...providerDefinition() },
						{ id: 'other', ...providerDefinition({ issuer: 'https://other.example.com' }) },
					],
					{ prefetch: false }
				);
				applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
				await new Promise((resolve) => setTimeout(resolve, 100));
				assert.strictEqual(subscription.closed, false);
				applyProviderRows([{ id: 'acme', ...providerDefinition({ clockTolerance: 5 }) }], { prefetch: false });
				await waitFor(() => subscription.closed, { message: 'the subscription stayed open' });
			});

			it('refuses one by a principal verified before its provider changed', async () => {
				applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
				const user = await verify(sign());
				applyProviderRows([{ id: 'acme', ...providerDefinition({ clockTolerance: 7 }) }], { prefetch: false });
				await assert.rejects(
					async () => Notes.subscribe({ omitCurrent: true }, undefined, { user, authorize: true }),
					(error) => error.statusCode === 403
				);
			});

			it('ends it once its role no longer grants the read', async () => {
				applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
				const user = await verify(sign());
				const subscription = await Notes.subscribe({ omitCurrent: true }, undefined, { user, authorize: true });
				const granted = await databases.system.hdb_role.get(APP_ROLE);
				try {
					await databases.system.hdb_role.put({ id: APP_ROLE, role: APP_ROLE, permission: { super_user: false } });
					await waitFor(() => subscription.closed, { message: 'the subscription kept its old role' });
					assert.notStrictEqual(
						subscription.closedWith?.code,
						'ROW_ACCESS_RULES_CHANGED',
						'only a rule change says so'
					);
				} finally {
					await databases.system.hdb_role.put({ ...granted });
				}
			});

			it('ends it with RowAccessRulesChangedError once the table it reads changes its @rowAccess rules', async () => {
				applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
				const user = await verify(sign());
				const subscription = await Notes.subscribe({ omitCurrent: true }, undefined, { user, authorize: true });
				const values = [];
				const iterated = (async () => {
					for await (const value of subscription) values.push(value);
				})();
				try {
					Notes.setRowAccess(undefined);
					await _sweepNow();
					assert.ok(!subscription.closed);
					// with no event to deliver, the recheck the rule change starts is what ends it
					Notes.setRowAccess({ read: 'id==$user.id' });
					await waitFor(() => subscription.closed, { message: 'the subscription kept its old row scope' });
					await iterated;
					const ended = values.at(-1);
					assert.strictEqual(ended?.name, 'RowAccessRulesChangedError');
					assert.strictEqual(ended.code, 'ROW_ACCESS_RULES_CHANGED');
					assert.strictEqual(ended.statusCode, 409);
					assert.strictEqual(values.length, 1, 'the error is its only value');
				} finally {
					Notes.setRowAccess(undefined);
				}
			});

			for (const delegating of [false, true]) {
				it(`ends its event stream with a harper-error once the rules change, served ${delegating ? 'through a subclass delegating to its subscribe' : 'by the table'}`, async () => {
					require('#src/server/serverHelpers/serverUtilities');
					const { Resources } = require('#src/resources/Resources');
					const { handleApplication } = require('#src/server/REST');
					applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
					const resources = new Resources();
					let handler;
					handleApplication({
						resources,
						options: { getAll: () => ({ webSocket: false }) },
						routeFor: () => ({ urlPath: `/idp-live-event-stream${delegating ? '-delegating' : ''}` }),
						server: { http: (listener) => (handler = listener) },
					});
					const served = delegating
						? class extends Notes {
								subscribe(subscriptionRequest) {
									return super.subscribe(subscriptionRequest);
								}
							}
						: Notes;
					resources.set('IdpLiveNotes', served, { rest: true, sse: true });
					const user = await verify(sign());
					const headers = { accept: 'text/event-stream' };
					const request = { method: 'GET', url: '/IdpLiveNotes/', user, headers: new Headers(headers) };
					request.headers.asObject = headers;
					const response = await handler(request, () => ({ status: 404 }));
					let text = '';
					response.body.on('data', (chunk) => (text += chunk));
					let ended = false;
					response.body.once('end', () => (ended = true));
					try {
						Notes.setRowAccess({ read: 'id==$user.id' });
						await waitFor(() => ended, { message: 'the event stream outlived the rule change' });
					} finally {
						if (!ended) response.body.destroy();
						Notes.setRowAccess(undefined);
					}
					const frames = text
						.split('\n\n')
						.filter((block) => block.trim())
						.map((block) => {
							const frame = {};
							for (const line of block.split('\n')) {
								const colon = line.indexOf(':');
								const value = line.slice(colon + 1).replace(/^ /, '');
								frame[line.slice(0, colon)] = line.startsWith('data:') ? JSON.parse(value) : value;
							}
							return frame;
						});
					const last = frames.at(-1);
					assert.strictEqual(last.event, 'harper-error');
					assert.strictEqual(last.data.error, 'ROW_ACCESS_RULES_CHANGED');
					assert.strictEqual(last.data.status, 409);
					if (delegating) assert.strictEqual(last.id, undefined);
					else assert.strictEqual(last.id, '', 'the id is void, so a reconnect starts a new subscription');
				});
			}

			it('ends one whose table changed its @rowAccess rules while it was opening', async () => {
				applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
				const user = await verify(sign());
				let bound = false;
				let release;
				const gate = new Promise((resolve) => (release = resolve));
				// a resource whose subscribe awaits its own setup after the table bound the scope
				const subscribe = Notes.prototype.subscribe;
				Notes.prototype.subscribe = async function (query) {
					const subscription = await subscribe.call(this, query);
					bound = true;
					await gate;
					return subscription;
				};
				try {
					const opening = Notes.subscribe({ omitCurrent: true }, undefined, { user, authorize: true });
					await waitFor(() => bound, { message: 'the subscription never bound its scope' });
					Notes.setRowAccess({ read: 'id==$user.id' });
					release();
					await assert.rejects(
						opening,
						(error) => error.code === 'ROW_ACCESS_RULES_CHANGED' && error.statusCode === 409
					);
				} finally {
					Notes.prototype.subscribe = subscribe;
					release();
					Notes.setRowAccess(undefined);
				}
			});
		});

		describe('over MQTT', () => {
			const { EventEmitter } = require('node:events');
			const mqttPacket = require('mqtt-packet');
			const Resources = require('#src/resources/Resources');
			const { handleApplication } = require('#src/server/mqtt');
			let listener;
			let sequence = 0;

			before(() => {
				if (!Resources.resources) Resources.resetResources();
				const mqtt = { sessions: new Set(), events: new EventEmitter() };
				handleApplication({
					options: { getAll: () => ({ webSocket: {} }) },
					server: { ws: (fn) => ((listener = fn), []), socket: () => ({}), mqtt },
				});
				listener.mqtt = mqtt;
			});

			async function connect({
				username,
				password,
				awaitConnack = true,
				clientId = `idp-${++sequence}`,
				clean = true,
			}) {
				const socket = { sends: [], handlers: {}, closes: 0, _socket: { remoteAddress: '127.0.0.1' } };
				socket.close = () => socket.closes++;
				socket.terminate = () => setImmediate(() => socket.handlers.close?.());
				socket.send = (message) => socket.sends.push(message);
				socket.on = (event, handler) => (socket.handlers[event] = handler);
				socket.once = () => {};
				socket.removeListener = (event, handler) => {
					if (socket.handlers[event] === handler) delete socket.handlers[event];
				};
				const headers = { 'sec-websocket-protocol': 'mqtt' };
				const before = new Set(listener.mqtt.sessions);
				listener(
					socket,
					{ headers: { asObject: headers, get: (name) => headers[name.toLowerCase()] } },
					Promise.resolve({ status: 200 }),
					() => {}
				);
				const parse = () => {
					const parser = mqttPacket.parser({ protocolVersion: 5 });
					const packets = [];
					parser.on('packet', (packet) => packets.push(packet));
					for (const sent of socket.sends) parser.parse(sent);
					return packets;
				};
				socket.handlers.message(
					mqttPacket.generate(
						{
							cmd: 'connect',
							protocolId: 'MQTT',
							protocolVersion: 5,
							clientId,
							clean,
							// a session that is not clean outlives its connection only with an expiry interval
							...(clean ? {} : { properties: { sessionExpiryInterval: 300 } }),
							username,
							password: password && Buffer.from(password),
						},
						{ protocolVersion: 5 }
					)
				);
				if (!awaitConnack) return { socket, parse };
				await waitFor(() => parse().find((packet) => packet.cmd === 'connack'), { message: 'no CONNACK' });
				const session = [...listener.mqtt.sessions].find((registered) => !before.has(registered));
				return { socket, parse, session, connack: parse().find((packet) => packet.cmd === 'connack') };
			}

			it('accepts a provider token as the CONNECT password, whatever the username', async () => {
				const client = await connect({ username: 'unused', password: sign() });
				assert.strictEqual(client.connack.reasonCode, 0);
				assert.ok(isProviderPrincipal(client.session.user));
				assert.strictEqual(client.session.user.username, 'acme:user-1');
				client.socket.handlers.close?.();
			});

			it('refuses a provider token that fails verification as bad credentials', async () => {
				const client = await connect({ username: 'anything', password: sign({}, { audience: 'some-other-app' }) });
				assert.strictEqual(client.connack.reasonCode, 0x86);
			});

			it('ends the connection when the token expires', async () => {
				applyProviderRows([{ id: 'acme', ...providerDefinition({ clockTolerance: 0 }) }], { prefetch: false });
				// exp lands on a whole second, so the connection lives at most two
				const client = await connect({ username: 'acme', password: sign({}, { expiresIn: 1 }) });
				assert.strictEqual(client.connack.reasonCode, 0);
				await waitFor(() => client.parse().find((packet) => packet.cmd === 'disconnect'), {
					timeout: 5000,
					message: 'no DISCONNECT at expiry',
				});
				assert.strictEqual(client.parse().find((packet) => packet.cmd === 'disconnect').reasonCode, 0xa0);
				// nothing follows the DISCONNECT, though the socket has not reported its close yet
				assert.strictEqual(client.socket.handlers.close !== undefined, true);
				assert.strictEqual(client.session.listener('idp-late', { value: 1 }, 1, {}), false);
				assert.ok(!client.parse().some((packet) => packet.cmd === 'publish'));
				// nor does it answer a packet the client sent after it
				client.socket.handlers.message(
					mqttPacket.generate(
						{ cmd: 'subscribe', messageId: 7, subscriptions: [{ topic: 'idp-late', qos: 0 }] },
						{ protocolVersion: 5 }
					)
				);
				client.socket.handlers.message(mqttPacket.generate({ cmd: 'pingreq' }, { protocolVersion: 5 }));
				await new Promise((resolve) => setTimeout(resolve, 100));
				assert.ok(!client.parse().some((packet) => packet.cmd === 'suback' || packet.cmd === 'pingresp'));
			});

			it('answers a token that lapses while CONNECT waits with a CONNACK, not a DISCONNECT', async () => {
				applyProviderRows([{ id: 'acme', ...providerDefinition({ clockTolerance: 0 }) }], { prefetch: false });
				const clientId = `idp-takeover-${++sequence}`;
				const older = await connect({ username: 'acme', password: sign(), clientId });
				assert.strictEqual(older.connack.reasonCode, 0);
				// hold the takeover on the older connection's last save until the newer token has lapsed
				let release;
				older.session.yieldTo = () => {};
				older.session.writes = new Promise((resolve) => (release = resolve));
				const token = sign({}, { expiresIn: 1 });
				const { exp } = jwt.decode(token);
				const newer = await connect({ username: 'acme', password: token, clientId, awaitConnack: false });
				try {
					// past the expiry, by enough that a timer armed at verification would have fired
					await waitFor(() => Date.now() > exp * 1000 + 100, { timeout: 5000, message: 'token did not lapse' });
					release();
					await waitFor(() => newer.parse().find((packet) => packet.cmd === 'connack'), { message: 'no CONNACK' });
					const packets = newer.parse();
					assert.strictEqual(packets[0].cmd, 'connack', 'no packet precedes the CONNACK');
					assert.strictEqual(packets[0].reasonCode, 0x87);
					assert.ok(!packets.some((packet) => packet.cmd === 'disconnect'));
				} finally {
					release();
					newer.socket.handlers.close?.();
					older.socket.handlers.close?.();
				}
			});

			it('closes a connection at its next packet or delivery once its provider changes', async () => {
				applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
				const publisher = await connect({ username: 'acme', password: sign() });
				const subscriber = await connect({ username: 'acme', password: sign() });
				assert.strictEqual(publisher.connack.reasonCode, 0);
				assert.strictEqual(subscriber.connack.reasonCode, 0);
				applyProviderRows([{ id: 'acme', ...providerDefinition({ clockTolerance: 5 }) }], { prefetch: false });
				for (let i = 0; i < 2; i++)
					publisher.socket.handlers.message(
						mqttPacket.generate({ cmd: 'publish', topic: 'idp-changed', payload: 'x', qos: 0 }, { protocolVersion: 5 })
					);
				assert.strictEqual(subscriber.session.listener('idp-changed', { value: 'x' }, 1, {}), false);
				for (const client of [publisher, subscriber]) {
					await waitFor(() => client.parse().find((packet) => packet.cmd === 'disconnect'), {
						message: 'no DISCONNECT after the provider changed',
					});
					assert.strictEqual(client.parse().find((packet) => packet.cmd === 'disconnect').reasonCode, 0x87);
					assert.ok(client.socket.closes > 0);
				}
				assert.strictEqual(
					publisher.parse().filter((packet) => packet.cmd === 'disconnect').length,
					1,
					'one DISCONNECT, however many packets follow'
				);
			});

			it('sends nothing whose payload finished encoding after its provider changed', async () => {
				const { asyncSerialization } = require('#src/server/serverHelpers/contentTypes');
				applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
				const subscriber = await connect({ username: 'acme', password: sign() });
				let release;
				const pending = new Promise((resolve) => (release = resolve));
				let waited = false;
				const value = {
					toJSON() {
						if (!waited) {
							waited = true;
							asyncSerialization(pending);
						}
						return 'encoded later';
					},
				};
				const delivering = subscriber.session.listener('idp-async', { value }, 1, {});
				assert.strictEqual(typeof delivering?.then, 'function', 'the payload encodes asynchronously');
				applyProviderRows([{ id: 'acme', ...providerDefinition({ clockTolerance: 9 }) }], { prefetch: false });
				release();
				assert.strictEqual(await delivering, false);
				assert.ok(!subscriber.parse().some((packet) => packet.cmd === 'publish'));
			});

			it('closes a connection at its next packet once its role changes', async () => {
				applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
				const client = await connect({ username: 'acme', password: sign() });
				assert.strictEqual(client.connack.reasonCode, 0);
				const ping = () =>
					client.socket.handlers.message(mqttPacket.generate({ cmd: 'pingreq' }, { protocolVersion: 5 }));
				const disconnect = () => client.parse().find((packet) => packet.cmd === 'disconnect');
				ping();
				assert.strictEqual(disconnect(), undefined, 'an unchanged role keeps it open');
				const granted = await databases.system.hdb_role.get(APP_ROLE);
				try {
					await databases.system.hdb_role.put({
						...granted,
						permission: { ...granted.permission, idp_unused: { tables: {} } },
					});
					await waitFor(
						() => {
							ping();
							return disconnect();
						},
						{ message: 'no DISCONNECT after the role changed' }
					);
					assert.strictEqual(disconnect().reasonCode, 0x87);
				} finally {
					await databases.system.hdb_role.put({ ...granted });
				}
			});

			it('closes a connection at its next packet once any @rowAccess rules change', async () => {
				const { noteRowAccessRulesChanged } = require('#src/resources/rowAccess');
				applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
				const client = await connect({ username: 'acme', password: sign() });
				assert.strictEqual(client.connack.reasonCode, 0);
				const ping = () =>
					client.socket.handlers.message(mqttPacket.generate({ cmd: 'pingreq' }, { protocolVersion: 5 }));
				const disconnect = () => client.parse().find((packet) => packet.cmd === 'disconnect');
				ping();
				await waitFor(() => client.parse().some((packet) => packet.cmd === 'pingresp'), { message: 'no PINGRESP' });
				assert.strictEqual(disconnect(), undefined, 'unchanged rules keep it open');
				// a rule change ends its table subscriptions, so the client must reconnect and resubscribe
				noteRowAccessRulesChanged();
				ping();
				await waitFor(disconnect, { message: 'no DISCONNECT after the rules changed' });
				assert.strictEqual(disconnect().reasonCode, 0x98);
				assert.match(disconnect().properties?.reasonString ?? '', /@rowAccess rules/);
			});

			describe('with a durable session subscribed to a table', () => {
				let Durable;
				let granted;
				before(async () => {
					Durable = table({
						database: 'idp_live',
						table: 'IdpDurableNotes',
						audit: true,
						attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'notes' }],
					});
					Resources.resources.set('IdpDurableNotes', Durable, { mqtt: true });
					granted = await databases.system.hdb_role.get(APP_ROLE);
					const read = { read: true, insert: false, update: false, delete: false, attribute_permissions: [] };
					await databases.system.hdb_role.put({
						...granted,
						permission: { ...granted.permission, idp_live: { tables: { IdpDurableNotes: read } } },
					});
				});
				after(async () => {
					Durable?.setRowAccess(undefined);
					if (granted) await databases.system.hdb_role.put({ ...granted });
				});

				async function subscribed(clientId, qos = 1) {
					const client = await connect({ username: 'acme', password: sign(), clientId, clean: false });
					assert.strictEqual(client.connack.reasonCode, 0);
					client.socket.handlers.message(
						mqttPacket.generate(
							{ cmd: 'subscribe', messageId: 3, subscriptions: [{ topic: 'IdpDurableNotes/#', qos }] },
							{ protocolVersion: 5 }
						)
					);
					const suback = await waitFor(() => client.parse().find((packet) => packet.cmd === 'suback'), {
						message: 'no SUBACK',
					});
					assert.deepStrictEqual(suback.granted, [qos]);
					return client;
				}
				async function reconnectsClean(client, clientId) {
					client.socket.handlers.close?.();
					await client.session.writes;
					const fresh = await connect({ username: 'acme', password: sign(), clientId, clean: false });
					fresh.socket.handlers.close?.();
					return fresh.connack.sessionPresent === false;
				}

				it('keeps it across a plain disconnect', async () => {
					applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
					const clientId = `idp-durable-${++sequence}`;
					const client = await subscribed(clientId);
					assert.strictEqual(await reconnectsClean(client, clientId), false);
				});

				for (const qos of [1, 0]) {
					it(`resets it at reconnect when the rules a QoS ${qos} topic was scoped by changed while it was away`, async () => {
						applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
						Durable.setRowAccess({ read: 'id==$user.id' });
						const clientId = `idp-durable-${++sequence}`;
						let client = await subscribed(clientId, qos);
						client.socket.handlers.close?.();
						await client.session.writes;
						client = await connect({ username: 'acme', password: sign(), clientId, clean: false });
						assert.strictEqual(client.connack.sessionPresent, true);
						await client.session.writes;
						client.socket.handlers.close?.();
						await client.session.writes;
						Durable.setRowAccess({ read: 'id=sw=$user.id' });
						client = await connect({ username: 'acme', password: sign(), clientId, clean: false });
						const disconnect = () => client.parse().find((packet) => packet.cmd === 'disconnect');
						await waitFor(disconnect, { message: 'no DISCONNECT after resuming under other rules' });
						assert.strictEqual(disconnect().reasonCode, 0x98);
						assert.strictEqual(await reconnectsClean(client, clientId), true);
					});
				}

				const unsubscribe = (client) => {
					client.socket.handlers.message(
						mqttPacket.generate(
							{ cmd: 'unsubscribe', messageId: 4, unsubscriptions: ['IdpDurableNotes/#'] },
							{ protocolVersion: 5 }
						)
					);
					return waitFor(() => client.parse().find((packet) => packet.cmd === 'unsuback'), {
						message: 'no UNSUBACK',
					});
				};
				for (const unsubscribes of [undefined, 'after', 'before']) {
					it(`discards it before CONNACK when it owes a PUBREL for rows the rules no longer bind it to${unsubscribes ? `, unsubscribed ${unsubscribes} its PUBREC` : ''}`, async () => {
						applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
						Durable.setRowAccess({ read: 'id==$user.id' });
						const clientId = `idp-durable-${++sequence}`;
						let client = await subscribed(clientId, 2);
						const id = client.session.user.id;
						const pubrels = () => client.parse().filter((packet) => packet.cmd === 'pubrel');
						try {
							await Durable.put(id, { notes: 'held' });
							const publish = await waitFor(() => client.parse().find((packet) => packet.cmd === 'publish'), {
								message: 'no PUBLISH',
							});
							assert.strictEqual(publish.qos, 2);
							const pubrec = mqttPacket.generate(
								{ cmd: 'pubrec', messageId: publish.messageId },
								{ protocolVersion: 5 }
							);
							if (unsubscribes === 'before') await unsubscribe(client);
							client.socket.handlers.message(pubrec);
							await waitFor(() => pubrels().length > 0, { message: 'no PUBREL' });
							if (unsubscribes === 'after') await unsubscribe(client);
							client.socket.handlers.close?.();
							await client.session.writes;
							client = await connect({ username: 'acme', password: sign(), clientId, clean: false });
							assert.strictEqual(client.connack.sessionPresent, true);
							await waitFor(() => pubrels().length > 0, { message: 'no PUBREL owed under the same rules' });
							client.socket.handlers.close?.();
							await client.session.writes;
							Durable.setRowAccess({ read: 'id=sw=$user.id' });
							client = await connect({ username: 'acme', password: sign(), clientId, clean: false });
							assert.strictEqual(client.connack.sessionPresent, false);
							// a PUBREC sent again for it finds no exchange
							client.socket.handlers.message(pubrec);
							const refused = await waitFor(() => pubrels()[0], { message: 'no reply to the repeated PUBREC' });
							assert.deepStrictEqual([pubrels().length, refused.reasonCode], [1, 0x92]);
						} finally {
							client.socket.handlers.close?.();
							await Durable.delete(id);
						}
					});
				}

				it('discards it before CONNACK when a QoS 2 delivery for rows the rules no longer bind it to is in flight', async () => {
					applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
					Durable.setRowAccess({ read: 'id==$user.id' });
					const clientId = `idp-durable-${++sequence}`;
					let client = await subscribed(clientId, 2);
					const id = client.session.user.id;
					try {
						await Durable.put(id, { notes: 'held' });
						const publish = await waitFor(() => client.parse().find((packet) => packet.cmd === 'publish'), {
							message: 'no PUBLISH',
						});
						client.socket.handlers.close?.();
						await client.session.writes;
						Durable.setRowAccess({ read: 'id=sw=$user.id' });
						client = await connect({ username: 'acme', password: sign(), clientId, clean: false });
						assert.strictEqual(client.connack.sessionPresent, false);
						client.socket.handlers.message(
							mqttPacket.generate({ cmd: 'pubrec', messageId: publish.messageId }, { protocolVersion: 5 })
						);
						const refused = await waitFor(() => client.parse().find((packet) => packet.cmd === 'pubrel'), {
							message: 'no reply to the PUBREC',
						});
						assert.strictEqual(refused.reasonCode, 0x92);
					} finally {
						client.socket.handlers.close?.();
						await Durable.delete(id);
					}
				});

				it('resets it before any PUBREL when the rules change while it connects', async () => {
					applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
					Durable.setRowAccess({ read: 'id==$user.id' });
					const clientId = `idp-durable-${++sequence}`;
					let client = await subscribed(clientId, 2);
					const id = client.session.user.id;
					const packets = (cmd) => client.parse().filter((packet) => packet.cmd === cmd);
					let watcher;
					try {
						await Durable.put(id, { notes: 'held' });
						const publish = await waitFor(() => packets('publish')[0], { message: 'no PUBLISH' });
						client.socket.handlers.message(
							mqttPacket.generate({ cmd: 'pubrec', messageId: publish.messageId }, { protocolVersion: 5 })
						);
						await waitFor(() => packets('pubrel').length > 0, { message: 'no PUBREL' });
						client.socket.handlers.close?.();
						await client.session.writes;
						// the takeover's save lands after getSession checked what the session owes, and before its CONNACK
						let changed = false;
						watcher = await databases.system.hdb_durable_session.subscribe({
							id: clientId,
							omitCurrent: true,
							crossThreads: false,
							listener: () => {
								if (changed) return;
								changed = true;
								Durable.setRowAccess({ read: 'id=sw=$user.id' });
							},
						});
						client = await connect({ username: 'acme', password: sign(), clientId, clean: false });
						assert.strictEqual(changed, true, 'the rules changed after the takeover began');
						const disconnect = await waitFor(() => packets('disconnect')[0], { message: 'no DISCONNECT' });
						assert.deepStrictEqual([disconnect.reasonCode, packets('pubrel').length], [0x98, 0]);
						assert.strictEqual(await reconnectsClean(client, clientId), true);
					} finally {
						watcher?.end?.();
						client.socket.handlers.close?.();
						await Durable.delete(id);
					}
				});

				it('resets it when the connection notices any rule change, so the next CONNECT starts clean', async () => {
					const { noteRowAccessRulesChanged } = require('#src/resources/rowAccess');
					applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
					const clientId = `idp-durable-${++sequence}`;
					const client = await subscribed(clientId);
					const disconnect = () => client.parse().find((packet) => packet.cmd === 'disconnect');
					noteRowAccessRulesChanged();
					client.socket.handlers.message(mqttPacket.generate({ cmd: 'pingreq' }, { protocolVersion: 5 }));
					await waitFor(disconnect, { message: 'no DISCONNECT after the rules changed' });
					assert.strictEqual(disconnect().reasonCode, 0x98);
					assert.strictEqual(await reconnectsClean(client, clientId), true);
				});

				it('resets it when its role changed too, though the role is what it reports', async () => {
					const { noteRowAccessRulesChanged } = require('#src/resources/rowAccess');
					const { _sweepNow } = require('#src/server/liveSubscriptionAuth');
					applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
					const clientId = `idp-durable-${++sequence}`;
					const client = await subscribed(clientId);
					const disconnect = () => client.parse().find((packet) => packet.cmd === 'disconnect');
					const { isCurrentUser } = require('#src/security/user');
					const { userChangeCount } = require('#src/security/authn/jwtProviders/providerTokens');
					const changes = userChangeCount();
					const current = await databases.system.hdb_role.get(APP_ROLE);
					try {
						await databases.system.hdb_role.put({
							...current,
							permission: { ...current.permission, idp_unused: { tables: {} } },
						});
						await waitFor(() => userChangeCount() !== changes && !isCurrentUser(client.session.user), {
							message: 'the role change was never noticed',
						});
						// the role change's recheck leaves the subscription open, so only the packet below notices either change
						await _sweepNow();
						noteRowAccessRulesChanged();
						client.socket.handlers.message(mqttPacket.generate({ cmd: 'pingreq' }, { protocolVersion: 5 }));
						await waitFor(disconnect, { message: 'no DISCONNECT after the role and rules changed' });
						assert.strictEqual(disconnect().reasonCode, 0x87);
						assert.strictEqual(await reconnectsClean(client, clientId), true);
					} finally {
						await databases.system.hdb_role.put({ ...current });
					}
				});

				it('closes a clean connection whose SUBSCRIBE opened across a rule change', async () => {
					const { noteRowAccessRulesChanged } = require('#src/resources/rowAccess');
					applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
					const client = await connect({ username: 'acme', password: sign(), clientId: `idp-durable-${++sequence}` });
					const disconnect = () => client.parse().find((packet) => packet.cmd === 'disconnect');
					let bound = false;
					let release;
					const gate = new Promise((resolve) => (release = resolve));
					const subscribe = Durable.prototype.subscribe;
					Durable.prototype.subscribe = async function (query) {
						const subscription = await subscribe.call(this, query);
						bound = true;
						await gate;
						return subscription;
					};
					try {
						client.socket.handlers.message(
							mqttPacket.generate(
								{ cmd: 'subscribe', messageId: 4, subscriptions: [{ topic: 'IdpDurableNotes/#', qos: 0 }] },
								{ protocolVersion: 5 }
							)
						);
						await waitFor(() => bound, { message: 'the subscription never bound its scope' });
						noteRowAccessRulesChanged();
						release();
						await waitFor(disconnect, { message: 'no DISCONNECT after the rules changed' });
						assert.strictEqual(disconnect().reasonCode, 0x98);
						assert.strictEqual(
							client.parse().find((packet) => packet.cmd === 'suback'),
							undefined
						);
					} finally {
						Durable.prototype.subscribe = subscribe;
						release();
						client.socket.handlers.close?.();
					}
				});

				it('resets it when the rule change ends its subscription first', async () => {
					applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
					const clientId = `idp-durable-${++sequence}`;
					const client = await subscribed(clientId);
					const disconnect = () => client.parse().find((packet) => packet.cmd === 'disconnect');
					// no packet from the client: its subscription's end is what closes the connection
					Durable.setRowAccess({ read: 'id==$user.id' });
					await waitFor(disconnect, { message: 'no DISCONNECT after the rules changed' });
					assert.strictEqual(disconnect().reasonCode, 0x98);
					assert.match(disconnect().properties?.reasonString ?? '', /@rowAccess rules/);
					assert.strictEqual(await reconnectsClean(client, clientId), true);
				});
			});

			it('is not refused by an hdb_user that shares its provider:id name', async () => {
				applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
				const open = await connect({ username: 'acme', password: sign() });
				assert.strictEqual(open.connack.reasonCode, 0);
				const ping = () =>
					open.socket.handlers.message(mqttPacket.generate({ cmd: 'pingreq' }, { protocolVersion: 5 }));
				await databases.system.hdb_user.put({ username: 'acme:user-1', role: APP_ROLE, active: true });
				try {
					// the record is another principal's: neither a new CONNECT nor an open connection reads it
					const client = await connect({ username: 'acme', password: sign() });
					assert.strictEqual(client.connack.reasonCode, 0);
					assert.strictEqual(client.session.user.username, 'acme:user-1');
					ping();
					await waitFor(() => open.parse().some((packet) => packet.cmd === 'pingresp'), { message: 'no PINGRESP' });
					assert.strictEqual(
						open.parse().find((packet) => packet.cmd === 'disconnect'),
						undefined
					);
					client.socket.handlers.close?.();
				} finally {
					await databases.system.hdb_user.delete('acme:user-1');
					open.socket.handlers.close?.();
				}
			});

			it('sends nothing to a connection that closed while its token was verified', async () => {
				applyProviderRows([{ id: 'acme', ...providerDefinition({ clockTolerance: 0 }) }], { prefetch: false });
				let releaseKeys;
				let fetchStarted = false;
				const keysReleased = new Promise((resolve) => (releaseKeys = resolve));
				const answer = globalThis.fetch;
				globalThis.fetch = async (url) => {
					fetchStarted = true;
					await keysReleased;
					return answer(url);
				};
				const sessionsBefore = listener.mqtt.sessions.size;
				const client = await connect({ username: 'acme', password: sign({}, { expiresIn: 1 }), awaitConnack: false });
				await waitFor(() => fetchStarted, { message: 'the key fetch never started' });
				client.socket.handlers.close();
				releaseKeys();
				// a non-event: past the token's exp, an expiry armed on the closed connection would have sent DISCONNECT
				await new Promise((resolve) => setTimeout(resolve, 2500));
				assert.deepStrictEqual(
					client.parse().map((packet) => packet.cmd),
					[]
				);
				assert.strictEqual(listener.mqtt.sessions.size, sessionsBefore);
			});

			it('sends no refusal to a connection that closed while its token was verified', async () => {
				applyProviderRows([{ id: 'acme', ...providerDefinition() }], { prefetch: false });
				clearJwksCache();
				let releaseKeys;
				let fetchStarted = false;
				const keysReleased = new Promise((resolve) => (releaseKeys = resolve));
				const answer = globalThis.fetch;
				globalThis.fetch = async (url) => {
					fetchStarted = true;
					await keysReleased;
					return answer(url);
				};
				const client = await connect({
					username: 'acme',
					password: sign({}, { key: otherKey, kid: 'key-1' }),
					awaitConnack: false,
				});
				await waitFor(() => fetchStarted, { message: 'the key fetch never started' });
				client.socket.handlers.close();
				releaseKeys();
				await new Promise((resolve) => setTimeout(resolve, 200));
				assert.deepStrictEqual(
					client.parse().map((packet) => packet.cmd),
					[]
				);
			});
		});

		it('refuses every operation to a provider principal', async () => {
			const { chooseOperation } = require('#src/server/serverHelpers/serverUtilities');
			const user = await verify(sign());
			assert.throws(
				() => chooseOperation({ operation: 'describe_all', hdb_user: user }),
				(error) => error.statusCode === 403 && /identity-provider principals/.test(error.message)
			);
		});
	});

	describe('operations', () => {
		const superUser = { username: 'admin', role: { permission: { super_user: true } } };
		const plainUser = { username: 'someone', role: { permission: { super_user: false } } };

		before(async () => {
			testUtils.preTestPrep();
			testUtils.setupTestDBPath();
			await testUtils.ensureSystemTables();
			await runStartup();
			resetProviderRegistry();
			startProviderRegistry();
			await databases.system.hdb_role.put({ id: APP_ROLE, role: APP_ROLE, permission: { super_user: false } });
		});

		after(async () => {
			for await (const row of databases.system.hdb_identity_provider.search([])) {
				await databases.system.hdb_identity_provider.delete(row.id);
			}
			await databases.system.hdb_role.delete(APP_ROLE);
			resetProviderRegistry();
		});

		it('are restricted to super_user', async () => {
			for (const op of [addIdentityProvider, listIdentityProviders, dropIdentityProvider]) {
				await assert.rejects(op({ operation: op.name, name: 'acme', hdb_user: plainUser }), (error) => {
					assert.strictEqual(error.statusCode, 403);
					return true;
				});
			}
		});

		it('validates before writing', async () => {
			await assert.rejects(
				addIdentityProvider({ name: 'acme', hdb_user: superUser, ...providerDefinition({ algorithms: ['HS256'] }) }),
				/not supported/
			);
			assert.ok(!(await databases.system.hdb_identity_provider.get('acme')));
		});

		it('refuses a provider that would accept the tokens another one already does', async () => {
			await addIdentityProvider({ name: 'acme', hdb_user: superUser, ...providerDefinition() });
			try {
				await assert.rejects(
					addIdentityProvider({ name: 'acme_too', hdb_user: superUser, ...providerDefinition() }),
					/'acme' already accepts tokens from .* for audience 'harper-app'/
				);
				await addIdentityProvider({
					name: 'acme_too',
					hdb_user: superUser,
					...providerDefinition({ audience: 'another-app' }),
				});
				await addIdentityProvider({ name: 'acme_off', hdb_user: superUser, ...providerDefinition({ enabled: false }) });
				// another issuer may use the same audience
				await addIdentityProvider({
					name: 'other_issuer',
					hdb_user: superUser,
					...providerDefinition({ issuer: 'https://other-issuer.example.com' }),
				});
			} finally {
				for (const name of ['acme', 'acme_too', 'acme_off', 'other_issuer'])
					await databases.system.hdb_identity_provider.delete(name);
			}
		});

		it('adds, lists and drops a provider, which every thread follows from the table', async () => {
			const result = await addIdentityProvider({
				name: 'acme',
				hdb_user: superUser,
				...providerDefinition({ roles: { default: APP_ROLE, claim: 'groups', map: { support: 'idp_not_there' } } }),
			});
			assert.match(result.message, /acme/);
			assert.match(result.warning, /idp_not_there' does not exist/);
			await waitFor(() => getIdentityProvider('acme')?.issuer === ISSUER, { message: 'registry never read the row' });

			const { providers } = await listIdentityProviders({ hdb_user: superUser });
			const listed = providers.find((provider) => provider.name === 'acme');
			assert.strictEqual(listed.issuer, ISSUER);
			assert.deepStrictEqual(listed.algorithms, ['RS256']);
			assert.match(listed.invalid_reason, /idp_not_there/);

			await dropIdentityProvider({ name: 'acme', hdb_user: superUser });
			await waitFor(() => getIdentityProvider('acme') === undefined, { message: 'registry kept a dropped row' });
			await assert.rejects(dropIdentityProvider({ name: 'acme', hdb_user: superUser }), (error) => {
				assert.strictEqual(error.statusCode, 404);
				return true;
			});
		});
		it('renews the trust epoch when it enables or re-adds a provider, and keeps it across an edit', async () => {
			const row = () => databases.system.hdb_identity_provider.get('acme');
			const revision = async () => normalizeProvider('acme', rowDefinition(await row())).revision;
			try {
				await addIdentityProvider({ name: 'acme', hdb_user: superUser, ...providerDefinition() });
				const first = (await row()).trustEpoch;
				const firstRevision = await revision();
				assert.strictEqual(typeof first, 'string');
				await addIdentityProvider({
					name: 'acme',
					hdb_user: superUser,
					description: 'edited',
					...providerDefinition(),
				});
				assert.strictEqual((await row()).trustEpoch, first, 'an edit while enabled keeps what it admitted');
				assert.strictEqual(await revision(), firstRevision);
				await addIdentityProvider({ name: 'acme', hdb_user: superUser, ...providerDefinition({ enabled: false }) });
				await addIdentityProvider({ name: 'acme', hdb_user: superUser, ...providerDefinition() });
				const reenabled = (await row()).trustEpoch;
				assert.notStrictEqual(reenabled, first);
				// an unchanged definition enabled again is a new revision, so what the old one admitted is not honored
				assert.notStrictEqual(await revision(), firstRevision);
				await dropIdentityProvider({ name: 'acme', hdb_user: superUser });
				await addIdentityProvider({ name: 'acme', hdb_user: superUser, ...providerDefinition() });
				assert.notStrictEqual((await row()).trustEpoch, reenabled);
			} finally {
				if (await row()) await dropIdentityProvider({ name: 'acme', hdb_user: superUser });
			}
		});
	});
});
