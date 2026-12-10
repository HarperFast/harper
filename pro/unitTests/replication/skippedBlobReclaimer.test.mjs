/**
 * Coverage for the reclaimer behind the leading-duplicate fast-skip's blob cleanup (see the fast-skip branch
 * and `receiveBlobs` in replicationConnection.ts). Decode saves a record's blobs to fresh files before the skip
 * decision, so a skipped record's files must be reclaimed — but a live transfer is shared by source file id, so a
 * later record can be handed the same minted blob, and deleting it then leaves that record pointing at nothing.
 */

import assert from 'node:assert';
import { createSkippedBlobReclaimer } from '#src/pro/replication/skippedBlobReclaimer';

function setup() {
	const reclaimed = [];
	const errors = [];
	const reclaimer = createSkippedBlobReclaimer(
		(blob) => reclaimed.push(blob),
		(blob, error) => errors.push({ blob, error })
	);
	return { reclaimer, reclaimed, errors };
}

function mint(reclaimer) {
	const blob = { name: 'minted' };
	const stream = { blob };
	reclaimer.track(blob, stream);
	return { blob, stream };
}

describe('skipped-record blob reclaimer', function () {
	it('reclaims when the save settles after the skip', function () {
		const { reclaimer, reclaimed } = setup();
		const { blob } = mint(reclaimer);
		reclaimer.release(blob);
		assert.deepStrictEqual(reclaimed, [], 'must not unlink a file its save is still writing');
		reclaimer.settled(blob);
		assert.deepStrictEqual(reclaimed, [blob]);
	});

	it('reclaims at the skip when the save already settled', function () {
		const { reclaimer, reclaimed } = setup();
		const { blob } = mint(reclaimer);
		reclaimer.settled(blob);
		assert.deepStrictEqual(reclaimed, []);
		reclaimer.release(blob);
		assert.deepStrictEqual(reclaimed, [blob]);
	});

	it('never reclaims a blob a later applied record took, in either order', function () {
		for (const order of ['claim-then-skip', 'skip-then-claim']) {
			const { reclaimer, reclaimed } = setup();
			const { blob } = mint(reclaimer);
			if (order === 'claim-then-skip') {
				reclaimer.claim(blob);
				reclaimer.release(blob);
			} else {
				reclaimer.release(blob);
				reclaimer.claim(blob);
			}
			reclaimer.settled(blob);
			assert.deepStrictEqual(reclaimed, [], `${order}: the applied record still references this file`);
		}
	});

	it('never reclaims a blob a fetch took after the skip, even once the save settled', function () {
		const { reclaimer, reclaimed } = setup();
		const { blob } = mint(reclaimer);
		reclaimer.release(blob);
		reclaimer.claim(blob);
		reclaimer.settled(blob);
		reclaimer.settled(blob);
		assert.deepStrictEqual(reclaimed, []);
	});

	it('reclaims a blob one skipped record referenced twice', function () {
		const { reclaimer, reclaimed } = setup();
		const { blob } = mint(reclaimer);
		reclaimer.claim(blob); // the record's second reference to the same source file
		reclaimer.release(blob);
		reclaimer.settled(blob);
		assert.deepStrictEqual(reclaimed, [], 'one of the two references is still unreleased');
		reclaimer.release(blob);
		assert.deepStrictEqual(reclaimed, [blob]);
	});

	it('reclaims a blob two skipped records shared', function () {
		const { reclaimer, reclaimed } = setup();
		const { blob } = mint(reclaimer);
		reclaimer.release(blob);
		reclaimer.claim(blob);
		reclaimer.release(blob);
		reclaimer.settled(blob);
		assert.deepStrictEqual(reclaimed, [blob]);
	});

	it('detaches a reclaimed blob from its stream so a later record cannot adopt it', function () {
		const { reclaimer } = setup();
		const { blob, stream } = mint(reclaimer);
		reclaimer.settled(blob);
		reclaimer.release(blob);
		assert.strictEqual(stream.blob, undefined);
	});

	it('leaves a stream that has moved on to another blob alone', function () {
		const { reclaimer } = setup();
		const { blob, stream } = mint(reclaimer);
		const successor = { name: 'successor' };
		stream.blob = successor;
		reclaimer.settled(blob);
		reclaimer.release(blob);
		assert.strictEqual(stream.blob, successor);
	});

	it('reclaims at most once', function () {
		const { reclaimer, reclaimed } = setup();
		const { blob } = mint(reclaimer);
		reclaimer.release(blob);
		reclaimer.settled(blob);
		reclaimer.settled(blob);
		reclaimer.release(blob);
		reclaimer.claim(blob);
		assert.deepStrictEqual(reclaimed, [blob]);
	});

	it('ignores blobs it never tracked (in-place repair targets, mints outside a resume window)', function () {
		const { reclaimer, reclaimed } = setup();
		const untracked = { name: 'repair-target' };
		reclaimer.claim(untracked);
		reclaimer.release(untracked);
		reclaimer.settled(untracked);
		assert.deepStrictEqual(reclaimed, []);
	});

	it('contains a reclaim that throws and reports it', function () {
		const failure = new Error('blob path unavailable');
		const errors = [];
		const reclaimer = createSkippedBlobReclaimer(
			() => {
				throw failure;
			},
			(blob, error) => errors.push({ blob, error })
		);
		const blob = { name: 'minted' };
		reclaimer.track(blob, { blob });
		reclaimer.release(blob);
		assert.doesNotThrow(() => reclaimer.settled(blob));
		assert.deepStrictEqual(errors, [{ blob, error: failure }]);
	});
});
