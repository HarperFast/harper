// harper-pro#1454: with no floor, the sender's own log resumes past the receiver's anchor in append order.
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	cutByCorruptFrame,
	addCutKeys,
	skippedProgressCursor,
	cursorBelowHeldKeys,
	cursorBelowFloor,
	sequenceAfterWithheld,
	ownLogAppendAnchor,
	ownLogFilterStart,
	ownLogPastAnchorRange,
	OWN_LOG_SLICE_ENTRIES,
	endsOwnLogSlice,
	ownLogReadFailed,
	ownLogResumeAnchor,
	rangeBoundaryFailure,
} from '#src/pro/replication/replicationConnection';
import { RocksTransactionLogStore } from '#src/resources/RocksTransactionLogStore';
import { releaseLocalKey, reserveLocalKey } from '#src/resources/originClosedFloor';

// Required, not imported: the ESM entry would evaluate a second copy of the package beside the one the
// data layer already loaded through CJS.
const { RocksDatabase } = createRequire(import.meta.url)('@harperfast/rocksdb-js');

const T = 1_790_000_000_000;

describe('ownLogResumeAnchor', () => {
	it('names the highest key applied from the origin when no valid floor is held', () => {
		assert.strictEqual(ownLogResumeAnchor({ id: 1, originLogKey: T }), T);
		for (const closedFloor of [undefined, null, 0, NaN, '1'])
			assert.strictEqual(ownLogResumeAnchor({ id: 1, originLogKey: T, closedFloor }), T, String(closedFloor));
	});

	it('names nothing when a valid floor is the proven start, or the key is missing or malformed', () => {
		assert.strictEqual(ownLogResumeAnchor({ id: 1, originLogKey: T, closedFloor: T - 1000 }), undefined);
		assert.strictEqual(ownLogResumeAnchor(undefined), undefined);
		for (const originLogKey of [undefined, 0, -1, NaN, Infinity, 8.64e15 + 1, String(T)])
			assert.strictEqual(ownLogResumeAnchor({ id: 1, originLogKey }), undefined, String(originLogKey));
	});
});

describe('ownLogAppendAnchor', () => {
	it('honors a valid anchor on a store that resumes past entries', () => {
		assert.strictEqual(ownLogAppendAnchor({ name: 'self', startTime: T + 5, resumeAfter: T }, true), T);
	});

	it('ignores the anchor on a store that cannot resume past entries, on a copy, or when it is malformed', () => {
		assert.strictEqual(ownLogAppendAnchor({ startTime: T + 5, resumeAfter: T }, false), undefined);
		for (const startTime of [0, 1, undefined])
			assert.strictEqual(ownLogAppendAnchor({ startTime, resumeAfter: T }, true), undefined, String(startTime));
		for (const resumeAfter of [undefined, 0, NaN, String(T)])
			assert.strictEqual(ownLogAppendAnchor({ startTime: T, resumeAfter }, true), undefined, String(resumeAfter));
		assert.strictEqual(ownLogAppendAnchor(undefined, true), undefined);
	});
});

describe('ownLogFilterStart', () => {
	it('filters nothing by key, except what an add_node start_time cutoff excludes', () => {
		assert.strictEqual(ownLogFilterStart({ startTime: T, resumeAfter: T - 5 }), 0);
		assert.strictEqual(ownLogFilterStart({ startTime: T, resumeAfter: T - 5, startCutoff: T - 100 }), T - 100);
		for (const startCutoff of [undefined, 0, NaN, String(T)])
			assert.strictEqual(ownLogFilterStart({ startCutoff }), 0, String(startCutoff));
	});
});

describe('endsOwnLogSlice', () => {
	it('ends a slice past its budget, and only at the end of a transaction', () => {
		assert.strictEqual(endsOwnLogSlice(OWN_LOG_SLICE_ENTRIES - 1, { endTxn: true }), false);
		assert.strictEqual(endsOwnLogSlice(OWN_LOG_SLICE_ENTRIES, { endTxn: false }), false);
		assert.strictEqual(endsOwnLogSlice(OWN_LOG_SLICE_ENTRIES, {}), false);
		assert.strictEqual(endsOwnLogSlice(OWN_LOG_SLICE_ENTRIES, { endTxn: true }), true);
	});
});

