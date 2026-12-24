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
	loadPosition,
	positionUsable,
	savePosition,
	usableCursor,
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

/**
 * Every transaction of a log in the order it was appended: its key, the places rocksdb-js reports before and after
 * it, and the position that names it.
 */
function transactionsOf(log) {
	const iterator = log.query({ start: 0 });
	const transactions = [];
	let start = iterator.position;
	for (let next = iterator.next(); !next.done; next = iterator.next()) {
		if (!next.value.endTxn) continue;
		const end = iterator.position;
		const key = next.value.timestamp;
		transactions.push({
			key,
			start,
			end,
			position: { sequence: start.sequence, offset: start.offset, timestamp: key },
		});
		start = end;
	}
	return transactions;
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

/** Positions in a log by the key offset of the transaction they follow, and the reverse. */
function positionsIn(log, base) {
	const transaction = (offset) => transactionsOf(log).find(({ key }) => key === base + offset);
	const after = (offset) => transaction(offset).position;
	// the offset of the transaction a position follows; 0 for the log's start
	const follows = (position) => (position.timestamp ? position.timestamp - base : 0);
	return { after, follows, transaction };
}

/**
 * Stands in for a log whose file holding any saved position was purged: a read from a position reports the gap, or
 * with `refused` the log will not open at the position at all.
 */
function purged(T, logName, refused) {
	return unreadableFrom(T, logName, (position) => {
		if (refused) throw new TypeError('Invalid start position');
		return {
			position,
			next() {
				throw new TransactionLogGapError(position.sequence, position.sequence + 1, 1);
			},
			close() {},
		};
	});
}

/** Stands in for one of the table's logs: a read of it from a position is whatever `fromPosition` returns or throws. */
function unreadableFrom(T, logName, fromPosition) {
	const store = T.auditStore;
	const log = store.logByName.get(logName);
	const index = store.nodeLogs.indexOf(log);
	// a native log takes no property of its own, so the store's entry for it is stood in for
	const reporting = {
		name: log.name,
		query: (options) => (options.startPosition ? fromPosition(options.startPosition, log) : log.query(options)),
		getStats: () => log.getStats(),
		addEntry: (...args) => log.addEntry(...args),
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

	describe('a position', () => {
		const at = (sequence, offset, timestamp) => ({ sequence, offset, timestamp });

		it('is ordered by its place in the log, whatever the keys, and two at one key are two positions', () => {
			assert.ok(comparePositions(at(1, 200, 5), at(1, 300, 4)) < 0);
			assert.ok(comparePositions(at(2, 13, 5), at(1, 300, 4)) > 0);
			assert.ok(comparePositions(at(1, 200, 7), at(1, 300, 7)) < 0, 'a transaction delivered again has its key again');
			assert.strictEqual(comparePositions(at(1, 300, 7), at(1, 300, 7)), 0);
			assert.ok(comparePositions(LOG_START, at(1, 13, 7)) < 0);
		});

		it('is stored with the timestamp of its transaction, and loads only as that', () => {
			assert.deepStrictEqual(savePosition(at(3, 400, 1700000000000.5)), [3, 400, 1700000000000.5]);
			for (const position of [at(3, 400, 1700000000000.5), LOG_START])
				assert.deepStrictEqual(loadPosition(JSON.parse(JSON.stringify(savePosition(position)))), position);
			// a place with no transaction named cannot be checked, so it is not a position
			for (const saved of [
				[3, 400],
				[3, 400, 0],
				[3, 400, 'x'],
				[3, 400, Infinity],
				[-1, 0, 5],
				[1.5, 0, 5],
				[0, 0, 5],
				[0, 0, -1],
				[0, 5, 0],
				[3, 400, { valueOf: 0, toString: 0 }],
				'x',
				undefined,
			])
				assert.strictEqual(loadPosition(saved), undefined, JSON.stringify(saved));
		});

		it('is usable only on the node and in the database generation that saved it', () => {
			const here = { node: 'a', generation: 'g' };
			assert.strictEqual(positionUsable({ node: 'a', generation: 'g' }, here), true);
			assert.strictEqual(positionUsable({ node: 'b', generation: 'g' }, here), false);
			assert.strictEqual(positionUsable({ node: 'a', generation: 'h' }, here), false);
			assert.strictEqual(positionUsable(undefined, here), false);
		});

		it('keeps what was read through only while the log still holds that transaction', () => {
			const here = { node: 'a', generation: 'g' };
			const saved = { cursor: at(1, 100, 5), readThrough: at(1, 300, 7) };
			const asked = [];
			const holds = (answer) => (position) => asked.push(position) && answer;
			assert.strictEqual(usableCursor(saved, here, here, holds(true)), saved);
			assert.deepStrictEqual(usableCursor(saved, here, here, holds(false)), {
				cursor: saved.cursor,
				readThrough: saved.cursor,
			});
			assert.deepStrictEqual(
				asked,
				[saved.readThrough, saved.readThrough],
				'the read from the cursor checks the cursor'
			);
			const idle = { cursor: saved.cursor, readThrough: saved.cursor };
			assert.strictEqual(usableCursor(idle, here, here, holds(false)), idle);
			assert.strictEqual(usableCursor(saved, { node: 'b', generation: 'g' }, here, holds(true)), undefined);
			assert.strictEqual(
				usableCursor({ cursor: undefined, readThrough: undefined }, here, here, holds(true)),
				undefined
			);
			assert.strictEqual(asked.length, 2);
		});
	});

	describe('a range that tracks its position in each log', () => {
		it('starts after the last transaction of each log when it stands at the end, then follows what it returns', async () => {
			const { T, store, peer, peerName, base, log, after, transaction } = await peerLog([10, 50, 40]);
			const range = store.getRange({ peekAhead: true });
			const iterator = range[Symbol.iterator]();
			assert.strictEqual(iterator.next().done, true);
			range.trackPositions(true);
			assert.deepStrictEqual(range.logPositions().get(peerName), after(40), 'the last one appended');
			assert.deepStrictEqual(transaction(40).end, log.getStats().lastCommittedPosition);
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

		it('finds the transaction before where it stands by reading on from the last place known in the log', async () => {
			const { T, store, peer, peerName, base, log, after, transaction } = await peerLog([10, 30]);
			const starts = [];
			const restore = unreadableFrom(T, peerName, (position, log) => {
				starts.push(position);
				return log.query({ startPosition: position });
			});
			try {
				const standingAtTheEnd = () => {
					const range = store.getRange({ peekAhead: true });
					assert.strictEqual(range[Symbol.iterator]().next().done, true);
					range.trackPositions(true);
					return range.logPositions().get(peerName);
				};
				assert.deepStrictEqual(standingAtTheEnd(), after(30));
				assert.deepStrictEqual(starts, [{ sequence: 1, offset: 0 }], 'nothing known yet: from the start of its file');
				await applyFromOrigin(T, peer, base + 20, 'k20');
				assert.deepStrictEqual(standingAtTheEnd(), after(20));
				assert.deepStrictEqual(starts[1], transaction(30).end, 'then only what was appended since');
				assert.strictEqual(starts.length, 2);
			} finally {
				restore();
			}
			assert.deepStrictEqual(store.positionBefore(log, transaction(10).start), LOG_START, 'none before the first one');
		});

		it('looks in the file before when the one it stands in holds nothing before that place', async () => {
			const { store } = await peerLog([10]);
			// files by sequence, each a list of [timestamp, endTxn, offset after the entry]; a missing one is purged
			let pulled = 0;
			const fileLog = (name, files) => ({
				name,
				query({ startPosition: { sequence, offset } }) {
					let position = { sequence, offset: Math.max(offset, 13) };
					const entries = [];
					for (let file = sequence; files[file]; file++)
						for (const [timestamp, endTxn, after] of files[file])
							if (file > sequence || after > position.offset) entries.push({ timestamp, endTxn, file, after });
					return {
						get position() {
							return { ...position };
						},
						next() {
							if (!files[sequence]) throw new TransactionLogGapError(sequence, sequence + 1, 1);
							const entry = entries.shift();
							if (!entry) return { done: true, value: undefined };
							pulled++;
							position = { sequence: entry.file, offset: entry.after };
							return { done: false, value: entry };
						},
						close() {},
					};
				},
			});
			const two = [
				[5, false, 60],
				[5, true, 100],
				[6, true, 200],
			];
			const before = (name, files, end) => store.positionBefore(fileLog(name, files), end);
			assert.deepStrictEqual(before('a', { 1: two, 2: [] }, { sequence: 2, offset: 13 }), {
				sequence: 1,
				offset: 100,
				timestamp: 6,
			});
			pulled = 0;
			assert.deepStrictEqual(before('b', { 1: two }, { sequence: 1, offset: 100 }), {
				sequence: 1,
				offset: 13,
				timestamp: 5,
			});
			assert.strictEqual(pulled, 2, 'and nothing past the place it stands at');
			const many = [
				[9, false, 50],
				[9, false, 90],
				[9, true, 130],
			];
			pulled = 0;
			assert.strictEqual(before('g', { 1: two, 2: many }, { sequence: 2, offset: 13 }).timestamp, 6);
			assert.strictEqual(pulled, 4, 'the file before, and one entry to see it has ended');
			pulled = 0;
			assert.deepStrictEqual(before('h', { 1: many }, { sequence: 1, offset: 13 }), LOG_START);
			assert.strictEqual(pulled, 0, 'nothing when it stands where the file starts');
			assert.deepStrictEqual(
				before('c', { 2: [] }, { sequence: 2, offset: 13 }),
				LOG_START,
				'the file before was purged'
			);
			assert.deepStrictEqual(before('d', { 1: [] }, { sequence: 1, offset: 13 }), LOG_START, 'a log with no entry');
			assert.deepStrictEqual(
				before('e', { 1: two }, { sequence: 1, offset: 60 }),
				LOG_START,
				'inside its first transaction, which nothing comes before'
			);
			assert.deepStrictEqual(
				store.transactionBefore(fileLog('i', { 1: two, 2: many }), { sequence: 2, offset: 50 }),
				{ position: { sequence: 1, offset: 100, timestamp: 6 }, end: { sequence: 1, offset: 200 }, partial: true },
				'inside the first transaction of a file: the last one of the file before, and where it ends'
			);
			assert.strictEqual(
				before('f', { 1: [], 2: [] }, { sequence: 2, offset: 13 }),
				undefined,
				'not known to be empty'
			);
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
			const [joined] = transactionsOf(store.logByName.get(joinedName));
			assert.deepStrictEqual(range.logPositions().get(joinedName), LOG_START);
			assert.strictEqual(iterator.next().value.txnLogKey, key);
			assert.deepStrictEqual([range.lastLogName(), range.lastPositionBefore()], [joinedName, LOG_START]);
			assert.deepStrictEqual(range.logPositions().get(joinedName), joined.position);
		});

		it('tracks nothing until asked, and stops when told', async () => {
			const { T, store, peer, base } = await peerLog([10]);
			const range = store.getRange({ peekAhead: true });
			const iterator = range[Symbol.iterator]();
			iterator.next();
			await applyFromOrigin(T, peer, base + 20, 'k20');
			iterator.next();
			assert.strictEqual(range.lastPositionBefore(), undefined);
			range.trackPositions(true);
			range.trackPositions(false);
			await applyFromOrigin(T, peer, base + 30, 'k30');
			iterator.next();
			assert.strictEqual(range.lastPositionBefore(), undefined);
		});

		it('resumes after the transaction a position names only while the log holds it there', async () => {
			const { T, store, peer, base, log, after, transaction } = await peerLog([10, 50]);
			await manyEntries(T, peer, base + 40);
			await applyFromOrigin(T, peer, base + 60, 'k60');
			assert.deepStrictEqual(store.positionAfter(log, after(50)), transaction(50).end);
			assert.deepStrictEqual(store.positionAfter(log, after(40)), transaction(40).end, 'past every entry of it');
			const { sequence, offset } = after(50);
			const end = transaction(60).end;
			for (const [what, position] of [
				['another transaction is there', { sequence, offset, timestamp: base + 55 }],
				['the place is inside an entry', { sequence, offset: offset + 1, timestamp: base + 50 }],
				['the place is inside the file header', { sequence, offset: 5, timestamp: base + 50 }],
				['no entry is there', { sequence: end.sequence, offset: end.offset + 4096, timestamp: base + 50 }],
				['the file does not exist', { sequence: end.sequence + 5, offset: 0, timestamp: base + 50 }],
			])
				assert.strictEqual(store.positionAfter(log, position), undefined, what);
		});

		it('reads each log from its position in arrival order, and one that no longer holds the transaction by key from the fallback', async () => {
			const { T, store, peerName, base, after, follows } = await peerLog([10, 50, 40, 30, 60]);
			const asked = [];
			const read = (position, fallback) => {
				const range = store.getRange({
					startPositions: new Map([[peerName, position]]),
					trackPositions: true,
					positionFallback: (logName) => {
						asked.push(logName);
						return fallback;
					},
				});
				const read = [];
				for (const entry of range) {
					if (range.lastLogName() !== peerName) continue;
					const before = range.lastPositionBefore();
					read.push([entry.txnLogKey - base, before && follows(before)]);
				}
				return read;
			};
			assert.deepStrictEqual(read(after(50)), [
				[40, 50],
				[30, 40],
				[60, 30],
			]);
			assert.deepStrictEqual(asked, []);
			// by key from 35: the late 30 is not read, and a log read by key does not know where its transactions start
			const byKey = [
				[50, undefined],
				[40, undefined],
				[60, undefined],
			];
			const { sequence, offset } = after(50);
			assert.deepStrictEqual(read({ sequence, offset, timestamp: base + 45 }, base + 35), byKey, 'another transaction');
			assert.deepStrictEqual(
				read({ sequence, offset: offset + 1, timestamp: base + 50 }, base + 35),
				byKey,
				'no entry'
			);
			assert.deepStrictEqual(read(undefined, base + 35), byKey, 'named with no position');
			assert.deepStrictEqual(asked, [peerName, peerName, peerName]);
			for (const refused of [false, true]) {
				const restore = purged(T, peerName, refused);
				try {
					assert.deepStrictEqual(read(after(50), base + 35), byKey, refused ? 'a refused position' : 'a purged file');
					assert.deepStrictEqual(read(after(50), undefined), [], 'or not at all');
				} finally {
					restore();
				}
			}
		});

		it('reads by key a log whose file is purged between the check of its position and the read from it', async () => {
			const { T, store, peerName, base, after } = await peerLog([10, 50, 40]);
			let checked = false;
			const restore = unreadableFrom(T, peerName, (position, log) => {
				// the first read from a position is the check; the range's own then finds the file gone
				if (!checked) return ((checked = true), log.query({ startPosition: position }));
				return {
					position,
					next() {
						throw new TransactionLogGapError(position.sequence, position.sequence + 1, 1);
					},
					close() {},
				};
			});
			try {
				const range = store.getRange({
					startPositions: new Map([[peerName, after(10)]]),
					positionFallback: () => base + 45,
				});
				const keys = [...range].filter((entry) => entry.nodeId).map((entry) => entry.txnLogKey - base);
				assert.deepStrictEqual(keys, [50]);
			} finally {
				restore();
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
			const savedBy = { node: getThisNodeName(), generation };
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

		it('tags every event with its log and the position before it', async () => {
			const { T, first, peerName, after } = await subscribedThrough([10, 20]);
			const tags = first.events.map((event) => [event.value.value, event[LOG_NAME], event[LOG_BEFORE]]);
			// one pass can return this node's entry between the peer's
			assert.deepStrictEqual(
				tags.filter(([, log]) => log === peerName),
				[
					['k10', peerName, LOG_START],
					['k20', peerName, after(10)],
				]
			);
			const local = tags.find(([, log]) => log === 'local');
			const [seed] = transactionsOf(T.auditStore.logByName.get('local'));
			assert.deepStrictEqual(
				local[2],
				seed.position,
				"after the seed in this node's own log, written before it subscribed"
			);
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

		it('reports no key below the saved start when all it replayed arrived late below it', async () => {
			const { T, peer, base, position, logs, resume } = await subscribedThrough([10, 30]);
			await applyFromOrigin(T, peer, base - 1000, 'late');
			const listener = collector();
			const subscription = await resume({ takenThrough: position, logs }, { listener });
			assert.strictEqual(await subscription.resumeVerified, true);
			await waitFor(() => listener.values().includes('late'));
			assert.strictEqual(subscription.replayedThrough, position, 'the replay ended at the saved start');
			// the fixture's start is ahead of the clock, so progress is this node's own sample, taken after `base`
			assert.ok(subscription.progress() >= base, 'the late key is not reported as the position');
			subscription.end();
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
			const between = transactionsOf(T.auditStore.logByName.get(peerName)).at(-1).position;
			await applyFromOrigin(T, peer, base + 20, 'second');
			logs.set(peerName, { cursor: between, readThrough: between });
			const { values, events } = await replayed(T, resume, { takenThrough: position, logs });
			assert.deepStrictEqual(values, ['second', 'live'], 'a key names both, a position only what follows it');
			assert.deepStrictEqual(events[0][LOG_BEFORE], between);
		});

		it('tells apart two transactions that share a key when one was sent before the save and the cursor is between them', async () => {
			const { T, peer, peerName, base, logs, resume, after } = await subscribedThrough([10]);
			await applyFromOrigin(T, peer, base + 20, 'first');
			const first = transactionsOf(T.auditStore.logByName.get(peerName)).at(-1).position;
			await applyFromOrigin(T, peer, base + 20, 'second');
			const second = transactionsOf(T.auditStore.logByName.get(peerName)).at(-1).position;
			assert.notStrictEqual(comparePositions(first, second), 0);
			// `second` was sent and not taken: the cursor is before it and the log was read through it
			logs.set(peerName, { cursor: first, readThrough: second });
			await applyFromOrigin(T, peer, base + 15, 'k15');
			const { values, events } = await replayed(T, resume, { takenThrough: base + 19, logs });
			assert.deepStrictEqual(values, ['second', 'k15', 'live']);
			assert.deepStrictEqual(
				events.slice(0, 2).map((event) => event[ARRIVED_AFTER_SAVE]),
				[false, true]
			);
			assert.deepStrictEqual(logs.get(peerName).cursor.timestamp, after(10).timestamp + 10);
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

		it('resumes at the head of a log it read nothing from, after a transaction of many entries', async () => {
			const { T, peer, peerName, base, position, logs, resume, first, after } = await subscribedThrough(
				[],
				async (T, peer, base) => {
					await applyFromOrigin(T, peer, base + 90, 'k90');
					await manyEntries(T, peer, base + 80);
				}
			);
			assert.deepStrictEqual(first.values(), ['local']);
			assert.deepStrictEqual(
				logs.get(peerName).cursor,
				after(80),
				'the transaction the log ended with when it subscribed'
			);
			await applyFromOrigin(T, peer, base + 30, 'k30');
			const { values, events } = await replayed(T, resume, { takenThrough: position, logs });
			assert.deepStrictEqual(values, ['k30', 'live']);
			assert.deepStrictEqual(events[0][LOG_BEFORE], after(80));
		});

		it('resumes from stored positions when nothing in memory knows them, as after a restart', async () => {
			const { T, peer, peerName, base, position, logs, resume, after } = await subscribedThrough([10, 30]);
			const stored = JSON.parse(JSON.stringify([...logs].map(([log, { cursor }]) => [log, savePosition(cursor)])));
			const loaded = new Map();
			for (const [log, saved] of stored)
				loaded.set(log, { cursor: loadPosition(saved), readThrough: loadPosition(saved) });
			T.auditStore.knownPositions.clear();
			await applyFromOrigin(T, peer, base + 20, 'k20');
			let result;
			const reads = await positionalReads(T, async () => {
				result = await replayed(T, resume, { takenThrough: position, logs: loaded });
			});
			assert.deepStrictEqual(reads.length, 1);
			assert.deepStrictEqual(reads[0].get(peerName), after(30), 'read from the position');
			assert.deepStrictEqual(result.values, ['k20', 'live']);
			assert.strictEqual(result.events[0][ARRIVED_AFTER_SAVE], true);
			const fresh = result.subscription;
			assert.strictEqual(fresh.closedWith, undefined);
		});

		it('names a log with no transaction by its start, stores that, and resumes from it', async () => {
			assert.deepStrictEqual(loadPosition(JSON.parse(JSON.stringify(savePosition(LOG_START)))), LOG_START);
			const { T, peer, peerName, base, position, logs, resume } = await subscribedThrough([]);
			assert.strictEqual(logs.has(peerName), false, 'the peer has no log yet');
			// as a subscription that saw the log appear, and saved before it read anything from it
			logs.set(peerName, { cursor: LOG_START, readThrough: LOG_START });
			await applyFromOrigin(T, peer, base + 20, 'k20');
			await applyFromOrigin(T, peer, base + 10, 'k10');
			const { values } = await replayed(T, resume, { takenThrough: position, logs });
			assert.deepStrictEqual(values, ['k20', 'k10', 'live']);
		});

		for (const [what, moved] of [
			[
				'holds another transaction there',
				({ sequence, offset, timestamp }) => ({ sequence, offset, timestamp: timestamp - 0.5 }),
			],
			[
				'holds no entry there',
				({ timestamp }, end) => ({ sequence: end.sequence, offset: end.offset + 4096, timestamp }),
			],
			[
				'has no entry starting there',
				({ sequence, offset, timestamp }) => ({ sequence, offset: offset + 1, timestamp }),
			],
			['has no such place', ({ sequence, timestamp }) => ({ sequence, offset: 5, timestamp })],
		]) {
			it(`reads a log by key, and none of it by position, when the log ${what}`, async () => {
				const { T, peer, peerName, base, logs, resume, transaction } = await subscribedThrough([10, 40]);
				await applyFromOrigin(T, peer, base + 20, 'k20');
				const cursor = moved(logs.get(peerName).cursor, transaction(20).end);
				logs.set(peerName, { cursor, readThrough: cursor });
				const { verified, values, events } = await replayed(T, resume, { takenThrough: base + 30, logs });
				assert.strictEqual(verified, true);
				assert.deepStrictEqual(values, ['k40', 'live'], 'as a resume by key reads it: above what was taken');
				assert.deepStrictEqual(
					[events[0][LOG_NAME], events[0][LOG_BEFORE], events[0][ARRIVED_AFTER_SAVE]],
					[peerName, undefined, undefined],
					'and a delivery read by key holds its log to a read by key'
				);
			});
		}

		it('counts everything after the cursor as never sent when the log no longer holds what was read through', async () => {
			const { T, peerName, base, logs, resume, after } = await subscribedThrough([10, 40, 20, 50]);
			const { sequence, offset } = after(50);
			logs.set(peerName, { cursor: after(10), readThrough: { sequence, offset, timestamp: base + 45 } });
			const { values, events } = await replayed(T, resume, { takenThrough: base + 39, logs });
			assert.deepStrictEqual(values, ['k40', 'k20', 'k50', 'live'], 'k20 is not known to have been sent');
			assert.deepStrictEqual(
				events.slice(0, 3).map((event) => event[ARRIVED_AFTER_SAVE]),
				[true, true, true]
			);
		});

		it('gives a delivery replayed by key no position, and one that follows it live its own', async () => {
			const { T, peer, peerName, base, resume, after } = await subscribedThrough([10, 40]);
			const listener = collector();
			const subscription = await resume({ takenThrough: base + 30 }, { listener, [LOG_CURSORS]: true });
			assert.strictEqual(await subscription.resumeVerified, true);
			await applyFromOrigin(T, peer, base + 50, 'k50');
			await waitFor(() => listener.values().includes('k50'));
			subscription.end();
			const tags = listener.events
				.filter((event) => event[LOG_NAME] === peerName)
				.map((event) => [event.value.value, event[LOG_BEFORE]]);
			assert.deepStrictEqual(tags, [
				['k40', undefined],
				['k50', after(40)],
			]);
		});

		for (const refused of [false, true]) {
			it(`reads a log by key above the start when ${refused ? 'the log will not open at its saved position' : 'the file its saved position is in was purged'}, and still resumes`, async () => {
				const { T, peer, peerName, base, logs, resume } = await subscribedThrough([10, 40]);
				await applyFromOrigin(T, peer, base + 20, 'k20');
				const restore = purged(T, peerName, refused);
				try {
					const { verified, values, events } = await replayed(T, resume, { takenThrough: base + 30, logs });
					assert.strictEqual(verified, true);
					assert.deepStrictEqual(values, ['k40', 'live'], 'as a resume by key reads it');
					assert.strictEqual(events[0][ARRIVED_AFTER_SAVE], undefined);
				} finally {
					restore();
				}
			});
		}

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

		it('ignores positions that leave out this node’s own log, or that are malformed', async () => {
			const { T, peer, peerName, base, position, logs, resume } = await subscribedThrough([10, 30]);
			await applyFromOrigin(T, peer, base + 20, 'k20');
			const withoutLocal = new Map([[peerName, logs.get(peerName)]]);
			const malformed = new Map([...logs, [peerName, { cursor: base, readThrough: base }]]);
			const { sequence, offset } = logs.get(peerName).cursor;
			// a place with no transaction named, as nothing a save writes
			const unnamed = { sequence, offset, timestamp: 0 };
			const unchecked = new Map([...logs, [peerName, { cursor: unnamed, readThrough: unnamed }]]);
			for (const unusable of [withoutLocal, malformed, unchecked]) {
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
