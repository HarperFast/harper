import { startShardingBootstrap } from './shardingBootstrap.ts';
import { registerResidencyConversion } from './residencyTopology.ts';
import { SHARDING_CERTIFICATE_PRINCIPAL } from './shardingBootstrapRpc.ts';
import { getResidencyMapTable, residencyDeclarationDatabases } from '../../resources/residencyMaps.ts';
import { ensureShardingConfiguration } from '../../config/shardingConfiguration.ts';
/**
 * This is the entry module is responsible for replicating data between nodes. It is a source for tables that are replicated
 * A typical exchange should look like:
 * 1. Node A connects to node B, and sends its node name and the database name (and the mapping of its node id to short ids?)
 * 2. Node B sends back its node name and the mapping of its node id to short ids
 * 3. Node A sends a subscription request to node B
 * 3a. Node B may also send a subscription request to node A
 * 4. Node B sends back the table names and structures
 * 5. Node B sends back the audit records
 */

import {
	databases,
	databaseResidencyBlockReason,
	databaseStorageEngines,
	assertDatabaseResidencyAvailable,
	databaseEventsEmitter,
	getDatabases,
	pendingOrRecordedDropTime,
	onUpdatedTable,
	onRemovedDB,
} from '../../resources/databases.ts';
import { Resource } from '../../resources/Resource.ts';
import { tableReplicates } from './replicatedDatabases.ts';
import { IterableEventQueue } from '../../resources/IterableEventQueue.ts';
import {
	NodeReplicationConnection,
	createWebSocket,
	peerAnswerStatus,
	replicateOverWS,
	databaseSubscriptions,
	tableUpdateListeners,
	LATENCY_POSITION,
	deriveConnectionTruth,
	registeredDatabaseSubscription,
	retireClosedDatabaseSubscriptions,
	subscriptionForDatabase,
} from './replicationConnection.ts';
import {
	admitRecordLocks,
	ensureRecordLockTransport,
	releaseRecordLockTransport,
	setConnectionDownSinceReader,
} from './recordLockTransport.ts';
import { redactOperationForLog } from './logRedaction.ts';
import { registerShutdownDrain } from '../../components/shutdownDrain.ts';
import { hasProgressingBlobSends, drainBlobSends } from './blobSendDrain.ts';
import { server } from '../../server/Server.ts';
import * as env from '../../utility/environment/environmentManager.js';
import * as logger from '../../utility/logging/harper_logger.js';
const replicationLog = logger.forComponent('replication').conditional;
import { verifyCertificate } from '../../security/certificateVerification/index.ts';
import { startOnMainThread as startSubscriptionsOnMainThread } from './subscriptionManager.ts';
import { createBackoff } from './backoff.ts';
import {
	subscribeToNodeUpdates,
	getHDBNodeTable,
	iterateRoutes,
	shouldReplicateFromNode,
	getReplicationSharedStatus,
	getNodeURL,
	isValidNodeRecord,
	readNodeForAuth,
} from './knownNodes.ts';
import { CONFIG_PARAMS, THREAD_TYPES } from '../../utility/hdbTerms.ts';
import { schemaHandler } from '../../server/itc/serverHandlers.ts';
import { isWorkerPoolActive, isWorkerPoolPending } from '../../server/threads/workerPools.ts';
import { exportIdMapping, getIdOfRemoteNode } from '../../resources/nodeIdMapping.ts';
import * as tls from 'node:tls';
import { ServerError } from '../../utility/errors/hdbError.js';
import { isMainThread } from 'worker_threads';
import { getHostnamesFromCertificate } from '../../security/keys.js';
import { getAuthenticationRejectedInPlace } from '../../security/deferredAuthentication.ts';
import { clearThisNodeName } from '../../server/nodeName';

// allow this to register operations
import './setNode.ts';
import { liftFenceForOwnRecovery } from './nodeRemoval.ts';
import './clusterStatus.ts';
import './blobRepair.ts';
import '../security/keyService.ts';
import { migrateSSHConfigOnce } from '../security/sshKeyOperations.ts';
import { localNetworks, privateUrlOn, PROMOTION_STAGGER_MS } from './privatePaths.ts';

// Each active replication connection legitimately registers a small handful of updateTable / dropDatabase
// listeners on the global databaseEventsEmitter (one per subscriptionManager iterator and per per-DB WS), so a
// modest cluster blows past Node's default 10-listener cap even with every listener correctly torn down on
// disconnect. Raise the limit so we don't spam MaxListenersExceededWarning under normal multi-peer load while
// still leaving headroom small enough that a real listener leak would eventually trip the warning.
databaseEventsEmitter.setMaxListeners(1000);

let replicationDisabled;
let nextId = 1; // for request ids

export const servers = [];
// This is the set of acceptable root certificates for replication, which includes the publicly trusted CAs if enabled
// and any CAs that have been replicated across the cluster
export const replicationCertificateAuthorities =
	env.get(CONFIG_PARAMS.REPLICATION_ENABLEROOTCAS) !== false ? new Set(tls.rootCertificates) : new Set<string>();

/**
 * Build mTLS configuration for replication server with certificate verification support
 * @param replicationOptions - Replication configuration options
 * @returns mTLS configuration object (always enabled for replication)
 */
export function buildReplicationMtlsConfig(replicationOptions: any) {
	// mTLS is ALWAYS enabled for replication (required for security)
	// It cannot be disabled - only certificate verification can be configured

	// If mtls config exists and is an object, use it for certificate verification settings
	if (replicationOptions?.mtls && typeof replicationOptions.mtls === 'object') {
		// Preserve certificate verification settings
		return replicationOptions.mtls;
	}

	// If mtls is explicitly set to false, override it - mTLS is required for replication
	// Default: mTLS enabled, certificate verification disabled
	return true;
}

export async function startOnMainThread(options) {
	// this thread dials peers too, and a peer's own row may lack the `ca` another row carries
	loadNodeCAs();
	const configuration = ensureShardingConfiguration();
	getResidencyMapTable();
	if (env.get(CONFIG_PARAMS.REPLICATION_SHARDS) !== undefined || residencyDeclarationDatabases().length)
		await configuration;
	await migrateSSHConfigOnce();
	admitRecordLocks(() => replicatedLmdbDatabases(options));
	await startSubscriptionsOnMainThread(options);
	// after the recovery epochs open; a failure leaves the fence, and the removal's next poll is refused and lifts it
	await liftFenceForOwnRecovery().catch((error) =>
		logger.error?.('Could not check whether a removal fence must be lifted for own-origin recovery', error)
	);
	startShardingBootstrap();
}

