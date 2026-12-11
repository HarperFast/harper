/**
 * The base-copy resume anchor, and the log properties it rests on (harper-pro#876).
 *
 * A transaction's log key is fixed when it is CREATED; its log batch is appended when it COMMITS. The
 * log is therefore written out of key order, so a timestamp cursor is not a boundary in it, while the
 * last committed entry is.
 *
 * The first suite runs against a real RocksDB transaction log, because both the defect and the fix
 * live in how the range predicate treats a late-appended entry; against a stub they would only
 * re-state the assumption.
 */

import { expect } from 'chai';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import {
	classifyResumeAnchor,
	copyTailSaveTracked,
	findLastCommittedLogKey,
	isCopyResumeOrderCompatible,
	lastCommittedLogKeyExact,
} from '#src/pro/replication/replicationConnection';

// Through `require`, not `import`: rocksdb-js decorates the native `TransactionLog` prototype at load,
// and core already loaded its CJS build — a second (ESM) instance redefines that property and throws.
const { RocksDatabase } = createRequire(import.meta.url)('@harperfast/rocksdb-js');

async function withDatabase(run) {
	const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'copy-anchor-'));
	const db = RocksDatabase.open(join(dir, 'db'));
	try {
		await run(db, db.useLog('local'));
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

const payloads = (log, options) => [...log.query(options)].map((entry) => Buffer.from(entry.data).toString());
// The slice of the audit store's getRange the anchor helpers read, over a real log.
const storeOver = (log) => ({
	getRange: (options) => [...log.query(options)].map((entry) => ({ txnLogKey: entry.timestamp })),
});

describe('the base-copy resume boundary, against a real transaction log', () => {
	it('bounds a copy tail by the largest committed key, not the first one at or above the clock', async () =>
		withDatabase(async (db, log) => {
			const now = Math.floor(Date.now());
			for (const [offset, payload] of [
				[1000, 'SOON'],
				[2000, 'LATER'],
			])
				await db.transaction((txn) => {
					txn.setTimestamp(now + offset);
					log.addEntry(Buffer.from(payload), txn.id);
				});
			expect(findLastCommittedLogKey(storeOver(log), 'local', now)).to.equal(now + 1000);
			expect(lastCommittedLogKeyExact(storeOver(log), 'local')).to.equal(now + 2000);
			expect(lastCommittedLogKeyExact(storeOver(log), 'local', 1)).to.equal(undefined);
		}));

	it('a timestamp anchor drops a transaction created before it and committed after it', async () =>
		withDatabase(async (db, log) => {
			let release;
			const held = new Promise((resolve) => (release = resolve));
			let inFlightKey;
			const inFlight = db.transaction(async (txn) => {
				inFlightKey = txn.getTimestamp();
				log.addEntry(Buffer.from('IN-FLIGHT'), txn.id);
				await held;
			});
			let anchor;
			await db.transaction((txn) => {
				anchor = txn.getTimestamp();
				log.addEntry(Buffer.from('LAST'), txn.id);
			});
			release();
			await inFlight;

			expect(inFlightKey).to.be.below(anchor);
			expect(payloads(log, { start: 0 })).to.deep.equal(['LAST', 'IN-FLIGHT']);
			expect(payloads(log, { start: anchor, exclusiveStart: true })).to.deep.equal([]);
		}));

	it('resuming past the last committed entry yields a transaction that was in flight when it was read', async () =>
		withDatabase(async (db, log) => {
			let release;
			const held = new Promise((resolve) => (release = resolve));
			const inFlight = db.transaction(async (txn) => {
				log.addEntry(Buffer.from('IN-FLIGHT'), txn.id);
				await held;
			});
			let lastKey;
			await db.transaction((txn) => {
				lastKey = txn.getTimestamp();
				log.addEntry(Buffer.from('LAST'), txn.id);
			});

			// Flushed first: the anchor must not depend on anything having been written since a flush.
			await db.flush();
			const anchor = findLastCommittedLogKey(storeOver(log), 'local');
			expect(anchor).to.equal(lastKey);

			release();
			await inFlight;
			await db.transaction((txn) => log.addEntry(Buffer.from('AFTER'), txn.id));

			// Once `exactStart` matches the anchor the predicate stops consulting the key at all, so the
			// older-keyed in-flight transaction is delivered.
			expect(payloads(log, { start: anchor, exactStart: true, exclusiveStart: true })).to.deep.equal([
				'IN-FLIGHT',
				'AFTER',
			]);
		}));

	it('every entry the log yields is already visible to a read', async () =>
		withDatabase(async (db, log) => {
			// An assumption about the storage engine — the committed watermark advances only after the
			// RocksDB commit — so it is pinned rather than described.
			const count = 200;
			let settled = false;
			const writes = Promise.all(
				Array.from({ length: count }, (_, i) => {
					const key = `k${i}`;
					return db.transaction((txn) => {
						log.addEntry(Buffer.from(key), txn.id);
						db.putSync(key, 1);
					});
				})
			).then(() => (settled = true));
			const tail = log.query({ start: 0 });
			const notYetVisible = [];
			let seen = 0;
			while (seen < count) {
				for (const entry of tail) {
					seen++;
					const key = Buffer.from(entry.data).toString();
					if (db.getSync(key) === undefined) notYetVisible.push(key);
				}
				if (settled && seen < count) break;
				await new Promise((resolve) => setImmediate(resolve));
			}
			await writes;
			expect(seen).to.equal(count);
			expect(notYetVisible).to.deep.equal([]);
		}));
});

describe('isCopyResumeOrderCompatible', () => {
	it('accepts only a cursor built under the same table-order version', () => {
		expect(isCopyResumeOrderCompatible(1, 1)).to.equal(true);
		expect(isCopyResumeOrderCompatible(1, 2)).to.equal(false);
		expect(isCopyResumeOrderCompatible(undefined, 1)).to.equal(false);
	});
});

describe('findLastCommittedLogKey', () => {
	// Models the log's range: entries in append order, filtered to keys at or after `start`.
	const logOf = (keys, flags = {}) => {
		const store = {
			probes: 0,
			getRange({ start }) {
				store.probes++;
				return Object.assign(
					keys.filter((key) => key >= start).map((txnLogKey) => ({ txnLogKey })),
					flags
				);
			},
		};
		return store;
	};
	const now = 10_000_000;

	it('is the committed entry with the largest key, found in a bounded number of single-entry probes', () => {
		const store = logOf([now - 9_000_000, now - 5_000, now - 7_000_000]);
		expect(findLastCommittedLogKey(store, 'local', now)).to.equal(now - 5_000);
		expect(store.probes).to.be.below(30);
	});

	it('takes an entry keyed at or after now without searching', () => {
		const store = logOf([now - 5_000, now + 3]);
		expect(findLastCommittedLogKey(store, 'local', now)).to.equal(now + 3);
		expect(store.probes).to.equal(1);
	});

	it('is 0 for a log with no committed entry', () => {
		expect(findLastCommittedLogKey(logOf([]), 'local', now)).to.equal(0);
	});

	it('is undefined when an empty pull was not a clean read', () => {
		expect(findLastCommittedLogKey(logOf([], { failedLogs: new Set(['local']) }), 'local', now)).to.equal(undefined);
		expect(findLastCommittedLogKey(logOf([], { corruptFrameStop: { breaks: 1 } }), 'local', now)).to.equal(undefined);
	});

	it('is undefined when the log throws', () => {
		const throwing = {
			getRange() {
				throw new Error('log unavailable');
			},
		};
		expect(findLastCommittedLogKey(throwing, 'local', now)).to.equal(undefined);
	});
});

describe('classifyResumeAnchor', () => {
	const storeYielding = (...entries) => ({ getRange: () => entries });

	it('is entry for an anchor naming an entry of the log, whatever its type', () => {
		expect(classifyResumeAnchor(storeYielding({ type: 'put', txnLogKey: 1000 }), 1000, 'local')).to.equal('entry');
	});

	it('is absent for an anchor naming nothing — a purged entry, or a pre-#876 Date.now() cursor', () => {
		expect(classifyResumeAnchor(storeYielding(), 1000, 'local')).to.equal('absent');
	});

	it('is absent for an anchor that is not a valid log key', () => {
		const store = storeYielding({ txnLogKey: 1000 });
		for (const anchor of [0, -1, NaN, Infinity]) {
			expect(classifyResumeAnchor(store, anchor, 'local')).to.equal('absent');
		}
	});

	it('is absent when the range offers a later entry instead of the one at the anchor', () => {
		expect(classifyResumeAnchor(storeYielding({ txnLogKey: 2000 }), 1000, 'local')).to.equal('absent');
	});

	it('is unreadable when the log throws, distinct from absent even though the caller treats them the same', () => {
		const throwing = {
			getRange() {
				throw new Error('log unavailable');
			},
		};
		expect(classifyResumeAnchor(throwing, 1000, 'local')).to.equal('unreadable');
	});
});

describe('copyTailSaveTracked', () => {
	const SOURCE = 1;
	const RELAYED = 2;
	const bound = 5000;

	it("stops tracking the source's live saves once its bound closes its window, though the clock window stays open", () => {
		// a single-origin link: no relayed frame ever arrives to close the clock window
		expect(copyTailSaveTracked(false, SOURCE, Date.now() + 60_000, false, bound, SOURCE)).to.equal(false);
		expect(copyTailSaveTracked(false, SOURCE, Date.now() + 60_000, true, bound, SOURCE)).to.equal(true);
	});

	it('tracks a relayed origin by the clock window, and every origin by it when the source sent no bound', () => {
		expect(copyTailSaveTracked(false, RELAYED, 1000, false, bound, SOURCE)).to.equal(true);
		expect(copyTailSaveTracked(false, RELAYED, 0, true, bound, SOURCE)).to.equal(false);
		expect(copyTailSaveTracked(false, SOURCE, 1000, false, undefined, SOURCE)).to.equal(true);
		expect(copyTailSaveTracked(false, SOURCE, 0, false, undefined, SOURCE)).to.equal(false);
	});

	it('tracks a walk save while either window is open', () => {
		expect(copyTailSaveTracked(true, RELAYED, 0, true, bound, SOURCE)).to.equal(true);
		expect(copyTailSaveTracked(true, SOURCE, 1000, false, bound, SOURCE)).to.equal(true);
		expect(copyTailSaveTracked(true, SOURCE, 0, false, bound, SOURCE)).to.equal(false);
	});
});
