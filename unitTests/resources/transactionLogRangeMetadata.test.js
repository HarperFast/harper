const assert = require('node:assert');
const { TransactionLogUntilUnreachedError } = require('@harperfast/rocksdb-js');
const { RocksTransactionLogStore } = require('#src/resources/RocksTransactionLogStore');
const { createAuditEntry, ENTRY_DATAVIEW } = require('#src/resources/auditStore');

function encodedDelete(recordId) {
	ENTRY_DATAVIEW.setUint32(0, 0);
	return Buffer.from(
		createAuditEntry(
			{
				type: 'delete',
				tableId: 1,
				recordId,
				nodeId: 0,
				version: 100,
			},
			4
		)
	);
}

function makeLog(name, entries, onQuery, onClose) {
	return {
		name,
		query(options) {
			onQuery?.(options);
			let index = 0;
			return {
				next() {
					return index < entries.length ? { value: entries[index++], done: false } : { value: undefined, done: true };
				},
				close: onClose,
				[Symbol.iterator]() {
					return this;
				},
			};
		},
	};
}

function makeStore(logs) {
	const byName = new Map(logs.map((log) => [log.name, log]));
	const rootStore = {
		path: '/transaction-log-range-metadata-test',
		useLog: (name) => byName.get(name) ?? logs[0],
		listLogs: () => logs.map((log) => log.name),
		on() {},
	};
	const store = new RocksTransactionLogStore(rootStore);
	store.nodeLogs = logs;
	store.logByName = byName;
	return store;
}

function entry(timestamp, recordId) {
	return { timestamp, data: encodedDelete(recordId), endTxn: true };
}

