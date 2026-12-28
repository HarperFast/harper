/**
 * The per-origin cursor vector (harper-pro#989, W4 harper-pro#434): what a subscriber sends, how a sender turns it
 * into per-origin starts, and the subscription predicate that bounds an unlisted origin by its start.
 */
import assert from 'node:assert';
import {
	ORIGIN_CURSOR_OVERLAP_MS,
	anchorsWithoutFailedLogs,
	applyRelayedAnchorFloors,
	buildOriginCursorVector,
	collectRelayedLogAnchors,
	collectSeqRows,
	matchesSubscriptionPosition,
	parseOriginKeyMap,
	rangeBoundaryFailure,
	resolveOriginFloors,
} from '#src/pro/replication/replicationConnection';

const SEQ = Symbol.for('seq');
const T = 1_790_000_000_000;
const names = new Map([
	[0, 'self'],
	[1, 'peer'],
	[2, 'relayed'],
	[3, 'removed'],
	[4, 'member'],
]);
const nameForId = (id) => names.get(id);

describe('buildOriginCursorVector', () => {
	const isMember = (name) => name !== 'removed';
	it('does not send a foreign-origin position or floor learned from an inadmissible source', () => {
		const rows = new Map([
			[
				1,
				{
					seqId: T,
					nodes: [
						{ id: 1, originLogKey: T - 1 },
						{ id: 2, originLogKey: T + 1000, closedFloor: T + 2000 },
					],
				},
			],
		]);
		const directOnly = (source, origin) => source === origin;
		assert.deepStrictEqual(buildOriginCursorVector(rows, 1, nameForId, isMember, true, directOnly), { peer: T - 1 });
	});

	it("sends the peer row's origin cursors, and never another peer's", () => {
		const rows = new Map([
			[
				1,
				{
					seqId: T,
					nodes: [
						{ id: 1, originLogKey: T - 1 },
						{ id: 2, originLogKey: T - 2 },
					],
				},
			],
			[4, { seqId: T, nodes: [{ id: 2, originLogKey: T + 1000 }] }],
		]);
		assert.deepStrictEqual(buildOriginCursorVector(rows, 1, nameForId, isMember), { peer: T - 1, relayed: T - 2 });
	});

	it('leaves out this node by its stored id, and sends the origin that holds id 0', () => {
		// a node that joined from a copy of `self`'s database: `self` is the peer at id 0, this node is id 4
		const rows = new Map([
			[
				0,
				{
					seqId: T,
					nodes: [
						{ id: 0, originLogKey: T - 1 },
						{ id: 2, originLogKey: T - 2 },
						{ id: 4, originLogKey: T - 3 },
					],
				},
			],
			[4, { seqId: T, nodes: [{ id: 4, originLogKey: T - 4 }] }],
		]);
		const vector = buildOriginCursorVector(rows, 0, nameForId, isMember, false, undefined, undefined, undefined, 4);
		assert.deepStrictEqual(vector, { self: T - 1, relayed: T - 2 });
	});

	it("seeds a removed origin from its own connection's row: its own-origin cursor, else seqId", () => {
		const withOwnCursor = new Map([
			[1, { seqId: T, nodes: [] }],
			[3, { seqId: T + 5000, nodes: [{ id: 3, originLogKey: T - 300 }] }],
		]);
		assert.deepStrictEqual(buildOriginCursorVector(withOwnCursor, 1, nameForId, isMember), { removed: T - 300 });
		// a row written before origin cursors existed
		const legacy = new Map([
			[1, { seqId: T, nodes: [] }],
			[3, { seqId: T - 400 }],
		]);
		assert.deepStrictEqual(buildOriginCursorVector(legacy, 1, nameForId, isMember), { removed: T - 400 });
	});

	it('does not seed a current member from its direct row, and prefers the peer row over seeding', () => {
		const rows = new Map([
			[1, { seqId: T, nodes: [{ id: 3, originLogKey: T - 10 }] }],
			[3, { seqId: T + 9000 }],
			[4, { seqId: T + 9000 }],
		]);
		assert.deepStrictEqual(buildOriginCursorVector(rows, 1, nameForId, isMember), { removed: T - 10 });
	});

	it('skips this node, unnamed ids, and malformed rows or entries', () => {
		const rows = new Map([
			[
				1,
				{
					seqId: T,
					nodes: [null, 'x', { id: 0, originLogKey: T }, { id: 9, originLogKey: T }, { id: 2, originLogKey: 'T' }],
				},
			],
			[0, { seqId: T }],
			[3, { seqId: 1, nodes: 'not-an-array' }],
		]);
		assert.deepStrictEqual(buildOriginCursorVector(rows, 1, nameForId, isMember), {});
	});
});

