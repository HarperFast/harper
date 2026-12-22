import assert from 'node:assert';
import { createRequire } from 'node:module';
import { table } from '#src/resources/databases';
import { getIdOfRemoteNode } from '#src/resources/nodeIdMapping';
import {
	copyPassLockKey,
	copyReservations,
	positionBefore,
	receivedCopiesMark,
} from '#src/resources/subscriptionCheckpoint';
import {
	awaitNoLiveCopyPass,
	persistMergedCopyBounds,
	retentionResumeDecision,
	settleCopyBounds,
	snapshotCopiesToPresent,
	snapshotCopyGap,
} from '#src/pro/replication/replicationConnection';
import { setMainIsWorker } from '#js/server/threads/manageThreads';

const { setupTestDBPath } = createRequire(import.meta.url)('../testUtils.js');
const isRocksDB = process.env.HARPER_STORAGE_ENGINE !== 'lmdb';

describe('A node that joined from a snapshot, asking the source it was taken from', () => {
	const FLOOR = 1_700_000_000_000;
	const joined = { source: 'leader', node: 'clone', sourceId: 0, ownNodeId: 3, floor: FLOOR, sourceCopies: '+pass-1' };
	const onJoinStart = { seqId: positionBefore(FLOOR) };
	const present = (overrides = {}) => {
		const state = { joined, node: 'clone', source: 'leader', sourceId: 0, row: onJoinStart, cursor: undefined };
		Object.assign(state, overrides);
		return snapshotCopiesToPresent(state.joined, state.node, state.source, state.sourceId, state.row, state.cursor);
	};

	it('presents the mark of its snapshot while nothing has arrived on that route', () => {
		assert.strictEqual(present(), '+pass-1');
	});
	it('presents a mark that matches nothing when its join was stamped without one', () => {
		const { sourceCopies: _dropped, ...unmarked } = joined;
		assert.strictEqual(present({ joined: unmarked }), '');
		assert.notStrictEqual(
			snapshotCopyGap('', true, () => '-'),
			undefined
		);
	});
	for (const [label, overrides] of [
		['once anything has arrived on the route', { row: { seqId: FLOOR + 5 } }],
		['with no position for the source', { row: undefined }],
		['while a copy from the source is being resumed', { cursor: { copyStartTime: 1, currentTable: 'Item' } }],
		['to a node other than the source', { source: 'member', sourceId: 2 }],
		['to a node that took the source’s name under another id', { sourceId: 4 }],
		['on a node that did not join from a snapshot', { joined: undefined }],
		['on a node whose database carries its source’s own join', { node: 'later-clone' }],
		['on a stamp with no floor', { joined: { ...joined, floor: 0 }, row: { seqId: positionBefore(0) } }],
	]) {
		it(`presents nothing ${label}`, () => assert.strictEqual(present(overrides), undefined));
	}
});

describe('A source deciding whether a snapshot it gave still holds what its log lacks', () => {
	const unread = () => assert.fail('an ordinary request reads no mark');

	it('replays to a requester that presents no mark, and reads nothing for it', () => {
		assert.strictEqual(snapshotCopyGap(undefined, true, unread), undefined);
		assert.strictEqual(snapshotCopyGap(undefined, false, unread), undefined);
	});
	it('replays to a requester whose snapshot holds every base copy pass this node has begun receiving', () => {
		assert.strictEqual(
			snapshotCopyGap('-', true, () => '-'),
			undefined
		);
		assert.strictEqual(
			snapshotCopyGap('+pass-1', true, () => '+pass-1'),
			undefined
		);
		assert.strictEqual(retentionResumeDecision(false, false, false, false), 'replay');
	});
	it('owes a copy once a pass began after the snapshot', () => {
		assert.match(
			snapshotCopyGap('-', true, () => '+pass-1'),
			/began receiving a base copy after that snapshot/
		);
		assert.match(
			snapshotCopyGap('+pass-1', true, () => '+pass-2'),
			/began receiving a base copy/
		);
	});
	for (const malformed of [null, 0, 7, {}, ['+pass-1'], true]) {
		it(`owes a copy to a requester presenting ${JSON.stringify(malformed)} for a mark`, () => {
			assert.notStrictEqual(
				snapshotCopyGap(malformed, true, () => '+pass-1'),
				undefined
			);
		});
	}
	it('owes a copy when it cannot read its own record, or keeps none', () => {
		const failing = () => {
			throw new Error('unreadable');
		};
		assert.match(snapshotCopyGap('+pass-1', true, failing), /cannot be read/);
		assert.match(snapshotCopyGap('+pass-1', false, unread), /keeps no record/);
	});
	it('copies for the gap as for a start it cannot vouch for, and replays with a warning to a receiver that refuses copies', () => {
		assert.strictEqual(retentionResumeDecision(false, true, false, false), 'copy');
		assert.strictEqual(retentionResumeDecision(false, true, false, true), 'replay-unvouched');
		assert.strictEqual(retentionResumeDecision(false, true, true, false, true), 'copy');
	});
});

