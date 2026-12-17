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
	skipsNeverReceivedBlob,
	isSourceBlobNeverReceivedError,
	isUnrecoverableSourceBlobError,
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

	it('is skipped only where another route delivers the origin, and held everywhere else', () => {
		const route = (overrides) =>
			skipsNeverReceivedBlob({
				pointFetch: false,
				origin: 'origin',
				thisNode: 'self',
				peer: 'relay',
				subscribedHere: false,
				directOrigins: [],
				...overrides,
			});
		assert.equal(route({ directOrigins: ['origin'] }), true, 'the origin reaches this node directly');
		assert.equal(route({}), false, 'this may be the only route carrying the origin');
		assert.equal(route({ origin: undefined, directOrigins: ['origin'] }), false, 'an unnamed origin holds');
		// a failover relay: the exclusion set still lists the origin, but this connection is what carries it
		assert.equal(route({ directOrigins: ['origin'], subscribedHere: true }), false);
		// the exclusion set lists every direct peer, this one included: its own writes arrive only here
		assert.equal(route({ origin: 'relay', directOrigins: ['relay'] }), false);
		assert.equal(route({ origin: 'self', directOrigins: ['self'] }), false, 'no other route owes a node its own rows');
		assert.equal(route({ pointFetch: true, origin: undefined }), true, 'a point fetch owes no delivery');
	});

	it('a skip keeps the local file a placeholder, so this node reports never received in turn', () => {
		const skipped = markSourceBlobNeverReceived(new Error('Blob error'));
		assert.equal(isUnrecoverableSourceBlobError(skipped), true);
		assert.equal(isSourceBlobNeverReceivedError(skipped), true);
		// core stamps PENDING only for an error without this mark, and deletes nothing for it
		assert.equal(skipped.sourceBlobUnavailable, undefined);
		assert.equal(isSourceBlobNeverReceivedError(markSourceBlobUnavailable(new Error('gone'))), false);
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