/**
 * Start the replication server. This will start a WebSocket server that will accept replication requests from other nodes.
 * @param options
 */
export async function start(options) {
	const configuration = ensureShardingConfiguration();
	getResidencyMapTable();
	if (env.get(CONFIG_PARAMS.REPLICATION_SHARDS) !== undefined || residencyDeclarationDatabases().length)
		await configuration;
	registerResidencyConversion();
	logger.notify('Starting replication server');
	// Installed here, not at module load: knownNodes → replicator → recordLockTransport is an import
	// cycle, and assigning recordLockTransport's `downSinceReader` while that module is still evaluating
	// would hit its temporal dead zone. `start()` runs after every module has finished loading.
	setConnectionDownSinceReader((status) => {
		const truth = deriveConnectionTruth(status);
		return truth.connected ? undefined : truth.errorTime;
	});
	if (options.hostname && !env.get('node_hostname')) {
		// for back-compat, carry this over
		env.setProperty('node_hostname', options.hostname);
		clearThisNodeName();
	}
	if (options.url && !env.get('node_url')) {
		// for back-compat, carry this over
		env.setProperty('node_url', options.url);
		clearThisNodeName();
	}
	if (!options.port && !options.securePort) {
		// if no replication ports are specified at all, default to using operations API ports
		options.port = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_PORT);
		options.securePort = env.get(CONFIG_PARAMS.OPERATIONSAPI_NETWORK_SECUREPORT);
	}
	logger.notify('replication server hostname', server.hostname);
	if (!server.hostname) throw new Error('Can not load replication without a url (see replication.url in the config)');
	const routeByHostname = new Map();
	for (const node of iterateRoutes(options)) {
		routeByHostname.set(node.name, node);
	}
	assignReplicationSource(options);
	startShardingBootstrap();

	// Build mTLS configuration with certificate verification support
	// mTLS is always enabled for replication (required for security)
	const mtlsConfig = buildReplicationMtlsConfig(options);

	options = {
		// We generally expect this to use the same settings as the operations API port
		usageType: 'replication', // indicate usage type for cert selection
		maxPayload: 10 * 1024 * 1024 * 1024, // 10 GB max payload, primarily to support replicating applications
		...options,
		mtls: mtlsConfig, // mTLS with optional certificate verification (always overrides)
		// With the dedicated pool running, only its workers bind the replication port, so every inbound
		// replication socket lands there; HTTP workers still run the rest of start() for cache-miss retrieval.
		// A pending (defaulted) pool claims too: an owned listener binds as an ordinary one if the pool is declined.
		threadType:
			isWorkerPoolActive(THREAD_TYPES.REPLICATION) || isWorkerPoolPending(THREAD_TYPES.REPLICATION)
				? THREAD_TYPES.REPLICATION
				: undefined,
	};
	// noinspection JSVoidFunctionReturnValueUsed
	// replication uses socket members the Server.ws() callback type does not declare
	const wsServers = server.ws(async (ws: any, request, chainCompletion, next) => {
		logger.debug('Incoming WS connection received ' + request.url);
		if (request.headers.get('sec-websocket-protocol') !== 'harperdb-replication-v1') {
			return next(ws, request, chainCompletion);
		}
		ws._socket.unref(); // we don't want the socket to keep the thread alive
		const authPromise = chainCompletion.then(() => upgradePrincipal(ws, request));
		replicateOverWS(ws, options, authPromise);
		ws.on('error', (error) => {
			if (error.code !== 'ECONNREFUSED') logger.error('Error in connection to ' + this.url, error.message);
		});
	}, options);
	options.runFirst = true;
	// now setup authentication for the replication server, authorizing by certificate
	// or IP address and then falling back to standard authorization, we set up an http middleware listener
	server.http(async (request, nextHandler) => {
		if (request.isWebSocket && request.headers.get('Sec-WebSocket-Protocol') === 'harperdb-replication-v1') {
			logger.debug('Incoming replication WS connection received, authorized: ' + request.authorized);
			const authorizationError = (request._nodeRequest.socket as any).authorizationError;
			if (authorizationError) {
				if (authorizationError === 'CERT_HAS_EXPIRED') {
					logger.error(
						`Incoming client connection from ${request.peerCertificate?.subjectaltname ?? request.ip} has an expired certificate`,
						authorizationError
					);
				} else {
					logger.error(
						`Incoming client connection from ${request.peerCertificate?.subjectaltname ?? request.ip} did not have valid certificate, you may need turn on enableRootCAs in the config if you are using a publicly signed certificate, or add the CA to the server's trusted CAs`,
						authorizationError
					);
					if (replicationLog.debug)
						replicationLog.debug(
							'certificate issuer',
							request.peerCertificate.issuer,
							'did not match any available CAs',
							Array.from((Array.from(wsServers[0].secureContexts.values())[0] as any).options.availableCAs.keys())
						);
				}
			}
			const hdbNodesStore = getHDBNodeTable().primaryStore;
			// attempt to authorize by certificate common name, this is the most common means of auth
			if (request.authorized && request.peerCertificate.subjectaltname) {
				const hostnames = getHostnamesFromCertificate(request.peerCertificate);
				let node: any;
				for (const hostname of hostnames) {
					if (!hostname) continue;
					// readNodeForAuth decodes the hdb_nodes row (falling back to the static route record,
					// then to a key-reconstructed identity for a present-but-undecodable row — the
					// harper-pro#352 in-place-upgrade case). isValidNodeRecord stays as defense-in-depth.
					const candidate = readNodeForAuth(hostname, routeByHostname.get(hostname));
					if (isValidNodeRecord(candidate)) {
						node = candidate;
						break;
					}
				}
				if (node) {
					// Perform certificate verification
					// Pass the mtls config (which may contain certificateVerification settings)
					const verificationResult = await verifyCertificate(request.peerCertificate, options.mtls);
					if (!verificationResult.valid) {
						logger.warn(
							'Certificate verification failed:',
							verificationResult.status,
							'for node',
							node.name,
							'certificate serial number',
							request.peerCertificate.serialNumber
						);
						return;
					}

					// Keep manual revocation check as a fallback
					if (node?.revoked_certificates?.includes(request.peerCertificate.serialNumber)) {
						logger.warn(
							'Revoked certificate used in attempt to connect to node',
							node.name,
							'certificate serial number',
							request.peerCertificate.serialNumber
						);
						return;
					} else {
						request.user = node;
						request[SHARDING_CERTIFICATE_PRINCIPAL] = node.name;
					}
				} else {
					// technically if there are credentials, we could still allow the connection, but give a warning, because we don't usually do that
					const certName = hostnames.find((h) => h) ?? '<unknown>';
					(request as any)._replicationAuthRejectReason =
						`no hdb_nodes entry for ${certName}; run add_node from this node specifying the peer URL to register it`;
					logger.warn(
						`No node found for certificate common name/SANs: ${hostnames}. Run add_node from this node specifying the peer URL to register it.`
					);
					if (replicationLog.debug)
						replicationLog.debug(
							`Known nodes: ${Array.from(
								hdbNodesStore
									.getRange({})
									.filter(({ value }) => value)
									.map(({ key }) => key)
							).join(', ')}; routes: ${Array.from(routeByHostname.keys()).join(', ')}`
						);
				}
			} else if (request.ip) {
				// try by IP address (readNodeForAuth: same decode-then-reconstruct path as the cert lookup)
				const candidate = readNodeForAuth(request.ip, routeByHostname.get(request.ip));
				if (isValidNodeRecord(candidate)) {
					request.user = candidate;
				} else if (!authorizationError) {
					(request as any)._replicationAuthRejectReason =
						`no hdb_nodes entry for IP ${request.ip}; run add_node from this node specifying the peer URL to register it`;
					logger.info(
						`No node found for IP address ${request.ip}. Run add_node from this node specifying the peer URL to register it.`
					);
					if (replicationLog.debug)
						replicationLog.debug(
							`Known nodes and routes: ${Array.from(new Set([...hdbNodesStore.getKeys(), ...routeByHostname.keys()])).join(', ')}`
						);
				} else {
					// A bare 'Unauthorized' cannot tell a trust problem from a missing registration; credentials on the
					// request can still authorize it below.
					(request as any)._replicationAuthRejectReason = certificateRejectReason(authorizationError);
				}
			}
		}
		return nextHandler(request);
	}, options);

	// we need to keep track of the servers so we can update the secure contexts
	const contextUpdaters: (() => void)[] = [];
	// @ts-expect-error
	for (const wsServer of wsServers) {
		if (wsServer.secureContexts) {
			// we have secure contexts, so we can update the replication variants with the replication CAs
			const updateContexts = () => {
				// on any change to the list of replication CAs or the certificates, we update the replication security contexts
				// note that we do not do this for the main security contexts, because all the CAs
				// add a big performance penalty on connection setup
				const contextsToUpdate = new Set(wsServer.secureContexts.values());
				if (wsServer.defaultContext) contextsToUpdate.add(wsServer.defaultContext);
				for (const context of contextsToUpdate as Set<any>) {
					try {
						const ca = Array.from(replicationCertificateAuthorities);
						// add the replication CAs (and root CAs) to any existing CAs for the context
						if (context.options.availableCAs) ca.push(...context.options.availableCAs.values());
						const tlsOptions =
							// make sure we use the overriden tls.createSecureContext
							// create a new security context with the extra CAs
							{ ...context.options, ca };
						context.updatedContext = tls.createSecureContext(tlsOptions);
					} catch (error) {
						logger.error('Error creating replication TLS config', error);
					}
				}
			};
			wsServer.secureContextsListeners.push(updateContexts);
			// we need to stay up-to-date with any CAs that have been replicated across the cluster
			contextUpdaters.push(updateContexts);
			if (env.get(CONFIG_PARAMS.REPLICATION_ENABLEROOTCAS) !== false) {
				// if we are using root CAs, then we need to at least update the contexts for this even if none of the nodes have (explicit) CAs
				updateContexts();
			}
		}
	}
	// we always need to monitor for node changes, because this also does the essential step of setting up the server.shards
	monitorNodeCAs(() => {
		for (const updateContexts of contextUpdaters) updateContexts();
	});
}
const ISSUER_TRUST_ERROR_CODES = new Set([
	'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
	'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
	'UNABLE_TO_GET_ISSUER_CERT',
	'SELF_SIGNED_CERT_IN_CHAIN',
	'DEPTH_ZERO_SELF_SIGNED_CERT',
]);
/**
 * The principal a replication upgrade settles with once the HTTP chain completes, or undefined after closing a peer
 * the middleware refused. Throws on an authentication fault on this node, which replicateOverWS answers with 1011.
 */
