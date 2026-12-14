/**
 * A peer can open its replication socket to a node before that node holds the peer's hdb_nodes row: during mesh
 * formation it learns the node through a third member and dials while the row is still on its way. The upgrade's
 * node lookup misses and authentication falls back to a non-node user (here the local principal, since the harness
 * runs with authorizeLocal and the peer is on loopback). The socket used to keep that user for its life, so every
 * record-lock RPC the peer sent over it was refused 403 and lock callers saw LOCK_UNAVAILABLE until it closed.
 *
 * The peer here is a raw replication socket bound to the peer's address, which makes the order deterministic: it
 * connects first, then the node writes the peer's row through the receiver side of a join (add_node_back).
 */
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { join } from 'node:path';
import WebSocket from 'ws';
import { decode, encode } from 'msgpackr';
import { startHarper, teardownHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import { sendOperation, waitForCondition } from './clusterShared.mjs';

process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT = join(
	import.meta.dirname,
	'..',
	'..',
	'..',
	'dist',
	'pro',
	'bin',
	'harper.js'
);

const OPERATION_REQUEST = 136;
const OPERATION_RESPONSE = 137;
const ANSWER_TIMEOUT_MS = 10_000;

function openReplicationSocket(node, localAddress) {
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(`ws://${node.hostname}:9933`, 'harperdb-replication-v1', { localAddress });
		const fail = (error) => reject(error);
		socket.once('error', fail);
		socket.once('open', () => {
			socket.off('error', fail);
			socket.on('error', () => {});
			resolve(socket);
		});
	});
}

let nextRequestId = 1;
function requestOperation(socket, operation) {
	const requestId = nextRequestId++;
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			socket.off('message', onMessage);
			reject(new Error(`no answer to ${operation} within ${ANSWER_TIMEOUT_MS}ms`));
		}, ANSWER_TIMEOUT_MS);
		function onMessage(data) {
			let message;
			try {
				message = decode(data);
			} catch {
				return;
			}
			if (message?.[0] !== OPERATION_RESPONSE || message[1]?.requestId !== requestId) return;
			clearTimeout(timer);
			socket.off('message', onMessage);
			resolve(message[1]);
		}
		socket.on('message', onMessage);
		socket.send(encode([OPERATION_REQUEST, { operation, requestId }]));
	});
}

/** The identity gate's refusal, as opposed to the next check a caller that passed it meets. */
function refusedAsNonNode(answer) {
	return answer.statusCode === 403 && /cluster nodes only/.test(answer.error);
}

function passedIdentityGate(answer) {
	return answer.statusCode === 400 && /database and table are required/.test(answer.error);
}

suite('a replication peer whose node row arrives after it connected', { timeout: 120_000 }, (ctx) => {
	const sockets = [];

	before(async () => {
		const hostname = await getNextAvailableLoopbackAddress();
		ctx.peerAddress = await getNextAvailableLoopbackAddress();
		ctx.strangerAddress = await getNextAvailableLoopbackAddress();
		const nodeContext = { name: ctx.name, harper: { hostname } };
		await startHarper(nodeContext, {
			config: {
				analytics: { aggregatePeriod: -1 },
				logging: { colors: false, stdStreams: false, console: true, level: 'warn' },
				replication: { port: hostname + ':9933', securePort: null, databases: ['data', 'system'] },
			},
			env: { HARPER_NO_FLUSH_ON_EXIT: true },
		});
		ctx.node = nodeContext.harper;
	});

	after(async () => {
		for (const socket of sockets) socket.terminate();
		if (ctx.node) await teardownHarper({ harper: ctx.node });
	});

	async function connectFrom(address) {
		const socket = await openReplicationSocket(ctx.node, address);
		sockets.push(socket);
		return socket;
	}

	test('serves record-lock RPCs on the early socket once the peer is a known node', async () => {
		const early = await connectFrom(ctx.peerAddress);
		const refusal = await requestOperation(early, 'record_lock_delegate');
		assert.ok(refusedAsNonNode(refusal), `before the row: ${JSON.stringify(refusal)}`);

		await sendOperation(ctx.node, {
			operation: 'add_node_back',
			hostname: ctx.peerAddress,
			url: `ws://${ctx.peerAddress}:9933`,
		});
		// A socket opened now is admitted as the node at upgrade: the row is visible to replication.
		await waitForCondition(
			async () => {
				const fresh = await openReplicationSocket(ctx.node, ctx.peerAddress);
				try {
					return passedIdentityGate(await requestOperation(fresh, 'record_lock_delegate'));
				} finally {
					fresh.terminate();
				}
			},
			{ timeoutMs: 30_000, description: 'a fresh socket from the peer to pass the identity gate' }
		);

		const served = await waitForCondition(
			async () => {
				const answer = await requestOperation(early, 'record_lock_delegate');
				return passedIdentityGate(answer) ? answer : undefined;
			},
			{ timeoutMs: 10_000, description: 'the early socket to pass the identity gate' }
		);
		assert.ok(!refusedAsNonNode(served));
		const barrier = await requestOperation(early, 'record_lock_barrier');
		assert.ok(!refusedAsNonNode(barrier), `barrier: ${JSON.stringify(barrier)}`);
	});

	test('keeps refusing a socket from an address that is not a node', async () => {
		const stranger = await connectFrom(ctx.strangerAddress);
		for (const operation of ['record_lock_delegate', 'record_lock_barrier'])
			assert.ok(refusedAsNonNode(await requestOperation(stranger, operation)), operation);
	});
});
