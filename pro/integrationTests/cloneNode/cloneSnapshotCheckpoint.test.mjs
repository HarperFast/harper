/**
 * A node that joined from the leader's snapshot serves subscription checkpoints on the socket it joined on.
 *
 * The snapshot gives the clone the leader's log whole below the join floor, but no certified start for its route
 * from the leader. The clone's first request asks from that floor, and the leader's first certificate must then
 * certify the route from there: otherwise the clone issues no `harper-checkpoint` and refuses every token with 410
 * until some later reconnect. Nothing here restarts the clone or drops its link.
 *
 *   npm run pro:test:integration -- pro/integrationTests/cloneNode/cloneSnapshotCheckpoint.test.mjs
 */
import { suite, test, before, after } from 'node:test';
import { deepEqual, equal, ok } from 'node:assert';
import http from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { unpack } from 'msgpackr';
import { startHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import { readLog, stopAndTeardownNodes, waitForCondition } from '../cluster/clusterShared.mjs';
import {
	DATABASE,
	assertRestoredFromSnapshot,
	nodeConfig,
	put,
	rows,
	startClone,
	waitForAvailable,
	waitForFloorOf,
	whileWriting,
	withAdminAuthorization,
} from './snapshotShared.mjs';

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

const FIXTURE = join(import.meta.dirname, 'fixture-checkpoint-feed');
const FLOOR_INTERVAL_MS = 5_000;
const FLOOR_ENV = { HARPER_TEST_ORIGIN_FLOOR_INTERVAL_MS: String(FLOOR_INTERVAL_MS) };
// a database records its first origin-closed floor on a 5s tick, and one without a floor is copied
const FIRST_FLOOR_MS = 12_000;
const WAIT_MS = 120_000;

const authorization = (node) =>
	'Basic ' + Buffer.from(`${node.admin.username}:${node.admin.password}`).toString('base64');

const SCRATCH = new Float64Array(1);
const SCRATCH_BITS = new BigInt64Array(SCRATCH.buffer);
function positionBefore(floor) {
	SCRATCH[0] = floor;
	SCRATCH_BITS[0] -= 1n;
	return SCRATCH[0];
}

async function routeState(node, peer) {
	const response = await fetch(`${node.httpURL}/RouteState`, {
		signal: AbortSignal.timeout(10_000),
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Authorization': authorization(node) },
		body: JSON.stringify({ peer: peer.hostname }),
	});
	ok(response.ok, `RouteState on ${node.hostname}: ${response.status}`);
	return response.json();
}

function parseFrames(raw) {
	return raw
		.slice(0, Math.max(0, raw.lastIndexOf('\n\n')))
		.split('\n\n')
		.filter((block) => block.trim().length > 0)
		.map((block) => {
			const frame = {};
			for (const line of block.split('\n')) {
				const colon = line.indexOf(':');
				if (colon === -1) continue;
				const field = line.slice(0, colon);
				const value = line.slice(colon + 1).replace(/^ /, '');
				frame[field] = field === 'data' && 'data' in frame ? frame.data + '\n' + value : value;
			}
			return frame;
		});
}

const streams = [];
function openStream(node, lastEventId) {
	return new Promise((resolve, reject) => {
		let raw = '';
		const request = http.request(
			`${node.httpURL}/Item/`,
			{
				method: 'GET',
				headers: {
					Authorization: authorization(node),
					Accept: 'text/event-stream',
					...(lastEventId === undefined ? {} : { 'Last-Event-ID': lastEventId }),
				},
			},
			(response) => {
				request.setTimeout(0);
				response.setEncoding('utf8');
				response.on('data', (chunk) => (raw += chunk));
				response.on('error', () => {});
				const frames = () => parseFrames(raw);
				const stream = {
					status: response.statusCode,
					frames,
					changes: () =>
						frames()
							.filter((frame) => frame.data && !frame.event)
							.map((frame) => JSON.parse(frame.data).value?.id)
							.filter((id) => id !== undefined),
					close: () => request.destroy(),
				};
				streams.push(stream);
				resolve(stream);
			}
		);
		request.on('error', reject);
		// a stream that never writes never sends its headers
		request.setTimeout(30_000, () => request.destroy(new Error(`No event stream from ${node.hostname} within 30s`)));
		request.end();
	});
}

const checkpointAfter = (stream, id) => {
	const frames = stream.frames();
	const from = id === undefined ? 0 : frames.findIndex((frame) => frame.data?.includes(`"${id}"`) && !frame.event);
	if (from === -1) return undefined;
	return frames.slice(from).find((frame) => frame.event === 'harper-checkpoint' && frame.id)?.id;
};

async function requestsTo(node, peer) {
	const requested = new RegExp(
		`Starting time recorded in db ${peer.hostname.replaceAll('.', '\\.')} \\d+ ${DATABASE} `,
		'g'
	);
	return ((await readLog(node)).match(requested) ?? []).length;
}

suite('Clone Node - a snapshot join serves checkpoints on the socket it joined on', { timeout: 900_000 }, (ctx) => {
	before(async () => {
		const leaderCtx = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		await startHarper(leaderCtx, {
			config: { ...nodeConfig(leaderCtx.harper.hostname), checkpointFeed: { package: FIXTURE } },
			env: { HARPER_NO_FLUSH_ON_EXIT: true, ...FLOOR_ENV },
		});
		ctx.leader = withAdminAuthorization(leaderCtx.harper);
		await waitForCondition(
			async (signal) =>
				(
					await fetch(`${ctx.leader.httpURL}/Item/`, {
						headers: { Authorization: authorization(ctx.leader) },
						signal,
					}).catch(() => null)
				)?.status === 200,
			{ timeoutMs: 60_000, description: 'the fixture table to be served on the leader' }
		);
		await put(
			ctx.leader,
			Array.from({ length: 200 }, (_, i) => ({ id: `seed-${i}`, value: `leader-${i}` }))
		);
		await sleep(FIRST_FLOOR_MS);
		ctx.clone = await startClone(ctx, ctx.leader, { env: FLOOR_ENV, logLevel: 'debug' });
		await waitForAvailable(ctx.clone);
		await assertRestoredFromSnapshot(ctx.clone, ctx.leader);
	});

	after(async () => {
		for (const stream of streams) stream.close();
		await stopAndTeardownNodes([ctx.leader, ctx.clone, ctx.second].filter(Boolean));
	});

	async function assertCertifiedFromJoin(node) {
		const { leader } = ctx;
		let state;
		await waitForCondition(async () => typeof (state = await routeState(node, leader)).closedFloor === 'number', {
			timeoutMs: WAIT_MS,
			description: `${node.hostname} to store a certificate from ${leader.hostname}`,
		});
		const joined = unpack(Buffer.from(state.join, 'base64'));
		deepEqual([joined.source, joined.node], [leader.hostname, node.hostname], 'premise: the snapshot join record');
		equal(state.fullCoverage, true, JSON.stringify(state));
		equal(state.originGeneration, joined.sourceGeneration);
		equal(state.certifiedFrom, positionBefore(joined.floor), JSON.stringify(state));
		ok(state.closedFloor >= joined.floor, JSON.stringify(state));
		equal(await requestsTo(node, leader), 1, 'the socket that asked from the join floor is the one certified');
	}

	async function assertResumesLeaderToken(node, tag) {
		const { leader } = ctx;
		const own = await openStream(node);
		equal(own.status, 200);
		await waitForCondition(() => checkpointAfter(own), {
			timeoutMs: WAIT_MS,
			description: `a harper-checkpoint event from ${node.hostname}`,
		});
		own.close();

		// the leader's token must account for the node, which it can once the node has certified a floor to it
		await waitForFloorOf([leader], node);
		const issuer = await openStream(leader);
		equal(issuer.status, 200);
		const marker = `${tag}-before-token`;
		await put(leader, [{ id: marker, value: marker }]);
		let token;
		await waitForCondition(() => (token = checkpointAfter(issuer, marker)), {
			timeoutMs: WAIT_MS,
			description: `a checkpoint from ${leader.hostname} past its write`,
		});
		issuer.close();

		const gap = [1, 2, 3].map((n) => `${tag}-gap-${n}`);
		for (const id of gap) await put(leader, [{ id, value: id }]);
		await waitForCondition(
			async () => {
				const held = await rows(node);
				return gap.every((id) => held.has(id));
			},
			{ timeoutMs: WAIT_MS, description: `the gap to replicate to ${node.hostname}` }
		);

		const resumed = await openStream(node, token);
		equal(resumed.status, 200, `${node.hostname} refused the leader's checkpoint`);
		await waitForCondition(() => gap.every((id) => resumed.changes().includes(id)), {
			timeoutMs: WAIT_MS,
			description: `the gap replayed on ${node.hostname}`,
		});
		const live = `${tag}-after-resume`;
		await put(leader, [{ id: live, value: live }]);
		await waitForCondition(() => resumed.changes().includes(live), {
			timeoutMs: WAIT_MS,
			description: `a live write after the replay on ${node.hostname}`,
		});
		const delivered = resumed.changes();
		for (const id of [...gap, live])
			equal(delivered.filter((entry) => entry === id).length, 1, `${id} delivered once: ${delivered.join(', ')}`);
		deepEqual(
			delivered.filter((id) => gap.includes(id)),
			gap,
			'the gap is replayed in order'
		);
		ok(!delivered.some((id) => id.startsWith('seed-')), 'a resume replays the log and takes no snapshot');
		deepEqual(
			resumed.frames().filter((frame) => frame.event === 'harper-error'),
			[]
		);
		resumed.close();
		equal(await requestsTo(node, leader), 1, `${node.hostname} never reconnected to the leader`);
	}

	test('the leader’s first certificate certifies the route from just below the join floor', () =>
		assertCertifiedFromJoin(ctx.clone));

	test('the clone issues a checkpoint, and resumes one the leader minted after the join, replaying the gap once', () =>
		assertResumesLeaderToken(ctx.clone, 'first'));

	test('a node joining the cluster while it is written to is certified and resumes a token that accounts for all three nodes', async () => {
		const { leader, clone } = ctx;
		ctx.second = await whileWriting([leader, clone], new Map(), async () => {
			const second = await startClone(ctx, leader, { namedTo: [leader, clone], env: FLOOR_ENV, logLevel: 'debug' });
			await waitForAvailable(second);
			return second;
		});
		await assertRestoredFromSnapshot(ctx.second, leader);
		await assertCertifiedFromJoin(ctx.second);
		await assertResumesLeaderToken(ctx.second, 'second');
	});
});
