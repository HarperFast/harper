const assert = require('node:assert');
const { EventEmitter, getEventListeners } = require('node:events');
const { PassThrough, pipeline, Readable, Stream } = require('node:stream');
const { types } = require('node:util');

// set before testUtils loads the module that reads it: a background recheck mid-test would be one it did not cause
process.env.HARPER_SUBSCRIPTION_REAUTH_INTERVAL_MS ??= String(24 * 60 * 60 * 1000);
const testUtils = require('../testUtils');

const { databases, table } = require('#src/resources/databases');
const ResourceRegistry = require('#src/resources/Resources');
const { Resource } = require('#src/resources/Resource');
const { IterableEventQueue } = require('#src/resources/IterableEventQueue');
const { subscribeToResource } = require('#src/components/mcp/resources');
const REST = require('#src/server/REST');
const { Headers: HarperHeaders } = require('#src/server/serverHelpers/Headers');
const { gateResult, releaseStream, sourceIterator } = require('#src/server/liveStream');
const { _liveSubscriptionCount, _notifyUserChange, _sweepNow } = require('#src/server/liveSubscriptionAuth');
const { findAndValidateUser } = require('#src/security/user');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
const { mqttListener, ofCommand, payloads, send } = require('./mqttWebSocketClient.cjs');
require('#src/server/serverHelpers/serverUtilities');

const turn = () => new Promise((resolve) => setImmediate(resolve));
const message = (n) => ({ type: 'message', id: 'a', value: { n } });
const eventFrame = ({ value }) => `data: ${JSON.stringify(value)}\n\n`;

