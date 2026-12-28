/**
 * A base copy's post-walk tail must not save again a blob row the walk already copied (harper-pro#936).
 *
 * A writes one record in a transaction held open while other records commit, so A's log appends that lower-keyed
 * entry after its highest key and the copy's tail delivers it. The first suite commits it before the copy, so the
 * tail re-delivers a row the walk copied; the second commits a newer version of an existing row after the copy has
 * finished, so its failed save sits below the resume cursor and the next reconnect must re-send it.
 */

import { suite, test, before, after } from 'node:test';
import { ok, strictEqual } from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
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

const BLOB_RECORDS = 24; // /LargeLocation/{n} on A — each a deterministic ~50 KB file-backed blob
const BLOB_BYTES = 50 * 1024;
// Walked near the end, so its walk save is still in flight when the tail re-delivers it.
const HELD_ID = BLOB_RECORDS - 2;
// written after the copy with HELD_ID's stored blob, so its frame carries the tied record's file id
const SHARED_ID = 1000;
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
			const response = await fetchWithRetry(node.httpURL + '/LargeLocationImage/' + id, {
				retries: 3,
				signal: AbortSignal.timeout(30000),
			});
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

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';

/** A with the deterministic blob source, B with the image reader and the blob fault injector. */
async function startPair(ctx, { failSaves, slowMs, gapReconnectMs, blobRetentionA, holdFailures }) {
	ctx.faultDir = await mkdtemp(join(tmpdir(), 'harper-copy-tail-'));
	const nodeA = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
	const nodeB = { name: ctx.name, harper: { hostname: await getNextAvailableLoopbackAddress() } };
	// listed as each node starts, so the teardown reaches the first when the second fails to
	ctx.nodes = [];
	await startHarper(nodeA, {
		config: {
			...sharedConfig(nodeA.harper.hostname),
			...(blobRetentionA && { storage: { blobRetention: blobRetentionA } }),
		},
		env: { HARPER_NO_FLUSH_ON_EXIT: true },
	});
	ctx.nodes.push(nodeA.harper);
	await setupHarperWithFixture(nodeB, join(import.meta.dirname, 'fixture-large-location-image'), {
		config: {
			...sharedConfig(nodeB.harper.hostname, 'trace'),
			...(gapReconnectMs && {
				replication: { securePort: nodeB.harper.hostname + ':9933', blobGapReconnectMs: gapReconnectMs },
			}),
			threads: workerFaultInjectorThreads({ count: 1 }),
		},
		env: {
			HARPER_NO_FLUSH_ON_EXIT: true,
			HARPER_TEST_BLOB_FAULT_DIR: ctx.faultDir,
			HARPER_TEST_BLOB_FAIL_SAVES: failSaves.join(','),
			HARPER_TEST_BLOB_SLOW_MS: String(slowMs),
			HARPER_TEST_BLOB_HOLD_FAILURES: holdFailures ? '1' : '',
		},
	});
	ctx.nodes.push(nodeB.harper);
	const payload = await targz(join(import.meta.dirname, 'fixture-large-blob-deterministic'));
	await sendOperation(ctx.nodes[0], {
		operation: 'deploy_component',
		project: 'large-blob-deterministic',
		payload,
		restart: false,
	});
	await restartNode(ctx.nodes[0]);
	const A = ctx.nodes[0];
	await waitForCondition(
		async (signal) => {
			if (!Number.isInteger(await recordCount(A, signal))) return false;
			const response = await fetch(A.httpURL + '/', { signal }).catch(() => null);
			const bodyRead = await response?.arrayBuffer().then(
				() => true,
				() => false
			);
			return bodyRead && response.status < 500;
		},
		{ timeoutMs: 60000, description: () => "A's operations and HTTP servers after the deploy restart" }
	);
}

async function stopPair(ctx) {
	if (ctx.nodes?.length) {
		await stopNodeProcess(ctx.nodes[0]).catch(() => null);
		await Promise.all(ctx.nodes.map((n) => teardownHarper({ harper: n }).catch(() => null)));
	}
	if (ctx.faultDir) await rm(ctx.faultDir, { recursive: true, force: true });
}

const recordCount = async (node, signal) =>
	(
		await sendOperation(
			node,
			{ operation: 'describe_table', table: 'LargeLocation', exact_count: true },
			{ signal }
		).catch(() => ({}))
	).record_count;

