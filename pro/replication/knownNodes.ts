/**
 * This module is responsible for managing the list of known nodes in the network. This also tracks replication confirmation
 * when we want to ensure that a transaction has been replicated to multiple nodes before we confirm it.
 */
import { table, databaseEventsEmitter } from '../../resources/databases.ts';
import { forEachReplicatedDatabase } from './replicator.ts';
import { getThisNodeName } from '../../server/nodeName.ts';
import { replicationConfirmation, setReplicationConfirmationDefaults } from '../../resources/DatabaseTransaction.ts';
import { isMainThread } from 'worker_threads';
import { ClientError, ServerError } from '../../utility/errors/hdbError.js';
import * as env from '../../utility/environment/environmentManager.js';
import { CONFIG_PARAMS } from '../../utility/hdbTerms.ts';
import { logger } from '../../utility/logging/logger.ts';
import { isExplicitDatabaseSubscription, isReplicatedDatabase } from './replicatedDatabases.ts';
import {
	ACKED_CONFIRMATION_MARKER_POSITION,
	CONFIRMATION_MARKERS_SUPPORTED,
	CONFIRMATION_MARKERS_UNSUPPORTED,
	CONFIRMATION_STATUS_POSITION,
	PEER_CONFIRMATION_MARKERS_POSITION,
	REPLICATION_SHARED_STATUS_SLOTS,
	resetReplicationSharedStatus,
} from './sharedStatusSlots.ts';
import { createBackoff } from './backoff.ts';
import {
	deriveRegionTopology,
	topologyAllowsDirect,
	topologySignature,
	validRegion,
	type RegionTopology,
} from './regionTopology.ts';

type MaybePromise<T> = T | Promise<T>;

/**
 * A row in the system `hdb_nodes` table — the canonical {@link Node} shape plus an index signature for
 * the incidental extra fields some paths read (e.g. `authorization`). Reusing `Node` keeps it assignable
 * everywhere a `Node` is expected (`getNodeURL`, `server.nodes`, …).
 */
export interface NodeRecord extends Node {
	[key: string]: any;
}

/**
 * Typed view of the `hdb_nodes` primaryStore. It is RocksDB-capable, so `get()` returns a MaybePromise —
 * the record synchronously on a block-cache / memtable hit, but a *Promise* on a cache miss that needs a
 * disk read. Typing `get()` this way makes any SYNCHRONOUS consumption (e.g. `store.get(id)?.replicates`)
 * a compile error: use `getSync(id)` (forces the inline read) or `await` / `when` the result. LMDB is
 * always synchronous so its Promise arm is never taken at runtime, but the type keeps callers honest on
 * both engines. Other members fall through the index signature — this intentionally constrains only the
 * point-read path the MaybePromise hazard affects.
 */
export type NodeStore = {
	get(id: string, options?: any): MaybePromise<NodeRecord | undefined>;
	getSync(id: string, options?: any): NodeRecord | undefined;
	[key: string]: any;
};

interface HdbNodeTable {
	primaryStore: NodeStore;
	[key: string]: any;
}

let hdbNodeTable: HdbNodeTable | undefined;
server.nodes = [];

export function getHDBNodeTable(): HdbNodeTable {
	return (
		hdbNodeTable ||
		(hdbNodeTable = table({
			table: 'hdb_nodes',
			database: 'system',
			attributes: [
				{
					name: 'name',
					isPrimaryKey: true,
				},
				{
					attribute: 'subscriptions',
				},
				{
					attribute: 'system_info',
				},
				{
					attribute: 'url',
				},
				{
					attribute: 'routes',
				},
				{
					attribute: 'ca',
				},
				{
					attribute: 'ca_info',
				},
				{
					attribute: 'replicates',
				},
				{
					attribute: 'revoked_certificates',
				},
				{
					attribute: '__createdtime__',
				},
				{
					attribute: '__updatedtime__',
				},
			],
		}) as unknown as HdbNodeTable)
	);
}
export { REPLICATION_SHARED_STATUS_SLOTS };
export function getReplicationSharedStatus(
	auditStore: any,
	databaseName: string,
	node_name: string,
	callback?: () => void
) {
	// This buffer is process-local shared memory (shared across this node's threads via
	// getUserSharedBuffer, never persisted or sent across nodes), so growing it is safe: every caller goes
	// through this function, and a node runs a single version.
	return new Float64Array(
		auditStore.getUserSharedBuffer(
			['replicated', databaseName, node_name],
			new ArrayBuffer(REPLICATION_SHARED_STATUS_SLOTS * 8),
			callback && { callback }
		)
	);
}
// A node removed and re-added inside one process resolves the SAME buffer (harper-pro#431), so without
// this the new membership inherits the old one's state, liveness, close code and fire counts. Every field
// in it describes the membership that just left.
export function clearReplicationSharedStatus(auditStore: any, databaseName: string, node_name: string): boolean {
	if (!auditStore || !databaseName || !node_name) return false;
	resetReplicationSharedStatus(getReplicationSharedStatus(auditStore, databaseName, node_name));
	return true;
}
// If the async iterator for hdb_nodes throws or completes, the watcher used to die silently
// and the node lost the ability to (re)establish outbound replication subscriptions for the
// lifetime of the process. Run the watcher inside a restart loop so a single transient error
// (e.g. WebSocket close, schema mismatch, downstream throw) does not permanently disable
// node-update tracking. Per-event errors are caught individually so they cannot tear down
// the loop.
const NODE_WATCHER_RESTART_DELAY_MS = 1000;
// Cap the exponential backoff so a persistent failure (subscribe throws every time)
// doesn't run a tight 1s log+retry loop forever — back off up to 30s instead.
const NODE_WATCHER_MAX_DELAY_MS = 30_000;
// Acquiring a subscription does not prove the watcher stayed healthy long enough to reset its backoff.
const NODE_WATCHER_HEALTHY_UPTIME_MS = 10_000;
type WatcherOptions = {
	subscribe?: () => Promise<AsyncIterable<any>> | AsyncIterable<any>;
	processEvent?: (event: any, listener: (node: any, id: string) => void) => Promise<void> | void;
	restartDelayMs?: number;
	maxDelayMs?: number;
	maxRestarts?: number;
	healthyUptimeMs?: number;
	now?: () => number;
	random?: () => number;
	/** Runs after every subscribe that replaces an earlier one, whose events may have been missed. */
	onResubscribe?: () => void;
};

// Generation tokens guarding against duplicate node-update watchers (harper-pro#460). A
// `deploy_component` reload re-invokes `replicator.startOnMainThread` on the SAME already-resolved
// main-thread module instance; its `whenThreadsStarted.then()` fires again and calls
// `subscribeToNodeUpdates` → `runNodeUpdateWatcher` a second (third, …) time. Each call previously
// started an independent unbounded watcher loop and an extra forEachReplicatedDatabase chain,
// accumulating listeners across deploys (the observed `MaxListenersExceededWarning`) and double-
// processing every hdb_nodes event. We let only the most-recent watcher per logical purpose run:
// starting a new one for a given key bumps that key's generation, closes the prior iterator, and the
// older loop exits on its next turn. The key namespaces watchers so the two concurrent legitimate
// consumers (subscription management vs replication-confirmation tracking) don't supersede each
// other — only a re-invocation of the SAME consumer does.
const watcherGenerations = new Map<string, number>();
const watcherIterators = new Map<string, AsyncIterator<any>>();
const DEFAULT_WATCHER_KEY = 'default';

/** Stop the currently-running node-update watcher for `key` (if any). Idempotent. */
export function stopNodeUpdateWatcher(key: string = DEFAULT_WATCHER_KEY) {
	watcherGenerations.set(key, (watcherGenerations.get(key) ?? 0) + 1);
	const iterator = watcherIterators.get(key);
	watcherIterators.delete(key);
	// Closing the iterator breaks the `for await` the active loop is parked on; the generation bump
	// makes the loop exit instead of restarting even if the close races the next iteration.
	// `iterator.return()` can return a rejecting Promise (the underlying subscription may reject on
	// close); swallow it so superseding a watcher can't surface an unhandled rejection.
	Promise.resolve(iterator?.return?.(undefined)).catch((error) => {
		logger.error?.('Error closing node update watcher iterator', error);
	});
}

export async function runNodeUpdateWatcher(
	listener: (node: any, id: string) => void,
	options: WatcherOptions & { key?: string } = {}
): Promise<void> {
	// The watcher outlives the request that may have started it; a subscription made under that request's
	// user is registered for live re-authorization and revoked when the user can't read hdb_nodes.
	if (contextStorage.getStore() !== undefined) {
		return contextStorage.exit(() => runNodeUpdateWatcher(listener, options));
	}
	const subscribe = options.subscribe ?? (() => getHDBNodeTable().subscribe({}));
	const processEvent = options.processEvent ?? processNodeUpdateEvent;
	const restartDelayMs = options.restartDelayMs ?? NODE_WATCHER_RESTART_DELAY_MS;
	const maxDelayMs = options.maxDelayMs ?? NODE_WATCHER_MAX_DELAY_MS;
	const maxRestarts = options.maxRestarts ?? Infinity;
	const healthyUptimeMs = options.healthyUptimeMs ?? NODE_WATCHER_HEALTHY_UPTIME_MS;
	const now = options.now ?? (() => performance.now());
	const key = options.key ?? DEFAULT_WATCHER_KEY;
	// Supersede any watcher already running for this key so a reload doesn't stack a second loop
	// (harper-pro#460). Distinct keys (subscription vs confirmation) run concurrently and untouched.
	stopNodeUpdateWatcher(key);
	const generation = watcherGenerations.get(key) ?? 0;
	let restarts = 0;
	const backoff = createBackoff({
		initialMs: restartDelayMs,
		maxMs: maxDelayMs,
		random: options.random,
	});
	const isCurrent = () => generation === (watcherGenerations.get(key) ?? 0);
	while (restarts < maxRestarts && isCurrent()) {
		let liveSince: number | undefined;
		try {
			const events = await subscribe();
			if (!isCurrent()) break; // superseded while awaiting subscribe
			if (restarts > 0) {
				try {
					options.onResubscribe?.();
				} catch (error) {
					logger.error?.('Error reconciling known nodes after resubscribing to hdb_nodes', error);
				}
			}
			liveSince = now();
			const iterator = events[Symbol.asyncIterator]();
			watcherIterators.set(key, iterator);
			try {
				while (true) {
					const { value: event, done } = await iterator.next();
					if (done || !isCurrent()) break;
					try {
						await processEvent(event, listener);
					} catch (error) {
						// Don't let a single bad event tear down the watcher — log and continue.
						// Optional chaining: this `logger` is the level-conditional one, where
						// `.error` is undefined when the configured level filters it out, and an
						// uncaught TypeError here would defeat the whole recovery loop.
						logger.error?.('Error processing hdb_nodes update event', error);
					}
				}
			} finally {
				if (watcherIterators.get(key) === iterator) watcherIterators.delete(key);
			}
			if (!isCurrent()) break; // superseded — exit without restarting
			logger.warn?.('hdb_nodes subscription ended unexpectedly; restarting watcher');
		} catch (error) {
			if (!isCurrent()) break; // superseded watcher; iterator.return rejected
			logger.error?.('hdb_nodes watcher failed; restarting', error);
		}
		if (liveSince !== undefined && now() - liveSince >= healthyUptimeMs) backoff.reset();
		restarts++;
		if (restarts >= maxRestarts || !isCurrent()) return;
		const delay = backoff.nextDelay();
		if (delay === undefined) return;
		await new Promise((resolve) => setTimeout(resolve, delay).unref());
	}
}
/**
 * Raw existence check for an hdb_nodes record that does NOT decode the stored value.
 * A decode failure (e.g. stale msgpackr shared-structures, harper#1163 / harper-pro#352) must not
 * be misread as the record being absent: `primaryStore.get()` would throw/return undefined for an
 * undecodable-but-present row, so we probe via the scan path (`getKeys`) instead.
 */
