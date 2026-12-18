/**
 * A table sourced from another table applies the writes replication delivers to the source. The receiving node
 * commits them on whichever thread holds the replication connection (a `replication` pool worker when the pool is
 * on), which loads no application, and the sourced table is not replicated, so each node's own subscription is
 * the only way a row reaches it.
 */
import { suite, test, before, after } from 'node:test';
import { ok, strictEqual as equal } from 'node:assert';
import { join } from 'node:path';
import { startHarper, getNextAvailableLoopbackAddress, targz } from '@harperfast/integration-testing';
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

const FIXTURE = join(import.meta.dirname ?? new URL('.', import.meta.url).pathname, 'fixture-sourced-from-table');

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

function rest(node, path, init = {}) {
	return fetch(`${node.httpURL}/${path}`, {
		...init,
		headers: { 'Authorization': authOf(node), 'Content-Type': 'application/json', ...init.headers },
		signal: init.signal ?? AbortSignal.timeout(15_000),
	});
}

function until(probe, description, timeoutMs = 60_000) {
	return waitForCondition((signal) => Promise.resolve(probe(signal)).catch(() => false), {
		timeoutMs,
		pollMs: 250,
		description,
	});
}

async function stored(node, signal) {
	const response = await rest(node, 'StoredRows/', { signal });
	return response.status === 200 ? response.json() : (await response.text(), undefined);
}

async function deploy(node) {
	const payload = await targz(FIXTURE);
	await sendOperation(node, { operation: 'deploy_component', project: 'sourced-from-table', payload, restart: true });
	await until(async (signal) => stored(node, signal), `the StoredRows route on ${node.hostname}`);
}

function connected(node) {
	return until(async (signal) => {
		const status = await sendOperation(node, { operation: 'cluster_status' }, { signal });
		return (
			status?.connections?.length >= 1 &&
			status.connections.every(
				(connection) =>
					connection.database_sockets?.length > 0 && connection.database_sockets.every((socket) => socket.connected)
			)
		);
	}, `${node.hostname} connected to its peer`);
}

async function addNode(from, to) {
	await sendOperation(from, {
		operation: 'add_node',
		hostname: to.hostname,
		rejectUnauthorized: false,
		authorization: to.admin,
	});
}

suite('sourcedFrom applies the writes replication delivers to its source', { timeout: 300_000 }, (ctx) => {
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
		await addNode(ctx.nodeB, ctx.nodeA);
		await addNode(ctx.nodeA, ctx.nodeB);
		await Promise.all([connected(ctx.nodeA), connected(ctx.nodeB)]);
	});

	after(async () => {
		await stopAndTeardownNodes([ctx.nodeA, ctx.nodeB]);
	});

	/** Waits on what Mirror has stored on `node`, with the version Origin holds there. */
	async function mirrored(node, id, name) {
		let rows;
		await until(
			async (signal) => {
				rows = await stored(node, signal);
				if (name === null) return rows?.origin[id] === null && rows.mirror[id] === null;
				return rows?.mirror[id]?.name === name;
			},
			() => `Mirror/${id} on ${node.hostname} to become ${name}: ${JSON.stringify(rows)}`
		);
		if (name !== null) equal(rows.mirror[id].version, rows.origin[id].version);
	}

	test('an insert, an update and a delete written on one node reach the other node’s sourced table', async () => {
		for (const [writer, reader, id] of [
			[ctx.nodeA, ctx.nodeB, 'from-a'],
			[ctx.nodeB, ctx.nodeA, 'from-b'],
		]) {
			let response = await rest(writer, `Origin/${id}`, { method: 'PUT', body: JSON.stringify({ name: 'one' }) });
			ok(response.status < 300, await response.text());
			await mirrored(reader, id, 'one');
			await mirrored(writer, id, 'one');
			response = await rest(writer, `Origin/${id}`, { method: 'PUT', body: JSON.stringify({ name: 'two' }) });
			ok(response.status < 300, await response.text());
			await mirrored(reader, id, 'two');
			response = await rest(writer, `Origin/${id}`, { method: 'DELETE' });
			ok(response.status < 300, await response.text());
			await mirrored(reader, id, null);
			await mirrored(writer, id, null);
		}
	});
});
