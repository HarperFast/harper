import { setCertTable } from '../../security/keys.js';
import {
	createCsr,
	signCertificate,
	getReplicationCert,
	getReplicationCertAuth,
	loadForge,
} from '../security/certificate.ts';
import { validateBySchema, validateAndConvertBySchema } from '../../validation/validationWrapper.js';
import Joi from 'joi';
import { get } from '../../utility/environment/environmentManager.js';
import { CONFIG_PARAMS } from '../../utility/hdbTerms.ts';
import { ensureNode, computeSelfReplicates, getConfiguredRoutes } from './subscriptionManager.ts';
import { getHDBNodeTable, selfTopologyLabels } from './knownNodes.ts';
import { validRegion } from './regionTopology.ts';
import { sendOperationToNode, urlToNodeName } from './replicator.ts';
import { getThisNodeName, hostnameToUrl, getThisNodeUrl } from '../../server/nodeName.ts';
import * as hdbLogger from '../../utility/logging/harper_logger.js';
import { handleHDBError, hdbErrors, ClientError } from '../../utility/errors/hdbError.js';
import { server } from '../../server/Server.ts';
import { drainNode, drainTimeoutMs, FENCE_OPERATION, liftFenceAfterRemoval, removeNodeFence } from './nodeRemoval.ts';
import { ownPrivateUrls, receivedPrivateUrls } from './privatePaths.ts';
const { HTTP_STATUS_CODES } = hdbErrors;

const validationSchema = Joi.object({
	hostname: Joi.string(),
	verify_tls: Joi.boolean(),
	replicates: Joi.alternatives().try(Joi.boolean(), Joi.object()),
	sendsTo: Joi.array(),
	receivesFrom: Joi.array(),
	subscriptions: Joi.array(),
	revoked_certificates: Joi.array(),
	shard: Joi.number().integer().min(0).max(65535),
	isLeader: Joi.boolean(),
	force: Joi.boolean(),
	cancel: Joi.boolean(),
	timeout: Joi.number().integer().min(1),
});

// Strict ISO 8601 with a required UTC/offset designator (Z or +/-HH:MM). `new Date(string)` also accepts
// ambiguous forms like "01/02/2024" or a zone-less "2024-01-01T00:00:00" (parsed in the host's local
// time), which would make a start_time cutoff host-dependent, so require an explicit zone.
const ISO_8601_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

const REMOVE_NODE_BACK_TIMEOUT_MS = 30_000;

/** A peer's region as it sent it, validated; a peer that sent none (an older build) is left unlabeled. */
function peerTopologyLabels(source: any): { region?: string | null } {
	if (!source || !('region' in source)) return {};
	return { region: validRegion(source.region) ?? null };
}

/**
 * Resolve the `replicates` value to write for THIS node's own hdb_nodes row from add_node/set_node.
 * Preserve an existing directional record (authored from config routes by startOnMainThread on the main
 * thread) so a registry-set operation running on any worker does not clobber a constrained topology back
 * to full mesh; only derive from config routes (→ `true` when there are no directional routes) when no
 * self-record exists yet. getSync forces the synchronous point read (never a Promise). systemdb-routing.
 */
function selfReplicatesForNodeWrite(): any {
	const existingSelf = getHDBNodeTable().primaryStore.getSync(getThisNodeName());
	if (existingSelf && typeof existingSelf.replicates === 'object') return existingSelf.replicates;
	return computeSelfReplicates(getConfiguredRoutes());
}

// ensureNode patches, so a removed advertisement is cleared explicitly
function ownRowPrivateUrls(privateUrls: unknown): unknown {
	if (privateUrls) return privateUrls;
	return getHDBNodeTable().primaryStore.getSync(getThisNodeName())?.private_urls ? null : undefined;
}

/**
 * Can add, update or remove a node from replication
 * @param req
 */
