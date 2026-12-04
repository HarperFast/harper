/**
 * Coverage for the blob-replication divergence signal (harper-pro#386).
 *
 * Background: on the receive side a blob save can fail (e.g. the disrupted catch-up stream behind
 * #368). The record still commits, so the socket stays `connected: true`, but the blob bytes are not
 * durably stored and the resume cursor holds (`hasBlobGap`). On a SUSTAINED failing link a peer can
 * silently diverge toward unrecoverable loss while the only signal is per-blob `error` log spam an
 * operator would not notice. `recordBlobReplicationFailure` writes that divergence into the per-peer
 * shared status (the same Float64Array `cluster_status` reads) as a cumulative count plus the time of
 * the most recent failure, so it becomes an observable metric.
 *
 * The helper is a deterministic pure function (mirrors `isBlobStreamTimedOut`): the production caller
 * is the blob-save `.catch` in `receiveBlobs`, which passes `getSharedStatus()` and `Date.now()`.
 */

import { expect } from 'chai';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import {
	recordBlobReplicationFailure,
	shouldLogSustainedBlobDivergence,
	markSourceBlobUnavailable,
	isUnrecoverableSourceBlobError,
	isPermanentSourceBlobErrorCode,
	createBlobReceiveStream,
	BLOB_FAILURE_COUNT_POSITION,
	LAST_BLOB_FAILURE_TIME_POSITION,
	BACK_PRESSURE_RATIO_POSITION,
} from '#src/pro/replication/replicationConnection';
// The shared status buffer is 128 bytes = 16 Float64 slots (see getReplicationSharedStatus).
const newSharedStatus = () => new Float64Array(16);

describe('recordBlobReplicationFailure — blob divergence metric (#386)', () => {
	it('bumps the cumulative count and returns the new count', () => {
		const status = newSharedStatus();
		expect(recordBlobReplicationFailure(status, 1_000)).to.equal(1);
		expect(recordBlobReplicationFailure(status, 2_000)).to.equal(2);
		expect(recordBlobReplicationFailure(status, 3_000)).to.equal(3);
		expect(status[BLOB_FAILURE_COUNT_POSITION]).to.equal(3);
	});

	it('stamps the most-recent failure time on each call', () => {
		const status = newSharedStatus();
		recordBlobReplicationFailure(status, 1_000);
		expect(status[LAST_BLOB_FAILURE_TIME_POSITION]).to.equal(1_000);
		recordBlobReplicationFailure(status, 5_000);
		expect(status[LAST_BLOB_FAILURE_TIME_POSITION]).to.equal(5_000); // overwrites, not accumulates
	});

	it('does not touch the other (status) slots', () => {
		const status = newSharedStatus();
		status[BACK_PRESSURE_RATIO_POSITION] = 0.42; // a neighbouring status field
		recordBlobReplicationFailure(status, 1_000);
		expect(status[BACK_PRESSURE_RATIO_POSITION]).to.equal(0.42);
	});

	it('is a safe no-op when the shared status is not yet allocated', () => {
		expect(recordBlobReplicationFailure(undefined, 1_000)).to.equal(0);
	});

	it('a healthy link reports zero failures and no failure time', () => {
		const status = newSharedStatus();
		expect(status[BLOB_FAILURE_COUNT_POSITION]).to.equal(0);
		expect(status[LAST_BLOB_FAILURE_TIME_POSITION]).to.equal(0); // asDate(0) === undefined in cluster_status
	});
});

describe('shouldLogSustainedBlobDivergence — one-per-connection escalation latch (#386)', () => {
	const THRESHOLD = 5;

	it('does not escalate below the threshold', () => {
		for (let count = 1; count < THRESHOLD; count++) {
			expect(shouldLogSustainedBlobDivergence(count, THRESHOLD, false)).to.equal(false);
		}
	});

	it('escalates exactly when the count first reaches the threshold', () => {
		expect(shouldLogSustainedBlobDivergence(THRESHOLD, THRESHOLD, false)).to.equal(true);
	});

	it('does not escalate again once already logged, even past the threshold', () => {
		expect(shouldLogSustainedBlobDivergence(THRESHOLD, THRESHOLD, true)).to.equal(false);
		expect(shouldLogSustainedBlobDivergence(THRESHOLD + 100, THRESHOLD, true)).to.equal(false);
	});

	it('models the call-site loop: fires once, on the threshold-crossing failure only', () => {
		let logged = false;
		const firedAt = [];
		for (let count = 1; count <= THRESHOLD + 3; count++) {
			if (shouldLogSustainedBlobDivergence(count, THRESHOLD, logged)) {
				logged = true;
				firedAt.push(count);
			}
		}
		expect(firedAt).to.deep.equal([THRESHOLD]); // single fire, at the crossing
	});
});

