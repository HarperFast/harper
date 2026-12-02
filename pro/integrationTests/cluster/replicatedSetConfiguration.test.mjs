/**
 * A replicated `set_configuration` is applied on the peer, and the peer's entry in the answer is the peer's own
 * outcome (harper#4897).
 *
 * The id that pairs a forwarded operation's answer with its request crosses in the operation body. The peer used to
 * hand it to the operation with the rest, so `set_configuration` refused it as an unrecognized parameter on every
 * peer, ahead of any refusal of the peer's own, and the id also came back as a field of the peer's entry.
 *
 * Node B's `studio.landing` is defined by its `HARPER_SET_CONFIG`, so B alone refuses a write to it.
 */
import { suite, test, before, after } from 'node:test';
import { equal, ok, match, doesNotMatch, deepEqual } from 'node:assert';
import { join } from 'node:path';
import { startHarper, teardownHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import { sendOperation, waitForOperationPath } from './clusterShared.mjs';

process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT = join(
	import.meta.dirname ?? module.path,
	'..',
	'..',
	'..',
	'dist',
	'pro',
	'bin',
	'harper.js'
);

const CONFIGURED = /^Configuration successfully set/;

suite('Replicated set_configuration', { timeout: 180000 }, (ctx) => {
	async function startNode(studio) {
		const nodeCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		await startHarper(nodeCtx, {
			config: {
				analytics: { aggregatePeriod: -1 },
				logging: { colors: false, stdStreams: false, console: true },
				replication: { securePort: nodeCtx.harper.hostname + ':9933' },
				...(studio && { studio }),
			},
			env: { HARPER_NO_FLUSH_ON_EXIT: true },
		});
		return nodeCtx.harper;
	}

	const studioConfiguration = (node) => sendOperation(node, { operation: 'get_studio_configuration' });

	function peerEntry(response, peer) {
		ok(Array.isArray(response.replicated), JSON.stringify(response));
		equal(response.replicated.length, 1, JSON.stringify(response));
		const [entry] = response.replicated;
		equal(entry.node, peer.hostname, JSON.stringify(response));
		ok(!('requestId' in entry), `the peer's entry has a requestId: ${JSON.stringify(entry)}`);
		return entry;
	}

	before(async () => {
		[ctx.nodeA, ctx.nodeB] = await Promise.all([startNode(), startNode({ landing: 'applications' })]);
		for (const [node, peer] of [
			[ctx.nodeB, ctx.nodeA],
			[ctx.nodeA, ctx.nodeB],
		]) {
			await sendOperation(node, {
				operation: 'add_node',
				hostname: peer.hostname,
				rejectUnauthorized: false,
				authorization: peer.admin,
			});
		}
		await waitForOperationPath(ctx.nodeA, ctx.nodeB.hostname);
		await waitForOperationPath(ctx.nodeB, ctx.nodeA.hostname);
	});

	after(async () => {
		await Promise.all([ctx.nodeA, ctx.nodeB].map((node) => node && teardownHarper({ harper: node }).catch(() => {})));
	});

	test('the peer applies the configuration and answers with its own success', async () => {
		equal((await studioConfiguration(ctx.nodeB)).rootNavigation?.operations, undefined);
		const response = await sendOperation(ctx.nodeA, {
			operation: 'set_configuration',
			studio_navigation: { operations: 'tucked' },
			replicated: true,
		});
		match(response.message, CONFIGURED);
		const entry = peerEntry(response, ctx.nodeB);
		ok(entry.status !== 'failed', JSON.stringify(entry));
		match(entry.message, CONFIGURED, JSON.stringify(entry));
		deepEqual((await studioConfiguration(ctx.nodeA)).rootNavigation, { operations: 'tucked' });
		deepEqual((await studioConfiguration(ctx.nodeB)).rootNavigation, { operations: 'tucked' });
	});

	test('a peer that refuses reports its own refusal, and keeps its configuration', async () => {
		const response = await sendOperation(ctx.nodeA, {
			operation: 'set_configuration',
			studio_landing: 'apis',
			replicated: true,
		});
		match(response.message, CONFIGURED);
		const entry = peerEntry(response, ctx.nodeB);
		equal(entry.status, 'failed', JSON.stringify(entry));
		match(entry.reason, /Cannot set studio_landing: HARPER_SET_CONFIG defines it/);
		doesNotMatch(entry.reason, /requestId/);
		equal((await studioConfiguration(ctx.nodeA)).landing, 'apis');
		equal((await studioConfiguration(ctx.nodeB)).landing, 'applications');
	});
});