export function nodeRecordPhysicallyExists(name: string): boolean {
	return storeRecordRangeVisible(getHDBNodeTable().primaryStore, name);
}

/**
 * Decide whether a change-stream event that carried *no usable decoded value* represents a
 * genuine node deletion. (Callers only reach this for a nullish value; an event with a
 * decoded value is always an upsert.) The ambiguity is only for `put`/`patch` events, where
 * a decode failure can produce a null value while the record still physically exists.
 * A `delete` event from the change stream is already the reliable signal that the record is
 * truly gone — the physical-existence check was overly conservative and caused genuine
 * `remove_node` deletes to be suppressed because LMDB/RocksDB reads open against an older
 * snapshot that predates the delete commit (harper#1163 regression).
 */
export function isGenuineNodeDeletion(eventType: string): boolean {
	return eventType === 'delete'; // put/patch with null value = decode failure; delete events are genuine
}

/**
 * An hdb_nodes record is a node descriptor object with a `name` (which is also the table's
 * primary key); lookups that return anything else (null, an empty array, an object missing
 * `name`) are corrupt or partial-decoded state and must not be treated as a matched peer.
 * Observed in the field as `[]` returned from `primaryStore.get()` for v4-era entries after
 * a partial v4 to v5 migration; without this guard, the cert-auth path in replicator.ts
 * treats the truthy `[]` as a match, short-circuits the IP fallback, and rejects valid
 * peers with 1008 Unauthorized.
 */
export function isValidNodeRecord(record: unknown): boolean {
	return !!record && typeof record === 'object' && !Array.isArray(record) && typeof (record as any).name === 'string';
}

/**
 * Resolve an hdb_nodes record for the replication auth path (cert common-name / IP lookup).
 *
 * Root cause of harper-pro#352 (field variant #345): during a rolling in-place v4→v5 upgrade, a
 * freshly-flipped node's replication auth path reads a peer's `hdb_nodes` row via the POINT lookup
 * (`primaryStore.get()`) very early at boot. A v5-era msgpackr *shared-structure* row can
 * transiently misread through that point-lookup path — yielding `[]` / a non-record (it does not
 * necessarily throw) — even though the row is present on disk and the table's shared structures are
 * present too. (Diagnosis: on the wedged node the local log replay had already completed and the
 * read-path structures key `[Symbol.for('structures'), 'hdb_nodes']` was present and valid; the
 * point decode simply loses a race with the `hdb_nodes` base-copy resync that re-encodes the row
 * against local structures and heals it within seconds. The SCAN path lists the key reliably the
 * whole time.) `isValidNodeRecord` then (correctly) refuses the misread — but on a replication
 * socket the "require credentials" fallback can never succeed, so the peer is rejected with cycling
 * 1008 Unauthorized and its post-flip writes strand at origin.
 *
 * The information the auth decision actually needs is the peer's `name`, which is the table's
 * primary key — and the SCAN path (`getKeys`/`getRange`) lists that key reliably even while the
 * point decode transiently fails. So when the point lookup yields no valid record but the key is
 * range-visible (a known peer), reconstruct a minimal node descriptor from the key. This is safe:
 * the connection's certificate is independently validated by TLS and `verifyCertificate` in
 * replicator.ts before this record is consulted, and the hostname must already be a range-visible
 * known node to be reconstructed at all — we are not inventing a peer, we are recovering the
 * identity of one whose descriptor transiently failed to decode; the full record self-heals on the
 * next decodable update.
 *
 * Note: keying the reconstruction off range-visibility (not the point-lookup `doesExist`/`get`) is
 * deliberate — the point lookup is exactly the path that misreads, so depending on it would leave
 * the wedge open in the observed failure shape.
 *
 * (Separate, latent: `replayLogs` persists replication-applied structure updates under the plain
 * key `Symbol.for('structures')`, which the RocksDB decode path — composite `[Symbol.for('structures'),
 * name]` — never reads. Not the proximate trigger here, tracked separately.)
 *
 * Returns a valid node record, or `undefined` when the hostname is genuinely unknown (not range-
 * visible and no route). `isValidNodeRecord` is retained as defense-in-depth at the call sites.
 */
export function readNodeForAuth(name: string, routeRecord?: any): any {
	return resolveNodeForAuth(getHDBNodeTable().primaryStore, name, routeRecord);
}

/**
 * Pure resolution logic for {@link readNodeForAuth}, taking the store explicitly so it can be
 * unit-tested against a real (or fake) store without standing up a server. See readNodeForAuth
 * for the full root-cause rationale (harper-pro#352).
 */
export function resolveNodeForAuth(store: any, name: string, routeRecord?: any): any {
	let record: any;
	try {
		// Synchronous point read. RocksDB get() is a MaybePromise (a Promise on a block-cache miss);
		// an un-awaited get() would return a pending Promise that isValidNodeRecord rejects, stranding
		// the peer. getSync forces the inline read. See selfNodeReplicates.
		record = store.getSync(name);
	} catch {
		// Defensive: a read error here falls through to the range-visibility check rather than
		// treating the peer as unknown.
		record = undefined;
	}
	if (isValidNodeRecord(record)) return record;
	// A static-route record (from replication.routes config) is already a valid descriptor and
	// carries fields the reconstructed minimal record cannot (e.g. revoked_certificates) — prefer it.
	if (isValidNodeRecord(routeRecord)) return routeRecord;
	// The point lookup yielded no valid record. If the key is RANGE-VISIBLE (the scan path reliably
	// lists v5-era rows even while the point decode transiently misreads — harper-pro#352), this is
	// a known peer: reconstruct its identity from the key so a cryptographically-validated peer is
	// not stranded by a transiently-undecodable descriptor.
	if (storeRecordRangeVisible(store, name)) {
		logger.warn?.(
			'hdb_nodes record for',
			name,
			'did not resolve to a valid node descriptor on the (synchronous) point lookup but is range-visible. Authorizing the peer by its certificate-validated name (defense-in-depth; the connection is independently TLS-validated). This path should be rare now that the point read is synchronous (see harper-pro#470).'
		);
		return { name };
	}
	return undefined;
}

/**
 * Reconstruct a minimal node descriptor from an hdb_nodes key whose stored value failed to decode,
 * for the OUTBOUND subscription path (harper-pro#460). Returns `undefined` when the key is not a
 * usable peer name (so the caller keeps skipping it).
 *
 * Background: `resolveNodeForAuth` recovers a `{ name }` descriptor for the *inbound* auth path so a
 * cert-validated peer is accepted when its row transiently fails to decode. But that fallback is
 * never reached by the *outbound* path — `subscribeToNodeUpdates` and the `processNodeUpdateEvent`
 * put-path simply did `if (!node) continue` / dropped the event, so a follower whose replicated
 * `hdb_nodes` rows decode to null at subscription-scan time (the state a `deploy_component`
 * worker-reload leaves them in: the scan re-fires on the already-resolved main-thread module with no
 * base-copy) built ZERO outbound subscriptions and silently stopped receiving replicated writes.
 *
 * The minimal descriptor mirrors `resolveNodeForAuth`'s `{ name }` but additionally sets
 * `replicates: true`: unlike the auth path (which only needs the identity), the subscription path
 * gates on `node.replicates` (see `shouldReplicateFromNode` and the early-return in
 * `subscriptionManager.onNodeUpdate`). Without it the reconstructed node would be filtered out and no
 * subscription created. `replicates: true` is the cluster default (it is what `ensureThisNode` and
 * the route defaulting write) and `getNodeURL` already falls back to `wss://<name>:9933`, so the
 * outbound subscription is re-established from the key alone. This is a recovery descriptor: the next
 * decodable `hdb_nodes` update replaces it with the full record (carrying url/shard/subscriptions/etc.).
 */
export function reconstructNodeFromKey(key: unknown): { name: string; replicates: true } | undefined {
	if (typeof key !== 'string' || key.length === 0) return undefined;
	return { name: key, replicates: true };
}

/**
 * Merge a decode-recovery descriptor (from reconstructNodeFromKey — key + `replicates: true`) with the
 * last-known in-memory node record. The reconstruct only knows the key, so it defaults `replicates:
 * true` (full mesh). When we still hold the peer's last decoded DIRECTIONAL `replicates` object, that
 * is authoritative — otherwise a transient decode miss of a constrained peer's row would briefly widen
 * the topology back to a full mesh (the peer's directional record says "don't connect me to everyone",
 * but the reconstruct would re-advertise `true` until the next decodable event). A legacy boolean
 * `replicates` on the old record is left to the reconstruct's `true`. systemdb-routing / harper-pro#460.
 */
export function mergeReconstructedNode(reconstructed: any, oldNode: any): any {
	if (!oldNode) return reconstructed;
	const merged = { ...oldNode, ...reconstructed };
	if (oldNode.replicates && typeof oldNode.replicates === 'object') merged.replicates = oldNode.replicates;
	return merged;
}

/**
 * Existence probe for an hdb_nodes key that prefers the RANGE/scan path. A v5-era shared-structure
 * row can transiently misread to `[]`/null through the point lookup (`doesExist`/`get`) at early
 * boot (harper-pro#352), but `getKeys` lists the key reliably because it never decodes the value.
 * Falls back to point checks only if `getKeys` is unavailable.
 */
