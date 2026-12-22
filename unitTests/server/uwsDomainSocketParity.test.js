'use strict';

// What server/http.ts gives a request that reaches it through a uWS-served Unix domain socket (the default
// for the per-worker mirror), compared with the Node server: the legacy Fastify delegation (harper#1752 2,
// #4326, #3886) and static files (harper#1752 3), each through the real handler http.ts builds on a real uWS
// server bound to a temporary socket; and server.upgrade() middleware (harper#1752 1), which keeps its port's
// mirror on the Node server, where it runs before the handshake.

const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const WebSocket = require('ws');
const send = require('send');
const onFinished = require('on-finished');
const fastify = require('fastify');

const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { server } = require('#src/server/Server');
const { makeUwsHandler, registerFastifyInstance } = require('#src/server/http');
const { listenOnUwsServer } = require('#src/server/threads/threadServer');
const { SERVERS, portServer } = require('#src/server/serverRegistry');
const { adoptInjectedBaseRequest } = require('#src/server/serverHelpers/fastifyInjectContext');
const { authorize } = require('#src/security/fastifyAuth');
const { waitFor } = require('../waitFor.js');
const { CA_DER, CLIENT_DER, buildV2Header, tlv } = require('./serverHelpers/fixtures/proxyHeaders.js');

let createUwsServer;
let uwsAvailable = false;
// Windows mirrors stay on Node whether or not the addon loads.
if (process.platform !== 'win32') {
	try {
		require('#src/native/lib/addon').loadAddon();
		({ createUwsServer } = require('#src/server/serverHelpers/uwsServer'));
		uwsAvailable = true;
	} catch {}
}

// Ports server.http registers but nothing binds; not ones another unit test file registers.
const PORT = 19760;
const SECURE_PORT = 19761;
const MTLS_PORT = 19762;
const SLOW_UPLOAD_PORT = 19763;
const PROXY_V1 = Buffer.from('PROXY TCP4 203.0.113.9 10.0.0.1 40000 443\r\n');
const FILE_SIZE = 8 * 1024 * 1024;
/** A Blob still being written: its size is not known yet. */
class UnsizedBlob extends Blob {
	get size() {
		return 0;
	}
}

/** One that fails before its first byte, as a blob still pending replication can. */
class UnsizedFailingBlob extends UnsizedBlob {
	stream() {
		const error = new Error('blob not yet available');
		error.statusCode = 503;
		return new ReadableStream({
			pull(controller) {
				controller.error(error);
			},
		});
	}
}

let cancelledReaders = 0;
/** An unsized Blob that never ends, and counts the readers cancelled on it. */
class TrackedUnsizedBlob extends UnsizedBlob {
	stream() {
		return new ReadableStream({
			pull(controller) {
				controller.enqueue(new Uint8Array(64 * 1024));
				return new Promise((resolve) => setTimeout(resolve, 10));
			},
			cancel() {
				cancelledReaders++;
			},
		});
	}
}

// past the 64 KiB PassThrough a static response's head and body go through
const BODY_WITHOUT_FILE = Buffer.alloc(200 * 1024, 'r');

/** A Blob that can only be streamed: reading it whole is what the uWS mirror must not do. */
class StreamOnlyBlob extends Blob {
	arrayBuffer() {
		return Promise.reject(new Error('read whole'));
	}
	bytes() {
		return Promise.reject(new Error('read whole'));
	}
}

function socketPathFor(name) {
	const socketPath = path.join(os.tmpdir(), `harper-uws-parity-${process.pid}-${name}.sock`);
	if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
	return socketPath;
}

