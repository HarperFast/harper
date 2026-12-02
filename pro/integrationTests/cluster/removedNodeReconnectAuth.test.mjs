/**
 * harper#4859: the inbound replication auth gate honors remove_node.
 *
 * A removes B while B is down (`force: true`, so the removal neither waits for B nor reaches it with
 * remove_node_back). B keeps its membership rows, so on its next start it dials A as if nothing had
 * happened. A used to accept that socket on the strength of B's certificate name alone: the tombstone
 * remove_node leaves for B stays range-visible, and the gate read it as a transient decode miss. B then
 * resumed receiving A's writes. A must refuse the socket (close 1008, `no hdb_nodes entry`), A's writes
 * must no longer reach B, and an authenticated add_node must still re-admit B.
 *
 * Two nodes, not three: a third node that was never told to remove B would keep relaying A's writes to
 * B, which is correct for its own membership view and would hide what A's gate decided.
 *
 * `authentication.authorizeLocal` is off, as in production: the harness turns it on, and with it A's
 * standard auth admits any loopback peer as a super user once the replication gate declines it, which
 * is what this test must not mistake for the gate's decision. Operations therefore carry credentials.
 */
import { suite, test, before, after } from 'node:test';
import { equal, match, ok } from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import {
	startHarper,
	killHarper,
	teardownHarper,
	getNextAvailableLoopbackAddress,
} from '@harperfast/integration-testing';
import { logMark, readLogSince, waitForCondition } from './clusterShared.mjs';

process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT =
	process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT ||
	join(import.meta.dirname, '..', '..', '..', 'dist', 'pro', 'bin', 'harper.js');

const DB = 'data';
const TABLE = 'removed_node_reconnect';
const REJECTION = /Replication WS rejected for .*no hdb_nodes entry for /;

// TLS, so the gate resolves B through the name on its certificate, the production shape.
function nodeStartOptions(hostname) {
	return {
		config: {
			authentication: { authorizeLocal: false },
			analytics: { aggregatePeriod: -1 },
			logging: { colors: false, stdStreams: false, console: true, level: 'warn' },
			replication: { securePort: hostname + ':9933', databases: [DB] },
		},
		env: { HARPER_NO_FLUSH_ON_EXIT: true },
	};
}

const basic = (node) => 'Basic ' + Buffer.from(`${node.admin.username}:${node.admin.password}`).toString('base64');