/** Seeds one record through the source and waits for its commit, so the seeds append in key order. */
async function seedCommitted(A, id, expectedCount) {
	const response = await fetch(A.httpURL + '/LargeLocation/' + id, { signal: AbortSignal.timeout(120000) });
	await response.arrayBuffer();
	ok(response.ok, `seed GET of LargeLocation/${id} failed: HTTP ${response.status}`);
	let count;
	await waitForCondition(async (signal) => (count = await recordCount(A, signal)) >= expectedCount, {
		timeoutMs: 30000,
		pollMs: 100,
		description: () => `the seed of LargeLocation/${id} to commit (record_count ${count})`,
	});
}

/** Starts a write of `id` whose transaction stays open until `release()`; resolves once the write is staged. */
async function holdWrite(ctx, A, id, table = 'LargeLocation') {
	const stagedFile = join(ctx.faultDir, `held-${table}-${id}-staged`);
	const releaseFile = join(ctx.faultDir, `held-${table}-${id}-release`);
	const done = fetch(A.httpURL + '/HeldLocationWrite', {
		signal: AbortSignal.timeout(300000),
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Authorization': 'Basic ' + Buffer.from(`${A.admin.username}:${A.admin.password}`).toString('base64'),
		},
		body: JSON.stringify({ table, id, stagedFile, releaseFile }),
	}).then(async (response) => {
		const body = await response.text();
		ok(response.ok, `HeldLocationWrite of ${id} failed: HTTP ${response.status} ${body}`);
	});
	await waitForCondition(async () => existsSync(stagedFile), {
		timeoutMs: 30000,
		pollMs: 50,
		description: () => `HeldLocationWrite of ${id} to stage its write`,
	});
	return async () => {
		await writeFile(releaseFile, '');
		await done;
	};
}

/** Asserts A's log appended an entry for `id` after its highest key, which is what the copy's tail delivers. */
async function assertAppendedAfterAnchor(A, id, table = 'LargeLocation') {
	const logOrder = await (
		await fetchWithRetry(`${A.httpURL}/LargeLocationLogOrder?table=${table}`, {
			retries: 3,
			signal: AbortSignal.timeout(30000),
		})
	).json();
	const maxKeyAt = logOrder.reduce((best, entry, index) => (entry[1] > logOrder[best][1] ? index : best), 0);
	const appendedAfterAnchor = logOrder.slice(maxKeyAt + 1).map(([recordId]) => recordId);
	ok(
		appendedAfterAnchor.some((recordId) => JSON.stringify(recordId) === JSON.stringify(id)),
		`A's log appended no entry for record ${id} after its highest key: [${JSON.stringify(logOrder)}]`
	);
}

const basicAuth = (node) => 'Basic ' + Buffer.from(`${node.admin.username}:${node.admin.password}`).toString('base64');

/** POSTs to a fixture resource that stages a write and holds its transaction open until `release()`. */
async function holdRequest(ctx, A, resource, body) {
	const stagedFile = join(ctx.faultDir, `${resource}-${body.id}-staged`);
	const releaseFile = join(ctx.faultDir, `${resource}-${body.id}-release`);
	const done = fetch(`${A.httpURL}/${resource}`, {
		signal: AbortSignal.timeout(300000),
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'Authorization': basicAuth(A) },
		body: JSON.stringify({ ...body, stagedFile, releaseFile }),
	}).then(async (response) => {
		const text = await response.text();
		ok(response.ok, `${resource} of ${body.id} failed: HTTP ${response.status} ${text}`);
		return JSON.parse(text);
	});
	done.catch(() => {}); // observed by whoever awaits `done`
	await waitForCondition(async () => existsSync(stagedFile), {
		timeoutMs: 30000,
		pollMs: 50,
		description: () => `${resource} of ${body.id} to stage its write`,
	});
	return { done, release: () => writeFile(releaseFile, '') };
}

async function imageHash(node, id, signal) {
	const response = await fetch(`${node.httpURL}/LargeLocationImage/${id}`, { signal }).catch(() => null);
	const bytes = await response?.arrayBuffer().catch(() => null);
	return response?.ok && bytes?.byteLength === BLOB_BYTES
		? createHash('sha1').update(Buffer.from(bytes)).digest('hex')
		: undefined;
}

