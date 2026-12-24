import assert from 'node:assert';
import {
	ORIGIN_CURSOR_OVERLAP_MS,
	PendingOriginFloors,
	PendingRouteState,
	advertisedCopyFence,
	buildOriginCursorVector,
	checkpointGradeRow,
	collectRelayableCertificates,
	copyBoundReservation,
	copyFenceFor,
	cursorBelowFloor,
	encodeOriginCertificate,
	mergePersistedCopyBounds,
	parseOriginCertificates,
	persistMergedCopyBounds,
	scanCopyBounds,
	resolveOriginFloors,
	settleCopyBounds,
	restoreCompletedCopyPass,
	resumeStartWithFloor,
	shardingRouteResumeStart,
	raiseStatusSlot,
} from '#src/pro/replication/replicationConnection';

const T = 1_790_000_000_000;
const names = new Map([
	[0, 'self'],
	[1, 'peer'],
	[2, 'relayed'],
	[3, 'other'],
]);
const nameForId = (id) => names.get(id);
const nameToId = { peer: 1, relayed: 2, other: 3 };
const isMember = () => true;

describe('copyFenceFor', () => {
	const NOW = T + 1000;
	it('fences a copy at its start, or at a relayed origin anchor above it', () => {
		assert.strictEqual(copyFenceFor(T, undefined, 0, NOW), T);
		assert.strictEqual(copyFenceFor(T, new Map([['relayed', T - 50]]), 0, NOW), T);
		assert.strictEqual(
			copyFenceFor(
				T,
				new Map([
					['relayed', T + 50],
					['other', T + 20],
				]),
				0,
				NOW
			),
			T + 50
		);
	});
	it("takes a leader's advertised fence above both", () => {
		assert.strictEqual(copyFenceFor(T, new Map([['relayed', T + 50]]), T + 80, NOW), T + 80);
		assert.strictEqual(copyFenceFor(T, undefined, T - 80, NOW), T);
	});
	it('fences at now a copy from a leader that advertises no fence, or one that is not a position', () => {
		for (const missing of [undefined, null, Infinity, NaN, '9', -1])
			assert.strictEqual(copyFenceFor(T, new Map([['relayed', T + 50]]), missing, NOW), NOW);
	});
});

describe('advertisedCopyFence', () => {
	it("raises the sender's fence to what its log prunes removed, and to now when that is unknown", () => {
		assert.strictEqual(advertisedCopyFence(T, T - 50, T + 100), T);
		assert.strictEqual(advertisedCopyFence(T, T + 50, T + 100), T + 50);
		assert.strictEqual(advertisedCopyFence(0, undefined, T + 100), T + 100);
	});
});

describe('cursorBelowFloor', () => {
	it('is the greatest float64 below the floor, so an exclusive start at it still delivers the floor key', () => {
		const below = cursorBelowFloor(T);
		assert.ok(below < T);
		assert.ok((below + T) / 2 === below || (below + T) / 2 === T, 'no float64 lies between');
		assert.ok(T - below < 0.001);
	});
});

describe('resumeStartWithFloor', () => {
	it('starts below a valid floor, never at a received position above it (harper-pro#1351)', () => {
		assert.strictEqual(resumeStartWithFloor(T, T + 1000), cursorBelowFloor(T + 1000));
		assert.strictEqual(resumeStartWithFloor(T, T - 1000), cursorBelowFloor(T - 1000));
	});

	it('ignores a missing or malformed floor', () => {
		for (const floor of [undefined, null, 0, -1, NaN, Infinity, 8.64e15, '1']) {
			assert.strictEqual(resumeStartWithFloor(T, floor), T, String(floor));
		}
	});
});

describe('shardingRouteResumeStart (harper-pro#1351)', () => {
	it('starts below the certified floor, not at a received key maximum above it', () => {
		assert.strictEqual(
			shardingRouteResumeStart(T - 5000, T + 2000, true, { id: 1, closedFloor: T }),
			cursorBelowFloor(T)
		);
	});

	it('never starts below the completed projection', () => {
		assert.strictEqual(shardingRouteResumeStart(T + 1000, T + 2000, true, { id: 1, closedFloor: T }), T + 1000);
	});

	it('restarts at the projection before the route has a usable floor from a peer that certifies', () => {
		for (const state of [
			undefined,
			{ id: 1 },
			{ id: 1, closedFloor: NaN },
			{ id: 1, closedFloor: T, floorRevoked: true },
		])
			assert.strictEqual(shardingRouteResumeStart(T - 5000, T + 2000, true, state), T - 5000, JSON.stringify(state));
	});

	it('keeps the received position from a peer that does not certify floors', () => {
		assert.strictEqual(shardingRouteResumeStart(T - 5000, T + 2000, false, { id: 1, closedFloor: T }), T + 2000);
		assert.strictEqual(shardingRouteResumeStart(T + 3000, T + 2000, false, undefined), T + 3000);
	});
});

describe('raiseStatusSlot', () => {
	it('raises a slot and never lowers it', () => {
		const status = new Float64Array(new SharedArrayBuffer(4 * 8));
		assert.strictEqual(raiseStatusSlot(status, 2, 9), true);
		assert.strictEqual(raiseStatusSlot(status, 2, 8), false);
		assert.strictEqual(status[2], 9);
		assert.strictEqual(raiseStatusSlot(status, 2, 2 ** 40), true);
		assert.strictEqual(status[2], 2 ** 40);
		assert.strictEqual(status[1], 0);
	});
});

describe('parseOriginCertificates', () => {
	it('keeps valid entries and drops malformed ones or a malformed vector', () => {
		assert.deepStrictEqual(
			[...parseOriginCertificates({ peer: T, relayed: 'x', other: Infinity, bad: -1 })],
			[['peer', { floor: T }]]
		);
		for (const vector of [undefined, null, 'x', 3, [T]]) assert.strictEqual(parseOriginCertificates(vector).size, 0);
	});
});

describe('collectRelayableCertificates', () => {
	const row = (id, state) => [id, { seqId: T, nodes: [state] }];

	const certifies = () => 1;
	const floors = (map) => [...map].map(([name, certificate]) => [name, certificate.floor]);

	it("forwards only a floor from the origin's own direct row that it marked relayable, while it certifies", () => {
		const rows = new Map([
			row(1, { id: 1, originLogKey: T, closedFloor: T - 5, relayable: true }),
			row(2, { id: 2, originLogKey: T, closedFloor: T - 6, relayable: false }),
			// a floor for `other` learned over the `peer` link lives on peer's row, never on other's own row
			[3, { seqId: T, nodes: [{ id: 1, closedFloor: T - 1, relayable: true }] }],
		]);
		const names = ['peer', 'relayed', 'other', 'unknown'];
		assert.deepStrictEqual(floors(collectRelayableCertificates(rows, names, nameToId, certifies)), [['peer', T - 5]]);
		// an origin whose current socket no longer certifies may be an older binary writing below its floor
		assert.strictEqual(collectRelayableCertificates(rows, names, nameToId, (name) => name !== 'peer').size, 0);
	});

	it('never mints an id and ignores a malformed floor', () => {
		const rows = new Map([row(1, { id: 1, closedFloor: NaN, relayable: true })]);
		assert.strictEqual(collectRelayableCertificates(rows, ['peer', 'ghost'], nameToId, certifies).size, 0);
		assert.strictEqual(collectRelayableCertificates(rows, ['peer'], undefined, certifies).size, 0);
		assert.strictEqual(collectRelayableCertificates(rows, ['peer'], { peer: 'x' }, certifies).size, 0);
	});
});