async function operation(node, body, signal = AbortSignal.timeout(30_000)) {
	const response = await fetch(node.operationsAPIURL, {
		method: 'POST',
		headers: { 'Authorization': basic(node), 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
		signal,
	});
	const result = await response.json();
	equal(response.status, 200, JSON.stringify(result));
	return result;
}

const ip = (value = '') => (value.match(/127\.0\.0\.\d+/) || [value])[0];

async function dataSocketConnected(node, peerHostname, signal) {
	const status = await operation(node, { operation: 'cluster_status' }, signal);
	const connection = (status.connections ?? []).find(
		(candidate) => candidate.name === peerHostname || ip(candidate.url) === peerHostname
	);
	return (
		!!connection && (connection.database_sockets ?? []).some((socket) => socket.database === DB && socket.connected)
	);
}

async function holdsRecord(node, id, signal) {
	const rows = await operation(
		node,
		{ operation: 'search_by_id', database: DB, table: TABLE, ids: [id], get_attributes: ['id'] },
		signal
	);
	return rows.length === 1;
}

async function hdbNodeNames(node) {
	const rows = await operation(node, {
		operation: 'search_by_value',
		database: 'system',
		table: 'hdb_nodes',
		search_attribute: 'name',
		search_value: '*',
		get_attributes: ['name'],
	});
	return rows.map((row) => row.name).sort();
}

function upsert(node, id) {
	return operation(node, { operation: 'upsert', database: DB, table: TABLE, records: [{ id }] });
}

function addNode(node, peer) {
	return operation(node, {
		operation: 'add_node',
		hostname: peer.hostname,
		authorization: peer.admin,
		rejectUnauthorized: false,
	});
}

suite('harper#4859: a removed node that reconnects on its own is refused', { timeout: 300_000 }, (ctx) => {
	before(async () => {
		const hostnameA = await getNextAvailableLoopbackAddress();
		const hostnameB = await getNextAvailableLoopbackAddress();
		const ctxA = { name: ctx.name, harper: { hostname: hostnameA } };
		const ctxB = { name: ctx.name, harper: { hostname: hostnameB } };
		await Promise.all([startHarper(ctxA, nodeStartOptions(hostnameA)), startHarper(ctxB, nodeStartOptions(hostnameB))]);
		ctx.nodeA = ctxA.harper;
		ctx.nodeB = ctxB.harper;
		// on both sides, so cluster_status reports the data socket on both (see removeNodeBlastRadius)
		for (const node of [ctx.nodeA, ctx.nodeB]) {
			await operation(node, { operation: 'create_table', database: DB, table: TABLE, primary_key: 'id' });
		}
		await addNode(ctx.nodeB, ctx.nodeA);
		await waitForCondition((signal) => dataSocketConnected(ctx.nodeA, hostnameB, signal), {
			description: 'A connected to B',
		});
		await waitForCondition((signal) => dataSocketConnected(ctx.nodeB, hostnameA, signal), {
			description: 'B connected to A',
		});
	});

	after(async () => {
		await Promise.all(
			[ctx.nodeA, ctx.nodeB].filter(Boolean).map((node) => teardownHarper({ harper: node }).catch(() => {}))
		);
	});

	test('replication from A to B is live before the removal', async () => {
		await upsert(ctx.nodeA, 'before-removal');
		await waitForCondition((signal) => holdsRecord(ctx.nodeB, 'before-removal', signal), {
			description: 'the seed write to reach B',
		});
	});

	test('A refuses the removed node when it reconnects on its own, and its writes no longer reach it', async () => {
		const { hostname: hostnameA } = ctx.nodeA;
		const { hostname: hostnameB } = ctx.nodeB;
		await killHarper({ harper: ctx.nodeB });

		const removal = await operation(
			ctx.nodeA,
			{ operation: 'remove_node', hostname: hostnameB, force: true },
			AbortSignal.timeout(120_000)
		);
		match(removal.message, /Successfully removed/);
		// B was down, so it never received remove_node_back: it still believes it is a member
		match(removal.message, /removal on the target node was not confirmed/);
		equal((await hdbNodeNames(ctx.nodeA)).includes(hostnameB), false, 'A must not hold a row for B after remove_node');

		const mark = await logMark(ctx.nodeA);
		ctx.nodeB = (await startHarper({ name: ctx.name, harper: ctx.nodeB }, nodeStartOptions(hostnameB))).harper;
		ok((await hdbNodeNames(ctx.nodeB)).includes(hostnameA), 'B still holds a row for A, so it dials A on its own');

		await upsert(ctx.nodeA, 'after-removal');
		let rejections = [];
		await waitForCondition(
			async (signal) => {
				if (await holdsRecord(ctx.nodeB, 'after-removal', signal)) {
					throw new Error('A replicated a write to B after removing it: the auth gate re-admitted the removed node');
				}
				rejections = (await readLogSince(ctx.nodeA, mark))
					.split('\n')
					.filter((line) => REJECTION.test(line) && line.includes(hostnameB));
				return rejections.length > 0;
			},
			{ timeoutMs: 90_000, description: `A to refuse B's socket at the auth gate` }
		);
		// the refusal names the gate's own reason, so an operator can tell it from a certificate failure
		match(rejections[0], /run add_node from this node/);

		// a non-event: B keeps retrying with backoff, so give the retries time to be refused too
		await delay(5000);
		equal(await holdsRecord(ctx.nodeB, 'after-removal'), false, 'the write must not reach B after the removal');
		equal(await dataSocketConnected(ctx.nodeB, hostnameA), false, 'B must not hold a connected data socket to A');
	});

	test('an authenticated add_node re-admits B and replication resumes', async () => {
		await addNode(ctx.nodeB, ctx.nodeA);
		await waitForCondition((signal) => holdsRecord(ctx.nodeB, 'after-removal', signal), {
			description: 'the write A made while B was removed to reach B after add_node',
		});
		await upsert(ctx.nodeA, 'after-rejoin');
		await waitForCondition((signal) => holdsRecord(ctx.nodeB, 'after-rejoin', signal), {
			description: 'a fresh write on A to reach B after add_node',
		});
	});
});