function storeRecordRangeVisible(store: any, name: string): boolean {
	if (typeof store.getKeys === 'function') {
		try {
			for (const key of store.getKeys({ start: name, limit: 1 })) {
				return key === name;
			}
			return false;
		} catch {
			// fall through to point checks
		}
	}
	if (typeof store.doesExist === 'function' && store.doesExist(name)) return true;
	if (typeof store.getBinaryFast === 'function' && store.getBinaryFast(name) != null) return true;
	try {
		// Synchronous read: RocksDB get() is a MaybePromise; an un-awaited get() would return a
		// truthy Promise on a cache miss, making an absent key look present. See selfNodeReplicates.
		return store.getSync(name) != null;
	} catch {
		return true;
	}
}

async function processNodeUpdateEvent(event: any, listener: (node: any, id: string) => void) {
	if (event.type === 'reload') {
		// A copyApply base copy back-filled hdb_nodes as snapshots with no per-row change events
		// (harper-pro#489). Re-scan the whole table and fire the listener for every node so outbound
		// replication connections are (re)established to the peers that arrived via the bulk copy.
		logger.debug?.('hdb_nodes reload marker received; rescanning known nodes');
		rebuildKnownNodes(listener);
		return;
	}
	// remove any nodes that have been updated or deleted
	const node_name = event?.value?.name || event?.id;
	logger.debug?.('adding node', node_name, 'on  node', getThisNodeName(), ' on process', process.pid);
	// Capture the prior in-memory node before we drop it, so a transient decode miss can be
	// reconstructed WITH its connection fields (url/shard/ca/etc.) instead of a bare {name}
	// (harper-pro#460 review). name + replicates from the reconstruct still win on merge.
	const oldNode = server.nodes.find((node) => node && node.name !== undefined && node.name === node_name);
	server.nodes = server.nodes.filter((node) => node && node.name !== node_name);
	if (event.type === 'put' && node_name !== getThisNodeName()) {
		// add any new nodes
		if (event.value) server.nodes.push(event.value);
		else {
			// put event with no decodable value — reconstruct a minimal descriptor from the key so
			// server.nodes (and the outbound subscription fired below) still reflect the peer
			// (harper-pro#460). A genuine delete is handled separately via isGenuineNodeDeletion.
			let reconstructed = reconstructNodeFromKey(node_name);
			if (reconstructed) reconstructed = mergeReconstructedNode(reconstructed, oldNode);
			// Cast: this is a deliberate partial recovery descriptor (name + replicates, plus any
			// enriched fields from oldNode); the next decodable update supplies the rest.
			if (reconstructed) server.nodes.push(reconstructed as any);
			else console.error('Invalid node update event', event);
		}
	} else if (event.type === 'patch' && node_name !== getThisNodeName() && event.value?.isLeader !== undefined) {
		// add_node { isLeader: true } reaches us as a patch event; read the merged
		// record so server.nodes reflects the full record (including isLeader). Sync read
		// (getSync): RocksDB get() is a MaybePromise (Promise on a block-cache miss); an un-awaited
		// get() here would push a pending Promise into server.nodes. See selfNodeReplicates.
		const fullRecord = getHDBNodeTable().primaryStore.getSync(node_name);
		if (fullRecord) server.nodes.push(fullRecord as any);
	}
}

/** A row whose call throws is not counted as told, so the next event retries it without holding up the others. */
function notifyNodeListener(
	listener: (node: any, id: string) => void,
	rows: Map<string, any>,
	id?: string,
	deleted?: boolean
) {
	const previous = deliveredNodeNames.get(listener) ?? new Set();
	const delivered = new Set(previous);
	deliveredNodeNames.set(listener, delivered);
	for (const name of previous) {
		if (!rows.has(name) && notifyOne(listener, undefined, name)) delivered.delete(name);
	}
	for (const [name, node] of rows) {
		if (id !== undefined && name !== id && previous.has(name)) continue;
		delivered.delete(name);
		if (notifyOne(listener, node, name)) delivered.add(name);
	}
	if (deleted && id !== undefined && !rows.has(id) && !previous.has(id)) notifyOne(listener, undefined, id);
}

let publishedRows = new Map<string, any>();

/**
 * Core delivers an event only after its commit, resetting LMDB's read transaction first, so the scan already
 * holds the event's write; a genuine delete still removes its row whatever the scan read (see
 * isGenuineNodeDeletion). A row reconstructed from its key after a decode miss takes the event's own decoded
 * record when that is not older, else keeps the fields it was last published with (harper-pro#460).
 */
function publishKnownNodes(event?: any): Map<string, any> {
	const id = event?.id ?? event?.value?.name;
	const decoded = event?.type === 'put' && isValidNodeRecord(event.value) ? event.value : undefined;
	const rows = new Map<string, any>();
	scanNodesForSubscription(getHDBNodeTable().primaryStore, (node, key, version) => {
		// url distinguishes a full record from a reconstructNodeFromKey stub, keeping its freshly decoded replicates
		if (!node.url) {
			if (decoded && key === id && !(version > event.version)) node = decoded;
			else if (publishedRows.has(key)) node = mergeReconstructedNode(node, publishedRows.get(key));
		}
		rows.set(key, node);
	});
	if (event && isGenuineNodeDeletion(event.type)) rows.delete(id);
	const thisNodeName = getThisNodeName();
	const nodes = [];
	const shards = new Map();
	for (const node of rows.values()) {
		if (node.name === undefined || node.name !== thisNodeName) nodes.push(node);
		if (node.shard != undefined) {
			let nodesForShard = shards.get(node.shard);
			if (!nodesForShard) shards.set(node.shard, (nodesForShard = []));
			nodesForShard.push(node);
		}
	}
	server.nodes = nodes;
	server.shards = shards;
	if (event.type === 'put' || event.type === 'delete') {
		if (event.value != null) {
			// normal upsert with a decoded value
			listener(event.value, event.id);
		} else if (isGenuineNodeDeletion(event.type)) {
			// genuine deletion — forward the nullish value so the listener tears the node down
			listener(event.value, event.id);
		} else {
			// A put/patch with no decodable value is a transient decode failure (e.g. stale
			// msgpackr shared-structures, harper#1163) — NOT a node removal. We must NOT forward the
			// nullish value (onNodeUpdate would treat it as a deletion and unsubscribe the peer from
			// every database). But dropping it entirely left a put-event-driven peer with no outbound
			// subscription (harper-pro#460). Reconstruct a minimal descriptor from the key and forward
			// THAT instead, so the outbound subscription is (re)created; the next decodable event
			// replaces it with the full record.
			let reconstructed = reconstructNodeFromKey(event.id);
			if (reconstructed) reconstructed = mergeReconstructedNode(reconstructed, oldNode);
			if (reconstructed) {
				logger.warn?.(
					'hdb_nodes change event for',
					event.id,
					'had no decodable value; subscribing to the peer by name so outbound replication is not lost (see harper-pro#460), treating it as a transient decode failure (see harper#1163), not a node deletion'
				);
				listener(reconstructed, event.id);
			} else {
				logger.warn?.(
					'hdb_nodes change event for',
					event.id,
					'had no decodable value and no usable key; treating as a transient decode failure (see harper#1163), not a node deletion'
				);
			}
		}
	} else if (event.type === 'patch' && event.value?.isLeader !== undefined) {
		// isLeader patches need to drive subscription bootstrap; pass the merged record.
		// Sync read (getSync) — RocksDB get() is a MaybePromise; see selfNodeReplicates.
		const fullRecord = getHDBNodeTable().primaryStore.getSync(event.id);
		if (fullRecord) listener(fullRecord, event.id);
	}
}
/**
 * Distinguish a genuine `remove_node` tombstone from a transient decode failure for a range-visible
 * hdb_nodes row whose scan value was nullish (harper-pro#460 review). A deleted node leaves a row
 * whose POINT lookup returns `null` cleanly (the startup path in subscriptionManager already keys off
 * `primaryStore.get(name) === null` to mean "previously deleted, do not recreate"). A decode failure
 * instead THROWS from the point lookup (missing shared structure — the #352/#1163 misread) or yields
 * a present-but-invalid value. So: a clean `null` ⇒ `'deleted'` (skip, must NOT revive a removed
 * peer); a throw or any non-null point result ⇒ `'decode-failure'` (reconstruct so outbound
 * replication survives). Returns the point-looked-up record too, so a point lookup that succeeds
 * where the range value was null can be used directly.
 */
export function probeNodeRow(store: any, key: unknown): { outcome: 'deleted' | 'decode-failure'; record?: any } {
	let record: any;
	try {
		// Synchronous read: RocksDB get() is a MaybePromise. An un-awaited get() returns Promise<null>
		// for a tombstone on a cache miss, so `record == null` would be false and a removed node would
		// be misclassified as a decode-failure and revived. getSync forces the inline read. See #470.
		record = store.getSync(key);
	} catch {
		// present-but-undecodable row → decode failure, reconstruct.
		return { outcome: 'decode-failure' };
	}
	// A clean null is a genuine tombstone (removed node); undefined means physically absent. Either
	// way there is no live peer here — do not reconstruct.
	if (record == null) return { outcome: 'deleted' };
	// The point lookup returned something present (a valid record, or a misread `[]`/partial). Treat
	// it as still-present: a valid record is used directly; an invalid-but-present value reconstructs.
	return { outcome: 'decode-failure', record };
}

/**
 * Sentinel returned by {@link resolveNodeForSendAuth} for an hdb_nodes event that carries no
 * authorization decision — the watcher must leave the connection alone rather than tear it down.
 */
export const SEND_AUTH_UNCHANGED = Symbol('send-auth-unchanged');

