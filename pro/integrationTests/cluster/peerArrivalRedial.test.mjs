/**
 * A node back from an outage gets its new writes to its peer within seconds, not when the peer's escalated redial
 * backoff fires (harper#5382; DESIGN.md "A restarted node's own sockets"). A's jitter draw is pinned near the top so
 * that, without the nudge, its retry to B is reliably far off.
 */
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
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

// With A's draw pinned at 0.95, its retries to B fire about 0.5, 1.5, 3.4, 7.2, 14.9, 30.1 and 58.6 s after B goes
// down. After a 32 s outage, B has until ~53 s to restart and take a write before A's own retry could pass the test.
const OUTAGE_MS = 32_000;
const UNNUDGED_RETRY_MS = 58_000;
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
		const killedAt = Date.now();
		await killHarper({ harper: nodeB });
		await delay(OUTAGE_MS);

		const relaunchB = { name: ctx.name, harper: { dataRootDir: nodeB.dataRootDir, hostname: nodeB.hostname } };
		await startHarper(relaunchB, nodeConfig(nodeB.hostname));
		ctx.nodeB = relaunchB.harper;

		await upsert(ctx.nodeB, 'after-restart');
		const acknowledgedAt = Date.now();
		if (acknowledgedAt - killedAt + ARRIVAL_BOUND_MS >= UNNUDGED_RETRY_MS) {
			t.skip(
				`B took ${acknowledgedAt - killedAt - OUTAGE_MS} ms to restart and take a write, too long to tell the nudge from A's own retry`
			);
			return;
		}
		await waitForCondition((signal) => hasRecord(ctx.nodeA, 'after-restart', signal), {
			timeoutMs: 60_000,
			pollMs: 100,
			description: 'A to receive a write acknowledged by the restarted B',
		});
		const lag = Date.now() - acknowledgedAt;
		t.diagnostic(`acknowledged on B, visible on A after ${lag} ms`);
		assert.ok(
			lag < ARRIVAL_BOUND_MS,
			`a write acknowledged on the restarted node took ${lag} ms to reach its peer (bound ${ARRIVAL_BOUND_MS} ms): the peer waited out its redial backoff`
		);
	});
});
