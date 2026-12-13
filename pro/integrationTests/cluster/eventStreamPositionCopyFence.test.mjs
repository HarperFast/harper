/**
 * The copy fence alone refuses a position resume (harper#5378). A node added by base copy refuses, with 410, an
 * event-stream id from history the copy skipped: here a delete whose tombstone the source purged before the copy, in a
 * table the copy carries no row of. With no copied row that table gets no reload marker, and the id is above what the
 * copy carried, so the fence is the only record that C lacks that history; without it every resume is admitted and
 * the client never learns of the delete.
 */
import { suite, test, before, after } from 'node:test';
import { ok, strictEqual as equal, deepStrictEqual as deepEqual } from 'node:assert';
import { join } from 'node:path';
import { startHarper, getNextAvailableLoopbackAddress, targz } from '@harperfast/integration-testing';
import { sendOperation, waitForCondition, stopAndTeardownNodes } from './clusterShared.mjs';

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

const FIXTURE = join(import.meta.dirname, 'fixture-event-stream-position-copy-fence');
const REFUSED =
	'410 This node holds no complete history of the table after this resume position; resubscribe to resynchronize';

function nodeConfig(hostname) {
	return {
		config: {
			analytics: { aggregatePeriod: -1 },
			logging: { colors: false, stdStreams: false, console: true },
			// several HTTP threads, so the concurrent resumes below are not all served by one
			threads: { count: 4 },
			replication: { securePort: hostname + ':9933', databases: ['data'] },
		},
		env: { HARPER_NO_FLUSH_ON_EXIT: true },
	};
}

const authOf = (node) => 'Basic ' + Buffer.from(`${node.admin.username}:${node.admin.password}`).toString('base64');

function rest(node, path, init = {}) {
	return fetch(`${node.httpURL}/${path}`, {
		...init,
		headers: { 'Authorization': authOf(node), 'Content-Type': 'application/json' },
		signal: AbortSignal.timeout(15_000),
	});
}

async function put(node, table, id) {
	const response = await rest(node, `${table}/${id}`, { method: 'PUT', body: JSON.stringify({ value: id }) });
	equal(response.status, 204, await response.text());
}

async function holds(node, table, id) {
	const response = await rest(node, `${table}/${id}`);
	await response.text();
	return response.status === 200;
}

function until(probe, description, timeoutMs = 120_000) {
	return waitForCondition((signal) => Promise.resolve(probe(signal)).catch(() => false), {
		timeoutMs,
		pollMs: 250,
		description,
	});
}

