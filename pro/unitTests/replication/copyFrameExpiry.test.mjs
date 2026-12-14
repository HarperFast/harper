import assert from 'node:assert';
import { encode } from 'msgpackr';
import {
	createAuditEntry,
	readAuditEntry,
	HAS_BLOBS,
	HAS_CURRENT_RESIDENCY_ID,
	HAS_EXPIRATION_EXTENDED_TYPE,
} from '#src/resources/auditStore';
import { HAS_EXPIRATION, HAS_NODE_ID, HAS_RESIDENCY_SLOT, FULL_WRITE_HEAD } from '#src/resources/RecordEncoder';
import { copyFrameExpiresAt, copyFrameExtendedType } from '#src/pro/replication/replicationConnection';

const VERSION = 1_800_000_000_000;

function copied(entry, { isStub = false, isReplica = false, legacyStubCopy = false } = {}) {
	const expiresAt = copyFrameExpiresAt(entry, isStub);
	const extendedType = copyFrameExtendedType(entry, isReplica, legacyStubCopy, expiresAt);
	const decoded = readAuditEntry(
		Buffer.from(
			createAuditEntry({
				type: 'put',
				tableId: 7,
				recordId: 'row',
				version: VERSION,
				nodeId: 0,
				encodedRecord: encode(entry.value),
				extendedType,
				residencyId: entry.residencyId,
				expiresAt,
			})
		)
	);
	return { extendedType, decoded };
}

describe('the expiry a base-copy frame states', () => {
	it('carries the row’s own expiry, which the record word keeps in a bit the frame cannot hold', () => {
		const expiresAt = VERSION + 90_000;
		const { extendedType, decoded } = copied({
			value: { id: 'row' },
			expiresAt,
			metadataFlags: HAS_EXPIRATION | HAS_NODE_ID | HAS_BLOBS,
		});
		assert.strictEqual(decoded.expiresAt, expiresAt);
		assert.strictEqual(decoded.version, VERSION);
		assert(extendedType & HAS_BLOBS, 'the blob flag still crosses');
		assert.strictEqual(extendedType & 0xff, 0);
	});

	it('carries an expiry of 0 and one already in the past', () => {
		assert.strictEqual(
			copied({ value: { id: 'row' }, expiresAt: 0, metadataFlags: HAS_EXPIRATION }).decoded.expiresAt,
			0
		);
		const past = VERSION - 5_000;
		assert.strictEqual(
			copied({ value: { id: 'row' }, expiresAt: past, metadataFlags: HAS_EXPIRATION }).decoded.expiresAt,
			past
		);
	});

	it('states -1 for a row with a body and no expiry, whatever the sender’s table says', () => {
		const { decoded } = copied({ value: { id: 'row' }, metadataFlags: HAS_NODE_ID });
		assert.strictEqual(decoded.expiresAt, -1);
	});

	it('leaves a row whose only expiry is its @expiresAt field to the receiver, which reads the field', () => {
		const row = { value: { id: 'row', until: VERSION + 5_000 }, metadataFlags: HAS_NODE_ID };
		assert.strictEqual(copyFrameExpiresAt(row, false, 'until'), undefined);
		assert.strictEqual(copyFrameExpiresAt({ ...row, value: { id: 'row' } }, false, 'until'), -1);
		assert.strictEqual(copyFrameExpiresAt({ ...row, expiresAt: VERSION }, false, 'until'), VERSION);
	});

	it('states nothing for a bodyless row, a stub or a replica, so the flag never travels without a value', () => {
		for (const entry of [
			{ value: null, metadataFlags: FULL_WRITE_HEAD },
			{ value: undefined, expiresAt: VERSION, metadataFlags: HAS_EXPIRATION },
		]) {
			const expiresAt = copyFrameExpiresAt(entry, false);
			assert.strictEqual(expiresAt, undefined);
			assert.strictEqual(copyFrameExtendedType(entry, false, false, expiresAt) & HAS_EXPIRATION_EXTENDED_TYPE, 0);
		}
		for (const isReplica of [false, true]) {
			const stub = copied(
				{ value: { id: 'row' }, expiresAt: VERSION, metadataFlags: HAS_EXPIRATION | HAS_BLOBS },
				{ isStub: true, isReplica }
			);
			assert.strictEqual(stub.extendedType & HAS_EXPIRATION_EXTENDED_TYPE, 0);
			assert.strictEqual(stub.decoded.expiresAt, undefined);
		}
		assert.strictEqual(
			copyFrameExtendedType({ value: { id: 'row' }, metadataFlags: HAS_BLOBS }, true, false, undefined) & HAS_BLOBS,
			0,
			'a replica’s projection has no blobs'
		);
	});

	it('keeps the record-only bits out and the residency id rule as it was', () => {
		const entry = {
			value: { id: 'row' },
			residencyId: 3,
			metadataFlags: HAS_RESIDENCY_SLOT | FULL_WRITE_HEAD | HAS_EXPIRATION,
			expiresAt: VERSION,
		};
		const current = copyFrameExtendedType(entry, false, false, VERSION);
		assert.strictEqual(current, HAS_CURRENT_RESIDENCY_ID | HAS_EXPIRATION_EXTENDED_TYPE);
		assert.strictEqual(copyFrameExtendedType(entry, false, true, VERSION), HAS_EXPIRATION_EXTENDED_TYPE);
		assert.strictEqual(copied(entry).decoded.residencyId, 3);
	});
});
