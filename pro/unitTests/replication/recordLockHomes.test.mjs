/**
 * The pure decision logic behind the operator-agreed home map (harper-pro#825): canonicalization
 * and digest determinism, and the stage/activate state machine as a function of the row's current
 * state — checked without a real table, per RECORD_LOCK_HOMES_DESIGN.md's testing section (the
 * storage I/O around these functions is exercised by the cluster integration suite instead). The
 * exceptions are the `stageGeneration` cases at the bottom, which drive the real row: the drain
 * reporting contract, and the exclusion `withRow` takes on the row itself.
 */
import assert from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import {
	DEFAULT_HOMES_KEY,
	STAGE_DRAIN_BUDGET_MS,
	canonicalizeHomes,
	currentRow,
	getRecordLockHomesTable,
	provesQuiescence,
	setHomesDrainReader,
	digestOf,
	planActivate,
	planProposal,
	planStage,
	stageGeneration,
	validateGenerationInput,
	withFences,
} from '#src/pro/replication/recordLockHomes';

describe('canonicalizeHomes', () => {
	it('sorts and dedupes', () => {
		assert.deepStrictEqual(canonicalizeHomes(['b', 'a', 'b', 'a']), ['a', 'b']);
	});
});

describe('digestOf', () => {
	it('is deterministic for the same generation and set', () => {
		assert.strictEqual(digestOf(1, ['a', 'b']), digestOf(1, ['a', 'b']));
	});
	it('does not collide across a delimiter-ambiguous split — the gap an earlier draft had', () => {
		// ['A','B'] and ['A\0B'] would hash identically under a NUL-delimiter-joined scheme.
		assert.notStrictEqual(digestOf(1, ['A', 'B']), digestOf(1, ['A\0B']));
	});
	it('changes with the generation, independent of the home set', () => {
		assert.notStrictEqual(digestOf(1, ['a']), digestOf(2, ['a']));
	});
	it('changes with the home set, independent of the generation', () => {
		assert.notStrictEqual(digestOf(1, ['a']), digestOf(1, ['a', 'b']));
	});
	it("is order-independent only after canonicalization — the caller's job, not this function's", () => {
		// digestOf itself is positional; canonicalizeHomes is what makes operator-typed order irrelevant.
		assert.strictEqual(digestOf(1, canonicalizeHomes(['b', 'a'])), digestOf(1, canonicalizeHomes(['a', 'b'])));
	});
});

describe('validateGenerationInput', () => {
	it('accepts a positive integer generation and a bounded, non-empty homes array', () => {
		assert.doesNotThrow(() => validateGenerationInput(1, ['a']));
	});
	it('rejects a non-positive, non-integer, or unsafe generation', () => {
		for (const bad of [0, -1, 1.5, NaN, Infinity, '1'])
			assert.throws(() => validateGenerationInput(bad, ['a']), /generation must be a positive integer/);
	});
	it('rejects an empty, oversized, or malformed homes array', () => {
		assert.throws(() => validateGenerationInput(1, []), /non-empty array/);
		assert.throws(() => validateGenerationInput(1, 'a'), /non-empty array/);
		assert.throws(
			() =>
				validateGenerationInput(
					1,
					Array.from({ length: 257 }, (_, i) => `n${i}`)
				),
			/non-empty array/
		);
	});
	it('rejects an empty or oversized node name', () => {
		assert.throws(() => validateGenerationInput(1, ['']), /bounded node name/);
		assert.throws(() => validateGenerationInput(1, ['x'.repeat(257)]), /bounded node name/);
	});
});