export async function setNode(req: any) {
	if (!req.hostname) req.hostname = req.node_name || req.name;
	if (req.verify_tls !== undefined) req.rejectUnauthorized = req.verify_tls;
	let { url, hostname } = req;
	if (!url) url = hostnameToUrl(hostname);
	else if (!hostname) hostname = req.hostname = urlToNodeName(url);
	const { error: validation, value: validated } = validateAndConvertBySchema(req, validationSchema);
	if (validation) {
		throw handleHDBError(validation, validation.message, HTTP_STATUS_CODES.BAD_REQUEST, undefined, undefined, true);
	}
	if (req.shard !== undefined) req.shard = validated.shard;

	// Normalize and validate the optional data cutoff at the boundary, and persist a number so readers see
	// one shape. Only a strict ISO 8601 UTC string or an epoch-ms number is accepted; anything else (a typo
	// like "yesterday", or an ambiguous host-local form) is rejected rather than accepted and silently
	// downgraded to a full copy, which is the opposite of what start_time asks for.
	if (req.start_time != null) {
		let normalized: number;
		if (typeof req.start_time === 'number') normalized = req.start_time;
		else if (typeof req.start_time === 'string' && ISO_8601_UTC.test(req.start_time))
			normalized = new Date(req.start_time).getTime();
		else normalized = NaN;
		if (!Number.isFinite(normalized)) {
			throw new ClientError(
				`start_time must be an ISO 8601 UTC timestamp (e.g. 2024-01-01T00:00:00Z) or epoch milliseconds, received ${JSON.stringify(req.start_time)}`
			);
		}
		req.start_time = normalized;
	}

	if (req.operation === 'remove_node') {
		if (!url && !hostname) throw new ClientError('url or hostname is required for remove_node operation');
		// Joi's converted values: a string "false" must not reach `if (force)` as a truthy string
		return removeNodeFromTable(hostname, url, getHDBNodeTable(), sendOperationToNode, {
			force: validated.force,
			cancel: validated.cancel,
			timeout: validated.timeout,
		});
	}

	const thisUrl = getThisNodeUrl();
	if (hostname === getThisNodeName() || (url && url === thisUrl))
		assertOwnShard(req.operation ?? 'set_node', req.shard);
	if (!url) throw new ClientError('url required for this operation');
	if (thisUrl == null) throw new ClientError('replication url is missing from harperdb-config.yaml');

	let rep;
	let csr;
	let csrPrivateKeyName;
	let cert_auth;
	if (url?.startsWith('wss:')) {
		rep = await getReplicationCert();
		if (!rep) throw new Error('Unable to find a certificate to use for replication');
		const caRecord = await getReplicationCertAuth();
		if (rep.options.is_self_signed || req.force_signing) {
			// Create the certificate signing request that will be sent to the other node
			const csrResult = await createCsr();
			csr = csrResult.pem;
			csrPrivateKeyName = csrResult.privateKeyName;
			hdbLogger.info('Sending CSR to target node:', url);
		} else if (caRecord) {
			cert_auth = caRecord.certificate;
			hdbLogger.info('Sending CA named', caRecord.name, 'to target node', url);
		}
	}

	// This is the record that will be added to the other nodes hdbNodes table
	const targetAddNodeObj: any = {
		operation: 'add_node_back',
		hostname: getThisNodeName(),
		target_hostname: hostname,
		url: thisUrl,
		csr,
		cert_auth,
		authorization: req.retain_authorization ? req.authorization : null,
		joining: req.operation !== 'update_node',
	};
	if (get(CONFIG_PARAMS.REPLICATION_SHARD) !== undefined) targetAddNodeObj.shard = get(CONFIG_PARAMS.REPLICATION_SHARD);
	Object.assign(targetAddNodeObj, selfTopologyLabels());
	const privateUrls = ownPrivateUrls();
	// sent even when empty, so a peer clears an advertisement this node no longer has
	targetAddNodeObj.private_urls = privateUrls ?? null;

	if (req.subscriptions) {
		targetAddNodeObj.subscriptions = req.subscriptions.map(reverseSubscription);
	} else targetAddNodeObj.subscriptions = null;

	// Pass route exclusions to the peer with directions swapped: what LOCAL sends to PEER
	// becomes what PEER receives from LOCAL, and vice versa.
	if (req.sendsTo || req.receivesFrom) {
		targetAddNodeObj.sendsTo = req.receivesFrom;
		targetAddNodeObj.receivesFrom = req.sendsTo;
	}

	if (req.hasOwnProperty('subscribe') || req.hasOwnProperty('publish')) {
		const rev = reverseSubscription(req);
		targetAddNodeObj.subscribe = rev.subscribe;
		targetAddNodeObj.publish = rev.publish;
	}

	if (req?.authorization?.username && req?.authorization?.password) {
		req.authorization =
			'Basic ' + Buffer.from(req.authorization.username + ':' + req.authorization.password).toString('base64');
	}

	let targetNodeResponse: any;
	let targetNodeResponseError: Error;
	hdbLogger.debug('sending add_node_back operation', targetAddNodeObj);
	try {
		targetNodeResponse = await sendOperationToNode({ url }, targetAddNodeObj, req);
	} catch (err) {
		err.message = `Error returned from ${url}: ` + err.message;
		hdbLogger.warn('Error adding node:', url, 'to cluster:', err);
		targetNodeResponseError = err;
	}

	if (csr && (!targetNodeResponse?.certificate || !targetNodeResponse?.certificate?.includes?.('BEGIN CERTIFICATE'))) {
		if (targetNodeResponseError) {
			targetNodeResponseError.message += ' and connection was required to sign certificate';
			throw targetNodeResponseError;
		}
		throw new Error(
			`Unexpected certificate signature response from node ${url} response: ${JSON.stringify(targetNodeResponse)}`
		);
	}

	if (csr) {
		hdbLogger.info('CSR response received from node:', url, 'saving certificate and CA in hdb_certificate');

		await setCertTable({
			name: loadForge().pki.certificateFromPem(targetNodeResponse.signingCA).issuer.getField('CN').value,
			certificate: targetNodeResponse.signingCA,
			is_authority: true,
		});

		if (targetNodeResponse.certificate) {
			await setCertTable({
				// give it a different name so we don't interfere with existing certificates
				name: `${getThisNodeName()}-replication`,
				uses: ['replication'],
				certificate: targetNodeResponse.certificate,
				private_key_name: csrPrivateKeyName ?? rep?.options?.key_file,
				is_authority: false,
				is_self_signed: false,
			});
		}
		cert_auth = targetNodeResponse.signingCA;
	}

	const nodeRecord: any = { url, ca: targetNodeResponse?.usingCA };
	if (req.hostname) nodeRecord.name = req.hostname;
	if (req.subscriptions) nodeRecord.subscriptions = req.subscriptions;
	else if (req.sendsTo || req.receivesFrom)
		// Directional peer record. NO blanket `sends: true`: that short-circuits shouldReplicateFromNode's
		// else-branch to "feeds every database", defeating the sendsTo allow-list. Carry sendsTo/receivesFrom
		// through unmodified so the receive/send gates restrict by database (and target), matching the
		// config-route shape iterateRoutes produces. harper-pro#498 / systemdb-routing.
		nodeRecord.replicates = { sendsTo: req.sendsTo, receivesFrom: req.receivesFrom };
	else nodeRecord.replicates = true;
	if (req.start_time) {
		nodeRecord.start_time = typeof req.start_time === 'string' ? new Date(req.start_time).getTime() : req.start_time;
	}
	if (req.retain_authorization) nodeRecord.authorization = req.authorization;
	if (req.revoked_certificates) nodeRecord.revoked_certificates = req.revoked_certificates;
	if (targetNodeResponse?.shard !== undefined) nodeRecord.shard = targetNodeResponse.shard;
	else if (req.shard !== undefined) nodeRecord.shard = req.shard;
	if (targetNodeResponse) Object.assign(nodeRecord, peerTopologyLabels(targetNodeResponse));
	const peerPrivateUrls = receivedPrivateUrls(
		targetNodeResponse,
		getHDBNodeTable().primaryStore.getSync(targetNodeResponse?.nodeName ?? nodeRecord.name ?? urlToNodeName(url))
	);
	if (peerPrivateUrls !== undefined) nodeRecord.private_urls = peerPrivateUrls;
	// isLeader is LOCAL-ONLY: it means "this peer is my leader; request a full-table copy from it".
	// It must NOT be forwarded to the peer via targetAddNodeObj — doing so would cause the peer
	// to treat this node as its leader and attempt to full-copy in the wrong direction.
	if (req.isLeader !== undefined) nodeRecord.isLeader = req.isLeader;
	// An isLeader bridge peer (e.g. a v4 source in a v4->v5 migration) must stay invisible to the
	// rest of the mesh: its hdb_nodes row carries replicates.sends, so if it replicated to v5 leaves
	// they would each open a direct (and unauthorized) subscription to it. Persist the row with the
	// LOCAL_ONLY metadata bit so it lives in the normal hdb_nodes table (driving this node's own
	// watcher/subscription/full-copy and surviving restart) but is never sent to any peer (harper-pro #246).
	const writeNodeLocalOnly = req.isLeader === true;

	if (nodeRecord.replicates) {
		const thisNode: any = {
			url: thisUrl,
			ca: cert_auth,
			// Don't clobber a constrained (directional) self-record back to full-mesh just because
			// add_node/set_node ran. The directional self-record is written from config routes by
			// startOnMainThread (main thread); an operation handler may run on any worker, where the
			// route list isn't populated, so PRESERVE an existing directional record and only derive/
			// default (→ `true` for a node with no directional routes) when none exists yet. getSync
			// forces the synchronous point read (never a Promise). systemdb-routing.
			replicates: selfReplicatesForNodeWrite(),
			subscriptions: null,
		};
		if (get(CONFIG_PARAMS.REPLICATION_SHARD) !== undefined) thisNode.shard = get(CONFIG_PARAMS.REPLICATION_SHARD);
		Object.assign(thisNode, selfTopologyLabels());
		const ownPrivate = ownRowPrivateUrls(privateUrls);
		if (ownPrivate !== undefined) thisNode.private_urls = ownPrivate;

		if (req.retain_authorization) thisNode.authorization = req.authorization;
		if (req.start_time) thisNode.start_time = req.start_time;
		await ensureNode(getThisNodeName(), thisNode);
	}
	await ensureNode(
		targetNodeResponse ? targetNodeResponse.nodeName : (nodeRecord.name ?? urlToNodeName(url)),
		nodeRecord,
		writeNodeLocalOnly ? { localOnly: true } : undefined
	);
	let message: string;
	if (req.operation === 'update_node') {
		message = `Successfully updated '${url}'`;
	} else {
		await liftFenceAfterRemoval(false);
		message = `Successfully added '${url}' to cluster`;
	}
	if (targetNodeResponseError) {
		// Opt-in only, so add_node/set_node keep reporting success-with-warning for every other caller:
		// the local peer row is written either way, but for a caller whose next step depends on the
		// leader having accepted this node — cloneNode, which then skips setup on restart — a warning
		// inside a success string is indistinguishable from success. requirePeerAck makes it a failure.
		if (req.requirePeerAck) {
			targetNodeResponseError.message = `${url} did not accept this node: ${targetNodeResponseError.message}`;
			throw targetNodeResponseError;
		}
		message += ' but there was an error updating target node: ' + targetNodeResponseError.message;
	}
	return message;
}