describe('buildOriginCursorVector with floors', () => {
	const rows = new Map([
		[
			1,
			{
				seqId: T,
				nodes: [
					{ id: 1, originLogKey: T - 100, closedFloor: T - 10 },
					{ id: 2, originLogKey: T - 20, closedFloor: T - 200 },
					{ id: 3, closedFloor: T - 30 },
				],
			},
		],
	]);

	it('folds a stored floor into the value only while the peer certifies', () => {
		// a floor below the applied position still wins: that position is a key maximum
		assert.deepStrictEqual(buildOriginCursorVector(rows, 1, nameForId, isMember, true), {
			peer: cursorBelowFloor(T - 10),
			relayed: cursorBelowFloor(T - 200),
			other: cursorBelowFloor(T - 30),
		});
		assert.deepStrictEqual(buildOriginCursorVector(rows, 1, nameForId, isMember, false), {
			peer: T - 100,
			relayed: T - 20,
		});
		assert.deepStrictEqual(buildOriginCursorVector(rows, 1, nameForId, isMember), {
			peer: T - 100,
			relayed: T - 20,
		});
	});

	it('is still resolved by the sender with the overlap, so a floor-only cursor starts below the floor', () => {
		const vector = buildOriginCursorVector(rows, 1, nameForId, isMember, true);
		const floors = resolveOriginFloors(vector, nameToId);
		assert.ok(floors.get('other') < T - 30 && floors.get('other') > T - 31 - ORIGIN_CURSOR_OVERLAP_MS);
	});
});

describe('PendingOriginFloors', () => {
	it('merges by max, keeps a relayable flag that turns on, and releases only when unblocked', () => {
		const pending = new PendingOriginFloors();
		pending.note([
			[7, T - 10, false],
			[8, T, true],
		]);
		pending.note([
			[7, T - 10, true],
			[8, T - 5, false],
		]);
		assert.strictEqual(pending.take(true), undefined, 'held under the blob rule');
		assert.strictEqual(pending.size, 2);
		assert.deepStrictEqual(pending.take(false), [
			[7, T - 10, true],
			[8, T, true],
		]);
		assert.strictEqual(pending.take(false), undefined, 'nothing is released twice');
		assert.strictEqual(pending.size, 0);
	});

	it('an event that carried nothing releases only floors an earlier event admitted', () => {
		const pending = new PendingOriginFloors();
		assert.strictEqual(pending.take(false), undefined);
		pending.note(undefined);
		assert.strictEqual(pending.size, 0);
	});
});