describe('planStage', () => {
	const digest1 = digestOf(1, ['a', 'b']);
	const digest2 = digestOf(2, ['a', 'c']);
	const T = 1_000_000;

	it('stages the first generation for a database with no row yet, and records stagedAt', () => {
		const plan = planStage(undefined, 'db', 1, ['a', 'b'], digest1, T);
		assert.strictEqual(plan.action, 'write');
		assert.deepStrictEqual(plan.row.staged, { generation: 1, homes: ['a', 'b'], digest: digest1, stagedAt: T });
		assert.strictEqual(plan.row.active, undefined, 'no active generation to retract yet');
		assert.strictEqual(plan.row.highestActedOn, 1);
	});

	it('atomically retracts active in the same plan — no state where both are set', () => {
		const existing = {
			database: 'db',
			active: { generation: 1, homes: ['a'], digest: 'd1' },
			highestActedOn: 1,
			fenced: [],
		};
		const plan = planStage(existing, 'db', 2, ['a', 'c'], digest2, T, ['a', 'c']);
		assert.strictEqual(plan.action, 'write');
		assert.strictEqual(plan.row.active, undefined, 'staging retracts active in the same write');
		assert.deepStrictEqual(plan.row.staged, {
			generation: 2,
			homes: ['a', 'c'],
			digest: digest2,
			stagedAt: T,
			quiesce: ['a', 'c'],
		});
	});

	it('is idempotent for an identical re-stage — the original stagedAt is not the identity, digest and generation are', () => {
		const existing = {
			database: 'db',
			staged: { generation: 2, homes: ['a', 'c'], digest: digest2, stagedAt: T - 500 },
			highestActedOn: 1,
			fenced: [],
		};
		const plan = planStage(existing, 'db', 2, ['a', 'c'], digest2, T);
		assert.strictEqual(plan.action, 'noop');
		assert.deepStrictEqual(
			plan.staged,
			existing.staged,
			'returns the ORIGINAL staged entry, stagedAt included — a retry does not restart the drain clock'
		);
	});

	it('rejects a re-stage of the same generation with a different home set', () => {
		const existing = {
			database: 'db',
			staged: { generation: 2, homes: ['a', 'c'], digest: digest2 },
			highestActedOn: 1,
			fenced: [],
		};
		const plan = planStage(existing, 'db', 2, ['a', 'd'], digestOf(2, ['a', 'd']));
		assert.strictEqual(plan.action, 'reject');
		assert.match(plan.reason, /already staged with a different home set/);
	});

	it('refuses a generation at or below the floor — active, staged, or highestActedOn, whichever is highest', () => {
		const existing = { database: 'db', highestActedOn: 5, fenced: [] };
		const plan = planStage(existing, 'db', 5, ['a'], digestOf(5, ['a']));
		assert.strictEqual(plan.action, 'reject');
		assert.match(plan.reason, /not greater than 5/);
	});

	it('refuses a delayed stale stage after a newer one — highestActedOn, not just active/staged', () => {
		// A delayed retry for g+1 arriving after g+2 was already staged must not clobber it.
		const existing = {
			database: 'db',
			staged: { generation: 3, homes: ['a'], digest: digestOf(3, ['a']) },
			highestActedOn: 3,
			fenced: [],
		};
		const plan = planStage(existing, 'db', 2, ['a', 'b'], digestOf(2, ['a', 'b']));
		assert.strictEqual(plan.action, 'reject');
	});
});