/** `proxy`: a PROXY protocol header to begin the connection with, as a fronting proxy does */
function request(socketPath, pathName, { method = 'GET', headers = {}, body, proxy } = {}) {
	return new Promise((resolve, reject) => {
		const createConnection = proxy
			? () => {
					const socket = net.connect(socketPath);
					socket.write(proxy);
					return socket;
				}
			: undefined;
		const req = http.request(
			// an agent ignores createConnection
			{ socketPath, method, path: pathName, headers, agent: proxy ? undefined : false, createConnection },
			(response) => {
				const chunks = [];
				response.on('data', (chunk) => chunks.push(chunk));
				response.on('end', () =>
					resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) })
				);
				response.on('error', reject);
			}
		);
		req.on('error', reject);
		req.end(body);
	});
}

/** The response head as bytes arrived, for framing checks the http client would refuse to parse. */
function rawHead(socketPath, pathName) {
	return new Promise((resolve, reject) => {
		const socket = net.connect(socketPath, () =>
			socket.write(`GET ${pathName} HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n`)
		);
		let received = '';
		socket.setEncoding('latin1');
		socket.on('data', (chunk) => {
			received += chunk;
			const headEnd = received.indexOf('\r\n\r\n');
			if (headEnd !== -1) {
				socket.destroy();
				resolve(received.slice(0, headEnd));
			}
		});
		socket.on('error', reject);
	});
}

