/**
 * An MQTT 5 delivery carries its event's type as a `type` User Property, so a subscriber can tell a delete from an
 * update with the same payload (harper#2438); MQTT 3.1.1 frames and every payload stay as they were. Driven through
 * mqtt.ts's WebSocket listener with a socket that records what it is sent; each PUBLISH frame is compared with
 * mqtt-packet's own encoding of the packet parsed from it.
 */
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { decode: decodeCbor } = require('cbor-x');
const { unpack } = require('msgpackr');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const Resources = require('#src/resources/Resources');
const { Resource } = require('#src/resources/Resource');
const { IterableEventQueue } = require('#src/resources/IterableEventQueue');
const { handleApplication } = require('#src/server/mqtt');
const { contentTypes, asyncSerialization } = require('#src/server/serverHelpers/contentTypes');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const mqttPacket = require('mqtt-packet');
const { generate } = mqttPacket;
const { waitFor } = require('../waitFor');
require('#src/server/serverHelpers/serverUtilities');

const user = { username: 'mqtt-event-type-test', role: { permission: { super_user: true } } };
let sequence = 0;

function splitFrames(data) {
	const frames = [];
	let offset = 0;
	while (offset < data.length) {
		let at = offset + 1;
		let remaining = 0;
		let multiplier = 1;
		let byte;
		do {
			byte = data[at++];
			remaining += (byte & 0x7f) * multiplier;
			multiplier *= 128;
		} while (byte & 0x80);
		frames.push(data.subarray(offset, at + remaining));
		offset = at + remaining;
	}
	return frames;
}

/** Every subscriber gets the same event object, as from a table's fan-out, so they share one encoding. */
function feedTopic() {
	const name = `EventTypeFeed${++sequence}`;
	const queues = new Set();
	class Feed extends Resource {
		static subscribe() {
			const queue = new IterableEventQueue();
			queue.end = () => {
				queues.delete(queue);
				queue.close();
			};
			queues.add(queue);
			return queue;
		}
	}
	Resources.resources.set(name, Feed, { mqtt: true });
	return {
		name,
		send(event) {
			for (const queue of queues) queue.send(event);
		},
	};
}

function topicTable() {
	const name = `EventTypeTopic${++sequence}`;
	const T = table({
		table: name,
		database: 'mqtt_event_type',
		audit: true,
		attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
	});
	Resources.resources.set(name, T, { mqtt: true });
	return { T, name };
}

const typeOf = (packet) => packet.properties?.userProperties?.type;

