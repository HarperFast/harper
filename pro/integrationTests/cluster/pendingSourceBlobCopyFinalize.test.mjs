/**
 * A base copy must finalize when a record it delivers references a blob that is only a PENDING
 * placeholder on the source (harper#5527). The receiver leaves the blob-gap watchdog at its production
 * default (blobTimeout, 900s), so the only thing that reconnects a copy held on the blob is the
 * copy-finalization watchdog: the field shape.
 *
 * Suite 1, a placeholder no receive on the source is completing: the source reports it as never
 * received, the receiver skips it once with a recorded hole, keeps no file of its own for it, the
 * watchdog never fires, and a later write replicates.
 *
 * Suite 2, a placeholder with a receive in flight that never ends (the fixture holds core's
 * receive-in-flight registration on the source's file, a 503-forever source): the receiver holds, and
 * the harper-pro#432 budget exhausts on the copy-finalize reconnect path at the configured cycle count.
 */

import { suite, test, before, after } from 'node:test';
import { ok, equal } from 'node:assert';
import { cp, mkdtemp, open, readdir } from 'node:fs/promises';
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
const UNRECOVERABLE_SKIP = /is unrecoverable at source/g;
const TRANSIENT_HOLD = /Blob save failed for/g;
const NEVER_RECEIVED = 'Blob pending replication with no receive in flight at the source';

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

// Every blob file under `dir` whose header type is core's PENDING_TYPE (0x00fe).
async function pendingPlaceholders(dir) {
	const found = [];
	for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const path = join(entry.parentPath, entry.name);
		const file = await open(path, 'r').catch(() => null);
		if (!file) continue;
		try {
			const { bytesRead, buffer } = await file.read(Buffer.alloc(2), 0, 2, 0);
			if (bytesRead === 2 && buffer.readUInt16BE(0) === 0xfe) found.push(path);
		} finally {
			await file.close();
		}
	}
	return found;
}

async function seedSourceWithOnePlaceholder(A) {
	for (let id = 0; id < SEED_RECORDS; id++) {
		const response = await fetchWithRetry(A.httpURL + '/SeedAuthLocation/' + id);
		ok(response.ok, `seeding record ${id} failed: HTTP ${response.status}`);
	}
	await waitForCondition((signal) => recordCount(A, signal).then((n) => n >= SEED_RECORDS), {
		timeoutMs: 30000,
		description: `A to hold ${SEED_RECORDS} seeded records`,
	});
	const stampedLog = await waitForCondition(
		async () => {
			const log = await readLog(A);
			return log.includes('[blob-pending-source] stamped ') ? log : false;
		},
		{ timeoutMs: 30000, description: 'the pending-source injector to stamp a blob on A' }
	);
	equal(count(stampedLog, /\[blob-pending-source\] stamped /g), 1, 'expected exactly one stamped source blob');
	ok(await waitForPort(A.hostname, 9933), `A never listened on ${A.hostname}:9933`);
	return stampedLog;
}

async function addNode(node, source) {
	const tokenResp = await sendOperation(source, {
		operation: 'create_authentication_tokens',
		authorization: source.admin,
	});
	await sendOperation(node, {
		operation: 'add_node',
		rejectUnauthorized: false,
		hostname: source.hostname,
		authorization: 'Bearer ' + tokenResp.operation_token,
	});
}

const teardown = (ctx) => async () => {
	if (!ctx.nodes) return;
	await Promise.all(ctx.nodes.map((n) => teardownHarper({ harper: n }).catch(() => null)));
};

const sourceOptions = (host, env) => ({
	config: sharedConfig(host),
	env: {
		HARPER_NO_FLUSH_ON_EXIT: true,
		HARPER_TEST_BLOB_PENDING_MODULUS: '1',
		HARPER_TEST_BLOB_PENDING_COUNT: '1',
		...env,
	},
});

const receiverOptions = (host, replication) => ({
	config: { ...sharedConfig(host), replication: { securePort: host + ':9933', ...replication } },
	env: {
		HARPER_NO_FLUSH_ON_EXIT: true,
		HARPER_TEST_COPY_FINALIZE_TIMEOUT_MS: String(COPY_FINALIZE_TIMEOUT_MS),
	},
});