export function upgradePrincipal(ws: any, request: any) {
	// Checked first: the middleware sets a reject reason for every user-less peer with an IP, so a fault validating
	// the credentials such a peer presented would otherwise close below as a policy refusal.
	if (isInternalAuthenticationFault(request)) throw new Error('Authentication failed internally');
	const rejectReason = request?._replicationAuthRejectReason;
	// if the http middleware set a reject reason, close the WS with 1008 + that reason
	// instead of stalling on a generic 'Unauthorized'
	if (!request?.user && rejectReason) {
		logger.warn(
			`Replication WS rejected for ${request.peerCertificate?.subjectaltname ?? request.ip}: ${rejectReason}`
		);
		try {
			// RFC 6455 control frames cap the payload at 125 bytes; 2 are reserved for the
			// status code, so the UTF-8 close reason must be <= 123 bytes or ws.close() throws
			// synchronously and we'd fall back into the stall this is meant to avoid.
			let reason = rejectReason;
			if (Buffer.byteLength(reason) > 123) {
				reason = Buffer.from(reason).subarray(0, 120).toString('utf8') + '...';
			}
			ws.close(1008, reason);
		} catch {
			// close failed (e.g. malformed reason); terminate so the peer doesn't stall
			try {
				ws.terminate();
			} catch {
				// best-effort close
			}
		}
		return undefined;
	}
	const certificatePrincipal = request?.[SHARDING_CERTIFICATE_PRINCIPAL];
	return certificatePrincipal && request?.user
		? { ...request.user, [SHARDING_CERTIFICATE_PRINCIPAL]: certificatePrincipal }
		: request?.user;
}
export function isInternalAuthenticationFault(request: any): boolean {
	return !request?.user && getAuthenticationRejectedInPlace(request)?.cause === 'internal';
}
/**
 * The close reason for a certificate refused at the TLS handshake. It must fit the 123-byte close-reason cap
 * whole, so it names no peer: the dialer knows whom it dialed, and this node's log names the certificate.
 */