/** A live SSE stream of QuietFeed on `node`. Headers wait for the first frame, so this does not await the response. */
function watch(node) {
	const controller = new AbortController();
	const frames = [];
	fetch(`${node.httpURL}/QuietFeed/`, {
		headers: { Authorization: authOf(node), Accept: 'text/event-stream' },
		signal: controller.signal,
	})
		.then(async (response) => {
			const decoder = new TextDecoder();
			let buffer = '';
			for await (const chunk of response.body) {
				buffer += decoder.decode(chunk, { stream: true });
				for (let end; (end = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(end + 2)) {
					const frame = {};
					for (const line of buffer.slice(0, end).split('\n')) {
						const colon = line.indexOf(':');
						if (colon > 0) frame[line.slice(0, colon)] = line.slice(colon + 1).replace(/^ /, '');
					}
					if (frame.data) frame.data = JSON.parse(frame.data);
					frames.push(frame);
				}
			}
		})
		.catch(() => {});
	return { frames, close: () => controller.abort() };
}

/**
 * Resumes QuietFeed on `node` from `lastEventId`. A refusal answers at once with its status and title; an admitted
 * resume with nothing to replay sends no headers, so only a request with no headers after `admitWaitMs` counts as
 * admitted. Once headers arrive the status decides, whether or not the body can be read in time.
 */
async function resume(node, lastEventId, admitWaitMs) {
	const controller = new AbortController();
	const silent = setTimeout(() => controller.abort(), admitWaitMs);
	let response;
	try {
		response = await fetch(`${node.httpURL}/QuietFeed/`, {
			headers: { 'Authorization': authOf(node), 'Accept': 'text/event-stream', 'Last-Event-ID': lastEventId },
			signal: controller.signal,
		});
		if (response.status === 200) return 'admitted';
		const body = await response.text();
		return `${response.status} ${/"title":"([^"]*)"/.exec(body)?.[1] ?? body}`;
	} catch (error) {
		if (!controller.signal.aborted) throw error;
		return response ? `${response.status} (body unread)` : 'admitted';
	} finally {
		clearTimeout(silent);
		controller.abort();
	}
}

/** Outcome counts of `n` concurrent resumes. */
async function tally(node, lastEventId, n, admitWaitMs = 15_000) {
	const counts = {};
	for (const outcome of await Promise.all(Array.from({ length: n }, () => resume(node, lastEventId, admitWaitMs))))
		counts[outcome] = (counts[outcome] ?? 0) + 1;
	return counts;
}

async function connected(node, peers, signal) {
	const status = await sendOperation(node, { operation: 'cluster_status' }, { signal });
	return status.connections.filter((c) => c.database_sockets?.some((s) => s.connected)).length >= peers;
}

function addNode(from, to, options = {}) {
	return sendOperation(from, {
		operation: 'add_node',
		hostname: to.hostname,
		rejectUnauthorized: false,
		authorization: to.admin,
		...options,
	});
}

suite('Event stream position resume refused by the copy fence alone (harper#5378)', { timeout: 400_000 }, (ctx) => {
	let A, B, C;
	before(async () => {
		const hostnames = await Promise.all([1, 2, 3].map(() => getNextAvailableLoopbackAddress()));
		const nodeCtxs = hostnames.map((hostname) => ({ name: ctx.name, harper: { hostname } }));
		// settle every start before reading the handles, so teardown reaches the nodes that did start
		const started = await Promise.allSettled(
			nodeCtxs.map((nodeCtx) => startHarper(nodeCtx, nodeConfig(nodeCtx.harper.hostname)))
		);
		[A, B, C] = nodeCtxs.map((nodeCtx) => nodeCtx.harper);
		const failed = started.find((result) => result.status === 'rejected');
		if (failed) throw failed.reason;
		const payload = await targz(FIXTURE);
		await Promise.all(
			[A, B, C].map(async (node) => {
				await sendOperation(node, { operation: 'deploy_component', project: 'copy-fence', payload, restart: true });
				await until(async () => {
					const [bounds, feed] = await Promise.all([rest(node, 'CopyBounds/'), rest(node, 'QuietFeed/')]);
					await Promise.all([bounds.text(), feed.body?.cancel()]);
					return bounds.status === 200 && feed.status !== 404;
				}, `routes on ${node.hostname}`);
			})
		);
		await addNode(B, A);
		await addNode(A, B);
		await until(
			async (signal) => (await connected(A, 1, signal)) && (await connected(B, 1, signal)),
			'A and B connected'
		);
	});

	after(async () => {
		await stopAndTeardownNodes([A, B, C]);
	});

	test('a node added by copy refuses an id from before a delete the copy could not carry', async () => {
		// rows of another table, so the copy carries something and its bound settles below q's id
		for (let i = 0; i < 5; i++) await put(A, 'Feed', `r${i}`);
		const live = watch(A);
		const frameOfQ = () => live.frames.find((frame) => frame.data?.id === 'q' && frame.id);
		// a put before the stream has subscribed issues it no frame, so put again until one arrives
		await until(
			async () => {
				await put(A, 'QuietFeed', 'q');
				await until(frameOfQ, 'a frame of q', 3_000).catch(() => {});
				return frameOfQ();
			},
			'the id of q on A',
			60_000
		);
		const id = frameOfQ().id;
		live.close();
		const removed = await rest(A, 'QuietFeed/q', { method: 'DELETE' });
		ok(removed.status === 200 || removed.status === 204, await removed.text());
		await until(async () => !(await holds(B, 'QuietFeed', 'q')), 'the delete of q on B');
		const purge = await (await rest(A, 'PurgeQuietFeed/', { method: 'POST', body: '{}' })).json();
		equal(
			purge.tombstoneRemains,
			false,
			'precondition: A holds no tombstone of q, so the copy carries no QuietFeed row'
		);
		deepEqual(
			await tally(C, id, 4, 5_000),
			{ admitted: 4 },
			'precondition: before the copy C admits the id, so only the copy can make it refuse'
		);

		await addNode(C, A, { isLeader: true });
		await until(() => holds(C, 'Feed', 'r4'), 'the copy to C');
		await until(async () => {
			const response = await rest(C, 'CopyBounds/');
			return response.status === 200 && !(await response.json()).some((key) => key[1] === 'reserved');
		}, 'the copy to settle on C');

		deepEqual(await tally(C, id, 32), { [REFUSED]: 32 }, 'every resume of the pre-copy id is refused by the fence');
	});
});
