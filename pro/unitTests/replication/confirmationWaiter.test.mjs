/**
 * Coverage for createConfirmationWaiter — the `replicatedConfirmation` promise a write awaits
 * before responding (replication/knownNodes.ts).
 *
 * harper-pro#213: a write using `replicatedConfirmation` together with `replicateTo` (or any other
 * combination where the requested confirmation count doesn't get fully acked) hung the request
 * forever. The waiter promise had no timeout/reject path at all, and its `awaiting` entry was never
 * removed — not even after a successful resolve — so every confirmed write also permanently leaked an
 * entry that every later replicated-time update iterated over.
 *
 * `awaiting` is a Set, not an array: both settle paths (confirmed, and timed out) remove their own
 * entry immediately via `Set.delete`, an O(1) operation regardless of how many other waiters are
 * pending. Two earlier revisions of this fix used an array instead and were caught by pre-push
 * review: splicing mid-iteration skipped other waiters confirmable in the same batch; a deferred
 * "compact on the next unrelated notify call" scheme could still leak a timed-out entry forever
 * against a peer that never sends another update; and a spread-based compaction
 * (`push(...manyEntries)`) threw `RangeError: Maximum call stack size exceeded` at scale. The Set
 * design has none of these failure modes — a for-of over a Set may safely delete the current or any
 * other entry mid-iteration, and there is no batch-compaction step at all.
 *
 * Confirmations are tracked by peer identity (a `Set<string>` of node names), not a bare counter
 * (harper-pro#633 review): the shared-buffer write a peer's status update makes and the JS watcher
 * callback that reacts to it are not atomic, so the same peer can be credited once via the
 * `alreadyConfirmedPeers` seed and again via its own first post-registration
 * `notifyConfirmedWaiters` crossing. A bare counter double-counts that peer and produces a false
 * confirmation; a per-peer Set naturally dedupes it.
 *
 * These tests exercise the extracted waiter directly (no real cluster/commit needed): it must resolve
 * once `confirmationCount` distinct peers confirm, reject with a clear, bounded error if they never
 * arrive, and always end up removed from `awaiting` the instant it settles. In production
 * `onConfirm(nodeName)` is only ever invoked by notifyConfirmedWaiters (never called directly), so
 * these tests drive confirmations the same way — through notifyConfirmedWaiters — except where a test
 * is specifically about the raw entry contract (the late-onConfirm no-op case).
 */

import { expect } from 'chai';
import {
	createConfirmationWaiter,
	notifyConfirmedWaiters,
	countAlreadyConfirmedPeers,
	assertResidentsReachable,
} from '#src/pro/replication/knownNodes';

import { get, setProperty } from '#src/utility/environment/environmentManager';
import {
	ACKED_CONFIRMATION_MARKER_POSITION,
	CONFIRMATION_MARKERS_SUPPORTED,
	CONFIRMATION_MARKERS_UNSUPPORTED,
	CONFIRMATION_STATUS_POSITION,
	PEER_CONFIRMATION_MARKERS_POSITION,
	REPLICATION_SHARED_STATUS_SLOTS,
	fullSendCoverage,
	noteSendCoverageLost,
	resetReplicationSharedStatus,
	setSendCoverage,
} from '#src/pro/replication/sharedStatusSlots';

function keyStatus(confirmed) {
	const status = new Float64Array(REPLICATION_SHARED_STATUS_SLOTS);
	status[PEER_CONFIRMATION_MARKERS_POSITION] = CONFIRMATION_MARKERS_UNSUPPORTED;
	status[CONFIRMATION_STATUS_POSITION] = confirmed;
	return status;
}

function markerStatus(confirmed, acked) {
	const status = keyStatus(confirmed);
	status[PEER_CONFIRMATION_MARKERS_POSITION] = CONFIRMATION_MARKERS_SUPPORTED;
	status[ACKED_CONFIRMATION_MARKER_POSITION] = acked;
	return status;
}

