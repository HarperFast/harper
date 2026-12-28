/** The rule and who asks it: DESIGN.md, non-obvious behavior 41. */
import * as env from '../../utility/environment/environmentManager.js';
import { CONFIG_PARAMS } from '../../utility/hdbTerms.ts';
import { getThisNodeName, getThisNodeUrl } from '../../server/nodeName.ts';
import { databases } from '../../resources/databases.ts';
import { exportIdMapping } from '../../resources/nodeIdMapping.ts';
import {
	getExcludedTablesForRouteEntries,
	getHDBNodeTable,
	getNodeURL,
	getReplicationSharedStatus,
	iterateRoutes,
	peersWithRows,
	routeEntriesIncludePeer,
	selfNodeReplicates,
	type NodeRecord,
} from './knownNodes.ts';
import { isReplicatedDatabase } from './replicatedDatabases.ts';
import { fullSendCoverage } from './sharedStatusSlots.ts';

export interface ReplicationPeer {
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

function ownRowSends(selfReplicates: any, peerName: string, databaseName: string): boolean {
	return (
		selfReplicates == null ||
		selfReplicates === true ||
		!!selfReplicates.sends ||
		routeEntriesIncludePeer(selfReplicates.sendsTo, peerName, databaseName)
	);
}

export function sendsDatabaseTo(
	{ name, row, route }: ReplicationPeer,
	selfReplicates: any,
	thisNodeName: string,
	databaseName: string
): boolean {
	const routed = routeAuthorizesSend(route?.replicates, name, databaseName);
	if (routed !== undefined) return routed;
	if (row?.replicates && typeof row.replicates === 'object')
		return (
			rowAuthorizesSend(row, thisNodeName, databaseName) &&
			// one that receives from any source has no route to this node, so it subscribes by reading this node's row
			(ownRowSends(selfReplicates, name, databaseName) ||
				routeEntriesIncludePeer(row.replicates.receivesFrom, thisNodeName, databaseName, true))
		);
	// without a row the gate has nothing to refuse on, so even a route that only lists subscriptions is sent everything
	if (row && row.replicates !== true) return false;
	return ownRowSends(selfReplicates, name, databaseName);
}

let cached:
	| {
			nodes: unknown;
			routes: unknown;
			peers: ReplicationPeer[];
			byName: Map<string, ReplicationPeer>;
			routeOnly: string[];
	  }
	| undefined;

function knownPeers() {
	const nodes: any[] = peersWithRows();
	const routes = env.get(CONFIG_PARAMS.REPLICATION_ROUTES);
	if (cached?.nodes !== nodes || cached.routes !== routes) {
		const peers = mergePeers(nodes, Array.isArray(routes) ? routes : [], getThisNodeName(), getThisNodeUrl(), (name) =>
			getHDBNodeTable().primaryStore.getSync(name)
		);
		cached = {
			nodes,
			routes,
			peers,
			byName: new Map(peers.map((peer) => [peer.name, peer])),
			routeOnly: peers.filter((peer) => !peer.row).map((peer) => peer.name),
		};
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

export const routeOnlyPeerNames = (): string[] => knownPeers().routeOnly;

export function routeOnlyPeer(name: unknown): any {
	// the peer list can trail a row written or deleted a moment ago
	if (typeof name !== 'string' || !name || getHDBNodeTable().primaryStore.getSync(name) !== undefined) return undefined;
	return knownPeers().byName.get(name)?.route;
}

const statusesOfIdentified = new WeakMap<object, Map<string, Float64Array>>();
// another worker can record an id at any time, so a name without one is looked up again after this long
const MISSING_ID_RECHECK_MS = 50;
const missingSince = new WeakMap<object, Map<string, number>>();

/**
 * The replication status of a peer that has an origin id here. A route can name a node by an address its row does not
 * have. The handshake refuses that name, so no id is minted for it, and a write, recovery or removal waiting for it
 * would wait forever.
 */
function identifiedStatus(name: string, databaseName: string): Float64Array | undefined {
	const tables = databases[databaseName];
	if (!tables) return;
	let missing = missingSince.get(tables);
	const missed = missing?.get(name);
	if (missed !== undefined && performance.now() - missed < MISSING_ID_RECHECK_MS) return;
	let previous: any;
	for (const tableName in tables) {
		const auditStore = tables[tableName]?.auditStore;
		if (!auditStore || auditStore === previous) continue;
		previous = auditStore;
		let statuses = statusesOfIdentified.get(auditStore);
		let status = statuses?.get(name);
		if (status) return status;
		if (Object.hasOwn(exportIdMapping(auditStore), name)) {
			if (!statuses) statusesOfIdentified.set(auditStore, (statuses = new Map()));
			statuses.set(name, (status = getReplicationSharedStatus(auditStore, databaseName, name)));
			return status;
		}
	}
	if (!missing) missingSince.set(tables, (missing = new Map()));
	missing.set(name, performance.now());
}

const sendCoverage = (name: string, databaseName: string): number | undefined => {
	const status = identifiedStatus(name, databaseName);
	return status && fullSendCoverage(status);
};

const isIdentified = (peer: ReplicationPeer, databaseName: string) =>
	!!peer.row || !!identifiedStatus(peer.name, databaseName);

/** The send gate matches a plain string `replication.databases` by substring. */
const servesDatabase = (replicated: any, databaseName: string, sameShard: () => boolean) =>
	isReplicatedDatabase(
		replicated,
		databaseName,
		sameShard,
		typeof replicated === 'string' && replicated.includes(databaseName)
	);

function identifiedRecipients(databaseName: string): ReplicationPeer[] {
	const replicated = env.get(CONFIG_PARAMS.REPLICATION_DATABASES);
	const thisNodeName = getThisNodeName();
	const selfReplicates = selfNodeReplicates(getHDBNodeTable().primaryStore, thisNodeName);
	return knownPeers().peers.filter(
		(peer) =>
			servesDatabase(
				replicated,
				databaseName,
				() => (peer.row ?? peer.route).shard === env.get(CONFIG_PARAMS.REPLICATION_SHARD)
			) &&
			sendsDatabaseTo(peer, selfReplicates, thisNodeName, databaseName) &&
			isIdentified(peer, databaseName)
	);
}

export function getReplicationRecipients(databaseName: string): ReplicationPeer[] {
	return identifiedRecipients(databaseName).filter(
		// an acknowledgment does not say which tables the sender skipped
		({ name, row, route }) =>
			row ||
			(!getExcludedTablesForRouteEntries(route.replicates?.sendsTo, name, databaseName) &&
				sendCoverage(name, databaseName) !== undefined)
	);
}

/** The peers one write was checked against. One known only by a route has the coverage count it had then. */
export type CheckedPeers = Map<string, number | undefined>;
const LEAVES_OUT_A_TABLE = -1;

export function checkedPeers(recipients: ReplicationPeer[], databaseName: string): CheckedPeers {
	const checked: CheckedPeers = new Map();
	for (const { name, row } of recipients)
		checked.set(name, row ? undefined : (sendCoverage(name, databaseName) ?? LEAVES_OUT_A_TABLE));
	return checked;
}

export function dropRemovedPeers(checked: CheckedPeers): CheckedPeers {
	const { byName } = knownPeers();
	for (const name of checked.keys()) if (!byName.has(name)) checked.delete(name);
	return checked;
}

/** An acknowledgment does not say which tables the sender skipped, so ask this only once the peer has confirmed. */
export function credits(checked: CheckedPeers | undefined, name: string, status: Float64Array | undefined): boolean {
	if (!checked) return true;
	const coverage = checked.get(name);
	return coverage === undefined ? checked.has(name) : !!status && fullSendCoverage(status) === coverage;
}

/** The recipients whose acknowledgment can still count for a write checked against `checked`. */
export const creditableRecipients = (checked: CheckedPeers, databaseName: string): ReplicationPeer[] =>
	getReplicationRecipients(databaseName).filter(({ name }) =>
		credits(checked, name, identifiedStatus(name, databaseName))
	);

const routeReceives = (replicates: any, name: string, databaseName: string): boolean =>
	replicates === true ||
	!!replicates?.receives ||
	routeEntriesIncludePeer(replicates?.receivesFrom, name, databaseName);

/** The recipients that can return this node's writes. A peer known only by a send-only route never does. */
export function getRecoveryPeers(databaseName: string): string[] {
	return identifiedRecipients(databaseName)
		.filter(({ name, row, route }) => row || routeReceives(route.replicates, name, databaseName))
		.map((peer) => peer.name);
}

export const routeOnlyPeerReturnsWrites = (name: string, databaseName: string): boolean =>
	routeReceives(routeOnlyPeer(name)?.replicates, name, databaseName);

/**
 * The peers a removal has to ask: every one the send gate would accept. This node's own row and a `sharded` database
 * entry say who is expected to subscribe, but a peer's own configuration can differ, so it answers for itself.
 * `notReceiving` names the others this node is configured to send to: they refuse it, or never connected under that
 * name. A node configured to send to nobody has no peer to ask.
 */
export function getDrainPeers(databaseName: string): { peers: string[]; notReceiving: string[] } {
	const peers: string[] = [];
	const notReceiving: string[] = [];
	if (!servesDatabase(env.get(CONFIG_PARAMS.REPLICATION_DATABASES), databaseName, () => true))
		return { peers, notReceiving };
	const thisNodeName = getThisNodeName();
	const selfReplicates = selfNodeReplicates(getHDBNodeTable().primaryStore, thisNodeName);
	let sends = false;
	for (const peer of knownPeers().peers) {
		const { name, route } = peer;
		const intended =
			routeAuthorizesSend(route?.replicates, name, databaseName) ?? ownRowSends(selfReplicates, name, databaseName);
		sends ||= intended || sendsDatabaseTo(peer, selfReplicates, thisNodeName, databaseName);
		if (sendsDatabaseTo(peer, true, thisNodeName, databaseName) && isIdentified(peer, databaseName)) peers.push(name);
		else if (intended) notReceiving.push(name);
	}
	return { peers: sends ? peers.sort() : [], notReceiving };
}