(uwsAvailable ? describe : describe.skip)('uWS-served Unix domain socket: parity with the Node server', function () {
	this.timeout(20000);
	let savedServers, savedPortServer, directory, fileContent, socketPath, uws, app;
	let fileStreams = [];

	before(async () => {
		savedServers = { ...SERVERS };
		savedPortServer = new Map(portServer);
		directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harper-uws-parity-'));
		fileContent = crypto.randomBytes(FILE_SIZE);
		fs.writeFileSync(path.join(directory, 'large.bin'), fileContent);

		server.http(
			(request, next) => {
				if (request.pathname.startsWith('/static/')) {
					// send reads conditional and Range fields by name, so it gets them as a plain object
					const stream = send(
						{ headers: request.headers.asObject, method: request.method },
						request.pathname.slice('/static/'.length),
						{ root: directory }
					);
					stream.on('stream', (fileStream) => fileStreams.push(fileStream));
					return { handlesHeaders: true, body: stream };
				}
				if (request.pathname === '/node-adapter') {
					return request.withNodeAdapter((req, res) => {
						const chunks = [];
						req.on('data', (chunk) => chunks.push(chunk));
						const finishedBeforeBody = onFinished.isFinished(req);
						// what Express's finalhandler does: listen for the request to finish while its body is open
						let finishedCallback = false;
						onFinished(req, () => (finishedCallback = true));
						const listenedWhileOpen = !finishedCallback;
						req.on('end', () => {
							res.setHeader('Content-Type', 'application/json');
							res.end(
								JSON.stringify({
									method: req.method,
									url: req.url,
									probe: req.headers['x-probe'],
									httpVersion: req.httpVersion,
									remoteAddress: req.socket.remoteAddress,
									body: Buffer.concat(chunks).toString(),
									finishedBeforeBody,
									finishedAfterBody: onFinished.isFinished(req),
									listenedWhileOpen,
								})
							);
						});
					});
				}
				if (request.pathname === '/sent-without-file') {
					// what send does for a redirect: the whole body in one end(), and no file stream
					const sendStream = new EventEmitter();
					sendStream.pipe = (response) => {
						response.statusCode = 301;
						response.setHeader('Location', '/elsewhere/');
						response.setHeader('Content-Length', String(BODY_WITHOUT_FILE.length));
						response.end(BODY_WITHOUT_FILE);
						return response;
					};
					return { handlesHeaders: true, body: sendStream };
				}
				if (request.pathname === '/blob-failing') return { status: 200, body: new UnsizedFailingBlob([]) };
				if (request.pathname === '/blob-unsized-tracked') return { status: 200, body: new TrackedUnsizedBlob() };
				if (request.pathname === '/blob-unsized') return { status: 200, body: new UnsizedBlob([fileContent]) };
				if (request.pathname === '/blob') return { status: 200, body: new StreamOnlyBlob([fileContent]) };
				if (request.pathname.startsWith('/as-user/')) request.user = { username: 'chain-user' };
				return next(request);
			},
			{ port: PORT, name: 'uwsParity' }
		);

		app = fastify();
		app.addHook('onRequest', (request, _reply, done) => {
			adoptInjectedBaseRequest(request.raw);
			done();
		});
		app.get('/legacy/ip', (request) => ({ ip: request.ip ?? null }));
		app.get('/legacy/nested-probe', (request) => ({ base: Boolean(request.raw.baseRequest) }));
		app.get('/as-user/legacy/whoami', { preValidation: authorize }, async (request) => ({
			user: request.raw.user?.username,
			base: Boolean(request.raw.baseRequest),
			nested: (await app.inject('/legacy/nested-probe')).json(),
		}));
		app.get('/legacy/stream', (_request, reply) => {
			reply.type('text/plain').send(Readable.from(['one ', 'two ', 'three']));
		});
		app.get('/legacy/sse', (_request, reply) => {
			reply.type('text/event-stream').send(Readable.from(['data: one\n\n', 'data: two\n\n']));
		});
		await app.ready();
		registerFastifyInstance(PORT, app);

		socketPath = socketPathFor('http');
		uws = await createUwsServer({
			socketPath,
			secure: true,
			proxyProtocol: true,
			handler: makeUwsHandler(PORT, false),
		});
	});

	after(() => {
		uws?.close();
		app?.close();
		for (const key of Object.keys(SERVERS)) delete SERVERS[key];
		Object.assign(SERVERS, savedServers);
		portServer.clear();
		for (const [key, value] of savedPortServer) portServer.set(key, value);
		fs.rmSync(directory, { recursive: true, force: true });
		for (const name of ['http', 'ws']) fs.rmSync(socketPathFor(name), { force: true });
	});

	describe('legacy Fastify routes', () => {
		it('see the client address the PROXY header declared, not light-my-request 127.0.0.1 (harper#1752)', async () => {
			const forwarded = await request(socketPath, '/legacy/ip', { proxy: PROXY_V1 });
			assert.deepStrictEqual(JSON.parse(forwarded.body), { ip: '203.0.113.9' });
			// no address at all is no address, never loopback, which local authorization trusts
			const unknown = await request(socketPath, '/legacy/ip', { headers: { 'x-forwarded-for': '127.0.0.1' } });
			assert.deepStrictEqual(JSON.parse(unknown.body), { ip: null });
		});

		it("authorize with Harper's resolved user, not credentials re-checked against hdb_user (harper#4326)", async () => {
			const response = await request(socketPath, '/as-user/legacy/whoami', {
				headers: { authorization: 'Basic ' + Buffer.from('nobody:wrong').toString('base64') },
			});
			assert.strictEqual(response.status, 200, response.body.toString());
			const body = JSON.parse(response.body);
			assert.strictEqual(body.user, 'chain-user');
			assert.strictEqual(body.base, true);
			// an inject made while handling it does not inherit its request or principal
			assert.deepStrictEqual(body.nested, { base: false });
		});

		it('frame a streamed body once: Content-Length or chunked, never both (harper#3886)', async () => {
			for (const route of ['/legacy/stream', '/legacy/sse']) {
				const head = await rawHead(socketPath, route);
				const framing = head.match(/\r\n(content-length|transfer-encoding):/gi) ?? [];
				assert.strictEqual(framing.length, 1, `${route}:\n${head}`);
			}
			const streamed = await request(socketPath, '/legacy/stream');
			assert.strictEqual(streamed.body.toString(), 'one two three');
		});
	});

	describe('static files', () => {
		beforeEach(() => (fileStreams = []));

		it('stream with backpressure, reading the file only as fast as the client takes it (harper#1752)', async () => {
			const socket = net.connect(socketPath, () =>
				socket.write('GET /static/large.bin HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n')
			);
			try {
				await new Promise((resolve, reject) => {
					socket.once('data', () => {
						socket.pause();
						resolve();
					});
					socket.on('error', reject);
				});
				// a non-event: with the client not reading, the file must not be read through
				await new Promise((resolve) => setTimeout(resolve, 300));
				assert.strictEqual(fileStreams.length, 1);
				assert.ok(fileStreams[0].bytesRead < FILE_SIZE / 2, `read ${fileStreams[0].bytesRead} of ${FILE_SIZE}`);
			} finally {
				socket.destroy();
			}
			// the client leaving closes the file
			await waitFor(() => fileStreams[0].destroyed, 5000);
		});

		it('keep their Content-Length and deliver every byte', async () => {
			const response = await request(socketPath, '/static/large.bin');
			assert.strictEqual(response.status, 200);
			assert.strictEqual(response.headers['content-length'], String(FILE_SIZE));
			assert.strictEqual(response.headers['transfer-encoding'], undefined);
			assert.ok(response.body.equals(fileContent));
		});

		it("keep send's 206, 304 and 416, and HEAD's length without a body", async () => {
			const range = await request(socketPath, '/static/large.bin', { headers: { range: 'bytes=10-19' } });
			assert.strictEqual(range.status, 206);
			assert.strictEqual(range.headers['content-range'], `bytes 10-19/${FILE_SIZE}`);
			assert.ok(range.body.equals(fileContent.subarray(10, 20)));

			const { headers } = await request(socketPath, '/static/large.bin', { method: 'HEAD' });
			assert.strictEqual(headers['content-length'], String(FILE_SIZE));
			const notModified = await request(socketPath, '/static/large.bin', {
				headers: { 'if-none-match': headers.etag },
			});
			assert.strictEqual(notModified.status, 304);
			assert.strictEqual(notModified.body.length, 0);

			const unsatisfiable = await request(socketPath, '/static/large.bin', {
				headers: { range: `bytes=${FILE_SIZE + 10}-` },
			});
			assert.strictEqual(unsatisfiable.status, 416);
			assert.strictEqual(unsatisfiable.headers['content-range'], `bytes */${FILE_SIZE}`);
		});

		it('answer a missing file as the Node mirror does, without naming its path', async () => {
			const missing = await request(socketPath, '/static/missing.bin');
			assert.strictEqual(missing.status, 404);
			assert.strictEqual(missing.headers['cache-control'], 'no-store');
			assert.ok(!missing.body.toString().includes(directory), missing.body.toString());
		});

		it('deliver a body send ends without a file, past the stream highWaterMark', async () => {
			const response = await request(socketPath, '/sent-without-file');
			assert.strictEqual(response.status, 301);
			assert.strictEqual(response.headers.location, '/elsewhere/');
			assert.ok(response.body.equals(BODY_WITHOUT_FILE), `received ${response.body.length} bytes`);
		});
	});

	describe('request.withNodeAdapter()', () => {
		it("gives Node middleware the request line, headers, body and the client's address", async () => {
			const response = await request(socketPath, '/node-adapter?q=1', {
				method: 'POST',
				headers: { 'x-probe': 'probed', 'content-type': 'text/plain' },
				body: 'uploaded body',
				proxy: PROXY_V1,
			});
			assert.strictEqual(response.status, 200);
			assert.deepStrictEqual(JSON.parse(response.body), {
				method: 'POST',
				url: '/node-adapter?q=1',
				probe: 'probed',
				httpVersion: '1.1',
				remoteAddress: '203.0.113.9',
				body: 'uploaded body',
				finishedBeforeBody: false,
				finishedAfterBody: true,
				listenedWhileOpen: true,
			});
		});
	});

	describe('Blob bodies', () => {
		it('stream with their size as Content-Length, never read whole', async () => {
			const response = await request(socketPath, '/blob');
			assert.strictEqual(response.status, 200);
			assert.strictEqual(response.headers['content-length'], String(FILE_SIZE));
			assert.ok(response.body.equals(fileContent));
			const head = await request(socketPath, '/blob', { method: 'HEAD' });
			assert.strictEqual(head.headers['content-length'], String(FILE_SIZE));
		});

		it('of unknown size stream every byte', async () => {
			const response = await request(socketPath, '/blob-unsized');
			assert.strictEqual(response.status, 200);
			assert.ok(response.body.equals(fileContent));
		});

		it('of unknown size that fail before their first byte answer with the error status, as on Node', async () => {
			const response = await request(socketPath, '/blob-failing');
			assert.strictEqual(response.status, 503);
			assert.strictEqual(response.headers['cache-control'], 'no-store');
			// not a message written for clients, so only its class and status, as pipeBeforeHeaders sends
			assert.strictEqual(response.body.toString(), 'Error: Service Unavailable');
		});

		it('of unknown size release their reader when the response does not read them', async () => {
			cancelledReaders = 0;
			const { headers } = await request(socketPath, '/blob-unsized-tracked', { method: 'HEAD' });
			assert.strictEqual(headers['content-length'], undefined);
			const socket = net.connect(socketPath, () =>
				socket.write('GET /blob-unsized-tracked HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n')
			);
			await new Promise((resolve) => socket.once('data', resolve));
			socket.destroy();
			await waitFor(() => cancelledReaders === 2, 5000);
		});
	});

	describe('server.upgrade() middleware (harper#1752)', () => {
		let wsSocketPath, mirror, connected;

		before(async () => {
			const unixDomainSockets = env.get(CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS);
			const domainSocketServer = env.get(CONFIG_PARAMS.HTTP_DOMAINSOCKETSERVER);
			env.setProperty(CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS, true);
			env.setProperty(CONFIG_PARAMS.HTTP_DOMAINSOCKETSERVER, 'uws');
			let httpServer;
			try {
				server.upgrade(
					(request, socket, head, next) => {
						if (request.headers['x-app-token'] !== 'letmein') {
							socket.write('HTTP/1.1 401 Unauthorized\r\nX-Refused-By: middleware\r\n\r\nno token');
							socket.destroy();
							return;
						}
						request.appToken = request.headers['x-app-token'];
						return next(request, socket, head);
					},
					{ securePort: SECURE_PORT, name: 'uwsParityUpgradeGate' }
				);
				[httpServer] = server.ws(
					(ws, request) => {
						connected = request._nodeRequest?.appToken;
						ws.send('welcome');
					},
					{ securePort: SECURE_PORT }
				);
			} finally {
				env.setProperty(CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS, unixDomainSockets);
				env.setProperty(CONFIG_PARAMS.HTTP_DOMAINSOCKETSERVER, domainSocketServer);
			}
			wsSocketPath = socketPathFor('ws');
			// the published path under the test root can be longer than a domain socket allows
			mirror = { ...httpServer.udsMirrorUwsConfig, socketPath: wsSocketPath };
			await listenOnUwsServer(wsSocketPath, mirror);
		});

		after(() => mirror?.fallbackServer.close());

		it("serves the port's mirror with the Node server, which runs the middleware", () => {
			assert.strictEqual(mirror.servedBy, 'node');
			assert.strictEqual(SERVERS[wsSocketPath], mirror.fallbackServer);
		});

		function handshake(headers) {
			return new Promise((resolve) => {
				const ws = new WebSocket(`ws+unix://${wsSocketPath}:/socket`, { headers });
				ws.on('message', (message) => {
					ws.close();
					resolve({ message: String(message) });
				});
				ws.on('unexpected-response', (_request, response) => {
					let body = '';
					response.on('data', (chunk) => (body += chunk));
					response.on('end', () =>
						resolve({ status: response.statusCode, refusedBy: response.headers['x-refused-by'], body })
					);
				});
				ws.on('error', (error) => resolve({ error: error.message }));
			});
		}

		it('refuses the handshake with the response the middleware wrote, before the WebSocket opens', async () => {
			connected = undefined;
			assert.deepStrictEqual(await handshake({}), { status: 401, refusedBy: 'middleware', body: 'no token' });
			assert.strictEqual(connected, undefined);
		});

		it('completes it once the middleware passes it on, with what the middleware set on the request', async () => {
			assert.deepStrictEqual(await handshake({ 'x-app-token': 'letmein' }), { message: 'welcome' });
			assert.strictEqual(connected, 'letmein');
		});
	});
	describe('PROXY protocol: the client a fronting proxy declares, on both mirrors', () => {
		const nodePath = socketPathFor('proxy-node');
		const uwsPath = socketPathFor('proxy-uws');
		let mirror, uwsMirror;
		const V1 = Buffer.from('PROXY TCP4 198.51.100.4 10.0.0.1 40000 443\r\n');
		const sslWithVersion = (verify) =>
			tlv(0x20, Buffer.concat([Buffer.from([0x03, 0, 0, 0, verify]), tlv(0x21, Buffer.from('TLSv1.3'))]));
		const v2 = (verify) =>
			buildV2Header({
				srcIp: [203, 0, 113, 7],
				srcPort: 51000,
				tlvs: [sslWithVersion(verify), tlv(0xe2, CLIENT_DER), tlv(0xe2, CA_DER)],
			});
		const identity = (request) => ({
			ip: request.ip ?? null,
			protocol: request.protocol,
			authorized: request.authorized,
			commonName: request.peerCertificate?.subject?.CN ?? null,
			tlsVersion: request.connectionInfo?.tls?.version ?? null,
			mtlsConfig: request.mtlsConfig ?? null,
		});

		before(async () => {
			const unixDomainSockets = env.get(CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS);
			const domainSocketServer = env.get(CONFIG_PARAMS.HTTP_DOMAINSOCKETSERVER);
			const mtls = env.get(CONFIG_PARAMS.HTTP_MTLS);
			env.setProperty(CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS, true);
			env.setProperty(CONFIG_PARAMS.HTTP_DOMAINSOCKETSERVER, 'uws');
			env.setProperty(CONFIG_PARAMS.HTTP_MTLS, { user: 'CN' });
			let httpServer;
			try {
				[httpServer] = server.http(
					(request, next) =>
						request.pathname === '/identity'
							? {
									status: 200,
									headers: { 'content-type': 'application/json' },
									body: JSON.stringify(identity(request)),
								}
							: next(request),
					{ securePort: MTLS_PORT }
				);
				server.ws((ws, request) => ws.send(JSON.stringify(identity(request))), { securePort: MTLS_PORT });
			} finally {
				env.setProperty(CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS, unixDomainSockets);
				env.setProperty(CONFIG_PARAMS.HTTP_DOMAINSOCKETSERVER, domainSocketServer);
				env.setProperty(CONFIG_PARAMS.HTTP_MTLS, mtls);
			}
			assert.strictEqual(httpServer.verifiesClientCerts, true);
			// bound directly: which server listenOnUwsServer picks is threadServerListenOnPorts.test.js's subject
			mirror = { ...httpServer.udsMirrorUwsConfig, socketPath: uwsPath };
			uwsMirror = await createUwsServer(mirror);
			await new Promise((resolve, reject) => {
				mirror.fallbackServer.once('error', reject);
				mirror.fallbackServer.listen(nodePath, resolve);
			});
		});

		after(() => {
			uwsMirror?.close();
			mirror?.fallbackServer.close();
			for (const socketPath of [nodePath, uwsPath]) fs.rmSync(socketPath, { force: true });
		});

		/** Sends `header`, then each request on the same connection, each after the last reply; the replies' bodies. */
		function overOneConnection(socketPath, header, requests) {
			return new Promise((resolve, reject) => {
				const socket = net.connect(socketPath);
				const bodies = [];
				let received = Buffer.alloc(0);
				const next = () => {
					if (bodies.length === requests.length) {
						socket.destroy();
						return resolve(bodies);
					}
					socket.write(requests[bodies.length]);
				};
				socket.on('data', (chunk) => {
					received = Buffer.concat([received, chunk]);
					const headEnd = received.indexOf('\r\n\r\n');
					if (headEnd === -1) return;
					const head = received.toString('latin1', 0, headEnd);
					const length = /content-length: (\d+)/i.exec(head);
					if (!length) return reject(new Error(`no Content-Length in ${head}`));
					const end = headEnd + 4 + +length[1];
					if (received.length < end) return;
					bodies.push(JSON.parse(received.toString('utf8', headEnd + 4, end)));
					received = received.subarray(end);
					next();
				});
				socket.on('error', reject);
				socket.on('close', () => bodies.length < requests.length && reject(new Error('closed early')));
				socket.on('connect', () => {
					if (header) socket.write(header);
					next();
				});
			});
		}
		const get = (headers = '') => `GET /identity HTTP/1.1\r\nHost: h\r\n${headers}\r\n`;

		/** The same exchange on each mirror: both must see the same client. */
		async function onBoth(header, requests) {
			const [node, uws] = await Promise.all([
				overOneConnection(nodePath, header, requests),
				overOneConnection(uwsPath, header, requests),
			]);
			assert.deepStrictEqual(uws, node);
			return uws;
		}

		it('mirrors the mTLS port with a uWS server that reads PROXY headers', () => {
			assert.strictEqual(mirror.proxyProtocol, true);
			assert.deepStrictEqual(mirror.mtlsConfig, { user: 'CN' });
		});

		it('takes the client address from a v1 header', async () => {
			const [seen] = await onBoth(V1, [get()]);
			assert.deepStrictEqual(seen, {
				ip: '198.51.100.4',
				protocol: 'http',
				authorized: false,
				commonName: null,
				tlsVersion: null,
				mtlsConfig: { user: 'CN' },
			});
		});

		it('authorizes a client certificate the proxy verified, with its TLS facts, on every request of the connection', async () => {
			const seen = await onBoth(v2(0), [get(), get()]);
			const expected = {
				ip: '203.0.113.7',
				protocol: 'https',
				authorized: true,
				commonName: 'test-client',
				tlsVersion: 'TLSv1.3',
				mtlsConfig: { user: 'CN' },
			};
			assert.deepStrictEqual(seen, [expected, expected]);
		});

		it('does not authorize a certificate the proxy did not verify', async () => {
			const [seen] = await onBoth(v2(1), [get()]);
			assert.strictEqual(seen.authorized, false);
			assert.strictEqual(seen.ip, '203.0.113.7');
		});

		it('has no client address without a header, whatever X-Forwarded-For says', async () => {
			const [seen] = await onBoth(undefined, [get('X-Forwarded-For: 127.0.0.1\r\n')]);
			assert.deepStrictEqual(seen, {
				ip: null,
				protocol: 'http',
				authorized: false,
				commonName: null,
				tlsVersion: null,
				mtlsConfig: { user: 'CN' },
			});
		});

		it('gives a WebSocket the client and certificate its connection declared', async () => {
			const upgrade =
				'GET /socket HTTP/1.1\r\nHost: h\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
				'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n';
			/** The first message the server sends after the handshake. */
			const firstMessage = (socketPath) =>
				new Promise((resolve, reject) => {
					const socket = net.connect(socketPath, () => socket.write(Buffer.concat([v2(0), Buffer.from(upgrade)])));
					let received = Buffer.alloc(0);
					socket.on('data', (chunk) => {
						received = Buffer.concat([received, chunk]);
						const headEnd = received.indexOf('\r\n\r\n');
						if (headEnd === -1) return;
						const frame = received.subarray(headEnd + 4);
						if (frame.length < 2) return;
						let length = frame[1] & 0x7f;
						let offset = 2;
						if (length === 126) {
							if (frame.length < 4) return;
							length = frame.readUInt16BE(2);
							offset = 4;
						}
						if (frame.length < offset + length) return;
						socket.destroy();
						resolve(JSON.parse(frame.toString('utf8', offset, offset + length)));
					});
					socket.on('error', reject);
				});
			const [node, uws] = await Promise.all([firstMessage(nodePath), firstMessage(uwsPath)]);
			assert.deepStrictEqual(uws, node);
			assert.strictEqual(uws.ip, '203.0.113.7');
			assert.strictEqual(uws.authorized, true);
			assert.strictEqual(uws.commonName, 'test-client');
		});
	});
	describe('slow uploads (harper#2454)', function () {
		this.timeout(60000);
		const uploadPath = socketPathFor('slow-upload');
		let mirror, uwsMirror;
		let slow, endless;

		/** Uploads `size` bytes at 1 KiB a second; the reply, and when the connection closed. */
		function upload(size) {
			return new Promise((resolve) => {
				const started = Date.now();
				const socket = net.connect(uploadPath);
				let reply = '';
				let sent = 0;
				let timer;
				socket.on('connect', () => {
					socket.write(`PUT /upload HTTP/1.1\r\nHost: h\r\nContent-Length: ${size}\r\n\r\n`);
					timer = setInterval(() => {
						const piece = Math.min(1024, size - sent);
						if (piece <= 0) return clearInterval(timer);
						socket.write(Buffer.alloc(piece, 'u'));
						sent += piece;
					}, 1000);
				});
				socket.on('data', (chunk) => {
					reply += chunk;
					if (/\r\n\r\n\d+$/.test(reply)) socket.destroy();
				});
				socket.on('error', () => {});
				socket.on('close', () => {
					clearInterval(timer);
					resolve({ reply, closedAfter: Date.now() - started });
				});
			});
		}

		before(async () => {
			const saved = [
				CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS,
				CONFIG_PARAMS.HTTP_DOMAINSOCKETSERVER,
				CONFIG_PARAMS.HTTP_TIMEOUT,
			].map((name) => [name, env.get(name)]);
			env.setProperty(CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS, true);
			env.setProperty(CONFIG_PARAMS.HTTP_DOMAINSOCKETSERVER, 'uws');
			env.setProperty(CONFIG_PARAMS.HTTP_TIMEOUT, 16000);
			let httpServer;
			try {
				[httpServer] = server.http(
					async (request, next) => {
						if (request.pathname !== '/upload') return next(request);
						let received = 0;
						for await (const chunk of request.body) received += chunk.length;
						return { status: 200, body: String(received) };
					},
					{ securePort: SLOW_UPLOAD_PORT }
				);
			} finally {
				for (const [name, value] of saved) env.setProperty(name, value);
			}
			mirror = { ...httpServer.udsMirrorUwsConfig, socketPath: uploadPath };
			uwsMirror = await createUwsServer(mirror);
			[slow, endless] = await Promise.all([upload(13 * 1024), upload(60 * 1024)]);
		});

		after(() => {
			uwsMirror?.close();
			fs.rmSync(uploadPath, { force: true });
		});

		it('takes the deadline the Node mirror takes from http.timeout', () => {
			assert.strictEqual(mirror.requestTimeout, 16000);
		});

		it('serves an upload slower than 16 KiB/s that ends within http.timeout', () => {
			assert.match(slow.reply, /^HTTP\/1\.1 200 OK[^]*\r\n\r\n13312$/);
		});

		it('closes an upload still arriving when http.timeout passes, and not before', () => {
			assert.strictEqual(endless.reply, '');
			assert.ok(endless.closedAfter >= 15500 && endless.closedAfter <= 22000, `closed after ${endless.closedAfter} ms`);
		});
	});
});
