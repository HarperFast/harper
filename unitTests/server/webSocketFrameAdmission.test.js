const assert = require('node:assert');
const { Readable } = require('node:stream');
const crypto = require('node:crypto');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { WebSocket, WebSocketServer } = require('ws');
const mqttPacket = require('mqtt-packet');
const { encode: encodeCbor } = require('cbor-x');
const { pack: encodeMsgpack } = require('msgpackr');

const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const { credentialRejectionError, deferCredentialRejection } = require('#src/security/deferredAuthentication');
const { handleApplication: handleRest } = require('#src/server/REST');
const {
	handleApplication: handleMqtt,
	MAX_BYTES_BEFORE_CONNECT,
	MAX_PACKETS_BEFORE_SESSION,
} = require('#src/server/mqtt');
const { Resource } = require('#src/resources/Resource');
const { IterableEventQueue } = require('#src/resources/IterableEventQueue');
const { SubscriptionOverflowError, ClientError } = require('#src/utility/errors/hdbError');
const {
	PRE_VERDICT_MAX_BYTES,
	PRE_VERDICT_MAX_FRAMES,
	REFUSED_CLOSE_GRACE_MS,
	REFUSED_MAX_DISCARDED_BYTES,
	UNREAD_MAX_FRAMES,
} = require('#src/server/serverHelpers/webSocketAdmission');
const { registeredProtocolTokens } = require('#src/server/serverHelpers/webSocketProtocol');
const { waitFor } = require('../waitFor');

// A refused or not-yet-admitted WebSocket peer must not be able to make the server keep its frames.
const UNAUTHORIZED = 3000;
const NO_RESOURCE = 1011;
const INVALID_PAYLOAD = 1007;
const MESSAGE_TOO_BIG = 1009;
const MEBIBYTE = 1024 * 1024;

let mountCounter = 0;

function restListener({ resourceExists = true, respond, relativeURL = '/' } = {}) {
	let listener;
	const connects = [];
	// a Resource for its parsePath, which is what reads a `.cbor` extension
	class Recorder extends Resource {
		static connect(target, incomingMessages) {
			const connection = { received: [], pulls: 0 };
			connects.push(connection);
			if (respond) return respond(connection, incomingMessages);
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
			getMatch: () => (resourceExists ? { path: 'Recorder', relativeURL, Resource: Recorder } : undefined),
		},
		options: { getAll: () => ({ webSocket: {} }) },
		routeFor: () => ({ host: undefined, urlPath: `/ws-frame-admission-${mountCounter++}` }),
		server: { http: () => {}, ws: (fn) => ((listener = fn), []) },
	};
	handleRest(scope);
	return { listener, connects };
}

function mqttListener(settings = {}) {
	let listener;
	const mqtt = { sessions: new Set(), events: new EventEmitter(), ...settings };
	mqtt.events.on('error', () => {});
	handleMqtt({
		options: { getAll: () => ({ webSocket: {} }) },
		server: { ws: (fn) => ((listener = fn), []), socket: () => ({}), mqtt },
	});
	listener.events = mqtt.events;
	listener.sessions = mqtt.sessions;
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

const DEADLINE_MS = 10000;
/** Rejects rather than leaving a run with no test timeout waiting on a close that never comes. */
function withDeadline(promise, what) {
	let timer;
	const deadline = new Promise((resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), DEADLINE_MS);
	});
	return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

