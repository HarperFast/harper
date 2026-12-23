const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { getDatabaseGeneration } = require('#src/resources/auditStore');
const { getIdOfRemoteNode, invalidateNodeNames } = require('#src/resources/nodeIdMapping');
const { getThisNodeName, clearThisNodeName } = require('#src/server/nodeName');
const env = require('#src/utility/environment/environmentManager');
const { transaction } = require('#src/resources/transaction');
const { LogPositionUnusableError, ResumeHistoryUnavailableError } = require('#src/utility/errors/hdbError');
const { waitFor } = require('../waitFor');
const { RocksDatabase } = require('@harperfast/rocksdb-js');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { openAuditStore } = require('#src/resources/auditStore');
const { LOG_START } = require('#src/resources/subscriptionCheckpoint');
const { planLogRead, positionSource } = require('#src/resources/logPositions');

const isRocksDB = process.env.HARPER_STORAGE_ENGINE !== 'lmdb';

let sequence = 0;
/** A table in a database of its own, so its transaction logs hold only what the test writes. */
function tableInOwnDatabase() {
	const name = `LogPositionsApi${++sequence}`;
	return table({
		table: name,
		database: `log_positions_api_${name}`,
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

/** Every transaction of a log in append order, with the saved position (`[sequence, offset, timestamp]`) naming it. */
function transactionsOf(log) {
	const iterator = log.query({ start: 0 });
	const transactions = [];
	let start = iterator.position;
	for (let next = iterator.next(); !next.done; next = iterator.next()) {
		if (!next.value.endTxn) continue;
		const end = iterator.position;
		transactions.push({ key: next.value.timestamp, saved: [start.sequence, start.offset, next.value.timestamp], end });
		start = end;
	}
	return transactions;
}

/** `log` as a read finds it when the last entry of the transaction with `key` does not end it. */
function withLostEnd(log, key) {
	return {
		name: log.name,
		getStats: () => log.getStats(),
		query(options) {
			// a bound is read by the native log, from its own reader
			const reader = log.query(options?.until?.native ? { ...options, until: options.until.native } : options);
			return {
				native: reader,
				get position() {
					return reader.position;
				},
				next() {
					const next = reader.next();
					if (!next.done && next.value.timestamp === key) next.value.endTxn = false;
					return next;
				},
				close: () => reader.close?.(),
			};
		},
	};
}

function localLog(T) {
	T.auditStore.loadLogs();
	return T.auditStore.logByName.get('local');
}

const read = (T, request) => {
	const result = T.readLogEvents(request);
	return { events: [...result], through: result.through };
};
const values = (events) => events.map((event) => event.value?.value);

function refusal(error, reasons) {
	assert.ok(error instanceof LogPositionUnusableError, String(error));
	assert.strictEqual(error.statusCode, 410);
	assert.deepStrictEqual(Object.fromEntries(error.logs), reasons);
	return true;
}

describe('Transaction-log positions for plugins (harper#4516)', function () {
	this.timeout(60_000);
	before(setupTestDBPath);

	if (!isRocksDB) {
		it('is refused on LMDB, by every call', async () => {
			const T = tableInOwnDatabase();
			assert.throws(() => T.getLogHeads(), { statusCode: 400, message: /RocksDB/ });
			assert.throws(() => T.readLogEvents({ from: { node: 'a', generation: 'g', positions: new Map() } }), {
				statusCode: 400,
				message: /RocksDB/,
			});
			await assert.rejects(() => T.subscribe({ logPositions: true }), { statusCode: 400, message: /RocksDB/ });
		});
		return;
	}

	describe('events with positions', () => {
		it('carry their log and the position of their own transaction when asked, and not otherwise', async () => {
			const T = tableInOwnDatabase();
			await T.put('seed', { value: 'seed' });
			const tracked = collector();
			const plain = collector();
			const withPositions = await T.subscribe({ omitCurrent: true, logPositions: true, listener: tracked });
			const without = await T.subscribe({ omitCurrent: true, listener: plain });
			await T.put('a', { value: 'a' });
			await transaction(async (txn) => {
				await T.put('b', { value: 'b' }, txn);
				await T.put('c', { value: 'c' }, txn);
			});
			await waitFor(() => tracked.values().includes('c') && plain.values().includes('c'));
			const [, a, bc] = transactionsOf(localLog(T));
			assert.deepStrictEqual(
				tracked.events.map((event) => [event.value.value, event.logName, event.logPosition]),
				[
					['a', 'local', a.saved],
					['b', 'local', a.saved],
					['c', 'local', bc.saved],
				],
				'a position passes a transaction only at its last entry'
			);
			for (const event of plain.events) {
				assert.strictEqual('logName' in event, false);
				assert.strictEqual('logPosition' in event, false);
			}
			withPositions.end();
			without.end();
		});

		it('carry positions on a subscription to one record, whose current-record event has none', async () => {
			const T = tableInOwnDatabase();
			await T.put('one', { value: 'first' });
			const tracked = collector();
			const subscription = await T.subscribe({ id: 'one', logPositions: true, listener: tracked });
			await T.put('other', { value: 'other' });
			await T.put('one', { value: 'second' });
			await waitFor(() => tracked.values().includes('second'));
			const second = transactionsOf(localLog(T)).at(-1);
			assert.deepStrictEqual(
				tracked.events.map((event) => [event.value.value, event.logPosition]),
				[
					['first', undefined],
					['second', second.saved],
				]
			);
			subscription.end();
		});

		it('keep the position before a transaction committed before the subscription, of which it got only the rest', async () => {
			const T = tableInOwnDatabase();
			await T.put('seed', { value: 'seed' });
			const tracked = collector();
			let late;
			// a positioned subscriber already present, whose events are its own
			const first = collector();
			const positioned = await T.subscribe({ omitCurrent: true, logPositions: true, listener: first });
			// registers the late one while the pass is inside a two-record transaction
			const starter = await T.subscribe({
				omitCurrent: true,
				listener: (event) => {
					if (event.value?.value === 'b' && !late)
						late = T.subscribe({ omitCurrent: true, logPositions: true, listener: tracked });
				},
			});
			await transaction(async (txn) => {
				await T.put('b', { value: 'b' }, txn);
				await T.put('c', { value: 'c' }, txn);
			});
			await waitFor(() => late);
			await late;
			await T.put('d', { value: 'd' });
			await waitFor(() => tracked.values().includes('d'));
			const [seed, bc, d] = transactionsOf(localLog(T));
			const positions = Object.fromEntries(tracked.events.map((event) => [event.value.value, event.logPosition]));
			// it got only the rest of the transaction, which heads read after it subscribed pass
			assert.ok('c' in positions && !('b' in positions), 'it got the rest of the transaction only');
			assert.deepStrictEqual(positions.c, seed.saved);
			assert.deepStrictEqual(positions.d, d.saved);
			assert.deepStrictEqual(
				first.events
					.filter((event) => event.value.value !== 'seed')
					.map((event) => [event.value.value, event.logPosition]),
				[
					['b', seed.saved],
					['c', bc.saved],
					['d', d.saved],
				]
			);
			starter.end();
			positioned.end();
			late.then((subscription) => subscription.end());
		});

		it("keep the position before a transaction joined as the database's only other subscription ends", async () => {
			const T = tableInOwnDatabase();
			const tracked = collector();
			let late;
			const starter = await T.subscribe({
				omitCurrent: true,
				listener: (event) => {
					if (event.value?.value !== 'b' || late) return;
					// the database has no subscription left, so the next one starts its broadcast over, inside the pass
					starter.end();
					late = T.subscribe({ omitCurrent: true, logPositions: true, listener: tracked });
				},
			});
			await transaction(async (txn) => {
				await T.put('b', { value: 'b' }, txn);
				await T.put('c', { value: 'c' }, txn);
			});
			await T.put('d', { value: 'd' });
			const subscription = await late;
			// it goes on past the transaction, or ends: either way it hands over no part of it as a whole one
			await waitFor(() => tracked.values().includes('d') || subscription.subscriptions == null);
			const [bc] = transactionsOf(localLog(T));
			for (const event of tracked.events)
				if (event.value?.value === 'c')
					assert.notDeepStrictEqual(event.logPosition, bc.saved, 'it got only part of it');
			subscription.end();
		});

		it('are named the same by a range that starts tracking inside a transaction or past an earlier one', async () => {
			const T = tableInOwnDatabase();
			await T.put('seed', { value: 'seed' });
			const range = T.auditStore.getRange({ peekAhead: true });
			const iterator = range[Symbol.iterator]();
			assert.strictEqual(iterator.next().done, true);
			await transaction(async (txn) => {
				await T.put('b', { value: 'b' }, txn);
				await T.put('c', { value: 'c' }, txn);
			});
			await T.put('d', { value: 'd' });
			assert.strictEqual(iterator.next().value.recordId, 'b');
			range.trackPositions(true);
			const [seed, bc, d] = transactionsOf(localLog(T));
			const placeOf = () => {
				const place = range.lastPlaceBefore();
				return [place.sequence, place.offset];
			};
			assert.strictEqual(iterator.next().value.recordId, 'c');
			assert.deepStrictEqual(placeOf(), bc.saved.slice(0, 2), 'where the seed ended, not where tracking started');
			assert.deepStrictEqual(range.lastPositionBefore(), {
				sequence: seed.saved[0],
				offset: seed.saved[1],
				timestamp: seed.saved[2],
			});
			assert.strictEqual(iterator.next().value.recordId, 'd');
			assert.deepStrictEqual(placeOf(), d.saved.slice(0, 2));
		});

		it('are named alike by every reader when transactions fill one log file after another', async () => {
			const scratch = mkdtempSync(join(tmpdir(), 'harper-log-positions-files-'));
			const rootStore = new RocksDatabase(scratch, { transactionLogMaxSize: 128 }).open();
			try {
				const store = openAuditStore(rootStore);
				const log = rootStore.useLog('files');
				for (let index = 1; index <= 6; index++)
					await rootStore.transaction(async (transaction) => {
						log.addEntry(Buffer.alloc(40, index), transaction.id);
						// two entries in some, so a transaction can start before it ends
						if (index % 2) log.addEntry(Buffer.alloc(40, index), transaction.id);
						rootStore.putSync(`key-${index}`, index, { transaction });
					});
				const transactions = transactionsOf(log);
				assert.ok(new Set(transactions.map(({ end }) => end.sequence)).size > 2, 'the log spans several files');
				// a continuous read from the start of the log
				const range = store.getRange({
					startPositions: new Map([['files', LOG_START]]),
					onlyNamedLogs: true,
					trackPositions: true,
				});
				const continuous = new Map();
				for (const entry of range) {
					const place = range.lastPlaceBefore();
					if (entry.endTxn) continuous.set(entry.txnLogKey, [place.sequence, place.offset, entry.txnLogKey]);
				}
				// the first transaction of a file is named from that file's start, as a read that knows nothing names it
				let crossings = 0;
				for (const { key, end, saved } of transactions) {
					const named = continuous.get(key);
					if (end.sequence === saved[0]) assert.deepStrictEqual(named, saved);
					else {
						crossings++;
						assert.deepStrictEqual(named, [end.sequence, store.fileStart(log, end.sequence).offset, key]);
					}
					store.knownPositions.clear();
					const before = store.transactionBefore(log, end);
					assert.deepStrictEqual([before.position.sequence, before.position.offset, before.position.timestamp], named);
				}
				assert.ok(crossings > 0, 'a raw read names some transaction from the end of the file before');
				// a read that starts tracking in the middle of the log, and one that reads on from a saved position
				const partway = store.getRange({ peekAhead: true });
				const iterator = partway[Symbol.iterator]();
				iterator.next();
				iterator.next();
				iterator.next();
				store.knownPositions.clear();
				partway.trackPositions(true);
				for (let next = iterator.next(); !next.done; next = iterator.next()) {
					const place = partway.lastPlaceBefore();
					if (!next.value.endTxn) continue;
					assert.deepStrictEqual(
						[place.sequence, place.offset, next.value.txnLogKey],
						continuous.get(next.value.txnLogKey)
					);
				}
				const [, second] = transactions;
				const fromSecond = store.getRange({
					startPositions: new Map([
						['files', { sequence: second.saved[0], offset: second.saved[1], timestamp: second.saved[2] }],
					]),
					onlyNamedLogs: true,
					trackPositions: true,
				});
				for (const entry of fromSecond) {
					const place = fromSecond.lastPlaceBefore();
					if (entry.endTxn)
						assert.deepStrictEqual([place.sequence, place.offset, entry.txnLogKey], continuous.get(entry.txnLogKey));
				}
				// a file whose start can not be found stops the range's positions in that log, and nothing else
				const findFileStart = store.fileStart;
				store.fileStart = () => {
					throw new Error('no file');
				};
				const failing = store.getRange({
					startPositions: new Map([['files', LOG_START]]),
					onlyNamedLogs: true,
					trackPositions: true,
				});
				let returned = 0;
				let unnamed = 0;
				for (const _entry of failing) {
					returned++;
					if (!failing.lastPlaceBefore()) unnamed++;
				}
				store.fileStart = findFileStart;
				assert.ok(returned > 0 && unnamed > 0 && unnamed < returned);
				// a place between transactions, once found, is found again without reading the log
				const last = transactions.at(-1);
				const fileStart = store.fileStart(log, last.end.sequence);
				store.knownPositions.clear();
				store.transactionBefore(log, fileStart);
				let queries = 0;
				const counted = {
					name: log.name,
					getStats: () => log.getStats(),
					query: (options) => (queries++, log.query(options)),
				};
				store.transactionBefore(counted, fileStart);
				assert.strictEqual(queries, 0);
			} finally {
				rootStore.close();
				rmSync(scratch, { recursive: true, force: true });
			}
		});

		it('name a log none of whose transactions is retained by the start of the file its next one goes to', async () => {
			const scratch = mkdtempSync(join(tmpdir(), 'harper-log-positions-purged-'));
			let rootStore = new RocksDatabase(scratch, { transactionLogMaxSize: 128 }).open();
			try {
				let store = openAuditStore(rootStore);
				let log = rootStore.useLog('idle');
				store.loadLogs();
				const vector = (positions) => ({ ...positionSource(store), positions: new Map(Object.entries(positions)) });
				assert.deepStrictEqual(store.committedHead(log), LOG_START, 'never written');
				await rootStore.transaction(async (transaction) => {
					log.addEntry(Buffer.alloc(40, 1), transaction.id);
					rootStore.putSync('a', 1, { transaction });
				});
				rootStore.flushSync();
				rootStore.purgeLogs({ before: Date.now() + 100_000 });
				assert.strictEqual(log.getStats().fileCount, 0);
				const head = store.committedHead(log);
				assert.strictEqual(head.timestamp, 0);
				assert.ok(head.sequence > 1);
				const frontier = [head.sequence, 0, 0];
				// the log's sequence survives a restart, so a purged log is still told apart from a new one
				rootStore.close();
				rootStore = new RocksDatabase(scratch, { transactionLogMaxSize: 128 }).open();
				store = openAuditStore(rootStore);
				log = rootStore.useLog('idle');
				store.loadLogs();
				assert.deepStrictEqual(store.committedHead(log), head);
				assert.deepStrictEqual(planLogRead(store, vector({ idle: frontier }), vector({ idle: frontier })).plans, []);
				// the zero position the log had before it was written is not usable: what it held is gone
				assert.throws(
					() => planLogRead(store, vector({ idle: [0, 0, 0] }), vector({ idle: frontier })),
					(error) => refusal(error, { idle: 'purged' })
				);
				await rootStore.transaction(async (transaction) => {
					log.addEntry(Buffer.alloc(40, 2), transaction.id);
					rootStore.putSync('b', 1, { transaction });
				});
				const after = store.committedHead(log);
				const read = planLogRead(
					store,
					vector({ idle: frontier }),
					vector({ idle: [after.sequence, after.offset, after.timestamp] })
				);
				assert.strictEqual(read.plans.length, 1);
				assert.deepStrictEqual(read.plans[0].start, LOG_START);
			} finally {
				rootStore.close();
				rmSync(scratch, { recursive: true, force: true });
			}
		});

		it('are refused while a log of the database has stopped on a read failure', async () => {
			const T = tableInOwnDatabase();
			const ordinary = await T.subscribe({ omitCurrent: true, listener: () => {} });
			T.auditStore.subscriptionLogRange.failedLogs.add('a-peer');
			try {
				await assert.rejects(
					() => T.subscribe({ omitCurrent: true, logPositions: true }),
					ResumeHistoryUnavailableError
				);
			} finally {
				T.auditStore.subscriptionLogRange.failedLogs.delete('a-peer');
				ordinary.end();
			}
		});

		it('are refused, leaving nothing registered, when the logs of the database can not be listed', async () => {
			const T = tableInOwnDatabase();
			const keeper = await T.subscribe({ omitCurrent: true, listener: () => {} });
			const envs = keeper.subscriptions.tables.envs;
			const active = envs.activeCount;
			const rootStore = T.auditStore.rootStore;
			const listLogs = rootStore.listLogs;
			rootStore.listLogs = () => {
				throw new Error('could not list the logs');
			};
			try {
				await assert.rejects(
					async () => T.subscribe({ omitCurrent: true, logPositions: true, listener: () => {} }),
					/could not list the logs/
				);
			} finally {
				rootStore.listLogs = listLogs;
			}
			assert.strictEqual(envs.activeCount, active);
			keeper.end();
		});

		it('leave a transaction delimiter untagged', async () => {
			const T = tableInOwnDatabase();
			const tracked = collector();
			const subscription = await T.subscribe({
				omitCurrent: true,
				logPositions: true,
				supportsTransactions: true,
				listener: tracked,
			});
			await T.put('a', { value: 'a' });
			await waitFor(() => tracked.events.some((event) => event.type === 'end_txn'));
			for (const event of tracked.events) {
				if (event.type === 'end_txn') assert.strictEqual(event.logPosition, undefined);
				else assert.ok(event.logPosition);
			}
			subscription.end();
		});

		it('end the subscription at the next event after live delivery passes over an entry it can not read', async () => {
			const T = tableInOwnDatabase();
			const tracked = collector();
			const subscription = await T.subscribe({ omitCurrent: true, logPositions: true, listener: tracked });
			await T.put('a', { value: 'a' });
			await waitFor(() => tracked.values().includes('a'));
			const rootStore = T.auditStore.rootStore;
			await rootStore.transaction(async (transaction) => {
				transaction.useLog('local').addEntry(Buffer.from([0xff, 0xff, 0xff]));
				rootStore.putSync('not-a-record', 1, { transaction });
			});
			await T.put('b', { value: 'b' });
			await waitFor(() => subscription.closed || subscription.subscriptions == null);
			assert.ok(!tracked.values().includes('b'), 'nothing is delivered past what was missed');
		});

		it('are the same live and read, and pass a transaction only at its last entry', async () => {
			const T = tableInOwnDatabase();
			const from = T.getLogHeads();
			const tracked = collector();
			const subscription = await T.subscribe({ omitCurrent: true, logPositions: true, listener: tracked });
			await transaction(async (txn) => {
				await T.put('a', { value: 'a' }, txn);
				await T.put('b', { value: 'b' }, txn);
			});
			await T.put('c', { value: 'c' });
			await waitFor(() => tracked.values().includes('c'));
			const [ab, c] = transactionsOf(localLog(T));
			const positions = (events) => events.map((event) => [event.value.value, event.logPosition]);
			const expected = [
				['a', from.positions.get('local')],
				['b', ab.saved],
				['c', c.saved],
			];
			assert.deepStrictEqual(positions(tracked.events), expected);
			assert.deepStrictEqual(positions(read(T, { from }).events), expected);
			subscription.end();
		});

		it('resume a consumer that stopped part way through a transaction with all of it', async () => {
			const T = tableInOwnDatabase();
			await T.put('seed', { value: 'seed' });
			const tracked = collector();
			const subscription = await T.subscribe({ omitCurrent: true, logPositions: true, listener: tracked });
			await transaction(async (txn) => {
				await T.put('a', { value: 'a' }, txn);
				await T.put('b', { value: 'b' }, txn);
			});
			await T.put('c', { value: 'c' });
			await waitFor(() => tracked.values().includes('c'));
			subscription.end();
			const heads = T.getLogHeads();
			const resumeAfter = (value) => {
				const saved = tracked.events.find((event) => event.value.value === value);
				return values(read(T, { from: { ...heads, positions: new Map([['local', saved.logPosition]]) } }).events);
			};
			assert.deepStrictEqual(resumeAfter('a'), ['a', 'b', 'c'], 'stopped after its first record');
			assert.deepStrictEqual(resumeAfter('b'), ['c'], 'received it whole');
			assert.deepStrictEqual(resumeAfter('c'), [], 'a one-record transaction is not delivered again');
		});

		it("deliver again, once, a record's change whose transaction ended on another record", async () => {
			const T = tableInOwnDatabase();
			await T.put('seed', { value: 'seed' });
			const tracked = collector();
			const subscription = await T.subscribe({ id: 'a', omitCurrent: true, logPositions: true, listener: tracked });
			await transaction(async (txn) => {
				await T.put('a', { value: 'a' }, txn);
				await T.put('b', { value: 'b' }, txn);
			});
			await waitFor(() => tracked.values().includes('a'));
			subscription.end();
			const [seed] = transactionsOf(localLog(T));
			assert.deepStrictEqual(tracked.events[0].logPosition, seed.saved, 'it never got the end of the transaction');
			const heads = T.getLogHeads();
			const again = read(T, {
				from: { ...heads, positions: new Map([['local', tracked.events[0].logPosition]]) },
				id: 'a',
			});
			assert.deepStrictEqual(values(again.events), ['a']);
			// where the read ended is where a consumer goes on from
			assert.deepStrictEqual(values(read(T, { from: again.through, id: 'a' }).events), []);
		});

		it('end the subscription at the first event after an entry it missed, having delivered those before', async () => {
			const T = tableInOwnDatabase();
			const tracked = collector();
			const subscription = await T.subscribe({ omitCurrent: true, logPositions: true, listener: tracked });
			// registered after it, so it sees each entry after the positioned subscription did
			const missing = await T.subscribe({
				omitCurrent: true,
				listener: (event) => {
					// stands in for an entry between the two the broadcast could not read
					if (event.value?.value === 'first') T.auditStore.subscriptionLogRange.failedLogs.add('a-peer');
				},
			});
			try {
				await T.put('before', { value: 'before' });
				await waitFor(() => tracked.values().includes('before'));
				await transaction(async (txn) => {
					await T.put('first', { value: 'first' }, txn);
					await T.put('second', { value: 'second' }, txn);
				});
				await waitFor(() => subscription.subscriptions == null);
				assert.deepStrictEqual(tracked.values(), ['before', 'first']);
			} finally {
				T.auditStore.subscriptionLogRange.failedLogs.delete('a-peer');
				missing.end();
			}
		});

		it('end the subscription at the end of a pass that missed an entry, with nothing more for it', async () => {
			const T = tableInOwnDatabase();
			const Other = table({
				table: `Other${sequence}`,
				database: `log_positions_api_LogPositionsApi${sequence}`,
				audit: true,
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
			});
			const subscription = await T.subscribe({ omitCurrent: true, logPositions: true, listener: () => {} });
			T.auditStore.subscriptionLogRange.failedLogs.add('a-peer');
			try {
				await Other.put('elsewhere', { value: 1 });
				await waitFor(() => subscription.subscriptions == null);
			} finally {
				T.auditStore.subscriptionLogRange.failedLogs.delete('a-peer');
			}
		});

		it('cost a pass nothing for a subscription that registered between passes and receives none of it', async () => {
			const T = tableInOwnDatabase();
			const Other = table({
				table: `Other${sequence}`,
				database: `log_positions_api_LogPositionsApi${sequence}`,
				audit: true,
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
			});
			const subscription = await T.subscribe({ omitCurrent: true, logPositions: true, listener: () => {} });
			const others = collector();
			const other = await Other.subscribe({ omitCurrent: true, listener: others });
			try {
				await Other.put('first', { value: 'first' });
				await waitFor(() => others.values().includes('first'));
				let checks = 0;
				const positioned = subscription.subscriptions.tables.envs.positioned;
				const iterate = positioned[Symbol.iterator].bind(positioned);
				positioned[Symbol.iterator] = () => (checks++, iterate());
				await Other.put('second', { value: 'second' });
				await Other.put('third', { value: 'third' });
				await waitFor(() => others.values().includes('third'));
				assert.strictEqual(checks, 0);
				// nor does another registration, whose drain is a pass too
				(await T.subscribe({ omitCurrent: true, logPositions: true, listener: () => {} })).end();
				assert.strictEqual(checks, 0);
			} finally {
				subscription.end();
				other.end();
			}
		});

		it('end a subscription at a missed entry that brings the count back to one checked before it registered', async () => {
			const T = tableInOwnDatabase();
			const Other = table({
				table: `Other${sequence}`,
				database: `log_positions_api_LogPositionsApi${sequence}`,
				audit: true,
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
			});
			const earlier = await T.subscribe({ omitCurrent: true, logPositions: true, listener: () => {} });
			T.auditStore.subscriptionLogRange.failedLogs.add('a-peer');
			await Other.put('one', { value: 1 });
			await waitFor(() => earlier.subscriptions == null);
			// the database's last subscription ended, so this one starts a range that has missed nothing yet
			const later = await T.subscribe({ omitCurrent: true, logPositions: true, listener: () => {} });
			const range = T.auditStore.subscriptionLogRange;
			assert.strictEqual(range.failedLogs.size, 0);
			range.failedLogs.add('a-peer');
			try {
				await Other.put('two', { value: 2 });
				await waitFor(() => later.subscriptions == null);
			} finally {
				range.failedLogs.delete('a-peer');
			}
		});

		it('tag a transaction that reuses the key of the one a subscription registered just after', async () => {
			const T = tableInOwnDatabase();
			const peer = getIdOfRemoteNode('redelivering-peer', T.auditStore);
			const logKey = Date.now();
			const tracked = collector();
			let late;
			const starter = await T.subscribe({
				omitCurrent: true,
				supportsTransactions: true,
				listener: (event) => {
					// the pass has dispatched the whole transaction and has not finished
					if (event.type === 'end_txn' && !late)
						late = T.subscribe({ omitCurrent: true, logPositions: true, listener: tracked });
				},
			});
			try {
				await applyFromOrigin(T, peer, logKey, 'p1');
				await waitFor(() => late);
				await applyFromOrigin(T, peer, logKey, 'p2');
				await waitFor(() => tracked.values().includes('p2'));
				const [event] = tracked.events.filter((event) => event.value?.value === 'p2');
				assert.strictEqual(event.logName, 'redelivering-peer');
				assert.ok(event.logPosition);
			} finally {
				starter.end();
				(await late)?.end();
			}
		});

		it('end the subscription at the next event once a log stopped on a read failure', async () => {
			const T = tableInOwnDatabase();
			const tracked = collector();
			const subscription = await T.subscribe({ omitCurrent: true, logPositions: true, listener: tracked });
			await T.put('a', { value: 'a' });
			await waitFor(() => tracked.values().includes('a'));
			T.auditStore.subscriptionLogRange.failedLogs.add('a-peer');
			try {
				await T.put('b', { value: 'b' });
				await waitFor(() => subscription.subscriptions == null);
				assert.ok(!tracked.values().includes('b'));
			} finally {
				T.auditStore.subscriptionLogRange.failedLogs.delete('a-peer');
			}
		});

		for (const [option, value] of [
			['startTime', 1],
			['previousCount', 3],
			['databaseGeneration', 'g'],
			['crossThreads', false],
		])
			it(`are refused with ${option}`, async () => {
				const T = tableInOwnDatabase();
				await assert.rejects(() => T.subscribe({ logPositions: true, [option]: value }), { statusCode: 400 });
			});
	});

	describe('committed heads', () => {
		it('name the last transaction of every log, with the node and database generation', async () => {
			const T = tableInOwnDatabase();
			const peerName = `peer-${sequence}`;
			const peer = getIdOfRemoteNode(peerName, T.auditStore);
			await T.put('a', { value: 'a' });
			await applyFromOrigin(T, peer, Date.now(), 'p');
			T.auditStore.loadLogs();
			const heads = T.getLogHeads();
			assert.strictEqual(heads.node, getThisNodeName());
			assert.strictEqual(heads.generation, getDatabaseGeneration(T.auditStore).id);
			assert.deepStrictEqual(heads.positions.get('local'), transactionsOf(localLog(T)).at(-1).saved);
			const peerLog = T.auditStore.logByName.get(peerName);
			assert.deepStrictEqual(heads.positions.get(peerName), transactionsOf(peerLog).at(-1).saved);
			assert.deepStrictEqual(T.getLogHeads(), heads, 'an idle log keeps its head');
		});

		it('name a transaction that follows one whose end was lost by where it starts itself', async () => {
			const T = tableInOwnDatabase();
			await T.put('torn', { value: 'torn' });
			await T.put('whole', { value: 'whole' });
			const log = localLog(T);
			const [torn, whole] = transactionsOf(log).slice(-2);
			const tornLog = withLostEnd(log, torn.key);
			T.auditStore.knownPositions.delete('local');
			try {
				const head = T.auditStore.positionBefore(tornLog, whole.end);
				assert.deepStrictEqual(
					[head.sequence, head.offset, head.timestamp],
					[torn.end.sequence, torn.end.offset, whole.key]
				);
				assert.deepStrictEqual(T.auditStore.positionAfter(log, head), whole.end);
			} finally {
				T.auditStore.knownPositions.delete('local');
			}
		});

		it('name a transaction appended after a log ended inside one by where it starts itself', async () => {
			const T = tableInOwnDatabase();
			await T.put('first', { value: 'first' });
			await T.put('torn', { value: 'torn' });
			const log = localLog(T);
			const [first, torn] = transactionsOf(log).slice(-2);
			const tornLog = withLostEnd(log, torn.key);
			T.auditStore.knownPositions.delete('local');
			try {
				assert.strictEqual(T.auditStore.positionBefore(tornLog, torn.end).timestamp, first.key);
				await T.put('whole', { value: 'whole' });
				const whole = transactionsOf(log).at(-1);
				const head = T.auditStore.positionBefore(tornLog, whole.end);
				assert.deepStrictEqual(
					[head.sequence, head.offset, head.timestamp],
					[torn.end.sequence, torn.end.offset, whole.key]
				);
			} finally {
				T.auditStore.knownPositions.delete('local');
			}
		});

		it('name the start of a log nothing was written to', () => {
			const T = tableInOwnDatabase();
			T.auditStore.ensureLogExists(`empty-${sequence}`);
			assert.deepStrictEqual(T.getLogHeads().positions.get(`empty-${sequence}`), [0, 0, 0]);
		});

		it('are refused once the calling context reads the database, whose snapshot can be older', async () => {
			const T = tableInOwnDatabase();
			await T.put('a', { value: 'a' });
			await transaction(async (txn) => {
				T.getLogHeads();
				await T.get('a', txn);
				assert.throws(() => T.getLogHeads(), { statusCode: 409 });
			});
		});
	});

	describe('a read from positions', () => {
		it('returns what follows the positions, up to the heads, as subscribe delivers it, and where it ended', async () => {
			const T = tableInOwnDatabase();
			await T.put('a', { value: 'a' });
			const tracked = collector();
			const publisher = await T.subscribe({ omitCurrent: true, logPositions: true, listener: tracked });
			await T.put('b', { value: 'b' });
			await T.put('c', { value: 'c' });
			await waitFor(() => tracked.values().includes('c'));
			const [b, c] = tracked.events;
			const from = { ...T.getLogHeads(), positions: new Map([['local', b.logPosition]]) };
			const { events, through } = read(T, { from });
			assert.deepStrictEqual(
				events.map((event) => [event.value.value, event.type, event.logName, event.logPosition]),
				[['c', 'put', 'local', c.logPosition]]
			);
			assert.deepStrictEqual(
				through.positions.get('local'),
				c.logPosition,
				'a read from the transaction before ends where the publisher put the next one'
			);
			publisher.end();
		});

		it('stops at a given through, and reads nothing past it', async () => {
			const T = tableInOwnDatabase();
			await T.put('a', { value: 'a' });
			const start = T.getLogHeads();
			await T.put('b', { value: 'b' });
			const middle = T.getLogHeads();
			await T.put('c', { value: 'c' });
			assert.deepStrictEqual(values(read(T, { from: start, through: middle }).events), ['b']);
			assert.deepStrictEqual(values(read(T, { from: middle }).events), ['c']);
			assert.deepStrictEqual(read(T, { from: middle, through: middle }).events, []);
			assert.throws(() => T.readLogEvents({ from: middle, through: start }), { statusCode: 400 });
		});

		it('reads one record, or a record’s children', async () => {
			const T = tableInOwnDatabase();
			const from = T.getLogHeads();
			await T.put('one', { value: 'one' });
			await T.put('two', { value: 'two' });
			await T.put(['one', 'child'], { value: 'child' });
			await T.put(['one', 'child', 'grandchild'], { value: 'grandchild' });
			assert.deepStrictEqual(values(read(T, { from, id: 'one' }).events), ['one']);
			assert.deepStrictEqual(values(read(T, { from, id: 'one/', isCollection: true }).events), ['child', 'grandchild']);
			assert.deepStrictEqual(values(read(T, { from, id: 'one/', isCollection: true, onlyChildren: true }).events), [
				'child',
			]);
			assert.deepStrictEqual(values(read(T, { from }).events), ['one', 'two', 'child', 'grandchild']);
		});

		it('returns a transaction appended after the position with a lower key, which a read by key skips', async () => {
			const T = tableInOwnDatabase();
			const peerName = `peer-${sequence}`;
			const peer = getIdOfRemoteNode(peerName, T.auditStore);
			const base = Date.now();
			await applyFromOrigin(T, peer, base + 10, 'k10');
			await applyFromOrigin(T, peer, base + 50, 'k50');
			const from = T.getLogHeads();
			// committed later than k50, with a lower key
			await applyFromOrigin(T, peer, base + 40, 'k40');
			const { events } = read(T, { from: { ...from, positions: new Map([[peerName, from.positions.get(peerName)]]) } });
			assert.deepStrictEqual(values(events), ['k40']);
		});

		it('omits a version a later commit to the record superseded', async () => {
			const T = tableInOwnDatabase();
			const from = T.getLogHeads();
			await T.put('a', { value: 'first' });
			await T.put('b', { value: 'b' });
			await T.put('a', { value: 'second' });
			assert.deepStrictEqual(values(read(T, { from }).events), ['b', 'second']);
		});

		it('loses nothing a state read after the heads misses: a write during it is above the heads', async () => {
			const T = tableInOwnDatabase();
			for (let index = 0; index < 50; index++) await T.put(`r${index}`, { value: `r${index}` });
			const heads = T.getLogHeads();
			const state = new Set();
			let wrote;
			for (const record of T.search({})) {
				state.add(record.value);
				if (!wrote) wrote = T.put('during', { value: 'during' });
			}
			await wrote;
			const replay = values(read(T, { from: heads }).events);
			assert.ok(state.has('during') || replay.includes('during'), 'the write during the state read is delivered');
			assert.deepStrictEqual(replay, ['during']);
			for (let index = 0; index < 50; index++) assert.ok(state.has(`r${index}`));
		});

		it('is refused at a reload of the table, whose copied rows have no history to read', async () => {
			const T = tableInOwnDatabase();
			const from = T.getLogHeads();
			await T.put('a', { value: 'a' });
			await T.writeReloadMarker();
			const yielded = [];
			assert.throws(() => {
				for (const event of T.readLogEvents({ from })) yielded.push(event.value?.value);
			}, ResumeHistoryUnavailableError);
			assert.deepStrictEqual(yielded, ['a']);
		});

		it('reads a log named with the start position from its first transaction', async () => {
			const T = tableInOwnDatabase();
			await T.put('a', { value: 'a' });
			const heads = T.getLogHeads();
			const { events } = read(T, { from: { ...heads, positions: new Map([['local', [0, 0, 0]]]) } });
			assert.deepStrictEqual(values(events), ['a']);
		});

		it('scopes a read to what live delivery routes to the same subscription', async () => {
			const T = tableInOwnDatabase();
			const scopes = [
				{ id: 'a', isCollection: true },
				{ id: 'a/', isCollection: true },
				{ id: 'a/', isCollection: true, onlyChildren: true },
				{ id: ['a', null], isCollection: true },
				{ id: 'a' },
			];
			const live = [];
			for (const scope of scopes) {
				const listener = collector();
				live.push({ scope, listener, subscription: await T.subscribe({ ...scope, omitCurrent: true, listener }) });
			}
			// one broadcast pass delivers each write to every subscription, so the whole table's seeing the last is enough
			const everything = collector();
			const all = await T.subscribe({ omitCurrent: true, listener: everything });
			const from = T.getLogHeads();
			for (const id of ['a', 'a/child', 'ab', 'a/child/deeper', 'last']) await T.put(id, { value: id });
			await T.put(['a', 'last'], { value: 'a/last' });
			await waitFor(() => everything.values().includes('a/last'));
			all.end();
			for (const { scope, listener, subscription } of live) {
				subscription.end();
				assert.deepStrictEqual(values(read(T, { from, ...scope }).events), listener.values(), JSON.stringify(scope));
			}
			assert.deepStrictEqual(live[1].listener.values(), ['a/child', 'a/child/deeper', 'a/last']);
		});

		it('refuses a through before from, and returns its own copy of where it ended', async () => {
			const T = tableInOwnDatabase();
			const empty = T.getLogHeads();
			await T.put('a', { value: 'a' });
			const afterA = T.getLogHeads();
			assert.throws(() => T.readLogEvents({ from: afterA, through: empty }), { statusCode: 400 });
			await T.put('b', { value: 'b' });
			const through = T.getLogHeads();
			const result = T.readLogEvents({ from: afterA, through });
			const ended = [...result.through.positions.get('local')];
			through.positions.get('local')[1] = 0;
			assert.deepStrictEqual(result.through.positions.get('local'), ended);
			assert.deepStrictEqual(values([...result]), ['b']);
		});

		it('closes what it opened when the caller stops early', async () => {
			const T = tableInOwnDatabase();
			const from = T.getLogHeads();
			await T.put('a', { value: 'a' });
			await T.put('b', { value: 'b' });
			const getRange = T.auditStore.getRange;
			let closed = 0;
			T.auditStore.getRange = function (options) {
				const range = getRange.call(this, options);
				const close = range.close;
				range.close = () => {
					closed++;
					close();
				};
				return range;
			};
			try {
				for (const event of T.readLogEvents({ from })) {
					assert.strictEqual(event.value.value, 'a');
					break;
				}
				assert.strictEqual(closed, 1);
			} finally {
				T.auditStore.getRange = getRange;
			}
		});

		for (const [property, damaged] of [
			['recordId', undefined],
			['recordId', null],
			['type', undefined],
		])
			it(`fails when a record of the table has a ${property} it can not read (${damaged})`, async () => {
				const T = tableInOwnDatabase();
				const from = T.getLogHeads();
				await T.put('a', { value: 'a' });
				const getRange = T.auditStore.getRange;
				T.auditStore.getRange = function (options) {
					const range = getRange.call(this, options);
					const iterate = range[Symbol.iterator].bind(range);
					range[Symbol.iterator] = function* () {
						const iterator = iterate();
						for (let next = iterator.next(); !next.done; next = iterator.next())
							yield Object.defineProperty(Object.create(next.value), property, { value: damaged });
					};
					return range;
				};
				try {
					assert.throws(() => [...T.readLogEvents({ from })], ResumeHistoryUnavailableError);
				} finally {
					T.auditStore.getRange = getRange;
				}
			});

		it('is refused on a table without auditing, whose writes leave no log entry', () => {
			const T = table({
				table: `Unaudited${++sequence}`,
				database: `log_positions_api_unaudited_${sequence}`,
				audit: false,
				attributes: [{ name: 'id', isPrimaryKey: true }],
			});
			assert.throws(() => T.getLogHeads(), { statusCode: 400, message: /auditing/ });
			assert.throws(() => T.readLogEvents({ from: { node: 'a', generation: 'g', positions: new Map() } }), {
				statusCode: 400,
			});
		});

		it('is refused without a request', () => {
			const T = tableInOwnDatabase();
			assert.throws(() => T.readLogEvents(), { statusCode: 400 });
		});

		it('stops at a record it can not read, having yielded those before it with the position before them', async () => {
			const T = tableInOwnDatabase();
			const from = T.getLogHeads();
			await transaction(async (txn) => {
				await T.put('first', { value: 'first' }, txn);
				await T.put('second', { value: 'second' }, txn);
			});
			const getRange = T.auditStore.getRange;
			T.auditStore.getRange = function (options) {
				const range = getRange.call(this, options);
				const iterate = range[Symbol.iterator].bind(range);
				range[Symbol.iterator] = function* () {
					const iterator = iterate();
					for (let next = iterator.next(); !next.done; next = iterator.next())
						yield next.value.recordId === 'second'
							? Object.defineProperty(Object.create(next.value), 'recordId', { value: undefined })
							: next.value;
				};
				return range;
			};
			const yielded = [];
			try {
				assert.throws(() => {
					for (const event of T.readLogEvents({ from })) yielded.push(event);
				}, ResumeHistoryUnavailableError);
				assert.deepStrictEqual(
					yielded.map((event) => [event.value.value, event.logPosition]),
					[['first', from.positions.get('local')]]
				);
			} finally {
				T.auditStore.getRange = getRange;
			}
		});

		it('checks a file-start through as it checks a from', async () => {
			const T = tableInOwnDatabase();
			await T.put('a', { value: 'a' });
			const heads = T.getLogHeads();
			const [sequenceNumber] = heads.positions.get('local');
			assert.throws(
				() =>
					T.readLogEvents({
						from: { ...heads, positions: new Map([['local', [0, 0, 0]]]) },
						through: { ...heads, positions: new Map([['local', [sequenceNumber + 5, 0, 0]]]) },
					}),
				(error) => refusal(error, { local: 'not-found' })
			);
			// a file the log has not started is no position either
			assert.throws(
				() => T.readLogEvents({ from: { ...heads, positions: new Map([['local', [sequenceNumber + 1, 0, 0]]]) } }),
				(error) => refusal(error, { local: 'not-found' })
			);
			assert.throws(
				() =>
					T.readLogEvents({
						from: heads,
						through: { ...heads, positions: new Map([['local', [sequenceNumber, 0, 0]]]) },
					}),
				{ statusCode: 400 }
			);
		});

		it('reads nothing for an empty from', () => {
			const T = tableInOwnDatabase();
			const { events, through } = read(T, { from: { ...T.getLogHeads(), positions: new Map() } });
			assert.deepStrictEqual(events, []);
			assert.strictEqual(through.positions.size, 0);
		});

		describe('reports a position it can not read from, and reads nothing by key', () => {
			async function written() {
				const T = tableInOwnDatabase();
				await T.put('a', { value: 'a' });
				const heads = T.getLogHeads();
				await T.put('b', { value: 'b' });
				const reads = [];
				const getRange = T.auditStore.getRange;
				T.auditStore.getRange = function (options) {
					reads.push(options);
					return getRange.call(this, options);
				};
				const through = T.getLogHeads();
				const unusable = (from, reasons) => {
					assert.throws(
						() => T.readLogEvents({ from, through }),
						(error) => refusal(error, reasons)
					);
					assert.deepStrictEqual(reads, [], 'nothing was read');
				};
				return { T, heads, through, unusable, restore: () => (T.auditStore.getRange = getRange) };
			}

			it('whose transaction fails its fingerprint check', async () => {
				const { heads, unusable, restore } = await written();
				const [sequenceNumber, offset, timestamp] = heads.positions.get('local');
				unusable(
					{ ...heads, positions: new Map([['local', [sequenceNumber, offset, timestamp + 1]]]) },
					{
						local: 'not-found',
					}
				);
				restore();
			});

			it('saved on another node or in another database generation', async () => {
				const { heads, unusable, restore } = await written();
				unusable({ ...heads, node: 'another-node' }, { local: 'node' });
				unusable({ ...heads, generation: 'another-generation' }, { local: 'generation' });
				restore();
			});

			it('in a file that was purged', async () => {
				const { T, heads, unusable, restore } = await written();
				const log = localLog(T);
				const getStats = log.getStats;
				const stats = () => ({ ...getStats.call(log), oldestSequenceNumber: 2 });
				const index = T.auditStore.nodeLogs.indexOf(log);
				const standIn = {
					name: log.name,
					getStats: stats,
					query: (options) =>
						options.startPosition
							? {
									position: options.startPosition,
									next() {
										throw new RangeError('purged');
									},
									close() {},
								}
							: log.query(options),
				};
				T.auditStore.logByName.set('local', standIn);
				T.auditStore.nodeLogs[index] = standIn;
				try {
					unusable(heads, { local: 'purged' });
					unusable({ ...heads, positions: new Map([['local', [0, 0, 0]]]) }, { local: 'purged' });
				} finally {
					T.auditStore.logByName.set('local', log);
					T.auditStore.nodeLogs[index] = log;
					restore();
				}
			});

			it('in a file retention removed, even while a reader still maps it, or once no file is left', async () => {
				const { T, heads, unusable, restore } = await written();
				const log = localLog(T);
				const index = T.auditStore.nodeLogs.indexOf(log);
				let stats = { oldestSequenceNumber: heads.positions.get('local')[0] + 1 };
				const standIn = {
					name: log.name,
					getStats: () => ({ ...log.getStats(), ...stats }),
					query: (options) => log.query(options),
				};
				T.auditStore.logByName.set('local', standIn);
				T.auditStore.nodeLogs[index] = standIn;
				try {
					unusable(heads, { local: 'purged' });
					stats = { oldestSequenceNumber: 0, currentSequenceNumber: 4 };
					unusable({ ...heads, positions: new Map([['local', [0, 0, 0]]]) }, { local: 'purged' });
				} finally {
					T.auditStore.logByName.set('local', log);
					T.auditStore.nodeLogs[index] = log;
					restore();
				}
			});

			it('in the oldest file, purged after planning as the read opens it, hand out nothing', async () => {
				const { T, heads, through, restore } = await written();
				restore();
				const log = localLog(T);
				const index = T.auditStore.nodeLogs.indexOf(log);
				let purged = false;
				const standIn = {
					name: log.name,
					getStats: () => {
						const stats = log.getStats();
						return purged ? { ...stats, oldestSequenceNumber: stats.oldestSequenceNumber + 1 } : stats;
					},
					query: (options) => {
						// the read opens its reader, with no start position, when it sets up its range
						if (!options.startPosition) purged = true;
						return log.query(options);
					},
				};
				T.auditStore.logByName.set('local', standIn);
				T.auditStore.nodeLogs[index] = standIn;
				const events = [];
				try {
					assert.throws(() => {
						for (const event of T.readLogEvents({
							from: { ...heads, positions: new Map([['local', [0, 0, 0]]]) },
							through,
						}))
							events.push(event);
					}, ResumeHistoryUnavailableError);
					assert(purged, 'the purge happened after planning');
					assert.deepStrictEqual(events, [], 'nothing from a later file was handed out');
				} finally {
					T.auditStore.logByName.set('local', log);
					T.auditStore.nodeLogs[index] = log;
				}
			});

			it('whose place holds a corrupt frame', async () => {
				const { T, heads, unusable, restore } = await written();
				const log = localLog(T);
				const index = T.auditStore.nodeLogs.indexOf(log);
				const standIn = {
					name: log.name,
					getStats: () => log.getStats(),
					query: (options) =>
						options.startPosition
							? {
									position: options.startPosition,
									next() {
										throw Object.assign(new Error('corrupt frame'), { code: 'ERR_CORRUPT_FRAME' });
									},
									close() {},
								}
							: log.query(options),
				};
				T.auditStore.logByName.set('local', standIn);
				T.auditStore.nodeLogs[index] = standIn;
				try {
					unusable(heads, { local: 'not-found' });
				} finally {
					T.auditStore.logByName.set('local', log);
					T.auditStore.nodeLogs[index] = log;
					restore();
				}
			});

			it('that is malformed, or names a log this node does not have', async () => {
				const { heads, unusable, restore } = await written();
				unusable({ ...heads, positions: new Map([['local', [1, 2]]]) }, { local: 'malformed' });
				unusable({ ...heads, positions: new Map([['nowhere', [1, 13, 5]]]) }, { nowhere: 'unknown-log' });
				restore();
			});
		});

		it('refuses a vector that names a log by anything but a string', () => {
			const T = tableInOwnDatabase();
			const heads = T.getLogHeads();
			assert.throws(
				() => T.readLogEvents({ from: { ...heads, positions: new Map([[Symbol('local'), [0, 0, 0]]]) } }),
				(error) => error.statusCode === 400
			);
		});

		it('reads a log another thread created that this one has not been told of', async () => {
			const T = tableInOwnDatabase();
			const peerName = 'unannounced-peer';
			const peer = getIdOfRemoteNode(peerName, T.auditStore);
			await applyFromOrigin(T, peer, Date.now(), 'p1');
			const from = T.getLogHeads();
			await applyFromOrigin(T, peer, Date.now() + 1, 'p2');
			// as on a thread whose log registry has not caught up with the log
			T.auditStore.logByName.delete(peerName);
			const events = [
				...T.readLogEvents({ from: { ...from, positions: new Map([[peerName, from.positions.get(peerName)]]) } }),
			];
			assert.deepStrictEqual(values(events), ['p2']);
		});

		it('reads a named log after this node took the name of the peer it holds', async () => {
			const T = tableInOwnDatabase();
			const peerName = 'former-peer';
			await applyFromOrigin(T, getIdOfRemoteNode(peerName, T.auditStore), Date.now(), 'p1');
			const reload = () => {
				clearThisNodeName();
				invalidateNodeNames(T.auditStore);
				T.auditStore.nodeLogs = undefined;
			};
			const configured = env.get('node_hostname');
			try {
				env.setProperty('node_hostname', peerName);
				reload();
				const from = { ...T.getLogHeads(), positions: new Map([[peerName, [0, 0, 0]]]) };
				assert.deepStrictEqual(values(read(T, { from }).events), ['p1']);
			} finally {
				env.setProperty('node_hostname', configured);
				reload();
			}
		});

		it('refuses to read on past a transaction whose end was lost, whichever table follows it', async () => {
			const T = tableInOwnDatabase();
			const Other = table({
				table: `Other${sequence}`,
				database: `log_positions_api_LogPositionsApi${sequence}`,
				audit: true,
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
			});
			const from = T.getLogHeads();
			await T.put('torn', { value: 'torn' });
			await Other.put('elsewhere', { value: 'elsewhere' });
			const store = T.auditStore;
			const log = localLog(T);
			const [torn] = transactionsOf(log);
			// the log as the read finds it, its first transaction without an end
			const tornLog = withLostEnd(log, torn.key);
			const index = store.nodeLogs.indexOf(log);
			store.nodeLogs[index] = tornLog;
			store.logByName.set('local', tornLog);
			store.updates++;
			store.knownPositions.delete('local');
			const yielded = [];
			try {
				assert.throws(() => {
					for (const event of T.readLogEvents({ from })) yielded.push(event);
				}, ResumeHistoryUnavailableError);
				// what it yielded carries the position before the transaction, which a read from it delivers again
				assert.deepStrictEqual(
					yielded.map((event) => [event.value.value, event.logPosition]),
					[['torn', from.positions.get('local')]]
				);
			} finally {
				store.nodeLogs[index] = log;
				store.logByName.set('local', log);
				store.updates++;
				store.knownPositions.delete('local');
			}
		});

		it('reads a log on the retry after a thread failed to list the logs of the database', async () => {
			const T = tableInOwnDatabase();
			const from = T.getLogHeads();
			await T.put('a', { value: 'a' });
			const store = T.auditStore;
			// as on a thread that was told of the log but has not listed the database's logs yet
			store.nodeLogs = undefined;
			const useLog = store.rootStore.useLog;
			store.rootStore.useLog = () => {
				throw new Error('could not open a log');
			};
			try {
				assert.throws(() => [...T.readLogEvents({ from })], ResumeHistoryUnavailableError);
			} finally {
				store.rootStore.useLog = useLog;
			}
			assert.deepStrictEqual(values([...T.readLogEvents({ from })]), ['a']);
		});

		it('fails from the iterator when a log can not be read through to its bound', async () => {
			const T = tableInOwnDatabase();
			const from = T.getLogHeads();
			await T.put('a', { value: 'a' });
			const getRange = T.auditStore.getRange;
			T.auditStore.getRange = function (options) {
				const range = getRange.call(this, options);
				range.failedLogs.add('local');
				return range;
			};
			try {
				assert.throws(() => [...T.readLogEvents({ from })], ResumeHistoryUnavailableError);
			} finally {
				T.auditStore.getRange = getRange;
			}
		});
	});
});