describe('isUnrecoverableSourceBlobError — source-missing vs local/transient classification (#403)', () => {
	it('treats an error marked by markSourceBlobUnavailable as unrecoverable', () => {
		const err = markSourceBlobUnavailable(new Error('Blob error: ENOENT ... from peerA'));
		expect(isUnrecoverableSourceBlobError(err)).to.equal(true);
	});

	it('markSourceBlobUnavailable returns the same error instance (so it can wrap a throw/destroy arg)', () => {
		const err = new Error('boom');
		expect(markSourceBlobUnavailable(err)).to.equal(err);
	});

	it('does NOT treat a plain local/transient save error as unrecoverable', () => {
		// The receiver-side injected ENOENT (fixture-blob-fail-transient / -injector) is a local fault:
		// it is never marked, so it must keep holding the cursor (hasBlobGap), not advance past.
		const localEnoent = new Error("ENOENT: no such file or directory, open '/.../blobs/0/0/3e0'");
		localEnoent.code = 'ENOENT';
		expect(isUnrecoverableSourceBlobError(localEnoent)).to.equal(false);
	});

	it('is false for non-error / nullish values', () => {
		expect(isUnrecoverableSourceBlobError(null)).to.equal(false);
		expect(isUnrecoverableSourceBlobError(undefined)).to.equal(false);
		expect(isUnrecoverableSourceBlobError('Blob error: ...')).to.equal(false);
		expect(isUnrecoverableSourceBlobError({})).to.equal(false);
		expect(isUnrecoverableSourceBlobError({ sourceBlobUnavailable: false })).to.equal(false);
	});
});

describe('isPermanentSourceBlobErrorCode — permanent (gone/corrupt) vs transient source failure (#403/#429)', () => {
	it('treats ENOENT (evicted/expired blob, pre-#1425 sender) as permanent → advance past', () => {
		expect(isPermanentSourceBlobErrorCode('ENOENT')).to.equal(true);
	});

	it('treats transient sender fault codes as NOT permanent → hold the gap and retry on reconnect', () => {
		// The crux of the cross-model-review blocker: a transient source read fault must not be skipped.
		for (const code of ['EIO', 'EMFILE', 'EACCES', 'EBUSY', 'ETIMEDOUT']) {
			expect(isPermanentSourceBlobErrorCode(code), code).to.equal(false);
		}
	});

	it('treats a missing code/status (older sender that forwards neither) as NOT permanent — safe hold default', () => {
		expect(isPermanentSourceBlobErrorCode(undefined)).to.equal(false);
		expect(isPermanentSourceBlobErrorCode(null)).to.equal(false);
		expect(isPermanentSourceBlobErrorCode('')).to.equal(false);
		expect(isPermanentSourceBlobErrorCode(undefined, undefined)).to.equal(false);
	});

	// harper#1425 wraps blob read errors in a BlobReadError carrying an HTTP-style statusCode (and NO raw
	// fs `.code`), forwarded by sendBlobs as `errorStatus`. 404 (gone) and 500 (confidently
	// corrupt/incomplete, #429) are permanent; 503 (write-in-progress / read-timeout) is transient.
	it('treats statusCode 404 (file cleanly gone) as permanent → advance past', () => {
		expect(isPermanentSourceBlobErrorCode(undefined, 404)).to.equal(true);
	});

	it('treats statusCode 500 (corrupt/incomplete source blob, #429) as permanent → advance past', () => {
		// The #429 wedge: a confidently-incomplete/truncated source blob used to be misclassified as
		// transient (no `.code`) and pinned the resume cursor forever. The forwarded 500 fixes that.
		expect(isPermanentSourceBlobErrorCode(undefined, 500)).to.equal(true);
	});

	it('treats statusCode 503 (write-in-progress / read-timeout) as NOT permanent → hold and retry', () => {
		expect(isPermanentSourceBlobErrorCode(undefined, 503)).to.equal(false);
	});

	it('ignores unrelated/successful statuses', () => {
		for (const status of [200, 0, 400, 502, 504]) {
			expect(isPermanentSourceBlobErrorCode(undefined, status), String(status)).to.equal(false);
		}
	});

	it('either signal alone suffices (code from a pre-#1425 sender, or status from a #1425 sender)', () => {
		expect(isPermanentSourceBlobErrorCode('ENOENT', 503)).to.equal(true); // code wins even with a transient status
		expect(isPermanentSourceBlobErrorCode('EIO', 404)).to.equal(true); // status wins even with a transient code
	});
});

describe('createBlobReceiveStream — an orphaned blob stream cannot crash the process (#1337)', () => {
	it('returns a PassThrough', () => {
		expect(createBlobReceiveStream()).to.be.instanceOf(PassThrough);
	});

	it('absorbs a destroy(error) instead of promoting it to an uncaughtException', async () => {
		// Models the blobsTimer sweep destroying a blob whose save never wired up a consumer (an app/source
		// error — e.g. `blob.save is not a function` on a v4→v5 store — left it orphaned in blobsInFlight).
		// Without the listener attached at creation, this destroy emits an unhandled 'error' and Node would
		// fail the test via uncaughtException on the next tick.
		const stream = createBlobReceiveStream();
		expect(stream.listenerCount('error')).to.be.greaterThan(0);
		stream.destroy(new Error('Timeout waiting for blob stream in replication'));
		await delay(0); // let the would-be unhandled 'error' fire (or not) before asserting
		expect(stream.destroyed).to.equal(true);
	});

	it("does not swallow propagation: a later error listener (e.g. saveBlob's pipeline) still receives the error", async () => {
		// Guards the one regression worth ruling out — that the creation-time no-op listener does not stop a
		// wired consumer's handler from seeing real save errors (#403 classification depends on this).
		const stream = createBlobReceiveStream();
		const saveError = new Error('save failed');
		let received;
		stream.on('error', (err) => (received = err));
		stream.destroy(saveError);
		await delay(0);
		expect(received).to.equal(saveError);
	});
});