/** The hash of `id`'s image once a whole blob can be read. */
async function settledImageHash(node, id) {
	let hash;
	await waitForCondition(async (signal) => (hash = await imageHash(node, id, signal)) !== undefined, {
		timeoutMs: 30000,
		pollMs: 200,
		description: () => `record ${id}'s image to be readable`,
	});
	return hash;
}

async function waitForName(node, id, name) {
	await waitForCondition(
		async (signal) =>
			(
				await sendOperation(
					node,
					{ operation: 'search_by_id', table: 'LargeLocation', ids: [id], get_attributes: ['name'] },
					{ signal }
				).catch(() => [])
			)[0]?.name === name,
		{ timeoutMs: 60000, pollMs: 200, description: () => `record ${id} to be named ${name}` }
	);
}

async function addB(ctx) {
	const [A, B] = ctx.nodes;
	const tokenResp = await sendOperation(A, { operation: 'create_authentication_tokens', authorization: A.admin });
	await writeFile(join(ctx.faultDir, 'armed'), '');
	await sendOperation(B, {
		operation: 'add_node',
		rejectUnauthorized: false,
		hostname: A.hostname,
		authorization: 'Bearer ' + tokenResp.operation_token,
	});
}

// A tail entry can tie with the copied row and still hold a different blob: a publication stamps its version on the
// row it names, and every write of one transaction shares a version.
const PUBLISH_SOURCE_ID = 5; // the publication to HELD_ID carries this record's stored image
const REWRITE_ID = 10;
const OTHER_IMAGE = 500;

suite(
	'a copy tail entry that ties with the copied row but holds another blob',
	{ timeout: 600000, skip: isLMDB },
	(ctx) => {
		let restoreRewrite;
		before(async () => {
			// the restored file must outlive the copy on A
			await startPair(ctx, { failSaves: [], slowMs: BLOB_SLOW_MS, blobRetentionA: 600000 });
			const A = ctx.nodes[0];
			let committed = 0;
			for (let id = 0; id <= HELD_ID; id++) await seedCommitted(A, id, ++committed);
			const publish = await holdRequest(ctx, A, 'HeldLocationPublish', { id: HELD_ID, from: PUBLISH_SOURCE_ID });
			const restoreFile = join(ctx.faultDir, 'rewrite-restore');
			const rewrite = await holdRequest(ctx, A, 'HeldLocationRewrite', {
				id: REWRITE_ID,
				otherImage: OTHER_IMAGE,
				restoreFile,
			});
			for (let id = HELD_ID + 1; id < BLOB_RECORDS; id++) await seedCommitted(A, id, ++committed);
			await publish.release();
			await publish.done;
			await rewrite.release();
			restoreRewrite = async () => {
				await writeFile(restoreFile, '');
				return rewrite.done;
			};
			await waitForCondition(
				() =>
					assertAppendedAfterAnchor(A, REWRITE_ID).then(
						() => true,
						() => false
					),
				{ timeoutMs: 30000, pollMs: 100, description: () => "A's two-write transaction to commit" }
			);
			await assertAppendedAfterAnchor(A, HELD_ID);
			await addB(ctx);
			const B = ctx.nodes[1];
			await waitForCondition(
				async (signal) => {
					if ((await recordCount(B, signal)) < BLOB_RECORDS) return false;
					for (let id = 0; id < BLOB_RECORDS; id++) {
						const own = id === REWRITE_ID ? OTHER_IMAGE : id;
						if ((await imageHash(B, id, signal)) !== expectedPayloadHash(own)) return false;
					}
					return true;
				},
				{ timeoutMs: 240000, pollMs: 2000, description: () => "B to hold every record's bytes" }
			);
			await delay(FINALIZE_SETTLE_MS);
		});
		after(() => stopPair(ctx));

		test('B receives a publication, and a later write of its source record keeps that record its bytes', async () => {
			const [A, B] = ctx.nodes;
			const types = await (
				await fetchWithRetry(B.httpURL + '/LocationLogTypes', { retries: 3, signal: AbortSignal.timeout(30000) })
			).json();
			strictEqual(
				types.filter(([id, type]) => id === HELD_ID && type === 'message').length,
				1,
				`B must log the publication to ${HELD_ID}`
			);
			const response = await fetch(A.httpURL + '/ShareLocationImage', {
				signal: AbortSignal.timeout(60000),
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Authorization': basicAuth(A),
				},
				body: JSON.stringify({ from: PUBLISH_SOURCE_ID, to: PUBLISH_SOURCE_ID, name: 'rewritten' }),
			});
			ok(response.ok, `rewrite of ${PUBLISH_SOURCE_ID} failed: HTTP ${response.status}`);
			await waitForName(B, PUBLISH_SOURCE_ID, 'rewritten');
			strictEqual(await settledImageHash(B, PUBLISH_SOURCE_ID), expectedPayloadHash(PUBLISH_SOURCE_ID));
		});

		test('B keeps the bytes of a first write restored after a second write in its transaction', async () => {
			const B = ctx.nodes[1];
			const restored = await restoreRewrite();
			strictEqual(restored.hash, expectedPayloadHash(REWRITE_ID), 'on the source');
			await waitForName(B, REWRITE_ID, 'restored');
			strictEqual(await settledImageHash(B, REWRITE_ID), expectedPayloadHash(REWRITE_ID), 'on the joining node');
		});
	}
);

