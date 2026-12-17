const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const mqttPacket = require('mqtt-packet');
const { setupTestDBPath, ensureSystemTables } = require('../testUtils');
const { databases } = require('#src/resources/databases');
const Resources = require('#src/resources/Resources');
const { Resource } = require('#src/resources/Resource');
const { IterableEventQueue } = require('#src/resources/IterableEventQueue');
const { handleApplication } = require('#src/server/mqtt');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
require('#src/server/serverHelpers/serverUtilities');

const v5 = { protocolVersion: 5 };
const ofCommand = (socket, cmd) => socket.packets.filter((packet) => packet.cmd === cmd);
const payloads = (socket) => ofCommand(socket, 'publish').map((packet) => JSON.parse(packet.payload.toString()));
const send = (socket, packet) => socket.handlers.message(mqttPacket.generate(packet, v5));
const LATE = { type: 'message', id: 'late', value: { late: true } };
const SESSIONS = [
	{ label: 'clean session, QoS 0', qos: 0, clean: true },
	{ label: 'durable session, QoS 1', qos: 1, clean: false },
];

/** A WebSocket client of `server/mqtt.ts`; closing the socket reaches its close handler, as a real socket does. */
function mqttListener(user) {
	let listener;
	const server = {
		ws: (fn) => ((listener = fn), []),
		socket: () => ({}),
		mqtt: { sessions: new Set(), events: new EventEmitter() },
	};
	handleApplication({ options: { getAll: () => ({ webSocket: {} }) }, server });
	const connect = async (clientId, clean) => {
		const parser = mqttPacket.parser(v5);
		const socket = { packets: [], handlers: {}, closed: false, _socket: { remoteAddress: '127.0.0.1' } };
		parser.on('packet', (packet) => socket.packets.push(packet));
		const close = () => {
			if (socket.closed) return;
			socket.closed = true;
			setImmediate(() => socket.handlers.close?.());
		};
		socket.close = close;
		socket.terminate = close;
		socket.send = (message) => parser.parse(message);
		socket.on = (event, handler) => (socket.handlers[event] = handler);
		socket.removeListener = (event, handler) => {
			if (socket.handlers[event] === handler) delete socket.handlers[event];
		};
		socket.once = () => {};
		const headers = { 'sec-websocket-protocol': 'mqtt' };
		const request = { headers: { asObject: headers, get: (name) => headers[name.toLowerCase()] }, user };
		listener(socket, request, Promise.resolve({ status: 200 }), () => {});
		send(socket, { cmd: 'connect', protocolId: 'MQTT', clientId, clean, ...v5 });
		await waitFor(() => ofCommand(socket, 'connack').length > 0);
		socket.session = [...server.mqtt.sessions].find((session) => session.sessionId === clientId);
		return socket;
	};
	return { connect, sessions: server.mqtt.sessions };
}

async function* awaitValues(stream, failRelease) {
	try {
		while (true) {
			stream.waits++;
			yield await new Promise((resolve) => (stream.wake = resolve));
		}
	} finally {
		stream.released = true;
		if (failRelease) throw new Error('the generator failed while releasing');
	}
}
const newStream = () => ({ released: false, waits: 0, wake: undefined });

function generatorResource(streams, { failRelease = false } = {}) {
	return class extends Resource {
		subscribe() {
			const stream = newStream();
			streams.push(stream);
			return awaitValues(stream, failRelease);
		}
	};
}

/**
 * An iterable that makes a fresh iterator per call, so only the iterator the session reads has a return(). Each is a
 * queue's iterator, whose return() closes its queue and ends a pending read, with no value needed to wake it.
 */
function iterableResource(queues) {
	return class extends Resource {
		subscribe() {
			return {
				[Symbol.asyncIterator]() {
					const queue = new IterableEventQueue();
					queues.push(queue);
					return queue[Symbol.asyncIterator]();
				},
			};
		}
	};
}

function queueResource(streams) {
	return class extends Resource {
		subscribe(request) {
			const queue = super.subscribe(request);
			streams.push(queue);
			return queue;
		}
	};
}

function failingEndResource(streams) {
	return class extends Resource {
		subscribe(request) {
			const queue = super.subscribe(request);
			queue.end = () => {
				queue.endCalled = true;
				throw new Error('end() failed');
			};
			streams.push(queue);
			return queue;
		}
	};
}

