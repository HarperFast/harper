/**
 * harper#3033: a client may send packets right behind its CONNECT without waiting for the CONNACK (MQTT 3.1.1 and
 * 5.0, section 3.1.4). When the CONNECT carries a username and password, Harper checks them before it has a session,
 * and a packet that arrived meanwhile used to close the connection. It now waits for the CONNECT and is served once
 * the CONNECT is accepted, or dropped with a refused one.
 *
 * The clients here are raw sockets, since mqtt.js sends nothing before it has the CONNACK.
 *
 * PIPELINED_CONNECT_ITERATIONS repeats the accepted case. Run the suite under both engines:
 *   npm run test:integration -- "integrationTests/mqtt/pipelined-connect.test.ts"
 *   HARPER_STORAGE_ENGINE=lmdb npm run test:integration -- "integrationTests/mqtt/pipelined-connect.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { createConnection } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import mqtt, { type MqttClient } from 'mqtt';
import mqttPacket from 'mqtt-packet';
import WebSocket from 'ws';

import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';

const FIXTURE_PATH = resolve(import.meta.dirname, 'pipelined-connect');
const ITERATIONS = Number(process.env.PIPELINED_CONNECT_ITERATIONS ?? 20);
const WAIT_MS = 10_000;
const BAD_CREDENTIALS = 0x86;
const BAD_CREDENTIALS_311 = 4;
// the sibling MQTT suites skip these runtimes
const skipSuite = process.env.HARPER_RUNTIME === 'bun' || process.platform === 'win32';

type Transport = 'tcp' | 'websocket';

/** A client that writes whatever the test hands it, in the reads the test chooses. */
class RawClient {
	packets: any[] = [];
	closed = false;
	#write: (buffer: Buffer) => void;
	#close: () => void;
	#parser: ReturnType<typeof mqttPacket.parser>;
	protocolVersion: 4 | 5;

