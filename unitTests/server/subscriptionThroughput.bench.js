/**
 * Benchmark: messages per second delivered to subscribers that keep up, through the real REST WebSocket listener
 * (server/REST.ts behind a `ws` server) and the real MQTT TCP listener (server/mqtt.ts), over loopback. The clients
 * are raw sockets in this process that only count frames, so what is timed is the commit, the fan-out to each
 * subscription's queue, the transport's send loop and the socket writes.
 *
 * Each round publishes SUBSCRIPTION_THROUGHPUT_MESSAGES messages to one record, SUBSCRIPTION_THROUGHPUT_BATCH per
 * commit, to SUBSCRIPTION_THROUGHPUT_SUBSCRIBERS (comma list) connections, and ends when every connection has
 * every message. The publisher waits whenever the slowest connection is SUBSCRIPTION_THROUGHPUT_WINDOW messages
 * behind, so no queue comes near subscriptions.maxQueuedEvents. Reported per case, each the median over
 * SUBSCRIPTION_THROUGHPUT_ROUNDS rounds after one warm-up round, with deliveries counted across all connections:
 * - msg/s: deliveries per second of elapsed time, with the lowest and highest round, which other load on the
 *   machine and the commits' disk writes move;
 * - msg/s per thread CPU: deliveries per second of this thread's CPU time (process.threadCpuUsage), which is what
 *   the thread that commits, delivers and (here) reads the clients can sustain, whatever else the machine runs.
 * A manual run, not part of CI:
 *
 *   npm run build && npx mocha unitTests/server/subscriptionThroughput.bench.js
 *
 * SUBSCRIPTION_THROUGHPUT_OUT appends one JSON line per case, with each round's rates, for A/B runs
 * (SUBSCRIPTION_THROUGHPUT_LABEL tags it).
 */
// The live-subscription re-check (server/liveSubscriptionAuth.ts, read at load) would revoke the bench user, which
// has no hdb_user row, 30 s in.
process.env.HARPER_SUBSCRIPTION_REAUTH_INTERVAL_MS ??= String(24 * 60 * 60 * 1000);
const assert = require('node:assert');
const net = require('node:net');
const { appendFileSync } = require('node:fs');
const { EventEmitter } = require('node:events');
const { WebSocketServer } = require('ws');
const { generate } = require('mqtt-packet');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const Resources = require('#src/resources/Resources');
const { transaction } = require('#src/resources/transaction');
const { handleApplication: handleMqtt, bypassAuth } = require('#src/server/mqtt');
const { handleApplication: handleRest } = require('#src/server/REST');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
require('#src/server/serverHelpers/serverUtilities');

const SUBSCRIBERS = (process.env.SUBSCRIPTION_THROUGHPUT_SUBSCRIBERS ?? '1,50').split(',').map(Number);
const MESSAGES = Number(process.env.SUBSCRIPTION_THROUGHPUT_MESSAGES ?? 10_000);
const BATCH = Number(process.env.SUBSCRIPTION_THROUGHPUT_BATCH ?? 20);
const WINDOW = Number(process.env.SUBSCRIPTION_THROUGHPUT_WINDOW ?? 1000);
const ROUNDS = Number(process.env.SUBSCRIPTION_THROUGHPUT_ROUNDS ?? 7);
const ROUND_TIMEOUT_MS = Number(process.env.SUBSCRIPTION_THROUGHPUT_ROUND_TIMEOUT_MS ?? 120_000);
const TRANSPORTS = (process.env.SUBSCRIPTION_THROUGHPUT_TRANSPORTS ?? 'ws,mqtt').split(',');
const user = { username: 'subscription-throughput', role: { permission: { super_user: true } } };
const PUBLISH = 3;
const SUBACK = 9;
const turn = () => new Promise((resolve) => setImmediate(resolve));
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** `sizeOf(buffer, offset)` returns a frame's whole size, or 0 while its length prefix is incomplete. */
function frameCounter(sizeOf, onFrame) {
	let pending = null;
	return (data) => {
		const buffer = pending ? Buffer.concat([pending, data]) : data;
		let offset = 0;
		for (;;) {
			const size = sizeOf(buffer, offset);
			if (size === 0 || offset + size > buffer.length) break;
			onFrame(buffer[offset]);
			offset += size;
		}
		pending = offset < buffer.length ? buffer.subarray(offset) : null;
	};
}
function mqttPacketSize(buffer, offset) {
	let length = 0;
	let multiplier = 1;
	let index = offset + 1;
	let byte;
	do {
		if (index >= buffer.length) return 0;
		byte = buffer[index++];
		length += (byte & 0x7f) * multiplier;
		multiplier *= 128;
	} while (byte & 0x80);
	return index - offset + length;
}
/** A server-to-client WebSocket frame, which is never masked. */
function webSocketFrameSize(buffer, offset) {
	if (buffer.length - offset < 2) return 0;
	const length = buffer[offset + 1] & 0x7f;
	if (length < 126) return 2 + length;
	if (length === 126) return buffer.length - offset < 4 ? 0 : 4 + buffer.readUInt16BE(offset + 2);
	return buffer.length - offset < 10 ? 0 : 10 + Number(buffer.readBigUInt64BE(offset + 2));
}