const awaitedValues = {
	deliver: async (stream, message) => {
		const waits = stream.waits;
		stream.wake(message);
		// the next value is awaited only once the session has taken this one
		await waitFor(() => stream.waits > waits);
	},
	// return() waits for the value the generator is awaiting, so the test supplies one; it must not be sent
	released: async (stream) => {
		stream.wake(LATE);
		await waitFor(() => stream.released, { message: 'the generator was not released' });
	},
};
const queued = {
	deliver: async (queue, message) => queue.send(message),
	released: async (queue) => assert.strictEqual(queue.closed, true, 'the queue was not closed'),
};
const SHAPES = {
	'generator': { make: generatorResource, ...awaitedValues },
	'fresh-iterator iterable': { make: iterableResource, ...queued },
	'queue': { make: queueResource, ...queued },
};

describe('MQTT releases a subscription whose stream has no end()', function () {
	let client;
	let sequence = 0;
	let unhandled;
	const registered = [];
	const onUnhandled = (reason) => unhandled.push(reason);
	before(async () => {
		setupTestDBPath();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
		await ensureSystemTables();
		client = mqttListener(await require('#src/security/user').findAndValidateUser('admin', undefined, false));
		process.on('unhandledRejection', onUnhandled);
	});
	after(() => {
		process.off('unhandledRejection', onUnhandled);
		for (const name of registered) Resources.resources.delete(name);
	});
	beforeEach(() => (unhandled = []));
	afterEach(async () => {
		// a rejected release surfaces a turn after the release
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepStrictEqual(unhandled, []);
	});

	function register(ResourceClass) {
		const name = `ReleaseTopic${++sequence}`;
		Resources.resources.set(name, ResourceClass, { mqtt: true });
		registered.push(name);
		return name;
	}

	async function subscribe(socket, topic, qos) {
		const subacks = ofCommand(socket, 'suback').length;
		send(socket, { cmd: 'subscribe', messageId: ++sequence, subscriptions: [{ topic, qos }] });
		await waitFor(() => ofCommand(socket, 'suback').length > subacks);
		return ofCommand(socket, 'suback').at(-1).granted;
	}

	async function unsubscribe(socket, topic) {
		const unsubacks = ofCommand(socket, 'unsuback').length;
		send(socket, { cmd: 'unsubscribe', messageId: ++sequence, unsubscriptions: [topic] });
		await waitFor(() => ofCommand(socket, 'unsuback').length > unsubacks);
		return ofCommand(socket, 'unsuback').at(-1).granted;
	}

	async function ended(socket) {
		await waitFor(() => !client.sessions.has(socket.session), { message: 'the session was not ended' });
		if (socket.session.sealed !== undefined)
			await waitFor(() => socket.session.sealed, { message: 'the durable session was not sealed' });
		await socket.session.writes;
	}

	const savedTopics = async (clientId) =>
		(await databases.system.hdb_durable_session.get(clientId))?.subscriptions.map((entry) => entry.topic) ?? [];

	for (const [shapeName, shape] of Object.entries(SHAPES)) {
		for (const { label, qos, clean } of SESSIONS) {
			describe(`${shapeName} stream (${label})`, () => {
				it('UNSUBSCRIBE releases it, acknowledges success and sends nothing more', async () => {
					const streams = [];
					const topic = `${register(shape.make(streams))}/a`;
					const clientId = `release-unsubscribe-${sequence}`;
					const socket = await client.connect(clientId, clean);
					assert.deepStrictEqual(await subscribe(socket, topic, qos), [qos]);
					await waitFor(() => streams.length === 1);
					await shape.deliver(streams[0], { type: 'message', id: 'a', value: { n: 1 } });
					await waitFor(() => payloads(socket).length === 1);

					assert.deepStrictEqual(await unsubscribe(socket, topic), [0]);
					assert.strictEqual(socket.session.subscriptions.length, 0);
					await shape.released(streams[0]);
					assert.deepStrictEqual(payloads(socket), [{ n: 1 }]);
					if (!clean) assert.deepStrictEqual(await savedTopics(clientId), []);

					send(socket, { cmd: 'disconnect' });
					await ended(socket);
				});

				it('re-SUBSCRIBE to the same topic releases the old stream and delivers only from the new one', async () => {
					const streams = [];
					const topic = `${register(shape.make(streams))}/a`;
					const socket = await client.connect(`release-resubscribe-${sequence}`, clean);
					assert.deepStrictEqual(await subscribe(socket, topic, qos), [qos]);
					await waitFor(() => streams.length === 1);

					assert.deepStrictEqual(await subscribe(socket, topic, qos), [qos]);
					await waitFor(() => streams.length === 2);
					await shape.released(streams[0]);
					assert.strictEqual(socket.session.subscriptions.length, 1);
					await shape.deliver(streams[1], { type: 'message', id: 'a', value: { n: 2 } });
					await waitFor(() => payloads(socket).length === 1);
					assert.deepStrictEqual(payloads(socket), [{ n: 2 }]);
					assert.strictEqual(socket.session.awaitingAcks?.size ?? 0, qos > 0 ? 1 : 0);

					send(socket, { cmd: 'disconnect' });
					await ended(socket);
					await shape.released(streams[1]);
					assert.deepStrictEqual(payloads(socket), [{ n: 2 }]);
				});

				it('DISCONNECT releases every subscription and ends the session', async () => {
					const streams = [];
					const name = register(shape.make(streams));
					const socket = await client.connect(`release-disconnect-${sequence}`, clean);
					assert.deepStrictEqual(await subscribe(socket, `${name}/a`, qos), [qos]);
					assert.deepStrictEqual(await subscribe(socket, `${name}/b`, qos), [qos]);
					await waitFor(() => streams.length === 2);

					send(socket, { cmd: 'disconnect' });
					// a generator's return() is still waiting here: the session ends without it
					await ended(socket);
					assert.strictEqual(socket.closed, true, 'the server did not close the connection');
					assert.strictEqual(socket.session.subscriptions.length, 0);
					for (const stream of streams) await shape.released(stream);
					assert.deepStrictEqual(payloads(socket), []);
				});

				it('a connection that closes without DISCONNECT releases every subscription and ends the session', async () => {
					const streams = [];
					const name = register(shape.make(streams));
					const socket = await client.connect(`release-close-${sequence}`, clean);
					assert.deepStrictEqual(await subscribe(socket, `${name}/a`, qos), [qos]);
					assert.deepStrictEqual(await subscribe(socket, `${name}/b`, qos), [qos]);
					await waitFor(() => streams.length === 2);

					socket.close();
					await ended(socket);
					assert.strictEqual(socket.session.subscriptions.length, 0);
					for (const stream of streams) await shape.released(stream);
				});
			});
		}
	}

	for (const { label, qos, clean } of SESSIONS) {
		describe(`a release that fails (${label})`, () => {
			it('does not stop DISCONNECT from releasing the others and ending the session', async () => {
				const failing = [];
				const failingGenerators = [];
				const queues = [];
				const failingName = register(failingEndResource(failing));
				const failingGeneratorName = register(generatorResource(failingGenerators, { failRelease: true }));
				const queueName = register(queueResource(queues));
				const socket = await client.connect(`release-failing-${sequence}`, clean);
				assert.deepStrictEqual(await subscribe(socket, `${failingName}/a`, qos), [qos]);
				assert.deepStrictEqual(await subscribe(socket, `${failingGeneratorName}/a`, qos), [qos]);
				assert.deepStrictEqual(await subscribe(socket, `${queueName}/a`, qos), [qos]);
				await waitFor(() => failing.length === 1 && failingGenerators.length === 1 && queues.length === 1);

				send(socket, { cmd: 'disconnect' });
				await ended(socket);
				assert.strictEqual(failing[0].endCalled, true);
				await SHAPES.generator.released(failingGenerators[0]);
				await SHAPES.queue.released(queues[0]);
				assert.strictEqual(socket.closed, true, 'the server did not close the connection');
			});

			it('does not fail UNSUBSCRIBE, and nothing more is sent', async () => {
				const failing = [];
				const topic = `${register(failingEndResource(failing))}/a`;
				const socket = await client.connect(`release-failing-unsubscribe-${sequence}`, clean);
				assert.deepStrictEqual(await subscribe(socket, topic, qos), [qos]);
				await waitFor(() => failing.length === 1);
				failing[0].send({ type: 'message', id: 'a', value: { n: 1 } });
				await waitFor(() => payloads(socket).length === 1);

				assert.deepStrictEqual(await unsubscribe(socket, topic), [0]);
				assert.strictEqual(failing[0].endCalled, true);
				assert.strictEqual(socket.session.subscriptions.length, 0);
				assert.strictEqual(failing[0].closed, true, 'the queue was left open');
				failing[0].send(LATE);
				await new Promise((resolve) => setImmediate(resolve));
				assert.deepStrictEqual(payloads(socket), [{ n: 1 }]);
				assert.strictEqual(socket.session.awaitingAcks?.size ?? 0, qos > 0 ? 1 : 0);

				send(socket, { cmd: 'disconnect' });
				await ended(socket);
			});
		});

		describe(`a subscribe() that resolves after the connection closed (${label})`, () => {
			it('releases the queue it returns', async () => {
				const queues = [];
				let open;
				const gate = new Promise((resolve) => (open = resolve));
				const topic = `${register(
					class extends Resource {
						async subscribe(request) {
							const queue = super.subscribe(request);
							queues.push(queue);
							await gate;
							return queue;
						}
					}
				)}/a`;
				const socket = await client.connect(`release-late-queue-${sequence}`, clean);
				send(socket, { cmd: 'subscribe', messageId: ++sequence, subscriptions: [{ topic, qos }] });
				await waitFor(() => queues.length === 1);

				socket.close();
				await ended(socket);
				open();
				await waitFor(() => queues[0].closed, { message: 'the late queue was not closed' });
				assert.strictEqual(queues[0].consumer, null, 'a delivery was started on the ended session');
				assert.strictEqual(socket.session.subscriptions.length, 0);
			});

			it('returns the generator it returns, which never starts', async () => {
				const generators = [];
				let open;
				const gate = new Promise((resolve) => (open = resolve));
				const topic = `${register(
					class extends Resource {
						async subscribe() {
							const stream = newStream();
							const generator = awaitValues(stream);
							const returnGenerator = generator.return.bind(generator);
							generator.return = (value) => ((stream.returned = true), returnGenerator(value));
							generators.push(stream);
							await gate;
							return generator;
						}
					}
				)}/a`;
				const socket = await client.connect(`release-late-generator-${sequence}`, clean);
				send(socket, { cmd: 'subscribe', messageId: ++sequence, subscriptions: [{ topic, qos }] });
				await waitFor(() => generators.length === 1);

				socket.close();
				await ended(socket);
				open();
				await waitFor(() => generators[0].returned, { message: 'the late generator was not returned' });
				assert.strictEqual(generators[0].waits, 0, 'the late generator was started');
			});
		});

		describe(`a stream released while a read is pending (${label})`, () => {
			it('has its iterator returned once, and the value that read returns is not sent', async () => {
				const iterators = [];
				const topic = `${register(
					class extends Resource {
						subscribe() {
							return {
								[Symbol.asyncIterator]() {
									// return() leaves the pending read pending, and counts calls, as a stream sharing a source might
									const iterator = {
										returns: 0,
										resolve: undefined,
										next: () => new Promise((resolve) => (iterator.resolve = resolve)),
										return: async () => (iterator.returns++, { done: true, value: undefined }),
									};
									iterators.push(iterator);
									return iterator;
								},
							};
						}
					}
				)}/a`;
				const socket = await client.connect(`release-pending-read-${sequence}`, clean);
				assert.deepStrictEqual(await subscribe(socket, topic, qos), [qos]);
				await waitFor(() => iterators[0]?.resolve);

				assert.deepStrictEqual(await unsubscribe(socket, topic), [0]);
				assert.strictEqual(iterators[0].returns, 1);
				iterators[0].resolve({ done: false, value: LATE });
				await new Promise((resolve) => setImmediate(resolve));
				assert.strictEqual(iterators[0].returns, 1, 'the iterator was returned again');
				assert.deepStrictEqual(payloads(socket), []);

				send(socket, { cmd: 'disconnect' });
				await ended(socket);
				assert.strictEqual(iterators[0].returns, 1);
			});

			it('is not returned again when the session ends after its delivery stopped', async () => {
				const streams = [];
				const topic = `${register(
					class extends Resource {
						subscribe() {
							const stream = {
								returns: 0,
								resolve: undefined,
								[Symbol.asyncIterator]: () => stream,
								next: () => new Promise((resolve) => (stream.resolve = resolve)),
								return: async () => (stream.returns++, { done: true, value: undefined }),
							};
							streams.push(stream);
							return stream;
						}
					}
				)}/a`;
				const socket = await client.connect(`release-stopped-${sequence}`, clean);
				assert.deepStrictEqual(await subscribe(socket, topic, qos), [qos]);
				await waitFor(() => streams[0]?.resolve);

				streams[0].resolve({ done: false, value: new Error('the stream failed') });
				await ended(socket);
				assert.strictEqual(streams[0].returns, 1);
			});

			it('is closed when the session ends after its delivery stopped, if its iterator has no return()', async () => {
				const streams = [];
				const topic = `${register(
					class extends Resource {
						subscribe() {
							const stream = {
								closed: false,
								resolve: undefined,
								close: () => (stream.closed = true),
								[Symbol.asyncIterator]: () => ({
									next: () => new Promise((resolve) => (stream.resolve = resolve)),
								}),
							};
							streams.push(stream);
							return stream;
						}
					}
				)}/a`;
				const socket = await client.connect(`release-stopped-close-${sequence}`, clean);
				assert.deepStrictEqual(await subscribe(socket, topic, qos), [qos]);
				await waitFor(() => streams[0]?.resolve);

				streams[0].resolve({ done: false, value: new Error('the stream failed') });
				await ended(socket);
				assert.strictEqual(streams[0].closed, true);
			});
		});

		describe(`a pulled queue with a return() of its own (${label})`, () => {
			it('is closed by UNSUBSCRIBE, and nothing more is sent', async () => {
				const queues = [];
				const topic = `${register(
					class extends Resource {
						subscribe(request) {
							const queue = super.subscribe(request);
							queue.return = () => (queue.returnCalled = true);
							queues.push(queue);
							return queue;
						}
					}
				)}/a`;
				const socket = await client.connect(`release-queue-return-${sequence}`, clean);
				assert.deepStrictEqual(await subscribe(socket, topic, qos), [qos]);
				await waitFor(() => queues.length === 1);

				assert.deepStrictEqual(await unsubscribe(socket, topic), [0]);
				assert.strictEqual(queues[0].returnCalled, true);
				assert.strictEqual(queues[0].closed, true, 'the queue was left open');
				queues[0].send(LATE);
				await new Promise((resolve) => setImmediate(resolve));
				assert.deepStrictEqual(payloads(socket), []);

				send(socket, { cmd: 'disconnect' });
				await ended(socket);
			});
		});
	}

	it('releasing one session’s read of a shared stream leaves another session’s read running', async () => {
		const readers = [];
		const shared = {
			async *[Symbol.asyncIterator]() {
				const reader = newStream();
				readers.push(reader);
				yield* awaitValues(reader);
			},
		};
		const topic = `${register(
			class extends Resource {
				subscribe() {
					return shared;
				}
			}
		)}/a`;
		const first = await client.connect(`release-shared-a-${sequence}`, true);
		const second = await client.connect(`release-shared-b-${sequence}`, true);
		assert.deepStrictEqual(await subscribe(first, topic, 0), [0]);
		assert.deepStrictEqual(await subscribe(second, topic, 0), [0]);
		await waitFor(() => readers.length === 2);

		assert.deepStrictEqual(await unsubscribe(first, topic), [0]);
		await SHAPES.generator.released(readers[0]);
		assert.strictEqual(readers[1].released, false);
		await SHAPES.generator.deliver(readers[1], { type: 'message', id: 'a', value: { n: 3 } });
		await waitFor(() => payloads(second).length === 1);
		assert.deepStrictEqual(payloads(second), [{ n: 3 }]);
		assert.deepStrictEqual(payloads(first), []);

		send(first, { cmd: 'disconnect' });
		send(second, { cmd: 'disconnect' });
		await ended(first);
		await ended(second);
		await SHAPES.generator.released(readers[1]);
	});

	it('a durable session reset releases every subscription and deletes the session', async () => {
		const generators = [];
		const queues = [];
		const generatorName = register(generatorResource(generators));
		const queueName = register(queueResource(queues));
		const clientId = `release-reset-${sequence}`;
		const socket = await client.connect(clientId, false);
		assert.deepStrictEqual(await subscribe(socket, `${generatorName}/a`, 1), [1]);
		assert.deepStrictEqual(await subscribe(socket, `${queueName}/a`, 1), [1]);
		await waitFor(() => generators.length === 1 && queues.length === 1);
		await waitFor(async () => (await savedTopics(clientId)).length === 2);

		const refusal = Object.assign(new Error('the position can no longer resume'), {
			code: 'RESUME_HISTORY_UNAVAILABLE',
		});
		socket.session.subscriptionFailed({ topic: `${queueName}/a` }, refusal);
		assert.strictEqual(socket.session.subscriptions.length, 0);
		await SHAPES.generator.released(generators[0]);
		await SHAPES.queue.released(queues[0]);
		socket.close();
		await waitFor(() => !client.sessions.has(socket.session));
		await socket.session.writes;

		const reconnected = await client.connect(clientId, false);
		assert.strictEqual(ofCommand(reconnected, 'connack')[0].sessionPresent, false);
		send(reconnected, { cmd: 'disconnect' });
		await ended(reconnected);
	});
});
