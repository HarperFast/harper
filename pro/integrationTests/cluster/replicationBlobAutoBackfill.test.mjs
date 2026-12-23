/**
 * Automatic in-place blob backfill (harper#2134): a receiver that advances its resume cursor past a blob
 * its source cannot send asks the database's other peers for the bytes once the record commits, and
 * streams them into the stored record's own fileId — no operator action, no record rewrite.
 *
 * Topology. A, B and C form a cluster first, with warm-up records proving every link and copy. C is
 * then stopped while A seeds `AuthLocation` (authoritative: no source to re-read, so a missing blob on
 * a receiver stays missing) and B replicates every record with its bytes. A's read-fail injector is
 * armed (every read of a blob whose fileId % MODULUS === 0 fails) and C is started again on its own data
 * root, so both of its links resume by cursor rather than by a full copy. C's catch-up from A fails on
 * the armed blobs: C logs the advance-past, commits the records with a dangling local file and queues a
 * backfill. C subscribes to A directly, so B's replay excludes A's origin — B cannot deliver those
 * records (the identity-tie repair of harper-pro#699 never gets a re-delivery to work with), but it holds
 * the same versions, which is what the repair-only GET_RECORD needs.
 *
 * Oracles: (1) the injector fired on A; (2) C advanced past at least one blob after its restart and
 * requested no full copy; (3) C comes to serve the exact bytes of every affected record, and the
 * in-place repair lines name the same local files the advance-past lines named (in place, not a
 * re-save); (4) C still serves them with both A and B stopped — the bytes are C's own.
 */

