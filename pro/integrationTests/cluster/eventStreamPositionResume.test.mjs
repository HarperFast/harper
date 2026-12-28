/**
 * `rest.eventStreamResume: position` across nodes (harper#4676): an id one node issues resumes on another node that
 * holds the same history, with exactly the changes after it; a node holding another incarnation of the table (it
 * lags a drop and re-create) refuses it with 409, and a node added by copy refuses one from the history the copy
 * skipped (below its copy fence) with 410.
 */
import { suite, test, before, after } from 'node:test';
import { ok, strictEqual as equal, deepStrictEqual as deepEqual } from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { startHarper, killHarper, getNextAvailableLoopbackAddress, targz } from '@harperfast/integration-testing';
import {
	sendOperation,
	waitForCondition,
	restartNode,
	stopNodeProcess,
	stopAndTeardownNodes,
} from './clusterShared.mjs';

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

const FIXTURE = join(
	import.meta.dirname ?? new URL('.', import.meta.url).pathname,
	'fixture-event-stream-position-resume'
);
const TABLE = 'PositionFeed';
const PORTABLE_ID = /^\d+(\.\d+)?@[0-9a-f]{16}$/;

function nodeConfig(hostname) {
	return {
		config: {
			analytics: { aggregatePeriod: -1 },
			logging: { colors: false, stdStreams: false, console: true },
			replication: { securePort: hostname + ':9933', databases: ['data'] },
		},
		env: { HARPER_NO_FLUSH_ON_EXIT: true },
	};
}

const authOf = (node) => 'Basic ' + Buffer.from(`${node.admin.username}:${node.admin.password}`).toString('base64');

async function rest(node, path, init = {}) {
	return fetch(`${node.httpURL}/${TABLE}/${path}`, {
		...init,
		headers: { 'Authorization': authOf(node), 'Content-Type': 'application/json', ...init.headers },
		signal: AbortSignal.timeout(15_000),
	});
}

async function put(node, id) {
	const response = await rest(node, id, { method: 'PUT', body: JSON.stringify({ value: id }) });
	equal(response.status, 204, await response.text());
}

async function remove(node, id) {
	const response = await rest(node, id, { method: 'DELETE' });
	ok(response.status === 200 || response.status === 204, await response.text());
}

async function holds(node, id, signal) {
	const response = await fetch(`${node.httpURL}/${TABLE}/${id}`, { headers: { Authorization: authOf(node) }, signal });
	await response.text();
	return response.status === 200;
}

/** Through the operations API, which resolves the table a drop replaced, unlike a route loaded before it. */
async function stores(node, id, signal) {
	const records = await sendOperation(
		node,
		{ operation: 'search_by_id', database: 'data', table: TABLE, ids: [id], get_attributes: ['id'] },
		{ signal }
	);
	return records.length === 1;
}

function until(probe, description, timeoutMs = 120_000) {
	return waitForCondition((signal) => Promise.resolve(probe(signal)).catch(() => false), {
		timeoutMs,
		pollMs: 250,
		description,
	});
}

async function deploy(node) {
	const payload = await targz(FIXTURE);
	await sendOperation(node, { operation: 'deploy_component', project: 'position-resume', payload, restart: true });
}

function restReady(node) {
	return until(async (signal) => {
		const response = await fetch(`${node.httpURL}/${TABLE}/`, { headers: { Authorization: authOf(node) }, signal });
		await response.text();
		return response.status !== 404;
	}, `the ${TABLE} route on ${node.hostname}`);
}

function connected(node, peers) {
	return until(async (signal) => {
		const status = await sendOperation(node, { operation: 'cluster_status' }, { signal });
		return (
			status?.connections?.length >= peers &&
			status.connections.every(
				(connection) =>
					connection.database_sockets?.length > 0 && connection.database_sockets.every((socket) => socket.connected)
			)
		);
	}, `${node.hostname} connected to ${peers} peer(s)`);
}

/**
 * Copied rows can be read before the copy's reload marker is written, and a resume from below that marker is refused.
 * A copy whose cursor is still there runs again after a restart and writes another marker.
 */
function copyEnded(node) {
	let seen;
	return until(
		async (signal) => {
			const response = await fetch(`${node.httpURL}/CopyState/`, { headers: { Authorization: authOf(node) }, signal });
			seen = `${response.status} ${await response.text()}`;
			if (response.status !== 200) return false;
			const { markerKey, resumable } = JSON.parse(seen.slice(4));
			return !resumable && markerKey;
		},
		() => `the copy to ${node.hostname} to end; last state: ${seen}`
	);
}

