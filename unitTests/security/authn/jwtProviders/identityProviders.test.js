'use strict';

const assert = require('node:assert');
const { generateKeyPairSync } = require('node:crypto');
const jwt = require('jsonwebtoken');
const testUtils = require('../../../testUtils.js');
const { waitFor } = require('../../../waitFor');
const { databases } = require('#src/resources/databases');
const { Headers } = require('#src/server/serverHelpers/Headers');
const { runStartup } = require('#src/utility/lifecycle');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const { clearJwksCache } = require('#src/security/authn/oidc/jwks');
const { normalizeProvider } = require('#src/security/authn/jwtProviders/providerConfig');
const {
	applyProviderRows,
	getIdentityProvider,
	hasIdentityProviders,
	resetProviderRegistry,
	startProviderRegistry,
} = require('#src/security/authn/jwtProviders/providerRegistry');
const {
	authenticateProviderToken,
	isProviderPrincipal,
	mappedRole,
} = require('#src/security/authn/jwtProviders/providerTokens');
const {
	addIdentityProvider,
	dropIdentityProvider,
	listIdentityProviders,
} = require('#src/security/authn/jwtProviders/providerOperations');
const { isRecordlessPrincipal } = require('#src/security/user');
const { isCredentialRejection } = require('#src/security/credentialRejection');
const { getDeferredCredentialRejection } = require('#src/security/deferredAuthentication');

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
			assert.strictEqual(user.authExpiresAt, jwt.decode(token).exp);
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

		it('verifies from the cached key set without another fetch', async () => {
			await verify(sign());
			await verify(sign({ sub: 'user-2' }));
			assert.deepStrictEqual(fetched, [JWKS_URI], 'the explicit jwksUri skips discovery and is fetched once');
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

			it('exchanges a provider token for a session that holds its principal', async () => {
				const token = sign({}, { expiresIn: 300 });
				const { response } = await authenticate(
					request({ 'authorization': `Bearer ${token}`, 'x-hdb-session': 'create' })
				);
				const cookie = sessionCookie(response);
				assert.ok(cookie, 'the exchange sets a session cookie');
				const sessionId = cookie.slice(cookie.indexOf('=') + 1);
				const stored = await databases.system.hdb_session.get(sessionId);
				assert.strictEqual(stored.identityPrincipal.provider, 'acme');
				assert.strictEqual(stored.user, undefined, 'never resolved by name');
				const { user } = await authenticate(request({ cookie }));
				assert.ok(isProviderPrincipal(user));
				assert.strictEqual(user.username, 'acme:user-1');
				assert.deepStrictEqual({ ...user.claims }, { tenant: 'org-9', email: 'a@example.com' });
				await databases.system.hdb_session.delete(sessionId);
			});

			it('treats a session past its token expiry as anonymous', async () => {
				const sessionId = 'idp-expired-session';
				await databases.system.hdb_session.put({
					id: sessionId,
					identityPrincipal: {
						_identityProvider: true,
						username: 'acme:user-1',
						provider: 'acme',
						id: 'user-1',
						roleId: APP_ROLE,
						claims: {},
						authExpiresAt: Math.floor(Date.now() / 1000) - 1,
					},
				});
				const { user } = await authenticate(request({ cookie: `example.com-hdb-session=${sessionId}` }));
				assert.strictEqual(user, undefined);
				await databases.system.hdb_session.delete(sessionId);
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
				assert.strictEqual((await databases.system.hdb_session.get(sessionId)).identityPrincipal, undefined);
				const { user } = await authenticate(request({ cookie }));
				assert.strictEqual(user, undefined);
				await databases.system.hdb_session.delete(sessionId);
			});

			it('never admits a provider token on the operations server', async () => {
				const req = request({ authorization: `Bearer ${sign()}` });
				req.isOperationsServer = true;
				const { user, response } = await authenticate(req);
				assert.strictEqual(user, undefined);
				assert.strictEqual(response.status, 401);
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

			async function connect({ username, password }) {
				const socket = { sends: [], handlers: {}, closes: 0, _socket: { remoteAddress: '127.0.0.1' } };
				socket.close = () => socket.closes++;
				socket.terminate = () => setImmediate(() => socket.handlers.close?.());
				socket.send = (message) => socket.sends.push(message);
				socket.on = (event, handler) => (socket.handlers[event] = handler);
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
							clientId: `idp-${++sequence}`,
							clean: true,
							username,
							password: password && Buffer.from(password),
						},
						{ protocolVersion: 5 }
					)
				);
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
				// exp lands on a whole second, so the connection lives at most two
				const client = await connect({ username: 'acme', password: sign({}, { expiresIn: 1 }) });
				assert.strictEqual(client.connack.reasonCode, 0);
				await waitFor(() => client.parse().find((packet) => packet.cmd === 'disconnect'), {
					timeout: 5000,
					message: 'no DISCONNECT at expiry',
				});
				assert.strictEqual(client.parse().find((packet) => packet.cmd === 'disconnect').reasonCode, 0xa0);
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
	});
});
