const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils.js');
const { waitFor } = require('../waitFor.js');
const { table } = require('#src/resources/databases');
const { transaction } = require('#src/resources/transaction');
const { subscriptionQueueLimit, UNLIMITED_QUEUE } = require('#src/resources/Table');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { SubscriptionOverflowError } = require('#src/utility/errors/hdbError');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS, CONFIG_PARAM_MAP } = require('#src/utility/hdbTerms');
const { configValidator } = require('#src/validation/configValidator');
require('#src/server/serverHelpers/serverUtilities');

const LIMIT = 1000;
let sequence = 0;

function newTable() {
	const name = `QueueLimit${++sequence}`;
	return table({
		database: `queue_limit_${sequence}`,
		table: name,
		audit: true,
		attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }, { name: 'owner' }],
	});
}

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';

/**
 * Issues every write at once, so the engine commits them together. LMDB's broadcast can miss a few of many
 * concurrently committed writes, so a test that counts every event a reader receives writes one at a time there.
 */
async function writeAll(count, write, { everyEventCounted = false } = {}) {
	if (isLMDB && everyEventCounted) for (let i = 0; i < count; i++) await write(i);
	else await Promise.all(Array.from({ length: count }, (_, i) => write(i)));
}

const sorted = (values) => values.slice().sort((a, b) => a - b);
const upTo = (count) => Array.from({ length: count }, (_, i) => i);

function drain(subscription) {
	const events = [];
	(async () => {
		for await (const event of subscription) events.push(event);
	})();
	return events;
}

function withLimit(limit) {
	let previous;
	beforeEach(() => {
		previous = env.get(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS);
		env.setProperty(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS, limit);
	});
	afterEach(() => env.setProperty(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS, previous));
}

