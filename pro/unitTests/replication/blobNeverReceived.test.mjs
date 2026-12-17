/**
 * What a sender tells a peer about a PENDING blob placeholder no receive on its node is completing, and
 * how the receiver classifies it (harper#5527).
 */
import assert from 'node:assert';
import {
	BLOB_NEVER_RECEIVED_FRAME,
	isAbandonedPlaceholderRead,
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
	it('keys a local file apart from the wire file ids the receive registry also holds', () => {
		assert.notEqual(localBlobReceiveKey('1f'), '1f');
		assert.notEqual(localBlobReceiveKey('1f'), localBlobReceiveKey('20'));
	});

	it('is a permanent source failure to every receiver version, and names no file', () => {
		const { error, errorCode, errorStatus, sourceNeverReceived } = BLOB_NEVER_RECEIVED_FRAME;
		assert.equal(isPermanentSourceBlobErrorCode(errorCode, errorStatus), true);
		// a receiver that predates status codes reads only the code, one that predates the flag only the status
		assert.equal(isPermanentSourceBlobErrorCode(errorCode, undefined), true);
		assert.equal(isPermanentSourceBlobErrorCode(undefined, errorStatus), true);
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

	it('is only for a placeholder read with no receive in flight', () => {
		for (const error of [
			Object.assign(new Error('Blob 1 is unavailable; a write or replication receive is in flight'), {
				statusCode: 503,
			}),
			Object.assign(new Error('Blob file not found'), { statusCode: 404, code: 'ENOENT' }),
			Object.assign(new Error('Incomplete blob'), { statusCode: 500 }),
			new Error('EIO'),
			undefined,
		])
			assert.equal(isAbandonedPlaceholderRead(error, false), false);
		const placeholder = Object.assign(new Error('Blob pending replication for /blobs/x'), {
			statusCode: 503,
			pendingPlaceholder: true,
		});
		// still a 503 the sender retries in place before it decides anything
		assert.equal(isRetriableSourceBlobReadError(placeholder), true);
		assert.equal(isAbandonedPlaceholderRead(placeholder, false), true);
		assert.equal(isAbandonedPlaceholderRead(placeholder, true), false, 'a receive in flight keeps it a 503');
	});
});
