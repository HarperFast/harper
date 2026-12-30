const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable } = require('node:stream');
const { types } = require('node:util');
const testUtils = require('../testUtils');

// set before the module reads it: a background recheck landing mid-test would be one the test did not cause
process.env.HARPER_SUBSCRIPTION_REAUTH_INTERVAL_MS ??= String(24 * 60 * 60 * 1000);

const { databases, table } = require('#src/resources/databases');
const ResourceRegistry = require('#src/resources/Resources');
const { Resource } = require('#src/resources/Resource');
const { IterableEventQueue } = require('#src/resources/IterableEventQueue');
const { subscribeToResource } = require('#src/components/mcp/resources');
const REST = require('#src/server/REST');
const { Headers: HarperHeaders } = require('#src/server/serverHelpers/Headers');
const { gateResult, releaseStream } = require('#src/server/liveStream');
const { _liveSubscriptionCount, _notifyUserChange, _sweepNow } = require('#src/server/liveSubscriptionAuth');
const { findAndValidateUser } = require('#src/security/user');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
const { mqttListener, ofCommand, payloads, send } = require('./mqttWebSocketClient.cjs');
require('#src/server/serverHelpers/serverUtilities');

const turn = () => new Promise((resolve) => setImmediate(resolve));
const message = (n) => ({ type: 'message', id: 'a', value: { n } });
const eventFrame = ({ value }) => `data: ${JSON.stringify(value)}\n\n`;

