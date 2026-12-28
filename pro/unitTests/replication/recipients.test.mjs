/**
 * The rule that decides which peers this node sends a database to. A confirmation count, `remove_node`'s drain,
 * acknowledgment tracking and the send gate all rely on it, so a peer it adds wrongly turns a 400 into a timeout,
 * and one it misses lets a removal finish without that peer's receipt.
 */
import { expect } from 'chai';
import { getNodeURL } from '#src/pro/replication/knownNodes';
import { mergePeers, routeAuthorizesSend, rowAuthorizesSend, sendsDatabaseTo } from '#src/pro/replication/recipients';

const SELF = 'self';
const DB = 'data';
const sends = (peer, selfReplicates = true, database = DB) =>
	sendsDatabaseTo({ name: 'peer', ...peer }, selfReplicates, SELF, database);

describe('sendsDatabaseTo', () => {
	it('sends to a fully replicating peer, by row or by route', () => {
		expect(sends({ row: { replicates: true } })).to.equal(true);
		expect(sends({ route: { replicates: true } })).to.equal(true);
		expect(sends({ row: { replicates: true } }, undefined)).to.equal(true);
	});

	it('does not send to a peer that has only subscriptions, or does not replicate', () => {
		expect(sends({ row: { replicates: null, subscriptions: [{ database: DB, table: 't' }] } })).to.equal(false);
		expect(sends({ row: { replicates: false } })).to.equal(false);
		expect(sends({ route: { replicates: false, subscriptions: [{ database: DB, table: 't' }] } })).to.equal(false);
	});

	describe('a route with a direction decides alone', () => {
		it('refuses a receive-only peer whatever its row says', () => {
			const route = { replicates: { sends: false, receives: true } };
			expect(sends({ route, row: { replicates: true } })).to.equal(false);
			expect(sends({ route, row: { replicates: { receives: true } } })).to.equal(false);
		});

		it('sends to a send-only peer whatever its row says', () => {
			const route = { replicates: { sends: true, receives: false } };
			expect(sends({ route })).to.equal(true);
			expect(sends({ route, row: { replicates: { sendsTo: [{ target: SELF }], receivesFrom: [] } } })).to.equal(true);
		});

		it('scopes sendsTo to its database and target', () => {
			const only = (entry) => ({ route: { replicates: { sendsTo: [entry] } } });
			expect(sends(only({ database: DB }))).to.equal(true);
			expect(sends(only({ database: 'other' }))).to.equal(false);
			expect(sends(only({ target: 'another-peer' }))).to.equal(false);
			expect(sends(only('peer'))).to.equal(true);
		});
	});

	describe("without one, the peer's directional row decides", () => {
		it('refuses a peer that only sends', () => {
			const row = { replicates: { sendsTo: [{ target: SELF }], receivesFrom: [] } };
			expect(sends({ row })).to.equal(false);
			expect(sends({ row, route: { replicates: true } })).to.equal(false);
		});

		it('sends to a peer that receives from this node, for the databases it names', () => {
			expect(sends({ row: { replicates: { receives: true } } })).to.equal(true);
			expect(sends({ row: { replicates: { receivesFrom: [{ source: SELF }] } } })).to.equal(true);
			expect(sends({ row: { replicates: { receivesFrom: [{ source: SELF, database: 'other' }] } } })).to.equal(false);
			expect(sends({ row: { replicates: { receivesFrom: [{ source: 'another-peer' }] } } })).to.equal(false);
		});
	});

	describe("with no direction on either side, this node's own row decides", () => {
		const row = { replicates: true };

		it('sends to the peers its sendsTo names', () => {
			expect(sends({ row }, { sendsTo: [{ target: 'peer' }] })).to.equal(true);
			expect(sends({ row }, { sends: true })).to.equal(true);
			expect(sends({ row }, { sendsTo: [{ target: 'peer', database: 'other' }] })).to.equal(false);
		});

		it('sends to no peer when it only receives', () => {
			expect(sends({ row }, { sendsTo: [], receivesFrom: [{ source: 'peer' }] })).to.equal(false);
		});
	});
});

describe('the send gate shares the rule', () => {
	it('leaves a route without a direction to the row', () => {
		for (const replicates of [undefined, null, true, false])
			expect(routeAuthorizesSend(replicates, 'peer', DB)).to.equal(undefined);
	});

	it('accepts wildcard receivesFrom entries and refuses a missing row', () => {
		expect(rowAuthorizesSend({ replicates: { receivesFrom: [{}] } }, SELF, DB)).to.equal(true);
		expect(rowAuthorizesSend({ replicates: { receivesFrom: [{ database: DB }] } }, SELF, DB)).to.equal(true);
		expect(rowAuthorizesSend(undefined, SELF, DB)).to.equal(false);
		expect(rowAuthorizesSend({ replicates: { sends: true } }, SELF, DB)).to.equal(false);
	});
});

describe('mergePeers', () => {
	const url = (name) => getNodeURL({ name });
	const row = (name, extra) => ({ name, url: url(name), replicates: true, ...extra });
	const merge = (nodes, routes, stored = {}) =>
		mergePeers(nodes, routes, SELF, url(SELF), (name) => stored[name]).map((peer) => [
			peer.name,
			peer.row ? 'row' : undefined,
			peer.route ? 'route' : undefined,
		]);

	it('adds a routed peer that has no row', () => {
		expect(merge([], ['b'])).to.deep.equal([['b', undefined, 'route']]);
		expect(merge([row('a')], [{ hostname: 'b' }])).to.deep.equal([
			['a', 'row', undefined],
			['b', undefined, 'route'],
		]);
	});

	it('counts a peer with a row and a route once, keeping both', () => {
		expect(merge([row('b')], [{ hostname: 'b', replicates: { sends: true } }])).to.deep.equal([['b', 'row', 'route']]);
	});

	it('never counts a removed node, whose deleted row reads as null, though a route still names it', () => {
		expect(merge([], ['b'], { b: null })).to.deep.equal([]);
	});

	it('leaves out this node, by name or by address', () => {
		expect(merge([], [{ hostname: SELF }, { hostname: 'alias', url: url(SELF) }])).to.deep.equal([]);
	});

	it('counts one peer for a route whose address another peer already has', () => {
		expect(merge([row('b')], [{ hostname: 'alias', url: url('b') }])).to.deep.equal([['b', 'row', undefined]]);
		expect(merge([], ['b', { hostname: 'alias', url: url('b') }])).to.deep.equal([['b', undefined, 'route']]);
	});

	it('ignores a row without a name', () => {
		expect(merge([{ url: url('x') }], [])).to.deep.equal([]);
	});
});
