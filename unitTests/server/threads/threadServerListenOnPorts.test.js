'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { SERVERS } = require('#src/server/serverRegistry');
const { listenOnDomainSocket, listenOnPorts, listenOnUwsServer } = require('#src/server/threads/threadServer');
const { registerUdsCleanupPaths, cleanupUdsFiles } = require('#src/server/http');
const { getDomainSocketPathMaxBytes } = require('#src/utility/domainSocket');
const { waitFor } = require('../../waitFor.js');

/**
 * An overlong path is the only domain-socket bind failure that startup may tolerate. Node versions
 * differ on whether they reject or truncate such a path, so the classification itself is tested
 * directly. A missing parent reliably produces a filesystem error and verifies the real
 * listenOnPorts() batch rejects, preserving bin/run.ts's process.exit(1) startup path.
 */
describe('threadServer listenOnPorts — domain socket fail-soft', () => {
	const failingSocketPath = path.join(
		os.tmpdir(),
		`harper-1907-unit-test-${process.pid}`,
		'nonexistent-dir',
		'op.sock'
	);
	let failingServer;
	let listeningServer;
	const listeningSocketPath = path.join(os.tmpdir(), `harper-1907-listening-${process.pid}.sock`);

	after(() => {
		if (failingServer?.listening) failingServer.close();
		if (listeningServer?.listening) listeningServer.close();
		delete SERVERS[failingSocketPath];
	});

	it('skips only an overlong domain socket path', async () => {
		const overlongPath = '/' + 'a'.repeat(getDomainSocketPathMaxBytes());
		const overlongServer = net.createServer();
		const result = await listenOnDomainSocket(overlongPath, overlongServer);
		assert.strictEqual(result.failed, true);
		assert.strictEqual(overlongServer.listening, false);
	});

	it('skips a uWS mirror whose domain socket path is overlong', async () => {
		const overlongPath = '/' + 'a'.repeat(getDomainSocketPathMaxBytes());
		const result = await listenOnUwsServer(overlongPath, { socketPath: overlongPath, secure: true, handler() {} });
		assert.deepStrictEqual(result, { port: overlongPath, failed: true });
		assert.strictEqual(SERVERS[overlongPath], undefined);
	});

	it('reports a uWS mirror closed only once its response in flight is sent', async function () {
		try {
			require('#src/native/lib/addon').loadAddon();
		} catch {
			this.skip(); // Harper's native addon is not built or installed here
		}
		const socketPath = path.join(os.tmpdir(), `harper-uws-drain-${process.pid}.sock`);
		if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
		let release;
		const handler = () => new Promise((resolve) => (release = () => resolve({ status: 200, body: 'sent' })));
		await listenOnUwsServer(socketPath, { socketPath, handler });
		try {
			let reply = '';
			const socket = net.connect(socketPath, () => socket.write('GET / HTTP/1.1\r\nHost: h\r\n\r\n'));
			socket.setEncoding('latin1');
			socket.on('data', (chunk) => (reply += chunk));
			const ended = new Promise((resolve) => socket.on('close', resolve));
			await waitFor(() => release, 5000);
			let closed = false;
			SERVERS[socketPath].close(() => (closed = true));
			await new Promise((resolve) => setTimeout(resolve, 50));
			assert.strictEqual(closed, false, 'reported closed with a response in flight');
			release();
			await ended;
			await waitFor(() => closed, 5000);
			assert.match(reply, /^HTTP\/1\.1 200 OK\r\n/);
			assert.match(reply, /\r\nConnection: close\r\n/i);
			assert.ok(reply.endsWith('\r\n\r\nsent'), reply);
		} finally {
			delete SERVERS[socketPath];
			if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
		}
	});

	it('removes its bind-error listener after a successful listen', async () => {
		listeningServer = net.createServer();
		await listenOnDomainSocket(listeningSocketPath, listeningServer);
		assert.strictEqual(listeningServer.listenerCount('error'), 0);
		await new Promise((resolve) => listeningServer.close(resolve));
	});

	it('rejects startup for a non-path-length domain socket failure', async () => {
		failingServer = net.createServer();
		SERVERS[failingSocketPath] = failingServer;
		await assert.rejects(listenOnPorts());
	});
});

/**
 * libuv unlinks a pipe server's bound path on close whoever owns it by then, so a per-thread mirror
 * is bound at a temp name and renamed over its published path (#2961).
 */
