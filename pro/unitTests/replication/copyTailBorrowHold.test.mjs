import assert from 'node:assert';
import { writeKeyId } from '#src/resources/DatabaseTransaction';
import { claimCopyTailAlias, releaseBorrowHolds, sendFrameEndTxn } from '#src/pro/replication/replicationConnection';

const LOG_KEY = 1765000000000;

function aliasFor(table, id) {
	return { blob: { fileId: 'stored' }, table, keyId: writeKeyId(id) };
}

// a file hold like holdBlobFile's: a count that each release drops once
function fileHolds(steps = []) {
	const state = { held: 0, steps };
	state.hold = () => {
		steps.push('hold');
		state.held++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			steps.push('release');
			state.held--;
		};
	};
	return state;
}

function probe(present, steps = []) {
	return () => {
		steps.push('probe');
		return present;
	};
}

describe('claimCopyTailAlias', () => {
	it('holds the stored file before probing it, and hands the hold to the borrowing log-frame record', () => {
		const steps = [];
		const files = fileHolds(steps);
		const claim = claimCopyTailAlias(aliasFor('t', 'k1'), 't', 'k1', LOG_KEY, files.hold, probe(true, steps));
		assert.strictEqual(typeof claim, 'function');
		assert.deepStrictEqual(steps, ['hold', 'probe']);
		assert.strictEqual(files.held, 1);
		claim();
		assert.strictEqual(files.held, 0);
	});

	it('releases the hold when the stored file is gone, and declines the alias', () => {
		const files = fileHolds();
		assert.strictEqual(claimCopyTailAlias(aliasFor('t', 'k1'), 't', 'k1', LOG_KEY, files.hold, probe(false)), false);
		assert.strictEqual(files.held, 0);
	});

	it('releases the hold when probing the stored file throws', () => {
		const files = fileHolds();
		const failingProbe = () => {
			throw new Error('EACCES');
		};
		assert.throws(
			() => claimCopyTailAlias(aliasFor('t', 'k1'), 't', 'k1', LOG_KEY, files.hold, failingProbe),
			/EACCES/
		);
		assert.strictEqual(files.held, 0);
	});

	it('declines without probing a file that is already being reclaimed', () => {
		const steps = [];
		const claim = claimCopyTailAlias(aliasFor('t', 'k1'), 't', 'k1', LOG_KEY, () => null, probe(true, steps));
		assert.strictEqual(claim, false);
		assert.deepStrictEqual(steps, []);
	});

	it('gives a GET_RECORD read of the same row its own copy, with no hold to hand off', () => {
		const steps = [];
		const files = fileHolds(steps);
		assert.strictEqual(
			claimCopyTailAlias(aliasFor('t', 'k1'), 't', 'k1', undefined, files.hold, probe(true, steps)),
			true
		);
		assert.deepStrictEqual(steps, ['probe']);
		assert.strictEqual(files.held, 0);
	});

	it('gives another row, or the same key in another table, its own copy', () => {
		const files = fileHolds();
		assert.strictEqual(claimCopyTailAlias(aliasFor('t', 'k1'), 't', 'k2', LOG_KEY, files.hold, probe(true)), true);
		assert.strictEqual(claimCopyTailAlias(aliasFor('t', 'k1'), 'u', 'k1', LOG_KEY, files.hold, probe(true)), true);
		assert.strictEqual(files.held, 0);
	});

	it('matches a composite key by value, not by identity', () => {
		const files = fileHolds();
		const claim = claimCopyTailAlias(aliasFor('t', ['a', 1]), 't', ['a', 1], LOG_KEY, files.hold, probe(true));
		assert.strictEqual(typeof claim, 'function');
		claim();
	});

	it('declines a copy whose stored file is gone', () => {
		assert.strictEqual(
			claimCopyTailAlias(aliasFor('t', 'k1'), 't', 'k2', LOG_KEY, fileHolds().hold, probe(false)),
			false
		);
	});
});

describe('borrow hold release', () => {
	function frameWithBorrows(count) {
		const files = fileHolds();
		const holds = [];
		for (let i = 0; i < count; i++)
			holds.push(claimCopyTailAlias(aliasFor('t', 'k1'), 't', 'k1', LOG_KEY, files.hold, probe(true)));
		return { files, holds };
	}

	// the end_txn the receive loop builds: onCommit and onFailure release what it carries
	function endTxn(holds) {
		return { onCommit: () => releaseBorrowHolds(holds), onFailure: () => releaseBorrowHolds(holds) };
	}

	it('keeps the holds through an accepted end_txn until its commit releases them', () => {
		const { files, holds } = frameWithBorrows(2);
		const event = endTxn(holds);
		assert.strictEqual(
			sendFrameEndTxn({ send: () => true }, event, holds, undefined, () => {}),
			true
		);
		assert.strictEqual(files.held, 2);
		event.onCommit();
		assert.strictEqual(files.held, 0);
	});

	it('releases the holds when the accepted end_txn fails', () => {
		const { files, holds } = frameWithBorrows(1);
		const event = endTxn(holds);
		sendFrameEndTxn({ send: () => undefined }, event, holds, undefined, () => {});
		event.onFailure();
		assert.strictEqual(files.held, 0);
	});

	it('releases the holds and queued copy rows of a refused end_txn, which runs neither callback', () => {
		const { files, holds } = frameWithBorrows(2);
		const queued = ['rows'];
		const released = [];
		const taken = sendFrameEndTxn({ send: () => false }, endTxn(holds), holds, queued, (rows) => released.push(rows));
		assert.strictEqual(taken, false);
		assert.strictEqual(files.held, 0);
		assert.deepStrictEqual(released, [queued]);
	});

	it('releases the holds of a frame abandoned before its end_txn, as on a superseded connection', () => {
		// the message handler's finally releases a frame's holds whenever no end_txn took them
		const { files, holds } = frameWithBorrows(3);
		releaseBorrowHolds(holds);
		assert.strictEqual(files.held, 0);
		releaseBorrowHolds(undefined);
	});

	it('releases each hold once, however many paths reach it', () => {
		const { files, holds } = frameWithBorrows(1);
		const event = endTxn(holds);
		sendFrameEndTxn({ send: () => false }, event, holds, undefined, () => {});
		event.onFailure();
		releaseBorrowHolds(holds);
		assert.strictEqual(files.held, 0);
	});
});