describe('ownLogReadFailed', () => {
	it('reports a missed anchor, a failed log or a corrupt-frame stop, and nothing on a clean range', () => {
		assert.strictEqual(ownLogReadFailed({}), false);
		assert.strictEqual(ownLogReadFailed(undefined), false);
		assert.strictEqual(
			ownLogReadFailed({ exactStartFailures: new Map(), failedLogs: new Set(), corruptFrameStop: { breaks: 0 } }),
			false
		);
		assert.strictEqual(ownLogReadFailed({ exactStartFailures: new Map([['local', 'missing']]) }), true);
		assert.strictEqual(ownLogReadFailed({ failedLogs: new Set(['local']) }), true);
		assert.strictEqual(ownLogReadFailed({ corruptFrameStop: { breaks: 1 } }), true);
	});
});

describe('cutByCorruptFrame', () => {
	it('names only a transaction a corrupt frame cut short on that range', () => {
		const stopped = { corruptFrameStop: { breaks: 1, truncatedVersions: new Set([T]), midLogBreak: true } };
		assert.strictEqual(cutByCorruptFrame(stopped, T), true);
		assert.strictEqual(cutByCorruptFrame(stopped, T + 1), false, 'a complete transaction before the break');
		assert.strictEqual(
			cutByCorruptFrame({ corruptFrameStop: { breaks: 0, truncatedVersions: new Set([T]) } }, T),
			false,
			'no break on the range'
		);
		assert.strictEqual(cutByCorruptFrame(undefined, T), false);
		assert.strictEqual(cutByCorruptFrame({}, T), false);
	});

	it('asks core to track cut transactions on the append-order range', () => {
		assert.strictEqual(ownLogPastAnchorRange(T).trackCorruptTransactions, true);
	});
});

describe('skipped-record progress around a withheld or cut transaction', () => {
	const stopped = (keys, breaks = 1) => ({ corruptFrameStop: { breaks, truncatedVersions: new Set(keys) } });

	it('collects cut keys the sent cursor has not passed, only from a range that stopped at a corrupt frame', () => {
		const keys = new Set();
		for (const range of [undefined, stopped([T + 5, T]), stopped([T - 9], 0), {}]) addCutKeys(range, keys, T - 1);
		addCutKeys(stopped([T - 3]), keys, T - 1);
		assert.deepStrictEqual([...keys].sort(), [T, T + 5]);
	});

	it('reports up to, never at or past, a held key the sent cursor has not passed', () => {
		assert.strictEqual(skippedProgressCursor(T + 10, T + 5, 0, T - 20, new Set([T])), cursorBelowFloor(T));
		assert.strictEqual(skippedProgressCursor(T, T - 5, 0, T - 20, new Set([T])), cursorBelowFloor(T));
		assert.strictEqual(skippedProgressCursor(T - 1, T - 5, 0, T - 20, new Set([T])), T - 1);
	});

	it('bounds a floor-certification cursor another log raised past a key a boundary fallback withheld', () => {
		// withheld K, then a skipped record keyed K3 > K raised the cursor before the fallback rebuilt the range
		assert.strictEqual(cursorBelowHeldKeys(T + 300, T - 20, new Set([T])), cursorBelowFloor(T));
		assert.strictEqual(cursorBelowHeldKeys(T + 300, T + 1, new Set([T])), T + 300, 'a sent frame passed it');
		assert.strictEqual(cursorBelowHeldKeys(T + 300, T - 20, new Set()), T + 300);
		assert.strictEqual(cursorBelowHeldKeys(Infinity, undefined, new Set()), Infinity, 'an unset cursor stays unset');
	});

	it('stays below a transaction still being read, since its rest can yet be cut', () => {
		assert.strictEqual(skippedProgressCursor(T, T - 5, T, T - 20, new Set()), T - 5);
		// read later but keyed lower than the cursor: append order is not key order
		const below = skippedProgressCursor(T + 100, T + 50, T - 10, T - 20, new Set());
		assert.ok(below < T - 10 && below > T - 11, String(below));
	});

	it('lets go of a held key once a sent frame passed it', () => {
		const held = new Set([T, T + 50]);
		assert.strictEqual(skippedProgressCursor(T + 10, T + 5, 0, T + 1, held), T + 10);
		assert.deepStrictEqual([...held], [T + 50]);
	});
});