describe('planStage: the participant set', () => {
	const T = 1_700_000_000_000;
	it('must cover every ring the row still remembers, or the node it omits becomes invisible to a later survey', () => {
		const active = {
			database: 'db',
			active: { generation: 1, homes: ['a', 'b', 'c'], digest: 'x' },
			highestActedOn: 1,
			fenced: [],
		};
		const short = planStage(active, 'db', 2, ['a', 'b'], digestOf(2, ['a', 'b']), T, ['a', 'b']);
		assert.strictEqual(short.action, 'reject');
		assert.match(short.reason, /quiesce must include every node in the ring this node is retracting; missing c/);
		assert.strictEqual(
			planStage(active, 'db', 2, ['a', 'b'], digestOf(2, ['a', 'b']), T, ['a', 'b', 'c']).action,
			'write'
		);
		// A previous, still-staged transition's participants count too: they may still serve the ring it retracted.
		const staged = {
			database: 'db',
			staged: { generation: 2, homes: ['a', 'b'], digest: digestOf(2, ['a', 'b']), quiesce: ['a', 'b', 'c'] },
			highestActedOn: 2,
			fenced: [],
		};
		const forgetful = planStage(staged, 'db', 3, ['a'], digestOf(3, ['a']), T, ['a']);
		assert.strictEqual(forgetful.action, 'reject');
		assert.match(forgetful.reason, /missing b, c/);
		assert.strictEqual(planStage(staged, 'db', 3, ['a'], digestOf(3, ['a']), T, ['a', 'b', 'c']).action, 'write');
		// No participant set at all is never enough once the row names a ring.
		assert.strictEqual(planStage(active, 'db', 2, ['a', 'b', 'c'], digestOf(2, ['a', 'b', 'c']), T).action, 'reject');
	});
	it('is stored with the staged state, and a matching re-stage backfills a row that lacks one', () => {
		const first = planStage(undefined, 'db', 2, ['a', 'b'], digestOf(2, ['a', 'b']), T, ['a', 'b', 'c']);
		assert.strictEqual(first.action, 'write');
		assert.deepStrictEqual(first.row.staged.quiesce, ['a', 'b', 'c']);
		const legacy = {
			database: 'db',
			staged: { generation: 2, homes: ['a', 'b'], digest: digestOf(2, ['a', 'b']), stagedAt: T },
			highestActedOn: 2,
			fenced: [],
		};
		const backfilled = planStage(legacy, 'db', 2, ['a', 'b'], digestOf(2, ['a', 'b']), T + 5, ['a', 'b', 'c']);
		assert.strictEqual(backfilled.action, 'write');
		assert.deepStrictEqual(backfilled.row.staged, { ...legacy.staged, quiesce: ['a', 'b', 'c'] }, 'stagedAt is kept');
		// Once recorded, the same re-stage is the idempotent noop again.
		assert.strictEqual(
			planStage(backfilled.row, 'db', 2, ['a', 'b'], digestOf(2, ['a', 'b']), T + 9, ['a', 'b', 'c']).action,
			'noop'
		);
	});
	it('a matching re-stage widens a recorded participant set to the union, and never shrinks it', () => {
		// The row is the only durable record of the ring this node stopped serving, so a re-stage that
		// names MORE of it must not take the idempotent path and leave the narrower set behind: a later
		// survey's coverage check reads this set, and `d` would go unnamed while it still granted.
		const partial = {
			database: 'db',
			staged: { generation: 2, homes: ['a', 'b'], digest: digestOf(2, ['a', 'b']), stagedAt: T, quiesce: ['a', 'b'] },
			highestActedOn: 2,
			fenced: [],
		};
		const widened = planStage(partial, 'db', 2, ['a', 'b'], digestOf(2, ['a', 'b']), T + 5, ['a', 'b', 'd']);
		assert.strictEqual(widened.action, 'write');
		assert.deepStrictEqual(widened.row.staged.quiesce, ['a', 'b', 'd']);
		assert.strictEqual(widened.row.staged.stagedAt, T, 'nothing about when this node stopped granting changed');
		// A narrower set is absorbed, not applied — and it is a noop, since the union did not change.
		const narrower = planStage(widened.row, 'db', 2, ['a', 'b'], digestOf(2, ['a', 'b']), T + 9, ['a', 'b']);
		assert.strictEqual(narrower.action, 'noop');
		assert.deepStrictEqual(narrower.staged.quiesce, ['a', 'b', 'd']);
	});
});

