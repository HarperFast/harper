import { expect } from 'chai';
import { setupTestDBPath } from '../testUtils.js';
import { get, setProperty } from '#src/utility/environment/environmentManager';
import { table } from '#src/resources/databases';
import { getIdOfRemoteNode } from '#src/resources/nodeIdMapping';
import { getThisNodeName } from '#src/server/nodeName';
import { getHDBNodeTable, getNodeURL } from '#src/pro/replication/knownNodes';
import {
	getDrainPeers,
	getReplicationRecipients,
	mergePeers,
	routeAuthorizesSend,
	routeOnlyPeer,
	rowAuthorizesSend,
	sendsDatabaseTo,
} from '#src/pro/replication/recipients';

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

	it('does not send to a peer whose row has only subscriptions, or does not replicate', () => {
		expect(sends({ row: { replicates: null, subscriptions: [{ database: DB, table: 't' }] } })).to.equal(false);
		expect(sends({ row: { replicates: false } })).to.equal(false);
	});

	it('sends to a peer with no row whose route only lists subscriptions, as the send gate does', () => {
		const [peer] = mergePeers(
			[],
			[{ hostname: 'b', subscriptions: [{ database: DB, table: 't' }] }],
			SELF,
			getNodeURL({ name: SELF }),
			() => undefined
		);
		expect(sendsDatabaseTo(peer, true, SELF, DB)).to.equal(true);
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

	it('sends to a routed peer whose route gives no direction', () => {
		for (const route of ['b', { hostname: 'b' }]) {
			const [peer] = mergePeers([], [route], SELF, url(SELF), () => undefined);
			expect(sendsDatabaseTo(peer, true, SELF, DB)).to.equal(true);
		}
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

describe('getReplicationRecipients', () => {
	const settings = ['replication_databases', 'replication_shard', 'replication_routes'];
	const previous = settings.map((name) => get(name));
	const previousNodes = server.nodes;

	const configure = ({ databases, shard, routes, nodes }) => {
		setProperty('replication_databases', databases);
		setProperty('replication_shard', shard);
		setProperty('replication_routes', routes);
		server.nodes = nodes;
	};
	const recipients = (settings, database) => {
		configure(settings);
		return getReplicationRecipients(database).map((peer) => peer.name);
	};
	const nodes = [
		{ name: 'recipient-one', replicates: true, shard: 1 },
		{ name: 'recipient-two', replicates: true, shard: 2 },
	];

	before(() => setupTestDBPath());
	after(() => {
		settings.forEach((name, i) => setProperty(name, previous[i]));
		server.nodes = previousNodes;
	});

	it('has no recipient for a database left out of replication.databases', () => {
		const databases = [DB, { name: 'by-name' }];
		expect(recipients({ databases, nodes }, DB)).to.deep.equal(['recipient-one', 'recipient-two']);
		expect(recipients({ databases, nodes }, 'by-name')).to.deep.equal(['recipient-one', 'recipient-two']);
		expect(recipients({ databases, nodes }, 'local-only')).to.deep.equal([]);
	});

	it('matches a databases setting given as one name', () => {
		expect(recipients({ databases: DB, nodes }, DB)).to.have.length(2);
		expect(recipients({ databases: DB, nodes }, 'local-only')).to.deep.equal([]);
	});

	it('counts only its own shard for a sharded entry, but lets a removal ask the others', () => {
		const databases = [{ name: DB, sharded: true }];
		expect(recipients({ databases, shard: 1, nodes }, DB)).to.deep.equal(['recipient-one']);
		expect(recipients({ databases, shard: 3, nodes }, DB)).to.deep.equal([]);
		expect(getDrainPeers(DB)).to.deep.equal({ peers: ['recipient-one', 'recipient-two'], unidentified: [] });
	});

	it('counts a route-only peer once it has connected under that name', () => {
		const database = 'recipients-routed';
		const { auditStore } = table({
			database,
			table: 'Records',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const settings = { databases: '*', routes: [{ hostname: 'recipient-connected' }, '10.1.2.3'], nodes };
		expect(recipients(settings, database)).to.deep.equal(['recipient-one', 'recipient-two']);
		getIdOfRemoteNode('recipient-connected', auditStore);
		expect(recipients(settings, database)).to.deep.equal(['recipient-one', 'recipient-two', 'recipient-connected']);
		expect(getDrainPeers(database).unidentified).to.deep.equal(['10.1.2.3']);
	});

	it("lets a removal ask a peer that this node's own row does not name", async () => {
		const { primaryStore } = getHDBNodeTable();
		const self = getThisNodeName();
		const existing = primaryStore.getSync(self);
		await primaryStore.put(self, { name: self, replicates: { sendsTo: [{ target: 'recipient-one' }] } });
		try {
			expect(recipients({ databases: '*', nodes }, DB)).to.deep.equal(['recipient-one']);
			expect(getDrainPeers(DB).peers).to.deep.equal(['recipient-one', 'recipient-two']);
		} finally {
			if (existing) await primaryStore.put(self, existing);
			else await primaryStore.remove(self);
		}
	});

	it('drops a route-only peer once its name is removed, before the peer list is republished', () => {
		const name = 'recipient-routed';
		const { primaryStore } = getHDBNodeTable();
		recipients({ databases: '*', routes: [{ hostname: name }], nodes: [] }, DB);
		expect(routeOnlyPeer(name)?.name).to.equal(name);
		expect(routeOnlyPeer(undefined)).to.equal(undefined);
		const getSync = primaryStore.getSync;
		primaryStore.getSync = (key, ...rest) => (key === name ? null : getSync.call(primaryStore, key, ...rest));
		try {
			expect(routeOnlyPeer(name)).to.equal(undefined);
		} finally {
			primaryStore.getSync = getSync;
		}
	});
});