describe('Waiting for the base copy a database is receiving to end', () => {
	const reservation = (pass) => ({ key: [Symbol.for('copyBound'), 1, 'reserved', pass] });
	function store(passes, live) {
		return {
			dbisDb: { getRange: () => passes.map(reservation) },
			hasLock: (key) => live.has(key[1]),
		};
	}

	it('does not wait when no pass is live, whatever dead passes left behind', async () => {
		const started = performance.now();
		assert.strictEqual(await awaitNoLiveCopyPass(store([], new Set()), 5_000), true);
		assert.strictEqual(await awaitNoLiveCopyPass(store(['dead'], new Set()), 5_000), true);
		assert.ok(performance.now() - started < 400);
	});
	it('resolves once the live pass has ended', async () => {
		const live = new Set(['running']);
		const waiting = awaitNoLiveCopyPass(store(['running', 'dead'], live), 10_000);
		setTimeout(() => live.delete('running'), 100);
		assert.strictEqual(await waiting, true);
	});
	it('gives up at its bound, or when told to stop, while the pass is still live', async () => {
		const live = new Set(['running']);
		assert.strictEqual(await awaitNoLiveCopyPass(store(['running'], live), 50), false);
		let stopped = false;
		const waiting = awaitNoLiveCopyPass(store(['running'], live), 60_000, () => stopped);
		stopped = true;
		assert.strictEqual(await waiting, false);
	});
});

describe('A base copy pass a database begins receiving', function () {
	if (!isRocksDB) return;
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
	});

	it('changes the mark with its first commit, is found live by its lock, and keeps the mark once settled', async () => {
		const T = table({
			table: 'CopyPassMark',
			database: 'copy_pass_mark',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const rootStore = T.primaryStore.rootStore;
		const copier = getIdOfRemoteNode('copy-pass-sender', T.auditStore);
		const none = receivedCopiesMark(T.dbisDB);
		// a commit of a pass already begun leaves the mark alone
		await persistMergedCopyBounds(T.dbisDB, new Map([[copier, 500]]), copier, rootStore, 'earlier', 400);
		assert.strictEqual(receivedCopiesMark(T.dbisDB), none);
		await settleCopyBounds(T.dbisDB, new Map([[copier, 450]]), copier, rootStore, 'earlier');

		assert.ok(rootStore.tryLock(copyPassLockKey('pass-1')));
		try {
			// the first commit names the pass even when it reserves nothing new
			assert.strictEqual(
				await persistMergedCopyBounds(T.dbisDB, new Map(), copier, rootStore, 'pass-1', undefined, true),
				true
			);
			const begun = receivedCopiesMark(T.dbisDB);
			assert.notStrictEqual(begun, none);
			assert.match(
				snapshotCopyGap(none, true, () => receivedCopiesMark(T.dbisDB)),
				/after that snapshot/
			);
			await persistMergedCopyBounds(T.dbisDB, new Map([[copier, 500]]), copier, rootStore, 'pass-1', 400);
			assert.deepStrictEqual(
				copyReservations(rootStore)
					.filter(({ live }) => live)
					.map(({ pass }) => pass),
				['pass-1']
			);
			assert.strictEqual(await awaitNoLiveCopyPass(rootStore, 50), false);
			await settleCopyBounds(T.dbisDB, new Map([[copier, 450]]), copier, rootStore, 'pass-1');
			assert.strictEqual(receivedCopiesMark(T.dbisDB), begun, 'a settled pass stays in the mark');
		} finally {
			rootStore.unlock(copyPassLockKey('pass-1'));
		}
		assert.strictEqual(await awaitNoLiveCopyPass(rootStore, 50), true);
		// a snapshot taken now holds the pass, so its joiner is replayed to
		assert.strictEqual(
			snapshotCopyGap(receivedCopiesMark(T.dbisDB), true, () => receivedCopiesMark(T.dbisDB)),
			undefined
		);
	});
});
