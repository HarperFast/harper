import assert from 'node:assert';
import { createFrameGapGate, runExclusiveBackfill } from '#src/pro/replication/blobBackfill';
import { relayBlobBackfill } from '#src/pro/replication/subscriptionManager';
import { blobGapRelayMessage, donorWait } from '#src/pro/replication/blobRepair';
import {
	repairExpectation,
	repairExpectationMet,
	repairPublishAllowed,
} from '#src/pro/replication/replicationConnection';

const gap = (id) => ({ database: 'data', table: 'Thing', id, version: 5, sourceNode: 'A' });

describe('createFrameGapGate: a gap is announced only once its record has committed (harper#2134)', () => {
	it('parks a gap whose frame is still applying and announces it at that frame’s commit', () => {
		const announced = [];
		const gate = createFrameGapGate((g) => announced.push(g.id));
		assert.strictEqual(gate.gap(1, gap('a')), 'parked');
		assert.deepStrictEqual(announced, [], 'nothing is announced before the record is stored');
		gate.committed(1);
		assert.deepStrictEqual(announced, ['a']);
	});

	it('announces at once a gap whose frame has already committed', () => {
		const announced = [];
		const gate = createFrameGapGate((g) => announced.push(g.id));
		gate.committed(3);
		assert.strictEqual(gate.gap(2, gap('late')), 'announced');
		assert.deepStrictEqual(announced, ['late']);
	});

	it('never announces a gap whose frame failed, before or after a later frame commits', () => {
		const announced = [];
		const gate = createFrameGapGate((g) => announced.push(g.id));
		gate.gap(1, gap('parked-then-failed'));
		gate.failed(1);
		gate.committed(2);
		assert.strictEqual(gate.gap(1, gap('settled-after-failure')), 'dropped');
		assert.deepStrictEqual(announced, []);
	});

	it('keeps the gaps of a frame whose rows committed and only a later step failed', () => {
		const announced = [];
		const gate = createFrameGapGate((g) => announced.push(g.id));
		gate.committed(1);
		gate.failed(1, true);
		assert.strictEqual(gate.gap(1, gap('kept')), 'announced');
		assert.deepStrictEqual(announced, ['kept']);
	});

	it('announces a parked frame’s gaps once each, and only that frame’s', () => {
		const announced = [];
		const gate = createFrameGapGate((g) => announced.push(g.id));
		gate.gap(1, gap('one'));
		gate.gap(2, gap('two-a'));
		gate.gap(2, gap('two-b'));
		gate.committed(2);
		assert.deepStrictEqual(announced, ['two-a', 'two-b']);
		gate.committed(2);
		assert.deepStrictEqual(announced, ['two-a', 'two-b']);
		gate.committed(1);
		assert.deepStrictEqual(announced, ['two-a', 'two-b', 'one']);
	});

	it('drops a late gap from a failed frame it has since forgotten, instead of announcing it', () => {
		const announced = [];
		const gate = createFrameGapGate((g) => announced.push(g.id), 2);
		gate.failed(1);
		gate.failed(2);
		gate.failed(3);
		gate.committed(4);
		assert.strictEqual(gate.gap(1, gap('forgotten-failure')), 'dropped');
		assert.strictEqual(gate.gap(4, gap('committed')), 'announced');
		assert.deepStrictEqual(announced, ['committed']);
	});

	it('bounds the frames it remembers, forgetting the oldest', () => {
		const announced = [];
		const gate = createFrameGapGate((g) => announced.push(g.id), 2);
		gate.gap(1, gap('oldest'));
		gate.gap(2, gap('middle'));
		gate.gap(3, gap('newest'));
		gate.committed(1);
		gate.committed(2);
		gate.committed(3);
		assert.deepStrictEqual(announced, ['middle', 'newest']);
	});
});

describe('relayBlobBackfill: the main thread hands a gap to every worker holding a link of its database (harper#2134)', () => {
	const worker = (name, inbox) => ({ name, postMessage: (message) => inbox.push([name, message]) });

	it('posts once to each distinct worker holding the database, and to no other', () => {
		const inbox = [];
		const w1 = worker('w1', inbox);
		const w2 = worker('w2', inbox);
		const w3 = worker('w3', inbox);
		const links = new Map([
			['wss://a', new Map([['data', { worker: w1 }]])],
			[
				'wss://b',
				new Map([
					['data', { worker: w2 }],
					['other', { worker: w3 }],
				]),
			],
			['wss://c', new Map([['data', { worker: w1 }]])],
		]);
		const scheduled = [];
		const message = { type: 'blob-backfill', origin: 7, ...gap('r') };
		relayBlobBackfill(message, { links, schedule: (m) => scheduled.push(m), ownThreadId: 0 });
		assert.deepStrictEqual(
			inbox.map(([name]) => name).sort(),
			['w1', 'w2'],
			'w1 holds two links but is posted once; w3 holds only another database'
		);
		assert.ok(inbox.every(([, posted]) => posted === message));
		assert.deepStrictEqual(scheduled, []);
	});

	it('queues locally for a link on the main thread, unless the main thread detected the gap itself', () => {
		const links = new Map([['wss://a', new Map([['data', {}]])]]);
		const scheduled = [];
		relayBlobBackfill(
			{ origin: 5, ...gap('from-worker') },
			{ links, schedule: (m) => scheduled.push(m.id), ownThreadId: 0 }
		);
		relayBlobBackfill(
			{ origin: 0, ...gap('own-echo') },
			{ links, schedule: (m) => scheduled.push(m.id), ownThreadId: 0 }
		);
		assert.deepStrictEqual(scheduled, ['from-worker']);
	});

	it('names the announcing thread as origin only when it queued the gap, so a thread that did not still gets the relay', () => {
		assert.deepStrictEqual(blobGapRelayMessage(gap('q'), true, 4), { type: 'blob-backfill', origin: 4, ...gap('q') });
		const unqueued = blobGapRelayMessage(gap('u'), false, 4);
		assert.strictEqual('origin' in unqueued, false);
		const inbox = [];
		const links = new Map([['wss://b', new Map([['data', { worker: worker('w4', inbox) }]])]]);
		relayBlobBackfill(unqueued, { links, schedule: () => {}, ownThreadId: 0 });
		assert.deepStrictEqual(
			inbox.map(([name]) => name),
			['w4'],
			'the announcing worker, whose donor link was placed but not yet created, receives its own gap'
		);
	});

	it('keeps relaying to the other workers when one post throws', () => {
		const inbox = [];
		const broken = {
			postMessage() {
				throw new Error('worker gone');
			},
		};
		const links = new Map([
			['wss://a', new Map([['data', { worker: broken }]])],
			['wss://b', new Map([['data', { worker: worker('w2', inbox) }]])],
		]);
		relayBlobBackfill({ origin: 3, ...gap('r') }, { links, schedule: () => {}, ownThreadId: 0 });
		assert.deepStrictEqual(
			inbox.map(([name]) => name),
			['w2']
		);
	});
});