describe('createConfirmationWaiter', () => {
	it('reads the configured explicit timeout when creating each waiter', async () => {
		const prior = get('replication_confirmationTimeout');
		const awaiting = new Set();
		try {
			for (const setting of [15, '60000']) {
				setProperty('replication_confirmationTimeout', setting);
				const waiting = createConfirmationWaiter(awaiting, 'configured-timeout', 100, 1);
				const outcome = await Promise.race([
					waiting.then(
						() => 'confirmed',
						(error) => error
					),
					new Promise((resolve) => setTimeout(() => resolve('still waiting'), 200)),
				]);
				notifyConfirmedWaiters(awaiting, 'cleanup', keyStatus(101));
				if (setting === 15) {
					expect(outcome).to.be.instanceOf(Error);
					expect(outcome.message).to.match(/confirm replication|confirmation/i);
				} else {
					expect(outcome).to.equal('still waiting');
					await waiting;
				}
			}
		} finally {
			notifyConfirmedWaiters(awaiting, 'cleanup', keyStatus(101));
			setProperty('replication_confirmationTimeout', prior);
		}
	});

	it('resolves once confirmationCount distinct peers confirm, and is immediately removed from awaiting', async () => {
		const awaiting = new Set();
		const promise = createConfirmationWaiter(awaiting, 'data', 100, 2, 5000);
		expect(awaiting.size).to.equal(1);
		notifyConfirmedWaiters(awaiting, 'peer1', keyStatus(200)); // 1st peer acks — not yet at confirmationCount
		expect(awaiting.size).to.equal(1);
		notifyConfirmedWaiters(awaiting, 'peer2', keyStatus(200)); // 2nd distinct peer acks — reaches confirmationCount
		await promise;
		expect(awaiting.size).to.equal(0);
	});

	it('rejects with a bounded, descriptive error if confirmations never arrive (harper-pro#213 hang), and removes its entry', async () => {
		const awaiting = new Set();
		const promise = createConfirmationWaiter(awaiting, 'data', 100, 1, 20);
		expect(awaiting.size).to.equal(1);
		let error;
		try {
			await promise;
		} catch (err) {
			error = err;
		}
		expect(error).to.be.an('error');
		expect(error.message).to.match(/Timed out.*replication confirmation.*1 node.*"data"/);
		expect(error.statusCode).to.equal(504);
		// the whole point: the entry must not be left behind to leak/keep firing after timeout
		expect(awaiting.size).to.equal(0);
	});

	it('rejects after timeout even if only a partial count of confirmations arrived', async () => {
		const awaiting = new Set();
		const promise = createConfirmationWaiter(awaiting, 'data', 100, 3, 20);
		notifyConfirmedWaiters(awaiting, 'peer1', keyStatus(200));
		let error;
		try {
			await promise;
		} catch (err) {
			error = err;
		}
		expect(error.message).to.include('received 1');
		expect(awaiting.size).to.equal(0);
	});

	it('ignores late onConfirm() calls that arrive after the waiter already timed out', async () => {
		const awaiting = new Set();
		const promise = createConfirmationWaiter(awaiting, 'data', 100, 1, 10);
		const [entry] = awaiting;
		try {
			await promise;
		} catch {
			// expected: it already timed out
		}
		// A late-arriving ack (e.g. a peer that eventually catches up) must not throw or resolve twice.
		expect(() => entry.onConfirm('peer1')).to.not.throw();
	});

	it('does not leak an entry for a request that never gets a single confirmation', async () => {
		const awaiting = new Set();
		await createConfirmationWaiter(awaiting, 'data', 100, 5, 10).catch(() => {});
		expect(awaiting.size).to.equal(0);
	});

	// A single peer confirming the same crossing more than once (e.g. two databases sharing an
	// audit store causing duplicate watcher fan-out) must not be counted twice — only a distinct
	// SECOND peer should move the waiter toward confirmationCount.
	it('does not double-count repeated confirmations from the same peer', async () => {
		const awaiting = new Set();
		const promise = createConfirmationWaiter(awaiting, 'data', 100, 2, 20);
		notifyConfirmedWaiters(awaiting, 'peer1', keyStatus(200));
		notifyConfirmedWaiters(awaiting, 'peer1', keyStatus(200)); // same peer again — must not count as a 2nd confirmation
		let error;
		try {
			await promise;
		} catch (err) {
			error = err;
		}
		expect(error.message).to.include('received 1');
		expect(awaiting.size).to.equal(0);
	});

	// Regression for a pre-push review finding on an earlier (array-based) revision of this fix:
	// notifyConfirmedWaiters fans one replicated-time crossing out to every pending waiter for a
	// database, and each settling waiter removes itself from the shared collection. With an array and
	// a naive for-of, splicing mid-iteration skips whichever entry shifts into the just-vacated index,
	// silently dropping other waiters confirmable in the same batch. A Set has no such hazard (deleting
	// mid-for-of is well-defined), but this test drives several single-confirmation waiters sharing one
	// `awaiting` Set through the real production helper to confirm every one of them settles.
	it('notifyConfirmedWaiters settles every waiter confirmable in one batch, not just every other one', async () => {
		const awaiting = new Set();
		const promises = [
			createConfirmationWaiter(awaiting, 'data', 100, 1, 5000),
			createConfirmationWaiter(awaiting, 'data', 100, 1, 5000),
			createConfirmationWaiter(awaiting, 'data', 100, 1, 5000),
		];
		expect(awaiting.size).to.equal(3);
		notifyConfirmedWaiters(awaiting, 'peer1', keyStatus(200));
		await Promise.all(promises);
		expect(awaiting.size).to.equal(0);
	});

	it('a peer without confirmation markers confirms every waiter whose key its maximum has passed', async () => {
		const awaiting = new Set();
		const before = createConfirmationWaiter(awaiting, 'data', 50, 1, 5000);
		const inRange = createConfirmationWaiter(awaiting, 'data', 100, 1, 5000);
		const after = createConfirmationWaiter(awaiting, 'data', 200, 1, 20); // past its maximum: times out
		notifyConfirmedWaiters(awaiting, 'peer1', keyStatus(150));
		await Promise.all([before, inRange]);
		expect(awaiting.size).to.equal(1);
		expect(
			await after.then(
				() => undefined,
				(err) => err
			)
		).to.be.an('error');
		expect(awaiting.size).to.equal(0);
	});

	it('a peer with confirmation markers confirms only once it acknowledges the waiter marker, whatever its key maximum (harper-pro#1351)', async () => {
		const awaiting = new Set();
		// the write committed with key 100 after a write keyed 150 was delivered: the key maximum already passes it
		const waiting = createConfirmationWaiter(awaiting, 'data', 100, 1, 5000, new Set(), undefined, undefined, 7);
		notifyConfirmedWaiters(awaiting, 'peer1', markerStatus(150, 6));
		expect(awaiting.size).to.equal(1);
		notifyConfirmedWaiters(awaiting, 'peer1', markerStatus(150, 7));
		await waiting;
		expect(awaiting.size).to.equal(0);
	});

	it('a peer whose marker support is not known yet confirms nothing', async () => {
		const awaiting = new Set();
		const waiting = createConfirmationWaiter(awaiting, 'data', 100, 1, 20, new Set(), undefined, undefined, 3);
		const unknown = keyStatus(500);
		unknown[PEER_CONFIRMATION_MARKERS_POSITION] = 0;
		unknown[ACKED_CONFIRMATION_MARKER_POSITION] = 9;
		notifyConfirmedWaiters(awaiting, 'peer1', unknown);
		expect(
			await waiting.then(
				() => undefined,
				(err) => err
			)
		).to.be.an('error');
	});

	it('runs onSettled once when a waiter confirms, times out, or is confirmed at registration', async () => {
		let settled = 0;
		const awaiting = new Set();
		const confirmed = createConfirmationWaiter(
			awaiting,
			'data',
			100,
			1,
			5000,
			new Set(),
			undefined,
			undefined,
			1,
			() => settled++
		);
		notifyConfirmedWaiters(awaiting, 'peer1', markerStatus(0, 1));
		notifyConfirmedWaiters(awaiting, 'peer1', markerStatus(0, 1));
		await confirmed;
		await createConfirmationWaiter(
			awaiting,
			'data',
			100,
			1,
			10,
			new Set(),
			undefined,
			undefined,
			2,
			() => settled++
		).catch(() => {});
		await createConfirmationWaiter(
			awaiting,
			'data',
			100,
			1,
			10,
			new Set(['peer1']),
			undefined,
			undefined,
			3,
			() => settled++
		);
		expect(settled).to.equal(3);
	});

	// notifyConfirmedWaiters must only remove entries that actually settle during this call — a
	// partially-confirmed multi-peer waiter sitting alongside a fully-settled one in the same Set must
	// survive untouched.
	it('removes only the settled entry out of a mixed batch, leaving the still-pending one', async () => {
		const awaiting = new Set();
		const single = createConfirmationWaiter(awaiting, 'data', 100, 1, 5000); // settles this call
		const needsTwo = createConfirmationWaiter(awaiting, 'data', 100, 2, 5000); // needs a 2nd distinct peer
		notifyConfirmedWaiters(awaiting, 'peer1', keyStatus(200));
		await single;
		expect(awaiting.size).to.equal(1); // needsTwo survives, still counting
		notifyConfirmedWaiters(awaiting, 'peer2', keyStatus(200));
		await needsTwo;
		expect(awaiting.size).to.equal(0);
	});

	// The scenario a prior revision of this fix (deferred/"lazy compaction" timeout cleanup) still got
	// wrong: a peer that never sends another update after some waiters against it have already timed
	// out. With immediate, independent removal on both settle paths, this can no longer leak — nothing
	// about a timed-out entry's cleanup depends on any other waiter or any future notify call.
	it('a peer that goes permanently silent does not accumulate timed-out entries across repeated writes', async () => {
		const awaiting = new Set();
		for (let i = 0; i < 5; i++) {
			await createConfirmationWaiter(awaiting, 'data', 100 + i, 1, 10).catch(() => {});
		}
		expect(awaiting.size).to.equal(0);
	});

	// harper-pro#633 review: a peer can ack (advance its shared replicated-time position) before the
	// waiter for that write registers — notifyConfirmedWaiters only fires on a peer's NEXT status
	// update, so an ack that already landed would otherwise never be credited, and a fully-replicated
	// write would time out anyway. alreadyConfirmedPeers seeds the waiter with the names of peers
	// already visible as confirmed at registration time, closing that gap.
	describe('alreadyConfirmedPeers (pre-registration confirmations)', () => {
		it('resolves immediately without registering an entry when already fully confirmed', async () => {
			const awaiting = new Set();
			await createConfirmationWaiter(awaiting, 'data', 100, 2, 5000, new Set(['peer1', 'peer2']));
			expect(awaiting.size).to.equal(0);
		});

		it('resolves immediately when already-confirmed peers exceed what was requested', async () => {
			const awaiting = new Set();
			await createConfirmationWaiter(awaiting, 'data', 100, 1, 5000, new Set(['peer1', 'peer2', 'peer3']));
			expect(awaiting.size).to.equal(0);
		});

		it('seeds the confirmed set so only the remaining peers are needed', async () => {
			const awaiting = new Set();
			const promise = createConfirmationWaiter(awaiting, 'data', 100, 3, 5000, new Set(['peer1', 'peer2']));
			expect(awaiting.size).to.equal(1);
			notifyConfirmedWaiters(awaiting, 'peer3', keyStatus(200)); // the one remaining peer acks
			await promise;
			expect(awaiting.size).to.equal(0);
		});

		it('reflects the seeded count in the timeout error message if the rest never arrive', async () => {
			const awaiting = new Set();
			const promise = createConfirmationWaiter(awaiting, 'data', 100, 3, 20, new Set(['peer1', 'peer2']));
			let error;
			try {
				await promise;
			} catch (err) {
				error = err;
			}
			expect(error.message).to.include('received 2');
		});

		it('defaults to empty (no behavior change) when not provided', async () => {
			const awaiting = new Set();
			const promise = createConfirmationWaiter(awaiting, 'data', 100, 1, 5000);
			expect(awaiting.size).to.equal(1);
			notifyConfirmedWaiters(awaiting, 'peer1', keyStatus(200));
			await promise;
		});

		// harper-pro#633 review (cb1kenobi): a peer counted in the seed must not be credited again if
		// its own watcher callback later fires a crossing that includes this waiter's txnTime — that
		// callback can legitimately fire after registration even though the shared-buffer position it
		// reports was already reflected in the seed, since the buffer write and the callback that reacts
		// to it are not atomic. Only a distinct second peer should complete the waiter.
		it('does not double-count a peer that was already in the seed when it later reports the same crossing', async () => {
			const awaiting = new Set();
			const promise = createConfirmationWaiter(awaiting, 'data', 100, 2, 20, new Set(['peer1']));
			expect(awaiting.size).to.equal(1);
			notifyConfirmedWaiters(awaiting, 'peer1', keyStatus(150)); // peer1's own callback catching up — must not double-count
			let error;
			try {
				await promise;
			} catch (err) {
				error = err;
			}
			expect(error.message).to.include('received 1');
			expect(awaiting.size).to.equal(0);
			// but a distinct second peer still completes it
			const awaiting2 = new Set();
			const promise2 = createConfirmationWaiter(awaiting2, 'data', 100, 2, 5000, new Set(['peer1']));
			notifyConfirmedWaiters(awaiting2, 'peer1', keyStatus(150));
			notifyConfirmedWaiters(awaiting2, 'peer2', keyStatus(200));
			await promise2;
			expect(awaiting2.size).to.equal(0);
		});
	});

	// PR #633 review (gemini-code-assist): a zero/negative confirmationCount (e.g. a misconfigured or
	// unresolved `replicatedConfirmation`) would previously never reach the target count via onConfirm
	// and would hang until timeout. The `alreadyConfirmedPeers.size >= confirmationCount` guard above
	// resolves this too, since an empty Set's size (0) already meets or exceeds any non-positive count.
	it('resolves immediately for a zero or negative confirmationCount instead of hanging until timeout', async () => {
		const awaiting = new Set();
		await createConfirmationWaiter(awaiting, 'data', 100, 0, 5000);
		await createConfirmationWaiter(awaiting, 'data', 100, -1, 5000);
		expect(awaiting.size).to.equal(0);
	});
});

