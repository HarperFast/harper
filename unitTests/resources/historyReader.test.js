const assert = require('node:assert');
const { setTimeout: delay } = require('node:timers/promises');
const { pack } = require('msgpackr');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor');
const { table } = require('#src/resources/databases');
const { transaction } = require('#src/resources/transaction');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { HistoryMemo, HistoryReader, ReplayReader } = require('#src/resources/historyReader');
const { getRecordAtTime, readAuditFrame } = require('#src/resources/crdt');
const {
	commitAuditMetadata,
	createAuditEntry,
	readAuditEntry,
	removeAuditEntry,
	raiseAuditFloor,
	ENTRY_DATAVIEW,
	getDatabaseGeneration,
} = require('#src/resources/auditStore');
const { ResumeHistoryUnavailableError } = require('#src/utility/errors/hdbError');
const { ResourceBridge } = require('#src/dataLayer/harperBridge/ResourceBridge');
const { getIdOfRemoteNode, getThisNodeId, invalidateNodeNames } = require('#src/resources/nodeIdMapping');
const { getThisNodeName } = require('#src/server/nodeName');
require('#src/server/serverHelpers/serverUtilities');

const lmdb = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
const database = 'bounded_history_reader';

describe('bounded history readers', function () {
	this.timeout(120_000);
	let sequence = 0;
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
	});
	function newTable(options = {}) {
		return table({
			database,
			table: `HistoryReader${++sequence}`,
			schemaDefined: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }, { name: 'name' }, { name: 'payload' }],
			...options,
		});
	}
	function entries(T) {
		return [...T.auditStore.getRange({ start: 1 })].filter((entry) => entry.tableId === T.tableId);
	}
	function plainHistory(T, id) {
		const result = [];
		for (const entry of T.auditStore.getRange({ start: 1 })) {
			if (entry.tableId !== T.tableId || (id !== undefined && entry.recordId !== id)) continue;
			if (['evict', 'reload', 'lockRelease', 'lockBarrier'].includes(entry.type)) continue;
			result.push({
				id: entry.recordId,
				type: entry.type,
				value: entry.getValue(T.primaryStore, true, entry.txnLogKey),
			});
		}
		return result;
	}
	const values = (history) => history.map(({ id, type, value }) => ({ id, type, value }));
	function meter(T) {
		const store = T.auditStore;
		let reads = 0;
		let logReads = 0;
		let windows = 0;
		const originals = new Map();
		for (const name of ['get', 'getSync', 'getRange', 'getBinary']) {
			const original = store[name];
			originals.set(name, original);
			store[name] = function (...args) {
				if (name === 'getRange') {
					if (args[0]?.snapshot !== false) {
						reads++;
						logReads++;
					}
					if (!args[0]?.exactStart && args[0]?.snapshot !== false) windows++;
				} else if (name === 'getBinary' || args[1] === T.tableId) {
					reads++;
					if (name !== 'getBinary') logReads++;
				}
				return original.apply(this, args);
			};
		}
		return {
			get reads() {
				return reads;
			},
			get logReads() {
				return logReads;
			},
			get windows() {
				return windows;
			},
			close() {
				for (const [name, original] of originals) store[name] = original;
			},
		};
	}

	for (const selection of ['record', 'table', 'operation']) {
		it(`uses bounded audit reads for 300 patches (${selection})`, async () => {
			const T = newTable();
			await T.put({ id: 'a', n: 0, name: 'start' });
			for (let i = 1; i <= 300; i++) {
				if (i === 151) await delay(130);
				await T.patch('a', { n: i });
			}
			const counter = meter(T);
			try {
				let history;
				if (selection === 'record') history = await T.getHistoryOfRecord('a');
				else if (selection === 'table') history = await Array.fromAsync(T.getHistory());
				else {
					const result = await new ResourceBridge().readAuditLog({
						schema: database,
						table: T.tableName,
						search_type: 'hash_value',
						search_values: ['a'],
					});
					history = result.a.map((entry) => ({ value: entry.records[0] }));
				}
				assert.strictEqual(history.length, 301);
				assert.deepStrictEqual(
					history.map((entry) => entry.value.n),
					Array.from({ length: 301 }, (_, i) => i)
				);
				assert(counter.reads < 300 * 10, `${counter.reads} audit reads for 300 patches`);
				if (selection !== 'table') assert(counter.windows >= 2, 'the listing must cross actual log-time windows');
			} finally {
				counter.close();
			}
		});
	}

	for (const schemaDefined of [true, false]) {
		it(`matches the plain rebuild for seeded random writes (schema: ${schemaDefined})`, async () => {
			const T = newTable({ schemaDefined });
			let seed = 0x6ac491;
			const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
			for (let i = 0; i < 80; i++) {
				const id = ['a', 'b', 'c'][Math.floor(random() * 3)];
				const choice = random();
				if (choice < 0.2) await T.put({ id, n: i, name: `put-${i}`, payload: { nested: [i, null] } });
				else if (choice < 0.3) await T.delete(id);
				else if (choice < 0.35) await T.invalidate(id);
				else if (choice < 0.4) await T.publish(id, { notice: i });
				else if (choice < 0.55) await T.patch(id, { n: { __op__: 'add', value: 1 } });
				else await T.patch(id, { n: i, name: `patch-${i}`, payload: { nested: [i, `v${i}`] } });
			}
			assert.deepStrictEqual(values(await Array.fromAsync(T.getHistory())), plainHistory(T));
			for (const id of ['a', 'b', 'c'])
				assert.deepStrictEqual(values(await T.getHistoryOfRecord(id)), plainHistory(T, id));
		});
	}

	it('keeps numeric and string ids separate', async () => {
		const T = newTable();
		await T.put({ id: 1, n: 0, name: 'numeric' });
		await T.put({ id: '1', n: 10, name: 'string' });
		for (let i = 0; i < 5; i++) {
			await T.patch(1, { n: i + 1 });
			await T.patch('1', { n: 20 + i });
		}
		assert.deepStrictEqual(values(await Array.fromAsync(T.getHistory())), plainHistory(T));
	});

	it('preserves the rebuild after a schemaless attribute strip', async () => {
		const T = newTable({ schemaDefined: false });
		await T.put({ id: 'a', n: 0, name: 'removed' });
		await T.patch('a', { name: 'also removed' });
		await new ResourceBridge().dropAttribute({ schema: database, table: T.tableName, attribute: 'name' });
		await T.patch('a', { n: 2 });
		assert.strictEqual(T.primaryStore.getEntry('a').value.name, undefined);
		assert.deepStrictEqual(values(await T.getHistoryOfRecord('a')), plainHistory(T, 'a'));
		assert.deepStrictEqual(values(await Array.fromAsync(T.getHistory())), plainHistory(T));
	});

	it('keeps invalidated stub histories on the rebuild path', async () => {
		const T = newTable({
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name', indexed: true }, { name: 'n' }],
		});
		await T.put({ id: 'a', n: 0, name: 'kept' });
		await T.patch('a', { n: 1 });
		await T.invalidate('a');
		await T.patch('a', { n: 2 });
		await T.patch('a', { n: 3 });
		assert.deepStrictEqual(values(await T.getHistoryOfRecord('a')), plainHistory(T, 'a'));
		assert.deepStrictEqual(values(await Array.fromAsync(T.getHistory())), plainHistory(T));
	});

	it('matches plain images after an out-of-order mapped-origin merge', async () => {
		const T = newTable();
		const origin = getIdOfRemoteNode(`history-reader-origin-${sequence}`, T.auditStore);
		const base = Date.now() + 86_400_000;
		await T.put('a', { id: 'a', n: 0 }, { timestamp: base });
		await T.patch('a', { n: 20 }, { timestamp: base + 2000 });
		const context = { source: {}, sourceApply: true, timestamp: base + 1000 };
		await transaction(context, async () => {
			const resource = await T.getResource('a', context);
			await resource._writeUpdate('a', { name: 'remote', n: 10 }, false, {
				isNotification: true,
				nodeId: origin,
				version: base + 1000,
			});
		});
		await T.patch('a', { n: 30 }, { timestamp: base + 3000 });
		assert.deepStrictEqual(values(await Array.fromAsync(T.getHistory())), plainHistory(T));
		const expected = new Map();
		for (const entry of T.auditStore.getRange({ start: 1 })) {
			if (entry.tableId === T.tableId)
				expected.set(lmdb ? entry.version : entry.txnLogKey, entry.getValue(T.primaryStore, true, entry.txnLogKey));
		}
		for (const entry of await T.getHistoryOfRecord('a'))
			assert.deepStrictEqual(entry.value, expected.get(entry.localTime));
	});

	it('preserves Date, Buffer, BigInt and nested values and isolates returned images', async () => {
		const T = newTable();
		await T.put({
			id: 'a',
			n: 0,
			payload: {
				date: new Date(123456789),
				bytes: Buffer.from('payload'),
				integer: 12345678901234567890n,
				nested: [{ value: 1 }],
			},
		});
		await T.patch('a', { n: 1 });
		await T.patch('a', { n: 2 });
		const expected = plainHistory(T);
		assert.deepStrictEqual(values(await T.getHistoryOfRecord('a')), expected);
		const reader = new HistoryReader(T.primaryStore, T.tableId, () => true);
		try {
			const patches = entries(T).filter((entry) => entry.type === 'patch');
			const first = reader.read(patches[0]);
			first.payload.bytes[0] = 0;
			first.payload.nested[0].value = 99;
			const second = reader.read(patches[1]);
			assert.deepStrictEqual(second, {
				id: 'a',
				n: 2,
				payload: {
					date: new Date(123456789),
					bytes: Buffer.from('payload'),
					integer: 12345678901234567890n,
					nested: [{ value: 1 }],
				},
			});
		} finally {
			reader.memo.close();
		}
	});

	it('keeps file-backed Blob values on the plain rebuild', async () => {
		const T = newTable({
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }, { name: 'blob', type: 'Blob' }],
		});
		const bytes = Buffer.alloc(25000, 7);
		await T.put({ id: 'a', n: 0, blob: new Blob([bytes]) });
		await T.patch('a', { n: 1 });
		await T.patch('a', { n: 2 });
		const history = await T.getHistoryOfRecord('a');
		assert.strictEqual(history.length, 3);
		for (const entry of history) {
			assert.strictEqual(typeof entry.value.blob.bytes, 'function');
			assert.deepStrictEqual(Buffer.from(await entry.value.blob.bytes()), bytes);
		}
	});

	for (const limits of [
		{ maxEntries: 1, maxBytes: 8 * 1024 * 1024 },
		{ maxEntries: 100, maxBytes: 64 },
	]) {
		it(`falls back within entry and byte bounds ${JSON.stringify(limits)}`, async () => {
			const T = newTable();
			await T.put({ id: 'a', n: 0, payload: 'x'.repeat(1000) });
			await T.patch('a', { n: 1 });
			await T.patch('a', { n: 2 });
			const reader = new HistoryReader(T.primaryStore, T.tableId, () => true, limits);
			try {
				for (const entry of entries(T)) {
					assert.deepStrictEqual(reader.read(entry), entry.getValue(T.primaryStore, true, entry.txnLogKey));
					assert(reader.memo.stats.entries <= limits.maxEntries);
					assert(reader.memo.stats.bytes <= limits.maxBytes);
				}
				assert.strictEqual(reader.memo.exhausted, true);
			} finally {
				reader.memo.close();
			}
			assert.strictEqual(reader.memo.stats.entries, 0);
			assert.strictEqual(reader.memo.stats.bytes, 0);
		});
	}

	it('does not retain an incomplete observed frame prefix', async function () {
		if (lmdb) this.skip();
		const T = newTable();
		await transaction(async () => {
			await T.put({ id: 'a', n: 0 });
			await T.patch('a', { n: 1 });
		});
		const frame = entries(T);
		assert.strictEqual(frame[0].endTxn, false);
		const memo = new HistoryMemo(T.primaryStore, T.tableId, {}, 'a');
		try {
			memo.beginRange();
			memo.observe(frame[0]);
			memo.finishRange();
			assert.strictEqual(memo.stats.entries, 0);
			const key = frame[0].txnLogKey;
			assert.deepStrictEqual(
				getRecordAtTime(undefined, key, T.primaryStore, T.tableId, 'a', 0, memo),
				getRecordAtTime(undefined, key, T.primaryStore, T.tableId, 'a', 0)
			);
		} finally {
			memo.close();
		}
	});

	it('does not reuse a duplicate same-key tail after endTxn', async function () {
		if (lmdb) this.skip();
		const T = newTable();
		await T.put({ id: 'a', n: 0 });
		await T.put({ id: 'a', n: 1 });
		const memo = new HistoryMemo(T.primaryStore, T.tableId, {}, 'a');
		try {
			const [first, second] = entries(T).map((entry) => memo.restore(memo.snapshot(entry)));
			assert(first.endTxn && second.endTxn);
			second.txnLogKey = first.txnLogKey;
			memo.beginRange();
			memo.observe(first);
			memo.observe(second);
			memo.finishRange();
			assert.strictEqual(memo.frame(memo.key('frame', 'a', first.txnLogKey, 0)), undefined);
			assert.strictEqual(memo.stats.entries, 0);
		} finally {
			memo.close();
		}
	});

	it('reuses the first observed origin only after the complete key boundary', function () {
		if (lmdb) this.skip();
		const T = newTable();
		const origins = ['z', 'a'].map((name) => getIdOfRemoteNode(`history-first-${sequence}-${name}`, T.auditStore));
		const memo = new HistoryMemo(T.primaryStore, T.tableId, {}, 'a');
		const frame = origins.map((nodeId, n) => {
			const entry = readAuditEntry(
				Buffer.from(
					createAuditEntry({
						type: 'put',
						tableId: T.tableId,
						recordId: 'a',
						nodeId,
						version: 1234,
						encodedRecord: Buffer.from(T.primaryStore.encoder.encode({ id: 'a', n })),
					})
				)
			);
			entry.txnLogKey = 1234;
			entry.endTxn = true;
			return entry;
		});
		const counter = meter(T);
		try {
			memo.beginRange();
			memo.observe(frame[0]);
			assert.strictEqual(memo.frame(memo.key('frame', 'a', 1234, origins[0])), undefined);
			assert.strictEqual(memo.frame(memo.key('frame', 'a', 1234)), undefined);
			memo.observe(frame[1]);
			memo.finishRange();
			for (const committedRef of [false, true]) {
				const selected = readAuditFrame(T.auditStore, T.tableId, 'a', 1234, undefined, committedRef, memo);
				assert.strictEqual(selected[0].nodeId, origins[0]);
				assert.strictEqual(selected[0].getValue(T.primaryStore).n, 0);
			}
			const other = readAuditFrame(T.auditStore, T.tableId, 'a', 1234, origins[1], true, memo);
			assert.strictEqual(other[0].nodeId, origins[1]);
			assert.strictEqual(other[0].getValue(T.primaryStore).n, 1);
			assert.strictEqual(counter.reads, 0);
		} finally {
			counter.close();
			memo.close();
		}
	});

	it('isolates memo origins, ids, visibility modes and calls', async () => {
		const T = newTable();
		await T.put({ id: 'a', n: 0 });
		const [entry] = entries(T);
		const first = new HistoryMemo(T.primaryStore, T.tableId);
		const second = new HistoryMemo(T.primaryStore, T.tableId);
		try {
			const key = first.key('frame', 'a', entry.txnLogKey, 0, true);
			first.rememberFrame(key, [first.snapshot(entry)], true);
			assert.strictEqual(first.frame(first.key('frame', 'a', entry.txnLogKey, 0, false)), undefined);
			assert.strictEqual(first.frame(first.key('frame', 'b', entry.txnLogKey, 0, true)), undefined);
			assert.strictEqual(first.frame(first.key('frame', 'a', entry.txnLogKey, undefined, true)), undefined);
			assert.strictEqual(second.frame(key), undefined);
			assert.strictEqual(first.frame(key)[0].recordId, 'a');
		} finally {
			first.close();
			second.close();
		}
	});

	it('ignores a foreign table context at a shared transaction key', async () => {
		const A = newTable();
		const B = newTable();
		await transaction(async () => {
			await A.put({ id: 'same', n: 1 });
			await B.put({ id: 'same', n: 99 });
		});
		const memo = new HistoryMemo(A.primaryStore, A.tableId);
		try {
			const keyA = entries(A)[0].txnLogKey;
			const keyB = entries(B)[0].txnLogKey;
			assert.strictEqual(getRecordAtTime(undefined, keyA, A.primaryStore, A.tableId, 'same', 0, memo).n, 1);
			assert.strictEqual(getRecordAtTime(undefined, keyB, B.primaryStore, B.tableId, 'same', 0, memo).n, 99);
		} finally {
			memo.close();
		}
	});

	it('drops a carried image after a corrupt patch operation partly applies', async () => {
		const T = newTable();
		await T.put({ id: 'a', n: 0, name: 'unchanged' });
		for (let n = 1; n <= 3; n++) await T.patch('a', { n });
		const patches = entries(T).filter((entry) => entry.type === 'patch');
		const reader = new HistoryReader(T.primaryStore, T.tableId, () => true);
		try {
			const previous = reader.read(patches[0]);
			const original = patches[1];
			const corrupt = readAuditEntry(
				Buffer.from(
					createAuditEntry({
						type: 'patch',
						tableId: T.tableId,
						recordId: 'a',
						nodeId: original.nodeId,
						version: original.version,
						previousVersion: original.previousVersion,
						previousNodeId: original.previousNodeId,
						encodedRecord: Buffer.from(
							T.primaryStore.encoder.encode({ name: 'partial change', n: { __op__: 'unsupported', value: 1 } })
						),
					})
				)
			);
			corrupt.txnLogKey = original.txnLogKey;
			corrupt.previousVersion = original.previousVersion;
			assert.strictEqual(corrupt.getValue(T.primaryStore, false).n.__op__, 'unsupported');
			assert.deepStrictEqual(
				corrupt.getValue(T.primaryStore, true, original.txnLogKey),
				original.getValue(T.primaryStore, true, original.txnLogKey)
			);
			assert.deepStrictEqual(reader.read(corrupt), original.getValue(T.primaryStore, true, original.txnLogKey));
			assert.strictEqual(previous.name, 'unchanged');
			assert.deepStrictEqual(reader.read(patches[2]), patches[2].getValue(T.primaryStore, true, patches[2].txnLogKey));
		} finally {
			reader.memo.close();
		}
	});

	it('rejects corrupt native frames and repeats the plain rebuild', async function () {
		if (lmdb) this.skip();
		const T = newTable();
		await T.put({ id: 'a', n: 0 });
		const root = T.primaryStore.rootStore;
		root.transactionSync((txn) => {
			ENTRY_DATAVIEW.setUint32(0, 0);
			const good = Buffer.from(
				createAuditEntry(
					{ type: 'delete', tableId: T.tableId, recordId: 'a', nodeId: 0, version: txn.getTimestamp() },
					4
				)
			);
			T.auditStore.log.addEntry(good, txn.id);
			T.auditStore.log.addEntry(Buffer.alloc(2), txn.id);
		});
		const all = [...T.auditStore.getRange({ start: 1 })];
		const valid = all.filter((entry) => entry.tableId === T.tableId).at(-1);
		assert(all.some((entry) => entry.txnLogKey === valid.txnLogKey && entry.type === undefined));
		const memo = new HistoryMemo(T.primaryStore, T.tableId);
		try {
			const expected = getRecordAtTime(undefined, valid.txnLogKey, T.primaryStore, T.tableId, 'a', 0);
			for (let i = 0; i < 2; i++)
				assert.deepStrictEqual(
					getRecordAtTime(undefined, valid.txnLogKey, T.primaryStore, T.tableId, 'a', 0, memo),
					expected
				);
			assert.strictEqual(memo.fallbacks, 1);
			assert.strictEqual(memo.stats.entries, 0);
		} finally {
			memo.close();
		}
	});

	for (const initial of ['5', true]) {
		it(`matches the plain oracle across a coercive add from ${JSON.stringify(initial)}`, async () => {
			const T = newTable();
			await T.put({ id: 'a', n: initial, name: 'start' });
			await T.patch('a', { name: 'first' });
			await T.patch('a', { name: 'second' });
			await T.patch('a', { n: { __op__: 'add', value: 1 } });
			assert.deepStrictEqual(values(await Array.fromAsync(T.getHistory())), plainHistory(T));
			assert.deepStrictEqual(values(await T.getHistoryOfRecord('a')), plainHistory(T, 'a'));
		});
	}

	for (const linked of [false, true]) {
		for (const reverseOrder of [false, true]) {
			it(`keeps the requested origin's ${linked ? 'linked' : 'unlinked'} invalidate (reverse: ${reverseOrder})`, async function () {
				if (lmdb) this.skip();
				const T = newTable();
				await T.put({ id: 'seed', n: 0 });
				const earlierOrigin =
					linked && !reverseOrder ? getIdOfRemoteNode(`history-control-${sequence}-earlier`, T.auditStore) : undefined;
				const origins = ['a', 'b'].map((name) =>
					getIdOfRemoteNode(`history-control-${sequence}-${name}`, T.auditStore)
				);
				origins.sort((a, b) => a - b);
				if (reverseOrder) origins.reverse();
				let previousKey, sharedKey;
				const write = (txn, nodeId, type, n, previousVersion, recordId = 'a') =>
					T.auditStore.put(
						undefined,
						{
							tableId: T.tableId,
							recordId,
							type,
							nodeId,
							version: txn.getTimestamp(),
							previousVersion,
							encodedRecord: Buffer.from(T.primaryStore.encoder.encode({ id: recordId, n })),
						},
						{ transaction: txn, nodeId }
					);
				T.primaryStore.rootStore.transactionSync((txn) => {
					previousKey = Date.now() + 1000;
					txn.setTimestamp(previousKey);
					write(txn, origins[0], 'put', 7);
				});
				if (earlierOrigin !== undefined) {
					for (const key of [previousKey, previousKey - 50])
						T.primaryStore.rootStore.transactionSync((txn) => {
							txn.setTimestamp(key);
							write(txn, earlierOrigin, 'put', 0, undefined, 'other');
						});
					const interleaved = [
						...T.auditStore.getRange({ start: previousKey, exactStart: true, readUncommitted: true }),
					]
						.filter((entry) => entry.tableId === T.tableId)
						.slice(0, 3)
						.map(({ txnLogKey, nodeId }) => [txnLogKey, nodeId]);
					assert.deepStrictEqual(interleaved, [
						[previousKey, earlierOrigin],
						[previousKey - 50, earlierOrigin],
						[previousKey, origins[0]],
					]);
				}
				const writers = [
					(txn) => write(txn, origins[0], 'invalidate', 0, linked ? previousKey : undefined),
					(txn) => write(txn, origins[1], 'put', 99),
				];
				if (reverseOrder) writers.reverse();
				for (const write of writers)
					T.primaryStore.rootStore.transactionSync((txn) => {
						sharedKey ??= previousKey + 100;
						txn.setTimestamp(sharedKey);
						write(txn);
					});
				assert(sharedKey > previousKey);
				if (!linked)
					T.primaryStore.rootStore.transactionSync((txn) => {
						const middle = (previousKey + sharedKey) / 2;
						assert(middle > previousKey && middle < sharedKey);
						txn.setTimestamp(middle);
						write(txn, origins[0], 'put', 8);
					});
				const order = [...T.auditStore.getRange({ start: sharedKey, exactStart: true })]
					.filter((entry) => entry.txnLogKey === sharedKey && entry.tableId === T.tableId && entry.recordId === 'a')
					.map((entry) => entry.nodeId);
				assert.deepStrictEqual(
					order,
					[...origins].sort((a, b) => a - b)
				);
				for (const cutoff of [sharedKey, sharedKey + 0.1, Infinity]) {
					assert.deepStrictEqual(getRecordAtTime(undefined, cutoff, T.primaryStore, T.tableId, 'a', origins[0]), {
						id: 'a',
						n: linked ? 7 : 8,
					});
					assert.deepStrictEqual(getRecordAtTime(undefined, cutoff, T.primaryStore, T.tableId, 'a', origins[1]), {
						id: 'a',
						n: 99,
					});
				}
				if (earlierOrigin !== undefined) {
					assert.strictEqual(T.auditStore.getSync(previousKey, T.tableId, 'a', undefined, true)?.nodeId, origins[0]);
					assert.strictEqual(T.auditStore.getSync(previousKey, T.tableId, 'a', earlierOrigin, true), undefined);
				}
			});
		}
	}

	it('retains out-of-order log keys below the reported audit floor', async function () {
		if (lmdb) this.skip();
		const T = newTable({ database: `${database}_out_of_order_floor` });
		const origin = getIdOfRemoteNode('history-lower-key-origin', T.auditStore);
		const base = Date.now() + 10000;
		for (const [offset, n] of [
			[200, 2],
			[190, 1],
		]) {
			T.primaryStore.rootStore.transactionSync((txn) => {
				txn.setTimestamp(base + offset);
				T.auditStore.put(
					undefined,
					{
						type: 'put',
						tableId: T.tableId,
						recordId: 'a',
						nodeId: origin,
						version: base + offset,
						encodedRecord: Buffer.from(T.primaryStore.encoder.encode({ id: 'a', n })),
					},
					{ transaction: txn, nodeId: origin }
				);
			});
		}
		raiseAuditFloor(T.auditStore, base + 300);
		assert.deepStrictEqual(getRecordAtTime(undefined, base + 195, T.primaryStore, T.tableId, 'a', origin), {
			id: 'a',
			n: 1,
		});
		assert.deepStrictEqual(getRecordAtTime(undefined, base + 250, T.primaryStore, T.tableId, 'a', origin), {
			id: 'a',
			n: 2,
		});
	});

	it('stops search windows at the lower retained-log boundary', async () => {
		const T = newTable();
		await T.put({ id: 'a', n: 0 });
		const first = [...T.auditStore.getRange({ start: 1 })][0].txnLogKey;
		const key = entries(T).at(-1).txnLogKey;
		raiseAuditFloor(T.auditStore, first + 0.001);
		const counter = meter(T);
		try {
			assert.strictEqual(getRecordAtTime(undefined, key + 50, T.primaryStore, T.tableId, 'missing'), null);
			assert(counter.windows <= 8, `${counter.windows} windows below the retained boundary`);
			assert.strictEqual(getRecordAtTime(undefined, key + 0.1, T.primaryStore, T.tableId, 'a').n, 0);
		} finally {
			counter.close();
		}
	});

	it('abandons carried images when a new coercive write changes the oracle between yields', async () => {
		const T = newTable();
		await T.put({ id: 'a', n: '5', name: 'start' });
		await T.patch('a', { name: 'first' });
		await T.patch('a', { name: 'second' });
		const iterator = T.getHistory();
		try {
			assert.strictEqual((await iterator.next()).value.type, 'put');
			assert.strictEqual((await iterator.next()).value.value.n, '5');
			await T.patch('a', { n: { __op__: 'add', value: 1 } });
			const second = (await iterator.next()).value;
			const audited = entries(T).find(
				(entry) => entry.type === 'patch' && entry.getValue(T.primaryStore, false).name === 'second'
			);
			assert.deepStrictEqual(second.value, audited.getValue(T.primaryStore, true, audited.txnLogKey));
		} finally {
			await iterator.return();
		}
	});

	it('uses independent contexts after writes between streaming yields', async () => {
		const T = newTable();
		await T.put({ id: 'a', n: 0 });
		await T.patch('a', { n: 1 });
		const iterator = T.getHistory();
		await iterator.next();
		await T.patch('a', { n: 2 });
		await iterator.return();
		assert.deepStrictEqual(values(await T.getHistoryOfRecord('a')), plainHistory(T, 'a'));
	});

	it('abandons copied frames when retention advances during a read', async function () {
		const T = newTable();
		await T.put({ id: 'a', n: 0 });
		await T.patch('a', { n: 1 });
		await T.patch('a', { n: 2 });
		const firstPatch = entries(T).find((entry) => entry.type === 'patch');
		const key = firstPatch.txnLogKey;
		const memo = new HistoryMemo(T.primaryStore, T.tableId);
		const atTime = (context) =>
			getRecordAtTime(T.primaryStore.getEntry('a'), key, T.primaryStore, T.tableId, 'a', 0, context);
		try {
			const before = atTime(memo);
			assert.strictEqual(before.n, 1);
			if (lmdb) await removeAuditEntry(T.auditStore, firstPatch);
			raiseAuditFloor(T.auditStore, key + 0.001);
			assert.strictEqual(memo.checkState(), false);
			assert.strictEqual(memo.stats.entries, 0);
			if (lmdb) assert.strictEqual(T.auditStore.get(key), undefined);
			const expected = atTime();
			if (lmdb) assert.notDeepStrictEqual(expected, before);
			assert.deepStrictEqual(atTime(memo), expected);
		} finally {
			memo.close();
		}
	});

	it('keeps full replay values and count/filter order', async () => {
		const T = newTable();
		const startTime = Date.now() - 1;
		await T.put({ id: 'a', n: 0 });
		for (let n = 1; n <= 5; n++) await T.patch('a', { n });
		for (const isCollection of [true, false]) {
			const subscription = await T.subscribe({
				id: isCollection ? undefined : 'a',
				isCollection,
				startTime,
				includeSuperseded: true,
			});
			const events = [];
			subscription.on('data', (event) => events.push(event));
			try {
				await waitFor(() => events.length >= 6, { timeout: 5000 });
				assert.deepStrictEqual(
					events.slice(0, 6).map((event) => event.value.n),
					[0, 1, 2, 3, 4, 5]
				);
			} finally {
				subscription.end();
			}
		}
		const filtered = [];
		const events = [];
		const subscription = await T.subscribe({
			id: 'a',
			previousCount: 1,
			includeSuperseded: true,
			eventFilter: (event) => {
				filtered.push(event.value.n);
				return event.value.n % 2 === 0;
			},
			listener: (event) => events.push(event),
		});
		try {
			await waitFor(() => events.length >= 1, { timeout: 5000 });
			assert.deepStrictEqual(filtered, [5, 4]);
			assert.deepStrictEqual(
				events.map((event) => event.value.n),
				[4]
			);
		} finally {
			subscription.end();
		}
	});

	async function replay(T, request) {
		const events = [];
		const subscription = await T.subscribe({
			includeSuperseded: true,
			...request,
			listener: (event) => events.push(event),
		});
		return { subscription, events };
	}
	function plainEvents(T, startTime, id) {
		const counter = meter(T);
		try {
			const expected = [];
			for (const entry of T.auditStore.getRange({ start: startTime, exclusiveStart: true })) {
				if (entry.tableId !== T.tableId || (id !== undefined && entry.recordId !== id)) continue;
				const time = entry.txnLogKey;
				expected.push({ id: entry.recordId, value: entry.getValue(T.primaryStore, true, time), time });
			}
			return { expected, logReads: counter.logReads };
		} finally {
			counter.close();
		}
	}
	// An LMDB commit can land after its write resolves, and once it lands with a subscriber active its
	// aftercommit pass reads the log, which the meter would count.
	async function commitsLanded(T) {
		if (!lmdb) return;
		await T.primaryStore.committed;
		await new Promise(setImmediate);
	}
	const replayed = (events) => events.map((event) => ({ id: event.id, value: event.value, time: event.localTime }));

	const LINEAR_REPLAY_READS = { true: 8642, false: 14404 };
	for (const isCollection of [true, false]) {
		it(`replays 2,880 patches with linear audit reads (${isCollection ? 'collection' : 'record'})`, async () => {
			const T = newTable();
			const startTime = Date.now() - 1;
			await T.put({ id: 'a', n: 0, name: 'start' });
			for (let n = 1; n <= 2880; n++) await T.patch('a', { n });
			await commitsLanded(T);
			const counter = meter(T);
			let subscription;
			try {
				let events;
				({ subscription, events } = await replay(T, { id: isCollection ? undefined : 'a', isCollection, startTime }));
				await waitFor(() => events.length >= 2881, { timeout: 60_000 });
				assert.strictEqual(events.length, 2881);
				assert.deepStrictEqual(events[0].value, { id: 'a', n: 0, name: 'start' });
				assert.deepStrictEqual(events[1440].value, { id: 'a', n: 1440, name: 'start' });
				assert.deepStrictEqual(events[2880].value, { id: 'a', n: 2880, name: 'start' });
				assert.deepStrictEqual(
					events.map((event) => event.value.n),
					Array.from({ length: 2881 }, (_, n) => n)
				);
				assert.strictEqual(counter.logReads, LINEAR_REPLAY_READS[isCollection]);
			} finally {
				counter.close();
				subscription?.end();
			}
		});
	}

	for (const later of [1, 2]) {
		it(`reads what the plain rebuild reads when each record changed ${later} time(s) since a long history`, async () => {
			const T = newTable();
			for (let r = 0; r < 40; r++) await T.put({ id: `r${r}`, n: 0, name: 'start' });
			for (let n = 1; n <= 60; n++) for (let r = 0; r < 40; r++) await T.patch(`r${r}`, { n });
			const startTime = entries(T).at(-1).txnLogKey;
			for (let n = 61; n <= 60 + later; n++) for (let r = 0; r < 40; r++) await T.patch(`r${r}`, { n });
			await commitsLanded(T);
			const plain = plainEvents(T, startTime);
			const counter = meter(T);
			const { subscription, events } = await replay(T, { startTime });
			try {
				await waitFor(() => events.length >= 40 * later);
				assert.deepStrictEqual(replayed(events), plain.expected);
				assert.strictEqual(counter.logReads, plain.logReads);
			} finally {
				counter.close();
				subscription.end();
			}
		});
	}

	it('replays a field removal with the plain rebuild values', async () => {
		const T = newTable();
		const startTime = Date.now() - 1;
		await T.put({ id: 'a', n: 0, name: 'base', payload: 'x' });
		for (let n = 1; n <= 4; n++) await T.patch('a', { n });
		await T.patch('a', { payload: undefined });
		await transaction(async (context) => (await T.update('a', context)).deleteProperty('name'));
		for (let n = 5; n <= 8; n++) await T.patch('a', { n });
		const plain = plainEvents(T, startTime, 'a');
		for (const isCollection of [true, false]) {
			const counter = meter(T);
			const { subscription, events } = await replay(T, { id: isCollection ? undefined : 'a', isCollection, startTime });
			try {
				await waitFor(() => events.length >= plain.expected.length);
				assert.deepStrictEqual(replayed(events), plain.expected);
				assert(counter.logReads < plain.logReads, `${counter.logReads} log reads, plain ${plain.logReads}`);
			} finally {
				counter.close();
				subscription.end();
			}
		}
	});

	it('replays a set followed by an add on the same field with the plain rebuild values', async () => {
		const T = newTable();
		const startTime = Date.now() - 1;
		await T.put({ id: 'a', n: '5', name: 'base' });
		await T.patch('a', { name: 'first' });
		await T.patch('a', { n: '10' });
		await T.patch('a', { n: { __op__: 'add', value: 1 } });
		await T.patch('a', { name: 'last' });
		const { expected } = plainEvents(T, startTime, 'a');
		assert.strictEqual(expected[2].value.n, 10, 'precondition: the plain rebuild reverses the add into a number');
		for (const isCollection of [true, false]) {
			const { subscription, events } = await replay(T, { id: isCollection ? undefined : 'a', isCollection, startTime });
			try {
				await waitFor(() => events.length >= 5);
				assert.deepStrictEqual(replayed(events), expected);
			} finally {
				subscription.end();
			}
		}
	});

	it('carries a chain written by a replicated origin', async function () {
		if (lmdb) this.skip();
		const T = newTable();
		const origin = getIdOfRemoteNode(`replay-reader-origin-${sequence}`, T.auditStore);
		const startTime = Date.now() - 1;
		for (let n = 0; n <= 200; n++) {
			const context = { source: {}, sourceApply: true, timestamp: startTime + 10 + n };
			await transaction(context, async () => {
				const resource = await T.getResource('a', context);
				await resource._writeUpdate('a', n ? { n } : { id: 'a', n }, n === 0, {
					isNotification: true,
					nodeId: origin,
					version: startTime + 10 + n,
				});
			});
		}
		assert(
			entries(T).every((entry) => entry.nodeId === origin),
			'precondition: every write is the remote origin’s'
		);
		const plain = plainEvents(T, startTime, 'a');
		const counter = meter(T);
		const { subscription, events } = await replay(T, { startTime });
		try {
			await waitFor(() => events.length >= 201);
			assert.deepStrictEqual(replayed(events), plain.expected);
			assert(counter.logReads < 201 * 4, `${counter.logReads} log reads for 200 remote patches`);
		} finally {
			counter.close();
			subscription.end();
		}
	});

	for (const resumeIntact of [true, false]) {
		it(`${resumeIntact ? 'resumes' : 'refuses'} a record whose history below the floor ${resumeIntact ? 'stays' : 'is lost'} while its values are computed`, async function () {
			if (lmdb) this.skip();
			const T = newTable({ database: `${database}_record_floor_${resumeIntact}` });
			await T.put({ id: 'a', n: 0 });
			for (let n = 1; n <= 300; n++) await T.patch('a', { n });
			const keys = entries(T).map((entry) => entry.txnLogKey);
			raiseAuditFloor(T.auditStore, keys[150]);
			const getSync = T.auditStore.getSync;
			let walked = 0;
			if (!resumeIntact)
				T.auditStore.getSync = function (key, ...rest) {
					if (++walked > 300 && key < keys[100]) return;
					return getSync.call(this, key, ...rest);
				};
			try {
				const { subscription, events } = await replay(T, {
					id: 'a',
					startTime: keys[0],
					databaseGeneration: getDatabaseGeneration(T.auditStore).id,
				});
				const verified = await subscription.resumeVerified;
				assert.strictEqual(verified, resumeIntact);
				if (resumeIntact) {
					await waitFor(() => events.length >= 300);
					assert.deepStrictEqual(
						events.map((event) => event.value.n),
						Array.from({ length: 300 }, (_, n) => n + 1)
					);
				} else {
					await waitFor(() => events.at(-1) instanceof ResumeHistoryUnavailableError);
					assert.strictEqual(events.length, 1);
				}
				subscription.end();
			} finally {
				T.auditStore.getSync = getSync;
			}
		});
	}

	it('delivers what remains of a record history that loses entries below the floor while its values are computed', async function () {
		if (lmdb) this.skip();
		const T = newTable({ database: `${database}_record_floor_unchecked` });
		await T.put({ id: 'a', n: 0 });
		for (let n = 1; n <= 300; n++) await T.patch('a', { n });
		const keys = entries(T).map((entry) => entry.txnLogKey);
		raiseAuditFloor(T.auditStore, keys[150]);
		const getSync = T.auditStore.getSync;
		let calls = 0;
		T.auditStore.getSync = function (key, ...rest) {
			if (++calls > 300 && key < keys[100]) return;
			return getSync.call(this, key, ...rest);
		};
		try {
			const { subscription, events } = await replay(T, { id: 'a', startTime: keys[0] });
			try {
				await waitFor(() => events.length >= 201);
				assert.deepStrictEqual(
					events.map((event) => event.value.n),
					Array.from({ length: 201 }, (_, n) => n + 100)
				);
			} finally {
				subscription.end();
			}
		} finally {
			T.auditStore.getSync = getSync;
		}
	});

	for (const [patches, raiseAt] of [
		[300, 150],
		[2, 2],
	]) {
		it(`refuses a record resume when the floor passes what its values read while they are computed (${patches} patch(es))`, async function () {
			if (lmdb) this.skip();
			const T = newTable({ database: `${database}_record_floor_base_${patches}` });
			await T.put({ id: 'a', n: 0, name: 'base' });
			for (let n = 1; n <= patches; n++) await T.patch('a', { n });
			const keys = entries(T).map((entry) => entry.txnLogKey);
			const getEntry = T.primaryStore.getEntry;
			let calls = 0;
			T.primaryStore.getEntry = function (...args) {
				// a prune starting while values are computed, past the put the rebuilds read
				if (++calls === raiseAt) raiseAuditFloor(T.auditStore, keys[0] + 0.001);
				return getEntry.apply(this, args);
			};
			try {
				const { subscription, events } = await replay(T, {
					id: 'a',
					startTime: keys[0],
					databaseGeneration: getDatabaseGeneration(T.auditStore).id,
				});
				assert.strictEqual(await subscription.resumeVerified, false);
				await waitFor(() => events.at(-1) instanceof ResumeHistoryUnavailableError);
				assert.strictEqual(events.length, 1);
				subscription.end();
			} finally {
				T.primaryStore.getEntry = getEntry;
			}
		});
	}

	it('replays a record written during the computation of its values', async () => {
		// its own database: a history read with no known origin opens every origin log the database holds
		const T = newTable({ database: `${database}_record_written_during` });
		const startTime = Date.now() - 1;
		await T.put({ id: 'a', n: 0, name: 'start' });
		for (let n = 1; n <= 1000; n++) await T.patch('a', { n });
		await commitsLanded(T);
		const expected = entries(T).map((entry, n) => ({
			id: 'a',
			value: { id: 'a', n, name: 'start' },
			time: entry.txnLogKey,
		}));
		assert.strictEqual(expected.length, 1001);
		const getEntry = T.primaryStore.getEntry;
		let calls = 0;
		let written;
		let writeError;
		let readWrite = false;
		let replaying = 0;
		T.primaryStore.getEntry = function (...args) {
			if (++calls === 100) {
				written = T.patch('a', { name: 'during' });
				written.catch((error) => (writeError = error));
			}
			const entry = getEntry.apply(this, args);
			if (replaying && calls > 100 && entry?.value?.name === 'during') readWrite = true;
			return entry;
		};
		const read = ReplayReader.prototype.read;
		ReplayReader.prototype.read = function (...args) {
			replaying++;
			try {
				return read.apply(this, args);
			} finally {
				replaying--;
			}
		};
		try {
			const { subscription, events } = await replay(T, { id: 'a', startTime });
			try {
				const delivered = (count) =>
					waitFor(() => writeError || events.length >= count, {
						timeout: 10_000,
						message: () => `${events.length} of ${count} events delivered`,
					});
				await delivered(1002);
				await written;
				await T.patch('a', { n: 1001 });
				await delivered(1003);
				// RocksDB reads a pending write; an LMDB commit is not certain to land before the replay's last read
				if (!lmdb) assert(readWrite, 'the replay delivered its history before reading the write it raced');
				assert.strictEqual(events.length, 1003);
				assert.deepStrictEqual(replayed(events.slice(0, 1001)), expected);
				assert.deepStrictEqual(events[1001].value, { id: 'a', n: 1000, name: 'during' });
				assert.deepStrictEqual(events[1002].value, { id: 'a', n: 1001, name: 'during' });
			} finally {
				subscription.end();
			}
		} finally {
			T.primaryStore.getEntry = getEntry;
			ReplayReader.prototype.read = read;
		}
	});

	it('frees a record’s carry state when its replay reaches its current version', async () => {
		const T = newTable();
		const startTime = Date.now() - 1;
		for (let r = 0; r < 300; r++) {
			await T.put({ id: `r${r}`, n: 0 });
			for (let n = 1; n <= 10; n++) await T.patch(`r${r}`, { n });
		}
		const plain = plainEvents(T, startTime);
		const counter = meter(T);
		const { subscription, events } = await replay(T, { startTime });
		try {
			await waitFor(() => events.length >= 3300);
			assert.deepStrictEqual(replayed(events), plain.expected);
			assert(counter.logReads * 3 < plain.logReads, `${counter.logReads} log reads, plain ${plain.logReads}`);
		} finally {
			counter.close();
			subscription.end();
		}
	});

	it('reads no more than the plain rebuild when more records are in progress than it can carry', async () => {
		const T = newTable();
		const startTime = Date.now() - 1;
		for (let r = 0; r < 300; r++) await T.put({ id: `r${r}`, n: 0 });
		for (let n = 1; n <= 10; n++) for (let r = 0; r < 300; r++) await T.patch(`r${r}`, { n });
		const plain = plainEvents(T, startTime);
		const counter = meter(T);
		const { subscription, events } = await replay(T, { startTime });
		try {
			await waitFor(() => events.length >= 3300);
			assert.deepStrictEqual(replayed(events), plain.expected);
			assert(counter.logReads < plain.logReads, `${counter.logReads} log reads, plain ${plain.logReads}`);
		} finally {
			counter.close();
			subscription.end();
		}
	});

	it('invokes a record replay filter newest-first, as it walks', async () => {
		const T = newTable();
		const startTime = Date.now() - 1;
		await T.put({ id: 'a', n: 0 });
		for (let n = 1; n <= 5; n++) await T.patch('a', { n });
		const filtered = [];
		const { subscription, events } = await replay(T, {
			id: 'a',
			startTime,
			eventFilter: (event) => {
				filtered.push(event.value.n);
				return event.value.n % 2 === 1;
			},
		});
		try {
			await waitFor(() => events.length >= 3);
			assert.deepStrictEqual(filtered, [5, 4, 3, 2, 1, 0]);
			assert.deepStrictEqual(
				events.map((event) => event.value.n),
				[1, 3, 5]
			);
		} finally {
			subscription.end();
		}
	});

	describe('ReplayReader', () => {
		const patchesOf = (T) => entries(T);
		const oracle = (T, entry) => entry.getValue(T.primaryStore, true, entry.txnLogKey);

		it('re-derives a record whose current entry changes between reads', async () => {
			const T = newTable();
			await T.put({ id: 'a', n: '5', name: 'start' });
			for (let i = 1; i <= 8; i++) await T.patch('a', { name: `p${i}` });
			const reader = new ReplayReader(T.primaryStore, T.tableId, () => true);
			try {
				const all = patchesOf(T);
				for (const entry of all.slice(0, 4)) assert.deepStrictEqual(reader.read(entry), oracle(T, entry));
				await T.patch('a', { n: { __op__: 'add', value: 1 } });
				for (const entry of all.slice(4)) {
					const expected = oracle(T, entry);
					assert.strictEqual(expected.n, 5, 'precondition: the new add changed the plain rebuild');
					assert.deepStrictEqual(reader.read(entry), expected);
				}
			} finally {
				reader.memo.close();
			}
		});

		it('carries again after the audit floor moves', async () => {
			const T = newTable();
			await T.put({ id: 'a', n: 0 });
			for (let n = 1; n <= 20; n++) await T.patch('a', { n });
			const all = patchesOf(T);
			const reader = new ReplayReader(T.primaryStore, T.tableId, () => true);
			try {
				for (const entry of all.slice(0, 10)) assert.deepStrictEqual(reader.read(entry), oracle(T, entry));
				assert.strictEqual(reader.memo.carries, 1);
				raiseAuditFloor(T.auditStore, all[0].txnLogKey);
				for (const entry of all.slice(10, 12)) assert.deepStrictEqual(reader.read(entry), oracle(T, entry));
				assert.strictEqual(reader.memo.exhausted, false);
				assert.strictEqual(reader.memo.carries, 1);
				for (const entry of all.slice(12)) assert.deepStrictEqual(reader.read(entry), oracle(T, entry));
			} finally {
				reader.memo.close();
			}
		});

		it('walks for eligibility once across put and patch cycles under one current entry', async () => {
			const T = newTable();
			for (let cycle = 0; cycle < 3; cycle++) {
				await T.put({ id: 'a', n: cycle * 10, name: `cycle ${cycle}` });
				for (let n = 1; n <= 4; n++) await T.patch('a', { n: cycle * 10 + n });
			}
			let walks = 0;
			const reader = new ReplayReader(T.primaryStore, T.tableId, () => ++walks > 0);
			try {
				for (const entry of patchesOf(T)) assert.deepStrictEqual(reader.read(entry), oracle(T, entry));
				assert.strictEqual(walks, 1);
			} finally {
				reader.memo.close();
			}
		});

		it('stays within its budget when more records carry than fit, never evicting carry state', async () => {
			const T = newTable();
			for (let r = 0; r < 20; r++) await T.put({ id: `r${r}`, n: 0, payload: 'x'.repeat(200) });
			for (let n = 1; n <= 30; n++) for (let r = 0; r < 20; r++) await T.patch(`r${r}`, { n });
			const all = patchesOf(T);
			const counter = meter(T);
			const expected = all.map((entry) => oracle(T, entry));
			const plainReads = counter.logReads;
			const limits = { maxBytes: 4096, maxEntries: 256 };
			const reader = new ReplayReader(T.primaryStore, T.tableId, () => true, limits);
			try {
				let carries = 0;
				for (let i = 0; i < all.length; i++) {
					const value = reader.read(all[i]);
					assert(reader.memo.stats.bytes <= limits.maxBytes);
					if (reader.memo.carries > carries) carries = reader.memo.carries;
					assert.deepStrictEqual(value, expected[i]);
				}
				assert(carries > 0 && carries < 20, `${carries} records carried at once`);
				assert.strictEqual(reader.memo.exhausted, false);
				const replayReads = counter.logReads - plainReads;
				assert(replayReads < plainReads, `${replayReads} log reads, plain ${plainReads}`);
			} finally {
				counter.close();
				reader.memo.close();
			}
		});

		it('stops carrying a record whose image outgrows the budget', async () => {
			const T = newTable();
			await T.put({ id: 'a', n: 0, payload: '' });
			for (let n = 1; n <= 40; n++) await T.patch('a', { n, payload: 'y'.repeat(n * 100) });
			const reader = new ReplayReader(T.primaryStore, T.tableId, () => true, { maxBytes: 2048, maxEntries: 256 });
			try {
				for (const entry of patchesOf(T)) {
					assert.deepStrictEqual(reader.read(entry), oracle(T, entry));
					assert(reader.memo.stats.bytes <= 2048);
				}
			} finally {
				reader.memo.close();
			}
		});

		it('keeps what its eligibility walk reads out of the lowest key values read', async () => {
			const T = newTable();
			await T.put({ id: 'a', n: 0 });
			await T.patch('a', { n: 1 });
			await T.put({ id: 'a', n: 2 });
			for (let n = 3; n <= 12; n++) await T.patch('a', { n });
			const all = patchesOf(T);
			const reader = new ReplayReader(T.primaryStore, T.tableId, (id, current, memo) => {
				readAuditFrame(T.auditStore, T.tableId, id, all[0].txnLogKey, undefined, true, memo);
				return true;
			});
			try {
				for (const entry of all.slice(4, -1)) assert.deepStrictEqual(reader.read(entry), oracle(T, entry));
				assert.strictEqual(reader.memo.carries, 1);
				assert.strictEqual(reader.memo.lowest, all[2].txnLogKey);
			} finally {
				reader.memo.close();
			}
		});

		it('rebuilds every patch of a chain its eligibility refuses', async () => {
			const T = newTable();
			await T.put({ id: 'a', n: 0 });
			for (let n = 1; n <= 10; n++) await T.patch('a', { n });
			const reader = new ReplayReader(T.primaryStore, T.tableId, () => false);
			try {
				for (const entry of patchesOf(T)) assert.deepStrictEqual(reader.read(entry), oracle(T, entry));
				assert.strictEqual(reader.memo.carries, 0);
			} finally {
				reader.memo.close();
			}
		});
	});

	describe('non-zero origin carry', () => {
		function newTableWithOwnNodeId(ownNodeId) {
			const db = `${database}_own_${ownNodeId}_${++sequence}`;
			const T = newTable({ database: db });
			commitAuditMetadata(
				T.auditStore,
				() => [
					[
						Symbol.for('remote-ids'),
						pack({
							remoteNameToId: { [`history-source-${sequence}`]: 0, [getThisNodeName()]: ownNodeId },
							ownNodeId,
						}),
					],
				],
				'node id mapping'
			);
			invalidateNodeNames(T.auditStore);
			assert.strictEqual(getThisNodeId(T.auditStore), ownNodeId);
			return { T, db };
		}

		async function readHistoryWithMemoMetrics(fn) {
			const read = HistoryReader.prototype.read;
			const memos = new Set();
			HistoryReader.prototype.read = function (...args) {
				memos.add(this.memo);
				return read.apply(this, args);
			};
			try {
				const history = await fn();
				let visits = 0;
				let newer = 0;
				for (const memo of memos) {
					visits += memo.visits;
					newer += memo.newer;
				}
				return { history, visits, newer };
			} finally {
				HistoryReader.prototype.read = read;
			}
		}

		async function listHistory(T, db, selection, id = 'a') {
			if (selection === 'record') return T.getHistoryOfRecord(id);
			if (selection === 'table') return Array.fromAsync(T.getHistory());
			const result = await new ResourceBridge().readAuditLog({
				schema: db,
				table: T.tableName,
				search_type: 'hash_value',
				search_values: [id],
			});
			return result[id].map((entry) => ({ id, type: entry.operation, value: entry.records[0] }));
		}

		for (const selection of ['record', 'table', 'operation']) {
			it(`reads linear frames for 200 local patches on a non-zero own node id (${selection})`, async function () {
				if (lmdb) this.skip();
				const ownNodeId = 7;
				const { T, db } = newTableWithOwnNodeId(ownNodeId);
				await T.put({ id: 'a', n: 0, name: 'start' });
				for (let i = 1; i <= 200; i++) await T.patch('a', { n: i });
				assert(
					entries(T).every((entry) => entry.nodeId === ownNodeId),
					'precondition: every local write carries the non-zero own node id'
				);
				const counter = meter(T);
				try {
					const { history, visits, newer } = await readHistoryWithMemoMetrics(() => listHistory(T, db, selection));
					assert.strictEqual(history.length, 201);
					assert.deepStrictEqual(
						history.map((entry) => entry.value.n),
						Array.from({ length: 201 }, (_, i) => i)
					);
					assert(newer <= 200, `${newer} reverse hops for 200 patches`);
					assert(visits < 200 * 5, `${visits} frame reads for 200 patches`);
					assert(counter.reads < 200 * 10, `${counter.reads} audit reads for 200 patches`);
				} finally {
					counter.close();
				}
			});

			it(`reads linear frames for 200 replicated patches from one origin (${selection})`, async function () {
				if (lmdb) this.skip();
				const db = `${database}_replicated_${++sequence}`;
				const T = newTable({ database: db });
				const origin = getIdOfRemoteNode(`history-replicated-origin-${sequence}`, T.auditStore);
				assert(origin > 0);
				const base = Date.now() - 10_000;
				for (let n = 0; n <= 200; n++) {
					const version = base + n;
					const context = { source: {}, sourceApply: true, timestamp: version };
					await transaction(context, async () => {
						const resource = await T.getResource('a', context);
						await resource._writeUpdate('a', n ? { n } : { id: 'a', n, name: 'start' }, n === 0, {
							isNotification: true,
							nodeId: origin,
							version,
						});
					});
				}
				assert(
					entries(T).every((entry) => entry.nodeId === origin),
					'precondition: every replicated write carries the remote origin'
				);
				const counter = meter(T);
				try {
					const { history, visits, newer } = await readHistoryWithMemoMetrics(() => listHistory(T, db, selection));
					assert.strictEqual(history.length, 201);
					assert.deepStrictEqual(
						history.map((entry) => entry.value.n),
						Array.from({ length: 201 }, (_, i) => i)
					);
					assert(newer <= 200, `${newer} reverse hops for 200 replicated patches`);
					assert(visits < 200 * 5, `${visits} frame reads for 200 replicated patches`);
					assert(counter.reads < 200 * 10, `${counter.reads} audit reads for 200 replicated patches`);
				} finally {
					counter.close();
				}
			});
		}

		it('rebuilds cross-origin patches and matches plain history when two origins interleave', async function () {
			if (lmdb) this.skip();
			const ownNodeId = 7;
			const { T, db } = newTableWithOwnNodeId(ownNodeId);
			const remoteOrigin = getIdOfRemoteNode(`history-interleaved-remote-${sequence}`, T.auditStore);
			assert(remoteOrigin > 0 && remoteOrigin !== ownNodeId);
			const writeRemote = async (record, fullUpdate = false) => {
				const last = entries(T).at(-1);
				const version = Math.max(Date.now(), (last?.txnLogKey ?? 0) + 0.01);
				const context = { source: {}, sourceApply: true, timestamp: version };
				await transaction(context, async () => {
					const resource = await T.getResource('a', context);
					await resource._writeUpdate('a', record, fullUpdate, {
						isNotification: true,
						nodeId: remoteOrigin,
						version,
					});
				});
			};
			const writeLocal = async (record, fullUpdate = false) => {
				if (fullUpdate) await T.put(record);
				else await T.patch('a', record);
			};
			await writeLocal({ id: 'a', n: 0, name: 'local-0' }, true);
			await writeLocal({ n: 1, name: 'local-1' });
			await writeRemote({ n: 2, payload: 'remote-2' });
			await writeRemote({ n: 3, payload: 'remote-3' });
			await writeLocal({ n: 4, name: 'local-4' });
			await writeRemote({ n: 5, payload: 'remote-5' });
			await writeLocal({ n: 6, name: 'local-6' });
			await writeLocal({ n: 7, name: 'local-7' });
			const all = entries(T);
			assert.deepStrictEqual(
				all.map((entry) => entry.nodeId),
				[ownNodeId, ownNodeId, remoteOrigin, remoteOrigin, ownNodeId, remoteOrigin, ownNodeId, ownNodeId]
			);
			const expected = plainHistory(T, 'a');
			assert.deepStrictEqual(values(await T.getHistoryOfRecord('a')), expected);
			assert.deepStrictEqual(values(await Array.fromAsync(T.getHistory())), expected);
			const opResult = await new ResourceBridge().readAuditLog({
				schema: db,
				table: T.tableName,
				search_type: 'hash_value',
				search_values: ['a'],
			});
			assert.deepStrictEqual(
				opResult.a.map((entry) => entry.records[0]),
				expected.map((entry) => entry.value)
			);
			// Cross-origin transitions must rebuild instead of carrying across origins.
			const reader = new HistoryReader(T.primaryStore, T.tableId, () => true);
			try {
				for (let i = 0; i < all.length; i++) {
					const beforeNewer = reader.memo.newer;
					const value = reader.read(all[i]);
					assert.deepStrictEqual(value, expected[i].value);
					const prev = i > 0 ? all[i - 1] : undefined;
					if (all[i].type === 'patch' && prev?.type === 'patch' && i < all.length - 1) {
						if (all[i].nodeId === prev.nodeId) assert.strictEqual(reader.memo.newer, beforeNewer);
						else assert(reader.memo.newer > beforeNewer, `expected rebuild at cross-origin entry ${i}`);
					}
				}
			} finally {
				reader.memo.close();
			}
		});

		it('rebuilds when an explicit previousNodeId disagrees with the carried origin', async () => {
			const ownNodeId = lmdb ? 0 : 7;
			const T = lmdb ? newTable() : newTableWithOwnNodeId(ownNodeId).T;
			await T.put({ id: 'a', n: 0, name: 'start' });
			for (let i = 1; i <= 5; i++) await T.patch('a', { n: i });
			const all = entries(T);
			const oracle = (entry) => entry.getValue(T.primaryStore, true, entry.txnLogKey);
			for (const Reader of [HistoryReader, ReplayReader]) {
				const reader = new Reader(T.primaryStore, T.tableId, () => true);
				try {
					for (let i = 0; i < 2; i++) assert.deepStrictEqual(reader.read(all[i]), oracle(all[i]));
					const mismatched = all[2];
					mismatched.previousNodeId = ownNodeId + 1;
					try {
						const beforeNewer = reader.memo.newer;
						assert.deepStrictEqual(reader.read(mismatched), oracle(mismatched));
						assert(reader.memo.newer > beforeNewer, `${Reader.name} must rebuild on mismatched previousNodeId`);
					} finally {
						delete mismatched.previousNodeId;
					}
					const beforeFollowup = reader.memo.newer;
					assert.deepStrictEqual(reader.read(all[3]), oracle(all[3]));
					assert.strictEqual(reader.memo.newer, beforeFollowup, `${Reader.name} must carry same-origin follow-up`);
				} finally {
					reader.memo.close();
				}
			}
		});
	});
});