/**
 * Is called by other node when an add_node operation is requested
 * @param req
 */
export async function addNodeBack(req) {
	hdbLogger.trace('addNodeBack received request:', req);

	let certs: any = {};
	// If the add_node req has a CSR attached, return the CA that was used to issue the CSR,
	// else return whatever CA this node is using for replication
	let originCa: string;
	if (!req.csr) {
		// If there is no CSR in the request there should be a CA, use this CA in the hdbNodes record for origin node
		originCa = req?.cert_auth;
		hdbLogger.info('addNodeBack received CA from node:', req.url);
	} else {
		certs = await signCertificate(req);
		originCa = certs.signingCA;
		hdbLogger.info(
			'addNodeBack received CSR from node:',
			req.url,
			'this node will use and respond with CA that was used to issue CSR'
		);
	}

	const nodeRecord: any = { url: req.url, ca: originCa };
	if (req.subscriptions) nodeRecord.subscriptions = req.subscriptions;
	else if (req.sendsTo || req.receivesFrom) {
		// Mirror setNode: no blanket `sends: true` (see the note there) so the directional entries actually
		// gate. systemdb-routing.
		nodeRecord.replicates = { sendsTo: req.sendsTo, receivesFrom: req.receivesFrom };
		nodeRecord.subscriptions = null;
	} else {
		nodeRecord.replicates = true;
		nodeRecord.subscriptions = null;
	}

	if (req.start_time) nodeRecord.start_time = req.start_time;
	if (req.authorization) nodeRecord.authorization = req.authorization;
	if (req.shard !== undefined) nodeRecord.shard = req.shard;
	Object.assign(nodeRecord, peerTopologyLabels(req));
	const peerPrivateUrls = receivedPrivateUrls(req, getHDBNodeTable().primaryStore.getSync(req.hostname));
	if (peerPrivateUrls !== undefined) nodeRecord.private_urls = peerPrivateUrls;

	const privateUrls = ownPrivateUrls();
	certs.private_urls = privateUrls ?? null;

	const rep = await getReplicationCert();
	if (!rep && (req.csr || req.url?.startsWith('wss:'))) {
		throw new Error('Unable to find a certificate to use for replication');
	}
	const repCa = rep ? await getReplicationCertAuth() : undefined;
	if (nodeRecord.replicates) {
		const thisNode: any = {
			url: getThisNodeUrl(),
			// Preserve a directional self-record, not a forced `true` — mirror setNode so the responder side
			// of the handshake also keeps a constrained topology. systemdb-routing.
			replicates: selfReplicatesForNodeWrite(),
			subscriptions: null,
		};
		if (repCa) thisNode.ca = repCa.certificate;
		if (get(CONFIG_PARAMS.REPLICATION_SHARD) !== undefined) {
			thisNode.shard = get(CONFIG_PARAMS.REPLICATION_SHARD);
			certs.shard = thisNode.shard;
		}
		Object.assign(thisNode, selfTopologyLabels());
		Object.assign(certs, selfTopologyLabels());
		const ownPrivate = ownRowPrivateUrls(privateUrls);
		if (ownPrivate !== undefined) thisNode.private_urls = ownPrivate;

		if (req.start_time) thisNode.start_time = req.start_time;
		if (req.authorization) thisNode.authorization = req.authorization;
		await ensureNode(getThisNodeName(), thisNode);
	}
	await ensureNode(req.hostname, nodeRecord);
	if (req.joining === true) await liftFenceAfterRemoval(false);
	certs.nodeName = getThisNodeName();

	certs.usingCA = repCa?.certificate; // in addition to the signed CA, we need to return the CA that is being used for the active certificate
	hdbLogger.info('addNodeBack responding to:', req.url, 'with CA named:', repCa?.name);

	return certs;
}

