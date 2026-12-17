/**
 * harper#4614: a connection's publishes to one topic commit, and so are delivered, in the order they arrive
 * [MQTT-4.6.0-5]. Each topic here is a resource whose publishes the test commits by hand: a publish's handler
 * returns at once and its transaction's commit waits until the test releases it, so a publish that started before
 * the previous one to its topic had committed is visible as soon as its packet is handled.
 */
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const mqttPacket = require('mqtt-packet');
const { setupTestDBPath } = require('../testUtils');
const Resources = require('#src/resources/Resources');
const { Resource } = require('#src/resources/Resource');
const { handleApplication } = require('#src/server/mqtt');
const { SessionEndedError } = require('#src/server/DurableSubscriptionsSession');
const { AccessViolation } = require('#src/utility/errors/hdbError');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
require('#src/server/serverHelpers/serverUtilities');

const NOT_AUTHORIZED = 0x87;
const UNSPECIFIED_ERROR = 0x80;
const superUser = { role: { permission: { super_user: true } } };

let sequence = 0;

/** Each publish to the topic is recorded as it starts; `commit()` or `fail()` settles its transaction. */
function heldTopic() {
	const name = `HeldPublish${++sequence}`;
	const started = [];
	class Held extends Resource {
		publish(data) {
			const context = this.getContext();
			if (data?.value === 'refused') throw new AccessViolation(context.user);
			const transaction = context.transaction;
			const commit = transaction.commit;
			let settle;
			const held = new Promise((resolve, reject) => (settle = { resolve, reject }));
			transaction.commit = (options) => held.then(() => commit.call(transaction, options));
			started.push({ id: this.getId(), value: data?.value, commit: () => settle.resolve(), fail: settle.reject });
		}
	}
	Resources.resources.set(name, Held, { mqtt: true });
	const values = (id) => started.filter((publish) => id === undefined || publish.id === id).map(({ value }) => value);
	return { name, started, values };
}

function mqttListener() {
	let listener;
	const mqtt = { sessions: new Set(), events: new EventEmitter() };
	const server = { ws: (fn) => ((listener = fn), []), socket: () => ({}), mqtt };
	handleApplication({ options: { getAll: () => ({ webSocket: {} }) }, server });
	return () => {
		const socket = Object.assign(new EventEmitter(), {
			sends: [],
			readyState: 1,
			_socket: { remoteAddress: '127.0.0.1' },
			close() {
				if (socket.readyState === 1) socket.readyState = 2;
			},
			terminate() {
				if (socket.readyState === 3) return;
				socket.readyState = 2;
				setImmediate(() => socket.readyState !== 3 && socket.emit('close'));
			},
			send(message) {
				socket.sends.push(message);
			},
		});
		socket.once('close', () => {
			socket.readyState = 3;
		});
		const headers = { 'sec-websocket-protocol': 'mqtt' };
		listener(
			socket,
			{ headers: { asObject: headers, get: (name) => headers[name.toLowerCase()] }, user: superUser },
			Promise.resolve({ status: 200 }),
			() => {}
		);
		return { socket, sessions: mqtt.sessions };
	};
}

async function connect(open, { clientId = `publish-order-${++sequence}`, clean = true } = {}) {
	const { socket, sessions } = open();
	const registeredBefore = new Set(sessions);
	const generate = (packet) => mqttPacket.generate(packet, { protocolVersion: 5 });
	const parse = () => {
		const parser = mqttPacket.parser({ protocolVersion: 5 });
		const packets = [];
		parser.on('packet', (packet) => packets.push(packet));
		for (const sent of socket.sends) parser.parse(sent);
		return packets;
	};
	socket.emit('message', generate({ cmd: 'connect', protocolId: 'MQTT', protocolVersion: 5, clientId, clean }));
	await waitFor(() => parse().some((packet) => packet.cmd === 'connack'), { message: 'no CONNACK' });
	const session = [...sessions].find((registered) => !registeredBefore.has(registered));
	let messageId = 0;
	return {
		socket,
		session,
		/** Sends the publishes in one read, as a client that does not wait for acknowledgements does; returns their ids. */
		publish(...publishes) {
			const ids = [];
			const packets = publishes.map(({ topic, value, qos = 1, id = ++messageId, dup = false }) => {
				ids.push(id);
				const payload = Buffer.from(JSON.stringify({ value }));
				return generate({
					cmd: 'publish',
					topic,
					payload,
					qos,
					messageId: qos > 0 ? id : undefined,
					dup,
					retain: false,
				});
			});
			socket.emit('message', Buffer.concat(packets));
			return ids;
		},
		acknowledgement(id) {
			return parse().find((packet) => (packet.cmd === 'puback' || packet.cmd === 'pubrec') && packet.messageId === id);
		},
		async acknowledged(id) {
			await waitFor(() => this.acknowledgement(id), { message: `no acknowledgement for publish ${id}` });
			return this.acknowledgement(id).reasonCode ?? 0;
		},
	};
}