describe('planActivate', () => {
	const digest1 = digestOf(1, ['a', 'b']);
	const T = 1_000_000;
	const MIN_DRAIN = 2_000;

	it('refuses activation with no staged generation at all', () => {
		const plan = planActivate(undefined, 'db', 1, digest1);
		assert.strictEqual(plan.action, 'reject');
		assert.match(plan.reason, /no matching staged generation/);
	});

	it('refuses activation of a generation that was not staged with this exact digest', () => {
		const existing = {
			database: 'db',
			staged: { generation: 1, homes: ['a', 'b'], digest: digest1, stagedAt: 0 },
			highestActedOn: 1,
			fenced: [],
		};
		const plan = planActivate(existing, 'db', 1, digestOf(1, ['a', 'c']), T, MIN_DRAIN);
		assert.strictEqual(plan.action, 'reject');
	});

	it('promotes staged to active, clearing staged, once past the backstop', () => {
		const existing = {
			database: 'db',
			staged: { generation: 1, homes: ['a', 'b'], digest: digest1, stagedAt: T - MIN_DRAIN },
			highestActedOn: 1,
			fenced: [],
		};
		const plan = planActivate(existing, 'db', 1, digest1, T, MIN_DRAIN);
		assert.strictEqual(plan.action, 'write');
		assert.deepStrictEqual(plan.row.active, existing.staged);
		assert.strictEqual(plan.row.staged, undefined);
	});

	it('is idempotent for a generation already active', () => {
		const existing = {
			database: 'db',
			active: { generation: 1, homes: ['a', 'b'], digest: digest1 },
			highestActedOn: 1,
			fenced: [],
		};
		const plan = planActivate(existing, 'db', 1, digest1, T, MIN_DRAIN);
		assert.strictEqual(plan.action, 'noop');
		assert.deepStrictEqual(plan.active, existing.active);
	});

	it('advances highestActedOn on activation, never regressing it', () => {
		const existing = {
			database: 'db',
			staged: { generation: 4, homes: ['a'], digest: digestOf(4, ['a']), stagedAt: T - MIN_DRAIN },
			highestActedOn: 9,
			fenced: [],
		};
		const plan = planActivate(existing, 'db', 4, digestOf(4, ['a']), T, MIN_DRAIN);
		assert.strictEqual(plan.action, 'write');
		assert.strictEqual(plan.row.highestActedOn, 9, 'never regresses below a higher floor');
	});

	it('refuses an activation that arrives implausibly soon after staging — the backstop, not the real safety mechanism', () => {
		const existing = {
			database: 'db',
			staged: { generation: 1, homes: ['a', 'b'], digest: digest1, stagedAt: T },
			highestActedOn: 0,
			fenced: [],
		};
		const tooSoon = planActivate(existing, 'db', 1, digest1, T + MIN_DRAIN - 1, MIN_DRAIN);
		assert.strictEqual(tooSoon.action, 'reject');
		assert.match(tooSoon.reason, /implausibly soon/);
		const justPast = planActivate(existing, 'db', 1, digest1, T + MIN_DRAIN, MIN_DRAIN);
		assert.strictEqual(justPast.action, 'write');
	});

	it('does not apply the backstop to a staged entry with no stagedAt (defensive only, should not occur in practice)', () => {
		const existing = {
			database: 'db',
			staged: { generation: 1, homes: ['a', 'b'], digest: digest1 },
			highestActedOn: 0,
			fenced: [],
		};
		const plan = planActivate(existing, 'db', 1, digest1, T, MIN_DRAIN);
		assert.strictEqual(plan.action, 'write');
	});
});