/** Feeds a resource's stream, which waits for each value until the test yields or fails it. */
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
	/** The values as a synchronous iterator, whose steps the event-stream serializer awaits like any others. */
	steps() {
		return {
			next: async () => {
				const value = await this.next();
				return value === END ? { value: undefined, done: true } : { value, done: false };
			},
			return: () => ((this.released = true), { value: undefined, done: true }),
		};
	}
	async fail(error) {
		await this.waiting();
		const { reject } = this.#pending;
		this.#pending = undefined;
		reject(error);
		for (let i = 0; i < 5; i++) await turn();
	}
}
const failing = (what) => () => {
	throw new Error(`${what} failed`);
};
const isAsyncIterable = (value) => typeof value[Symbol.asyncIterator] === 'function';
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
/** A stream from before Node's streams were iterable, which starts when it is piped. */
function legacyStream(chunks) {
	const stream = new Stream();
	stream.destroy = () => (stream.destroyed = true);
	stream.pipe = (destination) => {
		void (async () => {
			for await (const chunk of chunks) {
				if (stream.destroyed) return;
				stream.emit('data', Buffer.from(chunk));
			}
			stream.emit('end');
		})();
		return Stream.prototype.pipe.call(stream, destination);
	};
	return stream;
}
/** HTTP results that carry their stream, in `data` to be serialized or in `body` to be sent as it is. */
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
	'{ headers, body } of a stream that can only be piped': (source) => ({
		headers: { 'x-custom': 'kept' },
		body: legacyStream(values(source, eventFrame)),
	}),
	'{ headers, data } of a synchronous iterable': (source) => ({
		headers: { 'x-custom': 'kept' },
		data: { [Symbol.iterator]: () => source.steps() },
	}),
	'{ headers, body } of a promised generator': (source) => ({
		headers: { 'x-custom': 'kept' },
		body: Promise.resolve(values(source, eventFrame)),
	}),
	'a stream with headers, as an upstream response is': (source) =>
		Object.assign(Readable.from(values(source)), { headers: { 'x-custom': 'kept' } }),
	'a response whose fields are accessors': (source) => {
		const body = values(source, eventFrame);
		return new (class {
			get status() {
				return 202;
			}
			get headers() {
				return new Headers({ 'x-custom': 'kept' });
			}
			get body() {
				return body;
			}
		})();
	},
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
	'a Response with data': (source) =>
		Object.assign(new Response(null, { headers: { 'x-custom': 'kept' } }), { data: values(source) }),
};
const neverSettles = () => ({ headers: {}, body: new Promise(() => {}) });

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
			ended: () => {
				const { subscriptions, iterated } = socket.session;
				return subscriptions.every((subscription) => !iterated?.get(subscription)?.iterator);
			},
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
		// as server/http.ts sends each kind of body; only its uWebSockets listener streams a promised one
		let body = await response.body;
		if (body instanceof ReadableStream) body = Readable.fromWeb(body);
		else if (!(body instanceof Readable)) body = Readable.from(body);
		let text = '';
		let failure;
		const sent = new PassThrough();
		sent.on('data', (chunk) => (text += chunk));
		// as server/http.ts does, which destroys the body with an error when the client disconnects
		pipeline(body, sent, (error) => (failure = error));
		return {
			response,
			received: () => {
				assert.doesNotMatch(text, /error/);
				assert.ok(!failure || sent.destroyed, failure);
				return Array.from(text.matchAll(/^data: (.*)$/gm), ([, data]) => {
					const parsed = JSON.parse(data);
					return (parsed.value ?? parsed).n;
				});
			},
			ended: () => sent.readableEnded || sent.destroyed,
			async disconnect() {
				sent.destroy();
				for (let i = 0; i < 5; i++) await turn();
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
			assert.strictEqual(client.response.status, shape.includes('accessors') ? 202 : 200, shape);
			if (shape !== '{ contentType, data }')
				assert.strictEqual(new Headers(client.response.headers).get('x-custom'), 'kept', shape);
			await client.disconnect();
			assert.strictEqual(tracked(), 0);
		}
	});

	for (const [how, sabotage] of Object.entries({
		'end() throws': (queue) => (queue.end = failing('end()')),
		'close() throws': (queue) => (queue.close = failing('close()')),
		'close() does nothing': (queue) => (queue.close = () => {}),
		'end() rejects and a close listener throws': (queue) => {
			queue.end = async () => failing('end()')();
			queue.on('close', failing('the listener'));
		},
	})) {
		it(`ends a queue whose ${how} once the user is dropped`, async () => {
			const user = await nextUser();
			const queue = new IterableEventQueue();
			sabotage(queue);
			const client = await openWebSocket(
				resourceReturning(() => queue),
				user
			);
			queue.send(message(1));
			await waitFor(() => client.received().length === 1);

			await drop(user);
			assert.strictEqual(queue.closed, true);
			queue.send(message(2));
			await turn();
			assert.deepStrictEqual(client.received(), [1]);
			assert.strictEqual(tracked(), 0);
		});
	}

	it('ends a queue whose own end() fails on every transport once the user is dropped', async () => {
		for (const transport of Object.keys(TRANSPORTS)) {
			const user = await nextUser();
			let queue;
			const client = await TRANSPORTS[transport](
				resourceReturning(() => {
					queue = new IterableEventQueue();
					queue.end = failing('end()');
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

	it('does not track a response that a transport other than HTTP refuses', async () => {
		const user = await keptUser();
		for (const make of [...Object.values(RESPONSES), () => ({ headers: {}, data: new IterableEventQueue() })]) {
			const ResourceClass = resourceReturning(() => make(new Source()));
			if (isAsyncIterable(make(new Source()))) continue;
			const client = await openWebSocket(ResourceClass, user);
			await waitFor(() => client.ended());
			const name = `LiveStream${++sequence}`;
			ResourceRegistry.resources.set(name, ResourceClass, { mqtt: true });
			registered.push(name);
			assert.strictEqual(await subscribeToResource(`http://localhost/${name}/a`, user, 'application'), null);
			const socket = await mqtt.connect(name, true, user);
			send(socket, { cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: `${name}/a`, qos: 0 }] });
			await waitFor(() => ofCommand(socket, 'suback').length > 0);
			socket.close();
			assert.strictEqual(tracked(), 0, make.toString());
		}
	});

	it('does not track a stream whose HEAD request is answered', async () => {
		for (const make of [STREAMS['an async generator'], ...Object.values(RESPONSES), neverSettles]) {
			const path = `LiveStream${++sequence}`;
			resources.set(
				path,
				resourceReturning(() => make(new Source()))
			);
			const headers = { accept: 'text/event-stream' };
			const request = {
				method: 'HEAD',
				url: `/${path}/a`,
				user: await keptUser(),
				headers: new HarperHeaders(headers),
			};
			request.headers.asObject = headers;
			await httpHandler(request, () => ({ status: 404 }));
			await waitFor(() => tracked() === 0, { message: `${make} is still tracked` });
		}
	});

	it('ends an iterable that a serializer reads through mapError()', async () => {
		const user = await nextUser();
		const source = new Source();
		class Results {
			constructor(map = (value) => value) {
				this.map = map;
			}
			[Symbol.asyncIterator]() {
				return values(source, this.map);
			}
			mapError() {
				return new Results(({ value }) => value);
			}
		}
		// the text serializer reads what map() returns
		assert.strictEqual(typeof gateResult({ [Symbol.asyncIterator]() {}, map: () => [1] }).result.map()[0], 'number');
		const path = `LiveStream${++sequence}`;
		resources.set(
			path,
			resourceReturning(() => new Results())
		);
		const headers = { accept: 'text/event-stream' };
		const request = { method: 'GET', url: `/${path}/a.json`, user, headers: new HarperHeaders(headers) };
		request.headers.asObject = headers;
		const { body } = await httpHandler(request, () => ({ status: 404 }));
		let text = '';
		body.on('data', (chunk) => (text += chunk));
		await source.yield(message(1));
		await waitFor(() => text.includes('"n":1'), { message: text });
		assert.strictEqual(tracked(), 1);
		await drop(user);
		assert.strictEqual(tracked(), 0);
		await waitFor(() => body.readableEnded);
		assert.doesNotMatch(text, /"value"/, 'it was read without mapError()');
	});

	it('holds a promised body until it settles, without waiting for it', async () => {
		const user = await nextUser();
		const { promise, resolve } = Promise.withResolvers();
		const context = { user, authorize: true };
		const ResourceClass = resourceReturning(() => ({ headers: {}, body: promise }));
		const { body } = await ResourceClass.connect('a', null, context);
		assert.strictEqual(tracked(), 1);
		await drop(user);
		assert.strictEqual(tracked(), 0);
		const source = new Source();
		const late = values(source);
		resolve(late);
		assert.strictEqual(await body, null);
		await turn();
		assert.strictEqual((await late.next()).done, true, 'the late stream was not released');

		const settling = [
			[Promise.resolve('text'), 0],
			[Promise.resolve(new IterableEventQueue()), 1],
			[Promise.resolve(values(source)), 1],
		];
		for (const [content, count] of settling) {
			const { body } = await resourceReturning(() => ({ headers: {}, body: content })).connect('a', null, {
				user: await keptUser(),
				authorize: true,
			});
			const settled = await body;
			assert.strictEqual(tracked(), count);
			if (count) await releaseStream(settled);
			assert.strictEqual(tracked(), 0);
		}
		const closed = new IterableEventQueue();
		closed.close();
		await resourceReturning(() => ({ headers: {}, body: Promise.resolve(closed) })).connect('a', null, {
			user: await keptUser(),
			authorize: true,
		});
		await waitFor(() => tracked() === 0, { message: 'a queue that was closed already is still tracked' });

		const rejecting = resourceReturning(() => ({ headers: {}, body: Promise.reject(new Error('no body')) }));
		const response = await rejecting.connect('a', null, { user: await keptUser(), authorize: true });
		await assert.rejects(response.body, /no body/);
		assert.strictEqual(tracked(), 0);
		// which refuses the response, and reads nothing of it
		const client = await openWebSocket(rejecting, await keptUser());
		await waitFor(() => client.ended());
		assert.strictEqual(tracked(), 0);
	});

	it('ends a queue that a promised body settled to, though its own end() and close() fail', async () => {
		const user = await nextUser();
		const queue = new IterableEventQueue();
		queue.end = failing('end()');
		queue.close = () => {};
		const { body } = await resourceReturning(() => ({ headers: {}, body: Promise.resolve(queue) })).connect('a', null, {
			user,
			authorize: true,
		});
		assert.strictEqual(await body, queue);
		await drop(user);
		assert.strictEqual(queue.closed, true);
		assert.strictEqual(tracked(), 0);
	});

	it('settles a promised body that never does, once its user is dropped', async () => {
		const user = await nextUser();
		const revoked = await resourceReturning(neverSettles).connect('a', null, { user, authorize: true });
		await drop(user);
		assert.strictEqual(await revoked.body, null);
		assert.strictEqual(tracked(), 0);
	});

	it('is untracked when the request it was opened with is aborted, though nothing has let go of the stream', async () => {
		for (const make of [...Object.values(STREAMS), ...Object.values(RESPONSES), neverSettles]) {
			const client = new AbortController();
			const context = { user: await keptUser(), authorize: true, signal: client.signal };
			const connect = async (source) => resourceReturning(() => make(source)).connect('a', null, context);
			const result = await connect(new Source());
			assert.strictEqual(tracked(), 1, make.toString());
			assert.strictEqual(getEventListeners(client.signal, 'abort').length, 1);
			client.abort();
			assert.strictEqual(tracked(), 0, make.toString());
			assert.strictEqual(getEventListeners(client.signal, 'abort').length, 0);
			if (make === neverSettles) assert.strictEqual(await result.body, null);

			await connect(new Source());
			assert.strictEqual(tracked(), 0, `${make} is tracked for a client that is gone already`);
		}
	});

	it('ends a stream whatever its own `closed` is, and the body of a queue that is closed', async () => {
		const closedQueue = (content) => {
			const queue = Object.assign(new IterableEventQueue(), content);
			queue.close();
			return queue;
		};
		for (const result of [
			Object.assign(values(new Source()), { closed: new Promise(() => {}) }),
			Object.assign(values(new Source()), { closed: () => false }),
			Object.assign(values(new Source()), { closed: true }),
			// which HTTP serializes as a value, and so sends what the result yields
			Object.assign(values(new Source()), { contentType: 'text/plain', data: new URLSearchParams('a=1') }),
			closedQueue({ headers: {}, body: values(new Source()) }),
			closedQueue({ contentType: 'text/plain', data: values(new Source()) }),
		]) {
			const user = await nextUser();
			const view = await resourceReturning(() => result).connect('a', null, { user, authorize: true });
			assert.strictEqual(tracked(), 1);
			const pending = [view.body, view.data, view].find((stream) => stream?.next).next();
			await drop(user);
			assert.deepStrictEqual(await pending, { value: undefined, done: true });
			assert.strictEqual(tracked(), 0);
		}
	});

	it('gates what HTTP sends of a result that is a stream as well, and what a WebSocket iterates of it', async () => {
		for (const makeOuter of [() => values(new Source()), () => new IterableEventQueue()]) {
			for (const makeContent of [
				(body) => ({ headers: {}, body }),
				(body) => ({ headers: {}, body: Promise.resolve(body) }),
				(data) => ({ headers: {}, data: { contentType: 'text/plain', data } }),
				(data) => ({ contentType: 'text/plain', data }),
			]) {
				const user = await nextUser();
				const ResourceClass = resourceReturning(() => Object.assign(makeOuter(), makeContent(values(new Source()))));
				const sent = await ResourceClass.connect('a', null, { user, authorize: true });
				const iterated = await ResourceClass.connect('a', new IterableEventQueue(), { user, authorize: true });
				assert.strictEqual(tracked(), 2);
				const content = await (sent.body ?? sent.data.data ?? sent.data);
				const reads = [content.next(), iterated[Symbol.asyncIterator]().next()];
				await drop(user);
				const over = { value: undefined, done: true };
				assert.deepStrictEqual(await Promise.all(reads), [over, over]);
				assert.strictEqual(tracked(), 0);
			}
		}
		const finite = Object.assign(new IterableEventQueue(), { headers: {}, body: 'text' });
		await resourceReturning(() => finite).connect('a', null, { user: await keptUser(), authorize: true });
		assert.strictEqual(tracked(), 0);
	});

	it('writes the head of a response whose body it gates', async () => {
		const user = await nextUser();
		const body = new PassThrough();
		const response = await resourceReturning(() => ({
			headers: { 'x-custom': 'kept' },
			handlesHeaders: true,
			body,
		})).connect('a', null, { user, authorize: true });
		assert.strictEqual(response.handlesHeaders, undefined);
		assert.strictEqual(response.headers['x-custom'], 'kept');
		assert.strictEqual(tracked(), 1);
		await drop(user);
		assert.strictEqual(tracked(), 0);
		assert.strictEqual(body.destroyed, true);
	});

	it('leaves the rejection of a promised body to what reads it later', async () => {
		const { result } = gateResult({ headers: {}, body: Promise.reject(new Error('no body')) });
		await turn();
		await assert.rejects(result.body, /no body/);
	});

	it('leaves data that HTTP serializes as a value alone', () => {
		const result = { contentType: 'text/plain', data: new URLSearchParams('a=1') };
		assert.deepStrictEqual(gateResult(result), { result });
	});

	it('does not track a synchronous generator that the transport refuses', async () => {
		let returned = 0;
		const ResourceClass = resourceReturning(() => {
			const generator = (function* () {
				yield message(1);
			})();
			const giveUp = generator.return.bind(generator);
			return Object.assign(generator, { return: (value) => (returned++, giveUp(value)) });
		});
		const user = await keptUser();

		const socket = await mqtt.connect('live-stream-synchronous', true, user);
		ResourceRegistry.resources.set('LiveStreamSynchronous', ResourceClass, { mqtt: true });
		registered.push('LiveStreamSynchronous');
		send(socket, { cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: 'LiveStreamSynchronous/a', qos: 0 }] });
		await waitFor(() => ofCommand(socket, 'suback').length > 0);
		assert.strictEqual(returned, 1);
		socket.close();

		const client = await openWebSocket(ResourceClass, user);
		await waitFor(() => client.ended());
		assert.strictEqual(returned, 2);

		assert.strictEqual(
			await subscribeToResource('http://localhost/LiveStreamSynchronous/a', user, 'application'),
			null
		);
		assert.strictEqual(returned, 3);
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
		const results = [() => ({ a: 1 }), () => ({ headers: {}, body: Promise.resolve('text') })];
		for (const makeResult of results) {
			await assert.rejects(async () => resourceReturning(makeResult).connect('a', null, { user, authorize: true }), {
				statusCode: 403,
			});
			assert.strictEqual(tracked(), 0);
		}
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
		gate.whenFinished(() => finished++);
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

		it('returns an iterator that has no throw() when its consumer throws', async () => {
			let returned = 0;
			const own = { next: async () => ({ value: 1, done: false }), return: async () => (returned++, { done: true }) };
			const { view, finished } = gated({ [Symbol.asyncIterator]: () => own });
			await assert.rejects(view[Symbol.asyncIterator]().throw(new Error('thrown')), /thrown/);
			assert.deepStrictEqual([returned, finished()], [1, 1]);
		});

		it('returns a settled step as the iterator does, and stops a synchronous generator', () => {
			const { view, gate, finished } = gated(
				(function* () {
					while (true) yield 1;
				})()
			);
			const iterator = view[Symbol.iterator]();
			assert.deepStrictEqual(iterator.next(), { value: 1, done: false });
			gate.release();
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

		it('is finished by a close event only if its events are what is taken', async () => {
			class Feed extends EventEmitter {
				async *[Symbol.asyncIterator]() {
					yield 'left to read';
				}
			}
			const taken = new Feed();
			const listened = gated(taken);
			listened.view.on('data', () => {});
			taken.emit('close');
			assert.strictEqual(listened.finished(), 1);
			assert.strictEqual(taken.listenerCount('close'), 0);

			for (const readFirst of [true, false]) {
				const feed = new Feed();
				const { view, finished } = gated(feed);
				let iterator = readFirst && view[Symbol.asyncIterator]();
				feed.emit('close');
				assert.strictEqual(finished(), 0);
				iterator ||= view[Symbol.asyncIterator]();
				assert.deepStrictEqual(await iterator.next(), { value: 'left to read', done: false });
				assert.strictEqual((await iterator.next()).done, true);
				assert.strictEqual(finished(), 1);
			}
		});

		it('passes no event on once it is over, and stops passing them to a listener that is removed', () => {
			class Feed extends EventEmitter {
				async *[Symbol.asyncIterator]() {}
			}
			const feed = new Feed();
			const { view, gate } = gated(feed);
			const taken = { first: [], second: [] };
			const first = (value) => taken.first.push(value);
			view.on('data', first);
			view.on('data', (value) => taken.second.push(value));
			feed.emit('data', 1);
			view.removeListener('data', first);
			feed.emit('data', 2);
			for (const add of ['once', 'prependListener', 'prependOnceListener', 'addListener'])
				view[add]('data', () => taken.first.push(add));
			gate.release();
			view.on('data', first);
			feed.emit('data', 3);
			assert.deepStrictEqual(taken, { first: [1], second: [1, 2] });
			assert.deepStrictEqual(feed.eventNames(), []);
		});

		it('gates a Node stream or web stream that map() returns, and leaves a string alone', async () => {
			for (const kind of ['Node', 'web']) {
				const source = new Source();
				const mapped = kind === 'Node' ? Readable.from(values(source)) : STREAMS['a web stream'](source);
				let ended = 0;
				const { view, gate } = gated({ async *[Symbol.asyncIterator]() {}, map: () => mapped, end: () => ended++ });
				const received = [];
				const reading = (async () => {
					for await (const value of kind === 'Node'
						? view.map().pipe(new PassThrough({ objectMode: true }))
						: view.map())
						received.push(value);
				})();
				await source.yield(1);
				await waitFor(() => received.length === 1);
				gate.release();
				await reading;
				assert.deepStrictEqual(received, [1], kind);
				assert.strictEqual(ended, 1);
				assert.strictEqual(
					kind === 'Node' ? mapped.destroyed : !mapped.locked,
					true,
					`the ${kind} stream is left open`
				);
			}
			assert.strictEqual(gated({ async *[Symbol.asyncIterator]() {}, map: () => 'text' }).view.map(), 'text');
		});

		it('takes a throw() during a read for its consumer leaving, as a destroyed pipeline’s is', async () => {
			let released = false;
			const { view, finished } = gated(
				(async function* () {
					try {
						yield 1;
					} finally {
						released = true;
					}
				})()
			);
			const pending = view.next();
			const thrown = view.throw(new Error('Premature close'));
			assert.deepStrictEqual(await pending, { value: undefined, done: true });
			await assert.rejects(thrown, /Premature close/);
			assert.strictEqual(finished(), 1);
			await turn();
			assert.strictEqual(released, true);
		});

		it('returns an iterator whose read failed, as it may clean up only there', async () => {
			for (const next of [async () => Promise.reject(new Error('no feed')), failing('next()')]) {
				let returned = 0;
				const { view, gate } = gated({
					[Symbol.asyncIterator]: () => ({ next, return: async () => (returned++, { value: undefined, done: true }) }),
				});
				await assert.rejects(async () => view[Symbol.asyncIterator]().next(), /no feed|next\(\) failed/);
				gate.release();
				assert.strictEqual(returned, 1);
			}
		});

		it('delivers nothing after its owner ends it, whatever the stream does', async () => {
			for (const method of ['end', 'close', 'onDone', 'destroy', 'cancel']) {
				const source = new Source();
				const { view } = gated(Object.assign(values(source), { [method]() {} }));
				const pending = view.next();
				view[method]();
				assert.strictEqual((await pending).done, true, method);
				await source.yield(1);
				assert.strictEqual((await view[Symbol.asyncIterator]().next()).done, true, method);
			}
		});

		it('settles a read whose step can not be inspected', async () => {
			const step = {
				get done() {
					throw new Error('no step');
				},
			};
			const { view, finished } = gated({ [Symbol.asyncIterator]: () => ({ next: async () => step }) });
			await assert.rejects(view[Symbol.asyncIterator]().next(), /no step/);
			assert.strictEqual(finished(), 1);
			const settled = gated({ [Symbol.asyncIterator]: () => ({ next: () => step }) });
			assert.throws(() => settled.view[Symbol.asyncIterator]().next(), /no step/);
			assert.strictEqual(settled.finished(), 1);
		});

		it('hands on itself, and not the stream, from a method that returns the stream', () => {
			class Feed extends EventEmitter {
				async *[Symbol.asyncIterator]() {}
			}
			const { view } = gated(new Feed());
			assert.strictEqual(
				view.on('error', () => {}),
				view
			);
		});

		it('settles its other reads when one of them ends the stream', async () => {
			const steps = [];
			const { view, finished } = gated({
				[Symbol.asyncIterator]: () => ({ next: () => new Promise((resolve) => steps.push(resolve)) }),
			});
			const iterator = view[Symbol.asyncIterator]();
			const first = iterator.next();
			const second = iterator.next();
			steps[1]({ value: undefined, done: true });
			assert.strictEqual((await second).done, true);
			assert.strictEqual(finished(), 1);
			steps[0]({ value: 'late', done: false });
			assert.deepStrictEqual(await first, { value: undefined, done: true });
		});

		it('drops what a next() yields that ends the read itself', async () => {
			for (const step of [
				{ value: 1, done: false },
				Promise.resolve({ value: 1, done: false }),
				new Promise(() => {}),
			]) {
				let iterator;
				const { view, finished } = gated({
					[Symbol.asyncIterator]: () => ({
						next() {
							void iterator.return();
							return step;
						},
						return: async () => ({ value: undefined, done: true }),
					}),
				});
				iterator = view[Symbol.asyncIterator]();
				assert.deepStrictEqual(await iterator.next(), { value: undefined, done: true });
				assert.strictEqual(finished(), 1);
			}
		});

		it('is finished, and settles its read, though the stream’s emitter hooks throw', async () => {
			class Feed extends EventEmitter {
				async *[Symbol.asyncIterator]() {}
			}
			const feed = new Feed();
			feed.on('removeListener', () => {
				throw new Error('hook failed');
			});
			const { view, finished } = gated(feed);
			view.on('data', () => {});
			assert.strictEqual((await view[Symbol.asyncIterator]().next()).done, true);
			assert.strictEqual(finished(), 1);
		});

		it('keeps the protocol of the stream once it is over', async () => {
			const { view, gate } = gated(values(new Source()));
			gate.release();
			assert.ok(types.isPromise(view.next()));
			assert.ok(types.isPromise(view.throw(new Error('late'))));
			assert.ok(types.isPromise(view.return()));
			await view.next();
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
			gate.release();
			assert.deepStrictEqual(await Promise.all(reads), [
				{ value: undefined, done: true },
				{ value: undefined, done: true },
			]);
			assert.strictEqual(ends, 1);
			view.end();
			assert.strictEqual(ends, 1, 'the owner’s own release does not end it again');
		});

		it('leaves the stream’s own end() to run once, also after the stream ended by itself', async () => {
			let ends = 0;
			const { view } = gated({ async *[Symbol.asyncIterator]() {}, end: () => ends++ });
			await view[Symbol.asyncIterator]().next();
			assert.strictEqual(ends, 0);
			releaseStream(view);
			releaseStream(view);
			assert.strictEqual(ends, 1);
		});

		it('ends the hold on a stream that was never read and has nothing to call', () => {
			const { view, finished } = gated({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) });
			releaseStream(view);
			assert.strictEqual(finished(), 1);
		});

		it('reports a release that fails, and still revokes', async () => {
			const { view, gate } = gated({
				[Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
				end: () => {
					throw new Error('end() failed');
				},
			});
			const pending = view[Symbol.asyncIterator]().next();
			await assert.rejects(async () => gate.release(), /end\(\) failed/);
			assert.deepStrictEqual(await pending, { value: undefined, done: true });
		});

		it('cancels a web stream and destroys a Node stream without waiting for their pending reads', async () => {
			let cancelled = false;
			const web = gated(
				new ReadableStream({ pull: () => new Promise(() => {}), cancel: () => void (cancelled = true) })
			);
			const webRead = web.view.getReader().read();
			web.gate.release();
			assert.deepStrictEqual(await webRead, { value: undefined, done: true });
			assert.strictEqual(cancelled, true);

			const source = new PassThrough({ objectMode: true });
			const node = gated(source);
			assert.ok(node.view instanceof Readable);
			node.view.resume();
			await turn();
			node.gate.release();
			assert.strictEqual(source.destroyed, true);
			await waitFor(() => node.view.readableEnded);
		});
	});

	it('reads at most one value ahead of a web or Node stream’s consumer', async () => {
		let pulls = 0;
		const web = gated(
			new ReadableStream({ pull: (controller) => controller.enqueue(++pulls) }, { highWaterMark: 0 })
		).view.getReader();
		await turn();
		assert.strictEqual(pulls, 0);
		assert.strictEqual((await web.read()).value, 1);
		await turn();
		assert.strictEqual(pulls, 1);

		let made = 0;
		const node = gated(
			Readable.from(
				(async function* () {
					while (true) yield ++made;
				})()
			)
		);
		const stalled = new PassThrough({ objectMode: true, highWaterMark: 1 });
		node.view.pipe(stalled);
		await waitFor(() => stalled.readableLength > 0);
		for (let i = 0; i < 10; i++) await turn();
		assert.ok(node.view.readableLength <= 1, `${node.view.readableLength} are held`);
	});

	it('cancels a web stream with its consumer’s reason, and unlocks it when it is over', async () => {
		let reason;
		const cancelled = new ReadableStream({ cancel: (given) => void (reason = given) });
		await gated(cancelled).view.cancel('enough');
		assert.strictEqual(reason, 'enough');
		assert.strictEqual(cancelled.locked, false);

		const failed = new ReadableStream({ start: (controller) => controller.error(new Error('no feed')) });
		await assert.rejects(gated(failed).view.getReader().read(), /no feed/);
		assert.strictEqual(failed.locked, false);

		const ended = new ReadableStream({ start: (controller) => controller.close() });
		assert.strictEqual((await gated(ended).view.getReader().read()).done, true);
		assert.strictEqual(ended.locked, false);
	});

	it('does not leave an error uncaught that a Node stream has before it is read', async () => {
		const source = new Readable({ read() {} });
		const { view } = gated(source);
		source.destroy(new Error('no such file'));
		await waitFor(() => source.closed);
		await assert.rejects(view[Symbol.asyncIterator]().next(), /no such file/);

		const legacy = new Stream();
		const unread = gated(legacy).view;
		legacy.emit('error', new Error('no such file'));
		await turn();
		await assert.rejects(unread[Symbol.asyncIterator]().next(), /no such file/);
	});

	it('listens once for the errors of a Node stream that is returned again', () => {
		const source = new PassThrough();
		const { gate } = gated(source);
		const listeners = source.listenerCount('error');
		gated(source);
		gate.release();
		assert.strictEqual(source.listenerCount('error'), listeners);
	});

	it('reads a stream that starts only once it is piped', async () => {
		const legacy = legacyStream(['started']);
		let piped = 0;
		legacy.on('data', () => piped++);
		const { view } = gated(legacy);
		await turn();
		assert.strictEqual(piped, 0, 'it was started before it was read');
		const chunks = [];
		for await (const chunk of view) chunks.push(chunk);
		assert.strictEqual(Buffer.concat(chunks).toString(), 'started');
	});

	it('tells whether the stream behind a gated iterator can be returned', () => {
		const iterator = (own) => gated({ [Symbol.asyncIterator]: () => own }).view[Symbol.asyncIterator]();
		const returnable = { next() {}, return() {} };
		assert.strictEqual(sourceIterator(iterator(returnable)), returnable);
		assert.strictEqual(sourceIterator(iterator({ next() {} })).return, undefined);
		assert.strictEqual(sourceIterator(iterator(iterator({ next() {} }))).return, undefined, 'gated twice');
		assert.strictEqual(sourceIterator(returnable), returnable);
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
			const failingLate = Object.assign(new Stream(), { destroy: async () => failing('destroy()')() });
			await assert.rejects(releaseStream(failingLate), /destroy\(\) failed/);
			assert.strictEqual(stream.writableEnded, false);
		});
	});
});