describe('threadServer listenOnDomainSocket — per-thread mirrors survive the previous owner closing', () => {
	const socketsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harper-2961-'));
	const mirrorPath = path.join(socketsDir, '0-9926.sock');
	const open = [];

	const mirror = () => {
		const server = net.createServer((socket) => socket.end(`served by ${server.tag}`));
		server.isPerThreadSocket = true;
		open.push(server);
		return server;
	};
	const identity = (socketPath) => {
		const stat = fs.statSync(socketPath, { bigint: true });
		return `${stat.dev}:${stat.ino}`;
	};
	const close = (server) => new Promise((resolve) => server.close(resolve));
	const servedBy = (socketPath) =>
		new Promise((resolve, reject) => {
			let data = '';
			net
				.connect(socketPath)
				.on('data', (chunk) => (data += chunk))
				.on('end', () => resolve(data))
				.on('error', reject);
		});

	after(async () => {
		for (const server of open) if (server.listening) await close(server);
		fs.rmSync(socketsDir, { recursive: true, force: true });
	});

	it('publishes only the final name, and the ownership recorded for it is the listening inode', async () => {
		const server = mirror();
		server.tag = 'first';
		registerUdsCleanupPaths(mirrorPath, path.join(socketsDir, '0-9926.yaml'));
		await listenOnDomainSocket(mirrorPath, server);
		assert.deepStrictEqual(fs.readdirSync(socketsDir), ['0-9926.sock']);
		assert.strictEqual(await servedBy(mirrorPath), 'served by first');
		cleanupUdsFiles();
		assert.strictEqual(fs.existsSync(mirrorPath), false, 'cleanupUdsFiles() did not recognize its own socket');
		await close(server);
		assert.deepStrictEqual(fs.readdirSync(socketsDir), [], 'close() left a temp file behind');
	});

	it('THE REGRESSION: the replacement that rebound the path keeps its socket after the outgoing server closes', async () => {
		const outgoing = mirror();
		outgoing.tag = 'outgoing';
		await listenOnDomainSocket(mirrorPath, outgoing);
		const outgoingIdentity = identity(mirrorPath);
		const replacement = mirror();
		replacement.tag = 'replacement';
		await listenOnDomainSocket(mirrorPath, replacement);
		const replacementIdentity = identity(mirrorPath);
		assert.notStrictEqual(replacementIdentity, outgoingIdentity);

		await close(outgoing);

		assert.strictEqual(fs.existsSync(mirrorPath), true, 'the outgoing close removed the replacement socket');
		assert.strictEqual(identity(mirrorPath), replacementIdentity);
		assert.strictEqual(await servedBy(mirrorPath), 'served by replacement');
		assert.deepStrictEqual(fs.readdirSync(socketsDir), ['0-9926.sock']);
		await close(replacement);
		fs.unlinkSync(mirrorPath);
	});

	it('a failed rename leaves no temp file and rejects the bind', async () => {
		const blockedPath = path.join(socketsDir, '1-9926.sock');
		fs.mkdirSync(blockedPath);
		fs.writeFileSync(path.join(blockedPath, 'occupant'), '');
		const server = mirror();
		await assert.rejects(listenOnDomainSocket(blockedPath, server), (error) => error.code !== undefined);
		assert.deepStrictEqual(fs.readdirSync(socketsDir).sort(), ['1-9926.sock']);
		fs.rmSync(blockedPath, { recursive: true });
	});

	it('the uWS mirror keeps its direct bind because uWS close() never unlinks a listen_unix path', async function () {
		let uWS;
		try {
			uWS = require('#src/native/lib/uws');
		} catch {
			this.skip(); // Harper's native addon is not built or installed here
		}
		const uwsPath = path.join(socketsDir, '2-9926.sock');
		const listenUnix = (app) =>
			new Promise((resolve, reject) =>
				app.listen_unix(
					(token) => (token ? resolve(token) : reject(new Error(`uWS could not bind ${uwsPath}`))),
					uwsPath
				)
			);
		const outgoing = uWS.App();
		await listenUnix(outgoing);
		fs.unlinkSync(uwsPath);
		const replacement = uWS.App();
		await listenUnix(replacement);
		const replacementIdentity = identity(uwsPath);
		outgoing.close();
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.ok(fs.existsSync(uwsPath), 'uWS close() unlinked the path: apply the temp+rename there too');
		assert.strictEqual(identity(uwsPath), replacementIdentity);
		replacement.close();
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.strictEqual(
			fs.existsSync(uwsPath),
			true,
			'uWS close() now unlinks its own path: apply the temp+rename there too'
		);
		fs.unlinkSync(uwsPath);
	});

	it('a non-mirror domain socket binds directly, so its file is removed on close', async () => {
		const operationsPath = path.join(socketsDir, 'operations-api.sock');
		const server = net.createServer();
		open.push(server);
		await listenOnDomainSocket(operationsPath, server);
		assert.strictEqual(fs.existsSync(operationsPath), true);
		await close(server);
		assert.strictEqual(fs.existsSync(operationsPath), false);
	});
});

