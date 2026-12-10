/**
 * A resumed stream's leading-duplicate fast-skip must not leave blob files behind.
 *
 * On resume the source re-streams the tail of records the follower already applied, and the follower drops each
 * identity tie before dispatch. Decode has already saved a blob-carrying record's blobs to fresh local files by
 * then, and nothing references them, so every skipped blob record used to leave one orphan file per blob per
 * resume (QA: 200 after one restart).
 *
 *   1. A -> B only; A seeds N records, each with a 1 MiB blob, and B converges: N blob files on B.
 *   2. A restarts, so B resumes and fast-skips the re-streamed tail. A then seeds one new record.
 *      Oracle: B's blob store settles to exactly N + 1 files, and every blob still reads byte-exact.
 *   3. A restarts again and immediately re-puts every record keeping its stored blob. A live re-put can share
 *      its blob transfer with its own skipped tail duplicate, and then gets the very file the skip minted —
 *      reclaiming that file would leave the applied record pointing at nothing. Oracle: after the retention
 *      window every record reads its blob byte-exact under its new name, and the store again holds one file
 *      per record.
 */
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { startHarper, getNextAvailableLoopbackAddress, targz } from '@harperfast/integration-testing';
import {
	fetchWithRetry,
	logMark,
	readLogSince,
	restartNode,
	stopAndTeardownNodes,
	waitForCondition,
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

const RECORD_COUNT = 12;
const CONVERGENCE_TIMEOUT_MS = 120000;
const OP_TIMEOUT_MS = 20000;
// Above the 2 s default blob retention (`storage.blobRetention`) a reclaimed file waits out before its unlink.
const RETENTION_SETTLE_MS = 6000;
const FIXTURE_PATH = join(import.meta.dirname, 'fixture-qa692-blob-authoritative');
const PROJECT = 'qa692-blob-authoritative';
const SKIP_LINE = /leading-duplicate fast-skip id (\d+) .*table BlobCopyRecord/g;

// Must match fixture-qa692-blob-authoritative/resources.js blobForId exactly.
const CHUNK = 1024;
const CHUNKS = 1024;
function expectedBytesForId(id) {
	const seed = Number(id) | 0;
	const out = Buffer.allocUnsafe(CHUNK * CHUNKS);
	for (let c = 0; c < CHUNKS; c++) {
		for (let i = 0; i < CHUNK; i++) out[c * CHUNK + i] = (seed * 131 + c * 31 + i) & 0xff;
	}
	return out;
}

function blobStoreFiles(dataRootDir, db = 'data') {
	const root = join(dataRootDir, 'blobs', db);
	if (!existsSync(root)) return [];
	const files = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else files.push(path);
		}
	};
	walk(root);
	return files.sort();
}

const sharedConfig = (host) => ({
	analytics: { aggregatePeriod: -1 },
	logging: { colors: false, stdStreams: false, console: true, level: 'trace' },
	replication: { securePort: host + ':9933', databases: ['data'] },
});

async function op(node, operation, timeoutMs = OP_TIMEOUT_MS) {
	const response = await fetch(node.operationsAPIURL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(operation),
		signal: AbortSignal.timeout(timeoutMs),
	});
	const data = await response.json();
	assert.strictEqual(response.status, 200, JSON.stringify(data));
	return data;
}

async function deployFixture(node) {
	const payload = await targz(FIXTURE_PATH);
	const response = await op(node, { operation: 'deploy_component', project: PROJECT, payload, restart: true }, 30000);
	assert.strictEqual(response.message, `Successfully deployed: ${PROJECT}, restarting Harper`);
	// a deploy restart tears the listener down asynchronously: require consecutive answers across the window
	let consecutive = 0;
	await waitForCondition(
		async () => {
			try {
				await op(node, { operation: 'describe_table', database: 'data', table: 'BlobCopyRecord' });
				consecutive++;
			} catch {
				consecutive = 0;
			}
			return consecutive >= 8;
		},
		{ timeoutMs: CONVERGENCE_TIMEOUT_MS, pollMs: 1000, description: `${node.hostname} to serve the fixture table` }
	);
}

/** GET a fixture endpoint, retrying until it answers 200 (a restarting node refuses or 503s meanwhile). */
async function callUntilAccepted(node, path) {
	let lastStatus;
	await waitForCondition(
		async (signal) => {
			try {
				const response = await fetch(node.httpURL + path, {
					signal: AbortSignal.any([signal, AbortSignal.timeout(OP_TIMEOUT_MS)]),
				});
				lastStatus = response.status;
				await response.arrayBuffer();
				return response.status === 200;
			} catch (error) {
				lastStatus = error?.message ?? String(error);
				return false;
			}
		},
		{
			timeoutMs: CONVERGENCE_TIMEOUT_MS,
			pollMs: 500,
			description: () => `${path} on ${node.hostname} (last: ${lastStatus})`,
		}
	);
}

async function readRecord(node, id) {
	const rows = await op(node, {
		operation: 'search_by_id',
		database: 'data',
		table: 'BlobCopyRecord',
		ids: [id],
		get_attributes: ['id', 'name'],
	});
	return rows[0];
}

async function waitForRecords(node, ids, nameForId) {
	await waitForCondition(
		async () => {
			for (const id of ids) {
				const record = await readRecord(node, id).catch(() => undefined);
				if (record?.name !== nameForId(id)) return false;
			}
			return true;
		},
		{ timeoutMs: CONVERGENCE_TIMEOUT_MS, pollMs: 500, description: `${node.hostname} to hold records ${ids.join(',')}` }
	);
}