/** An SSE stream of the table on `node`; a stream that is not refused starts with its first frame, so the table must hold a record. */
async function connect(node, lastEventId) {
	const controller = new AbortController();
	const headers = { Authorization: authOf(node), Accept: 'text/event-stream' };
	if (lastEventId) headers['Last-Event-ID'] = lastEventId;
	const headersDue = setTimeout(() => controller.abort(), 30_000);
	const response = await fetch(`${node.httpURL}/${TABLE}/`, { headers, signal: controller.signal }).finally(() =>
		clearTimeout(headersDue)
	);
	const frames = [];
	if (response.status === 200 && response.body) {
		const decoder = new TextDecoder();
		let buffer = '';
		(async () => {
			for await (const chunk of response.body) {
				buffer += decoder.decode(chunk, { stream: true });
				for (let end; (end = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(end + 2)) {
					const frame = {};
					for (const line of buffer.slice(0, end).split('\n')) {
						const colon = line.indexOf(':');
						if (colon <= 0) continue;
						const field = line.slice(0, colon);
						const value = line.slice(colon + 1).replace(/^ /, '');
						if (field === 'data') frame.data = JSON.parse(value);
						else if (field === 'id' || field === 'event') frame[field] = value;
					}
					if (Object.keys(frame).length) frames.push(frame);
				}
			}
		})().catch(() => {});
	} else await response.text();
	const frameOf = (id, type = 'put') => frames.find((frame) => frame.data?.id === id && frame.data?.type === type);
	return {
		status: response.status,
		frames,
		frameOf,
		async idOf(id, type) {
			await until(() => frameOf(id, type), `a ${type ?? 'put'} of ${id} on the stream from ${node.hostname}`, 30_000);
			return frameOf(id, type).id;
		},
		changes: () => frames.filter((frame) => frame.id).map((frame) => `${frame.data.type}:${frame.data.id}`),
		// a replay from before the node last started issues no ids
		received: () => frames.filter((frame) => frame.data?.type).map((frame) => `${frame.data.type}:${frame.data.id}`),
		close: () => controller.abort(),
	};
}

async function stop(node) {
	await stopNodeProcess(node).catch(() => {});
	await killHarper({ harper: node }).catch(() => {});
}

async function start(ctx, key) {
	const restartCtx = { name: ctx.name, harper: ctx[key] };
	const result = await startHarper(restartCtx, nodeConfig(ctx[key].hostname));
	ctx[key] = result?.harper ?? restartCtx.harper;
	await restReady(ctx[key]);
}

async function addNode(from, to, options = {}) {
	await sendOperation(from, {
		operation: 'add_node',
		hostname: to.hostname,
		rejectUnauthorized: false,
		authorization: to.admin,
		...options,
	});
}

suite('Event stream position resume across nodes (harper#4676)', { timeout: 900_000 }, (ctx) => {
	before(async () => {
		const [hostnameA, hostnameB] = await Promise.all([
			getNextAvailableLoopbackAddress(),
			getNextAvailableLoopbackAddress(),
		]);
		const ctxA = { name: ctx.name, harper: { hostname: hostnameA } };
		const ctxB = { name: ctx.name, harper: { hostname: hostnameB } };
		const started = await Promise.allSettled([
			startHarper(ctxA, nodeConfig(hostnameA)),
			startHarper(ctxB, nodeConfig(hostnameB)),
		]);
		ctx.nodeA = ctxA.harper;
		ctx.nodeB = ctxB.harper;
		const failed = started.find((result) => result.status === 'rejected');
		if (failed) throw failed.reason;
		await Promise.all([deploy(ctx.nodeA), deploy(ctx.nodeB)]);
		await Promise.all([restReady(ctx.nodeA), restReady(ctx.nodeB)]);
		await addNode(ctx.nodeB, ctx.nodeA);
		await addNode(ctx.nodeA, ctx.nodeB);
		await Promise.all([connected(ctx.nodeA, 1), connected(ctx.nodeB, 1)]);
	});

	after(async () => {
		await stopAndTeardownNodes([ctx.nodeA, ctx.nodeB, ctx.nodeC]);
	});

	test('resumes on another node with exactly the changes after the id', async () => {
		const { nodeA, nodeB } = ctx;
		await put(nodeA, 'p1');
		await until((signal) => holds(nodeB, 'p1', signal), 'p1 on B');
		const stream = await connect(nodeA);
		equal(stream.status, 200);
		await put(nodeA, 'p2');
		const id = await stream.idOf('p2');
		ok(PORTABLE_ID.test(id), id);
		stream.close();
		await put(nodeA, 'p3');
		await put(nodeA, 'p4');
		await until((signal) => holds(nodeB, 'p4', signal), 'p4 on B');
		const resumed = await connect(nodeB, id);
		equal(resumed.status, 200);
		await resumed.idOf('p4');
		deepEqual(
			resumed.changes(),
			['put:p2', 'put:p3', 'put:p4'],
			'the id redelivers its own change, then what followed'
		);
		resumed.close();
	});

	test('refuses with 409 on a node lagging a drop and re-create, and resumes once it has applied them', async () => {
		await stop(ctx.nodeB);
		await sendOperation(ctx.nodeA, { operation: 'drop_table', database: 'data', table: TABLE });
		// the application declares the table again as it loads: a new incarnation, created after the drop
		await restartNode(ctx.nodeA);
		await restReady(ctx.nodeA);
		await put(ctx.nodeA, 'n0');
		const stream = await connect(ctx.nodeA);
		equal(stream.status, 200);
		await put(ctx.nodeA, 'n1');
		const id = await stream.idOf('n1');
		await put(ctx.nodeA, 'n2');
		await stream.idOf('n2');
		stream.close();

		// B starts with A down, so it still holds the generation A dropped
		await stop(ctx.nodeA);
		await start(ctx, 'nodeB');
		ok(await holds(ctx.nodeB, 'p1'), 'precondition: B still holds the dropped generation');
		const lagging = await connect(ctx.nodeB, id);
		equal(lagging.status, 409, 'an id of the incarnation B has not seen yet');

		await start(ctx, 'nodeA');
		await Promise.all([connected(ctx.nodeA, 1), connected(ctx.nodeB, 1)]);
		await until(
			async (signal) => !(await stores(ctx.nodeB, 'p1', signal)) && (await stores(ctx.nodeB, 'n2', signal)),
			'B to apply the drop and the rows written after the re-create'
		);
		// the application's routes bind the table class they loaded with
		await restartNode(ctx.nodeB);
		await restReady(ctx.nodeB);
		const resumed = await connect(ctx.nodeB, id);
		equal(resumed.status, 200);
		await resumed.idOf('n2');
		deepEqual(resumed.changes(), ['put:n1', 'put:n2']);
		resumed.close();
	});

	test('refuses with 410 on a node added by copy an id the copy skipped, and resumes one after it', async () => {
		const hostnameC = await getNextAvailableLoopbackAddress();
		const ctxC = { name: ctx.name, harper: { hostname: hostnameC } };
		try {
			await startHarper(ctxC, nodeConfig(hostnameC));
		} finally {
			ctx.nodeC = ctxC.harper;
		}
		// C declares its table now, so its creation is not what refuses the id below
		await deploy(ctx.nodeC);
		await restReady(ctx.nodeC);
		await delay(50);

		const stream = await connect(ctx.nodeA);
		equal(stream.status, 200);
		await put(ctx.nodeA, 'g1');
		await stream.idOf('g1');
		await put(ctx.nodeA, 'g2');
		const skipped = await stream.idOf('g2');
		// the copy carries no deleted row, but g1 is copied, so the table's reload marker refuses g2 as well as the fence
		// does; eventStreamPositionCopyFence.test.mjs covers a table the fence alone refuses
		await remove(ctx.nodeA, 'g2');
		await stream.idOf('g2', 'delete');

		const onSource = await connect(ctx.nodeA, skipped);
		equal(onSource.status, 200, 'the id resumes where the history is complete');
		await onSource.idOf('g2', 'delete');
		onSource.close();
		stream.close();

		await addNode(ctx.nodeC, ctx.nodeA, { isLeader: true });
		await until(
			async (signal) =>
				(await holds(ctx.nodeC, 'g1', signal)) &&
				(await holds(ctx.nodeC, 'n2', signal)) &&
				!(await holds(ctx.nodeC, 'g2', signal)),
			'the copy to C'
		);
		const reloadedAt = await copyEnded(ctx.nodeC);
		// A takes a copy back from C as well, which ends A's open position streams: retry until a stream outlives it
		let issued;
		const failures = [];
		for (let attempt = 0; !issued && attempt < 6; attempt++) {
			const later = await connect(ctx.nodeA);
			const [first, second] = [`g3-${attempt}`, `g4-${attempt}`];
			try {
				equal(later.status, 200);
				await put(ctx.nodeA, first);
				const id = await later.idOf(first);
				ok(PORTABLE_ID.test(id), `an id for ${first}: ${id}`);
				ok(parseFloat(id) > reloadedAt, `${id} is keyed after C's reload marker ${reloadedAt}`);
				await put(ctx.nodeA, second);
				ok(PORTABLE_ID.test(await later.idOf(second)), `an id for ${second}`);
				issued = { id, first, second };
			} catch (error) {
				failures.push(error.message);
				await delay(2_000);
			} finally {
				later.close();
			}
		}
		ok(issued, `a stream on A issued two ids after the copies; attempts failed with: ${failures.join('; ')}`);
		const { id: after, first, second } = issued;
		await until((signal) => holds(ctx.nodeC, second, signal), `${second} on C`);
		async function expectFenced(when) {
			equal((await connect(ctx.nodeC, skipped)).status, 410, `C holds no log of the put and delete of g2 (${when})`);
			const resumed = await connect(ctx.nodeC, after);
			equal(resumed.status, 200, `an id after the copy resumes on C (${when})`);
			await resumed.idOf(second);
			deepEqual(resumed.received(), [`put:${first}`, `put:${second}`]);
			resumed.close();
		}
		await expectFenced('after the copy settled');
		// a restart fences a copy that has none at its own time, which would refuse the later id too
		await restartNode(ctx.nodeC);
		await restReady(ctx.nodeC);
		await connected(ctx.nodeC, 1);
		await expectFenced('after a restart');
	});
});