export function certificateRejectReason(authorizationError: string): string {
	let remedy = "; see the rejecting node's log";
	if (ISSUER_TRUST_ERROR_CODES.has(authorizationError))
		remedy = '; the rejecting node must trust its CA or turn on enableRootCAs';
	else if (authorizationError === 'CERT_HAS_EXPIRED' || authorizationError === 'CERT_NOT_YET_VALID')
		remedy = '; check its validity dates';
	return `certificate not accepted (${authorizationError})${remedy}`;
}
const CA_MONITOR_KEY = 'ca-monitor';
let caListener: (() => void) | undefined;
// the CA set's size when caListener last returned, kept across the watcher a refresh replaces
let notifiedCaCount = 0;
export function monitorNodeCAs(listener?: () => void) {
	// A caller without a listener (startOnMainThread, core's restart handler) still re-scans, for a current
	// server.nodes and CA set, and keeps start()'s listener so this thread's inbound TLS contexts follow new CAs.
	if (listener) {
		caListener = listener;
		notifiedCaCount = 0;
	}
	const notify = caListener;
	// keyed 'ca-monitor' so this watcher runs concurrently with the subscription-manager and
	// replication-confirmation watchers; without a distinct key the subscription-manager's default-key
	// subscribeToNodeUpdates would supersede (stop) this one and CA additions/rotations would stop
	// updating the replication TLS contexts (harper-pro#460 review follow-up).
	subscribeToNodeUpdates((node, name) => {
		// a delivery means this watcher has scanned every row, so a pending load retry is moot
		cancelCALoadRetry();
		redialOnPrivateUrlChange(node, name);
		if (!node?.ca) return;
		const ca = nodeCAPem(node.ca);
		// a value that is neither text nor bytes would fail every TLS context built from the shared set
		if (!ca) return logger.warn?.('Ignoring an unsupported ca value on hdb_nodes row', name);
		logger.debug('Adding node CA', ca.slice(0, 60));
		replicationCertificateAuthorities.add(ca);
		if (replicationCertificateAuthorities.size !== notifiedCaCount) {
			notify?.();
			// only once it returns, so a notification that threw is retried
			notifiedCaCount = replicationCertificateAuthorities.size;
		}
	}, CA_MONITOR_KEY);
	cancelCALoadRetry();
}
let caLoadRetry: ReturnType<typeof setTimeout> | undefined;
const caLoadBackoff = createBackoff({ initialMs: 1_000, maxMs: 60_000, minMs: 100 });
function cancelCALoadRetry() {
	clearTimeout(caLoadRetry);
	caLoadRetry = undefined;
	caLoadBackoff.reset();
}
function loadNodeCAs() {
	try {
		monitorNodeCAs();
	} catch (error) {
		// the rest of startup does not depend on it, and a dial without the CA fails closed until a retry loads it
		logger.error?.('Could not load the hdb_nodes CAs; retrying', error);
		caLoadRetry ??= setTimeout(() => {
			caLoadRetry = undefined;
			loadNodeCAs();
		}, caLoadBackoff.nextDelay()).unref();
	}
}
function nodeCAPem(ca: unknown): string | undefined {
	if (typeof ca === 'string') return ca;
	if (ca instanceof Uint8Array) return Buffer.from(ca).toString();
}
// Newest advertisement seen per peer: a queued redial must not act on one a later update replaced.
const advertisedPrivateUrls = new Map<string, string | undefined>();
/**
 * A peer's advertised private URLs changed (it restarted with new config, or its row just replicated here):
 * redial each connection to it whose address choice is now different, rather than waiting for a reconnect
 * that a healthy link may never make. Staggered, as opening many TLS connections at once spikes memory.
 */
export function redialOnPrivateUrlChange(node: any, name: string, candidates = peerConnections(name)) {
	if (!node) return;
	const privateUrl = privateUrlOn(node, localNetworks());
	advertisedPrivateUrls.set(name, privateUrl);
	let delay = 0;
	for (const connection of candidates) {
		if (!connection.dial || connection.dial.privateUrl === privateUrl) continue;
		setTimeout(() => {
			// it may have reconnected to that address on its own meanwhile, or the advertisement may have moved again
			if (connection.dial?.privateUrl !== advertisedPrivateUrls.get(name)) connection.redialForPathChange();
		}, delay).unref();
		delay += PROMOTION_STAGGER_MS;
	}
}
function* peerConnections(name: string) {
	for (const dbConnections of connections.values())
		for (const connection of dbConnections.values()) if (connection.configuredNodeName === name) yield connection;
	for (const connection of nodeNameToRetrievalConnections.get(name)?.values() ?? []) yield connection;
}
export function disableReplication(disabled = true) {
	replicationDisabled = disabled;
}
export let enabledDatabases;
/**
 * Replication functions by acting as a "source" for tables. With replicated tables, the local tables are considered
 * a "cache" of the cluster's data. The tables don't resolve gets to the cluster, but they do propagate
 * writes and subscribe to the cluster.
 * This function will assign the NATS replicator as a source to all tables don't have an otherwise defined source (basically
 * any tables that aren't caching tables for another source).
 */
function assignReplicationSource(options) {
	if (replicationDisabled) return;
	getDatabases();
	admitRecordLocks(() => replicatedLmdbDatabases(options));
	enabledDatabases = options.databases;
	retireClosedSubscriptionsOnSchemaEvents(options.databaseSubscriptions || databaseSubscriptions);
	// we need to set up the replicator as a source for each database that is replicated
	forEachReplicatedDatabase(options, (database, databaseName) => {
		if (!database) {
			// if no database, then the notification means the database was removed
			retireDroppedDatabase(databaseName);
			(options.databaseSubscriptions || databaseSubscriptions).delete(databaseName);
			releaseRecordLockTransport(databaseName);
			return;
		}
		ensureRecordLockTransport(databaseName);
		for (const tableName in database) {
			const Table = database[tableName];
			setReplicator(databaseName, Table, options);
			tableUpdateListeners.get(Table)?.forEach((listener) => listener(Table));
		}
	});
}

const sweptSubscriptionMaps = new Set<WeakRef<Map<string, any>>>();
let sweepingOnSchemaEvents = false;
// schemaHandler calls listeners after a restore's close and before acknowledging it
export function retireClosedSubscriptionsOnSchemaEvents(subscriptions: Map<string, any>): void {
	if (!sweepingOnSchemaEvents) {
		sweepingOnSchemaEvents = true;
		schemaHandler.addListener((message) => {
			if (message?.restorePhase !== 'close') return;
			for (const reference of sweptSubscriptionMaps) {
				const swept = reference.deref();
				if (swept) retireClosedDatabaseSubscriptions(swept);
				else sweptSubscriptionMaps.delete(reference);
			}
		});
	}
	for (const reference of sweptSubscriptionMaps) if (reference.deref() === subscriptions) return;
	sweptSubscriptionMaps.add(new WeakRef(subscriptions));
}