describe('threadServer bindsDomainSocketHere — a mirror its pool owns', () => {
	const { claimListener, setActiveWorkerPools } = require('#src/server/threads/workerPools');
	const { bindsDomainSocketHere } = require('#src/server/threads/threadServer');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harper-pool-mirror-'));
	after(() => {
		setActiveWorkerPools([]);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('skips a per-thread mirror owned by an active pool and retracts its metadata', () => {
		const socketPath = path.join(dir, '1-19939.sock');
		const yamlPath = path.join(dir, '1-19939.yaml');
		fs.writeFileSync(yamlPath, 'port: 19939\n');
		registerUdsCleanupPaths(socketPath, yamlPath);
		claimListener(socketPath, 'replication');
		setActiveWorkerPools(['replication']);
		assert.strictEqual(bindsDomainSocketHere(socketPath, { isPerThreadSocket: true }), false);
		assert.ok(!fs.existsSync(yamlPath), 'a proxy reading the sockets directory finds no dead mirror');
	});

	it('binds the same kind of mirror when its pool is not running', () => {
		const socketPath = path.join(dir, '1-19940.sock');
		claimListener(socketPath, 'replication');
		setActiveWorkerPools([]);
		assert.strictEqual(bindsDomainSocketHere(socketPath, { isPerThreadSocket: true }), true);
	});
});

describe('uncaught exception reporters', () => {
	const { reportUncaughtException } = require('#src/server/threads/threadServer');
	const { reportMainThreadUncaughtException } = require('#src/server/threads/socketRouter');
	const hostile = new Proxy(
		{},
		{
			get() {
				throw new Error('getter');
			},
		}
	);

	it('report any thrown value without throwing themselves: null, primitives, and getters that throw', () => {
		const consoleError = console.error;
		console.error = () => {};
		try {
			for (const report of [reportUncaughtException, reportMainThreadUncaughtException]) {
				for (const value of [null, undefined, 0, 'text', Symbol('thrown'), new Error('boom'), hostile]) {
					assert.doesNotThrow(() => report(value));
				}
			}
		} finally {
			console.error = consoleError;
		}
	});
});

describe('threadServer listenOnUwsServer — a UDS mirror falls back to the Node server', () => {
	const http = require('node:http');
	const { setUwsUsableForTests } = require('#src/server/serverHelpers/uwsServer');
	const { server } = require('#src/server/Server');
	let uwsAvailable = true;
	try {
		require('#src/native/lib/addon').loadAddon();
	} catch {
		uwsAvailable = false;
	}
	const started = [];
	let sequence = 0;

	function mirror(overrides = {}) {
		const socketPath = path.join(os.tmpdir(), `harper-uws-fb-${process.pid}-${++sequence}.sock`);
		if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
		const fallbackServer = http.createServer((request, response) => response.end('node'));
		fallbackServer.isPerThreadSocket = true;
		const cfg = {
			socketPath,
			secure: true,
			handler: () => ({ status: 200, body: 'uws' }),
			chainPort: 19900 + sequence,
			fallbackServer,
			...overrides,
		};
		started.push(cfg);
		return cfg;
	}

	function get(socketPath) {
		return new Promise((resolve, reject) => {
			http
				.get({ socketPath, path: '/', agent: false }, (response) => {
					let body = '';
					response.setEncoding('utf8');
					response.on('data', (chunk) => (body += chunk));
					response.on('end', () => resolve(body));
				})
				.on('error', reject);
		});
	}

	afterEach(() => setUwsUsableForTests());
	after(async () => {
		for (const cfg of started) {
			const listener = SERVERS[cfg.socketPath];
			delete SERVERS[cfg.socketPath];
			if (listener?.close) await new Promise((resolve) => listener.close(() => resolve()));
			try {
				fs.unlinkSync(cfg.socketPath);
			} catch {}
		}
	});

	it('binds the Node server when the uWS binding cannot load', async () => {
		setUwsUsableForTests(false);
		const cfg = mirror();
		await listenOnUwsServer(cfg.socketPath, cfg);
		assert.strictEqual(cfg.servedBy, 'node');
		assert.strictEqual(SERVERS[cfg.socketPath], cfg.fallbackServer);
		assert.strictEqual(await get(cfg.socketPath), 'node');
	});

	it('binds the Node server when uWS fails to start, instead of failing the worker (#2924)', async function () {
		if (!uwsAvailable) this.skip();
		// createUwsServer rejects this option before it binds
		const cfg = mirror({ uploadStallTimeout: -1 });
		await listenOnUwsServer(cfg.socketPath, cfg);
		assert.strictEqual(cfg.servedBy, 'node');
		assert.strictEqual(await get(cfg.socketPath), 'node');
	});

	it('still fails startup for a uWS port that has no Node server to fall back to', async function () {
		if (!uwsAvailable) this.skip();
		const cfg = mirror({ uploadStallTimeout: -1, fallbackServer: undefined });
		await assert.rejects(listenOnUwsServer(cfg.socketPath, cfg), /non-negative integer/);
	});

	it('binds the Node server when the port has server.upgrade() middleware, which may take over the socket', async function () {
		if (!uwsAvailable) this.skip();
		const cfg = mirror();
		server.upgrade((request, socket, head, next) => next(request, socket, head), {
			port: cfg.chainPort,
			name: 'listenOnUwsServerTakeover',
		});
		await listenOnUwsServer(cfg.socketPath, cfg);
		assert.strictEqual(cfg.servedBy, 'node');
		assert.strictEqual(await get(cfg.socketPath), 'node');
	});

	it('binds the Node server when the port cascades to a server registered with server.http(), which uWS cannot reach', async function () {
		if (!uwsAvailable) this.skip();
		const { hasCascadedServer } = require('#src/server/http');
		const cfg = mirror();
		try {
			server.http(http.createServer(), { port: cfg.chainPort });
			assert.strictEqual(hasCascadedServer(cfg.chainPort), true);
			await listenOnUwsServer(cfg.socketPath, cfg);
			assert.strictEqual(cfg.servedBy, 'node');
			assert.strictEqual(await get(cfg.socketPath), 'node');
		} finally {
			delete SERVERS[cfg.chainPort];
		}
	});

	it('binds the Node server when a replication listener registered on the port after another built its server', async function () {
		if (!uwsAvailable) this.skip();
		const cfg = mirror();
		server.http(() => {}, { port: cfg.chainPort });
		server.ws(() => {}, { port: cfg.chainPort, usageType: 'replication' });
		await listenOnUwsServer(cfg.socketPath, cfg);
		assert.strictEqual(cfg.servedBy, 'node');
		assert.strictEqual(await get(cfg.socketPath), 'node');
	});

	it('binds the Node server instead when such a server registers while uWS is binding', async function () {
		if (!uwsAvailable) this.skip();
		const cfg = mirror();
		try {
			const listening = listenOnUwsServer(cfg.socketPath, cfg);
			server.http(http.createServer(), { port: cfg.chainPort });
			await listening;
			assert.strictEqual(cfg.servedBy, 'node');
			assert.strictEqual(await get(cfg.socketPath), 'node');
		} finally {
			delete SERVERS[cfg.chainPort];
		}
	});

	it('serves an eligible mirror with uWS, published by rename so no temp name is left behind', async function () {
		if (!uwsAvailable) this.skip();
		const cfg = mirror();
		// middleware another file registered for every port (port: 'all') rightly keeps every mirror on Node
		if (require('#src/server/http').hasUpgradeMiddleware(cfg.chainPort)) this.skip();
		await listenOnUwsServer(cfg.socketPath, cfg);
		assert.strictEqual(cfg.servedBy, 'uws');
		assert.strictEqual(await get(cfg.socketPath), 'uws');
		const leftovers = fs
			.readdirSync(path.dirname(cfg.socketPath))
			.filter((name) => name.startsWith(`.${require('node:worker_threads').threadId}.`));
		assert.deepStrictEqual(leftovers, []);
	});
});