describe('a peer the write was not checked against', () => {
	const recipients = new Map([['recipient', undefined]]);

	it('is not credited by its status when the wait starts', () => {
		const confirmationsByNode = new Map([
			['recipient', new Map([['data', keyStatus(100)]])],
			['other', new Map([['data', keyStatus(100)]])],
		]);
		expect(countAlreadyConfirmedPeers(confirmationsByNode, 'data', 100, 0, recipients)).to.deep.equal(
			new Set(['recipient'])
		);
	});

	it('does not settle the wait by acknowledging', async () => {
		const awaiting = new Set();
		const wait = createConfirmationWaiter(
			awaiting,
			'data',
			100,
			1,
			5000,
			new Set(),
			undefined,
			undefined,
			0,
			undefined,
			recipients
		);
		notifyConfirmedWaiters(awaiting, 'other', keyStatus(100));
		expect(awaiting.size).to.equal(1);
		notifyConfirmedWaiters(awaiting, 'recipient', keyStatus(100));
		await wait;
		expect(awaiting.size).to.equal(0);
	});
});

describe('a peer whose sender may have skipped a table since the check', () => {
	const credited = (status, coverage) =>
		countAlreadyConfirmedPeers(
			new Map([['peer', new Map([['data', status]])]]),
			'data',
			100,
			0,
			new Map([['peer', coverage]])
		).size;

	it('is credited only if it has a row or its coverage has not moved', () => {
		const status = keyStatus(100);
		const before = fullSendCoverage(status);
		expect(credited(status, before)).to.equal(1);
		setSendCoverage(status, false);
		expect(credited(status, before)).to.equal(0);
		expect(credited(status, undefined)).to.equal(1);
		// a table left out for part of the wait, and nothing left out any more
		setSendCoverage(status, true);
		expect(credited(status, before)).to.equal(0);
		expect(credited(status, fullSendCoverage(status))).to.equal(1);
	});

	it('is not credited after a record of an unknown table was skipped', async () => {
		const awaiting = new Set();
		const status = keyStatus(100);
		const checked = new Map([['peer', fullSendCoverage(status)]]);
		const wait = createConfirmationWaiter(
			awaiting,
			'data',
			100,
			1,
			20,
			new Set(),
			undefined,
			undefined,
			0,
			undefined,
			checked
		);
		noteSendCoverageLost(status);
		notifyConfirmedWaiters(awaiting, 'peer', status);
		const error = await wait.then(
			() => undefined,
			(error) => error
		);
		expect(error?.statusCode).to.equal(504);
		expect(fullSendCoverage(status), 'the next write counts the peer').to.not.equal(undefined);
	});

	it('is not credited after its name was removed and added again', () => {
		const status = keyStatus(100);
		const before = fullSendCoverage(status);
		noteSendCoverageLost(status);
		expect(resetReplicationSharedStatus(status)).to.equal(true);
		status[CONFIRMATION_STATUS_POSITION] = 100;
		expect(credited(status, before)).to.equal(0);
		setSendCoverage(status, false);
		expect(resetReplicationSharedStatus(status)).to.equal(true);
		expect(fullSendCoverage(status), 'nothing is left out for the peer that joins').to.be.greaterThan(before);
		expect(resetReplicationSharedStatus(status), 'nothing left to clear').to.equal(false);
	});
});

