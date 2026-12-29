// `wholeTransactions`: a startTime replay ends with `replayed` once every transaction it began is complete, and a
// record that cannot be handed over whole ends the subscription instead (harper#5427).
require('../testUtils');
const assert = require('assert');
const { setTimeout: delay } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor.js');
const { table } = require('#src/resources/databases');
const { RequestTarget } = require('#src/resources/RequestTarget');
const { transaction, contextStorage } = require('#src/resources/transaction');
const { raiseAuditFloor, getDatabaseGeneration } = require('#src/resources/auditStore');
const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const { addSubscription, fenceWholeTransactions, routeByIdPattern } = require('#src/resources/transactionBroadcast');
const { setAbortMarkersForTests } = require('#src/resources/transactionLogAbortMarkers');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const {
	ClientError,
	ResumeHistoryUnavailableError,
	SubscriptionOverflowError,
} = require('#src/utility/errors/hdbError');
const { TransactionLogUntilUnreachedError } = require('@harperfast/rocksdb-js');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');

const AUDIT_FLOOR_KEY = Symbol.for('audit-floor');
const floorBytes = (value) => new Uint8Array(new Float64Array([value]).buffer);

function stageHeldTransaction(write) {
	let release;
	const mayCommit = new Promise((resolve) => (release = resolve));
	let staged;
	const isStaged = new Promise((resolve) => (staged = resolve));
	const context = {};
	const committed = transaction(context, async () => {
		await write(context);
		staged();
		await mayCommit;
	});
	return { isStaged, release, committed };
}

function applyFromOrigin(T, id, record, nodeId, logKey) {
	const context = { source: {}, sourceApply: true, timestamp: logKey };
	return transaction(context, async () => {
		const resource = await T.getResource(id, context);
		return resource._writeUpdate(id, record, true, { isNotification: true, nodeId, version: logKey });
	});
}

const writeTransaction = (T, ids) =>
	transaction({}, async (context) => {
		for (const id of ids) await T.put(id, { name: String(id) }, context);
	});

function shape(events) {
	return events.map((event) =>
		event instanceof Error
			? `error:${event.statusCode}`
			: event.type === 'end_txn' || event.type === 'replayed'
				? event.type
				: event.id
	);
}

const endOf = (log) => log.getStats().nextLogPosition;
const precedes = (a, b) => a.sequence < b.sequence || (a.sequence === b.sequence && a.offset < b.offset);

// Yields `entries` before the range's own entries on the next pass, as a decode failure or a lost id would; an
// entry's `logName` is the log the range reports it from.
function injectEntry(range, ...entries) {
	const original = range[Symbol.iterator];
	range[Symbol.iterator] = function () {
		const iterator = original.call(range);
		return {
			next() {
				if (entries.length === 0) return iterator.next();
				const { logName, ...entry } = entries.shift();
				if (logName !== undefined) range.lastReturned.logName = logName;
				return { done: false, value: entry };
			},
		};
	};
	return () => delete range[Symbol.iterator];
}

