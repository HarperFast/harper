const assert = require('node:assert');
const indexMod = require('#src/components/mcp/index');
const {
	registerMcpProfile,
	operationsOriginGuardMiddleware,
	handleApplication,
	_resetApplicationStartedForTest,
	_setGetConfigObjForTest,
	_restoreGetConfigObj,
} = indexMod;
const { _setSessionTableForTest } = require('#src/components/mcp/session');
const { _resetApplicationInfoForTest } = require('#src/components/mcp/applicationInfo');
const { Readable } = require('node:stream');
const { Headers } = require('#src/server/serverHelpers/Headers');
const Fastify = require('fastify');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');

function makeHeaders(init) {
	const headers = new Headers();
	for (const [name, value] of Object.entries(init)) headers.set(name, value);
	return headers;
}

function makeFakeFastify() {
	const calls = [];
	function record(method) {
		return function (path, optsOrHandler, maybeHandler) {
			if (typeof optsOrHandler === 'function') {
				calls.push({ method, path, options: undefined, handler: optsOrHandler });
			} else {
				calls.push({ method, path, options: optsOrHandler, handler: maybeHandler });
			}
		};
	}
	return {
		calls,
		post: record('post'),
		get: record('get'),
		delete: record('delete'),
	};
}

function makeFakeScope() {
	const calls = [];
	return {
		calls,
		server: {
			http(handler, options) {
				calls.push({ handler, options });
			},
		},
	};
}

function makeFakeTable() {
	return {
		async put() {},
		async get() {
			return undefined;
		},
		async delete() {},
	};
}