describe('MQTT publishes from one connection to one topic (harper#4614)', function () {
	this.timeout(30_000);
	let open;
	let unhandled;
	// the listener sees every rejection on the mocha thread, so keep only those a publish here can leave
	const fromPublish = (error) =>
		error instanceof AccessViolation ||
		error instanceof SessionEndedError ||
		error?.message === 'commit failed' ||
		/DurableSubscriptionsSession|server[\\/]mqtt/.test(error?.stack ?? '');
	const onUnhandled = (error) => fromPublish(error) && unhandled.push(error);
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
		open = mqttListener();
	});
	beforeEach(() => {
		unhandled = [];
		process.on('unhandledRejection', onUnhandled);
	});
	afterEach(() => {
		process.removeListener('unhandledRejection', onUnhandled);
		assert.deepStrictEqual(unhandled, [], 'a publish left a rejection unhandled');
	});

	for (const qos of [0, 1, 2]) {
		it(`starts a QoS ${qos} publish only once the previous one to its topic has committed`, async () => {
			const { name, started, values } = heldTopic();
			const client = await connect(open);
			const topic = `${name}/a`;
			const ids = client.publish({ topic, value: 1, qos }, { topic, value: 2, qos }, { topic, value: 3, qos });
			await waitFor(() => started.length > 0);
			await delay(20);
			// a non-event: the first one's handler has returned and its commit is held, so nothing behind it may start
			assert.deepStrictEqual(values(), [1]);
			started[0].commit();
			await waitFor(() => started.length > 1);
			await delay(20);
			assert.deepStrictEqual(values(), [1, 2]);
			started[1].commit();
			await waitFor(() => started.length > 2);
			started[2].commit();
			if (qos > 0) for (const id of ids) assert.strictEqual(await client.acknowledged(id), 0);
			await waitFor(() => client.session.publishing.size === 0, { message: 'the topic was never released' });
		});
	}

	it('keeps publishes to other topics, and other connections’ publishes, concurrent with a held one', async () => {
		const { name, started, values } = heldTopic();
		const client = await connect(open);
		client.publish({ topic: `${name}/a`, value: 'held' });
		await waitFor(() => started.length === 1);
		const [other] = client.publish({ topic: `${name}/b`, value: 'other topic' });
		await waitFor(() => values('b').length === 1, { message: 'a publish to another topic waited' });
		started[1].commit();
		assert.strictEqual(await client.acknowledged(other), 0);
		const second = await connect(open);
		const [fromSecond] = second.publish({ topic: `${name}/a`, value: 'other connection' });
		await waitFor(() => values('a').length === 2, { message: 'another connection’s publish waited' });
		started[2].commit();
		assert.strictEqual(await second.acknowledged(fromSecond), 0);
		assert.deepStrictEqual(values('a'), ['held', 'other connection']);
		started[0].commit();
	});

	it('does not hold the next publish to a topic behind a refused one', async () => {
		const { name, started, values } = heldTopic();
		const client = await connect(open);
		const topic = `${name}/a`;
		const [refused, next] = client.publish({ topic, value: 'refused' }, { topic, value: 'next' });
		assert.strictEqual(await client.acknowledged(refused), NOT_AUTHORIZED);
		await waitFor(() => started.length === 1, { message: 'the publish after a refused one never started' });
		started[0].commit();
		assert.strictEqual(await client.acknowledged(next), 0);
		assert.deepStrictEqual(values(), ['next']);
	});

	it('does not hold the next publish to a topic behind one whose commit failed', async () => {
		const { name, started, values } = heldTopic();
		const client = await connect(open);
		const topic = `${name}/a`;
		const [failed, next] = client.publish(
			{ topic, value: 'fails' },
			{ topic, value: 'next' },
			{ topic, value: 0, qos: 0 }
		);
		await waitFor(() => started.length === 1);
		started[0].fail(new Error('commit failed'));
		assert.strictEqual(await client.acknowledged(failed), UNSPECIFIED_ERROR);
		await waitFor(() => started.length === 2, { message: 'the publish after a failed one never started' });
		started[1].commit();
		assert.strictEqual(await client.acknowledged(next), 0);
		await waitFor(() => started.length === 3);
		started[2].commit();
		assert.deepStrictEqual(values(), ['fails', 'next', 0]);
		await waitFor(() => client.session.publishing.size === 0, { message: 'the topic was never released' });
	});

	it('keeps no state for a topic once its publishes have settled', async () => {
		const { name, started } = heldTopic();
		const client = await connect(open);
		const publishes = [];
		for (let i = 0; i < 200; i++)
			publishes.push({ topic: `${name}/${i}`, value: i }, { topic: `${name}/${i}`, value: i });
		const ids = client.publish(...publishes);
		for (let committed = 0; committed < publishes.length; committed++) {
			await waitFor(() => started.length > committed);
			started[committed].commit();
		}
		for (const id of ids) assert.strictEqual(await client.acknowledged(id), 0);
		await waitFor(() => client.session.publishing.size === 0, {
			message: () => `${client.session.publishing.size} topics still held`,
		});
	});

	it('starts a publish to a topic with nothing pending in the same turn its packet is handled', async () => {
		const { name, started } = heldTopic();
		const client = await connect(open);
		client.publish({ topic: `${name}/a`, value: 1 });
		assert.strictEqual(started.length, 1);
		started[0].commit();
		await waitFor(() => client.session.publishing.size === 0);
		client.publish({ topic: `${name}/a`, value: 2, qos: 0 });
		assert.strictEqual(started.length, 2);
		started[1].commit();
	});

	it('leaves a QoS 2 publish still queued when its durable session’s connection closes to the resumed session', async () => {
		const { name, started, values } = heldTopic();
		const clientId = `publish-order-durable-${++sequence}`;
		const client = await connect(open, { clientId, clean: false });
		const topic = `${name}/a`;
		const [first, queued] = client.publish({ topic, value: 'first', qos: 2 }, { topic, value: 'queued', qos: 2 });
		await waitFor(() => started.length === 1);
		const ended = client.session;
		client.socket.emit('close');
		const sentBeforeClose = client.socket.sends.length;
		started[0].commit();
		await ended.writes;
		await waitFor(() => ended.publishing.size === 0, { message: 'the queued publish never settled' });
		assert.deepStrictEqual(values(), ['first'], 'the queued publish started on the closed connection');
		assert.strictEqual(client.socket.sends.length, sentBeforeClose, 'a PUBREC was sent on the closed connection');
		// the client never had a PUBREC for either, so it sends both again on resuming the session
		const resumed = await connect(open, { clientId, clean: false });
		resumed.publish(
			{ topic, value: 'first', qos: 2, id: first, dup: true },
			{ topic, value: 'queued', qos: 2, id: queued, dup: true }
		);
		await waitFor(() => started.length === 2, { message: 'the resumed session did not publish the queued one' });
		started[1].commit();
		assert.strictEqual(await resumed.acknowledged(first), 0);
		assert.strictEqual(await resumed.acknowledged(queued), 0);
		assert.deepStrictEqual(values(), ['first', 'queued']);
	});

	it('takes a closed durable session’s final save without waiting for a QoS 2 publish queued behind a slow one', async () => {
		const { name, started, values } = heldTopic();
		const clientId = `publish-order-durable-${++sequence}`;
		const client = await connect(open, { clientId, clean: false });
		const topic = `${name}/a`;
		const [, queued] = client.publish({ topic, value: 'slow', qos: 1 }, { topic, value: 'queued', qos: 2 });
		await waitFor(() => started.length === 1);
		const ended = client.session;
		client.socket.emit('close');
		// well inside the five seconds the final save gives a QoS 2 publish that is committing
		await waitFor(() => ended.sealed, { message: 'the final save waited for a publish that had not started' });
		const resumed = await connect(open, { clientId, clean: false });
		resumed.publish({ topic, value: 'queued', qos: 2, id: queued, dup: true });
		await waitFor(() => started.length === 2, { message: 'the resumed session did not publish the queued one' });
		started[1].commit();
		assert.strictEqual(await resumed.acknowledged(queued), 0);
		started[0].commit();
		await waitFor(() => ended.publishing.size === 0, { message: 'the closed connection’s queue never settled' });
		assert.deepStrictEqual(values(), ['slow', 'queued']);
	});

	it('refuses a queued QoS 2 publish, and the rest of its topic’s queue, once its durable session has ended', async () => {
		const { name, started, values } = heldTopic();
		const client = await connect(open, { clientId: `publish-order-durable-${++sequence}`, clean: false });
		client.publish(
			{ topic: `${name}/a`, value: 'first', qos: 1 },
			{ topic: `${name}/a`, value: 'fenced', qos: 2 },
			{ topic: `${name}/a`, value: 'behind the fenced one', qos: 1 },
			{ topic: `${name}/b`, value: 'first', qos: 1 },
			{ topic: `${name}/b`, value: 'next', qos: 0 }
		);
		await waitFor(() => started.length === 2);
		const ended = client.session;
		// the record was claimed elsewhere, so nothing this session publishes from now on can be saved
		ended.supersede();
		const sentAtEnd = client.socket.sends.length;
		started[0].commit();
		started[1].commit();
		await waitFor(() => values('b').length === 2, { message: 'a topic with nothing refused stopped draining' });
		started[2].commit();
		await waitFor(() => ended.publishing.size === 0, { message: 'the queued publishes never settled' });
		assert.deepStrictEqual(values('a'), ['first']);
		assert.deepStrictEqual(values('b'), ['first', 'next']);
		assert.strictEqual(
			client.socket.sends.length,
			sentAtEnd,
			'an acknowledgement was sent after the connection closed'
		);
		client.socket.emit('close');
	});
});