/**
 * Resolve the hdb_nodes record that the dynamic send-authorization watch (replicationConnection's
 * per-subscriber `getHDBNodeTable().subscribe(name)` loop) should evaluate for one change event.
 *
 * The decision must NEVER be keyed off `event.value`, because several event shapes legitimately carry
 * no `replicates` field for a peer that is replicating perfectly well:
 *   - a whole-table `reload` marker (emitted when a copyApply base copy back-fills hdb_nodes) is fanned
 *     out to EVERY subscriber on the table with a null id and no value — see transactionBroadcast's
 *     reload branch. Every node joining/cloning into a cluster base-copies the system database, so this
 *     fired mid-formation and closed every live connection with a spurious
 *     `1008 Unauthorized database subscription` roughly 1ms after the marker landed;
 *   - a `patch` carries only the patched fields (`add_node`'s `{ isLeader: true }`), never `replicates`;
 *   - a transient decode failure yields a nullish value for a row that is still present
 *     (harper#1163 / harper-pro#352).
 * This is the same invariant {@link processNodeUpdateEvent} already enforces on the subscription path:
 * an event with no decodable value is not a node removal.
 *
 * So read the authoritative row instead: a clean tombstone (`probe` outcome `'deleted'`) de-authorizes
 * (returns `undefined`), a present-and-valid row is evaluated as usual, and a present-but-undecodable
 * row returns {@link SEND_AUTH_UNCHANGED} so a decode blip cannot knock a peer offline. `probe` is
 * injected so this stays unit-testable without a live store.
 *
 * A genuine `delete` event is NOT resolved here — the caller short-circuits it via
 * {@link isGenuineNodeDeletion}, because a point read can be served from a snapshot that predates the
 * delete commit (harper#1163) and would hand back the still-authorizing row. Nor does
 * SEND_AUTH_UNCHANGED mean "authorized forever": the caller re-probes for a bounded grace period and
 * then fails closed, so a revocation carried by an undecodable write cannot be missed indefinitely.
 */
export function resolveNodeForSendAuth(
	name: string,
	probe: (key: unknown) => { outcome: 'deleted' | 'decode-failure'; record?: any } = (key) =>
		probeNodeRow(getHDBNodeTable().primaryStore, key)
): any | typeof SEND_AUTH_UNCHANGED {
	const { outcome, record } = probe(name);
	if (outcome === 'deleted') return undefined;
	return isValidNodeRecord(record) ? record : SEND_AUTH_UNCHANGED;
}

/**
 * Resolve the node descriptor to use for one hdb_nodes scan entry on the OUTBOUND subscription path.
 * Returns the decoded record when valid; when the value is nullish, `probe` distinguishes a genuine
 * tombstone (returns `undefined` → skip, harper-pro#460 review) from a transient decode failure
 * (reconstructs a minimal descriptor so the outbound subscription is still created — harper-pro#460/
 * #352). Returns `undefined` when there is no usable key (truly skip).
 *
 * `probe` is injected so this stays unit-testable without a live store; scanNodesForSubscription
 * supplies the store-backed {@link probeNodeRow}.
 */
export function resolveScannedNode(
	value: any,
	key: unknown,
	probe?: (key: unknown) => { outcome: 'deleted' | 'decode-failure'; record?: any }
): any {
	if (value) return value;
	// No probe (legacy/pure call): preserve the original reconstruct-on-null behavior.
	if (!probe) return reconstructNodeFromKey(key);
	const { outcome, record } = probe(key);
	if (outcome === 'deleted') return undefined; // genuine tombstone — do not revive a removed node
	if (record && isValidNodeRecord(record)) return record; // point lookup recovered the real record
	return reconstructNodeFromKey(key);
}

const undecodedRowsWarned = new Set<unknown>();

/**
 * Iterate the hdb_nodes range and drive `onNode(node, key)` for each peer, reconstructing a minimal
 * descriptor for any range-visible-but-undecodable row while skipping genuine tombstones
 * (harper-pro#460). Takes the store explicitly so it can be unit-tested against a fake/real store
 * without standing up a server. publishKnownNodes owns the `server` bookkeeping.
 */
export function scanNodesForSubscription(store: any, onNode: (node: any, key: any, version?: number) => void) {
	for (const entry of store.getRange({ versions: true })) {
		const { value, key, version } = entry;
		const node = resolveScannedNode(value, key, (probeKey) => probeNodeRow(store, probeKey));
		if (!node) continue;
		if (value) undecodedRowsWarned.delete(key);
		else {
			const log = undecodedRowsWarned.has(key) ? logger.trace : logger.warn;
			undecodedRowsWarned.add(key);
			log?.(
				'hdb_nodes record for',
				key,
				'did not decode to a live record at the subscription scan but is present (not a tombstone); subscribing to the peer so outbound replication is not lost (see harper-pro#460). The full record self-heals on the next decodable update.'
			);
		}
		onNode(node, key, version);
	}
}

export function subscribeToNodeUpdates(listener: (node: any, id: string) => void, watcherKey?: string): void {
	// the initial scan runs the listener, which sets up process-lifetime watchers of its own
	if (contextStorage.getStore() !== undefined) {
		contextStorage.exit(() => subscribeToNodeUpdates(listener, watcherKey));
		return;
	}
	// `watcherKey` namespaces the underlying watcher so a re-invocation of the SAME caller (e.g. a
	// deploy_component reload re-running startOnMainThread, harper-pro#460) supersedes its prior
	// watcher instead of stacking one, while the two distinct callers (subscription management vs
	// replication-confirmation tracking) keep independent concurrent watchers.
	runNodeUpdateWatcher(listener, { key: watcherKey, onResubscribe: () => rebuildKnownNodes(listener) });
	rebuildKnownNodes(listener);
	logger.debug?.(
		'Known nodes at startup',
		server.nodes.map((node) => node.name)
	);
}

/**
 * Rebuild server.nodes / server.shards from a full hdb_nodes scan, firing `listener` for every node. Drives the
 * initial subscription scan and the reaction to a table-reload marker after a copyApply base copy of the system
 * DB, whose per-row snapshot writes carry no change events (harper-pro#489).
 */
function rebuildKnownNodes(listener: (node: any, id: string) => void) {
	notifyNodeListener(listener, publishKnownNodes());
}

export function shouldReplicateFromNode(node: Node, databaseName: string) {
	const databaseReplications: string | Array<string | { name: string; sharded?: boolean }> = env.get(
		CONFIG_PARAMS.REPLICATION_DATABASES
	);
	// When this peer is our leader, the database may not exist locally yet — that's the
	// whole point of the full-table copy bootstrap. Skip the local-presence precondition
	// so the subscription can be scheduled and the leader can push records (and schema)
	// to create the database on this node.
	const hasLocalDatabase = !!databases[databaseName] || !!node.isLeader;
	// The *receive* decision ("do we receive from this peer"). Prefer this node's config-route
	// directionality (`replication.routes[].replicates`), which expresses the edge from our side as
	// `receives`/`receivesFrom`. Only when no config route is present do we fall back to the peer's
	// hdb_nodes record, which encodes the same edge from the sender's side as `sends`/`sendsTo` (set
	// via add_node). The two encodings are NOT interchangeable — we must never read receivesFrom off
	// an hdb_nodes object — so the config route is carried on a DISTINCT `configRouteReplicates`
	// field (see subscriptionManager.onDatabase), kept separate from `routeReplicates` (which falls
	// back to hdb_nodes for table-exclusion). harper-pro#498.
	// Only the directional OBJECT form ({ sends, receives, sendsTo, receivesFrom }) drives this gate —
	// that is the controlled-flow config #498 is about. A boolean route (full-replication `true`, or the
	// `false` that iterateRoutes normalizes a subscriptions-only route to) is left to the existing
	// hdb_nodes + `node.subscriptions` path below, so selective-subscription routes are unaffected.
	const configRoute = (node as any).configRouteReplicates;
	let peerFeedsUs;
	if (configRoute && typeof configRoute === 'object') {
		peerFeedsUs = configRoute.receives || routeEntriesIncludePeer(configRoute.receivesFrom, node.name, databaseName);
	} else {
		peerFeedsUs =
			typeof node.replicates === 'object'
				? node.replicates?.sends ||
					node.replicates?.sendsTo?.some?.((sendsTo) =>
						typeof sendsTo === 'object'
							? (!sendsTo.target || sendsTo.target === getThisNodeName()) &&
								(!sendsTo.database || sendsTo.database === databaseName)
							: sendsTo === getThisNodeName()
					)
				: node.replicates;
	}
	return (
		(peerFeedsUs &&
			hasLocalDatabase &&
			isReplicatedDatabase(
				databaseReplications,
				databaseName,
				() => node.shard === env.get(CONFIG_PARAMS.REPLICATION_SHARD),
				false
			) &&
			selfNodeReplicates(getHDBNodeTable().primaryStore, getThisNodeName())) ||
		isExplicitDatabaseSubscription(node.subscriptions, databaseName)
	);
}

/**
 * Read this node's own `replicates` flag from its hdb_nodes self-record. This is the "does THIS node
 * participate in replication at all" gate at the end of {@link shouldReplicateFromNode}; it is consulted
 * by BOTH the wedge backstop (findWedgedNodeUrls -> reconcileWorkers) and the onDatabase re-subscribe
 * path, in synchronous contexts (the `isDesired` filter, the change-stream listener).
 *
 * It MUST use the synchronous point read. The system database is RocksDB, whose `get()` returns a
 * `MaybePromise`: the value synchronously when the row is in the block cache / memtable, but a `Promise`
 * on a cache miss that needs a disk read. An un-awaited `get()` therefore works only while `system` is
 * small enough that this row stays cached; once `system` grows past block-cache size the row is evicted,
 * `get()` returns a Promise, and `(promise)?.replicates` silently becomes `undefined` — disabling ALL
 * replication recovery for a still-desired peer (the observed preprod wedge, where the self row read as
 * an empty object that was actually a pending Promise). `getSync()` forces the synchronous read (doing
 * the disk read inline on a cache miss), which is what these sync callers require.
 *
 * A deleted/absent self-record yields `null`/`undefined` (`?.` -> falsy), which is correct; a genuine
 * `replicates: false` is preserved. Store is passed explicitly so it stays unit-testable.
 */
export function selfNodeReplicates(store: any, name: string): any {
	return store.getSync(name)?.replicates;
}

const replicationConfirmationFloat64s = new Map<string, Map<string, Float64Array>>();
/** Ensure that the shared user buffers are instantiated so we can communicate through them
 */

type AwaitingReplication = {
	txnTime: number;
	marker: number;
	onConfirm: (nodeName: string) => void;
	settled: boolean;
};

/**
 * Per database: `[latest marker, waiters]`. A marker taken after a write commits is acknowledged by a capable peer
 * only once that peer has committed every frame its sender sent before a pass that began after the marker was
 * taken, so it proves this write's delivery whatever order keys committed in. The key maximum in
 * `CONFIRMATION_STATUS_POSITION` cannot (harper-pro#1351).
 */
