const assert = require('node:assert');
const crypto = require('node:crypto');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { WebSocket, WebSocketServer } = require('ws');
const mqttPacket = require('mqtt-packet');

const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const { credentialRejectionError, deferCredentialRejection } = require('#src/security/deferredAuthentication');
const { handleApplication: handleRest } = require('#src/server/REST');
const { handleApplication: handleMqtt } = require('#src/server/mqtt');
const {
	PRE_VERDICT_MAX_BYTES,
	PRE_VERDICT_MAX_FRAMES,
	REFUSED_CLOSE_GRACE_MS,
	REFUSED_MAX_DISCARDED_BYTES,
} = require('#src/server/serverHelpers/webSocketAdmission');
const { waitFor } = require('../waitFor');

// A refused or not-yet-admitted WebSocket peer must not be able to make the server keep its frames:
// they are held undecoded and bounded until the verdict, dropped on refusal, and a peer that ignores
// the close frame is cut off rather than read for `ws`'s 30 s close timeout.
const UNAUTHORIZED = 3000;
const NO_RESOURCE = 1011;
const INVALID_PAYLOAD = 1007;
const MESSAGE_TOO_BIG = 1009;
const MEBIBYTE = 1024 * 1024;

let mountCounter = 0;

/** The REST WebSocket listener over a single resource whose connect() records what it is given. */
function restListener({ resourceExists = true } = {}) {
	let listener;
	const connects = [];
	class Recorder {
		static connect(target, incomingMessages) {
			const connection = { received: [] };
			connects.push(connection);
			return (async function* () {
				for await (const message of incomingMessages) {
					connection.received.push(message);
					yield { echo: message };
				}
			})();
		}
	}
	const scope = {
		resources: {
			getMatch: () => (resourceExists ? { path: 'Recorder', relativeURL: '/', Resource: Recorder } : undefined),
		},
		options: { getAll: () => ({ webSocket: {} }) },
		routeFor: () => ({ host: undefined, urlPath: `/ws-frame-admission-${mountCounter++}` }),
		server: { http: () => {}, ws: (fn) => ((listener = fn), []) },
	};
	handleRest(scope);
	return { listener, connects };
}

function mqttListener() {
	let listener;
	const mqtt = { sessions: new Set(), events: new EventEmitter() };
	mqtt.events.on('error', () => {});
	handleMqtt({
		options: { getAll: () => ({ webSocket: {} }) },
		server: { ws: (fn) => ((listener = fn), []), socket: () => ({}), mqtt },
	});
	return listener;
}

function upgradeRequest(incomingMessage) {
	const headerObject = incomingMessage.headers;
	return {
		method: 'GET',
		url: incomingMessage.url,
		pathname: incomingMessage.url,
		ip: '127.0.0.1',
		isWebSocket: true,
		headers: { asObject: headerObject, get: (name) => headerObject[name.toLowerCase()] },
	};
}