/**
 * Get/create a replication resource that can be assigned as a source to tables
 * @param tableName
 * @param dbName
 */
export function setReplicator(dbName: string, table: any, options: any) {
	if (!table) {
		return console.error(`Attempt to replicate non-existent table ${table.name} from database ${dbName}`);
	}
	if (!tableReplicates(table) || table.sources?.some((source) => source.isReplicator)) return;
	// We may try to consult this to get the other nodes for back-compat
	// const { hub_routes } = getClusteringRoutes();
	table.sourcedFrom(
		// @ts-expect-error: static side intentionally differs from Resource
		class Replicator extends Resource {
			/**
			 * This subscribes to the other nodes. Subscription events are notifications rather than
			 * requests for data changes, so they circumvent the validation and replication layers
			 * of the table classes.
			 */
			static connection: NodeReplicationConnection;
			static subscription: IterableEventQueue;
			static async subscribe() {
				assertDatabaseResidencyAvailable(dbName);
				const dbSubscriptions = options.databaseSubscriptions || databaseSubscriptions;
				let subscription: any = registeredDatabaseSubscription(dbName, dbSubscriptions);
				const tableById = subscription?.tableById || [];
				tableById[table.tableId] = table;
				const resolve = subscription?.ready;
				logger.trace('Setting up replicator subscription to database', dbName);
				if (!subscription?.auditStore) {
					// if and only if we are the first table for the database, then we set up the subscription.
					// We only need one subscription for the database
					// TODO: Eventually would be nice to have a real database subscription that delegated each specific table
					// event to each table
					this.subscription = subscription = new IterableEventQueue();
					dbSubscriptions.set(dbName, subscription);
					subscription.tableById = tableById;
					subscription.auditStore = table.auditStore;
					subscription.dbisDB = table.dbisDB;
					subscription.databaseName = dbName;
					if (resolve) resolve(subscription);
					return subscription;
				}
				this.subscription = subscription;
			}
			static subscribeOnThisThread(_workerIndex, _totalWorkers) {
				// we need a subscription on every thread because we could get subscription requests from any
				// incoming TCP connection
				return true;
			}

			/**
			 * This should be called when there is a local invalidated entry, or an entry that is known to be available
			 * elsewhere on the cluster, and will retrieve from the appropriate node
			 * @param query
			 */
			static async load(entry: any) {
				if (entry) {
					const residencyId = entry.residencyId;
					// await the get(): dbisDB is the raw __dbis__ RocksDB store, so get() returns a Promise on a
					// block-cache miss. Without awaiting, a miss would make `residency` a Promise (truthy) and the
					// `for...of` below would throw. We're already async here, so await rather than block with getSync.
					const residency: readonly string[] = table.residency
						? table.getRecordResidency(entry)
						: entry.residency || (await table.dbisDB.get([Symbol.for('residency_by_id'), residencyId]));
					if (residency) {
						let firstError: Error;
						let reportedAbsence = false;
						let reportedNotResident = false;
						const attemptedNodes = new Set<string>();
						do {
							// This loop is for trying multiple nodes if the first one fails. With each iteration, we add the node to the attemptedConnections,
							// so after fails we progressively try the next best node each time.
							let bestConnection: NodeReplicationConnection;
							let bestNode = '';
							let bestLatency = Infinity;
							for (const nodeName of residency) {
								if (attemptedNodes.has(nodeName)) continue;
								if (nodeName === server.hostname) continue; // don't both connecting to ourselves
								const connection = getRetrievalConnectionByName(nodeName, Replicator.subscription, dbName);
								// find a connection, needs to be connected and we haven't tried it yet
								if (connection?.isConnected) {
									// is connected and not ourselves
									const latency = getReplicationSharedStatus(table.auditStore, dbName, nodeName)[LATENCY_POSITION];
									// choose this as the best connection if latency is lower (or hasn't been tested yet)
									if (!bestConnection || latency < bestLatency) {
										bestConnection = connection;
										bestNode = nodeName;
										bestLatency = latency;
									}
								}
							}
							if (!bestConnection) {
								const allAnswered =
									!firstError &&
									residency.every((nodeName) => nodeName === server.hostname || attemptedNodes.has(nodeName));
								if (allAnswered && reportedAbsence) return;
								const error = new ServerError(
									allAnswered && reportedNotResident
										? `Listed nodes are not resident: ${residency}`
										: `No connection to any other nodes are available: ${residency}`,
									502
								);
								if (firstError) error.cause = firstError;
								throw error;
							}
							const request = {
								requestId: nextId++,
								table,
								entry,
								id: entry.key,
							};
							attemptedNodes.add(bestNode);
							try {
								const found = await bestConnection.getRecord(request);
								if (found) return found;
								if (found === false) reportedNotResident = true;
								else reportedAbsence = true;
							} catch (error) {
								// if we are still connected, must be a non-network error
								if (bestConnection.isConnected) throw error;
								// if we got a network error, record it and try the next node (continuing through the loop)
								logger.warn('Error in load from node', bestNode, error);
								if (!firstError) firstError = error;
							}
						} while (true);
					}
				}
			}
			static isReplicator = true;
		},
		{ intermediateSource: true }
	);
}
const connections = new Map<string, Map<string, NodeReplicationConnection>>();

// A connection that was intentionally torn down — the empty-subscription delayed close marks it
// intentionallyUnsubscribed/isFinished — must not be handed back out of the cache. connect()
// early-returns forever on intentionallyUnsubscribed, so a peer whose subscription set transiently
// emptied (e.g. during a peer restart) and was then restored would otherwise stay permanently dead
// on a connected:false connection that never retries. Callers drop a non-reusable cached connection
// and create a fresh one through the normal connect path. See harper-pro#233 / #289.
export function isReusableConnection(connection?: NodeReplicationConnection): boolean {
	return !!connection && !connection.isFinished && !connection.intentionallyUnsubscribed;
}

/**
 * Returns active subscription connections for the given database, for use by the blob repair sweep.
 * Uses subscription connections (not retrieval connections) so that tableSubscriptionToReplicator
 * is valid inside receiveBlobs — retrieval connections created without a subscription would
 * crash with a TypeError at replicationConnection.ts:receiveBlobs. A side effect is that a
 * blob-save failure during repair sets hasBlobGap on the subscription connection; this stalls
 * lastDurableSequenceId advancement until the next reconnect, which is the same recovery path
 * as any normal blob-save failure (#368).
 */
