'use strict';

import { residencyStatus } from './residencyTopology.ts';
import { parentPort } from 'worker_threads';
import { onMessageByType } from '../../server/threads/manageThreads.js';
import { getThisNodeName } from '../../server/nodeName.ts';
import { requestClusterStatus } from './subscriptionManager.ts';
import { getReplicationSharedStatus, getHDBNodeTable } from './knownNodes.ts';
import {
	CONFIRMATION_STATUS_POSITION,
	RECEIVED_VERSION_POSITION,
	RECEIVED_TIME_POSITION,
	SENDING_TIME_POSITION,
	SENDING_TIME_COPYING,
	RECEIVING_STATUS_POSITION,
	RECEIVING_STATUS_RECEIVING,
	BACK_PRESSURE_RATIO_POSITION,
	BLOB_FAILURE_COUNT_POSITION,
	LAST_BLOB_FAILURE_TIME_POSITION,
	readConnectionTruth,
	readFireCounters,
	type ConnectionTruth,
} from './replicationConnection.ts';
import { readStuckCopy } from './copyStall.ts';
import { PATH_NAMES } from './privatePaths.ts';
import { CONNECTION_PATH_POSITION } from './sharedStatusSlots.ts';
import '../../server/serverHelpers/serverUtilities.ts';
import { redactUrlCredentials } from '../../utility/urlCredentials.ts';

// Keyed by request id: the main thread's answer takes a bounded fan-out, so two cluster_status calls on
// one worker can overlap, and a single resolver slot would leave the first caller pending forever.
const clusterStatusResolvers = new Map<number, (message: any) => void>();
let nextClusterStatusRequestId = 1;
onMessageByType('cluster-status', (message) => {
	const resolve = clusterStatusResolvers.get(message.requestId);
	if (resolve) {
		clusterStatusResolvers.delete(message.requestId);
		resolve(message);
	}
});
/**
 * Function will msg all the remote nodes in the hdbNodes table. From the replies
 * it gets back from each node and the details in the hdbNodes table it will
 * generate a status object. All the status objects are pushed to an array and returned.
 * @returns {Promise<{is_enabled: *, node_name: *, connections: *[]}>}
 */
export async function clusterStatus() {
	let response;
	if (parentPort) {
		const requestId = nextClusterStatusRequestId++;
		response = await new Promise((resolve) => {
			clusterStatusResolvers.set(requestId, resolve);
			parentPort.postMessage({ type: 'request-cluster-status', requestId });
		});
	} else {
		response = await requestClusterStatus();
	}

	// Augment the response with replication status information
	for (let connection of response.connections) {
		const remoteNodeName = connection.name;
		for (let socket of connection.database_sockets) {
			const databaseName = socket.database;
			const lastClose = socket.lastClose;
			delete socket.lastClose;
			const awaitingOwnReport = socket.awaitingOwnReport;
			delete socket.awaitingOwnReport;
			let auditStore;
			for (let table of Object.values(databases[databaseName] || {})) {
				auditStore = table.auditStore;
				if (auditStore) break;
			}
			if (!auditStore) {
				if (!socket.connected) socket.peerCapabilities = undefined;
				const lastConnectionError = describeLastConnectionError(NO_TRUTH, lastClose);
				if (lastConnectionError) socket.lastConnectionError = lastConnectionError;
				continue;
			}
			applySharedStatus(socket, getReplicationSharedStatus(auditStore, databaseName, remoteNodeName));
			// W1 (harper-pro#431): the shared-memory connection truth is authoritative over the edge-triggered
			// map mirror in requestClusterStatus, which can still read connected:true for an open-but-idle
			// wedge that never delivered a disconnect (#289/#233). Also surface the last disconnect (#214).
			const truth = readConnectionTruth(auditStore, databaseName, remoteNodeName);
			if (truth) {
				socket.connected = reportedConnected(truth.connected, awaitingOwnReport);
				// Capabilities belong to the live socket. Nothing clears the stored value on disconnect —
				// that would be a second racing message to fence — so a down link omits it here instead.
				if (!socket.connected) {
					socket.peerCapabilities = undefined;
					socket.path = undefined;
				}
				// Surface the last proof-of-life (handshake/pong/receive stamp) so an operator — and the
				// watchdog-demotion soak (#431) — can see how fresh the truth behind `connected` is, and
				// distinguish "connected, actively alive" from "connected, liveness nearing the stale window".
				socket.lastLiveness = asDate(truth.lastLiveness);
				const lastConnectionError = describeLastConnectionError(truth, lastClose);
				if (lastConnectionError) socket.lastConnectionError = lastConnectionError;
			}
		}
	}

	// Add node name and shard/url info for this node
	response.node_name = getThisNodeName();
	// If it doesn't exist and or needs to be updated.
	// getSync (not get): a get() Promise on a cache miss has no .shard/.url, so cluster_status would
	// silently omit this node's shard/url once hdb_nodes grows past the block cache.
	const thisNode = getHDBNodeTable().primaryStore.getSync(response.node_name);
	if (thisNode?.shard != undefined) response.shard = thisNode.shard;
	if (thisNode?.url) response.url = thisNode.url;
	// is_enabled now reports whether this node is an active cluster member (harper-pro#217): a removed node
	// (or one with no peers) has no connections and reports false, instead of the previous always-true that
	// hid removal. `connections` is the per-peer list requestClusterStatus assembles from nodeMap; once a
	// removed node's hdb_nodes delete propagates to onNodeUpdate(null) the peer is dropped and this flips.
	response.is_enabled = response.connections.length > 0;

	response.sharding = residencyStatus();
	return response;
}
// a database with no local tables yet has no shared status to read
const NO_TRUTH: ConnectionTruth = { connected: false, state: 0, lastLiveness: 0 };
// the mirror can lag the shared-memory truth, so a reason explains only the close whose code it matches; a link that
// never opened has no shared status to stamp, and then the mirror is the only record
export function describeLastConnectionError(
	truth: ConnectionTruth,
	lastClose?: { code: number; reason?: string; at?: number }
): { code: number; time?: string; reason?: string } | undefined {
	if (truth.errorCode == null) {
		if (!lastClose) return;
		const error: { code: number; time?: string; reason?: string } = {
			code: lastClose.code,
			time: asDate(lastClose.at),
		};
		if (lastClose.reason) error.reason = redactUrlCredentials(lastClose.reason);
		return error;
	}
	const error: { code: number; time?: string; reason?: string } = {
		code: truth.errorCode,
		time: asDate(truth.errorTime),
	};
	if (lastClose?.reason && lastClose.code === truth.errorCode) error.reason = redactUrlCredentials(lastClose.reason);
	return error;
}
/**
 * The `connected` cluster_status reports from the shared-buffer truth. An entry that replaced a still-live
 * owner reads down until its own assignment reports a connect (`awaitingOwnReport`, harper#5328 item 1): the
 * buffer records no owner, so until then a `CONNECTED` there can be the retired owner's queued pong or
 * handshake rather than a connection the replacement opened.
 */
