/**
 * This module is responsible for managing the mapping of node/host names to node ids.
 */
import { logger } from '../utility/logging/logger.ts';
import { getThisNodeName } from '../server/nodeName.ts';
import { pack, unpack } from 'msgpackr';
import type { Database } from 'lmdb';
import { server } from '../server/Server.ts';
import { commitAuditMetadata } from './auditStore.ts';
import { isReadOnlyMode } from './readOnlyMode.ts';

const REMOTE_NODE_IDS = Symbol.for('remote-ids');
// Ids index the per-origin log array, which is walked slot by slot, so one far past any minted id is refused.
const MAX_OWN_NODE_ID = 0xffff;
/**
 * The id this database stores for its own node. Absent means 0, which every database that never set one
 * uses. An unusable number is refused: a silent 0 would relabel every row.
 */
function ownNodeIdOf(record: any): number {
	const ownNodeId = record.ownNodeId === undefined ? 0 : record.ownNodeId;
	if (!Number.isSafeInteger(ownNodeId) || ownNodeId < 0 || ownNodeId > MAX_OWN_NODE_ID)
		throw new Error(`The stored own node id ${ownNodeId} is not an integer from 0 to ${MAX_OWN_NODE_ID}`);
	return ownNodeId;
}
// Only a stored own id came from another database's numbering, where this name's id is a different node's.
function refuseNameHeldByAnotherId(nameToId: Record<string, number>, nodeName: string, ownNodeId: number) {
	if (ownNodeId !== 0 && nameToId?.[nodeName] !== undefined && nameToId[nodeName] !== ownNodeId)
		throw new Error(
			`Node name ${nodeName} is mapped to node id ${nameToId[nodeName]}, not this database's own node id ${ownNodeId}`
		);
}
/** Run on a root before it is published: a lazy check would first throw inside the detached log replay. */
export function assertStoredOwnNodeId(rootStore: any) {
	const stored = rootStore.getBinarySync(REMOTE_NODE_IDS);
	const record = stored ? unpack(stored) : null;
	if (!record) return;
	const ownNodeId = ownNodeIdOf(record);
	if (ownNodeId !== 0) refuseNameHeldByAnotherId(record.remoteNameToId, getThisNodeName(), ownNodeId);
}
export function mappedNames(stored: any): string[] {
	return Object.keys((stored ? unpack(stored) : null)?.remoteNameToId ?? {});
}
/** Every id the mapping in `stored` names, and the database's own id (0 when none is stored), named or not. */
export function mappedIds(stored: any): Set<number> {
	const record = stored ? unpack(stored) : null;
	return new Set<number>([record ? ownNodeIdOf(record) : 0, ...Object.values<number>(record?.remoteNameToId ?? {})]);
}
export function mintedIdOf(stored: any, nodeName: string): number | undefined {
	const nameToId = (stored ? unpack(stored) : null)?.remoteNameToId;
	return nameToId && Object.hasOwn(nameToId, nodeName) ? nameToId[nodeName] : undefined;
}
/**
 * The mapping a copy of `sourceName`'s database holds once `nodeName` owns it: every name keeps its id, and
 * `nodeName` takes the id the source already minted for it (a cluster names a joining node to its members
 * before it clones), else one nothing in the copy carries. Throws when the copy cannot say which id is the
 * source's.
 */
