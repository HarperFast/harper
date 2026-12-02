const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { getDatabaseGeneration } = require('#src/resources/auditStore');
const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const { TransactionLogGapError } = require('@harperfast/rocksdb-js');
const {
	ARRIVED_AFTER_SAVE,
	LOG_BEFORE,
	LOG_CURSORS,
	LOG_NAME,
	LOG_START,
	comparePositions,
	processRun,
} = require('#src/resources/subscriptionCheckpoint');
const { getThisNodeName } = require('#src/server/nodeName');
const { transaction } = require('#src/resources/transaction');
const { addSubscription } = require('#src/resources/transactionBroadcast');
const { waitFor } = require('../waitFor');

const isRocksDB = process.env.HARPER_STORAGE_ENGINE !== 'lmdb';

let sequence = 0;
/** A table in a database of its own, so its transaction logs hold only what the test writes. */
function tableInOwnDatabase() {
	const name = `LogCursors${++sequence}`;
	return table({
		table: name,
		database: `log_cursors_${name}`,
		audit: true,
		attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
	});
}

function collector() {
	const events = [];
	const listener = (event) => events.push(event);
	listener.events = events;
	listener.values = () => events.map((event) => event.value?.value).filter((value) => value !== undefined);
	return listener;
}

/** Applies a publish as replication does: logged in the origin's log under the origin's key, whenever it arrives. */
function applyFromOrigin(T, nodeId, logKey, id) {
	const context = { source: {}, sourceApply: true, timestamp: logKey };
	return transaction(context, async () => {
		const resource = await T.getResource(id, context);
		resource._writePublish(id, { value: id }, { isNotification: true, nodeId, version: logKey });
	});
}

/** One transaction from the peer of more entries than a key lookup could scan past. */
async function manyEntries(T, peer, key) {
	const context = { source: {}, sourceApply: true, timestamp: key };
	await transaction(context, async () => {
		const resource = await T.getResource('bulk', context);
		for (let index = 0; index < 65_540; index++)
			resource._writePublish('bulk', { value: 'bulk' }, { isNotification: true, nodeId: peer, version: key });
	});
}

/** Every entry of a log in the order it was appended, with the log's position before and after it. */
function entriesOf(log) {
	const iterator = log.query({ start: 0 });
	const entries = [];
	let before = iterator.position;
	for (let next = iterator.next(); !next.done; next = iterator.next()) {
		const after = iterator.position;
		entries.push({ key: next.value.timestamp, before, after });
		before = after;
	}
	return entries;
}

/** A table with a peer whose log holds `keys`, appended in that order, each entry valued by its key's offset. */
async function peerLog(offsets) {
	const T = tableInOwnDatabase();
	const peerName = `peer-${sequence}`;
	const peer = getIdOfRemoteNode(peerName, T.auditStore);
	const base = Date.now();
	for (const offset of offsets) await applyFromOrigin(T, peer, base + offset, `k${offset}`);
	const store = T.auditStore;
	store.loadLogs();
	const log = store.logByName.get(peerName);
	return { T, store, peer, peerName, base, log, ...positionsIn(log, base) };
}

/** Positions in a log by the key offset of the entry they follow, and the reverse. */
function positionsIn(log, base) {
	const after = (offset) => entriesOf(log).find((entry) => entry.key === base + offset).after;
	const start = () => entriesOf(log)[0].before;
	// the offset of the entry a position follows; 0 for the log's start
	const follows = (position) => {
		const entry = entriesOf(log).find((entry) => comparePositions(entry.after, position) === 0);
		return entry ? entry.key - base : 0;
	};
	return { after, start, follows };
}

/**
 * Stands in for a log whose file holding any saved position was purged: a read from a position reports the gap, or
 * with `refused` the log will not open at the position at all.
 */
