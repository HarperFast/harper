/**
 * A resumed stream's leading-duplicate fast-skip must not leave blob files behind, and must not reclaim a file a
 * live record sharing the skipped record's blob transfer took. B's blob store must end with exactly one file per
 * record, and every blob must read back byte-exact.
 */
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { startHarper, killHarper, getNextAvailableLoopbackAddress, targz } from '@harperfast/integration-testing';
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
		// Fresh ids, so the resume tail holds exactly one version of each: a tie the skip drops.
		const freshIds = Array.from({ length: RECORD_COUNT }, (_, i) => 100 + i);
		for (const id of freshIds) await callUntilAccepted(ctx.source, '/SeedBlobCopyRecord/' + id);
		await waitForRecords(ctx.follower, freshIds, (id) => 'blob-copy-' + id);
		const allIds = [...seededIds, RECORD_COUNT, ...freshIds];
		await waitForBlobFileCount(ctx.follower, allIds.length);

		// Re-put while B is down, so each tail duplicate is followed in B's resumed stream by a live version carrying
		// the same source blob file, which A sends once for both while the first send is still in flight.
		const followerMark = await logMark(ctx.follower);
		await killHarper({ harper: ctx.follower });
		const sourceMark = await logMark(ctx.source);
		const touched = (id) => 'touched-' + id;
		for (const id of freshIds) await callUntilAccepted(ctx.source, `/TouchBlobCopyRecord/${id}?name=${touched(id)}`);
		ctx.follower = (
			await startHarper({ name: ctx.name, harper: ctx.follower }, { config: sharedConfig(ctx.follower.hostname) })
		).harper;
		await waitForRecords(ctx.follower, freshIds, touched);
		const skipped = await waitForBlobSkips(ctx.follower, followerMark);
		const sharedSends = ((await readLogSince(ctx.source, sourceMark)).match(/Blob already being sent/g) ?? []).length;
		console.log(
			`[fast-skip blob orphans] B fast-skipped ${skipped.length} blob records; A sent ${sharedSends} blob transfers once for two records`
		);
		assert.ok(
			freshIds.some((id) => skipped.includes(id)),
			`precondition: B fast-skipped none of the re-put records (skipped ${skipped.join(',')})`
		);
		assert.ok(
			sharedSends > 0,
			'precondition: A never sent a blob transfer once for two records, so nothing was shared'
		);

		await delay(RETENTION_SETTLE_MS);
		assert.deepStrictEqual(await blobFailures(ctx.follower, allIds), []);
		await waitForBlobFileCount(ctx.follower, allIds.length);
	});
});
