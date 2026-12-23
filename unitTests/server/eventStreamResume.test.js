const assert = require('node:assert');
const { setTimeout: sleep } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils.js');
const { waitFor } = require('../waitFor.js');
const { table, recordTableDrop } = require('#src/resources/databases');
const { Resource } = require('#src/resources/Resource');
const { Resources } = require('#src/resources/Resources');
const { RequestTarget } = require('#src/resources/RequestTarget');
const { transaction } = require('#src/resources/transaction');
const { DatabaseTransaction } = require('#src/resources/DatabaseTransaction');
const { persistOriginClosedFloor, raiseAuditFloor } = require('#src/resources/auditStore');
const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const {
	certifyOriginFloor,
	publishOriginFloor,
	getOriginClosedFloor,
	raiseUnresumableThrough,
	reloadInFlight,
	reloadPending,
	reloadSettled,
	unresumableThrough,
} = require('#src/resources/originClosedFloor');
const { setOriginCaptureIntervalForTests } = require('#src/resources/transactionBroadcast');
const { membersDigest, writeCopyBounds, fenceUnfencedCopies } = require('#src/resources/subscriptionCheckpoint');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const { handleApplication } = require('#src/server/REST');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { Headers } = require('#src/server/serverHelpers/Headers');
const { setEventStreamCheckpointIntervalForTests } = require('#src/server/serverHelpers/eventStreamResume');
const { IterableEventQueue } = require('#src/resources/IterableEventQueue');
const { aheadOfClockForTests } = require('#src/resources/Table');
const { EVENT_STREAM_CURSOR, tableEventSerializer } = require('#src/server/serverHelpers/eventStreamIds');
require('#src/server/serverHelpers/serverUtilities');

const isRocksDB = process.env.HARPER_STORAGE_ENGINE !== 'lmdb';
const admin = { role: { permission: { super_user: true } } };
const SCALAR_ID = isRocksDB ? /^\d+(\.\d+)?@[0-9a-f]{32}\.[0-9a-f]{16}$/ : /^\d+(\.\d+)?$/;
const TOKEN_ID = /^[A-Za-z0-9_-]{40,}$/;
let sequence = 0;

function tableInOwnDatabase() {
	const name = `EventStream${++sequence}`;
	return table({
		table: name,
		database: `event_stream_${name}`,
		audit: true,
		attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
	});
}

