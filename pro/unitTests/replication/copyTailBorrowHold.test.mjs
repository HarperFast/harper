import assert from 'node:assert';
import { writeKeyId } from '#src/resources/DatabaseTransaction';
import { claimCopyTailAlias, releaseBorrowHolds, sendFrameEndTxn } from '#src/pro/replication/replicationConnection';

const LOG_KEY = 1765000000000;

function aliasFor(table, id) {
	return { blob: { fileId: 'stored' }, table, keyId: writeKeyId(id) };
}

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
		assert.strictEqual(claim.borrow, true);
		assert.deepStrictEqual(steps, ['hold', 'probe']);
		assert.strictEqual(files.held, 1);
		claim.release();
		assert.strictEqual(files.held, 0);
	});

	it('holds the stored file before probing it for a copy too, until the caller releases it', () => {
		const steps = [];
		const files = fileHolds(steps);
		const claim = claimCopyTailAlias(aliasFor('t', 'k1'), 't', 'k2', LOG_KEY, files.hold, probe(true, steps));
		assert.strictEqual(claim.borrow, false);
		assert.deepStrictEqual(steps, ['hold', 'probe']);
		assert.strictEqual(files.held, 1);
		claim.release();
		assert.strictEqual(files.held, 0);
	});

	it('releases the hold when the stored file is gone, and declines the alias', () => {
		for (const id of ['k1', 'k2']) {
			const files = fileHolds();
			assert.strictEqual(
				claimCopyTailAlias(aliasFor('t', 'k1'), 't', id, LOG_KEY, files.hold, probe(false)),
				undefined
			);
			assert.strictEqual(files.held, 0);
		}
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

	it('declines a borrow or a copy of a file already being reclaimed, without probing it', () => {
		for (const id of ['k1', 'k2']) {
			const steps = [];
			assert.strictEqual(
				claimCopyTailAlias(aliasFor('t', 'k1'), 't', id, LOG_KEY, () => null, probe(true, steps)),
				undefined
			);
			assert.deepStrictEqual(steps, []);
		}
	});

	it('makes a GET_RECORD read of the same row a copy, so no hold is left for a frame to adopt', () => {
		const claim = claimCopyTailAlias(aliasFor('t', 'k1'), 't', 'k1', undefined, fileHolds().hold, probe(true));
		assert.strictEqual(claim.borrow, false);
	});

	it('makes another row, or the same key in another table, a copy', () => {
		const files = fileHolds();
		assert.strictEqual(
			claimCopyTailAlias(aliasFor('t', 'k1'), 't', 'k2', LOG_KEY, files.hold, probe(true)).borrow,
			false
		);
		assert.strictEqual(
			claimCopyTailAlias(aliasFor('t', 'k1'), 'u', 'k1', LOG_KEY, files.hold, probe(true)).borrow,
			false
		);
	});

	it('copies for the same row when the incoming blob has another content type', () => {
		const alias = { ...aliasFor('t', 'k1'), blob: { type: 'image/png' } };
		const files = fileHolds();
		const claim = (type) => claimCopyTailAlias(alias, 't', 'k1', LOG_KEY, files.hold, probe(true), type);
		assert.strictEqual(claim('image/png').borrow, true);
		assert.strictEqual(claim('image/webp').borrow, false);
	});

	it('matches a composite key by value, not by identity', () => {
		const claim = claimCopyTailAlias(aliasFor('t', ['a', 1]), 't', ['a', 1], LOG_KEY, fileHolds().hold, probe(true));
		assert.strictEqual(claim.borrow, true);
	});
});

describe('borrow hold release', () => {
	function frameWithBorrows(count) {
		const files = fileHolds();
		const holds = [];
		for (let i = 0; i < count; i++)
			holds.push(claimCopyTailAlias(aliasFor('t', 'k1'), 't', 'k1', LOG_KEY, files.hold, probe(true)).release);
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