/** A masked client frame; the all-zero mask leaves the payload as written. */
function clientFrame(payload, opcode = 1) {
	const length = payload.length;
	let header;
	if (length < 126) header = Buffer.from([0x80 | opcode, 0x80 | length]);
	else if (length < 65536) {
		header = Buffer.alloc(4);
		header[0] = 0x80 | opcode;
		header[1] = 0x80 | 126;
		header.writeUInt16BE(length, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = 0x80 | opcode;
		header[1] = 0x80 | 127;
		header.writeBigUInt64BE(BigInt(length), 2);
	}
	return Buffer.concat([header, Buffer.alloc(4), payload]);
}

describe('WebSocket frames from a connection the server has not admitted', () => {
	let wsServer;
	let port;
	// set per test: what the next accepted connection is handed to
	let accept;
	const serverSockets = [];
	const openClients = [];

	before(async () => {
		wsServer = new WebSocketServer({ port: 0, host: '127.0.0.1', maxPayload: 100 * MEBIBYTE });
		wsServer.on('connection', (ws, incomingMessage) => {
			const serverSocket = { ws, frames: 0, bytes: 0, closed: false };
			// counts every frame the transport hands up, whatever the handler under test does with it
			ws.on('message', (body) => {
				serverSocket.frames++;
				serverSocket.bytes += body.length;
			});
			ws.on('close', () => (serverSocket.closed = true));
			serverSockets.push(serverSocket);
			accept(ws, upgradeRequest(incomingMessage));
		});
		await new Promise((resolve) => wsServer.on('listening', resolve));
		port = wsServer.address().port;
	});
	afterEach(async () => {
		for (const client of openClients) (client.terminate ?? client.destroy).call(client);
		openClients.length = 0;
		for (const { ws } of serverSockets) ws.terminate();
		await waitFor(() => serverSockets.every(({ closed }) => closed));
		serverSockets.length = 0;
	});
	after(() => new Promise((resolve) => wsServer.close(resolve)));

	/** A well-behaved client: answers the server's close frame, and records the code it carried. */
	async function connectClient(path = '/Recorder', protocol) {
		// without a content type the fallback decoder takes any bytes, so nothing could fail to decode
		const headers = protocol ? {} : { 'content-type': 'application/json' };
		const client = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocol, { headers });
		client.messages = [];
		client.on('message', (data) => client.messages.push(JSON.parse(data)));
		client.closed = new Promise((resolve) =>
			client.on('close', (code, reason) => resolve({ code, reason: `${reason}` }))
		);
		openClients.push(client);
		await new Promise((resolve, reject) => {
			client.once('open', resolve);
			client.once('error', reject);
		});
		return client;
	}

	/** A peer that never answers a close frame and writes whatever it is told to. */
	async function connectDeafPeer(path = '/Recorder', protocol) {
		const socket = net.connect(port, '127.0.0.1');
		openClients.push(socket);
		socket.on('error', () => {});
		socket.write(
			`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
				`Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n` +
				(protocol ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : '') +
				'\r\n'
		);
		await new Promise((resolve) => socket.once('data', resolve));
		socket.ended = new Promise((resolve) => socket.once('close', resolve));
		return socket;
	}

	const largeJsonFrame = () => clientFrame(Buffer.from(JSON.stringify({ padding: 'x'.repeat(MEBIBYTE) })));

	/** Writes large frames for as long as the peer's socket stays open, as a peer ignoring the close would. */
	async function floodUntilClosed(socket) {
		const frame = largeJsonFrame();
		let sent = 0;
		const started = Date.now();
		while (!socket.destroyed && Date.now() - started < 10000) {
			const flushed = socket.write(frame);
			sent += frame.length;
			if (!flushed) await Promise.race([new Promise((resolve) => socket.once('drain', resolve)), socket.ended]);
			else await new Promise((resolve) => setImmediate(resolve));
		}
		return { sent, elapsed: Date.now() - started };
	}

	describe('REST', () => {
		it('delivers the frames an authenticated client sent before the verdict once, in order', async () => {
			const { listener, connects } = restListener();
			let admit;
			accept = (ws, request) => listener(ws, request, new Promise((resolve) => (admit = resolve)));
			const client = await connectClient();
			for (let i = 0; i < 5; i++) client.send(JSON.stringify({ sequence: i }));
			await waitFor(() => serverSockets[0].frames === 5);
			assert.strictEqual(connects.length, 0, 'connect() must not run before the verdict');

			admit();
			await waitFor(() => client.messages.length === 5);
			client.send(JSON.stringify({ sequence: 5 }));
			await waitFor(() => client.messages.length === 6);

			assert.strictEqual(connects.length, 1);
			assert.deepStrictEqual(
				connects[0].received.map((message) => message.sequence),
				[0, 1, 2, 3, 4, 5]
			);
			assert.deepStrictEqual(
				client.messages.map((message) => message.echo.sequence),
				[0, 1, 2, 3, 4, 5]
			);
		});

		for (const [name, refusal, expectedCode] of [
			[
				'rejected credentials',
				(request) => deferCredentialRejection(request, credentialRejectionError('Login failed', 401), 'Basic'),
				UNAUTHORIZED,
			],
			['a path with no resource', () => {}, NO_RESOURCE],
		]) {
			it(`cuts off a peer that keeps sending after a refusal for ${name}`, async () => {
				const { listener, connects } = restListener({ resourceExists: expectedCode !== NO_RESOURCE });
				accept = (ws, request) => {
					refusal(request);
					return listener(ws, request, Promise.resolve());
				};
				const peer = await connectDeafPeer();
				// the refusal's close frame is on its way; the peer never reads it
				await waitFor(() => serverSockets[0].ws.readyState !== WebSocket.OPEN);

				const { elapsed } = await floodUntilClosed(peer);

				assert.ok(peer.destroyed, 'the server ended the connection');
				assert.ok(elapsed < REFUSED_CLOSE_GRACE_MS, `expected a prompt cut-off, took ${elapsed} ms`);
				// one frame may be mid-flight when the limit trips; none past that is read
				assert.ok(
					serverSockets[0].bytes <= REFUSED_MAX_DISCARDED_BYTES + 2 * MEBIBYTE,
					`the server read ${serverSockets[0].bytes} bytes from a refused peer`
				);
				assert.strictEqual(connects.length, 0, 'no frame of a refused connection reaches connect()');
			});

			it(`tells a well-behaved client why it was refused for ${name}`, async () => {
				const { listener, connects } = restListener({ resourceExists: expectedCode !== NO_RESOURCE });
				accept = (ws, request) => {
					refusal(request);
					return listener(ws, request, Promise.resolve());
				};
				const client = await connectClient();
				client.send(JSON.stringify({ sequence: 0 }));

				assert.strictEqual((await client.closed).code, expectedCode);
				assert.strictEqual(connects.length, 0);
			});
		}

		it('cuts off a silent peer that never answers the close frame once the grace period ends', async () => {
			const { listener } = restListener({ resourceExists: false });
			accept = (ws, request) => listener(ws, request, Promise.resolve());
			const peer = await connectDeafPeer();
			const started = Date.now();

			await peer.ended;

			const elapsed = Date.now() - started;
			assert.ok(elapsed < REFUSED_CLOSE_GRACE_MS + 3000, `expected the grace period, took ${elapsed} ms`);
		});

		it('drops the frames held for a connection that is then refused', async () => {
			const { listener, connects } = restListener();
			let settle;
			accept = (ws, request) => {
				const chain = new Promise((resolve) => (settle = resolve)).then(() =>
					deferCredentialRejection(request, credentialRejectionError('Login failed', 401), 'Basic')
				);
				return listener(ws, request, chain);
			};
			const client = await connectClient();
			for (let i = 0; i < 3; i++) client.send(JSON.stringify({ sequence: i }));
			await waitFor(() => serverSockets[0].frames === 3);

			settle();

			assert.strictEqual((await client.closed).code, UNAUTHORIZED);
			assert.strictEqual(connects.length, 0);
		});

		it('closes a connection that sends more bytes than the pre-verdict limit', async () => {
			const { listener, connects } = restListener();
			let admit;
			accept = (ws, request) => listener(ws, request, new Promise((resolve) => (admit = resolve)));
			const client = await connectClient();
			const frame = JSON.stringify({ padding: 'x'.repeat(MEBIBYTE) });
			for (let sent = 0; sent <= PRE_VERDICT_MAX_BYTES; sent += frame.length) client.send(frame);

			const { code, reason } = await client.closed;
			assert.strictEqual(code, MESSAGE_TOO_BIG);
			assert.match(reason, /before the connection was accepted/);

			admit();
			await new Promise((resolve) => setImmediate(resolve));
			assert.strictEqual(connects.length, 0, 'a verdict arriving after the limit admits nothing');
		});

		it('closes a connection that sends more frames than the pre-verdict limit', async () => {
			const { listener } = restListener();
			accept = (ws, request) => listener(ws, request, new Promise(() => {}));
			const client = await connectClient();
			for (let i = 0; i <= PRE_VERDICT_MAX_FRAMES; i++) client.send('1');

			assert.strictEqual((await client.closed).code, MESSAGE_TOO_BIG);
		});

		it('admits a connection whose early frames stay within the limit', async () => {
			const { listener, connects } = restListener();
			let admit;
			accept = (ws, request) => listener(ws, request, new Promise((resolve) => (admit = resolve)));
			const client = await connectClient();
			const padding = 'x'.repeat(MEBIBYTE);
			for (let i = 0; i < 3; i++) client.send(JSON.stringify({ sequence: i, padding }));
			await waitFor(() => serverSockets[0].frames === 3);

			admit();
			await waitFor(() => client.messages.length === 3);
			assert.deepStrictEqual(
				connects[0].received.map((message) => message.sequence),
				[0, 1, 2]
			);
		});

		it('closes an admitted connection that sends a frame it cannot decode', async () => {
			const { listener, connects } = restListener();
			accept = (ws, request) => listener(ws, request, Promise.resolve());
			const client = await connectClient();
			client.send(JSON.stringify({ sequence: 0 }));
			await waitFor(() => client.messages.length === 1);

			client.send('{"sequence": 1, "truncated": ');

			const { code, reason } = await client.closed;
			assert.strictEqual(code, INVALID_PAYLOAD);
			assert.match(reason, /^Invalid message: /);
			assert.deepStrictEqual(
				connects[0].received.map((message) => message.sequence),
				[0]
			);
		});

		it('closes a connection whose early frame cannot be decoded, without running connect()', async () => {
			const { listener, connects } = restListener();
			let admit;
			accept = (ws, request) => listener(ws, request, new Promise((resolve) => (admit = resolve)));
			const client = await connectClient();
			client.send(JSON.stringify({ sequence: 0 }));
			client.send('{"truncated": ');
			await waitFor(() => serverSockets[0].frames === 2);

			admit();

			assert.strictEqual((await client.closed).code, INVALID_PAYLOAD);
			assert.strictEqual(connects.length, 0);
		});
	});

	describe('MQTT over WebSocket', () => {
		const connectPacket = (clientId) =>
			mqttPacket.generate({ cmd: 'connect', protocolId: 'MQTT', protocolVersion: 4, clientId, clean: true });
		const publishPacket = (bytes) =>
			mqttPacket.generate({ cmd: 'publish', topic: 'frame-admission/1', payload: Buffer.alloc(bytes), qos: 0 });

		it('closes a connection that sends more bytes than the pre-verdict limit', async () => {
			const listener = mqttListener();
			accept = (ws, request) => listener(ws, request, new Promise(() => {}), () => {});
			const client = await connectClient('/', 'mqtt');
			client.send(connectPacket('frame-admission-over-limit'));
			for (let sent = 0; sent <= PRE_VERDICT_MAX_BYTES; sent += MEBIBYTE) client.send(publishPacket(MEBIBYTE));

			const { code, reason } = await client.closed;
			assert.strictEqual(code, MESSAGE_TOO_BIG);
			assert.match(reason, /before the connection was accepted/);
		});

		it('cuts off a peer that keeps sending after its credentials were rejected', async () => {
			const listener = mqttListener();
			accept = (ws, request) => {
				deferCredentialRejection(request, credentialRejectionError('Login failed', 401), 'Basic');
				return listener(ws, request, Promise.resolve(), () => {});
			};
			const peer = await connectDeafPeer('/', 'mqtt');
			await waitFor(() => serverSockets[0].ws.readyState !== WebSocket.OPEN);

			const { elapsed } = await floodUntilClosed(peer);

			assert.ok(peer.destroyed, 'the server ended the connection');
			assert.ok(elapsed < REFUSED_CLOSE_GRACE_MS, `expected a prompt cut-off, took ${elapsed} ms`);
			assert.ok(
				serverSockets[0].bytes <= REFUSED_MAX_DISCARDED_BYTES + 2 * MEBIBYTE,
				`the server read ${serverSockets[0].bytes} bytes from a refused peer`
			);
		});

		it('tells a well-behaved client its credentials were rejected', async () => {
			const listener = mqttListener();
			accept = (ws, request) => {
				deferCredentialRejection(request, credentialRejectionError('Login failed', 401), 'Basic');
				return listener(ws, request, Promise.resolve(), () => {});
			};
			const client = await connectClient('/', 'mqtt');

			const { code, reason } = await client.closed;
			assert.strictEqual(code, UNAUTHORIZED);
			assert.match(reason, /Login failed/);
		});

		it('still serves a connection once the verdict admits it', async () => {
			const listener = mqttListener();
			let admit;
			accept = (ws, request) => listener(ws, request, new Promise((resolve) => (admit = resolve)), () => {});
			const client = new WebSocket(`ws://127.0.0.1:${port}/`, 'mqtt');
			openClients.push(client);
			const packets = [];
			const parser = mqttPacket.parser({ protocolVersion: 4 });
			parser.on('packet', (packet) => packets.push(packet));
			client.on('message', (data) => parser.parse(data));
			await new Promise((resolve) => client.once('open', resolve));
			// sent before the verdict, answered after it
			client.send(connectPacket('frame-admission-admitted'));
			await waitFor(() => serverSockets[0].frames === 1);
			assert.strictEqual(packets.length, 0);

			admit();
			await waitFor(() => packets.some((packet) => packet.cmd === 'connack'));
			client.send(mqttPacket.generate({ cmd: 'pingreq' }));
			await waitFor(() => packets.some((packet) => packet.cmd === 'pingresp'));
		});
	});
});