describe('components/mcp/index', () => {
	beforeEach(() => _setSessionTableForTest(makeFakeTable()));
	afterEach(() => {
		_setSessionTableForTest(undefined);
		_resetApplicationStartedForTest();
		_resetApplicationInfoForTest();
	});

	describe('registerMcpProfile (operations side, Fastify)', () => {
		it('does nothing when the mcp config block is absent', () => {
			const host = makeFakeFastify();
			registerMcpProfile({ profile: 'operations', host, config: {} });
			assert.equal(host.calls.length, 0);
		});

		it('does nothing when the profile sub-block is absent under mcp', () => {
			const host = makeFakeFastify();
			registerMcpProfile({
				profile: 'operations',
				host,
				config: { mcp: { application: { mountPath: '/x' } } },
			});
			assert.equal(host.calls.length, 0);
		});

		it('registers POST/GET/DELETE on /mcp when the operations profile block is present', () => {
			const host = makeFakeFastify();
			registerMcpProfile({ profile: 'operations', host, config: { mcp: { operations: {} } } });
			assert.equal(host.calls.length, 3);
			assert.deepEqual(
				host.calls.map((c) => c.method),
				['post', 'get', 'delete']
			);
			for (const call of host.calls) {
				assert.equal(call.path, '/mcp');
				assert.equal(typeof call.handler, 'function');
			}
		});

		it('registers on enabled: true (the env-var config form) and skips on enabled: false', () => {
			const on = makeFakeFastify();
			registerMcpProfile({ profile: 'operations', host: on, config: { mcp: { operations: { enabled: true } } } });
			assert.equal(on.calls.length, 3);
			const off = makeFakeFastify();
			registerMcpProfile({ profile: 'operations', host: off, config: { mcp: { operations: { enabled: false } } } });
			assert.equal(off.calls.length, 0);
		});

		it('honors a custom mountPath on all three methods', () => {
			const host = makeFakeFastify();
			registerMcpProfile({
				profile: 'operations',
				host,
				config: { mcp: { operations: { mountPath: '/agent' } } },
			});
			for (const call of host.calls) assert.equal(call.path, '/agent');
		});

		it('forwards routeOptions to every method registration, with the Origin guard first in onRequest', () => {
			const host = makeFakeFastify();
			const ownHook = () => {};
			registerMcpProfile({
				profile: 'operations',
				host,
				config: { mcp: { operations: {} } },
				routeOptions: { preValidation: ['fake-auth-handler'], onRequest: ownHook },
			});
			for (const call of host.calls) {
				assert.deepEqual(call.options.preValidation, ['fake-auth-handler']);
				assert.equal(call.options.onRequest.length, 2);
				assert.equal(call.options.onRequest[0].name, 'mcpOriginGuard');
				assert.equal(call.options.onRequest[1], ownHook);
			}
		});

		it('registers the Origin guard with no routeOptions too', () => {
			const host = makeFakeFastify();
			registerMcpProfile({ profile: 'operations', host, config: { mcp: { operations: {} } } });
			for (const call of host.calls) assert.equal(call.options.onRequest[0].name, 'mcpOriginGuard');
		});

		it('builds the HTTP-chain Origin guard for the configured operations mount, and none when the profile is off', () => {
			assert.equal(operationsOriginGuardMiddleware({}), undefined);
			assert.equal(operationsOriginGuardMiddleware({ mcp: { operations: { enabled: false } } }), undefined);
			const saved = [
				env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORS),
				env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORSACCESSLIST),
			];
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORS, true);
			env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORSACCESSLIST, ['https://ops.example.com']);
			try {
				const guard = operationsOriginGuardMiddleware({ mcp: { operations: { mountPath: '/agent' } } });
				const request = (pathname) => ({
					method: 'POST',
					pathname,
					headers: makeHeaders({ origin: 'https://evil.example.com' }),
				});
				assert.equal(guard(request('/agent'), () => 'next').status, 403);
				assert.equal(
					guard(request('/mcp'), () => 'next'),
					'next'
				);
			} finally {
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORS, saved[0]);
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORSACCESSLIST, saved[1]);
			}
		});

		describe('on a real Fastify instance (MCP 2025-11-25)', () => {
			let saved;
			beforeEach(() => {
				saved = [
					env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORS),
					env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORSACCESSLIST),
				];
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORS, true);
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORSACCESSLIST, ['https://ops.example.com']);
			});
			afterEach(() => {
				if (!saved) return;
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORS, saved[0]);
				env.setProperty(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_CORSACCESSLIST, saved[1]);
			});

			it('answers a refused Origin with 403 before preValidation authentication answers 401', async () => {
				const app = Fastify();
				let authCalls = 0;
				const rejectAll = async (request, reply) => {
					authCalls++;
					reply.code(401).send({ error: 'Login failed' });
					return reply;
				};
				registerMcpProfile({
					profile: 'operations',
					host: app,
					config: { mcp: { operations: {} } },
					routeOptions: { preValidation: [rejectAll] },
				});
				try {
					for (const method of ['POST', 'GET', 'DELETE']) {
						const refused = await app.inject({ method, url: '/mcp', headers: { origin: 'https://evil.example.com' } });
						assert.equal(refused.statusCode, 403, method);
						assert.deepEqual(refused.json(), { error: 'origin_not_allowed' });
					}
					assert.equal(authCalls, 0, 'authentication never ran for a refused Origin');
					const allowed = await app.inject({
						method: 'POST',
						url: '/mcp',
						headers: { origin: 'https://ops.example.com' },
					});
					assert.equal(allowed.statusCode, 401);
					assert.equal(authCalls, 1);
				} finally {
					await app.close();
				}
			});

			it('routes only the configured path, so the HTTP-chain guard matches what Fastify matches', async () => {
				const app = Fastify();
				const config = { mcp: { operations: { mountPath: '/t/:name/mcp' } } };
				registerMcpProfile({ profile: 'operations', host: app, config });
				const guard = operationsOriginGuardMiddleware(config);
				try {
					const origin = 'https://evil.example.com';
					for (const [url, status] of [
						['/t/:name/mcp', 403],
						['/t/acme/mcp', 404],
					]) {
						assert.equal((await app.inject({ method: 'POST', url, headers: { origin } })).statusCode, status, url);
						const chained = guard({ method: 'POST', pathname: url, headers: makeHeaders({ origin }) }, () => 404);
						assert.equal(chained.status ?? chained, status, `chain ${url}`);
					}
				} finally {
					await app.close();
				}
			});

			it('registers no route and no guard for a mount path with a wildcard or an optional marker', () => {
				for (const mountPath of ['/mcp/*', '/mcp/:x?']) {
					const host = makeFakeFastify();
					const config = { mcp: { operations: { mountPath } } };
					registerMcpProfile({ profile: 'operations', host, config });
					assert.deepEqual(host.calls, [], mountPath);
					assert.equal(operationsOriginGuardMiddleware(config), undefined, mountPath);
				}
			});
		});
	});

	describe('handleApplication (application side, Harper-HTTP)', () => {
		let configReturn;
		beforeEach(() => {
			_setGetConfigObjForTest(() => configReturn);
		});
		afterEach(() => {
			_restoreGetConfigObj();
		});

		it('does nothing when the mcp.application sub-block is absent', () => {
			configReturn = { mcp: { operations: {} } };
			const scope = makeFakeScope();
			handleApplication(scope);
			assert.equal(scope.calls.length, 0);
		});

		it('registers via scope.server.http when mcp.application is present, with a public server-card route (#4347)', () => {
			configReturn = { mcp: { application: {} } };
			const scope = makeFakeScope();
			handleApplication(scope);
			assert.equal(scope.calls.length, 3);
			assert.equal(scope.calls[0].options.urlPath, '/mcp');
			assert.equal(scope.calls[0].options.after, 'authentication');
			assert.equal(typeof scope.calls[0].handler, 'function');
			assert.deepEqual(
				scope.calls[1].options,
				{ urlPath: '/mcp/server-card' },
				'no authentication runs before the card'
			);
			assert.equal(typeof scope.calls[1].handler, 'function');
			assert.deepEqual(
				scope.calls[2].options,
				{ urlPath: '/mcp', name: 'mcp-origin', before: 'authentication' },
				'the Origin guard runs before authentication (MCP 2025-11-25)'
			);
		});

		it('the Origin guard answers a refused Origin with 403 and passes the rest on', () => {
			configReturn = { mcp: { application: {} } };
			const scope = makeFakeScope();
			handleApplication(scope);
			const guard = scope.calls[2].handler;
			const saved = [env.get(CONFIG_PARAMS.HTTP_CORS), env.get(CONFIG_PARAMS.HTTP_CORSACCESSLIST)];
			env.setProperty(CONFIG_PARAMS.HTTP_CORS, true);
			env.setProperty(CONFIG_PARAMS.HTTP_CORSACCESSLIST, ['https://app.example.com']);
			try {
				const from = (origin, extra = {}) => ({ method: 'POST', headers: makeHeaders({ origin }), ...extra });
				assert.equal(guard(from('https://evil.example.com'), () => 'next').status, 403);
				assert.equal(
					guard(from('https://app.example.com'), () => 'next'),
					'next'
				);
				assert.equal(
					guard(from('https://evil.example.com', { method: 'OPTIONS' }), () => 'next'),
					'next'
				);
				assert.equal(
					guard(from('https://evil.example.com', { isWebSocket: true }), () => 'next'),
					'next'
				);
			} finally {
				env.setProperty(CONFIG_PARAMS.HTTP_CORS, saved[0]);
				env.setProperty(CONFIG_PARAMS.HTTP_CORSACCESSLIST, saved[1]);
			}
		});

		it('registers on enabled: true and skips on enabled: false', () => {
			configReturn = { mcp: { application: { enabled: false } } };
			const off = makeFakeScope();
			handleApplication(off);
			assert.equal(off.calls.length, 0);
			configReturn = { mcp: { application: { enabled: true } } };
			const on = makeFakeScope();
			handleApplication(on);
			assert.equal(on.calls.length, 3);
		});

		it('honors a custom mountPath', () => {
			configReturn = { mcp: { application: { mountPath: '/agent' } } };
			const scope = makeFakeScope();
			handleApplication(scope);
			assert.equal(scope.calls[0].options.urlPath, '/agent');
			assert.equal(scope.calls[1].options.urlPath, '/agent/server-card');
		});

		it('is idempotent on repeated invocations', () => {
			configReturn = { mcp: { application: {} } };
			const scopeA = makeFakeScope();
			const scopeB = makeFakeScope();
			handleApplication(scopeA);
			handleApplication(scopeB);
			assert.equal(scopeA.calls.length, 3);
			assert.equal(scopeB.calls.length, 0);
		});

		it('does nothing when getConfigObj returns undefined', () => {
			configReturn = undefined;
			const scope = makeFakeScope();
			handleApplication(scope);
			assert.equal(scope.calls.length, 0);
		});

		describe('authentication (#4344)', () => {
			const PRM = 'https://app.example.com/.well-known/oauth-protected-resource/mcp';

			async function anonymousInitialize(authentication) {
				configReturn = { mcp: { application: { authentication } } };
				const scope = makeFakeScope();
				handleApplication(scope);
				return scope.calls[0].handler(
					{
						method: 'POST',
						headers: makeHeaders({ 'content-type': 'application/json', 'accept': 'application/json' }),
						body: Readable.from([
							Buffer.from(
								JSON.stringify({
									jsonrpc: '2.0',
									id: 1,
									method: 'initialize',
									params: { protocolVersion: '2025-06-18' },
								})
							),
						]),
					},
					async () => undefined
				);
			}

			it('requires a principal when authentication.required is true, naming the configured metadata', async () => {
				const result = await anonymousInitialize({ required: true, resourceMetadata: PRM });
				assert.equal(result.status, 401);
				assert.equal(result.headers.get('WWW-Authenticate'), `Bearer resource_metadata="${PRM}"`);
			});

			it('stays optional unless required is the boolean true', async () => {
				const result = await anonymousInitialize({ required: 'true', resourceMetadata: PRM });
				assert.equal(result.status, 200);
			});

			it('ignores a resourceMetadata that is not a header-safe absolute URL, and still requires a principal', async () => {
				const result = await anonymousInitialize({ required: true, resourceMetadata: 'https://x.example/"' });
				assert.equal(result.status, 401);
				assert.equal(result.headers.get('WWW-Authenticate'), 'Bearer realm="Harper"');
			});
		});

		describe('stateless (#4346) and instructions (#4362) from config', () => {
			async function initialize(stateless, instructions) {
				configReturn = { mcp: { application: { stateless, instructions } } };
				const scope = makeFakeScope();
				handleApplication(scope);
				const result = await scope.calls[0].handler(
					{
						method: 'POST',
						headers: makeHeaders({ 'content-type': 'application/json', 'accept': 'application/json' }),
						body: Readable.from([
							Buffer.from(
								JSON.stringify({
									jsonrpc: '2.0',
									id: 1,
									method: 'initialize',
									params: { protocolVersion: '2025-06-18' },
								})
							),
						]),
					},
					async () => undefined
				);
				_resetApplicationStartedForTest();
				return result;
			}

			it('mints no session id when stateless is the boolean true', async () => {
				const result = await initialize(true);
				assert.equal(result.status, 200);
				assert.equal(result.headers['Mcp-Session-Id'], undefined);
			});

			it('keeps sessions otherwise', async () => {
				for (const stateless of [undefined, false, 'true']) {
					const result = await initialize(stateless);
					assert.match(result.headers['Mcp-Session-Id'], /^[0-9a-f-]{36}$/, String(stateless));
				}
			});

			it('returns mcp.application.instructions on initialize, and omits them once unset (#4362)', async () => {
				const configured = await initialize(true, 'Use list_organizations first.');
				assert.equal(JSON.parse(configured.body).result.instructions, 'Use list_organizations first.');
				const unset = await initialize(true, undefined);
				assert.equal('instructions' in JSON.parse(unset.body).result, false);
			});
		});
	});
});