describe('planProposal', () => {
	const row = (over = {}) => ({ database: 'data', highestActedOn: 0, fenced: [], ...over });

	it('includes this node, sorts and dedupes, and starts at generation 1 on an untouched row', () => {
		const plan = planProposal('b', ['c', 'a', 'c'], undefined, 'data');
		assert.deepStrictEqual(plan.homes, ['a', 'b', 'c']);
		assert.strictEqual(plan.generation, 1);
		assert.strictEqual(plan.digest, digestOf(1, ['a', 'b', 'c']));
	});

	it('proposes one past the floor, so it serves a topology change too', () => {
		assert.strictEqual(planProposal('a', ['b'], row({ highestActedOn: 4 }), 'data').generation, 5);
		assert.strictEqual(
			planProposal('a', ['b'], row({ active: { generation: 7, homes: ['a'], digest: 'x' }, highestActedOn: 7 }), 'data')
				.generation,
			8
		);
		assert.strictEqual(
			planProposal('a', ['b'], row({ staged: { generation: 9, homes: ['a'], digest: 'x' }, highestActedOn: 9 }), 'data')
				.generation,
			10
		);
	});

	it("always warns that one node's view is not agreement", () => {
		const plan = planProposal('a', ['b'], undefined, 'data');
		assert.ok(
			plan.warnings.some((warning) => /not agreement/.test(warning)),
			plan.warnings.join(' | ')
		);
	});

	it('warns when this node sees no peers, since that would home every key on itself', () => {
		const alone = planProposal('a', [], undefined, 'data');
		assert.deepStrictEqual(alone.homes, ['a']);
		assert.ok(alone.warnings.some((warning) => /no replicating peers/.test(warning)));
		assert.ok(!planProposal('a', ['b'], undefined, 'data').warnings.some((w) => /no replicating peers/.test(w)));
	});

	it('warns when a generation is already staged here', () => {
		const staged = planProposal('a', ['b'], row({ staged: { generation: 3, homes: ['a'], digest: 'x' } }), 'data');
		assert.ok(staged.warnings.some((warning) => /already staged/.test(warning)));
	});

	it('quiesce is the union with the current ring, so a shrink still drains the node leaving', () => {
		const shrink = planProposal(
			'a',
			['b'],
			row({ active: { generation: 2, homes: ['a', 'b', 'c'], digest: 'x' }, highestActedOn: 2 }),
			'data'
		);
		assert.deepStrictEqual(shrink.homes, ['a', 'b']);
		assert.deepStrictEqual(shrink.quiesce, ['a', 'b', 'c'], 'c is leaving but must still be staged and drained');
		assert.ok(
			shrink.warnings.some((warning) => /^c leave(s)? the ring|c leave the ring/.test(warning)),
			shrink.warnings.join(' | ')
		);
	});

	it('quiesce equals homes when nothing is leaving, and covers a staged ring too', () => {
		assert.deepStrictEqual(planProposal('a', ['b'], undefined, 'data').quiesce, ['a', 'b']);
		const staged = planProposal('a', ['b'], row({ staged: { generation: 3, homes: ['a', 'z'], digest: 'x' } }), 'data');
		assert.deepStrictEqual(staged.quiesce, ['a', 'b', 'z']);
	});

	it('warns that quiesce is incomplete when this node has no active ring', () => {
		const fresh = planProposal('a', ['b'], undefined, 'data');
		assert.ok(
			fresh.warnings.some((warning) => /no active generation/.test(warning)),
			fresh.warnings.join(' | ')
		);
		// A node that HAS the ring can name it, so the caveat does not apply.
		const holder = planProposal('a', ['b'], row({ active: { generation: 2, homes: ['a', 'b'], digest: 'x' } }), 'data');
		assert.ok(!holder.warnings.some((warning) => /no active generation/.test(warning)));
	});

	it('tells the operator a departing node rejoins by a later agreed generation, never one of its own', () => {
		const shrink = planProposal('a', [], row({ active: { generation: 2, homes: ['a', 'b'], digest: 'x' } }), 'data');
		const leaving = shrink.warnings.find((warning) => /leave the ring/.test(warning));
		assert.ok(leaving, shrink.warnings.join(' | '));
		// Not a stuck transition — but the remedy has to be the agreed one: a singleton generation on
		// the departing node makes its own `homeMap()` home every key it is asked for, alongside the
		// ring that just took them over.
		assert.match(leaving, /serves no cluster lock/);
		assert.match(leaving, /never a generation of its own/);
	});

	it('rejects a set larger than the bound, through the shared validator', () => {
		const many = Array.from({ length: 300 }, (_, i) => `n${i}`);
		assert.throws(() => planProposal('a', many, undefined, 'data'), /homes must be/);
	});
});

