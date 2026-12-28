'use strict';

require('../testUtils.js').preTestPrep();
const assert = require('node:assert');
const { once } = require('node:events');
const { rmSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const Fastify = require('fastify');
const { httpServer, makeUwsHandler, registerFastifyInstance, universalHeaders } = require('#src/server/http');
const { adoptInjectedBaseRequest } = require('#src/server/serverHelpers/fastifyInjectContext');
const { Headers } = require('#src/server/serverHelpers/Headers');

let createUwsServer;
if (process.platform !== 'win32') {
	try {
		require('#src/native/lib/addon').loadAddon();
		({ createUwsServer } = require('#src/server/serverHelpers/uwsServer'));
	} catch {} // not built in this checkout
}

const OWN = ['theme=dark', 'lang=en'];
const SHARED = 'public, max-age=60';
const CREATED = { status: 201, sendsOwn: true };
class UnsizedBlob extends Blob {
	get size() {
		return undefined;
	}
	on() {}
}

class FailingBlob extends UnsizedBlob {
	constructor(error) {
		super();
		this.stream = () => new ReadableStream({ start: (controller) => controller.error(error) });
	}
}

function setsCookieItself({ _nodeResponse }) {
	_nodeResponse.setHeader('Set-Cookie', OWN);
	return { status: 201, headers: { 'Cache-Control': SHARED }, body: 'ok' };
}

/** What the application answers every request with, and the answer that reaches the client. */
function answers(server) {
	const headers = () => ({ 'set-cookie': OWN, 'access-control-expose-headers': 'X-Own', 'cache-control': SHARED });
	const webHeaders = () =>
		new globalThis.Headers([...OWN.map((cookie) => ['Set-Cookie', cookie]), ['Cache-Control', SHARED]]);
	const refused = { 'X-Own': 'a\nb' };
	const failure = (headers) => Object.assign(new Error('not now'), { statusCode: 409, headers });
	const failed = { status: 409, sendsOwn: server === 'Node' }; // uWebSockets sends no headers of an error
	return {
		'an object': [{ status: 201, headers: headers(), body: 'ok' }, CREATED],
		'Headers': [{ status: 201, headers: new Headers(headers()), body: 'ok' }, CREATED],
		'web Headers': [{ status: 201, headers: webHeaders(), body: 'ok' }, CREATED],
		'a Map': [
			{ status: 201, headers: new Map([...Object.entries(headers()), ['X-Own', '1'], ['x-own', '2']]), body: 'ok' },
			CREATED,
		],
		'no body': [{ status: 201, headers: headers() }, CREATED],
		'a stream': [() => ({ status: 201, headers: headers(), body: Readable.from(['ok']) }), CREATED],
		'a blob of unknown size': [{ status: 201, headers: headers(), body: new UnsizedBlob(['ok']) }, CREATED],
		'a blob that fails': [
			{ status: 201, headers: { 'set-cookie': 'replaced=1' }, body: new FailingBlob(failure(headers())) },
			{ status: 409, sendsOwn: true },
		],
		'a header that cannot be sent': [{ status: 201, headers: refused, body: 'ok' }, { status: 500 }],
		'an error': [failure(headers()), failed],
		'an error with a header that cannot be sent': [failure(refused), { status: 409 }],
		'a route of legacy Fastify': [{ status: -1 }, CREATED],
		'such a route and a header named `set`': [{ status: -1, headers: { set: '1' } }, CREATED],
		...(server === 'Node' && { 'a cookie set on the response of Node': [setsCookieItself, CREATED] }),
	};
}

/** As `request.login()` does. */
function startSession({ headers, _sessionHeaders }) {
	const id = headers.get('x-sign-in');
	if (!id) return;
	_sessionHeaders.headers = new Headers({
		'Set-Cookie': `hdb-session=${id}`,
		'Cache-Control': 'private',
		'Access-Control-Expose-Headers': 'X-Hdb-Session',
		'X-Hdb-Session': 'Secure',
	});
}

const SERVERS = {
	async Node(application, port, fastify) {
		const uws = process.env.HARPER_UWS_HTTP;
		delete process.env.HARPER_UWS_HTTP;
		const [server] = httpServer(application, { port, name: 'sessionHeaders' });
		httpServer(fastify.server, { port });
		if (uws !== undefined) process.env.HARPER_UWS_HTTP = uws;
		await once(server.listen(0, '127.0.0.1'), 'listening');
		return { server, address: { host: '127.0.0.1', port: server.address().port } };
	},
	async uWebSockets(application, port, fastify) {
		httpServer(application, { port, name: 'sessionHeaders' });
		registerFastifyInstance(port, fastify);
		const socketPath = join(tmpdir(), `uws-session-headers-${process.pid}.sock`);
		const server = await createUwsServer({ socketPath, handler: makeUwsHandler(port, false) });
		return { server, address: { socketPath } };
	},
};

let nextPort = 19740;
for (const [name, listen] of Object.entries(SERVERS)) {
	const available = name === 'Node' || createUwsServer;
	(available ? describe : describe.skip)(`the headers of a session on ${name}`, function () {
		this.timeout(10_000);
		const cases = answers(name);
		let server;
		let address;
		let fastify;
		let lastRequest;

		function application(request) {
			lastRequest = request;
			const [answer] = cases[request.headers.get('x-answer')] ?? [{ handlesHeaders: true, body: 'ok' }];
			if (answer.status !== -1) startSession(request);
			if (answer instanceof Error) throw answer;
			return typeof answer === 'function' ? answer(request) : answer;
		}

		before(async () => {
			fastify = Fastify();
			fastify.addHook('onRequest', async (request) => adoptInjectedBaseRequest(request.raw));
			fastify.get('/', (request, reply) => {
				startSession(request.raw.baseRequest); // as the `login` operation does
				const headers = { 'Set-Cookie': OWN, 'Access-Control-Expose-Headers': 'X-Own', 'Cache-Control': SHARED };
				reply.code(201).headers(headers).send('ok');
			});
			await fastify.ready();
			({ server, address } = await listen(application, nextPort++, fastify));
		});
		after(async () => {
			server?.close();
			if (address?.socketPath) rmSync(address.socketPath, { force: true });
			await fastify?.close();
		});

		async function send(headers) {
			const request = http.get({ ...address, agent: false, headers: { Host: 'example.com', ...headers } });
			const [response] = await once(request, 'response');
			let body = '';
			for await (const chunk of response.setEncoding('utf8')) body += chunk;
			return { status: response.statusCode, headers: response.headers, body };
		}

		if (name === 'Node') {
			it('stay out of a response that writes its own head, and count as sent', async () => {
				const { headers } = await send({ 'X-Sign-In': '1' });
				assert.strictEqual(headers['set-cookie'], undefined);
				assert.strictEqual(lastRequest._sessionHeaders.sent, true);
			});

			it('join the headers configured for every response on an error', async () => {
				const configured = ['Cache-Control', 'no-store'];
				universalHeaders.push(configured);
				try {
					const { headers } = await send({
						'X-Answer': 'an error with a header that cannot be sent',
						'X-Sign-In': '1',
					});
					assert.strictEqual(headers['cache-control'], 'no-store, private');
					assert.deepStrictEqual(headers['set-cookie'], ['hdb-session=1']);
				} finally {
					universalHeaders.splice(universalHeaders.indexOf(configured), 1);
				}
			});
		}

		for (const [what, [, { status, sendsOwn }]] of Object.entries(cases)) {
			it(`reach only the browser that started it, with ${what}`, async () => {
				const own = sendsOwn ? OWN : [];
				for (const id of ['1', '2']) {
					const signedIn = await send({ 'X-Answer': what, 'X-Sign-In': id });
					assert.strictEqual(signedIn.status, status);
					assert.deepStrictEqual(signedIn.headers['set-cookie'], [...own, `hdb-session=${id}`]);
					assert.match(signedIn.headers['access-control-expose-headers'], /(^|, )X-Hdb-Session$/);
					assert.match(signedIn.headers['cache-control'], /(^|, )private$|^no-store$/);
					assert.strictEqual(signedIn.headers['x-hdb-session'], 'Secure');

					const visitor = await send({ 'X-Answer': what });
					assert.strictEqual(visitor.status, status);
					assert.deepStrictEqual(visitor.headers['set-cookie'] ?? [], own);
					assert.ok(!/Hdb/i.test(visitor.headers['access-control-expose-headers']));
					assert.strictEqual(visitor.headers['cache-control'], sendsOwn ? SHARED : undefined);
					assert.strictEqual(visitor.headers['x-hdb-session'], undefined);
					assert.strictEqual(visitor.headers['x-own'], signedIn.headers['x-own']);
					assert.strictEqual(visitor.body, signedIn.body);
				}
			});
		}
	});
}
