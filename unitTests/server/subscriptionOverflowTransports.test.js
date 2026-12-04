const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils.js');
const { waitFor } = require('../waitFor.js');
const { table } = require('#src/resources/databases');
const { Resources } = require('#src/resources/Resources');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const { handleApplication } = require('#src/server/REST');
const { Headers } = require('#src/server/serverHelpers/Headers');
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

/** Enough writes that a subscriber reading none of them passes the limit. */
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
	/** subscription-overflow counts this thread reported, by transport */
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
			// nothing reads the body, so the stream stops pulling from the subscription
			await T.publish('first', { value: 'first' });
			await overflow(T);
			// counted when it happens, not when the stream is next read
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
				// the client has stopped reading: the socket stays over its high-water mark and never drains
				_socket: { writableNeedDrain: true, once() {}, off() {} },
				close: (code, reason) => closes.push({ code, reason }),
				send: (message) => sent.push(message),
				on: () => {},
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
			listener(ws, request, Promise.resolve(undefined));
			// the subscription registers after the upgrade's chain completes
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
			await counted('ws');
		});
	});
});
