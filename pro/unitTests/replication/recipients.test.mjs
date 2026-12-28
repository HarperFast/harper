import assert from 'node:assert';
import { waitFor } from '../../../unitTests/waitFor.js';
import { setupTestDBPath } from '../testUtils.js';
import { get, setProperty } from '#src/utility/environment/environmentManager';
import { table } from '#src/resources/databases';
import { getIdOfRemoteNode } from '#src/resources/nodeIdMapping';
import { getThisNodeName } from '#src/server/nodeName';
import { getHDBNodeTable, getNodeURL, getReplicationSharedStatus } from '#src/pro/replication/knownNodes';
import { fullSendCoverage, setSendCoverage } from '#src/pro/replication/sharedStatusSlots';
import {
	checkedPeers,
	dropRemovedPeers,
	getDrainPeers,
	getRecoveryPeers,
	getReplicationRecipients,
	mergePeers,
	routeAuthorizesSend,
	routeOnlyPeer,
	routeOnlyPeerReturnsWrites,
	rowAuthorizesSend,
	sendsDatabaseTo,
} from '#src/pro/replication/recipients';

const SELF = 'self';
const DB = 'data';
const sends = (peer, selfReplicates = true, database = DB) =>
	sendsDatabaseTo({ name: 'peer', ...peer }, selfReplicates, SELF, database);

describe('sendsDatabaseTo', () => {
	it('sends to a fully replicating peer, by row or by route', () => {
		assert.strictEqual(sends({ row: { replicates: true } }), true);
		assert.strictEqual(sends({ route: { replicates: true } }), true);
		assert.strictEqual(sends({ row: { replicates: true } }, undefined), true);
	});

	it('does not send to a peer whose row has only subscriptions, or does not replicate', () => {
		assert.strictEqual(sends({ row: { replicates: null, subscriptions: [{ database: DB, table: 't' }] } }), false);
		assert.strictEqual(sends({ row: { replicates: false } }), false);
	});

	it('sends to a peer with no row whose route only lists subscriptions, as the send gate does', () => {
		const [peer] = mergePeers(
			[],
			[{ hostname: 'b', subscriptions: [{ database: DB, table: 't' }] }],
			SELF,
			getNodeURL({ name: SELF }),
			() => undefined
		);
		assert.strictEqual(sendsDatabaseTo(peer, true, SELF, DB), true);
	});

	describe('a route with a direction decides alone', () => {
		it('refuses a receive-only peer whatever its row says', () => {
			const route = { replicates: { sends: false, receives: true } };
			assert.strictEqual(sends({ route, row: { replicates: true } }), false);
			assert.strictEqual(sends({ route, row: { replicates: { receives: true } } }), false);
		});

		it('sends to a send-only peer whatever its row says', () => {
			const route = { replicates: { sends: true, receives: false } };
			assert.strictEqual(sends({ route }), true);
			assert.strictEqual(
				sends({ route, row: { replicates: { sendsTo: [{ target: SELF }], receivesFrom: [] } } }),
				true
			);
		});

		it('scopes sendsTo to its database and target', () => {
			const only = (entry) => ({ route: { replicates: { sendsTo: [entry] } } });
			assert.strictEqual(sends(only({ database: DB })), true);
			assert.strictEqual(sends(only({ database: 'other' })), false);
			assert.strictEqual(sends(only({ target: 'another-peer' })), false);
			assert.strictEqual(sends(only('peer')), true);
		});
	});

	describe("without one, the peer's directional row decides", () => {
		it('refuses a peer that only sends', () => {
			const row = { replicates: { sendsTo: [{ target: SELF }], receivesFrom: [] } };
			assert.strictEqual(sends({ row }), false);
			assert.strictEqual(sends({ row, route: { replicates: true } }), false);
		});

		it('sends to a peer that receives from this node, for the databases it names', () => {
			assert.strictEqual(sends({ row: { replicates: { receives: true } } }), true);
			assert.strictEqual(sends({ row: { replicates: { receivesFrom: [{ source: SELF }] } } }), true);
			assert.strictEqual(
				sends({ row: { replicates: { receivesFrom: [{ source: SELF, database: 'other' }] } } }),
				false
			);
			assert.strictEqual(sends({ row: { replicates: { receivesFrom: [{ source: 'another-peer' }] } } }), false);
		});
	});

	it("leaves a peer that receives from any source to this node's own row", () => {
		for (const replicates of [{ receives: true }, { receivesFrom: [{}] }, { receivesFrom: [{ database: DB }] }]) {
			assert.strictEqual(sends({ row: { replicates } }, { sendsTo: [{ target: 'another-peer' }] }), false);
			assert.strictEqual(sends({ row: { replicates } }, { sendsTo: [{ target: 'peer' }] }), true);
		}
		const row = { replicates: { receivesFrom: [{ source: SELF }] } };
		assert.strictEqual(sends({ row }, { sendsTo: [{ target: 'another-peer' }] }), true);
	});

	describe("with no direction on either side, this node's own row decides", () => {
		const row = { replicates: true };

		it('sends to the peers its sendsTo names', () => {
			assert.strictEqual(sends({ row }, { sendsTo: [{ target: 'peer' }] }), true);
			assert.strictEqual(sends({ row }, { sends: true }), true);
			assert.strictEqual(sends({ row }, { sendsTo: [{ target: 'peer', database: 'other' }] }), false);
		});

		it('sends to no peer when it only receives', () => {
			assert.strictEqual(sends({ row }, { sendsTo: [], receivesFrom: [{ source: 'peer' }] }), false);
		});
	});
});