export function getRepairConnectionsForDB(dbName: string): NodeReplicationConnection[] {
	const result: NodeReplicationConnection[] = [];
	const seen = new Set<NodeReplicationConnection>();
	for (const dbConnections of connections.values()) {
		const conn = dbConnections.get(dbName);
		if (isReusableConnection(conn) && conn.isConnected && !seen.has(conn)) {
			seen.add(conn);
			result.push(conn);
		}
	}
	return result;
}

/**
 * Get or create a connection to the specified node
 * @param url
 * @param subscription
 * @param dbName
 */
function getSubscriptionConnection(
	subscriptionUrl: string,
	connectingUrl: string,
	subscription: any,
	dbName: string,
	nodeName?: string,
	authorization?: string,
	status?: { reused: boolean }
) {
	const connectionKey = getSubscriptionConnectionKey(connectingUrl, subscriptionUrl);
	let dbConnections = connections.get(connectionKey);
	if (!dbConnections) {
		dbConnections = new Map();
		connections.set(connectionKey, dbConnections);
	}
	let connection = dbConnections.get(dbName);
	if (isReusableConnection(connection)) {
		if (status) status.reused = true;
		return connection;
	}
	if (subscription) {
		dbConnections.set(
			dbName,
			(connection = new NodeReplicationConnection(connectingUrl, subscription, dbName, nodeName, authorization))
		);
		connection.subscriptionUrl = subscriptionUrl;
		connection.connect();
		connection.once('finished', () => {
			if (dbConnections.get(dbName) === connection) dbConnections.delete(dbName);
		});
		return connection;
	}
}

export function getSubscriptionConnectionKey(url: string, peerUrl?: string): string {
	return url + '-' + (peerUrl ?? url);
}
const nodeNameToRetrievalConnections = new Map<string, Map<string, NodeReplicationConnection>>();
/**
 * Get connection by node name, using caching
 * */
function getRetrievalConnectionByName(nodeName, subscription, dbName): NodeReplicationConnection {
	let dbConnections = nodeNameToRetrievalConnections.get(nodeName);
	if (!dbConnections) {
		dbConnections = new Map();
		nodeNameToRetrievalConnections.set(nodeName, dbConnections);
	}
	let connection = dbConnections.get(dbName);
	if (isReusableConnection(connection)) return connection;
	// getSync (not get): get() returns a Promise on a RocksDB block-cache miss; `Promise?.url` is undefined,
	// so the connection would silently never be created (no error) for a node that actually exists.
	const node = getHDBNodeTable().primaryStore.getSync(nodeName);
	if (node?.url) {
		connection = new NodeReplicationConnection(getNodeURL(node), subscription, dbName, nodeName, node.authorization);
		// cache the connection
		dbConnections.set(dbName, connection);
		connection.connect();
		connection.once('finished', () => dbConnections.delete(dbName));
	}
	return connection;
}

/**
 * The url is required, not incidental: it arms the keep-alive, and without it this socket is silent
 * for as long as the peer takes to execute (minutes, for a deploy install) and the receive watchdog
 * terminates it at 2 x replication.pingTimeout.
 */
export function operationConnectionOptions(url: string): { url: string } {
	return { url };
}

// setTimeout fires at once when given a longer delay.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * Settles with the node's answer, or rejects on a socket error, on the connection closing first, or at
 * `options.timeoutMs`. A rejection says nothing about whether the operation ran there.
 */
export async function sendOperationToNode(node, operation, options?) {
	if (!options) options = {};
	options.serverName = node.name;
	// covers a row this thread's CA watcher has not seen yet
	const nodeCA = nodeCAPem(node.ca);
	if (nodeCA) options.nodeCA = nodeCA;
	const nodeUrl = getNodeURL(node);
	// The receiver runs a forwarded operation as the connection's node, replacing hdb_user with that
	// identity, so the sender's user record — and its refresh_token — is never needed there.
	let forwarded = operation;
	if (operation.hdb_user !== undefined) {
		forwarded = { ...operation };
		delete forwarded.hdb_user;
	}
	const timeoutMs =
		Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
			? Math.min(options.timeoutMs, MAX_TIMER_DELAY_MS)
			: undefined;
	let socket;
	let settled = false;
	let timer: NodeJS.Timeout | undefined;
	return new Promise((resolve, reject) => {
		if (timeoutMs)
			timer = setTimeout(
				() =>
					reject(
						new Error(
							`${forwarded.operation} to ${nodeUrl} did not answer within ${timeoutMs}ms; its outcome there is unknown`
						)
					),
				timeoutMs
			).unref();
		Promise.resolve()
			.then(() => createWebSocket(nodeUrl, options))
			.then((connected) => {
				socket = connected;
				if (settled) {
					socket.on('error', () => {});
					socket.close();
					return;
				}
				const session = replicateOverWS(socket, operationConnectionOptions(nodeUrl), undefined, 'operation-replies');
				const send = () => {
					// operation may carry a secret (registry token / ssh key / password); redact before
					// logging. logsAtLevel guards the copy so it stays off the non-debug hot path.
					if (logger.logsAtLevel('debug'))
						logger.debug('Sending operation connection to ' + nodeUrl + ' opened', redactOperationForLog(forwarded));
					// A throw inside this listener is an uncaught exception, and leaves this promise pending.
					try {
						// Not `resolve(promise)`: adopting the session's promise would disarm the deadline and close below.
						session.sendOperation(forwarded).then(resolve, reject);
					} catch (error) {
						reject(error);
					}
				};
				socket.on('open', send);
				socket.on('error', (error) => {
					reject(error);
				});
				socket.on('close', (code, reason) => {
					logger.info('Sending operation connection to ' + nodeUrl + ' closed', code);
					const closedFirst = new Error(
						`The connection to ${nodeUrl} closed (${code}${reason?.length ? ` ${reason}` : ''}) before ${forwarded.operation} was answered; its outcome there is unknown`
					);
					// After this turn's microtasks: an answer read in the same turn as the close has queued its
					// settlement already, and must win.
					setImmediate(() => reject(closedFirst));
				});
				if (socket.readyState === 1) send();
			})
			.catch(reject);
	}).finally(() => {
		settled = true;
		clearTimeout(timer);
		socket?.close();
	});
}

/**
 * Subscribe to a node for a database, getting the necessary connection and subscription and signaling the start of the subscription
 * @param request
 */