describe('createConfirmationWaiter with resident peer lists', () => {
	const timedOut = (promise) =>
		promise.then(
			() => undefined,
			(error) => error
		);

	it('does not count a non-resident peer that has applied the write', async () => {
		const awaiting = new Set();
		const promise = createConfirmationWaiter(awaiting, 'data', 100, 1, 20, new Set(), [['resident']]);
		notifyConfirmedWaiters(awaiting, 'non-resident', keyStatus(200));
		const error = await timedOut(promise);
		expect(error.statusCode).to.equal(504);
		expect(error.message).to.include('received 0 from the residents');
		expect(error.message).to.include('(resident)');
		expect(awaiting.size).to.equal(0);
	});

	it('resolves once a resident peer confirms', async () => {
		const awaiting = new Set();
		const promise = createConfirmationWaiter(awaiting, 'data', 100, 1, 5000, new Set(), [['resident']]);
		notifyConfirmedWaiters(awaiting, 'non-resident', keyStatus(200));
		expect(awaiting.size).to.equal(1);
		notifyConfirmedWaiters(awaiting, 'resident', keyStatus(200));
		await promise;
		expect(awaiting.size).to.equal(0);
	});

	it('ignores non-resident peers in the already-confirmed seed', async () => {
		const awaiting = new Set();
		const promise = createConfirmationWaiter(awaiting, 'data', 100, 1, 5000, new Set(['non-resident']), [['resident']]);
		expect(awaiting.size).to.equal(1);
		notifyConfirmedWaiters(awaiting, 'resident', keyStatus(200));
		await promise;
		await createConfirmationWaiter(awaiting, 'data', 100, 1, 5000, new Set(['resident']), [['resident']]);
		expect(awaiting.size).to.equal(0);
	});

	it('requires the count from the residents of each record, not one pool of peers', async () => {
		const awaiting = new Set();
		const promise = createConfirmationWaiter(awaiting, 'data', 100, 1, 5000, new Set(), [['a'], ['b', 'c']]);
		notifyConfirmedWaiters(awaiting, 'a', keyStatus(200));
		expect(awaiting.size).to.equal(1);
		notifyConfirmedWaiters(awaiting, 'c', keyStatus(200));
		await promise;
		expect(awaiting.size).to.equal(0);
	});

	it('counts one peer toward every record it is resident for', async () => {
		const awaiting = new Set();
		const promise = createConfirmationWaiter(awaiting, 'data', 100, 2, 5000, new Set(['a']), [
			['a', 'b'],
			['a', 'c'],
		]);
		notifyConfirmedWaiters(awaiting, 'b', keyStatus(200));
		expect(awaiting.size).to.equal(1);
		notifyConfirmedWaiters(awaiting, 'b', keyStatus(200));
		expect(awaiting.size).to.equal(1);
		notifyConfirmedWaiters(awaiting, 'c', keyStatus(200));
		await promise;
	});

	it('treats an empty list array as no lists: the database-wide count', async () => {
		const awaiting = new Set();
		const promise = createConfirmationWaiter(awaiting, 'data', 100, 1, 5000, new Set(), []);
		expect(awaiting.size).to.equal(1);
		notifyConfirmedWaiters(awaiting, 'any-peer', keyStatus(200));
		await promise;
	});

	it('reports the per-residency shortfall on timeout', async () => {
		const awaiting = new Set();
		const promise = createConfirmationWaiter(awaiting, 'data', 100, 1, 20, new Set(), [['a'], ['b']]);
		notifyConfirmedWaiters(awaiting, 'a', keyStatus(200));
		const error = await timedOut(promise);
		expect(error.message).to.include('received 1, 0 from the residents');
		expect(error.message).to.include('(a; b)');
	});
});

