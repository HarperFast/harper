/**
 * harper#5215: a durable QoS 2 publisher whose connection drops with publishes still queued behind one another, and
 * that resumes its session on another worker thread, has each message published once. Two threads each run the MQTT
 * TCP listener on a port of their own over one store, so the client chooses its thread by port. The first thread
 * holds the head of the topic's queue open, so every QoS 2 publish behind it is still waiting its turn when the
 * connection drops, and the head is released only after the session has resumed on the second thread. A second
 * case leaves the first thread's socket open, as when the client's network path changes.
 * CROSS_THREAD_RESUME_ROUNDS repeats the case, for checking its reliability locally.
 */
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const { setTimeout: delay } = require('node:timers/promises');
const mqtt = require('mqtt');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
const { startListener } = require('./fixtures/mqttListenerThread.cjs');

const DATABASE = 'mqtt_cross_thread_resume';
const TABLE = 'CrossThreadResume';
const MESSAGES = 50;
const RECONNECT_MS = 20;
const SESSION_TAKEN_OVER = 0x8e;
const ROUNDS = Number(process.env.CROSS_THREAD_RESUME_ROUNDS ?? 1);

describe('MQTT durable QoS 2 publisher resuming on another thread (harper#5215)', function () {
	this.timeout(60_000);
	let first;
	let worker;
	let secondPort;
	let clients = [];
	let sequence = 0;

	function fromWorker(key) {
		return new Promise((resolve, reject) => {
			const onMessage = (message) => {
				if (message.error) reject(new Error(`worker: ${message.error}`));
				else if (message[key] === undefined) return;
				else resolve(message[key]);
				worker.off('message', onMessage);
			};
			worker.on('message', onMessage);
			worker.once('error', reject);
		});
	}

	function connected(options) {
		const client = mqtt.connect({ protocolVersion: 5, connectTimeout: 8_000, ...options });
		clients.push(client);
		return new Promise((resolve, reject) => {
			client.once('error', reject);
			client.once('connect', () => {
				client.on('error', () => {});
				resolve(client);
			});
		});
	}

	before(async () => {
		setMainIsWorker(true);
		first = await startListener({ database: DATABASE, table: TABLE, gated: true });
		worker = new Worker(require.resolve('./fixtures/mqttListenerThread.cjs'), {
			workerData: { noServerStart: true },
		});
		const port = fromWorker('port');
		worker.postMessage({ start: { database: DATABASE, table: TABLE } });
		secondPort = await port;
	});
	afterEach(async () => {
		// a failed round must not leave its head's transaction open
		first.release(sequence);
		await Promise.all(clients.map((client) => client.endAsync(true)));
		clients = [];
	});
	after(async () => {
		first?.close();
		if (worker) {
			const stopped = fromWorker('stopped');
			worker.postMessage({ stop: true });
			await stopped;
			await worker.terminate();
		}
	});

	for (let round = 1; round <= ROUNDS; round++) {
		const suffix = ROUNDS > 1 ? ` (round ${round})` : '';
		it(`publishes each message once when publishes were queued at the drop${suffix}`, async () => {
			const gate = ++sequence;
			const topic = `${TABLE}/resume-${process.pid}-${gate}`;
			const received = [];
			const subscriber = await connected({ port: first.port, clean: true, reconnectPeriod: 0 });
			subscriber.on('message', (_topic, payload) => received.push(JSON.parse(payload.toString()).seq));
			await subscriber.subscribeAsync(topic, { qos: 1 });

			const clientId = `cross-thread-resume-${process.pid}-${gate}`;
			const publisher = await connected({
				// mqtt.js takes the next server on each reconnect, so the session resumes on the second thread
				servers: [
					{ host: '127.0.0.1', port: first.port },
					{ host: '127.0.0.1', port: secondPort },
				],
				clientId,
				clean: false,
				properties: { sessionExpiryInterval: 300 },
				reconnectPeriod: RECONNECT_MS,
			});
			const dropped = [...first.sessions].find((session) => session.sessionId === clientId);
			const disconnectedBy = [];
			let resumed;
			publisher.on('disconnect', (packet) => disconnectedBy.push(packet.reasonCode));
			publisher.on('connect', (connack) => (resumed = connack.sessionPresent));
			// a completed exchange saves the session's record, which is what the second thread resumes
			await publisher.publishAsync(topic, JSON.stringify({ seq: 'saved' }), { qos: 2 });
			publisher.publish(topic, JSON.stringify({ seq: 'head', gate }), { qos: 0 });
			const completed = [];
			for (let seq = 0; seq < MESSAGES; seq++)
				completed.push(publisher.publishAsync(topic, JSON.stringify({ seq }), { qos: 2 }));
			await waitFor(() => dropped.awaitingRelease?.size === MESSAGES, {
				message: 'the first thread did not receive every publish',
			});
			publisher.stream.destroy();
			// each completes its PUBREC, PUBREL and PUBCOMP on the second thread, which published it
			await Promise.all(completed);
			assert.deepStrictEqual(
				{ resumed, onSecondThread: publisher.options.port === secondPort, disconnectedBy },
				{ resumed: true, onSecondThread: true, disconnectedBy: [] }
			);
			first.release(gate);
			await waitFor(() => !(dropped.publishing?.size > 0), {
				message: 'the dropped connection’s queue never settled',
			});
			await waitFor(() => received.length >= MESSAGES + 2, { timeout: 10_000, message: 'not every message arrived' });
			// asserting a non-event: a second copy arrives through another thread's log, some time after its commit
			await delay(300);
			const publishedTwice = received.filter((seq, index) => received.indexOf(seq) !== index);
			assert.deepStrictEqual(publishedTwice, [], `${publishedTwice.length} publishes were committed twice`);
			assert.deepStrictEqual(received, ['saved', ...Array.from({ length: MESSAGES }, (_, seq) => seq), 'head']);
		});
	}

	it('starts no queued QoS 2 publish on a connection still open when another thread has resumed its session', async () => {
		const gate = ++sequence;
		const topic = `${TABLE}/open-${process.pid}-${gate}`;
		const received = [];
		const subscriber = await connected({ port: first.port, clean: true, reconnectPeriod: 0 });
		subscriber.on('message', (_topic, payload) => received.push(JSON.parse(payload.toString()).seq));
		await subscriber.subscribeAsync(topic, { qos: 1 });

		const session = { clientId: `cross-thread-open-${process.pid}-${gate}`, clean: false, reconnectPeriod: 0 };
		const properties = { sessionExpiryInterval: 300 };
		const stale = await connected({ port: first.port, ...session, properties });
		const superseded = [...first.sessions].find((held) => held.sessionId === session.clientId);
		const disconnectedBy = [];
		stale.on('disconnect', (packet) => disconnectedBy.push(packet.reasonCode));
		await stale.publishAsync(topic, JSON.stringify({ seq: 'saved' }), { qos: 2 });
		stale.publish(topic, JSON.stringify({ seq: 'head', gate }), { qos: 0 });
		for (let seq = 0; seq < MESSAGES; seq++) stale.publish(topic, JSON.stringify({ seq }), { qos: 2 }, () => {});
		await waitFor(() => superseded.awaitingRelease?.size === MESSAGES, {
			message: 'the first thread did not receive every publish',
		});
		// the client's network path changed: the first thread still holds its socket, and the client sends the
		// publishes it has no PUBREC for again on the second
		const resumed = await connected({ port: secondPort, ...session, properties });
		for (let seq = 0; seq < MESSAGES; seq++) await resumed.publishAsync(topic, JSON.stringify({ seq }), { qos: 2 });
		first.release(gate);
		await waitFor(() => !(superseded.publishing?.size > 0), {
			message: 'the superseded connection’s queue never settled',
		});
		await waitFor(() => received.length >= MESSAGES + 2, { timeout: 10_000, message: 'not every message arrived' });
		// asserting a non-event, as above
		await delay(300);
		const publishedTwice = received.filter((seq, index) => received.indexOf(seq) !== index);
		assert.deepStrictEqual(publishedTwice, [], `${publishedTwice.length} publishes were committed twice`);
		assert.deepStrictEqual(disconnectedBy, [SESSION_TAKEN_OVER]);
	});
});
