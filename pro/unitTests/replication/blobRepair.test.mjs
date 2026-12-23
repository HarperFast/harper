import assert from 'node:assert';
import { repairRecordBlobs } from '#src/pro/replication/blobRepair';
import { BlobReclamationBusyError, BlobRepairSupersededError } from '#src/resources/blob';

const target = { fileId: 'target' };

function fakeTable(entry) {
	return { tableName: 'Thing', primaryStore: { getEntry: () => entry } };
}

function fakeDeps({
	healthy = false,
	multi = false,
	isComplete = async () => false,
	originNameable = () => true,
} = {}) {
	return {
		collectTargets: async (_decoder, _id, _version, _nodeId, _damaged, declines) => {
			if (healthy) {
				declines.healthy = 1;
				return null;
			}
			if (multi) {
				declines['multi-blob'] = 1;
				return null;
			}
			return [target];
		},
		blobDamaged: async () => true,
		isComplete,
		originNameable,
	};
}

function donor(nodeName, answer, { connected = true } = {}) {
	const calls = [];
	return {
		nodeName,
		isConnected: connected,
		calls,
		async getRecord(request) {
			calls.push(request);
			return typeof answer === 'function' ? answer(request) : answer;
		},
	};
}

describe('repairRecordBlobs (harper#2134)', () => {
	it('classifies a missing and an older stored row without asking any donor', async () => {
		const peer = donor('B', false);
		const deps = fakeDeps();
		assert.strictEqual(await repairRecordBlobs(fakeTable(undefined), 1, [peer], { version: 5, deps }), 'no-entry');
		assert.strictEqual(await repairRecordBlobs(fakeTable({ version: 4 }), 1, [peer], { version: 5, deps }), 'stale');
		assert.strictEqual(peer.calls.length, 0);
	});

	it('is unrepairable without asking any donor when the stored row names an origin this node cannot name', async () => {
		const peer = donor('B', () => ({ repairSettled: Promise.resolve() }));
		assert.strictEqual(
			await repairRecordBlobs(fakeTable({ version: 5, nodeId: 9, value: {} }), 1, [peer], {
				version: 5,
				deps: fakeDeps({ isComplete: async () => true, originNameable: () => false }),
			}),
			'unrepairable'
		);
		assert.strictEqual(peer.calls.length, 0);
	});

	it('repairs a newer stored row that still references the damaged file, and leaves one that does not', async () => {
		const entry = { version: 6, nodeId: 2, value: {} };
		const peer = donor('B', () => ({ repairSettled: Promise.resolve() }));
		assert.strictEqual(
			await repairRecordBlobs(fakeTable(entry), 1, [peer], {
				version: 5,
				deps: fakeDeps({ isComplete: async () => true }),
			}),
			'repaired'
		);
		assert.strictEqual(peer.calls[0].entry, entry, 'the donor is asked for the row as it stands now');
		const idle = donor('C', false);
		assert.strictEqual(
			await repairRecordBlobs(fakeTable({ version: 6 }), 1, [idle], { version: 5, deps: fakeDeps({ healthy: true }) }),
			'healthy'
		);
		assert.strictEqual(idle.calls.length, 0);
	});

	it('awaits a stored row handed back as a promise', async () => {
		const peer = donor('B', false);
		const table = { tableName: 'Thing', primaryStore: { getEntry: async () => ({ version: 7 }) } };
		assert.strictEqual(await repairRecordBlobs(table, 1, [peer], { version: 9, deps: fakeDeps() }), 'stale');
	});

	it('classifies a healthy row and a row it cannot repair in place without asking any donor', async () => {
		const peer = donor('B', false);
		assert.strictEqual(
			await repairRecordBlobs(fakeTable({ version: 5 }), 1, [peer], { deps: fakeDeps({ healthy: true }) }),
			'healthy'
		);
		assert.strictEqual(
			await repairRecordBlobs(fakeTable({ version: 5 }), 1, [peer], { deps: fakeDeps({ multi: true }) }),
			'not-in-place'
		);
		assert.strictEqual(peer.calls.length, 0);
	});

	it('sends the stored row and its damaged blob as the repair target, skipping a donor without a tied copy', async () => {
		const entry = { version: 5, nodeId: 2, value: {} };
		const table = fakeTable(entry);
		let complete = false;
		const noCopy = donor('B', false);
		const withCopy = donor('C', () => {
			complete = true;
			return { repairSettled: Promise.resolve() };
		});
		const outcome = await repairRecordBlobs(table, 1, [noCopy, withCopy], {
			version: 5,
			deps: fakeDeps({ isComplete: async () => complete }),
		});
		assert.strictEqual(outcome, 'repaired');
		assert.strictEqual(noCopy.calls.length, 1);
		assert.strictEqual(withCopy.calls.length, 1);
		const sent = noCopy.calls[0];
		assert.strictEqual(sent.table, table);
		assert.strictEqual(sent.id, 1);
		assert.strictEqual(sent.blobRepairOnly, true);
		assert.strictEqual(sent.entry, entry);
		assert.strictEqual(sent.repairTarget, target);
	});

	it('a donor whose transfer lands bytes that are still incomplete is a transient failure, not a repair', async () => {
		const peer = donor('B', () => ({ repairSettled: Promise.resolve() }));
		assert.strictEqual(
			await repairRecordBlobs(fakeTable({ version: 5 }), 1, [peer], { deps: fakeDeps() }),
			'transient'
		);
	});

	it('waits out a transfer that keeps making progress past the timeout, and abandons one that goes idle', async () => {
		const slow = donor('B', () => ({
			repairSettled: new Promise((resolve) => setTimeout(resolve, 80)),
			repairProgress: () => Date.now(),
		}));
		assert.strictEqual(
			await repairRecordBlobs(fakeTable({ version: 5 }), 1, [slow], {
				timeoutMs: 20,
				deps: fakeDeps({ isComplete: async () => true }),
			}),
			'repaired'
		);
		let aborted = 0;
		const idleSince = Date.now();
		const idle = donor('B', () => ({
			repairSettled: new Promise(() => {}),
			repairProgress: () => idleSince,
			repairAbort: () => aborted++,
		}));
		assert.strictEqual(
			await repairRecordBlobs(fakeTable({ version: 5 }), 1, [idle], { timeoutMs: 20, deps: fakeDeps() }),
			'transient'
		);
		assert.strictEqual(aborted, 1);
	});

	it('a publish refused because the row stopped referencing the file mid-transfer is superseded, not a donor failure', async () => {
		const refused = new BlobRepairSupersededError();
		const first = donor('B', () => ({ repairSettled: Promise.reject(refused) }));
		const next = donor('C', () => ({ repairSettled: Promise.resolve() }));
		const outcome = await repairRecordBlobs(fakeTable({ version: 5 }), 1, [first, next], {
			deps: fakeDeps({ isComplete: async () => true }),
		});
		assert.strictEqual(outcome, 'superseded');
		assert.strictEqual(next.calls.length, 0);
	});

	it('restarts the idle clock when a socket pause ends, instead of measuring from the last chunk before it', async () => {
		const start = Date.now();
		const paused = donor('B', () => ({
			repairSettled: new Promise((resolve) => setTimeout(resolve, 75)),
			// progress is reported while the socket is paused, then falls back to the chunk before the pause
			repairProgress: () => (Date.now() - start < 50 ? Date.now() : start),
		}));
		assert.strictEqual(
			await repairRecordBlobs(fakeTable({ version: 5 }), 1, [paused], {
				timeoutMs: 40,
				deps: fakeDeps({ isComplete: async () => true }),
			}),
			'repaired'
		);
	});

	it('stops asking donors once one reports the stored row superseded during the round trip', async () => {
		const moved = donor('B', 'superseded');
		const next = donor('C', () => ({ repairSettled: Promise.resolve() }));
		const outcome = await repairRecordBlobs(fakeTable({ version: 5 }), 1, [moved, next], {
			deps: fakeDeps({ isComplete: async () => true }),
		});
		assert.strictEqual(outcome, 'superseded');
		assert.strictEqual(next.calls.length, 0);
	});

	it('a donor without the row yet, or behind the stored version, is a transient failure', async () => {
		const deps = fakeDeps();
		assert.strictEqual(
			await repairRecordBlobs(fakeTable({ version: 5 }), 1, [donor('B', undefined)], { deps }),
			'transient'
		);
		assert.strictEqual(
			await repairRecordBlobs(fakeTable({ version: 5 }), 1, [donor('B', 'behind')], { deps }),
			'transient'
		);
	});

	it('passes its timeout to the donor request, so a silent donor rejects there instead of lingering', async () => {
		const silent = donor('B', () => new Promise((_, reject) => setTimeout(() => reject(new Error('No answer')), 5)));
		assert.strictEqual(
			await repairRecordBlobs(fakeTable({ version: 5 }), 1, [silent], { timeoutMs: 20, deps: fakeDeps() }),
			'transient'
		);
		assert.strictEqual(silent.calls[0].timeoutMs, 20);
	});

	it('moves on from a donor that never answers once the timeout passes', async () => {
		const silent = donor(
			'B',
			(request) => new Promise((_, reject) => setTimeout(() => reject(new Error('No answer')), request.timeoutMs))
		);
		const good = donor('C', () => ({ repairSettled: Promise.resolve() }));
		const outcome = await repairRecordBlobs(fakeTable({ version: 5 }), 1, [silent, good], {
			timeoutMs: 20,
			deps: fakeDeps({ isComplete: async () => true }),
		});
		assert.strictEqual(outcome, 'repaired');
		assert.strictEqual(good.calls.length, 1);
	});

	it('abandons a transfer that never finishes, and ends the attempt as transient if its lock release is not seen', async () => {
		let aborted = 0;
		const stuck = donor('B', () => ({ repairSettled: new Promise(() => {}), repairAbort: () => aborted++ }));
		const good = donor('C', () => ({ repairSettled: Promise.resolve() }));
		const outcome = await repairRecordBlobs(fakeTable({ version: 5 }), 1, [stuck, good], {
			timeoutMs: 20,
			deps: fakeDeps({ isComplete: async () => true }),
		});
		assert.strictEqual(outcome, 'transient');
		assert.strictEqual(aborted, 1, 'the stalled stream is destroyed so its file lock is released');
		assert.strictEqual(good.calls.length, 0, 'no further donor is asked while the lock may still be held');
	});

	it('asks the next donor only once an abandoned transfer has settled, so its file lock is free', async () => {
		let abandon;
		let abandonedSettled = false;
		const stuck = donor('B', () => {
			const repairSettled = new Promise((_, reject) => {
				abandon = reject;
			});
			repairSettled.catch(() => {
				abandonedSettled = true;
			});
			return { repairSettled, repairAbort: () => setTimeout(() => abandon(new Error('abandoned')), 5) };
		});
		let askedAfterSettle;
		const good = donor('C', () => {
			askedAfterSettle = abandonedSettled;
			return { repairSettled: Promise.resolve() };
		});
		const outcome = await repairRecordBlobs(fakeTable({ version: 5 }), 1, [stuck, good], {
			timeoutMs: 20,
			deps: fakeDeps({ isComplete: async () => true }),
		});
		assert.strictEqual(outcome, 'repaired');
		assert.strictEqual(askedAfterSettle, true);
	});

	it('classifies a healthy stored row with no donor connected, rather than reporting no-donor', async () => {
		assert.strictEqual(
			await repairRecordBlobs(fakeTable({ version: 5 }), 1, [], { deps: fakeDeps({ healthy: true }) }),
			'healthy'
		);
	});

	it('is no-donor with nothing connected, and unrepairable when every donor lacks a tied copy', async () => {
		const deps = fakeDeps();
		assert.strictEqual(await repairRecordBlobs(fakeTable({ version: 5 }), 1, [], { deps }), 'no-donor');
		assert.strictEqual(
			await repairRecordBlobs(fakeTable({ version: 5 }), 1, [donor('B', false, { connected: false })], { deps }),
			'no-donor'
		);
		assert.strictEqual(
			await repairRecordBlobs(fakeTable({ version: 5 }), 1, [donor('B', false), donor('C', false)], { deps }),
			'unrepairable'
		);
	});

	it('a publish refused by a reclaim in progress moves on to the next donor, and is transient when none repairs', async () => {
		const busy = () => donor('B', () => ({ repairSettled: Promise.reject(new BlobReclamationBusyError()) }));
		let complete = false;
		const later = donor('C', () => {
			complete = true;
			return { repairSettled: Promise.resolve() };
		});
		const deps = fakeDeps({ isComplete: async () => complete });
		assert.strictEqual(await repairRecordBlobs(fakeTable({ version: 5 }), 1, [busy(), later], { deps }), 'repaired');
		assert.strictEqual(later.calls.length, 1);
		assert.strictEqual(
			await repairRecordBlobs(fakeTable({ version: 5 }), 1, [busy()], { deps: fakeDeps() }),
			'transient'
		);
	});
});
