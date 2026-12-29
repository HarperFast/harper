/**
 * Full copy past many missing hdb_deployment payload blobs (HarperFast/harper#1472, 5.3.7 field report).
 *
 * The leader holds 80 system.hdb_deployment rows whose payload blobs are file-backed, and 49 of those files are
 * gone. A fresh receiver full-copies from it straight through, restarted mid-table (it may start over or resume),
 * and resumed from a mid-table cursor.
 *
 * Invariant: the receiver skips each missing payload, finalizes the system copy without a no-progress retry, keeps
 * every row the copy owes it, and takes later system writes and deploys.
 */

import { suite, test, before, after } from 'node:test';
import { ok, equal } from 'node:assert/strict';
import { existsSync, readdirSync, rmSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHarper, getNextAvailableLoopbackAddress, targz } from '@harperfast/integration-testing';
import {
	sendOperation,
	postOperation,
	readLog,
	logMark,
	readLogSince,
	restartNode,
	stopAndTeardownNodes,
	waitForCondition,
	waitForOperationPath,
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

const FIXTURE_PATH = join(
	import.meta.dirname ?? new URL('.', import.meta.url).pathname,
	'fixture-blob-orphan-full-copy-converges'
);

const SEEDED = 80;
const MISSING = 49;
const PADDING = 20_000;
const RESUME_AFTER = 'seed-30';

function walkBlobFiles(dataRootDir, db) {
	const root = join(dataRootDir, 'blobs', db);
	if (!existsSync(root)) return [];
	const files = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const p = join(dir, entry.name);
			if (entry.isDirectory()) walk(p);
			else files.push(p);
		}
	};
	walk(root);
	return files;
}

const sharedConfig = (host) => ({
	analytics: { aggregatePeriod: -1 },
	logging: { colors: false, console: true, level: 'debug' },
	// commits every few rows, so a restart lands mid-table
	replication: { securePort: host + ':9933', copyCheckpointRecords: 5 },
});

async function deploymentRows(node, signal) {
	const response = await fetch(node.httpURL + '/CountDeploymentRows/', { signal }).catch(() => null);
	if (!response?.ok) {
		await response?.body?.cancel().catch(() => {});
		return { count: -1, pad: -1 };
	}
	return response.json().catch(() => ({ count: -1, pad: -1 }));
}

async function seed(node, path) {
	const response = await fetch(node.httpURL + path);
	equal(response.status, 200, await response.text());
}