const CONFIRMATION_DEMAND_KEY = 'replication-confirmation-demand';
export const DEMAND_MARKER = 0;
export const DEMAND_WAITERS = 1;
export function confirmationDemand(auditStore: any, databaseName: string, callback?: () => void) {
	const buffer = auditStore.getUserSharedBuffer(
		[CONFIRMATION_DEMAND_KEY, databaseName],
		new ArrayBuffer(16),
		callback && { callback }
	);
	return { words: new BigInt64Array(buffer), buffer };
}

function peerConfirms(status: Float64Array, waiter: { txnTime: number; marker: number }): boolean {
	const support = status[PEER_CONFIRMATION_MARKERS_POSITION];
	if (support === CONFIRMATION_MARKERS_SUPPORTED)
		return waiter.marker > 0 && status[ACKED_CONFIRMATION_MARKER_POSITION] >= waiter.marker;
	// a peer that cannot acknowledge markers keeps the key rule, since refusing it would hold a confirmation whose count
	// needs such a peer to its timeout; one not yet known counts once it is
	return support === CONFIRMATION_MARKERS_UNSUPPORTED && status[CONFIRMATION_STATUS_POSITION] >= waiter.txnTime;
}
// A Set, not an array: both settle paths (confirmed, and timed out — see createConfirmationWaiter)
// remove their own entry the instant they settle, via `.delete(entry)`. That's an O(1) operation on a
// Set regardless of how many other waiters are pending, unlike an array (indexOf+splice is O(n), and
// doing that from inside a for-of over the same array is unsafe — see harper-pro#213's review history
// below). It also means every entry's lifetime is bounded by its own settlement, never by whether some
// unrelated later event happens to sweep it up — the earlier revisions of this fix that deferred
// timeout cleanup to "whenever the next confirmation notification arrives" could still leak entries
// forever against a peer that never sends another update.
export let commitsAwaitingReplication: Map<string, Set<AwaitingReplication>>;

/**
 * The names of peers that, per their last-known replicated-time shared status, have already
 * applied `txnTime` for `databaseName` — i.e. confirmations that landed before a waiter for this
 * write registered. `notifyConfirmedWaiters` only fires on the NEXT status update for a peer, so
 * a peer that already crossed `txnTime` before we start waiting will never re-cross it — its ack
 * would otherwise be silently missed and a fully-replicated write would time out anyway
 * (see `createConfirmationWaiter`, called with this as `alreadyConfirmedPeers`).
 *
 * Returns names, not a count (harper-pro#633 review): the seed and `notifyConfirmedWaiters` both
 * feed the same per-peer `Set` on the waiter entry, so a peer whose watcher callback fires *after*
 * this seed already counted it — a real race, since the shared-buffer write and the JS watcher
 * callback that reacts to it are not atomic — contributes the same name twice and is naturally
 * deduplicated by `Set.add`, instead of incrementing a bare counter twice for one peer.
 *
 * Takes the map explicitly (mirrors `notifyConfirmedWaiters` taking `awaiting`) so it's
 * unit-testable without the module's live `replicationConfirmationFloat64s` state.
 */
export function countAlreadyConfirmedPeers(
	confirmationsByNode: Map<string, Map<string, Float64Array>>,
	databaseName: string,
	txnTime: number,
	marker = 0
): Set<string> {
	const confirmedPeers = new Set<string>();
	for (const [nodeName, confirmationsForNode] of confirmationsByNode) {
		const replicatedTime = confirmationsForNode.get(databaseName);
		if (replicatedTime && peerConfirms(replicatedTime, { txnTime, marker })) confirmedPeers.add(nodeName);
	}
	return confirmedPeers;
}

// How long a `replicatedConfirmation` write waits for the requested number of peer acks before
// giving up. Without a bound, a confirmation that never arrives (e.g. `replicateTo` naming a peer
// that never applies this specific write, a peer that drops its connection mid-wait, or any other
// gap between the requested count and what actually gets acked) hangs the request forever — the
// promise below had no reject path at all (harper-pro#213).
// An unset explicit timeout covers the blob transfer window; automatic handoffs have their own bound.
const confirmationTimeouts = new Map<boolean, { raw: unknown; fallback: number; value: number }>();
const warnedConfirmationTimeouts = new Set<string>();
function replicationConfirmationTimeout(automatic = false): number {
	const key = automatic
		? CONFIG_PARAMS.REPLICATION_SHARDINGCONFIRMATIONTIMEOUT
		: CONFIG_PARAMS.REPLICATION_CONFIRMATIONTIMEOUT;
	const raw = env.get(key);
	const blobTimeout = automatic ? 0 : Number(env.get(CONFIG_PARAMS.REPLICATION_BLOBTIMEOUT));
	const fallback = automatic ? 30000 : Math.max(900000, blobTimeout > 0 && blobTimeout <= 2147483647 ? blobTimeout : 0);
	const cached = confirmationTimeouts.get(automatic);
	if (cached && Object.is(cached.raw, raw) && cached.fallback === fallback) return cached.value;
	let value = raw === undefined ? fallback : Number(raw);
	if (
		!Number.isInteger(value) ||
		value <= 0 ||
		value > 2147483647 ||
		(raw !== undefined && typeof raw !== 'number' && typeof raw !== 'string')
	) {
		const warning = `${key}:${String(raw)}`;
		if (!warnedConfirmationTimeouts.has(warning)) {
			warnedConfirmationTimeouts.add(warning);
			logger.warn?.(`Invalid ${key}; using ${fallback}ms`);
		}
		value = fallback;
	}
	confirmationTimeouts.set(automatic, { raw, fallback, value });
	return value;
}

/**
 * Fire `onConfirm(nodeName)` for every waiter in `awaiting` that `nodeName`'s status now confirms (`peerConfirms`).
 * Each waiter removes itself from `awaiting` (via `Set.delete`) the
 * moment it fully settles — see createConfirmationWaiter — so nothing here needs to compact,
 * snapshot, or otherwise guard against mutation during iteration: deleting the *current* item
 * mid-for-of over a Set is well-defined and safe (unlike an array, where the equivalent splice
 * shifts later indices and skips entries).
 *
 * `nodeName` identifies which peer's status update this crossing came from — required so the
 * waiter can track confirmations by peer identity rather than a bare count (harper-pro#633
 * review: the same peer could otherwise be counted once via `alreadyConfirmedPeers` and again
 * here for that peer's own first post-registration update, producing a false confirmation).
 */
export function notifyConfirmedWaiters(
	awaiting: Set<AwaitingReplication>,
	nodeName: string,
	status: Float64Array
): void {
	for (const waiter of awaiting) if (peerConfirms(status, waiter)) waiter.onConfirm(nodeName);
}

/**
 * Build the promise a `replicatedConfirmation` write awaits, and register its waiter entry in
 * `awaiting`. Extracted from the `replicationConfirmation(...)` registration below so the
 * settle/timeout/cleanup behavior is unit-testable directly, without going through a real commit.
 *
 * `residentPeerLists`: one list of other resident nodes per distinct residency among the written
 * records. A non-resident's watermark passes `txnTime` without it holding the record, so each list
 * must reach `confirmationCount` on its own (harper-pro#1031).
 */
export function createConfirmationWaiter(
	awaiting: Set<AwaitingReplication>,
	databaseName: string,
	txnTime: number,
	confirmationCount: number,
	timeoutMs: number = replicationConfirmationTimeout(),
	alreadyConfirmedPeers: Set<string> = new Set(),
	residentPeerLists?: string[][],
	peersGone?: PeersGoneWatch,
	marker = 0,
	onSettled?: () => void
): Promise<void> {
	const residentGroups = residentPeerLists?.length ? residentPeerLists : undefined;
	const isConfirmed = (confirmed: Set<string>) => {
		if (!residentGroups) return confirmed.size >= confirmationCount;
		for (const residents of residentGroups) if (countMembers(confirmed, residents) < confirmationCount) return false;
		return true;
	};
	// Seeded (not just checked-and-early-returned) so the count-up-to-confirmationCount math below
	// stays in one place. Computing alreadyConfirmedPeers and adding `entry` to `awaiting` both happen
	// synchronously in the caller's turn — with nothing awaited between them — so no peer ack can land
	// in the gap; this is what closes the race, not just an optimization.
	if (isConfirmed(alreadyConfirmedPeers)) {
		onSettled?.();
		return Promise.resolve();
	}
	return new Promise((resolve, reject) => {
		// Confirmations are tracked by peer identity, not a bare counter: the same peer's status
		// update can otherwise be credited twice — once via the `alreadyConfirmedPeers` seed and
		// again via its own first post-registration notifyConfirmedWaiters crossing, since the
		// shared-buffer write and the JS watcher callback that reacts to it are not atomic
		// (harper-pro#633 review). A peer already in `confirmed` returns early, so it contributes at
		// most once regardless of how many times it's reported confirmed.
		const confirmed = new Set(alreadyConfirmedPeers);
		const received = () =>
			residentGroups
				? residentGroups.map((residents) => countMembers(confirmed, residents)).join(', ') +
					` from the residents of each written record's residency (${residentGroups.map((residents) => residents.join(', ')).join('; ')})`
				: confirmed.size;
		// a lock-governed wait says plainly what the caller has, since the lock is already released
		const committedLocally = peersGone ? 'The write committed on this node but was not confirmed: ' : '';
		const settle = () => {
			entry.settled = true;
			clearTimeout(timer);
			// O(1) regardless of how many other waiters are pending or expiring in this same tick — an
			// outage that times out many waiters at once costs O(n) total here, not O(n²).
			awaiting.delete(entry);
			if (watched) unwatchWaiter(watched);
			onSettled?.();
		};
		const entry: AwaitingReplication = {
			txnTime,
			marker,
			settled: false,
			onConfirm: (nodeName) => {
				if (entry.settled) return; // a peer that acks after we've already timed out is a no-op, not a double-resolve
				if (confirmed.has(nodeName)) return;
				confirmed.add(nodeName);
				if (isConfirmed(confirmed)) {
					settle();
					resolve();
				}
			},
		};
		const timer = setTimeout(() => {
			if (entry.settled) return;
			settle();
			reject(
				new ServerError(
					`${committedLocally}Timed out after ${timeoutMs}ms waiting for replication confirmation from ${confirmationCount} node(s) for database "${databaseName}" (received ${received()})`,
					504
				)
			);
		}, timeoutMs);
		timer.unref?.();
		const watched: WatchedWaiter | undefined = peersGone && {
			reachable: () => peersGone.reachable(confirmed),
			graceMs: peersGone.graceMs,
			unreachableSince: -1,
			fail: (goneMs) => {
				if (entry.settled) return;
				settle();
				reject(
					new ServerError(
						`${committedLocally}the peers that could confirm it for database "${databaseName}" have not been receiving replication from this node for ${Math.round(goneMs)}ms (needed ${confirmationCount}, received ${received()})`,
						504
					)
				);
			},
		};
		awaiting.add(entry);
		if (watched) watchWaiter(watched);
	});
}