describe('a transaction withheld because a corrupt frame cut it', () => {
	it('rolls the sequence back to what preceded it, so no update reports its key as sent', () => {
		assert.strictEqual(sequenceAfterWithheld(T, T, T - 30, T, T - 10), T - 10);
		// what was sent stays the floor of the rollback
		assert.strictEqual(sequenceAfterWithheld(T, T, T - 5, T, T - 10), T - 5);
		assert.strictEqual(sequenceAfterWithheld(T, T, T - 30, T - 1, T - 10), T - 30);
		assert.strictEqual(sequenceAfterWithheld(T, T, undefined, T + 1, T - 10), T);
	});

	it('leaves a cursor a later transaction already moved past the withheld key', () => {
		assert.strictEqual(sequenceAfterWithheld(T + 20, T, T - 30, T, T - 10), T + 20);
	});
});

describe('ownLogPastAnchorRange on a RocksDB transaction log', function () {
	this.timeout(30000);
	let root;
	let db;
	let store;

	async function append(key) {
		let handle;
		try {
			await db.transaction((transaction) => {
				handle = transaction;
				reserveLocalKey(db, transaction);
				transaction.setTimestamp(key);
				store.put(
					0,
					{
						type: 'put',
						tableId: 7,
						recordId: `k${key - T}`,
						version: key,
						nodeId: 0,
						user: 'admin',
						encodedRecord: Buffer.from([0x81, 0xa1, 0x61, 0x01]),
						structureVersion: 0,
					},
					{ transaction }
				);
			});
		} finally {
			releaseLocalKey(handle);
		}
	}

	before(async () => {
		root = mkdtempSync(join(tmpdir(), 'own-log-resume-'));
		db = new RocksDatabase(join(root, 'db'));
		db.open();
		store = new RocksTransactionLogStore(db);
		// appended in this order: the last one reserved the lowest key and committed after the others
		for (const key of [T, T + 20, T + 10]) await append(key);
	});

	after(() => {
		db?.close();
		if (root) rmSync(root, { recursive: true, force: true });
	});

	const keysOf = (range) => Array.from(range, (record) => record.txnLogKey);

	it('a range from the received key maximum skips the entry appended after it with a lower key', () => {
		assert.deepStrictEqual(keysOf(store.getRange({ log: 'local', start: T + 20, exclusiveStart: true })), []);
	});

	it('the range past that entry delivers it', () => {
		assert.strictEqual(rangeBoundaryFailure(store, ownLogPastAnchorRange(T + 20)), false);
		assert.deepStrictEqual(keysOf(store.getRange(ownLogPastAnchorRange(T + 20))), [T + 10]);
		assert.deepStrictEqual(keysOf(store.getRange(ownLogPastAnchorRange(T))), [T + 20, T + 10]);
	});

	it('past the last entry, the range is empty and then tails what is appended next', async () => {
		assert.strictEqual(rangeBoundaryFailure(store, ownLogPastAnchorRange(T + 10)), false);
		const range = store.getRange(ownLogPastAnchorRange(T + 10));
		assert.deepStrictEqual(keysOf(range), []);
		await append(T + 5);
		assert.deepStrictEqual(keysOf(range), [T + 5]);
	});

	it('reports an anchor that names no entry, so the sender reads the log from its oldest entry instead', () => {
		assert.ok(rangeBoundaryFailure(store, ownLogPastAnchorRange(T + 15)));
		assert.deepStrictEqual(keysOf(store.getRange({ log: 'local', start: 0, snapshot: false })), [
			T,
			T + 20,
			T + 10,
			T + 5,
		]);
	});
});