describe('Table subscription queued event limit', function () {
	this.timeout(60_000);
	const open = [];
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
	});
	afterEach(() => {
		for (const subscription of open.splice(0)) subscription.end();
	});
	async function subscribe(T, request) {
		const subscription = await T.subscribe(request);
		open.push(subscription);
		return subscription;
	}

	describe(`with subscriptions.maxQueuedEvents ${LIMIT}`, () => {
		withLimit(LIMIT);

		it('closes a subscriber that stops reading, and only that one', async () => {
			const T = newTable();
			const stalled = await subscribe(T, { isCollection: true, omitCurrent: true });
			const reader = await subscribe(T, { isCollection: true, omitCurrent: true });
			const read = drain(reader);
			await waitFor(() => stalled.queueCeiling === LIMIT && reader.queueCeiling === LIMIT);
			await writeAll(LIMIT + 50, (i) => T.publish(`r${i}`, { value: i }), { everyEventCounted: true });
			await waitFor(() => read.length === LIMIT + 50, { timeout: 30_000, message: () => `read ${read.length}` });
			assert.ok(stalled.closed, 'the subscriber that fell behind is closed');
			assert.ok(stalled.closedWith instanceof SubscriptionOverflowError);
			assert.equal(stalled.queue.length, 1, 'only the closing reason is left for it');
			assert.ok(stalled.queue[0] instanceof SubscriptionOverflowError);
			assert.equal(reader.closed, false, 'a subscriber that keeps up is untouched');
			assert.deepStrictEqual(sorted(read.map((event) => event.value.value)), upTo(LIMIT + 50));
		});

		it('keeps a sourcedFrom adapter that forwards its options exempt, so its apply loop sees every write', async function () {
			if (isLMDB) this.skip();
			const Source = newTable();
			const Destination = newTable();
			let release;
			const applying = new Promise((resolve) => (release = resolve));
			let forwarded;
			Destination.sourcedFrom({
				subscribeOnThisThread: () => true,
				async subscribe(options) {
					forwarded = await Source.subscribe({ ...options });
					return (async function* () {
						await applying;
						yield* forwarded;
					})();
				},
			});
			await waitFor(() => forwarded?.state.pendingRealTimeQueue === null);
			await transaction({}, async (context) => {
				for (let i = 0; i < LIMIT + 50; i++) await Source.put(`r${i}`, { value: i }, context);
			});
			await waitFor(() => forwarded.closed || forwarded.queue?.length >= LIMIT + 50);
			assert.equal(forwarded.closed, false);
			release();
			await waitFor(async () => (await Destination.get(`r${LIMIT + 49}`))?.value === LIMIT + 49, {
				message: 'the destination never received the last write',
			});
			for (let i = 0; i < LIMIT + 50; i += 97) assert.equal((await Destination.get(`r${i}`))?.value, i);
		});

		it('does not limit a consumer that subscribes once and cannot resubscribe', async () => {
			const T = newTable();
			const unlimited = await subscribe(T, { isCollection: true, omitCurrent: true, [UNLIMITED_QUEUE]: true });
			await waitFor(() => unlimited.state.pendingRealTimeQueue === null);
			await writeAll(LIMIT + 50, (i) => T.publish(`r${i}`, { value: i }), { everyEventCounted: true });
			await waitFor(() => unlimited.queue?.length === LIMIT + 50);
			assert.equal(unlimited.closed, false);
		});

		it('closes a subscriber whose replay waits on it while the table takes writes', async () => {
			const T = newTable();
			await writeAll(300, (i) => T.put(`seed${i}`, { value: i }));
			const stalled = await subscribe(T, { isCollection: true });
			await waitFor(() => stalled.drainWaiters > 0);
			const pending = stalled.state.pendingRealTimeQueue;
			await writeAll(LIMIT + 50, (i) => T.publish(`live${i}`, { value: i }));
			await waitFor(() => stalled.closed);
			assert.ok(stalled.closedWith instanceof SubscriptionOverflowError);
			assert.equal(pending.length, 0, 'the live events held for after the replay are released');
			await waitFor(() => stalled.state.pendingRealTimeQueue === null);
		});

		it('neither holds nor counts what a filter rejects during the replay', async () => {
			const T = newTable();
			await writeAll(300, (i) => T.put(`seed${i}`, { value: i, owner: 'me' }));
			const stalled = await subscribe(T, { isCollection: true, rowFilter: (row) => row.owner === 'me' });
			await waitFor(() => stalled.drainWaiters > 0);
			await writeAll(LIMIT + 50, (i) => T.put(`other${i}`, { value: i, owner: 'other' }));
			await T.put('mine', { value: 0, owner: 'me' });
			await waitFor(() => stalled.state.pendingRealTimeQueue?.length === 1);
			assert.equal(stalled.closed, false);
			assert.equal(stalled.state.pendingRealTimeQueue[0].id, 'mine');
		});

		it('counts live events that arrive while the replay is not waiting on its reader', async () => {
			const T = newTable();
			await T.put('a0', { value: 0, owner: 'me' });
			// rows the filter hides are scanned without being sent, so this replay never waits on its reader
			await writeAll(20_000, (i) => T.put(`hidden${i}`, { value: i, owner: 'other' }));
			const stalled = await subscribe(T, { isCollection: true, rowFilter: (row) => row.owner === 'me' });
			await waitFor(() => stalled.queue?.length > 0);
			await writeAll(LIMIT + 50, (i) => T.put(`visible${i}`, { value: i, owner: 'me' }));
			await waitFor(() => stalled.closed, { message: 'the stalled subscription was not closed' });
			assert.ok(stalled.closedWith instanceof SubscriptionOverflowError);
		});

		it('delivers a write a filter accepts after one it rejected on arrival during the replay', async () => {
			const T = newTable();
			await writeAll(300, (i) => T.put(`seed${i}`, { value: i, owner: 'me' }));
			const subscription = await subscribe(T, { isCollection: true, rowFilter: (row) => row.owner === 'me' });
			await waitFor(() => subscription.drainWaiters > 0);
			await T.put('moving', { value: 'hidden', owner: 'other' });
			await T.put('moving', { value: 'shown', owner: 'me' });
			await waitFor(() => subscription.state.pendingRealTimeQueue?.length === 1);
			const events = drain(subscription);
			await waitFor(() => events.some((event) => event.id === 'moving'));
			assert.deepStrictEqual(
				events.filter((event) => event.id === 'moving').map((event) => event.value.value),
				['shown']
			);
		});

		it('charges a reader nothing while its replay has sent it nothing', async () => {
			const T = newTable();
			await writeAll(20_000, (i) => T.put(`hidden${i}`, { value: i, owner: 'other' }));
			const subscription = await subscribe(T, { isCollection: true, rowFilter: (row) => row.owner === 'me' });
			const events = drain(subscription);
			await writeAll(LIMIT + 50, (i) => T.put(`visible${i}`, { value: i, owner: 'me' }), { everyEventCounted: true });
			// distinct: on LMDB a row written while the scan runs can arrive in the scan and live
			await waitFor(() => new Set(events.map((event) => event.id)).size === LIMIT + 50 || subscription.closed, {
				timeout: 30_000,
			});
			assert.equal(subscription.closed, false);
		});

		it('lets a replay that keeps being read finish, however many live events wait behind it', async () => {
			const T = newTable();
			const rows = 1500;
			await writeAll(rows, (i) => T.put(`seed${i}`, { value: i }));
			const subscription = await subscribe(T, { isCollection: true });
			const events = [];
			let written = 0;
			let mostPending = 0;
			while (subscription.state.pendingRealTimeQueue) {
				await waitFor(() => subscription.drainWaiters > 0 || !subscription.state.pendingRealTimeQueue);
				for (let event; (event = subscription.getNextMessage());) events.push(event);
				await writeAll(100, () => T.publish(`live${written}`, { value: written++ }), { everyEventCounted: true });
				mostPending = Math.max(mostPending, subscription.state.pendingRealTimeQueue?.length ?? 0);
			}
			assert.ok(mostPending > LIMIT, `more than ${LIMIT} live events waited behind the replay (${mostPending})`);
			const rest = drain(subscription);
			await waitFor(() => events.length + rest.length === rows + written, { timeout: 30_000 });
			assert.equal(subscription.closed, false);
			const all = events.concat(rest);
			assert.equal(all.filter((event) => event.fromScan).length, rows);
			assert.deepStrictEqual(
				sorted(all.filter((event) => event.type === 'message').map((event) => event.value.value)),
				upTo(written)
			);
		});

		it('keeps a reader that keeps pace through the backlog its replay hands off', async () => {
			const T = newTable();
			await writeAll(3000, (i) => T.put(`seed${i}`, { value: i }));
			const subscription = await subscribe(T, { isCollection: true });
			let written = 0;
			while (subscription.state.pendingRealTimeQueue) {
				await waitFor(() => subscription.drainWaiters > 0 || !subscription.state.pendingRealTimeQueue);
				if (!subscription.state.pendingRealTimeQueue) break;
				while (subscription.getNextMessage());
				await writeAll(100, () => T.publish(`live${written}`, { value: written++ }));
			}
			assert.equal(subscription.closed, false);
			const backlog = subscription.queue.length;
			assert.ok(backlog > 2 * LIMIT, `the replay handed off ${backlog} events`);
			while (subscription.queue.length > 100 && !subscription.closed) {
				for (let n = 0; n < 100; n++) subscription.getNextMessage();
				const arrived = subscription.queue.length + 50;
				await writeAll(50, () => T.publish(`live${written}`, { value: written++ }), { everyEventCounted: true });
				await waitFor(() => subscription.closed || subscription.queue.length >= arrived);
			}
			assert.equal(subscription.closed, false);
		});

		it('credits every wait a reader ends against the live events that arrived while the replay waited', async () => {
			const T = newTable();
			const rows = 2000;
			await writeAll(rows, (i) => T.put(`seed${i}`, { value: i }));
			const subscription = await subscribe(T, { isCollection: true });
			let written = 0;
			const parked = () => waitFor(() => subscription.drainWaiters > 0 || !subscription.state.pendingRealTimeQueue);
			const read = () => {
				while (subscription.getNextMessage());
			};
			await parked();
			await writeAll(LIMIT - 100, () => T.publish(`live${written}`, { value: written++ }), { everyEventCounted: true });
			for (let wait = 0; wait < 10; wait++) {
				read();
				await parked();
			}
			await writeAll(300, () => T.publish(`live${written}`, { value: written++ }), { everyEventCounted: true });
			assert.equal(subscription.closed, false);
			assert.ok(subscription.state.pendingRealTimeQueue, 'the replay was still waiting on the reader');
		});

		it('closes a reader that keeps reading its replay, but more slowly than the table is written', async () => {
			const T = newTable();
			const rows = 1500;
			await writeAll(rows, (i) => T.put(`seed${i}`, { value: i }));
			const subscription = await subscribe(T, { isCollection: true });
			let written = 0;
			let rounds = 0;
			while (subscription.state.pendingRealTimeQueue && !subscription.closed) {
				await waitFor(() => subscription.drainWaiters > 0 || !subscription.state.pendingRealTimeQueue);
				while (subscription.getNextMessage());
				await writeAll(250, () => T.publish(`live${written}`, { value: written++ }));
				rounds++;
			}
			assert.ok(subscription.closed, `the replay finished after ${rounds} rounds instead`);
			assert.ok(subscription.closedWith instanceof SubscriptionOverflowError);
			assert.ok(rounds < rows / 100, `it was closed in round ${rounds}, before its replay could finish`);
		});

		it('lets a record resume through a history longer than the limit, then limits what follows it', async () => {
			const T = newTable();
			const before = Date.now() - 1;
			const versions = LIMIT + 200;
			for (let i = 0; i < versions; i++) await T.put('one', { value: i });
			const subscription = await subscribe(T, { id: 'one', startTime: before, includeSuperseded: true });
			await waitFor(() => subscription.queueCeiling !== undefined && subscription.queueCeiling < Infinity);
			assert.ok(subscription.queue.length >= versions, 'the whole history was queued without a pause');
			assert.equal(subscription.closed, false);
			const events = [];
			for (let event; (event = subscription.getNextMessage());) events.push(event);
			assert.deepStrictEqual(
				events.map((event) => event.value.value),
				Array.from({ length: versions }, (_, i) => i)
			);
			assert.equal(subscription.queueCeiling, LIMIT, 'the history no longer counts once it is read');
			await writeAll(LIMIT, (i) => T.publish('one', { value: versions + i }), { everyEventCounted: true });
			await waitFor(() => subscription.queue.length === LIMIT);
			assert.equal(subscription.closed, false);
			await T.put('one', { value: 'past the limit' });
			await waitFor(() => subscription.closed);
			assert.ok(subscription.closedWith instanceof SubscriptionOverflowError);
		});

		describe('releases what a subscription held once nothing refers to it', () => {
			const turn = () => new Promise((resolve) => setImmediate(resolve));
			async function collected(...refs) {
				// a WeakRef keeps its target alive until the job that read it ends
				for (let attempt = 0; attempt < 10 && refs.some((ref) => ref.deref() !== undefined); attempt++) {
					await turn();
					global.gc();
				}
				return refs.every((ref) => ref.deref() === undefined);
			}
			async function queuedSubscription(T) {
				const subscription = await T.subscribe({ isCollection: true, omitCurrent: true });
				await waitFor(() => subscription.queueCeiling === LIMIT);
				await T.publish('first', { value: 'first' });
				await waitFor(() => subscription.queue?.length === 1);
				return subscription;
			}

			it('after it overflows', async () => {
				const T = newTable();
				let subscription = await queuedSubscription(T);
				const refs = [new WeakRef(subscription), new WeakRef(subscription.queue), new WeakRef(subscription.queue[0])];
				await writeAll(LIMIT + 50, (i) => T.publish(`r${i}`, { value: i }));
				await waitFor(() => subscription.closed);
				assert.ok(subscription.closedWith instanceof SubscriptionOverflowError);
				subscription = undefined;
				assert.ok(await collected(...refs), 'the subscription, its queue or a queued event is still held');
			});

			it('after its consumer ends it', async () => {
				const T = newTable();
				let subscription = await queuedSubscription(T);
				const refs = [new WeakRef(subscription), new WeakRef(subscription.queue), new WeakRef(subscription.queue[0])];
				subscription.end();
				subscription = undefined;
				assert.ok(await collected(...refs), 'the subscription, its queue or a queued event is still held');
			});
		});
	});

	describe('at the default limit', () => {
		withLimit(undefined);

		it('keeps a subscriber that falls more than 100 events behind and then catches up', async () => {
			const T = newTable();
			const subscription = await subscribe(T, { isCollection: true, omitCurrent: true });
			const burst = 1500;
			await writeAll(burst, (i) => T.publish(`burst${i}`, { value: i }), { everyEventCounted: true });
			await waitFor(() => subscription.queue?.length === burst, { timeout: 30_000 });
			assert.equal(subscription.closed, false);
			const events = drain(subscription);
			await waitFor(() => events.length === burst);
			assert.equal(subscription.closed, false);
			assert.equal(subscription.queueCeiling, 10_000);
		});
	});

	describe('subscriptions.maxQueuedEvents', () => {
		let previous;
		beforeEach(() => (previous = env.get(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS)));
		afterEach(() => env.setProperty(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS, previous));

		it('defaults to 10000 and reads an integer of at least 1000, as configured or as a string', () => {
			env.setProperty(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS, undefined);
			assert.equal(subscriptionQueueLimit(), 10_000);
			env.setProperty(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS, 2500);
			assert.equal(subscriptionQueueLimit(), 2500);
			env.setProperty(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS, '1000');
			assert.equal(subscriptionQueueLimit(), 1000);
		});

		it('is registered for the environment, the CLI and set_configuration, and validated as an integer of at least 1000', () => {
			assert.equal(CONFIG_PARAM_MAP.subscriptions_maxqueuedevents, 'subscriptions_maxQueuedEvents');
			// a partial configuration fails on the sections it leaves out, so only the subscriptions errors are read
			const validate = (subscriptions) =>
				configValidator({ rootPath: '/harper', subscriptions }, true)
					.error?.details.filter((detail) => detail.path[0] === 'subscriptions')
					.map((detail) => detail.message)
					.join('; ') || undefined;
			assert.equal(validate({ maxQueuedEvents: 5000 }), undefined);
			assert.match(validate({ maxQueuedEvents: 999 }), /maxQueuedEvents/);
			assert.match(validate({ maxQueuedEvents: 1500.5 }), /maxQueuedEvents/);
			// an application named subscriptions, deployed before the section existed, still boots
			for (const entry of [{ package: 'my-subscriptions-app', port: 9000 }, { urlPath: '/feed' }, false, null])
				assert.equal(validate(entry), undefined, JSON.stringify(entry));
		});

		for (const invalid of [0, 999, -5, 1500.5, 'many', Number.NaN, 1e30])
			it(`uses the default for ${String(invalid)}`, () => {
				env.setProperty(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS, invalid);
				assert.equal(subscriptionQueueLimit(), 10_000);
			});
	});
});