export interface RemoveNodeOptions {
	force?: boolean;
	cancel?: boolean;
	timeout?: number;
	drain?: typeof drainNode;
}

/**
 * A live node is drained first (`nodeRemoval.ts`): it stops accepting local writes, and its row is deleted only
 * once every peer that must hold its writes has them. The local removal stands even when the peer does not
 * confirm its reciprocal; the result says so.
 */
export async function removeNodeFromTable(
	hostname: string,
	url: string,
	hdbNodes,
	sendOperation,
	{ force = false, cancel = false, timeout, drain = drainNode }: RemoveNodeOptions = {}
) {
	const found = await findExistingNodeRecord(hostname, url, hdbNodes);
	// Only the exact name selects this node's own row: removing it takes this node out of replication
	// with every peer, too broad an effect to reach through an address.
	if (!found || (found.name !== hostname && found.name === getThisNodeName())) {
		throw new ClientError(hostname + ' does not exist');
	}
	const { name, record } = found;
	if (force && cancel) throw new ClientError('force and cancel cannot be combined', 400);
	if (cancel) {
		await sendFenceCancel(name, record, sendOperation);
		return `Cancelled the removal of '${name}': it accepts local writes again and remains a member`;
	}
	// An exact-key hit wins over other rows at the same url; refusing it would also refuse their exact
	// names, leaving no way to remove either.
	const othersAtUrl = (await rowsAtUrl(record.url, hdbNodes)).filter((node) => node.name !== name);
	const timeoutMs = drainTimeoutMs(timeout);
	let drained: string;
	if (force)
		drained = '; removed without waiting for its writes to reach its peers, so writes only it held may be lost';
	else {
		const fence = await drain(name, record, timeoutMs, sendOperation, (peer) => hdbNodes.get(peer));
		const peers = new Set(Object.values(fence.databases).flatMap((database) => database.peers));
		drained = peers.size
			? `; its writes reached ${peers.size} peer${peers.size === 1 ? '' : 's'} before it was removed`
			: '';
	}

	// Revoke locally before notifying the peer: the dynamic send-authorization watch acts on this
	// delete, so the peer's access must not outlive a round trip to that (possibly offline or
	// unreachable) peer. The reciprocal remove_node_back below travels on its own operation
	// connection, so it is unaffected by the teardown this delete triggers.
	await hdbNodes.delete(name);

	let message = `Successfully removed '${name}' from cluster`;
	try {
		await sendOperation(
			record,
			{
				operation: 'remove_node_back',
				name:
					record.subscriptions?.length > 0
						? getThisNodeName() // explicit subscriptions: the peer removes its record for this node
						: name, // full replication: the peer removes its own record, so it stops replicating
			},
			{ timeoutMs: REMOVE_NODE_BACK_TIMEOUT_MS }
		);
	} catch (error) {
		hdbLogger.warn(`Removal of '${name}' was not confirmed by that node, which may still hold its record:`, error);
		message += ` but removal on the target node was not confirmed: ${error.message}`;
	}
	if (othersAtUrl.length > 0) {
		message += `; still registered at ${record.url} and not removed: ${othersAtUrl.map((node) => `'${node.name}'`).join(', ')}`;
	}
	return message + drained;
}