describe('WebSocket frames from a connection the server has not admitted', () => {
	let wsServer;
	let port;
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
	after(() => new Promise((resolve) => (wsServer ? wsServer.close(resolve) : resolve())));

	/** A well-behaved client: answers the server's close frame, and records the code it carried. */
	async function connectClient(path = '/Recorder', protocol) {
		// without a content type the fallback decoder takes any bytes, so nothing could fail to decode
		const headers = protocol ? {} : { 'content-type': 'application/json' };
		const client = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocol, { headers });
		client.messages = [];
		client.on('message', (data) => client.messages.push(JSON.parse(data)));
		client.closed = withDeadline(
			new Promise((resolve) => client.on('close', (code, reason) => resolve({ code, reason: `${reason}` }))),
			'the server to close the connection'
		);
		client.closed.catch(() => {});
		openClients.push(client);
		await withDeadline(
			new Promise((resolve, reject) => {
				client.once('open', resolve);
				client.once('error', reject);
			}),
			'the client to connect'
		);
		return client;
	}

	/** A peer that never answers a close frame and writes whatever it is told to. */
	async function connectDeafPeer(path = '/Recorder', protocol, headers = {}) {
		const socket = net.connect(port, '127.0.0.1');
		openClients.push(socket);
		socket.on('error', () => {});
		socket.write(
			`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
				`Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n` +
				(protocol ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : '') +
				Object.entries(headers)
					.map(([name, value]) => `${name}: ${value}\r\n`)
					.join('') +
				'\r\n'
		);
		await withDeadline(new Promise((resolve) => socket.once('data', resolve)), 'the handshake response');
		socket.ended = withDeadline(new Promise((resolve) => socket.once('close', resolve)), 'the peer socket to close');
		socket.ended.catch(() => {});
		return socket;
	}

	const largeJsonFrame = () => clientFrame(Buffer.from(JSON.stringify({ padding: 'x'.repeat(MEBIBYTE) })));

	/** Writes large frames for as long as the peer's socket stays open, as a peer ignoring the close would. */
	async function floodUntilClosed(socket) {
		const frame = largeJsonFrame();
		let sent = 0;
		const started = Date.now();
		while (!socket.destroyed && Date.now() - started < DEADLINE_MS) {
			const flushed = socket.write(frame);
			sent += frame.length;
			// a socket the server neither reads nor closes rejects here, and the loop ends on its deadline
			if (!flushed) {
				const drained = new Promise((resolve) => socket.once('drain', resolve));
				if (
					await Promise.race([drained, socket.ended]).then(
						() => false,
						() => true
					)
				)
					break;
			} else await new Promise((resolve) => setImmediate(resolve));
		}
		return { sent, elapsed: Date.now() - started };
	}

	function countingResponse() {
		const response = {
			returns: 0,
			next: () => new Promise(() => {}),
			return() {
				response.returns++;
				return Promise.resolve({ done: true, value: undefined });
			},
			[Symbol.asyncIterator]() {
				return response;
			},
		};
		return response;
	}

	async function admittedClient(respond) {
		const { listener, connects } = restListener({ respond });
		accept = (ws, request) => listener(ws, request, Promise.resolve());
		const client = await connectClient();
		await waitFor(() => connects.length === 1);
		return { client, connects };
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
			assert.strictEqual(reason, 'A message could not be decoded');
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

	describe('REST, on a path whose extension names the content type', () => {
		for (const [extension, encode] of [
			['cbor', encodeCbor],
			['msgpack', encodeMsgpack],
		]) {
			it(`decodes a .${extension} connection's early frames as ${extension}`, async () => {
				const received = [];
				const { listener } = restListener({
					relativeURL: `/7.${extension}`,
					// reads nothing itself: the frames were decoded before connect() parsed the path
					respond: (connection, incomingMessages) => {
						incomingMessages.on('data', (message) => received.push(message));
						return (async function* () {})();
					},
				});
				let admit;
				accept = (ws, request) => listener(ws, request, new Promise((resolve) => (admit = resolve)));
				const client = new WebSocket(`ws://127.0.0.1:${port}/Recorder/7.${extension}`);
				openClients.push(client);
				await withDeadline(new Promise((resolve) => client.once('open', resolve)), 'the client to connect');
				client.send(encode({ sequence: 0, nested: { text: 'early' } }));
				client.send(encode({ sequence: 1 }));
				await waitFor(() => serverSockets[0].frames === 2);

				admit();

				await waitFor(() => received.length === 2);
				assert.deepStrictEqual(received, [{ sequence: 0, nested: { text: 'early' } }, { sequence: 1 }]);
			});
		}
	});

	describe('REST, once the server has closed an admitted connection', () => {
		it('stops pulling the response after a frame it cannot decode', async () => {
			let release;
			const { listener, connects } = restListener({
				respond: (connection) =>
					(async function* () {
						for (;;) {
							connection.pulls++;
							await new Promise((resolve) => (release = resolve));
							yield { pull: connection.pulls };
						}
					})(),
			});
			accept = (ws, request) => listener(ws, request, Promise.resolve());
			const peer = await connectDeafPeer('/Recorder', undefined, { 'Content-Type': 'application/json' });
			await waitFor(() => connects[0]?.pulls === 1);

			peer.write(clientFrame(Buffer.from('{"truncated": ')));
			await waitFor(() => serverSockets[0].ws.readyState === WebSocket.CLOSING);
			// the pull that was pending when the connection was refused settles; no other may follow
			release();
			await new Promise((resolve) => setTimeout(resolve, 50));

			assert.strictEqual(connects[0].pulls, 1);
		});

		it('cuts off a peer that keeps sending after the response finished', async () => {
			const { listener, connects } = restListener({
				respond: (connection, incomingMessages) => {
					incomingMessages.on('data', (message) => connection.received.push(message));
					return (async function* () {
						yield { done: true };
					})();
				},
			});
			accept = (ws, request) => listener(ws, request, Promise.resolve());
			const peer = await connectDeafPeer();
			await waitFor(() => serverSockets[0].ws.readyState !== WebSocket.OPEN);

			const { elapsed } = await floodUntilClosed(peer);

			assert.ok(peer.destroyed, 'the server ended the connection');
			assert.ok(elapsed < REFUSED_CLOSE_GRACE_MS, `expected a prompt cut-off, took ${elapsed} ms`);
			assert.deepStrictEqual(connects[0].received, [], 'nothing is queued for a resource that has finished');
		});

		it('releases the frames it held when the peer leaves before the verdict', async () => {
			const { listener, connects } = restListener();
			let admit;
			accept = (ws, request) => listener(ws, request, new Promise((resolve) => (admit = resolve)));
			const client = await connectClient();
			client.send(JSON.stringify({ sequence: 0 }));
			await waitFor(() => serverSockets[0].frames === 1);
			client.terminate();
			await waitFor(() => serverSockets[0].closed);

			admit();
			await new Promise((resolve) => setImmediate(resolve));

			assert.strictEqual(connects.length, 0);
		});
	});

	describe('REST, the messages an admitted connection leaves unread', () => {
		const neverResponds = () => new IterableEventQueue();

		it('closes a connection whose resource leaves more messages unread than the limit', async () => {
			const { client } = await admittedClient(neverResponds);
			for (let i = 0; i <= UNREAD_MAX_FRAMES; i++) client.send(JSON.stringify({ sequence: i }));

			assert.strictEqual((await client.closed).code, MESSAGE_TOO_BIG);
		});

		it('closes a connection whose resource leaves more bytes unread than the limit', async () => {
			const { client } = await admittedClient(neverResponds);
			const padding = 'x'.repeat(MEBIBYTE);
			for (let i = 0; i * MEBIBYTE <= PRE_VERDICT_MAX_BYTES; i++) client.send(JSON.stringify({ sequence: i, padding }));

			assert.strictEqual((await client.closed).code, MESSAGE_TOO_BIG);
		});

		it('answers 1009 when a close listener on the unread messages ends the response with an overflow', async () => {
			const { client } = await admittedClient((connection, incomingMessages) => {
				const response = new IterableEventQueue();
				incomingMessages.on('close', () => response.close(new SubscriptionOverflowError()));
				return response;
			});
			for (let i = 0; i <= UNREAD_MAX_FRAMES; i++) client.send(JSON.stringify({ sequence: i }));

			assert.strictEqual((await client.closed).code, MESSAGE_TOO_BIG);
		});

		it('keeps the overflow close of a slow reader when the message listener that caused it throws', async () => {
			const { listener } = restListener({
				respond: (connection, incomingMessages) => {
					const response = new IterableEventQueue();
					incomingMessages.on('data', () => {
						response.close(new SubscriptionOverflowError());
						throw new Error('listener failed after the overflow');
					});
					return response;
				},
			});
			accept = (ws, request) => listener(ws, request, Promise.resolve());
			const peer = await connectDeafPeer();
			const received = [];
			peer.on('data', (chunk) => received.push(chunk));
			peer.write(clientFrame(Buffer.from(JSON.stringify({ sequence: 1 }))));
			// a server close frame (0x88) whose code is 1013
			await waitFor(() => {
				const bytes = Buffer.concat(received);
				const at = bytes.indexOf(0x88);
				return at >= 0 && bytes.length >= at + 4 && bytes.readUInt16BE(at + 2) === 1013;
			});
			// asserting a non-event: no cut-off once a refusal's grace period would have ended
			await new Promise((resolve) => setTimeout(resolve, REFUSED_CLOSE_GRACE_MS + 500));
			assert.strictEqual(peer.destroyed, false);
		});

		it('admits one message larger than the unread limit into an empty queue, and nothing behind it', async () => {
			const { client } = await admittedClient(neverResponds);
			client.send(JSON.stringify({ padding: 'x'.repeat(PRE_VERDICT_MAX_BYTES + 1) }));
			await waitFor(() => serverSockets[0].frames === 1);
			await new Promise((resolve) => setTimeout(resolve, 20));
			assert.strictEqual(serverSockets[0].ws.readyState, WebSocket.OPEN);

			client.send(JSON.stringify({ sequence: 1 }));

			assert.strictEqual((await client.closed).code, MESSAGE_TOO_BIG);
		});

		it('keeps open a connection whose resource reads every message through a data listener', async () => {
			const { client, connects } = await admittedClient((connection, incomingMessages) => {
				incomingMessages.on('data', (message) => connection.received.push(message));
				return new IterableEventQueue();
			});
			const total = UNREAD_MAX_FRAMES * 2;
			for (let i = 0; i < total; i++) client.send(JSON.stringify({ sequence: i }));

			await waitFor(() => connects[0].received.length === total);
			assert.strictEqual(client.readyState, WebSocket.OPEN);
		});

		it('keeps open a connection whose resource iterates every message, past the limit in total', async () => {
			const { client } = await admittedClient();
			const window = UNREAD_MAX_FRAMES / 4;
			const total = UNREAD_MAX_FRAMES * 2;
			for (let sent = 0; sent < total;) {
				for (const end = sent + window; sent < end; sent++) client.send(JSON.stringify({ sequence: sent }));
				await waitFor(() => client.messages.length === sent);
			}
			assert.strictEqual(client.readyState, WebSocket.OPEN);
		});

		function deliverInOneTurn(count) {
			for (let i = 0; i < count; i++) serverSockets[0].ws.emit('message', Buffer.from(JSON.stringify({ sequence: i })));
		}
		const readsEveryMessage = (connection, incomingMessages) =>
			(async function* () {
				for await (const message of incomingMessages) connection.received.push(message);
			})();

		it('keeps open a connection whose resource reads every message, through one turn of the limit', async () => {
			const { client, connects } = await admittedClient(readsEveryMessage);
			deliverInOneTurn(UNREAD_MAX_FRAMES);

			await waitFor(() => connects[0].received.length === UNREAD_MAX_FRAMES);
			await new Promise((resolve) => setImmediate(resolve));
			assert.strictEqual(client.readyState, WebSocket.OPEN);
		});

		it('keeps open a connection whose resource reads every message, through 50,000 sent without waiting', async () => {
			const { client, connects } = await admittedClient(readsEveryMessage);
			const total = 50000;
			for (let i = 0; i < total; i++) client.send(JSON.stringify({ sequence: i }));

			await waitFor(() => connects[0].received.length === total || client.readyState !== WebSocket.OPEN);
			assert.strictEqual(client.readyState, WebSocket.OPEN);
		});

		it('closes a connection when one turn delivers more bytes than the limit to a resource that reads every message', async () => {
			const { client, connects } = await admittedClient(readsEveryMessage);
			const large = Buffer.from(JSON.stringify({ padding: 'x'.repeat(PRE_VERDICT_MAX_BYTES / 4) }));
			for (let i = 0; i < 3; i++) serverSockets[0].ws.emit('message', large);
			// only this one crosses 4 MiB; not JSON: decoded, it would close with 1007
			serverSockets[0].ws.emit('message', Buffer.from('x'.repeat(PRE_VERDICT_MAX_BYTES / 2)));

			assert.strictEqual((await client.closed).code, MESSAGE_TOO_BIG);
			assert.ok(connects[0].received.length < 4);
		});

		it('refuses the message past the limit before decoding it', async () => {
			const { client } = await admittedClient(neverResponds);
			deliverInOneTurn(UNREAD_MAX_FRAMES);
			// not JSON: decoded, it would close with 1007
			serverSockets[0].ws.emit('message', Buffer.from('x'));

			assert.strictEqual((await client.closed).code, MESSAGE_TOO_BIG);
		});

		it('closes a connection whose resource iterates more slowly than its peer sends', async () => {
			const { client } = await admittedClient((connection, incomingMessages) =>
				(async function* () {
					for await (const message of incomingMessages) {
						await new Promise((resolve) => setTimeout(resolve, 10));
						connection.received.push(message);
						yield { echo: message };
					}
				})()
			);
			// what follows the refusal stays under REFUSED_MAX_DISCARDED_BYTES: past it the server resets the
			// socket, and on Windows the reset drops the close frame the client has not read yet
			for (let i = 0; i <= UNREAD_MAX_FRAMES + 2 * PRE_VERDICT_MAX_FRAMES; i++) {
				client.send(JSON.stringify({ sequence: i }));
			}

			assert.strictEqual((await client.closed).code, MESSAGE_TOO_BIG);
		});

		it('still refuses, returns the response and aborts when a close listener throws on the overflow', async () => {
			const response = countingResponse();
			const { listener } = restListener({
				respond: (connection, incomingMessages) => {
					incomingMessages.on('close', () => {
						throw new Error('close listener failed');
					});
					return response;
				},
			});
			let aborts = 0;
			accept = (ws, request) => {
				request._abort = () => aborts++;
				return listener(ws, request, Promise.resolve());
			};
			const escaped = [];
			const onUncaught = (error) => escaped.push(error);
			const mochaListeners = process.listeners('uncaughtException');
			process.removeAllListeners('uncaughtException');
			process.on('uncaughtException', onUncaught);
			let code;
			try {
				const client = await connectClient();
				await waitFor(() => serverSockets[0]);
				for (let i = 0; i <= UNREAD_MAX_FRAMES; i++) client.send(JSON.stringify({ sequence: i }));
				code = (await client.closed).code;
				await waitFor(() => aborts === 1 && response.returns === 1);
			} finally {
				process.off('uncaughtException', onUncaught);
				for (const mochaListener of mochaListeners) process.on('uncaughtException', mochaListener);
			}
			assert.strictEqual(code, MESSAGE_TOO_BIG);
			assert.deepStrictEqual(escaped, []);
		});
	});

	describe('REST, when an admitted connection closes', () => {
		it('aborts the request and returns the response when a close listener throws', async () => {
			const response = countingResponse();
			const listenerFailure = new Error('close listener failed');
			const { listener } = restListener({
				respond: (connection, incomingMessages) => {
					incomingMessages.on('close', () => {
						throw listenerFailure;
					});
					return response;
				},
			});
			let aborts = 0;
			accept = (ws, request) => {
				request._abort = () => aborts++;
				return listener(ws, request, Promise.resolve());
			};
			const escaped = [];
			const onUncaught = (error) => escaped.push(error);
			const mochaListeners = process.listeners('uncaughtException');
			process.removeAllListeners('uncaughtException');
			process.on('uncaughtException', onUncaught);
			try {
				const client = await connectClient();
				await waitFor(() => serverSockets[0]);
				client.close();
				await waitFor(() => aborts === 1 && response.returns === 1);
				await new Promise((resolve) => setImmediate(resolve));
			} finally {
				process.off('uncaughtException', onUncaught);
				for (const mochaListener of mochaListeners) process.on('uncaughtException', mochaListener);
			}
			assert.deepStrictEqual(escaped, []);
		});

		for (const [what, thrown, expectedReason] of [
			['an error', new Error('data listener failed at /srv/app'), 'Error: Internal Server Error'],
			['an object whose toString() is not a string', { toString: () => 42 }, 'Object: Internal Server Error'],
			['an error written for the client', new ClientError('Bad message'), 'ClientError: Bad message'],
		]) {
			it(`closes with 1011, keeping the worker up, when a data listener throws ${what}`, async () => {
				const escaped = [];
				const onUncaught = (error) => escaped.push(error);
				const mochaListeners = process.listeners('uncaughtException');
				process.removeAllListeners('uncaughtException');
				process.on('uncaughtException', onUncaught);
				let closed;
				try {
					const { client } = await admittedClient((connection, incomingMessages) => {
						incomingMessages.on('data', () => {
							throw thrown;
						});
						return countingResponse();
					});
					client.send(JSON.stringify({ sequence: 0 }));
					closed = await client.closed;
				} finally {
					process.off('uncaughtException', onUncaught);
					for (const mochaListener of mochaListeners) process.on('uncaughtException', mochaListener);
				}
				assert.deepStrictEqual(escaped, []);
				assert.strictEqual(closed.code, 1011);
				assert.strictEqual(closed.reason, expectedReason);
			});
		}

		for (const [what, thrown, expectedReason, expectedCode = 1011] of [
			[
				'an error that declares no status',
				new Error('ENOENT: open /srv/app/settings.json'),
				'Error: Internal Server Error',
			],
			['an error written for the client', new ClientError('No such widget'), 'ClientError: No such widget'],
			[
				'one with only a status',
				Object.assign(new Error('ENOENT: /srv/app'), { status: 403 }),
				'Error: Forbidden',
				3003,
			],
		]) {
			it(`closes with a reason that keeps a server path out when connect() throws ${what}`, async () => {
				const { listener } = restListener({
					respond: () => {
						throw thrown;
					},
				});
				accept = (ws, request) => listener(ws, request, Promise.resolve());
				const client = await connectClient();
				const closed = await client.closed;
				assert.deepStrictEqual(closed, { code: expectedCode, reason: expectedReason });
			});
		}

		for (const [when, respondWith] of [
			[
				'connect() throws it',
				(failure) => () => {
					throw failure;
				},
			],
			[
				'the subscription ends with it',
				(failure) => () => {
					const queue = new IterableEventQueue();
					setImmediate(() => queue.close(failure));
					return queue;
				},
			],
		]) {
			it(`closes with 1011 when ${when}, an error whose statusCode getter throws`, async () => {
				const getterFailure = new Error('statusCode getter failed');
				const failure = new Error('failed at /srv/app');
				Object.defineProperty(failure, 'statusCode', {
					get() {
						throw getterFailure;
					},
				});
				const unhandled = [];
				const onUnhandled = (reason) => reason === getterFailure && unhandled.push(reason);
				process.on('unhandledRejection', onUnhandled);
				let closed;
				try {
					const { listener } = restListener({ respond: respondWith(failure) });
					accept = (ws, request) => listener(ws, request, Promise.resolve());
					const client = await connectClient();
					closed = await client.closed.catch((error) => error);
				} finally {
					process.off('unhandledRejection', onUnhandled);
				}
				assert.deepStrictEqual(unhandled, []);
				assert.deepStrictEqual(closed, { code: 1011, reason: 'Error: Internal Server Error' });
			});
		}

		it('closes with a code and a reason from one read of the status', async () => {
			class FlakyStatusError extends Error {}
			const failure = new FlakyStatusError('failed at /srv/app');
			let reads = 0;
			Object.defineProperty(failure, 'statusCode', {
				get() {
					if (reads++ === 0) throw new Error('not ready');
					return 403;
				},
			});
			const { listener } = restListener({
				respond: () => {
					throw failure;
				},
			});
			accept = (ws, request) => listener(ws, request, Promise.resolve());
			const client = await connectClient();
			assert.deepStrictEqual(await client.closed, {
				code: 1011,
				reason: 'FlakyStatusError: Internal Server Error',
			});
		});

		it('fails the connection, after rows it sent, when the subscription ends with an error', async () => {
			const { listener } = restListener({
				respond: () => {
					const queue = new IterableEventQueue();
					setImmediate(() => {
						queue.send({ id: 1 });
						queue.close(new ClientError('The resume position is no longer retained', 410));
					});
					return queue;
				},
			});
			accept = (ws, request) => listener(ws, request, Promise.resolve());
			const client = await connectClient();
			const closed = await client.closed;
			assert.deepStrictEqual(client.messages, [{ id: 1 }]);
			assert.deepStrictEqual(closed, { code: 1011, reason: 'ClientError: The resume position is no longer retained' });
		});

		for (const [how, forward] of [
			[
				'with yield*',
				async function* (queue) {
					yield* queue;
				},
			],
			['through Readable.from', (queue) => Readable.from(queue)],
		]) {
			it(`fails the connection when a subscription a resource forwards ${how} ends with an error`, async () => {
				const { listener } = restListener({
					respond: () => {
						const queue = new IterableEventQueue();
						setImmediate(() => {
							queue.send({ id: 1 });
							setImmediate(() => queue.close(new ClientError('The resume position is no longer retained', 410)));
						});
						return forward(queue);
					},
				});
				accept = (ws, request) => listener(ws, request, Promise.resolve());
				const client = await connectClient();
				const closed = await client.closed;
				assert.deepStrictEqual(client.messages, [{ id: 1 }]);
				assert.deepStrictEqual(closed, {
					code: 1011,
					reason: 'ClientError: The resume position is no longer retained',
				});
			});
		}

		it('sends an Error a resource yields as a message, and keeps the connection', async () => {
			const { listener } = restListener({
				respond: () =>
					(async function* () {
						yield new Error('a value, not a failure');
						yield { id: 2 };
					})(),
			});
			accept = (ws, request) => listener(ws, request, Promise.resolve());
			const client = await connectClient();
			const closed = await client.closed;
			assert.deepStrictEqual(client.messages, [{}, { id: 2 }]);
			assert.notStrictEqual(closed.code, 1011);
		});

		/** A REST connection whose socket stays backed up; `onSend` runs after each message the server sends. */
		async function backedUpConnection(onSend) {
			let queue;
			const { listener } = restListener({ respond: () => (queue = new IterableEventQueue()) });
			const closes = [];
			const sent = [];
			const ws = {
				_socket: { writableNeedDrain: true, once() {}, off() {} },
				close(code, reason) {
					closes.push({ code, reason: `${reason}` });
					this.readyState = WebSocket.CLOSED;
				},
				send(message) {
					sent.push(message);
					onSend?.(queue, sent.length);
				},
				on: () => {},
				removeListener: () => {},
			};
			const headers = { 'content-type': 'application/json' };
			const request = {
				method: 'GET',
				url: '/Recorder',
				pathname: '/Recorder',
				ip: '127.0.0.1',
				isWebSocket: true,
				user: { role: { permission: { super_user: true } } },
				headers: { asObject: headers, get: (name) => headers[name.toLowerCase()] },
			};
			const handled = listener(ws, request, Promise.resolve());
			await waitFor(() => queue);
			return { queue, closes, sent, handled };
		}
		const gone = () => new ClientError('The resume position is no longer retained', 410);
		const goneClose = { code: 1011, reason: 'ClientError: The resume position is no longer retained' };

		it('fails a connection waiting for its socket to drain when the subscription ends with an error', async () => {
			const { queue, closes, sent, handled } = await backedUpConnection();
			queue.send({ id: 1 });
			await waitFor(() => sent.length === 1);
			queue.close(gone());
			await waitFor(() => closes.length > 0, { message: 'the failure closes a connection parked on drain' });
			assert.deepStrictEqual(closes, [goneClose]);
			await handled;
		});

		it('fails the connection when the subscription ends with an error while a message is being sent', async () => {
			const { queue, closes, handled } = await backedUpConnection((queue, count) => count === 1 && queue.close(gone()));
			queue.send({ id: 1 });
			await waitFor(() => closes.length > 0, { message: 'the failure closes the connection' });
			assert.deepStrictEqual(closes, [goneClose]);
			await handled;
		});

		it('fails the connection when a data listener on the subscription takes its error', async () => {
			const { queue, closes, sent, handled } = await backedUpConnection();
			queue.send({ id: 1 });
			await waitFor(() => sent.length === 1);
			queue.on('data', () => {});
			queue.close(gone());
			await waitFor(() => closes.length > 0, { message: 'the failure closes the connection' });
			assert.deepStrictEqual(closes, [goneClose]);
			await handled;
		});

		it('returns the response once when the server refuses a connection that then closes', async () => {
			const response = countingResponse();
			const { client } = await admittedClient(() => response);
			for (let i = 0; i <= UNREAD_MAX_FRAMES; i++) client.send(JSON.stringify({ sequence: i }));
			await client.closed;
			await waitFor(() => serverSockets[0].closed);

			assert.strictEqual(response.returns, 1);
		});

		it('ends a resource waiting for the next message when the peer disconnects', async () => {
			let ended = false;
			const { client } = await admittedClient((connection, incomingMessages) =>
				(async function* () {
					for await (const message of incomingMessages) yield { echo: message };
					ended = true;
				})()
			);
			client.send(JSON.stringify({ sequence: 0 }));
			await waitFor(() => client.messages.length === 1);
			client.close();
			await waitFor(() => ended);
		});

		it('ends a resource reading a backlog once it has read it, after the peer disconnects', async () => {
			let release;
			const gate = new Promise((resolve) => (release = resolve));
			const read = [];
			let ended = false;
			let closes = 0;
			let input;
			const { client } = await admittedClient((connection, incomingMessages) => {
				input = incomingMessages;
				incomingMessages.on('close', () => closes++);
				return (async function* () {
					try {
						for await (const message of incomingMessages) {
							read.push(message.sequence);
							if (message.sequence === 0) await gate;
						}
						yield { read: read.length };
					} finally {
						ended = true;
					}
				})();
			});
			client.send(JSON.stringify({ sequence: 0 }));
			await waitFor(() => read.length === 1);
			client.send(JSON.stringify({ sequence: 1 }));
			await waitFor(() => input.queue?.length === 1);
			client.close();
			await waitFor(() => closes === 1);
			release();
			await waitFor(() => ended);
			assert.deepStrictEqual(read, [0, 1]);
			assert.strictEqual(closes, 1);
		});

		it('catches a response whose return() rejects', async () => {
			const cleanupFailure = new Error('cleanup failed');
			const response = countingResponse();
			response.return = () => Promise.reject(cleanupFailure);
			const unhandled = [];
			const onUnhandled = (reason) => reason === cleanupFailure && unhandled.push(reason);
			process.on('unhandledRejection', onUnhandled);
			try {
				const { client } = await admittedClient(() => response);
				client.close();
				await waitFor(() => serverSockets[0].closed);
				await new Promise((resolve) => setTimeout(resolve, 20));
			} finally {
				process.off('unhandledRejection', onUnhandled);
			}
			assert.deepStrictEqual(unhandled, []);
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

		it('does not act on a CONNECT held for a connection that went over the limit, whatever the verdict', async () => {
			const listener = mqttListener();
			let admit;
			accept = (ws, request) => listener(ws, request, new Promise((resolve) => (admit = resolve)), () => {});
			let connected = 0;
			listener.events.on('connected', () => connected++);
			const peer = await connectDeafPeer('/', 'mqtt');
			peer.write(clientFrame(connectPacket('frame-admission-refused-connect'), 2));
			// with the CONNECT, the last of these crosses the limit, and nothing follows it
			for (let sent = 0; sent < PRE_VERDICT_MAX_BYTES; sent += MEBIBYTE) {
				peer.write(clientFrame(publishPacket(MEBIBYTE), 2));
			}
			await waitFor(() => serverSockets[0].ws.readyState === WebSocket.CLOSING);

			admit();
			// a second connection, admitted after the first's verdict: once its CONNECT is answered, the
			// first one's would have been counted too
			accept = (ws, request) => listener(ws, request, Promise.resolve(), () => {});
			const control = await connectClient('/', 'mqtt');
			control.removeAllListeners('message');
			let answer;
			control.on('message', (data) => (answer = data));
			control.send(connectPacket('frame-admission-control'));
			await waitFor(() => answer);
			// CONNACK, accepted: so the one session counted below is the control's
			assert.deepStrictEqual([...answer], [0x20, 2, 0, 0]);

			assert.strictEqual(connected, 1, 'the held CONNECT made no session');
		});

		it('holds many small packets sent before the verdict, and answers them once admitted', async () => {
			const listener = mqttListener();
			let admit;
			accept = (ws, request) => listener(ws, request, new Promise((resolve) => (admit = resolve)), () => {});
			const client = new WebSocket(`ws://127.0.0.1:${port}/`, 'mqtt');
			openClients.push(client);
			const packets = [];
			const parser = mqttPacket.parser({ protocolVersion: 4 });
			parser.on('packet', (packet) => packets.push(packet));
			client.on('message', (data) => parser.parse(data));
			await withDeadline(new Promise((resolve) => client.once('open', resolve)), 'the client to connect');
			const pings = Buffer.concat(Array.from({ length: 500 }, () => mqttPacket.generate({ cmd: 'pingreq' })));
			client.send(Buffer.concat([connectPacket('frame-admission-many-packets'), pings]));
			await waitFor(() => serverSockets[0].frames === 1);
			await new Promise((resolve) => setImmediate(resolve));
			assert.strictEqual(packets.length, 0, 'nothing is answered before the verdict');

			admit();

			await waitFor(() => packets.filter((packet) => packet.cmd === 'pingresp').length === 500);
			assert.strictEqual(packets[0].cmd, 'connack');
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
			await withDeadline(new Promise((resolve) => client.once('open', resolve)), 'the client to connect');
			// sent before the verdict, answered after it
			client.send(connectPacket('frame-admission-admitted'));
			await waitFor(() => serverSockets[0].frames === 1);
			assert.strictEqual(packets.length, 0);

			admit();
			await waitFor(() => packets.some((packet) => packet.cmd === 'connack'));
			client.send(mqttPacket.generate({ cmd: 'pingreq' }));
			await waitFor(() => packets.some((packet) => packet.cmd === 'pingresp'));
		});

		describe('before a CONNECT', () => {
			let parsed;
			let newPacket;
			const parserPrototype = Object.getPrototypeOf(mqttPacket.parser());
			beforeEach(() => {
				// every packet the server's parsers complete, from any connection
				parsed = 0;
				newPacket = parserPrototype._newPacket;
				parserPrototype._newPacket = function () {
					parsed++;
					return newPacket.call(this);
				};
			});
			afterEach(() => {
				parserPrototype._newPacket = newPacket;
			});
			const PACKETS = 1_000_000;
			const HEAP_ALLOWANCE = 64 * MEBIBYTE;

			/** Sends one message to an admitted connection and returns the heap it left held, in bytes. */
			async function heapHeldBy(client, message) {
				const { ws } = serverSockets[0];
				let heapAfter;
				// after the handler's own listener, so it samples what that listener left waiting
				await new Promise((resolve) => setImmediate(resolve));
				ws.on('message', () => (heapAfter = process.memoryUsage().heapUsed));
				global.gc?.();
				const heapBefore = process.memoryUsage().heapUsed;
				client.send(message);
				await waitFor(() => heapAfter !== undefined);
				return heapAfter - heapBefore;
			}

			for (const [name, packet] of [
				['PINGREQ', mqttPacket.generate({ cmd: 'pingreq' })],
				// acknowledgements take a path of their own, with no parser
				['PUBACK', mqttPacket.generate({ cmd: 'puback', messageId: 1 })],
			]) {
				it(`closes a connection whose first message is a million ${name} packets, and handles none`, async () => {
					const listener = mqttListener();
					accept = (ws, request) => listener(ws, request, Promise.resolve(), () => {});
					const client = await connectClient('/', 'mqtt');
					client.removeAllListeners('message');
					let answers = 0;
					client.on('message', () => answers++);
					const message = Buffer.alloc(packet.length * PACKETS);
					for (let offset = 0; offset < message.length; offset += packet.length) packet.copy(message, offset);

					const held = await heapHeldBy(client, message);

					await client.closed;
					assert.ok(parsed <= 1, `parsed ${parsed} packets from a connection that sent no CONNECT`);
					assert.strictEqual(answers, 0);
					assert.ok(held < HEAP_ALLOWANCE, `the message left ${held} bytes of heap held`);
				});
			}

			it('stops at the first packet behind a CONNECT it refused', async () => {
				const listener = mqttListener({ requireAuthentication: true });
				accept = (ws, request) => listener(ws, request, Promise.resolve(), () => {});
				const client = await connectClient('/', 'mqtt');
				client.removeAllListeners('message');
				const packets = [];
				const parser = mqttPacket.parser({ protocolVersion: 4 });
				parser.on('packet', (packet) => packets.push(packet));
				client.on('message', (data) => parser.parse(data));
				const ping = mqttPacket.generate({ cmd: 'pingreq' });
				const pings = Buffer.alloc(ping.length * PACKETS);
				for (let offset = 0; offset < pings.length; offset += ping.length) ping.copy(pings, offset);

				const held = await heapHeldBy(client, Buffer.concat([connectPacket('frame-admission-refused'), pings]));

				await client.closed;
				// the CONNECT, the packet that ended it, and the CONNACK this test's own parser read
				assert.ok(parsed <= 3, `parsed ${parsed} packets behind a refused CONNECT`);
				assert.ok(!packets.some((packet) => packet.cmd === 'pingresp'));
				assert.ok(held < HEAP_ALLOWANCE, `the message left ${held} bytes of heap held`);
			});

			const manyPings = () => {
				const ping = mqttPacket.generate({ cmd: 'pingreq' });
				const pings = Buffer.alloc(ping.length * PACKETS);
				for (let offset = 0; offset < pings.length; offset += ping.length) ping.copy(pings, offset);
				return pings;
			};

			it('stops at the first packet behind a CONNECT whose credentials are still being checked', async () => {
				const listener = mqttListener({ requireAuthentication: true });
				accept = (ws, request) => listener(ws, request, Promise.resolve(), () => {});
				const client = await connectClient('/', 'mqtt');
				client.removeAllListeners('message');
				let answers = 0;
				client.on('message', () => answers++);
				const connect = mqttPacket.generate({
					cmd: 'connect',
					protocolId: 'MQTT',
					protocolVersion: 4,
					clientId: 'frame-admission-bad-credentials',
					clean: true,
					username: 'frame-admission-no-such-user',
					password: Buffer.from('wrong'),
				});

				const held = await heapHeldBy(client, Buffer.concat([connect, manyPings()]));

				await client.closed;
				assert.ok(parsed <= 2, `parsed ${parsed} packets behind a CONNECT with bad credentials`);
				assert.strictEqual(answers, 0, 'no PINGRESP, and no CONNACK to a connection already ended');
				assert.ok(held < HEAP_ALLOWANCE, `the message left ${held} bytes of heap held`);
			});

			it('closes a connection that sends more packets than may wait behind an accepted CONNECT', async () => {
				const listener = mqttListener();
				accept = (ws, request) => listener(ws, request, Promise.resolve(), () => {});
				const client = await connectClient('/', 'mqtt');
				client.removeAllListeners('message');
				let pingResponses = 0;
				const parser = mqttPacket.parser({ protocolVersion: 4 });
				parser.on('packet', (packet) => packet.cmd === 'pingresp' && pingResponses++);
				client.on('message', (data) => parser.parse(data));

				const held = await heapHeldBy(
					client,
					Buffer.concat([connectPacket('frame-admission-behind-connect'), manyPings()])
				);

				await client.closed;
				// the CONNECT, those that may wait, the one that went over, and the CONNACK this test's parser may read
				assert.ok(parsed <= MAX_PACKETS_BEFORE_SESSION + 3, `parsed ${parsed} packets behind a pending CONNECT`);
				assert.strictEqual(pingResponses, 0);
				assert.ok(held < HEAP_ALLOWANCE, `the message left ${held} bytes of heap held`);
			});

			it('closes the connection after refusing its CONNECT', async () => {
				const listener = mqttListener({ requireAuthentication: true });
				accept = (ws, request) => listener(ws, request, Promise.resolve(), () => {});
				const client = await connectClient('/', 'mqtt');
				client.removeAllListeners('message');
				const packets = [];
				const parser = mqttPacket.parser({ protocolVersion: 4 });
				parser.on('packet', (packet) => packets.push(packet));
				client.on('message', (data) => parser.parse(data));
				await new Promise((resolve) => setImmediate(resolve));
				client.send(connectPacket('frame-admission-refused-alone'));

				await client.closed;
				assert.strictEqual(packets.length, 1);
				assert.strictEqual(packets[0].cmd, 'connack');
				assert.notStrictEqual(packets[0].returnCode, 0);
			});

			it('closes a connection at its second CONNECT, and checks no credentials for the rest', async () => {
				const listener = mqttListener({ requireAuthentication: true });
				accept = (ws, request) => listener(ws, request, Promise.resolve(), () => {});
				let authFailures = 0;
				listener.events.on('auth-failed', () => authFailures++);
				const client = await connectClient('/', 'mqtt');
				client.removeAllListeners('message');
				await new Promise((resolve) => setImmediate(resolve));
				const connect = connectPacket('frame-admission-repeated');
				client.send(Buffer.concat(Array.from({ length: 1000 }, () => connect)));

				await client.closed;
				assert.strictEqual(authFailures, 1);
				assert.ok(parsed <= 2, `parsed ${parsed} CONNECT packets`);
			});

			it('makes no session for a CONNECT that a second one overtook, nor serves what waited behind it', async () => {
				const listener = mqttListener();
				accept = (ws, request) => listener(ws, request, Promise.resolve(), () => {});
				let connected = 0;
				listener.events.on('connected', () => connected++);
				const client = await connectClient('/', 'mqtt');
				client.removeAllListeners('message');
				let answers = 0;
				client.on('message', () => answers++);
				await new Promise((resolve) => setImmediate(resolve));
				const connect = connectPacket('frame-admission-overtaken');
				const subscribe = mqttPacket.generate({
					cmd: 'subscribe',
					messageId: 1,
					subscriptions: [{ topic: 'frame-admission/1', qos: 0 }],
				});
				client.send(Buffer.concat([connect, subscribe, connect]));

				await client.closed;
				await waitFor(() => listener.sessions.size === 0);
				assert.strictEqual(connected, 0);
				assert.strictEqual(answers, 0);
			});

			it('closes a connection whose CONNECT is still incomplete past the byte limit', async () => {
				const listener = mqttListener();
				accept = (ws, request) => listener(ws, request, Promise.resolve(), () => {});
				const client = await connectClient('/', 'mqtt');
				// a CONNECT header announcing 64 MiB, which then arrives a mebibyte at a time
				client.send(Buffer.from([0x10, 0x80, 0x80, 0x80, 0x20]));
				let sent = 0;
				client.on('error', () => {});
				while (client.readyState === WebSocket.OPEN && sent <= MAX_BYTES_BEFORE_CONNECT + MEBIBYTE) {
					client.send(Buffer.alloc(MEBIBYTE));
					sent += MEBIBYTE;
					await new Promise((resolve) => setImmediate(resolve));
				}

				await client.closed;
				assert.ok(serverSockets[0].bytes <= MAX_BYTES_BEFORE_CONNECT + 2 * MEBIBYTE);
				assert.strictEqual(parsed, 0);
			});

			it('serves a CONNECT and the packets behind it in one message on an admitted connection', async () => {
				const listener = mqttListener();
				accept = (ws, request) => listener(ws, request, Promise.resolve(), () => {});
				const client = await connectClient('/', 'mqtt');
				client.removeAllListeners('message');
				const packets = [];
				const parser = mqttPacket.parser({ protocolVersion: 4 });
				parser.on('packet', (packet) => packets.push(packet));
				client.on('message', (data) => parser.parse(data));
				// past the verdict, so nothing here is a held frame
				await new Promise((resolve) => setImmediate(resolve));
				const pings = Buffer.concat(Array.from({ length: 200 }, () => mqttPacket.generate({ cmd: 'pingreq' })));
				client.send(Buffer.concat([connectPacket('frame-admission-pipelined'), pings]));

				await waitFor(() => packets.filter((packet) => packet.cmd === 'pingresp').length === 200);
				assert.strictEqual(packets[0].cmd, 'connack');
				assert.strictEqual(packets[0].returnCode, 0);
			});
		});
	});
});

describe('A REST registration with an invalid subProtocol', () => {
	it('throws before marking its route started, so a corrected one still registers its WebSocket handler', () => {
		const route = `/ws-invalid-subprotocol-${mountCounter++}`;
		const registrations = [];
		const scopeWith = (subProtocol) => ({
			resources: { getMatch: () => undefined },
			options: { getAll: () => ({ subProtocol }) },
			routeFor: () => ({ host: undefined, urlPath: route }),
			server: {
				http: () => registrations.push('http'),
				ws: (listener, options) => (registeredProtocolTokens(options?.subProtocol), registrations.push('ws'), []),
			},
		});
		assert.throws(() => handleRest(scopeWith('two words')), TypeError);
		assert.deepStrictEqual(registrations, []);
		handleRest(scopeWith('valid-token'));
		assert.deepStrictEqual(registrations, ['http', 'ws']);
	});
});