describe('wholeTransactions subscriptions', () => {
	let tableSequence = 0;
	let databaseSequence = 0;
	const ownDatabase = () => `subWholeTxn${++databaseSequence}`;
	function freshTable(database = ownDatabase()) {
		return table({
			table: `SubWholeTxn${++tableSequence}`,
			database,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
			audit: true,
		});
	}
	const opened = [];
	function subscribe(T, request) {
		const events = [];
		const subscribing = T.subscribe({
			isCollection: true,
			wholeTransactions: true,
			...request,
			listener: (event) => {
				events.push(event);
				return request.listener?.(event);
			},
		});
		return subscribing.then((subscription) => {
			opened.push(subscription);
			return { subscription, events };
		});
	}
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
	});
	afterEach(() => {
		for (const subscription of opened.splice(0)) subscription.end();
	});

	it('is refused on LMDB', async function () {
		const T = freshTable();
		if (T.auditStore.reusableIterable) return this.skip();
		await assert.rejects(T.subscribe({ isCollection: true, startTime: 0, wholeTransactions: true }), {
			statusCode: 409,
		});
	});

	describe('on RocksDB', () => {
		before(function () {
			if (!freshTable().auditStore.reusableIterable) this.skip();
		});

		it('ends a replay with replayed, through its last transaction, taking startTime 0 as a position', async () => {
			const T = freshTable();
			await writeTransaction(T, ['a', 'b']);
			await writeTransaction(T, ['c']);
			// as a checked resume: a database that began after the epoch has no history from 0
			await assert.rejects(T.subscribe({ isCollection: true, startTime: 0, wholeTransactions: true }), {
				statusCode: 410,
			});
			T.auditStore.putSync(AUDIT_FLOOR_KEY, floorBytes(0));
			const { subscription, events } = await subscribe(T, { startTime: 0 });
			assert.deepEqual(shape(events), ['a', 'b', 'c', 'replayed']);
			assert.equal(events[3].through, events[2].localTime);
			assert.equal(subscription.replayedThrough, events[2].localTime);
			// live transactions follow with their own delimiters
			await writeTransaction(T, ['d', 'e']);
			await waitFor(() => events.length === 7);
			assert.deepEqual(shape(events), ['a', 'b', 'c', 'replayed', 'd', 'e', 'end_txn']);
			assert.equal(events[4].beginTxn, true);
		});

		it('sends replayed for an empty replay, through the requested start', async () => {
			const T = freshTable();
			const startTime = Date.now();
			const { events } = await subscribe(T, { startTime });
			assert.deepEqual(events, [{ type: 'replayed', through: startTime }]);
		});

		it('closes a reader that stops reading once live delivery passes subscriptions.maxQueuedEvents', async () => {
			const previous = env.get(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS);
			env.setProperty(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS, 1000);
			try {
				const T = freshTable();
				const subscription = await T.subscribe({ isCollection: true, wholeTransactions: true, startTime: Date.now() });
				opened.push(subscription);
				await waitFor(() => subscription.queue?.[0]?.type === 'replayed', { message: 'the replay ends' });
				// each transaction is a record and its end_txn
				await Promise.all(Array.from({ length: 600 }, (_, i) => writeTransaction(T, [`r${i}`])));
				await waitFor(() => subscription.closed, { timeout: 30_000, message: 'the overflow closes it' });
				assert.ok(subscription.closedWith instanceof SubscriptionOverflowError);
			} finally {
				env.setProperty(CONFIG_PARAMS.SUBSCRIPTIONS_MAXQUEUEDEVENTS, previous);
			}
		});

		const hidingFilters = {
			eventFilter: (event) => !String(event.id).startsWith('hidden'),
			rowFilter: (record) => !record?.name?.startsWith('hidden'),
		};

		for (const [filterName, filter] of Object.entries(hidingFilters)) {
			it(`sends no end_txn for a live transaction its ${filterName} hid entirely`, async () => {
				const T = freshTable();
				const { events } = await subscribe(T, { startTime: Date.now(), [filterName]: filter });
				await writeTransaction(T, ['hidden-1']);
				await writeTransaction(T, ['seen', 'hidden-2']);
				await waitFor(() => shape(events).includes('seen') && shape(events).at(-1) === 'end_txn');
				assert.deepEqual(shape(events), ['replayed', 'seen', 'end_txn']);
			});
		}

		for (const onOtherTable of [false, true]) {
			it(`sends no end_txn for a split transaction its filter hid entirely${onOtherTable ? ', on another table' : ''}, after a replayed one it showed`, async () => {
				const database = ownDatabase();
				const T = freshTable(database);
				const Other = freshTable(database);
				const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
				opened.push(opening);
				const registry = opening.subscriptions.tables.envs;
				const startTime = Date.now() - 1;
				try {
					registry.passYielded = registry.notifyScheduled = true;
					await writeTransaction(T, ['seen']);
					await writeTransaction(onOtherTable ? Other : T, ['hidden-0', 'hidden-1', 'hidden-2', 'hidden-3']);
					const broadcast = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
					for (let read = 0; read < 2;) if (broadcast.next().value.recordId?.startsWith?.('hidden')) read++;
					const { events } = await subscribe(T, { startTime, eventFilter: hidingFilters.eventFilter });
					assert.deepEqual(shape(events), ['seen']);
					registry.passYielded = registry.notifyScheduled = false;
					await writeTransaction(T, ['later']);
					await waitFor(() => shape(events).at(-1) === 'end_txn', { message: () => JSON.stringify(shape(events)) });
					assert.deepEqual(shape(events), ['seen', 'replayed', 'later', 'end_txn']);
				} finally {
					registry.passYielded = registry.notifyScheduled = false;
				}
			});
		}

		it('keeps the end_txn of a split transaction its filter showed', async () => {
			const T = freshTable();
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			const startTime = Date.now() - 1;
			try {
				registry.passYielded = registry.notifyScheduled = true;
				await writeTransaction(T, ['shown-0', 'hidden-1', 'hidden-2', 'hidden-3']);
				const broadcast = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
				for (let read = 0; read < 2;) if (broadcast.next().value.tableId === T.tableId) read++;
				const { events } = await subscribe(T, { startTime, eventFilter: hidingFilters.eventFilter });
				assert.deepEqual(shape(events), ['shown-0']);
				registry.passYielded = registry.notifyScheduled = false;
				registry.auditStore.rootStore.notify('committed');
				await waitFor(() => shape(events).at(-1) === 'replayed', { message: () => JSON.stringify(shape(events)) });
				assert.deepEqual(shape(events), ['shown-0', 'end_txn', 'replayed']);
			} finally {
				registry.passYielded = registry.notifyScheduled = false;
			}
		});

		it('sends no end_txn for a split transaction its filter hid entirely, when another log commits a shown one inside it', async () => {
			const T = freshTable();
			const peerId = getIdOfRemoteNode('whole-transactions-hidden-split', T.auditStore);
			const startTime = Date.now() - 1;
			const late = stageHeldTransaction(async (context) => {
				for (let i = 0; i < 8; i++) await T.put(i, { name: 'hidden' }, context);
			});
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			try {
				await late.isStaged;
				registry.passYielded = registry.notifyScheduled = true;
				await applyFromOrigin(T, 'peer', { name: 'peer' }, peerId, Date.now() + 60_000);
				const broadcast = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
				while (!broadcast.next().done);
				late.release();
				await late.committed;
				for (let read = 0; read < 4;) if (broadcast.next().value.tableId === T.tableId) read++;
				const { events } = await subscribe(T, { startTime, rowFilter: hidingFilters.rowFilter });
				assert.deepEqual(shape(events), ['peer']);
				registry.passYielded = registry.notifyScheduled = false;
				await T.put('later', { name: 'later' });
				await waitFor(() => shape(events).at(-1) === 'end_txn', { message: () => JSON.stringify(shape(events)) });
				assert.deepEqual(shape(events), ['peer', 'replayed', 'later', 'end_txn']);
			} finally {
				registry.passYielded = registry.notifyScheduled = false;
				late.release();
				await late.committed.catch(() => {});
			}
		});

		it('passes replayed through an event filter as a control event', async () => {
			const T = freshTable();
			const startTime = Date.now() - 1;
			await writeTransaction(T, ['kept', 'dropped']);
			const { events } = await subscribe(T, { startTime, eventFilter: (event) => event.id === 'kept' });
			assert.deepEqual(shape(events), ['kept', 'replayed']);
		});

		it('delivers a record a later write replaced, as part of its transaction', async () => {
			const T = freshTable();
			const startTime = Date.now() - 1;
			await writeTransaction(T, ['a', 'b']);
			await T.put('a', { name: 'replaced' });
			const { events } = await subscribe(T, { startTime });
			assert.deepEqual(shape(events), ['a', 'b', 'a', 'replayed']);
			assert.equal(events[0].value.name, 'a');
			assert.equal(events[2].value.name, 'replaced');
		});

		it('refuses the requests it cannot serve whole', async () => {
			const T = freshTable();
			await T.put('record', { name: 'record' });
			const refusals = [
				[{ startTime: 0, isCollection: false, id: 'record' }, 400],
				[{ startTime: undefined }, 400],
				[{ startTime: Infinity }, 400],
				[{ startTime: 0, crossThreads: false }, 400],
				[{ startTime: 0, previousCount: 2 }, 400],
				[{ startTime: 0, reportProgress: true }, 400],
			];
			for (const [request, statusCode] of refusals) {
				await assert.rejects(
					T.subscribe({ isCollection: true, wholeTransactions: true, ...request }),
					(error) => error.statusCode === statusCode,
					JSON.stringify(request)
				);
			}
			// a portable resume's last copy-bound check runs after the point a whole-transactions replay hands over
			for (const request of [{ portablePositions: true }, { portablePositions: true, checkRetention: true }]) {
				await assert.rejects(
					T.subscribe({ isCollection: true, startTime: 0, wholeTransactions: true, ...request }),
					(error) => error.statusCode === 400 && /wholeTransactions/.test(error.message),
					JSON.stringify(request)
				);
			}
			const prior = setAbortMarkersForTests(false);
			try {
				await assert.rejects(T.subscribe({ isCollection: true, startTime: 0, wholeTransactions: true }), {
					statusCode: 409,
				});
			} finally {
				setAbortMarkersForTests(prior ?? true);
			}
		});

		it('refuses a start below the retained history', async () => {
			const T = freshTable();
			await T.put('a', { name: 'a' });
			const first = T.primaryStore.getEntry('a').localTime;
			await T.put('b', { name: 'b' });
			raiseAuditFloor(T.auditStore, T.primaryStore.getEntry('b').localTime);
			await assert.rejects(
				T.subscribe({ isCollection: true, startTime: first - 1, wholeTransactions: true }),
				(error) => error.statusCode === 410
			);
		});

		it('ends with 410 when retention prunes history after its start during the replay, also history it has read', async () => {
			const T = freshTable();
			const startTime = Date.now() - 1;
			for (let i = 0; i < 150; i++) await T.put(`row${i}`, { name: 'row' });
			const floor = T.primaryStore.getEntry('row50').localTime;
			const { subscription, events } = await subscribe(T, {
				startTime,
				listener: (event) => {
					if (event.id === 'row120') raiseAuditFloor(T.auditStore, floor);
				},
			});
			await waitFor(() => subscription.closed, 3000);
			assert.equal(shape(events).at(-1), 'error:410');
			assert.ok(!shape(events).includes('replayed'));
		});

		for (const [scope, request, expected] of [
			['a prefix, children only', { id: 'p/', onlyChildren: true }, ['p/a', 'p/z', ['p', 'a']]],
			['a prefix', { id: 'p/' }, ['p/a', 'p/a/b', 'p/a/b/c', 'p/z', ['p', 'a'], ['p', 'a', 'b']]],
			['an exact key, children only', { id: 'p/a', onlyChildren: true }, ['p/a', ['p', 'a']]],
			['a composite key, children only', { id: ['p', 'a'], onlyChildren: true }, ['p/a', ['p', 'a']]],
			['the root, children only', { onlyChildren: true }, ['top']],
		])
			it(`replays to ${scope} what live delivery sends it`, async () => {
				const T = freshTable();
				const ids = ['top', 'p/a', 'p/a/b', 'p/a/b/c', 'p/z', 'q/a', ['p', 'a'], ['p', 'a', 'b']];
				const startTime = Date.now() - 1;
				await writeTransaction(T, ids);
				const { events } = await subscribe(T, { ...request, startTime });
				await writeTransaction(T, ids);
				await waitFor(() => events.at(-1)?.type === 'end_txn');
				const fence = events.findIndex((event) => event.type === 'replayed');
				const delivered = (part) =>
					part.filter((event) => event.type === 'put').map((event) => JSON.stringify(event.id));
				assert.ok(fence > 0, 'no replayed');
				assert.deepEqual(
					delivered(events.slice(0, fence)),
					expected.map((id) => JSON.stringify(id))
				);
				assert.deepEqual(
					delivered(events.slice(fence + 1)),
					expected.map((id) => JSON.stringify(id))
				);
			});

		it('completes a transaction the replay bound split before replayed: prefix, suffix, end_txn, replayed', async () => {
			const T = freshTable();
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			const startTime = Date.now() - 1;
			try {
				// no pass runs while these are set, so the broadcast stands wherever the test leaves it
				registry.passYielded = registry.notifyScheduled = true;
				await writeTransaction(T, [0, 1, 2, 3, 4, 5, 6, 7]);
				const broadcast = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
				for (let read = 0; read < 4;) if (broadcast.next().value.tableId === T.tableId) read++;
				const { subscription, events } = await subscribe(T, {
					startTime,
					databaseGeneration: getDatabaseGeneration(T.auditStore).id,
				});
				let verified;
				subscription.resumeVerified.then((value) => (verified = value));
				assert.deepEqual(shape(events), [0, 1, 2, 3], 'replayed came before the split transaction completed');
				await new Promise(setImmediate);
				assert.equal(verified, undefined, 'resumeVerified settled before the split transaction completed');
				assert.ok(subscription.replayedThrough < events[0].localTime);
				registry.passYielded = registry.notifyScheduled = false;
				await T.put('later', { name: 'later' });
				await waitFor(() => events.some((event) => event.id === 'later'));
				await waitFor(() => events.at(-1).type === 'end_txn');
				assert.deepEqual(shape(events), [0, 1, 2, 3, 4, 5, 6, 7, 'end_txn', 'replayed', 'later', 'end_txn']);
				for (const event of events.slice(4, 8)) assert.ok(!event.beginTxn, 'the suffix carried beginTxn');
				// below the split transaction: a later entry of its log could still be unread when it ends
				assert.equal(events[9].through, subscription.replayedThrough);
				assert.ok(events[9].through < events[0].localTime);
				assert.equal(await subscription.resumeVerified, true);
				assert.equal(events[10].beginTxn, true);
			} finally {
				registry.passYielded = registry.notifyScheduled = false;
			}
		});

		for (const closing of ['end', 'close'])
			it(`leaves the resume unverified when it ends owed replayed, also when a close listener before its own throws (${closing})`, async () => {
				const T = freshTable();
				const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
				opened.push(opening);
				const registry = opening.subscriptions.tables.envs;
				try {
					const startTime = Date.now() - 1;
					// no pass runs while these are set, so the broadcast stands inside the eight-row transaction
					registry.passYielded = registry.notifyScheduled = true;
					for (let i = 0; i < 150; i++) await T.put(`pre${i}`, { name: 'pre' });
					await writeTransaction(T, [0, 1, 2, 3, 4, 5, 6, 7]);
					const broadcast = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
					for (let read = 0; read < 154;) if (broadcast.next().value.tableId === T.tableId) read++;
					const { subscription, events } = await subscribe(T, {
						startTime,
						databaseGeneration: getDatabaseGeneration(T.auditStore).id,
					});
					// before the replay reaches the split transaction, past its yield
					assert.ok(events.length < 150);
					subscription.on('close', () => {
						throw new Error('a close listener failed');
					});
					await waitFor(() => events.length === 154);
					// and one put first after it
					subscription.prependListener('close', () => {
						throw new Error('a close listener failed');
					});
					assert.throws(() => subscription[closing](), /a close listener failed/);
					const verified = await Promise.race([
						subscription.resumeVerified,
						new Promise((resolve) => setTimeout(resolve, 500, 'pending')),
					]);
					assert.strictEqual(verified, false);
				} finally {
					registry.passYielded = registry.notifyScheduled = false;
				}
			});

		it("reports through below a commit the replay left to live delivery under another log's higher key", async () => {
			const T = freshTable();
			const peerId = getIdOfRemoteNode('whole-transactions-left-to-live', T.auditStore);
			const startTime = Date.now() - 1;
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			try {
				registry.passYielded = registry.notifyScheduled = true;
				await applyFromOrigin(T, 'peer', { name: 'peer' }, peerId, Date.now() + 60_000);
				const broadcast = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
				while (!broadcast.next().done);
				// below the peer's key, after the broadcast passed the local log's end
				await T.put('local', { name: 'local' });
				const localKey = T.primaryStore.getEntry('local').localTime;
				const { events } = await subscribe(T, { startTime });
				assert.deepEqual(shape(events), ['peer', 'replayed']);
				const { through } = events.at(-1);
				assert.ok(
					through < localKey,
					`through ${through} is not below the commit left to live delivery at ${localKey}`
				);
				registry.passYielded = registry.notifyScheduled = false;
				await T.put('later', { name: 'later' });
				await waitFor(() => events.some((event) => event.id === 'later') && events.at(-1).type === 'end_txn');
				assert.deepEqual(shape(events), ['peer', 'replayed', 'local', 'end_txn', 'later', 'end_txn']);
			} finally {
				registry.passYielded = registry.notifyScheduled = false;
			}
		});

		it('reports through below a commit the replay left to live delivery behind a higher key in its log', async () => {
			const T = freshTable();
			const peerId = getIdOfRemoteNode('whole-transactions-tail-replayed', T.auditStore);
			const tailId = getIdOfRemoteNode('whole-transactions-tail-unread', T.auditStore);
			const startTime = Date.now() - 1;
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			try {
				registry.passYielded = registry.notifyScheduled = true;
				await applyFromOrigin(T, 'peer', { name: 'peer' }, peerId, Date.now() + 60_000);
				const broadcast = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
				while (!broadcast.next().done);
				// one log, in append order: a key above the peer's, then one below it
				await applyFromOrigin(T, 'high', { name: 'high' }, tailId, Date.now() + 120_000);
				const lowKey = Date.now();
				await applyFromOrigin(T, 'low', { name: 'low' }, tailId, lowKey);
				const range = registry.auditStore.subscriptionLogRange;
				assert.strictEqual(range.unreturnedTail(1)(), -Infinity, 'a read past its limit bounds nothing');
				assert.strictEqual(range.unreturnedTail()(), lowKey);
				const events = [];
				const request = {
					isCollection: true,
					wholeTransactions: true,
					startTime,
					listener(event) {
						events.push(event);
						// the caller's own object, changed while the replay runs: the start it was given still holds
						if (event.id === 'peer') request.startTime = lowKey + 60_000;
					},
				};
				opened.push(await T.subscribe(request));
				assert.deepEqual(shape(events), ['peer', 'replayed']);
				const { through } = events.at(-1);
				assert.ok(through < lowKey, `through ${through} is not below the commit left to live delivery at ${lowKey}`);
				assert.ok(through >= startTime);
				registry.passYielded = registry.notifyScheduled = false;
				await T.put('later', { name: 'later' });
				await waitFor(() => events.some((event) => event.id === 'later') && events.at(-1).type === 'end_txn');
				assert.deepEqual(shape(events).slice(2).sort(), ['end_txn', 'end_txn', 'end_txn', 'high', 'later', 'low']);
			} finally {
				registry.passYielded = registry.notifyScheduled = false;
			}
		});

		it("keeps through at its start when a read of a log's unread tail stops before the log's end", async () => {
			const T = freshTable();
			const peerId = getIdOfRemoteNode('whole-transactions-short-tail-replayed', T.auditStore);
			const tailId = getIdOfRemoteNode('whole-transactions-short-tail-unread', T.auditStore);
			const startTime = Date.now() - 1;
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			const logStore = registry.auditStore;
			const patched = [];
			try {
				registry.passYielded = registry.notifyScheduled = true;
				await applyFromOrigin(T, 'peer', { name: 'peer' }, peerId, Date.now() + 60_000);
				const broadcast = logStore.subscriptionLogRange[Symbol.iterator]();
				while (!broadcast.next().done);
				await applyFromOrigin(T, 'high', { name: 'high' }, tailId, Date.now() + 120_000);
				const endsBefore = new Map([...logStore.logByName.values()].map((log) => [log, endOf(log)]));
				const lowKey = Date.now();
				await applyFromOrigin(T, 'low', { name: 'low' }, tailId, lowKey);
				// rocksdb-js throws this from a read that stops at a segment it cannot map, which a test cannot produce on
				// demand: a tail read here never gets past the first entry instead
				for (const [log, endBefore] of endsBefore) {
					const query = log.query;
					patched.push(() => delete log.query);
					// rocksdb-js defines query read-only on the prototype, so it is shadowed rather than assigned
					Object.defineProperty(log, 'query', {
						configurable: true,
						value: (options) => {
							const read = query.call(log, options);
							if (!options?.until || !options.readUncommitted) return read;
							return {
								next() {
									if (precedes(read.position, endBefore)) return read.next();
									throw new TransactionLogUntilUnreachedError(endBefore.sequence, endBefore.offset);
								},
								close: () => read.close(),
							};
						},
					});
				}
				assert.strictEqual(logStore.subscriptionLogRange.unreturnedTail()(), -Infinity);
				const events = [];
				opened.push(
					await T.subscribe({
						isCollection: true,
						wholeTransactions: true,
						startTime,
						listener: (event) => events.push(event),
					})
				);
				assert.deepEqual(shape(events), ['peer', 'replayed']);
				assert.strictEqual(events.at(-1).through, startTime);
			} finally {
				for (const restore of patched) restore();
				registry.passYielded = registry.notifyScheduled = false;
			}
		});

		for (const growsWhile of ['it is read', 'a later log is read']) {
			it(`reports through below a commit appended to a log's unread tail while ${growsWhile}`, async () => {
				const T = freshTable();
				const startTime = Date.now() - 1;
				const peerId = getIdOfRemoteNode('whole-transactions-growing-tail-replayed', T.auditStore);
				const tailId = getIdOfRemoteNode('whole-transactions-growing-tail-grows', T.auditStore);
				const laterId = getIdOfRemoteNode('whole-transactions-growing-tail-later', T.auditStore);
				const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
				opened.push(opening);
				const registry = opening.subscriptions.tables.envs;
				const logStore = registry.auditStore;
				const patched = [];
				try {
					registry.passYielded = registry.notifyScheduled = true;
					await applyFromOrigin(T, 'peer', { name: 'peer' }, peerId, Date.now() + 60_000);
					const broadcast = logStore.subscriptionLogRange[Symbol.iterator]();
					while (!broadcast.next().done);
					await applyFromOrigin(T, 'high', { name: 'high' }, tailId, Date.now() + 120_000);
					await applyFromOrigin(T, 'higher', { name: 'higher' }, laterId, Date.now() + 180_000);
					const tail = logStore.logById(tailId);
					const readLast = growsWhile === 'it is read' ? tail : logStore.logById(laterId);
					const endBefore = endOf(tail);
					const lowKey = Date.now();
					await applyFromOrigin(T, 'low', { name: 'low' }, tailId, lowKey);
					// as if another thread appended 'low' once `readLast` was read: until then its log ends where it did before
					let tailRead, appended;
					const hideLow = () => (tailRead = appended = false);
					for (const log of new Set([tail, readLast])) {
						const { query } = log;
						patched.push(() => delete log.query);
						Object.defineProperty(log, 'query', {
							configurable: true,
							value: (options) => {
								if (!options?.until) {
									const atEnd = options?.readUncommitted && options.startPosition === undefined;
									if (!atEnd || log !== tail || appended) return query.call(log, options);
									return query.call(log, { startPosition: endBefore, readUncommitted: true });
								}
								const read = query.call(log, options);
								if (appended || !options.readUncommitted) return read;
								return {
									next: () => read.next(),
									close() {
										if (log === tail) tailRead = true;
										if (log === readLast) appended = tailRead;
										read.close();
									},
								};
							},
						});
					}
					hideLow();
					assert.strictEqual(logStore.subscriptionLogRange.unreturnedTail()(), lowKey);
					assert.ok(appended, 'the later log was not read after the one that grows');
					hideLow();
					const { events } = await subscribe(T, { startTime });
					assert.deepEqual(shape(events), ['peer', 'replayed']);
					assert.ok(appended);
					const { through } = events.at(-1);
					assert.ok(through < lowKey, `through ${through} is not below the commit appended at ${lowKey}`);
					assert.ok(through >= startTime);
				} finally {
					for (const restore of patched) restore();
					registry.passYielded = registry.notifyScheduled = false;
				}
			});
		}

		it('keeps through at its start while a log another thread created is not mapped here', async () => {
			const T = freshTable();
			const startTime = Date.now() - 1;
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			const { rootStore } = registry.auditStore;
			const { listLogs } = rootStore;
			await T.put('read', { name: 'read' });
			await waitFor(() => registry.lastTxnTime > startTime);
			try {
				// its event, which maps it, is handled on a later turn
				Object.defineProperty(rootStore, 'listLogs', {
					configurable: true,
					value: () => [...listLogs.call(rootStore), 'whole-transactions-not-mapped'],
				});
				const { events } = await subscribe(T, { startTime });
				assert.deepEqual(shape(events), ['read', 'replayed']);
				assert.strictEqual(events.at(-1).through, startTime);
			} finally {
				delete rootStore.listLogs;
			}
		});

		for (const nextIsLow of [true, false]) {
			it(`reports through below a lower-key commit made while replayed is owed, ${nextIsLow ? 'read next' : 'still unread'}`, async () => {
				const T = freshTable();
				const peerId = getIdOfRemoteNode('whole-transactions-owed-low', T.auditStore);
				const startTime = Date.now();
				const lowKey = startTime + 1;
				await delay(3);
				const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
				opened.push(opening);
				const registry = opening.subscriptions.tables.envs;
				try {
					registry.passYielded = registry.notifyScheduled = true;
					await writeTransaction(T, [0, 1, 2, 3, 4, 5, 6, 7]);
					const broadcast = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
					for (let read = 0; read < 4;) if (broadcast.next().value.tableId === T.tableId) read++;
					const { subscription, events } = await subscribe(T, { startTime });
					assert.deepEqual(shape(events), [0, 1, 2, 3]);
					await applyFromOrigin(T, 'low', { name: 'low' }, peerId, lowKey);
					registry.passYielded = registry.notifyScheduled = false;
					// in the split transaction's log, it is what the broadcast reads next; behind the low one, that one is
					if (nextIsLow) await applyFromOrigin(T, 'last', { name: 'last' }, peerId, Date.now());
					else await T.put('last', { name: 'last' });
					await waitFor(() => events.some((event) => event.id === 'last') && events.at(-1).type === 'end_txn');
					const shaped = shape(events);
					const at = shaped.indexOf('replayed');
					assert.deepEqual(shaped.slice(0, at), [0, 1, 2, 3, 4, 5, 6, 7, 'end_txn']);
					assert.ok(shaped.indexOf('low') > at, `low was delivered before replayed: ${shaped}`);
					const { through } = events[at];
					assert.ok(through < lowKey, `through ${through} is not below the commit made at ${lowKey}`);
					assert.ok(through >= startTime);
					assert.strictEqual(subscription.replayedThrough, through);
				} finally {
					registry.passYielded = registry.notifyScheduled = false;
				}
			});
		}

		it('reads on from its last read of the unread tails, in a few passes when one keeps growing', async () => {
			const T = freshTable();
			const ids = ['a', 'b', 'c'].map((name) => getIdOfRemoteNode(`whole-transactions-tail-${name}`, T.auditStore));
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			const logStore = registry.auditStore;
			const key = Date.now() + 60_000;
			const restores = [];
			try {
				registry.passYielded = registry.notifyScheduled = true;
				for (const id of ids) await applyFromOrigin(T, `first-${id}`, { name: 'first' }, id, key + id);
				const range = logStore.subscriptionLogRange;
				const lowestUnreturned = range.unreturnedTail();
				assert.strictEqual(lowestUnreturned(), key + ids[0]);
				await applyFromOrigin(T, 'low', { name: 'low' }, ids[0], key - 1);
				let reads = 0;
				let looks = 0;
				const logs = [...logStore.logByName.values()];
				const count = (options) => (options.until ? reads++ : looks++);
				for (const log of logs) {
					const { query } = log;
					restores.push(() => delete log.query);
					Object.defineProperty(log, 'query', {
						configurable: true,
						value: (options) => (count(options), query.call(log, options)),
					});
				}
				assert.strictEqual(lowestUnreturned(), key - 1);
				assert.strictEqual(reads, 1, 'it read a log that had not grown');
				// one entry more in one log at each look, as another thread that never pauses would make it
				const growing = logStore.logById(ids[1]);
				let offset = 1_000;
				Object.defineProperty(growing, 'query', {
					configurable: true,
					value(options) {
						count(options);
						if (!options.until) return { position: { sequence: 1_000, offset: ++offset } };
						let done = false;
						return { next: () => (done ? { done } : ((done = true), { done: false, value: { timestamp: key } })) };
					},
				});
				looks = 0;
				assert.strictEqual(range.unreturnedTail()(), key - 1, 'a log that keeps growing hid what every pass covered');
				assert.ok(looks <= 4 * logs.length, `${looks} looks at ${logs.length} logs`);
				// its limit covers all its calls, and one that ends the first pass leaves nothing covered
				const limited = range.unreturnedTail(6 * logs.length);
				assert.strictEqual(limited(), key - 1);
				for (let calls = 0; limited() !== -Infinity; calls++)
					assert.ok(calls < 6, 'its limit starts afresh at each call');
				looks = 0;
				assert.strictEqual(limited(), -Infinity);
				assert.strictEqual(looks, 0, 'it read again past its limit');
				assert.strictEqual(range.unreturnedTail(logs.length)(), -Infinity);
				range.failedLogs.add('unreadable');
				try {
					assert.strictEqual(range.unreturnedTail()(), -Infinity, 'a failed log bounds nothing');
				} finally {
					range.failedLogs.delete('unreadable');
				}
			} finally {
				for (const restore of restores) restore();
				registry.passYielded = registry.notifyScheduled = false;
			}
		});

		it('reads an unread tail through the aborted batch that ends it, and passes on a corrupt frame', async () => {
			const T = freshTable();
			const peerId = getIdOfRemoteNode('whole-transactions-tail-aborted', T.auditStore);
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			let log;
			try {
				registry.passYielded = registry.notifyScheduled = true;
				const key = Date.now();
				await applyFromOrigin(T, 'peer', { name: 'peer' }, peerId, key);
				log = registry.auditStore.logById(peerId);
				const before = endOf(log);
				const { rootStore } = registry.auditStore;
				await assert.rejects(
					rootStore.transaction(
						async (txn) => {
							txn.getSync('contended');
							log.addEntry(Buffer.alloc(16), txn.id);
							await rootStore.transaction((other) => other.putSync('contended', 1));
							txn.putSync('contended', 2);
						},
						{ maxRetries: 0 }
					)
				);
				assert.ok(precedes(before, endOf(log)), 'precondition: the aborted batch was logged');
				const { unreturnedTail } = registry.auditStore.subscriptionLogRange;
				assert.strictEqual(unreturnedTail()(), key);
				const { query } = log;
				const corrupt = new RangeError('Invalid transaction log frame');
				Object.defineProperty(log, 'query', {
					configurable: true,
					value(options) {
						const read = query.call(log, options);
						if (!options?.until || !options.readUncommitted) return read;
						return {
							next() {
								throw corrupt;
							},
							close: () => read.close(),
						};
					},
				});
				assert.throws(unreturnedTail(), corrupt);
			} finally {
				if (log) delete log.query;
				registry.passYielded = registry.notifyScheduled = false;
			}
		});

		for (const during of ['a replay', 'a replay that ends inside a live transaction']) {
			it(`reports through below a transaction of this node still uncommitted after ${during}, which a resume then replays`, async () => {
				const T = freshTable();
				const startTime = Date.now();
				await delay(3);
				const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
				opened.push(opening);
				const registry = opening.subscriptions.tables.envs;
				const held = stageHeldTransaction((context) => T.put('late', { name: 'late' }, context));
				try {
					await held.isStaged;
					await delay(3);
					let first;
					if (during === 'a replay') {
						await T.put('early', { name: 'early' });
						first = await subscribe(T, { startTime });
					} else {
						registry.passYielded = registry.notifyScheduled = true;
						await writeTransaction(T, [0, 1, 2, 3, 4, 5, 6, 7]);
						const broadcast = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
						for (let read = 0; read < 4;) if (broadcast.next().value.tableId === T.tableId) read++;
						first = await subscribe(T, { startTime });
						registry.passYielded = registry.notifyScheduled = false;
						await T.put('next', { name: 'next' });
					}
					const replayed = () => first.events.find((event) => event.type === 'replayed');
					await waitFor(replayed);
					assert.ok(!first.events.some((event) => event.id === 'late'));
					first.subscription.end();
					held.release();
					await held.committed;
					const { through } = replayed();
					assert.ok(through >= startTime);
					const { events } = await subscribe(T, { startTime: through });
					assert.ok(
						events.some((event) => event.id === 'late'),
						`a resume from ${through} skipped the transaction: ${shape(events)}`
					);
				} finally {
					registry.passYielded = registry.notifyScheduled = false;
					held.release();
				}
			});
		}

		it("keeps through where a later transaction of this node can't be below it when a peer's clock is ahead", async () => {
			const T = freshTable();
			const startTime = Date.now();
			const peerId = getIdOfRemoteNode('whole-transactions-clock-ahead', T.auditStore);
			await applyFromOrigin(T, 'ahead', { name: 'ahead' }, peerId, Date.now() + 60_000);
			const first = await subscribe(T, { startTime });
			assert.deepEqual(shape(first.events), ['ahead', 'replayed']);
			first.subscription.end();
			await T.put('later', { name: 'later' });
			const { events } = await subscribe(T, { startTime: first.events[1].through });
			assert.deepEqual(shape(events).sort(), ['ahead', 'later', 'replayed']);
		});

		it('reads no unread tail for a replay that is still at its start', async () => {
			const T = freshTable();
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const range = opening.subscriptions.tables.envs.auditStore.subscriptionLogRange;
			const { unreturnedTail } = range;
			let readers = 0;
			range.unreturnedTail = (limit) => (readers++, unreturnedTail(limit));
			try {
				const startTime = Date.now() + 1_000;
				const { events } = await subscribe(T, { startTime });
				assert.deepEqual(events, [{ type: 'replayed', through: startTime }]);
				assert.strictEqual(readers, 0);
			} finally {
				range.unreturnedTail = unreturnedTail;
			}
		});

		it('reads no unread tail for an owed replayed that is still at its start', async () => {
			const database = ownDatabase();
			const Busy = freshTable(database);
			const Idle = freshTable(database);
			const startTime = Date.now();
			await delay(3);
			const opening = await Idle.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			const range = registry.auditStore.subscriptionLogRange;
			const { unreturnedTail } = range;
			let readers = 0;
			try {
				registry.passYielded = registry.notifyScheduled = true;
				await writeTransaction(Busy, [0, 1, 2, 3, 4, 5, 6, 7]);
				const broadcast = range[Symbol.iterator]();
				for (let read = 0; read < 4;) if (broadcast.next().value.tableId === Busy.tableId) read++;
				range.unreturnedTail = (limit) => (readers++, unreturnedTail(limit));
				const { events } = await subscribe(Idle, { startTime });
				assert.deepEqual(shape(events), [], 'precondition: replayed is owed');
				registry.passYielded = registry.notifyScheduled = false;
				await Idle.put('next', { name: 'next' });
				await waitFor(() => events.some((event) => event.type === 'replayed'));
				assert.strictEqual(events.find((event) => event.type === 'replayed').through, startTime);
				assert.strictEqual(readers, 0);
			} finally {
				range.unreturnedTail = unreturnedTail;
				registry.passYielded = registry.notifyScheduled = false;
			}
		});

		it('takes the position of each owed replayed after the listeners called before it', async () => {
			const T = freshTable();
			const startTime = Date.now();
			const lowKey = startTime + 1;
			await delay(3);
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			const range = registry.auditStore.subscriptionLogRange;
			const { unreturnedTail } = range;
			// as if another thread committed at lowKey while the second subscriber's end_txn listener ran
			let committed = false;
			let readers = 0;
			try {
				registry.passYielded = registry.notifyScheduled = true;
				await writeTransaction(T, [0, 1, 2, 3, 4, 5, 6, 7]);
				const broadcast = range[Symbol.iterator]();
				for (let read = 0; read < 4;) if (broadcast.next().value.tableId === T.tableId) read++;
				const first = await subscribe(T, { startTime });
				const second = await subscribe(T, {
					startTime,
					listener(event) {
						if (event.type === 'end_txn') committed = true;
					},
				});
				range.unreturnedTail = (limit) => {
					readers++;
					const lowestUnreturned = unreturnedTail(limit);
					return () => (committed ? lowKey : lowestUnreturned());
				};
				registry.passYielded = registry.notifyScheduled = false;
				await T.put('last', { name: 'last' });
				const replayed = ({ events }) => events.find((event) => event.type === 'replayed');
				await waitFor(() => replayed(first) && replayed(second));
				assert.ok(replayed(first).through > lowKey);
				assert.ok(replayed(second).through < lowKey, 'the commit made during its end_txn is above its position');
				assert.strictEqual(readers, 1, 'the tails were read afresh for each subscriber');
			} finally {
				range.unreturnedTail = unreturnedTail;
				registry.passYielded = registry.notifyScheduled = false;
			}
		});

		for (const during of ['a live transaction', 'the replay']) {
			it(`ends with an error, not a plain close, when a table's row rules change during ${during}`, async () => {
				const T = freshTable();
				const user = { username: 'acme:reader', id: 'reader', _identityProvider: true, role: {} };
				// opened on the resource, past the static entry point, so no recheck ends it first
				const target = new RequestTarget('/');
				target.isCollection = true;
				const open = async (request) => {
					const events = [];
					const resource = await T.getResource(target, { user }, { isCollection: true });
					const subscription = await resource.subscribe({
						isCollection: true,
						...request,
						listener(event) {
							events.push(event);
							if (event.id === 'changes rules') T.setRowAccess({ read: 'id==$user.id' });
						},
					});
					opened.push(subscription);
					return { events, subscription };
				};
				const startTime = Date.now() - 1;
				const ids = ['before', 'changes rules', 'after'];
				if (during === 'the replay') await writeTransaction(T, ids);
				const whole = await open({ wholeTransactions: true, startTime });
				// the first one's listener has changed them by now if it was replayed the rows
				if (during === 'the replay') T.setRowAccess(undefined);
				const plain = await open({ startTime, includeSuperseded: true, supportsTransactions: true });
				if (during !== 'the replay') await writeTransaction(T, ids);
				await waitFor(() => whole.subscription.closed && plain.subscription.closed);
				const delivered = during === 'the replay' ? [] : ['replayed'];
				assert.deepEqual(shape(whole.events), [...delivered, 'before', 'changes rules', 'error:409']);
				assert.strictEqual(whole.events.at(-1).code, 'ROW_ACCESS_RULES_CHANGED');
				assert.strictEqual(plain.subscription.closedWith, undefined, 'an ordinary subscription still just ends');
			});
		}

		it('replays two commits one log made at one key as part of its single batch, with no signal between them', async () => {
			const T = freshTable();
			const peer = getIdOfRemoteNode('whole-transactions-one-key-replayed', T.auditStore);
			const key = Date.now();
			await applyFromOrigin(T, 'first', { name: 'first' }, peer, key);
			await applyFromOrigin(T, 'second', { name: 'second' }, peer, key);
			const { events } = await subscribe(T, { startTime: key - 1 });
			await waitFor(() => events.at(-1)?.type === 'replayed');
			assert.deepEqual(shape(events), ['first', 'second', 'replayed']);
			assert.deepEqual(
				events.slice(0, 2).map((event) => event.localTime),
				[key, key]
			);
		});

		it('leaves a relocation out of a replay, as live delivery does', async () => {
			const T = freshTable();
			await T.put('moved', { name: 'moved' });
			const startTime = Date.now();
			await delay(2);
			const live = await subscribe(T, { startTime });
			const relocateIn = (context, alsoWrite) =>
				transaction(context, async () => {
					(await T.getResource('moved', context))._writeRelocate('moved', {});
					await alsoWrite?.();
				});
			const context = {};
			await relocateIn(context, () => T.put('written', { name: 'written' }, context));
			await relocateIn({});
			await T.put('after', { name: 'after' });
			await waitFor(() => live.events.some((event) => event.id === 'after') && live.events.at(-1).type === 'end_txn');
			const logged = [...T.auditStore.getRange({ start: startTime })].filter(({ tableId }) => tableId === T.tableId);
			assert.strictEqual(logged.filter(({ type }) => type === 'relocate').length, 2);
			assert.deepEqual(shape(live.events), ['replayed', 'written', 'end_txn', 'after', 'end_txn']);
			const { events } = await subscribe(T, { startTime });
			await waitFor(() => events.at(-1)?.type === 'replayed');
			assert.deepEqual(shape(events), ['written', 'after', 'replayed']);
		});

		for (const peerLogExists of [true, false]) {
			it(`returns an open transaction whole before a lower-key commit to ${peerLogExists ? 'another' : 'a new'} log made while it is read`, async () => {
				const T = freshTable();
				const peerId = getIdOfRemoteNode(`whole-transactions-interleave-${peerLogExists}`, T.auditStore);
				const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
				opened.push(opening);
				const registry = opening.subscriptions.tables.envs;
				const merge = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
				try {
					registry.passYielded = registry.notifyScheduled = true;
					if (peerLogExists) await applyFromOrigin(T, 'seed', { name: 'seed' }, peerId, Date.now() - 100_000);
					while (!merge.next().done);
					await writeTransaction(
						T,
						Array.from({ length: 600 }, (_, i) => i)
					);
					const first = merge.next().value;
					const lowKey = first.txnLogKey - 10_000;
					await applyFromOrigin(T, 'low', { name: 'low' }, peerId, lowKey);
					const keys = [first.txnLogKey];
					for (let result = merge.next(); !result.done; result = merge.next()) keys.push(result.value.txnLogKey);
					assert.deepStrictEqual(keys, [...Array(600).fill(first.txnLogKey), lowKey]);
				} finally {
					registry.passYielded = registry.notifyScheduled = false;
				}
			});
		}

		it('keeps through below a commit that waits behind one still in flight in its log', async () => {
			const T = freshTable();
			const RETRY_NOW = require('../rocksdbBindings.mts').rocksdbBindings().constants.RETRY_NOW_VALUE;
			const peerId = getIdOfRemoteNode('whole-transactions-watermark-peer', T.auditStore);
			const opening = await subscribe(T, { startTime: Date.now() });
			await T.put('blocker', { name: 'seed' });
			await waitFor(() => opening.events.some((event) => event.id === 'blocker'));
			const startTime = Date.now();
			let through;
			// outside the parked transaction's context, which these would otherwise join
			const outside = (callback) => contextStorage.exit(callback);
			await transaction({}, async (parked) => {
				await T.patch('blocker', { name: 'parked' });
				await parked.save(parked.writes.find((write) => write.key === 'blocker'));
				await transaction({}, () => T.patch('blocker', { name: 'competitor' }));
				// written to the log and not yet committed, so the committed-read watermark stops at it
				assert.strictEqual(await parked.transaction.commit(), RETRY_NOW);
				assert.strictEqual(parked.transaction.logWritten(), true);
				await transaction({}, () => T.put('behind', { name: 'behind' }));
				await applyFromOrigin(T, 'peer', { name: 'peer' }, peerId, Date.now() + 60_000);
				const { events } = await outside(() => subscribe(T, { startTime }));
				await waitFor(() => events.some((event) => event.type === 'replayed'));
				through = events.find((event) => event.type === 'replayed').through;
			});
			// the parked transaction committed on its retry, so what waited behind it can be read
			const resumed = await subscribe(T, { startTime: through });
			await waitFor(() => resumed.events.some((event) => event.type === 'replayed'));
			assert.ok(
				shape(resumed.events).includes('behind'),
				`a resume from ${through} misses it: ${shape(resumed.events)}`
			);
		});

		it('reports through no lower than its start, below a commit it was never to receive', async () => {
			const T = freshTable();
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			try {
				registry.passYielded = registry.notifyScheduled = true;
				await T.put('earlier', { name: 'earlier' });
				const earlierKey = T.primaryStore.getEntry('earlier').localTime;
				const startTime = earlierKey + 1;
				const { events } = await subscribe(T, { startTime });
				assert.deepEqual(shape(events), ['replayed']);
				assert.strictEqual(events[0].through, startTime);
			} finally {
				registry.passYielded = registry.notifyScheduled = false;
			}
		});

		it('calls the request listener with the subscription as this, and off() removes it', async () => {
			const T = freshTable();
			const receivers = [];
			const listener = function (event) {
				receivers.push([event.id, this]);
			};
			const subscription = await T.subscribe({
				isCollection: true,
				wholeTransactions: true,
				startTime: Date.now(),
				listener,
			});
			opened.push(subscription);
			await T.put('first', { name: 'first' });
			await waitFor(() => receivers.some(([id]) => id === 'first'));
			assert.ok(receivers.every(([, receiver]) => receiver === subscription));
			subscription.off('data', listener);
			assert.strictEqual(subscription.listenerCount('data'), 0);
		});

		it('keeps the range a pass reads when its last listener ends and opens another inside a transaction', async () => {
			const T = freshTable();
			const ids = Array.from({ length: 300 }, (_, i) => `row${i}`);
			let replacement;
			const first = await subscribe(T, {
				startTime: Date.now(),
				listener: (event) => {
					if (event.id !== 'row100' || replacement) return;
					first.subscription.end();
					replacement = subscribe(T, { startTime: Date.now() });
				},
			});
			await writeTransaction(T, ids);
			await waitFor(() => replacement);
			const { subscription, events } = await replacement;
			await T.put('after', { name: 'after' });
			await waitFor(() => subscription.closed || events.at(-1)?.type === 'end_txn');
			assert.deepEqual(shape(events), ['replayed', 'after', 'end_txn']);
		});

		it('ends a transaction a pass yielded at the end of, when the first progress subscriber registers in the yield', async () => {
			const T = freshTable();
			// the pass yields after 256 entries: these are all of them, so it yields at this transaction's end
			const ids = Array.from({ length: 256 }, (_, i) => `row${i}`);
			let progress;
			const { subscription, events } = await subscribe(T, {
				startTime: Date.now(),
				listener: (event) => {
					// ahead of the pass's continuation, which the yield schedules after this
					if (event.id === 'row255')
						setImmediate(() => (progress = T.subscribe({ isCollection: true, reportProgress: true })));
				},
			});
			const registry = subscription.subscriptions.tables.envs;
			try {
				registry.passYielded = registry.notifyScheduled = true;
				await writeTransaction(T, ids);
				await writeTransaction(T, ['after']);
			} finally {
				registry.passYielded = registry.notifyScheduled = false;
			}
			await T.put('later', { name: 'later' });
			await waitFor(() => subscription.closed || events.some((event) => event.id === 'later'));
			opened.push(await progress);
			const shaped = shape(events);
			assert.deepEqual(shaped.slice(shaped.indexOf('row255'), shaped.indexOf('after') + 2), [
				'row255',
				'end_txn',
				'after',
				'end_txn',
			]);
		});

		for (const progressFirst of [false, true])
			it(`ends one that opts in while a pass nothing watched is paused inside a transaction it then cannot finish${progressFirst ? ', after the first progress subscriber registers' : ''}`, async () => {
				const T = freshTable();
				let progress;
				// the pass yields after 256 entries, inside this transaction
				const ids = Array.from({ length: 300 }, (_, i) => `row${i}`);
				const startTime = Date.now() - 1;
				let opening;
				let range;
				const plain = await T.subscribe({
					isCollection: true,
					omitCurrent: true,
					listener: (event) => {
						// ahead of the pass's continuation, which the yield schedules after this
						if (event.id === 'row255')
							setImmediate(() => {
								if (progressFirst) progress = T.subscribe({ isCollection: true, reportProgress: true });
								opening = subscribe(T, { startTime });
								// the rest of the transaction, as when its log is removed
								range = registry.auditStore.subscriptionLogRange;
								range[Symbol.iterator] = () => ({ next: () => ({ done: true, value: undefined }) });
							});
					},
				});
				opened.push(plain);
				const registry = plain.subscriptions.tables.envs;
				try {
					registry.passYielded = registry.notifyScheduled = true;
					await writeTransaction(T, ids);
				} finally {
					registry.passYielded = registry.notifyScheduled = false;
				}
				try {
					await T.put('next', { name: 'next' });
					await waitFor(() => opening);
					const { subscription, events } = await opening;
					await waitFor(() => subscription.closed, 3000);
					assert.equal(shape(events).at(-1), 'error:410');
				} finally {
					if (range) delete range[Symbol.iterator];
					if (progress) opened.push(await progress);
				}
			});

		it('stays on the key walk its replay scopes by, rather than move to a pattern bucket', () => {
			const T = freshTable();
			const subscription = addSubscription(T, 'site/', () => {}, 0, { wholeTransactions: true });
			opened.push(subscription);
			subscription.includeDescendants = true;
			assert.equal(routeByIdPattern(subscription, 'site/+/temp'), false);
			assert.equal(subscription.subscriptions.key, 'site/');
		});

		it('holds no subscription once a pass that tracked no transaction drains, after a listener opts the first one in', async () => {
			const T = freshTable();
			let optedIn;
			const plain = await T.subscribe({
				isCollection: true,
				omitCurrent: true,
				listener: (event) => {
					if (event.id !== 'first' || optedIn) return;
					optedIn = addSubscription(T, null, () => {}, 0, { wholeTransactions: true });
					optedIn.includeDescendants = optedIn.supportsTransactions = true;
				},
			});
			opened.push(plain);
			const registry = plain.subscriptions.tables.envs;
			await writeTransaction(T, ['first', 'second']);
			// the pass that opted it in reads 'second' and drains in the same turn
			await waitFor(() => optedIn !== undefined);
			opened.push(optedIn);
			assert.equal(registry.txnRecipients.length, 0);
		});

		it('holds no ended subscription once a listener ends the last opt-in inside a transaction', async () => {
			const T = freshTable();
			const ids = Array.from({ length: 300 }, (_, i) => `row${i}`);
			const { subscription } = await subscribe(T, {
				startTime: Date.now(),
				listener: (event) => {
					if (event.id === 'row0') subscription.end();
				},
			});
			let seen = 0;
			const plain = await T.subscribe({ isCollection: true, omitCurrent: true, listener: () => seen++ });
			opened.push(plain);
			const registry = plain.subscriptions.tables.envs;
			await writeTransaction(T, ids);
			await waitFor(() => seen >= ids.length);
			assert.equal(registry.txnRecipients.length, 0);
		});

		it('delimits complete commits that two logs made at one key, in one pass', async () => {
			const T = freshTable();
			const firstPeer = getIdOfRemoteNode('whole-transactions-one-key-a', T.auditStore);
			const secondPeer = getIdOfRemoteNode('whole-transactions-one-key-b', T.auditStore);
			const { subscription, events } = await subscribe(T, { startTime: Date.now() });
			const registry = subscription.subscriptions.tables.envs;
			const key = Date.now() + 60_000;
			try {
				registry.passYielded = registry.notifyScheduled = true;
				await applyFromOrigin(T, 'first', { name: 'first' }, firstPeer, key);
				await applyFromOrigin(T, 'second', { name: 'second' }, secondPeer, key);
			} finally {
				registry.passYielded = registry.notifyScheduled = false;
			}
			await T.put('after', { name: 'after' });
			await waitFor(() => subscription.closed || events.filter((event) => event.type === 'end_txn').length === 3);
			const shaped = shape(events);
			assert.deepEqual(shaped.slice(shaped.indexOf('after'), shaped.indexOf('after') + 2), ['after', 'end_txn']);
			for (const id of ['first', 'second']) {
				const at = shaped.indexOf(id);
				assert.strictEqual(events[at].beginTxn, true, `${id} does not begin a transaction: ${shaped}`);
				assert.strictEqual(shaped[at + 1], 'end_txn', `${id} is not a transaction of its own: ${shaped}`);
			}
		});

		it('refuses with 410 rather than send replayed when it cannot read what the broadcast has not', async () => {
			const T = freshTable();
			const startTime = Date.now() - 1;
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			registry.passYielded = registry.notifyScheduled = true;
			// the range has read one, so it has a position in the log to read from, and left one
			await T.put('read', { name: 'read' });
			const broadcast = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
			while (!broadcast.next().done);
			await T.put('unread', { name: 'unread' });
			const restores = [];
			let failedReads = 0;
			for (const log of T.auditStore.logByName.values()) {
				const query = log.query;
				// only the read from a position, which is the read of what the broadcast has not returned
				Object.defineProperty(log, 'query', {
					configurable: true,
					writable: true,
					value(options) {
						if (options?.startPosition === undefined) return query.call(this, options);
						return {
							next() {
								failedReads++;
								throw new Error('injected read failure');
							},
							close() {},
						};
					},
				});
				restores.push(() => delete log.query);
			}
			try {
				const { subscription, events } = await subscribe(T, { startTime });
				await waitFor(() => subscription.closed);
				assert.deepEqual(shape(events), ['read', 'error:410']);
				assert.strictEqual(failedReads, 1);
			} finally {
				for (const restore of restores) restore();
				registry.passYielded = registry.notifyScheduled = false;
			}
		});

		it('delimits complete commits that one log made at one key, in one pass', async () => {
			const T = freshTable();
			const peer = getIdOfRemoteNode('whole-transactions-one-log-one-key', T.auditStore);
			const { subscription, events } = await subscribe(T, { startTime: Date.now() });
			const registry = subscription.subscriptions.tables.envs;
			const key = Date.now() + 60_000;
			try {
				registry.passYielded = registry.notifyScheduled = true;
				await applyFromOrigin(T, 'first', { name: 'first' }, peer, key);
				await applyFromOrigin(T, 'second', { name: 'second' }, peer, key);
			} finally {
				registry.passYielded = registry.notifyScheduled = false;
			}
			await T.put('after', { name: 'after' });
			await waitFor(() => subscription.closed || events.filter((event) => event.type === 'end_txn').length === 3);
			const shaped = shape(events);
			for (const id of ['first', 'second']) {
				const at = shaped.indexOf(id);
				assert.strictEqual(events[at].beginTxn, true, `${id} does not begin a transaction: ${shaped}`);
				assert.strictEqual(shaped[at + 1], 'end_txn', `${id} is not a transaction of its own: ${shaped}`);
			}
		});

		it('ends with 503 when another transaction it would be sent arrives before the rest of a split one', async () => {
			const T = freshTable();
			const peerId = getIdOfRemoteNode('whole-transactions-interrupt-peer', T.auditStore);
			const startTime = Date.now() - 1;
			const late = stageHeldTransaction(async (context) => {
				for (let i = 0; i < 8; i++) await T.put(i, { name: 'late' }, context);
			});
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			let restore;
			try {
				await late.isStaged;
				registry.passYielded = registry.notifyScheduled = true;
				await applyFromOrigin(T, 'peer', { name: 'peer' }, peerId, Date.now() + 60_000);
				const broadcast = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
				while (!broadcast.next().done);
				late.release();
				await late.committed;
				for (let read = 0; read < 4;) if (broadcast.next().value.tableId === T.tableId) read++;
				const { subscription, events } = await subscribe(T, { startTime });
				assert.deepEqual(shape(events), [0, 1, 2, 3, 'peer']);
				// the range merges by key and refreshes a log's next entry only once it returns it, so no write can sort
				// another transaction between the two parts: one is injected
				const between = startTime + 0.5;
				restore = injectEntry(registry.auditStore.subscriptionLogRange, {
					tableId: T.tableId,
					type: 'put',
					recordId: 'between',
					version: between,
					txnLogKey: between,
					endTxn: true,
					logName: 'another',
				});
				registry.passYielded = registry.notifyScheduled = false;
				await T.put('later', { name: 'later' });
				await waitFor(() => subscription.closed);
				assert.deepEqual(shape(events), [0, 1, 2, 3, 'peer', 'error:503']);
			} finally {
				restore?.();
				registry.passYielded = registry.notifyScheduled = false;
				late.release();
				await late.committed.catch(() => {});
			}
		});

		it('ends with 410, not 503, when an entry whose id cannot be read arrives before the rest of a split one', async () => {
			const T = freshTable();
			const peerId = getIdOfRemoteNode('whole-transactions-unreadable-peer', T.auditStore);
			const startTime = Date.now() - 1;
			const late = stageHeldTransaction(async (context) => {
				for (let i = 0; i < 8; i++) await T.put(i, { name: 'late' }, context);
			});
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			let restore;
			try {
				await late.isStaged;
				registry.passYielded = registry.notifyScheduled = true;
				await applyFromOrigin(T, 'peer', { name: 'peer' }, peerId, Date.now() + 60_000);
				const broadcast = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
				while (!broadcast.next().done);
				late.release();
				await late.committed;
				for (let read = 0; read < 4;) if (broadcast.next().value.tableId === T.tableId) read++;
				const { subscription, events } = await subscribe(T, { startTime });
				assert.deepEqual(shape(events), [0, 1, 2, 3, 'peer']);
				const between = startTime + 0.5;
				restore = injectEntry(registry.auditStore.subscriptionLogRange, {
					tableId: T.tableId,
					type: 'put',
					recordId: undefined,
					version: between,
					txnLogKey: between,
					endTxn: true,
					logName: 'another',
				});
				registry.passYielded = registry.notifyScheduled = false;
				await T.put('later', { name: 'later' });
				await waitFor(() => subscription.closed);
				assert.deepEqual(shape(events), [0, 1, 2, 3, 'peer', 'error:410']);
			} finally {
				restore?.();
				registry.passYielded = registry.notifyScheduled = false;
				late.release();
				await late.committed.catch(() => {});
			}
		});

		for (const [what, between] of [
			['a transaction it would not be sent', { type: 'put', recordId: 'q/between' }],
			['an eviction, which live delivery skips,', { type: 'evict', recordId: 'p/between' }],
		])
			it(`keeps a split handoff when ${what} arrives before the rest`, async () => {
				const T = freshTable();
				const peerId = getIdOfRemoteNode('whole-transactions-unrouted-peer', T.auditStore);
				const startTime = Date.now() - 1;
				const late = stageHeldTransaction(async (context) => {
					for (let i = 0; i < 8; i++) await T.put(`p/${i}`, { name: 'late' }, context);
				});
				const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
				opened.push(opening);
				const registry = opening.subscriptions.tables.envs;
				let restore;
				try {
					await late.isStaged;
					registry.passYielded = registry.notifyScheduled = true;
					await applyFromOrigin(T, 'peer', { name: 'peer' }, peerId, Date.now() + 60_000);
					const broadcast = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
					while (!broadcast.next().done);
					late.release();
					await late.committed;
					for (let read = 0; read < 4;) if (broadcast.next().value.tableId === T.tableId) read++;
					const { events } = await subscribe(T, { id: 'p/', startTime });
					assert.deepEqual(shape(events), ['p/0', 'p/1', 'p/2', 'p/3']);
					const key = startTime + 0.5;
					restore = injectEntry(registry.auditStore.subscriptionLogRange, {
						tableId: T.tableId,
						...between,
						version: key,
						txnLogKey: key,
						endTxn: true,
						logName: 'another',
					});
					registry.passYielded = registry.notifyScheduled = false;
					await T.put('p/later', { name: 'later' });
					await waitFor(() => events.some((event) => event.id === 'p/later') && events.at(-1).type === 'end_txn');
					assert.deepEqual(shape(events), [
						...['p/0', 'p/1', 'p/2', 'p/3', 'p/4', 'p/5', 'p/6', 'p/7'],
						'end_txn',
						'replayed',
						'p/later',
						'end_txn',
					]);
				} finally {
					restore?.();
					registry.passYielded = registry.notifyScheduled = false;
					late.release();
					await late.committed.catch(() => {});
				}
			});

		it('refuses a transaction a log removed while the replay was inside it', async () => {
			const T = freshTable();
			const startTime = Date.now() - 1;
			const late = stageHeldTransaction(async (context) => {
				for (let i = 0; i < 8; i++) await T.put(i, { name: 'late' }, context);
			});
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			const live = registry.auditStore.subscriptionLogRange;
			try {
				await late.isStaged;
				registry.passYielded = registry.notifyScheduled = true;
				const broadcast = live[Symbol.iterator]();
				while (!broadcast.next().done);
				late.release();
				await late.committed;
				for (let read = 0; read < 4;) if (broadcast.next().value.tableId === T.tableId) read++;
				const replay = T.auditStore.getRange({
					start: startTime,
					exclusiveStart: true,
					until: live,
					includeLogName: true,
					excludeLogs: [],
				});
				const reading = replay[Symbol.iterator]();
				let entry;
				do entry = reading.next();
				while (!entry.done && entry.value.logName === undefined);
				const logName = entry.value.logName;
				for (let read = 1; read < 4; read++) reading.next();
				assert.deepEqual(
					replay.openTransactions().map((open) => open.logName),
					[logName]
				);
				replay.removeLog(logName);
				assert.deepEqual(
					replay.openTransactions().map((open) => open.logName),
					[logName],
					'the removed log transaction is still open'
				);
			} finally {
				registry.passYielded = registry.notifyScheduled = false;
				late.release();
				await late.committed.catch(() => {});
			}
		});

		it('completes a split transaction whose rest is on another table, with no event of its own', async () => {
			const database = ownDatabase();
			const T = freshTable(database);
			const Other = freshTable(database);
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			const startTime = Date.now() - 1;
			try {
				registry.passYielded = registry.notifyScheduled = true;
				await transaction({}, async (context) => {
					for (const id of [0, 1]) await T.put(id, { name: 'mine' }, context);
					for (const id of [2, 3]) await Other.put(id, { name: 'other' }, context);
				});
				const broadcast = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
				for (let read = 0; read < 2;) if (broadcast.next().value.tableId === T.tableId) read++;
				const { events } = await subscribe(T, { startTime });
				assert.deepEqual(shape(events), [0, 1]);
				// no write: the hold stands in for a yielded pass, whose continuation a commit notification runs
				registry.passYielded = registry.notifyScheduled = false;
				registry.auditStore.rootStore.notify('committed');
				await waitFor(() => events.length >= 4, { message: () => JSON.stringify(shape(events)) });
				assert.deepEqual(shape(events), [0, 1, 'end_txn', 'replayed']);
			} finally {
				registry.passYielded = registry.notifyScheduled = false;
			}
		});

		it('orders a split transaction after a later transaction from another log: prefix, other, suffix, end_txn, replayed', async () => {
			const T = freshTable();
			const peerId = getIdOfRemoteNode('whole-transactions-peer', T.auditStore);
			const startTime = Date.now() - 1;
			const late = stageHeldTransaction(async (context) => {
				for (let i = 0; i < 8; i++) await T.put(i, { name: 'late' }, context);
			});
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			try {
				await late.isStaged;
				registry.passYielded = registry.notifyScheduled = true;
				await applyFromOrigin(T, 'peer', { name: 'peer' }, peerId, Date.now() + 60_000);
				const broadcast = registry.auditStore.subscriptionLogRange[Symbol.iterator]();
				while (!broadcast.next().done);
				late.release();
				await late.committed;
				for (let read = 0; read < 4;) if (broadcast.next().value.tableId === T.tableId) read++;
				const { events } = await subscribe(T, { startTime });
				assert.deepEqual(shape(events), [0, 1, 2, 3, 'peer']);
				registry.passYielded = registry.notifyScheduled = false;
				await T.put('later', { name: 'later' });
				await waitFor(() => events.some((event) => event.id === 'later'));
				await waitFor(() => events.at(-1).type === 'end_txn');
				assert.deepEqual(shape(events), [0, 1, 2, 3, 'peer', 4, 5, 6, 7, 'end_txn', 'replayed', 'later', 'end_txn']);
			} finally {
				registry.passYielded = registry.notifyScheduled = false;
				late.release();
				await late.committed.catch(() => {});
			}
		});

		it('refuses a transaction the bound tore rather than split', async () => {
			const T = freshTable();
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			const range = registry.auditStore.subscriptionLogRange;
			try {
				registry.passYielded = registry.notifyScheduled = true;
				const startTime = Date.now() - 1;
				await writeTransaction(T, [0, 1, 2, 3]);
				const broadcast = range[Symbol.iterator]();
				for (let read = 0; read < 2;) if (broadcast.next().value.tableId === T.tableId) read++;
				// the rest of the transaction is not where the broadcast reads next
				range.nextKeyOf = () => undefined;
				const { subscription, events } = await subscribe(T, { startTime });
				assert.deepEqual(shape(events), [0, 1, 'error:410']);
				assert.ok(subscription.closed);
			} finally {
				delete range.nextKeyOf;
				registry.passYielded = registry.notifyScheduled = false;
			}
		});

		it('keeps every completion signal after whole transactions while a bulk load commits across the resume', async () => {
			const T = freshTable();
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const startTime = Date.now() - 1;
			const ids = [];
			const write = (prefix, size) => {
				const batch = [];
				for (let i = 0; i < size; i++) batch.push(`${prefix}-${i}`);
				ids.push(...batch);
				return writeTransaction(T, batch);
			};
			// history long enough that the replay yields while the load commits; each load transaction is longer
			// than a broadcast pass reads before it yields
			for (let i = 0; i < 6; i++) await write(`before${i}`, 100);
			const subscribing = subscribe(T, { startTime });
			const load = [];
			for (let i = 0; i < 4; i++) load.push(write(`load${i}`, 400));
			const { events } = await subscribing;
			await Promise.all(load);
			await T.put('sentinel', { name: 'sentinel' });
			ids.push('sentinel');
			await waitFor(() => events.some((event) => event.id === 'sentinel'), { timeout: 20_000 });
			// the replay may itself read the sentinel, which then has no end_txn after it
			await waitFor(() => events.some((event) => event.type === 'replayed') && events.at(-1).id == null, {
				message: () => JSON.stringify(shape(events).slice(-8)),
			});
			assert.ok(!events.some((event) => event instanceof Error), String(events.find((e) => e instanceof Error)));
			assert.equal(events.filter((event) => event.type === 'replayed').length, 1);
			const delivered = events.filter((event) => event.id != null).map((event) => event.id);
			assert.equal(delivered.length, ids.length, 'a record was not delivered exactly once');
			assert.deepEqual(new Set(delivered), new Set(ids));
			const perTransaction = new Map();
			for (const event of events) {
				if (event.id != null) perTransaction.set(event.localTime, (perTransaction.get(event.localTime) ?? 0) + 1);
			}
			const seen = new Map();
			events.forEach((event, position) => {
				if (event.id != null) return void seen.set(event.localTime, (seen.get(event.localTime) ?? 0) + 1);
				for (const [key, count] of seen) {
					assert.equal(count, perTransaction.get(key), `${event.type} at ${position} followed part of ${key}`);
				}
			});
		});

		describe('failing closed', () => {
			async function liveSubscribers(T) {
				const optedOut = [];
				const out = await T.subscribe({
					isCollection: true,
					omitCurrent: true,
					supportsTransactions: true,
					listener: (event) => optedOut.push(event),
				});
				opened.push(out);
				const whole = await subscribe(T, { startTime: Date.now() });
				assert.deepEqual(shape(whole.events), ['replayed']);
				return { optedOut, whole, registry: whole.subscription.subscriptions.tables.envs };
			}

			it('ends on a broadcast iterator that throws, refuses new ones until the registry is idle, and leaves others as they were', async () => {
				const T = freshTable();
				const { optedOut, whole } = await liveSubscribers(T);
				const range = T.auditStore.subscriptionLogRange;
				range[Symbol.iterator] = () => ({
					next() {
						throw new Error('injected iterator failure');
					},
				});
				try {
					await T.put('unread', { name: 'unread' });
					await waitFor(() => whole.subscription.closed);
				} finally {
					delete range[Symbol.iterator];
				}
				assert.deepEqual(shape(whole.events), ['replayed', 'error:410']);
				await assert.rejects(T.subscribe({ isCollection: true, startTime: Date.now(), wholeTransactions: true }), {
					statusCode: 503,
				});
				await T.put('after', { name: 'after' });
				await waitFor(() => optedOut.at(-1)?.type === 'end_txn' && optedOut.some((event) => event.id === 'after'));
				assert.deepEqual(
					shape(optedOut).filter((id) => id !== 'end_txn'),
					['unread', 'after']
				);
				for (const subscription of opened.splice(0)) subscription.end();
				const again = await subscribe(T, { startTime: T.primaryStore.getEntry('after').localTime });
				assert.deepEqual(shape(again.events), ['replayed']);
			});

			it('ends when the broadcast iterator cannot be created', async () => {
				const T = freshTable();
				const { whole } = await liveSubscribers(T);
				const range = T.auditStore.subscriptionLogRange;
				range[Symbol.iterator] = () => {
					throw new Error('injected construction failure');
				};
				try {
					await T.put('unread', { name: 'unread' });
					await waitFor(() => whole.subscription.closed);
				} finally {
					delete range[Symbol.iterator];
				}
				assert.deepEqual(shape(whole.events), ['replayed', 'error:410']);
			});

			it('ends at the first entry read once a log fails, while an opted-out subscriber still delivers', async () => {
				const T = freshTable();
				const { optedOut, whole, registry } = await liveSubscribers(T);
				const range = T.auditStore.subscriptionLogRange;
				try {
					registry.notifyScheduled = true;
					await writeTransaction(T, ['a1', 'a2']);
					await writeTransaction(T, ['b1']);
					range.failedLogs.add('unreadable');
					registry.notifyScheduled = false;
					await writeTransaction(T, ['c1']);
					await waitFor(() => whole.subscription.closed && optedOut.at(-1)?.type === 'end_txn');
					await assert.rejects(T.subscribe({ isCollection: true, startTime: Date.now(), wholeTransactions: true }), {
						statusCode: 503,
					});
				} finally {
					range.failedLogs.delete('unreadable');
					registry.notifyScheduled = false;
				}
				// another log can still return entries after one fails, so none is routed to it once the failure is seen
				assert.deepEqual(shape(whole.events), ['replayed', 'error:410']);
				assert.deepEqual(shape(optedOut), ['a1', 'a2', 'b1', 'c1', 'end_txn']);
			});

			it('ends on a patch it would deliver whole that has no body of its own', async () => {
				const R = freshTable();
				const { events } = await subscribe(R, { startTime: Date.now() });
				await R.put('patched', { name: 'before' });
				await R.patch('patched', { name: 'after' });
				await waitFor(() => shape(events).filter((type) => type === 'end_txn').length === 2);
				assert.deepEqual(
					events.filter((event) => event.id === 'patched').map((event) => [event.type, event.value.name]),
					[
						['put', 'before'],
						['put', 'after'],
					]
				);

				const T = freshTable();
				const { optedOut, whole } = await liveSubscribers(T);
				const key = Date.now() + 60_000;
				const restore = injectEntry(T.auditStore.subscriptionLogRange, {
					type: 'patch',
					tableId: T.tableId,
					recordId: 'patched',
					version: key,
					txnLogKey: key,
					endTxn: true,
					// rebuilding the record passes over the missing body and returns what was there before
					getValue: () => ({ name: 'before' }),
					getBinaryValue: () => new Uint8Array(0),
				});
				try {
					await T.put('next', { name: 'next' });
					await waitFor(() => whole.subscription.closed && optedOut.some((event) => event.id === 'next'));
				} finally {
					restore();
				}
				assert.deepEqual(shape(whole.events), ['replayed', 'error:410']);
			});

			it('ends on an entry that could not be decoded, on one whose action could not be, and on one whose id could not be', async () => {
				for (const unreadable of [
					{ type: undefined, tableId: undefined },
					{ type: undefined, recordId: 'unknown-action' },
					{ type: 'put' },
				]) {
					const T = freshTable();
					const { optedOut, whole } = await liveSubscribers(T);
					const key = Date.now() - 1000;
					const restore = injectEntry(T.auditStore.subscriptionLogRange, {
						tableId: T.tableId,
						recordId: undefined,
						version: key,
						txnLogKey: key,
						endTxn: true,
						...unreadable,
					});
					try {
						await T.put('after', { name: 'after' });
						await waitFor(() => whole.subscription.closed && optedOut.some((event) => event.id === 'after'));
					} finally {
						restore();
					}
					assert.deepEqual(shape(whole.events), ['replayed', 'error:410'], JSON.stringify(unreadable));
				}
			});

			it("ends when a commit that did not end is followed by another log's commit at the same key", async () => {
				for (const firstEnds of [false, true]) {
					const database = ownDatabase();
					const T = freshTable(database);
					const other = freshTable(database);
					const { optedOut, whole } = await liveSubscribers(T);
					const key = Date.now() - 1000;
					const commit = (logName, endTxn) => ({
						tableId: other.tableId,
						type: 'put',
						recordId: `from-${logName}`,
						version: key,
						txnLogKey: key,
						endTxn,
						logName,
					});
					const restore = injectEntry(T.auditStore.subscriptionLogRange, commit('a', firstEnds), commit('b', true));
					try {
						await T.put('after', { name: 'after' });
						await waitFor(() => optedOut.some((event) => event.id === 'after'));
						if (!firstEnds) await waitFor(() => whole.subscription.closed);
					} finally {
						restore();
					}
					assert.deepEqual(
						shape(whole.events),
						firstEnds ? ['replayed', 'after', 'end_txn'] : ['replayed', 'error:410'],
						`first commit ${firstEnds ? 'ended' : 'did not end'}`
					);
				}
			});

			it("names each entry's log on the shared range only while a wholeTransactions subscription is open", async () => {
				const T = freshTable();
				const options = () => T.auditStore.subscriptionLogRangeOptions;
				const out = await T.subscribe({ isCollection: true, omitCurrent: true, listener() {} });
				opened.push(out);
				assert.strictEqual(options().includeLogName, false);
				const whole = await subscribe(T, { startTime: Date.now() });
				assert.strictEqual(options().includeLogName, 'range');
				await T.put('named', { name: 'named' });
				await waitFor(() => whole.events.some((event) => event.id === 'named'));
				assert.strictEqual(T.auditStore.subscriptionLogRange.lastReturned.logName, 'local');
				whole.subscription.end();
				assert.strictEqual(options().includeLogName, false);
				// so one that opts in later in the same pass reads no log from before
				assert.strictEqual(T.auditStore.subscriptionLogRange.lastReturned.logName, undefined);
			});

			it('does not judge a new range by a transaction a paused pass left open in the range it replaced', async () => {
				const T = freshTable();
				const first = await subscribe(T, { startTime: Date.now() });
				const registry = first.subscription.subscriptions.tables.envs;
				// what a pass that yielded inside a transaction leaves for its continuation
				registry.pendingProgressKey = Date.now() - 1000;
				registry.pendingProgressEndTxn = false;
				first.subscription.end();
				assert.equal(registry.activeCount, 0);
				const second = await subscribe(T, { startTime: Date.now() });
				await T.put('after', { name: 'after' });
				await waitFor(() => second.subscription.closed || second.events.at(-1)?.type === 'end_txn');
				assert.deepEqual(shape(second.events), ['replayed', 'after', 'end_txn']);
			});

			it('ends every subscription on a shared failure, also when one of them throws on the error', async () => {
				const T = freshTable();
				const throwing = await subscribe(T, {
					startTime: Date.now(),
					listener: (event) => {
						if (event instanceof Error) throw new Error('listener failed on the error');
					},
				});
				const { whole } = await liveSubscribers(T);
				const key = Date.now() - 1000;
				const restore = injectEntry(T.auditStore.subscriptionLogRange, { version: key, txnLogKey: key, endTxn: true });
				try {
					await T.put('after', { name: 'after' });
					await waitFor(() => throwing.subscription.closed && whole.subscription.closed);
				} finally {
					restore();
				}
				assert.deepEqual(shape(throwing.events), ['replayed', 'error:410']);
				assert.deepEqual(shape(whole.events), ['replayed', 'error:410']);
			});

			for (const Thrown of [Error, ResumeHistoryUnavailableError])
				it(`ends with a generic error when its listener throws ${Thrown.name}, sending nothing more`, async () => {
					const T = freshTable();
					const { subscription, events } = await subscribe(T, {
						startTime: Date.now(),
						listener: (event) => {
							if (event.id === 'boom') throw new Thrown('an internal detail');
						},
					});
					await writeTransaction(T, ['boom', 'next']);
					await waitFor(() => subscription.closed);
					await T.put('after', { name: 'after' });
					assert.deepEqual(shape(events), ['replayed', 'boom', 'error:500']);
					const failure = events.at(-1);
					assert.ok(!failure.message.includes('internal detail'));
					assert.equal(failure.cause, undefined, 'the original would reach a peer that encodes cause');
				});

			it('ends on a live reload marker', async () => {
				const T = freshTable();
				const { whole } = await liveSubscribers(T);
				// above the subscription's start, which gates a reload as it does a record
				const key = Date.now() + 60_000;
				const restore = injectEntry(T.auditStore.subscriptionLogRange, {
					type: 'reload',
					tableId: T.tableId,
					recordId: null,
					version: key,
					txnLogKey: key,
					endTxn: true,
				});
				try {
					await T.put('after', { name: 'after' });
					await waitFor(() => whole.subscription.closed);
				} finally {
					restore();
				}
				assert.deepEqual(shape(whole.events), ['replayed', 'error:410']);
			});

			it('ends on a record whose body could not be decoded, live or replayed, rather than delivering it as null', async () => {
				const undecodable = (T, key, logName) => ({
					type: 'put',
					tableId: T.tableId,
					recordId: 'garbled',
					version: key,
					txnLogKey: key,
					endTxn: true,
					logName,
					// a two-element array with one element
					getValue: (store) => store.decoder.decode(Buffer.from([0x92, 0xc0]), { noMetadata: true }),
				});
				const T = freshTable();
				const { optedOut, whole } = await liveSubscribers(T);
				const restore = injectEntry(T.auditStore.subscriptionLogRange, undecodable(T, Date.now() + 60_000));
				try {
					await T.put('after', { name: 'after' });
					await waitFor(() => whole.subscription.closed && optedOut.some((event) => event.id === 'after'), {
						message: () => JSON.stringify([shape(whole.events), shape(optedOut)]),
					});
				} finally {
					restore();
				}
				assert.deepEqual(shape(whole.events), ['replayed', 'error:410']);

				const R = freshTable();
				const startTime = Date.now() - 1;
				await R.put('before', { name: 'before' });
				const auditStore = R.auditStore;
				const getRange = auditStore.getRange;
				auditStore.getRange = function (options) {
					const range = getRange.call(this, options);
					if (options?.includeLogName) injectEntry(range, undecodable(R, Date.now() - 1000, 'injected'));
					return range;
				};
				try {
					const { subscription, events } = await subscribe(R, { startTime });
					await waitFor(() => subscription.closed);
					assert.deepEqual(shape(events), ['error:410']);
				} finally {
					delete auditStore.getRange;
				}
			});

			it('ends with a generic error when its listener throws during the replay', async () => {
				const T = freshTable();
				const startTime = Date.now() - 1;
				await T.put('replayed-record', { name: 'replayed-record' });
				const { subscription, events } = await subscribe(T, {
					startTime,
					listener: (event) => {
						if (event.id === 'replayed-record') throw new Error('an internal detail');
					},
				});
				await waitFor(() => subscription.closed);
				assert.deepEqual(shape(events), ['replayed-record', 'error:500']);
				assert.ok(!events.at(-1).message.includes('internal detail'));
			});

			it('ends on a put that advertises a record but has none, rather than delivering it bodyless', async () => {
				const T = freshTable();
				const { optedOut, whole } = await liveSubscribers(T);
				const key = Date.now() + 60_000;
				const restore = injectEntry(T.auditStore.subscriptionLogRange, {
					type: 'put',
					tableId: T.tableId,
					recordId: 'bodyless',
					version: key,
					txnLogKey: key,
					endTxn: true,
					getValue: () => undefined,
				});
				try {
					await T.put('after', { name: 'after' });
					await waitFor(() => whole.subscription.closed && optedOut.some((event) => event.id === 'after'));
				} finally {
					restore();
				}
				assert.deepEqual(shape(whole.events), ['replayed', 'error:410']);
			});

			it('ends on a message that advertises a body but has none, after delivering one that has', async () => {
				const T = freshTable();
				const { optedOut, whole } = await liveSubscribers(T);
				await T.publish('note', { name: 'note' });
				await waitFor(
					() => whole.events.some((event) => event.id === 'note') && whole.events.at(-1).type === 'end_txn'
				);
				const key = Date.now() + 60_000;
				const restore = injectEntry(T.auditStore.subscriptionLogRange, {
					type: 'message',
					tableId: T.tableId,
					recordId: 'bodyless',
					version: key,
					txnLogKey: key,
					endTxn: true,
					getValue: () => undefined,
					getBinaryValue: () => Buffer.alloc(0),
				});
				try {
					await T.put('after', { name: 'after' });
					await waitFor(() => whole.subscription.closed && optedOut.some((event) => event.id === 'after'));
				} finally {
					restore();
				}
				assert.deepEqual(shape(whole.events), ['replayed', 'note', 'end_txn', 'error:410']);
			});

			it('ends with one 410 when the replay cannot read the log, also when its listener rejects synchronously on it', async () => {
				const rejecting = { then: (_resolve, reject) => reject(new Error('an internal detail')) };
				const cases = [
					[undefined, new Error('injected read failure'), false],
					[(event) => (event instanceof Error ? rejecting : undefined), new Error('injected read failure'), false],
					// thrown opening the read rather than by a pull
					[undefined, new ClientError('an internal detail', 418), true],
				];
				for (const [listener, thrown, opening] of cases) {
					const T = freshTable();
					const startTime = Date.now() - 1;
					await T.put('before', { name: 'before' });
					const auditStore = T.auditStore;
					const getRange = auditStore.getRange;
					auditStore.getRange = function (options) {
						const range = getRange.call(this, options);
						if (options?.includeLogName)
							range[Symbol.iterator] = () => {
								if (opening) throw thrown;
								return {
									next() {
										throw thrown;
									},
								};
							};
						return range;
					};
					try {
						const { subscription, events } = await subscribe(T, { startTime, listener });
						await waitFor(() => subscription.closed);
						await new Promise(setImmediate);
						assert.deepEqual(shape(events), ['error:410']);
						assert.ok(!events[0].message.includes('internal detail'));
					} finally {
						delete auditStore.getRange;
					}
				}
			});

			it('ends at once when its listener throws on replayed, leaving the resume unverified', async () => {
				const T = freshTable();
				const { subscription, events } = await subscribe(T, {
					startTime: Date.now(),
					databaseGeneration: getDatabaseGeneration(T.auditStore).id,
					listener: (event) => {
						if (event.type === 'replayed') throw new Error('an internal detail');
					},
				});
				assert.ok(subscription.closed);
				assert.deepEqual(shape(events), ['replayed', 'error:500']);
				assert.strictEqual(await subscription.resumeVerified, false);
			});

			it('ends with a generic error when its event filter throws, whatever it throws', async () => {
				for (const thrown of [new Error('an internal detail'), new ClientError('an internal detail', 418), undefined]) {
					const T = freshTable();
					const { subscription, events } = await subscribe(T, {
						startTime: Date.now(),
						eventFilter: (event) => {
							if (event.id === 'boom') throw thrown;
							return true;
						},
					});
					await T.put('boom', { name: 'boom' });
					await waitFor(() => subscription.closed);
					await T.put('after', { name: 'after' });
					await new Promise(setImmediate);
					assert.deepEqual(shape(events), ['replayed', 'error:500']);
					assert.ok(!events.at(-1).message.includes('internal detail'));
				}
			});

			it('ends with a generic error when its async listener rejects', async () => {
				const T = freshTable();
				const { subscription, events } = await subscribe(T, {
					startTime: Date.now(),
					listener: async (event) => {
						if (event.id === 'boom') throw new Error('an internal detail');
					},
				});
				await T.put('boom', { name: 'boom' });
				await waitFor(() => subscription.closed);
				await T.put('after', { name: 'after' });
				assert.equal(shape(events).at(-1), 'error:500');
				assert.ok(!events.some((event) => event.id === 'after'));
				assert.ok(!events.at(-1).message.includes('internal detail'));
			});

			it('ends once when its listener returns a thenable that rejects synchronously, also on the error', async () => {
				const T = freshTable();
				const rejecting = { then: (_resolve, reject) => reject(new Error('an internal detail')) };
				const { subscription, events } = await subscribe(T, {
					startTime: Date.now(),
					listener: (event) => (event.id === 'boom' || event instanceof Error ? rejecting : undefined),
				});
				await T.put('boom', { name: 'boom' });
				await waitFor(() => subscription.closed);
				await T.put('after', { name: 'after' });
				await new Promise(setImmediate);
				assert.deepEqual(shape(events), ['replayed', 'boom', 'error:500']);
			});

			it('refuses a new one with 503 when the registration drain meets a read failure and ends quietly', async () => {
				const T = freshTable();
				const { whole, registry } = await liveSubscribers(T);
				const range = T.auditStore.subscriptionLogRange;
				try {
					registry.notifyScheduled = true;
					await T.put('unread', { name: 'unread' });
					range[Symbol.iterator] = () => ({
						next() {
							throw new Error('injected iterator failure');
						},
					});
					await assert.rejects(T.subscribe({ isCollection: true, startTime: Date.now(), wholeTransactions: true }), {
						statusCode: 503,
					});
				} finally {
					delete range[Symbol.iterator];
					registry.notifyScheduled = false;
				}
				assert.deepEqual(shape(whole.events), ['replayed', 'error:410']);
			});

			it('refuses a new one with 503 when the registration drain finds the broadcast unreadable', async () => {
				const T = freshTable();
				const { whole, registry } = await liveSubscribers(T);
				const range = T.auditStore.subscriptionLogRange;
				try {
					registry.notifyScheduled = true;
					await T.put('unread', { name: 'unread' });
					range[Symbol.iterator] = () => {
						throw new Error('injected construction failure');
					};
					await assert.rejects(T.subscribe({ isCollection: true, startTime: Date.now(), wholeTransactions: true }), {
						statusCode: 503,
					});
				} finally {
					delete range[Symbol.iterator];
					registry.notifyScheduled = false;
				}
				assert.deepEqual(shape(whole.events), ['replayed', 'error:410']);
			});
		});

		it('ends each live transaction with its own end_txn, also when one pass reads several', async () => {
			const T = freshTable();
			const { subscription, events } = await subscribe(T, { startTime: Date.now() });
			const registry = subscription.subscriptions.tables.envs;
			try {
				registry.notifyScheduled = true;
				await writeTransaction(T, ['a1', 'a2']);
				await writeTransaction(T, ['b1']);
			} finally {
				registry.notifyScheduled = false;
			}
			await writeTransaction(T, ['c1', 'c2']);
			await waitFor(() => events.some((event) => event.id === 'c2') && events.at(-1).type === 'end_txn');
			assert.deepEqual(shape(events), ['replayed', 'a1', 'a2', 'end_txn', 'b1', 'end_txn', 'c1', 'c2', 'end_txn']);
			assert.deepEqual(
				events.filter((event) => event.beginTxn && event.id != null).map((event) => event.id),
				['a1', 'b1', 'c1']
			);
		});

		it('begins a later commit from another log at an ended transaction key as a transaction of its own', async () => {
			const T = freshTable();
			const peerId = getIdOfRemoteNode('whole-transactions-same-key', T.auditStore);
			const { events } = await subscribe(T, { startTime: Date.now() });
			await T.put('first', { name: 'first' });
			await waitFor(() => events.at(-1).type === 'end_txn');
			const key = events.find((event) => event.id === 'first').localTime;
			await applyFromOrigin(T, 'late', { name: 'late' }, peerId, key);
			await waitFor(() => events.some((event) => event.id === 'late') && events.at(-1).type === 'end_txn');
			assert.deepEqual(shape(events), ['replayed', 'first', 'end_txn', 'late', 'end_txn']);
			assert.strictEqual(events.find((event) => event.id === 'late').localTime, key);
			assert.strictEqual(events.find((event) => event.id === 'late').beginTxn, true);
		});

		it('takes a subscription opened from a listener during a progress-tracking pass whole', async () => {
			const T = freshTable();
			const progress = await T.subscribe({ isCollection: true, omitCurrent: true, reportProgress: true });
			opened.push(progress);
			let opening;
			const out = await T.subscribe({
				isCollection: true,
				omitCurrent: true,
				listener: (event) => {
					if (event.id === 'trigger') opening ??= subscribe(T, { startTime: Date.now() - 1 });
				},
			});
			opened.push(out);
			await writeTransaction(T, ['trigger', 'second']);
			await waitFor(() => opening);
			const { subscription, events } = await opening;
			await T.put('after', { name: 'after' });
			await waitFor(() => events.some((event) => event.id === 'after') && events.at(-1).type === 'end_txn');
			assert.ok(!subscription.closed);
			assert.ok(!events.some((event) => event instanceof Error), String(events.find((e) => e instanceof Error)));
			assert.equal(events.filter((event) => event.type === 'replayed').length, 1);
		});

		it('takes only true as the opt-in', async () => {
			const T = freshTable();
			await T.put('a', { name: 'a' });
			const events = [];
			const subscription = await T.subscribe({
				isCollection: true,
				startTime: Date.now() - 60_000,
				wholeTransactions: 'true',
				listener: (event) => events.push(event),
			});
			opened.push(subscription);
			await waitFor(() => events.some((event) => event.id === 'a'));
			assert.notEqual(subscription.wholeTransactions, true);
			assert.ok(!events.some((event) => event.type === 'replayed'));
			const registry = subscription.subscriptions.tables.envs;
			assert.ok(!registry.wholeTransactionSubscriptions?.has(subscription));
		});

		it('delivers a write once to a subscription whose replayed listener subscribes again', async () => {
			const T = freshTable();
			const opening = await T.subscribe({ isCollection: true, omitCurrent: true });
			opened.push(opening);
			const registry = opening.subscriptions.tables.envs;
			let again;
			try {
				// committed, but no pass reads it before the registration that follows replayed, so the replay,
				// bounded by the broadcast, does not either
				const startTime = Date.now() - 1;
				registry.passYielded = registry.notifyScheduled = true;
				await T.put('pending', { name: 'pending' });
				const { events } = await subscribe(T, {
					startTime,
					listener: (event) => {
						if (event.type !== 'replayed') return;
						// this registration drains the log, handing the pending write to the subscription being replayed
						registry.passYielded = false;
						again ??= T.subscribe({ isCollection: true, omitCurrent: true });
					},
				});
				opened.push(await again);
				registry.passYielded = registry.notifyScheduled = false;
				await T.put('sentinel', { name: 'sentinel' });
				await waitFor(() => events.some((event) => event.id === 'sentinel'));
				const ids = shape(events).filter((id) => id !== 'end_txn');
				assert.deepEqual(ids, ['replayed', 'pending', 'sentinel']);
			} finally {
				registry.passYielded = registry.notifyScheduled = false;
			}
		});
	});

	describe('fenceWholeTransactions', () => {
		function stubbed(nextKey) {
			const registry = {
				pendingTxnSubscribers: null,
				notifyScheduled: true,
				auditStore: { subscriptionLogRange: { failedLogs: new Set(), nextKeyOf: () => nextKey } },
			};
			const subscription = { subscriptions: { tables: { envs: registry } }, txnInProgress: 3 };
			registry.pendingTxnSubscribers = [subscription];
			return { registry, subscription };
		}
		const replayed = () => {};

		it('hands nothing off with no open transaction, clearing a dropped enrollment', () => {
			const { registry, subscription } = stubbed(5);
			assert.equal(fenceWholeTransactions(subscription, [], replayed), false);
			assert.equal(subscription.txnInProgress, null);
			assert.deepEqual(registry.pendingTxnSubscribers, []);
			assert.equal(registry.owedReplays, undefined);
		});

		it('owes replayed past a split transaction whose rest the broadcast reads next', () => {
			const { registry, subscription } = stubbed(5);
			assert.equal(fenceWholeTransactions(subscription, [{ logName: 'a', key: 5 }], replayed), true);
			assert.equal(subscription.txnInProgress, 5);
			assert.deepEqual(registry.pendingTxnSubscribers, []);
			assert.equal(registry.owedReplays.get(subscription).key, 5);
		});

		it('refuses a torn transaction, two open at different keys, a tie, and a failed range', () => {
			assert.throws(() => fenceWholeTransactions(stubbed(6).subscription, [{ logName: 'a', key: 5 }], replayed), {
				statusCode: 410,
			});
			const open = (keys) => keys.map((key, i) => ({ logName: `log${i}`, key }));
			assert.throws(() => fenceWholeTransactions(stubbed(5).subscription, open([5, 7]), replayed), {
				statusCode: 410,
			});
			assert.throws(() => fenceWholeTransactions(stubbed(5).subscription, open([5, 5]), replayed), {
				statusCode: 503,
			});
			const failed = stubbed(5);
			failed.registry.auditStore.subscriptionLogRange.failedLogs.add('unreadable');
			assert.throws(() => fenceWholeTransactions(failed.subscription, [], replayed), { statusCode: 410 });
		});
	});
});