describe('countAlreadyConfirmedPeers', () => {
	it('returns the names of peers whose last-known replicated position already reached txnTime', () => {
		const confirmationsByNode = new Map([
			['peer1', new Map([['data', keyStatus(150)]])],
			['peer2', new Map([['data', keyStatus(100)]])],
			['peer3', new Map([['data', keyStatus(50)]])],
		]);
		expect(countAlreadyConfirmedPeers(confirmationsByNode, 'data', 100)).to.deep.equal(new Set(['peer1', 'peer2']));
	});

	it('never seeds a marker-capable peer from its key maximum: a fresh marker has no acknowledgement yet', () => {
		const confirmationsByNode = new Map([
			['capable', new Map([['data', markerStatus(500, 4)]])],
			['legacy', new Map([['data', keyStatus(500)]])],
		]);
		expect(countAlreadyConfirmedPeers(confirmationsByNode, 'data', 100, 5)).to.deep.equal(new Set(['legacy']));
	});

	it('ignores peers with no tracked status for this database', () => {
		const confirmationsByNode = new Map([['peer1', new Map([['other-db', keyStatus(150)]])]]);
		expect(countAlreadyConfirmedPeers(confirmationsByNode, 'data', 100)).to.deep.equal(new Set());
	});

	it('returns an empty set when nothing is tracked yet', () => {
		expect(countAlreadyConfirmedPeers(new Map(), 'data', 100)).to.deep.equal(new Set());
	});
});

describe('assertResidentsReachable', () => {
	const recipients = [{ name: 'a' }, { name: 'b' }];

	it('accepts lists whose residents this node replicates to', () => {
		assertResidentsReachable([['a'], ['a', 'b']], recipients, 1, 'data');
		assertResidentsReachable(undefined, recipients, 2, 'data');
	});

	it('refuses a list whose reachable residents are fewer than the count', () => {
		expect(() => assertResidentsReachable([['a', 'retired']], recipients, 2, 'data'))
			.to.throw(/resident on a, retired, of which this node replicates to 1 \(a\)/)
			.with.property('statusCode', 400);
		expect(() => assertResidentsReachable([['a', 'b'], ['retired']], recipients, 1, 'data')).to.throw(
			/replicates to 0$/
		);
	});
});