describe('RocksTransactionLogStore range metadata', () => {
	it('preserves the physical log name on aggregate and single-log results when requested', () => {
		const local = makeLog('local', [entry(20, 'local-record')]);
		const peer = makeLog('peer-a', [entry(10, 'peer-record')]);
		const store = makeStore([local, peer]);

		const aggregate = [...store.getRange({ includeLogName: true })];
		assert.deepStrictEqual(
			aggregate.map(({ recordId, logName }) => [recordId, logName]),
			[
				['peer-record', 'peer-a'],
				['local-record', 'local'],
			]
		);

		const single = [...store.getRange({ log: 'peer-a', includeLogName: true })];
		assert.strictEqual(single.length, 1);
		assert.strictEqual(single[0].logName, 'peer-a');
	});

	it('keeps logName in the audit-record shape without populating it by default', () => {
		const store = makeStore([makeLog('local', [entry(10, 'record')])]);
		const iterable = store.getRange({});
		const [record] = iterable;

		assert(Object.prototype.hasOwnProperty.call(record, 'logName'));
		assert.strictEqual(record.logName, undefined);
		assert.strictEqual(iterable.failedLogs.size, 0);
	});

	it('keeps logName in malformed-entry sentinels with and without source metadata', () => {
		const malformed = { timestamp: 10, data: new Uint8Array(2), endTxn: true };
		const store = makeStore([makeLog('local', [malformed])]);
		const [defaultRecord] = store.getRange({});
		const [namedRecord] = store.getRange({ includeLogName: true });

		assert(Object.prototype.hasOwnProperty.call(defaultRecord, 'logName'));
		assert.strictEqual(defaultRecord.logName, undefined);
		assert(Object.prototype.hasOwnProperty.call(namedRecord, 'logName'));
		assert.strictEqual(namedRecord.logName, 'local');
	});

	it('reports the physical log when an unexpected iterator failure is contained', () => {
		const failedLog = makeLog('failed-peer', []);
		failedLog.query = () => ({
			next() {
				throw new Error('unexpected read failure');
			},
			[Symbol.iterator]() {
				return this;
			},
		});
		const healthyLog = makeLog('local', [entry(10, 'record')]);
		const iterable = makeStore([failedLog, healthyLog]).getRange({ includeLogName: true });

		assert.deepStrictEqual(
			[...iterable].map(({ recordId, logName }) => [recordId, logName]),
			[['record', 'local']]
		);
		assert.deepStrictEqual([...iterable.failedLogs], ['failed-peer']);
	});

	it('preserves the legacy single-log exactStart error behavior without the new opt-in flags', () => {
		const failedLog = makeLog('local', []);
		failedLog.query = () => ({
			next() {
				throw new Error('legacy exact-start failure');
			},
			[Symbol.iterator]() {
				return this;
			},
		});
		const iterable = makeStore([failedLog]).getRange({ log: 'local', start: 50, exactStart: true });

		assert.throws(() => [...iterable], /legacy exact-start failure/);
		assert.strictEqual(iterable.failedLogs.size, 0);
	});

	it('reports an exact-start miss by physical log', () => {
		const store = makeStore([makeLog('local', [])]);
		const iterable = store.getRange({
			startByLog: new Map([['local', 50]]),
			exactStart: true,
			includeLogName: true,
		});

		assert.deepStrictEqual([...iterable], []);
		assert.deepStrictEqual([...iterable.exactStartFailures], [['local', 'missing']]);
	});

	it('closes every source when a merged exact-key read is exhausted', () => {
		const closed = [];
		const hit = makeLog('local', [entry(50, 'record')], undefined, () => closed.push('local'));
		const miss = makeLog('peer-a', [], undefined, () => closed.push('peer-a'));
		const iterable = makeStore([hit, miss]).getRange({ start: 50, exactStart: true, onlyStartKey: true });

		assert.deepStrictEqual(
			[...iterable].map(({ recordId }) => recordId),
			['record']
		);
		assert.deepStrictEqual(closed, ['local', 'peer-a']);
	});

	it('validates and consumes one complete anchor before returning later physical transactions', () => {
		let queryOptions;
		const log = makeLog(
			'local',
			[{ ...entry(50, 'anchor-a'), endTxn: false }, entry(50, 'anchor-b'), entry(10, 'later-lower-timestamp')],
			(options) => (queryOptions = options)
		);
		const iterable = makeStore([log]).getRange({
			startByLog: new Map([['local', 50]]),
			exactStart: true,
			exclusiveStart: true,
			resumeAfterExactStart: true,
			includeLogName: true,
		});

		assert.deepStrictEqual(
			[...iterable].map(({ recordId, txnLogKey }) => [recordId, txnLogKey]),
			[['later-lower-timestamp', 10]]
		);
		assert.strictEqual(
			queryOptions.exclusiveStart,
			false,
			'Harper consumes the boundary instead of filtering by value'
		);
		assert.strictEqual(iterable.exactStartFailures.size, 0);
	});

	for (const [name, entries, reason] of [
		['an incomplete anchor', [{ ...entry(50, 'anchor'), endTxn: false }], 'incomplete'],
		['a duplicate transaction timestamp', [entry(50, 'anchor'), entry(50, 'duplicate')], 'duplicate'],
	]) {
		it(`reports ${name} as an invalid exact resume boundary`, () => {
			const iterable = makeStore([makeLog('local', entries)]).getRange({
				startByLog: new Map([['local', 50]]),
				exactStart: true,
				resumeAfterExactStart: true,
			});

			assert.deepStrictEqual([...iterable], []);
			assert.deepStrictEqual([...iterable.exactStartFailures], [['local', reason]]);
		});
	}

	it('resumes after the first of two transactions sharing the exact-start key when asked to', () => {
		const iterable = makeStore([
			makeLog('local', [entry(50, 'anchor'), entry(50, 'duplicate'), entry(60, 'next')]),
		]).getRange({
			startByLog: new Map([['local', 50]]),
			exactStart: true,
			resumeAfterExactStart: true,
			resumeAfterDuplicateStart: true,
		});
		assert.deepStrictEqual(
			[...iterable].map(({ recordId }) => recordId),
			['duplicate', 'next']
		);
		assert.strictEqual(iterable.exactStartFailures.size, 0);
	});

	it('keeps its place in the exact-start transaction when a read stops short of the range it reads until', () => {
		const entries = [{ ...entry(50, 'anchor-a'), endTxn: false }, entry(50, 'anchor-b'), entry(10, 'later')];
		let index = 0;
		let stopShort = true;
		const log = {
			name: 'local',
			query: () => ({
				next() {
					// once, inside the anchor: the bound has not been reached, and the log keeps its place
					if (index === 1 && stopShort) {
						stopShort = false;
						throw Object.create(TransactionLogUntilUnreachedError.prototype);
					}
					return index < entries.length ? { value: entries[index++], done: false } : { value: undefined, done: true };
				},
				[Symbol.iterator]() {
					return this;
				},
			}),
		};
		const failures = [];
		const iterable = makeStore([log]).getRange({
			startByLog: new Map([['local', 50]]),
			exactStart: true,
			resumeAfterExactStart: true,
			until: { sourceOf: () => undefined },
			exactStartFallback: (logName, failure) => void failures.push(failure),
		});
		// the short read is met as the range opens, and the first pull reads on from where it stopped
		assert.strictEqual(
			iterable[Symbol.iterator]().next().value.recordId,
			'later',
			'the anchor was read on, not taken for missing'
		);
		assert.strictEqual(stopShort, false);
		assert.deepStrictEqual(failures, []);
		assert.strictEqual(iterable.exactStartFailures.size, 0);
	});

	it('reads a log named in keyStartByLog by key, beside logs resumed after an exact start', () => {
		let peerOptions;
		const local = makeLog('local', [entry(50, 'anchor'), entry(60, 'local-next')]);
		const peer = makeLog('peer-a', [entry(40, 'peer-next')], (options) => (peerOptions = options));
		const iterable = makeStore([local, peer]).getRange({
			startByLog: new Map([['local', 50]]),
			keyStartByLog: new Map([['peer-a', 30]]),
			exactStart: true,
			resumeAfterExactStart: true,
		});
		assert.deepStrictEqual(
			[...iterable].map(({ recordId }) => recordId),
			['peer-next', 'local-next']
		);
		assert.deepStrictEqual([peerOptions.start, peerOptions.exactStart, peerOptions.exclusiveStart], [30, false, true]);
	});

	it('starts a newly discovered log from its beginning without an exact anchor', () => {
		let cursorOptions;
		let newLogOptions;
		const cursorLog = makeLog('local', [entry(50, 'anchor')], (options) => (cursorOptions = options));
		const newLog = makeLog('new-peer', [entry(10, 'new')], (options) => (newLogOptions = options));
		const iterable = makeStore([cursorLog, newLog]).getRange({
			startByLog: new Map([['local', 50]]),
			exactStart: true,
			includeLogName: true,
		});

		assert.deepStrictEqual(
			[...iterable].map(({ recordId, logName }) => [recordId, logName]),
			[
				['new', 'new-peer'],
				['anchor', 'local'],
			]
		);
		assert.strictEqual(cursorOptions.start, 50);
		assert.strictEqual(cursorOptions.exactStart, true);
		assert.strictEqual(newLogOptions.start, 0);
		assert.strictEqual(newLogOptions.exactStart, false);
		assert.strictEqual(newLogOptions.exclusiveStart, false);
		assert.strictEqual(iterable.exactStartFailures.size, 0);
	});
});