/**
 * Ends a wait early once the peers that could still confirm it are gone. `reachable` is asked with the
 * peers that confirmed so far; it must stay false for `graceMs` before the wait fails, so a link that
 * drops and reconnects inside that window does not fail a commit that would have confirmed.
 */
export type PeersGoneWatch = { reachable: (confirmed: ReadonlySet<string>) => boolean; graceMs: number };
type WatchedWaiter = {
	reachable: () => boolean;
	graceMs: number;
	unreachableSince: number;
	fail: (goneMs: number) => void;
};
const watchedWaiters = new Set<WatchedWaiter>();
const PEERS_GONE_SWEEP_MS = 1000;
let peersGoneSweep: ReturnType<typeof setInterval> | undefined;
function watchWaiter(waiter: WatchedWaiter): void {
	watchedWaiters.add(waiter);
	if (!peersGoneSweep) {
		peersGoneSweep = setInterval(sweepWatchedWaiters, PEERS_GONE_SWEEP_MS);
		peersGoneSweep.unref?.();
	}
}
// the sweep stops itself once it finds no waiter, so a commit that confirms at once does not churn a timer
function unwatchWaiter(waiter: WatchedWaiter): void {
	watchedWaiters.delete(waiter);
}
// recipients read once per sweep, not once per pending waiter
let sweepRecipients: Map<string, { name: string }[]> | undefined;
function recipientsDuringSweep(databaseName: string): { name: string }[] {
	if (!sweepRecipients) return getReplicationRecipients(databaseName);
	let recipients = sweepRecipients.get(databaseName);
	if (!recipients) sweepRecipients.set(databaseName, (recipients = getReplicationRecipients(databaseName)));
	return recipients;
}
/** One pass of the shared sweep; exported so tests can drive it with their own clock. */
export function sweepWatchedWaiters(now = performance.now()): void {
	if (!watchedWaiters.size) {
		if (peersGoneSweep) clearInterval(peersGoneSweep);
		peersGoneSweep = undefined;
		return;
	}
	sweepRecipients = new Map();
	try {
		for (const waiter of watchedWaiters) {
			let reachable: boolean;
			try {
				reachable = waiter.reachable();
			} catch (error) {
				logger.debug?.('Could not check the peers a lock-governed confirmation waits on', error);
				reachable = true;
			}
			if (reachable) waiter.unreachableSince = -1;
			else if (waiter.unreachableSince < 0) waiter.unreachableSince = now;
			else if (now - waiter.unreachableSince >= waiter.graceMs) waiter.fail(now - waiter.unreachableSince);
		}
	} finally {
		sweepRecipients = undefined;
	}
}

/** Whether the peers this node is sending `databaseName` to right now could still confirm the wait. */
export function lockConfirmersReachable(
	databaseName: string,
	confirmationCount: number,
	confirmed: ReadonlySet<string>,
	residentPeerLists?: string[][]
): boolean {
	const recipients = recipientsDuringSweep(databaseName);
	if (!residentPeerLists?.length)
		return confirmed.size + countSendingTo(databaseName, recipients, confirmed) >= confirmationCount;
	for (const residents of residentPeerLists)
		if (
			countMembers(confirmed, residents) +
				countSendingTo(databaseName, recipientResidents(residents, recipients), confirmed) <
			confirmationCount
		)
			return false;
	return true;
}

// residents are distinct (core deduplicates them)
function countMembers(confirmed: ReadonlySet<string>, residents: string[]): number {
	let count = 0;
	for (const nodeName of residents) if (confirmed.has(nodeName)) count++;
	return count;
}

/**
 * Filter `nodes` down to peers this node's own self-record actually replicates `databaseName` to —
 * the pure core of `getReplicationRecipients`, extracted (mirroring `createConfirmationWaiter`'s
 * extraction from its registration call below) so it's unit-testable without a live server/hdb_nodes.
 * `nodes` typed `any[]` because `server.nodes` is typed against Server.ts's own (unexported) `Node`,
 * distinct from this module's `Node` — the same cross-module friction other replication/ call sites
 * already route around with `as any` (see `shouldReplicateFromNode` callers).
 */
export function filterReplicationRecipients(nodes: any[], selfReplicates: any, databaseName: string): any[] {
	if (selfReplicates == null || selfReplicates === true) return nodes;
	return nodes.filter((node) => routeEntriesIncludePeer(selfReplicates.sendsTo, node.name, databaseName));
}

/**
 * The peers this node actually replicates `databaseName` to — used to bound `replicatedConfirmation`
 * counts to what's actually reachable, rather than every node known to the cluster. Under a directional
 * or sharded topology, `server.nodes` can include peers this node never sends `databaseName` to at all;
 * a confirmationCount that fits within the full node count but exceeds this node's real recipient set
 * is guaranteed to time out (harper-pro#633 review). Falls back to the full `server.nodes` list for the
 * legacy full-mesh self-record (`true`, or an absent/unset one) — the common, non-directional case this
 * previously handled correctly.
 */
export function getReplicationRecipients(databaseName: string) {
	const selfReplicates = selfNodeReplicates(getHDBNodeTable().primaryStore, getThisNodeName());
	const recipients = filterReplicationRecipients(server.nodes, selfReplicates, databaseName);
	const topology = regionTopologyFor(databaseName);
	return topology ? topologyRecipients(topology, recipients) : recipients;
}

const STORAGE_IS_ROCKSDB = (process.env.HARPER_STORAGE_ENGINE || env.get(CONFIG_PARAMS.STORAGE_ENGINE)) !== 'lmdb';
let warnedRegionOnLmdb = false;

/**
 * This node's labels as it publishes them. A node on LMDB publishes no region: supplier switches resume from
 * per-origin cursors, which only RocksDB keeps, and one unlabeled member keeps the whole cluster on full mesh.
 */
export function selfTopologyLabels(): { region: string | null; gateway: boolean | null } {
	let region = validRegion(env.get(CONFIG_PARAMS.REPLICATION_REGION)) ?? null;
	if (region !== null && !STORAGE_IS_ROCKSDB) {
		if (!warnedRegionOnLmdb) {
			warnedRegionOnLmdb = true;
			logger.warn?.('replication.region is not published on LMDB; region topology needs RocksDB');
		}
		region = null;
	}
	const gateway = env.get(CONFIG_PARAMS.REPLICATION_GATEWAY);
	return { region, gateway: typeof gateway === 'boolean' ? gateway : null };
}

const TOPOLOGY_CACHE_MS = 5_000;
let topologyCache:
	| {
			nodes: unknown;
			count: number;
			at: number;
			topology: RegionTopology;
			recipients: WeakMap<object, any[]>;
			residency: Map<string, boolean>;
	  }
	| undefined;

/**
 * Members come from the `hdb_nodes` table itself: `server.nodes` is built incrementally from change events (a full
 * rescan appends to it while calling the listener, which reads this), so it can lag a row the table already holds.
 * The cache is keyed on `server.nodes`, which every event replaces, and lives at most `TOPOLOGY_CACHE_MS`, so the
 * inactive path costs a compare and a clock read.
 */
export function currentRegionTopology(): RegionTopology {
	const nodes = server.nodes;
	const now = Date.now();
	if (
		topologyCache?.nodes === nodes &&
		topologyCache.count === nodes.length &&
		now - topologyCache.at < TOPOLOGY_CACHE_MS
	)
		return topologyCache.topology;
	const selfName = getThisNodeName();
	const labels = selfTopologyLabels();
	const self = {
		name: selfName,
		...labels,
		replicates: labels.region !== null && selfNodeReplicates(getHDBNodeTable().primaryStore, selfName),
	};
	const members: any[] = [self];
	// an unlabeled node decides the gate alone: the table cannot turn it on
	if (self.region !== null) {
		for (const row of getHDBNodeTable().search([])) if (row?.name && row.name !== selfName) members.push(row);
	}
	const topology = deriveRegionTopology(members);
	const previous = topologyCache?.topology;
	if (
		self.region !== null &&
		(previous?.active !== topology.active || previous?.inactiveReason !== topology.inactiveReason)
	)
		logger.info?.(topology.active ? 'Region topology active' : `Region topology off: ${topology.inactiveReason}`);
	if (
		previous &&
		previous.inactiveReason === topology.inactiveReason &&
		topologySignature(previous) === topologySignature(topology)
	) {
		topologyCache = { ...topologyCache!, nodes, count: nodes.length, at: now };
		return previous;
	}
	topologyCache = { nodes, count: nodes.length, at: now, topology, recipients: new WeakMap(), residency: new Map() };
	return topology;
}

let onResidencyVerdictsCleared: (() => void) | undefined;
export function setResidencyVerdictListener(listener: (() => void) | undefined) {
	onResidencyVerdictsCleared = listener;
}
// a table gaining or losing residency changes the verdict, which the topology cache would otherwise keep for 5 s
const clearResidencyVerdicts = () => {
	topologyCache?.residency.clear();
	onResidencyVerdictsCleared?.();
};
databaseEventsEmitter.on('updateTable', clearResidencyVerdicts);
databaseEventsEmitter.on('dropTable', clearResidencyVerdicts);
databaseEventsEmitter.on('dropDatabase', clearResidencyVerdicts);

/** Relays forward residency partials as they hold them, so a database with residency keeps full mesh. */
function databaseUsesResidency(databaseName: string): boolean {
	const database = databases[databaseName];
	for (const tableName in database) if (database[tableName]?.residency) return true;
	const configured = env.get(CONFIG_PARAMS.REPLICATION_DATABASES);
	return (
		Array.isArray(configured) &&
		configured.some((entry) => entry?.name === databaseName && (entry.sharded || entry.replicateTo !== undefined))
	);
}

/** The topology governing `databaseName` here, or undefined when it replicates as a full mesh. */
export function regionTopologyFor(databaseName: string): RegionTopology | undefined {
	const topology = currentRegionTopology();
	if (!topology.active) return undefined;
	// cached with the topology: confirmed writes and every sending session's reach tick ask, and the walk covers every table
	const residency = topologyCache!.residency;
	let usesResidency = residency.get(databaseName);
	if (usesResidency === undefined) residency.set(databaseName, (usesResidency = databaseUsesResidency(databaseName)));
	return usesResidency ? undefined : topology;
}

