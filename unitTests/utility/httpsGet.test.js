'use strict';

const assert = require('node:assert');
const dnsPromises = require('node:dns/promises');
const {
	httpsGet,
	httpsSend,
	HttpsGetError,
	isDeniedAddress,
	readBoundedBody,
	redactUrl,
	targetOfUrl,
} = require('#src/utility/httpsGet');
const { AcquisitionScope } = require('#src/dataLayer/archiveSources/scope');
const { installTestTransport, startDouble } = require('../dataLayer/archiveSources/archiveSourceFixtures.cjs');

function newScope(ms = 10000) {
	return new AcquisitionScope({ deadline: Date.now() + ms, idleTimeoutMs: ms });
}

async function codeOf(promise) {
	try {
		const response = await promise;
		response.destroy();
		return `status ${response.statusCode}`;
	} catch (error) {
		assert.ok(error instanceof HttpsGetError, `${error?.stack}`);
		return error.transportCode ?? `status ${error.sourceStatus}`;
	}
}

describe('httpsGet', function () {
	this.timeout(30000);

	describe('isDeniedAddress', function () {
		it('denies loopback, link-local, metadata, unspecified, multicast, reserved and documentation addresses', function () {
			for (const address of [
				'127.0.0.1',
				'127.255.0.9',
				'0.0.0.0',
				'169.254.169.254',
				'224.0.0.1',
				'240.0.0.1',
				'255.255.255.255',
				'192.0.2.1',
				'198.18.0.1',
				'192.0.0.8',
				'::',
				'::1',
				'fe80::1',
				'ff02::1',
				'fd00:ec2::254',
				'2001:db8::1',
				'100::1',
				'3fff::1',
			]) {
				assert.strictEqual(isDeniedAddress(address), true, address);
				assert.strictEqual(isDeniedAddress(address, { allowPrivateNetworks: true }), true, address);
			}
		});

		it('denies an IPv6 form of a denied IPv4 address: mapped and NAT64', function () {
			for (const address of ['::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '64:ff9b::7f00:1']) {
				assert.strictEqual(isDeniedAddress(address, { allowPrivateNetworks: true }), true, address);
			}
			assert.strictEqual(isDeniedAddress('::ffff:8.8.8.8'), false);
			assert.strictEqual(isDeniedAddress('64:ff9b::808:808'), false);
		});

		it('denies private ranges unless allowed, but never a metadata address inside one', function () {
			for (const address of ['10.1.2.3', '172.16.0.1', '192.168.1.1', '100.64.0.1', 'fd12::1', '::ffff:10.0.0.1']) {
				assert.strictEqual(isDeniedAddress(address), true, address);
				assert.strictEqual(isDeniedAddress(address, { allowPrivateNetworks: true }), false, address);
			}
			assert.strictEqual(isDeniedAddress('100.100.100.200', { allowPrivateNetworks: true }), true);
		});

		it('admits public addresses and denies anything that is not an address', function () {
			for (const address of ['8.8.8.8', '52.216.1.1', '2606:4700::1111'])
				assert.strictEqual(isDeniedAddress(address), false);
			for (const value of ['', 'example.com', '1.2.3', '::g']) assert.strictEqual(isDeniedAddress(value), true);
		});
	});

	describe('redactUrl', function () {
		it('keeps only the origin and a short hash, dropping a bearer in the path or the query', function () {
			const url = 'https://store.example:8443/redeem/SECRET-TOKEN/data.tar.gz?X-Amz-Signature=SECRET-SIG';
			const redacted = redactUrl(url);
			assert.match(redacted, /^https:\/\/store\.example:8443 \(url [0-9a-f]{8}\)$/);
			assert.ok(!redacted.includes('SECRET'));
			assert.strictEqual(redactUrl(url), redacted);
			assert.notStrictEqual(redactUrl(url + 'x'), redacted);
		});
	});

	describe('targetOfUrl', function () {
		it('sends the path and query as written, dot segments and escapes included', function () {
			assert.deepStrictEqual(targetOfUrl('https://h.example/a/../b//c%2Fd?X-Sig=a%2Bb&y'), {
				hostname: 'h.example',
				port: undefined,
				path: '/a/../b//c%2Fd?X-Sig=a%2Bb&y',
			});
			assert.strictEqual(targetOfUrl('https://h.example?q=1').path, '/?q=1');
			assert.strictEqual(targetOfUrl('https://[::1]:9/x').hostname, '::1');
		});

		it('refuses http:, a user name, and characters Node would not send', function () {
			assert.throws(() => targetOfUrl('http://h.example/x'), { transportCode: 'NOT_HTTPS' });
			assert.throws(() => targetOfUrl('https://u:p@h.example/x'), { transportCode: 'URL_USERINFO' });
			assert.throws(() => targetOfUrl('https://h.example/a b'), { transportCode: 'INVALID_URL' });
			assert.throws(() => targetOfUrl('not a url'), { transportCode: 'INVALID_URL' });
		});
	});

	describe('over TLS', function () {
		let double;
		let other;
		let restoreTransport;
		const routes = new Map();

		before(async function () {
			const handler = (req, res) => {
				const route = routes.get(req.url.split('?')[0]);
				if (route) return route(req, res);
				res.writeHead(404).end();
			};
			double = await startDouble(handler, { requestCert: true });
			other = await startDouble(handler);
		});

		beforeEach(function () {
			routes.clear();
			double.state.requests.length = 0;
			double.state.connections = 0;
			other.state.requests.length = 0;
			other.state.connections = 0;
			restoreTransport = installTestTransport({ ports: [double.port, other.port] });
		});

		afterEach(function () {
			restoreTransport?.();
		});

		after(async function () {
			await double?.close();
			await other?.close();
		});

		it('reads the body from the admitted address, sending the path as written and no client certificate', async function () {
			routes.set('/a/../b', (req, res) => res.end('archive bytes'));
			const scope = newScope();
			const response = await httpsGet(
				{ hostname: 'archive.test.invalid', port: double.port, path: '/a/../b?sig=x%2By' },
				{ scope, allowPrivateNetworks: false }
			);
			assert.strictEqual(response.statusCode, 200);
			assert.strictEqual((await readBoundedBody(response)).toString(), 'archive bytes');
			await scope.settle();
			const [request] = double.state.requests;
			assert.strictEqual(request.url, '/a/../b?sig=x%2By');
			assert.strictEqual(request.headers.host, `archive.test.invalid:${double.port}`);
			assert.strictEqual(request.clientCertificate, false);
		});

		it('refuses a loopback IP literal, or a name that resolves to one, before connecting', async function () {
			restoreTransport();
			restoreTransport = installTestTransport({ ports: [] });
			for (const hostname of ['127.0.0.1', 'archive.test.invalid']) {
				const before = double.state.tcpConnections ?? 0;
				assert.strictEqual(
					await codeOf(
						httpsGet({ hostname, port: double.port, path: '/' }, { scope: newScope(), allowPrivateNetworks: true })
					),
					'ADDRESS_DENIED'
				);
				assert.strictEqual(double.state.tcpConnections ?? 0, before);
			}
			assert.strictEqual(
				await codeOf(
					httpsGet(
						{ hostname: '::ffff:127.0.0.1', port: double.port, path: '/' },
						{ scope: newScope(), allowPrivateNetworks: true }
					)
				),
				'ADDRESS_DENIED'
			);
		});

		it('refuses a name whose answers include a denied address, whatever answers first', async function () {
			const lookup = dnsPromises.lookup;
			dnsPromises.lookup = async () => [
				{ address: '8.8.8.8', family: 4 },
				{ address: '127.0.0.1', family: 4 },
			];
			try {
				assert.strictEqual(
					await codeOf(
						httpsGet({ hostname: 'rebinding.example', path: '/' }, { scope: newScope(), allowPrivateNetworks: false })
					),
					'ADDRESS_DENIED'
				);
			} finally {
				dnsPromises.lookup = lookup;
			}
		});

		it('refuses a private address unless private networks are allowed', async function () {
			restoreTransport();
			restoreTransport = installTestTransport({ ports: [], extraHosts: { 'private.test.invalid': '10.255.255.1' } });
			assert.strictEqual(
				await codeOf(
					httpsGet({ hostname: 'private.test.invalid', path: '/' }, { scope: newScope(), allowPrivateNetworks: false })
				),
				'ADDRESS_DENIED'
			);
			const scope = newScope(300);
			// admitted, so it dials: whatever then stops it, it is not the policy
			assert.notStrictEqual(
				await codeOf(httpsGet({ hostname: 'private.test.invalid', path: '/' }, { scope, allowPrivateNetworks: true })),
				'ADDRESS_DENIED'
			);
			await scope.settle();
		});

		it('follows a redirect to https: only when asked, re-checking it, and carries no header across it', async function () {
			routes.set('/start', (req, res) =>
				res.writeHead(302, { location: `https://other.test.invalid:${other.port}/final` }).end()
			);
			routes.set('/final', (req, res) => res.end('moved'));
			const signed = await httpsGet(
				{ hostname: 'archive.test.invalid', port: double.port, path: '/start', headers: { authorization: 'SECRET' } },
				{ scope: newScope(), allowPrivateNetworks: false }
			);
			assert.strictEqual(signed.statusCode, 302);
			signed.destroy();
			assert.strictEqual(other.state.requests.length, 0, 'a signed request never reaches the second origin');

			const scope = newScope();
			const followed = await httpsGet(
				{ hostname: 'archive.test.invalid', port: double.port, path: '/start' },
				{ scope, allowPrivateNetworks: false, followRedirects: true }
			);
			assert.strictEqual((await readBoundedBody(followed)).toString(), 'moved');
			await scope.settle();
			assert.strictEqual(other.state.requests[0].headers.authorization, undefined);
		});

		it('refuses a redirect to http:, to a denied address, and past five hops', async function () {
			routes.set('/to-http', (req, res) => res.writeHead(301, { location: 'http://archive.test.invalid/x' }).end());
			routes.set('/to-loopback', (req, res) => res.writeHead(307, { location: 'https://127.0.0.1:1/x' }).end());
			routes.set('/loop', (req, res) => res.writeHead(302, { location: '/loop' }).end());
			for (const [path, code] of [
				['/to-http', 'NOT_HTTPS'],
				['/to-loopback', 'ADDRESS_DENIED'],
				['/loop', 'TOO_MANY_REDIRECTS'],
			]) {
				const scope = newScope();
				assert.strictEqual(
					await codeOf(
						httpsGet(
							{ hostname: 'archive.test.invalid', port: double.port, path },
							{ scope, allowPrivateNetworks: false, followRedirects: true }
						)
					),
					code,
					path
				);
				await scope.settle();
			}
			assert.strictEqual(double.state.requests.filter(({ url }) => url === '/loop').length, 6);
		});

		it('fails at the deadline a server that accepts TLS and never answers, and tears the socket down', async function () {
			routes.set('/stall', () => {});
			const scope = newScope(300);
			assert.strictEqual(
				await codeOf(
					httpsGet(
						{ hostname: 'archive.test.invalid', port: double.port, path: '/stall' },
						{ scope, allowPrivateNetworks: false }
					)
				),
				'DEADLINE'
			);
			await scope.settle();
		});

		it('sends a body with its length under the same address policy, reporting progress as the peer takes it', async function () {
			const body = Buffer.alloc(3 * 256 * 1024 + 17, 'b');
			let received;
			routes.set('/put', (req, res) => {
				const chunks = [];
				req.on('data', (chunk) => chunks.push(chunk));
				req.on('end', () => {
					received = Buffer.concat(chunks);
					res.writeHead(201).end();
				});
			});
			const scope = newScope();
			const progress = [];
			const response = await httpsSend(
				{
					hostname: 'archive.test.invalid',
					port: double.port,
					path: '/put?comp=block',
					method: 'PUT',
					headers: { 'x-test': '1' },
					body,
				},
				{ scope, allowPrivateNetworks: false, onBodyProgress: (bytes) => progress.push(bytes) }
			);
			assert.strictEqual(response.statusCode, 201);
			response.resume();
			await scope.settle();
			assert.ok(received.equals(body));
			const [request] = double.state.requests;
			assert.strictEqual(request.method, 'PUT');
			assert.strictEqual(request.headers['content-length'], String(body.length));
			assert.strictEqual(request.headers['transfer-encoding'], undefined);
			assert.strictEqual(request.headers['x-test'], '1');
			assert.strictEqual(request.clientCertificate, false);
			assert.deepStrictEqual(progress, [262144, 262144, 262144, 17]);

			restoreTransport();
			restoreTransport = installTestTransport({ ports: [] });
			const before = double.state.connections;
			assert.strictEqual(
				await codeOf(
					httpsSend(
						{ hostname: 'archive.test.invalid', port: double.port, path: '/put', method: 'PUT', body },
						{ scope: newScope(), allowPrivateNetworks: true }
					)
				),
				'ADDRESS_DENIED'
			);
			assert.strictEqual(double.state.connections, before);
		});

		it('ends a body the peer stopped reading when the idle window closes, and one it refused early with its status', async function () {
			routes.set('/stalled-read', (req) => req.pause());
			const stalled = new AcquisitionScope({ deadline: Date.now() + 20000, idleTimeoutMs: 300 });
			let progressed = 0;
			const code = await codeOf(
				httpsSend(
					{
						hostname: 'archive.test.invalid',
						port: double.port,
						path: '/stalled-read',
						method: 'PUT',
						body: Buffer.alloc(64 * 1024 * 1024),
					},
					{
						scope: stalled,
						allowPrivateNetworks: false,
						onBodyProgress: () => {
							progressed++;
							stalled.touch();
						},
					}
				)
			);
			await stalled.settle();
			assert.strictEqual(code, 'IDLE_TIMEOUT');
			assert.ok(progressed < 256, 'the whole body was not buffered as sent');

			routes.set('/refuse', (req, res) => res.writeHead(403, { connection: 'close' }).end());
			const scope = newScope();
			const response = await httpsSend(
				{
					hostname: 'archive.test.invalid',
					port: double.port,
					path: '/refuse',
					method: 'PUT',
					body: Buffer.alloc(8 * 1024 * 1024),
				},
				{ scope, allowPrivateNetworks: false }
			).catch((error) => error);
			await scope.settle();
			// the store's answer, or the reset its early close causes: never a hang
			assert.ok(response.statusCode === 403 || response instanceof HttpsGetError, String(response));
		});

		it('returns a success only once the whole body was handed over, however early the peer answers', async function () {
			const body = Buffer.alloc(8 * 1024 * 1024, 'e');
			// answers on the headers, then reads the body slowly
			routes.set('/early', (req, res) => {
				res.writeHead(201);
				res.flushHeaders();
				req.on('data', () => {
					req.pause();
					setTimeout(() => req.resume(), 1);
				});
				req.on('end', () => res.end());
			});
			const scope = newScope();
			let written = 0;
			const response = await httpsSend(
				{ hostname: 'archive.test.invalid', port: double.port, path: '/early', method: 'PUT', body },
				{ scope, allowPrivateNetworks: false, onBodyProgress: (bytes) => (written += bytes) }
			);
			assert.strictEqual(response.statusCode, 201);
			assert.strictEqual(written, body.length, 'the caller may reuse its buffer now');
			response.resume();
			await scope.settle();

			// answers a success and hangs up without reading: not a success
			routes.set('/early-close', (req, res) => {
				res.writeHead(201, { connection: 'close' });
				res.end(() => req.socket.destroy());
			});
			const closed = newScope();
			const code = await codeOf(
				httpsSend(
					{ hostname: 'archive.test.invalid', port: double.port, path: '/early-close', method: 'PUT', body },
					{ scope: closed, allowPrivateNetworks: false }
				)
			);
			await closed.settle();
			assert.doesNotMatch(code, /^status/, code);
		});

		it('reads at most 64 KiB of an endless error body', async function () {
			routes.set('/endless', (req, res) => {
				res.writeHead(500);
				const chunk = Buffer.alloc(16384, 'x');
				const write = () => {
					while (res.write(chunk));
					res.once('drain', write);
				};
				write();
			});
			const scope = newScope();
			const response = await httpsGet(
				{ hostname: 'archive.test.invalid', port: double.port, path: '/endless' },
				{ scope, allowPrivateNetworks: false }
			);
			assert.strictEqual((await readBoundedBody(response)).length, 64 * 1024);
			assert.ok(response.destroyed);
			await scope.settle();
		});
	});
});