describe('stage drains instead of waiting out the lease (harper-pro#856)', () => {
	afterEach(() => setHomesDrainReader(async () => ({ error: 'no record lock drain is wired on this node' })));

	it('reports whatever the coordinating thread found, unchanged', async () => {
		const drained = { surrendered: 2, recalled: 3, outstanding: [] };
		let asked;
		setHomesDrainReader(async (database, deadlineMs) => {
			asked = { database, deadlineMs };
			return drained;
		});
		const { quiesced } = await stageGeneration({
			database: 'drain1',
			generation: 1,
			homes: ['a'],
			quiesce: ['a'],
			hdb_user: { username: 'op' },
		});
		assert.deepStrictEqual(quiesced, drained);
		assert.deepStrictEqual(asked, { database: 'drain1', deadlineMs: STAGE_DRAIN_BUDGET_MS });
	});

	it('a drain that throws becomes {error} and never fails a stage that already landed', async () => {
		setHomesDrainReader(async () => {
			throw new Error('the drain did not reach the coordinating worker');
		});
		const result = await stageGeneration({
			database: 'drain2',
			generation: 1,
			homes: ['a'],
			quiesce: ['a'],
			hdb_user: { username: 'op' },
		});
		assert.strictEqual(result.staged.generation, 1, 'the stage itself still succeeded');
		assert.match(result.quiesced.error, /did not reach the coordinating worker/);
	});

	it('defaults to refusing rather than reporting a clean drain it never performed', async () => {
		const { quiesced } = await stageGeneration({
			database: 'drain3',
			generation: 1,
			homes: ['a'],
			quiesce: ['a'],
			hdb_user: { username: 'op' },
		});
		assert.ok(quiesced.error, 'an unwired drain must not read as an empty outstanding list');
		assert.strictEqual(quiesced.outstanding, undefined);
	});

	it('only an empty AND complete drain lets an orchestrator skip the interval', () => {
		assert.strictEqual(provesQuiescence({ complete: true, surrendered: 0, recalled: 0, outstanding: [] }), true);
		// Empty but not complete: a lazily-unbuilt coordinator, or a process that restarted recently.
		assert.strictEqual(provesQuiescence({ complete: false, surrendered: 0, recalled: 0, outstanding: [] }), false);
		assert.strictEqual(
			provesQuiescence({ complete: true, surrendered: 0, recalled: 0, outstanding: [{ table: 'T' }] }),
			false
		);
		assert.strictEqual(provesQuiescence({ error: 'the drain did not reach the coordinating worker' }), false);
		assert.strictEqual(provesQuiescence(undefined), false);
		// A malformed reply crossing a worker boundary must read as "not proven", not slip through on a
		// missing `length`.
		assert.strictEqual(provesQuiescence({ complete: true, outstanding: {} }), false);
		assert.strictEqual(provesQuiescence({ complete: true }), false);
		assert.strictEqual(provesQuiescence({ complete: 'yes', outstanding: [] }), false);
	});

	it('a recall to a fenced delegate is the only outstanding entry a fence discounts (harper-pro#973)', () => {
		const toC = { table: 'T', key: 'k', delegate: 'c', reason: 'the delegate did not confirm it stopped admitting' };
		const unprovenOwner = { table: 'T', key: undefined, reason: 'this thread has not coordinated T long enough' };
		const result = (outstanding, complete = outstanding.length === 0) => ({
			complete,
			surrendered: 0,
			recalled: 0,
			outstanding,
		});
		assert.strictEqual(provesQuiescence(result([toC])), false, 'no fence: an unconfirmed recall is not a proof');
		assert.strictEqual(provesQuiescence(result([toC]), ['c']), true);
		assert.strictEqual(provesQuiescence(result([toC, { ...toC, key: 'k2' }]), ['c']), true);
		assert.strictEqual(provesQuiescence(result([toC]), ['b']), false, 'a fence on another node covers nothing');
		assert.strictEqual(provesQuiescence(result([toC, unprovenOwner]), ['c']), false, 'an entry with no delegate');
		assert.strictEqual(
			provesQuiescence(result([toC, { table: 'T', key: 'k', reason: 'this node still holds a delegation' }]), ['c']),
			false,
			'a delegation this node holds and could not surrender'
		);
		// Core reports `complete: false` for any outstanding entry; the exception never makes an empty or
		// self-contradicting report a proof.
		assert.strictEqual(provesQuiescence(result([], false), ['c']), false);
		assert.strictEqual(provesQuiescence(result([toC], true), ['c']), false);
		assert.strictEqual(provesQuiescence({ outstanding: [toC] }, ['c']), false, 'complete missing');
		assert.strictEqual(provesQuiescence(result([null]), ['c']), false);
		assert.strictEqual(provesQuiescence(result([{ ...toC, delegate: 3 }]), [3]), false);
		for (const malformed of [null, 'complete', 7, { error: 'x', outstanding: [] }])
			assert.strictEqual(provesQuiescence(malformed, ['c']), false, JSON.stringify(malformed));
	});

	it('has a reporting budget far below the interval it replaces', () => {
		// The budget bounds how long `stage` spends DRAINING before it reports what is left; it is not a
		// safety interval. It must be well under DELEGATION_DRAIN_MS, or reporting would cost as much as
		// the wait the drain exists to avoid.
		assert.ok(STAGE_DRAIN_BUDGET_MS > 0);
		assert.ok(
			STAGE_DRAIN_BUDGET_MS < 365_000,
			`the drain budget (${STAGE_DRAIN_BUDGET_MS}ms) must be shorter than the drain interval it replaces`
		);
	});
});