async function sendFenceCancel(name: string, record: any, sendOperation) {
	const operation = { operation: FENCE_OPERATION, node: name, cancel: true };
	if (name === getThisNodeName())
		await removeNodeFence({ ...operation, hdb_user: { name, role: { permission: { super_user: true } } } });
	else await sendOperation(record, operation, { timeoutMs: REMOVE_NODE_BACK_TIMEOUT_MS });
}

async function rowsAtUrl(url: string, hdbNodes) {
	const rows = [];
	if (!url) return rows;
	for await (const node of hdbNodes.search({})) {
		if (node?.url === url) rows.push(node);
	}
	return rows;
}

/**
 * Is called by other node when remove_node is requested and
 * system tables are not replicating
 */
export async function removeNodeBackFromTable(req, hdbNodes, liftFence = liftFenceAfterRemoval) {
	const callerName = req.hdb_user?.name;
	if (!callerName || (req.name !== callerName && req.name !== getThisNodeName())) {
		throw new ClientError(`remove_node_back may only remove the authenticated peer or this node, not '${req.name}'`);
	}
	//  delete the record
	await hdbNodes.delete(req.name);
	// A finalized fence belongs to this node's own removal: deleting one peer's row while others remain is not that
	// removal, and another coordinator may be about to delete this node on the strength of receipts taken under it.
	await liftFence(req.name === getThisNodeName() || !(await holdsPeerRow(hdbNodes)));
}