describe('MQTT 5 event type on deliveries', function () {
	this.timeout(30_000);
	let listener;
	const clients = [];

	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
		const server = {
			ws: (fn) => ((listener = fn), []),
			socket: () => ({}),
			mqtt: { sessions: new Set(), events: new EventEmitter() },
		};
		handleApplication({ options: { getAll: () => ({ webSocket: {} }) }, server });
	});
	afterEach(() => {
		for (const client of clients.splice(0)) client.socket.handlers.close?.();
	});

	async function connect({ protocolVersion = 5, accept, properties } = {}) {
		const socket = { sent: [], sends: [], handlers: {}, closes: [], _socket: { remoteAddress: '127.0.0.1' } };
		socket.close = () => socket.closes.push(true);
		socket.terminate = () => (socket.terminated = true);
		socket.send = (data) => {
			socket.sent.push(data);
			socket.sends.push(Buffer.from(data));
		};
		socket.on = (event, handler) => (socket.handlers[event] = handler);
		socket.removeListener = (event, handler) => {
			if (socket.handlers[event] === handler) delete socket.handlers[event];
		};
		const headers = { 'sec-websocket-protocol': 'mqtt' };
		if (accept) headers.accept = accept;
		const request = { headers: { asObject: headers, get: (name) => headers[name.toLowerCase()] }, user };
		listener(socket, request, Promise.resolve({ status: 200 }), () => {});
		const options = { protocolVersion };
		let subscribeId = 0;
		const client = {
			socket,
			protocolVersion,
			send: (packet) => socket.handlers.message(generate(packet, options)),
			frames() {
				const parser = mqttPacket.parser(options);
				let parsed;
				parser.on('packet', (packet) => (parsed = packet));
				return splitFrames(Buffer.concat(socket.sends)).map((raw) => {
					parsed = undefined;
					parser.parse(raw);
					return { raw, packet: parsed };
				});
			},
			publishes() {
				return client.frames().filter(({ packet }) => packet.cmd === 'publish');
			},
			async subscribe(topic, qos = 0, rh = 2) {
				const messageId = ++subscribeId;
				client.send({ cmd: 'subscribe', messageId, subscriptions: [{ topic, qos, rh }] });
				await waitFor(() =>
					client.frames().some(({ packet }) => packet.cmd === 'suback' && packet.messageId === messageId)
				);
			},
		};
		clients.push(client);
		client.send({
			cmd: 'connect',
			protocolId: 'MQTT',
			protocolVersion,
			clientId: `event-type-${++sequence}`,
			clean: true,
			properties,
		});
		await waitFor(() => client.frames().some(({ packet }) => packet.cmd === 'connack'));
		return client;
	}

	/** mqtt-packet's encoding is the oracle for every frame's bytes. */
	function assertCanonical(client) {
		for (const { raw, packet } of client.publishes()) {
			const type = typeOf(packet);
			const expected = generate(
				{
					cmd: 'publish',
					topic: packet.topic,
					payload: packet.payload,
					qos: packet.qos,
					messageId: packet.messageId,
					dup: packet.dup,
					retain: false,
					properties: client.protocolVersion === 5 && type !== undefined ? { userProperties: { type } } : undefined,
				},
				{ protocolVersion: client.protocolVersion }
			);
			assert.strictEqual(raw.toString('hex'), expected.toString('hex'), `frame for ${packet.topic}`);
		}
	}

	it('tells a delete from an update whose payload is the same null', async () => {
		const { name, send } = feedTopic();
		const v5 = await connect({ protocolVersion: 5 });
		const v4 = await connect({ protocolVersion: 4 });
		await v5.subscribe(`${name}/#`);
		await v4.subscribe(`${name}/#`);
		send({ type: 'put', id: 'r', value: null, version: 1 });
		send({ type: 'delete', id: 'r', value: null, version: 2 });
		await waitFor(() => v5.publishes().length === 2 && v4.publishes().length === 2);
		assert.deepStrictEqual(
			v5.publishes().map(({ packet }) => [packet.payload.toString(), { ...packet.properties?.userProperties }]),
			[
				['null', { type: 'put' }],
				['null', { type: 'delete' }],
			]
		);
		assert.deepStrictEqual(
			v4.publishes().map(({ packet }) => [packet.payload.toString(), packet.properties]),
			[
				['null', undefined],
				['null', undefined],
			]
		);
		assertCanonical(v5);
		assertCanonical(v4);
	});

	it('marks the retained value and a null-field update put, a delete delete and a publish message', async () => {
		const { T, name } = topicTable();
		await T.put('r', { value: 1 });
		const v5 = await connect({ protocolVersion: 5 });
		const v4 = await connect({ protocolVersion: 4 });
		await v5.subscribe(`${name}/#`, 0, 0);
		await v4.subscribe(`${name}/#`, 0, 0);
		await waitFor(() => v5.publishes().length === 1 && v4.publishes().length === 1);
		// each write waits for its delivery: a later write supersedes a version not yet delivered
		const writes = [() => T.patch('r', { value: null }), () => T.delete('r'), () => T.publish('m', { value: 2 })];
		for (const [i, write] of writes.entries()) {
			await write();
			await waitFor(() => v5.publishes().length === i + 2 && v4.publishes().length === i + 2);
		}
		const v5Packets = v5.publishes().map(({ packet }) => packet);
		const v4Packets = v4.publishes().map(({ packet }) => packet);
		assert.deepStrictEqual(v5Packets.map(typeOf), ['put', 'put', 'delete', 'message']);
		assert.deepStrictEqual(
			v5Packets.map((packet) => [packet.topic, packet.payload.toString()]),
			v4Packets.map((packet) => [packet.topic, packet.payload.toString()])
		);
		assert.deepStrictEqual(JSON.parse(v5Packets[1].payload), { id: 'r', value: null });
		assert.strictEqual(v5Packets[2].payload.toString(), 'null');
		assert.ok(v4Packets.every((packet) => packet.properties === undefined));
		assertCanonical(v5);
		assertCanonical(v4);
	});

	it('sends the type the server saw, not one the publisher sent', async () => {
		const { name } = topicTable();
		const subscriber = await connect();
		await subscriber.subscribe(`${name}/#`);
		const publisher = await connect();
		publisher.send({
			cmd: 'publish',
			topic: `${name}/m`,
			payload: JSON.stringify({ value: 3 }),
			qos: 1,
			messageId: 1,
			properties: { userProperties: { type: 'delete' } },
		});
		await waitFor(() => subscriber.publishes().length === 1);
		assert.deepStrictEqual({ ...subscriber.publishes()[0].packet.properties.userProperties }, { type: 'message' });
		assertCanonical(subscriber);
	});

	it('carries patch, and sends an untyped event without the property', async () => {
		const { name, send } = feedTopic();
		const v5 = await connect();
		await v5.subscribe(`${name}/#`);
		send({ type: 'patch', id: 'r', value: { n: 1 }, version: 1 });
		send({ id: 'r', value: { n: 2 }, version: 2 });
		await waitFor(() => v5.publishes().length === 2);
		assert.deepStrictEqual(
			v5.publishes().map(({ packet }) => typeOf(packet)),
			['patch', undefined]
		);
		assertCanonical(v5);
	});

	// Three subscribers per path: the first generates without caching, the second caches, the third reads the cache.
	it('keeps the frames of two types apart when they share one message, version and topic', async () => {
		const { name, send } = feedTopic();
		const byQos = { 0: [], 1: [] };
		for (const qos of [0, 1]) {
			for (let i = 0; i < 3; i++) {
				const client = await connect();
				await client.subscribe(`${name}/r`, qos);
				byQos[qos].push(client);
			}
		}
		const value = Object.freeze({ n: 1 });
		const acknowledged = { put: 0, message: 0 };
		send({ type: 'put', id: 'r', value, version: 7, acknowledge: () => acknowledged.put++ });
		send({ type: 'message', id: 'r', value, version: 7, acknowledge: () => acknowledged.message++ });
		const all = [...byQos[0], ...byQos[1]];
		await waitFor(() => all.every((client) => client.publishes().length === 2));
		for (const client of all) {
			const packets = client.publishes().map(({ packet }) => packet);
			assert.deepStrictEqual(packets.map(typeOf), ['put', 'message']);
			assertCanonical(client);
		}
		// identifiers come from one process-wide counter, so a copy that kept its template's would repeat one
		const ids = byQos[1].flatMap((client) => client.publishes().map(({ packet }) => packet.messageId));
		assert.strictEqual(new Set(ids).size, 6);
		// QoS 0 acknowledges on sending; a QoS 1 session only on a PUBACK naming an identifier it sent
		assert.deepStrictEqual(acknowledged, { put: 3, message: 3 });
		for (const client of byQos[1])
			for (const { packet } of client.publishes()) client.send({ cmd: 'puback', messageId: packet.messageId });
		await waitFor(() => acknowledged.put === 6 && acknowledged.message === 6);
	});

	it('keeps the payload bytes in JSON, CBOR, MessagePack and a binary pass-through', async () => {
		const { name, send } = feedTopic();
		const decoders = {
			'application/json': (payload) => JSON.parse(payload),
			'application/cbor': decodeCbor,
			'application/x-msgpack': unpack,
		};
		const pairs = [];
		for (const accept of Object.keys(decoders)) {
			const v5 = await connect({ protocolVersion: 5, accept });
			const v4 = await connect({ protocolVersion: 4, accept });
			await v5.subscribe(`${name}/#`);
			await v4.subscribe(`${name}/#`);
			pairs.push({ accept, v5, v4 });
		}
		const binary = Buffer.from([0, 1, 2, 0xff]);
		send({ type: 'put', id: 'r', value: { n: 1, text: 'déjà' }, version: 1 });
		send({ type: 'message', id: 'b', value: { contentType: 'application/octet-stream', data: binary }, version: 2 });
		await waitFor(() => pairs.every(({ v5, v4 }) => v5.publishes().length === 2 && v4.publishes().length === 2));
		for (const { accept, v5, v4 } of pairs) {
			const [record, opaque] = v5.publishes().map(({ packet }) => packet);
			const [record4, opaque4] = v4.publishes().map(({ packet }) => packet);
			assert.deepStrictEqual([typeOf(record), typeOf(opaque)], ['put', 'message']);
			assert.ok(record.payload.equals(record4.payload), accept);
			assert.deepStrictEqual(decoders[accept](record.payload), { n: 1, text: 'déjà' });
			assert.ok(opaque.payload.equals(binary) && opaque4.payload.equals(binary), accept);
			assertCanonical(v5);
			assertCanonical(v4);
		}
	});

	it('carries the type through a serialization that waits on async work', async () => {
		const DEFERRED = 'application/x-event-type-deferred';
		const ready = new WeakSet();
		contentTypes.set(DEFERRED, {
			serialize(message) {
				if (message && typeof message === 'object' && !ready.has(message)) {
					asyncSerialization(Promise.resolve().then(() => ready.add(message)));
					return undefined;
				}
				return Buffer.from('deferred:' + JSON.stringify(message));
			},
			q: 1,
		});
		try {
			const { name, send } = feedTopic();
			const v5 = await connect({ accept: DEFERRED });
			await v5.subscribe(`${name}/#`);
			send({ type: 'put', id: 'r', value: { n: 1 }, version: 1 });
			send({ type: 'message', id: 'r', value: { n: 2 }, version: 2 });
			await waitFor(() => v5.publishes().length === 2);
			assert.deepStrictEqual(
				v5.publishes().map(({ packet }) => [typeOf(packet), packet.payload.toString()]),
				[
					['put', 'deferred:{"n":1}'],
					['message', 'deferred:{"n":2}'],
				]
			);
			assertCanonical(v5);
		} finally {
			contentTypes.delete(DEFERRED);
		}
	});

	it('fails a delivery whose serializer returns neither text nor bytes on v5 as on v3.1.1', async () => {
		const NUMERIC = 'application/x-event-type-numeric';
		contentTypes.set(NUMERIC, { serialize: () => 7, q: 1 });
		try {
			const { name, send } = feedTopic();
			const v5 = await connect({ accept: NUMERIC });
			const v4 = await connect({ protocolVersion: 4, accept: NUMERIC });
			await v5.subscribe(`${name}/#`);
			await v4.subscribe(`${name}/#`);
			send({ type: 'put', id: 'r', value: { n: 1 }, version: 1 });
			await waitFor(() => v5.socket.terminated && v4.socket.terminated);
			assert.strictEqual(v5.publishes().length, 0);
			assert.strictEqual(v4.publishes().length, 0);
		} finally {
			contentTypes.delete(NUMERIC);
		}
	});

	it('writes the Remaining Length right where the property moves a frame across a length boundary', async () => {
		const { name, send } = feedTopic();
		const v5 = await connect();
		await v5.subscribe(`${name}/#`);
		// a two-byte character in the topic, and sizes whose frames cross 127 and 16383 bytes
		const sizes = [];
		for (let size = 80; size <= 130; size++) sizes.push(size);
		for (let size = 16320; size <= 16380; size++) sizes.push(size);
		let version = 0;
		for (const size of sizes) send({ type: 'delete', id: 'é', value: 'x'.repeat(size), version: ++version });
		await waitFor(() => v5.publishes().length === sizes.length);
		const packets = v5.publishes().map(({ packet }) => packet);
		assert.deepStrictEqual(
			packets.map((packet) => JSON.parse(packet.payload).length),
			sizes
		);
		assert.ok(packets.every((packet) => typeOf(packet) === 'delete' && packet.topic === `${name}/é`));
		const lengths = v5.publishes().map(({ raw }) => raw.length);
		assert.ok(lengths.some((length) => length <= 129) && lengths.some((length) => length > 131));
		assert.ok(lengths.some((length) => length <= 16386) && lengths.some((length) => length > 16388));
		assertCanonical(v5);
	});

	it("sends a frame without the property when the property would take it past the client's Maximum Packet Size", async () => {
		const { name, send } = feedTopic();
		const topic = `${name}/r`;
		const large = { s: 'x'.repeat(200) };
		const untypedLength = generate(
			{ cmd: 'publish', topic, payload: JSON.stringify(large), qos: 0, dup: false, retain: false },
			{ protocolVersion: 5 }
		).length;
		const limited = [];
		for (let i = 0; i < 3; i++) {
			const client = await connect({ properties: { maximumPacketSize: untypedLength } });
			await client.subscribe(topic);
			limited.push(client);
		}
		const unlimited = await connect();
		await unlimited.subscribe(topic);
		send({ type: 'put', id: 'r', value: large, version: 1 });
		send({ type: 'put', id: 'r', value: { s: 'x' }, version: 2 });
		const all = [...limited, unlimited];
		await waitFor(() => all.every((client) => client.publishes().length === 2));
		for (const client of limited) {
			const [withoutRoom, withRoom] = client.publishes();
			assert.strictEqual(withoutRoom.raw.length, untypedLength);
			assert.strictEqual(withoutRoom.packet.properties, undefined);
			assert.strictEqual(typeOf(withRoom.packet), 'put');
			assertCanonical(client);
		}
		assert.deepStrictEqual(
			unlimited.publishes().map(({ packet }) => typeOf(packet)),
			['put', 'put']
		);
		// the untyped frame is shared like any other: the third subscriber is sent the frame the second cached
		const [, second, third] = limited.map((client) => client.socket.sent.find((data) => data.length === untypedLength));
		assert.ok(second !== undefined && second === third);
	});
});