describe('collectSeqRows', () => {
	it('keys rows by id and skips a row that does not decode', () => {
		const rows = collectSeqRows([
			{ key: [SEQ, 1], value: { seqId: T } },
			{
				key: [SEQ, 2],
				get value() {
					throw new Error('Data read, but end of buffer not reached');
				},
			},
			{ key: [SEQ, 3], value: null },
		]);
		assert.deepStrictEqual([...rows.keys()], [1]);
	});
});

describe('resolveOriginFloors', () => {
	const nameToId = { relayed: 2, removed: 3 };

	it('starts each origin the overlap window below its cursor', () => {
		assert.deepStrictEqual(
			resolveOriginFloors({ relayed: T, removed: T - 5 }, nameToId),
			new Map([
				['relayed', T - ORIGIN_CURSOR_OVERLAP_MS],
				['removed', T - 5 - ORIGIN_CURSOR_OVERLAP_MS],
			])
		);
	});

	it('ignores unknown origins, inherited names, malformed values and malformed maps', () => {
		assert.deepStrictEqual(
			resolveOriginFloors({ unknown: T, constructor: T, toString: T, relayed: 'soon', removed: -1 }, nameToId),
			new Map()
		);
		for (const vector of [undefined, null, 'x', [T], 42]) {
			assert.deepStrictEqual(resolveOriginFloors(vector, nameToId), new Map(), String(vector));
		}
	});

	it('gives no start when the overlap reaches below the first key', () => {
		assert.deepStrictEqual(resolveOriginFloors({ relayed: ORIGIN_CURSOR_OVERLAP_MS }, nameToId), new Map());
	});
});

describe('parseOriginKeyMap', () => {
	it('keeps only own entries with a valid log key', () => {
		const parsed = parseOriginKeyMap(JSON.parse(`{"__proto__": ${T}, "a": ${T}, "b": null}`));
		assert.deepStrictEqual([...parsed.keys()].sort(), ['__proto__', 'a']);
	});
});

describe('matchesSubscriptionPosition', () => {
	it('bounds an unlisted origin by its start only when it has one', () => {
		assert.strictEqual(matchesSubscriptionPosition(undefined, true, undefined, 5), true);
		assert.strictEqual(matchesSubscriptionPosition(undefined, true, T, T), false);
		assert.strictEqual(matchesSubscriptionPosition(undefined, true, T, T + 1), true);
	});

	it('keeps the listed, excluded and single-log behavior', () => {
		assert.strictEqual(matchesSubscriptionPosition(undefined, false, undefined, T), false);
		assert.strictEqual(matchesSubscriptionPosition(false, true, undefined, T), false);
		assert.strictEqual(matchesSubscriptionPosition({ startTime: T }, true, undefined, T), false);
		assert.strictEqual(matchesSubscriptionPosition({ startTime: T }, true, undefined, T + 1), true);
		assert.strictEqual(matchesSubscriptionPosition({ startTime: T, endTime: T + 2 }, true, undefined, T + 2), false);
	});
});

// Logs as arrays of keys in append order; a range yields keys at or above `start`, or from the exact key on.
function fakeAuditStore(logs) {
	return {
		logByName: new Map(Object.keys(logs).map((name) => [name, {}])),
		loadLogs() {},
		getRange({ start = 0, exactStart, log }) {
			const keys = logs[log] ?? [];
			const from = exactStart ? keys.indexOf(start) : 0;
			if (from < 0) return [];
			return keys
				.slice(from)
				.filter((key) => exactStart || key >= start)
				.map((txnLogKey) => ({ txnLogKey }));
		},
	};
}

describe('collectRelayedLogAnchors', () => {
	it("anchors each relayed log at its last committed key, skipping the sender's own, the skipped and empty logs", () => {
		const store = fakeAuditStore({ local: [T], removed: [T - 30, T - 20, T - 10], excluded: [T], empty: [] });
		assert.deepStrictEqual(collectRelayedLogAnchors(store, new Set(['excluded'])), new Map([['removed', T - 10]]));
	});
});

