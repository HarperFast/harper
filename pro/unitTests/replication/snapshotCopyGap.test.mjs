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
		Object.assign(state, { copied: false, compared: false }, overrides);
		const { node, source, sourceId, row, cursor, copied, compared } = state;
		return snapshotCopiesToPresent(
			state.joined,
			node,
			source,
			sourceId,
			row,
			cursor,
			() => copied,
			() => compared
		);
	};

	it('presents the mark of its snapshot from the join start', () => {
		assert.strictEqual(present(), '+pass-1');
	});
	it('presents a mark that matches nothing when its join was stamped without one', () => {
		const { sourceCopies: _dropped, ...unmarked } = joined;
		assert.strictEqual(present({ joined: unmarked }), '');
		assert.match(
			snapshotCopyGap('', true, () => '-'),
			/no record of the base copies its snapshot holds/
		);
	});
	it('presents a mark that matches nothing when its stamp cannot be read, since the route may stand on a join start', () => {
		assert.strictEqual(present({ joined: null }), '');
		assert.strictEqual(present({ joined: null, row: { seqId: FLOOR + 5 } }), '');
		assert.strictEqual(present({ joined: null, row: undefined }), undefined);
		assert.strictEqual(present({ joined: null, cursor: { copyStartTime: 1, currentTable: 'Item' } }), undefined);
		assert.strictEqual(present({ joined: null, copied: true }), undefined, 'one copy ends it');
	});
	it('presents nothing once a base copy from the source has finished here, though its route still stands on the join start', () => {
		// a copy ends at the source's last entry, and behind an idle source that is below the join start
		assert.strictEqual(present({ copied: true }), undefined);
	});
	it('still presents its mark once the route has moved, until the source is known to have compared it', () => {
		const moved = { row: { seqId: FLOOR + 5 } };
		assert.strictEqual(present(moved), '+pass-1', 'a relay moves the route and compares nothing');
		assert.strictEqual(present({ ...moved, copied: true }), undefined);
		assert.strictEqual(present({ compared: true }), '+pass-1', 'nothing received: a pass since would go unseen');
	});
	it('reads what the source answered only where that decides the mark', () => {
		const unread = () => assert.fail('read a record of the source’s answer');
		const { sourceCopies: _dropped, ...unmarked } = joined;
		const moved = { seqId: FLOOR + 5 };
		const ask = (stamp, row, cursor, compared = unread) =>
			snapshotCopiesToPresent(stamp, 'clone', 'leader', 0, row, cursor, unread, compared);
		assert.strictEqual(ask(unmarked, moved), undefined);
		assert.strictEqual(
			ask(joined, moved, undefined, () => true),
			undefined
		);
		assert.strictEqual(ask(undefined, onJoinStart), undefined);
		assert.strictEqual(ask(joined, onJoinStart, { currentTable: 'Item' }), undefined);
	});
	for (const [label, overrides] of [
		['once the source compared it and the route has moved', { row: { seqId: FLOOR + 5 }, compared: true }],
		[
			'for a join stamped without a mark once the route has moved',
			{ joined: { ...joined, sourceCopies: undefined }, row: { seqId: FLOOR + 5 } },
		],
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
	it('owes a copy when this database records no pass and the snapshot holds one, and does not say a pass began', () => {
		const gap = snapshotCopyGap('+pass-1', true, () => '-');
		assert.match(gap, /holds no record of a base copy that snapshot holds/);
		assert.doesNotMatch(gap, /began receiving/);
	});
	for (const malformed of [null, 0, 7, {}, ['+pass-1'], true, '', '+', 'pass-1']) {
		it(`owes a copy to a requester presenting ${JSON.stringify(malformed)} for a mark, and says the mark is unknown`, () => {
			assert.match(
				snapshotCopyGap(malformed, true, () => '+pass-1'),
				/no record of the base copies/
			);
			assert.match(
				snapshotCopyGap(malformed, true, () => '-'),
				/no record of the base copies/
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
		assert.strictEqual(await awaitNoLiveCopyPass(store([], new Set()), 5_000), 'idle');
		assert.strictEqual(await awaitNoLiveCopyPass(store(['dead'], new Set()), 5_000), 'idle');
		assert.ok(performance.now() - started < 400);
	});
	it('resolves once the live pass has ended', async () => {
		const live = new Set(['running']);
		const waiting = awaitNoLiveCopyPass(store(['running', 'dead'], live), 10_000);
		setTimeout(() => live.delete('running'), 100);
		assert.strictEqual(await waiting, 'idle');
	});
	it('gives up at its bound, or when told to stop, while the pass is still live', async () => {
		const live = new Set(['running']);
		assert.strictEqual(await awaitNoLiveCopyPass(store(['running'], live), 50), 'live');
		let stopped = false;
		const waiting = awaitNoLiveCopyPass(store(['running'], live), 60_000, () => stopped);
		stopped = true;
		assert.strictEqual(await waiting, 'live');
	});
	it('says it cannot tell, without a scan, once the database has closed', async () => {
		let scans = 0;
		const closed = { isOpen: () => false, dbisDb: { getRange: () => (scans++, []) }, hasLock: () => true };
		assert.strictEqual(await awaitNoLiveCopyPass(closed, 60_000), 'unknown');
		// drop preparation closes the catalogue before the root
		const catalogueClosed = { ...closed, isOpen: () => true };
		catalogueClosed.dbisDb = { ...closed.dbisDb, isOpen: () => false };
		assert.strictEqual(await awaitNoLiveCopyPass(catalogueClosed, 60_000), 'unknown');
		assert.strictEqual(scans, 0);
	});
	it('reads nothing once told to stop, as the database may be gone by then', async () => {
		let scans = 0;
		const retired = { dbisDb: { getRange: () => (scans++, []) }, hasLock: () => true };
		assert.strictEqual(await awaitNoLiveCopyPass(retired, 60_000, () => true), 'live');
		assert.strictEqual(scans, 0);
	});
	it('says it cannot tell when the scan fails, and gives up by its bound rather than a poll later', async () => {
		const dropped = {
			dbisDb: {
				getRange: () => {
					throw new Error('closed');
				},
			},
		};
		assert.strictEqual(await awaitNoLiveCopyPass(dropped, 60_000), 'unknown');
		const started = performance.now();
		assert.strictEqual(await awaitNoLiveCopyPass(store(['running'], new Set(['running'])), 50), 'live');
		assert.ok(performance.now() - started < 400, 'waited a whole poll past its bound');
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
		await persistMergedCopyBounds(T.dbisDB, new Map([[copier, 500]]), copier, rootStore, 'earlier', 400);
		assert.strictEqual(receivedCopiesMark(T.dbisDB), none);
		await settleCopyBounds(T.dbisDB, new Map([[copier, 450]]), copier, rootStore, 'earlier');

		assert.ok(rootStore.tryLock(copyPassLockKey('pass-1')));
		try {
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
			assert.strictEqual(await awaitNoLiveCopyPass(rootStore, 50), 'live');
			await settleCopyBounds(T.dbisDB, new Map([[copier, 450]]), copier, rootStore, 'pass-1');
			assert.strictEqual(receivedCopiesMark(T.dbisDB), begun, 'a settled pass stays in the mark');
		} finally {
			rootStore.unlock(copyPassLockKey('pass-1'));
		}
		assert.strictEqual(await awaitNoLiveCopyPass(rootStore, 50), 'idle');
		assert.strictEqual(
			snapshotCopyGap(receivedCopiesMark(T.dbisDB), true, () => receivedCopiesMark(T.dbisDB)),
			undefined
		);
	});

	it('does not count a pass against the node that sent it', async () => {
		const T = table({
			table: 'CopyPassSender',
			database: 'copy_pass_sender',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const rootStore = T.primaryStore.rootStore;
		const joiner = getIdOfRemoteNode('snapshot-joiner', T.auditStore);
		const member = getIdOfRemoteNode('other-member', T.auditStore);
		const atSnapshot = receivedCopiesMark(T.dbisDB, 'snapshot-joiner');
		const gapFor = (name) => snapshotCopyGap(atSnapshot, true, () => receivedCopiesMark(T.dbisDB, name));
		const begin = (peer, pass, from) =>
			persistMergedCopyBounds(T.dbisDB, new Map(), peer, rootStore, pass, undefined, true, from);

		assert.strictEqual(await begin(joiner, 'own-pass', 'snapshot-joiner'), true);
		assert.strictEqual(gapFor('snapshot-joiner'), undefined, 'the joiner holds every row it copied here');
		assert.match(gapFor('another-joiner'), /after that snapshot/);
		assert.strictEqual(await begin(member, 'member-pass', 'other-member'), true);
		assert.match(gapFor('snapshot-joiner'), /after that snapshot/);
		assert.strictEqual(await begin(joiner, 'own-pass-2', 'snapshot-joiner'), true);
		assert.match(gapFor('snapshot-joiner'), /after that snapshot/, "the member's pass still shows");
	});
});