export function mappingForJoiningNode(stored: any, sourceName: string, nodeName: string) {
	const record = stored ? unpack(stored) : null;
	if (!record?.remoteNameToId) throw new Error('The copy has no node id mapping');
	const sourceId = ownNodeIdOf(record);
	const nameToId: Record<string, number> = record.remoteNameToId;
	if (nameToId[sourceName] !== sourceId)
		throw new Error(`The copy's own node id ${sourceId} is not mapped to ${sourceName}`);
	const minted = mintedIdOf(stored, nodeName);
	if (minted === sourceId) throw new Error(`Node name ${nodeName} holds the copy's own node id`);
	const ownNodeId = minted ?? nextNodeId(nameToId);
	if (ownNodeId > MAX_OWN_NODE_ID) throw new Error(`The copy has no node id left below ${MAX_OWN_NODE_ID}`);
	nameToId[nodeName] = ownNodeId;
	return { sourceId, ownNodeId, mapping: pack({ ...record, ownNodeId, nodeName }) };
}
function getIdMappingRecord(auditStore) {
	const stored = auditStore.getBinary(REMOTE_NODE_IDS);
	const idMappingRecord = (stored ? unpack(stored) : null) ?? { remoteNameToId: {} };
	idMappingRecord.nodeName = getThisNodeName();
	const ownNodeId = ownNodeIdOf(idMappingRecord);
	idMappingRecord.ownNodeId = ownNodeId;
	if (idMappingRecord.remoteNameToId[idMappingRecord.nodeName] === ownNodeId) return idMappingRecord;
	// a read-only database cannot record the takeover; the stored own id answers without it
	if (isReadOnlyMode()) {
		refuseNameHeldByAnotherId(idMappingRecord.remoteNameToId, idMappingRecord.nodeName, ownNodeId);
		return idMappingRecord;
	}
	// Take over the own id inside the mapping transaction: a plain write here would erase another worker's
	// mint. A previous host name holding it moves to a new id, whose sequence cursor starts from our last one.
	let reassignedId: number | undefined;
	idMappingRecord.remoteNameToId = updateIdMapping(auditStore, (nameToId, storedOwnNodeId) => {
		const nodeName = getThisNodeName();
		reassignedId = undefined;
		if (nameToId[nodeName] === storedOwnNodeId) return false;
		refuseNameHeldByAnotherId(nameToId, nodeName, storedOwnNodeId);
		for (const name in nameToId) {
			if (nameToId[name] === storedOwnNodeId) {
				reassignedId = nextNodeId(nameToId);
				nameToId[name] = reassignedId;
			}
		}
		nameToId[nodeName] = storedOwnNodeId;
		return true;
	});
	if (reassignedId !== undefined) {
		const seqKey = [Symbol.for('seq'), reassignedId];
		auditStore.rootStore.dbisDb.transactionSync(() => {
			// getSync (not get): a get() Promise on a RocksDB cache miss is truthy, so `!...get(seqKey)`
			// would be false and skip initializing the seq record for the reassigned node id.
			if (!(auditStore.rootStore.dbisDb as any).getSync(seqKey))
				auditStore.rootStore.dbisDb.putSync(seqKey, {
					seqId: lastTimeInAuditStore(auditStore) ?? 1,
					nodes: [],
				});
		});
	}
	return idMappingRecord;
}
export function exportIdMapping(auditStore) {
	return getIdMappingRecord(auditStore).remoteNameToId;
}

function nextNodeId(nameToId: Record<string, number>): number {
	let lastId = 0;
	for (const name in nameToId) {
		const id = nameToId[name];
		if (id > lastId) lastId = id;
	}
	return lastId + 1;
}

/**
 * One read-modify-write of the mapping under a store transaction, so two workers minting at once cannot
 * hand one id to two names or drop each other's additions. Returns the mapping as committed.
 */
function updateIdMapping(auditStore: any, mutate: (nameToId: Record<string, number>, ownNodeId: number) => boolean) {
	let record: any;
	commitAuditMetadata(
		auditStore,
		(read) => {
			const stored = read(REMOTE_NODE_IDS);
			record = (stored ? unpack(stored) : null) ?? { remoteNameToId: {} };
			record.nodeName = getThisNodeName();
			return mutate(record.remoteNameToId, ownNodeIdOf(record)) ? [[REMOTE_NODE_IDS, pack(record)]] : undefined;
		},
		'node id mapping'
	);
	// another worker may have made this change first, leaving this thread's cached names stale either way
	invalidateNodeNames(auditStore);
	return record.remoteNameToId as Record<string, number>;
}

function hasUnmappedName(remoteMapping: Record<string, number>, nameToId: Record<string, number>): boolean {
	for (const name in remoteMapping) if (nameToId[name] == undefined) return true;
	return false;
}

/**
 * Take the remote node's long id to short id mapping and create a map from the remote node's short id to the local node short id.
 */
export function remoteToLocalNodeId(remoteMapping: any, auditStore: any) {
	let nameToId = getIdMappingRecord(auditStore).remoteNameToId;
	if (hasUnmappedName(remoteMapping, nameToId)) {
		nameToId = updateIdMapping(auditStore, (stored) => {
			let nextId = nextNodeId(stored);
			let changed = false;
			for (const remoteNodeName in remoteMapping) {
				if (stored[remoteNodeName] != undefined) continue;
				stored[remoteNodeName] = nextId++;
				changed = true;
			}
			return changed;
		});
	}
	const remoteToLocalId = new Map();
	for (const remoteNodeName in remoteMapping)
		remoteToLocalId.set(remoteMapping[remoteNodeName], nameToId[remoteNodeName]);
	return remoteToLocalId;
}