/** What feeds a resource's stream: it waits for each value until the test yields or fails it. */
class Source {
	waits = 0;
	released = false;
	#pending;
	next() {
		this.waits++;
		return new Promise((resolve, reject) => (this.#pending = { resolve, reject }));
	}
	async waiting() {
		await waitFor(() => this.#pending, { message: 'the stream is not waiting for a value' });
	}
	async yield(value) {
		await this.waiting();
		const { resolve } = this.#pending;
		this.#pending = undefined;
		resolve(value);
		// by now a value on its way to the client has been sent
		for (let i = 0; i < 5; i++) await turn();
	}
	async fail(error) {
		await this.waiting();
		const { reject } = this.#pending;
		this.#pending = undefined;
		reject(error);
		for (let i = 0; i < 5; i++) await turn();
	}
}
const END = Symbol('end');
const KEPT_USER = 'live_streams_kept';

async function* values(source, map = (value) => value) {
	try {
		while (true) {
			const value = await source.next();
			if (value === END) return;
			yield map(value);
		}
	} finally {
		source.released = true;
	}
}

/** Streams that can not be stopped by closing them, by what a resource returns. */
const STREAMS = {
	'an async generator': (source) => values(source),
	'an iterable that makes a generator per read': (source) => ({ [Symbol.asyncIterator]: () => values(source) }),
	'an iterator with no return()': (source) => ({
		[Symbol.asyncIterator]: () => ({
			next: async () => {
				const value = await source.next();
				return value === END ? { value: undefined, done: true } : { value, done: false };
			},
		}),
	}),
	'a generator whose end() does not end its pending read': (source) =>
		Object.assign(values(source), { end: () => (source.ended = true) }),
	'a frozen iterable': (source) => Object.freeze({ [Symbol.asyncIterator]: () => values(source) }),
	'a Node stream': (source) => Readable.from(values(source)),
	'a web stream': (source) =>
		new ReadableStream(
			{
				async pull(controller) {
					const value = await source.next();
					if (value === END) controller.close();
					else controller.enqueue(value);
				},
				cancel: () => void (source.released = true),
			},
			{ highWaterMark: 0 }
		),
};
/** HTTP results that carry their stream; Harper sends the last four as the body, without serializing them. */
const RESPONSES = {
	'{ headers, data }': (source) => ({ headers: { 'x-custom': 'kept' }, data: values(source) }),
	'{ contentType, data }': (source) => ({ contentType: 'text/event-stream', data: values(source, eventFrame) }),
	'{ headers, body } of a generator': (source) => ({
		headers: { 'x-custom': 'kept' },
		body: values(source, eventFrame),
	}),
	'{ headers, body } of a Node stream': (source) => ({
		headers: { 'x-custom': 'kept' },
		body: Readable.from(values(source, eventFrame), { objectMode: false }),
	}),
	'a Response': (source) =>
		new Response(
			new ReadableStream({
				async pull(controller) {
					const value = await source.next();
					if (value === END) controller.close();
					else controller.enqueue(Buffer.from(eventFrame(value)));
				},
			}),
			{ headers: { 'x-custom': 'kept' } }
		),
};

describe('A live subscription to a stream that closing does not stop', function () {
	let mqtt, httpHandler, webSocketListener, users;
	const resources = new ResourceRegistry.Resources();
	const registered = [];
	const unhandled = [];
	const onUnhandled = (reason) => unhandled.push(reason);
	let sequence = 0;
	let baseline;

	before(async () => {
		testUtils.setupTestDBPath();
		setMainIsWorker(true);
		if (!ResourceRegistry.resources) ResourceRegistry.resetResources();
		mqtt = mqttListener();
		REST.handleApplication({
			resources,
			options: { getAll: () => ({ webSocket: {} }) },
			routeFor: () => ({ urlPath: '/live-subscription-streams' }),
			server: { http: (listener) => (httpHandler = listener), ws: (listener) => ((webSocketListener = listener), []) },
		});
		const role = { id: 'live_streams_role', role: 'live_streams_role', permission: { super_user: true } };
		users = Array.from({ length: 100 }, (_, i) => ({ username: `live_streams_${i}`, active: true, role }));
		await testUtils.seedUsers([...users, { username: KEPT_USER, active: true, role }]);
		process.on('unhandledRejection', onUnhandled);
	});
	after(async () => {
		process.off('unhandledRejection', onUnhandled);
		for (const name of registered) ResourceRegistry.resources.delete(name);
		await testUtils.seedUsers();
	});
	beforeEach(() => {
		unhandled.length = 0;
		baseline = _liveSubscriptionCount();
	});
	afterEach(async () => {
		await turn();
		assert.deepStrictEqual(unhandled, []);
	});
	const tracked = () => _liveSubscriptionCount() - baseline;

	/** A user for a test to drop or change; the others share one. */
	const nextUser = () => findAndValidateUser(users.pop().username, undefined, false);
	const keptUser = () => findAndValidateUser(KEPT_USER, undefined, false);
	async function drop({ username }) {
		await databases.system.hdb_user.delete(username);
		await _notifyUserChange({ usernames: new Set([username]), roleIds: new Set() });
	}

	function resourceReturning(makeResult) {
		return class extends Resource {
			static loadAsInstance = false;
			subscribe() {
				return makeResult();
			}
			connect() {
				return makeResult();
			}
		};
	}

	/** Each opens a subscription as `user` and tells what its client has received. */
	const TRANSPORTS = {
		'MQTT, clean session': (ResourceClass, user) => openMqtt(ResourceClass, user, { clean: true, qos: 0 }),
		'MQTT, durable session': (ResourceClass, user) => openMqtt(ResourceClass, user, { clean: false, qos: 1 }),
		'WebSocket': openWebSocket,
		'Server-Sent Events': openEventStream,
		'MCP resources/subscribe': openMcp,
	};

	async function openMqtt(ResourceClass, user, { clean, qos }) {
		const name = `LiveStream${++sequence}`;
		ResourceRegistry.resources.set(name, ResourceClass, { mqtt: true });
		registered.push(name);
		const topic = `${name}/a`;
		const socket = await mqtt.connect(`live-stream-${sequence}`, clean, user);
		send(socket, { cmd: 'subscribe', messageId: 1, subscriptions: [{ topic, qos }] });
		await waitFor(() => ofCommand(socket, 'suback').length > 0);
		assert.deepStrictEqual(ofCommand(socket, 'suback')[0].granted, [qos]);
		return {
			socket,
			received: () => payloads(socket).map(({ n }) => n),
			ended: () => true,
			async unsubscribe() {
				send(socket, { cmd: 'unsubscribe', messageId: 2, unsubscriptions: [topic] });
				await waitFor(() => ofCommand(socket, 'unsuback').length > 0);
			},
			async disconnect() {
				socket.close();
				await waitFor(() => !mqtt.sessions.has(socket.session), { message: 'the session was not ended' });
				await socket.session.writes;
			},
		};
	}

	async function openWebSocket(ResourceClass, user) {
		const path = `LiveStream${++sequence}`;
		resources.set(path, ResourceClass);
		const events = new EventEmitter();
		const sent = [];
		const socket = {
			readyState: 1,
			on: (name, listener) => events.on(name, listener),
			removeListener: (name, listener) => events.removeListener(name, listener),
			send: (data) => sent.push(JSON.parse(data)),
			close() {
				if (socket.readyState === 3) return;
				socket.readyState = 3;
				setImmediate(() => events.emit('close'));
			},
			terminate: () => socket.close(),
		};
		const request = {
			method: 'GET',
			url: `/${path}/a`,
			pathname: `/${path}/a`,
			isWebSocket: true,
			headers: { asObject: {}, get: () => undefined },
			user,
		};
		void webSocketListener(socket, request, Promise.resolve({ status: 200 }));
		return {
			received: () => sent.map(({ value }) => value.n),
			ended: () => socket.readyState === 3,
			async disconnect() {
				socket.close();
				await turn();
			},
		};
	}

	async function openEventStream(ResourceClass, user) {
		const path = `LiveStream${++sequence}`;
		resources.set(path, ResourceClass);
		const headers = { accept: 'text/event-stream' };
		const request = { method: 'GET', url: `/${path}/a`, user, headers: new HarperHeaders(headers) };
		request.headers.asObject = headers;
		const response = await httpHandler(request, () => ({ status: 404 }));
		// as server/http.ts sends each kind of body
		let { body } = response;
		if (body instanceof ReadableStream) body = Readable.fromWeb(body);
		else if (!(body instanceof Readable)) body = Readable.from(body);
		let text = '';
		body.on('data', (chunk) => (text += chunk));
		body.on('error', (error) => (text += `error: ${error.message}`));
		return {
			response,
			received: () => {
				assert.doesNotMatch(text, /error/);
				return Array.from(text.matchAll(/^data: (.*)$/gm), ([, data]) => {
					const parsed = JSON.parse(data);
					return (parsed.value ?? parsed).n;
				});
			},
			ended: () => body.readableEnded,
			async disconnect() {
				body.destroy();
				await turn();
			},
		};
	}

	async function openMcp(ResourceClass, user) {
		const name = `LiveStream${++sequence}`;
		ResourceRegistry.resources.set(name, ResourceClass);
		registered.push(name);
		let updates = 0;
		const subscription = await subscribeToResource(`http://localhost/${name}/a`, user, 'application');
		assert.ok(subscription, 'the resource is subscribable');
		let stopped = false;
		subscription.onStop(() => (stopped = true));
		subscription.start(() => updates++);
		return {
			received: () => Array.from({ length: updates }, (_, i) => i + 1),
			ended: () => stopped,
			async disconnect() {
				subscription.stop();
			},
		};
	}

	const EVENT_STREAM = 'Server-Sent Events';
	const cases = [];
	for (const transport of Object.keys(TRANSPORTS)) {
		for (const [shape, make] of Object.entries(STREAMS)) cases.push({ transport, shape, make });
	}
	for (const [shape, make] of Object.entries(RESPONSES)) cases.push({ transport: EVENT_STREAM, shape, make });

	/** Opens the subscription, delivers one message, and leaves the stream waiting for its next value. */
	async function deliverOne({ transport, make }, user) {
		const source = new Source();
		const client = await TRANSPORTS[transport](
			resourceReturning(() => make(source)),
			user
		);
		await source.yield(message(1));
		await waitFor(() => client.received().length === 1, { message: 'nothing was delivered while authorized' });
		await source.waiting();
		assert.strictEqual(tracked(), 1);
		return { source, client };
	}

	for (const testCase of cases) {
		describe(`${testCase.transport}: ${testCase.shape}`, () => {
			it('delivers nothing once the user is dropped, though the stream is still waiting', async () => {
				const user = await nextUser();
				const { source, client } = await deliverOne(testCase, user);

				await drop(user);
				assert.strictEqual(tracked(), 0);
				await waitFor(() => client.ended(), { message: 'the client was left waiting on the stream' });

				await source.yield(message(2));
				assert.deepStrictEqual(client.received(), [1]);
				await client.disconnect();
			});

			it('is untracked as soon as the client disconnects, though the stream is still waiting', async () => {
				const { source, client } = await deliverOne(testCase, await keptUser());

				await client.disconnect();
				assert.strictEqual(tracked(), 0);

				await source.yield(message(2));
				assert.deepStrictEqual(client.received(), [1]);
			});

			it('is untracked when the stream ends', async () => {
				const { source, client } = await deliverOne(testCase, await keptUser());

				await source.yield(END);
				await waitFor(() => tracked() === 0, { message: 'the ended subscription is still tracked' });
				await waitFor(() => client.ended());
				await client.disconnect();
			});
		});
	}

	for (const transport of Object.keys(TRANSPORTS)) {
		const generator = { transport, make: STREAMS['an async generator'] };

		it(`${transport}: delivers nothing once the token expires`, async () => {
			const user = await nextUser();
			user.authExpiresAt = Date.now() / 1000 + 3600;
			const { source, client } = await deliverOne(generator, user);

			const { now } = Date;
			Date.now = () => now() + 2 * 3600 * 1000;
			try {
				await _sweepNow();
			} finally {
				Date.now = now;
			}
			assert.strictEqual(tracked(), 0);
			await source.yield(message(2));
			assert.deepStrictEqual(client.received(), [1]);
			assert.strictEqual(source.released, true, 'the generator was not returned once its read settled');
			await client.disconnect();
		});

		it(`${transport}: a stream that fails after the revocation is not an unhandled rejection`, async () => {
			const user = await nextUser();
			const { source, client } = await deliverOne(generator, user);

			await drop(user);
			await source.fail(new Error('the upstream feed closed'));
			assert.deepStrictEqual(client.received(), [1]);
			await client.disconnect();
		});

		it(`${transport}: is untracked when the stream fails`, async () => {
			const { source, client } = await deliverOne(generator, await keptUser());

			await source.fail(new Error('the upstream feed closed'));
			await waitFor(() => tracked() === 0, { message: 'the failed subscription is still tracked' });
			await client.disconnect();
		});

		it(`${transport}: revoking one reader of a shared iterable leaves the other delivering and tracked`, async () => {
			const sources = [];
			const shared = {
				[Symbol.asyncIterator]() {
					const source = new Source();
					sources.push(source);
					return values(source);
				},
			};
			const ResourceClass = resourceReturning(() => shared);
			const revoked = await nextUser();
			const kept = await nextUser();
			const first = await TRANSPORTS[transport](ResourceClass, revoked);
			await waitFor(() => sources.length === 1);
			const second = await TRANSPORTS[transport](ResourceClass, kept);
			await waitFor(() => sources.length === 2);

			await drop(revoked);
			assert.strictEqual(tracked(), 1);
			await sources[0].yield(message(1));
			await sources[1].yield(message(1));
			await waitFor(() => second.received().length === 1);
			assert.deepStrictEqual(first.received(), []);

			await drop(kept);
			assert.strictEqual(tracked(), 0);
			await sources[1].yield(message(2));
			assert.deepStrictEqual(second.received(), [1]);
			await first.disconnect();
			await second.disconnect();
		});
	}

	for (const transport of ['MQTT, clean session', 'MQTT, durable session']) {
		it(`${transport}: UNSUBSCRIBE untracks a stream that is still waiting`, async () => {
			const { source, client } = await deliverOne({ transport, make: STREAMS['an async generator'] }, await keptUser());

			await client.unsubscribe();
			assert.strictEqual(tracked(), 0);

			await source.yield(message(2));
			assert.deepStrictEqual(client.received(), [1]);
			assert.strictEqual(source.released, true);
			await client.disconnect();
		});
	}

	it('keeps the status and headers of a response whose stream it gates', async () => {
		for (const [shape, make] of Object.entries(RESPONSES)) {
			const { client } = await deliverOne({ transport: EVENT_STREAM, make }, await keptUser());
			assert.strictEqual(client.response.status, 200);
			if (shape !== '{ contentType, data }')
				assert.strictEqual(new Headers(client.response.headers).get('x-custom'), 'kept', shape);
			await client.disconnect();
			assert.strictEqual(tracked(), 0);
		}
	});

	it('ends a queue whose own end() fails once the user is dropped', async () => {
		for (const transport of Object.keys(TRANSPORTS)) {
			const user = await nextUser();
			let queue;
			const client = await TRANSPORTS[transport](
				resourceReturning(() => {
					queue = new IterableEventQueue();
					queue.end = () => {
						throw new Error('end() failed');
					};
					return queue;
				}),
				user
			);
			queue.send(message(1));
			await waitFor(() => client.received().length === 1);

			await drop(user);
			assert.strictEqual(queue.closed, true, transport);
			queue.send(message(2));
			await turn();
			assert.deepStrictEqual(client.received(), [1]);
			await client.disconnect();
			assert.strictEqual(tracked(), 0);
		}
	});

	it('ends a queue that a response carries once the user is dropped', async () => {
		const user = await nextUser();
		const queue = new IterableEventQueue();
		const client = await openEventStream(
			resourceReturning(() => ({ headers: {}, data: queue })),
			user
		);
		queue.send(message(1));
		await waitFor(() => client.received().length === 1);

		await drop(user);
		assert.strictEqual(queue.closed, true);
		await waitFor(() => client.ended());
		assert.strictEqual(tracked(), 0);
	});

	it('does not track a result that is delivered at once', async () => {
		for (const result of [{ headers: {}, data: { a: 1 } }, { contentType: 'text/plain', data: 'text' }, { a: 1 }]) {
			await resourceReturning(() => result).connect('a', null, { user: await keptUser(), authorize: true });
			assert.strictEqual(tracked(), 0);
		}
	});

	it('refuses a result that is delivered at once to a user whose records changed before it registered', async () => {
		const user = await nextUser();
		await databases.system.hdb_user.put({ username: user.username, active: false, role: 'live_streams_role' });
		await assert.rejects(
			async () => resourceReturning(() => ({ a: 1 })).connect('a', null, { user, authorize: true }),
			{ statusCode: 403 }
		);
		assert.strictEqual(tracked(), 0);
	});

	it('refuses, and never reads, the stream of a user whose records changed before it registered', async () => {
		const user = await nextUser();
		await databases.system.hdb_user.put({ username: user.username, active: false, role: 'live_streams_role' });
		const source = new Source();
		const generator = values(source);
		await assert.rejects(
			async () => resourceReturning(() => generator).subscribe('a', undefined, { user, authorize: true }),
			{ statusCode: 403 }
		);
		assert.strictEqual(tracked(), 0);
		assert.strictEqual(source.waits, 0);
		const afterwards = await Promise.race([generator.next(), turn().then(() => 'still open')]);
		assert.deepStrictEqual(afterwards, { value: undefined, done: true });
	});

	it('hands a table subscription on as it is, for the session to pull from', async () => {
		const Table = table({
			table: 'LiveStreamTable',
			database: 'test',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }],
		});
		const user = await nextUser();
		const context = { user, authorize: true };
		const subscription = await Table.subscribe({ id: 'a' }, undefined, context);
		assert.strictEqual(types.isProxy(subscription), false);
		assert.strictEqual(gateResult(subscription).result, subscription);
		subscription.end();

		const client = await openMqtt(Table, user, { clean: true, qos: 0 });
		const [held] = client.socket.session.subscriptions;
		assert.strictEqual(types.isProxy(held), false);
		assert.strictEqual(held.consumer?.session, client.socket.session, 'the session does not pull from it');
		assert.strictEqual(tracked(), 1);
		await Table.put({ id: 'a', n: 1 });
		await waitFor(() => client.received().length === 1);
		await drop(user);
		assert.strictEqual(tracked(), 0);
		await Table.put({ id: 'a', n: 2 });
		await turn();
		assert.deepStrictEqual(client.received(), [1]);
		await client.disconnect();
	});
});

describe('liveStream.ts', () => {
	const gated = (stream) => {
		const { result, gate } = gateResult(stream);
		let finished = 0;
		gate.onFinished = () => finished++;
		return { view: result, gate, finished: () => finished };
	};

	describe('the gated view of a stream', () => {
		it('calls the stream’s other members on the stream', () => {
			class Feed {
				#topics = ['a'];
				async *[Symbol.asyncIterator]() {}
				topics() {
					return this.#topics;
				}
				get size() {
					return this.#topics.length;
				}
			}
			const { view } = gated(new Feed());
			assert.deepStrictEqual(view.topics(), ['a']);
			assert.strictEqual(view.size, 1);
			assert.ok(view instanceof Feed);
			assert.strictEqual(view.constructor, Feed);
			assert.strictEqual(view.end, undefined, 'a method the stream lacks is not added');
		});

		it('keeps what is set on it to itself', () => {
			const stream = Object.freeze({ topic: 'own', async *[Symbol.asyncIterator]() {} });
			const first = gated(stream).view;
			const second = gated(stream).view;
			first.topic = 'first';
			second.topic = 'second';
			assert.deepStrictEqual([stream.topic, first.topic, second.topic], ['own', 'first', 'second']);
		});

		it('passes next(), throw() and return() values through to a generator', async () => {
			const seen = [];
			const { view, finished } = gated(
				(async function* () {
					try {
						seen.push(yield 1);
					} catch (error) {
						seen.push(error.message);
						yield 2;
					}
				})()
			);
			const iterator = view[Symbol.asyncIterator]();
			assert.strictEqual(Object.prototype.toString.call(iterator), '[object AsyncGenerator]');
			assert.deepStrictEqual(await iterator.next(), { value: 1, done: false });
			assert.deepStrictEqual(await iterator.throw(new Error('thrown')), { value: 2, done: false });
			assert.strictEqual(finished(), 0, 'a generator that handles the error goes on');
			assert.deepStrictEqual(await iterator.return('last'), { value: 'last', done: true });
			assert.deepStrictEqual(seen, ['thrown']);
			assert.strictEqual(finished(), 1);
		});

		it('has no throw() for an iterator without one', () => {
			const { view } = gated({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) });
			assert.strictEqual(view[Symbol.asyncIterator]().throw, undefined);
		});

		it('returns a settled step as the iterator does, and stops a synchronous generator', () => {
			const { view, gate, finished } = gated(
				(function* () {
					while (true) yield 1;
				})()
			);
			const iterator = view[Symbol.iterator]();
			assert.deepStrictEqual(iterator.next(), { value: 1, done: false });
			gate.revoke();
			assert.deepStrictEqual(iterator.next(), { value: undefined, done: true });
			assert.strictEqual(finished(), 1);
		});

		it('is finished with its last reader, and then opens no other', async () => {
			let made = 0;
			const { view, finished } = gated({
				async *[Symbol.asyncIterator]() {
					made++;
					yield made;
				},
			});
			const first = view[Symbol.asyncIterator]();
			const second = view[Symbol.asyncIterator]();
			await first.next();
			await first.return();
			assert.strictEqual(finished(), 0, 'another reader can still be delivered to');
			assert.deepStrictEqual(await second.next(), { value: 2, done: false });
			await second.return();
			assert.strictEqual(finished(), 1);
			assert.deepStrictEqual(await view[Symbol.asyncIterator]().next(), { value: undefined, done: true });
			assert.strictEqual(made, 2);
		});

		it('is finished by the end() or close() of its owner before the stream’s own runs', () => {
			for (const method of ['end', 'close']) {
				let finishedFirst;
				const { view, finished } = gated({
					async *[Symbol.asyncIterator]() {},
					[method]: () => (finishedFirst = finished()),
				});
				view[method]();
				assert.strictEqual(finishedFirst, 1, method);
			}
		});

		it('is finished by a close event only while nothing is reading it', async () => {
			class Feed extends EventEmitter {
				async *[Symbol.asyncIterator]() {
					yield 'left to read';
				}
			}
			const unread = new Feed();
			const listened = gated(unread);
			unread.emit('close');
			assert.strictEqual(listened.finished(), 1);
			assert.strictEqual(unread.listenerCount('close'), 0);

			const read = new Feed();
			const reading = gated(read);
			const iterator = reading.view[Symbol.asyncIterator]();
			read.emit('close');
			assert.strictEqual(reading.finished(), 0);
			assert.deepStrictEqual(await iterator.next(), { value: 'left to read', done: false });
			assert.strictEqual((await iterator.next()).done, true);
			assert.strictEqual(reading.finished(), 1);
		});
	});

	describe('revoking', () => {
		it('settles every pending read at once and calls the stream’s end() once per reader', async () => {
			let ends = 0;
			const { view, gate } = gated({
				[Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
				end: () => ends++,
			});
			const iterator = view[Symbol.asyncIterator]();
			const reads = [iterator.next(), iterator.next()];
			gate.revoke();
			assert.deepStrictEqual(await Promise.all(reads), [
				{ value: undefined, done: true },
				{ value: undefined, done: true },
			]);
			assert.strictEqual(ends, 1);
			view.end();
			assert.strictEqual(ends, 1, 'the owner’s own release does not end it again');
		});

		it('reports a release that fails, and still revokes', async () => {
			const { view, gate } = gated({
				[Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
				end: () => {
					throw new Error('end() failed');
				},
			});
			const pending = view[Symbol.asyncIterator]().next();
			await assert.rejects(async () => gate.revoke(), /end\(\) failed/);
			assert.deepStrictEqual(await pending, { value: undefined, done: true });
		});

		it('cancels a web stream and destroys a Node stream without waiting for their pending reads', async () => {
			let cancelled = false;
			const web = gated(
				new ReadableStream({ pull: () => new Promise(() => {}), cancel: () => void (cancelled = true) })
			);
			const webRead = web.view.getReader().read();
			web.gate.revoke();
			assert.deepStrictEqual(await webRead, { value: undefined, done: true });
			assert.strictEqual(cancelled, true);

			const source = new PassThrough({ objectMode: true });
			const node = gated(source);
			assert.ok(node.view instanceof Readable);
			node.view.resume();
			await turn();
			node.gate.revoke();
			assert.strictEqual(source.destroyed, true);
			await waitFor(() => node.view.readableEnded);
		});
	});

	it('pulls from a gated web or Node stream only as it is read', async () => {
		let pulls = 0;
		const web = gated(
			new ReadableStream({ pull: (controller) => controller.enqueue(++pulls) }, { highWaterMark: 0 })
		).view.getReader();
		await turn();
		assert.strictEqual(pulls, 0);
		assert.strictEqual((await web.read()).value, 1);
		await turn();
		assert.strictEqual(pulls, 1);
	});

	describe('releaseStream()', () => {
		const calls = [];
		const method = (name) => ({ [name]: () => (calls.push(name), name) });
		beforeEach(() => (calls.length = 0));

		it('prefers end(), then the return() of the read or the stream, then close()', () => {
			const all = { ...method('end'), ...method('return'), ...method('close') };
			const iterator = { return: () => (calls.push('iterator.return'), 'iterator.return') };
			releaseStream(all, { iterator });
			releaseStream({ ...all, end: undefined }, { iterator });
			releaseStream({ ...all, end: undefined });
			releaseStream({ ...all, end: undefined }, { iterator: {} });
			releaseStream(method('close'));
			assert.deepStrictEqual(calls, ['end', 'iterator.return', 'return', 'close', 'close']);
		});

		it('returns an iterator once, and closes a stream whose read ended without being returned', () => {
			const reader = { iterator: method('return') };
			releaseStream(method('close'), reader);
			releaseStream(method('close'), reader);
			assert.deepStrictEqual(calls, ['return']);
			releaseStream(method('close'), { iterator: null });
			releaseStream(method('close'), { iterator: undefined });
			assert.deepStrictEqual(calls, ['return', 'close']);
		});

		it('destroys a Node stream, whose teardown error is not uncaught', async () => {
			const stream = new PassThrough({ destroy: (_error, callback) => callback(new Error('teardown failed')) });
			releaseStream(stream);
			assert.strictEqual(stream.destroyed, true);
			await waitFor(() => stream.closed);
			assert.strictEqual(stream.writableEnded, false);
		});
	});
});