export function subscribeToNode(request: any) {
	try {
		if (isMainThread) {
			logger.warn(
				`Subscribing on main thread (should not happen in multi-threaded instance)`,
				request.nodes[0].url,
				request.database
			);
		}
		const subscriptionToTable = subscriptionForDatabase(request.database, databaseSubscriptions);
		if (subscriptionToTable.then) logger.info(`Waiting for subscription to database ${request.database}`);
		const connectionStatus = { reused: false };
		const connection = getSubscriptionConnection(
			request.nodes[0].url,
			request.url,
			subscriptionToTable,
			request.database,
			request.name,
			request.nodes[0].authorization,
			connectionStatus
		);
		if (request.nodes[0].name === undefined) {
			// we don't have the node name yet
			connection.tentativeNode = request.nodes[0];
		} else {
			connection.nodeName = request.nodes[0].name;
		}
		// The main-thread-computed multi-hop exclusion set (subscriptionManager.computeExclusionOrigins).
		// The session reads it when building SUBSCRIPTION_REQUEST's excluded list; only overwrite when the
		// request carries one, so a re-subscribe from a path without the set keeps the last known value.
		if (request.exclusionOrigins) connection.exclusionOrigins = request.exclusionOrigins;
		if (request.assignment !== undefined) connection.assignment = request.assignment;
		connection.subscribe(
			request.nodes.filter((node) => {
				return shouldReplicateFromNode(node, request.database);
			}),
			request.replicateByDefault
		);
		// The wedge reconcile (subscriptionManager.findWedgedNodeUrls path) sets forceReconnect so a
		// re-subscribe to an already-cached, still-"reusable" connection actually drives recovery:
		// getSubscriptionConnection returns the existing connection when isReusableConnection is true, and
		// subscribe() alone only re-emits 'subscriptions-updated' — it does not reconnect a wedged socket.
		// Only force the REUSED connection: a freshly-created one already called connect() inside
		// getSubscriptionConnection, and forcing it mid-await (before reconnectScheduled is set) could open a
		// duplicate socket. forceReconnect is otherwise a no-op when a retry is already pending (its
		// reconnectScheduled / isFinished / intentionallyUnsubscribed guards). See harper-pro#466.
		if (request.forceReconnect && connectionStatus.reused) connection.forceReconnect();
	} catch (error) {
		logger.error('Error in subscription to node', request.nodes[0]?.url, error);
	}
}
export async function unsubscribeFromNode({ url, nodes, database, clearStatus = false }) {
	logger.trace('Unsubscribing from node', url, database);
	const connectionKey = getSubscriptionConnectionKey(url, nodes[0]?.url);
	const dbConnections = connections.get(connectionKey);
	const connection = dbConnections?.get(database);
	if (!connection) return;
	// Retire locally before attempting the transport close, not after: close() can throw, and a
	// connection that keeps its cache entry and its owner marker goes on writing DOWN/1008 into the
	// (database, peer) buffer the removal just cleared. unsubscribe() sets intentionallyUnsubscribed
	// before it touches the socket, so a connection dropped here can never reconnect on its own.
	dbConnections.delete(database);
	if (clearStatus) releaseSharedStatusOnUnsubscribe(connection);
	try {
		connection.unsubscribe();
	} catch (error) {
		logger.error('Error unsubscribing from node', url, database, error);
	}
}
// Retire a connection's claim on the (database, peer) shared status when its node leaves the cluster.
//
// `unsubscribe()` only starts the teardown. The socket closes asynchronously, and until it does this session
// keeps writing: its close handler stamps DOWN + close code 1008, and a frame or pong arriving on the still-
// closing socket re-stamps CONNECTED and fresh liveness. Every one of those writes is gated on
// `nodeSubscriptions !== undefined`, which unsubscribing never clears, so all of them land AFTER the main
// thread has zeroed the buffer on removal. A same-process re-add then resolves the same buffer and inherits
// them: cluster_status reports a failure the new link never suffered, or reports it connected before it has
// handshaked — which also clears the down-since baseline findWedgedNodeUrls needs, so a re-added link that
// never opens gets no wedge recovery until liveness ages out (>= 120s).
//
// Dropping `nodeSubscriptions` is the fix because it is the marker every owner-class write already consults,
// including the ones that reach the buffer through replicateOverWS's own closure rather than this handle.
// Only on the removal path: the other unsubscribe caller (replication turned off for a database) keeps its
// entry, and its close still records DOWN. Deliberately does not clear the buffer as well — a re-add can be
// assigned to a different HTTP worker, whose connection this one cannot see, and its CONNECTED stamp must
// survive. (harper-pro#431)
export function releaseSharedStatusOnUnsubscribe(connection) {
	if (!connection) return;
	connection.nodeSubscriptions = undefined;
	connection.sharedStatus = undefined;
}

// Force a wedged-but-connected subscription to tear down and reconnect. Unlike unsubscribeFromNode this
// keeps the cached connection in place (forceReconnect reconnects it), and unlike re-driving via
// subscribe-to-node it actually recovers a connected:true entry: getSubscriptionConnection hands back a
// still-`connected` connection unchanged (isReusableConnection is true), so a re-subscribe is a no-op for
// a connection that is connected but no longer making progress. The main-thread reconcile uses this as a
// defense-in-depth fallback when a subscription is stuck connected:true / Receiving with no progress and
// the worker-local copy-progress watchdog (harper-pro#453) did not recover it. The connection-key lookup
// mirrors unsubscribeFromNode so it resolves the same connection the subscribe path created.
// Apply a recomputed exclusion-origin set (an update-exclusion-origins message from the main thread's
// subscriptionManager broadcast) to every live subscription connection for the database. Each session
// diffs against the list it last sent, so a set that changes nothing sends nothing.
export function updateExclusionOrigins({ database, origins }: { database: string; origins: string[] }) {
	for (const dbConnections of connections.values()) {
		const connection = dbConnections.get(database);
		if (!connection) continue;
		connection.exclusionOrigins = origins;
		connection.emit('exclusion-origins-updated', origins);
	}
}

export function forceReconnectToNode({ url, nodes, database }) {
	const connectionKey = getSubscriptionConnectionKey(url, nodes?.[0]?.url);
	const connection = connections.get(connectionKey)?.get(database);
	if (connection) connection.forceReconnect();
}

(server as any).replication = {
	exportIdMapping,
	getIdOfRemoteNode,
};

// Gracefully drain in-flight replication blob sends before this worker shuts down during a restart,
// so a deploy reload doesn't tear a transfer down mid-stream and leave the peer's copy diverged
// (harper-pro#527 covers the receiver side). Only sends still making progress are waited on, bounded
// by an absolute deadline core supplies; see blobSendDrain.ts.
registerShutdownDrain({
	hasWork: () => hasProgressingBlobSends(),
	drain: (deadlineMs: number) => drainBlobSends(deadlineMs),
});
export function urlToNodeName(nodeUrl) {
	if (nodeUrl) return new URL(nodeUrl).hostname; // this the part of the URL that is the node name, as we want it to match common name in the certificate
}

