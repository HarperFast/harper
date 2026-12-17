/**
 * Full copy past many missing hdb_deployment payload blobs (HarperFast/harper#1472, 5.3.7 field report).
 *
 * The leader holds 80 system.hdb_deployment rows whose payload blobs are file-backed, and 49 of those files are
 * gone. A fresh receiver full-copies from it, once straight through and once interrupted mid-table so the system
 * copy has to pick up again after a restart.
 *
 * Invariant: the receiver skips each missing payload, finalizes the system copy without a no-progress retry, keeps
 * every row, and takes later system writes and deploys.
 */

import { suite, test, before, after } from 'node:test';
import { ok, equal } from 'node:assert/strict';
import { existsSync, readdirSync, rmSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHarper, teardownHarper, getNextAvailableLoopbackAddress, targz } from '@harperfast/integration-testing';
import {
	sendOperation,
	postOperation,
	readLog,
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
	// a cursor every few rows, so an interrupted copy resumes mid-table like the field nodes
	replication: { securePort: host + ':9933', copyCheckpointRecords: 5 },
});

async function deploymentRows(node, signal) {
	const response = await fetch(node.httpURL + '/CountDeploymentRows/', { signal }).catch(() => null);
	if (!response?.ok) {
		await response?.body?.cancel().catch(() => {});
		return { count: -1, pad: -1 };
	}
	return response.json();
}

async function seededRows(node, signal) {
	return (await deploymentRows(node, signal)).count;
}

async function startPair(ctx, { pad = 0, envB = {} } = {}) {
	const nodeA = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
	const nodeB = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
	await Promise.all(
		[nodeA, nodeB].map((node) =>
			startHarper(node, {
				config: sharedConfig(node.harper.hostname),
				env: { HARPER_NO_FLUSH_ON_EXIT: true, ...(node === nodeB ? envB : {}) },
			})
		)
	);
	ctx.nodeA = nodeA.harper;
	ctx.nodeB = nodeB.harper;
	const payload = await targz(FIXTURE_PATH);
	for (const node of [ctx.nodeA, ctx.nodeB]) {
		await sendOperation(node, { operation: 'deploy_component', project: 'many-rows-fixture', payload, restart: true });
		await waitForCondition(async (signal) => (await seededRows(node, signal)) >= 0, {
			timeoutMs: 60_000,
			description: `${node.hostname} to serve the fixture`,
		});
	}

	const seeded = await fetch(ctx.nodeA.httpURL + `/SeedDeploymentRows/${SEEDED}`);
	equal(seeded.status, 200, await seeded.text());
	equal(await seededRows(ctx.nodeA), SEEDED);
	const systemBlobs = walkBlobFiles(ctx.nodeA.dataRootDir, 'system');
	ok(systemBlobs.length >= SEEDED, `expected a payload file per seeded row, found ${systemBlobs.length}`);
	for (const p of systemBlobs.slice(0, MISSING)) rmSync(p, { force: true });
	if (pad) {
		const padded = await fetch(ctx.nodeA.httpURL + `/PadDeploymentRows/${pad}`);
		equal(padded.status, 200, await padded.text());
	}
	ctx.pad = pad;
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

async function assertConvergedAndLive(ctx) {
	const { nodeA, nodeB } = ctx;
	const finalizedSystem = `bulk copy finalized from ${nodeA.hostname} (db: "system")`;
	await waitForCondition(async () => (await readLog(nodeB)).includes(finalizedSystem), {
		timeoutMs: 120_000,
		description: () => 'B to finalize its system copy',
	});
	const lines = (await readLog(nodeB)).split('\n');
	const stalls = lines.filter((line) => line.includes('made no durable progress'));
	equal(stalls.length, 0, `B retried its copy with no durable progress:\n${stalls.join('\n')}`);
	const copied = await deploymentRows(nodeB);
	equal(copied.count, SEEDED, 'B is missing copied hdb_deployment rows');
	equal(copied.pad, ctx.pad, 'B is missing copied padding rows');

	// a system write made after the copy reaches B only once its system copy is live
	await fetch(nodeA.httpURL + `/SeedDeploymentRows/1?from=${SEEDED}`);
	await waitForCondition(async (signal) => (await seededRows(nodeB, signal)) === SEEDED + 1, {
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

suite('Full copy past many missing deployment payloads (harper#1472)', { timeout: 300_000 }, () => {
	const ctx = {};
	before(() => startPair(ctx));
	after(() =>
		Promise.all([ctx.nodeA, ctx.nodeB].map((node) => node && teardownHarper({ harper: node }).catch(() => null)))
	);

	test('converges and stays live', async () => {
		await joinB(ctx);
		await assertConvergedAndLive(ctx);
	});
});

suite('Interrupted full copy past many missing deployment payloads (harper#1472)', { timeout: 300_000 }, () => {
	const ctx = {};
	before(() => startPair(ctx, { pad: PADDING }));
	after(() => stopAndTeardownNodes([ctx.nodeA, ctx.nodeB].filter(Boolean)));

	test('resumes, converges and stays live', async () => {
		await joinB(ctx);
		// interrupt after every seeded row, missing payloads included, has been copied but before the table ends
		const partial = await waitForCondition(
			async (signal) => {
				const rows = await deploymentRows(ctx.nodeB, signal);
				return rows.count === SEEDED && rows.pad > 0 ? rows : false;
			},
			{ timeoutMs: 60_000, pollMs: 10, description: 'B to copy the seeded rows' }
		);
		ok(partial.pad < PADDING, `B copied the whole table before it could be interrupted`);
		await restartNode(ctx.nodeB);
		await assertConvergedAndLive(ctx);
	});
});

suite('Resumed full copy past many missing deployment payloads (harper#1472)', { timeout: 300_000 }, () => {
	const ctx = {};
	before(() =>
		startPair(ctx, {
			pad: PADDING,
			// a copy interrupted mid-table, as the field nodes resumed one: it began before the rows were written
			envB: {
				HARPER_TEST_INJECT_COPY_CURSOR_JSON: JSON.stringify({
					db: 'system',
					cursor: { copyStartTime: Date.now(), currentTable: 'hdb_deployment', afterKey: 'seed-30', copyOrder: 1 },
				}),
			},
		})
	);
	after(() =>
		Promise.all([ctx.nodeA, ctx.nodeB].map((node) => node && teardownHarper({ harper: node }).catch(() => null)))
	);

	test('resumes from the cursor, converges and stays live', async () => {
		await joinB(ctx);
		await assertConvergedAndLive(ctx);
		ok(
			(await readLog(ctx.nodeB)).includes('Resuming interrupted copy of database system'),
			'B did not resume its system copy from the injected cursor'
		);
	});
});