suite('A PENDING source blob nothing is receiving does not hold a base copy (#5527)', { timeout: 300000 }, (ctx) => {
	before(async () => {
		const hostA = await getNextAvailableLoopbackAddress();
		const hostB = await getNextAvailableLoopbackAddress();
		const A = await startWithComponents(ctx, hostA, SOURCE_FIXTURES, sourceOptions(hostA));
		const B = await startWithComponents(ctx, hostB, RECEIVER_FIXTURES, receiverOptions(hostB));
		ctx.nodes = [A, B];
	});

	after(teardown(ctx));

	test('the copy finalizes past the placeholder, records the skip once, and later writes replicate', async () => {
		const [A, B] = ctx.nodes;
		await seedSourceWithOnePlaceholder(A);
		await addNode(B, A);

		const skip = await waitForCondition(
			async () => (await readLog(B)).match(/Blob (\S+) for record (\S+) is unrecoverable at source [^\n]*/) ?? false,
			{
				timeoutMs: 60000,
				description: () => 'B to skip the PENDING source blob as unrecoverable (unfixed code holds the copy on it)',
			}
		);
		ok(skip[0].includes(NEVER_RECEIVED), `the skip should be the never-received class: ${skip[0]}`);
		await waitForCondition((signal) => recordCount(B, signal).then((n) => n >= SEED_RECORDS), {
			timeoutMs: 60000,
			description: `B to receive all ${SEED_RECORDS} seeded records`,
		});
		// A never had the bytes, but another node may: B's receipt for A must not vouch for the write.
		await waitForCondition(
			async (signal) => {
				const receipt = await sendOperation(
					B,
					{ operation: 'get_received_origin_floors', origin: A.hostname, databases: ['data'] },
					{ signal }
				);
				return receipt?.databases?.data?.hole === true;
			},
			{ timeoutMs: 30000, description: "B's receipt for A to record the skipped blob as a hole" }
		);

		// A later record replicates: the copy left copy mode.
		ok((await fetchWithRetry(A.httpURL + '/SeedAuthLocation/100')).ok, 'seeding the marker record failed');
		await waitForCondition((signal) => recordCount(B, signal).then((n) => n >= SEED_RECORDS + 1), {
			timeoutMs: 60000,
			description: 'the marker record to replicate to B after the copy',
		});

		// Long enough for a held copy to have fired its finalization watchdog (up to 2x the threshold).
		await delay(COPY_FINALIZE_TIMEOUT_MS * 3);
		const bLog = await readLog(B);
		equal(count(bLog, FINALIZE_WATCHDOG_FIRE), 0, 'the copy was held open and reconnected by its watchdog');
		equal(count(bLog, UNRECOVERABLE_SKIP), 1, 'the skip must be logged exactly once');
		equal(count(bLog, TRANSIENT_HOLD), 0, 'B held the PENDING source blob as a transient gap');

		// B kept no placeholder of its own for the skipped blob, so it has none to serve onward.
		await waitForCondition(async () => (await pendingPlaceholders(join(B.dataRootDir, 'blobs'))).length === 0, {
			timeoutMs: 30000,
			description: 'B to hold no PENDING placeholder file',
		});
	});
});

suite(
	'A PENDING source blob with a receive in flight is held, within the budget (#5527)',
	{ timeout: 300000 },
	(ctx) => {
		before(async () => {
			const hostA = await getNextAvailableLoopbackAddress();
			const hostB = await getNextAvailableLoopbackAddress();
			const A = await startWithComponents(
				ctx,
				hostA,
				SOURCE_FIXTURES,
				sourceOptions(hostA, { HARPER_TEST_BLOB_PENDING_IN_FLIGHT: '1' })
			);
			// Cycles only, so the count asserted below is exact.
			const B = await startWithComponents(
				ctx,
				hostB,
				RECEIVER_FIXTURES,
				receiverOptions(hostB, { blobGapEscalationCycles: ESCALATION_CYCLES, blobGapEscalationMs: 0 })
			);
			ctx.nodes = [A, B];
		});

		after(teardown(ctx));

		test('the copy is held as a transient gap and the budget exhausts on copy-finalize reconnects', async () => {
			const [A, B] = ctx.nodes;
			const stampedLog = await seedSourceWithOnePlaceholder(A);
			ok(
				/\[blob-pending-source\] in flight .*: true/.test(stampedLog),
				'the fixture did not register the stamped file'
			);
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
			ok(bLog.includes('Blob pending replication for '), 'the held failure should be the source 503 (PENDING) class');
			ok(!bLog.includes(NEVER_RECEIVED), 'a placeholder with a receive in flight was reported as never received');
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
			await waitForCondition((signal) => recordCount(B, signal).then((n) => n >= SEED_RECORDS), {
				timeoutMs: 60000,
				description: `B to receive all ${SEED_RECORDS} seeded records`,
			});
			ok((await fetchWithRetry(A.httpURL + '/SeedAuthLocation/100')).ok, 'seeding the marker record failed');
			await waitForCondition((signal) => recordCount(B, signal).then((n) => n >= SEED_RECORDS + 1), {
				timeoutMs: 60000,
				description: 'the marker record to replicate to B after the escalation',
			});
		});
	}
);
