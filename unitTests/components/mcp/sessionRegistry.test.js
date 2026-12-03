const assert = require('node:assert');
const {
	registerSession,
	unregisterSession,
	getRegisteredSession,
	forEachSessionByProfile,
	touchRegisteredSession,
	_resetSessionRegistryForTest,
	_sessionRegistrySize,
	_setClockForTest,
	pushSessionFrame,
	replaySince,
} = require('#src/components/mcp/sessionRegistry');

const SUPER = { username: 'admin', role: { permission: { super_user: true } } };

describe('mcp/sessionRegistry', () => {
	let clock = 0;
	beforeEach(() => {
		clock = 0;
		_setClockForTest(() => clock);
	});
	afterEach(() => {
		_resetSessionRegistryForTest();
		_setClockForTest(undefined);
	});

	it('registers and retrieves a session', () => {
		const rec = registerSession('sid-1', 'application', SUPER);
		assert.equal(rec.sessionId, 'sid-1');
		assert.equal(rec.profile, 'application');
		assert.equal(rec.user, SUPER);
		assert.ok(rec.queue, 'queue created');
		assert.equal(getRegisteredSession('sid-1'), rec);
	});

	it('unregister removes the session and closes its queue', () => {
		const rec = registerSession('sid-1', 'application', SUPER);
		let closed = false;
		rec.queue.on('close', () => {
			closed = true;
		});
		unregisterSession('sid-1');
		assert.equal(getRegisteredSession('sid-1'), undefined);
		assert.equal(closed, true);
	});

	it('re-registering the same session id closes the prior queue', () => {
		const first = registerSession('sid-1', 'application', SUPER);
		let firstClosed = false;
		first.queue.on('close', () => {
			firstClosed = true;
		});
		const second = registerSession('sid-1', 'application', SUPER);
		assert.equal(firstClosed, true);
		assert.notStrictEqual(first.queue, second.queue);
		assert.equal(getRegisteredSession('sid-1'), second);
	});

	it('forEachSessionByProfile applies to only matching sessions', () => {
		registerSession('ops-1', 'operations', SUPER);
		registerSession('ops-2', 'operations', SUPER);
		registerSession('app-1', 'application', SUPER);
		const opsIds = [];
		forEachSessionByProfile('operations', (r) => opsIds.push(r.sessionId));
		assert.deepEqual(opsIds.sort(), ['ops-1', 'ops-2']);
		const appIds = [];
		forEachSessionByProfile('application', (r) => appIds.push(r.sessionId));
		assert.deepEqual(appIds, ['app-1']);
	});

	it('_resetSessionRegistryForTest clears all sessions and closes queues', () => {
		registerSession('a', 'application', SUPER);
		registerSession('b', 'operations', SUPER);
		assert.equal(_sessionRegistrySize(), 2);
		_resetSessionRegistryForTest();
		assert.equal(_sessionRegistrySize(), 0);
	});

	describe('on-close hook (dropped SSE connection)', () => {
		it('emitting "close" on the queue unregisters the session', () => {
			const rec = registerSession('drop-1', 'application', SUPER);
			assert.equal(_sessionRegistrySize(), 1);
			// Simulate the iterator return/throw path: emit 'close' on the queue,
			// which is what EventQueueIterator.return() does when the consumer
			// stops iterating (HTTP server detects client disconnect).
			rec.queue.emit('close');
			assert.equal(_sessionRegistrySize(), 0);
			assert.equal(getRegisteredSession('drop-1'), undefined);
		});

		it('explicit unregisterSession does not loop via the on-close listener', () => {
			const rec = registerSession('drop-2', 'application', SUPER);
			// unregisterSession itself emits 'close', which would re-enter
			// unregisterSession via the listener. The "once" listener + the
			// registry.get check above guard against a recursive loop.
			let emitCount = 0;
			rec.queue.on('close', () => emitCount++);
			unregisterSession('drop-2');
			assert.equal(_sessionRegistrySize(), 0);
			// The user-added 'close' listener should have fired exactly once.
			assert.equal(emitCount, 1);
		});
	});

	describe('idle-session prune (backstop for missed on-close)', () => {
		it('drops sessions whose lastSeen is past the idle window', () => {
			registerSession('idle-1', 'application', SUPER);
			assert.equal(_sessionRegistrySize(), 1);
			// Past prune-interval AND past idle window. Pruning runs on
			// register, so registering a different session triggers the sweep.
			clock += 61 * 60 * 1000;
			registerSession('idle-2', 'application', SUPER);
			// 'idle-1' is past the idle window and has no active iterator —
			// should have been pruned. Only 'idle-2' remains.
			assert.equal(_sessionRegistrySize(), 1);
			assert.equal(getRegisteredSession('idle-1'), undefined);
			assert.ok(getRegisteredSession('idle-2'));
		});

		it('does not prune a session whose iterator is actively awaiting data', () => {
			const rec = registerSession('live-1', 'application', SUPER);
			// Force the queue into an "iterator awaiting" state by reading
			// from it. The async iterator's next() sets resolveNext.
			const iter = rec.queue[Symbol.asyncIterator]();
			const pending = iter.next();
			assert.notStrictEqual(rec.queue.resolveNext, null, 'iterator should be awaiting');
			clock += 61 * 60 * 1000;
			registerSession('live-2', 'application', SUPER);
			// 'live-1' has an active iterator — even past the idle window
			// it should survive the prune.
			assert.ok(getRegisteredSession('live-1'), 'active session survives prune');
			// Cleanup: resolve the pending iter by emitting close.
			rec.queue.emit('close');
			pending.catch(() => {});
		});

		it('does not prune a session consumed via the queue "data" event (MCP SSE stream)', () => {
			const rec = registerSession('live-data-1', 'application', SUPER);
			// The MCP SSE stream subscribes via `on('data')` (not the async
			// iterator), which sets hasDataListeners but leaves resolveNext null.
			rec.queue.on('data', () => {});
			assert.equal(rec.queue.resolveNext, null, 'data-event consumer does not set resolveNext');
			assert.equal(rec.queue.hasDataListeners, true, 'data-event consumer sets hasDataListeners');
			clock += 61 * 60 * 1000;
			registerSession('live-data-2', 'application', SUPER);
			assert.ok(getRegisteredSession('live-data-1'), 'live event-driven SSE session survives the prune');
		});

		it('touchRegisteredSession bumps lastSeen so a busy session escapes the prune window', () => {
			registerSession('busy-1', 'application', SUPER);
			// Half-way through the idle window, simulate tools/call activity.
			clock += 30 * 60 * 1000;
			touchRegisteredSession('busy-1');
			// Another 40 minutes — would normally be past 60-minute idle.
			clock += 40 * 60 * 1000;
			registerSession('busy-2', 'application', SUPER);
			// Without touchSession, busy-1 would be pruned (70 > 60). With
			// the touch at t=30min, last-seen is 70-40 = 30min ago, under 60.
			assert.ok(getRegisteredSession('busy-1'), 'touched session survives');
		});

		it('prune is throttled — a second sweep within PRUNE_INTERVAL_MS is a no-op', () => {
			// First prune fires when we register past the idle window.
			registerSession('throttle-a', 'application', SUPER);
			clock += 61 * 60 * 1000;
			registerSession('throttle-b', 'application', SUPER);
			assert.equal(getRegisteredSession('throttle-a'), undefined, 'first prune ran');
			// Now make throttle-b artificially "idle" by jumping <5 min into
			// the future (still within the prune-interval cooldown) but
			// >IDLE_PRUNE_MS old by lastSeen accounting. The prune should
			// SKIP entirely, so throttle-b survives.
			clock += 1 * 60 * 1000;
			registerSession('throttle-c', 'application', SUPER);
			assert.ok(getRegisteredSession('throttle-b'), 'prune throttled, b survives');
		});
	});

	describe('SSE resumability (#3.8)', () => {
		function framesOf(record) {
			const out = [];
			record.queue.on('data', (f) => out.push(f));
			return out;
		}

		it('pushSessionFrame assigns stream-encoded event ids and sends the frame', () => {
			const rec = registerSession('r1', 'application', SUPER);
			const seen = framesOf(rec);
			pushSessionFrame(rec, { event: 'message', data: { method: 'a' } });
			pushSessionFrame(rec, { event: 'message', data: { method: 'b' } });
			assert.match(rec.streamId, /^[0-9a-f]{16}$/);
			assert.deepEqual(
				seen.map((f) => f.id),
				[`${rec.streamId}-1`, `${rec.streamId}-2`]
			);
			assert.equal(seen[1].data.method, 'b');
		});

		it('replaySince returns only frames after the given id, and only for this stream', () => {
			const rec = registerSession('r1', 'application', SUPER);
			framesOf(rec);
			for (const m of ['a', 'b', 'c']) pushSessionFrame(rec, { event: 'message', data: { method: m } });
			const after1 = replaySince(rec, `${rec.streamId}-1`).map((f) => f.data.method);
			assert.deepEqual(after1, ['b', 'c']);
			assert.deepEqual(replaySince(rec, `${rec.streamId}-3`), [], 'nothing after the latest id');
			assert.deepEqual(replaySince(rec, `${rec.streamId}-9`), [], 'nothing after an id not yet sent');
			assert.deepEqual(replaySince(rec, '1'), [], 'a bare number names no stream');
			assert.deepEqual(replaySince(rec, 'not-an-id'), [], 'an unparseable id replays nothing');
			const other = rec.streamId === 'aaaaaaaaaaaaaaaa' ? 'bbbbbbbbbbbbbbbb' : 'aaaaaaaaaaaaaaaa';
			assert.deepEqual(replaySince(rec, `${other}-1`), [], "another stream's id replays nothing");
		});

		it('replaySince returns the whole buffer when the client missed more than it holds', () => {
			const rec = registerSession('r1', 'application', SUPER);
			framesOf(rec);
			for (let i = 0; i < 105; i++) pushSessionFrame(rec, { event: 'message', data: { i } });
			const replayed = replaySince(rec, `${rec.streamId}-1`);
			assert.equal(replayed.length, 100);
			assert.equal(replayed[0].id, `${rec.streamId}-6`);
			assert.equal(replayed.at(-1).id, `${rec.streamId}-105`);
		});

		it('a GET whose Last-Event-ID names the superseded stream continues it', () => {
			const first = registerSession('r1', 'application', SUPER);
			framesOf(first);
			pushSessionFrame(first, { event: 'message', data: { method: 'a' } });
			pushSessionFrame(first, { event: 'message', data: { method: 'b' } });
			const second = registerSession('r1', 'application', SUPER, `${first.streamId}-1`);
			assert.equal(second.streamId, first.streamId);
			assert.deepEqual(
				replaySince(second, `${first.streamId}-1`).map((f) => f.id),
				[`${first.streamId}-2`],
				'buffer carried over'
			);
			const seen = framesOf(second);
			pushSessionFrame(second, { event: 'message', data: { method: 'c' } });
			assert.equal(seen[0].id, `${first.streamId}-3`, 'event numbers continue on the resumed stream');
		});

		it('continues a stream only from an id it has sent, in canonical form', () => {
			const first = registerSession('r1', 'application', SUPER);
			framesOf(first);
			pushSessionFrame(first, { event: 'message', data: { method: 'a' } });
			pushSessionFrame(first, { event: 'message', data: { method: 'b' } });
			const fromOne = registerSession('r1', 'application', SUPER, `${first.streamId}-1`);
			assert.equal(fromOne.streamId, first.streamId);
			assert.deepEqual(
				replaySince(fromOne, `${first.streamId}-1`).map((f) => f.data.method),
				['b']
			);
			// Numbering starts at 1, so no frame was ever sent as `-0`.
			for (const unsent of [`${first.streamId}-0`, `${first.streamId}-01`, `${first.streamId}-3`]) {
				const live = getRegisteredSession('r1');
				const next = registerSession('r1', 'application', SUPER, unsent);
				assert.notEqual(next.streamId, live.streamId, `${unsent} starts a new stream`);
				assert.deepEqual(next.replayBuffer, []);
			}
		});

		it('closes a superseded record for good, so a stream that attaches later still sees it closed', () => {
			const first = registerSession('r1', 'application', SUPER);
			registerSession('r1', 'application', SUPER);
			assert.equal(first.queue.closed, true);
		});

		it('drops a frame pushed through a superseded record, so a resumed stream never repeats an id', () => {
			const first = registerSession('r1', 'application', SUPER);
			framesOf(first);
			pushSessionFrame(first, { event: 'message', data: { method: 'a' } });
			pushSessionFrame(first, { event: 'message', data: { method: 'b' } });
			const second = registerSession('r1', 'application', SUPER, `${first.streamId}-1`);
			const seen = framesOf(second);
			// A producer that captured the old record before an await pushes through it afterwards.
			pushSessionFrame(first, { event: 'message', data: { method: 'stale' } });
			pushSessionFrame(second, { event: 'message', data: { method: 'c' } });
			assert.deepEqual(
				second.replayBuffer.map((f) => [f.id, f.data.method]),
				[
					[`${first.streamId}-1`, 'a'],
					[`${first.streamId}-2`, 'b'],
					[`${first.streamId}-3`, 'c'],
				]
			);
			assert.deepEqual(
				seen.map((f) => f.data.method),
				['c']
			);
		});

		it('any other GET starts a new stream whose ids no earlier stream used', () => {
			const ids = [];
			const live = (rec) => {
				assert.equal(rec.nextEventId, 0);
				assert.deepEqual(rec.replayBuffer, [], 'no other stream is replayed');
				const seen = framesOf(rec);
				pushSessionFrame(rec, { event: 'message', data: { method: 'x' } });
				ids.push(seen[0].id);
				return rec;
			};
			const first = live(registerSession('r1', 'application', SUPER));
			// A superseding GET with no Last-Event-ID, then one naming an unknown stream.
			const second = live(registerSession('r1', 'application', SUPER));
			const third = live(registerSession('r1', 'application', SUPER, 'aaaaaaaaaaaaaaaa-1'));
			// The stream closes (client disconnect), and a later GET names it: the entry is gone, so it is a new stream.
			third.queue.emit('close');
			assert.equal(getRegisteredSession('r1'), undefined);
			const fourth = live(registerSession('r1', 'application', SUPER, `${third.streamId}-1`));
			const streams = [first, second, third, fourth];
			assert.equal(new Set(streams.map((r) => r.streamId)).size, 4, 'each GET got its own stream id');
			for (const rec of [second, third, fourth]) assert.equal(rec.replayBuffer.length, 1, 'only its own frame');
			assert.equal(new Set(ids).size, 4, 'no event id repeats across the session');
		});
	});
});
