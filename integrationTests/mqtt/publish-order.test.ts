/**
 * harper#4614: a client that pipelines non-retained publishes to one topic, sending each without waiting for the
 * previous one's acknowledgement (mqtt.js's default), has them delivered to a subscriber in the order it sent them,
 * as MQTT 5 section 4.6 requires [MQTT-4.6.0-5]. Each publish commits its own transaction, and subscribers receive
 * messages in commit order, which for overlapping transactions can be either order.
 *
 * PUBLISH_ORDER_ROUNDS repeats each case on fresh topics, for checking the suite's reliability locally.
 *
 * Run:
 *   npm run test:integration -- "integrationTests/mqtt/publish-order.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual } from 'node:assert';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import mqtt, { type MqttClient } from 'mqtt';

import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';

const FIXTURE_PATH = resolve(import.meta.dirname, 'publish-order');
const MESSAGES = 2000;
const RECEIVE_MAXIMUM = 1000;
const ROUNDS = Number(process.env.PUBLISH_ORDER_ROUNDS ?? 1);
const DELIVERY_TIMEOUT_MS = 30_000;
const TEST_TIMEOUT_MS = 60_000;
// skipped where the sibling MQTT suites are
const skipSuite = process.env.HARPER_RUNTIME === 'bun' || process.platform === 'win32';

suite(
	'MQTT: one client’s pipelined publishes to a topic arrive in send order (harper#4614)',
	{ skip: skipSuite },
	(ctx: ContextWithHarper) => {
		let url = '';
		let topicSequence = 0;

		function connect(): Promise<MqttClient> {
			return new Promise((resolvePromise, reject) => {
				const client = mqtt.connect(url, {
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
					resolvePromise(client);
				});
			});
		}

		function end(client: MqttClient): Promise<void> {
			return new Promise((resolvePromise) => client.end(true, {}, () => resolvePromise()));
		}

		async function publishInOrder(qos: 0 | 1 | 2) {
			const topic = `PublishOrder/qos${qos}-${Date.now().toString(36)}-${++topicSequence}`;
			const subscriber = await connect();
			const publisher = await connect();
			try {
				const received: number[] = [];
				subscriber.on('message', (_topic, payload) => received.push(JSON.parse(payload.toString()).seq));
				await subscriber.subscribeAsync(topic, { qos: 1 });
				const acknowledgements: Promise<unknown>[] = [];
				// none waits on its own acknowledgement; QoS 1 and 2 keep within the Receive Maximum the CONNACK advertises
				for (let seq = 0; seq < MESSAGES; seq++) {
					if (qos > 0 && seq >= RECEIVE_MAXIMUM) await acknowledgements[seq - RECEIVE_MAXIMUM];
					acknowledgements.push(publisher.publishAsync(topic, JSON.stringify({ seq }), { qos, retain: false }));
				}
				await Promise.all(acknowledgements);
				const deadline = Date.now() + DELIVERY_TIMEOUT_MS;
				while (received.length < MESSAGES && Date.now() < deadline) await sleep(20);
				const outOfOrder = received.filter((seq, index) => index > 0 && seq < received[index - 1]).length;
				deepStrictEqual(
					received,
					Array.from({ length: MESSAGES }, (_, seq) => seq),
					`received ${received.length} of ${MESSAGES}, ${outOfOrder} after a later publish`
				);
			} finally {
				await end(publisher);
				await end(subscriber);
			}
		}

		before(async () => {
			await setupHarperWithFixture(ctx, FIXTURE_PATH);
			url = `mqtt://${ctx.harper.hostname}:1883`;
		});

		after(async () => {
			await teardownHarper(ctx);
		});

		for (let round = 1; round <= ROUNDS; round++) {
			const suffix = ROUNDS > 1 ? ` (round ${round})` : '';
			const options = { timeout: TEST_TIMEOUT_MS };
			test(`QoS 1 publishes sent without waiting for PUBACK are delivered in send order${suffix}`, options, () =>
				publishInOrder(1)
			);
			test(`QoS 0 publishes are delivered in send order${suffix}`, options, () => publishInOrder(0));
			test(`QoS 2 publishes sent without waiting for PUBCOMP are delivered in send order${suffix}`, options, () =>
				publishInOrder(2)
			);
		}
	}
);