async function holdsPeerRow(hdbNodes): Promise<boolean> {
	const thisNode = getThisNodeName();
	for await (const node of hdbNodes.search({})) if (node?.name && node.name !== thisNode) return true;
	return false;
}

export async function removeNodeBack(req) {
	hdbLogger.trace('removeNodeBack received request:', req);
	await removeNodeBackFromTable(req, getHDBNodeTable());
}

function reverseSubscription(subscription) {
	const { subscribe, publish } = subscription;
	return { ...subscription, subscribe: publish, publish: subscribe };
}

/**
 * Direct primary-key lookup first, falling back to a table scan matching on `url` because
 * `setNode()` stores a row under the PEER-reported name, which can differ from the hostname a
 * caller used to reach it. The fallback refuses an address that matches more than one row: `name` is
 * the only key, so a stale row can share a url with the live one, and callers delete or rewrite what
 * this returns.
 */
export async function findExistingNodeRecord(hostname: string, url: string, hdbNodes = getHDBNodeTable()) {
	const direct = await hdbNodes.get(hostname);
	if (direct) return { name: hostname, record: direct };
	const matches = await rowsAtUrl(url, hdbNodes);
	if (matches.length > 1) {
		throw new ClientError(
			`${hostname} matches more than one registered node (${matches.map((node) => node.name).join(', ')}); specify the node name`
		);
	}
	if (matches.length === 1) return { name: matches[0].name, record: matches[0] };
	return undefined;
}

/** This node's own row follows replication.shard, which ensureThisNode writes back at every start. */
function assertOwnShard(operation: string, shard: unknown) {
	const configuredShard = get(CONFIG_PARAMS.REPLICATION_SHARD);
	if (shard !== undefined && shard !== configuredShard) {
		throw new ClientError(
			`${operation} cannot set this node's shard to ${shard}: it follows replication.shard (${configuredShard ?? 'not set'}); change replication.shard and restart instead`
		);
	}
}

const FIELDS_REQUIRING_FULL_SETNODE = ['url', 'isLeader', 'retain_authorization', 'start_time', 'force_signing'];

/**
 * revoked_certificates/shard are read from THIS node's own row, so those patch it locally with no
 * peer contact. Anything else needs setNode(), which resets omitted topology to full mesh and
 * derives a default url from this node's own port -- both carried forward from the existing row.
 */
