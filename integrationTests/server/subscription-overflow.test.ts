/**
 * harper#1566: a subscriber that stops reading while its table takes writes is disconnected once more than
 * subscriptions.maxQueuedEvents events wait for it, instead of holding them in the server's heap. Stalled SSE, REST
 * WebSocket, MQTT 5, MQTT 3.1.1 and durable MQTT subscribers share one table with a healthy subscriber on each
 * transport, while the fixture's worker publishes in rounds.
 *
 *   npm run test:integration -- "integrationTests/server/subscription-overflow.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { ok, strictEqual, deepStrictEqual, match } from 'node:assert';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import mqtt, { type MqttClient } from 'mqtt';
import { generate, parser as packetParser } from 'mqtt-packet';
import WebSocket from 'ws';
import {
	setupHarperWithFixture,
	teardownHarper,
	sendOperation,
	type ContextWithHarper,
} from '@harperfast/integration-testing';
import { parseSseBlocks } from '../utils/sseStream.ts';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient } from '../apiTests/utils/client.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'subscription-overflow');
const LIMIT = 1000;
const WARMUP = 10;
// each round queues far more than the limit behind a stalled reader, past what its socket buffers absorb
const ROUND = 3000;
const ROUNDS = 3;
const FILLER = 8000;
const TOTAL = WARMUP + ROUND * ROUNDS;
const MB = 1024 * 1024;

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

suite(
	'A subscriber that falls past subscriptions.maxQueuedEvents is disconnected (harper#1566)',
	// mqtt.js's WebSocket transport doesn't complete CONNACK on Bun, the same skip the MQTT suites carry
	{ skip: process.platform === 'win32' || process.env.HARPER_RUNTIME === 'bun' },
	(ctx: ContextWithHarper) => {
		let restBase = '';
		let mqttURL = '';
		let authorization = '';
		const cleanup: Array<() => void> = [];

		async function waitFor<T>(condition: () => T | Promise<T>, what: string, timeout = 60_000): Promise<T> {
			const deadline = Date.now() + timeout;
			for (;;) {
				const result = await condition();
				if (result) return result;
				if (Date.now() > deadline) throw new Error(`Timed out after ${timeout}ms waiting for ${what}`);
				await sleep(50);
			}
		}

		async function heap(): Promise<number> {
			const response = await fetch(`${restBase}/HeapProbe/`, { headers: { Authorization: authorization } });
			const body = await response.json();
			ok(body.collected, 'the worker exposes gc (threads.v8Flags --expose-gc)');
			return body.heapUsed;
		}

		async function flood(from: number, count: number, size: number) {
			const response = await fetch(`${restBase}/Flood/`, {
				method: 'POST',
				headers: { 'Authorization': authorization, 'Content-Type': 'application/json' },
				body: JSON.stringify({ from, count, size }),
			});
			ok(response.ok, `POST /Flood answered ${response.status}`);
		}

		function sse() {
			const url = new URL(`${restBase}/Feed/`);
			const lib = url.protocol === 'https:' ? https : http;
			const stream = { raw: '', seqs: new Set<number>(), ended: false, response: undefined as any };
			const request = lib.request(
				url,
				{
					headers: { Authorization: authorization, Accept: 'text/event-stream' },
					rejectUnauthorized: false,
				} as any,
				(response) => {
					stream.response = response;
					response.setEncoding('utf8');
					response.on('data', (chunk: string) => {
						stream.raw += chunk;
						// count message events as they arrive, without holding the whole body for a healthy reader
						const end = stream.raw.lastIndexOf('\n\n');
						if (end < 0) return;
						for (const frame of parseSseBlocks(stream.raw.slice(0, end))) {
							if (frame.event === 'harper-error') (stream as any).error = frame;
							else if (frame.data) {
								const seq = JSON.parse(frame.data).value?.seq;
								if (typeof seq === 'number') stream.seqs.add(seq);
							}
						}
						stream.raw = stream.raw.slice(end + 2);
					});
					response.on('end', () => (stream.ended = true));
					response.on('error', () => {});
				}
			);
			request.setTimeout(0);
			request.on('error', () => {});
			request.end();
			cleanup.push(() => request.destroy());
			return stream;
		}

		/** A JSON response a custom GET streams a subscription through, which has no error frame of its own. */
		function json() {
			const url = new URL(`${restBase}/FeedStream/`);
			const lib = url.protocol === 'https:' ? https : http;
			const stream = {
				seqs: new Set<number>(),
				tail: '',
				ended: false,
				closed: false,
				complete: true,
				response: undefined as any,
			};
			const request = lib.request(
				url,
				{ headers: { Authorization: authorization, Accept: 'application/json' }, rejectUnauthorized: false } as any,
				(response) => {
					stream.response = response;
					response.setEncoding('utf8');
					response.on('data', (chunk: string) => {
						const text = stream.tail + chunk;
						for (const [, seq] of text.matchAll(/"seq":(\d+)/g)) stream.seqs.add(Number(seq));
						stream.tail = text.slice(-16);
					});
					response.on('end', () => (stream.ended = true));
					response.on('error', () => {});
					response.on('close', () => {
						stream.closed = true;
						stream.complete = response.complete;
					});
				}
			);
			request.setTimeout(0);
			request.on('error', () => {});
			request.end();
			cleanup.push(() => request.destroy());
			return stream;
		}

		function webSocket() {
			const ws = new WebSocket(`${restBase.replace(/^http/, 'ws')}/Feed/`, {
				headers: { Authorization: authorization },
				rejectUnauthorized: false,
			});
			const client = { ws, seqs: new Set<number>(), close: undefined as undefined | { code: number; reason: string } };
			ws.on('message', (data) => {
				const seq = JSON.parse(data.toString()).value?.seq;
				if (typeof seq === 'number') client.seqs.add(seq);
			});
			ws.on('close', (code, reason) => (client.close = { code, reason: reason.toString() }));
			ws.on('error', () => {});
			cleanup.push(() => ws.terminate());
			return client;
		}

		/** MQTT over WebSocket with raw packets, so the test decides when it reads and what it acknowledges. */
		async function rawMqtt(clientId: string, protocolVersion: 4 | 5, clean: boolean) {
			const ws = new WebSocket(mqttURL, 'mqtt', {
				headers: { Authorization: authorization },
				rejectUnauthorized: false,
			});
			const client = {
				ws,
				seqs: new Set<number>(),
				packets: [] as any[],
				closed: false,
				acknowledges: true,
			};
			const parse = packetParser({ protocolVersion });
			const send = (packet: any) => ws.send(generate(packet, { protocolVersion }));
			parse.on('packet', (packet) => {
				if (packet.cmd === 'publish') {
					client.seqs.add(JSON.parse(packet.payload.toString()).seq);
					if (packet.qos === 1 && client.acknowledges) send({ cmd: 'puback', messageId: packet.messageId });
				} else client.packets.push(packet);
			});
			ws.on('message', (data) => parse.parse(data as Buffer));
			ws.on('close', () => (client.closed = true));
			ws.on('error', () => {});
			cleanup.push(() => ws.terminate());
			await new Promise((resolveOpen, reject) => {
				ws.once('open', resolveOpen);
				ws.once('error', reject);
			});
			send({ cmd: 'connect', protocolId: 'MQTT', protocolVersion, clientId, clean });
			await waitFor(() => client.packets.some((packet) => packet.cmd === 'connack'), `CONNACK for ${clientId}`);
			send({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: 'Feed/#', qos: 1 }] });
			await waitFor(() => client.packets.some((packet) => packet.cmd === 'suback'), `SUBACK for ${clientId}`);
			return client;
		}

		function healthyMqtt(clientId: string, clean = true) {
			return new Promise<{ client: MqttClient; seqs: Set<number> }>((resolveClient, reject) => {
				const seqs = new Set<number>();
				const client = mqtt.connect(mqttURL, {
					protocolVersion: 5,
					clientId,
					clean,
					reconnectPeriod: 0,
					connectTimeout: 10_000,
					username: ctx.harper.admin.username,
					password: ctx.harper.admin.password,
				});
				client.on('message', (_topic, payload) => seqs.add(JSON.parse(payload.toString()).seq));
				client.once('connect', () => {
					client.subscribe('Feed/#', { qos: 1 }, (error) => (error ? reject(error) : resolveClient({ client, seqs })));
				});
				client.once('error', reject);
				cleanup.push(() => client.end(true));
			});
		}

		/** Stops reading the client's socket, so the server's writes back up and its subscription's queue grows. */
		const stall = (socket: any) => socket.pause();
		const unstall = (socket: any) => socket.resume();

		before(async () => {
			await setupHarperWithFixture(ctx, FIXTURE_PATH, {
				config: {
					threads: { count: 1, v8Flags: ['--expose-gc'] },
					subscriptions: { maxQueuedEvents: LIMIT },
					analytics: { aggregatePeriod: 1 },
				},
				env: {},
			});
			const client = createApiClient(ctx.harper);
			restBase = client.restURL;
			authorization = client.headers.Authorization as string;
			mqttURL = `${restBase.replace(/^http/, 'ws')}/mqtt`;
			await waitFor(
				async () => (await fetch(`${restBase}/Feed/m0`, { headers: { Authorization: authorization } })).status === 404,
				'the fixture table route'
			);
		});

		after(async () => {
			for (const close of cleanup.splice(0)) {
				try {
					close();
				} catch {}
			}
			await teardownHarper(ctx);
		});

		test('each stalled subscriber is disconnected with its reason, healthy ones get every event, and the heap stays bounded', async () => {
			const startTime = Date.now();

			const healthySse = sse();
			const healthyWs = webSocket();
			const healthy = await healthyMqtt(`healthy-${startTime}`);
			const stalledSse = sse();
			const stalledJson = json();
			const stalledWs = webSocket();
			const stalledMqtt5 = await rawMqtt(`stalled5-${startTime}`, 5, true);
			const stalledMqtt311 = await rawMqtt(`stalled311-${startTime}`, 4, true);
			const durableId = `durable-${startTime}`;
			const durable = await rawMqtt(durableId, 5, false);
			await waitFor(
				() => healthyWs.ws.readyState === WebSocket.OPEN && stalledWs.ws.readyState === WebSocket.OPEN,
				'the WebSockets'
			);

			// every subscriber, stalled ones included, is live: each receives (and the durable one acknowledges) these
			await flood(0, WARMUP, 0);
			const subscribers = {
				healthySse,
				healthyWs,
				healthy,
				stalledSse,
				stalledJson,
				stalledWs,
				stalledMqtt5,
				stalledMqtt311,
				durable,
			};
			await waitFor(
				() => Object.values(subscribers).every(({ seqs }) => seqs.size === WARMUP),
				'every subscriber to receive the warm-up'
			);
			// taken with every transport's code loaded and every subscriber live, so teardown is compared like for like
			const baseline = await heap();
			durable.acknowledges = false;
			stall(stalledSse.response.socket);
			stall(stalledJson.response.socket);
			stall((stalledWs.ws as any)._socket);
			for (const client of [stalledMqtt5, stalledMqtt311, durable]) stall((client.ws as any)._socket);

			const heaps: number[] = [];
			for (let round = 0; round < ROUNDS; round++) {
				await flood(WARMUP + round * ROUND, ROUND, FILLER);
				// the round has reached every healthy subscriber, so it has been delivered or queued for every stalled one
				await waitFor(
					() => [healthySse, healthyWs, healthy].every(({ seqs }) => seqs.size === WARMUP + (round + 1) * ROUND),
					`healthy subscribers to receive round ${round}`
				);
				heaps.push(await heap());
			}
			const growth = heaps[ROUNDS - 1] - heaps[0];
			const written = ((ROUNDS - 1) * ROUND * FILLER) / MB;
			ok(
				growth < 16 * MB,
				`the heap grew ${(growth / MB).toFixed(1)}MB over ${written.toFixed(0)}MB of writes after the first round (${heaps.map((bytes) => (bytes / MB).toFixed(1)).join(', ')}MB)`
			);
			for (const { seqs } of [healthySse, healthyWs, healthy])
				deepStrictEqual(
					[...seqs].sort((a, b) => a - b),
					range(0, TOTAL)
				);

			for (const socket of [
				stalledSse.response.socket,
				stalledJson.response.socket,
				(stalledWs.ws as any)._socket,
				...[stalledMqtt5, stalledMqtt311, durable].map((client) => (client.ws as any)._socket),
			])
				unstall(socket);

			await waitFor(() => stalledSse.ended, 'the stalled SSE stream to end');
			const sseError = (stalledSse as any).error;
			ok(sseError, 'the stalled SSE stream ends with a harper-error event');
			const sseReason = JSON.parse(sseError.data);
			deepStrictEqual(
				{ error: sseReason.error, status: sseReason.status },
				{ error: 'SUBSCRIPTION_OVERFLOW', status: 503 }
			);
			strictEqual(sseError.id, undefined, 'the client keeps its Last-Event-ID');
			ok(stalledSse.seqs.size < TOTAL, 'what was queued for it was not sent');

			await waitFor(() => stalledJson.closed, 'the stalled JSON response to close');
			ok(!stalledJson.ended && !stalledJson.complete, 'the JSON response is cut off, not completed');

			await waitFor(() => stalledWs.close, 'the stalled WebSocket to close');
			strictEqual(stalledWs.close!.code, 1013);
			match(stalledWs.close!.reason, /^SubscriptionOverflowError: /);

			for (const client of [stalledMqtt5, durable]) {
				await waitFor(() => client.closed, 'a stalled MQTT 5 connection to close');
				const disconnect = client.packets.find((packet) => packet.cmd === 'disconnect');
				ok(disconnect, 'an MQTT 5 subscriber is sent DISCONNECT');
				strictEqual(disconnect.reasonCode, 0x97, 'Quota exceeded');
				match(disconnect.properties?.reasonString ?? '', /subscriptions\.maxQueuedEvents/);
			}
			await waitFor(() => stalledMqtt311.closed, 'the stalled MQTT 3.1.1 connection to close');
			ok(!stalledMqtt311.packets.some((packet) => packet.cmd === 'disconnect'), 'MQTT 3.1.1 has no server DISCONNECT');

			const resumed = await healthyMqtt(durableId, false);
			await waitFor(
				() => range(WARMUP, TOTAL).every((seq) => resumed.seqs.has(seq)),
				'the durable session to catch up',
				120_000
			);
			resumed.client.end(true);

			let counts: Record<string, number> = {};
			await waitFor(
				async () => {
					const rows = await sendOperation(ctx.harper, {
						operation: 'get_analytics',
						metric: 'subscription-overflow',
						start_time: startTime,
					});
					counts = {};
					for (const row of rows) counts[row.path] = (counts[row.path] ?? 0) + row.count;
					return counts.sse >= 1 && counts.ws >= 1 && counts.mqtt >= 3;
				},
				'the overflows to be counted by transport',
				30_000
			);
			deepStrictEqual(counts, { sse: 1, ws: 1, mqtt: 3 });

			healthyWs.ws.close();
			healthy.client.end();
			healthySse.response.destroy();
			await sleep(1000);
			const after = await heap();
			ok(
				after - baseline < 16 * MB,
				`the heap is ${((after - baseline) / MB).toFixed(1)}MB above its baseline after every subscriber closed`
			);
			console.log(
				`subscription-overflow heap: baseline ${(baseline / MB).toFixed(1)}MB, rounds ${heaps.map((bytes) => (bytes / MB).toFixed(1)).join(', ')}MB, after teardown ${(after / MB).toFixed(1)}MB`
			);
		});
	}
);