import { suite, test, before, after } from 'node:test';
import { ok, strictEqual } from 'node:assert';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { connect as netConnect } from 'node:net';
import { startHarper, teardownHarper, getNextAvailableLoopbackAddress } from '@harperfast/integration-testing';
import {
	sendOperation,
	fetchWithRetry,
	readLog,
	logMark,
	readLogSince,
	stopNodeProcess,
	waitForCondition,
	replicationPoolOffEnv,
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

const WARMUP_RECORDS = 2; // seeded while C is up: prove every link and copy before the gap is staged
const SEED_RECORDS = 24; // /SeedAuthLocation/{n} on A — each a deterministic 50 KB file-backed blob
const READ_FAIL_MODULUS = '4'; // once armed, 1 in 4 of A's blob files is unsendable (by fileId)
const CHUNK = 1024;
const CHUNKS = 50;
const BLOB_SIZE = CHUNK * CHUNKS;

// Three nodes, a restart and a full catch-up: stress-gated like its blob-replication siblings.
const STRESS = process.env.HARPER_RUN_STRESS_TESTS === '1';
const RUN = STRESS || process.env.AUTO_BACKFILL_RUN === '1';

// Mirrors blobForId in fixture-large-blob-authoritative/resources.js so bytes can be compared exactly.
function expectedBytesForId(id) {
	const seed = Number(id) | 0;
	const out = Buffer.allocUnsafe(BLOB_SIZE);
	for (let c = 0; c < CHUNKS; c++) {
		for (let i = 0; i < CHUNK; i++) out[c * CHUNK + i] = (seed * 131 + c * 31 + i) & 0xff;
	}
	return out;
}

// add_node's CSR exchange connects straight to the replication port with no retry; wait for it to bind.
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
const ADVANCED_PAST =
	/Blob \S+ for record (\d+) is unrecoverable at source \S+ .*?advancing the resume cursor past it(?:.*?local file (\S+))?/g;
const REPAIRED_IN_PLACE = /Repaired blob file in place: (\S+) \(/g;
const BACKFILLED = /Repaired blob (\S+) of record (\d+) in AuthLocation from/g;
const FULL_COPY = /Requesting full copy of database data/g;
const INJECTOR_FIRED = /\[blob-fail-source-read\] failing read open/g;

// Start a node with the fixture components pre-installed, so no deploy/restart is needed and the
// fixture's process env is exactly what we pass here. Returns the node handle startHarper can start again.
// The node joins `started` before it starts, so teardown reaches a node whose start (or a later one's) fails.
// It holds the wrapper: startHarper replaces node.harper once the node is up.
async function startWithComponents(name, hostname, fixtures, options, started) {
	const dataRootDir = await mkdtemp(
		join(process.env.HARPER_INTEGRATION_TEST_INSTALL_PARENT_DIR || tmpdir(), 'harper-integration-test-')
	);
	const node = { name, harper: { dataRootDir, hostname } };
	started.push(node);
	for (const fixture of fixtures) {
		await cp(join(import.meta.dirname, fixture), join(dataRootDir, 'components', fixture), {
			recursive: true,
			dereference: true,
		});
	}
	await startHarper(node, options);
	return node;
}

// Three HTTP workers and no replication pool: links are placed across the workers, so C's link to A
// and its link to B usually live on different threads (the donor is then found through the main-thread
// relay), while the component-shipped injector still runs where A's sends run.
const sharedConfig = (host) => ({
	analytics: { aggregatePeriod: -1 },
	logging: { colors: false, console: true, level: 'info' },
	threads: { count: 3 },
	replication: { securePort: host + ':9933', threads: 0 },
});

const recordCount = (node, signal) =>
	sendOperation(node, { operation: 'describe_table', table: 'AuthLocation' }, { signal })
		.then((r) => r.record_count ?? 0)
		.catch(() => 0);

async function readBlob(node, id) {
	const response = await fetchWithRetry(node.httpURL + '/AuthLocationImage/' + id, { retries: 1 }).catch(() => ({
		ok: false,
	}));
	return response.ok ? Buffer.from(await response.arrayBuffer()) : undefined;
}

const intact = (bytes, id) => bytes !== undefined && bytes.length === BLOB_SIZE && bytes.equals(expectedBytesForId(id));

async function allIntact(node, ids) {
	for (const id of ids) if (!intact(await readBlob(node, id), id)) return false;
	return true;
}

async function seed(node, ids) {
	for (const id of ids) {
		const response = await fetchWithRetry(node.httpURL + '/SeedAuthLocation/' + id);
		ok(response.ok, `seeding record ${id} failed: HTTP ${response.status}`);
	}
}

async function addNode(node, leader) {
	ok(await waitForPort(leader.hostname, 9933), `${leader.hostname} never listened on 9933`);
	const tokenResp = await sendOperation(leader, {
		operation: 'create_authentication_tokens',
		authorization: leader.admin,
	});
	return sendOperation(node, {
		operation: 'add_node',
		rejectUnauthorized: false,
		hostname: leader.hostname,
		authorization: 'Bearer ' + tokenResp.operation_token,
	});
}

async function connectedPeers(node, signal) {
	const status = await sendOperation(node, { operation: 'cluster_status' }, { signal }).catch(() => undefined);
	return (status?.connections ?? [])
		.filter((c) => c.database_sockets?.length > 0 && c.database_sockets.every((s) => s.connected))
		.map((c) => c.url ?? c.name ?? '?');
}

suite(
	'A blob the source cannot send is backfilled in place from another peer (harper#2134)',
	{ skip: !RUN, timeout: 600000 },
	(ctx) => {
		before(async () => {
			ctx.armFile = join(await mkdtemp(join(tmpdir(), 'blob-auto-backfill-')), 'arm');
			const hostA = await getNextAvailableLoopbackAddress();
			const hostB = await getNextAvailableLoopbackAddress();
			const hostC = await getNextAvailableLoopbackAddress();
			const env = { HARPER_NO_FLUSH_ON_EXIT: true, ...replicationPoolOffEnv() };
			ctx.started = [];
			ctx.nodeA = await startWithComponents(
				ctx.name,
				hostA,
				['fixture-large-blob-authoritative', 'fixture-blob-fail-source-read'],
				{
					config: sharedConfig(hostA),
					env: {
						...env,
						HARPER_TEST_BLOB_READ_FAIL_MODULUS: READ_FAIL_MODULUS,
						HARPER_TEST_BLOB_READ_FAIL_ARM_FILE: ctx.armFile,
					},
				},
				ctx.started
			);
			ctx.nodeB = await startWithComponents(
				ctx.name,
				hostB,
				['fixture-large-blob-authoritative'],
				{ config: sharedConfig(hostB), env },
				ctx.started
			);
			ctx.startC = { config: sharedConfig(hostC), env };
			ctx.nodeC = await startWithComponents(
				ctx.name,
				hostC,
				['fixture-large-blob-authoritative'],
				ctx.startC,
				ctx.started
			);
			ctx.nodes = [ctx.nodeA.harper, ctx.nodeB.harper, ctx.nodeC.harper];
			ok(
				(await readLog(ctx.nodeA.harper)).includes('[blob-fail-source-read] installed'),
				'the source read-fail injector did not load on A — nothing would make A unable to send a blob'
			);
		});

		after(async () => {
			if (ctx.armFile) await rm(dirname(ctx.armFile), { recursive: true, force: true }).catch(() => null);
			// a setup that failed part-way leaves only the nodes it began starting
			const nodes = ctx.nodes ?? ctx.started?.map((n) => n.harper).filter(Boolean);
			if (!nodes) return;
			// a restarted node is no longer the child teardown knows; stopped donors are already down
			for (const node of nodes) await stopNodeProcess(node).catch(() => null);
			await Promise.all(nodes.map((n) => teardownHarper({ harper: n }).catch(() => null)));
			await Promise.all(nodes.map((n) => rm(n.dataRootDir, { recursive: true, force: true }).catch(() => null)));
		});

		test('C gets the bytes from B, into the file its record already references, and keeps them', async () => {
			const [A, B] = ctx.nodes;
			let C = ctx.nodes[2];
			const warmup = [...Array(WARMUP_RECORDS).keys()];
			const seeded = [...Array(SEED_RECORDS).keys()].slice(WARMUP_RECORDS);

			await addNode(B, A);
			await addNode(C, A);
			await addNode(C, B).catch((error) => console.log(`[#2134] add_node B on C: ${error?.message ?? error}`));
			await waitForCondition((signal) => connectedPeers(C, signal).then((peers) => peers.length >= 2), {
				timeoutMs: 60000,
				description: 'C to be connected to both A and B',
			});
			await seed(A, warmup);
			for (const node of [B, C])
				await waitForCondition((signal) => recordCount(node, signal).then((n) => n >= WARMUP_RECORDS), {
					timeoutMs: 60000,
					description: `${node.hostname} to replicate the warm-up records`,
				});

			await stopNodeProcess(C);
			await seed(A, seeded);
			await waitForCondition((signal) => recordCount(B, signal).then((n) => n >= SEED_RECORDS), {
				timeoutMs: 120000,
				description: 'B to replicate the seeded records',
			});
			await waitForCondition(() => allIntact(B, seeded), {
				timeoutMs: 60000,
				description: 'every seeded blob to be intact on B',
			});
			await writeFile(ctx.armFile, '');

			// marked before the start: the catch-up can outrun the start probe, and a new log directory reads whole
			const aMark = await logMark(A);
			const cMark = await logMark(C);
			await startHarper(ctx.nodeC, ctx.startC);
			// the start publishes a fresh handle (new log directory, same data root); teardown must stop that one
			C = ctx.nodeC.harper;
			ctx.nodes[2] = C;
			await waitForCondition((signal) => connectedPeers(C, signal).then((peers) => peers.length >= 2), {
				timeoutMs: 60000,
				description: 'C to reconnect to both A and B',
			});
			await waitForCondition((signal) => recordCount(C, signal).then((n) => n >= SEED_RECORDS), {
				timeoutMs: 120000,
				description: 'C to catch up on the seeded records',
			});

			const cLog = await waitForCondition(
				async () => {
					const log = await readLogSince(C, cMark);
					return count(log, ADVANCED_PAST) > 0 ? log : false;
				},
				{ timeoutMs: 60000, description: 'C to advance past at least one blob A could not send' }
			);
			ok(count(await readLogSince(A, aMark), INJECTOR_FIRED) > 0, 'the injector on A never failed a read');
			strictEqual(
				count(cLog, FULL_COPY),
				0,
				'C resumed by cursor on both links; a full copy from B would re-deliver the records and heal them another way'
			);
			// every seeded record heals before the log is read, so no advance-past logged late is missed
			await waitForCondition(() => allIntact(C, seeded), {
				timeoutMs: 90000,
				description: `C to serve the exact bytes of all ${seeded.length} seeded records`,
			});
			// a repair's log line can trail the bytes it wrote: wait for one per advance-past line
			const healed = await waitForCondition(
				async () => {
					const log = await readLogSince(C, cMark);
					const repaired = new Set([...log.matchAll(BACKFILLED)].map((match) => Number(match[2])));
					return [...log.matchAll(ADVANCED_PAST)].every((match) => repaired.has(Number(match[1]))) ? log : false;
				},
				{ timeoutMs: 30000, description: 'C to log a backfill for every record it advanced past' }
			);
			const danglingFileByRecord = new Map();
			for (const match of healed.matchAll(ADVANCED_PAST)) danglingFileByRecord.set(Number(match[1]), match[2]);
			const affected = [...danglingFileByRecord.keys()].sort((a, b) => a - b);
			console.log(`[#2134] C advanced past ${affected.length} record(s): ${affected.join(',')}`);
			const repairedFiles = new Set([...healed.matchAll(REPAIRED_IN_PLACE)].map((match) => match[1]));
			for (const [id, fileId] of danglingFileByRecord) {
				ok(fileId, `the advance-past line for record ${id} names no local file`);
				ok(
					repairedFiles.has(fileId),
					`record ${id} must be repaired into the file ${fileId} its row already referenced`
				);
			}
			const backfilled = new Set([...healed.matchAll(BACKFILLED)].map((match) => Number(match[2])));
			console.log(
				`[#2134] backfill lines on C for records: ${[...backfilled].sort((a, b) => a - b).join(',') || 'none'}`
			);
			strictEqual(count(healed, FULL_COPY), 0, 'no full copy may have healed the records instead of the backfill');
			for (const id of affected) ok(backfilled.has(id), `record ${id} was not healed by the backfill`);
			const threadOf = (pattern) => new Set([...healed.matchAll(pattern)].map((match) => match[1]));
			console.log(
				`[#2134] detected on thread(s) ${[...threadOf(/\[(\S+)\] \[error\] \[replication\]: Blob \S+ for record \d+ is unrecoverable/g)].join(',')}, ` +
					`repaired on thread(s) ${[...threadOf(/\[(\S+)\] \[info\] \[blob-repair\]: Repaired blob/g)].join(',')}`
			);
			const control = seeded.find((id) => !danglingFileByRecord.has(id));
			ok(intact(await readBlob(C, control), control), `unaffected record ${control} does not serve its bytes on C`);

			await stopNodeProcess(A);
			await stopNodeProcess(B);
			for (const id of affected) {
				ok(intact(await readBlob(C, id), id), `record ${id} is not served from C's own file after the donors stopped`);
			}
		});
	}
);
