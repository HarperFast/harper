const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils.js');
const { waitFor } = require('../waitFor.js');
const { table } = require('#src/resources/databases');
const { Resources } = require('#src/resources/Resources');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const { handleApplication } = require('#src/server/REST');
const { Headers } = require('#src/server/serverHelpers/Headers');
const { serialize, contentTypes } = require('#src/server/serverHelpers/contentTypes');
const { server } = require('#src/server/Server');
const { _assignPackageExport } = require('#src/globals');
const { IterableEventQueue } = require('#src/resources/IterableEventQueue');
const { SubscriptionOverflowError } = require('#src/utility/errors/hdbError');
const {
	addAnalyticsListener,
	checkAnalyticsEnabled,
	requestAnalyticsFlush,
	setAnalyticsEnabled,
} = require('#src/resources/analytics/write');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
require('#src/server/serverHelpers/serverUtilities');

const LIMIT = 1000;
const admin = { role: { permission: { super_user: true } } };
let sequence = 0;

function newTable() {
	const name = `Overflow${++sequence}`;
	return table({
		table: name,
		database: `subscription_overflow_${sequence}`,
		audit: true,
		attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
	});
}

function overflow(T) {
	return Promise.all(Array.from({ length: LIMIT + 50 }, (_, i) => T.publish(`m${i}`, { value: i })));
}

function parseFrame(text) {
	const frame = {};
	for (const line of text.split('\n')) {
		const colon = line.indexOf(':');
		const field = line.slice(0, colon);
		const value = line.slice(colon + 1).replace(/^ /, '');
		if (field === 'data') frame.data = JSON.parse(value);
		else if (field) frame[field] = value;
	}
	return frame;
}

