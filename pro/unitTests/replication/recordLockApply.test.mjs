/** The decisions behind `record_lock_apply_homes` (harper-pro#862), checked without a cluster. */
import assert from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
// The transport is the module that wires (and must load before) recordLockRpc; entering the graph
// anywhere else trips the rpc → replicator → replicationConnection → transport cycle at load.
import '#src/pro/replication/recordLockTransport';
import { server } from '#src/server/Server';
import {
	ApplyRefusedError,
	applyHomes,
	executeTransition,
	executeTransitionLocally,
	planActivation,
	planSurvey,
} from '#src/pro/replication/recordLockApply';
import {
	DELEGATION_DRAIN_MS,
	MIN_DRAIN_BACKSTOP_MS,
	digestOf,
	currentRow,
	planActivate,
	planStage,
	setHomesDrainReader,
	withFences,
} from '#src/pro/replication/recordLockHomes';

const T = 1_700_000_000_000;
const PROVEN = { complete: true, surrendered: 0, recalled: 0, outstanding: [] };
const UNPROVEN = { complete: false, surrendered: 0, recalled: 0, outstanding: [] };

function state(generation, homes, extra = {}) {
	const canonical = [...new Set(homes)].sort();
	return { generation, homes: canonical, digest: digestOf(generation, canonical), ...extra };
}
function reply(node, fields = {}) {
	return { node, highestActedOn: 0, ...fields };
}
function replies(entries) {
	return new Map(Object.entries(entries));
}