describe('rangeBoundaryFailure', () => {
	// a range that records its failures on the first pull, as core's aggregate does
	const probeStore = (failures) => ({
		getRange() {
			const probe = {
				[Symbol.iterator]: () => ({
					next() {
						Object.assign(probe, failures);
						return { done: true };
					},
				}),
			};
			return probe;
		},
	});

	it('names only the logs whose boundary failed', () => {
		const failure = rangeBoundaryFailure(
			probeStore({ exactStartFailures: new Map([['relayed', 'missing']]), failedLogs: new Set(['broken']) }),
			{}
		);
		assert.deepStrictEqual(failure, new Set(['relayed', 'broken']));
	});

	it('reports no failure for a boundary that formed, and a whole-range failure for a corrupt frame or a throw', () => {
		assert.strictEqual(
			rangeBoundaryFailure(probeStore({ exactStartFailures: new Map(), failedLogs: new Set() }), {}),
			false
		);
		assert.strictEqual(rangeBoundaryFailure(probeStore({ corruptFrameStop: { breaks: 1 } }), {}), true);
		const error = new Error('closed');
		assert.strictEqual(
			rangeBoundaryFailure(
				{
					getRange() {
						throw error;
					},
				},
				{}
			),
			error
		);
	});
});

describe('anchorsWithoutFailedLogs', () => {
	const anchors = new Map([
		['relayed', T - 10],
		['removed', T - 20],
	]);

	it('keeps every anchor the failure did not name', () => {
		assert.deepStrictEqual(anchorsWithoutFailedLogs(anchors, new Set(['removed'])), new Map([['relayed', T - 10]]));
	});

	it('leaves nothing narrower to probe when the failure named no anchor, every anchor, or no log', () => {
		assert.strictEqual(anchorsWithoutFailedLogs(anchors, new Set(['local'])), undefined);
		assert.strictEqual(anchorsWithoutFailedLogs(anchors, new Set(['relayed', 'removed'])), undefined);
		assert.strictEqual(anchorsWithoutFailedLogs(anchors, true), undefined);
		assert.strictEqual(anchorsWithoutFailedLogs(anchors, new Error('closed')), undefined);
	});
});

describe('applyRelayedAnchorFloors', () => {
	const nameToId = { relayed: 2, removed: 3, prior: 4 };

	it('returns undefined maps when neither originFloors nor relayedAnchors has entries', () => {
		assert.deepStrictEqual(applyRelayedAnchorFloors(undefined, undefined, undefined, nameToId), {
			originFloors: undefined,
			originFloorById: undefined,
		});
		assert.deepStrictEqual(applyRelayedAnchorFloors(new Map(), new Map(), new Map(), nameToId), {
			originFloors: undefined,
			originFloorById: undefined,
		});
	});

	it('records overlap floors in originFloors for all relayed anchors while omitting resumed logs from originFloorById', () => {
		const relayedAnchors = new Map([
			['relayed', T - 10],
			['removed', T - 20],
		]);
		assert.deepStrictEqual(applyRelayedAnchorFloors(undefined, relayedAnchors, relayedAnchors, nameToId), {
			originFloors: new Map([
				['relayed', T - 10 - ORIGIN_CURSOR_OVERLAP_MS],
				['removed', T - 20 - ORIGIN_CURSOR_OVERLAP_MS],
			]),
			originFloorById: undefined,
		});
	});

	it('populates originFloorById only for logs not in exactAnchors, and preserves higher existing floors', () => {
		const originFloors = new Map([
			['relayed', T - 5],
			['prior', T - 30],
		]);
		const relayedAnchors = new Map([
			['relayed', T - 10],
			['removed', T - 20],
		]);
		const exactAnchors = new Map([['relayed', T - 10]]);
		const expectedFloorById = [];
		expectedFloorById[3] = T - 20 - ORIGIN_CURSOR_OVERLAP_MS;
		expectedFloorById[4] = T - 30;
		assert.deepStrictEqual(applyRelayedAnchorFloors(originFloors, relayedAnchors, exactAnchors, nameToId), {
			originFloors: new Map([
				['relayed', T - 5],
				['prior', T - 30],
				['removed', T - 20 - ORIGIN_CURSOR_OVERLAP_MS],
			]),
			originFloorById: expectedFloorById,
		});
	});

	it('restores originFloorById for every floor in originFloors when the boundary range falls back mid-tail', () => {
		const originFloors = new Map([
			['relayed', T - 10 - ORIGIN_CURSOR_OVERLAP_MS],
			['removed', T - 20 - ORIGIN_CURSOR_OVERLAP_MS],
		]);
		const expectedFloorById = [];
		expectedFloorById[2] = T - 10 - ORIGIN_CURSOR_OVERLAP_MS;
		expectedFloorById[3] = T - 20 - ORIGIN_CURSOR_OVERLAP_MS;
		assert.deepStrictEqual(applyRelayedAnchorFloors(originFloors, undefined, undefined, nameToId), {
			originFloors,
			originFloorById: expectedFloorById,
		});
	});
});
