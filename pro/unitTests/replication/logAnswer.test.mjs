import assert from 'node:assert';
import { logAnswerRefusal } from '#src/pro/replication/replicationConnection';

describe('Answering a request with no position from the log of a snapshot-born node', () => {
	const answerable = (overrides) => ({
		thisNodeName: 'born',
		requesterName: 'requester',
		requesterHistoryIntact: true,
		joined: { source: 'leader', node: 'born', sourceId: 0, ownNodeId: 3, floor: 1_700_000_000_000 },
		ownLogWhole: true,
		recordsCopyBounds: true,
		ownRowsCopiedIn: false,
		heldOrigins: ['local', 'born', 'leader', 'member'],
		excluded: ['leader', 'member'],
		originCursors: undefined,
		wholeOrigins: {},
		generationsHeld: (name) => new Set(name === 'removed' ? ['gr'] : []),
		copiedThrough: () => undefined,
		plainRequest: true,
		peerRecordsPosition: true,
		peerAppliesLogAnswer: true,
		...overrides,
	});

	it('owes no copy when every other origin reaches the requester directly', () => {
		assert.strictEqual(logAnswerRefusal(answerable()), undefined);
	});
	it('leaves out the requester’s own writes when its database is the one this node recorded', () => {
		const state = answerable({ heldOrigins: ['local', 'leader', 'requester'], excluded: ['requester', 'leader'] });
		assert.strictEqual(logAnswerRefusal(state), undefined);
	});
	it('owes no copy for an origin the requester holds whole and sent its own cursor for', () => {
		const state = answerable({
			heldOrigins: ['local', 'leader', 'member', 'removed'],
			originCursors: new Map([['removed', 4]]),
			wholeOrigins: { removed: [5, 'gr'] },
		});
		assert.strictEqual(logAnswerRefusal(state), undefined);
	});
	it('owes no copy for an origin whose copied rows all lie below the requester’s whole floor', () => {
		const state = answerable({
			heldOrigins: ['local', 'leader', 'member', 'removed'],
			originCursors: new Map([['removed', 4]]),
			wholeOrigins: { removed: [5, 'gr'] },
			copiedThrough: (name) => (name === 'removed' ? 4 : undefined),
		});
		assert.strictEqual(logAnswerRefusal(state), undefined);
	});
	it('owes no copy of the requester’s own writes', () => {
		assert.strictEqual(logAnswerRefusal(answerable({ heldOrigins: ['local', 'leader', 'requester'] })), undefined);
	});
	for (const [label, overrides, pattern] of [
		['a node that did not join from a snapshot', { joined: undefined }, /did not join from a snapshot/],
		[
			'a join stamp carried over from the source’s own join',
			{ joined: { source: 'older', node: 'leader', sourceId: 0, ownNodeId: 1, floor: 5 } },
			/did not join from a snapshot/,
		],
		[
			'a stamp with no floor',
			{ joined: { source: 'leader', node: 'born', sourceId: 0, ownNodeId: 3, floor: 0 } },
			/did not join from a snapshot/,
		],
		['a log not proven whole in this process', { ownLogWhole: false }, /not proven/],
		['a node that records no copy bounds', { recordsCopyBounds: false }, /arrived by copy/],
		['a copy that carried this node’s own rows in', { ownRowsCopiedIn: true }, /arrived by copy/],
		['a requester with no exclusion list', { excluded: undefined }, /excludes no origin/],
		['an origin the requester neither excludes nor has a cursor for', { excluded: ['leader'] }, /member/],
		[
			'a removed origin the requester never received from',
			{ heldOrigins: ['local', 'leader', 'member', 'removed'] },
			/no other route to removed/,
		],
		[
			'a requester whose cursor for a removed origin is not in a whole history',
			{ heldOrigins: ['local', 'leader', 'member', 'removed'], originCursors: new Map([['removed', 5]]) },
			/does not hold the whole history of removed/,
		],
		[
			'a requester cursor past the history it holds whole of a removed origin',
			{
				heldOrigins: ['local', 'leader', 'member', 'removed'],
				originCursors: new Map([['removed', 9]]),
				wholeOrigins: { removed: [5, 'gr'] },
			},
			/cursor for removed is not below/,
		],
		[
			'a requester cursor at the floor of the history it holds whole, which would skip the entry at that key',
			{
				heldOrigins: ['local', 'leader', 'member', 'removed'],
				originCursors: new Map([['removed', 5]]),
				wholeOrigins: { removed: [5, 'gr'] },
			},
			/cursor for removed is not below/,
		],
		[
			'a whole claim with no generation',
			{
				heldOrigins: ['local', 'leader', 'member', 'removed'],
				originCursors: new Map([['removed', 4]]),
				wholeOrigins: { removed: 5 },
			},
			/does not hold the whole history of removed/,
		],
		[
			'a requester that holds another incarnation of a removed origin whole',
			{
				heldOrigins: ['local', 'leader', 'member', 'removed'],
				originCursors: new Map([['removed', 4]]),
				wholeOrigins: { removed: [5, 'g-earlier'] },
			},
			/another generation of removed/,
		],
		[
			'a removed origin this node holds rows of two generations of',
			{
				heldOrigins: ['local', 'leader', 'member', 'removed'],
				originCursors: new Map([['removed', 4]]),
				wholeOrigins: { removed: [5, 'gr'] },
				generationsHeld: () => new Set(['gr', 'g-earlier']),
			},
			/more than one generation of removed/,
		],
		[
			'a removed origin this node holds rows of by copy at the requester’s whole floor',
			{
				heldOrigins: ['local', 'leader', 'member', 'removed'],
				originCursors: new Map([['removed', 4]]),
				wholeOrigins: { removed: [5, 'gr'] },
				copiedThrough: (name) => (name === 'removed' ? 5 : undefined),
			},
			/by copy that the requester's whole history does not reach/,
		],
		[
			'a removed origin whose generation this node cannot name',
			{
				heldOrigins: ['local', 'leader', 'member', 'removed'],
				originCursors: new Map([['removed', 4]]),
				wholeOrigins: { removed: [5, 'gr'] },
				generationsHeld: () => new Set(),
			},
			/cannot name the generation of removed/,
		],
		[
			'the requester’s own writes when its database is not the one this node recorded, though it excludes itself',
			{
				heldOrigins: ['local', 'leader', 'requester'],
				excluded: ['requester', 'leader', 'member'],
				requesterHistoryIntact: false,
			},
			/lost writes of its own/,
		],
		['a request for more than the own log', { plainRequest: false }, /more than this node's own log/],
		['a peer that cannot take a position', { peerRecordsPosition: false }, /cannot record a position/],
		['a peer on a build that ignores a log answer', { peerAppliesLogAnswer: false }, /does not apply a log answer/],
	]) {
		it(`owes the copy to ${label}`, () => {
			assert.match(logAnswerRefusal(answerable(overrides)), pattern);
		});
	}
});