describe('withRow serializes on the row lock, not only on its per-isolate queue (harper-pro#852)', () => {
	// The exclusion a stage/fence/activate needs is between HTTP WORKERS, so the old per-isolate promise
	// queue could not supply it: two workers each read `active: g1`, and whichever wrote second discarded
	// the other's transition while both reported success. `withRow` takes core's node-scoped hold lock,
	// which is process-wide: the database's own row once it has one, and the default row's while it has
	// none (every writer that creates a database's row holds that one). A holder `withRow`'s own queue
	// knows nothing about is what this asserts against; that the lock also excludes across threads is
	// core's property, not this test's.
	const database = 'row-lock-exclusion';

	async function waitsFor(lockKey, generation) {
		const held = await getRecordLockHomesTable().lock(lockKey, {
			scope: 'node',
			hold: true,
			lease: 30_000,
			timeout: 30_000,
		});
		let settled;
		const stage = stageGeneration({
			database,
			generation,
			homes: ['a'],
			quiesce: ['a'],
			hdb_user: { username: 'op' },
		}).then(
			(value) => ((settled = 'fulfilled'), value),
			(error) => ((settled = 'rejected'), Promise.reject(error))
		);
		// Never leave the row locked for the rest of the run: an unlock skipped by a failed assertion
		// would wedge every later test that touches this row behind a 30s lease.
		try {
			await delay(300);
			assert.strictEqual(settled, undefined, `the stage did not wait for the ${lockKey} row lock (${settled})`);
		} finally {
			await held.unlock();
		}
		const { staged } = await stage;
		assert.strictEqual(staged.generation, generation, 'and it completes once the holder releases');
	}

	it("a database's first row waits for a hold on the default row", () => waitsFor(DEFAULT_HOMES_KEY, 1));
	it('a database with a row waits for a hold on its own row', () => waitsFor(database, 2));
});

describe('a fenced stage records the fence with the stage (harper-pro#973)', () => {
	it('withFences adds one entry per node, generation and fenced set, and nothing on a retry', () => {
		const fence = { nodes: ['c', 'd'], operator: 'op' };
		const first = withFences([], fence, 2, 10);
		assert.deepStrictEqual(first, [
			{ node: 'c', operator: 'op', at: 10, generation: 2, fencedWith: ['c', 'd'] },
			{ node: 'd', operator: 'op', at: 10, generation: 2, fencedWith: ['c', 'd'] },
		]);
		assert.strictEqual(withFences(first, fence, 2, 11), undefined, 'a retried stage records nothing new');
		assert.strictEqual(withFences(first, undefined, 2, 11), undefined);
		assert.strictEqual(
			withFences(first, { nodes: ['c'], operator: 'op' }, 2, 12).length,
			3,
			'a call that fenced a different set records its own entry'
		);
		// A per-node record_lock_fence_external entry has no generation and does not stand in for this one.
		const manual = [{ node: 'c', operator: 'op', at: 5 }];
		assert.deepStrictEqual(withFences(manual, { nodes: ['c'], operator: 'op2' }, 2, 12), [
			...manual,
			{ node: 'c', operator: 'op2', at: 12, generation: 2, fencedWith: ['c'] },
		]);
	});

	it('writes the fence in the stage, and a noop re-stage that brings a new fence still records it', async () => {
		const request = {
			database: 'fence1',
			generation: 1,
			homes: ['a'],
			quiesce: ['a', 'c'],
			hdb_user: { username: 'op' },
		};
		const staged = await stageGeneration(request, { nodes: ['c'], operator: 'op' });
		assert.strictEqual(staged.staged.generation, 1);
		let row = await currentRow('fence1');
		assert.deepStrictEqual(
			row.fenced.map(({ node, operator, generation }) => ({ node, operator, generation })),
			[{ node: 'c', operator: 'op', generation: 1 }]
		);
		await stageGeneration(request, { nodes: ['c'], operator: 'op' });
		row = await currentRow('fence1');
		assert.strictEqual(row.fenced.length, 1, 'a retry adds no second entry');
		const unfenced = { ...request, database: 'fence2' };
		await stageGeneration(unfenced);
		assert.deepStrictEqual((await currentRow('fence2')).fenced, []);
		await stageGeneration(unfenced, { nodes: ['c'], operator: 'op' });
		row = await currentRow('fence2');
		assert.deepStrictEqual(
			row.fenced.map((entry) => entry.node),
			['c']
		);
		assert.strictEqual(row.staged.generation, 1, 'the noop left the staged state as it was');
	});
});
