/**
 * harper-pro#790: a replication frame's leading float64 is the origin's transaction-log key for every record in
 * that frame. The receiver hands it to `RocksTransaction.setTimestamp`, to the durable resume cursor
 * and to the received-version status watermark, so a value that is not a representable date must be
 * rejected before any of that: a NaN or infinite key poisons the cursor, and every reconnect would
 * wedge on the same frame. The receiver holds (closes and reconnects) rather than skipping, leaving
 * the cursor where it was, so nothing is lost when the frame was merely corrupt in transit.
 */

import assert from 'node:assert';
import { expect } from 'chai';
import {
	getCopyTxnLogKey,
	isValidFrameTxnLogKey,
	isValidRecordVersion,
} from '#src/pro/replication/replicationConnection';

describe('replication frame transaction-log key validation', () => {
	it('accepts a representable date', () => {
		expect(isValidFrameTxnLogKey(Date.now())).to.equal(true);
		expect(isValidFrameTxnLogKey(1)).to.equal(true);
		// the audit clock is sub-millisecond on RocksDB, so a fractional key is ordinary
		expect(isValidFrameTxnLogKey(Date.now() + 0.0269)).to.equal(true);
		expect(isValidFrameTxnLogKey(8.64e15)).to.equal(true);
	});

	it('rejects values that cannot be a log position', () => {
		expect(isValidFrameTxnLogKey(NaN)).to.equal(false);
		expect(isValidFrameTxnLogKey(Infinity)).to.equal(false);
		expect(isValidFrameTxnLogKey(-Infinity)).to.equal(false);
		expect(isValidFrameTxnLogKey(0)).to.equal(false);
		expect(isValidFrameTxnLogKey(-1)).to.equal(false);
		// past the maximum date JavaScript can represent: `new Date(x).toISOString()` throws on it,
		// and the log-key domain is the same clock
		expect(isValidFrameTxnLogKey(8.64e15 + 1)).to.equal(false);
	});

	it('rejects a non-number, so a malformed frame cannot masquerade as a key', () => {
		expect(isValidFrameTxnLogKey(undefined)).to.equal(false);
		expect(isValidFrameTxnLogKey(null)).to.equal(false);
		expect(isValidFrameTxnLogKey('1788469796313')).to.equal(false);
	});

	it('rejects the sentinel a body too short to hold a header yields', () => {
		// The receiver reads the header only when the body actually carries 8 bytes, and substitutes NaN
		// otherwise, so a truncated frame takes the same hold-and-reconnect path as a corrupt one rather
		// than throwing a RangeError past it.
		expect(isValidFrameTxnLogKey(NaN)).to.equal(false);
	});
});

describe('replication record version validation', () => {
	it('accepts valid record clocks and rejects values that can poison ordering', () => {
		expect(isValidRecordVersion(Date.now())).to.equal(true);
		expect(isValidRecordVersion(1)).to.equal(true);
		expect(isValidRecordVersion(NaN)).to.equal(false);
		expect(isValidRecordVersion(Infinity)).to.equal(false);
		expect(isValidRecordVersion(0)).to.equal(false);
		expect(isValidRecordVersion(-1)).to.equal(false);
		expect(isValidRecordVersion(8.64e15 + 1)).to.equal(false);
	});
});

describe('copy transaction-log key selection', () => {
	it('uses the addressable audit head when the stored version is a different clock', () => {
		const entry = {
			key: 'filled',
			version: 100,
			localTime: 100,
			nodeId: 1,
			additionalAuditRefs: [{ version: 200, nodeId: 1 }],
		};
		const auditStore = {
			get(txnLogKey, tableId, id, nodeId) {
				assert.deepEqual([txnLogKey, tableId, id, nodeId], [200, 7, 'filled', 1]);
				return { version: 100, nodeId: 1 };
			},
		};
		expect(getCopyTxnLogKey(entry, auditStore, 7)).to.equal(200);
	});

	it('does not select an equal-version audit head from another origin', () => {
		const entry = {
			key: 'filled',
			version: 100,
			localTime: 100,
			nodeId: 2,
			additionalAuditRefs: [
				{ version: 200, nodeId: 1 },
				{ version: 300, nodeId: 2 },
			],
		};
		const lookedUp = [];
		const auditStore = {
			get(txnLogKey, _tableId, _id, nodeId) {
				lookedUp.push([txnLogKey, nodeId]);
				return { version: 100, nodeId };
			},
		};
		expect(getCopyTxnLogKey(entry, auditStore, 7, 2)).to.equal(300);
		expect(lookedUp).to.deep.equal([[300, 2]]);
	});

	it('falls back to the snapshot clock when no retained audit head matches', () => {
		const entry = {
			key: 'ordinary',
			version: 100,
			localTime: 100,
			additionalAuditRefs: [{ version: 90, nodeId: 1 }],
		};
		expect(getCopyTxnLogKey(entry, { get: () => ({ version: 90 }) }, 7)).to.equal(100);
	});

	it('falls back to the snapshot clock when the referenced audit head has expired', () => {
		const entry = {
			key: 'ordinary',
			version: 100,
			localTime: 100,
			nodeId: 1,
			additionalAuditRefs: [{ version: 200, nodeId: 1 }],
		};
		expect(getCopyTxnLogKey(entry, { get: () => undefined }, 7)).to.equal(100);
	});

	it('does not disguise a transient audit read failure as an expired head', () => {
		const entry = {
			key: 'ordinary',
			version: 100,
			localTime: 100,
			nodeId: 1,
			additionalAuditRefs: [{ version: 200, nodeId: 1 }],
		};
		expect(() =>
			getCopyTxnLogKey(
				entry,
				{
					get() {
						throw new Error('unavailable');
					},
				},
				7
			)
		).to.throw('unavailable');
	});

	it('treats an empty reference list like an ordinary snapshot row', () => {
		const entry = { key: 'ordinary', version: 100, localTime: 100, additionalAuditRefs: [] };
		expect(getCopyTxnLogKey(entry, { get: () => assert.fail('must not read an empty reference list') }, 7)).to.equal(
			100
		);
	});

	it('can recover from a later audit head when an earlier read fails', () => {
		const entry = {
			key: 'filled',
			version: 100,
			localTime: 100,
			nodeId: 2,
			additionalAuditRefs: [
				{ version: 200, nodeId: 2 },
				{ version: 300, nodeId: 2 },
			],
		};
		expect(
			getCopyTxnLogKey(
				entry,
				{
					get(txnLogKey) {
						if (txnLogKey === 200) throw new Error('unavailable');
						return { version: 100, nodeId: 2 };
					},
				},
				7
			)
		).to.equal(300);
	});
});