describe('Subscription delivery throughput', function () {
	this.timeout(0);
	const results = [];
	const roundRates = [];
	const sockets = [];
	let T, name, restoreAuth, mqttServer, webSocketServer;

	before(async () => {
		setupTestDBPath();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
		name = 'SubscriptionThroughput';
		T = table({
			table: name,
			database: 'subscription_throughput',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
		});
		Resources.resources.set(name, T, { mqtt: true });
		restoreAuth = bypassAuth();

		let mqttListener;
		handleMqtt({
			options: { getAll: () => ({ network: { port: 1 } }) },
			server: {
				ws: () => [],
				socket: (fn) => ((mqttListener = fn), {}),
				mqtt: { sessions: new Set(), events: new EventEmitter() },
			},
		});
		mqttServer = net.createServer({ noDelay: true }, (socket) => mqttListener(socket));
		await new Promise((resolve) => mqttServer.listen(0, '127.0.0.1', resolve));

		let restListener;
		handleRest({
			resources: { getMatch: () => ({ path: name, Resource: T, relativeURL: '/' }) },
			options: { getAll: () => ({ webSocket: {} }) },
			routeFor: () => ({ urlPath: '/subscription-throughput' }),
			server: { http: () => {}, ws: (fn) => ((restListener = fn), []) },
		});
		const headers = {};
		webSocketServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
		webSocketServer.on('connection', (ws) => {
			restListener(
				ws,
				{
					method: 'GET',
					url: `/${name}/`,
					pathname: `/${name}/`,
					ip: '127.0.0.1',
					isWebSocket: true,
					user,
					headers: { asObject: headers, get: (header) => headers[header.toLowerCase()] },
				},
				Promise.resolve(undefined)
			);
		});
		await new Promise((resolve) => webSocketServer.on('listening', resolve));
	});
	after(async () => {
		restoreAuth?.();
		for (const socket of sockets) socket.destroy();
		mqttServer?.close();
		await new Promise((resolve) => webSocketServer?.close(resolve));
		console.log('\n  msg/s to subscribers that keep up:');
		console.table(results);
		if (process.env.SUBSCRIPTION_THROUGHPUT_OUT) {
			// every round's rate too, sorted: on a busy machine the fastest rounds are the ones nothing disturbed
			results.forEach((result, index) => {
				appendFileSync(
					process.env.SUBSCRIPTION_THROUGHPUT_OUT,
					JSON.stringify({ label: process.env.SUBSCRIPTION_THROUGHPUT_LABEL, ...result, ...roundRates[index] }) + '\n'
				);
			});
		}
	});

	/** Opens a connection that counts the messages delivered to it, in `client.received`. */
	const open = {
		async mqtt(index) {
			const socket = net.connect({ port: mqttServer.address().port, host: '127.0.0.1', noDelay: true });
			const client = { socket, received: 0, ready: false, closed: false };
			socket.on(
				'data',
				frameCounter(mqttPacketSize, (firstByte) => {
					const type = firstByte >> 4;
					if (type === PUBLISH) client.received++;
					else if (type === SUBACK) client.ready = true;
				})
			);
			socket.on('close', () => (client.closed = true));
			socket.write(
				generate({
					cmd: 'connect',
					protocolId: 'MQTT',
					protocolVersion: 4,
					clientId: `throughput-${index}-${Date.now()}`,
					clean: true,
				})
			);
			socket.write(
				generate({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: `${name}/r0`, qos: 0, rh: 2 }] })
			);
			return client;
		},
		async ws() {
			const socket = net.connect({ port: webSocketServer.address().port, host: '127.0.0.1', noDelay: true });
			const client = { socket, received: 0, ready: false, closed: false };
			const countFrames = frameCounter(webSocketFrameSize, () => client.received++);
			let handshake = Buffer.alloc(0);
			socket.on('data', (data) => {
				if (client.ready) return countFrames(data);
				handshake = Buffer.concat([handshake, data]);
				const end = handshake.indexOf('\r\n\r\n');
				if (end < 0) return;
				assert.match(handshake.toString('latin1', 0, 12), /^HTTP\/1\.1 101/);
				client.ready = true;
				if (handshake.length > end + 4) countFrames(handshake.subarray(end + 4));
			});
			socket.on('close', () => (client.closed = true));
			socket.write(
				'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
					'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
			);
			return client;
		},
	};

	const value = { value: 'x'.repeat(64) };
	function publish(count) {
		return transaction({}, async (context) => {
			for (let i = 0; i < count; i++) await T.publish('r0', value, context);
		});
	}

	for (const transport of TRANSPORTS) {
		for (const subscribers of SUBSCRIBERS) {
			it(`${transport}, ${subscribers} subscriber(s)`, async () => {
				const clients = [];
				for (let i = 0; i < subscribers; i++) clients.push(await open[transport](i));
				for (const client of clients) sockets.push(client.socket);
				await waitFor(() => clients.every((client) => client.ready), { timeout: 30_000 });
				// a WebSocket's subscription starts after its handshake, so publish until each has taken a message
				await waitFor(
					async () => {
						await publish(1);
						return clients.every((client) => client.received > 0);
					},
					{ timeout: 30_000 }
				);
				let published = 0;
				const slowest = () => {
					let least = Infinity;
					for (const client of clients) if (client.received < least) least = client.received;
					return least;
				};
				const total = () => clients.reduce((sum, client) => sum + client.received, 0);
				// nothing published so far is still on its way to a connection
				const settled = async () => {
					let last;
					do {
						last = total();
						await delay(50);
					} while (total() !== last);
					for (const client of clients) client.received = 0;
					published = 0;
				};
				const rates = [];
				const cpuRates = [];
				try {
					for (let round = 0; round <= ROUNDS; round++) {
						await settled();
						const cpuStart = process.threadCpuUsage();
						const start = performance.now();
						// a lost delivery or a closed connection fails the round instead of waiting on it for good
						const deadline = start + ROUND_TIMEOUT_MS;
						const waitWhile = async (behind) => {
							while (behind()) {
								assert.ok(!clients.some((client) => client.closed), 'a subscriber was disconnected');
								assert.ok(performance.now() < deadline, `a subscriber has only ${slowest()} of ${published} messages`);
								await turn();
							}
						};
						while (published < MESSAGES) {
							const count = Math.min(BATCH, MESSAGES - published);
							await publish(count);
							published += count;
							await waitWhile(() => published - slowest() > WINDOW);
						}
						await waitWhile(() => slowest() < MESSAGES);
						const seconds = (performance.now() - start) / 1000;
						const cpu = process.threadCpuUsage(cpuStart);
						const counts = clients.map((client) => (client.closed ? 'closed' : client.received));
						assert.ok(
							counts.every((count) => count === MESSAGES),
							`every subscriber stays connected and takes each message once: ${[...new Set(counts)]}`
						);
						if (round > 0) {
							rates.push((MESSAGES * subscribers) / seconds);
							cpuRates.push((MESSAGES * subscribers) / ((cpu.user + cpu.system) / 1e6));
						}
					}
				} finally {
					for (const client of clients) client.socket.destroy();
					await waitFor(() => clients.every((client) => client.closed), { timeout: 30_000 });
				}
				rates.sort((a, b) => a - b);
				cpuRates.sort((a, b) => a - b);
				results.push({
					transport,
					subscribers,
					'messages': MESSAGES,
					'msg/s': Math.round(rates[rates.length >> 1]),
					'lowest': Math.round(rates[0]),
					'highest': Math.round(rates[rates.length - 1]),
					'msg/s per thread CPU': Math.round(cpuRates[cpuRates.length >> 1]),
				});
				roundRates.push({ rounds: rates.map(Math.round), cpuRounds: cpuRates.map(Math.round) });
			});
		}
	}
});