/** Peers whose own link rule subscribes them to this node: only they acknowledge its writes. */
function topologyRecipients(topology: RegionTopology, nodes: any[]): any[] {
	const cache = topologyCache?.topology === topology ? topologyCache.recipients : undefined;
	let recipients = cache?.get(nodes);
	if (!recipients) {
		const selfName = getThisNodeName();
		recipients = nodes.filter((node) => topologyAllowsDirect(topology, node.name, selfName));
		cache?.set(nodes, recipients);
	}
	return recipients;
}

/**
 * Names of the members this node sends `databaseName` to, read from hdb_nodes directly (it runs before
 * `server.nodes` is published): this node's directional self-record, then the database and shard rule the
 * subscription path applies.
 */
export function ownWriteRecipientNames(databaseName: string): string[] {
	const store = getHDBNodeTable().primaryStore;
	const self = getThisNodeName();
	const nodes: any[] = [];
	scanNodesForSubscription(store, (node) => {
		if (node?.name && node.name !== self) nodes.push(node);
	});
	const databaseReplications = env.get(CONFIG_PARAMS.REPLICATION_DATABASES);
	const shard = env.get(CONFIG_PARAMS.REPLICATION_SHARD);
	return filterReplicationRecipients(nodes, selfNodeReplicates(store, self), databaseName)
		.filter((node) => isReplicatedDatabase(databaseReplications, databaseName, () => node.shard === shard, false))
		.map((node) => node.name);
}

function isRecipient(recipients: { name: string }[], name: string): boolean {
	for (const node of recipients) if (node.name === name) return true;
	return false;
}

function recipientResidents(residents: string[], recipients: { name: string }[]): string[] {
	for (const name of residents)
		if (!isRecipient(recipients, name)) return residents.filter((resident) => isRecipient(recipients, resident));
	return residents;
}

/**
 * Refuse a count some written record's residents can never meet through this node's recipients — a
 * resident that is no longer a cluster member, or one this node does not send `databaseName` to.
 */
export function assertResidentsReachable(
	residentPeerLists: string[][] | undefined,
	recipients: { name: string }[],
	confirmationCount: number,
	databaseName: string
): void {
	for (const residents of residentPeerLists ?? []) {
		let reachableCount = 0;
		for (const name of residents) if (isRecipient(recipients, name)) reachableCount++;
		if (confirmationCount > reachableCount) {
			const reachable = residents.filter((name) => isRecipient(recipients, name));
			throw new ClientError(
				`Cannot confirm replication to ${confirmationCount} node(s) for database "${databaseName}": a written record is resident on ${residents.join(', ')}, of which this node replicates to ${reachable.length}${reachable.length ? ` (${reachable.join(', ')})` : ''}`
			);
		}
	}
}

const LOCK_OPT_OUT =
	'A commit holding a cluster record lock waits for replication.recordLockConfirmation peer(s); set it to 0 to commit locked writes without peer confirmation.';

/**
 * Refuse, before the write is committed, a confirmation this node could never collect: more peers than it
 * replicates `databaseName` to, or than a written record's residents among them. A lock-governed count is
 * also refused while too few of them are connected, rather than left to wait for peers that are gone.
 */
function assertConfirmationFeasible(
	databaseName: string,
	confirmationCount: number,
	residentPeerLists?: string[][],
	lockGoverned = false
) {
	const recipients = getReplicationRecipients(databaseName);
	if (confirmationCount > recipients.length) {
		let nodesInTable = Array.from(databases.system.hdb_nodes.primaryStore.getKeys());
		throw new ClientError(
			`Cannot confirm replication to more nodes (${confirmationCount}) than this node replicates database "${databaseName}" to (${recipients.length} node(s): ${recipients.map((node) => node.name).join(', ')}, all in table ${nodesInTable.join(', ')})` +
				(regionTopologyFor(databaseName)
					? '; under region topology only the nodes that subscribe to this node confirm its writes'
					: '')
		);
	}
	if (residentPeerLists) assertResidentsReachable(residentPeerLists, recipients, confirmationCount, databaseName);
	if (!lockGoverned) return;
	let connected = countSendingTo(databaseName, recipients);
	let of = recipients.length;
	if (connected >= confirmationCount && residentPeerLists)
		for (const residents of residentPeerLists) {
			const reachable = recipientResidents(residents, recipients);
			connected = countSendingTo(databaseName, reachable);
			of = reachable.length;
			if (connected < confirmationCount) break;
		}
	if (connected < confirmationCount)
		throw new ServerError(
			`Cannot commit a write made under a cluster record lock: it needs confirmation from ${confirmationCount} peer(s) for database "${databaseName}", and this node is sending it to ${connected} of ${of} right now. This database's writes were not committed, though another database's in the same transaction may have been; retry once a peer reconnects. ${LOCK_OPT_OUT}`,
			503
		);
}

// keyed by store, not name: a database dropped and created again has a new store, which its senders read
const demandByStore = new WeakMap<object, ReturnType<typeof confirmationDemand>>();
function demandFor(databaseName: string): ReturnType<typeof confirmationDemand> | undefined {
	for (const tableName in databases[databaseName] ?? {}) {
		const auditStore = databases[databaseName][tableName].auditStore;
		if (!auditStore) continue;
		// an LMDB writer's senders keep the key rule and never read a demand buffer
		if (auditStore.reusableIterable !== true) return;
		let demand = demandByStore.get(auditStore);
		if (!demand) demandByStore.set(auditStore, (demand = confirmationDemand(auditStore, databaseName)));
		return demand;
	}
}

/**
 * Parse `replication.confirmation` or `replication.recordLockConfirmation`; absent means 0. Core's config
 * validator refuses any other value at startup, and one that still reaches here throws rather than
 * silently turning off the confirmation an operator configured.
 */
export function parseConfirmationDefault(name: string, raw: unknown): number {
	if (raw == null || raw === '') return 0;
	const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
	if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
	throw new Error(`Invalid ${name} ${JSON.stringify(raw)}: expected a non-negative integer`);
}

/**
 * Read once per thread at load, so a change takes a restart. A clone calls it again with the configuration it
 * installed, since its main thread loaded this module before the leader's configuration was written. An unset
 * `replication.recordLockConfirmation` is 1 while `replication.recordLocks` is on, decided from the configuration
 * rather than admission, which runs later: on a node admission refuses, no lock is cluster-granted, so the
 * minimum never applies.
 */
export function registerConfirmationDefaults(
	read: (key: string) => unknown = (key) => env.get(key),
	recordLocksEnabled: boolean = RECORD_LOCKS_CONFIGURED
): void {
	const recordLocks = read(CONFIG_PARAMS.REPLICATION_RECORDLOCKCONFIRMATION);
	setReplicationConfirmationDefaults({
		writes: parseConfirmationDefault('replication.confirmation', read(CONFIG_PARAMS.REPLICATION_CONFIRMATION)),
		recordLocks:
			recordLocks == null || recordLocks === ''
				? recordLocksEnabled
					? 1
					: 0
				: parseConfirmationDefault('replication.recordLockConfirmation', recordLocks),
	});
}
registerConfirmationDefaults();

replicationConfirmation(
	(
		databaseName,
		txnTime,
		confirmationCount,
		residentPeerLists?: string[][],
		automatic = false,
		lockGoverned = false
	): Promise<void> => {
		if (!commitsAwaitingReplication) {
			commitsAwaitingReplication = new Map();
			startSubscriptionToReplications();
		}
		let awaiting: Set<AwaitingReplication> = commitsAwaitingReplication.get(databaseName);
		if (!awaiting) {
			awaiting = new Set();
			commitsAwaitingReplication.set(databaseName, awaiting);
		}
		const demand = demandFor(databaseName);
		let marker = 0;
		let onSettled: (() => void) | undefined;
		if (demand) {
			marker = Number(Atomics.add(demand.words, DEMAND_MARKER, 1n)) + 1;
			Atomics.add(demand.words, DEMAND_WAITERS, 1n);
			onSettled = () => {
				Atomics.sub(demand.words, DEMAND_WAITERS, 1n);
			};
			demand.buffer.notify();
		}
		return createConfirmationWaiter(
			awaiting,
			databaseName,
			txnTime,
			confirmationCount,
			replicationConfirmationTimeout(automatic),
			countAlreadyConfirmedPeers(replicationConfirmationFloat64s, databaseName, txnTime, marker),
			residentPeerLists,
			lockGoverned
				? {
						reachable: (confirmed) =>
							lockConfirmersReachable(databaseName, confirmationCount, confirmed, residentPeerLists),
						graceMs: PING_TIMEOUT,
					}
				: undefined,
			marker,
			onSettled
		);
	},
	assertConfirmationFeasible
);
// Per-node confirmation watchers. Previously the per-node-update callback below called
// forEachReplicatedDatabase and discarded the returned remove handle, so every hdb_nodes
// update added two listeners (updateTable + dropDatabase) on the global databaseEventsEmitter
// and they accumulated unboundedly across the lifetime of the process — tripping
// MaxListenersExceededWarning once a cluster had ~5+ peers (or after a few node-table churn
// events). We need the future-DB watching aspect of forEachReplicatedDatabase here so that
// new databases added after this node started up still get replicationConfirmation tracking
// wired up; without it, commits on those databases would never receive their onConfirm()
// callback and hang. Keep one watcher per node and replace it on each node update so the
// callback closes over the latest nodeRecord rather than a stale one.
const confirmationWatchersByNode = new Map<string, { remove: () => void }>();
function startSubscriptionToReplications() {
	subscribeToNodeUpdates((nodeRecord, nodeId) => {
		// keyed 'replication-confirmation' so it runs concurrently with the subscription-manager
		// watcher and supersedes only a prior confirmation watcher on re-invocation (harper-pro#460).
		// subscribeToNodeUpdates fires the listener for both 'put' and 'delete' events; on delete
		// the value is undefined but the id (node name) is still passed. Tear down any existing
		// watcher in both cases so we don't accumulate stale watchers when nodes are removed.
		const nodeNameAtUpdate = nodeRecord?.name ?? nodeId;
		if (!nodeNameAtUpdate) return;
		confirmationWatchersByNode.get(nodeNameAtUpdate)?.remove();
		confirmationWatchersByNode.delete(nodeNameAtUpdate);
		if (!nodeRecord) {
			// Node was removed — release its shared-buffer entries so the map doesn't accumulate
			// stale node entries across long-running clusters where nodes churn.
			replicationConfirmationFloat64s.delete(nodeNameAtUpdate);
			return;
		}
		const handle = forEachReplicatedDatabase({}, (database, databaseName) => {
			let confirmationsForNode = replicationConfirmationFloat64s.get(nodeNameAtUpdate);
			if (!confirmationsForNode) {
				replicationConfirmationFloat64s.set(nodeNameAtUpdate, (confirmationsForNode = new Map()));
			}
			if (!database) {
				// dropDatabase notification — clear the entry so a later create-then-recreate of the
				// same databaseName will re-register confirmation tracking instead of being skipped
				// by the .has() guard below.
				confirmationsForNode.delete(databaseName);
				return;
			}
			if (confirmationsForNode.has(databaseName)) return;
			let auditStore;
			for (const tableName in database) {
				const table = database[tableName];
				auditStore = table.auditStore;
				if (auditStore) break;
			}
			if (auditStore) {
				const replicatedTime: Float64Array = getReplicationSharedStatus(
					auditStore,
					databaseName,
					nodeNameAtUpdate,
					() => {
						const awaiting = commitsAwaitingReplication.get(databaseName);
						if (awaiting) notifyConfirmedWaiters(awaiting, nodeNameAtUpdate, replicatedTime);
					}
				);
				confirmationsForNode.set(databaseName, replicatedTime);
			}
		});
		confirmationWatchersByNode.set(nodeNameAtUpdate, handle);
	}, 'replication-confirmation');
}
export type RouteEntry = {
	target?: string;
	source?: string;
	database?: string;
	excludeTables?: string[];
};
export type Route = {
	url?: string;
	subscriptions?: { database: string; schema: string; subscribe: boolean }[];
	hostname?: string;
	host?: string;
	port?: any;
	routes?: any[];
	sendsTo?: (RouteEntry | string)[];
	receivesFrom?: (RouteEntry | string)[];
	// yielded by iterateRoutes (may differ from raw config shape)
	name?: string;
	replicates?:
		| boolean
		| {
				sends?: boolean;
				sendsTo?: (RouteEntry | string)[];
				receives?: boolean;
				receivesFrom?: (RouteEntry | string)[];
		  };
	/** The route states its own replication; otherwise it is a seed, and region topology decides the link. */
	explicitReplication?: boolean;
};
export type Node = {
	name: string;
	subscriptions: { database: string; schema: string; subscribe: boolean }[];
	replicates:
		| boolean
		| {
				sends?: boolean;
				sendsTo?: (RouteEntry | string)[];
				receives?: boolean;
				receivesFrom?: (RouteEntry | string)[];
		  };
	url?: string;
	port?: number;
	startTime?: number;
	revoked_certificates?: string[];
	shard?: number;
	isLeader?: boolean;
};

