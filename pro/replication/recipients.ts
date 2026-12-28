/**
 * Which peers this node sends a database to (DESIGN.md, non-obvious behavior 41). The send gate in
 * replicationConnection.ts shares `routeAuthorizesSend` and `rowAuthorizesSend`, so a counted peer is one it accepts.
 */
import * as env from '../../utility/environment/environmentManager.js';
import { CONFIG_PARAMS } from '../../utility/hdbTerms.ts';
import { getThisNodeName, getThisNodeUrl } from '../../server/nodeName.ts';
import {
	getHDBNodeTable,
	getNodeURL,
	iterateRoutes,
	peersWithRows,
	routeEntriesIncludePeer,
	selfNodeReplicates,
	type NodeRecord,
} from './knownNodes.ts';
import { isReplicatedDatabase } from './replicatedDatabases.ts';

interface ReplicationPeer {
	name: string;
	row?: Partial<NodeRecord>;
	route?: any;
}

/** Undefined when the route gives no direction, which leaves the decision to the peer's row. */
export function routeAuthorizesSend(routeReplicates: any, peerName: string, databaseName: string): boolean | undefined {
	if (!routeReplicates || typeof routeReplicates !== 'object') return undefined;
	return !!routeReplicates.sends || routeEntriesIncludePeer(routeReplicates.sendsTo, peerName, databaseName);
}

/**
 * A `receivesFrom` entry with no `database` covers every database and one with no `source` every peer: that is what a
 * full-replication neighbor's directional row advertises, and a strict match would refuse its subscriptions.
 */
export function rowAuthorizesSend(row: any, thisNodeName: string, databaseName: string): boolean {
	const replicates = row?.replicates;
	return (
		replicates === true ||
		!!replicates?.receives ||
		routeEntriesIncludePeer(replicates?.receivesFrom, thisNodeName, databaseName)
	);
}

/**
 * Where neither side names a direction, the peer subscribes by reading this node's own row, so that row decides.
 * A refusal only the peer knows of is not predicted: counting it can time out, while missing a peer that holds
 * writes would let `remove_node` finish without it.
 */
export function sendsDatabaseTo(
	{ name, row, route }: ReplicationPeer,
	selfReplicates: any,
	thisNodeName: string,
	databaseName: string
): boolean {
	const routed = routeAuthorizesSend(route?.replicates, name, databaseName);
	if (routed !== undefined) return routed;
	if (row?.replicates && typeof row.replicates === 'object') return rowAuthorizesSend(row, thisNodeName, databaseName);
	if ((row ?? route)?.replicates !== true) return false;
	return (
		selfReplicates == null ||
		selfReplicates === true ||
		!!selfReplicates.sends ||
		routeEntriesIncludePeer(selfReplicates.sendsTo, name, databaseName)
	);
}

let cached: { nodes: unknown; routes: unknown; peers: ReplicationPeer[]; routeOnly: string[] } | undefined;

function knownPeers() {
	const nodes: any[] = peersWithRows();
	const routes = env.get(CONFIG_PARAMS.REPLICATION_ROUTES);
	if (cached?.nodes !== nodes || cached.routes !== routes) {
		const peers = mergePeers(nodes, Array.isArray(routes) ? routes : [], getThisNodeName(), getThisNodeUrl(), (name) =>
			getHDBNodeTable().primaryStore.getSync(name)
		);
		cached = { nodes, routes, peers, routeOnly: peers.filter((peer) => !peer.row).map((peer) => peer.name) };
	}
	return cached;
}

export function mergePeers(
	nodes: any[],
	routes: any[],
	thisNodeName: string,
	thisNodeUrl: string | undefined,
	readRow: (name: string) => unknown
): ReplicationPeer[] {
	const peers: ReplicationPeer[] = [];
	const byName = new Map<string, ReplicationPeer>();
	const urls = new Set<string | undefined>([thisNodeUrl]);
	for (const row of nodes) {
		if (!row?.name) continue;
		const peer: ReplicationPeer = { name: row.name, row };
		peers.push(peer);
		byName.set(row.name, peer);
		urls.add(getNodeURL(row));
	}
	for (const route of iterateRoutes({ routes })) {
		const known = byName.get(route.name);
		if (known) {
			known.route ??= route;
			continue;
		}
		const url = getNodeURL(route as any);
		// a deleted row reads as null and one never written as undefined: a route left behind by remove_node is no peer
		if (route.name === thisNodeName || urls.has(url) || readRow(route.name) === null) continue;
		const peer: ReplicationPeer = { name: route.name, route };
		peers.push(peer);
		byName.set(route.name, peer);
		urls.add(url);
	}
	return peers;
}

/** The peers a configured route names that have no `hdb_nodes` row. */
export const routeOnlyPeerNames = (): string[] => knownPeers().routeOnly;

export function routeOnlyPeer(name: string): any {
	// the peer list can trail a row written or deleted a moment ago
	if (getHDBNodeTable().primaryStore.getSync(name) !== undefined) return undefined;
	return knownPeers().peers.find((peer) => peer.name === name)?.route;
}

/**
 * `anyShard` keeps the peers that a `sharded` database entry places on another shard. They normally receive nothing,
 * but their own configuration decides, so a removal asks them instead of assuming it.
 */
export function getReplicationRecipients(databaseName: string, anyShard = false): ReplicationPeer[] {
	const databases = env.get(CONFIG_PARAMS.REPLICATION_DATABASES);
	const shard = env.get(CONFIG_PARAMS.REPLICATION_SHARD);
	const thisNodeName = getThisNodeName();
	const selfReplicates = selfNodeReplicates(getHDBNodeTable().primaryStore, thisNodeName);
	return knownPeers().peers.filter(
		(peer) =>
			isReplicatedDatabase(
				databases,
				databaseName,
				() => anyShard || (peer.row ?? peer.route).shard === shard,
				databases === databaseName
			) && sendsDatabaseTo(peer, selfReplicates, thisNodeName, databaseName)
	);
}