describe('A subscriber that falls past subscriptions.maxQueuedEvents', function () {
	this.timeout(60_000);
	let previousLimit, analyticsWasEnabled, removeListener;
	const overflows = {};
	function counted(transport) {
		return waitFor(
			() => {
				requestAnalyticsFlush();
				return overflows[transport] > 0;
			},
			{ timeout: 5000, interval: 100, message: `no subscription-overflow was counted for ${transport}` }
		);
	}
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		previousLimit = env.get(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS);
		env.setProperty(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS, LIMIT);
		analyticsWasEnabled = checkAnalyticsEnabled(false);
		setAnalyticsEnabled(true);
		removeListener = addAnalyticsListener((metrics) => {
			for (const metric of metrics)
				if (metric.metric === 'subscription-overflow')
					overflows[metric.path] = (overflows[metric.path] ?? 0) + metric.count;
		});
	});
	after(() => {
		removeListener();
		env.setProperty(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS, previousLimit);
		setAnalyticsEnabled(analyticsWasEnabled);
	});

	describe('over Server-Sent Events', () => {
		let resources, handler;
		before(() => {
			resources = new Resources();
			handleApplication({
				resources,
				options: { getAll: () => ({ webSocket: false }) },
				routeFor: () => ({ urlPath: `/subscription-overflow-sse-${sequence++}` }),
				server: { http: (listener) => (handler = listener) },
			});
		});
		async function openStream(T) {
			const path = `Served${++sequence}`;
			resources.set(path, T, { rest: true, sse: true });
			const headers = { accept: 'text/event-stream' };
			const request = { method: 'GET', url: `/${path}/`, user: admin, headers: new Headers(headers) };
			request.headers.asObject = headers;
			const response = await handler(request, () => ({ status: 404 }));
			return response.body;
		}

		it('ends the stream with a harper-error that keeps the client position, once it reads again', async () => {
			const T = newTable();
			const body = await openStream(T);
			await T.publish('first', { value: 'first' });
			await overflow(T);
			await counted('sse');
			let text = '';
			body.on('data', (chunk) => (text += chunk));
			await new Promise((resolve) => body.once('end', resolve));
			const frames = text
				.split('\n\n')
				.filter((block) => block.trim())
				.map(parseFrame);
			const last = frames.at(-1);
			assert.strictEqual(last.event, 'harper-error');
			assert.deepStrictEqual(
				{ error: last.data.error, status: last.data.status },
				{ error: 'SUBSCRIPTION_OVERFLOW', status: 503 }
			);
			assert.match(last.data.message, /subscriptions\.maxQueuedEvents/);
			assert.strictEqual(last.id, undefined, 'the client keeps its Last-Event-ID, so a reconnect resumes');
			assert.ok(frames.length < LIMIT, `the events queued for it were not sent (${frames.length} frames)`);
		});
	});

	describe('over a REST WebSocket', () => {
		let listener, T;
		before(() => {
			T = newTable();
			handleApplication({
				resources: { getMatch: () => ({ path: 'Overflowing', Resource: T, relativeURL: '/' }) },
				options: { getAll: () => ({ webSocket: {} }) },
				routeFor: () => ({ urlPath: `/subscription-overflow-ws-${sequence++}` }),
				server: { http: () => {}, ws: (fn) => ((listener = fn), []) },
			});
		});

		it('closes with 1013 while the connection waits for its socket to drain', async () => {
			const closes = [];
			const sent = [];
			const ws = {
				_socket: { writableNeedDrain: true, once() {}, off() {} },
				close: (code, reason) => closes.push({ code, reason }),
				send: (message) => sent.push(message),
				on: () => {},
				removeListener: () => {},
			};
			const headers = {};
			const request = {
				method: 'GET',
				url: '/Overflowing/',
				pathname: '/Overflowing/',
				ip: '127.0.0.1',
				isWebSocket: true,
				user: admin,
				headers: { asObject: headers, get: (name) => headers[name.toLowerCase()] },
			};
			let handled = false;
			listener(ws, request, Promise.resolve(undefined)).then(() => (handled = true));
			await waitFor(async () => {
				await T.publish('first', { value: 'first' });
				return sent.length > 0;
			});
			await overflow(T);
			await waitFor(() => closes.length > 0, { message: 'the overflow closes a connection parked on drain' });
			assert.strictEqual(closes[0].code, 1013);
			assert.match(closes[0].reason, /^SubscriptionOverflowError: /);
			assert.ok(Buffer.byteLength(closes[0].reason) <= 123);
			assert.strictEqual(sent.length, 1, 'nothing queued for it is sent after the overflow');
			await waitFor(() => handled, { message: 'the handler parked on drain returns once the overflow closes it' });
			assert.strictEqual(closes.length, 1);
			await counted('ws');
		});

		it('closes with 1013 when a resource forwarding the subscription throws its overflow', async () => {
			let forwardingListener;
			handleApplication({
				resources: {
					getMatch: () => ({
						path: 'Forwarding',
						relativeURL: '/',
						Resource: {
							connect: () => ({
								[Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new SubscriptionOverflowError()) }),
							}),
						},
					}),
				},
				options: { getAll: () => ({ webSocket: {} }) },
				routeFor: () => ({ urlPath: `/subscription-overflow-ws-${sequence++}` }),
				server: { http: () => {}, ws: (fn) => ((forwardingListener = fn), []) },
			});
			const closes = [];
			const ws = {
				_socket: { writableNeedDrain: false, once() {}, off() {} },
				close: (code, reason) => closes.push({ code, reason }),
				send: () => {},
				on: () => {},
				removeListener: () => {},
			};
			const headers = {};
			await forwardingListener(
				ws,
				{
					method: 'GET',
					url: '/Forwarding/',
					pathname: '/Forwarding/',
					ip: '127.0.0.1',
					isWebSocket: true,
					user: admin,
					headers: { asObject: headers, get: (name) => headers[name.toLowerCase()] },
				},
				Promise.resolve(undefined)
			);
			assert.deepStrictEqual(
				closes.map(({ code }) => code),
				[1013]
			);
		});
	});

	describe('returned in a format without an error frame', () => {
		const respond = (queue, accept, encoding) =>
			serialize(queue, { headers: { asObject: { accept, 'accept-encoding': encoding } } }, { headers: new Headers() });
		function read(stream) {
			return new Promise((resolve) => {
				const chunks = [];
				stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
				stream.once('end', () => resolve({ ended: true, body: Buffer.concat(chunks) }));
				stream.once('error', (error) => resolve({ error, body: Buffer.concat(chunks) }));
			});
		}
		for (const accept of ['application/json', 'application/cbor', 'application/x-msgpack', 'text/csv']) {
			it(`fails a ${accept} response whose reader stopped reading`, async () => {
				const queue = new IterableEventQueue();
				queue.limitQueued(2);
				const stream = respond(queue, accept);
				const failed = new Promise((resolve) => stream.once('error', resolve));
				for (const value of [1, 2, 3]) queue.send({ value });
				assert.ok((await failed) instanceof SubscriptionOverflowError);
			});
		}

		it('fails a compressed response whose reader stopped reading', async () => {
			// the threshold is read when the module loads, and defaults to 0, which turns compression off
			const modulePath = require.resolve('#src/server/serverHelpers/contentTypes');
			const originalModule = require.cache[modulePath];
			const originalThreshold = env.get(CONFIG_PARAMS.HTTP_COMPRESSIONTHRESHOLD);
			env.setProperty(CONFIG_PARAMS.HTTP_COMPRESSIONTHRESHOLD, 1);
			let compressingSerialize;
			try {
				delete require.cache[modulePath];
				compressingSerialize = require(modulePath).serialize;
			} finally {
				require.cache[modulePath] = originalModule;
				env.setProperty(CONFIG_PARAMS.HTTP_COMPRESSIONTHRESHOLD, originalThreshold);
				// the fresh module registered its own map as the shared one
				server.contentTypes = contentTypes;
				_assignPackageExport('contentTypes', contentTypes);
			}
			const queue = new IterableEventQueue();
			queue.limitQueued(2);
			const response = { headers: new Headers() };
			const stream = compressingSerialize(
				queue,
				{ headers: { asObject: { 'accept': 'application/json', 'accept-encoding': 'br' } } },
				response
			);
			assert.strictEqual(response.headers.get('Content-Encoding'), 'br');
			const failed = new Promise((resolve) => stream.once('error', resolve));
			for (const value of [1, 2, 3]) queue.send({ value });
			assert.ok((await failed) instanceof SubscriptionOverflowError);
		});

		it('leaves a complete body a registered encoder returns as it is', () => {
			contentTypes.set('application/x-test-text', { serializeStream: () => 'complete' });
			try {
				assert.strictEqual(respond(new IterableEventQueue(), 'application/x-test-text'), 'complete');
			} finally {
				contentTypes.delete('application/x-test-text');
			}
		});

		it('counts an overflow a resource forwarding the subscription throws into NDJSON', async () => {
			const before = overflows.ndjson ?? 0;
			const forwarded = (async function* () {
				yield { value: 1 };
				throw new SubscriptionOverflowError();
			})();
			const result = await read(respond(forwarded, 'application/x-ndjson'));
			assert.match(result.body.toString(), /SUBSCRIPTION_OVERFLOW/);
			await waitFor(() => {
				requestAnalyticsFlush();
				return (overflows.ndjson ?? 0) > before;
			});
		});

		for (const [accept, transport, terminal] of [
			['application/x-ndjson', 'ndjson', /"\$harperStreamError":\{[^}]*SUBSCRIPTION_OVERFLOW/],
			['text/event-stream', 'sse', /event: harper-error\ndata: \{[^}]*SUBSCRIPTION_OVERFLOW/],
		]) {
			it(`ends ${accept} with its error frame when a resource forwards the subscription with yield*`, async () => {
				const before = overflows[transport] ?? 0;
				const queue = new IterableEventQueue();
				queue.limitQueued(2);
				let resumedAfterOverflow = false;
				const forwarded = (async function* () {
					yield* queue;
					resumedAfterOverflow = true;
					yield { value: 'after' };
				})();
				for (const value of [1, 2, 3]) queue.send({ value });
				const result = await read(respond(forwarded, accept));
				const body = result.body.toString();
				assert.match(body, terminal);
				assert.doesNotMatch(body, /after/);
				assert.strictEqual(resumedAfterOverflow, false);
				await waitFor(() => {
					requestAnalyticsFlush();
					return (overflows[transport] ?? 0) > before;
				});
			});
		}

		it('fails a registered encoder that returns a plain async iterable', async () => {
			contentTypes.set('application/x-test-rows', {
				serializeStream: (data) =>
					(async function* () {
						for await (const row of data) yield JSON.stringify(row);
					})(),
			});
			try {
				const queue = new IterableEventQueue();
				queue.limitQueued(2);
				const stream = respond(queue, 'application/x-test-rows');
				const failed = new Promise((resolve) => stream.once('error', resolve));
				for (const value of [1, 2, 3]) queue.send({ value });
				assert.ok((await failed) instanceof SubscriptionOverflowError);
			} finally {
				contentTypes.delete('application/x-test-rows');
			}
		});

		it('fails the response even when an earlier close listener throws', async () => {
			const queue = new IterableEventQueue();
			queue.limitQueued(2);
			queue.once('close', () => {
				throw new Error('an application listener');
			});
			const stream = respond(queue, 'application/json');
			const failed = new Promise((resolve) => stream.once('error', resolve));
			queue.send({ value: 1 });
			queue.send({ value: 2 });
			assert.throws(() => queue.send({ value: 3 }), /an application listener/);
			assert.ok((await failed) instanceof SubscriptionOverflowError);
		});

		it('counts an overflow over NDJSON and over another HTTP format', async () => {
			for (const accept of ['application/x-ndjson', 'application/json']) {
				const queue = new IterableEventQueue();
				queue.limitQueued(2);
				const stream = respond(queue, accept);
				stream.on('error', () => {});
				for (const value of [1, 2, 3]) queue.send({ value });
			}
			await counted('ndjson');
			await counted('http');
		});

		it('fails a response that is not yet attached when the subscription overflows', async () => {
			const queue = new IterableEventQueue();
			queue.limitQueued(2);
			const stream = respond(queue, 'application/json');
			for (const value of [1, 2, 3]) queue.send({ value });
			await new Promise((resolve) => setImmediate(resolve));
			assert.ok(stream.destroyed);
			assert.ok(stream.errored instanceof SubscriptionOverflowError);
		});

		it('fails a response that is read after the overflow rather than completing it', async () => {
			const queue = new IterableEventQueue();
			queue.limitQueued(2);
			for (const value of [1, 2, 3]) queue.send({ value });
			const result = await read(respond(queue, 'application/json'));
			assert.ok(result.error instanceof SubscriptionOverflowError);
		});

		it('still completes a subscription that ends without overflowing', async () => {
			const queue = new IterableEventQueue();
			queue.close({ value: 1 });
			const result = await read(respond(queue, 'application/json'));
			assert.ok(result.ended);
			assert.deepStrictEqual(JSON.parse(result.body.toString()), [{ value: 1 }]);
		});
	});
});