async function blobFailures(node, ids) {
	const failures = [];
	for (const id of ids) {
		try {
			const response = await fetchWithRetry(node.httpURL + '/BlobCopyImage/' + id, { retries: 20 });
			const bytes = Buffer.from(await response.arrayBuffer());
			if (response.status !== 200) failures.push(`id=${id}:status=${response.status}`);
			else if (!bytes.equals(expectedBytesForId(id))) failures.push(`id=${id}:bytes-mismatch(length=${bytes.length})`);
		} catch (error) {
			failures.push(`id=${id}:${error?.message ?? error}`);
		}
	}
	return failures;
}

/** The ids B fast-skipped on the blob table since `mark`, once the skipped tail is visible in its log. */
async function waitForBlobSkips(node, mark) {
	return waitForCondition(
		async () => {
			const ids = [...(await readLogSince(node, mark)).matchAll(SKIP_LINE)].map((match) => Number(match[1]));
			return ids.length > 0 && ids;
		},
		{
			timeoutMs: CONVERGENCE_TIMEOUT_MS,
			pollMs: 500,
			description: `${node.hostname} to fast-skip a re-streamed blob record (precondition: the resume tail must reach the skip)`,
		}
	);
}

/** Wait for B's blob store to hold exactly `expected` files on consecutive polls past the retention window. */
async function waitForBlobFileCount(node, expected) {
	let files = [];
	let stableSince;
	await waitForCondition(
		() => {
			files = blobStoreFiles(node.dataRootDir);
			if (files.length !== expected) {
				stableSince = undefined;
				return false;
			}
			stableSince ??= Date.now();
			return Date.now() - stableSince >= RETENTION_SETTLE_MS;
		},
		{
			timeoutMs: CONVERGENCE_TIMEOUT_MS,
			pollMs: 500,
			description: () =>
				`${node.hostname}'s blob store to settle at ${expected} files (one per record); it holds ${files.length}, ` +
				`so ${files.length - expected} are orphans no record references`,
		}
	);
}

suite('leading-duplicate fast-skip leaves no orphan blob files', { timeout: 600000 }, (ctx) => {
	const seededIds = Array.from({ length: RECORD_COUNT }, (_, id) => id);

	before(async () => {
		const [hostnameA, hostnameB] = [await getNextAvailableLoopbackAddress(), await getNextAvailableLoopbackAddress()];
		const sourceCtx = { name: ctx.name, harper: { hostname: hostnameA } };
		const followerCtx = { name: ctx.name, harper: { hostname: hostnameB } };
		await startHarper(sourceCtx, { config: sharedConfig(hostnameA) });
		ctx.source = sourceCtx.harper;
		await startHarper(followerCtx, { config: sharedConfig(hostnameB) });
		ctx.follower = followerCtx.harper;
		await deployFixture(ctx.source);
		await deployFixture(ctx.follower);

		// A -> B only: B subscribes to A, and A never subscribes back, so B's blob store holds exactly what A sends.
		await op(ctx.follower, {
			operation: 'add_node',
			hostname: ctx.source.hostname,
			rejectUnauthorized: false,
			authorization: ctx.source.admin,
			sendsTo: [{ database: 'data' }],
		});
		for (const id of seededIds) await callUntilAccepted(ctx.source, '/SeedBlobCopyRecord/' + id);
		await waitForRecords(ctx.follower, seededIds, (id) => 'blob-copy-' + id);
		await waitForBlobFileCount(ctx.follower, RECORD_COUNT);
	});

	after(() => stopAndTeardownNodes([ctx.source, ctx.follower]));

	test('a resume that fast-skips blob records reclaims the files decode minted for them', async () => {
		const mark = await logMark(ctx.follower);
		await restartNode(ctx.source);
		const newId = RECORD_COUNT;
		await callUntilAccepted(ctx.source, '/SeedBlobCopyRecord/' + newId);
		await waitForRecords(ctx.follower, [newId], (id) => 'blob-copy-' + id);
		const skipped = await waitForBlobSkips(ctx.follower, mark);
		console.log(`[fast-skip blob orphans] B fast-skipped ${skipped.length} blob records: ${skipped.join(',')}`);

		await waitForBlobFileCount(ctx.follower, RECORD_COUNT + 1);
		assert.deepStrictEqual(await blobFailures(ctx.follower, [...seededIds, newId]), []);
	});

	test('a live re-put sharing its tail duplicate blob transfer keeps its file', async () => {
		const allIds = [...seededIds, RECORD_COUNT];
		// Re-put every record before the restart so each is in the re-streamed tail, then again right after it so
		// each tail duplicate is followed by a live version carrying the same source blob file.
		const beforeRestart = (id) => 'before-restart-' + id;
		for (const id of allIds)
			await callUntilAccepted(ctx.source, `/TouchBlobCopyRecord/${id}?name=${beforeRestart(id)}`);
		await waitForRecords(ctx.follower, allIds, beforeRestart);
		await waitForBlobFileCount(ctx.follower, allIds.length);

		const followerMark = await logMark(ctx.follower);
		await restartNode(ctx.source);
		const sourceMark = await logMark(ctx.source);
		const afterRestart = (id) => 'after-restart-' + id;
		for (const id of allIds) await callUntilAccepted(ctx.source, `/TouchBlobCopyRecord/${id}?name=${afterRestart(id)}`);
		await waitForRecords(ctx.follower, allIds, afterRestart);
		const skipped = await waitForBlobSkips(ctx.follower, followerMark);
		const sharedSends = ((await readLogSince(ctx.source, sourceMark)).match(/Blob already being sent/g) ?? []).length;
		console.log(
			`[fast-skip blob orphans] B fast-skipped ${skipped.length} blob records; A sent ${sharedSends} blob transfers once for two records`
		);

		await delay(RETENTION_SETTLE_MS);
		assert.deepStrictEqual(await blobFailures(ctx.follower, allIds), []);
		await waitForBlobFileCount(ctx.follower, allIds.length);
	});
});