function rest(resources, options = {}, { urlPath = `/event-stream-resume-${sequence++}`, appName = 'app' } = {}) {
	let handler;
	handleApplication({
		resources,
		appName,
		options: { getAll: () => ({ webSocket: false, ...options }) },
		routeFor: () => ({ urlPath }),
		server: { http: (listener) => (handler = listener) },
	});
	const send = (url, headers = {}) => {
		const request = (send.last = { method: 'GET', url, user: admin, headers: new Headers(headers) });
		request.headers.asObject = headers;
		return handler(request, () => ({ status: 404 }));
	};
	return send;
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

const open = [];
async function connect(request, url, lastEventId) {
	const headers = { accept: 'text/event-stream' };
	if (lastEventId !== undefined) headers['last-event-id'] = lastEventId;
	const response = await request(url, headers);
	const stream = { status: response.status, frames: [], lastEventId, close() {} };
	if (typeof response.body?.on !== 'function') {
		stream.frames.push(parseFrame(String(response.body ?? '').trim()));
		return stream;
	}
	let buffer = '';
	response.body.on('data', (chunk) => {
		buffer += chunk;
		for (let end; (end = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(end + 2)) {
			const frame = parseFrame(buffer.slice(0, end));
			if (frame.id !== undefined) stream.lastEventId = frame.id;
			stream.frames.push(frame);
		}
	});
	response.body.on('error', () => {});
	let closed = false;
	response.body.on('close', () => (closed = true));
	stream.ended = () => waitFor(() => closed, 15_000);
	stream.close = () => response.body.destroy();
	stream.values = () => stream.frames.map((frame) => frame.data?.value?.value).filter((value) => value !== undefined);
	stream.frameOf = (value) => stream.frames.find((frame) => frame.data?.value?.value === value);
	stream.tokens = () => stream.frames.filter((frame) => frame.event === 'harper-checkpoint');
	open.push(stream);
	return stream;
}

function decodeToken(id) {
	return JSON.parse(Buffer.from(id, 'base64url').toString());
}

function encodeToken(checkpoint) {
	return Buffer.from(JSON.stringify(checkpoint)).toString('base64url');
}

/** One certification round, as the maintenance tick runs it. */
function certify(T) {
	const rootStore = T.primaryStore.rootStore;
	// a floor certifies only once synced; the pinned engine may predate syncWal, so the tick's sync is stood in for
	if (typeof rootStore.syncWal !== 'function') rootStore.syncWal = () => Promise.resolve();
	let floor = certifyOriginFloor(rootStore);
	for (let retry = 0; floor === null && retry < 100; retry++) floor = certifyOriginFloor(rootStore);
	if (floor) {
		persistOriginClosedFloor(T.auditStore, floor);
		publishOriginFloor(rootStore, floor);
	}
	return getOriginClosedFloor(rootStore)?.floor ?? 0;
}

async function certifiedToken(T, stream) {
	await sleep(2);
	const floor = certify(T);
	let id;
	await waitFor(() => {
		id = stream.tokens().findLast((frame) => decodeToken(frame.id).time >= floor)?.id;
		return id;
	}, 15_000);
	return id;
}

/** A base copy: rows stored with no audit entry, then the table's reload marker. Resolves with the marker's key. */
async function copyInto(T, ids) {
	for (const id of ids) await T.primaryStore.put(id, { id, value: id });
	await T.writeReloadMarker();
	let markerKey;
	for (const entry of T.auditStore.getRange({ start: 1 })) {
		if (entry.type === 'reload' && entry.tableId === T.tableId) markerKey = entry.txnLogKey;
	}
	return markerKey;
}

// its writes take its log key now, so it commits below whatever commits before the returned function is called
async function heldTransaction(T, ...ids) {
	let commit;
	const committed = transaction({}, async (context) => {
		for (const id of ids) await T.put(id, { value: id }, context);
		await new Promise((resolve) => (commit = resolve));
	});
	await waitFor(() => commit);
	return () => {
		commit();
		return committed;
	};
}

describe('Table event stream resume (harper#515)', function () {
	let resources, request;
	function served(Class) {
		const path = `Served${++sequence}`;
		resources.set(path, Class, { rest: true, sse: true });
		return `/${path}/`;
	}
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		setOriginCaptureIntervalForTests(100);
		setEventStreamCheckpointIntervalForTests(1000);
		resources = new Resources();
		request = rest(resources);
	});
	after(() => {
		setOriginCaptureIntervalForTests();
		setEventStreamCheckpointIntervalForTests();
	});
	afterEach(() => {
		for (const stream of open.splice(0)) stream.close();
	});

	it('gives each logged event its log key as the id, and a snapshot row none', async () => {
		const T = tableInOwnDatabase();
		const url = served(T);
		await T.put('seed', { value: 'seed' });
		const stream = await connect(request, url);
		assert.strictEqual(stream.status, 200);
		await waitFor(() => stream.frameOf('seed'));
		await T.put('a', { value: 'a' });
		await waitFor(() => stream.frameOf('a'));
		assert.strictEqual(stream.frameOf('seed').data.fromScan, true);
		assert.strictEqual(stream.frameOf('seed').id, undefined);
		const frame = stream.frameOf('a');
		assert.match(frame.id, SCALAR_ID);
		assert.strictEqual(Number(frame.id.split('@')[0]), frame.data.localTime, 'the id round-trips the fractional key');
		assert.deepStrictEqual(Object.keys(frame).sort(), ['data', 'id'], 'the data line is the event, as before');
	});

	it('resumes from a scalar id, redelivering its own event and every one after it', async () => {
		const T = tableInOwnDatabase();
		const url = served(T);
		const first = await connect(request, url);
		await T.put('a', { value: 'a' });
		await waitFor(() => first.frameOf('a'));
		const id = first.lastEventId;
		first.close();
		await T.put('b', { value: 'b' });
		await T.put('c', { value: 'c' });
		const resumed = await connect(request, url, id);
		assert.strictEqual(resumed.status, 200);
		await waitFor(() => resumed.frameOf('c'));
		assert.deepStrictEqual(resumed.values(), ['a', 'b', 'c']);
		assert.ok(
			resumed.frames.every((frame) => !frame.data?.fromScan),
			'a resume replays the log and takes no snapshot'
		);
	});

	it('refuses an id it did not issue with 400, before any event', async () => {
		const url = served(tableInOwnDatabase());
		for (const id of [
			'not an id',
			'abc',
			encodeToken({ v: 2 }),
			encodeToken(null),
			'0',
			'12@short',
			'A'.repeat(5000),
		]) {
			const stream = await connect(request, url, id);
			assert.strictEqual(stream.status, 400, id.slice(0, 20));
		}
		// a repeated header, as uWS hands it over
		const repeated = await request(url, { 'accept': 'text/event-stream', 'last-event-id': ['12', '13'] });
		assert.strictEqual(repeated.status, 400);
	});

	it('passes the header to a custom resource as request.lastEventId, and reads none of it', async () => {
		const seen = [];
		class Feed extends Resource {
			static loadAsInstance = false;
			static async *connect(_target, _incomingMessages, context) {
				seen.push(['connect', context.lastEventId]);
				yield { event: 'turn', data: { n: 1 }, id: 'turn-1' };
			}
			static async *get(_target, context) {
				seen.push(['get', context.lastEventId]);
				yield { event: 'turn', data: { n: 1 }, id: 'turn-1' };
			}
		}
		const url = served(Feed);
		const stream = await connect(request, url, 'turn-0');
		await stream.ended();
		assert.deepStrictEqual(stream.frames, [{ event: 'turn', data: { n: 1 }, id: 'turn-1' }]);
		// an Accept list negotiates the event stream for an ordinary GET
		const response = await request(url, {
			'accept': 'text/event-stream, application/json;q=0.5',
			'last-event-id': '7',
		});
		assert.strictEqual(response.headers.get('Content-Type'), 'text/event-stream');
		for await (const _chunk of response.body);
		await request(url, { accept: 'text/event-stream' });
		await request(url, { 'accept': 'text/event-stream', 'last-event-id': ['a', 'b'] });
		assert.deepStrictEqual(seen, [
			['connect', 'turn-0'],
			['get', '7'],
			['connect', undefined],
			['connect', 'a, b'],
		]);
	});

	it('leaves a table subclass that overrides subscribe or connect alone, however it declares the override', async () => {
		const T = tableInOwnDatabase();
		const requests = [];
		const seen = (subscriptionRequest) => requests.push({ ...subscriptionRequest });
		const overriding = {
			'a subscribe method': class extends T {
				subscribe(subscriptionRequest) {
					seen(subscriptionRequest);
					return super.subscribe(subscriptionRequest);
				}
			},
			'a subscribe field': class extends T {
				subscribe = (subscriptionRequest) => {
					seen(subscriptionRequest);
					return T.prototype.subscribe.call(this, subscriptionRequest);
				};
			},
			'a connect method': class extends T {
				connect(target, incomingMessages) {
					seen(incomingMessages ?? target);
					return super.connect(target, incomingMessages);
				}
			},
			'a connect field': class extends T {
				connect = (target, incomingMessages) => {
					seen(incomingMessages ?? target);
					return Resource.prototype.connect.call(this, target, incomingMessages);
				};
			},
			'a static connect': class extends T {
				static connect(target, incomingMessages, context) {
					seen(target);
					return super.connect(target, incomingMessages, context);
				}
			},
		};
		for (const [override, Class] of Object.entries(overriding)) {
			// its own id format is not ours to refuse
			const stream = await connect(request, served(Class), 'application-cursor-17');
			assert.strictEqual(stream.status, 200, override);
			await T.put(override, { value: override });
			await waitFor(() => stream.frameOf(override));
			assert.strictEqual(stream.frameOf(override).id, undefined, override);
			const subscriptionRequest = requests.pop();
			assert.strictEqual(subscriptionRequest.reportProgress, undefined, override);
			assert.strictEqual(subscriptionRequest.startTime, undefined, override);
			stream.close();
		}
		// a subclass that overrides neither keeps the table's own stream
		const inherited = await connect(request, served(class extends T {}), 'application-cursor-17');
		assert.strictEqual(inherited.status, 400);
	});

	it('leaves a table stream that another resource opens with the request alone', async () => {
		const T = tableInOwnDatabase();
		const delegating = {
			'a new target': class extends Resource {
				connect() {
					return T.connect(new RequestTarget(), null, this.getContext());
				}
			},
			'the request target': class extends Resource {
				static loadAsInstance = false;
				connect(target) {
					return T.connect(target, null, this.getContext());
				}
			},
			// its Collection class is the receiver of a collection request only, and this one is keyed
			'its own Collection class': class extends T {
				static loadAsInstance = false;
				static Collection = class extends T {
					static loadAsInstance = false;
				};
				connect(target) {
					return this.constructor.Collection.connect(target, null, this.getContext());
				}
			},
		};
		for (const [passing, Class] of Object.entries(delegating)) {
			const keyed = passing === 'its own Collection class' ? passing : '';
			const stream = await connect(request, served(Class) + keyed, 'application-cursor-17');
			assert.strictEqual(stream.status, 200, passing);
			assert.strictEqual(request.last[EVENT_STREAM_CURSOR], undefined, passing);
			await T.put(passing, { value: passing });
			await waitFor(() => stream.frameOf(passing));
			assert.strictEqual(stream.frameOf(passing).id, undefined, passing);
			stream.close();
		}
	});

	it('still resumes the request when its authorization opened other streams first', async () => {
		const T = tableInOwnDatabase();
		const Other = tableInOwnDatabase();
		class Checking extends T {
			async allowRead(_user, _target, context) {
				for (const Table of [Other, T]) (await Table.connect(new RequestTarget(), null, context)).end();
				return true;
			}
		}
		const url = served(Checking);
		const first = await connect(request, url);
		await T.put('a', { value: 'a' });
		await waitFor(() => first.frameOf('a'));
		const id = first.lastEventId;
		assert.match(id, SCALAR_ID);
		first.close();
		await T.put('b', { value: 'b' });
		const resumed = await connect(request, url, id);
		await waitFor(() => resumed.frameOf('b'));
		assert.deepStrictEqual(resumed.values(), ['a', 'b']);
	});

	it('resumes on a route whose own parameter asks for a replay, which the id replaces', async () => {
		const T = tableInOwnDatabase();
		const path = `Served${++sequence}`;
		resources.set(`${path}/:id/last/:previousCount`, T, { rest: true, sse: true });
		const url = `/${path}/r1/last/2`;
		const stream = await connect(request, url);
		assert.strictEqual(stream.status, 200);
		await T.put('r1', { value: 'a' });
		await waitFor(() => stream.frameOf('a'));
		const id = stream.lastEventId;
		assert.match(id, SCALAR_ID);
		stream.close();
		await T.put('r1', { value: 'b' });
		const resumed = await connect(request, url, id);
		assert.strictEqual(resumed.status, 200);
		await waitFor(() => resumed.frameOf('b'));
	});

	it('leaves a stream alone when the path chooses another format than the event stream', async () => {
		const T = tableInOwnDatabase();
		const url = served(T);
		await T.put('a', { value: 'a' });
		const response = await request(`${url}a.json`, { accept: 'text/event-stream' });
		assert.strictEqual(response.headers.get('Content-Type'), 'application/json');
		assert.strictEqual(request.last[EVENT_STREAM_CURSOR], undefined);
		response.body.destroy?.();
		await connect(request, url);
		assert.ok(request.last[EVENT_STREAM_CURSOR]);
	});

	describe('the per-event serializer', () => {
		const serialize = (message) => JSON.stringify(message);
		it('withholds scalar ids until a checked resume is verified, and never writes to the event', async () => {
			let verify;
			const subscription = { resumeVerified: new Promise((resolve) => (verify = resolve)), databaseGeneration: 'g' };
			const serializeEvent = tableEventSerializer(subscription, { holdsToken: false, logKeyScope: '@g' }, serialize);
			const event = Object.freeze({ id: 'a', localTime: 5.5, value: {} });
			assert.strictEqual(serializeEvent(event), serialize(event));
			verify(true);
			await subscription.resumeVerified;
			assert.strictEqual(serializeEvent(event), serialize({ data: event, id: '5.5@g' }));
		});
		it('withholds a token too long for a request header, and issues no scalar id after a token', () => {
			const cursor = { holdsToken: false, logKeyScope: '' };
			const serializeEvent = tableEventSerializer({}, cursor, serialize);
			const exceptions = {};
			for (let i = 0; i < 200; i++) exceptions[`origin-${i}-${'x'.repeat(20)}`] = i;
			assert.strictEqual(serializeEvent({ type: 'checkpoint', checkpoint: { v: 1, exceptions } }), ':\n\n');
			assert.strictEqual(cursor.holdsToken, false);
			const event = { id: 'a', localTime: 7, value: {} };
			assert.strictEqual(serializeEvent(event), serialize({ data: event, id: '7' }));
			assert.strictEqual(
				serializeEvent({ type: 'checkpoint', checkpoint: { v: 1 } }),
				serialize({ event: 'harper-checkpoint', data: {}, id: encodeToken({ v: 1 }) })
			);
			assert.strictEqual(cursor.holdsToken, true);
			assert.strictEqual(serializeEvent(event), serialize(event));
		});
		it('moves the log key a client holds to a reload marker, even one below it', () => {
			const serializeEvent = tableEventSerializer({}, { holdsToken: false, logKeyScope: '@g' }, serialize);
			const ahead = { id: 'a', localTime: 9, value: {} };
			assert.strictEqual(serializeEvent(ahead), serialize({ data: ahead, id: '9@g' }));
			assert.strictEqual(
				serializeEvent({ type: 'checkpoint', reloadedAt: 7 }),
				serialize({ event: 'harper-checkpoint', data: {}, id: '7@g' })
			);
		});
		it('leaves a token the client holds in place at a reload, since a resume from it reads the marker', () => {
			const serializeEvent = tableEventSerializer({}, { holdsToken: true, logKeyScope: '@g' }, serialize);
			assert.strictEqual(serializeEvent({ type: 'checkpoint', reloadedAt: 7 }), ':\n\n');
		});
		it('issues no id for an event the subscription marked, and stops marking at the first token', () => {
			const subscription = { keysAheadOfClock: new WeakSet() };
			const cursor = { holdsToken: false, logKeyScope: '@g' };
			const serializeEvent = tableEventSerializer(subscription, cursor, serialize);
			const marked = { id: 'a', localTime: 9, value: {} };
			const plain = { id: 'b', localTime: 8, value: {} };
			subscription.keysAheadOfClock.add(marked);
			assert.strictEqual(serializeEvent(marked), serialize(marked));
			assert.strictEqual(serializeEvent(plain), serialize({ data: plain, id: '8@g' }));
			serializeEvent({ type: 'checkpoint', checkpoint: { v: 1 } });
			assert.strictEqual(subscription.keysAheadOfClock, undefined);
		});
		it('issues no log key where the engine has generations and this database has none to name', () => {
			const serializeEvent = tableEventSerializer({}, { holdsToken: false, logKeyScope: undefined }, serialize);
			const event = { id: 'a', localTime: 7, value: {} };
			assert.strictEqual(serializeEvent(event), serialize(event));
		});
	});

	describe('a stream that fails', () => {
		const { serialize } = require('#src/server/serverHelpers/contentTypes');
		function serialized(source, method = 'POST') {
			const context = { method, headers: new Headers({}) };
			context.headers.asObject = { accept: 'text/event-stream' };
			context[EVENT_STREAM_CURSOR] = { holdsToken: false, logKeyScope: '' };
			return serialize(source, context, { headers: new Headers() });
		}
		async function framesOf(body) {
			let text = '';
			for await (const chunk of body) text += chunk;
			return text.trim().split('\n\n').map(parseFrame);
		}
		it('keeps the id when the source throws', async () => {
			const frames = await framesOf(
				serialized(
					(async function* () {
						yield { id: 'a', localTime: 7, value: { value: 'a' } };
						throw new Error('transient');
					})()
				)
			);
			assert.strictEqual(frames[0].id, '7');
			assert.strictEqual(frames[1].event, 'harper-error');
			assert.strictEqual(frames[1].id, undefined);
		});
		it('ends with harper-error, id kept, when the subscription closes with an error that voids no position', async () => {
			const queue = new IterableEventQueue();
			queue.send({ id: 'a', localTime: 7, value: { value: 'a' } });
			const frames = framesOf(serialized(queue));
			await sleep(10);
			// what a subscription closes with need not be an Error
			const unavailable = { message: 'The transaction log could not be read', statusCode: 503 };
			queue.close(unavailable);
			assert.deepStrictEqual(
				(await frames).map((frame) => [frame.event, frame.id, frame.data.status]),
				[
					[undefined, '7', undefined],
					['harper-error', undefined, 503],
				]
			);
		});
		it('still sends the error frame of a first step that failed after the status went out, before the first read', async () => {
			const { waitForStreamStartup } = require('#src/server/serverHelpers/contentTypes');
			const { ResumeHistoryUnavailableError } = require('#src/utility/errors/hdbError');
			const queue = new IterableEventQueue();
			const body = serialized(queue, 'GET');
			await waitForStreamStartup(body);
			queue.close(new ResumeHistoryUnavailableError());
			await sleep(10);
			const frames = await framesOf(body);
			assert.deepStrictEqual(
				frames.map((frame) => [frame.event, frame.id, frame.data.status]),
				[['harper-error', '', 410]]
			);
		});
	});

	describe('on RocksDB', function () {
		if (!isRocksDB) return;

		it('issues the checkpoint token as a harper-checkpoint event with data, then no scalar id', async () => {
			const T = tableInOwnDatabase();
			const stream = await connect(request, served(T));
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const id = await certifiedToken(T, stream);
			assert.strictEqual(decodeToken(id).v, 1);
			// Firefox and WebKit record an id only from a block that has data
			assert.deepStrictEqual(stream.tokens().at(-1), { event: 'harper-checkpoint', data: {}, id });
			assert.match(id, TOKEN_ID);
			assert.strictEqual(stream.lastEventId, id);
			await T.put('b', { value: 'b' });
			await waitFor(() => stream.frameOf('b'));
			assert.strictEqual(stream.frameOf('b').id, undefined, 'a scalar id would replace the token the client holds');
		});

		it('resumes from the token with a transaction that committed below it, which a scalar id skips', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const first = await connect(request, url);
			const commitLate = await heldTransaction(T, 'late');
			await T.put('early', { value: 'early' });
			await waitFor(() => first.frameOf('early'));
			const scalarId = first.lastEventId;
			const token = await certifiedToken(T, first);
			first.close();
			await commitLate();
			await T.put('after', { value: 'after' });

			const resumed = await connect(request, url, token);
			assert.strictEqual(resumed.status, 200);
			await waitFor(() => resumed.frameOf('after'));
			assert.ok(resumed.frameOf('late'), 'the token waited for the open transaction');
			assert.ok(resumed.frameOf('late').data.localTime < resumed.frameOf('early').data.localTime);
			assert.ok(
				resumed.frames.every((frame) => frame.event === 'harper-checkpoint' || frame.id === undefined),
				'a stream resumed from a token issues no scalar id'
			);

			const scalar = await connect(request, url, scalarId);
			await waitFor(() => scalar.frameOf('after'));
			assert.strictEqual(scalar.frameOf('late'), undefined, 'the scalar position is already past its key');
		});

		it('resumes a transaction cut after its first record with every record of it', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const first = await connect(request, url);
			await transaction({}, async (context) => {
				await T.put('x', { value: 'x' }, context);
				await T.put('y', { value: 'y' }, context);
			});
			await waitFor(() => first.frameOf('y'));
			assert.strictEqual(first.frameOf('x').id, first.frameOf('y').id, 'both records carry the transaction key');
			const resumed = await connect(request, url, first.frameOf('x').id);
			await waitFor(() => resumed.frameOf('y'));
			assert.deepStrictEqual(resumed.values(), ['x', 'y']);
		});

		it('refuses a token of another table with 409 and of another origin set with 410', async () => {
			const T = tableInOwnDatabase();
			const stream = await connect(request, served(T));
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const token = await certifiedToken(T, stream);
			const otherTable = await connect(request, served(tableInOwnDatabase()), token);
			assert.strictEqual(otherTable.status, 409);
			const foreign = encodeToken({ ...decodeToken(token), members: membersDigest([['someone-else', 'g']]) });
			const refused = await connect(request, served(T), foreign);
			assert.strictEqual(refused.status, 410);
			assert.strictEqual(refused.frames[0].data.code, 'RESUME_HISTORY_UNAVAILABLE');
		});

		it('refuses a log key of another database generation, or with none, with 409', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const stream = await connect(request, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const [key, scope] = stream.lastEventId.split('@');
			const [generation, table] = scope.split('.');
			// another database generation, no generation, another table or incarnation of it
			for (const id of [`${key}@${'f'.repeat(32)}.${table}`, key, `${key}@${generation}.0123456789abcdef`]) {
				const refused = await connect(request, url, id);
				assert.strictEqual(refused.status, 409, id);
				assert.strictEqual(refused.frames[0].data.code, 'DATABASE_GENERATION_CHANGED');
			}
		});

		it('answers a refusal the replay finds before its first event with the status, not a stream', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const stream = await connect(request, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const id = stream.lastEventId;
			stream.close();
			await T.writeReloadMarker();
			// the write the id came from is superseded, so the marker is the first entry the replay acts on
			await T.put('a', { value: 'again' });
			const refused = await connect(request, url, id);
			assert.strictEqual(refused.status, 410);
			assert.strictEqual(refused.frames[0].data.code, 'RESUME_HISTORY_UNAVAILABLE');
		});

		it('re-sends the current records when a copy lands under the stream, which stays open with no position after it', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const stream = await connect(request, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const beforeCopy = stream.lastEventId;
			assert.match(beforeCopy, SCALAR_ID);
			const copiedFrom = stream.frames.length;
			const markerKey = await copyInto(T, ['c1', 'c2', 'c3']);
			await T.put('after', { value: 'after' });
			// the write the id came from is superseded, so the marker is the first entry a replay from it acts on
			await T.put('a', { value: 'again' });
			await waitFor(() => ['c1', 'c2', 'c3', 'after', 'again'].every((value) => stream.frameOf(value)));
			const sinceCopy = stream.frames.slice(copiedFrom);
			assert.strictEqual(
				sinceCopy.find((frame) => frame.event === 'harper-error'),
				undefined
			);
			const atMarker = markerKey + beforeCopy.slice(beforeCopy.indexOf('@'));
			assert.deepStrictEqual(
				sinceCopy.filter((frame) => frame.id !== undefined).map((frame) => [frame.event, frame.id]),
				[['harper-checkpoint', atMarker]],
				'the client is moved to the marker, and given no position after it'
			);
			for (const id of [beforeCopy, atMarker]) {
				const refused = await connect(request, url, id);
				assert.strictEqual(refused.status, 410, 'a resume from it would skip rows with no history');
			}

			// the copy may also have removed records, which the re-send cannot report, so no token follows it either
			await sleep(2);
			assert.ok(certify(T) > markerKey);
			await sleep(1500); // longer than the checkpoint interval: a non-event
			assert.deepStrictEqual(
				stream.frames.slice(copiedFrom).filter((frame) => TOKEN_ID.test(frame.id ?? '')),
				[]
			);
		});

		it('ends a resumed stream whose replay reaches a copy with harper-error and an empty id', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const stream = await connect(request, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const id = stream.lastEventId;
			stream.close();
			// more events than the queue's high-water mark, so the stream starts before the replay reaches the marker
			for (let i = 0; i < 150; i++) await T.put(`b${i}`, { value: `b${i}` });
			await copyInto(T, ['copied']);
			const resumed = await connect(request, url, id);
			assert.strictEqual(resumed.status, 200);
			await resumed.ended();
			assert.ok(resumed.frameOf('b0'));
			const last = resumed.frames.at(-1);
			assert.strictEqual(last.event, 'harper-error');
			assert.strictEqual(last.data.status, 410);
			assert.strictEqual(last.id, '', 'an EventSource reconnects without Last-Event-ID');
			assert.strictEqual(resumed.lastEventId, '');
		});

		it('issues no token at or below a reload marker to a stream opened after it, so every id it holds resumes', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			// another table's stream keeps the database's certified floors published, as captured before the marker
			const Warm = table({
				table: `Warm${++sequence}`,
				database: T.databaseName,
				audit: true,
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
			});
			const warm = await connect(request, served(Warm));
			await Warm.put('w', { value: 'w' });
			await waitFor(() => warm.frameOf('w'));
			await certifiedToken(Warm, warm);

			await T.put('copied', { value: 'copied' });
			await T.writeReloadMarker();
			let markerKey;
			for (const entry of T.auditStore.getRange({ start: 1 })) {
				if (entry.type === 'reload' && entry.tableId === T.tableId) markerKey = entry.txnLogKey;
			}
			assert.ok(markerKey > 0);

			const stream = await connect(request, url);
			assert.strictEqual(stream.status, 200);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			// the first checkpoint is tried when the stream goes live, ahead of this write
			assert.deepStrictEqual(stream.tokens(), [], 'the certified floor has not passed the marker');
			assert.match(stream.frameOf('a').id, SCALAR_ID);
			const scalarId = stream.lastEventId;
			const fromScalar = await connect(request, url, scalarId);
			assert.strictEqual(fromScalar.status, 200);
			await waitFor(() => fromScalar.frameOf('a'));
			fromScalar.close();

			const token = await certifiedToken(T, stream);
			assert.ok(decodeToken(token).time > markerKey);
			assert.ok(stream.tokens().every((frame) => decodeToken(frame.id).time > markerKey));
			stream.close();
			await T.put('b', { value: 'b' });
			const fromToken = await connect(request, url, token);
			assert.strictEqual(fromToken.status, 200);
			await waitFor(() => fromToken.frameOf('b'));
			assert.strictEqual(
				fromToken.frames.find((frame) => frame.event === 'harper-error'),
				undefined
			);
		});

		it('gives no id to a write that took its key before a reload marker and committed after it', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const commitLate = await heldTransaction(T, 'late');
			await T.writeReloadMarker();
			const stream = await connect(request, url);
			await commitLate();
			await waitFor(() => stream.frameOf('late'));
			assert.strictEqual(stream.frameOf('late').id, undefined, 'a replay from its key would read the marker');
			await T.put('after', { value: 'after' });
			await waitFor(() => stream.frameOf('after'));
			assert.ok(stream.frameOf('late').data.localTime < stream.frameOf('after').data.localTime);
			assert.match(stream.frameOf('after').id, SCALAR_ID);
			stream.close();
			await T.put('away', { value: 'away' });
			const resumed = await connect(request, url, stream.lastEventId);
			assert.strictEqual(resumed.status, 200);
			await waitFor(() => resumed.frameOf('away'));
		});
	});

	describe('on LMDB', function () {
		if (isRocksDB) return;

		it('issues bare scalar ids and no token, and refuses a token with 409', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const stream = await connect(request, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			await T.put('b', { value: 'b' });
			await waitFor(() => stream.frameOf('b'));
			assert.match(stream.frameOf('a').id, /^\d+(\.\d+)?$/);
			assert.match(stream.frameOf('b').id, /^\d+(\.\d+)?$/);
			assert.deepStrictEqual(stream.tokens(), []);
			const token = encodeToken({
				v: 1,
				scope: 'x',
				time: 1,
				overlap: 0,
				exceptions: {},
				members: 'a'.repeat(64),
			});
			assert.strictEqual((await connect(request, url, token)).status, 409);
			// a RocksDB log key names a database generation, which this engine has none of
			assert.strictEqual((await connect(request, url, `1@${'a'.repeat(32)}.${'b'.repeat(16)}`)).status, 409);
		});

		it('re-sends the current records when a copy lands under the stream, and issues no log position after it', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const stream = await connect(request, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const beforeCopy = stream.lastEventId;
			const copiedFrom = stream.frames.length;
			const markerKey = await copyInto(T, ['c1']);
			await T.put('after', { value: 'after' });
			await T.put('a', { value: 'again' });
			await waitFor(() => ['c1', 'after', 'again'].every((value) => stream.frameOf(value)));
			assert.deepStrictEqual(
				stream.frames
					.slice(copiedFrom)
					.filter((frame) => frame.id !== undefined)
					.map((frame) => frame.id),
				[String(markerKey)]
			);
			assert.strictEqual(
				stream.frames.find((frame) => frame.event === 'harper-error'),
				undefined
			);
			for (const id of [beforeCopy, String(markerKey)])
				assert.strictEqual((await connect(request, url, id)).status, 410);
		});

		it('refuses a log position whose history was pruned with 410, and resumes a retained one', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const stream = await connect(request, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const pruned = stream.frameOf('a').id;
			await T.put('b', { value: 'b' });
			await waitFor(() => stream.frameOf('b'));
			const retained = stream.frameOf('b').id;
			stream.close();
			// a prune records how far it reaches before it removes anything: here through a, short of b
			raiseAuditFloor(T.auditStore, (Number(pruned) + Number(retained)) / 2);
			await T.put('c', { value: 'c' });
			const refused = await connect(request, url, pruned);
			assert.strictEqual(refused.status, 410);
			assert.strictEqual(refused.frames[0].data.code, 'RESUME_HISTORY_UNAVAILABLE');
			const resumed = await connect(request, url, retained);
			assert.strictEqual(resumed.status, 200);
			await waitFor(() => resumed.frameOf('c'));
			assert.deepStrictEqual(resumed.values(), ['b', 'c']);
			// a prune that stops at b's own key has removed nothing from b on
			raiseAuditFloor(T.auditStore, Number(retained));
			const atFloor = await connect(request, url, retained);
			assert.strictEqual(atFloor.status, 200);
			await waitFor(() => atFloor.frameOf('c'));
			assert.deepStrictEqual(atFloor.values(), ['b', 'c']);
		});
	});

	describe('a log key another node minted ahead of this clock (harper#4648)', function () {
		// LMDB keys a replicated write by this node's clock too, so a marker appended after it is always above it
		if (!isRocksDB) return;

		function applyFromPeer(T, peer, id, lead) {
			const logKey = Date.now() + lead;
			const context = { source: {}, sourceApply: true, timestamp: logKey };
			return transaction(context, async () => {
				const resource = await T.getResource(id, context);
				return resource._writeUpdate(id, { value: id }, true, {
					isNotification: true,
					nodeId: getIdOfRemoteNode(peer, T.auditStore),
					version: logKey,
				});
			});
		}

		it('gives a write keyed ahead of this clock no id, so a resume reads a copy that lands after it', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const stream = await connect(request, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const local = stream.lastEventId;
			await applyFromPeer(T, 'skew-ahead', 'peer', 60_000);
			await waitFor(() => stream.frameOf('peer'));
			assert.strictEqual(stream.frameOf('peer').id, undefined, 'a marker appended now would be keyed below it');
			assert.strictEqual(stream.lastEventId, local);
			stream.close();
			await copyInto(T, ['c1']);
			await T.put('after', { value: 'after' });
			const refused = await connect(request, url, stream.lastEventId);
			assert.strictEqual(refused.status, 410, 'the replay from the id the client holds reads the marker');
			assert.strictEqual(refused.frames[0].data.code, 'RESUME_HISTORY_UNAVAILABLE');
		});

		it('gives a replayed write keyed ahead of this clock no id either', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const stream = await connect(request, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			stream.close();
			await applyFromPeer(T, 'skew-ahead-replay', 'peer', 60_000);
			const resumed = await connect(request, url, stream.lastEventId);
			assert.strictEqual(resumed.status, 200);
			await waitFor(() => resumed.frameOf('peer'));
			assert.strictEqual(resumed.frameOf('peer').id, undefined);
			assert.strictEqual(resumed.lastEventId, stream.lastEventId);
		});

		it('gives no id to a write queued while a reload marker that reserved its key is still on its way', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const stream = await connect(request, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const local = stream.lastEventId;
			raiseUnresumableThrough(T.auditStore.rootStore, T.primaryStore.rootStore.getMonotonicTimestamp());
			await T.put('b', { value: 'b' });
			await waitFor(() => stream.frameOf('b'));
			assert.strictEqual(stream.frameOf('b').id, undefined, 'the marker is keyed below it');
			assert.strictEqual(stream.lastEventId, local);
		});

		it('gives no id on a stream opened while a reload marker is in flight, even after another one commits', async () => {
			const T = tableInOwnDatabase();
			const Other = table({
				table: `Other${++sequence}`,
				database: T.databaseName,
				audit: true,
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
			});
			const url = served(T);
			const rootStore = T.auditStore.rootStore;
			// T's marker has reserved its key and not committed; another table's marker, keyed above it, commits first
			reloadPending(rootStore);
			raiseUnresumableThrough(rootStore, T.primaryStore.rootStore.getMonotonicTimestamp());
			let settled = false;
			try {
				await Other.writeReloadMarker();
				const stream = await connect(request, url);
				await T.put('b', { value: 'b' });
				await waitFor(() => stream.frameOf('b'));
				assert.strictEqual(stream.frameOf('b').id, undefined, "T's marker can still be appended below it");
				reloadSettled(rootStore);
				settled = true;
				await T.put('c', { value: 'c' });
				await waitFor(() => stream.frameOf('c'));
				assert.strictEqual(stream.frameOf('c').id, undefined, 'the stream cannot tell when the marker reached it');
			} finally {
				if (!settled) reloadSettled(rootStore);
			}
			const later = await connect(request, url);
			await T.put('d', { value: 'd' });
			await waitFor(() => later.frameOf('d'));
			assert.match(later.frameOf('d').id ?? '', SCALAR_ID, 'a stream opened once nothing is in flight issues ids');
		});

		it('counts a reload marker in flight from before its key is reserved until its transaction settles', async () => {
			const T = tableInOwnDatabase();
			const rootStore = T.auditStore.rootStore;
			const before = unresumableThrough(rootStore);
			assert.strictEqual(reloadInFlight(rootStore), false);
			const written = T.writeReloadMarker();
			assert.strictEqual(reloadInFlight(rootStore), true, 'a stream opening now marks every event');
			assert.ok(unresumableThrough(rootStore) > before, 'and one already open sees the word rise');
			await written;
			assert.strictEqual(reloadInFlight(rootStore), false, 'the count is settled once the marker commits');
		});

		it("holds a reload marker joined to a caller's transaction in flight from the call, before that commits", async () => {
			const T = tableInOwnDatabase();
			const rootStore = T.auditStore.rootStore;
			await T.put('a', { value: 'a' });
			const before = unresumableThrough(rootStore);
			const context = { transaction: new DatabaseTransaction() };
			// another thread's stream can open, or an open one queue an event, between any two steps, so the marker is in
			// flight and the word raised before save() reserves its key
			const saves = [];
			const save = DatabaseTransaction.prototype.save;
			DatabaseTransaction.prototype.save = function (...args) {
				saves.push({ inFlight: reloadInFlight(rootStore), raised: unresumableThrough(rootStore) > before });
				return save.apply(this, args);
			};
			try {
				T.writeReloadMarker(context);
			} finally {
				DatabaseTransaction.prototype.save = save;
			}
			assert.deepStrictEqual(
				saves,
				[{ inFlight: true, raised: true }],
				'the key is reserved in the call, while the marker is in flight and the word is raised'
			);
			const returnedAt = rootStore.getMonotonicTimestamp();
			// the caller's transaction has reserved the marker's key and not committed
			assert.strictEqual(reloadInFlight(rootStore), true, 'a stream opening now marks every event');
			assert.ok(unresumableThrough(rootStore) > before, 'and one already open sees the word rise');
			const raised = unresumableThrough(rootStore);
			await context.transaction.commit({ doneWriting: true });
			assert.strictEqual(unresumableThrough(rootStore), raised, 'the key reserved in the call is below the sample');
			assert.strictEqual(reloadInFlight(rootStore), true, 'until a floor passes the marker');
			publishOriginFloor(rootStore, Math.max(returnedAt, unresumableThrough(rootStore)) + 1);
			assert.strictEqual(reloadInFlight(rootStore), false, 'the count was settled in the call, so the floor clears it');
		});

		it("leaves nothing counted when a caller's transaction holding a reload marker aborts", async () => {
			const T = tableInOwnDatabase();
			const rootStore = T.auditStore.rootStore;
			await T.put('a', { value: 'a' });
			const context = { transaction: new DatabaseTransaction() };
			T.writeReloadMarker(context);
			context.transaction.abort();
			publishOriginFloor(rootStore, rootStore.getMonotonicTimestamp() + 1);
			assert.strictEqual(reloadInFlight(rootStore), false);
		});

		it('samples the clock about once per millisecond for a write ahead of it, not once per stream', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const streams = [];
			for (let i = 0; i < 20; i++) streams.push(await connect(request, url));
			const rootStore = T.primaryStore.rootStore;
			const mint = rootStore.getMonotonicTimestamp;
			let minted = 0;
			Object.defineProperty(rootStore, 'getMonotonicTimestamp', {
				configurable: true,
				value() {
					minted++;
					return mint.call(this);
				},
			});
			try {
				await applyFromPeer(T, 'skew-ahead-fan-out', 'peer', 60_000);
				await waitFor(() => streams.every((stream) => stream.frameOf('peer')));
			} finally {
				delete rootStore.getMonotonicTimestamp;
			}
			assert.ok(streams.every((stream) => stream.frameOf('peer').id === undefined));
			// all deliveries happen in one notify pass, so a sample per stream would mint once per stream
			assert.ok(minted < streams.length / 2, `minted ${minted} times for ${streams.length} streams`);
		});

		it('gives every write of a local burst its log key as the id', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const stream = await connect(request, url);
			const ids = Array.from({ length: 50 }, (_, i) => `burst${i}`);
			await Promise.all(ids.map((id) => T.put(id, { value: id })));
			await waitFor(() => ids.every((id) => stream.frameOf(id)));
			const withheld = ids.filter((id) => !SCALAR_ID.test(stream.frameOf(id).id ?? ''));
			assert.deepStrictEqual(withheld, [], 'a key minted in the current millisecond is not ahead of the clock');
		});

		it('marks a write whose clock sample a reload marker raced past the stream', async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const stream = await connect(request, url);
			const rootStore = T.primaryStore.rootStore;
			const mint = rootStore.getMonotonicTimestamp;
			const lead = 60_000;
			let raised = false;
			Object.defineProperty(rootStore, 'getMonotonicTimestamp', {
				configurable: true,
				value() {
					if (raised || !new Error().stack.includes('aheadOfClock')) return mint.call(this);
					// a marker raises the word between the stream's two reads, and the clock then passes the write's key
					raised = true;
					raiseUnresumableThrough(rootStore, mint.call(this));
					return Date.now() + 2 * lead;
				},
			});
			try {
				await applyFromPeer(T, 'skew-ahead-raced', 'peer', lead);
				await waitFor(() => stream.frameOf('peer'));
			} finally {
				delete rootStore.getMonotonicTimestamp;
			}
			assert.ok(raised);
			assert.strictEqual(stream.frameOf('peer').id, undefined);
		});

		it('samples the clock once for a key less than a millisecond ahead of it, however many streams ask', () => {
			let minted = 0;
			let clock;
			// a clock a quarter of a millisecond short of the key, which a sample moves by an ulp
			const rootStore = { getMonotonicTimestamp: () => (minted++, (clock = Math.max(clock + 1e-9, base))) };
			const base = Date.now() + 0.25;
			clock = base;
			const key = base + 0.25;
			let ahead = 0;
			for (let stream = 0; stream < 20; stream++) if (aheadOfClockForTests(rootStore, key)) ahead++;
			assert.strictEqual(ahead, 20);
			// a new wall-clock millisecond takes a new sample
			assert.ok(minted <= 2, `minted ${minted} times for 20 streams`);
		});

		it('samples the clock once in a millisecond for different keys a millisecond or more ahead of it', () => {
			const now = Date.now();
			let minted = 0;
			const rootStore = { getMonotonicTimestamp: () => (minted++, now + 0.5) };
			const wallClock = Date.now;
			Date.now = () => now;
			let ahead = 0;
			try {
				for (let i = 0; i < 20; i++) if (aheadOfClockForTests(rootStore, now + 1000 + i)) ahead++;
				assert.strictEqual(aheadOfClockForTests(rootStore, now + 0.25), false, 'a key the sample reached');
				// past the sample but within the wall clock's millisecond: a fresh sample could reach it
				assert.strictEqual(aheadOfClockForTests(rootStore, now + 0.75), true);
			} finally {
				Date.now = wallClock;
			}
			assert.strictEqual(ahead, 20);
			assert.strictEqual(minted, 2);
		});

		it("gives a write from a node whose clock runs behind this one's its log key as the id", async () => {
			const T = tableInOwnDatabase();
			const url = served(T);
			const stream = await connect(request, url);
			await applyFromPeer(T, 'skew-behind', 'peer', -2000);
			await waitFor(() => stream.frameOf('peer'));
			assert.match(stream.frameOf('peer').id ?? '', SCALAR_ID);
		});
	});

	describe('in position mode (harper#4676)', function () {
		const PORTABLE_ID = isRocksDB ? /^\d+(\.\d+)?@[0-9a-f]{16}$/ : /^\d+(\.\d+)?$/;
		let positions;
		function servedBoth(Class) {
			const path = `Served${++sequence}`;
			resources.set(path, Class, { rest: true, sse: true });
			return `/${path}/`;
		}
		before(() => {
			positions = rest(resources, { eventStreamResume: 'position' });
		});

		it('refuses a value that is not a mode when the REST component starts', () => {
			assert.throws(() => rest(resources, { eventStreamResume: 'positions' }), /eventStreamResume must be one of/);
		});

		it('takes the mode for a route from whichever application sets it, in either order', async () => {
			const T = tableInOwnDatabase();
			const path = servedBoth(T);
			for (const order of [
				[{}, { eventStreamResume: 'position' }],
				[{ eventStreamResume: 'position' }, {}],
			]) {
				const urlPath = `/shared-route-${++sequence}`;
				// the route's handler is the first application's
				const shared = rest(resources, order[0], { urlPath, appName: 'first' });
				rest(resources, order[1], { urlPath, appName: 'second' });
				const stream = await connect(shared, path);
				await T.put(`r${sequence}`, { value: `r${sequence}` });
				await waitFor(() => stream.frameOf(`r${sequence}`));
				assert.match(stream.frameOf(`r${sequence}`).id, PORTABLE_ID, JSON.stringify(order));
				stream.close();
			}
			const urlPath = `/shared-route-${++sequence}`;
			rest(resources, { eventStreamResume: 'position' }, { urlPath, appName: 'first' });
			assert.throws(
				() => rest(resources, { eventStreamResume: 'checkpoint' }, { urlPath, appName: 'second' }),
				/checkpoint in second but position in first/
			);
		});

		it('gives every logged event a position from the first one, and never sends a checkpoint', async () => {
			const T = tableInOwnDatabase();
			const url = servedBoth(T);
			await T.put('seed', { value: 'seed' });
			const stream = await connect(positions, url);
			const control = await connect(request, url);
			await waitFor(() => stream.frameOf('seed') && control.frameOf('seed'));
			for (const value of ['a', 'b', 'c']) await T.put(value, { value });
			await waitFor(() => stream.frameOf('c'));
			if (isRocksDB) {
				// the checkpoint stream on the same table gets a token in the same window
				await certifiedToken(T, control);
				await sleep(1100);
			}
			await T.put('d', { value: 'd' });
			await waitFor(() => stream.frameOf('d'));
			assert.deepStrictEqual(stream.tokens(), []);
			assert.strictEqual(stream.frameOf('seed').id, undefined);
			for (const value of ['a', 'b', 'c', 'd']) assert.match(stream.frameOf(value).id, PORTABLE_ID, value);
		});

		it('keeps generation-bound ids for a table not replicated whole to every node', async () => {
			const localTable = (options) => {
				const name = `EventStreamLocal${++sequence}`;
				return table({
					table: name,
					database: `event_stream_${name}`,
					audit: true,
					attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
					...options,
				});
			};
			const configured = env.get(CONFIG_PARAMS.REPLICATION_DATABASES);
			try {
				for (const [T, databases, residesOnSubset] of [
					[localTable({ replicate: false }), undefined],
					[localTable(), ['another_database']],
					[localTable(), undefined, true],
				]) {
					env.setProperty(CONFIG_PARAMS.REPLICATION_DATABASES, databases);
					// placement is read when the stream opens; the write below is then placed on this node
					if (residesOnSubset) T.setResidencyById(() => 0);
					const stream = await connect(positions, servedBoth(T));
					if (residesOnSubset) T.setResidencyById();
					await T.put('a', { value: 'a' });
					await waitFor(() => stream.frameOf('a'));
					const id = stream.frameOf('a').id;
					if (isRocksDB) assert.match(id, /^\d+(\.\d+)?@[0-9a-f]{32}\.[0-9a-f]{16}$/, T.databaseName);
					else assert.match(id, PORTABLE_ID);
					stream.close();
				}
			} finally {
				env.setProperty(CONFIG_PARAMS.REPLICATION_DATABASES, configured);
			}
		});

		it('resumes a position on a node with another database generation, and refuses it on a checkpoint stream', async () => {
			const T = tableInOwnDatabase();
			const url = servedBoth(T);
			const first = await connect(positions, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => first.frameOf('a'));
			const id = first.lastEventId;
			first.close();
			await T.put('b', { value: 'b' });
			await T.put('c', { value: 'c' });
			const own = T.auditStore.databaseGeneration;
			// another node: the same table and log keys, its own genesis generation
			if (isRocksDB) T.auditStore.databaseGeneration = { id: 'f'.repeat(32), epoch: 0 };
			try {
				const resumed = await connect(positions, url, id);
				assert.strictEqual(resumed.status, 200);
				await waitFor(() => resumed.frameOf('c'));
				assert.deepStrictEqual(resumed.values(), ['a', 'b', 'c']);
				assert.ok(resumed.frames.every((frame) => !frame.data?.fromScan));
				const single = await connect(positions, `${url}b`, id);
				assert.strictEqual(single.status, 200);
				await waitFor(() => single.frameOf('b'));
			} finally {
				T.auditStore.databaseGeneration = own;
			}
			if (isRocksDB) assert.strictEqual((await connect(request, url, id)).status, 409);
		});

		if (!isRocksDB) return;

		it("refuses an id of another table, a checkpoint token or a checkpoint stream's position with 409", async () => {
			const T = tableInOwnDatabase();
			const url = servedBoth(T);
			const other = tableInOwnDatabase();
			const otherStream = await connect(positions, servedBoth(other));
			await other.put('x', { value: 'x' });
			await waitFor(() => otherStream.frameOf('x'));
			const control = await connect(request, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => control.frameOf('a'));
			const generationScoped = control.frameOf('a').id;
			const token = await certifiedToken(T, control);
			for (const id of [otherStream.lastEventId, token, generationScoped, generationScoped.split('@')[0]]) {
				const refused = await connect(positions, url, id);
				assert.strictEqual(refused.status, 409, id);
			}
			assert.strictEqual((await connect(positions, url, encodeToken(null))).status, 400, 'not a token at all');
		});

		it('refuses a position below the resume floor with 410, and resumes one at it', async () => {
			const T = tableInOwnDatabase();
			const url = servedBoth(T);
			const stream = await connect(positions, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const pruned = stream.frameOf('a').id;
			await T.put('b', { value: 'b' });
			await waitFor(() => stream.frameOf('b'));
			const retained = stream.frameOf('b').id;
			stream.close();
			raiseAuditFloor(T.auditStore, (parseFloat(pruned) + parseFloat(retained)) / 2);
			await T.put('c', { value: 'c' });
			const refused = await connect(positions, url, pruned);
			assert.strictEqual(refused.status, 410);
			assert.strictEqual(refused.frames[0].data.code, 'RESUME_HISTORY_UNAVAILABLE');
			const resumed = await connect(positions, url, retained);
			assert.strictEqual(resumed.status, 200);
			await waitFor(() => resumed.frameOf('c'));
			assert.deepStrictEqual(resumed.values(), ['b', 'c']);
			// a prune that stops at b's own key has removed nothing from b on
			raiseAuditFloor(T.auditStore, parseFloat(retained));
			const atFloor = await connect(positions, url, retained);
			assert.strictEqual(atFloor.status, 200);
			await waitFor(() => atFloor.frameOf('c'));
		});

		it('refuses with 410 a position from before this generation began or the table was created here', async () => {
			const T = tableInOwnDatabase();
			const url = servedBoth(T);
			const stream = await connect(positions, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const id = stream.lastEventId;
			const key = parseFloat(id);
			stream.close();
			const own = T.auditStore.databaseGeneration;
			// a copy or a restore, stamped after the position
			T.auditStore.databaseGeneration = { id: 'e'.repeat(32), epoch: key + 1 };
			try {
				for (const path of [url, `${url}a`]) {
					const refused = await connect(positions, path, id);
					assert.strictEqual(refused.status, 410, path);
				}
			} finally {
				T.auditStore.databaseGeneration = own;
			}
			// the table was dropped and created again here after the position: its stamp on disk is later
			const catalogKey = `${T.tableName}/`;
			const row = T.dbisDB.getSync(catalogKey);
			assert.ok(Number.isFinite(row?.createdTime), 'precondition: the table carries a creation stamp');
			await T.dbisDB.put(catalogKey, { ...row, createdTime: key + 1 });
			// a class loaded before the stamp carries none, so only the catalog's stamp can refuse the position
			const classStamp = T.createdTime;
			T.createdTime = undefined;
			try {
				for (const path of [url, `${url}a`]) assert.strictEqual((await connect(positions, path, id)).status, 410, path);
			} finally {
				T.createdTime = classStamp;
				await T.dbisDB.put(catalogKey, row);
			}
			assert.strictEqual((await connect(positions, url, id)).status, 200);
		});

		it('refuses with 410 a position below a copy bound, and issues none at or below it', async () => {
			const T = tableInOwnDatabase();
			const url = servedBoth(T);
			const stream = await connect(positions, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const id = stream.lastEventId;
			stream.close();
			// a base copy from a peer reserves its bound before it writes rows that have no history here
			await writeCopyBounds(T.primaryStore.rootStore, 91, { raise: new Map([[0, parseFloat(id) + 1]]) });
			for (const path of [url, `${url}a`]) assert.strictEqual((await connect(positions, path, id)).status, 410, path);
			await writeCopyBounds(T.primaryStore.rootStore, 91, { raise: new Map([[0, Date.now() + 3_600_000]]) });
			const fresh = await connect(positions, url);
			await waitFor(() => fresh.frameOf('a'));
			await T.put('b', { value: 'b' });
			await waitFor(() => fresh.frameOf('b'));
			assert.strictEqual(fresh.frameOf('b').id, undefined, 'a resume from it would be refused');
		});

		it('refuses with 410 a position below a copy fence, which settling the copy never lowers', async () => {
			const T = tableInOwnDatabase();
			const url = servedBoth(T);
			const stream = await connect(positions, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const id = stream.lastEventId;
			const key = parseFloat(id);
			const root = T.primaryStore.rootStore;
			// a copy started above the position reserves its start, then settles to the highest version it copied
			await writeCopyBounds(root, 92, { raise: new Map([[0, key + 1]]), at: ['reserved', 'pass'], fence: key + 1 });
			await writeCopyBounds(root, 92, { raise: new Map([[0, key - 1000]]), release: [['reserved', 'pass']] });
			assert.strictEqual(T.dbisDB.getSync([Symbol.for('copyBound'), 92, 'reserved', 'pass']), undefined);
			for (const path of [url, `${url}a`]) assert.strictEqual((await connect(positions, path, id)).status, 410, path);
			// a lower fence from a later write never lowers it
			await writeCopyBounds(root, 92, { fence: key - 1000 });
			assert.strictEqual((await connect(positions, url, id)).status, 410);
			await T.put('b', { value: 'b' });
			await waitFor(() => stream.frameOf('b'));
			await T.put('c', { value: 'c' });
			await waitFor(() => stream.frameOf('c'));
			const above = stream.frameOf('b').id;
			stream.close();
			assert.ok(parseFloat(above) > key + 1, 'precondition: b was written above the fence');
			const resumed = await connect(positions, url, above);
			assert.strictEqual(resumed.status, 200);
			await waitFor(() => resumed.frameOf('c'));
			assert.deepStrictEqual(resumed.values(), ['b', 'c']);
		});

		it('refuses every position where a copy kept no fence, until one is recorded', async () => {
			const T = tableInOwnDatabase();
			const url = servedBoth(T);
			const stream = await connect(positions, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const id = stream.lastEventId;
			const root = T.primaryStore.rootStore;
			// a copy applied by a build that kept no fence: its bound is below the position, its start unknown
			await writeCopyBounds(root, 93, { raise: new Map([[0, parseFloat(id) - 1000]]) });
			assert.strictEqual((await connect(positions, url, id)).status, 410);
			assert.strictEqual(await fenceUnfencedCopies(root, Date.now()), 1);
			assert.strictEqual(await fenceUnfencedCopies(root, Date.now()), 0, 'a fenced copy is not fenced again');
			assert.strictEqual((await connect(positions, url, id)).status, 410, 'issued before the fence');
			await T.put('b', { value: 'b' });
			await waitFor(() => stream.frameOf('b'));
			await T.put('c', { value: 'c' });
			await waitFor(() => stream.frameOf('c'));
			const after = stream.frameOf('b').id;
			stream.close();
			const resumed = await connect(positions, url, after);
			assert.strictEqual(resumed.status, 200);
			await waitFor(() => resumed.frameOf('c'));
		});

		it('refuses with 409 an id of another incarnation of the table, and one this node cannot place', async () => {
			const T = tableInOwnDatabase();
			const url = servedBoth(T);
			const stream = await connect(positions, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const beforeDrop = stream.lastEventId;
			stream.close();
			const createdTime = T.dbisDB.getSync(`${T.tableName}/`)?.createdTime;
			assert.ok(Number.isFinite(createdTime), 'precondition: the table carries a creation stamp');
			// this node applies a peer's drop that this generation postdates: every other node that applied it, and
			// recreated the table after it, issues ids of this incarnation, which a node lagging the drop does not
			recordTableDrop(T.databaseName, T.tableName, createdTime - 1);
			await waitFor(() => T.dbisDB.getSync(`/dropped/${T.tableName}`)?.droppedTime === createdTime - 1);
			assert.strictEqual((await connect(positions, url, beforeDrop)).status, 409);
			const current = await connect(positions, url);
			await T.put('b', { value: 'b' });
			await waitFor(() => current.frameOf('b'));
			await T.put('c', { value: 'c' });
			await waitFor(() => current.frameOf('c'));
			const afterDrop = current.frameOf('b').id;
			assert.notStrictEqual(afterDrop.split('@')[1], beforeDrop.split('@')[1]);
			const resumed = await connect(positions, url, afterDrop);
			assert.strictEqual(resumed.status, 200);
			await waitFor(() => resumed.frameOf('c'));
			assert.deepStrictEqual(resumed.values(), ['b', 'c']);
			const classStamp = T.createdTime;
			T.createdTime = createdTime + 5;
			try {
				assert.strictEqual((await connect(positions, url, afterDrop)).status, 409, 'a class the catalog replaced');
			} finally {
				T.createdTime = classStamp;
			}
			// a drop newer than this generation that has not retired it yet: no other node's id names this table
			recordTableDrop(T.databaseName, T.tableName, createdTime + 1);
			await waitFor(() => T.dbisDB.getSync(`/dropped/${T.tableName}`)?.droppedTime === createdTime + 1);
			assert.strictEqual((await connect(positions, url, afterDrop)).status, 409);
			assert.strictEqual((await connect(positions, url, beforeDrop)).status, 409);
		});

		it('ends a live stream at a reload marker with harper-error and an empty id', async () => {
			const T = tableInOwnDatabase();
			const stream = await connect(positions, servedBoth(T));
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			assert.match(stream.lastEventId, PORTABLE_ID);
			await T.writeReloadMarker();
			await stream.ended();
			const last = stream.frames.at(-1);
			assert.strictEqual(last.event, 'harper-error');
			assert.strictEqual(last.data.status, 410);
			assert.strictEqual(stream.lastEventId, '');
		});

		it('refuses a resume whose replay meets a reload marker with 410', async () => {
			const T = tableInOwnDatabase();
			const url = servedBoth(T);
			const stream = await connect(positions, url);
			await T.put('a', { value: 'a' });
			await waitFor(() => stream.frameOf('a'));
			const id = stream.lastEventId;
			stream.close();
			await T.writeReloadMarker();
			await T.put('a', { value: 'again' });
			assert.strictEqual((await connect(positions, url, id)).status, 410);
		});
	});
});