export async function updateNode(req: any) {
	const hostname = req.hostname || req.node_name || req.name || (req.url ? urlToNodeName(req.url) : undefined);
	const url = req.url || (hostname ? hostnameToUrl(hostname) : undefined);
	if (req.replicates !== undefined) {
		throw new ClientError(
			`update_node does not support 'replicates'; use 'subscriptions'/'sendsTo'/'receivesFrom' to change topology, or set_node to reset to full replication`
		);
	}
	if ((req.subscribe !== undefined || req.publish !== undefined) && !req.subscriptions) {
		throw new ClientError(
			`update_node does not support top-level 'subscribe'/'publish' without 'subscriptions'; supply a subscriptions array, or use set_node`
		);
	}
	if (req.shard !== undefined) {
		const { error, value } = validateAndConvertBySchema({ shard: req.shard }, validationSchema);
		if (error) throw new ClientError(error.message);
		req.shard = value.shard;
	}
	const requestHasTopology = Boolean(req.subscriptions || req.sendsTo || req.receivesFrom);
	// Classified before req.url is filled from the stored row below, which would make every request look
	// like a url change.
	const metadataOnly =
		!requestHasTopology &&
		(req.revoked_certificates !== undefined || req.shard !== undefined) &&
		!FIELDS_REQUIRING_FULL_SETNODE.some((field) => req[field] !== undefined);

	if (hostname) {
		const found = await findExistingNodeRecord(hostname, url);
		if ((found?.name ?? hostname) === getThisNodeName()) assertOwnShard('update_node', req.shard);
		if (found) {
			// Normalize to the row's own identity regardless of which path runs below, so an alias or a
			// custom port/scheme a caller used to reach the peer is never mistaken for a change to apply.
			req.hostname = found.name;
			req.url ??= found.record.url;

			if (!requestHasTopology) {
				if (metadataOnly) {
					const validation = validateBySchema(req, validationSchema);
					if (validation) {
						throw handleHDBError(
							validation,
							validation.message,
							HTTP_STATUS_CODES.BAD_REQUEST,
							undefined,
							undefined,
							true
						);
					}
					const patch: any = {};
					if (req.revoked_certificates) patch.revoked_certificates = req.revoked_certificates;
					if (req.shard !== undefined) patch.shard = req.shard;
					await ensureNode(found.name, patch);
					return `Successfully updated '${found.record.url}'`;
				}
				const directional = found.record.replicates;
				const hasDirectionalArrays =
					directional && typeof directional === 'object' && (directional.sendsTo || directional.receivesFrom);
				if (Array.isArray(found.record.subscriptions)) req.subscriptions = found.record.subscriptions;
				else if (hasDirectionalArrays) {
					req.sendsTo = directional.sendsTo;
					req.receivesFrom = directional.receivesFrom;
				} else if (directional !== true) {
					throw new ClientError(
						`update_node cannot apply this change to '${hostname}' without also carrying its existing replication topology forward, and that topology cannot be re-expressed automatically; use set_node to change topology and metadata together`
					);
				}
			}
		}
	}
	return setNode(req);
}

server.registerOperation?.({
	name: 'set_node',
	execute: setNode,
	httpMethod: 'PUT',
	parametersSchema: [{ name: 'hostname', in: 'path', schema: { type: 'string' } }],
});
server.registerOperation?.({
	name: 'add_node',
	execute: setNode,
	httpMethod: 'PUT',
	parametersSchema: [{ name: 'hostname', in: 'path', schema: { type: 'string' } }],
});
server.registerOperation?.({
	name: 'update_node',
	execute: updateNode,
	httpMethod: 'PUT',
	parametersSchema: [{ name: 'hostname', in: 'path', schema: { type: 'string' } }],
});
server.registerOperation?.({
	name: 'add_node_back',
	execute: addNodeBack,
	httpMethod: 'PUT',
	parametersSchema: [{ name: 'hostname', in: 'path', schema: { type: 'string' } }],
});
server.registerOperation?.({
	name: 'remove_node_back',
	execute: removeNodeBack,
	httpMethod: 'DELETE',
});
server.registerOperation?.({
	name: 'remove_node',
	execute: setNode,
	httpMethod: 'DELETE',
	parametersSchema: [{ name: 'hostname', in: 'path', schema: { type: 'string' } }],
});