export function reportedConnected(truthConnected: boolean, awaitingOwnReport: boolean | undefined): boolean {
	return truthConnected && awaitingOwnReport !== true;
}

export function applySharedStatus(socket, replicationSharedStatus: Float64Array) {
	socket.lastCommitConfirmed = asDate(replicationSharedStatus[CONFIRMATION_STATUS_POSITION]);
	socket.lastReceivedRemoteTime = asDate(replicationSharedStatus[RECEIVED_VERSION_POSITION]);
	socket.lastReceivedLocalTime = asDate(replicationSharedStatus[RECEIVED_TIME_POSITION]);
	// Raw version timestamp for precise sync comparison (preserves float64 precision)
	socket.lastReceivedVersion = replicationSharedStatus[RECEIVED_VERSION_POSITION];
	// one read: another worker can start or finish a copy between two reads of the slot
	const sendingTime = replicationSharedStatus[SENDING_TIME_POSITION];
	socket.sendingMessage = sendingTime === SENDING_TIME_COPYING ? 'Copying' : asDate(sendingTime);
	socket.backPressurePercent = replicationSharedStatus[BACK_PRESSURE_RATIO_POSITION] * 100;
	socket.lastReceivedStatus =
		replicationSharedStatus[RECEIVING_STATUS_POSITION] === RECEIVING_STATUS_RECEIVING ? 'Receiving' : 'Waiting';
	// Blob-replication divergence (harper-pro#386): a non-zero count means replicated blobs failed
	// to save durably on this link. `connected: true` alone can hide that; surface it here so an
	// operator (or alert) sees the divergence and its recency.
	// `|| undefined` so a healthy link omits the field entirely (matching lastBlobFailure's asDate(0)).
	socket.blobReplicationFailures = replicationSharedStatus[BLOB_FAILURE_COUNT_POSITION] || undefined;
	socket.lastBlobFailure = asDate(replicationSharedStatus[LAST_BLOB_FAILURE_TIME_POSITION]);
	// Per-mechanism recovery-fire counts for this link (harper-pro#431) — how often each watchdog
	// or reconcile net fired while the shared-memory truth already read down (`redundant`) versus
	// while it still read up (`loadBearing`, i.e. that mechanism was the only layer that saw the
	// problem). This is the evidence the later watchdog-demotion decision is meant to rest on; nothing
	// in the recovery paths reads it. Omitted entirely for a link where nothing has ever fired.
	socket.recoveryFires = readFireCounters(replicationSharedStatus);
	socket.stuckCopy = readStuckCopy(replicationSharedStatus);
	socket.path = PATH_NAMES[replicationSharedStatus[CONNECTION_PATH_POSITION]];
}

function asDate(date) {
	return date ? new Date(date).toUTCString() : undefined;
}

server.registerOperation?.({
	name: 'cluster_status',
	execute: clusterStatus,
	httpMethod: 'GET',
});
