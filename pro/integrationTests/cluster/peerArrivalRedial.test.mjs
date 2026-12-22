/**
 * Integration test: a node that restarts after an outage gets its new writes to its peers within about a second,
 * not when each peer's own redial backoff happens to fire (harper#5382).
 *
 * A node's writes reach a peer only over the socket the peer dials. While the node is down, every failed dial
 * escalates the peer's `scheduleReconnect` backoff (500 ms floor, ceiling doubling to 30 s, full jitter), so after an
 * outage of tens of seconds the peer's armed retry can be up to 30 s away when the node comes back, and every write
 * the node acknowledges in that window exists on it alone. The restarted node dials its peers at startup, so each
 * peer now treats that inbound arrival as proof the node is up and pulls its own armed retry forward.
 *
 * Without the nudge the delay is the remainder of a uniform draw under an escalated ceiling, so a run could pass by
 * luck. A pins its jitter draw near the top (HARPER_TEST_RECONNECT_RANDOM), so without the nudge its retry to B is
 * about 12 s away when B comes back, while the nudge's own draw stays at about 1 s.
 */
import { suite, test, before, after } from 'node:test';
import { ok } from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { startHarper, killHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import { join } from 'node:path';
import { sendOperation, waitForCondition, stopAndTeardownNodes } from './clusterShared.mjs';

process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT = join(
	import.meta.dirname ?? new URL('.', import.meta.url).pathname,
	'..',
	'..',
	'..',
	'dist',
	'pro',
	'bin',
	'harper.js'
);

// With A's draw pinned at 0.95, its retries to B fire about 0.5, 1.5, 3.4, 7.2, 14.9 and 30.1 s after B goes down.
// B is back about 3 s after a 15 s outage, so without the nudge A's next retry is ~12 s off.
const OUTAGE_MS = 15_000;
// A's first retry after the outage, less some slack for the time its failed dials take.
const UNNUDGED_RETRY_MS = 29_000;
// The nudged retry fires 0.5-1 s after the restarted node dials in; the rest is the handshake and the poll.
const ARRIVAL_BOUND_MS = 5_000;
const TABLE = 'peer_arrival_redial';

const nodeConfig = (hostname, env) => ({
	config: {
		analytics: { aggregatePeriod: -1 },
		logging: { colors: false, stdStreams: false, console: true },
		replication: { port: hostname + ':9933', securePort: null, databases: ['data', 'system'] },
	},
	env,
});

async function hasRecord(node, id, signal) {
	const rows = await sendOperation(
		node,
		{
			operation: 'search_by_value',
			database: 'data',
			table: TABLE,
			search_attribute: 'id',
			search_value: id,
			get_attributes: ['id'],
		},
		{ signal }
	).catch(() => []);
	return Boolean((rows ?? [])[0]);
}

async function upsert(node, id) {
	await sendOperation(node, { operation: 'upsert', database: 'data', table: TABLE, records: [{ id }] });
}

suite('a restarted node does not wait out its peers’ redial backoff', { timeout: 300_000 }, (ctx) => {
	before(async () => {
		const hostnameA = await getNextAvailableLoopbackAddress();
		const hostnameB = await getNextAvailableLoopbackAddress();
		const ctxA = { name: ctx.name, harper: { hostname: hostnameA } };
		const ctxB = { name: ctx.name, harper: { hostname: hostnameB } };
		await Promise.all([
			startHarper(ctxA, nodeConfig(hostnameA, { HARPER_TEST_RECONNECT_RANDOM: '0.95' })).then(() => {
				ctx.nodeA = ctxA.harper;
			}),
			startHarper(ctxB, nodeConfig(hostnameB)).then(() => {
				ctx.nodeB = ctxB.harper;
			}),
		]);
		await sendOperation(ctx.nodeA, { operation: 'create_table', database: 'data', table: TABLE, primary_key: 'id' });
		await upsert(ctx.nodeA, 'seed');
		await sendOperation(ctx.nodeB, {
			operation: 'add_node',
			hostname: ctx.nodeA.hostname,
			rejectUnauthorized: false,
			authorization: ctx.nodeA.admin,
		});
		await waitForCondition((signal) => hasRecord(ctx.nodeB, 'seed', signal), {
			timeoutMs: 90_000,
			description: 'B to receive the seed record from A',
		});
		// both directions: A must be receiving from B before the outage, or the test measures setup, not recovery
		await upsert(ctx.nodeB, 'steady');
		await waitForCondition((signal) => hasRecord(ctx.nodeA, 'steady', signal), {
			timeoutMs: 60_000,
			description: 'A to receive a write made on B before the outage',
		});
	});

	after(async () => {
		await stopAndTeardownNodes([ctx.nodeA, ctx.nodeB]);
	});

	test('writes on the restarted node reach its peer within seconds of its start', async (t) => {
		const { nodeB } = ctx;
		await killHarper({ harper: nodeB });
		const killedAt = Date.now();
		await delay(OUTAGE_MS);

		const relaunchB = { name: ctx.name, harper: { dataRootDir: nodeB.dataRootDir, hostname: nodeB.hostname } };
		await startHarper(relaunchB, nodeConfig(nodeB.hostname));
		ctx.nodeB = relaunchB.harper;

		await upsert(ctx.nodeB, 'after-restart');
		const acknowledgedAt = Date.now();
		// otherwise A's own retry could deliver the write inside the bound, and the test would pass without the nudge
		ok(
			acknowledgedAt - killedAt + ARRIVAL_BOUND_MS < UNNUDGED_RETRY_MS,
			`B took ${acknowledgedAt - killedAt - OUTAGE_MS} ms to restart and take a write, too long for this test to tell the nudge from A's own retry`
		);
		await waitForCondition((signal) => hasRecord(ctx.nodeA, 'after-restart', signal), {
			timeoutMs: 60_000,
			pollMs: 100,
			description: 'A to receive a write acknowledged by the restarted B',
		});
		const lag = Date.now() - acknowledgedAt;
		t.diagnostic(`acknowledged on B, visible on A after ${lag} ms`);
		ok(
			lag < ARRIVAL_BOUND_MS,
			`a write acknowledged on the restarted node took ${lag} ms to reach its peer (bound ${ARRIVAL_BOUND_MS} ms): the peer waited out its redial backoff`
		);
	});
});