describe('the send gate shares the rule', () => {
	it('leaves a route without a direction to the row', () => {
		for (const replicates of [undefined, null, true, false])
			assert.strictEqual(routeAuthorizesSend(replicates, 'peer', DB), undefined);
	});

	it('accepts wildcard receivesFrom entries and refuses a missing row', () => {
		assert.strictEqual(rowAuthorizesSend({ replicates: { receivesFrom: [{}] } }, SELF, DB), true);
		assert.strictEqual(rowAuthorizesSend({ replicates: { receivesFrom: [{ database: DB }] } }, SELF, DB), true);
		assert.strictEqual(rowAuthorizesSend(undefined, SELF, DB), false);
		assert.strictEqual(rowAuthorizesSend({ replicates: { sends: true } }, SELF, DB), false);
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
		assert.deepStrictEqual(merge([], ['b']), [['b', undefined, 'route']]);
		assert.deepStrictEqual(merge([row('a')], [{ hostname: 'b' }]), [
			['a', 'row', undefined],
			['b', undefined, 'route'],
		]);
	});

	it('sends to a routed peer whose route gives no direction', () => {
		for (const route of ['b', { hostname: 'b' }]) {
			const [peer] = mergePeers([], [route], SELF, url(SELF), () => undefined);
			assert.strictEqual(sendsDatabaseTo(peer, true, SELF, DB), true);
		}
	});

	it('counts a peer with a row and a route once, keeping both', () => {
		assert.deepStrictEqual(merge([row('b')], [{ hostname: 'b', replicates: { sends: true } }]), [
			['b', 'row', 'route'],
		]);
	});

	it('never counts a removed node, whose deleted row reads as null, though a route still names it', () => {
		assert.deepStrictEqual(merge([], ['b'], { b: null }), []);
	});

	it('leaves out this node, by name or by address', () => {
		assert.deepStrictEqual(merge([], [{ hostname: SELF }, { hostname: 'alias', url: url(SELF) }]), []);
	});

	it('counts one peer for a route whose address another peer already has', () => {
		assert.deepStrictEqual(merge([row('b')], [{ hostname: 'alias', url: url('b') }]), [['b', 'row', undefined]]);
		assert.deepStrictEqual(merge([], ['b', { hostname: 'alias', url: url('b') }]), [['b', undefined, 'route']]);
	});

	it('ignores a row without a name', () => {
		assert.deepStrictEqual(merge([{ url: url('x') }], []), []);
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
	const withStoredRow = (name, row, check) => {
		const { primaryStore } = getHDBNodeTable();
		const getSync = primaryStore.getSync;
		primaryStore.getSync = (key, ...rest) => (key === name ? row : getSync.call(primaryStore, key, ...rest));
		try {
			check();
		} finally {
			primaryStore.getSync = getSync;
		}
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
		assert.deepStrictEqual(recipients({ databases, nodes }, DB), ['recipient-one', 'recipient-two']);
		assert.deepStrictEqual(recipients({ databases, nodes }, 'by-name'), ['recipient-one', 'recipient-two']);
		assert.deepStrictEqual(recipients({ databases, nodes }, 'local-only'), []);
	});

	it('matches a databases setting given as one name', () => {
		assert.strictEqual(recipients({ databases: DB, nodes }, DB).length, 2);
		assert.deepStrictEqual(recipients({ databases: DB, nodes }, 'local-only'), []);
	});

	it('counts only its own shard for a sharded entry, but lets a removal ask the others', () => {
		const databases = [{ name: DB, sharded: true }];
		assert.deepStrictEqual(recipients({ databases, shard: 1, nodes }, DB), ['recipient-one']);
		assert.deepStrictEqual(recipients({ databases, shard: 3, nodes }, DB), []);
		assert.deepStrictEqual(getDrainPeers(DB), { peers: ['recipient-one', 'recipient-two'], notReceiving: [] });
	});

	it('counts a route-only peer once it has connected under that name', async () => {
		const database = 'recipients-routed';
		const { auditStore } = table({
			database,
			table: 'Records',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const settings = { databases: '*', routes: [{ hostname: 'recipient-connected' }, '10.1.2.3'], nodes };
		assert.deepStrictEqual(recipients(settings, database), ['recipient-one', 'recipient-two']);
		getIdOfRemoteNode('recipient-connected', auditStore);
		await waitFor(() => recipients(settings, database).length > 2);
		assert.deepStrictEqual(recipients(settings, database), ['recipient-one', 'recipient-two', 'recipient-connected']);
		assert.deepStrictEqual(getDrainPeers(database).notReceiving, ['10.1.2.3']);
	});

	it('expects writes back only from a routed peer this node subscribes to', () => {
		const database = 'recipients-recovery';
		const { auditStore } = table({
			database,
			table: 'Records',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		getIdOfRemoteNode('recipient-routed', auditStore);
		const self = getThisNodeName();
		const peers = (replicates) => {
			configure({ databases: '*', routes: [{ hostname: 'recipient-routed', replicates }], nodes: [nodes[0]] });
			let recovery;
			withStoredRow(self, { name: self, replicates: true }, () => (recovery = getRecoveryPeers(database)));
			assert.strictEqual(
				routeOnlyPeerReturnsWrites('recipient-routed', database),
				recovery.includes('recipient-routed'),
				'a peer left out of recovery is not one it stays pending for'
			);
			return recovery;
		};
		assert.deepStrictEqual(peers(undefined), ['recipient-one', 'recipient-routed']);
		assert.deepStrictEqual(peers(null), ['recipient-one', 'recipient-routed'], 'a key left empty in YAML');
		assert.deepStrictEqual(peers({ sends: true, receives: true }), ['recipient-one', 'recipient-routed']);
		assert.deepStrictEqual(peers({ sends: true, receives: false }), ['recipient-one']);
		assert.deepStrictEqual(peers({ sends: true, receivesFrom: [{ database: 'other' }] }), ['recipient-one']);
		assert.strictEqual(routeOnlyPeerReturnsWrites('recipient-one', database), false);
	});

	it('does not count a route-only peer whose route withholds a table, but lets a removal ask it', () => {
		const database = 'recipients-withheld';
		const { auditStore } = table({
			database,
			table: 'Records',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		getIdOfRemoteNode('recipient-partial', auditStore);
		const route = (entry) => ({
			databases: '*',
			routes: [{ hostname: 'recipient-partial', replicates: { sendsTo: [entry] } }],
			nodes: [],
		});
		assert.deepStrictEqual(recipients(route({ database }), database), ['recipient-partial']);
		assert.deepStrictEqual(recipients(route({ database, excludeTables: ['Raw'] }), database), []);
		assert.deepStrictEqual(getDrainPeers(database), { peers: ['recipient-partial'], notReceiving: [] });
		assert.deepStrictEqual(getRecoveryPeers(database), []);
		configure({
			databases: '*',
			routes: [
				{
					hostname: 'recipient-partial',
					replicates: { sendsTo: [{ database, excludeTables: ['Raw'] }], receivesFrom: [{ database }] },
				},
			],
			nodes: [],
		});
		assert.deepStrictEqual(getRecoveryPeers(database), ['recipient-partial']);
	});

	it('does not count a route-only peer whose subscription leaves out a table', () => {
		const database = 'recipients-subscribed';
		const { auditStore } = table({
			database,
			table: 'Records',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		getIdOfRemoteNode('recipient-narrow', auditStore);
		const settings = { databases: '*', routes: [{ hostname: 'recipient-narrow' }], nodes: [] };
		const status = getReplicationSharedStatus(auditStore, database, 'recipient-narrow');
		assert.deepStrictEqual(recipients(settings, database), ['recipient-narrow']);
		const counted = getReplicationRecipients(database);
		assert.deepStrictEqual([...checkedPeers(counted, database)], [['recipient-narrow', fullSendCoverage(status)]]);
		setSendCoverage(status, false);
		assert.deepStrictEqual(recipients(settings, database), []);
		assert.notStrictEqual(checkedPeers(counted, database).get('recipient-narrow'), undefined);
		assert.deepStrictEqual(getDrainPeers(database).peers, ['recipient-narrow']);
		const row = { name: 'recipient-narrow', replicates: true };
		assert.deepStrictEqual(recipients({ ...settings, nodes: [row] }, database), ['recipient-narrow']);
	});

	it('leaves out a peer removed between the check and the wait', () => {
		configure({ databases: '*', nodes });
		const checked = checkedPeers(getReplicationRecipients(DB), DB);
		assert.deepStrictEqual([...dropRemovedPeers(checked).keys()], ['recipient-one', 'recipient-two']);
		server.nodes = [{ ...nodes[1] }];
		assert.deepStrictEqual([...dropRemovedPeers(checked).keys()], ['recipient-two']);
	});

	it("lets a removal ask a peer that this node's own row does not name", () => {
		const name = getThisNodeName();
		withStoredRow(name, { name, replicates: { sendsTo: [{ target: 'recipient-one' }] } }, () => {
			assert.deepStrictEqual(recipients({ databases: '*', nodes }, DB), ['recipient-one']);
			assert.deepStrictEqual(getDrainPeers(DB).peers, ['recipient-one', 'recipient-two']);
		});
	});

	it('names the peers this node is configured to send to when none of them receives', () => {
		const sendOnly = { name: 'recipient-one', replicates: { sendsTo: [{ target: getThisNodeName() }] } };
		assert.deepStrictEqual(recipients({ databases: '*', nodes: [sendOnly] }, DB), []);
		assert.deepStrictEqual(getDrainPeers(DB), { peers: [], notReceiving: ['recipient-one'] });
	});

	it('has no peer to ask when this node only receives', () => {
		const name = getThisNodeName();
		configure({ databases: '*', nodes });
		withStoredRow(name, { name, replicates: { sendsTo: [], receivesFrom: [{ source: 'recipient-one' }] } }, () =>
			assert.deepStrictEqual(getDrainPeers(DB), { peers: [], notReceiving: [] })
		);
		const routes = nodes.map((node) => ({ hostname: node.name, replicates: { sends: false, receives: true } }));
		configure({ databases: '*', nodes, routes });
		assert.deepStrictEqual(getDrainPeers(DB), { peers: [], notReceiving: [] });
	});

	it('drops a route-only peer once its name is removed, before the peer list is republished', () => {
		const name = 'recipient-routed';
		recipients({ databases: '*', routes: [{ hostname: name }], nodes: [] }, DB);
		assert.strictEqual(routeOnlyPeer(name)?.name, name);
		assert.strictEqual(routeOnlyPeer(undefined), undefined);
		withStoredRow(name, null, () => assert.strictEqual(routeOnlyPeer(name), undefined));
	});
});