async function startNode(ctx, key, name, env = {}) {
	const node = { name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
	// startHarper replaces node.harper, so teardown reads it from the wrapper, even after a failed start
	(ctx.started ??= []).push(node);
	await startHarper(node, {
		config: sharedConfig(node.harper.hostname),
		env: { HARPER_NO_FLUSH_ON_EXIT: true, ...env },
	});
	ctx[key] = node.harper;
	await sendOperation(node.harper, {
		operation: 'deploy_component',
		project: 'many-rows-fixture',
		payload: await targz(FIXTURE_PATH),
		restart: true,
	});
	await waitForCondition(async (signal) => (await deploymentRows(node.harper, signal)).count >= 0, {
		timeoutMs: 60_000,
		description: `${node.harper.hostname} to serve the fixture`,
	});
}

async function startLeader(ctx, name, { pad = 0 } = {}) {
	await startNode(ctx, 'nodeA', name);
	await seed(ctx.nodeA, `/SeedDeploymentRows/${SEEDED}`);
	const systemBlobs = walkBlobFiles(ctx.nodeA.dataRootDir, 'system');
	ok(systemBlobs.length >= SEEDED, `expected a payload file per seeded row, found ${systemBlobs.length}`);
	for (const p of systemBlobs.slice(0, MISSING)) rmSync(p, { force: true });
	if (pad) await seed(ctx.nodeA, `/PadDeploymentRows/${pad}`);
	ctx.pad = pad;
	ctx.expectedSeeded = SEEDED;
}

async function joinB(ctx) {
	await sendOperation(ctx.nodeB, {
		operation: 'add_node',
		hostname: ctx.nodeA.hostname,
		rejectUnauthorized: false,
		isLeader: true,
		authorization: ctx.nodeA.admin,
	});
}

async function assertConvergedAndLive(ctx, logSince = () => readLog(ctx.nodeB)) {
	const { nodeA, nodeB } = ctx;
	const finalizedSystem = `bulk copy finalized from ${nodeA.hostname} (db: "system")`;
	await waitForCondition(async () => (await logSince()).includes(finalizedSystem), {
		timeoutMs: 120_000,
		description: 'B to finalize its system copy',
	});
	const stalls = (await readLog(nodeB)).split('\n').filter((line) => line.includes('made no durable progress'));
	equal(stalls.length, 0, `B retried its copy with no durable progress:\n${stalls.join('\n')}`);
	let rows;
	await waitForCondition(
		async (signal) => {
			rows = await deploymentRows(nodeB, signal);
			return rows.count === ctx.expectedSeeded && rows.pad === ctx.pad;
		},
		{
			timeoutMs: 30_000,
			description: () =>
				`B to hold ${ctx.expectedSeeded} seeded and ${ctx.pad} padding rows (has ${JSON.stringify(rows)})`,
		}
	);

	await seed(nodeA, `/SeedDeploymentRows/1?from=${SEEDED}`);
	await waitForCondition(async (signal) => (await deploymentRows(nodeB, signal)).count === ctx.expectedSeeded + 1, {
		timeoutMs: 30_000,
		description: 'a post-join hdb_deployment row to reach B',
	});

	await waitForOperationPath(nodeA, nodeB.hostname);
	const probe = mkdtempSync(join(tmpdir(), 'many-rows-probe-'));
	let probePayload;
	try {
		writeFileSync(join(probe, 'config.yaml'), "rest: true\ngraphqlSchema:\n  files: '*.graphql'\n");
		writeFileSync(join(probe, 'schema.graphql'), 'type ManyRowsProbe @table @export { id: ID @primaryKey }\n');
		probePayload = await targz(probe);
	} finally {
		rmSync(probe, { recursive: true, force: true });
	}
	const { status, body } = await postOperation(nodeA, {
		operation: 'deploy_component',
		project: 'many-rows-probe',
		payload: probePayload,
		replicated: true,
	});
	equal(status, 200, JSON.stringify(body));
	const peer = body.replicated?.find((result) => result.node === nodeB.hostname);
	ok(peer && !peer.error, `B did not report a successful deploy: ${JSON.stringify(body)}`);
}

suite('Full copy past many missing deployment payloads (harper#1472)', { timeout: 300_000 }, (suiteCtx) => {
	const ctx = {};
	before(async () => {
		await startLeader(ctx, suiteCtx.name);
		await startNode(ctx, 'nodeB', suiteCtx.name);
	});
	after(() => stopAndTeardownNodes((ctx.started ?? []).map((node) => node.harper)));

	test('converges and stays live', async () => {
		await joinB(ctx);
		await assertConvergedAndLive(ctx);
	});
});

suite('Interrupted full copy past many missing deployment payloads (harper#1472)', { timeout: 300_000 }, (suiteCtx) => {
	const ctx = {};
	before(async () => {
		await startLeader(ctx, suiteCtx.name, { pad: PADDING });
		await startNode(ctx, 'nodeB', suiteCtx.name);
	});
	after(() => stopAndTeardownNodes((ctx.started ?? []).map((node) => node.harper)));

	test('picks up again after a restart, converges and stays live', async () => {
		await joinB(ctx);
		const partial = await waitForCondition(
			async (signal) => {
				const rows = await deploymentRows(ctx.nodeB, signal);
				return rows.count === SEEDED && rows.pad > 0 ? rows : false;
			},
			{ timeoutMs: 60_000, pollMs: 10, description: 'B to copy the seeded rows' }
		);
		ok(partial.pad < PADDING, 'B copied the whole table before it could be interrupted');
		const mark = await logMark(ctx.nodeB);
		await restartNode(ctx.nodeB);
		// a finalize the old process logged while shutting down precedes the restarted copy's request
		const restartedCopy =
			/(Requesting full copy|Resuming interrupted copy|Restarting full copy) of database system |database system without an active copy; requesting a full copy/;
		const finalizedSystem = `bulk copy finalized from ${ctx.nodeA.hostname} (db: "system")`;
		await assertConvergedAndLive(ctx, async () => {
			const since = await readLogSince(ctx.nodeB, mark);
			const request = since.search(restartedCopy);
			const finalized = since.indexOf(finalizedSystem);
			if (finalized !== -1 && (request === -1 || finalized < request))
				throw new Error('B finalized its system copy while shutting down, before the restart could interrupt it');
			return request === -1 ? '' : since.slice(request);
		});
	});
});

suite('Resumed full copy past many missing deployment payloads (harper#1472)', { timeout: 300_000 }, (suiteCtx) => {
	const ctx = {};
	before(async () => {
		await startLeader(ctx, suiteCtx.name, { pad: PADDING });
		// the copy began after every row was written, so only the resumed scan, not the log tail, can deliver them
		const cursor = { copyStartTime: Date.now(), currentTable: 'hdb_deployment', afterKey: RESUME_AFTER, copyOrder: 1 };
		await startNode(ctx, 'nodeB', suiteCtx.name, {
			HARPER_TEST_INJECT_COPY_CURSOR_JSON: JSON.stringify({ db: 'system', cursor }),
		});
		ctx.expectedSeeded = Array.from({ length: SEEDED }, (_, i) => 'seed-' + i).filter((id) => id > RESUME_AFTER).length;
	});
	after(() => stopAndTeardownNodes((ctx.started ?? []).map((node) => node.harper)));

	test('resumes from the cursor, converges and stays live', async () => {
		await joinB(ctx);
		await assertConvergedAndLive(ctx);
		ok(
			(await readLog(ctx.nodeB)).includes(
				`Resuming interrupted copy of database system from wss://${ctx.nodeA.hostname}:9933 at table hdb_deployment after key ${RESUME_AFTER}`
			),
			'B did not resume its system copy from the injected cursor'
		);
	});
});