export function replicatedLmdbDatabases(options): string[] {
	getDatabases();
	const names: string[] = [];
	iterateReplicatedDatabases(options, (database, databaseName) => {
		if (database && databaseStorageEngines(databaseName).has('lmdb')) names.push(databaseName);
	});
	return names.sort();
}

/**
 * Iterate through all the databases and tables that are currently replicated, calling the callback for each.
 * Use this when you only need a one-shot pass over the present state — it does not register any listeners
 * on databaseEventsEmitter, so callers can invoke it in a hot path (e.g. inside a per-node-update handler)
 * without leaking listeners and tripping MaxListenersExceededWarning.
 * @param options
 * @param callback
 */
export function iterateReplicatedDatabases(options, callback) {
	for (const databaseName of Object.getOwnPropertyNames(databases)) {
		forReplicatedDatabase(databaseName, options, callback);
	}
}

// Once its cache entry is gone, nothing else (unsubscribeFromNode included) can reach a link that still has a retry
// armed and a status entry, so the drop has to cancel both.
export function retireDroppedDatabase(databaseName: string, connectionsByUrl = connections) {
	for (const [url, dbConnections] of connectionsByUrl) {
		const dbConnection = dbConnections.get(databaseName);
		if (!dbConnection) continue;
		dbConnections.delete(databaseName);
		try {
			dbConnection.unsubscribe();
		} catch (error) {
			logger.error('Error unsubscribing from a dropped database', url, databaseName, error);
		}
	}
}
/**
 * Iterate through all the databases and tables that are replicated, both those that exist now, and future databases that
 * are added or removed, calling the callback for each. Returns a handle whose remove() unsubscribes both watchers — the
 * caller must call remove() when done, otherwise listeners accumulate on databaseEventsEmitter for the life of the process.
 * @param options
 * @param callback
 */
export function forEachReplicatedDatabase(options, callback) {
	iterateReplicatedDatabases(options, callback);
	// Both listeners must be returned through the same handle, otherwise callers that
	// .remove() the result still leak the dropDatabase listener forever — which over time
	// trips MaxListenersExceededWarning on the global databaseEventsEmitter.
	const removedListener = onRemovedDB((databaseName) => {
		forReplicatedDatabase(databaseName, options, callback);
	});
	const updatedListener = onUpdatedTable((Table) => {
		forReplicatedDatabase(Table.databaseName, options, callback);
	});
	return {
		remove() {
			removedListener.remove();
			updatedListener.remove();
		},
	};
}

function forReplicatedDatabase(databaseName, options, callback) {
	if (databaseResidencyBlockReason(databaseName)) return;
	const database = databases[databaseName];
	logger.trace('Checking replication status of ', databaseName, options?.databases);
	if (replicatesWholeDatabase(databaseName, options?.databases) || !database) callback(database, databaseName, true);
	else if (hasExplicitlyReplicatedTable(databaseName)) callback(database, databaseName, false);
}
function replicatesWholeDatabase(databaseName, configured) {
	return (
		configured === undefined ||
		configured === '*' ||
		configured.includes(databaseName) ||
		configured.some?.((dbConfig) => dbConfig.name === databaseName)
	);
}
export function replicatedDatabaseNames(configured = env.get(CONFIG_PARAMS.REPLICATION_DATABASES)): string[] {
	const names: string[] = [];
	for (const databaseName of Object.getOwnPropertyNames(databases)) {
		if (!databases[databaseName] || databaseResidencyBlockReason(databaseName)) continue;
		if (replicatesWholeDatabase(databaseName, configured) || hasExplicitlyReplicatedTable(databaseName))
			names.push(databaseName);
	}
	return names;
}
function hasExplicitlyReplicatedTable(databaseName) {
	const database = databases[databaseName];
	for (const tableName in database) {
		const table = database[tableName];
		if (table.replicate) return true;
	}
}

export async function replicateOperation(req, options?: { onPeerResult?: (result: any) => void; timeoutMs?: number }) {
	const response: { message: string; replicated?: any[] } = { message: '' };
	if (req.replicated !== false) {
		req.replicated = false; // don't send a replicated flag to the nodes we are sending to
		if (req.operation === 'drop_table') {
			// Every node must retire the same generations: a peer applies the origin's drop time (the marker the
			// local drop just left), not its own clock's, which could postdate a recreate the origin makes next.
			const droppedTime = pendingOrRecordedDropTime(req.schema ?? req.database, req.table);
			if (droppedTime !== undefined) req.droppedTime = droppedTime;
			else delete req.droppedTime;
		}
		logger.trace?.(
			'Replicating operation',
			req.operation,
			'to nodes',
			server.nodes.map((node) => node.name)
		);
		// Dispatch all peers in parallel. Each promise resolves to a normalized result
		// (with `.node` attached), and the optional `onPeerResult` callback fires as
		// each peer settles — letting callers surface per-peer progress in real time
		// rather than waiting for the aggregate at the end.
		const onPeerResult = options?.onPeerResult;
		const timeoutMs = options?.timeoutMs;
		const perPeer = server.nodes.map((node) =>
			sendOperationToNode(node, req, timeoutMs === undefined ? undefined : { timeoutMs })
				.then((value: any) => {
					const result: any = value && typeof value === 'object' ? value : { value };
					result.node = node.name;
					return result;
				})
				.catch((reason) => {
					// Only the operation's name: its body can carry secrets the redaction lists do not know yet.
					logger.warn(`Replicating ${req.operation} to ${node.name} failed:`, reason?.message ?? String(reason));
					const failed: { status: 'failed'; reason: string; node: string; statusCode?: number } = {
						status: 'failed',
						reason: reason?.toString?.() ?? String(reason),
						node: node.name,
					};
					const statusCode = peerAnswerStatus(reason);
					if (statusCode !== undefined) failed.statusCode = statusCode;
					return failed;
				})
				.then((result) => {
					if (onPeerResult) {
						try {
							onPeerResult(result);
						} catch (err) {
							logger.warn?.('onPeerResult callback threw; ignoring', err);
						}
					}
					return result;
				})
		);
		response.replicated = await Promise.all(perPeer);
	}
	return response;
}
server.replication.replicateOperation = replicateOperation;
server.replication.monitorNodeCAs = monitorNodeCAs;
server.replication.sendOperationToNode = sendOperationToNode;
