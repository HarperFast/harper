import assert from 'node:assert';
import { createSkippedBlobReclaimer } from '#src/pro/replication/skippedBlobReclaimer';

function setup(reclaim) {
	const reclaimed = [];
	const generations = [];
	const errors = [];
	const blobsInFlight = new Map();
	const reclaimer = createSkippedBlobReclaimer(
		reclaim ??
			((blob, generation) => {
				reclaimed.push(blob);
				generations.push(generation);
			}),
		(blob, error) => errors.push({ blob, error }),
		(stream, streamKey) => blobsInFlight.get(streamKey) !== stream
	);
	let nextKey = 0;
	function mint({ registered = false, generation } = {}) {
		const blob = { name: 'minted' };
		const stream = { blob };
		const streamKey = 'file:' + nextKey++;
		if (registered) blobsInFlight.set(streamKey, stream);
		reclaimer.track(blob, stream, streamKey, generation);
		return { blob, stream, retire: () => blobsInFlight.delete(streamKey) };
	}
	return { reclaimer, reclaimed, generations, errors, mint };
}

describe('skipped-record blob reclaimer', function () {
	it('reclaims when the save settles after the skip', function () {
		const { reclaimer, reclaimed, mint } = setup();
		const { blob } = mint();
		reclaimer.release(blob);
		assert.deepStrictEqual(reclaimed, [], 'must not unlink a file its save is still writing');
		reclaimer.settled(blob);
		assert.deepStrictEqual(reclaimed, [blob]);
	});

	it('hands each blob back with the restore generation read when it was minted', function () {
		const { reclaimer, reclaimed, generations, mint } = setup();
		const first = mint({ generation: { epoch: 1 } });
		const second = mint({ generation: { epoch: 2 } });
		for (const { blob } of [second, first]) {
			reclaimer.release(blob);
			reclaimer.settled(blob);
		}
		assert.deepStrictEqual(reclaimed, [second.blob, first.blob]);
		assert.deepStrictEqual(generations, [{ epoch: 2 }, { epoch: 1 }]);
	});

	it('reclaims at the skip when the save already settled', function () {
		const { reclaimer, reclaimed, mint } = setup();
		const { blob } = mint();
		reclaimer.settled(blob);
		assert.deepStrictEqual(reclaimed, []);
		reclaimer.release(blob);
		assert.deepStrictEqual(reclaimed, [blob]);
	});

	it('never reclaims a blob a later applied record took, in either order', function () {
		for (const order of ['claim-then-skip', 'skip-then-claim']) {
			const { reclaimer, reclaimed, mint } = setup();
			const { blob } = mint();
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
		const { reclaimer, reclaimed, mint } = setup();
		const { blob } = mint();
		reclaimer.release(blob);
		reclaimer.claim(blob);
		reclaimer.settled(blob);
		reclaimer.settled(blob);
		assert.deepStrictEqual(reclaimed, []);
	});

	it('reclaims a blob one skipped record referenced twice', function () {
		const { reclaimer, reclaimed, mint } = setup();
		const { blob } = mint();
		reclaimer.claim(blob);
		reclaimer.release(blob);
		reclaimer.settled(blob);
		assert.deepStrictEqual(reclaimed, [], 'one of the two references is still unreleased');
		reclaimer.release(blob);
		assert.deepStrictEqual(reclaimed, [blob]);
	});

	it('reclaims a blob two skipped records shared', function () {
		const { reclaimer, reclaimed, mint } = setup();
		const { blob } = mint();
		reclaimer.release(blob);
		reclaimer.claim(blob);
		reclaimer.release(blob);
		reclaimer.settled(blob);
		assert.deepStrictEqual(reclaimed, [blob]);
	});

	it('waits for a still-registered transfer to retire, leaving the blob on its stream meanwhile', function () {
		const { reclaimer, reclaimed, mint } = setup();
		const { blob, stream, retire } = mint({ registered: true });
		reclaimer.release(blob);
		reclaimer.settled(blob);
		reclaimer.sweep();
		assert.deepStrictEqual(reclaimed, [], 'a later record can still be handed this blob from the stream');
		assert.strictEqual(stream.blob, blob, 'a later record must adopt the failed save, not mint from a dead stream');
		retire();
		reclaimer.sweep();
		assert.deepStrictEqual(reclaimed, [blob]);
		reclaimer.sweep();
		assert.deepStrictEqual(reclaimed, [blob]);
	});

	it('keeps a blob a record adopted while its transfer was waiting to retire', function () {
		const { reclaimer, reclaimed, mint } = setup();
		const { blob, retire } = mint({ registered: true });
		reclaimer.release(blob);
		reclaimer.settled(blob);
		reclaimer.claim(blob);
		retire();
		reclaimer.sweep();
		assert.deepStrictEqual(reclaimed, []);
	});

	it('reclaims at most once', function () {
		const { reclaimer, reclaimed, mint } = setup();
		const { blob } = mint();
		reclaimer.release(blob);
		reclaimer.settled(blob);
		reclaimer.settled(blob);
		reclaimer.release(blob);
		reclaimer.claim(blob);
		reclaimer.sweep();
		assert.deepStrictEqual(reclaimed, [blob]);
	});

	it('ignores blobs it never tracked (in-place repair targets, mints outside a resume window)', function () {
		const { reclaimer, reclaimed } = setup();
		const untracked = { name: 'repair-target' };
		reclaimer.claim(untracked);
		reclaimer.release(untracked);
		reclaimer.settled(untracked);
		reclaimer.sweep();
		assert.deepStrictEqual(reclaimed, []);
	});

	it('contains a reclaim that throws and reports it', function () {
		const failure = new Error('blob path unavailable');
		const { reclaimer, errors, mint } = setup(() => {
			throw failure;
		});
		const { blob } = mint();
		reclaimer.release(blob);
		assert.doesNotThrow(() => reclaimer.settled(blob));
		assert.deepStrictEqual(errors, [{ blob, error: failure }]);
	});
});
