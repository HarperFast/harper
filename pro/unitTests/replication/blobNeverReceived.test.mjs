/**
 * What a sender tells a peer about a PENDING blob placeholder no receive on its node is completing, and
 * how the receiver classifies it (harper#5527).
 */
import assert from 'node:assert';
import {
	buildLocalCapabilities,
	peerSupportsBlobNeverReceived,
	resolvePeerCapabilities,
} from '#src/pro/replication/protocolCapabilities';
import {
	BLOB_NEVER_RECEIVED_FRAME,
	isAbandonedPlaceholder,
	localBlobReceiveKey,
	isPermanentSourceBlobErrorCode,
	isRetriableSourceBlobReadError,
	isSourceBlobNeverReceivedError,
	isUnrecoverableSourceBlobError,
	getBlobGapEscalation,
	markSourceBlobNeverReceived,
	markSourceBlobUnavailable,
} from '#src/pro/replication/replicationConnection';

describe('the never-received blob frame (#5527)', () => {
	it('keys a local file apart from wire file ids and from other databases', () => {
		assert.notEqual(localBlobReceiveKey('data', '1f'), '1f');
		assert.notEqual(localBlobReceiveKey('data', '1f'), localBlobReceiveKey('data', '20'));
		assert.notEqual(localBlobReceiveKey('data', '1f'), localBlobReceiveKey('system', '1f'));
	});

	it('goes only to a peer that advertises it, so an earlier receiver keeps the 503', () => {
		assert.equal(peerSupportsBlobNeverReceived(resolvePeerCapabilities(undefined)), false);
		assert.equal(peerSupportsBlobNeverReceived(resolvePeerCapabilities({ originFloors: 2 })), false);
		assert.equal(
			peerSupportsBlobNeverReceived(resolvePeerCapabilities(buildLocalCapabilities(1000, false, true))),
			true
		);
	});

	it('is a permanent source failure, and names no file', () => {
		const { error, errorCode, errorStatus, sourceNeverReceived } = BLOB_NEVER_RECEIVED_FRAME;
		assert.equal(isPermanentSourceBlobErrorCode(errorCode, errorStatus), true);
		assert.equal(sourceNeverReceived, true);
		assert.equal(error.includes('/'), false);
	});

	it('marks the receive error unrecoverable and distinct from a blob the source reports gone', () => {
		const neverReceived = markSourceBlobNeverReceived(new Error('Blob error'));
		assert.equal(isUnrecoverableSourceBlobError(neverReceived), true);
		assert.equal(isSourceBlobNeverReceivedError(neverReceived), true);
		assert.equal(getBlobGapEscalation(neverReceived), undefined);
		const gone = markSourceBlobUnavailable(new Error('Blob error'));
		assert.equal(isSourceBlobNeverReceivedError(gone), false);
		assert.equal(isSourceBlobNeverReceivedError(undefined), false);
	});

	it('is sent only for a placeholder no registered receive is completing', () => {
		assert.equal(isAbandonedPlaceholder(true, false), true);
		assert.equal(isAbandonedPlaceholder(true, true), false, 'a registered receive keeps it a 503');
		assert.equal(isAbandonedPlaceholder(false, false), false, 'the file is no longer a placeholder');
		// a writer holds the file: it counts only if it is a registered receive
		assert.equal(isAbandonedPlaceholder(undefined, true), false);
		assert.equal(isAbandonedPlaceholder(undefined, false), true);
		// the placeholder read is still a 503 the sender retries in place before it decides anything
		const placeholder = Object.assign(new Error('Blob pending replication for /blobs/x'), { statusCode: 503 });
		assert.equal(isRetriableSourceBlobReadError(placeholder), true);
	});
});