export function getIdOfRemoteNode(remoteNodeName, auditStore) {
	let nameToId = getIdMappingRecord(auditStore).remoteNameToId;
	if (nameToId[remoteNodeName] == undefined) {
		nameToId = updateIdMapping(auditStore, (stored) => {
			if (stored[remoteNodeName] != undefined) return false;
			stored[remoteNodeName] = nextNodeId(stored);
			return true;
		});
	}
	const id = nameToId[remoteNodeName];
	logger.trace?.('The remote node name map', remoteNodeName, nameToId, id);
	return id;
}

/**
 * Get the last time that an audit record was added to the audit store
 * @param auditStore
 */
export function lastTimeInAuditStore(auditStore: Database) {
	for (const timestamp of auditStore.getKeys({
		limit: 1,
		reverse: true,
	})) {
		return timestamp;
	}
}
const THIS_NODE_ID_CONFIRM_MS = 1000;
const confirmedThisNode = new WeakMap<object, { name: string; id: number; confirmedAt: number }>();
export function getThisNodeId(auditStore: any) {
	// a table with no audit store has no id mapping, and nothing but id 0 to be
	if (!auditStore) return 0;
	const name = server.hostname;
	const confirmed = confirmedThisNode.get(auditStore);
	if (confirmed?.name === name && performance.now() - confirmed.confirmedAt < THIS_NODE_ID_CONFIRM_MS)
		return confirmed.id;
	const record = getIdMappingRecord(auditStore);
	let id = record.remoteNameToId?.[name];
	if (id !== record.ownNodeId && isReadOnlyMode()) id = record.ownNodeId;
	if (id === record.ownNodeId) confirmedThisNode.set(auditStore, { name, id, confirmedAt: performance.now() });
	return id;
}

// Inverted id -> name map. exportIdMapping() re-reads and unpacks the mapping record on every call,
// which is far too much per replicated entry on the apply thread; ids are stable once minted, so the
// inversion is cached and dropped wherever nameToId is written. Keyed per audit store because short
// ids are minted per database in first-seen order — id 1 names a different node in each one.
// Refresh window for a MISS. A hit is always trusted, but a miss cannot be: ids are minted by
// whichever worker first talks to a peer, and invalidation only reaches that worker's own copy — so
// a newly admitted node is absent from every other worker's map until it is rebuilt. Rebuilding on
// every miss would put a store read and unpack back on the apply thread for each unmapped entry, so
// misses re-read at most this often — short enough that a joining node loses at most a stray entry,
// long enough that a burst of unmapped ids cannot drive the store. `onMiss` records whether the
// cached map was built by a `rebuildOnMiss` caller, which is what bounds that caller to one read per
// window too rather than exempting it from the interval entirely.
const NODE_NAME_REFRESH_MS = 50;
const idToNodeName = new WeakMap<object, { names: Map<number, string>; refreshedAt: number; onMiss: boolean }>();
/** Drops this thread's cached view of the mapping; anything that writes the mapping record calls it. */
export function invalidateNodeNames(auditStore: any) {
	idToNodeName.delete(auditStore);
	confirmedThisNode.delete(auditStore);
}

/**
 * The node name a local short id refers to. Callers that must attribute a replicated entry to its
 * origin node need the globally stable name, not the id, which is assigned per node.
 */
export function getNodeNameForId(
	auditStore: any,
	nodeId: number | undefined,
	rebuildOnMiss = false
): string | undefined {
	if (typeof nodeId !== 'number' || !auditStore) return undefined;
	const cached = idToNodeName.get(auditStore);
	const hit = cached?.names.get(nodeId);
	if (hit !== undefined) return hit;
	const now = Date.now();
	// `rebuildOnMiss` is for entry classes whose loss costs more than the read: a dropped record lock
	// release leaves the home holding a grant until its own deadline, so a just-minted id is worth one
	// store read rather than up to `NODE_NAME_REFRESH_MS` of dropped entries. ONE read, though, not one
	// per entry — an id this map will never resolve (a node whose mapping was purged, an origin
	// relayed from a database that never minted one) is exactly the burst the interval exists to keep
	// off the apply thread, and a rebuild inside the window is not stale: a write to the mapping drops
	// this entry outright (`invalidateNodeNames`).
	if (cached && now - cached.refreshedAt < NODE_NAME_REFRESH_MS && (!rebuildOnMiss || cached.onMiss)) return undefined;
	const nameToId = exportIdMapping(auditStore);
	const names = new Map<number, string>();
	for (const name in nameToId) names.set(nameToId[name], name);
	idToNodeName.set(auditStore, { names, refreshedAt: now, onMiss: rebuildOnMiss });
	return names.get(nodeId);
}