	constructor(transport: Transport, ctx: ContextWithHarper, protocolVersion: 4 | 5) {
		this.protocolVersion = protocolVersion;
		this.#parser = mqttPacket.parser({ protocolVersion });
		this.#parser.on('packet', (packet: any) => this.packets.push(packet));
		if (transport === 'tcp') {
			const socket = createConnection({ host: ctx.harper.hostname, port: 1883 });
			socket.on('data', (buffer: Buffer) => this.#parser.parse(buffer));
			socket.on('close', () => (this.closed = true));
			socket.on('error', () => {});
			this.#write = (buffer) => socket.write(buffer);
			this.#close = () => socket.destroy();
		} else {
			const socket = new WebSocket(ctx.harper.httpURL.replace(/^http/, 'ws'), 'mqtt');
			const opened = new Promise<void>((resolveOpen) => socket.once('open', () => resolveOpen()));
			socket.on('message', (data: any) => this.#parser.parse(Buffer.isBuffer(data) ? data : Buffer.from(data)));
			socket.on('close', () => (this.closed = true));
			socket.on('error', () => (this.closed = true));
			this.#write = (buffer) => void opened.then(() => socket.send(buffer));
			this.#close = () => socket.terminate();
		}
	}

	/** One write per packet, as a client does that sends each as soon as it has built it. */
	writeEach(...packets: Buffer[]) {
		for (const packet of packets) this.#write(packet);
	}

	/** All the packets in one write, so the server reads them in a single turn. */
	writeTogether(...packets: Buffer[]) {
		this.#write(Buffer.concat(packets));
	}

	generate(packet: Record<string, unknown>): Buffer {
		return mqttPacket.generate(packet as any, { protocolVersion: this.protocolVersion }) as Buffer;
	}

	async until(condition: () => unknown, what: string) {
		const deadline = Date.now() + WAIT_MS;
		while (!condition()) {
			if (Date.now() > deadline) throw new Error(`no ${what} within ${WAIT_MS} ms; got ${this.describe()}`);
			await sleep(10);
		}
	}

	describe() {
		return `[${this.packets.map((packet) => packet.cmd).join(', ')}]${this.closed ? ' and the connection closed' : ''}`;
	}

	packetsOf(cmd: string) {
		return this.packets.filter((packet) => packet.cmd === cmd);
	}

	end() {
		this.#close();
	}
}

suite(
	'MQTT: packets sent right behind a CONNECT that carries credentials (harper#3033)',
	{ skip: skipSuite },
	(ctx: ContextWithHarper) => {
		let watcher: MqttClient;
		let runId = '';
		let sequence = 0;
		const watched = new Map<string, any[]>();

		const basicAuthorization = () =>
			'Basic ' + Buffer.from(`${ctx.harper.admin.username}:${ctx.harper.admin.password}`).toString('base64');

		function connectPacket(client: RawClient, clientId: string, password = ctx.harper.admin.password) {
			return client.generate({
				cmd: 'connect',
				protocolId: 'MQTT',
				protocolVersion: client.protocolVersion,
				clean: true,
				clientId,
				keepalive: 60,
				username: ctx.harper.admin.username,
				password: Buffer.from(password),
			});
		}

		const subscribePacket = (client: RawClient, topic: string) =>
			client.generate({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic, qos: 1 }] });

		const publishPacket = (client: RawClient, topic: string, value: unknown) =>
			client.generate({
				cmd: 'publish',
				topic,
				payload: Buffer.from(JSON.stringify(value)),
				qos: 1,
				messageId: 2,
				retain: false,
			});

		const topicName = (what: string) => `PipelinedConnect/${what}-${runId}-${++sequence}`;

		/** What the watcher has been sent on `topic`, waited for. */
		async function watchedOn(topic: string, count = 1) {
			const deadline = Date.now() + WAIT_MS;
			while ((watched.get(topic)?.length ?? 0) < count) {
				if (Date.now() > deadline) throw new Error(`the watcher was sent nothing on ${topic}`);
				await sleep(10);
			}
			return watched.get(topic)!;
		}

		before(async () => {
			await setupHarperWithFixture(ctx, FIXTURE_PATH, {
				config: { authentication: { authorizeLocal: false }, mqtt: { requireAuthentication: false } },
			});
			runId = Date.now().toString(36);
			watcher = await new Promise<MqttClient>((resolveClient, reject) => {
				const client = mqtt.connect(`mqtt://${ctx.harper.hostname}:1883`, {
					protocolVersion: 5,
					reconnectPeriod: 0,
					connectTimeout: 8_000,
					clean: true,
					username: ctx.harper.admin.username,
					password: ctx.harper.admin.password,
				});
				client.once('error', (error) => {
					client.end(true);
					reject(error);
				});
				client.once('connect', () => {
					client.on('error', () => {});
					resolveClient(client);
				});
			});
			watcher.on('message', (topic, payload) => {
				const sent = watched.get(topic) ?? [];
				sent.push(JSON.parse(payload.toString()));
				watched.set(topic, sent);
			});
			await watcher.subscribeAsync('PipelinedConnect/#', { qos: 1 });
		});

		after(async () => {
			await new Promise<void>((resolveEnd) => (watcher ? watcher.end(true, {}, () => resolveEnd()) : resolveEnd()));
			await teardownHarper(ctx);
		});

		for (const transport of ['tcp', 'websocket'] as Transport[]) {
			test(
				`${transport}: a SUBSCRIBE and a PUBLISH behind a CONNECT with a password are served (${ITERATIONS} iterations)`,
				{
					timeout: 120_000,
				},
				async () => {
					for (let iteration = 0; iteration < ITERATIONS; iteration++) {
						const client = new RawClient(transport, ctx, 5);
						const subscribed = topicName('subscribed');
						const published = topicName('published');
						const clientId = `pipelined-${runId}-${sequence}`;
						const packets = [
							connectPacket(client, clientId),
							subscribePacket(client, subscribed),
							publishPacket(client, published, { iteration }),
						];
						// alternate one read with the packets in it and a write for each
						if (iteration % 2 === 0) client.writeTogether(...packets);
						else client.writeEach(...packets);
						try {
							await client.until(
								() =>
									client.packetsOf('connack').length &&
									client.packetsOf('suback').length &&
									client.packetsOf('puback').length,
								'CONNACK, SUBACK and PUBACK'
							);
							strictEqual(client.packets[0].cmd, 'connack', 'the CONNACK is the first thing sent');
							strictEqual(client.packets[0].reasonCode, 0);
							deepStrictEqual(client.packetsOf('suback')[0].granted, [1]);
							strictEqual(client.packetsOf('puback')[0].reasonCode, 0);
							const [delivered] = await watchedOn(published);
							strictEqual(delivered.iteration, iteration, 'the publish behind the CONNECT was delivered');

							// the subscription made behind the CONNECT is live
							await watcher.publishAsync(subscribed, JSON.stringify({ iteration, from: 'watcher' }), { qos: 1 });
							await client.until(
								() => client.packetsOf('publish').some((packet) => packet.topic === subscribed),
								`a PUBLISH on ${subscribed}`
							);
						} finally {
							client.end();
						}
					}
				}
			);
		}

		for (const transport of ['tcp', 'websocket'] as Transport[]) {
			for (const protocolVersion of [5, 4] as const) {
				test(
					`${transport}: a wrong password is refused, and nothing queued behind it takes effect (MQTT v${protocolVersion === 5 ? 5 : '3.1.1'})`,
					{
						timeout: 60_000,
					},
					async () => {
						const client = new RawClient(transport, ctx, protocolVersion);
						const refusedTopic = topicName('refused');
						const sentinel = topicName('sentinel');
						const packets = [
							connectPacket(client, `refused-${runId}-${sequence}`, 'not-the-password'),
							subscribePacket(client, refusedTopic),
							publishPacket(client, refusedTopic, { poison: true }),
						];
						client.writeTogether(...packets);
						await client.until(() => client.closed, 'close of a refused connection');
						deepStrictEqual(
							client.packets.map((packet) => packet.cmd),
							['connack'],
							'a refusal is answered by its CONNACK alone'
						);
						const [connack] = client.packets;
						if (protocolVersion === 5) strictEqual(connack.reasonCode, BAD_CREDENTIALS);
						else strictEqual(connack.returnCode, BAD_CREDENTIALS_311);

						// the watcher is sent in commit order, so a message that took effect before the sentinel shows up first
						await watcher.publishAsync(sentinel, JSON.stringify({ sentinel: true }), { qos: 1 });
						await watchedOn(sentinel);
						strictEqual(watched.get(refusedTopic), undefined, 'a publish behind a refused CONNECT was delivered');
						const record = await fetch(`${ctx.harper.httpURL}/${refusedTopic}`, {
							headers: { authorization: basicAuthorization() },
						});
						strictEqual(record.status, 404, 'a publish behind a refused CONNECT was stored');
						ok(client.closed);
					}
				);
			}
		}
	}
);