describe('level-2 certificates (harper-pro#922 items 3–4)', () => {
	const row = (id, state) => [id, { seqId: T, nodes: [state] }];

	it('parses a floor, a checkpoint-grade tuple and a revocation, dropping malformed entries', () => {
		const parsed = parseOriginCertificates({
			peer: T,
			relayed: [T - 5, 'gen-r', true],
			other: 0,
			partial: [T - 6, 'gen-p'],
			bad: [T, ''],
			worse: ['x', 'gen'],
		});
		assert.deepStrictEqual(
			[...parsed],
			[
				['peer', { floor: T }],
				['relayed', { floor: T - 5, generation: 'gen-r', fullCoverage: true }],
				['other', { revoked: true }],
				['partial', { floor: T - 6, generation: 'gen-p', fullCoverage: false }],
			]
		);
	});

	it('encodes for the peer level: a level-1 peer gets floors only and no revocation', () => {
		const certificate = { floor: T, generation: 'g', fullCoverage: true };
		assert.deepStrictEqual(encodeOriginCertificate(certificate, 2), [T, 'g', true]);
		assert.strictEqual(encodeOriginCertificate(certificate, 1), T);
		assert.strictEqual(encodeOriginCertificate({ floor: T }, 2), T);
		assert.strictEqual(encodeOriginCertificate({ revoked: true }, 2), 0);
		assert.strictEqual(encodeOriginCertificate({ revoked: true }, 1), undefined);
	});

	it('relays checkpoint-grade qualifiers only from a row whose socket certifies at level 2 and has certifiedFrom <= below(floor), and a revocation always', () => {
		const rows = new Map([
			row(1, {
				id: 1,
				closedFloor: T - 5,
				relayable: true,
				originGeneration: 'gen-p',
				fullCoverage: true,
				certifiedFrom: 0,
			}),
			row(2, {
				id: 2,
				closedFloor: T - 6,
				relayable: true,
				originGeneration: 'gen-r',
				fullCoverage: false,
				certifiedFrom: 0,
			}),
			row(3, { id: 3, closedFloor: T - 7, relayable: true, floorRevoked: true }),
		]);
		const names = ['peer', 'relayed', 'other'];
		assert.deepStrictEqual(
			[...collectRelayableCertificates(rows, names, nameToId, () => 2)],
			[
				['peer', { floor: T - 5, generation: 'gen-p', fullCoverage: true }],
				['relayed', { floor: T - 6 }],
				['other', { revoked: true }],
			]
		);
		// a row that still holds a generation on a socket that dropped to level 1 is about to be revoked: relaying its
		// floor bare would clear the generation downstream before the revocation arrives
		assert.deepStrictEqual(
			[...collectRelayableCertificates(rows, names, nameToId, () => 1)],
			[['other', { revoked: true }]]
		);
		assert.deepStrictEqual(
			[
				...collectRelayableCertificates(
					new Map([row(1, { id: 1, closedFloor: T - 5, relayable: true })]),
					names,
					nameToId,
					() => 1
				),
			],
			[['peer', { floor: T - 5 }]]
		);
		assert.deepStrictEqual(
			[...collectRelayableCertificates(rows, names, nameToId, () => 0)],
			[['other', { revoked: true }]]
		);
		// A route without certifiedFrom (or with certifiedFrom > cursorBelowFloor(closedFloor)) relays only its scalar floor.
		const uncertifiedRows = new Map([
			row(1, {
				id: 1,
				closedFloor: T - 5,
				relayable: true,
				originGeneration: 'gen-p',
				fullCoverage: true,
			}),
			row(2, {
				id: 2,
				closedFloor: T - 6,
				relayable: true,
				originGeneration: 'gen-r',
				fullCoverage: true,
				certifiedFrom: T - 6,
			}),
		]);
		assert.deepStrictEqual(
			[...collectRelayableCertificates(uncertifiedRows, names, nameToId, () => 2)],
			[
				['peer', { floor: T - 5 }],
				['relayed', { floor: T - 6 }],
			]
		);
	});

	it('resumes a whole-route checkpoint-grade row exactly below its floor, ignoring a higher position, and reports it', () => {
		const rows = new Map([
			[
				1,
				{
					seqId: T,
					nodes: [
						{ id: 1, originLogKey: T, closedFloor: T - 10, originGeneration: 'g', fullCoverage: true },
						{ id: 2, originLogKey: T, closedFloor: T - 20, originGeneration: 'g' },
						{
							id: 3,
							originLogKey: T,
							closedFloor: T - 30,
							originGeneration: 'g',
							fullCoverage: true,
							floorRevoked: true,
						},
					],
				},
			],
		]);
		const reported = [];
		const vector = buildOriginCursorVector(rows, 1, nameForId, isMember, true, undefined, (id, start, generation) =>
			reported.push([id, start, generation])
		);
		// only the checkpoint-grade row is reported floor-only, but every valid floor is the start
		const belowFloors = {
			peer: cursorBelowFloor(T - 10),
			relayed: cursorBelowFloor(T - 20),
			other: cursorBelowFloor(T - 30),
		};
		assert.deepStrictEqual(vector, belowFloors);
		assert.deepStrictEqual(reported, [[1, cursorBelowFloor(T - 10), 'g']]);
		assert.deepStrictEqual(buildOriginCursorVector(rows, 1, nameForId, isMember, true), belowFloors);
	});

	it('PendingOriginFloors keeps the level-2 fields a same-floor certificate carries and updates fullCoverage', () => {
		const pending = new PendingOriginFloors();
		pending.note([[7, T, false]]);
		pending.note([[7, T, true, 'gen', true]]);
		pending.note([[7, T, true, 'gen', false]]);
		assert.deepStrictEqual(pending.take(false), [[7, T, true, 'gen', false]]);
	});

	it('PendingRouteState attaches generation-scoped marks and revocations, settled when their update commits', async () => {
		const pending = new PendingRouteState();
		pending.certifiedFrom(1, T, 'g1');
		pending.certifiedFrom(1, T - 5, 'g1');
		pending.certifiedFrom(1, T + 5, 'g1');
		pending.hole(2);
		pending.partialHistory(3, true, 'g3');
		pending.revoke(4, 'g4');
		assert.strictEqual(pending.size, 4);
		const event = { onCommit: async () => (event.committed = true) };
		pending.attachTo(event);
		assert.deepStrictEqual(event.originRouteStates, [
			[1, T - 5, undefined, undefined, 'g1'],
			[2, undefined, undefined, true, undefined],
			[3, undefined, true, undefined, 'g3'],
		]);
		assert.deepStrictEqual(event.originFloorRevocations, [[4, 'g4']]);
		// a held or failed update keeps them for the next one
		assert.strictEqual(pending.size, 4);
		// a mark changed after it was attached survives the commit
		pending.partialHistory(3, false, 'g3');
		await event.onCommit();
		assert.strictEqual(event.committed, true);
		assert.strictEqual(pending.size, 1);
		const rest = {};
		pending.takeInto(rest);
		assert.deepStrictEqual(rest.originRouteStates, [[3, undefined, false, undefined, 'g3']]);
		assert.strictEqual(pending.size, 0);
		rest.onFailure(new Error('failed'), 1);
		assert.strictEqual(pending.size, 1);
		const retried = {};
		pending.takeInto(retried);
		assert.deepStrictEqual(retried.originRouteStates, [[3, undefined, false, undefined, 'g3']]);
		assert.strictEqual(pending.size, 0);
		const empty = {};
		pending.attachTo(empty);
		assert.deepStrictEqual(empty, {});
	});

	it('relays no checkpoint-grade fields from a row with a hole or partial history', () => {
		const rows = new Map([
			row(1, { id: 1, closedFloor: T - 5, relayable: true, originGeneration: 'g', fullCoverage: true, hole: true }),
			row(2, {
				id: 2,
				closedFloor: T - 6,
				relayable: true,
				originGeneration: 'g',
				fullCoverage: true,
				partialHistory: true,
			}),
		]);
		assert.deepStrictEqual(
			[...collectRelayableCertificates(rows, ['peer', 'relayed'], nameToId, () => 2)],
			[
				['peer', { floor: T - 5 }],
				['relayed', { floor: T - 6 }],
			]
		);
	});

	it('PendingOriginFloors lets a new generation replace a held certificate whatever its floor', () => {
		const pending = new PendingOriginFloors();
		pending.note([[7, T, true, 'gen-1', true]]);
		pending.note([[7, T - 10, true, 'gen-2', true]]);
		assert.deepStrictEqual(pending.take(false), [[7, T - 10, true, 'gen-2', true]]);
	});

	it('PendingOriginFloors lets a generation-stamped certificate replace an unstamped higher floor and clones input tuples', () => {
		const pending = new PendingOriginFloors();
		const first = [7, T, false];
		pending.note([first]);
		pending.note([[7, T, true, 'gen-1', true]]);
		assert.strictEqual(first[2], false, 'caller tuple must not be mutated in place');
		assert.deepStrictEqual(pending.take(false), [[7, T, true, 'gen-1', true]]);

		pending.note([[7, T, false]]);
		pending.note([[7, T - 10, true, 'gen-2', true]]);
		assert.deepStrictEqual(pending.take(false), [[7, T - 10, true, 'gen-2', true]]);
	});

	it('PendingRouteState coalesces marks by originId and orders partialHistory clear before false', () => {
		const state = new PendingRouteState();
		state.certifiedFrom(1, T - 5, 'g1');
		state.partialHistory(1, true);
		// partialHistory(true) on the same origin clears the earlier optimistic certifiedFrom while keeping its generation.
		const ev1 = {};
		state.attachTo(ev1);
		assert.deepStrictEqual(ev1.originRouteStates, [[1, undefined, true, undefined, 'g1']]);

		// Completing a copy in the same batch emits the clear mark first, then partialHistory=false.
		state.partialHistory(1, false, 'g1');
		const ev2 = {};
		state.attachTo(ev2);
		assert.deepStrictEqual(ev2.originRouteStates, [
			[1, undefined, true, undefined, 'g1'],
			[1, undefined, false, undefined, 'g1'],
		]);
	});

	it('PendingRouteState marks a log answer as answered whole, and drops the mark with the certification', () => {
		const state = new PendingRouteState();
		state.certifiedFrom(1, 0, 'g1', true);
		state.certifiedFrom(2, T - 5, 'g1', true);
		const ev1 = {};
		state.attachTo(ev1);
		assert.deepStrictEqual(ev1.originRouteStates, [
			[1, 0, undefined, undefined, 'g1', undefined, true],
			[2, T - 5, undefined, undefined, 'g1'],
		]);
		state.partialHistory(1, true);
		const ev2 = {};
		state.attachTo(ev2);
		assert.deepStrictEqual(ev2.originRouteStates[0], [1, undefined, true, undefined, 'g1', undefined]);
	});

	it('PendingRouteState tracks pending revocations and checkpointGradeRow rejects holes, partialHistory, and revocations', () => {
		const state = new PendingRouteState();
		assert.strictEqual(state.hasPendingRevocation(3), false);
		state.revoke(3, 'g3');
		assert.strictEqual(state.hasPendingRevocation(3), true);
		const ev = {};
		state.takeInto(ev);
		assert.deepStrictEqual(ev.originFloorRevocations, [[3, 'g3']]);
		assert.strictEqual(state.hasPendingRevocation(3), false);

		const base = { id: 1, closedFloor: T - 5, originGeneration: 'g1', fullCoverage: true };
		assert.strictEqual(checkpointGradeRow(base), true);
		assert.strictEqual(checkpointGradeRow({ ...base, hole: true }), false);
		assert.strictEqual(checkpointGradeRow({ ...base, partialHistory: true }), false);
		assert.strictEqual(checkpointGradeRow({ ...base, floorRevoked: true }), false);
		assert.strictEqual(checkpointGradeRow({ ...base, fullCoverage: false }), false);
	});

	it('collectRelayableCertificates checks requestedStart against certifiedFrom and requires a numeric certifiedFrom', () => {
		const rows = new Map([
			[
				1,
				{
					seqId: T,
					nodes: [
						{
							id: 1,
							closedFloor: T - 5,
							relayable: true,
							originGeneration: 'gen-1',
							fullCoverage: true,
							certifiedFrom: T - 100,
						},
					],
				},
			],
		]);
		// Without requestedStart, certifiedFrom > 0 withholds level-2 qualifiers.
		assert.deepStrictEqual(collectRelayableCertificates(rows, ['peer'], nameToId, () => 2).get('peer'), {
			floor: T - 5,
		});
		// With requestedStart >= certifiedFrom, the relay scan covers the gap so level-2 qualifiers are forwarded.
		assert.deepStrictEqual(
			collectRelayableCertificates(
				rows,
				['peer'],
				nameToId,
				() => 2,
				() => T - 50
			).get('peer'),
			{ floor: T - 5, generation: 'gen-1', fullCoverage: true }
		);
		// With requestedStart < certifiedFrom, the relay holds a gap below certifiedFrom so only level-1 floor is forwarded.
		assert.deepStrictEqual(
			collectRelayableCertificates(
				rows,
				['peer'],
				nameToId,
				() => 2,
				() => T - 200
			).get('peer'),
			{ floor: T - 5 }
		);
		// When certifiedFrom is unset (undefined), level-2 qualifiers are withheld until a copy or resume establishes certifiedFrom.
		const uncertifiedHistoryRows = new Map([
			[
				1,
				{
					seqId: T,
					nodes: [
						{
							id: 1,
							closedFloor: T - 5,
							relayable: true,
							originGeneration: 'gen-1',
							fullCoverage: true,
						},
					],
				},
			],
		]);
		assert.deepStrictEqual(
			collectRelayableCertificates(
				uncertifiedHistoryRows,
				['peer'],
				nameToId,
				() => 2,
				() => T - 50
			).get('peer'),
			{ floor: T - 5 }
		);
		// When certifiedFrom === 0 (held from genesis), level-2 qualifiers are forwarded even when requestedStart is undefined.
		const fullHistoryRows = new Map([
			[
				1,
				{
					seqId: T,
					nodes: [
						{
							id: 1,
							closedFloor: T - 5,
							relayable: true,
							originGeneration: 'gen-1',
							fullCoverage: true,
							certifiedFrom: 0,
						},
					],
				},
			],
		]);
		assert.deepStrictEqual(
			collectRelayableCertificates(
				fullHistoryRows,
				['peer'],
				nameToId,
				() => 2,
				() => undefined
			).get('peer'),
			{ floor: T - 5, generation: 'gen-1', fullCoverage: true }
		);
	});

	it('PendingOriginFloors restores taken floors on commit failure and detects generation changes across takes', () => {
		const pending = new PendingOriginFloors();
		pending.note([[1, T, true, 'gen-1', true]]);
		const ev1 = {};
		pending.takeForCommit(ev1, false);
		assert.deepStrictEqual(ev1.originFloors, [[1, T, true, 'gen-1', true]]);
		assert.strictEqual(pending.size, 0);

		// Simulate commit failure: floors are restored and merged with any newer notes.
		pending.note([[2, T + 5, false, 'gen-2', false]]);
		ev1.onFailure(new Error('fail'), T);
		assert.strictEqual(pending.size, 2);

		const ev2 = {};
		pending.takeForCommit(ev2, false);
		assert.deepStrictEqual(ev2.originFloors, [
			[1, T, true, 'gen-1', true],
			[2, T + 5, false, 'gen-2', false],
		]);

		// Even after taking gen-1, a lower floor under gen-2 replaces a pending level-1 floor for origin 1.
		pending.note([[1, T + 100, true]]);
		pending.note([[1, T - 50, true, 'gen-2', true]]);
		assert.deepStrictEqual(pending.take(false), [[1, T - 50, true, 'gen-2', true]]);

		// A higher bare level-1 floor replacing a pending level-2 entry drops the level-2 qualifiers.
		pending.note([[1, T, true, 'gen-2', true]]);
		pending.note([[1, T + 10, false]]);
		assert.deepStrictEqual(pending.take(false), [[1, T + 10, false]]);
	});

	it('PendingRouteState ignores certifiedFrom while partialHistory is pending, skips empty remoteNodeIds, and drops settled snapshots across queued events', async () => {
		const state = new PendingRouteState();
		state.partialHistory(1, true, 'g1');
		assert.strictEqual(state.hasPendingPartialHistory(1), true);
		state.certifiedFrom(1, T - 10, 'g1');
		const emptyPeersEvent = { remoteNodeIds: [] };
		state.attachTo(emptyPeersEvent);
		assert.strictEqual(emptyPeersEvent.originRouteStates, undefined);
		assert.strictEqual(state.size, 1);

		const ev1 = { remoteNodeIds: [1] };
		state.attachTo(ev1);
		assert.deepStrictEqual(ev1.originRouteStates, [[1, undefined, true, undefined, 'g1']]);
		assert.strictEqual(state.size, 1, 'marks remain pending until onCommit settles them');

		// Simulate two subsequent events queued before ev1 commits: ev2 restores copy pass in onCommit via takeInto,
		// and ev3 was attached with the stale partialHistory:true snapshot before ev1 or ev2 committed.
		const ev2 = {
			remoteNodeIds: [1],
			onCommit: () => {
				state.partialHistory(1, false, 'g1');
				state.takeInto(ev2);
			},
		};
		state.attachTo(ev2);
		const ev3 = { remoteNodeIds: [1] };
		state.attachTo(ev3);
		assert.deepStrictEqual(ev3.originRouteStates, [[1, undefined, true, undefined, 'g1']]);

		await ev1.onCommit();
		assert.strictEqual(state.size, 0);
		await ev2.onCommit();
		assert.deepStrictEqual(ev2.originRouteStates, [[1, undefined, false, undefined, 'g1']]);
		await ev3.onCommit();
		assert.strictEqual(ev3.originRouteStates, undefined, 'ev3 drops stale partialHistory:true snapshot settled by ev1');
	});

	it('buildOriginCursorVector skips floor-only resume when cursorBelowFloor is at or below minFloorOnlyStart', () => {
		const seqRows = new Map([
			[
				1,
				{
					nodes: [
						{
							id: 2,
							originLogKey: T + 50,
							closedFloor: T + 10,
							originGeneration: 'g-relayed',
							fullCoverage: true,
						},
					],
				},
			],
		]);
		const certified = [];
		const cursors = buildOriginCursorVector(
			seqRows,
			1,
			nameForId,
			isMember,
			true,
			undefined,
			(id, start, gen) => certified.push([id, start, gen]),
			new Map([[2, T + 10]])
		);
		assert.strictEqual(certified.length, 0, 'floor-only resume is suppressed when floor <= maxCopiedVersion');
		assert.strictEqual(cursors.relayed, cursorBelowFloor(T + 10));
	});

	it('restoreCompletedCopyPass clears partialHistory without certifying copyStartTime', () => {
		const routeState = new PendingRouteState();
		const partialMarked = new Set([1, 2]);
		routeState.partialHistory(1, true, 'g1');
		routeState.partialHistory(2, true, 'g2');
		const pass = {
			passId: 3,
			startTime: T,
			resumed: false,
			resumedWithWidening: false,
			seqDurableAtCopyStart: true,
			completeReceived: true,
			finalized: true,
			restored: false,
			marksRoute: true,
			originGenerations: new Map([
				[1, 'g1'],
				[2, 'g2'],
			]),
		};
		assert.strictEqual(restoreCompletedCopyPass(pass, 3, partialMarked, routeState), true);
		assert.strictEqual(pass.restored, true);
		assert.strictEqual(partialMarked.size, 0);
		const ev = { remoteNodeIds: [1] };
		routeState.attachTo(ev);
		assert.deepStrictEqual(ev.originRouteStates, [
			[1, undefined, true, undefined, 'g1'],
			[1, undefined, false, undefined, 'g1'],
			[2, undefined, true, undefined, 'g2'],
			[2, undefined, false, undefined, 'g2'],
		]);
	});

	it('restoreCompletedCopyPass marks the route its own origin copied whole, and clears the mark on any other copy', () => {
		const pass = (fields) => ({
			passId: 5,
			startTime: T,
			resumed: false,
			resumedWithWidening: false,
			seqDurableAtCopyStart: true,
			completeReceived: true,
			finalized: true,
			restored: false,
			marksRoute: true,
			originGenerations: new Map([[1, 'g1']]),
			routeId: 1,
			...fields,
		});
		const restored = (fields) => {
			const routeState = new PendingRouteState();
			routeState.partialHistory(1, true, 'g1');
			restoreCompletedCopyPass(pass(fields), 5, new Set([1]), routeState);
			const ev = { remoteNodeIds: [1] };
			routeState.attachTo(ev);
			return ev.originRouteStates;
		};
		assert.deepStrictEqual(restored({ wholeOwnGeneration: 'g1', tailProven: 'g1' }), [
			[1, undefined, true, undefined, 'g1'],
			[1, undefined, false, undefined, 'g1', undefined, undefined, 'g1'],
		]);
		// no clean scan of the tail behind the anchor yet, or one that fell back: the copy proves nothing whole
		for (const fields of [{ wholeOwnGeneration: 'g1' }, { wholeOwnGeneration: 'g1', tailProven: false }, {}])
			assert.deepStrictEqual(restored(fields), [
				[1, undefined, true, undefined, 'g1'],
				[1, undefined, false, undefined, 'g1', undefined, undefined, false],
			]);
		// a copy that resumed with new tables, or over part of the tables, leaves the route partial and unmarked
		for (const fields of [{ resumedWithWidening: true }, { fullCoverage: false }])
			assert.deepStrictEqual(restored({ ...fields, wholeOwnGeneration: 'g1' }), [
				[1, undefined, true, undefined, 'g1'],
			]);
	});

	it('keeps a clearing whole-by-copy mark but drops a granting one when only safety marks are retained', () => {
		const granting = new PendingRouteState();
		granting.partialHistory(1, true, 'g1');
		granting.partialHistory(1, false, 'g1');
		granting.copiedWhole(1, 'g1');
		granting.retainOnlySafetyMarks();
		const ev = { remoteNodeIds: [1] };
		granting.attachTo(ev);
		assert.deepStrictEqual(ev.originRouteStates, [
			[1, undefined, true, undefined, 'g1'],
			[1, undefined, false, undefined, 'g1', undefined, undefined, undefined],
		]);
		const clearing = new PendingRouteState();
		clearing.partialHistory(1, true, 'g1');
		clearing.partialHistory(1, false, 'g1');
		clearing.copiedWhole(1, false);
		clearing.retainOnlySafetyMarks();
		const cleared = { remoteNodeIds: [1] };
		clearing.attachTo(cleared);
		assert.deepStrictEqual(cleared.originRouteStates, [
			[1, undefined, true, undefined, 'g1'],
			[1, undefined, false, undefined, 'g1', undefined, undefined, false],
		]);
	});

	it('restores a failed copiedWhole mark and keeps only a clearing one across an owner epoch change', async () => {
		const routeState = new PendingRouteState();
		routeState.copiedWhole(1, 'g1');
		const first = { remoteNodeIds: [1] };
		routeState.attachTo(first);
		await first.onCommit();
		first.onFailure(new Error('disk'));
		const retried = { remoteNodeIds: [1] };
		routeState.attachTo(retried);
		assert.deepStrictEqual(retried.originRouteStates, [
			[1, undefined, undefined, undefined, undefined, undefined, undefined, 'g1'],
		]);

		const epochState = new PendingRouteState();
		epochState.copiedWhole(1, 'g1');
		epochState.copiedWhole(2, false);
		const preEpoch = { remoteNodeIds: [1] };
		epochState.attachTo(preEpoch);
		epochState.retainOnlySafetyMarks();
		await preEpoch.onCommit();
		assert.deepStrictEqual(preEpoch.originRouteStates, [
			[2, undefined, undefined, undefined, undefined, undefined, undefined, false],
		]);
	});

	it('restoreCompletedCopyPass preserves pre-existing holes on origins whose partialHistory is cleared', () => {
		const routeState = new PendingRouteState();
		const partialMarked = new Map([
			[1, 'g1'],
			[2, 'g2'],
			[3, 'g3-new'],
		]);
		const pass = {
			passId: 4,
			startTime: T,
			resumed: false,
			resumedWithWidening: false,
			seqDurableAtCopyStart: true,
			completeReceived: true,
			finalized: true,
			restored: false,
			marksRoute: true,
			originGenerations: new Map([
				[1, 'g1'],
				[2, 'g2'],
				[3, 'g3-new'],
			]),
			holedOrigins: new Map([
				[1, 'g1'],
				[3, 'g3-old'],
			]),
		};
		assert.strictEqual(restoreCompletedCopyPass(pass, 4, partialMarked, routeState), true);
		const ev = { remoteNodeIds: [1] };
		routeState.attachTo(ev);
		assert.deepStrictEqual(ev.originRouteStates, [
			[1, undefined, false, true, 'g1'],
			[2, undefined, false, undefined, 'g2'],
			[3, undefined, false, undefined, 'g3-new'],
		]);

		const partialRouteState = new PendingRouteState();
		const partialRouteMarked = new Map([[1, 'g1']]);
		const partialPass = {
			passId: 5,
			startTime: T,
			resumed: false,
			resumedWithWidening: false,
			fullCoverage: false,
			seqDurableAtCopyStart: true,
			completeReceived: true,
			finalized: true,
			restored: false,
			marksRoute: true,
			originGenerations: new Map([[1, 'g1']]),
		};
		assert.strictEqual(restoreCompletedCopyPass(partialPass, 5, partialRouteMarked, partialRouteState), true);
		assert.strictEqual(partialPass.restored, true);
		assert.strictEqual(partialRouteMarked.size, 1);
		assert.strictEqual(partialRouteState.hasPending(), false);
	});

	it('a copy pass commits a logarithmic number of bounds for explicit versions above the copy start', () => {
		const copyStart = T;
		assert.strictEqual(copyBoundReservation(T - 5, copyStart), copyStart);
		const commitsFor = (versions) => {
			let reserved = copyStart;
			let commits = 0;
			for (const version of versions) {
				if (version > reserved) {
					reserved = copyBoundReservation(version, copyStart);
					commits++;
				}
			}
			return commits;
		};
		// 10,000 future-dated rows a minute and a second apart, in copy order
		const spaced = Array.from({ length: 10_000 }, (_, i) => copyStart + (i + 1) * 61_000);
		assert.ok(commitsFor(spaced) <= 14, `spaced series committed ${commitsFor(spaced)} bounds`);
		const dense = Array.from({ length: 10_000 }, (_, i) => copyStart + i);
		assert.ok(commitsFor(dense) <= 1);
	});

	it('a copy writes only its own [copyBound, peer] rows, reserving then settling to exact versions under a lock, and the database-wide bound suppresses floor-only resume and level-2 relay', async () => {
		const store = new Map();
		const keyOf = (k) => JSON.stringify([k[0]?.description ?? String(k[0]), ...k.slice(1)]);
		const parseKey = (s) => {
			const [symDesc, ...rest] = JSON.parse(s);
			return [Symbol.for(symDesc), ...rest];
		};
		const sharedBuffers = new Map();
		const rootStore = {
			getUserSharedBuffer(name, defaultBuffer) {
				if (!sharedBuffers.has(name)) sharedBuffers.set(name, defaultBuffer);
				return sharedBuffers.get(name);
			},
		};
		const locks = new Map();
		const dbisDB = {
			rootStore,
			getSync: (k) => store.get(keyOf(k)),
			put: async (k, v) => {
				store.set(keyOf(k), v);
			},
			putSync: (k, v) => {
				store.set(keyOf(k), v);
			},
			removeSync: (k) => store.delete(keyOf(k)),
			withLock(k, callback) {
				const previous = locks.get(keyOf(k)) ?? Promise.resolve();
				const run = previous.then(() => callback());
				locks.set(
					keyOf(k),
					run.catch(() => {})
				);
				return run;
			},
			getRange({ start }) {
				const prefix = start?.description ?? String(start);
				const out = [];
				for (const [k, v] of store.entries()) {
					const key = parseKey(k);
					if (key[0].description === prefix) out.push({ key, value: v });
				}
				return out;
			},
		};
		// core's writeCopyBounds reaches the store through the root and commits a non-RocksDB root in one transaction
		rootStore.dbisDb = dbisDB;
		rootStore.transactionAsync = async (work) => work();
		const seqRow2 = {
			seqId: T,
			nodes: [
				{
					id: 2,
					originLogKey: T + 1000,
					closedFloor: T + 600,
					relayable: true,
					originGeneration: 'g2',
					fullCoverage: true,
					certifiedFrom: T + 100,
				},
			],
		};
		store.set(keyOf([Symbol.for('seq'), 2]), seqRow2);
		const epochWord = () => Atomics.load(new Int32Array(sharedBuffers.get('origin-state-epoch')), 0);
		assert.strictEqual(await persistMergedCopyBounds(dbisDB, new Map([[2, T + 800]]), 1, rootStore), true);
		assert.strictEqual(await persistMergedCopyBounds(dbisDB, new Map([[1, T + 500]]), 3, rootStore), true);
		assert.strictEqual(epochWord(), 2, 'each committed advance bumps the origin-state epoch');
		assert.strictEqual(dbisDB.getSync([Symbol.for('seq'), 2]), seqRow2, 'no route row is written');
		// an unchanged bound still publishes the epoch, for a writer that committed and stopped before publishing
		assert.strictEqual(await persistMergedCopyBounds(dbisDB, new Map([[2, T + 700]]), 1, rootStore), false);
		assert.strictEqual(epochWord(), 3);
		await Promise.all([
			persistMergedCopyBounds(dbisDB, new Map([[2, T + 900]]), 1, rootStore),
			persistMergedCopyBounds(dbisDB, new Map([[3, T + 850]]), 1, rootStore),
		]);
		assert.deepStrictEqual(dbisDB.getSync([Symbol.for('copyBound'), 1, 'reserved', 0]), { 2: T + 900, 3: T + 850 });
		assert.deepStrictEqual(dbisDB.getSync([Symbol.for('copyBound'), 3, 'reserved', 0]), { 1: T + 500 });
		// another pass's reservation, which its settle drops, never counts as committed for this one
		await persistMergedCopyBounds(dbisDB, new Map([[2, T + 980]]), 1, rootStore, T + 7);
		assert.strictEqual(scanCopyBounds(dbisDB, 1, 0).committed.get(2), T + 900);
		assert.strictEqual(scanCopyBounds(dbisDB, 3, 0).committed.get(2), undefined);
		// a completed pass replaces only its own reservation with the exact versions it copied, in one commit
		assert.strictEqual(await settleCopyBounds(dbisDB, new Map([[2, T + 640]]), 1, rootStore), true);
		assert.deepStrictEqual(dbisDB.getSync([Symbol.for('copyBound'), 1]), { 2: T + 640 });
		assert.strictEqual(dbisDB.getSync([Symbol.for('copyBound'), 1, 'reserved', 0]), undefined);
		assert.deepStrictEqual(dbisDB.getSync([Symbol.for('copyBound'), 1, 'reserved', T + 7]), { 2: T + 980 });
		assert.strictEqual(scanCopyBounds(dbisDB, 3, 0).committed.get(2), T + 640);
		// a later attempt on the same anchor settles only its own row; the earlier attempt's, which may cover rows it
		// applied past its saved cursor, stays
		await persistMergedCopyBounds(dbisDB, new Map([[2, T + 990]]), 1, rootStore, `${T + 7}:retry`);
		assert.strictEqual(await settleCopyBounds(dbisDB, new Map([[2, T + 650]]), 1, rootStore, `${T + 7}:retry`), true);
		assert.strictEqual(dbisDB.getSync([Symbol.for('copyBound'), 1, 'reserved', `${T + 7}:retry`]), undefined);
		assert.deepStrictEqual(dbisDB.getSync([Symbol.for('copyBound'), 1, 'reserved', T + 7]), { 2: T + 980 });
		store.delete(keyOf([Symbol.for('copyBound'), 1, 'reserved', T + 7]));
		await persistMergedCopyBounds(dbisDB, new Map([[2, T + 900]]), 1, rootStore);
		const epochBeforeFailure = epochWord();
		const failingDbis = {
			...dbisDB,
			putSync: () => {
				throw new Error('simulated copy bound put failure');
			},
		};
		rootStore.dbisDb = failingDbis;
		try {
			await assert.rejects(
				() => persistMergedCopyBounds(failingDbis, new Map([[2, T + 990]]), 1, rootStore),
				/simulated copy bound put failure/
			);
		} finally {
			rootStore.dbisDb = dbisDB;
		}
		assert.strictEqual(epochWord(), epochBeforeFailure, 'the epoch moves only after a commit');
		// a malformed row is never rewritten from what parses, which would turn admission's refusal into a pass
		store.set(keyOf([Symbol.for('copyBound'), 5]), { 2: 'x' });
		await assert.rejects(
			() => persistMergedCopyBounds(dbisDB, new Map([[2, T + 995]]), 5, rootStore),
			(error) => error.statusCode === 410
		);
		assert.deepStrictEqual(dbisDB.getSync([Symbol.for('copyBound'), 5]), { 2: 'x' });
		// core's writer would merge past that row for another peer, and release a malformed reservation unread; neither
		// is allowed to hide the corruption admission refuses on
		const refused = (error) => error.statusCode === 410;
		await assert.rejects(() => persistMergedCopyBounds(dbisDB, new Map([[2, T + 996]]), 6, rootStore), refused);
		assert.strictEqual(dbisDB.getSync([Symbol.for('copyBound'), 6, 'reserved', 0]), undefined);
		store.delete(keyOf([Symbol.for('copyBound'), 5]));
		store.set(keyOf([Symbol.for('copyBound'), 6, 'reserved', 0]), { 2: 'x' });
		await assert.rejects(() => settleCopyBounds(dbisDB, new Map([[2, T + 997]]), 6, rootStore), refused);
		await assert.rejects(() => settleCopyBounds(dbisDB, new Map(), 6, rootStore), refused);
		assert.deepStrictEqual(dbisDB.getSync([Symbol.for('copyBound'), 6, 'reserved', 0]), { 2: 'x' });
		assert.strictEqual(dbisDB.getSync([Symbol.for('copyBound'), 6]), undefined);
		store.delete(keyOf([Symbol.for('copyBound'), 6, 'reserved', 0]));
		const loaded = mergePersistedCopyBounds(new Map(), dbisDB);
		assert.strictEqual(loaded.get(1), T + 500);
		assert.strictEqual(loaded.get(2), T + 900);
		// a malformed row is not read as no bound: the relay that reads it certifies nothing
		// a copy's fence commits with its reservation, rises with each pass and is never lowered by settling
		const fenceRow = () => dbisDB.getSync([Symbol.for('copyFence'), 7]);
		assert.strictEqual(
			await persistMergedCopyBounds(dbisDB, new Map([[2, T + 300]]), 7, rootStore, 'p7', T + 300),
			true
		);
		assert.deepStrictEqual(fenceRow(), { fence: T + 300 });
		assert.deepStrictEqual(dbisDB.getSync([Symbol.for('copyBound'), 7, 'reserved', 'p7']), { 2: T + 300 });
		assert.strictEqual(await settleCopyBounds(dbisDB, new Map([[2, T + 120]]), 7, rootStore, 'p7'), true);
		assert.deepStrictEqual(fenceRow(), { fence: T + 300 });
		assert.strictEqual(await persistMergedCopyBounds(dbisDB, new Map(), 7, rootStore, 'p8', T + 200), false);
		assert.deepStrictEqual(fenceRow(), { fence: T + 300 });
		assert.strictEqual(await persistMergedCopyBounds(dbisDB, new Map(), 7, rootStore, 'p9', T + 400), true);
		assert.deepStrictEqual(fenceRow(), { fence: T + 400 });
		store.set(keyOf([Symbol.for('copyFence'), 8]), { fence: 'x' });
		await assert.rejects(
			() => persistMergedCopyBounds(dbisDB, new Map(), 8, rootStore, 'p', T + 500),
			(error) => error.statusCode === 410
		);
		store.delete(keyOf([Symbol.for('copyFence'), 8]));
		for (const key of [
			[Symbol.for('copyFence'), 7],
			[Symbol.for('copyBound'), 7],
		])
			store.delete(keyOf(key));

		const corrupt = { ...dbisDB, getRange: () => [{ key: [Symbol.for('copyBound'), 4], value: { 2: 'x' } }] };
		assert.throws(
			() => mergePersistedCopyBounds(new Map(), corrupt),
			(error) => error.statusCode === 410
		);

		const seqRows = new Map([[1, { seqId: T, nodes: [{ ...seqRow2.nodes[0] }] }]]);
		const certified = [];
		const vector = buildOriginCursorVector(
			seqRows,
			1,
			nameForId,
			isMember,
			true,
			undefined,
			(id, start) => certified.push([id, start]),
			loaded
		);
		assert.deepStrictEqual(vector, { relayed: cursorBelowFloor(T + 600) });
		assert.deepStrictEqual(certified, []);
		const relayed = collectRelayableCertificates(
			new Map([[2, seqRow2]]),
			['relayed'],
			nameToId,
			() => 2,
			() => T + 200,
			loaded
		);
		assert.deepStrictEqual(relayed.get('relayed'), { floor: T + 600 });
	});

	it("PendingRouteState carries a coverage restore as the mark's sixth element and a level-1 floor clear as a revocation naming no generation", () => {
		const routeState = new PendingRouteState(() => {});
		routeState.fullCoverage(1, 'g1');
		routeState.revoke(2, undefined);
		const event = { remoteNodeIds: [1] };
		routeState.takeInto(event);
		assert.deepStrictEqual(event.originRouteStates, [[1, undefined, undefined, undefined, 'g1', true]]);
		assert.deepStrictEqual(event.originFloorRevocations, [[2, undefined]]);
		// a cleared level-1 floor is never checked for a sticky revocation, and a later certificate may floor it again
		assert.strictEqual(
			routeState.verifyPersisted(() => [{ id: 2, closedFloor: T + 5 }], event),
			true
		);
		assert.strictEqual(routeState.hasPending(), false);
		// a closed connection keeps only safety marks: a coverage restore belongs to the copy that earned it
		routeState.fullCoverage(1, 'g1');
		routeState.retainOnlySafetyMarks();
		assert.strictEqual(routeState.hasPending(), false);
	});

	it('PendingRouteState verifies each batch against the row its own event wrote, and keeps every batch when a read throws', () => {
		const routeState = new PendingRouteState(() => {});
		routeState.partialHistory(5, true);
		const toRoute2 = { remoteNodeIds: [2] };
		routeState.takeInto(toRoute2);
		routeState.hole(6);
		const toRoute3 = { remoteNodeIds: [3, 9] };
		routeState.takeInto(toRoute3);
		const rows = {
			1: [{ id: 5, partialHistory: false }],
			2: [{ id: 5, partialHistory: true }],
			3: [{ id: 6, hole: true }],
		};
		const read = [];
		const nodesFor = (event) => {
			read.push(event.remoteNodeIds[0]);
			return rows[event.remoteNodeIds[0]];
		};
		assert.throws(() =>
			routeState.verifyPersisted(() => {
				throw new Error('store closing');
			})
		);
		assert.strictEqual(routeState.hasUnverifiedBatches(), true, 'a failed read consumes no batch');
		assert.strictEqual(routeState.verifyPersisted(nodesFor), true);
		assert.deepStrictEqual(read, [2, 3], 'never the socket peer row 1');
		assert.strictEqual(routeState.hasPending(), false);
		assert.strictEqual(routeState.hasUnverifiedBatches(), false);
	});

	it('PendingRouteState verifyPersisted restores settled safety marks and revocations if the [seq, peer] write did not persist them', () => {
		const settledEvents = [];
		const routeState = new PendingRouteState((ev) => settledEvents.push(ev));
		routeState.partialHistory(1, true, 'g1');
		routeState.hole(2, 'g2');
		routeState.revoke(3, 'g3');
		routeState.certifiedFrom(4, 100, 'g4');
		const event = { remoteNodeIds: [1] };
		routeState.takeInto(event);
		assert.strictEqual(routeState.hasPending(), false);
		assert.strictEqual(settledEvents.length, 1);
		assert.strictEqual(routeState.hasUnverifiedBatches(), true);

		const unpersistedNodes = [
			{ id: 1, originGeneration: 'g1' },
			{ id: 2, originGeneration: 'g2' },
			{ id: 3, originGeneration: 'g3' },
			{ id: 4, originGeneration: 'g4' },
		];
		assert.strictEqual(
			routeState.verifyPersisted(() => unpersistedNodes, event),
			false
		);
		assert.strictEqual(routeState.hasPending(), true);
		assert.strictEqual(routeState.hasPendingPartialHistory(1), true);
		assert.strictEqual(routeState.hasPendingRevocation(3), true);

		// the certification is retried with them: it was earned on this request, which no new one has replaced
		const retryEvent = { remoteNodeIds: [1] };
		routeState.takeInto(retryEvent);
		assert.deepStrictEqual(retryEvent.originRouteStates, [
			[1, undefined, true, undefined, 'g1'],
			[2, undefined, undefined, true, 'g2'],
			[4, 100, undefined, undefined, 'g4'],
		]);
		assert.deepStrictEqual(retryEvent.originFloorRevocations, [[3, 'g3']]);

		const persistedNodes = [
			{ id: 1, originGeneration: 'g1', partialHistory: true },
			{ id: 2, originGeneration: 'g2', hole: true },
			{ id: 3, originGeneration: 'g3', floorRevoked: true },
			{ id: 4, originGeneration: 'g4', certifiedFrom: 100 },
		];
		assert.strictEqual(
			routeState.verifyPersisted(() => persistedNodes, retryEvent),
			true
		);
		assert.strictEqual(routeState.hasPending(), false);

		// A pure certifiedFrom clear (partialHistory(true) + partialHistory(false)) whose [seq, peer] write did not
		// clear certifiedFrom restores a two-step clear + restore, and a clear followed by a new certifiedFrom(200)
		// verifies against certifiedFrom: 200 without looping.
		routeState.partialHistory(1, true, 'g1');
		routeState.partialHistory(1, false, 'g1');
		const clearEvent = { remoteNodeIds: [1] };
		routeState.takeInto(clearEvent);
		assert.strictEqual(
			routeState.verifyPersisted(
				() => [{ id: 1, originGeneration: 'g1', partialHistory: false, certifiedFrom: 100 }],
				clearEvent
			),
			false
		);
		const retryClearEvent = { remoteNodeIds: [1] };
		routeState.takeInto(retryClearEvent);
		assert.deepStrictEqual(retryClearEvent.originRouteStates, [
			[1, undefined, true, undefined, 'g1'],
			[1, undefined, false, undefined, 'g1'],
		]);
		assert.strictEqual(
			routeState.verifyPersisted(() => [{ id: 1, originGeneration: 'g1', partialHistory: false }], retryClearEvent),
			true
		);

		routeState.partialHistory(1, true, 'g1');
		routeState.partialHistory(1, false, 'g1');
		routeState.certifiedFrom(1, 200, 'g1');
		const recertEvent = { remoteNodeIds: [1] };
		routeState.takeInto(recertEvent);
		assert.strictEqual(
			routeState.verifyPersisted(
				() => [{ id: 1, originGeneration: 'g1', partialHistory: false, certifiedFrom: 200 }],
				recertEvent
			),
			true
		);
		assert.strictEqual(routeState.hasUnverifiedBatches(), false);

		// When a copyBound void clears certifiedFrom between settle and read-back, verifyPersisted accepts
		// certifiedFrom === undefined without re-queuing the positive S.
		routeState.partialHistory(1, true, 'g1');
		routeState.partialHistory(1, false, 'g1');
		routeState.certifiedFrom(1, 200, 'g1');
		const voidedEvent = { remoteNodeIds: [1] };
		routeState.takeInto(voidedEvent);
		assert.strictEqual(
			routeState.verifyPersisted(() => [{ id: 1, originGeneration: 'g1', partialHistory: false }], voidedEvent),
			true
		);
		assert.strictEqual(routeState.hasUnverifiedBatches(), false);
		assert.strictEqual(routeState.hasPending(), false);
	});

	it('PendingRouteState verifyPersisted still catches a lost certificate clear after a later plain partialHistory settles', async () => {
		const routeState = new PendingRouteState(() => {});
		const commit = async (build) => {
			build();
			const event = { remoteNodeIds: [1] };
			routeState.attachTo(event);
			await event.onCommit();
			return event;
		};
		// batch 1 clears certifiedFrom (partialHistory: true) but core never persists it; batch 2 settles a plain false
		const lostClear = await commit(() => routeState.partialHistory(1, true, 'g1'));
		await commit(() => routeState.partialHistory(1, false, 'g1'));

		// batch 1's row still holds the certifiedFrom the lost mark was meant to void
		assert.strictEqual(
			routeState.verifyPersisted(
				() => [{ id: 1, originGeneration: 'g1', partialHistory: false, certifiedFrom: 50 }],
				lostClear
			),
			false
		);
		// the retry goes out through the commit callback's filter: the clear, then the later value
		assert.strictEqual(routeState.hasPending(), true);
		const retryEvent = { remoteNodeIds: [1] };
		routeState.attachTo(retryEvent);
		await retryEvent.onCommit();
		assert.deepStrictEqual(retryEvent.originRouteStates, [
			[1, undefined, true, undefined, 'g1'],
			[1, undefined, false, undefined, 'g1'],
		]);
		assert.strictEqual(
			routeState.verifyPersisted(() => [{ id: 1, originGeneration: 'g1', partialHistory: false }], retryEvent),
			true
		);
		assert.strictEqual(routeState.hasPending(), false);

		// every origin of a failed batch is judged: a later origin's lost clear is re-sent past an earlier one's failure
		const multi = new PendingRouteState(() => {});
		const multiCommit = async (build) => {
			build();
			const event = { remoteNodeIds: [1] };
			multi.attachTo(event);
			await event.onCommit();
			return event;
		};
		multi.hole(1, 'g1');
		multi.partialHistory(2, true, 'g2');
		const multiLost = await multiCommit(() => {});
		await multiCommit(() => multi.partialHistory(2, false, 'g2'));
		assert.strictEqual(
			multi.verifyPersisted(
				() => [
					{ id: 1, originGeneration: 'g1' },
					{ id: 2, originGeneration: 'g2', partialHistory: false, certifiedFrom: 70 },
				],
				multiLost
			),
			false
		);
		const multiRetry = {};
		multi.takeInto(multiRetry);
		assert.deepStrictEqual(
			multiRetry.originRouteStates.filter((mark) => mark[0] === 2),
			[
				[2, undefined, true, undefined, 'g2'],
				[2, undefined, false, undefined, 'g2'],
			]
		);

		// a write that failed outright persisted no clear either
		const failing = new PendingRouteState(() => {});
		failing.partialHistory(1, true, 'g1');
		const failed = { remoteNodeIds: [1] };
		failing.attachTo(failed);
		await failed.onCommit();
		failing.partialHistory(1, false, 'g1');
		const later = { remoteNodeIds: [1] };
		failing.attachTo(later);
		await later.onCommit();
		failed.onFailure(new Error('failed'), 1);
		const afterFailure = {};
		failing.takeInto(afterFailure);
		assert.deepStrictEqual(afterFailure.originRouteStates, [
			[1, undefined, true, undefined, 'g1'],
			[1, undefined, false, undefined, 'g1'],
		]);

		// an older failed batch leaves the newest settled value alone: false, true, false, then the first two fail
		const chain = new PendingRouteState(() => {});
		const chainEvents = [];
		for (const value of [false, true, false]) {
			chain.partialHistory(1, value, 'g1');
			const event = { remoteNodeIds: [1] };
			chain.attachTo(event);
			await event.onCommit();
			chainEvents.push(event);
		}
		chainEvents[0].onFailure(new Error('failed'), 1);
		chainEvents[1].onFailure(new Error('failed'), 1);
		const chainRetry = {};
		chain.takeInto(chainRetry);
		assert.deepStrictEqual(
			chainRetry.originRouteStates.map((mark) => mark[2]),
			[true, false]
		);

		// a later settled clear covers an earlier one, so it is not checked or re-sent under it
		const laterClearState = new PendingRouteState(() => {});
		laterClearState.partialHistory(1, true, 'g1');
		const earlierClear = { remoteNodeIds: [1] };
		laterClearState.takeInto(earlierClear);
		laterClearState.partialHistory(1, true, 'g1');
		laterClearState.takeInto({ remoteNodeIds: [1] });
		assert.strictEqual(
			laterClearState.verifyPersisted(
				() => [{ id: 1, originGeneration: 'g1', partialHistory: true, certifiedFrom: 50 }],
				earlierClear
			),
			true
		);

		// a clear that did land verifies, and a later plain value does not make it fail
		const persistedState = new PendingRouteState(() => {});
		persistedState.partialHistory(1, true, 'g1');
		const landedClear = { remoteNodeIds: [1] };
		persistedState.takeInto(landedClear);
		persistedState.partialHistory(1, false, 'g1');
		persistedState.takeInto({ remoteNodeIds: [1] });
		assert.strictEqual(
			persistedState.verifyPersisted(() => [{ id: 1, originGeneration: 'g1', partialHistory: false }], landedClear),
			true
		);
	});

	it('buildOriginCursorVector never uses floor-only resume for removed origins seeded from another row or unnamed node ids', () => {
		const seqRows = new Map([
			[
				1,
				{
					seqId: T,
					nodes: [
						{ id: 1, originLogKey: T + 100, closedFloor: T + 10, originGeneration: 'g1', fullCoverage: true },
						{ id: 2, originLogKey: T + 200, closedFloor: T + 20, originGeneration: 'g2', fullCoverage: true },
						{ id: 99, originLogKey: T + 900, closedFloor: T + 90, originGeneration: 'g99', fullCoverage: true },
					],
				},
			],
			[
				3,
				{
					seqId: T + 50,
					nodes: [{ id: 3, originLogKey: T + 300, closedFloor: T + 30, originGeneration: 'g3', fullCoverage: true }],
				},
			],
		]);
		const reported = [];
		const vector = buildOriginCursorVector(
			seqRows,
			1,
			nameForId,
			(name) => name === 'peer',
			true,
			undefined,
			(id, start, generation) => reported.push([id, start, generation])
		);
		assert.deepStrictEqual(vector, {
			peer: cursorBelowFloor(T + 10),
			relayed: cursorBelowFloor(T + 20),
			// a removed origin keeps its position: its floor stops advancing once it leaves
			other: T + 300,
		});
		assert.deepStrictEqual(reported, [
			[1, cursorBelowFloor(T + 10), 'g1'],
			[2, cursorBelowFloor(T + 20), 'g2'],
		]);
	});
});
