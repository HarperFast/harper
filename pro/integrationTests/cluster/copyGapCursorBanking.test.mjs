/**
 * Copy-cursor banking across repeated transient blob faults (harper-pro#699).
 *
 * Field failure this reproduces: a blob-dense base copy on a link with a sustained transient
 * blob-fault supply (copy-vs-copy PENDING-placeholder collisions, ~39 faults/min) never
 * advances its durable copy cursor. The pre-#699 receiver clamps on a per-connection boolean
 * (`hasBlobGap`), and its pre-gap snapshot is captured only at an instant with ZERO blobs in
 * flight — which a blob-dense copy never reaches — so every blob-gap watchdog reconnect (#683)
 * restarts the copy from the same cursor: bounded, but zero progress, indefinitely.
 *
 * Setup: A seeds file-backed blob records, then B joins (add_node → base copy A→B). B's
 * fault injector (workerFaultInjector.mjs, preloaded on every worker thread, pool workers
 * included) makes every /blobs/ save SLOW (kept in flight across frames — the condition that
 * starves the old snapshot) and fails selected records' saves across both the initial and
 * resumed passes. `replication.blobGapReconnectMs` shortens the #683 watchdog so gap cycles take
 * seconds instead of 15 minutes.
 *
 * Oracles (the resume trail is the discriminating one):
 *  1. Injected blob gaps force repeated reconnect cycles.
 *  2. B's "Resuming interrupted copy … after key K" trail shows ≥2 cycles that never regress, at
 *     least one of them banked past the first record: each cycle banked the prefix walked before
 *     that cycle's first fault. Without per-position banking, no mid-walk cursor is persisted
 *     under these conditions, so reconnects re-request a full copy and this assertion fails.
 *  3. The copy converges: B reaches A's record count and every record's referenced blob payload
 *     is intact (the referenced bytes, not merely bytes somewhere on disk: a failed save whose
 *     re-delivery lands under a fresh fileId leaves the record dangling while the payload exists).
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
	replicationPoolActive,
	restartNode,
	stopNodeProcess,
	waitForCondition,
	workerFaultInjectorThreads,
} from './clusterShared.mjs';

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

const BLOB_RECORDS = 40; // /LargeLocation/{n} on A — each a deterministic ~50 KB file-backed blob
const BLOB_BYTES = 50 * 1024;
// Records 14 and 30 are damaged in the initial pass; the resumed walk's in-place repair of record
// 30 fails after that walk has advanced beyond the first gap. Selected by record, not by save
// ordinal: the copy's post-walk log tail can re-deliver records the walk already copied, which
// an ordinal schedule counts as walk saves.
const FAIL_SAVES = ['14:1', '30:1', '30:repair'];
const INITIAL_DAMAGED_RECORDS = 2;
const BLOB_SLOW_MS = 400; // every save held in flight, so the pre-#699 snapshot instant never occurs
const GAP_RECONNECT_MS = 3000; // #683 watchdog cycle, shortened from the 900s default

// The fixture's blob content is deterministic per record id, so the expected payload hash of every
// record is computable here — each record serving its exact bytes is the integrity oracle. Mirrors
// fixture-large-blob-deterministic/resources.js.
const CHUNK = 1024;
const CHUNKS = 50;
function expectedPayloadHash(id) {
	const seed = Number(id) | 0;
	const hash = createHash('sha1');
	// saveBlob prefixes an 8-byte size header; hash only the payload below via subarray at read time,
	// so generate the raw payload here.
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

const sharedConfig = (host) => ({
	analytics: { aggregatePeriod: -1 },
	logging: { colors: false, console: true, level: 'warn' },
	replication: { securePort: host + ':9933' },
});

suite('Copy-cursor banking across repeated transient blob faults (#699)', { timeout: 600000 }, (ctx) => {
	before(async () => {
		const nodeA = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		const nodeB = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
		await startHarper(nodeA, { config: sharedConfig(nodeA.harper.hostname), env: { HARPER_NO_FLUSH_ON_EXIT: true } });
		ctx.faultDir = await mkdtemp(join(tmpdir(), 'harper-blob-faults-'));
		await setupHarperWithFixture(nodeB, join(import.meta.dirname, 'fixture-large-location-image'), {
			config: {
				...sharedConfig(nodeB.harper.hostname),
				replication: { securePort: nodeB.harper.hostname + ':9933', blobGapReconnectMs: GAP_RECONNECT_MS },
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

		// Seed the blob table on A BEFORE B joins, so the blobs arrive via the base copy, not live
		// replication — the copy path is what #699 is about.
		const payload = await targz(join(import.meta.dirname, 'fixture-large-blob-deterministic'));
		await sendOperation(ctx.nodes[0], {
			operation: 'deploy_component',
			project: 'large-blob-deterministic',
			payload,
			restart: false,
		});
		await restartNode(ctx.nodes[0]);
		// A's log must be appended in record-key order: a transaction created before but committed
		// after a later one is re-delivered by the copy's post-walk tail, which would give a faulted
		// record a second fresh save the schedule above does not account for. A cache-fill GET takes
		// its log key when it starts but answers before its transaction commits, so each commit is
		// awaited; exactly one GET per id, since a repeated GET can start a second fill of the same id.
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
		for (let id = 0; id < BLOB_RECORDS; id++) {
			const response = await fetch(A.httpURL + '/LargeLocation/' + id, { signal: AbortSignal.timeout(30000) })
				.then(async (seedResponse) => {
					await seedResponse.arrayBuffer();
					return seedResponse;
				})
				.catch((error) => {
					throw new Error(`seed GET of LargeLocation/${id} failed`, { cause: error });
				});
			ok(response.ok, `seed GET of LargeLocation/${id} failed: HTTP ${response.status}`);
			let count;
			await waitForCondition(async (signal) => (count = await seededCount(signal)) > id, {
				timeoutMs: 30000,
				pollMs: 100,
				description: () =>
					`the seed of LargeLocation/${id} to commit (record_count ${count}, last describe_table error: ${lastCountError?.message})`,
			});
		}
	});

	after(async () => {
		if (ctx.nodes) {
			await stopNodeProcess(ctx.nodes[0]).catch(() => null);
			await Promise.all(ctx.nodes.map((n) => teardownHarper({ harper: n }).catch(() => null)));
		}
		if (ctx.faultDir) await rm(ctx.faultDir, { recursive: true, force: true });
	});

	test('each gap cycle banks the prefix walked before its first fault, and the copy converges', async () => {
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

		let bCount = 0;
		let bLog = '';
		let resumeKeys = [];
		let inPlaceRepairs = 0;
		let injected = [];
		let missing = [];
		const deadline = Date.now() + 360000;
		while (Date.now() < deadline) {
			bCount =
				(await sendOperation(B, { operation: 'describe_table', table: 'LargeLocation' }).catch(() => ({})))
					.record_count ?? 0;
			bLog = await readLog(B);
			resumeKeys = [...bLog.matchAll(/Resuming interrupted copy of database data .* after key (\S+)/g)].map((m) =>
				Number(m[1])
			);
			inPlaceRepairs = (bLog.match(/Repaired blob file in place/g) ?? []).length;
			injected = (await readdir(ctx.faultDir)).filter((name) => name.startsWith('failed-'));
			if (
				bCount >= aCount &&
				injected.length >= FAIL_SAVES.length &&
				inPlaceRepairs >= INITIAL_DAMAGED_RECORDS &&
				(missing = await missingReferencedPayloadIds(B, aCount)).length === 0
			)
				break;
			await delay(2000);
		}
		const watchdogFires = (bLog.match(/Blob-gap watchdog/g) ?? []).length;
		const bankedReconnects = (bLog.match(/reconnecting immediately to re-stream/g) ?? []).length;
		console.log(
			`banking test: injected=${injected} watchdogFires=${watchdogFires} bankedReconnects=${bankedReconnects} ` +
				`resumeKeys=[${resumeKeys}] B records=${bCount}/${aCount} missingReferencedPayloadIds=[${missing}] ` +
				`inPlaceRepairs=${inPlaceRepairs}`
		);

		ok(
			injected.length === FAIL_SAVES.length,
			`fault schedule did not fully materialize (${injected.length}/${FAIL_SAVES.length} injected failures: [${injected}])`
		);
		const receivingThreadType = replicationPoolActive() ? 'replication' : 'http';
		ok(
			injected.every((name) => name.endsWith('-' + receivingThreadType)),
			`every fault must land on a ${receivingThreadType} worker, which owns the receiving socket on this leg: [${injected}]`
		);
		// A banked cycle reconnects immediately after its final barrier persist; the watchdog only
		// paces cycles that banked nothing. Either signal proves gap cycles occurred.
		ok(
			watchdogFires + bankedReconnects >= 1,
			`no gap cycle occurred (watchdog=${watchdogFires}, bankedReconnects=${bankedReconnects}) — test exercised nothing`
		);
		ok(
			resumeKeys.length >= 2,
			`fewer than 2 cursor-based copy resumes (${resumeKeys.length}) — cycles are not banking progress`
		);
		ok(
			resumeKeys.every((key) => Number.isFinite(key)),
			`a copy resume logged an unparseable cursor key: [${resumeKeys}]`
		);
		ok(
			resumeKeys.some((key) => key > 0),
			`no cycle banked past the first record: [${resumeKeys}] — the copy is re-walking from the start`
		);
		for (let i = 1; i < resumeKeys.length; i++) {
			ok(
				resumeKeys[i] >= resumeKeys[i - 1],
				`resume cursor regressed across cycles: [${resumeKeys}] — banked progress was lost`
			);
		}
		ok(
			bCount >= aCount && missing.length === 0,
			`copy did not converge under the scheduled fault supply: B records=${bCount}/${aCount}, ` +
				`records missing their blob payload: [${missing}] (final banked cursor: ${resumeKeys.at(-1)})`
		);
		// The dangling-reference heal (#699's data-loss half): at least one committed record whose blob
		// save failed must have had its re-delivered bytes streamed INTO its existing fileId. Without
		// the repair, that record's reference stays dangling and the payload oracle above fails once
		// the orphan sweep runs — this assertion makes the repair path's engagement explicit.
		ok(
			inPlaceRepairs >= INITIAL_DAMAGED_RECORDS,
			`only ${inPlaceRepairs}/${INITIAL_DAMAGED_RECORDS} initially damaged records were repaired in place`
		);
	});
});
