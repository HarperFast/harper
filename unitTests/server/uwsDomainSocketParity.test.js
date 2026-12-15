'use strict';

// What server/http.ts gives a request that reaches it through a uWS-served Unix domain socket (the default
// for the per-worker mirror), compared with the Node server: the legacy Fastify delegation (harper#1752 2,
// #4326, #3886), static files (harper#1752 3) and server.upgrade() middleware (harper#1752 1). Each case
// runs the real handler http.ts builds, on a real uWS server bound to a temporary socket.

const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const WebSocket = require('ws');
const send = require('send');
const fastify = require('fastify');

const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { server } = require('#src/server/Server');
const { makeUwsHandler, registerFastifyInstance } = require('#src/server/http');
const { SERVERS, portServer } = require('#src/server/serverRegistry');
const { adoptInjectedBaseRequest } = require('#src/server/serverHelpers/fastifyInjectContext');
const { authorize } = require('#src/security/fastifyAuth');
const { waitFor } = require('../waitFor.js');

let createUwsServer;
let uwsAvailable = true;
try {
	require('@harperfast/uws');
	({ createUwsServer } = require('#src/server/serverHelpers/uwsServer'));
} catch {
	uwsAvailable = false;
}

// Ports server.http registers but nothing binds; not ones another unit test file registers.
const PORT = 19760;
const SECURE_PORT = 19761;
const FILE_SIZE = 8 * 1024 * 1024;

function socketPathFor(name) {
	const socketPath = path.join(os.tmpdir(), `harper-uws-parity-${process.pid}-${name}.sock`);
	if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
	return socketPath;
}

function request(socketPath, pathName, { method = 'GET', headers = {} } = {}) {
	return new Promise((resolve, reject) => {
		const req = http.request({ socketPath, method, path: pathName, headers, agent: false }, (response) => {
			const chunks = [];
			response.on('data', (chunk) => chunks.push(chunk));
			response.on('end', () =>
				resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) })
			);
			response.on('error', reject);
		});
		req.on('error', reject);
		req.end();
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
		uws = await createUwsServer({ socketPath, secure: true, handler: makeUwsHandler(PORT, false) });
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
		it('see the client address the socket reported, not light-my-request 127.0.0.1 (harper#1752)', async () => {
			const forwarded = await request(socketPath, '/legacy/ip', { headers: { 'x-forwarded-for': '203.0.113.9' } });
			assert.deepStrictEqual(JSON.parse(forwarded.body), { ip: '203.0.113.9' });
			// no address at all is no address, never loopback, which local authorization trusts
			const unknown = await request(socketPath, '/legacy/ip');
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
		});
	});

	describe('server.upgrade() middleware (harper#1752)', () => {
		let wsSocketPath, wsServer, connected;

		before(async () => {
			const unixDomainSockets = env.get(CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS);
			const domainSocketServer = env.get(CONFIG_PARAMS.HTTP_DOMAINSOCKETSERVER);
			env.setProperty(CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS, true);
			env.setProperty(CONFIG_PARAMS.HTTP_DOMAINSOCKETSERVER, 'uws');
			let httpServer;
			try {
				server.upgrade(
					(request, socket, head, next) => {
						if (request.headers['x-mode'] === 'throw') throw new Error('middleware failed');
						if (request.headers['x-mode'] === 'takeover') {
							// what an external WebSocket server (ws's handleUpgrade) writes, keeping the socket
							socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
							return;
						}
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
						connected = request.nodeRequest?.appToken;
						ws.send('welcome');
					},
					{ securePort: SECURE_PORT }
				);
			} finally {
				env.setProperty(CONFIG_PARAMS.TLS_UNIXDOMAINSOCKETS, unixDomainSockets);
				env.setProperty(CONFIG_PARAMS.HTTP_DOMAINSOCKETSERVER, domainSocketServer);
			}
			wsSocketPath = socketPathFor('ws');
			wsServer = await createUwsServer({ ...httpServer.udsMirrorUwsConfig, socketPath: wsSocketPath });
		});

		after(() => wsServer?.close());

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

		it('drops the connection, and opens no WebSocket, when the middleware throws or takes the connection over', async () => {
			connected = undefined;
			for (const mode of ['throw', 'takeover']) {
				const outcome = await handshake({ 'x-mode': mode, 'x-app-token': 'letmein' });
				assert.ok(outcome.error, `${mode}: ${JSON.stringify(outcome)}`);
			}
			assert.strictEqual(connected, undefined);
		});

		it('completes it once the middleware passes it on, with what the middleware set on the request', async () => {
			assert.deepStrictEqual(await handshake({ 'x-app-token': 'letmein' }), { message: 'welcome' });
			assert.strictEqual(connected, 'letmein');
		});
	});
});