describe('planSurvey: what refuses before anything is staged', () => {
	const homes = ['a', 'b', 'c'];

	it('a fresh cluster proceeds at generation 1 with nothing already staged or active', () => {
		const plan = planSurvey('db', homes, homes, undefined, replies({ a: reply('a'), b: reply('b'), c: reply('c') }));
		assert.strictEqual(plan.action, 'proceed');
		assert.strictEqual(plan.generation, 1);
		assert.strictEqual(plan.digest, digestOf(1, homes));
		assert.deepStrictEqual([...plan.alreadyActive], []);
		assert.deepStrictEqual([...plan.alreadyStaged], []);
	});

	it('an unreachable node is a hard failure, and names every one that did not answer', () => {
		const plan = planSurvey('db', homes, homes, undefined, replies({ a: reply('a'), b: { error: 'ECONNREFUSED' } }));
		assert.strictEqual(plan.action, 'refuse');
		assert.strictEqual(plan.status, 503);
		assert.match(plan.reason, /b \(ECONNREFUSED\)/);
		assert.match(plan.reason, /c \(no answer\)/);
	});

	it('a node that answers under another name is not the node that was asked', () => {
		const plan = planSurvey('db', ['a', 'b'], ['a', 'b'], undefined, replies({ a: reply('a'), b: reply('z') }));
		assert.strictEqual(plan.action, 'refuse');
		assert.strictEqual(plan.status, 409);
		assert.match(plan.reason, /b answered as z/);
	});

	it('a ring member the operator did not list refuses: that node may still be granting', () => {
		const plan = planSurvey(
			'db',
			['a', 'b'],
			['a', 'b'],
			undefined,
			replies({ a: reply('a', { active: state(1, ['a', 'b', 'c']), highestActedOn: 1 }), b: reply('b') })
		);
		assert.strictEqual(plan.action, 'refuse');
		assert.strictEqual(plan.status, 409);
		assert.match(plan.reason, /c \(in a's ring\)/);
		const staged = planSurvey(
			'db',
			['a', 'b'],
			['a', 'b'],
			undefined,
			replies({
				a: reply('a'),
				b: reply('b', { staged: state(2, ['b', 'd'], { quiesce: ['b', 'd'] }), highestActedOn: 2 }),
			})
		);
		assert.strictEqual(staged.action, 'refuse');
		assert.match(staged.reason, /d \(in b's ring\)/);
	});

	it("a staged row's persisted quiesce still names the old ring after staging erased active", () => {
		// Shrink [a,b,c] → [a,b], interrupted after a and b staged: their rows no longer say c was in
		// the ring, but the quiesce they were staged with does, so a retry that forgot c is refused.
		const staged = state(2, ['a', 'b'], { quiesce: ['a', 'b', 'c'] });
		const plan = planSurvey(
			'db',
			['a', 'b'],
			['a', 'b'],
			2,
			replies({ a: reply('a', { staged, highestActedOn: 2 }), b: reply('b', { staged, highestActedOn: 2 }) })
		);
		assert.strictEqual(plan.action, 'refuse');
		assert.match(plan.reason, /c \(in a's ring\)/);
	});

	it('nodes that disagree about the active or the staged generation refuse', () => {
		const active = planSurvey(
			'db',
			homes,
			homes,
			undefined,
			replies({
				a: reply('a', { active: state(1, homes), highestActedOn: 1 }),
				b: reply('b', { active: state(2, homes), highestActedOn: 2 }),
				c: reply('c'),
			})
		);
		assert.strictEqual(active.action, 'refuse');
		assert.match(active.reason, /disagree about the active generation/);
		// Two different sets staged at the same generation (two operators raced): the derived generation
		// resumes 2 for the matching set and the dry run refuses on the other node, naming it; an explicit
		// higher generation supersedes both and proceeds, so the cluster is never wedged.
		const q = ['a', 'b', 'c'];
		const raced = replies({
			a: reply('a', { staged: state(2, homes, { quiesce: q }), highestActedOn: 2 }),
			b: reply('b', { staged: state(2, ['a', 'b'], { quiesce: q }), highestActedOn: 2 }),
			c: reply('c'),
		});
		const resumed = planSurvey('db', homes, homes, undefined, raced);
		assert.strictEqual(resumed.action, 'refuse');
		assert.match(resumed.reason, /^b would refuse to stage: generation 2 is already staged with a different home set/);
		const superseded = planSurvey('db', homes, homes, 3, raced);
		assert.strictEqual(superseded.action, 'proceed');
		assert.strictEqual(superseded.generation, 3);
		assert.deepStrictEqual([...superseded.alreadyStaged], []);
	});

	it('a staged row with no recorded participant set is refused: the ring it stopped serving cannot be checked', () => {
		const plan = planSurvey(
			'db',
			['a', 'b'],
			['a', 'b'],
			undefined,
			replies({ a: reply('a', { staged: state(2, ['a', 'b']), highestActedOn: 2 }), b: reply('b') })
		);
		assert.strictEqual(plan.action, 'refuse');
		assert.match(plan.reason, /^a hold a staged generation with no recorded participant set/);
		assert.match(plan.reason, /re-stage the same generation and homes on them with quiesce/);
	});

	it('the node taking the call is read too: a ring it serves that the list omits refuses, and its unreadable row refuses', () => {
		const fresh = replies({ d: reply('d') });
		const omitted = planSurvey('db', ['d'], ['d'], undefined, fresh, {
			node: 'b',
			reply: reply('b', { active: state(1, ['a', 'b', 'c']), highestActedOn: 1 }),
		});
		assert.strictEqual(omitted.action, 'refuse');
		assert.match(omitted.reason, /a \(in b's ring, the node taking this call\)/);
		const unreadable = planSurvey('db', ['d'], ['d'], undefined, fresh, {
			node: 'b',
			reply: { error: 'store closed' },
		});
		assert.strictEqual(unreadable.action, 'refuse');
		assert.strictEqual(unreadable.status, 503);
		// An initiator with no row of its own, or one whose rings the list covers, does not interfere.
		assert.strictEqual(
			planSurvey('db', ['d'], ['d'], undefined, fresh, { node: 'b', reply: reply('b') }).action,
			'proceed'
		);
	});

	it('runs planStage as a dry run: a generation at or below a floor, or a different set at a staged generation, refuses', () => {
		const below = planSurvey(
			'db',
			homes,
			homes,
			1,
			replies({ a: reply('a', { highestActedOn: 3 }), b: reply('b'), c: reply('c') })
		);
		assert.strictEqual(below.action, 'refuse');
		assert.match(below.reason, /a would refuse to stage: generation 1 is not greater than 3/);
		const different = planSurvey(
			'db',
			homes,
			homes,
			2,
			replies({
				a: reply('a', { staged: state(2, ['a'], { quiesce: ['a'] }), highestActedOn: 2 }),
				b: reply('b'),
				c: reply('c'),
			})
		);
		assert.strictEqual(different.action, 'refuse');
		assert.match(different.reason, /already staged with a different home set/);
	});

	it('derives the generation as one past the highest floor, for a topology change or a stray highestActedOn', () => {
		const change = planSurvey(
			'db',
			['a', 'b'],
			homes,
			undefined,
			replies({
				a: reply('a', { active: state(1, homes), highestActedOn: 1 }),
				b: reply('b', { active: state(1, homes), highestActedOn: 1 }),
				c: reply('c', { active: state(1, homes), highestActedOn: 1 }),
			})
		);
		assert.strictEqual(change.action, 'proceed');
		assert.strictEqual(change.generation, 2);
		assert.deepStrictEqual([...change.alreadyActive], []);
		const stray = planSurvey(
			'db',
			homes,
			homes,
			undefined,
			replies({ a: reply('a', { highestActedOn: 5 }), b: reply('b'), c: reply('c') })
		);
		assert.strictEqual(stray.generation, 6);
	});

	it('resumes an interrupted transition to the same set instead of opening a new generation', () => {
		const allStaged = planSurvey(
			'db',
			homes,
			homes,
			undefined,
			replies({
				a: reply('a', { staged: state(2, homes, { quiesce: homes }), highestActedOn: 2 }),
				b: reply('b', { staged: state(2, homes, { quiesce: homes }), highestActedOn: 2 }),
				c: reply('c', { staged: state(2, homes, { quiesce: homes }), highestActedOn: 2 }),
			})
		);
		assert.strictEqual(allStaged.action, 'proceed');
		assert.strictEqual(allStaged.generation, 2);
		assert.deepStrictEqual([...allStaged.alreadyStaged].sort(), homes);
		// Interrupted between two activations: the activated node skips the stage, the rest noop it.
		const partial = planSurvey(
			'db',
			homes,
			homes,
			undefined,
			replies({
				a: reply('a', { active: state(2, homes, { quiesce: homes }), highestActedOn: 2 }),
				b: reply('b', { staged: state(2, homes, { quiesce: homes }), highestActedOn: 2 }),
				c: reply('c', { staged: state(2, homes, { quiesce: homes }), highestActedOn: 2 }),
			})
		);
		assert.strictEqual(partial.action, 'proceed');
		assert.strictEqual(partial.generation, 2);
		assert.deepStrictEqual([...partial.alreadyActive], ['a']);
		assert.deepStrictEqual([...partial.alreadyStaged], ['b', 'c']);
		// A node still ACTIVE at the old generation alongside those was never staged (staging retracts
		// active), so it may still be granting under g — the disagreement rule refuses it.
		const unstaged = planSurvey(
			'db',
			homes,
			homes,
			undefined,
			replies({
				a: reply('a', { active: state(2, homes), highestActedOn: 2 }),
				b: reply('b', { staged: state(2, homes, { quiesce: homes }), highestActedOn: 2 }),
				c: reply('c', { active: state(1, homes), highestActedOn: 1 }),
			})
		);
		assert.strictEqual(unstaged.action, 'refuse');
		// A different set at the top generation is a new transition, not a resume.
		const other = planSurvey(
			'db',
			['a', 'b'],
			homes,
			undefined,
			replies({
				a: reply('a', { staged: state(2, homes, { quiesce: homes }), highestActedOn: 2 }),
				b: reply('b', { staged: state(2, homes, { quiesce: homes }), highestActedOn: 2 }),
				c: reply('c', { staged: state(2, homes, { quiesce: homes }), highestActedOn: 2 }),
			})
		);
		assert.strictEqual(other.generation, 3);
	});
});

describe('planSurvey with fenced nodes (harper-pro#973)', () => {
	const active = state(1, ['a', 'b', 'c']);
	const survivors = () =>
		replies({
			a: reply('a', { active, highestActedOn: 1, supportsFenced: true }),
			b: reply('b', { active, highestActedOn: 1, supportsFenced: true }),
		});

	it('a fenced node is not asked, and still counts as named for the ring its peers serve', () => {
		const plan = planSurvey('db', ['a', 'b'], ['a', 'b', 'c'], undefined, survivors(), undefined, ['c']);
		assert.strictEqual(plan.action, 'proceed', plan.reason);
		assert.strictEqual(plan.generation, 2);
	});

	it('an unreachable node that is not fenced still refuses, and dropping the dead node from quiesce still refuses', () => {
		const unfenced = planSurvey('db', ['a', 'b'], ['a', 'b', 'c'], undefined, survivors());
		assert.strictEqual(unfenced.action, 'refuse');
		assert.strictEqual(unfenced.status, 503);
		assert.match(unfenced.reason, /c \(no answer\)/);
		const omitted = planSurvey('db', ['a', 'b'], ['a', 'b'], undefined, survivors());
		assert.strictEqual(omitted.status, 409);
		assert.match(omitted.reason, /c \(in a's ring\)/);
	});

	it('a surveyed node that cannot record the fence refuses before anything is staged', () => {
		const legacy = replies({
			a: reply('a', { active, highestActedOn: 1, supportsFenced: true }),
			b: reply('b', { active, highestActedOn: 1 }),
		});
		const plan = planSurvey('db', ['a', 'b'], ['a', 'b', 'c'], undefined, legacy, undefined, ['c']);
		assert.strictEqual(plan.action, 'refuse');
		assert.strictEqual(plan.status, 409);
		assert.match(plan.reason, /^b cannot record a fenced transition/);
		legacy.set('c', reply('c', { active, highestActedOn: 1 }));
		const unfenced = planSurvey('db', ['a', 'b'], ['a', 'b', 'c'], undefined, legacy);
		assert.strictEqual(unfenced.action, 'proceed', 'an unfenced call does not ask for the field');
	});

	it("refuses a fenced node no survivor's ring names, since its generation cannot be read", () => {
		// c alone served {c} at generation 1; a has no row. Activating generation 1 on {a} would leave a
		// restarted c serving its own map with no peer in its ring to disagree.
		const plan = planSurvey(
			'db',
			['a'],
			['a', 'c'],
			undefined,
			replies({ a: reply('a', { supportsFenced: true }) }),
			undefined,
			['c']
		);
		assert.strictEqual(plan.action, 'refuse');
		assert.strictEqual(plan.status, 409);
		assert.match(plan.reason, /no active ring holding c is reported by a majority of its members/);
	});

	it('refuses a fenced node whose latest known ring holds only fenced nodes', () => {
		// {a,c} at 1, then an apply to homes [c] left a staged and departing: c alone serves 2.
		const departed = replies({
			a: reply('a', {
				staged: state(2, ['c'], { quiesce: ['a', 'c'] }),
				highestActedOn: 2,
				supportsFenced: true,
			}),
		});
		const plan = planSurvey('db', ['a'], ['a', 'c'], undefined, departed, undefined, ['c']);
		assert.strictEqual(plan.status, 409);
		assert.match(plan.reason, /no active ring holding c is reported by a majority/);
		const pair = planSurvey(
			'db',
			['a'],
			['a', 'c', 'd'],
			undefined,
			replies({
				a: reply('a', {
					staged: state(2, ['c', 'd'], { quiesce: ['a', 'c', 'd'] }),
					highestActedOn: 2,
					supportsFenced: true,
				}),
			}),
			undefined,
			['c', 'd']
		);
		assert.strictEqual(pair.status, 409, 'two fenced nodes that only home with each other');
		// c served {c} at 1; an expansion staged {a,c} at 2 on a, and c died before its own stage.
		const expanding = replies({
			a: reply('a', { staged: state(2, ['a', 'c'], { quiesce: ['a', 'c'] }), highestActedOn: 2, supportsFenced: true }),
		});
		assert.strictEqual(
			planSurvey('db', ['a'], ['a', 'c'], undefined, expanding, undefined, ['c']).status,
			409,
			'a staged ring does not show what the fenced node still serves'
		);
		// A manual record_lock_fence_external entry carries no generation and anchors nothing.
		const manual = replies({
			a: reply('a', { supportsFenced: true, fenced: [{ node: 'c', operator: 'op', at: 1 }] }),
		});
		assert.strictEqual(planSurvey('db', ['a'], ['a', 'c'], undefined, manual, undefined, ['c']).status, 409);
	});

	it('needs a strict majority of the anchoring ring to report it active', () => {
		const five = state(1, ['a', 'b', 'c', 'd', 'e']);
		const answering = (nodes) =>
			replies(
				Object.fromEntries(
					nodes.map((node) => [node, reply(node, { active: five, highestActedOn: 1, supportsFenced: true })])
				)
			);
		const all = ['a', 'b', 'c', 'd', 'e'];
		const three = planSurvey('db', ['a', 'b', 'c'], all, undefined, answering(['a', 'b', 'c']), undefined, ['d', 'e']);
		assert.strictEqual(three.action, 'proceed', three.reason);
		const two = planSurvey('db', ['a', 'b'], all, undefined, answering(['a', 'b']), undefined, ['c', 'd', 'e']);
		assert.strictEqual(two.status, 409, 'two of five');
		const pair = state(1, ['a', 'b']);
		const half = planSurvey(
			'db',
			['a'],
			['a', 'b'],
			undefined,
			replies({ a: reply('a', { active: pair, highestActedOn: 1, supportsFenced: true }) }),
			undefined,
			['b']
		);
		assert.strictEqual(half.status, 409, 'one of two');
		assert.match(half.reason, /no active ring holding b is reported by a majority/);
	});

	it('refuses each side of a cohort flip-flop, which would leave two rings granting', () => {
		// Two nodes: with b down a fences b and activates {a}; later, with a down, b restarts on its
		// generation-1 row and fences a. Both would serve a ring of one, with no peer to disagree.
		const pair = state(1, ['a', 'b']);
		const solo = (node) => replies({ [node]: reply(node, { active: pair, highestActedOn: 1, supportsFenced: true }) });
		assert.strictEqual(planSurvey('db', ['a'], ['a', 'b'], undefined, solo('a'), undefined, ['b']).status, 409);
		assert.strictEqual(planSurvey('db', ['b'], ['a', 'b'], undefined, solo('b'), undefined, ['a']).status, 409);
		// Three nodes: c alone fences a and b; later a and b, restarted on generation 1, fence c.
		const first = planSurvey(
			'db',
			['c'],
			['a', 'b', 'c'],
			undefined,
			replies({ c: reply('c', { active, highestActedOn: 1, supportsFenced: true }) }),
			undefined,
			['a', 'b']
		);
		assert.strictEqual(first.status, 409, 'the minority side is refused, so the later majority row is not stale');
	});

	it('accepts a retry of the same fenced transition from the fence its earlier call recorded', () => {
		const fence = [{ node: 'c', operator: 'op', at: 1, generation: 2, fencedWith: ['c'] }];
		const staged = state(2, ['a', 'b'], { quiesce: ['a', 'b', 'c'] });
		const partial = replies({
			a: reply('a', { staged, highestActedOn: 2, supportsFenced: true, fenced: fence }),
			b: reply('b', { staged, highestActedOn: 2, supportsFenced: true, fenced: fence }),
		});
		const plan = planSurvey('db', ['a', 'b'], ['a', 'b', 'c'], undefined, partial, undefined, ['c']);
		assert.strictEqual(plan.action, 'proceed', plan.reason);
		// A crash between stages: a staged and recorded the fence, b still serves generation 1. The old
		// ring has no majority reporting it any more, so only a's recorded fence lets the retry resume.
		const halfway = replies({
			a: reply('a', { staged, highestActedOn: 2, supportsFenced: true, fenced: fence }),
			b: reply('b', { active, highestActedOn: 1, supportsFenced: true }),
		});
		const resumed = planSurvey('db', ['a', 'b'], ['a', 'b', 'c'], undefined, halfway, undefined, ['c']);
		assert.strictEqual(resumed.action, 'proceed', resumed.reason);
		assert.strictEqual(resumed.generation, 2);
		halfway.set('a', reply('a', { staged, highestActedOn: 2, supportsFenced: true }));
		assert.strictEqual(
			planSurvey('db', ['a', 'b'], ['a', 'b', 'c'], undefined, halfway, undefined, ['c']).status,
			409,
			'without the recorded fence, one of three still serving the old ring is no majority'
		);
		const done = state(2, ['a', 'b']);
		const activated = replies({
			a: reply('a', { active: done, highestActedOn: 2, supportsFenced: true, fenced: fence }),
			b: reply('b', { active: done, highestActedOn: 2, supportsFenced: true, fenced: fence }),
		});
		const again = planSurvey('db', ['a', 'b'], ['a', 'b', 'c'], undefined, activated, undefined, ['c']);
		assert.strictEqual(again.action, 'proceed', again.reason);
		const later = state(3, ['a', 'b']);
		const stale = replies({
			a: reply('a', { active: later, highestActedOn: 3, supportsFenced: true, fenced: fence }),
			b: reply('b', { active: later, highestActedOn: 3, supportsFenced: true }),
		});
		const refusedStale = planSurvey('db', ['a', 'b'], ['a', 'b', 'c'], undefined, stale, undefined, ['c']);
		assert.strictEqual(refusedStale.status, 409, 'a fence from an earlier transition does not anchor a later one');
		assert.match(refusedStale.reason, /no active ring holding c is reported by a majority/);
		// Two calls that each fenced one node do not add up to a witness for a call fencing both.
		const target = state(2, ['a'], { quiesce: ['a', 'b', 'c'] });
		const pieced = replies({
			a: reply('a', {
				staged: target,
				highestActedOn: 2,
				supportsFenced: true,
				fenced: [
					{ node: 'c', operator: 'op', at: 1, generation: 2, fencedWith: ['c'] },
					{ node: 'b', operator: 'op', at: 2, generation: 2, fencedWith: ['b'] },
				],
			}),
		});
		const both = planSurvey('db', ['a'], ['a', 'b', 'c'], 2, pieced, undefined, ['b', 'c']);
		assert.strictEqual(both.status, 409, both.reason);
	});
});

describe('planActivation: only a proof on every freshly staged node skips the interval', () => {
	const nodes = (entries) =>
		Object.fromEntries(Object.entries(entries).map(([node, fields]) => [node, { role: 'home', ...fields }]));

	it('activates immediately when every node proved quiescence, ignoring nodes already active', () => {
		const plan = planActivation(
			nodes({
				a: { stage: { action: 'staged', proven: true } },
				b: { stage: { action: 'already-active' } },
				c: { stage: { action: 'noop', proven: true } },
			}),
			false
		);
		assert.deepStrictEqual(plan, { activate: true, attested: [] });
	});

	it('withholds activation for one unproven node and reports the interval as a relative wait', () => {
		const plan = planActivation(
			nodes({
				a: { stage: { action: 'staged', proven: true } },
				b: { stage: { action: 'staged', proven: false } },
			}),
			false
		);
		assert.strictEqual(plan.activate, false);
		assert.match(plan.reason, /^b could not prove quiescence/);
		assert.strictEqual(
			plan.retryAfterMs,
			DELEGATION_DRAIN_MS,
			'measured by the operator from the response, never from a node clock'
		);
	});

	it("the operator's attestation covers only nodes that were already staged when this call surveyed them", () => {
		const covered = planActivation(
			nodes({
				a: { stage: { action: 'staged', proven: true } },
				b: { stage: { action: 'noop', proven: false } },
			}),
			true
		);
		assert.deepStrictEqual(covered, { activate: true, attested: ['b'] });
		// A node this call staged has had no interval at all: the attestation cannot cover it.
		const fresh = planActivation(
			nodes({
				a: { stage: { action: 'noop', proven: false } },
				b: { stage: { action: 'staged', proven: false } },
			}),
			true
		);
		assert.strictEqual(fresh.activate, false);
		assert.match(fresh.reason, /^b were staged by this call/);
		assert.strictEqual(fresh.retryAfterMs, DELEGATION_DRAIN_MS);
	});
});

/**
 * Peers as the orchestrator sees them: each holds a row driven by the same pure planners the real
 * per-node operations use, answers with an injectable drain result, and can be made to fail a hop.
 */
function fakeCluster(rowsByNode, { quiesced = {}, fail = {}, hang = [], self, legacy = [] } = {}) {
	const rows = new Map(Object.entries(rowsByNode));
	const calls = [];
	const stages = [];
	return {
		rows,
		calls,
		stages,
		peers: {
			self: () => self,
			async send(node, operation) {
				calls.push(`${operation.action}:${node}`);
				const failure = fail[`${operation.action}:${node}`];
				if (failure) throw new Error(failure);
				if (hang.includes(`${operation.action}:${node}`)) return new Promise(() => {});
				const row = rows.get(node);
				if (operation.action === 'survey') {
					if (!rows.has(node) && node !== self) throw new Error('no route to ' + node);
					const answer = { node, active: row?.active, staged: row?.staged, highestActedOn: row?.highestActedOn ?? 0 };
					return legacy.includes(node) ? answer : { ...answer, supportsFenced: true, fenced: row?.fenced };
				}
				const { generation, homes, quiesce, digest } = operation;
				if (operation.action === 'stage') {
					stages.push({ node, fenced: operation.fenced, operator: operation.operator });
					const plan = planStage(row, operation.database, generation, homes, digest, T, quiesce);
					if (plan.action === 'reject') throw new Error(plan.reason);
					if (plan.action === 'write') rows.set(node, plan.row);
					const fence = operation.fenced && { nodes: operation.fenced, operator: operation.operator };
					const fenced = withFences(rows.get(node).fenced ?? [], fence, generation, T);
					if (fenced) rows.set(node, { ...rows.get(node), fenced });
					return { staged: rows.get(node).staged, quiesced: quiesced[node] ?? PROVEN };
				}
				const plan = planActivate(row, operation.database, generation, digest, T, 0);
				if (plan.action === 'reject') throw new Error(plan.reason);
				if (plan.action === 'write') rows.set(node, plan.row);
				return { active: rows.get(node).active };
			},
		},
	};
}

function activeCluster(homes) {
	const rows = {};
	for (const node of homes) {
		const staged = planStage(undefined, 'db', 1, homes, digestOf(1, homes), T, homes).row;
		rows[node] = planActivate(staged, 'db', 1, digestOf(1, homes), T, 0).row;
	}
	return rows;
}

async function refused(promise) {
	try {
		await promise;
	} catch (error) {
		assert.ok(error instanceof ApplyRefusedError, `expected an ApplyRefusedError, got ${error?.stack ?? error}`);
		return error;
	}
	assert.fail('expected the call to be refused');
}

describe('applyHomes over fake peers', function () {
	// Every activation after a fresh stage waits out MIN_DRAIN_BACKSTOP_MS (2s by default).
	this.timeout(30_000);

	it('sends no stage after a refusal, and the refusal carries every node in its body', async () => {
		const cluster = fakeCluster({ a: undefined, b: undefined });
		const error = await refused(applyHomes({ database: 'db', homes: ['a', 'b', 'c'] }, cluster.peers));
		assert.strictEqual(error.statusCode, 503);
		assert.deepStrictEqual(cluster.calls.sort(), ['survey:a', 'survey:b', 'survey:c']);
		assert.strictEqual(error.http_resp_msg.outcome, 'refused');
		assert.match(error.http_resp_msg.error, /c \(no route to c\)/);
		assert.match(error.http_resp_msg.nodes.c.survey.error, /no route to c/);
		assert.strictEqual(error.http_resp_msg.nodes.a.survey.highestActedOn, 0);
		assert.strictEqual(error.http_resp_msg.nodes.a.stage, undefined);
	});

	it('bootstraps generation 1 on a fresh cluster in one call when every node proves', async () => {
		const cluster = fakeCluster({ a: undefined, b: undefined, c: undefined });
		const report = await applyHomes({ database: 'db', homes: ['c', 'a', 'b'] }, cluster.peers);
		assert.strictEqual(report.outcome, 'activated');
		assert.strictEqual(report.generation, 1);
		assert.deepStrictEqual(report.homes, ['a', 'b', 'c']);
		assert.deepStrictEqual(report.quiesce, ['a', 'b', 'c']);
		for (const node of ['a', 'b', 'c']) {
			assert.deepStrictEqual(report.nodes[node].stage, { action: 'staged', quiesced: PROVEN, proven: true });
			assert.deepStrictEqual(report.nodes[node].activate, { action: 'activated' });
			assert.strictEqual(cluster.rows.get(node).active.generation, 1);
			assert.strictEqual(cluster.rows.get(node).staged, undefined);
		}
	});

	it('a topology change stages the departing node, never activates it, and activates the rest at once', async () => {
		const cluster = fakeCluster(activeCluster(['a', 'b', 'c']));
		const report = await applyHomes({ database: 'db', homes: ['a', 'b'], quiesce: ['a', 'b', 'c'] }, cluster.peers);
		assert.strictEqual(report.outcome, 'activated');
		assert.strictEqual(report.generation, 2);
		assert.strictEqual(report.nodes.c.role, 'departing');
		assert.strictEqual(report.nodes.c.stage.action, 'staged');
		assert.deepStrictEqual(report.nodes.c.activate, { action: 'skipped' });
		assert.strictEqual(cluster.rows.get('c').active, undefined, 'a departing node stays staged, unable to lock');
		assert.deepStrictEqual(cluster.rows.get('c').staged.quiesce, ['a', 'b', 'c']);
		assert.deepStrictEqual(cluster.rows.get('a').active.homes, ['a', 'b']);
		assert.ok(!cluster.calls.includes('activate:c'));
	});

	it('withholds activation while a node cannot prove, then the attested re-run completes it', async () => {
		const cluster = fakeCluster({ a: undefined, b: undefined }, { quiesced: { b: UNPROVEN } });
		const first = await applyHomes({ database: 'db', homes: ['a', 'b'] }, cluster.peers);
		assert.strictEqual(first.outcome, 'staged');
		assert.strictEqual(first.generation, 1);
		assert.strictEqual(first.nodes.b.stage.proven, false);
		assert.strictEqual(first.retryAfterMs, DELEGATION_DRAIN_MS);
		assert.ok(!cluster.calls.some((call) => call.startsWith('activate:')), 'nothing activates on an unproven drain');
		assert.strictEqual(cluster.rows.get('a').active, undefined, 'staged retracts active: every node refuses locks');
		assert.deepStrictEqual(cluster.rows.get('a').staged.quiesce, ['a', 'b'], 'the stage persisted the participant set');
		// The attestation is bound to the transition it was reported for.
		await assert.rejects(
			applyHomes({ database: 'db', homes: ['a', 'b'], drained: true }, cluster.peers),
			/pass the generation it reported/
		);
		const second = await applyHomes({ database: 'db', homes: ['a', 'b'], generation: 1, drained: true }, cluster.peers);
		assert.strictEqual(second.outcome, 'activated');
		assert.strictEqual(second.nodes.a.stage.action, 'noop');
		assert.strictEqual(cluster.rows.get('b').active.generation, 1);
	});

	it('an attested call that has to stage a node itself reports staged again instead of activating', async () => {
		// a and b were staged by an earlier call whose stage of c failed. This retry stages c for the
		// first time, and the operator's wait cannot have covered c's old authority.
		const staged = planStage(undefined, 'db', 1, ['a', 'b', 'c'], digestOf(1, ['a', 'b', 'c']), T, ['a', 'b', 'c']).row;
		const cluster = fakeCluster({ a: staged, b: staged, c: undefined }, { quiesced: { c: UNPROVEN } });
		const report = await applyHomes(
			{ database: 'db', homes: ['a', 'b', 'c'], generation: 1, drained: true },
			cluster.peers
		);
		assert.strictEqual(report.outcome, 'staged');
		assert.match(report.reason, /^c were staged by this call/);
		assert.strictEqual(report.nodes.c.stage.action, 'staged');
		assert.ok(!cluster.calls.some((call) => call.startsWith('activate:')));
		const again = await applyHomes(
			{ database: 'db', homes: ['a', 'b', 'c'], generation: 1, drained: true },
			cluster.peers
		);
		assert.strictEqual(again.outcome, 'activated');
	});

	it('a hop that fails mid-stage reports every node, leaves the others staged, and activates nothing', async () => {
		const cluster = fakeCluster(
			{ a: undefined, b: undefined, c: undefined },
			{ fail: { 'stage:b': 'socket hang up' } }
		);
		const error = await refused(applyHomes({ database: 'db', homes: ['a', 'b', 'c'] }, cluster.peers));
		assert.strictEqual(error.statusCode, 503);
		assert.strictEqual(error.http_resp_msg.outcome, 'incomplete');
		assert.deepStrictEqual(error.http_resp_msg.nodes.b.stage, { action: 'failed', error: 'socket hang up' });
		assert.strictEqual(error.http_resp_msg.nodes.a.stage.action, 'staged');
		assert.strictEqual(cluster.rows.get('a').staged.generation, 1);
		assert.ok(!cluster.calls.some((call) => call.startsWith('activate:')));
		// The same call again completes: a and c noop, b stages, all activate.
		const retry = fakeCluster(Object.fromEntries(cluster.rows));
		const report = await applyHomes({ database: 'db', homes: ['a', 'b', 'c'] }, retry.peers);
		assert.strictEqual(report.outcome, 'activated');
		assert.strictEqual(report.nodes.a.stage.action, 'noop');
		assert.strictEqual(report.nodes.b.stage.action, 'staged');
	});

	it('a hop that fails mid-activate is incomplete, and the retry noops what already activated', async () => {
		const cluster = fakeCluster({ a: undefined, b: undefined }, { fail: { 'activate:b': 'socket hang up' } });
		const error = await refused(applyHomes({ database: 'db', homes: ['a', 'b'] }, cluster.peers));
		assert.strictEqual(error.http_resp_msg.outcome, 'incomplete');
		assert.deepStrictEqual(error.http_resp_msg.nodes.a.activate, { action: 'activated' });
		assert.deepStrictEqual(error.http_resp_msg.nodes.b.activate, { action: 'failed', error: 'socket hang up' });
		const retry = fakeCluster(Object.fromEntries(cluster.rows));
		const report = await applyHomes({ database: 'db', homes: ['a', 'b'] }, retry.peers);
		assert.strictEqual(report.outcome, 'activated');
		assert.strictEqual(report.generation, 1);
		assert.deepStrictEqual(report.nodes.a.stage, { action: 'already-active' });
		assert.deepStrictEqual(report.nodes.a.activate, { action: 'noop' });
		assert.strictEqual(report.nodes.b.stage.action, 'noop');
		assert.deepStrictEqual(report.nodes.b.activate, { action: 'activated' });
	});

	it('a hop that never answers is failed at its deadline, and the report says so', async () => {
		const cluster = fakeCluster({ a: undefined, b: undefined }, { hang: ['stage:b'] });
		const timeouts = { hopMs: 200, stageMs: 300 };
		const error = await refused(applyHomes({ database: 'db', homes: ['a', 'b'] }, cluster.peers, timeouts));
		assert.strictEqual(error.http_resp_msg.outcome, 'incomplete');
		assert.match(error.http_resp_msg.nodes.b.stage.error, /b stage did not answer within 300ms/);
		assert.strictEqual(error.http_resp_msg.nodes.a.stage.action, 'staged');
		const survey = fakeCluster({ a: undefined }, { hang: ['survey:a'] });
		const refusal = await refused(applyHomes({ database: 'db', homes: ['a'] }, survey.peers, timeouts));
		assert.strictEqual(refusal.statusCode, 503);
		assert.match(refusal.http_resp_msg.nodes.a.survey.error, /a survey did not answer within 200ms/);
	});

	it("reads the initiating node's own row and reports it, refusing a list that omits a ring it serves", async () => {
		const cluster = fakeCluster({ ...activeCluster(['a', 'b', 'c']), d: undefined }, { self: 'b' });
		const error = await refused(applyHomes({ database: 'db', homes: ['d'] }, cluster.peers));
		assert.strictEqual(error.statusCode, 409);
		assert.match(error.http_resp_msg.error, /a \(in b's ring, the node taking this call\)/);
		assert.strictEqual(error.http_resp_msg.initiator.node, 'b');
		assert.strictEqual(error.http_resp_msg.initiator.survey.active.generation, 1);
		assert.deepStrictEqual(cluster.calls.sort(), ['survey:b', 'survey:d']);
		assert.strictEqual(cluster.rows.get('d'), undefined, 'nothing was staged');
	});

	it('rejects a quiesce that omits a home, and malformed input, before asking anyone', async () => {
		const cluster = fakeCluster({ a: undefined, b: undefined });
		await assert.rejects(
			applyHomes({ database: 'db', homes: ['a', 'b'], quiesce: ['a'] }, cluster.peers),
			/quiesce must include every node in homes; missing b/
		);
		await assert.rejects(applyHomes({ database: 'db', homes: [] }, cluster.peers), /non-empty array/);
		await assert.rejects(
			applyHomes({ database: 'db', homes: ['a'], generation: 0 }, cluster.peers),
			/positive integer/
		);
		assert.deepStrictEqual(cluster.calls, []);
	});
});

describe('applyHomes with fenced nodes (harper-pro#973)', function () {
	this.timeout(30_000);
	const operator = { username: 'ops-admin' };
	const withoutC = () => {
		const rows = activeCluster(['a', 'b', 'c']);
		delete rows.c;
		return rows;
	};
	const recallToC = {
		complete: false,
		surrendered: 0,
		recalled: 0,
		outstanding: [{ table: 'T', key: 'k', delegate: 'c', reason: 'recall failed: c is unreachable' }],
	};
	const fencedShrink = (fields = {}) => ({
		database: 'db',
		homes: ['a', 'b'],
		quiesce: ['a', 'b', 'c'],
		fenced: ['c'],
		hdb_user: operator,
		...fields,
	});

	it('activates in one call when every survivor proves, never contacting the fenced node', async () => {
		const cluster = fakeCluster(withoutC(), { quiesced: { a: recallToC, b: PROVEN } });
		const report = await applyHomes(fencedShrink(), cluster.peers);
		assert.strictEqual(report.outcome, 'activated', report.reason);
		assert.strictEqual(report.generation, 2);
		assert.deepStrictEqual(report.fenced, ['c']);
		assert.deepStrictEqual(report.nodes.c, { role: 'fenced' });
		assert.strictEqual(report.nodes.a.stage.proven, true, "a's only outstanding entry is its recall to c");
		assert.ok(!cluster.calls.some((call) => call.endsWith(':c')), cluster.calls.join(', '));
		assert.deepStrictEqual(cluster.stages, [
			{ node: 'a', fenced: ['c'], operator: 'ops-admin' },
			{ node: 'b', fenced: ['c'], operator: 'ops-admin' },
		]);
		for (const node of ['a', 'b']) assert.deepStrictEqual(cluster.rows.get(node).active.homes, ['a', 'b']);
	});

	it('a survivor that cannot prove for another reason waits for the attested call, which needs the same fence', async () => {
		const cluster = fakeCluster(withoutC(), { quiesced: { a: recallToC, b: UNPROVEN } });
		const first = await applyHomes(fencedShrink(), cluster.peers);
		assert.strictEqual(first.outcome, 'staged');
		assert.match(first.reason, /^b could not prove quiescence/);
		assert.strictEqual(first.retryAfterMs, DELEGATION_DRAIN_MS);
		assert.ok(!cluster.calls.some((call) => call.startsWith('activate:')));
		const unfenced = await refused(
			applyHomes(fencedShrink({ fenced: undefined, generation: 2, drained: true }), cluster.peers)
		);
		assert.strictEqual(unfenced.statusCode, 503, 'without the fence c is an unreachable participant');
		const dropped = await refused(
			applyHomes(fencedShrink({ fenced: undefined, quiesce: undefined, generation: 2, drained: true }), cluster.peers)
		);
		assert.strictEqual(dropped.statusCode, 409, "the survivors' staged quiesce still names c");
		const second = await applyHomes(fencedShrink({ generation: 2, drained: true }), cluster.peers);
		assert.strictEqual(second.outcome, 'activated', second.reason);
		assert.strictEqual(cluster.rows.get('b').active.generation, 2);
	});

	it('an outstanding recall to a node that is not fenced still withholds activation', async () => {
		const toB = { ...recallToC, outstanding: [{ ...recallToC.outstanding[0], delegate: 'b' }] };
		const cluster = fakeCluster(withoutC(), { quiesced: { a: toB, b: PROVEN } });
		const report = await applyHomes(fencedShrink(), cluster.peers);
		assert.strictEqual(report.outcome, 'staged');
		assert.strictEqual(report.nodes.a.stage.proven, false);
	});

	it('refuses before staging when a survivor would silently drop the fence', async () => {
		const cluster = fakeCluster(withoutC(), { legacy: ['b'] });
		const error = await refused(applyHomes(fencedShrink(), cluster.peers));
		assert.strictEqual(error.statusCode, 409);
		assert.match(error.http_resp_msg.error, /b cannot record a fenced transition/);
		assert.deepStrictEqual(cluster.stages, []);
	});

	it('validates the fence before asking anyone, and treats an empty one as absent', async () => {
		const cluster = fakeCluster(withoutC(), { self: 'a' });
		const cases = [
			[{ quiesce: undefined }, /fenced must be a subset of quiesce; missing c/],
			[{ fenced: ['b', 'c'] }, /fenced must not include a node in homes; b/],
			[{ homes: ['b'], quiesce: ['a', 'b', 'c'], fenced: ['a', 'c'] }, /a is taking this call, so it cannot be fenced/],
			[{ fenced: [''] }, /non-empty, bounded node name/],
			[{ fenced: 'c' }, /must be an array/],
			[{ hdb_user: undefined }, /require an authenticated user/],
			[{ hdb_user: { username: 'o'.repeat(513) } }, /operator name of at most 512 characters/],
		];
		for (const [fields, expected] of cases)
			await assert.rejects(applyHomes(fencedShrink(fields), cluster.peers), (error) => {
				assert.match(error.message, expected);
				assert.ok(error.statusCode >= 400 && error.statusCode < 500, `${error.statusCode} for ${error.message}`);
				return true;
			});
		assert.deepStrictEqual(cluster.calls, []);
		const empty = await refused(applyHomes(fencedShrink({ fenced: [] }), cluster.peers));
		assert.strictEqual(empty.statusCode, 503, 'fenced: [] is an unfenced call, so c is unreachable');
	});
});

function recoveryIn(reason) {
	const steps = [...reason.matchAll(/[Ss]end (\{.*?\}) to each of (\[.*?\])/g)].map(([, body, nodes]) => ({
		body: JSON.parse(body),
		nodes: JSON.parse(nodes),
	}));
	if (steps.length === 0) return undefined;
	const [stage, activate] = steps;
	return { stage, activate };
}

async function runStep(cluster, { body, nodes }, action) {
	const { generation, homes, quiesce } = body;
	for (const node of nodes)
		await cluster.peers.send(node, {
			operation: 'record_lock_transition',
			database: body.database,
			action,
			generation,
			homes,
			quiesce,
			digest: digestOf(generation, homes),
		});
}

describe('a fenced apply refused on a ring that names removed nodes reports the manual recovery', function () {
	this.timeout(30_000);
	const operator = { username: 'ops-admin' };
	const departedRing = () => {
		const rows = activeCluster(['a', 'b', 'c', 'd']);
		delete rows.a;
		delete rows.b;
		return { ...rows, e: undefined, f: undefined };
	};
	const sweep = (fields = {}) => ({
		database: 'db',
		homes: ['c', 'd', 'e', 'f'],
		quiesce: ['a', 'b', 'c', 'd', 'e', 'f'],
		fenced: ['a', 'b'],
		hdb_user: operator,
		...fields,
	});

	it('refuses identically on every sweep, stages nothing, and names the exact steps', async () => {
		const cluster = fakeCluster(departedRing());
		const first = await refused(applyHomes(sweep(), cluster.peers));
		const second = await refused(applyHomes(sweep(), cluster.peers));
		const reordered = await refused(
			applyHomes(
				sweep({ homes: ['f', 'e', 'd', 'c'], quiesce: ['f', 'b', 'e', 'a', 'd', 'c'], fenced: ['b', 'a'] }),
				cluster.peers
			)
		);
		assert.strictEqual(first.statusCode, 409);
		assert.deepStrictEqual(second.http_resp_msg, first.http_resp_msg);
		assert.deepStrictEqual(reordered.http_resp_msg, first.http_resp_msg);
		assert.ok(
			cluster.calls.every((call) => call.startsWith('survey:')),
			cluster.calls.join(', ')
		);
		const { reason } = first.http_resp_msg;
		assert.match(reason, /^no active ring holding a, b is reported by a majority of its members/);
		assert.ok(reason.includes('if ["a","b"] will never run again from their current data'), reason);
		assert.ok(reason.includes(`wait ${DELEGATION_DRAIN_MS} ms`), reason);
		assert.deepStrictEqual(recoveryIn(reason), {
			stage: {
				body: {
					operation: 'record_lock_stage_generation',
					database: 'db',
					generation: 2,
					homes: ['c', 'd', 'e', 'f'],
					quiesce: ['a', 'b', 'c', 'd', 'e', 'f'],
				},
				nodes: ['c', 'd', 'e', 'f'],
			},
			activate: {
				body: {
					operation: 'record_lock_activate_generation',
					database: 'db',
					generation: 2,
					homes: ['c', 'd', 'e', 'f'],
				},
				nodes: ['c', 'd', 'e', 'f'],
			},
		});
	});

	it('repeats the same steps through the drain wait, names only what is left after a partial activation, and converges', async () => {
		const cluster = fakeCluster(departedRing());
		const { reason } = (await refused(applyHomes(sweep(), cluster.peers))).http_resp_msg;
		const { stage, activate } = recoveryIn(reason);
		await runStep(cluster, stage, 'stage');
		const midDrain = await refused(applyHomes(sweep(), cluster.peers));
		assert.strictEqual(midDrain.http_resp_msg.reason, reason, 'a sweep inside the wait must not move the target');
		await runStep(cluster, { ...activate, nodes: ['c'] }, 'activate');
		const partial = recoveryIn((await refused(applyHomes(sweep(), cluster.peers))).http_resp_msg.reason);
		assert.strictEqual(partial.stage.body.generation, 2);
		assert.deepStrictEqual(partial.stage.nodes, ['d', 'e', 'f']);
		assert.deepStrictEqual(partial.activate.nodes, ['c', 'd', 'e', 'f'], 'activating c again is a noop');
		await runStep(cluster, partial.stage, 'stage');
		await runStep(cluster, partial.activate, 'activate');
		for (const node of ['c', 'd', 'e', 'f']) {
			const row = cluster.rows.get(node);
			assert.deepStrictEqual(
				[row.active?.generation, row.active?.homes, row.staged],
				[2, ['c', 'd', 'e', 'f'], undefined]
			);
		}
		const finished = await refused(applyHomes(sweep(), cluster.peers));
		assert.match(
			finished.http_resp_msg.reason,
			/the per-node recovery has already run: generation 2 is active on \["c","d","e","f"\]\. Send /
		);
		const replay = recoveryIn(finished.http_resp_msg.reason);
		assert.deepStrictEqual(replay.stage, activate, 'the only step left is the activate replay, to every home');
		assert.strictEqual(replay.activate, undefined);
		// Central Manager's next call: no row names a or b, so they are neither in quiesce nor fenced.
		cluster.calls.length = 0;
		const next = await applyHomes(sweep({ quiesce: undefined, fenced: undefined }), cluster.peers);
		assert.strictEqual(next.outcome, 'activated', next.reason);
		for (const node of ['c', 'd', 'e', 'f']) assert.deepStrictEqual(next.nodes[node].activate, { action: 'noop' });
		assert.ok(!cluster.calls.some((call) => call.startsWith('stage:')), cluster.calls.join(', '));
	});

	it('stages a departing live node without activating it, and escapes node names', () => {
		const ring = state(1, ['a', 'b', 'c', 'x"y']);
		const plan = planSurvey(
			'd"b',
			['c', 'e'],
			['a', 'b', 'c', 'e', 'x"y'],
			undefined,
			replies({
				'c': reply('c', { active: ring, highestActedOn: 1, supportsFenced: true }),
				'e': reply('e', { supportsFenced: true }),
				'x"y': reply('x"y', { active: ring, highestActedOn: 1, supportsFenced: true }),
			}),
			undefined,
			['a', 'b']
		);
		assert.strictEqual(plan.status, 409, 'two of four is no majority');
		const { stage, activate } = recoveryIn(plan.reason);
		assert.strictEqual(stage.body.database, 'd"b');
		assert.deepStrictEqual(stage.nodes, ['c', 'e', 'x"y']);
		assert.deepStrictEqual(activate.nodes, ['c', 'e']);
		const done = state(2, ['c', 'e']);
		const recovered = planSurvey(
			'd"b',
			['c', 'e'],
			['a', 'b', 'c', 'e', 'x"y'],
			undefined,
			replies({
				'c': reply('c', { active: done, highestActedOn: 2, supportsFenced: true }),
				'e': reply('e', { active: done, highestActedOn: 2, supportsFenced: true }),
				'x"y': reply('x"y', {
					staged: { ...done, quiesce: stage.body.quiesce },
					highestActedOn: 2,
					supportsFenced: true,
				}),
			}),
			undefined,
			['a', 'b']
		);
		assert.match(recovered.reason, /generation 2 is active on \["c","e"\] and staged on \["x\\"y"\]\. Send /);
	});

	it('moves past a resume target a node would refuse, and offers no generation past the largest safe one', () => {
		const homes = ['c', 'd', 'e', 'f'];
		const all = ['a', 'b', 'c', 'd', 'e', 'f'];
		const conflicting = planSurvey(
			'db',
			homes,
			all,
			undefined,
			replies({
				c: reply('c', { staged: state(5, homes, { quiesce: all }), highestActedOn: 5, supportsFenced: true }),
				d: reply('d', {
					staged: state(5, ['a', 'c', 'd'], { quiesce: all }),
					highestActedOn: 5,
					supportsFenced: true,
				}),
				e: reply('e', { supportsFenced: true }),
				f: reply('f', { supportsFenced: true }),
			}),
			undefined,
			['a', 'b']
		);
		assert.strictEqual(conflicting.status, 409);
		assert.strictEqual(recoveryIn(conflicting.reason).stage.body.generation, 6, 'd holds 5 for another home set');
		const ring = state(1, ['a', 'b', 'c', 'd']);
		const requested = planSurvey(
			'db',
			homes,
			all,
			9,
			replies({
				c: reply('c', { active: ring, highestActedOn: 1, supportsFenced: true }),
				d: reply('d', { active: ring, highestActedOn: 1, supportsFenced: true }),
				e: reply('e', { supportsFenced: true }),
				f: reply('f', { supportsFenced: true }),
			}),
			undefined,
			['a', 'b']
		);
		assert.strictEqual(recoveryIn(requested.reason).stage.body.generation, 9, 'the generation the caller asked for');
		const exhausted = planSurvey(
			'db',
			['c', 'd'],
			['a', 'b', 'c', 'd'],
			undefined,
			replies(
				Object.fromEntries(
					['c', 'd'].map((node) => [
						node,
						reply(node, {
							active: state(1, ['a', 'b', 'c', 'd']),
							highestActedOn: Number.MAX_SAFE_INTEGER,
							supportsFenced: true,
						}),
					])
				)
			),
			undefined,
			['a', 'b']
		);
		assert.strictEqual(exhausted.status, 409);
		assert.strictEqual(recoveryIn(exhausted.reason), undefined);
		assert.match(exhausted.reason, /no generation above 9007199254740991 is left to re-home them by hand$/);
	});
});

describe('record_lock_transition: the peer-callable hop', () => {
	const peer = { name: 'peer-node', url: 'wss://peer-node:9933' };
	const from = { name: 'peer-node' };
	let self;
	before(async () => {
		server.nodes = [...(server.nodes ?? []), peer];
		setHomesDrainReader(async () => PROVEN);
		self = (await executeTransitionLocally({ database: 'hop0', action: 'survey' })).node;
		assert.strictEqual(typeof self, 'string');
	});
	after(() => {
		server.nodes = (server.nodes ?? []).filter((node) => node !== peer);
		setHomesDrainReader(async () => ({ error: 'no record lock drain is wired on this node' }));
	});

	it('rejects a caller that is not a node principal, before reading or writing anything', async () => {
		for (const hdb_user of [undefined, { name: 'super' }, { name: '' }])
			await assert.rejects(
				executeTransition({
					database: 'hop1',
					action: 'stage',
					generation: 1,
					homes: [self],
					quiesce: [self],
					digest: digestOf(1, [self]),
					hdb_user,
				}),
				(error) => error.statusCode === 403 && /cluster nodes only/.test(error.message)
			);
		const survey = await executeTransitionLocally({ database: 'hop1', action: 'survey' });
		assert.strictEqual(survey.staged, undefined, 'the refused stage wrote nothing');
	});

	it('re-validates the relayed proposal: a digest that does not match the generation and set is refused', async () => {
		await assert.rejects(
			executeTransition({
				database: 'hop2',
				action: 'stage',
				generation: 1,
				homes: [self],
				quiesce: [self],
				digest: digestOf(1, ['b']),
				hdb_user: from,
			}),
			(error) => error.statusCode === 409 && /relayed digest does not match/.test(error.message)
		);
		await assert.rejects(
			executeTransition({
				database: 'hop2',
				action: 'stage',
				generation: 0,
				homes: [self],
				quiesce: [self],
				digest: 'x',
				hdb_user: from,
			}),
			/positive integer/
		);
		await assert.rejects(executeTransition({ database: 'hop2', action: 'reboot', hdb_user: from }), /must be one of/);
		const survey = await executeTransitionLocally({ database: 'hop2', action: 'survey' });
		assert.strictEqual(survey.staged, undefined);
	});

	it('refuses to be staged as a node the transition does not name, or activated as one outside the new ring', async () => {
		await assert.rejects(
			executeTransition({
				database: 'hop4',
				action: 'stage',
				generation: 1,
				homes: ['a'],
				quiesce: ['a'],
				digest: digestOf(1, ['a']),
				hdb_user: from,
			}),
			(error) => error.statusCode === 409 && /not named in this transition's quiesce set/.test(error.message)
		);
		// A departing node: staged (named in quiesce, not in homes), then never activated.
		const staged = await executeTransition({
			database: 'hop4',
			action: 'stage',
			generation: 1,
			homes: ['a'],
			quiesce: ['a', self],
			digest: digestOf(1, ['a']),
			hdb_user: from,
		});
		assert.deepStrictEqual(staged.staged.quiesce, ['a', self].sort());
		await assert.rejects(
			executeTransition({
				database: 'hop4',
				action: 'activate',
				generation: 1,
				homes: ['a'],
				digest: digestOf(1, ['a']),
				hdb_user: from,
			}),
			(error) => error.statusCode === 409 && /not a member of generation 1/.test(error.message)
		);
		assert.strictEqual((await executeTransitionLocally({ database: 'hop4', action: 'survey' })).active, undefined);
	});

	it('writes through the per-node planners: stage retracts active and drains, activate needs the matching stage', async function () {
		this.timeout(MIN_DRAIN_BACKSTOP_MS + 5_000);
		const homes = [self, 'a'];
		const canonical = [...homes].sort();
		const staged = await executeTransition({
			database: 'hop3',
			action: 'stage',
			generation: 1,
			homes,
			quiesce: homes,
			digest: digestOf(1, canonical),
			hdb_user: from,
		});
		assert.deepStrictEqual(staged.staged.homes, canonical);
		assert.deepStrictEqual(staged.quiesced, PROVEN);
		const survey = await executeTransitionLocally({ database: 'hop3', action: 'survey' });
		assert.strictEqual(survey.node, self);
		assert.strictEqual(survey.staged.generation, 1);
		assert.strictEqual(survey.active, undefined);
		// Its own row, not the payload, decides: a generation that was never staged here is refused.
		await assert.rejects(
			executeTransition({
				database: 'hop3',
				action: 'activate',
				generation: 2,
				homes,
				digest: digestOf(2, canonical),
				hdb_user: from,
			}),
			/no matching staged generation 2/
		);
		await delay(MIN_DRAIN_BACKSTOP_MS + 50);
		const activated = await executeTransition({
			database: 'hop3',
			action: 'activate',
			generation: 1,
			homes,
			digest: digestOf(1, canonical),
			hdb_user: from,
		});
		assert.strictEqual(activated.active.generation, 1);
		assert.strictEqual(
			(await executeTransitionLocally({ database: 'hop3', action: 'survey' })).active.digest,
			digestOf(1, canonical)
		);
	});

	it('records a relayed fence attributed to the relaying node, and re-validates it first', async () => {
		const homes = [self];
		const stage = (fields) =>
			executeTransition({
				database: 'hop5',
				action: 'stage',
				generation: 1,
				homes,
				quiesce: [self, 'gone'],
				digest: digestOf(1, homes),
				fenced: ['gone'],
				operator: 'ops-admin',
				hdb_user: from,
				...fields,
			});
		await assert.rejects(stage({ fenced: [self] }), /fenced must not include a node in homes/);
		await assert.rejects(stage({ fenced: ['elsewhere'] }), /fenced must be a subset of quiesce/);
		await assert.rejects(stage({ operator: undefined }), /must name the operator/);
		await assert.rejects(stage({ operator: 'o'.repeat(513) }), (error) => error.statusCode === 400);
		assert.strictEqual((await executeTransitionLocally({ database: 'hop5', action: 'survey' })).staged, undefined);
		await stage();
		await stage();
		const row = await currentRow('hop5');
		assert.deepStrictEqual(
			row.fenced.map(({ node, operator, generation }) => ({ node, operator, generation })),
			[{ node: 'gone', operator: 'ops-admin via peer-node', generation: 1 }]
		);
		const survey = await executeTransitionLocally({ database: 'hop5', action: 'survey' });
		assert.strictEqual(survey.supportsFenced, true);
	});
});