/**
 * Returns the set of tables to exclude for a given peer+database from a sendsTo or receivesFrom
 * route-entry array. Returns null when there are no exclusions (hot path: avoids a Set allocation).
 */
export function getExcludedTablesForRouteEntries(
	entries: (RouteEntry | string)[] | undefined,
	peerName: string,
	databaseName: string
): Set<string> | null {
	// Array.isArray, matching routeEntriesIncludePeer: entries come from unvalidated YAML routes
	// and peer-advertised rows, and a non-array here must not throw on the subscribe/failover path.
	if (!Array.isArray(entries)) return null;
	let excluded: Set<string> | null = null;
	for (const entry of entries) {
		// Tolerate a malformed null/undefined element, exactly as routeEntriesIncludePeer does.
		// Without this the two disagree on what a list contains: the authorization gate skips the
		// element and keeps going, while this threw on `null.target`. Any caller that consults both
		// on the same array then crashes on a list the other half accepted — including the send-side
		// `sendExcludedTables` computation in replicationConnection.ts.
		if (!entry) continue;
		if (typeof entry === 'string') continue;
		const entryPeer = entry.target ?? entry.source;
		if ((!entryPeer || entryPeer === peerName) && (!entry.database || entry.database === databaseName)) {
			if (entry.excludeTables?.length) {
				if (!excluded) excluded = new Set(entry.excludeTables);
				else for (const t of entry.excludeTables) excluded.add(t);
			}
		}
	}
	return excluded;
}

/**
 * Returns true when a `sendsTo`/`receivesFrom` route-entry array authorizes the given peer+database
 * direction. A string entry names the peer directly; an object entry matches by `target`/`source`
 * (absent = any) and `database` (absent = any). Mirrors getExcludedTablesForRouteEntries' matching
 * so authorization and table-exclusion agree on what an entry covers. harper-pro#498.
 */
export function routeEntriesIncludePeer(
	entries: (RouteEntry | string)[] | undefined,
	peerName: string,
	databaseName: string
): boolean {
	if (!Array.isArray(entries)) return false;
	for (const entry of entries) {
		if (!entry) continue; // tolerate a malformed null/undefined element
		if (typeof entry === 'string') {
			if (entry === peerName) return true;
			continue;
		}
		const entryPeer = entry.target ?? entry.source;
		if ((!entryPeer || entryPeer === peerName) && (!entry.database || entry.database === databaseName)) return true;
	}
	return false;
}

/**
 * The ADVERTISED half of the multi-hop dedup exclusion decision: true when `node`'s registry row
 * advertises that it delivers its own writes to `peerName` for `databaseName` (full replication, a
 * blanket directional `sends`, or a `sendsTo` entry covering peer+database) with no advertised
 * table exclusions on the matching entries. Subscription rows never qualify: a subscription-driven
 * direct path carries only the listed tables, not the database log. This is one input,
 * never the decision: the row says what the origin intends, not what this node's configuration
 * accepts, so subscriptionManager.computeExclusionOrigins ANDs it with the effective local receive
 * decision (shouldReplicateFromNode, config-route precedence) and the local receivesFrom coverage.
 * Excluding an origin that does NOT deliver to the subscriber directly drops its records entirely
 * (the #370/#399 leading-dup-skip family); conversely a directional peer that DOES qualify must be
 * excluded, or every subscriber receives its writes once per mesh member and a restart replays that
 * fan-out squared.
 */
export function qualifiesForMultiHopExclusion(
	node: Partial<NodeRecord> | null | undefined,
	peerName: string,
	databaseName: string
): boolean {
	const replicates = node?.replicates;
	// The boolean form carries no route entries, so there is nothing that could narrow it.
	if (replicates === true) return true;
	const directional = typeof replicates === 'object' ? replicates : undefined;

	// Does the row authorize delivering this database to us at all? Subscription rows are
	// deliberately NOT an authorization branch: when node.subscriptions drives the direct path,
	// the outbound table list is built from ONLY the listed tables (replicateByDefault flips off,
	// see the node.subscriptions branch in replicateOverWS), so a subscription-driven direct path
	// never carries the whole database log and can never justify excluding the origin's log from
	// a relay, whether or not an entry is table-scoped.
	const authorized = !!(directional?.sends || routeEntriesIncludePeer(directional?.sendsTo, peerName, databaseName));
	if (!authorized) return false;

	// Authorization is not coverage. The sender skips excluded tables unconditionally, deriving
	// the skip from its OWN config route to us first and falling back to this row's sendsTo (see
	// sendExcludedTables in replicationConnection.ts), so the entry set it filters on is not
	// necessarily this array; exclusions advertised here are the part we can see, and a matching
	// entry carrying them means the direct path omits those tables however the rest of the row
	// reads (a blanket `sends` does not cancel a separate entry's filter). Excluding the origin
	// would drop those tables from the relay as well and they would reach us by neither path, so
	// keep relay delivery when advertised coverage is partial.
	return !getExcludedTablesForRouteEntries(directional?.sendsTo, peerName, databaseName);
}

/**
 * Look up this node's local `replication.routes[]` config entry for a peer and return its
 * `replicates` value (boolean | directional object | undefined when no route is configured).
 *
 * The receive path reads config-route directionality off the node-subscription payload
 * (`configRouteReplicates`, attached on the main thread where the route list lives). The server-side
 * SEND gates run in an http worker reacting to an inbound subscription and have no such payload —
 * but they DO receive the raw replication `options` (with `routes`), so they resolve the config
 * route directly here. harper-pro#498.
 */
export function getConfigRouteReplicates(options: { routes?: (Route | any)[] } | undefined, peerName: string) {
	if (!options?.routes) return undefined;
	for (const route of iterateRoutes(options as { routes: (Route | any)[] })) {
		if (route.name === peerName) return route.replicates;
	}
	return undefined;
}

export function* iterateRoutes(options: { routes: (Route | any)[] }) {
	for (const route of options.routes || []) {
		let url = route.url;
		let host: string;
		if (typeof route === 'string') {
			// a plain route string can be a url or hostname (or host)
			if (route.includes('://')) url = route;
			else host = route;
		} else host = route.hostname ?? route.host;
		if (!host && url) {
			host = new URL(url).hostname;
		} else if (!url && !host) {
			if (isMainThread) console.error('Invalid route, must specify a url or host (with port)');
			continue;
		}

		// Support sendsTo/receivesFrom either nested under replicates: or as top-level route keys
		let replicates = route.replicates;
		if (replicates === undefined) {
			if (route.sendsTo || route.receivesFrom) {
				replicates = { sendsTo: route.sendsTo, receivesFrom: route.receivesFrom };
			} else {
				replicates = !route.subscriptions; // if there is not a list of subscriptions, then this node is authorized to fully replicate
			}
		}
		yield {
			replicates,
			explicitReplication:
				typeof route === 'object' &&
				(route.replicates !== undefined ||
					route.sendsTo !== undefined ||
					route.receivesFrom !== undefined ||
					route.subscriptions !== undefined),
			name: host,
			url,
			port: route.port,
			subscription: route.subscriptions,
			routes: route.routes,
			startTime: route.startTime,
			revoked_certificates: route.revokedCertificates,
		};
	}
}

export function getNodeURL(node: Node): string {
	if (node.url) return node.url;
	let host = node.name;
	const securePort = env.get(CONFIG_PARAMS.REPLICATION_SECUREPORT);
	let port: any;
	// if the host includes a port, use that port
	if ((port = host.match(/:(\d+)$/)?.[1])) host = host.slice(0, -port[0].length - 1);
	else if (node.port)
		port = node.port; // could be in the routes config
	// otherwise use the default port for the service
	else port = securePort || env.get(CONFIG_PARAMS.REPLICATION_PORT) || 9933;
	const lastColon = port?.lastIndexOf?.(':');
	if (lastColon > 0) port = +port.slice(lastColon + 1).replace(/[[\]]/g, '');

	return (securePort ? 'wss://' : 'ws://') + host + ':' + port; // now construct the full url
}