// The inversion needs a RocksDB log, whose keys are fixed when a write is staged.
suite('Copy tail re-delivery keeps the blob the walk copied (#936)', { timeout: 600000, skip: isLMDB }, (ctx) => {
	before(async () => {
		await startPair(ctx, { failSaves: [`${HELD_ID}:2`], slowMs: BLOB_SLOW_MS });
		const A = ctx.nodes[0];
		const release = await holdWrite(ctx, A, HELD_ID);
		let committed = 0;
		for (let id = 0; id < BLOB_RECORDS; id++) if (id !== HELD_ID) await seedCommitted(A, id, ++committed);
		await release();
		await waitForCondition(async (signal) => (await recordCount(A, signal)) >= BLOB_RECORDS, {
			timeoutMs: 30000,
			pollMs: 100,
			description: () => 'the held write to commit',
		});
		await assertAppendedAfterAnchor(A, HELD_ID);
	});

	after(() => stopPair(ctx));

	test('a tail re-delivery of a copied blob row is skipped, never saved again', async () => {
		const [A, B] = ctx.nodes;
		const aCount = (await sendOperation(A, { operation: 'describe_table', table: 'LargeLocation' })).record_count;
		ok(aCount === BLOB_RECORDS, `seeding failed: A has ${aCount}/${BLOB_RECORDS} records`);
		await addB(ctx);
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

	test("a later record sharing the tied record's file gets its own copy on B", async () => {
		const [A, B] = ctx.nodes;
		// the injector keys saves by payload, and this copy carries HELD_ID's bytes
		await rm(join(ctx.faultDir, 'armed'), { force: true });
		const response = await fetch(A.httpURL + '/ShareLocationImage', {
			signal: AbortSignal.timeout(60000),
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Authorization': 'Basic ' + Buffer.from(`${A.admin.username}:${A.admin.password}`).toString('base64'),
			},
			body: JSON.stringify({ from: HELD_ID, to: SHARED_ID }),
		});
		ok(response.ok, `ShareLocationImage on A failed: HTTP ${response.status} ${await response.text()}`);
		let served = '';
		await waitForCondition(
			async (signal) => {
				const image = await fetch(`${B.httpURL}/LargeLocationImage/${SHARED_ID}`, { signal }).catch(() => null);
				if (!image?.ok) return false;
				const bytes = Buffer.from(await image.arrayBuffer());
				served = `${bytes.length} bytes`;
				return createHash('sha1').update(bytes).digest('hex') === expectedPayloadHash(HELD_ID);
			},
			{
				timeoutMs: 60000,
				pollMs: 1000,
				description: () => `B to serve record ${HELD_ID}'s bytes for ${SHARED_ID} (${served})`,
			}
		);
		ok(
			new RegExp(`copy tail alias copied id ${SHARED_ID} `).test(await readLog(B)),
			`B gave record ${SHARED_ID} record ${HELD_ID}'s file instead of its own copy`
		);
	});
});

// The walk's save fails after the tail re-delivery of its row was skipped, so only a reconnect sends the bytes again.
// Both watchdogs that would force one are minutes away.
const HEAL_MS = 30000;
for (const rewritten of [false, true]) {
	suite(
		`A walk save that fails after its tail re-delivery was skipped is received again at once${rewritten ? ', under a later update of the row' : ''}`,
		{ timeout: 600000, skip: isLMDB },
		(ctx) => {
			before(async () => {
				await startPair(ctx, { failSaves: [`${HELD_ID}:1`], slowMs: 0, holdFailures: true });
				const A = ctx.nodes[0];
				let committed = 0;
				for (let id = 0; id < HELD_ID; id++) await seedCommitted(A, id, ++committed);
				const release = await holdWrite(ctx, A, HELD_ID);
				await seedCommitted(A, BLOB_RECORDS - 1, ++committed);
				await release();
				await assertAppendedAfterAnchor(A, HELD_ID);
			});
			after(() => stopPair(ctx));

			test('the row is readable again long before a watchdog reconnects', async () => {
				const [A, B] = ctx.nodes;
				await addB(ctx);
				const skipped = new RegExp(`copy tail identity-tie skip id ${HELD_ID} `);
				await waitForCondition(async () => skipped.test(await readLog(B)), {
					timeoutMs: 120000,
					pollMs: 200,
					description: () => `B to skip the tail re-delivery of ${HELD_ID}`,
				});
				if (rewritten) {
					const response = await fetch(A.httpURL + '/ShareLocationImage', {
						signal: AbortSignal.timeout(60000),
						method: 'POST',
						headers: { 'Content-Type': 'application/json', 'Authorization': basicAuth(A) },
						body: JSON.stringify({ from: HELD_ID, to: HELD_ID, name: 'rewritten' }),
					});
					ok(response.ok, `rewrite of ${HELD_ID} failed: HTTP ${response.status}`);
					await waitForName(B, HELD_ID, 'rewritten');
				}
				// a save that fails while a cursor is still being stored already reconnected (harper-pro#699)
				let cursorWrites = 0;
				await waitForCondition(
					async () => {
						const before = cursorWrites;
						cursorWrites = (await readLog(B)).split('copy cursor advanced').length - 1;
						return cursorWrites > 0 && cursorWrites === before;
					},
					{ timeoutMs: 60000, pollMs: 2000, description: () => `B's copy cursor to settle (${cursorWrites} writes)` }
				);
				await writeFile(join(ctx.faultDir, 'release-failures'), '');
				const failedAt = Date.now();
				await waitForCondition(
					async (signal) => (await imageHash(B, HELD_ID, signal)) === expectedPayloadHash(HELD_ID),
					{ timeoutMs: HEAL_MS, pollMs: 200, description: () => `record ${HELD_ID}'s bytes on B after its save failed` }
				);
				console.log(`copy tail test: row readable ${Date.now() - failedAt} ms after its save failed`);
				ok(
					/A blob save failed after its re-delivery from \S+ was skipped; reconnecting now/.test(await readLog(B)),
					'the row was healed by another reconnect than the one under test'
				);
				const injected = (await readdir(ctx.faultDir)).filter((name) => name.startsWith('failed-'));
				ok(injected.length === 1, `expected exactly the walk's save to fail, got [${injected}]`);
				await waitForCondition(async () => /base copy of data finished from/.test(await readLog(B)), {
					timeoutMs: 60000,
					pollMs: 500,
					description: () => "B's base copy to finish",
				});
			});
		}
	);
}

// A newer write committed after the copy finished, keyed below the anchor: no reconnect re-sends it by key.
const LATE_ID = 10;

suite(
	'A newer write whose save fails after the copy is re-sent, not left dangling (#4894)',
	{ timeout: 600000, skip: isLMDB },
	(ctx) => {
		before(async () => {
			await startPair(ctx, { failSaves: [`${LATE_ID}:2`], slowMs: 0, gapReconnectMs: 3000 });
			const A = ctx.nodes[0];
			for (let id = 0; id < BLOB_RECORDS - 1; id++) await seedCommitted(A, id, id + 1);
		});

		after(() => stopPair(ctx));

		test('the reconnect re-sends the lower-keyed write and records no hole', async () => {
			const [A, B] = ctx.nodes;
			const release = await holdWrite(ctx, A, LATE_ID);
			// keyed above the held write, so the copy's anchor sits above it
			await seedCommitted(A, BLOB_RECORDS - 1, BLOB_RECORDS);
			await addB(ctx);
			let bCount;
			await waitForCondition(async (signal) => (bCount = await recordCount(B, signal)) >= BLOB_RECORDS, {
				timeoutMs: 180000,
				pollMs: 1000,
				description: () => `B to copy every record (record_count ${bCount})`,
			});
			await waitForCondition(async () => /base copy of data finished from/.test(await readLog(B)), {
				timeoutMs: 60000,
				pollMs: 500,
				description: () => "B's base copy to finish",
			});
			await release();
			await assertAppendedAfterAnchor(A, LATE_ID);
			// No floor for A yet, so the gap's reconnect resumes A's log in append order past the last applied
			// entry, which re-sends the failed write although its key is below the cursor.
			await waitForCondition(async () => (await readdir(ctx.faultDir)).some((name) => name.startsWith('failed-')), {
				timeoutMs: 60000,
				pollMs: 500,
				description: () => `the late write's save on B to fail`,
			});
			let missing;
			await waitForCondition(async () => (missing = await missingReferencedPayloadIds(B, BLOB_RECORDS)).length === 0, {
				timeoutMs: 120000,
				pollMs: 2000,
				description: () => `every record to serve its payload on B (missing: ${missing})`,
			});
			const response = await fetch(`${B.httpURL}/RouteHoles?peer=${encodeURIComponent(A.hostname)}`, {
				signal: AbortSignal.timeout(30000),
			});
			ok(response.ok, `RouteHoles on B failed: HTTP ${response.status} ${await response.clone().text()}`);
			const holed = await response.json();
			ok(Array.isArray(holed), `RouteHoles on B returned no list: ${JSON.stringify(holed)}`);
			ok(!holed.includes(A.hostname), `B recorded a hole for A although the reconnect re-sends the write: [${holed}]`);
			ok(
				!/failed below the resume cursor/.test(await readLog(B)),
				'B reported a below-cursor hole for a write its reconnect re-sends'
			);
			const injected = (await readdir(ctx.faultDir)).filter((name) => name.startsWith('failed-'));
			ok(injected.length === 1, `expected exactly the late write's save to fail, got [${injected}]`);
		});
	}
);

// A composite primary key decodes to a fresh array per frame, so a stored blob re-encoded under it (an in-place
// repair, or a borrowed alias) must pass the owning-record check by key value (#5261).
const COMPOSITE_HELD = ['c', HELD_ID];

suite('Copy tail re-delivery on a composite-key blob table (#5261)', { timeout: 600000, skip: isLMDB }, (ctx) => {
	before(async () => {
		// the walk's save of the held record fails, so its tail re-delivery repairs the stored blob in place
		await startPair(ctx, { failSaves: [`${HELD_ID}:1`], slowMs: 0 });
		const A = ctx.nodes[0];
		const write = async (id) => {
			const response = await fetch(A.httpURL + '/LocationWrite', {
				signal: AbortSignal.timeout(60000),
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Authorization': 'Basic ' + Buffer.from(`${A.admin.username}:${A.admin.password}`).toString('base64'),
				},
				body: JSON.stringify({ table: 'CompositeLocation', id }),
			});
			ok(response.ok, `LocationWrite of ${id} failed: HTTP ${response.status} ${await response.text()}`);
		};
		const release = await holdWrite(ctx, A, COMPOSITE_HELD, 'CompositeLocation');
		for (let n = 0; n < BLOB_RECORDS; n++) if (n !== HELD_ID) await write(['c', n]);
		await release();
		await assertAppendedAfterAnchor(A, COMPOSITE_HELD, 'CompositeLocation');
	});

	after(() => stopPair(ctx));

	test('a damaged composite-key row is repaired in place without failing the owning-record check', async () => {
		const [A, B] = ctx.nodes;
		await addB(ctx);
		const count = async (node, signal) =>
			(
				await sendOperation(
					node,
					{ operation: 'describe_table', table: 'CompositeLocation', exact_count: true },
					{ signal }
				).catch(() => ({}))
			).record_count;
		const aCount = await count(A);
		let bCount;
		await waitForCondition(async (signal) => (bCount = await count(B, signal)) >= aCount, {
			timeoutMs: 180000,
			pollMs: 1000,
			description: () => `B to copy every composite record (${bCount}/${aCount})`,
		});
		let bLog = '';
		await waitForCondition(async () => /Repaired blob file in place/.test((bLog = await readLog(B))), {
			timeoutMs: 120000,
			pollMs: 1000,
			description: () => `B to repair the held composite record's blob in place`,
		});
		ok(!/same blob in two different records/.test(bLog), 'a repaired blob failed its owning-record check on B');
	});
});
