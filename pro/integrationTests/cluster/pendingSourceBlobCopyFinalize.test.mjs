/**
 * A base copy must finalize when a record it delivers references a blob that is only a PENDING
 * placeholder on the source (harper#5527). The receiver leaves the blob-gap watchdog at its production
 * default (blobTimeout, 900s), so the only thing that reconnects a copy held on the blob is the
 * copy-finalization watchdog: the field shape.
 *
 * Suite 1, the placeholder is on a relay: S received O's record but holds its blob as a placeholder,
 * and O is down. B copies from S and also knows O. S reports the blob as never received, and B, which
 * is owed O's records by its own route to O, skips it once and finishes its copy from S. Unfixed, S
 * answers 503 for good and B's copy never finalizes.
 *
 * Suite 3, the relay's placeholder belongs to a record with two blobs: no later delivery from O would
 * repair it in place, so B holds it as before and records the hole when the budget is spent.
 *
 * Suite 2, the placeholder is on the record's origin, the only route that carries it: the receiver
 * holds, as before, and the harper-pro#432 budget exhausts on the copy-finalize reconnect path at the
 * configured cycle count.
 */

import { suite, test, before, after } from 'node:test';
import { ok, equal } from 'node:assert';
import { cp, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as netConnect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { startHarper, teardownHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import { sendOperation, fetchWithRetry, readLog, waitForCondition } from './clusterShared.mjs';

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

const SEED_RECORDS = 6;
const COPY_FINALIZE_TIMEOUT_MS = 4000;
const ESCALATION_CYCLES = 3;
const SOURCE_FIXTURES = ['fixture-blob-pending-source', 'fixture-large-blob-authoritative'];
const RECEIVER_FIXTURES = ['fixture-large-blob-authoritative'];

async function waitForPort(host, port, timeoutMs = 30000) {
	return waitForCondition(
		() =>
			new Promise((resolve) => {
				const socket = netConnect({ host, port }, () => {
					socket.destroy();
					resolve(true);
				});
				socket.on('error', () => resolve(false));
				socket.setTimeout(1000, () => {
					socket.destroy();
					resolve(false);
				});
			}),
		{ timeoutMs, pollMs: 250, description: `${host}:${port} to accept connections` }
	);
}

const count = (log, pattern) => (log.match(pattern) ?? []).length;
const FINALIZE_WATCHDOG_FIRE = /Copy-finalization watchdog/g;
const BLOB_GAP_WATCHDOG_FIRE = /Blob-gap watchdog/g;
const NEVER_RECEIVED = 'Blob pending replication with no receive in flight at the source';
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function startWithComponents(ctx, hostname, fixtures, options) {
	const dataRootDir = await mkdtemp(
		join(process.env.HARPER_INTEGRATION_TEST_INSTALL_PARENT_DIR || tmpdir(), 'harper-integration-test-')
	);
	for (const fixture of fixtures) {
		await cp(join(import.meta.dirname, fixture), join(dataRootDir, 'components', fixture), {
			recursive: true,
			dereference: true,
		});
	}
	const node = { name: ctx.name, harper: { dataRootDir, hostname } };
	await startHarper(node, options);
	return node.harper;
}

const sharedConfig = (host) => ({
	analytics: { aggregatePeriod: -1 },
	logging: { colors: false, console: true, level: 'warn' },
	replication: { securePort: host + ':9933' },
});

const recordCount = (node, signal) =>
	sendOperation(node, { operation: 'describe_table', table: 'AuthLocation' }, { signal })
		.then((r) => r.record_count ?? 0)
		.catch(() => 0);

async function seed(node, ids, endpoint = 'SeedAuthLocation') {
	for (const id of ids) {
		const response = await fetchWithRetry(node.httpURL + '/' + endpoint + '/' + id);
		ok(response.ok, `seeding record ${id} failed: HTTP ${response.status}`);
	}
}

const holdsRecords = (node, expected) =>
	waitForCondition((signal) => recordCount(node, signal).then((n) => n >= expected), {
		timeoutMs: 60000,
		description: `${node.hostname} to hold ${expected} records`,
	});

async function stampedPlaceholder(node) {
	const log = await waitForCondition(
		async () => {
			const log = await readLog(node);
			return log.includes('[blob-pending-source] stamped ') ? log : false;
		},
		{ timeoutMs: 30000, description: `the pending-source injector to stamp a blob on ${node.hostname}` }
	);
	equal(count(log, /\[blob-pending-source\] stamped /g), 1, 'expected exactly one stamped blob');
}

async function addNode(node, source, options) {
	const tokenResp = await sendOperation(source, {
		operation: 'create_authentication_tokens',
		authorization: source.admin,
	});
	await sendOperation(node, {
		operation: 'add_node',
		rejectUnauthorized: false,
		hostname: source.hostname,
		authorization: 'Bearer ' + tokenResp.operation_token,
		...options,
	});
}

const teardown = (ctx) => async () => {
	if (!ctx.nodes) return;
	await Promise.all(ctx.nodes.map((n) => teardownHarper({ harper: n }).catch(() => null)));
};

const placeholderOptions = (host) => ({
	config: sharedConfig(host),
	env: {
		HARPER_NO_FLUSH_ON_EXIT: true,
		HARPER_TEST_BLOB_PENDING_MODULUS: '1',
		HARPER_TEST_BLOB_PENDING_COUNT: '1',
	},
});

const receiverOptions = (host, replication) => ({
	config: { ...sharedConfig(host), replication: { securePort: host + ':9933', ...replication } },
	env: {
		HARPER_NO_FLUSH_ON_EXIT: true,
		HARPER_TEST_COPY_FINALIZE_TIMEOUT_MS: String(COPY_FINALIZE_TIMEOUT_MS),
	},
});

// O (origin), S (relay holding one of O's blobs as a placeholder) and B, which is to copy from S.
const relayCluster = (ctx, receiverReplication) => async () => {
	const hostO = await getNextAvailableLoopbackAddress();
	const hostS = await getNextAvailableLoopbackAddress();
	const hostB = await getNextAvailableLoopbackAddress();
	// tracked as each starts, so a later start that fails still tears the earlier ones down
	ctx.nodes = [];
	ctx.nodes.push(await startWithComponents(ctx, hostO, RECEIVER_FIXTURES, { config: sharedConfig(hostO) }));
	// the injector stamps the first blob S writes, which is one it receives from O
	ctx.nodes.push(await startWithComponents(ctx, hostS, SOURCE_FIXTURES, placeholderOptions(hostS)));
	ctx.nodes.push(await startWithComponents(ctx, hostB, RECEIVER_FIXTURES, receiverOptions(hostB, receiverReplication)));
};

// Long enough for a copy still held to fire its finalization watchdog again (up to 2x the threshold).
async function copyIsNoLongerHeld(node) {
	const firesBefore = count(await readLog(node), FINALIZE_WATCHDOG_FIRE);
	await delay(COPY_FINALIZE_TIMEOUT_MS * 3);
	const log = await readLog(node);
	equal(count(log, FINALIZE_WATCHDOG_FIRE), firesBefore, 'the copy is still held open');
	return log;
}

// Seeds O, lets S receive it and stamp one blob, takes O down, then has B copy from S. With `cutoff`, B first
// joins O from a start_time after the seed, so that route never delivers the seeded rows.
async function copyFromRelayWithOriginDown(ctx, { seedEndpoint, cutoff } = {}) {
	const [O, S, B] = ctx.nodes;
	const ids = Array.from({ length: SEED_RECORDS }, (_, id) => id);
	await seed(O, ids, seedEndpoint);
	await holdsRecords(O, SEED_RECORDS);
	ok(await waitForPort(O.hostname, 9933), `O never listened on ${O.hostname}:9933`);
	await addNode(S, O);
	await holdsRecords(S, SEED_RECORDS);
	await stampedPlaceholder(S);
	if (cutoff) await addNode(B, O, { start_time: new Date().toISOString() });

	// Nothing can now complete S's placeholder, and no node B can reach holds the blob.
	await teardownHarper({ harper: O });
	ctx.nodes = [S, B];
	ok(await waitForPort(S.hostname, 9933), `S never listened on ${S.hostname}:9933`);
	await addNode(B, S);
	return { O, S, B };
}

suite("A relay's PENDING placeholder does not hold a base copy (#5527)", { timeout: 300000 }, (ctx) => {
	before(relayCluster(ctx));

	after(teardown(ctx));

	test('the copy from the relay finalizes past the placeholder, and later writes replicate', async () => {
		const { S, B } = await copyFromRelayWithOriginDown(ctx);

		const skipped = new RegExp(
			`Blob \\S+ for record \\S+ is unrecoverable at source ${escapeRegExp(S.hostname)} [^\\n]*${escapeRegExp(NEVER_RECEIVED)}`,
			'g'
		);
		await waitForCondition(async () => skipped.test(await readLog(B)), {
			timeoutMs: 90000,
			description: () => "B to skip S's placeholder as never received (unfixed code holds the copy on it)",
		});
		await holdsRecords(B, SEED_RECORDS);

		// The copy left copy mode: a record written on S afterwards replicates.
		await seed(S, [100]);
		await holdsRecords(B, SEED_RECORDS + 1);

		const bLog = await copyIsNoLongerHeld(B);
		equal(count(bLog, skipped), 1, 'the skip must be logged exactly once');
		ok(!bLog.includes('stayed transiently unavailable'), 'the skip waited for the escalation budget');
		// a skip on a route that does not carry the origin is no lost write: nothing permanent is recorded
		ok(!bLog.includes('has a replication hole'), 'the skip recorded a replication hole');
	});
});

for (const [heldCase, copyOptions] of [
	['for a two-blob record', { seedEndpoint: 'SeedTwoBlobAuthLocation' }],
	["for a row below the origin route's start_time", { cutoff: true }],
]) {
	suite(`A relay's placeholder ${heldCase} is held, then recorded as a hole (#5527)`, { timeout: 300000 }, (ctx) => {
		// Cycles only, so the count asserted below is exact.
		before(relayCluster(ctx, { blobGapEscalationCycles: ESCALATION_CYCLES, blobGapEscalationMs: 0 }));

		after(teardown(ctx));

		test('the copy holds the blob for the budget, records the hole, and then finalizes', async () => {
			const { O, S, B } = await copyFromRelayWithOriginDown(ctx, copyOptions);

			const escalation = await waitForCondition(
				async () =>
					(await readLog(B)).match(
						/stayed transiently unavailable at source .*blob-gap escalation budget exhausted after (\d+) reconnect cycle/
					) ?? false,
				{ timeoutMs: 180000, description: 'B to spend the budget on the held record (a skip would never get here)' }
			);
			equal(Number(escalation[1]), ESCALATION_CYCLES, `escalated after ${escalation[1]} cycles`);
			const bLog = await readLog(B);
			ok(
				new RegExp(
					`Blob save failed for \\S+ from ${escapeRegExp(S.hostname)} [^\\n]*${escapeRegExp(NEVER_RECEIVED)}`
				).test(bLog),
				'B should have held the never-received answer as a transient gap'
			);
			ok(!bLog.includes('is unrecoverable at source'), 'B skipped a blob no later delivery could repair in place');
			ok(
				new RegExp(
					`AuthLocation from ${escapeRegExp(O.hostname)} has a replication hole on this node \\(blob its source could not send\\)`
				).test(bLog),
				'B recorded no replication hole for the blob it gave up on'
			);

			// The copy finalizes once the delivery is given up: a later record replicates.
			await holdsRecords(B, SEED_RECORDS);
			await seed(S, [100]);
			await holdsRecords(B, SEED_RECORDS + 1);
			await copyIsNoLongerHeld(B);
		});
	});
}

suite("A PENDING placeholder on the record's origin is held, within the budget (#5527)", { timeout: 300000 }, (ctx) => {
	before(async () => {
		const hostA = await getNextAvailableLoopbackAddress();
		const hostB = await getNextAvailableLoopbackAddress();
		ctx.nodes = [];
		ctx.nodes.push(await startWithComponents(ctx, hostA, SOURCE_FIXTURES, placeholderOptions(hostA)));
		// Cycles only, so the count asserted below is exact.
		ctx.nodes.push(
			await startWithComponents(
				ctx,
				hostB,
				RECEIVER_FIXTURES,
				receiverOptions(hostB, { blobGapEscalationCycles: ESCALATION_CYCLES, blobGapEscalationMs: 0 })
			)
		);
	});

	after(teardown(ctx));

	test('the copy is held as a transient gap and the budget exhausts on copy-finalize reconnects', async () => {
		const [A, B] = ctx.nodes;
		await seed(
			A,
			Array.from({ length: SEED_RECORDS }, (_, id) => id)
		);
		await holdsRecords(A, SEED_RECORDS);
		await stampedPlaceholder(A);
		ok(await waitForPort(A.hostname, 9933), `A never listened on ${A.hostname}:9933`);
		await addNode(B, A);

		const escalation = await waitForCondition(
			async () =>
				(await readLog(B)).match(
					/stayed transiently unavailable at source .*blob-gap escalation budget exhausted after (\d+) reconnect cycle/
				) ?? false,
			{ timeoutMs: 180000, description: 'B to escalate the held delivery on the copy-finalize reconnect path' }
		);
		equal(Number(escalation[1]), ESCALATION_CYCLES, `escalated after ${escalation[1]} cycles`);
		const bLog = await readLog(B);
		ok(
			new RegExp(
				`Blob save failed for \\S+ from ${escapeRegExp(A.hostname)} [^\\n]*${escapeRegExp(NEVER_RECEIVED)}`
			).test(bLog),
			'B should have held the never-received answer as a transient gap'
		);
		ok(!bLog.includes('is unrecoverable at source'), 'B skipped a blob only its origin could have sent');
		const finalizeFires = count(bLog, FINALIZE_WATCHDOG_FIRE);
		ok(
			finalizeFires >= ESCALATION_CYCLES - 1,
			`expected ${ESCALATION_CYCLES - 1} copy-finalization reconnects before the escalation, saw ${finalizeFires}`
		);
		equal(
			count(bLog, BLOB_GAP_WATCHDOG_FIRE),
			0,
			'the blob-gap watchdog drove a reconnect; this test is for the other one'
		);

		// The copy finalizes once the delivery is skipped: a later record replicates.
		await holdsRecords(B, SEED_RECORDS);
		await seed(A, [100]);
		await holdsRecords(B, SEED_RECORDS + 1);
		await copyIsNoLongerHeld(B);
	});
});