describe('a repair request names the copy it can use, so a donor holding another sends no bytes (harper#2134)', () => {
	it('names this node for its own write, the mapped name for a remote origin, and no origin it cannot name', () => {
		assert.deepStrictEqual(repairExpectation({ version: 5, nodeId: 0 }, 'me', {}), { version: 5, originNode: 'me' });
		assert.deepStrictEqual(repairExpectation({ version: 5, nodeId: 4 }, 'me', { a: 3, b: 4 }), {
			version: 5,
			originNode: 'b',
		});
		assert.deepStrictEqual(repairExpectation({ version: 5, nodeId: 9 }, 'me', { a: 3 }), { version: 5 });
		// this node's own writes may carry its stored non-zero id (harper#5204)
		assert.deepStrictEqual(repairExpectation({ version: 5, nodeId: 7 }, 'me', { a: 3 }, 7), {
			version: 5,
			originNode: 'me',
		});
		// on a clone, 0 is the source's id: it is named through the mapping, as the donor names it
		assert.deepStrictEqual(repairExpectation({ version: 5, nodeId: 0 }, 'me', { leader: 0, me: 7 }, 7), {
			version: 5,
			originNode: 'leader',
		});
		assert.deepStrictEqual(repairExpectation({ version: 5, nodeId: 0 }, 'me', { me: 7 }, 7), { version: 5 });
	});

	it('a donor serves the bytes only for the named version and origin; a request naming nothing is served as before', () => {
		assert.strictEqual(repairExpectationMet({ version: 5, originNode: 'b' }, 5, 'b'), true);
		assert.strictEqual(repairExpectationMet({ version: 5 }, 5, 'anyone'), true);
		assert.strictEqual(repairExpectationMet({ version: 5, originNode: 'b' }, 6, 'b'), false);
		assert.strictEqual(repairExpectationMet({ version: 5, originNode: 'b' }, 5, 'c'), false);
		assert.strictEqual(repairExpectationMet(undefined, 6, 'c'), true);
	});
});

describe('runExclusiveBackfill: one fetch in flight per gap across worker threads (harper#2134)', () => {
	function fakeStore() {
		const held = new Set();
		return {
			held,
			tryLock: (key) => (held.has(key) ? false : (held.add(key), true)),
			unlock: (key) => held.delete(key),
		};
	}

	it('runs one attempt at a time per record and reports the others busy', async () => {
		const store = fakeStore();
		let release;
		const first = runExclusiveBackfill(store, gap(1), () => new Promise((resolve) => (release = resolve)));
		assert.strictEqual(await runExclusiveBackfill(store, gap(1), async () => 'repaired'), 'busy');
		assert.strictEqual(await runExclusiveBackfill(store, gap(2), async () => 'repaired'), 'repaired');
		release('repaired');
		assert.strictEqual(await first, 'repaired');
		assert.strictEqual(store.held.size, 0, 'the lock is released after the attempt');
		assert.strictEqual(await runExclusiveBackfill(store, gap(1), async () => 'healthy'), 'healthy');
	});

	it('releases the lock when the attempt throws', async () => {
		const store = fakeStore();
		await assert.rejects(
			runExclusiveBackfill(store, gap(1), async () => {
				throw new Error('boom');
			})
		);
		assert.strictEqual(store.held.size, 0);
	});
});

describe('repairPublishAllowed: a repair publishes for any record that needs its target (harper#2134)', () => {
	it('publishes while the repaired row still references the target', () => {
		assert.strictEqual(
			repairPublishAllowed([{}], () => true),
			true
		);
	});

	it('refuses once the repaired row moved off the target and nothing else joined the transfer', () => {
		assert.strictEqual(
			repairPublishAllowed([{}], () => false),
			false
		);
	});

	it('publishes when another delivery joined the transfer, even after the repaired row moved off the target', () => {
		let asked = false;
		const allowed = repairPublishAllowed([{}, { joinedByDelivery: true }], () => {
			asked = true;
			return false;
		});
		assert.strictEqual(
			allowed,
			true,
			'the joining record references the target and must not be left on an unpublished file'
		);
		assert.strictEqual(asked, false);
	});
});

describe('an attempt with no connected donor (harper#2134)', () => {
	it('waits for a donor link that is reconnecting, spends the attempt with no donor link, and asks when one is up', () => {
		assert.strictEqual(donorWait(0, true), 'busy');
		assert.strictEqual(donorWait(0, false), 'retry');
		assert.strictEqual(donorWait(1, true), undefined);
	});
});
