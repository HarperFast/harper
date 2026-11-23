/**
 * A base copy's post-walk tail must not replace a blob the walk already copied (harper-pro#936).
 *
 * Since harper-pro#878 the leader anchors a copy at its last committed log key and, after the walk, replays
 * its log in append order from there. A transaction created before that key but committed after it is
 * appended after it, so the tail re-delivers it as an ordinary frame even though the walk already copied
 * the row it wrote. Without an identity-tie decision on that frame the receiver decodes it, mints a fresh
 * blob save, and core can re-point the row at it. If that save fails once the copy has finalized, nothing
 * re-sends it, since resume is by key and the entry's key is below it, and the row answers 503 for good.
 *
 * Setup: A writes one record in a transaction held open (the fixture's HeldLocationWrite) while every other
 * record is seeded and committed, then releases it, so A's log ends with a lower-keyed entry appended after the
 * highest key. B joins (add_node → base copy A→B) with every blob save held in flight
 * (HARPER_TEST_BLOB_SLOW_MS) and the held record's second fresh save scheduled to fail
 * (HARPER_TEST_BLOB_FAIL_SAVES): the walk's save is its first, a re-delivery's would be its second.
 *
 * Oracles:
 *  1. The tail did re-deliver the held record and B skipped it as an identity tie (trace line).
 *  2. B never started a second fresh save of it, so no fault was injected.
 *  3. The copy converges and every record serves its exact payload, the held one included, and still does
 *     after the copy has had time to finalize.
 */

import { suite, test, before, after } from 'node:test';
import { ok } from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
	startHarper,
	teardownHarper,
	setupHarperWithFixture,
	getNextAvailableLoopbackAddress,
	targz,
} from '@harperfast/integration-testing';
import {
	sendOperation,
	fetchWithRetry,
	readLog,
	restartNode,
	stopNodeProcess,
	waitForCondition,
	workerFaultInjectorThreads,
} from './clusterShared.mjs';

process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT = join(import.meta.dirname, '..', '..', 'dist', 'bin', 'harper.js');

const BLOB_RECORDS = 24; // /LargeLocation/{n} on A — each a deterministic ~50 KB file-backed blob
const BLOB_BYTES = 50 * 1024;
// Walked near the end, so its walk save is still in flight when the tail re-delivers it.
const HELD_ID = BLOB_RECORDS - 2;
const FAIL_SAVES = [`${HELD_ID}:2`];
const BLOB_SLOW_MS = 400;
const FINALIZE_SETTLE_MS = 10000;

// Mirrors fixture-large-blob-deterministic/resources.js.
const CHUNK = 1024;
const CHUNKS = 50;
function expectedPayloadHash(id) {
	const seed = Number(id) | 0;
	const hash = createHash('sha1');
	for (let c = 0; c < CHUNKS; c++) {
		const buf = Buffer.allocUnsafe(CHUNK);
		for (let i = 0; i < CHUNK; i++) buf[i] = (seed * 131 + c * 31 + i) & 0xff;
		hash.update(buf);
	}
	return hash.digest('hex');
}

async function missingReferencedPayloadIds(node, totalRecords) {
	const missing = [];
	for (let id = 0; id < totalRecords; id++) {
		try {
			const response = await fetchWithRetry(node.httpURL + '/LargeLocationImage/' + id, { retries: 3 });
			if (!response.ok) {
				missing.push(`${id}:status=${response.status}`);
				continue;
			}
			const bytes = Buffer.from(await response.arrayBuffer());
			if (bytes.length !== BLOB_BYTES || createHash('sha1').update(bytes).digest('hex') !== expectedPayloadHash(id)) {
				missing.push(`${id}:bytes=${bytes.length}`);
			}
		} catch (error) {
			missing.push(`${id}:error=${error?.message ?? error}`);
		}
	}
	return missing;
}

const sharedConfig = (host, level = 'warn') => ({
	analytics: { aggregatePeriod: -1 },
	logging: { colors: false, stdStreams: false, console: true, level },
	replication: { securePort: host + ':9933' },
});