function purged(T, logName, refused) {
	const store = T.auditStore;
	const log = store.logByName.get(logName);
	const index = store.nodeLogs.indexOf(log);
	const gap = (position) => ({
		position,
		next() {
			throw new TransactionLogGapError(position.sequence, position.sequence + 1, 1);
		},
		close() {},
	});
	// a native log takes no property of its own, so the store's entry for it is stood in for
	const reporting = {
		name: log.name,
		query: (options) => {
			if (!options.startPosition) return log.query(options);
			if (refused) throw new TypeError('Invalid start position');
			return gap(options.startPosition);
		},
		getStats: () => log.getStats(),
	};
	store.logByName.set(logName, reporting);
	store.nodeLogs[index] = reporting;
	return () => {
		store.logByName.set(logName, log);
		store.nodeLogs[index] = log;
	};
}

describe('Subscription positions per transaction log (harper#3790)', function () {
	if (!isRocksDB) return;
	this.timeout(60_000);
	before(setupTestDBPath);

	describe('a range that tracks its position in each log', () => {
		it('starts where each log ends when it stands there, then follows what it returns', async () => {
			const { T, store, peer, peerName, base, log, after } = await peerLog([10, 50, 40]);
			const range = store.getRange({ peekAhead: true });
			const iterator = range[Symbol.iterator]();
			assert.strictEqual(iterator.next().done, true);
			range.trackPositions(true);
			assert.deepStrictEqual(range.logPositions().get(peerName), after(40), 'the last one appended');
			assert.deepStrictEqual(range.logPositions().get(peerName), log.getStats().lastCommittedPosition);
			await applyFromOrigin(T, peer, base + 20, 'k20');
			await applyFromOrigin(T, peer, base + 70, 'k70');
			const first = iterator.next().value;
			assert.deepStrictEqual(
				[first.txnLogKey, range.lastLogName(), range.lastPositionBefore()],
				[base + 20, peerName, after(40)]
			);
			assert.deepStrictEqual(range.logPositions().get(peerName), after(20));
			assert.strictEqual(iterator.next().value.txnLogKey, base + 70);
			assert.deepStrictEqual(range.lastPositionBefore(), after(20));
			assert.deepStrictEqual(range.logPositions().get(peerName), after(70));
		});

		it('starts before an entry the range has not returned yet', async () => {
			const { T, store, peer, peerName, base, after } = await peerLog([10, 30]);
			const range = store.getRange({ peekAhead: true });
			const iterator = range[Symbol.iterator]();
			assert.strictEqual(iterator.next().done, true);
			await applyFromOrigin(T, peer, base + 20, 'k20');
			await applyFromOrigin(T, peer, base + 40, 'k40');
			range.trackPositions(true);
			assert.deepStrictEqual(
				range.logPositions().get(peerName),
				after(30),
				'before the late entry it has yet to return'
			);
			assert.strictEqual(iterator.next().value.txnLogKey, base + 20);
			assert.deepStrictEqual(range.lastPositionBefore(), after(30));
		});

		it('reads a log that appears later from its start', async () => {
			const { T, store } = await peerLog([10]);
			const range = store.getRange({ peekAhead: true });
			const iterator = range[Symbol.iterator]();
			assert.strictEqual(iterator.next().done, true);
			range.trackPositions(true);
			const joinedName = `joined-${sequence}`;
			const key = Date.now() + 5;
			await applyFromOrigin(T, getIdOfRemoteNode(joinedName, T.auditStore), key, 'joined');
			const [joined] = entriesOf(store.logByName.get(joinedName));
			assert.deepStrictEqual(range.logPositions().get(joinedName), joined.before);
			assert.strictEqual(iterator.next().value.txnLogKey, key);
			assert.deepStrictEqual([range.lastLogName(), range.lastPositionBefore()], [joinedName, joined.before]);
			assert.deepStrictEqual(range.logPositions().get(joinedName), joined.after);
		});

		it('tracks nothing until asked, and stops when told', async () => {
			const { T, store, peer, base } = await peerLog([10]);
			const range = store.getRange({ peekAhead: true });
			const iterator = range[Symbol.iterator]();
			iterator.next();
			await applyFromOrigin(T, peer, base + 20, 'k20');
			iterator.next();
			assert.strictEqual(range.lastLogName(), undefined);
			range.trackPositions(true);
			range.trackPositions(false);
			await applyFromOrigin(T, peer, base + 30, 'k30');
			iterator.next();
			assert.strictEqual(range.lastLogName(), undefined);
		});

		it('reads each log from its position in arrival order, and one whose file was purged by key from the fallback', async () => {
			const { T, store, peerName, base, after, follows } = await peerLog([10, 50, 40, 30, 60]);
			const asked = [];
			const read = (fallback) => {
				const range = store.getRange({
					startPositions: new Map([[peerName, after(50)]]),
					trackPositions: true,
					positionFallback: (logName) => {
						asked.push(logName);
						return fallback;
					},
				});
				const read = [];
				for (const entry of range) {
					if (range.lastLogName() === peerName)
						read.push([entry.txnLogKey - base, follows(range.lastPositionBefore())]);
				}
				return read;
			};
			assert.deepStrictEqual(read(), [
				[40, 50],
				[30, 40],
				[60, 30],
			]);
			assert.deepStrictEqual(asked, []);
			const restore = purged(T, peerName);
			try {
				// by key from 35: the late 30 is not read, so 60 follows 40 here, and the first one read knows what preceded it
				assert.deepStrictEqual(read(base + 35), [
					[50, 10],
					[40, 50],
					[60, 40],
				]);
				assert.deepStrictEqual(asked, [peerName]);
				assert.deepStrictEqual(read(undefined), [], 'or not at all');
			} finally {
				restore();
			}
			const restoreRefusing = purged(T, peerName, true);
			try {
				assert.deepStrictEqual(
					read(base + 35).map(([key]) => key),
					[50, 40, 60],
					'as is a log that will not open at the position'
				);
			} finally {
				restoreRefusing();
			}
		});

		it('reads a log named with the start position from its first entry', async () => {
			const { store, peerName, base } = await peerLog([20, 10]);
			const range = store.getRange({ startPositions: new Map([[peerName, LOG_START]]) });
			const keys = [...range].filter((entry) => entry.recordId !== 'seed').map((entry) => entry.txnLogKey - base);
			assert.deepStrictEqual(keys, [20, 10], 'in the order they were appended');
		});
	});

	describe('a subscription resumed from its position in each log', () => {
		/** A subscription that read `read` from the peer and this node's `local`, with its positions as it ended. */
		async function subscribedThrough(offsets, beforeSubscribing) {
			const T = tableInOwnDatabase();
			const peerName = `peer-${sequence}`;
			const peer = getIdOfRemoteNode(peerName, T.auditStore);
			const base = Date.now();
			await T.put('seed', { value: 'seed' });
			await beforeSubscribing?.(T, peer, base);
			const first = collector();
			const subscription = await T.subscribe({
				omitCurrent: true,
				reportProgress: true,
				listener: first,
				[LOG_CURSORS]: true,
			});
			for (const offset of offsets) await applyFromOrigin(T, peer, base + offset, `k${offset}`);
			await T.put('local', { value: 'local' });
			await waitFor(() => first.values().includes('local'));
			let positions;
			await waitFor(() => (positions = subscription.logCursors()));
			// a saved start above everything written so far, and above every key the peer uses below
			const position = Math.max(base, Date.now()) + 100;
			subscription.end();
			const logs = new Map();
			for (const [log, read] of positions) logs.set(log, { cursor: read, readThrough: read });
			const generation = getDatabaseGeneration(T.auditStore).id;
			const savedBy = { node: getThisNodeName(), generation, run: processRun() };
			const resume = (cursors, options) =>
				T.subscribe({
					startTime: cursors.takenThrough,
					databaseGeneration: generation,
					reportProgress: true,
					omitCurrent: true,
					[LOG_CURSORS]: { savedBy, ...cursors },
					...options,
				});
			T.auditStore.loadLogs();
			const log = T.auditStore.logByName.get(peerName);
			return { T, peer, peerName, base, first, position, logs, resume, savedBy, ...positionsIn(log, base) };
		}

		async function replayed(T, resume, cursors) {
			const listener = collector();
			const subscription = await resume(cursors, { listener });
			const verified = await subscription.resumeVerified;
			if (verified) {
				await T.put('live', { value: 'live' });
				await waitFor(() => listener.values().includes('live'));
			}
			subscription.end();
			return { verified, values: listener.values(), events: listener.events, subscription };
		}

		it('tags every event with its log and the position before it', async () => {
			const { first, peerName, start, after } = await subscribedThrough([10, 20]);
			const tags = first.events.map((event) => [event.value.value, event[LOG_NAME], event[LOG_BEFORE]]);
			// one pass can return this node's entry between the peer's
			assert.deepStrictEqual(
				tags.filter(([, log]) => log === peerName),
				[
					['k10', peerName, start()],
					['k20', peerName, after(10)],
				]
			);
			const local = tags.find(([, log]) => log === 'local');
			assert.ok(local[2].offset > start().offset, "after the seed in this node's own log");
		});

		it('tags an event for a listener that follows one starting a pass on another database', async () => {
			const T = tableInOwnDatabase();
			const Other = tableInOwnDatabase();
			const other = await Other.subscribe({ omitCurrent: true, listener: collector() });
			let nested;
			const starter = await T.subscribe({
				omitCurrent: true,
				listener: () => (nested ??= addSubscription(Other, null, () => {})),
			});
			const tagged = collector();
			const subscription = await T.subscribe({
				omitCurrent: true,
				reportProgress: true,
				listener: tagged,
				[LOG_CURSORS]: true,
			});
			await T.put('a', { value: 'a' });
			await waitFor(() => tagged.values().includes('a'));
			assert.ok(nested, 'the first listener registered on the other database during the pass');
			const event = tagged.events.find((event) => event.value?.value === 'a');
			assert.strictEqual(event[LOG_NAME], 'local');
			assert.strictEqual(typeof event[LOG_BEFORE].sequence, 'number');
			for (const ended of [nested, starter, subscription, other]) ended.end();
		});

		it('delivers what arrived after the saved positions, whatever its key, and nothing read before them', async () => {
			const { T, peer, base, position, logs, resume, after } = await subscribedThrough([10, 30]);
			await applyFromOrigin(T, peer, base + 20, 'k20');
			const { values, events } = await replayed(T, resume, { takenThrough: position, logs });
			assert.deepStrictEqual(values, ['k20', 'live']);
			assert.strictEqual(events[0][ARRIVED_AFTER_SAVE], true);
			assert.deepStrictEqual(events[0][LOG_BEFORE], after(30));
		});

		it('reads again what a held cursor left unread, above what was taken, and marks what is new', async () => {
			const { T, peer, peerName, base, logs, resume, after } = await subscribedThrough([10, 40, 20, 50]);
			// the delivery of k40 was never taken: the cursor is before it, and what was taken stops below it
			logs.set(peerName, { cursor: after(10), readThrough: after(50) });
			await applyFromOrigin(T, peer, base + 30, 'k30');
			const { values, events } = await replayed(T, resume, { takenThrough: base + 39, logs });
			assert.deepStrictEqual(values, ['k40', 'k50', 'k30', 'live'], 'k20 was read before the save and taken');
			assert.deepStrictEqual(
				events.slice(0, 3).map((event) => event[ARRIVED_AFTER_SAVE] === true),
				[false, false, true]
			);
		});

		it('resumes between two transactions that share a key', async () => {
			const { T, peer, peerName, base, position, logs, resume } = await subscribedThrough([10]);
			await applyFromOrigin(T, peer, base + 20, 'first');
			const between = T.auditStore.logByName.get(peerName).getStats().lastCommittedPosition;
			await applyFromOrigin(T, peer, base + 20, 'second');
			logs.set(peerName, { cursor: between, readThrough: between });
			const { values, events } = await replayed(T, resume, { takenThrough: position, logs });
			assert.deepStrictEqual(values, ['second', 'live'], 'a key names both, a position only what follows it');
			assert.deepStrictEqual(events[0][LOG_BEFORE], between);
		});

		it('keeps positions in a log with more than 65,536 entries out of key order', async () => {
			const { T, peer, base, position, logs, resume, first } = await subscribedThrough([20], async (T, peer, base) => {
				// the log's highest key, then more lower-keyed entries than a lookup by key could scan past
				await applyFromOrigin(T, peer, base + 90, 'k90');
				await manyEntries(T, peer, base + 80);
			});
			assert.deepStrictEqual(first.values(), ['k20', 'local'], 'it subscribed after them, and kept positions');
			await applyFromOrigin(T, peer, base + 30, 'k30');
			const { values, events } = await replayed(T, resume, { takenThrough: position, logs });
			assert.deepStrictEqual(values, ['k30', 'live']);
			assert.strictEqual(events[0][ARRIVED_AFTER_SAVE], true);
		});

		it('reads a log by key above the start when the file its saved position is in was purged, and still resumes', async () => {
			const { T, peer, peerName, base, logs, resume, after } = await subscribedThrough([10, 40]);
			await applyFromOrigin(T, peer, base + 20, 'k20');
			const restore = purged(T, peerName);
			try {
				const { verified, values, events } = await replayed(T, resume, { takenThrough: base + 30, logs });
				assert.strictEqual(verified, true);
				assert.deepStrictEqual(values, ['k40', 'live'], 'as a resume by key reads it');
				assert.strictEqual(events[0][ARRIVED_AFTER_SAVE], undefined);
				assert.deepStrictEqual(events[0][LOG_BEFORE], after(10), 'and its events still know their position');
			} finally {
				restore();
			}
		});

		it('refuses the resume when a purged log would be read by key from below the retained history', async () => {
			const { T, peerName, position, logs, resume } = await subscribedThrough([10, 40]);
			const restore = purged(T, peerName);
			try {
				// a delivery held at the save has a key the audit floor has passed
				const subscription = await resume({ takenThrough: 1, logs }, { startTime: position, listener: collector() });
				assert.strictEqual(await subscription.resumeVerified, false);
				assert.strictEqual(subscription.closedWith?.statusCode, 410);
			} finally {
				restore();
			}
		});

		/** The `startPositions` of every range the table's log store opens while `run` runs. */
		async function positionalReads(T, run) {
			const store = T.auditStore;
			const getRange = store.getRange;
			const reads = [];
			store.getRange = function (options) {
				if (options?.startPositions) reads.push(options.startPositions);
				return getRange.call(this, options);
			};
			try {
				await run();
			} finally {
				store.getRange = getRange;
			}
			return reads;
		}

		for (const [what, other] of [
			['another node', { node: 'another-node' }],
			['another database generation', { generation: 'another-generation' }],
		]) {
			it(`reads no log from a position saved by ${what}`, async () => {
				const { T, peer, base, position, logs, resume, savedBy } = await subscribedThrough([10, 30]);
				await applyFromOrigin(T, peer, base + 20, 'k20');
				let values;
				const reads = await positionalReads(T, async () => {
					const cursors = { takenThrough: position, logs, savedBy: { ...savedBy, ...other } };
					({ values } = await replayed(T, resume, cursors));
				});
				assert.deepStrictEqual(reads, [], 'a position there is a byte offset into another file here');
				assert.deepStrictEqual(values, ['live'], 'a resume by key: nothing below the start');
			});
		}

		it('reads a log by key when an earlier run saved its position past where this run found the log’s end', async () => {
			const { T, peer, peerName, base, position, logs, resume, savedBy } = await subscribedThrough([10, 30]);
			await applyFromOrigin(T, peer, base + 20, 'k20');
			// every log here was created by this process, so all of it is past where the process found its end
			let events;
			const reads = await positionalReads(T, async () => {
				const cursors = { takenThrough: position, logs, savedBy: { ...savedBy, run: 'an-earlier-run' } };
				({ events } = await replayed(T, resume, cursors));
			});
			assert.deepStrictEqual(
				[...reads[0]],
				[...logs.keys()].map((log) => [log, undefined]),
				'no position is read from'
			);
			assert.deepStrictEqual(
				events.map((event) => event.value.value),
				['live'],
				'as a machine crash can have lost what the position named: a resume by key'
			);
			assert.strictEqual(T.auditStore.logByName.get(peerName).getStats().openedPosition.sequence > 0, true);
		});

		it('reads on from a position an earlier run saved at or before where this run found the log’s end', async () => {
			const { T, peerName, position, logs, resume, savedBy } = await subscribedThrough([10, 30]);
			const read = logs.get(peerName).readThrough;
			for (const logName of logs.keys()) {
				const opened = T.auditStore.logByName.get(logName).getStats().openedPosition;
				// what the earlier run had read past it was lost, and what is there now was written since
				logs.set(logName, { cursor: opened, readThrough: logName === peerName ? read : opened });
			}
			const cursors = { takenThrough: position, logs, savedBy: { ...savedBy, run: 'an-earlier-run' } };
			const { events } = await replayed(T, resume, cursors);
			const sent = events.filter((event) => event[LOG_NAME] === peerName);
			assert.deepStrictEqual(
				sent.map((event) => [event.value.value, event[ARRIVED_AFTER_SAVE]]),
				[
					['k10', true],
					['k30', true],
				],
				'nothing after where the log was opened counts as sent before the save'
			);
		});

		it('ignores positions that leave out this node’s own log, or that are malformed', async () => {
			const { T, peer, peerName, base, position, logs, resume } = await subscribedThrough([10, 30]);
			await applyFromOrigin(T, peer, base + 20, 'k20');
			const withoutLocal = new Map([[peerName, logs.get(peerName)]]);
			const malformed = new Map([...logs, [peerName, { cursor: base, readThrough: base }]]);
			for (const unusable of [withoutLocal, malformed]) {
				const { values } = await replayed(T, resume, { takenThrough: position, logs: unusable });
				assert.deepStrictEqual(values, ['live'], 'a resume by key: nothing below the start');
			}
		});

		it('does not skip a late entry of this node’s own log either', async () => {
			const { T, logs, position, resume } = await subscribedThrough([10]);
			// a local commit that took its key before the start and lands after it
			await applyFromOrigin(T, 0, position - 1, 'local-late');
			const { values } = await replayed(T, resume, { takenThrough: position, logs });
			assert.deepStrictEqual(values, ['local-late', 'live']);
		});

		it('keeps no positions for a single record, or on a request that does not ask', async () => {
			const T = tableInOwnDatabase();
			await T.put('one', { value: 'one' });
			const record = await T.subscribe({ id: 'one', omitCurrent: true, reportProgress: true });
			const collection = await T.subscribe({ omitCurrent: true, reportProgress: true });
			assert.strictEqual(collection.logCursors, undefined);
			assert.strictEqual(record.logCursors, undefined);
			record.end();
			collection.end();
		});
	});

	it('replays only direct children to a subscription for direct children, as it delivers them live', async () => {
		const T = tableInOwnDatabase();
		await T.put('seed', { value: 0 });
		const start = [...T.auditStore.getRange({ start: 1 })].at(-1).txnLogKey;
		const live = collector();
		const subscription = await T.subscribe({
			isCollection: true,
			onlyChildren: true,
			omitCurrent: true,
			listener: live,
		});
		await T.put('child', { value: 'child' });
		await T.put(['child', 'grandchild'], { value: 'grandchild' });
		await T.put('last', { value: 'last' });
		await waitFor(() => live.values().includes('last'));
		assert.deepStrictEqual(live.values(), ['child', 'last']);
		subscription.end();
		const replay = collector();
		const replayed = await T.subscribe({
			isCollection: true,
			onlyChildren: true,
			omitCurrent: true,
			startTime: start,
			listener: replay,
		});
		await waitFor(() => replay.values().includes('last'));
		assert.deepStrictEqual(replay.values(), ['child', 'last']);
		replayed.end();
	});
});
