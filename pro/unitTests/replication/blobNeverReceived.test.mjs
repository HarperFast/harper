/**
 * What a sender tells a peer about a PENDING blob placeholder no receive on its node is completing, and
 * how the receiver classifies it (harper#5527).
 */
import assert from 'node:assert';
import {
	BLOB_NEVER_RECEIVED_FRAME,
	isAbandonedPlaceholder,
	localBlobReceiveKey,
	isBudgetedSourceBlobError,
	isPermanentSourceBlobErrorCode,
	markSourceBlobStatus,
	isRetriableSourceBlobReadError,
	skipsNeverReceivedBlob,
	directRouteHasCutoff,
	isSourceBlobNeverReceivedError,
	isUnrecoverableSourceBlobError,
	markSourceBlobNeverReceived,
	isSourceBlobNeverReceivedTagged,
	tagSourceBlobNeverReceived,
	markSourceBlobUnavailable,
	hasOneBlob,
	collectBlobRepairTargets,
} from '#src/pro/replication/replicationConnection';

describe('the never-received blob frame (#5527)', () => {
	it('keys a local file apart from wire file ids and from other databases', () => {
		assert.notEqual(localBlobReceiveKey('data', '1f'), '1f');
		assert.notEqual(localBlobReceiveKey('data', '1f'), localBlobReceiveKey('data', '20'));
		assert.notEqual(localBlobReceiveKey('data', '1f'), localBlobReceiveKey('system', '1f'));
	});

	it('is still a 503, so a receiver that does not read the tag holds it, and names no file', () => {
		const { error, errorCode, errorStatus, sourceNeverReceived } = BLOB_NEVER_RECEIVED_FRAME;
		assert.equal(isPermanentSourceBlobErrorCode(errorCode, errorStatus), false);
		assert.equal(isBudgetedSourceBlobError(markSourceBlobStatus(new Error('Blob error'), errorStatus)), true);
		assert.equal(sourceNeverReceived, true);
		assert.equal(error.includes('/'), false);
	});

	it('is skipped only for a base-copy row another route delivers, and held everywhere else', () => {
		const route = (overrides) =>
			skipsNeverReceivedBlob({
				copyFrame: true,
				origin: 'origin',
				thisNode: 'self',
				peer: 'relay',
				subscribedHere: false,
				directOrigins: ['origin'],
				originSendsHere: true,
				originHasCutoff: false,
				certificationNeedsRow: false,
				...overrides,
			});
		assert.equal(route({}), true, 'the origin reaches this node directly');
		assert.equal(route({ directOrigins: [] }), false, 'this may be the only route carrying the origin');
		assert.equal(route({ originHasCutoff: true }), false, 'the direct route may start after the row was written');
		assert.equal(
			route({ originSendsHere: false }),
			false,
			'the origin was removed, or stopped sending the database here'
		);
		assert.equal(route({ certificationNeedsRow: true }), false, 'certifying the copy waits for the bytes either way');
		assert.equal(route({ copyFrame: false }), false, 'a live delivery or a point fetch holds, as before');
		assert.equal(route({ origin: undefined }), false, 'an unnamed origin holds');
		// a failover relay: the exclusion set still lists the origin, but this connection is what carries it
		assert.equal(route({ subscribedHere: true }), false);
		// the exclusion set lists every direct peer, this one included: its own writes arrive only here
		assert.equal(route({ origin: 'relay', directOrigins: ['relay'] }), false);
		assert.equal(route({ origin: 'self', directOrigins: ['self'] }), false, 'no other route owes a node its own rows');
	});

	it('finds a cutoff on the origin row or on a config route, whichever set it', () => {
		const routes = ['wss://other:9933', { hostname: 'origin', startTime: '2026-01-01T00:00:00.000Z' }];
		assert.equal(directRouteHasCutoff('origin', { name: 'origin' }, undefined), false);
		assert.equal(directRouteHasCutoff('origin', { start_time: 5 }, undefined), true, 'add_node stores start_time');
		assert.equal(directRouteHasCutoff('origin', { startTime: 5 }, undefined), true);
		assert.equal(directRouteHasCutoff('origin', { name: 'origin' }, routes), true);
		assert.equal(directRouteHasCutoff('other', { name: 'other' }, routes), false);
		// the subscription ignores a start time that does not parse, so the direct route has no cutoff
		assert.equal(directRouteHasCutoff('origin', { start_time: 'yesterday' }, undefined), false);
		assert.equal(directRouteHasCutoff('origin', {}, [{ hostname: 'origin', startTime: 'yesterday' }]), false);
	});

	it('is skipped only on a row in-place repair can pair: exactly one blob', async () => {
		const a = new Blob(['a']);
		const b = new Blob(['b']);
		const rows = [
			{ value: { image: a }, one: true },
			{ value: { nested: [{ image: a }] }, one: true },
			{ value: { image: a, thumbnail: b }, one: false },
			{ value: { image: a, more: [{ thumbnail: b }] }, one: false },
			{ value: { name: 'no blob' }, one: false },
			// a row whose decode failed has no value: hold
			{ value: undefined, one: false },
		];
		for (const { value, one } of rows) {
			assert.equal(hasOneBlob(value), one, JSON.stringify(Object.keys(value ?? {})));
			// the repair the skip relies on must agree, or a skipped stub would stay a 503 with no hole
			const entry = { version: 5, nodeId: 2, value };
			const targets = await collectBlobRepairTargets({ getEntry: () => entry }, 'k', 5, 2, () => true);
			assert.equal(targets !== null, one);
		}
		// the walk does not see a blob inside a Map, so the one it finds must be the one the row delivered
		const mapRow = { image: a, extra: new Map([['thumbnail', b]]) };
		assert.equal(hasOneBlob(mapRow, a), true);
		assert.equal(hasOneBlob(mapRow, b), false);
	});

	it('the tag alone holds; the decided skip is unrecoverable and keeps the local placeholder', () => {
		const tagged = tagSourceBlobNeverReceived(markSourceBlobStatus(new Error('Blob error'), 503));
		assert.equal(isSourceBlobNeverReceivedTagged(tagged), true);
		assert.equal(isUnrecoverableSourceBlobError(tagged), false);
		assert.equal(isBudgetedSourceBlobError(tagged), true);
		const skipped = markSourceBlobNeverReceived(tagged);
		assert.equal(isUnrecoverableSourceBlobError(skipped), true);
		assert.equal(isSourceBlobNeverReceivedError(skipped), true);
		// core stamps PENDING only for an error without this mark, and the skip deletes nothing for it
		assert.equal(skipped.sourceBlobUnavailable, undefined);
		assert.equal(isSourceBlobNeverReceivedError(markSourceBlobUnavailable(new Error('gone'))), false);
		assert.equal(isSourceBlobNeverReceivedTagged(undefined), false);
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