suite('Copy tail re-delivery keeps the blob the walk copied (#936)', { timeout: 600000 }, (ctx) => {
	before(async () => {
		ctx.faultDir = await mkdtemp(join(tmpdir(), 'harper-copy-tail-'));
		const releaseFile = join(ctx.faultDir, 'release-held-fill');
		const nodeA = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		const nodeB = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		await startHarper(nodeA, {
			config: sharedConfig(nodeA.harper.hostname),
			env: { HARPER_NO_FLUSH_ON_EXIT: true },
		});
		await setupHarperWithFixture(nodeB, join(import.meta.dirname, 'fixture-large-location-image'), {
			config: {
				...sharedConfig(nodeB.harper.hostname, 'trace'),
				threads: workerFaultInjectorThreads({ count: 1 }),
			},
			env: {
				HARPER_NO_FLUSH_ON_EXIT: true,
				HARPER_TEST_BLOB_FAULT_DIR: ctx.faultDir,
				HARPER_TEST_BLOB_FAIL_SAVES: FAIL_SAVES.join(','),
				HARPER_TEST_BLOB_SLOW_MS: String(BLOB_SLOW_MS),
			},
		});
		ctx.nodes = [nodeA.harper, nodeB.harper];

		const payload = await targz(join(import.meta.dirname, 'fixture-large-blob-deterministic'));
		await sendOperation(ctx.nodes[0], {
			operation: 'deploy_component',
			project: 'large-blob-deterministic',
			payload,
			restart: false,
		});
		await restartNode(ctx.nodes[0]);
		const [A] = ctx.nodes;
		let lastCountError;
		const seededCount = async (signal) =>
			(
				await sendOperation(
					A,
					{ operation: 'describe_table', table: 'LargeLocation', exact_count: true },
					{ signal }
				).then(
					(body) => {
						lastCountError = undefined;
						return body;
					},
					(error) => {
						lastCountError = error;
						return {};
					}
				)
			).record_count;
		await waitForCondition(
			async (signal) => {
				if (!Number.isInteger(await seededCount(signal))) return false;
				const response = await fetch(A.httpURL + '/', { signal }).catch(() => null);
				const bodyRead = await response?.arrayBuffer().then(
					() => true,
					() => false
				);
				return bodyRead && response.status < 500;
			},
			{
				timeoutMs: 60000,
				description: () =>
					`A's operations and HTTP servers after the deploy restart (last describe_table error: ${lastCountError?.message})`,
			}
		);
		const seed = (id) =>
			fetch(A.httpURL + '/LargeLocation/' + id, { signal: AbortSignal.timeout(120000) })
				.then(async (response) => {
					await response.arrayBuffer();
					ok(response.ok, `seed GET of LargeLocation/${id} failed: HTTP ${response.status}`);
				})
				.catch((error) => {
					throw new Error(`seed GET of LargeLocation/${id} failed`, { cause: error });
				});
		// The held write takes its log key now and commits last.
		const heldSeed = fetch(A.httpURL + '/HeldLocationWrite', {
			signal: AbortSignal.timeout(120000),
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Authorization': 'Basic ' + Buffer.from(`${A.admin.username}:${A.admin.password}`).toString('base64'),
			},
			body: JSON.stringify({ id: HELD_ID, releaseFile }),
		}).then(async (response) => {
			const body = await response.text();
			ok(response.ok, `HeldLocationWrite of ${HELD_ID} failed: HTTP ${response.status} ${body}`);
		});
		await delay(500);
		let count;
		let committed = 0;
		for (let id = 0; id < BLOB_RECORDS; id++) {
			if (id === HELD_ID) continue;
			await seed(id);
			committed++;
			await waitForCondition(async (signal) => (count = await seededCount(signal)) >= committed, {
				timeoutMs: 30000,
				pollMs: 100,
				description: () =>
					`the seed of LargeLocation/${id} to commit (record_count ${count}, last describe_table error: ${lastCountError?.message})`,
			});
		}
		await writeFile(releaseFile, '');
		await heldSeed;
		await waitForCondition(async (signal) => (count = await seededCount(signal)) >= BLOB_RECORDS, {
			timeoutMs: 30000,
			pollMs: 100,
			description: () => `the held seed to commit (record_count ${count})`,
		});
		// The anchor is A's highest committed key; the tail replays what A appended after it.
		const logOrder = await (await fetchWithRetry(A.httpURL + '/LargeLocationLogOrder', { retries: 3 })).json();
		const maxKeyAt = logOrder.reduce((best, entry, index) => (entry[1] > logOrder[best][1] ? index : best), 0);
		const appendedAfterAnchor = logOrder.slice(maxKeyAt + 1).map(([id]) => id);
		console.log(`A's log (id, key) in append order: ${JSON.stringify(logOrder.map(([id, key]) => [id, key]))}`);
		ok(
			appendedAfterAnchor.includes(HELD_ID),
			`A's log appended no entry for record ${HELD_ID} after its highest key, so the copy's tail has nothing to ` +
				`re-deliver: [${appendedAfterAnchor}]`
		);
	});

	after(async () => {
		if (ctx.nodes) {
			await stopNodeProcess(ctx.nodes[0]).catch(() => null);
			await Promise.all(ctx.nodes.map((n) => teardownHarper({ harper: n }).catch(() => null)));
		}
		if (ctx.faultDir) await rm(ctx.faultDir, { recursive: true, force: true });
	});

	test('a tail re-delivery of a copied blob row is skipped, never saved again', async () => {
		const [A, B] = ctx.nodes;
		const aCount = (await sendOperation(A, { operation: 'describe_table', table: 'LargeLocation' })).record_count;
		ok(aCount === BLOB_RECORDS, `seeding failed: A has ${aCount}/${BLOB_RECORDS} records`);

		const tokenResp = await sendOperation(A, {
			operation: 'create_authentication_tokens',
			authorization: A.admin,
		});
		await writeFile(join(ctx.faultDir, 'armed'), '');
		await sendOperation(B, {
			operation: 'add_node',
			rejectUnauthorized: false,
			hostname: A.hostname,
			authorization: 'Bearer ' + tokenResp.operation_token,
		});

		const tailSkipPattern = new RegExp(`copy tail identity-tie skip id ${HELD_ID} `);
		let bCount = 0;
		let bLog = '';
		let missing = [];
		const deadline = Date.now() + 240000;
		while (Date.now() < deadline) {
			bCount =
				(await sendOperation(B, { operation: 'describe_table', table: 'LargeLocation' }).catch(() => ({})))
					.record_count ?? 0;
			bLog = await readLog(B);
			if (
				bCount >= aCount &&
				tailSkipPattern.test(bLog) &&
				(missing = await missingReferencedPayloadIds(B, aCount)).length === 0
			)
				break;
			await delay(2000);
		}
		const faultFiles = await readdir(ctx.faultDir);
		const heldFreshSaves = faultFiles.filter((name) => name.startsWith(`attempt-${HELD_ID}-fresh-`));
		const injected = faultFiles.filter((name) => name.startsWith('failed-'));
		console.log(
			`copy tail test: B records=${bCount}/${aCount} tailSkip=${tailSkipPattern.test(bLog)} ` +
				`heldFreshSaves=[${heldFreshSaves}] injected=[${injected}] missingReferencedPayloadIds=[${missing}]`
		);

		ok(
			tailSkipPattern.test(bLog),
			`B never skipped a tail re-delivery of record ${HELD_ID}: either A's log carried no inversion or the tail applied it`
		);
		ok(
			heldFreshSaves.length === 1 && injected.length === 0,
			`record ${HELD_ID} was saved fresh more than once on B (attempts [${heldFreshSaves}], injected faults [${injected}]): ` +
				'the tail re-delivery minted a new file for a row the walk already copied'
		);
		ok(
			bCount >= aCount && missing.length === 0,
			`copy did not converge: B records=${bCount}/${aCount}, records not serving their payload: [${missing}]`
		);

		await delay(FINALIZE_SETTLE_MS);
		missing = await missingReferencedPayloadIds(B, aCount);
		ok(missing.length === 0, `records stopped serving their payload after the copy finalized: [${missing}]`);
	});
});
